import { AUTHORITY_LABEL, normalizeMcNumber, type AuthorityResult, type AuthorityState } from "./fmcsa";

/**
 * A customer's last FMCSA reading, kept on its record with the day it was read (Customers review Phase 2a). A broker's registration lasts only as long as its bond
 * (49 CFR 387.307(a)), so a reading is a fact about one day: it is always shown with its date, and one older than STALE_DAYS reads as old (Chris, Q2: 30 days). Pure.
 */
export const STALE_DAYS = 30;
const DAY = 86_400_000;

/** The states a record keeps. "unavailable" is a failed lookup, never a reading: it is not stored. */
export const STORED_STATES = ["broker", "carrier", "inactive", "not_found"] as const;
export type StoredState = (typeof STORED_STATES)[number];
const isStored = (s: string | null | undefined): s is StoredState => (STORED_STATES as readonly string[]).includes(s ?? "");

export type StoredAuthority = { state: StoredState; label: string; name: string | null; checkedAt: Date; days: number; old: boolean; warn: boolean };

/** The record's reading as a screen shows it, or null when it has none. `warn`: old, or no active authority, or no one with the MC. */
export function storedAuthority(c: { authorityState?: string | null; authorityName?: string | null; authorityCheckedAt?: Date | null }, now = new Date()): StoredAuthority | null {
  if (!isStored(c.authorityState) || !c.authorityCheckedAt) return null;
  const days = Math.max(0, Math.floor((now.getTime() - c.authorityCheckedAt.getTime()) / DAY));
  const old = days > STALE_DAYS;
  return { state: c.authorityState, label: AUTHORITY_LABEL[c.authorityState as AuthorityState], name: c.authorityName ?? null, checkedAt: c.authorityCheckedAt, days, old, warn: old || c.authorityState === "inactive" || c.authorityState === "not_found" };
}

export type AuthorityColumns = { authorityState: string | null; authorityName: string | null; authorityCheckedAt: Date | null };
export const NO_AUTHORITY: AuthorityColumns = { authorityState: null, authorityName: null, authorityCheckedAt: null };

/**
 * What a save writes to the record's reading, or null to leave it as it is.
 *   - No MC now: cleared (a shipper with no MC shows no authority).
 *   - The MC changed: the new MC's reading, or cleared when FMCSA did not answer (the old MC's reading never stays with the new one).
 *   - The same MC: a real reading replaces the old one; a failed lookup ("unavailable", or none asked) leaves it.
 */
export function authorityAfterSave(prevMc: string | null | undefined, nextMc: string | null | undefined, reading: AuthorityResult | null, now: Date): AuthorityColumns | null {
  const before = normalizeMcNumber(prevMc ?? null);
  const after = normalizeMcNumber(nextMc ?? null);
  if (!after) return before ? NO_AUTHORITY : null;
  const real = reading && isStored(reading.state) ? { authorityState: reading.state, authorityName: reading.name ?? null, authorityCheckedAt: now } : null;
  if (before !== after) return real ?? NO_AUTHORITY;
  return real;
}

/** Whether a save should ask FMCSA: the MC is new or changed, or the record has no reading yet. Nothing is asked for a blank MC. */
export function needsAuthorityLookup(prev: { mcNumber?: string | null; authorityState?: string | null } | null, nextMc: string | null | undefined): boolean {
  const after = normalizeMcNumber(nextMc ?? null);
  if (!after) return false;
  if (!prev) return true;
  return normalizeMcNumber(prev.mcNumber ?? null) !== after || !isStored(prev.authorityState);
}

/** "checked today", "checked yesterday", "checked Nov 24" (in the given zone), with "· old" past STALE_DAYS. */
export function checkedWords(a: StoredAuthority, zone?: string): string {
  const when = a.days === 0 ? "today" : a.days === 1 ? "yesterday" : a.checkedAt.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(a.days > 300 ? { year: "numeric" } : {}), ...(zone ? { timeZone: zone } : {}) });
  return `checked ${when}${a.old ? ` · over ${STALE_DAYS} days old` : ""}`;
}

/** Quote, at booking: the record's last reading told next to the live one when they differ (Q2: show both), or null. */
export function storedVersusLive(stored: StoredAuthority | null, live: AuthorityResult | null, zone?: string): string | null {
  if (!stored || !live || live.state === "unavailable" || live.state === stored.state) return null;
  return `The customer's record last read "${stored.label}" (${checkedWords(stored, zone)}); FMCSA now reads "${live.label}".`;
}

/** A list cell's word for a reading. */
export const SHORT_AUTHORITY: Record<StoredState, string> = { broker: "Broker authority active", carrier: "Carrier only", inactive: "Not active", not_found: "MC not found" };
