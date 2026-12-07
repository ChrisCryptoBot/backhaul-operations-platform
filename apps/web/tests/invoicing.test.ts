import { describe, expect, it } from "vitest";
import { defaultInvoiceNumber, factorCollects, invoiceReadiness, owedOf, reminderText, splitOldestFirst, typedPayment, validateInvoice, type InvoiceForm, type ReadinessLoad } from "../src/lib/invoicing";

const ready = (over: Partial<ReadinessLoad> = {}): ReadinessLoad => ({ status: "completed", brokerName: "Acme", loadNumber: "AF-1", brokerEmail: "ap@acme.example", brokerPhone: null, closedWithoutPod: false, podNote: "Signed BOL", quotedRevenue: 1000, ...over });
const form = (over: Partial<InvoiceForm> = {}): InvoiceForm => ({ number: "INV-AF-1", terms: "", detention: false, lumper: "", layover: "", otherLabel: "", other: "", ...over });
const ctx = { rate: 1000, surcharge: 50, detention: 75, defaultTerms: 30 };

describe("invoiceReadiness", () => {
  it("a delivered load with a broker, a number, a rate and a contact has nothing in the way", () => {
    expect(invoiceReadiness(ready())).toEqual({ blockers: [], cautions: [] });
  });

  it("blocks what would make an invoice nobody can pay", () => {
    const r = invoiceReadiness(ready({ status: "in_progress", brokerName: " ", loadNumber: null, quotedRevenue: 0 }));
    expect(r.blockers).toHaveLength(4);
  });

  it("only cautions about contact and proof of delivery", () => {
    const none = invoiceReadiness(ready({ brokerEmail: null, brokerPhone: null, podNote: null }));
    expect(none.blockers).toEqual([]);
    expect(none.cautions).toHaveLength(2);
    expect(invoiceReadiness(ready({ closedWithoutPod: true })).cautions.join(" ")).toMatch(/without proof of delivery/);
    // A phone is enough of a contact.
    expect(invoiceReadiness(ready({ brokerEmail: null, brokerPhone: "555-0142" })).cautions).toEqual([]);
  });
});

describe("validateInvoice", () => {
  it("the lines add up to the total, with the surcharge and each extra on its own line", () => {
    const out = validateInvoice(form({ detention: true, lumper: "40", layover: "100.50", otherLabel: "Scale ticket", other: "12" }), ctx);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.value.lines.map((l) => l.label)).toEqual(["Line haul", "Fuel surcharge", "Detention", "Lumper", "Layover", "Scale ticket"]);
    const sum = out.value.lines.reduce((s, l) => s + l.amount, 0);
    expect(out.value.total).toBeCloseTo(sum, 2);
    expect(out.value.total).toBeCloseTo(1000 + 50 + 75 + 40 + 100.5 + 12, 2);
    expect(out.value.terms).toBe(30);
  });

  it("no surcharge and no extras is just the line haul; terms use the typed days over the default", () => {
    const out = validateInvoice(form({ terms: "45" }), { ...ctx, surcharge: 0 });
    expect(out.ok && out.value).toMatchObject({ terms: 45, total: 1000, lines: [{ label: "Line haul", amount: 1000 }] });
  });

  it("detention is only added when it is ticked and there is some to bill", () => {
    const off = validateInvoice(form({ detention: false }), ctx);
    expect(off.ok && off.value.lines.some((l) => l.label === "Detention")).toBe(false);
    const nothing = validateInvoice(form({ detention: true }), { ...ctx, detention: 0 });
    expect(nothing.ok && nothing.value.lines.some((l) => l.label === "Detention")).toBe(false);
  });

  it("names every bad field", () => {
    const out = validateInvoice(form({ number: "", terms: "200", lumper: "-3", layover: "1.234", other: "20", otherLabel: "" }), ctx);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(Object.keys(out.errors).sort()).toEqual(["layover", "lumper", "number", "otherLabel", "terms"]);
  });

  it("terms are read strictly: hex, exponent, a sign or a decimal is not a number of days (Invoices review Phase 5)", () => {
    for (const terms of ["0x1F", "1e1", "+30", "-0", "30.0", "Infinity", "thirty"]) {
      const out = validateInvoice(form({ terms }), ctx);
      expect(out.ok, terms).toBe(false);
      if (!out.ok) expect(out.errors.terms, terms).toBe("Whole days, 0 to 120.");
    }
    const ok = validateInvoice(form({ terms: " 30 " }), ctx);
    expect(ok.ok && ok.value.terms).toBe(30);
  });

  it("the default number follows the load number, and falls back to the load's id", () => {
    expect(defaultInvoiceNumber("AF-1", "abcdef123456")).toBe("INV-AF-1");
    expect(defaultInvoiceNumber(null, "abcdef123456")).toBe("INV-123456");
  });
});

