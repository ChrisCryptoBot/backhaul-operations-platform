import { describe, expect, it } from "vitest";
import { pairFills, sameFill, type FillKey } from "@/lib/fuel-match";

/** Fuel review 1.3: the same fill read from a card and from a file is one purchase; two real fills of the same size on one day stay two. */
const fill = (over: Partial<FillKey> = {}): FillKey => ({ vehicleId: "t1", day: "2026-11-19", gallons: 120, amount: 432, ...over });

describe("the same fill from a card and from a file", () => {
  it("agrees on truck, day, charge within a dollar and gallons within half a gallon", () => {
    expect(sameFill(fill(), fill({ gallons: 120.4, amount: 432.99 }))).toBe(true);
    expect(sameFill(fill(), fill({ gallons: 120.6 }))).toBe(false);
    expect(sameFill(fill(), fill({ amount: 433.01 }))).toBe(false);
    expect(sameFill(fill(), fill({ day: "2026-11-20" }))).toBe(false);
    expect(sameFill(fill(), fill({ vehicleId: "t2" }))).toBe(false);
    // No truck is never a match: nothing ties the two.
    expect(sameFill(fill({ vehicleId: null }), fill({ vehicleId: null }))).toBe(false);
    // One side with no gallons: the charge decides.
    expect(sameFill(fill({ gallons: null }), fill())).toBe(true);
  });

  it("each kept purchase answers for one incoming purchase, the closest charge first", () => {
    const kept = [fill({ amount: 432 })];
    expect([...pairFills([fill({ amount: 432.5 }), fill({ amount: 432 })], kept)]).toEqual([[0, 0]]);
    // Two real fills of the same size on one day, and the card has both: both pair, once each.
    expect(pairFills([fill(), fill()], [fill(), fill()]).size).toBe(2);
    // The closer of two kept purchases is taken.
    expect([...pairFills([fill({ amount: 432.9 })], [fill({ amount: 432 }), fill({ amount: 433 })])]).toEqual([[0, 1]]);
  });
});
