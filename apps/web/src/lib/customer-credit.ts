/**
 * A customer's money with the fleet, the pure parts (Invoices review Phase 3). Two things live here:
 *
 *   Credit limit and hold (3.3, Chris Q-3A 2026-12-06). Exposure is what the customer owes now (open invoices, supplementals included) plus the loads booked for them and not yet invoiced,
 *   counted across every terminal. Booking past the limit is a caution that someone who bills (or an admin) can pass with a reason; a credit hold is a refusal only an admin can pass.
 *   Both passes are audited as credit_limit_override.
 *
 *   Customer credit (3.2, Q-3B). Money a customer paid that no invoice owes is kept as their credit, used on later invoices or marked refunded. Its state follows from what is left.
 *
 * Whole cents throughout. Pure: no database, no React.
 */

export type CreditTerms = { limitCents: number | null; hold: boolean; holdReason: string | null };

/** What stops a booking for this customer: their hold, or passing their limit with this load. */
export type CreditStop =
  | { kind: "hold"; customer: string; reason: string | null; exposureCents: number; addingCents: number }
  | { kind: "limit"; customer: string; limitCents: number; exposureCents: number; addingCents: number };

/** Who may book past a stop: a hold only an admin; a limit anyone who bills (an admin bills). */
export const mayPass = (stop: CreditStop, who: { bill: boolean; admin: boolean }): boolean => (stop.kind === "hold" ? who.admin : who.bill || who.admin);

/** The stop a booking of `addingCents` meets, or null. A hold stops every booking; a limit only the one that takes exposure past it (reaching it exactly is within it). */
export function creditStop(customer: string, terms: CreditTerms, exposureCents: number, addingCents: number): CreditStop | null {
  if (terms.hold) return { kind: "hold", customer, reason: terms.holdReason, exposureCents, addingCents };
  if (terms.limitCents != null && exposureCents + addingCents > terms.limitCents) return { kind: "limit", customer, limitCents: terms.limitCents, exposureCents, addingCents };
  return null;
}

const usd = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The sentence for a stop: what the customer owes and has booked, what this adds, and who can book past it. */
export function creditStopText(stop: CreditStop, who: { bill: boolean; admin: boolean }): string {
  const owes = `${stop.customer} has ${usd(stop.exposureCents)} open and booked`;
  if (stop.kind === "hold") {
    const base = `${stop.customer} is on credit hold${stop.reason ? ` (${stop.reason})` : ""}. ${owes}.`;
    return mayPass(stop, who) ? `${base} Say why you are booking it anyway.` : `${base} Only an admin can book a load for them while the hold is on.`;
  }
  const after = stop.exposureCents + stop.addingCents;
  const base = `${owes}; this load makes it ${usd(after)}, over their ${usd(stop.limitCents)} credit limit by ${usd(after - stop.limitCents)}.`;
  return mayPass(stop, who) ? `${base} Say why you are booking it anyway.` : `${base} Someone who bills can book it past the limit, or raise the limit.`;
}

/** The audit fields of a stop passed with a reason. */
export function creditStopFields(stop: CreditStop): Record<string, string> {
  return stop.kind === "hold"
    ? { "Credit hold": stop.reason ? `On (${stop.reason})` : "On", "Open and booked": usd(stop.exposureCents), "This load": usd(stop.addingCents) }
    : { "Credit limit": usd(stop.limitCents), "Open and booked": usd(stop.exposureCents), "This load": usd(stop.addingCents), "Over by": usd(stop.exposureCents + stop.addingCents - stop.limitCents) };
}

/** A credit limit as typed: whole dollars or dollars and cents, commas and a $ allowed; blank is no limit. */
export function readCreditLimit(raw: string | null | undefined): { ok: true; cents: number | null } | { ok: false; error: string } {
  const s = (raw ?? "").trim().replace(/,/g, "").replace(/^\$/, "");
  if (s === "") return { ok: true, cents: null };
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) return { ok: false, error: "Type the limit in dollars, like 25,000. Leave it blank for no limit." };
  return { ok: true, cents: Math.round(Number(s) * 100) };
}

// ── Customer credit ───────────────────────────────────────────────────────────────────────────

export type CreditUse = { kind: "applied" | "refunded"; cents: number };
export type CreditState = "open" | "applied" | "refunded" | "void";

/** What is left of a credit: its amount less every use. */
export const creditLeftCents = (amountCents: number, uses: readonly CreditUse[]): number => amountCents - uses.reduce((s, u) => s + u.cents, 0);

/** A credit's state from its uses: open while some is left; used up, refunded when any of it was given back, else applied. */
export function creditStateOf(amountCents: number, uses: readonly CreditUse[]): Exclude<CreditState, "void"> {
  if (creditLeftCents(amountCents, uses) > 0) return "open";
  return uses.some((u) => u.kind === "refunded") ? "refunded" : "applied";
}

export const CREDIT_STATE_LABEL: Record<CreditState, string> = { open: "Open", applied: "Used on invoices", refunded: "Refunded", void: "Void" };
export const CREDIT_SOURCE_LABEL: Record<string, string> = { overpayment: "Paid over an invoice", remittance: "Left over from a payment" };

/**
 * Spend `wantCents` from a customer's open credits, oldest first: how much from each. Null when they hold less than that together.
 */
export function drawCredits(credits: ReadonlyArray<{ id: string; leftCents: number }>, wantCents: number): Array<{ id: string; cents: number }> | null {
  const out: Array<{ id: string; cents: number }> = [];
  let need = wantCents;
  for (const c of credits) {
    if (need <= 0) break;
    if (c.leftCents <= 0) continue;
    const take = Math.min(c.leftCents, need);
    out.push({ id: c.id, cents: take });
    need -= take;
  }
  return need > 0 ? null : out;
}
