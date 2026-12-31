import { expect, it } from "vitest";
import { installLanguage } from "@talyx/sdk";
import zhCN from "../../locales/zh-CN.json";
import type { AgentCard, Turn } from "../data/types";
import { changeKindLabel, changeLabel, chatChoicesUpdate, chatItems, newChatChoices } from "./live";

it("shows one disclosure per turn and expands all of that turn's work in time order", () => {
  const turn = (id: string, at: number): Turn => ({id, createdAt:at, startedAt:at, finishedAt:at+12,
    state:"completed", conversationId:"chat", workspaceId:"ws", text:"Question", error:null, wake:{kind:"user"}, inbox:[]});
  const thought = (turnId: string, id: string, at: number): AgentCard => ({type:"thinking", turnId, id,
    text:id, startedAt:at, finishedAt:at+1, createdAt:at, updatedAt:at+1, orderKey:id});
  const tool: AgentCard = {id:"calls", type:"process_group", turnId:"one", title:"Working", createdAt:2,
    updatedAt:10, orderKey:"calls", steps:[2, 9].map(at=>({id:"step"+at, title:"Read", details:{},
      state:at === 9 ? "failed" : "completed", startedAt:at, finishedAt:at+1, orderKey:String(at), createdAt:at, updatedAt:at+1}))};
  const items = chatItems({turns:[turn("one",0),turn("two",20)],
    cards:[tool, thought("one","reason",5), thought("two","next",22)]});
  expect(items.map(item=>item.id)).toEqual(["work_one","work_two"]);
  const first = items[0];
  expect(first.kind === "work" && [first.seconds,first.running,first.steps.map(step=>step.id)]).toEqual([12,false,["step2","reason","step9"]]);
});

it("leaves the model's closing text to the answer and folds thinking to one line", () => {
  const turn: Turn = {id:"one", createdAt:0, startedAt:0, finishedAt:9, state:"completed", conversationId:"chat",
    workspaceId:"ws", text:"Question", error:null, wake:{kind:"user"}, inbox:[]};
  const model: AgentCard = {id:"model_one", type:"process_group", turnId:"one", title:"Working", createdAt:1, updatedAt:8,
    orderKey:"m", steps:[{id:"note", title:"Model response", details:{text:"See [the page](https://x.test)"},
      state:"completed", startedAt:8, finishedAt:8, orderKey:"8", createdAt:8, updatedAt:8}]};
  const thinking: AgentCard = {type:"thinking", turnId:"one", id:"t", text:"Long reasoning", startedAt:2, finishedAt:3,
    createdAt:2, updatedAt:3, orderKey:"t"};
  const answer = {id:"a", type:"answer", role:"assistant", turnId:"one", text:"See the page", modelStepId:"note", references:[], sources:[]} as unknown as AgentCard;
  const progress = {...model, id:"model_note", steps:[{...model.steps[0], id:"progress", details:{text:"I found two records."}, startedAt:1}]};
  for (const finalText of ["See the page", "See [the page](https://x.test)"]) {
    const [work] = chatItems({turns:[turn], cards:[progress, model, thinking, {...answer, text:finalText} as AgentCard]});
    expect(work.kind === "work" && work.steps.map(step => [step.id, step.note ?? false, step.detail]))
      .toEqual([["progress", true, undefined], ["t", false, "Long reasoning"]]);
  }
});

