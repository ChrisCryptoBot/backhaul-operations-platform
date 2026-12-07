import { invoiceTotalDue } from "@/truelane/lib/invoice";
import { readWhole } from "./numbers";
import { deskDaysBetween } from "./overdue";
import { activeTz } from "./tz";

/**
 * Billing a delivered load: what must be true first, the lines that make the total, and the reminder to send when it is late. Pure, so the
 * dialog totals it as you type with the same TrueLane function the server uses to bill.
 */
export type InvoiceLine = { label: string; amount: number };

/**
 * What a load bills on. A delivered load bills its rate, fuel surcharge and extras; a truck-ordered-not-used (TONU) load bills its fee and nothing else: no line haul, no fuel
 * surcharge, no detention (nothing was hauled). Both can be invoiced; a cancelled load, one still on the road, and a saved quote cannot.
 */
export type BasisLoad = { status: string; quotedRevenue: number; fuelSurcharge: number; tonuRevenue: number | null };
export const canInvoiceStatus = (status: string, tonuRevenue: number | null): boolean => status === "completed" || (status === "tonu" && (tonuRevenue ?? 0) > 0);
export function invoiceBasis(l: BasisLoad): { tonu: boolean; rate: number; surcharge: number; label: string } {
  const tonu = l.status === "tonu";
  return tonu ? { tonu, rate: l.tonuRevenue ?? 0, surcharge: 0, label: "TONU fee" } : { tonu, rate: l.quotedRevenue, surcharge: l.fuelSurcharge, label: "Line haul" };
}

export type ReadinessLoad = {
  status: string;
  brokerName: string | null;
  loadNumber: string | null;
  brokerEmail: string | null;
  brokerPhone: string | null;
  closedWithoutPod: boolean | null;
  podNote: string | null;
  /** How many delivery stops have no proof-of-delivery file on the load; absent when not known. */
  podStopsMissing?: number | null;
  quotedRevenue: number;
  /** What the broker actually paid for the linehaul, when that was entered at delivery. The invoice still bills the agreed rate. */
  paidLinehaul?: number | null;
  /** Another load of the same customer, already invoiced, with the same rate confirmation or BOL number: perhaps the same freight entered twice. */
  alreadyBilled?: AlreadyBilled | null;
  /** The fleet invoices only with the proof of delivery on file (Settings, Invoices review 2.1): a load without it is blocked, not cautioned. */
  podRequired?: boolean;
};

/** The blocker a missing proof of delivery raises when the fleet requires it (2.1). "Invoice without POD", with a reason, lifts only this one. */
export const POD_REQUIRED_BLOCKER = "No proof of delivery on file, and this desk invoices only with it. Add the POD, or invoice without it and say why.";

/** Whether a delivered load lacks its proof of delivery: closed without one, or a delivery stop with no file. A TONU never needs one. */
export const podMissing = (l: Pick<ReadinessLoad, "status" | "closedWithoutPod" | "podStopsMissing" | "podNote">): boolean =>
  l.status !== "tonu" && (!!l.closedWithoutPod || (l.podStopsMissing ?? 0) > 0 || (l.podStopsMissing == null && !l.podNote?.trim()));

/** The blockers left once an "Invoice without POD" reason is given: the POD one is lifted, every other stays. */
export const blockersAfterPodOverride = (blockers: string[], override: boolean): string[] => (override ? blockers.filter((b) => b !== POD_REQUIRED_BLOCKER) : blockers);

/** The invoice that already carries this load's rate confirmation or BOL number for the same customer. */
export type AlreadyBilled = { what: "rate con" | "BOL"; value: string; invoiceNumber: string | null; loadNumber: string | null };

