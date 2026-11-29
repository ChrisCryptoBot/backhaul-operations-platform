import { describe, expect, test } from "vitest";
import { advanceLabel, CARRIED_METHOD, deductionLines, proposeAdvances, validateAdvance, type AdvanceRecord } from "../src/lib/deductions";
import { buildJournal } from "../src/lib/journal";
import { computeStatement, employeeBlockers, rowsTotalCents, statementFingerprint, statementRows, type SettlementLoad } from "../src/lib/settlement";
import { nonCashLabel, statementPayBadge } from "../src/lib/statement-pay";

/** Settlements plan 2.1 and 2.2: statements that come to nothing or less. */
const load = (rate: number): SettlementLoad => ({ loadId: "l1", loadNumber: "L-1", origin: "A", destination: "B", deliveredAt: "2026-10-06T12:00:00Z", loadedMiles: 800, payKind: "flat", payRate: rate, rateConTotal: 2000, assignedHours: null, brokerStatus: "paid" });
const carried = (amountCents: number, over: Partial<AdvanceRecord> = {}): AdvanceRecord => ({ id: "adv", amountCents, repayCents: amountCents, givenOn: "2026-11-29", method: CARRIED_METHOD, active: true, note: "ST-0042", ...over });
const owed = (c: number) => ({ takenByRule: {}, escrowHeldCents: 0, owedByAdvance: { adv: c } });
const take = (a: AdvanceRecord, owedCents: number, end = "2026-11-08") => deductionLines(proposeAdvances([a], owed(owedCents), end), { skips: {}, release: null }, 0).lines;

describe("a company driver's statement", () => {
  const st = (rate: number, adj: string | null, over: object = {}) => computeStatement({ loads: [load(rate)], hours: {}, adjustments: adj ? [{ label: "Damage", amount: adj }] : [], workerType: "employee", ...over });

  test("cannot come to nothing or less, or to wages below zero; a contractor's can", () => {
    expect(st(800, "-900").blockers).toEqual([expect.stringContaining("cannot come to nothing or less")]);
    expect(st(800, "-800").blockers).toEqual([expect.stringContaining("cannot come to nothing or less")]);
    // A receipt paid back lifts the total above zero, but the wages are still below it.
    expect(st(100, "-120", { reimbursements: [{ receiptId: "r", label: "Lumper", amount: 50 }] }).blockers).toEqual([expect.stringContaining("wages cannot come to less than zero")]);
    expect(st(800, "-799").blockers).toEqual([]);
    const c = computeStatement({ loads: [load(800)], hours: {}, adjustments: [{ label: "Damage", amount: "-900" }], workerType: "contractor" });
    expect(c).toMatchObject({ blockers: [], total: -100, needsConfirm: true });
  });

  test("receipts alone are payable: no wages, but nothing below zero", () => {
    expect(employeeBlockers([{ kind: "reimbursement", amount: 40 }])).toEqual([]);
  });

  test("a load with no hours yet is asked for first, not called below zero", () => {
    const s = computeStatement({ loads: [{ ...load(20), payKind: "hourly" }], hours: {}, adjustments: [], workerType: "employee" });
    expect(s.blockers).toEqual(["Enter the hours for L-1."]);
  });
});

