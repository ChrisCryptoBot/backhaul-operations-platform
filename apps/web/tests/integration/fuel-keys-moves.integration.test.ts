import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import type { PurchaseOut } from "@/server/partners/call";

/**
 * Fuel review Phase 5 (Chris, 2026-12-07):
 *   - A read that moves kept purchases on (pending to settled, settled to void) names them in its ONE audit row, with the charge before and after; every move is in the row's details.
 *   - A purchase with no id from the card is keyed by its moment when it has one, so two identical fills on one day are two purchases. A purchase kept before under the old day key is found
 *     again, never doubled, and answers to one purchase of a read only, the same one whatever the order. With neither id nor moment it is keyed by its day and counted.
 * The card company is answered here (a list the test changes between reads); everything after the call is real. A workspace of its own:
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/fuel-keys-moves.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "fkm-w";
const NOW = new Date("2026-11-20T18:00:00Z");

const card = vi.hoisted(() => ({ purchases: [] as unknown[] }));
vi.mock("@/server/partners/call", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/partners/call")>();
  return {
    ...real,
    callPartner: async (capability: string, ...rest: unknown[]) => {
      if (capability !== "fuel_card") return (real.callPartner as (...a: unknown[]) => unknown)(capability, ...rest);
      return { provider: "wex", result: { ok: true, data: { purchases: card.purchases } } };
    }
  };
});

const { storePurchases, newTally, syncFuelCards, tallyWords } = await import("@/server/partners/fuel-store");

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

const fill = (over: Partial<PurchaseOut>): PurchaseOut => ({ on: "2026-11-18", gallons: 100, amount: 380, location: "Pilot, Dallas, TX", state: "TX", product: "road_diesel", status: "settled", ...over });

describe.skipIf(!run)("Fuel keys and status moves, Phase 5", () => {
  let truck = "";
  const kept = () => prisma.fuelTransaction.findMany({ where: { workspaceId: W }, orderBy: { externalId: "asc" }, select: { externalId: true, status: true, amount: true } });

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "FKM desk", plan: "enterprise" } });
    truck = (await prisma.vehicle.create({ data: { workspaceId: W, name: "Unit 101", type: "dry_van", costProfile: { create: { estimatedMonthlyMiles: 10000, breakEvenRpm: 1.8, fuelCardProvider: "wex", fuelCardAccountId: "FKM-1" } } } })).id;
  });
  afterAll(wipe);

  test("a run that settles two pending purchases writes one audit naming both, with the money change", async () => {
    card.purchases = [fill({ id: "m-1", status: "pending", amount: 400 }), fill({ id: "m-2", on: "2026-11-19", status: "pending", amount: 250, gallons: 60 })];
    const first = await syncFuelCards(30, NOW, W, null);
    expect(first).toMatchObject({ ok: true, fresh: 2, moved: 0 });
    card.purchases = [fill({ id: "m-1", status: "settled", amount: 412.37 }), fill({ id: "m-2", on: "2026-11-19", status: "settled", amount: 250, gallons: 60 })];
    const second = await syncFuelCards(30, new Date(NOW.getTime() + 60_000), W, null);
    expect(second).toMatchObject({ ok: true, fresh: 0, moved: 2 });
    const audits = await prisma.auditEvent.findMany({ where: { workspaceId: W, action: "fuel_imported" }, orderBy: { createdAt: "asc" } });
    expect(audits).toHaveLength(2);
    expect(audits[1]!.summary).toContain("2 purchases moved on: Unit 101 2026-11-18 pending to settled, $400.00 to $412.37, Unit 101 2026-11-19 pending to settled");
    expect(audits[1]!.after).toEqual({ "Moved on 1": "Unit 101 2026-11-18 pending to settled, $400.00 to $412.37", "Moved on 2": "Unit 101 2026-11-19 pending to settled" });
    expect((await kept()).find((k) => k.externalId === "m-1")).toMatchObject({ status: "settled" });
    // Read again: nothing moves, nothing is named.
    card.purchases = [fill({ id: "m-1", status: "settled", amount: 412.37 })];
    expect(await syncFuelCards(30, new Date(NOW.getTime() + 120_000), W, null)).toMatchObject({ ok: true, moved: 0 });
  });

  test("the words name the first five and count the rest", () => {
    const t = newTally();
    for (let i = 0; i < 7; i++) t.moves.push({ vehicleId: "v", on: `2026-11-0${i + 1}`, from: "settled", to: "void", was: 10, now: 10 });
    const w = tallyWords(t, () => "Unit 9");
    expect(w.summary).toBe("; 7 purchases moved on: Unit 9 2026-11-01 settled to void, Unit 9 2026-11-02 settled to void, Unit 9 2026-11-03 settled to void, Unit 9 2026-11-04 settled to void, Unit 9 2026-11-05 settled to void and 2 more");
    expect(Object.keys(w.after)).toHaveLength(7);
  });

  test("no id: two identical fills at different times on one day are two purchases; read again, nothing doubles", async () => {
    const a = fill({ on: "2026-11-10", purchasedAt: "2026-11-10T14:00:00Z" });
    const b = fill({ on: "2026-11-10", purchasedAt: "2026-11-10T14:20:00Z" });
    const t = newTally();
    expect(await storePurchases("wex", [a, b], { workspaceId: W, vehicleId: truck }, t)).toBe(2);
    expect(t.dayKeyed).toBe(0);
    expect(await storePurchases("wex", [b, a], { workspaceId: W, vehicleId: truck })).toBe(0);
    expect((await kept()).filter((k) => k.externalId.startsWith("2026-11-10:")).map((k) => k.externalId)).toEqual(["2026-11-10:14:00:00:380:100", "2026-11-10:14:20:00:380:100"]);
  });

  test("a purchase kept under the old day key is found again, by one purchase only, the same one in any order", async () => {
    // Kept before Fuel review 5.1: keyed by its day alone.
    await prisma.fuelTransaction.create({ data: { workspaceId: W, provider: "wex", externalId: "2026-11-12:380:100", vehicleId: truck, postedAt: new Date("2026-11-12T12:00:00Z"), product: "road_diesel", status: "pending", gallons: 100, amount: 380 } });
    const a = fill({ on: "2026-11-12", purchasedAt: "2026-11-12T09:00:00Z" });
    const t = newTally();
    expect(await storePurchases("wex", [a], { workspaceId: W, vehicleId: truck }, t)).toBe(0);
    // The old row was found and moved on (pending to settled), not kept again.
    expect(t.moves).toHaveLength(1);
    // A second identical fill that day is its own purchase; the old row stays with the first.
    const b = fill({ on: "2026-11-12", purchasedAt: "2026-11-12T16:00:00Z" });
    expect(await storePurchases("wex", [a, b], { workspaceId: W, vehicleId: truck })).toBe(1);
    expect(await storePurchases("wex", [b, a], { workspaceId: W, vehicleId: truck })).toBe(0);
    expect((await kept()).filter((k) => k.externalId.startsWith("2026-11-12:")).map((k) => k.externalId)).toEqual(["2026-11-12:16:00:00:380:100", "2026-11-12:380:100"]);
  });

  test("no id and no time: keyed by the day, counted; two identical fills that day are kept once", async () => {
    const t = newTally();
    expect(await storePurchases("wex", [fill({ on: "2026-11-14" }), fill({ on: "2026-11-14" })], { workspaceId: W, vehicleId: truck }, t)).toBe(1);
    expect(t.dayKeyed).toBe(2);
    expect(tallyWords(t, () => "Unit 101").summary).toBe("; 2 purchases with no id or time from the card (identical fills on one day are kept once)");
  });
});
