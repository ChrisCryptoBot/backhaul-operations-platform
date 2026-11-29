import { createHash } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { resolvedWorkerTypes } from "@/server/tl/worker-type";
import { advanceLabel } from "@/lib/deductions";
import { assertStatementSafe, driverSafeStatement, payPlan, phoneRev, toBalanceRow, toStatementRow, type DriverBalanceRow } from "@/lib/driver-pay";
import { deskFileFolder } from "@/lib/load-documents";
import { rateConTotal } from "@/lib/pay";
import { loadSecrets } from "@/lib/secret-text";
import { estimatedPay } from "@/lib/settlement";
import { buildStatementPdf } from "@/lib/statement-pdf";
import { toCentralLocal } from "@/lib/zoned";
import { num } from "@/server/tl/convert";
import { draftDeductionOptions, ledgerBalances, toAdvance } from "@/server/tl/deductions";
import { eligibleLoadsFor, getSettlement } from "@/server/tl/settlement";
import { statementPdfData, statementYtdFor } from "@/server/tl/statement-pdf";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { workspaceTimezone } from "@/server/tl/zone";
import { BridgeTransportError, type BridgeTransport } from "./transport";

/** Statements finalized this long ago or less are on the phone; older ones stay on the desk. */
export const STATEMENT_DAYS = 400;
/** Loads delivered this long ago or less count as earned and not settled. */
const UNSETTLED_DAYS = 180;
/** Settlements plan 5.3 (Q-G): a driver whose phone link ended keeps their pay on that phone, read-only, this long. The bridge reads the same window (bridge.my_pay_orgs()). */
export const UNLINKED_DAYS = 60;
/** A statement the bridge refused is tried again after this long, not every run (settlements plan 5.3). */
const REFUSED_RETRY_MS = 10 * 60_000;
/** Bumped when what is sent changes shape, so every row is written again once. */
/** Bumped to 2 when the revision stopped following updatedAt (Payroll plan Phase 4): every statement is re-sent once, then only what the phone shows moves it. */
/** 3: a delivery is dated in the workspace's zone, and a statement with nothing to pay says so (settlements plan 2.2, 2.4): re-sent once. */
/** 4: a statement's PDF shows its balances as it left them, with its escrow accounting (settlements plan 3.1). */
const SHAPE = 4;

/**
 * A driver's pay, mirrored to their own phone (sync plan Step 5a) the way the HOS clocks and the load documents are: worked out from the desk as it stands, compared, and only the
 * difference written. A finalize, a payment, a void, an advance and a deduction all reach the phone on the next run with nothing of their own. Drafts never go. One statement that cannot be
 * sent (a check refused it, its PDF failed) never stops the others, and is tried again on the next run.
 */
