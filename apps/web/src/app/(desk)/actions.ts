"use server";

import { saveBackSolicitMonths, type BackSolicitSave } from "@/server/tl/back-solicit";
import { asLimit } from "@/lib/quote-nearest";
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { beginOAuth, disconnectOAuth, type BeginResult } from "@/server/partners/oauth";
import { originOf } from "@/server/partners/origin";
import { journalFile, saveAccounts, type SaveAccountsResult } from "@/server/partners/accounting";
import type { AccountsForm } from "@/lib/accounting-map";
import { syncAccounting, type AccountingSyncResult } from "@/server/partners/qbo-sync";
import { SLEEP_COOKIE, asSleepMinutes } from "@/lib/appearance";
import { redirect, RedirectType } from "next/navigation";
import { prisma } from "@/lib/db";
import { checkAccess, requireCan } from "@/server/tl/access";
import { decideReceipt, type ReceiptResult } from "@/server/tl/receipts";
import { removeLoadDocument, setDocumentToDriver, type DocResult } from "@/server/tl/documents";
import { addMember, setMemberGrants, removeMember, setMemberRole, type MemberResult } from "@/server/tl/members";
import { assignDriver, dispatchLoad, DispatchError, driverSummaryFor, recordDriverResponse, unassignLoad } from "@/server/tl/dispatch";
import { offerText } from "@/lib/offer-text";
import { isRecallCode } from "@/lib/recall-reasons";
import { reasonsFrom, type Reasons } from "@/lib/assign-reasons";
import { RelayError, acknowledgeDiscrepancy, flagDiscrepancy, receiveHandoff, receiveOptions, recordDrop } from "@/server/tl/relay";
import type { DropInput, MilesSource } from "@/lib/relay";
import { retryBridgeDelivery, retryMessageDelivery } from "@/server/bridge/retry";
import { MESSAGE_RETRY_WORDS, type MessageRetry } from "@/lib/driver-messages";
import { endDriverLinkFromDesk, endLinkOfInactiveDriver, issueDriverInvite, pullDriverLinks } from "@/server/bridge/links";
import { setFleetLicenseNeed } from "@/server/tl/license-need";
import { bridgeConfig } from "@/server/bridge/core";
import { supabaseTransport } from "@/server/bridge/transport";
import { pullAnswersNow, pullMessagesNow } from "@/server/bridge/live";
import { followLoad, noticePerson, pauseNotices, saveNotifyHow, saveNotifyLevel, saveNotifyPreset, takeNotice, type NotifySaved, type TakeResult } from "@/server/tl/notices";
import { addPushDevice, removePushDevice, testPushDevice } from "@/server/tl/push-devices";
import { DEVICE_COOKIE, DEVICE_COOKIE_SECONDS, deviceName } from "@/lib/push";
import { saveEscalateMinutes, saveRoleNotify, type RoleSaved } from "@/server/tl/notify-roles";
import type { LivePullResult } from "@/lib/live-messages";
import { setWorkspaceTimezone } from "@/server/tl/zone-setting";
import type { PayItemForm } from "@/lib/pay-items";
import { savePayItems } from "@/server/tl/pay-items";
import { setWorkspacePaySettings } from "@/server/tl/pay-settings";
import { setInvoiceSettings } from "@/server/tl/invoice-settings";
import { emailInvoice, type EmailInvoiceResult } from "@/server/tl/invoice-email";
import { ZONE_COOKIE } from "@/lib/tz";
import { cancelLoad, recordTonu, reopenCancelled, rescheduleLoad } from "@/server/tl/disruptions";
import { invoiceLoad, markLoadPaid } from "@/server/tl/invoicing";
import { parseCentralLocal } from "@/lib/zoned";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { pickupClock, stopClocksOf } from "@/server/tl/stop-clock";
import { workspaceTimezone } from "@/server/tl/zone";
import { saveThresholds } from "@/server/tl/thresholds";
import { saveLeakIntake, type IntakeSave } from "@/server/tl/leak-intake";
import { clearLinkFlag } from "@/server/tl/link-flags";
import { acknowledgeSignal, saveSignalSettings } from "@/server/tl/signals";
import type { SignalSettings } from "@/lib/signal-settings";
import { saveCompany } from "@/server/tl/company";
import { checkCustomerAuthority, customerMergeOptions, mergeCustomers, saveCustomer, type AuthorityCheckResult, type MergeResult, type SaveCustomerResult } from "@/server/tl/customers";
import { customersWithCredit, markCreditRefunded, saveCustomerCreditTerms, type CreditWho } from "@/server/tl/customer-credit";
import { CUSTOMER_KINDS, type CustomerKind, type CustomerValues } from "@/lib/customer";
import type { CompanyValues } from "@/lib/company";
import { saveKpiNote, setLaneTarget, type InputResult } from "@/server/tl/kpi-inputs";
import { applyScheduleTo, clearSchedule, previewSchedule, removeTimeOff, restoreSchedules, rosterMatchIds, saveSchedule, saveTimeOff, type RestoreResult, type RosterTarget, type SchedulePreview, type ScheduleUndo, type ShiftResult, type TimeOffInput, type TimeOffRemoval } from "@/server/tl/shifts";
import { addTerminal, archiveTerminal, renameTerminal, setDriverCode, setDriversHome, type TerminalResult } from "@/server/tl/terminal-list";
import { recordAdvance, saveDeduction, setAdvanceActive, setDeductionActive, type AdvanceSave, type DeductionSave } from "@/server/tl/deductions";
import { saveCostProfile, saveDriver, saveDriverTax, saveTruck, setDriverActive, setFreightFigures, setPercentCovers, setLeaseEnd, setTruckArchived, type ActResult, type SaveResult } from "@/server/tl/fleet";
import type { DriverTaxValues, DriverValues, ProfileKey, TruckValues } from "@/lib/fleet-forms";
import type { Thresholds } from "@/lib/thresholds";
import type { PayKind } from "@/server/tl/projector";
import { quoteWarnings, readQuote, type QuoteValues } from "@/lib/quote";
import { bookQuote, discardQuote, fitQuote, listQuotes, passQuote, quoteContext, saveQuote, withoutFigures, zonedValues, type BookResult, type FitResult, type PricedFit, type Override, type QuoteContext, type QuoteListRow, type QuoteSave } from "@/server/tl/quote";
import type { LoadEditValues } from "@/lib/load-edit";
import { typedPayment, type InvoiceForm } from "@/lib/invoicing";
import type { CompleteValues, CorrectValues, ExpenseValues, StartValues } from "@/lib/trip";
import { acceptMeasuredMiles, saveLoadDetails, type EditResult } from "@/server/tl/edit";
import { assignFromQueue, assignOptions, payWithoutSeeing, usualPayOf, type AssignOptions, type AssignOutcome } from "@/server/tl/suggest";
import { can, canAny, type Role } from "@/lib/roles";
import type { Identity } from "@/server/tl/identity";

/** Whether this person may see and set driver pay: the billing office's capability (a dispatcher has it only with the "Can also bill" grant). */
const seesPay = (me: Identity) => canAny(me.role, me.grants, ["billing_details"]);
/** Whether the desk's figures on a priced quote (floor, margin, left over, cost a mile, fees) are sent: to someone who quotes or who bills. */
const seesFigures = (me: Identity) => canAny(me.role, me.grants, ["quote", "bill"]);

/**
 * Put what a desk change queued for a driver's phone on the phone now, after the change committed, instead of at the next minute's schedule (which stays the safety net). Best effort and
 * not waited for: a failure is the schedule's to retry. Called only from the actions, so the domain functions stay free of side effects and their tests never race the queue.
 */
function pushSoon(loadId: string) {
  if (!bridgeConfig(process.env as Record<string, string | undefined>)) return;
  const ws = currentWorkspaceId();
  void retryBridgeDelivery(loadId, ws).catch(() => undefined);
}
import { currentTerminal } from "@/server/tl/terminal";
import { payableInvoices, type PayableInvoice } from "@/server/tl/queries";
import { assignTrailerToLoad, hookTrailer, saveTrailer, setTrailerArchived, type AssignTrailerResult, type SaveResult as TrailerSaveResult } from "@/server/tl/trailers";
import { connectPartner, disconnectPartner, retryConnection, type ConnectResult } from "@/server/partners/connections";
import { deleteCredential } from "@/server/partners/credentials";
import { capabilityOf, saveKeysAndConnect, type SaveAndConnect } from "@/server/partners/setup";
import { importEldFleet, type ImportEldResult } from "@/server/partners/eld-import";
import { adjustTrailerDwell, clearTrailerDwell, waiveTrailerDwell, type DwellInput, type DwellResult } from "@/server/tl/dwell";
import { logCheckCall, removeCheckCall, type CheckCallInput, type CheckCallResult } from "@/server/tl/check-calls";
import { refreshLoadPaths } from "@/server/tl/refresh-loads";
import { parsePayRate, readDecimal, readWhole } from "@/lib/numbers";
import { createLoadClaim, markClaimStatusLetter, removeLoadClaim, updateLoadClaim, type ClaimResult } from "@/server/tl/claims";
import type { ClaimCreateInput, ClaimUpdateInput } from "@/lib/claims";
import { addRegion, archiveRegion, renameRegion, setMemberScope, setTerminalRegion, type MemberScopeInput, type RegionResult } from "@/server/tl/regions";
import { sendTestEvent, type TestEventResult } from "@/server/partners/test-event";
import { shareLoadLocation, type ShareResult } from "@/server/partners/tracking";
import { syncFuelCards, type FuelSync } from "@/server/partners/fuel-store";
import { clearFuelFlag, clearFuelFlags, reopenFuelFlag, type FlagReviewResult, type FlagsReviewResult } from "@/server/partners/fuel-flags";
import { commitFuelImport, previewFuelImport, removeFuelImport, type FuelImportMap, type FuelImportPreview, type FuelImportResult, type RemoveFuelImportResult } from "@/server/partners/fuel-import";
import { calculateIfta, type IftaResult } from "@/server/partners/ifta";
import { syncIftaMileage, type IftaMileageSync } from "@/server/partners/ifta-mileage";
import { clearMilesImport, commitMilesImport, previewMilesImport, type ClearMilesImportResult, type MilesImportMap, type MilesImportPreview, type MilesImportResult } from "@/server/partners/ifta-mileage-import";
import { fileIftaReturn, reopenIftaReturn, type FileResult, type ReopenResult } from "@/server/partners/ifta-filing";
import { IFTA_LIMITED, iftaRefused } from "@/server/partners/ifta-access";
import { saveIftaId, type SaveIftaIdResult } from "@/server/partners/ifta-id";
import type { IftaIdValues } from "@/lib/ifta-id";
import { clearIftaRates, commitIftaRates, loadSampleIftaRates, previewIftaRates, type IftaClearResult, type IftaRateImportMap, type IftaRateImportResult, type IftaRatePreview, type IftaSampleResult } from "@/server/partners/ifta-rates";
import { applyFactoringUpdate, factorInvoice, type FactorResult } from "@/server/partners/factoring";
import { syncEld, type SyncResult } from "@/server/partners/eld";
import { importFuelForLoad, saveFuelCard, type FuelCardResult, type SaveFuelCard } from "@/server/partners/fuel-card";
import { vetDriverCarrier, type VetResult } from "@/server/partners/vetting";
import { resolvePayrollStatus, sendToPayroll, type ResolvePayrollInput, type SendResult } from "@/server/partners/payroll";
import { setWhoFiles1099 } from "@/server/tl/form1099";
import { decideNoPay, undecidePay, type DecideResult } from "@/server/tl/pay-decisions";
import { setEscrowRate } from "@/server/tl/escrow-interest";
import { allowPayWithoutTin } from "@/server/tl/tin-block";
import { markThreadRead } from "@/server/tl/messages";
import { auditThreadPrint } from "@/server/tl/message-record";
import { commitImport, locateHomeBases, previewImport, type ImportPreview, type ImportResult, type LocateResult } from "@/server/tl/import";
import { commitHistoryImport, previewHistoryImport, removeHistoryImport, type HistoryImportMap, type HistoryImportPreview, type HistoryImportResult, type RemoveHistoryResult } from "@/server/tl/tracker-import";
import { commitLoadImport, previewLoadImport, removeLoadImport, type LoadImportMap, type LoadImportPreview, type LoadImportResult, type RemoveImportResult } from "@/server/tl/load-import";
import type { ImportKind } from "@/lib/import-csv";
import { deleteLoad, restoreLoad, type RemoveResult } from "@/server/tl/remove";
import { saveBillingDetails, type BillingResult } from "@/server/tl/billing-details";
import type { BillingDetailsValues } from "@/lib/billing-details";
import { completeTrip, correctTrip, reopenDelivered, saveExpenses, startTrip, undoStartTrip, type TripResult } from "@/server/tl/execution";
import type { SupplementalLineInput } from "@/lib/invoicing";
import { issueSupplemental, markInvoiceSent, payInvoiceRecord, undoPaid, undoSupplementalPayment, voidSupplemental, recordChase, recordInvoiceChase, voidInvoice, applyPayment, MAX_REMITTANCE_LINES, type RemittanceLine, type RemittanceOut, invoiceLoads, issueCreditMemo, issueCreditMemoOnRecord, voidCreditMemo, type CreditOut, type InvoiceOut, type MultiInvoiceOut, type PaidOut, type SupplementalOut } from "@/server/tl/invoicing";
import { unwaiveDetention, waiveDetention } from "@/server/tl/detention";
import { saveFactoringTerms, type SaveTermsResult } from "@/server/partners/factoring-terms";
import { setMoneyMoving, type SwitchResult } from "@/server/partners/gates";
import { createApiKey, revokeApiKey, type CreatedKey, type RevokeResult } from "@/server/api/keys";
import { authOn as signInOn, currentActor } from "@/server/tl/identity";
import { resetShowcase, runShowcaseStep, type ShowcaseResult } from "@/server/partners/showcase";
import { isShowcaseStep } from "@/lib/showcase";
import { replayInbound, resolveIssue, retryDelivery, retrySync, type ReplayResult, type RetryResult as DeliveryRetryResult } from "@/server/partners/issues";
import { createEndpoint, rotateEndpointSecret, sendTestEvent as sendWebhookTest, setEndpointActive, type MadeEndpoint, type SwitchedEndpoint, type TestResult as WebhookTestResult } from "@/server/webhooks/endpoints";
import { recordChargeback, type ChargebackResult } from "@/server/partners/factoring";
import { cancelFactoringBatch, retryFactoringBatch, sendFactoringBatch, type BatchResult, type RetryResult } from "@/server/partners/factoring-batch";
import { importFactorStatus, type ImportResult as FactorStatusResult } from "@/server/partners/factor-status-import";
import type { TermsForm } from "@/lib/factoring-terms";
import { confirmStopEvidence, dismissStopEvidence, type ConfirmValues, type DecisionResult } from "@/server/tl/detention-evidence";
import { answerQuestion, type AnswerResult } from "@/server/tl/statement-questions";
import { allowWithoutPod, discardSettlement, finalizeSettlement, markPaidBatch, markSettlementPaid, recordLegMiles, type BatchPaidResult, saveDraft, startSettlement, startSettlementsFor, type StartAllResult, voidSettlement, type Confirmed, type Draft, type SettleResult } from "@/server/tl/settlement";
import { checkAttachment, UPLOAD_MAX_BYTES } from "@/lib/attachments";
import { demoLoginOn } from "@/lib/demo-session";
import { isSupportedMime } from "@/truelane/rate-con/core";
import { readRateCon } from "@/server/ratecon/reader";
import { claimRead, noteRead, readMeter } from "@/server/ratecon/meter";
import { releaseUsage } from "@/server/tl/usage";
import { MAX_RATE_CON_PAGES, pdfPageCount } from "@/lib/pdf-pages";
import { loadSendGaps } from "@/server/tl/readiness";
import { gapsPhrase } from "@/lib/send-readiness";
import type { RateConLoadDraft } from "@/server/ratecon/map";

/**
 * Server actions for the desk. Each one runs the same functions the tests run, then sends the page back with a
 * short note (?note=...) or an error (?error=...) so the result is visible without client state.
 */
function back(loadId: string, key: "note" | "error", text: string): never {
  // Replace, not push: the load may be open in the drawer, and closing it must land on the page beneath, not on the same load again.
  redirect(`/loads/${loadId}?${key}=${encodeURIComponent(text)}`, RedirectType.replace);
}

async function attempt(loadId: string, fn: () => Promise<string>): Promise<never> {
  let note: string;
  try {
    note = await fn();
  } catch (e) {
    if (e instanceof DispatchError || e instanceof RelayError) return back(loadId, "error", e.message);
    throw e;
  }
  revalidatePath("/loads");
  revalidatePath("/dispatch");
  revalidatePath("/alerts");
  revalidatePath("/audit");
  revalidatePath("/planner");
  revalidatePath("/kpi");
  return back(loadId, "note", note);
}

