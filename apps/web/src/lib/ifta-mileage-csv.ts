import { Prisma } from "@prisma/client";
import { toCsv } from "./csv";
import { isCanadian, JURISDICTION_CODES, stateCode } from "./fuel-normalize";
import { IMPORT_MAX_PROBLEMS, IMPORT_MAX_ROWS, type ProblemRow } from "./import-csv";
import { quarterOf } from "./ifta-return";
import { matchHeader, readDay } from "./load-import";
import { centralInstant } from "./zoned";

/**
 * A jurisdiction-miles file (IFTA review M1, Q2): the IFTA report every ELD exports, or a fleet's own trip sheets. One row per truck and jurisdiction, with the miles driven there; a row may
 * carry a day or a month, and the trip's odometers. Pure: what a file means; the server reads the trucks and writes the rows (server/partners/ifta-mileage-import.ts).
 *
 * Chris's answers (2026-12-07, Phase 4): a file with ANY row the desk cannot use (a truck it cannot find, a jurisdiction it does not know, miles that are not a number, a dated row outside the
 * quarter) is refused whole, with every problem line named, since partial miles would under-report a tax return. Blank, total and footer lines are skipped and counted, never refused (as the
 * rate file, Q3). Columns are matched by name and can be fixed in the preview. Loaded and empty miles are not read: imported miles are "not split".
 */
export type MilesFieldKey = "truck" | "vin" | "jurisdiction" | "miles" | "date" | "month" | "startOdometer" | "endOdometer";
export type MilesField = { key: MilesFieldKey; label: string; required: boolean; aliases: string[]; example: string; hint?: string };

export const MILES_FIELDS: readonly MilesField[] = [
  { key: "truck", label: "Truck", required: false, aliases: ["truck", "unit", "unitnumber", "unitno", "unitid", "vehicle", "vehiclename", "vehicleid", "vehiclenumber", "tractor", "truckid", "trucknumber", "equipment", "asset", "assetname"], example: "Unit 101", hint: "The truck's name on the desk. Or give the VIN below. An archived truck is found too." },
  { key: "vin", label: "VIN", required: false, aliases: ["vin", "vehiclevin", "vinnumber", "truckvin"], example: "1XKYD49X0MJ123456", hint: "Used first when it is given and matches a truck's VIN." },
  { key: "jurisdiction", label: "Jurisdiction", required: true, aliases: ["jurisdiction", "state", "st", "province", "stateprovince", "juris", "jur", "statecode"], example: "TX", hint: "A US state, DC or a Canadian province or territory: a code (TX) or a name (Texas)." },
  { key: "miles", label: "Miles", required: true, aliases: ["miles", "distance", "totalmiles", "distancemiles", "mi", "totaldistance", "milesdriven", "totalmi", "miledriven"], example: "642.5", hint: "All miles driven there, loaded and empty. Kept to a tenth (rounded half up)." },
  { key: "date", label: "Date", required: false, aliases: ["date", "tripdate", "day", "startdate", "entrydate", "tripstart", "begindate"], example: "2026-08-03", hint: "The trip's day, if the file has one. Every dated row must fall in the quarter." },
  { key: "month", label: "Month", required: false, aliases: ["month", "period", "monthyear", "yearmonth"], example: "2026-08", hint: "Used when a row has no date. A row with neither is a quarter total (no trip dates)." },
  { key: "startOdometer", label: "Start odometer", required: false, aliases: ["startodometer", "odometerstart", "beginodometer", "beginningodometer", "startodo", "odostart", "odometerbegin", "startingodometer"], example: "120400.0" },
  { key: "endOdometer", label: "End odometer", required: false, aliases: ["endodometer", "odometerend", "endingodometer", "endodo", "odoend", "finalodometer"], example: "121042.5" }
];
export const MILES_FIELD_OF: Readonly<Record<MilesFieldKey, MilesField>> = Object.fromEntries(MILES_FIELDS.map((f) => [f.key, f])) as Record<MilesFieldKey, MilesField>;

