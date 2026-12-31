/* Market frontend regression tests: LiveDataPanel 5-way error isolation, MT5 Browse allowPackages,
   CN/HK sample breadth honesty, and US earningsState / turnoverAvailable rendering. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isUnsupportedPickerError } from "../panel/importUtils";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const webRoot = join(repoRoot, "web");
const boardFs = `/@fs/${repoRoot.replace(/\\/g, "/")}modules/market/frontend/board`;
const tmpBase = process.env.TEMP || join(repoRoot, "output", "tmp");

const fixtureHtml = `<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module">
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { ModuleContextProvider, TxRoot } from "@talyx/sdk";
  import { LiveDataPanel } from "${boardFs}/LiveDataPanel.tsx";
  import { Overview } from "${boardFs}/Overview.tsx";
  import { HkPage } from "${boardFs}/HkPage.tsx";
  import { UsPage } from "${boardFs}/UsPage.tsx";
  import { DataSourceMt5Section } from "${boardFs}/DataSourceMt5Section.tsx";
  import { ExportDialog } from "${boardFs}/../panel/ExportDialog.tsx";
  import { ImportDialog } from "${boardFs}/../panel/ImportDialog.tsx";

  window.__pickPathCalls = [];
  window.__panelOps = [];

  const params = new URLSearchParams(window.location.search);
  const mode = params.get("mode") || "live_panel";
  const scope = params.get("scope") || "sample";
  const earningsState = params.get("earningsState") || "error";
  const turnoverAvailable = params.get("turnoverAvailable") !== "0";
  const desktop = params.get("desktop") === "1";

  function makeCtx() {
    return {
      moduleId: "market",
      workspaceId: "ws-test",
      theme: "light",
      language: "en",
      workspace: { identity: { get: () => ({ workspaceId: "ws-test", name: "Test" }) } },
      actions: {
        call: async () => [],
        invoke: async () => ({}),
      },
      streams: {
        subscribe: async () => ({ close() {} }),
      },
      platform: {
        files: {
          canPickPath: desktop,
          pickPath: async (opts) => {
            if (!desktop) throw Object.assign(new Error("unsupported"), { code: "unsupported" });
            window.__pickPathCalls.push(opts);
            return opts.mode === "folder" ? "/tmp/exported-data" : "/Applications/MetaTrader 5.app";
          },
        },
        openPanel: async () => {},
      },
      routes: {
        fetch: async (_route, init) => {
          const body = JSON.parse(init?.body || "{}");
          window.__panelOps.push(body.op);
          if (mode === "live_panel") {
            if (body.op === "sources") {
              return new Response(JSON.stringify({ code: "source_unavailable", message: "MT5 TCC denied" }), {
                status: 500,
                headers: { "content-type": "application/json" },
              });
            }
            if (body.op === "library") {
              return new Response(JSON.stringify({
                datasets: [{
                  id: "us:ohlcv:1d", dataset: "us", kind: "ohlcv", capability: "ohlcv", timeframe: "1d",
                  importId: null, instruments: 2, rows: 500, bytes: 12000, fillableGaps: 0,
                  first: "2025-01-01", last: "2026-12-30", sources: ["yfinance"], statuses: { current: 2 },
                  held: [["yfinance", 2, 12000]], density: [1],
                }],
                imports: [],
                now: "2026-12-30T12:00:00Z",
              }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (body.op === "jobs") return new Response(JSON.stringify({ jobs: [] }), { status: 200, headers: { "content-type": "application/json" } });
            if (body.op === "recordings") return new Response(JSON.stringify({ recordings: [] }), { status: 200, headers: { "content-type": "application/json" } });
            if (body.op === "auto_update") return new Response(JSON.stringify({ autoUpdate: true }), { status: 200, headers: { "content-type": "application/json" } });
          }
          if (body.op === "board_overview") {
            if (body.market === "a-shares") {
              return new Response(JSON.stringify({
                marketOpen: true,
                errors: scope === "sample" ? { cn_all: "Eastmoney blocked (403)" } : {},
                benchmarks: [],
                breadth: {
                  total: scope === "empty_sample" ? 0 : scope === "sample" ? 70 : 5300,
                  up: scope === "empty_sample" ? 0 : scope === "sample" ? 40 : 3000,
                  flat: scope === "empty_sample" ? 0 : 5,
                  down: scope === "empty_sample" ? 0 : scope === "sample" ? 25 : 2295,
                  buckets: [],
                  edges: [],
                  turnover: scope === "empty_sample" ? null : scope === "sample" ? 1.5e11 : 1.2e12,
                  scope: scope === "empty_sample" ? "sample" : scope,
                  sampleSize: scope === "empty_sample" ? 0 : scope === "sample" ? 70 : 5300,
                  degradedReason: scope === "sample" ? "Eastmoney unavailable; showing core sample (70 stocks)" : null,
                },
                mapGroups: [],
                movers: { gainers: [], losers: [], active: [] },
                sectors: { concepts: [], industries: [] },
                marginSeries: [],
                marginTop: [],
              }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (body.market === "hk") {
              return new Response(JSON.stringify({
                marketOpen: true,
                errors: scope === "sample" ? { hk_snapshot: "Eastmoney blocked (403)" } : {},
                benchmarks: [],
                breadth: {
                  total: scope === "sample" ? 47 : 2600,
                  up: 20, flat: 2, down: 25,
                  buckets: [], edges: [],
                  turnover: scope === "sample" ? 5e10 : 1.8e11,
                  scope,
                  sampleSize: scope === "sample" ? 47 : 2600,
                  degradedReason: scope === "sample" ? "Eastmoney unavailable; showing core sample (47 stocks)" : null,
                },
                mapGroups: [],
                movers: { gainers: [], losers: [], active: [] },
              }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (body.market === "us") {
              return new Response(JSON.stringify({
                marketOpen: true,
                errors: earningsState === "error" ? { nasdaq_earnings: "Nasdaq 403 Akamai" } : {},
                benchmarks: [],
                breadth: { total: 200, up: 100, flat: 5, down: 95, buckets: [], edges: [], turnover: turnoverAvailable ? 2e11 : null, scope: "sample", sampleSize: 200 },
                mapGroups: [],
                movers: { gainers: [], losers: [], active: [] },
                earnings: [],
                earningsState,
                turnoverAvailable,
              }), { status: 200, headers: { "content-type": "application/json" } });
            }
          }
          return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
        },
      },
    };
  }

  function App() {
    const ctx = React.useMemo(makeCtx, []);
    const keysRef = React.useRef(() => false);
    const go = () => {};
    let child = null;
    if (mode === "live_panel") {
      child = React.createElement(LiveDataPanel, {
        view: "library",
        keys: keysRef,
        go,
        onBack: () => {},
      });
    } else if (mode === "cn") {
      child = React.createElement(Overview, { start: {}, keys: keysRef, go });
    } else if (mode === "hk") {
      child = React.createElement(HkPage, { keys: keysRef, go });
    } else if (mode === "us") {
      child = React.createElement(UsPage, { start: {}, keys: keysRef, go });
    } else if (mode === "mt5") {
      child = React.createElement(DataSourceMt5Section, {
        mt5: { running: false, terminals: [], selectedPath: null },
        sourceName: "MetaTrader 5",
        hasAutoLaunchSetting: false,
        autoLaunchOnStartup: false,
        onConfigure: async () => true,
        onLaunch: () => {},
        busy: false,
        launching: false,
      });
    } else if (mode === "export") {
      child = React.createElement(ExportDialog, {
        title: "All series",
        series: [{ id: "s1", instrumentId: "US:AAPL", rows: 100, bytes: 4096 }],
        adjustable: true,
        onClose: () => {},
      });
    } else if (mode === "import") {
      child = React.createElement(ImportDialog, {
        onClose: () => {},
        onImported: () => {},
      });
    }
    return React.createElement(TxRoot, null,
      React.createElement(ModuleContextProvider.Provider, { value: ctx },
        React.createElement("div", { className: "mkb", style: { width: 1200, height: 800 } }, child),
      ),
    );
  }
  createRoot(document.getElementById("root")).render(React.createElement(App));
</script>`;

describe("Market frontend hardening and board honesty", () => {
  let server: ViteDevServer;
  let browser: Browser;
  let context: BrowserContext;
  let cacheDir: string;
  let baseUrl: string;

  beforeAll(async () => {
    mkdirSync(tmpBase, { recursive: true });
    cacheDir = mkdtempSync(join(tmpBase, "vite-mkt-hardening-"));
    server = await createServer({
      root: webRoot,
      configFile: join(webRoot, "vite.config.ts"),
      logLevel: "silent",
      optimizeDeps: { entries: [] },
      cacheDir,
      plugins: [{
        name: "market-hardening-fixture",
        configureServer(dev) {
          dev.middlewares.use("/__mkt_hardening__", async (req, res) => {
            res.setHeader("Content-Type", "text/html");
            res.end(await dev.transformIndexHtml(req.originalUrl!, fixtureHtml));
          });
        },
      }],
      server: { host: "127.0.0.1", port: 0, fs: { allow: [repoRoot] } },
    });
    await server.listen();
    const addr = server.httpServer?.address();
    if (!addr || typeof addr === "string") throw new Error("Vite server failed to bind");
    baseUrl = `http://127.0.0.1:${addr.port}`;
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  }, 60_000);

  afterAll(async () => {
    await context?.close();
    await browser?.close();
    await server?.close();
    if (cacheDir) {
      try {
        rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Windows Vite/esbuild may briefly retain a handle inside the temp cache directory.
      }
    }
  }, 30_000);

  it("isolates a failing sources endpoint from healthy library data in LiveDataPanel", async () => {
    const page = await context.newPage();
    try {
      await page.goto(`${baseUrl}/__mkt_hardening__?mode=live_panel`);
      await page.waitForFunction(() => (window as unknown as { __panelOps: string[] }).__panelOps.includes("library"));
      await page.waitForTimeout(200);
      const bodyText = await page.locator("body").innerText();
      expect(bodyText).not.toContain("MT5 TCC denied");
      expect(bodyText).toContain("Daily bars");
      expect(bodyText).toContain("yfinance");
    } finally {
      await page.close();
    }
  }, 30_000);

  it("gates MT5 and ExportDialog Browse buttons on true desktop picker availability", async () => {
    const page = await context.newPage();
    try {
      // Pure browser mode: ctx.platform.files.pickPath exists, but canPickPath is false -> Browse hidden
      await page.goto(`${baseUrl}/__mkt_hardening__?mode=mt5&desktop=0`);
      await page.locator('input[aria-label="Terminal path"]').waitFor({ state: "visible" });
      expect(await page.getByRole("button", { name: /Browse/i }).count()).toBe(0);

      // Desktop mode: MT5 Browse is shown and passes allowPackages: true
      await page.goto(`${baseUrl}/__mkt_hardening__?mode=mt5&desktop=1`);
      const browseBtn = page.getByRole("button", { name: /Browse/i });
      await browseBtn.waitFor({ state: "visible" });
      await browseBtn.click();
      const calls = await page.evaluate(() => (window as unknown as { __pickPathCalls: Array<Record<string, unknown>> }).__pickPathCalls);
      expect(calls.length).toBe(1);
      expect(calls[0]?.allowPackages).toBe(true);
      expect(calls[0]?.mode).toBe("file");

      // ExportDialog: hidden in browser mode, shown in desktop mode with mode="folder"
      await page.goto(`${baseUrl}/__mkt_hardening__?mode=export&desktop=0`);
      await page.getByRole("dialog").waitFor({ state: "visible" });
      expect(await page.getByRole("button", { name: /Browse/i }).count()).toBe(0);

      await page.goto(`${baseUrl}/__mkt_hardening__?mode=export&desktop=1`);
      await page.getByRole("dialog").waitFor({ state: "visible" });
      const exportBrowse = page.getByRole("button", { name: /Browse/i });
      await exportBrowse.waitFor({ state: "visible" });
      await exportBrowse.click();
      const expCalls = await page.evaluate(() => (window as unknown as { __pickPathCalls: Array<Record<string, unknown>> }).__pickPathCalls);
      expect(expCalls.length).toBe(1);
      expect(expCalls[0]?.mode).toBe("folder");
      await page.waitForFunction(() => {
        const inp = document.querySelector<HTMLInputElement>(".market-import-folder input");
        return inp?.value === "/tmp/exported-data";
      });
      // ImportDialog: Browse buttons gated on ctx.platform.files.canPickPath
      await page.goto(`${baseUrl}/__mkt_hardening__?mode=import&desktop=0`);
      await page.getByRole("dialog").waitFor({ state: "visible" });
      expect(await page.getByRole("button", { name: /Browse/i }).count()).toBe(0);

      await page.goto(`${baseUrl}/__mkt_hardening__?mode=import&desktop=1`);
      await page.getByRole("dialog").waitFor({ state: "visible" });
      expect(await page.getByRole("button", { name: /Browse/i }).count()).toBe(2);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("renders a single restrained Sample badge without footer duplication or extra error bars when CN or HK breadth is in sample scope", async () => {
    const page = await context.newPage();
    try {
      await page.goto(`${baseUrl}/__mkt_hardening__?mode=cn&scope=sample`);
      await page.waitForTimeout(250);
      const cnSample = await page.locator("body").innerText();
      expect(cnSample).toContain("Sample 70");
      expect(cnSample.match(/Sample 70/g)?.length).toBe(1);
      expect(cnSample).toContain("Sample turnover");
      expect(cnSample).not.toContain("Core sample");
      expect(cnSample).not.toContain("Turnover (A-shares)");
      expect(await page.locator(".mkb-breadth .mkb-err-bar").count()).toBe(0);

      await page.goto(`${baseUrl}/__mkt_hardening__?mode=cn&scope=full`);
      await page.waitForTimeout(250);
      const cnFull = await page.locator("body").innerText();
      expect(cnFull).toContain("Turnover (A-shares)");
      expect(cnFull).not.toContain("Sample ");

      await page.goto(`${baseUrl}/__mkt_hardening__?mode=cn&scope=empty_sample`);
      await page.waitForTimeout(250);
      const cnEmptySample = await page.locator("body").innerText();
      expect(cnEmptySample).not.toContain("Sample 0");

      await page.goto(`${baseUrl}/__mkt_hardening__?mode=hk&scope=sample`);
      await page.waitForTimeout(250);
      const hkSample = await page.locator("body").innerText();
      expect(hkSample).toContain("Sample 47");
      expect(hkSample.match(/Sample 47/g)?.length).toBe(1);
      expect(hkSample).toContain("Sample turnover");
      expect(hkSample).not.toContain("Core sample");
      expect(hkSample).not.toContain("Turnover (HKEX)");
      expect(await page.locator(".mkb-breadth .mkb-err-bar").count()).toBe(0);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("shows explicit earnings error with Retry and keeps unavailable turnover notice non-clickable on UsPage", async () => {
    const page = await context.newPage();
    try {
      await page.goto(`${baseUrl}/__mkt_hardening__?mode=us&earningsState=error&turnoverAvailable=0`);
      await page.waitForTimeout(250);
      const txt = await page.locator("body").innerText();
      expect(txt).toContain("Nasdaq 403 Akamai");
      expect(txt).not.toContain("No upcoming earnings cached");

      // Switch Movers to "Most active" -> notice renders cleanly and clicking it MUST NOT open Detail drawer
      await page.getByRole("button", { name: "Most active" }).click();
      const notice = page.getByText("Turnover unavailable for fallback quotes");
      await notice.waitFor({ state: "visible" });
      await notice.click();
      await page.waitForTimeout(150);
      expect(await page.locator("aside.mkb-focus").count()).toBe(0);

      await page.goto(`${baseUrl}/__mkt_hardening__?mode=us&earningsState=loading&turnoverAvailable=1`);
      await page.waitForTimeout(250);
      const txtLoad = await page.locator("body").innerText();
      expect(txtLoad).toContain("Loading earnings calendar");
    } finally {
      await page.close();
    }
  }, 30_000);

  it("classifies only true unsupported picker errors and ignores Desktop path errors", () => {
    expect(isUnsupportedPickerError({ code: "unsupported", message: "anything" })).toBe(true);
    expect(isUnsupportedPickerError(new Error("Choosing files or folders requires the TALYX desktop app."))).toBe(true);
    expect(isUnsupportedPickerError(new Error("Permission denied reading /Users/me/Desktop/bars.csv"))).toBe(false);
  });
});