export async function assignAction(formData: FormData) {
  const me = await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  await attempt(loadId, async () => {
    const driverId = String(formData.get("driverId"));
    let kind = String(formData.get("payKind") ?? "");
    let rawRate = String(formData.get("rate") ?? "");
    // Someone who may not see driver pay does not set it: the pay already on the load for this driver, else their usual pay, whatever the form sent (DQ review M2).
    const sees = seesPay(me);
    if (!sees) {
      const usual = await payWithoutSeeing(loadId, driverId);
      if (usual.kind === "missing") throw new DispatchError("no_default_pay", usual.error);
      if (usual.kind === "none") throw new DispatchError("driver_not_found", "That driver is not available.");
      kind = usual.payKind;
      rawRate = usual.rate;
    }
    const rate = parsePayRate(rawRate);
    if (rate == null) throw new DispatchError("bad_pay", "Type the pay rate, above zero.");
    const rawVer = readWhole(String(formData.get("expectedVersion") ?? ""));
    const expected = formData.has("expectedPresent")
      ? {
          assignmentVersion: rawVer != null && Number.isFinite(rawVer) ? rawVer : null,
          driverId: String(formData.get("expectedDriverId") ?? "") || null,
          status: String(formData.get("expectedStatus") ?? "") || null
        }
      : null;
    await assignDriver({
      loadId,
      driverId,
      pay: { kind: kind as PayKind, rate },
      // One box per condition (src/lib/assign-reasons.ts): a reason typed for one never covers another.
      reasons: reasonsFrom((k) => formData.get(k)),
      expected,
      seesPay: sees
    });
    pushSoon(loadId);
    return "Driver assigned. Send it when you are ready.";
  });
}

/**
 * Who could take a load, with the best fits first: the data behind the Assign window on the dispatch queue and the planner. Reads only, but only for someone who may assign: it carries the
 * load's rate and each driver's margin, and nobody else has a use for it.
 */
export async function assignOptionsAction(loadId: string): Promise<AssignOptions | null> {
  const me = await requireCan("dispatch");
  return assignOptions(loadId, undefined, { seesPay: seesPay(me) });
}

/**
 * The Receive form's lists for one load waiting in a yard on the Dispatch queue, read when the dispatcher opens Receive and not for every handoff on every refresh (DQ review M4).
 * Whether pay is shown and which terminals count are decided here from the signed-in person, never taken from the page.
 */
export async function receiveOptionsAction(loadId: string): Promise<ReceiveChoices> {
  const me = await requireCan("dispatch");
  const pay = seesPay(me);
  return { ...(await receiveOptions(loadId, { seesPay: pay })), payHidden: !pay };
}
export type ReceiveChoices = Awaited<ReturnType<typeof receiveOptions>> & { payHidden: boolean };

/** Assign from the queue or the planner. Answers in place (no redirect), and everything that shows a load looks again. */
export async function assignFromQueueAction(input: { loadId: string; driverId: string; payKind: string; rate: string; reasons?: Reasons; expected?: { assignmentVersion: number | null; driverId: string | null; status?: string | null } | null }): Promise<AssignOutcome> {
  const me = await requireCan("dispatch");
  const out = await assignFromQueue(input, { usualPayOnly: !seesPay(me) });
  if (out.ok) {
    // A change of driver or pay takes the old offer off the phone (reassign_old): now, not at the next schedule.
    pushSoon(input.loadId);
    refreshLoads();
  }
  return out;
}

export async function unassignAction(formData: FormData) {
  await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  // A recall (the driver was already sent the load) carries a reason code and an optional note; a driver who was never sent it comes off with neither.
  const code = String(formData.get("reasonCode") ?? "");
  const note = String(formData.get("reasonNote") ?? formData.get("reason") ?? "");
  await attempt(loadId, async () => {
    // A driver who was already rolling empty to the pickup keeps the miles they drove, with where the figure came from (a closed positioning leg, paid at their own cents a mile).
    const rolling = formData.get("rolling") === "1";
    const miles = String(formData.get("milesDriven") ?? "").trim();
    const positioning = rolling ? { milesDriven: miles === "" ? null : Number(miles), milesSource: (String(formData.get("milesSource") ?? "") || null) as MilesSource | null } : undefined;
    await unassignLoad(loadId, note, undefined, undefined, undefined, isRecallCode(code) ? code : null, positioning);
    pushSoon(loadId);
    return code ? "Driver recalled. The load is back in Needs a driver." : "Driver removed. The load is back on the board.";
  });
}

export type InlineActionResult = { ok: true; message: string } | { ok: false; error: string };

async function tryInline(fn: () => Promise<string>): Promise<InlineActionResult> {
  try {
    const message = await fn();
    refreshLoads();
    return { ok: true, message };
  } catch (e) {
    if (e instanceof DispatchError || e instanceof RelayError) return { ok: false, error: e.message };
    throw e;
  }
}

export async function recallAction(formData: FormData): Promise<InlineActionResult> {
  await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  const code = String(formData.get("reasonCode") ?? "");
  const note = String(formData.get("reasonNote") ?? formData.get("reason") ?? "");
  return tryInline(async () => {
    const rolling = formData.get("rolling") === "1";
    const miles = String(formData.get("milesDriven") ?? "").trim();
    const positioning = rolling ? { milesDriven: miles === "" ? null : Number(miles), milesSource: (String(formData.get("milesSource") ?? "") || null) as MilesSource | null } : undefined;
    await unassignLoad(loadId, note, undefined, undefined, undefined, isRecallCode(code) ? code : null, positioning);
    pushSoon(loadId);
    return code ? "Driver recalled. The load is back in Needs a driver." : "Driver removed. The load is back on the board.";
  });
}

const field = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
/** A signed decimal from a form (lat/lng, reefer temperatures, miles, a flat amount): blank is null, anything else unreadable is NaN, which the checks downstream refuse (lib/numbers.ts). */
const numField = (f: FormData, k: string): number | null => readDecimal(field(f, k), { signed: true });
const yesNo = (f: FormData, k: string): boolean | null => (field(f, k) === "yes" ? true : field(f, k) === "no" ? false : null);

/**
 * A drop as the form gave it. Someone who may not see driver pay (no billing capability) sets no leg pay: a flat amount they post is ignored and the
 * leg closes with none, for billing to set on the statement (Chris 2026-12-05).
 */
function dropInputOf(f: FormData, me: Identity): DropInput {
  const pay = seesPay(me);
  return {
    type: field(f, "type"),
    reason: field(f, "reason"),
    locationName: field(f, "locationName") || null,
    lat: numField(f, "lat"),
    lng: numField(f, "lng"),
    slot: field(f, "slot") || null,
    locationSetBy: field(f, "lat") !== "" ? "emergency_pin" : "dispatcher_typed",
    outgoingNext: field(f, "outgoingNext"),
    sealNumber: field(f, "sealNumber") || null,
    reeferSetTemp: numField(f, "reeferSetTemp"),
    reeferActualTemp: numField(f, "reeferActualTemp"),
    reeferFuelPct: numField(f, "reeferFuelPct"),
    conditionOk: yesNo(f, "conditionOk"),
    conditionNotes: field(f, "conditionNotes") || null,
    milesDriven: numField(f, "milesDriven"),
    milesSource: field(f, "milesSource") || null,
    flatPay: pay ? numField(f, "flatPay") : null,
    flatPayLater: !pay
  };
}

/** The pay the next driver at a handoff is saved with: the form's for someone who may see pay, else that driver's usual pay (the assignAction rule); a driver with none is refused with who sets it. */
async function receivePayOf(f: FormData, me: Identity): Promise<{ kind: PayKind; rate: number }> {
  const typed = { kind: field(f, "payKind") as PayKind, rate: readDecimal(field(f, "rate")) ?? Number.NaN };
  if (seesPay(me)) return typed;
  const usual = await usualPayOf(field(f, "driverId"));
  if (usual.kind === "missing") throw new DispatchError("no_default_pay", usual.error);
  if (usual.kind === "pay") return { kind: usual.payKind as PayKind, rate: Number(usual.rate) };
  // A driver not on this desk: nothing typed is kept, and receiveHandoff refuses the driver.
  return { kind: "cpm", rate: 0 };
}

/** The driver left the load at a place (docs/RELAY_DESIGN.md): recorded by the dispatcher for the driver until the phone can do it. The load waits in the yard for the next driver. */
export async function dropAction(formData: FormData) {
  const me = await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  await attempt(loadId, async () => {
    await recordDrop(loadId, dropInputOf(formData, me));
    return "Handoff recorded. The load is waiting in the yard for its next driver.";
  });
}

/** The next driver took the load (their tap, entered by the dispatcher for them until the phone can). */
export async function receiveAction(formData: FormData) {
  const me = await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  await attempt(loadId, async () => {
    await receiveHandoff(field(formData, "handoffId"), {
      driverId: field(formData, "driverId"),
      vehicleId: field(formData, "vehicleId") || null,
      pay: await receivePayOf(formData, me),
      sealMatches: yesNo(formData, "sealMatches"),
      conditionOk: yesNo(formData, "conditionOk"),
      conditionNotes: field(formData, "conditionNotes") || null,
      overrideReason: field(formData, "overrideReason") || null
    });
    pushSoon(field(formData, "loadId"));
    return "Handoff received. The next driver has the load.";
  });
}

/** Something is wrong at the handoff: the baton is frozen as found and custody waits for dispatch. */
export async function discrepancyAction(formData: FormData) {
  await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  await attempt(loadId, async () => {
    await flagDiscrepancy(field(formData, "handoffId"), { notes: field(formData, "notes"), raisedBy: field(formData, "raisedBy") === "incoming_driver" ? "incoming_driver" : "dispatcher" });
    return "Discrepancy recorded. The handoff is frozen as found until it is acknowledged.";
  });
}

export async function dropRelayAction(formData: FormData): Promise<InlineActionResult> {
  const me = await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  return tryInline(async () => {
    await recordDrop(loadId, dropInputOf(formData, me));
    return "Handoff recorded. The load is waiting in the yard for its next driver.";
  });
}

export async function receiveRelayAction(formData: FormData): Promise<InlineActionResult> {
  const me = await requireCan("dispatch");
  return tryInline(async () => {
    await receiveHandoff(field(formData, "handoffId"), {
      driverId: field(formData, "driverId"),
      vehicleId: field(formData, "vehicleId") || null,
      pay: await receivePayOf(formData, me),
      sealMatches: yesNo(formData, "sealMatches"),
      conditionOk: yesNo(formData, "conditionOk"),
      conditionNotes: field(formData, "conditionNotes") || null,
      overrideReason: field(formData, "overrideReason") || null
    });
    pushSoon(field(formData, "loadId"));
    return "Handoff received. The next driver has the load.";
  });
}

export async function discrepancyRelayAction(formData: FormData): Promise<InlineActionResult> {
  await requireCan("dispatch");
  return tryInline(async () => {
    await flagDiscrepancy(field(formData, "handoffId"), {
      notes: field(formData, "notes"),
      raisedBy: field(formData, "raisedBy") === "incoming_driver" ? "incoming_driver" : "dispatcher"
    });
    return "Discrepancy recorded. The handoff is frozen as found until it is acknowledged.";
  });
}

export async function acknowledgeDiscrepancyAction(formData: FormData) {
  await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  await attempt(loadId, async () => {
    await acknowledgeDiscrepancy(field(formData, "handoffId"));
    return "Discrepancy acknowledged. The next driver can take the load.";
  });
}

export async function sendAction(formData: FormData) {
  await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  const sendAnyway = formData.get("sendAnyway") === "1";
  await attempt(loadId, async () => {
    // The server decides what is missing, whatever the page showed. A load that lacks something goes only when the dispatcher says to send anyway.
    const gaps = await loadSendGaps(loadId);
    const missing = gapsPhrase(gaps);
    if (gaps.length > 0 && !sendAnyway) throw new DispatchError("not_ready", `Not ready: still missing ${missing}. Send anyway if the driver has it another way.`);
    await dispatchLoad(loadId, new Date(), gaps.length > 0 ? { sentWithout: missing } : {});
    pushSoon(loadId);
    return gaps.length > 0 ? `Sent without ${missing}.` : "Sent to the driver.";
  });
}

/** Try again to put a load on the driver's phone after it could not be delivered. The same delivery the schedule makes, asked for now. */
export async function retryBridgeAction(formData: FormData) {
  await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  await attempt(loadId, async () => {
    const r = await retryBridgeDelivery(loadId);
    if (r === "nothing") throw new DispatchError("not_sent", "There is nothing waiting to be delivered for this load.");
    return r === "delivered" ? "Delivered to the driver's phone." : "Still could not reach the driver's phone. It will keep trying.";
  });
}

export async function respondAction(formData: FormData) {
  await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  const answer = formData.get("response");
  const response = answer === "declined" ? "declined" : "accepted";
  const note = String(formData.get("note") ?? "").trim();
  await attempt(loadId, async () => {
    // The answer is what was pressed, never a default: a form sent some other way (Enter in the note) answers nothing.
    if (answer !== "accepted" && answer !== "declined") throw new DispatchError("bad_reason", "Press Driver accepts or Driver declines.");
    // A no is kept with its reason: the next dispatcher to look at the load needs to know why.
    if (response === "declined" && note.length < 3) throw new DispatchError("reason_required", "Say why the driver declined. It is kept with the answer.");
    await recordDriverResponse(loadId, response, new Date(), note || undefined);
    // A no closes the offer on a linked driver's phone: sent now, not at the schedule's next run.
    pushSoon(loadId);
    return response === "accepted" ? "Driver accepted." : "Driver declined. Pick another driver.";
  });
}

// ── From the Dispatch queue: the same server steps as the load page, answered in place ───────────────

export type SendOutcome = { ok: true; message: string } | { ok: false; code: string; error: string; missing?: string };

/**
 * Send a load to its driver from the queue: the same checks as `sendAction` (the server decides what is missing, whatever the page showed), answered in place. A load that lacks something
 * goes only with `sendAnyway`, and the audit says what it went without.
 */
export async function sendInlineAction(loadId: string, sendAnyway = false): Promise<SendOutcome> {
  await requireCan("dispatch");
  try {
    const gaps = await loadSendGaps(loadId);
    const missing = gapsPhrase(gaps);
    if (gaps.length > 0 && !sendAnyway) return { ok: false, code: "not_ready", error: `Not ready: still missing ${missing}. Send anyway if the driver has it another way.`, missing };
    await dispatchLoad(loadId, new Date(), gaps.length > 0 ? { sentWithout: missing } : {});
    pushSoon(loadId);
    refreshLoads();
    return { ok: true, message: gaps.length > 0 ? `Sent without ${missing}.` : "Sent to the driver." };
  } catch (e) {
    if (e instanceof DispatchError) return { ok: false, code: e.code, error: e.message };
    throw e;
  }
}

export type AssignSendOutcome = AssignOutcome | { ok: true; sent: boolean; message: string; missing?: string };

/**
 * Assign and send in one press (the Assign window's main button). The assignment is saved first, with every check `assignDriver` makes; then it is sent when nothing is missing. A load that
 * lacks something stays assigned and ready, and the window offers "Send anyway", which sends what was saved (sendInlineAction) and never assigns again.
 */
export async function assignAndSendAction(input: { loadId: string; driverId: string; payKind: string; rate: string; reasons?: Reasons; expected?: { assignmentVersion: number | null; driverId: string | null; status?: string | null } | null }): Promise<AssignSendOutcome> {
  const me = await requireCan("dispatch");
  const out = await assignFromQueue(input, { usualPayOnly: !seesPay(me) });
  if (!out.ok) return out;
  pushSoon(input.loadId);
  refreshLoads();
  try {
    const gaps = await loadSendGaps(input.loadId);
    if (gaps.length > 0) {
      const missing = gapsPhrase(gaps);
      return { ok: true, sent: false, missing, message: `Assigned. Not sent yet: still missing ${missing}.` };
    }
    await dispatchLoad(input.loadId, new Date(), {});
    pushSoon(input.loadId);
    refreshLoads();
    return { ok: true, sent: true, message: "Assigned and sent to the driver." };
  } catch (e) {
    // Assigned, and the send itself refused (a note that repeats the load's money, say): the load stays ready, and says why.
    if (e instanceof DispatchError) return { ok: true, sent: false, message: `Assigned. Not sent: ${e.message}` };
    throw e;
  }
}

/** The driver's answer, recorded by the dispatcher for a driver who answered by phone call (no app): the same rules as `respondAction`, in place. A no needs its reason. */
export async function respondInlineAction(loadId: string, response: string, note: string): Promise<InlineActionResult> {
  await requireCan("dispatch");
  if (response !== "accepted" && response !== "declined") return { ok: false, error: "Press Accepted or Declined." };
  const why = (note ?? "").trim();
  if (response === "declined" && why.length < 3) return { ok: false, error: "Say why the driver declined. It is kept with the answer." };
  return tryInline(async () => {
    await recordDriverResponse(loadId, response, new Date(), why || undefined);
    pushSoon(loadId);
    return response === "accepted" ? "Recorded: the driver accepted." : "Recorded: the driver declined. Pick another driver.";
  });
}

/** Try again to put a load on the driver's phone, from the queue. */
export async function retryInlineAction(loadId: string): Promise<InlineActionResult> {
  await requireCan("dispatch");
  return tryInline(async () => {
    const r = await retryBridgeDelivery(loadId);
    if (r === "nothing") throw new DispatchError("not_sent", "There is nothing waiting to be delivered for this load.");
    return r === "delivered" ? "Delivered to the driver's phone." : "Still could not reach the driver's phone. It will keep trying.";
  });
}

/** The offer as plain text, for a driver without the app: built only from the driver-safe summary (checked before it leaves), so it never carries what the customer pays. */
export async function offerTextAction(loadId: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const me = await requireCan("dispatch");
  try {
    const summary = await driverSummaryFor(loadId);
    // Someone who may not see driver pay copies the offer without the figure (the driver's own phone still shows it to them).
    return { ok: true, text: offerText(summary, await workspaceTimezone(currentWorkspaceId()), seesPay(me)) };
  } catch (e) {
    if (e instanceof DispatchError) return { ok: false, error: e.message };
    throw e;
  }
}

