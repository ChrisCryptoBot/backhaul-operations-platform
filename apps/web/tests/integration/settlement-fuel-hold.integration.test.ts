import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { storePurchases } from "@/server/partners/fuel-store";
import { clearFuelFlag } from "@/server/partners/fuel-flags";
import { eligibleFuel, finalizeSettlement, getSettlement, listSettlements, saveDraft, startSettlement } from "@/server/tl/settlement";

/**
 * Fuel review 1.4 (Q4 = hold until cleared): a fuel purchase with an open exception flag is shown on a driver's draft statement, held, and never comes off pay until a person clears the flag on
 * Fuel. Enforced where the draft is worked out and again at finalize, which refuses a held purchase by name. A workspace of its own:
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/settlement-fuel-hold.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "sfh-w";

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.driverLedgerEntry.deleteMany({ where: { workspaceId: W } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("flagged fuel is held off driver pay until cleared", () => {
  let driverId = "";
  let truckId = "";
  let statementId = "";
  const idOf = async (externalId: string) => (await prisma.fuelTransaction.findFirstOrThrow({ where: { workspaceId: W, externalId } })).id;
  const P = (id: string, purchasedAt: string, amount: number) => ({ id, on: "2026-11-04", purchasedAt, gallons: 100, amount, location: "Pilot, Dallas, TX", state: "TX", product: "road_diesel" as const, status: "settled" as const, pricePerGallon: 4.07, discountPerGallon: 0.25, discount: 25 });

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "SFH desk", plan: "enterprise" } });
    truckId = (await prisma.vehicle.create({ data: { workspaceId: W, name: "Unit 31", type: "dry_van" } })).id;
    driverId = (await prisma.driver.create({ data: { workspaceId: W, name: "Held Driver", payArrangement: "contractor", assignedVehicleId: truckId } })).id;
    await prisma.load.create({ data: { workspaceId: W, vehicleId: truckId, loadNumber: "SFH-1", status: "completed", completedAt: new Date("2026-11-05T12:00:00Z"), quotedRevenue: 1500, loadedMiles: 800, originAddress: "Dallas, TX", destinationAddress: "Atlanta, GA", assignment: { create: { driverId, payKind: "cpm", payRate: 2, status: "completed" } } } });
    // Two fills of the same size ten minutes apart (a possible duplicate, both flagged), and one plain fill.
    await storePurchases("wex", [P("dup-a", "2026-11-04T14:00:00Z", 382), P("dup-b", "2026-11-04T14:10:00Z", 382), { ...P("plain", "2026-11-05T15:00:00Z", 300), on: "2026-11-05", gallons: 80 }], { workspaceId: W, vehicleId: truckId });
    const start = await startSettlement({ driverId, start: "2026-11-01", end: "2026-11-07" }, new Date(), W);
    if (!start.ok) throw new Error(JSON.stringify(start));
    statementId = start.id;
  });
  afterAll(wipe);

  test("the draft shows both duplicates as held, and only the plain fill can come off", async () => {
    const lines = await eligibleFuel(driverId, "2026-11-01", "2026-11-07", W);
    expect(lines.map((l) => [l.amount, l.held ?? null]).sort()).toEqual([
      [300, null],
      [382, "Possible duplicate"],
      [382, "Possible duplicate"]
    ]);
    // A kept draft that ticked a held purchase: it is not counted, on the draft or in the list.
    const a = await idOf("dup-a");
    const plain = await idOf("plain");
    expect(await saveDraft(statementId, { hours: {}, adjustments: [], fuel: [a, plain] }, W)).toMatchObject({ ok: true });
    const view = (await getSettlement(statementId, W))!;
    expect(view.fuelPicked).toEqual([plain]);
    expect(view.statement.fuelTotal).toBe(300);
    const listed = (await listSettlements(W)).find((s) => s.id === statementId);
    expect(listed?.total).toBe(view.statement.total);
  });

  test("finalize refuses a held purchase by name", async () => {
    const a = await idOf("dup-a");
    const out = await finalizeSettlement(statementId, { hours: {}, adjustments: [], fuel: [a] }, new Date(), W);
    expect(out).toMatchObject({ ok: false, error: expect.stringContaining("has an open flag: Possible duplicate. Clear it on Fuel, or untick it") });
    expect((await prisma.fuelTransaction.findUniqueOrThrow({ where: { id: a } })).settlementId).toBeNull();
  });

  test("once the flag is cleared the purchase is offered and comes off", async () => {
    const a = await idOf("dup-a");
    expect(await clearFuelFlag(a, "duplicate", "Two tanks filled, two receipts", new Date(), W, null)).toEqual({ ok: true });
    const lines = await eligibleFuel(driverId, "2026-11-01", "2026-11-07", W);
    expect(lines.find((l) => l.id === a)?.held).toBeUndefined();
    // Its pair keeps its own flag until someone clears that one too.
    expect(lines.find((l) => l.id !== a && l.amount === 382)?.held).toBe("Possible duplicate");
    expect(await finalizeSettlement(statementId, { hours: {}, adjustments: [], fuel: [a] }, new Date(), W)).toMatchObject({ ok: true });
    expect((await prisma.fuelTransaction.findUniqueOrThrow({ where: { id: a } })).settlementId).toBe(statementId);
  });
});
