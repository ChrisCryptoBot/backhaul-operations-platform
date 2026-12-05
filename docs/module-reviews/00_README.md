# Module review prompts

One file per sidebar module (`01_loads.md` through `27_settings.md`). Each file is a complete paste: open a new Claude Code session in `TRUELANE`, paste the whole file, and let it run. It ends in a plan (`ExitPlanMode`); no code is written in that session.

## Order (heaviest real-world chaos first)

| # | Module | Code | Earlier review / plan on file |
|---|---|---|---|
| 01 | Loads | LD | yes (final plan, relay design, detention evidence B7, phone-desk sync) |
| 02 | Dispatch queue | DQ | yes (P0–P4 plan, relay design, phone-desk sync) |
| 03 | Rate confirmations (now inside Quote) | RC | yes (unified Quote review; `/rate-cons` redirects to `/quote` since `aa80c75`) |
| 04 | Quote a load | QT | yes (two reviews merged + R2/R3/B4/B6 hardening) |
| 05 | Invoices | IV | yes (full review + money plan; phases A & B built; C & D wait on answers) |
| 06 | Settlements | ST | yes (two reviews; plan complete 2026-11-29 + money plan + phone-desk sync) |
| 07 | Payroll | PY | yes (plan complete + money plan) |
| 08 | Fuel | FU | money plan only |
| 09 | IFTA | IF | money plan only |
| 10 | Drivers | DR | phone-desk sync plan + shifts/link docs only |
| 11 | Schedules | SC | no (`DRIVER_SHIFTS.md` spec only) |
| 12 | Trucks | TK | telematics/radar plan + `ASSET_HISTORY.md` |
| 13 | Trailers | TR | telematics/radar plan + `ASSET_HISTORY.md` |
| 14 | Radar map | MP | yes (contrast/tolls/POIs/routes/NWS plan + telematics/radar plan) |
| 15 | Messages | MS | phone-desk sync plan only |
| 16 | Alerts | AL | finalization design pass + `DESK_AUDIT_2026-11.md` |
| 17 | Signals | SG | finalization design pass + `SIGNALS.md` |
| 18 | Planner | PL | finalization design pass + `DRIVER_SHIFTS.md` |
| 19 | Customers | CU | no |
| 20 | Lanes | LN | no (R2/R3/B4/B6 status notes only) |
| 21 | Leak ledger | LK | telematics/leak-read + money plans |
| 22 | Why it moved | WM | money plan only (`WHY_IT_MOVED.md`) |
| 23 | KPI dashboard | KP | money plan only |
| 24 | Data health | DH | money plan + R2/R3/B4/B6 notes |
| 25 | Partner issues | PI | money plan + telematics/partner spec + showcase clips plan |
| 26 | Audit log | AU | `DESK_AUDIT_2026-11.md` only |
| 27 | Settings | SE | interface/look plans + R2/R3/B4/B6 + desk reconciliation; Auth/Scope/Env docs |

For a module that already had a review or plan, the prompt makes the new session audit every earlier finding (`FIXED` with commit + `file:line` / `STILL OPEN` / `WRONG`) and list settled founder decisions before looking for new gaps.

## What makes these prompts exhaustive and honest

