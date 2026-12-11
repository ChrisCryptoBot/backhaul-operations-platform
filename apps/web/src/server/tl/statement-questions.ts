import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { terminalFilter, type Terminals, terminalIs } from "@/lib/scope";
import { recordAudit } from "./audit";
import { clearQuestionNotices } from "./notice-write";
import { allowedFor } from "./scope";
import { currentWorkspaceId } from "./workspace";

/**
 * Settlements plan Phase 6 (Q8, Q-D): a driver's questions about lines of their pay statements, asked from the phone. Only the billing office sees them (the Settlements page, the statement,
 * the payroll list); anyone with the billing grant answers; the answer goes back to the phone on the next bridge run. An open question is a caution, never a hold on paying the statement.
 * Held to the person's terminals like every statement read and write.
 */
export type QuestionView = {
  id: string;
  settlementId: string;
  statementNumber: string;
  driverId: string;
  driverName: string;
  lineLabel: string;
  lineCents: number | null;
  note: string;
  askedAt: Date;
  answer: string | null;
  answeredAt: Date | null;
  answeredBy: string | null;
};

const view = (q: Prisma.StatementQuestionGetPayload<{ include: { settlement: { select: { number: true } }; driver: { select: { name: true } } } }>): QuestionView => ({
  id: q.id,
  settlementId: q.settlementId,
  statementNumber: q.settlement.number,
  driverId: q.driverId,
  driverName: q.driver.name,
  lineLabel: q.lineLabel,
  lineCents: q.lineCents,
  note: q.note,
  askedAt: q.askedAt,
  answer: q.answer,
  answeredAt: q.answeredAt,
  answeredBy: q.answeredBy
});

const inTerminals = (t: Terminals): Prisma.StatementQuestionWhereInput => (t == null ? {} : { driver: terminalIs(t) });
const include = { settlement: { select: { number: true } }, driver: { select: { name: true } } } as const;

/** The questions nobody has answered yet, oldest first (the Settlements page's queue), inside the terminals in view. */
export async function openQuestions(workspaceId = currentWorkspaceId(), terminal: Terminals = null, take = 100): Promise<{ rows: QuestionView[]; total: number }> {
  const where: Prisma.StatementQuestionWhereInput = { workspaceId, answeredAt: null, ...inTerminals(terminal) };
  const [rows, total] = await Promise.all([prisma.statementQuestion.findMany({ where, include, orderBy: [{ askedAt: "asc" }, { id: "asc" }], take }), prisma.statementQuestion.count({ where })]);
  return { rows: rows.map(view), total };
}

/** Every question on one statement, oldest first (its page). */
export async function questionsOf(settlementId: string, workspaceId = currentWorkspaceId(), terminal: Terminals = null): Promise<QuestionView[]> {
  const rows = await prisma.statementQuestion.findMany({ where: { workspaceId, settlementId, ...inTerminals(terminal) }, include, orderBy: [{ askedAt: "asc" }, { id: "asc" }] });
  return rows.map(view);
}

/** Of these statements, the ones with a question still open (the payroll list's caution). */
export async function statementsWithOpenQuestions(workspaceId: string, settlementIds: readonly string[]): Promise<Set<string>> {
  if (settlementIds.length === 0) return new Set();
  const rows = await prisma.statementQuestion.findMany({ where: { workspaceId, settlementId: { in: [...settlementIds] }, answeredAt: null }, select: { settlementId: true }, distinct: ["settlementId"] });
  return new Set(rows.map((r) => r.settlementId));
}

export const ANSWER_MIN = 2;
export const ANSWER_MAX = 1000;
export type AnswerResult = { ok: true } | { ok: false; error: string };

/**
 * Answer a question: once, by a person with the billing grant (the action checks), inside their terminals. Audited on the statement's history. The answer reaches the phone on the next bridge
 * run (`answerSentAt` stays empty until then). A second answer is refused: the driver already has the first.
 */
export async function answerQuestion(id: string, raw: string, who: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<AnswerResult> {
  const answer = (raw ?? "").replace(/\s+\n/g, "\n").trim();
  if (answer.length < ANSWER_MIN) return { ok: false, error: "Write the answer the driver will read." };
  if (answer.length > ANSWER_MAX) return { ok: false, error: `${ANSWER_MAX} characters at most.` };
  const al = await allowedFor(workspaceId, allowed);
  const q = await prisma.statementQuestion.findFirst({ where: { id, workspaceId, ...inTerminals(al) }, include });
  if (!q) return { ok: false, error: "That question does not exist." };
  if (q.answeredAt) return { ok: false, error: "This question was already answered." };
  const done = await prisma.$transaction(async (tx) => {
    const out = await tx.statementQuestion.updateMany({ where: { id, workspaceId, answeredAt: null }, data: { answer, answeredAt: now, answeredBy: who || null } });
    if (out.count !== 1) return false;
    await recordAudit(
      { entity: "settlement", entityId: q.settlementId, action: "statement_question_answered", summary: `${q.driver.name}'s question on ${q.settlement.number} answered (${q.lineLabel})`, before: { Question: q.note }, after: { Answer: answer, ...(who ? { By: who } : {}) }, at: now, workspaceId },
      tx
    );
    await clearQuestionNotices(workspaceId, q.settlementId, now, tx);
    return true;
  });
  return done ? { ok: true } : { ok: false, error: "Someone else just answered it. Reload to see their answer." };
}
