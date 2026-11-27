import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { listPayroll, payrollImportCsv } from "@/server/partners/payroll";
import { markPaidBatch } from "@/server/tl/settlement";

/**
 * Payroll plan Phase 4: the weekly loop without a live payroll company.
 *   - Not sent leaves out what was paid outside payroll (its own tab, its own count); a refused statement stays out of "Tick all ready" until its driver is changed.
 *   - Search, worker type and period filter on the server; how long each has gone unpaid, and which are late; runs payroll has said nothing about for a week.
 *   - A batch marked paid at once, all or nothing, under the same rules as one; the payroll file for the ticked statements.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/payroll-run.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "pay-run-w";
const DAY = 86_400_000;
const NOW = new Date("2026-11-30T18:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

let seq = 0;
const statement = (driverId: string, data: { workerType: string; finalizedDaysAgo: number; total?: number; paidAt?: Date; paidMethod?: string; sentDaysAgo?: number; reference?: string; rejectedAt?: Date; hours?: number }) => {
  seq += 1;
  const total = data.total ?? 1000;
  return prisma.settlement.create({
    data: {
      workspaceId: W,
      driverId,
      number: `ST-PR-${String(seq).padStart(2, "0")}`,
      status: "final",
      periodStart: new Date("2026-11-09"),
      periodEnd: new Date("2026-11-15"),
      total,
      finalizedAt: ago(data.finalizedDaysAgo),
      workerType: data.workerType,
      paidAt: data.paidAt ?? null,
      paidMethod: data.paidMethod ?? null,
      payrollSentAt: data.sentDaysAgo != null ? ago(data.sentDaysAgo) : null,
      payrollReference: data.reference ?? null,
      payrollRejectedAt: data.rejectedAt ?? null,
      payrollRejectReason: data.rejectedAt ? "The worker's bank account could not be verified." : null,
      lineRows: { create: [{ workspaceId: W, sort: 1, kind: "load", label: "Load", amount: total, ...(data.hours != null ? { payKind: "hourly", hours: data.hours } : {}) }] }
    }
  });
};

describe.skipIf(!run)("the weekly payroll loop without a live company (Payroll plan Phase 4)", () => {
  const d: Record<string, string> = {};
  const s: Record<string, string> = {};
  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "Payroll run desk", plan: "enterprise" } });
    const tin = { tinType: "ssn", tinLast4: "1111", tinStatus: "collected" };
    const mk = async (k: string, data: Record<string, unknown>) => (d[k] = (await prisma.driver.create({ data: { workspaceId: W, name: k, ...data } })).id);
    await mk("Ann Ready", { payArrangement: "contractor", payrollEmployeeId: "PR-ANN", ...tin });
    await mk("Bo Check", { payArrangement: "contractor", payrollEmployeeId: "PR-BO", ...tin });
    await mk("Cy Sent", { payArrangement: "contractor", payrollEmployeeId: "PR-CY", ...tin });
    await mk("Di Refused", { payArrangement: "contractor", payrollEmployeeId: "PR-DI", ...tin });
    await mk("Ed Employee", { payArrangement: "company", payrollEmployeeId: "PR-ED" });
    await mk("Fay Amber", { payArrangement: "contractor", payrollEmployeeId: "PR-FAY", ...tin });
    s.ann = (await statement(d["Ann Ready"]!, { workerType: "contractor", finalizedDaysAgo: 2, hours: 12.5 })).id;
    s.bo = (await statement(d["Bo Check"]!, { workerType: "contractor", finalizedDaysAgo: 20, paidAt: ago(15), paidMethod: "check" })).id;
    s.cy = (await statement(d["Cy Sent"]!, { workerType: "contractor", finalizedDaysAgo: 12, sentDaysAgo: 9, reference: "GUS-PR-1" })).id;
    s.di = (await statement(d["Di Refused"]!, { workerType: "contractor", finalizedDaysAgo: 3, rejectedAt: new Date(Date.now() + 60_000) })).id;
    s.ed = (await statement(d["Ed Employee"]!, { workerType: "employee", finalizedDaysAgo: 8 })).id;
    s.fay = (await statement(d["Fay Amber"]!, { workerType: "contractor", finalizedDaysAgo: 11 })).id;
  });
  afterAll(wipe);

  test("Not sent leaves out what was paid outside payroll; it has its own tab and count", async () => {
    const notSent = await listPayroll({ filter: "ready", now: NOW }, W);
    expect(notSent.rows.map((r) => r.id)).not.toContain(s.bo);
    expect(notSent.unsent).toBe(4); // Ann, Di, Ed, Fay
    expect(notSent.paidOutside).toBe(1);
    const paid = await listPayroll({ filter: "paid", now: NOW }, W);
    expect(paid.rows.map((r) => r.id)).toEqual([s.bo]);
  });

  test("a refused statement stays out of Tick all ready until its driver is changed", async () => {
    let p = await listPayroll({ filter: "ready", now: NOW }, W);
    expect(p.readyIds).not.toContain(s.di);
    expect(p.readyIds).toEqual(expect.arrayContaining([s.ann, s.ed, s.fay]));
    // The billing office fixes the driver (a new payroll id, say): the statement is ready again.
    // (updatedAt set past the refusal, which the fixture put a minute ahead of now.)
    await prisma.driver.update({ where: { id: d["Di Refused"]! }, data: { payrollEmployeeId: "PR-DI-2", updatedAt: new Date(Date.now() + 120_000) } });
    p = await listPayroll({ filter: "ready", now: NOW }, W);
    expect(p.readyIds).toContain(s.di);
  });

  test("how long each has gone unpaid, which are late, and a run with no word for a week", async () => {
    const p = await listPayroll({ filter: "all", now: NOW }, W);
    const row = (id: string) => p.rows.find((r) => r.id === id)!;
    expect(row(s.ed).age).toEqual({ days: 8, tone: "late" });
    expect(row(s.fay).age).toEqual({ days: 11, tone: "amber" });
    expect(row(s.ann).age).toEqual({ days: 2, tone: null });
    expect(row(s.bo).age).toBeNull(); // paid
    expect(row(s.cy)).toMatchObject({ age: null, withPayrollDays: 9, noWord: true });
    expect(p.late).toBe(1); // Ed (W-2 at 7); Fay is amber, not late
    expect(p.oldestUnpaidDays).toBe(11);
    expect(p.stuck).toBe(1);
  });

  test("search, worker type and period filter on the server", async () => {
    expect((await listPayroll({ filter: "all", now: NOW, q: "fay" }, W)).rows.map((r) => r.id)).toEqual([s.fay]);
    expect((await listPayroll({ filter: "all", now: NOW, q: "ST-PR-01" }, W)).rows.map((r) => r.id)).toEqual([s.ann]);
    expect((await listPayroll({ filter: "all", now: NOW, worker: "employee" }, W)).rows.map((r) => r.id)).toEqual([s.ed]);
    expect((await listPayroll({ filter: "all", now: NOW, from: "2026-12-01" }, W)).rows).toHaveLength(0);
    expect((await listPayroll({ filter: "all", now: NOW, from: "2026-11-10", to: "2026-11-12" }, W)).total).toBe(6);
  });

  test("the payroll file: who, payroll id, worker type, the parts and the hours typed on hourly loads", async () => {
    const csv = (await payrollImportCsv([s.ann, s.ed], W, null))!;
    const lines = csv.replace(/^﻿/, "").split("\r\n");
    expect(lines[0]).toBe("Statement,Driver,Legal name,Worker type,Payroll id,Period start,Period end,Wages,Money back,Other,Total,Hours (hourly loads),Finalized");
    expect(lines.find((l) => l.includes("Ann Ready"))).toContain(",Contractor (1099),PR-ANN,2026-11-09,2026-11-15,1000,0,0,1000,12.5,");
    expect(lines.find((l) => l.includes("Ed Employee"))).toContain(",Employee (W-2),PR-ED,");
    expect(await payrollImportCsv([], W, null)).toBeNull();
  });

  test("a batch marked paid at once: company drivers only through payroll, all or nothing, audited per statement", async () => {
    // A check for a W-2 driver is refused, and nothing in the batch is marked.
    expect(await markPaidBatch([s.ann, s.ed], { paidOn: "2026-11-30", method: "check" }, NOW, W, null, "Pat")).toMatchObject({ ok: false, errors: { method: expect.stringContaining("Ed Employee") } });
    expect((await prisma.settlement.findUniqueOrThrow({ where: { id: s.ann } })).paidAt).toBeNull();
    expect(await markPaidBatch([s.ann, s.ed], { paidOn: "2026-11-30", method: "payroll_outside" }, NOW, W, null, "Pat")).toMatchObject({ ok: false, errors: { reference: expect.any(String) } });
    expect(await markPaidBatch([s.ann, s.ed], { paidOn: "2026-11-30", method: "payroll_outside", reference: "ADP-1130" }, NOW, W, null, "Pat")).toEqual({ ok: true, paid: 2 });
    const [ann, ed] = await Promise.all([prisma.settlement.findUniqueOrThrow({ where: { id: s.ann } }), prisma.settlement.findUniqueOrThrow({ where: { id: s.ed } })]);
    expect([ann.paidMethod, ann.payrollReference, ed.paidMethod]).toEqual(["payroll_outside", "ADP-1130", "payroll_outside"]);
    expect(await prisma.auditEvent.count({ where: { workspaceId: W, action: "statement_paid", entityId: { in: [s.ann, s.ed] } } })).toBe(2);
    expect(await prisma.auditEvent.findFirst({ where: { workspaceId: W, action: "statement_paid", summary: { startsWith: "2 statements" } } })).toMatchObject({ summary: expect.stringContaining("by Pat") });
    // A batch with one already paid: refused whole; Fay stays unpaid.
    expect(await markPaidBatch([s.fay, s.ann], { paidOn: "2026-11-30", method: "check" }, NOW, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("already marked paid") });
    expect((await prisma.settlement.findUniqueOrThrow({ where: { id: s.fay } })).paidAt).toBeNull();
    // With payroll: refused.
    expect(await markPaidBatch([s.cy], { paidOn: "2026-11-30", method: "check" }, NOW, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("with payroll") });
    // Held to the person's terminals: a statement outside reads as not there.
    expect(await markPaidBatch([s.fay], { paidOn: "2026-11-30", method: "check" }, NOW, W, "Nowhere")).toMatchObject({ ok: false, error: expect.stringContaining("does not exist") });
  });
});
