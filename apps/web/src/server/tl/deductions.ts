import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { advanceLabel, deductionKindLabel, isDeductionKind, proposeAdvances, proposeDeductions, validateAdvance, validateDeduction, type AdvanceRecord, type AdvanceValues, type DeductionOption, type DeductionRule, type DeductionValues, type LedgerBalances } from "@/lib/deductions";
import { escrowReturn, type EscrowReturn } from "@/lib/lease-end";
import { workspaceTimezone } from "./zone";
import { toCentralLocal } from "@/lib/zoned";
import { usd } from "@/lib/desk-format";
import { recordAudit } from "./audit";
import { currentWorkspaceId } from "./workspace";
import { allowedFor } from "./scope";
import { terminalFilter, type Terminals, terminalIs } from "@/lib/scope";
import { interestOwed } from "./escrow-interest";
import { resolvedWorkerType, resolvedWorkerTypes } from "./worker-type";

/** A driver held to the person's terminal limit (null: not limited): a driver outside it reads as not there, so a rule or an advance cannot be set or changed by id alone. */
const terminalIn = (al: Terminals): Prisma.DriverWhereInput => terminalIs(al);

/**
 * Recurring deductions and escrow (docs/MONEY_PLAN.md, Wave 4 step 3, rule K): the rules on a driver, the ledger balances they are checked against, and what a draft statement is offered.
 * The pure rules are lib/deductions.ts. A W-2 employee's deductions run through payroll (rule E), so an employee is offered none and cannot be given a rule here.
 */
type Db = Prisma.TransactionClient | typeof prisma;

const cents = (d: Prisma.Decimal | null | undefined): number => (d == null ? 0 : new Prisma.Decimal(d).times(100).toDecimalPlaces(0).toNumber());
const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

type RuleRow = Prisma.DriverDeductionGetPayload<object>;
export const toRule = (r: RuleRow): DeductionRule => ({ id: r.id, kind: isDeductionKind(r.kind) ? r.kind : "other", label: r.label, amountCents: cents(r.amount), goalCents: r.goal == null ? null : cents(r.goal), startsOn: ymd(r.startsOn), endsOn: ymd(r.endsOn), active: r.active });

/**
 * Per driver, what the ledger says: taken per non-escrow rule, the escrow held, and what is owed on each advance. `upTo` is the ledger as it stood when a statement was finalized (settlements
 * plan 3.1): the entries of final statements finalized by then, and the ones made outside a statement by then. A voided statement's entries are gone, so it drops out by itself.
 */
export async function ledgerBalances(db: Db, workspaceId: string, driverIds: readonly string[], upTo?: Date): Promise<Map<string, Required<LedgerBalances>>> {
  const out = new Map<string, Required<LedgerBalances>>(driverIds.map((d) => [d, { takenByRule: {}, escrowHeldCents: 0, owedByAdvance: {} }]));
  if (driverIds.length === 0) return out;
  const sums = await db.driverLedgerEntry.groupBy({ by: ["driverId", "deductionId", "advanceId", "kind"], where: { workspaceId, driverId: { in: [...driverIds] }, ...(upTo ? { OR: [{ settlement: { is: { status: "final", finalizedAt: { lte: upTo } } } }, { settlementId: null, createdAt: { lte: upTo } }] } : {}) }, _sum: { amount: true } });
  for (const g of sums) {
    const b = out.get(g.driverId)!;
    const c = cents(g._sum.amount);
    // Signed as on the statement: escrow held, deductions and repayments are negative; a release and the advance itself positive. Owed on an advance = given + repaid (negative).
    if (g.kind === "escrow" || g.kind === "escrow_release") b.escrowHeldCents -= c;
    else if (g.kind === "advance" || g.kind === "advance_repaid") {
      if (g.advanceId) b.owedByAdvance[g.advanceId] = (b.owedByAdvance[g.advanceId] ?? 0) + c;
    } else if (g.deductionId) b.takenByRule[g.deductionId] = (b.takenByRule[g.deductionId] ?? 0) - c;
  }
  return out;
}

