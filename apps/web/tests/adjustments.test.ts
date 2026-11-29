import { describe, expect, test } from "vitest";
import { ADJUSTMENT_TYPES, adjustmentProblem, adjustmentText, adjustmentTypesFor, type AdjustmentType } from "../src/lib/adjustments";
import { payLines } from "../src/lib/driver-pay";
import { classifyLine, tallyLines } from "../src/lib/form1099";
import { computeStatement, payrollParts, rowsTotalCents, statementFingerprint, statementOf, statementRows, type AdjustmentInput, type SettlementLoad } from "../src/lib/settlement";
import { ytdFromRows, ytdParts } from "../src/lib/statement-pdf";

/** Settlements plan 4.1: what a typed adjustment is for, and how that counts. */
const load: SettlementLoad = { loadId: "l1", loadNumber: "L-1", origin: "A", destination: "B", deliveredAt: "2026-10-01T12:00:00Z", loadedMiles: 800, payKind: "flat", payRate: 800, rateConTotal: 2000, assignedHours: null, brokerStatus: "paid" };
const loads = [{ loadId: "l1", loadNumber: "L-1", what: "delivered" }, { loadId: "l2", loadNumber: "L-1042", what: "TONU" }];
const make = (adjustments: AdjustmentInput[], workerType: "contractor" | "employee" = "contractor") => computeStatement({ loads: [load], hours: {}, adjustments, workerType, adjustmentLoads: loads });

describe("the types", () => {
  test("each has one sign: pay is typed plus, what comes off minus, a correction either way", () => {
    const sign = (t: AdjustmentType, w: "contractor" | "employee") => [adjustmentProblem(t, 10, w) == null, adjustmentProblem(t, -10, w) == null];
    for (const t of ["bonus", "detention", "layover", "extra_stop", "tarp", "breakdown", "tonu"] as const) for (const w of ["contractor", "employee"] as const) expect([t, w, sign(t, w)]).toEqual([t, w, [true, false]]);
    expect(sign("chargeback", "contractor")).toEqual([false, true]);
    expect(sign("post_tax_deduction", "employee")).toEqual([false, true]);
    for (const [t, w] of [["correction", "contractor"], ["other", "contractor"], ["wage_correction", "employee"]] as const) expect([t, sign(t, w)]).toEqual([t, [true, true]]);
  });

  test("a company driver has no chargeback, and their pay is lowered only as a wage correction or a post-tax deduction; a contractor has neither of those", () => {
    expect(adjustmentProblem("chargeback", -10, "employee")).toContain("cannot carry");
    expect(adjustmentProblem("correction", -10, "employee")).toContain("cannot carry");
    expect(adjustmentProblem("other", -10, "employee")).toContain("Wage correction");
    for (const t of ["wage_correction", "post_tax_deduction"] as const) expect(adjustmentProblem(t, -10, "contractor")).toContain("company driver");
    const keys = (w: "contractor" | "employee") => adjustmentTypesFor(w).map((d) => d.key);
    expect(keys("employee")).not.toContain("chargeback");
    expect(keys("contractor")).not.toContain("post_tax_deduction");
    expect(new Set([...keys("employee"), ...keys("contractor")])).toEqual(new Set(ADJUSTMENT_TYPES.map((t) => t.key)));
  });

  test("the words on a sheet", () => {
    expect(adjustmentText({ label: "Damage" })).toBe("Damage");
    expect(adjustmentText({ label: "Detention", type: "detention", loadNumber: "L-1042" })).toBe("Detention · L-1042");
    expect(adjustmentText({ label: "second dock", type: "detention", loadNumber: "L-1042" })).toBe("Detention · L-1042: second dock");
    expect(adjustmentText({ label: "safety", type: "bonus" })).toBe("Bonus: safety");
  });
});

