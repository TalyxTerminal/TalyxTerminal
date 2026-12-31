import { createElement, Fragment } from "react";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { flattenSelectOptions, parseSelectChildren } from "./select";
import { isNestedOverlayOpen, shouldYieldEscapeToOverlayOrInput } from "./overlayGuard";

describe("parseSelectChildren & flattenSelectOptions", () => {
  it("parses options, implicit values, empty values, numeric values, fragments, arrays, and optgroups", () => {
    const tree = createElement(
      Fragment,
      null,
      createElement("option", { value: "" }, "Automatic"),
      false && createElement("option", { value: "skipped" }, "Skipped"),
      null,
      createElement("option", null, "Plain label"),
      createElement("option", { value: "attr", label: "Label attribute" }),
      createElement("option", { value: '"quoted"' }, "Quoted value"),
      [
        createElement("option", { key: "num", value: 60, title: "Sixty minutes" }, "1 ", "hour"),
        createElement("option", { key: "hid", value: "placeholder", hidden: true }, "Pick one"),
      ],
      createElement(
        "optgroup",
        { label: "Primary" },
        createElement("option", { value: "a" }, "Alpha"),
        createElement("option", { value: "b", disabled: true }, "Beta"),
      ),
      createElement(
        "optgroup",
        { label: "Locked", disabled: true },
        createElement(
          Fragment,
          null,
          createElement("option", { value: "c" }, "Gamma"),
        ),
      ),
    );

    const entries = parseSelectChildren(tree);
    expect(entries).toEqual([
      { kind: "option", value: "", label: "Automatic", disabled: false, hidden: false },
      { kind: "option", value: "Plain label", label: "Plain label", disabled: false, hidden: false },
      { kind: "option", value: "attr", label: "Label attribute", disabled: false, hidden: false },
      { kind: "option", value: '"quoted"', label: "Quoted value", disabled: false, hidden: false },
      { kind: "option", value: "60", label: "1 hour", disabled: false, hidden: false, title: "Sixty minutes" },
      { kind: "option", value: "placeholder", label: "Pick one", disabled: false, hidden: true },
      {
        kind: "group",
        label: "Primary",
        disabled: false,
        options: [
          { kind: "option", value: "a", label: "Alpha", disabled: false, hidden: false },
          { kind: "option", value: "b", label: "Beta", disabled: true, hidden: false },
        ],
      },
      {
        kind: "group",
        label: "Locked",
        disabled: true,
        options: [
          { kind: "option", value: "c", label: "Gamma", disabled: true, hidden: false },
        ],
      },
    ]);

    expect(flattenSelectOptions(entries).map(opt => [opt.value, opt.disabled])).toEqual([
      ["", false],
      ["Plain label", false],
      ["attr", false],
      ['"quoted"', false],
      ["60", false],
      ["placeholder", false],
      ["a", false],
      ["b", true],
      ["c", true],
    ]);
  });

  it("handles empty or undefined children cleanly", () => {
    expect(parseSelectChildren(undefined)).toEqual([]);
    expect(parseSelectChildren(null)).toEqual([]);
    expect(flattenSelectOptions(parseSelectChildren([]))).toEqual([]);
  });
});

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const webRoot = join(repoRoot, "web");
const fixturePath = "/__tx_select_fixture__";

