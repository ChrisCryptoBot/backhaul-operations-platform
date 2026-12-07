import { PDFDocument } from "pdf-lib";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { TERMS_NOT_ON_FILE } from "@/lib/invoicing";
import { listInvoices, listPayments } from "@/server/api/reads";
import { partnerAdapters } from "@/server/partners/call";
import { connectPartner } from "@/server/partners/connections";
import { factorInvoice } from "@/server/partners/factoring";
import { retryFactoringBatch, sendFactoringBatch } from "@/server/partners/factoring-batch";
import { importFactorStatus } from "@/server/partners/factor-status-import";
import { saveFactoringTerms } from "@/server/partners/factoring-terms";
import { listIssues } from "@/server/partners/issues";
import { agingSummary, clearAgingCache } from "@/server/tl/aging";
import { invoicePdfData } from "@/server/tl/invoice-pdf";
import { ensureInvoiceRecords } from "@/server/tl/invoice-records";
import { getInvoice, invoiceLoad, issueSupplemental, markLoadPaid, payInvoiceById } from "@/server/tl/invoicing";
import { removeFiles, storeFile } from "@/server/tl/message-files";

/**
 * Invoices review (row 5) Phase 5, the server side, on the demo database in a workspace of its own:
 *   - the factor's status file refuses a negative on a paid or funded line, and a funded line's advance is written with the move, in its transaction and one audit entry (finding 14);
 *   - a factoring call that hangs past the partner timeout comes back as no answer and, like a refusal, gives the invoice back and writes nothing (finding 13);
 *   - a batch the factor's server refuses goes on the factoring connection's health: three in a row put it on Partner Issues, one that goes through clears it (finding 13);
 *   - an imported invoice with no terms says "Terms not on the file" on its sheet and PDF, is due on its invoice date, and the aging names it (finding 16);
 *   - the read API gives supplement_of, and a payment's partner id and note, never one of the desk's own ties (finding 17).
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/invoices-r5-phase5.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "ir5-p5";
const NOW = new Date("2026-11-20T18:00:00Z");
const later = (h: number) => new Date(NOW.getTime() + h * 3_600_000);
const KEY = "TRIUMPHPAY_API_KEY";
const FORM = { terms: "30", detention: false, lumper: "", layover: "", otherLabel: "", other: "" };
const TERMS = { transport: "api" as const, batchDestination: "", factorName: "Apex Capital", remitName: "", remitAddress: "", lockboxBank: "", routingNumber: "", accountNumber: "", noaText: "", advancePct: "90", feePct: "2.5" };

async function pdf(): Promise<Buffer> {
  const d = await PDFDocument.create();
  d.addPage([612, 792]);
  return Buffer.from(await d.save());
}

describe.skipIf(!run)("Invoices review Phase 5: partner robustness and the minors, on the server", () => {
  const loads: Record<string, string> = {};
  const keys: string[] = [];
  const originals = { ...partnerAdapters };
  let saved: string | undefined;
  const rec = (number: string) => prisma.invoice.findFirstOrThrow({ where: { workspaceId: W, number } });
  const clean = async () => {
    await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
    await prisma.workspace.deleteMany({ where: { id: W } });
  };

  /** A delivered load invoiced on its own; with `docs`, its rate confirmation and proof of delivery kept as files (what a factor needs). */
  async function invoiced(n: string, rate: number, docs = false) {
    loads[n] = (await prisma.load.create({ data: { workspaceId: W, loadNumber: `P5-${n}`, brokerName: "P5 Customer", brokerEmail: "ap@p5.invalid", originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 200, status: "completed", completedAt: NOW, quotedRevenue: rate, podNote: "Signed" } as never })).id;
    expect(await invoiceLoad(loads[n]!, { form: { ...FORM, number: `P5-INV-${n}` } }, NOW, W, null)).toMatchObject({ ok: true });
    if (docs) {
      for (const kind of ["rate_con", "pod"] as const) {
        const s = await storeFile(W, { ok: true, name: `${kind}.pdf`, data: await pdf(), type: { kind: "file", mime: "application/pdf" } } as never);
        keys.push(s.storageKey);
        await prisma.loadDocument.create({ data: { id: s.id, workspaceId: W, loadId: loads[n]!, kind, name: s.name, mime: s.mime, bytes: s.bytes, sha256: s.sha256, storageKey: s.storageKey, addedBy: "t" } });
      }
    }
  }

  beforeAll(async () => {
    saved = process.env[KEY];
    await clean();
    await prisma.workspace.create({ data: { id: W, name: "IR5 Phase 5", plan: "enterprise", timezone: "America/Chicago" } as never });
    expect(await saveFactoringTerms(TERMS, "test", NOW, W)).toMatchObject({ ok: true });
    process.env[KEY] = "sandbox_p5_test";
    expect(await connectPartner("factoring", "triumphpay", "Apex", NOW, W)).toMatchObject({ ok: true });
    await invoiced("F", 1000);
    await invoiced("H", 700, true);
    await invoiced("B1", 600, true);
    await invoiced("B2", 650, true);
    await invoiced("S", 900);
    await invoiced("Q", 400);
  });
  afterAll(async () => {
    Object.assign(partnerAdapters, originals);
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
    await removeFiles(keys);
    await clean();
  });

  test("the factor's file: a negative on a funded or paid line is refused; a funded line's advance goes in with the move, in one audit entry", async () => {
    const f = await rec("P5-INV-F");
    // With the factor (as a send would leave it).
    await prisma.invoice.update({ where: { id: f.id }, data: { factoringStatus: "submitted", factoringUpdatedAt: NOW } });
    await prisma.load.update({ where: { id: loads.F! }, data: { factoringStatus: "submitted", factoringUpdatedAt: NOW } });

    const neg = await importFactorStatus("Invoice,Status,Amount\nP5-INV-F,funded,(900.00)\nP5-INV-F,paid,-300\n", { apply: true }, later(1), W);
    expect(neg).toMatchObject({ ok: true, counts: { apply: 0, already: 0, error: 2 } });
    if (neg.ok) for (const r of neg.rows) expect(r.detail).toContain("negative");
    expect([(await rec("P5-INV-F")).factoringStatus, Number((await rec("P5-INV-F")).paidTotal)]).toEqual(["submitted", 0]);

    const funded = await importFactorStatus("Invoice,Status,Amount\nP5-INV-F,funded,880.00\n", { apply: true }, later(2), W);
    expect(funded).toMatchObject({ ok: true, counts: { apply: 1, error: 0 } });
    const after = await rec("P5-INV-F");
    // The advance the factor reported replaces the worked-out 900; the fee stays 2.5% of the invoice; the reserve is the rest.
    expect([after.factoringStatus, Number(after.factoringAdvance), Number(after.factoringFee), Number(after.factoringReserve)]).toEqual(["funded", 880, 25, 120]);
    const moves = await prisma.auditEvent.findMany({ where: { workspaceId: W, action: "factoring_updated", loadId: loads.F! } });
    expect(moves).toHaveLength(1);
    expect(moves[0]!.summary).toContain("$880.00 advanced as the factor reported");
    expect(moves[0]!.after).toMatchObject({ Factoring: expect.any(String), Advance: "$880.00" });
  });

  test("a factoring send that never answers is cut off at the partner timeout and gives the invoice back; so does a refusal", async () => {
    // A factor that never answers: the send is held to the partner timeout (factoring is a timed capability now) and comes back as no answer, with the claim let go.
    (partnerAdapters as Record<string, unknown>).factoring = () => new Promise(() => {});
    const out = await factorInvoice(loads.H!, {}, later(3), W);
    expect(out).toMatchObject({ ok: false, code: "upstream_error" });
    expect((await prisma.load.findUniqueOrThrow({ where: { id: loads.H! } })).factoringStatus).toBe("none");
    // A refusal gives it back too, so the next try goes at once.
    (partnerAdapters as Record<string, unknown>).factoring = async () => ({ ok: false, code: "bad_request", message: "Debtor not approved" });
    expect(await factorInvoice(loads.H!, {}, later(4), W)).toMatchObject({ ok: false, error: "Debtor not approved" });
    expect((await prisma.load.findUniqueOrThrow({ where: { id: loads.H! } })).factoringStatus).toBe("none");
    (partnerAdapters as Record<string, unknown>).factoring = async () => ({ ok: true, data: { referenceId: "APX-P5", status: "submitted" } });
    expect(await factorInvoice(loads.H!, {}, later(4.01), W)).toEqual({ ok: true, referenceId: "APX-P5", status: "submitted" });
    expect(await prisma.auditEvent.count({ where: { workspaceId: W, action: "factoring_requested", loadId: loads.H! } })).toBe(1);
    Object.assign(partnerAdapters, originals);
    // The two failures said nothing about health that a success does not clear; reset the connection for the batch test.
    await prisma.partnerConnection.updateMany({ where: { workspaceId: W, capability: "factoring" }, data: { status: "connected", failures: 0, lastError: null } });
  }, 25_000); // the factor that never answers is waited on for the whole partner timeout (15 seconds)

  test("batch deliveries go on the factoring connection's health: one that goes through clears it, three refused in a row are on Partner Issues", async () => {
    const conn = () => prisma.partnerConnection.findFirstOrThrow({ where: { workspaceId: W, capability: "factoring" } });
    const terms = (batchDestination: string) => saveFactoringTerms({ ...TERMS, transport: "batch_sftp", batchDestination }, "test", NOW, W);
    expect(await terms("sftp://flaky.p5.example/inbox")).toMatchObject({ ok: true });
    const flaky = await sendFactoringBatch({ invoiceIds: [(await rec("P5-INV-B1")).id] }, later(5), W);
    expect(flaky).toMatchObject({ ok: true, status: "failed" });
    expect((await conn()).failures).toBe(1);
    expect(await retryFactoringBatch((flaky as { batchId: string }).batchId, later(5.1), W)).toEqual({ ok: true, status: "sent" });
    expect([(await conn()).failures, (await conn()).status, (await conn()).lastSyncedAt?.toISOString()]).toEqual([0, "connected", later(5.1).toISOString()]);

    expect(await terms("sftp://fail.p5.example/inbox")).toMatchObject({ ok: true });
    const failing = await sendFactoringBatch({ invoiceIds: [(await rec("P5-INV-B2")).id] }, later(6), W);
    expect(failing).toMatchObject({ ok: true, status: "failed" });
    const id = (failing as { batchId: string }).batchId;
    expect(await retryFactoringBatch(id, later(6.1), W)).toMatchObject({ ok: true, status: "failed" });
    expect(await retryFactoringBatch(id, later(6.2), W)).toMatchObject({ ok: true, status: "failed" });
    expect([(await conn()).failures, (await conn()).status, (await conn()).lastError]).toEqual([3, "error", "upstream_error"]);
    const issues = await listIssues(W, later(6.3));
    expect(issues.syncs).toEqual(expect.arrayContaining([expect.objectContaining({ capability: "factoring", provider: "triumphpay", canRetry: true })]));
  });

  test("an imported invoice with no terms: Terms not on the file on its sheet and PDF, due on its invoice date, named by the aging", async () => {
    const on = new Date("2026-10-01T17:00:00Z");
    const imp = (await prisma.load.create({ data: { workspaceId: W, loadNumber: "P5-IMP", brokerName: "P5 Customer", originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", status: "completed", completedAt: on, quotedRevenue: 500, paymentStatus: "invoiced", invoiceNumber: "P5-IMP-1", invoicedAt: on, invoicedAmount: 500 } as never })).id;
    expect(await ensureInvoiceRecords(prisma, W)).toBeGreaterThanOrEqual(1);
    const record = await rec("P5-IMP-1");
    // The column cannot be empty, so the record keeps 0; its load still says no terms came with it.
    expect(record.termsDays).toBe(0);

    const sheet = await getInvoice(imp, W, null);
    expect(sheet).not.toBeNull();
    expect([sheet!.terms, sheet!.due.toISOString()]).toEqual([null, on.toISOString()]);
    expect((await invoicePdfData(imp, W, null))?.termsLabel).toBe(TERMS_NOT_ON_FILE);
    // A desk invoice keeps its own terms.
    expect((await getInvoice(loads.Q!, W, null))?.terms).toBe(30);

    clearAgingCache();
    const aging = await agingSummary(later(24).getTime(), W);
    expect(aging.noTerms).toEqual({ count: 1, amount: 500 });
    // Counted as due on its invoice date: late, in 31 to 60 days on Nov 21.
    expect(aging.buckets.d31_60.count).toBeGreaterThanOrEqual(1);
  });

  test("the read API: supplement_of on a supplemental, a payment's partner id and note, never the desk's own ties", async () => {
    const s = await rec("P5-INV-S");
    const supp = await issueSupplemental(s.id, [{ kind: "detention", label: "Detention", amount: 75 }], {}, later(7), W, null);
    expect(supp).toMatchObject({ ok: true, number: "P5-INV-S-S1" });
    // Paid over: the extra is billed as S2 and its payment carries the desk's tie to the payment it came in with.
    expect(await markLoadPaid(loads.S!, later(8), { amount: 950, over: { label: "Extra stop" } }, W, null)).toMatchObject({ ok: true, supplemental: "P5-INV-S-S2" });
    // A payment pulled from the accounting system carries that system's own id.
    expect(await payInvoiceById((await rec("P5-INV-Q")).id, later(9), { amount: 400, source: "accounting", externalId: "QBO-PAY-77", reference: "ACH-1" }, W, null)).toMatchObject({ ok: true });

    const invoices = (await listInvoices(W, { after: null, limit: 100 })).data;
    const byNumber = new Map(invoices.map((i) => [i.number, i]));
    expect(byNumber.get("P5-INV-S")).toMatchObject({ supplement_of: null });
    expect(byNumber.get("P5-INV-S-S1")).toMatchObject({ supplement_of: s.id });
    expect(byNumber.get("P5-INV-S-S2")).toMatchObject({ supplement_of: s.id });

    const payments = (await listPayments(W, { after: null, limit: 100 })).data;
    const ids = new Map((await prisma.invoice.findMany({ where: { workspaceId: W }, select: { id: true, number: true } })).map((i) => [i.number, i.id]));
    const on = (number: string) => payments.filter((p) => p.invoice_id === ids.get(number));
    expect(on("P5-INV-Q")).toEqual([expect.objectContaining({ object: "payment", source: "accounting", external_id: "QBO-PAY-77", reference: "ACH-1", note: null })]);
    const s2 = on("P5-INV-S-S2");
    expect(s2).toHaveLength(1);
    // The overpayment's tie (over-of:<payment id>) is the desk's own: not a partner's id.
    expect(s2[0]).toMatchObject({ source: "desk", external_id: null });
    expect((await prisma.invoicePayment.findFirstOrThrow({ where: { invoiceId: ids.get("P5-INV-S-S2")! } })).externalId).toMatch(/^over-of:/);
    for (const p of payments) {
      expect(p).toHaveProperty("external_id");
      expect(p).toHaveProperty("note");
    }
  });
});
