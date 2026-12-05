import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLAIM_NEXT, CLAIM_STATUSES, canMoveClaim, claimClock, claimDeadlines, claimNumberOf, validateClaimCreate } from "@/lib/claims";
import { DOC_KINDS, KEPT_PAPERS, isKeptPaper, papersKeptReason } from "@/lib/documents";

/** Loads review 2026-12-05, Phase C: the 49 CFR Part 370 rules a claim follows (lib/claims.ts), and the delivery papers a load keeps (lib/documents.ts). */
const D = 86_400_000;
const at = (s: string) => new Date(`${s}T12:00:00Z`);

describe("OS&D claims", () => {
  it("are numbered CL-0001 on, wider past 9,999", () => {
    expect(claimNumberOf(1)).toBe("CL-0001");
    expect(claimNumberOf(42)).toBe("CL-0042");
    expect(claimNumberOf(12345)).toBe("CL-12345");
  });

  it("move forward only: nothing goes back, a closed claim goes nowhere", () => {
    expect(CLAIM_NEXT.open).toEqual(["acknowledged", "settled", "denied", "closed"]);
    // Paid or declined in writing within the 30 days needs no acknowledgement first (370.5(a)).
    expect(canMoveClaim("open", "settled")).toBe(true);
    expect(canMoveClaim("open", "denied")).toBe(true);
    expect(canMoveClaim("acknowledged", "open")).toBe(false);
    expect(canMoveClaim("settled", "acknowledged")).toBe(false);
    expect(canMoveClaim("denied", "settled")).toBe(false);
    expect(canMoveClaim("settled", "closed")).toBe(true);
    expect(CLAIM_NEXT.closed).toEqual([]);
    // No status ever leads back to one before it.
    for (const from of CLAIM_STATUSES) for (const to of CLAIM_NEXT[from]) expect(CLAIM_STATUSES.indexOf(to)).toBeGreaterThan(CLAIM_STATUSES.indexOf(from));
  });

  it("owe an acknowledgement only while open, a decision while undecided, and nothing once decided", () => {
    const { ackBy, decideBy } = claimDeadlines(at("2027-01-01"));
    const now = at("2027-01-10");
    expect(claimClock({ status: "open", ackBy, decideBy, statusAdvisedAt: null }, now)).toEqual({ ackDue: ackBy, decideDue: decideBy, letterDue: null });
    expect(claimClock({ status: "acknowledged", ackBy, decideBy, statusAdvisedAt: null }, now)).toEqual({ ackDue: null, decideDue: decideBy, letterDue: null });
    for (const s of ["settled", "denied", "closed"] as const) expect(claimClock({ status: s, ackBy, decideBy, statusAdvisedAt: null }, at("2027-09-01"))).toEqual({ ackDue: null, decideDue: null, letterDue: null });
  });

  it("owe a status letter from the 120th day undecided, then at the end of each 60 days on a fixed beat (370.9(a))", () => {
    const { ackBy, decideBy } = claimDeadlines(at("2027-01-01"));
    const c = (sent: Date | null, now: Date) => claimClock({ status: "acknowledged", ackBy, decideBy, statusAdvisedAt: sent }, now).letterDue;
    expect(c(null, new Date(decideBy.getTime() - 8 * D))).toBeNull(); // not yet
    expect(c(null, new Date(decideBy.getTime() - 7 * D))).toEqual(decideBy); // shown a week ahead
    expect(c(null, new Date(decideBy.getTime() + 30 * D))).toEqual(decideBy); // late, still the one due
    // Sent 5 days after the 120th: the next is due at 180, not 185.
    const sent = new Date(decideBy.getTime() + 5 * D);
    expect(c(sent, new Date(decideBy.getTime() + 10 * D))).toEqual(new Date(decideBy.getTime() + 60 * D));
    // A letter sent before the 120th day does not cover it.
    expect(c(new Date(decideBy.getTime() - 3 * D), decideBy)).toEqual(decideBy);
    // Sent at 185: the next is due at 240.
    expect(c(new Date(decideBy.getTime() + 65 * D), decideBy)).toEqual(new Date(decideBy.getTime() + 120 * D));
  });

  it("are received on a day that has come, not one still to come", () => {
    const now = new Date("2027-03-01T18:00:00Z");
    expect(validateClaimCreate({ type: "damage", openedAt: "2027-03-01" }, now)).toMatchObject({ ok: true });
    expect(validateClaimCreate({ type: "damage", openedAt: "2027-03-05" }, now)).toMatchObject({ ok: false, error: expect.stringMatching(/^Received:/) });
  });
});

describe("delivery papers", () => {
  it("kept: POD, bill of lading, rate confirmation, lumper receipt; photos and other files are not", () => {
    expect([...KEPT_PAPERS].sort()).toEqual(["bol", "lumper", "pod", "rate_con"]);
    expect(isKeptPaper("osd_photo")).toBe(false);
    expect(isKeptPaper("other")).toBe(false);
  });

  it("are kept once a load is delivered, invoiced or on a driver statement, and say why", () => {
    expect(papersKeptReason({ status: "in_progress", paymentStatus: null, onStatement: false })).toBeNull();
    expect(papersKeptReason({ status: "completed", paymentStatus: null, onStatement: false })).toMatch(/has been delivered/);
    expect(papersKeptReason({ status: "tonu", paymentStatus: "invoiced", onStatement: false })).toMatch(/has been invoiced/);
    expect(papersKeptReason({ status: "cancelled", paymentStatus: null, onStatement: true })).toMatch(/is on a driver statement.*Add a newer copy/);
  });

  it("every kind the desk offers is one the database takes (the newest migration that sets load_documents_kind_check)", () => {
    const dir = path.join(__dirname, "..", "..", "..", "prisma", "migrations");
    const last = fs
      .readdirSync(dir)
      .sort()
      .map((m) => path.join(dir, m, "migration.sql"))
      .filter((f) => fs.existsSync(f) && fs.readFileSync(f, "utf8").includes('ADD CONSTRAINT "load_documents_kind_check"'))
      .pop()!;
    const allowed = /load_documents_kind_check" CHECK \("kind" IN \(([^)]*)\)\)/.exec(fs.readFileSync(last, "utf8"))![1]!.match(/'([a-z_]+)'/g)!.map((q) => q.slice(1, -1));
    expect(allowed.sort()).toEqual([...DOC_KINDS].sort());
  });
});
