import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { creditLeftCents, creditStateOf, creditStop, creditStopFields, creditStopText, drawCredits, mayPass, readCreditLimit, type CreditStop, type CreditUse } from "@/lib/customer-credit";
import type { Terminals } from "@/lib/scope";
import { paidMethodLabel } from "@/lib/pay-method";
import { recordAudit } from "./audit";
import { customerInScope, customerReachesOutside } from "./customers";
import { allowedFor } from "./scope";
import { currentWorkspaceId } from "./workspace";

/**
 * A customer's money with the fleet (Invoices review Phase 3): how much they owe and have booked (exposure, for the credit limit and hold, 3.3), and the credit kept for them when they paid
 * more than an invoice owed (3.2). Every write runs in the caller's transaction or one of its own, with its audit entry. The pure rules are in lib/customer-credit.ts.
 */
type Db = Prisma.TransactionClient | typeof prisma;
const cents = (d: Prisma.Decimal | number | null | undefined) => (d == null ? 0 : new Prisma.Decimal(d).times(100).toDecimalPlaces(0).toNumber());
const dollars = (c: number) => new Prisma.Decimal(c).dividedBy(100).toDecimalPlaces(2);
const usd = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ── Exposure, credit limit and hold (3.3) ───────────────────────────────────────────────────────

export type Exposure = { openCents: number; bookedCents: number; totalCents: number };

/**
 * What a customer owes and has booked, across every terminal (Chris Q-3A: company-wide, never narrowed by the header or a person's limit): open invoices (supplementals too) less what came in,
 * invoiced loads that have no record (older imports), and loads booked and not yet invoiced at their agreed rate and fuel surcharge (a TONU at its fee). A load or invoice counts as theirs when
 * it is linked to the record, or carries its name (any capitals) with no link at all. `exceptLoadId`: the load being booked or edited is not counted twice.
 */
export async function customerExposure(customer: { id: string; name: string }, workspaceId = currentWorkspaceId(), db: Db = prisma, exceptLoadId: string | null = null): Promise<Exposure> {
  const name = customer.name.trim();
  const rows = await db.$queryRaw<Array<{ open: Prisma.Decimal | null; legacy: Prisma.Decimal | null; booked: Prisma.Decimal | null }>>`
    WITH theirs AS (
      SELECT l."id" FROM "loads" l
      WHERE l."workspace_id" = ${workspaceId} AND (l."customer_id" = ${customer.id} OR (l."customer_id" IS NULL AND lower(btrim(l."broker_name")) = lower(${name})))
    )
    SELECT
      (SELECT COALESCE(SUM(i."total" - i."paid_total"), 0) FROM "invoices" i
        WHERE i."workspace_id" = ${workspaceId} AND i."kind" = 'invoice' AND i."status" = 'open'
          AND (i."customer_id" = ${customer.id}
            OR (i."customer_id" IS NULL AND EXISTS (SELECT 1 FROM "invoice_loads" il WHERE il."invoice_id" = COALESCE(i."supplement_of_id", i."id") AND il."load_id" IN (SELECT "id" FROM theirs))))) AS open,
      (SELECT COALESCE(SUM(COALESCE(l."invoiced_amount", 0) - COALESCE(l."paid_amount", 0)), 0) FROM "loads" l
        WHERE l."id" IN (SELECT "id" FROM theirs) AND l."deleted_at" IS NULL AND l."payment_status" = 'invoiced'
          AND NOT EXISTS (SELECT 1 FROM "invoice_loads" il JOIN "invoices" i ON i."id" = il."invoice_id" WHERE il."load_id" = l."id" AND i."status" <> 'void')) AS legacy,
      (SELECT COALESCE(SUM(CASE WHEN l."status" = 'tonu' THEN COALESCE(l."tonu_revenue", 0) ELSE l."quoted_revenue" + COALESCE(l."fuel_surcharge", 0) END), 0) FROM "loads" l
        WHERE l."id" IN (SELECT "id" FROM theirs) AND l."deleted_at" IS NULL AND l."payment_status" IS NULL
          AND l."status" IN ('draft', 'accepted', 'in_progress', 'completed', 'tonu') AND l."id" <> ${exceptLoadId ?? ""}) AS booked`;
  const r = rows[0];
  const openCents = Math.max(0, cents(r?.open)) + Math.max(0, cents(r?.legacy));
  const bookedCents = Math.max(0, cents(r?.booked));
  return { openCents, bookedCents, totalCents: openCents + bookedCents };
}

