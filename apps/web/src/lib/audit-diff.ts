/**
 * The audit trail's vocabulary and its before/after diff. Pure, so the server (which writes events) and the pages
 * (which show them) agree on the words.
 */
import { percentText } from "./pay";

export type AuditSnapshot = Record<string, string | number | null>;
export type DiffRow = { field: string; from: string; to: string; changed: boolean };

const show = (v: unknown): string => (v == null || v === "" ? "—" : String(v));

/** Field-by-field comparison of two snapshots, in the order the fields first appear. */
export function diffSnapshots(before: AuditSnapshot | null | undefined, after: AuditSnapshot | null | undefined): DiffRow[] {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
  return keys.map((field) => {
    const from = show(before?.[field]);
    const to = show(after?.[field]);
    return { field, from, to, changed: from !== to };
  });
}

export function describePay(kind: string, rate: number): string {
  const r = rate.toFixed(2);
  if (kind === "percent") return percentText(rate);
  return kind === "flat" ? `Flat $${r}` : kind === "cpm" ? `$${r}/mi` : `$${r}/hr`;
}

/**
 * The load events whose summary names what a driver is paid: the pay an assignment was made at, and the amount a statement paid for the load. Someone without billing_details
 * reads them without it (loads review 2026-12-05: the drawer's trail showed "assigned at $0.50/mi" to a dispatcher). The stored text is not changed.
 */
export const PAY_TRAIL_ACTIONS: readonly string[] = ["assigned", "reassigned", "load_settled"];
const PAY_IN_TEXT = /(?:Flat )?-?\$[\d,]+(?:\.\d+)?(?:\/mi|\/hr)?|\d+(?:\.\d+)?% of the rate/g;

/** An event's summary as someone who may not see driver pay reads it: the pay taken out, the sentence kept ("Alex Rivera assigned", "Paid to Alex Rivera on S-0003"). */
export function summaryWithoutPay(e: { action: string; summary: string }): string {
  if (!PAY_TRAIL_ACTIONS.includes(e.action)) return e.summary;
  return e.summary
    .replace(PAY_IN_TEXT, "<pay>")
    .replace(/ from <pay> to <pay>/g, "")
    .replace(/ (?:again )?at <pay>/g, (m) => (m.startsWith(" again") ? " again" : ""))
    .replace(/ \(<pay>\)/g, "")
    .replace(/: <pay>/g, "")
    .replace(/, <pay>,/g, ",")
    .replace(/<pay>/g, "pay hidden");
}

/**
 * Drivers plan 3.3: the driver events that are about their money (deductions, advances, the lease end and its escrow, the tax card, what a percent driver's statement shows). Someone
 * without billing_details does not see them on the driver's page at all (Chris 2026-12-07: hidden, not cut). The stored trail keeps the figures.
 */
export const DRIVER_MONEY_ACTIONS: readonly string[] = ["deduction_added", "deduction_changed", "deduction_started", "deduction_stopped", "advance_given", "advance_paused", "advance_resumed", "lease_end_set", "driver_tax_changed", "freight_figures_set", "percent_covers_set"];

/**
 * A driver event as someone without billing_details reads it, or null when it is not theirs to see: the money events gone, a deactivation without its lease and escrow, an add or a
 * change without its before/after (they carry the usual pay) and with "usual pay" taken out of the fields named; a change that was only the usual pay is not shown.
 */
export function driverEventWithoutPay<T extends { action: string; summary: string; before: unknown; after: unknown }>(e: T): T | null {
  if (DRIVER_MONEY_ACTIONS.includes(e.action)) return null;
  if (e.action === "driver_deactivated") {
    const cut = e.summary.indexOf(", lease ended");
    return { ...e, summary: cut >= 0 ? e.summary.slice(0, cut) : e.summary, before: null, after: null };
  }
  if (e.action === "driver_added") return { ...e, before: null, after: null };
  if (e.action === "driver_changed") {
    const m = /^(.*?): changed (.+)$/.exec(e.summary);
    if (!m) return { ...e, before: null, after: null };
    const fields = m[2]!.split(", ").filter((f) => f !== "usual pay");
    return fields.length === 0 ? null : { ...e, summary: `${m[1]}: changed ${fields.join(", ")}`, before: null, after: null };
  }
  return e;
}

