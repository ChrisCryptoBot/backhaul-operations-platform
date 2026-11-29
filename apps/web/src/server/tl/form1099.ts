import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { addressText, form1099Threshold, fromCents, isExemptClassification, paidThroughPayroll, profileGaps, tallyLines, taxClassificationLabel, thresholdNote, tinStatusLabel, tinTypeLabel } from "@/lib/form1099";
import { providerName } from "@/server/partners/call";
import { terminalFilter, type Terminals } from "@/lib/scope";
import { centralMidnight } from "@/lib/zoned";
import { toCsv, type CsvCell } from "@/lib/csv";
import { INTEREST_1099_CENTS } from "@/lib/escrow-interest";
import { currentWorkspaceId } from "./workspace";
import { workspaceTimezone } from "./zone";
import { resolvedWorkerTypes } from "./worker-type";
import { recordAudit } from "./audit";

/**
 * The yearly contractor 1099 totals (docs/MONEY_PLAN.md, Wave 4 step 2). The first statement reader built on the rows: every figure comes from `SettlementLine`, never from a statement's
 * `lines` / `adjustments` / `fuel` JSON.
 *
 * Which statements count: finalized (never draft or void), for a driver set up as a contractor (W-2 employees go through payroll, rule E), paid in the tax year by the calendar day in the
 * workspace's own zone (cash basis). Paid covers both paths: a person marking it paid (check, transfer) and payroll's paid event. A statement finalized and not paid yet does not count; those
 * are listed apart so the accountant knows they exist.
 *
 * Gross and net are worked out by lib/form1099.ts (gross = pay rows; net = every row). A negative hand-typed adjustment is money off and does not lower gross.
 */
export type Form1099Row = {
  driverId: string;
  name: string;
  /** The legal name, or the driver's name when none is set (legalNameMissing says which). */
  legalName: string;
  legalNameMissing: boolean;
  tinType: string | null;
  tinLast4: string | null;
  tinStatus: string;
  address: string | null;
  /** The W-9 classification (Phase 3); an exempt one (a corporation) is shown, marked, and never counted as needing a 1099. */
  taxClassification: string | null;
  exempt: boolean;
  statements: number;
  /** Box 1 gross for every statement paid in the year, and the net (every row). */
  gross: number;
  net: number;
  /** Phase 3 (Q3): the gross paid directly by the carrier (check, transfer, cash, other) and the gross paid through a payroll company. */
  grossDirect: number;
  grossPayroll: number;
  /** The gross the carrier files a 1099 for: the direct gross when the payroll company files its own, else all of it. The threshold is checked on this. */
  youFileGross: number;
  overThreshold: boolean;
  /** Paid through a payroll company that files, net of deductions: its 1099 may show the net, not the gross on this page (Q3/Q4). */
  payrollNetDiffers: boolean;
  payrollNet: number;
  /** Advances given and not repaid by the end of the year (Q13): shown, never added to box 1 unless forgiven. */
  advancesOwed: number;
  /** Interest on escrow paid in the year (settlements plan 3.2): never in box 1; reported on a 1099-INT at $10 or more (an exempt corporation is not). */
  interest: number;
  needs1099Int: boolean;
  /** What the 1099 is missing, in words; flagged on a contractor over the threshold. */
  gaps: string[];
  /** Line kinds the 1099 rules do not know yet: counted in net, never in gross. */
  unknownKinds: string[];
  /** The rows do not add up to the statements' totals (rule J says they always do). */
  rowsDisagree: boolean;
};

export type Form1099Unpaid = { id: string; number: string; driverId: string; driverName: string; finalizedAt: Date | null; total: number };

export type WhoFiles = { providerFiles: boolean; setting: boolean | null; connected: string | null };

export type Form1099Report = {
  year: number;
  threshold: number;
  note: string;
  zone: string;
  whoFiles: WhoFiles;
  rows: Form1099Row[];
  totals: { contractors: number; over: number; incompleteOver: number; exempt: number; gross: number; net: number; statements: number };
  unpaid: { count: number; total: number; rows: Form1099Unpaid[] };
  hiddenByTerminal: number;
};

const cents = (d: Prisma.Decimal | null): number => (d == null ? 0 : new Prisma.Decimal(d).times(100).toDecimalPlaces(0).toNumber());

/** The instants the tax year starts and ends at in the workspace's zone: [from, to). */
export function yearBounds(year: number, zone: string): { from: Date; to: Date } {
  return { from: new Date(centralMidnight(year, 0, 1, zone)), to: new Date(centralMidnight(year + 1, 0, 1, zone)) };
}

