import type { AlertCode, AlertLevel } from "./alerts";
import type { AuditAction, AuditSnapshot } from "./audit-diff";
import { ROLES, can, cleanGrants, type Capability, type Role } from "./roles";

/**
 * Everything the desk can tell a person about (Alerts review Phase 3): one list, read by the Notifications settings, by what writes a notice, and by what decides who sees it.
 *
 * An entry says who may hear it (`needs`, asked every time one is shown), which roles are offered it and how loud it starts for each (`levels`; a role left out is never offered it), and what
 * makes one: an alert rule (ALERT_NOTICES), something a person or a driver's phone did (NOTICE_FOR_ACTION), or the code that saw it happen. The words never carry money or a customer's name:
 * they are what a computer pop-up, an email or a text will show. Pure.
 */
export const NOTIFY_LEVELS = ["off", "list", "popup", "urgent"] as const;
export type NotifyLevel = (typeof NOTIFY_LEVELS)[number];
export const isNotifyLevel = (v: unknown): v is NotifyLevel => typeof v === "string" && (NOTIFY_LEVELS as readonly string[]).includes(v);
export const NOTIFY_LEVEL_LABEL: Record<NotifyLevel, string> = { off: "Off", list: "List", popup: "Pop-up", urgent: "Urgent" };
export const NOTIFY_LEVEL_NOTE: Record<NotifyLevel, string> = {
  off: "you are not told",
  list: "waits in the bell",
  popup: "also shows on screen for a few seconds",
  urgent: "stays on screen until you open it or say you have it"
};
const RANK: Record<NotifyLevel, number> = { off: 0, list: 1, popup: 2, urgent: 3 };
/** The louder of two levels. */
export const louder = (a: NotifyLevel, b: NotifyLevel): NotifyLevel => (RANK[a] >= RANK[b] ? a : b);

export const NOTIFY_GROUPS = [
  { key: "cover", label: "Loads to cover" },
  { key: "road", label: "On the road" },
  { key: "messages", label: "Messages" },
  { key: "fleet", label: "Drivers and trailers" },
  { key: "money", label: "Money" },
  { key: "company", label: "Company" }
] as const;
export type NotifyGroup = (typeof NOTIFY_GROUPS)[number]["key"];

export type NotifyItem = {
  key: string;
  group: NotifyGroup;
  /** What happened, as the settings list says it, and the head of a line standing for several. */
  label: string;
  needs: Capability;
  levels: Partial<Record<Role, NotifyLevel>>;
  /** Only the people who run TrueLane (src/server/tl/access.ts isPlatformAdmin). */
  platform?: true;
  /** Where a line standing for several goes. */
  listHref: string;
  /** Who may say "I'm on it" (Alerts review Phase 4): anyone with one of these. Left out, the people who run loads. */
  act?: readonly Capability[];
  /** Starts required for every role it starts on for, until an admin says otherwise (Q6, Chris 2026-12-10). */
  required?: true;
};

type Start = NotifyLevel | null;
/** Levels in one order: dispatcher, driver manager, billing, admin, viewer. Null is never offered to that role. */
const L = (dispatcher: Start, driver_manager: Start, accounting: Start, admin: Start, viewer: Start): Partial<Record<Role, NotifyLevel>> =>
  Object.fromEntries(Object.entries({ dispatcher, driver_manager, accounting, admin, viewer }).filter(([, v]) => v != null)) as Partial<Record<Role, NotifyLevel>>;

