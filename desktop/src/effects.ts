import { execFileSync } from "node:child_process";
import type { app as ElectronApp, nativeTheme as ElectronNativeTheme, powerSaveBlocker as ElectronPowerSaveBlocker } from "electron";
import type { DesktopToastPayload, HostBridge } from "./bridge";
import { configureLanguage } from "./i18n";
import { buildLoginItemSettings, legacyWindowsRunValueName } from "./loginItem";
import {
  DEFAULT_LAYOUT_SCALE,
  layoutScaleToZoom,
  resolveThemeBackground,
  type ThemePolarity,
} from "./theme";

export { buildLoginItemSettings, legacyWindowsRunValueName } from "./loginItem";

export interface DesktopNotificationLike {
  on(event: "show", listener: () => void): this;
  on(event: "click", listener: () => void): this;
  on(event: "close", listener: () => void): this;
  on(event: "failed", listener: (event: unknown, error: string) => void): this;
  show(): void;
  close(): void;
}

export interface DeliverDesktopToastOptions {
  payload: DesktopToastPayload;
  isSupported: () => boolean;
  createNotification: () => DesktopNotificationLike;
  onResult: (id: string, ok: boolean, error: string | null) => void;
  onClick: (id: string) => void;
  onTrack?: (id: string, notification: DesktopNotificationLike) => void;
  onUntrack?: (id: string) => void;
}

/** Deliver an OS desktop notification immediately without stalling for `"show"` under Focus Assist / DND.
 *  Synchronous throws or immediate `"failed"` emissions report `ok: false`; later async `"failed"` events
 *  are logged and untracked cleanly. */
export function deliverDesktopToast(options: DeliverDesktopToastOptions): void {
  const { payload, isSupported, createNotification, onResult, onClick, onTrack, onUntrack } = options;
  if (!isSupported()) {
    onResult(payload.id, false, "OS desktop notifications are not supported");
    return;
  }

  let settled = false;
  const settle = (ok: boolean, error: string | null): void => {
    if (settled) return;
    settled = true;
    onResult(payload.id, ok, error);
  };

  try {
    const notification = createNotification();
    onTrack?.(payload.id, notification);

    notification.on("click", () => {
      onClick(payload.id);
    });
    notification.on("close", () => {
      onUntrack?.(payload.id);
    });
    notification.on("failed", (_event, errorText) => {
      onUntrack?.(payload.id);
      const detail = typeof errorText === "string" && errorText.trim() ? errorText.trim() : "OS desktop notification failed";
      console.warn(`Desktop notification ${payload.id} failed:`, detail);
      settle(false, detail);
    });

    notification.show();
    settle(true, null);
  } catch (error) {
    onUntrack?.(payload.id);
    const message = error instanceof Error ? error.message : String(error);
    settle(false, message);
  }
}

const LEGACY_WIN_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

export interface SyncedDesktopSettings {
  language: string;
  languageChanged: boolean;
  backgroundColor: string;
  themePolarity: ThemePolarity;
  zoomFactor: number;
  launchOnLogin: boolean;
  keepAwakeWhileWatching: boolean;
}

interface SettingEntry {
  value: unknown;
}

interface SettingsReadResult {
  values?: Record<string, SettingEntry>;
}

interface OpenWorkspaceEntry {
  workspaceId: string;
}

interface ActivityListResult {
  activities?: unknown[];
}

function cleanupLegacyWindowsRunEntry(dataRoot: string): boolean {
  if (process.platform !== "win32") return true;
  const valueName = legacyWindowsRunValueName(dataRoot);
  try {
    execFileSync("reg.exe", ["query", LEGACY_WIN_RUN_KEY, "/v", valueName], {
      windowsHide: true,
      stdio: "ignore",
    });
  } catch {
    // Legacy entry does not exist.
    return true;
  }
  try {
    execFileSync("reg.exe", ["delete", LEGACY_WIN_RUN_KEY, "/v", valueName, "/f"], {
      windowsHide: true,
      stdio: "ignore",
    });
    return true;
  } catch (error) {
    console.warn(`Failed to remove legacy Windows startup entry ${valueName}:`, error);
    return false;
  }
}

export interface DesktopEffectsOptions {
  bridge: HostBridge;
  installRoot: string;
  dataRoot: string;
  packaged: boolean;
  mainScriptPath: string;
  onSettingsUpdated: (settings: SyncedDesktopSettings) => void;
  platform?: NodeJS.Platform;
  execPath?: string;
  loginItemApi?: Pick<typeof ElectronApp, "getLoginItemSettings" | "setLoginItemSettings">;
  cleanupLegacyLogin?: (dataRoot: string) => boolean;
  themeApi?: { themeSource: typeof ElectronNativeTheme.themeSource };
  powerSaveApi?: Pick<typeof ElectronPowerSaveBlocker, "start" | "stop" | "isStarted">;
}

