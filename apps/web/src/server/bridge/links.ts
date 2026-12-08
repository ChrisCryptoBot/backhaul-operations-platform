import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { recordAudit } from "@/server/tl/audit";
import { currentActorId } from "@/server/tl/identity";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { allowedFor } from "@/server/tl/scope";
import { terminalIs, type Terminals } from "@/lib/scope";
import { decideLink, deskOrgIdFor, formatInviteCode, hashInviteCode, inviteExpiresAt, isLinkRole, isPhoneId, linkStateOf, newInviteCode, newLinkRow, pullOrder, switchesFor, type LinkRow, type LinkRole, type LinkState, type LinkSwitches } from "@/lib/driver-link";
import { BridgeTransportError, type BridgeTransport } from "./transport";

/**
 * The driver link's identity half, with the database and the bridge (Phase 2 step 1; the pure rules are src/lib/driver-link.ts). A dispatcher makes a code for one driver; the code is
 * shown once and only its hash is kept. The phone claims it on the bridge; `pullDriverLinks` (run by the bridge cron, or by the driver's page on demand) reads the claim and fills
 * `Driver.phoneUserId` with the phone's Clerk user id, and `Workspace.bridgeOrgId` with the fleet's tenant key the first time a driver links. Ending a link clears the phone account.
 */

export type IssueResult = { ok: true; code: string; expiresAt: Date } | { ok: false; error: string };

const NOT_ON = "The driver link is not switched on for this server yet.";
const UNREACHABLE = "The driver link could not be reached. Try again in a minute.";

/** Make a new code for this driver (any earlier unclaimed code stops working). Needs the bridge: the code is useless until the phone can claim it there. */
export async function issueDriverInvite(transport: BridgeTransport | null, i: { driverId: string; role: string; switches?: Partial<LinkSwitches>; now?: Date; workspaceId?: string; actor?: string; allowed?: Terminals }): Promise<IssueResult> {
  if (!transport) return { ok: false, error: NOT_ON };
  if (!isLinkRole(i.role)) return { ok: false, error: "Pick how this driver works for you." };
  const workspaceId = i.workspaceId ?? currentWorkspaceId();
  const now = i.now ?? new Date();
  // Drivers plan 3.1: only a driver inside the person's terminals, checked before anything is read from the bridge.
  const reach = terminalIs(await allowedFor(workspaceId, i.allowed));
  if (!(await prisma.driver.findFirst({ where: { id: i.driverId, workspaceId, ...reach }, select: { id: true } }))) return { ok: false, error: "That driver is not in this fleet." };
  // Drivers plan 1.4: a code the phone already claimed but the cron has not pulled yet is read first, so a second code is never made for a driver who is in fact linked.
  try {
    await pullDriverLinks(transport, { workspaceId, now });
  } catch (e) {
    if (e instanceof BridgeTransportError) return { ok: false, error: UNREACHABLE };
    throw e;
  }
  const [ws, driver] = await Promise.all([
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: { id: true, name: true, bridgeOrgId: true } }),
    prisma.driver.findFirst({ where: { id: i.driverId, workspaceId, ...reach }, select: { id: true, name: true, active: true, phoneUserId: true } })
  ]);
  if (!ws || !driver) return { ok: false, error: "That driver is not in this fleet." };
  if (!driver.active) return { ok: false, error: "This driver is archived. Restore them first." };
  if (driver.phoneUserId) return { ok: false, error: "This driver's phone is already linked. End that link first." };
  const orgId = deskOrgIdFor(ws);
  const code = newInviteCode();
  const codeHash = hashInviteCode(code);
  const expiresAt = inviteExpiresAt(now);
  const role = i.role as LinkRole;
  // A contractor's switches as set; an employee's none (sync plan Step 3).
  const switches = switchesFor(role, i.switches);
  try {
    await transport.revokeUnclaimedLinks(orgId, driver.id, now);
    const row = await transport.insertLink(newLinkRow({ orgId, driverId: driver.id, carrierName: ws.name, role, codeHash, expiresAt, switches }));
    await prisma.$transaction(async (tx) => {
      await tx.driverLinkInvite.updateMany({ where: { workspaceId, driverId: driver.id, claimedAt: null, revokedAt: null }, data: { revokedAt: now, endedBy: "desk" } });
      await tx.driverLinkInvite.create({ data: { workspaceId, driverId: driver.id, codeHash, driverRole: role, ...switches, expiresAt, bridgeLinkId: row.id, createdBy: currentActorId() } });
      await recordAudit({ entity: "fleet", entityId: driver.id, action: "driver_link_code_made", summary: `Phone link code made for ${driver.name}`, at: now, workspaceId, ...(i.actor ? { actor: i.actor } : {}) }, tx);
    });
  } catch (e) {
    if (e instanceof BridgeTransportError) return { ok: false, error: UNREACHABLE };
    throw e;
  }
  return { ok: true, code: formatInviteCode(code), expiresAt };
}

