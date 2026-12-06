import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { validateClaimCreate } from "@/lib/claims";
import { validateLoadEdit, type LoadEditValues } from "@/lib/load-edit";
import { parsePayRate, readDecimal, readWhole } from "@/lib/numbers";
import { dropProblems } from "@/lib/relay";
import { validateExpenses, validateStart } from "@/lib/trip";

/** Loads review 2026-12-05, Phase D (L9): what JavaScript reads as a number but nobody types as one is refused, in every Loads form, instead of saved as something else. */
describe("strict numbers", () => {
  it("read plain decimals and whole numbers; drop thousands commas and a leading dollar sign", () => {
    expect(readDecimal("$1,500")).toBe(1500);
    expect(readDecimal("12.5")).toBe(12.5);
    expect(readDecimal(".5")).toBe(0.5);
    expect(readDecimal("")).toBeNull();
    expect(readDecimal("-96.7970", { signed: true })).toBe(-96.797);
    expect(readWhole("12,000")).toBe(12000);
    for (const bad of ["0x10", "1e3", "Infinity", "12abc", "--5", "1.2.3"]) expect(readDecimal(bad, { signed: true }), bad).toBeNaN();
    expect(readDecimal("-5")).toBeNaN(); // unsigned unless asked
    for (const bad of ["1.5", "0x5", "1e2", "-3"]) expect(readWhole(bad), bad).toBeNaN();
  });

  const deal = { vehicleId: "", rate: "1500", fuelSurcharge: "", loadedMiles: "800", emptyToPickup: "0", emptyHome: "0" };
  const edit = (patch: Partial<LoadEditValues>): LoadEditValues => ({
    brokerName: "Acme",
    brokerMc: "",
    brokerPhone: "",
    brokerEmail: "",
    loadNumber: "A-1",
    poNumber: "",
    trailer: "",
    weightLbs: "",
    lengthFt: "",
    widthFt: "",
    heightIn: "",
    hazmat: "",
    liftgate: false,
    ramp: false,
    palletJack: false,
    payTermsDays: "",
    notes: "",
    stops: [
      { id: "s1", role: "pickup", address: "Dallas, TX", facility: "", earliest: "2026-10-30T08:00", latest: "", refs: "", contactName: "", contactPhone: "", notes: "" },
      { id: "s2", role: "delivery", address: "Memphis, TN", facility: "", earliest: "2026-10-31T08:00", latest: "", refs: "", contactName: "", contactPhone: "", notes: "" }
    ],
    ...patch
  });

  it("the load edit: a rate of 0x10 is a field error, $1,500 saves 1500, a reefer can be set below zero", () => {
    const hex = validateLoadEdit(edit({ deal: { ...deal, rate: "0x10" } }));
    expect(hex.ok).toBe(false);
    if (!hex.ok) expect(hex.errors["deal.rate"]).toMatch(/^The rate: a number/);
    const ok = validateLoadEdit(edit({ deal: { ...deal, rate: "$1,500" }, reeferSetTempF: "-10" }));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.deal?.rate).toBe(1500);
    const exp = validateLoadEdit(edit({ weightLbs: "4e4" }));
    expect(exp.ok).toBe(false);
  });

  it("the trip forms: minutes are whole digits, money is dollars and cents", () => {
    const start = validateStart({ arrivedAt: "2026-10-30T08:00", waitMinutes: "1e2", seal: "" }, Date.parse("2026-10-30T20:00:00Z"));
    expect(start.ok).toBe(false);
    if (!start.ok) expect(start.errors.waitMinutes).toMatch(/Whole minutes/);
    const money = validateExpenses({ fuel: "$1,250.50", tolls: "0x10", misc: "" });
    expect(money.ok).toBe(false);
    if (!money.ok) expect(Object.keys(money.errors)).toEqual(["tolls"]);
  });

  it("a claim's pieces are whole digits", () => {
    const now = new Date("2027-03-10T12:00:00Z");
    expect(validateClaimCreate({ type: "damage", pieces: "0x5" }, now)).toMatchObject({ ok: false, error: expect.stringMatching(/^Pieces/) });
    expect(validateClaimCreate({ type: "damage", pieces: "5", amount: "$1,200.00" }, now)).toMatchObject({ ok: true, value: { pieces: 5, amount: 1200 } });
  });

  it("a handoff: a pin that is not two plain numbers is refused, and the form reader no longer takes hex (actions.ts numField)", () => {
    const drop = { type: "drop_and_hook", reason: "hos_limit", outgoingNext: "off_duty", locationName: null, lat: Number.NaN, lng: Number.NaN };
    expect(dropProblems(drop as never).map((p) => p.message)).toContain("A pin is two plain numbers, for example 32.7767 and -96.7970.");
    const actions = fs.readFileSync(path.join(__dirname, "..", "src", "app", "(desk)", "actions.ts"), "utf8");
    expect(actions).toContain("const numField = (f: FormData, k: string): number | null => readDecimal(field(f, k), { signed: true });");
    expect(actions).toContain('rate: readDecimal(field(f, "rate")) ?? Number.NaN');
  });

  it("parsePayRate accepts positive plain decimals and refuses hex, exponent, zero or negative rates (DQ review m7/m12)", () => {
    expect(parsePayRate("0.62")).toBe(0.62);
    expect(parsePayRate("$0.62")).toBe(0.62);
    expect(parsePayRate("1,500")).toBe(1500);
    for (const bad of ["0x10", "1e3", "Infinity", "0", "-0.5", "", "abc", null, undefined]) {
      expect(parsePayRate(bad), String(bad)).toBeNull();
    }
  });
});
