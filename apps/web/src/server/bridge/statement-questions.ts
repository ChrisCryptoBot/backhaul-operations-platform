import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { recordAudit } from "@/server/tl/audit";
import { currentWorkspaceId } from "@/server/tl/workspace";
import type { BridgeTransport } from "./transport";

/**
 * Settlements plan Phase 6: drivers' questions about their statement lines, in from the bridge, and the desk's answers back out. Run by the bridge cron.
 *
 * In: each question this fleet's phones asked and the desk has not taken, matched to the statement it names and to the driver whose phone it came from (their phone account now, or the one
 * whose link ended in the last 60 days). One that matches neither is taken and dropped: the bridge already checked the statement was the caller's, so it can only be a statement this desk no
 * longer has. Taken once: the bridge row's id is unique on the desk.
 *
 * Out: every answer not yet on the bridge.
 */
export async function syncStatementQuestions(transport: BridgeTransport, opts: { workspaceId?: string; now?: Date } = {}): Promise<{ taken: number; answered: number; dropped: number }> {
  const workspaceId = opts.workspaceId ?? currentWorkspaceId();
  const now = opts.now ?? new Date();
  const out = { taken: 0, answered: 0, dropped: 0 };
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { bridgeOrgId: true } });
  if (!ws?.bridgeOrgId) return out;
  const orgId = ws.bridgeOrgId;

  const rows = await transport.questionsToTake(orgId, 100);
  if (rows.length > 0) {
    const statements = await prisma.settlement.findMany({ where: { workspaceId, id: { in: [...new Set(rows.map((r) => r.desk_statement_id))] } }, select: { id: true, number: true, driverId: true, driver: { select: { name: true, phoneUserId: true, lastPhoneUserId: true } } } });
    const byId = new Map(statements.map((s) => [s.id, s]));
    for (const r of rows) {
      const s = byId.get(r.desk_statement_id);
      const theirs = s && (s.driver.phoneUserId === r.driver_sub || s.driver.lastPhoneUserId === r.driver_sub);
      if (s && theirs) {
        try {
          await prisma.$transaction(async (tx) => {
            await tx.statementQuestion.create({ data: { workspaceId, settlementId: s.id, driverId: s.driverId, bridgeId: r.id, lineLabel: r.line_label.slice(0, 200), lineCents: r.line_cents, note: r.note.slice(0, 500), askedAt: new Date(r.created_at) } });
            await recordAudit({ entity: "settlement", entityId: s.id, action: "statement_question_asked", summary: `${s.driver.name} asked about a line on ${s.number} (${r.line_label.slice(0, 80)})`, before: null, after: { Line: r.line_label.slice(0, 200), Question: r.note.slice(0, 500) }, at: now, workspaceId, actor: "Driver's phone" }, tx);
          });
          out.taken += 1;
        } catch (e) {
          // Another run took it a moment ago: its copy stands.
          if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
        }
      } else out.dropped += 1;
      await transport.patchQuestion(orgId, r.id, { taken_at: now.toISOString() });
    }
  }

  const answers = await prisma.statementQuestion.findMany({ where: { workspaceId, answeredAt: { not: null }, answerSentAt: null }, select: { id: true, bridgeId: true, answer: true, answeredAt: true }, orderBy: [{ answeredAt: "asc" }, { id: "asc" }], take: 100 });
  for (const a of answers) {
    await transport.patchQuestion(orgId, a.bridgeId, { answer: a.answer, answered_at: a.answeredAt!.toISOString(), updated_at: now.toISOString() });
    await prisma.statementQuestion.update({ where: { id: a.id }, data: { answerSentAt: now } });
    out.answered += 1;
  }
  return out;
}
