import { prisma } from "@/lib/db";
import { readWhole } from "@/lib/numbers";
import { notQuote } from "@/lib/quote-status";
import { shortDate } from "@/lib/desk-format";
import { recordAudit } from "./audit";
import { currentWorkspaceId } from "./workspace";
import { workspaceTimezone } from "./zone";

/**
 * Working direct with a shipper first reached through a broker (Customers review 3c; Chris's thread: carrier sales must not back-solicit a broker's shipper). A caution, never a
 * refusal: when a desk is about to work with a shipper or other direct customer, it is told if it hauled for that place through a broker within the look-back an admin set. Blank is
 * off (Chris, Q5); the months are the desk's own setting, not a threshold (a blank threshold means its default). Agreement terms are the carrier's, so the words only say to check them.
 */
export const MAX_MONTHS = 60;

/** Words a dock name is made of that say nothing about who it is ("Warehouse", "Distribution Center", "DC"): never a match on their own. */
const GENERIC = new Set(["warehouse", "warehouses", "distribution", "center", "centre", "dc", "terminal", "dock", "plant", "facility", "yard", "logistics", "freight", "shipping", "receiving", "inc", "llc", "co", "corp", "company", "ltd", "the", "and", "of", "east", "west", "north", "south"]);

/** The words of a name that say who it is: lower case, punctuation and endings set aside, generic dock words and numbers dropped. */
export function telling(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !GENERIC.has(w));
}

/** A dock name is this customer when every telling word of the customer's name is in it ("Acme Foods" and "ACME FOODS DC #4"). Pure. */
export function sameplace(customer: string, facility: string): boolean {
  const want = telling(customer);
  if (want.length === 0) return false;
  const have = new Set(telling(facility));
  return want.every((w) => have.has(w));
}

export async function backSolicitMonths(workspaceId = currentWorkspaceId()): Promise<number | null> {
  return (await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { backSolicitMonths: true } }))?.backSolicitMonths ?? null;
}

export type BackSolicitSave = { ok: true; changed: boolean } | { ok: false; error: string };

/** The admin's look-back, in whole months, 1 to 60; blank turns the caution off. On the trail with the desk's other settings. */
export async function saveBackSolicitMonths(raw: string, now = new Date(), workspaceId = currentWorkspaceId()): Promise<BackSolicitSave> {
  const n = readWhole(raw);
  if (n != null && (!Number.isInteger(n) || n < 1 || n > MAX_MONTHS)) return { ok: false, error: `Whole months, 1 to ${MAX_MONTHS}, or blank for off.` };
  const before = await backSolicitMonths(workspaceId);
  if (before === n) return { ok: true, changed: false };
  const label = "Look back for working direct (months)";
  await prisma.$transaction(async (tx) => {
    await tx.workspace.update({ where: { id: workspaceId }, data: { backSolicitMonths: n } });
    await recordAudit({ entity: "settings", action: "thresholds_changed", summary: n == null ? "Turned off the caution for working direct" : `Look back ${n} months before working direct`, before: { [label]: before == null ? "Off" : String(before) }, after: { [label]: n == null ? "Off" : String(n) }, at: now, workspaceId }, tx);
  });
  return { ok: true, changed: true };
}

export type BroughtBy = { facility: string; broker: string; at: Date; loadNumber: string | null };

/**
 * The latest load inside the look-back that went to or from a place with this customer's name, for a customer whose kind is broker. Null when the caution is off, the name has no
 * telling word, or nothing matches. The database narrows it first (inside the window, a broker's load, a stop whose name holds the name's longest telling word); the full rule
 * runs on those few.
 */
export async function brokeredBefore(name: string, now = new Date(), workspaceId = currentWorkspaceId(), months?: number | null): Promise<BroughtBy | null> {
  const window = months === undefined ? await backSolicitMonths(workspaceId) : months;
  if (!window) return null;
  const words = telling(name);
  if (words.length === 0) return null;
  const longest = [...words].sort((a, b) => b.length - a.length)[0]!;
  const since = new Date(now);
  since.setMonth(since.getMonth() - window);
  const brokers = (await prisma.customer.findMany({ where: { workspaceId, kind: "broker" }, select: { id: true, name: true } })).map((b) => b.name);
  const rows = await prisma.load.findMany({
    where: {
      workspaceId,
      deletedAt: null,
      ...notQuote,
      OR: [{ completedAt: { gte: since } }, { completedAt: null, scheduledDate: { gte: since } }],
      AND: [{ OR: [{ customer: { kind: "broker" } }, { customerId: null, brokerName: { in: brokers, mode: "insensitive" } }] }],
      stops: { some: { facilityName: { contains: longest, mode: "insensitive" } } }
    },
    select: { loadNumber: true, brokerName: true, completedAt: true, scheduledDate: true, stops: { select: { facilityName: true } } },
    orderBy: [{ completedAt: { sort: "desc", nulls: "last" } }, { scheduledDate: "desc" }],
    take: 50
  });
  for (const r of rows) {
    const stop = r.stops.find((s) => s.facilityName && sameplace(name, s.facilityName));
    if (stop && r.brokerName) return { facility: stop.facilityName!, broker: r.brokerName, at: r.completedAt ?? r.scheduledDate ?? now, loadNumber: r.loadNumber };
  }
  return null;
}

/** The caution's words, or null. */
export async function backSolicitCaution(name: string, now = new Date(), workspaceId = currentWorkspaceId()): Promise<string | null> {
  const hit = await brokeredBefore(name, now, workspaceId);
  if (!hit) return null;
  const day = shortDate(hit.at, await workspaceTimezone(workspaceId));
  return `You hauled for ${hit.facility} through ${hit.broker}, last on ${day}${hit.loadNumber ? ` (${hit.loadNumber})` : ""}. Check your agreement with ${hit.broker} before working with them direct.`;
}
