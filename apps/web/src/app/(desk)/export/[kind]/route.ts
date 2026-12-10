import { buildExport } from "@/server/tl/exports";
import { exportThreadRecord } from "@/server/tl/message-record";
import { guardRoute } from "@/server/tl/access";
import { IFTA_LIMITED, iftaRefused } from "@/server/partners/ifta-access";

/** The IFTA files: bill and every terminal together (IFTA review M2). `ifta-monthly` joins them in IFTA Phase 5. */
const IFTA_EXPORTS: ReadonlySet<string> = new Set(["ifta", "ifta-audit", "ifta-monthly"]);

export const dynamic = "force-dynamic";

/** GET /export/<kind>?<the same filters as the screen> : a CSV download. Kinds: loads, invoices, kpi-drivers, kpi-lanes, kpi-weeks, and the Leak Ledger's leaks, leaks-weeks and leaks-items. */
export async function GET(req: Request, { params }: { params: { kind: string } }) {
  const denied = await guardRoute("read");
  if (denied) return denied;
  // The Leak Ledger prices mistakes in dollars, so its files are the billing office's, like its screen.
  // Cash (Wave 6 step 4) is money received, fees and what is owed: the billing office's, as its card on the KPI dashboard is.
  if (params.kind.startsWith("leaks") || params.kind.startsWith("data-health") || params.kind === "kpi-cash") {
    const noBill = await guardRoute("bill");
    if (noBill) return noBill;
  }
  // The invoices file is what customers owe: for someone with figures, like the Invoices screens (Chris, Invoices Q-1A).
  if (params.kind === "invoices") {
    const noFigures = await guardRoute("figures");
    if (noFigures) return noFigures;
  }
  // The fuel file (charges, card discounts) follows the Fuel screen: someone with figures (Fuel review Q2).
  if (params.kind === "fuel") {
    const noFigures = await guardRoute("figures");
    if (noFigures) return noFigures;
  }
  // A quarter's fuel-tax return and its audit file (tax owed, fuel receipts, every mile's backing) are the billing office's, like the work behind them, and the whole fleet's: someone limited
  // to some terminals is refused them, as on the IFTA pages (IFTA review M2).
  if (IFTA_EXPORTS.has(params.kind)) {
    const noBill = await guardRoute("bill");
    if (noBill) return noBill;
    if (await iftaRefused()) return new Response(IFTA_LIMITED, { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }
  // Driver pay statements and their lines are the billing office's, like their screens; so is the 1099 file (legal names, TIN last four, addresses).
  if (params.kind === "contractor-1099" || params.kind === "settlements" || params.kind === "settlement-lines") {
    const noTax = await guardRoute("billing_details");
    if (noTax) return noTax;
  }
  // The payroll file names who is paid what and their payroll ids: someone who can pay drivers (Payroll plan Phase 4).
  if (params.kind === "payroll-import") {
    const noPay = await guardRoute("payout");
    if (noPay) return noPay;
  }
  // One driver's conversation (Messages review Phase 4): someone who answers drivers, never a viewer (Chris 2026-12-10); inside their terminals; every file is in the audit log.
  if (params.kind === "messages") {
    const noMessage = await guardRoute("message");
    if (noMessage) return noMessage;
    const q = new URL(req.url).searchParams;
    const file = await exportThreadRecord({ driver: q.get("driver"), from: q.get("from"), to: q.get("to") });
    if (!file) return new Response("That driver is not on this desk.", { status: 404, headers: { "cache-control": "no-store" } });
    return new Response(file.csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${file.filename}"`, "cache-control": "no-store" } });
  }
  const out = await buildExport(params.kind, Object.fromEntries(new URL(req.url).searchParams.entries()));
  if (!out) return new Response("There is no export by that name.", { status: 404 });
  return new Response(out.csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${out.filename}"`,
      "cache-control": "no-store"
    }
  });
}
