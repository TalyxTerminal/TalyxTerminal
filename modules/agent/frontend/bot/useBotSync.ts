import { useCallback, useEffect, useRef, useState } from "react";
import type { ModuleContext } from "@talyx/sdk";
import type { ModelChoice } from "../chat/model";
import { chatModelChoices } from "../chat/live";
import type { AgentClient } from "../data/client";
import { subscribeAndLoad } from "../data/useAgent";
import { botRequest, type Listing, type LiveThread } from "./api";
import type { Bot, Group } from "./model";
import type { BotView } from "./BotSidebar";

interface UseBotSyncOptions {
  ctx: ModuleContext;
  client: AgentClient;
  current: string | null;
  initialLine?: string;
  fail(reason: unknown): void;
  onView(view: BotView): void;
}

const THREAD_DEBOUNCE_MS = 80;
const LIST_DEBOUNCE_MS = 80;
const LIST_STREAM_THROTTLE_MS = 1500;

function waitingApprovalCount(line: LiveThread | null): number {
  if (!line) return 0;
  let count = 0;
  for (const block of line.blocks) {
    for (const card of block.snapshot?.cards ?? []) {
      if (card.type === "approval" && card.state === "waiting") count += 1;
    }
  }
  return count;
}

export function useBotSync({ ctx, client, current, initialLine, fail, onView }: UseBotSyncOptions) {
  const [bots, setBots] = useState<Bot[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [sections, setSections] = useState<string[]>([]);
  const [models, setModels] = useState<ModelChoice[]>([]);
  /** What the composer can attach: the summary of the view the user is looking at, if any. */
  const [viewSummary, setViewSummary] = useState<string | null>(null);
  const [raw, setRaw] = useState<LiveThread | null>(null);
  const initial = useRef(true);
  const listVersion = useRef(0);
  const threadVersion = useRef(0);
  const lastListAt = useRef(0);
  const streamingRef = useRef(false);
  const threadMeta = useRef<{ id: string | null; running: boolean; approvals: number }>({
    id: null,
    running: false,
    approvals: 0,
  });

  useEffect(() => {
    streamingRef.current = Boolean(raw?.running || bots.some(item => item.state === "running"));
  }, [raw?.running, bots]);

  const refreshList = useCallback(async () => {
    const request = ++listVersion.current;
    lastListAt.current = Date.now();
    const listing = await botRequest<Listing>(ctx, "list");
    if (request !== listVersion.current) return;
    setBots(listing.bots);
    setGroups(listing.groups);
    setSections(listing.sections);
    if (initial.current) {
      initial.current = false;
      const all = [...listing.bots, ...listing.groups];
      const first = all.find((e) => e.id === initialLine) ?? all.find((e) => !e.hidden);
      if (first) onView({ kind: "chat", id: first.id });
      else if (listing.bots.length || listing.groups.length) onView({ kind: "chat", id: "" });
    }
  }, [ctx, initialLine, onView]);

  const refreshThread = useCallback(async (): Promise<boolean> => {
    const request = ++threadVersion.current;
    if (!current) {
      setRaw(null);
      threadMeta.current = { id: null, running: false, approvals: 0 };
      return false;
    }
    const line = await botRequest<LiveThread>(ctx, "read", { id: current });
    if (request !== threadVersion.current) return false;
    const approvals = waitingApprovalCount(line);
    const prev = threadMeta.current;
    const transitioned = prev.id === line.id && (prev.running !== line.running || prev.approvals !== approvals);
    threadMeta.current = { id: line.id, running: line.running, approvals };
    setRaw(line);
    return transitioned;
  }, [ctx, current]);

  const refresh = useCallback(async () => {
    await Promise.all([refreshList(), refreshThread()]);
  }, [refreshList, refreshThread]);

  useEffect(() => {
    void client
      .conversation<{ view: string | null }>("composer")
      .then(value => setViewSummary(value.view))
      .catch(fail);
  }, [client, fail]);

  useEffect(() => {
    const loadModels = async () => {
      const data = await client.readSettings();
      setModels(chatModelChoices(data));
      await refresh();
    };
    return subscribeAndLoad(
      () => ctx.events.subscribe("agent.settings_changed", () => void loadModels().catch(fail), { onReopen: () => void loadModels().catch(fail) }),
      loadModels,
      fail,
    );
  }, [client, ctx, fail, refresh]);

  useEffect(() => {
    if (initialLine) onView({ kind: "chat", id: initialLine });
  }, [initialLine, onView]);

  useEffect(() => {
    let active = true;
    let threadTimer: number | undefined;
    let listTimer: number | undefined;
    const runListNow = () => {
      window.clearTimeout(listTimer);
      listTimer = undefined;
      if (!active) return;
      void refreshList().catch(fail);
    };
    const schedule = () => {
      if (!active) return;
      if (current) {
        window.clearTimeout(threadTimer);
        threadTimer = window.setTimeout(() => {
          threadTimer = undefined;
          if (!active) return;
          void refreshThread()
            .then(transitioned => {
              if (transitioned) runListNow();
            })
            .catch(fail);
        }, THREAD_DEBOUNCE_MS);
      }
      if (!streamingRef.current) {
        window.clearTimeout(listTimer);
        listTimer = window.setTimeout(() => {
          listTimer = undefined;
          if (active) void refreshList().catch(fail);
        }, LIST_DEBOUNCE_MS);
      } else if (listTimer === undefined) {
        const wait = Math.max(LIST_DEBOUNCE_MS, LIST_STREAM_THROTTLE_MS - (Date.now() - lastListAt.current));
        listTimer = window.setTimeout(() => {
          listTimer = undefined;
          if (active) void refreshList().catch(fail);
        }, wait);
      }
    };
    const stop = subscribeAndLoad(
      () =>
        ctx.events.subscribe(
          "agent.bots_changed",
          payload => {
            if ((payload as { workspaceId?: string }).workspaceId === ctx.workspace.identity.get()?.workspaceId) schedule();
          },
          { onReopen: () => { if (active) void refresh().catch(fail); } },
        ),
      refresh,
      fail,
    );
    return () => {
      active = false;
      listVersion.current++;
      threadVersion.current++;
      window.clearTimeout(threadTimer);
      window.clearTimeout(listTimer);
      stop();
    };
  }, [ctx, current, refresh, refreshList, refreshThread, fail]);

  useEffect(() => {
    const update = () =>
      void botRequest(ctx, "presence", {
        id: ctx.visible.get() && document.visibilityState === "visible" ? current : null,
        panelId: ctx.panelRef?.panelId,
      }).catch(fail);
    const unwatch = ctx.visible.watch(update);
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      unwatch();
      document.removeEventListener("visibilitychange", update);
      void botRequest(ctx, "presence", { id: null, panelId: ctx.panelRef?.panelId }).catch(fail);
    };
  }, [ctx, current, fail]);

  return { bots, setBots, groups, sections, models, viewSummary, raw, refresh };
}
