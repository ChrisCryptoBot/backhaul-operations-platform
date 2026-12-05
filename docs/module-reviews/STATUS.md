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

| # | Module | Prompt | Status | Plan file | Notes |
|---|---|---|---|---|---|
| 1 | Loads | 01_loads.md | TODO | | |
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
