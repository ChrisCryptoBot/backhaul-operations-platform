import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Customers m1: Quote is open to every role, /geo/suggest only to dispatch and billing. A Viewer or a Driver manager typing a stop sent a request the server refused, and saw
 * nothing. The box now asks only when told it may, and Quote tells it by the same rule as its other lookups (canMeasure).
 */
const src = (p: string) => readFileSync(join(__dirname, "..", "src", p), "utf8");

describe("place suggestions follow the role", () => {
  it("the address box never asks /geo/suggest when suggest is false", () => {
    const box = src("components/desk/address-input.tsx");
    expect(box).toMatch(/suggest = true/);
    expect(box).toMatch(/if \(!suggest \|\| quiet\.current/);
    expect(box).toMatch(/\[value, disabled, suggest\]/);
  });

  it("Quote passes canMeasure and says why there are none", () => {
    const quote = src("components/desk/quote-desk.tsx");
    expect(quote).toMatch(/suggest=\{canMeasure\}/);
    expect(quote).toContain("Place suggestions are for dispatch and billing. Type the city and state.");
  });
});
