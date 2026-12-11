import { prisma } from "@/lib/db";
import { notQuote } from "@/lib/quote-status";
import type { Terminals } from "@/lib/scope";
import { recordAudit } from "./audit";
import { deskStatusOf } from "./queries";
import { allowedFor, loadInScope } from "./scope";
import { inTerminal } from "./terminal-sql";
import { currentWorkspaceId } from "./workspace";

/**
 * Where a driver's phone and the desk do not agree. The driver link writes each as an audit event ("driver_link_flag"); nothing else is stored, so what is still standing is worked out here.
 *   - an ANSWER the desk could not apply (entity "assignment": server/bridge/service.ts): the driver may be rolling on a load the desk took off them. It goes when the load is assigned, sent or
 *     recalled again, or when someone marks it handled.
 *   - a STOP TIME the desk kept its own over (entity "load": server/bridge/stops.ts): it goes when someone marks it handled.
 * On a load that has closed, either shows for a week.
 */
export type LinkFlag = { message: string; at: Date };
export type LinkFlags = {
  /** Newest standing answer, and newest standing stop time, by load. */
  answers: Map<string, LinkFlag>;
  stops: Map<string, LinkFlag>;
  /** The loads above that are not among the open ones asked about, with their state ("deleted" for a removed one). */
  closed: Map<string, { loadNumber: string | null; status: string; paymentStatus: string | null }>;
};

const CLOSED_FLAG_DAYS = 7;
const DAY = 86_400_000;
const FLAG = { action: "driver_link_flag", entity: { in: ["assignment", "load"] } };
const FIELDS = { loadId: true, entity: true, summary: true, createdAt: true };

export async function linkFlags(workspaceId: string, now: Date, openIds: string[], terminal: Terminals): Promise<LinkFlags> {
  const out: LinkFlags = { answers: new Map(), stops: new Map(), closed: new Map() };
  // The newest of each kind on each load: one kind never hides the other.
  const newest = { orderBy: { createdAt: "desc" as const }, distinct: ["loadId" as const, "entity" as const], select: FIELDS };
  const [onOpen, recent] = await Promise.all([
    openIds.length > 0 ? prisma.auditEvent.findMany({ where: { workspaceId, ...FLAG, loadId: { in: openIds } }, ...newest }) : [],
    prisma.auditEvent.findMany({ where: { workspaceId, ...FLAG, createdAt: { gte: new Date(now.getTime() - CLOSED_FLAG_DAYS * DAY) }, loadId: { not: null } }, ...newest })
  ]);
  // The open loads are left out here, not in the query: a week of flags is a handful of rows, and a NOT IN of every open load's id is a parameter list of thousands at a big fleet.
  const openSet = new Set(openIds);
  const elsewhere = recent.filter((f) => !openSet.has(f.loadId!));
  const ids = [...new Set([...onOpen, ...elsewhere].map((f) => f.loadId!))];
  if (ids.length === 0) return out;
  const [moves, handled, closed] = await Promise.all([
    prisma.assignmentEvent.groupBy({ by: ["loadId"], where: { workspaceId, loadId: { in: ids } }, _max: { createdAt: true } }),
    prisma.auditEvent.groupBy({ by: ["loadId"], where: { workspaceId, action: "driver_link_flag_cleared", loadId: { in: ids } }, _max: { createdAt: true } }),
    elsewhere.length > 0
      ? prisma.load.findMany({ where: { id: { in: elsewhere.map((f) => f.loadId!) }, workspaceId, ...notQuote, AND: [inTerminal(terminal)] }, select: { id: true, loadNumber: true, status: true, paymentStatus: true, deletedAt: true } })
      : []
  ]);
  const moved = new Map(moves.map((m) => [m.loadId, m._max.createdAt?.getTime() ?? 0]));
  const cleared = new Map(handled.map((m) => [m.loadId!, m._max.createdAt?.getTime() ?? 0]));
  const loadOf = new Map(closed.map((l) => [l.id, l]));
  for (const f of [...onOpen, ...elsewhere]) {
    const id = f.loadId!;
    const at = f.createdAt.getTime();
    if ((cleared.get(id) ?? 0) >= at) continue;
    if (f.entity === "assignment" && (moved.get(id) ?? 0) >= at) continue;
    if (!openSet.has(id)) {
      const l = loadOf.get(id);
      if (!l) continue;
      out.closed.set(id, { loadNumber: l.loadNumber, status: l.deletedAt ? "deleted" : deskStatusOf(l.status), paymentStatus: l.paymentStatus });
    }
    (f.entity === "assignment" ? out.answers : out.stops).set(id, { message: f.summary, at: f.createdAt });
  }
  return out;
}

export type HandledResult = { ok: true } | { ok: false; error: string };

/**
 * Someone has spoken to the driver and put the load right: what the phone and the desk disagree about on it stops being an alert. Why is kept in the audit trail with their name; a later answer
 * from the phone is a new disagreement and shows again. Held to the person's terminals (a deleted load's flag can be handled too: there is nothing else to do about it).
 */
export async function clearLinkFlag(loadId: string, reasonRaw: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<HandledResult> {
  const reason = (reasonRaw ?? "").replace(/\s+/g, " ").trim();
  if (reason.length < 3) return { ok: false, error: "Say what was done, in a few words: it goes in the audit trail with your name." };
  if (reason.length > 300) return { ok: false, error: "300 characters at most." };
  const scope = await allowedFor(workspaceId, allowed);
  const found = await loadInScope(loadId, workspaceId, scope, { includeDeleted: true });
  const load = found ? await prisma.load.findFirst({ where: { id: found.id, workspaceId }, select: { id: true, loadNumber: true } }) : null;
  if (!load) return { ok: false, error: "That load does not exist." };
  const standing = await linkFlags(workspaceId, now, [load.id], scope);
  const said = [standing.answers.get(load.id), standing.stops.get(load.id)].filter((f): f is LinkFlag => f != null);
  if (said.length === 0) return { ok: false, error: "The phone and the desk agree on this load now. Reload the page." };
  await recordAudit({
    entity: "load",
    action: "driver_link_flag_cleared",
    loadId: load.id,
    loadNumber: load.loadNumber,
    summary: "Marked handled: the driver's phone and the desk had disagreed",
    reason,
    before: { "The phone said": said.map((f) => f.message).join(" ") },
    after: { "The phone said": null },
    // Never before the flag it answers: a clock that runs a moment behind the link's would leave it standing.
    at: new Date(Math.max(now.getTime(), ...said.map((f) => f.at.getTime()))),
    workspaceId
  });
  return { ok: true };
}
