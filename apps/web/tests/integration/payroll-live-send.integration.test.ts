import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { partnerAdapters } from "@/server/partners/call";
import { connectPartner } from "@/server/partners/connections";
import { checkDateOf, sendToPayroll } from "@/server/partners/payroll";

/**
 * Payroll plan Phase 5: shaped for a live payroll company.
 *   - A send carries a check date: today to 31 days ahead in the fleet's zone; a past or far-off day is refused before anything is claimed.
 *   - A live send never carries a company driver (W-2): their pay goes through the payroll company's own run, from the payroll file. The simulator still takes them.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/payroll-live-send.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "pay-live-w";
const KEYS = ["GUSTO_CLIENT_ID", "GUSTO_CLIENT_SECRET", "MONEY_MOVING_COUNSEL_APPROVED", "DESK_AUTH"];
const saved: Record<string, string | undefined> = {};
const NOW = new Date("2026-11-27T18:00:00Z"); // Friday, Nov 27 in Central

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.partnerConnection.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

let n = 0;
const statement = (driverId: string, workerType: string) => {
  n += 1;
  return prisma.settlement.create({
    data: { workspaceId: W, driverId, number: `ST-LV-${n}`, status: "final", periodStart: new Date("2026-11-16"), periodEnd: new Date("2026-11-22"), total: 900, finalizedAt: new Date("2026-11-23T12:00:00Z"), workerType, lineRows: { create: [{ workspaceId: W, sort: 1, kind: "load", label: "Load", amount: 900 }] } }
  });
};

describe("checkDateOf", () => {
  test("today to 31 days ahead; blank is today; a past or far day, or not a day, is refused", () => {
    expect(checkDateOf(null, "2026-11-27")).toEqual({ ok: true, day: "2026-11-27" });
    expect(checkDateOf("2026-12-04", "2026-11-27")).toEqual({ ok: true, day: "2026-12-04" });
    expect(checkDateOf("2026-12-28", "2026-11-27")).toEqual({ ok: true, day: "2026-12-28" });
    expect(checkDateOf("2026-12-29", "2026-11-27")).toMatchObject({ ok: false, error: expect.stringContaining("31 days") });
    expect(checkDateOf("2026-11-26", "2026-11-27")).toMatchObject({ ok: false, error: expect.stringContaining("passed") });
    expect(checkDateOf("11/30/2026", "2026-11-27")).toMatchObject({ ok: false });
  });
});

describe.skipIf(!run)("a payroll send shaped for a live company (Payroll plan Phase 5)", () => {
  const original = partnerAdapters.payroll;
  const d: Record<string, string> = {};
  const sent: unknown[] = [];
  beforeAll(async () => {
    for (const k of KEYS) saved[k] = process.env[k];
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "Live payroll desk", plan: "enterprise", moneyMovingLive: true } });
    // Live keys (no sandbox_ prefix), counsel's sign-off and the fleet's switch: the desk treats this as a real payroll company; the adapter is a stand-in that records what it was sent.
    process.env.GUSTO_CLIENT_ID = "live-id";
    process.env.GUSTO_CLIENT_SECRET = "live-secret";
    process.env.MONEY_MOVING_COUNSEL_APPROVED = "yes";
    await connectPartner("payroll", "gusto", null, NOW, W);
    (partnerAdapters as Record<string, unknown>).payroll = async ({ input }: { input: unknown }) => {
      sent.push(input);
      return { ok: true, data: { reference: "GUS-LIVE-1" } };
    };
    const tin = { tinType: "ssn", tinLast4: "2222", tinStatus: "collected" };
    d.c = (await prisma.driver.create({ data: { workspaceId: W, name: "Cara Contractor", payArrangement: "contractor", payrollEmployeeId: "LV-C", ...tin } })).id;
    d.e = (await prisma.driver.create({ data: { workspaceId: W, name: "Eli Employee", payArrangement: "company", payrollEmployeeId: "LV-E" } })).id;
  });
  afterAll(async () => {
    (partnerAdapters as Record<string, unknown>).payroll = original;
    for (const k of KEYS) if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
    await wipe();
  });

  test("a W-2 statement is refused in a live send, named, and nothing is claimed or sent", async () => {
    const c = await statement(d.c!, "contractor");
    const e = await statement(d.e!, "employee");
    const out = await sendToPayroll([c.id, e.id], NOW, W, null, { checkDate: "2026-11-27" });
    expect(out).toMatchObject({ ok: false, code: "employee", error: expect.stringContaining("Eli Employee") });
    expect(out.ok ? "" : out.error).toContain("Download for payroll");
    expect(sent).toHaveLength(0);
    expect(await prisma.settlement.count({ where: { id: { in: [c.id, e.id] }, payrollSentAt: { not: null } } })).toBe(0);
  });

  test("a contractor goes, carrying the check date picked, said in the audit; a past check date is refused first", async () => {
    const c = await statement(d.c!, "contractor");
    expect(await sendToPayroll([c.id], NOW, W, null, { checkDate: "2026-11-20" })).toMatchObject({ ok: false, code: "check_date" });
    expect(sent).toHaveLength(0);
    expect(await sendToPayroll([c.id], NOW, W, null, { checkDate: "2026-12-04" })).toMatchObject({ ok: true, sent: 1, reference: "GUS-LIVE-1" });
    expect(sent[0]).toMatchObject({ checkDate: "2026-12-04", statements: [{ id: c.id, employeeId: "LV-C", workerType: "contractor" }] });
    const audit = await prisma.auditEvent.findFirst({ where: { workspaceId: W, action: "payroll_sent" } });
    expect(audit).toMatchObject({ summary: expect.stringContaining("check date 2026-12-04"), after: expect.objectContaining({ "Check date": "2026-12-04" }) });
  });
});
