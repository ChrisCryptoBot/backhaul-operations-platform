import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { noticeOfAssignment } from "@/lib/invoice-pdf";
import { factoringNotice, invoicePdfData } from "@/server/tl/invoice-pdf";
import { getInvoice, invoiceLoad, issueCreditMemo, markLoadPaid, MAX_PAYMENT, undoPaid, voidCreditMemo } from "@/server/tl/invoicing";

/**
 * Invoices Phase A (money safety): a factored invoice's sheet and PDF name the factor and its remit-to, never the carrier; a payment or credit taken back leaves everything it said in
 * the audit entry; one cap on a payment. A workspace of its own.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "ia-w";
const NOW = new Date("2026-11-20T18:00:00Z");
const form = (number: string) => ({ number, terms: "30", detention: false, lumper: "", layover: "", otherLabel: "", other: "" });

describe.skipIf(!run)("invoices Phase A: money safety", () => {
  const ids: Record<string, string> = {};

  const clean = async () => {
    await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
    await prisma.invoice.deleteMany({ where: { workspaceId: W, kind: "credit_memo" } });
    await prisma.workspace.deleteMany({ where: { id: W } });
  };
  beforeAll(async () => {
    await clean();
    await prisma.workspace.create({ data: { id: W, name: "IA Fleet LLC", plan: "enterprise", remitTo: "IA Fleet LLC, PO Box 1, Dallas, TX" } as never });
    for (const key of ["F", "U", "C"]) {
      const l = await prisma.load.create({ data: { workspaceId: W, loadNumber: `IA-${key}`, brokerName: "IA Customer", brokerEmail: "ap@ia.invalid", originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 200, status: "completed", completedAt: new Date("2026-11-18T18:00:00Z"), quotedRevenue: 1000, podNote: "Signed" } as never });
      ids[key] = l.id;
      const out = await invoiceLoad(l.id, { form: form(`IA-INV-${key}`) }, new Date("2026-11-19T18:00:00Z"), W, null);
      expect(out.ok).toBe(true);
    }
  });
  afterAll(clean);

  test("a factored invoice: the sheet and the PDF carry the factor's notice and remit-to, not the carrier's", async () => {
    await prisma.factoringTerms.create({ data: { workspaceId: W, factorName: "IA Factor Co", remitName: "IA Factor Co", remitAddress: "PO Box 610028\nDallas, TX" } });
    await prisma.invoice.updateMany({ where: { workspaceId: W, number: "IA-INV-F" }, data: { factoringStatus: "requested", factoringReferenceId: "IAF-1" } });
    const inv = await getInvoice(ids.F!, W, null);
    expect(inv?.factoringStatus).toBe("requested");
    const notice = await factoringNotice(inv!.factoringStatus, inv!.factoringReference, W);
    expect(notice).toMatchObject({ factor: "IA Factor Co", reference: "IAF-1" });
    expect(notice!.remitTo).toContain("PO Box 610028");
    const words = noticeOfAssignment(notice!, inv!.invoiceNumber);
    expect(words).toContain("payable only to IA Factor Co (reference IAF-1)");
    expect(words).not.toContain("IA Fleet LLC");
    // The PDF reads the same notice.
    const pdf = await invoicePdfData(ids.F!, W, null);
    expect(pdf?.factoring).toEqual(notice);
    // A request the factor turned down is as if it was never made: the carrier's own remit-to again.
    await prisma.invoice.updateMany({ where: { workspaceId: W, number: "IA-INV-F" }, data: { factoringStatus: "rejected" } });
    const back = await getInvoice(ids.F!, W, null);
    expect(await factoringNotice(back!.factoringStatus, back!.factoringReference, W)).toBeNull();
  });

  test("a payment taken back keeps its reference, payer, method and day in the audit entry", async () => {
    const paid = await markLoadPaid(ids.U!, NOW, { amount: 400, paidOn: "2026-11-20", method: "check", reference: "CHK 1042", payer: "RTS Financial" }, W, null);
    expect(paid.ok).toBe(true);
    const undone = await undoPaid(ids.U!, "Check bounced", NOW, W, null);
    expect(undone.ok).toBe(true);
    const e = await prisma.auditEvent.findFirst({ where: { workspaceId: W, loadId: ids.U!, action: "payment_undone" }, orderBy: { createdAt: "desc" } });
    expect(e?.before).toMatchObject({ "Payment taken back": "$400.00", "It came in on": "2026-11-20", Method: "Check", Reference: "CHK 1042", Payer: "RTS Financial", "Recorded from": "Typed on the desk" });
    expect(await prisma.invoicePayment.count({ where: { workspaceId: W, reference: "CHK 1042" } })).toBe(0);
  });

  test("a credit memo taken back keeps the reason it was given in the audit entry", async () => {
    const credit = await issueCreditMemo(ids.C!, { amount: 50, reason: "Late delivery discount" }, NOW, W, null);
    expect(credit.ok).toBe(true);
    const memo = await prisma.invoice.findFirstOrThrow({ where: { workspaceId: W, kind: "credit_memo" } });
    expect((await voidCreditMemo(memo.id, "Issued in error", NOW, W, null)).ok).toBe(true);
    const e = await prisma.auditEvent.findFirst({ where: { workspaceId: W, action: "credit_memo_voided" }, orderBy: { createdAt: "desc" } });
    expect(e?.before).toMatchObject({ "Credit memo": memo.number, "Payment taken back": "$50.00", Method: "Credit", Note: "Late delivery discount" });
  });

  test("one cap on a payment", async () => {
    const tooMuch = await markLoadPaid(ids.U!, NOW, { amount: MAX_PAYMENT + 1 }, W, null);
    expect(tooMuch.ok).toBe(false);
    expect(tooMuch.error).toContain("1,000,000");
  });
});
