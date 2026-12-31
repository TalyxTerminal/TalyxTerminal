import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";

const fixturePath = "/__desktop_shell_chrome__";
const fixture = `<style>html,body,#root{margin:0;width:100%;height:100%}</style>
<div id="root"></div>
<script type="module">
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { TxRoot } from "@talyx/sdk";
  import { ShellHomeBar, ShellTopBar } from "/src/shell/ShellTopBar.tsx";
  import { PlatformSettingsDialog } from "/src/shell/PlatformControls.tsx";
  import { HomeSurfaceActiveContext } from "/src/shell/workspaceWindows.tsx";
  import { UpdateNoticeView } from "/src/shell/UpdateNotice.tsx";
  import { ExperienceShellStyles } from "/src/shell/ExperienceShellStyles.tsx";
  import "/src/shell/PlatformUi.css";

  window.__copied = [];
  window.__openedExternal = [];
  window.__downloads = 0;
  window.__updatesOpened = 0;
  window.__workspaceClicks = 0;
  window.__secretRecoverCalls = [];
  window.__secretStatus = { healthy: true, problem: null, canReset: false };

  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async text => { window.__copied.push(text); } },
  });

  window.__shellTestRuntime = {
    kernel: {
      definitions: new Map(),
      contributions: () => [],
      statusValues: new Map(),
      modules: new Map(),
      change: { watch: () => () => undefined },
    },
    unreadable: [],
    faults: new Map(),
    bridge: {
      subscribe: async () => ({ id: "s", close: async () => undefined }),
    },
    platform: {
      "network.pac_problem": async () => false,
      "signals.status": async () => ({ configuredPort: 8752, boundPort: 8752, state: "listening", problem: null, hasEnabledWebhooks: false }),
      "secrets.status": async () => window.__secretStatus,
      "secrets.recover": async ({ action }) => {
        window.__secretRecoverCalls.push(action);
        window.__secretStatus = { healthy: true, problem: null };
        return { healthy: true, problem: null, reloadedModules: ["market"] };
      },
      "settings.read": async () => ({ module: "platform", workspaceId: "global", values: {} }),
      "migration.last_report": async () => ({ report: null }),
      "updates.read": async () => ({ current: "0.4.0", latest: null, checkedAt: null, problem: null, download: null, notes: null }),
      "updates.download": async () => { window.__downloads += 1; return {}; },
      "updates.open": async () => { window.__updatesOpened += 1; return {}; },
    },
  };

  let stateListeners = new Set();
  let currentChrome = { maximized: false, fullScreen: false, insetLeftPx: 0 };

  window.__setDesktop = (platform, chrome) => {
    currentChrome = chrome;
    stateListeners = new Set();
    window.talyxDesktop = {
      platform,
      setZoom: async () => undefined,
      openWorkspaceWindow: async () => undefined,
      onWorkspaceRequested: () => () => undefined,
      onExitRequested: () => () => undefined,
      minimizeWindow: async () => undefined,
      capturePanel: async () => ({ path: "", bytes: 0, sha256: "" }),
      toggleMaximizeWindow: async () => undefined,
      closeWindow: async () => undefined,
      isWindowMaximized: async () => currentChrome.maximized,
      getWindowChrome: async () => ({ ...currentChrome }),
      onWindowStateChanged: cb => { stateListeners.add(cb); return () => stateListeners.delete(cb); },
      openFolder: async () => undefined,
      openExternal: async url => { window.__openedExternal.push(url); },
      pickPath: async () => null,
      requestExit: async () => undefined,
      installUpdate: async () => undefined,
      confirmExit: async () => undefined,
      cancelExit: async () => undefined,
    };
    window.dispatchEvent(new Event("talyx-desktop-ready"));
  };

  window.__pushChrome = next => {
    currentChrome = next;
    for (const cb of [...stateListeners]) cb(next);
  };

  function OuterTopBarWorkspaceHost() {
    return React.createElement(React.Fragment, null,
      React.createElement(PlatformSettingsDialog, { activeWorkspaceId: "ws-iframe-1", activeWorkspaceName: "Main" }),
      React.createElement(HomeSurfaceActiveContext.Provider, { value: false },
        React.createElement("div", { hidden: true },
          React.createElement("div", { "data-screen": "home" },
            React.createElement(ShellHomeBar, {
              active: "home",
              attention: [],
              settingsAlert: false,
              onNavigate: () => undefined,
              onFault: () => undefined,
            }),
          ),
        ),
      ),
      React.createElement("div", {
        id: "talyx-layout-manager-candidate",
        "data-screen": "workspace",
        style: { height: "calc(100dvh / var(--tx-ui-scale, 1))", display: "flex", flexDirection: "column" },
      },
        React.createElement(ExperienceShellStyles),
        React.createElement("div", { className: "product", style: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" } },
          React.createElement(ShellTopBar, {
            tabs: [{ id: "ws-iframe-1", name: "Main", running: false, aiWork: 0 }],
            currentId: "ws-iframe-1",
            attention: [],
            settingsAlert: false,
            onHome: () => undefined,
            onCommunity: () => undefined,
            onFault: () => undefined,
            onSelectWorkspace: () => undefined,
            onWorkspaceMenu: () => { window.__workspaceClicks += 1; },
          }),
          React.createElement("div", { style: { flex: 1, minHeight: 0, position: "relative" } },
            React.createElement("iframe", {
              "data-workspace-id": "ws-iframe-1",
              src: "${fixturePath}?child=dock",
              style: { display: "block", width: "100%", height: "100%", border: 0 },
            }),
          ),
        ),
      ),
    );
  }

  const root = createRoot(document.getElementById("root"));
  window.__renderMode = (mode, updateState) => {
    if (mode === "workspace") {
      root.render(React.createElement(TxRoot, null,
        React.createElement(ShellTopBar, {
          tabs: [{ id: "ws1", name: "Main", running: false, aiWork: 0 }],
          currentId: "ws1",
          attention: [],
          settingsAlert: false,
          onHome: () => undefined,
          onCommunity: () => undefined,
          onFault: () => undefined,
          onSelectWorkspace: () => undefined,
          onWorkspaceMenu: () => { window.top.__workspaceClicks += 1; },
        }),
      ));
    } else if (mode === "outer-topbar-workspace") {
      root.render(React.createElement(TxRoot, null,
        React.createElement(OuterTopBarWorkspaceHost),
      ));
    } else if (mode === "home") {
      root.render(React.createElement(TxRoot, null,
        React.createElement(ShellHomeBar, {
          active: "home",
          attention: [],
          settingsAlert: false,
          onNavigate: () => undefined,
          onFault: () => undefined,
        }),
      ));
    } else if (mode === "update") {
      root.render(React.createElement(TxRoot, null,
        React.createElement(UpdateNoticeView, { state: updateState }),
      ));
    }
  };
  if (new URL(location.href).searchParams.get("child") === "dock") {
    document.body.innerHTML = '<div data-talyx-panel="panel-1" style="width:100%;height:100%;background:#111"></div>';
  }
</script>`;