/** Who is booking: whether they bill, and whether they are an admin. Read by the action from the signed-in person, never from the browser. */
export type CreditWho = { bill: boolean; admin: boolean };
/** A reason given to book past a stop, with who gives it. */
export type CreditPass = { reason: string | null; who: CreditWho };
/** What the booking or edit is told when a stop is met: the stop, whether this person may pass it, and the words. */
export type CreditAsk = { stop: CreditStop; canPass: boolean; message: string };

/**
 * The credit check at booking and at an edit that moves an unbilled load to another customer (3.3), in the caller's transaction (after its desk lock, so two bookings at once count each
 * other). Passes when there is no stop, or the person may pass it and gave a reason (three letters or more): then `passed` is the stop, for the audit entry. Otherwise the ask.
 */
export async function creditGate(
  tx: Db,
  workspaceId: string,
  customerId: string,
  addingCents: number,
  exceptLoadId: string | null,
  pass: CreditPass | null
): Promise<{ ok: true; passed: CreditStop | null } | { ok: false; ask: CreditAsk }> {
  const c = await tx.customer.findFirst({ where: { id: customerId, workspaceId }, select: { id: true, name: true, creditLimit: true, creditHold: true, creditHoldReason: true } });
  if (!c || (!c.creditHold && c.creditLimit == null)) return { ok: true, passed: null };
  const exposure = await customerExposure(c, workspaceId, tx, exceptLoadId);
  const stop = creditStop(c.name, { limitCents: c.creditLimit == null ? null : cents(c.creditLimit), hold: c.creditHold, holdReason: c.creditHoldReason }, exposure.totalCents, Math.max(0, addingCents));
  if (!stop) return { ok: true, passed: null };
  const who = pass?.who ?? { bill: false, admin: false };
  const canPass = mayPass(stop, who);
  const reason = (pass?.reason ?? "").trim();
  if (canPass && reason.length >= 3) return { ok: true, passed: stop };
  return { ok: false, ask: { stop, canPass, message: canPass && reason.length > 0 ? "Say why in a few more words." : creditStopText(stop, who) } };
}

/** The audit entry for a stop passed with a reason: on the load, named for the customer. */
export async function auditCreditPass(tx: Db, x: { workspaceId: string; stop: CreditStop; reason: string; loadId: string; loadNumber: string | null; via: string; now: Date }): Promise<void> {
  await recordAudit(
    {
      entity: "load",
      action: "credit_limit_override",
      loadId: x.loadId,
      loadNumber: x.loadNumber,
      summary: `${x.stop.customer}: ${x.via} ${x.stop.kind === "hold" ? "while on credit hold" : "past the credit limit"}`,
      reason: x.reason,
      before: null,
      after: { Customer: x.stop.customer, ...creditStopFields(x.stop) },
      at: x.now,
      workspaceId: x.workspaceId
    },
    tx
  );
}

/**
 * Set a customer's credit limit and hold (3.3). Its own write, never part of the customer form, so only someone who bills changes them (the action asks for `bill`; an admin bills): a
 * dispatcher cannot lift a hold just before booking. A hold needs its reason. Someone limited to some terminals does not change a customer whose loads reach terminals they do not work
 * (Customers Q4). `version` is the record's updatedAt as the form read it. Audited customer_credit_set.
 */
