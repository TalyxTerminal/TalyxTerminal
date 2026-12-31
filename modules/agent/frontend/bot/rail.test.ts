import { describe, expect, it } from "vitest";
import { shouldCloseNarrowBotRailOnEscape } from "./BotPanel";
import { botModelPatch } from "./Rail";

describe("botModelPatch", () => {
  it("preserves explicit empty thinking string and 'off' when updating bot model choices", () => {
    expect(botModelPatch({ thinking: "off" })).toEqual({ thinking: "off" });
    expect(botModelPatch({ thinking: "" })).toEqual({ thinking: "" });
    expect(botModelPatch({ model: "m2", thinking: "" })).toEqual({ model: "m2", thinking: "" });
    expect(botModelPatch({ model: "m2", thinking: "high" })).toEqual({ model: "m2", thinking: "high" });
    expect(botModelPatch({ model: "m2" })).toEqual({ model: "m2" });
    expect(botModelPatch({})).toEqual({});
  });
});

describe("shouldCloseNarrowBotRailOnEscape", () => {
  const emptyDoc = { nodeType: 9, querySelector: () => null } as unknown as ParentNode;
  const hasSelector = (selector: string, matched: string[]) => {
    const parts = selector.split(",").map(part => part.trim());
    return matched.some(s => parts.includes(s));
  };
  const makeEl = (matched: string[], root: unknown = emptyDoc) => ({
    closest: (selector: string) => (hasSelector(selector, matched) ? ({} as Element) : null),
    matches: (selector: string) => hasSelector(selector, matched),
    getRootNode: () => root,
  }) as unknown as Element;

  it("closes on plain Escape in narrow mode and yields inside Shadow DOM to inputs, popovers, menus, and dialogs", () => {
    const plain = makeEl([]);
    expect(
      shouldCloseNarrowBotRailOnEscape(
        { key: "Escape", target: plain, defaultPrevented: false },
        { open: true, narrow: true, deleting: false, doc: emptyDoc },
      ),
    ).toBe(true);
    expect(
      shouldCloseNarrowBotRailOnEscape(
        { key: "Escape", target: plain, defaultPrevented: false },
        { open: true, narrow: false, deleting: false, doc: emptyDoc },
      ),
    ).toBe(false);

    const shadowEmpty = { nodeType: 11, querySelector: () => null } as unknown as ShadowRoot;
    const shadowHost = makeEl([], emptyDoc);
    // A closed TxSelect trigger (role=combobox, aria-expanded=false) must NOT block Escape from closing the narrow drawer.
    const closedSelect = makeEl(['[role="combobox"]'], shadowEmpty);
    expect(
      shouldCloseNarrowBotRailOnEscape(
        { key: "Escape", target: shadowHost, defaultPrevented: false, composedPath: () => [closedSelect, shadowEmpty, shadowHost] },
        { open: true, narrow: true, deleting: false, rootNode: shadowEmpty, doc: emptyDoc },
      ),
    ).toBe(true);

    for (const guard of ["textarea", "input", '[role="combobox"][aria-expanded="true"]', '[role="menu"]', '[role="option"]']) {
      const inner = makeEl([guard], shadowEmpty);
      expect(
        shouldCloseNarrowBotRailOnEscape(
          { key: "Escape", target: shadowHost, defaultPrevented: false, composedPath: () => [inner, shadowEmpty, shadowHost] },
          { open: true, narrow: true, deleting: false, rootNode: shadowEmpty, doc: emptyDoc },
        ),
      ).toBe(false);
    }

    for (const overlay of ['[role="dialog"]', '[role="alertdialog"]', '[role="menu"][data-state="open"]', "[data-radix-popper-content-wrapper]"]) {
      const shadowOverlay = {
        nodeType: 11,
        querySelector: (selector: string) => (selector.includes(overlay) ? ({} as Element) : null),
      } as unknown as ShadowRoot;
      const innerPlain = makeEl([], shadowOverlay);
      expect(
        shouldCloseNarrowBotRailOnEscape(
          { key: "Escape", target: shadowHost, defaultPrevented: false, composedPath: () => [innerPlain, shadowOverlay, shadowHost] },
          { open: true, narrow: true, deleting: false, rootNode: shadowOverlay, doc: emptyDoc },
        ),
      ).toBe(false);
    }
  });
});
