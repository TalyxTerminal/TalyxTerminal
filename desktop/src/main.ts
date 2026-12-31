import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import {
  app,
  ipcMain,
  Notification,
  powerMonitor,
  shell,
  type IpcMainInvokeEvent,
  type Tray,
} from "electron";
import type { DesktopExitRequest, PathPickOptions } from "../../web/src/kernel/desktop";
import {
  handleBeforeQuitEvent,
  hasCompleteWebDist,
  NORMAL_QUIT_HOST_TIMEOUT_MS,
  OS_SHUTDOWN_HOST_TIMEOUT_MS,
  pickBackendPort,
  probeRunningHost,
  resolveNodeExecutable,
  spawnDevFrontend,
  spawnHost,
  stopDevFrontend,
  stopHost,
  waitForTcpPort,
} from "./backend";
import { HostBridge, type DesktopToastPayload } from "./bridge";
import { invalidateStaleWebCache } from "./cache";
import { capturePanelFromWindow, PanelNotCapturableError } from "./capture";
import { deliverDesktopToast, DesktopEffectsController, type DesktopNotificationLike } from "./effects";
import { t } from "./i18n";
import { shouldStartHiddenAtLaunch } from "./loginItem";
import { attachEditableContextMenu, createDesktopTray, syncApplicationMenu, updateTrayMenu } from "./menus";
import {
  detectMacAppTranslocation,
  isAllowedExternalUrl,
  isLoopbackHttpUrl,
  isPackagedInstall,
  isSameOrigin,
  parseCliArgs,
  resolveDataRoot,
  resolveInstallRoot,
  resolveUserDataDir,
  shouldHoldAppMutex,
} from "./paths";
import { pickPath } from "./picker";
import { isInAppUpdateSupported, startUpdateInstall } from "./updateInstall";
import { WindowManager, type ManagedWindow } from "./windows";

const APP_USER_MODEL_ID = "TALYX.Desktop";

interface PendingExitState {
  requestId: string;
  preview: DesktopExitRequest["preview"];
  deliveredTo: string | null;
}

interface PendingUpdateState {
  installerPath: string;
  version: string;
}

interface UpdateReadResponse {
  download?: {
    state?: string;
    path?: string | null;
    version?: string;
  } | null;
}

interface OpenWorkspaceRecord {
  workspaceId: string;
  name: string | null;
  snapshotId: string | null;
  [key: string]: unknown;
}

interface ActivityListResponse {
  activities?: unknown[];
}

const cli = parseCliArgs(process.argv);
const installRoot = resolveInstallRoot(__dirname);
const packaged = isPackagedInstall(installRoot, process.env, app.isPackaged);
const dataRoot = resolveDataRoot({
  cliDataRoot: cli.dataRoot,
  env: process.env,
  platform: process.platform,
  installRoot,
  packaged,
});
const userDataDir = resolveUserDataDir(dataRoot, cli.profile);

// Mandatory pre-ready setup (Section 2.3 & 3.2B).
if (process.platform === "darwin") {
  app.commandLine.appendSwitch("use-mock-keychain");
}
if (process.platform === "win32") {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}
app.setPath("userData", userDataDir);

const gotSingleInstanceLock = app.requestSingleInstanceLock({
  workspaceId: cli.workspaceId ?? null,
});

if (!gotSingleInstanceLock) {
  app.exit(0);
} else {
  void runDesktopApp().catch((error) => {
    console.error("TALYX desktop failed to start:", error);
    app.exit(1);
  });
}