/** End this driver's link from the desk: the bridge row is withdrawn, the phone account cleared. The phone unlocks on its next check. */
export async function endDriverLinkFromDesk(transport: BridgeTransport | null, i: { driverId: string; now?: Date; workspaceId?: string; actor?: string; allowed?: Terminals }): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!transport) return { ok: false, error: NOT_ON };
  const workspaceId = i.workspaceId ?? currentWorkspaceId();
  const now = i.now ?? new Date();
  const [ws, driver] = await Promise.all([
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: { id: true, bridgeOrgId: true } }),
    prisma.driver.findFirst({ where: { id: i.driverId, workspaceId, ...terminalIs(await allowedFor(workspaceId, i.allowed)) }, select: { id: true, name: true, phoneUserId: true } })
  ]);
  if (!ws || !driver) return { ok: false, error: "That driver is not in this fleet." };
  try {
    await transport.endLink(deskOrgIdFor(ws), driver.id, now);
  } catch (e) {
    if (e instanceof BridgeTransportError) return { ok: false, error: UNREACHABLE };
    throw e;
  }
  await prisma.$transaction((tx) => endOnDesk(tx, { workspaceId, driver, now, summary: `${driver.name}'s phone unlinked by the desk`, actor: i.actor }));
  return { ok: true };
}

/** The desk's half of ending a link: every code withdrawn, the phone account cleared (kept as the last one, for the 60 days of read-only statements). */
async function endOnDesk(tx: Prisma.TransactionClient, i: { workspaceId: string; driver: { id: string; phoneUserId: string | null }; now: Date; summary: string; actor?: string }): Promise<void> {
  await tx.driverLinkInvite.updateMany({ where: { workspaceId: i.workspaceId, driverId: i.driver.id, revokedAt: null }, data: { revokedAt: i.now, endedBy: "desk" } });
  if (!i.driver.phoneUserId) return;
  // Settlements plan 5.3 (Q-G): their pay statements stay on that phone, read-only, for 60 days.
  await tx.driver.update({ where: { id: i.driver.id }, data: { phoneUserId: null, lastPhoneUserId: i.driver.phoneUserId, unlinkedAt: i.now } });
  await recordAudit({ entity: "fleet", entityId: i.driver.id, action: "driver_unlinked", summary: i.summary, at: i.now, workspaceId: i.workspaceId, ...(i.actor ? { actor: i.actor } : {}) }, tx);
}

export type InactiveLinkResult = { ok: true; unlinked: boolean } | { ok: false; error: string };

/**
 * Drivers plan 1.2 (Q1): a driver taken out of service keeps no phone link. Called after the deactivation is saved; the deactivation stands whatever happens here. Nothing to do for a
 * driver with no phone account and no code out. With the bridge, the link is ended there as from the driver's page; with no bridge on this server, no phone can claim or hold
 * anything through it, so the desk's own codes and phone account are all there is to end. `unlinked`: they had a phone account and it is cleared.
 */
