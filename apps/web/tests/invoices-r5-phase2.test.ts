import { describe, expect, test } from "vitest";
import { blockersAfterPodOverride, emailList, invoiceEmailText, invoiceReadiness, isSentVia, POD_REQUIRED_BLOCKER, SENT_VIA_LABEL, SENT_VIAS, type ReadinessLoad } from "@/lib/invoicing";
import { daysAgoWords } from "@/lib/overdue";
import { deriveAlerts, type AlertLoad } from "@/lib/alerts";
import { checkLoadRows, autoMap, paymentOf, LOAD_FIELDS } from "@/lib/load-import";
import { emailRefusalText, refusalText, SPEND } from "@/lib/spend";
import { invoiceEmailSetup } from "@/server/tl/invoice-email";
import { importInvoiceNumber } from "@/server/tl/load-import";

/**
 * Invoices review, row 5, Phase 2 (plan hazy-skipping-quilt), the pure parts: the POD rule (2.1), how it was sent (2.2), the email's words and setup (2.3), the age of what is waiting
 * to be invoiced on the desk's calendar (2.4), and the import's invoice numbers (2.5). The database half is tests/integration/invoices-r5-phase2.integration.test.ts.
 */
const ready = (over: Partial<ReadinessLoad> = {}): ReadinessLoad => ({
  status: "completed",
  brokerName: "Acme",
  loadNumber: "L-1",
  brokerEmail: "ap@acme.test",
  brokerPhone: null,
  closedWithoutPod: false,
  podNote: "Signed",
  quotedRevenue: 1000,
  ...over
});

describe("2.1 invoice only with the POD", () => {
  test("off: a missing POD is a caution; on: it is a blocker, and only it is lifted by a reason", () => {
    const off = invoiceReadiness(ready({ podNote: null, podStopsMissing: 1 }));
    expect(off.blockers).toEqual([]);
    expect(off.cautions.join(" ")).toMatch(/proof of delivery/i);
    const on = invoiceReadiness(ready({ podNote: null, podStopsMissing: 1, podRequired: true }));
    expect(on.blockers).toEqual([POD_REQUIRED_BLOCKER]);
    expect(blockersAfterPodOverride(on.blockers, true)).toEqual([]);
    expect(blockersAfterPodOverride(on.blockers, false)).toEqual([POD_REQUIRED_BLOCKER]);
    // Another blocker is never lifted with it.
    const both = invoiceReadiness(ready({ podNote: null, podStopsMissing: 1, podRequired: true, brokerName: null }));
    expect(blockersAfterPodOverride(both.blockers, true)).toHaveLength(1);
    expect(blockersAfterPodOverride(both.blockers, true)[0]).not.toBe(POD_REQUIRED_BLOCKER);
  });

  test("on: a POD on file passes, closed without one blocks, and a TONU never needs one", () => {
    expect(invoiceReadiness(ready({ podRequired: true, podStopsMissing: 0 })).blockers).toEqual([]);
    expect(invoiceReadiness(ready({ podRequired: true, closedWithoutPod: true })).blockers).toEqual([POD_REQUIRED_BLOCKER]);
    expect(invoiceReadiness(ready({ podRequired: true, status: "tonu", podNote: null, closedWithoutPod: true })).blockers).toEqual([]);
  });
});

describe("2.2 how it was sent", () => {
  test("every way has a label, and a factor's is one of them", () => {
    for (const v of SENT_VIAS) expect(SENT_VIA_LABEL[v]).toBeTruthy();
    expect(isSentVia("factor")).toBe(true);
    expect(isSentVia("fax")).toBe(false);
    expect(isSentVia(null)).toBe(false);
  });
});