const fixtureHtml = `<style>
  html, body, #root { margin: 0; padding: 16px; background: #0B0B0D; }
  .narrow-select.tx-select { width: auto; min-width: 196px; max-width: 228px; }
  .clip-card { width: 240px; height: 44px; overflow: hidden; padding: 6px; border: 1px solid #333; }
</style>
<div id="root"></div>
<script type="module">
  import React, { useState } from "react";
  import { createRoot } from "react-dom/client";
  import { TxButton, TxDialog, TxPopover, TxRoot, TxSelect } from "@talyx/sdk";

  window.__changes = [];
  window.__readonlyChanges = 0;

  function App() {
    const [grouped, setGrouped] = useState("a");
    const [notify, setNotify] = useState("background");
    const [clipped, setClipped] = useState("one");
    const [longPick, setLongPick] = useState("item-15");
    const [dialogOpen, setDialogOpen] = useState(false);
    const [dialogPick, setDialogPick] = useState("item-1");
    const [popOpen, setPopOpen] = useState(false);
    const [popPick, setPopPick] = useState("auto");
    const [quotedPick, setQuotedPick] = useState('"alpha"');
    const [labeledPick, setLabeledPick] = useState("first");
    const longItems = Array.from({ length: 30 }, (_, i) => ({ value: "item-" + (i + 1), label: "Zone option " + (i + 1) }));

    return React.createElement(
      TxRoot,
      null,
      React.createElement(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: "16px", maxWidth: "360px" } },
        React.createElement(
          TxSelect,
          {
            "aria-label": "Grouped choice",
            name: "grouped",
            value: grouped,
            onChange: event => {
              window.__changes.push({ value: event.target.value, name: event.target.name });
              setGrouped(event.target.value);
            },
          },
          React.createElement("option", { value: "" }, "Default"),
          React.createElement(
            "optgroup",
            { label: "Section One" },
            React.createElement("option", { value: "a" }, "Alpha"),
            React.createElement("option", { value: "b", disabled: true }, "Beta (disabled)"),
            React.createElement("option", { value: "c" }, "Gamma"),
          ),
          React.createElement(
            "optgroup",
            { label: "Section Two" },
            React.createElement("option", { value: "d" }, "Delta"),
          ),
        ),
        React.createElement(
          TxSelect,
          {
            "aria-label": "When finished",
            className: "narrow-select",
            value: notify,
            onChange: event => setNotify(event.target.value),
          },
          React.createElement("option", { value: "never" }, "Never"),
          React.createElement("option", { value: "background" }, "Only when TALYX is in the background"),
          React.createElement("option", { value: "always" }, "Always"),
        ),
        React.createElement(
          TxSelect,
          {
            "aria-label": "Uncontrolled choice",
            defaultValue: "second",
          },
          React.createElement("option", { value: "first" }, "First item"),
          React.createElement("option", { value: "second" }, "Second item"),
          React.createElement("option", { value: "third" }, "Third item"),
        ),
        React.createElement(
          "div",
          { className: "clip-card" },
          React.createElement(
            TxSelect,
            {
              "aria-label": "Clipped choice",
              value: clipped,
              onChange: event => setClipped(event.target.value),
            },
            React.createElement("option", { value: "one" }, "Item one"),
            React.createElement("option", { value: "two" }, "Item two"),
            React.createElement("option", { value: "three" }, "Item three"),
          ),
        ),
        React.createElement(
          TxSelect,
          {
            "aria-label": "Long choice",
            value: longPick,
            onChange: event => setLongPick(event.target.value),
          },
          longItems.map(item => React.createElement("option", { key: item.value, value: item.value }, item.label)),
        ),
        React.createElement(
          TxSelect,
          {
            "aria-label": "Readonly choice",
            readOnly: true,
            value: "locked",
            onChange: () => { window.__readonlyChanges += 1; },
          },
          React.createElement("option", { value: "locked" }, "Locked value"),
          React.createElement("option", { value: "other" }, "Other value"),
        ),
        React.createElement(
          TxSelect,
          {
            "aria-label": "Disabled choice",
            disabled: true,
            value: "off",
          },
          React.createElement("option", { value: "off" }, "Disabled value"),
          React.createElement("option", { value: "on" }, "Enabled value"),
        ),
        React.createElement(
          TxSelect,
          {
            "aria-label": "Quoted choice",
            value: quotedPick,
            onChange: event => setQuotedPick(event.target.value),
          },
          React.createElement("option", { value: '"alpha"' }, "Alpha JSON"),
          React.createElement("option", { value: '"beta"' }, "Beta JSON"),
        ),
        React.createElement(
          "div",
          null,
          React.createElement("label", { htmlFor: "labeled-select-id" }, "Labeled choice"),
          React.createElement(
            TxSelect,
            {
              id: "labeled-select-id",
              value: labeledPick,
              onChange: event => setLabeledPick(event.target.value),
            },
            React.createElement("option", { value: "first" }, "Label first"),
            React.createElement("option", { value: "second" }, "Label second"),
          ),
        ),
        React.createElement(
          TxButton,
          { onClick: () => setDialogOpen(true) },
          "Open dialog",
        ),
        React.createElement(
          TxDialog,
          {
            open: dialogOpen,
            onOpenChange: setDialogOpen,
            title: "Select inside dialog",
          },
          React.createElement(
            "div",
            { id: "dialog-inner", style: { padding: "8px 0" } },
            React.createElement(
              TxSelect,
              {
                "aria-label": "Dialog choice",
                value: dialogPick,
                onChange: event => setDialogPick(event.target.value),
              },
              longItems.map(item => React.createElement("option", { key: item.value, value: item.value }, item.label)),
            ),
          ),
        ),
        React.createElement(
          TxPopover,
          {
            open: popOpen,
            onOpenChange: setPopOpen,
            label: "Select inside popover",
            trigger: React.createElement(TxButton, null, "Open popover"),
          },
          React.createElement(
            "div",
            { id: "popover-inner" },
            React.createElement(
              TxSelect,
              {
                "aria-label": "Popover choice",
                value: popPick,
                onChange: event => setPopPick(event.target.value),
              },
              React.createElement("option", { value: "auto" }, "Auto"),
              React.createElement("option", { value: "trades" }, "Real trades only"),
            ),
          ),
        ),
        React.createElement(
          "div",
          { style: { position: "fixed", bottom: 8, left: 20, width: 180 } },
          React.createElement(
            TxSelect,
            {
              "aria-label": "Bottom edge choice",
              value: popPick,
              onChange: event => setPopPick(event.target.value),
            },
            React.createElement("option", { value: "auto" }, "Allowed"),
            React.createElement("option", { value: "trades" }, "Long only"),
          ),
        ),
      ),
    );
  }

  createRoot(document.getElementById("root")).render(React.createElement(App));

  // Shadow DOM mount with sibling overlay root (mirrors module panel host).
  const shadowHost = document.createElement("div");
  shadowHost.id = "shadow-host";
  document.body.appendChild(shadowHost);
  const shadow = shadowHost.attachShadow({ mode: "open" });
  const container = document.createElement("div");
  container.setAttribute("data-talyx-container", "");
  const overlays = document.createElement("div");
  overlays.setAttribute("data-talyx-overlays", "");
  shadow.append(container, overlays);

  function ShadowApp() {
    const [val, setVal] = useState("first");
    return React.createElement(
      TxRoot,
      null,
      React.createElement(
        TxSelect,
        {
          "aria-label": "Shadow choice",
          value: val,
          onChange: event => setVal(event.target.value),
        },
        React.createElement("option", { value: "first" }, "Shadow first"),
        React.createElement("option", { value: "second" }, "Shadow second"),
      ),
    );
  }
  createRoot(container).render(React.createElement(ShadowApp));
</script>`;