type AdvanceRow = Prisma.DriverAdvanceGetPayload<object>;
export const toAdvance = (a: AdvanceRow): AdvanceRecord => ({ id: a.id, amountCents: cents(a.amount), repayCents: cents(a.repayAmount), givenOn: a.givenOn.toISOString().slice(0, 10), method: a.method, active: a.active, note: a.note });

/** What a draft for this driver and period is offered, and the escrow held before it. Employees: nothing (rule E). */
export async function draftDeductionOptions(db: Db, workspaceId: string, drafts: ReadonlyArray<{ driverId: string; start: string; end: string; workerType: string | null }>): Promise<Array<{ options: DeductionOption[]; escrowHeldCents: number }>> {
  const driverIds = [...new Set(drafts.filter((d) => d.workerType !== "employee").map((d) => d.driverId))];
  const [rules, advances, balances, ended] = await Promise.all([
    driverIds.length === 0 ? Promise.resolve([] as RuleRow[]) : db.driverDeduction.findMany({ where: { workspaceId, driverId: { in: driverIds }, active: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    driverIds.length === 0 ? Promise.resolve([] as AdvanceRow[]) : db.driverAdvance.findMany({ where: { workspaceId, driverId: { in: driverIds }, active: true }, orderBy: [{ givenOn: "asc" }, { createdAt: "asc" }, { id: "asc" }] }),
    ledgerBalances(db, workspaceId, driverIds),
    driverIds.length === 0 ? Promise.resolve([]) : db.driver.findMany({ where: { workspaceId, id: { in: driverIds }, leaseEndedOn: { not: null } }, select: { id: true, active: true } })
  ]);
  // A lease that has ended takes no more escrow (settlements plan 3.3): what is held goes back. A driver brought back keeps the old lease's end only while its escrow is still held
  // (Drivers plan Q5): no new escrow until it has gone back, then escrow is taken as usual.
  const closed = new Set(ended.filter((d) => !d.active || (balances.get(d.id)?.escrowHeldCents ?? 0) > 0).map((d) => d.id));
  return drafts.map((d) => {
    if (d.workerType === "employee") return { options: [], escrowHeldCents: 0 };
    const b = balances.get(d.driverId) ?? { takenByRule: {}, escrowHeldCents: 0, owedByAdvance: {} };
    // Deductions first, then advance repayments, oldest advance first.
    const options = [...proposeDeductions(rules.filter((r) => r.driverId === d.driverId && !(r.kind === "escrow" && closed.has(d.driverId))).map(toRule), b, d.start, d.end), ...proposeAdvances(advances.filter((a) => a.driverId === d.driverId).map(toAdvance), b, d.end)];
    return { options, escrowHeldCents: b.escrowHeldCents };
  });
}

// ── Escrow to give back (settlements plan 3.3) ────────────────────────────────────────────────

/** `interest`: their lease has ended and interest on the fund is still owed, whether or not the fund itself has gone back (a quarter had no rate when it did). */
export type EscrowToReturn = { driverId: string; driverName: string; heldCents: number; back: EscrowReturn; interest: boolean };

/**
 * The drivers out of service that the fleet still holds escrow for (or owes interest on it), and when each fund is due back; the soonest first, one with no lease end date before them all.
 * Also a driver brought back while the old lease's escrow is held (Drivers plan Q5): their lease end stays, so the fund is still due back by it.
 */
export async function escrowToReturn(workspaceId: string, now: Date, terminal: Terminals = null): Promise<EscrowToReturn[]> {
  const drivers = await prisma.driver.findMany({ where: { workspaceId, OR: [{ active: false }, { leaseEndedOn: { not: null } }], ...terminalIn(terminal), ledger: { some: { kind: "escrow" } } }, select: { id: true, name: true, leaseEndedOn: true } });
  if (drivers.length === 0) return [];
  const ended = drivers.filter((d) => d.leaseEndedOn);
  const types = await resolvedWorkerTypes(workspaceId, ended.map((d) => d.id));
  const [balances, tz, owed] = await Promise.all([ledgerBalances(prisma, workspaceId, drivers.map((d) => d.id)), workspaceTimezone(workspaceId), interestOwed(prisma, workspaceId, ended.map((d) => ({ driverId: d.id, workerType: types.get(d.id) ?? null })), now)]);
  const unpaid = (id: string) => (owed.get(id)?.lines.length ?? 0) + (owed.get(id)?.missing.length ?? 0) > 0;
  const today = toCentralLocal(now.getTime(), tz).slice(0, 10);
  return drivers
    .map((d): EscrowToReturn => ({ driverId: d.id, driverName: d.name, heldCents: balances.get(d.id)?.escrowHeldCents ?? 0, back: escrowReturn(ymd(d.leaseEndedOn), today), interest: unpaid(d.id) }))
    .filter((d) => d.heldCents > 0 || d.interest)
    .sort((a, b) => (a.back.dueBy ?? "").localeCompare(b.back.dueBy ?? "") || a.driverName.localeCompare(b.driverName));
}

// ── The driver page ───────────────────────────────────────────────────────────────────────────

export type DeductionSummary = { rule: DeductionRule; soFarCents: number };
export type AdvanceSummary = { advance: AdvanceRecord; owedCents: number };
export type LedgerRow = { id: string; kind: string; label: string; amount: number; reason: string | null; statementId: string | null; statementNumber: string | null; at: Date };

/** A driver's rules, advances, balances and recent ledger. Held to the person's terminal limit (settlements plan 2.3): null for a driver outside it, as if they were not there. */
export async function driverDeductions(driverId: string, workspaceId = currentWorkspaceId(), allowed?: Terminals) {
  const al = await allowedFor(workspaceId, allowed);
  if (al != null && !(await prisma.driver.findFirst({ where: { id: driverId, workspaceId, ...terminalIn(al) }, select: { id: true } }))) return null;
  const [rules, advances, balances, recent, driver] = await Promise.all([
    prisma.driverDeduction.findMany({ where: { workspaceId, driverId }, orderBy: [{ active: "desc" }, { createdAt: "asc" }] }),
    prisma.driverAdvance.findMany({ where: { workspaceId, driverId }, orderBy: [{ givenOn: "desc" }, { createdAt: "desc" }] }),
    ledgerBalances(prisma, workspaceId, [driverId]),
    prisma.driverLedgerEntry.findMany({ where: { workspaceId, driverId }, include: { settlement: { select: { id: true, number: true } } }, orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: 15 }),
    resolvedWorkerType(workspaceId, driverId)
  ]);
  const b = balances.get(driverId)!;
  return {
    employee: driver === "employee",
    escrowHeldCents: b.escrowHeldCents,
    rules: rules.map((r): DeductionSummary => ({ rule: toRule(r), soFarCents: r.kind === "escrow" ? b.escrowHeldCents : (b.takenByRule[r.id] ?? 0) })),
    advances: advances.map((a): AdvanceSummary => ({ advance: toAdvance(a), owedCents: b.owedByAdvance[a.id] ?? 0 })),
    owedCents: Object.values(b.owedByAdvance).reduce((n, c) => n + c, 0),
    today: toCentralLocal(Date.now(), await workspaceTimezone(workspaceId)).slice(0, 10),
    ledger: recent.map((e): LedgerRow => ({ id: e.id, kind: e.kind, label: e.label, amount: new Prisma.Decimal(e.amount).toNumber(), reason: e.reason, statementId: e.settlement?.id ?? null, statementNumber: e.settlement?.number ?? null, at: e.createdAt }))
  };
}

export type DeductionSave = { ok: true; id: string; changed: boolean } | { ok: false; error?: string; errors?: Partial<Record<keyof DeductionValues, string>> };

const day = (s: string) => (s ? new Date(`${s}T00:00:00Z`) : null);
const money = (c: number | null) => (c == null ? null : usd(c / 100, 2));

/** Add a rule to a driver, or change one. A change applies to statements finalized from now on; what was taken stays in the ledger. */
export async function saveDeduction(raw: Record<string, unknown>, driverId: string, id: string | null, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<DeductionSave> {
  const check = validateDeduction(raw);
  if (!check.ok) return { ok: false, errors: check.errors };
  const driver = await prisma.driver.findFirst({ where: { id: driverId, workspaceId, ...terminalIn(await allowedFor(workspaceId, allowed)) } });
  if (!driver) return { ok: false, error: "That driver does not exist." };
  if ((await resolvedWorkerType(workspaceId, driver.id)) === "employee") return { ok: false, error: `${driver.name} is a W-2 employee: deductions for an employee run through payroll, not the driver statement.` };
  const v = check.value;
  const data = { kind: v.kind, label: v.label, amount: new Prisma.Decimal(check.amountCents).div(100), goal: check.goalCents == null ? null : new Prisma.Decimal(check.goalCents).div(100), startsOn: day(v.startsOn), endsOn: day(v.endsOn) };
  const snap = (x: { kind: string; label: string; amountCents: number; goalCents: number | null; startsOn: string | null; endsOn: string | null }) => ({
    What: `${deductionKindLabel(x.kind)}: ${x.label}`,
    "Per statement": money(x.amountCents),
    [x.kind === "escrow" ? "Goal" : "Cap"]: money(x.goalCents),
    From: x.startsOn,
    To: x.endsOn
  });
  const after = snap({ kind: v.kind, label: v.label, amountCents: check.amountCents, goalCents: check.goalCents, startsOn: v.startsOn || null, endsOn: v.endsOn || null });
  if (id == null) {
    const made = await prisma.$transaction(async (tx) => {
      const r = await tx.driverDeduction.create({ data: { workspaceId, driverId, ...data } });
      await recordAudit({ entity: "fleet", entityId: driverId, action: "deduction_added", summary: `${driver.name}: ${deductionKindLabel(v.kind).toLowerCase()} deduction "${v.label}" added, ${money(check.amountCents)} a statement`, before: null, after, at: now, workspaceId }, tx);
      return r;
    });
    return { ok: true, id: made.id, changed: true };
  }
  const prev = await prisma.driverDeduction.findFirst({ where: { id, workspaceId, driverId } });
  if (!prev) return { ok: false, error: "That deduction does not exist." };
  const p = toRule(prev);
  const before = snap({ kind: p.kind, label: p.label, amountCents: p.amountCents, goalCents: p.goalCents, startsOn: p.startsOn, endsOn: p.endsOn });
  if (JSON.stringify(before) === JSON.stringify(after)) return { ok: true, id, changed: false };
  // Its kind decides which ledger it fills: once something has been taken under it, it stays that kind.
  if (prev.kind !== v.kind && (await prisma.driverLedgerEntry.count({ where: { deductionId: id } })) > 0) return { ok: false, errors: { kind: "Money has been taken under this deduction, so its kind stays. Stop it and add a new one." } };
  await prisma.$transaction(async (tx) => {
    await tx.driverDeduction.update({ where: { id }, data });
    await recordAudit({ entity: "fleet", entityId: driverId, action: "deduction_changed", summary: `${driver.name}: deduction "${v.label}" changed`, before, after, at: now, workspaceId }, tx);
  });
  return { ok: true, id, changed: true };
}

/** Stop a rule (it is no longer offered) or start it again. Never deleted: the ledger names it. */
export async function setDeductionActive(id: string, active: boolean, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await prisma.driverDeduction.findFirst({ where: { id, workspaceId, driver: terminalIn(await allowedFor(workspaceId, allowed)) }, include: { driver: { select: { id: true, name: true } } } });
  if (!r) return { ok: false, error: "That deduction does not exist." };
  if (r.active === active) return { ok: true };
  if (active && (await resolvedWorkerType(workspaceId, r.driver.id)) === "employee") return { ok: false, error: `${r.driver.name} is a W-2 employee: deductions run through payroll.` };
  await prisma.$transaction(async (tx) => {
    await tx.driverDeduction.update({ where: { id }, data: { active } });
    await recordAudit({ entity: "fleet", entityId: r.driver.id, action: active ? "deduction_started" : "deduction_stopped", summary: `${r.driver.name}: deduction "${r.label}" ${active ? "started again" : "stopped"}`, before: { Active: r.active ? "Yes" : "No" }, after: { Active: active ? "Yes" : "No" }, at: now, workspaceId }, tx);
  });
  return { ok: true };
}

// ── Advances (Wave 4 step 4) ──────────────────────────────────────────────────────────────────

export type AdvanceSave = { ok: true; id: string } | { ok: false; error?: string; errors?: Partial<Record<keyof AdvanceValues, string>> };

/**
 * Record money given to a contractor ahead of their pay: the advance and its ledger entry (money given, owed back) in one transaction. Repaid by a proposed line on each statement until it is
 * cleared. A W-2 employee's advances run through payroll (rule E).
 */
export async function recordAdvance(raw: Record<string, unknown>, driverId: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<AdvanceSave> {
  const today = toCentralLocal(now.getTime(), await workspaceTimezone(workspaceId)).slice(0, 10);
  const check = validateAdvance(raw, today);
  if (!check.ok) return { ok: false, errors: check.errors };
  const driver = await prisma.driver.findFirst({ where: { id: driverId, workspaceId, ...terminalIn(await allowedFor(workspaceId, allowed)) } });
  if (!driver) return { ok: false, error: "That driver does not exist." };
  if ((await resolvedWorkerType(workspaceId, driver.id)) === "employee") return { ok: false, error: `${driver.name} is a W-2 employee: an advance for an employee runs through payroll, not the driver statement.` };
  const v = check.value;
  const label = advanceLabel({ amountCents: check.amountCents, givenOn: v.givenOn, method: v.method });
  const made = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`select id from drivers where id = ${driverId} for update`;
    const a = await tx.driverAdvance.create({ data: { workspaceId, driverId, amount: new Prisma.Decimal(check.amountCents).div(100), givenOn: new Date(`${v.givenOn}T00:00:00Z`), method: v.method, repayAmount: new Prisma.Decimal(check.repayCents).div(100), note: v.note || null } });
    await tx.driverLedgerEntry.create({ data: { workspaceId, driverId, advanceId: a.id, kind: "advance", label, amount: new Prisma.Decimal(check.amountCents).div(100), reason: v.note || null } });
    await recordAudit({ entity: "fleet", entityId: driverId, action: "advance_given", summary: `${driver.name}: ${label.charAt(0).toLowerCase()}${label.slice(1)}, repaid ${money(check.repayCents)} a statement`, before: null, after: { Advance: money(check.amountCents), Given: v.givenOn, How: v.method, "Repaid per statement": money(check.repayCents), Note: v.note || null }, at: now, workspaceId }, tx);
    return a;
  });
  return { ok: true, id: made.id };
}

/** Pause an advance's repayment (it is not proposed) or resume it. What is owed does not change. */
export async function setAdvanceActive(id: string, active: boolean, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<{ ok: true } | { ok: false; error: string }> {
  const a = await prisma.driverAdvance.findFirst({ where: { id, workspaceId, driver: terminalIn(await allowedFor(workspaceId, allowed)) }, include: { driver: { select: { name: true } } } });
  if (!a) return { ok: false, error: "That advance does not exist." };
  if (a.active === active) return { ok: true };
  const label = advanceLabel(toAdvance(a));
  await prisma.$transaction(async (tx) => {
    await tx.driverAdvance.update({ where: { id }, data: { active } });
    await recordAudit({ entity: "fleet", entityId: a.driverId, action: active ? "advance_resumed" : "advance_paused", summary: `${a.driver.name}: repayment of the ${label.charAt(0).toLowerCase()}${label.slice(1)} ${active ? "resumed" : "paused"}`, before: { Repaying: a.active ? "Yes" : "No" }, after: { Repaying: active ? "Yes" : "No" }, at: now, workspaceId }, tx);
  });
  return { ok: true };
}