describe("2.3 the invoice email", () => {
  test("addresses: commas or semicolons, five at most, anything else is said", () => {
    expect(emailList("ap@a.test; billing@a.test , ap@a.test")).toEqual({ list: ["ap@a.test", "billing@a.test"], bad: false });
    expect(emailList("ap@a.test, not an address").bad).toBe(true);
    expect(emailList("a@x.test,b@x.test,c@x.test,d@x.test,e@x.test,f@x.test").bad).toBe(true);
    expect(emailList("")).toEqual({ list: [], bad: false });
    expect(emailList(undefined)).toEqual({ list: [], bad: false });
  });

  test("the words: number, load, amount, due; the packet line only with the packet; a factored one says who to pay", () => {
    const base = { company: "Lone Star Freight", phone: "(214) 555-0100", number: "INV-1042", loadNumbers: ["1042"], poNumber: "PO-9", amount: 2330, due: new Date("2026-12-31T18:00:00Z"), withPacket: false, factor: null };
    const plain = invoiceEmailText(base);
    expect(plain.subject).toBe("Invoice INV-1042 from Lone Star Freight · Load 1042");
    expect(plain.text).toContain("Attached is invoice INV-1042 for load 1042 (PO PO-9): $2,330.00, due December 31, 2026.");
    expect(plain.text).not.toContain("packet");
    expect(plain.text).not.toContain("assigned");
    expect(plain.text.endsWith("Lone Star Freight\n(214) 555-0100")).toBe(true);
    const packed = invoiceEmailText({ ...base, withPacket: true, message: "  Thanks for the load.  " });
    expect(packed.text).toContain("in the packet");
    expect(packed.text).toContain("\nThanks for the load.\n");
    const factored = invoiceEmailText({ ...base, factor: { name: "Apex Capital", remitTo: "PO Box 1, Fort Worth, TX", noaText: "Notice: this account is assigned." } });
    expect(factored.text).toContain("This invoice is assigned to Apex Capital. Pay Apex Capital at: PO Box 1, Fort Worth, TX, not Lone Star Freight.");
    expect(factored.text).toContain("Notice: this account is assigned.");
    // Several loads: the subject names none, the body all.
    const many = invoiceEmailText({ ...base, loadNumbers: ["1", "2"] });
    expect(many.subject).toBe("Invoice INV-1042 from Lone Star Freight");
    expect(many.text).toContain("for loads 1, 2");
  });

  test("setup: a key and a from address, never NOTIFY_TO_EMAIL; the switch turns it off", () => {
    expect(invoiceEmailSetup({})).toMatchObject({ ok: false, why: expect.stringContaining("no Resend key") });
    expect(invoiceEmailSetup({ RESEND_API_KEY: "re_x", NOTIFY_FROM_EMAIL: "a@b.test", NOTIFY_TO_EMAIL: "c@d.test" })).toMatchObject({ ok: false, why: expect.stringContaining("INVOICE_FROM_EMAIL") });
    expect(invoiceEmailSetup({ RESEND_API_KEY: "re_x", INVOICE_FROM_EMAIL: "billing@lonestar.test" })).toEqual({ ok: true, key: "re_x", from: "billing@lonestar.test" });
    expect(invoiceEmailSetup({ RESEND_API_KEY: "re_x", INVOICE_FROM_EMAIL: "Lone Star <billing@lonestar.test>" })).toMatchObject({ ok: true });
    expect(invoiceEmailSetup({ RESEND_API_KEY: "re_x", INVOICE_FROM_EMAIL: "Lone Star" })).toMatchObject({ ok: false });
    expect(invoiceEmailSetup({ RESEND_API_KEY: "re_x", INVOICE_FROM_EMAIL: "billing@lonestar.test", DESK_SERVICES_OFF: "resend_invoice" })).toMatchObject({ ok: false, why: expect.stringContaining("switched off") });
  });

  test("its ceiling stays under Resend's free plan, and a refusal is its own words, not a lookup's", () => {
    const l = SPEND.resend_invoice.limits;
    expect(l.globalDay!).toBeLessThan(100);
    expect(l.globalMonth!).toBeLessThan(3_000);
    expect(l.workspaceDay!).toBeLessThanOrEqual(l.globalDay!);
    for (const r of ["workspace_day", "global_day", "global_month", "error", "switched_off"] as const) {
      expect(emailRefusalText(r)).not.toMatch(/lookup|type the value/);
      if (r !== "switched_off") expect(emailRefusalText(r)).not.toBe(refusalText(r));
    }
  });
});

