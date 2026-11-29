import { prisma } from "@/lib/db";
import { isPayArrangement, isPayMilesBasis, PAY_ARRANGEMENT_LABEL, PAY_MILES_BASIS_LABEL, type PayArrangement, type PayMilesBasis } from "@/lib/pay-arrangement";
import { coversText, coversWords, parseCovers } from "@/lib/pay-items";
import { recordAudit } from "./audit";
import { currentWorkspaceId } from "./workspace";

export type PaySettingsResult = { ok: true; changed: boolean } | { ok: false; error: string };

/**
 * Configure workspace defaults for how drivers are paid: default arrangement (company vs contractor)
 * and which miles per-mile pay reads (logged/ELD miles vs billable loaded miles). Also what a percent of the load covers and whether a contractor's pay waits for the proof of delivery
 * (settlements plan 4.6, 4.7): the fleet's agreements, so the fleet's to pick.
 */
export async function setWorkspacePaySettings(
  input: { defaultPayArrangement?: unknown; payMilesBasis?: unknown; podHold?: unknown; percentCovers?: unknown },
  now = new Date(),
  workspaceId = currentWorkspaceId()
): Promise<PaySettingsResult> {
  const prev = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { defaultPayArrangement: true, payMilesBasis: true, podHold: true, percentCovers: true } });
  if (!prev) return { ok: false, error: "That fleet does not exist." };
  const nextArrangement: PayArrangement = input.defaultPayArrangement === undefined ? (prev.defaultPayArrangement === "contractor" ? "contractor" : "company") : isPayArrangement(input.defaultPayArrangement) ? input.defaultPayArrangement : (null as never);
  if (!nextArrangement) return { ok: false, error: "Pick company driver or independent contractor." };
  const nextBasis: PayMilesBasis = input.payMilesBasis === undefined ? (prev.payMilesBasis === "billable" ? "billable" : "logged") : isPayMilesBasis(input.payMilesBasis) ? input.payMilesBasis : (null as never);
  if (!nextBasis) return { ok: false, error: "Pick logged miles or billable miles." };
  if (input.podHold !== undefined && input.podHold !== "on" && input.podHold !== "off") return { ok: false, error: "Pick whether pay waits for the proof of delivery." };
  const podHold = input.podHold === undefined ? prev.podHold : input.podHold === "on";
  const covers = input.percentCovers === undefined ? parseCovers(prev.percentCovers) : parseCovers(String(input.percentCovers));
  const percentCovers = coversText(covers);
  if (prev.defaultPayArrangement === nextArrangement && prev.payMilesBasis === nextBasis && prev.podHold === podHold && prev.percentCovers === percentCovers) return { ok: true, changed: false };
  await prisma.$transaction(async (tx) => {
    await tx.workspace.update({ where: { id: workspaceId }, data: { defaultPayArrangement: nextArrangement, payMilesBasis: nextBasis, podHold, percentCovers } });
    await recordAudit(
      {
        entity: "settings",
        action: "pay_settings_changed",
        summary: `Driver pay defaults set: ${PAY_ARRANGEMENT_LABEL[nextArrangement]}, ${PAY_MILES_BASIS_LABEL[nextBasis]}; a percent covers ${coversWords(covers)}; pay ${podHold ? "waits" : "does not wait"} for the proof of delivery`,
        before: {
          "Default arrangement": PAY_ARRANGEMENT_LABEL[prev.defaultPayArrangement === "contractor" ? "contractor" : "company"],
          "Per-mile pay basis": PAY_MILES_BASIS_LABEL[prev.payMilesBasis === "billable" ? "billable" : "logged"],
          "A percent covers": coversWords(parseCovers(prev.percentCovers)),
          "Hold pay until the POD is in": prev.podHold ? "On" : "Off"
        },
        after: {
          "Default arrangement": PAY_ARRANGEMENT_LABEL[nextArrangement],
          "Per-mile pay basis": PAY_MILES_BASIS_LABEL[nextBasis],
          "A percent covers": coversWords(covers),
          "Hold pay until the POD is in": podHold ? "On" : "Off"
        },
        at: now,
        workspaceId
      },
      tx
    );
  });
  return { ok: true, changed: true };
}