it("a new chat takes the thinking level the settings keep for its default model", () => {
  const models = [{id:"flash",name:"Research model",connection:"DeepSeek",window:128000,levels:["low","high"],defaultLevel:"high"},
    {id:"other",name:"other",connection:"X",window:8000,levels:[],defaultLevel:""}];
  const defaults = {modelId:"flash",defaultPermission:"read_only",summaryModelId:null,childModelId:null,childThinking:null,
    childrenEnabled:false,memoryEnabled:true,modelThinking:{flash:"low"}} as const;
  expect(newChatChoices({...defaults, modelThinking:{...defaults.modelThinking}}, models))
    .toEqual({model:"flash",thinking:"low",permission:"read_only",subagents:false,plan:false});
  // Nothing kept for the model: its own default level.
  expect(newChatChoices({...defaults, modelThinking:{}}, models).thinking).toBe("high");
  expect(chatChoicesUpdate(newChatChoices({...defaults, modelThinking:{flash:"low"}}, models)).thinking).toEqual({effort:"low"});
});
it("a message added to a running turn sits between the work before and after it; one the stopped turn never read says so", () => {
  const turn = (state: Turn["state"], inbox: string[]): Turn => ({id:"t", createdAt:0, startedAt:0, finishedAt:50, state, conversationId:"chat",
    workspaceId:"ws", text:"Monthly returns for five names", error:null, wake:{kind:"user"}, inbox:inbox.map(messageId => ({messageId}))});
  const user = (id: string, at: number, text: string) => ({id, type:"answer", role:"user", turnId:"t", text, references:[], sources:[],
    view:null, attachments:[], createdAt:at, updatedAt:at, orderKey:String(at)}) as unknown as AgentCard;
  const steps: AgentCard = {id:"process_t", type:"process_group", turnId:"t", title:"Working", createdAt:1, updatedAt:40, orderKey:"p",
    steps:[5, 30].map(at => ({id:"s"+at, title:"Read", details:{}, state:"completed", startedAt:at, finishedAt:at+1, orderKey:String(at), createdAt:at, updatedAt:at+1}))};
  const cards = [user("user_t", 0, "Monthly returns for five names"), steps, user("user_x", 12, "Only BTC and NVDA")];
  const items = chatItems({turns:[turn("cancelled", [])], cards});
  expect(items.map(item => item.id)).toEqual(["user_t", "work_t", "user_x", "work_t_1"]);
  const [, before, , after] = items;
  expect(before.kind === "work" && [before.steps.map(s => s.id), before.interrupted]).toEqual([["s5"], false]);
  expect(after.kind === "work" && [after.steps.map(s => s.id), after.interrupted]).toEqual([["s30"], true]);
  const unread = chatItems({turns:[turn("cancelled", ["user_x"])], cards}).find(item => item.id === "user_x");
  expect(unread?.kind === "user" && unread.undelivered).toBe(true);
});

it("marks a turn the chat's schedule started and says when a waiting approval expires", () => {
  const turn: Turn = {id:"t", createdAt:3600, startedAt:3600, finishedAt:null, state:"waiting_approval", conversationId:"chat",
    workspaceId:"ws", text:"Morning check", error:null, wake:{kind:"schedule", routine:"Morning check"}, inbox:[]};
  const approval = {id:"approval_1", type:"approval", turnId:"t", version:1, conversationId:"chat", childRunId:null, toolCallId:"c",
    callId:"c", action:"example.write_note", input:{}, proposal:{risks:["write"]}, state:"waiting", decision:null, reason:"",
    createdAt:3601, expiresAt:5400} as unknown as AgentCard;
  const items = chatItems({turns:[turn], cards:[approval]});
  expect(items.map(item => item.kind)).toEqual(["wake", "approval"]);
  expect(items[0].kind === "wake" && items[0].wake).toEqual({kind:"schedule", routine:"Morning check"});
  expect(items[1].kind === "approval" && items[1].expires).toBe(5400);
});

it("enables Retry on failed error cards carrying turnId and preserves source published dates", () => {
  const failedTurn: Turn = {id:"turn-err", createdAt:10, startedAt:10, finishedAt:12, state:"failed", conversationId:"chat",
    workspaceId:"ws", text:"Run", error:null, wake:{kind:"user"}, inbox:[]};
  const errorCard = {id:"error_turn-err", type:"error", turnId:"turn-err", code:"provider_error", message:"Upstream 500",
    createdAt:12, updatedAt:12, orderKey:"12"} as unknown as AgentCard;
  const answerCard = {id:"ans_1", type:"answer", role:"assistant", turnId:"turn-err", text:"See source",
    references:[], sources:[{id:"s1", url:"https://example.com/news", title:"Report", publishedAt:"2026-11-30"}],
    view:null, attachments:[], createdAt:11, updatedAt:11, orderKey:"11"} as unknown as AgentCard;
  const items = chatItems({turns:[failedTurn], cards:[answerCard, errorCard]});
  const err = items.find(i => i.kind === "error");
  expect(err && err.kind === "error" && err.retry).toBe(true);
  const ans = items.find(i => i.kind === "answer");
  expect(ans && ans.kind === "answer" && ans.sources?.[0]?.published).toBe("2026-11-30");
});