export type MilesMap = Record<MilesFieldKey, number | null>;
export const emptyMilesMap = (): MilesMap => Object.fromEntries(MILES_FIELDS.map((f) => [f.key, null])) as MilesMap;
export const autoMilesMap = (header: readonly string[]): MilesMap => matchHeader(header, MILES_FIELDS);

/** A map that is safe to use against this header: indexes inside the file, no column used twice (the later field loses it). */
export function cleanMilesMap(map: Partial<Record<MilesFieldKey, number | null>>, width: number): MilesMap {
  const out = emptyMilesMap();
  const used = new Set<number>();
  for (const f of MILES_FIELDS) {
    const v = map[f.key];
    if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < width && !used.has(v)) {
      out[f.key] = v;
      used.add(v);
    }
  }
  return out;
}

/** The fields still needed: the jurisdiction, the miles, and a truck or a VIN. */
export function missingMilesFields(map: MilesMap): Array<{ key: MilesFieldKey; label: string }> {
  const out = MILES_FIELDS.filter((f) => f.required && map[f.key] == null).map((f) => ({ key: f.key, label: f.label }));
  if (map.truck == null && map.vin == null) out.unshift({ key: "truck", label: "Truck or VIN" });
  return out;
}

export function milesImportTemplate(): string {
  return toCsv(
    ["Truck", "Jurisdiction", "Miles", "Date", "Start odometer", "End odometer"],
    [
      ["Unit 101", "TX", "642.5", "2026-08-03", "120400.0", "121042.5"],
      ["Unit 101", "OK", "318.0", "2026-08-04", "121042.5", "121360.5"],
      ["Unit 102", "AR", "1204.0", "", "", ""]
    ]
  );
}

/** Past this a row's miles are a typo, not a quarter in one jurisdiction. */
export const MAX_ROW_MILES = 100_000;

export type MilesTruck = { id: string; name: string | null; vin: string | null };
export type MilesRow = {
  line: number;
  vehicleId: string;
  truckName: string | null;
  jurisdiction: string;
  /** Rounded to a tenth, half up, as kept. */
  miles: string;
  /** The row's day or month in the workspace's calendar, `to` exclusive; null for a quarter total (no trip dates). */
  span: { from: Date; to: Date; kind: "day" | "month" } | null;
  startOdometer: string | null;
  endOdometer: string | null;
};

export type MilesCheck = {
  /** Rows that are not blank. */
  total: number;
  rows: MilesRow[];
  /** Total, subtotal and footer lines, and lines with no truck and no jurisdiction: skipped, counted, never refused. */
  skipped: number;
  problems: ProblemRow[];
  problemCount: number;
  tooMany: boolean;
  /** Rows the same as an earlier row of the file (truck, jurisdiction, day or month, miles, odometers): kept, and said, since they may count miles twice. */
  repeats: number[];
  /** The miles column's header says kilometres: the whole file is refused. */
  kilometres: boolean;
  summary: { trucks: number; jurisdictions: number; miles: string; canadaMiles: string; dated: number; undated: number };
};

const cell = (row: string[], at: number | null) => (at == null ? "" : (row[at] ?? "").trim());
const squash = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
const vinKey = (s: string) => s.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
const TOTAL_LINE = /^(grand\s+)?(sub)?totals?\b|^sum\b|^all\s+(jurisdictions|states|trucks|units)\b/i;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** A decimal as written ("1,204.5", "642"): exact, never through a float. Null when blank, "bad" when it is not a plain number. */
export function readMiles(raw: string): Prisma.Decimal | null | "bad" {
  const t = raw.trim().replace(/,/g, "");
  if (t === "") return null;
  if (!/^-?(\d+(\.\d*)?|\.\d+)$/.test(t)) return "bad";
  return new Prisma.Decimal(t);
}

