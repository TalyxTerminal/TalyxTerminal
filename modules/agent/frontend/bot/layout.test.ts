import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";

describe("Agent narrow Bot/Chat layout", () => {
  let server: ViteDevServer;
  let browser: Browser;
  let context: BrowserContext;
  let origin: string;
  const cacheDir = mkdtempSync(join(tmpdir(), "talyx-vite-agent-layout-"));

  const layoutFixture = `<style>html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; }</style>
  <div id="root"></div><script type="module">
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { TxButton, TxIconButton, TxRoot, TxRow, TxSegmented, TxSettingsGroup, TxSwitch } from "@talyx/sdk";
    import { Markdown } from "/../modules/agent/frontend/cards/markdown.tsx";
    import { Items } from "/../modules/agent/frontend/chat/Items.tsx";
    import "/../modules/agent/frontend/chat/chat.css";
    import "/../modules/agent/frontend/bot/bot.css";

    const wideTable = [
      "| Col1 | Col2 | Col3 | Col4 | Col5 | Col6 | Col7 | Col8 |",
      "|---|---|---|---|---|---|---|---|",
      "| ValueAlpha12345 | ValueBeta12345 | ValueGamma12345 | ValueDelta12345 | ValueEpsilon123 | ValueZeta123456 | ValueEta1234567 | ValueTheta12345 |",
    ].join("\\n");

    const longParagraph = "Long analytical message explaining market breadth, liquidity conditions, cross-venue spreads, and risk constraints across multiple lines so the stream genuinely overflows its narrow split container height. ".repeat(3);
    const messages = Array.from({ length: 30 }, (_, index) => ({
      id: "msg-" + (index + 1),
      text: "Message #" + (index + 1) + ": " + longParagraph,
    }));

    function LayoutHarness() {
      const [chatSummaryOpen, setChatSummaryOpen] = React.useState(true);
      const [botRailOpen, setBotRailOpen] = React.useState(true);
      const [streamStage, setStreamStage] = React.useState("thinking");
      const [memoryOn, setMemoryOn] = React.useState(false);
      const noopActions = {
        open() {}, decide() {}, undo() {}, pane() {}, copy() {}, fork() {}, failure() {},
      };
      const timelineItems = streamStage === "done"
        ? [
            { kind: "work", id: "work_t1", seconds: 2, running: false, steps: [{ id: "th1", kind: "thinking", label: "**Step 1**: Verify quotes", detail: "**Step 1**: Verify quotes", seconds: 2 }] },
            { kind: "answer", id: "answer_t1", text: "Final reply ready.", refs: {}, streaming: false },
          ]
        : streamStage === "streaming-note"
        ? [
            {
              kind: "work",
              id: "work_t1",
              seconds: 3,
              running: true,
              steps: [
                { id: "th1", kind: "thinking", label: "**Step 1**: Verify quotes", detail: "**Step 1**: Verify quotes", seconds: 2 },
                { id: "m1", kind: "note", note: true, label: "Live streaming answer prose...", state: "running" },
              ],
            },
          ]
        : streamStage === "thinking-paused"
        ? [
            { kind: "work", id: "work_t1", seconds: 2, running: true, steps: [{ id: "th1", kind: "thinking", label: "**Step 1**: Verify quotes", detail: "**Step 1**: Verify quotes", seconds: 2 }] },
          ]
        : [
            { kind: "work", id: "work_t1", seconds: 1, running: true, steps: [{ id: "th1", kind: "thinking", label: "**Step 1**: Checking **BTC**", detail: "**Step 1**: Checking **BTC**", state: "running" }] },
            { kind: "answer", id: "answer_t1", text: "Draft answer...", refs: {}, streaming: true },
          ];
      const longRunningItems = [
        {
          kind: "work",
          id: "work_long",
          seconds: 9,
          running: true,
          steps: [
            { id: "s1", kind: "tool", label: "Step 1", icon: "read" },
            { id: "s2", kind: "tool", label: "Step 2", icon: "read" },
            { id: "s3", kind: "tool", label: "Step 3", icon: "read" },
            { id: "s4", kind: "tool", label: "Step 4", icon: "read" },
            { id: "s5", kind: "tool", label: "Step 5", icon: "run", state: "running" },
          ],
        },
      ];
      return React.createElement(TxRoot, null,
        React.createElement("div", { id: "bot-wrap", style: { width: "360px", height: "220px", display: "flex", flexDirection: "column" } },
          React.createElement("div", { className: "bot-exp-file" },
            React.createElement("div", { className: "bot-exp-file-head" },
              React.createElement(TxIconButton, { size: "sm", icon: "arrow-left", label: "Back" }),
              React.createElement("span", { id: "exp-path", className: "bot-exp-path", title: "/workspace/experience/lessons.md" }, "/workspace/experience/lessons.md"),
              React.createElement("div", { id: "exp-actions", className: "bot-exp-file-actions" },
                React.createElement(TxButton, { size: "sm", variant: "quiet" }, "Show in folder"),
                React.createElement(TxButton, { size: "sm", variant: "quiet" }, "Cancel"),
                React.createElement(TxButton, { size: "sm", variant: "primary" }, "Save"),
              ),
            ),
          ),
        ),
        React.createElement("div", { id: "chat-wrap", style: { width: "420px", height: "420px" } },
          React.createElement("div", { className: "chat-panel" },
            React.createElement("div", { className: "chat-main" },
              React.createElement("div", { className: "chat-body" },
                React.createElement("div", { id: "chat-center", className: "chat-center" },
                  React.createElement("div", { id: "chat-stream", className: "chat-stream" },
                    React.createElement("div", { id: "chat-column", className: "chat-column" },
                      React.createElement("div", { className: "chat-item" },
                        React.createElement("div", { className: "chat-answer-block" },
                          React.createElement("div", { className: "chat-answer" },
                            React.createElement(Markdown, { text: wideTable, renderers: { reference: () => null, link: l => l } }),
                          ),
                        ),
                      ),
                    ),
                  ),
                  React.createElement("div", { className: "chat-column chat-foot" },
                    React.createElement("div", { id: "jump-bar", className: "chat-jump-bar" },
                      React.createElement(TxIconButton, { className: "chat-jump", variant: "outline", icon: "arrow-down", label: "Jump to latest" }),
                    ),
                    React.createElement("div", { id: "composer-box", className: "chat-composer", style: { height: "48px" } }, "Composer"),
                  ),
                ),
                React.createElement("aside", { id: "chat-rail", className: "chat-rail" },
                  React.createElement("div", { className: "chat-rail-head" }, "Summary"),
                  React.createElement("div", { className: "chat-rail-body" }, React.createElement("p", { className: "chat-rail-none" }, "Items")),
                ),
              ),
            ),
          ),
        ),
        React.createElement("div", { id: "narrow-chat-container", style: { width: "680px", height: "600px", overflow: "hidden" } },
          React.createElement("div", { className: "chat-panel", "data-list-hidden": "true" },
            React.createElement("div", { className: "chat-main" },
              React.createElement("div", { className: "chat-head" },
                React.createElement("span", { className: "chat-title-plain" }, "Narrow Chat"),
                React.createElement("span", { className: "chat-spacer" }),
                React.createElement(TxButton, { id: "toggle-chat-summary", size: "sm", onClick: () => setChatSummaryOpen(v => !v) }, chatSummaryOpen ? "Hide summary" : "Show summary"),
              ),
              React.createElement("div", { className: "chat-body" },
                React.createElement("div", { id: "narrow-chat-center", className: "chat-center" },
                  React.createElement("div", { id: "narrow-chat-stream", className: "chat-stream" },
                    React.createElement("div", { className: "chat-column" },
                      messages.map(m => React.createElement("div", { key: m.id, className: "chat-item" },
                        React.createElement("div", { className: "chat-answer-block" },
                          React.createElement("div", { className: "chat-answer" }, m.text),
                        ),
                      )),
                    ),
                  ),
                  React.createElement("div", { className: "chat-column chat-foot" },
                    React.createElement("div", { id: "narrow-chat-composer", className: "chat-box", style: { height: "72px" } }, "Chat Composer"),
                  ),
                ),
                chatSummaryOpen && React.createElement("aside", { id: "narrow-chat-rail", className: "chat-rail" },
                  React.createElement("div", { className: "chat-rail-head" }, "Summary"),
                  React.createElement("div", { className: "chat-rail-body" },
                    Array.from({ length: 8 }, (_, idx) => React.createElement("p", { key: idx, className: "chat-rail-none" }, "Summary item " + (idx + 1))),
                  ),
                ),
              ),
            ),
          ),
        ),
        React.createElement("div", { id: "narrow-bot-container", style: { width: "680px", height: "600px", overflow: "hidden" } },
          React.createElement("div", { className: "bot-panel" },
            React.createElement("aside", { className: "bot-side" }, "Side"),
            React.createElement("div", { className: "bot-main" },
              React.createElement("div", { className: "bot-head" },
                React.createElement("span", { className: "bot-title-name" }, "Signal Bot"),
                React.createElement("span", { className: "bot-spacer" }),
                React.createElement(TxButton, { id: "toggle-bot-rail", size: "sm", onClick: () => setBotRailOpen(v => !v) }, botRailOpen ? "Hide details" : "Show details"),
              ),
              React.createElement("div", { className: "bot-body" },
                React.createElement("div", { id: "narrow-bot-center", className: "bot-center" },
                  React.createElement("div", { id: "narrow-bot-stream", className: "bot-stream" },
                    React.createElement("div", { className: "bot-column" },
                      messages.map(m => React.createElement("div", { key: m.id, className: "bot-said" },
                        React.createElement("div", { className: "bot-said-items" },
                          React.createElement("div", { className: "bot-bubble chat-answer" }, m.text),
                        ),
                      )),
                    ),
                  ),
                  React.createElement("div", { className: "bot-column bot-foot" },
                    React.createElement("div", { id: "narrow-bot-composer", className: "chat-box", style: { height: "72px" } }, "Bot Composer"),
                  ),
                ),
                botRailOpen && React.createElement("aside", { id: "narrow-bot-rail", className: "bot-rail" },
                  React.createElement("div", { className: "bot-rail-head" },
                    React.createElement("span", { className: "bot-rail-gap" }),
                    React.createElement("span", { className: "bot-rail-title" }, "Details"),
                    React.createElement(TxIconButton, { id: "close-bot-rail", size: "sm", icon: "close", label: "Close details", onClick: () => setBotRailOpen(false) }),
                  ),
                  React.createElement("div", { id: "narrow-bot-rail-body", className: "bot-rail-body" },
                    Array.from({ length: 30 }, (_, idx) => React.createElement("p", { key: idx, className: "bot-rail-none" }, "Routine " + (idx + 1) + ": " + longParagraph)),
                  ),
                ),
              ),
            ),
          ),
        ),
        React.createElement("div", { id: "ultra-narrow-bot-container", style: { width: "400px", height: "200px", overflow: "hidden" } },
          React.createElement("div", { className: "bot-panel" },
            React.createElement("aside", { className: "bot-side" }, "Side"),
            React.createElement("div", { className: "bot-main" },
              React.createElement("div", { id: "ultra-narrow-bot-head", className: "bot-head" },
                React.createElement(TxButton, { variant: "tool", size: "sm", className: "bot-title" },
                  React.createElement("span", { className: "bot-title-name" }, "Very Long Signal Monitoring Bot Name"),
                ),
                React.createElement("span", { id: "ultra-narrow-state", className: "bot-head-state" }, "Paused"),
                React.createElement("span", { className: "bot-spacer" }),
                React.createElement("div", { id: "ultra-narrow-actions", className: "bot-head-actions" },
                  React.createElement(TxButton, { size: "sm", variant: "quiet" }, "Resume"),
                  React.createElement(TxIconButton, { size: "sm", icon: "settings", label: "Bot settings" }),
                  React.createElement(TxIconButton, { size: "sm", icon: "columns", label: "Show details" }),
                ),
                React.createElement("span", { id: "ultra-narrow-overflow", className: "bot-head-overflow" },
                  React.createElement(TxIconButton, { size: "sm", icon: "more", label: "Bot actions" }),
                ),
              ),
            ),
          ),
        ),
        React.createElement("div", { id: "timeline-container", style: { width: "420px" } },
          React.createElement(TxButton, { id: "pause-thinking", size: "sm", onClick: () => setStreamStage("thinking-paused") }, "PauseThinking"),
          React.createElement(TxButton, { id: "stream-note", size: "sm", onClick: () => setStreamStage("streaming-note") }, "StreamNote"),
          React.createElement(TxButton, { id: "finish-stream", size: "sm", onClick: () => setStreamStage("done") }, "Finish"),
          React.createElement("div", { id: "timeline-items" },
            React.createElement(Items, { items: timelineItems, actions: noopActions }),
          ),
          React.createElement("div", { id: "long-work-items" },
            React.createElement(Items, { items: longRunningItems, actions: noopActions }),
          ),
        ),
        React.createElement("div", { id: "bot-settings-narrow", style: { width: "300px" } },
          React.createElement("div", { className: "bot-settings" },
            React.createElement(TxSettingsGroup, { title: "Memory", className: "bot-card" },
              React.createElement(TxRow, { title: "Remember across runs" },
                React.createElement(TxSwitch, { hideLabel: true, label: "Remember across runs", checked: memoryOn, onCheckedChange: setMemoryOn }),
              ),
            ),
            React.createElement(TxSettingsGroup, { title: "Experience", className: "bot-card" },
              React.createElement("div", { className: "bot-row-stack" },
                React.createElement(TxRow, { title: "Learn from finished work" },
                  React.createElement(TxSegmented, { size: "sm", value: "off", onChange: () => {}, options: [
                    { value: "off", label: "Off" }, { value: "ask", label: "Ask first" }, { value: "auto", label: "Auto" },
                  ] }),
                ),
              ),
            ),
          ),
        ),
      );
    }
    createRoot(document.getElementById("root")).render(React.createElement(LayoutHarness));
  </script>`;

  beforeAll(async () => {
    const webRoot = fileURLToPath(new URL("../../../../web", import.meta.url));
    server = await createServer({
      root: webRoot,
      configFile: join(webRoot, "vite.config.ts"),
      logLevel: "silent",
      optimizeDeps: { entries: [] },
      cacheDir,
      plugins: [{
        name: "agent-layout-fixture",
        enforce: "pre",
        configureServer(dev) {
          dev.middlewares.use("/__agent_layout__", async (req, res) => {
            res.setHeader("Content-Type", "text/html");
            res.end(await dev.transformIndexHtml(req.originalUrl!, layoutFixture));
          });
        },
      }],
      server: { host: "127.0.0.1", port: 0 },
    });
    await server.listen();
    const addr = server.httpServer!.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    origin = `http://127.0.0.1:${addr.port}`;
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext();
  }, 60_000);

  afterAll(async () => {
    await context?.close();
    await browser?.close();
    await server?.close();
    try {
      rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows Vite/esbuild may briefly retain a handle inside the temp cache directory.
    }
  }, 60_000);

  it("prevents overlap in narrow Bot file header, scrolls wide Markdown tables, and keeps Summary and Jump non-occluding", async () => {
    const page = await context.newPage();
    await page.goto(`${origin}/__agent_layout__`);
    await page.waitForSelector(".agent-md-table");

    const metrics = await page.evaluate(() => {
      const pathEl = document.getElementById("exp-path")!;
      const actionsEl = document.getElementById("exp-actions")!;
      const tableWrap = document.querySelector(".agent-md-table") as HTMLElement;
      const column = document.getElementById("chat-column")!;
      const rail = document.getElementById("chat-rail")!;
      const center = document.getElementById("chat-center")!;
      const stream = document.getElementById("chat-stream")!;
      const jumpBar = document.getElementById("jump-bar")!;
      const composer = document.getElementById("composer-box")!;

      return {
        pathRight: pathEl.getBoundingClientRect().right,
        actionsLeft: actionsEl.getBoundingClientRect().left,
        pathOverflow: getComputedStyle(pathEl).textOverflow,
        tableClientW: tableWrap.clientWidth,
        tableScrollW: tableWrap.scrollWidth,
        columnWidth: column.getBoundingClientRect().width,
        railBottom: rail.getBoundingClientRect().bottom,
        centerTop: center.getBoundingClientRect().top,
        railPosition: getComputedStyle(rail).position,
        streamBottom: stream.getBoundingClientRect().bottom,
        jumpTop: jumpBar.getBoundingClientRect().top,
        jumpBottom: jumpBar.getBoundingClientRect().bottom,
        composerTop: composer.getBoundingClientRect().top,
      };
    });

    expect(metrics.pathOverflow).toBe("ellipsis");
    expect(metrics.pathRight).toBeLessThanOrEqual(metrics.actionsLeft + 0.5);

    expect(metrics.columnWidth).toBeLessThanOrEqual(420.5);
    expect(metrics.tableClientW).toBeLessThanOrEqual(420.5);
    expect(metrics.tableScrollW).toBeGreaterThan(metrics.tableClientW);

    expect(metrics.railPosition).toBe("static");
    expect(metrics.railBottom).toBeLessThanOrEqual(metrics.centerTop + 0.5);
    expect(metrics.streamBottom).toBeLessThanOrEqual(metrics.jumpTop + 0.5);
    expect(metrics.jumpBottom).toBeLessThanOrEqual(metrics.composerTop + 0.5);

    await page.close();
  }, 30_000);

  it("scrolls genuinely overflowing Chat messages inside 680x600 narrow split with summary expanded and collapsed", async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 1400 });
    await page.goto(`${origin}/__agent_layout__`);
    await page.waitForSelector("#narrow-chat-stream");

    const measure = () => page.evaluate(() => {
      const container = document.getElementById("narrow-chat-container")!;
      const center = document.getElementById("narrow-chat-center")!;
      const stream = document.getElementById("narrow-chat-stream")!;
      const composer = document.getElementById("narrow-chat-composer")!;
      const rail = document.getElementById("narrow-chat-rail");
      stream.scrollTop = 0;
      stream.scrollTop = 360;
      const scrolledMid = stream.scrollTop;
      stream.scrollTop = stream.scrollHeight;
      const scrolledEnd = stream.scrollTop;
      return {
        containerBottom: container.getBoundingClientRect().bottom,
        composerBottom: composer.getBoundingClientRect().bottom,
        centerTop: center.getBoundingClientRect().top,
        railBottom: rail ? rail.getBoundingClientRect().bottom : null,
        scrollHeight: stream.scrollHeight,
        clientHeight: stream.clientHeight,
        scrolledMid,
        scrolledEnd,
      };
    });

    // Summary expanded
    const expanded = await measure();
    expect(expanded.railBottom).not.toBeNull();
    expect(expanded.railBottom!).toBeLessThanOrEqual(expanded.centerTop + 0.5);
    expect(expanded.composerBottom).toBeLessThanOrEqual(expanded.containerBottom + 0.5);
    expect(expanded.scrollHeight).toBeGreaterThan(expanded.clientHeight);
    expect(expanded.scrolledMid).toBeGreaterThan(0);
    expect(expanded.scrolledEnd).toBeGreaterThan(expanded.scrolledMid);

    // Collapse summary and re-verify
    await page.click("#toggle-chat-summary");
    await page.waitForSelector("#narrow-chat-rail", { state: "detached" });
    const collapsed = await measure();
    expect(collapsed.railBottom).toBeNull();
    expect(collapsed.composerBottom).toBeLessThanOrEqual(collapsed.containerBottom + 0.5);
    expect(collapsed.scrollHeight).toBeGreaterThan(collapsed.clientHeight);
    expect(collapsed.scrolledMid).toBeGreaterThan(0);
    expect(collapsed.scrolledEnd).toBeGreaterThan(collapsed.scrolledMid);

    await page.close();
  }, 30_000);

  it("gives narrow Bot details full height with zero 40% cap and restores scrollable Bot messages when closed", async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 1400 });
    await page.goto(`${origin}/__agent_layout__`);
    await page.waitForSelector("#narrow-bot-rail");

    // Bot details rail open in narrow 680x600 split: occupies 100% of .bot-body, hides .bot-center, and scrolls cleanly
    const expanded = await page.evaluate(() => {
      const body = document.querySelector("#narrow-bot-container .bot-body") as HTMLElement;
      const center = document.getElementById("narrow-bot-center")!;
      const rail = document.getElementById("narrow-bot-rail")!;
      const railBody = document.getElementById("narrow-bot-rail-body")!;
      railBody.scrollTop = 0;
      railBody.scrollTop = 360;
      const scrolledMid = railBody.scrollTop;
      return {
        bodyHeight: body.getBoundingClientRect().height,
        bodyWidth: body.getBoundingClientRect().width,
        railHeight: rail.getBoundingClientRect().height,
        railWidth: rail.getBoundingClientRect().width,
        railMaxHeight: getComputedStyle(rail).maxHeight,
        centerDisplay: getComputedStyle(center).display,
        railScrollHeight: railBody.scrollHeight,
        railClientHeight: railBody.clientHeight,
        scrolledMid,
      };
    });
    expect(expanded.railMaxHeight).toBe("none");
    expect(expanded.railHeight).toBeGreaterThanOrEqual(expanded.bodyHeight - 1);
    expect(expanded.railWidth).toBeGreaterThanOrEqual(expanded.bodyWidth - 1);
    expect(expanded.centerDisplay).toBe("none");
    expect(expanded.railScrollHeight).toBeGreaterThan(expanded.railClientHeight);
    expect(expanded.scrolledMid).toBeGreaterThan(0);

    // Close Bot details rail via its narrow header close button and verify Bot stream scrolls cleanly
    await page.click("#close-bot-rail");
    await page.waitForSelector("#narrow-bot-rail", { state: "detached" });
    const collapsed = await page.evaluate(() => {
      const container = document.getElementById("narrow-bot-container")!;
      const center = document.getElementById("narrow-bot-center")!;
      const stream = document.getElementById("narrow-bot-stream")!;
      const composer = document.getElementById("narrow-bot-composer")!;
      const rail = document.getElementById("narrow-bot-rail");
      stream.scrollTop = 0;
      stream.scrollTop = 360;
      const scrolledMid = stream.scrollTop;
      stream.scrollTop = stream.scrollHeight;
      const scrolledEnd = stream.scrollTop;
      return {
        containerBottom: container.getBoundingClientRect().bottom,
        composerBottom: composer.getBoundingClientRect().bottom,
        centerDisplay: getComputedStyle(center).display,
        centerWidth: center.getBoundingClientRect().width,
        railPresent: rail !== null,
        scrollHeight: stream.scrollHeight,
        clientHeight: stream.clientHeight,
        scrolledMid,
        scrolledEnd,
      };
    });
    expect(collapsed.railPresent).toBe(false);
    expect(collapsed.centerDisplay).toBe("flex");
    expect(collapsed.centerWidth).toBeGreaterThanOrEqual(500);
    expect(collapsed.composerBottom).toBeLessThanOrEqual(collapsed.containerBottom + 0.5);
    expect(collapsed.scrollHeight).toBeGreaterThan(collapsed.clientHeight);
    expect(collapsed.scrolledMid).toBeGreaterThan(0);
    expect(collapsed.scrolledEnd).toBeGreaterThan(collapsed.scrolledMid);

    // Narrow split (<480px) collapses .bot-head actions into compact overflow menu without clipping
    const headMetrics = await page.evaluate(() => {
      const head = document.getElementById("ultra-narrow-bot-head")!;
      const actions = document.getElementById("ultra-narrow-actions")!;
      const overflow = document.getElementById("ultra-narrow-overflow")!;
      const stateEl = document.getElementById("ultra-narrow-state")!;
      return {
        actionsDisplay: getComputedStyle(actions).display,
        stateDisplay: getComputedStyle(stateEl).display,
        overflowDisplay: getComputedStyle(overflow).display,
        headScrollW: head.scrollWidth,
        headClientW: head.clientWidth,
        overflowRight: overflow.getBoundingClientRect().right,
        overflowWidth: overflow.getBoundingClientRect().width,
        headRight: head.getBoundingClientRect().right,
      };
    });
    expect(headMetrics.actionsDisplay).toBe("none");
    expect(headMetrics.stateDisplay).toBe("none");
    expect(headMetrics.overflowDisplay).toBe("flex");
    expect(headMetrics.overflowWidth).toBeGreaterThan(0);
    expect(headMetrics.headScrollW).toBeLessThanOrEqual(headMetrics.headClientW + 1);
    expect(headMetrics.overflowRight).toBeLessThanOrEqual(headMetrics.headRight + 0.5);

    await page.close();
  }, 30_000);

  it("renders thinking as live preview then collapsible Markdown prose, hides actions while streaming, and stacks narrow Bot settings cleanly", async () => {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 1800 });
    await page.goto(`${origin}/__agent_layout__`);
    await page.waitForSelector("#timeline-items");

    // While running: thinking shows live preview with Markdown (no <pre class="chat-code">), streaming answer has no Copy/Fork buttons.
    const live = await page.evaluate(() => {
      const box = document.getElementById("timeline-items")!;
      return {
        shimmerText: box.querySelector(".chat-shimmer")?.textContent ?? "",
        hasPreview: box.querySelector(".chat-thinking-preview") !== null,
        hasPreviewBold: box.querySelector(".chat-thinking-preview strong")?.textContent ?? "",
        hasCodePre: box.querySelector("pre.chat-code") !== null,
        streamingAttr: box.querySelector(".chat-answer-block")?.getAttribute("data-streaming"),
        actionsCount: box.querySelectorAll(".chat-actions").length,
      };
    });
    expect(live.shimmerText).toBe("Thinking…");
    expect(live.hasPreview).toBe(true);
    expect(live.hasPreviewBold).toBe("Step 1");
    expect(live.hasCodePre).toBe(false);
    expect(live.streamingAttr).toBe("true");
    expect(live.actionsCount).toBe(0);

    // Collapsing the live thinking preview must NOT leak into multi-step Work and hide subsequent streaming prose!
    await page.click("#timeline-items .chat-worked-toggle");
    expect(await page.locator("#timeline-items .chat-thinking-preview").count()).toBe(0);
    await page.click("#stream-note");
    const streamingNote = await page.evaluate(() => {
      const box = document.getElementById("timeline-items")!;
      return {
        noteText: box.querySelector(".chat-note")?.textContent?.trim() ?? "",
        nestedThinkingLabel: box.querySelector(".chat-thinking .chat-worked-label")?.textContent ?? "",
      };
    });
    expect(streamingNote.noteText).toBe("Live streaming answer prose...");
    expect(streamingNote.nestedThinkingLabel).toBe("Thought for 2s");

    // When a single thinking step finishes while the turn is still running (before next token/tool arrives),
    // it MUST stay in a single-level "Thought for 2s" layout without jumping into a nested "Working -> Thought" wrapper!
    await page.click("#pause-thinking");
    const paused = await page.evaluate(() => {
      const box = document.getElementById("timeline-items")!;
      return {
        label: box.querySelector(".chat-worked-label")?.textContent ?? "",
        shimmerCount: box.querySelectorAll(".chat-shimmer").length,
        nestedThinkingCount: box.querySelectorAll(".chat-thinking").length,
      };
    });
    expect(paused.label).toBe("Thought for 2s");
    expect(paused.shimmerCount).toBe(0);
    expect(paused.nestedThinkingCount).toBe(0);

    // Long running turns (> LIVE_STEPS = 3) collapse earlier steps behind "2 earlier steps" and expand on click.
    const longCollapsed = await page.evaluate(() => {
      const box = document.getElementById("long-work-items")!;
      return {
        earlierText: box.querySelector(".chat-work-earlier")?.textContent ?? "",
        stepLabels: Array.from(box.querySelectorAll(".chat-step-label")).map(el => el.textContent),
      };
    });
    expect(longCollapsed.earlierText).toBe("2 earlier steps");
    expect(longCollapsed.stepLabels).toEqual(["Step 3", "Step 4", "Step 5"]);

    await page.click("#long-work-items .chat-work-earlier");
    const longExpanded = await page.evaluate(() => {
      const box = document.getElementById("long-work-items")!;
      return {
        hasEarlier: box.querySelector(".chat-work-earlier") !== null,
        stepLabels: Array.from(box.querySelectorAll(".chat-step-label")).map(el => el.textContent),
      };
    });
    expect(longExpanded.hasEarlier).toBe(false);
    expect(longExpanded.stepLabels).toEqual(["Step 1", "Step 2", "Step 3", "Step 4", "Step 5"]);

    // After finishing: thinking folds to "Thought for 2s" and expands on click to readable Markdown prose (not <pre>); answer reveals actions.
    await page.click("#finish-stream");
    const settled = await page.evaluate(() => {
      const box = document.getElementById("timeline-items")!;
      return {
        label: box.querySelector(".chat-worked-label")?.textContent ?? "",
        bodyVisibleBeforeClick: box.querySelector(".chat-thinking-body") !== null,
        actionsCount: box.querySelectorAll(".chat-actions").length,
      };
    });
    expect(settled.label).toBe("Thought for 2s");
    expect(settled.bodyVisibleBeforeClick).toBe(false);
    expect(settled.actionsCount).toBe(1);

    await page.click("#timeline-items .chat-worked-toggle");
    const expanded = await page.evaluate(() => {
      const box = document.getElementById("timeline-items")!;
      return {
        hasBody: box.querySelector(".chat-thinking-body") !== null,
        bodyBold: box.querySelector(".chat-thinking-body strong")?.textContent ?? "",
        hasCodePre: box.querySelector("pre.chat-code") !== null,
      };
    });
    expect(expanded.hasBody).toBe(true);
    expect(expanded.bodyBold).toBe("Step 1");
    expect(expanded.hasCodePre).toBe(false);

    // Narrow 300px Bot settings: Memory off has exactly 1 row inside card; Experience stacks segmented control cleanly below 1-line title.
    const settingsMetrics = await page.evaluate(() => {
      const root = document.getElementById("bot-settings-narrow")!;
      const cards = root.querySelectorAll(".tx-settings-card");
      const memChildren = cards[0].children.length;
      const expTitle = cards[1].querySelector(".tx-settings-name") as HTMLElement;
      const expSeg = cards[1].querySelector(".tx-seg") as HTMLElement;
      return {
        memChildren,
        expTitleBottom: expTitle.getBoundingClientRect().bottom,
        expTitleHeight: expTitle.getBoundingClientRect().height,
        expSegTop: expSeg.getBoundingClientRect().top,
        expSegWidth: expSeg.getBoundingClientRect().width,
      };
    });
    expect(settingsMetrics.memChildren).toBe(1);
    expect(settingsMetrics.expTitleHeight).toBeLessThanOrEqual(28);
    expect(settingsMetrics.expSegTop).toBeGreaterThanOrEqual(settingsMetrics.expTitleBottom - 1);
    expect(settingsMetrics.expSegWidth).toBeGreaterThanOrEqual(240);

    await page.close();
  }, 30_000);
});
