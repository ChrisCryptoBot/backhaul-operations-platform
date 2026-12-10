import { BACKGROUND_DIRECTIONS, refusalText } from "@/lib/spend";
import { parseRoute, parseSuggestions, type Drive, type Place } from "@/lib/geo";
import type { UsageService } from "@/lib/spend";
import { claimUsage, releaseUsage } from "@/server/tl/usage";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { EVERY_WORKSPACE, noteMapboxBackgroundRefusal, noteMapboxDirectionsOk, noteMapboxFailure } from "./provider-health";

/**
 * The desk's one door to Mapbox. Server only: the token is read from the environment here and never reaches the browser. Every call fails soft
 * (an empty list, or null), so a missing key, a timeout or an outage leaves the form working on typed values.
 *
 * Mapbox's terms matter here. Suggestions and measuring use the temporary geocoding endpoint and nothing they return is stored or cached: not in the
 * database, not in server memory, not in the browser. A coordinate that is kept (a booked stop's lat/lng, a truck's base) comes from the permanent
 * endpoint, once, after the save (see persist.ts).
 */
const BASE = "https://api.mapbox.com";
const TIMEOUT_MS = 8000;
const TYPES = "place,address,postcode,locality";

const token = (): string => process.env.MAPBOX_ACCESS_TOKEN ?? "";

/** True when a key is set, so the form can say live lookup is on or off. */
export const mapboxConfigured = (): boolean => token() !== "";

/**
 * Every real call to Mapbox is claimed in the desk's ledger first (server/tl/usage.ts), so the desk's own day and everyone's month are bounded: Mapbox cannot cap spending at its end, so this
 * is the only cap there is. Over the allowance (or switched off) it fails soft like a missing key: no suggestions, no coordinates, no route; the form still works on typed values. Why a
 * lookup was not made comes back with that answer (never through a shared variable, which two requests at once would mix up), so a caller can say that instead of "not found".
 */
type Got = { data: unknown | null; refusal: string | null };

async function getJson(url: string, service: UsageService, background = false): Promise<Got> {
  const directions = service === "mapbox_directions";
  const claim = await claimUsage(service, background ? { limits: BACKGROUND_DIRECTIONS } : {});
  if (!claim.ok) {
    // One desk's allowance used up is that desk's to hear about; the whole server's is everyone's. A ledger error is neither.
    if (background && directions && claim.reason !== "switched_off" && claim.reason !== "error") noteMapboxBackgroundRefusal(claim.reason.startsWith("workspace_") ? currentWorkspaceId() : EVERY_WORKSPACE);
    // A background fetch that is refused is nobody's lookup: it never becomes the reason a person is shown.
    return { data: null, refusal: background ? null : claim.reason === "switched_off" ? "Live lookups are switched off on this desk. Type the miles." : refusalText(claim.reason) };
  }
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
    if (!res.ok) {
      await releaseUsage(claim);
      noteMapboxFailure(service, res.status);
      return { data: null, refusal: null };
    }
    if (directions) noteMapboxDirectionsOk();
    return { data: await res.json(), refusal: null };
  } catch {
    await releaseUsage(claim);
    noteMapboxFailure(service, 0);
    return { data: null, refusal: null };
  }
}

function geocodeUrl(endpoint: "mapbox.places" | "mapbox.places-permanent", text: string, limit: number, autocomplete: boolean): string {
  const q = new URLSearchParams({ access_token: token(), limit: String(limit), country: "us,ca", types: TYPES, autocomplete: String(autocomplete) });
  return `${BASE}/geocoding/v5/${endpoint}/${encodeURIComponent(text)}.json?${q.toString()}`;
}

/** Up to five places for what is being typed ("dal" gives Dallas, TX first). Temporary results: shown as labels, never kept. */
export async function suggestPlaces(query: string): Promise<Place[]> {
  const text = query.trim();
  if (text.length < 2 || !mapboxConfigured()) return [];
  return parseSuggestions((await getJson(geocodeUrl("mapbox.places", text, 5, true), "mapbox_geocode")).data);
}

/**
 * The best match for a finished address or city, and why there is none when the lookup was not made. Temporary results: used for the answer in hand and dropped. Nothing is
 * remembered between requests (Mapbox: "Temporary results are not allowed to be cached"); a caller that looks the same place up twice in one request keeps its own answer.
 */
export async function lookUp(address: string): Promise<{ place: Place | null; refusal: string | null }> {
  const text = address.trim();
  if (text.length < 2 || !mapboxConfigured()) return { place: null, refusal: null };
  const got = await getJson(geocodeUrl("mapbox.places", text, 1, false), "mapbox_geocode");
  return { place: parseSuggestions(got.data, 1)[0] ?? null, refusal: got.refusal };
}

/** As `lookUp`, the place alone. */
export async function geocode(address: string): Promise<Place | null> {
  return (await lookUp(address)).place;
}

/** As `geocode`, from the permanent endpoint, for a coordinate that will be stored. */
export async function geocodePermanent(address: string): Promise<Place | null> {
  const text = address.trim();
  if (text.length < 2 || !mapboxConfigured()) return null;
  return parseSuggestions((await getJson(geocodeUrl("mapbox.places-permanent", text, 1, false), "mapbox_permanent")).data, 1)[0] ?? null;
}

/**
 * The driving route through two to twenty-five points, in order. With `geometry`, also the whole road line as GeoJSON (`overview=full`: "simplified" is a
 * handful of points, 19 for Chicago to Indianapolis, which draws straight across the streets) and the steps that name its roads: standard `mapbox/driving` directions,
 * car routing, not truck routing (no bridge heights or weight limits). Nothing it returns is written to the database; the road line is kept in server memory only (server/tl/road-route-cache.ts).
 */
export async function drive(points: readonly Place[], opts: { geometry?: boolean; /** Nobody is waiting for it: held to the background allowance. */ background?: boolean } = {}): Promise<Drive | null> {
  if (points.length < 2 || points.length > 25 || !mapboxConfigured()) return null;
  const coords = points.map((p) => `${p.lng},${p.lat}`).join(";");
  const q = new URLSearchParams(opts.geometry ? { access_token: token(), overview: "full", geometries: "geojson", steps: "true" } : { access_token: token(), overview: "false" });
  return parseRoute((await getJson(`${BASE}/directions/v5/mapbox/driving/${coords}?${q.toString()}`, "mapbox_directions", opts.background)).data);
}
