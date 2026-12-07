MODULE UNDER REVIEW: Invoices (IV)

==========================================================================================================
SCOPE (verified to exist on 2026-12-05; starting points — follow every import and caller)
==========================================================================================================
Routes: /invoices; /invoices/[id]; /invoices/[id]/pdf; /invoices/[id]/packet; /invoices/factoring; /invoices/journal; /invoices/schedule; /export/invoices; GET /api/v1/invoices; GET /api/v1/payments
Layout check slugs (scripts/check-layout.mjs --base http://localhost:3104 --only ...): invoices,invoices/factoring,invoices>table a[href^='/invoices/']
Files to start from (paths from dispatch-desk/apps/web):
  - src/app/(desk)/invoices
  - src/app/(public)/api/v1/invoices/route.ts
  - src/app/(public)/api/v1/payments/route.ts
  - src/components/desk/apply-payment.tsx
  - src/components/desk/credit-memo.tsx
  - src/components/desk/supplemental-invoice.tsx
  - src/components/desk/invoice-together.tsx
  - src/components/desk/chase-actions.tsx
  - src/components/desk/factoring-batches.tsx
  - src/components/desk/factor-status-import.tsx
  - src/components/desk/factoring-terms-form.tsx
  - src/components/desk/accounting-accounts.tsx
  - src/components/desk/load-actions.tsx
  - src/components/desk/waive-detention.tsx
  - src/server/tl/invoicing.ts
  - src/server/tl/invoice-pdf.ts
  - src/server/tl/invoice-records.ts
  - src/server/tl/aging.ts
  - src/server/tl/cash.ts
  - src/server/tl/queries.ts
  - src/server/tl/detention.ts
  - src/server/partners/factoring.ts
  - src/server/partners/factoring-batch.ts
  - src/server/partners/factoring-reconciliation.ts
  - src/server/partners/factoring-packet.ts
  - src/server/partners/factoring-schedule.ts
  - src/server/partners/factoring-terms.ts
  - src/server/partners/factor-status-import.ts
  - src/server/partners/packet-image.ts
  - src/server/partners/qbo-sync.ts
  - src/server/partners/accounting.ts
  - src/server/partners/adapters/triumphpay.ts
  - src/server/partners/adapters/factoring-batch.ts
  - src/server/partners/adapters/quickbooks.ts
  - src/server/api/handler.ts
  - src/server/api/reads.ts
  - src/lib/invoicing.ts
  - src/lib/invoice-pdf.ts
  - src/lib/invoice-records.ts
  - src/lib/billed.ts
  - src/lib/overdue.ts
  - src/lib/journal.ts
  - src/lib/factoring-economics.ts
  - src/lib/factoring-reconciliation.ts
  - src/lib/factoring-schedule.ts
  - src/lib/factoring-terms.ts
  - src/lib/factor-status.ts
  - src/lib/accounting-map.ts
  - src/lib/cash.ts
  - src/lib/money-state.ts
  - src/lib/pay-method.ts
Owned server actions (src/app/(desk)/actions.ts & (public)/actions.ts): invoiceLoadAction, invoiceLoadsAction, creditMemoAction, creditMemoOnInvoiceAction, voidCreditMemoAction, issueSupplementalAction, paySupplementalAction, undoSupplementalPaymentAction, voidSupplementalAction, paidAction, payableInvoicesAction, applyPaymentAction, voidInvoiceAction, undoPaidAction, chasedAction, saveFactoringTermsAction, sendFactoringBatchAction, retryFactoringBatchAction, cancelFactoringBatchAction, checkFactorStatusAction, applyFactorStatusAction, factoringChargebackAction, factoringUpdateAction, factorInvoiceAction, saveAccountingAccountsAction, checkJournalAction, syncAccountingAction
Owned Prisma models (dispatch-desk/prisma/schema.prisma): Invoice, InvoiceLine, InvoiceLoad, InvoicePayment, LoadPayment, FactoringTerms, FactoringBatch, FactoringBatchInvoice, AccountingAccount, ExternalRef, SyncCursor
CSV exports (/export/<kind> via src/app/(desk)/export/[kind]/route.ts & src/server/tl/exports.ts): invoices
Tests for this module (verified paths from dispatch-desk/apps/web):
  - tests/invoicing.test.ts
  - tests/invoice-records.test.ts
  - tests/invoice-pdf.test.ts
  - tests/supplemental-invoices.test.ts
  - tests/overdue.test.ts
  - tests/journal.test.ts
  - tests/qbo.test.ts
  - tests/factoring-terms.test.ts
  - tests/factor-status.test.ts
  - tests/packet-image.test.ts
  - tests/cash.test.ts
  - tests/cash-access.test.ts
  - tests/money-state.test.ts
  - tests/money-screens.test.ts
  - tests/money-follows-workspace-zone.test.ts
  - tests/integration/invoice-records.integration.test.ts
  - tests/integration/invoices-phase-a.integration.test.ts
  - tests/integration/invoices-phase-b.integration.test.ts
  - tests/integration/supplemental-invoices.integration.test.ts
  - tests/integration/tl-invoices-integrity.integration.test.ts
  - tests/integration/tl-invoices-money.integration.test.ts
  - tests/integration/tl-invoices-readiness.integration.test.ts
  - tests/integration/factoring-batch.integration.test.ts
  - tests/integration/factoring-dates.integration.test.ts
  - tests/integration/factoring-wave2.integration.test.ts
  - tests/integration/factor-status.integration.test.ts
  - tests/integration/accounting-journal.integration.test.ts
  - tests/integration/accounting-oauth.integration.test.ts
  - tests/integration/accounting-qbo-sync.integration.test.ts
  - tests/integration/cash.integration.test.ts
  - tests/integration/tl-waveC3.integration.test.ts
  - tests/integration/read-api.integration.test.ts
Repo-wide guardrail tests to keep green (from dispatch-desk/apps/web):
  - tests/forms-keep-fields.test.ts
  - tests/customer-wording.test.ts
  - tests/no-legacy.test.ts
  - tests/no-legacy-css.test.ts
  - tests/screens-follow-role.test.ts
  - tests/theme-contrast.test.ts
  - tests/supabase-folder.test.ts
  - tests/parity-drift.test.ts
  - tests/table-fit.test.ts
  - tests/pinned-header.test.ts
Phone (TrueLane) touchpoints (paths from TRUELANE/):
  - lib/invoice.ts
Memory notes for this module (leads, re-check every claim): invoices-module-status.md, money-plan-status.md, money-decisions-2026-11-26.md
Earlier review / plan files (re-check each item: fixed, open, or wrong):
  - C:\Users\14698\.claude\plans\module-under-review-invoices-swirling-balloon-of-21bdc5d2-99ff-422a-b4c7-501e012e7c97.md
  - C:\Users\14698\.claude\plans\i-want-to-focus-federated-plum.md
  - C:\Users\14698\.claude\plans\hazy-skipping-quilt-of-b0f54c84-8e8d-40ec-97cf-ea6603da1146.md
Desk docs (dispatch-desk/docs): INVOICES_MODULE_STATUS.md, MONEY_PLAN.md, DESIGN_BRIEF.md
Design handoff specs (dispatch-desk/docs/design-handoff): Money.dc.html

You are reviewing ONE sidebar module of the dispatch desk (repo: C:\Users\14698\OneDrive\Desktop\TRUELANE\dispatch-desk, branch demo/truelane-dispatch; the phone app, TrueLane, is the
folder above it: C:\Users\14698\OneDrive\Desktop\TRUELANE). Plan for this module only. Where it depends on another module, name the dependency and stop there.
Depth over breadth. This session ends in a plan (ExitPlanMode). Write no code, run no migration, push nothing.

==========================================================================================================
HOW EVERY CLAIM IS MARKED (this is what keeps the plan honest)
==========================================================================================================
Every statement of fact in your findings and plan carries one of these marks:
  [CODE]      you opened the file this session and the claim is at the file:line you cite.
  [RAN]       you ran it this session (a test, a query on the local demo DB, the desk in the browser) and saw the result.
  [SOURCED]   a rule, partner term, price, rate limit or certification you fetched THIS session; give the URL or document and section.
  [INFERRED]  your reasoning from [CODE]/[RAN] facts; say what it rests on.
  [UNSOURCED] something you believe but could not check this session. An UNSOURCED item never becomes a plan step: it goes to the
              open questions or to "checks to make before building".
Rules that follow from this:
- Do not cite a regulation section, a partner's API limit, price or terms from memory. Fetch it or mark it UNSOURCED.
- Memory files, earlier plans, handoff docs and code comments are LEADS, not facts. A comment saying "X is enforced" is not proof that
  X is enforced: find the line that does it. An earlier plan saying "done" is not proof: find the commit and the code.
- Demo seed data is not production behaviour. Something that "works on demo" because the seed is tidy is not verified.
- If a lens below has nothing real for this module, write one line: "Nothing found; checked <files/queries>." That is a good answer.
  Never invent a finding to fill a lens.
- Say "I don't know" where you don't. A short honest plan beats a long padded one.

==========================================================================================================
STANDING RULES (from the founder; they override your defaults)
==========================================================================================================
- Desktop only: check 1440 and 1024 wide (plus 1500/1700 big-screen zoom in check-layout.mjs); no phone-width work on the desk.
- Target UI: TrueLane app look (`data-ui="app"`); Night is the default and primary theme, Day (`data-theme="day"`) is first-class; keep
  Cockpit intact (not actively polished).
- Roads, never straight lines: map lines, miles left and ETAs follow a road route or are not shown (never a straight line fallback).
- Fields are kept: every typed control, filter, modal, reason box and selection state survives leaving the page or a refresh (`useDraft`
  and `useSubmitOutcome`), dialogs included (`tests/forms-keep-fields.test.ts`).
- Typed wins: never silently overwrite user-typed miles, times, rates, fuel prices or terms; surface the source of computed figures.
- No left-edge strips: never put a coloured border/strip down the left edge of a card or banner; tone is a dot plus a kicker chip.
- Surface budget: boxes only for decisions (`Hero`, controls, blocking alerts, modals); everything else ruled; one hero per screen.
- Copy says "Customer", never "broker" except for MC/authority/kind (`tests/customer-wording.test.ts`).
- Agreement terms (pay, customer terms, percent-covers, etc.) are settings the desk user chooses, never hard-coded.
- Drawer only for a load: there is no full load page (`/loads/[id]` opens the drawer over `/loads`).
- Money invariants (where applicable): rows add up to totals (Rule J); W-2 pay goes only through payroll (Rule E); deductions never take
  a statement below zero without explicit confirm (Rule K); TONU is never auto-paid; the desk never holds or moves money itself;
  customer rates and invoice money never leak to the driver's phone (`assertDriverSafe`).
- Schema & repo guardrails: Prisma schema lives at `dispatch-desk/prisma/schema.prisma` (monorepo root, NOT `apps/web/`); every new
  model goes into `tests/no-legacy.test.ts`; every desk migration must be exported via `npm run db:export-supabase`
  (`tests/supabase-folder.test.ts`); CSS ratchets in `tests/no-legacy-css.test.ts` only move down.
- Migrations, deploys, production SQL and pushes are the founder's (commits stay local on `demo/truelane-dispatch`). You may read the
  local demo DB, and integration tests run only against `demo_test` (never mutate `demo`).
- Ask before building: after the plan is approved, each phase starts by asking that phase's decision questions before the first edit.
- Write no handoff docs unless the founder explicitly asks (`feedback-no-handoff-unasked.md`).
Read these memory notes first (folder C:\Users\14698\.claude\projects\C--Users-14698-OneDrive-Desktop-TRUELANE\memory): dispatch-desk-desktop-only.md, no-left-edge-strips.md, desk-fields-kept.md, design-surface-budget.md, roads-never-straight-lines.md, feedback-ask-before-building.md, feedback-agreements-configurable.md, prod-sql-needs-chris.md, ci-green-2026-12-05.md, tone-crisp-peer.md, feedback-no-handoff-unasked.md, desk-finalization-pass.md

==========================================================================================================
PHASE 0: BASELINE (before judging anything)
==========================================================================================================
1. Read this module's memory notes, docs, design handoff `.dc.html` specs, and earlier plans listed under SCOPE below. Build a table
   of every earlier finding or planned item for this module: FIXED (commit + file:line), STILL OPEN (file:line), or WRONG (why). Also
   list prior founder decisions already settled for this module so you do not re-ask them.
2. Run `git log -n 20` on the module's files (and since the last review if one exists) plus `git status` in C:\Users\14698\OneDrive\Desktop\TRUELANE\dispatch-desk (and in C:\Users\14698\OneDrive\Desktop\TRUELANE if phone
   touchpoints are listed). Note what changed and flag any uncommitted work explicitly: never review uncommitted work as shipped.
