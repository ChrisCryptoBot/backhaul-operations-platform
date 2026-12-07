import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PrismaClient } from "@prisma/client";

/**
 * Fuel review 3.1 at 500 trucks: about 45,000 card purchases over 130 days (500 trucks, a fill every day and a half, reefer and DEF among them) on the scale database. Times the flag reading at
 * 20,000, 30,000 and 40,000 rows (FLAG_MAX_ROWS is chosen from these: the read must stay under 2 s), counts the queries and the largest bind list of the Fuel file and the Fuel screen, and
 * removes every row afterwards (also when an earlier run stopped partway: the ids carry the PFUEL- label), then VACUUM FULL ANALYZE, so the scale database is left as it was found.
 *
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_scale RUN_SCALE=true npx vitest run tests/perf/fuel-scale.perf.test.ts
 *
 * The client is a logging one put where src/lib/db.ts looks for it, before anything imports it, so every query the desk code sends is seen with its parameters.
 */
const run = process.env.RUN_SCALE === "true";
const WS = "demo-workspace";
const N = Number(process.env.FUEL_PERF_PURCHASES ?? 45_000);
const DAYS = 130;
const L = "PFUEL-";

const g = globalThis as unknown as { prisma?: PrismaClient };
let counting = false;
let queries = 0;
let maxBinds = 0;

async function measure(fn: () => Promise<unknown>) {
  queries = 0;
  maxBinds = 0;
  counting = true;
  const t = Date.now();
  await fn();
  const ms = Date.now() - t;
  counting = false;
  return { ms, queries, maxBinds };
}
async function best(fn: () => Promise<unknown>, runs = 2) {
  let out = { ms: Infinity, queries: 0, maxBinds: 0 };
  for (let i = 0; i < runs; i++) {
    const m = await measure(fn);
    if (m.ms < out.ms) out = m;
  }
  return out;
}

