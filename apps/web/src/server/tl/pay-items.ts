import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { usd } from "@/lib/desk-format";
import { checkPayItems, PAY_ITEMS, payItemLabel, resolvePayItems, suggestExtras, type PayItemForm, type PayItemRate, type Suggestion } from "@/lib/pay-items";
import type { SettlementLoad } from "@/lib/settlement";
import { recordAudit } from "./audit";
import { currentWorkspaceId } from "./workspace";

/** What the fleet pays its drivers for extras, and what each load on a draft looks to have earned (settlements plan 4.7). The rates and the rules are lib/pay-items.ts; nothing here adds a line. */
type Db = Prisma.TransactionClient | typeof prisma;

export async function payItemRates(workspaceId = currentWorkspaceId(), db: Db = prisma): Promise<PayItemRate[]> {
  const rows = await db.payItemRate.findMany({ where: { workspaceId } });
  return resolvePayItems(rows.map((r) => ({ item: r.item, amountCents: new Prisma.Decimal(r.amount).times(100).toDecimalPlaces(0).toNumber(), afterMinutes: r.afterMinutes })));
}

export async function savePayItems(form: PayItemForm, now = new Date(), workspaceId = currentWorkspaceId()): Promise<{ ok: true; changed: boolean } | { ok: false; errors: Record<string, string> }> {
  const check = checkPayItems(form);
  if (!check.ok) return check;
  const before = await payItemRates(workspaceId);
  const said = (r: PayItemRate) => `${usd(r.amountCents / 100, 2)} ${PAY_ITEMS.find((p) => p.item === r.item)!.unit}${r.afterMinutes == null ? "" : ` after ${r.afterMinutes / 60} h`}`;
  const moved = check.rows.filter((r) => said(r) !== said(before.find((b) => b.item === r.item)!));
  if (moved.length === 0) return { ok: true, changed: false };
  await prisma.$transaction(async (tx) => {
    for (const r of check.rows) {
      const data = { amount: new Prisma.Decimal(r.amountCents).div(100), afterMinutes: r.afterMinutes };
      await tx.payItemRate.upsert({ where: { workspaceId_item: { workspaceId, item: r.item } }, create: { workspaceId, item: r.item, ...data }, update: data });
    }
    const snap = (rows: readonly PayItemRate[]) => Object.fromEntries(rows.map((r) => [payItemLabel(r.item), said(r)]));
    await recordAudit({ entity: "settings", action: "pay_settings_changed", summary: `Driver pay for extras: ${moved.map((r) => `${payItemLabel(r.item).toLowerCase()} ${said(r)}`).join(", ")}`, before: snap(before), after: snap(check.rows), at: now, workspaceId }, tx);
  });
  return { ok: true, changed: true };
}

/** The extras the loads on a draft look to have earned. Not a relay leg's (whose wait it was is not known), and none already paid for that load on a statement that stands. */
export async function suggestedExtras(db: Db, workspaceId: string, loads: readonly SettlementLoad[]): Promise<Suggestion[]> {
  const whole = loads.filter((l) => l.loadLegId == null);
  if (whole.length === 0) return [];
  const ids = whole.map((l) => l.loadId);
  const [rates, rows, paid] = await Promise.all([
    payItemRates(workspaceId, db),
    db.load.findMany({ where: { workspaceId, id: { in: ids } }, select: { id: true, layoverPay: true, stops: { select: { waitMinutes: true }, orderBy: { stopSequence: "asc" } } } }),
    db.settlementLine.findMany({ where: { workspaceId, kind: "adjustment", loadId: { in: ids }, adjustmentType: { not: null }, settlement: { status: "final" } }, select: { loadId: true, adjustmentType: true } })
  ]);
  const done = new Set(paid.map((p) => `${p.loadId}:${p.adjustmentType}`));
  return whole.flatMap((l) => {
    const r = rows.find((x) => x.id === l.loadId);
    if (!r) return [];
    return suggestExtras({ loadId: l.loadId, loadNumber: l.loadNumber, stops: r.stops, layover: r.layoverPay != null && new Prisma.Decimal(r.layoverPay).gt(0) }, rates).filter((s) => !done.has(s.key));
  });
}
