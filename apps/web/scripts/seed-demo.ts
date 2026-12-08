/**
 * Seeds the TrueLane-shaped tables with an invented fleet: 3 trucks, 4 drivers, about 45 loads over 12 weeks with
 * stops, expenses, invoices and payments. Nothing here is real: the names, the brokers, the load and reference
 * numbers and the street-less city pairs are made up. Re-running replaces the demo workspace's data.
 *
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo npx tsx scripts/seed-demo.ts
 */
import { seedMessages } from "./seed-messages";
import { PrismaClient, Prisma } from "@prisma/client";
import { computeBreakEvenRpm, computeSurvivalFloorRpm } from "../src/truelane/lib/domain/calculators";
import { reasonLabel } from "../src/lib/disruptions";
import { nextDriverCode } from "../src/lib/driver-code";

const prisma = new PrismaClient();
const WORKSPACE_ID = "demo-workspace";
const DAY = 86_400_000;

// Deterministic pseudo-random so every run produces the same fleet.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(2026);
const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)];
const between = (lo: number, hi: number) => lo + rand() * (hi - lo);
const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

const BROKERS = ["Sample Freight Co", "Northline Brokerage", "Blue Mesa Logistics", "Harbor and Pine Freight", "Redwood Load Partners"];
const LANES: Array<{ from: string; to: string; miles: number; rpm: number }> = [
  { from: "Harrisburg, PA", to: "Columbus, OH", miles: 257.2, rpm: 2.35 },
  { from: "Dallas, TX", to: "Atlanta, GA", miles: 781, rpm: 2.05 },
  { from: "Houston, TX", to: "Memphis, TN", miles: 560, rpm: 2.15 },
  { from: "Chicago, IL", to: "Indianapolis, IN", miles: 183, rpm: 2.6 },
  { from: "Atlanta, GA", to: "Charlotte, NC", miles: 245, rpm: 2.3 },
  { from: "Nashville, TN", to: "Louisville, KY", miles: 175, rpm: 2.5 },
  { from: "Dallas, TX", to: "Oklahoma City, OK", miles: 206, rpm: 2.45 },
  { from: "Memphis, TN", to: "Dallas, TX", miles: 452, rpm: 2.0 },
  { from: "Columbus, OH", to: "Pittsburgh, PA", miles: 185, rpm: 2.55 },
  { from: "Kansas City, MO", to: "St. Louis, MO", miles: 248, rpm: 2.4 }
];
const DRIVERS = ["Alex Rivera", "Sam Okafor", "Jordan Lee", "Casey Brooks"];

// Where each lane city is, so the radar has a lane to put a truck on and the load's Where it is tab has a corridor to draw (the desk geocodes real addresses itself; a seed has no network).
const CITY: Record<string, { lat: number; lng: number }> = {
  "Harrisburg, PA": { lat: 40.2732, lng: -76.8867 },
  "Columbus, OH": { lat: 39.9612, lng: -82.9988 },
  "Dallas, TX": { lat: 32.7767, lng: -96.797 },
  "Atlanta, GA": { lat: 33.749, lng: -84.388 },
  "Houston, TX": { lat: 29.7604, lng: -95.3698 },
  "Memphis, TN": { lat: 35.1495, lng: -90.049 },
  "Chicago, IL": { lat: 41.8781, lng: -87.6298 },
  "Indianapolis, IN": { lat: 39.7684, lng: -86.1581 },
  "Charlotte, NC": { lat: 35.2271, lng: -80.8431 },
  "Nashville, TN": { lat: 36.1627, lng: -86.7816 },
  "Louisville, KY": { lat: 38.2527, lng: -85.7585 },
  "Oklahoma City, OK": { lat: 35.4676, lng: -97.5164 },
  "Pittsburgh, PA": { lat: 40.4406, lng: -79.9959 },
  "Kansas City, MO": { lat: 39.0997, lng: -94.5786 },
  "St. Louis, MO": { lat: 38.627, lng: -90.1994 }
};