/** In the order the settings list shows them. The starting levels are Chris's (2026-12-10, Q5). */
export const NOTIFY_ITEMS = [
  { key: "pickup_no_driver", group: "cover", label: "Pickup is close and nobody is sent", needs: "read", levels: L("urgent", "list", "off", "popup", "off"), listHref: "/alerts?code=PICKUP_NO_DRIVER" },
  { key: "no_answer_close", group: "cover", label: "Sent, no answer, and the pickup is close", needs: "read", levels: L("urgent", "list", "off", "list", "off"), listHref: "/alerts?code=SENT_NO_ANSWER" },
  { key: "no_answer", group: "cover", label: "Sent, and no answer yet", needs: "read", levels: L("popup", "list", "off", "list", "off"), listHref: "/alerts?code=SENT_NO_ANSWER" },
  { key: "driver_no", group: "cover", label: "A driver said no, or took back a yes", needs: "read", levels: L("urgent", "popup", "off", "list", "off"), listHref: "/loads" },
  { key: "driver_yes", group: "cover", label: "A driver said yes", needs: "read", levels: L("popup", "off", "off", "off", "off"), listHref: "/loads" },
  { key: "booked_no_driver", group: "cover", label: "A load was booked with no driver", needs: "read", levels: L("popup", "off", "off", "list", "off"), listHref: "/loads" },
  { key: "double_booked", group: "cover", label: "A driver or truck is booked twice", needs: "read", levels: L("urgent", "popup", "off", "list", "off"), listHref: "/alerts?level=block" },
  { key: "load_off", group: "cover", label: "A load was cancelled, or a truck ordered and not used", needs: "read", levels: L("popup", "list", "popup", "popup", "list"), listHref: "/loads" },
  { key: "times_changed", group: "cover", label: "A pickup or delivery time changed", needs: "read", levels: L("popup", "off", "off", "off", "list"), listHref: "/loads" },
  { key: "pulled_off", group: "cover", label: "A teammate moved a load off a driver", needs: "read", levels: L("popup", "list", "off", "off", "off"), listHref: "/loads" },
  { key: "below_cost", group: "cover", label: "A load pays below cost", needs: "figures", levels: L("list", null, "off", "popup", null), listHref: "/alerts?code=BELOW_COST_UNASSIGNED" },
  { key: "load_incomplete", group: "cover", label: "No truck, or a reference number is missing", needs: "read", levels: L("list", "off", "off", "off", "off"), listHref: "/alerts" },

  { key: "late", group: "road", label: "Late to pickup or delivery", needs: "read", levels: L("urgent", "list", "off", "popup", "list"), listHref: "/alerts?level=warn" },
  { key: "at_dock", group: "road", label: "At the dock past free time", needs: "read", levels: L("popup", "off", "list", "off", null), listHref: "/alerts?code=AT_DOCK" },
  { key: "phone_disagrees", group: "road", label: "A driver's phone and the desk disagree", needs: "read", levels: L("urgent", "list", "off", "list", "off"), listHref: "/alerts?code=DRIVER_LINK_FLAG" },
  { key: "handoff", group: "road", label: "Waiting at a handoff, or something wrong at one", needs: "read", levels: L("urgent", "list", "off", "popup", "off"), listHref: "/alerts" },
  { key: "picked_up", group: "road", label: "A load was picked up", needs: "read", levels: L("list", "off", "off", "off", "list"), listHref: "/loads" },
  { key: "delivered", group: "road", label: "A load was delivered", needs: "read", levels: L("list", "off", "popup", "off", "list"), listHref: "/loads" },
  { key: "hos_low", group: "road", label: "A driver is nearly out of drive hours", needs: "read", levels: L("popup", "popup", "off", "off", "off"), listHref: "/alerts?code=HOS_LOW", act: ["dispatch", "roster"] },
  { key: "quiet", group: "road", label: "Nothing heard from a load on the road in 4 hours", needs: "read", levels: L("off", "off", "off", "off", "off"), listHref: "/alerts?code=NOTHING_HEARD" },

  { key: "driver_wrote", group: "messages", label: "A driver wrote", needs: "message", levels: L("popup", "popup", "list", "list", null), listHref: "/messages?show=unread", act: ["message"] },
  { key: "driver_waiting", group: "messages", label: "A driver has waited 30 minutes for an answer", needs: "message", levels: L("urgent", "popup", "off", "list", null), listHref: "/messages?show=unread", act: ["message"] },
  { key: "link_down", group: "messages", label: "Messages are not reaching the drivers' phones", needs: "read", levels: L("popup", "list", "off", "urgent", "off"), listHref: "/messages", act: ["message"] },

  { key: "card_lapsed", group: "fleet", label: "A driver's card has lapsed and they have a load", needs: "read", levels: L("urgent", "urgent", "off", "popup", "off"), listHref: "/alerts?code=DRIVER_CLEARANCE", act: ["dispatch", "roster"], required: true },
  { key: "card_soon", group: "fleet", label: "A driver's card lapses soon and they have a load", needs: "read", levels: L("list", "popup", "off", "list", "off"), listHref: "/alerts?code=CLEARANCE_SOON", act: ["dispatch", "roster"] },
  { key: "card_idle", group: "fleet", label: "A driver with no load has a lapsed or lapsing card", needs: "read", levels: L("off", "popup", "off", "list", "off"), listHref: "/alerts?code=CARD_IDLE", act: ["dispatch", "roster"] },
  { key: "off_duty", group: "fleet", label: "A driver is off duty on a day their load works", needs: "read", levels: L("popup", "popup", "off", "off", "off"), listHref: "/alerts?code=OFF_DUTY_BOOKED", act: ["dispatch", "roster"] },
  { key: "time_off", group: "fleet", label: "Time off was added or removed", needs: "read", levels: L("list", "list", "off", "off", "off"), listHref: "/drivers", act: ["dispatch", "roster"] },
  { key: "phone_link", group: "fleet", label: "A driver's phone was connected, disconnected or refused", needs: "read", levels: L("list", "popup", "off", "list", "off"), listHref: "/drivers", act: ["dispatch", "roster"] },
  { key: "driver_change", group: "fleet", label: "A driver was added or taken out of service", needs: "read", levels: L("list", "list", "list", "list", "off"), listHref: "/drivers", act: ["dispatch", "roster"] },
  { key: "trailer_papers", group: "fleet", label: "A trailer cannot go out, or its papers are lapsing", needs: "read", levels: L("urgent", null, "off", "list", "off"), listHref: "/alerts?code=TRAILER_COMPLIANCE" },
  { key: "trailer_free", group: "fleet", label: "A trailer sat dropped past free time with nothing booked", needs: "read", levels: L("popup", null, "list", "list", "off"), listHref: "/alerts?code=TRAILER_PAST_FREE" },

  { key: "ready_to_invoice", group: "money", label: "Ready to invoice, or proof of delivery came in", needs: "figures", levels: L("list", null, "popup", "list", null), listHref: "/invoices", act: ["bill"] },
  { key: "missing_pod", group: "money", label: "No proof of delivery after 21 days", needs: "read", levels: L("list", null, "popup", "list", "off"), listHref: "/alerts?code=MISSING_POD", act: ["dispatch", "bill"] },
  { key: "invoice_overdue", group: "money", label: "An invoice is overdue", needs: "figures", levels: L("list", null, "popup", "popup", null), listHref: "/invoices", act: ["bill"] },
  { key: "detention", group: "money", label: "Detention can still be billed", needs: "figures", levels: L("list", null, "popup", "list", null), listHref: "/alerts?code=DETENTION_UNBILLED", act: ["bill"] },
  { key: "payment", group: "money", label: "A payment was recorded", needs: "figures", levels: L("off", null, "list", "list", null), listHref: "/invoices", act: ["bill"] },
  { key: "factor_refused", group: "money", label: "The factor refused or charged back", needs: "bill", levels: L(null, null, "urgent", "popup", null), listHref: "/invoices", act: ["bill"] },
  { key: "payroll_refused", group: "money", label: "Payroll refused, or never confirmed", needs: "payout", levels: L(null, null, "urgent", "urgent", null), listHref: "/payroll", act: ["payout"] },
  { key: "statement_question", group: "money", label: "A driver asked about a statement", needs: "billing_details", levels: L(null, null, "popup", "off", null), listHref: "/settlements", act: ["bill"] },
  { key: "receipt_sent", group: "money", label: "A driver sent a receipt", needs: "billing_details", levels: L(null, null, "popup", "off", null), listHref: "/settlements", act: ["bill"] },
  { key: "claim_opened", group: "money", label: "A claim was opened, or a claim date is close", needs: "read", levels: L("list", null, "popup", "popup", "off"), listHref: "/loads", act: ["dispatch", "bill"] },
  { key: "credit_override", group: "money", label: "A customer's credit limit was overridden", needs: "figures", levels: L("list", null, "popup", "popup", null), listHref: "/customers", act: ["bill"] },
  { key: "ifta_due", group: "money", label: "A fuel-tax return is due in 14 days and not filed", needs: "billing_details", levels: L(null, null, "popup", "list", null), listHref: "/ifta", act: ["bill"] },
  { key: "escrow_due", group: "money", label: "A driver's escrow is due back in 14 days", needs: "billing_details", levels: L(null, null, "popup", "list", null), listHref: "/settlements", act: ["bill"] },
  { key: "voided", group: "money", label: "An invoice or statement was voided", needs: "billing_details", levels: L(null, null, "list", "popup", null), listHref: "/audit", act: ["bill"] },

  { key: "connection_stopped", group: "company", label: "A connection stopped working", needs: "bill", levels: L(null, null, "popup", "popup", null), listHref: "/partners/issues", act: ["bill", "admin"] },
  { key: "people", group: "company", label: "A person was added, removed, or their role changed", needs: "admin", levels: L(null, null, null, "popup", null), listHref: "/settings?tab=team", act: ["admin"] },
  { key: "keys_money", group: "company", label: "Keys or the money switch changed", needs: "admin", levels: L(null, null, null, "urgent", null), listHref: "/settings?tab=integrations", act: ["admin"], required: true },
  { key: "rules", group: "company", label: "Company rules changed", needs: "admin", levels: L(null, null, null, "list", null), listHref: "/audit", act: ["admin"] },
  { key: "load_deleted", group: "company", label: "A load was deleted", needs: "read", levels: L("list", null, "off", "popup", "off"), listHref: "/audit" },
  { key: "unpicked", group: "company", label: "Urgent, and nobody picked it up", needs: "admin", levels: L(null, null, null, "urgent", null), act: ["admin"], listHref: "/alerts?level=block" },
  { key: "account_request", group: "company", label: "Someone asked for an account", needs: "admin", levels: L(null, null, null, "popup", null), platform: true, listHref: "/settings/requests", act: ["admin"] }
] as const satisfies readonly NotifyItem[];