describe("on a statement", () => {
  test("a type and a load are kept on the line and its row; the rows still come to the total", () => {
    const st = make([{ label: "", amount: "75", type: "detention", loadId: "l2" }, { label: "Dented door", amount: "-200", type: "chargeback" }]);
    expect(st.errors).toEqual({});
    expect(st.adjustments).toEqual([{ label: "Detention", amount: 75, type: "detention", loadId: "l2", loadNumber: "L-1042" }, { label: "Dented door", amount: -200, type: "chargeback" }]);
    const rows = statementRows(st);
    expect(rows.slice(1).map((r) => [r.kind, r.label, r.amount, r.adjustmentType, r.loadId, r.loadNumber])).toEqual([["adjustment", "Detention", 75, "detention", "l2", "L-1042"], ["adjustment", "Dented door", -200, "chargeback", null, null]]);
    expect(rowsTotalCents(rows)).toBe(67500);
    // Frozen and read back, the rows are the same.
    expect(statementRows(statementOf(st.lines, st.adjustments))).toEqual(rows);
  });

  test("a wrong sign, a type that is not theirs, a load that is not offered, and Other with no words are marked", () => {
    expect(make([{ label: "", amount: "-75", type: "detention" }]).errors).toHaveProperty("adj0.type");
    expect(make([{ label: "x", amount: "-75", type: "chargeback" }], "employee").errors).toHaveProperty("adj0.type");
    expect(make([{ label: "", amount: "75", type: "detention", loadId: "elsewhere" }]).errors).toHaveProperty("adj0.load");
    expect(make([{ label: "", amount: "75", type: "other" }]).errors).toHaveProperty("adj0.label");
    expect(make([{ label: "", amount: "", type: "other" }]).errors).toEqual({});
  });

  test("one typed before there were types is exactly as it was", () => {
    const st = make([{ label: "Advance", amount: "-100" }]);
    expect(st.adjustments).toEqual([{ label: "Advance", amount: -100 }]);
    expect(statementRows(st)[1]).toMatchObject({ adjustmentType: null, loadId: null });
    expect(make([{ label: "Damage", amount: "-100" }], "employee").errors).toEqual({});
  });

  test("the fingerprint sees a type or a load swapped for another at the same amount", () => {
    const f = (o: Partial<AdjustmentInput>) => statementFingerprint(make([{ label: "x", amount: "75", type: "detention", loadId: "l1", ...o }]));
    expect(new Set([f({}), f({ type: "layover" }), f({ loadId: "l2" }), f({ loadId: undefined })]).size).toBe(4);
  });

  test("the phone says what it is, and for which load", () => {
    const st = make([{ label: "", amount: "75", type: "detention", loadId: "l2" }]);
    expect(payLines(st)[1]).toEqual({ kind: "adjustment", label: "Detention", detail: "Detention", amount_cents: 7500, load_number: "L-1042" });
  });
});

describe("how it counts", () => {
  test("1099 box 1: a chargeback and an untyped negative leave gross alone; a correction of pay lowers it", () => {
    expect([classifyLine("adjustment", -200, "chargeback"), classifyLine("adjustment", -200, null), classifyLine("adjustment", -200, "other"), classifyLine("adjustment", -200, "correction"), classifyLine("adjustment", 200, "detention")]).toEqual(["off", "off", "off", "gross", "gross"]);
    const t = (type: string | null) => tallyLines([{ kind: "load", cents: 80000 }, { kind: "adjustment", cents: -20000, adjustmentType: type }]);
    expect([t("chargeback").grossCents, t(null).grossCents, t("correction").grossCents]).toEqual([80000, 80000, 60000]);
    for (const type of ["chargeback", "correction", null]) expect(t(type).netCents).toBe(60000);
  });

  test("the year to date counts it the same way and still adds up", () => {
    for (const type of [null, "chargeback", "correction", "detention", "other"]) {
      const y = ytdFromRows(2026, 1, [{ kind: "load", cents: 80000 }, { kind: "adjustment", cents: -20000, adjustmentType: type }]);
      expect([type, y.grossCents, ytdParts(y)]).toEqual([type, type === "correction" ? 60000 : 80000, y.netCents]);
    }
  });

  test("payroll: a wage correction lowers wages, a post-tax deduction does not, and the parts still come to the total (Q11)", () => {
    const rows = statementRows(make([{ label: "", amount: "-50", type: "wage_correction" }, { label: "Uniform", amount: "-30", type: "post_tax_deduction" }], "employee"));
    const p = payrollParts(rows);
    expect(p).toEqual({ wagesCents: 75000, reimbursementCents: 0, otherCents: -3000 });
    expect(p.wagesCents + p.reimbursementCents + p.otherCents).toBe(rowsTotalCents(rows));
    // Wages stop at zero: a correction past it blocks the statement, however much else is on it.
    expect(make([{ label: "", amount: "-900", type: "wage_correction" }], "employee").blockers.some((b) => b.includes("company driver"))).toBe(true);
  });
});