describe("TxSelect real Chromium DOM behavior", () => {
  let server: ViteDevServer;
  let browser: Browser;
  let context: BrowserContext;
  let origin: string;
  let cacheDir: string;

  beforeAll(async () => {
    const tmpRoot = join(repoRoot, "output", "tmp");
    mkdirSync(tmpRoot, { recursive: true });
    cacheDir = mkdtempSync(join(tmpRoot, "talyx-vite-select-"));
    server = await createServer({
      root: webRoot,
      configFile: join(webRoot, "vite.config.ts"),
      logLevel: "silent",
      optimizeDeps: { entries: [] },
      cacheDir,
      plugins: [{
        name: "tx-select-fixture",
        configureServer(dev) {
          dev.middlewares.use(fixturePath, async (req, res) => {
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(await dev.transformIndexHtml(req.originalUrl ?? fixturePath, fixtureHtml));
          });
        },
      }],
      server: { host: "127.0.0.1", port: 0, fs: { allow: [repoRoot] } },
    });
    await server.listen();
    const addr = server.httpServer?.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    origin = `http://127.0.0.1:${addr.port}`;
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({ viewport: { width: 900, height: 600 } });
  }, 60_000);

  afterAll(async () => {
    await context?.close();
    await browser?.close();
    await server?.close();
    if (cacheDir) {
      try {
        rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // Windows Vite/esbuild may briefly retain a handle inside the temp cache directory.
      }
    }
  }, 60_000);

  it("renders a custom combobox trigger without native <select>, supports optgroups, disabled items, onChange, keyboard, and single-line ellipsis", async () => {
    const page = await context.newPage();
    await page.goto(`${origin}${fixturePath}`);
    const grouped = page.getByRole("combobox", { name: "Grouped choice" });
    await grouped.waitFor({ timeout: 15_000 });

    // Zero native <select> elements anywhere in the rendered page
    expect(await page.locator("select").count()).toBe(0);
    expect(await grouped.getAttribute("aria-haspopup")).toBe("listbox");
    expect(await grouped.getAttribute("aria-expanded")).toBe("false");
    expect(await grouped.locator("svg").count()).toBe(1);

    // Open dropdown -> shows optgroup labels, checked active item, disabled item
    await grouped.click();
    const groupedTrigger = page.locator('button[role="combobox"][aria-label="Grouped choice"]');
    expect(await groupedTrigger.getAttribute("aria-expanded")).toBe("true");
    const menu = page.locator(".tx-select-menu.tx-glass");
    await menu.waitFor({ state: "visible" });
    // aria-label sets the listbox accessible name cleanly
    expect(await menu.getAttribute("aria-label")).toBe("Grouped choice");
    expect(await menu.getAttribute("aria-labelledby")).toBeNull();
    expect(await menu.getAttribute("role")).toBe("listbox");
    expect(await menu.locator(".tx-menu-label").allTextContents()).toEqual(["Section One", "Section Two"]);
    expect(await menu.locator('[role="option"][data-value="a"]').getAttribute("data-state")).toBe("checked");
    expect(await menu.locator('[role="option"][data-value="b"]').getAttribute("data-disabled")).toBe("");

    // Clicking disabled option does not close or fire onChange
    await menu.locator('[role="option"][data-value="b"]').click({ force: true });
    expect(await groupedTrigger.getAttribute("data-value")).toBe("a");
    expect(await page.evaluate(() => (window as unknown as { __changes: unknown[] }).__changes)).toEqual([]);

    // Empty-string "" option value works cleanly with Radix Select and updates hidden form input
    await menu.locator('[role="option"][data-value=""]').click();
    await menu.waitFor({ state: "hidden" });
    expect(await grouped.getAttribute("data-value")).toBe("");
    expect(await grouped.textContent()).toBe("Default");
    expect(await page.locator('input[type="hidden"][name="grouped"]').getAttribute("value")).toBe("");
    expect(await page.evaluate(() => (window as unknown as { __changes: unknown[] }).__changes)).toEqual([
      { value: "", name: "grouped" },
    ]);

    // Clicking enabled option delivers { target: { value, name } }, updates trigger and hidden form input
    await grouped.click();
    await menu.waitFor({ state: "visible" });
    await menu.locator('[role="option"][data-value="d"]').click();
    await menu.waitFor({ state: "hidden" });
    expect(await grouped.getAttribute("data-value")).toBe("d");
    expect(await grouped.textContent()).toBe("Delta");
    expect(await page.locator('input[type="hidden"][name="grouped"]').getAttribute("value")).toBe("d");
    expect(await page.evaluate(() => (window as unknown as { __changes: unknown[] }).__changes)).toEqual([
      { value: "", name: "grouped" },
      { value: "d", name: "grouped" },
    ]);

    // Keyboard navigation: ArrowDown opens with "d" highlighted, ArrowUp highlights "c", Enter selects "c",
    // IME Escape is ignored, and normal Escape closes cleanly.
    await grouped.focus();
    await page.keyboard.press("ArrowDown");
    await menu.waitFor({ state: "visible" });
    await menu.locator('[role="option"][data-value="d"][data-highlighted]').waitFor();
    await page.keyboard.press("ArrowUp");
    await menu.locator('[role="option"][data-value="c"][data-highlighted]').waitFor();
    await page.keyboard.press("Enter");
    await menu.waitFor({ state: "hidden" });
    expect(await grouped.getAttribute("data-value")).toBe("c");
    expect(await page.evaluate(() => (window as unknown as { __changes: unknown[] }).__changes)).toEqual([
      { value: "", name: "grouped" },
      { value: "d", name: "grouped" },
      { value: "c", name: "grouped" },
    ]);
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Grouped choice");
    await page.keyboard.press("ArrowDown");
    await menu.waitFor({ state: "visible" });
    await menu.locator('[role="option"][data-value="c"][data-highlighted]').waitFor();
    // ArrowUp from "c" skips disabled "b" and lands on "a"
    await page.keyboard.press("ArrowUp");
    await menu.locator('[role="option"][data-value="a"][data-highlighted]').waitFor();
    // Typeahead: typing "g" highlights "Gamma"
    await page.keyboard.press("g");
    await menu.locator('[role="option"][data-value="c"][data-highlighted]').waitFor();
    // IME composing Escape must NOT close the open select popup
    await page.evaluate(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(await menu.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });

    // Clicking trigger while open closes cleanly without re-opening
    const triggerBox = await grouped.boundingBox();
    expect(triggerBox).not.toBeNull();
    await grouped.click();
    await menu.waitFor({ state: "visible" });
    await page.mouse.click(triggerBox!.x + triggerBox!.width / 2, triggerBox!.y + triggerBox!.height / 2);
    await menu.waitFor({ state: "hidden" });

    // Uncontrolled defaultValue: opening via keyboard (never mouse-clicked yet, so Radix pointerTypeRef is still "touch")
    // and then clicking the trigger closes cleanly without re-opening, and selecting another item updates value.
    const uncontrolled = page.getByRole("combobox", { name: "Uncontrolled choice" });
    expect(await uncontrolled.textContent()).toBe("Second item");
    const uncontrolledBox = await uncontrolled.boundingBox();
    expect(uncontrolledBox).not.toBeNull();
    await uncontrolled.focus();
    await page.keyboard.press("ArrowDown");
    await menu.waitFor({ state: "visible" });
    await menu.locator('[role="option"][data-highlighted]').waitFor();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0))));
    await page.mouse.click(uncontrolledBox!.x + uncontrolledBox!.width / 2, uncontrolledBox!.y + uncontrolledBox!.height / 2);
    await menu.waitFor({ state: "hidden" });
    await uncontrolled.click();
    await page.locator('.tx-select-menu [role="option"][data-value="third"]').click();
    expect(await uncontrolled.textContent()).toBe("Third item");
    expect(await uncontrolled.getAttribute("data-value")).toBe("third");

    // Long label in constrained combobox truncates cleanly to single line with title tooltip and visible chevron
    const narrow = page.getByRole("combobox", { name: "When finished" });
    expect(await narrow.getAttribute("title")).toBe("Only when TALYX is in the background");
    const metrics = await narrow.evaluate(el => {
      const label = el.querySelector<HTMLElement>(".tx-select-label")!;
      const icon = el.querySelector<SVGElement>(".tx-select-chevron")!;
      const btnRect = el.getBoundingClientRect();
      const labelRect = label.getBoundingClientRect();
      const iconRect = icon.getBoundingClientRect();
      const labelCs = getComputedStyle(label);
      return {
        btnHeight: btnRect.height,
        btnWidth: btnRect.width,
        labelHeight: labelRect.height,
        labelOverflowing: label.scrollWidth > label.clientWidth,
        whiteSpace: labelCs.whiteSpace,
        textOverflow: labelCs.textOverflow,
        overflow: labelCs.overflow,
        iconInsideRight: iconRect.right <= btnRect.right + 0.5,
      };
    });
    expect(metrics.whiteSpace).toBe("nowrap");
    expect(metrics.textOverflow).toBe("ellipsis");
    expect(metrics.overflow).toBe("hidden");
    expect(metrics.btnHeight).toBeLessThanOrEqual(32);
    expect(metrics.labelHeight).toBeLessThanOrEqual(24);
    expect(metrics.btnWidth).toBeLessThanOrEqual(229);
    expect(metrics.iconInsideRight).toBe(true);

    // Dropdown opened from inside overflow:hidden card portals out and is never clipped
    const clipped = page.getByRole("combobox", { name: "Clipped choice" });
    await clipped.click();
    const clippedMenu = page.locator(".tx-select-menu.tx-glass");
    await clippedMenu.waitFor({ state: "visible" });
    const clipCheck = await page.evaluate(() => {
      const card = document.querySelector(".clip-card")!.getBoundingClientRect();
      const popup = document.querySelector(".tx-select-menu")!.getBoundingClientRect();
      return { popupBottom: popup.bottom, cardBottom: card.bottom, popupHeight: popup.height };
    });
    expect(clipCheck.popupHeight).toBeGreaterThan(60);
    expect(clipCheck.popupBottom).toBeGreaterThan(clipCheck.cardBottom);
    await page.keyboard.press("Escape");
    await clippedMenu.waitFor({ state: "hidden" });

    // Long list is bounded in height, vertically scrollable, and keyboard navigation scrolls focused item into view
    const longCombo = page.getByRole("combobox", { name: "Long choice" });
    await longCombo.focus();
    await page.keyboard.press("ArrowDown");
    const longMenu = page.locator(".tx-select-menu.tx-glass");
    await longMenu.waitFor({ state: "visible" });
    await longMenu.locator('[role="option"][data-value="item-15"][data-highlighted]').waitFor();
    const longViewport = longMenu.locator(".tx-select-viewport");
    const scrollMetrics = await longViewport.evaluate(el => ({
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      overflowY: getComputedStyle(el).overflowY,
    }));
    expect(scrollMetrics.overflowY).toBe("auto");
    expect(scrollMetrics.clientHeight).toBeLessThanOrEqual(320);
    expect(scrollMetrics.scrollHeight).toBeGreaterThan(scrollMetrics.clientHeight);
    await page.keyboard.press("End");
    await longMenu.locator('[role="option"][data-value="item-30"][data-highlighted]').waitFor();
    const endScroll = await longViewport.evaluate(el => {
      const active = document.activeElement as HTMLElement | null;
      const menuRect = el.getBoundingClientRect();
      const rowRect = active?.getBoundingClientRect();
      return {
        value: active?.getAttribute("data-value"),
        scrollTop: el.scrollTop,
        visible: Boolean(rowRect && rowRect.top >= menuRect.top - 1 && rowRect.bottom <= menuRect.bottom + 1),
      };
    });
    expect(endScroll.value).toBe("item-30");
    expect(endScroll.scrollTop).toBeGreaterThan(0);
    expect(endScroll.visible).toBe(true);
    await page.keyboard.press("Home");
    await longMenu.locator('[role="option"][data-value="item-1"][data-highlighted]').waitFor();
    const homeScroll = await longViewport.evaluate(el => {
      const active = document.activeElement as HTMLElement | null;
      const menuRect = el.getBoundingClientRect();
      const rowRect = active?.getBoundingClientRect();
      return {
        value: active?.getAttribute("data-value"),
        scrollTop: el.scrollTop,
        visible: Boolean(rowRect && rowRect.top >= menuRect.top - 1 && rowRect.bottom <= menuRect.bottom + 1),
      };
    });
    expect(homeScroll.value).toBe("item-1");
    expect(homeScroll.scrollTop).toBeLessThan(endScroll.scrollTop);
    expect(homeScroll.visible).toBe(true);
    await page.keyboard.press("Escape");
    await longMenu.waitFor({ state: "hidden" });

    // Clicking an associated <label htmlFor={id}> focuses and opens the combobox cleanly before AND after mouse clicks,
    // and clicking the label while open closes without immediately re-opening.
    const labeledCombo = page.locator("#labeled-select-id");
    const labelEl = page.locator('label[for="labeled-select-id"]');
    const labelBox = await labelEl.boundingBox();
    expect(labelBox).not.toBeNull();
    await labelEl.click();
    const labeledMenu = page.locator(".tx-select-menu.tx-glass");
    await labeledMenu.waitFor({ state: "visible" });
    expect(await labeledCombo.getAttribute("aria-expanded")).toBe("true");
    expect(await labeledMenu.getAttribute("aria-labelledby")).toBe("labeled-select-id");
    await page.mouse.click(labelBox!.x + labelBox!.width / 2, labelBox!.y + labelBox!.height / 2);
    await labeledMenu.waitFor({ state: "hidden" });
    await labelEl.click();
    await labeledMenu.waitFor({ state: "visible" });
    await labeledMenu.locator('[role="option"][data-value="second"]').click();
    await labeledMenu.waitFor({ state: "hidden" });
    expect(await labeledCombo.getAttribute("data-value")).toBe("second");
    // Direct pointer click on the same trigger still opens cleanly
    await labeledCombo.click();
    await labeledMenu.waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await labeledMenu.waitFor({ state: "hidden" });
    // Label click STILL opens after a direct mouse click on the trigger
    await page.locator('label[for="labeled-select-id"]').click();
    await labeledMenu.waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await labeledMenu.waitFor({ state: "hidden" });

    // Shadow DOM: menu portals into sibling [data-talyx-overlays] inside shadow root and keyboard selects cleanly
    const shadowCombo = page.locator("#shadow-host").getByRole("combobox", { name: "Shadow choice" });
    await shadowCombo.focus();
    await page.keyboard.press("ArrowDown");
    await page.waitForFunction(() => {
      const sr = document.getElementById("shadow-host")?.shadowRoot;
      const first = sr?.querySelector('[data-talyx-overlays] .tx-select-menu [role="option"][data-value="first"]');
      return Boolean(first && sr?.activeElement === first);
    });
    await page.keyboard.press("ArrowDown");
    await page.waitForFunction(() => {
      const sr = document.getElementById("shadow-host")?.shadowRoot;
      const second = sr?.querySelector('[data-talyx-overlays] .tx-select-menu [role="option"][data-value="second"]');
      return Boolean(second && sr?.activeElement === second);
    });
    await page.keyboard.press("Enter");
    expect(await shadowCombo.getAttribute("data-value")).toBe("second");

    // Disabled & readOnly selects cannot open or mutate via pointer, arrow keys, or typeahead, and readOnly exposes aria-readonly
    const readonlyCombo = page.getByRole("combobox", { name: "Readonly choice" });
    expect(await readonlyCombo.getAttribute("aria-readonly")).toBe("true");
    await readonlyCombo.click();
    expect(await page.locator(".tx-select-menu").count()).toBe(0);
    await readonlyCombo.focus();
    await page.keyboard.press("ArrowDown");
    expect(await page.locator(".tx-select-menu").count()).toBe(0);
    await page.keyboard.press("o");
    expect(await readonlyCombo.getAttribute("data-value")).toBe("locked");
    expect(await readonlyCombo.textContent()).toBe("Locked value");
    expect(await page.evaluate(() => (window as unknown as { __readonlyChanges: number }).__readonlyChanges)).toBe(0);

    const disabledCombo = page.getByRole("combobox", { name: "Disabled choice" });
    expect(await disabledCombo.isDisabled()).toBe(true);
    await disabledCombo.click({ force: true });
    expect(await page.locator(".tx-select-menu").count()).toBe(0);

    // JSON-quoted option values (used by CodeSetting / CodeParamsSection) select cleanly
    const quotedCombo = page.getByRole("combobox", { name: "Quoted choice" });
    expect(await quotedCombo.textContent()).toBe("Alpha JSON");
    await quotedCombo.click();
    await page.locator('.tx-select-menu [role="option"]').nth(1).click();
    expect(await quotedCombo.getAttribute("data-value")).toBe('"beta"');
    expect(await quotedCombo.textContent()).toBe("Beta JSON");

    // TxSelect inside modal TxDialog: mouse & keyboard select, wheel scroll, Escape & outside click keep dialog open
    await page.getByRole("button", { name: "Open dialog" }).click();
    const dialog = page.getByRole("dialog", { name: "Select inside dialog" });
    await dialog.waitFor({ state: "visible" });
    const dialogCombo = dialog.getByRole("combobox", { name: "Dialog choice" });
    await dialogCombo.click();
    const dialogMenu = page.locator(".tx-select-menu.tx-glass");
    await dialogMenu.waitFor({ state: "visible" });
    // Wheel scrolling inside modal dialog moves the select viewport scrollTop
    const menuBox = await dialogMenu.boundingBox();
    expect(menuBox).not.toBeNull();
    await page.mouse.move(menuBox!.x + menuBox!.width / 2, menuBox!.y + menuBox!.height / 2);
    await page.mouse.wheel(0, 240);
    await page.waitForFunction(() => (document.querySelector(".tx-select-viewport")?.scrollTop ?? 0) > 0);
    // Escape closes ONLY the select menu, keeping the parent dialog open
    await page.keyboard.press("Escape");
    await dialogMenu.waitFor({ state: "hidden" });
    expect(await dialog.isVisible()).toBe(true);
    // Keyboard navigation inside modal dialog works cleanly
    await dialogCombo.focus();
    await page.keyboard.press("ArrowDown");
    await dialogMenu.waitFor({ state: "visible" });
    await dialogMenu.locator('[role="option"][data-value="item-1"][data-highlighted]').waitFor();
    await page.keyboard.press("ArrowDown");
    await dialogMenu.locator('[role="option"][data-value="item-2"][data-highlighted]').waitFor();
    await page.keyboard.press("Enter");
    await dialogMenu.waitFor({ state: "hidden" });
    expect(await dialogCombo.getAttribute("data-value")).toBe("item-2");
    expect(await dialog.isVisible()).toBe(true);
    // Clicking outside the select menu (on the dialog header) closes ONLY the select menu, not the dialog
    const dlgBox = await dialog.boundingBox();
    expect(dlgBox).not.toBeNull();
    await dialogCombo.click();
    await dialogMenu.waitFor({ state: "visible" });
    await page.mouse.click(dlgBox!.x + 12, dlgBox!.y + 12);
    await dialogMenu.waitFor({ state: "hidden" });
    expect(await dialog.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });

    // TxSelect inside TxPopover: selecting an option, Escape, and outside click keep the parent popover open
    await page.getByRole("button", { name: "Open popover" }).click();
    const popInner = page.locator("#popover-inner");
    await popInner.waitFor({ state: "visible" });
    const popCombo = popInner.getByRole("combobox", { name: "Popover choice" });
    await popCombo.click();
    const popMenu = page.locator(".tx-select-menu.tx-glass");
    await popMenu.waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await popMenu.waitFor({ state: "hidden" });
    expect(await popInner.isVisible()).toBe(true);
    await popCombo.click();
    await popMenu.waitFor({ state: "visible" });
    await page.locator('.tx-select-menu [role="option"][data-value="trades"]').click();
    await popMenu.waitFor({ state: "hidden" });
    expect(await popCombo.getAttribute("data-value")).toBe("trades");
    expect(await popInner.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await popInner.waitFor({ state: "hidden" });

    // Bottom-edge TxSelect flips upward instead of rendering off-screen below the viewport
    const bottomCombo = page.getByRole("combobox", { name: "Bottom edge choice" });
    await bottomCombo.click();
    const bottomMenu = page.locator(".tx-select-menu.tx-glass");
    await bottomMenu.waitFor({ state: "visible" });
    const bottomBox = await bottomMenu.boundingBox();
    expect(bottomBox).not.toBeNull();
    expect(await bottomMenu.getAttribute("data-side")).toBe("top");
    expect(bottomBox!.y + bottomBox!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
    await page.keyboard.press("Escape");
    await bottomMenu.waitFor({ state: "hidden" });

    await page.close();
  }, 60_000);
});

