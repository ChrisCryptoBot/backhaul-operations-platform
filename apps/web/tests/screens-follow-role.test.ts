import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ROLES, can, type Capability } from "@/lib/roles";
import { NAV, railItems } from "@/lib/nav";
import { alertsFor, type Alert } from "@/lib/alerts";

const src = (p: string) => fs.readFileSync(path.join(__dirname, "..", p), "utf8").replace(/\r\n/g, "\n");

/**
 * A screen shows only the controls the signed-in role can use: the server still refuses everything (tests/loads-roles.test.ts), and these screens say so before a click instead of after.
 * Each entry is a screen and the component whose controls it switches off, with the capability the matching action needs.
 */
const GATED: Array<{ page: string; uses: string[]; caps: Capability[] }> = [
  { page: "src/app/(desk)/drivers/page.tsx", uses: ["<AddDriver", "<DriverRowActions", "<VetButton"], caps: ["dispatch"] },
  { page: "src/app/(desk)/drivers/[id]/page.tsx", uses: ["<DriverRowActions"], caps: ["dispatch"] },
  { page: "src/app/(desk)/drivers/[id]/page.tsx", uses: ["<DriverCodeEdit"], caps: ["roster"] },
  { page: "src/app/(desk)/drivers/import/page.tsx", uses: ["<ImportPanel"], caps: ["dispatch"] },
  { page: "src/app/(desk)/loads/import/page.tsx", uses: ["<LoadImportPanel"], caps: ["dispatch"] },
  { page: "src/app/(desk)/loads/import/weekly/page.tsx", uses: ["<TrackerImportPanel"], caps: ["dispatch"] },
  { page: "src/app/(desk)/fleet/page.tsx", uses: ["<AddTruck", "<TruckRowActions", "<SyncEldButton"], caps: ["dispatch"] },
  { page: "src/app/(desk)/fleet/[id]/page.tsx", uses: ["<TruckRowActions", "<TruckForm", "<CostProfileForm", "<FuelCardForm"], caps: ["dispatch"] },
  { page: "src/app/(desk)/fleet/import/page.tsx", uses: ["<ImportPanel"], caps: ["dispatch"] },
  { page: "src/app/(desk)/trailers/page.tsx", uses: ["<AddTrailer", "<TrailerRowActions"], caps: ["dispatch"] },
  { page: "src/app/(desk)/trailers/page.tsx", uses: ["<DwellAdjust"], caps: ["dispatch", "bill"] },
  { page: "src/app/(desk)/trailers/[id]/page.tsx", uses: ["<DwellAdjust"], caps: ["dispatch", "bill"] },
  { page: "src/app/(desk)/fleet/map/page.tsx", uses: ["<SyncEldButton"], caps: ["dispatch"] },
  { page: "src/app/(desk)/trailers/[id]/page.tsx", uses: ["<TrailerRowActions", "<HookTrailer", "<TrailerForm"], caps: ["dispatch"] },
  { page: "src/app/(desk)/trailers/import/page.tsx", uses: ["<ImportPanel"], caps: ["dispatch"] },
  { page: "src/app/(desk)/messages/page.tsx", uses: ["<Composer", "<RetryDelivery"], caps: ["message"] },
  { page: "src/app/(desk)/customers/[id]/page.tsx", uses: ["<CustomerForm", "<CheckAuthorityButton"], caps: ["dispatch", "billing_details"] },
  { page: "src/app/(desk)/customers/[id]/page.tsx", uses: ["<MergeCustomer"], caps: ["admin"] },
  { page: "src/app/(desk)/customers/[id]/page.tsx", uses: ["<CreditTermsForm", "<RefundCredit"], caps: ["bill"] },
  { page: "src/app/(desk)/loads/page.tsx", uses: ["<RestoreLoadButton"], caps: ["dispatch"] },
  { page: "src/app/(desk)/detention/[loadId]/page.tsx", uses: ["<EvidenceDecide"], caps: ["figures"] }
];