// ── When a load falls through or moves ────────────────────────────────────────────────────────

const text = (formData: FormData, key: string) => String(formData.get(key) ?? "");

export async function cancelAction(formData: FormData) {
  await requireCan("dispatch");
  const loadId = text(formData, "loadId");
  await attempt(loadId, async () => {
    await cancelLoad({ loadId, reason: text(formData, "reason"), note: text(formData, "note") });
    return "Load cancelled. The reason is in the audit log.";
  });
}

export async function tonuAction(formData: FormData) {
  await requireCan("dispatch");
  const loadId = text(formData, "loadId");
  await attempt(loadId, async () => {
    await recordTonu({ loadId, reason: text(formData, "reason"), note: text(formData, "note"), fee: Number(text(formData, "fee")) });
    return "TONU recorded. The fee counts as revenue on the load.";
  });
}

export async function rescheduleAction(formData: FormData) {
  await requireCan("dispatch");
  const loadId = text(formData, "loadId");
  await attempt(loadId, async () => {
    // The new time is typed on the dock's clock at the first selected stop (or the pickup), as the dialog says.
    const ws = currentWorkspaceId();
    const stopIds = formData.getAll("stopIds").map(String).filter(Boolean);
    const clocks = await stopClocksOf(loadId, ws);
    const carrier = await workspaceTimezone(ws);
    const chosen = stopIds.length > 0 ? clocks.filter((c) => stopIds.includes(c.id)) : clocks;
    const zone = pickupClock(chosen.length > 0 ? chosen : clocks, carrier);
    const at = parseCentralLocal(text(formData, "pickup"), zone);
    if (at == null) throw new DispatchError("bad_time", "Pick a date and time for the new time.");
    await rescheduleLoad({
      loadId,
      newPickup: new Date(at),
      reason: text(formData, "reason"),
      note: text(formData, "note"),
      ...(stopIds.length > 0 ? { stopIds } : {})
    });
    return stopIds.length > 0 ? "Selected stops rescheduled." : "Pickup rescheduled. Every stop moved with it.";
  });
}

// ── Rate confirmations ─────────────────────────────────────────────────────────────────────────

/** A draft with its dates as ISO strings, so it can cross the server-action boundary. */
export type DraftDto = Omit<RateConLoadDraft, "stops"> & {
  stops: Array<Omit<RateConLoadDraft["stops"][number], "timeWindowEarliest" | "timeWindowLatest"> & { timeWindowEarliest: string | null; timeWindowLatest: string | null }>;
};

function toDto(d: RateConLoadDraft): DraftDto {
  return { ...d, stops: d.stops.map((s) => ({ ...s, timeWindowEarliest: s.timeWindowEarliest?.toISOString() ?? null, timeWindowLatest: s.timeWindowLatest?.toISOString() ?? null })) };
}

export type ReadResult = { ok: true; source: "demo" | "live"; fileName: string; draft: DraftDto } | { ok: false; reason: string };

/** A sample reading, for the demo desk's two sample buttons only: a live desk never fills a quote with an invented customer. Needs the Quote capability, as filling the form does. */
export async function readSampleRateConAction(fileName: string): Promise<ReadResult> {
  await requireCan("quote");
  if (!demoLoginOn(process.env)) return { ok: false, reason: "no_samples" };
  const out = await readRateCon({ fileName, sample: true, zone: await workspaceTimezone(currentWorkspaceId()) });
  return out.ok ? { ok: true, source: out.source, fileName, draft: toDto(out.draft) } : { ok: false, reason: out.reason };
}

/** A file chosen or dropped on the Quote page, read by the service from its own bytes (whatever it is called). */
export async function readUploadedRateConAction(formData: FormData): Promise<ReadResult> {
  await requireCan("dispatch");
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { ok: false, reason: "empty" };
  if (file.size > UPLOAD_MAX_BYTES) return { ok: false, reason: "too_big" };
  // An uploaded file is a paid read, so its type is taken from the file's own bytes (not from what the browser said it was) and checked before anything is counted or spent.
  const checked = checkAttachment(file.name, file.type, new Uint8Array(await file.arrayBuffer()));
  if (!checked.ok) return { ok: false, reason: checked.code === "too_big" ? "too_big" : "unsupported_file" };
  if (!isSupportedMime(checked.type.mime)) return { ok: false, reason: "unsupported_file" };
  // A PDF with more pages than a rate confirmation has is refused before anything is spent on it.
  if (checked.type.mime === "application/pdf" && pdfPageCount(checked.data) > MAX_RATE_CON_PAGES) return { ok: false, reason: "too_many_pages" };
  if (!process.env.ANTHROPIC_API_KEY) return { ok: false, reason: "no_key" };
  const meter = await readMeter();
  if (!meter.ok) return { ok: false, reason: meter.reason };
  // The claim on paid spend comes before the call and is checked in one step, so a burst of reads cannot all pass; a read that never reaches the service gives it back.
  const claim = await claimRead();
  if (!claim.ok) return { ok: false, reason: claim.reason };
  const out = await readRateCon({ fileName: file.name, mime: checked.type.mime, bytes: checked.data, zone: await workspaceTimezone(currentWorkspaceId()) });
  // A file that never reached the service (no key here, a type it cannot read) cost nothing and is not counted.
  if (out.ok || out.reason === "unreadable" || out.reason === "refused" || out.reason === "upstream_error") await noteRead(out.ok, file.name);
  else await releaseUsage(claim.claim);
  return out.ok ? { ok: true, source: out.source, fileName: file.name, draft: toDto(out.draft) } : { ok: false, reason: out.reason };
}

// ── Drivers and trucks ─────────────────────────────────────────────────────────────────────────

// Called from the forms and buttons on Drivers and Trucks. Every one returns what happened (field errors, or a plain message) rather
// than redirecting, so the form can stay open and say what is wrong.
const refreshFleet = () => revalidatePath("/", "layout");

export async function saveDriverAction(values: Record<string, string>, id: string | null): Promise<SaveResult<keyof DriverValues>> {
  const me = await requireCan("dispatch");
  // How a driver is paid is locked to the billing office once they have a finalized statement (Payroll plan Phase 2); the server checks, the form only explains.
  const out = await saveDriver(values, id, new Date(), { canPayout: can(me.role, me.grants, "payout"), keepPay: !seesPay(me) });
  if (out.ok) refreshFleet();
  return out;
}

/** A driver's 1099 tax profile: the billing office's, as sending pay is (payout). Never the full SSN or EIN: the save refuses more than four digits. */
export async function saveDriverTaxAction(values: Record<string, string>, id: string): Promise<SaveResult<keyof DriverTaxValues>> {
  await requireCan("payout");
  const out = await saveDriverTax(values, id);
  if (out.ok && out.changed) refreshFleet();
  return out;
}

// ── What a person types on the KPI screens: a lane's target rate and the note for the weekly call (dispatch or billing) ──

export async function setLaneTargetAction(lane: string, rate: string): Promise<InputResult> {
  await requireCan("dispatch", "bill");
  const out = await setLaneTarget(lane, rate);
  if (out.ok && out.changed) revalidatePath("/", "layout");
  return out;
}

export async function saveKpiNoteAction(weekKey: string, body: string): Promise<InputResult> {
  await requireCan("dispatch", "bill");
  const out = await saveKpiNote(weekKey, body);
  if (out.ok && out.changed) revalidatePath("/kpi/report");
  return out;
}

// ── Shifts, time off, driver codes and terminals (docs/DRIVER_SHIFTS.md). Shifts and homes are the roster's (a driver manager or an admin); the terminal list itself is an admin's. ──

// Schedules plan 1.2/1.9: each write carries the version the person opened (a schedule's updated time, or "none") and is recorded under their name. The terminal limit is read from the request.
const versionArg = (v: unknown): string | null => (typeof v === "string" && v.length <= 40 ? v : null);
const versionsArg = (v: unknown): Record<string, string> | undefined =>
  v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].length <= 40)) : undefined;

/** Why a shift change is saved over booked freight (Schedules plan Phase 3): text, trimmed and capped; the server requires it only when a conflicting load is live. */
const reasonArg = (r: unknown): string | null => (typeof r === "string" && r.trim() ? r.trim().slice(0, 300) : null);

export async function saveScheduleAction(driverId: string, week: unknown, force = false, version?: unknown, reason?: unknown): Promise<ShiftResult> {
  await requireCan("roster");
  const out = await saveSchedule(driverId, week, { force: force === true, version: versionArg(version), by: currentActor(), reason: reasonArg(reason) });
  if (out.ok) refreshFleet();
  return out;
}

/**
 * Schedules plan 2.3: who a roster change is for, as the browser asks for it: the ticked ids, or `{ all: { q } }` for every driver that matches the screen. A match is resolved on the server with
 * the request's own terminal scope (never one the browser names) and inside the person's limit.
 */
type RosterAsk = string[] | { all: { q?: unknown } };
async function rosterTargetOf(ask: RosterAsk): Promise<RosterTarget> {
  if (Array.isArray(ask)) return { ids: ask.filter((x): x is string => typeof x === "string") };
  const q = typeof ask?.all?.q === "string" ? ask.all.q.slice(0, 80) : "";
  return { match: { q, terminal: await currentTerminal() } };
}

export async function previewScheduleAction(ask: RosterAsk, week: unknown): Promise<SchedulePreview> {
  await requireCan("roster");
  return previewSchedule(await rosterTargetOf(ask), week);
}

export async function applyScheduleAction(ask: RosterAsk, week: unknown, force = false, versions?: unknown, token?: unknown, reason?: unknown): Promise<ShiftResult> {
  await requireCan("roster");
  const target = await rosterTargetOf(ask);
  const out = await applyScheduleTo(target, week, { force: force === true, versions: versionsArg(versions), token: typeof token === "string" ? token.slice(0, 64) : null, by: currentActor(), reason: reasonArg(reason) });
  if (out.ok) refreshFleet();
  return out;
}

/** Undo of a roster change: what it answered (`undo`, `versions`) goes back as it was, only where nothing changed since. */
export async function restoreSchedulesAction(items: ScheduleUndo, versions: unknown): Promise<RestoreResult> {
  await requireCan("roster");
  const out = await restoreSchedules(Array.isArray(items) ? items : [], versionsArg(versions) ?? {}, { by: currentActor() });
  if (out.ok && out.restored > 0) refreshFleet();
  return out;
}

export async function clearScheduleAction(driverId: string, version?: unknown): Promise<ShiftResult> {
  await requireCan("roster");
  const out = await clearSchedule(driverId, { version: versionArg(version), by: currentActor() });
  if (out.ok) refreshFleet();
  return out;
}

export async function saveTimeOffAction(driverId: string, input: TimeOffInput, force = false, version?: unknown, reason?: unknown): Promise<ShiftResult> {
  await requireCan("roster");
  const out = await saveTimeOff(driverId, input, { force: force === true, version: versionArg(version), by: currentActor(), reason: reasonArg(reason) });
  if (out.ok) refreshFleet();
  return out;
}

export async function removeTimeOffAction(driverId: string, which: TimeOffRemoval, force = false, version?: unknown, reason?: unknown): Promise<ShiftResult> {
  await requireCan("roster");
  const out = await removeTimeOff(driverId, which, { force: force === true, version: versionArg(version), by: currentActor(), reason: reasonArg(reason) });
  if (out.ok) refreshFleet();
  return out;
}

export async function setDriversHomeAction(driverIds: RosterAsk, terminal: string | null): Promise<TerminalResult> {
  await requireCan("roster");
  // The same target as a week (Schedules plan 2.3): "every driver that matches" is resolved here; setDriversHome holds each id to the person's terminals again.
  const target = await rosterTargetOf(driverIds);
  const ids = "ids" in target ? target.ids : await rosterMatchIds(target.match);
  const out = await setDriversHome(ids, typeof terminal === "string" ? terminal : null);
  if (out.ok) refreshFleet();
  return out;
}

/** The bridge transport when this server holds the link's keys, else null (the screens then say the link is not switched on). */
const linkTransport = () => {
  const cfg = bridgeConfig(process.env as Record<string, string | undefined>);
  return cfg ? supabaseTransport(cfg) : null;
};

/** Phase 2 step 1: a single-use code for one driver's phone. The code comes back once, for the dispatcher to read out or send; only its hash is kept. */
export async function issueDriverInviteAction(driverId: string, role: string, switches?: { forcedDispatch?: unknown; underAuthority?: unknown; sponsored?: unknown }): Promise<{ ok: true; code: string; expiresAt: string } | { ok: false; error: string }> {
  await requireCan("roster");
  // Only true counts: anything else the browser sends is off (switchesFor reads it again for the role).
  const out = await issueDriverInvite(linkTransport(), { driverId, role, switches: { forcedDispatch: switches?.forcedDispatch === true, underAuthority: switches?.underAuthority === true, sponsored: switches?.sponsored === true } });
  if (!out.ok) return out;
  refreshFleet();
  return { ok: true, code: out.code, expiresAt: out.expiresAt.toISOString() };
}

/** Look on the bridge now for a claimed code (the cron does it every minute; this is the dispatcher not wanting to wait). */
export async function checkDriverLinkAction(): Promise<{ ok: true; linked: number } | { ok: false; error: string }> {
  await requireCan("roster");
  const t = linkTransport();
  if (!t) return { ok: false, error: "The driver link is not switched on for this server yet." };
  try {
    const got = await pullDriverLinks(t);
    refreshFleet();
    return { ok: true, linked: got.linked };
  } catch {
    return { ok: false, error: "The driver link could not be reached. Try again in a minute." };
  }
}

export async function endDriverLinkAction(driverId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireCan("roster");
  const out = await endDriverLinkFromDesk(linkTransport(), { driverId });
  if (out.ok) refreshFleet();
  return out;
}

export async function setDriverCodeAction(id: string, code: string): Promise<TerminalResult> {
  await requireCan("roster");
  const out = await setDriverCode(id, code);
  if (out.ok) refreshFleet();
  return out;
}

export async function addTerminalAction(input: { name: string; city?: string | null; note?: string | null }): Promise<TerminalResult> {
  await requireCan("admin");
  const out = await addTerminal(input);
  if (out.ok) refreshFleet();
  return out;
}

export async function renameTerminalAction(id: string, name: string): Promise<TerminalResult> {
  await requireCan("admin");
  const out = await renameTerminal(id, name);
  if (out.ok) refreshFleet();
  return out;
}

export async function archiveTerminalAction(id: string): Promise<TerminalResult> {
  await requireCan("admin");
  const out = await archiveTerminal(id);
  if (out.ok) refreshFleet();
  return out;
}

// ── A dropped trailer's dwell figure: the company's terms are the start, and a dispatcher or a billing person has the last word (docs/TELEMATICS_RADAR.md). ──

export async function adjustTrailerDwellAction(trailerId: string, input: DwellInput): Promise<DwellResult> {
  await requireCan("dispatch", "bill");
  const out = await adjustTrailerDwell(String(trailerId), input && typeof input === "object" ? input : {});
  if (out.ok) {
    revalidatePath("/trailers", "layout");
    revalidatePath("/leaks");
    revalidatePath("/audit");
  }
  return out;
}

export async function waiveTrailerDwellAction(trailerId: string, note: string | null, stayStartedAt?: string | null): Promise<DwellResult> {
  await requireCan("dispatch", "bill");
  const out = await waiveTrailerDwell(String(trailerId), typeof note === "string" ? note : null, undefined, undefined, undefined, typeof stayStartedAt === "string" ? stayStartedAt : null);
  if (out.ok) {
    revalidatePath("/trailers", "layout");
    revalidatePath("/leaks");
    revalidatePath("/audit");
  }
  return out;
}

export async function clearTrailerDwellAction(trailerId: string, stayStartedAt?: string | null): Promise<DwellResult> {
  await requireCan("dispatch", "bill");
  const out = await clearTrailerDwell(String(trailerId), undefined, undefined, undefined, typeof stayStartedAt === "string" ? stayStartedAt : null);
  if (out.ok) {
    revalidatePath("/trailers", "layout");
    revalidatePath("/leaks");
    revalidatePath("/audit");
  }
  return out;
}

// ── Regions and what a person may see (an admin's): docs/SCOPE.md ──

export async function addRegionAction(input: { name: string; note?: string | null }): Promise<RegionResult> {
  await requireCan("admin");
  const out = await addRegion({ name: String(input?.name ?? ""), note: typeof input?.note === "string" ? input.note : null });
  if (out.ok) refreshFleet();
  return out;
}

export async function renameRegionAction(id: string, name: string): Promise<RegionResult> {
  await requireCan("admin");
  const out = await renameRegion(String(id), String(name ?? ""));
  if (out.ok) refreshFleet();
  return out;
}

export async function archiveRegionAction(id: string): Promise<RegionResult> {
  await requireCan("admin");
  const out = await archiveRegion(String(id));
  if (out.ok) refreshFleet();
  return out;
}

export async function setTerminalRegionAction(terminalId: string, regionId: string | null): Promise<RegionResult> {
  await requireCan("admin");
  const out = await setTerminalRegion(String(terminalId), regionId ? String(regionId) : null);
  if (out.ok) refreshFleet();
  return out;
}

