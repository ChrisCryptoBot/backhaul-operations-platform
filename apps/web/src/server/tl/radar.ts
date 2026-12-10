import { terminalFilter, type Terminals } from "@/lib/scope";
import { prisma } from "@/lib/db";
import { equipmentCode, dwellSentence, idleLine, idleMinutes, idleSentence } from "@/lib/radar";
import { inAnyRegion, validCoord } from "@/lib/radar-regions";
import { classifyTractor, dwell, engineStateOf, fleetCounts, geofence, hosHoursLeft, roadMilesLeft, roadSchedule, scheduleState, speedLine, stopsAhead, type EngineState, type EtaPlan, type FleetCounts, type TractorState } from "@/lib/telematics";
import { partnerState } from "@/server/partners/call";
import { numOrNull } from "./convert";
import { fixAge } from "@/lib/whereabouts";
import { readRoadRoute, readWayThere } from "./road-route-cache";
import { getThresholds } from "./thresholds";
import { currentWorkspaceId } from "./workspace";

/**
 * The radar's data: every tractor and trailer that has a position, what each is doing, and the money leaks (idle fuel, trailer dwell), read in a fixed number of queries however big the fleet is and
 * scoped to the workspace and, when one is chosen, a terminal. Plain JSON for the map and the lists. A unit with no position is not on the map but is still counted.
 */
const OPEN_LOAD = ["accepted", "in_progress"];

/**
 * A truck is in a terminal's view when the truck is based there, or when the driver seated in it (an active driver assigned to it) works out of it: a truck with no terminal of its own, or one on
 * loan, still shows where its driver is dispatched from. Under AND, so it never collides with an OR of the caller's. No scope adds nothing.
 */
export function truckInTerminal(terminal: Terminals): object {
  const f = terminal != null ? terminalFilter(terminal) : undefined;
  return f === undefined ? {} : { AND: [{ OR: [{ terminal: f }, { drivers: { some: { active: true, terminal: f } } }] }] };
}
const OPEN_FOR_TRAILER = ["draft", "accepted", "in_progress"];

type RoutedLoad = { id: string; status: string; stops: Array<{ lat: unknown; lng: unknown; arrivedAt: Date | null; timeWindowLatest: Date | null }> };
/** Where a load stands on the road routes already kept in memory (the map never fetches one: no fan-out of directions calls): the road the truck is on, whether it is running late, and whether lateness could not be checked yet. */
function onTheRoad(load: RoutedLoad, here: { lat: number; lng: number }, plan: EtaPlan, stale: boolean, now: Date): { roadName: string | null; late: boolean; unchecked: boolean } {
  const placed = load.stops.map((s) => ({ ...s, lat: numOrNull(s.lat as never), lng: numOrNull(s.lng as never) })).filter((s): s is typeof s & { lat: number; lng: number } => s.lat != null && s.lng != null);
  if (placed.length < 2) return { roadName: null, late: false, unchecked: false };
  const { ahead, approaching } = stopsAhead(load.status, placed, here);
  const left = roadMilesLeft({ here, approaching, planned: readRoadRoute(load.id, placed, now.getTime()), way: readWayThere(load.id, ahead, now.getTime())?.route });
  const destination = placed[placed.length - 1]!;
  const milesLeft = stale ? null : (left?.miles ?? null);
  const sched = load.status === "in_progress" ? roadSchedule({ here, destination, milesLeft, plan, windowLatest: destination.timeWindowLatest, now: now.getTime() }) : null;
  // Not checked: under way, a fresh fix, a window to judge against, still short of the delivery, and no road miles in memory. A truck inside the delivery's geofence is there, not unchecked.
  const unchecked = load.status === "in_progress" && !stale && sched == null && milesLeft == null && !geofence(here, destination).inside && scheduleState(now.getTime(), destination.timeWindowLatest) != null;
  return { roadName: left?.roadName ?? null, late: sched === "late", unchecked };
}

