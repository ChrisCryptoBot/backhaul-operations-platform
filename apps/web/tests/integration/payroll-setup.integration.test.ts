import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { listPayroll } from "@/server/partners/payroll";
import { saveDriver, saveDriverTax } from "@/server/tl/fleet";
import { contractor1099 } from "@/server/tl/form1099";
import { commitImport, previewImport } from "@/server/tl/import";
import { markSettlementPaid } from "@/server/tl/settlement";
import { resolvedWorkerTypes } from "@/server/tl/worker-type";

/**
 * Payroll plan Phase 2: one classification, frozen on the statement; payroll setup is the billing office's.
 *   - The pay arrangement is the only classification (company -> employee, contractor -> contractor, blank -> phone link, then the workspace default).
 *   - The driver form no longer writes a payroll id; after a driver's first finalized statement only payout changes how they are paid.
 *   - The payroll and tax save is held to the person's terminals, refuses a payroll id another driver has, and refuses a change while a statement is with payroll.
 *   - The 1099 counts a statement by the worker type frozen on it, not by the driver's setting now.
 *   - A company driver's statement is recorded paid only through payroll, with a reference.
 *   - The driver import reads Pay arrangement loosely and takes payroll ids only from payout.
 *   - The payroll page names drivers with a statement waiting and no payroll id.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/payroll-setup.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "pay-setup-w";
// saveDriver works in the request's workspace, which is the demo workspace with sign-in off.
const DEMO = "demo-workspace";
const TAG = "PS2 ";
const NOW = new Date("2027-02-10T18:00:00Z");

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.driverLinkInvite.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
  const demoDrivers = (await prisma.driver.findMany({ where: { workspaceId: DEMO, name: { startsWith: TAG } }, select: { id: true } })).map((d) => d.id);
  await prisma.settlementLine.deleteMany({ where: { settlement: { driverId: { in: demoDrivers } } } });
  await prisma.settlement.deleteMany({ where: { driverId: { in: demoDrivers } } });
  await prisma.auditEvent.deleteMany({ where: { workspaceId: DEMO, summary: { startsWith: TAG } } });
  await prisma.driver.deleteMany({ where: { id: { in: demoDrivers } } });
}

let n = 0;
const statement = (driverId: string, data: { workspaceId?: string; workerType?: string | null; paidAt?: Date | null; payrollSentAt?: Date | null; payrollReference?: string | null; total?: number } = {}) => {
  n += 1;
  const total = data.total ?? 1000;
  const ws = data.workspaceId ?? W;
  return prisma.settlement.create({
    data: {
      workspaceId: ws,
      driverId,
      number: `ST-PS-${n}`,
      status: "final",
      periodStart: new Date("2026-06-01"),
      periodEnd: new Date("2026-06-07"),
      total,
      finalizedAt: new Date("2026-06-08T12:00:00Z"),
      workerType: data.workerType ?? null,
      paidAt: data.paidAt ?? null,
      payrollSentAt: data.payrollSentAt ?? null,
      payrollReference: data.payrollReference ?? null,
      lineRows: { create: [{ workspaceId: ws, sort: 1, kind: "load", label: "Load", amount: total }] }
    }
  });
};

describe.skipIf(!run)("payroll setup and one classification (Payroll plan Phase 2)", () => {
  const id: Record<string, string> = {};
  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "Payroll setup desk", plan: "enterprise", defaultPayArrangement: "company" } });
    const mk = async (name: string, data: Record<string, unknown>) => (id[name] = (await prisma.driver.create({ data: { workspaceId: W, name, ...data } })).id);
    await mk("Ann Contractor", { payArrangement: "contractor", terminal: "Dallas", payrollEmployeeId: "GUS-ANN" });
    await mk("Cal Company", { payArrangement: "company", terminal: "Dallas" });
    await mk("Lee Linked", { terminal: "Dallas" });
    await mk("Dee Default", { terminal: "Memphis" });
    await prisma.driverLinkInvite.create({ data: { workspaceId: W, driverId: id["Lee Linked"]!, driverRole: "owner_op_leased", codeHash: `ps2-${Date.now()}`, expiresAt: new Date("2027-12-31"), claimedAt: new Date("2026-01-02") } });
  });
  afterAll(wipe);

  test("the pay arrangement is the one classification: explicit, then a claimed owner-operator link, then the workspace default", async () => {
    const types = await resolvedWorkerTypes(W, Object.values(id));
    expect(types.get(id["Ann Contractor"]!)).toBe("contractor");
    expect(types.get(id["Cal Company"]!)).toBe("employee");
    expect(types.get(id["Lee Linked"]!)).toBe("contractor");
    expect(types.get(id["Dee Default"]!)).toBe("employee");
  });

  test("the 1099 counts by the worker type frozen on the statement: a contractor reclassified later keeps last year's pay", async () => {
    await statement(id["Ann Contractor"]!, { workerType: "contractor", paidAt: new Date("2026-06-10T17:00:00Z"), total: 2500 });
    // Paid as an employee, though the driver is a contractor now: not on the 1099.
    await statement(id["Ann Contractor"]!, { workerType: "employee", paidAt: new Date("2026-07-10T17:00:00Z"), total: 900 });
    // From before the column (NULL): goes by the driver's resolved arrangement (Lee is a contractor by the phone link).
    await statement(id["Lee Linked"]!, { workerType: null, paidAt: new Date("2026-06-10T17:00:00Z"), total: 400 });
    await prisma.driver.update({ where: { id: id["Ann Contractor"]! }, data: { payArrangement: "company" } });
    const r = await contractor1099(2026, {}, W);
    const ann = r.rows.find((x) => x.driverId === id["Ann Contractor"]);
    expect(ann).toMatchObject({ gross: 2500, statements: 1 });
    expect(r.rows.find((x) => x.driverId === id["Lee Linked"])).toMatchObject({ gross: 400 });
    expect(r.rows.find((x) => x.driverId === id["Cal Company"])).toBeUndefined();
    await prisma.driver.update({ where: { id: id["Ann Contractor"]! }, data: { payArrangement: "contractor" } });
  });

  test("payroll and tax save: the terminal fence, one payroll id per worker, no change while a statement is with payroll", async () => {
    // Limited to Memphis: a Dallas driver reads as not there.
    expect(await saveDriverTax({ payrollEmployeeId: "GUS-CAL" }, id["Cal Company"]!, NOW, W, "Memphis")).toEqual({ ok: false, error: "That driver does not exist." });
    expect(await saveDriverTax({ payrollEmployeeId: "GUS-CAL" }, id["Cal Company"]!, NOW, W, "Dallas")).toMatchObject({ ok: true, changed: true });
    expect((await prisma.driver.findUniqueOrThrow({ where: { id: id["Cal Company"]! } })).payrollEmployeeId).toBe("GUS-CAL");
    // Another driver's id.
    expect(await saveDriverTax({ payrollEmployeeId: "GUS-ANN" }, id["Dee Default"]!, NOW, W, null)).toMatchObject({ ok: false, errors: { payrollEmployeeId: expect.stringContaining("Ann Contractor") } });
    // The database refuses it too (the partial unique index), whatever the screen did.
    await expect(prisma.driver.update({ where: { id: id["Dee Default"]! }, data: { payrollEmployeeId: "GUS-ANN" } })).rejects.toThrow();
    // A statement with payroll under the current id: the id stays until payroll has paid or refused it.
    const sent = await statement(id["Cal Company"]!, { workerType: "employee", payrollSentAt: NOW, payrollReference: "GUS-RUN-1" });
    expect(await saveDriverTax({ payrollEmployeeId: "GUS-CAL-2" }, id["Cal Company"]!, NOW, W, null)).toMatchObject({ ok: false, errors: { payrollEmployeeId: expect.stringContaining(sent.number) } });
    // Other tax fields still save while it is with payroll.
    expect(await saveDriverTax({ payrollEmployeeId: "GUS-CAL", legalName: "Cal Company Jr" }, id["Cal Company"]!, NOW, W, null)).toMatchObject({ ok: true, changed: true });
    const audit = await prisma.auditEvent.findFirst({ where: { workspaceId: W, action: "driver_tax_changed", summary: { contains: "payroll id" } } });
    expect(audit?.after).toMatchObject({ "Payroll id": "GUS-CAL" });
  });

  test("a company driver's statement is recorded paid only through payroll, with its reference", async () => {
    const s = await statement(id["Cal Company"]!, { workerType: "employee" });
    expect(await markSettlementPaid(s.id, { paidOn: "2027-02-10", method: "check" }, NOW, W, null)).toMatchObject({ ok: false, errors: { method: expect.stringContaining("company driver (W-2)") } });
    expect(await markSettlementPaid(s.id, { paidOn: "2027-02-10", method: "payroll_outside" }, NOW, W, null)).toMatchObject({ ok: false, errors: { reference: expect.any(String) } });
    expect(await markSettlementPaid(s.id, { paidOn: "2027-02-10", method: "payroll_outside", reference: "ADP-0210" }, NOW, W, null)).toMatchObject({ ok: true });
    expect(await prisma.settlement.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ paidMethod: "payroll_outside", payrollReference: "ADP-0210", payrollSentAt: null });
    // A contractor may still be paid by check.
    const c = await statement(id["Ann Contractor"]!, { workerType: "contractor" });
    expect(await markSettlementPaid(c.id, { paidOn: "2027-02-10", method: "check" }, NOW, W, null)).toMatchObject({ ok: true });
  });

  test("the payroll page names drivers with a statement waiting and no payroll id", async () => {
    await statement(id["Dee Default"]!, { workerType: "employee" });
    const p = await listPayroll({ now: NOW }, W);
    expect(p.notSetUp.drivers.map((d) => d.id)).toContain(id["Dee Default"]);
    expect(p.notSetUp.drivers.map((d) => d.id)).not.toContain(id["Ann Contractor"]);
    // Held to the terminal filter like the rest of the page.
    expect((await listPayroll({ now: NOW, terminal: "Dallas" }, W)).notSetUp.drivers.map((d) => d.id)).not.toContain(id["Dee Default"]);
  });

  test("import: Pay arrangement read loosely; payroll ids only from payout, never a copy", async () => {
    const file = ["Name,Pay arrangement,Payroll id", "PS2 Imp One,1099,GUS-IMP-1", "PS2 Imp Two,W-2,", "PS2 Imp Three,owner operator,GUS-ANN", "PS2 Imp Four,contractor,GUS-IMP-1"].join("\n");
    const asDispatcher = await previewImport("drivers", file, W);
    expect(asDispatcher).toMatchObject({ ok: true, ready: 1 });
    if (asDispatcher.ok) expect(asDispatcher.problems.flatMap((p) => p.errors).join(" ")).toContain("only Accounting or Admin");
    const out = await commitImport("drivers", file, "people.csv", NOW, W, { canSetPayrollId: true });
    expect(out).toMatchObject({ ok: true, created: 2, skipped: 2 });
    const made = await prisma.driver.findMany({ where: { workspaceId: W, name: { startsWith: "PS2 Imp" } }, orderBy: { name: "asc" } });
    expect(made.map((d) => [d.name, d.payArrangement, d.payrollEmployeeId])).toEqual([
      ["PS2 Imp One", "contractor", "GUS-IMP-1"],
      ["PS2 Imp Two", "company", null]
    ]);
  });

  test("the driver form never writes a payroll id, and after a finalized statement only payout changes how a driver is paid", async () => {
    const d = await prisma.driver.create({ data: { workspaceId: DEMO, name: `${TAG}Form Driver`, payArrangement: "contractor", payrollEmployeeId: "PS2-FORM-1" } });
    // A dispatcher's save carrying a payroll id (an old form, a hand-made post) leaves it alone.
    expect(await saveDriver({ name: `${TAG}Form Driver`, payArrangement: "contractor", payrollEmployeeId: "SOMEONE-ELSE" }, d.id, NOW, { canPayout: false, allowed: null })).toMatchObject({ ok: true });
    expect((await prisma.driver.findUniqueOrThrow({ where: { id: d.id } })).payrollEmployeeId).toBe("PS2-FORM-1");
    // No statement yet: a dispatcher may still change the arrangement.
    expect(await saveDriver({ name: `${TAG}Form Driver`, payArrangement: "company" }, d.id, NOW, { canPayout: false, allowed: null })).toMatchObject({ ok: true, changed: true });
    await statement(d.id, { workspaceId: DEMO, workerType: "employee" });
    expect(await saveDriver({ name: `${TAG}Form Driver`, payArrangement: "contractor" }, d.id, NOW, { canPayout: false, allowed: null })).toMatchObject({ ok: false, errors: { payArrangement: expect.stringContaining("billing office") } });
    // Settlements plan 2.3: someone who may not see driver pay is sent none and sends none, so the pay on file stays, whatever their form says; a person who may see it can clear it.
    await prisma.driver.update({ where: { id: d.id }, data: { defaultPayKind: "cpm", defaultPayRate: 0.62 } });
    const pay = async () => prisma.driver.findUniqueOrThrow({ where: { id: d.id } }).then((x) => [x.defaultPayKind, x.defaultPayRate == null ? null : Number(x.defaultPayRate), x.phone]);
    expect(await saveDriver({ name: `${TAG}Form Driver`, payArrangement: "company", phone: "555-0199" }, d.id, NOW, { canPayout: false, keepPay: true, allowed: null })).toMatchObject({ ok: true, changed: true });
    expect(await pay()).toEqual(["cpm", 0.62, "555-0199"]);
    expect(await saveDriver({ name: `${TAG}Form Driver`, payArrangement: "company", payKind: "flat", payRate: "9999" }, d.id, NOW, { canPayout: false, keepPay: true, allowed: null })).toMatchObject({ ok: true });
    expect(await pay()).toEqual(["cpm", 0.62, null]);
    expect(await saveDriver({ name: `${TAG}Form Driver`, payArrangement: "company" }, d.id, NOW, { canPayout: false, allowed: null })).toMatchObject({ ok: true, changed: true });
    expect(await pay()).toEqual([null, null, null]);
    expect(await saveDriver({ name: `${TAG}Form Driver`, payArrangement: "contractor" }, d.id, NOW, { canPayout: true, allowed: null })).toMatchObject({ ok: true, changed: true });
    // Other fields still save for a dispatcher.
    expect(await saveDriver({ name: `${TAG}Form Driver`, payArrangement: "contractor", phone: "555-0142" }, d.id, NOW, { canPayout: false, allowed: null })).toMatchObject({ ok: true, changed: true });
  });
});
