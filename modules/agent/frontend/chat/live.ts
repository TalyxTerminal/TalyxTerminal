import { language, translator } from "@talyx/sdk";
import { t } from "../i18n";
import type { AgentCard, AgentDefaults, AgentSettings, Conversation, ConversationSnapshot } from "../data/types";
import type { Chat, ChatActivity, Choices, Item, ModelChoice, Step, SubAgent } from "./model";

export function chatModelChoices(settings: AgentSettings): ModelChoice[] {
  return settings.models.filter(model => model.tools !== false).map(model => ({
    id: model.id, name: model.model, connection: settings.connections.find(conn => conn.id === model.connectionId)?.name ?? model.connectionId,
    window: model.contextWindow, levels: model.thinkingSchema.properties.effort?.enum ?? [], defaultLevel: model.thinkingDefault ?? "",
  }));
}

/** A new chat's choices, as the settings' defaults for new chats say: the model, its remembered thinking level, the permission. */
export function newChatChoices(defaults: AgentDefaults, models: ModelChoice[]): Choices {
  const model = models.find(m => m.id === defaults.modelId) ?? models[0];
  return {model: model?.id ?? "", thinking: model ? defaults.modelThinking[model.id] ?? model.defaultLevel : "",
    permission: defaults.defaultPermission, subagents: defaults.childrenEnabled, plan: false};
}

export function chatChoicesUpdate(changes: Partial<Choices>) {
  return { ...(changes.model !== undefined && { modelId: changes.model }), ...(changes.permission && {permission: changes.permission}),
    ...(changes.subagents !== undefined && {childrenEnabled: changes.subagents}), ...(changes.plan !== undefined && {planMode: changes.plan}),
    ...(changes.thinking !== undefined && {thinking: changes.thinking ? {effort: changes.thinking} : null}) };
}

export function activity(conversation: Conversation, failed = false): ChatActivity {
  return conversation.activity.waitingApproval ? "approval" : conversation.activity.running ? "running" : failed ? "failed" : "idle";
}

function nativeActionLabel(action: string): string | null {
  switch (action) {
    case "write_file": return t("Write file");
    case "edit_file": return t("Edit file");
    case "delete": return t("Delete");
    case "run_python": return t("Run Python");
    case "bot_manage": return t("Manage bot");
    case "bot_delete": return t("Delete bot");
    case "bot_read": return t("Read bot");
    case "experience_promote_lesson": return t("Always load this lesson");
    default: return null;
  }
}

export function approvalAction(action: string): string {
  const native = nativeActionLabel(action);
  if (native) return native;
  const [owner, ...parts] = action.split(".");
  const name = (parts.at(-1) ?? action).replaceAll("_", " ");
  const source = name.charAt(0).toUpperCase() + name.slice(1);
  const translated = translator(owner)(source);
  return language() === "en" || translated !== source ? translated : action;
}

const RAW_ACTION_LABEL = /^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+$/i;

export function changeKindLabel(what: string): string {
  switch (what) {
    case "created": return t("Created");
    case "updated": return t("Updated");
    case "deleted": return t("Deleted");
    default: return what;
  }
}

export function changeLabel(item: {
  label: string;
  objectId: string | null;
  openTarget?: { module: string; panelType: string; objectId: string } | null;
  action?: string | null;
}): string {
  const raw = item.label.trim();
  const action = item.action ?? (item.objectId === null && (item.openTarget ?? null) === null && RAW_ACTION_LABEL.test(raw) ? raw : null);
  if (!action) return item.label;
  const native = nativeActionLabel(action);
  if (native) return native;
  const [owner, ...parts] = action.split(".");
  if (parts.length === 0) {
    const pretty = action.replaceAll("_", " ").trim();
    return pretty ? pretty.charAt(0).toUpperCase() + pretty.slice(1) : item.label;
  }
  const rest = parts.join(" ").replaceAll("_", " ").trim();
  const actionSource = rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : action;
  const ownT = translator(owner);
  const translatedFull = ownT(actionSource);
  const actionLabel = translatedFull !== actionSource ? translatedFull : actionSource;
  if (owner.toLowerCase() === "platform") return actionLabel;
  const ownerSource = owner.replaceAll("_", " ").trim();
  const ownerLabel = ownerSource ? ownerSource.charAt(0).toUpperCase() + ownerSource.slice(1) : owner;
  const ownerTranslated = ownT(ownerLabel);
  return `${ownerTranslated} · ${actionLabel}`;
}