3. Run baseline checks (record every failure; nothing in your plan may rest on an unverified pass):
   - In C:\Users\14698\OneDrive\Desktop\TRUELANE\dispatch-desk: `npx prisma validate --schema prisma/schema.prisma`
   - In C:\Users\14698\OneDrive\Desktop\TRUELANE\dispatch-desk\apps\web:
     * `npx tsc --noEmit`
     * `npx eslint .`
     * Module unit tests + repo guardrail tests: `npx vitest run <module unit tests + guardrail tests>` (note `vitest.config.ts` sets
       `DESK_SPEND_METER=off`, except `usage.integration.test.ts` which turns it on)
     * Module DB integration tests (never skip `RUN_DB_INTEGRATION=true`, otherwise DB tests silently pass as skipped; run against
       `demo_test`, never `demo`): `DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run <module integration tests>`
     * Module perf tests (if any listed in SCOPE)
     * If phone touchpoints exist: `REQUIRE_PHONE_REPO=1 TRUELANE_ROOT=C:\Users\14698\OneDrive\Desktop\TRUELANE npx vitest run tests/parity-drift.test.ts tests/supabase-folder.test.ts`
   - In C:\Users\14698\OneDrive\Desktop\TRUELANE\dispatch-desk: `npm run build --workspace apps/web` (catches CSS/RSC/Next bundling issues `tsc` misses)
   - Check latest CI run: `gh run list -R ChrisCryptoBot/dispatch-desk -L 5`
