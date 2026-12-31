import { describe, expect, it, vi } from "vitest";
import { attachEditActionBridge } from "./editActionBridge";

describe("attachEditActionBridge (M-P1-1)", () => {
  it("consumes talyx:edit-action undo/redo on Monaco host and cleans up on dispose", () => {
    const host = new EventTarget();
    let onDispose: (() => void) | null = null;
    const trigger = vi.fn();
    const editor = {
      trigger,
      onDidDispose: (cb: () => void) => {
        onDispose = cb;
      },
    };

    attachEditActionBridge(host, editor);

    const undoEv = new CustomEvent("talyx:edit-action", { cancelable: true, detail: { action: "undo" } });
    host.dispatchEvent(undoEv);
    expect(undoEv.defaultPrevented).toBe(true);
    expect(trigger).toHaveBeenCalledWith("menu", "undo", null);

    const redoEv = new CustomEvent("talyx:edit-action", { cancelable: true, detail: { action: "redo" } });
    host.dispatchEvent(redoEv);
    expect(redoEv.defaultPrevented).toBe(true);
    expect(trigger).toHaveBeenCalledWith("menu", "redo", null);

    // Unrelated actions or already-prevented events are ignored.
    const otherEv = new CustomEvent("talyx:edit-action", { cancelable: true, detail: { action: "copy" } });
    host.dispatchEvent(otherEv);
    expect(otherEv.defaultPrevented).toBe(false);
    expect(trigger).toHaveBeenCalledTimes(2);

    const handledEv = new CustomEvent("talyx:edit-action", { cancelable: true, detail: { action: "undo" } });
    handledEv.preventDefault();
    host.dispatchEvent(handledEv);
    expect(trigger).toHaveBeenCalledTimes(2);

    // Disposing removes listener cleanly.
    onDispose?.();
    const afterDispose = new CustomEvent("talyx:edit-action", { cancelable: true, detail: { action: "undo" } });
    host.dispatchEvent(afterDispose);
    expect(afterDispose.defaultPrevented).toBe(false);
    expect(trigger).toHaveBeenCalledTimes(2);
  });

  it("ignores talyx:edit-action originating from Monaco Find/Replace widget, Rename box, or ordinary inputs", () => {
    let listener: ((event: Event) => void) | null = null;
    const host = {
      addEventListener: (_type: string, fn: (event: Event) => void) => { listener = fn; },
      removeEventListener: () => { listener = null; },
    };
    const trigger = vi.fn();
    attachEditActionBridge(host, { trigger, onDidDispose: () => undefined });
    expect(listener).not.toBeNull();

    const makeEvent = (target: unknown) => {
      let prevented = false;
      return {
        target,
        detail: { action: "undo" },
        get defaultPrevented() { return prevented; },
        preventDefault() { prevented = true; },
      } as unknown as Event;
    };

    // 1. Find/Replace textarea inside .find-widget -> ignored so native undo edits the search box.
    const findTextarea = {
      tagName: "TEXTAREA",
      closest: (sel: string) => (sel === ".find-widget" ? {} : null),
    };
    const findEv = makeEvent(findTextarea);
    listener!(findEv);
    expect(findEv.defaultPrevented).toBe(false);
    expect(trigger).not.toHaveBeenCalled();

    // 2. Rename input inside .rename-box -> ignored.
    const renameInput = {
      tagName: "INPUT",
      closest: (sel: string) => (sel === ".rename-box" ? {} : null),
    };
    const renameEv = makeEvent(renameInput);
    listener!(renameEv);
    expect(renameEv.defaultPrevented).toBe(false);
    expect(trigger).not.toHaveBeenCalled();

    // 3. Monaco's main textarea.inputarea -> consumed and forwarded to editor.trigger.
    const inputArea = {
      tagName: "TEXTAREA",
      closest: (sel: string): unknown => (sel === ".inputarea" ? inputArea : null),
    };
    const codeEv = makeEvent(inputArea);
    listener!(codeEv);
    expect(codeEv.defaultPrevented).toBe(true);
    expect(trigger).toHaveBeenCalledWith("menu", "undo", null);

    // 4. Monaco's .native-edit-context -> consumed and forwarded to editor.trigger.
    const editCtx = {
      tagName: "DIV",
      isContentEditable: true,
      closest: (sel: string): unknown => (sel === ".native-edit-context" ? editCtx : null),
    };
    const editCtxEv = makeEvent(editCtx);
    listener!(editCtxEv);
    expect(editCtxEv.defaultPrevented).toBe(true);
    expect(trigger).toHaveBeenCalledTimes(2);
  });
});
