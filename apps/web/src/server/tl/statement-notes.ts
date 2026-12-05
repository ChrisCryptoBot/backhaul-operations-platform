import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { usd } from "@/lib/desk-format";
import type { SettlementLoad } from "@/lib/settlement";
import type { Reimbursement } from "./receipts";

/**
 * What looks like it has been paid before, or wants a look first (settlements plan 4.5). Each is said on the draft and stops nothing: a person knows whether two loads that look alike are one trip
 * entered twice, or whether a second lumper of the same amount was a second lumper.
 */
type Db = Prisma.TransactionClient | typeof prisma;
const DAY_MS = 86_400_000;
/** How far back a driver's final statements are searched for the same trip. */
export const TWIN_DAYS = 30;
/** Two receipts of one kind and amount this many days apart or less look like one sent twice. */
export const RECEIPT_DAYS = 7;

/** A calendar day as a person reads it: no clock moves it. */
const dayText = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const cents = (d: Prisma.Decimal | number) => new Prisma.Decimal(d).times(100).toDecimalPlaces(0).toNumber();

/** The same trip: the same pickup day, origin, destination and rate. A load with none of them known matches nothing. */
const tripKey = (l: { scheduledDate: Date | null; originAddress: string | null; destinationAddress: string | null; quotedRevenue: Prisma.Decimal }) =>
  l.scheduledDate && l.originAddress && l.destinationAddress ? [ymd(l.scheduledDate), l.originAddress.trim().toLowerCase(), l.destinationAddress.trim().toLowerCase(), cents(l.quotedRevenue)].join("|") : null;

/** For each of these receipts, the day of an earlier one of the same driver's, of the same kind and amount, that it may be sent again; declined ones do not count. */
export async function receiptTwins(db: Db, workspaceId: string, receiptIds: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (receiptIds.length === 0) return out;
  const mine = await db.driverReceipt.findMany({ where: { workspaceId, id: { in: [...receiptIds] } }, select: { id: true, driverId: true, kind: true, amount: true, spentOn: true, sentAt: true } });
  const others = await db.driverReceipt.findMany({ where: { workspaceId, driverId: { in: [...new Set(mine.map((r) => r.driverId))] }, state: { not: "declined" } }, select: { id: true, driverId: true, kind: true, amount: true, spentOn: true, sentAt: true }, orderBy: [{ sentAt: "asc" }, { id: "asc" }] });
  for (const r of mine) {
    const twin = others.find((o) => o.id !== r.id && o.driverId === r.driverId && o.kind === r.kind && new Prisma.Decimal(o.amount).equals(r.amount) && (o.sentAt < r.sentAt || (o.sentAt.getTime() === r.sentAt.getTime() && o.id < r.id)) && new Prisma.Decimal(o.spentOn.getTime() - r.spentOn.getTime()).abs().lte(RECEIPT_DAYS * DAY_MS));
    if (twin) out.set(r.id, ymd(twin.spentOn));
  }
  return out;
}

/** For each of these fuel receipts, the card purchase it may be: the same day, within a dollar, on the driver's truck. The card paid for that fuel, so paying the receipt back pays it twice. */
export async function receiptCardMatches(db: Db, workspaceId: string, receiptIds: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (receiptIds.length === 0) return out;
  const fuel = await db.driverReceipt.findMany({ where: { workspaceId, id: { in: [...receiptIds] }, kind: "fuel" }, select: { id: true, amount: true, spentOn: true, driver: { select: { assignedVehicleId: true } } } });
  const trucks = [...new Set(fuel.flatMap((r) => (r.driver.assignedVehicleId ? [r.driver.assignedVehicleId] : [])))];
  if (trucks.length === 0) return out;
  const days = fuel.map((r) => r.spentOn.getTime()).sort((a, b) => a - b);
  const card = await db.fuelTransaction.findMany({ where: { workspaceId, vehicleId: { in: trucks }, status: { in: ["settled", "pending"] }, postedAt: { gte: new Date(days[0]! - DAY_MS), lt: new Date(days.at(-1)! + 2 * DAY_MS) } }, select: { vehicleId: true, amount: true, postedAt: true, location: true } });
  for (const r of fuel) {
    const hit = card.find((c) => c.vehicleId === r.driver.assignedVehicleId && ymd(c.postedAt) === ymd(r.spentOn) && new Prisma.Decimal(c.amount).minus(r.amount).abs().lte(1));
    if (hit) out.set(r.id, `${usd(new Prisma.Decimal(hit.amount).toNumber(), 2)}${hit.location ? `, ${hit.location}` : ""}`);
  }
  return out;
}