export async function endLinkOfInactiveDriver(transport: BridgeTransport | null, i: { driverId: string; now?: Date; workspaceId?: string; actor?: string }): Promise<InactiveLinkResult> {
  const workspaceId = i.workspaceId ?? currentWorkspaceId();
  const now = i.now ?? new Date();
  const driver = await prisma.driver.findFirst({ where: { id: i.driverId, workspaceId }, select: { id: true, name: true, active: true, phoneUserId: true } });
  if (!driver || driver.active) return { ok: true, unlinked: false };
  const codesOut = await prisma.driverLinkInvite.count({ where: { workspaceId, driverId: driver.id, revokedAt: null } });
  if (!driver.phoneUserId && codesOut === 0) return { ok: true, unlinked: false };
  if (transport) {
    const out = await endDriverLinkFromDesk(transport, { driverId: driver.id, workspaceId, now, ...(i.actor ? { actor: i.actor } : {}) });
    return out.ok ? { ok: true, unlinked: driver.phoneUserId != null } : out;
  }
  await prisma.$transaction((tx) => endOnDesk(tx, { workspaceId, driver, now, summary: `${driver.name}'s phone unlinked: taken out of service`, actor: i.actor }));
  return { ok: true, unlinked: driver.phoneUserId != null };
}

/** Live links are read 500 at a time; this many pages (50,000 live links) is far past any fleet, and stops a bridge that never returns a short page from looping forever. */
const LINK_PAGE = 500;
const LINK_PAGES_MAX = 100;
/** Ended rows are asked for this many drivers at a time (the ids go in the query string). */
const ENDED_CHUNK = 100;

export type LinkPullResult = { read: number; linked: number; unlinked: number; flagged: number };

/**
 * Read this fleet's claimed links and bring the drivers in line: a claim fills the phone account, an ended link clears it, a phone account another driver holds is flagged. Idempotent:
 * a row already reflected changes nothing. The fleet's tenant key is written the first time a driver links, which is what switches the fleet's loads onto the bridge.
 */