/**
 * Who files the 1099 for contractor pay that went through a payroll company (Payroll plan Phase 3, Q3): the workspace's own answer when it gave one, else the
 * connection decides (a payroll company connected files the 1099s for what it pays, as Gusto does). Pay the carrier sent directly is always the carrier's to file.
 */
export async function whoFiles1099(workspaceId: string): Promise<WhoFiles> {
  const [ws, conn] = await Promise.all([
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: { payrollFiles1099: true } }),
    prisma.partnerConnection.findFirst({ where: { workspaceId, capability: "payroll", status: "connected" }, select: { provider: true } })
  ]);
  const connected = conn ? providerName(conn.provider) : null;
  const setting = ws?.payrollFiles1099 ?? null;
  return { providerFiles: setting ?? connected != null, setting, connected };
}

export async function contractor1099(year: number, opts: { terminal?: Terminals } = {}, workspaceId = currentWorkspaceId()): Promise<Form1099Report> {
  const zone = await workspaceTimezone(workspaceId);
  const { from, to } = yearBounds(year, zone);
  const threshold = form1099Threshold(year);
  const whoFiles = await whoFiles1099(workspaceId);
  // Contractors by the worker type frozen on each statement (Payroll plan Phase 2), so reclassifying a driver later never moves what was already paid; a statement from
  // before that column goes by the driver's resolved pay arrangement.
  // Not an employee: frozen as a contractor, or not frozen yet (NULL, which a plain "not employee" filter would drop in SQL).
  const notEmployee = { OR: [{ workerType: "contractor" }, { workerType: null }] };
  const scoped = opts.terminal != null ? { driver: { terminal: terminalFilter(opts.terminal) } } : {};
  const paidWhere = { workspaceId, status: "final", paidAt: { gte: from, lt: to }, ...notEmployee, ...scoped };
  const unpaidWhere = { workspaceId, status: "final", paidAt: null, finalizedAt: { lt: to }, ...notEmployee, ...scoped };

  const [paidAll, unpaidAll, unscopedPaid] = await Promise.all([
    prisma.settlement.findMany({ where: paidWhere, select: { id: true, driverId: true, total: true, workerType: true, paidMethod: true } }),
    prisma.settlement.findMany({ where: unpaidWhere, select: { id: true, number: true, driverId: true, total: true, finalizedAt: true, workerType: true, driver: { select: { name: true } } }, orderBy: [{ finalizedAt: "asc" }, { number: "asc" }] }),
    opts.terminal != null ? prisma.settlement.findMany({ where: { workspaceId, status: "final", paidAt: { gte: from, lt: to }, ...notEmployee }, select: { id: true, driverId: true, workerType: true } }) : Promise.resolve([])
  ]);
  const legacy = await resolvedWorkerTypes(workspaceId, [...paidAll, ...unpaidAll, ...unscopedPaid].filter((s) => !s.workerType).map((s) => s.driverId));
  const isContractor = (s: { workerType: string | null; driverId: string }) => (s.workerType ?? legacy.get(s.driverId)) === "contractor";
  const statements = paidAll.filter(isContractor);
  const unpaid = unpaidAll.filter(isContractor);
  const hiddenByTerminal = opts.terminal != null ? Math.max(0, unscopedPaid.filter(isContractor).length - statements.length) : 0;

  // The rows summed in the database (Phase 3, P-22): per statement and kind, positive and negative apart (a typed adjustment is pay when positive, money off when
  // negative), instead of every line of the year in memory or a list of every statement id in the query.
  const byStatement = new Map(statements.map((s) => [s.id, s]));
  const driverIds = [...new Set(statements.map((s) => s.driverId))];
  const lineWhere = { workspaceId, settlement: paidWhere };
  const [plus, minus, drivers, advances] = await Promise.all([
    statements.length === 0 ? Promise.resolve([]) : prisma.settlementLine.groupBy({ by: ["settlementId", "kind", "adjustmentType"], where: { ...lineWhere, amount: { gt: 0 } }, _sum: { amount: true } }),
    statements.length === 0 ? Promise.resolve([]) : prisma.settlementLine.groupBy({ by: ["settlementId", "kind", "adjustmentType"], where: { ...lineWhere, amount: { lt: 0 } }, _sum: { amount: true } }),
    prisma.driver.findMany({ where: { workspaceId, id: { in: driverIds } } }),
    // Owed on advances at the end of the year: what was given less what came back, by ledger entries written before then (Q13).
    driverIds.length === 0 ? Promise.resolve([]) : prisma.driverLedgerEntry.groupBy({ by: ["driverId"], where: { workspaceId, driverId: { in: driverIds }, kind: { in: ["advance", "advance_repaid"] }, createdAt: { lt: to } }, _sum: { amount: true } })
  ]);
  type Lines = { all: { kind: string; cents: number; adjustmentType: string | null }[]; payroll: { kind: string; cents: number; adjustmentType: string | null }[] };
  const linesBy = new Map<string, Lines>();
  for (const g of [...plus, ...minus]) {
    const s = byStatement.get(g.settlementId);
    if (!s) continue; // an employee's statement (by its driver's resolved type) found by the line filter
    const l = linesBy.get(s.driverId) ?? { all: [], payroll: [] };
    const row = { kind: g.kind, cents: cents(g._sum.amount), adjustmentType: g.adjustmentType };
    l.all.push(row);
    if (paidThroughPayroll(s.paidMethod)) l.payroll.push(row);
    linesBy.set(s.driverId, l);
  }
  const owedBy = new Map(advances.map((a) => [a.driverId, Math.max(0, cents(a._sum.amount))]));
  const totalsBy = new Map<string, { n: number; cents: number }>();
  for (const s of statements) {
    const t = totalsBy.get(s.driverId) ?? { n: 0, cents: 0 };
    totalsBy.set(s.driverId, { n: t.n + 1, cents: t.cents + cents(s.total) });
  }

  let grossCents = 0;
  let netCents = 0;
  const rows: Form1099Row[] = drivers.map((d) => {
    const l = linesBy.get(d.id) ?? { all: [], payroll: [] };
    const tally = tallyLines(l.all);
    const viaPayroll = tallyLines(l.payroll);
    const interestCents = l.all.reduce((n, x) => (x.kind === "escrow_interest" ? n + x.cents : n), 0);
    const t = totalsBy.get(d.id)!;
    grossCents += tally.grossCents;
    netCents += tally.netCents;
    const youFileCents = whoFiles.providerFiles ? tally.grossCents - viaPayroll.grossCents : tally.grossCents;
    return {
      driverId: d.id,
      name: d.name,
      legalName: d.legalName?.trim() || d.name,
      legalNameMissing: !d.legalName?.trim(),
      tinType: d.tinType,
      tinLast4: d.tinLast4,
      tinStatus: d.tinStatus,
      address: addressText(d),
      taxClassification: d.taxClassification,
      exempt: isExemptClassification(d.taxClassification),
      statements: t.n,
      gross: fromCents(tally.grossCents),
      net: fromCents(tally.netCents),
      grossDirect: fromCents(tally.grossCents - viaPayroll.grossCents),
      grossPayroll: fromCents(viaPayroll.grossCents),
      youFileGross: fromCents(youFileCents),
      // "Or more": a contractor paid exactly the threshold is reported.
      overThreshold: youFileCents >= threshold * 100,
      payrollNetDiffers: whoFiles.providerFiles && viaPayroll.grossCents > 0 && viaPayroll.netCents !== viaPayroll.grossCents,
      payrollNet: fromCents(viaPayroll.netCents),
      advancesOwed: fromCents(owedBy.get(d.id) ?? 0),
      interest: fromCents(interestCents),
      needs1099Int: interestCents >= INTEREST_1099_CENTS && !isExemptClassification(d.taxClassification),
      gaps: profileGaps(d),
      unknownKinds: tally.unknownKinds,
      rowsDisagree: tally.netCents !== t.cents
    };
  });
  rows.sort((a, b) => b.gross - a.gross || a.legalName.localeCompare(b.legalName));

  let unpaidCents = 0;
  const unpaidRows = unpaid.map((s) => {
    unpaidCents += cents(s.total);
    return { id: s.id, number: s.number, driverId: s.driverId, driverName: s.driver.name, finalizedAt: s.finalizedAt, total: fromCents(cents(s.total)) };
  });
  const needs = rows.filter((r) => r.overThreshold && !r.exempt);
  return {
    year,
    threshold,
    note: thresholdNote(year),
    zone,
    whoFiles,
    rows,
    totals: {
      contractors: rows.length,
      over: needs.length,
      incompleteOver: needs.filter((r) => r.gaps.length > 0).length,
      exempt: rows.filter((r) => r.exempt).length,
      gross: fromCents(grossCents),
      net: fromCents(netCents),
      statements: statements.length
    },
    unpaid: { count: unpaidRows.length, total: fromCents(unpaidCents), rows: unpaidRows },
    hiddenByTerminal
  };
}