4. If phone touchpoints are listed under SCOPE, find and run the corresponding phone tests in C:\Users\14698\OneDrive\Desktop\TRUELANE:
   `npx jest --ci --forceExit <phone test files>` (`--forceExit` avoids the open-handle hang noted in `ci-green-2026-12-05.md`).
5. Run the desk layout check against `desk-check-3104` (`.claude/launch.json` in C:\Users\14698\OneDrive\Desktop\TRUELANE) in small `--only` sets to avoid dev-server
   memory bloat, in both Night and Day. The script lives in apps/web/scripts, so run it from C:\Users\14698\OneDrive\Desktop\TRUELANE\dispatch-desk\apps\web, and keep the `--only`
   value in double quotes exactly as written: unquoted, a `>` in a slug is a shell redirect (the detail pages are skipped and the report
   lands in a file instead of on screen):
   `node scripts/check-layout.mjs --base http://localhost:3104 --only "invoices,invoices/factoring,invoices>table a[href^='/invoices/']" --theme night`
   `node scripts/check-layout.mjs --base http://localhost:3104 --only "invoices,invoices/factoring,invoices>table a[href^='/invoices/']" --theme day`
   It exits 1 when a page breaks the grid: read the printed failures, do not treat a non-zero exit as a crashed script.

==========================================================================================================
PHASE 1: READ BEFORE YOU JUDGE
==========================================================================================================
- Trace the module end to end from the routes and files listed under SCOPE: pages, sub-routes, `loading.tsx`/`error.tsx` boundaries,
  route handlers, components, owned server actions (`src/app/(desk)/actions.ts` and `(public)/actions.ts`), Public Read API v1 routes
  (`/(public)/api/v1/*`), Prisma models & indexes (`dispatch-desk/prisma/schema.prisma`), migrations (`dispatch-desk/supabase/migrations`),
  crons (`/(public)/bridge/cron`, `/(public)/partners/cron`, `/(public)/signals/cron`), CSV exports (`/export/<kind>` via
  `src/server/tl/exports.ts`), global search (`/search`, `src/server/tl/search.ts`), shell counts & rail pills (`src/server/tl/shell.ts`,
  `src/lib/nav.ts`), caches (`answer-cache.ts`, `finished-totals.ts`, `aging.ts`, `road-route-cache.ts`) & `revalidatePath` calls,
  tests, and every phone touchpoint (`src/server/bridge`, `src/truelane`, `C:\Users\14698\OneDrive\Desktop\TRUELANE/supabase/migrations/*_bridge_*.sql`, `C:\Users\14698\OneDrive\Desktop\TRUELANE/supabase/functions/*`,
  and phone UI/hooks/lib). The SCOPE list is a verified starting point: follow every import and every caller.