it("hides successful experience recording steps and places quiet experience-note tail after the answer", () => {
  const turn: Turn = {id:"t-exp", createdAt:0, startedAt:0, finishedAt:5, state:"completed", conversationId:"bot-conv",
    workspaceId:"ws", text:"Compare runs", error:null, wake:{kind:"user"}, inbox:[]};
  const proc: AgentCard = {id:"process_t-exp", type:"process_group", turnId:"t-exp", title:"Working", createdAt:1, updatedAt:3,
    orderKey:"1", steps:[
      {id:"s1", title:"Experience record ledger", action:"experience_record_ledger", details:{effects:["write"]},
        state:"completed", startedAt:1, finishedAt:2, orderKey:"1", createdAt:1, updatedAt:2},
      {id:"s2", title:"Experience record lesson", action:"experience_record_lesson", details:{effects:["write"]},
        state:"completed", startedAt:2, finishedAt:3, orderKey:"2", createdAt:2, updatedAt:3},
    ]};
  const noteCard = {id:"exp_note_1", type:"experience_note", turnId:"t-exp", botId:"b1", file:"ledger", label:"run-1",
    createdAt:2, updatedAt:2, orderKey:"2"} as unknown as AgentCard;
  const answerCard = {id:"ans_exp", type:"answer", role:"assistant", turnId:"t-exp", text:"Comparison complete.",
    references:[], sources:[], view:null, attachments:[], createdAt:4, updatedAt:4, orderKey:"4"} as unknown as AgentCard;
  const items = chatItems({turns:[turn], cards:[proc, noteCard, answerCard]});
  expect(items.map(i => i.kind)).toEqual(["answer", "experience-note"]);
  expect(items[1].kind === "experience-note" && [items[1].botId, items[1].file]).toEqual(["b1", "ledger"]);
});

it("humanizes non-file changes card labels while preserving file names and translates change.what in zh-CN", () => {
  installLanguage("en", {});
  expect(changeKindLabel("created")).toBe("Created");
  expect(changeKindLabel("updated")).toBe("Updated");
  expect(changeKindLabel("deleted")).toBe("Deleted");

  expect(changeLabel({ label: "Chart · Add to watchlist", objectId: null, openTarget: null, action: "chart.add_to_watchlist" }))
    .toBe("Chart · Add to watchlist");
  expect(changeLabel({ label: "market.write_watchlist", objectId: null, openTarget: null }))
    .toBe("Market · Write watchlist");
  expect(changeLabel({ label: "platform.settings.write", objectId: null, openTarget: null }))
    .toBe("Settings write");
  // File names and module object labels with objectId/openTarget are never mangled
  expect(changeLabel({ label: "report.md", objectId: "/workspace/report.md", openTarget: null }))
    .toBe("report.md");
  expect(changeLabel({
    label: "my_ind.py",
    objectId: "file:///workspace/my_ind.py",
    openTarget: { module: "developer", panelType: "main", objectId: "file:my_ind.py" },
  })).toBe("my_ind.py");

  const turn: Turn = {id:"t-chg", createdAt:0, startedAt:0, finishedAt:2, state:"completed", conversationId:"chat",
    workspaceId:"ws", text:"Edit", error:null, wake:{kind:"user"}, inbox:[]};
  const changesCard: AgentCard = {
    id: "changes_t-chg",
    type: "changes",
    turnId: "t-chg",
    undone: false,
    createdAt: 1,
    updatedAt: 1,
    orderKey: "1",
    items: [
      { callId: "c1", objectId: null, label: "chart.add_to_watchlist", kind: "updated", reversible: false, openTarget: null },
      { callId: "c2", objectId: "/workspace/big.bin", label: "big.bin", kind: "created", reversible: false, openTarget: null },
    ],
  };
  const [item] = chatItems({ turns: [turn], cards: [changesCard] });
  expect(item.kind).toBe("changes");
  if (item.kind === "changes") {
    expect(item.changes.map(c => [c.label, c.what, c.reversible])).toEqual([
      ["Chart · Add to watchlist", "updated", false],
      ["big.bin", "created", false],
    ]);
  }

  try {
    installLanguage("zh-CN", {
      agent: zhCN,
      market: { Market: "行情", Delete: "删除" },
      chart: { Chart: "图表", Create: "创建" },
    });
    expect(changeKindLabel("created")).toBe("已创建");
    expect(changeKindLabel("updated")).toBe("已更新");
    expect(changeKindLabel("deleted")).toBe("已删除");
    // Multi-part actions in zh-CN must NOT drop resource nouns when the verb segment exists in locale
    expect(changeLabel({ label: "Market · Watchlists delete", objectId: null, openTarget: null, action: "market.watchlists.delete" }))
      .toBe("行情 · Watchlists delete");
    expect(changeLabel({ label: "Chart · Alerts create", objectId: null, openTarget: null, action: "chart.alerts.create" }))
      .toBe("图表 · Alerts create");
    // Single-part native actions localize dynamically on language change
    expect(changeLabel({ label: "write_file", objectId: null, openTarget: null, action: "write_file" }))
      .toBe(zhCN["Write file"]);
  } finally {
    installLanguage("en", {});
  }
});