/** What stops an invoice, and what only deserves a second look. A blocker would produce an invoice nobody can pay. */
export function invoiceReadiness(l: ReadinessLoad): { blockers: string[]; cautions: string[] } {
  const blockers: string[] = [];
  const cautions: string[] = [];
  const tonu = l.status === "tonu";
  if (l.status !== "completed" && !tonu) blockers.push("The load has to be delivered first.");
  if (!l.brokerName?.trim()) blockers.push("Who is it billed to? Add the customer on the load.");
  if (!l.loadNumber?.trim()) blockers.push("The invoice needs the load number. Add it on the load.");
  if (!(l.quotedRevenue > 0)) blockers.push(tonu ? "The TONU has no fee to bill." : "The load has no rate to bill.");
  // The invoice bills what was agreed; a different amount paid at delivery stays a short pay (or an over pay) against it, where the receivables can see it.
  if (!tonu && l.paidLinehaul != null && l.paidLinehaul > 0 && Math.abs(l.paidLinehaul - l.quotedRevenue) > 1) {
    const f = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    cautions.push(`The linehaul paid at delivery was ${f(l.paidLinehaul)}, not the agreed ${f(l.quotedRevenue)}. The invoice bills the agreed rate, so what comes in shows as ${l.paidLinehaul < l.quotedRevenue ? "short" : "over"} against it.`);
  }
  if (l.alreadyBilled) {
    const a = l.alreadyBilled;
    cautions.push(`${a.what === "rate con" ? "Rate con" : "BOL"} ${a.value} is already on ${a.invoiceNumber ?? "an invoice"}${a.loadNumber ? ` (load ${a.loadNumber})` : ""} for this customer. Check this is not the same freight billed twice.`);
  }
  if (!l.brokerEmail?.trim() && !l.brokerPhone?.trim()) cautions.push("No contact for the customer's accounts team. Add an email or phone on the load so the invoice can be chased.");
  // A TONU delivered nothing, so there is no proof of delivery to ask for.
  if (tonu) return { blockers, cautions };
  if (l.podRequired && podMissing(l)) {
    blockers.push(POD_REQUIRED_BLOCKER);
    return { blockers, cautions };
  }
  if (l.closedWithoutPod) cautions.push("Closed without proof of delivery. Many customers hold payment until they have it.");
  else if ((l.podStopsMissing ?? 0) > 0) cautions.push("No proof of delivery file is kept on the load. Customers usually want it before they pay, and a factoring company will not buy the invoice without it.");
  else if (!l.podNote?.trim() && l.podStopsMissing == null) cautions.push("No note on the proof of delivery. Customers usually want it before they pay.");
  return { blockers, cautions };
}

/** How an invoice reached the customer (Invoices review 2.2). The factor's own send stamps "factor". */
export const SENT_VIAS = ["email", "portal", "factor", "mail", "other"] as const;
export type SentVia = (typeof SENT_VIAS)[number];
export const SENT_VIA_LABEL: Record<SentVia, string> = { email: "Email", portal: "Customer portal", factor: "Factor", mail: "Mail", other: "Other" };
export const isSentVia = (v: unknown): v is SentVia => typeof v === "string" && (SENT_VIAS as readonly string[]).includes(v);

export type BilledExtra = {
  id: string;
  label: string;
  amount: number;
  reason: string;
  at: string;
  kind: "stop_off" | "other";
};

export function parseBilledExtras(raw: unknown): BilledExtra[] {
  if (!Array.isArray(raw)) return [];
  const out: BilledExtra[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const amount = typeof o.amount === "number" ? o.amount : Number(o.amount);
    const label = typeof o.label === "string" ? o.label.trim() : "";
    if (!label || !Number.isFinite(amount) || amount <= 0) continue;
    out.push({
      id: typeof o.id === "string" && o.id ? o.id : label,
      label: label.slice(0, 80),
      amount: Number(amount.toFixed(2)),
      reason: typeof o.reason === "string" ? o.reason : "",
      at: typeof o.at === "string" ? o.at : "",
      kind: o.kind === "stop_off" ? "stop_off" : "other"
    });
  }
  return out;
}

/**
 * Extras on the load that have not yet been billed on the primary invoice or any non-void supplemental invoice.
 * Matched 1:1 on lowercased label and exact cent amount so multiple charges don't collapse.
 */
export function unbilledExtrasOf(
  extras: readonly BilledExtra[],
  billedLines: ReadonlyArray<{ label: string; amount: number }>
): BilledExtra[] {
  if (extras.length === 0) return [];
  const remaining = billedLines.map((l) => ({ key: l.label.trim().toLowerCase(), cents: Math.round(l.amount * 100), used: false }));
  const unbilled: BilledExtra[] = [];
  for (const e of extras) {
    const k = e.label.trim().toLowerCase();
    const c = Math.round(e.amount * 100);
    const match = remaining.find((r) => !r.used && r.key === k && r.cents === c);
    if (match) match.used = true;
    else unbilled.push(e);
  }
  return unbilled;
}

export type InvoiceForm = { number: string; terms: string; detention: boolean; lumper: string; layover: string; otherLabel: string; other: string; /** The day it went to the customer, YYYY-MM-DD on the desk's calendar; blank is today. */ date?: string };
export type InvoiceContext = { rate: number; surcharge: number; detention: number; defaultTerms: number; /** What the rate is called on the invoice: "Line haul", or "TONU fee". */ rateLabel?: string; /** Unbilled stop-change / reconsignment extras on the load. */ billedExtras?: InvoiceLine[] };
export type InvoiceCheck = { ok: true; value: { number: string; terms: number; lines: InvoiceLine[]; total: number } } | { ok: false; errors: Record<string, string> };

