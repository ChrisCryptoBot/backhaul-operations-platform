import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { PrismaClient } from "@prisma/client";

/**
 * Fuel review 3.2: Read card purchases reads each card account once (CARD_READS_AT_ONCE at a time) and shares its purchases out among the account's trucks; an account with one truck takes
 * everything on it whatever the unit is called; a purchase for a unit no truck on a shared account is named is left out and named (Chris, 2026-12-07). An account that cannot be reached is kept
 * on its sync cursor, so Partner Issues lists it (two of them in one row) until it reads again, and Data health counts it. At 500 trucks the run's database work does not grow with purchases.
 *
 * The card company is the WEX simulator, answered here so a call can be counted or made to fail; everything after the call is real. A workspace of its own:
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/fuel-sync.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "fsync-w";
const BIG = "fsync-big";
const NOW = new Date("2026-11-20T18:00:00Z");

const card = vi.hoisted(() => ({ calls: [] as Array<{ accountId: string; vehicleNames?: string[]; vehicleName: string | null }>, fail: new Set<string>(), extra: new Map<string, unknown[]>(), live: 0, most: 0 }));
vi.mock("@/server/partners/call", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/partners/call")>();
  const wex = await import("@/server/partners/adapters/wex");
  return {
    ...real,
    callPartner: async (capability: string, requested: unknown, input: { accountId: string; vehicleNames?: string[]; vehicleName: string | null; since: string | null; until: string | null; asOf?: number }, ...rest: unknown[]) => {
      if (capability !== "fuel_card") return (real.callPartner as (...a: unknown[]) => unknown)(capability, requested, input, ...rest);
      card.calls.push({ accountId: input.accountId, vehicleNames: input.vehicleNames, vehicleName: input.vehicleName });
      card.live += 1;
      card.most = Math.max(card.most, card.live);
      await new Promise((r) => setTimeout(r, 5));
      card.live -= 1;
      if (card.fail.has(input.accountId)) return { provider: "wex", result: { ok: false, code: "upstream_error", message: "WEX did not answer." } };
      const tx = await wex.sandboxWexClient(input.vehicleNames ?? input.vehicleName, new Date(input.asOf ?? Date.now())).transactions({ account: input.accountId, from: input.since, to: input.until });
      tx.transactions.push(...((card.extra.get(input.accountId) ?? []) as typeof tx.transactions));
      return { provider: "wex", result: { ok: true, data: wex.normalizeWex(input as never, tx) } };
    }
  };
});

const g = globalThis as unknown as { prisma?: PrismaClient };
let counting = false;
let queries = 0;

describe.skipIf(!run)("reading the fuel cards by account", () => {
  let db: PrismaClient;
  let store: typeof import("@/server/partners/fuel-store");
  let issues: typeof import("@/server/partners/issues");
  let health: typeof import("@/server/tl/data-health");
  const ids: Record<string, string> = {};
  const extraTx = (id: string, unit: string, account: string) => ({ transaction_id: id, posted_at: "2026-11-15T15:00:00Z", account, unit, merchant: { name: "Pilot", city: "Dallas", state: "TX" }, product: "DIESEL", status: "POSTED", gallons: 100, price_per_gallon: 3.8, discount_per_gallon: 0.2, total: 360 });

  const wipe = async () => {
    for (const id of [W, BIG]) {
      await db.auditEvent.deleteMany({ where: { workspaceId: id } });
      await db.workspace.deleteMany({ where: { id } });
    }
  };

  beforeAll(async () => {
    db = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
    (db as unknown as { $on: (e: "query", cb: () => void) => void }).$on("query", () => {
      if (counting) queries += 1;
    });
    g.prisma = db;
    store = await import("@/server/partners/fuel-store");
    issues = await import("@/server/partners/issues");
    health = await import("@/server/tl/data-health");
    await wipe();
    await db.workspace.create({ data: { id: W, name: "FSYNC desk", plan: "enterprise" } });
    const truck = async (name: string, account: string) => (ids[name] = (await db.vehicle.create({ data: { workspaceId: W, name, type: "dry_van", costProfile: { create: { estimatedMonthlyMiles: 10000, breakEvenRpm: 1.8, fuelCardProvider: "wex", fuelCardAccountId: account } } } })).id);
    // Three trucks on one company account, one contractor on an account of its own, and one more account that will fail.
    for (const n of ["Unit 101", "Unit 102", "Unit 103"]) await truck(n, "FLEET-0001");
    await truck("Unit 201", "OWNER-7777");
    await truck("Unit 301", "BROKE-3333");
    await truck("Unit 302", "BROKE-4444");
    card.fail.add("BROKE-3333");
    card.fail.add("BROKE-4444");
    // On the shared account, a fill for a unit the desk does not know; on the contractor's, every fill says the truck's old name.
    card.extra.set("FLEET-0001", [extraTx("wex-stranger", "Unit 999", "FLEET-0001")]);
  });
  afterAll(async () => {
    await wipe();
    await db.$disconnect();
  });

  test("one call an account, at most four at once; each truck gets its own unit's purchases; a shared account's stranger is left out and named", async () => {
    const out = await store.syncFuelCards(30, NOW, W, null);
    if (!out.ok) throw new Error(out.error);
    expect(card.calls.map((c) => c.accountId).sort()).toEqual(["BROKE-3333", "BROKE-4444", "FLEET-0001", "OWNER-7777"]);
    expect(card.calls.find((c) => c.accountId === "FLEET-0001")!.vehicleNames).toEqual(["Unit 101", "Unit 102", "Unit 103"]);
    expect(card.most).toBeLessThanOrEqual(store.CARD_READS_AT_ONCE);
    expect(out).toMatchObject({ trucks: 4, accounts: 2, unmatched: { purchases: 1, units: ["Unit 999"] } });
    expect(out.unreached).toEqual(["…3333 (Unit 301)", "…4444 (Unit 302)"]);
    // The same purchases the per-truck read kept before, each on its own truck.
    const wex = await import("@/server/partners/adapters/wex");
    for (const n of ["Unit 101", "Unit 102", "Unit 103"]) {
      const alone = wex.normalizeWex({ vehicleName: n, accountId: "FLEET-0001", since: "2026-10-21", until: "2026-11-20", zone: "America/Chicago" }, await wex.sandboxWexClient(n, NOW).transactions({ account: "FLEET-0001", from: "2026-10-21", to: "2026-11-20" }));
      const kept = await db.fuelTransaction.findMany({ where: { workspaceId: W, vehicleId: ids[n] }, select: { externalId: true } });
      expect(kept.map((k) => k.externalId).sort()).toEqual(alone.purchases.map((p) => p.id!).sort());
    }
    expect(await db.fuelTransaction.count({ where: { workspaceId: W, externalId: "wex-stranger" } })).toBe(0);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "fuel_imported" }, orderBy: { createdAt: "desc" } });
    expect(audit.summary).toContain("on 2 card accounts");
    expect(audit.summary).toContain("1 purchase for units not on the desk left out: Unit 999");
    expect(audit.summary).toContain("not reached: …3333 (Unit 301), …4444 (Unit 302)");
  });

  test("an account with one truck takes every purchase on it, whatever the card company calls the unit", async () => {
    card.extra.set("OWNER-7777", [extraTx("wex-old-name", "TRUCK 7 (OLD)", "OWNER-7777")]);
    const out = await store.syncFuelCards(30, NOW, W, null);
    if (!out.ok) throw new Error(out.error);
    expect((await db.fuelTransaction.findFirstOrThrow({ where: { workspaceId: W, externalId: "wex-old-name" } })).vehicleId).toBe(ids["Unit 201"]);
    // Read again: nothing new, nothing doubled.
    expect(out.fresh).toBe(1);
  });

  test("failing accounts are one Partner Issues row naming both, counted by Data health, and gone after a good read", async () => {
    const rows = (await issues.listIssues(W, NOW)).syncs.filter((s) => s.provider === "wex");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ capability: "fuel_card", why: "2 card accounts not reached: …3333 (Unit 301): WEX did not answer.; …4444 (Unit 302): WEX did not answer." });
    const read = await health.getDataHealth({ period: "all", terminals: null }, NOW, W);
    expect(read.fuelTax.issues.find((i) => i.key === "fuel_card_unreached")).toMatchObject({ count: 2, href: "/partners/issues" });

    card.fail.delete("BROKE-3333");
    await store.syncFuelCards(30, new Date(NOW.getTime() + 60_000), W, null);
    expect((await issues.listIssues(W, NOW)).syncs.find((s) => s.provider === "wex")).toMatchObject({ why: "Card account …4444 (Unit 302): WEX did not answer." });
    card.fail.delete("BROKE-4444");
    await store.syncFuelCards(30, new Date(NOW.getTime() + 120_000), W, null);
    expect((await issues.listIssues(W, NOW)).syncs.filter((s) => s.provider === "wex")).toEqual([]);
  });

  test("500 trucks on 100 accounts: the database work is bounded, not one read a truck or a purchase", async () => {
    await db.workspace.create({ data: { id: BIG, name: "FSYNC big", plan: "enterprise" } });
    const trucks = Array.from({ length: 500 }, (_, i) => ({ id: `fsync-big-v${i}`, workspaceId: BIG, name: `Big ${String(i).padStart(3, "0")}`, type: "dry_van" }));
    await db.vehicle.createMany({ data: trucks });
    await db.costProfile.createMany({ data: trucks.map((t, i) => ({ vehicleId: t.id, estimatedMonthlyMiles: 10000, breakEvenRpm: 1.8, fuelCardProvider: "wex", fuelCardAccountId: `BIG-${String(Math.floor(i / 5)).padStart(4, "0")}` })) });
    card.calls.length = 0;
    queries = 0;
    counting = true;
    const t0 = Date.now();
    const out = await store.syncFuelCards(30, NOW, BIG, null);
    const ms = Date.now() - t0;
    counting = false;
    if (!out.ok) throw new Error(out.error);
    const kept = await db.fuelTransaction.count({ where: { workspaceId: BIG } });
    console.log(`[fuel-sync 500 trucks] ${card.calls.length} card calls, ${out.purchases} purchases, ${kept} kept, ${queries} queries, ${ms} ms`);
    expect(card.calls).toHaveLength(100);
    expect(out).toMatchObject({ trucks: 500, accounts: 100, fresh: kept });
    expect(kept).toBeGreaterThan(5000);
    // Per 2,000 purchases: the kept keys, the file copies and the insert (which Prisma sends in two, past Postgres's bind limit); plus the trucks, the zone, the load ties, the audit.
    // Never one a truck or a purchase: 13,000 purchases take about 50.
    const bound = 10 + 6 * Math.ceil(out.purchases / 2000);
    expect(queries).toBeLessThanOrEqual(bound);
    // A second read keeps nothing new and writes nothing a purchase.
    queries = 0;
    counting = true;
    const t1 = Date.now();
    const again = await store.syncFuelCards(30, NOW, BIG, null);
    counting = false;
    console.log(`[fuel-sync 500 trucks, read again] ${queries} queries, ${Date.now() - t1} ms`);
    expect(again).toMatchObject({ ok: true, fresh: 0 });
    expect(queries).toBeLessThanOrEqual(bound);
  }, 120_000);
});
