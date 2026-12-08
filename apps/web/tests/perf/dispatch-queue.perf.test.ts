import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Prisma, PrismaClient } from "@prisma/client";

/**
 * The Dispatch queue at the size of a big fleet (DQ review, Phase 4): 500 trucks, 2,000 open loads across every column and 20 loads waiting in a yard for their next driver, on the scale database.
 * Counts the queries and the time the page's reads take, so a change that reads per row (one ranking per handoff) shows as a count that grows with the rows. Not run with the rest.
 *
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_scale RUN_SCALE=true npx vitest run tests/perf/dispatch-queue.perf.test.ts
 *
 * The loads it adds are numbered DQP-… and are removed afterwards (and before, if a run was cut short).
 */
const run = process.env.RUN_SCALE === "true";
const PREFIX = "DQP-";
const LOADS = 2_000;
const HANDOFFS = 20;
/** The fleet the review sized the queue for (DQ review M6): 500 trucks with about four open loads each. */
const TRUCKS = 500;

// One client for the whole run that counts what it sends: set before the desk's modules are loaded, so they all use it (lib/db reuses globalThis.prisma).
let queries = 0;
const client = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
client.$on("query", () => {
  queries += 1;
});
(globalThis as unknown as { prisma: PrismaClient }).prisma = client;

type Mods = {
  ws: string;
  listBoardRows: typeof import("@/server/tl/queries").listBoardRows;
  readBoardLoads: typeof import("@/server/tl/queries").readBoardLoads;
  getAlerts: typeof import("@/server/tl/alerts").getAlerts;
  clearAlertCache: typeof import("@/server/tl/alerts").clearAlertCache;
  openHandoffs: typeof import("@/server/tl/relay").openHandoffs;
  receiveOptions: typeof import("@/server/tl/relay").receiveOptions;
  linkStall: typeof import("@/server/bridge/health").linkStall;
  recalledLoads: typeof import("@/server/tl/assignment-events").recalledLoads;
  shiftFlagsFor: typeof import("@/server/tl/shifts").shiftFlagsFor;
};
let m: Mods;

const removeSeed = () => client.load.deleteMany({ where: { loadNumber: { startsWith: PREFIX } } });

