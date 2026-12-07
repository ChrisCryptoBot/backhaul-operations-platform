import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { statementFingerprint } from "@/lib/settlement";
import { journalFile } from "@/server/partners/accounting";
import { listPayroll, sendToPayroll } from "@/server/partners/payroll";
import { driverDeductions } from "@/server/tl/deductions";
import { contractor1099 } from "@/server/tl/form1099";
import { eligibleFuel, finalizeSettlement, getSettlement, listSettlements, markPaidBatch, markSettlementPaid, startSettlement, voidSettlement } from "@/server/tl/settlement";

/**
 * Settlements plan 2.1, 2.2 and 2.7 on a database: a company driver's statement never takes fuel and never finalizes at or below zero; a contractor's settles itself there, with a shortfall
 * carried forward; and a statement that moved between reading it and freezing it is refused.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/settlement-below-zero.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "sbz-w";
const now = new Date("2026-11-29T18:00:00Z");
const noon = (d: string) => new Date(`${d}T18:00:00Z`);
const WEEK = { start: "2026-11-02", end: "2026-11-08" };
const NEXT = { start: "2026-11-09", end: "2026-11-15" };

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.driverLedgerEntry.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.fuelTransaction.deleteMany({ where: { workspaceId: W } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.driverAdvance.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.load.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("statements at or below zero", () => {
  let w2 = "";
  let co = "";
  let truck = "";
  let n = 0;
  const load = (driverId: string, day: string, pay: number) =>
    prisma.load.create({ data: { workspaceId: W, loadNumber: `SBZ-${++n}`, status: "completed", completedAt: noon(day), quotedRevenue: 1500, loadedMiles: 500, originAddress: "A", destinationAddress: "B", assignment: { create: { driverId, payKind: "flat", payRate: pay, status: "completed" } } } });
  // A plain diesel purchase with its state and gallons that fit the charge: no exception flag holds it off pay (Fuel review 1.4).
  const fuel = (day: string, amount: number, vehicleId = truck) => prisma.fuelTransaction.create({ data: { workspaceId: W, provider: "wex", externalId: `SBZ-F${++n}`, vehicleId, postedAt: noon(day), amount, gallons: Math.round((amount / 3.75) * 1000) / 1000, status: "settled", location: "Pilot, Dallas, TX", purchaseState: "TX", product: "road_diesel" } });
  const start = async (driverId: string, week = WEEK) => {
    const s = await startSettlement({ driverId, ...week }, now, W, null);
    if (!s.ok) throw new Error(JSON.stringify(s));
    return s.id;
  };
  const adj = (amount: string, label = "Damage") => ({ hours: {}, adjustments: [{ label, amount }] });
  const row = (id: string) => prisma.settlement.findUniqueOrThrow({ where: { id } });
  const carriedOf = () => prisma.driverAdvance.findMany({ where: { workspaceId: W, method: "negative_statement" } });

  beforeAll(wipe);
  beforeEach(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "SBZ desk", plan: "enterprise" } });
    truck = (await prisma.vehicle.create({ data: { workspaceId: W, name: "SBZ 1" } })).id;
    w2 = (await prisma.driver.create({ data: { workspaceId: W, name: "Wanda W2", payArrangement: "company", payrollEmployeeId: "E-1", assignedVehicleId: truck } })).id;
    co = (await prisma.driver.create({ data: { workspaceId: W, name: "Carl Contractor", payArrangement: "contractor", payrollEmployeeId: "C-1", tinLast4: "1234", tinStatus: "verified", taxClassification: "individual_sole_prop" } })).id;
  });
  afterAll(wipe);

  test("2.1: a company driver is offered no fuel, and a draft that had some ticked when they became W-2 takes none, in the list and on the draft", async () => {
    await load(w2, "2026-11-03", 800);
    const f = await fuel("2026-11-04", 300);
    expect(await eligibleFuel(w2, WEEK.start, WEEK.end, W)).toEqual([]);
    await prisma.driver.update({ where: { id: w2 }, data: { payArrangement: "contractor" } });
    expect(await eligibleFuel(w2, WEEK.start, WEEK.end, W)).toHaveLength(1);
    const id = await start(w2);
    await prisma.settlement.update({ where: { id }, data: { fuelIds: [f.id] } });
    expect((await listSettlements(W, { status: "draft" }))[0]).toMatchObject({ fuelTotal: 300, total: 500 });
    await prisma.driver.update({ where: { id: w2 }, data: { payArrangement: "company" } });
    expect((await listSettlements(W, { status: "draft" }))[0]).toMatchObject({ fuelTotal: 0, total: 800 });
    expect((await getSettlement(id, W))!).toMatchObject({ fuelOptions: [], fuelPicked: [], workerType: "employee" });
    expect(await finalizeSettlement(id, { hours: {}, adjustments: [], fuel: [f.id] }, now, W, null, false, null)).toMatchObject({ ok: true });
    expect((await prisma.fuelTransaction.findUniqueOrThrow({ where: { id: f.id } })).settlementId).toBeNull();
    expect(Number((await row(id)).total)).toBe(800);
  });

  test("2.1: a company driver's statement at or below zero is refused at finalize, and marking an old one paid is refused too, alone and in a batch", async () => {
    await load(w2, "2026-11-03", 800);
    const id = await start(w2);
    for (const a of ["-900", "-800"]) expect(await finalizeSettlement(id, adj(a), now, W, null, true, null)).toMatchObject({ ok: false, error: expect.stringContaining("cannot come to nothing or less") });
    expect((await row(id)).status).toBe("draft");
    expect(await finalizeSettlement(id, adj("-100"), now, W, null, false, null)).toMatchObject({ ok: true });
    // One finalized before this was refused: below zero in its rows.
    await prisma.settlementLine.updateMany({ where: { settlementId: id, kind: "adjustment" }, data: { amount: -900 } });
    await prisma.settlement.update({ where: { id }, data: { total: -100 } });
    const input = { paidOn: "2026-11-28", method: "payroll_outside", reference: "RUN 1" };
    expect(await markSettlementPaid(id, input, now, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("cannot come to nothing or less") });
    expect(await markPaidBatch([id], input, now, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("cannot come to nothing or less") });
    expect((await row(id)).paidAt).toBeNull();
  });

  test("2.2: a contractor's statement at -$120 is settled as carried forward: an advance for the shortfall, no unsent or late payroll, no cash in the journal, and it counts on the 1099", async () => {
    await load(co, "2026-11-03", 800);
    const id = await start(co);
    expect(await finalizeSettlement(id, adj("-920"), now, W, null, false, null)).toMatchObject({ ok: false, error: expect.stringContaining("below zero") });
    expect(await finalizeSettlement(id, adj("-920"), now, W, null, true, null)).toMatchObject({ ok: true });
    expect(await row(id)).toMatchObject({ status: "final", paidMethod: "carried_forward", paidAt: now });
    const d = (await driverDeductions(co, W))!;
    expect(d.owedCents).toBe(12000);
    expect(d.advances[0]).toMatchObject({ owedCents: 12000, advance: { method: "negative_statement", amountCents: 12000, repayCents: 12000, note: "ST-0001" } });
    const p = await listPayroll({ filter: "ready", now: new Date(now.getTime() + 30 * 86_400_000) }, W);
    expect(p).toMatchObject({ unsent: 0, late: 0, rows: [] });
    expect((await listPayroll({ filter: "all" }, W)).rows[0]).toMatchObject({ notReady: expect.stringContaining("Carried forward") });
    const j = await journalFile({}, W);
    if (!j.ok) throw new Error(j.error);
    expect(j.csv).not.toContain("settlement_paid");
    expect(j.csv).not.toContain("Undeposited Funds");
    expect(j.csv).toContain("Carried forward from ST-0001");
    // It was paid in kind: its gross is on this year's 1099, as the fleet's own pay.
    expect((await contractor1099(2026, {}, W)).rows[0]).toMatchObject({ statements: 1, gross: 800 });
    for (const out of [await markSettlementPaid(id, { paidOn: "2026-11-28", method: "check" }, now, W, null), await markPaidBatch([id], { paidOn: "2026-11-28", method: "check" }, now, W, null)]) expect(out).toMatchObject({ ok: false, error: expect.stringContaining("nothing to pay") });
    expect(await sendToPayroll([id], now, W, null)).toMatchObject({ ok: false });
  });

  test("2.2 and Q-E: the next draft takes back all its pay covers; the rest waits; and the void unwinds in order", async () => {
    await load(co, "2026-11-03", 800);
    const first = await start(co);
    await finalizeSettlement(first, adj("-920"), now, W, null, true, null);
    await load(co, "2026-11-10", 50);
    const second = await start(co, NEXT);
    const view = (await getSettlement(second, W))!;
    expect(view.statement).toMatchObject({ total: 0, deductionsTotal: -50, needsConfirm: false });
    expect(await finalizeSettlement(second, { hours: {}, adjustments: [] }, now, W, { total: 0, lines: statementFingerprint(view.statement) }, false, null)).toMatchObject({ ok: true });
    expect(await row(second)).toMatchObject({ paidMethod: "settled_zero" });
    expect((await driverDeductions(co, W))!.owedCents).toBe(7000);
    // The shortfall was taken back on the second, so the second goes first.
    expect(await voidSettlement(first, "Wrong period", now, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("ST-0002") });
    expect(await row(first)).toMatchObject({ status: "final", paidMethod: "carried_forward" });
    expect(await voidSettlement(second, "Wrong period", now, W, null)).toMatchObject({ ok: true });
    expect(await row(second)).toMatchObject({ status: "void", paidAt: null, paidMethod: null });
    expect((await driverDeductions(co, W))!.owedCents).toBe(12000);
    expect(await voidSettlement(first, "Wrong period", now, W, null)).toMatchObject({ ok: true });
    expect(await carriedOf()).toEqual([]);
    expect(await prisma.driverLedgerEntry.count({ where: { workspaceId: W } })).toBe(0);
    const j = await journalFile({}, W);
    expect(j.ok && j.csv.includes("Carried forward")).toBe(false);
  });

  test("2.2: a skip leaves the shortfall owed; a third statement takes the rest", async () => {
    await load(co, "2026-11-03", 800);
    await finalizeSettlement(await start(co), adj("-920"), now, W, null, true, null);
    const [a] = await carriedOf();
    await load(co, "2026-11-10", 900);
    const second = await start(co, NEXT);
    expect(await finalizeSettlement(second, { hours: {}, adjustments: [], deductions: { skips: { [a!.id]: "Short week" }, release: null } }, now, W, null, false, null)).toMatchObject({ ok: true });
    expect(Number((await row(second)).total)).toBe(900);
    await load(co, "2026-11-17", 900);
    const third = await start(co, { start: "2026-11-16", end: "2026-11-22" });
    expect(await finalizeSettlement(third, { hours: {}, adjustments: [] }, now, W, null, false, null)).toMatchObject({ ok: true });
    expect(Number((await row(third)).total)).toBe(780);
    expect((await driverDeductions(co, W))!.owedCents).toBe(0);
  });

  test("2.2: a statement paid by check still cannot be voided, and one left unpaid below zero from before points to void and finalize again", async () => {
    await load(co, "2026-11-03", 800);
    const id = await start(co);
    await finalizeSettlement(id, { hours: {}, adjustments: [] }, now, W, null, false, null);
    await prisma.settlement.update({ where: { id }, data: { total: -20 } });
    expect(await markSettlementPaid(id, { paidOn: "2026-11-28", method: "check" }, now, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("Void it and finalize it again") });
    await prisma.settlement.update({ where: { id }, data: { total: 800 } });
    expect(await markSettlementPaid(id, { paidOn: "2026-11-28", method: "check" }, now, W, null)).toMatchObject({ ok: true });
    expect(await voidSettlement(id, "Wrong period", now, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("marked paid") });
  });

  test("2.7: two starts at once make one draft", async () => {
    await load(co, "2026-11-03", 800);
    const out = await Promise.all([startSettlement({ driverId: co, ...WEEK }, now, W, null), startSettlement({ driverId: co, ...WEEK }, now, W, null), startSettlement({ driverId: co, ...WEEK }, now, W, null)]);
    expect(out.filter((o) => o.ok)).toHaveLength(1);
    expect(out.filter((o) => !o.ok).every((o) => !o.ok && o.error!.includes("already a draft"))).toBe(true);
    expect(await prisma.settlement.count({ where: { workspaceId: W } })).toBe(1);
  });

  test("2.7: a load's pay changed while finalize waited for the driver is refused, not frozen at the old figure", async () => {
    const l = await load(co, "2026-11-03", 800);
    const id = await start(co);
    let done: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`select id from drivers where id = ${co} for update`;
      done = finalizeSettlement(id, { hours: {}, adjustments: [] }, now, W, null, false, null);
      // Finalize has read the statement and is waiting for the driver; the load's pay is corrected meanwhile.
      await new Promise((r) => setTimeout(r, 700));
      await tx.assignment.update({ where: { loadId: l.id }, data: { payRate: 650 } });
    }, { timeout: 10_000 });
    expect(await done).toMatchObject({ ok: false, error: expect.stringContaining("was just changed") });
    expect((await row(id)).status).toBe("draft");
  });

  test("2.7: a fuel purchase ticked on a draft and then voided is out of the Drafts list total, as it is on the draft", async () => {
    await prisma.driver.update({ where: { id: co }, data: { assignedVehicleId: truck } });
    await prisma.driver.update({ where: { id: w2 }, data: { assignedVehicleId: null } });
    await load(co, "2026-11-03", 800);
    const f = await fuel("2026-11-04", 300);
    const id = await start(co);
    await prisma.settlement.update({ where: { id }, data: { fuelIds: [f.id] } });
    await prisma.fuelTransaction.update({ where: { id: f.id }, data: { status: "void" } });
    expect((await listSettlements(W, { status: "draft" }))[0]!.total).toBe(800);
    expect((await getSettlement(id, W))!.statement.total).toBe(800);
  });
});
