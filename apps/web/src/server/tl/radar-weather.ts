/**
 * Severe weather for the radar: the National Weather Service's active alerts (free, keyless, public domain), cut down to the severe and extreme ones. Read at most once every five minutes per server
 * and never for longer than three seconds; any failure (slow, down, a body it cannot read) answers an empty list with `ok: false`, so the map simply has no weather layer.
 * Many warnings (winter storm, high wind) come with no drawn area, only the forecast zones they cover (`affectedZones`). Those are drawn from the zones' own shapes (Radar map row 12, Phase D):
 * land zones only (a state's own code; marine zones are counted, never drawn: no truck is at sea), at most ZONE_MAX new ones a pass, three seconds at most, each kept a day in this server's memory.
 * Kept apart from the whereabouts modules on purpose: they make no network call (tests/whereabouts-firewall.test.ts). Nothing here feeds a figure, a verdict or money.
 */
export const NWS_ALERTS_URL = "https://api.weather.gov/alerts/active?status=actual&message_type=alert";
/** The NWS asks every caller to name itself. A product name only: no person's address goes out. */
export const NWS_USER_AGENT = "TrueLane-Dispatch-Desk/1 (radar weather)";
export const WEATHER_TTL_MS = 5 * 60_000;
export const WEATHER_TIMEOUT_MS = 3_000;
const SEVERE = new Set(["Severe", "Extreme"]);

type Ring = number[][];
export type WeatherGeometry = { type: "Polygon"; coordinates: Ring[] } | { type: "MultiPolygon"; coordinates: Ring[][] };
type AlertProps = { id: string; event: string; severity: "Severe" | "Extreme"; headline: string | null; expires: string | null };
export type WeatherAlert = { type: "Feature"; geometry: WeatherGeometry; properties: AlertProps & { byZone?: true } };
/** `skippedNoShape`: severe alerts on land not drawn this time (no area and no zone shape yet); `marine`: severe alerts over water only, never drawn. */
export type RadarWeather = { mode: "weather"; ok: boolean; features: WeatherAlert[]; skippedNoShape: number; marine: number; asOf: string | null };

/** A zone address the NWS gives in `affectedZones`: forecast, county or fire zone, its two-letter code first. */
const ZONE_URL = /^https:\/\/api\.weather\.gov\/zones\/(?:forecast|county|fire)\/([A-Z]{2})[ZC]\d{3}$/;
/** The states, DC and the territories: a zone under any other code (PK, PZ, AN, GM, LM…) is water. */
const LAND = new Set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR VI GU AS MP".split(" "));
export const isLandZone = (url: string): boolean => LAND.has(ZONE_URL.exec(url)?.[1] ?? "");
export const ZONE_MAX = 40;
export const ZONE_TTL_MS = 24 * 3_600_000;
const ZONE_RETRY_MS = 10 * 60_000;
const ZONE_KEEP_MAX = 3_000;

import { tidyShape } from "@/lib/weather-area";

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : null);

export type ZoneOnly = { properties: AlertProps; zones: string[] };

/**
 * The alerts worth drawing, from the NWS body: severe or extreme, with a Polygon or MultiPolygon; only the five fields the tooltip shows are kept. An alert with no area is kept with its land zones
 * (`zoneOnly`, to be drawn from their shapes), or counted as marine when it covers water only; one with neither is counted in `skippedNoShape`.
 */
export function readAlerts(body: unknown): { features: WeatherAlert[]; skippedNoShape: number; zoneOnly: ZoneOnly[]; marine: number } {
  const raw = body && typeof body === "object" && Array.isArray((body as { features?: unknown }).features) ? ((body as { features: unknown[] }).features) : [];
  const features: WeatherAlert[] = [];
  const zoneOnly: ZoneOnly[] = [];
  let skippedNoShape = 0;
  let marine = 0;
  for (const f of raw) {
    if (!f || typeof f !== "object") continue;
    const p = ((f as { properties?: unknown }).properties ?? {}) as Record<string, unknown>;
    const severity = str(p.severity);
    if (!severity || !SEVERE.has(severity)) continue;
    const g = (f as { geometry?: unknown }).geometry as { type?: unknown; coordinates?: unknown } | null | undefined;
    const props = (): AlertProps => ({ id: str(p.id) ?? str((f as { id?: unknown }).id) ?? `alert-${features.length + zoneOnly.length}`, event: str(p.event) ?? "Weather alert", severity: severity as "Severe" | "Extreme", headline: str(p.headline), expires: str(p.expires) ?? str(p.ends) });
    if (!g) {
      const zones = Array.isArray(p.affectedZones) ? p.affectedZones.filter((z): z is string => typeof z === "string" && ZONE_URL.test(z)) : [];
      const land = [...new Set(zones.filter(isLandZone))];
      if (land.length > 0) zoneOnly.push({ properties: props(), zones: land });
      else if (zones.length > 0) marine += 1;
      else skippedNoShape += 1;
      continue;
    }
    if ((g.type !== "Polygon" && g.type !== "MultiPolygon") || !Array.isArray(g.coordinates)) continue;
    features.push({
      type: "Feature",
      geometry: { type: g.type, coordinates: g.coordinates } as WeatherGeometry,
      properties: props()
    });
  }
  return { features, skippedNoShape, zoneOnly, marine };
}

