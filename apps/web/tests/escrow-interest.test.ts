import { describe, expect, test } from "vitest";
import { escrowAccounting } from "../src/lib/deductions";
import { accrue, interestDue, missingRateText, parseInterestRate, quarterBounds, quarterLabel, quarterOf, rateText, recentInterestQuarters } from "../src/lib/escrow-interest";
import { classifyLine, tallyLines } from "../src/lib/form1099";
import { statementPostings } from "../src/lib/journal";
import { computeStatement, payNote, payrollParts, rowsTotalCents, statementFingerprint, statementRows, type SettlementLoad } from "../src/lib/settlement";

/** Settlements plan 3.2 (49 CFR 376.12(k)(5)): interest on the escrow held, worked by the day. */
const held2000 = [{ day: "2026-06-01", cents: 200_000 }];
const due = (over: Partial<Parameters<typeof interestDue>[0]> = {}) => interestDue({ entries: held2000, rates: new Map([["2026-Q3", 5000]]), claims: [], today: "2026-10-05", closing: false, ...over });

describe("quarters and rates", () => {
  test("calendar quarters, their ends, and the ones before a day", () => {
    expect(["2026-01-01", "2026-03-31", "2026-04-01", "2026-09-30", "2026-12-31"].map(quarterOf)).toEqual(["2026-Q1", "2026-Q1", "2026-Q2", "2026-Q3", "2026-Q4"]);
    expect(quarterBounds("2028-Q1")).toEqual({ start: "2028-01-01", end: "2028-03-31" });
    expect(quarterBounds("2026-Q4")).toEqual({ start: "2026-10-01", end: "2026-12-31" });
    expect(recentInterestQuarters("2026-11-29", 5)).toEqual(["2026-Q4", "2026-Q3", "2026-Q2", "2026-Q1", "2025-Q4"]);
    expect(quarterLabel("2026-Q3")).toBe("Q3 2026");
  });

  test("a rate is a percent to three places, above 0 and at most 25", () => {
    expect(["5", "5.00", "4.875%", "0.5", " 3.9 % "].map(parseInterestRate)).toEqual([5000, 5000, 4875, 500, 3900]);
    for (const bad of ["", "0", "0.000", "-1", "25.001", "50", "5.0001", "5,2", "abc", "1e2"]) expect(parseInterestRate(bad), bad).toBeNull();
    expect([5000, 4875, 4870].map(rateText)).toEqual(["5.00%", "4.875%", "4.87%"]);
  });
});

describe("what the fund earns", () => {
  test("$2,000 held all of Q3 at 5.00% earns $25.21", () => {
    expect(accrue(held2000, "2026-07-01", "2026-09-30", 5000)).toMatchObject({ cents: 2521, averageCents: 200_000, days: 92 });
  });

  test("each day earns on what was held at its end: added and released part-way count from their day", () => {
    // 10 days: $100 for days 1 to 4, $300 for days 5 to 8, $0 for days 9 and 10.
    const e = [{ day: "2026-06-30", cents: 10_000 }, { day: "2026-07-05", cents: 20_000 }, { day: "2026-07-09", cents: -30_000 }];
    const a = accrue(e, "2026-07-01", "2026-07-10", 10_000);
    expect(a.dayCents).toBe(4 * 10_000 + 4 * 30_000);
    expect(a.averageCents).toBe(16_000);
    // Day by day, the slow way, for every span of it.
    for (let to = 1; to <= 10; to++) {
      let slow = 0;
      for (let d = 1; d <= to; d++) slow += e.reduce((n, x) => (x.day <= `2026-07-${String(d).padStart(2, "0")}` ? n + x.cents : n), 0);
      expect(accrue(e, "2026-07-01", `2026-07-${String(to).padStart(2, "0")}`, 10_000).dayCents).toBe(slow);
    }
  });

  test("two moves on one day, one on the first day, and one on the last", () => {
    const e = [{ day: "2026-07-01", cents: 100 }, { day: "2026-07-01", cents: 200 }, { day: "2026-07-03", cents: 50 }];
    expect(accrue(e, "2026-07-01", "2026-07-03", 5000).dayCents).toBe(300 + 300 + 350);
  });

  test("a day held below nothing earns nothing, and takes nothing from the others", () => {
    expect(accrue([{ day: "2026-07-01", cents: -500 }, { day: "2026-07-03", cents: 1500 }], "2026-07-01", "2026-07-04", 5000).dayCents).toBe(2000);
  });
});

