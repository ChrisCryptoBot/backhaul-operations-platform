import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { checkAttachment } from "@/lib/attachments";
import { createLoadClaim, listLoadClaims, markClaimStatusLetter, removeLoadClaim, updateLoadClaim } from "@/server/tl/claims";
import { addLoadDocument, removeLoadDocument } from "@/server/tl/documents";
import { removeFiles } from "@/server/tl/message-files";

/**
 * Loads review 2026-12-05, Phase C (L6, L7), in a workspace of its own: an OS&D claim gets its own number once (two at once included, a removed one's never again), moves only
 * forward with the day of each step stamped, owes its status letter past the 120 days; a delivered or billed load keeps its delivery papers.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/loads-claims-papers.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "lcp-w";
const NOW = new Date("2027-03-01T18:00:00Z");
const D = 86_400_000;

async function wipe() {
  const keys = (await prisma.loadDocument.findMany({ where: { workspaceId: W }, select: { storageKey: true } })).map((k) => k.storageKey);
  await removeFiles(keys);
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("loads review Phase C: claims that prove their dates, papers that are kept", () => {
  let loadId = "";
  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "LCP fleet", plan: "enterprise", timezone: "America/Chicago" } });
    loadId = (await prisma.load.create({ data: { workspaceId: W, loadNumber: "LCP-1", brokerName: "LCP Customer", status: "completed", completedAt: NOW, quotedRevenue: 900 } })).id;
  });
  afterAll(wipe);

  const claim = (openedAt = "2027-02-20") => createLoadClaim(loadId, { type: "damage", amount: "250", openedAt }, NOW, W);
  const row = (id: string) => prisma.loadClaim.findUniqueOrThrow({ where: { id } });

  test("two claims recorded at once get two numbers, and a removed claim's number is never given again", async () => {
    const [a, b] = await Promise.all([claim(), claim()]);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect([(await row(a.id)).claimNumber, (await row(b.id)).claimNumber].sort()).toEqual(["CL-0001", "CL-0002"]);
    const top = (await row(a.id)).claimNumber === "CL-0002" ? a : b;
    expect(await removeLoadClaim(top.id, NOW, W)).toEqual({ ok: true, id: top.id });
    expect((await listLoadClaims(loadId, W)).map((c) => c.claimNumber)).toEqual(["CL-0001"]);
    expect((await row(top.id)).removedAt).toEqual(NOW); // kept, hidden
    const c = await claim();
    expect(c.ok && (await row(c.id)).claimNumber).toBe("CL-0003");
  });

  test("a claim moves only forward, each step stamped once; two moves at once, one wins", async () => {
    const c = await claim();
    if (!c.ok) throw new Error(c.error);
    const [x, y] = await Promise.all([updateLoadClaim(c.id, { status: "acknowledged" }, NOW, W), updateLoadClaim(c.id, { status: "denied" }, NOW, W)]);
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1);
    const after = await row(c.id);
    if (after.status === "acknowledged") {
      expect(after.acknowledgedAt).toEqual(NOW);
      expect(await updateLoadClaim(c.id, { status: "open" }, NOW, W)).toMatchObject({ ok: false, error: expect.stringMatching(/only moves forward/) });
      const later = new Date(NOW.getTime() + 10 * D);
      expect(await updateLoadClaim(c.id, { status: "settled" }, later, W)).toMatchObject({ ok: true });
      expect((await row(c.id)).decidedAt).toEqual(later);
    } else {
      expect(after).toMatchObject({ status: "denied", decidedAt: NOW, acknowledgedAt: null });
    }
    // Closing keeps the decision's day; a closed claim goes nowhere.
    expect(await updateLoadClaim(c.id, { status: "closed" }, new Date(NOW.getTime() + 20 * D), W)).toMatchObject({ ok: true });
    expect((await row(c.id)).decidedAt).not.toBeNull();
    expect(await updateLoadClaim(c.id, { status: "settled" }, NOW, W)).toMatchObject({ ok: false });
    expect(await removeLoadClaim(c.id, NOW, W)).toMatchObject({ ok: false, error: expect.stringMatching(/close it instead|so its file is kept/) });
  });

  test("past the 120 days undecided a status letter is owed; sent, it is stamped and the next is 60 days on", async () => {
    const c = await claim("2027-01-01");
    if (!c.ok) throw new Error(c.error);
    expect(await markClaimStatusLetter(c.id, NOW, W)).toMatchObject({ ok: false, error: expect.stringMatching(/No status letter is due/) });
    const { decideBy } = await row(c.id);
    const day125 = new Date(decideBy.getTime() + 5 * D);
    expect(await markClaimStatusLetter(c.id, day125, W)).toEqual({ ok: true, id: c.id });
    expect((await row(c.id)).statusAdvisedAt).toEqual(day125);
    const audit = await prisma.auditEvent.findFirst({ where: { workspaceId: W, action: "claim_status_letter" } });
    expect(audit?.summary).toMatch(/^Status letter sent on OS&D claim CL-\d{4}$/);
    // Once decided, none is owed.
    await updateLoadClaim(c.id, { status: "settled" }, day125, W);
    expect(await markClaimStatusLetter(c.id, new Date(decideBy.getTime() + 70 * D), W)).toMatchObject({ ok: false });
  });

  const pdf = (name: string) => {
    const c = checkAttachment(name, "application/pdf", new TextEncoder().encode(`%PDF-1.4\n% ${name}\n%%EOF\n`));
    if (!c.ok) throw new Error(c.error);
    return c;
  };

  test("a delivered or invoiced load keeps its delivery papers; a photo can still go, and a load not yet delivered can lose its papers", async () => {
    const pod = await addLoadDocument(loadId, "pod", pdf("pod.pdf"), NOW, W);
    const photo = await addLoadDocument(loadId, "osd_photo", pdf("photo.pdf"), NOW, W);
    if (!pod.ok || !photo.ok) throw new Error("upload failed");
    expect(await removeLoadDocument(pod.id, NOW, W)).toMatchObject({ ok: false, error: expect.stringMatching(/has been delivered, so its proof of delivery.*are kept/) });
    expect(await prisma.loadDocument.count({ where: { id: pod.id } })).toBe(1);
    expect(await removeLoadDocument(photo.id, NOW, W)).toEqual({ ok: true, id: photo.id });

    const tonu = await prisma.load.create({ data: { workspaceId: W, loadNumber: "LCP-2", status: "tonu", tonuRevenue: 250, paymentStatus: "invoiced", invoicedAt: NOW, invoiceNumber: "LCP-INV-2" } });
    const rc = await addLoadDocument(tonu.id, "rate_con", pdf("rc.pdf"), NOW, W);
    if (!rc.ok) throw new Error(rc.error);
    expect(await removeLoadDocument(rc.id, NOW, W)).toMatchObject({ ok: false, error: expect.stringMatching(/has been invoiced/) });

    const draft = await prisma.load.create({ data: { workspaceId: W, loadNumber: "LCP-3", status: "draft" } });
    const early = await addLoadDocument(draft.id, "rate_con", pdf("rc2.pdf"), NOW, W);
    if (!early.ok) throw new Error(early.error);
    expect(await removeLoadDocument(early.id, NOW, W)).toEqual({ ok: true, id: early.id });
  });
});
