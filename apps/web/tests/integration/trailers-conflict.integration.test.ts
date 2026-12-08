import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { listTrailerAudit } from "@/server/tl/audit";
import { adjustTrailerDwell, clearTrailerDwell, waiveTrailerDwell } from "@/server/tl/dwell";
import { saveTruck } from "@/server/tl/fleet";
import { commitImport, previewImport } from "@/server/tl/import";
import { hookTrailer, saveTrailer, TRAILER_CHANGED_SINCE_OPENED, trailerFormFingerprint } from "@/server/tl/trailers";
import { currentWorkspaceId } from "@/server/tl/workspace";

/**
 * Trailers plan Phase 2: locks, fingerprints, direct re-hook refusal (Q2 = A), dwell stay integrity,
 * import under lock, and listTrailerAudit.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/trailers-conflict.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const TAG = "TRC ";
const DAL = "TRC Dallas";
const HOU = "TRC Houston";
const DALLAS = [DAL];
const NOW = new Date("2026-12-08T14:00:00Z");
const DAYS_AGO = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

describe.skipIf(!run)("Trailers plan Phase 2: conflicts, locks, and stay integrity", () => {
  const ws = currentWorkspaceId();
  const ids: Record<string, string> = {};

  const form = (key: string, over: Record<string, unknown> = {}) => ({ number: `${TAG}${key}`, type: "dry_van", ownership: "owned", status: "available", terminal: DAL, ...over });
  const truck = async (name: string, terminal = DAL) => (await prisma.vehicle.create({ data: { workspaceId: ws, name: `${TAG}${name}`, type: "heavy_duty", terminal } })).id;
  const trailer = async (key: string, data: Record<string, unknown> = {}) =>
    (await prisma.trailer.create({ data: { workspaceId: ws, number: `${TAG}${key}`, type: "dry_van", terminal: DAL, ...data } as never })).id;

  beforeAll(async () => {
    for (const name of [DAL, HOU]) await prisma.terminal.create({ data: { workspaceId: ws, name } });
    const t1 = await truck("Unit 1", DAL);
    const t2 = await truck("Unit 2", DAL);
    const tHou = await truck("Unit Hou", HOU);
    Object.assign(ids, { t1, t2, tHou });
  });

  afterAll(async () => {
    const trailers = (await prisma.trailer.findMany({ where: { workspaceId: ws, number: { startsWith: TAG } }, select: { id: true } })).map((t) => t.id);
    const trucks = (await prisma.vehicle.findMany({ where: { workspaceId: ws, name: { startsWith: TAG } }, select: { id: true } })).map((v) => v.id);
    await prisma.auditEvent.deleteMany({ where: { workspaceId: ws, OR: [{ entityId: { in: [...trailers, ...trucks] } }, { summary: { contains: TAG } }, { summary: { contains: "trc.csv" } }] } });
    await prisma.trailerMove.deleteMany({ where: { trailerId: { in: trailers } } });
    await prisma.trailer.deleteMany({ where: { id: { in: trailers } } });
    await prisma.vehicle.deleteMany({ where: { id: { in: trucks } } });
    await prisma.terminal.deleteMany({ where: { workspaceId: ws, name: { startsWith: TAG } } });
  });

  test("2.2 stale fingerprint is refused and keeps the row untouched, while hook/dwell changes do not cause false save conflicts", async () => {
    const id = await trailer("Twin");
    const opened = trailerFormFingerprint(await prisma.trailer.findUniqueOrThrow({ where: { id } }));
    expect(await saveTrailer(form("Twin", { lengthFt: "48", fingerprint: opened }), id, NOW, ws, { allowed: null })).toMatchObject({ ok: true, changed: true });
    expect(await saveTrailer(form("Twin", { lengthFt: "53", fingerprint: opened }), id, NOW, ws, { allowed: null })).toEqual({ ok: false, error: TRAILER_CHANGED_SINCE_OPENED });
    expect(Number((await prisma.trailer.findUniqueOrThrow({ where: { id } })).lengthFt)).toBe(48);

    // Non-form state (drop time, dwell override) never alters the form fingerprint.
    const reopened = trailerFormFingerprint(await prisma.trailer.findUniqueOrThrow({ where: { id } }));
    await prisma.trailer.update({ where: { id }, data: { unhookedAt: DAYS_AGO(4), dwellRateOverride: 95 } });
    expect(await saveTrailer(form("Twin", { lengthFt: "53", fingerprint: reopened }), id, NOW, ws, { allowed: null })).toMatchObject({ ok: true, changed: true });
  });

  test("2.1 & 2.3 concurrent hook races pick one winner, and direct re-hook is refused (Q2 = A) with scope-private tractor names", async () => {
    const id = await trailer("HookRace");
    const [r1, r2] = await Promise.all([hookTrailer(id, ids.t1!, NOW, ws, { allowed: null }), hookTrailer(id, ids.t2!, NOW, ws, { allowed: null })]);
    expect([r1.ok, r2.ok].filter(Boolean)).toHaveLength(1);
    expect([r1, r2].find((r) => !r.ok)).toEqual({ ok: false, error: expect.stringMatching(/is hooked to .*Unhook it first\./) });

    // Direct re-hook to a third tractor is refused (Q2 = A).
    const tr2 = await trailer("Rehook", { currentVehicleId: ids.tHou! });
    const scopedErr = await hookTrailer(tr2, ids.t2!, NOW, ws, { allowed: DALLAS });
    expect(scopedErr).toEqual({ ok: false, error: `${TAG}Rehook is hooked to another tractor. Unhook it first.` });
    const adminErr = await hookTrailer(tr2, ids.t2!, NOW, ws, { allowed: null });
    expect(adminErr).toEqual({ ok: false, error: `${TAG}Rehook is hooked to ${TAG}Unit Hou. Unhook it first.` });
  });

  test("2.4 dwell guard rejects edits after hook or new drop stay, and unhook clears stale overrides with dwell_reset", async () => {
    const stay1 = DAYS_AGO(5);
    const id = await trailer("DwellStay", { unhookedAt: stay1 });
    expect(await adjustTrailerDwell(id, { ratePerDay: "120", stayStartedAt: stay1.toISOString() }, NOW, ws, null)).toEqual({ ok: true });

    // Hook clears dwell overrides + emits dwell_reset with Stay began.
    const hookTruck = await truck("DwellHook", DAL);
    expect(await hookTrailer(id, hookTruck, NOW, ws, { allowed: null })).toEqual({ ok: true });
    const resetAudit = await prisma.auditEvent.findFirst({ where: { workspaceId: ws, entityId: id, action: "dwell_reset" }, orderBy: { createdAt: "desc" } });
    expect(resetAudit).not.toBeNull();
    expect(resetAudit!.before).toMatchObject({ Rate: "120", "Stay began": stay1.toISOString() });

    // Old stay dialog refused once hooked.
    const afterHook = await adjustTrailerDwell(id, { ratePerDay: "140", stayStartedAt: stay1.toISOString() }, NOW, ws, null);
    expect(afterHook).toEqual({ ok: false, error: "This trailer was hooked or moved since you opened it." });

    // Unhook starts stay2: old stay1 token still refused for adjust/waive/clear; stay2 token works.
    const stay2 = new Date(NOW.getTime() + 60_000);
    expect(await hookTrailer(id, null, stay2, ws, { allowed: null })).toEqual({ ok: true });
    expect(await waiveTrailerDwell(id, "Old stay stale attempt", NOW, ws, null, stay1.toISOString())).toEqual({ ok: false, error: "This trailer was hooked or moved since you opened it." });
    expect(await clearTrailerDwell(id, NOW, ws, null, stay1.toISOString())).toEqual({ ok: false, error: "This trailer was hooked or moved since you opened it." });
    expect(await adjustTrailerDwell(id, { billableDays: "2", stayStartedAt: stay2.toISOString() }, new Date(stay2.getTime() + 86_400_000), ws, null)).toEqual({ ok: true });
  });

  test("2.7 concurrent CSV imports with the same trailer number let one win with no P2002, and listTrailerAudit includes the import row", async () => {
    const file = `Number,Type,Terminal\n${TAG}IMP-1,dry_van,${DAL}\n${TAG}IMP-2,reefer,${DAL}\n`;
    const [a, b] = await Promise.all([commitImport("trailers", file, "trc.csv", NOW, ws, { allowed: null }), commitImport("trailers", file, "trc.csv", NOW, ws, { allowed: null })]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect([a, b].find((r) => !r.ok)).toMatchObject({ ok: false, error: expect.stringMatching(/added while this file was loading/) });

    const imp1 = await prisma.trailer.findFirstOrThrow({ where: { workspaceId: ws, number: `${TAG}IMP-1` } });
    const rows = await listTrailerAudit(imp1.id, 25, ws);
    expect(rows.some((e) => e.action === "import_completed" && JSON.stringify(e.after).includes(imp1.id))).toBe(true);
  });

  test("4.2 Q7: VIN uniqueness spans trailers and trucks (archived included, scope-private) across save and CSV import", async () => {
    const vinTr = "1M8GDM9AXKP042788";
    const vinTrk = "1FUJGLDR5CLBP8834";
    // Archived trailer in Houston holds vinTr.
    const arcHou = await trailer("ArcVinHou", { terminal: HOU, vin: vinTr, archivedAt: NOW });
    // Dallas dispatcher trying to reuse vinTr on a new trailer or truck does not see Houston trailer's number.
    const trScoped = await saveTrailer(form("DalVinReuse", { vin: vinTr }), null, NOW, ws, { allowed: DALLAS });
    expect(trScoped).toEqual({ ok: false, errors: { vin: "That VIN is already on another trailer on this desk." } });
    expect(JSON.stringify(trScoped)).not.toContain("ArcVinHou");
    // Admin sees the archived trailer's number.
    expect(await saveTrailer(form("AdmVinReuse", { vin: vinTr }), null, NOW, ws, { allowed: null })).toEqual({
      ok: false,
      errors: { vin: `That VIN is already on ${TAG}ArcVinHou, which is archived. Restore it instead of adding it again.` }
    });
    // A truck in Houston holds vinTrk; a trailer cannot reuse it.
    await prisma.vehicle.create({ data: { workspaceId: ws, name: `${TAG}HouVinTruck`, terminal: HOU, vin: vinTrk } });
    const crossScoped = await saveTrailer(form("CrossTrk", { vin: vinTrk }), null, NOW, ws, { allowed: DALLAS });
    expect(crossScoped).toEqual({ ok: false, errors: { vin: "That VIN is already on another truck on this desk." } });
    expect(JSON.stringify(crossScoped)).not.toContain("HouVinTruck");

    // Preview & commit CSV import of a trailer reusing a truck's VIN refuses the row cleanly.
    const prev = await previewImport("trailers", `Number,Terminal,VIN\n${TAG}CSV-VIN,${DAL},${vinTrk}\n`, ws, { allowed: DALLAS });
    expect(prev).toMatchObject({ ok: true, ready: 0, problemCount: 1 });
    expect(JSON.stringify(prev)).toContain("already on another unit on this desk");
    // A truck CSV row reusing arcHou's trailer VIN is also left out.
    const trkPrev = await previewImport("trucks", `Name,Terminal,VIN\n${TAG}TRK-CSV,${DAL},${vinTr}\n`, ws, { allowed: DALLAS });
    expect(trkPrev).toMatchObject({ ok: true, ready: 0, problemCount: 1 });
    // Keeping a clean type check on saveTruck from this test workspace works too:
    expect(await saveTruck({ name: `${TAG}UniqueVinTrk`, type: "heavy_duty", mpg: "7", fuelType: "diesel", terminal: DAL, vin: vinTr }, null, NOW, { allowed: DALLAS })).toEqual({
      ok: false,
      errors: { vin: "That VIN is already on another trailer on this desk." }
    });
    void arcHou;
  });
});
