import { inflateSync } from "node:zlib";
import { PDFDocument } from "pdf-lib";
import { describe, expect, test } from "vitest";
import { buildInvoicePdf, noticeOfAssignment, pdfSafe, usdText, type InvoicePdfData } from "../src/lib/invoice-pdf";

const base: InvoicePdfData = {
  kind: "invoice",
  number: "INV-DM-40010",
  issued: "Nov 12, 2026",
  due: "Dec 12, 2026",
  termsLabel: "Net 30",
  status: "Open",
  issuer: { name: "Demo Fleet LLC", address: "100 Main St, Dallas, TX", mc: "123456", dot: "7654321", phone: "214-555-0100", email: "billing@demo.invalid", remitTo: "Demo Fleet LLC, PO Box 1, Dallas, TX", paymentNote: "ACH preferred." },
  billTo: { name: "Redwood Load Partners", mc: "998877", email: "ap@redwood.invalid", phone: null },
  loads: [{ loadNumber: "DM-40010", po: "PO-15438", origin: "Chicago, IL", destination: "Indianapolis, IN", pickedUp: "Nov 5, 2026", delivered: "Nov 6, 2026", refs: ["PU-40010"], lines: [{ label: "Line haul", amount: 537 }, { label: "Fuel surcharge", amount: 65 }] }],
  invoiceLines: [],
  total: 602,
  received: 0,
  credited: 0,
  balance: 602,
  creditOf: null,
  factoring: null
};

async function textOf(bytes: Uint8Array): Promise<{ pages: number; raw: string }> {
  const doc = await PDFDocument.load(bytes);
  return { pages: doc.getPageCount(), raw: Buffer.from(await PDFDocument.load(bytes).then((d) => d.save({ useObjectStreams: false }))).toString("latin1") };
}

/** The words drawn on every page: the content streams inflated, and each hex string a Tj shows decoded (pdf-lib writes standard-font text as hex). */
async function drawnText(bytes: Uint8Array): Promise<string> {
  const raw = Buffer.from(await PDFDocument.load(bytes).then((d) => d.save({ useObjectStreams: false })));
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const s = raw.indexOf("stream", at, "latin1");
    if (s < 0) break;
    const start = raw[s + 6] === 0x0d ? s + 8 : s + 7;
    const end = raw.indexOf("endstream", start, "latin1");
    if (end < 0) break;
    let body: Buffer = raw.subarray(start, end);
    try {
      body = inflateSync(body);
    } catch {
      // not compressed
    }
    for (const m of body.toString("latin1").matchAll(/<([0-9A-Fa-f]*)>\s*Tj/g)) out.push(Buffer.from(m[1]!, "hex").toString("latin1"));
    at = end + 9;
  }
  return out.join("\n");
}

describe("the invoice PDF (rule H)", () => {
  test("is a real PDF, made in memory, US Letter", async () => {
    const bytes = await buildInvoicePdf(base);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(bytes.slice(0, 5)).toString("latin1")).toBe("%PDF-");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    const { width, height } = doc.getPage(0).getSize();
    expect([width, height]).toEqual([612, 792]);
    expect(doc.getTitle()).toBe("Invoice INV-DM-40010");
  });

  test("characters Helvetica cannot draw never break it", async () => {
    expect(pdfSafe("Chicago, IL → Indianapolis — “rush” · ok…")).toBe('Chicago, IL to Indianapolis - "rush" - ok...');
    expect(pdfSafe("emoji 🚚 gone")).toBe("emoji gone");
    const bytes = await buildInvoicePdf({ ...base, billTo: { ...base.billTo, name: "Ünïcode → Freight 🚚 “Co”" } });
    expect(bytes.length).toBeGreaterThan(500);
  });

  test("an invoice of many loads runs onto more pages, each numbered", async () => {
    const loads = Array.from({ length: 30 }, (_, i) => ({ ...base.loads[0]!, loadNumber: `DM-${41000 + i}` }));
    const bytes = await buildInvoicePdf({ ...base, loads, total: 602 * 30, balance: 602 * 30 });
    expect((await textOf(bytes)).pages).toBeGreaterThan(1);
  });

  test("the notice of assignment prints only when the invoice is factored (rule C)", async () => {
    const plain = await buildInvoicePdf(base);
    const factored = await buildInvoicePdf({ ...base, factoring: { factor: "TriumphPay", reference: "TP-1", remitTo: null } });
    expect(factored.length).toBeGreaterThan(plain.length);
  });

  test("a void invoice reads VOID with its reason, and gives no due date and no remit-to (Invoices review 1.6)", async () => {
    const open = await drawnText(await buildInvoicePdf(base));
    expect(open).toContain("INVOICE");
    expect(open).toContain("REMIT TO");
    expect(open).toContain("Dec 12, 2026");
    expect(open).not.toContain("VOID");
    const voided = await drawnText(await buildInvoicePdf({ ...base, status: "Void", balance: 0, voidReason: "Billed the wrong customer" }));
    expect(voided).toContain("VOID INVOICE");
    expect(voided).toContain("not payable");
    expect(voided).toContain("Billed the wrong customer");
    expect(voided).not.toContain("REMIT TO");
    expect(voided).not.toContain("PO Box 1");
    expect(voided).not.toContain("ACH preferred");
    expect(voided).not.toContain("Dec 12, 2026");
    // Not the factor's either: a void copy is not a request to pay anyone.
    const factored = await drawnText(await buildInvoicePdf({ ...base, status: "Void", balance: 0, voidReason: null, factoring: { factor: "TriumphPay", reference: "TP-1", remitTo: "PO Box 9" } }));
    expect(factored).not.toContain("NOTICE OF ASSIGNMENT");
    expect(factored).not.toContain("PO Box 9");
  });

  test("money reads as dollars and cents, credits negative", () => {
    expect(usdText(1234.5)).toBe("$1,234.50");
    expect(usdText(-200)).toBe("-$200.00");
  });

  test("the notice of assignment names the factor and its remit-to, never the carrier (rule C)", () => {
    const text = noticeOfAssignment({ factor: "Triumph Business Capital", reference: "TBC-77", remitTo: "PO Box 610028, Dallas, TX", noaText: null }, "INV-DM-40010");
    expect(text).toContain("payable only to Triumph Business Capital (reference TBC-77)");
    expect(text).toContain("Remit to: PO Box 610028, Dallas, TX.");
    expect(text).toContain("replaces any earlier copy of invoice INV-DM-40010");
    expect(text).not.toContain("Demo Fleet");
    const noAddress = noticeOfAssignment({ factor: "Triumph Business Capital", reference: null, remitTo: null, noaText: "Pay only the factor." }, "INV-1");
    expect(noAddress).toContain("Pay only the factor.");
    expect(noAddress).toContain("remit-to address is not on file: ask the factor before paying");
  });
});
