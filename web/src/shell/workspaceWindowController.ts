import { t } from "./i18n";
import { platformRuntime } from "../kernel/runtime";
import type { StatusItemValue } from "../kernel/registry";
import type { PanelRef, Subscription } from "@talyx/sdk";
import {
  OPEN_PALETTE_EVENT,
  REQUEST_SAVE_EVENT,
  WORKSPACE_SAVE_ERROR_EVENT,
  workspaceWindowChannel as channel,
  type Command,
  type FrameRequest,
  type OpenWorkspace,
  type PanelNavigation,
  type WorkspaceHeaderState,
  type WorkspaceOpenPanel,
  type WorkspaceOpenTarget,
  type WorkspacePanelSummary,
  type WorkspaceToastNotice,
} from "./workspaceWindows";
import type {} from "../kernel/desktop";

import { stashUnsaved, unsaved, type WorkspaceState } from "./workspaceChanges";

export interface WorkspaceWindowView {
  opened: OpenWorkspace[];
  owned: string[];
  active: string | null;
  dirtyIds: string[];
  headerStates: Record<string, WorkspaceHeaderState>;
}
type View = WorkspaceWindowView;
interface FrameWaiter { resolve: () => void; reject: (error: Error) => void }
export interface ControllerTimeouts { readyMs?: number; replyMs?: number; saveMs?: number; remoteMs?: number }

const DEFAULT_TIMEOUTS = { readyMs: 15000, replyMs: 15000, saveMs: 60000, remoteMs: 15000 };

/** The home window's side of its workspace frames: which open workspaces it holds (a workspace is held by one window
    at a time: a Web Lock per workspace), which one shows, the frames' commands, and requests to a frame (save before
    closing, go to a notification's panel, keep unsaved work before the page reloads for a restarted Host). */
