import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

/**
 * Settlements plan 5.3 (N-11): the phone pay copy reads the same number of queries for a fleet whatever its number of linked drivers (it used to read four to six per driver every run).
 * Every Prisma call made through `@/lib/db` is counted here; a run with nothing to write is compared at 3 and at 15 linked drivers, each with a delivered load waiting on a statement.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/driver-pay-scale.integration.test.ts
 */
const counter = vi.hoisted(() => ({ n: 0 }));
vi.mock("@/lib/db", async (orig) => {
  const real = ((await orig()) as { prisma: object }).prisma;
  const wrap = (target: object, depth: number): object =>
    new Proxy(target, {
      get(obj, key, recv) {
        const v = Reflect.get(obj, key, recv);
        if (typeof key === "symbol") return v;
        if (typeof v === "function") {
          return (...args: unknown[]) => {
            // A model call (prisma.load.findMany) or a raw query (prisma.$queryRaw) is one query; $transaction's own calls are counted inside it.
            if (depth === 1 || key === "$queryRaw" || key === "$executeRaw") counter.n += 1;
            return (v as (...a: unknown[]) => unknown).apply(obj, args);
          };
        }
        return depth === 0 && v && typeof v === "object" ? wrap(v as object, 1) : v;
      }
    });
  return { prisma: wrap(real, 0) };
});

import { prisma } from "@/lib/db";
import { mirrorDriverPay } from "@/server/bridge/pay";
import { memoryTransport } from "@/server/bridge/transport";

const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "p5-scale";
const ORG = "org_p5_scale";

async function wipe() {
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("the phone pay copy at 3 and 15 drivers", () => {
  const now = new Date("2026-11-20T18:00:00Z");
  let made = 0;
  const addDrivers = async (k: number) => {
    for (let i = 0; i < k; i++) {
      const id = (await prisma.driver.create({ data: { workspaceId: W, name: `Scale ${++made}`, phoneUserId: `user_p5_scale_${made}`, payArrangement: "contractor" } })).id;
      await prisma.load.create({ data: { workspaceId: W, loadNumber: `PS-${made}`, status: "completed", completedAt: new Date("2026-11-18T17:00:00Z"), quotedRevenue: 1000, loadedMiles: 400, assignment: { create: { driverId: id, payKind: "cpm", payRate: 0.6, status: "completed" } } } });
    }
  };
  const queriesFor = async () => {
    const t = memoryTransport();
    await mirrorDriverPay(t, { workspaceId: W, now }); // the first run writes every balance
    counter.n = 0;
    const out = await mirrorDriverPay(t, { workspaceId: W, now }); // the second has nothing to write
    return { queries: counter.n, out, balances: t.balances.length };
  };

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "P5 scale", plan: "enterprise", bridgeOrgId: ORG } });
  });
  afterAll(wipe);

  test("the same number of queries at 3 drivers and at 15, and nothing written when nothing changed", async () => {
    await addDrivers(3);
    const small = await queriesFor();
    await addDrivers(12);
    const big = await queriesFor();
    expect([small.balances, big.balances]).toEqual([3, 15]);
    expect(big.out).toEqual({ statements: 0, removed: 0, balances: 0, failed: 0 });
    expect(big.queries).toBe(small.queries);
    expect(small.queries).toBeGreaterThan(5);
    expect(big.queries).toBeLessThan(30);
  });
});
