import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { listTruckAudit, recordAudit } from "@/server/tl/audit";
import { saveCostProfile, saveTruck } from "@/server/tl/fleet";
import { currentWorkspaceId } from "@/server/tl/workspace";

/**
 * Trucks plan Phase 3: a truck's own history. Its events carry its id, so a rename keeps them and "Unit 1" never shows "Unit 10"'s or "Unit 101"'s; rows written before they carried one
 * are matched by the exact name; the ELD import that made it is listed; the cost figures only for someone with dispatch or billing details (Q2 = C).
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/trucks-audit.integration.test.ts
 * Makes its own trucks (named "TKA ") and audit rows, and removes them afterwards.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const TAG = "TKA ";
const NOW = new Date("2026-12-07T18:00:00Z");
const at = (m: number) => new Date(NOW.getTime() - m * 60_000);
const PROFILE = { monthlyInsurance: "800", monthlyAuthority: "100", monthlyPhoneSubscriptions: "60", monthlyLoanPayment: "0", estimatedMonthlyMiles: "7000", maintenanceReservePerMile: "0.15", tireReservePerMile: "0.04", lastFuelPricePerGallon: "3.9", driverHourlyTarget: "25", archetype: "solo_owner" };

describe.skipIf(!run)("Trucks plan Phase 3: a truck's own history", () => {
  const ws = currentWorkspaceId();
  const ids: Record<string, string> = {};
  const form = (name: string, over: Record<string, unknown> = {}) => ({ name: `${TAG}${name}`, type: "box_truck", mpg: "10", fuelType: "diesel", ...over });

  beforeAll(async () => {
    for (const n of ["Unit 1", "Unit 10", "Unit 101"]) {
      const out = await saveTruck(form(n), null, at(30), { allowed: null });
      if (!out.ok) throw new Error(JSON.stringify(out));
      ids[n] = out.id;
    }
    // Written before truck events carried an id.
    await recordAudit({ entity: "fleet", action: "truck_changed", summary: `${TAG}Unit 1: changed mpg`, at: at(60), workspaceId: ws });
    await recordAudit({ entity: "fleet", action: "truck_changed", summary: `${TAG}Unit 10: changed mpg`, at: at(61), workspaceId: ws });
    await recordAudit({ entity: "fleet", action: "truck_archived", summary: `${TAG}Unit 101 archived`, at: at(62), workspaceId: ws });
    // The ELD import that made Unit 10.
    await recordAudit({ entity: "fleet", action: "eld_fleet_imported", summary: "Imported 1 truck and 0 drivers from Motive", after: { Trucks: "1", "Trucks added": `${TAG}Unit 10 (${ids["Unit 10"]})` }, at: at(63), workspaceId: ws });
  });

  afterAll(async () => {
    const all = Object.values(ids);
    await prisma.auditEvent.deleteMany({ where: { workspaceId: ws, OR: [{ entityId: { in: all } }, { summary: { contains: TAG } }, ...all.map((id) => ({ action: "eld_fleet_imported", after: { path: ["Trucks added"], string_contains: id } }))] } });
    await prisma.costProfile.deleteMany({ where: { vehicleId: { in: all } } });
    await prisma.vehicle.deleteMany({ where: { id: { in: all } } });
  });

  test("each truck sees only its own rows, old ones by its exact name", async () => {
    const one = await listTruckAudit(ids["Unit 1"]!, `${TAG}Unit 1`, { seesCost: true }, ws);
    expect(one.map((e) => e.summary)).toEqual([`${TAG}Unit 1 added as a truck`, `${TAG}Unit 1: changed mpg`]);
    const ten = await listTruckAudit(ids["Unit 10"]!, `${TAG}Unit 10`, { seesCost: true }, ws);
    expect(ten.map((e) => e.action)).toEqual(["truck_added", "truck_changed", "eld_fleet_imported"]);
    const hundred = await listTruckAudit(ids["Unit 101"]!, `${TAG}Unit 101`, { seesCost: true }, ws);
    expect(hundred.map((e) => e.action)).toEqual(["truck_added", "truck_archived"]);
  });

  test("a renamed truck keeps its rows; its new name does not pick up another truck's", async () => {
    expect(await saveTruck(form("Unit 1", { mpg: "9" }), ids["Unit 101"]!, at(10), { allowed: null })).toMatchObject({ ok: false, errors: { name: expect.any(String) } });
    expect(await saveTruck(form("Unit 7"), ids["Unit 101"]!, at(10), { allowed: null })).toMatchObject({ ok: true, changed: true });
    const renamed = await listTruckAudit(ids["Unit 101"]!, `${TAG}Unit 7`, { seesCost: true }, ws);
    expect(renamed.map((e) => e.action)).toEqual(["truck_changed", "truck_added"]);
    expect(renamed.every((e) => e.summary.startsWith(`${TAG}Unit 1`) || e.summary.startsWith(`${TAG}Unit 7`))).toBe(true);
  });

  test("Q2 = C: a cost-profile change is listed with its figures only for someone who may see them", async () => {
    expect(await saveCostProfile(ids["Unit 1"]!, PROFILE, at(5), { allowed: null })).toMatchObject({ ok: true });
    const seen = (await listTruckAudit(ids["Unit 1"]!, `${TAG}Unit 1`, { seesCost: true }, ws))[0]!;
    expect(seen).toMatchObject({ action: "cost_profile_changed" });
    expect(seen.summary).toMatch(/break-even floor \$/);
    expect(seen.after).not.toBeNull();
    const hidden = (await listTruckAudit(ids["Unit 1"]!, `${TAG}Unit 1`, { seesCost: false }, ws))[0]!;
    expect(hidden).toMatchObject({ action: "cost_profile_changed", summary: `${TAG}Unit 1: cost profile changed`, before: null, after: null });
  });

  test("every truck event is written with its truck's id and the workspace", async () => {
    const rows = await prisma.auditEvent.findMany({ where: { workspaceId: ws, entityId: { in: Object.values(ids) } }, select: { action: true } });
    expect(new Set(rows.map((r) => r.action))).toEqual(new Set(["truck_added", "truck_changed", "cost_profile_changed"]));
  });
});
