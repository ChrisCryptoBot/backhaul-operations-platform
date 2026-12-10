import { NextResponse } from "next/server";
import { readRadarParams } from "@/lib/radar-points";
import { can } from "@/lib/roles";
import { screenFor } from "@/lib/nav";
import { checkAccess, guardRoute } from "@/server/tl/access";
import { getRadarData } from "@/server/tl/radar";
import { radarList, radarPoints, radarUnit } from "@/server/tl/radar-query";
import { radarOpenLoads } from "@/server/tl/radar-open-loads";
import { unitRoute } from "@/server/tl/radar-route";
import { radarWeather } from "@/server/tl/radar-weather";
import { currentTerminal } from "@/server/tl/terminal";
import { currentAllowed } from "@/server/tl/scope";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { getTrailerWhere, getTruckWhere } from "@/server/tl/whereabouts";
import { warmRoadRoutes } from "@/server/tl/warm-routes";
import { unitTip } from "@/lib/whereabouts";

export const dynamic = "force-dynamic";

/**
 * The radar's units as JSON, for the map, its list and its inspector to refresh themselves. One route, three answers:
 *   ?mode=points (the default)  lean points for the map, narrowed by kind, state, words, or a radius around a typed place (?near=75201&r=50);
 *   ?mode=list                  a page of rows, nearest first when there is a search, optionally grouped by place (?group=1), narrowed by ?bbox=w,s,e,n or ?ids=a,b;
 *   ?mode=unit&kind=&id=        one unit's full card;
 *   ?mode=where&kind=&id=       the hover tooltip for one unit: where it is, in words, and what it is doing (one small read, not the whole fleet);
 *   ?mode=route&kind=&id=       the clicked unit's active load: its lane, the breadcrumb since it began, and the card's live lines (src/server/tl/radar-route.ts);
 *   ?mode=open_loads            the loads that need a driver, pinned at their first stop (the header's own rule and scope);
 *   ?mode=roads                 asks for the road routes of the loads under way that have none yet, a few a minute (server/tl/warm-routes.ts), and says how many it got;
 *   ?mode=weather               severe and extreme NWS alerts with a drawn area (cached five minutes, empty when the NWS is slow or down).
 * Scoped to the workspace and the chosen terminal; accounting reaches trailer points/hovers only (via Trailers), while everyone else with Radar access may inspect units.
 */
export async function GET(req: Request) {
  const access = await checkAccess("read");
  if (!access.ok) {
    const signedOut = access.reason === "signed_out";
    return NextResponse.json({ ok: false, error: signedOut ? "Sign in to use the desk." : "Your role on this desk does not allow that." }, { status: signedOut ? 401 : 403 });
  }
  const url = new URL(req.url);
  const get = (k: string) => url.searchParams.get(k);
  const mode = get("mode") ?? "points";
  // The Radar map's own roles (lib/nav.ts, the rail's list) decide who reads it here (Radar map Q1, 2026-12-09). A role without the screen, such as accounting, still gets what Trailers
  // shows it: the trailers' map points (?mode=points&kind=trailer) and a trailer's hover.
  const screen = screenFor("/fleet/map");
  if (!screen.open(access.identity.role) && !((mode === "points" || mode === "where") && get("kind") === "trailer")) {
    return NextResponse.json({ ok: false, error: `Your role on this desk does not allow that. ${screen.who} can.` }, { status: 403 });
  }
  const noStore = { headers: { "Cache-Control": "private, no-store" } };
  if (mode === "route") return NextResponse.json(await unitRoute(get("kind") ?? "tractor", get("id") ?? "", currentWorkspaceId(), await currentTerminal()), noStore);
  if (mode === "open_loads") return NextResponse.json(await radarOpenLoads(currentWorkspaceId(), await currentTerminal(), new Date(), { seesFigures: can(access.identity.role, access.identity.grants, "figures") }), noStore);
  if (mode === "weather") return NextResponse.json(await radarWeather(), noStore);
  if (mode === "roads") {
    const deniedDispatch = await guardRoute("dispatch");
    if (deniedDispatch) return deniedDispatch;
    // The whole company's loads, never the caller's terminals: one pass a minute is the company's (warm-routes.ts), and it answers counts only, so there is nothing to fence.
    return NextResponse.json(await warmRoadRoutes(currentWorkspaceId()), noStore);
  }
  if (mode === "where") {
    const id = get("id") ?? "";
    const found = get("kind") === "trailer" ? await getTrailerWhere([id], currentWorkspaceId(), new Date(), await currentAllowed()) : await getTruckWhere([id], currentWorkspaceId(), await currentTerminal());
    const u = found.get(id);
    return NextResponse.json(u ? unitTip(u) : { title: "Not found" }, noStore);
  }
  const params = readRadarParams(get);
  const scope = mode === "points" && params.kind === "trailer" ? "trailers" : mode === "points" && params.kind === "tractor" && !params.hooked ? "tractors" : "all";
  const data = await getRadarData(currentWorkspaceId(), await currentTerminal(), new Date(), { scope });
  const body = mode === "list" ? await radarList(data, params) : mode === "unit" ? radarUnit(data, get("kind") ?? "tractor", get("id") ?? "") : await radarPoints(data, params);
  return NextResponse.json(body, noStore);
}