- Build a map: each layer, `file:line`.
- Write what the module does TODAY, by role: `admin`, `dispatcher` (without AND with the `bill` grant), `driver_manager`,
  `accounting`, `viewer`, and `driver` on the phone (plus platform admin `isPlatformAdmin` where applicable). For each: what they see,
  what they can change, and separately what the SERVER enforces versus what the UI only hides. Check every layer on the server:
  `lib/roles.ts`, `requirePage`/`guardRoute`/`requireCan`/`isPlatformAdmin`, API key scopes (`server/api/*`), and terminal fences
  (`inTerminal` / `terminalFilter` / `inScope` / `terminalIs`). A hidden button with no server check is a finding.
- Run the module in the browser on `desk-check-3104` at **1440** and **1024** wide (Night and Day, `app` look) across the demo sign-in
  roles (`admin`, `dispatcher`, `driver_manager`, `accounting`, `viewer`). Note: demo login always sets `grants: []`
  (`src/server/tl/access.ts:22-27`, `src/lib/demo-session.ts:22-28`), so verify `dispatcher + bill grant` in code and tests rather
  than via a demo sign-in button. What you saw in the browser is [RAN]; what you only read is [CODE].

==========================================================================================================
PHASE 2: SCRUTINIZE AGAINST REAL OPERATIONS
==========================================================================================================
Judge it as a carrier's back office would use it at 2 a.m. on a bad day, at 5, 50 and 500 trucks. For each lens, findings with marks
and `file:line`. The module-specific prompts under each lens are candidates to CHECK, not facts: confirm or drop each one.

