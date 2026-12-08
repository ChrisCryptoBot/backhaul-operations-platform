import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { hashInviteCode } from "@/lib/driver-link";
import { endDriverLinkFromDesk, driverLinkView, issueDriverInvite } from "@/server/bridge/links";
import { memoryTransport } from "@/server/bridge/transport";
import { vetDriverCarrier } from "@/server/partners/vetting";
import { listDriverAudit, recordAudit } from "@/server/tl/audit";
import { saveDriver } from "@/server/tl/fleet";
import { previewImport } from "@/server/tl/import";
import { setDriverCode, setDriversHome } from "@/server/tl/terminal-list";
import { resolvedWorkerType } from "@/server/tl/worker-type";
import { currentWorkspaceId } from "@/server/tl/workspace";

/**
 * Drivers plan Phase 3: who can change which driver, and who sees what money.
 *   3.1 someone limited to Dallas changes only Dallas drivers, puts drivers only in their terminals, hands out only trucks based there (or nowhere), and imports only Dallas rows.
 *   3.2 the driver form takes its terminal from the list and never adds one.
 *   3.3 a driver's history is theirs by id ("Alex" never shows "Alex Rivera"), and the money in it only for someone with billing details.
 *   3.4 the page's link kind and worker type are the claimed link's, as payroll reads them, never a newer waiting code's.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/drivers-fence.integration.test.ts
 * Makes its own terminals ("DRF Dallas", "DRF Fort Worth", "DRF Houston"), trucks, drivers (named "DRF "), codes and audit rows, and removes them afterwards.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const TAG = "DRF ";
const DAL = "DRF Dallas";
const FTW = "DRF Fort Worth";
const HOU = "DRF Houston";
const DALLAS = [DAL, FTW];
const NOW = new Date("2026-11-23T18:00:00Z");
const cards = { cdlExpiry: new Date("2031-01-31"), medicalCardExpiry: new Date("2031-01-31") };

describe.skipIf(!run)("Drivers plan Phase 3: the terminal fence and money privacy", () => {
  const ws = currentWorkspaceId();
  const drivers: string[] = [];
  const trucks: string[] = [];
  const terminals: string[] = [];
  const ids: Record<string, string> = {};
  const driver = async (key: string, data: Record<string, unknown> = {}) => {
    const d = await prisma.driver.create({ data: { workspaceId: ws, name: `${TAG}${key}`, ...cards, ...data } });
    drivers.push(d.id);
    ids[key] = d.id;
    return d.id;
  };
  const truck = async (key: string, terminal: string | null) => {
    const v = await prisma.vehicle.create({ data: { workspaceId: ws, name: `${TAG}${key}`, terminal } as never });
    trucks.push(v.id);
    return v.id;
  };
  const form = (key: string, over: Record<string, unknown> = {}) => ({ name: `${TAG}${key}`, cdlExpiry: "2031-01-31", medicalCardExpiry: "2031-01-31", ...over });

  beforeAll(async () => {
    for (const name of [DAL, FTW, HOU]) terminals.push((await prisma.terminal.create({ data: { workspaceId: ws, name } })).id);
    await driver("Dal", { terminal: DAL });
    await driver("Hou", { terminal: HOU });
    await driver("Nowhere", { terminal: null });
    ids.truckDal = await truck("Dal truck", DAL);
    ids.truckHou = await truck("Hou truck", HOU);
    ids.truckNone = await truck("Spare truck", null);
  });

  afterAll(async () => {
    const all = [...drivers, ...(await prisma.driver.findMany({ where: { workspaceId: ws, name: { startsWith: TAG } }, select: { id: true } })).map((d) => d.id)];
    await prisma.driverLinkInvite.deleteMany({ where: { driverId: { in: all } } });
    await prisma.auditEvent.deleteMany({ where: { workspaceId: ws, OR: [{ entityId: { in: [...all, ...terminals] } }, { summary: { startsWith: TAG } }, { summary: { contains: "DRF " } }] } });
    await prisma.driver.deleteMany({ where: { id: { in: all } } });
    await prisma.vehicle.deleteMany({ where: { id: { in: trucks } } });
    await prisma.terminal.deleteMany({ where: { workspaceId: ws, name: { startsWith: TAG } } });
  });

  test("3.1 the roster: a Dallas-limited person moves only their drivers, only to their terminals, and cannot take the terminal away", async () => {
    expect(await setDriversHome([ids.Dal!], FTW, NOW, ws, DALLAS)).toEqual({ ok: true });
    expect((await prisma.driver.findUniqueOrThrow({ where: { id: ids.Dal! } })).terminal).toBe(FTW);
    expect(await setDriversHome([ids.Dal!], HOU, NOW, ws, DALLAS)).toMatchObject({ ok: false, error: expect.stringContaining("outside the terminals you work") });
    expect(await setDriversHome([ids.Dal!], null, NOW, ws, DALLAS)).toMatchObject({ ok: false, error: expect.stringContaining("Pick one of your terminals") });
    expect(await setDriversHome([ids.Hou!], DAL, NOW, ws, DALLAS)).toMatchObject({ ok: false, error: "One of those drivers is not on this desk." });
    expect(await setDriversHome([ids.Dal!], DAL, NOW, ws, DALLAS)).toEqual({ ok: true });
    // Codes: theirs only. An admin (no limit) reaches everyone.
    expect(await setDriverCode(ids.Hou!, "DRFH1", NOW, ws, DALLAS)).toMatchObject({ ok: false, error: "That driver does not exist." });
    expect(await setDriverCode(ids.Dal!, "DRFD1", NOW, ws, DALLAS)).toMatchObject({ ok: true });
    expect(await setDriverCode(ids.Hou!, "DRFH1", NOW, ws, null)).toMatchObject({ ok: true });
  });

  test("3.1 the phone link and the carrier check: only a driver inside the person's terminals", async () => {
    const t = memoryTransport();
    expect(await issueDriverInvite(t, { driverId: ids.Hou!, role: "company", now: NOW, workspaceId: ws, allowed: DALLAS })).toEqual({ ok: false, error: "That driver is not in this fleet." });
    expect(await endDriverLinkFromDesk(t, { driverId: ids.Hou!, now: NOW, workspaceId: ws, allowed: DALLAS })).toEqual({ ok: false, error: "That driver is not in this fleet." });
    expect(await issueDriverInvite(t, { driverId: ids.Dal!, role: "company", now: NOW, workspaceId: ws, allowed: DALLAS })).toMatchObject({ ok: true });
    expect(await vetDriverCarrier(ids.Hou!, NOW, ws, DALLAS)).toEqual({ ok: false, error: "That driver does not exist." });
    // Inside the fence the check goes on to ask for the carrier's numbers.
    expect(await vetDriverCarrier(ids.Dal!, NOW, ws, DALLAS)).toEqual({ ok: false, error: "Add the carrier's MC or DOT number first." });
  });

  test("3.1 the driver form: a limited person adds and keeps drivers in their terminals and hands out only trucks based there or nowhere", async () => {
    expect(await saveDriver(form("Blank", { terminal: "" }), null, NOW, { allowed: DALLAS })).toMatchObject({ ok: false, errors: { terminal: expect.stringContaining("Pick one of your terminals") } });
    expect(await saveDriver(form("South", { terminal: HOU }), null, NOW, { allowed: DALLAS })).toMatchObject({ ok: false, errors: { terminal: expect.stringContaining("outside the terminals you work") } });
    const added = await saveDriver(form("New", { terminal: "drf dallas" }), null, NOW, { allowed: DALLAS });
    expect(added).toMatchObject({ ok: true });
    if (!added.ok) return;
    drivers.push(added.id);
    // The list's spelling, and the add is the driver's own history.
    expect((await prisma.driver.findUniqueOrThrow({ where: { id: added.id } })).terminal).toBe(DAL);
    expect(await prisma.auditEvent.count({ where: { workspaceId: ws, entityId: added.id, action: "driver_added" } })).toBe(1);
    expect(await saveDriver(form("New", { terminal: DAL, assignedVehicleId: ids.truckHou }), added.id, NOW, { allowed: DALLAS })).toMatchObject({ ok: false, errors: { assignedVehicleId: expect.stringContaining("outside the terminals you work") } });
    expect(await saveDriver(form("New", { terminal: DAL, assignedVehicleId: ids.truckNone }), added.id, NOW, { allowed: DALLAS })).toMatchObject({ ok: true, changed: true });
    expect(await saveDriver(form("New", { terminal: DAL, assignedVehicleId: ids.truckDal }), added.id, NOW, { allowed: DALLAS })).toMatchObject({ ok: true, changed: true });
    // A Houston driver is not there for them; an admin gives anyone a Houston truck.
    expect(await saveDriver(form("Hou", { terminal: HOU }), ids.Hou!, NOW, { allowed: DALLAS })).toMatchObject({ ok: false, error: "That driver does not exist." });
    expect(await saveDriver(form("Hou", { terminal: HOU, assignedVehicleId: ids.truckHou }), ids.Hou!, NOW, { allowed: null })).toMatchObject({ ok: true });
  });

  test("3.2 the driver form takes its terminal from the list: a new name is refused and no terminal is made", async () => {
    expect(await saveDriver(form("Typo", { terminal: "DRF Dalas" }), null, NOW, { allowed: null })).toMatchObject({ ok: false, errors: { terminal: "That terminal is not on the list. An admin adds terminals in Settings." } });
    expect(await prisma.terminal.count({ where: { workspaceId: ws, name: "DRF Dalas" } })).toBe(0);
    // A driver at a terminal since retired keeps it while it is not changed.
    await prisma.terminal.update({ where: { id: terminals[1]! }, data: { archivedAt: NOW } });
    const at = await driver("Retired", { terminal: FTW });
    expect(await saveDriver(form("Retired", { terminal: FTW, phone: "(214) 555-0199" }), at, NOW, { allowed: null })).toMatchObject({ ok: true, changed: true });
    expect(await saveDriver(form("Fresh", { terminal: FTW }), null, NOW, { allowed: null })).toMatchObject({ ok: false, errors: { terminal: expect.any(String) } });
    await prisma.terminal.update({ where: { id: terminals[1]! }, data: { archivedAt: null } });
  });

  test("3.1 the import: Houston rows and Houston trucks are problem rows for a Dallas-limited person; blank terminals too; the Dallas row is ready", async () => {
    const csv = ["Name,Phone,Terminal,Truck", `${TAG}Imp Dal,214-555-0101,${DAL},${TAG}Dal truck`, `${TAG}Imp Hou,713-555-0102,${HOU},`, `${TAG}Imp Truck,214-555-0103,${DAL},${TAG}Hou truck`, `${TAG}Imp Blank,214-555-0104,,`].join("\n");
    const limited = await previewImport("drivers", csv, ws, { allowed: DALLAS });
    expect(limited).toMatchObject({ ok: true, ready: 1, problemCount: 3 });
    if (!limited.ok) return;
    const text = JSON.stringify(limited.problems);
    expect(text).toContain("outside the terminals you work");
    expect(text).toContain(`${TAG}Hou truck is based outside the terminals you work`);
    expect(text).toContain("Pick one of your terminals");
    // An admin's preview of the same file: everything is ready.
    expect(await previewImport("drivers", csv, ws, { allowed: null })).toMatchObject({ ok: true, ready: 4, problemCount: 0 });
  });

  test("3.3 history by id: \"Alex\" never shows \"Alex Rivera\"'s, older rows match by the exact name, and the money is only the billing office's", async () => {
    const alex = await driver("Alex", { terminal: DAL });
    const rivera = await driver("Alex Rivera", { terminal: DAL });
    const at = (m: number) => new Date(NOW.getTime() - m * 60_000);
    // Written before driver events carried an id.
    await recordAudit({ entity: "fleet", action: "driver_changed", summary: `${TAG}Alex: changed phone`, at: at(50), workspaceId: ws });
    await recordAudit({ entity: "fleet", action: "driver_changed", summary: `${TAG}Alex Rivera: changed phone`, at: at(49), workspaceId: ws });
    await recordAudit({ entity: "fleet", action: "driver_home_set", summary: `${TAG}Alex's old home set`, at: at(48), workspaceId: ws });
    // With an id: a money event, a change that named the usual pay, one that was only the usual pay, a deactivation with its lease.
    await recordAudit({ entity: "fleet", entityId: alex, action: "deduction_added", summary: `${TAG}Alex: truck lease deduction "Lease" added, $250.00 a statement`, at: at(40), workspaceId: ws });
    await recordAudit({ entity: "fleet", entityId: alex, action: "driver_changed", summary: `${TAG}Alex: changed usual pay, phone`, before: { "Usual pay": "$0.50 a mile" }, after: { "Usual pay": "$0.55 a mile" }, at: at(30), workspaceId: ws });
    await recordAudit({ entity: "fleet", entityId: alex, action: "driver_changed", summary: `${TAG}Alex: changed usual pay`, before: { "Usual pay": "$0.55 a mile" }, after: { "Usual pay": "$0.60 a mile" }, at: at(20), workspaceId: ws });
    await recordAudit({ entity: "fleet", entityId: alex, action: "driver_deactivated", summary: `${TAG}Alex taken out of service, lease ended 2026-11-01: escrow due back by 2026-12-16`, at: at(10), workspaceId: ws });

    const billing = await listDriverAudit(alex, `${TAG}Alex`, { seesPay: true, limit: 20 }, ws);
    expect(billing.map((e) => e.action)).toEqual(["driver_deactivated", "driver_changed", "driver_changed", "deduction_added", "driver_home_set", "driver_changed"]);
    expect(billing.some((e) => e.summary.includes("Rivera"))).toBe(false);

    const dispatcher = await listDriverAudit(alex, `${TAG}Alex`, { seesPay: false, limit: 20 }, ws);
    expect(dispatcher.map((e) => e.summary)).toEqual([`${TAG}Alex taken out of service`, `${TAG}Alex: changed phone`, `${TAG}Alex's old home set`, `${TAG}Alex: changed phone`]);
    expect(JSON.stringify(dispatcher)).not.toContain("$");
    // The limit counts what is shown.
    expect((await listDriverAudit(alex, `${TAG}Alex`, { seesPay: false, limit: 2 }, ws)).length).toBe(2);

    expect((await listDriverAudit(rivera, `${TAG}Alex Rivera`, { seesPay: true, limit: 20 }, ws)).map((e) => e.summary)).toEqual([`${TAG}Alex Rivera: changed phone`]);
    // A name with regex characters matches only itself.
    const dotted = await driver("A.J. (Jr)", { terminal: DAL });
    await recordAudit({ entity: "fleet", action: "driver_changed", summary: `${TAG}A.J. (Jr): changed email`, at: at(5), workspaceId: ws });
    await recordAudit({ entity: "fleet", action: "driver_changed", summary: `${TAG}AxJx (Jr): changed email`, at: at(4), workspaceId: ws });
    expect((await listDriverAudit(dotted, `${TAG}A.J. (Jr)`, { seesPay: true }, ws)).map((e) => e.summary)).toEqual([`${TAG}A.J. (Jr): changed email`]);
  });

  test("3.4 a linked driver's page reads the claimed link's kind and payroll's worker type, not a newer waiting code's", async () => {
    const id = await driver("Linked", { terminal: DAL, phoneUserId: "user_drf_linked", payArrangement: null });
    await prisma.driverLinkInvite.create({ data: { workspaceId: ws, driverId: id, codeHash: hashInviteCode("DRFCLAIMED1"), driverRole: "company", expiresAt: new Date(NOW.getTime() + 86_400_000), claimedAt: new Date(NOW.getTime() - 3_600_000), claimedBy: "user_drf_linked", createdAt: new Date(NOW.getTime() - 7_200_000) } });
    await prisma.driverLinkInvite.create({ data: { workspaceId: ws, driverId: id, codeHash: hashInviteCode("DRFWAITING1"), driverRole: "owner_op_leased", expiresAt: new Date(Date.now() + 86_400_000), createdAt: new Date() } });
    const view = await driverLinkView(id, { workspaceId: ws, now: NOW });
    expect(view).toMatchObject({ state: { kind: "linked" }, role: "company", claimedRole: "company" });
    expect(await resolvedWorkerType(ws, id)).toBe("employee");

    // Not linked, a waiting code: its kind is only that code's, and nothing is claimed.
    const waiting = await driver("Waiting", { terminal: DAL });
    await prisma.driverLinkInvite.create({ data: { workspaceId: ws, driverId: waiting, codeHash: hashInviteCode("DRFWAITING2"), driverRole: "owner_op_leased", expiresAt: new Date(Date.now() + 86_400_000) } });
    expect(await driverLinkView(waiting, { workspaceId: ws })).toMatchObject({ state: { kind: "pending" }, role: "owner_op_leased", claimedRole: null });
  });
});