const profileBase = {
  monthlyAuthority: 120,
  monthlyPhoneSubscriptions: 90,
  maintenanceReservePerMile: 0.15,
  tireReservePerMile: 0.04,
  driverHourlyTarget: 30,
  lastFuelPricePerGallon: 3.9,
  // What the broker pays for time at a dock beyond the free time (TrueLane's detention terms on a cost profile).
  detentionHourlyRate: 65,
  freeGraceMinutes: 120
};

async function main() {
  // Clean slate for the demo workspace (children cascade).
  // Statements first: their loads and drivers are held (RESTRICT) until they are gone.
  await prisma.settlementLoad.deleteMany({ where: { settlement: { workspaceId: WORKSPACE_ID } } });
  // The driver ledger (Wave 4: deductions, escrow, advances) holds its statements and drivers too; assignments hold their drivers.
  await prisma.driverLedgerEntry.deleteMany({ where: { workspaceId: WORKSPACE_ID } });
  await prisma.settlement.deleteMany({ where: { workspaceId: WORKSPACE_ID } });
  await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspaceId: WORKSPACE_ID } }, { driver: { workspaceId: WORKSPACE_ID } }] } });
  await prisma.workspace.deleteMany({ where: { id: WORKSPACE_ID } });
  await prisma.workspace.create({ data: { id: WORKSPACE_ID, name: "Demo fleet", plan: "pro" } });

  const trucks = [
    // What each can carry: the tractors pull a 53 ft trailer to the legal limits; the box truck is a 26 ft straight truck with a liftgate and a pallet jack.
    { name: "Unit 101", type: "heavy_duty", mpg: 6.8, insurance: 1450, loan: 1900, miles: 6500, base: "Dallas, TX", lat: 32.7767, lng: -96.7970, hos: 6, payload: 44000, length: 53, width: 8.5, height: 162, liftgate: false, ramp: false, jack: false },
    { name: "Unit 102", type: "heavy_duty", mpg: 6.5, insurance: 1380, loan: 0, miles: 7000, base: "Houston, TX", lat: 29.7604, lng: -95.3698, hos: 24, payload: 44000, length: 53, width: 8.5, height: 162, liftgate: false, ramp: false, jack: false },
    { name: "Unit 103", type: "box_truck", mpg: 9.2, insurance: 1100, loan: 1250, miles: 6000, base: "Oklahoma City, OK", lat: 35.4676, lng: -97.5164, hos: null, payload: 9500, length: 26, width: 8, height: 96, liftgate: true, ramp: false, jack: true }
  ];
  const vehicles: Array<{ id: string; mpg: number; breakEven: number; terminal: string }> = [];
  for (const t of trucks) {
    const input = {
      ...profileBase,
      monthlyInsurance: t.insurance,
      monthlyLoanPayment: t.loan,
      estimatedMonthlyMiles: t.miles,
      truckReplacementMonthly: t.loan === 0 ? 700 : 0,
      annualFixedCosts: 2400,
      archetype: "solo_owner"
    };
    const breakEven = computeBreakEvenRpm(input);
    const v = await prisma.vehicle.create({
      data: {
        workspaceId: WORKSPACE_ID,
        name: t.name,
        type: t.type,
        mpg: t.mpg,
        fuelType: "diesel",
        homeBaseAddress: t.base,
        homeBaseLat: t.lat,
        homeBaseLng: t.lng,
        hosAvailableHours: t.hos,
        hosSyncedAt: t.hos != null ? new Date() : null,
        terminal: t.base.split(",")[0],
        payloadLbs: t.payload,
        maxLengthFt: t.length,
        maxWidthFt: t.width,
        maxHeightIn: t.height,
        hasLiftgate: t.liftgate,
        hasRamp: t.ramp,
        hasPalletJack: t.jack,
        costProfile: {
          create: {
            monthlyInsurance: input.monthlyInsurance,
            monthlyAuthority: input.monthlyAuthority,
            monthlyPhoneSubscriptions: input.monthlyPhoneSubscriptions,
            monthlyLoanPayment: input.monthlyLoanPayment,
            estimatedMonthlyMiles: input.estimatedMonthlyMiles,
            maintenanceReservePerMile: input.maintenanceReservePerMile,
            tireReservePerMile: input.tireReservePerMile,
            driverHourlyTarget: input.driverHourlyTarget,
            lastFuelPricePerGallon: input.lastFuelPricePerGallon,
            detentionHourlyRate: input.detentionHourlyRate,
            freeGraceMinutes: input.freeGraceMinutes,
            truckReplacementMonthly: input.truckReplacementMonthly,
            annualFixedCosts: input.annualFixedCosts,
            archetype: "solo_owner",
            breakEvenRpm: round(breakEven, 4),
            survivalFloorRpm: round(computeSurvivalFloorRpm(input), 4)
          }
        }
      }
    });
    vehicles.push({ id: v.id, mpg: t.mpg, breakEven, terminal: t.base.split(",")[0]! });
  }

  // Six trailers: two hooked to tractors, one free, one in the shop, one with a lapsed registration and one whose inspection is due soon.
  const inDays = (n: number) => new Date(Date.now() + n * DAY);
  const TRAILERS = [
    { number: "T-101", type: "dry_van", terminal: "Dallas", hook: 0, reg: 300, insp: 200, plate: "TLA1101", location: "Dallas yard" },
    { number: "T-102", type: "reefer", terminal: "Houston", hook: 1, reg: 220, insp: 150, plate: "TLA1102", location: "Houston yard" },
    { number: "T-103", type: "flatbed", terminal: "Dallas", hook: -1, reg: 400, insp: 250, plate: "TLA1103", location: "Dallas yard, door 4", droppedDaysAgo: 4.2 },
    { number: "T-104", type: "dry_van", terminal: "Dallas", hook: -1, reg: 300, insp: 200, plate: "TLA1104", location: "Dallas shop", status: "in_shop" },
    { number: "T-105", type: "dry_van", terminal: "Houston", hook: -1, reg: -10, insp: 120, plate: "TLA1105", location: "Houston yard", droppedDaysAgo: 1.1 },
    { number: "T-106", type: "dry_van", terminal: "Houston", hook: -1, reg: 180, insp: 12, plate: "TLA1106", location: "Houston yard", droppedDaysAgo: 6.5 }
  ];
  for (const t of TRAILERS) {
    await prisma.trailer.create({
      data: {
        workspaceId: WORKSPACE_ID,
        number: t.number,
        type: t.type,
        plate: t.plate,
        plateState: "TX",
        ownership: "owned",
        lengthFt: 53,
        widthIn: 102,
        maxPayloadLbs: 44000,
        axles: 2,
        status: t.status ?? "available",
        terminal: t.terminal,
        location: t.location,
        currentVehicleId: t.hook >= 0 ? vehicles[t.hook]!.id : null,
        // A dropped trailer sits where it was left, and the time since starts its dwell clock.
        ...(t.droppedDaysAgo != null
          ? { unhookedAt: inDays(-t.droppedDaysAgo), lastLat: CITY[t.terminal === "Dallas" ? "Dallas, TX" : "Houston, TX"]!.lat + 0.01, lastLng: CITY[t.terminal === "Dallas" ? "Dallas, TX" : "Houston, TX"]!.lng - 0.01, lastLocatedAt: inDays(-t.droppedDaysAgo) }
          : {}),
        registrationExpiry: inDays(t.reg),
        inspectionExpiry: inDays(t.insp)
      }
    });
  }

  // Mostly per mile, one hourly: the two pay models the phone's verdict knows.
  const USUAL_PAY = [
    { kind: "cpm", rate: 0.5 },
    { kind: "cpm", rate: 0.52 },
    { kind: "hourly", rate: 18 },
    { kind: "cpm", rate: 0.55 }
  ];
  const drivers = [];
  const takenCodes = new Set<string>();
  for (const [i, name] of DRIVERS.entries()) {
    const code = nextDriverCode(name, takenCodes);
    takenCodes.add(code);
    drivers.push(
      await prisma.driver.create({
        data: {
          workspaceId: WORKSPACE_ID,
          name,
          code,
          phone: `(214) 555-01${String(10 + i)}`,
          email: `driver${i + 1}@example.test`,
          cdlClass: "A",
          cdlExpiry: new Date(Date.now() + (200 + i * 90) * DAY),
          // The last driver's medical card lapses in 20 days, so the "lapses soon" alert has something to show.
          medicalCardExpiry: new Date(Date.now() + (i === DRIVERS.length - 1 ? 20 : 150 + i * 60) * DAY),
          assignedVehicleId: vehicles[i % vehicles.length].id,
          terminal: vehicles[i % vehicles.length].terminal,
          // What each is usually paid, so an assignment starts from it (the Drivers page and the assign form show it).
          defaultPayKind: USUAL_PAY[i % USUAL_PAY.length]!.kind,
          defaultPayRate: USUAL_PAY[i % USUAL_PAY.length]!.rate
        }
      })
    );
  }

  // The terminals in use become the fleet's managed list (Settings, Terminals).
  const terminalNames = [...new Set([...vehicles.map((v) => v.terminal), ...TRAILERS.map((t) => t.terminal)].filter(Boolean))].sort();
  await prisma.terminal.createMany({ data: terminalNames.map((name) => ({ workspaceId: WORKSPACE_ID, name })) });

  // Shifts for most of the demo drivers, so the Planner shows ON SHIFT and OFF DUTY; Casey has none, so the demo shows a driver who is neither on nor off.
  const week = (shift: { start: number; end: number }, days: number[]) => Array.from({ length: 7 }, (_, d) => (days.includes(d) ? shift : null));
  const shifts = [week({ start: 6 * 60, end: 18 * 60 }, [1, 2, 3, 4, 5]), week({ start: 8 * 60, end: 20 * 60 }, [1, 2, 3, 4, 5, 6]), week({ start: 22 * 60, end: 6 * 60 }, [0, 1, 2, 3, 4])];
  for (const [i, w] of shifts.entries()) await prisma.driverSchedule.create({ data: { workspaceId: WORKSPACE_ID, driverId: drivers[i]!.id, week: w, setBy: "seed" } });

  const now = Date.now();
  let seq = 40000;

  // The deadhead-trap load from the site clips: $650 over 51 / 257.2 / 237 miles. Unassigned, waiting on the board.
  const demoLoad = {
    status: "draft",
    lane: LANES[0],
    offer: 650,
    pickupDh: 51,
    returnDh: 237,
    daysAgo: -2,
    brokerIdx: 0
  };

  type Plan = {
    status: "draft" | "accepted" | "in_progress" | "completed" | "cancelled" | "tonu";
    lane: (typeof LANES)[number];
    offer: number;
    pickupDh: number;
    returnDh: number;
    daysAgo: number;
    brokerIdx: number;
    paid?: boolean;
    invoiced?: boolean;
    /** For a load that was sent and is waiting: how long ago, so the "no answer yet" alert has a real wait to measure. */
    sentHoursAgo?: number;
    /** Hours from now for the pickup window (start, end) and the delivery window (start, end), for loads that are on the road. */
    windows?: [number, number, number, number];
    /** Whether the driver reached the pickup on time or late, for loads on the road. */
    pickupArrival?: "ontime" | "late";
    /** A load that fell through: why, and when (hours from the pickup window's start; negative is before it). */
    cancelReason?: string;
    cancelAtHours?: number;
    tonuFee?: number;
  };
  const plans: Plan[] = [demoLoad as Plan];
  // 4 more unassigned drafts. The first picks up in about 20 hours, so the "pickup is close and no driver" alert has one to show.
  for (let i = 0; i < 4; i++) {
    const lane = pick(LANES);
    plans.push({ status: "draft", lane, offer: round(lane.miles * lane.rpm * between(0.85, 1.1), 0), pickupDh: round(between(20, 90), 0), returnDh: round(between(60, 260), 0), daysAgo: i === 0 ? -0.5 : -1 - i, brokerIdx: i % BROKERS.length });
  }
  // 3 sent and waiting, 4 on the road. Drivers go round the four in order, and the windows are spread so that no driver is on
  // two loads at once, except one on purpose: the third sent load overlaps the load that driver is already running, which
  // is what the "double-booked" alert and the assignment guard are shown against.
  const SENT_DAYS = [-4, -5, -0.5];
  const SENT_HOURS_AGO = [2, 5, 9];
  // The four on the road, as hours from now: one on time and due today, one whose pickup ran late and whose delivery is now
  // overdue, and two with a delivery tomorrow. The last overlaps the third sent load above.
  const ROAD: Array<{ windows: [number, number, number, number]; pickupArrival: "ontime" | "late" }> = [
    { windows: [-20, -17, 2, 6], pickupArrival: "ontime" },
    { windows: [-30, -27, -3, -1], pickupArrival: "late" },
    { windows: [-10, -7, 14, 18], pickupArrival: "ontime" },
    { windows: [-5, -2, 20, 26], pickupArrival: "ontime" }
  ];
  for (let i = 0; i < 7; i++) {
    const lane = pick(LANES);
    plans.push({
      status: i < 3 ? "accepted" : "in_progress",
      lane,
      offer: round(lane.miles * lane.rpm * between(0.9, 1.15), 0),
      pickupDh: round(between(15, 80), 0),
      returnDh: round(between(40, 220), 0),
      daysAgo: i < 3 ? SENT_DAYS[i] : 0,
      brokerIdx: i % BROKERS.length,
      sentHoursAgo: i < 3 ? SENT_HOURS_AGO[i] : undefined,
      windows: i < 3 ? undefined : ROAD[i - 3]!.windows,
      pickupArrival: i < 3 ? undefined : ROAD[i - 3]!.pickupArrival
    });
  }
  // 30 finished over 12 weeks; the newest are invoiced and unpaid, the rest paid.
  for (let i = 0; i < 30; i++) {
    const lane = pick(LANES);
    const daysAgo = 3 + Math.floor((i / 30) * 84);
    plans.push({
      status: "completed",
      lane,
      offer: round(lane.miles * lane.rpm * between(0.88, 1.18), 0),
      pickupDh: round(between(10, 90), 0),
      returnDh: round(between(0, 150), 0),
      daysAgo,
      brokerIdx: i % BROKERS.length,
      invoiced: true,
      paid: daysAgo > 35 || i % 4 === 0
    });
  }
  // Loads that fell through: two cancelled before the pickup, and one TONU (the driver got there and the shipper was not ready).
  for (const [daysAgo, status, reason, atHours, fee] of [
    [9, "cancelled", "broker_cancelled", -20, undefined],
    [20, "cancelled", "weather_road", -3, undefined],
    [14, "tonu", "shipper_not_ready", 3, 175]
  ] as const) {
    const lane = pick(LANES);
    plans.push({ status, lane, offer: round(lane.miles * lane.rpm, 0), pickupDh: round(between(15, 70), 0), returnDh: 0, daysAgo, brokerIdx: daysAgo % BROKERS.length, cancelReason: reason, cancelAtHours: atHours, tonuFee: fee });
  }

  const arrivalRng = rng(7711); // its own sequence, so adding arrivals leaves every other number in the seed as it was
  let drvCursor = 0;
  const audits: Prisma.AuditEventCreateManyInput[] = [];
  for (const p of plans) {
    seq += 1;
    // The deadhead-trap load always runs on Unit 101 so its floor is the one the site clips describe.
    const vehicle = p === (demoLoad as Plan) ? vehicles[0] : vehicles[seq % vehicles.length];
    const when = new Date(now - p.daysAgo * DAY);
    const HOUR = 3_600_000;
    // The pickup and delivery windows: spelled out for loads on the road, otherwise 8-11 am on the day and 8 am-noon the next.
    const pk0 = p.windows ? now + p.windows[0] * HOUR : when.getTime() + 8 * HOUR;
    const pk1 = p.windows ? now + p.windows[1] * HOUR : when.getTime() + 11 * HOUR;
    const dl0 = p.windows ? now + p.windows[2] * HOUR : when.getTime() + DAY + 8 * HOUR;
    const dl1 = p.windows ? now + p.windows[3] * HOUR : when.getTime() + DAY + 12 * HOUR;
    // When the driver reached a stop: usually a little early or on time, sometimes 25 to 90 minutes after the window closed.
    const arrive = (earliest: number, latest: number, late: boolean) =>
      late ? new Date(latest + (25 + Math.floor(arrivalRng() * 65)) * 60_000) : new Date(Math.min(latest, earliest + (Math.floor(arrivalRng() * 45) - 15) * 60_000));
    const finished = p.status === "completed";
    const pickupArrived = finished ? arrive(pk0, pk1, arrivalRng() < 0.2) : p.status === "in_progress" || p.status === "tonu" ? arrive(pk0, pk1, p.pickupArrival === "late") : null;
    const deliveryArrived = finished ? arrive(dl0, dl1, arrivalRng() < 0.15) : null;
    const cancelledAt = p.cancelAtHours != null ? new Date(pk0 + p.cancelAtHours * HOUR) : null;
    // A third of the loads came in as a rate confirmation (the rest were booked by phone or board); the rate cons page lists those.
    const fromRateCon = seq % 3 === 0;
    const loaded = p.lane.miles;
    const covered = p.status === "completed" && rand() < 0.45; // some finished loads had a load back
    const returnDh = covered ? 0 : p.returnDh;
    const fuelGallons = (p.pickupDh + loaded + returnDh) / vehicle.mpg;
    const fuel = p.status === "completed" ? round(fuelGallons * between(3.6, 4.2)) : 0;
    const tolls = p.status === "completed" ? round(between(0, 60)) : 0;
    const bench = round((p.offer / (p.pickupDh + loaded + p.returnDh)) * between(0.9, 1.25), 2);
    const invoicedAt = p.invoiced ? new Date(when.getTime() + 1 * DAY) : null;
    // A payment cannot be dated after today: a recent invoice that would only be paid weeks from now stays invoiced and unpaid.
    const dueToPay = p.paid && invoicedAt ? new Date(invoicedAt.getTime() + Math.floor(between(18, 34)) * DAY) : null;
    const paidAt = dueToPay && dueToPay.getTime() <= now ? dueToPay : null;
    const load = await prisma.load.create({
      data: {
        workspaceId: WORKSPACE_ID,
        vehicleId: vehicle.id,
        channel: fromRateCon ? "rate_con" : "dispatch",
        brokerName: BROKERS[p.brokerIdx],
        originAddress: p.lane.from,
        destinationAddress: p.lane.to,
        trailerType: vehicle.mpg > 9 ? null : "dry_van", // a box truck carries its own box: there is no trailer to name
        pickupDeadheadMiles: p.pickupDh,
        loadedMiles: loaded,
        returnDeadheadMiles: returnDh,
        quotedRevenue: p.offer,
        actualRevenue: p.status === "completed" ? p.offer : null,
        fuelSurcharge: 0,
        expenseFuelActual: fuel,
        expenseTolls: tolls,
        // "accepted" in the plan means sent and waiting for the answer: the assignment is dispatched, and a load whose driver has not said yes is a draft (src/lib/load-state.ts).
        status: p.status === "accepted" ? "draft" : p.status,
        scheduledDate: p.windows ? new Date(pk0) : when,
        completedAt: p.status === "completed" ? new Date(when.getTime() + 1 * DAY) : null,
        cancelledAt,
        cancelReason: p.cancelReason ?? null,
        tonuRevenue: p.tonuFee ?? null,
        isBackhaul: covered,
        stopsCount: 2,
        payTermsDays: 30,
        paymentTerms: "net_30",
        marketBenchmark: bench,
        loadNumber: `DM-${seq}`,
        poNumber: `PO-${Math.floor(between(10000, 99999))}`,
        pickupNumbers: [`PU-${Math.floor(between(1000, 9999))}`],
        deliveryNumbers: [`DEL-${Math.floor(between(1000, 9999))}`],
        invoiceNumber: invoicedAt ? `INV-${seq}` : null,
        invoicedAmount: invoicedAt ? p.offer : null,
        paymentStatus: paidAt ? "paid" : invoicedAt ? "invoiced" : null,
        invoicedAt,
        paidAt,
        paidAmount: paidAt ? p.offer : null,
        snapshotBaseFloorRpm: p.status === "draft" || p.status === "cancelled" ? null : round(vehicle.breakEven, 4),
        snapshotArchetype: p.status === "draft" || p.status === "cancelled" ? null : "solo_owner",
        snapshotMpg: p.status === "draft" || p.status === "cancelled" ? null : vehicle.mpg,
        stops: {
          create: [
            {
              stopSequence: 1,
              stopType: "pickup",
              stopRole: "pickup",
              addressString: p.lane.from,
              lat: CITY[p.lane.from]?.lat,
              lng: CITY[p.lane.from]?.lng,
              facilityName: `${p.lane.from.split(",")[0]} Distribution`,
              timeWindowEarliest: new Date(pk0),
              timeWindowLatest: new Date(pk1),
              arrivedAt: pickupArrived,
              referenceNumbers: [`PU-${seq}`],
              waitMinutes: p.status === "completed" ? Math.floor(between(0, 210)) : p.status === "tonu" ? 180 : p.status === "in_progress" ? Math.floor(arrivalRng() * 140) : null
            },
            {
              stopSequence: 2,
              stopType: "delivery",
              stopRole: "delivery",
              addressString: p.lane.to,
              lat: CITY[p.lane.to]?.lat,
              lng: CITY[p.lane.to]?.lng,
              facilityName: `${p.lane.to.split(",")[0]} Receiving`,
              timeWindowEarliest: new Date(dl0),
              timeWindowLatest: new Date(dl1),
              arrivedAt: deliveryArrived,
              referenceNumbers: [`DEL-${seq}`],
              stopNotes: "Check in at the gate",
              waitMinutes: p.status === "completed" ? Math.floor(between(0, 150)) : null
            }
          ]
        },
        segments:
          p.status === "completed"
            ? {
                create: [
                  { segmentType: "pickup_dh", miles: p.pickupDh },
                  { segmentType: "loaded", miles: loaded },
                  ...(returnDh > 0 ? [{ segmentType: "return_dh", miles: returnDh }] : [])
                ]
              }
            : undefined
      }
    });
    if (fromRateCon) {
      const readAt = new Date(Math.min(when.getTime() - 0.5 * DAY, now - HOUR));
      audits.push({ workspaceId: WORKSPACE_ID, loadId: load.id, loadNumber: load.loadNumber, actor: "Dispatcher", entity: "intake", action: "rate_con_saved", summary: `Read from a rate confirmation from ${BROKERS[p.brokerIdx]} and reviewed`, after: { Load: load.loadNumber, Broker: BROKERS[p.brokerIdx], Stops: 2 }, createdAt: readAt });
    }
    if (p.status === "cancelled") {
      const label = reasonLabel(p.cancelReason);
      audits.push({ workspaceId: WORKSPACE_ID, loadId: load.id, loadNumber: load.loadNumber, actor: "Dispatcher", entity: "load", action: "cancelled", summary: `Cancelled: ${label}`, before: { Status: "Needs a driver", Driver: null }, after: { Status: "Cancelled", Reason: label }, createdAt: cancelledAt! });
    }
    if (p.status !== "draft" && p.status !== "cancelled") {
      const driver = drivers[drvCursor++ % drivers.length];
      const kind = drvCursor % 3 === 0 ? "flat" : "cpm";
      const rate = kind === "flat" ? round(p.offer * 0.45, 0) : 0.5;
      const est = kind === "flat" ? rate : round(rate * loaded, 2);
      const dispatchedAt = p.sentHoursAgo != null ? new Date(now - p.sentHoursAgo * 3_600_000) : new Date(when.getTime() - DAY);
      const respondedAt = p.status === "accepted" ? null : new Date(when.getTime() - DAY / 2);
      await prisma.load.update({ where: { id: load.id }, data: { createdAt: new Date(dispatchedAt.getTime() - 2 * 3_600_000) } });
      await prisma.assignment.create({
        data: {
          createdAt: new Date(dispatchedAt.getTime() - 3_600_000),
          loadId: load.id,
          driverId: driver.id,
          payKind: kind,
          payRate: new Prisma.Decimal(rate),
          payEstimate: est,
          status: p.status === "accepted" ? "dispatched" : p.status === "in_progress" ? "in_progress" : "completed", // a TONU's driver did the trip to the pickup
          dispatchedAt,
          respondedAt
        }
      });

      // The history that would exist by now: assigned, sent, answered, and for finished loads invoiced and paid.
      const payText = kind === "flat" ? `Flat $${rate.toFixed(2)}` : `$${rate.toFixed(2)}/mi`;
      const base = { workspaceId: WORKSPACE_ID, loadId: load.id, loadNumber: load.loadNumber, actor: "Dispatcher" };
      audits.push({ ...base, entity: "assignment", action: "assigned", summary: `${driver.name} assigned at ${payText}`, before: Prisma.JsonNull, after: { Driver: driver.name, Pay: payText, Estimate: `$${est.toFixed(2)}` }, createdAt: new Date(dispatchedAt.getTime() - 3_600_000) });
      audits.push({ ...base, entity: "assignment", action: "sent", summary: `Sent to ${driver.name}`, before: { Status: "Assigned, not sent" }, after: { Status: "Sent, waiting" }, createdAt: dispatchedAt });
      if (respondedAt) audits.push({ ...base, entity: "assignment", action: "accepted", summary: `${driver.name} accepted`, before: { Status: "Sent, waiting" }, after: { Status: "Driver accepted" }, createdAt: respondedAt });
      if (p.status === "tonu") {
        const label = reasonLabel(p.cancelReason);
        audits.push({ ...base, entity: "load", action: "tonu", summary: `TONU, $${p.tonuFee!.toFixed(2)}: ${label}`, before: { Status: "Driver accepted" }, after: { Status: "TONU", Reason: label, Fee: `$${p.tonuFee!.toFixed(2)}` }, createdAt: cancelledAt! });
      }
      if (invoicedAt) audits.push({ ...base, entity: "invoice", action: "invoiced", summary: `INV-${seq} created for $${p.offer.toFixed(2)}`, before: { Invoice: null, Amount: null }, after: { Invoice: `INV-${seq}`, Amount: `$${p.offer.toFixed(2)}`, Terms: "Net 30" }, createdAt: invoicedAt });
      if (paidAt) audits.push({ ...base, entity: "invoice", action: "paid", summary: `INV-${seq} paid, $${p.offer.toFixed(2)}`, before: { Status: "Invoiced" }, after: { Status: "Paid", Amount: `$${p.offer.toFixed(2)}` }, createdAt: paidAt });
    }
  }
  await prisma.auditEvent.createMany({ data: audits });
  await seedMessages(prisma, WORKSPACE_ID);

  const counts = {
    vehicles: await prisma.vehicle.count(),
    drivers: await prisma.driver.count(),
    loads: await prisma.load.count(),
    stops: await prisma.stop.count(),
    assignments: await prisma.assignment.count(),
    auditEvents: await prisma.auditEvent.count()
  };
  // Invoices as their own records (docs/MONEY_PLAN.md, Wave 1): the seed writes loads in bulk, so their records are made here.
  const { ensureInvoiceRecords } = await import("../src/server/tl/invoice-records");
  await ensureInvoiceRecords(prisma, WORKSPACE_ID);
  console.log("seeded", counts);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
