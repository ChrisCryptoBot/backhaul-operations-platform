import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ROLES, can, canAny, type Capability, type Role } from "../src/lib/roles";

/**
 * Who may do what on the desk, action by action. auth-guard.test.ts proves every action asks the member table; roles.test.ts proves what each role may do; this pins which capability each
 * action asks for, then runs the table against the four roles so a person in each office can be told exactly what they may press. A new action that is not in this table fails here until
 * somebody decides which office it belongs to.
 */
const ACTIONS = path.join(__dirname, "..", "src", "app", "(desk)", "actions.ts");
const text = readFileSync(ACTIONS, "utf8").replace(/\r\n/g, "\n");
const needsOf = (name: string): Capability[] | null => {
  const at = text.indexOf(`export async function ${name}(`);
  if (at < 0) return null;
  const m = text.slice(at, at + 600).match(/requireCan\(((?:"\w+"(?:, )?)+)\)/);
  return m ? (m[1]!.split(", ").map((c) => c.replace(/"/g, "")) as Capability[]) : null;
};

/** The capability (or either of two) each action needs. */
const TABLE: Record<string, Capability[]> = {
  // reading and pricing
  setAppearanceAction: ["read"], saveNotifyLevelAction: ["read"], addPushDeviceAction: ["read"], removePushDeviceAction: ["read"], testPushDeviceAction: ["read"], saveNotifyPresetAction: ["read"], saveNotifyHowAction: ["read"], pauseNoticesAction: ["read"], followLoadAction: ["read"], priceQuoteAction: ["read"], listQuotesAction: ["read"], previewImportAction: ["dispatch"],
  // negotiating
  readSampleRateConAction: ["quote"], saveQuoteAction: ["quote"], bookQuoteAction: ["quote"], passQuoteAction: ["quote"], discardQuoteAction: ["quote"],
  // running loads and the fleet
  assignAction: ["dispatch"], assignOptionsAction: ["dispatch"], receiveOptionsAction: ["dispatch"], sendInlineAction: ["dispatch"], assignAndSendAction: ["dispatch"], respondInlineAction: ["dispatch"], retryInlineAction: ["dispatch"], offerTextAction: ["dispatch"], pullAnswersNowAction: ["dispatch"], acknowledgeSignalAction: ["dispatch", "roster", "message", "bill", "payout", "admin"], takeNoticeAction: ["dispatch", "roster", "message", "bill", "payout", "admin"], saveRoleNotifyAction: ["admin"], saveEscalateMinutesAction: ["admin"], clearLinkFlagAction: ["dispatch"], assignFromQueueAction: ["dispatch"], unassignAction: ["dispatch"], recallAction: ["dispatch"], dropAction: ["dispatch"], dropRelayAction: ["dispatch"], receiveAction: ["dispatch"], receiveRelayAction: ["dispatch"], discrepancyAction: ["dispatch"], discrepancyRelayAction: ["dispatch"], acknowledgeDiscrepancyAction: ["dispatch"], sendAction: ["dispatch"], respondAction: ["dispatch"], retryBridgeAction: ["dispatch"], saveTimezoneAction: ["admin"], saveLicenseNeedAction: ["admin"], savePartnerKeysAction: ["admin"], removePartnerKeysAction: ["admin"], beginPartnerSignInAction: ["admin"], signOutPartnerAction: ["admin"], saveAccountingAccountsAction: ["admin"], checkJournalAction: ["bill"], syncAccountingAction: ["bill"], retryPartnerAction: ["admin"], sendTestEventAction: ["admin"], shareLocationAction: ["dispatch"], syncFuelCardsAction: ["dispatch", "bill"], previewFuelImportAction: ["dispatch", "bill"], commitFuelImportAction: ["dispatch", "bill"], removeFuelImportAction: ["dispatch", "bill"], clearFuelFlagAction: ["dispatch", "bill"], clearFuelFlagsAction: ["dispatch", "bill"], reopenFuelFlagAction: ["dispatch", "bill"], calculateIftaAction: ["bill"], previewIftaRatesAction: ["bill"], commitIftaRatesAction: ["bill"], loadSampleIftaRatesAction: ["bill"], clearIftaRatesAction: ["bill"], syncIftaMileageAction: ["bill"], previewMilesImportAction: ["bill"], commitMilesImportAction: ["bill"], clearMilesImportAction: ["bill"], fileIftaReturnAction: ["bill"], reopenIftaReturnAction: ["bill"], saveLeakIntakeAction: ["bill"], cancelAction: ["dispatch"], tonuAction: ["dispatch"],
  rescheduleAction: ["dispatch"], readUploadedRateConAction: ["dispatch"], saveLoadDetailsAction: ["dispatch"], acceptMeasuredMilesAction: ["dispatch"], deleteLoadAction: ["dispatch"], restoreLoadAction: ["dispatch"],
  startTripAction: ["dispatch"], undoStartAction: ["dispatch"], reopenDeliveredAction: ["dispatch"], reopenCancelledAction: ["dispatch"], completeTripAction: ["dispatch"],
  saveDriverAction: ["dispatch"], setDriverActiveAction: ["dispatch"], saveTruckAction: ["dispatch"], setTruckArchivedAction: ["dispatch"], saveTrailerAction: ["dispatch"], setTrailerArchivedAction: ["dispatch"],
  hookTrailerAction: ["dispatch"], assignTrailerAction: ["dispatch"], logCheckCallAction: ["dispatch"], removeCheckCallAction: ["dispatch"], saveCostProfileAction: ["dispatch"], commitImportAction: ["dispatch"], locateHomeBasesAction: ["dispatch"], previewLoadImportAction: ["dispatch"], commitLoadImportAction: ["dispatch"], removeLoadImportAction: ["dispatch"], previewHistoryImportAction: ["dispatch"], commitHistoryImportAction: ["dispatch"], removeHistoryImportAction: ["dispatch"],
  syncEldAction: ["dispatch"], saveFuelCardAction: ["dispatch"], vetCarrierAction: ["dispatch"],
  // shared between the offices
  saveBillingDetailsAction: ["billing_details"], saveCustomerAction: ["dispatch", "billing_details"], checkCustomerAuthorityAction: ["dispatch", "billing_details"], customerMergeOptionsAction: ["admin"], mergeCustomerAction: ["admin"], saveBackSolicitAction: ["admin"], markThreadReadAction: ["message"], retryMessageAction: ["message"], auditThreadPrintAction: ["message"], pullMessagesNowAction: ["read"],
  correctTripAction: ["figures"], confirmStopEvidenceAction: ["figures"], dismissStopEvidenceAction: ["figures"], saveExpensesAction: ["figures"], importFuelAction: ["figures"], removeDocumentAction: ["documents_remove"], setDocumentToDriverAction: ["documents"], decideReceiptAction: ["bill"],
  createLoadClaimAction: ["dispatch", "bill"], updateLoadClaimAction: ["dispatch", "bill"], markClaimStatusLetterAction: ["dispatch", "bill"], removeLoadClaimAction: ["admin"],
  // billing and payroll
  invoiceLoadAction: ["bill"], invoiceLoadsAction: ["bill"], saveFactoringTermsAction: ["admin"], setMoneyMovingAction: ["admin"], createApiKeyAction: ["admin"], revokeApiKeyAction: ["admin"], createWebhookAction: ["admin"], rotateWebhookSecretAction: ["admin"], setWebhookActiveAction: ["admin"], sendWebhookTestAction: ["admin"], replayPartnerEventAction: ["admin"], retryWebhookDeliveryAction: ["admin"], retryPartnerSyncAction: ["admin"], resolvePartnerIssueAction: ["admin"], resetShowcaseAction: ["admin"], runShowcaseStepAction: ["admin"], factoringChargebackAction: ["bill"], sendFactoringBatchAction: ["bill"], retryFactoringBatchAction: ["bill"], cancelFactoringBatchAction: ["bill"], checkFactorStatusAction: ["bill"], applyFactorStatusAction: ["bill"], creditMemoAction: ["bill"], creditMemoOnInvoiceAction: ["bill"], payableInvoicesAction: ["bill"], applyPaymentAction: ["bill"], saveCustomerCreditAction: ["bill"], markCreditRefundedAction: ["bill"], customersWithCreditAction: ["bill"], voidCreditMemoAction: ["writeoff"], issueSupplementalAction: ["bill"], paySupplementalAction: ["bill"], undoSupplementalPaymentAction: ["admin"], voidSupplementalAction: ["admin"], paidAction: ["bill"], voidInvoiceAction: ["admin"], undoPaidAction: ["admin"], chasedAction: ["bill"], waiveDetentionAction: ["bill"], unwaiveDetentionAction: ["bill"], factorInvoiceAction: ["bill"], factoringUpdateAction: ["bill"],
  startSettlementAction: ["bill"], startSettlementsForAction: ["bill"], answerStatementQuestionAction: ["bill"], saveSettlementAction: ["bill"], recordLegMilesAction: ["bill"], decidePayAction: ["bill"], allowWithoutPodAction: ["bill"], finalizeSettlementAction: ["bill"], discardSettlementAction: ["bill"], sendToPayrollAction: ["payout"], markPaidBatchAction: ["payout"], allowPayWithoutTinAction: ["admin"], setWhoFiles1099Action: ["admin"], setEscrowRateAction: ["admin"], resolvePayrollStatusAction: ["admin"], markSettlementPaidAction: ["payout"], saveDriverTaxAction: ["payout"], setLeaseEndAction: ["bill"], setFreightFiguresAction: ["payout"], setPercentCoversAction: ["payout"], saveDeductionAction: ["bill"], setDeductionActiveAction: ["bill"], recordAdvanceAction: ["payout"], setAdvanceActiveAction: ["bill"],
  // money that is gone
  voidSettlementAction: ["writeoff"],
  // the company, the rules, the connections and the team
  saveThresholdsAction: ["admin"], savePaySettingsAction: ["admin"], saveInvoiceSettingsAction: ["admin"], markInvoiceSentAction: ["bill"], emailInvoiceAction: ["bill"], savePayItemsAction: ["admin"], saveSignalSettingsAction: ["admin"], saveCompanyAction: ["admin"], saveIftaIdAction: ["admin"], connectPartnerAction: ["admin"], disconnectPartnerAction: ["admin"], addMemberAction: ["admin"], setMemberRoleAction: ["admin"],
  setMemberGrantsAction: ["admin"], removeMemberAction: ["admin"],
  // who works when and from where (a driver manager or an admin), and the terminal list itself (an admin)
  saveScheduleAction: ["roster"], applyScheduleAction: ["roster"], previewScheduleAction: ["roster"], restoreSchedulesAction: ["roster"], clearScheduleAction: ["roster"], saveTimeOffAction: ["roster"], removeTimeOffAction: ["roster"], setDriversHomeAction: ["roster"], setDriverCodeAction: ["roster"], issueDriverInviteAction: ["roster"], checkDriverLinkAction: ["roster"], endDriverLinkAction: ["roster"],
  addTerminalAction: ["admin"], renameTerminalAction: ["admin"], archiveTerminalAction: ["admin"], addRegionAction: ["admin"], renameRegionAction: ["admin"], archiveRegionAction: ["admin"], setTerminalRegionAction: ["admin"], setMemberScopeAction: ["admin"],
  // the ELD fleet import (an admin), and a dropped trailer's dwell figure (a dispatcher or a billing person; either one)
  importEldFleetAction: ["admin"], adjustTrailerDwellAction: ["dispatch", "bill"], waiveTrailerDwellAction: ["dispatch", "bill"], clearTrailerDwellAction: ["dispatch", "bill"], setLaneTargetAction: ["dispatch", "bill"], saveKpiNoteAction: ["dispatch", "bill"]
};

it("I'm on it lets in exactly the capabilities some item can be acted on with", async () => {
  const { ACT_ANY, NOTIFY_ITEMS } = await import("@/lib/notify-catalog");
  expect([...new Set(NOTIFY_ITEMS.flatMap((i) => ("act" in i && i.act ? [...i.act] : ["dispatch"])))].sort()).toEqual([...ACT_ANY].sort());
  expect(TABLE.takeNoticeAction).toEqual([...ACT_ANY]);
});

describe("every action asks for the capability the table says", () => {
  const names = [...text.matchAll(/^export async function (\w+Action)\(/gm)].map((m) => m[1]!);

  it("has an entry for every action, and no entry for one that is gone", () => {
    expect(names.filter((n) => !(n in TABLE)), "decide which office the new action belongs to, and add it to TABLE").toEqual([]);
    expect(Object.keys(TABLE).filter((n) => !names.includes(n))).toEqual([]);
  });

  it.each(Object.entries(TABLE))("%s needs %j", (name, expected) => {
    expect(needsOf(name)).toEqual(expected);
  });
});

describe("what each office may press", () => {
  const may = (role: Role, grants: string[] = []) => Object.entries(TABLE).filter(([, caps]) => canAny(role, grants, caps)).map(([n]) => n);
  const cannot = (role: Role, grants: string[] = []) => Object.keys(TABLE).filter((n) => !may(role, grants).includes(n));

  it("lets a viewer read, and nothing else", () => {
    // pullMessagesNowAction lets a viewer's Messages page keep redrawing; it looks on the phone link only for someone with "message" (Messages review Q2).
    // Their own notification choices and follows change only what they are told (Alerts review Phase 3).
    expect(may("viewer").sort()).toEqual(["addPushDeviceAction", "followLoadAction", "listQuotesAction", "pauseNoticesAction", "priceQuoteAction", "pullMessagesNowAction", "removePushDeviceAction", "saveNotifyHowAction", "saveNotifyLevelAction", "saveNotifyPresetAction", "setAppearanceAction", "testPushDeviceAction"]);
  });

  it("keeps accounting out of every dispatching action, and in every billing one except admin voids/writeoffs", () => {
    for (const n of ["assignAction", "sendAction", "cancelAction", "startTripAction", "completeTripAction", "saveQuoteAction", "saveDriverAction", "saveTruckAction"]) expect(may("accounting"), n).not.toContain(n);
    for (const n of ["invoiceLoadAction", "paidAction", "factorInvoiceAction", "startSettlementAction", "finalizeSettlementAction", "sendToPayrollAction", "saveCustomerAction", "correctTripAction", "saveExpensesAction", "removeDocumentAction"]) expect(may("accounting"), n).toContain(n);
    for (const n of ["voidSettlementAction", "voidInvoiceAction", "undoPaidAction"]) expect(may("accounting"), n).not.toContain(n);
  });

  it("keeps a dispatcher out of billing and payroll, and gives them the billing office's work only with the grant (never admin voids)", () => {
    for (const n of ["invoiceLoadAction", "paidAction", "startSettlementAction", "finalizeSettlementAction", "sendToPayrollAction"]) {
      expect(may("dispatcher"), n).not.toContain(n);
      expect(may("dispatcher", ["bill"]), n).toContain(n);
    }
    for (const n of ["voidSettlementAction", "voidInvoiceAction", "undoPaidAction", "saveThresholdsAction", "addMemberAction", "setMemberGrantsAction"]) expect(may("dispatcher", ["bill"]), n).not.toContain(n);
    expect(may("dispatcher")).toContain("removeDocumentAction");
    expect(may("driver_manager")).toContain("setDocumentToDriverAction");
    expect(may("driver_manager")).not.toContain("removeDocumentAction");
  });

  it("leaves the company, the rules, the team, invoice/payment voids and the destruction of money to an admin alone", () => {
    for (const r of ROLES.filter((x) => x !== "admin")) {
      for (const n of ["saveThresholdsAction", "saveCompanyAction", "connectPartnerAction", "addMemberAction", "setMemberRoleAction", "setMemberGrantsAction", "removeMemberAction", "voidSettlementAction", "voidInvoiceAction", "undoPaidAction"]) expect(may(r, ["bill"]), `${r} ${n}`).not.toContain(n);
    }
    expect(cannot("admin")).toEqual([]);
    expect(can("admin", [], "writeoff")).toBe(true);
  });
});

describe("the write-off is checked where the money moves, not only on the button", () => {
  it("makes paidAction and paySupplementalAction ask for write-off when asked to write something off", () => {
    for (const fn of ["paidAction", "paySupplementalAction"]) {
      const at = text.indexOf(`export async function ${fn}(`);
      expect(text.slice(at, at + 700), fn).toMatch(/shortAction === "writeoff"\) await requireCan\("writeoff"\)/);
    }
  });
});

describe("the files and the uploads", () => {
  const route = (...p: string[]) => readFileSync(path.join(__dirname, "..", "src", "app", "(desk)", ...p), "utf8");
  it("lets anyone who can read export and download", () => {
    for (const f of [["export", "[kind]", "route.ts"], ["documents", "[id]", "route.ts"]]) expect(route(...f), f.join("/")).toMatch(/guardRoute\("read"\)/);
  });
  it("lets whoever collects documents upload them", () => {
    expect(route("documents", "upload", "route.ts")).toMatch(/guardRoute\("documents"\)/);
  });
});

describe("driver pay is the billing office's (billing_details)", () => {
  const SRC = path.join(__dirname, "..", "src");
  const src = (...p: string[]) => readFileSync(path.join(SRC, ...p), "utf8").replace(/\r\n/g, "\n");

  it("lets an admin, accounting and a dispatcher with the billing grant see it; never a viewer, a plain dispatcher or a driver manager", () => {
    expect(can("admin", [], "billing_details")).toBe(true);
    expect(can("accounting", [], "billing_details")).toBe(true);
    expect(can("dispatcher", ["bill"], "billing_details")).toBe(true);
    expect(can("viewer", [], "billing_details")).toBe(false);
    expect(can("dispatcher", [], "billing_details")).toBe(false);
    expect(can("driver_manager", [], "billing_details")).toBe(false);
    // A grant only widens a dispatcher: a viewer or a driver manager with it still cannot.
    expect(can("viewer", ["bill"], "billing_details")).toBe(false);
    expect(can("driver_manager", ["bill"], "billing_details")).toBe(false);
  });

  it("gates the statements, payroll and 1099 screens, the statement PDF and the pay files on it", () => {
    for (const page of [["settlements", "page.tsx"], ["settlements", "[id]", "page.tsx"], ["payroll", "page.tsx"], ["payroll", "1099", "page.tsx"]]) expect(src("app", "(desk)", ...page), page.join("/")).toMatch(/await requirePage\("billing_details"\)/);
    expect(src("app", "(desk)", "settlements", "[id]", "pdf", "route.ts")).toMatch(/await guardRoute\("billing_details"\)/);
    expect(src("app", "(desk)", "export", "[kind]", "route.ts")).toMatch(/params\.kind === "contractor-1099" \|\| params\.kind === "settlements" \|\| params\.kind === "settlement-lines"\) \{\s+const noTax = await guardRoute\("billing_details"\)/);
  });

  it("shows the Settlements and Payroll links only to someone who may see driver pay, grant included", () => {
    const shell = src("components", "desk", "desk-shell.tsx");
    const nav = src("lib", "nav.ts");
    expect(nav).toContain('{ href: "/settlements", label: "Settlements", code: "ST", billing: true }');
    expect(nav).toContain('{ href: "/payroll", label: "Payroll", code: "PY", billing: true }');
    // The rail's one filter (lib/nav.ts railItems, IFTA review M2) takes the shell's billing.
    expect(nav).toContain("(!i.billing || who.billing)");
    expect(shell).toContain("billing: data.account.billing");
    expect(src("server", "tl", "shell.ts")).toMatch(/const billing = \(await checkAccess\("billing_details"\)\)\.ok/);
  });

  it("gates driver pay rows, margin, settlement links, document removal and admin voids inside the Loads drawer and board", () => {
    const drawer = src("components", "desk", "load-view.tsx");
    const cockpit = src("components", "desk", "load-cockpit.tsx");
    const exp = src("server", "tl", "exports.ts");
    const loadsPage = src("app", "(desk)", "loads", "page.tsx");
    const imp = src("app", "(desk)", "loads", "import", "page.tsx");
    const weekly = src("app", "(desk)", "loads", "import", "weekly", "page.tsx");

    expect(drawer).toContain('may("billing_details") && l.payEstimate != null');
    expect(drawer).toMatch(/may\("billing_details"\)\s*\?\s*moneyRow\(\s*anySettled \? "Driver pay" : "Driver pay \(estimate\)"/);
    expect(drawer).toContain('may("billing_details") ? (\n          <div className="lv-total">');
    expect(drawer).toContain('anySettled && may("billing_details")');
    expect(drawer).toContain('canRemove={may("documents_remove")}');
    // The driver sheet's pay is left out of the payload on the server without billing (not just hidden): see tests/screens-follow-role.test.ts.
    expect(drawer).toContain("getLoadDetail(id, undefined, undefined, { seesPay })");
    expect(drawer).toContain('"admin"\n        )');
    expect(cockpit).toContain("Their pay, estimated:");
    expect(exp).toMatch(/checkAccess\("billing_details"\)/);
    expect(exp).toContain('showDriverPay ? ["Driver pay (estimate)"] : []');
    expect(loadsPage).toContain('checkAccess("dispatch")');
    expect(loadsPage).toContain('{mayDispatch ? <NewLoad /> : null}');
    expect(imp).toMatch(/await requirePage\("dispatch"\);\s+const recent = await listLoadImports/);
    expect(weekly).toMatch(/await requirePage\("dispatch"\);\s+const recent = await listHistoryImports/);
  });
});
