import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { ATTACHMENTS_PER_MESSAGE, checkAttachment } from "@/lib/attachments";
import { attachmentPathAllowed, BRIDGE_KEEP_MS, deskBodyOf, fileNameOf, isPullable, toDriverRow, type DriverMessageRow, type NotKept, type SentFile } from "@/lib/driver-messages";
import { deskFilePath } from "@/lib/load-documents";
import { readFile, removeFiles, storeFile } from "@/server/tl/message-files";
import { storageRefusal } from "@/server/tl/storage";
import { recordAudits } from "@/server/tl/audit";
import { noticesForMessages } from "@/server/tl/notice-write";
import { advanceCursor, cursorFailed, readCursor } from "@/server/partners/external-refs";
import { driverMode } from "./outbox";
import type { BridgeTransport } from "./transport";

/**
 * Driver messages over the bridge (Phase 2 step 3; the carrier owns the record, D4). The desk's Thread/Message stay the record; the bridge carries them:
 * - out: `sendMessage` queues a `message` outbox row in the same transaction as the desk message (bridged drivers only); the leased flush (./service) delivers it here and stamps
 *   the desk message's `deliveredAt`;
 * - in: `pullDriverMessages` takes the phone's rows into the desk thread (the bridge row id is the desk message's clientId, so a pull that runs twice keeps one copy), stamps them
 *   delivered on the bridge, and carries read marks both ways.
 * Files: the desk's files are put in its folder for that driver's phone before the row goes (sync plan Step 4), except one that is a load's rate confirmation. The phone's photos are fetched into the desk's own storage when the message is taken, through the same
 * checks a dispatcher's upload passes and inside the plan's storage allowance; a file that cannot be kept is named in the text with the reason.
 * Retention (Chris, 2026-11-21): `purgeDriverMessages` takes a row and its files off the bridge one day after it was read; the desk keeps the record.
 */
type Tx = Prisma.TransactionClient;

/** Queue a desk message for the driver's phone, inside the transaction that saves it. Nothing for a driver who is not bridged. */
export async function enqueueMessage(tx: Tx, i: { workspaceId: string; driverId: string; messageId: string; now?: Date }): Promise<boolean> {
  const mode = await driverMode(i.driverId, i.workspaceId, tx);
  if (mode.mode !== "bridged") return false;
  const driver = await tx.driver.findFirstOrThrow({ where: { id: i.driverId, workspaceId: i.workspaceId }, select: { phoneUserId: true } });
  await tx.bridgeOutbox.create({ data: { workspaceId: i.workspaceId, loadId: null, kind: "message", messageId: i.messageId, phoneUserId: driver.phoneUserId!, nextAttemptAt: i.now ?? new Date() } });
  return true;
}

/**
 * Put one desk message on the bridge. Null when there is nothing to send (the message is gone, or the driver's phone is not the one it was queued for: they unlinked or relinked).
 * A re-delivery of the same message returns the row already there (client id = the desk Message.id).
 */