export type NotifyKind = (typeof NOTIFY_ITEMS)[number]["key"];
const BY_KEY = new Map<string, NotifyItem>(NOTIFY_ITEMS.map((i) => [i.key, i]));
export const notifyItem = (kind: string): NotifyItem | undefined => BY_KEY.get(kind);

/** What an admin set for a role on one item (Alerts review Phase 4): its starting level, and whether a person may go below it. Left out, the catalogue's. */
export type RoleChoice = { level?: NotifyLevel; required?: boolean };

/** Whether an item is required for a role on this desk (the admin's say, else the catalogue's); never while it starts Off. */
export function roleRequired(item: NotifyItem, role: Role, desk?: DeskChoices): boolean {
  const l = roleLevel(item, role, desk);
  return l != null && l !== "off" && (desk?.[role]?.[item.key]?.required ?? item.required === true);
}
/** The desk's choices for every role, by role then item. Only what an admin changed. */
export type DeskChoices = Partial<Record<Role, Record<string, RoleChoice>>>;

/** Who is asking: their role, what an admin gave them on top of it, whether they run TrueLane, and what their desk's admin set for each role. */
export type NotifyWho = { role: Role; grants: readonly string[]; platform: boolean; desk?: DeskChoices };

/** Whether a role is offered an item at all: the catalogue offers it, and the role may see what it is about. An admin cannot offer more. */
export const offered = (item: NotifyItem, role: Role): boolean => item.levels[role] != null && can(role, [], item.needs);