export async function setMemberScopeAction(memberId: string, input: MemberScopeInput): Promise<RegionResult> {
  await requireCan("admin");
  const out = await setMemberScope(String(memberId), { regionIds: Array.isArray(input?.regionIds) ? input.regionIds.map(String) : [], terminals: Array.isArray(input?.terminals) ? input.terminals.map(String) : [] });
  if (out.ok) refreshFleet();
  return out;
}

// ── Check calls on a truck or a trailer: what the driver said, and when, kept with the asset (docs/ASSET_HISTORY.md). ──

export async function logCheckCallAction(input: CheckCallInput): Promise<CheckCallResult> {
  await requireCan("dispatch");
  const clean = input && typeof input === "object" ? input : ({} as CheckCallInput);
  const out = await logCheckCall(clean);
  if (out.ok) {
    revalidatePath("/fleet");
    revalidatePath("/trailers");
    revalidatePath("/loads");
    if (clean.loadId) revalidatePath(`/loads/${String(clean.loadId)}`);
  }
  return out;
}

export async function removeCheckCallAction(id: string): Promise<ActResult> {
  await requireCan("dispatch");
  const out = await removeCheckCall(String(id));
  if (out.ok) {
    revalidatePath("/fleet");
    revalidatePath("/trailers");
    revalidatePath("/loads");
  }
  return out;
}

export async function createLoadClaimAction(loadId: string, input: ClaimCreateInput): Promise<ClaimResult> {
  await requireCan("dispatch", "bill");
  const out = await createLoadClaim(String(loadId), input && typeof input === "object" ? input : ({} as ClaimCreateInput));
  if (out.ok) refreshLoads();
  return out;
}

export async function updateLoadClaimAction(claimId: string, input: ClaimUpdateInput): Promise<ClaimResult> {
  await requireCan("dispatch", "bill");
  const out = await updateLoadClaim(String(claimId), input && typeof input === "object" ? input : ({} as ClaimUpdateInput));
  if (out.ok) refreshLoads();
  return out;
}

export async function markClaimStatusLetterAction(claimId: string): Promise<ClaimResult> {
  await requireCan("dispatch", "bill");
  const out = await markClaimStatusLetter(String(claimId));
  if (out.ok) refreshLoads();
  return out;
}

export async function removeLoadClaimAction(claimId: string): Promise<ClaimResult> {
  await requireCan("admin");
  const out = await removeLoadClaim(String(claimId));
  if (out.ok) refreshLoads();
  return out;
}

/** `phone`: taking a driver out of service also ended their phone link ("unlinked"), or could not reach the bridge to ("not_unlinked"; the deactivation stands). */
export type SetDriverActiveResult = { ok: true; phone?: "unlinked" | "not_unlinked" } | Extract<ActResult, { ok: false }>;

export async function setDriverActiveAction(id: string, active: boolean, leaseEndedOn: string | null = null, reason: string | null = null): Promise<SetDriverActiveResult> {
  await requireCan("dispatch");
  const out = await setDriverActive(id, active, new Date(), { leaseEndedOn: typeof leaseEndedOn === "string" ? leaseEndedOn : null, reason: typeof reason === "string" ? reason : null });
  if (!out.ok) return out;
  // Drivers plan 1.2 (Q1): out of service means no phone link. Ending a link is otherwise the roster's (driver manager), so the dispatcher is told who can finish it if the bridge is down.
  let phone: "unlinked" | "not_unlinked" | undefined;
  if (!active) {
    const ended = await endLinkOfInactiveDriver(linkTransport(), { driverId: id }).catch(() => ({ ok: false as const, error: "" }));
    phone = !ended.ok ? "not_unlinked" : ended.unlinked ? "unlinked" : undefined;
  }
  refreshFleet();
  return phone ? { ok: true, phone } : { ok: true };
}

/** The day a driver's lease ended: it sets when their escrow is due back, so it is the billing office's to correct (bill). */
export async function setLeaseEndAction(id: string, day: string): Promise<ActResult> {
  await requireCan("bill");
  const out = await setLeaseEnd(String(id), String(day ?? ""));
  if (out.ok) refreshFleet();
  return out;
}

/** What this driver's percent covers, or the fleet's setting: the payroll office's (payout), as the rest of the payroll and tax card is. */
export async function setPercentCoversAction(id: string, covers: string | null): Promise<ActResult> {
  await requireCan("payout");
  const out = await setPercentCovers(String(id), covers == null ? null : String(covers));
  if (out.ok) {
    refreshFleet();
    revalidatePath("/settlements", "layout");
  }
  return out;
}

/** Rated freight bill figures on a percent-paid contractor's statements: the payroll office's (payout), as the rest of the payroll and tax card is. */
export async function setFreightFiguresAction(id: string, on: boolean): Promise<ActResult> {
  await requireCan("payout");
  const out = await setFreightFigures(String(id), on === true);
  if (out.ok) refreshFleet();
  return out;
}

export async function saveTruckAction(values: Record<string, string>, id: string | null): Promise<SaveResult<keyof TruckValues>> {
  await requireCan("dispatch");
  const out = await saveTruck(values, id);
  if (out.ok) refreshFleet();
  return out;
}

export async function setTruckArchivedAction(id: string, archived: boolean): Promise<ActResult> {
  await requireCan("dispatch");
  const out = await setTruckArchived(id, archived);
  if (out.ok) refreshFleet();
  return out;
}

export async function saveTrailerAction(values: Record<string, string>, id: string | null): Promise<TrailerSaveResult> {
  await requireCan("dispatch");
  const out = await saveTrailer(values, id);
  if (out.ok) refreshFleet();
  return out;
}

export async function setTrailerArchivedAction(id: string, archived: boolean): Promise<ActResult> {
  await requireCan("dispatch");
  const out = await setTrailerArchived(id, archived);
  if (out.ok) refreshFleet();
  return out;
}

/** Hook a trailer to a tractor (by the tractor's id), or unhook it with an empty id. */
export async function hookTrailerAction(id: string, vehicleId: string): Promise<ActResult> {
  await requireCan("dispatch");
  const out = await hookTrailer(id, vehicleId || null);
  if (out.ok) refreshFleet();
  return out;
}

/** Put a trailer on a load, or take it off with an empty id. */
export async function assignTrailerAction(loadId: string, trailerId: string): Promise<AssignTrailerResult> {
  await requireCan("dispatch");
  const out = await assignTrailerToLoad(loadId, trailerId || null);
  if (out.ok) {
    revalidatePath("/loads", "layout");
    revalidatePath("/trailers", "layout");
  }
  return out;
}

export async function saveCostProfileAction(vehicleId: string, values: Record<string, string>): Promise<SaveResult<ProfileKey> & { floors?: { breakEven: number; survival: number } }> {
  await requireCan("dispatch");
  const out = await saveCostProfile(vehicleId, values);
  if (out.ok) refreshFleet();
  return out;
}

// ── Thresholds (Settings) ──────────────────────────────────────────────────────────────────────

/** Checks and saves the thresholds the form sent. Everything that reads them (alerts, the KPI lines, invoice terms) refreshes. */
export async function saveThresholdsAction(values: Record<string, string>): Promise<{ ok: true; changed: boolean } | { ok: false; errors: Partial<Record<keyof Thresholds, string>> }> {
  await requireCan("admin");
  const out = await saveThresholds(values);
  if (!out.ok) return { ok: false, errors: out.errors };
  revalidatePath("/", "layout");
  return { ok: true, changed: out.changed ?? false };
}

/**
 * Saves the Leak Read intake (docs/LEAK_LEDGER.md): what a mile costs and the detention terms that price imported history in the Leak ledger. For the billing office, the same people who read the ledger,
 * because it decides the dollars on it. Saving what is already stored writes nothing.
 */
export async function saveLeakIntakeAction(values: unknown): Promise<IntakeSave> {
  await requireCan("bill");
  const out = await saveLeakIntake(values);
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

/** Marks what a driver's phone and the desk disagree about on a load as settled, with how. Held to the person's terminals on the server. */
export async function clearLinkFlagAction(loadId: string, reason: string): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireCan("dispatch");
  const out = await clearLinkFlag(String(loadId), String(reason));
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

/**
 * Says someone is on a signal (docs/SIGNALS.md): it leaves the open list until it clears or gets worse. Held to the person's own scope on the server. Anyone who acts on some alert gets in
 * (ACT_ANY in lib/notify-catalog.ts); the signal itself says whether it is theirs (Alerts review 4.2).
 */
export async function acknowledgeSignalAction(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const me = await requireCan("dispatch", "roster", "message", "bill", "payout", "admin");
  const out = await acknowledgeSignal(id, new Date(), currentWorkspaceId(), undefined, { role: me.role, grants: me.grants });
  if (out.ok) {
    revalidatePath("/signals");
    revalidatePath("/audit");
  }
  return out;
}

/** What the desk tells people about and when the weekly report goes (Settings, Rules). */
export async function saveSignalSettingsAction(values: Record<string, string>): Promise<{ ok: true; changed: boolean } | { ok: false; errors: Partial<Record<keyof SignalSettings, string>> }> {
  await requireCan("admin");
  const out = await saveSignalSettings(values);
  if (!out.ok) return { ok: false, errors: out.errors };
  revalidatePath("/settings/rules");
  revalidatePath("/signals");
  return { ok: true, changed: out.changed ?? false };
}

/** The company on invoices and statements. Both sheets read it, so they refresh with the layout. */
export async function saveCompanyAction(values: CompanyValues): Promise<{ ok: true; changed: boolean } | { ok: false; errors: Partial<Record<keyof CompanyValues, string>> }> {
  await requireCan("admin");
  const out = await saveCompany(values);
  if (!out.ok) return { ok: false, errors: out.errors };
  revalidatePath("/", "layout");
  return { ok: true, changed: out.changed ?? false };
}

/** The carrier's IFTA license number and base jurisdiction, printed on the Return CSV (IFTA review Q5): the company's details, so an admin's, like the Company card. */
export async function saveIftaIdAction(values: IftaIdValues): Promise<SaveIftaIdResult> {
  await requireCan("admin");
  const out = await saveIftaId(values && typeof values === "object" ? { licenseNumber: String(values.licenseNumber ?? ""), baseJurisdiction: String(values.baseJurisdiction ?? "") } : { licenseNumber: "", baseJurisdiction: "" });
  if (out.ok && out.changed) revalidatePath("/settings");
  return out;
}

/** Who may pass a customer's credit stop (Invoices review 3.3): a limit needs someone who bills, a hold an admin. */
function creditWhoOf(me: { role: Role; grants: readonly string[] }): CreditWho {
  return { bill: can(me.role, me.grants, "bill"), admin: me.role === "admin" };
}

/** A customer's credit limit and hold (3.3): their own write, for those who bill (an admin bills). Never part of the customer form, so a dispatcher cannot lift a hold to book. */
export async function saveCustomerCreditAction(id: string, input: { limit: string; hold: boolean; holdReason: string; version?: string | null }): Promise<{ ok: true } | { ok: false; error: string; errors?: Record<string, string> }> {
  await requireCan("bill");
  const out = await saveCustomerCreditTerms(String(id), { limit: String(input?.limit ?? ""), hold: input?.hold === true, holdReason: String(input?.holdReason ?? ""), version: input?.version == null ? null : String(input.version) });
  if (out.ok) {
    revalidatePath(`/customers/${id}`);
    revalidatePath("/customers");
    revalidatePath("/audit");
  }
  return out;
}

/** Mark what is left of a customer's credit (or part of it) refunded: the money went back outside the desk (3.2). For those who bill. */
export async function markCreditRefundedAction(creditId: string, input: { amount: string; reason: string }): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireCan("bill");
  const raw = String(input?.amount ?? "").trim();
  let amount: number | undefined;
  if (raw) {
    const typed = typedPayment(raw);
    if (!typed.ok) return { ok: false, error: typed.error };
    amount = typed.amount;
  }
  const out = await markCreditRefunded(String(creditId).slice(0, 40), { amount, reason: String(input?.reason ?? "") });
  if (out.ok) {
    revalidatePath("/customers", "layout");
    revalidatePath("/audit");
  }
  return out;
}

/** The customers with credit left, for Apply a payment's "From a customer's credit" (3.2). */
export async function customersWithCreditAction(): Promise<Array<{ id: string; name: string; left: number }>> {
  await requireCan("bill");
  return customersWithCredit(undefined, await currentTerminal());
}

/** A customer's record. Its name is on loads, so everything that shows a load or a customer looks again. */
export async function saveCustomerAction(values: CustomerValues, id: string | null, version?: string | null): Promise<SaveCustomerResult> {
  await requireCan("dispatch", "billing_details");
  // Within the person's own terminals (saveCustomer reads them when none are passed); `version` is the record as the form read it.
  const out = await saveCustomer(values, id, undefined, undefined, { version: version == null ? null : String(version) });
  if (out.ok && out.changed) refreshLoads();
  return out;
}

/** "Check authority" on a customer's record: FMCSA read again on the server (within the day's allowance) and kept on the record. */
export async function checkCustomerAuthorityAction(id: string): Promise<AuthorityCheckResult> {
  await requireCan("dispatch", "billing_details");
  const out = await checkCustomerAuthority(String(id));
  if (out.ok) refreshLoads();
  return out;
}

/** The records a customer may be merged into, read when the merge dialog opens. Admin only, like the merge. */
export async function customerMergeOptionsAction(id: string): Promise<Array<{ id: string; name: string; mcNumber: string | null; credit: string }>> {
  await requireCan("admin");
  return customerMergeOptions(String(id));
}

/** Merge one customer record into another (Chris, Customers Q3: Admin only: it moves loads across every terminal). */
export async function mergeCustomerAction(sourceId: string, targetId: string, differentMcOk = false): Promise<MergeResult> {
  await requireCan("admin");
  const out = await mergeCustomers(String(sourceId), String(targetId), undefined, undefined, { differentMcOk: differentMcOk === true });
  if (out.ok) refreshLoads();
  return out;
}

/** How far back to look for a shipper first hauled for through a broker before working with it direct (Customers 3c). Admin only; blank is off. */
export async function saveBackSolicitAction(months: string): Promise<BackSolicitSave> {
  await requireCan("admin");
  const out = await saveBackSolicitMonths(String(months ?? ""));
  if (out.ok && out.changed) revalidatePath("/settings");
  return out;
}

// ── Appearance (Settings) ──────────────────────────────────────────────────────────────────────

/** The carrier's own clock. Admin only: it moves where days, weeks and months are counted for everyone on the desk. */
export async function saveTimezoneAction(formData: FormData) {
  await requireCan("admin");
  const out = await setWorkspaceTimezone(formData.get("timezone"));
  if (!out.ok) redirect("/settings?error=" + encodeURIComponent(out.error));
  // The page reads its clock from this cookie, so the person who changed it sees it at once; everyone else is brought to it on their next page (the shell checks it against the desk).
  cookies().set(ZONE_COOKIE, out.zone, { path: "/", maxAge: 60 * 60 * 24 * 365, sameSite: "lax" });
  revalidatePath("/", "layout");
  redirect("/settings?note=" + encodeURIComponent(out.changed ? "Time zone saved." : "That is already the time zone."));
}

/** Workspace defaults for driver pay arrangement (company vs contractor) and per-mile basis (logged vs billable). Admin only. */
export async function savePaySettingsAction(formData: FormData) {
  await requireCan("admin");
  const defaultPayArrangement = formData.get("defaultPayArrangement");
  const payMilesBasis = formData.get("payMilesBasis");
  const podHold = formData.get("podHold");
  const percentCovers = formData.get("percentCovers");
  const out = await setWorkspacePaySettings({
    ...(defaultPayArrangement != null ? { defaultPayArrangement } : {}),
    ...(payMilesBasis != null ? { payMilesBasis } : {}),
    ...(podHold != null ? { podHold } : {}),
    ...(percentCovers != null ? { percentCovers } : {})
  });
  if (!out.ok) redirect("/settings?tab=rules&error=" + encodeURIComponent(out.error));
  revalidatePath("/settings");
  revalidatePath("/drivers");
  revalidatePath("/loads");
  revalidatePath("/settlements");
  redirect("/settings?tab=rules&note=" + encodeURIComponent(out.changed ? "Driver pay defaults saved." : "No changes to driver pay defaults."));
}

/** Which papers a driver must have on file when their own setting is blank (Drivers plan 2.1): the fleet's rule, an admin's. */
export async function saveLicenseNeedAction(formData: FormData) {
  await requireCan("admin");
  const out = await setFleetLicenseNeed(formData.get("defaultLicenseNeed"));
  if (!out.ok) redirect("/settings?tab=rules&error=" + encodeURIComponent(out.error));
  revalidatePath("/settings");
  revalidatePath("/drivers");
  revalidatePath("/loads");
  revalidatePath("/dispatch");
  redirect("/settings?tab=rules&note=" + encodeURIComponent(out.changed ? "Driver papers saved." : "No change to driver papers."));
}

/** The fleet's invoicing rules (Invoices review 2.1): whether a load is invoiced only with its proof of delivery on file. Admin only. */
export async function saveInvoiceSettingsAction(formData: FormData) {
  await requireCan("admin");
  const out = await setInvoiceSettings({ podToInvoice: formData.get("podToInvoice") });
  if (!out.ok) redirect("/settings?tab=rules&error=" + encodeURIComponent(out.error));
  revalidatePath("/settings");
  revalidatePath("/invoices");
  revalidatePath("/loads");
  redirect("/settings?tab=rules&note=" + encodeURIComponent(out.changed ? "Invoicing rule saved." : "No change to the invoicing rule."));
}