export async function deliverDriverMessage(transport: BridgeTransport, orgId: string, workspaceId: string, item: { messageId: string | null; phoneUserId: string }): Promise<{ rowId: string; messageId: string } | null> {
  if (!item.messageId) return null;
  const m = await prisma.message.findFirst({
    where: { id: item.messageId, direction: "out", thread: { workspaceId } },
    select: { id: true, body: true, sentBy: true, load: { select: { loadNumber: true } }, attachments: { select: { id: true, name: true, mime: true, bytes: true, sha256: true, storageKey: true } }, thread: { select: { driver: { select: { id: true, phoneUserId: true } } } } }
  });
  if (!m || m.thread.driver.phoneUserId !== item.phoneUserId) return null;
  // The files first: a message never names one the phone cannot open. The bytes of a rate confirmation never go, whatever they were attached as; nor does one no longer on the desk.
  const rateCons = new Set(
    m.attachments.length === 0 ? [] : (await prisma.loadDocument.findMany({ where: { workspaceId, kind: "rate_con", sha256: { in: m.attachments.map((a) => a.sha256) } }, select: { sha256: true } })).map((d) => d.sha256)
  );
  const files: SentFile[] = [];
  for (const a of m.attachments) {
    const data = rateCons.has(a.sha256) ? null : await readFile(a.storageKey);
    if (!data) continue;
    const path = deskFilePath(orgId, item.phoneUserId, a.id, a.mime);
    try {
      await transport.uploadDeskFile(path, data, a.mime);
    } catch (e) {
      // No answer: the message waits with its files. Refused: the words go without this one (the phone says a file is with dispatch).
      if ((e as { code?: string }).code === "unreachable") throw e;
      continue;
    }
    files.push({ path, name: a.name ?? fileNameOf(path), mime: a.mime, bytes: a.bytes });
  }
  const row = await transport.insertDriverMessage(
    toDriverRow({ orgId, phoneUserId: item.phoneUserId, deskDriverId: m.thread.driver.id, messageId: m.id, body: m.body, fileCount: m.attachments.length, loadNumber: m.load?.loadNumber ?? null, senderName: m.sentBy, files })
  );
  return { rowId: row.id, messageId: m.id };
}

export type MessagePullResult = { taken: number; ignored: number; failed: number; readByDriver: number; readOnDesk: number; files: number; waiting: number };

/**
 * Fetch a driver row's photos and keep the ones that pass. Nothing is stored here; the caller stores inside its own transaction's lifetime. `unreachable`: the link did not answer,
 * so the row is left on the bridge and taken on the next run (never taken without its files).
 */
async function fetchFiles(transport: BridgeTransport, orgId: string, workspaceId: string, row: DriverMessageRow): Promise<{ checked: Extract<ReturnType<typeof checkAttachment>, { ok: true }>[]; notKept: Partial<Record<NotKept, number>> } | "unreachable"> {
  const notKept: Partial<Record<NotKept, number>> = {};
  const add = (k: NotKept, n = 1) => (notKept[k] = (notKept[k] ?? 0) + n);
  const list = (Array.isArray(row.attachments) ? row.attachments : []).filter((a) => typeof a?.path === "string");
  const checked: Extract<ReturnType<typeof checkAttachment>, { ok: true }>[] = [];
  for (const [i, a] of list.entries()) {
    // Over the desk's own per-message limit, or a path outside this driver's folder: refused, never fetched.
    if (i >= ATTACHMENTS_PER_MESSAGE || !attachmentPathAllowed(orgId, row.driver_sub, a.path)) {
      add("refused");
      continue;
    }
    let data: Uint8Array | null;
    try {
      data = await transport.downloadDriverFile(a.path);
    } catch (e) {
      if ((e as { code?: string }).code === "unreachable") return "unreachable";
      add("refused");
      continue;
    }
    if (!data) {
      add("gone");
      continue;
    }
    const c = checkAttachment(a.name ?? fileNameOf(a.path), a.mime ?? null, data);
    if (!c.ok) add("refused");
    else checked.push(c);
  }
  if (checked.length > 0 && (await storageRefusal(checked.reduce((s, f) => s + f.data.length, 0), workspaceId))) {
    add("full", checked.length);
    return { checked: [], notKept };
  }
  return { checked, notKept };
}

/** Where the pull keeps its place and says how it went (SyncCursor, provider "bridge"; Messages review Phase 1). Row 14 / row 21 read these too. */
export const BRIDGE_PROVIDER = "bridge";
export const MESSAGE_STREAMS = {
  /** Health of the inbound pull (cron or live); its cursor holds the bridge ids of driver rows no desk driver matches (Q9: left on the bridge, counted). */
  toDesk: "to_desk",
  /** How many runs each failing driver row has failed, as JSON `{ rowId: n }`. */
  failures: "to_desk_failures",
  /** The dispatcher's reads carried to the bridge: `readAt|messageId` of the last one sent. */
  deskReads: "desk_reads",
  /** The driver's reads carried to the desk: `read_at|bridgeRowId` of the last one taken. */
  driverReads: "driver_reads",
  /** Written only by the bridge cron, at the end of each run (the live pull never links or purges, so it must not stand in for the cron). */
  cron: "cron"
} as const;