export async function saveCustomerCreditTerms(
  id: string,
  input: { limit: string; hold: boolean; holdReason: string; version?: string | null },
  now = new Date(),
  workspaceId = currentWorkspaceId(),
  allowed?: Terminals
): Promise<{ ok: true } | { ok: false; error: string; errors?: Record<string, string> }> {
  const scope = await allowedFor(workspaceId, allowed);
  const limit = readCreditLimit(input.limit);
  if (!limit.ok) return { ok: false, error: limit.error, errors: { limit: limit.error } };
  const hold = input.hold === true;
  const holdReason = (input.holdReason ?? "").trim().slice(0, 200);
  if (hold && holdReason.length < 3) return { ok: false, error: "Say why the customer is on hold.", errors: { holdReason: "Say why the customer is on hold." } };
  const c = await prisma.customer.findFirst({ where: { id, workspaceId } });
  if (!c || !(await customerInScope(c, scope, workspaceId))) return { ok: false, error: "That customer does not exist." };
  if (await customerReachesOutside(c, scope, workspaceId)) return { ok: false, error: "This customer has loads in terminals you do not work. Someone who works every terminal can change their credit." };
  const before = { limit: c.creditLimit == null ? null : cents(c.creditLimit), hold: c.creditHold, reason: c.creditHoldReason };
  const after = { limit: limit.cents, hold, reason: hold ? holdReason : null };
  if (before.limit === after.limit && before.hold === after.hold && (before.reason ?? null) === (after.reason ?? null)) return { ok: true };
  const words = (v: typeof before) => ({ "Credit limit": v.limit == null ? "No limit" : usd(v.limit), "Credit hold": v.hold ? `On${v.reason ? ` (${v.reason})` : ""}` : "Off" });
  const done = await prisma.$transaction(async (tx) => {
    const claimed = await tx.customer.updateMany({
      where: { id, workspaceId, ...(input.version ? { updatedAt: new Date(new Prisma.Decimal(input.version).toNumber()) } : {}) },
      data: { creditLimit: limit.cents == null ? null : dollars(limit.cents), creditHold: hold, creditHoldReason: hold ? holdReason : null }
    });
    if (claimed.count !== 1) return false;
    const changed: string[] = [];
    if (before.limit !== after.limit) changed.push(after.limit == null ? "limit removed" : `limit ${usd(after.limit)}`);
    if (before.hold !== after.hold) changed.push(after.hold ? "put on hold" : "hold lifted");
    else if (after.hold && before.reason !== after.reason) changed.push("hold reason changed");
    await recordAudit({ entity: "customer", entityId: id, action: "customer_credit_set", summary: `${c.name}: credit ${changed.join(", ")}`, reason: hold && !before.hold ? holdReason : null, before: words(before), after: words(after), at: now, workspaceId }, tx);
    return true;
  });
  return done ? { ok: true } : { ok: false, error: "This customer changed since you opened it. Reload and try again." };
}

// ── Customer credit (3.2) ────────────────────────────────────────────────────────────────────

/** Taking back a payment whose credit is already used: refused, with the credit's words. */
export class CreditUsed extends Error {
  constructor(readonly customer: string, readonly usedCents: number) {
    super("credit used");
  }
}
export const creditUsedText = (e: CreditUsed) => `This payment left ${e.customer} a credit, and ${usd(e.usedCents)} of it is already used or refunded. Take that back first.`;

/** Not enough credit left for what is asked (read again under the row locks). */
export class CreditShort extends Error {
  constructor(readonly customer: string, readonly leftCents: number) {
    super("credit short");
  }
}