export async function pullDriverLinks(transport: BridgeTransport, opts: { workspaceId?: string; now?: Date } = {}): Promise<LinkPullResult> {
  const workspaceId = opts.workspaceId ?? currentWorkspaceId();
  const now = opts.now ?? new Date();
  const out: LinkPullResult = { read: 0, linked: 0, unlinked: 0, flagged: 0 };
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { id: true, bridgeOrgId: true } });
  if (!ws) return out;
  const orgId = deskOrgIdFor(ws);
  // Drivers plan 1.3: every live claimed row, paged by id (ended rows no longer count toward a cap, however many a fleet has had).
  const live: LinkRow[] = [];
  let after: string | null = null;
  for (let page = 0; page < LINK_PAGES_MAX; page += 1) {
    const got = await transport.liveClaimedLinks(orgId, after, LINK_PAGE);
    live.push(...got);
    if (got.length < LINK_PAGE) break;
    after = got[got.length - 1]!.id;
  }
  const drivers = await prisma.driver.findMany({ where: { workspaceId }, select: { id: true, name: true, phoneUserId: true, active: true } });
  const byId = new Map(drivers.map((d) => [d.id, d] as const));
  // The only ended rows that can change anything: a driver the desk still has on a phone with no live row for that pair. Their newest ended row for that phone says who ended it.
  const liveFor = new Set(live.map((r) => `${r.desk_driver_id}|${r.claimed_by}`));
  const missing = drivers.filter((d) => isPhoneId(d.phoneUserId) && !liveFor.has(`${d.id}|${d.phoneUserId}`));
  const endedNewest = new Map<string, LinkRow>();
  for (let k = 0; k < missing.length; k += ENDED_CHUNK) {
    const chunk = missing.slice(k, k + ENDED_CHUNK);
    const ended = await transport.endedLinksFor(orgId, chunk.map((d) => d.id), [...new Set(chunk.map((d) => d.phoneUserId!))]);
    for (const r of ended) if (!endedNewest.has(r.desk_driver_id) && r.claimed_by === byId.get(r.desk_driver_id)?.phoneUserId) endedNewest.set(r.desk_driver_id, r);
  }
  const rows = pullOrder([...endedNewest.values(), ...live]);
  out.read = rows.length;
  if (rows.length === 0) return out;
  const holder = new Map(drivers.filter((d) => d.phoneUserId).map((d) => [d.phoneUserId!, d.id] as const));
  for (const row of rows) {
    const decision = decideLink(row, byId, (p) => holder.get(p) ?? null);
    if (decision.kind === "ignore") continue;
    const d = byId.get(decision.driverId)!;
    if (decision.kind === "end") {
      // Out of service: the link is ended on the bridge so the phone is free to join someone else, and never linked here (Drivers plan 1.2).
      await transport.endLink(orgId, d.id, now);
      await prisma.$transaction(async (tx) => {
        if (d.phoneUserId) {
          await endOnDesk(tx, { workspaceId, driver: d, now, summary: `${d.name}'s phone unlinked: taken out of service` });
        } else {
          await tx.driverLinkInvite.updateMany({ where: { workspaceId, driverId: d.id, revokedAt: null }, data: { revokedAt: now, endedBy: "desk" } });
          await recordAudit({ entity: "fleet", entityId: d.id, action: "driver_link_flag", summary: `${d.name}: a phone used their code after they were taken out of service, so the desk ended that link`, at: now, workspaceId, actor: "Driver's phone" }, tx);
        }
      });
      if (d.phoneUserId) {
        holder.delete(d.phoneUserId);
        d.phoneUserId = null;
        out.unlinked += 1;
      } else out.flagged += 1;
      continue;
    }
    if (decision.kind === "flag") {
      // Once per claim: the cron pulls every minute, and a flag nobody has dealt with must not fill the audit trail. The invite remembers which phone it was flagged for;
      // a different phone claiming later (a new code) is a new flag.
      const claimant = row.claimed_by!;
      const marked = await prisma.driverLinkInvite.updateMany({ where: { workspaceId, bridgeLinkId: row.id, OR: [{ flaggedFor: null }, { flaggedFor: { not: claimant } }] }, data: { flaggedFor: claimant } });
      // Already flagged for this phone (or no invite of this desk behind the row): nothing new to record; the link is left alone either way.
      if (marked.count === 0) continue;
      await recordAudit({ entity: "fleet", entityId: d.id, action: "driver_link_flag", summary: `${d.name}: ${decision.why}`, at: now, workspaceId, actor: "Driver's phone" });
      out.flagged += 1;
      continue;
    }
    if (decision.kind === "link") {
      await prisma.$transaction(async (tx) => {
        // A new link ends the read-only stretch of an old one (settlements plan 5.3).
        await tx.driver.update({ where: { id: d.id }, data: { phoneUserId: decision.phoneUserId, lastPhoneUserId: null, unlinkedAt: null } });
        if (!ws.bridgeOrgId) await tx.workspace.update({ where: { id: ws.id }, data: { bridgeOrgId: orgId } });
        await tx.driverLinkInvite.updateMany({ where: { workspaceId, bridgeLinkId: row.id }, data: { claimedBy: decision.phoneUserId, claimedAt: decision.claimedAt } });
        await recordAudit({ entity: "fleet", entityId: d.id, action: "driver_linked", summary: `${d.name}'s phone linked`, at: now, workspaceId, actor: "Driver's phone" }, tx);
      });
      ws.bridgeOrgId = orgId;
      if (d.phoneUserId) holder.delete(d.phoneUserId);
      d.phoneUserId = decision.phoneUserId;
      holder.set(decision.phoneUserId, d.id);
      out.linked += 1;
      continue;
    }
    // unlink
    await prisma.$transaction(async (tx) => {
      // Settlements plan 5.3 (Q-G): their pay statements stay on that phone, read-only, for 60 days.
      await tx.driver.update({ where: { id: d.id }, data: { phoneUserId: null, lastPhoneUserId: decision.phoneUserId, unlinkedAt: now } });
      await tx.driverLinkInvite.updateMany({ where: { workspaceId, bridgeLinkId: row.id, revokedAt: null }, data: { revokedAt: now, endedBy: decision.endedBy } });
      const summary = decision.endedBy === "driver" ? `${d.name} ended the link from their phone` : decision.endedBy === "replaced" ? `${d.name}'s phone moved to a newer code from this fleet` : `${d.name}'s phone unlinked`;
      await recordAudit({ entity: "fleet", entityId: d.id, action: "driver_unlinked", summary, at: now, workspaceId, actor: decision.endedBy === "desk" ? undefined : "Driver's phone" }, tx);
    });
    holder.delete(decision.phoneUserId);
    d.phoneUserId = null;
    out.unlinked += 1;
  }
  return out;
}

