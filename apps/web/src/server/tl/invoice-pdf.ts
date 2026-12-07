import type { Terminals } from "@/lib/scope";
import { prisma } from "@/lib/db";
import { buildInvoicePdf, type InvoicePdfData } from "@/lib/invoice-pdf";
import { termsLabel } from "@/lib/invoicing";
import { dueAt } from "@/lib/overdue";
import { balanceOf, invoiceStateLabel } from "@/lib/invoice-records";
import { providerName } from "@/server/partners/call";
import { factoringPrint } from "@/server/partners/factoring-terms";
import { toCompany } from "./company";
import { getInvoice, invoiceInScope } from "./invoicing";
import { allowedFor } from "./scope";
import { inTerminal } from "./terminal-sql";
import { currentWorkspaceId } from "./workspace";
import { workspaceTimezone } from "./zone";

/**
 * The notice of assignment for an invoice a factor has (docs/MONEY_PLAN.md, rule C): who it is payable to, the reference and the factor's remit-to. Null while it is not with a factor
 * (none, or a request the factor turned down). The PDF and the invoice sheet both print from this, so a printed sheet can never send a factored customer's money to the carrier.
 */
export async function factoringNotice(status: string | null | undefined, reference: string | null | undefined, workspaceId = currentWorkspaceId()): Promise<InvoicePdfData["factoring"]> {
  if (!status || status === "none" || status === "rejected") return null;
  const [conn, print] = await Promise.all([
    prisma.partnerConnection.findFirst({ where: { workspaceId, capability: "factoring" }, select: { provider: true, accountLabel: true } }),
    factoringPrint(workspaceId)
  ]);
  return { factor: print.factor ?? (conn ? conn.accountLabel || providerName(conn.provider) : "the factoring company"), reference: reference ?? null, remitTo: print.remitTo, noaText: print.noaText };
}

/**
 * What goes on the invoice PDF for a load, from its invoice record (one load or several, credits and payments kept apart), or for an imported invoice with no record
 * (gap 16) from the load's own fields as before. Null when the load has no invoice or is outside the person's terminals.
 */
