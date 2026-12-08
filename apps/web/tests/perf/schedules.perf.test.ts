import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PrismaClient } from "@prisma/client";

/**
 * Schedules at the size of a big fleet (Schedules review, Phase 2): 500 drivers that match one search, half with a week already, on the scale database. The list must cost the same few queries
 * on any page, and one week for all 500 ("Tick all N that match", then Apply, then Undo) must be a handful of statements, not one per driver. Not run with the rest.
 *
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_scale RUN_SCALE=true npx vitest run tests/perf/schedules.perf.test.ts
 *
 * The drivers it adds are named SCP-… and are removed afterwards (and before, if a run was cut short), with their schedules and audit lines.
 */
const run = process.env.RUN_SCALE === "true";
const PREFIX = "SCP-";
const DRIVERS = 500;

// One client for the whole run that counts what it sends: set before the desk's modules are loaded, so they all use it (lib/db reuses globalThis.prisma).
let queries = 0;
const client = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
client.$on("query", () => {
  queries += 1;
});
(globalThis as unknown as { prisma: PrismaClient }).prisma = client;

type Shifts = typeof import("@/server/tl/shifts");
let s: Shifts;
let ws = "";

const MONFRI = Array.from({ length: 7 }, (_, d) => (d >= 1 && d <= 5 ? { start: 360, end: 1080 } : null));
const EVERYDAY = Array.from({ length: 7 }, () => ({ start: 360, end: 1080 }));

async function removeSeed() {
  const ids = (await client.driver.findMany({ where: { workspaceId: ws, name: { startsWith: PREFIX } }, select: { id: true } })).map((d) => d.id);
  if (ids.length === 0) return;
  await client.auditEvent.deleteMany({ where: { workspaceId: ws, entityId: { in: ids } } });
  await client.driverShiftException.deleteMany({ where: { driverId: { in: ids } } });
  await client.driverSchedule.deleteMany({ where: { driverId: { in: ids } } });
  await client.driver.deleteMany({ where: { id: { in: ids } } });
}

async function measure<T>(fn: () => Promise<T>): Promise<{ out: T; ms: number; queries: number }> {
  const q0 = queries;
  const t = Date.now();
  const out = await fn();
  return { out, ms: Date.now() - t, queries: queries - q0 };
}

describe.runIf(run)("Schedules at 500 drivers", () => {
  beforeAll(async () => {
    if ((await client.vehicle.count()) < 1000) throw new Error("RUN_SCALE needs the scale database (demo_scale).");
    s = await import("@/server/tl/shifts");
    ws = (await import("@/server/tl/workspace")).currentWorkspaceId();
    await removeSeed();
    await client.driver.createMany({
      data: Array.from({ length: DRIVERS }, (_, i) => ({ workspaceId: ws, name: `${PREFIX}${String(i).padStart(3, "0")}`, code: `P${i}`, cdlExpiry: new Date("2031-01-01"), medicalCardExpiry: new Date("2031-01-01") }))
    });
    const seeded = await client.driver.findMany({ where: { workspaceId: ws, name: { startsWith: PREFIX } }, select: { id: true }, orderBy: { name: "asc" } });
    await client.driverSchedule.createMany({ data: seeded.filter((_, i) => i % 2 === 0).map((d) => ({ workspaceId: ws, driverId: d.id, week: MONFRI, setBy: "seed" })) });
  }, 120_000);
  afterAll(async () => {
    await removeSeed();
    await client.$disconnect();
  }, 120_000);

  test("the list costs the same few queries on the first, a middle and the last page", async () => {
    const counts: number[] = [];
    for (const page of [1, 5, 10]) {
      const r = await measure(() => s.listScheduleRows({ q: PREFIX, page }, Date.now(), ws));
      expect(r.out.rows).toHaveLength(50);
      counts.push(r.queries);
      expect(r.ms).toBeLessThan(1_500);
    }
    console.log(`[schedules.perf] list queries per page ${counts.join(", ")}`);
    for (const c of counts) expect(c).toBeLessThanOrEqual(8);
  });

  test("one week for all 500 that match: confirm, apply and undo are a handful of statements each", async () => {
    const look = await measure(() => s.previewSchedule({ match: { q: PREFIX } }, EVERYDAY, {}, ws));
    expect(look.out).toMatchObject({ ok: true, count: DRIVERS, replacedCount: DRIVERS / 2, unset: DRIVERS / 2 });
    if (!look.out.ok) throw new Error("preview");
    const apply = await measure(() => s.applyScheduleTo({ match: { q: PREFIX } }, EVERYDAY, { token: look.out.ok ? look.out.token : null, by: "perf" }, ws));
    expect(apply.out).toMatchObject({ ok: true });
    if (!apply.out.ok) throw new Error("apply");
    expect(await client.driverSchedule.count({ where: { workspaceId: ws, setBy: "perf" } })).toBe(DRIVERS);
    const undo = await measure(() => s.restoreSchedules(apply.out.ok ? apply.out.undo! : [], apply.out.ok ? apply.out.versions : {}, {}, ws));
    expect(undo.out).toMatchObject({ ok: true, restored: DRIVERS, skipped: [] });
    expect(await client.driverSchedule.count({ where: { workspaceId: ws, driver: { name: { startsWith: PREFIX } } } })).toBe(DRIVERS / 2);
    console.log(`[schedules.perf] confirm ${look.ms} ms / ${look.queries} q · apply ${apply.ms} ms / ${apply.queries} q · undo ${undo.ms} ms / ${undo.queries} q`);
    expect(apply.ms).toBeLessThan(10_000);
    expect(undo.ms).toBeLessThan(10_000);
    // Apply: begin, match, lock, re-read, token, versions, schedules for the preview, booked loads, rows there, update, insert, audit, commit. Counted, so a per-driver statement shows.
    expect(apply.queries).toBeLessThanOrEqual(16);
    expect(undo.queries).toBeLessThanOrEqual(16);
  }, 60_000);
});
