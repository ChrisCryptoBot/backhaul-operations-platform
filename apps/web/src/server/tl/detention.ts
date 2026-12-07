import type { Terminals } from "@/lib/scope";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { summarizeDetention, type DetentionSummary } from "@/lib/detention";
import { recordAudit } from "./audit";
import { num, numOrNull } from "./convert";
import { currentActor } from "./identity";
import { inTerminal, terminalSql } from "./terminal-sql";
import { allowedFor } from "./scope";
import { getThresholds } from "./thresholds";
import { currentWorkspaceId } from "./workspace";

/** Detention on finished loads, from each stop's recorded wait and the truck's detention terms (TrueLane's rule, lib/detention.ts). */
export type DetentionRow = DetentionSummary & {
  loadId: string;
  loadNumber: string | null;
  broker: string | null;
  lane: string;
  completedAt: Date | null;
  invoiced: boolean;
  waivedReason: string | null;
};

type LoadForDetention = {
  stops: Array<{ stopSequence: number; stopType: string; waitMinutes: number | null }>;
  dockWaitMinutes: number | null;
  quotedRevenue: unknown;
  fuelSurcharge: unknown;
  invoicedAmount: unknown;
  invoiceLines?: unknown;
  paymentStatus: string | null;
  /** Terms frozen on the load when it was booked; they win over the truck's profile as it is today. */
  snapshotDetentionRate?: unknown;
  snapshotFreeGraceMinutes?: number | null;
  vehicle: { costProfile: { detentionHourlyRate: unknown; freeGraceMinutes: number | null } | null } | null;
};

/** Sum of detention charges billed on non-void supplemental invoices, grouped by load id. */
export async function supplementalDetentionByLoad(loadIds: string[], workspaceId = currentWorkspaceId()): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (loadIds.length === 0) return out;
  // The list goes in twice; Postgres takes at most 32,767 bind variables in one statement, so it is read 1,000 loads at a time and a supplemental found twice is kept once.
  const read = (part: string[]) =>
    prisma.invoice.findMany({
      where: {
        workspaceId,
        kind: "invoice",
        status: { not: "void" },
        supplementOfId: { not: null },
        OR: [{ lines: { some: { loadId: { in: part } } } }, { supplementOf: { loads: { some: { loadId: { in: part } } } } }]
      },
      select: {
        id: true,
        lines: { where: { kind: "detention" }, select: { loadId: true, amount: true } },
        supplementOf: { select: { loads: { select: { loadId: true } }, lines: { orderBy: { sort: "asc" }, select: { loadId: true } } } }
      }
    });
  const found = new Map<string, Awaited<ReturnType<typeof read>>[number]>();
  for (let i = 0; i < loadIds.length; i += 1000) for (const s of await read(loadIds.slice(i, i + 1000))) found.set(s.id, s);
  const rows = [...found.values()];
  const allowed = new Set(loadIds);
  const totals = new Map<string, Prisma.Decimal>();
  for (const s of rows) {
    const lead = s.supplementOf?.lines.find((l) => l.loadId != null)?.loadId ?? s.supplementOf?.loads[0]?.loadId ?? null;
    for (const line of s.lines) {
      const target = line.loadId ?? lead;
      if (!target || !allowed.has(target)) continue;
      totals.set(target, (totals.get(target) ?? new Prisma.Decimal(0)).plus(line.amount));
    }
  }
  for (const [lid, val] of totals) {
    const rounded = val.toDecimalPlaces(2);
    if (rounded.gt(0)) out.set(lid, rounded.toNumber());
  }
  return out;
}

/** Unbilled detention dollars on a single load (0 for TONU, unwaived check, accounting for supplemental detention already billed). */
export async function unbilledDetentionOfLoad(loadId: string, workspaceId = currentWorkspaceId()): Promise<number> {
  const [load, thresholds, waived, suppDet] = await Promise.all([
    prisma.load.findFirst({ where: { id: loadId, workspaceId, deletedAt: null }, include: { stops: true, vehicle: { include: { costProfile: true } } } }),
    getThresholds(workspaceId),
    waivedDetentionLoads([loadId], workspaceId),
    supplementalDetentionByLoad([loadId], workspaceId)
  ]);
  if (!load || load.status !== "completed" || waived.has(loadId)) return 0;
  return detentionOfLoad(load, thresholds.detentionGraceMinutes, suppDet.get(loadId) ?? 0).unbilled;
}

