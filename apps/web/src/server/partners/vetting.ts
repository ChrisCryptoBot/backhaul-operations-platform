import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { recordAudit } from "@/server/tl/audit";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { allowedFor } from "@/server/tl/scope";
import { terminalIs, type Terminals } from "@/lib/scope";
import { callPartner, providerName } from "./call";

/**
 * Carrier vetting: for a driver who runs under a carrier authority (an owner-operator, a leased-on company), check the authority and insurance with the vetting company and keep
 * what it found: clear, needs review, or failed, and when the certificate of insurance lapses. What it found is a rule at assignment (src/lib/clearance.ts): a failed check, an authority that is not
 * active, or a certificate that lapses before the trip ends stops it, like a lapsed CDL. "Needs review" does not.
 */
export const VET_LABEL: Record<string, string> = { unchecked: "Not checked", clear: "Insurance clear", review: "Needs review", failed: "Failed the check" };
export const vetLabel = (s: string) => VET_LABEL[s] ?? s;

export type VetResult = { ok: true; provider: string; status: string; coiExpiresAt: Date | null } | { ok: false; error: string; code?: string };

const digits = (v: string | null) => (v ?? "").replace(/\D/g, "") || null;

/** Only a driver inside the person's terminals (Drivers plan 3.1); `allowed` stands in for the request's limit in tests. */
export async function vetDriverCarrier(driverId: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<VetResult> {
  const d = await prisma.driver.findFirst({ where: { id: driverId, workspaceId, ...terminalIs(await allowedFor(workspaceId, allowed)) } });
  if (!d) return { ok: false, error: "That driver does not exist." };
  const mc = digits(d.carrierMcNumber);
  const dot = digits(d.carrierDotNumber);
  if (!mc && !dot) return { ok: false, error: "Add the carrier's MC or DOT number first." };
  const { provider, result } = await callPartner("vetting", null, { mcNumber: mc, dotNumber: dot }, workspaceId);
  if (!result.ok) return { ok: false, error: result.message ?? "The check could not be made.", code: result.code };
  const coi = result.data.coiExpiresAt ? new Date(result.data.coiExpiresAt) : null;
  const coiValid = coi && !Number.isNaN(coi.getTime()) ? coi : null;
  await prisma.$transaction(async (tx) => {
    await tx.driver.update({
      where: { id: driverId },
      data: { vetStatus: result.data.status, coiExpiresAt: coiValid, vetCheckedAt: now, vetSafetyScore: result.data.safetyScore ?? null, vetAuthorityActive: result.data.authorityActive ?? null, vetFlags: result.data.flags && result.data.flags.length > 0 ? result.data.flags : Prisma.DbNull }
    });
    await recordAudit(
      { entity: "fleet", entityId: driverId, action: "carrier_vetted", summary: `${d.name}: carrier checked with ${providerName(provider)}, ${vetLabel(result.data.status).toLowerCase()}${coiValid ? `, insurance good through ${coiValid.toISOString().slice(0, 10)}` : ""}${result.data.safetyScore != null ? `, safety score ${result.data.safetyScore}` : ""}${(result.data.flags ?? []).length > 0 ? `. ${result.data.flags!.slice(0, 3).join(" ")}` : ""}`, before: { Check: vetLabel(d.vetStatus) }, after: { Check: vetLabel(result.data.status), "Insurance good through": coiValid ? coiValid.toISOString().slice(0, 10) : null, "Safety score": result.data.safetyScore != null ? String(result.data.safetyScore) : null }, at: now, workspaceId },
      tx
    );
  });
  return { ok: true, provider, status: result.data.status, coiExpiresAt: coiValid };
}
