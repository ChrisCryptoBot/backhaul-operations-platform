import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

// The permanent geocoder stands in for Mapbox: the one source whose points may be stored. Anything else that answers a point (the road measure) must never reach the stops table.
vi.mock("@/server/geo/mapbox", async (orig) => {
  const real = await orig<typeof import("@/server/geo/mapbox")>();
  return { ...real, geocodePermanent: vi.fn(async (address: string) => (/el paso/i.test(address) ? { label: "El Paso, TX", lat: 31.7587, lng: -106.4869 } : /dallas/i.test(address) ? { label: "Dallas, TX", lat: 32.7767, lng: -96.797 } : null)) };
});

import { prisma } from "@/lib/db";
import { BLANK_QUOTE, type QuoteStop, type QuoteValues } from "@/lib/quote";
import { saveCostProfile, saveTruck } from "@/server/tl/fleet";
import { bookQuote, getQuote, saveQuote } from "@/server/tl/quote";

/**
 * Quote review 2026-12-05, Phase 1 on the demo database: a quote saved with the road measure's points (as an older browser draft still sends them) stores none, reopens with El Paso
 * on Mountain time from its address alone, and a booking's stops get their points from the permanent geocoder only. Makes its own truck (named QC) and removes it afterwards.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const WS = "demo-workspace";
const BROKER = "QC Coords Broker";

const profile: Record<string, string> = {
  monthlyInsurance: "800",
  monthlyAuthority: "100",
  monthlyPhoneSubscriptions: "60",
  monthlyLoanPayment: "0",
  estimatedMonthlyMiles: "7000",
  maintenanceReservePerMile: "0.15",
  tireReservePerMile: "0.04",
  lastFuelPricePerGallon: "3.9",
  driverHourlyTarget: "25",
  archetype: "solo_owner"
};

describe.skipIf(!run)("Quote stop coordinates under Mapbox's terms", () => {
  const startedAt = new Date();
  let truck = "";

  // The temporary geocoder's points, as an older draft carried them: deliberately off from the permanent answers so a stored one would show.
  const quote = (over: Partial<QuoteValues> = {}): QuoteValues => ({
    ...BLANK_QUOTE,
    stops: [
      { role: "pickup", address: "Dallas, TX", appointment: "2031-02-04T08:00", lat: 32.1, lng: -96.1 } as QuoteStop,
      { role: "delivery", address: "El Paso, TX", appointment: "2031-02-05T09:00", lat: 31.1, lng: -106.1 } as QuoteStop
    ],
    broker: BROKER,
    offer: "2600",
    loadedMiles: "636",
    loadedHours: "10",
    emptyToPickup: "15",
    emptyHome: "0",
    marketRate: "2600",
    ...over
  });

  beforeAll(async () => {
    await prisma.customer.create({ data: { workspaceId: WS, name: BROKER, kind: "broker" } }).catch(() => undefined);
    const t = await saveTruck({ name: "QC Truck", type: "box_truck", mpg: "10", fuelType: "diesel" }, null);
    if (!t.ok) throw new Error("truck");
    truck = t.id;
    await saveCostProfile(truck, profile);
  });

  afterAll(async () => {
    const mine = await prisma.load.findMany({ where: { workspaceId: WS, OR: [{ brokerName: BROKER }, { vehicleId: truck }] }, select: { id: true } });
    const ids = mine.map((l) => l.id);
    await prisma.auditEvent.deleteMany({ where: { OR: [{ loadId: { in: ids } }, { createdAt: { gte: startedAt }, entity: "fleet" }, { createdAt: { gte: startedAt }, summary: { contains: BROKER } }] } });
    await prisma.load.deleteMany({ where: { id: { in: ids } } });
    await prisma.customer.deleteMany({ where: { workspaceId: WS, name: BROKER } });
    await prisma.vehicle.deleteMany({ where: { workspaceId: WS, name: { startsWith: "QC " } } });
  });

  test("a saved quote keeps no point, and reopens with El Paso on Mountain time from its address", async () => {
    const saved = await saveQuote(quote(), null, truck);
    if (!saved.ok) throw new Error("save");
    const stops = await prisma.stop.findMany({ where: { loadId: saved.id }, orderBy: { stopSequence: "asc" } });
    expect(stops.map((s) => [s.lat, s.lng])).toEqual([
      [null, null],
      [null, null]
    ]);
    // 09:00 at an El Paso dock is 16:00 UTC in February (Mountain, UTC-7), not 15:00 (Central).
    expect(stops[1]!.timeWindowEarliest!.toISOString()).toBe("2031-02-05T16:00:00.000Z");
    const back = await getQuote(saved.id);
    expect(back!.values.stops[1]).toMatchObject({ appointment: "2031-02-05T09:00", zone: "America/Denver" });
    expect(back!.values.stops.every((s) => !("lat" in s))).toBe(true);

    // Saved again (a new offer): still nothing stored, still Mountain.
    const again = await saveQuote({ ...back!.values, offer: "2700" }, saved.id, truck, WS, new Date(), { version: back!.version });
    expect(again.ok).toBe(true);
    const after = await prisma.stop.findMany({ where: { loadId: saved.id }, orderBy: { stopSequence: "asc" } });
    expect(after.every((s) => s.lat == null && s.lng == null)).toBe(true);
    expect(after[1]!.timeWindowEarliest!.toISOString()).toBe("2031-02-05T16:00:00.000Z");
  });

  test("a booking's stops get the permanent geocoder's points, never the measure's", async () => {
    const saved = await saveQuote(quote({ offer: "2650", stops: [{ role: "pickup", address: "Dallas, TX", appointment: "2031-02-11T08:00", lat: 32.1, lng: -96.1 } as QuoteStop, { role: "delivery", address: "El Paso, TX", appointment: "2031-02-12T09:00", lat: 31.1, lng: -106.1 } as QuoteStop] }), null, truck);
    if (!saved.ok) throw new Error("save");
    const back = await getQuote(saved.id);
    const booked = await bookQuote({ ...back!.values, stops: back!.values.stops.map((s, i) => ({ ...s, lat: i === 0 ? 32.1 : 31.1, lng: i === 0 ? -96.1 : -106.1 }) as QuoteStop) }, { vehicleId: truck, driverId: null }, null, saved.id, WS, new Date(), { version: back!.version });
    expect(booked.ok).toBe(true);
    const stops = await prisma.stop.findMany({ where: { loadId: saved.id }, orderBy: { stopSequence: "asc" } });
    expect(stops.map((s) => [Number(s.lat), Number(s.lng)])).toEqual([
      [32.7767, -96.797],
      [31.7587, -106.4869]
    ]);
  });
});
