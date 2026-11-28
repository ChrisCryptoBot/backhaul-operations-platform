import { createHash, createHmac } from "node:crypto";
import { Prisma } from "@prisma/client";
import { err, ok } from "@/truelane/partners/contract";
import type { AdapterShapes } from "../call";
import { notImplemented } from "../not-implemented";
import type { NeutralEvent } from "../webhook-core";
import { NotLive, type Adapter, type ProviderAdapter } from "./types";

/**
 * Payroll, modeled after Gusto: a batch of finalized driver statements becomes one payment each, a contractor (1099) paid as a contractor payment and an employee (W-2) as wages, each carrying
 * the desk's own idempotency key so the same statement sent twice is paid once. Gross pay only: no taxes or deductions are worked out here, as the statement is. As with the other adapters,
 * the shapes are what the desk ASSUMES, not the company's documentation.
 */
/**
 * `amount` is what the worker is paid (the statement's total). When the desk sends the parts, they ride along: `wages` (taxable for an employee), `reimbursement` (money back, never taxed as
 * wages) and `post_tax_adjustment` (fuel, deductions, escrow, advances, signed); they come to `amount`.
 */
export type GustoPayment = { idempotency_key: string; worker_id: string; worker_kind: "contractor" | "employee"; amount: string; period_start: string; period_end: string; memo: string; /** The day the worker is paid (Payroll plan Phase 5). */ check_date?: string; wages?: string; reimbursement?: string; post_tax_adjustment?: string };
export type GustoBatch = { run_id: string; payments: Array<{ idempotency_key: string; state: "queued" | "rejected"; reason: string | null }> };

/** A run as the company reports it when asked (the status poll, Wave 4 step 5): processing until it clears, then paid on a day; any payment in it can be refused with a reason. */
export type GustoRun = { run_id: string; status: "processing" | "paid"; paid_at: string | null; payments: Array<{ idempotency_key: string; state: "queued" | "paid" | "rejected"; reason: string | null }> };

/**
 * `context` is only for the simulator, which keeps no state: when the desk sent the run, the desk's clock now, and each payment's worker. A live client asks the company for the run by its id
 * and ignores it.
 */
export type GustoRunQuery = { run_id: string; context: { sent_at: string; as_of: string; payments: Array<{ idempotency_key: string; worker_id: string | null }> } };
export type GustoLookupQuery = { context: { sent_at: string; as_of: string; payments: Array<{ idempotency_key: string; worker_id: string | null }> } };

export interface GustoClient {
  submitPayments(body: { payments: GustoPayment[] }): Promise<GustoBatch>;
  getRun(query: GustoRunQuery): Promise<GustoRun>;
  lookupRun(query: GustoLookupQuery): Promise<GustoRun | null>;
}

type In = AdapterShapes["payroll"]["in"];
type Out = AdapterShapes["payroll"]["out"];

export const liveGustoClient: GustoClient = {
  async submitPayments() {
    throw new NotLive();
  },
  async getRun() {
    throw new NotLive();
  },
  async lookupRun() {
    throw new NotLive();
  }
};

const money = (n: number) => new Prisma.Decimal(n).toDecimalPlaces(2).toFixed(2);

/** The desk's statements into the company's payments. A statement for a worker the company does not know (no id) cannot become a payment: it is named, not guessed. */
export function toGustoPayments(input: Extract<In, { statements: Array<{ total: number }> }>): { payments: GustoPayment[]; unknown: string[] } {
  const unknown: string[] = [];
  const payments: GustoPayment[] = [];
  for (const s of input.statements) {
    if (!s.employeeId) {
      unknown.push(s.number);
      continue;
    }
    payments.push({
      idempotency_key: s.idempotencyKey ?? `statement:${s.id}`,
      worker_id: s.employeeId,
      worker_kind: s.workerType === "employee" ? "employee" : "contractor",
      amount: new Prisma.Decimal(s.total).toDecimalPlaces(2).toFixed(2),
      period_start: s.periodStart,
      period_end: s.periodEnd,
      memo: `Driver statement ${s.number}`,
      ...(input.checkDate ? { check_date: input.checkDate } : {}),
      ...(s.parts ? { wages: money(s.parts.wages), reimbursement: money(s.parts.reimbursements), post_tax_adjustment: money(s.parts.other) } : {})
    });
  }
  return { payments, unknown };
}

/**
 * The company's answer into the desk's: one run reference plus per-payment status (`pending` or `rejected` with a reason). Unknown worker ids (not mapped to payments) and zero/negative
 * amount batches still fail the whole request as `bad_request`; submit-time worker/bank refusals stay per-payment so accepted statements in the batch proceed on the run.
 */
