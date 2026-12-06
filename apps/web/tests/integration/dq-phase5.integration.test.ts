import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import { GET as pickDrivers } from "@/app/(desk)/drivers/pick/route";
import { assignDriver, dispatchLoad, recordDriverResponse } from "@/server/tl/dispatch";
import { rankDrivers } from "@/server/tl/driver-rank";
import { loadInclude } from "@/server/tl/queries";
import { saveSchedule } from "@/server/tl/shifts";
import type { Week } from "@/lib/shifts";

/**
 * Dispatch queue review, Phase 5 (m2, m6, m8):
 * - m2: Suggestion carries shiftNote when a stop falls outside the driver's scheduled shift.
 * - m6: expected.status catches a driver answer (accepted) that did not move assignmentVersion.
 * - m8: /drivers/pick holds its load read to inTerminal(currentAllowed()), so a limited dispatcher gets no clash notes from another terminal's load.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/dq-phase5.integration.test.ts
 */
const state = vi.hoisted(() => ({ cookies: {} as Record<string, string> }));
vi.mock("next/headers", () => ({ cookies: () => ({ get: (n: string) => (state.cookies[n] != null ? { value: state.cookies[n] } : undefined) }), headers: () => new Headers() }));

const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "dq5-w";
const ENV = ["DESK_AUTH", "DESK_WORKSPACE_COOKIE"] as const;
const saved: Record<string, string | undefined> = {};
const day = (s: string) => new Date(s);
const MONFRI: Week = Array.from({ length: 7 }, (_, d) => (d >= 1 && d <= 5 ? { start: 6 * 60, end: 18 * 60 } : null));

