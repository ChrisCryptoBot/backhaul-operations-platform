import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guards for the rebuild. The old coordinator-task app (copilot, regions and weeks, drop lots, AWS queues) and the
 * employer it was built for are gone on purpose. This fails if their names or their architecture come back into the code.
 * Clerk is back on purpose (2026-10-30, Part B of the audit plan: sign-in behind DESK_AUTH, off by default); tests/auth-guard.test.ts keeps it in the few files that need it.
 * Migrations are history and are not scanned; docs may tell the story but never name the employer.
 */
const repo = path.join(__dirname, "../../..");
const web = path.join(__dirname, "..");

// Built from pieces so this file does not trip its own scan.
const j = (...p: string[]) => p.join("");
const EMPLOYER = new RegExp([j("Mile", "Max"), j("Carl", "isle"), j("Lees", "port"), j("Sealed", " Air"), j("Ash", "ley"), j("AW", "LE"), j("Drop", " ?Bucket")].join("|"), "i");
const LEGACY = new RegExp(
  [j("co", "pilot"), j("Phase", "1"), j("mg", "Status"), j("tmw", "Status"), j("manual_", "tuesday"), j("Week", "Snapshot"), j("Drop", "Lot"), j("runIn", "RegionScope"), j("@aws", "-sdk"), j("S3_", "BUCKET"), j("SQS", "_"), j("AWS", "_REGION")].join("|"),
  "i"
);

function walk(dir: string, skip: (p: string) => boolean, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (skip(full)) continue;
    if (e.isDirectory()) walk(full, skip, out);
    else if (/\.(ts|tsx|css|mjs|md|json|yml|prisma|sql|example)$/.test(e.name) || e.name === ".env.example") out.push(full);
  }
  return out;
}

const SKIP = (p: string) => /node_modules|[\/]\.next|[\/]\.git[\/]|package-lock\.json|tsbuildinfo/.test(p) || p.endsWith(`${path.sep}.git`);
const rel = (f: string) => path.relative(repo, f).split(path.sep).join("/");
const self = path.join(__dirname, "no-legacy.test.ts");

