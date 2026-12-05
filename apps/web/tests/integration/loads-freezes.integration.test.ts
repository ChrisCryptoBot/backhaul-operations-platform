import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import { toEditValues, type LoadEditValues } from "@/lib/load-edit";
import { assignDriver, DispatchError } from "@/server/tl/dispatch";
import { reopenCancelled } from "@/server/tl/disruptions";
import { acceptMeasuredMiles, saveLoadDetails } from "@/server/tl/edit";
import { saveExpenses } from "@/server/tl/execution";
import { stopClocksOf } from "@/server/tl/stop-clock";

// The road route is measured by Mapbox and stops are looked up by it: here both answer from the test, so what the save does with the answer is what is checked.
const measure = vi.fn();
vi.mock("@/server/geo/measure", async (orig) => ({ ...(await orig<object>()), measureQuote: (...a: unknown[]) => measure(...a) }));
const geo = vi.fn(async (..._a: unknown[]) => undefined);
vi.mock("@/server/geo/persist", async (orig) => ({ ...(await orig<object>()), saveStopCoordinates: (...a: unknown[]) => geo(...a) }));

/**
 * Loads review 2026-12-05, Phase B (L4, L5): a stop change never replaces the loaded miles on its own (the road figure is offered, and "Use" is its own save that sends
 * nothing else again); a billed or paid-out load keeps what was billed and paid; a TONU on a statement is not reopened. A workspace of its own.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/loads-freezes.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "lf-w";
const NOW = new Date();
const D = 86_400_000;

async function wipe() {
  await prisma.settlementLoad.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspaceId: W } }, { driver: { workspaceId: W } }] } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("loads review Phase B: typed miles stay, billed and paid-out figures hold", () => {
  let driverId = "";
  let truckId = "";
  let seq = 0;
  const day = (n: number) => new Date(Date.UTC(2028, 2, n, 14));

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "LF fleet", plan: "enterprise", timezone: "America/Chicago" } });
    driverId = (await prisma.driver.create({ data: { workspaceId: W, name: "LF Driver", cdlExpiry: new Date(NOW.getTime() + 4000 * D), medicalCardExpiry: new Date(NOW.getTime() + 4000 * D), defaultPayKind: "cpm", defaultPayRate: 0.6 } })).id;
    truckId = (await prisma.vehicle.create({ data: { workspaceId: W, name: "LF Truck", payloadLbs: 45000 } })).id;
  });
  afterAll(wipe);
  beforeEach(() => {
    measure.mockReset();
    geo.mockClear();
  });

  async function draft(over: Record<string, unknown> = {}) {
    const n = (seq += 2);
    return prisma.load.create({
      data: {
        workspaceId: W,
        loadNumber: `LF-${n}`,
        status: "draft",
        brokerName: "LF Broker",
        originAddress: "Dallas, TX",
        destinationAddress: "Atlanta, GA",
        vehicleId: truckId,
        loadedMiles: 1050,
        quotedRevenue: 2000,
        stops: {
          create: [
            { stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", timeWindowEarliest: day(n), timeWindowLatest: new Date(day(n).getTime() + 2 * 3_600_000) },
            { stopSequence: 2, stopType: "delivery", stopRole: "delivery", addressString: "Atlanta, GA", timeWindowEarliest: day(n + 1), timeWindowLatest: new Date(day(n + 1).getTime() + 2 * 3_600_000) }
          ]
        },
        ...over
      }
    });
  }
  const formOf = async (id: string): Promise<LoadEditValues> => {
    const clocks = await stopClocksOf(id, W);
    return toEditValues(await prisma.load.findUniqueOrThrow({ where: { id }, include: { stops: { orderBy: { stopSequence: "asc" } } } }), Object.fromEntries(clocks.map((c) => [c.id, c.zone])));
  };
  const row = (id: string) => prisma.load.findUniqueOrThrow({ where: { id }, include: { assignment: true } });
  const reconsign = (v: LoadEditValues, fee = ""): LoadEditValues => ({ ...v, stops: v.stops.map((s, i) => (i === 1 ? { ...s, address: "Memphis, TN" } : s)), stopChangeReason: "reconsignment", stopChangeFee: fee });

  test("a stop change keeps the typed loaded miles and offers the road figure; Use changes only the miles, once, audited, with the pay estimate", async () => {
    const load = await draft();
    await assignDriver({ loadId: load.id, driverId, pay: { kind: "cpm", rate: 0.6 } }, NOW, W);
    measure.mockResolvedValue({ ok: true, loadedMiles: 812, loadedHours: 13.5 });

    const out = await saveLoadDetails(load.id, reconsign(await formOf(load.id), "50"), NOW, W, null);
    expect(out).toMatchObject({ ok: true, changed: true, milesOffer: { measured: 812, current: 1050, version: expect.any(String) } });
    if (!out.ok || !out.milesOffer) return;
    const saved = await row(load.id);
    expect(Number(saved.loadedMiles)).toBe(1050);
    expect(Number(saved.estimatedLoadedHours)).toBe(13.5);
    expect(saved.billedExtras).toHaveLength(1);
    expect(geo).toHaveBeenCalledTimes(1);

    // An offer from before the load changed again is refused, not written over the change.
    expect(await acceptMeasuredMiles(load.id, 812, "1", NOW, W, null)).toMatchObject({ ok: false, error: expect.stringMatching(/changed since its road route was measured/) });

    expect(await acceptMeasuredMiles(load.id, out.milesOffer.measured, out.milesOffer.version, NOW, W, null)).toMatchObject({ ok: true, changed: true });
    const used = await row(load.id);
    expect(Number(used.loadedMiles)).toBe(812);
    expect(Number(used.estimatedLoadedHours)).toBe(13.5); // the hours measured with the route stay
    expect(used.billedExtras).toHaveLength(1); // the reconsignment fee is not added a second time
    expect(Number(used.assignment!.payEstimate)).toBeCloseTo(0.6 * 812, 2);
    const audit = await prisma.auditEvent.findFirst({ where: { workspaceId: W, loadId: load.id, action: "load_edited" }, orderBy: { createdAt: "desc" } });
    expect(audit?.after).toMatchObject({ "Loaded miles": "812" });
    // Nothing moved this time, so nothing is looked up or measured again.
    expect(geo).toHaveBeenCalledTimes(1);
    expect(measure).toHaveBeenCalledTimes(1);
  });

  test("no offer when the road figure is the same, or the same save typed the miles", async () => {
    const same = await draft();
    measure.mockResolvedValue({ ok: true, loadedMiles: 1050.2, loadedHours: 16 });
    expect(await saveLoadDetails(same.id, reconsign(await formOf(same.id)), NOW, W, null)).not.toHaveProperty("milesOffer");

    const typed = await draft();
    measure.mockResolvedValue({ ok: true, loadedMiles: 812, loadedHours: 13.5 });
    const v = reconsign(await formOf(typed.id));
    const out = await saveLoadDetails(typed.id, { ...v, deal: { ...v.deal!, loadedMiles: "990" } }, NOW, W, null);
    expect(out).toMatchObject({ ok: true });
    expect(out).not.toHaveProperty("milesOffer");
    expect(Number((await row(typed.id)).loadedMiles)).toBe(990);
  });

  test("an edit that moves no stop looks nothing up", async () => {
    const load = await draft();
    const v = await formOf(load.id);
    expect(await saveLoadDetails(load.id, { ...v, notes: "Call ahead" }, NOW, W, null)).toMatchObject({ ok: true, changed: true });
    expect(geo).not.toHaveBeenCalled();
    expect(measure).not.toHaveBeenCalled();
  });

  test("an invoiced load keeps its layover pay as billed, and its miles can still be corrected until it is on a statement", async () => {
    const load = await draft({ status: "completed", completedAt: day(1), paymentStatus: "invoiced", invoicedAt: day(2), invoiceNumber: "LF-INV-1" });
    expect(await saveExpenses(load.id, { fuel: "", tolls: "", misc: "", layover: "150" }, NOW, W, null)).toMatchObject({ ok: false, error: expect.stringMatching(/layover pay is what was billed/) });
    expect((await row(load.id)).layoverPay).toBeNull();
    expect(await saveExpenses(load.id, { fuel: "", tolls: "", misc: "", miles: { pickup: "30", loaded: "1040", home: "" } }, NOW, W, null)).toMatchObject({ ok: true, changed: true });
    expect(Number((await row(load.id)).pickupDeadheadMiles)).toBe(30);
  });

  async function onFinalStatement(loadId: string, n: string) {
    const s = await prisma.settlement.create({ data: { workspaceId: W, driverId, number: n, status: "final", periodStart: day(1), periodEnd: day(28), finalizedAt: NOW } });
    await prisma.settlementLoad.create({ data: { settlementId: s.id, loadId, amount: 250 } });
  }

  test("a load on a driver statement keeps every mile it was paid on, empty miles included", async () => {
    const load = await draft({ status: "completed", completedAt: day(1), pickupDeadheadMiles: 40 });
    await onFinalStatement(load.id, "LF-S1");
    expect(await saveExpenses(load.id, { fuel: "", tolls: "", misc: "", miles: { pickup: "60", loaded: "1050", home: "" } }, NOW, W, null)).toMatchObject({ ok: false, error: expect.stringMatching(/LF-S1, so its miles are what the driver was paid on/) });
    expect(Number((await row(load.id)).pickupDeadheadMiles)).toBe(40);
  });

  test("a TONU on a driver statement is not reopened", async () => {
    const load = await draft({ status: "tonu", tonuRevenue: 250, cancelledAt: day(1), cancelReason: "shipper_not_ready" });
    await onFinalStatement(load.id, "LF-S2");
    await expect(reopenCancelled({ loadId: load.id, reason: "Customer called back" }, NOW, W, null)).rejects.toBeInstanceOf(DispatchError);
    expect((await row(load.id)).status).toBe("tonu");
  });
});
