import { t } from "./i18n";
import { createContext, lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { failure, TxToastProvider, useTxToast, type CommunityOpenTarget, type Json, type PanelRef, type Platform } from "@talyx/sdk";
import { followTheme } from "../design/theme";
import type { PanelPosition, PanelShell, StatusItemValue } from "../kernel/registry";
import { platformRuntime } from "../kernel/runtime";
import { reportFrontendError } from "../applicationErrorDiagnostics";
import type { WorkspaceState } from "./workspaceChanges";
import { ExperienceShellStyles } from "./ExperienceShellStyles";
import { InAppNotificationBanner } from "./InAppNotificationBanner";
import { openPlatformSettings, PlatformSettingsDialog } from "./PlatformControls";
import { SavedWorkspaceDialogs, useSavedWorkspaces, type SavedWorkspace } from "./savedWorkspaces";
import {
  SECRETS_STATUS_CHANGED_EVENT,
  shellModuleChoices,
  useDesktop,
  useShellAlerts,
  useWorkspaceTabs,
  type ShellAttention,
  type ShellModuleChoice,
  type ShellWorkspaceTab,
} from "./shellChrome";
import { ModuleMenu, WorkspaceLauncher, type ShellSavedWorkspace } from "./ShellMenus";
import { WhatsNewNotice } from "./UpdateNotice";
import { WorkspaceCloseFlow, type WorkspaceCloseHandle } from "./WorkspaceCloseFlow";
import { WorkspaceWindowController, type WorkspaceWindowView } from "./workspaceWindowController";
import { dispatchDesktopEditAction, shouldHandleWorkspaceSaveShortcut } from "./editAction";
type OpenRecord = Platform.OpenRecord;

const WorkspaceCommandHeader = lazy(() => import("./WorkspaceCommandHeader"));

/* The home window holds one frame (an iframe) per open workspace it shows; frames ask it to open, select, close and
   so on (`workspaceWindowCommand`), and it answers with the open workspaces. The 48px workspace top bar renders
   directly in this top document above the workspace iframe so native window dragging, snapping, and overlays work
   without any cross-frame drag proxy. */

/** An open workspace as the Host lists it; `presentation` is what its frame keeps there (its unsaved state). */
export type OpenWorkspace = Omit<OpenRecord, "presentation"> & { presentation?: WorkspaceState | null };
/** Where a notification leads: a panel of its sender, in a workspace. */
export interface PanelNavigation { workspaceId: string; panel: string; state: Json }
/** Generic module panel target routed into a workspace frame. */
export interface WorkspaceOpenTarget {
  module: string;
  panelType: string;
  objectId: string;
  position?: PanelPosition | null;
  reuse?: boolean;
}
/** Generic module panel open request routed into a workspace frame. */
export interface WorkspaceOpenPanel {
  type: string;
  state?: Json;
  position?: PanelPosition | null;
}
/** Lightweight panel summary mirrored from a workspace frame to the top window for `PanelShell.list/active`. */
export interface WorkspacePanelSummary {
  ref: PanelRef;
  type: string;
  active: boolean;
}
/** Generic toast notice displayed inside a visible workspace frame (zero hardcoded module names). */
export interface WorkspaceToastNotice {
  message: string;
  tone?: "info" | "failed";
  actionLabel?: string | null;
  actionTarget?: WorkspaceOpenTarget | null;
}
/** Workspace header snapshot reported from a workspace frame to the top window (single ownership: modal/duplicate
    state lives only in the top window). */
export interface WorkspaceHeaderState {
  name: string;
  dirty: boolean;
  saving: boolean;
  autoSave: boolean;
  savedAt: string | null;
  snapshotId: string | null;
  canDuplicate: boolean;
}
/** What the home window asks of a frame. */
export type FrameRequest = {
  workspaceAction?: "status" | "save" | "save-derived" | "save-user" | "rename" | "toggle-auto-save";
  name?: string;
  addModuleKind?: string;
  notificationNavigation?: PanelNavigation;
  openTarget?: WorkspaceOpenTarget;
  openPanel?: WorkspaceOpenPanel;
  activatePanel?: PanelRef;
  closePanel?: { ref: PanelRef; force?: boolean };
  showToast?: WorkspaceToastNotice;
  stash?: boolean;
  flush?: boolean;
};
export type Command = { kind: "open"; snapshotId: string | null; name: string; presentation: WorkspaceState | null }
  | { kind: "select" | "new-window" | "close" | "detach"; id: string }
  | { kind: "reorder"; workspaceIds: string[] }
  | { kind: "open-target"; workspaceId: string; target: WorkspaceOpenTarget; notice?: WorkspaceToastNotice | null }
  | { kind: "show-toast"; workspaceId: string; toast: WorkspaceToastNotice }
  | { kind: "ready"; id: string }
  | { kind: "failed"; id: string; reason?: string }
  | { kind: "dirty"; id: string; dirty: boolean }
  | { kind: "header-state"; id: string; state: WorkspaceHeaderState }
  | { kind: "status-items"; id: string; items: Record<string, StatusItemValue> }
  | { kind: "panel-refs"; id: string; panels: WorkspacePanelSummary[] }
  | { kind: "save-error"; id: string; detail: string }
  | { kind: "open-palette" }
  | { kind: "request-save"; id: string }
  | { kind: "open-settings"; section?: string | null }
  | { kind: "close-settings" }
  | { kind: "navigate-home"; target: "home" | "community"; communityTarget?: CommunityOpenTarget }
  | { kind: "home" | "list" | "changed" };
export const workspaceWindowChannel = "talyx-workspace-window";
export const OPEN_PALETTE_EVENT = "talyx:open-palette";
export const REQUEST_SAVE_EVENT = "talyx:request-save";
export const WORKSPACE_SAVE_ERROR_EVENT = "talyx:workspace-save-error";
/** Tracks whether the top window is currently showing the Home/Workspaces/Community surface (vs a workspace shell),
    ensuring at most one element carries `#talyx-layout-manager-candidate` in the top document at any time. */
export const HomeSurfaceActiveContext = createContext(true);
export const workspaceFrameId = () => new URL(location.href).searchParams.get("workspaceFrame") === "1"
  ? new URL(location.href).searchParams.get("workspaceId") : null;

/** Top-window `PanelShell` adapter for module views mounted inside top-level `PlatformSettingsDialog`. */
export function createTopWindowPanelShell(options: {
  getActiveWorkspaceId: () => string | null;
  openTarget: (workspaceId: string, target: WorkspaceOpenTarget) => Promise<PanelRef>;
  openPanel: (workspaceId: string, input: WorkspaceOpenPanel) => Promise<PanelRef>;
  listPanels?: (workspaceId: string, type?: string) => PanelRef[];
  activePanel?: (workspaceId: string, type?: string) => PanelRef | null;
  activatePanel?: (workspaceId: string, ref: PanelRef) => Promise<void> | void;
  closePanel?: (workspaceId: string, ref: PanelRef, options?: { force?: boolean }) => Promise<void>;
  openSettings: (section?: string) => void;
  openCommunity: (target?: CommunityOpenTarget) => void;
}): PanelShell {
  const requireActiveWorkspace = (): string => {
    const activeId = options.getActiveWorkspaceId();
    if (!activeId) throw failure("ui_required", t("No workspace is shown in this window"));
    return activeId;
  };
  return {
    open: async (type, state, position) => {
      const activeId = requireActiveWorkspace();
      const parts = type.split(".");
      if (
        parts.length === 2
        && /^[^\s.]+$/.test(parts[0])
        && /^[^\s.]+$/.test(parts[1])
        && state !== null
        && typeof state === "object"
        && !Array.isArray(state)
      ) {
        const keys = Object.keys(state);
        const objectId = (state as Record<string, unknown>).objectId;
        if (keys.length === 1 && keys[0] === "objectId" && typeof objectId === "string" && objectId.trim()) {
          return await options.openTarget(activeId, {
            module: parts[0],
            panelType: parts[1],
            objectId,
            position,
          });
        }
      }
      return await options.openPanel(activeId, { type, state, position });
    },
    openTarget: async target => {
      const activeId = requireActiveWorkspace();
      return await options.openTarget(activeId, target);
    },
    list: type => {
      const activeId = options.getActiveWorkspaceId();
      if (!activeId || !options.listPanels) return [];
      return options.listPanels(activeId, type);
    },
    active: type => {
      const activeId = options.getActiveWorkspaceId();
      if (!activeId || !options.activePanel) return null;
      return options.activePanel(activeId, type);
    },
    activate: ref => {
      const activeId = requireActiveWorkspace();
      if (!options.activatePanel) throw failure("ui_required", t("No workspace is shown in this window"));
      void Promise.resolve(options.activatePanel(activeId, ref)).catch(() => undefined);
    },
    close: async (ref, closeOptions) => {
      const activeId = requireActiveWorkspace();
      if (!options.closePanel) throw failure("ui_required", t("No workspace is shown in this window"));
      await options.closePanel(activeId, ref, closeOptions);
    },
    settings: section => { options.openSettings(section); },
    community: target => {
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("talyx:settings-close"));
      options.openCommunity(target ?? null);
    },
  };
}

