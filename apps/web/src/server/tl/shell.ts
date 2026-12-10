import { checkAccess } from "./access";
import { notQuote } from "@/lib/quote-status";
import { prisma } from "@/lib/db";
import { issueCount } from "@/server/partners/issues";
import type { Role } from "@/lib/roles";
import { authOn, demoIdentity, sessionIdentity } from "./identity";
import { computeAnalytics } from "@/truelane/lib/analytics";
import { computeAgingSummary } from "@/truelane/lib/invoice";
import { deadheadMilesOf, deadheadPct, drivenMiles } from "@/truelane/lib/domain/loadEconomics";
import { isRevenueLoad } from "@/truelane/lib/analytics";
import { num, numOrNull, toAgingView, toAnalyticsInput, type LoadRow } from "./convert";
import { getAlerts } from "./alerts";
import { finishedTotals } from "./finished-totals";
import { listTerminals } from "./terminals-in-use";
import { currentScope, scopeMenu } from "./scope";
import { termsOf, type ScopeMenu } from "@/lib/scope";
import { inTerminal } from "./terminal-sql";
import { agingSummary } from "./aging";
import { currentWorkspaceId } from "./workspace";
import { asZone } from "@/lib/tz";
import { unreadMessageCount } from "./messages";

/**
 * What the shell shows on every screen: live counts on the sidebar and the totals strip in the header.
 * `buildShellData` is pure so it can be tested with plain rows; `getShellData` reads the database.
 */
export type ShellRow = LoadRow & { assignment: { status: string } | null };

export type ShellScope = {
  /** "All terminals", "Texas region", "Dallas terminal", "3 terminals". */
  label: string;
  kind: "all" | "region" | "terminals";
  /** The terminals in view, or null for all of them. */
  names: string[] | null;
  /** The person picked this; false when it is only the default (an admin who has not chosen yet). */
  chosen: boolean;
  /** A permission limits them: "All" is not on offer. */
  limited: boolean;
  menu: ScopeMenu;
};

export type ShellData = {
  counts: { needsDriver: number; sentWaiting: number; onTheRoad: number; readyToInvoice: number; overdue: number; alertsBlock: number; alertsWarn: number; unreadMessages: number; partnerIssues: number };
  totals: { open: number; needsDriver: number; gross: number; avgRpm: number | null; emptyShare: number | null };
  /** The terminals trucks and drivers are assigned to. The counts above are the whole fleet's (the screens' own lists honour the scope). */
  terminals: string[];
  /** What the header is scoped to, what the person may pick, and what is based at each (lib/scope.ts). */
  scope: ShellScope;
  /** The workspace's name, for the account block at the foot of the sidebar. */
  workspaceName: string;
  /** The carrier's own clock (an IANA zone): what a time on every screen is read on. */
  timezone: string;
  /** Whether sign-in is on, and who is signed in (for the account block and its Sign out). */
  /** `billing`: may see driver pay (billing_details), asked of the member table so a dispatcher's billing grant counts. */
  account: { on: boolean; name: string; role: Role | null; billing: boolean };
};

export function buildShellData(rows: ShellRow[], now: number = Date.now(), alertCounts: { block: number; warn: number } = { block: 0, warn: 0 }): ShellData {
  const open = rows.filter((l) => l.status === "draft" || l.status === "accepted" || l.status === "in_progress");
  const needsDriver = rows.filter((l) => l.status === "draft" && (!l.assignment || l.assignment.status === "draft" || l.assignment.status === "declined")).length;
  const sentWaiting = rows.filter((l) => l.assignment?.status === "dispatched").length;
  const onTheRoad = rows.filter((l) => l.status === "in_progress").length;
  const readyToInvoice = rows.filter((l) => l.status === "completed" && !l.paymentStatus).length;
  const invoiced = rows.filter((l) => l.paymentStatus === "invoiced");
  const overdue = computeAgingSummary(invoiced.map(toAgingView), now).overdueCount;

  const analytics = computeAnalytics(rows.map(toAnalyticsInput), "all", new Date(now));
  const finished = rows.filter((l) => isRevenueLoad(l));
  const milesIn = (l: ShellRow) => ({
    status: l.status,
    isBackhaul: l.isBackhaul,
    pickupDeadheadMiles: num(l.pickupDeadheadMiles),
    loadedMiles: num(l.loadedMiles),
    returnDeadheadMiles: num(l.returnDeadheadMiles),
    quotedPickupDhMiles: numOrNull(l.quotedPickupDhMiles),
    quotedLoadedMiles: numOrNull(l.quotedLoadedMiles),
    quotedReturnDhMiles: numOrNull(l.quotedReturnDhMiles)
  });
  const dh = deadheadPct(finished.map((l) => ({ drivenMiles: drivenMiles(milesIn(l)), deadheadMiles: deadheadMilesOf(milesIn(l)) })));

  return {
    counts: { needsDriver, sentWaiting, onTheRoad, readyToInvoice, overdue, alertsBlock: alertCounts.block, alertsWarn: alertCounts.warn, unreadMessages: 0, partnerIssues: 0 },
    totals: { open: open.length, needsDriver, gross: analytics.summary.grossRevenue, avgRpm: analytics.summary.avgRpm, emptyShare: dh == null ? null : dh / 100 },
    terminals: [],
    scope: { label: "All terminals", kind: "all", names: null, chosen: true, limited: false, menu: { regions: [], unassigned: [], total: { trucks: 0, drivers: 0 }, canAll: true } },
    workspaceName: "",
    timezone: "America/Chicago",
    account: { on: false, name: "", role: null, billing: false }
  };
}

