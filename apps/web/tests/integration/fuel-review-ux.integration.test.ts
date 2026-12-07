import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { commitFuelImport, listFuelImports, previewFuelImport, removeFuelImport } from "@/server/partners/fuel-import";
import { CLEAR_AT_ONCE, clearFuelFlags, readFlags } from "@/server/partners/fuel-flags";
import { clearsTogether, FLAG_CODES, ONE_AT_A_TIME } from "@/lib/fuel-exceptions";

/**
 * Fuel review Phase 4 (Chris, 2026-12-07):
 *   - 4.1 "Clear N with one reason": one flag that may be cleared together, on the ticked purchases, all or nothing, inside the person's terminals; one review and one audit row a purchase.
 *     Possible duplicate, Over tank size, Charge does not add up and Nothing charged are refused (one at a time).
 *   - 4.2 the import preview names the flags the import would open, by flag with line numbers (a row doubling a kept fill included); removing an import records why; the list of imports keeps
 *     the newest imports however many removals there were.
 * A workspace of its own:
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/fuel-review-ux.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "fux-w";
const NOW = new Date();
const dayAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString().slice(0, 10);

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

const HEAD = "Transaction ID,Date,Unit,Merchant,State,Product,Gallons,PPU,Net Amount,Status";
// Three no-state fills (two Dallas, one Houston) and a duplicate pair on Unit 101.
const FILE = [
  HEAD,
  `N-1,${dayAgo(5)},Unit 101,Somewhere,,Diesel,100,3.80,380.00,Posted`,
  `N-2,${dayAgo(4)},Unit 101,Somewhere,,Diesel,90,3.80,342.00,Posted`,
  `N-3,${dayAgo(4)},Unit 102,Somewhere,,Diesel,80,3.80,304.00,Posted`,
  `D-1,${dayAgo(3)},Unit 101,Pilot,TX,Diesel,110,3.80,418.00,Posted`,
  `D-2,${dayAgo(3)},Unit 101,Pilot,TX,Diesel,110,3.80,418.00,Posted`
].join("\n");

describe.skipIf(!run)("Fuel flag review and import, Phase 4", () => {
  const id = async (externalId: string) => (await prisma.fuelTransaction.findFirstOrThrow({ where: { workspaceId: W, externalId: `txn:${externalId}` } })).id;
  let batch = "";

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "FUX desk", plan: "enterprise" } });
    for (const [name, terminal] of [["Unit 101", "Dallas"], ["Unit 102", "Houston"]] as const) await prisma.vehicle.create({ data: { workspaceId: W, name, type: "dry_van", terminal, tankCapacityGallons: 200, costProfile: { create: { estimatedMonthlyMiles: 10000, breakEvenRpm: 1.8 } } } });
    const out = await commitFuelImport(FILE, null, "phase4.csv", NOW, W, null);
    if (!out.ok) throw new Error(out.error);
    batch = out.batchId;
  });
  afterAll(wipe);

  test("which flags clear together", () => {
    expect([...ONE_AT_A_TIME].sort()).toEqual(["charge_mismatch", "duplicate", "over_capacity", "zero_amount"]);
    expect(FLAG_CODES.filter(clearsTogether)).toEqual(["canada", "price_high", "price_low", "discount_over_price", "non_diesel", "no_state", "no_truck"]);
  });

  test("a money-risk flag is never cleared together; the list is capped at a page", async () => {
    expect(await clearFuelFlags([await id("D-1"), await id("D-2")], "duplicate", "Two tanks", NOW, W, null)).toEqual({ ok: false, error: '"Possible duplicate" is cleared one purchase at a time, with the receipt checked.' });
    expect(await clearFuelFlags(Array.from({ length: CLEAR_AT_ONCE + 1 }, (_, i) => `x${i}`), "no_state", "States checked", NOW, W, null)).toMatchObject({ ok: false, error: `Clear at most ${CLEAR_AT_ONCE} purchases at once.` });
    expect(await clearFuelFlags([await id("N-1")], "no_state", "ok", NOW, W, null)).toMatchObject({ ok: false, error: "Say why it is all right (a few words)." });
  });

  test("all or nothing: a Houston purchase stops a Dallas person's clear; a purchase without the flag stops anyone's", async () => {
    const three = [await id("N-1"), await id("N-2"), await id("N-3")];
    expect(await clearFuelFlags(three, "no_state", "States checked on the receipts", NOW, W, "Dallas")).toEqual({ ok: false, error: "That purchase is not on this desk. Nothing was cleared." });
    const withDup = [await id("N-1"), await id("D-1")];
    expect((await clearFuelFlags(withDup, "no_state", "States checked on the receipts", NOW, W, null)) as { error: string }).toMatchObject({ ok: false });
    expect(await prisma.fuelFlagReview.count({ where: { workspaceId: W } })).toBe(0);
  });

  test("three No state fills cleared with one reason: three reviews, three audit rows with that reason; the duplicate pair is still open", async () => {
    const three = [await id("N-1"), await id("N-2"), await id("N-3")];
    expect(await clearFuelFlags(three, "no_state", "States checked on the receipts", NOW, W, null)).toEqual({ ok: true, cleared: 3 });
    const audit = await prisma.auditEvent.findMany({ where: { workspaceId: W, action: "fuel_flag_cleared" } });
    expect(audit).toHaveLength(3);
    expect(new Set(audit.map((a) => a.reason))).toEqual(new Set(["States checked on the receipts"]));
    const reading = await readFlags(new Date(NOW.getTime() - 200 * 86_400_000), W);
    for (const i of three) expect(reading.byId.get(i)!.open).toEqual([]);
    expect(reading.byId.get(await id("D-1"))!.open.map((f) => f.code)).toEqual(["duplicate"]);
    // Again: already cleared, nothing doubled.
    expect(await clearFuelFlags(three, "no_state", "States checked on the receipts", NOW, W, null)).toMatchObject({ ok: false });
  });

  test("the preview names the flags the import would open, with lines, a kept fill's double included", async () => {
    const next = [HEAD, `P-1,${dayAgo(3)},Unit 101,Pilot,TX,Diesel,110,3.80,418.00,Posted`, `P-2,${dayAgo(2)},Unit 102,Nowhere,,Diesel,70,3.80,266.00,Posted`, `P-3,${dayAgo(1)},Unit 102,Pilot,TX,Diesel,60,3.80,228.00,Posted`].join("\n");
    const p = await previewFuelImport(next, null, NOW, W, null);
    if (!p.ok) throw new Error(p.error);
    expect(p.flags).toEqual({ purchases: 2, byCode: [{ code: "duplicate", count: 1, lines: [2] }, { code: "no_state", count: 1, lines: [3] }] });
  });

  test("removing an import records why; the screen's call needs one", async () => {
    expect(await removeFuelImport(batch, NOW, W, null, "  ")).toEqual({ ok: false, error: "Say why this import is removed (a few words)." });
    // A flag clearance is not a statement: the file can go. Its reviews go with its purchases.
    expect(await removeFuelImport(batch, NOW, W, null, "Wrong   month's file")).toEqual({ ok: true, removed: 5 });
    expect((await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "fuel_csv_removed", entityId: batch } })).reason).toBe("Wrong month's file");
  });

  test("many removals do not push imports out of the list", async () => {
    const made: string[] = [];
    for (let i = 0; i < 4; i++) {
      const out = await commitFuelImport([HEAD, `L-${i},${dayAgo(10 + i)},Unit 101,Pilot,TX,Diesel,50,3.80,190.00,Posted`].join("\n"), null, `l${i}.csv`, new Date(NOW.getTime() + (i + 1) * 1000), W, null);
      if (!out.ok) throw new Error(out.error);
      made.push(out.batchId);
    }
    // Ten removals written after them (as a busy desk's history would hold).
    for (let i = 0; i < 10; i++) await prisma.auditEvent.create({ data: { workspaceId: W, entity: "fleet", entityId: `r${i}`, action: "fuel_csv_removed", summary: "x", actor: "Test", createdAt: new Date(NOW.getTime() + 60_000 + i) } });
    const list = await listFuelImports(3, W, null);
    expect(list.map((b) => b.batchId)).toEqual([made[3], made[2], made[1]]);
    expect(list.every((b) => !b.removed)).toBe(true);
    expect((await listFuelImports(10, W, null)).find((b) => b.batchId === batch)).toMatchObject({ removed: true, rows: 0 });
  });
});
