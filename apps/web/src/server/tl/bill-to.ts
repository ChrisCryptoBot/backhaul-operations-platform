import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Who an invoice goes to (Chris, Customers Q1): the customer's accounts payable email and phone when its record has them, each on its own; otherwise the load's own contact (the
 * one on the rate confirmation, or typed on the load). The record is the load's link, or while it has none, the record with its name.
 */
export async function billToContact(
  db: Db,
  workspaceId: string,
  load: { customerId?: string | null; brokerName?: string | null; brokerEmail: string | null; brokerPhone: string | null }
): Promise<{ email: string | null; phone: string | null }> {
  const select = { apEmail: true, apPhone: true } as const;
  const rec = load.customerId
    ? await db.customer.findFirst({ where: { id: load.customerId, workspaceId }, select })
    : load.brokerName
      ? await db.customer.findFirst({ where: { workspaceId, name: { equals: load.brokerName.trim(), mode: "insensitive" } }, select })
      : null;
  return { email: rec?.apEmail ?? load.brokerEmail ?? null, phone: rec?.apPhone ?? load.brokerPhone ?? null };
}
