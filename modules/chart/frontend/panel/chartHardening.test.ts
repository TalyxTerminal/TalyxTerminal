/* Chart hardening regression tests: real DOM rendering for ChartStart (Q-3) and ChartPanel edit-action target (R1-B2 / M-P1-1),
   Q-11 partial-load viewport anchor & restoreWindow fixLeftEdge, Q-15 async goto_range, M-P1-18 Option+Key & trackpad,
   and WindowFill partial backfill gating. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModuleContext } from "@talyx/sdk";
import { resolveDrawingShortcutKey } from "./ChartPanel";
import { executeChartNavigation } from "./panelCommands";
import { applyTrackpadAxisLock, ChartNavigationController } from "../engine/chartViewNavigation";
import { computeWheelRange, wheelZoomFactor } from "../engine/chartViewScale";
import { backfillChartHistory, fetchOlderHistory, type HistoryHost } from "../chart/bindingHistory";
import { createPendingFeedBatch, flushFeedBatch, type FeedFlushHost } from "../chart/bindingStream";
import { ChartFeed } from "../feed";
import { store, type ChartEntry } from "../store";
import type { ChartBinding } from "../chart/binding";
import type { Instrument } from "@talyx/vocab";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const webRoot = join(repoRoot, "web");
const chartFs = `/@fs/${repoRoot.replace(/\\/g, "/")}modules/chart/frontend`;
const tmpBase = process.env.TEMP || join(repoRoot, "output", "tmp");

const SAMPLE_INSTRUMENT = {
  instrumentId: "vi2_aapl",
  identityVersion: 2,
  venueId: "US",
  venueName: "US Equities",
  symbol: "AAPL",
  displaySymbol: "AAPL",
  marketType: "spot",
  assetClass: "equity",
  contractOrientation: "none",
  calendarId: "XNYS",
  adjustmentEligible: true,
} as unknown as Instrument;

afterEach(() => {
  store.setState({ charts: {}, layouts: {}, ui: {}, overlays: {} });
});

function fakeNavTarget(): HTMLElement {
  const target = new EventTarget() as unknown as HTMLElement & {
    addEventListener: EventTarget["addEventListener"];
    removeEventListener: EventTarget["removeEventListener"];
    dispatchEvent: EventTarget["dispatchEvent"];
    clientWidth: number;
    clientHeight: number;
    getBoundingClientRect: () => { left: number; top: number; right: number; bottom: number; width: number; height: number };
  };
  target.clientWidth = 600;
  target.clientHeight = 400;
  target.getBoundingClientRect = () => ({ left: 0, top: 0, right: 600, bottom: 400, width: 600, height: 400 });
  return target;
}

const domFixtureHtml = `<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module">
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { ModuleContextProvider, TxRoot, TxToastProvider, TxTooltipProvider } from "@talyx/sdk";
  import { ChartStart } from "${chartFs}/panel/ChartStart.tsx";
  import { attachChartPanelEditAction, ChartPanel } from "${chartFs}/panel/ChartPanel.tsx";
  import { ChartFeed } from "${chartFs}/feed.ts";
  import { DEFAULT_FAVORITES, newPanelUi, store, withLayoutDefaults } from "${chartFs}/store.ts";

  const params = new URLSearchParams(window.location.search);
  const mode = params.get("mode") || "welcome";

  const sampleInstrument = {
    instrumentId: "vi2_aapl",
    identityVersion: 2,
    venueId: "US",
    venueName: "US Equities",
    symbol: "AAPL",
    displaySymbol: "AAPL",
    marketType: "spot",
    assetClass: "equity",
    contractOrientation: "none",
    calendarId: "XNYS",
    adjustmentEligible: true,
  };

  window.__picked = [];
  window.__editLog = [];

  const ctx = {
    moduleId: "chart",
    workspaceId: "ws-hardening",
    theme: "dark",
    language: "en",
    overlayRoot: document.body,
    panelRef: { panelId: "p-attr", module: "chart", panelType: "main" },
    panel: { stateChanged: () => {} },
    workspace: { identity: { get: () => ({ workspaceId: "ws-hardening", name: "Test" }) }, onSaved: () => () => {} },
    active: { get: () => true, watch: () => () => {} },
    view: { report: () => {}, onFlush: () => () => {} },
    settings: {
      read: async () => ({ values: {} }),
      get: async () => ({}),
      watch: () => () => {},
      onChange: () => () => {},
    },
    views: { mount: () => ({ update() {}, dispose() {} }) },
    actions: {
      call: async () => ({ items: [], results: [], venues: [], columns: [], rows: [], total: 0, meta: [], nextCursor: null, values: {} }),
      invoke: async () => ({ items: [], results: [], venues: [], columns: [], rows: [], total: 0, meta: [], nextCursor: null, values: {} }),
    },
    streams: { subscribe: async () => ({ close() {} }) },
    platform: {
      settings: { open: () => {}, read: async () => ({ values: {} }) },
      panels: { openTarget: async () => true, close: async () => {} },
    },
    routes: {
      fetch: async () => new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } }),
      websocket: () => ({ close() {}, send() {}, addEventListener() {}, removeEventListener() {} }),
    },
  };

  const root = createRoot(document.getElementById("root"));

  if (mode === "welcome" || mode === "error" || mode === "error-to-welcome") {
    store.setState({
      watchlists: {
        "wl-1": {
          id: "wl-1",
          name: "Core",
          sections: [{ id: "sec-1", name: "", members: [{ instrument: sampleInstrument }] }],
        },
      },
    });
    function StartHarness() {
      const [currentMode, setCurrentMode] = React.useState(mode === "error-to-welcome" ? "error" : mode);
      return React.createElement(
        ModuleContextProvider.Provider,
        { value: ctx },
        React.createElement(
          TxRoot,
          { overlay: document.body },
          React.createElement(
            TxTooltipProvider,
            null,
            React.createElement(
              TxToastProvider,
              null,
              React.createElement(ChartStart, {
                ctx,
                panelId: "p-attr",
                mode: currentMode,
                problem: currentMode === "error" ? "Network unreachable" : "",
                onRetry: mode === "error-to-welcome"
                  ? async () => {
                      await new Promise(resolve => setTimeout(resolve, 20));
                      setCurrentMode("welcome");
                    }
                  : undefined,
                onPick: async (inst) => {
                  window.__picked.push(inst);
                  await new Promise(resolve => setTimeout(resolve, 120));
                },
              }),
            ),
          ),
        ),
      );
    }
    root.render(React.createElement(StartHarness));
  } else if (mode === "edit-isolation") {
    const container = document.getElementById("root");
    container.innerHTML = \`
      <div id="panel-a" class="chart-panel" data-talyx-edit-target="">
        <div id="canvas-a"></div>
        <input id="input-a" type="text" />
        <div class="monaco-editor"><textarea id="monaco-a"></textarea></div>
      </div>
      <div id="panel-b" class="chart-panel" data-talyx-edit-target="">
        <div id="canvas-b"></div>
      </div>
    \`;
    const panelA = document.getElementById("panel-a");
    const panelB = document.getElementById("panel-b");
    attachChartPanelEditAction(panelA, (redo) => window.__editLog.push({ panel: "A", redo }));
    attachChartPanelEditAction(panelB, (redo) => window.__editLog.push({ panel: "B", redo }));
    window.__domReady = true;
  } else if (mode === "chart-panel-attr") {
    const doc = {
      id: "c-attr",
      instrument: sampleInstrument,
      series: {
        identityVersion: 1, seriesId: "s-attr", instrumentId: "vi2_aapl", capability: "ohlcv",
        timeframe: "1d", priceBasis: "last", sessionScope: "regular", adjustment: "split",
        adjustmentAnchor: null, importId: null,
      },
      chartType: "candles",
      panes: [{ id: "price", height: 3, collapsed: false }],
      indicators: [],
      comparisons: [],
      drawings: {},
      display: {},
      layers: [],
    };
    const layout = withLayoutDefaults({
      arrangement: "1",
      charts: ["c-attr"],
      active: "c-attr",
      sync: { symbol: false, interval: false, crosshair: true, time: false, dateRange: false, drawings: false, replay: false, timeZone: false },
      favorites: DEFAULT_FAVORITES,
    });
    store.setState({
      layouts: { "p-attr": layout },
      ui: { "p-attr": newPanelUi(layout) },
      charts: {
        "c-attr": {
          chart: { chartId: "c-attr", revision: 1, drawingGroup: "g", canUndo: true, canRedo: true, document: doc },
          feed: new ChartFeed(),
          status: null, indicatorErrors: {}, replay: null, error: null,
          hover: null, pricePointer: null, selectedDrawing: null, focus: null, exchangeZone: "UTC",
          atStart: false, autoScale: true, footprintDegraded: null, heatmapState: null, domBook: null,
        },
      },
    });
    root.render(
      React.createElement(
        ModuleContextProvider.Provider,
        { value: ctx },
        React.createElement(
          TxRoot,
          { overlay: document.body },
          React.createElement(
            TxTooltipProvider,
            null,
            React.createElement(TxToastProvider, null, React.createElement(ChartPanel, { ctx, panelId: "p-attr" })),
          ),
        ),
      ),
    );
  }
</script>`;

describe("ChartStart & ChartPanel real DOM behavior (Q-3, R1-B2, R2-I6, M-P1-1)", () => {
  let server: ViteDevServer;
  let browser: Browser;
  let context: BrowserContext;
  let origin: string;
  let cacheDir: string;

  beforeAll(async () => {
    mkdirSync(tmpBase, { recursive: true });
    cacheDir = mkdtempSync(join(tmpBase, "chart-hardening-vite-"));
    server = await createServer({
      root: webRoot,
      cacheDir,
      configFile: join(webRoot, "vite.config.ts"),
      logLevel: "silent",
      optimizeDeps: { entries: [] },
      server: { port: 0, host: "127.0.0.1", fs: { allow: [repoRoot] } },
      plugins: [
        {
          name: "chart-hardening-dom-fixture",
          configureServer(srv) {
            srv.middlewares.use("/__chart_hardening__", async (req, res) => {
              res.statusCode = 200;
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.end(await srv.transformIndexHtml(req.originalUrl!, domFixtureHtml));
            });
          },
        },
      ],
    });
    await server.listen();
    const addr = server.httpServer?.address();
    if (!addr || typeof addr === "string") throw new Error("Vite server failed to bind");
    origin = `http://127.0.0.1:${addr.port}`;
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  }, 60_000);

  afterAll(async () => {
    await context?.close();
    await browser?.close();
    await server?.close();
    if (cacheDir) rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("renders full-chrome empty canvas in ChartStart welcome mode, opens Symbol search on typing, and opens symbols picked from the right Watchlist rail", async () => {
    const page = await context.newPage();
    try {
      await page.goto(`${origin}/__chart_hardening__?mode=welcome`);
      await page.waitForSelector(".chart-empty-prompt");
      // Complete Chart chrome is present: topbar, left drawing rail, right rail, bottom bar, empty central canvas.
      expect(await page.locator(".chart-topbar").count()).toBe(1);
      expect(await page.locator(".chart-drawbar").count()).toBe(1);
      expect(await page.locator(".chart-rail").count()).toBe(1);
      expect(await page.locator(".chart-bottombar").count()).toBe(1);
      expect(await page.locator(".chart-start-chip").count()).toBe(0);
      expect(await page.locator('[role="alert"]').count()).toBe(0);

      const text = (await page.textContent(".chart-empty-prompt")) ?? "";
      expect(text).toContain("No symbol selected");
      expect(text).toContain("Watchlist");
      expect(text).toContain("Select symbol");
      expect(text).not.toContain("Chart couldn't open");

      // Typing any letter/digit immediately opens the Symbol search dialog, then Esc closes it.
      await page.click(".chart-empty-canvas");
      await page.keyboard.press("a");
      await page.waitForSelector('[role="dialog"]');
      expect((await page.textContent('[role="dialog"]')) ?? "").toContain("Symbol search");
      await page.keyboard.press("Escape");
      await page.waitForSelector('[role="dialog"]', { state: "detached" });

      // Opening the right Watchlist rail and clicking a symbol rapidly twice invokes onPick only once while opening.
      await page.getByRole("button", { name: "Watchlist" }).click();
      const watchItem = page.locator(".chart-watch-row:not(.chart-watch-columns)").first();
      await watchItem.waitFor({ state: "visible" });
      await watchItem.dblclick();
      const picked = await page.evaluate(() => (window as unknown as { __picked: Instrument[] }).__picked);
      expect(picked).toHaveLength(1);
      expect(picked[0].instrumentId).toBe("vi2_aapl");
    } finally {
      await page.close();
    }
  }, 60_000);

  it("renders ChartStart error recovery mode inside full Chart chrome with role='alert'", async () => {
    const page = await context.newPage();
    try {
      await page.goto(`${origin}/__chart_hardening__?mode=error`);
      await page.waitForSelector('[role="alert"]');
      expect(await page.locator(".chart-topbar").count()).toBe(1);
      expect(await page.locator(".chart-drawbar").count()).toBe(1);
      expect(await page.locator(".chart-rail").count()).toBe(1);
      expect(await page.locator(".chart-bottombar").count()).toBe(1);
      const alertText = (await page.textContent('[role="alert"]')) ?? "";
      expect(alertText).toContain("Network unreachable");
      const titleText = (await page.textContent(".chart-start-title")) ?? "";
      expect(titleText).toContain("Chart couldn't open");
    } finally {
      await page.close();
    }
  }, 30_000);

  it("clears stale red error alert when Retry transitions ChartStart from error to welcome", async () => {
    const page = await context.newPage();
    try {
      await page.goto(`${origin}/__chart_hardening__?mode=error-to-welcome`);
      await page.waitForSelector('[role="alert"]');
      expect((await page.textContent('[role="alert"]')) ?? "").toContain("Network unreachable");

      await page.getByRole("button", { name: "Retry" }).click();
      await page.waitForSelector(".chart-empty-prompt");
      expect(await page.locator('[role="alert"]').count()).toBe(0);
      expect(await page.locator(".chart-start-error").count()).toBe(0);
      const text = (await page.textContent(".chart-empty-prompt")) ?? "";
      expect(text).toContain("No symbol selected");
      expect(text).not.toContain("Network unreachable");
    } finally {
      await page.close();
    }
  }, 30_000);

  it("isolates real DOM talyx:edit-action bubbling per panel, yields to real input/monaco descendants, and marks ChartPanel root with data-talyx-edit-target", async () => {
    const page = await context.newPage();
    try {
      await page.goto(`${origin}/__chart_hardening__?mode=edit-isolation`);
      await page.waitForFunction(() => Boolean((window as unknown as { __domReady?: boolean }).__domReady));

      const outcomes = await page.evaluate(() => {
        const dispatch = (selector: string, action: "undo" | "redo", prePrevent = false) => {
          const el = document.querySelector(selector)!;
          const ev = new CustomEvent("talyx:edit-action", { bubbles: true, cancelable: true, detail: { action } });
          if (prePrevent) ev.preventDefault();
          el.dispatchEvent(ev);
          return ev.defaultPrevented;
        };
        const canvasAPrevented = dispatch("#canvas-a", "undo");
        const canvasBPrevented = dispatch("#canvas-b", "redo");
        const preHandledPrevented = dispatch("#canvas-a", "undo", true);
        const inputPrevented = dispatch("#input-a", "undo");
        const monacoPrevented = dispatch("#monaco-a", "undo");
        return {
          canvasAPrevented,
          canvasBPrevented,
          preHandledPrevented,
          inputPrevented,
          monacoPrevented,
          log: (window as unknown as { __editLog: Array<{ panel: string; redo: boolean }> }).__editLog,
        };
      });

      expect(outcomes.canvasAPrevented).toBe(true);
      expect(outcomes.canvasBPrevented).toBe(true);
      expect(outcomes.inputPrevented).toBe(false);
      expect(outcomes.monacoPrevented).toBe(false);
      expect(outcomes.log).toEqual([
        { panel: "A", redo: false },
        { panel: "B", redo: true },
      ]);

      // Verify real mounted ChartPanel root container carries data-talyx-edit-target="" (R1-B2).
      const pageErrors: string[] = [];
      page.on("pageerror", err => pageErrors.push(err.message));
      await page.goto(`${origin}/__chart_hardening__?mode=chart-panel-attr`);
      try {
        await page.waitForSelector(".chart-panel", { state: "attached", timeout: 10_000 });
      } catch (err) {
        throw new Error(`ChartPanel did not mount (pageErrors=${JSON.stringify(pageErrors)}): ${String(err)}`);
      }
      expect(pageErrors).toEqual([]);
      const hasAttr = await page.evaluate(() => {
        const el = document.querySelector(".chart-panel");
        return el !== null && el.hasAttribute("data-talyx-edit-target");
      });
      expect(hasAttr).toBe(true);
    } finally {
      await page.close();
    }
  }, 30_000);
});

describe("Q-11 partial-load viewport anchor & restoreWindow fixLeftEdge", () => {
  it("resets viewport on first partial=true bars for a new docSeriesId instead of reusing old viewport", () => {
    const chartId = "chart-q11-test";
    const feed = new ChartFeed();
    feed.takeBars({
      type: "bars",
      op: "replace",
      replay: false,
      partial: true,
      hasMoreBefore: true,
      priceFormat: { precision: 2, minMove: 0.01 },
      time: [1000, 2000, 3000],
      closeTime: [2000, 3000, 4000],
      open: [10, 11, 12],
      high: [11, 12, 13],
      low: [9, 10, 11],
      close: [10.5, 11.5, 12.5],
      volume: [1, 2, 3],
    });
    store.setState({
      charts: {
        [chartId]: {
          chart: null, feed, status: null, indicatorErrors: {}, replay: null, error: null,
          hover: null, pricePointer: null, selectedDrawing: null, focus: null, exchangeZone: "UTC",
          atStart: false, autoScale: false, footprintDegraded: null, heatmapState: null, domBook: null,
        } as ChartEntry,
      },
    });

    const setBarsCalls: unknown[] = [];
    const setScaleCalls: unknown[] = [];
    const host: FeedFlushHost = {
      chartId,
      view: {
        setFormat: vi.fn(),
        setBars: (...args: unknown[]) => { setBarsCalls.push(args); },
        setScale: (arg: unknown) => { setScaleCalls.push(arg); },
        hasUserInteracted: () => false,
      } as unknown as FeedFlushHost["view"],
      document: {
        id: chartId,
        instrument: SAMPLE_INSTRUMENT,
        series: { seriesId: "series-new", timeframe: "5m", instrumentId: "vi2_aapl" },
        chartType: "candles",
        projection: { source: "close", reversalBoxes: 3, lineCount: 3 },
        panes: [],
        indicators: [],
        drawings: {},
        comparisons: [],
        display: {},
        layers: [],
      } as unknown as FeedFlushHost["document"],
      futureFor: "series-new",
      barsSeries: "series-old",
      barsTimeframe: "1d",
      barsInstrument: "vi2_old",
      barsBrick: false,
      partialSeriesId: "",
      backfilling: false,
      keepCenterAt: null,
      clearKeepCenter: vi.fn(),
      series: {
        rebuildAllIndicators: vi.fn(),
        resetAllComparisons: vi.fn(),
        getIndicator: () => undefined,
        getComparison: () => undefined,
      } as unknown as FeedFlushHost["series"],
      documentChanged: vi.fn(),
      scaleStale: () => false,
      build: vi.fn(),
      format: () => ({ precision: 2, minMove: 0.01 }),
      syncIndicators: vi.fn(),
      syncComparisons: vi.fn(),
      syncResearch: vi.fn(),
      syncEventMarks: vi.fn(),
      showFocus: vi.fn(),
      resendView: vi.fn(),
      onBarsReplaced: vi.fn(),
    };

    const batch = createPendingFeedBatch();
    batch.replace = true;
    flushFeedBatch(host, batch, null);

    expect(host.partialSeriesId).toBe("series-new");
    expect(setBarsCalls).toHaveLength(1);
    expect((setBarsCalls[0] as unknown[])[2]).toEqual({ resetView: true, interactive: false });
    expect(setScaleCalls).toContainEqual({ auto: true });

    // Second partial replace for the same series keeps user's viewport instead of resetting again.
    setBarsCalls.length = 0;
    const batch2 = createPendingFeedBatch();
    batch2.replace = true;
    flushFeedBatch(host, batch2, null);
    expect((setBarsCalls[0] as unknown[])[2]).toBeUndefined();
  });

  it("restoreWindow applies fixLeftEdge: from >= 0 so negative logical from does not squish bars left", () => {
    const applyOptions = vi.fn();
    const setVisibleLogicalRange = vi.fn();
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    try {
      const nav = new ChartNavigationController({
        element: fakeNavTarget(),
        chart: {
          timeScale: () => ({
            applyOptions,
            setVisibleLogicalRange,
            getVisibleLogicalRange: () => ({ from: -50, to: 10 }),
            subscribeVisibleLogicalRangeChange: () => {},
            unsubscribeVisibleLogicalRangeChange: () => {},
            options: () => ({ barSpacing: 6 }),
            width: () => 600,
          }),
          subscribeCrosshairMove: () => {},
          unsubscribeCrosshairMove: () => {},
        } as never,
        getMain: () => ({} as never),
        getBars: () => ({ time: [1000, 2000, 3000], closeTime: [], open: [], high: [], low: [], close: [], volume: [] }),
        getTimeMap: () => ({ toLogical: () => 0, toTime: () => 1000 } as never),
        getType: () => "candles",
        getBox: () => null,
        getApplied: () => 3,
        getPricePaneHeight: () => 400,
        setAutoScale: () => {},
      });

      nav.restoreWindow({ following: true, right: 0, width: 80, from: null });
      expect(applyOptions).toHaveBeenCalledWith({ fixLeftEdge: false });
      expect(setVisibleLogicalRange).toHaveBeenCalledWith({ from: -78, to: 2 });

      applyOptions.mockClear();
      nav.restoreWindow({ following: false, right: 0, width: 10, from: 2000 }, 5);
      expect(applyOptions).toHaveBeenCalledWith({ fixLeftEdge: true });
      nav.dispose();
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });
});

describe("Market WindowFill partial backfill gating", () => {
  it("gates backfill while feed.partial === true during WindowFill and allows backfill once settled", () => {
    const chartId = "chart-windowfill-partial";
    const feed = new ChartFeed();
    feed.takeBars({
      type: "bars",
      op: "replace",
      replay: false,
      partial: true,
      hasMoreBefore: true,
      priceFormat: { precision: 2, minMove: 0.01 },
      time: [1000, 2000, 3000],
      closeTime: [2000, 3000, 4000],
      open: [10, 11, 12],
      high: [11, 12, 13],
      low: [9, 10, 11],
      close: [10.5, 11.5, 12.5],
      volume: [1, 2, 3],
    });
    const doc = {
      id: chartId,
      instrument: SAMPLE_INSTRUMENT,
      series: { seriesId: "s-partial", timeframe: "5m", instrumentId: "vi2_aapl" },
    } as never;
    store.setState({
      charts: {
        [chartId]: {
          chart: { chartId, revision: 1, drawingGroup: "g", canUndo: false, canRedo: false, document: doc },
          feed, status: null, indicatorErrors: {}, replay: null, error: null,
          hover: null, pricePointer: null, selectedDrawing: null, focus: null, exchangeZone: "UTC",
          atStart: false, autoScale: true, footprintDegraded: null, heatmapState: null, domBook: null,
        } as ChartEntry,
      },
    });

    const postFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ loaded: 100, reachedStart: false, limitReached: false }),
    }));
    const ctx = { routes: { fetch: postFetch } } as unknown as ModuleContext;
    const fetchOlderSpy = vi.fn(() => true);
    const host: HistoryHost = {
      ctx,
      chartId,
      document: doc,
      barsSeries: "s-partial",
      view: null,
      disposed: false,
      backfilling: false,
      showFocus: vi.fn(),
      fetchOlder: fetchOlderSpy,
    };

    // While Market's native WindowFill is still streaming (partial === true), backfill waits for it to finish.
    expect(backfillChartHistory(host, false)).toBe(false);
    expect(backfillChartHistory(host, true)).toBe(false);
    expect(fetchOlderHistory(host, { to: 500 })).toBe(false);
    expect(fetchOlderSpy).not.toHaveBeenCalled();
    expect(postFetch).not.toHaveBeenCalled();

    // Once WindowFill completes (partial === false), backfill proceeds normally.
    feed.takeBars({
      type: "bars",
      op: "replace",
      replay: false,
      partial: false,
      hasMoreBefore: true,
      priceFormat: { precision: 2, minMove: 0.01 },
      time: [1000, 2000, 3000],
      closeTime: [2000, 3000, 4000],
      open: [10, 11, 12],
      high: [11, 12, 13],
      low: [9, 10, 11],
      close: [10.5, 11.5, 12.5],
      volume: [1, 2, 3],
    });
    expect(backfillChartHistory(host, true)).toBe(true);
    expect(fetchOlderSpy).toHaveBeenCalledTimes(1);
    expect(fetchOlderHistory(host, { to: 500 })).toBe(true);
    expect(postFetch).toHaveBeenCalledTimes(1);
  });
});

describe("Q-15 async goto_range navigation & clampedReason", () => {
  it("awaits binding.navigateTo before reading visible range and forwards clampedReason", async () => {
    const chartId = "chart-q15-test";
    const feed = new ChartFeed();
    feed.takeBars({
      type: "bars",
      op: "replace",
      replay: false,
      hasMoreBefore: true,
      priceFormat: { precision: 2, minMove: 0.01 },
      time: [10_000, 11_000, 12_000],
      closeTime: [11_000, 12_000, 13_000],
      open: [1, 2, 3],
      high: [2, 3, 4],
      low: [1, 2, 3],
      close: [1.5, 2.5, 3.5],
      volume: [1, 1, 1],
    });
    store.setState({
      charts: {
        [chartId]: {
          chart: null, feed, status: null, indicatorErrors: {}, replay: null, error: null,
          hover: null, pricePointer: null, selectedDrawing: null, focus: null, exchangeZone: "UTC",
          atStart: false, autoScale: true, footprintDegraded: null, heatmapState: null, domBook: null,
        } as ChartEntry,
      },
    });

    const binding = {
      view: {
        visibleRange: () => ({ from: 0, to: feed.bars.time.length - 1 }),
      },
      navigateTo: vi.fn(async () => {
        feed.takeBars({
          type: "bars",
          op: "replace",
          replay: false,
          hasMoreBefore: false,
          hasMoreAfter: true,
          priceFormat: { precision: 2, minMove: 0.01 },
          time: [1_000, 2_000, 3_000, 4_000],
          closeTime: [2_000, 3_000, 4_000, 5_000],
          open: [1, 2, 3, 4],
          high: [2, 3, 4, 5],
          low: [1, 2, 3, 4],
          close: [1.5, 2.5, 3.5, 4.5],
          volume: [1, 1, 1, 1],
        });
        return { backfilling: false, clampedReason: "Requested range exceeds the 50,000-bar window limit." };
      }),
    } as unknown as ChartBinding;

    const result = await executeChartNavigation(chartId, binding, () => {}, {
      op: "goto_range",
      from: 1_000,
      to: 99_000,
    });
    expect(binding.navigateTo).toHaveBeenCalledWith({ op: "goto_range", from: 1_000, to: 99_000 });
    expect(result.backfilling).toBe(false);
    expect(result.from).toBe(1_000);
    expect(result.to).toBe(4_000);
    expect(result.clampedReason).toBe("Requested range exceeds the 50,000-bar window limit.");
  });
});

describe("M-P1-18 Option+Key event.code, pinch zoom gain & trackpad axis lock", () => {
  it("resolves macOS Option+T dead-key/diacritic chords via physical event.code", () => {
    expect(resolveDrawingShortcutKey({ altKey: true, shiftKey: false, key: "†", code: "KeyT" })).toBe("alt+t");
    expect(resolveDrawingShortcutKey({ altKey: true, shiftKey: true, key: "‰", code: "KeyR" })).toBe("alt+shift+r");
    expect(resolveDrawingShortcutKey({ altKey: true, shiftKey: false, key: "h", code: "" })).toBe("alt+h");
  });

  it("uses higher pinch zoom gain on ctrlKey pixel wheel events and always zooms on ctrlKey", () => {
    const regular = wheelZoomFactor(-10, 0, 1, false);
    const pinch = wheelZoomFactor(-10, 0, 1, true);
    expect(pinch).toBeGreaterThan(regular);

    const next = computeWheelRange({
      range: { from: 0, to: 99 },
      spacing: 8,
      width: 800,
      appliedBars: 200,
      deltaX: 30,
      deltaY: -10,
      deltaMode: 0,
      ctrlKey: true,
    });
    expect(next.spacing).toBeGreaterThan(8);
  });

  it("locks trackpad gesture axis for 150ms to prevent diagonal drift flipping pan to zoom", () => {
    const first = applyTrackpadAxisLock(null, 12, 2, 0, false, 1000);
    expect(first.deltaX).toBe(12);
    expect(first.deltaY).toBe(0);
    expect(first.nextLock?.axis).toBe("x");

    const drift = applyTrackpadAxisLock(first.nextLock, 6, 8, 0, false, 1040);
    expect(drift.deltaX).toBe(6);
    expect(drift.deltaY).toBe(0);
    expect(drift.nextLock?.axis).toBe("x");

    const pinch = applyTrackpadAxisLock(drift.nextLock, 2, -6, 0, true, 1050);
    expect(pinch.deltaY).toBe(-6);
    expect(pinch.nextLock).toBeNull();
  });
});
