import { ageWords } from "./telematics";

/**
 * Driver messages over the bridge (Wallet + Bridge plan, Phase 2 step 3). Pure: the shape of a `bridge.driver_messages` row, the rules both sides keep, and the desk's reading of a row.
 * The SQL that owns the table is the phone project's `supabase/migrations/20261121000300_bridge_driver_messages.sql`; tests read it to keep the two in step.
 *
 * A thread is one carrier (org_id) with one phone account (driver_sub). The carrier owns the record (D4). Direction is `to_driver` (the desk wrote it) or `to_desk` (the phone wrote it).
 * `client_id` is unique per sender: the desk sends its own Message.id, so a re-delivery of the same desk message is the same row.
 */
export const DRIVER_MESSAGE_BODY_MAX = 2000;
export const DRIVER_MESSAGE_FILES_MAX = 5;

export type DriverMessageRow = {
  id: string;
  org_id: string;
  driver_sub: string;
  desk_driver_id: string | null;
  direction: "to_driver" | "to_desk";
  sender_id: string;
  client_id: string;
  body: string;
  attachments: { path: string; name?: string | null; mime?: string | null; bytes?: number | null }[];
  desk_file_count: number;
  load_ref: string | null;
  created_at: string;
  delivered_at: string | null;
  read_at: string | null;
  /** To the driver: the dispatcher who wrote it (their name on the desk), or null. Phone project migration 20261122000300. */
  sender_name?: string | null;
};

/** The sender id the desk writes under: one per fleet, never a person's id. Who on the desk wrote it travels as a name only (`sender_name`, shown beside the company). */
export const deskSenderId = (orgId: string): string => `desk:${orgId}`;

/** Where a driver's files for this carrier live in the phone project's storage. The SQL refuses any other path. */
export const driverFileFolder = (orgId: string, driverSub: string): string => `org/${orgId}/driver/${driverSub}/`;

export const attachmentPathAllowed = (orgId: string, driverSub: string, path: string): boolean =>
  path.startsWith(driverFileFolder(orgId, driverSub)) && !path.includes("..") && path.length <= 400;

/**
 * The name the driver sees for who on the desk sent something (Chris 2026-11-22: a company with several dispatchers is one connection; the driver still sees who wrote or sent
 * what). The desk's own fallback name ("Dispatcher", a script or a desk with sign-in off and no demo person) is no one, so it is null. A name that is
 * really a contact (an email or a phone number typed as the name) is not sent either. Trimmed, at most 60 characters.
 */
export const SENDER_NAME_MAX = 60;
export function senderNameOf(actor: string | null | undefined, deskFallback = "Dispatcher"): string | null {
  const name = (actor ?? "").replace(/\s+/g, " ").trim();
  if (!name || name === deskFallback) return null;
  if (name.includes("@") || name.replace(/\D/g, "").length >= 7) return null;
  return name.slice(0, SENDER_NAME_MAX);
}

/** A file on a desk message that was put where the driver's phone can open it (src/lib/load-documents.ts deskFilePath). */
export type SentFile = { path: string; name: string; mime: string; bytes: number };

/** The row the desk writes for a message it sends; the desk's Message.id is the client id. `fileCount` is every file on the message; the ones the phone can open are `files`. */
export function toDriverRow(i: { orgId: string; phoneUserId: string; deskDriverId: string; messageId: string; body: string; fileCount: number; loadNumber: string | null; senderName?: string | null; files?: readonly SentFile[] }) {
  return {
    org_id: i.orgId,
    driver_sub: i.phoneUserId,
    desk_driver_id: i.deskDriverId,
    direction: "to_driver" as const,
    sender_id: deskSenderId(i.orgId),
    client_id: i.messageId,
    body: i.body.slice(0, DRIVER_MESSAGE_BODY_MAX),
    attachments: (i.files ?? []).map((f) => ({ path: f.path, name: f.name, mime: f.mime, bytes: f.bytes })),
    desk_file_count: Math.max(0, Math.min(i.fileCount, 99)),
    load_ref: i.loadNumber,
    sender_name: senderNameOf(i.senderName)
  };
}

/**
 * Why a file the driver sent is not on the desk message (the desk fetches the phone's photos into its own storage when it takes the message):
 * `full`: this desk's plan has no room; `refused`: the desk's own file checks said no (type, size, unsafe); `gone`: the bridge no longer had it.
 */
export type NotKept = "full" | "refused" | "gone";

