import { prisma } from "@/lib/db";
import { termsLabel } from "@/lib/invoicing";
import { validateBillingDetails, type BillingDetailsValues } from "@/lib/billing-details";
import type { Terminals } from "@/lib/scope";
import { recordAudit } from "./audit";
import { lockWorkspace } from "./plan";
import { allowedFor } from "./scope";
import { inTerminal } from "./terminal-sql";
import { findCustomerByName } from "./customers";
import { findTwinLoad, duplicateMessage } from "./twins";
import { currentWorkspaceId } from "./workspace";

/**
 * The billing office's edit of a load: the customer and how to reach them, the PO, the terms and the revenue note, and nothing else (no stops, no driver, no rate: those are the
 * dispatcher's, in saveLoadDetails). Once the load is invoiced, the customer, the PO and the terms are what the invoice carries and stay as billed; the contact and the note can still
 * be corrected. Written only if the load is still as it was read. One transaction with its audit event.
 */
export type BillingResult = { ok: true; changed: boolean } | { ok: false; error?: string; errors?: Record<string, string> };

export async function saveBillingDetails(loadId: string, values: BillingDetailsValues, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<BillingResult> {
  const scope = await allowedFor(workspaceId, allowed);
  const check = validateBillingDetails(values);
  if (!check.ok) return { ok: false, errors: check.errors };
  const v = check.value;
  return prisma.$transaction(async (tx) => {
    await lockWorkspace(tx, workspaceId);
    const load = await tx.load.findFirst({ where: { id: loadId, workspaceId, deletedAt: null, status: { not: "quote" }, ...inTerminal(scope) } });
    if (!load) return { ok: false, error: "That load does not exist." };
    // The customer's record, when there is one: the load takes its spelling and its link. A load moved to another name never keeps the old
    // customer's link (a later rename of that customer would carry the load with it).
    // The same name with no link yet takes the link and keeps its spelling (an invoiced load's name stays as billed; the backfill respells).
    const nameChanged = v.brokerName !== (load.brokerName ?? "");
    const record = nameChanged || load.customerId == null ? await findCustomerByName(v.brokerName, workspaceId, tx) : null;
    const name = nameChanged ? (record?.name ?? v.brokerName) : v.brokerName;
    const customerId = nameChanged ? (record?.id ?? null) : (load.customerId ?? record?.id ?? null);
    if (load.paymentStatus) {
      const held: string[] = [];
      if (name !== (load.brokerName ?? "")) held.push("customer");
      if ((v.poNumber ?? null) !== (load.poNumber ?? null)) held.push("PO number");
      if ((v.payTermsDays ?? null) !== (load.payTermsDays ?? null)) held.push("pay terms");
      if (held.length > 0) return { ok: false, error: `This load has been invoiced, so its ${held.join(", ")} ${held.length === 1 ? "is" : "are"} what the invoice carries. Take the invoice back first to change ${held.length === 1 ? "it" : "them"}.` };
    }
    if (name !== (load.brokerName ?? "") && (load.loadNumber || load.rateConNumber)) {
      const twin = await findTwinLoad(workspaceId, load.loadNumber, name, load.id, tx, customerId, load.rateConNumber);
      if (twin) return { ok: false, errors: { brokerName: `${duplicateMessage(twin)} Use another customer or number.` } };
    }
    const changes: Array<[string, string | null, string | null]> = [];
    const note = (label: string, was: string | number | null | undefined, next: string | number | null) => {
      const a = was == null || was === "" ? null : String(was);
      const b = next == null || next === "" ? null : String(next);
      if (a !== b) changes.push([label, a, b]);
    };
    note("Customer", load.brokerName, name);
    note("MC", load.brokerMcNumber, v.brokerMcNumber);
    note("Phone", load.brokerPhone, v.brokerPhone);
    note("Email", load.brokerEmail, v.brokerEmail);
    note("PO", load.poNumber, v.poNumber);
    note("Terms", load.payTermsDays == null ? null : termsLabel(load.payTermsDays), v.payTermsDays == null ? null : termsLabel(v.payTermsDays));
    note("Revenue note", load.revenueNote, v.revenueNote);
    // Nothing the person changed: nothing is written (a load still missing its link gets it from the backfill or its next real change).
    if (changes.length === 0) return { ok: true, changed: false };
    const baseMs = now.getTime();
    const nextUpdatedAt = new Date(baseMs > load.updatedAt.getTime() ? baseMs : load.updatedAt.getTime() + 1);
    const out = await tx.load.updateMany({
      where: { id: load.id, workspaceId, deletedAt: null, updatedAt: load.updatedAt, paymentStatus: load.paymentStatus, ...inTerminal(scope) },
      data: { brokerName: name, customerId, brokerMcNumber: v.brokerMcNumber, brokerPhone: v.brokerPhone, brokerEmail: v.brokerEmail, poNumber: v.poNumber, payTermsDays: v.payTermsDays, revenueNote: v.revenueNote, updatedAt: nextUpdatedAt }
    });
    if (out.count !== 1) return { ok: false, error: "This load was just changed by someone else. Reload it and try again." };
    if ((v.brokerEmail ?? null) !== (load.brokerEmail ?? null) || (v.brokerPhone ?? null) !== (load.brokerPhone ?? null)) {
      await tx.invoice.updateMany({
        where: { workspaceId, kind: "invoice", status: "open", paidTotal: 0, loads: { some: { loadId: load.id } } },
        data: { billToEmail: v.brokerEmail, billToPhone: v.brokerPhone }
      });
    }
    await recordAudit(
      {
        entity: "load",
        action: "load_edited",
        loadId: load.id,
        loadNumber: load.loadNumber,
        summary: `Billing details changed: ${changes.map(([l]) => l.toLowerCase()).join(", ")}`,
        before: Object.fromEntries(changes.map(([l, a]) => [l, a])),
        after: Object.fromEntries(changes.map(([l, , b]) => [l, b])),
        at: now,
        workspaceId
      },
      tx
    );
    return { ok: true, changed: true };
  });
}