const OPEN = ["draft", "accepted", "in_progress"];

/**
 * The header and sidebar numbers, as aggregate queries: counts are counted by the database, the overdue figure reads only the invoices still out, the three
 * finished-load totals are kept until a finished load changes (finished-totals.ts), and the alert counts read only the loads that can raise a counted alert.
 * No screen reads every load to draw the shell.
 */
export async function getShellData(workspaceId = currentWorkspaceId(), stand?: Parameters<typeof currentScope>[1]): Promise<ShellData> {
  const now = Date.now();
  // Every number is for the terminals in view (and inside what the person may see): a limited person's header never carries the whole fleet's figures. A load is in a scope when its truck or
  // driver is, or when it is not placed anywhere yet (the same rule as every list). An AND, so it never collides with a where that has its own OR.
  const scope = await currentScope(workspaceId, stand);
  const terminal = termsOf(scope);
  const base = { workspaceId, deletedAt: null, AND: [inTerminal(terminal)] };
  const [open, needsDriver, sentWaiting, onTheRoad, readyToInvoice, owed, alerts, totals, terminals, unreadMessages, workspace, partnerIssues] = await Promise.all([
    prisma.load.count({ where: { ...base, status: { in: OPEN } } }),
    prisma.load.count({ where: { ...base, status: "draft", OR: [{ assignment: null }, { assignment: { status: { in: ["draft", "declined"] } } }] } }),
    prisma.load.count({ where: { ...base, ...notQuote, assignment: { status: "dispatched" } } }),
    prisma.load.count({ where: { ...base, status: "in_progress" } }),
    prisma.load.count({ where: { ...base, paymentStatus: null, OR: [{ status: "completed" }, { status: "tonu", tonuRevenue: { gt: 0 } }] } }),
    agingSummary(now, workspaceId, terminal),
    getAlerts(new Date(now), workspaceId, "shell", undefined, terminal),
    finishedTotals(workspaceId, new Date(now), terminal),
    listTerminals(workspaceId),
    unreadMessageCount(workspaceId, terminal),
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: { name: true, timezone: true } }),
    // Partner issues (Wave 7 step 4), a few counts; a failure here never stops the shell.
    issueCount(workspaceId).catch(() => 0)
  ]);
  const menu = await scopeMenu(scope, workspaceId);
  const who = sessionIdentity();
  const demo = demoIdentity();
  const billing = (await checkAccess("billing_details")).ok;
  // How many invoices are overdue is what customers owe: for someone with figures only, so the number never reaches a viewer's page (Chris, Invoices Q-1A).
  const overdue = (await checkAccess("figures")).ok ? owed.overdueCount : 0;
  // The unread number is a job to do: only for someone who can read the messages off it (review Q1/Q2). A viewer reads the page but has no count they could never clear.
  const unread = (await checkAccess("message")).ok ? unreadMessages : 0;
  return {
    counts: { needsDriver, sentWaiting, onTheRoad, readyToInvoice, overdue, alertsBlock: alerts.counts.block, alertsWarn: alerts.counts.warn, unreadMessages: unread, partnerIssues },
    totals: { open, needsDriver, gross: totals.gross, avgRpm: totals.avgRpm, emptyShare: totals.emptyShare },
    terminals,
    scope: { label: scope.label, kind: scope.kind, names: scope.names, chosen: scope.chosen, limited: scope.limited, menu },
    workspaceName: workspace?.name ?? "",
    timezone: asZone(workspace?.timezone),
    account: { on: authOn(), name: who?.name ?? demo?.name ?? "", role: who?.role ?? demo?.role ?? null, billing }
  };
}
