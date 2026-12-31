import { t } from "./i18n";
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { failure, type CommunityOpenTarget, type Json, type PanelRef } from "@talyx/sdk";
import { platformRuntime } from "../kernel/runtime";
import type { FrontendKernel, PanelPosition } from "../kernel/registry";
import type { DockController } from "./ExperienceDockview";
import { change, hasDerivedChanges, undoFailedOpen, unsaved, type ShellPanel, type WorkspaceState } from "./workspaceChanges";
import { freshPanel } from "./workspacePersistence";
import { reloading } from "./workspaceFrameState";
import {
  workspaceWindowChannel,
  workspaceWindowCommand,
  type FrameRequest,
  type PanelNavigation,
  type WorkspaceOpenPanel,
  type WorkspaceOpenTarget,
  type WorkspaceToastNotice,
} from "./workspaceWindows";
import type { ShellModuleChoice } from "./shellChrome";

/** Ask the top window hosting the singleton `SettingsDialog` to close Settings when a panel activates inside a frame. */
export function notifyCloseSettings(): void {
  if (typeof window === "undefined") return;
  if (typeof window.parent?.postMessage === "function" && typeof window.addEventListener === "function") {
    void workspaceWindowCommand({ kind: "close-settings" }).catch(() => undefined);
  }
}

type Commit = (next: (current: WorkspaceState) => WorkspaceState) => void;

export interface FramePanelControls {
  dockControllerRef?: MutableRefObject<DockController | null>;
  saveWorkspace?: (name?: string) => Promise<{ snapshotId: string; workspaceId: string; name: string; savedAt: string; revision: string }>;
  renameWorkspace?: (name: string) => Promise<{ workspaceId: string; name: string }>;
  openCommunity?: (target?: CommunityOpenTarget) => void;
}

/** A frame's panels: adding, closing (asking the module first), activating; and the kernel's way to do the same for
    modules and AI (platform.panels.*). */
