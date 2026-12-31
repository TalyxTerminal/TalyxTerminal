import { describe, expect, it } from "vitest";
import { applySlicedWheelGesture } from "./SlicedPriceChart";

describe("applySlicedWheelGesture (M-P1-16)", () => {
  const fullRange: [number, number] = [0, 1000 * 60_000];
  const currentRange: [number, number] = [200 * 60_000, 400 * 60_000];

  it("pans horizontally on two-finger horizontal swipe", () => {
    const res = applySlicedWheelGesture(
      {
        deltaX: 80,
        deltaY: 5,
        deltaMode: 0,
        ctrlKey: false,
        metaKey: false,
        clientX: 250,
        rectLeft: 0,
        rectWidth: 472,
      },
      currentRange,
      fullRange,
    );
    expect(res.handled).toBe(true);
    expect(res.nextRange).toBeDefined();
    expect(res.nextRange![0]).toBeGreaterThan(currentRange[0]);
    expect(res.nextRange![1] - res.nextRange![0]).toBeCloseTo(currentRange[1] - currentRange[0], 3);
  });

  it("zooms smoothly on pinch (ctrlKey or metaKey)", () => {
    const zoomedIn = applySlicedWheelGesture(
      {
        deltaX: 0,
        deltaY: -40,
        deltaMode: 0,
        ctrlKey: true,
        metaKey: false,
        clientX: 208,
        rectLeft: 0,
        rectWidth: 472,
      },
      currentRange,
      fullRange,
    );
    expect(zoomedIn.handled).toBe(true);
    expect(zoomedIn.nextRange![1] - zoomedIn.nextRange![0]).toBeLessThan(currentRange[1] - currentRange[0]);

    const zoomedOut = applySlicedWheelGesture(
      {
        deltaX: 0,
        deltaY: 40,
        deltaMode: 0,
        ctrlKey: false,
        metaKey: true,
        clientX: 208,
        rectLeft: 0,
        rectWidth: 472,
      },
      currentRange,
      fullRange,
    );
    expect(zoomedOut.handled).toBe(true);
    expect(zoomedOut.nextRange![1] - zoomedOut.nextRange![0]).toBeGreaterThan(currentRange[1] - currentRange[0]);
  });

  it("zooms on plain vertical mouse wheel anchored at cursor X (matching chart.layer_chart) and ignores zero deltas", () => {
    const zoomedOut = applySlicedWheelGesture(
      {
        deltaX: 2,
        deltaY: 120,
        deltaMode: 0,
        ctrlKey: false,
        metaKey: false,
        clientX: 208,
        rectLeft: 0,
        rectWidth: 472,
      },
      currentRange,
      fullRange,
    );
    expect(zoomedOut.handled).toBe(true);
    expect(zoomedOut.nextRange![1] - zoomedOut.nextRange![0]).toBeGreaterThan(currentRange[1] - currentRange[0]);

    const zoomedIn = applySlicedWheelGesture(
      {
        deltaX: 0,
        deltaY: -120,
        deltaMode: 0,
        ctrlKey: false,
        metaKey: false,
        clientX: 208,
        rectLeft: 0,
        rectWidth: 472,
      },
      currentRange,
      fullRange,
    );
    expect(zoomedIn.handled).toBe(true);
    expect(zoomedIn.nextRange![1] - zoomedIn.nextRange![0]).toBeLessThan(currentRange[1] - currentRange[0]);

    const noop = applySlicedWheelGesture(
      {
        deltaX: 0,
        deltaY: 0,
        deltaMode: 0,
        ctrlKey: false,
        metaKey: false,
        clientX: 208,
        rectLeft: 0,
        rectWidth: 472,
      },
      currentRange,
      fullRange,
    );
    expect(noop.handled).toBe(false);
    expect(noop.nextRange).toBeUndefined();
  });
});
