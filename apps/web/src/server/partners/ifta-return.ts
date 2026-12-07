import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { isIftaQuarter } from "@/lib/ifta-rates-csv";
import { isCanadian } from "@/lib/fuel-normalize";
import { iftaDueDate, iftaReturnMath, isOnReturn, isReturnFuel, rateState, type IftaReturnMath, type RateState } from "@/lib/ifta-return";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { workspaceTimezone } from "@/server/tl/zone";
import { countFlags, FLAG_MAX_ROWS, flagContextStart, readFlags, type FlagReading } from "./fuel-flags";
import { countedMileage, quarterBounds } from "./ifta-mileage";
import { listIftaRates } from "./ifta-rates";

/**
 * A quarter's IFTA return, read from the records and worked out by lib/ifta-return.ts (money plan Wave 5 steps 6 and 7): the one answer the return screen, the per-truck audit, both CSVs and a
 * filed return (step 8) read. Nothing is written.
 *
 *   - Miles: each truck's counted rows only (ELD first, through countedMileage, the same read the mileage summary uses).
 *   - Fuel: every purchase in the quarter by the moment it was bought (`purchasedAt`, else the day it posted), in the workspace's own calendar. The math counts settled road diesel only.
 *   - Rates: the quarter's rate table (step 4).
 *   - Open fuel exception flags on any of the quarter's purchases, read the way Fuel reads them (the whole fleet's context, then narrowed to these purchases). A fleet with more purchases in
 *     that context than one Fuel reading takes has them read from the quarter's own purchases instead (IFTA review M3), so a big fleet's return can still be filed.
 * With `detail`, the same read also hands back the counted mileage pieces and the quarter's fuel receipts behind every number, so an audit reconciles line by line against the same rows.
 */
export type IftaPiece = {
  id: string;
  vehicleId: string;
  method: string;
  source: string;
  jurisdiction: string;
  loaded: boolean;
  loadId: string | null;
  loadNumber: string | null;
  startOdometer: string | null;
  endOdometer: string | null;
  /** Null on an imported quarter total with no trip dates (IFTA review M1). */
  startedAt: Date | null;
  endedAt: Date | null;
  miles: string;
  externalId: string;
};

export type IftaReceipt = {
  id: string;
  vehicleId: string | null;
  provider: string;
  externalId: string;
  /** `purchasedAt`, else the day it posted: the moment that put it in the quarter. */
  at: Date;
  location: string | null;
  state: string | null;
  product: string;
  status: string;
  taxPaid: boolean;
  gallons: string | null;
  amount: string;
  /** Settled road diesel: counted in the fleet MPG (and credited when tax was paid and the state is a US one). */
  counted: boolean;
};

export type IftaReturnOk = {
  ok: true;
  quarter: string;
  from: Date;
  to: Date;
  dueDate: string;
  rateCount: number;
  rateFinal: number;
  rateSample: number;
  rateState: RateState;
  flagsPartial: boolean;
  /**
   * Where the fuel flags were read from (IFTA review M3): "fuel", the fleet's context as Fuel reads it (the same flags Fuel shows); "quarter", this quarter's own purchases, for a fleet with
   * more in that context than one Fuel reading takes (price outliers then measured against the quarter's own prices).
   */
  flagWindow: "fuel" | "quarter";
} & IftaReturnMath;

export type IftaReturn = IftaReturnOk | { ok: false; error: string; code: string };
export type IftaReturnDetail = (IftaReturnOk & { pieces: IftaPiece[]; receipts: IftaReceipt[]; piecesCapped: boolean }) | { ok: false; error: string; code: string };

/** The most purchases one return reads. A quarter with more says so rather than leaving some out. */
export const IFTA_MAX_PURCHASES = 50_000;
/** The most purchases the quarter's own flag reading takes (IFTA review M3): the quarter's cap plus the ones posted beside it a day either side. */
export const IFTA_FLAG_MAX_ROWS = IFTA_MAX_PURCHASES + 5_000;
const DAY = 86_400_000;