export async function setAppearanceAction(formData: FormData) {
  await requireCan("read");
  const jar = cookies();
  const year = 60 * 60 * 24 * 365;
  const sleep = formData.get("sleep");
  if (typeof sleep === "string") jar.set(SLEEP_COOKIE, String(asSleepMinutes(sleep)), { path: "/", maxAge: year, sameSite: "lax" });
  revalidatePath("/", "layout");
  redirect("/settings?note=" + encodeURIComponent("Appearance saved."));
}

// ── Quote ──────────────────────────────────────────────────────────────────────────────────────

/** `stopZones`: the clock at each stop, in order, as the server works it out (the form shows each time on it). */
/** `figures`: whether the floor, margin, left-over and the working came with it (dispatch and billing see them; a viewer or a driver manager gets the verdict in words). */
export type PricedQuote = { ok: true; fit: PricedFit; figures: boolean; context: QuoteContext; warnings: string[]; stopZones: string[] } | { ok: false; stopZones?: string[] };

/** The offer priced as you type: the nearest trucks in the terminals in view (`limit` of them, 25 to start, 25 more at a time), each with the driver who runs it, plus what the desk already knows about the lane and the broker. Writes nothing. */
export async function priceQuoteAction(values: QuoteValues, limit?: number, keepTruckId?: string | null): Promise<PricedQuote> {
  const me = await requireCan("read");
  // Each stop's time is the dock's: its clock is worked out here, from where the stop is, before anything is read.
  const zoned = zonedValues(values, await workspaceTimezone(currentWorkspaceId()));
  const stopZones = zoned.stops.map((s) => s.zone ?? "");
  const input = readQuote(zoned);
  if (!input) return { ok: false, stopZones };
  const terminal = await currentTerminal();
  // Driver pay stays with the people who may see it (the bill capability), as on the Dispatch queue: everyone else gets the same verdict with no pay figure in the answer.
  const [fit, context] = await Promise.all([fitQuote(input, undefined, undefined, terminal, asLimit(limit), keepTruckId ? [String(keepTruckId)] : [], { seesPay: seesPay(me) }), quoteContext(input, undefined, terminal)]);
  // The floor, the margin and the working behind them stay on the server for someone who neither quotes nor bills (Chris, 2026-12-05): not only hidden on the page.
  const figures = seesFigures(me);
  return { ok: true, fit: figures ? fit : withoutFigures(fit), figures, context, warnings: quoteWarnings(input), stopZones };
}

/** Saved quotes, a page at a time, for the list's search and filter. */
export async function listQuotesAction(q: string, status: "open" | "passed" | "all" | "past", offset: number): Promise<{ rows: QuoteListRow[]; total: number }> {
  await requireCan("read");
  return listQuotes(undefined, { q, status, offset }, await currentTerminal());
}

export async function saveQuoteAction(values: QuoteValues, quoteId: string | null, vehicleId: string | null, version?: string | null): Promise<QuoteSave> {
  await requireCan("quote");
  const out = await saveQuote(values, quoteId, vehicleId, undefined, undefined, { version: version ?? null });
  if (out.ok) revalidatePath("/quote");
  return out;
}

/** What booking also carries from the form: the version, the yeses and the reasons asked for (each checked again on the server). */
type BookExtra = { version?: string | null; pastOk?: boolean; hosReason?: string | null; customerKind?: string | null; authorityReason?: string | null; saferChecked?: boolean; creditReason?: string | null };

export async function bookQuoteAction(values: QuoteValues, pick: { vehicleId: string; driverId: string | null }, override: Override | null, quoteId: string | null, extra: BookExtra = {}): Promise<BookResult> {
  const me = await requireCan("quote");
  const out = await bookQuote(values, pick, override, quoteId, undefined, undefined, {
    version: extra.version ?? null,
    pastOk: extra.pastOk === true,
    hosReason: typeof extra.hosReason === "string" ? extra.hosReason.slice(0, 500) : null,
    customerKind: extra.customerKind === "broker" || extra.customerKind === "shipper" || extra.customerKind === "other" ? extra.customerKind : null,
    authorityReason: typeof extra.authorityReason === "string" ? extra.authorityReason.slice(0, 500) : null,
    saferChecked: extra.saferChecked === true,
    // Who passes a credit stop is read from the person's role here, never from the browser.
    creditReason: typeof extra.creditReason === "string" ? extra.creditReason.slice(0, 500) : null,
    creditWho: creditWhoOf(me)
  });
  if (out.ok) {
    for (const path of ["/quote", "/loads", "/dispatch", "/planner", "/alerts", "/audit", "/kpi"]) revalidatePath(path);
    revalidatePath("/", "layout");
  }
  return out;
}

export async function passQuoteAction(id: string, reason: string, notes: string): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireCan("quote");
  const out = await passQuote(id, reason, notes);
  if (out.ok) {
    revalidatePath("/quote");
    revalidatePath("/audit");
    revalidatePath("/kpi/quotes");
  }
  return out;
}

export async function discardQuoteAction(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireCan("quote");
  const out = await discardQuote(id);
  if (out.ok) {
    revalidatePath("/quote");
    revalidatePath("/audit");
  }
  return out;
}

// ── Editing a load, entering a trip, billing ───────────────────────────────────────────────────

/** Everything that shows a load or its money has to look again after one of these. */
function refreshLoads() {
  refreshLoadPaths();
}

export async function saveLoadDetailsAction(loadId: string, values: LoadEditValues, customerKind?: string | null, creditReason?: string | null): Promise<EditResult> {
  const me = await requireCan("dispatch");
  // Only a known kind is passed on; anything else is asked again.
  const kind = (CUSTOMER_KINDS as readonly { key: string }[]).some((k) => k.key === customerKind) ? (customerKind as CustomerKind) : null;
  const out = await saveLoadDetails(loadId, values, undefined, undefined, undefined, { customerKind: kind, creditReason: typeof creditReason === "string" ? creditReason.slice(0, 500) : null, creditWho: creditWhoOf(me) });
  if (out.ok && out.changed) refreshLoads();
  return out;
}

/** "Use" on the road miles a stop change measured: only the miles change, from the load as it stands (see acceptMeasuredMiles). */
export async function acceptMeasuredMilesAction(loadId: string, miles: number, version: string): Promise<EditResult> {
  await requireCan("dispatch");
  const out = await acceptMeasuredMiles(loadId, Number(miles), String(version));
  if (out.ok && out.changed) refreshLoads();
  return out;
}

export async function saveBillingDetailsAction(loadId: string, values: BillingDetailsValues): Promise<BillingResult> {
  await requireCan("billing_details");
  const out = await saveBillingDetails(loadId, values);
  if (out.ok && out.changed) refreshLoads();
  return out;
}

export async function deleteLoadAction(loadId: string, reason: string, note: string): Promise<RemoveResult> {
  await requireCan("dispatch");
  const out = await deleteLoad({ loadId, reason, note });
  if (out.ok) refreshLoads();
  return out;
}

export async function restoreLoadAction(loadId: string): Promise<RemoveResult> {
  await requireCan("dispatch");
  const out = await restoreLoad(loadId);
  if (out.ok) refreshLoads();
  return out;
}

export async function startTripAction(loadId: string, values: StartValues): Promise<TripResult> {
  await requireCan("dispatch");
  const out = await startTrip(loadId, values);
  if (out.ok) refreshLoads();
  return out;
}

export async function undoStartAction(formData: FormData) {
  await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  await attempt(loadId, async () => {
    const out = await undoStartTrip(loadId, String(formData.get("reason") ?? ""));
    if (!out.ok) throw new DispatchError("not_allowed", out.error ?? "That pickup cannot be taken back.");
    return "Pickup taken back. The driver has the load again.";
  });
}

export async function reopenDeliveredAction(formData: FormData) {
  await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  await attempt(loadId, async () => {
    const out = await reopenDelivered(loadId, String(formData.get("reason") ?? ""));
    if (!out.ok) throw new DispatchError("not_allowed", out.error ?? "That delivery cannot be taken back.");
    return "Delivery taken back. The load is on the road again.";
  });
}

export async function reopenCancelledAction(formData: FormData) {
  await requireCan("dispatch");
  const loadId = String(formData.get("loadId"));
  await attempt(loadId, async () => {
    await reopenCancelled({ loadId, reason: String(formData.get("reason") ?? "") });
    return "Reopened. It is back on the board, needing a driver.";
  });
}

export async function completeTripAction(loadId: string, values: CompleteValues): Promise<TripResult> {
  await requireCan("dispatch");
  const out = await completeTrip(loadId, values);
  if (out.ok) refreshLoads();
  return out;
}

export async function correctTripAction(loadId: string, values: CorrectValues): Promise<TripResult & { changed?: boolean }> {
  await requireCan("figures");
  const out = await correctTrip(loadId, values);
  if (out.ok && out.changed) refreshLoads();
  return out;
}

export async function saveExpensesAction(loadId: string, values: ExpenseValues): Promise<TripResult & { changed?: boolean }> {
  await requireCan("figures");
  const out = await saveExpenses(loadId, values);
  if (out.ok && out.changed) refreshLoads();
  return out;
}

export async function invoiceLoadAction(loadId: string, form: InvoiceForm, podOverride?: string | null): Promise<InvoiceOut> {
  await requireCan("bill");
  // "Invoice without POD" (Invoices review 2.1): the reason is checked and audited on the server; anyone who may invoice may give it.
  const out = await invoiceLoad(loadId, { form, podOverride: typeof podOverride === "string" ? podOverride.slice(0, 300) : null });
  if (out.ok) refreshLoads();
  return out;
}

/** One invoice for several delivered loads of the same customer (docs/MONEY_PLAN.md, rule G). The server checks the same-customer rule again; the screen only explains it first. */
export async function invoiceLoadsAction(loadIds: string[], form: { number: string; terms: string; date?: string; podOverride?: string | null }): Promise<MultiInvoiceOut> {
  await requireCan("bill");
  const out = await invoiceLoads(loadIds.slice(0, 60), { number: form.number.slice(0, 40), terms: form.terms.slice(0, 4), date: String(form.date ?? "").slice(0, 10), podOverride: typeof form.podOverride === "string" ? form.podOverride.slice(0, 300) : null });
  if (out.ok) refreshLoads();
  return out;
}

/** Credit part or all of what is owed on an open invoice with a credit memo of its own (rule F). The amount is typed as dollars and cents and checked on the server. */
export async function creditMemoAction(loadId: string, amount: string, reason: string, label: string): Promise<CreditOut> {
  await requireCan("bill");
  const text = amount.trim().replace(/,/g, "");
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(text)) return { ok: false, error: "Type the amount to credit as dollars and cents, like 125.50." };
  const out = await issueCreditMemo(loadId, { amount: Number.parseFloat(text), reason: reason.slice(0, 200), label: label.slice(0, 80) });
  if (out.ok) refreshLoads();
  return out;
}

/** A credit memo on a supplemental invoice, by its record (its parent may be paid already). Typed and checked the same way. */
export async function creditMemoOnInvoiceAction(invoiceId: string, amount: string, reason: string, label: string): Promise<CreditOut> {
  await requireCan("bill");
  const text = amount.trim().replace(/,/g, "");
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(text)) return { ok: false, error: "Type the amount to credit as dollars and cents, like 125.50." };
  const out = await issueCreditMemoOnRecord(String(invoiceId).slice(0, 40), { amount: Number.parseFloat(text), reason: reason.slice(0, 200), label: label.slice(0, 80) });
  if (out.ok) {
    refreshLoads();
    revalidatePath(`/invoices/${invoiceId}`);
  }
  return out;
}

/** Take a credit memo back. A credit is money the customer was told it did not owe, so taking it back is an admin's (the same as a write-off). */
export async function voidCreditMemoAction(memoId: string, reason: string): Promise<CreditOut> {
  await requireCan("writeoff");
  const out = await voidCreditMemo(memoId, reason.slice(0, 200));
  if (out.ok) refreshLoads();
  return out;
}

export async function issueSupplementalAction(invoiceId: string, lines: SupplementalLineInput[], reason = ""): Promise<SupplementalOut> {
  await requireCan("bill");
  const out = await issueSupplemental(invoiceId, lines, { reason: reason.slice(0, 200) });
  if (out.ok) {
    refreshLoads();
    revalidatePath(`/invoices/${invoiceId}`);
    revalidatePath(`/invoices/${out.id}`);
  }
  return out;
}

export async function paySupplementalAction(
  invoiceId: string,
  amount: string,
  paidOn = "",
  method = "",
  shortAction: "balance" | "writeoff" = "balance",
  shortReason = "",
  extra: { reference?: string; payer?: string; shortCode?: string; overLabel?: string; overCredit?: boolean } = {}
): Promise<PaidOut> {
  await requireCan("bill");
  if (shortAction === "writeoff") await requireCan("writeoff");
  const typed = typedPayment(amount);
  if (!typed.ok) return { ok: false, error: typed.error };
  const out = await payInvoiceRecord(invoiceId, new Date(), {
    amount: typed.amount,
    paidOn,
    method,
    shortAction: shortAction === "writeoff" ? "writeoff" : "balance",
    shortReason,
    reference: (extra.reference ?? "").slice(0, 80),
    payer: (extra.payer ?? "").slice(0, 120),
    shortCode: extra.shortCode,
    ...overOf(extra)
  });
  if (out.ok) {
    refreshLoads();
    revalidatePath(`/invoices/${invoiceId}`);
  }
  return out;
}

export async function undoSupplementalPaymentAction(formData: FormData) {
  await requireCan("admin");
  const invoiceId = String(formData.get("invoiceId"));
  const out = await undoSupplementalPayment(invoiceId, String(formData.get("reason") ?? ""));
  if (!out.ok) redirect(`/invoices/${invoiceId}?error=${encodeURIComponent(out.error ?? "That payment cannot be taken back.")}`, RedirectType.replace);
  refreshLoads();
  revalidatePath(`/invoices/${invoiceId}`);
  redirect(`/invoices/${invoiceId}?note=${encodeURIComponent("Payment taken back. The supplemental invoice is out again.")}`, RedirectType.replace);
}

export async function voidSupplementalAction(invoiceId: string, reason: string): Promise<{ ok: boolean; error?: string; number?: string }> {
  await requireCan("admin");
  const out = await voidSupplemental(invoiceId, reason.slice(0, 200));
  if (out.ok) {
    refreshLoads();
    revalidatePath(`/invoices/${invoiceId}`);
  }
  return out;
}

/** The fleet's factoring terms (remit-to, notice wording, advance and fee). An admin's: they decide where customers are told to pay. */
export async function saveFactoringTermsAction(form: TermsForm): Promise<SaveTermsResult> {
  await requireCan("admin");
  const access = await checkAccess("admin");
  const out = await saveFactoringTerms(form, access.ok ? (access.identity.name ?? access.identity.email ?? "Admin") : "Admin");
  if (out.ok && out.changed) {
    revalidatePath("/settings");
    revalidatePath("/invoices");
    revalidatePath("/audit");
  }
  return out;
}

/** An admin allows paying one statement although the contractor has no TIN on file (Payroll plan Phase 3, Q7): backup withholding applies. Audited. */
export async function allowPayWithoutTinAction(id: string, reason: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const me = await requireCan("admin");
  const out = await allowPayWithoutTin(String(id), typeof reason === "string" ? reason : "", me.name || me.email || "Admin", new Date(), currentWorkspaceId());
  if (out.ok) {
    revalidatePath(`/settlements/${id}`);
    revalidatePath("/payroll", "layout");
    revalidatePath("/audit");
  }
  return out;
}

/** Who files the 1099 for contractor pay sent through payroll (Payroll plan Phase 3, Q3): an admin's, audited. */
/** The rate escrow interest is paid at for a quarter (settlements plan 3.2): an admin's. */
export async function setEscrowRateAction(quarter: string, rate: string): Promise<{ ok: true; changed: boolean } | { ok: false; error: string }> {
  const me = await requireCan("admin");
  const out = await setEscrowRate(String(quarter ?? ""), String(rate ?? ""), me.name || me.email || "Admin");
  if (out.ok && out.changed) revalidatePath("/", "layout");
  return out;
}

/** What the fleet pays drivers for detention, layover, an extra stop and a tarp: the rates extras are suggested at. Admin only. */
export async function savePayItemsAction(form: PayItemForm): Promise<{ ok: true; changed: boolean } | { ok: false; errors: Record<string, string> }> {
  await requireCan("admin");
  const out = await savePayItems(form && typeof form === "object" ? form : {});
  if (out.ok && out.changed) revalidatePath("/", "layout");
  return out;
}

export async function setWhoFiles1099Action(choice: string): Promise<{ ok: true; changed: boolean } | { ok: false; error: string }> {
  const me = await requireCan("admin");
  const out = await setWhoFiles1099(String(choice ?? ""), me.name || me.email || "Admin", new Date(), currentWorkspaceId());
  if (out.ok && out.changed) {
    revalidatePath("/payroll", "layout");
    revalidatePath("/audit");
  }
  return out;
}

/** The money-moving switch (Gap 14): an admin's, with a reason, audited. Turning it on also needs the server's counsel sign-off; turning it off never does. */
export async function setMoneyMovingAction(on: boolean, reason: string): Promise<SwitchResult> {
  await requireCan("admin");
  const access = await checkAccess("admin");
  const who = access.ok ? access.identity.name || access.identity.email || "Admin" : "Admin";
  const out = await setMoneyMoving({ on: on === true, reason }, who, new Date(), currentWorkspaceId());
  if (out.ok && out.changed) {
    revalidatePath("/settings");
    revalidatePath("/audit");
  }
  return out;
}

