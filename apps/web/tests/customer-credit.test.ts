import { describe, expect, it } from "vitest";
import { creditLeftCents, creditStateOf, creditStop, creditStopFields, creditStopText, drawCredits, mayPass, readCreditLimit } from "@/lib/customer-credit";
import { buildJournal, type JInvoice } from "@/lib/journal";
import { cashEvents, type CashInvoice } from "@/lib/cash";
import { ACCOUNT_KEYS } from "@/lib/accounting-map";

/**
 * Invoices review row 5, Phase 3 (Chris Q-3A, Q-3B), the pure rules: the credit limit is a caution someone who bills passes, the hold a refusal only an admin passes; customer credit is a
 * liability: cash counts when it came in, spending it moves no cash, a refund is cash out.
 */
const terms = (o: Partial<{ limitCents: number | null; hold: boolean; holdReason: string | null }> = {}) => ({ limitCents: null, hold: false, holdReason: null, ...o });
const DISPATCHER = { bill: false, admin: false };
const BILLER = { bill: true, admin: false };
const ADMIN = { bill: true, admin: true };

describe("credit limit and hold (3.3)", () => {
  it("stops only past the limit (reaching it exactly is within it), and every booking while on hold", () => {
    expect(creditStop("Acme", terms(), 900_000, 100_000)).toBeNull();
    expect(creditStop("Acme", terms({ limitCents: 1_000_000 }), 900_000, 100_000)).toBeNull();
    expect(creditStop("Acme", terms({ limitCents: 1_000_000 }), 900_000, 100_001)).toMatchObject({ kind: "limit", limitCents: 1_000_000 });
    expect(creditStop("Acme", terms({ hold: true, holdReason: "Late" }), 0, 1)).toMatchObject({ kind: "hold", reason: "Late" });
  });

  it("a limit is passed by someone who bills; a hold only by an admin", () => {
    const limit = creditStop("Acme", terms({ limitCents: 100 }), 0, 200)!;
    const hold = creditStop("Acme", terms({ hold: true }), 0, 200)!;
    expect([mayPass(limit, DISPATCHER), mayPass(limit, BILLER), mayPass(limit, ADMIN)]).toEqual([false, true, true]);
    expect([mayPass(hold, DISPATCHER), mayPass(hold, BILLER), mayPass(hold, ADMIN)]).toEqual([false, false, true]);
    expect(creditStopText(hold, BILLER)).toContain("Only an admin");
    expect(creditStopText(limit, DISPATCHER)).toContain("Someone who bills");
    expect(creditStopText(limit, BILLER)).toContain("Say why");
    expect(creditStopFields(limit)).toEqual({ "Credit limit": "$1.00", "Open and booked": "$0.00", "This load": "$2.00", "Over by": "$1.00" });
  });

  it("reads a typed limit; blank is no limit", () => {
    expect(readCreditLimit("")).toEqual({ ok: true, cents: null });
    expect(readCreditLimit("$25,000")).toEqual({ ok: true, cents: 2_500_000 });
    expect(readCreditLimit("12.5")).toEqual({ ok: true, cents: 1250 });
    expect(readCreditLimit("-5")).toMatchObject({ ok: false });
    expect(readCreditLimit("1.234")).toMatchObject({ ok: false });
  });
});