function loadElectron(): typeof import("electron") {
  // Lazy require keeps DesktopEffectsController unit-testable under plain Node with injected adapters.
  return require("electron") as typeof import("electron");
}

/** Subscribes to Host platform settings/activity/workspace streams to manage native powerSaveBlocker and login item. */
export class DesktopEffectsController {
  private readonly bridge: HostBridge;
  private readonly installRoot: string;
  private readonly dataRoot: string;
  private readonly packaged: boolean;
  private readonly mainScriptPath: string;
  private readonly onSettingsUpdated: (settings: SyncedDesktopSettings) => void;
  private readonly platform: NodeJS.Platform;
  private readonly execPath: string;
  private readonly loginItemApi: Pick<typeof ElectronApp, "getLoginItemSettings" | "setLoginItemSettings">;
  private readonly cleanupLegacyLogin: (dataRoot: string) => boolean;
  private readonly themeApi: { themeSource: typeof ElectronNativeTheme.themeSource };
  private readonly powerSaveApi: Pick<typeof ElectronPowerSaveBlocker, "start" | "stop" | "isStarted">;

  private keepAwakeSetting = false;
  private powerBlockerId: number | null = null;
  private cleanedLegacyLogin = false;
  private closed = false;
  private unsubscribers: Array<() => void> = [];
  private activitySyncInFlight = false;
  private activitySyncPending = false;
  private settingsSyncInFlight = false;
  private settingsSyncPending = false;

  constructor(options: DesktopEffectsOptions) {
    this.bridge = options.bridge;
    this.installRoot = options.installRoot;
    this.dataRoot = options.dataRoot;
    this.packaged = options.packaged;
    this.mainScriptPath = options.mainScriptPath;
    this.onSettingsUpdated = options.onSettingsUpdated;
    this.platform = options.platform ?? process.platform;
    this.execPath = options.execPath ?? process.execPath;
    const electron = options.loginItemApi && options.themeApi && options.powerSaveApi ? null : loadElectron();
    this.loginItemApi = options.loginItemApi ?? electron!.app;
    this.cleanupLegacyLogin = options.cleanupLegacyLogin ?? cleanupLegacyWindowsRunEntry;
    this.themeApi = options.themeApi ?? electron!.nativeTheme;
    this.powerSaveApi = options.powerSaveApi ?? electron!.powerSaveBlocker;
  }

  /** Read initial settings once (used before creating windows and tray). */
  async readInitialSettings(): Promise<SyncedDesktopSettings> {
    const read = await this.bridge.call<SettingsReadResult>("platform.settings.read", {
      module: "platform",
      workspaceId: "global",
      keys: [
        "language",
        "themePreset",
        "themeBackground",
        "layoutScale",
        "launchOnLogin",
        "keepAwakeWhileWatching",
      ],
    });
    const values = read.values ?? {};
    const language = typeof values.language?.value === "string" ? values.language.value : "en";
    const languageChanged = configureLanguage(this.installRoot, language);
    const preset = values.themePreset?.value ?? "dark";
    const customBg = values.themeBackground?.value ?? null;
    const { color: backgroundColor, polarity: themePolarity } = resolveThemeBackground(customBg, preset);
    const zoomFactor = layoutScaleToZoom(values.layoutScale?.value ?? DEFAULT_LAYOUT_SCALE);
    const launchOnLogin = Boolean(values.launchOnLogin?.value);
    const keepAwakeWhileWatching = Boolean(values.keepAwakeWhileWatching?.value);

    this.keepAwakeSetting = keepAwakeWhileWatching;
    this.themeApi.themeSource = themePolarity;
    this.syncLoginItem(launchOnLogin);

    const synced: SyncedDesktopSettings = {
      language,
      languageChanged,
      backgroundColor,
      themePolarity,
      zoomFactor,
      launchOnLogin,
      keepAwakeWhileWatching,
    };
    this.onSettingsUpdated(synced);
    return synced;
  }

  /** Start live Host stream subscriptions for settings, activities, and workspaces. */
  async start(): Promise<void> {
    if (this.closed) return;
    await this.syncRunningActivities();
    const unsubSettings = await this.bridge.subscribe("platform.settings.changes", {}, (item) => {
      const change = item as { module?: string; workspaceId?: string; keys?: string[] } | null;
      if (!change || change.module !== "platform" || change.workspaceId !== "global") return;
      this.scheduleSettingsSync();
    });
    const unsubActivity = await this.bridge.subscribe("platform.activity.changes", {}, () => {
      this.scheduleActivitySync();
    });
    const unsubWorkspaces = await this.bridge.subscribe("platform.workspace.changes", {}, () => {
      this.scheduleActivitySync();
    });
    this.unsubscribers.push(unsubSettings, unsubActivity, unsubWorkspaces);
  }

