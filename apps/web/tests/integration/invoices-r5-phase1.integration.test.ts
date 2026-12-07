import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { getInvoice, invoiceInScope, invoiceLoad, voidInvoice, invoiceLoads, issueSupplemental, markLoadPaid, payInvoiceRecord, undoPaid, undoSupplementalPayment } from "@/server/tl/invoicing";
import { applyFactoringUpdate, factorInvoice, getFactoringView, recordChargeback } from "@/server/partners/factoring";
import { cancelFactoringBatch, retryFactoringBatch } from "@/server/partners/factoring-batch";
import { invoicePdfData } from "@/server/tl/invoice-pdf";
import { listInvoiceRows, listOpenSupplementals } from "@/server/tl/queries";
import { journalFile, LEDGER_LIMITED } from "@/server/partners/accounting";
import { syncAccounting } from "@/server/partners/qbo-sync";
import { importFactorStatus } from "@/server/partners/factor-status-import";
import { saveFactoringTerms } from "@/server/partners/factoring-terms";

/**
 * Invoices review, row 5, Phase 1 (plan hazy-skipping-quilt): money lands on the invoice it names and never above it.
 *   1.2 an overpayment is refused until the extra is named, then billed as a supplemental of the root invoice and paid with it; the invoice takes only what it is owed, so no invoice is
 *       ever "paid over" (Data health's payments_over_total). Refused while a factor has the invoice, on an imported invoice with no record, and from a factor's file (check and apply).
 *       Taking back the payment takes back the supplemental with it; the supplemental's own payment cannot be taken back alone.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run invoices-r5
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "ir5-p1";
const NOW = new Date("2026-11-20T18:00:00Z");
const later = (h: number) => new Date(NOW.getTime() + h * 3_600_000);
const FORM = { terms: "30", detention: false, lumper: "", layover: "", otherLabel: "", other: "" };
const TERMS = { transport: "api" as const, batchDestination: "", factorName: "Apex Capital", remitName: "", remitAddress: "", lockboxBank: "", routingNumber: "", accountNumber: "", noaText: "", advancePct: "90", feePct: "2.5" };

const overPaid = () => prisma.$queryRaw<Array<{ n: bigint }>>`select count(*)::bigint as n from invoices where workspace_id = ${W} and status <> 'void' and paid_total > total`.then((r) => Number(r[0]!.n));
const rec = (number: string) => prisma.invoice.findFirstOrThrow({ where: { workspaceId: W, number } });

describe.skipIf(!run)("Invoices review Phase 1.2: an overpayment is billed as a supplemental or refused", () => {
  const loads: Record<string, string> = {};
  const clean = async () => {
    await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
    await prisma.workspace.deleteMany({ where: { id: W } });
  };
  beforeAll(async () => {
    await clean();
    await prisma.workspace.create({ data: { id: W, name: "IR5 Phase 1", plan: "enterprise", timezone: "America/Chicago" } as never });
    expect(await saveFactoringTerms(TERMS, "test", NOW, W)).toMatchObject({ ok: true });
    const make = async (n: string, rate: number, over: Record<string, unknown> = {}) => {
      loads[n] = (await prisma.load.create({ data: { workspaceId: W, loadNumber: `IR5-${n}`, brokerName: "IR5 Customer", originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 200, status: "completed", completedAt: NOW, quotedRevenue: rate, podNote: "Signed", ...over } as never })).id;
    };
    for (const [n, rate] of [["A", 1250], ["B", 900], ["C1", 600], ["C2", 400], ["F", 1000], ["T", 700], ["X", 800]] as const) await make(n, rate);
    for (const n of ["A", "B", "F", "T", "X"]) expect(await invoiceLoad(loads[n]!, { form: { ...FORM, number: `IR5-INV-${n}` } }, NOW, W, null)).toMatchObject({ ok: true });
    expect(await invoiceLoads([loads.C1!, loads.C2!], { number: "IR5-INV-C", terms: "30" }, NOW, W, null)).toMatchObject({ ok: true });
    // An imported invoice the desk has no record of (the importer never wrote one): a load that says invoiced, and nothing else.
    await make("I", 500, { paymentStatus: "invoiced", invoiceNumber: "IR5-IMP-1", invoicedAt: NOW, invoicedAmount: 500 });
  });
  afterAll(clean);

  test("one load: refused until named, then the invoice takes $1,250 and the $50 is IR5-INV-A-S1, paid; undo takes both back", async () => {
    expect(await markLoadPaid(loads.A!, later(1), { amount: 1300 }, W, null)).toMatchObject({ ok: false, needsOver: true, over: 50 });
    expect(await markLoadPaid(loads.A!, later(1), { amount: 1300, over: { label: " " } }, W, null)).toMatchObject({ ok: false, needsOver: true });
    expect(await markLoadPaid(loads.A!, later(1), { amount: 1300, method: "check", reference: "CHK-77", over: { label: "Detention paid by the customer" } }, W, null)).toEqual({ ok: true, difference: 50, supplemental: "IR5-INV-A-S1" });
    const [a, s1, load] = await Promise.all([rec("IR5-INV-A"), rec("IR5-INV-A-S1"), prisma.load.findUniqueOrThrow({ where: { id: loads.A! } })]);
    expect([a.status, Number(a.paidTotal), Number(a.total)]).toEqual(["paid", 1250, 1250]);
    expect([s1.status, Number(s1.paidTotal), Number(s1.total), s1.supplementOfId]).toEqual(["paid", 50, 50, a.id]);
    expect([load.paymentStatus, Number(load.paidAmount)]).toEqual(["paid", 1250]);
    const [pa, ps] = await Promise.all([prisma.invoicePayment.findFirstOrThrow({ where: { invoiceId: a.id } }), prisma.invoicePayment.findFirstOrThrow({ where: { invoiceId: s1.id } })]);
    expect([Number(pa.amount), Number(ps.amount), ps.reference, ps.externalId]).toEqual([1250, 50, "CHK-77", `over-of:${pa.id}`]);
    expect((await prisma.invoiceLine.findMany({ where: { invoiceId: s1.id } })).map((l) => [l.label, Number(l.amount), l.loadId])).toEqual([["Detention paid by the customer", 50, loads.A!]]);
    expect(await overPaid()).toBe(0);

    // The supplemental's payment is not taken back alone: it goes with the payment it came in with.
    expect(await undoSupplementalPayment(s1.id, "Bounced", later(2), W, null)).toMatchObject({ ok: false, error: expect.stringContaining("Take that payment back instead") });
    expect(await undoPaid(loads.A!, "The check bounced", later(2), W, null)).toEqual({ ok: true });
    const [a2, s12] = await Promise.all([rec("IR5-INV-A"), rec("IR5-INV-A-S1")]);
    expect([a2.status, Number(a2.paidTotal), s12.status, Number(s12.paidTotal), s12.voidReason]).toEqual(["open", 0, "void", 0, "The check bounced"]);
    const undone = await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "payment_undone", loadId: loads.A! } });
    expect(undone.summary).toContain("IR5-INV-A-S1, billed from its extra, voided with it");
    expect(undone.after).toMatchObject({ "Also voided": "IR5-INV-A-S1" });
    const voided = await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "supplemental_voided" } });
    // The link is the desk's own: never shown as a partner's id.
    expect(voided.before).not.toHaveProperty("Partner id");
    expect(voided.before).toMatchObject({ "Came in with": expect.any(String), Reference: "CHK-77" });
  });

  test("a supplemental paid over bills the extra on the root invoice (S2), and undoing it voids S2", async () => {
    const b = await rec("IR5-INV-B");
    const s1 = await issueSupplemental(b.id, [{ kind: "detention", label: "Detention", amount: 100 }], {}, later(3), W, null);
    expect(s1).toMatchObject({ ok: true, number: "IR5-INV-B-S1" });
    const s1Id = (s1 as { id: string }).id;
    expect(await payInvoiceRecord(s1Id, later(4), { amount: 130 }, W, null)).toMatchObject({ ok: false, needsOver: true, over: 30 });
    expect(await payInvoiceRecord(s1Id, later(4), { amount: 130, over: { label: "Extra stop paid" } }, W, null)).toEqual({ ok: true, difference: 30, supplemental: "IR5-INV-B-S2" });
    const s2 = await rec("IR5-INV-B-S2");
    expect([s2.supplementOfId, s2.status, Number(s2.total)]).toEqual([b.id, "paid", 30]);
    expect(Number((await rec("IR5-INV-B-S1")).paidTotal)).toBe(100);
    expect(await overPaid()).toBe(0);
    expect(await undoSupplementalPayment(s1Id, "Entered on the wrong invoice", later(5), W, null)).toEqual({ ok: true });
    expect([(await rec("IR5-INV-B-S1")).status, (await rec("IR5-INV-B-S2")).status]).toEqual(["open", "void"]);
  });

  test("an invoice of several loads: the extra goes on a supplemental, each load shows its share only", async () => {
    expect(await markLoadPaid(loads.C1!, later(6), { amount: 1100, over: { label: "Fuel adjustment paid" } }, W, null)).toEqual({ ok: true, difference: 100, supplemental: "IR5-INV-C-S1" });
    const [c, l1, l2] = await Promise.all([rec("IR5-INV-C"), prisma.load.findUniqueOrThrow({ where: { id: loads.C1! } }), prisma.load.findUniqueOrThrow({ where: { id: loads.C2! } })]);
    expect([c.status, Number(c.paidTotal), Number(l1.paidAmount), Number(l2.paidAmount)]).toEqual(["paid", 1000, 600, 400]);
    expect(await overPaid()).toBe(0);
    expect(await undoPaid(loads.C2!, "Wrong customer's check", later(7), W, null)).toEqual({ ok: true });
    expect([(await rec("IR5-INV-C")).status, (await rec("IR5-INV-C-S1")).status]).toEqual(["open", "void"]);
  });

  test("refused while factored, on an import with no record, and when the supplemental has changed since", async () => {
    const f = await rec("IR5-INV-F");
    await prisma.invoice.update({ where: { id: f.id }, data: { factoringStatus: "submitted" } });
    await prisma.load.update({ where: { id: loads.F! }, data: { factoringStatus: "submitted" } });
    expect(await markLoadPaid(loads.F!, later(8), { amount: 1100, over: { label: "Extra" } }, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("settled with the factor") });
    expect(await markLoadPaid(loads.I!, later(8), { amount: 550, over: { label: "Extra" } }, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("no invoice record") });
    expect(Number((await prisma.load.findUniqueOrThrow({ where: { id: loads.I! } })).paidAmount ?? 0)).toBe(0);

    // A supplemental from an overpayment that has since changed (here a second payment row): the parent's payment is not taken back, and nothing moves.
    expect(await markLoadPaid(loads.T!, later(9), { amount: 750, over: { label: "Tip" } }, W, null)).toMatchObject({ ok: true, supplemental: "IR5-INV-T-S1" });
    const s = await rec("IR5-INV-T-S1");
    await prisma.invoicePayment.create({ data: { workspaceId: W, invoiceId: s.id, amount: 1, paidAt: later(9), source: "desk" } });
    expect(await undoPaid(loads.T!, "Bounced", later(10), W, null)).toMatchObject({ ok: false, error: expect.stringContaining("IR5-INV-T-S1 was billed from this payment's extra") });
    expect((await rec("IR5-INV-T")).status).toBe("paid");
  });

  test("a factor's file: a paid line above what is owed is an error in the check and in applying; a line naming a supplemental says why", async () => {
    const x = await rec("IR5-INV-X");
    await prisma.invoice.update({ where: { id: x.id }, data: { factoringStatus: "funded" } });
    await prisma.load.update({ where: { id: loads.X! }, data: { factoringStatus: "funded" } });
    const file = ["Invoice,Reference,Status,Amount,Reason", "IR5-INV-X,,Paid,900,", "IR5-INV-B-S1,,Paid,100,"].join("\n");
    const check = await importFactorStatus(file, { apply: false }, later(11), W);
    expect(check).toMatchObject({ ok: true });
    if (!check.ok) return;
    expect(check.rows.map((r) => [r.invoice, r.action])).toEqual([["IR5-INV-X", "error"], ["IR5-INV-B-S1", "error"]]);
    expect(check.rows[0]!.detail).toContain("only $800.00 is owed");
    expect(check.rows[1]!.detail).toContain("is a supplemental invoice");
    const applied = await importFactorStatus(file, { apply: true }, later(11), W);
    expect(applied).toMatchObject({ ok: true, counts: { apply: 0, error: 2 } });
    expect((await rec("IR5-INV-X")).status).toBe("open");
  });
});

/**
 * 1.4 (R3): an invoice is someone's only when every load on it is within their terminals. A Fort Worth-only member reaches nothing of a Dallas invoice (factoring, chargeback, batch, the
 * factor's file), nobody limited reaches an invoice that mixes terminals (sheet, PDF, factoring view), and the lists show it without a link. Someone who works every terminal reaches all.
 */
