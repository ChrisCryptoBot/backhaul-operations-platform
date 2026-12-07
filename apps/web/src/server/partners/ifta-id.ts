import { prisma } from "@/lib/db";
import { IFTA_ID_LABEL, validateIftaId, type IftaId, type IftaIdValues } from "@/lib/ifta-id";
import { recordAudit } from "@/server/tl/audit";
import { currentWorkspaceId } from "@/server/tl/workspace";

/** The carrier's IFTA license number and base jurisdiction (IFTA review Q5): read by Settings and the Return CSV, saved from Settings by an admin with an audit entry naming what changed. */
export async function getIftaId(workspaceId = currentWorkspaceId()): Promise<IftaId> {
  const w = await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { iftaLicenseNumber: true, iftaBaseJurisdiction: true } });
  return { licenseNumber: w.iftaLicenseNumber, baseJurisdiction: w.iftaBaseJurisdiction };
}

const SUMMARY_WORD: Record<keyof IftaId, string> = { licenseNumber: "license number", baseJurisdiction: "base jurisdiction" };

export type SaveIftaIdResult = { ok: true; changed: boolean } | { ok: false; errors: Partial<Record<keyof IftaIdValues, string>> };

export async function saveIftaId(values: IftaIdValues, now = new Date(), workspaceId = currentWorkspaceId()): Promise<SaveIftaIdResult> {
  const check = validateIftaId(values);
  if (!check.ok) return check;
  const before = await getIftaId(workspaceId);
  const keys = Object.keys(IFTA_ID_LABEL) as Array<keyof IftaId>;
  const changed = keys.filter((k) => before[k] !== check.value[k]);
  if (changed.length === 0) return { ok: true, changed: false };
  await prisma.$transaction(async (tx) => {
    await tx.workspace.update({ where: { id: workspaceId }, data: { iftaLicenseNumber: check.value.licenseNumber, iftaBaseJurisdiction: check.value.baseJurisdiction } });
    await recordAudit(
      {
        entity: "settings",
        action: "ifta_id_changed",
        summary: `IFTA license details changed: ${changed.map((k) => SUMMARY_WORD[k]).join(", ")}`,
        before: Object.fromEntries(changed.map((k) => [IFTA_ID_LABEL[k], before[k]])),
        after: Object.fromEntries(changed.map((k) => [IFTA_ID_LABEL[k], check.value[k]])),
        at: now,
        workspaceId
      },
      tx
    );
  });
  return { ok: true, changed: true };
}
