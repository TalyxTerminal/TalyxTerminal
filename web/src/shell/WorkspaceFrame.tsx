import { t } from "./i18n";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { SerializedDockview } from "dockview-react";
import { failure, isImeComposing, translator, useTxToast, type CommunityOpenTarget, type Platform } from "@talyx/sdk";
import type { JsonValue } from "@talyx/sdk-ui";
import { platformRuntime } from "../kernel/runtime";
import { RegisteredPanelHost } from "../kernel/RegisteredPanelHost";
import { ExperienceShellStyles } from "./ExperienceShellStyles";
import { ExperienceDockview, type DockController } from "./ExperienceDockview";
import { ModulePresentationContext } from "./dockParts";
import { ModuleMenu, ShellConfirm } from "./ShellMenus";
import { readModuleFaults, shellModuleChoices } from "./shellChrome";
import { change, followSaved, saveWorkspace, unsaved, type ShellPanel } from "./workspaceChanges";
import { composeWorkspace, renameSavedWorkspace, rollbackSaved, writeSaved } from "./workspacePersistence";
import { useWorkspaceAutoSave } from "./workspaceAutoSave";
import { detail, useWorkspaceFrameState } from "./workspaceFrameState";
import { notifyCloseSettings, useFramePanels, useFrameRequests } from "./workspaceFramePanels";
import { BANNER_WINDOW_ACTIVE_EVENT } from "./InAppNotificationBanner";
import { hasPrimaryShortcutModifier, shouldHandleWorkspaceSaveShortcut } from "./editAction";
import {
  workspaceFrameId,
  workspaceWindowChannel,
  workspaceWindowCommand,
  type WorkspaceHeaderState,
  type WorkspaceToastNotice,
} from "./workspaceWindows";

function PanelView({ panel, onActivate, onTitle, onState, registerState }: {
  panel: ShellPanel; onActivate: () => void; onTitle: (title: string) => void;
  onState: (state: JsonValue, how?: { derived: boolean }) => void; registerState: (id: string, read: (() => JsonValue) | null) => void;
}) {
  const presentation = useContext(ModulePresentationContext);
  return <RegisteredPanelHost id={panel.id} owner={panel.kind.slice("module:".length)} state={panel.state} title={panel.title}
    active={presentation.active} visible={presentation.visible} onActivate={onActivate} onTitleChange={onTitle}
    onStateChange={onState} registerState={registerState} />;
}

