import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { autoMilesMap, checkMilesRows, cleanMilesMap, missingMilesFields, type MilesCheck, type MilesFieldKey, type MilesMap } from "@/lib/ifta-mileage-csv";
import { IMPORT_MAX_ROWS, parseCsv, type ProblemRow } from "@/lib/import-csv";
import { isIftaQuarter } from "@/lib/ifta-rates-csv";
import { recordAudit } from "@/server/tl/audit";
import { lockWorkspace } from "@/server/tl/plan";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { workspaceTimezone } from "@/server/tl/zone";
import { filedRefusal, isQuarterFiled } from "./ifta-lock";

/**
 * A quarter's miles from a jurisdiction-miles file (IFTA review M1): for a desk whose ELD the desk does not read and whose loads are not routed. Kept in `ifta_mileage` as method "import",
 * source "csv", counted ELD first, then the file, then routed (lib/ifta-mileage.ts). lib/ifta-mileage-csv.ts says what a file means; this reads the trucks and writes.
 *
 * A file REPLACES the imported rows of the trucks it names for the quarter (like an ELD read); "Clear imported miles" removes all of a quarter's imported rows. Both run with the workspace
 * locked, refuse a filed quarter (asked again under the lock), and write one audit event. A file with any problem row is refused whole (Chris, Phase 4).
 */
export const MILES_IMPORT_SOURCE = "csv";
const CHUNK = 500;
const BAD_QUARTER = "That is not a quarter.";

export type MilesImportMap = Partial<Record<MilesFieldKey, number | null>>;

async function read(text: string, mapping: MilesImportMap | null, quarter: string, workspaceId: string): Promise<{ ok: false; error: string } | { ok: true; table: string[][]; map: MilesMap; check: MilesCheck | null }> {
  if (typeof text !== "string") return { ok: false, error: "That is not a file the desk can read." };
  const table = parseCsv(text);
  if (table.length === 0 || (table[0] ?? []).every((c) => c.trim() === "")) return { ok: false, error: "That file is empty. It needs a header row and one row per truck and jurisdiction." };
  const header = table[0]!;
  const map = mapping ? cleanMilesMap(mapping, header.length) : autoMilesMap(header);
  if (missingMilesFields(map).length > 0) return { ok: true, table, map, check: null };
  const [trucks, zone] = await Promise.all([prisma.vehicle.findMany({ where: { workspaceId }, select: { id: true, name: true, vin: true } }), workspaceTimezone(workspaceId)]);
  return { ok: true, table, map, check: checkMilesRows(table, map, { trucks, quarter, zone }) };
}

/** Why a checked file cannot be imported, or null when it can. */
function refusal(c: MilesCheck): string | null {
  if (c.tooMany) return `That file has more than ${IMPORT_MAX_ROWS.toLocaleString("en-US")} rows. Split it and load the parts one at a time.`;
  if (c.kilometres) return "The miles column is in kilometres. The desk keeps miles: export the report in miles.";
  if (c.problemCount > 0) return `${c.problemCount.toLocaleString("en-US")} ${c.problemCount === 1 ? "row" : "rows"} cannot be used, so nothing is imported: a return from part of a file would leave miles out. Fix ${c.problemCount === 1 ? "it" : "them"} and load the file again.`;
  if (c.rows.length === 0) return "That file has no miles in it.";
  return null;
}

export type MilesImportPreview =
  | { ok: false; error: string }
  | {
      ok: true;
      fileHeader: string[];
      firstRow: string[];
      map: MilesMap;
      missing: Array<{ key: MilesFieldKey; label: string }>;
      /** Why it cannot be imported as it stands (null when it can). */
      blocked: string | null;
      total: number;
      skipped: number;
      problemCount: number;
      problems: ProblemRow[];
      repeats: number[];
      summary: MilesCheck["summary"];
      /** The trucks the file names, by name, with the imported rows each has now (replaced on import) and whether an ELD read already covers it (the ELD's miles still count, not the file's). */
      trucks: Array<{ name: string; replacing: number; eld: boolean }>;
      sample: Array<{ line: number; truck: string; jurisdiction: string; miles: string; when: string | null; odometers: string | null }>;
      filed: boolean;
    };