export function useFramePanels(
  ref: MutableRefObject<WorkspaceState | null>,
  commit: Commit,
  ready: boolean,
  say: (title: string, failed?: boolean) => void,
  controls?: FramePanelControls,
) {
  const kernel = platformRuntime().kernel;
  const [panelConfirm, setPanelConfirm] = useState<{ title: string; message: string; resolve: (ok: boolean) => void } | null>(null);
  const confirmedClose = useRef<string | null>(null);
  const pendingPlacements = useRef(new Map<string, PanelPosition>());
  const consumePanelPlacement = useCallback((id: string) => {
    const placement = pendingPlacements.current.get(id);
    pendingPlacements.current.delete(id);
    return placement;
  }, []);

  const addPanel = useCallback((panel: ShellPanel) => commit(current => change(current, { panels: [...current.panels, panel], activePanelId: panel.id })), [commit]);
  const addModuleByKind = useCallback((kind: string) => {
    try { addPanel(freshPanel(kind.replace(/^module:/, ""))); }
    catch (reason) { say(t("Module not added: {reason}", { reason: reason instanceof Error ? reason.message : String(reason) }), true); }
  }, [addPanel, say]);
  const addModule = useCallback((module: ShellModuleChoice) => {
    addModuleByKind(module.kind);
  }, [addModuleByKind]);
  const removePanel = useCallback((id: string, options?: { force?: boolean }) => {
    const decision = kernel.panels.get(id)?.instance.prepareLeave?.("close");
    if (decision?.decision === "block") {
      const reason = failure("conflict", decision.message ?? t("A module is busy"));
      say(reason.message);
      return reason;
    }
    const confirmed = confirmedClose.current === id;
    if (confirmed) confirmedClose.current = null;
    if (decision?.decision === "confirm" && !confirmed && !options?.force) {
      return failure("conflict", decision.message ?? t("Panel has unsaved changes. Close again with force to discard them."));
    }
    commit(current => {
      const panels = current.panels.filter(panel => panel.id !== id);
      return change(current, { panels, activePanelId: current.activePanelId === id ? panels[0]?.id ?? null : current.activePanelId });
    });
  }, [commit, kernel, say]);
  /** The dock asks before it closes a tab: a module may block, or want the user to confirm. */
  const requestPanelClose = useCallback(async (id: string): Promise<boolean> => {
    const decision = kernel.panels.get(id)?.instance.prepareLeave?.("close");
    if (decision?.decision === "block") { say(decision.message ?? t("A module is busy")); return false; }
    if (decision?.decision !== "confirm") return true;
    const title = ref.current?.panels.find(panel => panel.id === id)?.title ?? "panel";
    const ok = await new Promise<boolean>(resolve => setPanelConfirm({ title: t("Close {title}?", { title }), message: decision.message ?? t("Unsaved changes in this panel will be lost."), resolve }));
    if (ok) confirmedClose.current = id;
    return ok;
  }, [kernel, ref, say]);
  const activatePanel = useCallback((id: string) => commit(current =>
    current.activePanelId === id || !current.panels.some(panel => panel.id === id) ? current : change(current, { activePanelId: id }, { derived: true })), [commit]);

  const dockControllerRef = controls?.dockControllerRef;
  const saveWorkspaceFn = controls?.saveWorkspace;
  const renameWorkspaceFn = controls?.renameWorkspace;
  const openCommunityFn = controls?.openCommunity;

  useEffect(() => {
    if (!ready) return;
    const mounted = (panelRef: PanelRef) => { if (kernel.panels.get(panelRef.panelId)?.ref.mountId !== panelRef.mountId) throw failure("target_gone"); };
    kernel.shell = {
      open: async (type: string, state: Json, position?: PanelPosition | null): Promise<PanelRef> => {
        const declared = kernel.panelType(type);
        if (!declared) throw failure("unavailable");
        if (position?.referencePanelId && !ref.current?.panels.some(item => item.id === position.referencePanelId)) {
          throw failure("target_gone", t("Reference panel is not open"));
        }
        const id = `module-${crypto.randomUUID()}`;
        const panel: ShellPanel = { id, kind: `module:${declared.owner}`, title: declared.spec.title, state: { panelType: type, state } };
        const before = ref.current!;
        if (position) pendingPlacements.current.set(id, position);
        let stop = () => undefined as void;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          addPanel(panel);
          // Resolved with the mount that survives React's commit (StrictMode replays setup and cleanup).
          const resolved = await new Promise<PanelRef>((resolve, reject) => {
            const check = () => queueMicrotask(() => { const mountedPanel = kernel.panels.get(id); if (mountedPanel) resolve(mountedPanel.ref); });
            stop = kernel.change.watch(check);
            timer = setTimeout(() => reject(failure("unavailable", t("Panel did not mount"))), 10000);
            check();
          });
          notifyCloseSettings();
          return resolved;
        } catch (reason) {
          pendingPlacements.current.delete(id);
          commit(current => undoFailedOpen(current, before, id));
          throw reason;
        } finally { stop(); if (timer) clearTimeout(timer); }
      },
      activate: panelRef => {
        mounted(panelRef);
        activatePanel(panelRef.panelId);
        notifyCloseSettings();
      },
      close: async (panelRef, options) => {
        mounted(panelRef);
        const denied = removePanel(panelRef.panelId, options);
        if (denied) throw denied;
      },
      settings: section => {
        void workspaceWindowCommand({ kind: "open-settings", section: section ?? null }).catch(() => undefined);
      },
      community: target => { openCommunityFn?.(target ?? null); },
      panelLayout: panelId => dockControllerRef?.current?.panelLayout(panelId) ?? null,
      arrange: input => {
        if (!dockControllerRef?.current) throw failure("unavailable", t("Workspace dock is not ready"));
        dockControllerRef.current.arrange(input);
      },
      saveWorkspace: name => {
        if (!saveWorkspaceFn) throw failure("unavailable", t("Workspace cannot be saved right now"));
        return saveWorkspaceFn(name);
      },
      renameWorkspace: name => {
        if (!renameWorkspaceFn) throw failure("unavailable", t("Workspace cannot be renamed right now"));
        return renameWorkspaceFn(name);
      },
    };
    return () => { kernel.shell = undefined; };
  }, [ready, activatePanel, addPanel, commit, kernel, ref, removePanel, dockControllerRef, saveWorkspaceFn, renameWorkspaceFn, openCommunityFn]);

  return { addModule, addModuleByKind, removePanel, requestPanelClose, activatePanel, consumePanelPlacement, panelConfirm, setPanelConfirm };
}

/** Extract a reusable `openTarget` when notification state holds only a non-empty `objectId` for a `module.panel` target. */
export function extractOpenTarget(target: Pick<PanelNavigation, "panel" | "state">): { module: string; panelType: string; objectId: string } | null {
  const parts = target.panel.split(".");
  if (parts.length !== 2 || !/^[^\s.]+$/.test(parts[0]) || !/^[^\s.]+$/.test(parts[1])) return null;
  const state = target.state;
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  const keys = Object.keys(state);
  if (keys.length !== 1 || keys[0] !== "objectId") return null;
  const objectId = (state as Record<string, unknown>).objectId;
  if (typeof objectId !== "string" || !objectId.trim()) return null;
  return { module: parts[0], panelType: parts[1], objectId };
}

