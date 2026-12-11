import { prisma } from "@/lib/db";
import { NOTIFY_ITEMS, isNotifyLevel, notifyItem, offered, roleLevel, roleRequired, type DeskChoices, type NotifyItem, type NotifyLevel } from "@/lib/notify-catalog";
import { ROLES, isRole, type Role } from "@/lib/roles";
import { recordAudit } from "./audit";
import { currentActor } from "./identity";
import { currentWorkspaceId } from "./workspace";

/**
 * What an admin sets for each role (Alerts review Phase 4): an item's starting level for everyone in the role who has not chosen otherwise, and whether a person may go below it. A role is
 * only ever offered what the catalogue offers it and it may see (`offered`), so an admin can make an item louder or quieter, or required, but never show it to someone who may not see it.
 * Changes are audited and take effect on everyone's next check.
 */

/** The desk's choices for every role, as the level rules read them. A tiny table, read on every check. */
export async function deskChoices(workspaceId: string): Promise<DeskChoices> {
  const rows = await prisma.roleNotify.findMany({ where: { workspaceId }, select: { role: true, kind: true, level: true, required: true } });
  const out: DeskChoices = {};
  for (const r of rows) {
    if (!isRole(r.role) || !notifyItem(r.kind)) continue;
    (out[r.role] ??= {})[r.kind] = { ...(isNotifyLevel(r.level) ? { level: r.level } : {}), ...(r.required != null ? { required: r.required } : {}) };
  }
  return out;
}

export type RoleItem = { key: string; group: string; label: string; level: NotifyLevel; standard: NotifyLevel; required: boolean };
export type RoleNotifySettings = { roles: Array<{ role: Role; items: RoleItem[] }>; escalateMinutes: number | null };

/** Everything the admin's table shows: every role, the items it is offered, how loud each starts on this desk and in the catalogue, and which are required. */
export async function roleNotifySettings(workspaceId = currentWorkspaceId()): Promise<RoleNotifySettings> {
  const [desk, ws] = await Promise.all([deskChoices(workspaceId), prisma.workspace.findUnique({ where: { id: workspaceId }, select: { escalateMinutes: true } })]);
  return {
    roles: ROLES.map((role) => ({
      role,
      items: (NOTIFY_ITEMS as readonly NotifyItem[])
        .filter((i) => offered(i, role) && !i.platform)
        .map((i) => ({ key: i.key, group: i.group, label: i.label, level: roleLevel(i, role, desk)!, standard: i.levels[role]!, required: roleRequired(i, role, desk) }))
    })),
    escalateMinutes: ws?.escalateMinutes ?? null
  };
}

export type RoleSaved = { ok: true } | { ok: false; error: string };

const LEVEL_WORD: Record<NotifyLevel, string> = { off: "Off", list: "List", popup: "Pop-up", urgent: "Urgent" };
const ROLE_WORD: Record<Role, string> = { viewer: "viewers", dispatcher: "dispatchers", driver_manager: "driver managers", accounting: "billing", admin: "admins" };

/** Sets a role's starting level, its Required mark, or both. Required and Off together say nothing, so they are refused; a level set back to the catalogue's is no longer stored. */
export async function saveRoleNotify(role: string, kind: string, change: { level?: unknown; required?: unknown }, now = new Date(), workspaceId = currentWorkspaceId()): Promise<RoleSaved> {
  const item = notifyItem(kind);
  if (!isRole(role) || !item || !offered(item, role) || item.platform) return { ok: false, error: "That role is not told about that." };
  if (change.level !== undefined && !isNotifyLevel(change.level)) return { ok: false, error: "Pick Off, List, Pop-up or Urgent." };
  if (change.required !== undefined && typeof change.required !== "boolean") return { ok: false, error: "Required is on or off." };
  return prisma.$transaction(async (tx) => {
    const desk: DeskChoices = {};
    const row = await tx.roleNotify.findUnique({ where: { workspaceId_role_kind: { workspaceId, role, kind } } });
    if (row) desk[role] = { [kind]: { ...(isNotifyLevel(row.level) ? { level: row.level } : {}), ...(row.required != null ? { required: row.required } : {}) } };
    const was = { level: roleLevel(item, role, desk)!, required: roleRequired(item, role, desk) };
    const level = (change.level as NotifyLevel | undefined) ?? was.level;
    const required = (change.required as boolean | undefined) ?? (level === "off" ? false : was.required);
    if (required && level === "off") return { ok: false as const, error: "An item that starts Off cannot be required. Give it a level first." };
    if (level === was.level && required === was.required) return { ok: true as const };
    const standardRequired = item.required === true && level !== "off";
    const storeLevel = level === item.levels[role] ? null : level;
    const storeRequired = required === standardRequired ? null : required;
    if (storeLevel == null && storeRequired == null) await tx.roleNotify.deleteMany({ where: { workspaceId, role, kind } });
    else
      await tx.roleNotify.upsert({
        where: { workspaceId_role_kind: { workspaceId, role, kind } },
        create: { workspaceId, role, kind, level: storeLevel, required: storeRequired, updatedBy: currentActor() },
        update: { level: storeLevel, required: storeRequired, updatedBy: currentActor() }
      });
    const words = (l: NotifyLevel, r: boolean) => `${LEVEL_WORD[l]}${r ? ", required" : ""}`;
    await recordAudit(
      { entity: "settings", action: "notify_roles_changed", summary: `Notifications for ${ROLE_WORD[role]}: "${item.label}" ${words(was.level, was.required).toLowerCase()} to ${words(level, required).toLowerCase()}`, before: { [item.label]: words(was.level, was.required) }, after: { [item.label]: words(level, required) }, at: now, workspaceId },
      tx
    );
    return { ok: true as const };
  });
}

export const ESCALATE_CHOICES = [5, 10, 15, 30, 60] as const;

/** How long a block alert may stay open with nobody on it before it goes to the admins; null turns it off. */
export async function saveEscalateMinutes(minutes: unknown, now = new Date(), workspaceId = currentWorkspaceId()): Promise<RoleSaved> {
  if (minutes !== null && !(typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 1 && minutes <= 240)) return { ok: false, error: "Pick a number of minutes, or off." };
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { escalateMinutes: true } });
  if (!ws) return { ok: false, error: "This desk was not found." };
  if (ws.escalateMinutes === minutes) return { ok: true };
  const word = (m: number | null) => (m == null ? "Off" : `${m} minute${m === 1 ? "" : "s"}`);
  await prisma.$transaction(async (tx) => {
    await tx.workspace.update({ where: { id: workspaceId }, data: { escalateMinutes: minutes as number | null } });
    await recordAudit({ entity: "settings", action: "notify_roles_changed", summary: `Urgent alerts nobody picked up go to the admins: ${word(ws.escalateMinutes).toLowerCase()} to ${word(minutes as number | null).toLowerCase()}`, before: { "Move up after": word(ws.escalateMinutes) }, after: { "Move up after": word(minutes as number | null) }, at: now, workspaceId }, tx);
  });
  return { ok: true };
}
