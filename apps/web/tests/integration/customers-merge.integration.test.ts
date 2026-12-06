import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { BLANK_CUSTOMER } from "@/lib/customer";
import { mergeCustomers, saveCustomer } from "@/server/tl/customers";
import { listCustomerAudit } from "@/server/tl/audit";
import { backSolicitCaution, brokeredBefore, saveBackSolicitMonths, sameplace, telling } from "@/server/tl/back-solicit";

/**
 * Customers review Phase 3 on the demo database:
 *   - 3a merge: the source's loads (linked any status and deleted ones too, or its name unlinked) move to the target with its name and link; a saved quote takes the name and no
 *     link; the target takes what it lacks; two different MCs need a tick; a limited person cannot merge records whose loads reach outside their terminals; one audit event.
 *   - 3c: the caution about working direct with a place first hauled for through a broker: off while the look-back is blank, generic dock words never match, said (never refused)
 *     when a shipper is added.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/customers-merge.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "cm-w";
const NOW = new Date();
const days = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

async function wipe(id: string) {
  await prisma.driverLedgerEntry.deleteMany({ where: { workspace: { id } } });
  await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspace: { id } } }, { driver: { workspace: { id } } }] } });
  await prisma.workspace.deleteMany({ where: { id } });
}

describe("the caution's name rule", () => {
  test("a dock name is a customer when every telling word is in it; generic dock words and numbers never match on their own", () => {
    expect(telling("Acme Foods Distribution Center #4")).toEqual(["acme", "foods"]);
    expect(sameplace("Acme Foods", "ACME FOODS DC 4")).toBe(true);
    expect(sameplace("Acme Foods, Inc.", "Acme Foods Warehouse")).toBe(true);
    expect(sameplace("Acme", "Acme Foods DC")).toBe(true);
    expect(sameplace("Acme Foods", "Acme Paper")).toBe(false);
    expect(sameplace("Distribution Center", "Distribution Center 9")).toBe(false);
    expect(sameplace("The Warehouse", "Warehouse 12")).toBe(false);
  });
});

describe.skipIf(!run)("merge and working direct, on the demo database", () => {
  const t = { dallas: "", memphis: "" };
  beforeAll(async () => {
    await wipe(W);
    await prisma.workspace.create({ data: { id: W, name: "CM fleet", plan: "enterprise" } });
    t.dallas = (await prisma.vehicle.create({ data: { workspaceId: W, name: "CM Dallas Truck", terminal: "Dallas" } })).id;
    t.memphis = (await prisma.vehicle.create({ data: { workspaceId: W, name: "CM Memphis Truck", terminal: "Memphis" } })).id;
  });
  afterAll(async () => {
    await wipe(W);
  });

  const load = (n: string, broker: string | null, over: Record<string, unknown> = {}) =>
    prisma.load.create({ data: { workspaceId: W, loadNumber: n, brokerName: broker, status: "completed", quotedRevenue: 1000, completedAt: days(3), vehicleId: t.dallas, ...over } });
  const row = (id: string) => prisma.load.findUniqueOrThrow({ where: { id }, select: { brokerName: true, customerId: true } });

  test("merge moves every load of the source to the target, fills what the target lacks, removes the source, and is one audit event", async () => {
    const src = await prisma.customer.create({ data: { workspaceId: W, name: "CM Redwood Load Partner", kind: "broker", mcNumber: "384859", apEmail: "ap@redwood.example", notes: "Typo record" } });
    const dst = await prisma.customer.create({ data: { workspaceId: W, name: "CM Redwood Load Partners", kind: "broker", defaultPayTermsDays: 30 } });
    const linked = await load("CM-1", "CM Redwood Load Partner", { customerId: src.id });
    const gone = await load("CM-2", "CM Redwood Load Partner", { customerId: src.id, deletedAt: NOW });
    const unlinked = await load("CM-3", "cm redwood load partner");
    const quote = await load("CM-Q", "CM Redwood Load Partner", { status: "quote", completedAt: null });
    // A quote saved while quotes still carried a link: it takes the name and loses the link, never the target's id.
    const linkedQuote = await load("CM-Q2", "CM Redwood Load Partner", { status: "quote", completedAt: null, customerId: src.id });
    const out = await mergeCustomers(src.id, dst.id, NOW, W, { allowed: null });
    expect(out).toEqual({ ok: true, id: dst.id, moved: 2 });
    for (const l of [linked, gone, unlinked]) expect(await row(l.id)).toEqual({ brokerName: "CM Redwood Load Partners", customerId: dst.id });
    for (const q of [quote, linkedQuote]) expect(await row(q.id)).toEqual({ brokerName: "CM Redwood Load Partners", customerId: null });
    expect(await prisma.customer.findUnique({ where: { id: src.id } })).toBeNull();
    expect(await prisma.customer.findUniqueOrThrow({ where: { id: dst.id } })).toMatchObject({ mcNumber: "384859", apEmail: "ap@redwood.example", defaultPayTermsDays: 30, notes: "Typo record" });
    const ev = await prisma.auditEvent.findMany({ where: { workspaceId: W, action: "customer_merged" } });
    expect(ev).toHaveLength(1);
    expect(ev[0]!).toMatchObject({ entityId: dst.id, summary: "CM Redwood Load Partner merged into CM Redwood Load Partners; 2 loads moved" });
    // The record's Changes card (m4): its own events by id, older id-less ones by the name they begin with, never a longer name's.
    await prisma.auditEvent.createMany({
      data: [
        { workspaceId: W, entity: "customer", action: "customer_changed", summary: "CM Redwood Load Partners: changed notes", actor: "test", createdAt: days(9) },
        { workspaceId: W, entity: "customer", action: "customer_changed", summary: "CM Redwood Load Partners Co: changed notes", actor: "test", createdAt: days(8) }
      ]
    });
    expect((await listCustomerAudit(dst.id, "CM Redwood Load Partners", 8, W)).map((e) => e.summary)).toEqual(["CM Redwood Load Partner merged into CM Redwood Load Partners; 2 loads moved", "CM Redwood Load Partners: changed notes"]);
  });

  test("two different MCs are likely two companies: refused until the tick; the same record is refused; a limited person cannot merge across terminals", async () => {
    const a = await prisma.customer.create({ data: { workspaceId: W, name: "CM Alpha", kind: "broker", mcNumber: "111111" } });
    const b = await prisma.customer.create({ data: { workspaceId: W, name: "CM Alpha Logistics", kind: "broker", mcNumber: "222222" } });
    expect(await mergeCustomers(a.id, a.id, NOW, W, { allowed: null })).toMatchObject({ ok: false });
    expect(await mergeCustomers(a.id, b.id, NOW, W, { allowed: null })).toMatchObject({ ok: false, mcClash: { source: "111111", target: "222222" } });
    expect(await prisma.customer.count({ where: { id: { in: [a.id, b.id] } } })).toBe(2);
    await load("CM-A1", "CM Alpha", { customerId: a.id, vehicleId: t.memphis });
    await load("CM-B1", "CM Alpha Logistics", { customerId: b.id });
    expect(await mergeCustomers(a.id, b.id, NOW, W, { allowed: ["Dallas"], differentMcOk: true })).toMatchObject({ ok: false });
    expect(await mergeCustomers(a.id, b.id, NOW, W, { allowed: null, differentMcOk: true })).toMatchObject({ ok: true, moved: 1 });
    expect((await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "customer_merged", entityId: b.id } })).summary).toContain("merged on purpose");
  });

  test("working direct: off while the look-back is blank; then a shipper added that the desk hauled for through a broker is said, not refused", async () => {
    const broker = await prisma.customer.create({ data: { workspaceId: W, name: "CM Big Broker", kind: "broker" } });
    const viaBroker = await load("CM-D1", "CM Big Broker", {
      customerId: broker.id,
      completedAt: days(40),
      stops: { create: [{ stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", facilityName: "Zephyr Foods DC #4" }, { stopSequence: 2, stopType: "delivery", stopRole: "delivery", addressString: "Tulsa, OK", facilityName: "Distribution Center" }] }
    });
    expect(await brokeredBefore("Zephyr Foods", NOW, W)).toBeNull();
    expect(await saveBackSolicitMonths("0x10", NOW, W)).toMatchObject({ ok: false });
    expect(await saveBackSolicitMonths("1", NOW, W)).toEqual({ ok: true, changed: true });
    expect(await brokeredBefore("Zephyr Foods", NOW, W)).toBeNull(); // 40 days ago is outside one month
    expect(await saveBackSolicitMonths("12", NOW, W)).toEqual({ ok: true, changed: true });
    expect(await brokeredBefore("Zephyr Foods", NOW, W)).toMatchObject({ facility: "Zephyr Foods DC #4", broker: "CM Big Broker", loadNumber: viaBroker.loadNumber });
    expect(await brokeredBefore("Distribution Center", NOW, W)).toBeNull();
    expect(await backSolicitCaution("Zephyr Foods", NOW, W)).toMatch(/^You hauled for Zephyr Foods DC #4 through CM Big Broker, last on .+ \(CM-D1\)\. Check your agreement with CM Big Broker/);
    const added = await saveCustomer({ ...BLANK_CUSTOMER, name: "Zephyr Foods", kind: "shipper" }, null, NOW, W, { allowed: null });
    expect(added).toMatchObject({ ok: true, changed: true, caution: expect.stringContaining("through CM Big Broker") });
    const asBroker = await saveCustomer({ ...BLANK_CUSTOMER, name: "Zephyr Foods Brokerage", kind: "broker" }, null, NOW, W, { allowed: null });
    expect(asBroker).not.toHaveProperty("caution");
    expect(await saveBackSolicitMonths("", NOW, W)).toEqual({ ok: true, changed: true });
    expect(await brokeredBefore("Zephyr Foods", NOW, W)).toBeNull();
  });
});
