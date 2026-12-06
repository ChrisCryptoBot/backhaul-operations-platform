import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { assignDriver, dispatchLoad, DispatchError } from "@/server/tl/dispatch";
import { assignFromQueue, usualPayOf } from "@/server/tl/suggest";

/**
 * Dispatch queue review, Phase 2: pay stays with billing. Someone who may not see driver pay never puts the usual pay over the pay billing set for this load, is never shown a pay figure in a
 * reason, and a mile change at the same rate is not a new offer.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/dq-pay.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";

describe.skipIf(!run)("pay stays with billing on the Dispatch queue", () => {
  const startedAt = new Date();
  let loadId = "";
  let alexId = "";
  let otherId = "";
  let miles = 0;
  const savedPay: Array<{ id: string; defaultPayKind: string | null; defaultPayRate: unknown; active: boolean }> = [];

  const reset = async () => {
    await prisma.assignment.deleteMany({ where: { loadId } });
    await prisma.bridgeOutbox.deleteMany({ where: { loadId } });
    await prisma.load.update({ where: { id: loadId }, data: { status: "draft", loadedMiles: miles } });
  };

  beforeAll(async () => {
    const load = await prisma.load.findFirstOrThrow({ where: { loadNumber: "DM-40001" } });
    loadId = load.id;
    miles = Number(load.loadedMiles);
    alexId = (await prisma.driver.findFirstOrThrow({ where: { name: "Alex Rivera" } })).id;
    const today = new Date();
    otherId = (
      await prisma.driver.findFirstOrThrow({
        where: { workspaceId: load.workspaceId, active: true, id: { not: alexId }, AND: [{ OR: [{ cdlExpiry: null }, { cdlExpiry: { gt: today } }] }, { OR: [{ medicalCardExpiry: null }, { medicalCardExpiry: { gt: today } }] }] }
      })
    ).id;
    for (const id of [alexId, otherId]) savedPay.push(await prisma.driver.findUniqueOrThrow({ where: { id }, select: { id: true, defaultPayKind: true, defaultPayRate: true, active: true } }));
    await prisma.driver.update({ where: { id: alexId }, data: { defaultPayKind: "cpm", defaultPayRate: 0.5 } });
    await prisma.driver.update({ where: { id: otherId }, data: { defaultPayKind: "cpm", defaultPayRate: 0.55 } });
    await reset();
  });

  afterAll(async () => {
    await reset();
    for (const d of savedPay) await prisma.driver.update({ where: { id: d.id }, data: { defaultPayKind: d.defaultPayKind, defaultPayRate: d.defaultPayRate as never, active: d.active } });
    await prisma.auditEvent.deleteMany({ where: { loadId, createdAt: { gte: startedAt } } });
    await prisma.assignmentEvent.deleteMany({ where: { loadId, createdAt: { gte: startedAt } } });
  });

  test("M2: the same driver keeps the pay billing set for this load; another driver gets their usual pay", async () => {
    await reset();
    // Billing sets this load's own pay for Alex, above his usual.
    await assignDriver({ loadId, driverId: alexId, pay: { kind: "cpm", rate: 0.62 }, overrideReason: "pay test" });
    // A dispatcher without billing re-saves Alex: whatever the request says, the load's own pay stays.
    expect(await assignFromQueue({ loadId, driverId: alexId, payKind: "cpm", rate: "0.99", overrideReason: "pay test" }, { usualPayOnly: true })).toEqual({ ok: true });
    expect(Number((await prisma.assignment.findUniqueOrThrow({ where: { loadId } })).payRate)).toBe(0.62);
    // Another driver: their usual pay, not the one on the load.
    expect(await assignFromQueue({ loadId, driverId: otherId, payKind: "cpm", rate: "0.99", overrideReason: "pay test" }, { usualPayOnly: true })).toEqual({ ok: true });
    const a = await prisma.assignment.findUniqueOrThrow({ where: { loadId } });
    expect([a.driverId, Number(a.payRate)]).toEqual([otherId, 0.55]);
  });

  test("M2: a pay change on a sent load asks its reason without naming a pay to someone who may not see it", async () => {
    await reset();
    await assignDriver({ loadId, driverId: alexId, pay: { kind: "cpm", rate: 0.62 }, overrideReason: "pay test" });
    await dispatchLoad(loadId);
    const hidden = (await assignDriver({ loadId, driverId: alexId, pay: { kind: "cpm", rate: 0.7 }, seesPay: false }).catch((e: unknown) => e)) as DispatchError;
    const need = hidden.needs.find((n) => n.code === "pay_changed")!;
    expect(need.message).toContain("at a different pay");
    expect(need.message).not.toMatch(/\$|0\.62/);
    // Billing still sees what it was sent at.
    const shown = (await assignDriver({ loadId, driverId: alexId, pay: { kind: "cpm", rate: 0.7 } }).catch((e: unknown) => e)) as DispatchError;
    expect(shown.needs.find((n) => n.code === "pay_changed")!.message).toContain("0.62");
  });

  test("m14: a mile change at the same rate is not a new offer: no reason, still sent, the estimate brought up to date", async () => {
    await reset();
    await assignDriver({ loadId, driverId: alexId, pay: { kind: "cpm", rate: 0.62 }, overrideReason: "pay test" });
    await dispatchLoad(loadId);
    const before = await prisma.assignment.findUniqueOrThrow({ where: { loadId } });
    await prisma.load.update({ where: { id: loadId }, data: { loadedMiles: miles + 40 } });
    await assignDriver({ loadId, driverId: alexId, pay: { kind: "cpm", rate: 0.62 } });
    const after = await prisma.assignment.findUniqueOrThrow({ where: { loadId } });
    expect([after.status, after.assignmentVersion]).toEqual(["dispatched", before.assignmentVersion]);
    expect(Number(after.payEstimate)).toBeCloseTo(Number(before.payEstimate) + 40 * 0.62, 2);
    expect(await prisma.bridgeOutbox.count({ where: { loadId, kind: "reassign_old" } })).toBe(0);
  });

  test("m12: the usual pay of an inactive driver is not looked up by id", async () => {
    await prisma.driver.update({ where: { id: otherId }, data: { active: false } });
    try {
      expect(await usualPayOf(otherId)).toEqual({ kind: "none" });
    } finally {
      await prisma.driver.update({ where: { id: otherId }, data: { active: true } });
    }
  });

  test("m7/m12: assignFromQueue refuses hex, exponent and zero rates through parsePayRate", async () => {
    await reset();
    for (const bad of ["0x10", "1e3", "Infinity", "0", "-1", ""]) {
      expect(await assignFromQueue({ loadId, driverId: alexId, payKind: "cpm", rate: bad, overrideReason: "pay test" })).toEqual({ ok: false, error: "Type the pay rate, above zero." });
    }
    expect(await prisma.assignment.findUnique({ where: { loadId } })).toBeNull();
  });
});