const twoStops = (pickup: string, delivery: string) => ({
  create: [
    { stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", timeWindowEarliest: new Date(pickup), timeWindowLatest: new Date(pickup) },
    { stopSequence: 2, stopType: "delivery", stopRole: "delivery", addressString: "Austin, TX", timeWindowEarliest: new Date(delivery), timeWindowLatest: new Date(delivery) }
  ]
});

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.assignmentEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.bridgeOutbox.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspaceId: W } }, { driver: { workspaceId: W } }] } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("Dispatch queue Phase 5 (m2, m6, m8)", () => {
  const ids = { dallasDriver: "", memphisDriver: "", loadLate: "", loadInShift: "", loadBusy: "", loadDallas: "", loadMemphis: "", loadRace: "" };

  beforeAll(async () => {
    for (const k of ENV) saved[k] = process.env[k];
    delete process.env.DESK_AUTH;
    process.env.DESK_WORKSPACE_COOKIE = "on";
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "DQ5 fleet", plan: "enterprise" } });
    for (const n of ["Dallas", "Memphis"]) await prisma.terminal.create({ data: { workspaceId: W, name: n } });
    const dTruck = await prisma.vehicle.create({ data: { workspaceId: W, name: "DP5 Dallas Truck", terminal: "Dallas" } });
    const mTruck = await prisma.vehicle.create({ data: { workspaceId: W, name: "DP5 Memphis Truck", terminal: "Memphis" } });
    ids.dallasDriver = (
      await prisma.driver.create({
        data: {
          workspaceId: W,
          name: "DP5 Dallas Driver",
          terminal: "Dallas",
          defaultPayKind: "cpm",
          defaultPayRate: 0.55,
          assignedVehicleId: dTruck.id,
          cdlExpiry: day("2031-01-01"),
          medicalCardExpiry: day("2031-01-01")
        }
      })
    ).id;
    ids.memphisDriver = (
      await prisma.driver.create({
        data: {
          workspaceId: W,
          name: "DP5 Memphis Driver",
          terminal: "Memphis",
          defaultPayKind: "cpm",
          defaultPayRate: 0.55,
          assignedVehicleId: mTruck.id,
          cdlExpiry: day("2031-01-01"),
          medicalCardExpiry: day("2031-01-01")
        }
      })
    ).id;
    await saveSchedule(ids.dallasDriver, MONFRI, {}, W);

    // Friday 16 April 2027 (Central UTC-5): late ends at 20:00 (past 18:00 shift); inShift ends at 15:00.
    ids.loadLate = (await prisma.load.create({ data: { workspaceId: W, loadNumber: "DP5-LATE", status: "draft", quotedRevenue: 1500, loadedMiles: 400, vehicleId: dTruck.id, stops: twoStops("2027-04-16T13:00:00Z", "2027-04-17T01:00:00Z") } })).id;
    ids.loadInShift = (await prisma.load.create({ data: { workspaceId: W, loadNumber: "DP5-IN", status: "draft", quotedRevenue: 1500, loadedMiles: 400, vehicleId: dTruck.id, stops: twoStops("2027-04-16T13:00:00Z", "2027-04-16T20:00:00Z") } })).id;

    // 2 May 2027 overlap window: Dallas driver already holds DP5-BUSY; DP5-DALLAS and DP5-MEMPHIS overlap it.
    ids.loadBusy = (await prisma.load.create({ data: { workspaceId: W, loadNumber: "DP5-BUSY", status: "draft", quotedRevenue: 1200, vehicleId: dTruck.id, stops: twoStops("2027-05-02T13:00:00Z", "2027-05-02T21:00:00Z") } })).id;
    await assignDriver({ loadId: ids.loadBusy, driverId: ids.dallasDriver, pay: { kind: "cpm", rate: 0.55 } }, new Date(), W);
    ids.loadDallas = (await prisma.load.create({ data: { workspaceId: W, loadNumber: "DP5-DALLAS", status: "draft", quotedRevenue: 1200, vehicleId: dTruck.id, stops: twoStops("2027-05-02T14:00:00Z", "2027-05-02T20:00:00Z") } })).id;
    ids.loadMemphis = (await prisma.load.create({ data: { workspaceId: W, loadNumber: "DP5-MEMPHIS", status: "draft", quotedRevenue: 1200, vehicleId: mTruck.id, stops: twoStops("2027-05-02T14:00:00Z", "2027-05-02T20:00:00Z") } })).id;

    // Separate day for expected.status race test.
    ids.loadRace = (await prisma.load.create({ data: { workspaceId: W, loadNumber: "DP5-RACE", status: "draft", quotedRevenue: 1200, vehicleId: dTruck.id, stops: twoStops("2027-05-10T13:00:00Z", "2027-05-10T20:00:00Z") } })).id;
  });

  afterAll(async () => {
    await wipe();
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test("m2: rankDrivers puts shiftNote on Suggestion (fit card) when a stop falls outside shift", async () => {
    const late = await prisma.load.findFirstOrThrow({ where: { id: ids.loadLate }, include: loadInclude });
    const lateRanked = await rankDrivers(late, W);
    const fitLate = lateRanked.fits.find((f) => f.driverId === ids.dallasDriver)!;
    expect(fitLate.shiftNote).toMatch(/after.*shift/i);

    const ok = await prisma.load.findFirstOrThrow({ where: { id: ids.loadInShift }, include: loadInclude });
    const okRanked = await rankDrivers(ok, W);
    const fitOk = okRanked.fits.find((f) => f.driverId === ids.dallasDriver)!;
    expect(fitOk.shiftNote).toBeNull();
  });

  test("m6: assignDriver expected.status detects an accepted response even when assignmentVersion did not change", async () => {
    await assignDriver({ loadId: ids.loadRace, driverId: ids.dallasDriver, pay: { kind: "cpm", rate: 0.55 } }, new Date(), W);
    const sent = await dispatchLoad(ids.loadRace, new Date(), {}, W);
    await recordDriverResponse(ids.loadRace, "accepted", new Date(), undefined, W);
    await expect(
      assignDriver(
        {
          loadId: ids.loadRace,
          driverId: ids.dallasDriver,
          pay: { kind: "cpm", rate: 0.6 },
          reasons: { pay_changed: "rate bump" },
          expected: { assignmentVersion: sent.assignment.assignmentVersion, driverId: ids.dallasDriver, status: "dispatched" }
        },
        new Date(),
        W
      )
    ).rejects.toMatchObject({ code: "stale" });
  });

  test("m8: /drivers/pick returns no clash note for a load outside the caller's allowed terminals", async () => {
    // Admin (unlimited): sees clash on both Dallas and Memphis loads.
    state.cookies = { "desk-workspace": W, "desk-demo": "admin" };
    const adminMemRes = await pickDrivers(new Request(`http://desk.test/drivers/pick?q=${encodeURIComponent("DP5 Dallas")}&load=${ids.loadMemphis}`));
    const adminMem = (await adminMemRes.json()) as { drivers: Array<{ name: string; busy: string | null }> };
    expect(adminMem.drivers[0]?.busy).toContain("DP5-BUSY");

    // Dallas-limited dispatcher (terminals[0] === "Dallas"): Memphis load is invisible -> busy is null; Dallas load still warns.
    state.cookies = { "desk-workspace": W, "desk-demo": "dispatcher" };
    const dispMemRes = await pickDrivers(new Request(`http://desk.test/drivers/pick?q=${encodeURIComponent("DP5 Dallas")}&load=${ids.loadMemphis}`));
    const dispMem = (await dispMemRes.json()) as { drivers: Array<{ name: string; busy: string | null }> };
    expect(dispMem.drivers[0]?.busy).toBeNull();

    const dispDalRes = await pickDrivers(new Request(`http://desk.test/drivers/pick?q=${encodeURIComponent("DP5 Dallas")}&load=${ids.loadDallas}`));
    const dispDal = (await dispDalRes.json()) as { drivers: Array<{ name: string; busy: string | null }> };
    expect(dispDal.drivers[0]?.busy).toContain("DP5-BUSY");
  });
});
