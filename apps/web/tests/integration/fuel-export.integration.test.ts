import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { fuelExportRows, listFuel, storePurchases } from "@/server/partners/fuel-store";
import { buildExport } from "@/server/tl/exports";

/**
 * Fuel review 3.1: the Fuel screen reads its period's flag counts and Flagged list from the one flag reading (each purchase's day and terminal kept with it) instead of reading every id in the
 * period, and the Fuel file is one pass that keeps the screen's period, terminals and tab. Old figures must still hold: the counts are for the terminals in view, a purchase on no truck only in
 * the whole-fleet view, and the Flagged list newest first. A workspace of its own:
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/fuel-export.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "fexp-w";
const NOW = new Date("2026-11-20T18:00:00Z");

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("the Fuel screen and file at scale", () => {
  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "FEXP desk", plan: "enterprise" } });
    const truck = async (name: string, terminal: string) => (await prisma.vehicle.create({ data: { workspaceId: W, name, type: "dry_van", terminal, tankCapacityGallons: 200, costProfile: { create: { estimatedMonthlyMiles: 10000, breakEvenRpm: 1.8 } } } })).id;
    const dallas = await truck("Unit 101", "Dallas");
    const houston = await truck("Unit 102", "Houston");
    const P = (id: string, on: string, minute: number, over: Record<string, unknown> = {}) => ({ id, on, purchasedAt: `${on}T15:${String(minute).padStart(2, "0")}:00Z`, gallons: 100, amount: 380, location: "Pilot, Dallas, TX", state: "TX", product: "road_diesel" as const, status: "settled" as const, pricePerGallon: 3.8, ...over });
    // Dallas: a possible-duplicate pair on the 10th and a plain fill on the 12th. Houston: a fill with no state on the 11th. No truck: a fill on the 13th (flagged "No truck").
    await storePurchases("wex", [P("d-a", "2026-11-10", 0), P("d-b", "2026-11-10", 5), P("d-plain", "2026-11-12", 0, { amount: 300, gallons: 80, pricePerGallon: 3.75 })], { workspaceId: W, vehicleId: dallas });
    await storePurchases("wex", [P("h-nostate", "2026-11-11", 0, { state: null, location: "Pilot" })], { workspaceId: W, vehicleId: houston });
    await storePurchases("wex", [P("loose", "2026-11-13", 0)], { workspaceId: W, vehicleId: null });
    // Old enough to be outside a 30-day view but inside the flag reading's window.
    await storePurchases("wex", [P("old-a", "2026-09-01", 0), P("old-b", "2026-09-01", 3)], { workspaceId: W, vehicleId: dallas });
  });
  afterAll(wipe);

  const extId = async (id: string) => (await prisma.fuelTransaction.findUniqueOrThrow({ where: { id } })).externalId;

  test("the counts are for the period and terminals in view, without reading every id", async () => {
    const all = await listFuel({ days: 30 }, NOW, W);
    expect(all.total).toBe(5);
    expect(all.flags).toMatchObject({ purchases: 4, byCode: { duplicate: 2, no_state: 1, no_truck: 1 }, partial: false, completeFrom: null });
    const dallas = await listFuel({ days: 30, terminal: "Dallas" }, NOW, W);
    expect(dallas.total).toBe(3);
    expect(dallas.flags).toMatchObject({ purchases: 2, byCode: { duplicate: 2 } });
    // A purchase on no truck is in no terminal's view.
    const both = await listFuel({ days: 30, terminal: ["Dallas", "Houston"] }, NOW, W);
    expect(both.flags).toMatchObject({ purchases: 3, byCode: { duplicate: 2, no_state: 1 } });
    expect(both.flags.byCode.no_truck).toBeUndefined();
    // The terminal match is exact, as the database's is.
    expect((await listFuel({ days: 30, terminal: "dallas" }, NOW, W)).flags.purchases).toBe(0);
  });

  test("the Flagged list is the in-view flagged purchases, newest first, a page at a time", async () => {
    const out = await listFuel({ days: 30, flagged: true }, NOW, W);
    expect(out.total).toBe(4);
    expect(await Promise.all(out.rows.map((r) => extId(r.id)))).toEqual(["loose", "h-nostate", "d-a", "d-b"]);
    const ninety = await listFuel({ days: 90, flagged: true, terminal: "Dallas" }, NOW, W);
    expect(await Promise.all(ninety.rows.map((r) => extId(r.id)))).toEqual(["d-a", "d-b", "old-a", "old-b"]);
  });

  test("the file keeps the screen's tab and terminals, in one pass, and says when it stopped", async () => {
    const flagged = await fuelExportRows({ days: 30, flagged: true, terminal: "Dallas" }, 25_000, NOW, W);
    expect(flagged).toMatchObject({ cut: false, completeFrom: null });
    expect(await Promise.all(flagged.rows.map((r) => extId(r.id)))).toEqual(["d-a", "d-b"]);
    expect(flagged.rows[0]!.flags.open.map((f) => f.code)).toEqual(["duplicate"]);
    const every = await fuelExportRows({ days: 30 }, 25_000, NOW, W);
    expect(every.rows).toHaveLength(5);
    const cut = await fuelExportRows({ days: 30 }, 2, NOW, W);
    expect(cut).toMatchObject({ cut: true });
    expect(cut.rows).toHaveLength(2);
    expect((await fuelExportRows({ days: 30, flagged: true }, 3, NOW, W)).cut).toBe(true);
    // The file's name says the tab (and, when it stopped, where).
    expect((await buildExport("fuel", { days: "30", flagged: "1" }, NOW))!.filename).toMatch(/^truelane-desk-fuel-30d-flagged-\d{4}-\d{2}-\d{2}\.csv$/);
  });
});
