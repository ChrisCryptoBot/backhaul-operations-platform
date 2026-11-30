import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { listPayroll } from "@/server/partners/payroll";
import { mirrorDriverPay } from "@/server/bridge/pay";
import { syncStatementQuestions } from "@/server/bridge/statement-questions";
import { memoryTransport } from "@/server/bridge/transport";
import { finalizeSettlement, markSettlementPaid, startSettlement } from "@/server/tl/settlement";
import { answerQuestion, openQuestions, questionsOf } from "@/server/tl/statement-questions";

/**
 * Settlements plan Phase 6 on the test database, with the in-memory bridge standing in for Supabase: a driver questions a line of a statement on their phone, the desk takes it into its own
 * queue (only inside the person's terminals), someone with the billing grant answers once, and the answer goes back. An open question is a caution on the payroll row, never a hold.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/statement-questions.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "p6-w";
const ORG = "org_p6_test";
const PHONE = "user_p6_pat";

async function wipe() {
  await prisma.statementQuestion.deleteMany({ where: { workspaceId: W } });
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLoad.deleteMany({ where: { settlement: { workspaceId: W } } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("a driver questions a statement line (plan Phase 6)", () => {
  const t = memoryTransport();
  const now = new Date("2026-11-20T18:00:00Z");
  let driverId = "";
  let statementId = "";
  let bridgeStatementId = "";

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "P6 desk", plan: "enterprise", bridgeOrgId: ORG } });
    driverId = (await prisma.driver.create({ data: { workspaceId: W, name: "Pat Lee", terminal: "Dallas", phoneUserId: PHONE, payArrangement: "contractor" } })).id;
    await prisma.load.create({ data: { workspaceId: W, loadNumber: "P6-1", status: "completed", completedAt: new Date("2026-11-03T17:00:00Z"), quotedRevenue: 1000, loadedMiles: 500, originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", assignment: { create: { driverId, payKind: "flat", payRate: 300, status: "completed" } } } });
    const made = await startSettlement({ driverId, start: "2026-11-02", end: "2026-11-08" }, now, W);
    if (!made.ok) throw new Error(made.error);
    statementId = made.id;
    expect(await finalizeSettlement(statementId, { hours: {}, adjustments: [{ label: "Bonus", amount: "50" }] }, now, W)).toMatchObject({ ok: true });
    await mirrorDriverPay(t, { workspaceId: W, now });
    bridgeStatementId = t.statements.find((s) => s.desk_statement_id === statementId)!.id;
  });
  afterAll(wipe);

  test("the phone asks; the desk takes it once, with the line it is about, and it is audited", async () => {
    expect(t.phoneAsks({ driverSub: PHONE, clientId: "c-1", statementId: bridgeStatementId, line: 9, note: "Wrong" })).toBe("line_not_found");
    expect(t.phoneAsks({ driverSub: "someone_else", clientId: "c-x", statementId: bridgeStatementId, line: 0, note: "Not mine" })).toBe("statement_not_found");
    const asked = t.phoneAsks({ driverSub: PHONE, clientId: "c-1", statementId: bridgeStatementId, line: 0, note: "I waited 4 hours at the receiver" });
    expect(asked).toMatchObject({ line_label: expect.stringContaining("P6-1"), line_cents: 30000 });
    // Sent again with no signal the first time: the same question.
    expect(t.phoneAsks({ driverSub: PHONE, clientId: "c-1", statementId: bridgeStatementId, line: 0, note: "I waited 4 hours at the receiver" })).toBe(asked);

    expect(await syncStatementQuestions(t, { workspaceId: W, now })).toEqual({ taken: 1, answered: 0, dropped: 0 });
    expect(await syncStatementQuestions(t, { workspaceId: W, now })).toEqual({ taken: 0, answered: 0, dropped: 0 });
    const open = await openQuestions(W, null);
    expect(open.total).toBe(1);
    expect(open.rows[0]).toMatchObject({ settlementId: statementId, driverName: "Pat Lee", lineCents: 30000, note: "I waited 4 hours at the receiver", answer: null });
    expect(await prisma.auditEvent.count({ where: { workspaceId: W, action: "statement_question_asked", entityId: statementId } })).toBe(1);
    // Outside the person's terminals it is not there.
    expect((await openQuestions(W, "Memphis")).total).toBe(0);
  });

  test("a caution on the payroll row, never a hold: the statement is still paid", async () => {
    const list = await listPayroll({ filter: "all" }, W);
    const row = list.rows.find((r) => r.id === statementId)!;
    expect(row.questionOpen).toBe(true);
    // Nothing about the question holds it: what keeps it from payroll here is only that this driver has no payroll id.
    expect(JSON.stringify(row.notReady ?? "")).not.toMatch(/question/i);
  });

  test("answered once, inside the terminals; the answer goes back to the phone on the next run", async () => {
    const [q] = await questionsOf(statementId, W, null);
    expect(await answerQuestion(q!.id, " ", "Ann", now, W)).toMatchObject({ ok: false });
    expect(await answerQuestion(q!.id, "Detention is paid on next week's statement.", "Ann", now, W, "Memphis")).toEqual({ ok: false, error: "That question does not exist." });
    expect(await answerQuestion(q!.id, "Detention is paid on next week's statement.", "Ann", now, W, "Dallas")).toEqual({ ok: true });
    expect(await answerQuestion(q!.id, "Another answer", "Bo", now, W)).toEqual({ ok: false, error: "This question was already answered." });
    expect(await prisma.auditEvent.count({ where: { workspaceId: W, action: "statement_question_answered", entityId: statementId } })).toBe(1);

    expect(await syncStatementQuestions(t, { workspaceId: W, now })).toEqual({ taken: 0, answered: 1, dropped: 0 });
    expect(t.questions[0]).toMatchObject({ answer: "Detention is paid on next week's statement.", answered_at: now.toISOString() });
    expect(await syncStatementQuestions(t, { workspaceId: W, now })).toMatchObject({ answered: 0 });
    expect((await openQuestions(W, null)).total).toBe(0);
    expect((await listPayroll({ filter: "all" }, W)).rows.find((r) => r.id === statementId)?.questionOpen).toBe(false);
    expect(await markSettlementPaid(statementId, { paidOn: "2026-11-20", method: "check", reference: "1001" }, now, W)).toMatchObject({ ok: true });
  });

  test("a question about a statement the desk does not know, or from a phone that is not that driver's, is taken and dropped", async () => {
    t.questions.push({ ...t.questions[0]!, id: "q-stray", client_id: "c-9", desk_statement_id: "no-such-statement", taken_at: null, answer: null, answered_at: null });
    t.questions.push({ ...t.questions[0]!, id: "q-other", client_id: "c-10", driver_sub: "user_not_pat", taken_at: null, answer: null, answered_at: null });
    expect(await syncStatementQuestions(t, { workspaceId: W, now })).toEqual({ taken: 0, answered: 0, dropped: 2 });
    expect(t.questions.filter((q) => !q.taken_at)).toHaveLength(0);
  });
});
