import { describe, expect, test } from "vitest";
import { movesMoney } from "../src/lib/partner-gates";
import { paidMethodLabel } from "../src/lib/pay-method";
import { payrollStateOf, statementPayBadge } from "../src/lib/statement-pay";
import { clearSandboxGustoRuns, gustoEventToNeutral, normalizeGusto, normalizeGustoRun, SANDBOX_CLEAR_HOURS, SANDBOX_REJECT_PREFIX, SANDBOX_REJECT_SUBMIT_PREFIX, sandboxGustoClient, sandboxPayrollEvent, toGustoPayments } from "../src/server/partners/adapters/gusto";
import { parsePartnerPaidAt } from "../src/server/partners/events";
import { PAYROLL_POLL_AFTER_DAYS } from "../src/server/partners/payroll";
import { PARTNER_CALL_TIMEOUT_MS, withPartnerTimeout } from "../src/server/partners/call";
import { readNeutralEvent } from "../src/server/partners/webhook-core";

/**
 * The payroll status poll's pure parts (docs/MONEY_PLAN.md, Wave 4 step 5): the simulator's runs (pending, paid after they clear, a worker refused), the run report into the desk's answer, and a
 * refusal arriving by webhook in the company's shape and in the neutral one.
 */
const SENT = "2026-11-01T12:00:00.000Z";
const at = (h: number) => new Date(new Date(SENT).getTime() + h * 3_600_000).toISOString();
const ask = (asOf: string, workers: Array<string | null>) =>
  sandboxGustoClient.getRun({ run_id: "GUS-SBX-1", context: { sent_at: SENT, as_of: asOf, payments: workers.map((w, i) => ({ idempotency_key: `statement:s${i}`, worker_id: w })) } });

describe("the simulator's runs", () => {
  test("it clears after the poll starts asking, so the poll meets both pending and cleared runs", () => {
    expect(SANDBOX_CLEAR_HOURS).toBeGreaterThan(PAYROLL_POLL_AFTER_DAYS * 24);
  });

  test("pending until it clears, then paid on the hour it cleared", async () => {
    const before = normalizeGustoRun(await ask(at(SANDBOX_CLEAR_HOURS - 1), ["w-1", "w-2"]));
    expect(before).toMatchObject({ ok: true, data: { state: "pending", paidAt: null } });
    const after = normalizeGustoRun(await ask(at(SANDBOX_CLEAR_HOURS + 5), ["w-1", "w-2"]));
    expect(after).toMatchObject({ ok: true, data: { reference: "GUS-SBX-1", state: "paid", paidAt: at(SANDBOX_CLEAR_HOURS), payments: [{ id: "s0", status: "paid" }, { id: "s1", status: "paid" }] } });
    // The same question answers the same.
    expect(normalizeGustoRun(await ask(at(SANDBOX_CLEAR_HOURS + 5), ["w-1", "w-2"]))).toEqual(after);
  });

  test("a refused worker is rejected with a reason whatever the clock; some refused is mixed, all refused is rejected", async () => {
    const mixed = normalizeGustoRun(await ask(at(1), ["w-1", `${SANDBOX_REJECT_PREFIX}9`]));
    expect(mixed).toMatchObject({ ok: true, data: { state: "mixed", payments: [{ id: "s0", status: "pending" }, { id: "s1", status: "rejected", reason: "The worker's bank account could not be verified." }] } });
    expect(normalizeGustoRun(await ask(at(200), [`${SANDBOX_REJECT_PREFIX}9`]))).toMatchObject({ ok: true, data: { state: "rejected" } });
    expect(normalizeGustoRun(await ask(at(200), ["w-1", `${SANDBOX_REJECT_PREFIX}9`]))).toMatchObject({ ok: true, data: { state: "mixed", payments: [{ status: "paid" }, { status: "rejected" }] } });
  });
});

describe("a refusal by webhook", () => {
  test("the company's shape names the statement by the desk's key, with the reason", () => {
    const e = sandboxPayrollEvent({ kind: "payroll.rejected", runId: "GUS-SBX-1", id: "evt_r1", secret: "x", statementId: "st_42", reason: "Closed account." });
    expect(gustoEventToNeutral(JSON.parse(e.raw))).toEqual({ id: "evt_r1", kind: "payroll.rejected", reference: "GUS-SBX-1", referenceId: "st_42", stop: null, detail: "Closed account." });
    // A paid event carries no statement and no reason.
    const paid = gustoEventToNeutral(JSON.parse(sandboxPayrollEvent({ kind: "payroll.paid", runId: "GUS-SBX-1", id: "evt_p1", secret: "x" }).raw));
    expect(paid).toMatchObject({ kind: "payroll.paid", referenceId: null });
    expect(paid).not.toHaveProperty("detail");
  });

  test("the neutral envelope reads it too, plus clearing date on payroll.paid", () => {
    const raw = JSON.stringify({ id: "n1", type: "payroll.rejected", reference: "RUN-1", reference_id: "st_9", reason: "Bad routing number." });
    expect(readNeutralEvent(JSON.parse(raw), raw)).toEqual({ id: "n1", kind: "payroll.rejected", reference: "RUN-1", referenceId: "st_9", detail: "Bad routing number." });
    const paidRaw = JSON.stringify({ id: "n2", type: "payroll.paid", reference: "RUN-1", check_date: "2026-11-10" });
    expect(readNeutralEvent(JSON.parse(paidRaw), paidRaw)).toEqual({ id: "n2", kind: "payroll.paid", reference: "RUN-1", referenceId: null, paidAt: "2026-11-10" });
    const gustoPaid = sandboxPayrollEvent({ kind: "payroll.paid", runId: "RUN-1", id: "evt_p2", secret: "x", checkDate: "2026-11-10" });
    expect(gustoEventToNeutral(JSON.parse(gustoPaid.raw))).toMatchObject({ kind: "payroll.paid", paidAt: "2026-11-10" });
  });
});