/** Dollars and cents as typed: digits with at most two after the point. Read as text, never by multiplying by 100 (19.99 * 100 is 1998.9999999999998), so 19.99, 8.20 and 1.15 are all fine. */
const dollars = (raw: string): { n: number; bad: boolean } => {
  const s = raw.trim().replace(/,/g, "");
  if (s === "") return { n: 0, bad: false };
  const n = Number(s);
  const bad = !/^\d+(\.\d{1,2})?$/.test(s) || !Number.isFinite(n) || n > 100000;
  return { n: bad ? 0 : n, bad };
};

/**
 * The amount typed for a payment: blank means what is still owed (the server works it out); otherwise plain dollars and cents, read as text so nothing like 1e3 or 0x10 slips through
 * as a number. Pure.
 */
export function typedPayment(raw: string): { ok: true; amount: number | undefined } | { ok: false; error: string } {
  const s = (raw ?? "").trim().replace(/,/g, "").replace(/^\$/, "");
  if (s === "") return { ok: true, amount: undefined };
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) return { ok: false, error: "Type the amount that came in as dollars and cents, like 1,250.50." };
  return { ok: true, amount: Number(s) };
}

/** Names an invoice line already has (compared in lower case): an "other" charge may not take one of them. */
export const RESERVED_LABELS = ["line haul", "tonu fee", "fuel surcharge", "detention", "lumper", "layover"];

export function validateInvoice(form: InvoiceForm, ctx: InvoiceContext): InvoiceCheck {
  const errors: Record<string, string> = {};
  const number = form.number.trim();
  if (number === "") errors.number = "Give the invoice a number.";
  else if (number.length > 40) errors.number = "40 characters at most.";
  // Read strictly (lib/numbers.ts readWhole, Invoices review Phase 5): Number() took "0x1F" as 31 and "1e1" as 10.
  const typedTerms = readWhole(form.terms);
  const terms = typedTerms ?? ctx.defaultTerms;
  if (!Number.isInteger(terms) || terms < 0 || terms > 120) errors.terms = "Whole days, 0 to 120.";
  const lumper = dollars(form.lumper);
  const layover = dollars(form.layover);
  const other = dollars(form.other);
  if (lumper.bad) errors.lumper = "Dollars and cents, 0 to 100,000.";
  if (layover.bad) errors.layover = "Dollars and cents, 0 to 100,000.";
  if (other.bad) errors.other = "Dollars and cents, 0 to 100,000.";
  if (other.n > 0 && form.otherLabel.trim() === "") errors.otherLabel = "Say what the extra charge is for.";
  if (form.otherLabel.trim().length > 40) errors.otherLabel = "40 characters at most.";
  // A line called "Detention" or "Line haul" would be read as that charge (the detention billed, the rate) and could double a line already on the invoice.
  if (other.n > 0 && RESERVED_LABELS.includes(form.otherLabel.trim().toLowerCase())) errors.otherLabel = "That name is already a line of its own. Use the field for it, or call this something else.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const extras: InvoiceLine[] = [];
  if (form.detention && ctx.detention > 0) extras.push({ label: "Detention", amount: ctx.detention });
  if (lumper.n > 0) extras.push({ label: "Lumper", amount: lumper.n });
  if (layover.n > 0) extras.push({ label: "Layover", amount: layover.n });
  if (other.n > 0) extras.push({ label: form.otherLabel.trim(), amount: other.n });
  for (const extra of ctx.billedExtras ?? []) {
    if (extra.amount > 0 && extra.label.trim()) {
      extras.push({ label: extra.label.trim().slice(0, 80), amount: Number(extra.amount.toFixed(2)) });
    }
  }
  const total = invoiceTotalDue({ quotedRevenue: ctx.rate, fuelSurcharge: ctx.surcharge > 0 ? ctx.surcharge : null }, extras);
  const lines: InvoiceLine[] = [{ label: ctx.rateLabel ?? "Line haul", amount: ctx.rate }, ...(ctx.surcharge > 0 ? [{ label: "Fuel surcharge", amount: ctx.surcharge }] : []), ...extras];
  return { ok: true, value: { number, terms, lines, total } };
}

/**
 * What is still owed on an invoice that is out: the invoice less what has come in so far, in whole cents. An invoice with no amount (billed before amounts were kept) has none to
 * subtract from and is returned as it is, for the caller to fall back on the load's rate. When supplemental balances or credits are passed, the owed balance includes open
 * supplemental invoices even when the parent invoice is already paid in full.
 */