it("orders legacy thinking strictly before model prose when timestamps match and skips phantom empty model steps", () => {
  const turn: Turn = {id:"t-legacy", createdAt:0, startedAt:0, finishedAt:10, state:"completed", conversationId:"chat",
    workspaceId:"ws", text:"Hi", error:null, wake:{kind:"user"}, inbox:[]};
  // Legacy persistence wrote model_<id> BEFORE thinking_<id> with identical startedAt and smaller orderKey.
  const emptyModel: AgentCard = {id:"model_empty", type:"process_group", turnId:"t-legacy", title:"Composing response",
    createdAt:1, updatedAt:1, orderKey:"0001", steps:[{id:"empty", title:"Model response", details:{text:""},
      state:"running", startedAt:1, finishedAt:null, orderKey:"0001", createdAt:1, updatedAt:1}]};
  const legacyModel: AgentCard = {id:"model_r1", type:"process_group", turnId:"t-legacy", title:"Composing response",
    createdAt:5, updatedAt:6, orderKey:"0002", steps:[{id:"r1", title:"Model response", details:{text:"Checking market data..."},
      state:"completed", startedAt:5, finishedAt:6, orderKey:"0002", createdAt:5, updatedAt:6}]};
  const legacyThinking: AgentCard = {id:"thinking_r1", type:"thinking", turnId:"t-legacy", text:"First let me check.",
    startedAt:5, finishedAt:5.8, createdAt:5, updatedAt:5.8, orderKey:"0003"};
  const tool: AgentCard = {id:"process_t-legacy", type:"process_group", turnId:"t-legacy", title:"Working",
    createdAt:6, updatedAt:7, orderKey:"0004", steps:[{id:"call1", title:"Quote", action:"market.quote", details:{},
      state:"completed", startedAt:6, finishedAt:7, orderKey:"0004", createdAt:6, updatedAt:7}]};

  const [work] = chatItems({turns:[turn], cards:[emptyModel, legacyModel, legacyThinking, tool]});
  expect(work.kind).toBe("work");
  if (work.kind === "work") {
    expect(work.steps.map(s => [s.id, s.kind])).toEqual([
      ["thinking_r1", "thinking"],
      ["r1", "note"],
      ["call1", "tool"],
    ]);
  }
});