const NOT_KEPT_WHY: Record<NotKept, string> = {
  full: "this desk's storage is full",
  refused: "the desk's file checks refused it",
  gone: "it was no longer on the phone link"
};

/** What the desk keeps from a driver's row: the text, and a plain line for each reason a file could not be kept. Never a storage path in the text. */
export function deskBodyOf(row: Pick<DriverMessageRow, "body">, notKept: Partial<Record<NotKept, number>> = {}): string {
  const lines = (Object.keys(NOT_KEPT_WHY) as NotKept[])
    .filter((k) => (notKept[k] ?? 0) > 0)
    .map((k) => {
      const n = notKept[k]!;
      return `(${n} ${n === 1 ? "file" : "files"} from the phone not kept: ${NOT_KEPT_WHY[k]})`;
    });
  return [row.body ?? "", ...lines].filter(Boolean).join("\n");
}

/** A file's name on the desk: the last part of its bridge path (the phone writes `<client id>-<n>.jpg`). */
export const fileNameOf = (path: string): string => path.split("/").pop() || "photo.jpg";

/**
 * How long a message stays on the bridge once both sides are done with it (Chris, 2026-11-21): one day after it was read. The bridge carries messages; the desk keeps the
 * record. A row nobody has read, or that the desk has not taken, stays until it is.
 */
export const BRIDGE_KEEP_MS = 24 * 60 * 60 * 1000;

/** A row the desk may take off the bridge now: delivered, read, and read more than BRIDGE_KEEP_MS ago. */
export function purgeDue(row: Pick<DriverMessageRow, "delivered_at" | "read_at">, now: Date): boolean {
  if (!row.delivered_at || !row.read_at) return false;
  return Date.parse(row.read_at) <= now.getTime() - BRIDGE_KEEP_MS;
}

/**
 * Where a message the dispatcher sent stands, in words: read on the phone, delivered to it, on its way, not delivered, or kept on the desk only. `link` is the state of its newest
 * bridge item: none (it was written before the driver connected, so it stays "Saved on the desk", not "Sending" forever), waiting (`pending`), given up (`failed`), or closed without
 * reaching the phone (`done`: the driver unlinked or moved to another phone first). Messages review M3: only a waiting item on a live link is "Sending"; anything else that went to the
 * link and did not arrive is "Not delivered", with a Retry.
 */
export type DeskDelivery = "read" | "delivered" | "sending" | "failed" | "saved";
export type LinkItem = "pending" | "failed" | "done" | null;
export function deskDelivery(m: { deliveredAt: Date | null; readAt: Date | null; link: LinkItem }, bridged: boolean): DeskDelivery {
  if (m.readAt) return "read";
  if (m.deliveredAt) return "delivered";
  if (m.link === null) return "saved";
  return m.link === "pending" && bridged ? "sending" : "failed";
}
export const DESK_DELIVERY_LABEL: Record<DeskDelivery, string> = { read: "Read", delivered: "Delivered", sending: "Sending", failed: "Not delivered", saved: "Saved on the desk" };

/** What the dispatcher's Retry on a sent message came to (server/bridge/retry.ts retryMessageDelivery), and the words for it. */
export type MessageRetry = "delivered" | "sending" | "failed" | "not_linked" | "nothing";
export const MESSAGE_RETRY_WORDS: Record<MessageRetry, string> = {
  delivered: "Delivered.",
  sending: "Queued again; it goes with the link's next run.",
  failed: "The phone link could not be reached. It keeps trying.",
  not_linked: "This driver has no phone link now. Call them.",
  nothing: "There is nothing to send again."
};

/** A message still "Sending" this long after it was written means the link has not run for it (Chris 2026-12-09: 15 minutes); its words then carry its age. */
export const SENDING_AGE_MS = 15 * 60_000;

/** The words for a sent message's state: "Sending · 2h 05m" once it has waited past SENDING_AGE_MS, the plain label otherwise. */
export function deliveryWords(state: DeskDelivery, sentAt: Date, now: Date): string {
  const waited = now.getTime() - sentAt.getTime();
  if (state !== "sending" || waited < SENDING_AGE_MS) return DESK_DELIVERY_LABEL[state];
  return `Sending · ${ageWords(waited / 60_000)}`;
}

/** Rows the desk will take into one fleet: its own org, from a phone, and not yet taken. Anything else is left alone. */
export const isPullable = (row: Pick<DriverMessageRow, "org_id" | "direction" | "delivered_at">, orgId: string): boolean =>
  row.org_id === orgId && row.direction === "to_desk" && row.delivered_at == null;