export async function statementNotes(db: Db, workspaceId: string, i: { driverId: string; settlementId: string; loads: readonly SettlementLoad[]; held: readonly SettlementLoad[]; reimbursements: readonly Reimbursement[]; escrowHeldCents: number }, now: Date): Promise<{ notes: string[]; release: string | null }> {
  const notes: string[] = [];
  const ids = [...new Set([...i.loads, ...i.held].map((l) => l.loadId))];
  const tripSelect = { id: true, loadNumber: true, scheduledDate: true, originAddress: true, destinationAddress: true, quotedRevenue: true } as const;
  const [mine, before, twins, cards] = await Promise.all([
    db.load.findMany({ where: { workspaceId, id: { in: ids } }, select: { ...tripSelect, claims: { where: { status: { in: ["open", "acknowledged"] } }, select: { type: true } } }, orderBy: { id: "asc" } }),
    db.settlementLoad.findMany({ where: { settlement: { workspaceId, driverId: i.driverId, status: "final", finalizedAt: { gte: new Date(now.getTime() - TWIN_DAYS * DAY_MS) } } }, select: { load: { select: tripSelect }, settlement: { select: { number: true } } } }),
    receiptTwins(db, workspaceId, i.reimbursements.map((r) => r.receiptId)),
    receiptCardMatches(db, workspaceId, i.reimbursements.map((r) => r.receiptId))
  ]);
  const name = (l: { loadNumber: string | null }) => l.loadNumber ?? "A load";
  const onThis = new Map<string, string>();
  for (const l of mine) {
    const key = tripKey(l);
    if (!key) continue;
    const here = onThis.get(key);
    const there = before.find((b) => b.load.id !== l.id && tripKey(b.load) === key);
    if (here) notes.push(`${here} and ${name(l)} look like one trip entered twice: the same pickup day, lane and rate. Both are on this statement.`);
    else if (there) notes.push(`${name(l)} looks like ${name(there.load)}, paid on ${there.settlement.number}: the same pickup day, lane and rate.`);
    if (!here) onThis.set(key, name(l));
  }
  for (const r of i.reimbursements) {
    const twin = twins.get(r.receiptId);
    if (twin) notes.push(`${r.label} (${usd(r.amount, 2)}) looks like a receipt already sent for ${dayText(twin)}.`);
    const card = cards.get(r.receiptId);
    if (card) notes.push(`${r.label} (${usd(r.amount, 2)}) looks like a fuel card purchase that day (${card}): the card already paid for it.`);
  }
  for (const l of mine) if (l.claims.length > 0) notes.push(`${name(l)} has an open claim (${[...new Set(l.claims.map((c) => c.type))].join(", ")}). Check it before paying the driver for it.`);
  // Before the fund goes back: a claim on anything they hauled. Shown when a release is being typed.
  let release: string | null = null;
  if (i.escrowHeldCents > 0) {
    const open = await db.loadClaim.findMany({ where: { workspaceId, removedAt: null, status: { in: ["open", "acknowledged"] }, load: { OR: [{ assignment: { is: { driverId: i.driverId } } }, { legs: { some: { driverId: i.driverId } } }] } }, select: { load: { select: { loadNumber: true } } }, take: 6, orderBy: { openedAt: "desc" } });
    if (open.length > 0) release = `Open ${open.length === 1 ? "claim" : "claims"} on ${[...new Set(open.map((c) => name(c.load)))].join(", ")}, which they hauled: check before releasing their escrow.`;
  }
  return { notes, release };
}

/** What a receipt waiting for a decision may be a repeat of, in words (and the few that fit its row), or null. */
export function receiptNote(twin: string | undefined, card: string | undefined): { short: string; full: string } | null {
  const full =   [twin ? `Looks like a receipt already sent on ${dayText(twin)}` : null, card ? `Looks like a fuel card purchase that day (${card})` : null].filter(Boolean).join(". ");
  return full ? { short: twin ? `Looks like one sent ${dayText(twin)}` : "Looks like a card purchase", full } : null;
}
