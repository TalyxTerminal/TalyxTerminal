import { describe, expect, it, vi } from "vitest";
import {
  dispatchDesktopEditAction,
  hasPrimaryShortcutModifier,
  isMonacoMainCodeInput,
  isNativeEditableElement,
  shouldHandleWorkspaceSaveShortcut,
} from "./editAction";

type Listener = (event: Event) => void;

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith(".")) {
    return el.classes.has(trimmed.slice(1));
  }
  const attrVal = trimmed.match(/^\[([^=\]]+)=["']([^"']*)["']\]$/);
  if (attrVal) {
    return el.attrs.get(attrVal[1]) === attrVal[2];
  }
  const attrOnly = trimmed.match(/^\[([^=\]]+)\]$/);
  if (attrOnly) {
    return el.attrs.has(attrOnly[1]);
  }
  return el.tagName === trimmed.toUpperCase();
}

function querySubtree(root: FakeElement, selectorList: string): FakeElement | null {
  for (const raw of selectorList.split(",")) {
    const chain = raw.trim().split(/\s+/).filter(Boolean);
    if (chain.length === 0) continue;
    const matchChain = (node: FakeElement, idx: number): FakeElement | null => {
      for (const child of node.children) {
        if (matchesSimpleSelector(child, chain[idx])) {
          if (idx === chain.length - 1) return child;
          const nested = matchChain(child, idx + 1);
          if (nested) return nested;
        }
        const deep = matchChain(child, idx);
        if (deep) return deep;
      }
      return null;
    };
    const found = matchChain(root, 0);
    if (found) return found;
  }
  return null;
}

class FakeShadowRoot {
  readonly children: FakeElement[] = [];
  activeElement: FakeElement | null = null;
  constructor(readonly host: FakeElement) {}
  append(...nodes: FakeElement[]): this {
    for (const node of nodes) {
      node.parentElement = null;
      this.children.push(node);
    }
    return this;
  }
  querySelector(selector: string): FakeElement | null {
    const proxy = new FakeElement("#shadow", this.host.ownerDocument);
    proxy.children.push(...this.children);
    return querySubtree(proxy, selector);
  }
}

class FakeElement {
  readonly tagName: string;
  readonly children: FakeElement[] = [];
  readonly attrs = new Map<string, string>();
  readonly classes = new Set<string>();
  parentElement: FakeElement | null = null;
  ownerDocument: FakeDocument;
  style: { display?: string } = {};
  disabled = false;
  readOnly = false;
  type = "text";
  isContentEditable = false;
  contentDocument?: FakeDocument;
  shadowRoot?: FakeShadowRoot;
  private listeners = new Map<string, Listener[]>();

