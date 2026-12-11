import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { inScope, terminalIs, type Terminals } from "@/lib/scope";
import { cleanBody, THREAD_WINDOW, THREAD_WINDOW_MAX, THREADS_PAGE, threadCursorOf, threadCursorText } from "@/lib/messages";
import { ATTACHMENTS_PER_MESSAGE, summaryOf, type Checked } from "@/lib/attachments";
import { removeFiles, storeFile } from "./message-files";
import { storageRefusal } from "./storage";
import { currentWorkspaceId } from "./workspace";
import { currentAllowed } from "./scope";
import { enqueueMessage } from "@/server/bridge/messages";
import { driverMode } from "@/server/bridge/outbox";
import { senderNameOf, type LinkItem } from "@/lib/driver-messages";
import { currentActor } from "./identity";
import { clearMessageNotices } from "./notice-write";

/**
 * The desk's messages: one thread per driver. Everything here is the desk's own record (the carrier owns it, D4). For a driver linked to the TrueLane phone app, a sent message is
 * queued for the bridge in the same transaction (server/bridge/messages.ts): `deliveredAt` is stamped when it is on the phone's table, `readAt` on an out message when the driver
 * opened it. A driver who is not linked gets nothing on a phone, and `deliveredAt` stays empty: nothing here pretends otherwise.
 */
export type ThreadSummary = {
  driverId: string;
  driverName: string;
  truck: string | null;
  lastBody: string;
  lastDirection: string;
  lastAt: Date;
  unread: number;
  /** When the oldest unread driver message in it reached the desk (review 2.2: waiting counts from arrival, not the phone's clock); null with nothing unread. */
  oldestUnreadAt: Date | null;
};
export type ThreadPage = { threads: ThreadSummary[]; /** The `after=` of the next page, or null on the last. */ next: string | null; /** Conversations with something unread, in what is shown (the Unread filter's count). */ unreadThreads: number };

/**
 * One page of conversations (Messages review 2.2, 2.4). Those with unread driver messages come first, oldest waiting first; then the rest, newest first. `show: "unread"` lists only the first
 * kind. `find` narrows by driver name on the server, so a driver on any page is found. `terminals` is the scope in view: only the conversations with drivers based there (a driver with no
 * terminal belongs to none). Null is every driver.
 */
export async function listThreadPage(workspaceId = currentWorkspaceId(), terminals: Terminals = null, opts: { show?: "all" | "unread"; find?: string; after?: string | null; take?: number } = {}): Promise<ThreadPage> {
  const take = Math.min(Math.max(opts.take ?? THREADS_PAGE, 1), 500);
  const text = (opts.find ?? "").trim().slice(0, 60);
  // Terminal names match whatever their case (review m1), the same rule as sending.
  const driver = { ...terminalIs(terminals), ...(text ? { name: { contains: text, mode: "insensitive" as const } } : {}) };
  const mine = { workspaceId, ...(Object.keys(driver).length > 0 ? { driver } : {}) };
  // Every conversation with something unread: bounded by the unread count, so one grouped read.
  const unreadGroups = await prisma.message.groupBy({ by: ["threadId"], where: { direction: "in", readAt: null, thread: mine }, _count: { _all: true }, _min: { deliveredAt: true, sentAt: true } });
  const waitingOf = (g: (typeof unreadGroups)[number]) => g._min.deliveredAt ?? g._min.sentAt ?? new Date(0);
  const unread = [...unreadGroups].sort((x, y) => waitingOf(x).getTime() - waitingOf(y).getTime() || (x.threadId < y.threadId ? -1 : 1));
  const cursor = threadCursorOf(opts.after);
  let ids: string[] = [];
  let next: string | null = null;
  if (cursor.kind === "unread") {
    ids = unread.slice(cursor.offset, cursor.offset + take).map((g) => g.threadId);
    const end = cursor.offset + ids.length;
    if (end < unread.length) next = threadCursorText({ kind: "unread", offset: end });
  }
  if (opts.show !== "unread" && next === null && ids.length < take) {
    const after = cursor.kind === "read" ? { OR: [{ lastMessageAt: { lt: cursor.at } }, { lastMessageAt: cursor.at, id: { lt: cursor.id } }] } : {};
    const room = take - ids.length;
    const rest = await prisma.thread.findMany({
      where: { ...mine, id: { notIn: unread.map((g) => g.threadId) }, ...after },
      orderBy: [{ lastMessageAt: "desc" }, { id: "desc" }],
      take: room + 1,
      select: { id: true, lastMessageAt: true }
    });
    const page = rest.slice(0, room);
    ids.push(...page.map((t) => t.id));
    const last = page[page.length - 1];
    if (rest.length > room && last) next = threadCursorText({ kind: "read", at: last.lastMessageAt, id: last.id });
  }
  const rows = ids.length
    ? await prisma.thread.findMany({
        where: { id: { in: ids } },
        include: { driver: { select: { name: true, assignedVehicle: { select: { name: true } } } }, messages: { orderBy: { sentAt: "desc" }, take: 1, include: { attachments: { select: { kind: true, name: true, mime: true } } } } }
      })
    : [];
  const byId = new Map(rows.map((t) => [t.id, t]));
  const unreadBy = new Map(unread.map((g) => [g.threadId, g]));
  const threads = ids.flatMap((id) => {
    const t = byId.get(id);
    if (!t) return [];
    const g = unreadBy.get(id);
    return [
      {
        driverId: t.driverId,
        driverName: t.driver.name,
        truck: t.driver.assignedVehicle?.name ?? null,
        lastBody: t.messages[0]?.body || (t.messages[0] ? summaryOf(t.messages[0].attachments) : ""),
        lastDirection: t.messages[0]?.direction ?? "out",
        lastAt: t.messages[0]?.sentAt ?? t.lastMessageAt,
        unread: g?._count._all ?? 0,
        oldestUnreadAt: g ? waitingOf(g) : null
      }
    ];
  });
  return { threads, next, unreadThreads: unread.length };
}