/** One open workspace in its own frame: its Dockview panels, saving/renaming, and header-state sync to the top bar. */
export function WorkspaceFrame() {
  const workspaceId = workspaceFrameId()!;
  const kernel = platformRuntime().kernel;
  const toast = useTxToast();
  const say = useCallback((title: string, failed = false) => toast({ title, tone: failed ? "failed" : "info" }), [toast]);
  const layoutReader = useRef<(() => SerializedDockview) | null>(null);
  const dockControllerRef = useRef<DockController | null>(null);
  const dirtyRef = useRef(false);
  const { workspace, runtimeReady, ref, commit, readers, live, flush, syncDirty, rolledBackSaves } = useWorkspaceFrameState(workspaceId, say, layoutReader, dirtyRef);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [renamingCurrent, setRenamingCurrent] = useState(false);
  const renamingCurrentRef = useRef(false);
  const [namingOpen, setNamingOpen] = useState(false);
  const [, bumpKernel] = useState(0);
  useEffect(() => kernel.change.watch(() => bumpKernel(value => value + 1)), [kernel]);
  const isDirty = Boolean(workspace && (unsaved(workspace) || kernel.prepareLeave("close").some(decision => decision.decision !== "allow")));
  dirtyRef.current = isDirty;
  useEffect(() => {
    if (!workspace) return;
    void workspaceWindowCommand({ kind: "dirty", id: workspaceId, dirty: isDirty }).catch(() => undefined);
    void syncDirty(isDirty).catch(() => undefined);
  }, [workspace, workspaceId, isDirty, syncDirty]);

  const moduleChoices = shellModuleChoices(readModuleFaults());
  const [moduleMenu, setModuleMenu] = useState<HTMLElement | null>(null);

  const save = useCallback(async (nameOverride?: string, options?: { silent?: boolean }): Promise<Platform.Saved> => {
    if (savingRef.current) throw failure("conflict", t("The workspace is already saving"));
    const trimmed = nameOverride?.trim();
    if (nameOverride !== undefined && !trimmed) {
      throw failure("invalid_input", t("Workspace name cannot be empty"));
    }
    savingRef.current = true; setSaving(true);
    try {
      const displayName = (owner: string) => translator(owner)(kernel.definitions.get(owner)?.name ?? owner);
      const prepFailures: string[] = [];
      for (const panel of [...kernel.panels.values()]) {
        if (panel.scope.disposed || !panel.instance.prepareSave) continue;
        try {
          await panel.instance.prepareSave();
        } catch (reason) {
          prepFailures.push(`${displayName(panel.ctx.moduleId)}: ${detail(reason)}`);
        }
      }
      if (prepFailures.length > 0) throw new Error(prepFailures.join("; "));
      const current = ref.current!, captured = current.changes, capturedDerived = current.derivedChanges ?? 0;
      const effectiveName = (trimmed || current.name.trim() || t("Untitled")).trim();
      const composed = composeWorkspace(current, layoutReader.current?.() ?? current.dockLayout, id => readers.current.get(id)?.());
      const receipt = await saveWorkspace(
        commit,
        captured,
        () => writeSaved({ name: effectiveName, workspace: composed,
          replace: current.snapshotId ? { snapshotId: current.snapshotId, revision: current.snapshotRevision } : null }),
        // Each module persists what this Save captured.
        saved => kernel.workspace.saved({ workspaceId, snapshotId: saved.snapshotId, panels: composed.panels }, displayName),
        // Restore prior snapshot (or delete unfinished first snapshot) if any module fails to persist.
        saved => rollbackSaved({ snapshotId: saved.snapshotId, revision: saved.revision }),
        rolledBackSaves.current,
        capturedDerived,
      );
      if (effectiveName !== current.name) {
        commit(latest => latest.name === current.name ? { ...latest, name: effectiveName } : latest);
      }
      if (!options?.silent) {
        say(unsaved(ref.current!) ? t("Saved; newer changes remain unsaved.") : t("Workspace saved."));
      }
      return receipt;
    } finally { savingRef.current = false; setSaving(false); }
  }, [commit, workspaceId, kernel, readers, ref, rolledBackSaves, say]);

  const renameInMemory = useCallback(async (nextName: string): Promise<{ workspaceId: string; name: string }> => {
    const trimmed = nextName.trim();
    if (!trimmed) throw failure("invalid_input", t("Workspace name cannot be empty"));
    commit(current => current.name === trimmed ? current : change(current, { name: trimmed }));
    return { workspaceId, name: trimmed };
  }, [commit, workspaceId]);

  const renameFromParent = useCallback(async (nextName: string): Promise<void> => {
    const trimmed = nextName.trim();
    const current = ref.current;
    if (!trimmed) throw failure("invalid_input", t("Workspace name cannot be empty"));
    if (!current) throw failure("unavailable", t("Workspace is not ready"));
    if (current.snapshotId !== null) {
      if (trimmed === current.name) return;
      if (renamingCurrentRef.current || savingRef.current) {
        throw failure("conflict", t("The workspace is already saving"));
      }
      renamingCurrentRef.current = true;
      setRenamingCurrent(true);
      try {
        const receipt = await renameSavedWorkspace({
          snapshotId: current.snapshotId,
          expectedRevision: current.snapshotRevision,
          name: trimmed,
        });
        commit(latest => followSaved(latest, {
          kind: "saved",
          snapshotId: receipt.snapshotId,
          name: trimmed,
          revision: receipt.revision,
          savedAt: receipt.savedAt,
        }));
      } finally {
        renamingCurrentRef.current = false;
        setRenamingCurrent(false);
      }
      return;
    }
    if (trimmed !== current.name) {
      commit(latest => change(latest, { name: trimmed }));
    }
  }, [commit, ref]);

  const goHomeTo = useCallback((target: "home" | "community", communityTarget: CommunityOpenTarget = null) => {
    void workspaceWindowCommand({
      kind: "navigate-home",
      target,
      ...(target === "community" ? { communityTarget } : {}),
    }).catch(reason => say(detail(reason), true));
  }, [say]);

  const panels = useFramePanels(ref, commit, workspace !== null, say, {
    dockControllerRef,
    saveWorkspace: name => save(name),
    renameWorkspace: renameInMemory,
    openCommunity: target => goHomeTo("community", target ?? null),
  });
  const managePinnedModules = useCallback(() => goHomeTo("community", { half: "installed" }), [goHomeTo]);

  // Route auto-save errors to the top window's single toast layer so manual + auto-save errors deduplicate by id.
  const reportSaveError = useCallback((reason: unknown) => {
    void workspaceWindowCommand({ kind: "save-error", id: workspaceId, detail: detail(reason) }).catch(() => undefined);
  }, [workspaceId]);

  const { autoSave, toggleAutoSave, resetAutoSaveFailure } = useWorkspaceAutoSave({
    workspace,
    saving,
    blocked: renamingCurrent || namingOpen,
    onSaveSilent: useCallback(async () => { await save(undefined, { silent: true }); }, [save]),
    onSaveError: reportSaveError,
  });

  const saveFromParent = useCallback(async (nameOverride?: string) => {
    resetAutoSaveFailure();
    return await save(nameOverride);
  }, [resetAutoSaveFailure, save]);

  const headerState = useMemo<WorkspaceHeaderState | null>(() => {
    if (!workspace) return null;
    return {
      name: workspace.name,
      dirty: isDirty,
      saving,
      autoSave,
      savedAt: workspace.snapshotId ? (workspace.lastSavedAt ?? null) : null,
      snapshotId: workspace.snapshotId,
      canDuplicate: workspace.snapshotId !== null,
    };
  }, [workspace, isDirty, saving, autoSave]);
  const headerStateRef = useRef<WorkspaceHeaderState | null>(null);
  headerStateRef.current = headerState;

  useEffect(() => {
    if (!headerState) return;
    void workspaceWindowCommand({ kind: "header-state", id: workspaceId, state: headerState }).catch(() => undefined);
  }, [workspaceId, headerState]);

  const statusItemsJsonRef = useRef<string>("");
  const syncStatusItems = useCallback((force = false) => {
    const entries = [...kernel.statusValues.entries()].sort(([a], [b]) => a.localeCompare(b));
    const items = Object.fromEntries(entries);
    const serialized = JSON.stringify(items);
    if (!force && serialized === statusItemsJsonRef.current) return;
    statusItemsJsonRef.current = serialized;
    void workspaceWindowCommand({ kind: "status-items", id: workspaceId, items }).catch(() => undefined);
  }, [kernel, workspaceId]);

  const panelRefsJsonRef = useRef<string>("");
  const syncPanelRefs = useCallback((force = false) => {
    const livePanels = [...kernel.panels.values()]
      .filter(panel => !panel.scope.disposed)
      .map(panel => ({ ref: panel.ref, type: panel.type, active: panel.active.get() }));
    const serialized = JSON.stringify(livePanels);
    if (!force && serialized === panelRefsJsonRef.current) return;
    panelRefsJsonRef.current = serialized;
    void workspaceWindowCommand({ kind: "panel-refs", id: workspaceId, panels: livePanels }).catch(() => undefined);
  }, [kernel, workspaceId]);

  useEffect(() => {
    syncStatusItems(false);
    syncPanelRefs(false);
    const stop = kernel.change.watch(() => {
      syncStatusItems(false);
      syncPanelRefs(false);
    });
    return () => {
      stop();
      statusItemsJsonRef.current = "";
      panelRefsJsonRef.current = "";
      void workspaceWindowCommand({ kind: "status-items", id: workspaceId, items: {} }).catch(() => undefined);
      void workspaceWindowCommand({ kind: "panel-refs", id: workspaceId, panels: [] }).catch(() => undefined);
    };
  }, [kernel, workspaceId, syncStatusItems, syncPanelRefs]);

  // Whether this frame is currently displayed (or naming modal is open) comes from the top window;
  // resend latest header, status, and panel-ref snapshots when shown.
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin !== location.origin || event.source !== window.parent || event.data?.channel !== workspaceWindowChannel) return;
      if (typeof event.data.namingOpen === "boolean") {
        setNamingOpen(event.data.namingOpen);
      }
      if (typeof event.data.displayed === "boolean") {
        kernel.displayed.set(event.data.displayed);
        if (event.data.displayed) {
          if (headerStateRef.current) {
            void workspaceWindowCommand({ kind: "header-state", id: workspaceId, state: headerStateRef.current }).catch(() => undefined);
          }
          syncStatusItems(true);
          syncPanelRefs(true);
        }
      }
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [kernel, workspaceId, syncStatusItems, syncPanelRefs]);

  // Propagate iframe focus/pointer activity to the outer shell so multi-window banner ownership tracks active workspaces.
  useEffect(() => {
    if (window.parent === window) return;
    const notify = () => {
      try {
        window.parent.dispatchEvent(new Event(BANNER_WINDOW_ACTIVE_EVENT));
      } catch { /* parent unreachable */ }
    };
    window.addEventListener("focus", notify);
    window.addEventListener("pointerdown", notify, true);
    return () => {
      window.removeEventListener("focus", notify);
      window.removeEventListener("pointerdown", notify, true);
    };
  }, []);

  // Forward primary workspace shortcuts (Cmd/Ctrl+K command palette, Cmd/Ctrl+S save) to the top window in bubble
  // phase so child code editors (e.g. Monaco) save their files first without triggering Save Workspace.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event)) return;
      if (shouldHandleWorkspaceSaveShortcut(event)) {
        event.preventDefault();
        void workspaceWindowCommand({ kind: "request-save", id: workspaceId }).catch(() => undefined);
      } else if (hasPrimaryShortcutModifier(event) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        void workspaceWindowCommand({ kind: "open-palette" }).catch(() => undefined);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [workspaceId]);

  const showFrameToast = useCallback((notice: WorkspaceToastNotice) => {
    toast({
      title: notice.message,
      tone: notice.tone ?? "info",
      ...(notice.actionLabel && notice.actionTarget
        ? {
          duration: 10000,
          action: {
            label: notice.actionLabel,
            onClick: () => {
              void kernel.openTarget(notice.actionTarget!)
                .then(panelRef => {
                  notifyCloseSettings();
                  kernel.shell?.activate(panelRef);
                })
                .catch(reason => say(detail(reason), true));
            },
          },
        }
        : {}),
    });
  }, [kernel, say, toast]);

  useFrameRequests(workspaceId, ref, workspace !== null, live, save, flush, showFrameToast, {
    saveUser: saveFromParent,
    rename: renameFromParent,
    toggleAutoSave,
    addModuleKind: panels.addModuleByKind,
  });

  // Announce ready only after useFramePanels (kernel.shell) and useFrameRequests (message listener) have mounted
  // and platformRuntime().ready() has finished activating enabled module frontends.
  const announcedReadyFor = useRef<string | null>(null);
  useEffect(() => {
    if (!workspace || !runtimeReady || announcedReadyFor.current === workspaceId) return;
    announcedReadyFor.current = workspaceId;
    void workspaceWindowCommand({ kind: "ready", id: workspaceId }).catch(() => undefined);
  }, [workspace, runtimeReady, workspaceId]);

  const openModulePicker = useCallback((anchor?: HTMLElement | null) => {
    if (anchor) setModuleMenu(anchor);
  }, []);

  if (!workspace) return <ExperienceShellStyles />;
  const { panelConfirm, setPanelConfirm } = panels;

  return <div data-screen="workspace" id="talyx-layout-manager-candidate">
    <ExperienceShellStyles />
    <div className="product">
      <ModuleMenu anchor={moduleMenu} modules={moduleChoices} onOpenChange={open => { if (!open) setModuleMenu(null); }} onPick={panels.addModule} onManageModules={managePinnedModules} />
      <ShellConfirm open={panelConfirm !== null} title={panelConfirm?.title ?? ""} confirm={t("Close")}
        onCancel={() => { panelConfirm?.resolve(false); setPanelConfirm(null); }}
        onConfirm={() => { panelConfirm?.resolve(true); setPanelConfirm(null); }}>
        <p>{panelConfirm?.message}</p>
      </ShellConfirm>
      <main>
        <section className="screen is-active">
          <div aria-label={t("TALYX workspace")} data-workspace-screen="operate"
            style={{ background: "var(--tx-panel)", fontFamily: "var(--tx-font)", height: "100%", minHeight: 0, minWidth: 0, overflow: "hidden" }}>
            {/* Dockview's sashes and drag overlays carry their own z-index; isolating the dock keeps them under dialogs such as Settings. */}
            <div className="workspace-shell workspace-shell-dock-only" aria-label={t("Workspace module dock")} data-workspace-surface="dockview"
              style={{ height: "100%", minHeight: 0, minWidth: 0, overflow: "hidden", isolation: "isolate" }}>
              <ExperienceDockview panels={workspace.panels} activePanelId={workspace.activePanelId} initialLayout={workspace.dockLayout}
                  renderModule={panel => <PanelView panel={panel} onActivate={() => panels.activatePanel(panel.id)}
                    onTitle={title => commit(current => {
                      const target = current.panels.find(item => item.id === panel.id);
                      if (!target || target.title === title) return current;
                      return change(current, { panels: current.panels.map(item => item.id === panel.id ? { ...item, title } : item) }, { derived: true });
                    })}
                    onState={(state, how) => commit(current => {
                      const target = current.panels.find(item => item.id === panel.id);
                      if (!target || JSON.stringify(target.state) === JSON.stringify(state)) return current;
                      return change(current, { panels: current.panels.map(item => item.id === panel.id ? { ...item, state } : item) }, how);
                    })}
                    registerState={(id, read) => { if (read) readers.current.set(id, read); else readers.current.delete(id); }} />}
                  onActivatePanel={panels.activatePanel} onRemovePanel={panels.removePanel} onRequestRemovePanel={panels.requestPanelClose}
                  onLayoutChange={(dockLayout, source) => commit(current => {
                    if (source === "panel-sync" && JSON.stringify(current.dockLayout) === JSON.stringify(dockLayout)) return current;
                    return change(current, { dockLayout }, { derived: source === "panel-sync" });
                  })}
                  registerLayoutReader={reader => { layoutReader.current = reader; }}
                  registerDockController={controller => { dockControllerRef.current = controller; }}
                  consumePanelPlacement={panels.consumePanelPlacement}
                  onAddModule={openModulePicker} modules={moduleChoices} onAddModuleKind={panels.addModule} onManageModules={managePinnedModules} />
            </div>
          </div>
        </section>
      </main>
    </div>
  </div>;
}