/** Driver rows a run looks at: up to PAGES pages of PAGE, paging past rows left behind (B1). */
const PAGE = 200;
const PAGES = 5;
/** Ids go in a PATCH's URL: 100 keeps it near 3.7 KB (review G5). */
const STAMP_BATCH = 100;
const READ_BATCHES = 10;
/**
 * Read marks are walked by time, and a mark can commit after a run has passed its time (the desk writes `readAt` on whichever server handled the click; the bridge stamps `read_at` inside a
 * transaction that commits later). Each run looks this far back behind its cursor again; a mark already carried is a no-op there.
 */
export const READ_LOOKBACK_MS = 10 * 60_000;
/** A cursor's first run starts this far back, never at the start of time. */
const READ_WINDOW_DAYS = 30;
/** A row that has failed on this many runs is taken with its words, its files named as not kept (Chris 2026-12-09). */
export const GIVE_UP_RUNS = 3;
const KEPT_ENTRIES = 500;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);

function chunks<T>(list: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

/** A small JSON value kept in a stream's cursor; a value that does not read is the fallback. */
async function readState<T>(workspaceId: string, stream: string, fallback: T): Promise<T> {
  const c = await readCursor(BRIDGE_PROVIDER, stream, workspaceId);
  if (!c.cursor) return fallback;
  try {
    return JSON.parse(c.cursor) as T;
  } catch {
    return fallback;
  }
}

/** A stream that is a record, not a resume point: written as it stands, last writer wins (two runs at once count the same rows). */
export async function writeStream(workspaceId: string, stream: string, cursor: string | null, now: Date, error: string | null = null): Promise<void> {
  const ok = error === null ? { lastOkAt: now } : {};
  await prisma.syncCursor.upsert({
    where: { workspaceId_provider_stream: { workspaceId, provider: BRIDGE_PROVIDER, stream } },
    update: { cursor, lastRunAt: now, lastError: error, ...ok },
    create: { workspaceId, provider: BRIDGE_PROVIDER, stream, cursor, lastRunAt: now, lastError: error, ...ok }
  });
}

/** `time|id`; an empty id means "from that time on". */
type Key = { at: string; id: string };
const keyText = (k: Key): string => `${k.at}|${k.id}`;
function keyOf(text: string | null): Key | null {
  if (!text) return null;
  const i = text.indexOf("|");
  if (i < 0 || !Number.isFinite(Date.parse(text.slice(0, i)))) return null;
  return { at: text.slice(0, i), id: text.slice(i + 1) };
}

/**
 * Which desk driver each phone row belongs to (review B1, G2). A row carries the desk driver id its phone's link held when the driver wrote it: that driver, when the row's phone is theirs
 * now, was theirs last, or the bridge shows an ended link between the two (a driver who unlinked or moved to a new phone just after writing). Otherwise whoever holds that phone now, as
 * before. A row no driver here matches is left out.
 */
async function matchDrivers(transport: BridgeTransport, orgId: string, workspaceId: string, rows: DriverMessageRow[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (rows.length === 0) return out;
  const ids = [...new Set(rows.map((r) => r.desk_driver_id).filter((x): x is string => typeof x === "string" && x !== ""))];
  const subs = [...new Set(rows.map((r) => r.driver_sub))];
  const [named, holding] = await Promise.all([
    ids.length > 0 ? prisma.driver.findMany({ where: { workspaceId, id: { in: ids } }, select: { id: true, phoneUserId: true, lastPhoneUserId: true } }) : Promise.resolve([]),
    prisma.driver.findMany({ where: { workspaceId, phoneUserId: { in: subs } }, select: { id: true, phoneUserId: true } })
  ]);
  const byId = new Map(named.map((d) => [d.id, d]));
  const holder = new Map(holding.map((d) => [d.phoneUserId!, d.id]));
  const own = (r: DriverMessageRow) => {
    const d = r.desk_driver_id ? byId.get(r.desk_driver_id) : undefined;
    return d && (r.driver_sub === d.phoneUserId || r.driver_sub === d.lastPhoneUserId) ? d.id : null;
  };
  const toCheck = rows.filter((r) => r.desk_driver_id && byId.has(r.desk_driver_id) && !own(r));
  const ended = new Set<string>();
  if (toCheck.length > 0) {
    const links = await transport.endedLinksFor(orgId, [...new Set(toCheck.map((r) => r.desk_driver_id!))], [...new Set(toCheck.map((r) => r.driver_sub))]);
    for (const l of links) if (l.claimed_by) ended.add(`${l.desk_driver_id}|${l.claimed_by}`);
  }
  for (const r of rows) {
    const named = own(r) ?? (r.desk_driver_id && ended.has(`${r.desk_driver_id}|${r.driver_sub}`) ? r.desk_driver_id : null);
    const driverId = named ?? holder.get(r.driver_sub) ?? null;
    if (driverId) out.set(r.id, driverId);
  }
  return out;
}

/**
 * Take one phone row into its driver's thread. "waiting" when the link did not hand over a file (the row stays and is taken on a later run, with the file). `withoutFiles`: a row that
 * has failed GIVE_UP_RUNS times is taken with its words, its files named as refused. Idempotent: the bridge row id is the desk message's clientId.
 */
/**
 * Review m7: the threads of a page's drivers in three reads whatever the page holds (those there, the missing ones made, all read back), and which of the page's rows the desk already has,
 * so each row then costs only its own write.
 */
async function pageThreads(workspaceId: string, driverIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(driverIds)];
  if (ids.length === 0) return new Map();
  const there = await prisma.thread.findMany({ where: { driverId: { in: ids } }, select: { id: true, driverId: true } });
  const missing = ids.filter((d) => !there.some((t) => t.driverId === d));
  if (missing.length === 0) return new Map(there.map((t) => [t.driverId, t.id]));
  await prisma.thread.createMany({ data: missing.map((driverId) => ({ workspaceId, driverId })), skipDuplicates: true });
  const all = await prisma.thread.findMany({ where: { driverId: { in: ids } }, select: { id: true, driverId: true } });
  return new Map(all.map((t) => [t.driverId, t.id]));
}

async function takeRow(transport: BridgeTransport, orgId: string, workspaceId: string, row: DriverMessageRow, threadId: string, already: boolean, now: Date, withoutFiles: boolean): Promise<"waiting" | { files: number }> {
  const sentAt = new Date(row.created_at);
  if (already) return { files: 0 };
  const listed = (Array.isArray(row.attachments) ? row.attachments : []).filter((a) => typeof a?.path === "string").length;
  const got = withoutFiles ? { checked: [], notKept: listed > 0 ? { refused: listed } : {} } : await fetchFiles(transport, orgId, workspaceId, row);
  if (got === "unreachable") return "waiting";
  // Bytes first, then the rows; if the rows fail the bytes go again, so nothing is left that no message points at (as sendMessage does).
  const stored: Awaited<ReturnType<typeof storeFile>>[] = [];
  try {
    for (const f of got.checked) stored.push(await storeFile(workspaceId, f));
    let made: boolean;
    try {
      // One write for the message (with its files) and one for the thread's last time, together; a copy already there meets the unique (thread, clientId) below.
      await prisma.$transaction([
        prisma.message.create({
          data: {
            threadId,
            direction: "in",
            body: deskBodyOf(row, got.notKept),
            clientId: row.id,
            sentAt,
            deliveredAt: now,
            attachments: { create: stored.map((s) => ({ id: s.id, kind: s.kind, name: s.name, mime: s.mime, bytes: s.bytes, sha256: s.sha256, storageKey: s.storageKey })) }
          }
        }),
        // The thread only moves forward: a message the phone wrote earlier than the thread's last never moves it back.
        prisma.thread.updateMany({ where: { id: threadId, lastMessageAt: { lt: sentAt } }, data: { lastMessageAt: sentAt } })
      ]);
      made = true;
    } catch (e) {
      // The cron and an open Messages tab taking the same row at once: the other one kept it.
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
      made = false;
    }
    if (!made) {
      await removeFiles(stored.map((s) => s.storageKey));
      return { files: 0 };
    }
    return { files: stored.length };
  } catch (e) {
    await removeFiles(stored.map((s) => s.storageKey));
    throw e;
  }
}

/** The phone rows waiting for the desk, page by page past what is left behind (B1); stamps what was taken. Unmatched rows are counted and audited once (Q9). */
async function takeDriverMessages(transport: BridgeTransport, orgId: string, workspaceId: string, now: Date, pageSize: number, res: MessagePullResult): Promise<void> {
  const failures = await readState<Record<string, number>>(workspaceId, MESSAGE_STREAMS.failures, {});
  const before = await readState<{ unmatched?: string[] }>(workspaceId, MESSAGE_STREAMS.toDesk, {});
  const seenBefore = new Set(Array.isArray(before.unmatched) ? before.unmatched : []);
  const unmatched: DriverMessageRow[] = [];
  const taken = new Set<string>();
  /** Drivers whose words came in on this run, for the people who are told (Alerts review Phase 3). */
  const wrote = new Set<string>();
  let failuresChanged = false;
  let sawAll = false;
  try {
    let after: { createdAt: string; id: string } | undefined;
    for (let page = 0; page < PAGES; page += 1) {
      const got = await transport.driverMessagesToDesk(orgId, pageSize, after);
      const last = got[got.length - 1];
      if (last) after = { createdAt: last.created_at, id: last.id };
      const rows = got.filter((r) => isPullable(r, orgId));
      const match = await matchDrivers(transport, orgId, workspaceId, rows);
      const threadOf = await pageThreads(workspaceId, [...match.values()]);
      const ours = rows.filter((r) => match.has(r.id));
      const had =
        ours.length === 0
          ? new Set<string>()
          : new Set((await prisma.message.findMany({ where: { threadId: { in: [...new Set(threadOf.values())] }, clientId: { in: ours.map((r) => r.id) } }, select: { threadId: true, clientId: true } })).map((m) => `${m.threadId}|${m.clientId}`));
      const here: string[] = [];
      // Review m7: words with no file, new to the desk, are kept in one write for the page (and one thread move per driver), not one transaction each.
      // If that write fails, they go one by one below, so a bad row still never holds up the others (B1).
      const plain = ours.filter((r) => !had.has(`${threadOf.get(match.get(r.id)!)}|${r.id}`) && !(Array.isArray(r.attachments) && r.attachments.some((a) => typeof a?.path === "string")));
      const batched = new Set<string>();
      if (plain.length > 0) {
        const newest = new Map<string, Date>();
        for (const r of plain) {
          const t = threadOf.get(match.get(r.id)!)!;
          const at = new Date(r.created_at);
          if (!newest.has(t) || at > newest.get(t)!) newest.set(t, at);
        }
        try {
          await prisma.$transaction([
            prisma.message.createMany({
              data: plain.map((r) => ({ threadId: threadOf.get(match.get(r.id)!)!, direction: "in", body: deskBodyOf(r, {}), clientId: r.id, sentAt: new Date(r.created_at), deliveredAt: now })),
              skipDuplicates: true
            }),
            ...[...newest].map(([id, at]) => prisma.thread.updateMany({ where: { id, lastMessageAt: { lt: at } }, data: { lastMessageAt: at } }))
          ]);
          for (const r of plain) {
            batched.add(r.id);
            wrote.add(match.get(r.id)!);
          }
          here.push(...batched);
        } catch {
          // Left to the row-by-row path.
        }
      }
      for (const row of rows) {
        const driverId = match.get(row.id);
        if (!driverId) {
          res.ignored += 1;
          unmatched.push(row);
          continue;
        }
        if (batched.has(row.id)) continue;
        // One row failing never stops the rows behind it, nor the read marks (B1).
        try {
          const threadId = threadOf.get(driverId);
          if (!threadId) throw new Error("no thread");
          const out = await takeRow(transport, orgId, workspaceId, row, threadId, had.has(`${threadId}|${row.id}`), now, (failures[row.id] ?? 0) >= GIVE_UP_RUNS);
          if (out === "waiting") {
            res.waiting += 1;
            continue;
          }
          res.files += out.files;
          here.push(row.id);
          if (!had.has(`${threadId}|${row.id}`)) wrote.add(driverId);
        } catch {
          res.failed += 1;
          failures[row.id] = (failures[row.id] ?? 0) + 1;
          failuresChanged = true;
        }
      }
      for (const batch of chunks(here, STAMP_BATCH)) {
        await transport.stampDriverMessages(orgId, batch, "delivered_at", now);
        for (const id of batch) {
          taken.add(id);
          res.taken += 1;
          if (id in failures) {
            delete failures[id];
            failuresChanged = true;
          }
        }
      }
      if (got.length < pageSize) {
        sawAll = true;
        break;
      }
    }
  } finally {
    // The messages are kept either way: failing to say so never fails the pull.
    if (wrote.size > 0) await noticesForMessages(workspaceId, [...wrote], now).catch(() => undefined);
    // Kept even when the run stops part way, so a failing row's count is never lost. The newest entries stay when there are too many.
    if (failuresChanged) {
      const kept = Object.entries(failures).slice(-KEPT_ENTRIES);
      await writeStream(workspaceId, MESSAGE_STREAMS.failures, JSON.stringify(Object.fromEntries(kept)), now);
    }
  }
  // Q9 (Chris 2026-12-09): a row no desk driver matches stays on the bridge; it is counted here for Data health, and written in the audit trail the first time it is seen.
  const fresh = unmatched.filter((r) => !seenBefore.has(r.id));
  if (fresh.length > 0) {
    await recordAudits(
      fresh.map((r) => ({
        entity: "fleet" as const,
        action: "driver_link_flag" as const,
        summary: "A message from a driver's phone matches no driver on this desk, so it stays on the phone link",
        after: { "Phone row": r.id, Written: r.created_at },
        at: now,
        workspaceId,
        actor: "Driver's phone"
      }))
    );
  }
  // A run that saw every waiting row knows the whole list; one that stopped part way adds to what was known.
  const ids = sawAll ? unmatched.map((r) => r.id) : [...new Set([...seenBefore, ...unmatched.map((r) => r.id)])].filter((id) => !taken.has(id));
  await writeStream(workspaceId, MESSAGE_STREAMS.toDesk, JSON.stringify({ unmatched: ids.slice(-KEPT_ENTRIES) }), now);
}

/** Message review M1: the dispatcher's reads go to the bridge by cursor, 100 ids a PATCH, so a burst of reads past any size reaches the phones. */
async function carryDeskReads(transport: BridgeTransport, orgId: string, workspaceId: string, now: Date, res: MessagePullResult): Promise<void> {
  const c = await readCursor(BRIDGE_PROVIDER, MESSAGE_STREAMS.deskReads, workspaceId);
  const start = keyOf(c.cursor) ?? { at: new Date(now.getTime() - READ_WINDOW_DAYS * 86_400_000).toISOString(), id: "" };
  const mine = { direction: "in", clientId: { not: null }, thread: { workspaceId } } as const;
  let key = start;
  let caughtUp = false;
  for (let b = 0; b < READ_BATCHES; b += 1) {
    const at = new Date(key.at);
    const rows = await prisma.message.findMany({
      where: { ...mine, ...(key.id === "" ? { readAt: { gte: at } } : { OR: [{ readAt: { gt: at } }, { readAt: at, id: { gt: key.id } }] }) },
      orderBy: [{ readAt: "asc" }, { id: "asc" }],
      take: STAMP_BATCH,
      select: { id: true, clientId: true, readAt: true }
    });
    const last = rows[rows.length - 1];
    if (last) {
      await transport.stampDriverMessages(orgId, rows.map((r) => r.clientId!), "read_at", now);
      res.readOnDesk += rows.length;
      key = { at: last.readAt!.toISOString(), id: last.id };
    }
    if (rows.length < STAMP_BATCH) {
      caughtUp = true;
      break;
    }
  }
  // Marks that committed after an earlier run passed their time (a no-op for ones already on the bridge).
  if (c.cursor) {
    const top = new Date(start.at);
    const late = await prisma.message.findMany({ where: { ...mine, readAt: { gte: new Date(top.getTime() - READ_LOOKBACK_MS), lte: top } }, select: { clientId: true }, take: READ_BATCHES * STAMP_BATCH });
    for (const batch of chunks(late.map((m) => m.clientId!), STAMP_BATCH)) await transport.stampDriverMessages(orgId, batch, "read_at", now);
  }
  const floor = now.getTime() - READ_LOOKBACK_MS;
  const to = caughtUp && Date.parse(key.at) < floor ? { at: new Date(floor).toISOString(), id: "" } : key;
  await advanceCursor(BRIDGE_PROVIDER, MESSAGE_STREAMS.deskReads, c.cursor, keyText(to), now, workspaceId);
}

/** Message review M2: the driver's reads of desk messages, walked on the bridge by cursor (oldest first), never an unordered 100. */
async function carryDriverReads(transport: BridgeTransport, orgId: string, workspaceId: string, now: Date, res: MessagePullResult): Promise<void> {
  const c = await readCursor(BRIDGE_PROVIDER, MESSAGE_STREAMS.driverReads, workspaceId);
  const start = keyOf(c.cursor) ?? { at: new Date(now.getTime() - READ_WINDOW_DAYS * 86_400_000).toISOString(), id: "" };
  const apply = async (rows: { client_id: string; read_at: string }[]) => {
    if (rows.length === 0) return;
    const open = await prisma.message.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.client_id))] }, direction: "out", readAt: null, thread: { workspaceId } }, select: { id: true } });
    const want = new Set(open.map((m) => m.id));
    for (const r of rows) {
      if (!want.has(r.client_id)) continue;
      want.delete(r.client_id);
      const w = await prisma.message.updateMany({ where: { id: r.client_id, direction: "out", readAt: null }, data: { readAt: new Date(r.read_at) } });
      res.readByDriver += w.count;
    }
  };
  let key = start;
  let caughtUp = false;
  for (let p = 0; p < PAGES; p += 1) {
    const rows = await transport.driverReadsSince(orgId, { readAt: key.at, id: key.id }, PAGE);
    await apply(rows);
    const last = rows[rows.length - 1];
    if (last) key = { at: last.read_at, id: last.id };
    if (rows.length < PAGE) {
      caughtUp = true;
      break;
    }
  }
  if (c.cursor) await apply(await transport.driverReadsSince(orgId, { readAt: new Date(Date.parse(start.at) - READ_LOOKBACK_MS).toISOString(), id: "" }, 500, start.at));
  const floor = now.getTime() - READ_LOOKBACK_MS;
  const to = caughtUp && Date.parse(key.at) < floor ? { at: new Date(floor).toISOString(), id: "" } : key;
  await advanceCursor(BRIDGE_PROVIDER, MESSAGE_STREAMS.driverReads, c.cursor, keyText(to), now, workspaceId);
}