describe("screens switch off the controls a role cannot use", () => {
  for (const g of GATED) {
    it(`${g.page}: every ${g.uses.join(", ")} sits inside a gate for ${g.caps.join(" or ")}`, () => {
      const text = src(g.page);
      expect(text).toContain('from "@/components/desk/kit/can-gate"');
      for (const use of g.uses) {
        const at = text.indexOf(use);
        expect(at, `${use} is on the page`).toBeGreaterThan(-1);
        // The nearest gate opening before the control names the capabilities, and no gate closes between them.
        const before = text.slice(0, at);
        const open = before.lastIndexOf("<CanGate caps={[");
        expect(open, `${use} has a gate before it`).toBeGreaterThan(-1);
        expect(before.slice(open)).not.toContain("</CanGate>");
        const named = /<CanGate caps=\{\[([^\]]*)\]\}/.exec(before.slice(open))![1]!.replace(/["\s]/g, "").split(",");
        expect(named.sort()).toEqual([...g.caps].sort());
      }
    });
  }

  it("Signals offers I'm on it to whoever may act on that alert, by the server's own rule (Alerts review 4.2)", () => {
    expect(src("src/app/(desk)/signals/page.tsx")).toMatch(/mayActOnAlert\(s\.code, s\.level, actor\) \? <AcknowledgeSignalButton/);
  });

  it("the gate is the same rule as the server's: someone the server would refuse is switched off", () => {
    // The viewer and the billing office cannot dispatch; a dispatcher and an admin can.
    expect(ROLES.filter((r) => can(r, [], "dispatch"))).toEqual(["dispatcher", "admin"]);
    // A shared screen opens to either office.
    expect(ROLES.filter((r) => can(r, [], "dispatch") || can(r, [], "bill"))).toEqual(["dispatcher", "accounting", "admin"]);
  });

  it("the gate asks the member table once per request, however many controls it wraps", () => {
    const gate = src("src/components/desk/kit/can-gate.tsx");
    expect(gate).toContain("cache(");
    expect(gate).toContain("checkAccess(");
  });

  it("driver pay in the assign forms follows the billing grant, on the page and on the server", () => {
    const actions = src("src/app/(desk)/actions.ts");
    // The server decides: someone without billing_details gets the usual pay saved, whatever the form sent.
    expect(actions).toContain('canAny(me.role, me.grants, ["billing_details"])');
    expect(actions).toMatch(/assignFromQueue\(input, \{ usualPayOnly: !seesPay\(me\) \}\)/);
    expect(actions).toMatch(/assignOptions\(loadId, undefined, \{ seesPay: seesPay\(me\) \}\)/);
    const drawer = src("src/components/desk/load-view.tsx");
    expect(drawer).toContain('payHidden={!may("billing_details")}'); // the drawer's Assign form
    expect(src("src/components/desk/assign-modal.tsx")).toContain("payHidden={!data.seesPay}");
    expect(src("src/app/(desk)/drivers/pick/route.ts")).toContain('checkAccess("billing_details")');
  });

  it("driver pay at a relay handoff and in the drawer's driver sheet follows the billing grant, and is decided on the server (loads review 2026-12-05, L1/L2)", () => {
    const actions = src("src/app/(desk)/actions.ts");
    // Receive: the usual pay replaces whatever the form sent, in both receive actions.
    expect(actions.match(/pay: await receivePayOf\(formData, me\)/g)).toHaveLength(2);
    expect(actions).toMatch(/async function receivePayOf[\s\S]*?if \(seesPay\(me\)\) return typed;[\s\S]*?usualPayOf\(/);
    // Drop: both drop actions go through the one reader, which takes no flat amount from someone who may not see pay.
    expect(actions.match(/recordDrop\(loadId, dropInputOf\(formData, me\)\)/g)).toHaveLength(2);
    expect(actions).toMatch(/flatPay: pay \? numField\(f, "flatPay"\) : null,\s*flatPayLater: !pay/);
    // The pickers leave pay out on the server; both Receive forms hide the pay fields.
    const drawer = src("src/components/desk/load-view.tsx");
    expect(drawer).toContain("getLoadDetail(id, undefined, undefined, { seesPay })");
    expect(drawer).toContain("receiveOptions(id, { seesPay })");
    expect(drawer).toContain("payHidden={!seesPay} blockedByDiscrepancy");
    expect(drawer).not.toContain("showPay=");
    const queue = src("src/app/(desk)/dispatch/page.tsx");
    // The queue reads no Receive lists itself (DQ review M4): its button asks the server, which decides pay from the signed-in person and never from the page.
    expect(queue).not.toContain("receiveOptions(");
    expect(queue).toContain("options={receiveOptionsAction}");
    expect(actions).toMatch(/async function receiveOptionsAction\(loadId: string\)[\s\S]*?requireCan\("dispatch"\);\s*const pay = seesPay\(me\);\s*return \{ \.\.\.\(await receiveOptions\(loadId, \{ seesPay: pay \}\)\), payHidden: !pay \};/);
    const relayForms = src("src/components/desk/relay-forms.tsx");
    expect(relayForms).toContain("payHidden={payHidden}");
    expect(relayForms).toContain("payHidden={choices.payHidden}");
  });

  it("the drawer's driver sheet shows what the phone gets as rows, never the raw payload, and the take-back fold opens only on an action it holds (loads review 2026-12-05, L10/L13)", () => {
    const cockpit = src("src/components/desk/load-cockpit.tsx");
    expect(cockpit).not.toContain("JSON.stringify(driverView");
    expect(cockpit).toContain("<h4>What the driver sees</h4>");
    const drawer = src("src/components/desk/load-view.tsx");
    expect(drawer).toContain("undoPickup || undoCancel || undoDelivery || undoInvoice || undoPaid ? (");
    for (const flag of ["undoPickup", "undoCancel", "undoDelivery", "undoInvoice", "undoPaid"]) expect(drawer).toContain(`{${flag} ? (`);
    expect(drawer).toMatch(/const undoCancel = [^;]*!anySettled;/);
  });

  it("History's margin (net pay, profit a mile, $ an hour) follows the billing grant: not drawn, not a sort, not reachable from the address (loads review 2026-12-05, L3)", () => {
    const page = src("src/app/(desk)/loads/page.tsx");
    expect(page).toContain('const seesPay = (await checkAccess("billing_details")).ok;');
    expect(page).toMatch(/listHistory\(\{[^}]*seesPay \}\)/);
    expect(page).toContain("HISTORY_COLUMNS.filter((c) => !MARGIN_KEYS.has(c.key))");
    expect(page).toContain("HISTORY_SORTS.filter((s) => seesPay || !MARGIN_KEYS.has(s.key))");
    expect(src("src/server/tl/history.ts")).toMatch(/query\.seesPay !== true && \(PROFIT_SORTS as readonly string\[\]\)\.includes\(asked\) \? "newest"/);
    expect(src("src/server/tl/exports.ts")).toContain("lean: true, seesPay: showDriverPay");
  });

  it("a driver's pay on the Drivers list and the driver page follows the billing grant, in the page, in the edit form's data and on the server (settlements plan 2.3)", () => {
    const page = src("src/app/(desk)/drivers/[id]/page.tsx");
    const list = src("src/app/(desk)/drivers/page.tsx");
    expect(list).toContain('checkAccess("billing_details")');
    for (const [f, flag] of [[page, "seeTax"], [list, "seesPay"]] as const) {
      expect(f).toMatch(new RegExp(`payKind: ${flag} \\?`));
      expect(f).toMatch(new RegExp(`payRate: !${flag} \\|\\|`));
      expect(f).toMatch(new RegExp(`<DriverRowActions [^>]*seesPay=\\{${flag}\\}`));
      // Every pay figure is behind the flag.
      for (const m of f.matchAll(/payLabel\(/g)) expect(f.slice(Math.max(0, m.index - 220), m.index)).toContain(`${flag} ?`);
    }
    for (const bit of ["usd(s.pay, 2)", "usd(l.pay, 2)"]) expect(page.slice(page.indexOf(bit) - 90, page.indexOf(bit))).toContain("seeTax ?");
    // The driver is read, held to the person's terminals, before anything else of theirs is.
    expect(page.indexOf("notFound();")).toBeLessThan(page.indexOf("driverDeductions(params.id)"));
    expect(src("src/app/(desk)/actions.ts")).toContain("keepPay: !seesPay(me)");
  });

  it("the Planner's Assign buttons only show to someone who may dispatch", () => {
    const page = src("src/app/(desk)/planner/page.tsx");
    expect(page).toContain('checkAccess("dispatch")');
    expect(page).toMatch(/<DueNow [^>]*mayAssign=\{mayAssign\}/);
    expect(page).toMatch(/<PlannerGrid [^>]*mayAssign=\{mayAssign\}/);
    const parts = src("src/components/desk/planner-parts.tsx");
    // Every Assign button in the planner sits behind the flag, which defaults to off.
    for (const m of parts.matchAll(/\{([^{}]*)\? <AssignButton/g)) expect(m[1]).toContain("mayAssign");
    expect(parts).toContain("mayAssign = false");
  });

  it("the Dispatch queue's driver buttons only show to someone who may dispatch", () => {
    const page = src("src/app/(desk)/dispatch/page.tsx");
    expect(page).toContain('checkAccess("dispatch")');
    expect(page).not.toMatch(/<Row[^>]* assign \/>/);
  });

  it("invoice money follows figures: a viewer and a driver manager see no invoice, no amount owed and no overdue count anywhere (Invoices review 1.7, Q-1A)", () => {
    expect(ROLES.filter((r) => can(r, [], "figures"))).toEqual(["dispatcher", "accounting", "admin"]);
    const rail = NAV.flatMap((g) => g.items).find((i) => i.href === "/invoices")!;
    expect(rail.roles?.slice().sort()).toEqual(["accounting", "admin", "dispatcher"]);
    for (const page of ["src/app/(desk)/invoices/page.tsx", "src/app/(desk)/invoices/[id]/page.tsx", "src/app/(desk)/invoices/factoring/page.tsx"]) expect(src(page), page).toContain('await requirePage("figures")');
    expect(src("src/app/(desk)/invoices/[id]/page.tsx")).toMatch(/generateMetadata[\s\S]{0,200}checkAccess\("figures"\)/);
    expect(src("src/app/(desk)/invoices/[id]/pdf/route.ts")).toContain('guardRoute("figures")');
    expect(src("src/app/(desk)/export/[kind]/route.ts")).toMatch(/params\.kind === "invoices"\) \{\n\s+const noFigures = await guardRoute\("figures"\)/);
    expect(src("src/server/tl/shell.ts")).toContain('(await checkAccess("figures")).ok ? owed.overdueCount : 0');
    expect(src("src/app/(desk)/kpi/page.tsx")).toMatch(/\{arAccess\.ok \? \(\s*<li>\s*<Link href="\/invoices">Still out/);
    expect(src("src/app/(desk)/kpi/report/page.tsx")).toContain("{!arAccess.ok ? null : <h2>Money owed</h2>}");
    expect(src("src/app/(desk)/customers/[id]/page.tsx")).toContain('{arAccess.ok ? <Stat label="Still out"');
    expect(src("src/app/(desk)/alerts/page.tsx")).toContain("alertsFor(all.alerts, figures.ok, pay.ok)");
    const drawer = src("src/components/desk/load-view.tsx");
    expect(drawer).toContain('const seesAr = may("figures")');
    expect(drawer).toContain('{seesAr ? gate(invoiceSec, "bill") : null}');
    expect(drawer).toContain("{load.paymentStatus && seesAr ? (");
    expect(drawer).toContain("alertsFor(loadAlerts, seesAr)");
  });

  it("what a customer owes or can be billed is not an alert for someone without figures; every other alert is (Alerts Q1, Q2)", () => {
    const a = (code: Alert["code"]): Alert => ({ key: code, code, level: "warn", loadId: "L", loadNumber: null, message: "" });
    const all = [a("INVOICE_OVERDUE"), a("DETENTION_UNBILLED"), a("READY_TO_INVOICE")];
    expect(alertsFor(all, true).map((x) => x.code)).toEqual(["INVOICE_OVERDUE", "DETENTION_UNBILLED", "READY_TO_INVOICE"]);
    expect(alertsFor(all, false).map((x) => x.code)).toEqual(["READY_TO_INVOICE"]);
    // The Dispatch strip counts, and Signals keeps, only what the person could read on Alerts; the header never reads invoices for a count.
    expect(src("src/app/(desk)/dispatch/page.tsx")).toContain("alertsFor(everyAlert, seesAr)");
    const signals = src("src/app/(desk)/signals/page.tsx");
    // And a driver's escrow or the fleet's fuel tax only with billing details (Alerts review Phase 5).
    expect(signals).toContain("signalCounts(terminal, undefined, seesAr, seesPay)");
    expect(signals).toContain('const seesPay = (await checkAccess("billing_details")).ok;');
    expect(signals).toContain("terminal, undefined, seesAr, seesPay)");
    expect(signals).toContain('const sentView = seesSent && searchParams?.status === "sent"');
    expect(src("src/server/tl/shell.ts")).not.toContain("alertsWarn");
  });

  it("only a person who may dispatch is offered Handled, and the server asks again", () => {
    expect(src("src/app/(desk)/alerts/page.tsx")).toContain('checkAccess("dispatch")');
    expect(src("src/components/desk/load-view.tsx")).toContain('action={may("dispatch") ?');
    expect(src("src/app/(desk)/actions.ts")).toMatch(/clearLinkFlagAction[^\n]*\n\s+await requireCan\("dispatch"\);/);
  });

  it("IFTA is the billing office's and the whole fleet's: bill on every page, action and file, and nothing for someone limited to some terminals (IFTA review M2)", () => {
    // bill and billing_details are the same people, so the rail's billing flag is the page's bill.
    for (const r of ROLES) for (const grants of [[], ["bill"]]) expect(can(r, grants, "bill"), `${r} ${grants.join()}`).toBe(can(r, grants, "billing_details"));
    const rail = NAV.flatMap((g) => g.items).find((i) => i.href === "/ifta")!;
    expect(rail).toMatchObject({ billing: true, wholeFleet: true });
    expect(rail.roles).toBeUndefined();
    expect(src("src/components/desk/desk-shell.tsx")).toContain("railItems({ role: (role as Role | null) ?? null, billing: data.account.billing, limited: data.scope.limited })");
    const has = (who: Parameters<typeof railItems>[0]) => railItems(who).some((g) => g.items.some((i) => i.href === "/ifta"));
    expect(has({ role: "accounting", billing: true, limited: false })).toBe(true);
    expect(has({ role: "dispatcher", billing: true, limited: false })).toBe(true); // the bill grant
    expect(has({ role: "dispatcher", billing: false, limited: false })).toBe(false);
    expect(has({ role: "viewer", billing: false, limited: false })).toBe(false);
    expect(has({ role: "driver_manager", billing: false, limited: false })).toBe(false);
    expect(has({ role: "accounting", billing: true, limited: true })).toBe(false);
    // Every page: bill first, then the terminal refusal before anything of the return is read.
    for (const page of ["src/app/(desk)/ifta/page.tsx", "src/app/(desk)/ifta/trucks/[id]/page.tsx", "src/app/(desk)/ifta/rates/page.tsx"]) {
      const text = src(page).slice(src(page).indexOf("export default async function"));
      expect(text, page).toContain('await requirePage("bill");');
      expect(text, page).not.toContain('requirePage("read")');
      const refused = text.indexOf("if (await iftaRefused()) return <IftaRefused />;");
      expect(refused, page).toBeGreaterThan(text.indexOf('await requirePage("bill");'));
      expect(refused, page).toBeLessThan(text.search(/prisma\.|iftaReturn|listIftaRates|recentQuarters\(/));
    }
    // Every IFTA action: bill, then the terminal refusal.
    const actions = src("src/app/(desk)/actions.ts");
    const names = ["calculateIftaAction", "syncIftaMileageAction", "fileIftaReturnAction", "reopenIftaReturnAction", "previewIftaRatesAction", "commitIftaRatesAction", "loadSampleIftaRatesAction", "clearIftaRatesAction"];
    // saveIftaIdAction is the company's IFTA license details, set by an admin in Settings (IFTA review Q5): not a return action.
    expect([...actions.matchAll(/export async function (\w*Ifta\w*Action)\(/g)].map((m) => m[1]).sort()).toEqual([...names, "saveIftaIdAction"].sort());
    expect(actions.slice(actions.indexOf("export async function saveIftaIdAction(")), "saveIftaIdAction").toMatch(/^[^\n]*\n\s*await requireCan\("admin"\);/);
    // The miles file (IFTA review M1) is the return's too.
    const milesFile = ["previewMilesImportAction", "commitMilesImportAction", "clearMilesImportAction"];
    expect([...actions.matchAll(/export async function (\w*MilesImport\w*Action)\(/g)].map((m) => m[1]).sort()).toEqual([...milesFile].sort());
    for (const name of [...names, ...milesFile]) {
      const body = actions.slice(actions.indexOf(`export async function ${name}(`));
      expect(body, name).toMatch(/^[^\n]*\n\s*await requireCan\("bill"\);\n\s*if \(await iftaRefused\(\)\) return \{ ok: false, error: IFTA_LIMITED/);
    }
    // The files: bill and every terminal together.
    const route = src("src/app/(desk)/export/[kind]/route.ts");
    expect(route).toContain('const IFTA_EXPORTS: ReadonlySet<string> = new Set(["ifta", "ifta-audit", "ifta-monthly"]);');
    expect(route).toMatch(/if \(IFTA_EXPORTS\.has\(params\.kind\)\) \{\n\s+const noBill = await guardRoute\("bill"\);\n\s+if \(noBill\) return noBill;\n\s+if \(await iftaRefused\(\)\) return new Response\(IFTA_LIMITED, \{ status: 403/);
  });
});
