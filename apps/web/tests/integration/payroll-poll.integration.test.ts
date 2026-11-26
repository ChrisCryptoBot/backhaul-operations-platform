import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import { clearSandboxGustoRuns, sandboxPayrollEvent, SANDBOX_CLEAR_HOURS, SANDBOX_REJECT_SUBMIT_PREFIX } from "@/server/partners/adapters/gusto";
import { partnerAdapters } from "@/server/partners/call";
import { webhookPath } from "@/server/partners/connections";
import { listPayroll, pollPayrollStatus, resolvePayrollStatus, sendToPayroll } from "@/server/partners/payroll";
import { saveKeysAndConnect } from "@/server/partners/setup";
import { handleWebhook } from "@/server/partners/webhook";
import { markSettlementPaid, voidSettlement } from "@/server/tl/settlement";

/**
 * The payroll status poll on the simulator (docs/MONEY_PLAN.md, Wave 4 step 5, gap 12): a run sent days ago is asked about; paid marks it paid on the day it cleared, a refused worker's statement
 * is released with the reason, a run still pending leaves nothing but the time it was asked, and a webhook and the poll telling the same thing apply it once, either way round.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/payroll-poll.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "pay-poll-w";
const ENV_KEYS = ["DESK_CREDENTIAL_KEY", "DESK_AUTH", "DESK_PARTNER_SANDBOX", "GUSTO_CLIENT_ID", "GUSTO_CLIENT_SECRET", "GUSTO_WEBHOOK_SECRET"];
const saved: Record<string, string | undefined> = {};
const SECRET = "sandbox_whsec_payroll_poll";
const NOW = new Date("2026-11-12T18:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
const later = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);

describe.skipIf(!run)("the payroll status poll", () => {
  const realFetch = globalThis.fetch;
  let token = "";
  let n = 0;

  const statement = async (worker: string) => {
    n += 1;
    const d = await prisma.driver.create({ data: { workspaceId: W, name: `Driver ${n}`, payrollEmployeeId: worker, payrollWorkerType: "contractor" } });
    return prisma.settlement.create({ data: { workspaceId: W, driverId: d.id, number: `ST-PP-${n}`, status: "final", periodStart: new Date("2026-10-26"), periodEnd: new Date("2026-11-01"), lineRows: { create: [{ workspaceId: W, sort: 0, kind: "load", label: "Load", amount: 1000 + n }] }, total: 1000 + n, finalizedAt: ago(6) } });
  };
  const send = async (ids: string[], at: Date) => {
    const out = await sendToPayroll(ids, at, W);
    if (!out.ok) throw new Error(out.error);
    return out.reference;
  };
  const get = (id: string) => prisma.settlement.findUniqueOrThrow({ where: { id } });
  const audits = () => prisma.auditEvent.count({ where: { workspaceId: W, action: "partner_event" } });
  const events = () => prisma.partnerEvent.count({ where: { workspaceId: W } });
  const webhook = (kind: "payroll.paid" | "payroll.rejected", runId: string, id: string, extra: { statementId?: string; reason?: string } = {}) => {
    const e = sandboxPayrollEvent({ kind, runId, id, secret: SECRET, ...extra });
    return handleWebhook({ provider: "gusto", token, raw: e.raw, signature: e.signature, now: NOW });
  };

  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.DESK_CREDENTIAL_KEY = randomBytes(32).toString("base64");
    globalThis.fetch = vi.fn(() => {
      throw new Error("the desk tried to reach the network");
    }) as unknown as typeof fetch;
    await prisma.driverLedgerEntry.deleteMany({ where: { workspace: { id: W } } });
    await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspace: { id: W } } }, { driver: { workspace: { id: W } } }] } });
    await prisma.workspace.deleteMany({ where: { id: W } });
    await prisma.workspace.create({ data: { id: W, name: "Payroll poll desk", plan: "enterprise" } });
    expect(await saveKeysAndConnect("gusto", { GUSTO_CLIENT_ID: "sandbox_gusto_id_01", GUSTO_CLIENT_SECRET: "sandbox_gusto_secret", GUSTO_WEBHOOK_SECRET: SECRET }, NOW, W)).toMatchObject({ connected: true });
    token = (await webhookPath("payroll", "gusto", W))!.split("/").pop()!;
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await prisma.driverLedgerEntry.deleteMany({ where: { workspace: { id: W } } });
    await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspace: { id: W } } }, { driver: { workspace: { id: W } } }] } });
    await prisma.workspace.deleteMany({ where: { id: W } });
  });

  const st: Record<string, string> = {};
  const ref: Record<string, string> = {};

  test("a cleared run is marked paid on the day it cleared; a refused worker's statement is released with the reason", async () => {
    const a = await statement("w-1");
    const b = await statement("REJECT-2");
    st.a = a.id;
    st.b = b.id;
    ref.one = await send([a.id, b.id], ago(5));
    // Too fresh to ask about: sent yesterday.
    const fresh = await statement("w-3");
    st.fresh = fresh.id;
    ref.fresh = await send([fresh.id], ago(1));

    const out = await pollPayrollStatus({ now: NOW, workspaceId: W });
    expect(out).toMatchObject({ runs: 1, paid: 1, rejected: 1, pending: 0, failed: 0 });
    const paid = await get(st.a);
    expect(paid).toMatchObject({ paidMethod: "payroll", payrollReference: ref.one });
    expect(paid.paidAt!.toISOString()).toBe(new Date(ago(5).getTime() + SANDBOX_CLEAR_HOURS * 3_600_000).toISOString());
    const refused = await get(st.b);
    expect(refused).toMatchObject({ paidAt: null, payrollSentAt: null, payrollReference: null, payrollRejectReason: "The worker's bank account could not be verified." });
    expect(refused.payrollRejectedAt).not.toBeNull();
    expect((await prisma.driver.findUniqueOrThrow({ where: { id: b.driverId } })).payrollStatus).toBe("failed");
    expect(await get(st.fresh)).toMatchObject({ payrollCheckedAt: null, paidAt: null });
    const trail = await prisma.auditEvent.findMany({ where: { workspaceId: W, action: "partner_event" }, select: { summary: true } });
    expect(trail.map((t) => t.summary).join(" | ")).toContain("found by the payroll status check");
  });

  test("a run still pending is a no-op: no event, no audit, and it is not asked again until its time", async () => {
    const p = await statement("w-4");
    st.p = p.id;
    ref.p = await send([p.id], ago(3.5));
    const [a0, e0] = [await audits(), await events()];
    expect(await pollPayrollStatus({ now: NOW, workspaceId: W })).toMatchObject({ runs: 1, pending: 1, paid: 0, rejected: 0 });
    expect(await get(st.p)).toMatchObject({ paidAt: null, payrollReference: ref.p });
    expect((await get(st.p)).payrollCheckedAt!.toISOString()).toBe(NOW.toISOString());
    expect([await audits(), await events()]).toEqual([a0, e0]);
    // Asked a moment later: not due, nothing asked.
    expect(await pollPayrollStatus({ now: later(1), workspaceId: W })).toMatchObject({ runs: 0 });
    expect([await audits(), await events()]).toEqual([a0, e0]);
  });

  test("paid after it clears: the next time it is due, the same run reads paid", async () => {
    // Sent 3.5 days before NOW, it clears 4 days after: half a day after NOW. Twelve hours after the last check it is due again, and has cleared.
    const out = await pollPayrollStatus({ now: later(13), workspaceId: W });
    expect(out).toMatchObject({ runs: 1, paid: 1 });
    expect(await get(st.p)).toMatchObject({ paidMethod: "payroll" });
  });

  test("the webhook first, then the poll: the poll finds nothing to ask about", async () => {
    const q = await statement("w-5");
    ref.q = await send([q.id], ago(5));
    expect(await webhook("payroll.paid", ref.q, "evt_q_paid")).toMatchObject({ status: 200, body: { result: "applied" } });
    const a0 = await audits();
    expect(await pollPayrollStatus({ now: later(30), workspaceId: W })).toMatchObject({ runs: 0 });
    expect(await audits()).toBe(a0);
    expect(await get(q.id)).toMatchObject({ paidMethod: "payroll" });
  });

  test("the poll first, then the webhook: the webhook is recorded and moves nothing; the poll's own event, told again, is a duplicate", async () => {
    const r = await statement("w-6");
    ref.r = await send([r.id], ago(5));
    expect(await pollPayrollStatus({ now: later(30), workspaceId: W })).toMatchObject({ runs: 1, paid: 1 });
    const paidAt = (await get(r.id)).paidAt!;
    const a0 = await audits();
    expect(await webhook("payroll.paid", ref.r, "evt_r_paid")).toMatchObject({ status: 200, body: { result: "ignored" } });
    expect(await audits()).toBe(a0);
    expect((await get(r.id)).paidAt!.toISOString()).toBe(paidAt.toISOString());
    // The same poll event again (forced: the statement made to look unpaid and unasked): the event id is already recorded, so nothing is applied a second time.
    await prisma.settlement.update({ where: { id: r.id }, data: { paidAt: null, paidMethod: null, payrollCheckedAt: null } });
    expect(await pollPayrollStatus({ now: later(30), workspaceId: W })).toMatchObject({ runs: 1, paid: 0, duplicate: 1 });
    expect(await audits()).toBe(a0);
    expect(await get(r.id)).toMatchObject({ paidAt: null });
    await prisma.settlement.update({ where: { id: r.id }, data: { paidAt, paidMethod: "payroll" } });
  });

  test("a refusal by webhook releases just the named statement, once; sending it again clears the refusal", async () => {
    const s1 = await statement("w-7");
    const s2 = await statement("w-8");
    ref.s = await send([s1.id, s2.id], ago(1));
    expect(await webhook("payroll.rejected", ref.s, "evt_s_rej", { statementId: s1.id, reason: "Closed account." })).toMatchObject({ body: { result: "applied" } });
    expect(await get(s1.id)).toMatchObject({ payrollReference: null, payrollRejectReason: "Closed account." });
    expect(await get(s2.id)).toMatchObject({ payrollReference: ref.s, payrollRejectedAt: null });
    const a0 = await audits();
    expect(await webhook("payroll.rejected", ref.s, "evt_s_rej")).toMatchObject({ body: { result: "duplicate" } });
    expect(await webhook("payroll.rejected", ref.s, "evt_s_rej_2", { statementId: s1.id, reason: "Closed account." })).toMatchObject({ body: { result: "ignored" } });
    expect(await audits()).toBe(a0);
    await prisma.driver.update({ where: { id: s1.driverId }, data: { payrollEmployeeId: "w-7b" } });
    await send([s1.id], NOW);
    expect(await get(s1.id)).toMatchObject({ payrollRejectedAt: null, payrollRejectReason: null });
    expect((await get(s1.id)).payrollReference).not.toBeNull();
  });

  test("statements refused earlier stay out of the poll; nothing was paid twice", async () => {
    expect(await get(st.b)).toMatchObject({ paidAt: null, payrollReference: null });
    expect(await pollPayrollStatus({ now: later(60), workspaceId: W })).toMatchObject({ rejected: 0, duplicate: 0 });
    const paidTwice = await prisma.auditEvent.findMany({ where: { workspaceId: W, action: "partner_event", summary: { contains: "paid by payroll" } }, select: { summary: true } });
    const numbers = paidTwice.flatMap((p) => p.summary.match(/ST-PP-\d+/g) ?? []);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  test("mixed submit outcome releases only refused statements, keeps accepted on run, and names statement numbers rather than CUIDs", async () => {
    clearSandboxGustoRuns();
    const okSt = await statement("w-10");
    const badSt = await statement(`${SANDBOX_REJECT_SUBMIT_PREFIX}10`);
    const out = await sendToPayroll([okSt.id, badSt.id], NOW, W);
    expect(out).toMatchObject({ ok: true, sent: 1, refused: 1 });
    if (out.ok) {
      expect(out.refusedNote).toContain(badSt.number);
      expect(out.refusedNote).not.toContain(badSt.id);
    }
    expect((await get(okSt.id)).payrollReference).toMatch(/^GUS-SBX-/);
    expect(await get(badSt.id)).toMatchObject({ payrollSentAt: null, payrollReference: null, payrollRejectReason: "The worker's payroll setup is incomplete at Gusto." });
    // Sending only a submit-refused statement returns ok: false with statement number and zero CUIDs.
    const solo = await sendToPayroll([badSt.id], NOW, W);
    expect(solo.ok).toBe(false);
    if (!solo.ok) {
      expect(solo.error).toContain(badSt.number);
      expect(solo.error).not.toContain(badSt.id);
    }
  });

  test("negative wages after adjustments are refused on sendToPayroll and excluded from listPayroll.readyIds", async () => {
    n += 1;
    const d = await prisma.driver.create({ data: { workspaceId: W, name: `Driver ${n}`, payrollEmployeeId: `w-neg-${n}`, payrollWorkerType: "employee" } });
    const negWages = await prisma.settlement.create({
      data: {
        workspaceId: W,
        driverId: d.id,
        number: `ST-PP-${n}`,
        status: "final",
        periodStart: new Date("2026-10-26"),
        periodEnd: new Date("2026-11-01"),
        total: 300,
        finalizedAt: ago(1),
        lineRows: {
          create: [
            { workspaceId: W, sort: 0, kind: "load", label: "Load", amount: 100 },
            { workspaceId: W, sort: 1, kind: "adjustment", label: "Deduction in wages", amount: -200 },
            { workspaceId: W, sort: 2, kind: "reimbursement", label: "Lumper", amount: 400 }
          ]
        }
      }
    });
    const lp = await listPayroll({ filter: "ready", now: NOW }, W);
    expect(lp.readyIds).not.toContain(negWages.id);
    const bad = await sendToPayroll([negWages.id], NOW, W);
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining("Wages after adjustments are below zero") });
  });

  test("upstream error marks unconfirmed, blocks void/hand-pay, resolves via lookup (not found vs recovered), and obeys budgetMs", async () => {
    clearSandboxGustoRuns();
    const u1 = await statement("w-u1");
    const realAdapter = partnerAdapters.payroll;
    partnerAdapters.payroll = async () => ({ ok: false, code: "upstream_error", message: "Gusto timed out." });
    try {
      const failed = await sendToPayroll([u1.id], NOW, W);
      expect(failed).toMatchObject({ ok: false, code: "upstream_error" });
    } finally {
      partnerAdapters.payroll = realAdapter;
    }
    const afterErr = await get(u1.id);
    expect(afterErr.payrollReference?.startsWith("unconfirmed:")).toBe(true);
    expect(await voidSettlement(u1.id, "wrong load", NOW, W)).toMatchObject({ ok: false, error: expect.stringContaining("without a clear answer") });
    expect(await markSettlementPaid(u1.id, { paidOn: "2026-11-12", method: "check" }, NOW, W)).toMatchObject({ ok: false, error: expect.stringContaining("without a clear answer") });

    // Budget cap of 0 stops before calling partner on due unconfirmed runs.
    expect(await pollPayrollStatus({ now: NOW, workspaceId: W, budgetMs: 0 })).toMatchObject({ runs: 0 });
    // Lookup finds nothing once -> still held: one miss is not proof (the company may not have recorded it yet).
    expect(await pollPayrollStatus({ now: NOW, workspaceId: W })).toMatchObject({ runs: 1, pending: 1, rejected: 0 });
    expect((await get(u1.id)).payrollReference?.startsWith("unconfirmed:")).toBe(true);
    expect(await markSettlementPaid(u1.id, { paidOn: "2026-11-12", method: "check" }, later(1), W)).toMatchObject({ ok: false });
    // A second miss sooner than PAYROLL_LOOKUP_RELEASE_AFTER_MS after the first still holds it.
    await prisma.settlement.update({ where: { id: u1.id }, data: { payrollCheckedAt: null } });
    expect(await pollPayrollStatus({ now: later(2), workspaceId: W })).toMatchObject({ runs: 1, pending: 1, rejected: 0 });
    expect((await get(u1.id)).payrollReference?.startsWith("unconfirmed:")).toBe(true);
    // The next regular check (12 h on), a second miss well after the first -> released back to Ready, audited.
    expect(await pollPayrollStatus({ now: later(15), workspaceId: W })).toMatchObject({ runs: 1, rejected: 1 });
    expect(await get(u1.id)).toMatchObject({ payrollSentAt: null, payrollReference: null });
    const released = await prisma.auditEvent.findFirst({ where: { workspaceId: W, action: "payroll_status_resolved", summary: { contains: "said twice" } } });
    expect(released).not.toBeNull();
    // The miss marker is a poll row, never a Partner issue.
    const marker = await prisma.partnerEvent.findFirst({ where: { workspaceId: W, kind: "payroll.lookup_miss" } });
    expect(marker?.eventId).toContain(":poll:");

    // Simulate "Gusto DID accept the run before connection dropped": lookup recovers run_id and clears when paid!
    const uRec = await statement("w-rec");
    const recRun = await send([uRec.id], ago(5));
    await prisma.settlement.update({ where: { id: uRec.id }, data: { payrollReference: "unconfirmed:dropped-after-accept", payrollCheckedAt: null } });
    expect(await pollPayrollStatus({ now: NOW, workspaceId: W })).toMatchObject({ runs: 1, paid: 1 });
    expect(await get(uRec.id)).toMatchObject({ paidMethod: "payroll", payrollReference: recRun });

    // Admin escape hatch resolves both cancelled and cleared states.
    const u2 = await statement("w-u2");
    await prisma.settlement.update({ where: { id: u2.id }, data: { payrollSentAt: NOW, payrollReference: "unconfirmed:manual-1" } });
    expect(await resolvePayrollStatus(u2.id, { resolution: "cancelled", reason: "Confirmed in Gusto not run" }, NOW, W)).toMatchObject({ ok: true });
    expect(await get(u2.id)).toMatchObject({ payrollSentAt: null, payrollReference: null });

    const u3 = await statement("w-u3");
    await prisma.settlement.update({ where: { id: u3.id }, data: { payrollSentAt: NOW, payrollReference: "unconfirmed:manual-2" } });
    expect(await resolvePayrollStatus(u3.id, { resolution: "cleared", paidOn: "2026-11-11", reference: "GUS-MANUAL-2", reason: "Confirmed paid in Gusto dashboard" }, NOW, W)).toMatchObject({ ok: true });
    expect(await get(u3.id)).toMatchObject({ paidMethod: "payroll", payrollReference: "GUS-MANUAL-2" });
  });

  test("webhook payroll.paid honors check_date at noon Central and clamps future dates", async () => {
    const sDate = await statement("w-date");
    const runRef = await send([sDate.id], ago(5));
    const e = sandboxPayrollEvent({ kind: "payroll.paid", runId: runRef, id: "evt_check_date", secret: SECRET, checkDate: "2026-11-10" });
    expect(await handleWebhook({ provider: "gusto", token, raw: e.raw, signature: e.signature, now: NOW })).toMatchObject({ status: 200, body: { result: "applied" } });
    expect((await get(sDate.id)).paidAt!.toISOString()).toBe("2026-11-10T17:00:00.000Z");

    const sFuture = await statement("w-future");
    const runFuture = await send([sFuture.id], ago(5));
    const eFuture = sandboxPayrollEvent({ kind: "payroll.paid", runId: runFuture, id: "evt_future_date", secret: SECRET, checkDate: "2099-01-01" });
    expect(await handleWebhook({ provider: "gusto", token, raw: eFuture.raw, signature: eFuture.signature, now: NOW })).toMatchObject({ status: 200, body: { result: "applied" } });
    expect((await get(sFuture.id)).paidAt!.toISOString()).toBe(NOW.toISOString());
  });
});