describe("shared SDK overlay Escape guards", () => {
  it("detects open nested listboxes/menus/poppers while excluding self popper wrapper and tooltips", () => {
    const selfContent = { hasAttribute: () => false, contains: () => false } as unknown as Element;
    const selfWrapper = {
      hasAttribute: (name: string) => name === "data-radix-popper-content-wrapper",
      contains: (node: unknown) => node === selfContent,
      querySelector: () => null,
    } as unknown as Element;
    const tipWrapper = {
      hasAttribute: (name: string) => name === "data-radix-popper-content-wrapper",
      contains: () => false,
      querySelector: (sel: string) => (sel.includes(".tx-tip") ? ({} as Element) : null),
    } as unknown as Element;
    const openListbox = {
      hasAttribute: () => false,
      contains: () => false,
      querySelector: () => null,
    } as unknown as Element;

    const rootOnlySelfAndTip = {
      querySelectorAll: () => [selfWrapper, tipWrapper],
    } as unknown as Document;
    expect(isNestedOverlayOpen(rootOnlySelfAndTip, selfContent)).toBe(false);

    const rootWithListbox = {
      querySelectorAll: () => [selfWrapper, openListbox],
    } as unknown as Document;
    expect(isNestedOverlayOpen(rootWithListbox, selfContent)).toBe(true);
  });

  it("yields Escape to IME composition, defaultPrevented, open overlays, and editable targets", () => {
    const emptyDoc = { querySelectorAll: () => [], querySelector: () => null } as unknown as Document;
    const plainTarget = {
      closest: () => null,
      matches: () => false,
      getRootNode: () => emptyDoc,
    } as unknown as Element;

    expect(shouldYieldEscapeToOverlayOrInput({ key: "Escape", target: plainTarget }, null, { doc: emptyDoc })).toBe(false);
    expect(shouldYieldEscapeToOverlayOrInput({ key: "Escape", isComposing: true, target: plainTarget }, null, { doc: emptyDoc })).toBe(true);
    expect(shouldYieldEscapeToOverlayOrInput({ key: "Escape", keyCode: 229, target: plainTarget }, null, { doc: emptyDoc })).toBe(true);
    expect(shouldYieldEscapeToOverlayOrInput({ key: "Escape", defaultPrevented: true, target: plainTarget }, null, { doc: emptyDoc })).toBe(true);

    const inputTarget = {
      closest: (sel: string) => (sel.includes("input") ? ({} as Element) : null),
      matches: () => false,
      getRootNode: () => emptyDoc,
    } as unknown as Element;
    expect(shouldYieldEscapeToOverlayOrInput({ key: "Escape", target: inputTarget }, null, { doc: emptyDoc })).toBe(true);

    const shadowWithOpenListbox = {
      nodeType: 11,
      querySelector: () => ({ hasAttribute: () => false }),
      querySelectorAll: () => [{ hasAttribute: () => false }],
    } as unknown as ShadowRoot;
    expect(
      shouldYieldEscapeToOverlayOrInput({ key: "Escape", target: plainTarget }, shadowWithOpenListbox, { doc: emptyDoc }),
    ).toBe(true);
  });
});
