import { prisma } from "@/lib/db";
import { isLicenseNeed, LICENSE_NEED_LABEL, licenseNeedOf, type LicenseNeed } from "@/lib/clearance";
import { recordAudit } from "./audit";
import { currentWorkspaceId } from "./workspace";

/**
 * Drivers plan 2.1: which papers a driver must have on file is their own setting, else the fleet's default. Every check that clears a driver for a load (assign, send, relay, the
 * Assign list, the type-ahead, the quote's fit, alerts, the driver list and page) resolves it the same way: read the fleet's default once, then `withLicenseNeed` each driver.
 */
export async function fleetLicenseNeed(workspaceId: string): Promise<LicenseNeed> {
  const w = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { defaultLicenseNeed: true } });
  return licenseNeedOf(null, w?.defaultLicenseNeed);
}

/** The driver as the clearance rule reads them: their license need resolved against the fleet's default. */
export function withLicenseNeed<T extends { licenseNeed: string | null }>(d: T, fleet: LicenseNeed): Omit<T, "licenseNeed"> & { licenseNeed: LicenseNeed } {
  return { ...d, licenseNeed: licenseNeedOf(d.licenseNeed, fleet) };
}

/** The fleet's default for which papers a driver must have on file (Drivers plan 2.1). An admin's (the caller checks), audited. */
export async function setFleetLicenseNeed(value: unknown, now = new Date(), workspaceId = currentWorkspaceId()): Promise<{ ok: true; changed: boolean } | { ok: false; error: string }> {
  if (!isLicenseNeed(value)) return { ok: false, error: "Pick CDL and medical card, medical card only, or neither." };
  const prev = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { defaultLicenseNeed: true } });
  if (!prev) return { ok: false, error: "That fleet does not exist." };
  const before = licenseNeedOf(null, prev.defaultLicenseNeed);
  if (before === value) return { ok: true, changed: false };
  await prisma.$transaction(async (tx) => {
    await tx.workspace.update({ where: { id: workspaceId }, data: { defaultLicenseNeed: value } });
    await recordAudit(
      { entity: "settings", action: "license_need_changed", summary: `Drivers need ${LICENSE_NEED_LABEL[value].toLowerCase()} on file by default`, before: { "Papers needed": LICENSE_NEED_LABEL[before] }, after: { "Papers needed": LICENSE_NEED_LABEL[value] }, at: now, workspaceId },
      tx
    );
  });
  return { ok: true, changed: true };
}
