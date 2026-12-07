import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { BLANK_QUOTE, type QuoteValues } from "@/lib/quote";
import { toEditValues, type LoadEditValues } from "@/lib/load-edit";
import { applyPayment, invoiceLoad, markLoadPaid, undoPaid } from "@/server/tl/invoicing";
import { linkInvoicesToCustomers } from "@/server/tl/invoice-records";
import { customerCredits, customerExposure, markCreditRefunded, saveCustomerCreditTerms } from "@/server/tl/customer-credit";
import { bookQuote } from "@/server/tl/quote";
import { saveLoadDetails } from "@/server/tl/edit";
import { saveCostProfile, saveTruck } from "@/server/tl/fleet";
import { stopClocksOf } from "@/server/tl/stop-clock";

/**
 * Invoices review, row 5, Phase 3 (plan hazy-skipping-quilt): the customer's money.
 *   3.1 An invoice names the customer record it bills, at issue; the backfill links the ones made before.
 *   3.2 Money over an invoice kept as the customer's credit; spent on their own invoices (never another's); a remittance's remainder kept for a customer named; refunded by hand.
 *       Undo: taking back a payment that left a credit voids it, refused once any of it is used; taking back a payment from credit puts the money back on the credit.
 *   3.3 Credit limit (a caution someone who bills passes with a reason) and credit hold (only an admin passes), at booking and when an unbilled load moves to the customer; audited.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run invoices-r5-phase3
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const WS = "demo-workspace";
const P = "IR5P3";
const NOW = new Date();
const FORM = { terms: "30", detention: false, lumper: "", layover: "", otherLabel: "", other: "" };
const BILL = { bill: true, admin: false };
const ADMIN = { bill: true, admin: true };

describe.skipIf(!run)("Invoices review Phase 3: the customer's money", () => {
  // Audits are stamped with NOW (the `at` passed in), so the window opens just before it.
  const startedAt = new Date(NOW.getTime() - 1000);
  const loads: Record<string, string> = {};
  let A = "";
  let B = "";
  let truck = "";
  const audits = (action: string) => prisma.auditEvent.findMany({ where: { workspaceId: WS, action, createdAt: { gte: startedAt } }, orderBy: { createdAt: "asc" } });
  const creditsOf = (customerId: string) => prisma.customerCredit.findMany({ where: { workspaceId: WS, customerId }, include: { uses: true }, orderBy: { createdAt: "asc" } });
  const invoiceOf = (loadId: string) => prisma.invoice.findFirstOrThrow({ where: { workspaceId: WS, kind: "invoice", status: { not: "void" }, loads: { some: { loadId } } } });

  const clean = async () => {
    const mine = await prisma.load.findMany({ where: { workspaceId: WS, OR: [{ loadNumber: { startsWith: `${P}-` } }, { brokerName: { startsWith: P } }, ...(truck ? [{ vehicleId: truck }] : [])] }, select: { id: true } });
    const ids = mine.map((l) => l.id);
    const customers = await prisma.customer.findMany({ where: { workspaceId: WS, name: { startsWith: P } }, select: { id: true } });
    await prisma.customerCredit.deleteMany({ where: { customerId: { in: customers.map((c) => c.id) } } });
    const invoices = await prisma.invoice.findMany({ where: { workspaceId: WS, OR: [{ loads: { some: { loadId: { in: ids } } } }, { number: { startsWith: P } }] }, select: { id: true } });
    await prisma.invoice.deleteMany({ where: { supplementOfId: { in: invoices.map((i) => i.id) } } });
    await prisma.invoice.deleteMany({ where: { id: { in: invoices.map((i) => i.id) } } });
    await prisma.loadPayment.deleteMany({ where: { loadId: { in: ids } } });
    await prisma.auditEvent.deleteMany({ where: { OR: [{ loadId: { in: ids } }, { createdAt: { gte: startedAt }, entity: { in: ["customer", "fleet", "settings", "invoice"] } }] } });
    await prisma.assignment.deleteMany({ where: { loadId: { in: ids } } });
    await prisma.load.deleteMany({ where: { id: { in: ids } } });
    await prisma.customer.deleteMany({ where: { id: { in: customers.map((c) => c.id) } } });
    await prisma.vehicle.deleteMany({ where: { workspaceId: WS, name: { startsWith: P } } });
  };

  beforeAll(async () => {
    await clean();
    A = (await prisma.customer.create({ data: { workspaceId: WS, name: `${P} Acme`, kind: "broker" } })).id;
    B = (await prisma.customer.create({ data: { workspaceId: WS, name: `${P} Bolt`, kind: "broker" } })).id;
    const make = async (n: string, customerId: string, name: string, over: Record<string, unknown> = {}) => {
      loads[n] = (await prisma.load.create({ data: { workspaceId: WS, loadNumber: `${P}-${n}`, brokerName: name, customerId, originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 200, status: "completed", completedAt: NOW, quotedRevenue: 1000, podNote: "Signed", ...over } as never })).id;
    };
    for (const n of ["A1", "A2", "A3"]) await make(n, A, `${P} Acme`);
    await make("B1", B, `${P} Bolt`);
    for (const n of ["A1", "A2", "A3", "B1"]) expect(await invoiceLoad(loads[n]!, { form: { ...FORM, number: `${P}-INV-${n}` } }, NOW, WS, null)).toMatchObject({ ok: true });
    const t = await saveTruck({ name: `${P} Truck`, type: "box_truck", mpg: "10", fuelType: "diesel" }, null);
    if (!t.ok) throw new Error("truck");
    truck = t.id;
    await saveCostProfile(truck, { monthlyInsurance: "800", monthlyAuthority: "100", monthlyPhoneSubscriptions: "60", monthlyLoanPayment: "0", estimatedMonthlyMiles: "7000", maintenanceReservePerMile: "0.15", tireReservePerMile: "0.04", lastFuelPricePerGallon: "3.9", driverHourlyTarget: "25", archetype: "solo_owner" });
  });
  afterAll(clean);

  test("3.1 an invoice names its customer record at issue; the backfill links one made before", async () => {
    expect((await invoiceOf(loads.A1!)).customerId).toBe(A);
    expect((await invoiceOf(loads.B1!)).customerId).toBe(B);
    const a2 = await invoiceOf(loads.A2!);
    await prisma.invoice.update({ where: { id: a2.id }, data: { customerId: null } });
    expect(await linkInvoicesToCustomers(prisma, WS, { apply: false })).toBeGreaterThanOrEqual(1);
    expect((await invoiceOf(loads.A2!)).customerId).toBeNull();
    expect(await linkInvoicesToCustomers(prisma, WS, { apply: true })).toBeGreaterThanOrEqual(1);
    expect((await invoiceOf(loads.A2!)).customerId).toBe(A);
  });

  test("3.2 money over an invoice is refused until it is billed or kept as the customer's credit; kept, it is a credit tied to the payment", async () => {
    expect(await markLoadPaid(loads.A1!, NOW, { amount: 1100 }, WS, null)).toMatchObject({ ok: false, needsOver: true });
    expect(await markLoadPaid(loads.A1!, NOW, { amount: 1100, over: { credit: true }, reference: "ACH 77" }, WS, null)).toMatchObject({ ok: true, credit: 100 });
    const [c] = await creditsOf(A);
    const pay = await prisma.invoicePayment.findFirstOrThrow({ where: { invoiceId: (await invoiceOf(loads.A1!)).id } });
    expect(c).toMatchObject({ source: "overpayment", status: "open", paymentId: pay.id, reference: "ACH 77" });
    expect(Number(c!.amount)).toBe(100);
    expect(Number(pay.amount)).toBe(1000);
    expect((await audits("customer_credit_kept")).length).toBe(1);
  });

  test("3.2 credit is spent on the customer's own open invoices only, never past what is left; the payment is marked as from credit", async () => {
    const other = await applyPayment({ total: 50, lines: [{ loadId: loads.B1!, amount: 50 }], fromCredit: { customerId: A } }, NOW, WS, null);
    expect(other).toMatchObject({ ok: false, error: expect.stringContaining("not") });
    expect(await applyPayment({ total: 150, lines: [{ loadId: loads.A3!, amount: 150 }], fromCredit: { customerId: A } }, NOW, WS, null)).toMatchObject({ ok: false, error: expect.stringContaining("credit left") });
    expect(await applyPayment({ total: 60, lines: [{ loadId: loads.A3!, amount: 60 }], fromCredit: { customerId: A } }, NOW, WS, null)).toMatchObject({ ok: true, applied: 1 });
    const a3 = await prisma.invoice.findFirstOrThrow({ where: { id: (await invoiceOf(loads.A3!)).id }, include: { payments: true } });
    expect(a3.payments.map((p) => [p.source, Number(p.amount), p.externalId?.startsWith("cb:")])).toEqual([["credit_balance", 60, true]]);
    const [c] = await creditsOf(A);
    expect(c!.uses.map((u) => [u.kind, Number(u.amount), u.paymentRef])).toEqual([["applied", 60, a3.payments[0]!.externalId]]);
    expect((await customerCredits(A, WS)).leftTotal).toBe(40);
  });

  test("3.2 undo: a payment whose credit is used cannot be taken back; taking back the payment from credit puts it back; then the first voids its credit", async () => {
    expect(await undoPaid(loads.A1!, "Bounced", NOW, WS, null)).toMatchObject({ ok: false, error: expect.stringContaining("already used") });
    expect(await undoPaid(loads.A3!, "Applied to the wrong invoice", NOW, WS, null)).toMatchObject({ ok: true });
    expect((await customerCredits(A, WS)).leftTotal).toBe(100);
    expect(await undoPaid(loads.A1!, "Bounced", NOW, WS, null)).toMatchObject({ ok: true });
    expect((await creditsOf(A)).map((c) => c.status)).toEqual(["void"]);
    expect((await audits("customer_credit_voided")).length).toBe(1);
  });

  test("3.2 a remittance's remainder is refused unless a customer is named; named, it is their credit; refunded by hand, audited", async () => {
    expect(await applyPayment({ total: 1050, reference: "ACH 88", lines: [{ loadId: loads.A1!, amount: 1000 }] }, NOW, WS, null)).toMatchObject({ ok: false });
    expect(await applyPayment({ total: 1050, reference: "ACH 88", lines: [{ loadId: loads.A1!, amount: 1000 }], remainder: { customerId: A } }, NOW, WS, null)).toMatchObject({ ok: true, credit: 50 });
    const open = (await creditsOf(A)).find((c) => c.status === "open")!;
    expect(open).toMatchObject({ source: "remittance", reference: "ACH 88" });
    expect(await markCreditRefunded(open.id, { amount: 80, reason: "Check 1001" }, NOW, WS, null)).toMatchObject({ ok: false });
    expect(await markCreditRefunded(open.id, { reason: "ok" }, NOW, WS, null)).toMatchObject({ ok: false });
    expect(await markCreditRefunded(open.id, { amount: 20, reason: "Check 1001 mailed" }, NOW, WS, null)).toEqual({ ok: true });
    expect(await markCreditRefunded(open.id, { reason: "Check 1002 mailed" }, NOW, WS, null)).toEqual({ ok: true });
    expect((await prisma.customerCredit.findUniqueOrThrow({ where: { id: open.id } })).status).toBe("refunded");
    expect((await audits("customer_credit_refunded")).length).toBe(2);
  });

  const quote = (customer: string, day: string): QuoteValues => ({
    ...BLANK_QUOTE,
    stops: [
      { role: "pickup", address: "Dallas, TX", appointment: `${day}T08:00` },
      { role: "delivery", address: "Tulsa, OK", appointment: `${day}T17:00` }
    ],
    broker: customer,
    offer: "1000",
    loadedMiles: "260",
    emptyToPickup: "20",
    emptyHome: "0",
    marketRate: "1000"
  });

  test("3.3 the credit terms are their own audited write; a hold needs its reason", async () => {
    expect(await saveCustomerCreditTerms(A, { limit: "abc", hold: false, holdReason: "" }, NOW, WS, null)).toMatchObject({ ok: false });
    expect(await saveCustomerCreditTerms(A, { limit: "", hold: true, holdReason: "" }, NOW, WS, null)).toMatchObject({ ok: false });
    expect(await saveCustomerCreditTerms(A, { limit: "1500", hold: false, holdReason: "" }, NOW, WS, null)).toEqual({ ok: true });
    expect((await audits("customer_credit_set")).map((a) => a.after)).toEqual([{ "Credit limit": "$1,500.00", "Credit hold": "Off" }]);
    // Open: A2 and A3 (1000 each, A1 is paid).
    expect(await customerExposure({ id: A, name: `${P} Acme` }, WS)).toMatchObject({ openCents: 200_000, bookedCents: 0 });
  });

  test("3.3 past the limit, booking asks; someone who bills passes it with a reason, audited on the load; a dispatcher cannot", async () => {
    const asked = await bookQuote(quote(`${P} Acme`, "2031-07-01"), { vehicleId: truck, driverId: null }, null, null, WS, NOW, {});
    expect(asked).toMatchObject({ ok: false, credit: { stop: { kind: "limit" }, canPass: false } });
    const dispatcher = await bookQuote(quote(`${P} Acme`, "2031-07-01"), { vehicleId: truck, driverId: null }, null, null, WS, NOW, { creditReason: "They paid", creditWho: { bill: false, admin: false } });
    expect(dispatcher).toMatchObject({ ok: false, credit: { canPass: false } });
    const booked = await bookQuote(quote(`${P} Acme`, "2031-07-01"), { vehicleId: truck, driverId: null }, null, null, WS, NOW, { creditReason: "Wire in this morning", creditWho: BILL });
    expect(booked).toMatchObject({ ok: true });
    const ev = await audits("credit_limit_override");
    expect(ev.map((e) => [e.loadId, e.reason])).toEqual([[(booked as { loadId: string }).loadId, "Wire in this morning"]]);
    expect(ev[0]!.after).toMatchObject({ "Credit limit": "$1,500.00", "Over by": "$1,500.00" });
  });

  test("3.3 on hold, only an admin books, with a reason; an unbilled load moved to them asks the same", async () => {
    expect(await saveCustomerCreditTerms(A, { limit: "1500", hold: true, holdReason: "90 days late" }, NOW, WS, null)).toEqual({ ok: true });
    expect(await bookQuote(quote(`${P} Acme`, "2031-07-03"), { vehicleId: truck, driverId: null }, null, null, WS, NOW, { creditReason: "Wire in", creditWho: BILL })).toMatchObject({ ok: false, credit: { stop: { kind: "hold" }, canPass: false } });
    expect(await bookQuote(quote(`${P} Acme`, "2031-07-03"), { vehicleId: truck, driverId: null }, null, null, WS, NOW, { creditReason: "Owner says go", creditWho: ADMIN })).toMatchObject({ ok: true });

    // A booked (unbilled) load of Bolt's, moved to Acme.
    const bolt = await bookQuote(quote(`${P} Bolt`, "2031-07-05"), { vehicleId: truck, driverId: null }, null, null, WS, NOW, {});
    if (!bolt.ok) throw new Error(JSON.stringify(bolt));
    const clocks = await stopClocksOf(bolt.loadId, WS);
    const form = async (): Promise<LoadEditValues> => toEditValues(await prisma.load.findUniqueOrThrow({ where: { id: bolt.loadId }, include: { stops: { orderBy: { stopSequence: "asc" } } } }), Object.fromEntries(clocks.map((k) => [k.id, k.zone])));
    expect(await saveLoadDetails(bolt.loadId, { ...(await form()), brokerName: `${P} Acme` }, NOW, WS, null, { creditReason: "x", creditWho: BILL })).toMatchObject({ ok: false, credit: { stop: { kind: "hold" }, canPass: false } });
    expect(await saveLoadDetails(bolt.loadId, { ...(await form()), brokerName: `${P} Acme` }, NOW, WS, null, { creditReason: "Owner says go", creditWho: ADMIN })).toMatchObject({ ok: true, changed: true });
    expect((await prisma.load.findUniqueOrThrow({ where: { id: bolt.loadId } })).customerId).toBe(A);
    // An edit that does not change the customer is never asked.
    expect(await saveLoadDetails(bolt.loadId, { ...(await form()), notes: "Dock 4" }, NOW, WS, null)).toMatchObject({ ok: true });
    expect((await audits("credit_limit_override")).length).toBe(3);
  });
});
