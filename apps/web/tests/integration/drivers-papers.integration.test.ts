import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { assignDriver } from "@/server/tl/dispatch";
import { listDriversPage } from "@/server/tl/fleet-list";
import { fleetLicenseNeed, setFleetLicenseNeed } from "@/server/tl/license-need";
import { currentWorkspaceId } from "@/server/tl/workspace";

/**
 * Drivers plan Phase 2: cleared to drive means the papers that driver needs are on file.
 *   2.1 a missing card date blocks only what the driver needs (their own need, else the fleet default); the fleet default is the admin's, audited.
 *   2.2 the papers filter and sort on /drivers, counted in SQL, inside the person's terminals, active drivers only for the problem filters.
 *   2.3 the yearly MVR review and Clearinghouse query fall due a year after the last one, and count in the filter.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/drivers-papers.integration.test.ts
 * Makes its own drivers (named "DPP ", terminals "DPP North" / "DPP South") and one load, and removes them and their audit rows afterwards; the fleet default is put back.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const TAG = "DPP ";
const NORTH = "DPP North";
const SOUTH = "DPP South";
const NOW = new Date("2026-11-23T18:00:00Z");
const at = (s: string) => new Date(`${s}T05:59:59.999Z`);
const day = (s: string) => new Date(`${s}T00:00:00Z`);

describe.skipIf(!run)("Drivers plan Phase 2: papers", () => {
  const ws = currentWorkspaceId();
  let savedNeed = "cdl";
  let loadId = "";
  const made: Record<string, string> = {};
  const good = { cdlExpiry: at("2028-01-31"), medicalCardExpiry: at("2028-01-31") };
  const driver = async (key: string, data: Record<string, unknown>) => {
    const d = await prisma.driver.create({ data: { workspaceId: ws, name: `${TAG}${key}`, terminal: NORTH, ...data } });
    made[key] = d.id;
  };
  const names = (rows: Array<{ name: string }>) => rows.map((r) => r.name.slice(TAG.length));
  const list = (q: Record<string, unknown>) => listDriversPage({ q: TAG.trim(), now: NOW, terminal: [NORTH], ...q }, ws);

  beforeAll(async () => {
    savedNeed = (await prisma.workspace.findUniqueOrThrow({ where: { id: ws }, select: { defaultLicenseNeed: true } })).defaultLicenseNeed;
    await prisma.workspace.update({ where: { id: ws }, data: { defaultLicenseNeed: "cdl" } });
    await driver("Lapsed", { ...good, medicalCardExpiry: at("2026-11-01") });
    await driver("Soon", { ...good, cdlExpiry: at("2026-12-01") });
    await driver("Missing", {});
    await driver("Van", { licenseNeed: "none" });
    await driver("Medical only", { licenseNeed: "medical", medicalCardExpiry: at("2027-06-30") });
    await driver("Out", { ...good, cdlExpiry: at("2026-10-01"), active: false });
    await driver("Mvr due", { ...good, mvrReviewedOn: day("2025-12-10") });
    await driver("Ch overdue", { ...good, clearinghouseQueriedOn: day("2025-11-01") });
    await driver("Ch van", { licenseNeed: "medical", medicalCardExpiry: at("2028-01-31"), clearinghouseQueriedOn: day("2025-11-01") });
    await driver("Insurance", { ...good, coiExpiresAt: at("2026-12-05") });
    await driver("Elsewhere", { ...good, cdlExpiry: at("2026-10-01"), terminal: SOUTH });
    loadId = (await prisma.load.create({ data: { workspaceId: ws, loadNumber: "DPP-1", status: "draft" } })).id;
  });

  afterAll(async () => {
    const ids = Object.values(made);
    await prisma.assignment.deleteMany({ where: { loadId } });
    // Audit rows are stamped with the test clock (NOW), not the wall clock: matched by this test's own ids and tag, and the fleet-default rows by their action at NOW.
    await prisma.auditEvent.deleteMany({ where: { workspaceId: ws, OR: [{ loadId }, { entityId: { in: ids } }, { summary: { startsWith: TAG } }, { action: "license_need_changed", createdAt: NOW }] } });
    await prisma.load.deleteMany({ where: { id: loadId } });
    await prisma.driver.deleteMany({ where: { id: { in: ids } } });
    await prisma.workspace.update({ where: { id: ws }, data: { defaultLicenseNeed: savedNeed } });
  });

  test("2.2 Lapsed or overdue: a lapsed card, an overdue Clearinghouse query for a CDL driver; never one taken out of service or outside the terminals", async () => {
    const got = await list({ papers: "lapsed" });
    expect(names(got.rows).sort()).toEqual(["Ch overdue", "Lapsed"]);
    expect(got.total).toBe(2);
    expect(got.papers).toBe("lapsed");
  });

  test("2.2 Within 30 days: a card, the insurance certificate, the MVR review; a medical-only driver's Clearinghouse date does not count", async () => {
    expect(names((await list({ papers: "soon" })).rows).sort()).toEqual(["Insurance", "Mvr due", "Soon"]);
  });

  test("2.1 Not on file: only the cards the driver needs, with the fleet default for a driver who has none of their own", async () => {
    expect(names((await list({ papers: "missing" })).rows)).toEqual(["Missing"]);
  });

  test("2.2 the papers sort: lapsed first, then not on file, then the soonest; the person's terminals still hold; drivers out of service last", async () => {
    const asc = names((await list({ sort: "papers" })).rows);
    // The medical card lapsed at the end of Oct 31; the Clearinghouse query fell due at the end of Nov 1 (a year after the last, Dallas time).
    expect(asc.slice(0, 3)).toEqual(["Lapsed", "Ch overdue", "Missing"]);
    expect(asc.slice(3, 6)).toEqual(["Soon", "Insurance", "Mvr due"]);
    expect(asc.at(-1)).toBe("Out");
    expect(asc).not.toContain("Elsewhere");
    // Paged in the same order.
    const p2 = await list({ sort: "papers", pageSize: 3, page: 2 });
    expect(names(p2.rows)).toEqual(["Soon", "Insurance", "Mvr due"]);
    expect(p2.total).toBe(asc.length);
    // Everyone, with no limit: the South driver is back.
    expect(names((await listDriversPage({ q: TAG.trim(), now: NOW, papers: "lapsed" }, ws)).rows).sort()).toEqual(["Ch overdue", "Elsewhere", "Lapsed"]);
  });

  test("2.1 assigning: a missing CDL date blocks a CDL driver; a driver who needs neither goes; the fleet default decides for a driver with no need of their own", async () => {
    const pay = { kind: "cpm" as const, rate: 0.6 };
    const refused = await assignDriver({ loadId, driverId: made.Missing!, pay, allowed: null }, NOW, ws).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: "driver_not_cleared", message: `${TAG}Missing: CDL date not on file.` });
    await assignDriver({ loadId, driverId: made.Van!, pay, allowed: null }, NOW, ws);
    expect((await prisma.assignment.findUniqueOrThrow({ where: { loadId } })).driverId).toBe(made.Van);
    await prisma.assignment.deleteMany({ where: { loadId } });

    // The admin sets the fleet to medical card only: the CDL date stops being asked for, the medical card still is.
    expect(await setFleetLicenseNeed("medical", NOW, ws)).toEqual({ ok: true, changed: true });
    expect(await fleetLicenseNeed(ws)).toBe("medical");
    expect(await prisma.auditEvent.count({ where: { workspaceId: ws, action: "license_need_changed", createdAt: NOW } })).toBe(1);
    const still = await assignDriver({ loadId, driverId: made.Missing!, pay, allowed: null }, NOW, ws).catch((e: unknown) => e);
    expect(still).toMatchObject({ code: "driver_not_cleared", message: `${TAG}Missing: Medical card date not on file.` });
    expect(await setFleetLicenseNeed("none", NOW, ws)).toEqual({ ok: true, changed: true });
    await assignDriver({ loadId, driverId: made.Missing!, pay, allowed: null }, NOW, ws);
    expect(await setFleetLicenseNeed("bogus", NOW, ws)).toMatchObject({ ok: false });
    expect(await setFleetLicenseNeed("none", NOW, ws)).toEqual({ ok: true, changed: false });
  });

  test("2.1 the database refuses a need that is not cdl, medical or none", async () => {
    await expect(prisma.driver.update({ where: { id: made.Van! }, data: { licenseNeed: "hazmat" } })).rejects.toThrow();
    await expect(prisma.workspace.update({ where: { id: ws }, data: { defaultLicenseNeed: "" } })).rejects.toThrow();
  });
});
