import { createHash } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { resolvedWorkerTypes } from "@/server/tl/worker-type";
import { advanceLabel } from "@/lib/deductions";
import { assertStatementSafe, driverSafeStatement, payPlan, phoneRev, toBalanceRow, toStatementRow, type DriverBalanceRow } from "@/lib/driver-pay";
import { deskFileFolder } from "@/lib/load-documents";
import { rateConTotal } from "@/lib/pay";
import { loadSecrets } from "@/lib/secret-text";
import { linePay } from "@/lib/settlement";
import { milesGapSummary } from "@/lib/pay-arrangement";
import { buildStatementPdf } from "@/lib/statement-pdf";
import { toCentralLocal } from "@/lib/zoned";
import { num } from "@/server/tl/convert";
import { draftDeductionOptions, ledgerBalances, toAdvance } from "@/server/tl/deductions";
import { eligibleLoads, getSettlement } from "@/server/tl/settlement";
import { statementPdfData, statementYtd } from "@/server/tl/statement-pdf";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { workspaceTimezone } from "@/server/tl/zone";
import { BridgeTransportError, type BridgeTransport } from "./transport";

/** Statements finalized this long ago or less are on the phone; older ones stay on the desk. */
export const STATEMENT_DAYS = 400;
/** Loads delivered this long ago or less count as earned and not settled. */
const UNSETTLED_DAYS = 180;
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
  const drivers = await prisma.driver.findMany({ where: { workspaceId, phoneUserId: { not: null } }, select: { id: true, phoneUserId: true, freightFigures: true } });
  const figuresOn = new Set(drivers.filter((d) => d.freightFigures).map((d) => d.id));
  const subOf = new Map(drivers.map((d) => [d.id, d.phoneUserId!]));
  const since = new Date(now.getTime() - STATEMENT_DAYS * 86_400_000);
  const settled = await prisma.settlement.findMany({ where: { workspaceId, driverId: { in: drivers.map((d) => d.id) }, status: { in: ["final", "void"] }, finalizedAt: { gte: since } }, select: { id: true, driverId: true, status: true, finalizedAt: true, voidedAt: true, paidAt: true, paidMethod: true, payrollSentAt: true, payrollReference: true, payrollRejectedAt: true, total: true, workerType: true } });
  // The rated freight bill figures go only on a contractor's statement, of a driver the billing office turned them on for (settlements plan 3.4). Turning it on or off re-sends what is there.
  const typesNow = await resolvedWorkerTypes(workspaceId, settled.filter((s) => !s.workerType && figuresOn.has(s.driverId)).map((s) => s.driverId));
  const figuresFor = new Map(settled.map((s) => [s.id, figuresOn.has(s.driverId) && (s.workerType ?? typesNow.get(s.driverId)) === "contractor"]));

  const plan = payPlan({
    statements: settled.map((s) => ({ driverSub: subOf.get(s.driverId)!, id: s.id, rev: `${SHAPE}:${createHash("sha256").update(phoneRev(s, figuresFor.get(s.id))).digest("hex").slice(0, 24)}` })),
    thereStatements: await transport.driverStatementRows(orgId),
    balances: await balanceRows(orgId, workspaceId, drivers, now),
    thereBalances: await transport.driverBalanceRows(orgId)
  });

  if (plan.remove.length > 0) {
    await transport.removeDriverFiles(plan.remove.flatMap((r) => (r.pdf_path ? [r.pdf_path] : [])));
    await transport.deleteDriverStatements(orgId, plan.remove.map((r) => r.id));
    out.removed = plan.remove.length;
  }
  const oldPdf = new Map((await transport.driverStatementRows(orgId)).map((r) => [`${r.driver_sub}|${r.desk_statement_id}`, r.pdf_path]));
  const tz = plan.write.length > 0 ? await workspaceTimezone(workspaceId) : undefined;
  for (const w of plan.write) {
    try {
      const s = await getSettlement(w.id, workspaceId);
      const data = await statementPdfData(w.id, workspaceId, null, now);
      if (!s || !data || s.status === "draft") continue;
      const loads = await prisma.load.findMany({ where: { workspaceId, id: { in: s.statement.lines.map((l) => l.loadId) } }, select: { quotedRevenue: true, actualRevenue: true, fuelSurcharge: true, tonuRevenue: true, layoverPay: true, invoicedAmount: true } });
      const figures = figuresFor.get(w.id) ?? false;
      // With the figures on, the total a percent is taken of is the driver's to see; what else the load pays never is.
      const secrets = loads.flatMap((l) => loadSecrets(l).filter((n) => !figures || n !== rateConTotal(num(l.quotedRevenue), num(l.fuelSurcharge))));
      const pdf = await buildStatementPdf({ ...data, freight: figures ? data.freight : undefined, voidReason: null, statement: driverSafeStatement(data.statement, figures) });
      const path = `${deskFileFolder(orgId, w.driverSub)}st-${w.id}-${createHash("sha256").update(pdf).digest("hex").slice(0, 10)}.pdf`;
      const row = toStatementRow({ orgId, driverSub: w.driverSub, s, pdfPath: path, rev: w.rev, tz, figures });
      assertStatementSafe(row, secrets);
      await transport.uploadDeskFile(path, pdf, "application/pdf");
      await transport.upsertDriverStatement(row);
      const before = oldPdf.get(`${w.driverSub}|${w.id}`);
      if (before && before !== path) await transport.removeDriverFiles([before]);
      out.statements += 1;
    } catch (e) {
      out.failed += 1;
      if (e instanceof BridgeTransportError && e.code === "unreachable") return out;
    }
  }
  if (plan.balances.length > 0) await transport.upsertDriverBalances(plan.balances.map((b) => ({ ...b, as_of: now.toISOString() })));
  if (plan.removeBalances.length > 0) await transport.deleteDriverBalances(orgId, plan.removeBalances);
  out.balances = plan.balances.length;
  return out;
}

