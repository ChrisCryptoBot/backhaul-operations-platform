import { describe, expect, test } from "vitest";
import { driverSafeStatement, payLines } from "../src/lib/driver-pay";
import { checkPayItems, coversText, coversWords, DEFAULT_PAY_ITEMS, openSuggestions, parseCovers, resolveCovers, resolvePayItems, suggestExtras, typedStart } from "../src/lib/pay-items";
import { computeStatement, estimatedPay, percentBase, statementFingerprint, type SettlementLoad } from "../src/lib/settlement";
import { unpaidAge } from "../src/lib/statement-pay";

/** Settlements plan 4.4 to 4.7: hours on an estimate, what a percent covers, the extras a load earned, and where a contractor's days run from. */
const load = (o: Partial<SettlementLoad> = {}): SettlementLoad => ({ loadId: "l1", loadNumber: "L-1", origin: "A", destination: "B", deliveredAt: "2026-11-18T12:00:00Z", loadedMiles: 500, payKind: "percent", payRate: 25, rateConTotal: 2000, assignedHours: null, brokerStatus: "paid", ...o });
const make = (loads: SettlementLoad[], workerType: "contractor" | "employee" = "contractor", o: object = {}) => computeStatement({ loads, hours: {}, adjustments: [], workerType, ...o });

describe("hours on an estimate (4.4)", () => {
  const hourly = load({ payKind: "hourly", payRate: 25, assignedHours: 8 });
  test("a company driver is never paid the estimate; typed hours pay", () => {
    const st = make([hourly], "employee");
    expect(st.blockers).toEqual(["Enter the hours for L-1. A company driver is paid for the hours worked, not the estimate."]);
    expect(st.lines[0]!.amount).toBeNull();
    expect(make([hourly], "employee", { hours: { l1: "9.5" } })).toMatchObject({ total: 237.5, blockers: [], needsEstimateOk: false });
  });
  test("a contractor's says so and needs a person; typed, it does not; with no estimate it is asked for", () => {
    const st = make([hourly]);
    expect(st).toMatchObject({ total: 200, blockers: [], needsEstimateOk: true });
    expect(st.lines[0]).toMatchObject({ estimated: true, basis: expect.stringContaining("(estimated)") });
    expect(st.cautions.join(" ")).toContain("L-1: estimated hours, not entered");
    expect(make([hourly], "contractor", { hours: { l1: "8" } })).toMatchObject({ total: 200, needsEstimateOk: false, cautions: [] });
    expect(make([load({ payKind: "hourly", payRate: 25 })]).blockers).toEqual(["Enter the hours for L-1."]);
  });
  test("the owed figure: a contractor's estimate counts, a company driver's does not", () => {
    expect([estimatedPay(hourly, "contractor"), estimatedPay(hourly, "employee")]).toEqual([200, null]);
  });
});

describe("what a percent covers (Q-B)", () => {
  const charges = [{ kind: "detention" as const, amount: 300 }, { kind: "lumper" as const, amount: 100.1 }];
  test("nothing ticked: the rate and the fuel surcharge, as before", () => {
    expect(make([load({ charges })]).lines[0]).toMatchObject({ amount: 500, basis: "25% of $2,000.00" });
  });
  test("the driver's agreement, or the line's own ticks over it, down to none", () => {
    const l = load({ charges, covers: ["detention"] });
    expect(make([l]).lines[0]).toMatchObject({ amount: 575, basis: "25% of $2,300.00 (with detention)", percentOf: 2300 });
    expect(make([l], "contractor", { percent: { l1: ["detention", "lumper"] } }).lines[0]!.amount).toBe(600.03);
    expect(make([l], "contractor", { percent: { l1: [] } }).lines[0]!.amount).toBe(500);
    expect(statementFingerprint(make([l]))).not.toBe(statementFingerprint(make([l], "contractor", { percent: { l1: [] } })));
    expect(percentBase(l, ["detention"])).toBe(2300);
    expect(estimatedPay(l, "contractor")).toBe(575);
  });
  test("the same charge in the percent and on a line of its own is said; it stops nothing", () => {
    const over = { adjustments: [{ label: "", amount: "75", type: "detention", loadId: "l1" }], adjustmentLoads: [{ loadId: "l1", loadNumber: "L-1", what: "delivered" }] };
    const st = make([load({ charges, covers: ["detention"] })], "contractor", over);
    expect(st.cautions).toEqual(["L-1: detention is in the percent and on a line of its own, so it is paid twice."]);
    expect(st.blockers).toEqual([]);
    expect(make([load({ charges })], "contractor", over).cautions).toEqual([]);
    expect(make([load({ covers: ["detention"] })], "contractor", over).cautions).toEqual([]);
  });
  test("not invoiced yet: said, and only where something is covered", () => {
    const l = load({ covers: ["detention"], brokerStatus: "not_invoiced" });
    expect(make([l]).cautions.join(" ")).toContain("not invoiced yet");
    expect(make([{ ...l, covers: [] }]).cautions.join(" ")).not.toContain("not invoiced yet");
  });
  test("the phone never says the total, or that anything was with it, unless the driver's figures are on", () => {
    const st = make([load({ charges, covers: ["detention"] })]);
    expect(JSON.stringify(payLines(st))).not.toContain("2,300");
    expect(driverSafeStatement(st).lines[0]!.basis).toBe("Your share of the load");
    expect(payLines(st, "America/Chicago", true)[0]!.detail).toContain("25% of $2,300.00 (with detention)");
  });
  test("stored and said", () => {
    expect(parseCovers("lumper,nonsense,detention")).toEqual(["detention", "lumper"]);
    expect([coversText(["lumper", "detention"]), coversWords([]), coversWords(["detention", "layover"])]).toEqual(["detention,lumper", "the rate and the fuel surcharge", "the rate, the fuel surcharge, detention and layover"]);
    expect([resolveCovers(null, "detention"), resolveCovers("", "detention"), resolveCovers("lumper", "detention")]).toEqual([["detention"], [], ["lumper"]]);
  });
});

