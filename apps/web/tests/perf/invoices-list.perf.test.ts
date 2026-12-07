import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { PrismaClient } from "@prisma/client";

/**
 * Invoices review row 5, Phase 4: the /invoices lists at 500 trucks. Seeds 100,000 labelled invoices (one in fifty carries three loads, a quarter are out, a few of those part paid,
 * pay terms of 15, 30, 45 days or none, issued over three years) on the scale database, counts the queries and the largest bind list the page's invoice reads send, times the sorted
 * lists, and removes every row afterwards, also when an earlier run stopped partway (the ids carry the PINV100K- label).
 *
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_scale RUN_SCALE=true npx vitest run tests/perf/invoices-list.perf.test.ts
 *
 * The client is a logging one put where src/lib/db.ts looks for it, before anything imports it, so every query the desk code sends is seen with its parameters.
 */
const run = process.env.RUN_SCALE === "true";
const WS = "demo-workspace";
const N = Number(process.env.INVOICE_PERF_INVOICES ?? 100_000);
const L = "PINV100K-";

const g = globalThis as unknown as { prisma?: PrismaClient };
let counting = false;
let queries = 0;
let maxBinds = 0;

async function measure(fn: () => Promise<unknown>) {
  queries = 0;
  maxBinds = 0;
  counting = true;
  const t = Date.now();
  await fn();
  const ms = Date.now() - t;
  counting = false;
  return { ms, queries, maxBinds };
}

async function best(fn: () => Promise<unknown>, runs = 2): Promise<number> {
  let fastest = Infinity;
  for (let i = 0; i < runs; i++) fastest = Math.min(fastest, (await measure(fn)).ms);
  return fastest;
}

