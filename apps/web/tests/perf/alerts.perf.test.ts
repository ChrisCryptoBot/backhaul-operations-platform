import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { clearAgingCache } from "@/server/tl/aging";
import { clearAlertCache, getAlerts, getLoadAlerts } from "@/server/tl/alerts";
import { readBoardLoads } from "@/server/tl/queries";
import { getShellData } from "@/server/tl/shell";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { LOADS, PREFIX, removeOpenLoads, seedOpenLoads } from "./seed-open-loads";

/**
 * The alerts at 2,000 open loads (Alerts review, Phase 2): every open tab asks for them each minute, so a build has to be cheap, a drawer must not pay for the whole board, and two people asking at
 * once must not pay twice. On the scale database; not run with the rest.
 *
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_scale RUN_SCALE=true npx vitest run tests/perf/alerts.perf.test.ts
 */
const run = process.env.RUN_SCALE === "true";

describe.runIf(run)("the alerts at 2,000 open loads", () => {
  const ws = currentWorkspaceId();
  const fresh = () => {
    clearAlertCache();
    clearAgingCache();
  };
  const timed = async (fn: () => Promise<unknown>) => {
    const t = performance.now();
    await fn();
    return performance.now() - t;
  };
  /** Best of five, each with nothing kept. */
  const cold = async (fn: () => Promise<unknown>) => {
    let best = Infinity;
    for (let i = 0; i < 5; i++) {
      fresh();
      best = Math.min(best, await timed(fn));
    }
    return Math.round(best);
  };

  beforeAll(async () => {
    if ((await prisma.vehicle.count()) < 1000) throw new Error("RUN_SCALE needs the scale database (demo_scale).");
    await seedOpenLoads(prisma, ws);
  }, 300_000);
  afterAll(async () => {
    await removeOpenLoads(prisma);
  }, 120_000);

  test("the header, the Alerts screen and a drawer are inside their budgets, and two at once cost one", async () => {
    const id = (await prisma.load.findFirstOrThrow({ where: { loadNumber: `${PREFIX}1500` }, select: { id: true } })).id;
    const now = new Date();
    await getShellData();
    const header = await cold(() => getShellData());
    const open = await cold(() => getAlerts(now, ws, "open"));
    const all = await cold(() => getAlerts(now, ws, "all"));
    const two = await cold(() => Promise.all([getAlerts(now, ws, "all"), getAlerts(now, ws, "all")]));
    const drawer = await cold(() => getLoadAlerts(id, now, ws));
    // The minute has turned and nothing moved: the rules are worked again on the loads already read.
    fresh();
    await getAlerts(now, ws, "open");
    const turned = Math.round(await timed(() => getAlerts(new Date(now.getTime() + 60_000), ws, "open")));
    // eslint-disable-next-line no-console
    console.log(`Alerts at ${LOADS} open loads: header ${header} ms, open ${open} ms, all ${all} ms, two at once ${two} ms, drawer ${drawer} ms, a minute later ${turned} ms`);
    expect(header).toBeLessThan(900);
    expect(all).toBeLessThan(1_200);
    expect(two).toBeLessThan(all * 1.3 + 50);
    expect(drawer).toBeLessThan(100);
  }, 300_000);

  test("the narrow read raises exactly what the whole loads raise, and a load's own page agrees with the list", async () => {
    const now = new Date();
    const shape = (r: Awaited<ReturnType<typeof getAlerts>>) => r.alerts.map((a) => `${a.key}|${a.level}|${a.message}`).sort();
    fresh();
    const narrow = await getAlerts(now, ws, "open");
    fresh();
    const whole = await getAlerts(now, ws, "open", null, readBoardLoads(ws, "open", null));
    expect(shape(narrow).length).toBeGreaterThan(100);
    expect(shape(narrow)).toEqual(shape(whole));
    for (const id of [...narrow.byLoad.keys()].slice(0, 25)) {
      const own = (await getLoadAlerts(id, now, ws)).map((a) => `${a.key}|${a.message}`).sort();
      expect(own).toEqual((narrow.byLoad.get(id) ?? []).map((a) => `${a.key}|${a.message}`).sort());
    }
  }, 300_000);
});