export function normalizeGusto(batch: GustoBatch, unknown: string[]) {
  if (unknown.length > 0) {
    return err("bad_request", `Payroll did not accept ${unknown.length === 1 ? "a statement" : `${unknown.length} statements`}: ${unknown.slice(0, 5).join(", ")}${unknown.length > 5 ? ", and more" : ""}.`);
  }
  const payments = batch.payments.map((p) => ({
    id: p.idempotency_key.replace(/^statement:/, ""),
    status: p.state === "queued" ? "pending" : p.state,
    reason: p.reason
  }));
  if (payments.length > 0 && batch.payments.every((p) => p.state === "rejected" && p.reason === "Amount must be above zero.")) {
    const names = payments.map((p) => p.id);
    return err("bad_request", `Payroll did not accept ${names.length === 1 ? "a statement" : `${names.length} statements`}: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ", and more" : ""}.`);
  }
  const refused = payments.filter((p) => p.status === "rejected").length;
  const state: Out["state"] = refused > 0 && refused === payments.length ? "rejected" : refused > 0 ? "mixed" : "pending";
  return ok<Out>({ reference: batch.run_id, state, payments });
}

/**
 * A run's report into the desk's status answer. All refused: rejected. Some refused: mixed (those are released; the rest wait for the run, or are paid if it cleared). None refused: paid once the
 * run cleared, otherwise pending.
 */
export function normalizeGustoRun(run: GustoRun) {
  const payments = run.payments.map((p) => ({ id: p.idempotency_key.replace(/^statement:/, ""), status: p.state === "queued" ? "pending" : p.state, reason: p.reason }));
  const refused = payments.filter((p) => p.status === "rejected").length;
  const state: "pending" | "paid" | "rejected" | "mixed" = refused > 0 && refused === payments.length ? "rejected" : refused > 0 ? "mixed" : run.status === "paid" ? "paid" : "pending";
  return ok<Out>({ reference: run.run_id, state, paidAt: run.status === "paid" ? run.paid_at : null, payments });
}

// ── The simulator ────────────────────────────────────────────────────────────────────────────

/** The simulator's pay run clears this long after it was sent (four days, like a payroll ACH): longer than PAYROLL_POLL_AFTER_DAYS, so the poll meets runs still pending as well as cleared ones. */
export const SANDBOX_CLEAR_HOURS = 96;
/** A worker whose payroll id starts with this is refused by the simulator when its run is asked about, the way a bad bank account is refused after the run was accepted. */
export const SANDBOX_REJECT_PREFIX = "REJECT-";
/** A worker whose payroll id starts with this is refused immediately at submit time, while accepted statements in the same batch still go through. */
export const SANDBOX_REJECT_SUBMIT_PREFIX = "REJECT-SUBMIT-";

const sandboxSubmittedRuns = new Map<string, string>();
export function clearSandboxGustoRuns() {
  sandboxSubmittedRuns.clear();
}

/**
 * The simulator as a client: the same batch is the same run (its id is a hash of the idempotency keys, so sending a statement twice never makes a second run), and a payment of nothing or
 * less or a REJECT-SUBMIT- worker is rejected at submit time.
 */
export const sandboxGustoClient: GustoClient = {
  async submitPayments(body) {
    const keys = body.payments.map((p) => p.idempotency_key).sort().join("|");
    const runId = `GUS-SBX-${createHash("sha256").update(keys).digest("hex").slice(0, 10).toUpperCase()}`;
    const payments = body.payments.map((p) => {
      if (new Prisma.Decimal(p.amount).lte(0)) return { idempotency_key: p.idempotency_key, state: "rejected" as const, reason: "Amount must be above zero." };
      if (p.worker_id?.startsWith(SANDBOX_REJECT_SUBMIT_PREFIX)) return { idempotency_key: p.idempotency_key, state: "rejected" as const, reason: "The worker's payroll setup is incomplete at Gusto." };
      sandboxSubmittedRuns.set(p.idempotency_key, runId);
      return { idempotency_key: p.idempotency_key, state: "queued" as const, reason: null };
    });
    return { run_id: runId, payments };
  },
  // Stateless and the same for the same question: pending until SANDBOX_CLEAR_HOURS after it was sent, then paid on that hour; a REJECT- worker is refused whatever the clock says.
  async getRun({ run_id, context }) {
    const sent = new Date(context.sent_at).getTime();
    const clearsAt = sent + SANDBOX_CLEAR_HOURS * 3_600_000;
    const cleared = new Date(context.as_of).getTime() >= clearsAt;
    return {
      run_id,
      status: cleared ? "paid" : "processing",
      paid_at: cleared ? new Date(clearsAt).toISOString() : null,
      payments: context.payments.map((p) =>
        p.worker_id?.startsWith(SANDBOX_REJECT_PREFIX) ? { idempotency_key: p.idempotency_key, state: "rejected" as const, reason: "The worker's bank account could not be verified." } : { idempotency_key: p.idempotency_key, state: cleared ? ("paid" as const) : ("queued" as const), reason: null }
      )
    };
  },
  async lookupRun({ context }) {
    const hit = context.payments.map((p) => sandboxSubmittedRuns.get(p.idempotency_key)).find((r): r is string => !!r);
    if (!hit) return null;
    return sandboxGustoClient.getRun({ run_id: hit, context });
  }
};