/** The first page of conversations, unread first (see listThreadPage). */
export async function listThreads(workspaceId = currentWorkspaceId(), terminals: Terminals = null): Promise<ThreadSummary[]> {
  return (await listThreadPage(workspaceId, terminals)).threads;
}

/** The number on the sidebar: messages from drivers the dispatcher has not opened. */
export async function unreadMessageCount(workspaceId = currentWorkspaceId(), terminals: Terminals = null): Promise<number> {
  return prisma.message.count({ where: { direction: "in", readAt: null, thread: { workspaceId, ...(terminals == null ? {} : { driver: terminalIs(terminals) }) } } });
}

export type AttachmentView = { id: string; kind: string; name: string | null; mime: string; bytes: number };
export type ConversationMessage = { id: string; direction: string; body: string; sentAt: Date; deliveredAt: Date | null; /** Out: when the driver read it on the phone. In: when the desk opened it. */ readAt: Date | null; /** Out: its newest bridge item's state (null: never queued, it was written while the driver had no phone link); lib/driver-messages deskDelivery. */ link: LinkItem; /** Out: the dispatcher who wrote it (a thread several dispatchers share says who said what). */ sentBy: string | null; load: { id: string; loadNumber: string | null } | null; attachments: AttachmentView[] };
export type Conversation = {
  /** `active` false: out of service (review Q4: still written to, with a note; taking a driver out of service ends their phone link, Drivers 1.2). */
  driver: { id: string; name: string; phone: string | null; terminal: string | null; truck: string | null; active: boolean };
  /** The newest `window` messages, and every unread driver message whatever its time (review 2.1), oldest first. */
  messages: ConversationMessage[];
  /** Messages older than what is shown ("Show earlier" grows the window). */
  earlier: number;
  /** The loads this driver has that are still open: what a message can be about. */
  loads: Array<{ id: string; loadNumber: string | null; customer: string | null }>;
  /** Messages reach this driver's phone (the fleet is on the bridge and the driver connected the app). */
  bridged: boolean;
};