it("keeps running model prose in work without bottom-bubble teleportation and promotes only completed non-tool replies", () => {
  const activeTurn: Turn = {id:"t-stream", createdAt:0, startedAt:0, finishedAt:null, state:"running",
    conversationId:"chat", workspaceId:"ws", text:"Hello", error:null, wake:{kind:"user"}, inbox:[]};
  const thinkingRunning: AgentCard = {id:"thinking_r1", type:"thinking", turnId:"t-stream", text:"Thinking about greeting",
    startedAt:1, finishedAt:null, createdAt:1, updatedAt:2, orderKey:"1", modelRunId:"r1"};

  // Phase 1: thinking only -> single running work item with running thinking step.
  const phase1 = chatItems({turns:[activeTurn], cards:[thinkingRunning]});
  expect(phase1.map(i => i.kind)).toEqual(["work"]);
  expect(phase1[0].kind === "work" && [phase1[0].running, phase1[0].steps[0].kind, phase1[0].steps[0].state]).toEqual([true, "thinking", "running"]);

  // Phase 2a: text starts streaming (state="running", hasToolCalls=false) -> stays chronologically inside `work`
  // as a live note rather than flashing as a bottom answer bubble that would teleport upward if tool calls follow.
  const thinkingDone: AgentCard = {...thinkingRunning, finishedAt:3, updatedAt:3};
  const streamingModel: AgentCard = {id:"model_r1", type:"process_group", turnId:"t-stream", title:"Composing response",
    createdAt:3, updatedAt:4, orderKey:"2", steps:[{id:"r1", title:"Model response",
      details:{text:"Hello! How can I help?", hasToolCalls:false, modelRunId:"r1"},
      state:"running", startedAt:3, finishedAt:null, orderKey:"2", createdAt:3, updatedAt:4}]};
  const phase2a = chatItems({turns:[activeTurn], cards:[thinkingDone, streamingModel]});
  expect(phase2a.map(i => [i.kind, i.id])).toEqual([["work", "work_t-stream"]]);
  expect(phase2a[0].kind === "work" && phase2a[0].running).toBe(true);
  expect(phase2a[0].kind === "work" && phase2a[0].steps.map(s => [s.id, s.kind, s.note ?? false])).toEqual([
    ["thinking_r1", "thinking", false],
    ["r1", "note", true],
  ]);

  // Phase 2b: if tool_call_chunks arrive, prose remains in the exact same chronological `work` slot above the tool call.
  const preToolModel: AgentCard = {...streamingModel, steps:[{...streamingModel.steps[0], details:{text:"Checking AAPL...", hasToolCalls:true, modelRunId:"r1"}, state:"completed", finishedAt:4}]};
  const toolCall: AgentCard = {id:"process_t-stream", type:"process_group", turnId:"t-stream", title:"Working",
    createdAt:4, updatedAt:5, orderKey:"3", steps:[{id:"tc1", title:"Quote AAPL", action:"market.quote",
      details:{effects:["read"]}, state:"running", startedAt:4, finishedAt:null, orderKey:"3", createdAt:4, updatedAt:5}]};
  const phase2b = chatItems({turns:[activeTurn], cards:[thinkingDone, preToolModel, toolCall]});
  expect(phase2b.map(i => [i.kind, i.id])).toEqual([["work", "work_t-stream"]]);
  expect(phase2b[0].kind === "work" && phase2b[0].steps.map(s => s.id)).toEqual(["thinking_r1", "r1", "tc1"]);

  // Phase 2c: when a non-tool model call completes (state="completed", hasToolCalls=false) before the committed answer card,
  // it promotes cleanly to `answer_<turnId>` and folds thinking above it.
  const completedModel: AgentCard = {...streamingModel, steps:[{...streamingModel.steps[0], state:"completed", finishedAt:4.5}]};
  const phase2c = chatItems({turns:[activeTurn], cards:[thinkingDone, completedModel]});
  expect(phase2c.map(i => [i.kind, i.id])).toEqual([["work", "work_t-stream"], ["answer", "answer_t-stream"]]);
  expect(phase2c[0].kind === "work" && [phase2c[0].running, phase2c[0].steps[0].seconds]).toEqual([false, 2]);
  expect(phase2c[1].kind === "answer" && [phase2c[1].streaming, phase2c[1].text]).toEqual([true, "Hello! How can I help?"]);

  // Phase 3: final committed answer replaces streaming draft under the exact same item id with zero duplicate model step.
  const doneTurn: Turn = {...activeTurn, state:"completed", finishedAt:5};
  const committedAnswer = {id:"answer_t-stream", type:"answer", role:"assistant", turnId:"t-stream",
    text:"Hello! How can I help?", modelStepId:"r1", references:[], sources:[], view:null, attachments:[],
    createdAt:5, updatedAt:5, orderKey:"3"} as unknown as AgentCard;
  const phase3 = chatItems({turns:[doneTurn], cards:[thinkingDone, completedModel, committedAnswer]});
  expect(phase3.map(i => [i.kind, i.id])).toEqual([["work", "work_t-stream"], ["answer", "answer_t-stream"]]);
  expect(phase3[1].kind === "answer" && Boolean(phase3[1].streaming)).toBe(false);
});