export function owedOf(
  invoiced: number | null,
  received: number | null,
  opts?: { supplementalOpen?: number; credits?: number; parentPaid?: boolean }
): number | null {
  const cents = (n: number) => Number((n * 100).toFixed(0));
  if (!opts) {
    if (invoiced == null) return null;
    return Math.max(0, cents(invoiced) - cents(received ?? 0)) / 100;
  }
  const parentCents = opts.parentPaid || invoiced == null ? 0 : Math.max(0, cents(invoiced) - cents(received ?? 0));
  const suppCents = Math.max(0, cents(opts.supplementalOpen ?? 0));
  const creditCents = Math.max(0, cents(opts.credits ?? 0));
  if (invoiced == null && suppCents === 0) return null;
  return Math.max(0, parentCents + suppCents - creditCents) / 100;
}

export const SUPPLEMENTAL_KINDS = ["detention", "layover", "lumper", "linehaul", "stop_off", "other"] as const;
export type SupplementalKind = (typeof SUPPLEMENTAL_KINDS)[number];
export const SUPPLEMENTAL_KIND_LABEL: Record<SupplementalKind, string> = {
  detention: "Detention",
  layover: "Layover",
  lumper: "Lumper",
  linehaul: "Rate correction",
  stop_off: "Stop-off / Reconsignment",
  other: "Other"
};

export type SupplementalLineInput = { kind: string; label?: string | null; amount: string | number; loadId?: string | null };
export type CheckedSupplementalLine = { kind: SupplementalKind; label: string; amount: number; loadId: string | null };

export function validateSupplementalLines(
  raw: readonly SupplementalLineInput[]
): { ok: true; lines: CheckedSupplementalLine[]; total: number } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, error: "Add at least one charge to the supplemental invoice." };
  if (raw.length > 20) return { ok: false, error: "At most 20 lines on one supplemental invoice." };
  const lines: CheckedSupplementalLine[] = [];
  let totalCents = 0;
  for (const item of raw) {
    const kind = (item.kind ?? "").trim() as SupplementalKind;
    if (!(SUPPLEMENTAL_KINDS as readonly string[]).includes(kind)) return { ok: false, error: "Pick a valid charge type." };
    const amtStr = typeof item.amount === "number" ? (Number.isFinite(item.amount) ? item.amount.toFixed(2) : "") : String(item.amount ?? "");
    if (typeof item.amount === "number" && Number(item.amount.toFixed(2)) !== item.amount) {
      return { ok: false, error: "Dollars and cents, up to two decimal places." };
    }
    const parsed = dollars(amtStr);
    if (parsed.bad || !(parsed.n > 0)) return { ok: false, error: "Each charge must be a dollar amount above zero (up to $100,000)." };
    const typedLabel = (item.label ?? "").trim();
    if (kind === "other" && typedLabel === "") return { ok: false, error: "Describe what an Other charge is for." };
    const label = (typedLabel || SUPPLEMENTAL_KIND_LABEL[kind]).slice(0, 80);
    totalCents += Number((parsed.n * 100).toFixed(0));
    lines.push({ kind, label, amount: parsed.n, loadId: item.loadId ?? null });
  }
  return { ok: true, lines, total: totalCents / 100 };
}

/**
 * One payment shared across invoices, oldest due first (the order given): each invoice is filled to what it owes before the next gets anything, so a payment short of the whole leaves the
 * newest owing. In whole cents. `left` is what no invoice could take (more than they owe together). Pure.
 */
export function splitOldestFirst(totalCents: number, owingCents: readonly number[]): { shares: number[]; left: number } {
  let left = Math.max(0, Math.round(totalCents));
  const shares = owingCents.map((o) => {
    const take = Math.min(left, Math.max(0, Math.round(o)));
    left -= take;
    return take;
  });
  return { shares, left };
}

/** A factor holds the invoice (asked for, sent, or advanced on): the factor collects it, so the desk does not chase the customer. */
export const factorCollects = (status: string | null | undefined): boolean => status === "requested" || status === "submitted" || status === "funded";

/** Terms in words: "Net 30", or "Due on receipt" for 0 days. */
/**
 * What an invoice with no terms on its file says in their place (Invoices review Phase 5, finding 16): an imported or seeded invoice whose load came with none. It is counted as due on its
 * invoice date (lib/overdue.ts dueAt, and the aging), and the screens say so rather than call it "Due on receipt", which nobody agreed.
 */
export const TERMS_NOT_ON_FILE = "Terms not on the file";
export const termsLabel = (days: number | null | undefined): string => (days == null ? TERMS_NOT_ON_FILE : days === 0 ? "Due on receipt" : `Net ${days}`);

