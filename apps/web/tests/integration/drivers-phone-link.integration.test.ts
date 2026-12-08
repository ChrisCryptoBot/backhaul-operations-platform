import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { hashInviteCode } from "@/lib/driver-link";
import { endLinkOfInactiveDriver, issueDriverInvite, pullDriverLinks } from "@/server/bridge/links";
import { memoryTransport } from "@/server/bridge/transport";
import { saveDriver, setDriverActive } from "@/server/tl/fleet";
import { currentWorkspaceId } from "@/server/tl/workspace";

/**
 * Drivers plan Phase 1: the phone link is the only way to a driver's phone.
 *   1.1 the driver form has no phone account: one posted anyway is not written.
 *   1.2 taking a driver out of service ends their link (with the bridge, without it, and a code claimed after they were taken out).
 *   1.3 the pull pages through every live link, and finds an old end however many other ended rows the fleet has.
 *   1.4 a code is not made for a driver whose phone already claimed one the cron has not pulled.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/drivers-phone-link.integration.test.ts
 * Makes its own drivers (named "DPL "), and removes them, their codes and their audit rows afterwards.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const TAG = "DPL ";

describe.skipIf(!run)("Drivers plan Phase 1: the phone link", () => {
  const ws = currentWorkspaceId();
  const startedAt = new Date();
  let savedOrg: string | null = null;
  const made: string[] = [];
  const driver = async (name: string, over: Record<string, unknown> = {}) => {
    const d = await prisma.driver.create({ data: { workspaceId: ws, name: `${TAG}${name}`, cdlExpiry: new Date("2031-01-31"), medicalCardExpiry: new Date("2031-01-31"), ...over } });
    made.push(d.id);
    return d.id;
  };
  const row = (id: string) => prisma.driver.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    savedOrg = (await prisma.workspace.findUniqueOrThrow({ where: { id: ws }, select: { bridgeOrgId: true } })).bridgeOrgId;
  });

  afterAll(async () => {
    await prisma.driverLinkInvite.deleteMany({ where: { driverId: { in: made } } });
    await prisma.auditEvent.deleteMany({ where: { workspaceId: ws, createdAt: { gte: startedAt }, OR: [{ entityId: { in: made } }, { summary: { startsWith: TAG } }] } });
    await prisma.driver.deleteMany({ where: { id: { in: made } } });
    await prisma.workspace.update({ where: { id: ws }, data: { bridgeOrgId: savedOrg } });
  });

  test("1.1 a phone account posted with the driver form is not written, and the change log has no phone account", async () => {
    const id = await driver("Form", { phoneUserId: "user_dpl_form" });
    const out = await saveDriver({ name: `${TAG}Form`, phone: "555-0142", cdlExpiry: "2031-01-31", medicalCardExpiry: "2031-01-31", phoneUserId: "user_someone_else" }, id, new Date(), { canPayout: true, allowed: null });
    expect(out).toMatchObject({ ok: true, changed: true });
    expect((await row(id)).phoneUserId).toBe("user_dpl_form");
    const changed = await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: ws, action: "driver_changed", summary: { startsWith: `${TAG}Form` }, createdAt: { gte: startedAt } } });
    expect(JSON.stringify(changed.after)).not.toContain("Phone account");
    // Clearing it from the form does nothing either: only the link ends it.
    await saveDriver({ name: `${TAG}Form`, phone: "", phoneUserId: "" }, id, new Date(), { canPayout: true, allowed: null });
    expect((await row(id)).phoneUserId).toBe("user_dpl_form");
  });

  test("1.2 taking a linked driver out of service ends the link on the bridge and keeps the 60-day statement window", async () => {
    const t = memoryTransport();
    const id = await driver("Linked");
    const code = await issueDriverInvite(t, { driverId: id, role: "company" });
    if (!code.ok) throw new Error(code.error);
    expect(t.claim(hashInviteCode(code.code), "user_dpl_linked", new Date())).toBe("ok");
    await pullDriverLinks(t);
    expect((await row(id)).phoneUserId).toBe("user_dpl_linked");

    expect(await setDriverActive(id, false, new Date(), { allowed: null, reason: "Left the fleet" })).toEqual({ ok: true });
    expect(await endLinkOfInactiveDriver(t, { driverId: id })).toEqual({ ok: true, unlinked: true });
    const d = await row(id);
    expect(d).toMatchObject({ active: false, phoneUserId: null, lastPhoneUserId: "user_dpl_linked" });
    expect(d.unlinkedAt).not.toBeNull();
    expect(t.links.find((l) => l.desk_driver_id === id)).toMatchObject({ ended_by: "desk" });
    expect(t.links.find((l) => l.desk_driver_id === id)!.revoked_at).not.toBeNull();
    expect(await prisma.auditEvent.count({ where: { workspaceId: ws, entityId: id, action: "driver_unlinked" } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { workspaceId: ws, action: "driver_deactivated", summary: { startsWith: `${TAG}Linked` } } })).toBe(1);
  });

  test("1.2 with no bridge on the server, a code still out is withdrawn and nothing is called", async () => {
    const t = memoryTransport();
    const id = await driver("Pending");
    const code = await issueDriverInvite(t, { driverId: id, role: "company" });
    if (!code.ok) throw new Error(code.error);
    await setDriverActive(id, false, new Date(), { allowed: null, reason: "Left the fleet" });
    expect(await endLinkOfInactiveDriver(null, { driverId: id })).toEqual({ ok: true, unlinked: false });
    expect(await prisma.driverLinkInvite.count({ where: { driverId: id, revokedAt: null } })).toBe(0);
    // A driver with nothing out has nothing to end, with or without the bridge.
    const none = await driver("Nothing out");
    await setDriverActive(none, false, new Date(), { allowed: null, reason: "Left the fleet" });
    expect(await endLinkOfInactiveDriver(t, { driverId: none })).toEqual({ ok: true, unlinked: false });
  });

  test("1.2 the bridge down at deactivation: the deactivation stands, and a code claimed afterwards is ended by the next pull, never linked", async () => {
    let down = false;
    const t = memoryTransport({ down: () => down });
    const id = await driver("Late claim");
    const code = await issueDriverInvite(t, { driverId: id, role: "owner_op_leased" });
    if (!code.ok) throw new Error(code.error);
    await setDriverActive(id, false, new Date(), { allowed: null, reason: "Left the fleet" });
    down = true;
    expect((await endLinkOfInactiveDriver(t, { driverId: id })).ok).toBe(false);
    expect((await row(id)).active).toBe(false);
    down = false;
    expect(t.claim(hashInviteCode(code.code), "user_dpl_late", new Date())).toBe("ok");
    expect(await pullDriverLinks(t)).toMatchObject({ linked: 0, flagged: 1 });
    expect((await row(id)).phoneUserId).toBeNull();
    expect(t.links.find((l) => l.desk_driver_id === id)).toMatchObject({ ended_by: "desk", claimed_by: "user_dpl_late" });
    // Ended on the bridge, so the next pull has nothing to do.
    expect(await pullDriverLinks(t)).toMatchObject({ linked: 0, unlinked: 0, flagged: 0 });
  });

  test("1.3 the pull reads past 500 live links and finds an old end among many ended rows", async () => {
    const t = memoryTransport();
    const org = `desk_${ws}`;
    const linkedLate = await driver("Past 500");
    const endedLong = await driver("Ended long ago", { phoneUserId: "user_dpl_old" });
    const base = { org_id: org, driver_role: "owner_op_leased", claimed_at: "2026-01-01T00:00:00.000Z", code_hash: "x", expires_at: "2026-01-08T00:00:00.000Z", carrier_name: "C" };
    // 600 live links for drivers this desk does not have (ignored), and the one that matters sorting last by id.
    for (let k = 0; k < 600; k += 1) t.links.push({ ...base, id: `p-${String(k).padStart(4, "0")}`, desk_driver_id: `ghost-${k}`, claimed_by: `user_ghost_${k}`, revoked_at: null, ended_by: null });
    t.links.push({ ...base, id: "p-9999", desk_driver_id: linkedLate, claimed_by: "user_dpl_past500", revoked_at: null, ended_by: null });
    // 600 ended rows for other drivers, and this driver's end, years before any of them.
    for (let k = 0; k < 600; k += 1) t.links.push({ ...base, id: `e-${String(k).padStart(4, "0")}`, desk_driver_id: `gone-${k}`, claimed_by: `user_gone_${k}`, revoked_at: "2026-06-01T00:00:00.000Z", ended_by: "driver" });
    t.links.push({ ...base, id: "e-old", desk_driver_id: endedLong, claimed_by: "user_dpl_old", revoked_at: "2021-03-01T00:00:00.000Z", ended_by: "driver" });

    const got = await pullDriverLinks(t);
    expect(got.linked).toBe(1);
    expect(got.unlinked).toBe(1);
    expect((await row(linkedLate)).phoneUserId).toBe("user_dpl_past500");
    expect((await row(endedLong)).phoneUserId).toBeNull();
    expect(await pullDriverLinks(t)).toMatchObject({ linked: 0, unlinked: 0 });
  });

  test("1.4 a code claimed but not yet pulled stops a second code: the issue reads the claim first", async () => {
    const t = memoryTransport();
    const id = await driver("Unpulled");
    const a = await issueDriverInvite(t, { driverId: id, role: "company" });
    if (!a.ok) throw new Error(a.error);
    expect(t.claim(hashInviteCode(a.code), "user_dpl_unpulled", new Date())).toBe("ok");
    // No cron has run; the dispatcher asks for another code.
    expect(await issueDriverInvite(t, { driverId: id, role: "company" })).toEqual({ ok: false, error: "This driver's phone is already linked. End that link first." });
    expect((await row(id)).phoneUserId).toBe("user_dpl_unpulled");
    expect(t.links.filter((l) => l.desk_driver_id === id)).toHaveLength(1);
  });
});
