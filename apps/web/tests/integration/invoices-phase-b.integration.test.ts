import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { agingSummary, clearAgingCache } from "@/server/tl/aging";
import { alreadyBilledFor, applyPayment, getInvoice, invoiceLoad, invoiceLoads, issueCreditMemoOnRecord, issueSupplemental, markLoadPaid, primaryInvoiceOfLoad, recordChase, recordInvoiceChase, voidCreditMemo, voidInvoice } from "@/server/tl/invoicing";
import { invoicePdfData } from "@/server/tl/invoice-pdf";
import { countInvoices, listInvoiceRows, listOpenSupplementals, payableInvoices, voidedInvoicesMatching } from "@/server/tl/queries";
import { toCentralLocal } from "@/lib/zoned";

describe.skipIf(process.env.RUN_DB_INTEGRATION !== "true")("invoices Phase B6: the same freight billed twice", () => {
  const W5 = "ib5-w";
  const ids: Record<string, string> = {};
  const clean = async () => {
    await prisma.auditEvent.deleteMany({ where: { workspaceId: W5 } });
    await prisma.workspace.deleteMany({ where: { id: W5 } });
  };
  beforeAll(async () => {
    await clean();
    await prisma.workspace.create({ data: { id: W5, name: "IB5 Fleet", plan: "enterprise" } as never });
    const make = async (key: string, over: Record<string, unknown>) => {
      ids[key] = (await prisma.load.create({ data: { workspaceId: W5, loadNumber: `IB5-${key}`, brokerName: "IB5 Customer", brokerMcNumber: "555", originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 200, status: "completed", completedAt: new Date("2026-11-10T18:00:00Z"), quotedRevenue: 500, podNote: "Signed", ...over } as never })).id;
    };
    await make("BILLED", { rateConNumber: "RC-778", bolNumber: "BOL-1", paymentStatus: "invoiced", invoiceNumber: "IB5-INV-0", invoicedAt: new Date("2026-11-11T18:00:00Z"), invoicedAmount: 500 });
    await make("SAME_RC", { rateConNumber: " rc-778 " });
    await make("SAME_BOL", { bolNumber: "BOL-1" });
    await make("OTHER_CUSTOMER", { rateConNumber: "RC-778", brokerMcNumber: "999" });
    await make("SAME_PO", { poNumber: "PO-9" });
  });
  afterAll(clean);

  test("same customer and the same rate con or BOL is flagged; another customer or a shared PO is not", async () => {
    const rows = await prisma.load.findMany({ where: { workspaceId: W5, paymentStatus: null } });
    const hits = await alreadyBilledFor(rows, W5);
    expect(hits.get(ids.SAME_RC!)).toEqual({ what: "rate con", value: "rc-778", invoiceNumber: "IB5-INV-0", loadNumber: "IB5-BILLED" });
    expect(hits.get(ids.SAME_BOL!)).toMatchObject({ what: "BOL", value: "BOL-1" });
    expect(hits.has(ids.OTHER_CUSTOMER!)).toBe(false);
    expect(hits.has(ids.SAME_PO!)).toBe(false);
    // The Ready list carries it as a caution, and the load can still be invoiced.
    const ready = await listInvoiceRows(W5, { scope: "ready" });
    expect(ready.find((r) => r.id === ids.SAME_RC)?.readiness.cautions.join(" ")).toContain("Rate con rc-778 is already on IB5-INV-0");
    expect(ready.find((r) => r.id === ids.SAME_RC)?.readiness.blockers).toEqual([]);
  });
});