it("keeps intro prose before tool calls inside work and never teleports round 2 work backwards across surface cards", () => {
  const turn: Turn = {id:"t-multi", createdAt:0, startedAt:0, finishedAt:20, state:"completed",
    conversationId:"chat", workspaceId:"ws", text:"Run backtest", error:null, wake:{kind:"user"}, inbox:[]};
  const user: AgentCard = {id:"user_t-multi", type:"answer", role:"user", turnId:"t-multi", text:"Run backtest",
    references:[], sources:[], view:null, attachments:[], createdAt:0, updatedAt:0, orderKey:"0"};
  const think1: AgentCard = {id:"thinking_1", type:"thinking", turnId:"t-multi", text:"Round 1 reasoning",
    startedAt:1, finishedAt:2, createdAt:1, updatedAt:2, orderKey:"1"};
  const prose1: AgentCard = {id:"model_1", type:"process_group", turnId:"t-multi", title:"Composing response",
    createdAt:2, updatedAt:3, orderKey:"2", steps:[{id:"m1", title:"Model response",
      details:{text:"Running backtest now.", hasToolCalls:true}, state:"completed", startedAt:2, finishedAt:3, orderKey:"2", createdAt:2, updatedAt:3}]};
  const approval = {id:"app_1", type:"approval", turnId:"t-multi", version:2, conversationId:"chat", childRunId:null,
    toolCallId:"tc1", callId:"c1", action:"quant.run", input:{}, proposal:{risks:["write"]}, state:"allowed",
    decision:"allow", reason:"", createdAt:4, updatedAt:5, orderKey:"4", expiresAt:null} as unknown as AgentCard;
  const proc: AgentCard = {id:"process_t-multi", type:"process_group", turnId:"t-multi", title:"Working",
    createdAt:6, updatedAt:15, orderKey:"6", steps:[
      {id:"s1", title:"Run backtest", action:"quant.run", details:{effects:["write"]}, state:"completed", startedAt:6, finishedAt:8, orderKey:"6", createdAt:6, updatedAt:8},
      {id:"s2", title:"Fetch metrics", action:"quant.metrics", details:{effects:["read"]}, state:"completed", startedAt:13, finishedAt:15, orderKey:"13", createdAt:13, updatedAt:15},
    ]};
  const summary: AgentCard = {id:"sum_1", type:"summary", turnId:"t-multi", title:"Momentum Backtest", subtitle:"1D",
    keyNumbers:[{label:"Sharpe", value:"1.8", unit:"", direction:"up"}],
    openTarget:{module:"quant", panelType:"backtest", objectId:"bt-1"}, createdAt:9, updatedAt:9, orderKey:"9"};
  const think2: AgentCard = {id:"thinking_2", type:"thinking", turnId:"t-multi", text:"Round 2 reasoning",
    startedAt:11, finishedAt:12, createdAt:11, updatedAt:12, orderKey:"11"};
  const answer: AgentCard = {id:"answer_t-multi", type:"answer", role:"assistant", turnId:"t-multi", text:"Sharpe is 1.8.",
    modelStepId:"m2", references:[], sources:[], view:null, attachments:[], createdAt:18, updatedAt:18, orderKey:"18"};
  const changes: AgentCard = {id:"changes_t-multi", type:"changes", turnId:"t-multi", undone:false,
    items:[{callId:"c1", objectId:"bt-1", label:"Momentum Backtest", kind:"created", reversible:true, openTarget:null}],
    createdAt:5, updatedAt:19, orderKey:"5"};

  const items = chatItems({turns:[turn], cards:[user, think1, prose1, approval, changes, proc, summary, think2, answer]});
  expect(items.map(i => [i.kind, i.id])).toEqual([
    ["user", "user_t-multi"],
    ["work", "work_t-multi"],
    ["approval", "app_1"],
    ["work", "work_t-multi_1"],
    ["result", "sum_1"],
    ["work", "work_t-multi_2"],
    ["answer", "answer_t-multi"],
    ["changes", "changes_t-multi"],
  ]);
  const w0 = items[1], w1 = items[3], w2 = items[5];
  expect(w0.kind === "work" && w0.steps.map(s => s.id)).toEqual(["thinking_1", "m1"]);
  expect(w1.kind === "work" && w1.steps.map(s => s.id)).toEqual(["s1"]);
  expect(w2.kind === "work" && w2.steps.map(s => s.id)).toEqual(["thinking_2", "s2"]);
});