describe("2.4 how long it has waited, on the desk's calendar", () => {
  const NOW = new Date("2026-11-20T15:00:00Z"); // 9 am Central
  test("today, yesterday, N days ago: calendar days, not 24-hour blocks", () => {
    expect(daysAgoWords(new Date("2026-11-20T13:00:00Z"), NOW)).toBe("today");
    // 11 pm Central the night before is yesterday, though only 10 hours ago.
    expect(daysAgoWords(new Date("2026-11-20T05:00:00Z"), NOW)).toBe("yesterday");
    expect(daysAgoWords(new Date("2026-11-14T20:00:00Z"), NOW)).toBe("6 days ago");
    expect(daysAgoWords(new Date("2026-11-21T20:00:00Z"), NOW)).toBe("today");
  });

  test("the Ready to invoice alert says the same age", () => {
    const load: AlertLoad = { id: "l1", loadNumber: "DM-1", status: "completed", paymentStatus: null, invoiceNumber: null, invoicedAt: null, payTermsDays: 30, verdict: "accept", stops: [], assignment: null, completedAt: new Date("2026-11-14T20:00:00Z") };
    const a = deriveAlerts([load], NOW).find((x) => x.code === "READY_TO_INVOICE")!;
    expect(a.message).toBe("Delivered 6 days ago and not invoiced yet.");
    const undated = deriveAlerts([{ ...load, completedAt: null }], NOW).find((x) => x.code === "READY_TO_INVOICE")!;
    expect(undated.message).toBe("Delivered and not invoiced yet.");
  });
});

describe("2.5 invoice numbers in a load import", () => {
  const header = ["Load number", "Pickup city", "Delivery city", "Delivery date", "Loaded miles", "Line haul", "Invoice number", "Invoice date"];
  const row = (n: string, inv: string, date = "2026-10-02") => [n, "Dallas, TX", "Tulsa, OK", "2026-10-01", "250", "900", inv, date];
  const check = (rows: string[][], taken: string[] = [], existing: Array<[string, string]> = []) =>
    checkLoadRows([header, ...rows], autoMap(header), { existing: new Map(existing.map(([n, c]) => [n, new Set([c])])), trucks: new Set(), takenNumbers: new Set(taken) });

  test("the column is matched by its name and kept as written", () => {
    expect(LOAD_FIELDS.find((f) => f.key === "invoiceNumber")).toMatchObject({ label: "Invoice number", required: false });
    expect(autoMap(["Load", "Invoice #"]).invoiceNumber).toBe(1);
    const c = check([row("1", " INV-9001 ")]);
    expect(c.good.map((g) => g.item.invoiceNumber)).toEqual(["INV-9001"]);
  });

  test("a number on a live invoice, or twice in the file, is refused on that row", () => {
    const c = check([row("1", "INV-9001"), row("2", "INV-9002"), row("3", "INV-9002"), row("4", "")], ["INV-9001"]);
    expect(c.good.map((g) => g.item.loadNumber)).toEqual(["2", "4"]);
    expect(c.problems.map((p) => [p.line, p.errors[0]])).toEqual([
      [2, "Invoice number INV-9001 is already on an invoice on the desk."],
      [4, "Invoice number INV-9002 is on line 3 of this file too."]
    ]);
  });

  test("a file loaded twice still reads as already on the desk, not as taken numbers", () => {
    const c = check([row("1", "INV-9001")], ["INV-9001"], [["1", ""]]);
    expect([c.duplicates, c.problemCount]).toEqual([1, 0]);
  });

  test("a number alone means it was invoiced; IMP- and the load number when it has none, the load id when that is taken", () => {
    const c = check([row("7", "INV-7", "")]);
    expect(paymentOf(c.good[0]!.item).status).toBe("invoiced");
    expect(importInvoiceNumber({ invoiceNumber: "INV-7", loadNumber: "7" }, "uuid", new Set())).toBe("INV-7");
    expect(importInvoiceNumber({ invoiceNumber: null, loadNumber: "7" }, "uuid", new Set())).toBe("IMP-7");
    expect(importInvoiceNumber({ invoiceNumber: null, loadNumber: "7" }, "uuid", new Set(["IMP-7"]))).toBe("IMP-uuid");
  });
});