export const FORM_1099_HEADER = [
  "Legal name",
  "Name on the desk",
  "TIN type",
  "TIN last 4",
  "TIN status",
  "Address",
  "Gross compensation",
  "Net paid",
  "Statements",
  "Over threshold",
  "Threshold used (confirm with your accountant)",
  "Missing for the 1099",
  "Tax classification",
  "Paid directly",
  "Paid through payroll",
  "Gross you file",
  "Advances owed at year end",
  "Note",
  "Escrow interest paid",
  "1099-INT"
];

/** The CSV the 1099 screen offers, from the same report the screen draws. The first row after the header is the threshold note, so the file always carries it. */
export function form1099Csv(r: Form1099Report): string {
  const rows: CsvCell[][] = r.rows.map((x) => [
    x.legalName,
    x.legalNameMissing ? `${x.name} (no legal name set)` : x.name,
    tinTypeLabel(x.tinType),
    x.tinLast4,
    tinStatusLabel(x.tinStatus),
    x.address,
    x.gross,
    x.net,
    x.statements,
    x.exempt ? "Exempt (corporation)" : x.overThreshold ? "Yes" : "No",
    r.threshold,
    x.overThreshold && !x.exempt && x.gaps.length > 0 ? x.gaps.join("; ") : null,
    taxClassificationLabel(x.taxClassification),
    x.grossDirect,
    x.grossPayroll,
    x.youFileGross,
    x.advancesOwed,
    x.payrollNetDiffers ? `Payroll paid ${x.payrollNet.toFixed(2)} net of deductions; its 1099 may show that, not the gross.` : null,
    x.interest,
    x.needs1099Int ? "Yes" : x.interest > 0 ? "No" : null
  ]);
  const who = r.whoFiles.providerFiles
    ? `Pay sent through payroll${r.whoFiles.connected ? ` (${r.whoFiles.connected})` : ""} is filed by the payroll company; "Gross you file" is what was paid directly.`
    : "Every payment is yours to file, including pay sent through payroll.";
  const notes: CsvCell[][] = [
    [`Tax year ${r.year}. ${r.note} Gross compensation is pay before fuel, deductions and advances (1099-NEC box 1); a negative adjustment, a deduction and escrow held are money off and do not lower it; escrow released pays back the driver's own money and is in net paid only. Net paid is every line, the statements' totals. Contractors only; paid in the year by the day in ${r.zone}.`],
    [`${who} A corporation (C or S, or an LLC taxed as one) is generally exempt: confirm with your accountant. Advances owed are not pay unless forgiven.`],
    ...(r.unpaid.count > 0 ? [[`Finalized, not paid yet (not counted): ${r.unpaid.count} statements, ${r.unpaid.total.toFixed(2)}.`] as CsvCell[]] : [])
  ];
  return toCsv(FORM_1099_HEADER, [...rows, [], ...notes]);
}

