import { NextResponse } from "next/server";
import { fuelKindOf } from "@/lib/eia";
import { fuelPriceAnswer } from "@/server/fuel/fuel-price-answer";
import { resolveLaneEiaPadd } from "@/truelane/lib/eiaRegion";
import { guardRoute } from "@/server/tl/access";
import { overBudget } from "@/server/tl/budget";

export const dynamic = "force-dynamic";

/**
 * Today's regional fuel price: GET /fuel/eia?fuel=diesel&origin=Dallas, TX&destination=Atlanta, GA. The region is where the lane starts (else
 * where it ends, else the nation). A route handler outside /api, like the geo ones, so it never waits behind a server action; the key stays on
 * the server. A screen fills a fuel box from this only when someone clicks. The weekly diesel price is kept (once, for every fleet) so the fuel surcharge summary can compare weeks.
 *
 * The day's allowance is spent only on a real call to EIA (Fuel review 3.3): a price remembered or kept from the last six hours answers first (server/fuel/fuel-price-answer.ts has the order).
 * Over the allowance the answer is 429 with `reason: "allowance"`, which the screen says in words.
 */
export async function GET(request: Request) {
  const denied = await guardRoute("quote", "figures");
  if (denied) return denied;
  const p = new URL(request.url).searchParams;
  const fuel = fuelKindOf(p.get("fuel"));
  const lane = resolveLaneEiaPadd((p.get("origin") ?? "").slice(0, 200), (p.get("destination") ?? "").slice(0, 200));
  const out = await fuelPriceAnswer(fuel, lane.padd, { spend: () => overBudget("eia") == null });
  if (!out.ok) return NextResponse.json({ ok: false, reason: out.reason }, { status: out.reason === "allowance" ? 429 : 200 });
  return NextResponse.json({ ok: true, ...out.price }, { headers: { "Cache-Control": "private, max-age=300" } });
}
