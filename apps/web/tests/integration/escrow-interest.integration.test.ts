import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { statementFingerprint } from "@/lib/settlement";
import { journalFile } from "@/server/partners/accounting";
import { interestOwed, listEscrowRates, setEscrowRate } from "@/server/tl/escrow-interest";
import { contractor1099, form1099Csv } from "@/server/tl/form1099";
import { finalizeSettlement, getSettlement, listSettlements, markSettlementPaid, startSettlement, voidSettlement } from "@/server/tl/settlement";
import { statementPdfData } from "@/server/tl/statement-pdf";

/**
 * Settlements plan 3.2 on a database: escrow interest is proposed once a quarter has ended and has a rate, paid as a row of the statement, claimed so it is never paid twice, owed again when the
 * statement is voided, booked as the fleet's interest cost, and reported apart from box 1. A company driver is paid none.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/escrow-interest.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "ei-w";
const NOW = new Date("2026-10-05T18:00:00Z");
const at = (d: string, h = 18) => new Date(`${d}T${String(h).padStart(2, "0")}:00:00Z`);
const BLANK = { hours: {}, adjustments: [] };
const WEEK = { start: "2026-09-28", end: "2026-10-04" };

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.driverLedgerEntry.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.load.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("escrow interest", () => {
  let co = "";
  let w2 = "";
  let n = 0;
  const load = (driverId: string, day: string) => prisma.load.create({ data: { workspaceId: W, loadNumber: `EI-${++n}`, status: "completed", completedAt: at(day), quotedRevenue: 2000, loadedMiles: 500, originAddress: "A", destinationAddress: "B", assignment: { create: { driverId, payKind: "flat", payRate: 800, status: "completed" } } } });
  const start = async (driverId: string, week = WEEK, now = NOW) => {
    const s = await startSettlement({ driverId, ...week }, now, W, null);
    if (!s.ok) throw new Error(JSON.stringify(s));
    return s.id;
  };
  /** Escrow put in (or taken out) outside a statement, on a day. */
  const fund = async (driverId: string, dollars: number, when: Date) => {
    const rule = await prisma.driverDeduction.create({ data: { workspaceId: W, driverId, kind: "escrow", label: "Escrow", amount: 100, goal: 5000, active: false } });
    await prisma.driverLedgerEntry.create({ data: { workspaceId: W, driverId, deductionId: rule.id, kind: dollars > 0 ? "escrow" : "escrow_release", label: "Escrow", amount: -dollars, createdAt: when } });
  };
  const rate = (q: string, r: string, now = NOW) => setEscrowRate(q, r, "Pat Admin", now, W);
  const claims = () => prisma.escrowInterestClaim.findMany({ where: { workspaceId: W }, orderBy: { fromOn: "asc" } });

  beforeAll(wipe);
  beforeEach(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "EI desk", plan: "enterprise", timezone: "America/Chicago" } });
    co = (await prisma.driver.create({ data: { workspaceId: W, name: "Carl Contractor", payArrangement: "contractor", tinLast4: "1234", tinStatus: "verified", taxClassification: "individual_sole_prop" } })).id;
    w2 = (await prisma.driver.create({ data: { workspaceId: W, name: "Wanda W2", payArrangement: "company" } })).id;
    await load(co, "2026-09-30");
    await load(w2, "2026-09-30");
  });
  afterAll(wipe);

  test("the rates: an admin's, a quarter that has begun, audited, and fixed once paid at", async () => {
    expect(await rate("2026-Q3", "5")).toEqual({ ok: true, changed: true });
    expect(await rate("2026-Q3", "5.000%")).toEqual({ ok: true, changed: false });
    expect(await rate("2026-Q3", "4.875")).toEqual({ ok: true, changed: true });
    for (const [q, r] of [["2027-Q1", "5"], ["2020-Q1", "5"], ["nope", "5"], ["2026-Q3", "0"], ["2026-Q3", "50"], ["2026-Q3", ""]] as const) expect(await rate(q, r), `${q} ${r}`).toMatchObject({ ok: false });
    expect((await listEscrowRates(W, NOW)).slice(0, 2)).toMatchObject([{ quarter: "2026-Q4", rate: null, used: 0 }, { quarter: "2026-Q3", rate: "4.875", by: "Pat Admin", used: 0 }]);
    expect(await prisma.auditEvent.count({ where: { workspaceId: W, action: "escrow_rate_set" } })).toBe(2);
    // Another fleet's rates are its own.
    expect((await listEscrowRates("other-w", NOW)).every((r) => r.rate == null)).toBe(true);
  });

  test("$2,000 held all of Q3 at 5.00%: $25.21 on the next draft, in the list too, finalized, claimed once, booked, on the PDF and beside the 1099", async () => {
    await fund(co, 2000, at("2026-07-01"));
    const id = await start(co);
    expect((await getSettlement(id, W))!.statement).toMatchObject({ total: 800, cautions: expect.arrayContaining([expect.stringContaining("no rate is entered")]) });
    await rate("2026-Q3", "5.00");
    const view = (await getSettlement(id, W))!;
    expect(view.interest.lines).toMatchObject([{ amount: 25.21, basis: "5.00% a year on an average of $2,000.00, Jul 1 to Sep 30" }]);
    expect(view.statement).toMatchObject({ total: 825.21, deductionsTotal: 25.21 });
    expect((await listSettlements(W, { status: "draft" }))[0]).toMatchObject({ total: 825.21 });
    expect(await finalizeSettlement(id, BLANK, NOW, W, { total: 825.21, lines: statementFingerprint(view.statement) }, false, null)).toMatchObject({ ok: true });
    expect(await prisma.settlementLine.findFirstOrThrow({ where: { settlementId: id, kind: "escrow_interest" } })).toMatchObject({ label: "Escrow interest, Q3 2026" });
    // Paid out: the fund is as it was, and there is no ledger entry for it.
    expect(await prisma.driverLedgerEntry.count({ where: { settlementId: id } })).toBe(0);
    expect((await claims()).map((c) => [c.quarter, c.fromOn.toISOString().slice(0, 10), c.throughOn.toISOString().slice(0, 10), Number(c.amount)])).toEqual([["2026-Q3", "2026-07-01", "2026-09-30", 25.21]]);
    expect((await getSettlement(id, W))!.statement).toMatchObject({ total: 825.21, deductions: [{ kind: "escrow_interest", amount: 25.21 }] });
    const pdf = (await statementPdfData(id, W, null, NOW))!;
    expect(pdf.balances).toMatchObject({ escrowHeldCents: 200000, escrow: { beforeCents: 200000, heldCents: 0, releasedCents: 0, afterCents: 200000 } });
    expect(pdf.ytd).toMatchObject({ grossCents: 80000, escrowInterestCents: 2521, netCents: 82521 });
    const j = await journalFile({}, W);
    if (!j.ok) throw new Error(j.error);
    expect(j.csv).toMatch(/Escrow Interest Expense,,25\.21/);
    expect(await markSettlementPaid(id, { paidOn: "2026-10-05", method: "check" }, NOW, W, null)).toMatchObject({ ok: true });
    const r = await contractor1099(2026, {}, W);
    expect(r.rows[0]).toMatchObject({ gross: 800, net: 825.21, interest: 25.21, needs1099Int: true, unknownKinds: [], rowsDisagree: false });
    expect(form1099Csv(r)).toMatch(/25\.21,Yes/);
    // The rate it was paid at stays.
    expect(await rate("2026-Q3", "6")).toMatchObject({ ok: false, error: expect.stringContaining("has been paid at 5.00%") });
    // Not proposed again.
    await load(co, "2026-10-06");
    expect((await getSettlement(await start(co, { start: "2026-10-05", end: "2026-10-11" }, at("2026-10-12")), W))!.interest.lines).toEqual([]);
  });

  test("under $10 is paid and shown, with no 1099-INT", async () => {
    await fund(co, 500, at("2026-07-01"));
    await rate("2026-Q3", "5");
    const id = await start(co);
    await finalizeSettlement(id, BLANK, NOW, W, null, false, null);
    await markSettlementPaid(id, { paidOn: "2026-10-05", method: "check" }, NOW, W, null);
    expect((await contractor1099(2026, {}, W)).rows[0]).toMatchObject({ interest: 6.3, needs1099Int: false });
  });

  test("voided: the quarter is owed again, and its rate can be corrected; then it is paid at the new one", async () => {
    await fund(co, 2000, at("2026-07-01"));
    await rate("2026-Q3", "5");
    const first = await start(co);
    await finalizeSettlement(first, BLANK, NOW, W, null, false, null);
    expect(await voidSettlement(first, "Wrong rate", NOW, W, null)).toMatchObject({ ok: true });
    expect(await claims()).toEqual([]);
    expect(await rate("2026-Q3", "4")).toMatchObject({ ok: true, changed: true });
    const second = await start(co);
    await finalizeSettlement(second, BLANK, NOW, W, null, false, null);
    expect((await claims()).map((c) => [c.settlementId, Number(c.amount)])).toEqual([[second, 20.16]]);
    // Rule J: the voided statement keeps the row it had.
    expect(await prisma.settlementLine.count({ where: { settlementId: first, kind: "escrow_interest" } })).toBe(1);
  });

  test("two drafts of one driver finalized at once pay it once; the other is refused to be reviewed", async () => {
    await fund(co, 2000, at("2026-07-01"));
    await rate("2026-Q3", "5");
    await load(co, "2026-10-01");
    const a = await start(co, { start: "2026-09-28", end: "2026-09-30" });
    const b = await start(co, { start: "2026-10-01", end: "2026-10-04" });
    const out = await Promise.all([finalizeSettlement(a, BLANK, NOW, W, null, false, null), finalizeSettlement(b, BLANK, NOW, W, null, false, null)]);
    expect(out.filter((o) => o.ok)).toHaveLength(1);
    expect(await claims()).toHaveLength(1);
    const left = out[0]!.ok ? b : a;
    expect((await getSettlement(left, W))!.interest.lines).toEqual([]);
    expect(await finalizeSettlement(left, BLANK, NOW, W, null, false, null)).toMatchObject({ ok: true });
  });

  test("escrow a statement holds earns from the day it was finalized; a day is the fleet's own", async () => {
    // 11 p.m. Central on Jul 31 is Aug 1 in UTC: it earns from Jul 31, 62 days.
    await fund(co, 1000, at("2026-08-01", 4));
    await rate("2026-Q3", "5");
    const owed = (await interestOwed(prisma, W, [{ driverId: co, workerType: "contractor" }], NOW)).get(co)!;
    expect(owed.lines[0]!.amount).toBe(8.49);
    expect(owed.lines[0]!.interest).toEqual({ quarter: "2026-Q3", from: "2026-07-01", through: "2026-09-30" });
  });

  test("a lease that has ended: the quarter so far, to the day the fund is returned, with no loads", async () => {
    await fund(co, 1500, at("2026-07-01"));
    await rate("2026-Q3", "5");
    await rate("2026-Q4", "4");
    await prisma.driver.update({ where: { id: co }, data: { active: false, leaseEndedOn: new Date("2026-10-02T00:00:00Z") } });
    const id = await start(co, { start: "2026-10-05", end: "2026-10-11" });
    expect((await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "statement_started" } })).summary).toContain("escrow interest");
    const release = { ...BLANK, deductions: { skips: {}, release: { amount: "1500", reason: "Lease ended" } } };
    expect(await finalizeSettlement(id, release, NOW, W, null, false, null)).toMatchObject({ ok: true });
    // Q3: 1500 x 5% x 92/365 = 18.90. Q4 to Oct 5: 1500 x 4% x 5/365 = 0.82.
    expect((await claims()).map((c) => [c.quarter, c.throughOn.toISOString().slice(0, 10), Number(c.amount)])).toEqual([["2026-Q3", "2026-09-30", 18.9], ["2026-Q4", "2026-10-05", 0.82]]);
    expect(Number((await prisma.settlement.findUniqueOrThrow({ where: { id } })).total)).toBe(1519.72);
    // Returned: the rest of the quarter earns nothing.
    expect((await interestOwed(prisma, W, [{ driverId: co, workerType: "contractor" }], at("2027-01-10"))).get(co)).toEqual({ lines: [], missing: [] });
  });

  test("a company driver is owed none, whatever is in the ledger; a driver with no escrow is asked no rate", async () => {
    await fund(w2, 2000, at("2026-07-01"));
    await rate("2026-Q3", "5");
    expect((await getSettlement(await start(w2), W))!.interest).toEqual({ lines: [], missing: [] });
    expect((await getSettlement(await start(co), W))!.interest).toEqual({ lines: [], missing: [] });
  });
});
