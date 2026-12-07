import { prisma } from "@/lib/db";
import { num } from "@/server/tl/convert";
import type { FuelKind } from "@/lib/eia";
import { EIA_PADD_LABELS, type EiaPadd } from "@/truelane/lib/eiaRegion";
import { rememberDiesel } from "./diesel-history";
import { latestFuelPrice, rememberedFuelPrice, type LivePrice } from "./eia";

/**
 * Today's regional fuel price for the desk's /fuel/eia, spending the day's EIA allowance only on a real call to EIA (Fuel review 3.3). In order:
 *   1. no key set: "no_key", and nothing is spent;
 *   2. a price this server read in the last six hours;
 *   3. for diesel, the price kept in the weekly history (`DieselPrice`, every server's) if it was read in the last six hours, so a server that just started does not ask again;
 *   4. only now the allowance (`spend`, which counts one): when it is used up, this week's kept diesel price still answers, labelled with its week (Chris, 2026-12-07: EIA publishes weekly,
 *      so it is still the right number); with none kept, "allowance";
 *   5. EIA itself; a price read now (not remembered) is kept in the weekly history.
 * The kept history is diesel only, so a gasoline ask goes from 2 straight to 4.
 */
export const FRESH_MS = 6 * 60 * 60 * 1000;
/** EIA's week is dated its Monday and comes out the Tuesday after (Wednesday after a Monday holiday), so the newest week is at most nine days old until the next one is out. */
export const CURRENT_WEEK_DAYS = 9;
const DAY = 86_400_000;

export type PriceAnswer = { ok: true; price: LivePrice; from: "memory" | "kept" | "eia" } | { ok: false; reason: "no_key" | "allowance" | "unavailable" };

export async function fuelPriceAnswer(
  fuel: FuelKind,
  padd: EiaPadd,
  opts: { spend: () => boolean; now?: Date; fetchImpl?: typeof fetch; apiKey?: string }
): Promise<PriceAnswer> {
  const now = opts.now ?? new Date();
  const key = (opts.apiKey ?? process.env.EIA_API_KEY ?? "").trim();
  if (!key) return { ok: false, reason: "no_key" };
  const remembered = rememberedFuelPrice(fuel, padd);
  if (remembered) return { ok: true, price: remembered, from: "memory" };
  const kept = fuel === "diesel" ? await prisma.dieselPrice.findFirst({ where: { region: padd }, orderBy: { weekOf: "desc" } }) : null;
  const keptPrice = (): LivePrice | null => (kept ? { pricePerGallon: num(kept.price), period: kept.weekOf, padd, regionLabel: EIA_PADD_LABELS[padd], fuel, nationalFallback: false } : null);
  if (kept && now.getTime() - kept.fetchedAt.getTime() < FRESH_MS) return { ok: true, price: keptPrice()!, from: "kept" };
  if (!opts.spend()) {
    const thisWeek = kept != null && now.getTime() - Date.parse(`${kept.weekOf}T00:00:00Z`) <= CURRENT_WEEK_DAYS * DAY;
    return thisWeek ? { ok: true, price: keptPrice()!, from: "kept" } : { ok: false, reason: "allowance" };
  }
  const live = await latestFuelPrice(fuel, padd, opts.fetchImpl ?? fetch, key);
  if (!live) return { ok: false, reason: "unavailable" };
  const { fresh, ...price } = live;
  if (fresh) await rememberDiesel(price);
  return { ok: true, price, from: "eia" };
}