const errorDetail = (reason: unknown) => reason instanceof Error ? reason.message : String((reason as { message?: unknown })?.message ?? reason);

/** From a frame (or the home window itself): run a command in the home window; answers with the open workspaces. */
export function workspaceWindowCommand(command: Command): Promise<OpenWorkspace[]> {
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const receive = (event: MessageEvent) => {
      if (event.origin !== location.origin || event.source !== window.parent || event.data?.channel !== workspaceWindowChannel || event.data.command || event.data.requestId !== requestId) return;
      window.removeEventListener("message", receive);
      if (event.data.error) reject(new Error(event.data.error));
      else resolve(event.data.opened);
    };
    window.addEventListener("message", receive);
    window.parent.postMessage({ channel: workspaceWindowChannel, requestId, command }, location.origin);
  });
}

export function WorkspaceWindows({ home }: { home: ReactNode }) {
  return <TxToastProvider><WorkspaceWindowsBody home={home} /></TxToastProvider>;
}

function WorkspaceIframe({ id, name, active, controller, onFrameElement }: {
  id: string;
  name: string;
  active: boolean;
  controller: WorkspaceWindowController;
  onFrameElement: (id: string, frame: HTMLIFrameElement | null) => void;
}) {
  const [src] = useState(() => {
    const url = new URL(location.href);
    url.searchParams.set("workspaceId", id);
    url.searchParams.set("workspaceFrame", "1");
    url.hash = "";
    return url.href;
  });
  const setFrame = useCallback((frame: HTMLIFrameElement | null) => {
    controller.frame(id, frame);
    onFrameElement(id, frame);
  }, [controller, id, onFrameElement]);
  const onError = useCallback(() => controller.frameFailed(id), [controller, id]);
  return <iframe ref={setFrame} onError={onError}
    data-workspace-id={id} title={t("Workspace {name}", { name })}
    src={src} style={{ display: active ? "block" : "none", width: "100%", height: "100%", border: 0 }} />;
}