describe("what a driver is owed", () => {
  test("a quarter that has ended, once, with the words for it", () => {
    const d = due({ entries: [{ day: "2026-07-01", cents: 200_000 }] });
    expect(d).toEqual({ lines: [{ deductionId: null, advanceId: null, kind: "escrow_interest", label: "Escrow interest, Q3 2026", basis: "5.00% a year on an average of $2,000.00, Jul 1 to Sep 30", amount: 25.21, interest: { quarter: "2026-Q3", from: "2026-07-01", through: "2026-09-30" } }], missing: [] });
    expect(due({ entries: [{ day: "2026-07-01", cents: 200_000 }], claims: [{ quarter: "2026-Q3", from: "2026-07-01", through: "2026-09-30" }] }).lines).toEqual([]);
  });

  test("the quarter under way is not due until it ends, or the lease does: then it is, to the day", () => {
    const rates = new Map([["2026-Q2", 5000], ["2026-Q3", 5000], ["2026-Q4", 4000]]);
    expect(due({ rates }).lines.map((l) => l.interest)).toEqual([{ quarter: "2026-Q2", from: "2026-04-01", through: "2026-06-30" }, { quarter: "2026-Q3", from: "2026-07-01", through: "2026-09-30" }]);
    const closing = due({ rates, closing: true });
    expect(closing.lines.at(-1)).toMatchObject({ amount: 1.1, interest: { quarter: "2026-Q4", from: "2026-10-01", through: "2026-10-05" } });
    // Paid to the 5th and held a while longer: the rest of the quarter from the 6th, never the first days again.
    const rest = due({ rates, closing: true, today: "2026-10-20", claims: [...closing.lines.map((l) => l.interest)] });
    expect(rest.lines.map((l) => l.interest)).toEqual([{ quarter: "2026-Q4", from: "2026-10-06", through: "2026-10-20" }]);
    expect(due({ rates, closing: true, claims: closing.lines.map((l) => l.interest) }).lines).toEqual([]);
  });

  test("a quarter with no rate is said, never guessed; one with nothing held is neither", () => {
    const d = due({ rates: new Map() });
    expect(d).toEqual({ lines: [], missing: ["2026-Q2", "2026-Q3"] });
    expect(missingRateText(d.missing)).toContain("Q2 2026, Q3 2026");
    expect(missingRateText([])).toBeNull();
    expect(due({ rates: new Map(), entries: [{ day: "2026-01-05", cents: 500 }, { day: "2026-01-05", cents: -500 }] })).toEqual({ lines: [], missing: [] });
    expect(due({ entries: [] })).toEqual({ lines: [], missing: [] });
  });

  test("no further back than a rate can be entered for: an older quarter could never be paid", () => {
    expect(due({ entries: [{ day: "2020-01-01", cents: 1000 }], rates: new Map(), today: "2026-11-29" }).missing).toEqual(["2025-Q1", "2025-Q2", "2025-Q3", "2025-Q4", "2026-Q1", "2026-Q2", "2026-Q3"]);
  });

  test("over a year end the quarters keep their order", () => {
    expect(due({ entries: [{ day: "2025-11-01", cents: 1000 }], rates: new Map(), today: "2026-04-02" }).missing).toEqual(["2025-Q4", "2026-Q1"]);
  });
});

describe("on a statement", () => {
  const load: SettlementLoad = { loadId: "l1", loadNumber: "L-1", origin: "A", destination: "B", deliveredAt: "2026-10-01T12:00:00Z", loadedMiles: 800, payKind: "flat", payRate: 800, rateConTotal: 2000, assignedHours: null, brokerStatus: "paid" };
  const lines = due({ entries: [{ day: "2026-07-01", cents: 200_000 }] }).lines;
  const st = computeStatement({ loads: [load], hours: {}, adjustments: [], deductions: lines });

  test("it is paid, as its own row, and the rows still come to the total", () => {
    expect(st.total).toBe(825.21);
    const rows = statementRows(st);
    expect(rows.map((r) => [r.kind, r.amount])).toEqual([["load", 800], ["escrow_interest", 25.21]]);
    expect(rowsTotalCents(rows)).toBe(82521);
    expect(payNote(st)).toContain("interest on the escrow held");
    // Alone, it is a statement too.
    expect(computeStatement({ loads: [], hours: {}, adjustments: [], deductions: lines }).blockers).toEqual([]);
  });

  test("it is not pay: not wages to payroll, not box 1; the books call it the fleet's interest cost", () => {
    const rows = statementRows(st);
    expect(payrollParts(rows)).toEqual({ wagesCents: 80000, reimbursementCents: 0, otherCents: 2521 });
    expect(classifyLine("escrow_interest", 2521)).toBe("pass");
    expect(tallyLines(rows.map((r) => ({ kind: r.kind, cents: Math.round(r.amount * 100) })))).toMatchObject({ grossCents: 80000, netCents: 82521, unknownKinds: [] });
    expect(statementPostings({ number: "ST-1", total: 82521, rows: rows.map((r) => ({ kind: r.kind, amount: Math.round(r.amount * 100) })) })).toEqual({ postings: [["driver_pay_1099", 80000], ["escrow_interest_expense", 2521], ["accounts_payable", -82521]], net: 82521 });
  });

  test("a shortfall carried forward leaves it alone, and the fund's accounting does not count it", () => {
    const carried = { deductionId: null, advanceId: "a", kind: "advance_repaid" as const, label: "Carried forward", basis: null, amount: -5000, capToPay: true as const };
    expect(computeStatement({ loads: [load], hours: {}, adjustments: [], deductions: [carried, ...lines] })).toMatchObject({ total: 25.21, deductionsTotal: -774.79 });
    expect(escrowAccounting(lines, 200_000)).toEqual({ beforeCents: 200_000, heldCents: 0, releasedCents: 0, afterCents: 200_000 });
  });

  test("two quarters that earned the same are told apart", () => {
    const other = [{ ...lines[0]!, label: "Escrow interest, Q2 2026" }];
    expect(statementFingerprint(st)).not.toBe(statementFingerprint(computeStatement({ loads: [load], hours: {}, adjustments: [], deductions: other })));
  });

  test("a missing rate is a caution, not a stop", () => {
    const s = computeStatement({ loads: [load], hours: {}, adjustments: [], notes: [missingRateText(["2026-Q3"])!] });
    expect(s.cautions.some((c) => c.includes("no rate is entered"))).toBe(true);
    expect(s.blockers).toEqual([]);
  });
});