/** The credit a payment's extra is kept as, in the caller's transaction, with its audit entry. Returns its id. */
export async function keepAsCreditTx(
  tx: Db,
  x: { workspaceId: string; customerId: string; amountCents: number; source: "overpayment" | "remittance"; receivedAt: Date; method: string | null; reference?: string | null; payer?: string | null; invoiceId: string | null; invoiceNumber: string | null; paymentId: string | null; loadId: string | null; now: Date }
): Promise<string> {
  const c = await tx.customer.findFirst({ where: { id: x.customerId, workspaceId: x.workspaceId }, select: { name: true } });
  if (!c) throw new Error("credit for a customer that is not on the desk");
  const made = await tx.customerCredit.create({
    data: {
      workspaceId: x.workspaceId,
      customerId: x.customerId,
      amount: dollars(x.amountCents),
      source: x.source,
      receivedAt: x.receivedAt,
      method: x.method,
      reference: x.reference?.trim() || null,
      payer: x.payer?.trim() || null,
      invoiceId: x.invoiceId,
      paymentId: x.paymentId
    },
    select: { id: true }
  });
  await recordAudit(
    {
      entity: "customer",
      entityId: x.customerId,
      action: "customer_credit_kept",
      loadId: x.loadId,
      summary: `${usd(x.amountCents)} kept as ${c.name}'s credit${x.source === "overpayment" && x.invoiceNumber ? `: it came in over ${x.invoiceNumber}` : ": left over from a payment"}`,
      before: null,
      after: { Credit: usd(x.amountCents), Customer: c.name, ...(x.invoiceNumber ? { "Came in over": x.invoiceNumber } : {}), ...(x.method ? { Method: paidMethodLabel(x.method) } : {}), ...(x.reference?.trim() ? { Reference: x.reference.trim() } : {}) },
      at: x.now,
      workspaceId: x.workspaceId
    },
    tx
  );
  return made.id;
}

async function usesOf(tx: Db, creditId: string): Promise<CreditUse[]> {
  return (await tx.customerCreditUse.findMany({ where: { creditId }, select: { kind: true, amount: true } })).map((u) => ({ kind: u.kind as CreditUse["kind"], cents: cents(u.amount) }));
}

async function restate(tx: Db, creditId: string): Promise<void> {
  const c = await tx.customerCredit.findUnique({ where: { id: creditId }, select: { amount: true, status: true } });
  if (!c || c.status === "void") return;
  const state = creditStateOf(cents(c.amount), await usesOf(tx, creditId));
  if (state !== c.status) await tx.customerCredit.update({ where: { id: creditId }, data: { status: state } });
}

/**
 * Taking back the payment a credit came in with (a bounced check bounced all of it): the credit goes too while none of it is used; once any is applied or refunded it is refused
 * (CreditUsed), so the money is never counted twice. In the caller's transaction. Returns the credit's amount voided, or null when the payment brought none.
 */
export async function voidCreditOfPaymentTx(tx: Db, workspaceId: string, paymentId: string, why: string, now: Date, loadId: string | null): Promise<number | null> {
  const credit = await tx.customerCredit.findFirst({ where: { workspaceId, paymentId, status: { not: "void" } }, include: { customer: { select: { name: true } } } });
  if (!credit) return null;
  const used = (await usesOf(tx, credit.id)).reduce((s, u) => s + u.cents, 0);
  if (used > 0) throw new CreditUsed(credit.customer.name, used);
  const v = await tx.customerCredit.updateMany({ where: { id: credit.id, status: "open" }, data: { status: "void", voidedAt: now, voidReason: why } });
  if (v.count !== 1) throw new CreditUsed(credit.customer.name, cents(credit.amount));
  await recordAudit(
    { entity: "customer", entityId: credit.customerId, action: "customer_credit_voided", loadId, summary: `${credit.customer.name}'s credit of ${usd(cents(credit.amount))} voided: the payment it came in with was taken back`, reason: why, before: { Credit: usd(cents(credit.amount)), Status: "Open" }, after: { Credit: usd(cents(credit.amount)), Status: "Void" }, at: now, workspaceId },
    tx
  );
  return cents(credit.amount);
}

/** Taking back a payment made from a customer's credit: what it used goes back on the credit. In the caller's transaction. Returns the cents put back. */
export async function restoreCreditUsesTx(tx: Db, workspaceId: string, paymentRef: string): Promise<number> {
  const uses = await tx.customerCreditUse.findMany({ where: { workspaceId, paymentRef, kind: "applied" }, select: { id: true, creditId: true, amount: true } });
  if (uses.length === 0) return 0;
  await tx.customerCreditUse.deleteMany({ where: { id: { in: uses.map((u) => u.id) } } });
  for (const id of new Set(uses.map((u) => u.creditId))) await restate(tx, id);
  return uses.reduce((s, u) => s + cents(u.amount), 0);
}