/** Each linked driver's balances as the desk has them now. */
async function balanceRows(orgId: string, workspaceId: string, drivers: readonly { id: string; phoneUserId: string | null }[], now: Date): Promise<DriverBalanceRow[]> {
  if (drivers.length === 0) return [];
  const tz = await workspaceTimezone(workspaceId);
  const today = toCentralLocal(now.getTime(), tz).slice(0, 10);
  const from = toCentralLocal(now.getTime() - UNSETTLED_DAYS * 86_400_000, tz).slice(0, 10);
  const ids = drivers.map((d) => d.id);
  const workerTypes = await resolvedWorkerTypes(workspaceId, ids);
  const [ledger, advances, options] = await Promise.all([
    ledgerBalances(prisma, workspaceId, ids),
    prisma.driverAdvance.findMany({ where: { workspaceId, driverId: { in: ids } }, orderBy: [{ givenOn: "asc" }, { id: "asc" }] }),
    draftDeductionOptions(prisma, workspaceId, drivers.map((d) => ({ driverId: d.id, start: today, end: today, workerType: workerTypes.get(d.id) ?? null })))
  ]);
  const out: DriverBalanceRow[] = [];
  for (const [i, d] of drivers.entries()) {
    const b = ledger.get(d.id)!;
    const loads = await eligibleLoads(d.id, from, today, workspaceId);
    const pays = loads.map((l) => {
      const isLeg = l.loadLegId != null;
      const effectiveMiles = !isLeg && l.loggedMiles != null ? milesGapSummary(l.loggedMiles, l.loadedMiles, l.payMilesBasis ?? "logged").paidMiles : l.loadedMiles;
      return linePay(l.payKind, l.payRate, effectiveMiles, l.assignedHours, l.rateConTotal, l.legMiles ?? null, isLeg);
    });
    out.push(
      toBalanceRow({
        orgId,
        driverSub: d.phoneUserId!,
        deskDriverId: d.id,
        escrowHeldCents: b.escrowHeldCents,
        advances: advances.filter((a) => a.driverId === d.id).map((a) => ({ label: advanceLabel(toAdvance(a)), owedCents: b.owedByAdvance[a.id] ?? 0 })),
        options: options[i]!.options,
        unsettled: { cents: pays.reduce((n, p) => n.plus(p ?? 0), new Prisma.Decimal(0)).times(100).toDecimalPlaces(0).toNumber(), loads: loads.length, unpriced: pays.filter((p) => p == null).length },
        ytd: await statementYtd(d.id, now, workspaceId, tz)
      })
    );
  }
  return out;
}