/** What the driver's page shows about the link. */
/**
 * The link as the driver's page shows it. Drivers plan 3.4: when linked, the kind is the claimed, unrevoked code's (the one payroll reads, server/tl/worker-type.ts), never a newer
 * code's; a waiting or lapsed code's kind is only that code's. `claimedRole`: the claimed, unrevoked code's kind, or null, for the pay arrangement the page shows.
 */
export async function driverLinkView(driverId: string, opts: { workspaceId?: string; now?: Date } = {}): Promise<{ state: LinkState; role: LinkRole | null; switches: LinkSwitches; claimedRole: LinkRole | null }> {
  const workspaceId = opts.workspaceId ?? currentWorkspaceId();
  const pick = { expiresAt: true, claimedAt: true, revokedAt: true, driverRole: true, forcedDispatch: true, underAuthority: true, sponsored: true } as const;
  const [driver, latest, claimed] = await Promise.all([
    prisma.driver.findFirst({ where: { id: driverId, workspaceId }, select: { phoneUserId: true } }),
    prisma.driverLinkInvite.findFirst({ where: { workspaceId, driverId }, orderBy: { createdAt: "desc" }, select: pick }),
    prisma.driverLinkInvite.findFirst({ where: { workspaceId, driverId, claimedAt: { not: null }, revokedAt: null }, orderBy: [{ claimedAt: "desc" }, { id: "asc" }], select: pick })
  ]);
  const linked = !!driver?.phoneUserId;
  const shown = linked ? (claimed ?? latest) : latest;
  const state = linkStateOf({ phoneUserId: driver?.phoneUserId ?? null, latest: shown ?? null, now: opts.now ?? new Date() });
  const role = shown && isLinkRole(shown.driverRole) ? shown.driverRole : null;
  const claimedRole = claimed && isLinkRole(claimed.driverRole) ? claimed.driverRole : null;
  return { state, role, switches: switchesFor(role ?? "company", shown), claimedRole };
}

/** Workspaces the bridge cron should pull links for: every fleet already linked, plus any with a code still waiting to be claimed. */
export async function fleetsWithLinksToPull(now: Date = new Date()): Promise<string[]> {
  const [bridged, waiting] = await Promise.all([
    prisma.workspace.findMany({ where: { bridgeOrgId: { not: null } }, select: { id: true } }),
    prisma.driverLinkInvite.findMany({ where: { claimedAt: null, revokedAt: null, expiresAt: { gt: now } }, select: { workspaceId: true }, distinct: ["workspaceId"] })
  ]);
  return [...new Set([...bridged.map((w) => w.id), ...waiting.map((w) => w.workspaceId)])];
}
