import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { resolvePayArrangement, workerTypeOf, type WorkerType } from "@/lib/pay-arrangement";

/**
 * A driver's worker type, the one classification (Payroll plan Phase 2): their pay arrangement as resolved by lib/pay-arrangement.ts (the desk's own setting, then a
 * claimed live phone link as an owner-operator, then the workspace default), as employee | contractor. Every reader of "is this driver W-2 or 1099" that has no
 * statement to go by asks here; a finalized statement carries its own frozen `workerType` and is read from that instead.
 */
type Db = Pick<Prisma.TransactionClient, "driver" | "driverLinkInvite" | "workspace"> | typeof prisma;

export async function resolvedWorkerTypes(workspaceId: string, driverIds: readonly string[], db: Db = prisma): Promise<Map<string, WorkerType>> {
  const ids = [...new Set(driverIds)];
  const out = new Map<string, WorkerType>();
  if (ids.length === 0) return out;
  const [drivers, links, ws] = await Promise.all([
    db.driver.findMany({ where: { workspaceId, id: { in: ids } }, select: { id: true, payArrangement: true } }),
    db.driverLinkInvite.findMany({ where: { workspaceId, driverId: { in: ids }, claimedAt: { not: null }, revokedAt: null }, orderBy: [{ claimedAt: "desc" }, { id: "asc" }], select: { driverId: true, driverRole: true } }),
    db.workspace.findUnique({ where: { id: workspaceId }, select: { defaultPayArrangement: true } })
  ]);
  // The latest claimed, unrevoked link per driver (the list is newest first).
  const roleOf = new Map<string, string>();
  for (const l of links) if (!roleOf.has(l.driverId)) roleOf.set(l.driverId, l.driverRole);
  for (const d of drivers) out.set(d.id, workerTypeOf(resolvePayArrangement({ driverArrangement: d.payArrangement, inviteRole: roleOf.get(d.id) ?? null, workspaceDefault: ws?.defaultPayArrangement ?? null })));
  return out;
}

/** One driver's worker type; null when the driver is not in this workspace. */
export async function resolvedWorkerType(workspaceId: string, driverId: string, db: Db = prisma): Promise<WorkerType | null> {
  return (await resolvedWorkerTypes(workspaceId, [driverId], db)).get(driverId) ?? null;
}
