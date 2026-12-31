import { describe, expect, it } from "vitest";
import { isImeComposing } from "./ime";

describe("isImeComposing", () => {
  it("returns false for null, undefined, and ordinary keyboard events", () => {
    expect(isImeComposing(null)).toBe(false);
    expect(isImeComposing(undefined)).toBe(false);
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(isImeComposing({ isComposing: false, nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  });

  it("detects composition from direct isComposing, React nativeEvent.isComposing, and keyCode 229", () => {
    expect(isImeComposing({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isImeComposing({ isComposing: false, nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeComposing({ isComposing: false, nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
  });
});
