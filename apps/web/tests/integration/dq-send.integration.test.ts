import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { assignDriver, dispatchLoad, DispatchError } from "@/server/tl/dispatch";

/**
 * Dispatch queue review, Phase 3: send checks the driver and the truck again. Assigned while cleared, then the card lapses, the driver is made inactive or the truck archived: the send is
 * refused in the desk's words and nothing goes to the phone.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/dq-send.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";

describe.skipIf(!run)("send checks the driver again", () => {
  const startedAt = new Date();
  let loadId = "";
  let driver = { id: "", name: "", medicalCardExpiry: null as Date | null, active: true };
  let vehicleId: string | null = null;

  const reset = async () => {
    await prisma.assignment.deleteMany({ where: { loadId } });
    await prisma.bridgeOutbox.deleteMany({ where: { loadId } });
    await prisma.load.update({ where: { id: loadId }, data: { status: "draft" } });
    await prisma.driver.update({ where: { id: driver.id }, data: { medicalCardExpiry: driver.medicalCardExpiry, active: driver.active } });
    if (vehicleId) await prisma.vehicle.update({ where: { id: vehicleId }, data: { archivedAt: null } });
  };

  beforeAll(async () => {
    const load = await prisma.load.findFirstOrThrow({ where: { loadNumber: "DM-40001" } });
    loadId = load.id;
    vehicleId = load.vehicleId;
    const d = await prisma.driver.findFirstOrThrow({ where: { name: "Alex Rivera" }, select: { id: true, name: true, medicalCardExpiry: true, active: true } });
    driver = d;
    await reset();
  });

  afterAll(async () => {
    await reset();
    await prisma.auditEvent.deleteMany({ where: { loadId, createdAt: { gte: startedAt } } });
    await prisma.assignmentEvent.deleteMany({ where: { loadId, createdAt: { gte: startedAt } } });
  });

  const assignThen = async (change: () => Promise<unknown>) => {
    await reset();
    await assignDriver({ loadId, driverId: driver.id, pay: { kind: "cpm", rate: 0.6 }, overrideReason: "send test" });
    await change();
    const got = (await dispatchLoad(loadId).catch((e: unknown) => e)) as DispatchError;
    expect(got).toBeInstanceOf(DispatchError);
    expect((await prisma.assignment.findUniqueOrThrow({ where: { loadId } })).status).toBe("draft");
    expect(await prisma.bridgeOutbox.count({ where: { loadId } })).toBe(0);
    return got;
  };

  test("a medical card that lapsed after the assign refuses the send", async () => {
    const got = await assignThen(() => prisma.driver.update({ where: { id: driver.id }, data: { medicalCardExpiry: new Date(Date.now() - 86_400_000) } }));
    expect([got.code, got.message]).toEqual(["driver_not_cleared", `${driver.name}: Medical card expired.`]);
  });

  test("a driver made inactive after the assign refuses the send", async () => {
    const got = await assignThen(() => prisma.driver.update({ where: { id: driver.id }, data: { active: false } }));
    expect(got.code).toBe("driver_not_found");
  });

  test("a truck archived after the assign refuses the send", async () => {
    expect(vehicleId).not.toBeNull();
    const got = await assignThen(() => prisma.vehicle.update({ where: { id: vehicleId! }, data: { archivedAt: new Date() } }));
    expect(got.code).toBe("load_not_assignable");
    expect(got.message).toContain("is archived");
  });

  test("a cleared driver still goes", async () => {
    await reset();
    await assignDriver({ loadId, driverId: driver.id, pay: { kind: "cpm", rate: 0.6 }, overrideReason: "send test" });
    expect((await dispatchLoad(loadId)).assignment.status).toBe("dispatched");
  });
});
