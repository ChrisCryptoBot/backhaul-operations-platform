import { NextResponse } from "next/server";
import { suggestPlaces } from "@/server/geo/mapbox";
import { guardRoute } from "@/server/tl/access";
import { overBudget } from "@/server/tl/budget";

export const dynamic = "force-dynamic";

/**
 * Places for what is being typed in an address box: GET /geo/suggest?q=dal. A route handler rather than a server action so that typing never
 * waits behind the Quote page's pricing action. Server-side token. Mapbox's temporary results may not be cached, so the answer is labels only (the
 * box writes the label; where the place is gets worked out again from the address) and the browser is told not to keep it.
 */
export async function GET(request: Request) {
  const denied = await guardRoute("dispatch", "billing_details");
  if (denied) return denied;
  const over = overBudget("geo_suggest");
  if (over) return over;
  const q = new URL(request.url).searchParams.get("q") ?? "";
  const places = (await suggestPlaces(q.slice(0, 120))).map((p) => ({ label: p.label }));
  return NextResponse.json({ places }, { headers: { "Cache-Control": "no-store" } });
}