export type RadarTractor = {
  id: string;
  name: string;
  lat: number;
  lng: number;
  headingDeg: number | null;
  speedMph: number | null;
  engine: EngineState | null;
  state: TractorState | null;
  /** "70 MPH · I-80 W". */
  road: string;
  driver: string | null;
  loadId: string | null;
  loadNumber: string | null;
  /** Under way on a load and late for the last stop's window (the drawer's own rule, `roadSchedule`). */
  late: boolean;
  /** Under way with a fresh position and an open window, but no road route in memory yet so lateness cannot be judged. */
  lateUnknown: boolean;
  /** The trailer it pulls. A hooked trailer is where its tractor is, so it travels with the tractor and not as a unit of its own. */
  trailer: { number: string; code: string; loaded: boolean } | null;
  locatedAt: string;
  /** What standing with the engine on has cost, when it is (frozen at `locatedAt` once stale). */
  idle: { minutes: number; gallons: number; cashLost: number | null; sentence: string; todayHours: number | null } | null;
};

export type RadarTrailer = {
  id: string;
  number: string;
  code: string;
  /** The trailer's length in feet, when it is known. */
  lengthFt: number | null;
  lat: number;
  lng: number;
  hooked: boolean;
  hookedTo: string | null;
  /** On a load that is under way. */
  loaded: boolean;
  locatedAt: string | null;
  dwell: { hours: number; alert: boolean; amount: number; waived: boolean; typed: boolean; sentence: string } | null;
};

export type RadarData = {
  tractors: RadarTractor[];
  trailers: RadarTrailer[];
  counts: FleetCounts;
  /** The newest fix across tractors and trailers, so the screen can say how old the picture is. */
  asOf: string | null;
  /** Dropped trailers that have no valid map point (counted in `droppedTrailers`, omitted from map pins). */
  unplacedDropped: number;
  /** Plotted units outside Lower 48 / Alaska / Hawaii bounds. */
  outsideRegions: number;
  /** Whether an ELD is connected (else the screen says how to connect one). */
  connected: boolean;
  /** The workspace it was read for, so a reader can say this desk's own provider warnings in its own zone. */
  workspaceId: string;
};

