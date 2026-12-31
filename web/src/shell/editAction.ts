/* Shared shell keyboard shortcut modifier guard and macOS menu-driven Undo/Redo dispatcher. */
import { isImeComposing, isMacPlatform } from "@talyx/sdk";

export type DesktopEditAction = "undo" | "redo";

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/** Primary command modifier (`Cmd` without `Ctrl` on macOS so `Ctrl+K`/`Ctrl+S` stay free for Cocoa text editing;
 *  `Ctrl` or `Meta` without `Alt` on Windows/Linux). */
export function hasPrimaryShortcutModifier(
  event: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey">,
  mac = isMacPlatform(),
): boolean {
  if (event.altKey) return false;
  return mac ? (event.metaKey && !event.ctrlKey) : (event.ctrlKey || event.metaKey);
}

/** True when a bubble-phase keydown should trigger Save Workspace (never hijacking handled child shortcuts or IME). */
export function shouldHandleWorkspaceSaveShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "defaultPrevented"> & {
    shiftKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  },
  mac = isMacPlatform(),
): boolean {
  if (event.defaultPrevented || event.shiftKey || isImeComposing(event)) return false;
  return hasPrimaryShortcutModifier(event, mac) && event.key.toLowerCase() === "s";
}

/** True only for Monaco's main code-editing input (`textarea.inputarea` or `.native-edit-context`),
 *  NOT auxiliary widgets inside `.monaco-editor` such as `.find-widget` or `.rename-box`. */
export function isMonacoMainCodeInput(element: Element | null): boolean {
  if (!element || typeof element.closest !== "function") return false;
  if (!element.closest(".monaco-editor")) return false;
  if (element.closest(".find-widget") || element.closest(".rename-box")) return false;
  const isInputArea = element.tagName?.toUpperCase() === "TEXTAREA" && element.closest(".inputarea") === element;
  const isEditContext = element.closest(".native-edit-context") === element;
  return isInputArea || isEditContext;
}

/** True for ordinary native editable controls (including Monaco's Find/Replace & Rename inputs),
 *  excluding Monaco's main code-editing input where `editor.trigger` owns undo/redo. */
export function isNativeEditableElement(element: Element | null): boolean {
  if (!element) return false;
  if (isMonacoMainCodeInput(element)) {
    return false;
  }
  const tag = element.tagName?.toUpperCase();
  if (tag === "TEXTAREA") {
    const area = element as HTMLTextAreaElement;
    return !area.disabled && !area.readOnly;
  }
  if (tag === "INPUT") {
    const input = element as HTMLInputElement;
    if (input.disabled || input.readOnly) return false;
    const type = (input.type || "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  const htmlEl = element as HTMLElement;
  if (htmlEl.isContentEditable) {
    return true;
  }
  const attr = element.getAttribute?.("contenteditable");
  return attr === "" || attr === "true" || attr === "plaintext-only";
}

function isBodyOrRoot(element: Element | null, doc: Document): boolean {
  return !element || element === doc.body || element === doc.documentElement;
}

function hasBlockingTopOverlay(doc: Document): boolean {
  if (typeof doc.querySelector !== "function") return false;
  return Boolean(doc.querySelector(".tx-dialog-overlay, .tx-sheet-overlay, [role='dialog'], [role='alertdialog']"));
}

function resolveActivePanelRoot(doc: Document): Element | null {
  if (typeof doc.querySelector !== "function") return null;
  const activePanel = doc.querySelector('[data-dock-panel-active="true"] [data-talyx-panel]')
    ?? doc.querySelector('[data-dock-panel-active="true"]');
  if (!activePanel) return null;
  const searchRoot = (activePanel as HTMLElement).shadowRoot ?? activePanel;
  const explicitTarget = typeof searchRoot.querySelector === "function"
    ? searchRoot.querySelector<HTMLElement>("[data-talyx-edit-target]")
    : null;
  return explicitTarget ?? activePanel;
}

function drillActiveElement(rootDoc: Document): { doc: Document; element: Element | null } {
  let doc: Document = rootDoc;
  let element: Element | null = doc.activeElement;
  for (let depth = 0; depth < 6 && element; depth += 1) {
    if (element.tagName?.toUpperCase() === "IFRAME") {
      try {
        const innerDoc = (element as HTMLIFrameElement).contentDocument;
        if (innerDoc) {
          doc = innerDoc;
          element = innerDoc.activeElement;
          continue;
        }
      } catch {
        break;
      }
      break;
    }
    const shadowActive = (element as HTMLElement).shadowRoot?.activeElement ?? null;
    if (shadowActive && shadowActive !== element) {
      element = shadowActive;
      continue;
    }
    break;
  }
  return { doc, element };
}

export interface DispatchDesktopEditActionOptions {
  rootDocument: Document;
  activeFrame?: HTMLIFrameElement | null;
  performNativeEdit?: (action: DesktopEditAction) => Promise<void> | void;
}

/**
 * Dispatches a macOS Edit-menu Undo/Redo action to the deepest focused DOM target (never broadcasting on `window`):
 * 1. Monaco editor container captures `talyx:edit-action` and runs `editor.trigger("menu", action, null)` + `preventDefault()`.
 * 2. Focused canvas panel root captures `talyx:edit-action` and undoes only that panel + `preventDefault()`.
 * 3. Unclaimed ordinary native inputs/textareas/contentEditables outside `.monaco-editor` invoke `performNativeEdit(action)`.
 */
export function dispatchDesktopEditAction(
  action: DesktopEditAction,
  options: DispatchDesktopEditActionOptions,
): { dispatchedTo: Element | null; defaultPrevented: boolean; usedNativeFallback: boolean } {
  const { rootDocument, activeFrame, performNativeEdit } = options;
  const drilled = drillActiveElement(rootDocument);
  let target: Element | null = drilled.element;
  let fromFocusedElement = !isBodyOrRoot(target, drilled.doc);

  if (!fromFocusedElement) {
    let fallbackDoc: Document | null = null;
    if (drilled.doc !== rootDocument) {
      fallbackDoc = drilled.doc;
    } else if (activeFrame && !hasBlockingTopOverlay(rootDocument)) {
      try {
        fallbackDoc = activeFrame.contentDocument;
      } catch {
        fallbackDoc = null;
      }
    }
    target = fallbackDoc ? resolveActivePanelRoot(fallbackDoc) : null;
  }

  if (!target) {
    return { dispatchedTo: null, defaultPrevented: false, usedNativeFallback: false };
  }

  const EventCtor = target.ownerDocument?.defaultView?.CustomEvent ?? CustomEvent;
  const event = new EventCtor("talyx:edit-action", {
    bubbles: true,
    cancelable: true,
    detail: { action },
  });
  target.dispatchEvent(event);

  if (!event.defaultPrevented && fromFocusedElement && isNativeEditableElement(target)) {
    void performNativeEdit?.(action);
    return { dispatchedTo: target, defaultPrevented: false, usedNativeFallback: true };
  }

  return { dispatchedTo: target, defaultPrevented: event.defaultPrevented, usedNativeFallback: false };
}