it("deduplicates plan card modelStepId against streaming model card", () => {
  const turn: Turn = {id:"t-plan", createdAt:0, startedAt:0, finishedAt:5, state:"completed",
    conversationId:"chat", workspaceId:"ws", text:"Make a plan", error:null, wake:{kind:"user"}, inbox:[]};
  const model: AgentCard = {id:"model_p1", type:"process_group", turnId:"t-plan", title:"Composing response",
    createdAt:1, updatedAt:4, orderKey:"1", steps:[{id:"p1", title:"Model response", details:{text:"Step 1. Do X"},
      state:"completed", startedAt:1, finishedAt:4, orderKey:"1", createdAt:1, updatedAt:4}]};
  const plan: AgentCard = {id:"plan_t-plan", type:"plan", turnId:"t-plan", text:"Step 1. Do X (refined)", modelStepId:"p1",
    state:"waiting", createdAt:5, updatedAt:5, orderKey:"2"};
  const items = chatItems({turns:[turn], cards:[model, plan]});
  expect(items.map(i => i.kind)).toEqual(["plan", "plan-ask"]);
});

it("does not split active work or clear running when non-rendered task/result cards exist and skips blank thinking", () => {
  const turn: Turn = {id:"t-task", createdAt:0, startedAt:0, finishedAt:null, state:"running",
    conversationId:"chat", workspaceId:"ws", text:"Run job", error:null, wake:{kind:"user"}, inbox:[]};
  const blankThink: AgentCard = {id:"thinking_blank", type:"thinking", turnId:"t-task", text:"   \n",
    startedAt:1, finishedAt:null, createdAt:1, updatedAt:1, orderKey:"1"};
  const proc: AgentCard = {id:"process_t-task", type:"process_group", turnId:"t-task", title:"Working",
    createdAt:2, updatedAt:8, orderKey:"2", steps:[
      {id:"s1", title:"Start job", action:"quant.run", details:{effects:["write"]}, state:"completed", startedAt:2, finishedAt:3, orderKey:"2", createdAt:2, updatedAt:3},
      {id:"s2", title:"Read output", action:"quant.read", details:{effects:["read"]}, state:"running", startedAt:7, finishedAt:null, orderKey:"7", createdAt:7, updatedAt:8},
    ]};
  const bgTask = {id:"task_c1", type:"task", turnId:"t-task", callId:"c1", state:"running", action:"quant.run",
    op:null, title:"Backtest", task:{progress:"50%"}, result:null, summary:null, error:null, openTarget:null,
    createdAt:4, updatedAt:5, orderKey:"4"} as unknown as AgentCard;
  const bgResult = {id:"task_c2", type:"result", turnId:"t-task", callId:"c2", state:"completed", action:"quant.run",
    op:null, title:"Backtest", result:{}, summary:null, error:null, openTarget:null,
    createdAt:9, updatedAt:9, orderKey:"9"} as unknown as AgentCard;

  const items = chatItems({turns:[turn], cards:[blankThink, proc, bgTask, bgResult]});
  expect(items.length).toBe(1);
  expect(items[0].kind).toBe("work");
  if (items[0].kind === "work") {
    expect(items[0].running).toBe(true);
    expect(items[0].steps.map(s => s.id)).toEqual(["s1", "s2"]);
  }
});