/** A key for the partner read API (Wave 7 step 2): an admin's. The whole key comes back here once and is never kept; the demo desk makes test keys, a signed-in desk live ones. */
export async function createApiKeyAction(label: string, scopes: string[]): Promise<CreatedKey> {
  await requireCan("admin");
  const access = await checkAccess("admin");
  const who = access.ok ? access.identity.name || access.identity.email || "Admin" : "Admin";
  const out = await createApiKey({ label, scopes }, who, new Date(), currentWorkspaceId(), signInOn() ? "live" : "test");
  if (out.ok) {
    revalidatePath("/settings");
    revalidatePath("/audit");
  }
  return out;
}

/** Revoke a read API key: refused from the next request on. An admin's. */
export async function revokeApiKeyAction(id: string): Promise<RevokeResult> {
  await requireCan("admin");
  const access = await checkAccess("admin");
  const who = access.ok ? access.identity.name || access.identity.email || "Admin" : "Admin";
  const out = await revokeApiKey(String(id).slice(0, 64), who, new Date(), currentWorkspaceId());
  if (out.ok && out.changed) {
    revalidatePath("/settings");
    revalidatePath("/audit");
  }
  return out;
}

/** Who an admin action is by, for the audit trail. */
async function adminName(): Promise<string> {
  const access = await checkAccess("admin");
  return access.ok ? access.identity.name || access.identity.email || "Admin" : "Admin";
}
const refreshWebhooks = () => {
  revalidatePath("/settings");
  revalidatePath("/audit");
};

/** An outbound webhook address (Wave 7 step 3): an admin's, on a plan with webhooks. The signing secret comes back here once. */
export async function createWebhookAction(url: string, label: string, events: string[]): Promise<MadeEndpoint> {
  await requireCan("admin");
  const out = await createEndpoint({ url, label, events }, await adminName(), new Date(), currentWorkspaceId());
  if (out.ok) refreshWebhooks();
  return out;
}

/** A new signing secret for a webhook: the old one stops working at once. Shown once. */
export async function rotateWebhookSecretAction(id: string): Promise<MadeEndpoint> {
  await requireCan("admin");
  const out = await rotateEndpointSecret(String(id).slice(0, 64), await adminName(), new Date(), currentWorkspaceId());
  if (out.ok) refreshWebhooks();
  return out;
}

/** Switch a webhook on or off. */
export async function setWebhookActiveAction(id: string, on: boolean): Promise<SwitchedEndpoint> {
  await requireCan("admin");
  const out = await setEndpointActive(String(id).slice(0, 64), on === true, await adminName(), new Date(), currentWorkspaceId());
  if (out.ok && out.changed) refreshWebhooks();
  return out;
}

/** Send a test event to a webhook now. */
export async function sendWebhookTestAction(id: string): Promise<WebhookTestResult> {
  await requireCan("admin");
  const out = await sendWebhookTest(String(id).slice(0, 64), await adminName(), new Date(), currentWorkspaceId());
  if (out.ok) refreshWebhooks();
  return out;
}

const refreshIssues = () => {
  revalidatePath("/partners/issues");
  revalidatePath("/settings");
  revalidatePath("/audit");
};

/** Partner issues (Wave 7 step 4): run a kept company event again, under its own key. An admin's. */
export async function replayPartnerEventAction(id: string): Promise<ReplayResult> {
  await requireCan("admin");
  const out = await replayInbound(String(id).slice(0, 64), await adminName(), new Date(), currentWorkspaceId());
  if (out.ok) refreshIssues();
  return out;
}

/** Partner issues: send a failed or dead webhook delivery again (the same event). An admin's. */
export async function retryWebhookDeliveryAction(id: string): Promise<DeliveryRetryResult> {
  await requireCan("admin");
  const out = await retryDelivery(String(id).slice(0, 64), await adminName(), new Date(), currentWorkspaceId());
  if (out.ok) refreshIssues();
  return out;
}

/** Partner issues: ask a stalled connection again now. An admin's. */
export async function retryPartnerSyncAction(capability: string, provider: string): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireCan("admin");
  const out = await retrySync(String(capability).slice(0, 40), String(provider).slice(0, 40), await adminName(), new Date(), currentWorkspaceId());
  if (out.ok) refreshIssues();
  return out;
}

/** Partner issues: settle an inbound event or an outbound delivery, resolved or dismissed, with a reason. An admin's. */
export async function resolvePartnerIssueAction(kind: string, id: string, resolution: string, note: string): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireCan("admin");
  if (kind !== "inbound" && kind !== "outbound") return { ok: false, error: "Unknown kind of issue." };
  const out = await resolveIssue({ kind, id: String(id).slice(0, 64), resolution: resolution as "resolved" | "dismissed", note }, await adminName(), new Date(), currentWorkspaceId());
  if (out.ok) refreshIssues();
  return out;
}

/** The partner showcase (Wave 7 step 5): start its fleet again. An admin's, and only where the simulator is allowed (the server refuses on a live desk). */
export async function resetShowcaseAction(): Promise<ShowcaseResult> {
  await requireCan("admin");
  return resetShowcase(new Date());
}

/** The partner showcase: run one step of the walkthrough in the showcase fleet. */
export async function runShowcaseStepAction(step: string): Promise<ShowcaseResult> {
  await requireCan("admin");
  if (!isShowcaseStep(step)) return { ok: false, error: "That is not a step of the showcase." };
  return runShowcaseStep(step, new Date());
}

/** Send the invoices that are ready to the factor as one batch of files (schedule of accounts and packets), by the SFTP or email the factoring terms name. */
export async function sendFactoringBatchAction(invoiceIds?: string[]): Promise<BatchResult> {
  await requireCan("bill");
  const access = await checkAccess("bill");
  const out = await sendFactoringBatch({ invoiceIds: invoiceIds?.slice(0, 500), who: access.ok ? (access.identity.name ?? access.identity.email ?? undefined) : undefined, terminal: await currentTerminal() });
  if (out.ok) refreshLoads();
  return out;
}

/** Try a batch that did not reach the factor again. */
export async function retryFactoringBatchAction(batchId: string): Promise<RetryResult> {
  await requireCan("bill");
  const out = await retryFactoringBatch(batchId);
  if (out.ok) refreshLoads();
  return out;
}

/** Give a failed batch's invoices back, so they can go another way. */
export async function cancelFactoringBatchAction(batchId: string, reason: string): Promise<{ ok: boolean; error?: string }> {
  await requireCan("bill");
  const out = await cancelFactoringBatch(batchId, reason.slice(0, 200));
  if (out.ok) refreshLoads();
  return out;
}

/** Read a factor's status file and say what each line would do, writing nothing. */
export async function checkFactorStatusAction(text: string): Promise<FactorStatusResult> {
  await requireCan("bill");
  return importFactorStatus(text, { apply: false });
}

/** Apply a factor's status file: each line through the same steps a webhook takes; lines already true do nothing, so the same file twice changes nothing. */
export async function applyFactorStatusAction(text: string): Promise<FactorStatusResult> {
  await requireCan("bill");
  const out = await importFactorStatus(text, { apply: true });
  if (out.ok && out.counts.apply > 0) {
    refreshLoads();
    revalidatePath("/invoices/factoring");
  }
  return out;
}

/** The factor charged a funded invoice back (the customer did not pay it). */
export async function factoringChargebackAction(loadId: string, reason: string): Promise<ChargebackResult> {
  await requireCan("bill");
  const out = await recordChargeback(loadId, reason.slice(0, 200));
  if (out.ok) refreshLoads();
  return out;
}

/**
 * More than is owed goes through only with what the extra was for: billed as a supplemental line (Invoices review 1.2), or kept as the customer's credit (3.2). Credit wins when both
 * arrive, as the dialog sends one or the other.
 */
function overOf(extra: { overLabel?: string; overCredit?: boolean }): { over?: { label: string } | { credit: true } } {
  if (extra.overCredit === true) return { over: { credit: true } };
  return typeof extra.overLabel === "string" ? { over: { label: extra.overLabel.slice(0, 80) } } : {};
}

/** Mark an invoice paid with the amount that came in; blank means the invoice total. */
export async function paidAction(
  loadId: string,
  amount: string,
  paidOn = "",
  method = "",
  shortAction: "balance" | "writeoff" = "balance",
  shortReason = "",
  extra: { reference?: string; payer?: string; shortCode?: string; overLabel?: string; overCredit?: boolean } = {}
): Promise<PaidOut> {
  await requireCan("bill");
  // Money that will never come in is written off by an admin; a person who only bills records what was received and leaves the rest owing.
  if (shortAction === "writeoff") await requireCan("writeoff");
  const typed = typedPayment(amount);
  if (!typed.ok) return { ok: false, error: typed.error };
  const out = await markLoadPaid(loadId, new Date(), { amount: typed.amount, paidOn, method, shortAction: shortAction === "writeoff" ? "writeoff" : "balance", shortReason, reference: (extra.reference ?? "").slice(0, 80), payer: (extra.payer ?? "").slice(0, 120), shortCode: extra.shortCode, ...overOf(extra) });
  if (out.ok) refreshLoads();
  return out;
}

/** The open invoices a payment can be applied to, for the "Apply a payment" dialog: across every customer, narrowed by the header's terminal. */
export async function payableInvoicesAction(q: string): Promise<PayableInvoice[]> {
  await requireCan("bill");
  return payableInvoices(String(q ?? "").slice(0, 80), undefined, await currentTerminal());
}

/** One payment applied to several invoices, all or none: the reference, payer, day and method typed once, each invoice's share as typed (dollars and cents, read as text). */
export async function applyPaymentAction(input: {
  total: string;
  paidOn: string;
  method: string;
  reference: string;
  payer: string;
  lines: Array<{ loadId?: string | null; invoiceId?: string | null; amount: string }>;
  /** Spend this customer's credit instead (3.2). */
  fromCreditCustomerId?: string | null;
  /** What came in above the shares is kept as this customer's credit (3.2). */
  remainderCustomerId?: string | null;
}): Promise<RemittanceOut> {
  await requireCan("bill");
  const total = typedPayment(input.total);
  if (!total.ok || total.amount === undefined) return { ok: false, error: total.ok ? "Type the amount that came in." : total.error };
  const lines: RemittanceLine[] = [];
  for (const l of (input.lines ?? []).slice(0, MAX_REMITTANCE_LINES + 1)) {
    const share = typedPayment(l.amount);
    if (!share.ok) return { ok: false, error: share.error };
    if (share.amount === undefined || share.amount === 0) continue;
    lines.push({ loadId: l.loadId ? String(l.loadId).slice(0, 40) : undefined, invoiceId: l.invoiceId ? String(l.invoiceId).slice(0, 40) : undefined, amount: share.amount });
  }
  const id = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 40) : null);
  const fromCredit = id(input.fromCreditCustomerId);
  const remainder = fromCredit ? null : id(input.remainderCustomerId);
  const out = await applyPayment({
    total: total.amount,
    paidOn: String(input.paidOn ?? ""),
    method: String(input.method ?? ""),
    reference: String(input.reference ?? ""),
    payer: String(input.payer ?? ""),
    lines,
    fromCredit: fromCredit ? { customerId: fromCredit } : null,
    remainder: remainder ? { customerId: remainder } : null
  });
  if (out.ok) refreshLoads();
  return out;
}

export async function voidInvoiceAction(formData: FormData) {
  await requireCan("admin");
  const loadId = String(formData.get("loadId"));
  await attempt(loadId, async () => {
    const out = await voidInvoice(loadId, String(formData.get("reason") ?? ""));
    if (!out.ok) throw new DispatchError("not_allowed", out.error ?? "That invoice cannot be taken back.");
    return "Invoice taken back. The load is ready to invoice again.";
  });
}

/** The chase memory: on the load's invoice, or, with an invoice id, on a supplemental invoice (chased on its own, whatever its parent's state). */
export async function chasedAction(loadId: string, how: "email" | "phone", invoiceId?: string): Promise<{ ok: boolean; error?: string }> {
  await requireCan("bill");
  const way = how === "phone" ? "phone" : "email";
  const out = invoiceId ? await recordInvoiceChase(String(invoiceId).slice(0, 40), way) : await recordChase(loadId, way);
  if (out.ok) revalidatePath("/invoices");
  return out;
}

/** Record that an invoice went to the customer, how and to whom (Invoices review 2.2). The desk remembers; it sends nothing here. */
/** Email the invoice to the customer through Resend (Invoices review 2.3): the PDF, and the packet when ticked and it fits. For those who bill. */
export async function emailInvoiceAction(invoiceId: string, input: { to: string; withPacket: boolean; confirmFactored: boolean; message: string }): Promise<EmailInvoiceResult> {
  await requireCan("bill");
  const out = await emailInvoice(String(invoiceId).slice(0, 40), {
    to: String(input?.to ?? "").slice(0, 600),
    withPacket: input?.withPacket === true,
    confirmFactored: input?.confirmFactored === true,
    message: String(input?.message ?? "").slice(0, 1000)
  });
  if (out.ok) {
    revalidatePath("/invoices");
    revalidatePath(`/invoices/${invoiceId}`);
    revalidatePath("/audit");
  }
  return out;
}

export async function markInvoiceSentAction(invoiceId: string, via: string, to: string): Promise<{ ok: boolean; error?: string; number?: string }> {
  await requireCan("bill");
  const out = await markInvoiceSent(String(invoiceId).slice(0, 40), { via, to: String(to ?? "").slice(0, 200) });
  if (out.ok) {
    revalidatePath("/invoices");
    revalidatePath(`/invoices/${invoiceId}`);
    revalidatePath("/audit");
  }
  return out;
}

/** A person accepts (or corrects, with why) what the truck's track showed at a stop: the stop's arrival and wait are written through the same correction every other one uses (docs/DETENTION_EVIDENCE.md). */
export async function confirmStopEvidenceAction(evidenceId: string, values: ConfirmValues): Promise<DecisionResult> {
  await requireCan("figures");
  const out = await confirmStopEvidence(evidenceId, values);
  if (out.ok) {
    refreshLoads();
    revalidatePath("/invoices");
    revalidatePath("/detention", "layout");
    revalidatePath("/audit");
  }
  return out;
}

/** A person says the track does not show a wait worth claiming, with why. Writes nothing to the stop. */
export async function dismissStopEvidenceAction(evidenceId: string, reason: string): Promise<DecisionResult> {
  await requireCan("figures");
  const out = await dismissStopEvidence(evidenceId, reason);
  if (out.ok) {
    revalidatePath("/invoices");
    revalidatePath("/detention", "layout");
    revalidatePath("/audit");
  }
  return out;
}

export async function waiveDetentionAction(loadId: string, reason: string): Promise<{ ok: boolean; error?: string }> {
  await requireCan("bill");
  const out = await waiveDetention(loadId, reason);
  if (out.ok) {
    refreshLoads();
    revalidatePath("/invoices");
  }
  return out;
}

export async function unwaiveDetentionAction(loadId: string, reason: string): Promise<{ ok: boolean; error?: string }> {
  await requireCan("bill");
  const out = await unwaiveDetention(loadId, reason);
  if (out.ok) {
    refreshLoads();
    revalidatePath("/invoices");
  }
  return out;
}

export async function undoPaidAction(formData: FormData) {
  await requireCan("admin");
  const loadId = String(formData.get("loadId"));
  await attempt(loadId, async () => {
    const out = await undoPaid(loadId, String(formData.get("reason") ?? ""));
    if (!out.ok) throw new DispatchError("not_allowed", out.error ?? "That payment cannot be taken back.");
    return "Payment taken back. The invoice is out again.";
  });
}

// ── Driver statements ──────────────────────────────────────────────────────────────────────────

function refreshSettlements(id?: string) {
  for (const path of ["/settlements", "/audit", "/loads", "/drivers"]) revalidatePath(path);
  if (id) revalidatePath(`/settlements/${id}`);
  revalidatePath("/", "layout");
}

export async function startSettlementAction(input: { driverId: string; start: string; end: string }): Promise<SettleResult> {
  await requireCan("bill");
  const out = await startSettlement(input);
  if (out.ok) refreshSettlements();
  return out;
}

/** Settlements plan 5.1: start a draft for every driver owed for the period, a chunk at a time (the page calls again with `next` until it is null). Nothing is finalized. */
export async function startSettlementsForAction(input: { start: string; end: string; cursor?: number }): Promise<StartAllResult> {
  await requireCan("bill");
  const out = await startSettlementsFor({ start: String(input.start ?? ""), end: String(input.end ?? ""), cursor: typeof input.cursor === "number" ? input.cursor : 0 });
  if (out.ok && out.started.length > 0) refreshSettlements();
  return out;
}

export async function saveSettlementAction(id: string, draft: Draft): Promise<SettleResult> {
  await requireCan("bill");
  const out = await saveDraft(id, draft);
  if (out.ok) refreshSettlements(id);
  return out;
}

/** "No driver pay owed" on a TONU, a cancelled run or a leg, with why; or that taken back (bill: it decides what a driver is paid). */
export async function decidePayAction(driverId: string, loadId: string, reason: string | null): Promise<DecideResult> {
  const me = await requireCan("bill");
  const out = reason == null ? await undecidePay(String(driverId), String(loadId)) : await decideNoPay(String(driverId), String(loadId), String(reason), me.name || me.email || "");
  if (out.ok) refreshSettlements();
  return out;
}

