import { searchDesk } from "@/server/tl/search";
import { checkAccess, guardRoute } from "@/server/tl/access";
import { currentTerminal } from "@/server/tl/terminal";
import { currentWorkspaceId } from "@/server/tl/workspace";

export const dynamic = "force-dynamic";

/** GET /search?q=... : the header search's results. Read-only. */
export async function GET(req: Request) {
  const denied = await guardRoute("read");
  if (denied) return denied;
  const q = new URL(req.url).searchParams.get("q") ?? "";
  // Statements only for those who may open them (settlements plan 5.2).
  const pay = (await checkAccess("billing_details")).ok;
  return Response.json({ hits: await searchDesk(q, currentWorkspaceId(), await currentTerminal(), { statements: pay }) });
}