describe("customer credit (3.2)", () => {
  it("what is left, and its state", () => {
    expect(creditLeftCents(10_000, [{ kind: "applied", cents: 4_000 }])).toBe(6_000);
    expect(creditStateOf(10_000, [{ kind: "applied", cents: 4_000 }])).toBe("open");
    expect(creditStateOf(10_000, [{ kind: "applied", cents: 10_000 }])).toBe("applied");
    expect(creditStateOf(10_000, [{ kind: "applied", cents: 6_000 }, { kind: "refunded", cents: 4_000 }])).toBe("refunded");
  });

  it("spends oldest first, and refuses more than is held together", () => {
    const held = [{ id: "a", leftCents: 3_000 }, { id: "b", leftCents: 0 }, { id: "c", leftCents: 5_000 }];
    expect(drawCredits(held, 6_000)).toEqual([{ id: "a", cents: 3_000 }, { id: "c", cents: 3_000 }]);
    expect(drawCredits(held, 8_000)).toEqual([{ id: "a", cents: 3_000 }, { id: "c", cents: 5_000 }]);
    expect(drawCredits(held, 8_001)).toBeNull();
  });

  it("the journal books it as a liability: cash once when it came in, Customer Credits down when spent (no cash) or refunded (cash out)", () => {
    expect(ACCOUNT_KEYS.find((k) => k.key === "customer_credits")).toMatchObject({ group: "balance", fallback: "Customer Credits" });
    const d = (iso: string) => new Date(iso);
    const noF = { fundedAt: null, advance: null, fee: null, reserveReleased: null, chargeback: null, reserveReleasedAt: null, chargedBackAt: null, updatedAt: null };
    const spent: JInvoice = { id: "i2", number: "INV-2", kind: "invoice", billTo: "Acme", issuedAt: d("2026-11-02T18:00:00Z"), total: 100_000, paidAt: null, writeOff: null, writeOffCode: null, lines: [{ kind: "linehaul", amount: 100_000 }], payments: [{ id: "p2", amount: 6_000, paidAt: d("2026-11-10T18:00:00Z"), source: "credit_balance" }], factoring: noF };
    const out = buildJournal({ invoices: [spent], settlements: [], fuel: [], credits: [{ id: "k1", customer: "Acme", receivedAt: d("2026-11-05T18:00:00Z"), amount: 10_000, status: "open", refunds: [{ id: "u1", amount: 4_000, at: d("2026-11-12T18:00:00Z") }] }, { id: "k2", customer: "Acme", receivedAt: d("2026-11-05T18:00:00Z"), amount: 500, status: "void", refunds: [] }] }, { zone: "America/Chicago" });
    const by = (src: string) => out.entries.filter((e) => e.source === src).map((e) => e.lines.map((l) => [l.key, l.debit, l.credit]));
    expect(by("customer_credit")).toEqual([[["cash", 10_000, 0], ["customer_credits", 0, 10_000]]]);
    expect(by("credit_applied")).toEqual([[["customer_credits", 6_000, 0], ["accounts_receivable", 0, 6_000]]]);
    expect(by("credit_refund")).toEqual([[["customer_credits", 4_000, 0], ["cash", 0, 4_000]]]);
    expect(by("payment")).toEqual([]);
    // Every entry balances, and the liability nets to nothing once it is spent and refunded.
    const net = out.entries.flatMap((e) => e.lines).filter((l) => l.key === "customer_credits").reduce((s, l) => s + l.credit - l.debit, 0);
    expect(net).toBe(0);
    expect(out.check.received).toBe(10_000);
  });

  it("cash counts the credit when it came in and its refund when it went back, never the spending", () => {
    const i: CashInvoice = {
      id: "i", number: "INV-1", status: "open", issuedAt: Date.parse("2026-11-02T18:00:00Z"), totalCents: 100_000, paidTotalCents: 6_000, paidAt: null, writeOffCents: null, writeOffCode: null,
      factoring: { status: "none", fundedAt: null, advanceCents: null, feeCents: null, releasedCents: null, chargebackCents: null, releasedAt: null, chargedBackAt: null, updatedAt: null },
      payments: [{ id: "p", cents: 6_000, at: Date.parse("2026-11-10T18:00:00Z"), source: "credit_balance" }],
      credits: [{ id: "k", cents: 10_000, at: Date.parse("2026-11-05T18:00:00Z") }, { id: "u", cents: -4_000, at: Date.parse("2026-11-12T18:00:00Z") }],
      customer: "Acme", lane: null
    };
    expect(cashEvents(i).map((e) => [e.source, e.cents])).toEqual([["customer", 10_000], ["customer", -4_000]]);
  });
});