export class WorkspaceWindowController {
  private view: View = { opened: [], owned: [], active: null, dirtyIds: [], headerStates: {} };
  private frames = new Map<string, HTMLIFrameElement>();
  private frameRemoval = new Map<string, Set<() => void>>();
  private releases = new Map<string, () => void>();
  private readyFrames = new Set<string>();
  private failedFrames = new Map<string, string>();
  private dirtyIds = new Set<string>();
  private headerStates = new Map<string, WorkspaceHeaderState>();
  private frameStatusItems = new Map<string, Record<string, StatusItemValue>>();
  private framePanels = new Map<string, WorkspacePanelSummary[]>();
  private namingOpen = false;
  private waiting = new Map<string, Set<FrameWaiter>>();
  private tail = Promise.resolve();
  private disposed = false;
  private restarting = false;
  private readonly timeouts: Required<ControllerTimeouts>;
  /** Other tabs of this browser, for a workspace one of them holds. */
  private navigation = new BroadcastChannel("talyx-workspace-frames");
  constructor(
    private readonly ui: { show(view: View): void; close(id: string): Promise<void>; fail(message: string, retry?: () => void): void },
    timeouts?: ControllerTimeouts,
  ) {
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...timeouts };
  }

  private set(patch: Partial<View>): void { this.view = { ...this.view, ...patch }; this.ui.show(this.view); }
  fail(reason: unknown): void { this.ui.fail(reason instanceof Error ? reason.message : String((reason as { message?: unknown })?.message ?? reason)); }
  private post(target: Window | null | undefined, message: object): void { target?.postMessage({ channel, ...message }, location.origin); }

  private settleWaiters(id: string, error?: Error): void {
    const waiters = this.waiting.get(id);
    if (!waiters) return;
    this.waiting.delete(id);
    for (const waiter of waiters) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
  }

  frameFailed(id: string, reason?: string): void {
    const message = reason?.trim() || t("Workspace failed to load.");
    this.failedFrames.set(id, message);
    this.settleWaiters(id, new Error(message));
  }

  private resolveFrameRemoval(id: string): void {
    const waiters = this.frameRemoval.get(id);
    if (!waiters) return;
    this.frameRemoval.delete(id);
    for (const resolve of waiters) resolve();
  }

  private syncWorkspaceContext(id: string | null, records: readonly OpenWorkspace[] = this.view.opened): void {
    const workspace = platformRuntime().kernel?.workspace;
    if (!workspace) return;
    if (!id) {
      if (workspace.identity.get() !== null) workspace.bind(null);
      return;
    }
    const record = records.find(item => item.workspaceId === id);
    const snapshotId = record ? (record.snapshotId ?? null) : (this.headerStates.get(id)?.snapshotId ?? null);
    const current = workspace.identity.get();
    if (current?.workspaceId !== id || current?.snapshotId !== snapshotId) {
      workspace.bind({ workspaceId: id, snapshotId });
    }
  }

  private syncMirroredStatusItems(): void {
    const kernel = platformRuntime().kernel;
    if (!kernel?.setMirroredStatusValues) return;
    const activeItems = this.view.active ? (this.frameStatusItems.get(this.view.active) ?? {}) : {};
    kernel.setMirroredStatusValues(activeItems);
  }

  /** Propagates whether the top-window Save/Rename workspace dialog is open so the active frame pauses auto-save. */
  setNamingOpen(open: boolean): void {
    this.namingOpen = open;
    for (const [frameId, frame] of this.frames) {
      this.post(frame.contentWindow, { namingOpen: open && frameId === this.view.active });
    }
  }

  /** Synchronously returns mirrored panel refs for a workspace (used by top-window `PanelShell.list`). */
  listPanels(workspaceId: string, type?: string): PanelRef[] {
    const entries = this.framePanels.get(workspaceId) ?? [];
    return entries.filter(item => !type || item.type === type).map(item => ({ ...item.ref }));
  }

  /** Synchronously returns the active mirrored panel ref for a workspace (used by top-window `PanelShell.active`). */
  activePanel(workspaceId: string, type?: string): PanelRef | null {
    const entries = this.framePanels.get(workspaceId) ?? [];
    const found = entries.find(item => item.active && (!type || item.type === type));
    return found ? { ...found.ref } : null;
  }

  /** Activates a panel inside the specified workspace frame. */
  async activatePanel(workspaceId: string, ref: PanelRef): Promise<void> {
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("talyx:settings-close"));
    await this.request(workspaceId, { activatePanel: ref });
  }

  /** Closes a panel inside the specified workspace frame. */
  async closePanel(workspaceId: string, ref: PanelRef, options?: { force?: boolean }): Promise<void> {
    await this.request(workspaceId, { closePanel: { ref, force: options?.force } });
  }

  frame(id: string, element: HTMLIFrameElement | null): void {
    if (element) { this.frames.set(id, element); return; }
    this.frames.delete(id);
    this.failedFrames.delete(id);
    this.framePanels.delete(id);
    if (this.frameStatusItems.delete(id)) {
      this.syncMirroredStatusItems();
    }
    if (this.headerStates.delete(id)) {
      this.set({ headerStates: Object.fromEntries(this.headerStates) });
    }
    this.settleWaiters(id, new Error(t("Workspace frame closed.")));
    this.resolveFrameRemoval(id);
  }
  /** The open workspaces, again; each frame and the home window are told. */
  async refresh(): Promise<OpenWorkspace[]> {
    const runtime = platformRuntime();
    let records: OpenWorkspace[];
    try {
      records = await runtime.platform["workspace.list_open"]({}) as OpenWorkspace[];
    } catch (reason) {
      // If the previously bound workspace closed externally right before this refresh, clear the top workspace binding
      // so `host/server.py` does not reject `workspace.list_open` with `target_gone`, then retry once.
      if (
        (reason as { code?: string } | null)?.code === "target_gone"
        && runtime.kernel?.workspace?.identity.get() !== null
      ) {
        this.syncWorkspaceContext(null);
        records = await runtime.platform["workspace.list_open"]({}) as OpenWorkspace[];
      } else {
        throw reason;
      }
    }
    if (this.disposed) return records;
    const ids = new Set(records.map(record => record.workspaceId));
    for (const [id, release] of this.releases) if (!ids.has(id)) {
      release();
      this.releases.delete(id);
      this.readyFrames.delete(id);
      this.dirtyIds.delete(id);
      this.headerStates.delete(id);
      this.frameStatusItems.delete(id);
      this.framePanels.delete(id);
    }
    for (const id of [...this.dirtyIds]) if (!ids.has(id)) this.dirtyIds.delete(id);
    for (const id of [...this.headerStates.keys()]) if (!ids.has(id)) this.headerStates.delete(id);
    for (const id of [...this.frameStatusItems.keys()]) if (!ids.has(id)) this.frameStatusItems.delete(id);
    for (const id of [...this.framePanels.keys()]) if (!ids.has(id)) this.framePanels.delete(id);
    const dirtyIds = [...this.dirtyIds];
    this.set({
      opened: records,
      owned: this.view.owned.filter(id => ids.has(id)),
      dirtyIds,
      headerStates: Object.fromEntries(this.headerStates),
    });
    if (this.view.active && !ids.has(this.view.active)) {
      this.select(null);
    } else {
      this.syncWorkspaceContext(this.view.active, records);
      this.syncMirroredStatusItems();
    }
    this.post(window, { opened: records, dirtyIds });
    for (const frame of this.frames.values()) this.post(frame.contentWindow, { opened: records, dirtyIds });
    return records;
  }
  private select(id: string | null): void {
    this.set({ active: id });
    this.syncWorkspaceContext(id);
    this.syncMirroredStatusItems();
    for (const [frameId, frame] of this.frames) {
      this.post(frame.contentWindow, {
        displayed: frameId === id,
        namingOpen: this.namingOpen && frameId === id,
      });
    }
    const url = new URL(location.href);
    if (id) url.searchParams.set("workspaceId", id); else url.searchParams.delete("workspaceId");
    history.replaceState(null, "", url);
    if (!id) window.dispatchEvent(new Event("talyx:workspace-manager"));
  }
  /** Shows a workspace here, unless another window holds it: then that window comes to the front. */
  private async claim(id: string): Promise<void> {
    if (this.releases.has(id)) { this.select(id); return; }
    const acquired = await new Promise<boolean>((resolve, reject) => {
      void navigator.locks.request("talyx-workspace:" + id, { ifAvailable: true }, lock => {
        if (!lock || this.disposed) { resolve(false); return; }
        return new Promise<void>(release => { this.releases.set(id, release); resolve(true); });
      }).catch(reject);
    });
    if (!acquired) {
      if (window.talyxDesktop) { await window.talyxDesktop.openWorkspaceWindow(id); return; }
      throw new Error(t("This workspace is open in another window."));
    }
    if (!this.view.owned.includes(id)) {
      this.failedFrames.delete(id);
      this.set({ owned: [...this.view.owned, id] });
    }
    this.select(id);
  }
  private letGo(id: string): void {
    this.readyFrames.delete(id);
    this.failedFrames.delete(id);
    const statusRemoved = this.frameStatusItems.delete(id);
    this.framePanels.delete(id);
    const headerRemoved = this.headerStates.delete(id);
    this.settleWaiters(id, new Error(t("Workspace frame closed.")));
    this.releases.get(id)?.(); this.releases.delete(id);
    if (headerRemoved) this.set({ headerStates: Object.fromEntries(this.headerStates) });
    if (this.view.active === id) this.select(null);
    else if (statusRemoved) this.syncMirroredStatusItems();
  }
  private broadcastDetach(id: string): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      const requestId = crypto.randomUUID();
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        this.navigation.removeEventListener("message", receive);
        resolve(ok);
      };
      const receive = (event: MessageEvent) => {
        if (event.data?.requestId !== requestId || event.data?.detachWorkspaceId) return;
        finish(Boolean(event.data?.detached));
      };
      const timer = setTimeout(() => finish(false), this.timeouts.remoteMs);
      this.navigation.addEventListener("message", receive);
      this.navigation.postMessage({ detachWorkspaceId: id, requestId });
    });
  }

  /** Lets a workspace go and waits until its frame is gone: before it shows in another window, and before it closes
      (the Host refuses a closed workspace's calls, and a frame still running would go on making them). */
  async removeFrame(id: string): Promise<void> {
    if (!this.releases.has(id) && !this.frames.has(id)) {
      if (await this.lockedElsewhere(id)) await this.broadcastDetach(id);
      return;
    }
    if (this.releases.has(id)) this.letGo(id);
    if (this.frames.has(id)) await new Promise<void>(resolve => {
      let waiters = this.frameRemoval.get(id);
      if (!waiters) { waiters = new Set(); this.frameRemoval.set(id, waiters); }
      waiters.add(resolve);
      if (this.view.owned.includes(id)) {
        this.set({ owned: this.view.owned.filter(item => item !== id) });
      }
    });
    else if (this.view.owned.includes(id)) {
      this.set({ owned: this.view.owned.filter(item => item !== id) });
    }
  }
  private handleNotification(
    command:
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
      | { kind: "close-settings" },
  ): OpenWorkspace[] {
    if (command.kind === "ready") {
      this.failedFrames.delete(command.id);
      this.readyFrames.add(command.id);
      this.settleWaiters(command.id);
      this.post(this.frames.get(command.id)?.contentWindow, {
        opened: this.view.opened,
        displayed: this.view.active === command.id,
        namingOpen: this.namingOpen && this.view.active === command.id,
        dirtyIds: [...this.dirtyIds],
      });
      return this.view.opened;
    }
    if (command.kind === "failed") {
      this.frameFailed(command.id, command.reason);
      return this.view.opened;
    }
    if (command.kind === "status-items") {
      if (Object.keys(command.items).length > 0) this.frameStatusItems.set(command.id, command.items);
      else this.frameStatusItems.delete(command.id);
      if (command.id === this.view.active) this.syncMirroredStatusItems();
      return this.view.opened;
    }
    if (command.kind === "panel-refs") {
      if (command.panels.length > 0) this.framePanels.set(command.id, command.panels);
      else this.framePanels.delete(command.id);
      return this.view.opened;
    }
    if (command.kind === "save-error") {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(WORKSPACE_SAVE_ERROR_EVENT, { detail: { id: command.id, detail: command.detail } }));
      }
      return this.view.opened;
    }
    if (command.kind === "header-state") {
      this.headerStates.set(command.id, command.state);
      const had = this.dirtyIds.has(command.id);
      if (command.state.dirty) this.dirtyIds.add(command.id); else this.dirtyIds.delete(command.id);
      const dirtyIds = [...this.dirtyIds];
      this.set({ dirtyIds, headerStates: Object.fromEntries(this.headerStates) });
      if (command.id === this.view.active) this.syncWorkspaceContext(this.view.active);
      if (had !== command.state.dirty) {
        this.post(window, { opened: this.view.opened, dirtyIds });
        for (const frame of this.frames.values()) this.post(frame.contentWindow, { opened: this.view.opened, dirtyIds });
      }
      return this.view.opened;
    }
    if (command.kind === "open-palette") {
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(OPEN_PALETTE_EVENT));
      return this.view.opened;
    }
    if (command.kind === "request-save") {
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(REQUEST_SAVE_EVENT, { detail: { id: command.id } }));
      return this.view.opened;
    }
    if (command.kind === "open-settings") {
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("talyx:settings", { detail: command.section ?? null }));
      return this.view.opened;
    }
    if (command.kind === "close-settings") {
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("talyx:settings-close"));
      return this.view.opened;
    }
    const had = this.dirtyIds.has(command.id);
    if (command.dirty) this.dirtyIds.add(command.id); else this.dirtyIds.delete(command.id);
    if (had !== command.dirty) {
      const dirtyIds = [...this.dirtyIds];
      this.set({ dirtyIds });
      this.post(window, { opened: this.view.opened, dirtyIds });
      for (const frame of this.frames.values()) this.post(frame.contentWindow, { opened: this.view.opened, dirtyIds });
    }
    return this.view.opened;
  }
  private async execute(command: Command): Promise<OpenWorkspace[]> {
    const platform = platformRuntime().platform;
    if (command.kind === "open") {
      const existing = (await this.refresh()).find(record => record.workspaceId === command.presentation?.workspaceId ||
        Boolean(command.snapshotId && record.snapshotId === command.snapshotId));
      if (existing) { await this.claim(existing.workspaceId); return this.refresh(); }
      const record = await platform["workspace.open"]({
        ...(command.presentation ? { workspaceId: command.presentation.workspaceId, presentation: JSON.parse(JSON.stringify(command.presentation)) } : {}),
        snapshotId: command.snapshotId, name: command.name, show: false,
      });
      await this.claim(record.workspaceId);
    } else if (command.kind === "select") await this.claim(command.id);
    else if (command.kind === "reorder") {
      const byId = new Map(this.view.opened.map(item => [item.workspaceId, item]));
      const reordered: OpenWorkspace[] = [];
      for (const id of command.workspaceIds) {
        const found = byId.get(id);
        if (found) { reordered.push(found); byId.delete(id); }
      }
      for (const rest of byId.values()) reordered.push(rest);
      this.set({ opened: reordered });
      await platform["workspace.reorder"]({ workspaceIds: command.workspaceIds });
    } else if (command.kind === "open-target") {
      await this.openTarget(command.workspaceId, command.target, command.notice ?? undefined);
    } else if (command.kind === "show-toast") {
      await this.showToast(command.workspaceId, command.toast);
    } else if (command.kind === "detach") {
      await this.removeFrame(command.id);
      return this.view.opened;
    } else if (command.kind === "close") await this.ui.close(command.id);
    else if (command.kind === "home") this.select(null);
    else if (command.kind === "navigate-home") {
      this.select(null);
      if (typeof window !== "undefined") {
        const eventName = command.target === "community" ? "talyx:shell-community" : "talyx:shell-home";
        window.dispatchEvent(new CustomEvent(eventName, { detail: command.target === "community" ? (command.communityTarget ?? null) : null }));
      }
    } else if (command.kind === "new-window") {
      if (!this.releases.has(command.id) && await this.lockedElsewhere(command.id)) {
        if (window.talyxDesktop) await window.talyxDesktop.openWorkspaceWindow(command.id);
        else await this.broadcastFocus(command.id);
        return this.refresh();
      }
      if (this.readyFrames.has(command.id)) {
        await this.reveal(command.id, { flush: true }).catch(() => undefined);
      }
      if (this.releases.has(command.id) || this.frames.has(command.id)) {
        await this.removeFrame(command.id);
      }
      const url = new URL(location.href); url.searchParams.set("workspaceId", command.id);
      if (window.talyxDesktop) await window.talyxDesktop.openWorkspaceWindow(command.id);
      else window.open(url.href, "_blank");
    }
    return this.refresh();
  }
  private waitForReady(id: string): Promise<void> {
    if (this.readyFrames.has(id)) return Promise.resolve();
    const failed = this.failedFrames.get(id);
    if (failed !== undefined) return Promise.reject(new Error(failed));
    return new Promise<void>((resolve, reject) => {
      let waiters = this.waiting.get(id);
      if (!waiters) { waiters = new Set(); this.waiting.set(id, waiters); }
      const waiter: FrameWaiter = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: error => { clearTimeout(timer); reject(error); },
      };
      const timer = setTimeout(() => {
        waiters!.delete(waiter);
        if (!waiters!.size) this.waiting.delete(id);
        reject(new Error(t("Workspace did not finish loading in time.")));
      }, this.timeouts.readyMs);
      waiters.add(waiter);
    });
  }

  private presentationUnsaved(id: string): boolean {
    const record = this.view.opened.find(item => item.workspaceId === id);
    return Boolean(record?.presentation && unsaved(record.presentation));
  }

  private knownUnsaved(id: string): boolean {
    return this.dirtyIds.has(id) || this.presentationUnsaved(id);
  }

  private async lockedElsewhere(id: string): Promise<boolean> {
    if (typeof navigator === "undefined" || !navigator.locks || typeof navigator.locks.query !== "function") return false;
    try {
      const state = await navigator.locks.query();
      return Boolean(state.held?.some(lock => lock.name === "talyx-workspace:" + id));
    } catch {
      return false;
    }
  }

  private broadcastRequestReply(id: string, request: FrameRequest): Promise<{ unsaved: boolean; panelRef?: PanelRef }> {
    const nonBlocking = request.workspaceAction === "status" || request.workspaceAction === "save-derived" || request.flush === true;
    const isSaveAction = request.workspaceAction === "save" || request.workspaceAction === "save-derived" || request.workspaceAction === "save-user";
    const timeoutMs = isSaveAction ? this.timeouts.saveMs : this.timeouts.remoteMs;
    return new Promise<{ unsaved: boolean; panelRef?: PanelRef }>((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const finish = () => {
        clearTimeout(timer);
        this.navigation.removeEventListener("message", receive);
      };
      const receive = (event: MessageEvent) => {
        if (event.data.requestId !== requestId || event.data.request) return;
        finish();
        if (event.data.error) reject(new Error(event.data.error));
        else resolve({ unsaved: event.data.unsaved, panelRef: event.data.panelRef });
      };
      const timer = setTimeout(() => {
        finish();
        if (nonBlocking) resolve({ unsaved: request.workspaceAction === "status" ? this.knownUnsaved(id) : false });
        else reject(new Error(t("Workspace did not respond in time.")));
      }, timeoutMs);
      this.navigation.addEventListener("message", receive);
      this.navigation.postMessage({ id, request, requestId });
    });
  }

  private async broadcastRequest(id: string, request: FrameRequest): Promise<boolean> {
    return (await this.broadcastRequestReply(id, request)).unsaved;
  }

  /** Asks the frame of a workspace this window holds; answers whether it has unsaved changes (plus any opened `panelRef`). */
  private async revealReply(id: string, request: FrameRequest): Promise<{ unsaved: boolean; panelRef?: PanelRef }> {
    const nonBlocking = request.workspaceAction === "status" || request.workspaceAction === "save-derived" || request.flush === true;
    const fallbackStatus = () => ({ unsaved: request.workspaceAction === "status" ? this.knownUnsaved(id) : false });
    if (!this.readyFrames.has(id)) {
      try {
        await this.waitForReady(id);
      } catch (error) {
        if (nonBlocking) return fallbackStatus();
        throw error;
      }
    }
    const frame = this.frames.get(id);
    if (!frame?.contentWindow) {
      if (nonBlocking) return fallbackStatus();
      throw new Error(t("Workspace frame is unavailable."));
    }
    const requestId = crypto.randomUUID();
    const isSaveAction = request.workspaceAction === "save" || request.workspaceAction === "save-derived" || request.workspaceAction === "save-user";
    const timeoutMs = isSaveAction ? this.timeouts.saveMs : this.timeouts.replyMs;
    return new Promise<{ unsaved: boolean; panelRef?: PanelRef }>((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        window.removeEventListener("message", receive);
      };
      const receive = (event: MessageEvent) => {
        if (event.origin !== location.origin || event.source !== frame.contentWindow || event.data?.channel !== channel || event.data.requestId !== requestId) return;
        finish();
        if (event.data.error) reject(new Error(event.data.error));
        else resolve({ unsaved: event.data.unsaved, panelRef: event.data.panelRef });
      };
      const timer = setTimeout(() => {
        finish();
        if (nonBlocking) resolve(fallbackStatus());
        else reject(new Error(t("Workspace did not respond in time.")));
      }, timeoutMs);
      window.addEventListener("message", receive);
      this.post(frame.contentWindow, { requestId, ...request });
    });
  }

  private async reveal(id: string, request: FrameRequest): Promise<boolean> {
    return (await this.revealReply(id, request)).unsaved;
  }

  private async requestReply(id: string, request: FrameRequest, options?: { claimIfUnowned?: boolean }): Promise<{ unsaved: boolean; panelRef?: PanelRef }> {
    if (this.releases.has(id)) {
      if (request.notificationNavigation || request.openTarget || request.openPanel || request.showToast) this.select(id);
      return this.revealReply(id, request);
    }
    if (await this.lockedElsewhere(id)) return this.broadcastRequestReply(id, request);
    const claimIfUnowned = options?.claimIfUnowned ?? true;
    if (!claimIfUnowned) {
      if (request.workspaceAction === "status") return { unsaved: this.knownUnsaved(id) };
      if (request.flush || request.workspaceAction === "save-derived") return { unsaved: false };
    }
    await this.claim(id);
    if (this.releases.has(id)) return this.revealReply(id, request);
    return this.broadcastRequestReply(id, request);
  }

  /** Asks a workspace's frame, here or in the tab that holds it. */
  async request(id: string, request: FrameRequest, options?: { claimIfUnowned?: boolean }): Promise<boolean> {
    return (await this.requestReply(id, request, options)).unsaved;
  }
  private broadcastFocus(id: string): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      const requestId = crypto.randomUUID();
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        this.navigation.removeEventListener("message", receive);
        resolve(ok);
      };
      const receive = (event: MessageEvent) => {
        if (event.data?.requestId !== requestId || event.data?.focusWorkspaceId) return;
        finish(Boolean(event.data?.focused));
      };
      const timer = setTimeout(() => finish(false), this.timeouts.remoteMs);
      this.navigation.addEventListener("message", receive);
      this.navigation.postMessage({ focusWorkspaceId: id, requestId });
    });
  }

  /** Mounts and focuses an open workspace here, or opens it in a separate window when requested by the Host. */
  async focusWorkspace(id: string, newWindow = false): Promise<{ detached: boolean }> {
    await this.refresh();
    if (newWindow) {
      if (this.releases.has(id)) {
        await this.execute({ kind: "new-window", id });
        return { detached: true };
      }
      if (await this.lockedElsewhere(id)) {
        if (window.talyxDesktop) {
          await window.talyxDesktop.openWorkspaceWindow(id);
        } else {
          await this.broadcastFocus(id);
        }
        return { detached: false };
      }
      if (window.talyxDesktop) {
        await window.talyxDesktop.openWorkspaceWindow(id);
        return { detached: false };
      }
      const url = new URL(location.href);
      url.searchParams.set("workspaceId", id);
      window.open(url.href, "_blank");
      return { detached: false };
    }
    try {
      await this.claim(id);
    } catch (error) {
      if (!window.talyxDesktop && await this.broadcastFocus(id)) return { detached: false };
      throw error;
    }
    if (this.releases.has(id) && typeof requestAnimationFrame === "function") {
      await new Promise<void>(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
        const timer = setTimeout(finish, 100);
        requestAnimationFrame(finish);
      });
    }
    return { detached: false };
  }

  async navigate(target: PanelNavigation): Promise<void> {
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("talyx:settings-close"));
    await platformRuntime().platform["workspace.open"]({ workspaceId: target.workspaceId, show: false });
    await this.refresh();
    await this.request(target.workspaceId, { notificationNavigation: target });
    if (window.talyxDesktop) await window.talyxDesktop.openWorkspaceWindow(target.workspaceId);
  }

  /** Open or focus a workspace (locally, in another browser tab, or in another Electron window),
      wait for its frame to be ready, and dispatch a generic panel target (plus optional toast notice). */
  async openTarget(workspaceId: string, target: WorkspaceOpenTarget, notice?: WorkspaceToastNotice): Promise<PanelRef> {
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("talyx:settings-close"));
    const opened = await this.refresh();
    if (!opened.some(record => record.workspaceId === workspaceId)) {
      await platformRuntime().platform["workspace.open"]({ workspaceId, show: false });
      await this.refresh();
    }
    const req: FrameRequest = { openTarget: target, ...(notice ? { showToast: notice } : {}) };
    let reply: { unsaved: boolean; panelRef?: PanelRef };
    if (!this.releases.has(workspaceId) && await this.lockedElsewhere(workspaceId)) {
      if (window.talyxDesktop) await window.talyxDesktop.openWorkspaceWindow(workspaceId);
      reply = await this.broadcastRequestReply(workspaceId, req);
    } else {
      reply = await this.requestReply(workspaceId, req);
      if (window.talyxDesktop && !this.releases.has(workspaceId)) {
        await window.talyxDesktop.openWorkspaceWindow(workspaceId);
      }
    }
    return reply.panelRef ?? { sessionId: platformRuntime().kernel?.sessionId ?? "", panelId: "", mountId: "" };
  }

  /** Open a module panel inside the specified workspace frame (locally or in the peer window holding it). */
  async openPanel(workspaceId: string, input: WorkspaceOpenPanel): Promise<PanelRef> {
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("talyx:settings-close"));
    const opened = await this.refresh();
    if (!opened.some(record => record.workspaceId === workspaceId)) {
      await platformRuntime().platform["workspace.open"]({ workspaceId, show: false });
      await this.refresh();
    }
    const req: FrameRequest = { openPanel: input };
    let reply: { unsaved: boolean; panelRef?: PanelRef };
    if (!this.releases.has(workspaceId) && await this.lockedElsewhere(workspaceId)) {
      if (window.talyxDesktop) await window.talyxDesktop.openWorkspaceWindow(workspaceId);
      reply = await this.broadcastRequestReply(workspaceId, req);
    } else {
      reply = await this.requestReply(workspaceId, req);
      if (window.talyxDesktop && !this.releases.has(workspaceId)) {
        await window.talyxDesktop.openWorkspaceWindow(workspaceId);
      }
    }
    return reply.panelRef ?? { sessionId: platformRuntime().kernel?.sessionId ?? "", panelId: "", mountId: "" };
  }

  /** Show a generic toast notice inside the visible target workspace frame (works across windows and tabs). */
  async showToast(workspaceId: string, toastNotice: WorkspaceToastNotice): Promise<void> {
    const req: FrameRequest = { showToast: toastNotice };
    if (!this.releases.has(workspaceId) && await this.lockedElsewhere(workspaceId)) {
      if (window.talyxDesktop) await window.talyxDesktop.openWorkspaceWindow(workspaceId);
      await this.broadcastRequest(workspaceId, req);
      return;
    }
    await this.request(workspaceId, req);
    if (window.talyxDesktop && !this.releases.has(workspaceId)) {
      await window.talyxDesktop.openWorkspaceWindow(workspaceId);
    }
  }
  /** The Host restarted, or the language changed: each frame keeps its unsaved changes in this tab, then the page
      reloads and every open workspace comes back as it was (WorkspaceFrame takes the stash back as unsaved). */
  async reloadKeepingUnsaved(): Promise<void> {
    if (this.restarting) return;
    this.restarting = true;
    const frames = [...this.frames.entries()];
    for (const [, frame] of frames) frame.inert = true;
    try {
      const states = await Promise.all(frames.map(([id, frame]) => new Promise<WorkspaceState>((resolve, reject) => {
        const requestId = crypto.randomUUID();
        const finish = () => {
          clearTimeout(timer);
          window.removeEventListener("message", receive);
        };
        const receive = (event: MessageEvent) => {
          if (event.origin !== location.origin || event.source !== frame.contentWindow || event.data?.channel !== channel ||
              event.data.requestId !== requestId) return;
          if (event.data.error) { finish(); reject(new Error(event.data.error)); }
          else if (event.data.recovery?.workspaceId === id) { finish(); resolve(event.data.recovery); }
        };
        const timer = setTimeout(() => {
          finish(); reject(new Error(t("A workspace did not return its recovery state.")));
        }, 10000);
        window.addEventListener("message", receive);
        this.post(frame.contentWindow, { requestId, stash: true });
      })));
      if (states.length) await stashUnsaved(states);
      try {
        if (typeof sessionStorage !== "undefined") sessionStorage.setItem("talyx:reload-place", this.view.active ? "workspace" : "shell");
      } catch { /* storage unavailable */ }
      for (const [, frame] of frames) frame.contentWindow?.dispatchEvent(new Event("talyx:reload-stashed"));
      location.reload();
    } catch (error) {
      this.restarting = false;
      for (const [, frame] of frames) frame.inert = false;
      this.ui.fail(`Workspaces kept open: ${error instanceof Error ? error.message : String(error)}`, () => void this.reloadKeepingUnsaved());
    }
  }

  /** Starts following frames, the Host and the desktop app; returns the cleanup. */
  start(): () => void {
    this.disposed = false;
    const runtime = platformRuntime();
    // This window owns navigation; workspace panels live in its frames.
    runtime.kernel.displayed.set(false);
    runtime.bridge.shellHost = true;
    runtime.bridge.onHostRestart = () => this.reloadKeepingUnsaved();
    if (runtime.bridge.windowActions) {
      runtime.bridge.windowActions.focus_workspace = async input => {
        const { workspaceId, newWindow } = input as { workspaceId: string; newWindow?: boolean };
        return await this.focusWorkspace(workspaceId, Boolean(newWindow));
      };
    }
    const stopReconnect = runtime.bridge.onReconnect?.(() => {
      void runtime.platform["workspace.register_shell"]?.({}).catch(reason => this.fail(reason));
      void this.refresh().catch(reason => this.fail(reason));
    });
    this.navigation.onmessage = event => {
      const data = event.data as { id?: string; request?: FrameRequest; requestId?: string; focusWorkspaceId?: string; detachWorkspaceId?: string };
      if (data.focusWorkspaceId && data.requestId) {
        if (!this.releases.has(data.focusWorkspaceId)) return;
        this.select(data.focusWorkspaceId);
        this.navigation.postMessage({ requestId: data.requestId, focused: true });
        return;
      }
      if (data.detachWorkspaceId && data.requestId) {
        if (!this.releases.has(data.detachWorkspaceId) && !this.frames.has(data.detachWorkspaceId)) return;
        void this.removeFrame(data.detachWorkspaceId).finally(() => {
          this.navigation.postMessage({ requestId: data.requestId, detached: true });
        });
        return;
      }
      const { id, request, requestId } = data;
      if (!id || !request || !requestId || !this.releases.has(id)) return;
      if (request.notificationNavigation || request.openTarget || request.openPanel || request.showToast) this.select(id);
      void this.revealReply(id, request).then(
        reply => this.navigation.postMessage({ requestId, unsaved: reply.unsaved, ...(reply.panelRef ? { panelRef: reply.panelRef } : {}) }),
        reason => this.navigation.postMessage({ requestId, error: String(reason) }),
      );
    };
    const receive = (event: MessageEvent) => {
      if (event.origin !== location.origin || event.data?.channel !== channel ||
          event.source !== window && ![...this.frames.values()].some(frame => frame.contentWindow === event.source)) return;
      if (event.data.restart) { void this.reloadKeepingUnsaved(); return; }
      if (!event.data.command) return;
      const { command, requestId } = event.data as { command: Command; requestId: string };
      if (
        command.kind === "ready"
        || command.kind === "failed"
        || command.kind === "dirty"
        || command.kind === "header-state"
        || command.kind === "status-items"
        || command.kind === "panel-refs"
        || command.kind === "save-error"
        || command.kind === "open-palette"
        || command.kind === "request-save"
        || command.kind === "open-settings"
        || command.kind === "close-settings"
      ) {
        try { this.post(event.source as Window, { requestId, opened: this.handleNotification(command) }); }
        catch (reason) { this.fail(reason); this.post(event.source as Window, { requestId, error: reason instanceof Error ? reason.message : String(reason) }); }
        return;
      }
      if (command.kind === "list") {
        void this.refresh().then(
          opened => this.post(event.source as Window, { requestId, opened }),
          reason => { this.fail(reason); this.post(event.source as Window, { requestId, error: reason instanceof Error ? reason.message : String(reason) }); },
        );
        return;
      }
      this.tail = this.tail.then(async () => {
        try { this.post(event.source as Window, { requestId, opened: await this.execute(command) }); }
        catch (reason) {
          if (command.kind !== "open-target" && command.kind !== "show-toast") this.fail(reason);
          this.post(event.source as Window, { requestId, error: reason instanceof Error ? reason.message : String(reason) });
        }
      });
    };
    window.addEventListener("message", receive);
    let releaseDesktop: (() => void) | undefined;
    const desktopReady = () => {
      releaseDesktop?.();
      releaseDesktop = window.talyxDesktop?.onWorkspaceRequested(id => { void this.claim(id).catch(reason => this.fail(reason)); });
    };
    window.addEventListener("talyx-desktop-ready", desktopReady);
    desktopReady();
    const subscriptions: Promise<Subscription>[] = [];
    // This start's own flag: a start stopped and started again (React's StrictMode does) must not go on to claim the
    // workspace beside the new one, whose claim would then find the lock taken.
    let stopped = false;
    void (async () => {
      await runtime.ready();
      if (stopped) return;
      await runtime.platform["workspace.register_shell"]?.({});
      if (stopped) return;
      const records = await this.refresh();
      if (stopped) return;
      subscriptions.push(runtime.bridge.subscribe("platform.workspace.changes", {}, () => { void this.refresh().catch(reason => this.fail(reason)); }));
      subscriptions.push(runtime.bridge.subscribe("platform.workspace.windows", {}, value => {
        const workspaces = (value as { workspaces?: { workspaceId: string; name: string | null }[] })?.workspaces;
        if (!Array.isArray(workspaces)) return;
        if (this.view.active && !workspaces.some(item => item.workspaceId === this.view.active)) {
          this.select(null);
        }
        const nextSig = workspaces.map(item => `${item.workspaceId}\0${item.name ?? ""}`).join("\n");
        const currentSig = this.view.opened.map(item => `${item.workspaceId}\0${item.name ?? ""}`).join("\n");
        if (nextSig !== currentSig) void this.refresh().catch(reason => this.fail(reason));
      }));
      subscriptions.push(runtime.bridge.subscribe("platform.settings.changes", {}, value => {
        const change = value as { module: string; keys: string[] };
        if (change.module === "platform" && change.keys.includes("language")) void this.reloadKeepingUnsaved();
      }));
      subscriptions.push(runtime.bridge.subscribe("platform.notifications.activated", {}, value => {
        void this.navigate((value as unknown as { navigation: PanelNavigation }).navigation).catch(reason => this.fail(reason));
      }));
      const requested = new URL(location.href).searchParams.get("workspaceId");
      let reloadPlace: string | null = null;
      try {
        if (typeof sessionStorage !== "undefined") {
          reloadPlace = sessionStorage.getItem("talyx:reload-place");
          sessionStorage.removeItem("talyx:reload-place");
        }
      } catch { /* storage unavailable */ }
      if (requested && !records.some(record => record.workspaceId === requested)) {
        await runtime.platform["workspace.open"]({ workspaceId: requested, show: false });
        await this.refresh();
      }
      const id = requested ?? (reloadPlace === "shell" ? undefined : records.at(-1)?.workspaceId);
      if (!stopped && id) await this.claim(id);
    })().catch(reason => { if (!stopped) this.fail(reason); });
    return () => {
      stopped = true;
      this.disposed = true;
      runtime.bridge.shellHost = false;
      if (runtime.bridge.windowActions) delete runtime.bridge.windowActions.focus_workspace;
      window.removeEventListener("message", receive);
      window.removeEventListener("talyx-desktop-ready", desktopReady); releaseDesktop?.();
      stopReconnect?.();
      this.navigation.onmessage = null;
      for (const subscription of subscriptions) void subscription.then(value => value.close());
      for (const release of this.releases.values()) release();
      this.releases.clear();
      this.frameStatusItems.clear();
      this.framePanels.clear();
      this.syncWorkspaceContext(null);
      this.syncMirroredStatusItems();
      for (const id of [...this.frameRemoval.keys()]) this.resolveFrameRemoval(id);
    };
  }
}