describe.skipIf(process.env.RUN_DB_INTEGRATION !== "true")("invoices Phase B5: the invoice date", () => {
  const W4 = "ib4-w";
  const NOW4 = new Date("2026-11-20T18:00:00Z");
  const ids: string[] = [];
  const form = (number: string, date: string) => ({ number, terms: "30", detention: false, lumper: "", layover: "", otherLabel: "", other: "", date });
  const clean = async () => {
    await prisma.auditEvent.deleteMany({ where: { workspaceId: W4 } });
    await prisma.workspace.deleteMany({ where: { id: W4 } });
  };
  beforeAll(async () => {
    await clean();
    await prisma.workspace.create({ data: { id: W4, name: "IB4 Fleet", plan: "enterprise" } as never });
    for (const [n, done] of [["1", "2026-11-10T18:00:00Z"], ["2", "2026-11-08T18:00:00Z"], ["3", "2026-11-12T18:00:00Z"]] as const) {
      ids.push((await prisma.load.create({ data: { workspaceId: W4, loadNumber: `IB4-${n}`, brokerName: "IB4 Customer", originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 200, status: "completed", completedAt: new Date(done), quotedRevenue: 500, podNote: "Signed" } as never })).id);
    }
  });
  afterAll(clean);

  test("refused in the future and before delivery, kept on the record and the load when it fits", async () => {
    expect((await invoiceLoad(ids[0]!, { form: form("IB4-INV-1", "2026-11-21") }, NOW4, W4, null)).errors?.date).toContain("has not happened");
    expect((await invoiceLoad(ids[0]!, { form: form("IB4-INV-1", "2026-11-09") }, NOW4, W4, null)).errors?.date).toContain("delivered on 2026-11-10");
    expect((await invoiceLoad(ids[0]!, { form: form("IB4-INV-1", "2026-11-12") }, NOW4, W4, null)).ok).toBe(true);
    const rec = await prisma.invoice.findFirstOrThrow({ where: { workspaceId: W4, number: "IB4-INV-1" } });
    const load = await prisma.load.findUniqueOrThrow({ where: { id: ids[0]! } });
    expect(toCentralLocal(rec.issuedAt.getTime()).slice(0, 10)).toBe("2026-11-12");
    expect(load.invoicedAt?.toISOString()).toBe(rec.issuedAt.toISOString());
    // A payment dated before the invoice is still refused, now against the typed date.
    expect((await markLoadPaid(ids[0]!, NOW4, { paidOn: "2026-11-11" }, W4, null)).ok).toBe(false);
  });

  test("an invoice of several loads is never dated before its last delivery", async () => {
    const early = await invoiceLoads([ids[1]!, ids[2]!], { number: "IB4-INV-23", terms: "30", date: "2026-11-11" }, NOW4, W4, null);
    expect(early.errors?.date).toContain("delivered on 2026-11-12");
    expect((await invoiceLoads([ids[1]!, ids[2]!], { number: "IB4-INV-23", terms: "30", date: "2026-11-13" }, NOW4, W4, null)).ok).toBe(true);
    const rec = await prisma.invoice.findFirstOrThrow({ where: { workspaceId: W4, number: "IB4-INV-23" } });
    expect(toCentralLocal(rec.issuedAt.getTime()).slice(0, 10)).toBe("2026-11-13");
  });
});

describe.skipIf(process.env.RUN_DB_INTEGRATION !== "true")("invoices Phase B4: a voided invoice still opens", () => {
  const W3 = "ib3-w";
  let loadId = "";
  const clean = async () => {
    await prisma.auditEvent.deleteMany({ where: { workspaceId: W3 } });
    await prisma.workspace.deleteMany({ where: { id: W3 } });
  };
  beforeAll(async () => {
    await clean();
    await prisma.workspace.create({ data: { id: W3, name: "IB3 Fleet", plan: "enterprise" } as never });
    loadId = (await prisma.load.create({ data: { workspaceId: W3, loadNumber: "IB3-1", brokerName: "IB3 Customer", originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 200, status: "completed", completedAt: new Date("2026-11-01T18:00:00Z"), quotedRevenue: 900, podNote: "Signed" } as never })).id;
    expect((await invoiceLoad(loadId, { form: { number: "IB3-INV-1", terms: "30", detention: false, lumper: "", layover: "", otherLabel: "", other: "" } }, new Date("2026-11-02T18:00:00Z"), W3, null)).ok).toBe(true);
    expect((await voidInvoice(loadId, "Wrong customer", new Date("2026-11-03T18:00:00Z"), W3, null)).ok).toBe(true);
  });
  afterAll(clean);

  test("its record opens read-only, stamped void with the reason, and its PDF says Void", async () => {
    const rec = await prisma.invoice.findFirstOrThrow({ where: { workspaceId: W3, number: "IB3-INV-1" } });
    const sheet = await getInvoice(rec.id, W3, null);
    expect(sheet).toMatchObject({ invoiceNumber: "IB3-INV-1", status: "void", voidReason: "Wrong customer", total: 900, supplementOf: null });
    expect(sheet?.loads.map((l) => l.number)).toEqual(["IB3-1"]);
    expect((await invoicePdfData(rec.id, W3, null))?.status).toBe("Void");
    // The load itself is ready to invoice again, and its own id no longer opens an invoice.
    expect(await getInvoice(loadId, W3, null)).toBeNull();
  });

  test("a search for its number finds it", async () => {
    expect((await voidedInvoicesMatching("IB3-INV", W3, null)).map((v) => [v.number, v.voidReason])).toEqual([["IB3-INV-1", "Wrong customer"]]);
    expect(await voidedInvoicesMatching("ab", W3, null)).toEqual([]);
  });
});

