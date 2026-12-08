import { terminalChoiceError } from "./scope";
import { toCsv } from "./csv";
import { validateDriver, validateTruck, type DriverValues, type TruckSpecs, type TruckValues } from "./fleet-forms";
import { validateTrailer, type TrailerNumbers, type TrailerValues } from "./trailer-forms";

/**
 * Bulk import of trucks and drivers from a spreadsheet saved as CSV. A fleet of thousands is not typed in by hand, so a file is read, each row is checked with the
 * same rules as the Add truck / Add driver forms (validateTruck, validateDriver), a copy of a name already in use or earlier in the file is refused, and the rows
 * that pass are the ones imported. Pure: the server reads and writes the database (server/tl/import.ts); this decides what a file means.
 */
export type ImportKind = "trucks" | "drivers" | "trailers";
/** A file is read whole in one request; this is far more than any fleet and keeps one upload bounded. */
export const IMPORT_MAX_ROWS = 20_000;
/** Problem rows sent back for the screen to page through. The count is always exact; the list stops here. */
export const IMPORT_MAX_PROBLEMS = 5_000;

// ── Reading the file ───────────────────────────────────────────────────────────────────────────

/** CSV text as rows of cells (RFC 4180): a quoted cell may hold commas, doubled quotes and line breaks; a byte order mark and CRLF or LF line ends are fine. */
export function parseCsv(text: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");

type Column<K extends string> = { key: K; label: string; aliases: string[]; example: string };

const TRUCK_COLUMNS: Array<Column<keyof TruckValues>> = [
  { key: "name", label: "Name", aliases: ["name", "truck", "truckname", "unit", "unitnumber", "unitno", "truckid"], example: "Unit 104" },
  { key: "type", label: "Type", aliases: ["type", "trucktype", "equipment"], example: "heavy_duty" },
  { key: "make", label: "Make", aliases: ["make"], example: "Freightliner" },
  { key: "model", label: "Model", aliases: ["model"], example: "Cascadia" },
  { key: "year", label: "Year", aliases: ["year", "modelyear"], example: "2022" },
  { key: "mpg", label: "Miles per gallon", aliases: ["mpg", "milespergallon"], example: "6.8" },
  { key: "fuelType", label: "Fuel", aliases: ["fuel", "fueltype"], example: "diesel" },
  { key: "homeBaseAddress", label: "Home base", aliases: ["homebase", "homebaseaddress", "home", "base", "domicileaddress"], example: "Dallas, TX" },
  { key: "terminal", label: "Terminal", aliases: ["terminal", "yard", "branch", "region", "domicile"], example: "Dallas" },
  { key: "payloadLbs", label: "Payload (lb)", aliases: ["payload", "payloadlb", "payloadlbs", "maxpayload"], example: "44000" },
  { key: "maxLengthFt", label: "Cargo length (ft)", aliases: ["cargolength", "cargolengthft", "lengthft", "length"], example: "53" },
  { key: "maxWidthFt", label: "Cargo width (ft)", aliases: ["cargowidth", "cargowidthft", "widthft", "width"], example: "8.5" },
  { key: "maxHeightIn", label: "Cargo height (in)", aliases: ["cargoheight", "cargoheightin", "heightin", "height"], example: "162" },
  { key: "tankGallons", label: "Fuel tanks (gal)", aliases: ["fueltanks", "fueltanksgal", "tankcapacity", "tankgallons", "tanksize", "fuelcapacity", "tanks"], example: "240" },
  { key: "hasLiftgate", label: "Liftgate", aliases: ["liftgate", "hasliftgate"], example: "no" },
  { key: "hasRamp", label: "Ramp", aliases: ["ramp", "hasramp"], example: "no" },
  { key: "hasPalletJack", label: "Pallet jack", aliases: ["palletjack", "haspalletjack"], example: "no" },
  { key: "vin", label: "VIN", aliases: ["vin", "vinnumber", "serialnumber", "vehicleidentificationnumber"], example: "1FUJGLDR5CLBP8834" }
];

/** "Truck" in a driver file is the truck they drive, by name; every other column is a driver form field of the same name. */
type DriverColumnKey = Exclude<keyof DriverValues, "assignedVehicleId"> | "truck" | "payrollId";
const DRIVER_COLUMNS: Array<Column<DriverColumnKey>> = [
  { key: "name", label: "Name", aliases: ["name", "driver", "drivername", "fullname"], example: "Alex Rivera" },
  { key: "phone", label: "Phone", aliases: ["phone", "mobile", "cell", "phonenumber"], example: "(214) 555-0142" },
  { key: "email", label: "Email", aliases: ["email", "emailaddress"], example: "alex@example.com" },
  { key: "cdlClass", label: "CDL class", aliases: ["cdlclass", "cdl", "class"], example: "A" },
  { key: "cdlExpiry", label: "CDL good through", aliases: ["cdlgoodthrough", "cdlexpiry", "cdlexpires", "cdlexpiration", "cdlexp"], example: "2027-03-31" },
  { key: "medicalCardExpiry", label: "Medical card good through", aliases: ["medicalcardgoodthrough", "medicalcardexpiry", "medicalexpiry", "medicalexpires", "medical", "medicalcard", "dotmedical"], example: "2027-06-30" },
  // Drivers plan 2.1: which papers they need (blank = the fleet default), and 2.3: the qualification dates.
  { key: "licenseNeed", label: "Papers needed", aliases: ["papersneeded", "licenseneeded", "licenseneed", "papers", "licensetype"], example: "cdl" },
  { key: "hiredOn", label: "Hired", aliases: ["hired", "hiredon", "hiredate", "dateofhire", "startdate"], example: "2024-02-12" },
  { key: "mvrReviewedOn", label: "Last MVR review", aliases: ["lastmvrreview", "mvrreviewed", "mvrreviewedon", "mvr", "mvrdate"], example: "2026-02-10" },
  { key: "clearinghouseQueriedOn", label: "Last Clearinghouse query", aliases: ["lastclearinghousequery", "clearinghousequeried", "clearinghouse", "clearinghousedate"], example: "2026-02-10" },
  { key: "truck", label: "Truck", aliases: ["truck", "assignedtruck", "drives", "unit", "unitnumber"], example: "Unit 104" },
  { key: "payKind", label: "Usual pay", aliases: ["usualpay", "paykind", "paytype", "pay"], example: "cpm" },
  { key: "payRate", label: "Rate", aliases: ["rate", "payrate"], example: "0.55" },
  { key: "terminal", label: "Terminal", aliases: ["terminal", "yard", "branch", "region", "domicile"], example: "Dallas" },
  // How they are paid decides W-2 or 1099 (Payroll plan Phase 2). Read loosely: employee / W-2 is a company driver, 1099 / owner-operator a contractor.
  { key: "payArrangement", label: "Pay arrangement", aliases: ["payarrangement", "arrangement", "workertype", "classification", "employment", "w2or1099"], example: "company" },
  // The payroll company's id for them: the billing office's to set, so a row with one is taken only from someone who can pay drivers. Blank in the template.
  { key: "payrollId", label: "Payroll id", aliases: ["payrollid", "payrollemployeeid", "employeeid", "workerid", "payrollnumber"], example: "" }
];

/** "CDL", "medical only", "none" and the like, as the form's cdl | medical | none; anything else is kept so the form's rule names it. */
export function asLicenseNeed(cell: string): string {
  const k = cell.trim().toLowerCase().replace(/[\s_&+-]+/g, "");
  if (k === "") return "";
  if (["cdl", "cdlandmedical", "cdlandmedicalcard", "cdlmedical", "both"].includes(k)) return "cdl";
  if (["medical", "medicalonly", "medicalcard", "medicalcardonly", "dotmedical"].includes(k)) return "medical";
  if (["none", "neither", "no", "noncdl", "notneeded", "nocmv"].includes(k)) return "none";
  return cell.trim();
}

/** "employee", "W-2", "1099", "owner operator" and the like, as the form's company | contractor; anything else is kept so the form's rule names it. */
export function asPayArrangement(cell: string): string {
  const k = cell.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (k === "") return "";
  if (["company", "companydriver", "employee", "w2", "w-2"].includes(k)) return "company";
  if (["contractor", "independentcontractor", "1099", "ownerop", "owneroperator", "leased", "leasedon"].includes(k)) return "contractor";
  return cell.trim();
}

const TRAILER_COLUMNS: Array<Column<keyof TrailerValues>> = [
  { key: "number", label: "Number", aliases: ["number", "trailer", "trailernumber", "unit", "unitnumber", "trailerid", "name"], example: "T-2041" },
  { key: "type", label: "Type", aliases: ["type", "trailertype", "equipment"], example: "dry_van" },
  { key: "year", label: "Year", aliases: ["year", "modelyear", "traileryear"], example: "2022" },
  { key: "plate", label: "Plate", aliases: ["plate", "platenumber", "license", "licenseplate"], example: "ABC1234" },
  { key: "plateState", label: "Plate state", aliases: ["platestate", "state"], example: "TX" },
  { key: "vin", label: "VIN", aliases: ["vin"], example: "1HGBH41JXMN109186" },
  { key: "ownership", label: "Ownership", aliases: ["ownership", "owner", "owned"], example: "owned" },
  { key: "lengthFt", label: "Length (ft)", aliases: ["length", "lengthft"], example: "53" },
  { key: "widthIn", label: "Width (in)", aliases: ["width", "widthin"], example: "102" },
  { key: "tareLbs", label: "Empty weight (lb)", aliases: ["tare", "tarelbs", "emptyweight", "emptyweightlb"], example: "14500" },
  { key: "maxPayloadLbs", label: "Payload (lb)", aliases: ["payload", "payloadlb", "payloadlbs", "maxpayload", "maxpayloadlbs"], example: "45000" },
  { key: "axles", label: "Axles", aliases: ["axles"], example: "2" },
  { key: "hasLiftgate", label: "Liftgate", aliases: ["liftgate", "hasliftgate"], example: "no" },
  { key: "hasETrack", label: "E-track", aliases: ["etrack", "hasetrack"], example: "yes" },
  { key: "status", label: "Status", aliases: ["status"], example: "available" },
  { key: "terminal", label: "Terminal", aliases: ["terminal", "yard", "branch", "region", "domicile"], example: "Dallas" },
  { key: "location", label: "Location", aliases: ["location", "currentlocation"], example: "Dallas yard, door 14" },
  { key: "registrationExpiry", label: "Registration good through", aliases: ["registrationgoodthrough", "registrationexpiry", "registration", "regexpiry", "registrationexpires"], example: "2027-03-31" },
  { key: "inspectionExpiry", label: "Inspection good through", aliases: ["inspectiongoodthrough", "inspectionexpiry", "inspection", "annualinspection", "inspectionexpires"], example: "2027-06-30" },
  { key: "notes", label: "Notes", aliases: ["notes", "note", "comments"], example: "" }
];

const COLUMNS = { trucks: TRUCK_COLUMNS, drivers: DRIVER_COLUMNS, trailers: TRAILER_COLUMNS } as const;
const REQUIRED = { trucks: ["name"], drivers: ["name"], trailers: ["number"] } as const;

/** A file with a header row and one example row, for a person to fill in. */
export function importTemplate(kind: ImportKind): string {
  const cols = COLUMNS[kind];
  return toCsv(cols.map((c) => c.label), [cols.map((c) => c.example)]);
}

export type HeaderReading = {
  /** Each file column that means something, and what it is read as. */
  matched: Array<{ column: string; field: string }>;
  /** File columns nothing is read from. */
  unknown: string[];
  /** Required columns the file lacks. */
  missing: string[];
  /** Column index in the file for each field key. */
  index: Record<string, number>;
};

export function readHeader(kind: ImportKind, header: string[]): HeaderReading {
  const index: Record<string, number> = {};
  const matched: HeaderReading["matched"] = [];
  const unknown: string[] = [];
  header.forEach((h, i) => {
    const n = norm(h);
    if (n === "") return;
    const col = COLUMNS[kind].find((c) => c.aliases.includes(n) && index[c.key] === undefined);
    if (col) {
      index[col.key] = i;
      matched.push({ column: h.trim(), field: col.label });
    } else unknown.push(h.trim());
  });
  const missing = REQUIRED[kind].filter((k) => index[k] === undefined).map((k) => COLUMNS[kind].find((c) => c.key === k)!.label);
  return { matched, unknown, missing, index };
}

// ── Reading a cell ─────────────────────────────────────────────────────────────────────────────

const YES = new Set(["yes", "y", "true", "1", "x", "t"]);
const asYes = (v: string) => (YES.has(v.trim().toLowerCase()) ? "yes" : "");

/** A date as typed in a spreadsheet ("3/31/2027", "2027-03-31") as the "2027-03-31" the forms take; anything else is left for the form's own check to refuse. */
export function asYmd(v: string): string {
  const t = v.trim();
  const us = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(t);
  if (us) return `${us[3]}-${us[1]!.padStart(2, "0")}-${us[2]!.padStart(2, "0")}`;
  return t;
}

const digits = (v: string) => v.replace(/\D/g, "");

// ── Checking the rows ──────────────────────────────────────────────────────────────────────────

export type ProblemRow = { line: number; errors: string[]; cells: string[] };
export type ImportCheck<T> = {
  header: HeaderReading;
  /** Rows with something in them (blank lines are not counted). */
  total: number;
  good: Array<{ line: number; item: T }>;
  /** Up to IMPORT_MAX_PROBLEMS of them; `problemCount` is the whole number. */
  problems: ProblemRow[];
  problemCount: number;
  tooMany: boolean;
};

export type TruckImport = { values: TruckValues; mpg: number | null; specs: TruckSpecs };
export type DriverImport = { values: DriverValues; cdlExpiry: Date | null; medicalCardExpiry: Date | null; payRate: number | null; hiredOn: Date | null; mvrReviewedOn: Date | null; clearinghouseQueriedOn: Date | null; payrollEmployeeId: string };

const cellAt = (cells: string[], header: HeaderReading, key: string) => {
  const i = header.index[key];
  return i === undefined ? "" : (cells[i] ?? "").trim();
};

function emptyCheck<T>(header: HeaderReading, tooMany = false): ImportCheck<T> {
  return { header, total: 0, good: [], problems: [], problemCount: 0, tooMany };
}

function walk<T>(kind: ImportKind, table: string[][], row: (cells: string[], header: HeaderReading, line: number) => { item?: T; errors?: string[] }): ImportCheck<T> {
  const header = readHeader(kind, table[0] ?? []);
  if (header.missing.length > 0) return emptyCheck(header);
  const out = emptyCheck<T>(header);
  const body = table.slice(1);
  if (body.length > IMPORT_MAX_ROWS + 1000) return emptyCheck(header, true);
  body.forEach((cells, i) => {
    if (cells.every((c) => c.trim() === "")) return;
    out.total += 1;
    const line = i + 2; // the file's own line number, header on line 1
    const r = row(cells, header, line);
    if (r.errors && r.errors.length > 0) {
      out.problemCount += 1;
      if (out.problems.length < IMPORT_MAX_PROBLEMS) out.problems.push({ line, errors: r.errors, cells });
    } else if (r.item !== undefined) out.good.push({ line, item: r.item });
  });
  if (out.total > IMPORT_MAX_ROWS) return emptyCheck(header, true);
  return out;
}

/** "Column: what is wrong"; a message that already starts with the column's name (the form says "Miles per gallon between 2 and 40.") is not given it twice. */
const messages = (errors: Partial<Record<string, string>>, label: (k: string) => string) =>
  Object.entries(errors).map(([k, m]) => (m!.toLowerCase().startsWith(label(k).toLowerCase()) ? m! : `${label(k)}: ${m}`));
const labelOf = (kind: ImportKind) => (k: string) => COLUMNS[kind].find((c) => c.key === k)?.label ?? k;

/**
 * Trucks. `existingNames` are the names of trucks already in service (lower case): a truck with one of them, or with a name an earlier row of the file has,
 * is refused, as the Add truck form refuses it.
 */
/**
 * Trucks. `knownTerminals` (lower case), when given, are the terminals on the fleet's list: a truck named at one that is not on it is reported, never silently added (Trucks plan Q1, as for
 * drivers). `reach.terminals` (Trucks plan 1.2): for someone limited to some terminals, a row must name one of theirs; null: no limit.
 */
/** `existingVins` (Trucks plan 4.1): the VINs already on the desk's trucks, archived ones too, upper case: a row with one of them is left out without saying which truck holds it. */
export function checkTruckRows(table: string[][], existingNames: ReadonlySet<string>, knownTerminals: ReadonlySet<string> | null = null, reach: { terminals?: readonly string[] | null } = {}, existingVins: ReadonlySet<string> = new Set()): ImportCheck<TruckImport> {
  const seen = new Map<string, number>();
  const seenVins = new Map<string, number>();
  return walk<TruckImport>("trucks", table, (cells, header, line) => {
    const raw: Record<string, string> = {};
    for (const c of TRUCK_COLUMNS) raw[c.key] = cellAt(cells, header, c.key);
    for (const k of ["hasLiftgate", "hasRamp", "hasPalletJack"]) raw[k] = asYes(raw[k]!);
    const check = validateTruck(raw);
    if (!check.ok) return { errors: messages(check.errors, labelOf("trucks")) };
    const terminal = check.value.terminal.replace(/\s+/g, " ").trim();
    if (knownTerminals && terminal && !knownTerminals.has(terminal.toLowerCase())) return { errors: [`Terminal: ${terminal} is not on the terminal list. An admin adds it in Settings, Terminals, then load the file again.`] };
    const outside = reach.terminals != null ? terminalChoiceError(reach.terminals, terminal) : null;
    if (outside) return { errors: [`Terminal: ${outside}`] };
    const key = check.value.name.toLowerCase();
    if (existingNames.has(key)) return { errors: [`Name: A truck named ${check.value.name} is already in service.`] };
    const first = seen.get(key);
    if (first !== undefined) return { errors: [`Name: ${check.value.name} is also on line ${first} of this file.`] };
    const vin = check.value.vin;
    if (vin && existingVins.has(vin)) return { errors: ["VIN: That VIN is already on another truck on this desk."] };
    const firstVin = vin ? seenVins.get(vin) : undefined;
    if (firstVin !== undefined) return { errors: [`VIN: ${vin} is also on line ${firstVin} of this file.`] };
    seen.set(key, line);
    if (vin) seenVins.set(vin, line);
    return { item: { values: check.value, mpg: check.mpg, specs: check.specs } };
  });
}

/**
 * Drivers. `truckIdByName` maps a truck's name (lower case) to its id, for the Truck column. `existingKeys` are the drivers already there as `driverKey`s: the same
 * name and phone is the same person, so a file loaded twice does not double the roster (two drivers with one name and different phones are two people). When either side has
 * no phone, one name is reported too (Drivers plan, also seen): with nothing to tell them apart, the row could be the driver already there.
 */
export const driverKey = (name: string, phone: string) => `${name.trim().replace(/\s+/g, " ").toLowerCase()}|${digits(phone)}`;

/** `knownTerminals` (lower case), when given, are the terminals on the fleet's list: a driver named at one that is not on it is reported, never silently added (an admin adds terminals in Settings). */
/**
 * `reach` (Drivers plan 3.1): for someone limited to some terminals, `terminals` are theirs (a row must name one of them) and `trucksElsewhere` the names (lower case) of trucks based
 * outside them, which `truckIdByName` leaves out; null `terminals`: no limit.
 */
export function checkDriverRows(table: string[][], truckIdByName: ReadonlyMap<string, string>, existingKeys: ReadonlySet<string>, knownTerminals: ReadonlySet<string> | null = null, payroll: { existingIds?: ReadonlySet<string>; canSet?: boolean } = {}, reach: { terminals?: readonly string[] | null; trucksElsewhere?: ReadonlySet<string> } = {}): ImportCheck<DriverImport & { truckId: string }> {
  const seen = new Map<string, number>();
  const seenIds = new Map<string, number>();
  // By name: whether a driver of that name is on file with a phone, and without one.
  const nameOf = (key: string) => key.slice(0, key.lastIndexOf("|"));
  const onFile = new Map<string, { phone: boolean; noPhone: boolean }>();
  for (const k of existingKeys) {
    const n = nameOf(k);
    const had = onFile.get(n) ?? { phone: false, noPhone: false };
    onFile.set(n, k.endsWith("|") ? { ...had, noPhone: true } : { ...had, phone: true });
  }
  const seenNames = new Map<string, { line: number; phone: boolean }[]>();
  return walk<DriverImport & { truckId: string }>("drivers", table, (cells, header, line) => {
    const raw: Record<string, string> = {};
    for (const c of DRIVER_COLUMNS) raw[c.key] = cellAt(cells, header, c.key);
    raw.cdlExpiry = asYmd(raw.cdlExpiry!);
    raw.medicalCardExpiry = asYmd(raw.medicalCardExpiry!);
    raw.licenseNeed = asLicenseNeed(raw.licenseNeed ?? "");
    for (const k of ["hiredOn", "mvrReviewedOn", "clearinghouseQueriedOn"] as const) raw[k] = asYmd(raw[k] ?? "");
    const truckName = raw.truck!;
    delete raw.truck;
    const payrollId = (raw.payrollId ?? "").trim();
    delete raw.payrollId;
    raw.payArrangement = asPayArrangement(raw.payArrangement ?? "");
    const truckId = truckName ? (truckIdByName.get(truckName.toLowerCase()) ?? null) : "";
    const check = validateDriver({ ...raw, assignedVehicleId: truckId ?? "" });
    const errors = check.ok ? [] : messages(check.errors, labelOf("drivers"));
    if (payrollId) {
      if (!payroll.canSet) errors.push("Payroll id: only Accounting or Admin can set payroll ids. Leave the column blank, or ask them to import the file.");
      else if (payrollId.length > 60 || /\s/.test(payrollId)) errors.push("Payroll id: paste it exactly as the payroll company shows it, with no spaces (60 characters at most).");
      else if (payroll.existingIds?.has(payrollId)) errors.push(`Payroll id: ${payrollId} is already another driver's.`);
      else if (seenIds.has(payrollId)) errors.push(`Payroll id: ${payrollId} is also on line ${seenIds.get(payrollId)} of this file.`);
    }
    if (truckName && truckId === null) errors.push(reach.trucksElsewhere?.has(truckName.toLowerCase()) ? `Truck: ${truckName} is based outside the terminals you work.` : `Truck: No truck named ${truckName} is in service. Import the trucks first.`);
    const unlisted = check.ok && knownTerminals && check.value.terminal.trim() && !knownTerminals.has(check.value.terminal.replace(/\s+/g, " ").trim().toLowerCase());
    if (unlisted) errors.push(`Terminal: ${check.value.terminal.trim()} is not on the terminal list. An admin adds it in Settings, Terminals, then load the file again.`);
    const outside = check.ok && !unlisted && reach.terminals != null ? terminalChoiceError(reach.terminals, check.value.terminal.replace(/\s+/g, " ").trim()) : null;
    if (outside) errors.push(`Terminal: ${outside}`);
    if (!check.ok || errors.length > 0) return { errors };
    const key = driverKey(check.value.name, check.value.phone);
    if (existingKeys.has(key)) return { errors: [`Name: ${check.value.name}${check.value.phone ? ` with that phone` : ""} is already a driver.`] };
    const name = nameOf(key);
    const hasPhone = !key.endsWith("|");
    const same = onFile.get(name);
    if (same && (hasPhone ? same.noPhone : same.phone)) return { errors: [`Name: a driver named ${check.value.name} is already on file${hasPhone ? " with no phone" : ""}. With no phone on one of them the two cannot be told apart: add the phone to both, or leave this row out.`] };
    const first = seen.get(key);
    if (first !== undefined) return { errors: [`Name: ${check.value.name} is also on line ${first} of this file.`] };
    const twin = (seenNames.get(name) ?? []).find((o) => !o.phone || !hasPhone);
    if (twin) return { errors: [`Name: ${check.value.name} is also on line ${twin.line} of this file, and one of the two has no phone to tell them apart.`] };
    seen.set(key, line);
    seenNames.set(name, [...(seenNames.get(name) ?? []), { line, phone: hasPhone }]);
    if (payrollId) seenIds.set(payrollId, line);
    return { item: { values: check.value, cdlExpiry: check.cdlExpiry, medicalCardExpiry: check.medicalCardExpiry, payRate: check.payRate, hiredOn: check.hiredOn, mvrReviewedOn: check.mvrReviewedOn, clearinghouseQueriedOn: check.clearinghouseQueriedOn, truckId: truckId ?? "", payrollEmployeeId: payrollId } };
  });
}

export type TrailerImport = { values: TrailerValues; numbers: TrailerNumbers };

/** Trailers. `existingNumbers` are in-service trailer numbers (lower case); `existingVins` (Trailers Q7) are normalized VINs already on trucks or trailers (archived included). */
export function checkTrailerRows(table: string[][], existingNumbers: ReadonlySet<string>, knownTerminals: ReadonlySet<string> | null = null, reach: { terminals?: readonly string[] | null } = {}, existingVins: ReadonlySet<string> = new Set()): ImportCheck<TrailerImport> {
  const seen = new Map<string, number>();
  const seenVins = new Map<string, number>();
  return walk<TrailerImport>("trailers", table, (cells, header, line) => {
    const raw: Record<string, string> = {};
    for (const c of TRAILER_COLUMNS) raw[c.key] = cellAt(cells, header, c.key);
    for (const k of ["hasLiftgate", "hasETrack"]) raw[k] = asYes(raw[k]!);
    raw.registrationExpiry = asYmd(raw.registrationExpiry!);
    raw.inspectionExpiry = asYmd(raw.inspectionExpiry!);
    raw.ownership = raw.ownership!.toLowerCase().replace(/['\s]+s?$/, "") === "customer" ? "customer" : raw.ownership!.toLowerCase();
    raw.status = raw.status!.toLowerCase().replace(/\s+/g, "_");
    const check = validateTrailer(raw);
    if (!check.ok) return { errors: messages(check.errors, labelOf("trailers")) };
    const terminal = check.value.terminal.replace(/\s+/g, " ").trim();
    if (knownTerminals && terminal && !knownTerminals.has(terminal.toLowerCase())) return { errors: [`Terminal: ${terminal} is not on the terminal list. An admin adds it in Settings, Terminals, then load the file again.`] };
    const outside = reach.terminals != null ? terminalChoiceError(reach.terminals, terminal) : null;
    if (outside) return { errors: [`Terminal: ${outside}`] };
    const key = check.value.number.toLowerCase();
    if (existingNumbers.has(key)) return { errors: [`Number: A trailer numbered ${check.value.number} is already in service.`] };
    const first = seen.get(key);
    if (first !== undefined) return { errors: [`Number: ${check.value.number} is also on line ${first} of this file.`] };
    const vin = check.value.vin;
    if (vin && existingVins.has(vin)) return { errors: ["VIN: That VIN is already on another unit on this desk."] };
    const firstVin = vin ? seenVins.get(vin) : undefined;
    if (firstVin !== undefined) return { errors: [`VIN: ${vin} is also on line ${firstVin} of this file.`] };
    seen.set(key, line);
    if (vin) seenVins.set(vin, line);
    return { item: { values: check.value, numbers: check.numbers } };
  });
}

/** The problem rows as a CSV to fix and load again: the file's own cells with the reasons in front. */
export function problemsCsv(headers: string[], problems: ProblemRow[]): string {
  return toCsv(["Line", "What is wrong", ...headers], problems.map((p) => [p.line, p.errors.join(" "), ...p.cells]));
}