describe("reminderText", () => {
  const now = new Date("2026-11-20T18:00:00Z");
  const base = { broker: "Acme", invoiceNumber: "INV-AF-1", loadNumber: "AF-1", poNumber: "PO-9", amount: 1250.5, sent: new Date("2026-10-01T18:00:00Z"), due: new Date("2026-10-31T18:00:00Z"), now, origin: "Dallas, TX", destination: "Memphis, TN" };

  it("has every number the accounts team will ask for", () => {
    const text = reminderText(base);
    expect(text).toContain("Hello Acme accounts team,");
    expect(text).toContain("INV-AF-1");
    expect(text).toContain("$1,250.50");
    expect(text).toContain("20 days ago");
    expect(text).toContain("Load: AF-1   PO: PO-9");
    expect(text).toContain("Dallas, TX to Memphis, TN");
  });

  it("copes with a missing broker, PO or route", () => {
    const text = reminderText({ ...base, broker: null, poNumber: null, origin: null, destination: null });
    expect(text.startsWith("Hello,")).toBe(true);
    expect(text).toContain("Load: AF-1\n");
    expect(text).toContain("? to ?");
  });
});

describe("what is owed on a part-paid invoice", () => {
  it("the invoice less what has come in, in whole cents, never below nothing; no amount stays none", () => {
    expect(owedOf(1000, 400)).toBe(600);
    expect(owedOf(1040.1, 0.1)).toBe(1040);
    expect(owedOf(19.99, 8.2)).toBe(11.79);
    expect(owedOf(500, 520)).toBe(0);
    expect(owedOf(500, null)).toBe(500);
    expect(owedOf(null, 100)).toBeNull();
  });
});

describe("the amount typed for a payment", () => {
  it("blank means what is owed; dollars and cents are read as typed", () => {
    expect(typedPayment("")).toEqual({ ok: true, amount: undefined });
    expect(typedPayment(" 1,250.50 ")).toEqual({ ok: true, amount: 1250.5 });
    expect(typedPayment("$980")).toEqual({ ok: true, amount: 980 });
  });
  it("anything else is refused, not read as a number", () => {
    for (const bad of ["0x10", "1e3", "12.345", "-50", "abc", "Infinity"]) expect(typedPayment(bad).ok).toBe(false);
  });
});

describe("one payment shared oldest due first", () => {
  it("fills each invoice before the next, and a shortfall lands on the newest", () => {
    expect(splitOldestFirst(250000, [100000, 80000, 120000])).toEqual({ shares: [100000, 80000, 70000], left: 0 });
  });
  it("says what no invoice could take", () => {
    expect(splitOldestFirst(200000, [100000, 50000])).toEqual({ shares: [100000, 50000], left: 50000 });
    expect(splitOldestFirst(0, [100000])).toEqual({ shares: [0], left: 0 });
  });
});

describe("the same freight billed twice, and who chases a factored invoice", () => {
  it("cautions, never blocks, naming the invoice that already carries the number", () => {
    const r = invoiceReadiness(ready({ alreadyBilled: { what: "rate con", value: "RC-778", invoiceNumber: "INV-AF-0", loadNumber: "AF-0" } }));
    expect(r.blockers).toEqual([]);
    expect(r.cautions).toEqual(["Rate con RC-778 is already on INV-AF-0 (load AF-0) for this customer. Check this is not the same freight billed twice."]);
  });
  it("a factor collects what it was asked for, sent or advanced on", () => {
    expect(["none", "requested", "submitted", "funded", "rejected", "paid"].map(factorCollects)).toEqual([false, true, true, true, false, false]);
  });
});
