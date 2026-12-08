import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { getTrailerDetail, hookTrailer, saveTrailer, setTrailerArchived, trailerTerminalChoices } from "@/server/tl/trailers";
import { getTrailerWhere } from "@/server/tl/whereabouts";
import { getTrailerHistory } from "@/server/tl/asset-history";
import { adjustTrailerDwell, clearTrailerDwell, waiveTrailerDwell } from "@/server/tl/dwell";
import { commitImport, previewImport } from "@/server/tl/import";
import { currentWorkspaceId } from "@/server/tl/workspace";

/**
 * Trailers plan Phase 1: the terminal fence (B1), a trailer's terminal from the list (Q1 = A), and cross-terminal privacy on hookTrailer errors.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/trailers-scope.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const TAG = "TRS ";
const DAL = "TRS Dallas";
const HOU = "TRS Houston";
const DALLAS = [DAL];
const NOW = new Date("2026-12-08T12:00:00Z");
const DAYS_AGO = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

describe.skipIf(!run)("Trailers plan Phase 1: the terminal fence", () => {
  const ws = currentWorkspaceId();
  const ids: Record<string, string> = {};

  const form = (key: string, over: Record<string, unknown> = {}) => ({ number: `${TAG}${key}`, type: "dry_van", ownership: "owned", status: "available", ...over });

  beforeAll(async () => {
    for (const name of [DAL, HOU]) await prisma.terminal.create({ data: { workspaceId: ws, name } });
    const tDal = await prisma.vehicle.create({ data: { workspaceId: ws, name: `${TAG}Truck Dal`, terminal: DAL } });
    const tHou = await prisma.vehicle.create({ data: { workspaceId: ws, name: `${TAG}Truck Hou`, terminal: HOU } });
    const trDal = await prisma.trailer.create({ data: { workspaceId: ws, number: `${TAG}Dal`, terminal: DAL, unhookedAt: DAYS_AGO(4) } });
    const trHou = await prisma.trailer.create({ data: { workspaceId: ws, number: `${TAG}Hou`, terminal: HOU, unhookedAt: DAYS_AGO(4) } });
    const trHouPulled = await prisma.trailer.create({ data: { workspaceId: ws, number: `${TAG}HouPulled`, terminal: HOU, currentVehicleId: tDal.id } });
    const lHou = await prisma.load.create({ data: { workspaceId: ws, loadNumber: `${TAG}HOU-L1`, status: "accepted", quotedRevenue: 900, trailerId: trHou.id } });
    Object.assign(ids, { tDal: tDal.id, tHou: tHou.id, trDal: trDal.id, trHou: trHou.id, trHouPulled: trHouPulled.id, lHou: lHou.id });
  });

  afterAll(async () => {
    const trailers = (await prisma.trailer.findMany({ where: { workspaceId: ws, number: { startsWith: TAG } }, select: { id: true } })).map((t) => t.id);
    const trucks = (await prisma.vehicle.findMany({ where: { workspaceId: ws, name: { startsWith: TAG } }, select: { id: true } })).map((v) => v.id);
    const loads = (await prisma.load.findMany({ where: { workspaceId: ws, loadNumber: { startsWith: TAG } }, select: { id: true } })).map((l) => l.id);
    await prisma.auditEvent.deleteMany({ where: { workspaceId: ws, OR: [{ entityId: { in: [...trailers, ...trucks] } }, { loadId: { in: loads } }, { summary: { contains: TAG } }, { summary: { contains: "trs.csv" } }] } });
    await prisma.trailerMove.deleteMany({ where: { trailerId: { in: trailers } } });
    await prisma.load.deleteMany({ where: { id: { in: loads } } });
    await prisma.trailer.deleteMany({ where: { id: { in: trailers } } });
    await prisma.vehicle.deleteMany({ where: { id: { in: trucks } } });
    await prisma.terminal.deleteMany({ where: { workspaceId: ws, name: { startsWith: TAG } } });
  });

  test("B1 reads: detail, where (including map tooltip reader), loads inside where, and history stay inside the caller's terminals", async () => {
    expect(await getTrailerDetail(ids.trHou!, ws, DALLAS)).toBeNull();
    expect(await getTrailerDetail(ids.trDal!, ws, DALLAS)).not.toBeNull();
    expect(await getTrailerDetail(ids.trHou!, ws, null)).not.toBeNull();

    const where = await getTrailerWhere([ids.trDal!, ids.trHou!], ws, NOW, DALLAS);
    expect(where.has(ids.trHou!)).toBe(false);
    expect(where.has(ids.trDal!)).toBe(true);
    // Out-of-scope-only read returns an empty map cleanly even when an open load points at it (the map tooltip's path).
    expect((await getTrailerWhere([ids.trHou!], ws, NOW, DALLAS)).size).toBe(0);
    // Admin sees both, including the open load on trHou.
    expect((await getTrailerWhere([ids.trHou!], ws, NOW, null)).get(ids.trHou!)?.load?.number).toBe(`${TAG}HOU-L1`);

    expect(await getTrailerHistory(ids.trHou!, 7, ws, NOW, DALLAS)).toBeNull();
    expect(await getTrailerHistory(ids.trDal!, 7, ws, NOW, DALLAS)).not.toBeNull();
  });

  test("B1 writes: save, archive, hook (trailer and tractor), and dwell all refuse outside the caller's terminals", async () => {
    expect(await saveTrailer(form("Hou", { terminal: HOU }), ids.trHou!, NOW, ws, { allowed: DALLAS })).toMatchObject({ ok: false, error: "That trailer does not exist." });
    expect(await saveTrailer(form("New Hou", { terminal: HOU }), null, NOW, ws, { allowed: DALLAS })).toMatchObject({ ok: false, errors: { terminal: expect.stringContaining("outside the terminals you work") } });
    expect(await saveTrailer(form("New Blank"), null, NOW, ws, { allowed: DALLAS })).toMatchObject({ ok: false, errors: { terminal: expect.stringContaining("Pick one of your terminals") } });
    expect(await saveTrailer(form("Dal", { terminal: HOU }), ids.trDal!, NOW, ws, { allowed: DALLAS })).toMatchObject({ ok: false, errors: { terminal: expect.any(String) } });

    expect(await setTrailerArchived(ids.trHou!, true, NOW, ws, { allowed: DALLAS })).toMatchObject({ ok: false, error: "That trailer does not exist." });
    expect((await prisma.trailer.findUniqueOrThrow({ where: { id: ids.trHou! } })).archivedAt).toBeNull();

    expect(await hookTrailer(ids.trHou!, ids.tDal!, NOW, ws, { allowed: DALLAS })).toMatchObject({ ok: false, error: "That trailer is not available." });
    expect(await hookTrailer(ids.trDal!, ids.tHou!, NOW, ws, { allowed: DALLAS })).toMatchObject({ ok: false, error: "That tractor is not available." });

    expect(await adjustTrailerDwell(ids.trHou!, { ratePerDay: "90" }, NOW, ws, DALLAS)).toEqual({ ok: false, error: "That trailer is not available." });
    expect(await waiveTrailerDwell(ids.trHou!, "Disputed fee", NOW, ws, DALLAS)).toEqual({ ok: false, error: "That trailer is not available." });
    expect(await clearTrailerDwell(ids.trHou!, NOW, ws, DALLAS)).toEqual({ ok: false, error: "That trailer is not available." });
    const untouched = await prisma.trailer.findUniqueOrThrow({ where: { id: ids.trHou! } });
    expect([untouched.dwellRateOverride, untouched.dwellWaived]).toEqual([null, false]);

    // Creating inside the caller's terminal normalizes its spelling to the list's.
    expect(await saveTrailer(form("New Dal", { terminal: DAL.toLowerCase() }), null, NOW, ws, { allowed: DALLAS })).toMatchObject({ ok: true });
    expect((await prisma.trailer.findFirstOrThrow({ where: { workspaceId: ws, number: `${TAG}New Dal` } })).terminal).toBe(DAL);
  });

  test("hookTrailer never names a trailer outside the caller's terminals", async () => {
    const err = await hookTrailer(ids.trDal!, ids.tDal!, NOW, ws, { allowed: DALLAS });
    expect(err).toEqual({ ok: false, error: `${TAG}Truck Dal already pulls another trailer. Unhook it first.` });
    expect(JSON.stringify(err)).not.toContain(`${TAG}HouPulled`);

    const adminErr = await hookTrailer(ids.trDal!, ids.tDal!, NOW, ws, { allowed: null });
    expect(adminErr).toEqual({ ok: false, error: `${TAG}Truck Dal already pulls ${TAG}HouPulled. Unhook it first.` });
  });

  test("Q1 = A: an unlisted terminal is refused and never created; retired spelling is kept only on edit", async () => {
    expect(await saveTrailer(form("Made up", { terminal: "TRS Nowhere" }), null, NOW, ws, { allowed: null })).toMatchObject({ ok: false, errors: { terminal: "That terminal is not on the list. An admin adds terminals in Settings." } });
    expect(await prisma.terminal.count({ where: { workspaceId: ws, name: "TRS Nowhere" } })).toBe(0);

    await prisma.terminal.updateMany({ where: { workspaceId: ws, name: HOU }, data: { archivedAt: NOW } });
    try {
      expect(await saveTrailer(form("Hou", { terminal: HOU, notes: "Retired yard ok" }), ids.trHou!, NOW, ws, { allowed: null })).toMatchObject({ ok: true, changed: true });
      expect(await saveTrailer(form("Fresh Hou", { terminal: HOU }), null, NOW, ws, { allowed: null })).toMatchObject({ ok: false, errors: { terminal: expect.any(String) } });

      expect(await trailerTerminalChoices(ws, DALLAS)).toEqual({ names: [DAL], limited: true });
      const all = await trailerTerminalChoices(ws, null);
      expect(all.limited).toBe(false);
      expect(all.names).toContain(DAL);
      expect(all.names).not.toContain(HOU);
    } finally {
      await prisma.terminal.updateMany({ where: { workspaceId: ws, name: HOU }, data: { archivedAt: null } });
    }
  });

  test("1.2 trailer CSV import refuses unlisted and out-of-scope terminals without creating terminals", async () => {
    const csv = ["Number,Terminal", `${TAG}Imp Dal,${DAL}`, `${TAG}Imp Hou,${HOU}`, `${TAG}Imp Blank,`, `${TAG}Imp Nowhere,TRS Nowhere`].join("\n");
    const limited = await previewImport("trailers", csv, ws, { allowed: DALLAS });
    expect(limited).toMatchObject({ ok: true, ready: 1, problemCount: 3 });
    if (!limited.ok) return;
    const text = JSON.stringify(limited.problems);
    expect(text).toContain("outside the terminals you work");
    expect(text).toContain("Pick one of your terminals");
    expect(text).toContain("is not on the terminal list");
    expect(await commitImport("trailers", csv, "trs.csv", NOW, ws, { allowed: DALLAS })).toEqual({ ok: true, created: 1, skipped: 3, kind: "trailers" });
    expect(await prisma.terminal.count({ where: { workspaceId: ws, name: "TRS Nowhere" } })).toBe(0);
    expect(await prisma.trailer.count({ where: { workspaceId: ws, number: `${TAG}Imp Nowhere` } })).toBe(0);
  });
});