/**
 * The fuel flags a return counts (IFTA review M3, Chris 2026-12-07: count first). A count of the purchases in Fuel's own context says which reading to take: within one Fuel reading, exactly
 * Fuel's (the same flags, cleared on Fuel); past it, the quarter's own purchases, from the first day one of them posted to the day after the last one did (a fill bought on the 30th can post
 * days later), a day either side for duplicates, so a past quarter never spends a reading on newer quarters. If the fleet grows past the cap between the count and the read, the quarter's
 * reading is taken then. `fuelMax` is Fuel's row limit (a test passes a small one).
 */
export async function returnFlags(from: Date, now: Date, fuel: ReadonlyArray<{ postedAt: Date }>, workspaceId: string, fuelMax = FLAG_MAX_ROWS): Promise<{ flags: FlagReading; window: "fuel" | "quarter" }> {
  const start = flagContextStart(from, now);
  const quarterRead = async () => {
    let first = Infinity;
    let last = -Infinity;
    for (const f of fuel) {
      const t = f.postedAt.getTime();
      if (t < first) first = t;
      if (t > last) last = t;
    }
    return { flags: await readFlags(new Date(first - DAY), workspaceId, IFTA_FLAG_MAX_ROWS, new Date(last + DAY + 1)), window: "quarter" as const };
  };
  if (fuel.length > 0 && (await prisma.fuelTransaction.count({ where: { workspaceId, postedAt: { gte: start } } })) > fuelMax) return quarterRead();
  const flags = await readFlags(start, workspaceId, fuelMax);
  return flags.partial && fuel.length > 0 ? quarterRead() : { flags, window: "fuel" };
}

/** The most mileage pieces one audit read hands back (the return itself is worked from grouped sums, so it is never capped). */
export const IFTA_MAX_PIECES = 100_000;

