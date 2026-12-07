import { Prisma } from "@prisma/client";
import { backSolicitCaution } from "./back-solicit";
import { prisma } from "@/lib/db";
import type { AuditSnapshot } from "@/lib/audit-diff";
import { kindLabel, validateCustomer, type CustomerCheck, type CustomerKind, type CustomerValues } from "@/lib/customer";
import { customerScorecard } from "@/lib/customer-scorecard";
import { AUTHORITY_LABEL, noAuthority, normalizeMcNumber, type AuthorityResult, type AuthorityState } from "@/lib/fmcsa";
import { authorityAfterSave, needsAuthorityLookup, NO_AUTHORITY, type AuthorityColumns } from "@/lib/stored-authority";
import { lookupMc } from "@/server/fmcsa/lookup";
import { overBudget } from "./budget";
import { notQuote, QUOTE_STATUS } from "@/lib/quote-status";
import { termList, type Terminals } from "@/lib/scope";
import { inTerminal } from "./terminal-sql";
import { recordAudit } from "./audit";
import { num, numOrNull } from "./convert";
import { getDeskKpi } from "./kpi";
import { lockWorkspace } from "./plan";
import { allowedFor } from "./scope";
import { getThresholds } from "./thresholds";
import { currentWorkspaceId } from "./workspace";

/**
 * Customers as records. A load keeps its customer's name as text and a link to the record (`customerId`): the record is the profile attached to
 * that name, its kind, MC, billing contact, default terms and notes. Saving a record keeps the loads and the record spelling the name the same
 * way: a new record with a name the loads spell differently only in capitals brings them to its spelling and links them, and renaming a record
 * renames its own loads with it (each audited). A load linked to another record is never touched. A saved quote is not a load: it carries no link.
 */
const lc = (s: string) => s.trim().toLowerCase();

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * A customer's loads: the ones linked to its record, and the ones that carry its name (any capitals) and are linked to nothing yet. Saved quotes
 * are left out. Deleted loads are in: a restored load keeps its customer.
 */
const ownLoads = (workspaceId: string, c: { id?: string | null; name: string }): Prisma.LoadWhereInput => ({
  workspaceId,
  ...notQuote,
  OR: [...(c.id ? [{ customerId: c.id }] : []), { customerId: null, brokerName: { equals: c.name.trim(), mode: "insensitive" } }]
});

/**
 * Whether a person limited to `allowed` may see this customer, by the list's rule: anyone not limited; a customer with no loads anywhere yet (a
 * new record has to be findable); or one with a load in their terminals. A customer whose loads are all in other terminals is not theirs.
 */
export async function customerInScope(c: { id?: string | null; name: string }, allowed: Terminals, workspaceId = currentWorkspaceId(), db: Db = prisma): Promise<boolean> {
  if (allowed == null) return true;
  const live: Prisma.LoadWhereInput = { AND: [ownLoads(workspaceId, c), { deletedAt: null }] };
  if ((await db.load.count({ where: { AND: [live, inTerminal(allowed) as Prisma.LoadWhereInput] } })) > 0) return true;
  return (await db.load.count({ where: live })) === 0;
}

/**
 * Whether this customer has loads outside the terminals of `allowed`. A customer is one company across the desk, so someone limited to some
 * terminals does not rename it, or add it, when that reaches loads they do not work: someone who works every terminal does (Chris, 2026-12-05, Q4).
 */
export async function customerReachesOutside(c: { id?: string | null; name: string }, allowed: Terminals, workspaceId = currentWorkspaceId(), db: Db = prisma): Promise<boolean> {
  if (allowed == null) return false;
  return (await db.load.count({ where: { AND: [ownLoads(workspaceId, c), { deletedAt: null }, { NOT: inTerminal(allowed) as Prisma.LoadWhereInput }] } })) > 0;
}