/**
 * Spend from a customer's open credits, oldest first, for one invoice payment (`paymentRef` is that payment's external id). Each credit drawn on gets a use row. The credits are locked and
 * read again here, so two payments at once cannot spend the same dollar. Throws CreditShort when they hold less than asked.
 */
export async function drawFromCreditsTx(tx: Db, x: { workspaceId: string; customerId: string; amountCents: number; invoiceId: string; paymentRef: string; at: Date }): Promise<void> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "customer_credits" WHERE "workspace_id" = ${x.workspaceId} AND "customer_id" = ${x.customerId} AND "status" = 'open' ORDER BY "received_at" ASC, "id" ASC FOR UPDATE`;
  const open = await tx.customerCredit.findMany({ where: { id: { in: locked.map((r) => r.id) } }, include: { uses: { select: { kind: true, amount: true } } }, orderBy: [{ receivedAt: "asc" }, { id: "asc" }] });
  const credits = open.map((c) => ({ id: c.id, leftCents: creditLeftCents(cents(c.amount), c.uses.map((u) => ({ kind: u.kind as CreditUse["kind"], cents: cents(u.amount) }))) }));
  const draws = drawCredits(credits, x.amountCents);
  if (!draws) {
    const name = (await tx.customer.findUnique({ where: { id: x.customerId }, select: { name: true } }))?.name ?? "This customer";
    throw new CreditShort(name, credits.reduce((s, c) => s + Math.max(0, c.leftCents), 0));
  }
  for (const d of draws) {
    await tx.customerCreditUse.create({ data: { workspaceId: x.workspaceId, creditId: d.id, kind: "applied", amount: dollars(d.cents), invoiceId: x.invoiceId, paymentRef: x.paymentRef, usedAt: x.at } });
    await restate(tx, d.id);
  }
}

/**
 * Mark (part of) what is left of a credit refunded: the fleet gave it back outside the desk; the desk records it and moves no money. Needs a reason. Blank amount is all that is left.
 * Audited customer_credit_refunded.
 */
export async function markCreditRefunded(
  creditId: string,
  input: { amount?: number; reason: string; refundedOn?: Date },
  now = new Date(),
  workspaceId = currentWorkspaceId(),
  allowed?: Terminals
): Promise<{ ok: true } | { ok: false; error: string }> {
  const scope = await allowedFor(workspaceId, allowed);
  const why = (input.reason ?? "").trim().slice(0, 200);
  if (why.length < 3) return { ok: false, error: "Say how it was given back (a check number, the ACH) and why." };
  const credit = await prisma.customerCredit.findFirst({ where: { id: creditId, workspaceId }, include: { customer: true, uses: { select: { kind: true, amount: true } } } });
  if (!credit || !(await customerInScope(credit.customer, scope, workspaceId))) return { ok: false, error: "That credit does not exist." };
  if (credit.status !== "open") return { ok: false, error: "Nothing is left of that credit." };
  const left = creditLeftCents(cents(credit.amount), credit.uses.map((u) => ({ kind: u.kind as CreditUse["kind"], cents: cents(u.amount) })));
  const want = input.amount == null ? left : new Prisma.Decimal(input.amount).times(100).toDecimalPlaces(0).toNumber();
  if (!(want > 0) || want > left) return { ok: false, error: `${usd(left)} is left of this credit, so the refund can be at most that.` };
  const ok = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "customer_credits" WHERE "id" = ${creditId} FOR UPDATE`;
    const fresh = creditLeftCents(cents(credit.amount), await usesOf(tx, creditId));
    if (fresh !== left) return false;
    await tx.customerCreditUse.create({ data: { workspaceId, creditId, kind: "refunded", amount: dollars(want), reason: why, usedAt: input.refundedOn ?? now } });
    await restate(tx, creditId);
    await recordAudit(
      { entity: "customer", entityId: credit.customerId, action: "customer_credit_refunded", summary: `${usd(want)} of ${credit.customer.name}'s credit marked refunded${want < left ? `; ${usd(left - want)} still left` : ""}`, reason: why, before: { "Credit left": usd(left) }, after: { "Credit left": usd(left - want), Refunded: usd(want) }, at: now, workspaceId },
      tx
    );
    return true;
  });
  return ok ? { ok: true } : { ok: false, error: "That credit changed while you were looking at it. Reload and try again." };
}