describe("no proof of delivery (4.6)", () => {
  test("is said on the draft", () => {
    expect(make([load({ noPod: true })]).cautions.join(" ")).toContain("1 of these loads was delivered with no proof of delivery");
  });
  test("a contractor's days run from the papers; a company driver's from the finalize", () => {
    const now = new Date("2026-11-29T12:00:00Z");
    expect(unpaidAge("2026-11-28T00:00:00Z", now, "contractor", "2026-11-09T00:00:00Z")!.days).toBe(20);
    expect(unpaidAge("2026-11-28T00:00:00Z", now, "employee", "2026-11-09T00:00:00Z")!.days).toBe(1);
    expect(unpaidAge("2026-11-28T00:00:00Z", now, "contractor", null)!.days).toBe(1);
  });
});

describe("the extras a load earned (4.7)", () => {
  const l = { loadId: "l1", loadNumber: "L-1", stops: [{ waitMinutes: 270 }, { waitMinutes: 90 }], layover: false };
  test("a 4 h 30 min wait suggests 2.5 hours of detention; each stop has its own free time", () => {
    expect(suggestExtras(l, DEFAULT_PAY_ITEMS)).toEqual([{ key: "l1:detention", loadId: "l1", loadNumber: "L-1", type: "detention", amount: 87.5, note: "2.5 h × $35.00", text: "Detention 2.5 h × $35.00 = $87.50" }]);
    expect(suggestExtras({ ...l, stops: [{ waitMinutes: 100 }, { waitMinutes: 100 }] }, DEFAULT_PAY_ITEMS)).toEqual([]);
  });
  test("a layover, and the stops past the first and the last; a zero rate is never suggested", () => {
    const four = { ...l, stops: [0, 1, 2, 3].map(() => ({ waitMinutes: null })), layover: true };
    expect(suggestExtras(four, DEFAULT_PAY_ITEMS).map((s) => [s.type, s.amount])).toEqual([["layover", 125], ["extra_stop", 80]]);
    expect(suggestExtras(four, resolvePayItems([{ item: "layover", amountCents: 0, afterMinutes: null }])).map((s) => s.type)).toEqual(["extra_stop"]);
  });
  test("not offered once it is on the draft, where the percent takes it in, on an hourly load, or for a load not on it", () => {
    const all = suggestExtras(l, DEFAULT_PAY_ITEMS);
    const line = { loadId: "l1", hourly: false, covers: [] as never[] };
    expect(openSuggestions(all, [line], [])).toHaveLength(1);
    expect(openSuggestions(all, [line], [{ type: "detention", loadId: "l1" }])).toEqual([]);
    expect(openSuggestions(all, [line], [{ type: "detention", loadId: "l2" }])).toHaveLength(1);
    expect(openSuggestions(all, [{ ...line, covers: ["detention"] }], [])).toEqual([]);
    expect(openSuggestions(all, [{ ...line, hourly: true }], [])).toEqual([]);
    expect(openSuggestions(all, [], [])).toEqual([]);
  });
  test("a type picked by hand starts at the fleet's rate", () => {
    expect([typedStart("tarp", DEFAULT_PAY_ITEMS), typedStart("detention", DEFAULT_PAY_ITEMS), typedStart("bonus", DEFAULT_PAY_ITEMS)]).toEqual(["50.00", null, null]);
  });
  test("the settings form", () => {
    const form = { detention: { amount: "40", hours: "1.5" }, layover: { amount: "$1,250.5" }, extra_stop: { amount: "0" }, tarp: { amount: "50.00" } };
    expect(checkPayItems(form)).toEqual({ ok: true, rows: [{ item: "detention", amountCents: 4000, afterMinutes: 90 }, { item: "layover", amountCents: 125050, afterMinutes: null }, { item: "extra_stop", amountCents: 0, afterMinutes: null }, { item: "tarp", amountCents: 5000, afterMinutes: null }] });
    expect(checkPayItems({ ...form, detention: { amount: "-4", hours: "25" }, tarp: { amount: "" } })).toMatchObject({ ok: false, errors: { detention: expect.any(String), "detention.hours": expect.any(String), tarp: expect.any(String) } });
    expect(checkPayItems({})).toMatchObject({ ok: false });
  });
});
