// Customers review 2026-12-05 (Phase 1f): a load was tied to its customer by the name it carried far more often than by its link (customer_id): on the demo desk 2 of 46 loads
// had one. Since this fix every writer keeps the link; this links the loads written before it. Each load that carries a customer's name (any capitals) and no link gets that
// customer's record and its spelling. Saved quotes stay unlinked (booking links them); a load already linked to another record is left alone. One audit event per customer.
//
// Dry run by default (counts only, nothing written):
//   npx tsx scripts/link-loads-to-customers.ts
// Link them:
//   npx tsx scripts/link-loads-to-customers.ts --apply
// One workspace only:
//   npx tsx scripts/link-loads-to-customers.ts --workspace <id> [--apply]
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const envFile = path.join(__dirname, "..", ".env.local");
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.trim().replace(/^"|"$/g, "");
  }
}

async function main() {
  const apply = process.argv.includes("--apply");
  const at = process.argv.indexOf("--workspace");
  const only = at >= 0 ? process.argv[at + 1] : null;
  const { prisma } = await import("../src/lib/db");
  const { linkLoadsToCustomers } = await import("../src/server/tl/customers");
  try {
    const spaces = only ? [{ id: only }] : await prisma.workspace.findMany({ select: { id: true }, orderBy: { id: "asc" } });
    let total = 0;
    for (const w of spaces) {
      const rows = await linkLoadsToCustomers(w.id, { apply });
      if (rows.length === 0) continue;
      console.log(`Workspace ${w.id}:`);
      for (const r of rows) {
        console.log(`  ${r.name}: ${r.loads} ${r.loads === 1 ? "load" : "loads"}`);
        total += r.loads;
      }
    }
    console.log(apply ? `Linked ${total} loads to their customers.` : `Dry run: nothing changed. --apply would link ${total} loads to their customers.`);
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