export type AuditAction =
  | "assigned"
  | "reassigned"
  | "unassigned"
  | "handoff_dropped"
  | "handoff_received"
  | "handoff_disputed"
  | "handoff_acknowledged"
  | "sent"
  | "accepted"
  | "declined"
  | "cancelled"
  | "deleted"
  | "restored"
  | "tonu"
  | "rescheduled"
  | "invoiced"
  | "paid"
  | "rate_con_saved"
  | "rate_con_read"
  | "rate_con_read_failed"
  | "invoice_voided"
  | "payment_part"
  | "document_added"
  | "document_removed"
  | "document_shared"
  | "receipt_decided"
  | "member_added"
  | "member_scope_changed"
  | "region_added"
  | "region_renamed"
  | "region_archived"
  | "terminal_region_set"
  | "member_role_changed"
  | "member_removed"
  | "booked"
  | "quote_saved"
  | "quote_passed"
  | "quote_discarded"
  | "load_edited"
  | "trip_started"
  | "stop_event"
  | "delivered"
  | "trip_undone"
  | "trip_reopened"
  | "trip_corrected"
  | "load_reopened"
  | "expenses_changed"
  | "payment_undone"
  | "statement_started"
  | "statement_finalized"
  | "statement_voided"
  | "statement_discarded"
  | "statement_question_asked"
  | "statement_question_answered"
  | "statement_saved"
  | "invoice_chased"
  | "invoice_sent"
  | "invoice_pod_override"
  | "invoice_settings_changed"
  | "license_need_changed"
  | "credit_memo_issued"
  | "credit_memo_voided"
  | "supplemental_issued"
  | "supplemental_voided"
  | "detention_waived"
  | "detention_unwaived"
  | "detention_evidence_confirmed"
  | "detention_evidence_dismissed"
  | "statement_paid"
  | "tin_override_allowed"
  | "load_settled"
  | "leg_miles_recorded"
  | "pay_decided"
  | "pod_override"
  | "load_released"
  | "thresholds_changed"
  | "pay_settings_changed"
  | "company_changed"
  | "ifta_id_changed"
  | "who_files_1099_set"
  | "escrow_rate_set"
  | "customer_added"
  | "customer_changed"
  | "customer_authority_checked"
  | "customer_merged"
  | "customer_credit_set"
  | "customer_credit_kept"
  | "customer_credit_refunded"
  | "customer_credit_voided"
  | "credit_limit_override"
  | "driver_added"
  | "driver_changed"
  | "driver_tax_changed"
  | "deduction_added"
  | "deduction_changed"
  | "deduction_started"
  | "deduction_stopped"
  | "advance_given"
  | "advance_paused"
  | "advance_resumed"
  | "driver_deactivated"
  | "lease_end_set"
  | "freight_figures_set"
  | "percent_covers_set"
  | "driver_reactivated"
  | "schedule_changed"
  | "time_off_added"
  | "time_off_removed"
  | "terminal_added"
  | "terminal_renamed"
  | "terminal_archived"
  | "driver_home_set"
  | "driver_code_changed"
  | "truck_added"
  | "truck_changed"
  | "truck_archived"
  | "truck_restored"
  | "import_completed"
  | "loads_import_completed"
  | "loads_import_removed"
  | "history_import_completed"
  | "history_import_removed"
  | "signal_acknowledged"
  | "signal_settings_changed"
  | "notify_roles_changed"
  | "leak_intake_saved"
  | "factoring_requested"
  | "factoring_updated"
  | "factoring_terms_saved"
  | "factoring_chargeback"
  | "factoring_batch_sent"
  | "factoring_batch_failed"
  | "factoring_batch_cancelled"
  | "factoring_status_imported"
  | "accounting_accounts_saved"
  | "accounting_synced"
  | "eld_linked"
  | "hos_synced"
  | "eld_fleet_imported"
  | "dwell_adjusted"
  | "dwell_waived"
  | "dwell_reset"
  | "fuel_imported"
  | "fuel_csv_imported"
  | "fuel_csv_removed"
  | "fuel_flag_cleared"
  | "fuel_flag_reopened"
  | "ifta_rates_imported"
  | "ifta_rates_sample_loaded"
  | "ifta_rates_cleared"
  | "ifta_miles_synced"
  | "ifta_miles_routed"
  | "ifta_miles_imported"
  | "ifta_miles_import_cleared"
  | "ifta_return_filed"
  | "ifta_return_amended"
  | "ifta_return_reopened"
  | "carrier_vetted"
  | "payroll_sent"
  | "payroll_unconfirmed"
  | "payroll_status_resolved"
  | "partner_connected"
  | "money_moving_switched"
  | "api_key_created"
  | "api_key_revoked"
  | "webhook_endpoint_created"
  | "webhook_secret_rotated"
  | "webhook_endpoint_switched"
  | "webhook_test_sent"
  | "partner_event_replayed"
  | "webhook_delivery_retried"
  | "partner_sync_retried"
  | "partner_issue_resolved"
  | "partner_credentials_saved"
  | "partner_event"
  | "timezone_changed"
  | "lane_target_set"
  | "kpi_note_saved"
  | "driver_link_flag"
  | "driver_link_flag_cleared"
  | "driver_link_code_made"
  | "driver_linked"
  | "driver_unlinked"
  | "messages_printed"
  | "messages_exported"
  | "trailer_added"
  | "trailer_changed"
  | "trailer_archived"
  | "trailer_restored"
  | "trailer_hooked"
  | "check_call"
  | "check_call_removed"
  | "trailer_unhooked"
  | "trailer_assigned"
  | "cost_profile_changed"
  | "claim_opened"
  | "claim_updated"
  | "claim_status_letter"
  | "claim_removed";