/** An item's starting level for a role on this desk: the admin's, else the catalogue's. Null when not offered. */
export function roleLevel(item: NotifyItem, role: Role, desk?: DeskChoices): NotifyLevel | null {
  if (!offered(item, role)) return null;
  return desk?.[role]?.[item.key]?.level ?? item.levels[role] ?? null;
}

/** The roles whose levels a person takes: their own, and Billing's for a dispatcher who can also bill. */
const rolesOf = (who: NotifyWho): Role[] => (who.role === "dispatcher" && cleanGrants(who.grants).includes("bill") ? ["dispatcher", "accounting"] : [who.role]);

/**
 * How loud an item starts for a person, or null when it is not theirs to hear: their role is not offered it, or they may not see what it is about. A dispatcher who can also bill hears what
 * Billing hears too, at whichever is louder.
 */
export function startingLevel(item: NotifyItem, who: NotifyWho): NotifyLevel | null {
  if (item.platform && !who.platform) return null;
  if (!can(who.role, who.grants, item.needs)) return null;
  let out: NotifyLevel | null = null;
  for (const r of rolesOf(who)) {
    const l = roleLevel(item, r, who.desk);
    if (l != null) out = out == null ? l : louder(out, l);
  }
  return out;
}

/** The least a person may set an item to, when an admin made it required for their role (the louder, for a dispatcher who also bills); null when they may turn it off. */
export function requiredFloor(item: NotifyItem, who: NotifyWho): NotifyLevel | null {
  if (startingLevel(item, who) == null) return null;
  let out: NotifyLevel | null = null;
  for (const r of rolesOf(who)) {
    if (!roleRequired(item, r, who.desk)) continue;
    const l = roleLevel(item, r, who.desk)!;
    out = out == null ? l : louder(out, l);
  }
  return out;
}

