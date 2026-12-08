import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { getTruckHistory, HISTORY_CAP } from "@/server/tl/asset-history";
import { saveTruck, truckFormFingerprint } from "@/server/tl/fleet";
import { commitImport, previewImport } from "@/server/tl/import";
import { currentWorkspaceId } from "@/server/tl/workspace";

/**
 * Trucks plan Phase 4: a truck's VIN is one vehicle on the desk (form, file, under the lock), the other truck is named only to someone who may see it, the VIN is part of the form's
 * fingerprint and its history; a truck's history says when a kind has more than it shows.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/trucks-vin.integration.test.ts
 * Makes its own terminals ("TKV Dallas", "TKV Houston"), trucks (named "TKV "), check calls and audit rows, and removes them afterwards.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const TAG = "TKV ";
const DAL = "TKV Dallas";
const HOU = "TKV Houston";
const NOW = new Date("2026-12-07T18:00:00Z");
const VIN_A = "1M8GDM9AXKP042788";
const VIN_B = "11111111111111111";
const VIN_C = "2HGFG12698H500001";

describe.skipIf(!run)("Trucks plan Phase 4: VINs and the history's caps", () => {
  const ws = currentWorkspaceId();
  const ids: Record<string, string> = {};
  const form = (name: string, over: Record<string, unknown> = {}) => ({ name: `${TAG}${name}`, type: "box_truck", mpg: "10", fuelType: "diesel", ...over });

  beforeAll(async () => {
    for (const name of [DAL, HOU]) await prisma.terminal.create({ data: { workspaceId: ws, name } });
    ids.dal = (await prisma.vehicle.create({ data: { workspaceId: ws, name: `${TAG}Dal`, terminal: DAL, vin: VIN_A } })).id;
    ids.hou = (await prisma.vehicle.create({ data: { workspaceId: ws, name: `${TAG}Hou`, terminal: HOU, vin: VIN_B } })).id;
    ids.old = (await prisma.vehicle.create({ data: { workspaceId: ws, name: `${TAG}Old`, terminal: DAL, vin: VIN_C, archivedAt: NOW, active: false } })).id;
  });

  afterAll(async () => {
    const all = (await prisma.vehicle.findMany({ where: { workspaceId: ws, name: { startsWith: TAG } }, select: { id: true } })).map((v) => v.id);
    await prisma.checkCall.deleteMany({ where: { vehicleId: { in: all } } });
    await prisma.auditEvent.deleteMany({ where: { workspaceId: ws, OR: [{ entityId: { in: all } }, { summary: { contains: TAG } }, { summary: { contains: "tkv.csv" } }] } });
    await prisma.vehicle.deleteMany({ where: { id: { in: all } } });
    await prisma.terminal.deleteMany({ where: { workspaceId: ws, name: { startsWith: TAG } } });
  });

  test("4.1 a VIN on another truck is refused; the other truck is named only inside the person's terminals", async () => {
    expect(await saveTruck(form("New", { terminal: DAL, vin: VIN_A.toLowerCase() }), null, NOW, { allowed: [DAL] })).toEqual({ ok: false, errors: { vin: `That VIN is already on ${TAG}Dal.` } });
    expect(await saveTruck(form("New", { terminal: DAL, vin: VIN_B }), null, NOW, { allowed: [DAL] })).toEqual({ ok: false, errors: { vin: "That VIN is already on another truck on this desk." } });
    expect(await saveTruck(form("New", { terminal: DAL, vin: VIN_C }), null, NOW, { allowed: null })).toMatchObject({ ok: false, errors: { vin: expect.stringContaining("which is archived") } });
    expect(await saveTruck(form("Dal", { terminal: DAL, vin: VIN_B }), ids.dal!, NOW, { allowed: null })).toMatchObject({ ok: false, errors: { vin: `That VIN is already on ${TAG}Hou.` } });
    // Its own VIN is no clash, and a fresh one saves, tidied.
    expect(await saveTruck(form("Dal", { terminal: DAL, vin: VIN_A, mpg: "9" }), ids.dal!, NOW, { allowed: null })).toMatchObject({ ok: true, changed: true });
    expect(await saveTruck(form("New", { terminal: DAL, vin: "1hgbh41jxmn109186" }), null, NOW, { allowed: [DAL] })).toMatchObject({ ok: true });
    expect((await prisma.vehicle.findFirstOrThrow({ where: { workspaceId: ws, name: `${TAG}New` } })).vin).toBe("1HGBH41JXMN109186");
  });

  test("4.1 the VIN is in the form's fingerprint and in the change written to the log", async () => {
    const before = truckFormFingerprint(await prisma.vehicle.findUniqueOrThrow({ where: { id: ids.dal! } }));
    await prisma.vehicle.update({ where: { id: ids.dal! }, data: { vin: null } });
    expect(truckFormFingerprint(await prisma.vehicle.findUniqueOrThrow({ where: { id: ids.dal! } }))).not.toBe(before);
    expect(await saveTruck(form("Dal", { terminal: DAL, vin: VIN_A, mpg: "9" }), ids.dal!, NOW, { allowed: null })).toMatchObject({ ok: true, changed: true });
    const row = await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: ws, entityId: ids.dal!, action: "truck_changed" }, orderBy: { createdAt: "desc" } });
    expect(row.summary).toContain("vin");
    expect(row.after).toMatchObject({ VIN: VIN_A });
  });

  test("4.1 a file with VINs: stored tidied, a VIN on the desk (archived too) is a problem row", async () => {
    const csv = ["Name,Terminal,VIN", `${TAG}Imp 1,${DAL},2hgfg1269-8h500002`, `${TAG}Imp 2,${DAL},${VIN_C}`, `${TAG}Imp 3,${DAL},${VIN_B}`].join("\n");
    const p = await previewImport("trucks", csv, ws, { allowed: [DAL] });
    expect(p).toMatchObject({ ok: true, ready: 1, problemCount: 2 });
    if (p.ok) expect(JSON.stringify(p.problems)).not.toContain(`${TAG}Hou`);
    expect(await commitImport("trucks", csv, "tkv.csv", NOW, ws, { allowed: [DAL] })).toMatchObject({ ok: true, created: 1, skipped: 2 });
    expect((await prisma.vehicle.findFirstOrThrow({ where: { workspaceId: ws, name: `${TAG}Imp 1` } })).vin).toBe("2HGFG12698H500002");
  });

  test("4.5 a truck's history reads one more than it shows and says which kinds have more", async () => {
    const id = ids.hou!;
    const at = (i: number) => new Date(NOW.getTime() - (i + 1) * 60_000);
    const call = (i: number) => ({ workspaceId: ws, vehicleId: id, at: at(i), place: "Dallas, TX", status: "rolling", loggedBy: "test" });
    await prisma.checkCall.createMany({ data: Array.from({ length: HISTORY_CAP.calls }, (_, i) => call(i)) as never });
    const exact = await getTruckHistory(id, 7, ws, NOW, null);
    expect(exact?.capped).toBeUndefined();
    expect(exact?.entries.filter((e) => e.kind === "call")).toHaveLength(HISTORY_CAP.calls);
    await prisma.checkCall.create({ data: call(HISTORY_CAP.calls) as never });
    const over = await getTruckHistory(id, 7, ws, NOW, null);
    expect(over?.capped).toEqual({ calls: HISTORY_CAP.calls });
    expect(over?.entries.filter((e) => e.kind === "call")).toHaveLength(HISTORY_CAP.calls);
  });
});