/** Let a load held for its proof of delivery onto a draft, with why (bill: it is pay going out early). */
export async function allowWithoutPodAction(id: string, loadId: string, reason: string): Promise<SettleResult> {
  const me = await requireCan("bill");
  const out = await allowWithoutPod(String(id), String(loadId), String(reason), me.name || me.email || "");
  if (out.ok) refreshSettlements(id);
  return out;
}

/** Settlements plan Phase 6: answer a driver's question about a statement line (Q-D: anyone with the billing grant). The answer reaches the phone on the next bridge run. */
export async function answerStatementQuestionAction(id: string, answer: string): Promise<AnswerResult> {
  const me = await requireCan("bill");
  const out = await answerQuestion(String(id), String(answer ?? ""), me.name || me.email || "");
  if (out.ok) {
    refreshSettlements();
    revalidatePath("/settlements/[id]", "page");
    revalidatePath("/payroll");
  }
  return out;
}

/** The miles of a relay leg that has none, or the wrong ones: they decide what its driver is paid, so it is the billing office's (bill). */
export async function recordLegMilesAction(loadLegId: string, miles: string): Promise<SettleResult> {
  await requireCan("bill");
  const out = await recordLegMiles(String(loadLegId), String(miles));
  if (out.ok) refreshSettlements();
  return out;
}

export async function finalizeSettlementAction(id: string, draft: Draft, confirmed: Confirmed = null, confirmNegative = false, confirmEstimate = false): Promise<SettleResult> {
  await requireCan("bill");
  // What the person was looking at, as sent from the browser: a total, or a total and the statement line by line. Anything else is taken as nothing seen (the server works it all out again).
  const seen: Confirmed =
    typeof confirmed === "number" && Number.isFinite(confirmed)
      ? confirmed
      : confirmed && typeof confirmed === "object" && typeof confirmed.total === "number" && Number.isFinite(confirmed.total)
        ? { total: confirmed.total, lines: typeof confirmed.lines === "string" ? confirmed.lines : null }
        : null;
  const out = await finalizeSettlement(id, draft, new Date(), undefined, seen, confirmNegative === true, undefined, confirmEstimate === true);
  if (out.ok) refreshSettlements(id);
  return out;
}

/** Approve or decline a receipt a driver sent, or put the decision back (bill: it is money on a statement). */
export async function decideReceiptAction(id: string, to: "approved" | "declined" | "submitted", reason: string | null = null): Promise<ReceiptResult> {
  await requireCan("bill");
  const out = await decideReceipt(String(id), to, reason);
  if (out.ok) revalidatePath("/settlements", "layout");
  return out;
}

/** A driver's recurring deductions and escrow: part of making their statements (bill). */
export async function saveDeductionAction(values: Record<string, string>, driverId: string, id: string | null): Promise<DeductionSave> {
  await requireCan("bill");
  const out = await saveDeduction(values, driverId, id);
  if (out.ok && out.changed) revalidatePath("/", "layout");
  return out;
}