async function read(quarter: string, now: Date, workspaceId: string, detail: { vehicleId?: string | null } | null): Promise<IftaReturnDetail> {
  if (!isIftaQuarter(quarter)) return { ok: false, error: "A quarter, like 2026-Q3.", code: "bad_request" };
  const tz = await workspaceTimezone(workspaceId);
  const { from, to } = quarterBounds(quarter, tz)!;
  const [{ counted, chosen }, fuel, rates] = await Promise.all([
    countedMileage(quarter, workspaceId),
    prisma.fuelTransaction.findMany({
      where: { workspaceId, OR: [{ purchasedAt: { gte: from, lt: to } }, { purchasedAt: null, postedAt: { gte: from, lt: to } }] },
      select: { id: true, vehicleId: true, provider: true, externalId: true, purchasedAt: true, postedAt: true, location: true, purchaseState: true, product: true, status: true, taxPaid: true, gallons: true, amount: true },
      orderBy: { id: "asc" },
      take: IFTA_MAX_PURCHASES + 1
    }),
    listIftaRates(quarter, workspaceId)
  ]);
  if (fuel.length > IFTA_MAX_PURCHASES) return { ok: false, error: `${quarter} has more than ${IFTA_MAX_PURCHASES.toLocaleString("en-US")} fuel purchases, more than one return is worked from.`, code: "bad_request" };

  const { flags, window: flagWindow } = await returnFlags(from, now, fuel, workspaceId);
  const ids = fuel.map((f) => f.id);
  const open = countFlags(flags, ids);
  // "Bought in Canada" never blocks a return: IFTA sets Canadian fills aside itself (lib/ifta-return.ts), and that flag stays open until someone handles the purchase outside the desk
  // (Fuel review 2.1). Any other open flag on the same purchase still blocks.
  const flagged = ids.filter((id) => (flags.byId.get(id)?.open ?? []).some((f) => f.code !== "canada"));

  const truckIds = [...new Set([...chosen.keys(), ...fuel.flatMap((f) => (f.vehicleId ? [f.vehicleId] : []))])];
  const names = new Map((await prisma.vehicle.findMany({ where: { workspaceId, id: { in: truckIds } }, select: { id: true, name: true } })).map((v) => [v.id, v.name]));

  const returnFuel = fuel.map((f) => ({ id: f.id, vehicleId: f.vehicleId, state: f.purchaseState, product: f.product, status: f.status, taxPaid: f.taxPaid, gallons: f.gallons?.toString() ?? null }));
  const math = iftaReturnMath({
    miles: counted.map((g) => ({ vehicleId: g.vehicleId, jurisdiction: g.jurisdiction, miles: (g._sum.miles ?? 0).toString() })),
    fuel: returnFuel,
    rates: rates.map((r) => ({ jurisdiction: r.jurisdiction, rate: r.rate, surcharge: r.surcharge, isSample: r.isSample })),
    trucks: truckIds.map((vehicleId) => ({ vehicleId, name: names.get(vehicleId) ?? null, method: chosen.get(vehicleId)?.method ?? null, source: chosen.get(vehicleId)?.source ?? null })),
    openFlags: { count: flagged.length, ids: flagged }
  });
  const rateFinal = rates.filter((r) => r.status === "final").length;
  const rateSample = rates.filter((r) => r.isSample).length;
  const base: IftaReturnOk = { ok: true, quarter, from, to, dueDate: iftaDueDate(quarter)!, rateCount: rates.length, rateFinal, rateSample, rateState: rateState(rates.length, rateFinal, rateSample), flagsPartial: open.partial, flagWindow, ...math };
  if (!detail) return { ...base, pieces: [], receipts: [], piecesCapped: false };

  // The counted pieces: for each truck, exactly the method and company its sums came from.
  const only = detail.vehicleId ?? null;
  const pairs = [...chosen].filter(([v]) => only == null || v === only);
  const rows =
    pairs.length === 0
      ? []
      : await prisma.iftaMileage.findMany({
          where: { workspaceId, quarter, OR: pairs.map(([vehicleId, c]) => ({ vehicleId, method: c.method, source: c.source })) },
          select: { id: true, vehicleId: true, method: true, source: true, jurisdiction: true, loaded: true, loadId: true, startOdometer: true, endOdometer: true, startedAt: true, endedAt: true, miles: true, externalId: true, load: { select: { loadNumber: true } } },
          orderBy: [{ vehicleId: "asc" }, { startedAt: "asc" }, { externalId: "asc" }],
          take: IFTA_MAX_PIECES + 1
        });
  const pieces: IftaPiece[] = rows.slice(0, IFTA_MAX_PIECES).map((r) => ({
    id: r.id,
    vehicleId: r.vehicleId,
    method: r.method,
    source: r.source,
    jurisdiction: r.jurisdiction,
    loaded: r.loaded,
    loadId: r.loadId,
    loadNumber: r.load?.loadNumber ?? null,
    startOdometer: r.startOdometer?.toFixed(1) ?? null,
    endOdometer: r.endOdometer?.toFixed(1) ?? null,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    miles: r.miles.toFixed(1),
    externalId: r.externalId
  }));
  const asReturn = new Map(returnFuel.map((f) => [f.id, f]));
  const receipts: IftaReceipt[] = fuel
    .filter((f) => only == null || f.vehicleId === only)
    .map((f) => ({
      id: f.id,
      vehicleId: f.vehicleId,
      provider: f.provider,
      externalId: f.externalId,
      at: f.purchasedAt ?? f.postedAt,
      location: f.location,
      state: f.purchaseState,
      product: f.product,
      status: f.status,
      taxPaid: f.taxPaid,
      gallons: f.gallons?.toFixed(3) ?? null,
      amount: f.amount.toFixed(2),
      // A Canadian fill is never on the return (Canada is held, IFTA review B3).
      counted: isOnReturn(asReturn.get(f.id)!)
    }))
    .sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id));
  return { ...base, pieces, receipts, piecesCapped: rows.length > IFTA_MAX_PIECES };
}