export async function mirrorDriverPay(transport: BridgeTransport, opts: { workspaceId?: string; now?: Date } = {}): Promise<{ statements: number; removed: number; balances: number; failed: number }> {
  const workspaceId = opts.workspaceId ?? currentWorkspaceId();
  const now = opts.now ?? new Date();
  const out = { statements: 0, removed: 0, balances: 0, failed: 0 };
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { bridgeOrgId: true } });
  if (!ws?.bridgeOrgId) return out;
  const orgId = ws.bridgeOrgId;
  // Linked drivers, and (settlements plan 5.3, Q-G) drivers whose link ended in the last 60 days: their statements stay on that phone, read-only, until then. A phone account another driver
  // of this fleet holds now is theirs alone.
  const linked = await prisma.driver.findMany({ where: { workspaceId, phoneUserId: { not: null } }, select: { id: true, phoneUserId: true, freightFigures: true } });
  const held = new Set(linked.map((d) => d.phoneUserId!));
  const ended = await prisma.driver.findMany({ where: { workspaceId, phoneUserId: null, lastPhoneUserId: { not: null }, unlinkedAt: { gte: new Date(now.getTime() - UNLINKED_DAYS * 86_400_000) } }, select: { id: true, lastPhoneUserId: true, freightFigures: true } });
  const drivers = [...linked.map((d) => ({ id: d.id, sub: d.phoneUserId!, freightFigures: d.freightFigures })), ...ended.filter((d) => !held.has(d.lastPhoneUserId!)).map((d) => ({ id: d.id, sub: d.lastPhoneUserId!, freightFigures: d.freightFigures }))];
  const figuresOn = new Set(drivers.filter((d) => d.freightFigures).map((d) => d.id));
  const subOf = new Map(drivers.map((d) => [d.id, d.sub]));
  const since = new Date(now.getTime() - STATEMENT_DAYS * 86_400_000);
  const settled = await prisma.settlement.findMany({ where: { workspaceId, driverId: { in: drivers.map((d) => d.id) }, status: { in: ["final", "void"] }, finalizedAt: { gte: since } }, select: { id: true, driverId: true, status: true, finalizedAt: true, voidedAt: true, paidAt: true, paidMethod: true, payrollSentAt: true, payrollReference: true, payrollRejectedAt: true, total: true, workerType: true, phoneRefusedAt: true } });
  // The rated freight bill figures go only on a contractor's statement, of a driver the billing office turned them on for (settlements plan 3.4). Turning it on or off re-sends what is there.
  const typesNow = await resolvedWorkerTypes(workspaceId, settled.filter((s) => !s.workerType && figuresOn.has(s.driverId)).map((s) => s.driverId));
  const figuresFor = new Map(settled.map((s) => [s.id, figuresOn.has(s.driverId) && (s.workerType ?? typesNow.get(s.driverId)) === "contractor"]));
  const refusedAt = new Map(settled.filter((s) => s.phoneRefusedAt).map((s) => [s.id, s.phoneRefusedAt!]));

  // What the bridge holds is read once a run (settlements plan 5.3): the plan and the old PDF paths both come from it.
  const there = await transport.driverStatementRows(orgId);
  const plan = payPlan({
    statements: settled.map((s) => ({ driverSub: subOf.get(s.driverId)!, id: s.id, rev: `${SHAPE}:${createHash("sha256").update(phoneRev(s, figuresFor.get(s.id))).digest("hex").slice(0, 24)}` })),
    thereStatements: there,
    balances: await balanceRows(orgId, workspaceId, drivers, now),
    thereBalances: await transport.driverBalanceRows(orgId)
  });

  if (plan.remove.length > 0) {
    await transport.removeDriverFiles(plan.remove.flatMap((r) => (r.pdf_path ? [r.pdf_path] : [])));
    await transport.deleteDriverStatements(orgId, plan.remove.map((r) => r.id));
    out.removed = plan.remove.length;
  }
  const oldPdf = new Map(there.map((r) => [`${r.driver_sub}|${r.desk_statement_id}`, r.pdf_path]));
  const tz = plan.write.length > 0 ? await workspaceTimezone(workspaceId) : undefined;
  for (const w of plan.write) {
    // One the bridge refused a moment ago is tried again only after a while (settlements plan 5.3): Data health says it is stuck, and a retry every minute would only rebuild its PDF.
    const last = refusedAt.get(w.id);
    if (last && now.getTime() - last.getTime() < REFUSED_RETRY_MS) {
      out.failed += 1;
      continue;
    }
    try {
      const s = await getSettlement(w.id, workspaceId);
      if (!s || s.status === "draft") continue;
      const data = await statementPdfData(w.id, workspaceId, null, now, s);
      if (!data) continue;
      const loads = await prisma.load.findMany({ where: { workspaceId, id: { in: s.statement.lines.map((l) => l.loadId) } }, select: { quotedRevenue: true, actualRevenue: true, fuelSurcharge: true, tonuRevenue: true, layoverPay: true, invoicedAmount: true } });
      const figures = figuresFor.get(w.id) ?? false;
      // What each percent was taken of, which may take in charges billed on the load (settlements plan 4.7).
      const shown = new Set(s.statement.lines.flatMap((l) => (l.percentOf == null ? [] : [l.percentOf])));
      // With the figures on, the total a percent is taken of is the driver's to see; what else the load pays never is.
      const secrets = loads.flatMap((l) => loadSecrets(l).filter((n) => !figures || (n !== rateConTotal(num(l.quotedRevenue), num(l.fuelSurcharge)) && !shown.has(n))));
      const pdf = await buildStatementPdf({ ...data, freight: figures ? data.freight : undefined, voidReason: null, statement: driverSafeStatement(data.statement, figures) });
      const path = `${deskFileFolder(orgId, w.driverSub)}st-${w.id}-${createHash("sha256").update(pdf).digest("hex").slice(0, 10)}.pdf`;
      const row = toStatementRow({ orgId, driverSub: w.driverSub, s, pdfPath: path, rev: w.rev, tz, figures });
      assertStatementSafe(row, secrets);
      await transport.uploadDeskFile(path, pdf, "application/pdf");
      try {
        await transport.upsertDriverStatement(row);
      } catch (e) {
        // The row was refused after its PDF went up: take the PDF back down, so a refused statement leaves nothing behind on the bridge (N-21).
        await transport.removeDriverFiles([path]).catch(() => undefined);
        throw e;
      }
      const before = oldPdf.get(`${w.driverSub}|${w.id}`);
      if (before && before !== path) await transport.removeDriverFiles([before]);
      if (last) await prisma.settlement.update({ where: { id: w.id }, data: { phoneRefusedAt: null, phoneRefusedReason: null } });
      out.statements += 1;
    } catch (e) {
      out.failed += 1;
      if (e instanceof BridgeTransportError && e.code === "unreachable") return out;
      // Said where a person looks (Data health), not only counted: settlements plan 5.3 (N-30).
      await prisma.settlement.update({ where: { id: w.id }, data: { phoneRefusedAt: now, phoneRefusedReason: refusalText(e) } }).catch(() => undefined);
    }
  }
  if (plan.balances.length > 0) await transport.upsertDriverBalances(plan.balances.map((b) => ({ ...b, as_of: now.toISOString() })));
  if (plan.removeBalances.length > 0) await transport.deleteDriverBalances(orgId, plan.removeBalances);
  out.balances = plan.balances.length;
  return out;
}

