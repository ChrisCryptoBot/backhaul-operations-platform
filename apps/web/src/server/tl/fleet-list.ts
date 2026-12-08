import { terminalFilter, type Terminals } from "@/lib/scope";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { asSort, pageCount, type SortDir } from "@/lib/paging";
import { notQuote } from "@/lib/quote-status";
import { DESK_TZ } from "@/lib/zoned";
import { driverBlocker } from "./dispatch";
import { fleetLicenseNeed, withLicenseNeed } from "@/server/tl/license-need";
import { numOrNull } from "./convert";
import { driverFormFingerprint } from "./fleet";
import { currentWorkspaceId } from "./workspace";

/**
 * The Trucks and Drivers screens, a page at a time. A big fleet has thousands of each, so the search, the sort and the paging are the database's, and the
 * figures per row (loads, open loads, delivered) are counted for the page's rows only, not by reading every load and assignment of every truck and driver.
 */
export const FLEET_PAGE_SIZE = 50;
const OPEN = ["draft", "accepted", "in_progress"];

const terms = (q: string) => q.split(/\s+/).filter(Boolean).slice(0, 6);
const contains = (field: string, t: string) => ({ [field]: { contains: t, mode: "insensitive" as const } });

// ── Trucks ────────────────────────────────────────────────────────────────────────────────────

export const TRUCK_SORTS = ["truck", "type", "mpg", "fuel", "planned", "breakEven", "survival", "detention"] as const;
export type TruckSort = (typeof TRUCK_SORTS)[number];

const truckOrder = (key: TruckSort, dir: SortDir): Prisma.VehicleOrderByWithRelationInput => {
  const nulls = "last" as const;
  switch (key) {
    case "type": return { type: { sort: dir, nulls } };
    case "mpg": return { mpg: { sort: dir, nulls } };
    case "fuel": return { costProfile: { lastFuelPricePerGallon: { sort: dir, nulls } } };
    case "planned": return { costProfile: { estimatedMonthlyMiles: dir } };
    case "breakEven": return { costProfile: { breakEvenRpm: dir } };
    case "survival": return { costProfile: { survivalFloorRpm: { sort: dir, nulls } } };
    case "detention": return { costProfile: { detentionHourlyRate: { sort: dir, nulls } } };
    default: return { name: { sort: dir, nulls } };
  }
};

/** The sorts that read a truck's cost profile: what it costs to run is shown only to someone who dispatches or bills (Trucks plan Q2). */
export const TRUCK_COST_SORTS: readonly TruckSort[] = ["fuel", "planned", "breakEven", "survival", "detention"];

/**
 * `terminal`: only that terminal's trucks (null / omitted = all of them). `seesCost` (Trucks plan Q2, dispatch or billing_details): false leaves every cost-profile figure out of the rows, on
 * the server, and a sort by one of them reads as the default sort.
 */
export type TruckPageQuery = { q?: string; sort?: string; page?: number; pageSize?: number; terminal?: Terminals; /** Only these trucks (the ones inside a radius search). */ onlyIds?: string[]; seesCost?: boolean };

export async function listTrucksPage(query: TruckPageQuery = {}, workspaceId = currentWorkspaceId()) {
  const seesCost = query.seesCost !== false;
  const sort = asSort(query.sort && (seesCost || !TRUCK_COST_SORTS.includes(query.sort as TruckSort)) ? query.sort : undefined, TRUCK_SORTS, { key: "truck", dir: "asc" });
  const pageSize = query.pageSize ?? FLEET_PAGE_SIZE;
  const q = query.q?.trim() ?? "";
  const where: Prisma.VehicleWhereInput = { workspaceId, ...(query.onlyIds ? { id: { in: query.onlyIds } } : {}), ...(query.terminal != null ? { terminal: terminalFilter(query.terminal) } : {}), ...(q ? { AND: terms(q).map((t) => ({ OR: [contains("name", t), contains("type", t), contains("make", t), contains("model", t)] })) } : {}) };
  const total = await prisma.vehicle.count({ where });
  const pages = pageCount(total, pageSize);
  const page = Math.min(Math.max(1, query.page ?? 1), pages);
  const trucks = await prisma.vehicle.findMany({
    where,
    include: { costProfile: true },
    // Trucks in service first, then the chosen order.
    orderBy: [{ archivedAt: { sort: "asc", nulls: "first" } }, truckOrder(sort.key, sort.dir), { id: "asc" }],
    skip: (page - 1) * pageSize,
    take: pageSize
  });
  const counts = trucks.length
    ? await prisma.load.groupBy({ by: ["vehicleId", "status"], where: { vehicleId: { in: trucks.map((t) => t.id) }, deletedAt: null, ...notQuote }, _count: { _all: true } })
    : [];
  const loadsOf = new Map<string, { all: number; open: number }>();
  for (const c of counts) {
    if (!c.vehicleId) continue;
    const cur = loadsOf.get(c.vehicleId) ?? { all: 0, open: 0 };
    cur.all += c._count._all;
    if (OPEN.includes(c.status)) cur.open += c._count._all;
    loadsOf.set(c.vehicleId, cur);
  }
  const rows = trucks.map((t) => ({
    id: t.id,
    name: t.name,
    type: t.type,
    make: t.make,
    model: t.model,
    year: t.year,
    mpg: numOrNull(t.mpg),
    fuelPrice: seesCost ? numOrNull(t.costProfile?.lastFuelPricePerGallon) : null,
    breakEvenRpm: seesCost ? numOrNull(t.costProfile?.breakEvenRpm) : null,
    survivalFloorRpm: seesCost ? numOrNull(t.costProfile?.survivalFloorRpm) : null,
    monthlyMiles: seesCost ? numOrNull(t.costProfile?.estimatedMonthlyMiles) : null,
    archetype: t.costProfile?.archetype ?? null,
    archived: t.archivedAt != null,
    homeBase: t.homeBaseAddress,
    terminal: t.terminal,
    fuelType: t.fuelType,
    detentionRate: seesCost ? numOrNull(t.costProfile?.detentionHourlyRate) : null,
    loads: loadsOf.get(t.id)?.all ?? 0,
    open: loadsOf.get(t.id)?.open ?? 0
  }));
  return { rows, total, page, pages, pageSize, sort, q };
}

