import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { form1099Threshold, isExemptClassification, tallyLines, tinMissing } from "@/lib/form1099";
import { centralParts } from "@/lib/zoned";
import type { Terminals } from "@/lib/scope";
import { recordAudit } from "./audit";
import { yearBounds } from "./form1099";
import { allowedFor } from "./scope";
import { resolvedWorkerTypes } from "./worker-type";
import { workspaceTimezone } from "./zone";
import { terminalFilter } from "@/lib/scope";

/**
 * Paying a contractor with no TIN on file (Payroll plan Phase 3, Q7). Once what they were paid this year (box 1 gross, every way it was paid) plus this statement
 * reaches the 1099 threshold, the payer must withhold 24% (backup withholding, IRC 3406) if no TIN was given, so the desk refuses to send the statement to payroll or
 * mark it paid until a W-9 is in, or an admin allows that one statement with a reason ("Pay anyway — 24% backup withholding applies"). An exempt corporation is never
 * held. Rule E: an employee is never held (payroll has their TIN).
 */
export type TinBlock = { year: number; thresholdCents: number; ytdCents: number; statementCents: number };

const cents = (d: Prisma.Decimal | null): number => (d == null ? 0 : new Prisma.Decimal(d).times(100).toDecimalPlaces(0).toNumber());

/** Box 1 gross of statements, from their rows: positive and negative summed apart (a typed adjustment is pay only when positive). */
async function grossBy(where: Prisma.SettlementLineWhereInput, key: (settlementId: string) => string | null): Promise<Map<string, number>> {
  const [plus, minus] = await Promise.all([
    prisma.settlementLine.groupBy({ by: ["settlementId", "kind", "adjustmentType"], where: { ...where, amount: { gt: 0 } }, _sum: { amount: true } }),
    prisma.settlementLine.groupBy({ by: ["settlementId", "kind", "adjustmentType"], where: { ...where, amount: { lt: 0 } }, _sum: { amount: true } })
  ]);
  const rows = new Map<string, { kind: string; cents: number; adjustmentType: string | null }[]>();
  for (const g of [...plus, ...minus]) {
    const k = key(g.settlementId);
    if (!k) continue;
    rows.set(k, [...(rows.get(k) ?? []), { kind: g.kind, cents: cents(g._sum.amount), adjustmentType: g.adjustmentType }]);
  }
  return new Map([...rows].map(([k, r]) => [k, tallyLines(r).grossCents]));
}

/** Which of these unpaid statements are held for a missing TIN, as of a payment made on `on` (its tax year in the workspace's zone). */
export async function tinBlocks(workspaceId: string, statements: ReadonlyArray<{ id: string; driverId: string; workerType: string | null; tinOverrideAt: Date | null }>, on: Date): Promise<Map<string, TinBlock>> {
  const out = new Map<string, TinBlock>();
  const open = statements.filter((s) => s.tinOverrideAt == null);
  if (open.length === 0) return out;
  const drivers = await prisma.driver.findMany({ where: { workspaceId, id: { in: [...new Set(open.map((s) => s.driverId))] } }, select: { id: true, tinStatus: true, tinLast4: true, taxClassification: true } });
  const held = new Set(drivers.filter((d) => tinMissing(d) && !isExemptClassification(d.taxClassification)).map((d) => d.id));
  const legacy = await resolvedWorkerTypes(workspaceId, open.filter((s) => !s.workerType && held.has(s.driverId)).map((s) => s.driverId));
  const candidates = open.filter((s) => held.has(s.driverId) && (s.workerType ?? legacy.get(s.driverId)) === "contractor");
  if (candidates.length === 0) return out;

  const zone = await workspaceTimezone(workspaceId);
  const year = centralParts(on.getTime(), zone).y;
  const { from, to } = yearBounds(year, zone);
  const thresholdCents = form1099Threshold(year) * 100;
  const driverIds = [...new Set(candidates.map((s) => s.driverId))];
  // This year's paid contractor statements for those drivers (frozen as contractor, or from before that column and a contractor now).
  const paid = await prisma.settlement.findMany({ where: { workspaceId, status: "final", driverId: { in: driverIds }, paidAt: { gte: from, lt: to }, OR: [{ workerType: "contractor" }, { workerType: null }] }, select: { id: true, driverId: true, workerType: true } });
  const paidLegacy = await resolvedWorkerTypes(workspaceId, paid.filter((s) => !s.workerType).map((s) => s.driverId));
  const paidOf = new Map(paid.filter((s) => (s.workerType ?? paidLegacy.get(s.driverId)) === "contractor").map((s) => [s.id, s.driverId]));
  const candidateIds = new Set(candidates.map((s) => s.id));
  const [ytd, mine] = await Promise.all([
    paidOf.size === 0 ? Promise.resolve(new Map<string, number>()) : grossBy({ workspaceId, settlementId: { in: [...paidOf.keys()] } }, (id) => paidOf.get(id) ?? null),
    grossBy({ workspaceId, settlementId: { in: [...candidateIds] } }, (id) => (candidateIds.has(id) ? id : null))
  ]);
  for (const s of candidates) {
    const ytdCents = ytd.get(s.driverId) ?? 0;
    const statementCents = mine.get(s.id) ?? 0;
    if (ytdCents + statementCents >= thresholdCents) out.set(s.id, { year, thresholdCents, ytdCents, statementCents });
  }
  return out;
}

/** The words for a held statement. */
export const tinBlockText = (b: TinBlock): string =>
  `No TIN on file, and this pay takes them to $${((b.ytdCents + b.statementCents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} for ${b.year} (the 1099 threshold is $${(b.thresholdCents / 100).toLocaleString("en-US")}). Collect a W-9 first, or an admin can allow this statement: 24% backup withholding applies.`;

/** An admin allows paying one statement although the contractor has no TIN on file (backup withholding applies). Audited; never undone (the payment it allowed may have gone). */
export async function allowPayWithoutTin(id: string, reasonRaw: string, who: string, now = new Date(), workspaceId: string, allowed?: Terminals): Promise<{ ok: true } | { ok: false; error: string }> {
  const reason = (reasonRaw ?? "").trim().slice(0, 300);
  if (reason.length < 5) return { ok: false, error: "Say why, in a few words: it goes in the audit trail with your name." };
  const al = await allowedFor(workspaceId, allowed);
  const s = await prisma.settlement.findFirst({ where: { id, workspaceId, ...(al == null ? {} : { driver: { terminal: terminalFilter(al) } }) }, include: { driver: { select: { name: true } } } });
  if (!s) return { ok: false, error: "That statement does not exist." };
  if (s.status !== "final" || s.paidAt) return { ok: false, error: `${s.number} is not waiting to be paid.` };
  if (s.tinOverrideAt) return { ok: true };
  const name = who.trim().slice(0, 120) || "Admin";
  const done = await prisma.$transaction(async (tx) => {
    const out = await tx.settlement.updateMany({ where: { id, workspaceId, status: "final", paidAt: null, tinOverrideAt: null }, data: { tinOverrideAt: now, tinOverrideBy: name, tinOverrideReason: reason } });
    if (out.count !== 1) return false;
    await recordAudit({ entity: "settlement", action: "tin_override_allowed", summary: `${s.number} for ${s.driver.name} allowed to be paid with no TIN on file (backup withholding applies), by ${name}: ${reason}`, before: { "No TIN": "Held" }, after: { "No TIN": "Allowed", Reason: reason }, at: now, workspaceId }, tx);
    return true;
  });
  return done ? { ok: true } : { ok: false, error: `${s.number} changed a moment ago. Reload it.` };
}
