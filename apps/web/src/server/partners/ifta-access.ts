import type { Terminals } from "@/lib/scope";
import { allowedFor } from "@/server/tl/scope";
import { currentWorkspaceId } from "@/server/tl/workspace";

/** Said to someone limited to some terminals on the IFTA pages, in every IFTA action and on the IFTA files (Chris, 2026-12-07, IFTA review M2; the ledger's words, Invoices review 1.8). */
export const IFTA_LIMITED = "Only someone who works every terminal can work the fuel-tax return.";

/**
 * A quarter's fuel-tax return is the whole fleet's: every truck's miles and fuel in one return, filed once for the company. So it is for someone who works every terminal, like the company
 * ledger (server/partners/accounting.ts ledgerRefused). No request (a script or a cron) is not limited. Tests pass `allowed` to stand in for a request.
 */
export async function iftaRefused(workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<boolean> {
  return (await allowedFor(workspaceId, allowed)) != null;
}
