import { prisma } from "@/lib/db";
import { CHOSEN_TO_DRIVER, DOC_KINDS, DOC_LABEL, isDocKind, isKeptPaper, papersKeptReason, type DocKind } from "@/lib/documents";
import { recordAudit } from "./audit";
import { removeFiles, storeFile } from "./message-files";
import type { CheckedFile } from "./messages";
import type { Terminals } from "@/lib/scope";
import { storageRefusal } from "./storage";
import { allowedFor } from "./scope";
import { inTerminal } from "./terminal-sql";
import { currentWorkspaceId } from "./workspace";

/**
 * Documents kept on a load: the rate confirmation it was booked from, the proof of delivery, a receipt, anything else. A file is checked like a message attachment (its real type
 * and size, pictures stripped of their location) before it is kept, stored in the desk's private storage, and named by a row here. Factoring reads these rows: a document that is
 * not here is not in the packet. Every add and remove is one transaction with its audit event.
 */
export { DOC_KINDS, DOC_LABEL, isDocKind, type DocKind };
export const DOCS_PER_LOAD = 20;

export type DocResult = { ok: true; id: string } | { ok: false; error: string };
/** `stopId` is the delivery stop a proof of delivery belongs to; blank is the whole load. */
export type DocRow = { id: string; kind: DocKind; name: string; mime: string; bytes: number; createdAt: Date; addedBy: string; stopId: string | null; /** Kind "other" only: the dispatcher sends it to the driver. */ toDriver: boolean };

export async function addLoadDocument(loadId: string, kind: string, file: CheckedFile, now = new Date(), workspaceId = currentWorkspaceId(), addedBy = "Dispatcher", stopId: string | null = null, toDriver = false, allowed?: Terminals): Promise<DocResult> {
  const scope = await allowedFor(workspaceId, allowed);
  if (!isDocKind(kind)) return { ok: false, error: "Say what kind of document it is." };
  const load = await prisma.load.findFirst({ where: { id: loadId, workspaceId, deletedAt: null, status: { not: "quote" }, ...inTerminal(scope) }, select: { id: true, loadNumber: true, factoringStatus: true, stops: { select: { id: true, stopType: true, stopRole: true } } } });
  if (!load) return { ok: false, error: "That load does not exist." };
  // What went to the factor must stay as it was sent: nothing is added to it either.
  if (load.factoringStatus !== "none" && load.factoringStatus !== "rejected") return { ok: false, error: "This load's invoice has gone to a factoring company, so its documents stay as they were sent." };
  // A proof of delivery can belong to one delivery stop; nothing else is tied to a stop.
  if (stopId) {
    const stop = load.stops.find((s) => s.id === stopId);
    if (kind !== "pod" || !stop || (stop.stopRole ?? stop.stopType) !== "delivery") return { ok: false, error: "A stop can only be named on a proof of delivery, and it has to be one of this load's delivery stops." };
  }
  const full = { ok: false as const, error: `A load can carry up to ${DOCS_PER_LOAD} documents.` };
  if ((await prisma.loadDocument.count({ where: { loadId, workspaceId } })) >= DOCS_PER_LOAD) return full;
  const refused = await storageRefusal(file.data.length, workspaceId);
  if (refused) return { ok: false, error: refused };
  const stored = await storeFile(workspaceId, file);
  try {
    const doc = await prisma.$transaction(async (tx) => {
      // Counted again under a lock on the load: several files added at the same moment each saw room above, and only this makes the limit hold.
      await tx.$queryRaw`select id from loads where id = ${loadId} for update`;
      if ((await tx.loadDocument.count({ where: { loadId, workspaceId } })) >= DOCS_PER_LOAD) return null;
      const d = await tx.loadDocument.create({ data: { id: stored.id, workspaceId, loadId, kind, name: stored.name, mime: stored.mime, bytes: stored.bytes, sha256: stored.sha256, storageKey: stored.storageKey, addedBy, stopId: stopId || null, toDriver: kind === CHOSEN_TO_DRIVER && toDriver } });
      await recordAudit({ entity: "load", action: "document_added", loadId, loadNumber: load.loadNumber, summary: `${DOC_LABEL[kind]} added: ${stored.name}`, before: null, after: { Document: stored.name, Kind: DOC_LABEL[kind] }, at: now, workspaceId }, tx);
      return d;
    });
    if (!doc) {
      await removeFiles([stored.storageKey]);
      return full;
    }
    return { ok: true, id: doc.id };
  } catch (e) {
    await removeFiles([stored.storageKey]);
    throw e;
  }
}