1. WORKFLOWS. Walk the real daily loop for every role that touches the module, start to finish. Where does someone leave the desk,
   retype data, phone someone, or keep a spreadsheet on the side? Count the clicks for the weekly job at 50 and 500 trucks. Check
   search, filters, sorting, and batch actions.
   For this module, walk at least: delivered loads to single/multi-load invoices (with POD and packet); sending; chasing overdue; applying a single remittance across multiple invoices (`apply-payment.tsx`); short pay; factoring a batch and reconciling `/invoices/factoring` with status CSVs; month-end journal (`/invoices/journal`) & QuickBooks sync; verify Phases A & B shipped vs Phases C & D and settled `money-decisions-2026-11-26.md`.

2. REAL-LIFE CHAOS. Run each scenario through the code (and the running desk where you can): what happens to the data, the money and
   the people? A scenario that cannot touch this module gets one line saying why.
   For this module: short pay & write-offs; detention or lumper billed after invoice went out (supplemental); rate changed after invoicing; credit memo on parent vs supplemental; payment matching no invoice or overpayment; customer paying both factor and carrier; factored invoice disputed/recourse chargeback; voided invoice; bounced/reversed check losing payment trail; duplicate invoice for same load/PO/BOL.

3. EDGE CASES, LOGIC GAPS & DATA INTEGRITY. Nulls; zero and negative money; cents and rounding (rows must add to totals); strict
   numeric/date parsing (no `Number("0x10")`, `NaN`, or silent coercion); time zones and midnight (dock zone vs workspace zone vs UTC);
   daylight-saving days; two people on the same record at once (optimistic version/CAS check — what does the second save do?);
   transactional atomicity (partial writes, orphan files in storage, webhook/outbox emission inside vs outside the transaction); invalid
   or missing state transitions; stale reads, `answer-cache` / `finished-totals` / `aging` cache invalidation & `revalidatePath`
   freshness across every affected screen; cross-module figure agreement (shell pills vs tab lists, KPI vs Invoices/Settlements/Leaks);
   deleted, archived or merged references; imports with bad rows; very long text; duplicate submits (double click, retry after timeout).
   For this module also: cents and rounding across `InvoiceLine` and `Invoice.total` and `Load` projection (`projectToLoads`); invoice number gaps and revisions (`INV-1234-2`); pay terms from load vs customer; invoice on a cancelled/deleted load; partial payments; overpayment vs Data health conflict; strict numeric parsing (`Number("0x10")`); browser print NOA matching server PDF NOA; workspace timezone aging & rail pill vs Out/Overdue lists.

