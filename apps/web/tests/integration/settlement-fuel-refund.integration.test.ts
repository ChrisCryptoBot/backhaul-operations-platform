import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { statementPostings } from "@/lib/journal";
import { payrollParts } from "@/lib/settlement";
import { storePurchases } from "@/server/partners/fuel-store";
import { clearHealthCache, getDataHealth } from "@/server/tl/data-health";
import { finalizeSettlement, getSettlement, saveDraft, startSettlement, voidSettlement } from "@/server/tl/settlement";

/**
 * Settlements plan 1.3: a fuel card purchase the card voids after a final statement took it off. That statement stays as it was frozen; Data health says the driver is owed it back; the
 * driver's next draft pays it back as its own line; finalizing that draft pays it back once; voiding it makes it owed again. It books as a reversal of the fuel credit and goes to payroll
 * apart from wages.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/settlement-fuel-refund.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "sfr-w";
const noon = (d: string) => new Date(`${d}T12:00:00Z`);
const NOW = new Date("2026-11-24T18:00:00Z");

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.fuelTransaction.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("a fuel purchase voided after it was deducted", () => {
  let driverId = "";
  let truckId = "";
  let first = "";
  let second = "";
  let fuelId = "";
  const P = (status: "settled" | "void") => ({ on: "2026-11-03", gallons: 50, amount: 180.25, id: "card-1", location: "Love's, Waco, TX", pricePerGallon: 3.6, status });
  const money = async () => {
    clearHealthCache();
    return (await getDataHealth({ period: "all", terminals: null }, NOW, W)).money.checks.find((c) => c.key === "fuel_voided_after_deduction")!;
  };

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "SFR desk", plan: "enterprise" } });
    truckId = (await prisma.vehicle.create({ data: { workspaceId: W, name: "Unit 7", type: "dry_van" } })).id;
    driverId = (await prisma.driver.create({ data: { workspaceId: W, name: "Refund Driver", assignedVehicleId: truckId, payrollWorkerType: "contractor" } })).id;
    for (const [n, day] of [["SFR-1", "2026-11-04"], ["SFR-2", "2026-11-11"]] as const)
      await prisma.load.create({ data: { workspaceId: W, vehicleId: truckId, loadNumber: n, status: "completed", completedAt: noon(day), quotedRevenue: 1200, loadedMiles: 400, originAddress: "A", destinationAddress: "B", assignment: { create: { driverId, payKind: "flat", payRate: 500, status: "completed" } } } });
    await storePurchases("wex", [P("settled")], { workspaceId: W, vehicleId: truckId });
    fuelId = (await prisma.fuelTransaction.findFirstOrThrow({ where: { workspaceId: W } })).id;
  });
  afterAll(wipe);

  test("deducted on the first statement; nothing is owed while the purchase stands", async () => {
    const s = await startSettlement({ driverId, start: "2026-11-02", end: "2026-11-08" }, NOW, W);
    if (!s.ok) throw new Error("no draft");
    first = s.id;
    expect(await saveDraft(first, { hours: {}, adjustments: [], fuel: [fuelId] }, W)).toMatchObject({ ok: true });
    expect(await finalizeSettlement(first, { hours: {}, adjustments: [], fuel: [fuelId] }, NOW, W)).toMatchObject({ ok: true });
    expect(Number((await prisma.settlement.findUniqueOrThrow({ where: { id: first } })).total)).toBe(500 - 180.25);
    expect(await money()).toMatchObject({ checked: 1, failed: 0 });
  });

  test("the card voids it: the frozen statement does not move, and Data health says the driver is owed it", async () => {
    await storePurchases("wex", [P("void")], { workspaceId: W, vehicleId: truckId });
    expect(await prisma.fuelTransaction.findUniqueOrThrow({ where: { id: fuelId } })).toMatchObject({ status: "void", settlementId: first, refundSettlementId: null });
    expect(Number((await prisma.settlement.findUniqueOrThrow({ where: { id: first } })).total)).toBe(319.75);
    const c = await money();
    expect(c).toMatchObject({ checked: 1, failed: 1 });
    expect(c.examples[0]!.detail).toContain("voided by the card");
  });

  test("the next draft pays it back as its own line, in the editor's total and the server's", async () => {
    const s = await startSettlement({ driverId, start: "2026-11-09", end: "2026-11-15" }, NOW, W);
    if (!s.ok) throw new Error("no draft");
    second = s.id;
    const view = (await getSettlement(second, W))!;
    expect(view.fuelRefunds).toEqual([{ fuelId, label: expect.stringContaining("Fuel card refund, 2026-11-03"), amount: 180.25 }]);
    expect(view.statement.total).toBe(500 + 180.25);
    expect(view.statement.cautions.some((t) => t.includes("voided after an earlier statement"))).toBe(true);
  });

  test("finalized: paid back once, booked against fuel, sent to payroll apart from wages; Data health clears", async () => {
    expect(await finalizeSettlement(second, { hours: {}, adjustments: [] }, NOW, W, 680.25)).toMatchObject({ ok: true });
    expect((await prisma.fuelTransaction.findUniqueOrThrow({ where: { id: fuelId } })).refundSettlementId).toBe(second);
    const rows = await prisma.settlementLine.findMany({ where: { settlementId: second }, orderBy: { sort: "asc" } });
    expect(rows.map((r) => [r.kind, Number(r.amount), r.fuelTransactionId])).toEqual([["load", 500, null], ["fuel_refund", 180.25, fuelId]]);
    const cents = rows.map((r) => ({ kind: r.kind, amount: Math.round(Number(r.amount) * 100) }));
    const p = statementPostings({ number: "ST", total: 68025, rows: cents });
    if ("problem" in p) throw new Error(p.problem);
    expect(Object.fromEntries(p.postings)).toMatchObject({ driver_pay_1099: 50000, fuel: 18025, accounts_payable: -68025 });
    expect(payrollParts(rows.map((r) => ({ kind: r.kind, amount: Number(r.amount) })))).toEqual({ wagesCents: 50000, reimbursementCents: 0, otherCents: 18025 });
    expect(await money()).toMatchObject({ checked: 1, failed: 0 });
    // Not offered again.
    const third = await prisma.settlement.create({ data: { workspaceId: W, driverId, number: "ST-SFR-X", periodStart: noon("2026-11-16"), periodEnd: noon("2026-11-22") } });
    expect((await getSettlement(third.id, W))!.fuelRefunds).toEqual([]);
    await prisma.settlement.delete({ where: { id: third.id } });
  });

  test("voiding the statement that paid it back makes it owed again", async () => {
    expect(await voidSettlement(second, "Wrong week", NOW, W)).toMatchObject({ ok: true });
    expect((await prisma.fuelTransaction.findUniqueOrThrow({ where: { id: fuelId } })).refundSettlementId).toBeNull();
    expect(await money()).toMatchObject({ failed: 1 });
  });
});