export const ACTION_LABEL: Record<string, string> = {
  assigned: "Driver assigned",
  reassigned: "Driver or pay changed",
  unassigned: "Driver removed",
  handoff_dropped: "Handed off",
  handoff_received: "Handoff received",
  handoff_disputed: "Handoff disputed",
  handoff_acknowledged: "Discrepancy acknowledged",
  sent: "Sent to driver",
  accepted: "Driver accepted",
  declined: "Driver declined",
  cancelled: "Load cancelled",
  deleted: "Load deleted",
  restored: "Load restored",
  tonu: "TONU recorded",
  rescheduled: "Pickup rescheduled",
  invoiced: "Invoice created",
  paid: "Marked paid",
  rate_con_saved: "Created from a rate confirmation",
  rate_con_read: "Rate confirmation read",
  rate_con_read_failed: "Rate confirmation could not be read",
  invoice_voided: "Invoice taken back",
  payment_part: "Part payment received",
  document_added: "Document kept",
  document_removed: "Document removed",
  document_shared: "Document shared",
  claim_opened: "OS&D claim opened",
  claim_updated: "OS&D claim updated",
  claim_status_letter: "OS&D claim status letter sent",
  claim_removed: "OS&D claim removed",
  receipt_decided: "Receipt decided",
  member_added: "Person added to the desk",
  member_scope_changed: "What a person can see changed",
  region_added: "Region added",
  region_renamed: "Region renamed",
  region_archived: "Region retired",
  terminal_region_set: "Terminal moved to a region",
  member_role_changed: "Role changed",
  member_removed: "Person removed from the desk",
  booked: "Booked from a quote",
  quote_saved: "Quote saved",
  quote_passed: "Quote passed",
  quote_discarded: "Quote thrown away",
  load_edited: "Load details changed",
  trip_started: "Picked up",
  stop_event: "At a stop, from the driver's phone",
  delivered: "Delivered",
  trip_undone: "Pickup taken back",
  trip_reopened: "Delivery taken back",
  trip_corrected: "Trip corrected",
  load_reopened: "Load reopened",
  expenses_changed: "Expenses changed",
  payment_undone: "Payment undone",
  statement_started: "Statement started",
  statement_finalized: "Statement finalized",
  statement_voided: "Statement voided",
  statement_discarded: "Statement discarded",
  statement_question_asked: "Driver asked about a line",
  statement_question_answered: "Driver's question answered",
  statement_saved: "Statement saved",
  invoice_chased: "Customer chased",
  invoice_sent: "Invoice sent",
  invoice_pod_override: "Invoiced without POD",
  invoice_settings_changed: "Invoicing rules changed",
  license_need_changed: "Driver papers rule changed",
  credit_memo_issued: "Credit memo",
  credit_memo_voided: "Credit memo taken back",
  supplemental_issued: "Supplemental invoice issued",
  supplemental_voided: "Supplemental invoice voided",
  detention_waived: "Detention waived",
  detention_unwaived: "Detention waiver taken back",
  detention_evidence_confirmed: "Detention evidence confirmed",
  detention_evidence_dismissed: "Detention evidence dismissed",
  statement_paid: "Statement paid",
  tin_override_allowed: "Paid with no TIN allowed",
  load_settled: "Load paid on a statement",
  leg_miles_recorded: "Leg miles recorded",
  pay_decided: "Driver pay decided",
  pod_override: "Paid with no proof of delivery allowed",
  load_released: "Load released from a statement",
  thresholds_changed: "Thresholds changed",
  pay_settings_changed: "Driver pay defaults changed",
  company_changed: "Company details changed",
  ifta_id_changed: "IFTA license details changed",
  who_files_1099_set: "Who files 1099s",
  escrow_rate_set: "Escrow interest rate set",
  customer_added: "Customer added",
  customer_changed: "Customer changed",
  customer_authority_checked: "Customer authority checked",
  customer_merged: "Customers merged",
  customer_credit_set: "Credit limit or hold changed",
  customer_credit_kept: "Kept as customer credit",
  customer_credit_refunded: "Customer credit refunded",
  customer_credit_voided: "Customer credit voided",
  credit_limit_override: "Booked past credit limit or hold",
  driver_added: "Driver added",
  driver_changed: "Driver changed",
  driver_tax_changed: "Driver tax profile changed",
  deduction_added: "Deduction added",
  deduction_changed: "Deduction changed",
  deduction_started: "Deduction started again",
  deduction_stopped: "Deduction stopped",
  advance_given: "Advance given",
  advance_paused: "Advance repayment paused",
  advance_resumed: "Advance repayment resumed",
  driver_deactivated: "Driver deactivated",
  lease_end_set: "Lease end date set",
  freight_figures_set: "Freight bill figures on statements",
  percent_covers_set: "What their percent covers",
  driver_reactivated: "Driver reactivated",
  schedule_changed: "Shift schedule changed",
  time_off_added: "Time off or shift change added",
  time_off_removed: "Time off or shift change removed",
  terminal_added: "Terminal added",
  terminal_renamed: "Terminal renamed",
  terminal_archived: "Terminal retired",
  driver_home_set: "Home terminal set",
  driver_code_changed: "Driver code changed",
  truck_added: "Truck added",
  truck_changed: "Truck changed",
  truck_archived: "Truck archived",
  truck_restored: "Truck restored",
  import_completed: "Fleet imported from a file",
  loads_import_completed: "Load history imported from a file",
  loads_import_removed: "Imported loads removed",
  history_import_completed: "Weekly history imported from a file",
  history_import_removed: "Imported weekly history removed",
  signal_acknowledged: "Signal acknowledged",
  signal_settings_changed: "Signal settings changed",
  notify_roles_changed: "Notification choices changed",
  leak_intake_saved: "Leak Read intake saved",
  factoring_requested: "Invoice sent to a factor",
  factoring_updated: "Factoring updated",
  factoring_terms_saved: "Factoring terms saved",
  factoring_chargeback: "Factor charged an invoice back",
  factoring_batch_sent: "Batch sent to the factor",
  factoring_batch_failed: "Batch did not reach the factor",
  factoring_batch_cancelled: "Factoring batch cancelled",
  factoring_status_imported: "Factor's status file imported",
  accounting_accounts_saved: "Accounting accounts saved",
  accounting_synced: "Synced with the accounting system",
  eld_linked: "Tractor linked to an ELD",
  hos_synced: "Hours of service synced",
  eld_fleet_imported: "Fleet imported from the ELD",
  dwell_adjusted: "Trailer dwell figure changed",
  dwell_waived: "Trailer dwell fee waived",
  dwell_reset: "Trailer dwell back to the company figure",
  fuel_imported: "Fuel imported from a card",
  fuel_csv_imported: "Fuel imported from a file",
  fuel_csv_removed: "Fuel file import removed",
  fuel_flag_cleared: "Fuel flag cleared",
  fuel_flag_reopened: "Fuel flag reopened",
  ifta_rates_imported: "IFTA tax rates imported",
  ifta_rates_sample_loaded: "IFTA sample rates loaded",
  ifta_rates_cleared: "IFTA tax rates cleared",
  ifta_miles_synced: "ELD miles by state read",
  ifta_miles_routed: "Miles by state routed",
  ifta_miles_imported: "Miles by state imported from a file",
  ifta_miles_import_cleared: "Imported miles cleared",
  ifta_return_filed: "IFTA return filed",
  ifta_return_amended: "IFTA return filed again (amended)",
  ifta_return_reopened: "IFTA return reopened",
  carrier_vetted: "Carrier checked",
  payroll_sent: "Sent to payroll",
  payroll_unconfirmed: "Payroll unconfirmed",
  payroll_status_resolved: "Payroll status resolved",
  partner_connected: "Company connected",
  money_moving_switched: "Money moving switched",
  api_key_created: "API key made",
  api_key_revoked: "API key revoked",
  webhook_endpoint_created: "Webhook made",
  webhook_secret_rotated: "Webhook secret replaced",
  webhook_endpoint_switched: "Webhook switched",
  webhook_test_sent: "Webhook test sent",
  partner_event_replayed: "Company event run again",
  webhook_delivery_retried: "Webhook sent again",
  partner_sync_retried: "Company asked again",
  partner_issue_resolved: "Partner issue settled",
  partner_credentials_saved: "Keys saved",
  partner_event: "Company update",
  timezone_changed: "Time zone changed",
  lane_target_set: "Lane target set",
  kpi_note_saved: "Notes for the call saved",
  driver_link_flag: "Out of step with the driver's phone",
  driver_link_flag_cleared: "Phone disagreement handled",
  driver_link_code_made: "Phone link code made",
  driver_linked: "Driver's phone linked",
  driver_unlinked: "Driver's phone unlinked",
  messages_printed: "Conversation printed",
  messages_exported: "Conversation exported",
  trailer_added: "Trailer added",
  trailer_changed: "Trailer changed",
  trailer_archived: "Trailer archived",
  trailer_restored: "Trailer restored",
  trailer_hooked: "Trailer hooked",
  check_call: "Check call",
  check_call_removed: "Check call removed",
  trailer_unhooked: "Trailer unhooked",
  trailer_assigned: "Trailer put on a load",
  cost_profile_changed: "Cost profile changed"
};