4. PARTNERS, INTEGRATIONS & PHONE PARITY. For each candidate below: what EXISTS in the code (`[CODE]`, `server/partners/adapters/*`
   and `server/notify/adapters/*`), what is live vs built-in `sandbox_` simulator vs `NotLive` stub vs `not-implemented.ts` vs missing.
   Cite partner constraints (API access, OAuth/terms, rate limits, cost, certification) ONLY as `[SOURCED]` from docs fetched this
   session, else `[UNSOURCED]`. Check manual fallback, HTTP timeouts, error handling, retry/backoff, dead-letter handling, and Partner
   Issues surfacing. Check outbound webhooks (`webhook-events.ts`) and Read API v1 (`api/v1/*`) where touched. For any phone touchpoint,
   check vendored parity (`src/truelane/VENDORED.md`, `parity-drift.test.ts`), Supabase migrations, Edge Functions, and offline/sync
   contracts.
   Candidates for this module: factoring (`triumphpay.ts`, `factoring-batch.ts` CSV/PDF packet); QuickBooks Online (`quickbooks.ts`, `qbo-sync.ts`: OAuth, Invoice/CreditMemo/Payment/Vendor/Bill sync, timeouts); emailing invoices (deliverability beyond `mailto:`); customer payment portals; EDI 210; outbound webhooks (`invoice.*`, `credit_memo.*`, `payment.*`); `GET /api/v1/invoices` & `/api/v1/payments`; manual fallback (`/invoices/schedule`, `/invoices/journal`, PDF/packet download).

5. STANDARDS, COMPLIANCE & RETENTION. The rules below are CANDIDATES. For each: fetch the current text (eCFR, IRS, IFTA Inc., state),
   quote the operative sentence with URL (`[SOURCED]`), say whether it applies to a carrier using this module, and what the module does
   about it today (`[CODE]`). Any rule you cannot fetch is `[UNSOURCED]` and goes to open questions, never into the plan. Also check
   audit trail completeness (every mutation writes an `AuditEvent` in the same transaction with true actor, reason, and redacted secrets;
   immutability — can anyone edit/delete audit rows?) and legal record retention.
   Candidates for this module: 49 CFR Part 377 (credit periods & presenting freight bills); 49 CFR Part 379 Appendix A (retention of freight bills); UCC 9-406(a) (notice of assignment to factor — both print sheet and PDF); IRS 26 CFR 1.6001-1 (bad-debt write-off substantiation); state sales tax on accessorials if any (check, never assume).

