import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import { storePurchases } from "@/server/partners/fuel-store";
import { listFuel } from "@/server/partners/fuel-store";
import { clearFuelFlag } from "@/server/partners/fuel-flags";
import { importFuelForLoad } from "@/server/partners/fuel-card";
import { iftaReturn } from "@/server/partners/ifta-return";
import { eligibleFuel, finalizeSettlement, listSettlements, saveDraft, startSettlement } from "@/server/tl/settlement";

/**
 * Fuel review 2.1 (Q3 = B): a purchase bought in a province is kept, listed and flagged "Bought in Canada", and left out of every US total and of driver pay, always: clearing the flag only
 * records that someone handled it outside the desk. A purchase with no state is still counted (the NULL trap of a plain `notIn`). The flag never blocks an IFTA return. A workspace of its own:
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/fuel-canada.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "fca-w";
const NOW = new Date("2026-11-20T18:00:00Z");

// The card read for the trip: one US fill and one Canadian one. The WEX simulator never buys in Canada, so the card call is answered here; everything else is real.
const card = vi.hoisted(() => ({
  purchases: [
    { id: "trip-us", on: "2026-11-10", gallons: 100, amount: 380, location: "Pilot, Dallas, TX", state: "TX", product: "road_diesel", status: "settled", pricePerGallon: 3.8 },
    { id: "trip-ca", on: "2026-11-11", gallons: 400, amount: 660, location: "Petro-Canada, Sarnia, ON", state: "ON", product: "road_diesel", status: "settled", pricePerGallon: 1.65 }
  ]
}));
vi.mock("@/server/partners/call", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/partners/call")>();
  return { ...real, callPartner: async (capability: string, ...rest: unknown[]) => (capability === "fuel_card" ? { provider: "wex", result: { ok: true, data: { purchases: card.purchases } } } : (real.callPartner as (...a: unknown[]) => unknown)(capability, ...rest)) };
});

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.driverLedgerEntry.deleteMany({ where: { workspaceId: W } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("fuel bought in Canada", () => {
  let truckId = "";
  let driverId = "";
  let statementId = "";
  const idOf = async (externalId: string) => (await prisma.fuelTransaction.findFirstOrThrow({ where: { workspaceId: W, externalId } })).id;
  const P = (id: string, on: string, over: Record<string, unknown> = {}) => ({ id, on, purchasedAt: `${on}T15:00:00Z`, gallons: 100, amount: 380, location: "Pilot, Dallas, TX", state: "TX", product: "road_diesel" as const, status: "settled" as const, pricePerGallon: 3.8, ...over });

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "FCA desk", plan: "enterprise" } });
    truckId = (await prisma.vehicle.create({ data: { workspaceId: W, name: "Unit 41", type: "dry_van", costProfile: { create: { estimatedMonthlyMiles: 10000, breakEvenRpm: 1.8, fuelCardProvider: "wex", fuelCardAccountId: "FCA-1" } } } })).id;
    driverId = (await prisma.driver.create({ data: { workspaceId: W, name: "Border Driver", payArrangement: "contractor", assignedVehicleId: truckId } })).id;
    await prisma.load.create({ data: { workspaceId: W, vehicleId: truckId, loadNumber: "FCA-1", status: "completed", completedAt: new Date("2026-11-05T12:00:00Z"), quotedRevenue: 1500, loadedMiles: 800, originAddress: "Dallas, TX", destinationAddress: "Detroit, MI", assignment: { create: { driverId, payKind: "cpm", payRate: 2, status: "completed" } } } });
    await storePurchases(
      "wex",
      [
        P("us", "2026-11-03"),
        // No state at all: still a US purchase as far as the totals go (only "No state" flags it).
        P("nostate", "2026-11-04", { state: null, location: "Pilot", amount: 190, gallons: 50 }),
        P("ca", "2026-11-04", { state: "ON", location: "Petro-Canada, Sarnia, ON", amount: 660, gallons: 400, pricePerGallon: 1.65 })
      ],
      { workspaceId: W, vehicleId: truckId }
    );
    const start = await startSettlement({ driverId, start: "2026-11-01", end: "2026-11-07" }, NOW, W);
    if (!start.ok) throw new Error(JSON.stringify(start));
    statementId = start.id;
  });
  afterAll(wipe);

  test("the Fuel screen leaves it out of every total and says so; a purchase with no state still counts", async () => {
    const out = await listFuel({ days: 30 }, NOW, W);
    expect(out.total).toBe(3);
    expect(out.totals).toMatchObject({ purchases: 2, charged: 570, gallons: 150, notCounted: 0, canada: { purchases: 1, charged: 660 } });
    const ca = out.rows.find((r) => r.state === "ON")!;
    expect(ca.flags.open.map((f) => f.code)).toEqual(["canada"]);
    // The truck has no tank size: its two US fills could not be checked for over-filling; the Canadian one is never checked, so it is not counted there.
    expect(out.flags.tankUnknown).toBe(2);
  });

  test("on a draft statement it is held, before and after its flag is cleared, and finalize refuses it", async () => {
    const ca = await idOf("ca");
    const us = await idOf("us");
    const held = async () => (await eligibleFuel(driverId, "2026-11-01", "2026-11-07", W)).find((l) => l.id === ca);
    expect(await held()).toMatchObject({ canada: true, held: "Bought in Canada" });
    expect(await clearFuelFlag(ca, "canada", "Entered by hand in USD on the next statement", NOW, W, null)).toEqual({ ok: true });
    expect(await held()).toMatchObject({ canada: true, held: "Bought in Canada" });
    // A kept draft that ticked it: not counted on the list either.
    expect(await saveDraft(statementId, { hours: {}, adjustments: [], fuel: [ca, us] }, W)).toMatchObject({ ok: true });
    const listed = (await listSettlements(W)).find((s) => s.id === statementId)!;
    const fin = await finalizeSettlement(statementId, { hours: {}, adjustments: [], fuel: [ca] }, NOW, W);
    expect(fin).toMatchObject({ ok: false, error: expect.stringContaining("was bought in Canada: litres and Canadian dollars are not converted") });
    expect((await prisma.fuelTransaction.findUniqueOrThrow({ where: { id: ca } })).settlementId).toBeNull();
    // The list's total takes off the US fill only: 800 mi x $2 less $380.
    expect(listed.total).toBe(1220);
  });

  test("the trip's fuel from the card leaves it out, and says how many", async () => {
    const load = await prisma.load.create({ data: { workspaceId: W, vehicleId: truckId, loadNumber: "FCA-2", status: "completed", quotedRevenue: 900, loadedMiles: 400 } });
    expect(await importFuelForLoad(load.id, NOW, W)).toEqual({ ok: true, provider: "wex", amount: 380, gallons: 100, purchases: 1, canada: 1 });
  });

  test("its flag never blocks a fuel-tax return; another open flag still does", async () => {
    const quarterBlockers = async () => {
      const r = await iftaReturn("2026-Q4", NOW, W);
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.blockers.find((b) => b.code === "open_flags");
    };
    // Open now: the US fill with no state ("No state"), and the trip's Canadian fill.
    expect((await quarterBlockers())?.items).toEqual([await idOf("nostate")]);
    await prisma.fuelTransaction.update({ where: { id: await idOf("nostate") }, data: { purchaseState: "TX" } });
    expect(await quarterBlockers()).toBeUndefined();
  });
});
