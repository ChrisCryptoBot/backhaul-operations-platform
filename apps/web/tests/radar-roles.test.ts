import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { can, ROLES, type Capability, type Role } from "@/lib/roles";
import { railItems, screenFor } from "@/lib/nav";

/**
 * Who reads the Radar map's data, and what they see of it (Radar map row 12, Chris 2026-12-09):
 *  Q1 accounting has neither the rail link nor the page nor the data, except what Trailers shows it (the trailers' map points and a trailer's hover);
 *  Q2 open freight's rate and $/mi only for a role with figures; the background road fetch only for a role that dispatches.
 * The route handler runs for real here, with the signed-in person and the readers stubbed: nothing touches a database.
 */
let me: { role: Role; grants: Capability[] } = { role: "admin", grants: [] };
const openLoads = vi.fn(async (..._a: unknown[]) => ({ loads: [] }));
const warm = vi.fn(async (..._a: unknown[]) => ({ asked: 0, got: 0 }));
const data = vi.fn(async (..._a: unknown[]) => ({ tractors: [], trailers: [] }));
const points = vi.fn(async (..._a: unknown[]) => ({ points: [] }));

vi.mock("@/server/tl/access", () => {
  const checkAccess = async (...caps: Capability[]) => (caps.every((c) => can(me.role, me.grants, c)) ? { ok: true, identity: { userId: "u", workspaceId: "w", role: me.role, grants: me.grants, name: "N", email: null } } : { ok: false, reason: "forbidden" });
  return {
    checkAccess,
    guardRoute: async (...caps: Capability[]) => ((await checkAccess(...caps)).ok ? null : NextResponse.json({ ok: false }, { status: 403 }))
  };
});
vi.mock("@/server/tl/radar", () => ({ getRadarData: (...a: unknown[]) => data(...a) }));
vi.mock("@/server/tl/radar-query", () => ({ radarPoints: (...a: unknown[]) => points(...a), radarList: async () => ({ rows: [] }), radarUnit: () => null }));
vi.mock("@/server/tl/radar-open-loads", () => ({ radarOpenLoads: (...a: unknown[]) => openLoads(...a) }));
vi.mock("@/server/tl/radar-route", () => ({ unitRoute: async () => ({ mode: "route", status: "none" }) }));
vi.mock("@/server/tl/radar-weather", () => ({ radarWeather: async () => ({ alerts: [] }) }));
vi.mock("@/server/tl/terminal", () => ({ currentTerminal: async () => null }));
vi.mock("@/server/tl/scope", () => ({ currentAllowed: async () => null }));
vi.mock("@/server/tl/workspace", () => ({ currentWorkspaceId: () => "w" }));
vi.mock("@/server/tl/whereabouts", () => ({ getTruckWhere: async () => new Map(), getTrailerWhere: async () => new Map() }));
vi.mock("@/server/tl/warm-routes", () => ({ warmRoadRoutes: (...a: unknown[]) => warm(...a) }));

const { GET } = await import("@/app/(desk)/fleet/map/data/route");
const status = async (q: string) => (await GET(new Request(`http://desk.test/fleet/map/data?${q}`))).status;

describe("the Radar map's data, role by role", () => {
  beforeEach(() => {
    for (const f of [openLoads, warm, data, points]) f.mockClear();
  });

  it("the page and the data follow the rail's own list for the screen: one rule, never a role typed in two places", () => {
    for (const role of ROLES) {
      const onRail = railItems({ role, billing: true, limited: false }).some((g) => g.items.some((i) => i.href === "/fleet/map"));
      expect(screenFor("/fleet/map").open(role), role).toBe(onRail);
    }
    expect(screenFor("/fleet/map").open("accounting")).toBe(false);
    const src = (p: string) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
    for (const f of ["src/app/(desk)/fleet/map/page.tsx", "src/app/(desk)/fleet/map/data/route.ts"]) {
      expect(src(f), f).toContain('screenFor("/fleet/map")');
      expect(src(f), f).not.toMatch(/role === "accounting"/);
    }
  });

  it("accounting: refused the radar (with who can), but given the trailers' points and a trailer's hover that Trailers shows it", async () => {
    me = { role: "accounting", grants: [] };
    const refused = await GET(new Request("http://desk.test/fleet/map/data?mode=points"));
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toBe("Your role on this desk does not allow that. Admin, Dispatcher, Driver manager or Viewer can.");
    for (const q of ["mode=list", "mode=unit&kind=tractor&id=x", "mode=open_loads", "mode=route&kind=trailer&id=x", "mode=weather", "mode=where&kind=tractor&id=x", "mode=roads"]) expect(await status(q), q).toBe(403);
    expect(await status("mode=points&kind=trailer")).toBe(200);
    expect(data.mock.calls[0]![3]).toEqual({ scope: "trailers" });
    expect(await status("mode=where&kind=trailer&id=x")).toBe(200);
  });

  it("open freight's money goes only to a role with figures", async () => {
    for (const [role, sees] of [["viewer", false], ["driver_manager", false], ["dispatcher", true], ["admin", true]] as const) {
      me = { role, grants: [] };
      openLoads.mockClear();
      expect(await status("mode=open_loads"), role).toBe(200);
      expect(openLoads.mock.calls[0]![3], role).toEqual({ seesFigures: sees });
    }
  });

  it("the background road fetch is a dispatching role's, and covers the whole company (no caller's terminals)", async () => {
    for (const role of ["viewer", "driver_manager"] as const) {
      me = { role, grants: [] };
      expect(await status("mode=roads"), role).toBe(403);
    }
    expect(warm).not.toHaveBeenCalled();
    me = { role: "dispatcher", grants: [] };
    expect(await status("mode=roads")).toBe(200);
    expect(warm.mock.calls[0]).toEqual(["w"]);
  });

  it("every other reader of the screen reads it", async () => {
    for (const role of ["viewer", "driver_manager", "dispatcher", "admin"] as const) {
      me = { role, grants: [] };
      expect(await status("mode=points"), role).toBe(200);
      expect(await status("mode=list"), role).toBe(200);
    }
  });
});