/** Whether this person may say "I'm on it" for an item. */
export const mayAct = (item: NotifyItem, who: Pick<NotifyWho, "role" | "grants">): boolean => (item.act ?? ["dispatch"]).some((c) => can(who.role, who.grants, c));

/** The items a person may be told about, in the settings' order. */
export const itemsFor = (who: NotifyWho): NotifyItem[] => NOTIFY_ITEMS.filter((i) => startingLevel(i, who) != null);

/** Every role an item is offered to must be able to see what it is about; one that cannot is a mistake in the list (tests/notify-catalog.test.ts). */
export const offeredWithoutSight = (): string[] => (NOTIFY_ITEMS as readonly NotifyItem[]).flatMap((i) => ROLES.filter((r) => i.levels[r] != null && !can(r, [], i.needs)).map((r) => `${i.key}: ${r}`));

// ── From an alert rule ───────────────────────────────────────────────────────────────────────────

export type NoticeWords = { kind: NotifyKind; what: string; detail?: string | null };

const about = (loadNumber: string | null | undefined, words: string): string => (loadNumber ? `${loadNumber}: ${words}` : `${words.charAt(0).toUpperCase()}${words.slice(1)}`);

/** `told`: the happening that raised it is already told as something done (a refused phone is told when it happens), so the alert adds no second notice. */
type AlertWords = { kind: NotifyKind; words: string; told?: true };
/** Every alert rule, so a rule added without saying how people are told of it does not compile. */
export const ALERT_NOTICES: Record<AlertCode, (level: AlertLevel) => AlertWords> = {
  PICKUP_NO_DRIVER: () => ({ kind: "pickup_no_driver", words: "pickup is close and nobody is sent" }),
  SENT_NO_ANSWER: (l) => (l === "block" ? { kind: "no_answer_close", words: "pickup is close and the driver has not answered" } : { kind: "no_answer", words: "the driver has not answered yet" }),
  DOUBLE_BOOKED: () => ({ kind: "double_booked", words: "the driver is booked twice" }),
  TRUCK_DOUBLE_BOOKED: () => ({ kind: "double_booked", words: "the truck is booked twice" }),
  BELOW_COST_UNASSIGNED: () => ({ kind: "below_cost", words: "pays below cost" }),
  NO_TRUCK: () => ({ kind: "load_incomplete", words: "no truck yet" }),
  MISSING_REFERENCE: () => ({ kind: "load_incomplete", words: "a stop has no reference number" }),
  LATE_TO_PICKUP: () => ({ kind: "late", words: "late to pickup" }),
  LATE_ON_ROAD: () => ({ kind: "late", words: "late to delivery" }),
  AT_DOCK: () => ({ kind: "at_dock", words: "at the dock past free time" }),
  DRIVER_LINK_FLAG: () => ({ kind: "phone_disagrees", words: "the driver's phone and the desk disagree" }),
  HANDOFF_WAITING: () => ({ kind: "handoff", words: "waiting at a handoff" }),
  HANDOFF_DISCREPANCY: () => ({ kind: "handoff", words: "something is wrong at the handoff" }),
  DRIVER_CLEARANCE: () => ({ kind: "card_lapsed", words: "the driver's card has lapsed" }),
  CLEARANCE_SOON: () => ({ kind: "card_soon", words: "the driver's card lapses soon" }),
  TRAILER_COMPLIANCE: (l) => ({ kind: "trailer_papers", words: l === "block" ? "the trailer cannot go out" : "the trailer's papers lapse soon" }),
  READY_TO_INVOICE: () => ({ kind: "ready_to_invoice", words: "ready to invoice" }),
  MISSING_POD: () => ({ kind: "missing_pod", words: "no proof of delivery" }),
  INVOICE_OVERDUE: () => ({ kind: "invoice_overdue", words: "the invoice is overdue" }),
  DETENTION_UNBILLED: () => ({ kind: "detention", words: "detention can still be billed" }),
  // Phase 5. One about a driver, a trailer or the fleet is told in its own words (they name who it is about), not "<load>: <words>".
  OFF_DUTY_BOOKED: () => ({ kind: "off_duty", words: "the driver is off duty on a day the load works" }),
  CLAIM_DATE: () => ({ kind: "claim_opened", words: "a claim date is close" }),
  HOS_LOW: () => ({ kind: "hos_low", words: "the driver is nearly out of drive time" }),
  NOTHING_HEARD: () => ({ kind: "quiet", words: "nothing heard in 4 hours" }),
  TRAILER_PAST_FREE: () => ({ kind: "trailer_free", words: "a trailer sat dropped past free time" }),
  CARD_IDLE: () => ({ kind: "card_idle", words: "a driver with no load has a lapsed or lapsing card" }),
  DRIVER_LINK_DOWN: () => ({ kind: "link_down", words: "messages are not reaching the drivers' phones" }),
  DRIVER_WAITING: () => ({ kind: "driver_waiting", words: "a driver has waited for an answer" }),
  PHONE_REFUSED: () => ({ kind: "phone_link", words: "a driver's phone was refused", told: true }),
  IFTA_DUE: () => ({ kind: "ifta_due", words: "a fuel-tax return is due" }),
  ESCROW_DUE: () => ({ kind: "escrow_due", words: "a driver's escrow is due back" })
};