/** A zone's shape from its NWS answer, rounded to about 100 m and simplified to about 500 m (src/lib/weather-area.ts tidyShape). Null when it has none. */
export function readZoneShape(body: unknown): WeatherGeometry | null {
  const g = body && typeof body === "object" ? ((body as { geometry?: unknown }).geometry as { type?: unknown; coordinates?: unknown } | null | undefined) : null;
  if (!g || !Array.isArray(g.coordinates) || (g.type !== "Polygon" && g.type !== "MultiPolygon")) return null;
  return tidyShape(g.type, g.coordinates) as WeatherGeometry | null;
}

type KeptZone = { at: number; shape: WeatherGeometry | null };
const zones = new Map<string, KeptZone>();
const zoneFresh = (k: KeptZone | undefined, now: number) => k != null && now - k.at < (k.shape ? ZONE_TTL_MS : ZONE_RETRY_MS);

/** Asks for the zones not kept yet, a few at a time, inside what is left of the pass's time; a zone that fails is asked again after ten minutes, never sooner. */
async function fetchZones(urls: string[], doFetch: typeof fetch, now: number, signal: AbortSignal): Promise<void> {
  const want = [...new Set(urls)].filter((u) => !zoneFresh(zones.get(u), now)).slice(0, ZONE_MAX);
  await Promise.all(
    want.map(async (u) => {
      let shape: WeatherGeometry | null = null;
      try {
        const res = await doFetch(u, { signal, headers: { "User-Agent": NWS_USER_AGENT, Accept: "application/geo+json" }, cache: "no-store" });
        if (res.ok) shape = readZoneShape(await res.json());
      } catch {
        shape = null;
      }
      zones.set(u, { at: now, shape });
    })
  );
  if (zones.size > ZONE_KEEP_MAX) for (const k of [...zones.keys()].slice(0, zones.size - ZONE_KEEP_MAX)) zones.delete(k);
}

/** An alert drawn from its zones' shapes: one MultiPolygon of every zone kept. Null while none is. */
function fromZones(a: ZoneOnly, now: number): WeatherAlert | null {
  const parts: Ring[][] = [];
  for (const u of a.zones) {
    const k = zones.get(u);
    if (!k?.shape || !zoneFresh(k, now)) continue;
    if (k.shape.type === "Polygon") parts.push(k.shape.coordinates);
    else parts.push(...k.shape.coordinates);
  }
  return parts.length > 0 ? { type: "Feature", geometry: { type: "MultiPolygon", coordinates: parts }, properties: { ...a.properties, byZone: true } } : null;
}

let cache: { at: number; value: RadarWeather } | null = null;

/** For tests: forget the kept answer. */
export function forgetWeather(): void {
  cache = null;
  zones.clear();
}

export async function radarWeather(deps: { fetch?: typeof fetch; now?: () => number } = {}): Promise<RadarWeather> {
  const now = deps.now?.() ?? Date.now();
  if (cache && now - cache.at < WEATHER_TTL_MS) return cache.value;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), WEATHER_TIMEOUT_MS);
  try {
    const res = await (deps.fetch ?? fetch)(NWS_ALERTS_URL, { signal: ac.signal, headers: { "User-Agent": NWS_USER_AGENT, Accept: "application/geo+json" }, cache: "no-store" });
    if (!res.ok) return { mode: "weather", ok: false, features: [], skippedNoShape: 0, marine: 0, asOf: null };
    const read = readAlerts(await res.json());
    // The zones share the pass's three seconds: what is not had in time is drawn on a later pass.
    await fetchZones(read.zoneOnly.flatMap((a) => a.zones), deps.fetch ?? fetch, now, ac.signal);
    const drawn = read.zoneOnly.map((a) => fromZones(a, now));
    const features = [...read.features, ...drawn.filter((f): f is WeatherAlert => f != null)];
    const skippedNoShape = read.skippedNoShape + drawn.filter((f) => f == null).length;
    const value: RadarWeather = { mode: "weather", ok: true, features, skippedNoShape, marine: read.marine, asOf: new Date(now).toISOString() };
    cache = { at: now, value };
    return value;
  } catch {
    // Slow, offline or unreadable: no weather layer this time; the next request tries again (a failure is not kept).
    return { mode: "weather", ok: false, features: [], skippedNoShape: 0, marine: 0, asOf: null };
  } finally {
    clearTimeout(timer);
  }
}
