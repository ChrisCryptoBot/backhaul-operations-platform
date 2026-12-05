import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  CLAIM_STATUS_LABEL,
  CLAIM_TYPE_LABEL,
  canMoveClaim,
  claimClock,
  claimNumberOf,
  validateClaimCreate,
  validateClaimUpdate,
  type ClaimCreateInput,
  type ClaimStatus,
  type ClaimType,
  type ClaimUpdateInput
} from "@/lib/claims";
import type { Terminals } from "@/lib/scope";
import { recordAudit } from "./audit";
import { numOrNull } from "./convert";
import { lockWorkspace } from "./plan";
import { allowedFor, loadInScope } from "./scope";
import { inTerminal } from "./terminal-sql";
import { currentWorkspaceId } from "./workspace";
import { workspaceTimezone } from "./zone";

/**
 * OS&D cargo claims on a load (49 CFR Part 370; the rules are lib/claims.ts). Loads review 2026-12-05 (L6): each claim has its own successive number on the desk, its status only
 * moves forward and each step stamps the day it was taken (acknowledged, decided, status letter sent), every change is one transaction that refuses a claim someone else changed
 * first, and a claim recorded by mistake is removed only while still open, kept hidden so its number is never given again.
 */
export type LoadClaimRow = {
  id: string;
  claimNumber: string;
  loadId: string;
  type: ClaimType;
  pieces: number | null;
  amount: number | null;
  claimant: string | null;
  externalNumber: string | null;
  openedAt: Date;
  ackBy: Date;
  decideBy: Date;
  status: ClaimStatus;
  acknowledgedAt: Date | null;
  decidedAt: Date | null;
  statusAdvisedAt: Date | null;
  note: string | null;
  createdAt: Date;
};

export type ClaimResult = { ok: true; id: string } | { ok: false; error: string };

type StoredClaim = Prisma.LoadClaimGetPayload<Record<string, never>>;

const toRow = (c: StoredClaim): LoadClaimRow => ({
  id: c.id,
  claimNumber: c.claimNumber,
  loadId: c.loadId,
  type: c.type as ClaimType,
  pieces: c.pieces,
  amount: numOrNull(c.amount),
  claimant: c.claimant,
  externalNumber: c.externalNumber,
  openedAt: c.openedAt,
  ackBy: c.ackBy,
  decideBy: c.decideBy,
  status: c.status as ClaimStatus,
  acknowledgedAt: c.acknowledgedAt,
  decidedAt: c.decidedAt,
  statusAdvisedAt: c.statusAdvisedAt,
  note: c.note,
  createdAt: c.createdAt
});

const dayIn = (d: Date, tz: string) => d.toLocaleDateString("en-CA", { timeZone: tz });
const money = (d: Prisma.Decimal | null) => (d ? `$${d.toDecimalPlaces(2).toFixed(2)}` : null);
const typeLabel = (t: string) => CLAIM_TYPE_LABEL[t as ClaimType]?.toLowerCase() ?? t;
const statusLabel = (s: string) => CLAIM_STATUS_LABEL[s as ClaimStatus] ?? s;
const CHANGED = { ok: false as const, error: "Someone changed this claim a moment ago. Look at it again, then make your change." };

