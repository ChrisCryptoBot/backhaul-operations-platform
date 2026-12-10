import { hhmm } from "@/lib/shifts";

/**
 * In-memory health of external map lookups (Mapbox Directions / Geocoding) in this server process. When the provider is down or refusing, or a desk's background warming has used its daily
 * allowance, Telemetry tells the dispatcher honestly rather than pretending nothing is late or no address exists.
 *
 * Two kinds of trouble, kept apart on purpose:
 *  - an outage (no answer, 401/403 key trouble, 429 rate limit, 5xx) is everyone's, so it is one value for the process;
 *  - a background allowance used up is one desk's (each desk has its own day in the ledger, lib/spend.ts), so it is kept per workspace and never shown on another desk's radar.
 * A 4xx that is about one request (422 bad coordinates, 404 no such profile) is logged only: it says nothing about the provider and must not tell every screen roads are down.
 */
const FAILURE_TTL_MS = 10 * 60_000;

type State = {
  routeError: { at: number; status: number } | null;
  /** Workspace id → the UTC day (the ledger's own day, lib/spend.ts windowStarts) its background allowance was refused. */
  bgRefusalDay: Map<string, string>;
};

const g = globalThis as { __tlMapboxHealth?: State };
const state: State = (g.__tlMapboxHealth ??= { routeError: null, bgRefusalDay: new Map() });

/** An answer that says the provider itself is in trouble: no answer at all, the key refused, rate limited, or a server error. */
export const isOutage = (status: number): boolean => status === 0 || status === 401 || status === 403 || status === 429 || status >= 500;

/** The key for the whole server's background allowance (global_day / global_month): used up for one desk means used up for all. */
export const EVERY_WORKSPACE = "*";

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function noteMapboxFailure(service: string, status: number, now = Date.now()): void {
  console.error("[mapbox] call failed", service, status > 0 ? `HTTP ${status}` : "network error");
  if (service === "mapbox_directions" && isOutage(status)) state.routeError = { at: now, status };
}

export function noteMapboxDirectionsOk(): void {
  state.routeError = null;
}

export function noteMapboxBackgroundRefusal(workspaceId: string, now = Date.now()): void {
  state.bgRefusalDay.set(workspaceId, utcDay(now));
}

/** What Telemetry says for this desk, in its own zone: an outage first (it explains everything), else this desk's background allowance used up today; null when all is well. */
export function readMapboxHealth(workspaceId: string, tz: string, now = Date.now()): string | null {
  const err = state.routeError;
  if (err && now - err.at < FAILURE_TTL_MS) {
    const status = err.status > 0 ? `Mapbox ${err.status}` : "Mapbox offline";
    return `Road routes unavailable since ${hhmm(err.at, tz)} (${status})`;
  }
  const today = utcDay(now);
  if (state.bgRefusalDay.get(workspaceId) === today || state.bgRefusalDay.get(EVERY_WORKSPACE) === today) {
    return "Background road allowance used up today; click a unit to fetch its road";
  }
  return null;
}

/** For tests: reset recorded failure and quota state. */
export function forgetMapboxHealth(): void {
  state.routeError = null;
  state.bgRefusalDay.clear();
}
