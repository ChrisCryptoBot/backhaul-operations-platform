// Invoices review 2026-12-06 (Phase 3.1): an invoice now names the customer record it bills (invoices.customer_id), set at issue from its lead load's link. This fills it for the
// invoices made before: each primary invoice takes its lead load's customer (the load on its first line, else its first load); a supplemental and a credit memo take their parent's.
// An invoice whose loads are linked to no record stays unlinked (it is then matched by name and MC, as before). Nothing else is changed; no audit event (no figure moves).
//
// Run it after scripts/link-loads-to-customers.ts, so the loads carry their links first.
//
// Dry run by default (counts only, nothing written):
//   npx tsx scripts/link-invoices-to-customers.ts
// Link them:
//   npx tsx scripts/link-invoices-to-customers.ts --apply
// One workspace only:
//   npx tsx scripts/link-invoices-to-customers.ts --workspace <id> [--apply]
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
  const { linkInvoicesToCustomers } = await import("../src/server/tl/invoice-records");
  try {
    const spaces = only ? [{ id: only }] : await prisma.workspace.findMany({ select: { id: true }, orderBy: { id: "asc" } });
    let total = 0;
    for (const w of spaces) {
      const n = await linkInvoicesToCustomers(prisma, w.id, { apply });
      if (n === 0) continue;
      console.log(`Workspace ${w.id}: ${n} ${n === 1 ? "invoice" : "invoices"}`);
      total += n;
    }
    console.log(apply ? `Linked ${total} invoices to their customers.` : `Dry run: nothing changed. --apply would link ${total} invoices to their customers.`);
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
