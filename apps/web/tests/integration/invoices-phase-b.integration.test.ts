import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { agingSummary, clearAgingCache } from "@/server/tl/aging";
import { getInvoice, invoiceLoad, issueSupplemental, markLoadPaid, primaryInvoiceOfLoad, recordChase, recordInvoiceChase } from "@/server/tl/invoicing";
import { countInvoices, listInvoiceRows, listOpenSupplementals } from "@/server/tl/queries";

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
});