/** One load's detention, given the workspace's free time. `rate` is null when the truck has no detention rate on its cost profile. */
export function detentionOfLoad(l: LoadForDetention, workspaceGraceMinutes: number, supplementalDetention = 0): DetentionSummary {
  const profile = l.vehicle?.costProfile ?? null;
  return summarizeDetention({
    stops: l.stops.map((s) => ({ stopSequence: s.stopSequence, stopType: s.stopType, waitMinutes: s.waitMinutes })),
    dockWaitMinutes: l.dockWaitMinutes,
    rate: numOrNull(l.snapshotDetentionRate as never) ?? numOrNull(profile?.detentionHourlyRate as never),
    graceMinutes: l.snapshotFreeGraceMinutes ?? profile?.freeGraceMinutes ?? null,
    workspaceGraceMinutes,
    invoice: {
      invoiced: l.paymentStatus === "invoiced" || l.paymentStatus === "paid",
      invoicedAmount: numOrNull(l.invoicedAmount as never),
      quotedRevenue: num(l.quotedRevenue as never),
      fuelSurcharge: numOrNull(l.fuelSurcharge as never),
      lines: Array.isArray(l.invoiceLines) ? (l.invoiceLines as Array<{ label: string; amount: number }>) : null,
      supplementalDetention
    }
  });
}

/** Which of these loads have had their unbilled detention waived on purpose, with the reason given. */
export async function waivedDetentionLoads(loadIds: string[], workspaceId = currentWorkspaceId()): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (loadIds.length === 0) return out;
  const rows = await prisma.load.findMany({
    where: { workspaceId, id: { in: loadIds }, deletedAt: null, detentionWaivedAt: { not: null } },
    select: { id: true, detentionWaivedReason: true }
  });
  for (const r of rows) out.set(r.id, r.detentionWaivedReason ?? "Waived");
  return out;
}

/** Advance `loads.updated_at` past the prior watermark so `answerCache`'s `dataMark` invalidates immediately even when callers pass an earlier `now`. */
function bumpUpdatedAt(now: Date, prev: Date): Date {
  const wall = Date.now();
  const base = now.getTime() > wall ? now.getTime() : wall + 1;
  const min = prev.getTime() + 1;
  return new Date(base >= min ? base : min);
}

/**
 * Mark a load's unbilled detention as waived (for example, the customer refused it or it was forgiven for the relationship), with a reason kept on the load and in the audit trail. Once
 * waived, it no longer raises the unbilled-detention alert or sits on the Invoices recovery card. Bumps the load's timestamp so kept answers (alerts) refresh immediately.
 */