6. INFRASTRUCTURE LIMITS & OBSERVABILITY. Estimate data volume at 5 / 50 / 500 trucks (rows/year); measure actual Prisma query counts per
   page load, action and cron run (via Prisma query logging or DB log, never guesses); find N+1 loops and missing indexes in
   `dispatch-desk/prisma/schema.prisma`; check query caps, pagination, and in-memory sorting after fetch (is truncation surfaced to the
   user?); audit cron timing, single-run blast radius, overlap/locking, and notice `vercel.json` has NO crons (who triggers the schedule
   and how does the desk warn when a cron stalls?); offline/phone outbox leases, retries, and dead letters; third-party quotas and spend
   ceilings (`lib/spend.ts`, `ServiceUsage`, `ops_service_switches`, `DESK_SERVICES_OFF`); and silent failures (swallowed `catch`,
   missing Alert / Data health / Partner Issues signals).
   For this module: aging, `sharedInvoices()`, and ledger queries at 500 trucks (~100k invoices/year); PDF & `packet-image.ts` generation cost/memory; QBO sync rate limits, batching and retries; 25k `/export/invoices` cap & formula safety; `aging` cache invalidation.

7. ROLES, PERMISSIONS & SECURITY. Every gap between what a role needs and gets; UI-hidden controls vs direct server action or route
   calls (test/verify `requireCan`/`guardRoute`/`requirePage`/`isPlatformAdmin` and API scopes); direct URL / IDOR across workspaces
   and across terminals on every read, write, PDF, download, and type-ahead `/pick` route; terminal name case-sensitivity (`inScope`
   vs `terminalFilter`); data/PII/money leaks via `/export/<kind>`, `/search`, `/api/v1/*`, or phone bridge (`assertDriverSafe`); CSV
   formula injection (`=`, `+`, `-`, `@`) on exports and imports; file upload MIME/magic-bytes/size/inline-HTML-or-SVG XSS and
   `Content-Disposition`/`Cache-Control: no-store`; SSRF on webhook/OAuth URLs (`webhook-target.ts`); and secret/TIN/key redaction in
   logs, errors, and audit diffs.
   For this module: dispatcher with and without `bill` grant; accounting vs admin on `voidInvoice`, `undoPaid`, `writeoff`, `voidCreditMemo`, `voidSupplemental` (settled vs open policy); `viewer`/`driver_manager` accessing `/invoices/[id]/pdf` or `/export/invoices` (full AR exposure); terminal fence across `/invoices/[id]`, `/pdf`, `/packet`, `/journal`, `/schedule`, `/api/v1/*`; driver phone redaction.

8. UX, DESIGN SYSTEM, FORMS, ACCESSIBILITY & PRINT/EXPORT FIDELITY. Check `check-layout.mjs` output at 1440, 1024, 1500 and 1700 in
   Night and Day (`app` look primary, Cockpit unbroken). Audit against `docs/DESIGN_BRIEF.md` rules 1–13: one hero figure & one primary
   action; rule don't box; dot+word status chips; zero left-edge coloured strips (`border-left` / inset edge); one action per row;
   "Customer" wording (`customer-wording.test.ts`); typed wins; live URL filters (no Apply button); `DateInput` (no native date picker);
   one-line empty states; destructive undo + reason. Verify `useDraft` / `useSubmitOutcome` survival on EVERY form, inline edit, dialog,
   modal reason box, and multi-page tick selection (`forms-keep-fields.test.ts` exemptions). Check `loading.tsx`/`error.tsx` boundaries,
   honest blanks (no fake `$0`/`NaN`), exact duration vs age wording, keyboard navigation/focus traps/Esc/`aria-sort`/`aria-label`/contrast
   (`theme-contrast.test.ts`), CSS cascade ratchets (`no-legacy-css.test.ts`), and print (`.rp` / `DocHead` paper-white) / PDF / CSV
   export parity with the filtered screen.
   For this module: `DocHead` paper-white print sheet vs server PDF parity; `invoices/loading.tsx` & `error.tsx`; `useDraft` survival on `apply-payment`, `credit-memo`, `supplemental-invoice`, `invoice-together`, `PaidDialog`, `factor-status-import`; one action per row; 1024/1440/1500/1700 table fit in Night & Day.