export async function iftaReturn(quarter: string, now = new Date(), workspaceId = currentWorkspaceId()): Promise<IftaReturn> {
  const r = await read(quarter, now, workspaceId, null);
  if (!r.ok) return r;
  const { pieces: _p, receipts: _r, piecesCapped: _c, ...ret } = r;
  return ret;
}

/** The return with the rows behind it: the counted mileage pieces and the quarter's fuel receipts, for the fleet or for one truck. */
export async function iftaReturnDetail(quarter: string, opts: { vehicleId?: string | null } = {}, now = new Date(), workspaceId = currentWorkspaceId()): Promise<IftaReturnDetail> {
  return read(quarter, now, workspaceId, opts);
}

/** One line of the monthly per-vehicle summary (IFTA review MINOR 6): a truck, a month (or the quarter, for imported totals with no trip dates) and a jurisdiction, or "ALL" for the month. */
export type IftaMonthlyLine = { vehicleId: string; truck: string | null; month: string | null; jurisdiction: string; miles: string; gallons: string; taxPaidGallons: string; method: string | null };
export type IftaMonthly = { ok: true; quarter: string; lines: IftaMonthlyLine[] } | { ok: false; error: string; code: string };

/**
 * The monthly summary P560 asks a carrier to keep: each vehicle's distance and fuel by month, in total and by jurisdiction (IFTA review MINOR 6). Miles are each truck's counted rows (the
 * return's own: ELD, then a miles file, then routed), summed in the database by the month a piece started in the fleet's calendar (Chris: by start day); an imported quarter total with no
 * trip dates is its own line (`month` null). Fuel is the quarter's settled road diesel by the month it was bought: the gallons the return counts, and the tax-paid ones among them; a fill in
 * Canada is listed in its province as written (held off the return). Each truck-month ends with an "ALL" line: every mile driven, and the road diesel on the return.
 */
