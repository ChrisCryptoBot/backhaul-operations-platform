import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { invoiceLoad, invoiceLoads, markLoadPaid } from "@/server/tl/invoicing";
import { countInvoices, invoiceWhereBothForTest, listInvoiceRows, type InvoiceScope, type InvoiceShow } from "@/server/tl/queries";
import { agingSummary, clearAgingCache } from "@/server/tl/aging";
import { dueAt } from "@/lib/overdue";

/**
 * Invoices review row 5, Phase 4 (lists at 500 trucks). 4.2: the database keeps invoice_loads.is_lead (the first load in line order) whoever writes the rows, and the lists read it
 * instead of sending ids; Overdue is a bound per terms value. 4.3: Due and Amount are ordered by the database over a SQL form of the list's where, which must pick exactly the loads
 * the Prisma form picks. Its own workspace, removed afterwards.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "ir5p4";
const NOW = new Date("2026-12-06T18:00:00Z");
const DAY = 86_400_000;

const wipe = async () => {
  await prisma.driverLedgerEntry.deleteMany({ where: { workspace: { id: W } } });
  await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspace: { id: W } } }, { driver: { workspace: { id: W } } }] } });
  await prisma.invoice.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
};

const leads = async (invoiceId: string) => (await prisma.invoiceLoad.findMany({ where: { invoiceId, isLead: true }, select: { loadId: true } })).map((r) => r.loadId);

describe.skipIf(!run)("Invoices review Phase 4: lead loads, the list's where in two forms, and sorting in the database", () => {
  const id: Record<string, string> = {};
  let sharedId = "";

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "IR5P4 desk", plan: "enterprise" } });
    const mk = async (key: string, rate: number, extra: object = {}) => {
      const l = await prisma.load.create({
        data: { workspaceId: W, loadNumber: `IR5P4_${key}`, brokerName: key < "D" ? "IR5P4 Shared Co" : "IR5P4 Single Co", originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 260, status: "completed", completedAt: new Date(NOW.getTime() - 70 * DAY), quotedRevenue: rate, podNote: "Signed", ...extra } as never
      });
      id[key] = l.id;
    };
    for (const [k, r] of [["A", 1000], ["B", 2000], ["C", 1500], ["D", 900], ["E", 1200], ["F", 800], ["G", 700], ["H", 600]] as const) await mk(k, r);
    // One invoice of three loads, C's lines first; part paid.
    expect(await invoiceLoads([id.C!, id.A!, id.B!], { number: "IR5P4-S", terms: "30" }, new Date(NOW.getTime() - 10 * DAY), W)).toMatchObject({ ok: true, total: 4500 });
    expect(await markLoadPaid(id.A!, NOW, { amount: 500 }, W)).toMatchObject({ ok: true });
    sharedId = (await prisma.invoiceLoad.findFirstOrThrow({ where: { loadId: id.A! } })).invoiceId;
    // D: out and late (60 days ago, 15 days terms). E: out, not due yet. F: paid. G: out with a factor. H: ready to invoice.
    for (const [k, daysAgo, terms] of [["D", 60, "15"], ["E", 5, "30"], ["F", 40, "30"], ["G", 20, "30"]] as const) {
      expect(await invoiceLoad(id[k]!, { form: { number: `IR5P4-${k}`, terms, detention: false, lumper: "", layover: "", otherLabel: "", other: "" } }, new Date(NOW.getTime() - daysAgo * DAY), W)).toMatchObject({ ok: true });
    }
    expect(await markLoadPaid(id.F!, NOW, {}, W)).toMatchObject({ ok: true });
    await prisma.load.update({ where: { id: id.G! }, data: { factoringStatus: "submitted" } });
    // E was sent; the rest were not.
    await prisma.invoice.updateMany({ where: { workspaceId: W, number: "IR5P4-E" }, data: { sentAt: NOW, sentVia: "email" } });
  }, 120_000);

  afterAll(wipe, 120_000);

  test("4.2 the database keeps the lead: the first load in line order, whoever writes the rows, and again when lines move or a load comes off", async () => {
    expect(await leads(sharedId)).toEqual([id.C!]);
    for (const k of ["D", "E", "F", "G"]) {
      const inv = await prisma.invoiceLoad.findFirstOrThrow({ where: { loadId: id[k]! } });
      expect(inv.isLead).toBe(true);
    }
    // A line moved ahead makes its load the lead; moved back, the first is the lead again.
    await prisma.invoiceLine.updateMany({ where: { invoiceId: sharedId, loadId: id.B! }, data: { sort: -1 } });
    expect(await leads(sharedId)).toEqual([id.B!]);
    await prisma.invoiceLine.updateMany({ where: { invoiceId: sharedId, loadId: id.B! }, data: { sort: 100 } });
    expect(await leads(sharedId)).toEqual([id.C!]);
    // A writer that says nothing about leads (a fixture, an older desk) still gets one; taking the lead's load off moves it to the next.
    const raw = await prisma.invoice.create({
      data: {
        workspaceId: W, number: "IR5P4-RAW", kind: "invoice", status: "void", issuedAt: NOW, total: 1300,
        lines: { create: [{ loadId: id.H!, kind: "linehaul", label: "Line haul", amount: 600, sort: 1 }, { loadId: id.F!, kind: "linehaul", label: "Line haul", amount: 700, sort: 0 }] },
        loads: { create: [{ loadId: id.H! }, { loadId: id.F! }] }
      }
    });
    expect(await leads(raw.id)).toEqual([id.F!]);
    await prisma.invoiceLoad.delete({ where: { invoiceId_loadId: { invoiceId: raw.id, loadId: id.F! } } });
    expect(await leads(raw.id)).toEqual([id.H!]);
    await prisma.invoice.delete({ where: { id: raw.id } });
  });

  test("4.3 the SQL form of the list's where picks exactly the loads the Prisma form picks, for every scope, filter and search", async () => {
    const scopes: InvoiceScope[] = ["ready", "out", "paid", "all"];
    const shows: Array<InvoiceShow | null> = [null, "part", "factored", "unsent", "overdue"];
    // Prisma's `contains` does not escape _ or %, so in a search they are LIKE wildcards ("ir5p4_s" finds "IR5P4 Single Co"): the SQL form must do the same.
    const searches = ["", "IR5P4", "ir5p4_b", "ir5p4_s", "IR5P4-S", "Single co", "ir5p4%"];
    let nonEmpty = 0;
    for (const scope of scopes)
      for (const show of shows)
        for (const q of searches) {
          const { viaPrisma, viaSql } = await invoiceWhereBothForTest(scope, W, { q, show }, NOW);
          expect(viaSql, `${scope} ${show} "${q}"`).toEqual(viaPrisma);
          if (viaPrisma.length > 0) nonEmpty += 1;
        }
    expect(nonEmpty).toBeGreaterThan(20);
  });

  test("the lists: a shared invoice once, as its lead, found by any of its loads; Part paid and Overdue as before, Overdue agreeing with aging", async () => {
    const out = await listInvoiceRows(W, { scope: "out", allowed: null });
    expect(out.map((r) => r.invoiceNumber).sort()).toEqual(["IR5P4-D", "IR5P4-E", "IR5P4-G", "IR5P4-S"]);
    const s = out.find((r) => r.invoiceNumber === "IR5P4-S")!;
    expect([s.id, s.loadNumber, s.balance, s.loadsOnInvoice]).toEqual([id.C!, "IR5P4_C, IR5P4_A, IR5P4_B", 4000, 3]);
    expect((await listInvoiceRows(W, { scope: "out", q: "IR5P4_B", allowed: null })).map((r) => r.id)).toEqual([id.C!]);
    expect((await listInvoiceRows(W, { scope: "out", show: "part", allowed: null })).map((r) => r.invoiceNumber)).toEqual(["IR5P4-S"]);
    expect((await listInvoiceRows(W, { scope: "out", show: "overdue", allowed: null })).map((r) => r.invoiceNumber)).toEqual(["IR5P4-D"]);
    clearAgingCache();
    const aging = await agingSummary(NOW.getTime(), W);
    expect([aging.count, aging.overdueCount]).toEqual([await countInvoices("out", W), await countInvoices("out", W, "", null, "overdue")]);
    expect(aging.totalOutstanding).toBe(4000 + 900 + 1200 + 700);
  });

  test("4.3 Due and Amount are ordered by the database the way the rows show them, with a page cut from the same order", async () => {
    const byAmount = await listInvoiceRows(W, { scope: "out", sort: { key: "amount", dir: "desc" }, allowed: null });
    expect(byAmount.map((r) => r.invoiceNumber)).toEqual(["IR5P4-S", "IR5P4-E", "IR5P4-D", "IR5P4-G"]);
    const byAmountAsc = await listInvoiceRows(W, { scope: "out", sort: { key: "amount", dir: "asc" }, allowed: null, skip: 1, take: 2 });
    expect(byAmountAsc.map((r) => r.invoiceNumber)).toEqual(["IR5P4-D", "IR5P4-E"]);
    const byDue = await listInvoiceRows(W, { scope: "out", sort: { key: "due", dir: "asc" }, allowed: null });
    const dues = byDue.map((r) => dueAt(r.invoicedAt, r.payTermsDays)!.getTime());
    expect([...dues].sort((a, b) => a - b)).toEqual(dues);
    expect(byDue[0]!.invoiceNumber).toBe("IR5P4-D");
    const paid = await listInvoiceRows(W, { scope: "paid", sort: { key: "amount", dir: "desc" }, allowed: null });
    expect(paid.map((r) => r.invoiceNumber)).toEqual(["IR5P4-F"]);
    const ready = await listInvoiceRows(W, { scope: "ready", sort: { key: "amount", dir: "desc" }, allowed: null });
    expect(ready.map((r) => r.loadNumber)).toEqual(["IR5P4_H"]);
  });
});
