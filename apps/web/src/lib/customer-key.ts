/**
 * Who an invoice is billed to, as one comparable key: the name (trimmed, lower case, spaces collapsed) and the MC number's digits. Loads may share one invoice only when
 * their keys are equal (docs/MONEY_PLAN.md, rule G). Pure, so the screen that offers "Invoice these loads together" and the server that enforces it use one rule.
 */
export const MAX_LOADS_PER_INVOICE = 50;

export const customerKey =(l: { brokerName: string | null; brokerMcNumber: string | null }): string =>
  `${(l.brokerName ?? "").trim().toLowerCase().replace(/\s+/g, " ")}|${(l.brokerMcNumber ?? "").replace(/\D/g, "")}`;

type Billed = { brokerName: string | null; brokerMcNumber: string | null; customerId?: string | null };

/**
 * Whether two loads bill the same customer (Invoices review 3.1): by the customer record when both are linked to one (two spellings of one record are one customer; two records
 * that share a name are two), else by the name and MC key (history from before the link).
 */
export const sameCustomer = (a: Billed, b: Billed): boolean => (a.customerId && b.customerId ? a.customerId === b.customerId : customerKey(a) === customerKey(b));

/** Whether every load bills the same customer: each pair by `sameCustomer`. */
export const billsSameCustomer = (loads: readonly Billed[]): boolean => loads.every((a, i) => loads.slice(i + 1).every((b) => sameCustomer(a, b)));

/** The key the screen groups loads by for "Invoice these loads together": the record when linked, else the name and MC. */
export const togetherKey = (l: Billed): string => (l.customerId ? `c:${l.customerId}` : `n:${customerKey(l)}`);