export type WhoFilesChoice = "auto" | "provider" | "self";
const WHO_FILES_WORD: Record<WhoFilesChoice, string> = { auto: "Follow the payroll connection", provider: "The payroll company files", self: "We file everything" };

/** An admin says who files the 1099 for pay sent through payroll (Phase 3, Q3): follow the connection (null), the payroll company (true) or the carrier (false). Audited. */
export async function setWhoFiles1099(choice: string, who: string, now: Date, workspaceId: string): Promise<{ ok: true; changed: boolean } | { ok: false; error: string }> {
  if (choice !== "auto" && choice !== "provider" && choice !== "self") return { ok: false, error: "Pick who files." };
  const value = choice === "auto" ? null : choice === "provider";
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { payrollFiles1099: true } });
  if (!ws) return { ok: false, error: "That fleet does not exist." };
  if ((ws.payrollFiles1099 ?? null) === value) return { ok: true, changed: false };
  const before: WhoFilesChoice = ws.payrollFiles1099 == null ? "auto" : ws.payrollFiles1099 ? "provider" : "self";
  await prisma.$transaction(async (tx) => {
    await tx.workspace.update({ where: { id: workspaceId }, data: { payrollFiles1099: value } });
    await recordAudit({ entity: "settings", action: "who_files_1099_set", summary: `Who files 1099s for pay sent through payroll: ${WHO_FILES_WORD[choice]} (by ${who.trim().slice(0, 120) || "an admin"})`, before: { "Who files": WHO_FILES_WORD[before] }, after: { "Who files": WHO_FILES_WORD[choice] }, at: now, workspaceId }, tx);
  });
  return { ok: true, changed: true };
}
