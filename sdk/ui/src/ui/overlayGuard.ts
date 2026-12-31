/* Shared overlay & editable-element Escape/key guards for SDK popups and module panels. */
import { isImeComposing, type KeyboardLikeEvent } from "../ime";

export type OverlayQueryRoot = Document | ShadowRoot | Element;

export type OverlayKeyEvent = KeyboardLikeEvent & {
  readonly key?: string;
  readonly target?: EventTarget | null;
  readonly defaultPrevented?: boolean;
  readonly composedPath?: () => EventTarget[];
};

const NESTED_OPEN_SELECTOR = [
  '[role="listbox"][data-state="open"]',
  '[role="menu"][data-state="open"]',
  '.tx-menu[data-state="open"]',
  '.tx-select-menu[data-state="open"]',
  '[role="combobox"][aria-expanded="true"]',
  "[data-radix-popper-content-wrapper]",
].join(", ");

const ANY_OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="listbox"][data-state="open"]',
  '[role="menu"][data-state="open"]',
  '.tx-menu[data-state="open"]',
  '.tx-select-menu[data-state="open"]',
  "[data-radix-popper-content-wrapper]",
].join(", ");

const EDITABLE_OR_POPUP_TARGET_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable]:not([contenteditable="false"])',
  '[role="combobox"][aria-expanded="true"]',
  '[role="menu"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="listbox"]',
  '[role="option"]',
].join(", ");

function isElementLike(node: unknown): node is Element {
  return Boolean(node && typeof node === "object" && typeof (node as Element).closest === "function");
}

function isQueryRoot(node: unknown): node is ParentNode {
  if (!node || typeof node !== "object") return false;
  const candidate = node as Node & ParentNode;
  return (
    typeof candidate.querySelector === "function"
    && (candidate.nodeType === 1 || candidate.nodeType === 9 || candidate.nodeType === 11)
  );
}

function isTooltipOnlyPopper(el: Element): boolean {
  if (typeof el.hasAttribute !== "function" || !el.hasAttribute("data-radix-popper-content-wrapper")) {
    return false;
  }
  if (typeof el.querySelector !== "function") return false;
  const hasTip = Boolean(el.querySelector(".tx-tip, [role='tooltip']"));
  if (!hasTip) return false;
  return !el.querySelector(
    '.tx-popover, .tx-menu, .tx-select-menu, [role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]',
  );
}

function hasMatchingOverlay(root: ParentNode, selector: string, exclude?: Element | null): boolean {
  if (typeof root.querySelectorAll === "function") {
    for (const el of Array.from(root.querySelectorAll(selector))) {
      if (exclude && (el === exclude || (typeof el.contains === "function" && el.contains(exclude)))) continue;
      if (isTooltipOnlyPopper(el)) continue;
      return true;
    }
    return false;
  }
  if (typeof root.querySelector === "function") {
    const el = root.querySelector(selector);
    if (!el) return false;
    if (exclude && (el === exclude || (typeof el.contains === "function" && el.contains(exclude)))) return false;
    return !isTooltipOnlyPopper(el);
  }
  return false;
}

function deepestActiveElement(doc: ParentNode | null | undefined): Element | null {
  if (!doc || typeof doc !== "object" || !("activeElement" in doc)) return null;
  let active = (doc as Document).activeElement;
  for (let depth = 0; depth < 6 && active; depth += 1) {
    const shadowActive = (active as HTMLElement).shadowRoot?.activeElement ?? null;
    if (!shadowActive || shadowActive === active) break;
    active = shadowActive;
  }
  return isElementLike(active) ? active : null;
}

/** True when a nested open menu, select listbox, expanded combobox, or non-tooltip Radix popper
 *  is currently mounted inside `root` (ignoring `exclude` and its own popper wrapper). */
export function isNestedOverlayOpen(
  root?: OverlayQueryRoot | null,
  exclude?: Element | null,
): boolean {
  const target = root ?? globalThis.document;
  if (!target) return false;
  return hasMatchingOverlay(target, NESTED_OPEN_SELECTOR, exclude);
}

/** True when a global/panel Escape (or key) handler should yield because an IME is composing,
 *  the event was already prevented, an overlay (dialog/menu/select/popover) is open in the document
 *  or Shadow DOM, or focus/target is inside an editable input or open popup widget. */
export function shouldYieldEscapeToOverlayOrInput(
  event: OverlayKeyEvent,
  root?: OverlayQueryRoot | Node | null,
  options?: { doc?: ParentNode | null; extraTargetSelector?: string },
): boolean {
  if (event.defaultPrevented || isImeComposing(event)) return true;

  const path = typeof event.composedPath === "function" ? event.composedPath() : [];
  const actualTarget = path.find(isElementLike) ?? (isElementLike(event.target) ? event.target : null);

  const roots = new Set<ParentNode>();
  const doc = options && "doc" in options
    ? options.doc
    : (typeof document !== "undefined" ? document : null);
  if (doc && typeof doc.querySelector === "function") roots.add(doc);
  if (isQueryRoot(root)) {
    roots.add(root);
    if (typeof (root as Node).getRootNode === "function") {
      const outer = (root as Node).getRootNode();
      if (isQueryRoot(outer)) roots.add(outer);
    }
  }
  const targetRoot = actualTarget && typeof actualTarget.getRootNode === "function"
    ? actualTarget.getRootNode()
    : null;
  if (isQueryRoot(targetRoot)) roots.add(targetRoot);
  for (const node of path) {
    if (isQueryRoot(node) && ((node as Node).nodeType === 9 || (node as Node).nodeType === 11)) {
      roots.add(node);
    }
  }

  for (const queryRoot of roots) {
    if (hasMatchingOverlay(queryRoot, ANY_OVERLAY_SELECTOR)) return true;
  }
  for (const node of path) {
    if (
      isElementLike(node)
      && typeof node.matches === "function"
      && node.matches(ANY_OVERLAY_SELECTOR)
      && !isTooltipOnlyPopper(node)
    ) {
      return true;
    }
  }

  const targetSelector = options?.extraTargetSelector
    ? `${EDITABLE_OR_POPUP_TARGET_SELECTOR}, ${options.extraTargetSelector}`
    : EDITABLE_OR_POPUP_TARGET_SELECTOR;

  if (actualTarget?.closest(targetSelector)) return true;
  if (path.some(node => isElementLike(node) && typeof node.matches === "function" && node.matches(targetSelector))) {
    return true;
  }

  const active = deepestActiveElement(doc);
  if (active && active !== actualTarget && active.closest(targetSelector)) {
    return true;
  }

  return false;
}
