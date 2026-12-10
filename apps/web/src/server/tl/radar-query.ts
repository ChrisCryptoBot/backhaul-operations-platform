import { nearestPlace } from "@/lib/gazetteer/place-index";
import { pageCount } from "@/lib/paging";
import { dwellRowText, idleShort } from "@/lib/radar";
import { inAnyRegion, mapLng } from "@/lib/radar-regions";
import { fixAge } from "@/lib/whereabouts";
import { STATE_WORD, type ExceptionCounts, type ExceptionKey, type ListGroup, type ListRow, type RadarPoint, type RadarQueryParams, type SearchInfo, type StateKey } from "@/lib/radar-points";
import { siteKey, within } from "@/lib/radius";
import type { FleetCounts } from "@/lib/telematics";
import { lookupPlace } from "@/server/geo/place-lookup";
import { readMapboxHealth } from "@/server/geo/provider-health";
import type { RadarData, RadarTractor, RadarTrailer } from "./radar";
import { workspaceTimezone } from "./zone";

/**
 * The radar asked a question: which units, filtered by kind, state, words, a radius around a typed place, the part of the map in view, or a handful of ids. Answers three ways from the same data:
 * lean points for the map (a fleet of thousands is sent as small points, not cards), a page of rows for the list (optionally grouped by place), and one unit's full card for the inspector. The
 * data is `getRadarData`, already scoped to the workspace and the chosen terminal; this only narrows and shapes it. A search is resolved offline first (src/lib/gazetteer), then by the metered
 * geocoder (server/geo/place-lookup.ts).
 */
export const LIST_PAGE = 50;
export const GROUP_PAGE = 25;

type Unit = {
  kind: "tractor" | "trailer";
  /** What a cluster counts it as: a hooked trailer drawn at its tractor opens the tractor and counts as a trailer. */
  counts: "t" | "r";
  id: string;
  name: string;
  code: string | null;
  lengthFt: number | null;
  state: StateKey;
  lat: number;
  lng: number;
  heading: number;
  icon: string;
  sev: 0 | 1 | 2;
  who: string | null;
  loadId: string | null;
  loadNumber: string | null;
  rawIdle: RadarTractor["idle"] | null;
  rawDwell: RadarTrailer["dwell"] | null;
  glyphOnly: boolean;
  /** A loaded tractor running late, or a trailer past its free time (a dwell alert). */
  alert: boolean;
  /** Loaded tractor with a fresh fix and open window that could not be checked yet (no road route in RAM). */
  lateUnknown: boolean;
  /** Hours a dropped trailer has stood, when known. */
  dropHours: number | null;
  locatedAt: string | null;
};

const DROPPED_LONG_HOURS = 48;
/** Whether a unit is in a quick exception filter. A hooked trailer drawn at its tractor is never counted on its own. */
function inException(u: Unit, x: ExceptionKey): boolean {
  if (u.glyphOnly) return false;
  if (x === "late") return u.alert;
  if (x === "idling") return u.state === "idling";
  if (x === "no_load") return u.kind === "tractor" && u.state !== "old" && u.loadId == null;
  return u.kind === "trailer" && (u.state === "dropped" || u.state === "dwell") && u.dropHours != null && u.dropHours >= DROPPED_LONG_HOURS;
}
function exceptionCounts(units: Unit[]): ExceptionCounts {
  let all = 0;
  let late = 0;
  let idling = 0;
  let no_load = 0;
  let dropped_48 = 0;
  let unchecked = 0;
  for (const u of units) {
    if (u.glyphOnly) continue;
    all += 1;
    if (u.alert) late += 1;
    if (u.state === "idling") idling += 1;
    if (u.kind === "tractor" && u.state !== "old" && u.loadId == null) no_load += 1;
    if (u.kind === "trailer" && (u.state === "dropped" || u.state === "dwell") && u.dropHours != null && u.dropHours >= DROPPED_LONG_HOURS) dropped_48 += 1;
    if (u.lateUnknown) unchecked += 1;
  }
  return { all, late, idling, no_load, dropped_48, unchecked };
}

const tractorIcon = (u: RadarTractor) => (u.state === "moving_load" ? "t-load" : u.state === "moving" ? "t-moving" : u.state === "idling" ? "t-idle" : u.state === "parked" ? "t-parked" : u.state === "old" ? "t-old" : "t-none");
const trailerIcon = (u: RadarTrailer) => `tr-${u.dwell?.alert ? "a" : u.hooked ? "h" : "d"}-${u.loaded ? "l" : "e"}`;

