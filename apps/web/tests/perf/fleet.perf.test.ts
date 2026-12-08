import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PrismaClient } from "@prisma/client";

/**
 * The Trucks screen at the size of a big fleet (Trucks review, checks before building): what one visit to /fleet reads, as app/(desk)/fleet/page.tsx reads it, on the scale database
 * (1,500 trucks). Counts the queries and the time, so a change that reads per row shows as a count that grows with the rows. Not run with the rest.
 *
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_scale RUN_SCALE=true npx vitest run tests/perf/fleet.perf.test.ts
 */
const run = process.env.RUN_SCALE === "true";

let queries = 0;
const client = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
client.$on("query", () => {
  queries += 1;
});
(globalThis as unknown as { prisma: PrismaClient }).prisma = client;

type Mods = {
  ws: string;
  listTrucksPage: typeof import("@/server/tl/fleet-list").listTrucksPage;
  getRadarData: typeof import("@/server/tl/radar").getRadarData;
  radarPoints: typeof import("@/server/tl/radar-query").radarPoints;
  readRadarParams: typeof import("@/lib/radar-points").readRadarParams;
  getTruckWhere: typeof import("@/server/tl/whereabouts").getTruckWhere;
  unitUse: typeof import("@/server/tl/plan").unitUse;
};
let m: Mods;

describe.runIf(run)("the Trucks screen at 1,500 trucks", () => {
  beforeAll(async () => {
    if ((await client.vehicle.count()) < 1000) throw new Error("RUN_SCALE needs the scale database (demo_scale).");
    const [list, radar, query, params, where, plan, wsMod] = await Promise.all([
      import("@/server/tl/fleet-list"),
      import("@/server/tl/radar"),
      import("@/server/tl/radar-query"),
      import("@/lib/radar-points"),
      import("@/server/tl/whereabouts"),
      import("@/server/tl/plan"),
      import("@/server/tl/workspace")
    ]);
    m = { ws: wsMod.currentWorkspaceId(), listTrucksPage: list.listTrucksPage, getRadarData: radar.getRadarData, radarPoints: query.radarPoints, readRadarParams: params.readRadarParams, getTruckWhere: where.getTruckWhere, unitUse: plan.unitUse };
  }, 120_000);

  afterAll(async () => {
    await client.$disconnect();
  });

  /** One visit with no search, as the page reads it: the page of trucks, the radar (strip, Idling cell, map points), where the page's trucks are, and the plan count. */
  const page = async () => {
    const pageData = await m.listTrucksPage({ terminal: null }, m.ws);
    const radar = await m.getRadarData(m.ws, null);
    await m.radarPoints(radar, m.readRadarParams((k) => (k === "kind" ? "tractor" : undefined)));
    await m.getTruckWhere(pageData.rows.map((t) => t.id), m.ws, null);
    await m.unitUse("truck", m.ws);
    return { rows: pageData.rows.length, total: pageData.total, tractors: radar.tractors.length };
  };

  test("one visit's reads, timed and counted (best of three)", async () => {
    let best = { rows: 0, total: 0, tractors: 0, ms: Infinity, queries: 0, radarMs: 0 };
    for (let i = 0; i < 3; i++) {
      queries = 0;
      const t = Date.now();
      const seen = await page();
      const ms = Date.now() - t;
      const r = Date.now();
      await m.getRadarData(m.ws, null);
      const radarMs = Date.now() - r;
      if (ms < best.ms) best = { ...seen, ms, queries, radarMs };
    }
    // eslint-disable-next-line no-console
    console.log(`Trucks at ${best.total} trucks (${best.tractors} on the radar), page of ${best.rows}: ${best.ms} ms / ${best.queries} queries; the radar read alone ${best.radarMs} ms`);
    expect(best.rows).toBeGreaterThan(0);
    expect(best.ms).toBeLessThan(3_000);
  }, 300_000);
});