describe("submit rejections, lookup, states, dates, and method labels", () => {
  test("per-payment submit refusal keeps accepted statements on the run while releasing refused ones; lookup recovers recorded runs", async () => {
    clearSandboxGustoRuns();
    const { payments } = toGustoPayments({
      statements: [
        { id: "st_ok", number: "ST-1", employeeId: "w-1", workerType: "contractor", total: 500, periodStart: "2026-11-01", periodEnd: "2026-11-07" },
        { id: "st_bad", number: "ST-2", employeeId: `${SANDBOX_REJECT_SUBMIT_PREFIX}2`, workerType: "employee", total: 300, periodStart: "2026-11-01", periodEnd: "2026-11-07" }
      ]
    });
    const submitted = await sandboxGustoClient.submitPayments({ payments });
    const norm = normalizeGusto(submitted, []);
    expect(norm).toMatchObject({
      ok: true,
      data: {
        reference: submitted.run_id,
        state: "mixed",
        payments: [
          { id: "st_ok", status: "pending" },
          { id: "st_bad", status: "rejected", reason: "The worker's payroll setup is incomplete at Gusto." }
        ]
      }
    });
    const found = await sandboxGustoClient.lookupRun({ context: { sent_at: SENT, as_of: at(10), payments: [{ idempotency_key: "statement:st_ok", worker_id: "w-1" }] } });
    expect(found?.run_id).toBe(submitted.run_id);
    const missing = await sandboxGustoClient.lookupRun({ context: { sent_at: SENT, as_of: at(10), payments: [{ idempotency_key: "statement:never", worker_id: "w-9" }] } });
    expect(missing).toBeNull();
    expect(movesMoney("payroll", { op: "lookup", sentAt: SENT, asOf: at(10), statements: [] })).toBe(false);
  });

  test("payrollStateOf and statementPayBadge hide internal claims and surface unconfirmed sends", () => {
    const t0 = new Date("2026-11-10T12:00:00Z");
    expect(payrollStateOf({ paidAt: null, payrollSentAt: t0, payrollReference: "pending:uuid" }, new Date("2026-11-10T12:05:00Z"))).toBe("sending");
    expect(payrollStateOf({ paidAt: null, payrollSentAt: t0, payrollReference: "pending:uuid" }, new Date("2026-11-10T12:15:00Z"))).toBe("unconfirmed");
    expect(payrollStateOf({ paidAt: null, payrollSentAt: t0, payrollReference: "unconfirmed:uuid" }, new Date("2026-11-10T12:01:00Z"))).toBe("unconfirmed");
    const badge = statementPayBadge({ paidAt: null, paidMethod: null, payrollSentAt: t0, payrollReference: "unconfirmed:secret-uuid" }, new Date("2026-11-10T12:01:00Z"));
    expect(badge).toMatchObject({ label: "Sent, no answer yet", tone: "warn" });
    expect(JSON.stringify(badge)).not.toContain("secret-uuid");
  });

  test("parsePartnerPaidAt handles calendar days at noon Central and clamps future dates", () => {
    const now = new Date("2026-11-12T18:00:00Z");
    expect(parsePartnerPaidAt("2026-11-10", now).toISOString()).toBe("2026-11-10T17:00:00.000Z");
    expect(parsePartnerPaidAt("2099-01-01", now).toISOString()).toBe(now.toISOString());
    expect(parsePartnerPaidAt("bad-date", now).toISOString()).toBe(now.toISOString());
  });

  test("paidMethodLabel handles transfer, cash, payroll, and standard invoice methods", () => {
    expect(paidMethodLabel("transfer")).toBe("Transfer");
    expect(paidMethodLabel("cash")).toBe("Cash");
    expect(paidMethodLabel("payroll")).toBe("Payroll");
    expect(paidMethodLabel("check")).toBe("Check");
  });

  test("withPartnerTimeout converts hung or throwing calls into upstream_error", async () => {
    expect(PARTNER_CALL_TIMEOUT_MS).toBe(15_000);
    const timedOut = await withPartnerTimeout(new Promise<never>(() => {}), "gusto", 20);
    expect(timedOut).toMatchObject({ ok: false, code: "upstream_error", message: "Gusto did not answer." });
    const threw = await withPartnerTimeout(Promise.reject(new Error("boom")), "gusto", 500);
    expect(threw).toMatchObject({ ok: false, code: "upstream_error", message: "Gusto did not answer." });
  });
});