describe("Desktop shell chrome and UpdateNotice installMode branches", () => {
  let server: ViteDevServer;
  let browser: Browser;
  let context: BrowserContext;
  let origin: string;
  const tmpRoot = fileURLToPath(new URL("../../../output/tmp", import.meta.url));
  mkdirSync(tmpRoot, { recursive: true });
  const cacheDir = mkdtempSync(join(tmpRoot, "talyx-vite-desktop-chrome-"));

  beforeAll(async () => {
    server = await createServer({
      root: fileURLToPath(new URL("../../", import.meta.url)),
      configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)),
      logLevel: "silent",
      optimizeDeps: { entries: [] },
      cacheDir,
      plugins: [{
        name: "desktop-shell-chrome-fixture",
        enforce: "pre",
        resolveId(source, importer) {
          if (source === "../kernel/runtime" && (
            importer?.includes("UpdateNotice.tsx")
            || importer?.includes("PlatformControls.tsx")
            || importer?.includes("MigrationSettings.tsx")
            || importer?.includes("DeclaredSettings.tsx")
            || importer?.includes("shellChrome.ts")
          )) {
            return "\0desktop-chrome-runtime";
          }
        },
        load(id) {
          if (id === "\0desktop-chrome-runtime") {
            return "export const platformRuntime = () => window.__shellTestRuntime;";
          }
        },
        configureServer(devServer) {
          devServer.middlewares.use(fixturePath, async (request, response) => {
            response.setHeader("Content-Type", "text/html");
            response.end(await devServer.transformIndexHtml(request.originalUrl ?? fixturePath, fixture));
          });
        },
      }],
      server: { host: "127.0.0.1", port: 18583, strictPort: true },
    });
    await server.listen();
    origin = "http://127.0.0.1:18583";
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  }, 60_000);

  afterAll(async () => {
    await context?.close();
    await browser?.close();
    await server?.close();
    rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }, 60_000);

  it("renders Win32 window controls + top resize strip, and macOS inset with centered Home capsule", async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(`${origin}${fixturePath}`, { waitUntil: "commit" });
    await page.waitForFunction(() => typeof (window as unknown as { __renderMode?: unknown }).__renderMode === "function", null, { timeout: 120_000 });

    // Windows unmaximized workspace top bar
    await page.evaluate(() => {
      const w = window as unknown as { __setDesktop: (p: string, c: unknown) => void; __renderMode: (m: string) => void };
      w.__setDesktop("win32", { maximized: false, fullScreen: false, insetLeftPx: 0 });
      w.__renderMode("workspace");
    });
    await page.locator(".talyx-topbar[data-desktop='win32']").waitFor();
    expect(await page.locator(".talyx-window-controls button").count()).toBe(3);
    expect(await page.locator(".talyx-window-top-resize").count()).toBe(1);

    // Maximized hides top resize strip and switches Maximize -> Restore
    await page.evaluate(() => {
      (window as unknown as { __pushChrome: (c: unknown) => void }).__pushChrome({ maximized: true, fullScreen: false, insetLeftPx: 0 });
    });
    await page.getByRole("button", { name: "Restore" }).waitFor();
    expect(await page.locator(".talyx-window-top-resize").count()).toBe(0);

    // macOS Home bar: hides Win32 controls, clears 78px inset for brand, keeps Home capsule horizontally centered
    await page.evaluate(() => {
      const w = window as unknown as { __setDesktop: (p: string, c: unknown) => void; __renderMode: (m: string) => void };
      w.__setDesktop("darwin", { maximized: false, fullScreen: false, insetLeftPx: 78 });
      w.__renderMode("home");
    });
    await page.locator(".talyx-topbar[data-desktop='darwin'][data-place='home']").waitFor();
    expect(await page.locator(".talyx-window-controls").count()).toBe(0);
    expect(await page.locator(".talyx-window-top-resize").count()).toBe(0);

    const geometry = await page.evaluate(() => {
      const header = document.querySelector(".talyx-topbar")!.getBoundingClientRect();
      const brand = document.querySelector(".talyx-brand")!.getBoundingClientRect();
      const places = document.querySelector(".talyx-places")!.getBoundingClientRect();
      return {
        brandLeft: brand.left,
        headerCenter: header.left + header.width / 2,
        placesCenter: places.left + places.width / 2,
      };
    });
    expect(geometry.brandLeft).toBeGreaterThanOrEqual(77);
    expect(Math.abs(geometry.placesCenter - geometry.headerCenter)).toBeLessThanOrEqual(2);

    // Fullscreen resets inset to 0
    await page.evaluate(() => {
      (window as unknown as { __pushChrome: (c: unknown) => void }).__pushChrome({ maximized: false, fullScreen: true, insetLeftPx: 0 });
    });
    await page.waitForFunction(() => {
      const brand = document.querySelector(".talyx-brand")!.getBoundingClientRect();
      return brand.left < 20;
    });
  }, 180_000);

  it("renders all three UpdateNotice installMode branches (in_app, command, manual)", async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(`${origin}${fixturePath}`, { waitUntil: "commit" });
    await page.waitForFunction(() => typeof (window as unknown as { __renderMode?: unknown }).__renderMode === "function", null, { timeout: 120_000 });

    // 1) command mode (unsigned macOS)
    const cmdText = "bash -c 'curl -fsSL https://github.com/TalyxTerminal/TalyxTerminal/releases/download/v0.5.0/TALYX-macOS-arm64.dmg'";
    await page.evaluate((installCommand: string) => {
      const w = window as unknown as { __setDesktop: (p: string, c: unknown) => void; __renderMode: (m: string, s: unknown) => void };
      w.__setDesktop("darwin", { maximized: false, fullScreen: false, insetLeftPx: 78 });
      w.__renderMode("update", {
        current: "0.4.0",
        latest: {
          version: "0.5.0",
          url: "https://github.com/TalyxTerminal/TalyxTerminal/releases/tag/v0.5.0",
          notes: "## Changes\n- macOS support",
          publishedAt: "2026-12-25T00:00:00Z",
          installer: false,
          size: 320 * 1024 * 1024,
          installMode: "command",
          installCommand,
        },
        checkedAt: 1700000000000,
        problem: null,
        download: null,
        notes: null,
      });
    }, cmdText);

    await page.locator(".talyx-update-mark").click();
    const dialog = page.getByRole("dialog", { name: "TALYX 0.5.0 is out" });
    await dialog.waitFor({ state: "visible" });
    expect(await dialog.locator(".talyx-update-command-code").innerText()).toBe(cmdText);
    await dialog.getByRole("button", { name: "Copy command" }).click();
    await dialog.getByRole("button", { name: "Copied" }).waitFor();
    expect(await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied)).toEqual([cmdText]);
    await dialog.getByRole("button", { name: "Open release page" }).click();
    expect(await page.evaluate(() => (window as unknown as { __openedExternal: string[] }).__openedExternal)).toEqual([
      "https://github.com/TalyxTerminal/TalyxTerminal/releases/tag/v0.5.0",
    ]);

    // 2) manual mode
    await page.evaluate(() => {
      const w = window as unknown as { __renderMode: (m: string, s: unknown) => void };
      w.__renderMode("update", {
        current: "0.4.0",
        latest: {
          version: "0.6.0",
          url: "https://github.com/TalyxTerminal/TalyxTerminal/releases/tag/v0.6.0",
          notes: "Manual release",
          publishedAt: "2026-12-25T00:00:00Z",
          installer: false,
          size: null,
          installMode: "manual",
          installCommand: null,
        },
        checkedAt: 1700000000000,
        problem: null,
        download: null,
        notes: null,
      });
    });
    await page.locator(".talyx-update-mark").click();
    const manualDialog = page.getByRole("dialog", { name: "TALYX 0.6.0 is out" });
    await manualDialog.waitFor({ state: "visible" });
    expect(await manualDialog.locator(".talyx-update-command-code").count()).toBe(0);
    await manualDialog.getByRole("button", { name: "Open download page" }).click();
    expect(await page.evaluate(() => (window as unknown as { __openedExternal: string[] }).__openedExternal)).toContain(
      "https://github.com/TalyxTerminal/TalyxTerminal/releases/tag/v0.6.0",
    );

    // 3) in_app mode (Windows)
    await page.evaluate(() => {
      const w = window as unknown as { __setDesktop: (p: string, c: unknown) => void; __renderMode: (m: string, s: unknown) => void };
      w.__setDesktop("win32", { maximized: false, fullScreen: false, insetLeftPx: 0 });
      w.__renderMode("update", {
        current: "0.4.0",
        latest: {
          version: "0.7.0",
          url: "https://github.com/TalyxTerminal/TalyxTerminal/releases/tag/v0.7.0",
          notes: "Windows release",
          publishedAt: "2026-12-25T00:00:00Z",
          installer: true,
          size: 17 * 1024 * 1024,
          installMode: "in_app",
          installCommand: null,
        },
        checkedAt: 1700000000000,
        problem: null,
        download: null,
        notes: null,
      });
    });
    await page.locator(".talyx-update-mark").click();
    const inAppDialog = page.getByRole("dialog", { name: "TALYX 0.7.0 is out" });
    await inAppDialog.waitFor({ state: "visible" });
    // Dialog and its backdrop must opt out of `-webkit-app-region: drag` so the top bar cannot bleed through.
    const overlayRegions = await page.evaluate(() => {
      const overlay = document.querySelector(".tx-dialog-overlay");
      const dlg = document.querySelector(".tx-dialog");
      return {
        overlay: overlay ? getComputedStyle(overlay).getPropertyValue("-webkit-app-region").trim() : null,
        dialog: dlg ? getComputedStyle(dlg).getPropertyValue("-webkit-app-region").trim() : null,
      };
    });
    expect(overlayRegions).toEqual({ overlay: "no-drag", dialog: "no-drag" });
    await inAppDialog.getByRole("button", { name: "Update (about 17 MB)" }).click();
    expect(await page.evaluate(() => (window as unknown as { __downloads: number }).__downloads)).toBe(1);
  }, 180_000);

  it("lifts the 48px workspace topbar above the iframe with zero drag proxy, singleton SettingsDialog, and secret-store recovery", async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(`${origin}${fixturePath}`, { waitUntil: "commit" });
    await page.waitForFunction(() => typeof (window as unknown as { __renderMode?: unknown }).__renderMode === "function", null, { timeout: 120_000 });

    await page.evaluate(() => {
      const w = window as unknown as {
        __setDesktop: (p: string, c: unknown) => void;
        __renderMode: (m: string) => void;
        __secretStatus: unknown;
      };
      w.__secretStatus = {
        healthy: false,
        problem: { code: "secret_store_failed", message: "The Windows credential store could not be read.", recoverable: true },
        canReset: false,
      };
      w.__setDesktop("win32", { maximized: false, fullScreen: false, insetLeftPx: 0 });
      w.__renderMode("outer-topbar-workspace");
    });

    await page.locator("#talyx-layout-manager-candidate[data-screen='workspace'] .talyx-topbar[data-desktop='win32']").waitFor();

    const layout = await page.evaluate(() => {
      const header = document.querySelector("#talyx-layout-manager-candidate[data-screen='workspace'] .talyx-topbar") as HTMLElement;
      const tab = header.querySelector(".talyx-ws-tab") as HTMLElement;
      const iframe = document.querySelector("iframe[data-workspace-id='ws-iframe-1']") as HTMLIFrameElement;
      const headerCs = getComputedStyle(header);
      const tabCs = getComputedStyle(tab);
      return {
        proxyBars: document.querySelectorAll(".talyx-iframe-drag-bar, .talyx-iframe-drag-cutout").length,
        candidateIdCount: document.querySelectorAll("#talyx-layout-manager-candidate").length,
        headerRect: header.getBoundingClientRect().toJSON(),
        iframeRect: iframe.getBoundingClientRect().toJSON(),
        headerMarginBottom: headerCs.marginBottom,
        headerAppRegion: headerCs.getPropertyValue("-webkit-app-region").trim(),
        tabAppRegion: tabCs.getPropertyValue("-webkit-app-region").trim(),
      };
    });
    expect(layout.proxyBars).toBe(0);
    expect(layout.candidateIdCount).toBe(1);
    expect(layout.headerRect.top).toBe(0);
    expect(layout.headerRect.height).toBe(48);
    expect(layout.headerMarginBottom).toBe("0px");
    expect(layout.headerAppRegion).toBe("drag");
    expect(layout.tabAppRegion).toBe("no-drag");
    expect(layout.iframeRect.top).toBe(48);
    expect(layout.iframeRect.height).toBe(752);

    // Clicking the workspace tab in the outer topbar works directly.
    await page.locator("#talyx-layout-manager-candidate[data-screen='workspace'] .talyx-ws-tab").click();
    expect(await page.evaluate(() => (window as unknown as { __workspaceClicks: number }).__workspaceClicks)).toBe(1);

    // Triggering Settings opens exactly ONE singleton SettingsDialog (even with hidden ShellHomeBar mounted).
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("talyx:settings", { detail: null })));
    await page.getByRole("dialog", { name: "Settings" }).waitFor({ state: "visible" });
    expect(await page.getByRole("dialog", { name: "Settings" }).count()).toBe(1);

    // Secret-store recovery group on Windows (canReset: false) hides "Reset local vault…" while showing "Retry unlock".
    const recovery = page.locator("[data-secret-store-recovery]");
    await recovery.waitFor({ state: "visible" });
    expect(await recovery.innerText()).toContain("The Windows credential store could not be read.");
    expect(await recovery.getByRole("button", { name: "Retry unlock" }).count()).toBe(1);
    expect(await recovery.getByRole("button", { name: "Reset local vault…" }).count()).toBe(0);

    // On macOS (canReset: true), "Reset local vault…" is shown, opens the confirmation dialog, and calls secrets.recover.
    await page.evaluate(() => {
      const next = {
        healthy: false,
        problem: { code: "secret_store_failed", message: "The macOS login keychain is locked.", recoverable: true },
        canReset: true,
      };
      (window as unknown as { __secretStatus: unknown }).__secretStatus = next;
      window.dispatchEvent(new CustomEvent("talyx:secrets-status-changed", { detail: next }));
    });
    await recovery.getByRole("button", { name: "Reset local vault…" }).waitFor({ state: "visible" });
    expect(await recovery.innerText()).toContain("The macOS login keychain is locked.");
    await recovery.getByRole("button", { name: "Reset local vault…" }).click();
    const confirmDialog = page.getByRole("dialog", { name: "Reset local credential store?" });
    await confirmDialog.waitFor({ state: "visible" });
    expect(await confirmDialog.innerText()).toContain("re-enter saved API keys");
    await confirmDialog.getByRole("button", { name: "Reset credential store" }).click();
    await page.waitForFunction(() => document.querySelectorAll("[data-secret-store-recovery]").length === 0);
    expect(await page.evaluate(() => (window as unknown as { __secretRecoverCalls: string[] }).__secretRecoverCalls)).toEqual(["reset"]);
  }, 180_000);
});
