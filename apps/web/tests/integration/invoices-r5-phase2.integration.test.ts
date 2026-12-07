import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { invoiceLoad, invoiceLoads, markInvoiceSent, voidInvoice } from "@/server/tl/invoicing";
import { getInvoiceSettings, setInvoiceSettings } from "@/server/tl/invoice-settings";
import { emailInvoice } from "@/server/tl/invoice-email";
import { listInvoiceRows, listOpenSupplementals } from "@/server/tl/queries";
import { commitLoadImport, previewLoadImport } from "@/server/tl/load-import";
import { saveFactoringTerms } from "@/server/partners/factoring-terms";
import { issueSupplemental } from "@/server/tl/invoicing";

/**
 * Invoices review, row 5, Phase 2 (plan hazy-skipping-quilt): getting the invoice out.
 *   2.1 "Invoice only with the POD" is an admin's setting, audited; with it on, a load with no POD is refused until someone gives a reason (audited per load), alone or together.
 *   2.2 Mark sent: how and to whom, refused on void, audited; the Out list's "Not sent" filter, for invoices and supplementals.
 *   2.3 Email through Resend (a fake fetch here): setup, refusals, what is sent, the idempotency key, the sent stamp, a failure that gives its claim back, and the factored confirm.
 *   2.5 Imported invoice numbers kept verbatim, refused when live or twice in a file, IMP- when missing, and a void number free again.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run invoices-r5-phase2
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "ir5-p2";
const NOW = new Date("2026-11-20T18:00:00Z");
const later = (h: number) => new Date(NOW.getTime() + h * 3_600_000);
const FORM = { terms: "30", detention: false, lumper: "", layover: "", otherLabel: "", other: "" };
const TERMS = { transport: "api" as const, batchDestination: "", factorName: "Apex Capital", remitName: "", remitAddress: "", lockboxBank: "", routingNumber: "", accountNumber: "", noaText: "", advancePct: "90", feePct: "2.5" };
const ENV = { RESEND_API_KEY: "re_test_key", INVOICE_FROM_EMAIL: "billing@ir5p2.test" };

const rec = (number: string) => prisma.invoice.findFirstOrThrow({ where: { workspaceId: W, number } });
const audits = (action: string) => prisma.auditEvent.findMany({ where: { workspaceId: W, action }, orderBy: { createdAt: "asc" } });

type Sent = { url: string; headers: Record<string, string>; body: { from: string; to: string[]; subject: string; text: string; reply_to?: string; attachments: Array<{ filename: string; content: string }> } };
/** A stand-in for Resend: records each request and answers with the given status. */
function fakeResend(status = 200) {
  const calls: Sent[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(status === 200 ? { id: "email_1" } : { message: "The to address is invalid." }), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

describe.skipIf(!run)("Invoices review Phase 2: getting the invoice out", () => {
  const loads: Record<string, string> = {};
  const clean = async () => {
    await prisma.serviceUsage.deleteMany({ where: { workspaceId: W } });
    await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
    await prisma.workspace.deleteMany({ where: { id: W } });
  };
  beforeAll(async () => {
    // The email ceiling is counted for real here (the unit config turns the meter off).
    process.env.DESK_SPEND_METER = "on";
    await clean();
    await prisma.workspace.create({ data: { id: W, name: "IR5 Phase 2", plan: "enterprise", timezone: "America/Chicago", email: "office@ir5p2.test", phone: "(214) 555-0100" } as never });
    expect(await saveFactoringTerms(TERMS, "test", NOW, W)).toMatchObject({ ok: true });
    const make = async (n: string, over: Record<string, unknown> = {}) => {
      loads[n] = (await prisma.load.create({ data: { workspaceId: W, loadNumber: `IR5P2-${n}`, brokerName: "IR5 Customer", brokerEmail: "ap@customer.test", originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", loadedMiles: 200, status: "completed", completedAt: NOW, quotedRevenue: 1000, podNote: "Signed", ...over } as never })).id;
    };
    for (const n of ["A", "B", "E", "F", "V"]) await make(n);
    // No proof of delivery on file.
    for (const n of ["P", "Q1", "Q2"]) await make(n, { podNote: null, closedWithoutPod: true });
    await make("T", { status: "tonu", tonuRevenue: 250, quotedRevenue: 250, podNote: null, closedWithoutPod: true });
  });
  afterAll(async () => {
    process.env.DESK_SPEND_METER = "off";
    await clean();
  });

  test("2.1 the POD rule: an admin's audited setting; with it on, a reason lifts it for one load or several", async () => {
    expect(await getInvoiceSettings(W)).toEqual({ podToInvoice: false });
    expect(await setInvoiceSettings({ podToInvoice: "maybe" }, NOW, W)).toMatchObject({ ok: false });
    expect(await setInvoiceSettings({ podToInvoice: "on" }, NOW, W)).toEqual({ ok: true, changed: true });
    expect(await setInvoiceSettings({ podToInvoice: "on" }, NOW, W)).toEqual({ ok: true, changed: false });
    expect((await audits("invoice_settings_changed")).map((a) => a.after)).toEqual([{ "Invoice only with the POD": "On" }]);

    expect(await invoiceLoad(loads.P!, { form: { ...FORM, number: "IR5P2-INV-P" } }, NOW, W, null)).toMatchObject({ ok: false, needsPodOverride: true });
    expect(await invoiceLoad(loads.P!, { form: { ...FORM, number: "IR5P2-INV-P" }, podOverride: "ok" }, NOW, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("Say why") });
    expect(await invoiceLoad(loads.P!, { form: { ...FORM, number: "IR5P2-INV-P" }, podOverride: "Customer takes the POD by portal" }, NOW, W, null)).toMatchObject({ ok: true });
    const one = await audits("invoice_pod_override");
    expect(one.map((a) => [a.loadId, a.reason ?? a.summary])).toEqual([[loads.P!, expect.stringContaining("portal")]]);
    // A TONU is never held for a POD; a load with its POD gives no override audit.
    expect(await invoiceLoad(loads.T!, { form: { ...FORM, number: "IR5P2-INV-T" } }, NOW, W, null)).toMatchObject({ ok: true });
    expect(await invoiceLoad(loads.A!, { form: { ...FORM, number: "IR5P2-INV-A" }, podOverride: "not needed" }, NOW, W, null)).toMatchObject({ ok: true });
    expect(await audits("invoice_pod_override")).toHaveLength(1);

    // Together: refused naming the loads, then one reason audited on each.
    const refused = await invoiceLoads([loads.Q1!, loads.Q2!], { number: "IR5P2-INV-Q", terms: "30" }, NOW, W, null);
    expect(refused).toMatchObject({ ok: false, needsPod: ["IR5P2-Q1", "IR5P2-Q2"] });
    expect(await invoiceLoads([loads.Q1!, loads.Q2!], { number: "IR5P2-INV-Q", terms: "30", podOverride: "Factor waived the POD" }, NOW, W, null)).toMatchObject({ ok: true });
    expect((await audits("invoice_pod_override")).map((a) => a.loadId).sort()).toEqual([loads.P!, loads.Q1!, loads.Q2!].sort());

    expect(await setInvoiceSettings({ podToInvoice: "off" }, later(1), W)).toEqual({ ok: true, changed: true });
  });

  test("2.2 mark sent: how, to whom, again; refused on void; the Not sent filter", async () => {
    const b = await invoiceLoad(loads.B!, { form: { ...FORM, number: "IR5P2-INV-B" } }, NOW, W, null);
    expect(b).toMatchObject({ ok: true });
    const inv = await rec("IR5P2-INV-B");
    expect(inv.sentAt).toBeNull();
    const unsent = async () => (await listInvoiceRows(W, { scope: "out", show: "unsent", take: 50 })).map((r) => r.invoiceNumber).sort();
    expect(await unsent()).toContain("IR5P2-INV-B");

    expect(await markInvoiceSent(inv.id, { via: "fax" }, later(1), W, null)).toMatchObject({ ok: false, error: "Pick how it was sent." });
    expect(await markInvoiceSent(inv.id, { via: "portal", to: " TriumphPay " }, later(1), W, null)).toEqual({ ok: true, number: "IR5P2-INV-B" });
    const sent = await rec("IR5P2-INV-B");
    expect([sent.sentVia, sent.sentTo, sent.sentAt?.toISOString()]).toEqual(["portal", "TriumphPay", later(1).toISOString()]);
    expect(await unsent()).not.toContain("IR5P2-INV-B");
    const row = (await listInvoiceRows(W, { scope: "out", take: 50 })).find((r) => r.invoiceNumber === "IR5P2-INV-B")!;
    expect([row.recordId, row.sentVia]).toEqual([inv.id, "portal"]);

    expect(await markInvoiceSent(inv.id, { via: "mail" }, later(2), W, null)).toMatchObject({ ok: true });
    const trail = await audits("invoice_sent");
    expect(trail.map((a) => a.summary)).toEqual(["IR5P2-INV-B sent by customer portal to TriumphPay", "IR5P2-INV-B sent again by mail"]);
    expect(trail[1]!.before).toEqual({ Sent: "Customer portal, TriumphPay" });
    expect(trail.every((a) => a.entityId === inv.id)).toBe(true);

    // A supplemental is sent on its own, and filtered the same way.
    const s = await issueSupplemental(inv.id, [{ kind: "detention", label: "Detention", amount: 75 }], {}, later(3), W, null);
    expect(s).toMatchObject({ ok: true });
    const s1 = await rec("IR5P2-INV-B-S1");
    expect((await listOpenSupplementals(W, { show: "unsent", now: later(3) })).rows.map((r) => r.number)).toContain("IR5P2-INV-B-S1");
    expect(await markInvoiceSent(s1.id, { via: "email", to: "ap@customer.test" }, later(3), W, null)).toMatchObject({ ok: true });
    expect((await listOpenSupplementals(W, { show: "unsent", now: later(3) })).rows.map((r) => r.number)).not.toContain("IR5P2-INV-B-S1");

    // Taken back: not sent.
    expect(await invoiceLoad(loads.V!, { form: { ...FORM, number: "IR5P2-INV-V" } }, NOW, W, null)).toMatchObject({ ok: true });
    expect(await voidInvoice(loads.V!, "Billed the wrong customer", later(1), W, null)).toMatchObject({ ok: true });
    expect(await markInvoiceSent((await rec("IR5P2-INV-V")).id, { via: "email" }, later(2), W, null)).toMatchObject({ ok: false, error: expect.stringContaining("void") });
  });

  test("2.3 email: refused until set up; the PDF goes to AP, replies to the office; a double click is one email; a failure gives its claim back", async () => {
    expect(await invoiceLoad(loads.E!, { form: { ...FORM, number: "IR5P2-INV-E" } }, NOW, W, null)).toMatchObject({ ok: true });
    const inv = await rec("IR5P2-INV-E");
    const notSet = fakeResend();
    expect(await emailInvoice(inv.id, {}, later(1), W, null, { fetch: notSet.fetchFn, env: { RESEND_API_KEY: "re_x", NOTIFY_FROM_EMAIL: "a@b.test", NOTIFY_TO_EMAIL: "c@d.test" } })).toMatchObject({ ok: false, code: "not_configured" });
    expect(notSet.calls).toHaveLength(0);

    const r = fakeResend();
    expect(await emailInvoice(inv.id, { to: "ap@customer.test, nope" }, later(1), W, null, { fetch: r.fetchFn, env: ENV })).toMatchObject({ ok: false, error: expect.stringContaining("not an email address") });
    expect(await emailInvoice(inv.id, {}, later(1), W, null, { fetch: r.fetchFn, env: ENV })).toEqual({ ok: true, number: "IR5P2-INV-E", to: ["ap@customer.test"], packet: "none" });
    expect(r.calls).toHaveLength(1);
    const call = r.calls[0]!;
    expect(call.url).toBe("https://api.resend.com/emails");
    expect(call.headers.authorization).toBe("Bearer re_test_key");
    expect(call.body).toMatchObject({ from: "IR5 Phase 2 <billing@ir5p2.test>", to: ["ap@customer.test"], reply_to: "office@ir5p2.test", subject: "Invoice IR5P2-INV-E from IR5 Phase 2 · Load IR5P2-E" });
    expect(call.body.text).toContain("Attached is invoice IR5P2-INV-E for load IR5P2-E: $1,000.00, due");
    expect(call.body.attachments.map((a) => a.filename)).toEqual(["IR5P2-INV-E.pdf"]);
    expect(Buffer.from(call.body.attachments[0]!.content, "base64").subarray(0, 5).toString()).toBe("%PDF-");
    const first = await rec("IR5P2-INV-E");
    expect([first.sentVia, first.sentTo, first.emailCount]).toEqual(["email", "ap@customer.test", 1]);
    expect((await audits("invoice_sent")).filter((a) => a.entityId === inv.id).map((a) => a.summary)).toEqual(["IR5P2-INV-E emailed to ap@customer.test"]);
    expect(await prisma.serviceUsage.count({ where: { workspaceId: W, service: "resend_invoice" } })).toBe(1);

    // The key is the invoice, its send count and what is sent: the same email again after a send is a new email (count 1), a changed address is too.
    const again = fakeResend();
    expect(await emailInvoice(inv.id, {}, later(2), W, null, { fetch: again.fetchFn, env: ENV })).toMatchObject({ ok: true });
    expect(again.calls[0]!.headers["idempotency-key"]).not.toBe(call.headers["idempotency-key"]);
    expect(again.calls[0]!.headers["idempotency-key"]).toMatch(new RegExp(`^invoice-${inv.id}-1-`));
    expect((await rec("IR5P2-INV-E")).emailCount).toBe(2);

    // A double click: both requests carry the same key (Resend sends once); the desk counts one send.
    const dbl = fakeResend();
    const [x, y] = await Promise.all([emailInvoice(inv.id, {}, later(3), W, null, { fetch: dbl.fetchFn, env: ENV }), emailInvoice(inv.id, {}, later(3), W, null, { fetch: dbl.fetchFn, env: ENV })]);
    expect([x.ok, y.ok]).toEqual([true, true]);
    expect(new Set(dbl.calls.map((c) => c.headers["idempotency-key"])).size).toBe(1);
    expect((await rec("IR5P2-INV-E")).emailCount).toBe(3);
    expect((await audits("invoice_sent")).filter((a) => a.entityId === inv.id)).toHaveLength(3);

    // Resend refuses: nothing is stamped and the claim is given back.
    const usage = await prisma.serviceUsage.count({ where: { workspaceId: W, service: "resend_invoice" } });
    const bad = fakeResend(422);
    expect(await emailInvoice(inv.id, { to: "ap@other.test" }, later(4), W, null, { fetch: bad.fetchFn, env: ENV })).toMatchObject({ ok: false, error: "Resend would not send it: The to address is invalid. Nothing was sent." });
    expect(await prisma.serviceUsage.count({ where: { workspaceId: W, service: "resend_invoice" } })).toBe(usage);
    expect((await rec("IR5P2-INV-E")).emailCount).toBe(3);

    // The packet, when ticked: attached, or said why not; never a silent drop.
    const pk = fakeResend();
    const packed = await emailInvoice(inv.id, { withPacket: true }, later(5), W, null, { fetch: pk.fetchFn, env: ENV });
    if (packed.ok) {
      expect(["attached", "too_big"]).toContain(packed.packet);
      expect(pk.calls[0]!.body.attachments).toHaveLength(packed.packet === "attached" ? 2 : 1);
    } else expect(packed.error).toContain("Untick the packet");

    // Void: never emailed.
    const v = await rec("IR5P2-INV-V");
    expect(await emailInvoice(v.id, {}, later(5), W, null, { fetch: pk.fetchFn, env: ENV })).toMatchObject({ ok: false, code: "refused" });
  });

  test("2.3 a factored invoice: refused until the terms say who to pay, then only with the confirm, and the email says it", async () => {
    expect(await invoiceLoad(loads.F!, { form: { ...FORM, number: "IR5P2-INV-F" } }, NOW, W, null)).toMatchObject({ ok: true });
    const inv = await rec("IR5P2-INV-F");
    await prisma.invoice.update({ where: { id: inv.id }, data: { factoringStatus: "submitted", factoringReferenceId: "APX-1" } });
    await prisma.load.update({ where: { id: loads.F! }, data: { factoringStatus: "submitted", factoringReferenceId: "APX-1" } });
    const r = fakeResend();
    expect(await emailInvoice(inv.id, { confirmFactored: true }, later(1), W, null, { fetch: r.fetchFn, env: ENV })).toMatchObject({ ok: false, code: "refused", error: expect.stringContaining("Factoring terms") });
    expect(await saveFactoringTerms({ ...TERMS, remitName: "Apex Capital", remitAddress: "PO Box 961029, Fort Worth, TX 76161" }, "test", NOW, W)).toMatchObject({ ok: true });
    expect(await emailInvoice(inv.id, {}, later(1), W, null, { fetch: r.fetchFn, env: ENV })).toMatchObject({ ok: false, code: "confirm_factored" });
    expect(r.calls).toHaveLength(0);
    expect(await emailInvoice(inv.id, { confirmFactored: true }, later(1), W, null, { fetch: r.fetchFn, env: ENV })).toMatchObject({ ok: true });
    expect(r.calls[0]!.body.text).toContain("This invoice is assigned to Apex Capital. Pay Apex Capital at:");
    expect(r.calls[0]!.body.text).toContain("Fort Worth, TX 76161, not IR5 Phase 2.");
  });

  test("2.5 import: the file's numbers kept, refused when live or twice in the file, IMP- when missing, a void number free again", async () => {
    const head = "Load number,Customer,Pickup city,Delivery city,Delivery date,Loaded miles,Line haul,Invoice number,Invoice date,Paid date";
    const file = [
      head,
      "IR5P2-I1,IR5 Customer,Dallas TX,Tulsa OK,2026-10-01,250,900,IR5P2-9001,2026-10-02,",
      "IR5P2-I2,IR5 Customer,Dallas TX,Tulsa OK,2026-10-01,250,900,,2026-10-02,2026-10-20",
      "IR5P2-I3,IR5 Customer,Dallas TX,Tulsa OK,2026-10-01,250,900,IR5P2-INV-B,2026-10-02,",
      "IR5P2-I4,IR5 Customer,Dallas TX,Tulsa OK,2026-10-01,250,900,IR5P2-9001,2026-10-02,",
      "IR5P2-I5,IR5 Customer,Dallas TX,Tulsa OK,2026-10-01,250,900,IR5P2-INV-V,2026-10-02,",
      "IR5P2-I6,IR5 Customer,Dallas TX,Tulsa OK,2026-10-01,250,900,,,"
    ].join("\n");
    const preview = await previewLoadImport(file, null, W);
    expect(preview).toMatchObject({ ok: true });
    if (!preview.ok) return;
    expect(preview.problems.map((p) => [p.line, p.errors])).toEqual([
      [4, ["Invoice number IR5P2-INV-B is already on an invoice on the desk."]],
      [5, ["Invoice number IR5P2-9001 is on line 2 of this file too."]]
    ]);
    expect(await commitLoadImport(file, null, "phase2.csv", later(10), W, null)).toMatchObject({ ok: true, created: 4, skipped: 2 });
    const byLoad = async (n: string) => prisma.load.findFirstOrThrow({ where: { workspaceId: W, loadNumber: n } });
    const [i1, i2, i5, i6] = await Promise.all(["IR5P2-I1", "IR5P2-I2", "IR5P2-I5", "IR5P2-I6"].map(byLoad));
    expect([i1.invoiceNumber, i2.invoiceNumber, i5.invoiceNumber, i6.invoiceNumber]).toEqual(["IR5P2-9001", "IMP-IR5P2-I2", "IR5P2-INV-V", null]);
    // Each invoiced row has its record under that number, a live one beside the void IR5P2-INV-V.
    const recs = await prisma.invoice.findMany({ where: { workspaceId: W, number: { in: ["IR5P2-9001", "IMP-IR5P2-I2", "IR5P2-INV-V"] } }, select: { id: true, number: true, status: true, issuedAt: true, sentAt: true, sentVia: true, loads: { select: { loadId: true } } } });
    expect(recs.map((x) => [x.number, x.status, x.loads.map((l) => l.loadId).join()]).sort()).toEqual(
      [["IMP-IR5P2-I2", "paid", i2.id], ["IR5P2-9001", "open", i1.id], ["IR5P2-INV-V", "open", i5.id], ["IR5P2-INV-V", "void", loads.V!]].sort()
    );
    // Imported history already went to the customer (Chris 2026-12-06, "Count them as sent"): each import record is sent on its invoice date, via other.
    const imported = recs.filter((x) => x.id.startsWith("ini_"));
    expect(imported.length).toBe(3);
    for (const x of imported) expect([x.sentVia, x.sentAt?.toISOString()]).toEqual(["other", x.issuedAt.toISOString()]);

    // A second file with IR5P2-9001 on a new load: refused on that row. IMP-IR5P2-I2 is taken now, so a new load I2 from another customer steps around it.
    const second = [head, "IR5P2-I7,IR5 Customer,Dallas TX,Tulsa OK,2026-10-01,250,900,IR5P2-9001,2026-10-02,", "IR5P2-I2,Other Customer,Dallas TX,Tulsa OK,2026-10-01,250,900,,2026-10-02,"].join("\n");
    const p2 = await previewLoadImport(second, null, W);
    expect(p2.ok && p2.problems.map((p) => p.errors[0])).toEqual(["Invoice number IR5P2-9001 is already on an invoice on the desk."]);
    expect(await commitLoadImport(second, null, "phase2b.csv", later(11), W, null)).toMatchObject({ ok: true, created: 1 });
    const other = await prisma.load.findFirstOrThrow({ where: { workspaceId: W, loadNumber: "IR5P2-I2", brokerName: "Other Customer" } });
    expect(other.invoiceNumber).toBe(`IMP-${other.id}`);
    expect(await prisma.invoice.count({ where: { workspaceId: W, number: `IMP-${other.id}`, status: "open" } })).toBe(1);
  });
});
