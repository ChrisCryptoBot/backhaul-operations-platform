import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { getCustomerDetail } from "@/server/tl/customers";
import { clearKpiCache } from "@/server/tl/kpi";

/**
 * Customers review Phase 3b: one customer's page with a big customer's history. Seeds one customer with 10,000 finished loads (a top customer of a 500-truck fleet over a few years)
 * on the scale database, times the page's data cold (nothing kept) and warm, and removes all of it afterwards, also when a run is stopped partway (the names are unique per run).
 *
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_scale RUN_SCALE=true npx vitest run tests/perf/customer-detail.perf.test.ts
 */
const run = process.env.RUN_SCALE === "true";
const WS = "demo-workspace";
// 10,000, not 15,000: past about 16,000 invoiced loads on the desk the KPI's supplemental-invoice query (invoicing.ts fetchSupplementalsForLoads) sends one bind
// variable per load twice and passes Postgres's 32,767 limit. Found here 2026-12-06; it belongs to the Invoices review (row 5). Raise this once that is fixed.
const N = Number(process.env.CUSTOMER_PERF_LOADS ?? 10_000);
const NAME = `Perf Big Customer ${Date.now()}`;
const DAY = 86_400_000;

async function time(fn: () => Promise<unknown>): Promise<number> {
  const t = Date.now();
  await fn();
  return Date.now() - t;
}

describe.skipIf(!run)("one big customer's page, on the scale database", () => {
  let id = "";
  const wipe = async () => {
    await prisma.load.deleteMany({ where: { workspaceId: WS, brokerName: { startsWith: "Perf Big Customer" } } });
    await prisma.customer.deleteMany({ where: { workspaceId: WS, name: { startsWith: "Perf Big Customer" } } });
  };
  beforeAll(async () => {
    await wipe();
    id = (await prisma.customer.create({ data: { workspaceId: WS, name: NAME, kind: "broker", defaultPayTermsDays: 30 } })).id;
    const now = Date.now();
    for (let i = 0; i < N; i += 2_500) {
      await prisma.load.createMany({
        data: Array.from({ length: Math.min(2_500, N - i) }, (_, k) => {
          const n = i + k;
          const done = new Date(now - (n % 1_100) * DAY);
          const paid = n % 3 !== 0;
          return {
            workspaceId: WS,
            loadNumber: `PBC-${n}`,
            brokerName: NAME,
            customerId: id,
            status: "completed",
            completedAt: done,
            scheduledDate: new Date(done.getTime() - DAY),
            quotedRevenue: 1500 + (n % 400),
            actualRevenue: 1500 + (n % 400),
            loadedMiles: 500,
            originAddress: "Dallas, TX",
            destinationAddress: "Tulsa, OK",
            paymentStatus: paid ? "paid" : "invoiced",
            invoicedAt: new Date(done.getTime() + DAY),
            invoicedAmount: 1500 + (n % 400),
            paidAt: paid ? new Date(done.getTime() + 25 * DAY) : null,
            paidAmount: paid ? 1500 + (n % 400) - (n % 17 === 0 ? 50 : 0) : null,
            payTermsDays: 30
          };
        })
      });
    }
  }, 300_000);
  afterAll(async () => {
    await wipe();
  }, 300_000);

  test("cold and warm, by id and by name", async () => {
    clearKpiCache();
    const cold = await time(() => getCustomerDetail({ id }));
    const warm = await time(() => getCustomerDetail({ id }));
    const byName = await time(() => getCustomerDetail({ name: NAME.toLowerCase() }));
    const d = await getCustomerDetail({ id });
    console.log(`customer detail, ${N} loads: cold ${cold} ms, warm ${warm} ms, by name ${byName} ms`);
    expect(d!.loadCount).toBe(N);
    expect(d!.recent.length).toBeLessThanOrEqual(12);
    expect(d!.scorecard.paid).toBeGreaterThan(0);
    // Budgets from the measurement (2026-12-06, 10,000 loads on a 14,000-load desk), about twice what a laptop run took. Before 3b: cold 2,035 ms, warm 1,086 ms (every column of
    // every load). After: cold 2,052 ms, warm 142 ms. Cold is the whole desk's KPI being built (kept afterwards, and shared with the Customers list; the KPI review owns it).
    expect(cold).toBeLessThan(5_000);
    expect(warm).toBeLessThan(300);
    expect(byName).toBeLessThan(300);
  }, 300_000);
});
