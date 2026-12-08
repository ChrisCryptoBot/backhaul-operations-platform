import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { PROVIDERS } from "@/truelane/partners/contract";
import { recordAudit } from "@/server/tl/audit";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { allowedFor, loadInScope } from "@/server/tl/scope";
import type { Terminals } from "@/lib/scope";
import { truckInScope } from "./fuel-scope";
import { workspaceTimezone } from "@/server/tl/zone";
import { callPartner, providerName } from "./call";
import { newTally, storePurchases, tallyWords } from "./fuel-store";
import { isCanadian, isCounted, isFuelGallons, stateCode } from "@/lib/fuel-normalize";

/**
 * Fuel cards: a truck is told which card it buys fuel on, and a trip's fuel can be filled in from that card's purchases while the trip was running. The import only READS: it
 * hands the screen a total to put in the fuel box when the dispatcher clicks, and the screen never overwrites a number that was typed.
 */
/** `canada`: purchases bought in a province, left out of the total (Fuel review 2.1). */
export type FuelCardResult = { ok: true; provider: string; amount: number; gallons: number | null; purchases: number; canada: number } | { ok: false; error: string; code?: string };

const dayOf = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

export async function importFuelForLoad(loadId: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<FuelCardResult> {
  // Another terminal's load reads as not there, as everywhere else (Fuel review 1.1).
  if (!(await loadInScope(loadId, workspaceId, allowed))) return { ok: false, error: "That load does not exist." };
  const load = await prisma.load.findFirst({ where: { id: loadId, workspaceId, deletedAt: null }, include: { stops: true, vehicle: { include: { costProfile: true } } } });
  if (!load) return { ok: false, error: "That load does not exist." };
  const profile = load.vehicle?.costProfile;
  if (!load.vehicle || !profile?.fuelCardAccountId) return { ok: false, error: "This truck has no fuel card set. Add it on the truck's page." };
  const starts = load.stops.map((s) => s.timeWindowEarliest ?? s.timeWindowLatest).filter((d): d is Date => d != null);
  const ends = load.stops.map((s) => s.timeWindowLatest ?? s.timeWindowEarliest).filter((d): d is Date => d != null);
  const since = starts.length > 0 ? new Date(Math.min(...starts.map((d) => d.getTime())) - 86_400_000) : null;
  const until = ends.length > 0 ? new Date(Math.max(...ends.map((d) => d.getTime())) + 2 * 86_400_000) : null;
  const { provider, result } = await callPartner("fuel_card", profile.fuelCardProvider, { vehicleName: load.vehicle.name, accountId: profile.fuelCardAccountId, since: dayOf(since), until: dayOf(until), asOf: now.getTime(), zone: await workspaceTimezone(workspaceId) }, workspaceId);
  if (!result.ok) return { ok: false, error: result.message ?? "The fuel card could not be reached.", code: result.code };
  const inWindow = result.data.purchases.filter((p) => (!since || p.on >= dayOf(since)!) && (!until || p.on <= dayOf(until)!));
  // Every purchase the card listed is kept, whatever its status; the total for the fuel box is the settled ones, and its gallons are fuel (DEF is money at the pump, not fuel).
  // One bought in Canada is kept and listed but never added to the trip's fuel: its litres and Canadian dollars are not converted (Fuel review 2.1).
  const settled = inWindow.filter((p) => isCounted(p.status ?? "settled"));
  const counted = settled.filter((p) => !isCanadian(stateCode(p.state)));
  const canada = settled.length - counted.length;
  const fuel = counted.filter((p) => p.gallons != null && isFuelGallons(p.product ?? "unknown"));
  const amount = counted.reduce((s, p) => s.plus(p.amount), new Prisma.Decimal(0)).toDecimalPlaces(2).toNumber();
  const gallons = fuel.length > 0 ? fuel.reduce((s, p) => s.plus(p.gallons ?? 0), new Prisma.Decimal(0)).toDecimalPlaces(2).toNumber() : null;
  // What the card said is kept (one row per purchase), tied to this load, so Fuel lists it and the statement it is on.
  const tally = newTally();
  await storePurchases(provider, inWindow, { workspaceId, vehicleId: load.vehicleId, loadFor: () => loadId }, tally);
  // Purchases this read moved on (a pending fill that settled) are named in the same audit row (Fuel review 5.1).
  const words = tallyWords(tally, () => load.vehicle?.name ?? "The truck");
  const saved = counted.reduce((s, p) => s.plus(p.discount ?? 0), new Prisma.Decimal(0)).toDecimalPlaces(2).toNumber();
  await recordAudit({ entity: "load", action: "fuel_imported", loadId, loadNumber: load.loadNumber, summary: `${counted.length} fuel ${counted.length === 1 ? "purchase" : "purchases"} ($${amount.toFixed(2)}${saved > 0 ? `, after $${saved.toFixed(2)} of card discount` : ""}) read from ${providerName(provider)} for ${load.vehicle.name ?? "the truck"}${canada > 0 ? `; ${canada} bought in Canada left out` : ""}${words.summary}`, before: null, after: { Purchases: String(counted.length), Fuel: `$${amount.toFixed(2)}`, ...(saved > 0 ? { Discount: `$${saved.toFixed(2)}` } : {}), ...words.after }, at: now, workspaceId });
  return { ok: true, provider, amount, gallons, purchases: counted.length, canada };
}

export type SaveFuelCard = { ok: true; changed: boolean } | { ok: false; error: string };

/** Which card and account a truck buys fuel on. Blank both to clear it. */
export async function saveFuelCard(vehicleId: string, provider: string, accountId: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<SaveFuelCard> {
  const p = provider.trim();
  const a = accountId.trim();
  if (p && !PROVIDERS.fuel_card.includes(p)) return { ok: false, error: "Pick a card from the list." };
  if (a.length > 60) return { ok: false, error: "That account is too long." };
  if (p && !a) return { ok: false, error: "Type the account on the card." };
  if (!p && a) return { ok: false, error: "Pick the card the account is on." };
  // Only a truck in the person's terminals (Fuel review 1.1): another terminal's truck reads as not there.
  const truck = await prisma.vehicle.findFirst({ where: { id: vehicleId, workspaceId, ...truckInScope(await allowedFor(workspaceId, allowed)) }, include: { costProfile: true } });
  if (!truck) return { ok: false, error: "That truck does not exist." };
  if (!truck.costProfile) return { ok: false, error: "Give the truck a cost profile first." };
  const before = { Card: truck.costProfile.fuelCardProvider ? providerName(truck.costProfile.fuelCardProvider) : null, Account: truck.costProfile.fuelCardAccountId };
  const after = { Card: p ? providerName(p) : null, Account: a || null };
  if (before.Card === after.Card && before.Account === after.Account) return { ok: true, changed: false };
  await prisma.$transaction(async (tx) => {
    await tx.costProfile.update({ where: { vehicleId }, data: { fuelCardProvider: p || null, fuelCardAccountId: a || null } });
    await recordAudit({ entity: "fleet", entityId: vehicleId, action: "cost_profile_changed", summary: `${truck.name}: fuel card ${p ? `set to ${providerName(p)}` : "cleared"}`, before, after, at: now, workspaceId }, tx);
  });
  return { ok: true, changed: true };
}