export const ACTION_TONE: Record<string, "ok" | "warn" | "bad" | "info" | "muted"> = {
  assigned: "info",
  reassigned: "warn",
  unassigned: "bad",
  handoff_dropped: "info",
  handoff_received: "ok",
  handoff_disputed: "bad",
  handoff_acknowledged: "warn",
  sent: "info",
  accepted: "ok",
  declined: "bad",
  cancelled: "bad",
  deleted: "bad",
  restored: "ok",
  tonu: "warn",
  rescheduled: "warn",
  invoiced: "info",
  paid: "ok",
  rate_con_saved: "muted",
  rate_con_read: "muted",
  rate_con_read_failed: "warn",
  invoice_voided: "warn",
  payment_part: "info",
  document_added: "muted",
  document_removed: "muted",
  document_shared: "muted",
  receipt_decided: "muted",
  member_added: "info",
  member_scope_changed: "info",
  region_added: "ok",
  region_renamed: "info",
  region_archived: "muted",
  terminal_region_set: "info",
  member_role_changed: "warn",
  member_removed: "warn",
  booked: "ok",
  quote_saved: "muted",
  quote_passed: "muted",
  quote_discarded: "muted",
  load_edited: "muted",
  trip_started: "info",
  stop_event: "info",
  delivered: "ok",
  trip_undone: "warn",
  trip_reopened: "warn",
  trip_corrected: "muted",
  load_reopened: "warn",
  expenses_changed: "muted",
  payment_undone: "warn",
  statement_started: "info",
  statement_finalized: "ok",
  statement_voided: "bad",
  statement_discarded: "muted",
  statement_saved: "muted",
  invoice_chased: "muted",
  invoice_sent: "muted",
  invoice_pod_override: "warn",
  credit_memo_issued: "warn",
  credit_memo_voided: "warn",
  supplemental_issued: "info",
  supplemental_voided: "warn",
  detention_waived: "muted",
  detention_unwaived: "muted",
  detention_evidence_confirmed: "ok",
  detention_evidence_dismissed: "muted",
  statement_paid: "ok",
  tin_override_allowed: "warn",
  load_settled: "muted",
  leg_miles_recorded: "muted",
  pay_decided: "info",
  pod_override: "warn",
  load_released: "warn",
  thresholds_changed: "muted",
  invoice_settings_changed: "muted",
  license_need_changed: "muted",
  company_changed: "muted",
  ifta_id_changed: "muted",
  who_files_1099_set: "muted",
  escrow_rate_set: "muted",
  customer_added: "info",
  customer_changed: "muted",
  customer_authority_checked: "muted",
  customer_merged: "warn",
  customer_credit_set: "warn",
  customer_credit_kept: "info",
  customer_credit_refunded: "warn",
  customer_credit_voided: "warn",
  credit_limit_override: "warn",
  driver_added: "info",
  driver_changed: "muted",
  driver_tax_changed: "muted",
  deduction_added: "info",
  deduction_changed: "muted",
  deduction_started: "ok",
  deduction_stopped: "muted",
  advance_given: "info",
  advance_paused: "muted",
  advance_resumed: "ok",
  driver_deactivated: "bad",
  lease_end_set: "info",
  freight_figures_set: "info",
  percent_covers_set: "info",
  driver_reactivated: "ok",
  schedule_changed: "muted",
  time_off_added: "muted",
  time_off_removed: "muted",
  terminal_added: "info",
  terminal_renamed: "muted",
  terminal_archived: "muted",
  driver_home_set: "muted",
  driver_code_changed: "muted",
  truck_added: "info",
  truck_changed: "muted",
  truck_archived: "bad",
  truck_restored: "ok",
  import_completed: "info",
  loads_import_completed: "info",
  loads_import_removed: "bad",
  history_import_completed: "info",
  history_import_removed: "bad",
  signal_acknowledged: "info",
  signal_settings_changed: "muted",
  notify_roles_changed: "muted",
  leak_intake_saved: "muted",
  factoring_requested: "info",
  factoring_updated: "muted",
  factoring_terms_saved: "info",
  factoring_chargeback: "bad",
  factoring_batch_sent: "info",
  factoring_batch_failed: "warn",
  factoring_batch_cancelled: "muted",
  factoring_status_imported: "info",
  accounting_accounts_saved: "info",
  accounting_synced: "info",
  eld_linked: "info",
  hos_synced: "muted",
  eld_fleet_imported: "info",
  dwell_adjusted: "muted",
  dwell_waived: "warn",
  dwell_reset: "muted",
  fuel_imported: "info",
  fuel_csv_imported: "info",
  fuel_csv_removed: "warn",
  fuel_flag_cleared: "info",
  fuel_flag_reopened: "warn",
  ifta_rates_imported: "info",
  ifta_rates_sample_loaded: "muted",
  ifta_rates_cleared: "warn",
  ifta_miles_synced: "info",
  ifta_miles_routed: "info",
  ifta_miles_imported: "info",
  ifta_miles_import_cleared: "warn",
  ifta_return_filed: "ok",
  ifta_return_amended: "ok",
  ifta_return_reopened: "warn",
  carrier_vetted: "info",
  payroll_sent: "ok",
  payroll_unconfirmed: "warn",
  payroll_status_resolved: "warn",
  partner_connected: "info",
  money_moving_switched: "warn",
  api_key_created: "info",
  api_key_revoked: "warn",
  webhook_endpoint_created: "info",
  webhook_secret_rotated: "warn",
  webhook_endpoint_switched: "warn",
  webhook_test_sent: "muted",
  partner_event_replayed: "info",
  webhook_delivery_retried: "info",
  partner_sync_retried: "info",
  partner_issue_resolved: "muted",
  partner_credentials_saved: "info",
  partner_event: "info",
  timezone_changed: "info",
  lane_target_set: "muted",
  kpi_note_saved: "muted",
  driver_link_flag: "warn",
  driver_link_flag_cleared: "ok",
  driver_link_code_made: "muted",
  driver_linked: "ok",
  driver_unlinked: "info",
  messages_printed: "info",
  messages_exported: "info",
  trailer_added: "info",
  trailer_changed: "muted",
  trailer_archived: "bad",
  trailer_restored: "ok",
  trailer_hooked: "info",
  check_call: "info",
  check_call_removed: "muted",
  trailer_unhooked: "muted",
  trailer_assigned: "info",
  cost_profile_changed: "warn"
};

