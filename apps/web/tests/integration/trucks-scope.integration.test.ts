import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { getTruckDetail, saveCostProfile, saveTruck, setTruckArchived, truckTerminalChoices } from "@/server/tl/fleet";
import { getTruckWhere } from "@/server/tl/whereabouts";
import { getTruckHistory } from "@/server/tl/asset-history";
import { listTrucksPage } from "@/server/tl/fleet-list";
import { previewImport, toLocate } from "@/server/tl/import";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { syncEld } from "@/server/partners/eld";

/**
 * Trucks plan Phase 1: the terminal fence (B1) and a truck's terminal from the list (Q1 = A), and the money columns held to dispatch or billing details (Q2 = C).
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/trucks-scope.integration.test.ts
 * Makes its own terminals ("TKS Dallas", "TKS Houston"), trucks (named "TKS ") and audit rows, and removes them afterwards.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const TAG = "TKS ";
const DAL = "TKS Dallas";
const HOU = "TKS Houston";
const DALLAS = [DAL];
const NOW = new Date("2026-12-07T18:00:00Z");
const PROFILE = { monthlyInsurance: "800", monthlyAuthority: "100", monthlyPhoneSubscriptions: "60", monthlyLoanPayment: "0", estimatedMonthlyMiles: "7000", maintenanceReservePerMile: "0.15", tireReservePerMile: "0.04", lastFuelPricePerGallon: "3.9", driverHourlyTarget: "25", archetype: "solo_owner" };

describe.skipIf(!run)("Trucks plan Phase 1: the terminal fence", () => {
  const ws = currentWorkspaceId();
  const ids: Record<string, string> = {};
  const truck = async (key: string, terminal: string | null, data: Record<string, unknown> = {}) => {
    const v = await prisma.vehicle.create({ data: { workspaceId: ws, name: `${TAG}${key}`, terminal, ...data } as never });
    ids[key] = v.id;
    return v.id;
  };
  const form = (key: string, over: Record<string, unknown> = {}) => ({ name: `${TAG}${key}`, type: "box_truck", mpg: "10", fuelType: "diesel", ...over });

  beforeAll(async () => {
    for (const name of [DAL, HOU]) await prisma.terminal.create({ data: { workspaceId: ws, name } });
    await truck("Dal", DAL, { homeBaseAddress: "Dallas, TX" });
    await truck("Hou", HOU, { homeBaseAddress: "Houston, TX" });
  });

  afterAll(async () => {
    const all = (await prisma.vehicle.findMany({ where: { workspaceId: ws, name: { startsWith: TAG } }, select: { id: true } })).map((v) => v.id);
    await prisma.auditEvent.deleteMany({ where: { workspaceId: ws, OR: [{ entityId: { in: all } }, { summary: { contains: TAG } }] } });
    await prisma.costProfile.deleteMany({ where: { vehicleId: { in: all } } });
    await prisma.vehicle.deleteMany({ where: { id: { in: all } } });
    await prisma.terminal.deleteMany({ where: { workspaceId: ws, name: { startsWith: TAG } } });
  });

  test("B1 reads: a Houston truck is not there for someone limited to Dallas; an admin sees it", async () => {
    expect(await getTruckDetail(ids.Hou!, ws, DALLAS)).toBeNull();
    expect(await getTruckDetail(ids.Dal!, ws, DALLAS)).not.toBeNull();
    expect(await getTruckDetail(ids.Hou!, ws, null)).not.toBeNull();
    const where = await getTruckWhere([ids.Dal!, ids.Hou!], ws, null, NOW, DALLAS);
    expect(where.has(ids.Hou!)).toBe(false);
    expect(await getTruckHistory(ids.Hou!, 7, ws, NOW, DALLAS)).toBeNull();
    expect(await getTruckHistory(ids.Dal!, 7, ws, NOW, DALLAS)).not.toBeNull();
  });

  test("B1 writes: no save, archive or cost profile on the Houston truck; none created or moved there", async () => {
    expect(await saveTruck(form("Hou", { terminal: HOU }), ids.Hou!, NOW, { allowed: DALLAS })).toMatchObject({ ok: false, error: "That truck does not exist." });
    expect(await setTruckArchived(ids.Hou!, true, NOW, { allowed: DALLAS })).toMatchObject({ ok: false });
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: ids.Hou! } })).archivedAt).toBeNull();
    expect(await saveCostProfile(ids.Hou!, PROFILE, NOW, { allowed: DALLAS })).toMatchObject({ ok: false });
    expect(await prisma.costProfile.count({ where: { vehicleId: ids.Hou! } })).toBe(0);
    // Create at Houston, create with no terminal, move a Dallas truck to Houston: all refused at the field.
    expect(await saveTruck(form("New Hou", { terminal: HOU }), null, NOW, { allowed: DALLAS })).toMatchObject({ ok: false, errors: { terminal: expect.stringContaining("outside the terminals you work") } });
    expect(await saveTruck(form("New blank"), null, NOW, { allowed: DALLAS })).toMatchObject({ ok: false, errors: { terminal: expect.stringContaining("Pick one of your terminals") } });
    expect(await saveTruck(form("Dal", { terminal: HOU }), ids.Dal!, NOW, { allowed: DALLAS })).toMatchObject({ ok: false, errors: { terminal: expect.any(String) } });
    // Inside the limit it all works.
    expect(await saveTruck(form("New Dal", { terminal: DAL.toLowerCase() }), null, NOW, { allowed: DALLAS })).toMatchObject({ ok: true });
    expect((await prisma.vehicle.findFirstOrThrow({ where: { workspaceId: ws, name: `${TAG}New Dal` } })).terminal).toBe(DAL);
    expect(await saveCostProfile(ids.Dal!, PROFILE, NOW, { allowed: DALLAS })).toMatchObject({ ok: true });
    // The admin reaches Houston.
    expect(await setTruckArchived(ids.Hou!, true, NOW, { allowed: null })).toMatchObject({ ok: true });
    expect(await setTruckArchived(ids.Hou!, false, NOW, { allowed: null })).toMatchObject({ ok: true });
  });

  test("Q1 = A: a terminal not on the list is refused for everyone, a retired one the truck already has is kept", async () => {
    expect(await saveTruck(form("Made up", { terminal: "TKS Nowhere" }), null, NOW, { allowed: null })).toMatchObject({ ok: false, errors: { terminal: "That terminal is not on the list. An admin adds terminals in Settings." } });
    expect(await prisma.terminal.count({ where: { workspaceId: ws, name: "TKS Nowhere" } })).toBe(0);
    await prisma.terminal.updateMany({ where: { workspaceId: ws, name: HOU }, data: { archivedAt: NOW } });
    try {
      expect(await saveTruck(form("Hou", { terminal: HOU, mpg: "9" }), ids.Hou!, NOW, { allowed: null })).toMatchObject({ ok: true, changed: true });
      expect(await saveTruck(form("Fresh Hou", { terminal: HOU }), null, NOW, { allowed: null })).toMatchObject({ ok: false, errors: { terminal: expect.any(String) } });
      expect((await prisma.terminal.findFirstOrThrow({ where: { workspaceId: ws, name: HOU } })).archivedAt).not.toBeNull();
      // The form's list: active names only, and held to the limit.
      const mine = await truckTerminalChoices(ws, DALLAS);
      expect(mine).toEqual({ names: [DAL], limited: true });
      const all = await truckTerminalChoices(ws, null);
      expect(all.limited).toBe(false);
      expect(all.names).toContain(DAL);
      expect(all.names).not.toContain(HOU);
    } finally {
      await prisma.terminal.updateMany({ where: { workspaceId: ws, name: HOU }, data: { archivedAt: null } });
    }
  });

  test("1.2 the file: a Houston row and a blank row are problems for a Dallas-limited person; an unlisted terminal is a problem for everyone", async () => {
    const csv = ["Name,Terminal", `${TAG}Imp Dal,${DAL}`, `${TAG}Imp Hou,${HOU}`, `${TAG}Imp Blank,`, `${TAG}Imp Nowhere,TKS Nowhere`].join("\n");
    const limited = await previewImport("trucks", csv, ws, { allowed: DALLAS });
    expect(limited).toMatchObject({ ok: true, ready: 1, problemCount: 3 });
    if (!limited.ok) return;
    const text = JSON.stringify(limited.problems);
    expect(text).toContain("outside the terminals you work");
    expect(text).toContain("Pick one of your terminals");
    expect(text).toContain("is not on the terminal list");
    expect(await previewImport("trucks", csv, ws, { allowed: null })).toMatchObject({ ok: true, ready: 3, problemCount: 1 });
  });

  test("1.3 the count of home bases to place is the person's own trucks only", async () => {
    // Both trucks have a base to place (the saves above may have changed them).
    await prisma.vehicle.updateMany({ where: { id: { in: [ids.Dal!, ids.Hou!] } }, data: { homeBaseAddress: "Dallas, TX", homeBaseLat: null, homeBaseLng: null } });
    await prisma.vehicle.updateMany({ where: { workspaceId: ws, name: `${TAG}New Dal` }, data: { homeBaseAddress: null } });
    const all = await toLocate(ws, null);
    const mine = await toLocate(ws, DALLAS);
    expect(mine).toBe(1);
    expect(all).toBeGreaterThanOrEqual(2);
  });

  test("Q2 = C: without dispatch or billing details the list carries no money and does not sort by it", async () => {
    const seen = await listTrucksPage({ q: TAG.trim(), sort: "breakEven", terminal: null }, ws);
    const hidden = await listTrucksPage({ q: TAG.trim(), sort: "breakEven", terminal: null, seesCost: false }, ws);
    expect(seen.sort.key).toBe("breakEven");
    expect(hidden.sort.key).not.toBe("breakEven");
    const dal = hidden.rows.find((r) => r.id === ids.Dal);
    expect(dal).toMatchObject({ fuelPrice: null, breakEvenRpm: null, survivalFloorRpm: null, monthlyMiles: null, detentionRate: null });
    expect(seen.rows.find((r) => r.id === ids.Dal)?.breakEvenRpm).not.toBeNull();
  });

  test("1.4 Sync stays workspace-wide and says only how many: no names or ids come back", async () => {
    const out = await syncEld(NOW, ws);
    if (out.ok) expect(Object.keys(out).sort()).toEqual(["linked", "ok", "provider", "synced"]);
    else expect(Object.keys(out).every((k) => ["ok", "error", "code"].includes(k))).toBe(true);
  });
});