export async function listLoadDocuments(loadId: string, workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<DocRow[]> {
  const scope = await allowedFor(workspaceId, allowed);
  const rows = await prisma.loadDocument.findMany({ where: { loadId, workspaceId, load: { deletedAt: null, ...inTerminal(scope) } }, orderBy: { createdAt: "asc" } });
  return rows.map((d) => ({ id: d.id, kind: d.kind as DocKind, name: d.name, mime: d.mime, bytes: d.bytes, createdAt: d.createdAt, addedBy: d.addedBy, stopId: d.stopId, toDriver: d.toDriver }));
}

/** Send a file of kind "other" to the load's driver, or take it back. The bridge mirror (server/bridge/documents.ts) does the sending on its next run; other kinds go or stay by their kind. */
export async function setDocumentToDriver(id: string, toDriver: boolean, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<DocResult> {
  const scope = await allowedFor(workspaceId, allowed);
  const d = await prisma.loadDocument.findFirst({ where: { id, workspaceId, load: { deletedAt: null, ...inTerminal(scope) } }, include: { load: { select: { loadNumber: true } } } });
  if (!d) return { ok: false, error: "That document does not exist." };
  if (d.kind !== CHOSEN_TO_DRIVER) return { ok: false, error: `A ${DOC_LABEL[d.kind as DocKind]?.toLowerCase() ?? "document"} cannot be switched: only a file filed as Other can.` };
  if (d.toDriver === toDriver) return { ok: true, id };
  await prisma.$transaction(async (tx) => {
    await tx.loadDocument.update({ where: { id }, data: { toDriver } });
    await recordAudit({ entity: "load", action: "document_shared", loadId: d.loadId, loadNumber: d.load.loadNumber, summary: toDriver ? `${d.name} sent to the driver` : `${d.name} no longer sent to the driver`, before: { "Sent to driver": d.toDriver ? "Yes" : "No" }, after: { "Sent to driver": toDriver ? "Yes" : "No" }, at: now, workspaceId }, tx);
  });
  return { ok: true, id };
}

export async function removeLoadDocument(id: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<DocResult> {
  const scope = await allowedFor(workspaceId, allowed);
  const found = await prisma.loadDocument.findFirst({ where: { id, workspaceId, load: { deletedAt: null, ...inTerminal(scope) } }, select: { loadId: true } });
  if (!found) return { ok: false, error: "That document does not exist." };
  // Checked and removed under the same lock on the load that adding takes, so a delivery, an invoice or a statement made in the same moment is seen.
  const out = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`select id from loads where id = ${found.loadId} for update`;
    const d = await tx.loadDocument.findFirst({
      where: { id, workspaceId, load: { deletedAt: null, ...inTerminal(scope) } },
      include: { load: { select: { loadNumber: true, status: true, paymentStatus: true, factoringStatus: true, settlement: { select: { id: true } }, settlementLegs: { select: { id: true }, take: 1 } } } }
    });
    if (!d) return { ok: false as const, error: "That document does not exist." };
    // What went to the factor must stay as it was sent.
    if (d.load.factoringStatus !== "none" && d.load.factoringStatus !== "rejected") return { ok: false as const, error: "This load's invoice has gone to a factoring company, so its documents stay as they were sent." };
    if (isKeptPaper(d.kind)) {
      const kept = papersKeptReason({ status: d.load.status, paymentStatus: d.load.paymentStatus, onStatement: !!d.load.settlement || d.load.settlementLegs.length > 0 });
      if (kept) return { ok: false as const, error: kept };
    }
    await tx.loadDocument.delete({ where: { id } });
    await recordAudit({ entity: "load", action: "document_removed", loadId: d.loadId, loadNumber: d.load.loadNumber, summary: `${DOC_LABEL[d.kind as DocKind] ?? d.kind} removed: ${d.name}`, before: { Document: d.name }, after: null, at: now, workspaceId }, tx);
    return { ok: true as const, storageKey: d.storageKey };
  });
  if (!out.ok) return out;
  await removeFiles([out.storageKey]);
  return { ok: true, id };
}

/**
 * How many of a delivered load's delivery stops have no proof of delivery on file, for each load given. A proof with no stop named covers the whole load. Null for a load with no delivery
 * stop to ask about. Used by the alert and the invoice caution.
 */
export async function podStopsMissing(loadIds: string[], workspaceId = currentWorkspaceId()): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (loadIds.length === 0) return out;
  const [docs, stops, imported] = await Promise.all([
    prisma.loadDocument.findMany({ where: { workspaceId, loadId: { in: loadIds }, kind: "pod" }, select: { loadId: true, stopId: true } }),
    prisma.stop.findMany({ where: { loadId: { in: loadIds } }, select: { id: true, loadId: true, stopType: true, stopRole: true } }),
    prisma.load.findMany({ where: { workspaceId, id: { in: loadIds }, channel: { startsWith: "import:" } }, select: { id: true } })
  ]);
  // A load imported from a file is history: the stops it may carry hold the times its file gave, and no proof of delivery was ever the desk's to ask for.
  const history = new Set(imported.map((l) => l.id));
  const byLoad = <T extends { loadId: string }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) {
      const list = m.get(r.loadId);
      if (list) list.push(r);
      else m.set(r.loadId, [r]);
    }
    return m;
  };
  const docsOf = byLoad(docs);
  const deliveriesOf = byLoad(stops.filter((s) => (s.stopRole ?? s.stopType) === "delivery"));
  for (const id of loadIds) {
    if (history.has(id)) continue;
    const mine = docsOf.get(id) ?? [];
    const deliveries = deliveriesOf.get(id) ?? [];
    if (deliveries.length === 0) continue;
    if (mine.some((d) => d.stopId == null)) {
      out.set(id, 0);
      continue;
    }
    const covered = new Set(mine.map((d) => d.stopId));
    out.set(id, deliveries.filter((s) => !covered.has(s.id)).length);
  }
  return out;
}