/** A driver outside the terminals the person may see is "not found", whatever id the address carries (`allowed` is the person's limit; read from the request when left out). */
export async function getConversation(driverId: string, workspaceId = currentWorkspaceId(), allowed?: Terminals, opts: { window?: number } = {}): Promise<Conversation | null> {
  const limit = allowed !== undefined ? allowed : await currentAllowed(workspaceId);
  const driver = await prisma.driver.findFirst({
    where: { id: driverId, workspaceId, ...terminalIs(limit) },
    select: { id: true, name: true, phone: true, terminal: true, active: true, assignedVehicle: { select: { name: true } } }
  });
  if (!driver) return null;
  const size = Math.min(Math.max(opts.window ?? THREAD_WINDOW, 1), THREAD_WINDOW_MAX);
  const shape = { load: { select: { id: true, loadNumber: true } }, attachments: { orderBy: { createdAt: "asc" as const }, select: { id: true, kind: true, name: true, mime: true, bytes: true } } };
  const [thread, assignments, mode] = await Promise.all([
    // Review 2.1: a window of the newest, never the whole thread; and every unread driver message, so one that reached the desk late (an old phone time) is never off the page.
    prisma.thread.findUnique({ where: { driverId }, select: { id: true } }).then(async (t) => {
      if (!t) return null;
      const [newest, unread, total] = await Promise.all([
        prisma.message.findMany({ where: { threadId: t.id }, orderBy: [{ sentAt: "desc" }, { id: "desc" }], take: size, include: shape }),
        prisma.message.findMany({ where: { threadId: t.id, direction: "in", readAt: null }, orderBy: [{ sentAt: "asc" }, { id: "asc" }], take: THREAD_WINDOW_MAX, include: shape }),
        prisma.message.count({ where: { threadId: t.id } })
      ]);
      const seen = new Set(newest.map((m) => m.id));
      const messages = [...newest, ...unread.filter((m) => !seen.has(m.id))].sort((x, y) => x.sentAt.getTime() - y.sentAt.getTime() || (x.id < y.id ? -1 : 1));
      return { messages, earlier: Math.max(0, total - messages.length) };
    }),
    prisma.assignment.findMany({
      where: { driverId, load: { workspaceId, deletedAt: null, status: { in: ["draft", "accepted", "in_progress"] } } },
      select: { load: { select: { id: true, loadNumber: true, brokerName: true } } }
    }),
    driverMode(driverId, workspaceId)
  ]);
  // Where each undelivered sent message's newest bridge item stands: only a waiting one can be "Sending"; a given-up or closed one is "Not delivered" (review M3). One written before
  // the driver connected has no item and stays "Saved on the desk".
  const pending = (thread?.messages ?? []).filter((m) => m.direction === "out" && !m.deliveredAt).map((m) => m.id);
  const link = new Map<string, LinkItem>();
  if (pending.length > 0) {
    const items = await prisma.bridgeOutbox.findMany({ where: { workspaceId, kind: "message", messageId: { in: pending } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { messageId: true, status: true } });
    for (const o of items) if (o.messageId) link.set(o.messageId, o.status === "pending" || o.status === "failed" ? o.status : "done");
  }
  return {
    driver: { id: driver.id, name: driver.name, phone: driver.phone, terminal: driver.terminal, truck: driver.assignedVehicle?.name ?? null, active: driver.active },
    earlier: thread?.earlier ?? 0,
    messages: (thread?.messages ?? []).map((m) => ({ id: m.id, direction: m.direction, body: m.body, sentAt: m.sentAt, deliveredAt: m.deliveredAt, readAt: m.readAt, link: link.get(m.id) ?? null, load: m.load, attachments: m.attachments, sentBy: m.sentBy })),
    loads: assignments.map((a) => ({ id: a.load.id, loadNumber: a.load.loadNumber, customer: a.load.brokerName })),
    bridged: mode.mode === "bridged"
  };
}

/** Active drivers who have no thread yet: who a conversation can be started with. */
/** Only the drivers in the scope in view (and inside the person's limit), by name; `q` narrows by name or code. A few at a time: a fleet has thousands. */
export async function startableDrivers(workspaceId = currentWorkspaceId(), terminals: Terminals = null, q = "") {
  const text = q.trim().slice(0, 60);
  return prisma.driver.findMany({
    where: { workspaceId, active: true, thread: null, AND: [terminalIs(terminals)], ...(text ? { OR: [{ name: { contains: text, mode: "insensitive" as const } }, { code: { contains: text, mode: "insensitive" as const } }] } : {}) },
    orderBy: { name: "asc" },
    select: { id: true, name: true },
    take: 50
  });
}

/** A file that has already passed `checkAttachment` (its bytes are the cleaned ones). */
export type CheckedFile = Extract<Checked, { ok: true }>;
export type SendInput = {
  driverId: string;
  body: string;
  loadId?: string | null;
  clientId?: string | null;
  files?: CheckedFile[];
  /** The person's limit (null: not limited); read from the request when left out. */
  allowed?: Terminals;
  /** Who wrote it; the signed-in dispatcher when left out (senderNameOf: the desk's fallback name is no one). */
  sentBy?: string | null;
};
export type SendResult = { ok: true; id: string; repeat: boolean } | { ok: false; error: string };

/**
 * Save a message the dispatcher wrote. A repeat of the same `clientId` (a double click, a retry) is answered with the message already saved, not a second one.
 * The driver must belong to this workspace; a load, if named, must too.
 */
export async function sendMessage(input: SendInput, workspaceId = currentWorkspaceId()): Promise<SendResult> {
  const files = input.files ?? [];
  if (files.length > ATTACHMENTS_PER_MESSAGE) return { ok: false, error: `A message can carry up to ${ATTACHMENTS_PER_MESSAGE} files.` };
  const clean = cleanBody(input.body, { allowEmpty: files.length > 0 });
  if (!clean.ok) return clean;
  const limit = input.allowed !== undefined ? input.allowed : await currentAllowed(workspaceId);
  const driver = await prisma.driver.findFirst({ where: { id: input.driverId, workspaceId }, select: { id: true, terminal: true } });
  // A driver outside the terminals the person may see is the same answer as one that is not on the desk: nothing says they exist.
  if (!driver || !inScope(limit, driver.terminal)) return { ok: false, error: "That driver is not on this desk." };
  let loadId: string | null = null;
  if (input.loadId) {
    const load = await prisma.load.findFirst({ where: { id: input.loadId, workspaceId, deletedAt: null }, select: { id: true } });
    if (!load) return { ok: false, error: "That load is not on this desk." };
    loadId = load.id;
  }
  const clientId = input.clientId && input.clientId.length <= 64 ? input.clientId : null;

  // A plan holds only so much in pictures and files; a message that would take the desk past it is refused before anything is kept.
  const refused = await storageRefusal(files.reduce((s, f) => s + f.data.length, 0), workspaceId);
  if (refused) return { ok: false, error: refused };

  // Two first messages to a driver at once both try to make the thread; the one that loses reads the one that won.
  const thread = await prisma.thread.upsert({ where: { driverId: driver.id }, update: {}, create: { workspaceId, driverId: driver.id } }).catch(async (e: unknown) => {
    if (!isUniqueClash(e)) throw e;
    return prisma.thread.findUniqueOrThrow({ where: { driverId: driver.id } });
  });
  if (clientId) {
    const again = await prisma.message.findUnique({ where: { threadId_clientId: { threadId: thread.id, clientId } }, select: { id: true } });
    if (again) return { ok: true, id: again.id, repeat: true };
  }
  const now = new Date();
  // Keep the bytes first, then the rows; if the rows fail the bytes are removed again, so nothing is left that no message points at.
  const stored: Awaited<ReturnType<typeof storeFile>>[] = [];
  try {
    for (const f of files) stored.push(await storeFile(workspaceId, f));
    const message = await prisma.$transaction(async (tx) => {
      const made = await tx.message.create({
        data: {
          threadId: thread.id,
          direction: "out",
          body: clean.body,
          loadId,
          clientId,
          sentAt: now,
          sentBy: input.sentBy !== undefined ? senderNameOf(input.sentBy) : senderNameOf(currentActor()),
          attachments: { create: stored.map((s) => ({ id: s.id, kind: s.kind, name: s.name, mime: s.mime, bytes: s.bytes, sha256: s.sha256, storageKey: s.storageKey })) }
        }
      });
      await tx.thread.update({ where: { id: thread.id }, data: { lastMessageAt: now } });
      // A linked driver gets it on the phone (Phase 2 step 3): queued with the message, so both are kept or neither is.
      await enqueueMessage(tx, { workspaceId, driverId: driver.id, messageId: made.id, now });
      return made;
    });
    return { ok: true, id: message.id, repeat: false };
  } catch (e) {
    await removeFiles(stored.map((s) => s.storageKey));
    // Review m6: a double press whose two sends both got past the check above meet at the unique (thread, clientId); the second is the same message, not an error.
    if (clientId && isUniqueClash(e)) {
      const again = await prisma.message.findUnique({ where: { threadId_clientId: { threadId: thread.id, clientId } }, select: { id: true } });
      if (again) return { ok: true, id: again.id, repeat: true };
    }
    throw e;
  }
}

const isUniqueClash = (e: unknown): boolean => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

/**
 * The dispatcher read the conversation. With `ids` (review 2.3, how the page calls it): only those driver messages, the ones that were on the screen while someone was at the desk, so one that
 * arrived after the page drew stays unread. Left out (scripts, tests): everything the driver wrote in it.
 */
export async function markThreadRead(driverId: string, workspaceId = currentWorkspaceId(), allowed?: Terminals, ids?: string[]): Promise<number> {
  if (ids && ids.length === 0) return 0;
  const limit = allowed !== undefined ? allowed : await currentAllowed(workspaceId);
  const only = ids ? { id: { in: ids.slice(0, THREAD_WINDOW_MAX) } } : {};
  const res = await prisma.message.updateMany({ where: { ...only, direction: "in", readAt: null, thread: { driverId, workspaceId, ...(limit == null ? {} : { driver: terminalIs(limit) }) } }, data: { readAt: new Date() } });
  // Read to the end: the news that they wrote is dealt with, for everyone.
  if (res.count > 0 && (await prisma.message.count({ where: { direction: "in", readAt: null, thread: { driverId, workspaceId } } })) === 0) await clearMessageNotices(workspaceId, driverId);
  return res.count;
}