describe.skipIf(!run)("Invoices review Phase 1.4: an invoice is reached only by someone who reaches every load on it", () => {
  const W2 = "ir5-p14";
  const loads: Record<string, string> = {};
  const rec2 = (number: string) => prisma.invoice.findFirstOrThrow({ where: { workspaceId: W2, number } });
  const clean = async () => {
    await prisma.auditEvent.deleteMany({ where: { workspaceId: W2 } });
    await prisma.workspace.deleteMany({ where: { id: W2 } });
  };
  beforeAll(async () => {
    await clean();
    await prisma.workspace.create({ data: { id: W2, name: "IR5 Phase 1.4", plan: "enterprise", timezone: "America/Chicago" } as never });
    expect(await saveFactoringTerms(TERMS, "test", NOW, W2)).toMatchObject({ ok: true });
    const truck = { Dallas: "", "Fort Worth": "" };
    for (const t of Object.keys(truck) as Array<keyof typeof truck>) truck[t] = (await prisma.vehicle.create({ data: { workspaceId: W2, name: `IR5 ${t} Truck`, terminal: t } })).id;
    const make = async (n: string, t: keyof typeof truck, rate: number) => {
      loads[n] = (await prisma.load.create({ data: { workspaceId: W2, loadNumber: `IR5T-${n}`, brokerName: "IR5 Fence Customer", originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 200, status: "completed", completedAt: NOW, quotedRevenue: rate, podNote: "Signed", vehicleId: truck[t] } as never })).id;
    };
    await make("D", "Dallas", 1000);
    await make("FW", "Fort Worth", 900);
    await make("M1", "Dallas", 600);
    await make("M2", "Fort Worth", 400);
    expect(await invoiceLoad(loads.D!, { form: { ...FORM, number: "IR5T-INV-D" } }, NOW, W2, null)).toMatchObject({ ok: true });
    expect(await invoiceLoad(loads.FW!, { form: { ...FORM, number: "IR5T-INV-FW" } }, NOW, W2, null)).toMatchObject({ ok: true });
    expect(await invoiceLoads([loads.M1!, loads.M2!], { number: "IR5T-INV-M", terms: "30" }, NOW, W2, null)).toMatchObject({ ok: true });
    expect(await issueSupplemental((await rec2("IR5T-INV-M")).id, [{ kind: "detention", label: "Detention", amount: 75 }], {}, later(1), W2, null)).toMatchObject({ ok: true, number: "IR5T-INV-M-S1" });
  });
  afterAll(clean);

  test("factoring on a Dallas invoice: a Fort Worth-only member is told it does not exist; Dallas and an unlimited person reach it", async () => {
    const d = await rec2("IR5T-INV-D");
    expect(await getFactoringView(loads.D!, W2, "Fort Worth")).toBeNull();
    expect(await getFactoringView(loads.D!, W2, "Dallas")).not.toBeNull();
    expect(await factorInvoice(loads.D!, { sendAnyway: true }, later(2), W2, "Fort Worth")).toMatchObject({ ok: false });
    expect((await rec2("IR5T-INV-D")).factoringStatus).toBe("none");

    // With the factor and funded: the status update and the chargeback are the Dallas side's only.
    await prisma.invoice.update({ where: { id: d.id }, data: { factoringStatus: "submitted" } });
    await prisma.load.update({ where: { id: loads.D! }, data: { factoringStatus: "submitted" } });
    expect(await applyFactoringUpdate(loads.D!, "funded", "APX-1", later(3), W2, "Fort Worth")).toBe(false);
    expect((await rec2("IR5T-INV-D")).factoringStatus).toBe("submitted");
    expect(await applyFactoringUpdate(loads.D!, "funded", "APX-1", later(3), W2, "Dallas")).toBe(true);
    expect((await rec2("IR5T-INV-D")).factoringStatus).toBe("funded");
    expect(await recordChargeback(loads.D!, "Customer disputed", later(4), W2, undefined, "Fort Worth")).toEqual({ ok: false, error: "That invoice does not exist." });
    expect((await rec2("IR5T-INV-D")).factoringStatus).toBe("funded");
    expect(await recordChargeback(loads.D!, "Customer disputed", later(4), W2, undefined, null)).toMatchObject({ ok: true });
    expect((await rec2("IR5T-INV-D")).factoringStatus).toBe("rejected");
  });

  test("a failed batch of a Dallas invoice: a Fort Worth-only member can neither retry nor cancel it", async () => {
    const d = await rec2("IR5T-INV-D");
    const batch = await prisma.factoringBatch.create({ data: { workspaceId: W2, number: "IR5T-B1", status: "failed", method: "email", destination: "factor@ir5.test", invoiceCount: 1, total: 1000, invoices: { create: [{ invoiceId: d.id }] } } });
    expect(await retryFactoringBatch(batch.id, later(5), W2, "Fort Worth")).toEqual({ ok: false, error: "That batch does not exist." });
    expect(await cancelFactoringBatch(batch.id, "Wrong factor", later(5), W2, "Fort Worth")).toEqual({ ok: false, error: "That batch does not exist." });
    expect((await prisma.factoringBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("failed");
    expect(await cancelFactoringBatch(batch.id, "Wrong factor", later(5), W2, "Dallas")).toEqual({ ok: true });
  });

  test("a factor's file names a Fort Worth invoice: for a Dallas-only member it is not found, and nothing is applied", async () => {
    const fw = await rec2("IR5T-INV-FW");
    await prisma.invoice.update({ where: { id: fw.id }, data: { factoringStatus: "submitted" } });
    await prisma.load.update({ where: { id: loads.FW! }, data: { factoringStatus: "submitted" } });
    const file = ["Invoice,Reference,Status,Amount,Reason", "IR5T-INV-FW,,Funded,,"].join("\n");
    const limited = await importFactorStatus(file, { apply: true }, later(6), W2, "Dallas");
    expect(limited).toMatchObject({ ok: true, counts: { apply: 0 } });
    if (limited.ok) expect(limited.rows.map((r) => r.action)).toEqual(["error"]);
    expect((await rec2("IR5T-INV-FW")).factoringStatus).toBe("submitted");
    const all = await importFactorStatus(file, { apply: false }, later(6), W2, null);
    if (all.ok) expect(all.rows.map((r) => r.action)).not.toContain("error");
  });

  test("an invoice of a Dallas and a Fort Worth load: no limited person opens its sheet, PDF or factoring view; an unlimited person does", async () => {
    for (const t of ["Dallas", "Fort Worth"]) {
      expect(await getInvoice(loads.M1!, W2, t)).toBeNull();
      expect(await getInvoice(loads.M2!, W2, t)).toBeNull();
      expect(await invoicePdfData(loads.M1!, W2, t)).toBeNull();
      expect(await invoicePdfData((await rec2("IR5T-INV-M-S1")).id, W2, t)).toBeNull();
      expect(await getFactoringView(loads.M1!, W2, t)).toBeNull();
    }
    expect(await getInvoice(loads.M1!, W2, null)).not.toBeNull();
    expect(await invoicePdfData(loads.M1!, W2, null)).not.toBeNull();
    // The single-invoice screens pass the person's own limit (none), not the header's terminal: a Fort Worth invoice opens for an admin whatever the header says.
    expect(await getInvoice(loads.FW!, W2, null)).not.toBeNull();
    expect(await invoicePdfData(loads.FW!, W2, null)).not.toBeNull();
  });

  test("an invoice with no load to judge it by is reached only by someone who works every terminal", async () => {
    const bare = await prisma.invoice.create({ data: { workspaceId: W2, number: "IR5T-BARE", issuedAt: NOW, total: 10 } });
    expect(await invoiceInScope(bare.id, W2, "Dallas")).toBe(false);
    expect(await invoiceInScope(bare.id, W2, null)).toBe(true);
  });

  test("1.8: the journal and the QuickBooks sync are the whole company's: anyone limited to some terminals is refused before anything is read or sent", async () => {
    expect(await journalFile({}, W2, "Dallas")).toEqual({ ok: false, error: LEDGER_LIMITED, problems: [], unmapped: [] });
    expect(await journalFile({}, W2, ["Dallas", "Fort Worth"])).toMatchObject({ ok: false, error: LEDGER_LIMITED });
    expect(await journalFile({}, W2, null)).not.toMatchObject({ error: LEDGER_LIMITED });
    expect(await syncAccounting({ allowed: "Dallas" }, later(7), W2)).toEqual({ ok: false, error: LEDGER_LIMITED, problems: [], unmapped: [] });
    // Unlimited: it goes on to the sign-in check (this fleet never signed in to QuickBooks), not the terminal refusal.
    expect(await syncAccounting({ allowed: null }, later(7), W2)).not.toMatchObject({ error: LEDGER_LIMITED });
  });

  test("1.5: the sheet, the PDF and the Out list's chase all go to the customer's accounts payable, not the rate con's contact", async () => {
    const cust = await prisma.customer.create({ data: { workspaceId: W2, name: "IR5 AP Customer", kind: "broker", apEmail: "ap@ir5.test", apPhone: "214-555-0199" } });
    const id = (await prisma.load.create({ data: { workspaceId: W2, loadNumber: "IR5T-AP", brokerName: "IR5 AP Customer", customerId: cust.id, brokerEmail: "dispatch@ir5.test", brokerPhone: "214-555-0100", originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 200, status: "completed", completedAt: NOW, quotedRevenue: 800, podNote: "Signed" } as never })).id;
    expect(await invoiceLoad(id, { form: { ...FORM, number: "IR5T-INV-AP" } }, NOW, W2, null)).toMatchObject({ ok: true });
    const sheet = await getInvoice(id, W2, null);
    expect(sheet?.billTo).toMatchObject({ name: "IR5 AP Customer", email: "ap@ir5.test", phone: "214-555-0199" });
    expect((await invoicePdfData(id, W2, null))?.billTo).toMatchObject({ email: "ap@ir5.test", phone: "214-555-0199" });
    const row = (await listInvoiceRows(W2, { scope: "out", allowed: null })).find((r) => r.invoiceNumber === "IR5T-INV-AP");
    expect([row?.brokerEmail, row?.brokerPhone]).toEqual(["ap@ir5.test", "214-555-0199"]);
  });

  test("1.6: a void invoice's PDF data says Void with the reason it was taken back", async () => {
    const id = (await prisma.load.create({ data: { workspaceId: W2, loadNumber: "IR5T-V", brokerName: "IR5 Fence Customer", originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 200, status: "completed", completedAt: NOW, quotedRevenue: 500, podNote: "Signed" } as never })).id;
    expect(await invoiceLoad(id, { form: { ...FORM, number: "IR5T-INV-V" } }, NOW, W2, null)).toMatchObject({ ok: true });
    const v = await rec2("IR5T-INV-V");
    expect(await voidInvoice(id, "Billed the wrong customer", later(8), W2, null)).toMatchObject({ ok: true });
    const pdf = await invoicePdfData(v.id, W2, null);
    expect([pdf?.status, pdf?.voidReason]).toEqual(["Void", "Billed the wrong customer"]);
  });

  test("the lists: the mixed invoice and its supplemental are 'shared with another terminal' for a Dallas-only member, not for an unlimited one", async () => {
    const out = (allowed: string | null) => listInvoiceRows(W2, { scope: "out", terminal: "Dallas", allowed });
    const byNumber = (rows: Awaited<ReturnType<typeof out>>) => Object.fromEntries(rows.map((r) => [r.invoiceNumber, r.sharedOutside]));
    expect(byNumber(await out("Dallas"))).toMatchObject({ "IR5T-INV-M": true });
    expect(byNumber(await out(null))).toMatchObject({ "IR5T-INV-M": false });
    const supps = async (allowed: string | null) => Object.fromEntries((await listOpenSupplementals(W2, { terminal: "Dallas", allowed })).rows.map((r) => [r.number, r.sharedOutside]));
    expect(await supps("Dallas")).toEqual({ "IR5T-INV-M-S1": true });
    expect(await supps(null)).toEqual({ "IR5T-INV-M-S1": false });
  });
});
