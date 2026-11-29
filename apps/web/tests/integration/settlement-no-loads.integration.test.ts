import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { driverDeductions } from "@/server/tl/deductions";
import { discardSettlement, finalizeSettlement, getSettlement, startSettlement } from "@/server/tl/settlement";

/**
 * Settlements plan 2.6: a statement with no loads is started when there is something else to pay or settle (a receipt, a fuel refund, escrow held, an advance owed, a TONU or a leg to decide),
 * says what in its history, and is refused when there is nothing at all.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/settlement-no-loads.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "snl-w";
const now = new Date("2026-11-29T18:00:00Z");
const WEEK = { start: "2026-11-02", end: "2026-11-08" };

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.driverLedgerEntry.deleteMany({ where: { workspaceId: W } });
  await prisma.driverReceipt.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.fuelTransaction.deleteMany({ where: { workspaceId: W } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.driverAdvance.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.load.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("a statement with no loads", () => {
  let co = "";
  let w2 = "";
  const receipt = (driverId: string, state = "approved") => prisma.driverReceipt.create({ data: { workspaceId: W, driverId, kind: "lumper", amount: 40, spentOn: new Date("2026-11-04T00:00:00Z"), state, bridgeId: `snl-${driverId}-${state}`, sentAt: now } as never });
  const start = (driverId: string) => startSettlement({ driverId, ...WEEK }, now, W, null);
  const started = async () => (await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "statement_started" }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] })).summary;

  beforeAll(wipe);
  beforeEach(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "SNL desk", plan: "enterprise" } });
    co = (await prisma.driver.create({ data: { workspaceId: W, name: "Carl Contractor", payArrangement: "contractor" } })).id;
    w2 = (await prisma.driver.create({ data: { workspaceId: W, name: "Wanda W2", payArrangement: "company" } })).id;
  });
  afterAll(wipe);

  test("nothing at all is refused; a receipt not approved yet is nothing", async () => {
    await receipt(co, "submitted");
    expect(await start(co)).toMatchObject({ ok: false, error: expect.stringMatching(/^No delivered loads for Carl Contractor .* nothing else to pay or settle/) });
    expect(await prisma.settlement.count({ where: { workspaceId: W } })).toBe(0);
  });

  test("an approved receipt alone: started, saying what is there, and finalized for it, for a contractor and for a company driver", async () => {
    for (const id of [co, w2]) {
      await receipt(id);
      const s = await start(id);
      if (!s.ok) throw new Error(JSON.stringify(s));
      expect(await started()).toContain("no loads; 1 receipt to pay back ($40.00)");
      expect((await getSettlement(s.id, W))!.statement).toMatchObject({ total: 40, blockers: [] });
      expect(await finalizeSettlement(s.id, { hours: {}, adjustments: [] }, now, W, 40, false, null)).toMatchObject({ ok: true });
      expect(await prisma.settlement.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ status: "final", paidAt: null });
    }
  });

  test("escrow held: the final statement releases it all, with no loads", async () => {
    const d = await prisma.driverDeduction.create({ data: { workspaceId: W, driverId: co, kind: "escrow", label: "Escrow", amount: 100, goal: 1500, active: false } });
    await prisma.driverLedgerEntry.create({ data: { workspaceId: W, driverId: co, deductionId: d.id, kind: "escrow", label: "Escrow", amount: -1500 } });
    const s = await start(co);
    if (!s.ok) throw new Error(JSON.stringify(s));
    expect(await started()).toContain("$1,500.00 escrow held");
    // Started, and refused until something is on it.
    expect(await finalizeSettlement(s.id, { hours: {}, adjustments: [] }, now, W, null, false, null)).toMatchObject({ ok: false, error: expect.stringContaining("nothing to pay") });
    expect(await finalizeSettlement(s.id, { hours: {}, adjustments: [], deductions: { skips: {}, release: { amount: "1500", reason: "Lease ended" } } }, now, W, 1500, false, null)).toMatchObject({ ok: true });
    expect((await driverDeductions(co, W))!.escrowHeldCents).toBe(0);
  });

  test("an advance owed, a fuel refund, a TONU and a leg of a cancelled relay each start one, and are named together", async () => {
    const a = await prisma.driverAdvance.create({ data: { workspaceId: W, driverId: co, amount: 200, repayAmount: 50, method: "cash", givenOn: new Date("2026-11-01T00:00:00Z") } });
    await prisma.driverLedgerEntry.create({ data: { workspaceId: W, driverId: co, advanceId: a.id, kind: "advance", label: "Advance", amount: 200 } });
    const one = await start(co);
    if (!one.ok) throw new Error(JSON.stringify(one));
    expect(await started()).toContain("no loads; $200.00 owed on advances");
    expect(await discardSettlement(one.id, now, W, null)).toMatchObject({ ok: true });

    const old = await prisma.settlement.create({ data: { workspaceId: W, driverId: co, number: "ST-OLD", status: "final", periodStart: new Date("2026-10-01T00:00:00Z"), periodEnd: new Date("2026-10-07T00:00:00Z"), total: 100, finalizedAt: new Date("2026-10-10T00:00:00Z") } });
    await prisma.fuelTransaction.create({ data: { workspaceId: W, provider: "wex", externalId: "SNL-F", postedAt: new Date("2026-10-03T00:00:00Z"), amount: 75, status: "void", settlementId: old.id } });
    await prisma.load.create({ data: { workspaceId: W, loadNumber: "SNL-T", status: "tonu", cancelledAt: now, quotedRevenue: 1, loadedMiles: 1, assignment: { create: { driverId: co, payKind: "flat", payRate: 1, status: "completed" } } } });
    const dead = await prisma.load.create({ data: { workspaceId: W, loadNumber: "SNL-C", status: "cancelled", cancelledAt: now, quotedRevenue: 1, loadedMiles: 1 } });
    await prisma.loadLeg.create({ data: { workspaceId: W, loadId: dead.id, seq: 1, kind: "haul", status: "closed", driverId: co, endedAt: now, payKind: "cpm", payRate: 0.5, milesDriven: 10, milesSource: "eld" } });
    const two = await start(co);
    if (!two.ok) throw new Error(JSON.stringify(two));
    const said = await started();
    for (const bit of ["1 fuel refund ($75.00)", "$200.00 owed on advances", "1 TONU to decide", "1 relay leg to decide"]) expect(said).toContain(bit);
    // Never paid by itself: the statement has the refund, less the repayment, and nothing for the TONU or the leg.
    expect((await getSettlement(two.id, W))!.statement).toMatchObject({ lines: [], total: 25 });
  });

  test("a company driver with nothing waiting is refused", async () => {
    expect(await start(w2)).toMatchObject({ ok: false });
  });
});