  constructor(tagName: string, doc: FakeDocument, opts?: { classes?: string[]; attrs?: Record<string, string> }) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
    for (const cls of opts?.classes ?? []) this.classes.add(cls);
    for (const [k, v] of Object.entries(opts?.attrs ?? {})) this.attrs.set(k, v);
  }

  append(...nodes: FakeElement[]): this {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
    return this;
  }

  attachShadow(): FakeShadowRoot {
    this.shadowRoot = new FakeShadowRoot(this);
    return this.shadowRoot;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  querySelector(selector: string): FakeElement | null {
    return querySubtree(this, selector);
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (matchesSimpleSelector(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatchEvent(event: Event): boolean {
    let cur: FakeElement | null = this;
    while (cur) {
      for (const listener of cur.listeners.get(event.type) ?? []) {
        listener(event);
      }
      if (!event.bubbles) break;
      cur = cur.parentElement;
    }
    return !event.defaultPrevented;
  }
}

class FakeDocument {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  readonly defaultView = { CustomEvent };
  activeElement: FakeElement | null = null;

  constructor() {
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.append(this.body);
    this.activeElement = this.body;
  }

  querySelector(selector: string): FakeElement | null {
    return querySubtree(this.documentElement, selector);
  }
}

/** Builds the real DOM hierarchy created by `FrontendKernel.container` + a module panel:
 *  `[data-dock-panel-active]` -> `[data-talyx-panel]` -> (`[data-talyx-container]` containing `<style>` + `[data-talyx-edit-target]`) + `[data-talyx-panel-overlays]`. */
function buildRealPanelDom(doc: FakeDocument, opts: { id: string; active: boolean; withEditTarget?: boolean }) {
  const dockHost = new FakeElement("div", doc, { attrs: { "data-dock-panel-active": String(opts.active) } });
  const panelRoot = new FakeElement("div", doc, { attrs: { "data-talyx-panel": opts.id } });
  const container = new FakeElement("div", doc, { attrs: { "data-talyx-container": "" } });
  const styleEl = new FakeElement("style", doc);
  const panelBody = new FakeElement("div", doc, {
    classes: ["chart-panel"],
    attrs: opts.withEditTarget === false ? {} : { "data-talyx-edit-target": "" },
  });
  panelBody.append(new FakeElement("canvas", doc));
  container.append(styleEl, panelBody);

  const panelOverlays = new FakeElement("div", doc, {
    classes: ["tx-root"],
    attrs: { "data-talyx-panel-overlays": "" },
  });
  // Real `FrontendKernel.container` always appends BOTH `[data-talyx-container]` AND `[data-talyx-panel-overlays]`.
  panelRoot.append(container, panelOverlays);
  dockHost.append(panelRoot);
  return { dockHost, panelRoot, container, panelBody, panelOverlays };
}

describe("macOS shortcut modifier guard & Edit-menu Undo/Redo three-target closed loop", () => {
  it("enforces metaKey && !ctrlKey on macOS so Ctrl+K and Ctrl+S stay free for Cocoa text editing", () => {
    expect(hasPrimaryShortcutModifier({ metaKey: true, ctrlKey: false, altKey: false }, true)).toBe(true);
    expect(hasPrimaryShortcutModifier({ metaKey: false, ctrlKey: true, altKey: false }, true)).toBe(false);
    expect(hasPrimaryShortcutModifier({ metaKey: true, ctrlKey: true, altKey: false }, true)).toBe(false);
    expect(hasPrimaryShortcutModifier({ metaKey: true, ctrlKey: false, altKey: true }, true)).toBe(false);

    expect(hasPrimaryShortcutModifier({ metaKey: false, ctrlKey: true, altKey: false }, false)).toBe(true);
    expect(hasPrimaryShortcutModifier({ metaKey: true, ctrlKey: false, altKey: false }, false)).toBe(true);
    expect(hasPrimaryShortcutModifier({ metaKey: false, ctrlKey: true, altKey: true }, false)).toBe(false);
  });

  it("dispatches Monaco Editor undo to the focused Monaco textarea without ever invoking native webContents undo", () => {
    const topDoc = new FakeDocument();
    const frameDoc = new FakeDocument();
    const iframe = new FakeElement("iframe", topDoc);
    iframe.contentDocument = frameDoc;
    topDoc.body.append(iframe);
    topDoc.activeElement = iframe;

    const monaco = new FakeElement("div", frameDoc, { classes: ["monaco-editor"] });
    const textarea = new FakeElement("textarea", frameDoc, { classes: ["inputarea"] });
    monaco.append(textarea);
    frameDoc.body.append(monaco);
    frameDoc.activeElement = textarea;

    const monacoActions: string[] = [];
    monaco.addEventListener("talyx:edit-action", event => {
      monacoActions.push((event as CustomEvent<{ action: string }>).detail.action);
      event.preventDefault();
    });

    const nativeEdit = vi.fn();
    const res = dispatchDesktopEditAction("undo", {
      rootDocument: topDoc as unknown as Document,
      activeFrame: iframe as unknown as HTMLIFrameElement,
      performNativeEdit: nativeEdit,
    });

    expect(monacoActions).toEqual(["undo"]);
    expect(res.defaultPrevented).toBe(true);
    expect(res.usedNativeFallback).toBe(false);
    expect(nativeEdit).not.toHaveBeenCalled();

    // Even if Monaco doesn't preventDefault, isNativeEditableElement protects Monaco's main inputarea from webContents.undo.
    expect(isMonacoMainCodeInput(textarea as unknown as Element)).toBe(true);
    expect(isNativeEditableElement(textarea as unknown as Element)).toBe(false);

    // Monaco's EditContext surface (.native-edit-context) is also protected from native webContents undo.
    const editCtx = new FakeElement("div", frameDoc, { classes: ["native-edit-context"] });
    editCtx.isContentEditable = true;
    monaco.append(editCtx);
    expect(isMonacoMainCodeInput(editCtx as unknown as Element)).toBe(true);
    expect(isNativeEditableElement(editCtx as unknown as Element)).toBe(false);
  });

  it("treats Monaco Find/Replace widget and Rename box inputs as native editable elements so Cmd+Z undoes Find text, not source code", () => {
    const topDoc = new FakeDocument();
    const frameDoc = new FakeDocument();
    const iframe = new FakeElement("iframe", topDoc);
    iframe.contentDocument = frameDoc;
    topDoc.body.append(iframe);
    topDoc.activeElement = iframe;

    const monaco = new FakeElement("div", frameDoc, { classes: ["monaco-editor"] });
    const findWidget = new FakeElement("div", frameDoc, { classes: ["find-widget"] });
    const findTextarea = new FakeElement("textarea", frameDoc, { classes: ["input"] });
    findWidget.append(findTextarea);

    const renameBox = new FakeElement("div", frameDoc, { classes: ["rename-box"] });
    const renameInput = new FakeElement("input", frameDoc, { classes: ["rename-input"] });
    renameBox.append(renameInput);

    monaco.append(findWidget, renameBox);
    frameDoc.body.append(monaco);

    expect(isMonacoMainCodeInput(findTextarea as unknown as Element)).toBe(false);
    expect(isNativeEditableElement(findTextarea as unknown as Element)).toBe(true);
    expect(isMonacoMainCodeInput(renameInput as unknown as Element)).toBe(false);
    expect(isNativeEditableElement(renameInput as unknown as Element)).toBe(true);

    // Dispatching undo while focused inside Find widget falls back to native edit when Monaco bridge ignores it.
    frameDoc.activeElement = findTextarea;
    const nativeEdit = vi.fn();
    const res = dispatchDesktopEditAction("undo", {
      rootDocument: topDoc as unknown as Document,
      activeFrame: iframe as unknown as HTMLIFrameElement,
      performNativeEdit: nativeEdit,
    });
    expect(res.defaultPrevented).toBe(false);
    expect(res.usedNativeFallback).toBe(true);
    expect(nativeEdit).toHaveBeenCalledWith("undo");
  });

  it("allows child editors handling Cmd/Ctrl+S in bubble phase to suppress Save Workspace and ignores IME composing", () => {
    const doc = new FakeDocument();
    const editorEl = new FakeElement("div", doc, { classes: ["monaco-editor"] });
    doc.body.append(editorEl);

    let editorSaves = 0;
    let workspaceSaves = 0;
    editorEl.addEventListener("keydown", event => {
      const ke = event as KeyboardEvent;
      if (ke.ctrlKey && ke.key.toLowerCase() === "s") {
        editorSaves += 1;
        event.preventDefault();
      }
    });
    // Bubble-phase workspace shortcut listener (matching WorkspaceFrame.tsx & workspaceWindows.tsx)
    doc.documentElement.addEventListener("keydown", event => {
      if (shouldHandleWorkspaceSaveShortcut(event as KeyboardEvent, false)) {
        event.preventDefault();
        workspaceSaves += 1;
      }
    });

    // 1. Ctrl+S inside child editor: child handles & calls preventDefault -> Save Workspace MUST NOT fire.
    const editorSaveEvent = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
      key: "s",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      isComposing: false,
    });
    editorEl.dispatchEvent(editorSaveEvent);
    expect(editorSaves).toBe(1);
    expect(workspaceSaves).toBe(0);

    // 2. Ctrl+S during IME composition -> Save Workspace MUST NOT fire.
    const imeEvent = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
      key: "s",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      isComposing: true,
    });
    doc.body.dispatchEvent(imeEvent);
    expect(workspaceSaves).toBe(0);

    // 2b. Ctrl+Shift+S / Cmd+Shift+S -> Save Workspace MUST NOT fire.
    const shiftSaveEvent = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
      key: "S",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: true,
      isComposing: false,
    });
    doc.body.dispatchEvent(shiftSaveEvent);
    expect(workspaceSaves).toBe(0);

    // 3. Unhandled Ctrl+S outside editor -> Save Workspace fires normally.
    const plainSaveEvent = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
      key: "s",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      isComposing: false,
    });
    doc.body.dispatchEvent(plainSaveEvent);
    expect(workspaceSaves).toBe(1);
    expect(plainSaveEvent.defaultPrevented).toBe(true);
  });

  it("dispatches canvas undo directly to [data-talyx-edit-target] inside real multi-child panel DOM without hitting sibling panels", () => {
    const topDoc = new FakeDocument();
    const frameDoc = new FakeDocument();
    const iframe = new FakeElement("iframe", topDoc);
    iframe.contentDocument = frameDoc;
    topDoc.body.append(iframe);

    // Focus fell onto body (e.g. user clicked a non-focusable <canvas>).
    topDoc.activeElement = topDoc.body;
    frameDoc.activeElement = frameDoc.body;

    // Two side-by-side panels with real [data-talyx-container] (<style> + [data-talyx-edit-target]) + [data-talyx-panel-overlays].
    const panelA = buildRealPanelDom(frameDoc, { id: "p-a", active: true });
    const panelB = buildRealPanelDom(frameDoc, { id: "p-b", active: false });
    frameDoc.body.append(panelA.dockHost, panelB.dockHost);

    const seenA: string[] = [];
    const seenB: string[] = [];
    panelA.panelBody.addEventListener("talyx:edit-action", event => {
      seenA.push((event as CustomEvent<{ action: string }>).detail.action);
      event.preventDefault();
    });
    panelB.panelBody.addEventListener("talyx:edit-action", event => {
      seenB.push((event as CustomEvent<{ action: string }>).detail.action);
      event.preventDefault();
    });

    const nativeEdit = vi.fn();
    const res = dispatchDesktopEditAction("redo", {
      rootDocument: topDoc as unknown as Document,
      activeFrame: iframe as unknown as HTMLIFrameElement,
      performNativeEdit: nativeEdit,
    });

    expect(res.dispatchedTo).toBe(panelA.panelBody);
    expect(seenA).toEqual(["redo"]);
    expect(seenB).toEqual([]);
    expect(res.defaultPrevented).toBe(true);
    expect(res.usedNativeFallback).toBe(false);
    expect(nativeEdit).not.toHaveBeenCalled();

    // When a top-level dialog overlay is open and focus is on body, do not dispatch into the background iframe.
    const modal = new FakeElement("div", topDoc, { classes: ["tx-dialog-overlay"], attrs: { role: "dialog" } });
    topDoc.body.append(modal);
    const blocked = dispatchDesktopEditAction("undo", {
      rootDocument: topDoc as unknown as Document,
      activeFrame: iframe as unknown as HTMLIFrameElement,
      performNativeEdit: nativeEdit,
    });
    expect(blocked.dispatchedTo).toBeNull();
    expect(seenA).toEqual(["redo"]);
  });

  it("falls back to [data-talyx-panel] when no [data-talyx-edit-target] exists and supports shadow-DOM panels", () => {
    const topDoc = new FakeDocument();
    const frameDoc = new FakeDocument();
    const iframe = new FakeElement("iframe", topDoc);
    iframe.contentDocument = frameDoc;
    topDoc.body.append(iframe);
    topDoc.activeElement = topDoc.body;
    frameDoc.activeElement = frameDoc.body;

    // 1. Panel without [data-talyx-edit-target] dispatches to [data-talyx-panel].
    const plain = buildRealPanelDom(frameDoc, { id: "p-plain", active: true, withEditTarget: false });
    frameDoc.body.append(plain.dockHost);
    const resPlain = dispatchDesktopEditAction("undo", {
      rootDocument: topDoc as unknown as Document,
      activeFrame: iframe as unknown as HTMLIFrameElement,
    });
    expect(resPlain.dispatchedTo).toBe(plain.panelRoot);

    // 2. Third-party Shadow DOM panel with [data-talyx-edit-target] inside shadowRoot dispatches directly to it.
    plain.dockHost.attrs.set("data-dock-panel-active", "false");
    const shadowDock = new FakeElement("div", frameDoc, { attrs: { "data-dock-panel-active": "true" } });
    const shadowHost = new FakeElement("div", frameDoc, { attrs: { "data-talyx-panel": "p-shadow" } });
    const shadowRoot = shadowHost.attachShadow();
    const shadowContainer = new FakeElement("div", frameDoc, { attrs: { "data-talyx-container": "" } });
    const shadowTarget = new FakeElement("div", frameDoc, { attrs: { "data-talyx-edit-target": "" } });
    shadowContainer.append(new FakeElement("style", frameDoc), shadowTarget);
    shadowRoot.append(shadowContainer, new FakeElement("div", frameDoc, { attrs: { "data-talyx-panel-overlays": "" } }));
    shadowDock.append(shadowHost);
    frameDoc.body.append(shadowDock);

    const seenShadow: string[] = [];
    shadowTarget.addEventListener("talyx:edit-action", event => {
      seenShadow.push((event as CustomEvent<{ action: string }>).detail.action);
      event.preventDefault();
    });
    const resShadow = dispatchDesktopEditAction("undo", {
      rootDocument: topDoc as unknown as Document,
      activeFrame: iframe as unknown as HTMLIFrameElement,
    });
    expect(resShadow.dispatchedTo).toBe(shadowTarget);
    expect(seenShadow).toEqual(["undo"]);
  });

  it("falls back to performNativeEdit for unclaimed ordinary native inputs outside Monaco", () => {
    const topDoc = new FakeDocument();
    const input = new FakeElement("input", topDoc);
    input.type = "text";
    topDoc.body.append(input);
    topDoc.activeElement = input;

    const nativeEdit = vi.fn();
    const res = dispatchDesktopEditAction("undo", {
      rootDocument: topDoc as unknown as Document,
      performNativeEdit: nativeEdit,
    });

    expect(res.defaultPrevented).toBe(false);
    expect(res.usedNativeFallback).toBe(true);
    expect(nativeEdit).toHaveBeenCalledWith("undo");

    // Disabled / readonly / checkbox inputs must not trigger native edit fallback.
    input.disabled = true;
    expect(isNativeEditableElement(input as unknown as Element)).toBe(false);
    input.disabled = false;
    input.type = "checkbox";
    expect(isNativeEditableElement(input as unknown as Element)).toBe(false);
  });
});