describe.skipIf(process.env.RUN_DB_INTEGRATION !== "true")("invoices Phase B2: one payment, several invoices, all or none", () => {
  const W2 = "ib2-w";
  const NOW2 = new Date("2026-11-20T18:00:00Z");
  const ids: Record<string, string> = {};
  const clean = async () => {
    await prisma.auditEvent.deleteMany({ where: { workspaceId: W2 } });
    await prisma.workspace.deleteMany({ where: { id: W2 } });
  };
  beforeAll(async () => {
    await clean();
    await prisma.workspace.create({ data: { id: W2, name: "IB2 Fleet", plan: "enterprise" } as never });
    for (const [key, customer, rate] of [["A", "Alpha Logistics", 1000], ["B", "Bravo Freight", 800], ["C", "Bravo Freight", 600], ["D", "Bravo Freight", 400]] as const) {
      const l = await prisma.load.create({ data: { workspaceId: W2, loadNumber: `IB2-${key}`, brokerName: customer, originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 200, status: "completed", completedAt: new Date("2026-10-01T18:00:00Z"), quotedRevenue: rate, podNote: "Signed" } as never });
      ids[key] = l.id;
    }
    // A alone; C and D on one invoice of two loads; B alone.
    expect((await invoiceLoad(ids.A!, { form: { number: "IB2-INV-A", terms: "30", detention: false, lumper: "", layover: "", otherLabel: "", other: "" } }, new Date("2026-10-02T18:00:00Z"), W2, null)).ok).toBe(true);
    expect((await invoiceLoad(ids.B!, { form: { number: "IB2-INV-B", terms: "30", detention: false, lumper: "", layover: "", otherLabel: "", other: "" } }, new Date("2026-10-03T18:00:00Z"), W2, null)).ok).toBe(true);
    expect((await invoiceLoads([ids.C!, ids.D!], { number: "IB2-INV-CD", terms: "30" }, new Date("2026-10-04T18:00:00Z"), W2, null)).ok).toBe(true);
  });
  afterAll(clean);

  test("the dialog offers every customer's open invoices, oldest due first, one row for an invoice of several loads", async () => {
    const p = await payableInvoices("", W2, null);
    expect(p.map((x) => [x.number, x.owing])).toEqual([["IB2-INV-A", 1000], ["IB2-INV-B", 800], ["IB2-INV-CD", 1000]]);
  });

  test("refused before anything is written: shares not adding up, a share over what is owed, an invoice ticked twice", async () => {
    expect((await applyPayment({ total: 1500, lines: [{ loadId: ids.A!, amount: 1000 }, { loadId: ids.B!, amount: 400 }] }, NOW2, W2, null)).ok).toBe(false);
    const over = await applyPayment({ total: 1100, lines: [{ loadId: ids.A!, amount: 1100 }] }, NOW2, W2, null);
    expect(over).toMatchObject({ ok: false });
    expect(!over.ok && over.error).toContain("IB2-INV-A owes $1000.00");
    const twice = await applyPayment({ total: 1000, lines: [{ loadId: ids.C!, amount: 500 }, { loadId: ids.D!, amount: 500 }] }, NOW2, W2, null);
    expect(!twice.ok && twice.error).toContain("ticked twice");
    expect(await prisma.invoicePayment.count({ where: { workspaceId: W2 } })).toBe(0);
  });

  test("a line that fails inside the transaction rolls back the lines already written", async () => {
    // Paid on Oct 3: A (invoiced Oct 2) takes its share, then CD (invoiced Oct 4) refuses a payment before its invoice, so A's payment must not stay.
    const out = await applyPayment({ total: 2000, paidOn: "2026-10-03", reference: "ACH 75", lines: [{ loadId: ids.A!, amount: 1000 }, { loadId: ids.C!, amount: 1000 }] }, NOW2, W2, null);
    expect(out.ok).toBe(false);
    expect(!out.ok && out.error).toContain("Nothing was recorded. IB2-INV-CD");
    expect(await prisma.invoicePayment.count({ where: { workspaceId: W2, reference: "ACH 75" } })).toBe(0);
    expect((await prisma.load.findUniqueOrThrow({ where: { id: ids.A! } })).paymentStatus).toBe("invoiced");
    expect(await prisma.auditEvent.count({ where: { workspaceId: W2, action: { in: ["paid", "payment_part"] } } })).toBe(0);
  });

  test("a line that went stale before the click leaves every invoice as it was", async () => {
    // B is paid in another tab after the dialog read it: its share is then over what it owes, and nothing of the remittance is recorded.
    const lines = [{ loadId: ids.A!, amount: 1000 }, { loadId: ids.B!, amount: 800 }];
    expect((await markLoadPaid(ids.B!, NOW2, { amount: 800 }, W2, null)).ok).toBe(true);
    const out = await applyPayment({ total: 1800, reference: "ACH 76", lines }, NOW2, W2, null);
    expect(out.ok).toBe(false);
    expect(await prisma.invoicePayment.count({ where: { workspaceId: W2, reference: "ACH 76" } })).toBe(0);
    const a = await prisma.load.findUniqueOrThrow({ where: { id: ids.A! } });
    expect(a.paidAmount).toBeNull();
  });

  test("applied across customers and an invoice of several loads, each with the reference, oldest first with the shortfall on the newest", async () => {
    const out = await applyPayment({ total: 1700, paidOn: "2026-11-19", method: "ach", reference: "ACH 77", payer: "QuickPay Co", lines: [{ loadId: ids.A!, amount: 1000 }, { loadId: ids.D!, amount: 700 }] }, NOW2, W2, null);
    expect(out).toEqual({ ok: true, applied: 2, numbers: ["IB2-INV-A", "IB2-INV-CD"] });
    const pays = await prisma.invoicePayment.findMany({ where: { workspaceId: W2, reference: "ACH 77" }, include: { invoice: { select: { number: true, status: true, paidTotal: true } } }, orderBy: { amount: "desc" } });
    expect(pays.map((p) => [p.invoice.number, p.amount.toNumber(), p.payer, p.method, p.invoice.status])).toEqual([
      ["IB2-INV-A", 1000, "QuickPay Co", "ach", "paid"],
      ["IB2-INV-CD", 700, "QuickPay Co", "ach", "open"]
    ]);
    // The invoice of two loads shares what came in across its loads (rule A): C first, D the rest.
    const [c, d] = await Promise.all([prisma.load.findUniqueOrThrow({ where: { id: ids.C! } }), prisma.load.findUniqueOrThrow({ where: { id: ids.D! } })]);
    expect([c.paidAmount?.toNumber(), d.paidAmount?.toNumber()]).toEqual([600, 100]);
  });
});