/** The record with this name (any capitals), or null. One question; the caller's transaction when given. */
export async function findCustomerByName(name: string | null | undefined, workspaceId = currentWorkspaceId(), db: Db = prisma): Promise<{ id: string; name: string } | null> {
  const clean = (name ?? "").trim();
  if (!clean) return null;
  return db.customer.findFirst({ where: { workspaceId, name: { equals: clean, mode: "insensitive" } }, select: { id: true, name: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
}

/** Every record by lower-cased name, read once: for writing many loads at a time (an import), never a question per load. */
export async function customersByName(workspaceId = currentWorkspaceId(), db: Db = prisma): Promise<Map<string, { id: string; name: string }>> {
  const rows = await db.customer.findMany({ where: { workspaceId }, select: { id: true, name: true } });
  return new Map(rows.map((r) => [lc(r.name), r]));
}

/** The version a customer form was opened on: a save from an older one is refused, not written over someone else's change. */
export const customerVersion = (c: { updatedAt: Date }) => String(c.updatedAt.getTime());

const OUTSIDE_ADD = (name: string) => `${name} is on loads in terminals you do not work. Someone who works every terminal can add it.`;
const OUTSIDE_RENAME = "This customer has loads in terminals you do not work, so its name is the same for all of them. Someone who works every terminal can rename it.";
const STALE = "Someone else changed this customer since you opened it. Reload to see their change, then make yours.";

/** `caution`: the record is now a shipper or other direct customer, and the desk hauled for that place through a broker lately (Customers 3c). Said, never refused. */
export type SaveCustomerResult = { ok: true; id: string; changed: boolean; caution?: string } | { ok: false; errors?: Extract<CustomerCheck, { ok: false }>["errors"]; error?: string };
/** `allowed`: the person's terminal limit (tests stand in for a request with it). `version`: what the form was opened on (`customerVersion`). */
/** `authorityLookup`: stands in for FMCSA in tests (the desk's own lookup, with its daily allowance, otherwise). */
export type SaveCustomerOpts = { allowed?: Terminals; version?: string | null; authorityLookup?: (mc: string) => Promise<AuthorityResult> };

/** FMCSA for one MC, read on the server only (a reading sent by a browser is never stored): over the day's allowance, or no answer, reads as "unavailable". */
export async function readAuthority(mc: string, workspaceId = currentWorkspaceId(), lookup?: (mc: string) => Promise<AuthorityResult>): Promise<AuthorityResult> {
  if (lookup) return lookup(mc);
  return overBudget("fmcsa", workspaceId) ? noAuthority("unavailable") : lookupMc(mc);
}

/** The reading as the audit trail says it. */
const authorityWords = (c: { authorityState?: string | null; authorityName?: string | null }) =>
  c.authorityState && c.authorityState in AUTHORITY_LABEL ? `${AUTHORITY_LABEL[c.authorityState as AuthorityState]}${c.authorityName ? ` (${c.authorityName})` : ""}` : null;

const LABEL = { name: "Name", kind: "Kind", mcNumber: "MC number", contactName: "Contact", contactEmail: "Contact email", contactPhone: "Contact phone", apName: "AP contact", apEmail: "AP email", apPhone: "AP phone", defaultPayTermsDays: "Default terms (days)", notes: "Notes" } as const;

type Row = { name: string; kind: string; mcNumber: string | null; contactName: string | null; contactEmail: string | null; contactPhone: string | null; apName: string | null; apEmail: string | null; apPhone: string | null; defaultPayTermsDays: number | null; notes: string | null };
const snapshot = (c: Row): AuditSnapshot => ({ [LABEL.name]: c.name, [LABEL.kind]: kindLabel(c.kind), [LABEL.mcNumber]: c.mcNumber, [LABEL.contactName]: c.contactName, [LABEL.contactEmail]: c.contactEmail, [LABEL.contactPhone]: c.contactPhone, [LABEL.apName]: c.apName, [LABEL.apEmail]: c.apEmail, [LABEL.apPhone]: c.apPhone, [LABEL.defaultPayTermsDays]: c.defaultPayTermsDays == null ? null : String(c.defaultPayTermsDays), [LABEL.notes]: c.notes });

export const listCustomerRecords = (workspaceId = currentWorkspaceId()) => prisma.customer.findMany({ where: { workspaceId }, orderBy: { name: "asc" } });

/**
 * The records a person sees on Customers: all of them when they are not limited; otherwise the customers that have loads in their terminals, plus the ones with no loads anywhere yet
 * (a new record has to be findable). A customer whose loads are all in other terminals is not theirs to see.
 */
/** A record's name for its page's title, or null when it is not there or not this person's (the fence of customerInScope). One small read. */
export async function customerPageName(id: string, allowed: Terminals, workspaceId = currentWorkspaceId()): Promise<string | null> {
  const r = await prisma.customer.findFirst({ where: { id, workspaceId }, select: { id: true, name: true } });
  return r && (await customerInScope(r, allowed, workspaceId)) ? r.name : null;
}

export async function listCustomerRecordsInScope(terminals: Terminals, workspaceId = currentWorkspaceId()) {
  const records = await listCustomerRecords(workspaceId);
  if (terminals == null) return records;
  // A load belongs to a record by its link, or, while it has none, by the name it carries.
  const base = { workspaceId, deletedAt: null, ...notQuote };
  const byName = { ...base, customerId: null, brokerName: { not: null } };
  const byId = { ...base, customerId: { not: null } };
  const [anyName, hereName, anyId, hereId] = await Promise.all([
    prisma.load.groupBy({ by: ["brokerName"], where: byName }),
    prisma.load.groupBy({ by: ["brokerName"], where: { ...byName, ...inTerminal(terminals) } }),
    prisma.load.groupBy({ by: ["customerId"], where: byId }),
    prisma.load.groupBy({ by: ["customerId"], where: { ...byId, ...inTerminal(terminals) } })
  ]);
  const hasName = new Set(anyName.map((r) => lc(r.brokerName ?? "")));
  const mineName = new Set(hereName.map((r) => lc(r.brokerName ?? "")));
  const hasId = new Set(anyId.map((r) => r.customerId));
  const mineId = new Set(hereId.map((r) => r.customerId));
  return records.filter((r) => !(hasName.has(lc(r.name)) || hasId.has(r.id)) || mineName.has(lc(r.name)) || mineId.has(r.id));
}

/** Each customer's usual terms by lower-cased name, and by "#" + record id, for an invoice to a customer whose load names none. Read with termsIn. */
export async function customerTermsMap(workspaceId = currentWorkspaceId()): Promise<Map<string, number>> {
  const rows = await prisma.customer.findMany({ where: { workspaceId, defaultPayTermsDays: { not: null } }, select: { id: true, name: true, defaultPayTermsDays: true } });
  return new Map(rows.flatMap((r) => [[lc(r.name), r.defaultPayTermsDays!] as const, [`#${r.id}`, r.defaultPayTermsDays!] as const]));
}

/** A load's customer terms from customerTermsMap: its linked record's (Invoices review 3.1), else the record carrying its name. */
export const termsIn = (map: Map<string, number>, l: { customerId?: string | null; brokerName: string | null }): number | undefined =>
  (l.customerId ? map.get(`#${l.customerId}`) : undefined) ?? map.get(lc(l.brokerName ?? ""));

/**
 * The customer's usual terms for one load's invoice (Invoices review 3.1): its linked record's when it has a link, else the record carrying its name (history from before the link).
 * Null when neither has terms.
 */
export async function customerTermsFor(load: { customerId: string | null; brokerName: string | null }, workspaceId = currentWorkspaceId(), db: Db = prisma): Promise<number | null> {
  if (load.customerId) {
    const r = await db.customer.findFirst({ where: { id: load.customerId, workspaceId }, select: { defaultPayTermsDays: true } });
    if (r) return r.defaultPayTermsDays;
  }
  const name = (load.brokerName ?? "").trim();
  if (!name) return null;
  return (await db.customer.findFirst({ where: { workspaceId, name: { equals: name, mode: "insensitive" }, defaultPayTermsDays: { not: null } }, select: { defaultPayTermsDays: true } }))?.defaultPayTermsDays ?? null;
}

/**
 * Find the Customer record matching `name` (case-insensitive) inside `workspaceId`, or create one from the load's contact/MC/terms details
 * when no record exists yet. Returns null only when `name` is blank. Runs inside the caller's transaction.
 */
/** `kind`: what the new record is when one is made (a broker unless the caller was told otherwise). `created` says whether a record was made, so the caller can put it on the audit trail. */
export async function resolveOrCreateCustomer(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  input: { name?: string | null; mcNumber?: string | null; phone?: string | null; email?: string | null; payTermsDays?: number | null; kind?: CustomerKind | null },
  /** On an existing record, the rate con contact's blank phone and email take these (typed wins), on the trail as `via` ("booking a quote", "editing DM-1"). */
  fill?: { now: Date; via: string }
): Promise<{ id: string; name: string; created: boolean } | null> {
  const clean = (input.name ?? "").trim();
  if (!clean) return null;
  const existing = await tx.customer.findFirst({
    where: { workspaceId, name: { equals: clean, mode: "insensitive" } },
    select: { id: true, name: true, contactPhone: true, contactEmail: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }]
  });
  if (existing) {
    const phone = input.phone?.trim().slice(0, 40) || null;
    const email = input.email?.trim().slice(0, 120) || null;
    const data = { ...(fill && phone && !existing.contactPhone ? { contactPhone: phone } : {}), ...(fill && email && !existing.contactEmail ? { contactEmail: email } : {}) };
    if (fill && Object.keys(data).length > 0) {
      await tx.customer.update({ where: { id: existing.id }, data });
      const shown = { contactPhone: LABEL.contactPhone, contactEmail: LABEL.contactEmail } as const;
      const keys = Object.keys(data) as Array<keyof typeof data>;
      await recordAudit({ entity: "customer", entityId: existing.id, action: "customer_changed", summary: `${existing.name}: rate con contact filled in while ${fill.via}`, before: Object.fromEntries(keys.map((k) => [shown[k], null])), after: Object.fromEntries(keys.map((k) => [shown[k], data[k] ?? null])), at: fill.now, workspaceId }, tx);
    }
    return { id: existing.id, name: existing.name, created: false };
  }
  const created = await tx.customer.create({
    data: {
      workspaceId,
      name: clean.slice(0, 80),
      kind: input.kind ?? "broker",
      mcNumber: normalizeMcNumber(input.mcNumber ?? null),
      contactPhone: input.phone?.trim().slice(0, 40) || null,
      contactEmail: input.email?.trim().slice(0, 120) || null,
      defaultPayTermsDays: input.payTermsDays ?? null
    },
    select: { id: true, name: true }
  });
  return { ...created, created: true };
}

export async function saveCustomer(values: CustomerValues, id: string | null, now = new Date(), workspaceId = currentWorkspaceId(), opts: SaveCustomerOpts = {}): Promise<SaveCustomerResult> {
  const check = validateCustomer(values);
  if (!check.ok) return { ok: false, errors: check.errors };
  const v = check.value;
  const allowed = await allowedFor(workspaceId, opts.allowed);
  // FMCSA is asked before the write lock is taken (it can take seconds), and only for an MC that is new, changed, or has no reading on the record yet.
  const known = id ? await prisma.customer.findFirst({ where: { id, workspaceId }, select: { mcNumber: true, authorityState: true } }) : null;
  const reading = v.mcNumber && needsAuthorityLookup(known, v.mcNumber) ? await readAuthority(v.mcNumber, workspaceId, opts.authorityLookup) : null;
  // Becoming a shipper or other direct customer (added as one, or its kind changed to one) is checked against the brokered loads after the save.
  let becameDirect = false;
  try {
    // One save at a time per desk: the name check and the write are not interleaved with another person's save of the same name.
    const out = await prisma.$transaction(async (tx): Promise<SaveCustomerResult> => {
      await lockWorkspace(tx, workspaceId);
      const clash = await tx.customer.findFirst({ where: { workspaceId, name: { equals: v.name, mode: "insensitive" }, ...(id ? { id: { not: id } } : {}) }, select: { name: true } });
      if (clash) return { ok: false, errors: { name: `${clash.name} is already on the desk.` } };

      if (id == null) {
        if (await customerReachesOutside({ name: v.name }, allowed, workspaceId, tx)) return { ok: false, errors: { name: OUTSIDE_ADD(v.name) } };
        const c = await tx.customer.create({ data: { workspaceId, ...v, ...(authorityAfterSave(null, v.mcNumber, reading, now) ?? {}) } });
        becameDirect = v.kind !== "broker";
        // Loads with this name and no link come to the record: the ones spelled differently only in capitals take its spelling. A load linked to
        // another record, and a saved quote, are left alone.
        const unlinked = { workspaceId, ...notQuote, customerId: null };
        const respelled = await tx.load.updateMany({ where: { ...unlinked, brokerName: { equals: v.name, mode: "insensitive" }, NOT: { brokerName: v.name } }, data: { brokerName: v.name, customerId: c.id } });
        await tx.load.updateMany({ where: { ...unlinked, brokerName: v.name }, data: { customerId: c.id } });
        await recordAudit({ entity: "customer", entityId: c.id, action: "customer_added", summary: `${v.name} added as a ${kindLabel(v.kind).toLowerCase()}${respelled.count > 0 ? `; ${respelled.count} ${respelled.count === 1 ? "load" : "loads"} now spell it the same` : ""}`, before: null, after: snapshot(v), at: now, workspaceId }, tx);
        return { ok: true, id: c.id, changed: true };
      }

      const prev = await tx.customer.findFirst({ where: { id, workspaceId } });
      // A record outside the person's terminals is not theirs to change, as it is not theirs to see.
      if (!prev || !(await customerInScope(prev, allowed, workspaceId, tx))) return { ok: false, error: "That customer does not exist." };
      if (opts.version != null && opts.version !== "" && opts.version !== customerVersion(prev)) return { ok: false, error: STALE };
      const before = snapshot(prev);
      const after = snapshot(v);
      const moved = Object.keys(after).filter((k) => (before[k] ?? null) !== (after[k] ?? null));
      // The FMCSA reading follows the MC: a new reading is kept, a changed or cleared MC clears the old one.
      const auth: AuthorityColumns | null = authorityAfterSave(prev.mcNumber, v.mcNumber, reading, now);
      const authBefore = authorityWords(prev);
      const authAfter = auth ? authorityWords(auth) : authBefore;
      if (moved.length === 0) {
        if (!auth) return { ok: true, id, changed: false };
        // Nothing typed changed, but the record had no reading for its MC: the reading alone is kept, and is on the trail as a check.
        await tx.customer.update({ where: { id }, data: auth });
        await recordAudit({ entity: "customer", entityId: id, action: "customer_authority_checked", summary: `${prev.name}: FMCSA read for MC ${v.mcNumber}`, before: { Authority: authBefore }, after: { Authority: authAfter }, at: now, workspaceId }, tx);
        return { ok: true, id, changed: true };
      }
      const renaming = prev.name !== v.name;
      if (renaming && (await customerReachesOutside(prev, allowed, workspaceId, tx))) return { ok: false, errors: { name: OUTSIDE_RENAME } };
      await tx.customer.update({ where: { id }, data: { ...v, ...(auth ?? {}) } });
      becameDirect = prev.kind === "broker" && v.kind !== "broker";
      let renamed: number | null = null;
      if (renaming) {
        // Its own loads only: linked to it, or carrying its old name with no link. A load linked to another record keeps its customer.
        const own = ownLoads(workspaceId, { id, name: prev.name });
        renamed = await tx.load.count({ where: { AND: [own, { deletedAt: null }] } });
        await tx.load.updateMany({ where: own, data: { brokerName: v.name, customerId: id } });
        // A saved quote with the old name keeps the name in step, with no link (booking makes the link).
        await tx.load.updateMany({ where: { workspaceId, status: QUOTE_STATUS, OR: [{ customerId: id }, { customerId: null, brokerName: { equals: prev.name, mode: "insensitive" } }] }, data: { brokerName: v.name, customerId: null } });
      }
      await recordAudit({ entity: "customer", entityId: id, action: "customer_changed", summary: `${v.name}: changed ${moved.join(", ").toLowerCase()}${renamed != null ? `; ${renamed} ${renamed === 1 ? "load" : "loads"} renamed with it` : ""}`, before: { ...Object.fromEntries(moved.map((k) => [k, before[k] ?? null])), ...(authBefore !== authAfter ? { Authority: authBefore } : {}) }, after: { ...Object.fromEntries(moved.map((k) => [k, after[k] ?? null])), ...(authBefore !== authAfter ? { Authority: authAfter } : {}) }, at: now, workspaceId }, tx);
      return { ok: true, id, changed: true };
    });
    if (!out.ok || !becameDirect) return out;
    const caution = await backSolicitCaution(v.name, now, workspaceId);
    return caution ? { ...out, caution } : out;
  } catch (e) {
    // The desk's unique name (any capitals) answers a race the lock did not see: the same words as the check above, never an error page.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { ok: false, errors: { name: `${v.name} is already on the desk.` } };
    throw e;
  }
}

/** A record's credit limit and hold in words, for the merge confirm and its audit entry. */
export const creditWords = (c: { creditLimit: Prisma.Decimal | number | null; creditHold: boolean; creditHoldReason: string | null }): string =>
  `${c.creditLimit == null ? "No limit" : `Limit $${new Prisma.Decimal(c.creditLimit).toNumber().toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}${c.creditHold ? `, on hold${c.creditHoldReason ? ` (${c.creditHoldReason})` : ""}` : ""}`;

export type MergeResult = { ok: true; id: string; moved: number } | { ok: false; error: string; mcClash?: { source: string; target: string } };

/** The other records a customer may be merged into, for the dialog: read when it opens, never sent with the page. Within the person's terminals. */
export async function customerMergeOptions(id: string, workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<Array<{ id: string; name: string; mcNumber: string | null; credit: string }>> {
  const scope = await allowedFor(workspaceId, allowed);
  // Each record's credit limit and hold in words: when they differ from this one's, the confirm shows both and says the target's are kept (Invoices review 3.1).
  return (await listCustomerRecordsInScope(scope, workspaceId)).filter((r) => r.id !== id).map((r) => ({ id: r.id, name: r.name, mcNumber: r.mcNumber, credit: creditWords(r) }));
}

/**
 * One company on two records (a typo, "XPO Logistics" and "XPO Logistics, Inc."): the source's loads move to the target, with its name and link, and the source is removed
 * (Chris, Customers Q3: Admin only, at the action). Every load linked to the source moves, deleted ones too (the link's foreign key would otherwise drop them silently); its
 * same-name loads with no link move and take the link; a saved quote takes the name and no link. The target keeps what it has and takes what it lacks from the source (MC,
 * contacts, terms, notes, and the authority reading when it is for the MC the target ends with). Two different MCs are likely two companies: refused unless `differentMcOk`.
 * An invoice keeps the name it was billed under. Both records must be within the person's terminals. One transaction under the desk's write lock, one audit event.
 */
export async function mergeCustomers(sourceId: string, targetId: string, now = new Date(), workspaceId = currentWorkspaceId(), opts: { allowed?: Terminals; differentMcOk?: boolean } = {}): Promise<MergeResult> {
  if (sourceId === targetId) return { ok: false, error: "Pick another customer to merge into." };
  const allowed = await allowedFor(workspaceId, opts.allowed);
  return prisma.$transaction(async (tx): Promise<MergeResult> => {
    await lockWorkspace(tx, workspaceId);
    const [src, dst] = await Promise.all([tx.customer.findFirst({ where: { id: sourceId, workspaceId } }), tx.customer.findFirst({ where: { id: targetId, workspaceId } })]);
    if (!src || !dst || !(await customerInScope(src, allowed, workspaceId, tx)) || !(await customerInScope(dst, allowed, workspaceId, tx))) return { ok: false, error: "One of those customers does not exist." };
    if ((await customerReachesOutside(src, allowed, workspaceId, tx)) || (await customerReachesOutside(dst, allowed, workspaceId, tx))) {
      return { ok: false, error: "One of these customers has loads in terminals you do not work. Someone who works every terminal can merge them." };
    }
    const srcMc = normalizeMcNumber(src.mcNumber);
    const dstMc = normalizeMcNumber(dst.mcNumber);
    if (srcMc && dstMc && srcMc !== dstMc && !opts.differentMcOk) {
      return { ok: false, mcClash: { source: srcMc, target: dstMc }, error: `${src.name} has MC ${srcMc} and ${dst.name} has MC ${dstMc}: likely two companies. Merge only if they are the same one.` };
    }
    // The source's own loads: linked to it (any status, deleted too), or carrying its name with no link. Counted as the page counts them (live, not quotes).
    const own = ownLoads(workspaceId, { id: src.id, name: src.name });
    const moved = await tx.load.count({ where: { AND: [own, { deletedAt: null }] } });
    // Saved quotes first, so a quote still linked to the source (from before quotes carried no link) takes the name and no link, never the target's id.
    await tx.load.updateMany({ where: { workspaceId, status: QUOTE_STATUS, OR: [{ customerId: src.id }, { customerId: null, brokerName: { equals: src.name, mode: "insensitive" } }] }, data: { brokerName: dst.name, customerId: null } });
    await tx.load.updateMany({ where: own, data: { brokerName: dst.name, customerId: dst.id } });
    await tx.load.updateMany({ where: { workspaceId, customerId: src.id }, data: { brokerName: dst.name, customerId: dst.id } });
    // What the target lacks, from the source. The authority reading follows the MC the target ends with.
    const pick = <T,>(a: T | null, b: T | null) => (a == null || a === ("" as unknown) ? b : a);
    const mcAfter = dstMc ?? srcMc;
    const readingFrom = dst.authorityState ? null : normalizeMcNumber(src.mcNumber) === mcAfter ? src : null;
    const fill = {
      mcNumber: pick(dst.mcNumber, src.mcNumber),
      contactName: pick(dst.contactName, src.contactName),
      contactEmail: pick(dst.contactEmail, src.contactEmail),
      contactPhone: pick(dst.contactPhone, src.contactPhone),
      apName: pick(dst.apName, src.apName),
      apEmail: pick(dst.apEmail, src.apEmail),
      apPhone: pick(dst.apPhone, src.apPhone),
      defaultPayTermsDays: pick(dst.defaultPayTermsDays, src.defaultPayTermsDays),
      notes: pick(dst.notes, src.notes),
      ...(readingFrom ? { authorityState: readingFrom.authorityState, authorityName: readingFrom.authorityName, authorityCheckedAt: readingFrom.authorityCheckedAt } : {})
    };
    // The source's invoices and credits are the target's now (Invoices review 3.1, 3.2): the record goes, the money it names does not. The target keeps its own credit limit and hold.
    const invoicesMoved = await tx.invoice.updateMany({ where: { workspaceId, customerId: src.id }, data: { customerId: dst.id } });
    const creditsMoved = await tx.customerCredit.updateMany({ where: { workspaceId, customerId: src.id }, data: { customerId: dst.id } });
    await tx.customer.delete({ where: { id: src.id } });
    const after = await tx.customer.update({ where: { id: dst.id }, data: fill });
    const was = snapshot(dst);
    const now2 = snapshot(after);
    const changed = Object.keys(now2).filter((k) => (was[k] ?? null) !== (now2[k] ?? null));
    await recordAudit(
      {
        entity: "customer",
        entityId: dst.id,
        action: "customer_merged",
        summary: `${src.name} merged into ${dst.name}; ${moved} ${moved === 1 ? "load" : "loads"} moved${invoicesMoved.count > 0 ? `, ${invoicesMoved.count} ${invoicesMoved.count === 1 ? "invoice" : "invoices"}` : ""}${creditsMoved.count > 0 ? `, ${creditsMoved.count} ${creditsMoved.count === 1 ? "credit" : "credits"}` : ""}${opts.differentMcOk && srcMc && dstMc && srcMc !== dstMc ? ` (MC ${srcMc} and MC ${dstMc}, merged on purpose)` : ""}`,
        before: {
          "Merged from": src.name,
          ...Object.fromEntries(Object.entries(snapshot(src)).map(([k, v]) => [`${k} (merged)`, v])),
          // The source's own credit terms go with it; the target's stay (Invoices review 3.1). Kept in the trail when they differed.
          ...(creditWords(src) !== creditWords(dst) ? { "Credit (merged)": creditWords(src), Credit: creditWords(dst) } : {}),
          ...Object.fromEntries(changed.map((k) => [k, was[k] ?? null]))
        },
        after: { "Merged from": null, ...Object.fromEntries(changed.map((k) => [k, now2[k] ?? null])) },
        at: now,
        workspaceId
      },
      tx
    );
    return { ok: true, id: dst.id, moved };
  });
}

export type AuthorityCheckResult = { ok: true; state: string; label: string } | { ok: false; error: string };

/**
 * "Check authority" on a record: FMCSA is read again for the record's MC (server side, within the day's allowance) and the reading is kept with today's date. No answer
 * keeps the reading the record had and says so. Within the person's terminals, like any change to the record. One audit event.
 */
export async function checkCustomerAuthority(id: string, now = new Date(), workspaceId = currentWorkspaceId(), opts: { allowed?: Terminals; authorityLookup?: (mc: string) => Promise<AuthorityResult> } = {}): Promise<AuthorityCheckResult> {
  const allowed = await allowedFor(workspaceId, opts.allowed);
  const c = await prisma.customer.findFirst({ where: { id, workspaceId } });
  if (!c || !(await customerInScope(c, allowed, workspaceId))) return { ok: false, error: "That customer does not exist." };
  if (!c.mcNumber) return { ok: false, error: "This customer has no MC number to check. A shipper or direct customer has none." };
  const mc = c.mcNumber;
  const reading = await readAuthority(mc, workspaceId, opts.authorityLookup);
  if (reading.state === "unavailable") return { ok: false, error: "FMCSA did not answer, or today's lookups are used up. The last reading stays. Try again later." };
  return prisma.$transaction(async (tx): Promise<AuthorityCheckResult> => {
    await lockWorkspace(tx, workspaceId);
    // The MC may have changed while FMCSA was asked: a reading is kept only for the MC it was read for.
    const fresh = await tx.customer.findFirst({ where: { id, workspaceId }, select: { name: true, mcNumber: true, authorityState: true, authorityName: true } });
    if (!fresh || normalizeMcNumber(fresh.mcNumber) !== normalizeMcNumber(mc)) return { ok: false, error: "This customer's MC changed while FMCSA was asked. Check again." };
    const next = authorityAfterSave(mc, mc, reading, now) ?? NO_AUTHORITY;
    await tx.customer.update({ where: { id }, data: next });
    await recordAudit({ entity: "customer", entityId: id, action: "customer_authority_checked", summary: `${fresh.name}: FMCSA read for MC ${mc}`, before: { Authority: authorityWords(fresh) }, after: { Authority: authorityWords(next) }, at: now, workspaceId }, tx);
    return { ok: true, state: reading.state, label: reading.label };
  });
}

/**
 * Customers review Phase 1f: link each load that carries a customer's name and no link to that customer's record, in the record's spelling. Saved quotes stay unlinked (booking makes
 * the link); deleted loads are linked too, so a restore keeps its customer. A load linked to another record is never touched. One audit event per record that gained loads.
 * `apply: false` counts only (what scripts/link-loads-to-customers.ts prints on a dry run). Under the desk's write lock, so a save of a customer is not interleaved.
 */
export async function linkLoadsToCustomers(workspaceId = currentWorkspaceId(), opts: { apply?: boolean; now?: Date } = {}): Promise<Array<{ id: string; name: string; loads: number }>> {
  const now = opts.now ?? new Date();
  return prisma.$transaction(
    async (tx) => {
      if (opts.apply) await lockWorkspace(tx, workspaceId);
      const records = await tx.customer.findMany({ where: { workspaceId }, select: { id: true, name: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
      const out: Array<{ id: string; name: string; loads: number }> = [];
      for (const r of records) {
        const where = { workspaceId, ...notQuote, customerId: null, brokerName: { equals: r.name, mode: "insensitive" as const } };
        const live = await tx.load.count({ where: { ...where, deletedAt: null } });
        if (!opts.apply) {
          if (live > 0) out.push({ ...r, loads: live });
          continue;
        }
        const linked = await tx.load.updateMany({ where, data: { brokerName: r.name, customerId: r.id } });
        if (linked.count === 0) continue;
        out.push({ ...r, loads: live });
        await recordAudit(
          { entity: "customer", entityId: r.id, action: "customer_changed", summary: `${r.name}: ${live} ${live === 1 ? "load" : "loads"} carrying its name linked to its record`, before: { "Linked loads": null }, after: { "Linked loads": String(live) }, at: now, workspaceId },
          tx
        );
      }
      return out;
    },
    { timeout: 120_000 }
  );
}

const RECENT = 12;

/**
 * One customer's page: its record (when there is one), the scorecard the finished loads give (the KPI's row, plus how it pays against its terms),
 * what is still out, and its latest loads. `key` is a record's id, or a name that appears on loads and has no record yet.
 */
/**
 * `terminals` is what the page is looking at (the header's choice): it narrows the loads and the scorecard. `allowed` is the person's limit: a
 * customer outside it is not found at all, by id or by name. Left out (a script or a test), there is no limit.
 */
export async function getCustomerDetail(key: { id?: string; name?: string }, now = new Date(), workspaceId = currentWorkspaceId(), terminals: Terminals = null, allowed?: Terminals) {
  const record = key.id ? await prisma.customer.findFirst({ where: { id: key.id, workspaceId } }) : key.name ? await prisma.customer.findFirst({ where: { workspaceId, name: { equals: key.name.trim(), mode: "insensitive" } } }) : null;
  if (key.id && !record) return null;
  const name = (record?.name ?? key.name ?? "").trim();
  if (!name) return null;
  if (allowed !== undefined && !(await customerInScope({ id: record?.id ?? null, name }, allowed, workspaceId))) return null;

  // Its own loads (linked, or its name with no link), live, in the view. Read in three small parts, not every column of every load (Customers review 3b): how many, the six
  // figures the scorecard adds up from the invoiced and paid ones, and the latest twelve.
  const where: Prisma.LoadWhereInput = { AND: [ownLoads(workspaceId, { id: record?.id ?? null, name }), { deletedAt: null }, inTerminal(terminals) as Prisma.LoadWhereInput] };
  const [loadCount, billed, latest, thresholds, kpi] = await Promise.all([
    prisma.load.count({ where }),
    prisma.load.findMany({ where: { AND: [where, { paymentStatus: { in: ["invoiced", "paid"] } }] }, select: { paymentStatus: true, invoicedAt: true, paidAt: true, payTermsDays: true, invoicedAmount: true, paidAmount: true } }),
    prisma.load.findMany({ where, orderBy: [{ scheduledDate: "desc" }, { createdAt: "desc" }], take: RECENT, select: { id: true, loadNumber: true, status: true, paymentStatus: true, originAddress: true, destinationAddress: true, scheduledDate: true, invoicedAmount: true, quotedRevenue: true } }),
    getThresholds(workspaceId),
    getDeskKpi({ period: "all", compare: false, terminals: termList(terminals) }, now, workspaceId)
  ]);
  const fallback = record?.defaultPayTermsDays ?? thresholds.defaultPayTermsDays;
  const scorecard = customerScorecard(
    billed.map((l) => ({ paymentStatus: l.paymentStatus, invoicedAt: l.invoicedAt, paidAt: l.paidAt, payTermsDays: l.payTermsDays, invoicedAmount: numOrNull(l.invoicedAmount), paidAmount: numOrNull(l.paidAmount) })),
    now,
    fallback
  );
  return {
    record,
    name,
    /** The same row the Customers list shows (finished loads, what they paid per mile, days to pay, waits, loads that fell through). */
    kpi: kpi.brokers.find((b) => lc(b.name) === lc(name)) ?? null,
    scorecard,
    termsUsed: fallback,
    loadCount,
    recent: latest.map((l) => ({ id: l.id, loadNumber: l.loadNumber, status: l.status, paymentStatus: l.paymentStatus, lane: `${l.originAddress ?? "?"} → ${l.destinationAddress ?? "?"}`, scheduledDate: l.scheduledDate, amount: num(l.invoicedAmount ?? l.quotedRevenue) }))
  };
}