describe("the old app and its employer are gone", () => {
  it("names the employer nowhere in the repo outside migration history", () => {
    // The bundled Census gazetteer (src/lib/gazetteer) lists every US town, and some towns share a name with the old employer's: that is a place, not the employer.
    const files = walk(repo, (p) => SKIP(p) || p.includes(`${path.sep}migrations${path.sep}`) || p.includes(`${path.sep}lib${path.sep}gazetteer${path.sep}`)).filter((f) => f !== self);
    const hits = files.filter((f) => EMPLOYER.test(fs.readFileSync(f, "utf8"))).map(rel);
    expect(hits).toEqual([]);
  });

  it("carries none of the old architecture in code, config or the README", () => {
    const code = [...walk(path.join(web, "src"), SKIP), ...walk(path.join(web, "tests"), SKIP), ...walk(path.join(web, "scripts"), SKIP), ...walk(path.join(repo, "prisma"), (p) => SKIP(p) || p.includes(`${path.sep}migrations${path.sep}`))];
    for (const f of ["README.md", ".env.example", "vercel.json", "package.json", path.join("apps", "web", "package.json"), path.join(".github", "workflows", "ci.yml")]) code.push(path.join(repo, f));
    const hits = code.filter((f) => f !== self && LEGACY.test(fs.readFileSync(f, "utf8"))).map(rel);
    expect(hits).toEqual([]);
  });

  it("has no old route, module or component on disk", () => {
    for (const p of ["src/app/api", "src/app/(auth)", "src/server/copilot", "src/components/copilot", "src/domain", "src/contracts"]) {
      expect(fs.existsSync(path.join(web, p)), p).toBe(false);
    }
  });

  it("keeps the schema to the TrueLane-shaped models plus the desk's own audit trail and driver statements", () => {
    const schema = fs.readFileSync(path.join(repo, "prisma", "schema.prisma"), "utf8");
    const models = [...schema.matchAll(/^model (\w+) \{/gm)].map((m) => m[1]).sort();
    // The models that are not TrueLane's are the desk's own: AuditEvent, its record of what it did and why (Wave 2), and Settlement and
    // SettlementLoad, the driver pay statements and the one-row-per-load tie that stops a load being paid twice (Wave 7b), and Customer, the profile
    // attached to the name a load carries (Wave C3), and Trailer, the trailer registry (Wave E2), and PartnerConnection, which company a workspace has connected for each partner capability (Wave E4), and BridgeOutbox, what still has to be told to a driver's phone (the driver link, docs/DRIVER_LINK_DESIGN.md), and PartnerCredential and PartnerEvent, a fleet's own encrypted keys for a partner company and the events its webhook has sent (the partner backbone, docs/PARTNER_BACKBONE.md). Thread and Message are the desk's messages with its drivers (front-end reconciliation, Wave 4): one thread per driver, saved on the desk only; MessageAttachment, a picture or file on one; and SignupRequest, a request for an account (Wave 5), and ServiceUsage, the ledger of paid calls (spend-guardrails plan). Member is a person on a desk (sign-in, Part B of the audit plan). LoadDocument is a file kept on a load (Part C: factoring is made of what is kept). LoadPayment is a payment received against an invoice (an invoice can be part paid). Terminal is the managed list of yards and branches a fleet is based at, and DriverSchedule and DriverShiftException are a driver's weekly shifts and the dates that differ from them (docs/DRIVER_SHIFTS.md). VehiclePing is a week of ELD position fixes per tractor, for a load's breadcrumb and the idle time (docs/TELEMATICS_RADAR.md). CheckCall is a call to a driver about where a truck or trailer is, UnitStay is a stretch a tractor stood in one place, and TrailerMove is a trailer hooked or dropped (asset history, docs/ASSET_HISTORY.md). Region groups terminals and MemberScope limits a person to a region or terminals (docs/SCOPE.md). FactoringBatch and FactoringBatchInvoice are invoices sent to a factor as a batch of files. FactoringTerms is a fleet's own factoring terms (remit-to, notice of assignment, advance and fee). Invoice, InvoiceLine, InvoiceLoad and InvoicePayment are invoices as their own records, one load or several, with typed lines and referenced payments (docs/MONEY_PLAN.md, Wave 1). PartnerOAuthToken and PartnerOAuthState are a fleet's sign-in to a partner company by OAuth and its one-time redirect state, ExternalRef maps a desk record to the partner's record, and SyncCursor is how far each pull has read (Wave 3). AccountingAccount is a fleet's own account for each kind of money (rules D and E). DriverReceipt is a receipt a driver sent from their phone to be paid back: approved or declined on the desk, then put on a statement (sync plan Step 5b). CustomerCredit is money a customer paid over, kept for them, and CustomerCreditUse is where it went: spent on an invoice or refunded (Invoices review 3.2).
    expect(models).toEqual(["AccountingAccount", "Assignment", "AssignmentEvent", "AuditEvent", "BridgeOutbox", "CheckCall", "CostProfile", "Customer", "CustomerCredit", "CustomerCreditUse", "DeskNotice", "DieselPrice", "Driver", "DriverAdvance", "DriverDeduction", "DriverLedgerEntry", "DriverLinkInvite", "DriverPayDecision", "DriverReceipt", "DriverSchedule", "DriverShiftException", "EscrowInterestClaim", "EscrowInterestRate", "ExternalRef", "FactoringBatch", "FactoringBatchInvoice", "FactoringTerms", "FuelFlagReview", "FuelTransaction", "Handoff", "IftaMileage", "IftaRate", "IftaReturn", "IftaReturnLine", "ImportedHistory", "Invoice", "InvoiceLine", "InvoiceLoad", "InvoicePayment", "KpiNote", "LaneTarget", "Load", "LoadClaim", "LoadDecision", "LoadDocument", "LoadFollow", "LoadLeg", "LoadPayment", "Member", "MemberScope", "Message", "MessageAttachment", "NoticeRead", "NotificationLog", "PartnerApiKey", "PartnerConnection", "PartnerCredential", "PartnerEvent", "PartnerOAuthState", "PartnerOAuthToken", "PayItemRate", "PersonNotify", "PodOverride", "PushDevice", "Region", "RoleNotify", "ServiceUsage", "Settlement", "SettlementLeg", "SettlementLine", "SettlementLoad", "Signal", "SignupRequest", "StatementQuestion", "Stop", "StopEvidence", "SyncCursor", "Terminal", "Thread", "Trailer", "TrailerMove", "TripSegment", "UnitStay", "Vehicle", "VehiclePing", "WebhookDelivery", "WebhookEndpoint", "Workspace"]);
  });
});
