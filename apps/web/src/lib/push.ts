import { MAX_POPUPS, type NoticeLine } from "./notify-prefs";

/**
 * Pop-ups with the desk closed (Alerts review Phase 7): the rules, pure. A browser a person turned this on for is a "device". The desk sends a small sealed message to the push service that
 * browser came with (Google's, Mozilla's, Microsoft's or Apple's); the browser unseals it and shows it through public/sw.js, with no desk open. A browser that is fully quit hears nothing.
 */

/** Names the device this browser is, so the desk knows when one is open on it and signing out can take it off. Random, and only ever read by the server. */
export const DEVICE_COOKIE = "desk-device";
export const DEVICE_COOKIE_SECONDS = 400 * 86_400;

/** An open desk asks every 15 seconds, a hidden one every minute (a browser may stretch that): not heard from for this long, it is closed. */
export const CLOSED_AFTER_MS = 150_000;
/** A notice is sent once it is this old, so one still being written is not stepped over. */
export const SETTLE_MS = 10_000;
/** Nothing older than this is sent, however long the sending was held up. */
export const PUSH_LOOKBACK_MS = 3_600_000;
/** How often each desk looks for something to send, however many ask. */
export const PUSH_EVERY_MS = 15_000;
export const MAX_DEVICES = 10;
/** A push service can say it does not know a browser that was only just turned on (Google's does, for a second or two): it is believed once the browser has been on this long. */
export const NEW_FOR_MS = 10 * 60_000;
/** Refused this many times running, what was waiting is let go and the next is tried. */
export const GIVE_UP_AFTER = 10;

// ── The server's keys ────────────────────────────────────────────────────────────────────────────

export type PushKeys = { publicKey: string; privateKey: string; subject: string };
type Env = Record<string, string | undefined>;
const bytesOf = (b64url: unknown): number => (typeof b64url === "string" && /^[A-Za-z0-9_-]+$/.test(b64url) ? Math.floor((b64url.length * 3) / 4) : 0);

/** The keys the push services know this desk by, or null until all three are set and read right. The subject is how the push service would reach whoever runs the desk. */
export function pushKeys(env: Env): PushKeys | null {
  const publicKey = env.PUSH_VAPID_PUBLIC_KEY?.trim() ?? "";
  const privateKey = env.PUSH_VAPID_PRIVATE_KEY?.trim() ?? "";
  const subject = env.PUSH_VAPID_SUBJECT?.trim() ?? "";
  if (bytesOf(publicKey) !== 65 || bytesOf(privateKey) !== 32) return null;
  return /^mailto:\S+@\S+$/.test(subject) || /^https:\/\/\S+$/.test(subject) ? { publicKey, privateKey, subject } : null;
}

// ── A browser's address ──────────────────────────────────────────────────────────────────────────

/** The push services browsers use. A page gives us the address, so nothing else is ever called: it must not be a way to make the server ask some other machine. */
const HOSTS = [/^fcm\.googleapis\.com$/, /^jmt17\.google\.com$/, /^[a-z0-9-]+\.push\.services\.mozilla\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/, /^web\.push\.apple\.com$/];

export function isPushAddress(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 1_000) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  return u.protocol === "https:" && u.port === "" && u.username === "" && u.password === "" && HOSTS.some((h) => h.test(u.hostname));
}

export type PushAddress = { endpoint: string; p256dh: string; auth: string };

/** What a browser hands over when a person turns this on, or null when it does not read. */
export function readPushAddress(v: unknown): PushAddress | null {
  const o = v && typeof v === "object" ? (v as { endpoint?: unknown; keys?: unknown }) : {};
  const k = o.keys && typeof o.keys === "object" ? (o.keys as { p256dh?: unknown; auth?: unknown }) : {};
  if (!isPushAddress(o.endpoint) || bytesOf(k.p256dh) !== 65 || bytesOf(k.auth) !== 16) return null;
  return { endpoint: o.endpoint, p256dh: k.p256dh as string, auth: k.auth as string };
}

/** "Chrome on Windows". */
export function deviceName(agent: string | null | undefined): string {
  const a = agent ?? "";
  const browser = /Edg\//.test(a) ? "Edge" : /OPR\//.test(a) ? "Opera" : /Firefox\//.test(a) ? "Firefox" : /Chrome\//.test(a) ? "Chrome" : /Safari\//.test(a) ? "Safari" : "A browser";
  const on = /Windows/.test(a) ? "Windows" : /Macintosh|Mac OS X/.test(a) ? "Mac" : /Android/.test(a) ? "Android" : /CrOS/.test(a) ? "a Chromebook" : /Linux/.test(a) ? "Linux" : null;
  return on ? `${browser} on ${on}` : browser;
}

// ── What is sent ─────────────────────────────────────────────────────────────────────────────────

/** What public/sw.js shows. `ids` are the notices it stands for: opening it reads them. */
export type PushMessage = { title: string; href: string; urgent: boolean; ids: string[] };

const line = (l: NoticeLine): PushMessage => ({ title: l.what, href: l.href, urgent: l.level === "urgent", ids: l.ids.slice(0, 50) });

/** The few to show, urgent first, and one line for the rest. Only what happened: never a notice's detail, which is for the desk's own screen. */
export function pushMessages(lines: readonly NoticeLine[]): PushMessage[] {
  const loud = [...lines].sort((a, b) => Number(b.level === "urgent") - Number(a.level === "urgent") || b.at - a.at);
  const some = loud.slice(0, MAX_POPUPS).map(line);
  const rest = loud.slice(MAX_POPUPS);
  if (rest.length === 0) return some;
  const n = rest.reduce((sum, l) => sum + l.ids.length, 0);
  return [...some, { title: `${n} more on the desk`, href: "/notifications", urgent: rest.some((l) => l.level === "urgent"), ids: [] }];
}

export const PUSH_TEST: PushMessage = { title: "This is a test. A real one looks like this.", href: "/notifications", urgent: false, ids: [] };
