import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { applyPayrollPaid, applyPayrollRejected } from "@/server/partners/events";
import { listPayroll } from "@/server/partners/payroll";
import { countSettlements, discardSettlement, finalizeSettlement, markPaidBatch, markSettlementPaid, startSettlement, unsettledByDriver } from "@/server/tl/settlement";

/**
 * Settlements plan 7.1 on the test database: a statement's later life reaches a fleet's webhook endpoint in the same write as the change: statement.paid (by hand, in a batch, or when
 * payroll's run clears), statement.payroll_rejected (payroll refused it), and nothing for a statement settled at finalize with nothing to pay. Plan 7.2: a draft is discarded only with a
 * reason, which the audit keeps. Plan 7.3: a driver whose terminal is saved "dallas" is inside a "Dallas" scope for every driver-pay read and write.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/statement-webhooks.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "p7-w";

async function wipe() {
  await prisma.webhookDelivery.deleteMany({ where: { workspaceId: W } });
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.driverLedgerEntry.deleteMany({ where: { workspaceId: W } });
  await prisma.driverAdvance.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLoad.deleteMany({ where: { settlement: { workspaceId: W } } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("statement webhooks after finalize (plan 7.1) and the discard reason (7.2)", () => {
  const now = new Date("2026-11-20T18:00:00Z");
  let n = 0;
  const statement = async (name: string, pay: number, adjustment?: string): Promise<string> => {
    const driverId = (await prisma.driver.create({ data: { workspaceId: W, name, terminal: "Dallas", payArrangement: "contractor" } })).id;
    await prisma.load.create({ data: { workspaceId: W, loadNumber: `P7-${++n}`, status: "completed", completedAt: new Date("2026-11-03T17:00:00Z"), quotedRevenue: 1000, loadedMiles: 500, assignment: { create: { driverId, payKind: "flat", payRate: pay, status: "completed" } } } });
    const made = await startSettlement({ driverId, start: "2026-11-02", end: "2026-11-08" }, now, W);
    if (!made.ok) throw new Error(made.error);
    const fin = await finalizeSettlement(made.id, { hours: {}, adjustments: adjustment ? [{ label: "Correction", amount: adjustment, type: "correction" }] : [] }, now, W, null, true);
    if (!fin.ok) throw new Error(fin.error);
    return made.id;
  };
  const sent = async (type: string) => (await prisma.webhookDelivery.findMany({ where: { workspaceId: W, type }, select: { payload: true } })).map((d) => (d.payload as { data: { id: string; paid_method: string | null; paid_reference: string | null; payroll_rejected_at: string | null } }).data);

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "P7 desk", plan: "enterprise" } });
    await prisma.webhookEndpoint.create({ data: { workspaceId: W, url: "https://hooks.example.test/p7", events: ["statement.finalized", "statement.paid", "statement.payroll_rejected", "statement.sent_to_payroll"], sealedSecret: "x", secretLast4: "test" } });
  });
  afterAll(wipe);

  test("paid by check: statement.paid with the method and the check number", async () => {
    const id = await statement("Ann Able", 300);
    expect(await markSettlementPaid(id, { paidOn: "2026-11-20", method: "check", reference: "1042" }, now, W)).toMatchObject({ ok: true });
    expect(await sent("statement.paid")).toEqual([expect.objectContaining({ id, paid_method: "check", paid_reference: "1042" })]);
  });

  test("a batch paid: one statement.paid each", async () => {
    const a = await statement("Bob Baker", 200);
    const b = await statement("Cy Cole", 250);
    expect(await markPaidBatch([a, b], { paidOn: "2026-11-20", method: "transfer", reference: "ACH 7781" }, now, W)).toMatchObject({ ok: true, paid: 2 });
    expect((await sent("statement.paid")).filter((d) => d.id === a || d.id === b)).toHaveLength(2);
  });

  test("payroll refuses one and pays another: statement.payroll_rejected, then statement.paid with method payroll", async () => {
    const refused = await statement("Di Dunn", 300);
    const cleared = await statement("Ed East", 300);
    await prisma.settlement.update({ where: { id: refused }, data: { payrollSentAt: now, payrollReference: "run-9" } });
    await prisma.settlement.update({ where: { id: cleared }, data: { payrollSentAt: now, payrollReference: "run-10" } });
    expect(await applyPayrollRejected("run-9", now, W, { reason: "Bank account closed" })).toBe(true);
    expect(await sent("statement.payroll_rejected")).toEqual([expect.objectContaining({ id: refused, payroll_rejected_at: now.toISOString() })]);
    expect(await applyPayrollPaid("run-10", now, W)).toBe(true);
    expect((await sent("statement.paid")).find((d) => d.id === cleared)).toMatchObject({ paid_method: "payroll" });
    // Told once: the same word from payroll again changes nothing and sends nothing.
    expect(await applyPayrollPaid("run-10", now, W)).toBe(false);
    expect((await sent("statement.paid")).filter((d) => d.id === cleared)).toHaveLength(1);
  });

  test("settled at finalize with nothing to pay: statement.finalized only, never statement.paid", async () => {
    const before = (await sent("statement.paid")).length;
    const id = await statement("Fay Ford", 100, "-150");
    const s = await prisma.settlement.findUniqueOrThrow({ where: { id } });
    expect(s.paidMethod).toBe("carried_forward");
    expect((await sent("statement.finalized")).some((d) => d.id === id)).toBe(true);
    expect((await sent("statement.paid")).length).toBe(before);
  });

  test("7.3: a terminal saved in another case is still the same terminal for driver pay", async () => {
    const driverId = (await prisma.driver.create({ data: { workspaceId: W, name: "Hal Hunt", terminal: "dallas", payArrangement: "contractor" } })).id;
    await prisma.load.create({ data: { workspaceId: W, loadNumber: `P7-${++n}`, status: "completed", completedAt: new Date("2026-11-05T17:00:00Z"), quotedRevenue: 1000, loadedMiles: 500, assignment: { create: { driverId, payKind: "flat", payRate: 300, status: "completed" } } } });
    expect((await unsettledByDriver(W, now, "DALLAS")).some((u) => u.driverId === driverId)).toBe(true);
    const made = await startSettlement({ driverId, start: "2026-11-02", end: "2026-11-08" }, now, W, "Dallas");
    if (!made.ok) throw new Error(made.error);
    expect(await finalizeSettlement(made.id, { hours: {}, adjustments: [] }, now, W, null, false, ["Dallas"])).toMatchObject({ ok: true });
    expect((await countSettlements(W, { status: "final", terminal: "Dallas" })).count).toBeGreaterThan(0);
    expect((await listPayroll({ filter: "all", terminal: "Dallas" }, W)).rows.some((r) => r.id === made.id)).toBe(true);
    // Another terminal still sees nothing of it.
    expect(await markSettlementPaid(made.id, { paidOn: "2026-11-20", method: "check" }, now, W, "Memphis")).toEqual({ ok: false, error: "That statement does not exist." });
  });

  test("7.2: a draft is discarded only with a reason, kept in the audit", async () => {
    const driverId = (await prisma.driver.create({ data: { workspaceId: W, name: "Gus Gray", terminal: "Dallas", payArrangement: "contractor" } })).id;
    await prisma.load.create({ data: { workspaceId: W, loadNumber: `P7-${++n}`, status: "completed", completedAt: new Date("2026-11-04T17:00:00Z"), quotedRevenue: 1000, loadedMiles: 500, assignment: { create: { driverId, payKind: "flat", payRate: 300, status: "completed" } } } });
    const made = await startSettlement({ driverId, start: "2026-11-02", end: "2026-11-08" }, now, W);
    if (!made.ok) throw new Error(made.error);
    expect(await discardSettlement(made.id, " ", now, W)).toMatchObject({ ok: false });
    expect(await discardSettlement(made.id, "Started for the wrong week", now, W)).toMatchObject({ ok: true });
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "statement_discarded" } });
    expect(audit.reason).toBe("Started for the wrong week");
  });
});