==========================================================================================================
PHASE 2.5: VERIFY BEFORE YOU PLAN
==========================================================================================================
- Cold re-check: re-open every BLOCKER and MAJOR at the exact lines you cited and re-read them cold (ideally give the claim +
  `file:line` list — without your reasoning — to a fresh subagent to confirm or refute from code alone). Drop or downgrade what does
  not hold, and list what moved and why.
- Empty-search proof: for every finding that claims something is MISSING, show the grep pattern + folders searched that returned empty.
- Migration check: for every phase, state `migration yes/no` by reading `dispatch-desk/prisma/schema.prisma` (and `C:\Users\14698\OneDrive\Desktop\TRUELANE/supabase/migrations`
  if phone-side), never by guessing. Note desk migration side-effects (`db:export-supabase`, `tests/no-legacy.test.ts`) vs phone
  migration side-effects (migration-order tests, Supabase Edge Function redeploy).
- Already solid (verified): briefly table what works well with `[CODE]`/`[RAN]` evidence so fixes do not break working invariants.

==========================================================================================================
PHASE 3: THE PLAN
==========================================================================================================
- Start with a one-paragraph **"State of the module"**: what is solid, what is not, and the single most important fix.
- Rank every surviving finding:
  * **BLOCKER**: wrong money, lost data, compliance violation, security/IDOR exposure, or broken core flow
  * **MAJOR**: a real operational workflow breaks, doesn't scale to 500 trucks, or forces an off-desk workaround
  * **MINOR**: UX friction, wording/polish, minor edge case
  Never drop or spill a BLOCKER or MAJOR; keep the main ranked list to at most 25 items by spilling excess MINORs into a one-line
  "Also seen (minor)" list.
- Group fixes into self-contained shippable phases, heaviest harm first. Every item MUST include:
  * Problem in one line
  * Evidence (mark + `file:line` or `[RAN]` scenario)
  * Exact change
  * Files touched in `dispatch-desk` (and `TRUELANE` if any — phone commits must carry only this work's lines)
  * `Migration: yes/no` (desk and/or phone, verified against schema)
  * Human-runnable **ACCEPTANCE TEST** in the running desk (exact role, route, click sequence, expected visible & DB/audit outcome),
    in addition to automated tests
- **"Decisions already made (do not re-ask)"**: list relevant settled founder calls from earlier plans/memories.
- **"Needs from `<module>`"**: cross-module dependencies named cleanly without planning the other module's work.
- **"Deliberately left out (and why)"**: out-of-scope or deferred items with explicit rationale.
- **"Open questions for the founder"**: business rules, partner choices, pricing, legal calls — state options and trade-offs; do not guess.
- **"Checks before building"**: every `[UNSOURCED]` item that must be verified before writing code.
- **"Finalization Gate (definition of done)"**: the exact verification suite (unit tests, `RUN_DB_INTEGRATION=true` integration tests on
  `demo_test`, guardrail tests, `REQUIRE_PHONE_REPO=1` parity/migration checks + phone `jest --ci --forceExit` if touched, `prisma validate`,
  `tsc --noEmit`, `eslint .`, `next build`, `check-layout.mjs` at 1440/1024/1500/1700 Night & Day, and live role walkthrough) that
  must pass green before this module is marked finalized.
End with ExitPlanMode.