/** Why the bridge refused a statement, in a line short enough for Data health. Never a figure off the statement: the message is the bridge's or the check's. */
function refusalText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return raw.replace(/\s+/g, " ").trim().slice(0, 300) || "The bridge refused it.";
}

/**
 * Each driver's balances as the desk has them now, for every driver at once (settlements plan 5.3, N-11): the unsettled loads and the year to date are read for all of them together, so a
 * run is the same handful of queries at 10 drivers or 500.
 */
async function balanceRows(orgId: string, workspaceId: string, drivers: readonly { id: string; sub: string }[], now: Date): Promise<DriverBalanceRow[]> {
  if (drivers.length === 0) return [];
  const tz = await workspaceTimezone(workspaceId);
  const today = toCentralLocal(now.getTime(), tz).slice(0, 10);
  const from = toCentralLocal(now.getTime() - UNSETTLED_DAYS * 86_400_000, tz).slice(0, 10);
  const ids = drivers.map((d) => d.id);
  const workerTypes = await resolvedWorkerTypes(workspaceId, ids);
  const [ledger, advances, options, unsettled, ytd] = await Promise.all([
    ledgerBalances(prisma, workspaceId, ids),
    prisma.driverAdvance.findMany({ where: { workspaceId, driverId: { in: ids } }, orderBy: [{ givenOn: "asc" }, { id: "asc" }] }),
    draftDeductionOptions(prisma, workspaceId, drivers.map((d) => ({ driverId: d.id, start: today, end: today, workerType: workerTypes.get(d.id) ?? null }))),
    eligibleLoadsFor(ids, from, today, workspaceId),
    statementYtdFor(ids, now, workspaceId, tz)
  ]);
  const out: DriverBalanceRow[] = [];
  for (const [i, d] of drivers.entries()) {
    const b = ledger.get(d.id)!;
    const loads = unsettled.get(d.id) ?? [];
    const pays = loads.map((l) => estimatedPay(l, workerTypes.get(d.id) ?? null));
    out.push(
      toBalanceRow({
        orgId,
        driverSub: d.sub,
        deskDriverId: d.id,
        escrowHeldCents: b.escrowHeldCents,
        advances: advances.filter((a) => a.driverId === d.id).map((a) => ({ label: advanceLabel(toAdvance(a)), owedCents: b.owedByAdvance[a.id] ?? 0 })),
        options: options[i]!.options,
        unsettled: { cents: pays.reduce((n, p) => n.plus(p ?? 0), new Prisma.Decimal(0)).times(100).toDecimalPlaces(0).toNumber(), loads: loads.length, unpriced: pays.filter((p) => p == null).length },
        ytd: ytd.get(d.id) ?? null
      })
    );
  }
  return out;
}