export async function setDeductionActiveAction(id: string, active: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireCan("bill");
  const out = await setDeductionActive(id, active);
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

/** Money given to a driver ahead of their pay: money out, so payout's act, like marking a statement paid. */
export async function recordAdvanceAction(values: Record<string, string>, driverId: string): Promise<AdvanceSave> {
  await requireCan("payout");
  const out = await recordAdvance(values, driverId);
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

/** Pause or resume an advance's repayment: part of making statements (bill). */
export async function setAdvanceActiveAction(id: string, active: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireCan("bill");
  const out = await setAdvanceActive(id, active);
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

export async function markSettlementPaidAction(id: string, paidOn: string, method: string, reference?: string): Promise<SettleResult> {
  await requireCan("payout");
  const out = await markSettlementPaid(id, { paidOn, method, reference: typeof reference === "string" ? reference : undefined });
  if (out.ok) refreshSettlements(id);
  return out;
}

export async function voidSettlementAction(id: string, reason: string): Promise<SettleResult> {
  await requireCan("writeoff");
  const out = await voidSettlement(id, reason);
  if (out.ok) refreshSettlements(id);
  return out;
}

export async function discardSettlementAction(id: string, reason: string): Promise<SettleResult> {
  await requireCan("bill");
  const out = await discardSettlement(id, String(reason ?? ""));
  if (out.ok) refreshSettlements();
  return out;
}

// ── Bulk import of trucks and drivers ──────────────────────────────────────────────────────────

const asKind = (k: unknown): ImportKind | null => (k === "trucks" || k === "drivers" || k === "trailers" ? k : null);

/** Reads a CSV and says what would be imported and what would not. Writes nothing. Drivers plan 3.1: it reads the fleet's trucks and drivers to check the file, so it asks what the import asks. */
export async function previewImportAction(kind: ImportKind, text: string): Promise<ImportPreview> {
  const me = await requireCan("dispatch");
  const k = asKind(kind);
  if (!k || typeof text !== "string") return { ok: false, error: "That is not a file the desk can read." };
  return previewImport(k, text, undefined, { canSetPayrollId: can(me.role, me.grants, "payout") });
}

/** Imports the rows that pass, 500 at a time, with one entry in the audit log. */
export async function commitImportAction(kind: ImportKind, text: string, fileName: string): Promise<ImportResult> {
  const me = await requireCan("dispatch");
  const k = asKind(kind);
  if (!k || typeof text !== "string") return { ok: false, error: "That is not a file the desk can read." };
  // Payroll ids in the file are taken only from someone who can pay drivers (Payroll plan Phase 2).
  const out = await commitImport(k, text, typeof fileName === "string" ? fileName : "", new Date(), undefined, { canSetPayrollId: can(me.role, me.grants, "payout") });
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

/** Reads a CSV of finished loads against the column match and says what would be imported, what is already on the desk and what is wrong. Writes nothing. */
export async function previewLoadImportAction(text: string, mapping: LoadImportMap | null): Promise<LoadImportPreview> {
  await requireCan("dispatch");
  if (typeof text !== "string") return { ok: false, error: "That is not a file the desk can read." };
  return previewLoadImport(text, mapping && typeof mapping === "object" ? mapping : null);
}

/** Imports the loads that pass as finished loads marked with their batch, with one entry in the audit log. */
export async function commitLoadImportAction(text: string, mapping: LoadImportMap | null, fileName: string): Promise<LoadImportResult> {
  await requireCan("dispatch");
  if (typeof text !== "string") return { ok: false, error: "That is not a file the desk can read." };
  const out = await commitLoadImport(text, mapping && typeof mapping === "object" ? mapping : null, typeof fileName === "string" ? fileName : "");
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

/** Takes a whole import away again (its loads are deleted, and can be restored one by one from the Deleted loads list). */
export async function removeLoadImportAction(batchId: string): Promise<RemoveImportResult> {
  await requireCan("dispatch");
  const out = await removeLoadImport(typeof batchId === "string" ? batchId : "");
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

/** Reads a weekly-tracker CSV against the column match and says what would be imported as history, what is already there and what is wrong. Writes nothing. */
export async function previewHistoryImportAction(text: string, mapping: HistoryImportMap | null): Promise<HistoryImportPreview> {
  await requireCan("dispatch");
  if (typeof text !== "string") return { ok: false, error: "That is not a file the desk can read." };
  return previewHistoryImport(text, mapping && typeof mapping === "object" ? mapping : null);
}

/** Imports the lane-weeks that pass as imported history (never as loads), with one entry in the audit log. */
export async function commitHistoryImportAction(text: string, mapping: HistoryImportMap | null, fileName: string): Promise<HistoryImportResult> {
  await requireCan("dispatch");
  if (typeof text !== "string") return { ok: false, error: "That is not a file the desk can read." };
  const out = await commitHistoryImport(text, mapping && typeof mapping === "object" ? mapping : null, typeof fileName === "string" ? fileName : "");
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

/** Takes a whole weekly-history import away again. */
export async function removeHistoryImportAction(batchId: string): Promise<RemoveHistoryResult> {
  await requireCan("dispatch");
  const out = await removeHistoryImport(typeof batchId === "string" ? batchId : "");
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

/** Finds the next few trucks' home bases on the map; the screen calls it again with `next` until there is none. */
export async function locateHomeBasesAction(after: string | null): Promise<LocateResult> {
  await requireCan("dispatch");
  const out = await locateHomeBases(typeof after === "string" ? after : null);
  if (out.located > 0) revalidatePath("/fleet");
  return out;
}

// ── Partner companies (factoring, ELD, fuel cards, carrier vetting, payroll) ───────────────────

/** The factor's answer, entered by hand until a webhook is connected (the status only moves one allowed step; see FACTORING_NEXT). */
export async function factoringUpdateAction(loadId: string, status: string): Promise<{ ok: boolean; error?: string }> {
  await requireCan("bill");
  const moved = await applyFactoringUpdate(loadId, status, null);
  if (moved) refreshLoads();
  return moved ? { ok: true } : { ok: false, error: "That is not a step this invoice can take from where it is. Reload to see its status." };
}

export async function factorInvoiceAction(loadId: string, sendAnyway: boolean): Promise<FactorResult> {
  await requireCan("bill");
  const out = await factorInvoice(loadId, { sendAnyway: sendAnyway === true });
  if (out.ok) {
    revalidatePath("/invoices", "layout");
    revalidatePath("/audit");
  }
  return out;
}

export async function syncEldAction(): Promise<SyncResult> {
  await requireCan("dispatch");
  const out = await syncEld();
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

/** Reads a trip's fuel from the truck's card. Writes nothing to the load: the screen decides whether to put the total in the box. */
export async function importFuelAction(loadId: string): Promise<FuelCardResult> {
  await requireCan("figures");
  return importFuelForLoad(loadId);
}

export async function saveFuelCardAction(vehicleId: string, provider: string, accountId: string): Promise<SaveFuelCard> {
  await requireCan("dispatch");
  const out = await saveFuelCard(vehicleId, String(provider ?? ""), String(accountId ?? ""));
  if (out.ok) refreshFleet();
  return out;
}

export async function vetCarrierAction(driverId: string): Promise<VetResult> {
  await requireCan("dispatch");
  const out = await vetDriverCarrier(driverId);
  if (out.ok) refreshFleet();
  return out;
}

/** Mark the ticked statements paid at once (Payroll plan Phase 4): the run paid outside the desk, with one date, method and reference. All or nothing; audited. */
export async function markPaidBatchAction(statementIds: string[], paidOn: string, method: string, reference?: string): Promise<BatchPaidResult> {
  const me = await requireCan("payout");
  const out = await markPaidBatch(Array.isArray(statementIds) ? statementIds : [], { paidOn: String(paidOn ?? ""), method: String(method ?? ""), reference: typeof reference === "string" ? reference : undefined }, new Date(), currentWorkspaceId(), undefined, me.name || me.email || "");
  if (out.ok) {
    refreshSettlements();
    revalidatePath("/payroll", "layout");
  }
  return out;
}

export async function sendToPayrollAction(statementIds: string[], checkDate?: string): Promise<SendResult> {
  await requireCan("payout");
  const out = await sendToPayroll(Array.isArray(statementIds) ? statementIds.filter((i) => typeof i === "string") : [], new Date(), currentWorkspaceId(), undefined, { checkDate: typeof checkDate === "string" ? checkDate : null });
  if (out.ok || out.code === "upstream_error" || out.code === "rejected") {
    refreshSettlements();
    revalidatePath("/payroll", "layout");
  }
  return out;
}

/** Admin escape hatch to resolve an unconfirmed or stuck payroll statement without bypassing duplicate-pay locks. */
export async function resolvePayrollStatusAction(id: string, input: ResolvePayrollInput): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  await requireCan("admin");
  const clean: ResolvePayrollInput = {
    resolution: input?.resolution,
    reference: typeof input?.reference === "string" ? input.reference : undefined,
    paidOn: typeof input?.paidOn === "string" ? input.paidOn : undefined,
    reason: typeof input?.reason === "string" ? input.reason : ""
  };
  const out = await resolvePayrollStatus(String(id), clean);
  if (out.ok) {
    refreshSettlements(id);
    revalidatePath("/payroll", "layout");
  }
  return out;
}

export async function connectPartnerAction(capability: string, provider: string, accountLabel: string | null): Promise<ConnectResult> {
  await requireCan("admin");
  const out = await connectPartner(String(capability), String(provider), accountLabel);
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

/** Save this fleet's own keys for a company (sealed on the server; nothing comes back but whether it worked). Admin only. */
export async function savePartnerKeysAction(provider: string, values: Record<string, string>): Promise<SaveAndConnect & { imported?: ImportEldResult }> {
  await requireCan("admin");
  const clean: Record<string, string> = {};
  if (values && typeof values === "object") for (const [k, v] of Object.entries(values)) if (typeof v === "string") clean[String(k)] = v;
  const out = await saveKeysAndConnect(String(provider), clean);
  if (!out.ok) return out;
  // A test key on an ELD is the whole setup: the fleet it lists is added as trucks and drivers and read for where they are, so the radar lights up at once (docs/TELEMATICS_RADAR.md).
  const imported = out.sandbox && out.connected && capabilityOf(String(provider)) === "eld" ? await importEldFleet() : undefined;
  revalidatePath("/settings");
  if (imported?.ok) revalidatePath("/", "layout");
  return imported ? { ...out, imported } : out;
}

/** Read the connected ELD's whole fleet again and add any truck or driver the desk does not have yet. Nothing the desk has is changed. Admin only. */
export async function importEldFleetAction(): Promise<ImportEldResult> {
  await requireCan("admin");
  const out = await importEldFleet();
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

export async function removePartnerKeysAction(provider: string): Promise<{ ok: true; removed: boolean }> {
  await requireCan("admin");
  const removed = await deleteCredential(String(provider));
  revalidatePath("/settings");
  return { ok: true, removed };
}

/** After a run of failed calls: clear the failures and ask again at once. */
export async function retryPartnerAction(capability: string, provider: string): Promise<ConnectResult> {
  await requireCan("admin");
  const out = await retryConnection(String(capability), String(provider));
  if (out.ok) revalidatePath("/settings");
  return out;
}

/** The demo's one-click proof: a signed simulator event through the real receiver (or a simulated ELD read). Admin only; refuses unless the keys run the simulator. */
export async function sendTestEventAction(capability: string, provider: string): Promise<TestEventResult> {
  await requireCan("admin");
  const out = await sendTestEvent(String(capability), String(provider));
  if (out.ok) revalidatePath("/", "layout");
  return out;
}

/** Share a load's location with the connected tracking company, or stop. Starting needs the carrier's yes for this load in the same call. */
export async function shareLocationAction(loadId: string, share: boolean, optIn: boolean): Promise<ShareResult> {
  await requireCan("dispatch");
  const out = await shareLoadLocation(String(loadId), Boolean(share), Boolean(optIn));
  if (out.ok) revalidatePath(`/loads/${String(loadId)}`);
  return out;
}

/** Read the last days of card purchases for every truck with a card. Dispatch or billing. */
export async function syncFuelCardsAction(days: number): Promise<FuelSync> {
  await requireCan("dispatch", "bill");
  const out = await syncFuelCards(Number.isFinite(days) ? days : 30);
  if (out.ok) revalidatePath("/fuel");
  return out;
}

/** Reads a fuel CSV and says what an import would do: the column match, every row checked, nothing written. Dispatch or billing, as reading the cards is. */
export async function previewFuelImportAction(text: string, mapping: FuelImportMap | null): Promise<FuelImportPreview> {
  await requireCan("dispatch", "bill");
  if (typeof text !== "string") return { ok: false, error: "That is not a file the desk can read." };
  return previewFuelImport(text, mapping && typeof mapping === "object" ? mapping : null);
}

/** Imports the fuel purchases in a CSV that pass, as one batch with one entry in the audit log. */
export async function commitFuelImportAction(text: string, mapping: FuelImportMap | null, fileName: string, keepCardMatches?: boolean): Promise<FuelImportResult> {
  await requireCan("dispatch", "bill");
  if (typeof text !== "string") return { ok: false, error: "That is not a file the desk can read." };
  // Rows a card company already gave the desk are left out unless the person ticked "Import them anyway" (Fuel review 1.3).
  const out = await commitFuelImport(text, mapping && typeof mapping === "object" ? mapping : null, typeof fileName === "string" ? fileName : "", undefined, undefined, undefined, { keepCardMatches: keepCardMatches === true });
  if (out.ok) revalidatePath("/fuel", "layout");
  return out;
}

/** Takes a whole fuel file import away again; refused while a purchase from it is on a driver statement. */
export async function removeFuelImportAction(batchId: string, reason: string): Promise<RemoveFuelImportResult> {
  await requireCan("dispatch", "bill");
  // A reason is required (Fuel review 4.2): a missing one is an empty one, refused.
  const out = await removeFuelImport(typeof batchId === "string" ? batchId : "", undefined, undefined, undefined, typeof reason === "string" ? reason : "");
  if (out.ok) revalidatePath("/fuel", "layout");
  return out;
}

/** Clears one exception flag on one fuel purchase, with why (any other flag on it stays open). Dispatch or billing. */
export async function clearFuelFlagAction(id: string, code: string, note: string): Promise<FlagReviewResult> {
  await requireCan("dispatch", "bill");
  const out = await clearFuelFlag(String(id), String(code), typeof note === "string" ? note : "");
  if (out.ok) revalidatePath("/fuel");
  return out;
}

/** Clears one flag on the ticked purchases of a Flagged page with one reason (Fuel review 4.1): only flags that may be cleared together, inside the person's terminals, all or nothing. */
export async function clearFuelFlagsAction(ids: string[], code: string, note: string): Promise<FlagsReviewResult> {
  await requireCan("dispatch", "bill");
  const out = await clearFuelFlags(Array.isArray(ids) ? ids.map(String) : [], String(code), typeof note === "string" ? note : "");
  if (out.ok) revalidatePath("/fuel");
  return out;
}

/** Reopens a fuel flag someone cleared. */
export async function reopenFuelFlagAction(id: string, code: string): Promise<FlagReviewResult> {
  await requireCan("dispatch", "bill");
  const out = await reopenFuelFlag(String(id), String(code));
  if (out.ok) revalidatePath("/fuel");
  return out;
}

/** Work out a quarter's fuel-tax miles by state and keep them. The billing office's work. */
export async function calculateIftaAction(quarter: string): Promise<IftaResult> {
  await requireCan("bill");
  if (await iftaRefused()) return { ok: false, error: IFTA_LIMITED, code: "limited" };
  const out = await calculateIfta(String(quarter));
  if (out.ok) revalidatePath("/ifta");
  return out;
}

/** Read a quarter's miles by state from the ELD and keep them, replacing what the trucks it answered for had. The billing office's work, like the IFTA calculation. */
export async function syncIftaMileageAction(quarter: string): Promise<IftaMileageSync> {
  await requireCan("bill");
  if (await iftaRefused()) return { ok: false, error: IFTA_LIMITED, code: "limited" };
  const out = await syncIftaMileage(String(quarter));
  if (out.ok) revalidatePath("/ifta");
  return out;
}

/** Checks a jurisdiction-miles file for a quarter and says what importing it would do (IFTA review M1). Nothing is written. The billing office's, whole fleet only (M2). */
export async function previewMilesImportAction(text: string, mapping: MilesImportMap | null, quarter: string): Promise<MilesImportPreview> {
  await requireCan("bill");
  if (await iftaRefused()) return { ok: false, error: IFTA_LIMITED };
  if (typeof text !== "string") return { ok: false, error: "That is not a file the desk can read." };
  return previewMilesImport(text, mapping && typeof mapping === "object" ? mapping : null, String(quarter));
}

/** Imports a jurisdiction-miles file: replaces the imported rows of the trucks it names for the quarter, with one audit event. A file with any problem row is refused whole. */
export async function commitMilesImportAction(text: string, mapping: MilesImportMap | null, quarter: string, fileName: string): Promise<MilesImportResult> {
  await requireCan("bill");
  if (await iftaRefused()) return { ok: false, error: IFTA_LIMITED };
  if (typeof text !== "string") return { ok: false, error: "That is not a file the desk can read." };
  const out = await commitMilesImport(text, mapping && typeof mapping === "object" ? mapping : null, String(quarter), typeof fileName === "string" ? fileName : "");
  if (out.ok) revalidatePath("/ifta", "layout");
  return out;
}

/** Removes every imported mileage row of a quarter, with one audit event. Refused on a filed quarter. */
export async function clearMilesImportAction(quarter: string): Promise<ClearMilesImportResult> {
  await requireCan("bill");
  if (await iftaRefused()) return { ok: false, error: IFTA_LIMITED };
  const out = await clearMilesImport(String(quarter));
  if (out.ok) revalidatePath("/ifta", "layout");
  return out;
}

/** Mark a quarter's IFTA return filed: refused while anything blocks it; provisional rates need `confirmProvisional`. The billing office's. */
export async function fileIftaReturnAction(quarter: string, confirmProvisional: boolean): Promise<FileResult> {
  await requireCan("bill");
  if (await iftaRefused()) return { ok: false, error: IFTA_LIMITED, code: "limited" };
  const out = await fileIftaReturn(String(quarter), { confirmProvisional: confirmProvisional === true });
  if (out.ok) revalidatePath("/ifta", "layout");
  return out;
}

/** Reopen a filed IFTA return for a real correction, with why. The billing office's. */
export async function reopenIftaReturnAction(quarter: string, reason: string): Promise<ReopenResult> {
  await requireCan("bill");
  if (await iftaRefused()) return { ok: false, error: IFTA_LIMITED };
  const out = await reopenIftaReturn(String(quarter), typeof reason === "string" ? reason : "");
  if (out.ok) revalidatePath("/ifta", "layout");
  return out;
}

/** Reads an IFTA rate file for a quarter and says what it would keep; writes nothing. The billing office only, like the IFTA calculation. */
export async function previewIftaRatesAction(text: string, mapping: IftaRateImportMap | null, quarter: string, status: string): Promise<IftaRatePreview> {
  await requireCan("bill");
  if (await iftaRefused()) return { ok: false, error: IFTA_LIMITED };
  if (typeof text !== "string") return { ok: false, error: "That is not a file the desk can read." };
  return previewIftaRates(text, mapping && typeof mapping === "object" ? mapping : null, String(quarter), status === "final" ? "final" : "provisional");
}

/** Imports an IFTA rate file, replacing the quarter's rates whole, with one entry in the audit log. */
export async function commitIftaRatesAction(text: string, mapping: IftaRateImportMap | null, quarter: string, status: string, fileName: string): Promise<IftaRateImportResult> {
  await requireCan("bill");
  if (await iftaRefused()) return { ok: false, error: IFTA_LIMITED };
  if (typeof text !== "string") return { ok: false, error: "That is not a file the desk can read." };
  const out = await commitIftaRates(text, mapping && typeof mapping === "object" ? mapping : null, String(quarter), status === "final" ? "final" : "provisional", typeof fileName === "string" ? fileName : "");
  if (out.ok) revalidatePath("/ifta", "layout");
  return out;
}

/** Loads made-up sample rates for a quarter (a demo), never over real ones. */
export async function loadSampleIftaRatesAction(quarter: string): Promise<IftaSampleResult> {
  await requireCan("bill");
  if (await iftaRefused()) return { ok: false, error: IFTA_LIMITED };
  const out = await loadSampleIftaRates(String(quarter));
  if (out.ok) revalidatePath("/ifta", "layout");
  return out;
}

/** Clears a quarter's rates. */
export async function clearIftaRatesAction(quarter: string): Promise<IftaClearResult> {
  await requireCan("bill");
  if (await iftaRefused()) return { ok: false, error: IFTA_LIMITED };
  const out = await clearIftaRates(String(quarter));
  if (out.ok) revalidatePath("/ifta", "layout");
  return out;
}

export async function disconnectPartnerAction(capability: string, provider: string): Promise<ConnectResult> {
  await requireCan("admin");
  const out = await disconnectPartner(String(capability), String(provider));
  if (out.ok) revalidatePath("/", "layout");
  return out;
}


/** The Dispatch queue's live loop: deliver what waits for the phones and apply the drivers' answers now (throttled per fleet), and say whether anything changed. Nothing when the link is off. */
export async function pullAnswersNowAction(): Promise<LivePullResult> {
  await requireCan("dispatch");
  const t = linkTransport();
  if (!t) return { pulled: false, changed: false, answers: 0 };
  try {
    const out = await pullAnswersNow(t);
    if (out.changed) refreshLoads();
    return out;
  } catch {
    // The link being down never breaks the queue: the schedule keeps trying.
    return { pulled: false, changed: false, answers: 0 };
  }
}

/** The Messages page's live loop: look on the phone link now (throttled per fleet) and say whether anything changed. Nothing to do when the link is not switched on. */
export async function pullMessagesNowAction(): Promise<LivePullResult> {
  await requireCan("read");
  // A viewer reads the page (review Q2) and its live loop still redraws on its timer; only someone who answers drivers makes the desk look on the phone link.
  if (!(await checkAccess("message")).ok) return { pulled: false, changed: false };
  const t = linkTransport();
  if (!t) return { pulled: false, changed: false };
  try {
    const out = await pullMessagesNow(t);
    if (out.changed) revalidatePath("/", "layout");
    return out;
  } catch {
    return { pulled: false, changed: false };
  }
}

/** Messages review M3: send a message that did not reach the driver's phone again, to the phone they have now. Inside the person's terminals only. */
export async function retryMessageAction(messageId: string): Promise<{ result: MessageRetry; words: string }> {
  await requireCan("message");
  const result = await retryMessageDelivery(String(messageId));
  if (result === "delivered" || result === "sending") revalidatePath("/messages");
  return { result, words: MESSAGE_RETRY_WORDS[result] };
}

/** Messages review Phase 4: a printed or PDF copy of a conversation is in the audit log. Someone who answers drivers (a viewer never reaches the print page). */
export async function auditThreadPrintAction(driverId: string, from: string, to: string): Promise<boolean> {
  await requireCan("message");
  return auditThreadPrint(String(driverId), String(from ?? ""), String(to ?? ""));
}

/**
 * The dispatcher read the driver's messages that were on the screen while they were at the desk (review 2.3): only those ids, inside that driver's conversation and the person's terminals, and
 * the sidebar number drops. One that arrived after the page drew stays unread.
 */
export async function markThreadReadAction(driverId: string, ids: string[]): Promise<number> {
  await requireCan("message");
  const list = (Array.isArray(ids) ? ids : []).map(String).filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id)).slice(0, 1000);
  const n = await markThreadRead(String(driverId), undefined, undefined, list);
  if (n > 0) revalidatePath("/", "layout");
  return n;
}

export async function removeDocumentAction(id: string): Promise<DocResult> {
  await requireCan("documents_remove");
  const out = await removeLoadDocument(id);
  if (out.ok) refreshLoads();
  return out;
}

export async function setDocumentToDriverAction(id: string, toDriver: boolean): Promise<DocResult> {
  await requireCan("documents");
  const out = await setDocumentToDriver(String(id), toDriver === true);
  if (out.ok) refreshLoads();
  return out;
}

// ── The team (admins only) ─────────────────────────────────────────────────────────────────────

export async function addMemberAction(input: { email: string; name: string; role: string; grants?: string[] }): Promise<MemberResult> {
  await requireCan("admin");
  const out = await addMember(input);
  if (out.ok) revalidatePath("/settings");
  return out;
}

export async function setMemberRoleAction(id: string, role: string): Promise<MemberResult> {
  await requireCan("admin");
  const out = await setMemberRole(id, role);
  if (out.ok) revalidatePath("/settings");
  return out;
}

export async function setMemberGrantsAction(id: string, grants: string[]): Promise<MemberResult> {
  await requireCan("admin");
  const out = await setMemberGrants(id, grants);
  if (out.ok) revalidatePath("/settings");
  return out;
}

export async function removeMemberAction(id: string): Promise<MemberResult> {
  await requireCan("admin");
  const out = await removeMember(id);
  if (out.ok) revalidatePath("/settings");
  return out;
}

/** Start signing in to a partner company that connects by OAuth (QuickBooks Online): answers the address to send the person to. Admin only. */
export async function beginPartnerSignInAction(provider: string): Promise<BeginResult> {
  await requireCan("admin");
  const access = await checkAccess("admin");
  const origin = originOf(headers());
  if (!origin) return { ok: false, error: "The desk could not tell its own address. Open it from its usual address and try again." };
  return beginOAuth(String(provider), { origin, who: access.ok ? (access.identity.name ?? access.identity.email) : null });
}

/** Sign out of a partner company: its tokens are forgotten and the connection is marked not connected. Admin only. */
export async function signOutPartnerAction(provider: string): Promise<{ ok: true; changed: boolean }> {
  await requireCan("admin");
  const out = await disconnectOAuth(String(provider));
  revalidatePath("/settings");
  return out;
}

/** Save the fleet's accounting accounts (rules D and E). A blank account goes back to its default. Admin only. */
export async function saveAccountingAccountsAction(form: AccountsForm): Promise<SaveAccountsResult> {
  await requireCan("admin");
  const access = await checkAccess("admin");
  const clean: AccountsForm = {};
  if (form && typeof form === "object") for (const [k, v] of Object.entries(form)) if (v && typeof v === "object") clean[String(k)] = { account: String((v as { account?: unknown }).account ?? ""), number: String((v as { number?: unknown }).number ?? "") };
  const out = await saveAccounts(clean, access.ok ? (access.identity.name ?? access.identity.email) : null);
  if (out.ok) revalidatePath("/settings");
  return out;
}

export type JournalCheck = { ok: true; entries: number; rows: number; notes: string[] } | { ok: false; error: string; problems: string[]; unmapped: string[] };

/** What the journal for these days would hold, or why it cannot be given out yet: checked before the file is downloaded. The billing office's. */
export async function checkJournalAction(from: string | null, to: string | null): Promise<JournalCheck> {
  await requireCan("bill");
  const out = await journalFile({ from: from ? String(from) : null, to: to ? String(to) : null });
  return out.ok ? { ok: true, entries: out.entries, rows: out.rows, notes: out.notes } : out;
}

/** Sync with QuickBooks now: push what changed, pull payments entered there. The billing office's. */
export async function syncAccountingAction(): Promise<AccountingSyncResult> {
  await requireCan("bill");
  const access = await checkAccess("bill");
  const out = await syncAccounting({ who: access.ok ? (access.identity.name ?? access.identity.email) : null });
  revalidatePath("/settings");
  if (out.ok && out.pulled > 0) revalidatePath("/invoices");
  return out;
}

// ── Notifications (Alerts review Phase 3) ───────────────────────────────────────────────────────
// Each is the person's own: whoever can read the desk sets how they themselves are told, and nobody else's.

const NOT_ON_DESK: NotifySaved = { ok: false, error: "You are not on this desk." };

export async function saveNotifyLevelAction(kind: string, level: string): Promise<NotifySaved> {
  await requireCan("read");
  const me = await noticePerson();
  return me ? saveNotifyLevel(me, String(kind), String(level)) : NOT_ON_DESK;
}

export async function saveNotifyPresetAction(preset: string): Promise<NotifySaved> {
  await requireCan("read");
  const me = await noticePerson();
  return me ? saveNotifyPreset(me, String(preset)) : NOT_ON_DESK;
}

export async function saveNotifyHowAction(how: { reach?: unknown; hours?: unknown; onlyMine?: unknown; summaryAt?: unknown }): Promise<NotifySaved> {
  await requireCan("read");
  const me = await noticePerson();
  if (!me) return NOT_ON_DESK;
  return saveNotifyHow(me, { reach: how?.reach, hours: how?.hours, onlyMine: how?.onlyMine, summaryAt: how?.summaryAt });
}

/** Nothing interrupts for an hour, or until tomorrow; "off" ends it. */
export async function pauseNoticesAction(how: string): Promise<{ ok: true; until: number | null } | { ok: false; error: string }> {
  await requireCan("read");
  const me = await noticePerson();
  if (!me) return { ok: false, error: "You are not on this desk." };
  const { until } = await pauseNotices(me, how === "hour" || how === "tomorrow" ? how : "off");
  return { ok: true, until: until?.getTime() ?? null };
}

/** Follow a load, or stop: everything on it that this person is told about shows on screen. */
export async function followLoadAction(loadId: string, on: boolean): Promise<NotifySaved> {
  await requireCan("read");
  const me = await noticePerson();
  return me ? followLoad(me, String(loadId), on === true) : NOT_ON_DESK;
}

// ── What each role is told (Alerts review Phase 4) ──────────────────────────────────────────────
// The admin's: a role's starting level and Required mark, and how long an urgent alert waits before it goes to the admins.

export async function saveRoleNotifyAction(role: string, kind: string, change: { level?: unknown; required?: unknown }): Promise<RoleSaved> {
  await requireCan("admin");
  const out = await saveRoleNotify(String(role), String(kind), { level: change?.level, required: change?.required });
  if (out.ok) revalidatePath("/settings");
  return out;
}

export async function saveEscalateMinutesAction(minutes: number | null): Promise<RoleSaved> {
  await requireCan("admin");
  const out = await saveEscalateMinutes(minutes);
  if (out.ok) revalidatePath("/settings");
  return out;
}

// ── Pop-ups with the desk closed (Alerts review Phase 7) ─────────────────────────────────────────
// Each is the person's own browsers.

/** Turn it on for the browser this is called from. */
export async function addPushDeviceAction(address: unknown): Promise<NotifySaved> {
  await requireCan("read");
  const me = await noticePerson();
  if (!me) return NOT_ON_DESK;
  const jar = cookies();
  const out = await addPushDevice(me, { address, name: deviceName(headers().get("user-agent")), hereId: jar.get(DEVICE_COOKIE)?.value ?? null });
  if (!out.ok) return out;
  jar.set(DEVICE_COOKIE, out.id, { path: "/", maxAge: DEVICE_COOKIE_SECONDS, httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production" });
  return { ok: true };
}

export async function removePushDeviceAction(id: string): Promise<NotifySaved> {
  await requireCan("read");
  const me = await noticePerson();
  return me ? removePushDevice(me, String(id)) : NOT_ON_DESK;
}

export async function testPushDeviceAction(id: string): Promise<NotifySaved> {
  await requireCan("read");
  const me = await noticePerson();
  return me ? testPushDevice(me, String(id)) : NOT_ON_DESK;
}

/** "I'm on it" from the bell or a pop-up (Alerts review 4.2): whoever may act on that item; everyone told of it then sees the name. */
export async function takeNoticeAction(id: string): Promise<TakeResult> {
  await requireCan("dispatch", "roster", "message", "bill", "payout", "admin");
  const me = await noticePerson();
  if (!me) return NOT_ON_DESK;
  const out = await takeNotice(me, String(id));
  if (out.ok) {
    revalidatePath("/alerts");
    revalidatePath("/signals");
  }
  return out;
}
