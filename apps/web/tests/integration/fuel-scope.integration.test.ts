import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { commitFuelImport, listFuelImports, previewFuelImport, removeFuelImport } from "@/server/partners/fuel-import";
import { clearFuelFlag, reopenFuelFlag } from "@/server/partners/fuel-flags";
import { importFuelForLoad, saveFuelCard } from "@/server/partners/fuel-card";
import { syncFuelCards } from "@/server/partners/fuel-store";

/**
 * Fuel review 1.1: every Fuel write holds to the person's terminals. A person limited to Dallas cannot remove a file that holds Houston purchases, clear or reopen a Houston purchase's flag,
 * set a card on a Houston truck, read a Houston load's fuel, import a row for another terminal's truck or for no truck, or move another terminal's purchase on a re-import. `allowed` stands in
 * for the request's limit, as every scoped test does. A workspace of its own:
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/fuel-scope.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "fscope-w";
const NOW = new Date();
const dayAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString().slice(0, 10);
const DALLAS = "Dallas";

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

const HEAD = "Transaction ID,Date,Unit,Merchant,State,Product,Gallons,PPU,Net Amount,Status";
// S-1 Dallas, S-2 Houston with no state (so it carries the "No state" flag), S-3 on no truck.
const ADMIN_FILE = [HEAD, `S-1,${dayAgo(3)},Unit 101,Pilot,TX,Diesel,100,3.80,380.00,Posted`, `S-2,${dayAgo(3)},Unit 102,Somewhere,,Diesel,90,3.80,342.00,Posted`, `S-3,${dayAgo(2)},,Yard,TX,Diesel,50,3.80,190.00,Pending`].join("\n");
const HOUSTON_FILE = [HEAD, `H-1,${dayAgo(2)},Unit 102,Buc-ee's,TX,Diesel,80,3.80,304.00,Posted`].join("\n");

describe.skipIf(!run)("Fuel writes hold to the person's terminals", () => {
  let dallas = "";
  let houston = "";
  let houstonLoad = "";
  let mixed = "";
  let houstonOnly = "";
  const row = (externalId: string) => prisma.fuelTransaction.findFirstOrThrow({ where: { workspaceId: W, provider: "csv", externalId } });

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "FSCOPE desk", plan: "enterprise" } });
    dallas = (await prisma.vehicle.create({ data: { workspaceId: W, name: "Unit 101", type: "dry_van", terminal: DALLAS, costProfile: { create: { estimatedMonthlyMiles: 10000, breakEvenRpm: 1.8 } } } })).id;
    houston = (await prisma.vehicle.create({ data: { workspaceId: W, name: "Unit 102", type: "dry_van", terminal: "Houston", costProfile: { create: { estimatedMonthlyMiles: 10000, breakEvenRpm: 1.8, fuelCardProvider: "wex", fuelCardAccountId: "HOU-1" } } } })).id;
    houstonLoad = (await prisma.load.create({ data: { workspaceId: W, vehicleId: houston, loadNumber: "FS-1", status: "completed", quotedRevenue: 1000, loadedMiles: 300 } })).id;
    const a = await commitFuelImport(ADMIN_FILE, null, "admin.csv", NOW, W, null);
    if (!a.ok) throw new Error(a.error);
    mixed = a.batchId;
    const h = await commitFuelImport(HOUSTON_FILE, null, "houston.csv", NOW, W, null);
    if (!h.ok) throw new Error(h.error);
    houstonOnly = h.batchId;
  });
  afterAll(wipe);

  test("a limited person sees only files with their purchases, and cannot remove a mixed one", async () => {
    const mine = await listFuelImports(10, W, DALLAS);
    expect(mine.map((b) => b.batchId)).toEqual([mixed]);
    expect(mine[0]).toMatchObject({ rows: 1, canRemove: false });
    expect((await listFuelImports(10, W, null)).find((b) => b.batchId === mixed)).toMatchObject({ rows: 3, canRemove: true });

    expect(await removeFuelImport(mixed, NOW, W, DALLAS)).toEqual({ ok: false, error: "This file holds purchases outside your terminals. Someone who covers them removes it." });
    expect(await removeFuelImport(houstonOnly, NOW, W, DALLAS)).toEqual({ ok: false, error: "That import is not on this desk." });
    expect(await prisma.fuelTransaction.count({ where: { workspaceId: W } })).toBe(4);
    expect(await prisma.auditEvent.count({ where: { workspaceId: W, action: "fuel_csv_removed" } })).toBe(0);
  });

  test("a Houston purchase's flag cannot be cleared or reopened from Dallas", async () => {
    const s2 = (await row("txn:S-2")).id;
    expect(await clearFuelFlag(s2, "no_state", "Bought in Texas, receipt checked", NOW, W, DALLAS)).toEqual({ ok: false, error: "That purchase is not on this desk." });
    expect(await clearFuelFlag(s2, "no_state", "Bought in Texas, receipt checked", NOW, W, null)).toEqual({ ok: true });
    expect(await reopenFuelFlag(s2, "no_state", NOW, W, DALLAS)).toEqual({ ok: false, error: "That purchase is not on this desk." });
    expect(await prisma.fuelFlagReview.count({ where: { workspaceId: W, fuelTransactionId: s2 } })).toBe(1);
    expect(await reopenFuelFlag(s2, "no_state", NOW, W, null)).toEqual({ ok: true });
  });

  test("a card is set only on the person's trucks, and a load's fuel read only on theirs", async () => {
    expect(await saveFuelCard(houston, "wex", "HOU-2", NOW, W, DALLAS)).toEqual({ ok: false, error: "That truck does not exist." });
    expect(await saveFuelCard(dallas, "wex", "DAL-1", NOW, W, DALLAS)).toEqual({ ok: true, changed: true });
    expect((await prisma.costProfile.findUniqueOrThrow({ where: { vehicleId: houston } })).fuelCardAccountId).toBe("HOU-1");
    expect(await importFuelForLoad(houstonLoad, NOW, W, DALLAS)).toEqual({ ok: false, error: "That load does not exist." });
    await saveFuelCard(dallas, "", "", NOW, W, DALLAS);
  });

  test("the card read covers only the person's trucks", async () => {
    expect(await syncFuelCards(30, NOW, W, DALLAS)).toEqual({ ok: false, error: "No truck in your terminals (Dallas terminal) has a fuel card set. Add one on the truck's page." });
  });

  test("a limited person's file: another terminal's truck and a row with no truck are problems", async () => {
    const file = [HEAD, `D-1,${dayAgo(1)},Unit 101,Pilot,TX,Diesel,60,3.80,228.00,Posted`, `D-2,${dayAgo(1)},Unit 102,Pilot,TX,Diesel,60,3.80,228.00,Posted`, `D-3,${dayAgo(1)},,Pilot,TX,Diesel,60,3.80,228.00,Posted`].join("\n");
    const p = await previewFuelImport(file, null, NOW, W, DALLAS);
    if (!p.ok) throw new Error(p.error);
    expect(p).toMatchObject({ total: 3, ready: 1, problemCount: 2 });
    expect(p.problems.map((x) => x.errors[0])).toEqual(["Truck Unit 102 is not in your terminals.", "No truck in your terminals matches this row (by name or card account). Someone who covers every terminal can import it."]);
    // Not limited: the same file imports all three (one with no truck, as before).
    const all = await previewFuelImport(file, null, NOW, W, null);
    expect(all).toMatchObject({ ok: true, ready: 3, problemCount: 0 });
  });

  test("a re-import from Dallas moves only Dallas purchases", async () => {
    const again = [HEAD, `S-1,${dayAgo(3)},Unit 101,Pilot,TX,Diesel,100,3.80,380.00,Reversed`, `S-2,${dayAgo(3)},Unit 102,Somewhere,,Diesel,90,3.80,342.00,Reversed`].join("\n");
    const r = await commitFuelImport(again, null, "again.csv", NOW, W, DALLAS);
    expect(r).toMatchObject({ ok: true, created: 0, updated: 1 });
    expect((await row("txn:S-1")).status).toBe("void");
    expect((await row("txn:S-2")).status).toBe("settled");
    // Every import here is audited at the same NOW, so the row is found by its file, not by being newest.
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "fuel_csv_imported", summary: { contains: "again.csv" } } });
    expect(audit.summary).toContain("1 already on the desk in other terminals (left as they are)");
  });

  test("someone not limited removes the mixed file whole", async () => {
    expect(await removeFuelImport(mixed, NOW, W, null)).toEqual({ ok: true, removed: 3 });
  });
});