const errorTitles: Record<string, string> = {
  run_timeout: t("Time limit reached"),
  context_window_exceeded: t("Context window reached"),
  budget_exceeded: t("Spending limit reached"),
  step_limit: t("Step limit reached"),
  agent_internal_error: t("Agent stopped"),
};

function describe(card: AgentCard, retryable = false): Item[] {
  const id = card.id;
  switch (card.type) {
    case "plan": return [{kind:"plan", id:id+"_text", title:t("Proposed plan"), text:card.text},{kind:"plan-ask",id,state:card.state}];
    case "answer": {
      if (card.role === "user") return [{kind:"user", id, text:card.text, files:card.materials,
        view:card.view && typeof card.view==="object" && !Array.isArray(card.view) && typeof card.view.summary==="string" ? card.view.summary : undefined}];
      return [{kind:"answer", id, text:card.text, refs:Object.fromEntries(card.references.map(ref =>
        [ref.id, {id:ref.id, label:ref.label, ...(ref.kind === "object" ? {target:ref.target} : ref.kind === "source" ? {url:ref.target.url} : {panel:ref.target})}])),
        sources:card.sources.map((source, i) => ({
          n: i + 1,
          title: source.title,
          site: new URL(source.url).hostname,
          published: source.publishedAt ?? source.publishedRaw ?? "",
          url: source.url,
        }))}];
    }
    case "approval": {
      const input = card.input && typeof card.input === "object" && !Array.isArray(card.input) ? card.input : {};
      if (card.action === "experience_promote_lesson") {
        const lines = [
          typeof input.text === "string" ? input.text : "",
          typeof input.when === "string" && input.when ? `${t("Holds when")}: ${input.when}` : "",
          typeof input.evidence === "string" && input.evidence ? `${t("Evidence")}: ${input.evidence}` : "",
          typeof input.standing === "string" && input.standing ? `${t("Always loaded")}: ${input.standing}` : "",
        ].filter(Boolean);
        return [{kind:"approval",id,action:t("Always load this lesson"),target:typeof input.target === "string" ? input.target : "",
          lines,canAlwaysAllow:true,state:card.state === "consumed" ? "allowed" : card.state === "interrupted" ? "expired" : card.state,
          expires:card.state === "waiting" && card.expiresAt !== null ? card.expiresAt : undefined}];
      }
      const lines = Object.entries(input).map(([key,value]) => key.replaceAll("_"," ")+" · "+(typeof value === "string" ? value : JSON.stringify(value)));
      return [{kind:"approval",id,action:approvalAction(card.action),target:card.action.includes(".") ? card.action.split(".")[0] : "",
        lines,canAlwaysAllow:!card.proposal.risks.includes("delete") && !card.proposal.risks.includes("funds"),state:card.state === "consumed" ? "allowed" : card.state === "interrupted" ? "expired" : card.state,
        expires:card.state === "waiting" && card.expiresAt !== null ? card.expiresAt : undefined}];
    }
    case "changes": return [{kind:"changes", id, undone:card.undone, changes:card.items.map(item => ({
      id:item.callId+":"+(item.objectId ?? ""),label:changeLabel(item),what:item.kind,reversible:item.reversible,where:item.openTarget?.module ?? undefined,
      target:item.openTarget ?? undefined,path:item.objectId?.startsWith("/") ? item.objectId : undefined,
    }))}];
    case "todos": return [{kind:"todo",id,items:card.items.map(item => ({text:item.content,state:item.status === "completed" ? "done" : item.status === "in_progress" ? "active" : "open"}))}];
    case "summary": return [{kind:"result",id,title:card.title,subtitle:card.subtitle,target:card.openTarget,numbers:card.keyNumbers.map(n => ({
      label:n.label,value:[n.value,n.unit].filter(Boolean).join(" "),tone:n.direction === "none" ? undefined : n.direction}))}];
    case "error":
      if (card.code === "provider_error" || card.code === "provider_request_rejected") return [{kind:"error", id, title:card.message, text:"", retry:retryable && card.code === "provider_error"}];
      return [{kind:"error",id,title:errorTitles[card.code] ?? (retryable ? t("Run stopped") : t("Error")),text:card.message,retry:retryable}];
    case "compaction": return [{kind:"notice",id,text:t("Conversation compacted")}];
    case "memory_saved": return card.changeId ? [{kind:"memory", id, text:card.memory.body, undone:card.memory.status !== "active"}]
      : [{kind:"notice",id,text:card.memory.status === "active" ? t("Remembered: {text}", { text: card.memory.body }) : t("Forgot: {text}", { text: card.memory.body })}];
    case "experience_promoted": return [{kind:"experience", id, text:card.text, undone:card.undone}];
    case "experience_note": return [{kind:"experience-note", id, botId:card.botId, file:card.file, label:card.label, lessonId:card.lessonId}];
    case "child_run": {
      const state: SubAgent["state"] = card.state === "completed" ? "done" : card.state === "queued" ? "queued" :
        ["failed","interrupted","cancelled"].includes(card.state) ? "failed" : "running";
      return [{kind:"agents",id,agents:[{id,title:card.title,model:card.modelId,thinking:String(card.thinking?.effort ?? ""),
        state,now:card.resultPreview ?? card.lastAction ?? "",cost:card.usage.flatMap(u=>Object.entries(u.amounts).map(([currency,amount]) => amount+" "+currency)).join(", ")}]}];
    }
    default: return [];
  }
}

