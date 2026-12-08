import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { CHANGED_SINCE_OPENED, driverFormFingerprint, driverTaxFingerprint, saveDriver, saveDriverTax, setDriverActive } from "@/server/tl/fleet";
import { setDriverCode } from "@/server/tl/terminal-list";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { endOfCentralDay } from "@/lib/fleet-forms";

/**
 * Drivers plan Phase 4: saves that cannot overwrite each other or race their own checks.
 *   4.1 the driver form and the tax form carry what they opened with; a save under the row lock refuses one that no longer matches (Chris: refused, typing kept), and a write to other
 *       fields (ELD, payroll, vetting) makes no false conflict; deactivation reads the open loads under the same lock.
 *   4.2 two saves taking one driver code at once: one wins, the other is told in words.
 *   4.3 taking a driver out of service needs a reason (Chris: required), written on the audit row.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/drivers-saves.integration.test.ts
 * Makes its own drivers (named "DSV ") and one load, and removes them and their audit rows afterwards.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const TAG = "DSV ";
const NOW = new Date("2026-11-23T18:00:00Z");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const form = (name: string, over: Record<string, unknown> = {}) => ({ name: `${TAG}${name}`, cdlExpiry: "2031-01-31", medicalCardExpiry: "2031-01-31", payKind: "cpm", payRate: "0.6", ...over });

describe.skipIf(!run)("Drivers plan Phase 4: saves", () => {
  const ws = currentWorkspaceId();
  const made: string[] = [];
  let loadId = "";
  const driver = async (name: string, data: Record<string, unknown> = {}) => {
    const d = await prisma.driver.create({ data: { workspaceId: ws, name: `${TAG}${name}`, cdlExpiry: endOfCentralDay("2031-01-31"), medicalCardExpiry: endOfCentralDay("2031-01-31"), defaultPayKind: "cpm", defaultPayRate: 0.6, ...data } });
    made.push(d.id);
    return d;
  };

  beforeAll(async () => {
    loadId = (await prisma.load.create({ data: { workspaceId: ws, loadNumber: "DSV-1", status: "accepted" } })).id;
  });

  afterAll(async () => {
    await prisma.assignment.deleteMany({ where: { loadId } });
    await prisma.auditEvent.deleteMany({ where: { workspaceId: ws, OR: [{ entityId: { in: made } }, { loadId }, { summary: { startsWith: TAG } }] } });
    await prisma.load.deleteMany({ where: { id: loadId } });
    await prisma.driver.deleteMany({ where: { id: { in: made } } });
  });

  test("4.1 two saves from one opening: the first is kept, the second is refused", async () => {
    const d = await driver("Twice");
    const fingerprint = driverFormFingerprint(d, true);
    expect(await saveDriver(form("Twice", { phone: "(214) 555-0001", fingerprint }), d.id, NOW, { canPayout: true, allowed: null })).toMatchObject({ ok: true, changed: true });
    expect(await saveDriver(form("Twice", { phone: "(214) 555-0002", fingerprint }), d.id, NOW, { canPayout: true, allowed: null })).toEqual({ ok: false, error: CHANGED_SINCE_OPENED });
    expect((await prisma.driver.findUniqueOrThrow({ where: { id: d.id } })).phone).toBe("(214) 555-0001");
    // Reopened, it saves.
    const reopened = driverFormFingerprint(await prisma.driver.findUniqueOrThrow({ where: { id: d.id } }), true);
    expect(await saveDriver(form("Twice", { phone: "(214) 555-0002", fingerprint: reopened }), d.id, NOW, { canPayout: true, allowed: null })).toMatchObject({ ok: true, changed: true });
  });

  test("4.1 an ELD, payroll or vetting write between opening and saving is not a conflict", async () => {
    const d = await driver("Elsewhere");
    const fingerprint = driverFormFingerprint(d, true);
    await prisma.driver.update({ where: { id: d.id }, data: { vetStatus: "clear", vetCheckedAt: NOW, payrollEmployeeId: "DSV-PR-1", phoneUserId: "user_dsv_elsewhere" } });
    expect(await saveDriver(form("Elsewhere", { email: "dsv@example.test", fingerprint }), d.id, NOW, { canPayout: true, allowed: null })).toMatchObject({ ok: true, changed: true });
  });

  test("4.1 someone who may not see pay: their form's fingerprint has no pay, a pay change by the billing office is not theirs to conflict with, and the pay on file stays", async () => {
    const d = await driver("No pay");
    const fingerprint = driverFormFingerprint(d, false);
    await prisma.driver.update({ where: { id: d.id }, data: { defaultPayRate: 0.65 } });
    // Whatever pay the browser sends, none is written.
    expect(await saveDriver(form("No pay", { phone: "(214) 555-0003", payKind: "flat", payRate: "9999", fingerprint }), d.id, NOW, { keepPay: true, allowed: null })).toMatchObject({ ok: true, changed: true });
    const after = await prisma.driver.findUniqueOrThrow({ where: { id: d.id } });
    expect([after.phone, after.defaultPayKind, Number(after.defaultPayRate)]).toEqual(["(214) 555-0003", "cpm", 0.65]);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: ws, entityId: d.id, action: "driver_changed" } });
    expect(audit.summary).toBe(`${TAG}No pay: changed phone`);
  });

  test("4.1 the payroll and tax form: the same, over its own fields", async () => {
    const d = await driver("Tax");
    const fingerprint = driverTaxFingerprint(d);
    const tax = { payrollEmployeeId: "", taxClassification: "individual_sole_prop", legalName: `${TAG}Tax Legal`, tinType: "ssn", tinLast4: "1234", tinStatus: "collected", taxAddressLine1: "1 Main St", taxAddressLine2: "", taxCity: "Dallas", taxState: "TX", taxZip: "75201" };
    expect(await saveDriverTax({ ...tax, fingerprint }, d.id, NOW, ws, null)).toMatchObject({ ok: true, changed: true });
    expect(await saveDriverTax({ ...tax, taxCity: "Plano", fingerprint }, d.id, NOW, ws, null)).toEqual({ ok: false, error: CHANGED_SINCE_OPENED });
    // A driver form save is not a tax conflict.
    const now = await prisma.driver.findUniqueOrThrow({ where: { id: d.id } });
    await prisma.driver.update({ where: { id: d.id }, data: { phone: "(214) 555-0004" } });
    expect(await saveDriverTax({ ...tax, taxCity: "Plano", fingerprint: driverTaxFingerprint(now) }, d.id, NOW, ws, null)).toMatchObject({ ok: true, changed: true });
  });

  test("4.3 taking a driver out of service asks why, and the audit row keeps it; bringing them back does not ask", async () => {
    const d = await driver("Reason");
    expect(await setDriverActive(d.id, false, NOW, { allowed: null, workspaceId: ws })).toMatchObject({ ok: false, code: "reason" });
    expect(await setDriverActive(d.id, false, NOW, { allowed: null, workspaceId: ws, reason: "  " })).toMatchObject({ ok: false, code: "reason" });
    expect(await setDriverActive(d.id, false, NOW, { allowed: null, workspaceId: ws, reason: "Took a local job" })).toEqual({ ok: true });
    expect((await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: ws, entityId: d.id, action: "driver_deactivated" } })).reason).toBe("Took a local job");
    expect(await setDriverActive(d.id, true, NOW, { allowed: null, workspaceId: ws })).toEqual({ ok: true });
  });

  test("4.1 a load assigned while the deactivation waits for the row is seen: the driver stays in service", async () => {
    const d = await driver("Race");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // Someone assigning a load holds the driver's row.
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`select id from drivers where id = ${d.id} for update`;
        await tx.assignment.create({ data: { loadId, driverId: d.id, payKind: "cpm", payRate: 0.6, status: "accepted" } as never });
        await gate;
      },
      { timeout: 15_000 }
    );
    await wait(150);
    const deactivating = setDriverActive(d.id, false, NOW, { allowed: null, workspaceId: ws, reason: "Left" });
    await wait(300);
    release();
    await holder;
    expect(await deactivating).toMatchObject({ ok: false, error: expect.stringContaining("DSV-1") });
    expect((await prisma.driver.findUniqueOrThrow({ where: { id: d.id } })).active).toBe(true);
  });

  test("4.2 two drivers given one code at once: one has it, the other is told", async () => {
    const a = await driver("Code A");
    const b = await driver("Code B");
    const [x, y] = await Promise.all([setDriverCode(a.id, "DSVX9", NOW, ws, null), setDriverCode(b.id, "DSVX9", NOW, ws, null)]);
    const outs = [x, y];
    expect(outs.filter((o) => o.ok)).toHaveLength(1);
    expect(outs.find((o) => !o.ok)).toMatchObject({ ok: false, error: expect.stringMatching(/DSVX9 (was just given to another driver|is already)/) });
    expect(await prisma.driver.count({ where: { workspaceId: ws, code: "DSVX9" } })).toBe(1);
  });
});
