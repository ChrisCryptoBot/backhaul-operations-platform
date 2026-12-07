import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PrismaClient } from "@prisma/client";

/**
 * IFTA review M3 at 500 trucks, on the scale database: a finished quarter with 45,000 purchases and 15,000 more since, so Fuel's context (the quarter's start to now) holds 60,000, past one
 * Fuel reading (30,000). Times the flag reading over the quarter's own window at 30,000, 40,000, 50,000 and 55,000 rows (the cap is kept if 50,000 reads in about 4 s: Chris, Phase 5) and the
 * whole return, which must read its flags from the quarter (no "read in part") so it can be filed. Every row carries the PIFTA- label and is removed afterwards (also when an earlier run
 * stopped partway), then VACUUM FULL ANALYZE, so the scale database is left as it was found.
 *
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_scale RUN_SCALE=true npx vitest run tests/perf/ifta-flags.perf.test.ts
 */
const run = process.env.RUN_SCALE === "true";
const WS = "demo-workspace";
const IN_QUARTER = 45_000;
const AFTER = 15_000;
const L = "PIFTA-";
const Q = "2026-Q3";
// Q3 2026 in Chicago: Jul 1 05:00Z to Oct 1 05:00Z (92 days).
const Q_START = new Date("2026-07-01T05:00:00Z");
const Q_DAYS = 92;
const AFTER_START = new Date("2026-10-01T05:00:00Z");
const AFTER_DAYS = 60;

const g = globalThis as unknown as { prisma?: PrismaClient };

async function timed<T>(fn: () => Promise<T>, runs = 2): Promise<{ ms: number; out: T }> {
  let best = { ms: Infinity, out: undefined as T };
  for (let i = 0; i < runs; i++) {
    const t = Date.now();
    const out = await fn();
    const ms = Date.now() - t;
    if (ms < best.ms) best = { ms, out };
  }
  return best;
}

describe.skipIf(!run)("IFTA fuel flags at 500 trucks, on the scale database", () => {
  let db: PrismaClient;
  let flags: typeof import("@/server/partners/fuel-flags");
  let ret: typeof import("@/server/partners/ifta-return");

  const wipe = async () => {
    await db.$executeRaw`delete from fuel_transactions where workspace_id = ${WS} and id like ${L + "%"}`;
  };
  const seed = async (count: number, start: Date, days: number, offset: number) => {
    const trucks = (await db.vehicle.findMany({ where: { workspaceId: WS }, select: { id: true }, orderBy: { id: "asc" }, take: 500 })).map((v) => v.id);
    expect(trucks).toHaveLength(500);
    const perDay = Math.ceil(count / days);
    await db.$executeRaw`
      insert into fuel_transactions (id, workspace_id, provider, external_id, vehicle_id, posted_at, purchased_at, location, purchase_state, purchase_city, product, status, gallons, price_per_gallon,
        discount_per_gallon, discount, amount, tax_paid)
      select ${L} || (n + ${offset}::int), ${WS}, 'wex', ${L} || (n + ${offset}::int), (${trucks}::text[])[n % 500 + 1],
        ${start}::timestamp + make_interval(days => (n / ${perDay}::int)::int) + interval '12 hours',
        ${start}::timestamp + make_interval(days => (n / ${perDay}::int)::int) + make_interval(mins => 360 + n % 600),
        'Pilot, Dallas, TX', (array['TX','OK','AR','LA','NM','KS','MO','GA'])[n % 8 + 1], 'Dallas',
        case when n % 13 = 0 then 'def' when n % 7 = 0 then 'reefer_diesel' else 'road_diesel' end,
        case when n % 50 = 0 then 'pending' else 'settled' end,
        case when n % 13 = 0 then 4 else 70 + n % 71 end, 3.55 + (n % 71) / 100.0, 0.10 + (n % 36) / 100.0,
        round(((0.10 + (n % 36) / 100.0) * (case when n % 13 = 0 then 4 else 70 + n % 71 end))::numeric, 2),
        round(((3.45 + (n % 71) / 100.0 - (n % 36) / 100.0) * (case when n % 13 = 0 then 4 else 70 + n % 71 end))::numeric, 2),
        true
      from generate_series(0, ${count - 1}::int) n`;
  };

  beforeAll(async () => {
    db = new PrismaClient();
    g.prisma = db;
    flags = await import("@/server/partners/fuel-flags");
    ret = await import("@/server/partners/ifta-return");
    await wipe();
    await seed(IN_QUARTER, Q_START, Q_DAYS, 0);
    await seed(AFTER, AFTER_START, AFTER_DAYS, IN_QUARTER);
    await db.$executeRaw`analyze fuel_transactions`;
  }, 600_000);

  afterAll(async () => {
    if (!db) return;
    await wipe();
    await db.$executeRawUnsafe("vacuum full analyze fuel_transactions");
    await db.$disconnect();
  }, 600_000);

  test("the quarter's own flag reading at 30,000 to 55,000 rows, and the whole return (read from the quarter, not in part)", async () => {
    const now = new Date("2026-12-07T15:00:00Z");
    const from = new Date(Q_START.getTime() - 86_400_000);
    const to = new Date(AFTER_START.getTime() + 2 * 86_400_000);
    const seen: Record<number, number> = {};
    for (const max of [30_000, 40_000, 50_000, ret.IFTA_FLAG_MAX_ROWS]) {
      await flags.readFlags(from, WS, max, to);
      seen[max] = (await timed(() => flags.readFlags(from, WS, max, to))).ms;
    }
    const context = await db.fuelTransaction.count({ where: { workspaceId: WS, postedAt: { gte: flags.flagContextStart(Q_START, now) } } });
    const whole = await timed(() => ret.iftaReturn(Q, now, WS));
    const r = whole.out;
    if (!r.ok) throw new Error(r.error);
    console.log(
      `[ifta-flags] ${IN_QUARTER} purchases in ${Q}, ${AFTER} since (Fuel's context ${context}):\n${Object.entries(seen)
        .map(([k, v]) => `  quarter reading, ${k} rows: ${v} ms`)
        .join("\n")}\n  whole return: ${whole.ms} ms, flags from "${r.flagWindow}", read in part: ${r.flagsPartial}`
    );
    expect(context).toBeGreaterThan(flags.FLAG_MAX_ROWS);
    expect(r.flagWindow).toBe("quarter");
    expect(r.flagsPartial).toBe(false);
    // Chris, Phase 5: the cap stays at 50,000 if it reads in about 4 s.
    expect(seen[50_000]!).toBeLessThan(4_500);
  }, 600_000);
});