function WorkspaceWindowsBody({ home }: { home: ReactNode }) {
  const toast = useTxToast();
  const say = useCallback((title: string, failed = false) => toast({ title, tone: failed ? "failed" : "info" }), [toast]);
  const desktop = useDesktop();
  const [view, setView] = useState<WorkspaceWindowView>({ opened: [], owned: [], active: null, dirtyIds: [], headerStates: {} });
  const framesRef = useRef(new Map<string, HTMLIFrameElement>());
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = view.active;
  const viewRef = useRef(view);
  viewRef.current = view;

  const handleFrameElement = useCallback((id: string, frame: HTMLIFrameElement | null) => {
    if (frame) framesRef.current.set(id, frame);
    else framesRef.current.delete(id);
  }, []);

  const closeFlow = useRef<WorkspaceCloseHandle>(null);
  const [controller] = useState(() => new WorkspaceWindowController({
    show: setView, close: id => closeFlow.current!.close(id),
    fail: (message, retry) => toast({ id: "workspace-error", title: message, tone: "failed",
      ...(retry ? { duration: Infinity, action: { label: t("Retry"), onClick: retry } } : {}) }),
  }));
  useEffect(() => controller.start(), [controller]);

  // Keep the top window's theme layer (top bar, CommandPalette, SettingsDialog) synchronized with the active workspace
  // and restored to "global" when returning to Home / Workspaces / Community.
  useEffect(() => {
    let cancelled = false;
    let stop: (() => void) | null = null;
    void followTheme(platformRuntime().bridge, view.active).then(
      unsubscribe => {
        if (cancelled) unsubscribe();
        else stop = unsubscribe;
      },
      error => reportFrontendError("bootstrap", error),
    );
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [view.active]);

  // macOS Edit menu Undo/Redo closed loop: dispatch to deepest focused element (or active panel root) without
  // broadcasting on `window`, and only invoke native WebContents edit for unclaimed ordinary inputs outside Monaco.
  useEffect(() => {
    if (!desktop?.onEditAction) return;
    return desktop.onEditAction(action => {
      const frame = activeIdRef.current ? (framesRef.current.get(activeIdRef.current) ?? null) : null;
      dispatchDesktopEditAction(action, {
        rootDocument: document,
        activeFrame: frame,
        performNativeEdit: desktop.performNativeEdit,
      });
    });
  }, [desktop]);

  // Surface a clear recovery notice when the system credential store / keychain could not be unlocked.
  useEffect(() => {
    const runtime = platformRuntime();
    let alive = true;
    let shownProblem: string | null = null;
    const reportStatus = (status: Platform.SecretStoreStatus) => {
      if (!alive) return;
      if (!status.healthy || status.problem) {
        const message = status.problem?.message || t("Saved API keys and credentials could not be unlocked from the system credential store.");
        if (shownProblem === message) return;
        shownProblem = message;
        toast({
          id: "secret-store-problem",
          title: t("Credential store could not be unlocked"),
          detail: message,
          tone: "failed",
          duration: Infinity,
          action: { label: t("Recover…"), onClick: () => openPlatformSettings("general") },
        });
      } else if (shownProblem !== null) {
        shownProblem = null;
        toast({
          id: "secret-store-problem",
          title: t("Credential store is ready"),
          tone: "info",
          duration: 3000,
        });
      }
    };
    const check = () => {
      void runtime.ready()
        .then(() => runtime.platform["secrets.status"]?.({}))
        .then(status => { if (status) reportStatus(status); })
        .catch(() => undefined);
    };
    const onSecretsChanged = (event: Event) => {
      const detail = (event as CustomEvent<Platform.SecretStoreStatus | null>).detail;
      if (detail && typeof detail.healthy === "boolean") reportStatus(detail);
      else check();
    };
    check();
    window.addEventListener("focus", check);
    window.addEventListener(SECRETS_STATUS_CHANGED_EVENT, onSecretsChanged);
    const stopReconnect = runtime.bridge.onReconnect?.(() => { check(); });
    return () => {
      alive = false;
      window.removeEventListener("focus", check);
      window.removeEventListener(SECRETS_STATUS_CHANGED_EVENT, onSecretsChanged);
      stopReconnect?.();
    };
  }, [toast]);

  // macOS App Translocation / read-only DMG volume lightweight guidance notice.
  useEffect(() => {
    if (!desktop || desktop.platform !== "darwin") return;
    const onTranslocation = () => {
      toast({
        id: "macos-app-translocation",
        title: t("Move TALYX to Applications"),
        detail: t("TALYX is running from a temporary or read-only volume. Drag TALYX.app to Applications and reopen it there."),
        tone: "info",
        duration: Infinity,
      });
    };
    window.addEventListener("talyx:app-translocation", onTranslocation);
    window.dispatchEvent(new Event("talyx:check-app-translocation"));
    return () => window.removeEventListener("talyx:app-translocation", onTranslocation);
  }, [desktop, toast]);

  // Single-ownership workspace top-bar state (naming/save dialog, duplicate busy, launcher, saved catalog, module picker).
  const alerts = useShellAlerts();
  const moduleChoices = shellModuleChoices(alerts.faults);
  const catalog = useSavedWorkspaces();
  const [renamingSaved, setRenamingSaved] = useState<SavedWorkspace | null>(null);
  const [deletingSaved, setDeletingSaved] = useState<SavedWorkspace | null>(null);
  const [nameMode, setNameMode] = useState<"save" | "rename" | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [nameBusy, setNameBusy] = useState(false);
  const nameBusyRef = useRef(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [duplicating, setDuplicating] = useState(false);
  const duplicatingRef = useRef(false);
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [moduleMenu, setModuleMenu] = useState<HTMLElement | null>(null);

  useEffect(() => {
    if (launcherOpen) void catalog.refresh();
  }, [launcherOpen, catalog.refresh]);

  useEffect(() => {
    setNameMode(null);
    setNameError(null);
    setNameBusy(false);
    nameBusyRef.current = false;
    setModuleMenu(null);
  }, [view.active]);

  // Pause auto-save in the active workspace iframe while the Save/Rename dialog is open.
  const namingOpen = nameMode !== null;
  useEffect(() => {
    controller.setNamingOpen(namingOpen);
  }, [controller, namingOpen]);

  const activeRecord = view.active ? (view.opened.find(item => item.workspaceId === view.active) ?? null) : null;
  const activeHeader = view.active ? (view.headerStates[view.active] ?? null) : null;
  const activeWorkspaceName = activeHeader?.name ?? activeRecord?.name ?? t("Untitled");
  const activeSnapshotId = activeHeader ? activeHeader.snapshotId : (activeRecord?.snapshotId ?? null);
  const activeSavedAt = activeSnapshotId
    ? (activeHeader?.savedAt ?? catalog.saved.find(entry => entry.snapshotId === activeSnapshotId)?.savedAt ?? null)
    : null;

  const tabs = useWorkspaceTabs(view.opened.map(record => ({
    id: record.workspaceId,
    name: view.headerStates[record.workspaceId]?.name ?? record.name,
    dirty: view.headerStates[record.workspaceId]?.dirty ?? view.dirtyIds.includes(record.workspaceId),
  })));

  const runCommand = useCallback((value: Command) => {
    void workspaceWindowCommand(value).catch(reason => say(errorDetail(reason), true));
  }, [say]);

  const goHomeTo = useCallback((target: "home" | "community", communityTarget: CommunityOpenTarget = null) => {
    runCommand({ kind: "navigate-home", target, ...(target === "community" ? { communityTarget } : {}) });
  }, [runCommand]);

  // Register the top-window `kernel.shell` adapter so module views mounted in top-level `PlatformSettingsDialog`
  // (e.g. a module settings section invoking "Open in ...") delegate panel operations into the active workspace frame.
  useEffect(() => {
    const kernel = platformRuntime().kernel;
    const shell = createTopWindowPanelShell({
      getActiveWorkspaceId: () => activeIdRef.current,
      openTarget: (workspaceId, target) => controller.openTarget(workspaceId, target),
      openPanel: (workspaceId, input) => controller.openPanel(workspaceId, input),
      listPanels: (workspaceId, type) => controller.listPanels(workspaceId, type),
      activePanel: (workspaceId, type) => controller.activePanel(workspaceId, type),
      activatePanel: (workspaceId, ref) => controller.activatePanel(workspaceId, ref),
      closePanel: (workspaceId, ref, closeOptions) => controller.closePanel(workspaceId, ref, closeOptions),
      openSettings: section => openPlatformSettings(section),
      openCommunity: target => goHomeTo("community", target ?? null),
    });
    kernel.shell = shell;
    return () => {
      if (kernel.shell === shell) kernel.shell = undefined;
    };
  }, [controller, goHomeTo]);

  const reportSaveError = useCallback((targetId: string, reason: unknown) => {
    toast({
      id: "workspace-save-error",
      title: t("Workspace wasn't saved"),
      detail: errorDetail(reason),
      tone: "failed",
      duration: Infinity,
      action: {
        label: t("Retry"),
        onClick: () => {
          void controller.request(targetId, { workspaceAction: "save-user" })
            .then(() => { void catalog.refresh(); })
            .catch(next => reportSaveError(targetId, next));
        },
      },
    });
  }, [catalog.refresh, controller, toast]);

  const requestSaveFor = useCallback((targetId: string) => {
    const currentView = viewRef.current;
    const header = currentView.headerStates[targetId];
    const record = currentView.opened.find(item => item.workspaceId === targetId);
    if (header?.saving) return;
    const snapshotId = header ? header.snapshotId : (record?.snapshotId ?? null);
    const currentName = header?.name ?? record?.name ?? t("Untitled");
    if (!snapshotId) {
      setNameError(null);
      setNameInput(currentName === t("Untitled") ? "" : currentName);
      setNameMode("save");
      return;
    }
    void controller.request(targetId, { workspaceAction: "save-user" })
      .then(() => { void catalog.refresh(); })
      .catch(reason => reportSaveError(targetId, reason));
  }, [catalog.refresh, controller, reportSaveError]);

  useEffect(() => {
    const onRequestSave = (event: Event) => {
      const requestedId = (event as CustomEvent<{ id?: string } | null>).detail?.id ?? activeIdRef.current;
      if (requestedId && requestedId === activeIdRef.current) {
        requestSaveFor(requestedId);
      }
    };
    const onSaveError = (event: Event) => {
      const payload = (event as CustomEvent<{ id?: string; detail?: string } | null>).detail;
      const targetId = payload?.id ?? activeIdRef.current;
      if (!targetId) return;
      reportSaveError(targetId, payload?.detail ?? t("Workspace wasn't saved"));
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!activeIdRef.current) return;
      if (shouldHandleWorkspaceSaveShortcut(event)) {
        event.preventDefault();
        requestSaveFor(activeIdRef.current);
      }
    };
    window.addEventListener(REQUEST_SAVE_EVENT, onRequestSave);
    window.addEventListener(WORKSPACE_SAVE_ERROR_EVENT, onSaveError);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener(REQUEST_SAVE_EVENT, onRequestSave);
      window.removeEventListener(WORKSPACE_SAVE_ERROR_EVENT, onSaveError);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [reportSaveError, requestSaveFor]);

  const commitName = useCallback(async () => {
    const targetId = activeIdRef.current;
    const trimmed = nameInput.trim();
    if (!targetId || !trimmed || !nameMode || nameBusyRef.current) return;
    nameBusyRef.current = true;
    setNameBusy(true);
    setNameError(null);
    try {
      const action = nameMode === "save" ? "save-user" : "rename";
      await controller.request(targetId, { workspaceAction: action, name: trimmed });
      setNameMode(null);
      setNameError(null);
      void catalog.refresh();
      if (nameMode === "rename") say(t("Workspace renamed."));
    } catch (reason) {
      setNameError(errorDetail(reason));
    } finally {
      nameBusyRef.current = false;
      setNameBusy(false);
    }
  }, [catalog.refresh, controller, nameInput, nameMode, say]);

  const duplicateWorkspace = useCallback(async (sourceWorkspaceId: string, sourceName: string) => {
    if (duplicatingRef.current) return;
    duplicatingRef.current = true;
    setDuplicating(true);
    try {
      const copy = await platformRuntime().platform["workspace.copy"]({ workspaceId: sourceWorkspaceId });
      void catalog.refresh();
      await workspaceWindowCommand({ kind: "open", snapshotId: copy.snapshotId, name: copy.name, presentation: null });
      say(t("Saved {name}", { name: copy.name }));
    } catch (reason) {
      say(`${t("Couldn't duplicate {name}", { name: sourceName })}: ${errorDetail(reason)}`, true);
    } finally {
      duplicatingRef.current = false;
      setDuplicating(false);
    }
  }, [catalog.refresh, say]);

  const closeWorkspaceTab = useCallback((id: string) => {
    if (viewRef.current.headerStates[id]?.saving) {
      say(t("The workspace is still saving. Close it once that finishes."));
      return;
    }
    runCommand({ kind: "close", id });
  }, [runCommand, say]);

  const addModuleKind = useCallback((choice: ShellModuleChoice) => {
    const targetId = activeIdRef.current;
    if (!targetId) return;
    void controller.request(targetId, { addModuleKind: choice.kind }).catch(reason => say(errorDetail(reason), true));
  }, [controller, say]);

  const toggleAutoSave = useCallback(() => {
    const targetId = activeIdRef.current;
    if (!targetId) return;
    void controller.request(targetId, { workspaceAction: "toggle-auto-save" }).catch(reason => say(errorDetail(reason), true));
  }, [controller, say]);

  const openModulePicker = useCallback((anchor?: HTMLElement | null) => {
    setModuleMenu(anchor ?? document.querySelector<HTMLElement>(".talyx-ws-tab[aria-pressed='true']"));
  }, []);

  const openFault = useCallback((item: ShellAttention) => goHomeTo("community", item.id), [goHomeTo]);
  const selectTab = useCallback((tab: ShellWorkspaceTab) => runCommand({ kind: "select", id: tab.id }), [runCommand]);
  const reorderWorkspaces = useCallback((workspaceIds: string[]) => runCommand({ kind: "reorder", workspaceIds }), [runCommand]);
  const managePinnedModules = useCallback(() => goHomeTo("community", { half: "installed" }), [goHomeTo]);

  const openSnapshots = new Set(view.opened.map(record => record.snapshotId).filter(Boolean));
  const launcherItems: ShellSavedWorkspace[] = catalog.saved.map(item => ({
    id: item.snapshotId,
    name: item.name,
    savedAt: item.savedAt,
    open: openSnapshots.has(item.snapshotId),
  }));
  const savedItem = (item: ShellSavedWorkspace) => catalog.saved.find(entry => entry.snapshotId === item.id)!;
  const launcher = <WorkspaceLauncher
    saved={launcherItems}
    phase={catalog.phase}
    error={catalog.error}
    onRetry={() => void catalog.refresh()}
    onNew={() => runCommand({
      kind: "open",
      snapshotId: null,
      name: t("Untitled"),
      presentation: {
        workspaceId: crypto.randomUUID(),
        snapshotId: null,
        snapshotRevision: null,
        name: t("Untitled"),
        panels: [],
        activePanelId: null,
        dockLayout: null,
        changes: 0,
        savedChanges: 0,
      },
    })}
    onOpen={item => runCommand({ kind: "open", snapshotId: item.id, name: item.name, presentation: null })}
    onDuplicate={item => { const entry = savedItem(item); void duplicateWorkspace(entry.workspaceId, entry.name); }}
    onRename={item => setRenamingSaved(savedItem(item))}
    onDelete={item => setDeletingSaved(savedItem(item))}
    duplicateBusy={duplicating}
    external={{ open: launcherOpen, onOpenChange: setLauncherOpen }}
  />;

  return <>
    <WorkspaceCloseFlow ref={closeFlow} onClosing={id => controller.removeFrame(id)} onClosed={() => controller.refresh().then(() => undefined)}
      onError={reason => controller.fail(reason)}
      onWorkspaceAction={(id, action, name, options) => controller.request(
        id,
        action === "flush" ? { flush: true } : { workspaceAction: action, ...(name ? { name } : {}) },
        options,
      )} />
    <InAppNotificationBanner onNavigate={target => void controller.navigate(target).catch(reason => controller.fail(reason))} />
    <PlatformSettingsDialog activeWorkspaceId={view.active} activeWorkspaceName={view.active ? activeWorkspaceName : null} />
    <WhatsNewNotice />
    <HomeSurfaceActiveContext.Provider value={view.active === null}>
      <div hidden={view.active !== null} style={{ height: "100%" }}>{home}</div>
    </HomeSurfaceActiveContext.Provider>
    <div
      id={view.active !== null ? "talyx-layout-manager-candidate" : undefined}
      data-screen="workspace"
      hidden={view.active === null}
      style={{
        height: "calc(100dvh / var(--tx-ui-scale, 1))",
        display: view.active === null ? "none" : "flex",
        flexDirection: "column",
      }}
    >
      <ExperienceShellStyles />
      <div className="product" style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
        {view.active !== null && (
          <>
            <Suspense fallback={null}>
              <WorkspaceCommandHeader
                tabs={tabs}
                attention={alerts.faults}
                settingsAlert={alerts.settings}
                modules={moduleChoices}
                onCommunity={() => goHomeTo("community")}
                onFault={openFault}
                addWorkspace={launcher}
                onOpenLauncher={() => setLauncherOpen(true)}
                name={activeWorkspaceName}
                saving={activeHeader?.saving ?? false}
                autoSave={activeHeader?.autoSave ?? false}
                onToggleAutoSave={toggleAutoSave}
                savedAt={activeSavedAt}
                canDuplicate={activeHeader ? activeHeader.canDuplicate : activeSnapshotId !== null}
                duplicateBusy={duplicating}
                onDuplicate={() => void duplicateWorkspace(view.active!, activeWorkspaceName)}
                nameMode={nameMode}
                nameInput={nameInput}
                nameBusy={nameBusy}
                nameError={nameError}
                onBack={() => goHomeTo("home")}
                onError={message => say(message, true)}
                onNotice={message => say(message)}
                workspaceId={view.active}
                onSelectWorkspace={selectTab}
                onReorderWorkspaces={reorderWorkspaces}
                onOpenNewWindow={() => runCommand({ kind: "new-window", id: view.active! })}
                onCloseWorkspace={() => closeWorkspaceTab(view.active!)}
                onOpenTabInNewWindow={tab => runCommand({ kind: "new-window", id: tab.id })}
                onCloseTab={tab => closeWorkspaceTab(tab.id)}
                onAddModule={openModulePicker}
                onAddModuleKind={addModuleKind}
                onSave={() => requestSaveFor(view.active!)}
                onStartRename={() => { setNameError(null); setNameInput(activeWorkspaceName); setNameMode("rename"); }}
                onNameInput={value => { setNameInput(value); if (nameError) setNameError(null); }}
                onCommitName={() => void commitName()}
                onCancelName={() => { setNameMode(null); setNameError(null); }}
              />
            </Suspense>
            <ModuleMenu
              anchor={moduleMenu}
              modules={moduleChoices}
              onOpenChange={open => { if (!open) setModuleMenu(null); }}
              onPick={addModuleKind}
              onManageModules={managePinnedModules}
            />
            <SavedWorkspaceDialogs
              rename={renamingSaved}
              remove={deletingSaved}
              say={say}
              onClose={() => { setRenamingSaved(null); setDeletingSaved(null); }}
              onRenamed={() => { say(t("Workspace renamed.")); void catalog.refresh(); }}
              onDeleted={() => { say(t("Workspace deleted.")); void catalog.refresh(); }}
            />
          </>
        )}
        <div className="talyx-workspace-frames" style={{ flex: 1, minHeight: 0, position: "relative" }}>
          {view.owned.map(id => (
            <WorkspaceIframe
              key={id}
              id={id}
              name={view.opened.find(item => item.workspaceId === id)?.name ?? t("Untitled")}
              active={view.active === id}
              controller={controller}
              onFrameElement={handleFrameElement}
            />
          ))}
        </div>
      </div>
    </div>
  </>;
}