type ClosingCard = Extract<AgentCard, { type: "answer" | "plan" }>;

type TimedStep = {
  at: number;
  finishedAt: number | null;
  updatedAt: number;
  phase: number;
  order: string;
  seq: number;
  step: Step;
  rawModel?: {
    stepId: string;
    text: string;
    hasToolCalls: boolean;
    state: string;
  };
};

type TimelineEvent =
  | ({ kind: "step" } & TimedStep)
  | { kind: "surface"; at: number; phase: number; order: string; seq: number; items: Item[]; isClosing?: boolean };

function finiteTime(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function workSteps(
  card: Extract<AgentCard, { type: "thinking" | "process_group" }>,
  closing?: ClosingCard,
  turnIsActive = false,
  baseSeq = 0,
): TimedStep[] {
  if (card.type === "thinking") {
    if (!card.text.trim()) return [];
    const startedAt = finiteTime(card.startedAt, finiteTime(card.createdAt, 0));
    const finishedAt = typeof card.finishedAt === "number" && Number.isFinite(card.finishedAt) ? card.finishedAt : null;
    const updatedAt = finiteTime(card.updatedAt, finishedAt ?? startedAt);
    const running = finishedAt === null && turnIsActive;
    const seconds = finishedAt !== null ? Math.max(0, Math.round(finishedAt - startedAt)) : undefined;
    return [{
      at: startedAt,
      finishedAt,
      updatedAt,
      phase: 0,
      order: typeof card.orderKey === "string" ? card.orderKey : "",
      seq: baseSeq,
      step: {
        id: card.id,
        kind: "thinking",
        label: card.text,
        detail: card.text,
        seconds,
        state: running ? "running" : undefined,
      },
    }];
  }
  const isModelCard = card.id.startsWith("model_");
  return card.steps.flatMap((step, index): TimedStep[] => {
    if ((step.action === "experience_record_ledger" || step.action === "experience_record_lesson") && step.state !== "failed") return [];
    const details = step.details !== null && typeof step.details === "object" && !Array.isArray(step.details) ? step.details : {};
    const text = typeof details.text === "string" ? details.text : "";
    if (isModelCard) {
      if (!text.trim()) return [];
      if (closing) {
        const matched = closing.modelStepId
          ? step.id === closing.modelStepId
          : step.state === "completed" && text.trim() === closing.text.trim();
        if (matched) return [];
      }
    }
    const effects = Array.isArray(details.effects) ? details.effects : [];
    const icon = effects.includes("delete") ? "delete" : effects.includes("external") ? "send" : effects.includes("code") ? "run" : effects.includes("write") ? "change" : "read";
    const isNote = !step.action && text.length > 0;
    const failed = step.state === "failed";
    const startedAt = finiteTime(step.startedAt, finiteTime(step.createdAt, finiteTime(card.createdAt, 0)));
    const finishedAt = typeof step.finishedAt === "number" && Number.isFinite(step.finishedAt) ? step.finishedAt : null;
    const updatedAt = finiteTime(step.updatedAt, finishedAt ?? startedAt);
    return [{
      at: startedAt,
      finishedAt,
      updatedAt,
      phase: isModelCard ? 1 : 2,
      order: typeof step.orderKey === "string" ? step.orderKey : "",
      seq: baseSeq + index,
      rawModel: isModelCard ? {
        stepId: step.id,
        text,
        hasToolCalls: details.hasToolCalls === true,
        state: step.state,
      } : undefined,
      step: {
        id: step.id,
        kind: isNote && !failed ? "note" : "tool",
        label: failed ? t("This step failed") : isNote ? text : step.title,
        note: isNote && !failed,
        icon: isNote && !failed ? undefined : icon,
        state: step.state === "running" ? "running" : failed ? "failed" : undefined,
        detail: isNote && !failed ? undefined : JSON.stringify(step.error ?? step.details, null, 2),
      },
    }];
  });
}

function compareTimed(a: { at: number; phase: number; order: string; seq: number }, b: { at: number; phase: number; order: string; seq: number }): number {
  return (a.at - b.at) || (a.phase - b.phase) || a.order.localeCompare(b.order) || (a.seq - b.seq);
}

export function childSteps(cards: AgentCard[], active = false): Step[] {
  let seq = 0;
  return cards
    .flatMap(card => {
      if (card.type !== "thinking" && card.type !== "process_group") return [];
      const steps = workSteps(card, undefined, active, seq);
      seq += Math.max(1, steps.length);
      return steps;
    })
    .sort(compareTimed)
    .map(entry => entry.step);
}

/** Project each turn as a true chronological timeline: thinking precedes prose and tools, consecutive work between
    surface cards (approvals, results, to-dos, steering messages, final reply) groups into in-order work disclosures,
    running model prose stays chronologically in work until complete, and completed non-tool replies promote under
    the same `answer_<turnId>` key as the committed answer. */
export function chatItems(snapshot: Pick<ConversationSnapshot, "cards" | "turns">): Item[] {
  const turns = new Map(snapshot.turns.map(turn => [turn.id, turn]));
  const busy = snapshot.turns.some(turn => ["queued", "running", "stopping", "waiting_approval", "waiting_business"].includes(turn.state));
  const ownerOf = (card: AgentCard) => card.turnId || (snapshot.turns.length === 1 ? snapshot.turns[0].id : "");

  const cardsByTurn = new Map<string, AgentCard[]>();
  const hasNonTodo = new Set<string>();
  for (const card of snapshot.cards) {
    const owner = ownerOf(card);
    if (!owner) continue;
    let bucket = cardsByTurn.get(owner);
    if (!bucket) {
      bucket = [];
      cardsByTurn.set(owner, bucket);
    }
    bucket.push(card);
    if (card.type !== "todos") hasNonTodo.add(owner);
  }

  const orderedEntries: ({ kind: "turn"; turnId: string } | { kind: "orphan"; card: AgentCard })[] = [];
  const seenTurns = new Set<string>();
  for (const card of snapshot.cards) {
    const owner = ownerOf(card);
    if (!owner) {
      orderedEntries.push({ kind: "orphan", card });
      continue;
    }
    if (seenTurns.has(owner)) continue;
    if (card.type === "todos" && hasNonTodo.has(owner)) continue;
    seenTurns.add(owner);
    orderedEntries.push({ kind: "turn", turnId: owner });
  }

  const items: Item[] = [];
  for (const entry of orderedEntries) {
    if (entry.kind === "orphan") {
      items.push(...describe(entry.card, false));
      continue;
    }
    const turnId = entry.turnId;
    const turn = turns.get(turnId);
    const turnCards = cardsByTurn.get(turnId) ?? [];
    const turnIsActive = !!turn && turn.finishedAt === null && turn.state !== "waiting_approval" && turn.state !== "waiting_business";

    if (turn && turn.wake.kind !== "user") {
      items.push({ kind: "wake", id: "wake_" + turn.id, at: turn.createdAt, wake: turn.wake });
    }

    let assistantAnswer: Extract<AgentCard, { type: "answer" }> | undefined;
    let planCard: Extract<AgentCard, { type: "plan" }> | undefined;
    const initialUsers: AgentCard[] = [];
    const changesCards: AgentCard[] = [];
    let experienceTails: Extract<Item, { kind: "experience-note" }>[] = [];

    for (const card of turnCards) {
      if (card.type === "answer" && card.role === "user" && turn && card.id === "user_" + turn.id) {
        initialUsers.push(card);
      } else if (card.type === "answer" && card.role === "assistant") {
        assistantAnswer = card;
      } else if (card.type === "plan") {
        planCard = card;
      } else if (card.type === "experience_note") {
        experienceTails = experienceTails.filter(item => item.file !== card.file);
        experienceTails.push({ kind: "experience-note", id: card.id, botId: card.botId, file: card.file, label: card.label, lessonId: card.lessonId });
      } else if (card.type === "changes") {
        changesCards.push(card);
      }
    }

    const closingCard: ClosingCard | undefined = assistantAnswer ?? planCard;
    for (const card of initialUsers) items.push(...describe(card, false));

    const events: TimelineEvent[] = [];
    let seq = 0;
    for (const card of turnCards) {
      if (card.type === "experience_note" || card.type === "changes") continue;
      if (card.type === "answer" && card.role === "user" && turn && card.id === "user_" + turn.id) continue;
      if (card.type === "thinking" || card.type === "process_group") {
        const extracted = workSteps(card, closingCard, turnIsActive, seq);
        seq += Math.max(1, extracted.length);
        for (const step of extracted) events.push({ kind: "step", ...step });
        continue;
      }
      const state = turn?.state;
      const retryable = !busy && card.id === "error_" + card.turnId && (state === "failed" || state === "budget_exceeded");
      const described = describe(card, retryable);
      if (!described.length) continue;
      if (card.type === "answer" && card.role === "user" && turn && card.id !== "user_" + turn.id) {
        if (state === "cancelled" && turn.inbox.some(message => message.messageId === card.id)) {
          for (const item of described) if (item.kind === "user") item.undelivered = true;
        }
      }
      const isClosing = (card.type === "answer" && card.role === "assistant") || card.type === "plan";
      let at = finiteTime(card.createdAt, isClosing ? Number.MAX_SAFE_INTEGER : finiteTime(turn?.createdAt, 0));
      if (card.type === "todos" && turn && at < turn.createdAt) {
        at = finiteTime(card.updatedAt, turn.createdAt);
      }
      events.push({
        kind: "surface",
        at,
        phase: 3,
        order: typeof card.orderKey === "string" ? card.orderKey : "",
        seq: seq++,
        items: described,
        isClosing,
      });
    }

    events.sort(compareTimed);

    // Promote a trailing completed model response (without tool calls) to an in-place answer under `answer_<turnId>`.
    // While `state === "running"`, keep streaming prose chronologically inside `work` as a live note so pre-tool
    // intro text never flashes as a bottom answer bubble and then teleports upward when tool calls arrive.
    const trailing = events.at(-1);
    if (
      !closingCard &&
      turnIsActive &&
      trailing?.kind === "step" &&
      trailing.rawModel &&
      trailing.rawModel.state === "completed" &&
      !trailing.rawModel.hasToolCalls &&
      trailing.rawModel.text.trim().length > 0
    ) {
      events.pop();
      events.push({
        kind: "surface",
        at: trailing.at,
        phase: 3,
        order: trailing.order,
        seq: trailing.seq,
        isClosing: true,
        items: [{
          kind: "answer",
          id: "answer_" + turnId,
          text: trailing.rawModel.text,
          refs: {},
          streaming: true,
        }],
      });
    }

    type WorkSegment = {
      kind: "work";
      steps: TimedStep[];
      prevSurfaceAt: number | null;
      nextSurfaceAt: number | null;
      followedByClosing: boolean;
    };
    type TurnBlock = WorkSegment | { kind: "surface"; items: Item[]; isClosing?: boolean };

    const blocks: TurnBlock[] = [];
    let lastSurfaceAt: number | null = null;
    for (const event of events) {
      if (event.kind === "step") {
        const prev = blocks.at(-1);
        if (prev && prev.kind === "work") {
          prev.steps.push(event);
        } else {
          blocks.push({ kind: "work", steps: [event], prevSurfaceAt: lastSurfaceAt, nextSurfaceAt: null, followedByClosing: false });
        }
      } else {
        const prev = blocks.at(-1);
        if (prev && prev.kind === "work") {
          prev.nextSurfaceAt = event.at < Number.MAX_SAFE_INTEGER ? event.at : null;
          prev.followedByClosing = Boolean(event.isClosing);
        }
        if (event.at < Number.MAX_SAFE_INTEGER) lastSurfaceAt = event.at;
        blocks.push({ kind: "surface", items: event.items, isClosing: event.isClosing });
      }
    }

    const workBlocks = blocks.filter((block): block is WorkSegment => block.kind === "work" && block.steps.length > 0);
    let workIndex = 0;
    for (const block of blocks) {
      if (block.kind === "work") {
        if (!block.steps.length) continue;
        const idx = workIndex++;
        const isLastWork = idx === workBlocks.length - 1;
        const hasLaterSurface = block.nextSurfaceAt !== null || block.followedByClosing;
        const running = isLastWork && turnIsActive && !hasLaterSurface;
        const interrupted = isLastWork && turn?.state === "cancelled";
        const latestStepEnd = Math.max(...block.steps.map(step => step.finishedAt ?? step.updatedAt));
        let start: number;
        let end: number;
        if (workBlocks.length === 1) {
          start = turn?.startedAt ?? block.steps[0].at;
          end = block.followedByClosing && turn?.finishedAt === null
            ? (block.nextSurfaceAt ?? latestStepEnd)
            : (turn?.finishedAt ?? latestStepEnd);
        } else {
          start = idx === 0 ? (turn?.startedAt ?? block.steps[0].at) : (block.prevSurfaceAt ?? block.steps[0].at);
          end = block.nextSurfaceAt ?? (isLastWork ? turn?.finishedAt : null) ?? latestStepEnd;
        }
        items.push({
          kind: "work",
          id: "work_" + turnId + (idx ? "_" + idx : ""),
          seconds: Math.max(0, Math.round(end - start)),
          running,
          interrupted,
          steps: block.steps.map(step => step.step),
        });
      } else {
        for (const item of block.items) {
          items.push(item);
          if (item.kind === "answer" && !item.streaming && experienceTails.length) {
            items.push(...experienceTails);
            experienceTails = [];
          }
        }
      }
    }

    if (experienceTails.length) items.push(...experienceTails);
    for (const card of changesCards) items.push(...describe(card, false));
  }

  return items;
}

function taskStatus(card: Extract<AgentCard,{type:"task"|"result"}>) {
  const progress = card.task?.progress;
  if (card.type !== "task" || progress == null) return card.state;
  if (typeof progress === "string" || typeof progress === "number") return String(progress);
  if (typeof progress === "object" && !Array.isArray(progress)) {
    return [progress.stage, progress.progress].filter(value => typeof value === "string" || typeof value === "number").join(" · ") || card.state;
  }
  return card.state;
}

export function chatFromSnapshot(snapshot: ConversationSnapshot, models: ModelChoice[]): Chat {
  const c = snapshot.conversation, lastTurn = snapshot.turns.at(-1);
  return {id:c.id,title:c.title,activity:activity(c,lastTurn?.state === "failed"),items:chatItems(snapshot),
    queued:c.queued ?? [], choices:{model:c.modelId ?? "",thinking:String(c.thinking?.effort ?? models.find(m => m.id === c.modelId)?.defaultLevel ?? ""),
      plan:c.planMode ?? false,subagents:c.childrenEnabled,permission:c.permission},
    context:{used:c.context?.providerInputTokens ?? c.context?.estimatedInputTokens ?? 0, window:c.context?.window ?? models.find(m=>m.id === c.modelId)?.window ?? 0},
    tasks:snapshot.cards.flatMap(card => card.type === "task" || card.type === "result" ? [{
      id:card.callId,title:card.title,module:card.action.split(".")[0],state:card.type === "task" ? "running" : card.state === "completed" ? "done" : "failed",now:taskStatus(card),target:card.openTarget ?? undefined,
    }] : [])};
}