/** The default invoice number for a load. */
export const defaultInvoiceNumber = (loadNumber: string | null, loadId: string) => `INV-${loadNumber ?? loadId.slice(-6)}`;

/**
 * The number to offer for an invoice: the load's own, or, when that number has already gone to a customer and been taken back (or is on another load), the next revision: INV-1234-2,
 * INV-1234-3. A customer's payables will not take a second invoice under a number it has seen. `used` is every number to avoid, compared as typed.
 */
export function revisedInvoiceNumber(base: string, used: ReadonlySet<string>): string {
  if (!used.has(base)) return base;
  for (let n = 2; n < 200; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
  return `${base}-${used.size + 1}`;
}

/**
 * A reminder to send a broker whose invoice is past its terms, ready to paste into an email. Plain and polite, with every number the accounts
 * team will ask for. The desk does not send it: that is outward-facing, and goes out from whoever is on the account.
 */
/** Email addresses typed into one field, split on commas or semicolons: the valid ones (at most five) and whether anything typed was not an address. */
export function emailList(raw: unknown): { list: string[]; bad: boolean } {
  const parts = (typeof raw === "string" ? raw : "").split(/[,;]/).map((x) => x.trim()).filter(Boolean);
  const list = parts.filter((a) => /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(a) && a.length <= 200);
  return { list: [...new Set(list)].slice(0, 5), bad: list.length !== parts.length || parts.length > 5 };
}

/**
 * The subject and body of an invoice emailed to the customer (Invoices review 2.3): the same words whether the desk sends it through Resend or the person sends it from their own email
 * (the mailto fallback). A factored invoice says who to pay, as its PDF does (the notice of assignment, MONEY_PLAN rule C). Plain text: accounts-payable inboxes and their filters read it best.
 */
export function invoiceEmailText(i: {
  company: string;
  phone: string | null;
  number: string;
  loadNumbers: string[];
  poNumber: string | null;
  amount: number;
  due: Date | null;
  withPacket: boolean;
  factor: { name: string; remitTo: string | null; noaText: string | null } | null;
  message?: string | null;
}): { subject: string; text: string } {
  const day = (d: Date) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: activeTz() });
  const money = `$${i.amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const loads = i.loadNumbers.filter(Boolean);
  const loadWords = loads.length === 0 ? "" : loads.length === 1 ? ` for load ${loads[0]}` : ` for loads ${loads.join(", ")}`;
  const note = (i.message ?? "").trim().slice(0, 1000);
  const lines = [
    "Hello,",
    "",
    `Attached is invoice ${i.number}${loadWords}${i.poNumber ? ` (PO ${i.poNumber})` : ""}: ${money}${i.due ? `, due ${day(i.due)}` : ""}.`,
    ...(i.withPacket ? ["The rate confirmation and proof of delivery are attached with it, in the packet."] : []),
    ...(note ? ["", note] : []),
    ...(i.factor
      ? ["", `This invoice is assigned to ${i.factor.name}. Pay ${i.factor.name}${i.factor.remitTo ? ` at: ${i.factor.remitTo}` : ""}, not ${i.company}.`, ...(i.factor.noaText ? [i.factor.noaText.trim().slice(0, 1500)] : [])]
      : []),
    "",
    "Reply to this email with any questions.",
    "",
    i.company,
    ...(i.phone ? [i.phone] : [])
  ];
  return { subject: `Invoice ${i.number} from ${i.company}${loads.length === 1 ? ` · Load ${loads[0]}` : ""}`, text: lines.join("\n") };
}

export function reminderText(i: { broker: string | null; invoiceNumber: string | null; loadNumber: string | null; poNumber: string | null; amount: number; sent: Date; due: Date; now: Date; origin: string | null; destination: string | null }): string {
  const day = (d: Date) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: activeTz() });
  const late = Math.max(0, deskDaysBetween(i.due, i.now));
  return [
    `Hello${i.broker ? ` ${i.broker} accounts team` : ""},`,
    "",
    `A reminder that invoice ${i.invoiceNumber ?? ""} for $${i.amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} was due ${day(i.due)}${late > 0 ? `, ${late} ${late === 1 ? "day" : "days"} ago` : ""}.`,
    "",
    `Load: ${i.loadNumber ?? "n/a"}${i.poNumber ? `   PO: ${i.poNumber}` : ""}`,
    `Route: ${i.origin ?? "?"} to ${i.destination ?? "?"}`,
    `Invoice sent: ${day(i.sent)}`,
    "",
    "Please confirm when payment will go out, or tell us what you need from us to release it.",
    "",
    "Thank you."
  ].join("\n");
}