/** Every unit as one list: tractors, dropped trailers, and (for the map, when asked) the trailers riding behind tractors as glyphs at their tractor. */
function unitsOf(data: RadarData, withHooked: boolean): Unit[] {
  const out: Unit[] = [];
  for (const u of data.tractors) {
    const state: StateKey = u.state ?? "no_signal";
    out.push({
      kind: "tractor",
      counts: "t",
      id: u.id,
      name: u.name,
      code: null,
      lengthFt: null,
      state,
      lat: u.lat,
      lng: u.lng,
      heading: state === "moving_load" || state === "moving" ? (u.headingDeg ?? 0) : 0,
      icon: tractorIcon(u),
      sev: u.late ? 2 : state === "idling" ? 1 : 0,
      who: u.driver,
      loadId: u.loadId,
      loadNumber: u.loadNumber,
      rawIdle: u.idle,
      rawDwell: null,
      glyphOnly: false,
      alert: u.late,
      lateUnknown: u.lateUnknown,
      dropHours: null,
      locatedAt: u.locatedAt
    });
    if (withHooked && u.trailer) {
      out.push({ kind: "tractor", counts: "r", id: u.id, name: u.trailer.number, code: u.trailer.code, lengthFt: null, state: "hooked", lat: u.lat, lng: u.lng, heading: 0, icon: `tr-h-${u.trailer.loaded ? "l" : "e"}`, sev: 0, who: u.driver, loadId: u.loadId, loadNumber: u.loadNumber, rawIdle: null, rawDwell: null, glyphOnly: true, alert: false, lateUnknown: false, dropHours: null, locatedAt: u.locatedAt });
    }
  }
  for (const u of data.trailers) {
    out.push({
      kind: "trailer",
      counts: "r",
      id: u.id,
      name: u.number,
      code: u.code || null,
      lengthFt: u.lengthFt,
      state: u.dwell?.alert ? "dwell" : u.hooked ? "hooked" : "dropped",
      lat: u.lat,
      lng: u.lng,
      heading: 0,
      icon: trailerIcon(u),
      sev: u.dwell?.alert ? 2 : 0,
      who: u.hookedTo,
      loadId: null,
      loadNumber: null,
      rawIdle: null,
      rawDwell: u.dwell,
      glyphOnly: false,
      alert: u.dwell?.alert ?? false,
      lateUnknown: false,
      dropHours: u.hooked ? null : (u.dwell?.hours ?? null),
      locatedAt: u.locatedAt
    });
  }
  return out;
}

async function resolveSearch(p: RadarQueryParams): Promise<{ info: SearchInfo | null; centre: { lat: number; lng: number } | null; radius: number }> {
  if (!p.near) return { info: null, centre: null, radius: p.r };
  const found = await lookupPlace(p.near);
  if (!found) return { info: { ok: false, text: p.near, error: `Could not find "${p.near}". Try a ZIP code, or a city and state such as Dallas, TX.` }, centre: null, radius: p.r };
  if ("error" in found) return { info: { ok: false, text: p.near, error: found.error }, centre: null, radius: p.r };
  const radius = !p.rGiven && found.defaultRadius ? found.defaultRadius : p.r;
  return { info: { ok: true, text: p.near, label: found.label, lat: found.lat, lng: found.lng, radius, trucks: 0, trailers: 0, source: found.source }, centre: { lat: found.lat, lng: found.lng }, radius };
}

const wordsOf = (u: Unit) => `${u.name} ${u.code ?? ""} ${u.who ?? ""} ${u.loadNumber ?? ""}`.toLowerCase();

/** Kind, state and words. The exception filter is applied separately (`byException`), so its chips can count what each would show for the same search. */
function narrow(units: Unit[], p: RadarQueryParams) {
  const q = p.q.toLowerCase();
  return units.filter((u) => {
    if (p.kind !== "all" && p.kind !== u.kind) return false;
    if (p.state && p.state !== u.state) return false;
    if (q && !wordsOf(u).includes(q)) return false;
    return true;
  });
}
const byException = (units: Unit[], x: ExceptionKey | "") => (x ? units.filter((u) => inException(u, x)) : units);

const stateOrder: StateKey[] = ["dwell", "idling", "moving_load", "moving", "dropped", "hooked", "parked", "old", "no_signal"];

export type RadarPoints = { mode: "points"; points: RadarPoint[]; total: number; counts: FleetCounts; exceptions: ExceptionCounts; asOf: string | null; unplacedDropped: number; outsideRegions: number; mapboxWarning: string | null; connected: boolean; search: SearchInfo | null };
export type RadarList = { mode: "list"; rows: ListRow[]; groups: ListGroup[] | null; total: number; page: number; pages: number; pageSize: number; search: SearchInfo | null };
export type RadarUnitCard = { mode: "unit"; tractor: RadarTractor | null; trailer: RadarTrailer | null };

/** Points for the map. A search keeps only what is inside the radius, and says how many of each. */
export async function radarPoints(data: RadarData, p: RadarQueryParams): Promise<RadarPoints> {
  const { info, centre, radius } = await resolveSearch(p);
  let units = narrow(unitsOf(data, p.hooked), p);
  if (centre) units = within(units, centre, radius).map((w) => w.item);
  const exceptions = exceptionCounts(units);
  units = byException(units, p.x);
  if (centre && info?.ok) {
    info.trucks = units.filter((u) => u.kind === "tractor" && !u.glyphOnly).length;
    info.trailers = units.filter((u) => u.kind === "trailer").length;
  }
  const points: RadarPoint[] = units.map((u) => ({ id: u.id, k: u.kind === "tractor" ? "t" : "r", lat: u.lat, lng: u.lng, icon: u.icon, h: u.heading, sev: u.sev, t: u.counts === "t" ? 1 : 0, r: u.counts === "r" ? 1 : 0, name: u.name }));
  return { mode: "points", points, total: points.length, counts: data.counts, exceptions, asOf: data.asOf, unplacedDropped: data.unplacedDropped, outsideRegions: data.outsideRegions, mapboxWarning: readMapboxHealth(data.workspaceId, await workspaceTimezone(data.workspaceId)), connected: data.connected, search: info };
}