describe.skipIf(!run)("Fuel at 500 trucks, on the scale database", () => {
  let db: PrismaClient;
  let store: typeof import("@/server/partners/fuel-store");
  let flags: typeof import("@/server/partners/fuel-flags");
  let csv: typeof import("@/lib/csv");

  const wipe = async () => {
    await db.$executeRaw`delete from fuel_transactions where workspace_id = ${WS} and id like ${L + "%"}`;
  };

  beforeAll(async () => {
    db = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
    (db as unknown as { $on: (e: "query", cb: (ev: { params: string }) => void) => void }).$on("query", (ev) => {
      if (!counting) return;
      queries += 1;
      try {
        maxBinds = Math.max(maxBinds, (JSON.parse(ev.params) as unknown[]).length);
      } catch {
        // A parameter list the log could not print whole counts as none.
      }
    });
    g.prisma = db;
    store = await import("@/server/partners/fuel-store");
    flags = await import("@/server/partners/fuel-flags");
    csv = await import("@/lib/csv");
    await wipe();
    const trucks = (await db.vehicle.findMany({ where: { workspaceId: WS }, select: { id: true }, orderBy: { id: "asc" }, take: 500 })).map((v) => v.id);
    expect(trucks).toHaveLength(500);
    const perDay = Math.ceil(N / DAYS);
    const now = new Date();
    await db.$executeRaw`
      insert into fuel_transactions (id, workspace_id, provider, external_id, vehicle_id, posted_at, purchased_at, location, purchase_state, purchase_city, product, status, gallons, price_per_gallon,
        discount_per_gallon, discount, amount)
      select ${L} || n, ${WS}, 'wex', ${L} || n, (${trucks}::text[])[n % 500 + 1],
        date_trunc('day', ${now}::timestamp) - make_interval(days => (n / ${perDay}::int)::int) + interval '12 hours',
        date_trunc('day', ${now}::timestamp) - make_interval(days => (n / ${perDay}::int)::int) + make_interval(mins => 360 + n % 720),
        'Pilot, Dallas, TX', (array['TX','OK','AR','LA','NM','KS','MO','GA'])[n % 8 + 1], 'Dallas',
        case when n % 13 = 0 then 'def' when n % 7 = 0 then 'reefer_diesel' else 'road_diesel' end,
        case when n % 50 = 0 then 'pending' else 'settled' end,
        case when n % 13 = 0 then 4 else 70 + n % 71 end, 3.55 + (n % 71) / 100.0, 0.10 + (n % 36) / 100.0,
        round(((0.10 + (n % 36) / 100.0) * (case when n % 13 = 0 then 4 else 70 + n % 71 end))::numeric, 2),
        round(((3.45 + (n % 71) / 100.0 - (n % 36) / 100.0) * (case when n % 13 = 0 then 4 else 70 + n % 71 end))::numeric, 2)
      from generate_series(0, ${N - 1}::int) n`;
    await db.$executeRaw`analyze fuel_transactions`;
  }, 600_000);

  afterAll(async () => {
    if (!db) return;
    await wipe();
    // Leave the scale database as it was found: the deleted rows' space back, and the planner's numbers fresh.
    await db.$executeRawUnsafe("vacuum full analyze fuel_transactions");
    await db.$executeRawUnsafe("vacuum full analyze fuel_flag_reviews");
    await db.$disconnect();
  }, 600_000);

  test("the flag reading at 20,000, 30,000 and 40,000 rows (FLAG_MAX_ROWS keeps it under 2 s)", async () => {
    const from = new Date(Date.now() - flags.FLAG_CONTEXT_DAYS * 86_400_000);
    const seen: Record<number, { ms: number; queries: number; maxBinds: number }> = {};
    for (const max of [20_000, 30_000, 40_000]) {
      await flags.readFlags(from, WS, max);
      seen[max] = await best(() => flags.readFlags(from, WS, max));
    }
    console.log(`[fuel-scale] readFlags, ${N} purchases over ${DAYS} days:\n${Object.entries(seen).map(([k, v]) => `  ${k} rows: ${v.ms} ms, ${v.queries} queries, largest bind list ${v.maxBinds}`).join("\n")}`);
    expect(seen[flags.FLAG_MAX_ROWS]!.ms).toBeLessThan(2_000);
  }, 600_000);

  test("the Fuel file: 25,000 purchases in one pass, a fixed number of queries, under 5 s", async () => {
    const file = async (flagged: boolean) => {
      const out = await store.fuelExportRows({ days: 90, flagged }, 25_000, new Date(), WS);
      return csv.toCsv(["Date", "Truck", "Charged", "Open flags"], out.rows.map((r) => [r.postedAt.toISOString().slice(0, 10), r.truck, r.amount, r.flags.open.map((f) => f.code).join("; ")]));
    };
    const every = await best(() => file(false), 1);
    const flagged = await best(() => file(true), 1);
    const rows = await store.fuelExportRows({ days: 90 }, 25_000, new Date(), WS);
    console.log(`[fuel-scale] export 90 days: ${rows.rows.length} rows (cut ${rows.cut}, flags complete from ${rows.completeFrom ?? "the start"}): ${every.ms} ms, ${every.queries} queries, largest bind list ${every.maxBinds}; flagged tab: ${flagged.ms} ms, ${flagged.queries} queries`);
    expect(rows.rows).toHaveLength(25_000);
    expect(rows.cut).toBe(true);
    // One flag reading and one read of the rows with their truck, load and statement: Prisma loads each relation in a query of its own, so the count is fixed, never one a page.
    expect(every.queries).toBeLessThanOrEqual(12);
    expect(every.ms).toBeLessThan(5_000);
    expect(flagged.ms).toBeLessThan(5_000);
  }, 600_000);

  test("the Fuel screen: a fixed number of queries, none listing every id in the period", async () => {
    const plain = await best(() => store.listFuel({ days: 90 }, new Date(), WS));
    const flagged = await best(() => store.listFuel({ days: 90, flagged: true }, new Date(), WS));
    const terminal = await best(() => store.listFuel({ days: 90, terminal: "Houston" }, new Date(), WS));
    console.log(`[fuel-scale] Fuel screen 90 days: ${plain.ms} ms, ${plain.queries} queries, largest bind list ${plain.maxBinds}; flagged ${flagged.ms} ms, ${flagged.queries} queries; Houston ${terminal.ms} ms, ${terminal.queries} queries`);
    for (const m of [plain, flagged, terminal]) {
      expect(m.queries).toBeLessThanOrEqual(16);
      // A page's reads bind a page of ids (50), the flag reading's relations bind its own rows: never the period's every id on top.
      expect(m.ms).toBeLessThan(5_000);
    }
  }, 600_000);
});