/**
 * Invoices Phase B: open supplementals are rows of their own on the Out list, the Overdue tab counts what the tile and the rail count, and a supplemental is chased on its own record.
 * A workspace of its own.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "ib-w";
const NOW = new Date("2026-11-20T18:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const form = (number: string) => ({ number, terms: "30", detention: false, lumper: "", layover: "", otherLabel: "", other: "" });

describe.skipIf(!run)("invoices Phase B: receivables you can work", () => {
  const ids: Record<string, string> = {};
  let suppId = "";

  const clean = async () => {
    await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
    await prisma.invoice.deleteMany({ where: { workspaceId: W, supplementOfId: { not: null } } });
    await prisma.workspace.deleteMany({ where: { id: W } });
  };
  beforeAll(async () => {
    await clean();
    await prisma.workspace.create({ data: { id: W, name: "IB Fleet", plan: "enterprise" } as never });
    const make = async (key: string) => {
      const l = await prisma.load.create({ data: { workspaceId: W, loadNumber: `IB-${key}`, brokerName: "IB Customer", brokerEmail: "ap@ib.invalid", originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 200, status: "completed", completedAt: daysAgo(80), quotedRevenue: 1000, podNote: "Signed" } as never });
      ids[key] = l.id;
      expect((await invoiceLoad(l.id, { form: form(`IB-INV-${key}`) }, daysAgo(75), W, null)).ok).toBe(true);
    };
    // P: paid in full, then late detention billed on a supplemental 40 days ago on Net 30 (overdue). O: still out, 75 days old (overdue).
    await make("P");
    await make("O");
    expect((await markLoadPaid(ids.P!, daysAgo(45), { paidOn: "2026-10-06" }, W, null)).ok).toBe(true);
    const parent = await primaryInvoiceOfLoad(ids.P!, W);
    const s = await issueSupplemental(parent!.id, [{ kind: "detention", amount: "180.00" }], { termsDays: 30 }, daysAgo(40), W, null);
    expect(s.ok).toBe(true);
    suppId = s.ok ? s.id : "";
  });
  afterAll(clean);

  test("an open supplemental on a paid parent is a row of its own under Out, and under Overdue", async () => {
    const all = await listOpenSupplementals(W, { now: NOW });
    expect(all.rows.map((r) => r.number)).toEqual(["IB-INV-P-S1"]);
    expect(all.rows[0]).toMatchObject({ balance: 180, loadId: ids.P, customer: "IB Customer", email: "ap@ib.invalid" });
    expect((await listOpenSupplementals(W, { show: "overdue", now: NOW })).total).toBe(1);
    expect((await listOpenSupplementals(W, { show: "part", now: NOW })).total).toBe(0);
    expect((await listOpenSupplementals(W, { q: "IB-P", now: NOW })).total).toBe(1);
    expect((await listOpenSupplementals(W, { q: "nothing-like-it", now: NOW })).total).toBe(0);
    // An empty terminal scope leaves only unplaced loads; these loads have no truck or driver, so they are everyone's.
    expect((await listOpenSupplementals(W, { terminal: [], now: NOW })).total).toBe(1);
  });

  test("the Overdue tab counts what the tile and the rail count", async () => {
    clearAgingCache();
    const aging = await agingSummary(NOW.getTime(), W);
    const overdueLoads = await countInvoices("out", W, "", null, "overdue");
    const overdueSupps = (await listOpenSupplementals(W, { show: "overdue", now: NOW })).total;
    expect(aging.overdueCount).toBe(2);
    expect(overdueLoads + overdueSupps).toBe(aging.overdueCount);
    expect((await countInvoices("out", W, "", null)) + (await listOpenSupplementals(W, { now: NOW })).total).toBe(aging.count);
  });

  test("the parent row's balance still carries the supplemental, so the page takes it out for the payment dialog", async () => {
    const paid = await listInvoiceRows(W, { scope: "paid" });
    const p = paid.find((r) => r.id === ids.P)!;
    expect(p.supplementalOpen).toBe(180);
    // Paying the parent's own amount must not be asked for on top of the supplemental.
    const out = await listInvoiceRows(W, { scope: "out" });
    const o = out.find((r) => r.id === ids.O)!;
    expect(o.balance - o.supplementalOpen).toBe(1000);
  });

  test("a supplemental is chased on its own record; the parent's chase memory is not touched", async () => {
    expect((await recordChase(ids.P!, "email", NOW, W, null)).ok).toBe(false); // the parent is paid: the old path refuses
    expect((await recordInvoiceChase(suppId, "phone", NOW, W, null)).ok).toBe(true);
    const row = (await listOpenSupplementals(W, { now: NOW })).rows[0]!;
    expect(row.lastChasedAt?.toISOString()).toBe(NOW.toISOString());
    const sheet = await getInvoice(suppId, W, null);
    expect(sheet?.lastChasedAt?.toISOString()).toBe(NOW.toISOString());
    const parentSheet = await getInvoice(ids.P!, W, null);
    expect(parentSheet?.lastChasedAt).toBeNull();
  });

  test("a supplemental can be credited on its own record, and voiding the credit puts its balance back", async () => {
    expect((await issueCreditMemoOnRecord(suppId, { amount: 200, reason: "Too much" }, NOW, W, null)).ok).toBe(false); // over what it owes
    const credit = await issueCreditMemoOnRecord(suppId, { amount: 50, reason: "Customer discount: agreed on the call", label: "Detention discount" }, NOW, W, null);
    expect(credit).toMatchObject({ ok: true, number: "IB-INV-P-S1-CR1", closed: false });
    expect((await listOpenSupplementals(W, { now: NOW })).rows[0]?.balance).toBe(130);
    const sheet = await getInvoice(suppId, W, null);
    expect(sheet?.credits.map((c) => [c.number, c.amount, c.reason])).toEqual([["IB-INV-P-S1-CR1", 50, "Customer discount: agreed on the call"]]);
    // The parent load's own money is untouched: a supplemental has no load projection.
    const parent = await prisma.load.findUniqueOrThrow({ where: { id: ids.P! } });
    expect([parent.paymentStatus, parent.paidAmount?.toNumber()]).toEqual(["paid", 1000]);
    const memo = await prisma.invoice.findFirstOrThrow({ where: { workspaceId: W, number: "IB-INV-P-S1-CR1" } });
    expect((await voidCreditMemo(memo.id, "Issued in error", NOW, W, null)).ok).toBe(true);
    expect((await listOpenSupplementals(W, { now: NOW })).rows[0]?.balance).toBe(180);
    expect((await prisma.load.findUniqueOrThrow({ where: { id: ids.P! } })).paymentStatus).toBe("paid");
  });
});