export type CreditView = {
  id: string;
  amount: number;
  left: number;
  status: string;
  source: string;
  receivedAt: Date;
  method: string | null;
  reference: string | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
  uses: Array<{ kind: string; amount: number; at: Date; invoiceId: string | null; invoiceNumber: string | null; reason: string | null }>;
};

/** A customer's credits for their page, newest first, with what is left of each and where it went. Void ones are left off. */
export async function customerCredits(customerId: string, workspaceId = currentWorkspaceId()): Promise<{ leftTotal: number; credits: CreditView[] }> {
  const rows = await prisma.customerCredit.findMany({ where: { workspaceId, customerId, status: { not: "void" } }, include: { uses: { orderBy: { usedAt: "asc" } } }, orderBy: [{ receivedAt: "desc" }, { id: "desc" }], take: 200 });
  const invoiceIds = [...new Set([...rows.map((r) => r.invoiceId), ...rows.flatMap((r) => r.uses.map((u) => u.invoiceId))].filter((x): x is string => !!x))];
  const numbers = new Map((await prisma.invoice.findMany({ where: { workspaceId, id: { in: invoiceIds } }, select: { id: true, number: true } })).map((i) => [i.id, i.number]));
  const credits = rows.map((r) => {
    const uses = r.uses.map((u) => ({ kind: u.kind as CreditUse["kind"], cents: cents(u.amount) }));
    return {
      id: r.id,
      amount: cents(r.amount) / 100,
      left: creditLeftCents(cents(r.amount), uses) / 100,
      status: r.status,
      source: r.source,
      receivedAt: r.receivedAt,
      method: r.method,
      reference: r.reference,
      invoiceId: r.invoiceId,
      invoiceNumber: r.invoiceId ? (numbers.get(r.invoiceId) ?? null) : null,
      uses: r.uses.map((u) => ({ kind: u.kind, amount: cents(u.amount) / 100, at: u.usedAt, invoiceId: u.invoiceId, invoiceNumber: u.invoiceId ? (numbers.get(u.invoiceId) ?? null) : null, reason: u.reason }))
    };
  });
  return { leftTotal: credits.reduce((s, c) => s.plus(c.status === "open" ? c.left : 0), new Prisma.Decimal(0)).toDecimalPlaces(2).toNumber(), credits };
}

/** The customers that have credit left, for Apply a payment's "From a customer's credit": within the person's terminals, most left first. */
export async function customersWithCredit(workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<Array<{ id: string; name: string; left: number }>> {
  const scope = await allowedFor(workspaceId, allowed);
  const rows = await prisma.customerCredit.findMany({ where: { workspaceId, status: "open" }, include: { customer: true, uses: { select: { kind: true, amount: true } } } });
  const by = new Map<string, { id: string; name: string; cents: number; c: (typeof rows)[number]["customer"] }>();
  for (const r of rows) {
    const left = creditLeftCents(cents(r.amount), r.uses.map((u) => ({ kind: u.kind as CreditUse["kind"], cents: cents(u.amount) })));
    const cur = by.get(r.customerId) ?? { id: r.customerId, name: r.customer.name, cents: 0, c: r.customer };
    cur.cents += Math.max(0, left);
    by.set(r.customerId, cur);
  }
  const out: Array<{ id: string; name: string; left: number }> = [];
  for (const v of by.values()) if (v.cents > 0 && (await customerInScope(v.c, scope, workspaceId))) out.push({ id: v.id, name: v.name, left: v.cents / 100 });
  return out.sort((a, b) => b.left - a.left || a.name.localeCompare(b.name));
}