export async function invoicePdfData(loadId: string, workspaceId = currentWorkspaceId(), terminal: Terminals = null): Promise<InvoicePdfData | null> {
  const tz = await workspaceTimezone(workspaceId);
  const day = (d: Date | null | undefined) => (d ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: tz }).format(d) : null);
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId } });
  if (!ws) return null;
  const company = toCompany(ws);
  const issuer = { name: company.name, address: company.address, mc: company.mcNumber, dot: company.dotNumber, phone: company.phone, email: company.email, remitTo: company.remitTo, paymentNote: company.paymentNote };

  const visible = await prisma.load.findFirst({ where: { id: loadId, workspaceId, deletedAt: null, ...inTerminal(terminal) }, select: { id: true } });
  // A void invoice opened by its own record id: printed from the same view as its sheet (getInvoice checks the terminals), stamped Void.
  if (!visible && (await prisma.invoice.count({ where: { id: loadId, workspaceId, kind: "invoice", supplementOfId: null, status: "void" } })) > 0) return fromSheet();
  if (!visible) {
    // Also support printing a supplemental invoice by its own invoice record id.
    const supp = await prisma.invoice.findFirst({
      where: { id: loadId, workspaceId, kind: "invoice", supplementOfId: { not: null } },
      include: {
        lines: { orderBy: { sort: "asc" } },
        payments: true,
        supplementOf: { select: { id: true, number: true, loads: { select: { loadId: true } } } }
      }
    });
    if (!supp || !supp.supplementOf) return null;
    const parentLoadIds = supp.supplementOf.loads.map((x) => x.loadId);
    // All or nothing, the same check as everywhere else (Invoices review 1.4): every load of its parent within the person's terminals, and none to judge it by is not theirs.
    if (!(await invoiceInScope(supp.id, workspaceId, await allowedFor(workspaceId, terminal)))) return null;
    const lineLoadIds = [...new Set(supp.lines.map((l) => l.loadId).filter((x): x is string => !!x))];
    const targetIds = lineLoadIds.length > 0 ? lineLoadIds : parentLoadIds;
    const loads = targetIds.length > 0
      ? await prisma.load.findMany({
          where: { id: { in: targetIds }, workspaceId },
          select: { id: true, loadNumber: true, rateConNumber: true, proNumber: true, bolNumber: true, poNumber: true, originAddress: true, destinationAddress: true, completedAt: true, stops: { orderBy: { stopSequence: "asc" }, select: { arrivedAt: true, stopRole: true, stopType: true, referenceNumbers: true } } }
        })
      : [];
    const byId = new Map(loads.map((l) => [l.id, l]));
    const credited = supp.payments.filter((p) => p.source === "credit").reduce((s, p) => s + p.amount.toNumber(), 0);
    const received = supp.payments.filter((p) => p.source !== "credit").reduce((s, p) => s + p.amount.toNumber(), 0);
    const status = supp.status as "open" | "paid" | "void";
    const factoring = await factoringNotice(supp.factoringStatus, supp.factoringReferenceId, workspaceId);
    return {
      kind: "invoice",
      number: supp.number,
      issued: day(supp.issuedAt)!,
      due: day(dueAt(supp.issuedAt, supp.termsDays) ?? supp.issuedAt),
      termsLabel: termsLabel(supp.termsDays),
      status: invoiceStateLabel({ total: supp.total, paidTotal: supp.paidTotal, status }),
      voidReason: supp.voidReason,
      issuer,
      billTo: { name: supp.billToName, mc: supp.billToMc, email: supp.billToEmail, phone: supp.billToPhone },
      loads: targetIds.map((id) => {
        const l = byId.get(id);
        const pickup = l?.stops.find((s) => (s.stopRole ?? s.stopType) === "pickup");
        const matched = supp.lines.filter((x) => x.loadId === id || (targetIds.length === 1 && !x.loadId));
        return {
          loadNumber: l?.loadNumber ?? null,
          rateCon: l?.rateConNumber ?? null,
          pro: l?.proNumber ?? null,
          bol: l?.bolNumber ?? null,
          po: l?.poNumber ?? null,
          origin: l?.originAddress ?? null,
          destination: l?.destinationAddress ?? null,
          pickedUp: day(pickup?.arrivedAt),
          delivered: day(l?.completedAt),
          refs: (l?.stops ?? []).flatMap((s) => (Array.isArray(s.referenceNumbers) ? (s.referenceNumbers as unknown[]).map(String) : [])).slice(0, 12),
          lines: matched.map((x) => ({ label: x.label, amount: x.amount.toNumber() }))
        };
      }),
      invoiceLines: (targetIds.length === 1 ? supp.lines.filter((x) => x.loadId && !targetIds.includes(x.loadId)) : supp.lines.filter((x) => !x.loadId)).map((x) => ({ label: x.label, amount: x.amount.toNumber() })),
      total: supp.total.toNumber(),
      received,
      credited,
      balance: balanceOf({ total: supp.total, paidTotal: supp.paidTotal, status }),
      creditOf: null,
      supplementOf: supp.supplementOf.number,
      factoring
    };
  }

  const rec = await prisma.invoice.findFirst({
    where: { workspaceId, kind: "invoice", supplementOfId: null, loads: { some: { loadId } } },
    orderBy: [{ issuedAt: "desc" }, { id: "desc" }],
    include: { lines: { orderBy: { sort: "asc" } }, loads: true, payments: true }
  });
  if (rec) {
    // Printed whole or not at all: an invoice with another terminal's load on it is not printed for someone limited to this one (its lines would not add up to its total).
    if (!(await invoiceInScope(rec.id, workspaceId, await allowedFor(workspaceId, terminal)))) return null;
    const loads = await prisma.load.findMany({
      where: { id: { in: rec.loads.map((l) => l.loadId) }, workspaceId },
      select: { id: true, loadNumber: true, rateConNumber: true, proNumber: true, bolNumber: true, poNumber: true, originAddress: true, destinationAddress: true, completedAt: true, payTermsDays: true, stops: { orderBy: { stopSequence: "asc" }, select: { arrivedAt: true, stopRole: true, stopType: true, referenceNumbers: true } } }
    });
    const order: string[] = [];
    for (const l of rec.lines) if (l.loadId && !order.includes(l.loadId)) order.push(l.loadId);
    for (const l of rec.loads) if (!order.includes(l.loadId)) order.push(l.loadId);
    const byId = new Map(loads.map((l) => [l.id, l]));
    const credited = rec.payments.filter((p) => p.source === "credit").reduce((s, p) => s + p.amount.toNumber(), 0);
    const received = rec.payments.filter((p) => p.source !== "credit").reduce((s, p) => s + p.amount.toNumber(), 0);
    const status = rec.status as "open" | "paid" | "void";
    const factoring = await factoringNotice(rec.factoringStatus, rec.factoringReferenceId, workspaceId);
    return {
      kind: "invoice",
      number: rec.number,
      issued: day(rec.issuedAt)!,
      due: day(dueAt(rec.issuedAt, rec.termsDays) ?? rec.issuedAt),
      // An imported invoice whose load had no terms says so, as the sheet does (Invoices review Phase 5).
      termsLabel: termsLabel(order[0] != null && byId.get(order[0])?.payTermsDays === null ? null : rec.termsDays),
      status: invoiceStateLabel({ total: rec.total, paidTotal: rec.paidTotal, status }),
      voidReason: rec.voidReason,
      issuer,
      billTo: { name: rec.billToName, mc: rec.billToMc, email: rec.billToEmail, phone: rec.billToPhone },
      loads: order.map((id) => {
        const l = byId.get(id);
        const pickup = l?.stops.find((s) => (s.stopRole ?? s.stopType) === "pickup");
        return {
          loadNumber: l?.loadNumber ?? null,
          rateCon: l?.rateConNumber ?? null,
          pro: l?.proNumber ?? null,
          bol: l?.bolNumber ?? null,
          po: l?.poNumber ?? null,
          origin: l?.originAddress ?? null,
          destination: l?.destinationAddress ?? null,
          pickedUp: day(pickup?.arrivedAt),
          delivered: day(l?.completedAt),
          refs: (l?.stops ?? []).flatMap((s) => (Array.isArray(s.referenceNumbers) ? (s.referenceNumbers as unknown[]).map(String) : [])).slice(0, 12),
          lines: rec.lines.filter((x) => x.loadId === id).map((x) => ({ label: x.label, amount: x.amount.toNumber() }))
        };
      }),
      invoiceLines: rec.lines.filter((x) => !x.loadId).map((x) => ({ label: x.label, amount: x.amount.toNumber() })),
      total: rec.total.toNumber(),
      received,
      credited,
      // Credits are kept as payment rows of their own source, so what is received already counts them: the record's own rule says what is owed.
      balance: balanceOf({ total: rec.total, paidTotal: rec.paidTotal, status }),
      creditOf: null,
      factoring
    };
  }

  // Gap 16: an invoice with no record (imported history) prints from the load as it always did.
  return fromSheet();

  async function fromSheet(): Promise<InvoicePdfData | null> {
  const inv = await getInvoice(loadId, workspaceId, terminal);
  if (!inv) return null;
  return {
    kind: "invoice",
    number: inv.invoiceNumber ?? "Imported",
    issued: day(inv.sent)!,
    due: day(inv.due),
    termsLabel: termsLabel(inv.terms),
    status: inv.status === "paid" ? "Paid" : inv.status === "void" ? "Void" : "Open",
    voidReason: inv.voidReason,
    issuer,
    billTo: { name: inv.billTo.name, mc: inv.billTo.mc, email: inv.billTo.email, phone: inv.billTo.phone },
    loads: [{ loadNumber: inv.load.number, rateCon: inv.load.rateCon, pro: inv.load.pro, bol: inv.load.bol, po: inv.load.po, origin: inv.load.origin, destination: inv.load.destination, pickedUp: null, delivered: day(inv.load.delivered), refs: inv.stops.flatMap((s) => s.refs).slice(0, 12), lines: inv.lines }],
    invoiceLines: [],
    total: inv.total,
    received: inv.paidAmount ?? 0,
    credited: 0,
    balance: inv.balance,
    creditOf: null,
    factoring: await factoringNotice(inv.factoringStatus, inv.factoringReference, workspaceId)
  };
  }
}

export async function invoicePdf(loadId: string, workspaceId = currentWorkspaceId(), terminal: Terminals = null): Promise<{ filename: string; bytes: Uint8Array } | null> {
  const data = await invoicePdfData(loadId, workspaceId, terminal);
  if (!data) return null;
  const bytes = await buildInvoicePdf(data);
  return { filename: `${data.number.replace(/[^A-Za-z0-9._-]+/g, "_")}.pdf`, bytes };
}
