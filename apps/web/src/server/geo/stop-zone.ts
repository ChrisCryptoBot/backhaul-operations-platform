import { stateOfAddress, zoneAt, zoneForState } from "@/truelane/lib/rateCon/stopTime";
import { findPlace, zipPoint } from "@/lib/gazetteer/place-index";
import { cityState } from "@/lib/city-state";

/**
 * The clock at a place named by its address, from public data alone (no network, nothing from Mapbox): its state when the whole state is one zone, else its ZIP code or its city
 * in the bundled Census gazetteer (src/lib/gazetteer), placed on the zone map. El Paso, TX is Mountain; Dallas, TX is Central. Null when neither says.
 */
export function zoneOfAddress(address: string | null | undefined): string | null {
  const text = (address ?? "").replace(/\s+/g, " ").trim();
  if (text === "") return null;
  const byState = zoneForState(stateOfAddress(text));
  if (byState) return byState;
  const zip = /\b[A-Za-z]{2}\.?\s+(\d{5})(?:-\d{4})?\b/.exec(text)?.[1];
  const z = zip ? zipPoint(zip) : null;
  if (z) {
    const at = zoneAt(z.lat, z.lng);
    if (at) return at;
  }
  const cs = cityState(text);
  const hit = cs ? findPlace(cs) : null;
  return hit && hit.kind === "city" ? zoneAt(hit.lat, hit.lng) : null;
}

/**
 * The clock at a stop (src/lib/tz.ts: stop local time). Best source first: its stored coordinates (from the permanent geocoder, after booking), then its address (the state, or the
 * gazetteer for a state that spans two zones), then the carrier's own clock, which is what a time with no better answer is read on. Server only: the boundary data and the gazetteer
 * are too big for the browser, so a screen is handed the zone as a string. Pure, no network.
 */
export function stopZoneOf(stop: { lat?: unknown; lng?: unknown; addressString?: string | null }, carrierZone: string): string {
  const lat = stop.lat == null ? NaN : Number.parseFloat(String(stop.lat));
  const lng = stop.lng == null ? NaN : Number.parseFloat(String(stop.lng));
  return zoneAt(lat, lng) ?? zoneOfAddress(stop.addressString) ?? carrierZone;
}