describe.skipIf(!run)("the invoice lists with 100,000 invoices, on the scale database", () => {
  let db: PrismaClient;
  let q: typeof import("@/server/tl/queries");
  let clearAgingCache: () => void;

  const wipe = async () => {
    await db.$executeRaw`delete from invoices where workspace_id = ${WS} and id like ${L + "%"}`;
    await db.$executeRaw`delete from loads where workspace_id = ${WS} and id like ${L + "%"}`;
  };

  beforeAll(async () => {
    db = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
    (db as unknown as { $on: (e: "query", cb: (ev: { params: string }) => void) => void }).$on("query", (ev) => {
      if (!counting) return;
      queries += 1;
      try {
        const p = JSON.parse(ev.params) as unknown[];
        maxBinds = Math.max(maxBinds, p.length);
      } catch {
        // A parameter list the log could not print whole counts as none.
      }
    });
    g.prisma = db;
    q = await import("@/server/tl/queries");
    clearAgingCache = (await import("@/server/tl/aging")).clearAgingCache;
    await wipe();
    const now = new Date();
    // Loads: invoice n carries load n-0, and n-1, n-2 when it is shared (one in fifty). Amount a = 1,000 + n % 900 per load.
    await db.$executeRaw`
      insert into loads (id, workspace_id, load_number, broker_name, status, completed_at, quoted_revenue, origin_address, destination_address, payment_status, invoiced_at, invoiced_amount,
        paid_at, paid_amount, pay_terms_days, invoice_number, created_at, updated_at)
      select ${L} || 'l' || n || '-' || k, ${WS}, ${L} || n || '-' || k, 'Perf Inv Customer ' || (n % 40), 'completed',
        ${now}::timestamp - make_interval(days => n % 1095 + 1), 1000 + n % 900, 'Dallas, TX', 'Tulsa, OK',
        case when n % 4 = 0 then 'invoiced' else 'paid' end, ${now}::timestamp - make_interval(days => n % 1095), 1000 + n % 900,
        case when n % 4 = 0 then null else ${now}::timestamp - make_interval(days => greatest(n % 1095 - 25, 0)) end,
        case when n % 4 = 0 then (case when n % 8 = 0 then 100 else null end) else 1000 + n % 900 end,
        case n % 4 when 0 then 15 when 1 then 30 when 2 then 45 else null end, ${L} || n, ${now}, ${now}
      from generate_series(0, ${N - 1}::int) n cross join lateral generate_series(0, case when n % 50 = 0 then 2 else 0 end) k`;
    await db.$executeRaw`
      insert into invoices (id, workspace_id, number, kind, status, issued_at, terms_days, total, paid_total, paid_at, sent_at, sent_via, updated_at)
      select ${L} || 'i' || n, ${WS}, ${L} || n, 'invoice', case when n % 4 = 0 then 'open' else 'paid' end, ${now}::timestamp - make_interval(days => n % 1095),
        case n % 4 when 0 then 15 when 1 then 30 when 2 then 45 else 0 end, (1000 + n % 900) * (case when n % 50 = 0 then 3 else 1 end),
        case when n % 4 = 0 then (case when n % 8 = 0 then 100 else 0 end) else (1000 + n % 900) * (case when n % 50 = 0 then 3 else 1 end) end,
        case when n % 4 = 0 then null else ${now}::timestamp - make_interval(days => greatest(n % 1095 - 25, 0)) end, ${now}::timestamp - make_interval(days => n % 1095), 'other', ${now}
      from generate_series(0, ${N - 1}::int) n`;
    await db.$executeRaw`
      insert into invoice_lines (id, invoice_id, load_id, kind, label, amount, sort)
      select ${L} || 'x' || n || '-' || k, ${L} || 'i' || n, ${L} || 'l' || n || '-' || k, 'linehaul', 'Line haul', 1000 + n % 900, k
      from generate_series(0, ${N - 1}::int) n cross join lateral generate_series(0, case when n % 50 = 0 then 2 else 0 end) k`;
    await db.$executeRaw`
      insert into invoice_loads (invoice_id, load_id)
      select ${L} || 'i' || n, ${L} || 'l' || n || '-' || k
      from generate_series(0, ${N - 1}::int) n cross join lateral generate_series(0, case when n % 50 = 0 then 2 else 0 end) k`;
    await db.$executeRaw`analyze loads`;
    await db.$executeRaw`analyze invoices`;
    await db.$executeRaw`analyze invoice_loads`;
    await db.$executeRaw`analyze invoice_lines`;
  }, 600_000);

  afterAll(async () => {
    if (!db) return;
    await wipe();
    await db.$disconnect();
  }, 600_000);

  test("the page's invoice reads: how many queries, and the largest bind list (it must not grow with history)", async () => {
    const page = () =>
      Promise.all([
        q.countInvoices("ready"),
        q.countInvoices("out"),
        q.countInvoices("paid"),
        q.listInvoiceRows(undefined, { scope: "ready", take: 25 }),
        q.listInvoiceRows(undefined, { scope: "out", take: 50, allowed: null }),
        q.listInvoiceRows(undefined, { scope: "paid", take: 50, allowed: null }),
        q.listOpenSupplementals(undefined, {})
      ]);
    const views: Array<[string, () => Promise<unknown>]> = [
      ["page", page],
      ["out overdue", () => Promise.all([q.countInvoices("out", undefined, "", null, "overdue"), q.listInvoiceRows(undefined, { scope: "out", show: "overdue", take: 50, allowed: null })])],
      ["out part paid", () => Promise.all([q.countInvoices("out", undefined, "", null, "part"), q.listInvoiceRows(undefined, { scope: "out", show: "part", take: 50, allowed: null })])],
      ["out search", () => q.listInvoiceRows(undefined, { scope: "out", q: "Perf Inv Customer 7", take: 50, allowed: null })],
      ["out by due", () => q.listInvoiceRows(undefined, { scope: "out", take: 50, sort: { key: "due", dir: "asc" }, allowed: null })],
      ["out by amount", () => q.listInvoiceRows(undefined, { scope: "out", take: 50, sort: { key: "amount", dir: "desc" }, allowed: null })],
      ["paid by amount", () => q.listInvoiceRows(undefined, { scope: "paid", take: 50, sort: { key: "amount", dir: "desc" }, allowed: null })]
    ];
    const seen: Record<string, { ms: number; queries: number; maxBinds: number }> = {};
    for (const [name, fn] of views) {
      clearAgingCache();
      await fn();
      seen[name] = await measure(fn);
    }
    console.log(`invoice lists, ${N} invoices:\n${Object.entries(seen).map(([k, v]) => `  ${k}: ${v.queries} queries, largest bind list ${v.maxBinds}, ${v.ms} ms`).join("\n")}`);
    // A bind list that grows with history passes Postgres's 32,767 at some size; the lists now send ids only for the page they show.
    for (const [name, v] of Object.entries(seen)) expect(v.maxBinds, name).toBeLessThan(500);
  }, 600_000);

  test("Paid sorted by Amount, and Out sorted by Due and by Amount, within the scale budget (800 ms, tests/perf/scale.perf.test.ts)", async () => {
    const paidByAmount = await best(() => q.listInvoiceRows(undefined, { scope: "paid", take: 50, sort: { key: "amount", dir: "desc" }, allowed: null }));
    const outByDue = await best(() => q.listInvoiceRows(undefined, { scope: "out", take: 50, sort: { key: "due", dir: "asc" }, allowed: null }));
    const outByAmount = await best(() => q.listInvoiceRows(undefined, { scope: "out", take: 50, sort: { key: "amount", dir: "desc" }, allowed: null }));
    const paidPage40 = await best(() => q.listInvoiceRows(undefined, { scope: "paid", skip: 2_000, take: 50, sort: { key: "amount", dir: "asc" }, allowed: null }));
    console.log(`sorted lists, ${N} invoices: paid by amount ${paidByAmount} ms, out by due ${outByDue} ms, out by amount ${outByAmount} ms, paid by amount page 41 ${paidPage40} ms`);
    expect(paidByAmount).toBeLessThan(800);
    expect(outByDue).toBeLessThan(800);
    expect(outByAmount).toBeLessThan(800);
    expect(paidPage40).toBeLessThan(800);
  }, 600_000);
});