describe.runIf(run)("the Dispatch queue at 500 trucks, 2,000 open loads and 20 handoffs", () => {
  beforeAll(async () => {
    if ((await client.vehicle.count()) < 1000) throw new Error("RUN_SCALE needs the scale database (demo_scale).");
    const [queriesMod, alertsMod, relayMod, healthMod, eventsMod, wsMod, shiftsMod] = await Promise.all([
      import("@/server/tl/queries"),
      import("@/server/tl/alerts"),
      import("@/server/tl/relay"),
      import("@/server/bridge/health"),
      import("@/server/tl/assignment-events"),
      import("@/server/tl/workspace"),
      import("@/server/tl/shifts")
    ]);
    m = {
      ws: wsMod.currentWorkspaceId(),
      listBoardRows: queriesMod.listBoardRows,
      readBoardLoads: queriesMod.readBoardLoads,
      getAlerts: alertsMod.getAlerts,
      clearAlertCache: alertsMod.clearAlertCache,
      openHandoffs: relayMod.openHandoffs,
      receiveOptions: relayMod.receiveOptions,
      linkStall: healthMod.linkStall,
      recalledLoads: eventsMod.recalledLoads,
      shiftFlagsFor: shiftsMod.shiftFlagsFor
    };
    await removeSeed();
    const trucks = await client.vehicle.findMany({ where: { workspaceId: m.ws, archivedAt: null }, select: { id: true }, take: TRUCKS, orderBy: { name: "asc" } });
    const drivers = await client.driver.findMany({ where: { workspaceId: m.ws, active: true }, select: { id: true }, orderBy: { name: "asc" } });
    const day = 24 * 3600_000;
    const now = Date.now();
    // The columns, in the shares a busy afternoon has: nobody yet, picked, declined, sent, accepted, on the road.
    const kind = (i: number) => (i < 500 ? "none" : i < 800 ? "ready" : i < 900 ? "declined" : i < 1300 ? "sent" : i < 1700 ? "accepted" : "rolling");
    await client.load.createMany({
      data: Array.from({ length: LOADS }, (_, i) => ({
        workspaceId: m.ws,
        loadNumber: `${PREFIX}${i}`,
        vehicleId: trucks[i % trucks.length]!.id,
        status: kind(i) === "accepted" ? "accepted" : kind(i) === "rolling" ? "in_progress" : "draft",
        quotedRevenue: 1500,
        loadedMiles: 400,
        originAddress: "Dallas, TX",
        destinationAddress: "Tulsa, OK"
      }))
    });
    const loads = await client.load.findMany({ where: { loadNumber: { startsWith: PREFIX } }, select: { id: true, loadNumber: true } });
    const index = (n: string | null) => Number((n ?? "").slice(PREFIX.length));
    await client.stop.createMany({
      data: loads.flatMap((l) => {
        const at = now + (index(l.loadNumber) % 7) * day;
        return [
          { loadId: l.id, stopSequence: 1, stopType: "pickup", addressString: "Dallas, TX", lat: 32.78, lng: -96.8, timeWindowEarliest: new Date(at), timeWindowLatest: new Date(at + 2 * 3600_000) },
          { loadId: l.id, stopSequence: 2, stopType: "delivery", addressString: "Tulsa, OK", lat: 36.15, lng: -95.99, timeWindowEarliest: new Date(at + 8 * 3600_000), timeWindowLatest: new Date(at + 10 * 3600_000) }
        ];
      })
    });
    const status: Record<string, string> = { ready: "draft", declined: "declined", sent: "dispatched", accepted: "accepted", rolling: "accepted" };
    await client.assignment.createMany({
      data: loads
        .filter((l) => kind(index(l.loadNumber)) !== "none")
        .map((l) => ({ loadId: l.id, driverId: drivers[index(l.loadNumber) % drivers.length]!.id, payKind: "cpm", payRate: new Prisma.Decimal(0.5), status: status[kind(index(l.loadNumber))]! }))
    });
    // The handoffs: loads on the road whose driver left them in a yard.
    const rolling = loads.filter((l) => kind(index(l.loadNumber)) === "rolling").slice(0, HANDOFFS);
    await client.handoff.createMany({
      data: rolling.map((l, i) => ({ workspaceId: m.ws, loadId: l.id, type: "drop_hook", reason: "planned", state: "dropped", outLegSeq: 1, locationName: "Dallas yard", droppedAt: new Date(now - (i + 1) * 3600_000) }))
    });
  }, 300_000);

  afterAll(async () => {
    await removeSeed();
    await client.$disconnect();
  }, 120_000);

  /**
   * What the page reads on a visit, as it reads it (app/(desk)/dispatch/page.tsx): the open loads once, for the board and the alerts. `before`: as the page read before Phase 4, the open loads
   * twice and the Receive options of every handoff on every render.
   */
  const page = async (before: boolean) => {
    const open = before ? undefined : m.readBoardLoads(m.ws, "open", null);
    // The drivers off duty on a coming stop (Schedules Phase 3) are read from the same open loads, beside the rest.
    const [rows, , waiting] = await Promise.all([m.listBoardRows(m.ws, "open", null, open), m.getAlerts(new Date(), m.ws, "shell", undefined, null, open), m.openHandoffs(m.ws, null), m.linkStall(m.ws), open ? open.then((l) => m.shiftFlagsFor(l, Date.now(), m.ws)) : null]);
    await m.recalledLoads(
      rows.map((r) => r.id),
      m.ws
    );
    if (before) await Promise.all(waiting.map((h) => m.receiveOptions(h.load.id, { seesPay: true }, m.ws, null)));
    return { rows: rows.length, waiting: waiting.length };
  };

  /** Best of three cold visits (the alerts' kept answer cleared each time: a refresh after the data moved), with the queries the last one sent. */
  const measure = async (before: boolean) => {
    let best = { rows: 0, waiting: 0, ms: Infinity, queries: 0 };
    for (let i = 0; i < 3; i++) {
      m.clearAlertCache();
      queries = 0;
      const t = Date.now();
      const seen = await page(before);
      const ms = Date.now() - t;
      if (ms < best.ms) best = { ...seen, ms, queries };
    }
    return best;
  };

  test("one visit reads the open loads once and ranks nobody for a handoff, inside its budget at 2,000 open loads", async () => {
    const now = await measure(false);
    const before = await measure(true);
    // eslint-disable-next-line no-console
    console.log(`Dispatch queue at ${now.rows} open loads, ${now.waiting} handoffs: ${now.ms} ms / ${now.queries} queries (as it read before Phase 4: ${before.ms} ms / ${before.queries} queries)`);
    expect(now.rows).toBeGreaterThanOrEqual(LOADS);
    expect(now.waiting).toBeGreaterThanOrEqual(HANDOFFS);
    expect(now.ms).toBeLessThan(1_500);
    expect(now.queries).toBeLessThan(before.queries);
    // Twenty loads in the yard cost the page what one does: nothing is read per handoff until someone presses Receive.
    const seeded = { loadNumber: { startsWith: PREFIX } };
    const keep = await client.handoff.findFirstOrThrow({ where: { load: seeded }, select: { id: true } });
    await client.handoff.updateMany({ where: { load: seeded, id: { not: keep.id } }, data: { state: "received" } });
    try {
      const one = await measure(false);
      expect(one.waiting).toBe(now.waiting - HANDOFFS + 1);
      expect(now.queries).toBe(one.queries);
    } finally {
      await client.handoff.updateMany({ where: { load: seeded }, data: { state: "dropped" } });
    }
  }, 300_000);
});