/** A webhook body in the company's own shape: the run cleared, a payment in it was refused (naming the payment by the desk's key, with the reason), or a test. */
export type GustoEvent = { uuid: string; event_type: string; resource_uuid: string; timestamp: string; check_date?: string; paid_at?: string; payment_idempotency_key?: string; reason?: string };

export function sandboxPayrollEvent(i: { kind: "payroll.paid" | "payroll.rejected" | "ping"; runId: string | null; id: string; secret: string; now?: Date; statementId?: string; reason?: string; checkDate?: string }): { raw: string; signature: string } {
  const body: GustoEvent = {
    uuid: i.id,
    event_type: i.kind === "ping" ? "webhook.test" : i.kind === "payroll.rejected" ? "payment.rejected" : "payroll.paid",
    resource_uuid: i.runId ?? "",
    timestamp: (i.now ?? new Date()).toISOString(),
    ...(i.kind === "payroll.paid" && i.checkDate ? { check_date: i.checkDate } : {}),
    ...(i.kind === "payroll.rejected" ? { ...(i.statementId ? { payment_idempotency_key: `statement:${i.statementId}` } : {}), reason: i.reason ?? "Rejected." } : {})
  };
  const raw = JSON.stringify(body);
  return { raw, signature: createHmac("sha256", i.secret).update(raw, "utf8").digest("hex") };
}

export function gustoEventToNeutral(parsed: unknown): NeutralEvent | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const p = parsed as Record<string, unknown>;
  if (typeof p.uuid !== "string" || typeof p.event_type !== "string") return null;
  const kind = p.event_type === "payroll.paid" ? "payroll.paid" : p.event_type === "payment.rejected" ? "payroll.rejected" : p.event_type === "webhook.test" ? "ping" : null;
  if (!kind) return null;
  const ref = typeof p.resource_uuid === "string" && p.resource_uuid.trim() !== "" ? p.resource_uuid.trim().slice(0, 80) : null;
  // A refusal names the payment by the desk's own key ("statement:<id>"), so only that statement is released.
  const key = typeof p.payment_idempotency_key === "string" && p.payment_idempotency_key.startsWith("statement:") ? p.payment_idempotency_key.slice("statement:".length, 120) : null;
  const reason = typeof p.reason === "string" && p.reason.trim() !== "" ? p.reason.trim().slice(0, 200) : null;
  const paidAt =
    kind === "payroll.paid"
      ? typeof p.check_date === "string" && p.check_date.trim()
        ? p.check_date.trim().slice(0, 40)
        : typeof p.paid_at === "string" && p.paid_at.trim()
          ? p.paid_at.trim().slice(0, 40)
          : null
      : null;
  return { id: p.uuid.slice(0, 120), kind, reference: ref, referenceId: kind === "payroll.rejected" ? key : null, stop: null, ...(kind === "payroll.rejected" ? { detail: reason } : {}), ...(paidAt ? { paidAt } : {}) };
}

// ── The adapter ──────────────────────────────────────────────────────────────────────────────

async function run(client: GustoClient, provider: string, input: In) {
  try {
    if (input.op === "status") {
      const query: GustoRunQuery = { run_id: input.reference, context: { sent_at: input.sentAt, as_of: input.asOf, payments: input.statements.map((s) => ({ idempotency_key: `statement:${s.id}`, worker_id: s.employeeId })) } };
      const out = normalizeGustoRun(await client.getRun(query));
      return out.ok ? ok<Out>({ ...out.data, found: true }) : out;
    }
    if (input.op === "lookup") {
      const found = await client.lookupRun({ context: { sent_at: input.sentAt, as_of: input.asOf, payments: input.statements.map((s) => ({ idempotency_key: s.idempotencyKey, worker_id: s.employeeId })) } });
      if (!found) return ok<Out>({ reference: "", found: false, state: "pending", payments: [] });
      const out = normalizeGustoRun(found);
      return out.ok ? ok<Out>({ ...out.data, found: true }) : out;
    }
    const { payments, unknown } = toGustoPayments(input);
    // Nothing is sent for a statement the company cannot pay; the whole batch waits, so a person fixes the worker's setup and sends it again.
    if (unknown.length > 0) return normalizeGusto({ run_id: "", payments: [] }, unknown);
    return normalizeGusto(await client.submitPayments({ payments }), unknown);
  } catch (e) {
    return e instanceof NotLive ? notImplemented(provider) : err("upstream_error", "Gusto did not answer.");
  }
}

const live: Adapter<In, Out> = ({ provider, input }) => run(liveGustoClient, provider, input);
const sandbox: Adapter<In, Out> = ({ provider, input }) => run(sandboxGustoClient, provider, input);

export const gustoAdapter: ProviderAdapter<In, Out> = { live, sandbox };