/** A month as written: "2026-08", "2026/08", "08/2026", "8-2026", "Aug 2026", "August 2026". [year, month0] or "bad". */
export function readMonth(raw: string): [number, number] | null | "bad" {
  const t = raw.trim();
  if (t === "") return null;
  let y: number | null = null;
  let m: number | null = null;
  const ym = /^(\d{4})[-/](\d{1,2})$/.exec(t);
  const my = /^(\d{1,2})[-/](\d{4})$/.exec(t);
  const named = /^([A-Za-z]{3,9})\.?\s+(\d{4})$/.exec(t);
  if (ym) [y, m] = [Number(ym[1]), Number(ym[2]) - 1];
  else if (my) [y, m] = [Number(my[2]), Number(my[1]) - 1];
  else if (named) {
    // "Aug", "Sept", "August": the start of a month's name, three letters at least.
    const word = named[1]!.toLowerCase();
    const at = MONTHS.findIndex((name) => name.startsWith(word));
    if (at >= 0) [y, m] = [Number(named[2]), at];
  }
  if (y == null || m == null || m < 0 || m > 11 || y < 1990 || y > 2100) return "bad";
  return [y, m];
}

export function checkMilesRows(table: string[][], map: MilesMap, ctx: { trucks: readonly MilesTruck[]; quarter: string; zone: string }): MilesCheck {
  const body = table.slice(1);
  const header = table[0] ?? [];
  const out: MilesCheck = {
    total: 0,
    rows: [],
    skipped: 0,
    problems: [],
    problemCount: 0,
    tooMany: body.length > IMPORT_MAX_ROWS + 1000,
    repeats: [],
    kilometres: map.miles != null && /\bkms?\b|kilomet/i.test(header[map.miles] ?? ""),
    summary: { trucks: 0, jurisdictions: 0, miles: "0.0", canadaMiles: "0.0", dated: 0, undated: 0 }
  };
  if (out.tooMany || out.kilometres) return out;

  // Trucks by name (two of one name cannot be told apart by name) and by VIN, archived ones included.
  const byName = new Map<string, MilesTruck[]>();
  const byVin = new Map<string, MilesTruck>();
  for (const t of ctx.trucks) {
    if (t.name) byName.set(squash(t.name), [...(byName.get(squash(t.name)) ?? []), t]);
    if (t.vin && vinKey(t.vin) !== "") byVin.set(vinKey(t.vin), t);
  }
  const seen = new Map<string, number>();
  const trucks = new Set<string>();
  const places = new Set<string>();
  let miles = new Prisma.Decimal(0);
  let canada = new Prisma.Decimal(0);

  body.forEach((row, i) => {
    if (row.every((c) => c.trim() === "")) return;
    const line = i + 2;
    const truckCell = cell(row, map.truck);
    const vinCell = cell(row, map.vin);
    const placeCell = cell(row, map.jurisdiction);
    // A total, subtotal or footer line, or one with nothing to say whose miles these are: skipped and counted.
    if ([truckCell, vinCell, placeCell, cell(row, 0)].some((c) => TOTAL_LINE.test(c)) || (truckCell === "" && vinCell === "" && placeCell === "")) {
      out.skipped += 1;
      return;
    }
    out.total += 1;
    const errors: string[] = [];

    let truck: MilesTruck | null = null;
    const vinHit = vinCell !== "" ? byVin.get(vinKey(vinCell)) : undefined;
    if (vinHit) truck = vinHit;
    else if (truckCell !== "") {
      const named = byName.get(squash(truckCell)) ?? [];
      if (named.length === 1) truck = named[0]!;
      else if (named.length > 1) errors.push(`${named.length} trucks are named "${truckCell}": give the VIN to say which.`);
      else errors.push(vinCell !== "" ? `No truck has the VIN ${vinCell} or the name "${truckCell}".` : `No truck named "${truckCell}" on the desk.`);
    } else if (vinCell !== "") errors.push(`No truck has the VIN ${vinCell}.`);
    else errors.push("No truck: give the truck's name or its VIN.");

    const place = placeCell === "" ? null : stateCode(placeCell);
    if (placeCell === "") errors.push("No jurisdiction.");
    else if (place == null || !JURISDICTION_CODES.includes(place)) errors.push(`"${placeCell}" is not a US state, DC, or a Canadian province or territory.`);

    const m = readMiles(cell(row, map.miles));
    if (m == null) errors.push("No miles.");
    else if (m === "bad") errors.push(`"${cell(row, map.miles)}" is not a number of miles.`);
    else if (m.isNegative()) errors.push("Miles cannot be below zero.");
    else if (m.gt(MAX_ROW_MILES)) errors.push(`${m.toFixed(1)} miles in one row is past ${MAX_ROW_MILES.toLocaleString("en-US")}: a typo?`);

    // The row's day or month, in the fleet's calendar, inside the quarter.
    let span: MilesRow["span"] = null;
    const dayCell = cell(row, map.date);
    const monthCell = cell(row, map.month);
    if (dayCell !== "") {
      const d = readDay(dayCell);
      if (d === "bad" || d == null) errors.push(`"${dayCell}" is not a date (2026-08-03 or 8/3/2026).`);
      else {
        const [y, mo, dd] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
        span = { from: new Date(centralInstant(y, mo, dd, 0, 0, ctx.zone)), to: new Date(centralInstant(y, mo, dd + 1, 0, 0, ctx.zone)), kind: "day" };
      }
    } else if (monthCell !== "") {
      const mm = readMonth(monthCell);
      if (mm === "bad" || mm == null) errors.push(`"${monthCell}" is not a month (2026-08 or Aug 2026).`);
      else span = { from: new Date(centralInstant(mm[0], mm[1], 1, 0, 0, ctx.zone)), to: new Date(centralInstant(mm[0], mm[1] + 1, 1, 0, 0, ctx.zone)), kind: "month" };
    }
    if (span && quarterOf(span.from, ctx.zone) !== ctx.quarter) errors.push(`${span.kind === "day" ? dayCell : monthCell} is not in ${ctx.quarter}.`);

    // Odometers: both or neither, and the end at or past the start.
    const so = readMiles(cell(row, map.startOdometer));
    const eo = readMiles(cell(row, map.endOdometer));
    if (so === "bad" || (so != null && so.isNegative())) errors.push(`"${cell(row, map.startOdometer)}" is not an odometer reading.`);
    if (eo === "bad" || (eo != null && eo.isNegative())) errors.push(`"${cell(row, map.endOdometer)}" is not an odometer reading.`);
    if ((so == null) !== (eo == null) && so !== "bad" && eo !== "bad") errors.push("Give both odometers or neither.");
    if (so instanceof Prisma.Decimal && eo instanceof Prisma.Decimal && eo.lt(so)) errors.push("The end odometer is before the start.");

    if (errors.length > 0 || truck == null || place == null || !(m instanceof Prisma.Decimal)) {
      out.problemCount += 1;
      if (out.problems.length < IMPORT_MAX_PROBLEMS) out.problems.push({ line, errors, cells: row });
      return;
    }
    const kept = m.toDecimalPlaces(1, Prisma.Decimal.ROUND_HALF_UP);
    const odo = (v: Prisma.Decimal | null | "bad") => (v instanceof Prisma.Decimal ? v.toDecimalPlaces(1, Prisma.Decimal.ROUND_HALF_UP).toFixed(1) : null);
    const r: MilesRow = { line, vehicleId: truck.id, truckName: truck.name, jurisdiction: place, miles: kept.toFixed(1), span, startOdometer: odo(so), endOdometer: odo(eo) };
    const key = [r.vehicleId, r.jurisdiction, r.span?.from.getTime() ?? "", r.span?.kind ?? "", r.miles, r.startOdometer ?? "", r.endOdometer ?? ""].join("|");
    if (seen.has(key)) out.repeats.push(line);
    else seen.set(key, line);
    out.rows.push(r);
    trucks.add(r.vehicleId);
    places.add(r.jurisdiction);
    if (isCanadian(r.jurisdiction)) canada = canada.plus(kept);
    else miles = miles.plus(kept);
    if (span) out.summary.dated += 1;
    else out.summary.undated += 1;
  });
  out.summary.trucks = trucks.size;
  out.summary.jurisdictions = places.size;
  out.summary.miles = miles.toFixed(1);
  out.summary.canadaMiles = canada.toFixed(1);
  return out;
}