/**
 * Take the phone's messages into the desk, at least once and idempotent (Messages review Phase 1): every waiting row is looked at, page by page, so a row left on the bridge never holds
 * up the ones behind it; each row stands alone; a row no desk driver matches is left on the bridge and counted. Then the read marks, each walked by its own cursor: the driver's reads
 * of desk messages land on the desk's out messages (`readAt`), and the dispatcher's reads of the driver's messages go to the bridge (`read_at`). Every part runs even when an earlier
 * one failed; the first failure is thrown at the end, so the cron counts the run as a retry.
 */
export async function pullDriverMessages(transport: BridgeTransport, opts: { workspaceId?: string; now?: Date; limit?: number } = {}): Promise<MessagePullResult> {
  const workspaceId = opts.workspaceId ?? currentWorkspaceId();
  const now = opts.now ?? new Date();
  const res: MessagePullResult = { taken: 0, ignored: 0, failed: 0, readByDriver: 0, readOnDesk: 0, files: 0, waiting: 0 };
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { bridgeOrgId: true } });
  if (!ws?.bridgeOrgId) return res;
  const orgId = ws.bridgeOrgId;
  const errors: unknown[] = [];
  const part = async (stream: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      errors.push(e);
      await cursorFailed(BRIDGE_PROVIDER, stream, errorText(e), now, workspaceId).catch(() => undefined);
    }
  };
  await part(MESSAGE_STREAMS.toDesk, () => takeDriverMessages(transport, orgId, workspaceId, now, Math.min(Math.max(opts.limit ?? PAGE, 1), 500), res));
  await part(MESSAGE_STREAMS.driverReads, () => carryDriverReads(transport, orgId, workspaceId, now, res));
  await part(MESSAGE_STREAMS.deskReads, () => carryDeskReads(transport, orgId, workspaceId, now, res));
  if (errors.length > 0) throw errors[0];
  return res;
}