async function runDesktopApp(): Promise<void> {
  let hostChild: ChildProcess | null = null;
  let devFrontendChild: ChildProcess | null = null;
  let bridge: HostBridge | null = null;
  let effects: DesktopEffectsController | null = null;
  let tray: Tray | null = null;
  let windowManager: WindowManager | null = null;
  let uiUrl = "";
  let quitting = false;
  let previewingExit = false;
  let pendingExit: PendingExitState | null = null;
  let pendingUpdate: PendingUpdateState | null = null;
  let earlySecondInstanceActivate = false;
  let earlySecondInstanceWorkspaceId: string | null = null;
  let shutdownPromise: Promise<void> | null = null;

  const activeNotifications = new Map<string, DesktopNotificationLike>();
  const appTranslocation = detectMacAppTranslocation({
    platform: process.platform,
    packaged,
    execPath: process.execPath,
    installRoot,
  });

  const menuHandlers = {
    onOpen: () => {
      if (windowManager) {
        void windowManager.openInterface();
      }
    },
    onOpenSettings: () => {
      if (windowManager) {
        void windowManager.openSettingsInFrontWindow();
      }
    },
    onCloseFocusedWindow: () => {
      windowManager?.closeFocusedWindow();
    },
    onEditAction: (action: "undo" | "redo") => {
      windowManager?.sendEditActionToFocusedWindow(action);
    },
    onQuit: () => {
      void requestExit();
    },
  };

  function assertTrustedSender(event: IpcMainInvokeEvent): ManagedWindow {
    const frameUrl = event.senderFrame?.url;
    if (!uiUrl || !frameUrl || !isSameOrigin(frameUrl, uiUrl)) {
      throw new Error("Untrusted desktop page");
    }
    const managed = windowManager?.byWebContentsId(event.sender.id);
    if (!managed) {
      throw new Error("Desktop window is no longer available");
    }
    return managed;
  }

  function deliverPendingExitTo(managed: ManagedWindow): DesktopExitRequest | null {
    if (!pendingExit || !managed.ready) return null;
    pendingExit.deliveredTo = managed.id;
    return {
      requestId: pendingExit.requestId,
      preview: pendingExit.preview,
    };
  }

  function checkExitConfirmation(managed: ManagedWindow, requestId: unknown): void {
    if (
      typeof requestId !== "string"
      || !pendingExit
      || pendingExit.requestId !== requestId
      || pendingExit.deliveredTo !== managed.id
    ) {
      throw new Error("No matching delivered exit request");
    }
  }

  async function buildExitPreview(): Promise<DesktopExitRequest["preview"]> {
    if (!bridge) return { workspaces: [] };
    const openWorkspaces = await bridge.call<OpenWorkspaceRecord[]>("platform.workspace.list_open", {});
    const workspaces: DesktopExitRequest["preview"]["workspaces"] = [];
    if (Array.isArray(openWorkspaces)) {
      for (const workspace of openWorkspaces) {
        const res = await bridge.call<ActivityListResponse>("platform.activity.list", {
          workspaceId: workspace.workspaceId,
        });
        workspaces.push({
          workspace: workspace as DesktopExitRequest["preview"]["workspaces"][number]["workspace"],
          activities: (Array.isArray(res?.activities) ? res.activities : []) as DesktopExitRequest["preview"]["workspaces"][number]["activities"],
        });
      }
    }
    return { workspaces };
  }

  async function requestExit(): Promise<void> {
    if (quitting || previewingExit) return;
    const readyWindows = windowManager ? windowManager.all().filter((item) => item.ready) : [];
    if (readyWindows.length === 0 || !readyWindows.some((item) => item.listeningExit)) {
      pendingExit = null;
      await confirmedExit();
      return;
    }
    previewingExit = true;
    try {
      if (!pendingExit) {
        pendingExit = {
          requestId: crypto.randomUUID().replaceAll("-", ""),
          preview: await buildExitPreview(),
          deliveredTo: null,
        };
      }
      const front = windowManager ? await windowManager.openInterface() : null;
      let target: ManagedWindow | null = null;
      if (front && front.ready && front.listeningExit) {
        target = front;
      } else if (windowManager) {
        const candidates = windowManager.all().filter((item) => item.ready && item.listeningExit);
        target = candidates[candidates.length - 1] ?? null;
      }
      if (!target) {
        pendingExit = null;
        await confirmedExit();
        return;
      }
      const payload = deliverPendingExitTo(target);
      if (payload) {
        target.window.webContents.send("talyx:exit-requested", payload);
      } else {
        pendingExit = null;
        await confirmedExit();
      }
    } catch (error) {
      console.error("Failed to prepare exit preview:", error);
      // If Host is unreachable and cannot produce a preview, shut down cleanly instead of trapping the user.
      pendingExit = null;
      await confirmedExit();
    } finally {
      previewingExit = false;
    }
  }

  async function confirmedExit(options?: { hostTimeoutMs?: number }): Promise<void> {
    if (shutdownPromise) {
      await shutdownPromise;
      return;
    }
    quitting = true;
    const hostTimeoutMs = options?.hostTimeoutMs ?? NORMAL_QUIT_HOST_TIMEOUT_MS;
    shutdownPromise = (async () => {
      let exitCode = 0;
      if (tray && !tray.isDestroyed()) {
        tray.destroy();
      }
      tray = null;
      for (const notification of activeNotifications.values()) {
        notification.close();
      }
      activeNotifications.clear();
      if (effects) {
        effects.close();
        effects = null;
      }
      if (windowManager) {
        windowManager.destroyAll();
      }
      if (bridge) {
        bridge.close();
        bridge = null;
      }
      if (hostChild) {
        const hostCode = await stopHost(hostChild, hostTimeoutMs, process.platform);
        if (hostCode !== 0) {
          console.warn(`Backend exited with non-zero code ${hostCode} during desktop quit`);
          exitCode = 1;
        }
      }
      if (devFrontendChild) {
        await stopDevFrontend(devFrontendChild, 3_000, process.platform);
      }

      const updateToInstall = pendingUpdate;
      pendingUpdate = null;
      if (updateToInstall) {
        const hostEnded = !hostChild || hostChild.exitCode !== null || hostChild.signalCode !== null;
        if (hostEnded) {
          if (exitCode !== 0) {
            console.warn(
              `Proceeding with pending update ${updateToInstall.version} despite non-zero desktop exit code ${exitCode}`,
            );
          }
          try {
            startUpdateInstall({
              installerPath: updateToInstall.installerPath,
              version: updateToInstall.version,
              updatesFolder: path.join(dataRoot, "platform", "updates"),
              packaged,
              installRoot,
            });
          } catch (error) {
            console.error(`Failed to launch update installer for ${updateToInstall.version}:`, error);
            exitCode = 1;
          }
        } else {
          console.error(
            `Skipping pending update ${updateToInstall.version} because backend process is still running`,
          );
        }
      }

      app.exit(exitCode);
    })();
    await shutdownPromise;
  }

  function handleDesktopToast(payload: DesktopToastPayload): void {
    const iconPath =
      process.platform === "win32"
        ? path.join(installRoot, "desktop", "assets", "talyx.ico")
        : undefined;
    deliverDesktopToast({
      payload,
      isSupported: () => Notification.isSupported(),
      createNotification: () =>
        new Notification({
          title: payload.title,
          body: payload.message,
          silent: payload.silent,
          ...(iconPath && fs.existsSync(iconPath) ? { icon: iconPath } : {}),
        }),
      onResult: (id, ok, error) => {
        bridge?.sendToastResult(id, ok, error);
      },
      onClick: (id) => {
        if (windowManager) {
          void windowManager.openInterface();
        }
        bridge?.sendToastClicked(id);
      },
      onTrack: (id, notification) => {
        activeNotifications.set(id, notification);
      },
      onUntrack: (id) => {
        activeNotifications.delete(id);
      },
    });
  }

  app.on("second-instance", (_event, argv, _workingDirectory, additionalData) => {
    const secondCli = parseCliArgs(argv);
    const dataWs =
      additionalData
      && typeof additionalData === "object"
      && typeof (additionalData as { workspaceId?: unknown }).workspaceId === "string"
        ? (additionalData as { workspaceId: string }).workspaceId
        : null;
    const requestedWorkspace = secondCli.workspaceId ?? dataWs;
    if (windowManager) {
      void windowManager.openInterface(requestedWorkspace);
    } else {
      earlySecondInstanceActivate = true;
      if (requestedWorkspace) earlySecondInstanceWorkspaceId = requestedWorkspace;
    }
  });

  app.on("activate", () => {
    if (windowManager && !quitting) {
      void windowManager.openInterface();
    }
  });

  app.on("before-quit", (event) => {
    handleBeforeQuitEvent(
      event,
      { quitting, shutdownInProgress: shutdownPromise !== null },
      () => { void requestExit(); },
    );
  });

  app.on("window-all-closed", () => {
    // Keep the app alive in the Windows tray / macOS Dock + menu bar until the user quits explicitly.
  });

  await app.whenReady();

  powerMonitor.on("resume", () => {
    bridge?.sendPowerResume();
  });

  // Never block macOS/Windows OS shutdown, restart, or logout with an interactive exit confirmation dialog,
  // and bound Host teardown to 8s so the OS does not force-terminate TALYX mid-shutdown.
  powerMonitor.on("shutdown", () => {
    pendingExit = null;
    pendingUpdate = null;
    void confirmedExit({ hostTimeoutMs: OS_SHUTDOWN_HOST_TIMEOUT_MS });
  });

  // Resolve Host & UI endpoints: attach to existing Host or spawn a managed Host.
  const existingHost = cli.attach ? null : await probeRunningHost(dataRoot);
  let backendPort: number;
  let attachMode = cli.attach;

  if (existingHost) {
    attachMode = true;
    backendPort = existingHost.port;
    uiUrl = cli.uiUrl ?? existingHost.uiUrl;
  } else {
    backendPort = cli.backendPort ?? (attachMode ? 8000 : await pickBackendPort(8000));
    if (cli.uiUrl) {
      uiUrl = cli.uiUrl;
    } else {
      if (packaged || hasCompleteWebDist(installRoot) || attachMode) {
        uiUrl = `http://127.0.0.1:${backendPort}/`;
      } else {
        const frontendPort = await pickBackendPort(cli.frontendPort);
        const frontend = await spawnDevFrontend({
          installRoot,
          frontendPort,
          backendPort,
          nodePath: cli.nodePath,
        });
        devFrontendChild = frontend.child;
        uiUrl = frontend.uiUrl;
      }
    }
  }

  if (!isLoopbackHttpUrl(uiUrl)) {
    throw new Error(`--ui-url must be loopback HTTP (got ${uiUrl})`);
  }

  // Clear stale Chromium HTTP/code caches if web/dist changed while preserving all user storage.
  invalidateStaleWebCache(userDataDir, path.join(installRoot, "web", "dist"));

  if (attachMode) {
    await waitForTcpPort(backendPort, 120_000);
  } else {
    const spawned = await spawnHost({
      installRoot,
      dataRoot,
      backendPort,
      uiUrl,
      packaged,
      holdAppMutex: shouldHoldAppMutex({
        platform: process.platform,
        packaged,
        dataRoot,
        installRoot,
      }),
      nodeExecutable: resolveNodeExecutable({
        packaged,
        platform: process.platform,
        execPath: process.execPath,
      }),
    });
    hostChild = spawned.child;
    hostChild.once("exit", (code) => {
      if (!quitting) {
        console.error(`Managed Host process exited unexpectedly with code ${code}`);
        pendingUpdate = null;
        void confirmedExit();
      }
    });
  }

  windowManager = new WindowManager({
    uiUrl,
    installRoot,
    preloadPath: path.join(__dirname, "preload.cjs"),
    isQuitting: () => quitting,
    attachContextMenu: attachEditableContextMenu,
    onExitWindowReset: (windowId) => {
      if (pendingExit && pendingExit.deliveredTo === windowId) {
        pendingExit.deliveredTo = null;
      }
    },
  });

  bridge = new HostBridge({
    url: `ws://127.0.0.1:${backendPort}/ws/bridge`,
    dataRoot,
    onDesktopToast: handleDesktopToast,
    onDesktopActivate: () => {
      void windowManager?.openInterface();
    },
    onReconnect: () => {
      void effects?.resyncAfterReconnect().catch((error) => {
        console.warn("Failed to resync desktop effects on reconnect:", error);
      });
    },
  });
  await bridge.connect();

  effects = new DesktopEffectsController({
    bridge,
    installRoot,
    dataRoot,
    packaged,
    mainScriptPath: path.join(__dirname, "main.cjs"),
    onSettingsUpdated: (synced) => {
      windowManager?.applyGlobalAppearance(synced.backgroundColor, synced.zoomFactor);
      if (synced.languageChanged || tray === null) {
        updateTrayMenu(tray, menuHandlers);
        syncApplicationMenu(menuHandlers);
      }
    },
  });
  await effects.readInitialSettings();
  await effects.start();

  // Register strict same-origin IPC handlers before creating windows.
  ipcMain.handle("talyx:set-zoom", (event, factor: unknown) => {
    const managed = assertTrustedSender(event);
    windowManager!.setWindowZoom(managed.webContentsId, factor);
  });

  ipcMain.handle("talyx:open-workspace-window", async (event, workspaceId: unknown) => {
    assertTrustedSender(event);
    if (typeof workspaceId !== "string" || !workspaceId) {
      throw new Error("workspaceId is required");
    }
    await windowManager!.openWindow(workspaceId, { hidden: false });
  });

  ipcMain.handle("talyx:listen-exit", (event, listening: unknown) => {
    const managed = assertTrustedSender(event);
    managed.listeningExit = Boolean(listening);
    if (managed.listeningExit) {
      return deliverPendingExitTo(managed);
    }
    return null;
  });

  ipcMain.handle("talyx:minimize-window", (event) => {
    const managed = assertTrustedSender(event);
    windowManager!.minimizeWindow(managed.webContentsId);
  });

  ipcMain.handle("talyx:toggle-maximize-window", (event) => {
    const managed = assertTrustedSender(event);
    windowManager!.toggleMaximizeWindow(managed.webContentsId);
  });

  ipcMain.handle("talyx:close-window", (event) => {
    const managed = assertTrustedSender(event);
    windowManager!.closeWindow(managed.webContentsId);
  });

  ipcMain.handle("talyx:is-window-maximized", (event) => {
    const managed = assertTrustedSender(event);
    return windowManager!.getChromeState(managed).maximized;
  });

  ipcMain.handle("talyx:get-window-chrome", (event) => {
    const managed = assertTrustedSender(event);
    return windowManager!.getChromeState(managed);
  });

  ipcMain.handle("talyx:capture-panel", async (event, workspace: unknown, panel: unknown) => {
    const managed = assertTrustedSender(event);
    if (typeof workspace !== "string" || !workspace || typeof panel !== "string" || !panel) {
      return {
        ok: false,
        kind: "PanelNotCapturable",
        message: t("Open the panel in the workspace window to capture it"),
      };
    }
    try {
      const capture = await capturePanelFromWindow(
        managed.window,
        workspace,
        panel,
        path.join(dataRoot, "platform", "captures"),
      );
      return { ok: true, capture };
    } catch (error) {
      if (error instanceof PanelNotCapturableError || (error instanceof Error && error.name === "PanelNotCapturable")) {
        return { ok: false, kind: "PanelNotCapturable", message: error.message };
      }
      return {
        ok: false,
        kind: "Error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  });

  ipcMain.handle("talyx:open-folder", async (event, targetPath: unknown) => {
    assertTrustedSender(event);
    if (
      typeof targetPath !== "string"
      || !path.isAbsolute(targetPath)
      || !fs.existsSync(targetPath)
      || !fs.statSync(targetPath).isDirectory()
    ) {
      throw new Error("The folder does not exist");
    }
    const errText = await shell.openPath(targetPath);
    if (errText) {
      throw new Error(errText);
    }
  });

  ipcMain.handle("talyx:open-external", async (event, url: unknown) => {
    assertTrustedSender(event);
    if (typeof url !== "string" || !isAllowedExternalUrl(url)) {
      throw new Error("Only http and https URLs can be opened externally");
    }
    await shell.openExternal(url);
  });

  ipcMain.handle("talyx:pick-path", async (event, options: unknown) => {
    const managed = assertTrustedSender(event);
    return pickPath((options ?? {}) as PathPickOptions, managed.window);
  });

  ipcMain.handle("talyx:native-edit", (event, action: unknown) => {
    const managed = assertTrustedSender(event);
    if (action !== "undo" && action !== "redo") {
      throw new Error("Edit action must be 'undo' or 'redo'");
    }
    if (action === "undo") {
      managed.window.webContents.undo();
    } else {
      managed.window.webContents.redo();
    }
  });

  ipcMain.handle("talyx:app-translocation", (event) => {
    assertTrustedSender(event);
    return appTranslocation;
  });

  ipcMain.handle("talyx:request-exit", (event) => {
    assertTrustedSender(event);
    void requestExit();
  });

  ipcMain.handle("talyx:install-update", async (event) => {
    assertTrustedSender(event);
    if (!isInAppUpdateSupported(process.platform)) {
      throw new Error("In-app update installation is only supported on Windows");
    }
    if (quitting || previewingExit) {
      throw new Error("TALYX is already exiting");
    }
    if (!bridge) {
      throw new Error("Host bridge is not connected");
    }
    const state = await bridge.call<UpdateReadResponse>("platform.updates.read", {});
    const download = state?.download;
    const updatesFolder = path.resolve(dataRoot, "platform", "updates");
    const installerPath = download?.path ? path.resolve(download.path) : "";
    const inUpdatesFolder =
      Boolean(installerPath)
      && (process.platform === "win32"
        ? path.dirname(installerPath).toLowerCase() === updatesFolder.toLowerCase()
        : path.dirname(installerPath) === updatesFolder);
    if (
      download?.state !== "ready"
      || !inUpdatesFolder
      || !fs.existsSync(installerPath)
      || !fs.statSync(installerPath).isFile()
      || !download.version
    ) {
      throw new Error(t("No downloaded update is ready to install."));
    }
    pendingUpdate = {
      installerPath,
      version: download.version,
    };
    void requestExit();
  });

  ipcMain.handle("talyx:confirm-exit", (event, requestId: unknown) => {
    const managed = assertTrustedSender(event);
    checkExitConfirmation(managed, requestId);
    pendingExit = null;
    void confirmedExit();
  });

  ipcMain.handle("talyx:cancel-exit", (event, requestId: unknown) => {
    const managed = assertTrustedSender(event);
    checkExitConfirmation(managed, requestId);
    pendingExit = null;
    pendingUpdate = null;
  });

  syncApplicationMenu(menuHandlers);
  tray = createDesktopTray(installRoot, menuHandlers);

  const loginItemSettings = process.platform === "darwin" ? app.getLoginItemSettings() : null;
  const initialHidden = shouldStartHiddenAtLaunch({
    platform: process.platform,
    startInTray: cli.startInTray,
    loginItemSettings,
    earlySecondInstanceActivate,
  });
  const initialWorkspace = earlySecondInstanceWorkspaceId ?? cli.workspaceId;
  await windowManager.openWindow(initialWorkspace, { hidden: initialHidden });

  const pendingAct = windowManager.consumePendingActivation();
  if (earlySecondInstanceActivate || pendingAct.activate) {
    await windowManager.openInterface(pendingAct.workspaceId ?? earlySecondInstanceWorkspaceId);
  }
}