/** Route a notification click to an existing target panel when possible, otherwise open the declared panel state. */
export async function navigateNotificationPanel(
  kernel: Pick<FrontendKernel, "openTarget" | "openPanel" | "shell">,
  target: PanelNavigation,
  workspaceId: string,
): Promise<void> {
  if (target.workspaceId !== workspaceId) throw new Error(t("This notification belongs to another workspace."));
  const openTarget = extractOpenTarget(target);
  const ref = openTarget
    ? await kernel.openTarget(openTarget)
    : await kernel.openPanel("platform", { type: target.panel, state: target.state });
  notifyCloseSettings();
  kernel.shell!.activate(ref);
}

/** Handle one frame request from the home window (`status`, `save`, `save-derived`, `save-user`, `rename`,
    `toggle-auto-save`, `addModuleKind`, `flush`, `openTarget`, `showToast`, or notification navigation). */
export async function answerFrameRequest(
  request: FrameRequest,
  deps: {
    workspaceId: string;
    current: () => WorkspaceState | null;
    prepareLeave: () => readonly { decision: "allow" | "confirm" | "block"; message?: string }[];
    navigate: (target: PanelNavigation) => Promise<void>;
    openTarget?: (target: WorkspaceOpenTarget) => Promise<unknown>;
    openPanel?: (input: WorkspaceOpenPanel) => Promise<unknown>;
    activatePanel?: (ref: PanelRef) => void;
    closePanel?: (ref: PanelRef, options?: { force?: boolean }) => Promise<void>;
    showToast?: (notice: WorkspaceToastNotice) => void;
    save: (nameOverride?: string, options?: { silent?: boolean }) => Promise<unknown>;
    saveUser?: (nameOverride?: string) => Promise<unknown>;
    rename?: (name: string) => Promise<unknown>;
    toggleAutoSave?: () => Promise<unknown>;
    addModuleKind?: (kind: string) => void;
    flush?: () => Promise<void>;
  },
): Promise<boolean> {
  if (request.flush) {
    await deps.flush?.();
    return false;
  }
  if (request.addModuleKind) {
    deps.addModuleKind?.(request.addModuleKind);
    return false;
  }
  if (request.notificationNavigation) {
    await deps.navigate(request.notificationNavigation);
    return false;
  }
  if (request.activatePanel) {
    deps.activatePanel?.(request.activatePanel);
    return false;
  }
  if (request.closePanel) {
    await deps.closePanel?.(request.closePanel.ref, { force: request.closePanel.force });
    return false;
  }
  if (request.openTarget || request.openPanel || request.showToast) {
    if (request.openTarget) {
      await deps.openTarget?.(request.openTarget);
    }
    if (request.openPanel) {
      await deps.openPanel?.(request.openPanel);
    }
    if (request.showToast) {
      deps.showToast?.(request.showToast);
    }
    return false;
  }
  if (request.workspaceAction === "save-user") {
    if (deps.saveUser) await deps.saveUser(request.name);
    else await deps.save(request.name);
    return false;
  }
  if (request.workspaceAction === "rename") {
    if (!deps.rename) throw new Error(t("Workspace cannot be renamed right now"));
    await deps.rename(request.name ?? "");
    return false;
  }
  if (request.workspaceAction === "toggle-auto-save") {
    await deps.toggleAutoSave?.();
    return false;
  }
  if (request.workspaceAction === "save") {
    await deps.save(request.name);
    if (unsaved(deps.current()!)) throw new Error(t("The workspace has newer unsaved changes. Save again before closing."));
    return false;
  }
  if (request.workspaceAction === "save-derived") {
    const current = deps.current();
    if (!current || current.snapshotId === null || unsaved(current) || !hasDerivedChanges(current)) return false;
    if (deps.prepareLeave().some(decision => decision.decision !== "allow")) return false;
    await deps.save(undefined, { silent: true });
    return true;
  }
  const decisions = deps.prepareLeave();
  const blocked = decisions.find(decision => decision.decision === "block");
  if (blocked) throw new Error(blocked.message ?? t("A module is busy"));
  return unsaved(deps.current()!) || decisions.some(decision => decision.decision === "confirm");
}