export async function previewMilesImport(text: string, mapping: MilesImportMap | null, quarter: string, workspaceId = currentWorkspaceId()): Promise<MilesImportPreview> {
  if (!isIftaQuarter(quarter)) return { ok: false, error: BAD_QUARTER };
  const r = await read(text, mapping, quarter, workspaceId);
  if (!r.ok) return r;
  const base = { ok: true as const, fileHeader: r.table[0] ?? [], firstRow: r.table[1] ?? [], map: r.map, missing: missingMilesFields(r.map) };
  const filed = await isQuarterFiled(prisma, workspaceId, quarter);
  const c = r.check;
  if (!c) return { ...base, blocked: null, total: 0, skipped: 0, problemCount: 0, problems: [], repeats: [], summary: { trucks: 0, jurisdictions: 0, miles: "0.0", canadaMiles: "0.0", dated: 0, undated: 0 }, trucks: [], sample: [], filed };
  const ids = [...new Set(c.rows.map((x) => x.vehicleId))];
  const [had, eld] = ids.length === 0 ? [[], []] : await Promise.all([
    prisma.iftaMileage.groupBy({ by: ["vehicleId"], where: { workspaceId, quarter, method: "import", vehicleId: { in: ids } }, _count: { _all: true } }),
    prisma.iftaMileage.groupBy({ by: ["vehicleId"], where: { workspaceId, quarter, method: "eld", vehicleId: { in: ids } } })
  ]);
  const hadBy = new Map(had.map((h) => [h.vehicleId, h._count._all]));
  const eldSet = new Set(eld.map((e) => e.vehicleId));
  const nameOf = new Map(c.rows.map((x) => [x.vehicleId, x.truckName ?? "Unnamed truck"]));
  const tz = await workspaceTimezone(workspaceId);
  const when = (s: (typeof c.rows)[number]["span"]) =>
    s == null ? null : s.kind === "month" ? s.from.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: tz }) : s.from.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: tz });
  return {
    ...base,
    blocked: filed ? filedRefusal(quarter) : refusal(c),
    total: c.total,
    skipped: c.skipped,
    problemCount: c.problemCount,
    problems: c.problems,
    repeats: c.repeats.slice(0, 20),
    summary: c.summary,
    trucks: ids.map((id) => ({ name: nameOf.get(id)!, replacing: hadBy.get(id) ?? 0, eld: eldSet.has(id) })).sort((a, b) => a.name.localeCompare(b.name)),
    sample: c.rows.slice(0, 8).map((x) => ({ line: x.line, truck: x.truckName ?? "Unnamed truck", jurisdiction: x.jurisdiction, miles: x.miles, when: when(x.span), odometers: x.startOdometer != null ? `${x.startOdometer} to ${x.endOdometer}` : null })),
    filed
  };
}

export type MilesImportResult = { ok: true; created: number; replaced: number; trucks: number; batchId: string } | { ok: false; error: string; code?: "filed" | "bad_request" };