export async function listLoadClaims(loadId: string, workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<LoadClaimRow[]> {
  const scope = await allowedFor(workspaceId, allowed);
  if (!(await loadInScope(loadId, workspaceId, scope))) return [];
  const rows = await prisma.loadClaim.findMany({ where: { workspaceId, loadId, removedAt: null }, orderBy: [{ openedAt: "desc" }, { id: "desc" }] });
  return rows.map(toRow);
}

export async function createLoadClaim(loadId: string, raw: ClaimCreateInput, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<ClaimResult> {
  const scope = await allowedFor(workspaceId, allowed);
  const check = validateClaimCreate(raw, now);
  if (!check.ok) return check;
  const v = check.value;
  const load = await prisma.load.findFirst({
    where: { id: loadId, workspaceId, deletedAt: null, status: { not: "quote" }, ...inTerminal(scope) },
    select: { id: true, loadNumber: true, brokerName: true }
  });
  if (!load) return { ok: false, error: "That load does not exist." };
  const tz = await workspaceTimezone(workspaceId);
  const amountDec = v.amount != null ? new Prisma.Decimal(v.amount).toDecimalPlaces(2) : null;
  const created = await prisma.$transaction(async (tx) => {
    // Numbered under the desk's lock: two claims recorded at once get two numbers. The highest number ever given (removed claims included) + 1, so none is given twice.
    await lockWorkspace(tx, workspaceId);
    const [{ top } = { top: 0 }] = await tx.$queryRaw<Array<{ top: number }>>`
      select coalesce(max(substring(claim_number from 4)::int), 0)::int as top from load_claims where workspace_id = ${workspaceId} and claim_number ~ '^CL-[0-9]+$'`;
    const claimNumber = claimNumberOf(top + 1);
    const row = await tx.loadClaim.create({
      data: {
        workspaceId,
        loadId,
        claimNumber,
        type: v.type,
        pieces: v.pieces,
        amount: amountDec,
        claimant: v.claimant ?? load.brokerName,
        externalNumber: v.externalNumber,
        openedAt: v.openedAt,
        ackBy: v.ackBy,
        decideBy: v.decideBy,
        status: "open",
        note: v.note
      },
      select: { id: true }
    });
    await recordAudit(
      {
        entity: "load",
        action: "claim_opened",
        loadId,
        loadNumber: load.loadNumber,
        summary: `OS&D ${typeLabel(v.type)} claim ${claimNumber} opened${amountDec ? ` (${money(amountDec)})` : ""}`,
        before: null,
        after: {
          Claim: claimNumber,
          Type: CLAIM_TYPE_LABEL[v.type],
          Amount: money(amountDec),
          Pieces: v.pieces != null ? String(v.pieces) : null,
          Claimant: v.claimant ?? load.brokerName,
          "Claimant's #": v.externalNumber,
          Received: dayIn(v.openedAt, tz),
          "Acknowledge by": dayIn(v.ackBy, tz),
          "Decide by": dayIn(v.decideBy, tz)
        },
        at: now,
        workspaceId
      },
      tx
    );
    return row;
  });
  return { ok: true, id: created.id };
}

/** The claim as this person may reach it: on a load that is on the desk and on their terminals, not removed. */
const reachable = (claimId: string, workspaceId: string, scope: Terminals) => ({ id: claimId, workspaceId, removedAt: null, load: { deletedAt: null, ...inTerminal(scope) } });

export async function updateLoadClaim(claimId: string, raw: ClaimUpdateInput, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<ClaimResult> {
  const scope = await allowedFor(workspaceId, allowed);
  const check = validateClaimUpdate(raw);
  if (!check.ok) return check;
  const v = check.value;
  return prisma.$transaction(async (tx) => {
    const existing = await tx.loadClaim.findFirst({ where: reachable(claimId, workspaceId, scope), include: { load: { select: { loadNumber: true } } } });
    if (!existing) return { ok: false as const, error: "That OS&D claim does not exist." };
    const from = existing.status as ClaimStatus;
    const to = v.status ?? from;
    if (to !== from && !canMoveClaim(from, to)) {
      return { ok: false as const, error: `A claim that is ${statusLabel(from).toLowerCase()} cannot go to ${statusLabel(to).toLowerCase()}: a claim only moves forward, so the dates it shows stay true.` };
    }
    const amountDec = v.amount !== undefined ? (v.amount != null ? new Prisma.Decimal(v.amount).toDecimalPlaces(2) : null) : existing.amount;
    // Each step stamps the day it was taken, once: a date already on the claim is never written over.
    const stamps: Prisma.LoadClaimUpdateManyMutationInput = {};
    if (to !== from && to === "acknowledged" && !existing.acknowledgedAt) stamps.acknowledgedAt = now;
    if (to !== from && (to === "settled" || to === "denied") && !existing.decidedAt) stamps.decidedAt = now;
    const res = await tx.loadClaim.updateMany({
      // Refused when someone moved it first.
      where: { id: claimId, workspaceId, removedAt: null, status: from, updatedAt: existing.updatedAt },
      data: {
        ...(v.type !== undefined ? { type: v.type } : {}),
        ...(to !== from ? { status: to } : {}),
        ...(v.pieces !== undefined ? { pieces: v.pieces } : {}),
        ...(v.amount !== undefined ? { amount: amountDec } : {}),
        ...(v.claimant !== undefined ? { claimant: v.claimant } : {}),
        ...(v.externalNumber !== undefined ? { externalNumber: v.externalNumber } : {}),
        ...(v.note !== undefined ? { note: v.note } : {}),
        ...stamps
      }
    });
    if (res.count !== 1) return CHANGED;
    const nextType = v.type ?? existing.type;
    await recordAudit(
      {
        entity: "load",
        action: "claim_updated",
        loadId: existing.loadId,
        loadNumber: existing.load.loadNumber,
        summary: `OS&D ${typeLabel(nextType)} claim ${existing.claimNumber} ${to !== from ? `marked ${statusLabel(to).toLowerCase()}` : "updated"}`,
        before: { Status: statusLabel(from), Amount: money(existing.amount), Note: existing.note },
        after: { Status: statusLabel(to), Amount: money(amountDec), Note: v.note !== undefined ? v.note : existing.note },
        at: now,
        workspaceId
      },
      tx
    );
    return { ok: true as const, id: claimId };
  });
}

/** The written status letter of an undecided claim past its 120 days was sent: the day is stamped, and the next is due at the end of the next 60 days (370.9(a)). */
export async function markClaimStatusLetter(claimId: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<ClaimResult> {
  const scope = await allowedFor(workspaceId, allowed);
  const tz = await workspaceTimezone(workspaceId);
  return prisma.$transaction(async (tx) => {
    const c = await tx.loadClaim.findFirst({ where: reachable(claimId, workspaceId, scope), include: { load: { select: { loadNumber: true } } } });
    if (!c) return { ok: false as const, error: "That OS&D claim does not exist." };
    const due = claimClock({ status: c.status as ClaimStatus, ackBy: c.ackBy, decideBy: c.decideBy, statusAdvisedAt: c.statusAdvisedAt }, now).letterDue;
    if (!due) return { ok: false as const, error: "No status letter is due on this claim: one is owed only while it is undecided, from its 120th day." };
    const res = await tx.loadClaim.updateMany({ where: { id: claimId, workspaceId, removedAt: null, updatedAt: c.updatedAt }, data: { statusAdvisedAt: now } });
    if (res.count !== 1) return CHANGED;
    await recordAudit(
      {
        entity: "load",
        action: "claim_status_letter",
        loadId: c.loadId,
        loadNumber: c.load.loadNumber,
        summary: `Status letter sent on OS&D claim ${c.claimNumber}`,
        before: { "Last status letter": c.statusAdvisedAt ? dayIn(c.statusAdvisedAt, tz) : null },
        after: { "Last status letter": dayIn(now, tz), "Letter that was due": dayIn(due, tz) },
        at: now,
        workspaceId
      },
      tx
    );
    return { ok: true as const, id: claimId };
  });
}

/** A claim recorded by mistake, while it is still open: hidden, kept (its number is never given again). Anything further along is closed instead, so its file stays. */
export async function removeLoadClaim(claimId: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<ClaimResult> {
  const scope = await allowedFor(workspaceId, allowed);
  return prisma.$transaction(async (tx) => {
    const existing = await tx.loadClaim.findFirst({ where: reachable(claimId, workspaceId, scope), include: { load: { select: { loadNumber: true } } } });
    if (!existing) return { ok: false as const, error: "That OS&D claim is already gone." };
    if (existing.status !== "open" || existing.acknowledgedAt || existing.statusAdvisedAt) {
      return { ok: false as const, error: `Claim ${existing.claimNumber} is ${statusLabel(existing.status).toLowerCase()}, so its file is kept: close it instead.` };
    }
    const res = await tx.loadClaim.updateMany({ where: { id: claimId, workspaceId, removedAt: null, status: "open", updatedAt: existing.updatedAt }, data: { removedAt: now } });
    if (res.count !== 1) return CHANGED;
    await recordAudit(
      {
        entity: "load",
        action: "claim_removed",
        loadId: existing.loadId,
        loadNumber: existing.load.loadNumber,
        summary: `OS&D ${typeLabel(existing.type)} claim ${existing.claimNumber} removed`,
        before: { Claim: existing.claimNumber, Type: CLAIM_TYPE_LABEL[existing.type as ClaimType] ?? existing.type, Status: statusLabel(existing.status), Amount: money(existing.amount) },
        after: null,
        at: now,
        workspaceId
      },
      tx
    );
    return { ok: true as const, id: claimId };
  });
}