/**
 * Retention (Chris, 2026-11-21): take this fleet's rows off the bridge one day after they were read (and never past what the driver-reads cursor has carried), files first, then the rows (a row whose files could not be removed stays and
 * is tried again on the next run, so no file is left that no row names). Only delivered and read rows are ever taken: a message nobody has read, or that the desk has not taken,
 * stays. The desk's own copy is the record and is never touched here. Runs from the bridge cron right after the pull, so the last read marks are already on the desk.
 */
export async function purgeDriverMessages(transport: BridgeTransport, opts: { workspaceId?: string; now?: Date; limit?: number } = {}): Promise<{ removed: number; files: number }> {
  const workspaceId = opts.workspaceId ?? currentWorkspaceId();
  const now = opts.now ?? new Date();
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { bridgeOrgId: true } });
  if (!ws?.bridgeOrgId) return { removed: 0, files: 0 };
  const orgId = ws.bridgeOrgId;
  // Never ahead of the driver-reads cursor (review G4): a read the desk has not carried yet stays on the bridge, however old. With no cursor yet, nothing goes.
  const carried = keyOf((await readCursor(BRIDGE_PROVIDER, MESSAGE_STREAMS.driverReads, workspaceId)).cursor);
  if (!carried) return { removed: 0, files: 0 };
  const readBefore = new Date(Math.min(now.getTime() - BRIDGE_KEEP_MS, Date.parse(carried.at) - READ_LOOKBACK_MS));
  const due = await transport.driverMessagesReadBefore(orgId, readBefore, opts.limit ?? 200);
  if (due.length === 0) return { removed: 0, files: 0 };
  const paths = due.flatMap((r) => (Array.isArray(r.attachments) ? r.attachments : []).map((a) => a?.path).filter((p): p is string => typeof p === "string"));
  if (paths.length > 0) await transport.removeDriverFiles(paths);
  await transport.deleteDriverMessages(orgId, due.map((r) => r.id), readBefore);
  return { removed: due.length, files: paths.length };
}