/** The catalogue item an alert belongs to, at its level. */
export function alertItem(code: string, level: AlertLevel): NotifyItem | undefined {
  const f = (ALERT_NOTICES as Record<string, ((level: AlertLevel) => AlertWords) | undefined>)[code];
  return f ? notifyItem(f(level).kind) : undefined;
}

/** Every capability some item lets a person act on: an action that says "I'm on it" lets in whoever has one, and asks the item itself after. */
export const ACT_ANY: readonly Capability[] = ["dispatch", "roster", "message", "bill", "payout", "admin"];

/** Whether this person may say they are on an alert (Billing on an overdue invoice, a driver manager on a lapsed card). */
export const mayActOnAlert = (code: string, level: AlertLevel, who: Pick<NotifyWho, "role" | "grants">): boolean => {
  const item = alertItem(code, level);
  return item != null && mayAct(item, who);
};

/** What an alert says as a notice. The rule's own sentence goes with it on the desk, unless it carries money. */
/**
 * What people are told of an alert. On a load: "<load>: <words>", with the alert's own message as the detail. About a driver, a trailer or the fleet (no load): the message itself, which names
 * who (those messages never carry money). Null for one already told when it happened (`told`), or a code with no words. `mover`: moving up tells even those (Alerts review 4.3).
 */
export function alertNotice(a: { code: string; level: AlertLevel; loadNumber: string | null; message: string; loadId?: string | null }, mover = false): NoticeWords | null {
  const f = (ALERT_NOTICES as Record<string, ((level: AlertLevel) => AlertWords) | undefined>)[a.code];
  if (!f) return null;
  const { kind, words, told } = f(a.level);
  if (told && !mover) return null;
  if (a.loadId === null) return { kind, what: a.message, detail: null };
  return { kind, what: about(a.loadNumber, words), detail: a.message.includes("$") ? null : a.message };
}

// ── From something that was done ─────────────────────────────────────────────────────────────────

/** What is known about something recorded in the audit trail. `driver` is the name of the driver it is about, when there is one. */
export type DoneEvent = { action: string; summary: string; loadId: string | null; loadNumber: string | null; driver: string | null; before: AuditSnapshot | null; after: AuditSnapshot | null };

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const who = (e: DoneEvent) => e.driver ?? "The driver";
/** The paper's own number when the summary starts with it ("INV-1042: ..."), else the load's, else the plain word. */
const paperOf = (e: DoneEvent, word: string): string => /^([A-Z][A-Z0-9-]*\d)\b/.exec(e.summary)?.[1] ?? e.loadNumber ?? word;
const stopTimeMoved = (e: DoneEvent): boolean => Object.keys({ ...e.before, ...e.after }).some((k) => /^Stop \d+ (opens|closes|added|removed)$/.test(k));

