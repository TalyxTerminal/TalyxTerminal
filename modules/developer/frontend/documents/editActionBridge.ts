function isMonacoCodeTarget(target: EventTarget | null, host: EventTarget): boolean {
  if (!target || target === host) return true;
  const element = target as Partial<Element>;
  if (typeof element.closest === "function") {
    if (element.closest(".find-widget") || element.closest(".rename-box")) {
      return false;
    }
  }
  const tag = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
  if (tag === "INPUT") return false;
  if (tag === "TEXTAREA") {
    return typeof element.closest === "function" && element.closest(".inputarea") === target;
  }
  const htmlEl = target as Partial<HTMLElement>;
  const attr = typeof element.getAttribute === "function" ? element.getAttribute("contenteditable") : null;
  const editable = Boolean(htmlEl.isContentEditable) || attr === "" || attr === "true" || attr === "plaintext-only";
  if (editable) {
    return typeof element.closest === "function" && element.closest(".native-edit-context") === target;
  }
  return true;
}

/** Bridges the host shell's bubbling `talyx:edit-action` event to a Monaco editor instance (M-P1-1),
 *  leaving Monaco's Find/Replace and Rename inputs (or other ordinary inputs) to native edit undo/redo. */
export function attachEditActionBridge(
  host: Pick<EventTarget, "addEventListener" | "removeEventListener">,
  editor: {
    trigger(source: string | null | undefined, handlerId: string, payload: unknown): void;
    onDidDispose(listener: () => void): unknown;
  },
): () => void {
  const onEditAction = (raw: Event) => {
    if (raw.defaultPrevented) return;
    if (!isMonacoCodeTarget(raw.target, host as EventTarget)) return;
    const action = (raw as CustomEvent<{ action?: unknown }>).detail?.action;
    if (action !== "undo" && action !== "redo") return;
    raw.preventDefault();
    editor.trigger("menu", action, null);
  };
  host.addEventListener("talyx:edit-action", onEditAction);
  const detach = () => host.removeEventListener("talyx:edit-action", onEditAction);
  editor.onDidDispose(detach);
  return detach;
}