describe("a shortfall carried forward (Q-E)", () => {
  test("is owed whatever the draft's period, in full, and named by the statement it came from", () => {
    const [o] = proposeAdvances([carried(12000)], owed(12000), "2026-11-08");
    expect(o).toMatchObject({ proposedCents: 12000, capToPay: true, label: "Carried forward from ST-0042, $120.00, Nov 29, 2026" });
    expect(proposeAdvances([carried(12000, { method: "cash" })], owed(12000), "2026-11-08")).toEqual([]);
    expect(advanceLabel({ amountCents: 5000, givenOn: "2026-10-03", method: "cash" })).toBe("Advance of $50.00, Oct 3, 2026 (cash)");
  });

  test("takes all the pay covers and no more, so it never takes a second statement below zero", () => {
    const enough = computeStatement({ loads: [load(500)], hours: {}, adjustments: [], deductions: take(carried(12000), 12000) });
    expect(enough).toMatchObject({ total: 380, deductionsTotal: -120, needsConfirm: false });
    const short = computeStatement({ loads: [load(100)], hours: {}, adjustments: [], deductions: take(carried(12000), 12000) });
    expect(short).toMatchObject({ total: 0, deductionsTotal: -100, needsConfirm: false });
    expect(rowsTotalCents(statementRows(short))).toBe(0);
    // Nothing left after the other deductions: not on the statement, and the statement is below zero only by its own deductions.
    const lease = { deductionId: "d", advanceId: null, kind: "deduction" as const, label: "Lease", basis: null, amount: -300 };
    const none = computeStatement({ loads: [load(100)], hours: {}, adjustments: [], deductions: [lease, ...take(carried(12000), 12000)] });
    expect(none.deductions).toEqual([lease]);
    expect(none.total).toBe(-200);
  });

  test("leaves receipts paid back alone: they are the driver's own money", () => {
    const st = computeStatement({ loads: [load(50)], hours: {}, adjustments: [], reimbursements: [{ receiptId: "r", label: "Lumper", amount: 40 }], deductions: take(carried(12000), 12000) });
    expect(st).toMatchObject({ total: 40, deductionsTotal: -50 });
  });

  test("two of them share what is there, oldest first", () => {
    const lines = [...take(carried(6000), 6000), { ...take(carried(6000), 6000)[0]!, advanceId: "adv2" }];
    const st = computeStatement({ loads: [load(100)], hours: {}, adjustments: [], deductions: lines });
    expect(st.deductions.map((d) => [d.advanceId, d.amount])).toEqual([["adv", -60], ["adv2", -40]]);
  });

  test("cannot be recorded by hand", () => {
    expect(validateAdvance({ amount: "50", repay: "50", givenOn: "2026-11-01", method: CARRIED_METHOD, note: "" }, "2026-11-29")).toMatchObject({ ok: false, errors: { method: expect.any(String) } });
  });
});

describe("the books", () => {
  const at = new Date("2026-11-29T18:00:00Z");
  const s = { id: "s1", number: "ST-0042", driver: "Ann", workerType: "contractor", finalizedAt: at, total: -12000, rows: [{ kind: "load", amount: 80000 }, { kind: "fuel", amount: -92000 }], paidAt: at, paidMethod: "carried_forward" };
  const net = (entries: ReturnType<typeof buildJournal>["entries"], key: string) => entries.flatMap((e) => e.lines).filter((l) => l.key === key).reduce((n, l) => n + l.debit - l.credit, 0);

  test("a carried statement books no cash: the shortfall leaves Accounts Payable for Driver Advances, whatever the driver is classified as since", () => {
    for (const workerType of ["contractor", "employee"]) {
      const out = buildJournal({ invoices: [], settlements: [s], fuel: [], advances: [{ id: "a1", driver: "Ann", workerType, givenOn: "2026-11-29", method: CARRIED_METHOD, amount: 12000, label: "Carried forward" }] }, { zone: "America/Chicago" });
      expect(out.problems).toEqual([]);
      expect(out.entries.some((e) => e.source === "settlement_paid")).toBe(false);
      expect([net(out.entries, "cash"), net(out.entries, "accounts_payable"), net(out.entries, "driver_advances")]).toEqual([0, 0, 12000]);
    }
  });

  test("the words: never 'Paid'", () => {
    expect(statementPayBadge({ paidAt: at, paidMethod: "carried_forward", payrollSentAt: null, payrollReference: null })).toMatchObject({ label: "Carried forward" });
    expect(statementPayBadge({ paidAt: at, paidMethod: "settled_zero", payrollSentAt: null, payrollReference: null })).toMatchObject({ label: "Settled ($0.00)" });
    expect(nonCashLabel("check")).toBeNull();
  });
});

describe("two fuel refunds with the same words (settlements plan 2.4)", () => {
  test("are told apart by the purchase, so swapping one for the other is seen", () => {
    const st = (fuelId: string) => computeStatement({ loads: [load(100)], hours: {}, adjustments: [], fuelRefunds: [{ fuelId, label: "Fuel card refund, 2026-10-03", amount: 40 }] });
    expect(statementFingerprint(st("f1"))).not.toBe(statementFingerprint(st("f2")));
  });
});