export async function commitMilesImport(text: string, mapping: MilesImportMap | null, quarter: string, fileName: string, now = new Date(), workspaceId = currentWorkspaceId()): Promise<MilesImportResult> {
  if (!isIftaQuarter(quarter)) return { ok: false, error: BAD_QUARTER, code: "bad_request" };
  if (await isQuarterFiled(prisma, workspaceId, quarter)) return { ok: false, error: filedRefusal(quarter), code: "filed" };
  // Read and checked again here, whatever the preview said.
  const r = await read(text, mapping, quarter, workspaceId);
  if (!r.ok) return { ...r, code: "bad_request" };
  const missing = missingMilesFields(r.map);
  if (missing.length > 0 || !r.check) return { ok: false, error: `Match a column for: ${missing.map((m) => m.label).join(", ")}.`, code: "bad_request" };
  const c = r.check;
  const no = refusal(c);
  if (no) return { ok: false, error: no, code: "bad_request" };
  const batchId = randomUUID().replace(/-/g, "").slice(0, 16);
  const ids = [...new Set(c.rows.map((x) => x.vehicleId))];
  const file = (typeof fileName === "string" ? fileName : "").slice(0, 120) || "a miles file";

  const replaced = await prisma.$transaction(
    async (tx) => {
      await lockWorkspace(tx, workspaceId);
      if (await isQuarterFiled(tx, workspaceId, quarter)) return null;
      const before = await tx.iftaMileage.count({ where: { workspaceId, quarter, method: "import", vehicleId: { in: ids } } });
      await tx.iftaMileage.deleteMany({ where: { workspaceId, quarter, method: "import", vehicleId: { in: ids } } });
      for (let i = 0; i < c.rows.length; i += CHUNK) {
        await tx.iftaMileage.createMany({
          data: c.rows.slice(i, i + CHUNK).map((x) => ({
            workspaceId,
            vehicleId: x.vehicleId,
            quarter,
            jurisdiction: x.jurisdiction,
            source: MILES_IMPORT_SOURCE,
            externalId: `${batchId}:${x.line}`,
            method: "import",
            loadId: null,
            // Not read from a file: imported miles are not split into loaded and empty (lib/ifta-mileage.ts methodSplits).
            loaded: false,
            startOdometer: x.startOdometer != null ? new Prisma.Decimal(x.startOdometer) : null,
            endOdometer: x.endOdometer != null ? new Prisma.Decimal(x.endOdometer) : null,
            miles: new Prisma.Decimal(x.miles),
            startedAt: x.span?.from ?? null,
            endedAt: x.span?.to ?? null,
            syncBatchId: batchId,
            syncedAt: now
          }))
        });
      }
      const s = c.summary;
      await recordAudit(
        {
          entity: "fleet",
          entityId: batchId,
          action: "ifta_miles_imported",
          summary: [
            `${quarter} miles imported from ${file}: ${s.miles} miles in ${s.jurisdictions} ${s.jurisdictions === 1 ? "jurisdiction" : "jurisdictions"} for ${ids.length} ${ids.length === 1 ? "truck" : "trucks"}`,
            before > 0 ? `replacing ${before} imported ${before === 1 ? "row" : "rows"}` : null,
            s.undated > 0 ? `${s.undated} quarter ${s.undated === 1 ? "total" : "totals"} with no trip dates` : null,
            new Prisma.Decimal(s.canadaMiles).gt(0) ? `${s.canadaMiles} miles in Canada kept and held off the return` : null,
            c.skipped > 0 ? `${c.skipped} total or blank ${c.skipped === 1 ? "line" : "lines"} skipped` : null
          ]
            .filter(Boolean)
            .join("; "),
          before: before > 0 ? { "Imported rows": String(before) } : null,
          after: { Quarter: quarter, File: file, Trucks: String(ids.length), Rows: String(c.rows.length), Miles: s.miles, "Canada, held": s.canadaMiles, "No trip dates": String(s.undated), Skipped: String(c.skipped) },
          at: now,
          workspaceId
        },
        tx
      );
      return before;
    },
    { timeout: 60_000 }
  );
  if (replaced == null) return { ok: false, error: filedRefusal(quarter), code: "filed" };
  return { ok: true, created: c.rows.length, replaced, trucks: ids.length, batchId };
}

export type ClearMilesImportResult = { ok: true; removed: number } | { ok: false; error: string; code?: "filed" | "bad_request" };

/** Removes every imported mileage row of a quarter, with one audit event. Nothing to remove writes nothing. */
export async function clearMilesImport(quarter: string, now = new Date(), workspaceId = currentWorkspaceId()): Promise<ClearMilesImportResult> {
  if (!isIftaQuarter(quarter)) return { ok: false, error: BAD_QUARTER, code: "bad_request" };
  const out = await prisma.$transaction(async (tx) => {
    await lockWorkspace(tx, workspaceId);
    if (await isQuarterFiled(tx, workspaceId, quarter)) return null;
    const rows = await tx.iftaMileage.groupBy({ by: ["vehicleId"], where: { workspaceId, quarter, method: "import" }, _count: { _all: true }, _sum: { miles: true } });
    const removed = rows.reduce((s, r) => s + r._count._all, 0);
    if (removed === 0) return 0;
    await tx.iftaMileage.deleteMany({ where: { workspaceId, quarter, method: "import" } });
    const miles = rows.reduce((s, r) => s.plus(r._sum.miles ?? 0), new Prisma.Decimal(0)).toFixed(1);
    await recordAudit(
      {
        entity: "fleet",
        entityId: quarter,
        action: "ifta_miles_import_cleared",
        summary: `${quarter} imported miles cleared: ${removed} ${removed === 1 ? "row" : "rows"}, ${miles} miles, for ${rows.length} ${rows.length === 1 ? "truck" : "trucks"}`,
        before: { Quarter: quarter, Rows: String(removed), Miles: miles, Trucks: String(rows.length) },
        after: null,
        at: now,
        workspaceId
      },
      tx
    );
    return removed;
  });
  if (out == null) return { ok: false, error: filedRefusal(quarter), code: "filed" };
  return { ok: true, removed: out };
}
