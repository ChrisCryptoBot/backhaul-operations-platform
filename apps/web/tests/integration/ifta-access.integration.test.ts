import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import type { Role } from "@/lib/roles";
import { railItems } from "@/lib/nav";
import { signSession } from "@/server/tl/session-token";
import { IFTA_LIMITED } from "@/server/partners/ifta-access";
import { IftaRefused } from "@/components/desk/ifta-refused";

/**
 * IFTA review M2 (Phase 2), sign-in on: the fuel-tax return is the billing office's (bill: accounting, an admin, a dispatcher with the bill grant) and the whole fleet's, so someone limited
 * to some terminals gets the reason on the pages, in the actions and on the files, and no IFTA link; a viewer and a driver manager get the not-found page and a 403.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/ifta-access.integration.test.ts
 */
const SECRET = "x".repeat(40);
const W = "ifta-access-w";
const Q = "2026-Q1";
const state = vi.hoisted(() => ({ uid: null as string | null, cookies: {} as Record<string, string> }));

vi.mock("@/server/tl/clerk", () => ({ clerkSeam: { userId: () => state.uid, profile: async () => null } }));
vi.mock("next/headers", () => ({
  cookies: () => ({ get: (n: string) => (state.cookies[n] != null ? { value: state.cookies[n] } : undefined) }),
  headers: () => new Headers()
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT ${to}`), { to });
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  }
}));
// React's request cache is Next's (canary); outside a request each call simply runs.
vi.mock("react", async (orig) => ({ ...(await orig<typeof import("react")>()), cache: <T,>(f: T) => f }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, revalidateTag: () => undefined, unstable_cache: <T,>(f: T) => f }));

const run = process.env.RUN_DB_INTEGRATION === "true";

const PEOPLE: Record<string, { role: Role; grants?: string[]; terminal?: string }> = {
  "u-acct": { role: "accounting" },
  "u-acct-dallas": { role: "accounting", terminal: "Dallas" },
  "u-disp-bill": { role: "dispatcher", grants: ["bill"] },
  "u-disp": { role: "dispatcher" },
  "u-viewer": { role: "viewer" }
};

const as = (uid: keyof typeof PEOPLE) => {
  state.uid = uid;
  state.cookies = { "desk-session": signSession({ uid, ws: W, role: PEOPLE[uid]!.role, name: uid, email: `${uid}@example.com` }, SECRET, Date.now(), 3600) };
};
/** A driver manager through the demo door (sign-in off): the members table does not take the role yet (members_role_check, outside IFTA). */
const asDemoDriverManager = () => {
  vi.stubEnv("DESK_AUTH", "off");
  vi.stubEnv("DESK_WORKSPACE_COOKIE", "on");
  state.uid = null;
  state.cookies = { "desk-demo": "driver_manager", "desk-workspace": W };
};

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.iftaRate.deleteMany({ where: { workspaceId: W } });
  await prisma.member.deleteMany({ where: { workspaceId: W } });
  await prisma.terminal.deleteMany({ where: { workspaceId: W } });
  await prisma.vehicle.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("IFTA: who sees it (IFTA review M2)", { timeout: 60_000 }, () => {
  let truckId = "";
  beforeAll(async () => {
    vi.stubEnv("DESK_AUTH", "on");
    vi.stubEnv("DESK_SESSION_SECRET", SECRET);
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "IFTA access fleet", plan: "enterprise" } });
    for (const name of ["Dallas", "Houston"]) await prisma.terminal.create({ data: { workspaceId: W, name } });
    truckId = (await prisma.vehicle.create({ data: { workspaceId: W, name: "IA Unit 1", terminal: "Dallas" } })).id;
    for (const [uid, p] of Object.entries(PEOPLE)) {
      const m = await prisma.member.create({ data: { workspaceId: W, email: `${uid}@example.com`, name: uid, role: p.role, grants: p.grants ?? [], clerkUserId: uid } });
      if (p.terminal) await prisma.memberScope.create({ data: { memberId: m.id, terminal: p.terminal } });
    }
  });
  afterAll(async () => {
    await wipe();
    vi.unstubAllEnvs();
  });

  const pages = async () => ({
    ifta: (await import("@/app/(desk)/ifta/page")).default,
    truck: (await import("@/app/(desk)/ifta/trucks/[id]/page")).default,
    rates: (await import("@/app/(desk)/ifta/rates/page")).default
  });
  const exportOf = async (kind: string) => {
    const { GET } = await import("@/app/(desk)/export/[kind]/route");
    return GET(new Request(`http://desk.test/export/${kind}?quarter=${Q}`), { params: { kind } });
  };
  const railHasIfta = async () => {
    const { getShellData } = await import("@/server/tl/shell");
    const d = await getShellData(W);
    return railItems({ role: d.account.role, billing: d.account.billing, limited: d.scope.limited }).some((g) => g.items.some((i) => i.href === "/ifta"));
  };

  test("a dispatcher with the bill grant gets the IFTA link, the pages and the actions; a plain dispatcher gets none of it", async () => {
    const actions = await import("@/app/(desk)/actions");
    const p = await pages();
    as("u-disp-bill");
    expect(await railHasIfta()).toBe(true);
    for (const el of [await p.ifta({ searchParams: { quarter: Q } }), await p.rates({ searchParams: { quarter: Q } }), await p.truck({ params: { id: truckId }, searchParams: { quarter: Q } })]) {
      expect((el as { type: unknown }).type).not.toBe(IftaRefused);
    }
    expect(await actions.loadSampleIftaRatesAction(Q)).toEqual({ ok: true, created: 48 });
    expect(await actions.clearIftaRatesAction(Q)).toEqual({ ok: true, removed: 48 });
    // Filing goes on to the return itself, not a refusal of the person: this fleet ran nothing, so it files as a zero return (IFTA review MINOR 2).
    expect(await actions.fileIftaReturnAction(Q, false)).toMatchObject({ ok: true });
    expect((await exportOf("ifta")).status).toBe(200);

    as("u-disp");
    expect(await railHasIfta()).toBe(false);
    await expect(p.ifta({ searchParams: { quarter: Q } })).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(actions.fileIftaReturnAction(Q, false)).rejects.toThrow(/does not allow that/);
    expect((await exportOf("ifta")).status).toBe(403);
  });

  test("an accounting member limited to Dallas is refused on every IFTA page, in fileIftaReturnAction and every other IFTA action, and on both files; no IFTA link", async () => {
    const actions = await import("@/app/(desk)/actions");
    const p = await pages();
    as("u-acct-dallas");
    expect(await railHasIfta()).toBe(false);
    // Even the truck page of a Dallas truck: the return is the whole fleet's.
    for (const el of [await p.ifta({ searchParams: { quarter: Q } }), await p.rates({ searchParams: { quarter: Q } }), await p.truck({ params: { id: truckId }, searchParams: { quarter: Q } })]) {
      expect((el as { type: unknown }).type).toBe(IftaRefused);
    }
    expect(await actions.fileIftaReturnAction(Q, false)).toEqual({ ok: false, error: IFTA_LIMITED, code: "limited" });
    expect(await actions.reopenIftaReturnAction(Q, "a real correction")).toEqual({ ok: false, error: IFTA_LIMITED });
    expect(await actions.calculateIftaAction(Q)).toEqual({ ok: false, error: IFTA_LIMITED, code: "limited" });
    expect(await actions.syncIftaMileageAction(Q)).toEqual({ ok: false, error: IFTA_LIMITED, code: "limited" });
    expect(await actions.previewIftaRatesAction("Jurisdiction,Rate\nTX,0.20", null, Q, "final")).toEqual({ ok: false, error: IFTA_LIMITED });
    expect(await actions.commitIftaRatesAction("Jurisdiction,Rate\nTX,0.20", null, Q, "final", "r.csv")).toEqual({ ok: false, error: IFTA_LIMITED });
    expect(await actions.loadSampleIftaRatesAction(Q)).toEqual({ ok: false, error: IFTA_LIMITED });
    expect(await actions.clearIftaRatesAction(Q)).toEqual({ ok: false, error: IFTA_LIMITED });
    expect(await actions.previewMilesImportAction("Truck,Jurisdiction,Miles\nUnit 1,TX,10", null, Q)).toEqual({ ok: false, error: IFTA_LIMITED });
    expect(await actions.commitMilesImportAction("Truck,Jurisdiction,Miles\nUnit 1,TX,10", null, Q, "m.csv")).toEqual({ ok: false, error: IFTA_LIMITED });
    expect(await actions.clearMilesImportAction(Q)).toEqual({ ok: false, error: IFTA_LIMITED });
    expect(await prisma.iftaRate.count({ where: { workspaceId: W } })).toBe(0);
    for (const kind of ["ifta", "ifta-audit", "ifta-monthly"]) {
      const res = await exportOf(kind);
      expect(res.status, kind).toBe(403);
      expect(await res.text(), kind).toBe(IFTA_LIMITED);
    }

    // The same role working every terminal gets all of it.
    as("u-acct");
    expect(await railHasIfta()).toBe(true);
    expect(((await p.ifta({ searchParams: { quarter: Q } })) as { type: unknown }).type).not.toBe(IftaRefused);
    for (const kind of ["ifta", "ifta-audit", "ifta-monthly"]) expect((await exportOf(kind)).status, kind).toBe(200);
  });

  test("a viewer and a driver manager get the not-found page on both IFTA pages and a 403 on the files", async () => {
    const p = await pages();
    for (const uid of ["u-viewer", "demo driver manager"] as const) {
      if (uid === "u-viewer") as(uid);
      else asDemoDriverManager();
      expect(await railHasIfta(), uid).toBe(false);
      await expect(p.ifta({ searchParams: { quarter: Q } }), uid).rejects.toThrow("NEXT_NOT_FOUND");
      await expect(p.truck({ params: { id: truckId }, searchParams: { quarter: Q } }), uid).rejects.toThrow("NEXT_NOT_FOUND");
      for (const kind of ["ifta", "ifta-audit", "ifta-monthly"]) expect((await exportOf(kind)).status, `${uid} ${kind}`).toBe(403);
    }
  });
});