/** What the home window asks of this frame: whether it has unsaved changes, to save/rename/toggle auto-save, to add a
    module from the top bar, to go to a notification's panel, to open a module target or display a toast notice, or to
    keep its unsaved changes in the tab before the page reloads for a restarted Host. */
export function useFrameRequests(
  workspaceId: string,
  ref: MutableRefObject<WorkspaceState | null>,
  ready: boolean,
  live: (current: WorkspaceState) => WorkspaceState,
  save: (nameOverride?: string, options?: { silent?: boolean }) => Promise<unknown>,
  flush?: () => Promise<void>,
  onShowToast?: (notice: WorkspaceToastNotice) => void,
  extra?: {
    saveUser?: (nameOverride?: string) => Promise<unknown>;
    rename?: (name: string) => Promise<unknown>;
    toggleAutoSave?: () => Promise<unknown>;
    addModuleKind?: (kind: string) => void;
  },
) {
  const extraRef = useRef(extra);
  extraRef.current = extra;
  useEffect(() => {
    if (!ready) return;
    const kernel = platformRuntime().kernel;
    const answer = (request: FrameRequest, onOpenedPanel: (panelRef: PanelRef) => void): Promise<boolean> => answerFrameRequest(request, {
      workspaceId,
      current: () => ref.current,
      prepareLeave: () => kernel.prepareLeave("close"),
      navigate: target => navigateNotificationPanel(kernel, target, workspaceId),
      openTarget: async target => {
        const panelRef = await kernel.openTarget(target);
        onOpenedPanel(panelRef);
        notifyCloseSettings();
        kernel.shell?.activate(panelRef);
      },
      openPanel: async input => {
        const panelRef = await kernel.openPanel("platform", input);
        onOpenedPanel(panelRef);
        notifyCloseSettings();
        kernel.shell?.activate(panelRef);
      },
      activatePanel: panelRef => {
        if (!kernel.shell) throw failure("ui_required", t("No workspace is shown in this window"));
        kernel.shell.activate(panelRef);
      },
      closePanel: async (panelRef, options) => {
        if (!kernel.shell) throw failure("ui_required", t("No workspace is shown in this window"));
        await kernel.shell.close(panelRef, options);
      },
      showToast: onShowToast,
      save,
      saveUser: name => extraRef.current?.saveUser ? extraRef.current.saveUser(name) : save(name),
      rename: name => extraRef.current?.rename ? extraRef.current.rename(name) : Promise.reject(new Error(t("Workspace cannot be renamed right now"))),
      toggleAutoSave: () => extraRef.current?.toggleAutoSave ? extraRef.current.toggleAutoSave() : Promise.resolve(),
      addModuleKind: kind => extraRef.current?.addModuleKind?.(kind),
      flush,
    });
    const receive = (event: MessageEvent) => {
      if (event.origin !== location.origin || event.source !== window.parent || event.data?.channel !== workspaceWindowChannel || !event.data.requestId || event.data.command) return;
      const { requestId, ...request } = event.data as FrameRequest & { requestId: string };
      if (request.stash) {
        try {
          window.parent.postMessage({ channel: workspaceWindowChannel, requestId, recovery: live(ref.current!) }, location.origin);
        } catch (reason) {
          window.parent.postMessage({ channel: workspaceWindowChannel, requestId, error: String(reason) }, location.origin);
        }
        return;
      }
      if (!(request.workspaceAction || request.addModuleKind || request.notificationNavigation || request.openTarget || request.openPanel || request.activatePanel || request.closePanel || request.showToast || request.flush)) return;
      let openedPanelRef: PanelRef | undefined;
      void answer(request, panelRef => { openedPanelRef = panelRef; }).then(
        value => window.parent.postMessage(
          { channel: workspaceWindowChannel, requestId, unsaved: value, ...(openedPanelRef ? { panelRef: openedPanelRef } : {}) },
          location.origin,
        ),
        reason => window.parent.postMessage({ channel: workspaceWindowChannel, requestId, error: reason instanceof Error ? reason.message : String(reason) }, location.origin),
      );
    };
    const allowReload = () => { reloading.forHost = true; };
    window.addEventListener("talyx:reload-stashed", allowReload);
    window.addEventListener("message", receive);
    return () => {
      window.removeEventListener("message", receive);
      window.removeEventListener("talyx:reload-stashed", allowReload);
    };
  }, [workspaceId, ready, live, ref, save, flush, onShowToast]);
}