export async function waiveDetention(loadId: string, reason: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<{ ok: boolean; error?: string }> {
  const scope = await allowedFor(workspaceId, allowed);
  const why = reason.trim();
  if (why.length < 3) return { ok: false, error: "Say why the detention is not being billed." };
  const [load, thresholds, suppDet] = await Promise.all([
    prisma.load.findFirst({ where: { id: loadId, workspaceId, deletedAt: null, ...inTerminal(scope) }, include: { stops: true, vehicle: { include: { costProfile: true } } } }),
    getThresholds(workspaceId),
    supplementalDetentionByLoad([loadId], workspaceId)
  ]);
  if (!load || load.status !== "completed") return { ok: false, error: "Only a delivered load has detention to waive." };
  if (load.detentionWaivedAt != null) return { ok: false, error: "Detention on this load was already marked as waived." };
  const dt = detentionOfLoad(load, thresholds.detentionGraceMinutes, suppDet.get(loadId) ?? 0);
  if (!(dt.unbilled > 0)) return { ok: false, error: "There is no unbilled detention on this load." };
  const actor = currentActor();
  const nextUpdatedAt = bumpUpdatedAt(now, load.updatedAt);
  const claimed = await prisma.$transaction(async (tx) => {
    const out = await tx.load.updateMany({
      where: { id: loadId, workspaceId, deletedAt: null, status: "completed", detentionWaivedAt: null, ...inTerminal(scope) },
      data: { detentionWaivedAt: now, detentionWaivedBy: actor, detentionWaivedReason: why, updatedAt: nextUpdatedAt }
    });
    if (out.count !== 1) return false;
    await recordAudit(
      {
        entity: "invoice",
        action: "detention_waived",
        loadId,
        loadNumber: load.loadNumber,
        summary: `$${dt.unbilled.toFixed(2)} of detention waived${load.brokerName ? ` (${load.brokerName})` : ""}`,
        reason: why,
        before: { "Unbilled detention": `$${dt.unbilled.toFixed(2)}` },
        after: { "Unbilled detention": "Waived" },
        at: now,
        workspaceId
      },
      tx
    );
    return true;
  });
  if (!claimed) return { ok: false, error: "Detention on this load was already marked as waived." };
  return { ok: true };
}

/** Put a waived detention load back on the unbilled list when the customer agreed to pay it or it was waived by mistake. */
export async function unwaiveDetention(loadId: string, reason: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<{ ok: boolean; error?: string }> {
  const scope = await allowedFor(workspaceId, allowed);
  const why = reason.trim();
  if (why.length < 3) return { ok: false, error: "Say why the detention waiver is being taken back." };
  const load = await prisma.load.findFirst({
    where: { id: loadId, workspaceId, deletedAt: null, ...inTerminal(scope) },
    select: { id: true, loadNumber: true, updatedAt: true, detentionWaivedAt: true, detentionWaivedReason: true }
  });
  if (!load || load.detentionWaivedAt == null) return { ok: false, error: "Detention on this load is not marked as waived." };
  const nextUpdatedAt = bumpUpdatedAt(now, load.updatedAt);
  const claimed = await prisma.$transaction(async (tx) => {
    const out = await tx.load.updateMany({
      where: { id: loadId, workspaceId, deletedAt: null, detentionWaivedAt: { not: null }, ...inTerminal(scope) },
      data: { detentionWaivedAt: null, detentionWaivedBy: null, detentionWaivedReason: null, updatedAt: nextUpdatedAt }
    });
    if (out.count !== 1) return false;
    await recordAudit(
      {
        entity: "invoice",
        action: "detention_unwaived",
        loadId,
        loadNumber: load.loadNumber,
        summary: "Detention waiver taken back",
        reason: why,
        before: { "Unbilled detention": `Waived (${load.detentionWaivedReason ?? "Waived"})` },
        after: { "Unbilled detention": "Unbilled again" },
        at: now,
        workspaceId
      },
      tx
    );
    return true;
  });
  if (!claimed) return { ok: false, error: "Detention on this load is not marked as waived." };
  return { ok: true };
}

/** Detention can be billed for this long after delivery; older loads are not read for it (a fleet has far too many to scan every visit). */
export const DETENTION_WINDOW_DAYS = 90;

/** Every finished load of the last 90 days that waited past its free time, newest first, with the total still unbilled. */
export async function getDetentionRecovery(workspaceId = currentWorkspaceId(), now = new Date(), terminal: Terminals = null) {
  const since = new Date(now.getTime() - DETENTION_WINDOW_DAYS * 86_400_000);
  // Only a load somebody waited on can have detention (a wait of nothing is never past the free time), so the database names those loads first and only they are read in full.
  const waited = await prisma.$queryRaw<Array<{ id: string }>>`
    select l.id from loads l
    where l.workspace_id = ${workspaceId} and l.deleted_at is null and l.status = 'completed' and l.completed_at >= ${since}
      and (l.dock_wait_minutes > 0 or exists (select 1 from stops s where s.load_id = l.id and s.wait_minutes > 0))${terminalSql(terminal, workspaceId)}`;
  const ids = waited.map((w) => w.id);
  const [loads, thresholds, waived, suppDet] = await Promise.all([
    ids.length === 0
      ? Promise.resolve([])
      : prisma.load.findMany({
          where: { id: { in: ids } },
          select: {
            id: true,
            loadNumber: true,
            brokerName: true,
            originAddress: true,
            destinationAddress: true,
            completedAt: true,
            dockWaitMinutes: true,
            quotedRevenue: true,
            fuelSurcharge: true,
            invoicedAmount: true,
            invoiceLines: true,
            paymentStatus: true,
            snapshotDetentionRate: true,
            snapshotFreeGraceMinutes: true,
            stops: { select: { stopSequence: true, stopType: true, waitMinutes: true } },
            vehicle: { select: { costProfile: { select: { detentionHourlyRate: true, freeGraceMinutes: true } } } }
          },
          orderBy: { completedAt: "desc" }
        }),
    getThresholds(workspaceId),
    waivedDetentionLoads(ids, workspaceId),
    supplementalDetentionByLoad(ids, workspaceId)
  ]);
  const rows: DetentionRow[] = loads
    .map((l) => {
      const dt = detentionOfLoad(l, thresholds.detentionGraceMinutes, suppDet.get(l.id) ?? 0);
      const waivedReason = waived.get(l.id) ?? null;
      return {
        ...dt,
        unbilled: waivedReason ? 0 : dt.unbilled,
        loadId: l.id,
        loadNumber: l.loadNumber,
        broker: l.brokerName,
        lane: `${l.originAddress ?? "?"} → ${l.destinationAddress ?? "?"}`,
        completedAt: l.completedAt,
        invoiced: l.paymentStatus === "invoiced" || l.paymentStatus === "paid",
        waivedReason
      };
    })
    .filter((r) => (r.billable > 0 && !r.waivedReason) || r.noRate);
  const owed = rows.filter((r) => r.unbilled > 0);
  const sumCents = (list: DetentionRow[], pick: (r: DetentionRow) => number) => list.reduce((s, r) => s.plus(new Prisma.Decimal(pick(r))), new Prisma.Decimal(0)).toDecimalPlaces(2).toNumber();
  return {
    rows,
    totalUnbilled: sumCents(owed, (r) => r.unbilled),
    unbilledLoads: owed.length,
    totalBilled: sumCents(rows, (r) => r.billedExtra),
    withoutRate: rows.filter((r) => r.noRate).length
  };
}
