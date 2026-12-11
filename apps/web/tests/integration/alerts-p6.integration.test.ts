import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import { clearAlertCache, getAlerts } from "@/server/tl/alerts";

/**
 * Alerts review (module 14), Phase 6: on Alerts the longest-passed pickup is first, and a load sent in another tab leaves the list the next time the page draws (it draws itself again every half
 * minute: components/desk/live-refresh.tsx). The kept answer is not cleared by hand here: the data mark must notice the send. A workspace of its own.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/alerts-p6.integration.test.ts
 */
vi.mock("next/headers", () => ({ cookies: () => ({ get: () => undefined }), headers: () => new Headers() }));

const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "p6-alerts-w";
const H = 3_600_000;

async function wipe() {
  await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspaceId: W } }, { driver: { workspaceId: W } }] } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("Phase 6: the Alerts page", () => {
  const ids: Record<string, string> = {};
  let driver = "";
  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "P6 fleet", plan: "enterprise", timezone: "America/Chicago" } });
    const truck = (await prisma.vehicle.create({ data: { workspaceId: W, name: "P6 truck", terminal: "Dallas" } })).id;
    driver = (await prisma.driver.create({ data: { workspaceId: W, name: "P6 Driver", code: "P6DR", terminal: "Dallas", cdlExpiry: new Date(Date.now() + 400 * 86_400_000), medicalCardExpiry: new Date(Date.now() + 400 * 86_400_000) } })).id;
    // Load numbers in the opposite order to their pickups: the order on screen must come from the pickups.
    for (const [n, hoursFromNow] of [
      ["P6-1", 5],
      ["P6-2", -2],
      ["P6-3", -8]
    ] as const) {
      const start = new Date(Date.now() + hoursFromNow * H);
      ids[n] = (
        await prisma.load.create({
          data: { workspaceId: W, vehicleId: truck, loadNumber: n, status: "draft", quotedRevenue: 1200, loadedMiles: 400, stops: { create: [{ stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", referenceNumbers: ["1"], timeWindowEarliest: start, timeWindowLatest: new Date(start.getTime() + H) }] } }
        })
      ).id;
    }
  });
  afterAll(wipe);

  test("the longest-passed pickup is first, with its time", async () => {
    clearAlertCache();
    const blocks = (await getAlerts(new Date(), W, "all")).alerts.filter((a) => a.code === "PICKUP_NO_DRIVER");
    expect(blocks.map((a) => a.loadNumber)).toEqual(["P6-3", "P6-2", "P6-1"]);
    expect(blocks[0]!.when?.what).toBe("Pickup");
  });

  test("a load sent elsewhere leaves the list on the next draw, with nothing cleared by hand", async () => {
    clearAlertCache();
    const now = new Date();
    expect((await getAlerts(now, W, "all")).alerts.some((a) => a.key === `${ids["P6-3"]}:PICKUP_NO_DRIVER`)).toBe(true);
    // Another tab sends P6-3 to the driver.
    await prisma.assignment.create({ data: { loadId: ids["P6-3"]!, driverId: driver, status: "dispatched", dispatchedAt: new Date(), payKind: "cpm", payRate: 0.5 } });
    await prisma.load.update({ where: { id: ids["P6-3"]! }, data: { status: "dispatched" } });
    const after = (await getAlerts(now, W, "all")).alerts;
    expect(after.some((a) => a.key === `${ids["P6-3"]}:PICKUP_NO_DRIVER`)).toBe(false);
    expect(after.filter((a) => a.code === "PICKUP_NO_DRIVER").map((a) => a.loadNumber)).toEqual(["P6-2", "P6-1"]);
  });
});
