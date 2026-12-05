# Module finalization tracker

One row per module, in the order they are run. A fresh conversation reads this file, works on the FIRST row that is not `DONE`, and
updates the row as it goes (see 00_START.md). Only the founder's go-ahead moves a row to `DONE`.

Status words, in order:
- `TODO`: not started.
- `REVIEWING`: a session is running the review prompt (Phase 0 to 3). If you find this left over, the earlier session ended before its
  plan; start the review again.
- `PLANNED`: the plan was approved; the Plan column names the plan file. Next: ask that phase's questions, then build phase by phase.
- `BUILDING`: phases are being built; the Notes column says which phases are done (with commits).
- `GATE`: every phase is built; the Finalization Gate from the plan is being run.
- `DONE`: the gate passed, the work is committed and pushed, and the founder said it is finished. Date and commits in Notes.
- `BLOCKED`: waiting on the founder (answers, a migration, a deploy); Notes says on what. The next session asks about it first; it
  does not skip to the next module.

make_prompts.py fixed 2026-12-05: references to the missing plan restart-dev-first-then-cozy-naur.md dropped (no copy existed); Loads' two new actions added to its coverage. Validation passes.

| # | Module | Prompt | Status | Plan file | Notes |
|---|---|---|---|---|---|
| 1 | Loads | 01_loads.md | DONE | C:\Users\14698\.claude\plans\shimmying-wiggling-tiger-of-695fcde2-643b-4792-88aa-4894db11874e.md | review 2026-12-05, plan approved 2026-12-05 after two outside reviews; Phases A-D (C has a desk migration). Phase A answers: flat leg dropped by a non-billing role saves with no rate (Billing sets it via needs_rate); History margin columns + sorts removed for non-billing roles. Phase A built (uncommitted, 2026-12-05): drawer payload, relay receive/drop pay decided on the server, assign picker, History margin + sort coerced, CSV sort; tsc 0, eslint 0 errors, vitest 2585 pass (1 env-only fail without DATABASE_URL, passes with it), 22 integration files 214 pass, layout clean, live payload walk Dispatcher/Admin. Phase B answers: miles offered after a stop change, never overwritten ("Use" is its own save); import removal refused whole only for desk work since the import (a desk invoice, a desk payment, a driver statement), and the import's own invoice records are voided with it ("Import removed", revived on restore); miles correctable on an invoiced load until it is on a statement, layover locked at invoice. Phase B built (uncommitted, 2026-12-05): road miles offered in whole miles, Keep/Use step in the edit dialog (form takes the used miles, no stale draft), hours kept, geo only on a stop move; layover locked at invoice, miles at statement, reopen of a TONU on a statement refused, claimLoad statement guard; import removal guard + terminal scope + truck match scoped. The planned fee freeze was dropped: a post-invoice stop fee is the designed supplemental-invoice path (phase6-ops). tsc 0, eslint 0 errors, vitest 2587 pass, 140 integration files 1080 pass (new loads-freezes, load-import extended), layout clean Night/Day, live walk Dispatcher on DM-40002 (offer, Use, reopen; load put back to 245 mi Charlotte). Phase C answers: claims numbered CL-0001 per desk (existing backfilled by opened date), Part 370 cargo claims only (overcharges stay with Invoices); POD/BOL/rate con/lumper removal locked for everyone, admin included, once delivered, invoiced or on a statement (a newer copy is added instead). Phase C built (uncommitted, 2026-12-05): migrations 20270125000000_load_claim_dates (claim_number backfilled + UNIQUE, acknowledged/decided/status_advised/removed_at) and 20270125000100_document_kind_osd_photo (the OS&D photo kind was refused by the table's check since efbc6d3), exported to supabase/, applied on demo_test and local demo (Chris's OK), NOT on production: Chris applies both. Claims numbered under the workspace lock, forward-only with stamped dates, status letter past 120 days, removal only while open (kept hidden, number never reused), UI rights match the server, received date on the desk's calendar; POD/BOL/rate con/lumper locked under the load lock; upload refreshes like refreshLoads. tsc 0, eslint 0 errors, vitest 2596 pass, 141 integration files 1084 pass, layout clean Night/Day, live walk Dispatcher (CL-0001, acknowledged stamped; walk claim deleted from demo after). Phase D built (uncommitted, 2026-12-05): L8 import panels on the page edge (fieldset rule in terminal.css); L9 strict numbers (lib/numbers.ts readDecimal/readWhole: no hex, exponent or Infinity; "$1,500" reads 1500) in the load edit, trip forms, claims, actions.ts numField and receive rate, relay pin refused unless two plain numbers; L10 driver sheet as ruled rows, "What the driver sees", no JSON dump; L11 History/Deleted skip getAlerts; L13 the "Take something back" fold only when it holds an action. Found on the walk, fixed here (Chris: "Fix it in Loads now"): the drawer's Activity trail showed driver pay ("assigned at $0.50/mi", statement amounts) to roles without billing_details; listLoadAudit({seesPay:false}) now reads assign/reassign/statement events without the pay and without before/after (stored text untouched; Admin still sees it). tsc 0, eslint 0 errors; GATE passed 2026-12-05: prisma validate valid, demo_test migrations 134/134 up to date, tsc 0, eslint 0 errors (1 pre-existing warning in partner-actions.tsx), vitest unit+guardrails 221 files / 2607 pass (138 DB-gated files / 1091 skipped without RUN_DB_INTEGRATION; includes claims 8, numbers 5, audit-pay-hidden 5, load-edit 9, trip 8), DB integration 141 files / 1084 pass / 0 skipped on demo_test (tl-waveE1c 12/12 passed on first run, loads-freezes 6, loads-claims-papers 4), REQUIRE_PHONE_REPO=1 parity+supabase 2 files / 10 pass, phone jest 8 bridge suites / 88 pass + 3 component suites / 10 pass, next build exit 0, check-layout Clean 24 pages Night & Day, live walk Dispatcher/Admin on DM-40010 + Playwright Dispatcher RSC payload verified (no driver_pay, $0.50, or contractor; Admin shows driver_pay & $0.50/mi; DM-40010 restored to 537). Left for other modules: /audit page still shows pay to every role (Audit log, row 24); dispatch.ts:275 pay_changed reasons message names the previous pay to whoever reassigns (Dispatch queue, row 2); fuel and ifta scroll sideways at 1024 (div.dt-wrap, pre-existing; Fuel row 7, IFTA row 8). Production (2026-12-05, Chris): 20270125000000_load_claim_dates and 20270125000100_document_kind_osd_photo applied on truelane-desk ("applied now", re-check "was already in"); desk 30/30 and bridge 11/11 migrations present per Chris's verification CSVs; the table_without_rls check was not exported (unconfirmed). Gate item 9 walk recorded for Dispatcher/Admin only (Driver manager, Billing, Viewer at 1440/1024 not recorded). Committed 2026-12-05 as 725e1ab, pushed 2026-12-05 to desk/demo/truelane-dispatch ( scratch/, apps/scratch/, the HANDOFF_2026-11-13 docs and the redesign zip left out). DONE 2026-12-05 (Chris confirmed; commit 725e1ab, pushed; live walk for Driver manager, Billing, Viewer accepted as not recorded). |
| 2 | Dispatch queue | 02_dispatch_queue.md | TODO | | |
| 3 | Rate confirmations | 03_rate_confirmations.md | TODO | | |
| 4 | Quote a load | 04_quote_a_load.md | TODO | | |
| 5 | Customers | 19_customers.md | TODO | | moved before Invoices: its terms and authority feed Quote and Invoices |
| 6 | Invoices | 05_invoices.md | TODO | | phases C and D of the earlier plan wait on founder answers |
| 7 | Fuel | 08_fuel.md | TODO | | |
| 8 | IFTA | 09_ifta.md | TODO | | |
| 9 | Drivers | 10_drivers.md | TODO | | |
| 10 | Schedules | 11_schedules.md | TODO | | |
| 11 | Trucks | 12_trucks.md | TODO | | |
| 12 | Trailers | 13_trailers.md | TODO | | |
| 13 | Radar map | 14_radar_map.md | TODO | | |
| 14 | Messages | 15_messages.md | TODO | | |
| 15 | Alerts | 16_alerts.md | TODO | | |
| 16 | Signals | 17_signals.md | TODO | | |
| 17 | Planner | 18_planner.md | TODO | | |
| 18 | Lanes | 20_lanes.md | TODO | | |
| 19 | Leak ledger | 21_leak_ledger.md | TODO | | |
| 20 | Why it moved | 22_why_it_moved.md | TODO | | |
| 21 | KPI dashboard | 23_kpi_dashboard.md | TODO | | |
| 22 | Data health | 24_data_health.md | TODO | | |
| 23 | Partner issues | 25_partner_issues.md | TODO | | |
| 24 | Audit log | 26_audit_log.md | TODO | | |
| 25 | Settings | 27_settings.md | TODO | | |
| 26 | Settlements | 06_settlements.md | TODO | | two reviews done, plan complete 2026-11-29, pushed; run after the live bridge round trip |
| 27 | Payroll | 07_payroll.md | TODO | | plan complete (Phases 1-5); run last |