// ── Drivers ───────────────────────────────────────────────────────────────────────────────────

export const DRIVER_SORTS = ["driver", "truck", "papers"] as const;
export type DriverSort = (typeof DRIVER_SORTS)[number];

/** The papers filter (Drivers plan 2.2): active drivers with a paper lapsed or a review overdue, one lapsing or due within 30 days, or a card they need not on file. */
export const DRIVER_PAPERS = ["lapsed", "soon", "missing"] as const;
export type DriverPapers = (typeof DRIVER_PAPERS)[number];
export const isDriverPapers = (v: unknown): v is DriverPapers => typeof v === "string" && (DRIVER_PAPERS as readonly string[]).includes(v);

export type DriverPageQuery = { q?: string; sort?: string; page?: number; pageSize?: number; terminal?: Terminals; papers?: string; now?: Date };

/**
 * The drivers in `ids`, in papers order: lapsed first, then a card they need not on file, then the soonest to lapse; with `papers`, only those (active drivers). A driver's papers are their
 * CDL, medical card and insurance certificate (a typed date counts whatever they need), the MVR review due 12 months after the last, and for a CDL driver the Clearinghouse query
 * due 12 months after the last (49 CFR 391.25, 382.701). Read in SQL: Prisma cannot order by the least of several columns. Review dates are due at the end of the Central day.
 */