export async function getRadarData(
  workspaceId = currentWorkspaceId(),
  terminal: Terminals = null,
  now = new Date(),
  opts: { scope?: "all" | "tractors" | "trailers" } = {}
): Promise<RadarData> {
  const scope = opts.scope ?? "all";
  const wantTractors = scope !== "trailers";
  const wantTrailers = scope !== "tractors";

  const [trucks, terms, state] = await Promise.all([
    wantTractors
      ? prisma.vehicle.findMany({
          where: { workspaceId, archivedAt: null, ...truckInTerminal(terminal) },
          select: {
            id: true,
            name: true,
            lastLat: true,
            lastLng: true,
            lastLocatedAt: true,
            lastSpeedMph: true,
            lastHeadingDeg: true,
            hosAvailableHours: true,
            hosSyncedAt: true,
            engineState: true,
            idleHoursToday: true,
            idleSince: true,
            costProfile: { select: { lastFuelPricePerGallon: true } },
            drivers: { where: { active: true }, select: { name: true }, take: 1, orderBy: { name: "asc" } }
          }
        })
      : Promise.resolve([]),
    // Always read: the trailers' dwell terms, and the planning speed every arrival is worked out at.
    getThresholds(workspaceId),
    partnerState("eld", null, workspaceId)
  ]);
  const truckIds = trucks.map((t) => t.id);

  // Trailers: scoped by trailer terminal, plus trailers hooked to in-scope tractors when reading tractors too.
  const trailersPromise = wantTrailers
    ? prisma.trailer.findMany({
        where: {
          workspaceId,
          archivedAt: null,
          ...(terminal != null ? { OR: [{ terminal: terminalFilter(terminal) }, ...(truckIds.length ? [{ currentVehicleId: { in: truckIds } }] : [])] } : {})
        },
        select: { id: true, number: true, type: true, lengthFt: true, terminal: true, currentVehicleId: true, lastLat: true, lastLng: true, lastLocatedAt: true, unhookedAt: true, dwellRateOverride: true, dwellDaysOverride: true, dwellWaived: true }
      })
    : Promise.resolve([]);
  // Split load reads: tractors need stops for road-miles ETA; trailers only need status flags without pulling 5,000 sets of stops.
  const truckLoadsPromise = truckIds.length
    ? prisma.load.findMany({
        where: { workspaceId, deletedAt: null, vehicleId: { in: truckIds }, status: { in: OPEN_LOAD } },
        select: { id: true, loadNumber: true, status: true, vehicleId: true, stops: { orderBy: { stopSequence: "asc" }, select: { lat: true, lng: true, arrivedAt: true, timeWindowLatest: true } } }
      })
    : Promise.resolve([]);

  const [trailers, truckLoads] = await Promise.all([trailersPromise, truckLoadsPromise]);
  const trailerIds = trailers.map((t) => t.id);
  const trailerLoads = trailerIds.length
    ? await prisma.load.findMany({
        where: { workspaceId, deletedAt: null, trailerId: { in: trailerIds }, status: { in: OPEN_FOR_TRAILER } },
        select: { trailerId: true, status: true }
      })
    : [];

  const loadOfTruck = new Map<string, (typeof truckLoads)[number]>();
  for (const l of truckLoads.sort((a, b) => (a.status === "in_progress" ? 0 : 1) - (b.status === "in_progress" ? 0 : 1))) if (l.vehicleId && !loadOfTruck.has(l.vehicleId)) loadOfTruck.set(l.vehicleId, l);
  const trailerOfTruck = new Map(trailers.filter((t) => t.currentVehicleId).map((t) => [t.currentVehicleId!, t]));
  const reloaded = new Set(trailerLoads.filter((l) => l.trailerId).map((l) => l.trailerId!));
  const loadedTrailers = new Set(trailerLoads.filter((l) => l.trailerId && l.status === "in_progress").map((l) => l.trailerId!));
  const truckName = new Map(trucks.map((t) => [t.id, t.name ?? "a tractor"]));

  // The fleet's fuel price: a truck's own when it has one, else the average of the fleet's (never a guess when nobody has one).
  const prices = trucks.map((t) => numOrNull(t.costProfile?.lastFuelPricePerGallon)).filter((p): p is number => p != null && p > 0);
  const fleetPrice = prices.length > 0 ? prices.reduce((a, b) => a + b, 0) / prices.length : null;

  const radarTractors: RadarTractor[] = [];
  const classes: Array<{ state: TractorState | null }> = [];
  let outsideRegions = 0;
  let newestMs: number | null = null;
  const noteNewest = (d: Date | null | undefined) => {
    if (!d) return;
    const ms = d.getTime();
    if (newestMs == null || ms > newestMs) newestMs = ms;
  };

  for (const t of trucks) {
    const engine = engineStateOf(t.engineState);
    const speed = numOrNull(t.lastSpeedMph);
    const load = loadOfTruck.get(t.id) ?? null;
    const stale = fixAge(t.lastLocatedAt, now.getTime())?.old === true;
    const rawState = classifyTractor({ engine, speedMph: speed, onLoad: load != null });
    const st: TractorState | null = stale && rawState != null ? "old" : rawState;
    classes.push({ state: st });
    const lat = numOrNull(t.lastLat);
    const lng = numOrNull(t.lastLng);
    if (!validCoord(lat, lng) || !t.lastLocatedAt) continue;
    noteNewest(t.lastLocatedAt);
    if (!inAnyRegion(lat!, lng!)) outsideRegions += 1;
    const price = numOrNull(t.costProfile?.lastFuelPricePerGallon) ?? fleetPrice;
    const minutes = rawState === "idling" && t.idleSince ? idleMinutes(t.idleSince, t.lastLocatedAt, now.getTime(), stale) : null;
    const line = minutes != null ? idleLine(minutes, price && price > 0 ? price : null) : null;
    const trailer = trailerOfTruck.get(t.id);
    const way = load ? onTheRoad(load, { lat: lat!, lng: lng! }, { mph: terms.planningSpeedMph, hoursLeft: hosHoursLeft(numOrNull(t.hosAvailableHours), t.hosSyncedAt, now.getTime()) }, stale, now) : { roadName: null, late: false, unchecked: false };
    radarTractors.push({
      id: t.id,
      name: t.name ?? "Truck",
      lat: lat!,
      lng: lng!,
      headingDeg: st === "moving_load" || st === "moving" ? t.lastHeadingDeg : null,
      speedMph: speed,
      engine,
      state: st,
      road: speedLine(speed, way.roadName, t.lastHeadingDeg),
      driver: t.drivers[0]?.name ?? null,
      loadId: load?.id ?? null,
      loadNumber: load?.loadNumber ?? null,
      late: way.late,
      lateUnknown: way.unchecked,
      trailer: trailer ? { number: trailer.number, code: equipmentCode(trailer.type, numOrNull(trailer.lengthFt)), loaded: loadedTrailers.has(trailer.id) } : null,
      locatedAt: t.lastLocatedAt.toISOString(),
      idle: line ? { minutes: line.minutes, gallons: line.gallons, cashLost: line.cashLost, sentence: idleSentence(line), todayHours: numOrNull(t.idleHoursToday) } : null
    });
  }

  const radarTrailers: RadarTrailer[] = [];
  let unplacedDropped = 0;
  for (const tr of trailers) {
    if (tr.currentVehicleId) continue; // hooked: it rides with its tractor (see `trailer` above), and the list stays small at fleet scale
    const lat = numOrNull(tr.lastLat);
    const lng = numOrNull(tr.lastLng);
    if (!validCoord(lat, lng)) {
      unplacedDropped += 1;
      continue;
    }
    noteNewest(tr.lastLocatedAt);
    if (!inAnyRegion(lat!, lng!)) outsideRegions += 1;
    const d = dwell(tr.unhookedAt, now.getTime(), { freeHours: terms.dwellFreeHours, perDay: terms.dwellPerDayRate }, reloaded.has(tr.id), { ratePerDay: numOrNull(tr.dwellRateOverride), billableDays: numOrNull(tr.dwellDaysOverride), waived: tr.dwellWaived });
    radarTrailers.push({
      id: tr.id,
      number: tr.number,
      code: equipmentCode(tr.type, numOrNull(tr.lengthFt)),
      lengthFt: numOrNull(tr.lengthFt),
      lat: lat!,
      lng: lng!,
      hooked: false,
      hookedTo: truckName.get(tr.currentVehicleId ?? "") ?? null,
      loaded: loadedTrailers.has(tr.id),
      locatedAt: tr.lastLocatedAt?.toISOString() ?? null,
      dwell: d ? { hours: d.hours, alert: d.alert, amount: d.amount, waived: d.waived, typed: d.source.days === "typed" || d.source.rate === "typed" || d.waived, sentence: dwellSentence(d, terms.dwellFreeHours) } : null
    });
  }

  return {
    tractors: radarTractors,
    trailers: radarTrailers,
    counts: fleetCounts(
      classes,
      trailers
        .filter((t) => {
          if (terminal == null) return true;
          const tr = (t.terminal ?? "").toLowerCase();
          return typeof terminal === "string" ? tr === terminal.toLowerCase() : terminal.some((x) => x.toLowerCase() === tr);
        })
        .map((t) => ({ hooked: t.currentVehicleId != null }))
    ),
    asOf: newestMs != null ? new Date(newestMs).toISOString() : null,
    unplacedDropped,
    outsideRegions,
    connected: state.connected,
    workspaceId
  };
}