- **Claim marks**: every statement of fact carries `[CODE]` (opened, `file:line`), `[RAN]` (executed test/DB query/browser walkthrough), `[SOURCED]` (fetched this session with URL/section), `[INFERRED]`, or `[UNSOURCED]`. An `[UNSOURCED]` item never becomes a plan step.
- **No regulation or API limits from memory**: eCFR, IRS, IFTA Inc., state laws, and partner terms/quotas/pricing must be fetched in session (`[SOURCED]`) or routed to open questions / pre-build checks.
- **Zero padding**: `"Nothing found; checked <files/queries>."` is explicitly valid for any lens.
- **Phase 0 baseline**: validates `dispatch-desk/prisma/schema.prisma`, runs `tsc --noEmit`, `eslint .`, unit + guardrail tests, DB integration tests against `demo_test` with `RUN_DB_INTEGRATION=true`, `REQUIRE_PHONE_REPO=1` parity checks + phone `jest --ci --forceExit` where touched, `next build`, CI status (`gh run list`), and `scripts/check-layout.mjs --base http://localhost:3104` in Night and Day.
- **Role walkthrough caveat**: the demo sign-in door (`src/server/tl/access.ts:22-27`, `src/lib/demo-session.ts:22-28`) provides the 5 core demo roles (`admin`, `dispatcher`, `driver_manager`, `accounting`, `viewer`) and always sets `grants: []`. Browser walkthroughs check those 5 roles at 1440 and 1024; `dispatcher + bill grant` is verified in server code and tests.
- **8 review lenses per module**:
  1. **Workflows** (daily loops, retyping, clicks at 50/500 trucks, search/filter/sort/batch).
  2. **Real-life chaos** (module-specific failure and mid-trip scenarios).
  3. **Edge cases, logic gaps & data integrity** (money rounding, strict parsing, TZ/DST, CAS/locking, transactional atomicity/orphan files, cache/`revalidatePath` invalidation, cross-module figure parity).
  4. **Partners, integrations & phone parity** (exact shipped adapters vs `NotLive` stubs vs `not-implemented.ts`, manual fallbacks, webhooks, Read API v1, vendored phone math/bridge SQL/Edge Functions).
  5. **Standards, compliance & retention** (`[SOURCED]` laws, `AuditEvent` completeness/immutability/redaction, retention periods).
  6. **Infrastructure limits & observability** (5/50/500-truck rows, measured Prisma query counts, N+1 & schema indexes, truncation disclosure, missing `vercel.json` cron scheduling & stale-cron alerts, `ServiceUsage` spend caps, silent failures).
  7. **Roles, permissions & security** (UI vs server `requirePage`/`guardRoute`/`requireCan`/`isPlatformAdmin`, terminal case-sensitivity & fences, cross-workspace/terminal IDOR, `/export/<kind>` / `/search` / `/api/v1/*` / `assertDriverSafe` leaks, CSV formula injection, upload MIME/XSS, SSRF, secret/TIN redaction).
  8. **UX, design system, forms, accessibility & print/export fidelity** (`check-layout.mjs` at 1440/1024/1500/1700 Night & Day, `docs/DESIGN_BRIEF.md` rules 1–13, `useDraft` survival on every form/dialog/reason/tick, no left-edge coloured strips, `loading.tsx`/`error.tsx`, keyboard/focus/contrast, CSS ratchets, `DocHead` `.rp`/PDF/CSV parity).
- **Phase 2.5 cold verification**: fresh-subagent re-check of every BLOCKER and MAJOR at its cited `file:line`, empty-search proof for every "missing" claim, schema-verified `migration yes/no`, and an **"Already solid (verified)"** table.
- **Phase 3 output**: top-of-plan state summary, ranked findings (**never drops or spills a BLOCKER or MAJOR**; only excess MINORs spill past 25), self-contained shipping phases with human-runnable desk acceptance tests, open founder questions, pre-build checks, and a concrete **Finalization Gate**.

## Shared & non-sidebar coverage map

Every sub-route, API endpoint, cron, export, and cross-cutting boundary in `dispatch-desk/apps/web/src/app` is explicitly owned so nothing falls between modules:

| Surface / Route | Owning module prompt(s) |
|---|---|
| `/loads/import`, `/loads/import/weekly`, `/documents/*`, `/detention/[loadId]`, `/search`, `/export/loads`, `GET /api/v1/loads` | `01_loads.md` (weekly history also in `21_leak_ledger.md`) |
| `POST /(public)/bridge/cron` (dispatch/answers, docs, stops, messages, pay, receipts, questions, invites) | `02_dispatch_queue.md`, plus touchpoints in `01_loads.md`, `06_settlements.md`, `10_drivers.md`, `15_messages.md` |
| `/rate-cons` (redirect since `aa80c75`) & Quote rate-con intake | `03_rate_confirmations.md` |
| `/kpi/quotes`, `/export/quote-decisions`, `/geo/measure`, `/geo/suggest`, `/fuel/eia` | `04_quote_a_load.md` (`/fuel/eia` also `08_fuel.md`) |
| `/fmcsa/lookup` | `04_quote_a_load.md`, `19_customers.md` |
| `/invoices/[id]`, `/invoices/[id]/pdf`, `/invoices/[id]/packet`, `/invoices/factoring`, `/invoices/journal`, `/invoices/schedule`, `/export/invoices`, `GET /api/v1/invoices`, `GET /api/v1/payments` | `05_invoices.md` |
| `/settlements/[id]`, `/settlements/[id]/pdf`, `/receipts/[id]`, `/export/settlements`, `/export/settlement-lines`, `GET /api/v1/settlements` | `06_settlements.md` |
| `/payroll/1099`, `/export/payroll-import`, `/export/contractor-1099` | `07_payroll.md` |
| `/fuel/import`, `/export/fuel` | `08_fuel.md` |
| `/ifta/rates`, `/ifta/trucks/[id]`, `/export/ifta`, `/export/ifta-audit` | `09_ifta.md` |
| `/drivers/[id]`, `/drivers/import`, `/drivers/pick` | `10_drivers.md` |
| `/fleet/[id]`, `/fleet/import`, `/fleet/pick` | `12_trucks.md` |
| `/trailers/[id]`, `/trailers/import`, `/trailers/pick`, `/export/trailers` | `13_trailers.md` |
| `/fleet/map/data` | `14_radar_map.md` |
| `/messages/send`, `/messages/file/[id]` | `15_messages.md` |
| `/signals/report`, `POST /(public)/signals/cron` | `17_signals.md` |
| `/customers/[id]`, `/export/kpi-brokers` | `19_customers.md` |
| `/lanes/detail`, `/export/kpi-lanes` | `20_lanes.md` |
| `/leaks/intake`, `/export/leaks`, `/export/leaks-weeks`, `/export/leaks-items` | `21_leak_ledger.md` |
| `/kpi/report`, `/kpi/choices`, `/export/kpi-drivers`, `/export/kpi-weeks`, `/export/kpi-trucks`, `/export/kpi-cash` | `23_kpi_dashboard.md` |
| `/data-health/report`, `/export/data-health`, `/export/data-health-checks` | `24_data_health.md` |
| `/partners/showcase`, `/partners/status`, `/partners/oauth/[provider]/callback`, `POST /(public)/partners/cron`, `POST /(public)/partners/webhook/[provider]/[token]` | `25_partner_issues.md` (payroll poll also `07_payroll.md`; evidence freeze also `01_loads.md`; retention purges also `12_trucks.md`, `14_radar_map.md`) |
| `/export/audit` | `26_audit_log.md` |
| `/settings/rules`, `/settings/requests`, `/export/[kind]` gateway, `/`, `/sign-in`, `/sign-up*`, `/enterprise*`, `/no-workspace`, `/auth/*`, `middleware.ts`, shell/layouts/error boundaries | `27_settings.md` |

## Keeping them current

`make_prompts.py` reads the actual repository and enforces mechanical completeness before writing any file. Regenerate from this folder whenever files, routes, models, exports, actions, plans, or memory notes change:

```powershell
python -I make_prompts.py
```

The script refuses to write and exits `1` unless **100%** of these hold:
- Every file, test, guardrail test, memory note, plan file, desk doc, design handoff `.dc.html`, and phone touchpoint path exists on disk.
- Every `page.tsx`, `layout.tsx`, `loading.tsx`, `error.tsx`, `global-error.tsx`, `not-found.tsx`, and `route.ts` under `dispatch-desk/apps/web/src/app` (`117/117`) is covered.
- Every Prisma model in `dispatch-desk/prisma/schema.prisma` (`80/80`) is covered.
- Every CSV kind in `EXPORT_KINDS` (`23/23`) is covered.
- Every exported server action in `src/app/(desk)/actions.ts` and `src/app/(public)/actions.ts` (`209/209`) is covered.
- Every adapter under `src/server/partners/adapters` and `src/server/notify/adapters` (`17/17`) is covered.
- Every phone bridge migration `TRUELANE/supabase/migrations/*_bridge_*.sql` (`17/17`) is covered.
- Every module defines all 8 non-empty lenses and zero duplicate entries.
- Every `path:line` the prompts cite (for example `src/server/tl/access.ts:22-27`, `lib/nav.ts:57`) has an entry in `LINE_ANCHORS`, and that
  range still holds the anchor text. When code moves, the run fails with `STALE LINE REFERENCE`: fix the line numbers, then the anchor.
  A new citation without an anchor fails with `LINE REFERENCE WITHOUT AN ANCHOR`.
- `vercel.json` still has no `crons` (several prompts state that as fact), and no layout slug contains a double quote (the layout command
  wraps `--only` in double quotes so a `>` in a slug is not read as a shell redirect).