async function papersOrder(ids: string[], papers: DriverPapers | null, dir: SortDir, now: Date): Promise<string[]> {
  if (ids.length === 0) return [];
  const at = now.toISOString();
  const filter =
    papers === "lapsed"
      ? Prisma.sql`and p.active and p.first < (${at}::timestamptz at time zone 'UTC')`
      : papers === "soon"
        ? Prisma.sql`and p.active and p.first >= (${at}::timestamptz at time zone 'UTC') and p.first <= ((${at}::timestamptz + interval '30 days') at time zone 'UTC')`
        : papers === "missing"
          ? Prisma.sql`and p.active and p.missing`
          : Prisma.empty;
  const way = Prisma.raw(dir === "desc" ? "desc" : "asc");
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    select p.id from (
      select d.id, d.name, d.active,
        (n.need = 'cdl' and d.cdl_expiry is null) or (n.need in ('cdl', 'medical') and d.medical_card_expiry is null) as missing,
        least(
          d.cdl_expiry, d.medical_card_expiry, d.coi_expires_at,
          ((d.mvr_reviewed_on + interval '1 year' + interval '1 day')::timestamp at time zone ${DESK_TZ}) at time zone 'UTC',
          case when n.need = 'cdl' then ((d.clearinghouse_queried_on + interval '1 year' + interval '1 day')::timestamp at time zone ${DESK_TZ}) at time zone 'UTC' end
        ) as first
      from drivers d
      join workspaces w on w.id = d.workspace_id
      cross join lateral (select coalesce(d.license_need, w.default_license_need) as need) n
      where d.id = any(${ids}::text[])
    ) p
    where true ${filter}
    order by p.active desc,
      case when p.first < (${at}::timestamptz at time zone 'UTC') then 0 when p.missing then 1 else 2 end ${way},
      p.first ${way} nulls last, p.name asc, p.id asc`;
  return rows.map((r) => r.id);
}

export async function listDriversPage(query: DriverPageQuery = {}, workspaceId = currentWorkspaceId()) {
  const sort = asSort(query.sort, DRIVER_SORTS, { key: "driver", dir: "asc" });
  const papers = isDriverPapers(query.papers) ? query.papers : null;
  const pageSize = query.pageSize ?? FLEET_PAGE_SIZE;
  const q = query.q?.trim() ?? "";
  const where: Prisma.DriverWhereInput = {
    workspaceId,
    ...(query.terminal != null ? { terminal: terminalFilter(query.terminal) } : {}),
    ...(q ? { AND: terms(q).map((t) => ({ OR: [contains("name", t), contains("phone", t), contains("code", t), { assignedVehicle: { name: { contains: t, mode: "insensitive" as const } } }] })) } : {})
  };
  const include = { assignedVehicle: { select: { name: true } } } as const;
  let total: number;
  let page: number;
  let pages: number;
  let drivers: Prisma.DriverGetPayload<{ include: typeof include }>[];
  if (papers || sort.key === "papers") {
    // The search and the terminal stay Prisma's (one place for them); the papers order and filter are SQL's, over those drivers' ids.
    const ordered = await papersOrder((await prisma.driver.findMany({ where, select: { id: true } })).map((d) => d.id), papers, sort.dir, query.now ?? new Date());
    total = ordered.length;
    pages = pageCount(total, pageSize);
    page = Math.min(Math.max(1, query.page ?? 1), pages);
    const pageIds = ordered.slice((page - 1) * pageSize, page * pageSize);
    const found = new Map((await prisma.driver.findMany({ where: { id: { in: pageIds } }, include })).map((d) => [d.id, d] as const));
    drivers = pageIds.flatMap((id) => (found.has(id) ? [found.get(id)!] : []));
  } else {
    total = await prisma.driver.count({ where });
    pages = pageCount(total, pageSize);
    page = Math.min(Math.max(1, query.page ?? 1), pages);
    drivers = await prisma.driver.findMany({
      where,
      include,
      orderBy: [{ active: "desc" }, sort.key === "truck" ? { assignedVehicle: { name: { sort: sort.dir, nulls: "last" } } } : { name: sort.dir }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize
    });
  }
  const ids = drivers.map((d) => d.id);
  // What each driver on this page is doing now, and how many they have delivered: read for these drivers only.
  const [open, delivered] = ids.length
    ? await Promise.all([
        prisma.assignment.findMany({
          where: { driverId: { in: ids }, status: { in: ["draft", "dispatched", "accepted", "in_progress"] }, load: { status: { in: OPEN }, deletedAt: null } },
          select: { driverId: true, status: true, loadId: true, load: { select: { loadNumber: true } } }
        }),
        prisma.assignment.groupBy({ by: ["driverId"], where: { driverId: { in: ids }, status: "completed", load: { deletedAt: null } }, _count: { _all: true } })
      ])
    : [[], []];
  const fleetNeed = await fleetLicenseNeed(workspaceId);
  const rows = drivers.map((d) => {
    const mine = open.filter((a) => a.driverId === d.id);
    const cleared = withLicenseNeed(d, fleetNeed);
    return {
      id: d.id,
      name: d.name,
      code: d.code,
      phone: d.phone,
      email: d.email,
      cdlClass: d.cdlClass,
      cdlExpiry: d.cdlExpiry,
      medicalCardExpiry: d.medicalCardExpiry,
      /** The papers they need, resolved against the fleet's default; `licenseNeedOwn`: their own setting (null: the fleet's), for the edit form. */
      licenseNeed: cleared.licenseNeed,
      licenseNeedOwn: d.licenseNeed,
      hiredOn: d.hiredOn,
      mvrReviewedOn: d.mvrReviewedOn,
      clearinghouseQueriedOn: d.clearinghouseQueriedOn,
      blocker: driverBlocker(cleared),
      truck: d.assignedVehicle?.name ?? null,
      active: d.active,
      current: mine.filter((a) => a.status !== "draft").map((a) => ({ loadId: a.loadId, loadNumber: a.load.loadNumber, status: a.status })),
      delivered: delivered.find((x) => x.driverId === d.id)?._count._all ?? 0,
      truckId: d.assignedVehicleId,
      payArrangement: d.payArrangement,
      payKind: d.defaultPayKind,
      payRate: numOrNull(d.defaultPayRate),
      terminal: d.terminal,
      carrierMc: d.carrierMcNumber,
      carrierDot: d.carrierDotNumber,
      phoneUserId: d.phoneUserId,
      vetStatus: d.vetStatus,
      coiExpiresAt: d.coiExpiresAt,
      vetCheckedAt: d.vetCheckedAt,
      vetSafetyScore: d.vetSafetyScore,
      vetAuthorityActive: d.vetAuthorityActive,
      vetFlags: Array.isArray(d.vetFlags) ? (d.vetFlags as unknown[]).filter((f): f is string => typeof f === "string") : [],
      openLoadNumbers: mine.map((a) => a.load.loadNumber ?? "a load"),
      /** Drivers plan 4.1: what the edit form opens with, for someone who sees pay and for someone who does not. */
      fingerprint: { pay: driverFormFingerprint(d, true), noPay: driverFormFingerprint(d, false) }
    };
  });
  return { rows, total, page, pages, pageSize, sort, q, papers };
}
