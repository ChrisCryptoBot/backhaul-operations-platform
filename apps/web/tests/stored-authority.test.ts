import { describe, expect, it } from "vitest";
import { AUTHORITY_LABEL, type AuthorityResult, type AuthorityState } from "../src/lib/fmcsa";
import { authorityAfterSave, checkedWords, needsAuthorityLookup, NO_AUTHORITY, STALE_DAYS, storedAuthority, storedVersusLive } from "../src/lib/stored-authority";

/** Customers review Phase 2a: a customer's last FMCSA reading, kept with its day; the MC decides what a save keeps (Chris, Q2: 30 days). */
const NOW = new Date("2026-12-06T18:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
const read = (state: AuthorityState, name: string | null = "Acme Brokerage LLC"): AuthorityResult => ({ state, label: AUTHORITY_LABEL[state], name, place: null });

describe("a customer's kept FMCSA reading", () => {
  it("is shown with its age; past 30 days, inactive, or no one with the MC is a warning; a failed lookup is never a reading", () => {
    expect(STALE_DAYS).toBe(30);
    expect(storedAuthority({ authorityState: "broker", authorityName: "Acme", authorityCheckedAt: ago(30) }, NOW)).toMatchObject({ state: "broker", days: 30, old: false, warn: false });
    expect(storedAuthority({ authorityState: "broker", authorityName: "Acme", authorityCheckedAt: ago(31) }, NOW)).toMatchObject({ old: true, warn: true });
    expect(storedAuthority({ authorityState: "inactive", authorityCheckedAt: ago(1) }, NOW)).toMatchObject({ old: false, warn: true });
    expect(storedAuthority({ authorityState: "not_found", authorityCheckedAt: ago(1) }, NOW)).toMatchObject({ warn: true });
    expect(storedAuthority({ authorityState: "carrier", authorityCheckedAt: ago(1) }, NOW)).toMatchObject({ warn: false });
    expect(storedAuthority({ authorityState: "unavailable", authorityCheckedAt: ago(1) }, NOW)).toBeNull();
    expect(storedAuthority({ authorityState: null, authorityCheckedAt: null }, NOW)).toBeNull();
    expect(storedAuthority({ authorityState: "broker", authorityCheckedAt: null }, NOW)).toBeNull();
  });

  it("follows the MC: a changed MC takes the new reading or is cleared; the same MC keeps its reading when FMCSA does not answer; no MC is no reading", () => {
    expect(authorityAfterSave("123456", "123456", read("broker"), NOW)).toEqual({ authorityState: "broker", authorityName: "Acme Brokerage LLC", authorityCheckedAt: NOW });
    expect(authorityAfterSave("123456", "MC 123456", read("unavailable"), NOW)).toBeNull();
    expect(authorityAfterSave("123456", "123456", null, NOW)).toBeNull();
    expect(authorityAfterSave("123456", "654321", read("inactive", null), NOW)).toEqual({ authorityState: "inactive", authorityName: null, authorityCheckedAt: NOW });
    expect(authorityAfterSave("123456", "654321", read("unavailable"), NOW)).toEqual(NO_AUTHORITY);
    expect(authorityAfterSave("123456", "654321", null, NOW)).toEqual(NO_AUTHORITY);
    expect(authorityAfterSave("123456", null, read("broker"), NOW)).toEqual(NO_AUTHORITY);
    expect(authorityAfterSave(null, null, null, NOW)).toBeNull();
    expect(authorityAfterSave(null, "123456", read("broker"), NOW)).toMatchObject({ authorityState: "broker" });
  });

  it("asks FMCSA only for a new or changed MC, or a record with no reading; never for a blank MC", () => {
    expect(needsAuthorityLookup(null, "123456")).toBe(true);
    expect(needsAuthorityLookup(null, "")).toBe(false);
    expect(needsAuthorityLookup({ mcNumber: "123456", authorityState: "broker" }, "MC-123456")).toBe(false);
    expect(needsAuthorityLookup({ mcNumber: "123456", authorityState: "broker" }, "654321")).toBe(true);
    expect(needsAuthorityLookup({ mcNumber: "123456", authorityState: null }, "123456")).toBe(true);
    expect(needsAuthorityLookup({ mcNumber: "123456", authorityState: "broker" }, null)).toBe(false);
  });

  it("says when it was read, and tells a booking when today's reading differs from the record's", () => {
    const fresh = storedAuthority({ authorityState: "broker", authorityCheckedAt: ago(0) }, NOW)!;
    expect(checkedWords(fresh)).toBe("checked today");
    expect(checkedWords(storedAuthority({ authorityState: "broker", authorityCheckedAt: ago(1) }, NOW)!)).toBe("checked yesterday");
    expect(checkedWords(storedAuthority({ authorityState: "broker", authorityCheckedAt: new Date("2026-10-01T18:00:00Z") }, NOW)!, "America/Chicago")).toBe("checked Oct 1 · over 30 days old");
    expect(storedVersusLive(fresh, read("inactive"))).toMatch(/last read "Broker authority active".*now reads "Found, no active authority"/);
    expect(storedVersusLive(fresh, read("broker"))).toBeNull();
    expect(storedVersusLive(fresh, read("unavailable"))).toBeNull();
    expect(storedVersusLive(null, read("inactive"))).toBeNull();
  });
});
