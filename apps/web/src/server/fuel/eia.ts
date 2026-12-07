import { EIA_URL, eiaQuery, parseEiaPrice, type FuelKind, type FuelPrice } from "@/lib/eia";
import type { EiaPadd } from "@/truelane/lib/eiaRegion";

/**
 * The latest weekly EIA fuel price for a region, server side (the key never reaches the browser). EIA publishes once a week, so an answer is
 * remembered for six hours. If a region has no price the national one is returned and flagged, as the phone does. Every failure (no key, a
 * timeout, a bad answer) reads as null and is never remembered. The screens fill a fuel box from this only when someone asks.
 */
const TIMEOUT_MS = 8000;
const MEMORY_MS = 6 * 60 * 60 * 1000;
const memory = new Map<string, { at: number; price: FuelPrice }>();

export const clearEiaMemory = () => memory.clear();

export type LivePrice = FuelPrice & { nationalFallback: boolean };

/** A region's price this server read from EIA in the last six hours, or null (Fuel review 3.3: answered before any allowance is spent). */
export function rememberedFuelPrice(fuel: FuelKind, padd: EiaPadd): LivePrice | null {
  const hit = memory.get(`${fuel}:${padd}`);
  return hit && Date.now() - hit.at < MEMORY_MS ? { ...hit.price, nationalFallback: false } : null;
}

/** `fresh`: the price was asked of EIA now, not remembered (only then is it worth keeping in the weekly history). */
async function fetchPrice(fuel: FuelKind, padd: EiaPadd, fetchImpl: typeof fetch, apiKey: string): Promise<{ price: FuelPrice; fresh: boolean } | null> {
  const slot = `${fuel}:${padd}`;
  const hit = memory.get(slot);
  if (hit && Date.now() - hit.at < MEMORY_MS) return { price: hit.price, fresh: false };
  try {
    const res = await fetchImpl(`${EIA_URL}?${eiaQuery(apiKey, fuel, padd).toString()}`, { signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
    if (!res.ok) return null;
    const price = parseEiaPrice(await res.json(), fuel, padd);
    if (price) memory.set(slot, { at: Date.now(), price });
    return price ? { price, fresh: true } : null;
  } catch {
    return null;
  }
}

export const eiaConfigured = (): boolean => (process.env.EIA_API_KEY ?? "").trim() !== "";

export async function latestFuelPrice(fuel: FuelKind, padd: EiaPadd, fetchImpl: typeof fetch = fetch, apiKey: string = process.env.EIA_API_KEY ?? ""): Promise<(LivePrice & { fresh: boolean }) | null> {
  const key = apiKey.trim();
  if (!key) return null;
  const regional = await fetchPrice(fuel, padd, fetchImpl, key);
  if (regional) return { ...regional.price, nationalFallback: false, fresh: regional.fresh };
  if (padd === "NUS") return null;
  const national = await fetchPrice(fuel, "NUS", fetchImpl, key);
  return national ? { ...national.price, nationalFallback: true, fresh: national.fresh } : null;
}
