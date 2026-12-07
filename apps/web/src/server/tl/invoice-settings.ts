import { prisma } from "@/lib/db";
import { recordAudit } from "./audit";
import { currentWorkspaceId } from "./workspace";

export type InvoiceSettings = { podToInvoice: boolean };
export type InvoiceSettingsResult = { ok: true; changed: boolean } | { ok: false; error: string };

/** The fleet's invoicing rules (Invoices review 2.1): today, whether a load is invoiced only with its proof of delivery on file. Off unless an admin turns it on. */
export async function getInvoiceSettings(workspaceId = currentWorkspaceId()): Promise<InvoiceSettings> {
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { podToInvoice: true } });
  return { podToInvoice: ws?.podToInvoice ?? false };
}

/**
 * Turn "invoice only with the POD" on or off. The fleet's own rule (its customers' terms decide it), so an admin picks it; every change is in the audit log. A TONU is never held for a
 * POD, and "Invoice without POD" with a reason still lets one through when the rule is on.
 */
export async function setInvoiceSettings(input: { podToInvoice?: unknown }, now = new Date(), workspaceId = currentWorkspaceId()): Promise<InvoiceSettingsResult> {
  const prev = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { podToInvoice: true } });
  if (!prev) return { ok: false, error: "That fleet does not exist." };
  if (input.podToInvoice !== "on" && input.podToInvoice !== "off") return { ok: false, error: "Pick whether a load is invoiced only with its proof of delivery." };
  const podToInvoice = input.podToInvoice === "on";
  if (prev.podToInvoice === podToInvoice) return { ok: true, changed: false };
  await prisma.$transaction(async (tx) => {
    await tx.workspace.update({ where: { id: workspaceId }, data: { podToInvoice } });
    await recordAudit(
      {
        entity: "settings",
        action: "invoice_settings_changed",
        summary: podToInvoice ? "Loads are now invoiced only with their proof of delivery on file" : "Loads may be invoiced without their proof of delivery",
        before: { "Invoice only with the POD": prev.podToInvoice ? "On" : "Off" },
        after: { "Invoice only with the POD": podToInvoice ? "On" : "Off" },
        at: now,
        workspaceId
      },
      tx
    );
  });
  return { ok: true, changed: true };
}