/** Where each recorded action becomes a notice. An action that is not here is nobody's news; one that is may still say nothing (null) for some of what it records. */
export const NOTICE_FOR_ACTION: Partial<Record<AuditAction, (e: DoneEvent) => NoticeWords | null>> = {
  accepted: (e) => ({ kind: "driver_yes", what: about(e.loadNumber, `${who(e)} said yes`) }),
  declined: (e) => ({ kind: "driver_no", what: about(e.loadNumber, `${who(e)} ${e.before?.Status === "Driver accepted" ? "took back their yes" : "said no"}`) }),
  booked: (e) => ({ kind: "booked_no_driver", what: about(e.loadNumber, "booked, and needs a driver") }),
  cancelled: (e) => ({ kind: "load_off", what: about(e.loadNumber, "cancelled") }),
  tonu: (e) => ({ kind: "load_off", what: about(e.loadNumber, "truck ordered and not used") }),
  rescheduled: (e) => ({ kind: "times_changed", what: about(e.loadNumber, "a pickup or delivery time changed") }),
  load_edited: (e) => (stopTimeMoved(e) ? { kind: "times_changed", what: about(e.loadNumber, "a pickup or delivery time changed") } : null),
  unassigned: (e) => ({ kind: "pulled_off", what: about(e.loadNumber, `taken off ${text(e.before?.Driver) ?? "its driver"}`) }),
  reassigned: (e) => {
    const from = text(e.before?.Driver);
    const to = text(e.after?.Driver);
    return from && to && from !== to ? { kind: "pulled_off", what: about(e.loadNumber, `moved from ${from} to ${to}`) } : null;
  },
  trip_started: (e) => ({ kind: "picked_up", what: about(e.loadNumber, "picked up") }),
  delivered: (e) => ({ kind: "delivered", what: about(e.loadNumber, "delivered") }),
  deleted: (e) => ({ kind: "load_deleted", what: about(e.loadNumber, "deleted") }),
  document_added: (e) => (e.after?.Kind === "Proof of delivery" ? { kind: "ready_to_invoice", what: about(e.loadNumber, "proof of delivery came in") } : null),
  paid: (e) => ({ kind: "payment", what: about(e.loadNumber, "paid") }),
  payment_part: (e) => ({ kind: "payment", what: about(e.loadNumber, "paid in part") }),
  factoring_chargeback: (e) => ({ kind: "factor_refused", what: `${paperOf(e, "An invoice")}: the factor charged it back` }),
  factoring_updated: (e) => (e.after?.Factoring === "Rejected" ? { kind: "factor_refused", what: `${paperOf(e, "An invoice")}: the factor refused it` } : null),
  // Said on the first try only: a batch is tried again on its own, and each failed try is recorded.
  factoring_batch_failed: (e) => (/, try 1$/.test(e.summary) ? { kind: "factor_refused", what: `${paperOf(e, "A batch")} did not reach the factor` } : null),
  payroll_unconfirmed: () => ({ kind: "payroll_refused", what: "Payroll has not confirmed the statements it was sent" }),
  payroll_status_resolved: (e) => (e.after?.Status === "Released to Ready" ? { kind: "payroll_refused", what: "Payroll never received the statements it was sent" } : null),
  partner_event: (e) => (/rejected by payroll|refused at /.test(e.summary) ? { kind: "payroll_refused", what: "Payroll refused a statement" } : null),
  statement_question_asked: (e) => ({ kind: "statement_question", what: `${e.driver ?? "A driver"} asked about a statement` }),
  credit_limit_override: (e) => ({ kind: "credit_override", what: about(e.loadNumber, "taken past a credit limit") }),
  invoice_voided: (e) => ({ kind: "voided", what: about(e.loadNumber, "the invoice was taken back") }),
  statement_voided: (e) => ({ kind: "voided", what: `${paperOf(e, "A statement")} was voided` }),
  claim_opened: (e) => ({ kind: "claim_opened", what: about(e.loadNumber, "a claim was opened") }),
  time_off_added: (e) => ({ kind: "time_off", what: `${who(e)}: ${e.after?.Kind === "Different shift" ? "different shift" : "off duty"}${text(e.after?.Date) ? `, ${text(e.after?.Date)}` : ""}` }),
  time_off_removed: (e) => ({ kind: "time_off", what: `${who(e)}: back to the weekly shift${text(e.before?.Date) ? `, ${text(e.before?.Date)}` : ""}` }),
  driver_linked: (e) => ({ kind: "phone_link", what: `${who(e)}'s phone is connected` }),
  driver_unlinked: (e) => ({ kind: "phone_link", what: `${who(e)}'s phone is disconnected` }),
  // One about a load is the alert "the phone and the desk disagree", which says it.
  driver_link_flag: (e) => (e.loadId ? null : { kind: "phone_link", what: e.driver ? `${e.driver}: their phone was refused` : "A message came from a phone no driver here has" }),
  driver_added: (e) => ({ kind: "driver_change", what: `${who(e)} was added as a driver` }),
  driver_deactivated: (e) => ({ kind: "driver_change", what: `${who(e)} was taken out of service` }),
  driver_reactivated: (e) => ({ kind: "driver_change", what: `${who(e)} was brought back` }),
  member_added: (e) => ({ kind: "people", what: `${text(e.after?.Name) ?? "Someone"} was added to the desk` }),
  member_removed: (e) => ({ kind: "people", what: `${text(e.before?.Name) ?? "Someone"} was removed from the desk` }),
  member_role_changed: (e) => ({ kind: "people", what: `${/^(.+?): /.exec(e.summary)?.[1] ?? "Someone"}: what they may do changed` }),
  member_scope_changed: (e) => ({ kind: "people", what: `${/^(.+?) can see: /.exec(e.summary)?.[1] ?? "Someone"}: what they can see changed` }),
  money_moving_switched: (e) => ({ kind: "keys_money", what: `Money moving was switched ${/switched on/.test(e.summary) ? "on" : "off"}` }),
  api_key_created: () => ({ kind: "keys_money", what: "An API key was made" }),
  api_key_revoked: () => ({ kind: "keys_money", what: "An API key was revoked" }),
  partner_credentials_saved: () => ({ kind: "keys_money", what: "A connection's keys changed" }),
  webhook_endpoint_created: () => ({ kind: "keys_money", what: "A webhook was made" }),
  webhook_secret_rotated: () => ({ kind: "keys_money", what: "A webhook's signing secret changed" }),
  thresholds_changed: () => ({ kind: "rules", what: "The thresholds changed" }),
  notify_roles_changed: () => ({ kind: "rules", what: "What each role is told changed" }),
  company_changed: () => ({ kind: "rules", what: "The company details changed" }),
  pay_settings_changed: () => ({ kind: "rules", what: "The driver pay settings changed" }),
  invoice_settings_changed: () => ({ kind: "rules", what: "The invoice settings changed" }),
  license_need_changed: () => ({ kind: "rules", what: "The papers drivers need changed" }),
  timezone_changed: () => ({ kind: "rules", what: "The desk's time zone changed" })
};