  /** Re-read settings and running activities after `/ws/bridge` reconnects. */
  async resyncAfterReconnect(): Promise<void> {
    if (this.closed) return;
    await this.readInitialSettings();
    await this.syncRunningActivities();
  }

  private syncLoginItem(enabled: boolean): void {
    // Only register OS login items in packaged builds (avoids registering Electron.app in dev checkouts).
    if (!this.packaged) {
      return;
    }
    const needsLegacyCleanup = this.platform === "win32" && !this.cleanedLegacyLogin;
    const desired = buildLoginItemSettings({
      enabled,
      platform: this.platform,
      packaged: this.packaged,
      execPath: this.execPath,
      mainScriptPath: this.mainScriptPath,
      dataRoot: this.dataRoot,
    });
    const queryOpts = this.platform === "win32"
      ? { path: desired.path, args: desired.args }
      : undefined;
    try {
      const current = this.loginItemApi.getLoginItemSettings(queryOpts);
      let applied = current.openAtLogin === enabled;
      if (!applied || (enabled && needsLegacyCleanup)) {
        this.loginItemApi.setLoginItemSettings(desired);
        const verified = this.loginItemApi.getLoginItemSettings(queryOpts);
        const macStatus = (verified as { status?: string }).status;
        const macBlocked = this.platform === "darwin" && enabled && typeof macStatus === "string" && macStatus !== "enabled";
        applied = verified.openAtLogin === enabled && !macBlocked;
        if (!applied) {
          console.warn(
            `Login item synchronization did not take effect (requested=${enabled}, actual=${verified.openAtLogin}${macStatus ? `, status=${macStatus}` : ""})`,
          );
        }
      }
      if (needsLegacyCleanup && (applied || !enabled)) {
        if (this.cleanupLegacyLogin(this.dataRoot)) {
          this.cleanedLegacyLogin = true;
        }
      }
    } catch (error) {
      console.warn("Failed to synchronize login item setting:", error);
    }
  }

  private scheduleSettingsSync(): void {
    if (this.closed) return;
    if (this.settingsSyncInFlight) {
      this.settingsSyncPending = true;
      return;
    }
    this.settingsSyncInFlight = true;
    void (async () => {
      try {
        do {
          this.settingsSyncPending = false;
          if (this.closed) return;
          await this.readInitialSettings();
          await this.syncRunningActivities();
        } while (this.settingsSyncPending && !this.closed);
      } catch (error) {
        console.warn("Failed to sync desktop settings change:", error);
      } finally {
        this.settingsSyncInFlight = false;
      }
    })();
  }

  private scheduleActivitySync(): void {
    if (this.closed) return;
    if (this.activitySyncInFlight) {
      this.activitySyncPending = true;
      return;
    }
    this.activitySyncInFlight = true;
    void (async () => {
      try {
        do {
          this.activitySyncPending = false;
          if (this.closed) return;
          await this.syncRunningActivities();
        } while (this.activitySyncPending && !this.closed);
      } catch (error) {
        console.warn("Failed to sync desktop power-save state:", error);
      } finally {
        this.activitySyncInFlight = false;
      }
    })();
  }

  private async syncRunningActivities(): Promise<void> {
    if (!this.keepAwakeSetting) {
      this.setPowerSaveActive(false);
      return;
    }
    const openWorkspaces = await this.bridge.call<OpenWorkspaceEntry[]>("platform.workspace.list_open", {});
    let hasRunning = false;
    if (Array.isArray(openWorkspaces)) {
      for (const workspace of openWorkspaces) {
        if (!workspace?.workspaceId) continue;
        const result = await this.bridge.call<ActivityListResult>("platform.activity.list", {
          workspaceId: workspace.workspaceId,
        });
        if (Array.isArray(result?.activities) && result.activities.length > 0) {
          hasRunning = true;
          break;
        }
      }
    }
    this.setPowerSaveActive(this.keepAwakeSetting && hasRunning);
  }

  private setPowerSaveActive(active: boolean): void {
    if (active) {
      if (this.powerBlockerId === null || !this.powerSaveApi.isStarted(this.powerBlockerId)) {
        this.powerBlockerId = this.powerSaveApi.start("prevent-app-suspension");
      }
      return;
    }
    if (this.powerBlockerId !== null) {
      if (this.powerSaveApi.isStarted(this.powerBlockerId)) {
        this.powerSaveApi.stop(this.powerBlockerId);
      }
      this.powerBlockerId = null;
    }
  }

  close(): void {
    this.closed = true;
    for (const unsubscribe of this.unsubscribers) {
      unsubscribe();
    }
    this.unsubscribers = [];
    this.setPowerSaveActive(false);
  }
}