/** A page of the list, nearest first when there is a search. `group` gathers units that sit at the same place. */
export async function radarList(data: RadarData, p: RadarQueryParams): Promise<RadarList> {
  const { info, centre, radius } = await resolveSearch(p);
  const idSet = p.ids.length > 0 ? new Set(p.ids) : null;
  let units = byException(narrow(unitsOf(data, false), p), p.x).filter((u) => (idSet ? idSet.has(u.id) : true));
  if (p.bbox) {
    const [w, s, e, n] = p.bbox;
    units = units.filter((u) => {
      const x = mapLng(u.lat, u.lng);
      return x >= w && x <= e && u.lat >= s && u.lat <= n;
    });
  }
  const miles = new Map<string, number>();
  if (centre) {
    const hits = within(units, centre, radius);
    for (const h of hits) miles.set(`${h.item.kind}:${h.item.id}`, h.miles);
    units = hits.map((h) => h.item);
    if (info?.ok) {
      info.trucks = units.filter((u) => u.kind === "tractor").length;
      info.trailers = units.filter((u) => u.kind === "trailer").length;
    }
  }
  const byName = (a: Unit, b: Unit) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  if (p.sort === "name") units = [...units].sort(byName);
  else if (p.sort === "state") units = [...units].sort((a, b) => stateOrder.indexOf(a.state) - stateOrder.indexOf(b.state) || byName(a, b));
  else if (centre) units = [...units].sort((a, b) => (miles.get(`${a.kind}:${a.id}`) ?? 0) - (miles.get(`${b.kind}:${b.id}`) ?? 0) || byName(a, b));
  else units = [...units].sort(byName);

  const now = Date.now();
  const oldFixOf = (u: Unit): number | null => {
    const age = (u.kind === "tractor" || u.state === "hooked") ? fixAge(u.locatedAt, now) : null;
    return age?.old ? age.minutes : null;
  };
  const rowOf = (u: Unit): ListRow => ({
    id: u.id,
    kind: u.kind,
    name: u.name,
    code: u.code,
    lengthFt: u.lengthFt,
    state: u.state,
    oldFix: oldFixOf(u),
    near: inAnyRegion(u.lat, u.lng) ? (nearestPlace(u.lat, u.lng)?.label ?? null) : null,
    miles: miles.get(`${u.kind}:${u.id}`) ?? null,
    who: u.who,
    loadId: u.loadId,
    loadNumber: u.loadNumber,
    leak: u.rawIdle ? idleShort(u.rawIdle) : u.rawDwell ? dwellRowText(u.rawDwell) : null,
    leakFull: u.rawIdle?.sentence ?? u.rawDwell?.sentence ?? null,
    site: siteKey(u),
    lat: u.lat,
    lng: u.lng,
    href: u.kind === "tractor" ? `/fleet/${u.id}` : `/trailers/${u.id}`
  });

  if (p.group) {
    const groups = new Map<string, Unit[]>();
    for (const u of units) {
      const k = siteKey(u);
      groups.set(k, [...(groups.get(k) ?? []), u]);
    }
    const ordered = [...groups.values()].sort((a, b) => b.length - a.length || byName(a[0]!, b[0]!));
    const pages = pageCount(ordered.length, GROUP_PAGE);
    const page = Math.min(p.page, pages);
    const slice = ordered.slice((page - 1) * GROUP_PAGE, page * GROUP_PAGE);
    const out: ListGroup[] = slice.map((g) => {
      const rows = g.slice(0, 50).map(rowOf);
      return { site: siteKey(g[0]!), near: rows[0]?.near ?? null, lat: g[0]!.lat, lng: g[0]!.lng, trucks: g.filter((u) => u.kind === "tractor").length, trailers: g.filter((u) => u.kind === "trailer").length, rows };
    });
    return { mode: "list", rows: [], groups: out, total: ordered.length, page, pages, pageSize: GROUP_PAGE, search: info };
  }
  const pages = pageCount(units.length, LIST_PAGE);
  const page = Math.min(p.page, pages);
  return { mode: "list", rows: units.slice((page - 1) * LIST_PAGE, page * LIST_PAGE).map(rowOf), groups: null, total: units.length, page, pages, pageSize: LIST_PAGE, search: info };
}

/** The full card of one unit, for the inspector. */
export function radarUnit(data: RadarData, kind: string, id: string): RadarUnitCard {
  return { mode: "unit", tractor: kind === "trailer" ? null : (data.tractors.find((u) => u.id === id) ?? null), trailer: kind === "trailer" ? (data.trailers.find((u) => u.id === id) ?? null) : null };
}

export { STATE_WORD };