export async function iftaMonthly(quarter: string, opts: { vehicleId?: string | null } = {}, workspaceId = currentWorkspaceId()): Promise<IftaMonthly> {
  if (!isIftaQuarter(quarter)) return { ok: false, error: "A quarter, like 2026-Q3.", code: "bad_request" };
  const tz = await workspaceTimezone(workspaceId);
  const { from, to } = quarterBounds(quarter, tz)!;
  const only = opts.vehicleId ?? null;
  const [{ chosen }, miles, fuel] = await Promise.all([
    countedMileage(quarter, workspaceId),
    prisma.$queryRaw<Array<{ vehicle_id: string; method: string; source: string; jurisdiction: string; month: string | null; miles: Prisma.Decimal }>>(Prisma.sql`
      SELECT vehicle_id, method, source, jurisdiction, to_char((started_at AT TIME ZONE 'UTC') AT TIME ZONE ${tz}, 'YYYY-MM') AS month, sum(miles) AS miles
      FROM ifta_mileage
      WHERE workspace_id = ${workspaceId} AND quarter = ${quarter} ${only ? Prisma.sql`AND vehicle_id = ${only}` : Prisma.empty}
      GROUP BY vehicle_id, method, source, jurisdiction, month`),
    prisma.fuelTransaction.findMany({
      where: { workspaceId, ...(only ? { vehicleId: only } : {}), OR: [{ purchasedAt: { gte: from, lt: to } }, { purchasedAt: null, postedAt: { gte: from, lt: to } }] },
      select: { vehicleId: true, purchasedAt: true, postedAt: true, purchaseState: true, product: true, status: true, taxPaid: true, gallons: true },
      take: IFTA_MAX_PURCHASES + 1
    })
  ]);
  if (fuel.length > IFTA_MAX_PURCHASES) return { ok: false, error: `${quarter} has more than ${IFTA_MAX_PURCHASES.toLocaleString("en-US")} fuel purchases, more than one return is worked from.`, code: "bad_request" };
  const monthOf = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit" });
  const zero = () => new Prisma.Decimal(0);
  type Cell = { miles: Prisma.Decimal; gallons: Prisma.Decimal; taxPaid: Prisma.Decimal };
  const cells = new Map<string, Cell>();
  const cell = (v: string, month: string | null, j: string) => {
    const k = `${v}|${month ?? ""}|${j}`;
    let c = cells.get(k);
    if (!c) cells.set(k, (c = { miles: zero(), gallons: zero(), taxPaid: zero() }));
    return c;
  };
  for (const m of miles) {
    const c = chosen.get(m.vehicle_id);
    if (!c || c.method !== m.method || c.source !== m.source) continue;
    cell(m.vehicle_id, m.month, m.jurisdiction).miles = cell(m.vehicle_id, m.month, m.jurisdiction).miles.plus(m.miles);
  }
  for (const f of fuel) {
    if (!f.vehicleId || !f.purchaseState) continue;
    const g = { product: f.product, status: f.status, gallons: f.gallons?.toString() ?? null, state: f.purchaseState };
    if (!isReturnFuel(g)) continue;
    const parts = monthOf.formatToParts(f.purchasedAt ?? f.postedAt);
    const month = `${parts.find((p) => p.type === "year")!.value}-${parts.find((p) => p.type === "month")!.value}`;
    const c = cell(f.vehicleId, month, f.purchaseState);
    c.gallons = c.gallons.plus(f.gallons!);
    if (f.taxPaid) c.taxPaid = c.taxPaid.plus(f.gallons!);
  }
  const ids = [...new Set([...cells.keys()].map((k) => k.split("|")[0]!))];
  const names = new Map((await prisma.vehicle.findMany({ where: { workspaceId, id: { in: ids } }, select: { id: true, name: true } })).map((v) => [v.id, v.name]));
  const lines: IftaMonthlyLine[] = [];
  const groups = new Map<string, Array<[string, Cell]>>();
  for (const [k, c] of cells) {
    const [v, month, j] = k.split("|") as [string, string, string];
    const g = `${v}|${month}`;
    groups.set(g, [...(groups.get(g) ?? []), [j, c]]);
  }
  const sortName = (v: string) => (names.get(v) ?? "\uffff").toLowerCase();
  const keys = [...groups.keys()].sort((a, b) => {
    const [va, ma] = a.split("|") as [string, string];
    const [vb, mb] = b.split("|") as [string, string];
    // A truck's months in order, its quarter total (no trip dates) last.
    return sortName(va).localeCompare(sortName(vb)) || va.localeCompare(vb) || (ma === "" ? 1 : 0) - (mb === "" ? 1 : 0) || ma.localeCompare(mb);
  });
  for (const g of keys) {
    const [v, m] = g.split("|") as [string, string];
    const month = m === "" ? null : m;
    const method = chosen.get(v)?.method ?? null;
    const rows = groups.get(g)!.sort(([a], [b]) => a.localeCompare(b));
    let allMiles = zero();
    let allGallons = zero();
    let allPaid = zero();
    for (const [j, c] of rows) {
      lines.push({ vehicleId: v, truck: names.get(v) ?? null, month, jurisdiction: j, miles: c.miles.toFixed(1), gallons: c.gallons.toFixed(3), taxPaidGallons: c.taxPaid.toFixed(3), method });
      allMiles = allMiles.plus(c.miles);
      if (!isCanadian(j)) {
        allGallons = allGallons.plus(c.gallons);
        allPaid = allPaid.plus(c.taxPaid);
      }
    }
    lines.push({ vehicleId: v, truck: names.get(v) ?? null, month, jurisdiction: "ALL", miles: allMiles.toFixed(1), gallons: allGallons.toFixed(3), taxPaidGallons: allPaid.toFixed(3), method });
  }
  return { ok: true, quarter, lines };
}
