// Quote review 2026-12-05 (Phase 1, Q2): from 4451887 (2026-11-25) until this fix, saving or booking a quote stored the road measure's stop points, which come from Mapbox's
// temporary geocoding ("Temporary results are not allowed to be cached"). This clears them, then gives the stops of booked loads that are still open a point from the permanent
// geocoder, within the desk's own allowance (150 a day per workspace, lib/spend.ts). Run it AFTER the fix is deployed, so no new temporary point is written behind it.
//
// Which stops: every stop of a load created since 2026-11-25 that is a quote (status "quote") or was booked from one (it has a quote decision, LoadDecision). Points set later by a
// load edit on those loads are cleared too and bought again for open loads (a few cents); loads from other paths (imports, the old rate-con intake) are left alone.
//
// Dry run by default (counts only):
//   npx tsx scripts/clear-temporary-stop-points.ts
// Clear the points, then refill booked open loads (as many as today's allowance allows):
//   npx tsx scripts/clear-temporary-stop-points.ts --apply
// Refill only (on a later day, after the allowance resets; clears nothing):
//   npx tsx scripts/clear-temporary-stop-points.ts --refill
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const envFile = path.join(__dirname, "..", ".env.local");
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.trim().replace(/^"|"$/g, "");
  }
}

const SINCE = new Date("2026-11-25T00:00:00-06:00");
const OPEN = ["draft", "accepted", "in_progress"];

async function main() {
  const apply = process.argv.includes("--apply");
  const refillOnly = process.argv.includes("--refill");
  const { prisma } = await import("../src/lib/db");
  const { saveStopCoordinates } = await import("../src/server/geo/persist");
  try {
    const fromQuote = { createdAt: { gte: SINCE }, OR: [{ status: "quote" }, { decisions: { some: {} } }] };
    const pointed = { lat: { not: null } as const, load: fromQuote };
    const stops = await prisma.stop.count({ where: pointed });
    const loads = await prisma.load.findMany({ where: { ...fromQuote, stops: { some: { lat: { not: null } } } }, select: { id: true } });
    console.log(`Stops with a point on quotes and quote bookings since ${SINCE.toISOString().slice(0, 10)}: ${stops} (on ${loads.length} loads).`);

    if (!apply && !refillOnly) {
      const open = await prisma.load.count({ where: { ...fromQuote, deletedAt: null, status: { in: OPEN } } });
      console.log(`Dry run: nothing changed. --apply would clear them, then refill the stops of up to ${open} open booked loads (150 a day per workspace).`);
      return;
    }

    if (apply) {
      const cleared = await prisma.stop.updateMany({ where: pointed, data: { lat: null, lng: null } });
      console.log(`Cleared ${cleared.count} stop points.`);
    }

    const open = await prisma.load.findMany({ where: { ...fromQuote, deletedAt: null, status: { in: OPEN }, stops: { some: { lat: null } } }, select: { id: true, workspaceId: true }, orderBy: { createdAt: "asc" } });
    let filled = 0;
    for (const l of open) filled += await saveStopCoordinates(l.id, l.workspaceId);
    const left = await prisma.stop.count({ where: { lat: null, load: { ...fromQuote, deletedAt: null, status: { in: OPEN } } } });
    console.log(`Refilled ${filled} stops from the permanent geocoder on ${open.length} open loads; ${left} still without a point${left > 0 ? " (over today's allowance or not found: run with --refill tomorrow)" : ""}.`);
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