/** Which kinds of document a load has (for the factoring packet). */
export async function documentKinds(loadId: string, workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<Set<DocKind>> {
  const scope = await allowedFor(workspaceId, allowed);
  const rows = await prisma.loadDocument.findMany({ where: { loadId, workspaceId, load: { deletedAt: null, ...inTerminal(scope) } }, select: { kind: true }, distinct: ["kind"] });
  return new Set(rows.map((r) => r.kind as DocKind));
}

/**
 * The one rule for what a factoring packet is made of (docs/MONEY_PLAN.md, rule B), used by the factoring view, the packet and the schedule of accounts alike: a load has its rate
 * confirmation or its proof of delivery only when that file is kept on the load as a document. A delivery photo the driver's phone sent is a link, not a kept file, so it cannot go in a
 * packet and does not count; `photoOnly` says when it is the only proof there is, so the screen can ask for it to be saved as a document.
 */
export async function packetFiles(loadIds: string[], workspaceId = currentWorkspaceId()): Promise<Map<string, { rateCon: boolean; pod: boolean; photoOnly: boolean }>> {
  const out = new Map<string, { rateCon: boolean; pod: boolean; photoOnly: boolean }>();
  if (loadIds.length === 0) return out;
  const [docs, photos] = await Promise.all([
    prisma.loadDocument.findMany({ where: { workspaceId, loadId: { in: loadIds }, kind: { in: ["rate_con", "pod"] } }, select: { loadId: true, kind: true } }),
    prisma.stop.findMany({ where: { loadId: { in: loadIds }, podPhotoUrl: { not: null } }, select: { loadId: true } })
  ]);
  const withPhoto = new Set(photos.map((p) => p.loadId));
  for (const id of loadIds) {
    const mine = docs.filter((d) => d.loadId === id);
    const pod = mine.some((d) => d.kind === "pod");
    out.set(id, { rateCon: mine.some((d) => d.kind === "rate_con"), pod, photoOnly: !pod && withPhoto.has(id) });
  }
  return out;
}