/** The filter chips on the audit page: which actions belong to which group. */
export const AUDIT_GROUPS: Array<{ key: string; label: string; actions: string[] }> = [
  { key: "dispatch", label: "Dispatch", actions: ["booked", "quote_saved", "quote_passed", "quote_discarded", "load_edited", "trip_started", "stop_event", "trip_undone", "delivered", "trip_reopened", "trip_corrected", "load_reopened", "assigned", "reassigned", "handoff_dropped", "handoff_received", "handoff_disputed", "handoff_acknowledged", "unassigned", "sent", "accepted", "declined", "cancelled", "deleted", "restored", "tonu", "rescheduled", "signal_acknowledged", "driver_link_flag", "driver_link_flag_cleared"] },
  { key: "money", label: "Money", actions: ["expenses_changed", "invoiced", "invoice_chased", "invoice_sent", "invoice_pod_override", "detention_waived", "detention_unwaived", "detention_evidence_confirmed", "detention_evidence_dismissed", "invoice_voided", "credit_memo_issued", "credit_memo_voided", "supplemental_issued", "supplemental_voided", "paid", "payment_part", "payment_undone", "statement_started", "statement_saved", "statement_paid", "tin_override_allowed", "load_settled", "load_released", "leg_miles_recorded", "pay_decided", "pod_override", "statement_finalized", "statement_voided", "statement_discarded", "statement_question_asked", "statement_question_answered"] },
  { key: "intake", label: "Intake", actions: ["rate_con_saved", "rate_con_read", "rate_con_read_failed", "document_added", "document_removed", "document_shared", "loads_import_completed", "loads_import_removed", "history_import_completed", "history_import_removed"] },
  { key: "team", label: "Team", actions: ["member_added", "member_role_changed", "member_removed", "member_scope_changed"] },
  { key: "fleet", label: "Fleet", actions: ["driver_link_code_made", "driver_linked", "driver_unlinked", "messages_printed", "messages_exported", "driver_added", "driver_changed", "driver_tax_changed", "deduction_added", "deduction_changed", "deduction_started", "deduction_stopped", "advance_given", "advance_paused", "advance_resumed", "driver_deactivated", "driver_reactivated", "schedule_changed", "time_off_added", "time_off_removed", "terminal_added", "terminal_renamed", "terminal_archived", "driver_home_set", "driver_code_changed", "region_added", "region_renamed", "region_archived", "terminal_region_set", "check_call", "check_call_removed", "truck_added", "truck_changed", "truck_archived", "truck_restored", "import_completed", "cost_profile_changed", "trailer_added", "trailer_changed", "trailer_archived", "trailer_restored", "trailer_hooked", "trailer_unhooked", "trailer_assigned", "dwell_adjusted", "dwell_waived", "dwell_reset"] },
  { key: "customers", label: "Customers", actions: ["customer_added", "customer_changed", "customer_authority_checked", "customer_merged", "customer_credit_set", "customer_credit_kept", "customer_credit_refunded", "customer_credit_voided", "credit_limit_override"] },
  { key: "partners", label: "Partners", actions: ["factoring_requested", "factoring_updated", "factoring_terms_saved", "factoring_chargeback", "factoring_batch_sent", "factoring_batch_failed", "factoring_batch_cancelled", "factoring_status_imported", "accounting_accounts_saved", "accounting_synced", "eld_linked", "hos_synced", "eld_fleet_imported", "fuel_imported", "fuel_csv_imported", "fuel_csv_removed", "fuel_flag_cleared", "fuel_flag_reopened", "ifta_rates_imported", "ifta_rates_sample_loaded", "ifta_rates_cleared", "ifta_miles_synced", "ifta_miles_routed", "ifta_miles_imported", "ifta_miles_import_cleared", "ifta_return_filed", "ifta_return_amended", "ifta_return_reopened", "carrier_vetted", "payroll_sent", "payroll_unconfirmed", "payroll_status_resolved", "partner_connected", "money_moving_switched", "api_key_created", "api_key_revoked", "webhook_endpoint_created", "webhook_secret_rotated", "webhook_endpoint_switched", "webhook_test_sent", "partner_event_replayed", "webhook_delivery_retried", "partner_sync_retried", "partner_issue_resolved", "partner_credentials_saved", "partner_event", "driver_link_flag"] },
  { key: "settings", label: "Settings", actions: ["thresholds_changed", "invoice_settings_changed", "license_need_changed", "company_changed", "ifta_id_changed", "timezone_changed", "lane_target_set", "kpi_note_saved", "signal_settings_changed", "notify_roles_changed", "leak_intake_saved", "who_files_1099_set", "escrow_rate_set"] }
];
