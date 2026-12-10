import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

/**
 * Arrival times with hours of service (Radar map row 12, Q3, 2026-12-09) on a real database, in a workspace of its own: one 900-road-mile run, read by the radar, the hover and the load drawer,
 * must agree on late or on schedule. The directions provider is mocked and the road is put in memory by hand: nothing leaves the machine.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/eta-hos.integration.test.ts
 */
vi.mock("@/server/geo/mapbox", () => ({ drive: async () => null, mapboxConfigured: () => false, takeRefusal: () => null }));

import { prisma } from "@/lib/db";
import { getRadarData } from "@/server/tl/radar";
import { getLoadTracking } from "@/server/tl/load-tracking";
import { getTruckWhere } from "@/server/tl/whereabouts";
import { forgetRoadRoutes, keepRoadRoute } from "@/server/tl/road-route-cache";

const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "eta-hos-w";
const NOW = new Date();
const H = 3_600_000;
const FROM = { lat: 32.0, lng: -97.0 };
const TO = { lat: 45.0, lng: -97.0 };

describe.skipIf(!run)("arrival times with hours of service", () => {
  const ids = { truck: "", load: "" };
  const wipe = async () => {
    await prisma.load.deleteMany({ where: { workspaceId: W } });
    await prisma.vehicle.deleteMany({ where: { workspaceId: W } });
    await prisma.workspace.deleteMany({ where: { id: W } });
  };
  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "ETA fleet", plan: "enterprise" } });
    // Just past the pickup, heading north at 65 mph: 900 road miles to go, due in 30 hours.
    const truck = await prisma.vehicle.create({
      data: { workspaceId: W, name: "ETA Truck", lastLat: 32.01, lastLng: -97.0, lastLocatedAt: NOW, lastSpeedMph: 65, lastHeadingDeg: 0, engineState: "moving", hosAvailableHours: 4, hosSyncedAt: NOW }
    });
    ids.truck = truck.id;
    const load = await prisma.load.create({
      data: {
        workspaceId: W, loadNumber: "ETA-900", status: "in_progress", vehicleId: truck.id,
        stops: { create: [{ stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "A", ...FROM, arrivedAt: new Date(NOW.getTime() - H) }, { stopSequence: 2, stopType: "delivery", stopRole: "delivery", addressString: "B", ...TO, timeWindowLatest: new Date(NOW.getTime() + 30 * H) }] }
      }
    });
    ids.load = load.id;
  });
  beforeEach(() => {
    forgetRoadRoutes();
    keepRoadRoute(ids.load, [FROM, TO], { coords: [[FROM.lng, FROM.lat], [TO.lng, TO.lat]], miles: 900 });
  });
  afterAll(wipe);

  const readAll = async () => {
    const radar = (await getRadarData(W, null, NOW)).tractors.find((t) => t.id === ids.truck)!;
    const hover = (await getTruckWhere([ids.truck], W, null, NOW)).get(ids.truck)!;
    const drawer = await getLoadTracking(ids.load, W, NOW);
    if (drawer.status !== "tracking") throw new Error(drawer.status);
    return { radar: radar.late, hover: hover.eta ?? "", drawer };
  };

  test("4 hours on the clock: 4 h, a break, 11 h, a break, 3 h at 50 mph is 38 hours, so late for a 30-hour window, in all three places", async () => {
    const r = await readAll();
    expect(r.radar).toBe(true);
    expect(r.hover).toContain("RUNNING LATE");
    expect(r.drawer.late).toBe(true);
    expect(r.drawer.headline).toContain("RUNNING LATE");
    expect(r.drawer.etaBasis).toMatch(/50 mph planning speed.*4\.0 h left on the driver's clock/);
  });

  test("a full clock makes it (28 hours), and the company's planning speed is what counts, not the 65 the truck is doing", async () => {
    await prisma.vehicle.update({ where: { id: ids.truck }, data: { hosAvailableHours: 11 } });
    let r = await readAll();
    expect([r.radar, r.hover.includes("ON SCHEDULE"), r.drawer.late]).toEqual([false, true, false]);
    // At 30 mph planned: 30 hours driving + 2 breaks, late everywhere, though the truck is doing 65.
    await prisma.workspace.update({ where: { id: W }, data: { planningSpeedMph: 30 } });
    r = await readAll();
    expect([r.radar, r.hover.includes("RUNNING LATE"), r.drawer.late]).toEqual([true, true, true]);
    await prisma.workspace.update({ where: { id: W }, data: { planningSpeedMph: null } });
  });

  test("no hours from the ELD: a full 11 assumed, and the drawer says so", async () => {
    await prisma.vehicle.update({ where: { id: ids.truck }, data: { hosAvailableHours: null, hosSyncedAt: null } });
    const r = await readAll();
    expect(r.drawer.late).toBe(false);
    expect(r.drawer.etaBasis).toContain("No hours from the ELD for this truck");
  });
});