/** What each action puts right: earlier notices of these kinds, on the same load, are marked cleared. */
export const CLEARED_BY_ACTION: Partial<Record<AuditAction, readonly NotifyKind[]>> = {
  assigned: ["driver_no", "booked_no_driver", "pulled_off"],
  reassigned: ["driver_no", "booked_no_driver", "pulled_off"],
  sent: ["driver_no", "booked_no_driver", "pulled_off"],
  accepted: ["driver_no", "booked_no_driver", "pulled_off"],
  declined: ["driver_yes"],
  unassigned: ["driver_yes", "driver_no"],
  cancelled: ["driver_yes", "driver_no", "booked_no_driver", "pulled_off", "times_changed"],
  tonu: ["driver_yes", "driver_no", "booked_no_driver", "pulled_off", "times_changed"],
  deleted: ["driver_yes", "driver_no", "booked_no_driver", "pulled_off", "times_changed"],
  invoiced: ["ready_to_invoice"],
  paid: ["ready_to_invoice"]
};

/** Where a notice goes when it is opened. A deleted load has no page of its own, so it goes to its entry in the audit trail. */
export function hrefFor(kind: NotifyKind, s: { loadId?: string | null; loadNumber?: string | null; driverId?: string | null; settlementId?: string | null }): string {
  if (kind === "load_deleted") return s.loadNumber ? `/audit?q=${encodeURIComponent(s.loadNumber)}` : "/audit";
  if (kind === "driver_wrote") return s.driverId ? `/messages?driver=${s.driverId}` : "/messages?show=unread";
  if (kind === "statement_question") return s.settlementId ? `/settlements/${s.settlementId}` : "/settlements";
  if (s.driverId && (kind === "time_off" || kind === "phone_link" || kind === "driver_change")) return `/drivers/${s.driverId}`;
  if (s.loadId) return `/loads/${s.loadId}`;
  return notifyItem(kind)?.listHref ?? "/notifications";
}
