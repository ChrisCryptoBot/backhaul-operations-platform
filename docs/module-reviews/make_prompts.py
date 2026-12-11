"""Write one self-contained review prompt per desk module into dispatch-desk/docs/module-reviews.

Every path, server action, Prisma model, CSV export, app route, partner/notify adapter, and phone bridge migration
is mechanically checked before any prompt is written; the script fails rather than emit a broken or incomplete prompt.
  python -I make_prompts.py
"""
import pathlib
import re
import sys

TL = pathlib.Path(r"C:\Users\14698\OneDrive\Desktop\TRUELANE")
DESK = TL / "dispatch-desk"
WEB = DESK / "apps" / "web"
SRC = WEB / "src"
MEM = pathlib.Path(r"C:\Users\14698\.claude\projects\C--Users-14698-OneDrive-Desktop-TRUELANE\memory")
PLANS = pathlib.Path(r"C:\Users\14698\.claude\plans")
OUT = pathlib.Path(__file__).resolve().parent

missing = []


def must(p: pathlib.Path) -> pathlib.Path:
    if not p.exists():
        missing.append(str(p))
    return p


# ------------------------------------------------------------------ rules & guardrails every module shares
GLOBAL_MEMORY = [
    "dispatch-desk-desktop-only.md",
    "no-left-edge-strips.md",
    "desk-fields-kept.md",
    "design-surface-budget.md",
    "roads-never-straight-lines.md",
    "feedback-ask-before-building.md",
    "feedback-agreements-configurable.md",
    "prod-sql-needs-chris.md",
    "ci-green-2026-12-05.md",
    "tone-crisp-peer.md",
    "feedback-no-handoff-unasked.md",
    "desk-finalization-pass.md",
]

SHARED_GUARDRAIL_TESTS = [
    "tests/forms-keep-fields.test.ts",
    "tests/customer-wording.test.ts",
    "tests/no-legacy.test.ts",
    "tests/no-legacy-css.test.ts",
    "tests/screens-follow-role.test.ts",
    "tests/theme-contrast.test.ts",
    "tests/supabase-folder.test.ts",
    "tests/parity-drift.test.ts",
    "tests/table-fit.test.ts",
    "tests/pinned-header.test.ts",
]

COMMON_TOP = """You are reviewing ONE sidebar module of the dispatch desk (repo: {desk}, branch demo/truelane-dispatch; the phone app, TrueLane, is the
folder above it: {tl}). Plan for this module only. Where it depends on another module, name the dependency and stop there.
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
- Target UI: the TrueLane app look (`data-ui="app"`, dark) is the desk's only look: the Cockpit and its Night/Day themes were removed
  (2026-12-06). Do not bring back a theme or style switch.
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
Read these memory notes first (folder {mem}): {globalmem}

==========================================================================================================
PHASE 0: BASELINE (before judging anything)
==========================================================================================================
1. Read this module's memory notes, docs, design handoff `.dc.html` specs, and earlier plans listed under SCOPE below. Build a table
   of every earlier finding or planned item for this module: FIXED (commit + file:line), STILL OPEN (file:line), or WRONG (why). Also
   list prior founder decisions already settled for this module so you do not re-ask them.
2. Run `git log -n 20` on the module's files (and since the last review if one exists) plus `git status` in {desk} (and in {tl} if phone
   touchpoints are listed). Note what changed and flag any uncommitted work explicitly: never review uncommitted work as shipped.
3. Run baseline checks (record every failure; nothing in your plan may rest on an unverified pass):
   - In {desk}: `npx prisma validate --schema prisma/schema.prisma`
   - In {desk}\\apps\\web:
     * `npx tsc --noEmit`
     * `npx eslint .`
     * Module unit tests + repo guardrail tests: `npx vitest run <module unit tests + guardrail tests>` (note `vitest.config.ts` sets
       `DESK_SPEND_METER=off`, except `usage.integration.test.ts` which turns it on)
     * Module DB integration tests (never skip `RUN_DB_INTEGRATION=true`, otherwise DB tests silently pass as skipped; run against
       `demo_test`, never `demo`): `DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run <module integration tests>`
     * Module perf tests (if any listed in SCOPE)
     * If phone touchpoints exist: `REQUIRE_PHONE_REPO=1 TRUELANE_ROOT={tl} npx vitest run tests/parity-drift.test.ts tests/supabase-folder.test.ts`
   - In {desk}: `npm run build --workspace apps/web` (catches CSS/RSC/Next bundling issues `tsc` misses)
   - Check latest CI run: `gh run list -R ChrisCryptoBot/dispatch-desk -L 5`
4. If phone touchpoints are listed under SCOPE, find and run the corresponding phone tests in {tl}:
   `npx jest --ci --forceExit <phone test files>` (`--forceExit` avoids the open-handle hang noted in `ci-green-2026-12-05.md`).
5. Run the desk layout check against `desk-check-3104` (`.claude/launch.json` in {tl}) in small `--only` sets to avoid dev-server
   memory bloat. The script lives in apps/web/scripts, so run it from {desk}\\apps\\web, and keep the `--only`
   value in double quotes exactly as written: unquoted, a `>` in a slug is a shell redirect (the detail pages are skipped and the report
   lands in a file instead of on screen):
   `node scripts/check-layout.mjs --base http://localhost:3104 --only "{layout_slugs}"`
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
  tests, and every phone touchpoint (`src/server/bridge`, `src/truelane`, `{tl}/supabase/migrations/*_bridge_*.sql`, `{tl}/supabase/functions/*`,
  and phone UI/hooks/lib). The SCOPE list is a verified starting point: follow every import and every caller.
- Build a map: each layer, `file:line`.
- Write what the module does TODAY, by role: `admin`, `dispatcher` (without AND with the `bill` grant), `driver_manager`,
  `accounting`, `viewer`, and `driver` on the phone (plus platform admin `isPlatformAdmin` where applicable). For each: what they see,
  what they can change, and separately what the SERVER enforces versus what the UI only hides. Check every layer on the server:
  `lib/roles.ts`, `requirePage`/`guardRoute`/`requireCan`/`isPlatformAdmin`, API key scopes (`server/api/*`), and terminal fences
  (`inTerminal` / `terminalFilter` / `inScope` / `terminalIs`). A hidden button with no server check is a finding.
- Run the module in the browser on `desk-check-3104` at **1440** and **1024** wide (the `app` look, the only one) across the demo sign-in
  roles (`admin`, `dispatcher`, `driver_manager`, `accounting`, `viewer`). Note: demo login always sets `grants: []`
  (`src/server/tl/access.ts:22-27`, `src/lib/demo-session.ts:22-28`), so verify `dispatcher + bill grant` in code and tests rather
  than via a demo sign-in button. What you saw in the browser is [RAN]; what you only read is [CODE].

==========================================================================================================
PHASE 2: SCRUTINIZE AGAINST REAL OPERATIONS
==========================================================================================================
Judge it as a carrier's back office would use it at 2 a.m. on a bad day, at 5, 50 and 500 trucks. For each lens, findings with marks
and `file:line`. The module-specific prompts under each lens are candidates to CHECK, not facts: confirm or drop each one.
"""

LENSES = """
1. WORKFLOWS. Walk the real daily loop for every role that touches the module, start to finish. Where does someone leave the desk,
   retype data, phone someone, or keep a spreadsheet on the side? Count the clicks for the weekly job at 50 and 500 trucks. Check
   search, filters, sorting, and batch actions.
   For this module, walk at least: {workflows}

2. REAL-LIFE CHAOS. Run each scenario through the code (and the running desk where you can): what happens to the data, the money and
   the people? A scenario that cannot touch this module gets one line saying why.
   For this module: {chaos}

3. EDGE CASES, LOGIC GAPS & DATA INTEGRITY. Nulls; zero and negative money; cents and rounding (rows must add to totals); strict
   numeric/date parsing (no `Number("0x10")`, `NaN`, or silent coercion); time zones and midnight (dock zone vs workspace zone vs UTC);
   daylight-saving days; two people on the same record at once (optimistic version/CAS check — what does the second save do?);
   transactional atomicity (partial writes, orphan files in storage, webhook/outbox emission inside vs outside the transaction); invalid
   or missing state transitions; stale reads, `answer-cache` / `finished-totals` / `aging` cache invalidation & `revalidatePath`
   freshness across every affected screen; cross-module figure agreement (shell pills vs tab lists, KPI vs Invoices/Settlements/Leaks);
   deleted, archived or merged references; imports with bad rows; very long text; duplicate submits (double click, retry after timeout).
   For this module also: {edges}

4. PARTNERS, INTEGRATIONS & PHONE PARITY. For each candidate below: what EXISTS in the code (`[CODE]`, `server/partners/adapters/*`
   and `server/notify/adapters/*`), what is live vs built-in `sandbox_` simulator vs `NotLive` stub vs `not-implemented.ts` vs missing.
   Cite partner constraints (API access, OAuth/terms, rate limits, cost, certification) ONLY as `[SOURCED]` from docs fetched this
   session, else `[UNSOURCED]`. Check manual fallback, HTTP timeouts, error handling, retry/backoff, dead-letter handling, and Partner
   Issues surfacing. Check outbound webhooks (`webhook-events.ts`) and Read API v1 (`api/v1/*`) where touched. For any phone touchpoint,
   check vendored parity (`src/truelane/VENDORED.md`, `parity-drift.test.ts`), Supabase migrations, Edge Functions, and offline/sync
   contracts.
   Candidates for this module: {partners}

5. STANDARDS, COMPLIANCE & RETENTION. The rules below are CANDIDATES. For each: fetch the current text (eCFR, IRS, IFTA Inc., state),
   quote the operative sentence with URL (`[SOURCED]`), say whether it applies to a carrier using this module, and what the module does
   about it today (`[CODE]`). Any rule you cannot fetch is `[UNSOURCED]` and goes to open questions, never into the plan. Also check
   audit trail completeness (every mutation writes an `AuditEvent` in the same transaction with true actor, reason, and redacted secrets;
   immutability — can anyone edit/delete audit rows?) and legal record retention.
   Candidates for this module: {compliance}

6. INFRASTRUCTURE LIMITS & OBSERVABILITY. Estimate data volume at 5 / 50 / 500 trucks (rows/year); measure actual Prisma query counts per
   page load, action and cron run (via Prisma query logging or DB log, never guesses); find N+1 loops and missing indexes in
   `dispatch-desk/prisma/schema.prisma`; check query caps, pagination, and in-memory sorting after fetch (is truncation surfaced to the
   user?); audit cron timing, single-run blast radius, overlap/locking, and notice `vercel.json` has NO crons (who triggers the schedule
   and how does the desk warn when a cron stalls?); offline/phone outbox leases, retries, and dead letters; third-party quotas and spend
   ceilings (`lib/spend.ts`, `ServiceUsage`, `ops_service_switches`, `DESK_SERVICES_OFF`); and silent failures (swallowed `catch`,
   missing Alert / Data health / Partner Issues signals).
   For this module: {infra}

7. ROLES, PERMISSIONS & SECURITY. Every gap between what a role needs and gets; UI-hidden controls vs direct server action or route
   calls (test/verify `requireCan`/`guardRoute`/`requirePage`/`isPlatformAdmin` and API scopes); direct URL / IDOR across workspaces
   and across terminals on every read, write, PDF, download, and type-ahead `/pick` route; terminal name case-sensitivity (`inScope`
   vs `terminalFilter`); data/PII/money leaks via `/export/<kind>`, `/search`, `/api/v1/*`, or phone bridge (`assertDriverSafe`); CSV
   formula injection (`=`, `+`, `-`, `@`) on exports and imports; file upload MIME/magic-bytes/size/inline-HTML-or-SVG XSS and
   `Content-Disposition`/`Cache-Control: no-store`; SSRF on webhook/OAuth URLs (`webhook-target.ts`); and secret/TIN/key redaction in
   logs, errors, and audit diffs.
   For this module: {roles}

8. UX, DESIGN SYSTEM, FORMS, ACCESSIBILITY & PRINT/EXPORT FIDELITY. Check `check-layout.mjs` output at 1440, 1024, 1500 and 1700 in
   the `app` look (the only one). Audit against `docs/DESIGN_BRIEF.md` rules 1–13: one hero figure & one primary
   action; rule don't box; dot+word status chips; zero left-edge coloured strips (`border-left` / inset edge); one action per row;
   "Customer" wording (`customer-wording.test.ts`); typed wins; live URL filters (no Apply button); `DateInput` (no native date picker);
   one-line empty states; destructive undo + reason. Verify `useDraft` / `useSubmitOutcome` survival on EVERY form, inline edit, dialog,
   modal reason box, and multi-page tick selection (`forms-keep-fields.test.ts` exemptions). Check `loading.tsx`/`error.tsx` boundaries,
   honest blanks (no fake `$0`/`NaN`), exact duration vs age wording, keyboard navigation/focus traps/Esc/`aria-sort`/`aria-label`/contrast
   (`theme-contrast.test.ts`), CSS cascade ratchets (`no-legacy-css.test.ts`), and print (`.rp` / `DocHead` paper-white) / PDF / CSV
   export parity with the filtered screen.
   For this module: {ux}
"""

COMMON_BOTTOM = """
==========================================================================================================
PHASE 2.5: VERIFY BEFORE YOU PLAN
==========================================================================================================
- Cold re-check: re-open every BLOCKER and MAJOR at the exact lines you cited and re-read them cold (ideally give the claim +
  `file:line` list — without your reasoning — to a fresh subagent to confirm or refute from code alone). Drop or downgrade what does
  not hold, and list what moved and why.
- Empty-search proof: for every finding that claims something is MISSING, show the grep pattern + folders searched that returned empty.
- Migration check: for every phase, state `migration yes/no` by reading `dispatch-desk/prisma/schema.prisma` (and `{tl}/supabase/migrations`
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
"""

# ------------------------------------------------------------------ the 26 modules (Rate confirmations is inside Quote since 2026-12-05)
M = []


def mod(
    n,
    name,
    code,
    routes,
    layout_slugs,
    files,
    actions=(),
    models=(),
    exports=(),
    tests=(),
    phone=(),
    memory=(),
    plans=(),
    docs=(),
    handoff=(),
    **lens,
):
    M.append(
        dict(
            n=n,
            name=name,
            code=code,
            routes=list(routes),
            layout_slugs=layout_slugs,
            files=list(files),
            actions=list(actions),
            models=list(models),
            exports=list(exports),
            tests=list(tests),
            phone=list(phone),
            memory=list(memory),
            plans=list(plans),
            docs=list(docs),
            handoff=list(handoff),
            lens=lens,
        )
    )


mod(
    1,
    "Loads",
    "LD",
    [
        "/loads (Open, ?view=history, ?view=deleted)",
        "/loads/[id] (drawer: app/(desk)/@drawer/(.)loads/[id] & @drawer/loads/[id])",
        "/loads/import",
        "/loads/import/weekly",
        "/documents/[id]",
        "/documents/upload",
        "/detention/[loadId]",
        "/search",
        "/export/loads",
        "GET /api/v1/loads",
    ],
    "loads,loads?view=history,loads?view=deleted,loads/import,loads>#loads-table a[href^='/loads/']",
    [
        "src/app/(desk)/loads",
        "src/app/(desk)/@drawer",
        "src/app/(desk)/documents",
        "src/app/(desk)/detention",
        "src/app/(desk)/search/route.ts",
        "src/app/(public)/api/v1/loads/route.ts",
        "src/components/desk/load-view.tsx",
        "src/components/desk/load-view-fields.tsx",
        "src/components/desk/load-actions.tsx",
        "src/components/desk/load-cockpit.tsx",
        "src/components/desk/load-documents.tsx",
        "src/components/desk/load-claims.tsx",
        "src/components/desk/load-tracker.tsx",
        "src/components/desk/tracking-panel.tsx",
        "src/components/desk/relay-forms.tsx",
        "src/components/desk/disruption-dialogs.tsx",
        "src/components/desk/loads-bulk.tsx",
        "src/components/desk/new-load.tsx",
        "src/components/desk/drawer-frame.tsx",
        "src/components/desk/global-search.tsx",
        "src/components/desk/load-import-panel.tsx",
        "src/components/desk/tracker-import-panel.tsx",
        "src/components/desk/delete-load.tsx",
        "src/components/desk/restore-load.tsx",
        "src/components/desk/billing-details-dialog.tsx",
        "src/components/desk/check-call-form.tsx",
        "src/components/desk/detention/evidence-decide.tsx",
        "src/components/desk/waive-detention.tsx",
        "src/server/tl/queries.ts",
        "src/server/tl/history.ts",
        "src/server/tl/search.ts",
        "src/server/tl/edit.ts",
        "src/server/tl/billing-details.ts",
        "src/server/tl/execution.ts",
        "src/server/tl/disruptions.ts",
        "src/server/tl/relay.ts",
        "src/server/tl/relay-legs.ts",
        "src/server/tl/documents.ts",
        "src/server/tl/claims.ts",
        "src/server/tl/check-calls.ts",
        "src/server/tl/detention.ts",
        "src/server/tl/detention-evidence.ts",
        "src/server/tl/twins.ts",
        "src/server/tl/remove.ts",
        "src/server/tl/deleted.ts",
        "src/server/tl/load-tracking.ts",
        "src/server/tl/stop-clock.ts",
        "src/server/tl/load-import.ts",
        "src/server/tl/tracker-import.ts",
        "src/server/tl/storage.ts",
        "src/server/tl/snapshot.ts",
        "src/server/tl/finished-totals.ts",
        "src/server/bridge/stops.ts",
        "src/server/bridge/documents.ts",
        "src/server/tl/projector.ts",
        "src/server/partners/tracking.ts",
        "src/server/partners/adapters/project44.ts",
        "src/server/api/handler.ts",
        "src/server/api/reads.ts",
        "src/lib/load-state.ts",
        "src/lib/load-edit.ts",
        "src/lib/load-gross.ts",
        "src/lib/load-documents.ts",
        "src/lib/documents.ts",
        "src/lib/load-import.ts",
        "src/lib/tracker-import.ts",
        "src/lib/load-ledger.ts",
        "src/lib/load-limits.ts",
        "src/lib/load-fit.ts",
        "src/lib/loads-history.ts",
        "src/lib/board-filter.ts",
        "src/lib/deck-hero.ts",
        "src/lib/desk-timeline.ts",
        "src/lib/detention.ts",
        "src/lib/detention-evidence.ts",
        "src/lib/disruptions.ts",
        "src/lib/claims.ts",
        "src/lib/relay.ts",
        "src/lib/lumper.ts",
        "src/lib/papers.ts",
        "src/lib/split.ts",
        "src/lib/trip.ts",
        "src/lib/stop-role.ts",
        "src/lib/billing-details.ts",
    ],
    actions=[
        "saveLoadDetailsAction",
        "saveBillingDetailsAction",
        "deleteLoadAction",
        "restoreLoadAction",
        "startTripAction",
        "undoStartAction",
        "completeTripAction",
        "correctTripAction",
        "reopenDeliveredAction",
        "reopenCancelledAction",
        "saveExpensesAction",
        "cancelAction",
        "tonuAction",
        "rescheduleAction",
        "dropAction",
        "receiveAction",
        "discrepancyAction",
        "dropRelayAction",
        "receiveRelayAction",
        "discrepancyRelayAction",
        "acknowledgeDiscrepancyAction",
        "logCheckCallAction",
        "removeCheckCallAction",
        "createLoadClaimAction",
        "updateLoadClaimAction",
        "removeLoadClaimAction",
        "markClaimStatusLetterAction",
        "acceptMeasuredMilesAction",
        "confirmStopEvidenceAction",
        "dismissStopEvidenceAction",
        "waiveDetentionAction",
        "unwaiveDetentionAction",
        "removeDocumentAction",
        "setDocumentToDriverAction",
        "previewLoadImportAction",
        "commitLoadImportAction",
        "removeLoadImportAction",
        "previewHistoryImportAction",
        "commitHistoryImportAction",
        "removeHistoryImportAction",
        "shareLocationAction",
    ],
    models=[
        "Load",
        "Stop",
        "TripSegment",
        "LoadLeg",
        "Handoff",
        "LoadDocument",
        "StopEvidence",
        "LoadClaim",
        "CheckCall",
        "ImportedHistory",
    ],
    exports=["loads"],
    tests=[
        "tests/load-state.test.ts",
        "tests/load-edit.test.ts",
        "tests/load-drawer.test.ts",
        "tests/load-money.test.ts",
        "tests/load-parity.test.ts",
        "tests/load-fit.test.ts",
        "tests/load-documents.test.ts",
        "tests/load-import.test.ts",
        "tests/loads-history.test.ts",
        "tests/loads-roles.test.ts",
        "tests/tracker-import.test.ts",
        "tests/board-filter.test.ts",
        "tests/deck-hero.test.ts",
        "tests/disruptions.test.ts",
        "tests/relay.test.ts",
        "tests/detention-evidence.test.ts",
        "tests/lumper.test.ts",
        "tests/papers.test.ts",
        "tests/split.test.ts",
        "tests/trip.test.ts",
        "tests/trip-linehaul.test.ts",
        "tests/dual-clock.test.ts",
        "tests/stop-zones.test.ts",
        "tests/bridge-stops.test.ts",
        "tests/file-store.test.ts",
        "tests/integration/tl-loads-integrity.integration.test.ts",
        "tests/integration/tl-loads-money.integration.test.ts",
        "tests/integration/tl-loads-parity.integration.test.ts",
        "tests/integration/tl-loads-races.integration.test.ts",
        "tests/integration/tl-loads-scope.integration.test.ts",
        "tests/integration/tl-loads-tenancy.integration.test.ts",
        "tests/integration/tl-relay.integration.test.ts",
        "tests/integration/tl-linehaul.integration.test.ts",
        "tests/integration/detention-evidence.integration.test.ts",
        "tests/integration/load-documents.integration.test.ts",
        "tests/integration/load-import.integration.test.ts",
        "tests/integration/tracker-import.integration.test.ts",
        "tests/integration/file-store.integration.test.ts",
        "tests/integration/tl-waveC-integrity.integration.test.ts",
        "tests/integration/tl-waveD.integration.test.ts",
        "tests/integration/tl-waveD2.integration.test.ts",
        "tests/integration/tl-wave7.integration.test.ts",
        "tests/integration/read-api.integration.test.ts",
    ],
    phone=[
        "lib/bridgeTrip.ts",
        "lib/domain/bridgedLoads.ts",
        "lib/bridge/deskFiles.ts",
        "lib/bridgeOutbox.ts",
        "components/load/LoadDocuments.tsx",
        "components/trip/PodWrapUp.tsx",
        "components/trip/CloseWithoutPodModal.tsx",
        "supabase/migrations/20261121000000_bridge_baseline.sql",
        "supabase/migrations/20261122000100_bridge_stop_events.sql",
        "supabase/migrations/20261122000400_bridge_load_documents.sql",
    ],
    memory=[
        "loads-module-readiness.md",
        "relay-baton-status.md",
        "desk-detention-evidence-status.md",
        "multi-stop-roles.md",
        "sync-plan-status.md",
        "seal-and-rate-con-plan.md",
        "after-delivery-placement.md",
    ],
    plans=[
        "pasted-content-id-0e0e-ran-ch-unified-dahl-of-fca323af-b88d-462b-adf9-bf3379a344c8.md",
        "i-want-you-to-synthetic-canyon-of-0883a2c4-5eb3-4f72-8b98-4272323ba175.md",
        "review-prev-finalziation-plan-async-shamir-of-5ca0472d-2830-4a10-91e0-8679e19e3269.md",
        "shimmying-wiggling-tiger-of-695fcde2-643b-4792-88aa-4894db11874e.md",
    ],
    docs=[
        "LOADS_MODULE_STATUS.md",
        "RELAY_DESIGN.md",
        "BATON_CONTRACT_V3.md",
        "DETENTION_EVIDENCE.md",
        "LOAD_IMPORT.md",
        "DESIGN_BRIEF.md",
    ],
    handoff=["Loads.dc.html", "LoadDetail.dc.html"],
    workflows="book a load from a rate con or new-load form through dispatch, stops, POD and invoicing; a dispatcher's morning (what is late, has no driver, has no POD); the billing office closing a delivered load and editing billing details only; bulk CSV load import (`/loads/import`) and weekly tracker import (`/loads/import/weekly`); editing a load after delivery or after it was invoiced/settled.",
    chaos="TONU; cancellation after dispatch and after pickup; rate changed after booking (who is told, what is re-confirmed, what happens to an issued invoice?); reconsignment (new consignee mid-route); stops added or dropped en route; breakdown and repower (relay legs & baton discrepancy); driver no-show; layover; detention at shipper and receiver (evidence pack, the clock, freezeRecentDeliveries cron, waiver); lumper paid by the driver; split and partial loads; short pay; OS&D and cargo claims; the same load entered twice (twins); a load crossing midnight and time zones (dock zone vs desk zone); POD late or missing; the phone offline for hours mid-trip; a load deleted and restored (undo + orphan files); bad CSV rows on `/loads/import`.",
    edges="a stop with no time window; appointment vs window; miles unknown; zero or negative rate; a rate typed with `$` or commas or hex `0x10`; editing a load on a final driver statement or issued invoice (what freezes?); two dispatchers editing the drawer simultaneously (optimistic lock/version check); status moved backwards (`reopenDelivered`, `undoStart`, `reopenCancelled`); stale `finishedTotals` / `answerCache` after edits or deletes; orphan files in storage if upload/remove fails.",
    partners="ELD/telematics position for the tracker (`server/partners/eld*.ts`, `tracking.ts`); Project44 (`server/partners/adapters/project44.ts`: sandbox vs `NotLive`) and `shareLocationAction`; load boards (DAT, Truckstop) for posting or pulling; EDI 204/214/210; factoring packet (`factoring-packet.ts`); Mapbox routing (`server/geo`, terms on storing routes); phone bridge (`pullStopEvents`, `mirrorLoadDocuments` via `/(public)/bridge/cron`); `GET /api/v1/loads` read API.",
    compliance="49 CFR Part 373 (bills of lading / receipts); 49 CFR Part 370 (loss & damage claims: acknowledgment and disposition time limits); 49 U.S.C. 14706 (Carmack liability); 49 CFR Part 379 Appendix A (record preservation and retention periods for freight bills, BOLs, claims); 49 CFR Part 395 where stop arrival/departure times meet driver hours.",
    infra="board, history (`pageSize=1000`, profit sort cap) and drawer query counts at 500 trucks and ~2,000 open loads; Prisma indexes on `Load`/`Stop`/`CheckCall`/`StopEvidence`; tracker poll & `freezeRecentDeliveries` in `/(public)/partners/cron`; document storage limits & orphan cleanup; bridge outbox lease/retry/dead letters; `/export/loads` 25k row cap & CSV formula injection.",
    roles="who may edit rate, miles, stops, freight figures vs `billing_details` after dispatch, after delivery, after invoicing; `viewer` and `driver_manager` calling edit/delete/disruption/claim/import actions directly; terminal fence on `/loads/[id]`, `/documents/[id]`, `/documents/upload`, `/detention/[loadId]`, `/search`, `/export/loads`, and `/api/v1/loads`; document upload MIME/SVG-XSS & `Cache-Control: no-store`.",
    ux="`@drawer` Esc/focus return, loading/error states, and deep-linking `/loads/[id]` (never a standalone full page); `DataTable` priority column folding & horizontal fit at 1024/1440/1500/1700; `useDraft` survival on `new-load`, `load-view`, `disruption-dialogs`, `delete-load`, `relay-forms`, `load-claims`, `billing-details-dialog`, `check-call-form`; `deck-hero.ts` single-hero budget; `/detention/[loadId]` print sheet fidelity; `/loads` Open/History/Deleted tab persistence and CSV export parity.",
)

mod(
    2,
    "Dispatch queue",
    "DQ",
    ["/dispatch", "POST /(public)/bridge/cron"],
    "dispatch",
    [
        "src/app/(desk)/dispatch",
        "src/app/(public)/bridge/cron/route.ts",
        "src/components/desk/assign-modal.tsx",
        "src/components/desk/assign-fields.tsx",
        "src/components/desk/driver-picker.tsx",
        "src/components/desk/truck-picker.tsx",
        "src/components/desk/recall-form.tsx",
        "src/components/desk/send-button.tsx",
        "src/components/desk/answer-for-driver.tsx",
        "src/components/desk/relay-forms.tsx",
        "src/server/tl/dispatch.ts",
        "src/server/tl/claim.ts",
        "src/server/tl/driver-rank.ts",
        "src/server/tl/assignment-events.ts",
        "src/server/tl/readiness.ts",
        "src/server/tl/truck-fit.ts",
        "src/server/tl/queries.ts",
        "src/server/tl/relay.ts",
        "src/server/bridge/core.ts",
        "src/server/bridge/outbox.ts",
        "src/server/bridge/live.ts",
        "src/server/bridge/retry.ts",
        "src/server/bridge/service.ts",
        "src/server/bridge/status.ts",
        "src/server/bridge/health.ts",
        "src/server/bridge/transport.ts",
        "src/server/tl/projector.ts",
        "src/lib/dispatch-queue.ts",
        "src/lib/dispatch-filter.ts",
        "src/lib/send-readiness.ts",
        "src/lib/hos-check.ts",
        "src/lib/assign-reasons.ts",
        "src/lib/recall-reasons.ts",
        "src/lib/clearance.ts",
        "src/lib/offer-text.ts",
        "src/lib/driver-status.ts",
        "src/lib/relay.ts",
        "src/lib/pay.ts",
    ],
    actions=[
        "assignAction",
        "assignOptionsAction",
        "receiveOptionsAction",
        "assignFromQueueAction",
        "unassignAction",
        "recallAction",
        "sendAction",
        "sendInlineAction",
        "assignAndSendAction",
        "retryBridgeAction",
        "retryInlineAction",
        "respondAction",
        "respondInlineAction",
        "offerTextAction",
        "pullAnswersNowAction",
    ],
    models=["Assignment", "AssignmentEvent", "BridgeOutbox"],
    tests=[
        "tests/dispatch-queue.test.ts",
        "tests/dispatch-filter.test.ts",
        "tests/assign-reasons.test.ts",
        "tests/recall-reasons.test.ts",
        "tests/send-readiness.test.ts",
        "tests/hos-check.test.ts",
        "tests/clearance.test.ts",
        "tests/offer-text.test.ts",
        "tests/declines-neutral.test.ts",
        "tests/call-time.test.ts",
        "tests/driver-status.test.ts",
        "tests/bridge-core.test.ts",
        "tests/bridge-cron-route.test.ts",
        "tests/integration/tl-dispatch.integration.test.ts",
        "tests/integration/tl-recall.integration.test.ts",
        "tests/integration/bridge.integration.test.ts",
        "tests/integration/driver-status.integration.test.ts",
        "tests/integration/radar-dispatch.integration.test.ts",
        "tests/integration/tl-waveC2.integration.test.ts",
        "tests/perf/scale.perf.test.ts",
    ],
    phone=[
        "lib/bridge/driverLink.ts",
        "lib/bridge/driverStatus.ts",
        "lib/bridgeDispatch.ts",
        "lib/bridgeOutbox.ts",
        "lib/domain/bridgeOutbox.ts",
        "lib/domain/bridgePull.ts",
        "lib/domain/carrierDispatch.ts",
        "components/carrier/CarrierDispatchHome.tsx",
        "components/loads/CarrierOffers.tsx",
        "app/(tabs)/carrier.tsx",
        "supabase/functions/driver-push/index.ts",
        "supabase/migrations/20261121000000_bridge_baseline.sql",
        "supabase/migrations/20261121000200_bridge_respond_idempotent.sql",
        "supabase/migrations/20261121000500_bridge_driver_status.sql",
        "supabase/migrations/20261121000600_bridge_dispatch_seq_grant.sql",
        "supabase/migrations/20261122000000_bridge_undo_accept.sql",
    ],
    memory=[
        "dispatch-queue-plan.md",
        "bridge-dispatch-polish-status.md",
        "driver-shifts-status.md",
        "sync-plan-status.md",
        "relay-baton-status.md",
    ],
    plans=[
        "inherited-squishing-wren-of-77c27db4-3ef2-475c-a598-6b72c98167c8.md",
        "i-want-you-to-synthetic-canyon-of-0883a2c4-5eb3-4f72-8b98-4272323ba175.md",
        "review-prev-finalziation-plan-async-shamir-of-5ca0472d-2830-4a10-91e0-8679e19e3269.md",
        "bubbly-sparking-feigenbaum-of-5bb9d39e-8a1c-4113-85ae-7389492b214d.md",
    ],
    docs=[
        "DRIVER_LINK_DESIGN.md",
        "DRIVER_SHIFTS.md",
        "RELAY_DESIGN.md",
        "BATON_CONTRACT_V3.md",
        "DESIGN_BRIEF.md",
    ],
    handoff=["Dispatch.dc.html"],
    workflows="the morning board (loads needing driver, ready to send, declined, sent waiting, moving, handoffs); assigning with driver ranking and Assign & send in one click; waiting for phone accept vs calling a no-app driver (copying offer text & answering inline); recalling and reassigning; verifying every P0–P4 item in `dispatch-queue-plan.md`.",
    chaos="driver declines or accepts by mistake (undo accept); driver no-show at pickup (`DRIVER_NO_SHOW`); phone offline when load is sent; re-paying or modifying a sent load (withdraws old offer); reassignment mid-trip (relay, repower); two dispatchers assigning the same driver or load at once (optimistic version); CDL, medical card or COI expires mid-trip; HOS too short for the run; bridge down or cron stalled for an hour; late phone accept arriving after recall (`DRIVER_LINK_FLAG`).",
    edges="missing compliance date or missing default pay for plain dispatchers; driver on time off or off shift; truck fit & double-booked truck on truckless load; outbox retrying after load deleted or changed; each override condition requiring its own reason code; `offerTextAction` redaction (`assertDriverSafe` — customer rate never leaks).",
    partners="TrueLane phone bridge (`Supabase truelane-prod`, `server/bridge/*`, `driver-push` Edge Function); ELD hours of service (`server/partners/eld.ts`, `motive.ts`); SMS/push fallback (`server/notify/*`).",
    compliance="49 CFR Part 395 (HOS 11/14, 60/70, dispatcher constraint); 49 CFR 390.6 (coercion protection — capturing and auditing short-hour override reasons); 49 CFR Part 391 & 383.23 & 387.7 & 392.9a (CDL, medical card, COI, authority gates through the end of the load); 49 CFR Part 382 (Clearinghouse status as a gate).",
    infra="board query cost & N+1 checks at 500 drivers / 2,000 open loads; bridge outbox lease/backoff/dead letters; `/(public)/bridge/cron` secret check & missing `vercel.json` schedule — how the desk alerts when heartbeat stalls (`bridge_last_run_at`); `pullAnswersNowAction` latency.",
    roles="`driver_manager` read-only view (no Assign/Send/Recall buttons + server refusal); `accounting` and `viewer` reaching dispatch actions directly; plain `dispatcher` vs `dispatcher + bill grant` hiding pay/margin inputs and ignoring client pay server-side; terminal fence on `assignOptionsAction` and every inline action.",
    ux="3-column queue + Needs sub-state chips (`No driver`, `Ready to send`, `Declined`, `Recalled`) at 1024/1440/1500/1700 in Night & Day; `useDraft` survival on `assign-modal`, `recall-form`, `answer-for-driver` decline reason, and per-condition override boxes; `LiveRefresh` status/live-region updates; card hierarchy (`customer`, equipment, weight, stop count, pickup/delivery sort order); zero left-edge strips.",
)

mod(
    4,
    "Quote",
    "QT (with rate confirmations)",
    [
        "/quote",
        "/kpi/quotes (Quote decisions report)",
        "POST /geo/measure",
        "GET /geo/suggest",
        "GET /fmcsa/lookup",
        "GET /fuel/eia",
        "/export/quote-decisions",
        "/rate-cons (redirects to /quote since aa80c75)",
        "/quote rate-con intake",
    ],
    "quote,kpi/quotes",
    [
        "src/app/(desk)/quote",
        "src/app/(desk)/kpi/quotes/page.tsx",
        "src/app/(desk)/geo/measure/route.ts",
        "src/app/(desk)/geo/suggest/route.ts",
        "src/app/(desk)/fmcsa/lookup/route.ts",
        "src/app/(desk)/fuel/eia/route.ts",
        "src/components/desk/quote-desk.tsx",
        "src/components/desk/quote-terminal.css",
        "src/components/desk/verdict-card.tsx",
        "src/components/desk/customer-authority.tsx",
        "src/server/tl/quote.ts",
        "src/server/tl/quote-report.ts",
        "src/server/tl/evaluate.ts",
        "src/server/tl/suggest.ts",
        "src/server/tl/convert.ts",
        "src/server/tl/budget.ts",
        "src/server/tl/answer-cache.ts",
        "src/server/fmcsa/lookup.ts",
        "src/server/geo/desk.ts",
        "src/server/geo/measure.ts",
        "src/server/geo/mapbox.ts",
        "src/server/geo/place-lookup.ts",
        "src/server/geo/persist.ts",
        "src/server/geo/stop-zone.ts",
        "src/server/geo/zones.ts",
        "src/lib/quote.ts",
        "src/lib/quote-brief.ts",
        "src/lib/quote-parser.ts",
        "src/lib/quote-nearest.ts",
        "src/lib/quote-report.ts",
        "src/lib/quote-status.ts",
        "src/lib/quote-file-store.ts",
        "src/lib/verdict.ts",
        "src/lib/load-fit.ts",
        "src/lib/fmcsa.ts",
        "src/truelane/VENDORED.md",
        "src/truelane/lib/domain/evaluateLoad.ts",
        "src/truelane/lib/domain/marketVerdict.ts",
        "src/truelane/lib/domain/loadEconomics.ts",
        "src/truelane/lib/calculate/acceptGate.ts",
        "src/truelane/lib/fuelSurcharge.ts",
        "src/app/(desk)/rate-cons",
        "src/server/ratecon/reader.ts",
        "src/server/ratecon/map.ts",
        "src/server/ratecon/meter.ts",
        "src/server/ratecon/fixtures.ts",
        "src/server/tl/usage.ts",
        "src/server/tl/twins.ts",
        "src/lib/rate-con-reasons.ts",
        "src/lib/rate-con-to-quote.ts",
        "src/lib/pdf-pages.ts",
        "src/truelane/rate-con/core.ts",
        "src/truelane/lib/rateCon/equipment.ts",
        "src/truelane/lib/rateCon/stopTime.ts",
        "src/truelane/lib/rateCon/types.ts",
    ],
    actions=[
        "priceQuoteAction",
        "listQuotesAction",
        "saveQuoteAction",
        "bookQuoteAction",
        "passQuoteAction",
        "discardQuoteAction",
        "readSampleRateConAction",
        "readUploadedRateConAction",
    ],
    models=[
        "LoadDecision",
        "ServiceUsage",
    ],
    exports=[
        "quote-decisions",
    ],
    tests=[
        "tests/quote.test.ts",
        "tests/quote-bar.test.ts",
        "tests/quote-brief.test.ts",
        "tests/quote-entry-flow.test.ts",
        "tests/quote-nearest.test.ts",
        "tests/quote-parser.test.ts",
        "tests/quote-q2.test.ts",
        "tests/quote-q4.test.ts",
        "tests/quote-report.test.ts",
        "tests/verdict.test.ts",
        "tests/matrix-verdict-reconciliation.test.ts",
        "tests/tl-evaluate.test.ts",
        "tests/tl-projector.test.ts",
        "tests/truelane-domain.test.ts",
        "tests/fmcsa.test.ts",
        "tests/geo.test.ts",
        "tests/gazetteer.test.ts",
        "tests/measure-refusal.test.ts",
        "tests/integration/quote-nearest.integration.test.ts",
        "tests/integration/quote-ratecon-unified.integration.test.ts",
        "tests/integration/tl-quote-integrity.integration.test.ts",
        "tests/integration/tl-quote-q1.integration.test.ts",
        "tests/integration/tl-quote-q2.integration.test.ts",
        "tests/integration/tl-quote-q3.integration.test.ts",
        "tests/integration/tl-quote-q4.integration.test.ts",
        "tests/integration/tl-quote-q5.integration.test.ts",
        "tests/integration/tl-wave6.integration.test.ts",
        "tests/integration/tl-waveB.integration.test.ts",
        "tests/integration/tl-waveC1.integration.test.ts",
        "tests/perf/quote-context.perf.test.ts",
        "tests/perf/scale.perf.test.ts",
        "tests/rate-con-miles.test.ts",
        "tests/rate-con-to-quote.test.ts",
        "tests/rate-con-reasons.test.ts",
        "tests/quote-coords.test.ts",
        "tests/integration/quote-coords.integration.test.ts",
        "tests/ratecon-reader.test.ts",
        "tests/stop-zones.test.ts",
        "tests/integration/tl-wave5.integration.test.ts",
        "tests/integration/tl-waveB2.integration.test.ts",
        "tests/integration/tl-waveC0.integration.test.ts",
        "tests/integration/usage.integration.test.ts",
    ],
    phone=[
        "lib/domain/evaluateLoad.ts",
        "lib/domain/marketVerdict.ts",
        "lib/domain/loadEconomics.ts",
        "lib/domain/marketVariance.ts",
        "lib/calculate/acceptGate.ts",
        "lib/fuelSurcharge.ts",
        "supabase/functions/rate-con-extract/core.ts",
        "supabase/functions/rate-con-extract/index.ts",
        "supabase/functions/_shared/spend.ts",
        "lib/rateCon/checks.ts",
        "lib/rateCon/equipment.ts",
        "lib/rateCon/stopTime.ts",
        "lib/rateCon/types.ts",
        "supabase/migrations/20261031000000_spend_guardrails.sql",
    ],
    memory=[
        "quote-module-readiness.md",
        "verdict-card.md",
        "desk-r2-r3-b4-b6-status.md",
        "math-audit-status.md",
        "math-audit-gate.md",
        "spend-guardrails-status.md",
        "desk-uses-existing-keys.md",
        "rate-con-paid-import.md",
        "rate-con-ml-flywheel-later.md",
        "rate-con-bucket.md",
        "seal-and-rate-con-plan.md",
    ],
    plans=[
        "module-under-review-quote-structured-hickey-of-8ca43a56-2a89-41c5-96ff-d6752b9d8eb0.md",
        "wild-zooming-melody-of-1f0bb04e-5762-496c-ac7b-86b0db8779b5.md",
    ],
    docs=[
        "VERDICT_CARD.md",
        "DESIGN_BRIEF.md",
        "LOAD_IMPORT.md",
    ],
    handoff=[
        "Quote.dc.html",
        "VerdictCard.dc.html",
        "RateCons.dc.html",
    ],
    workflows="broker calls with a lane and rate: enter or paste brief (`quote-parser.ts`), measure road route, price against truck/nearest-25 floor, inspect verdict, counter, book (freezing snapshot) or pass/discard; reopening yesterday's quote; reviewing Quote decisions (`/kpi/quotes` & `/export/quote-decisions`); checking every Q1–Q5 item in the earlier Quote review plan. Rate confirmations (folded into Quote; was its own module until 2026-12-05): broker emails a rate con PDF; dispatcher drops it into Quote intake, inspects extracted stops/miles/rates/MC, fixes any misread fields, routes straight to Quote verdict or saves directly as a load; handling a revised rate con for an already-booked load; bookmark redirect from `/rate-cons` to `/quote`.",
    chaos="broker's authority revoked or carrier-only; quote booked twice (double-click or stale tab); fuel price moved since quote; quote reopened after load was booked; hazmat or oversize load; multi-stop quote; Mapbox `/geo/measure` fails (must refuse straight-line fallback, never fabricate miles). Rate confirmations (folded into Quote; was its own module until 2026-12-05): scanned/rotated/photographed or password-protected PDF; two loads on one document; revised rate con with a new rate or stop change; rate con for a load already on the desk (twin warning vs override); broker name differing from existing customer record; missing stops or ambiguous stop times; Anthropic service down, timed out, or over monthly spend ceiling; prompt injection inside a broker PDF.",
    edges="per-mile vs flat surcharge units; deadhead unknown; truck with no cost profile; floor parity with the vendored phone math (`truelane-domain.test.ts`, `parity-drift.test.ts`); quote typed in one timezone for stops in other zones; firstOffer vs final offer tracking on `LoadDecision`; freezing floor/benchmark/fuel on `bookQuoteAction`. Rate confirmations (folded into Quote; was its own module until 2026-12-05): amounts with currency symbols, commas, cents, or hex; dates without a year; stop time zones vs workspace zone; PDF exceeding size (10 MB) or page limit (`pdf-pages.ts`); non-PDF/spoofed MIME uploads; misread MC number; double-click saving duplicate loads; parity drift between vendored `src/truelane/rate-con/core.ts` and `TRUELANE/supabase/functions/rate-con-extract/core.ts`.",
    partners="FMCSA QCMobile / SAFER (`/fmcsa/lookup`, key, rate limits, outages, caching); market rate sources (DAT, Truckstop, Greenscreens licensing — `[SOURCED]` only); EIA diesel prices (`server/fuel/eia.ts`, `/fuel/eia`); Mapbox (`/geo/suggest` temporary vs `/geo/measure` permanent TOS & spend caps). Rate confirmations (folded into Quote; was its own module until 2026-12-05): Anthropic API for extraction (model, `max_tokens`, cost per doc, `DESK_SERVICES_OFF` & `ServiceUsage` / `ops_service_switches` ceilings); FMCSA lookups for broker MC (`server/fmcsa`); Mapbox miles (`/geo/measure`, the same route the quote measures with); future ML ingestion flywheel (`rate-con-ml-flywheel-later`).",
    compliance="49 CFR Part 365 / 371 (operating authority: who may broker vs carry); 49 CFR 387.307 (broker bond/trust as counterparty signal); hazmat registration (49 CFR Part 107 Subpart G) when freight is hazmat; Mapbox API terms on storing coordinates/routes. Rate confirmations (folded into Quote; was its own module until 2026-12-05): 49 CFR 371.3 (broker transaction records); 49 CFR Part 379 Appendix A (retention of rate confirmations with freight bills); PII/signature/bank-detail handling in uploaded PDFs and extraction telemetry.",
    infra="FMCSA, EIA, and Mapbox call counts, `ServiceUsage` spend ceilings (`server/tl/budget.ts`), and caching (`answer-cache.ts`); quote context query perf at 500 trucks (`quote-context.perf.test.ts`); `/kpi/quotes` pagination and CSV export size. Rate confirmations (folded into Quote; was its own module until 2026-12-05): cost per extraction and per-plan monthly caps (`Starter 10 / Growth 25 / Pro 50` in `spend-guardrails-status.md`); what the UI shows when ceiling blocks extraction (clean manual fallback?); PDF/image file storage cleanup if upload is abandoned; extraction latency and server action body limits.",
    roles="`accounting`, `driver_manager`, and `viewer` reaching quote actions or `/geo/*`/`/fmcsa/lookup`/`/fuel/eia` directly; `/kpi/quotes` & `/export/quote-decisions` role scope (admin sees all vs dispatcher sees own); who sees break-even floor and margin vs rate; terminal fence on trucks/quotes. Rate confirmations (folded into Quote; was its own module until 2026-12-05): who may upload and read (`readSample` on the demo desk only, `readUploaded`); a rate con becomes a load only through `bookQuote`; whether `accounting`, `driver_manager`, or `viewer` can trigger paid extraction directly or read pre-booking rate-con drafts; terminal fence when assigning truck/driver at booking.",
    ux="`VerdictCard` ticket glow, ladder, and zero left-edge strips (`VERDICT_CARD.md`); `useDraft` persistence on every quote field and modal (`quote-desk.tsx`); `AddressInput` keyboard selection; typed-wins protection when lookups return; `quote-terminal.css` cascade & ratchets; 1024/1440 layout at Night & Day. Rate confirmations (folded into Quote; was its own module until 2026-12-05): drop zone & keyboard upload accessibility; IndexedDB/sessionStorage file & draft survival (`quote-file-store.ts`) across page navigation/refresh so a paid read is never lost; typed fields win over re-extraction; review hierarchy at 1024/1440 (`RateCons.dc.html`); honest errors (never silent fail).",
)

mod(
    5,
    "Invoices",
    "IV",
    [
        "/invoices",
        "/invoices/[id]",
        "/invoices/[id]/pdf",
        "/invoices/[id]/packet",
        "/invoices/factoring",
        "/invoices/journal",
        "/invoices/schedule",
        "/export/invoices",
        "GET /api/v1/invoices",
        "GET /api/v1/payments",
    ],
    "invoices,invoices/factoring,invoices>table a[href^='/invoices/']",
    [
        "src/app/(desk)/invoices",
        "src/app/(public)/api/v1/invoices/route.ts",
        "src/app/(public)/api/v1/payments/route.ts",
        "src/components/desk/apply-payment.tsx",
        "src/components/desk/credit-memo.tsx",
        "src/components/desk/supplemental-invoice.tsx",
        "src/components/desk/invoice-together.tsx",
        "src/components/desk/chase-actions.tsx",
        "src/components/desk/factoring-batches.tsx",
        "src/components/desk/factor-status-import.tsx",
        "src/components/desk/factoring-terms-form.tsx",
        "src/components/desk/accounting-accounts.tsx",
        "src/components/desk/load-actions.tsx",
        "src/components/desk/waive-detention.tsx",
        "src/server/tl/invoicing.ts",
        "src/server/tl/invoice-pdf.ts",
        "src/server/tl/invoice-records.ts",
        "src/server/tl/aging.ts",
        "src/server/tl/cash.ts",
        "src/server/tl/queries.ts",
        "src/server/tl/detention.ts",
        "src/server/partners/factoring.ts",
        "src/server/partners/factoring-batch.ts",
        "src/server/partners/factoring-reconciliation.ts",
        "src/server/partners/factoring-packet.ts",
        "src/server/partners/factoring-schedule.ts",
        "src/server/partners/factoring-terms.ts",
        "src/server/partners/factor-status-import.ts",
        "src/server/partners/packet-image.ts",
        "src/server/partners/qbo-sync.ts",
        "src/server/partners/accounting.ts",
        "src/server/partners/adapters/triumphpay.ts",
        "src/server/partners/adapters/factoring-batch.ts",
        "src/server/partners/adapters/quickbooks.ts",
        "src/server/api/handler.ts",
        "src/server/api/reads.ts",
        "src/lib/invoicing.ts",
        "src/lib/invoice-pdf.ts",
        "src/lib/invoice-records.ts",
        "src/lib/billed.ts",
        "src/lib/overdue.ts",
        "src/lib/journal.ts",
        "src/lib/factoring-economics.ts",
        "src/lib/factoring-reconciliation.ts",
        "src/lib/factoring-schedule.ts",
        "src/lib/factoring-terms.ts",
        "src/lib/factor-status.ts",
        "src/lib/accounting-map.ts",
        "src/lib/cash.ts",
        "src/lib/money-state.ts",
        "src/lib/pay-method.ts",
    ],
    actions=[
        "invoiceLoadAction",
        "invoiceLoadsAction",
        "creditMemoAction",
        "creditMemoOnInvoiceAction",
        "voidCreditMemoAction",
        "issueSupplementalAction",
        "paySupplementalAction",
        "undoSupplementalPaymentAction",
        "voidSupplementalAction",
        "paidAction",
        "payableInvoicesAction",
        "applyPaymentAction",
        "voidInvoiceAction",
        "undoPaidAction",
        "chasedAction",
        "saveFactoringTermsAction",
        "sendFactoringBatchAction",
        "retryFactoringBatchAction",
        "cancelFactoringBatchAction",
        "checkFactorStatusAction",
        "applyFactorStatusAction",
        "factoringChargebackAction",
        "factoringUpdateAction",
        "factorInvoiceAction",
        "saveAccountingAccountsAction",
        "checkJournalAction",
        "syncAccountingAction",
        "markInvoiceSentAction",
        "emailInvoiceAction",
        "saveInvoiceSettingsAction",
        "saveCustomerCreditAction",
        "markCreditRefundedAction",
        "customersWithCreditAction",
    ],
    models=[
        "Invoice",
        "InvoiceLine",
        "InvoiceLoad",
        "InvoicePayment",
        "LoadPayment",
        "FactoringTerms",
        "FactoringBatch",
        "FactoringBatchInvoice",
        "AccountingAccount",
        "ExternalRef",
        "SyncCursor",
        "CustomerCredit",
        "CustomerCreditUse",
    ],
    exports=["invoices"],
    tests=[
        "tests/invoicing.test.ts",
        "tests/invoice-records.test.ts",
        "tests/invoice-pdf.test.ts",
        "tests/supplemental-invoices.test.ts",
        "tests/overdue.test.ts",
        "tests/journal.test.ts",
        "tests/qbo.test.ts",
        "tests/factoring-terms.test.ts",
        "tests/factor-status.test.ts",
        "tests/packet-image.test.ts",
        "tests/cash.test.ts",
        "tests/cash-access.test.ts",
        "tests/money-state.test.ts",
        "tests/money-screens.test.ts",
        "tests/money-follows-workspace-zone.test.ts",
        "tests/integration/invoice-records.integration.test.ts",
        "tests/integration/invoices-phase-a.integration.test.ts",
        "tests/integration/invoices-phase-b.integration.test.ts",
        "tests/integration/supplemental-invoices.integration.test.ts",
        "tests/integration/tl-invoices-integrity.integration.test.ts",
        "tests/integration/tl-invoices-money.integration.test.ts",
        "tests/integration/tl-invoices-readiness.integration.test.ts",
        "tests/integration/factoring-batch.integration.test.ts",
        "tests/integration/factoring-dates.integration.test.ts",
        "tests/integration/factoring-wave2.integration.test.ts",
        "tests/integration/factor-status.integration.test.ts",
        "tests/integration/accounting-journal.integration.test.ts",
        "tests/integration/accounting-oauth.integration.test.ts",
        "tests/integration/accounting-qbo-sync.integration.test.ts",
        "tests/integration/cash.integration.test.ts",
        "tests/integration/tl-waveC3.integration.test.ts",
        "tests/integration/read-api.integration.test.ts",
    ],
    phone=["lib/invoice.ts"],
    memory=["invoices-module-status.md", "money-plan-status.md", "money-decisions-2026-11-26.md"],
    plans=[
        "module-under-review-invoices-swirling-balloon-of-21bdc5d2-99ff-422a-b4c7-501e012e7c97.md",
        "i-want-to-focus-federated-plum.md",
        "hazy-skipping-quilt-of-b0f54c84-8e8d-40ec-97cf-ea6603da1146.md",
    ],
    docs=["INVOICES_MODULE_STATUS.md", "MONEY_PLAN.md", "DESIGN_BRIEF.md"],
    handoff=["Money.dc.html"],
    workflows="delivered loads to single/multi-load invoices (with POD and packet); sending; chasing overdue; applying a single remittance across multiple invoices (`apply-payment.tsx`); short pay; factoring a batch and reconciling `/invoices/factoring` with status CSVs; month-end journal (`/invoices/journal`) & QuickBooks sync; verify Phases A & B shipped vs Phases C & D and settled `money-decisions-2026-11-26.md`.",
    chaos="short pay & write-offs; detention or lumper billed after invoice went out (supplemental); rate changed after invoicing; credit memo on parent vs supplemental; payment matching no invoice or overpayment; customer paying both factor and carrier; factored invoice disputed/recourse chargeback; voided invoice; bounced/reversed check losing payment trail; duplicate invoice for same load/PO/BOL.",
    edges="cents and rounding across `InvoiceLine` and `Invoice.total` and `Load` projection (`projectToLoads`); invoice number gaps and revisions (`INV-1234-2`); pay terms from load vs customer; invoice on a cancelled/deleted load; partial payments; overpayment vs Data health conflict; strict numeric parsing (`Number(\"0x10\")`); browser print NOA matching server PDF NOA; workspace timezone aging & rail pill vs Out/Overdue lists.",
    partners="factoring (`triumphpay.ts`, `factoring-batch.ts` CSV/PDF packet); QuickBooks Online (`quickbooks.ts`, `qbo-sync.ts`: OAuth, Invoice/CreditMemo/Payment/Vendor/Bill sync, timeouts); emailing invoices (deliverability beyond `mailto:`); customer payment portals; EDI 210; outbound webhooks (`invoice.*`, `credit_memo.*`, `payment.*`); `GET /api/v1/invoices` & `/api/v1/payments`; manual fallback (`/invoices/schedule`, `/invoices/journal`, PDF/packet download).",
    compliance="49 CFR Part 377 (credit periods & presenting freight bills); 49 CFR Part 379 Appendix A (retention of freight bills); UCC 9-406(a) (notice of assignment to factor — both print sheet and PDF); IRS 26 CFR 1.6001-1 (bad-debt write-off substantiation); state sales tax on accessorials if any (check, never assume).",
    infra="aging, `sharedInvoices()`, and ledger queries at 500 trucks (~100k invoices/year); PDF & `packet-image.ts` generation cost/memory; QBO sync rate limits, batching and retries; 25k `/export/invoices` cap & formula safety; `aging` cache invalidation.",
    roles="dispatcher with and without `bill` grant; accounting vs admin on `voidInvoice`, `undoPaid`, `writeoff`, `voidCreditMemo`, `voidSupplemental` (settled vs open policy); `viewer`/`driver_manager` accessing `/invoices/[id]/pdf` or `/export/invoices` (full AR exposure); terminal fence across `/invoices/[id]`, `/pdf`, `/packet`, `/journal`, `/schedule`, `/api/v1/*`; driver phone redaction.",
    ux="`DocHead` paper-white print sheet vs server PDF parity; `invoices/loading.tsx` & `error.tsx`; `useDraft` survival on `apply-payment`, `credit-memo`, `supplemental-invoice`, `invoice-together`, `PaidDialog`, `factor-status-import`; one action per row; 1024/1440/1500/1700 table fit in Night & Day.",
)

mod(
    6,
    "Settlements",
    "ST",
    [
        "/settlements",
        "/settlements/[id]",
        "/settlements/[id]/pdf",
        "/receipts/[id]",
        "/export/settlements",
        "/export/settlement-lines",
        "GET /api/v1/settlements",
    ],
    "settlements,settlements>table a[href^='/settlements/']",
    [
        "src/app/(desk)/settlements",
        "src/app/(desk)/receipts",
        "src/app/(public)/api/v1/settlements/route.ts",
        "src/components/desk/settlement-forms.tsx",
        "src/components/desk/statement-fuel.tsx",
        "src/components/desk/statement-questions.tsx",
        "src/components/desk/receipt-queue.tsx",
        "src/components/desk/driver-deductions.tsx",
        "src/components/desk/pay-items-form.tsx",
        "src/components/desk/no-pay-owed.tsx",
        "src/components/desk/allow-without-pod.tsx",
        "src/components/desk/escrow-rates.tsx",
        "src/server/tl/settlement.ts",
        "src/server/tl/statement-pdf.ts",
        "src/server/tl/statement-questions.ts",
        "src/server/tl/statement-notes.ts",
        "src/server/tl/deductions.ts",
        "src/server/tl/receipts.ts",
        "src/server/tl/pay-items.ts",
        "src/server/tl/pay-decisions.ts",
        "src/server/tl/escrow-interest.ts",
        "src/server/tl/tin-block.ts",
        "src/server/tl/search.ts",
        "src/server/bridge/pay.ts",
        "src/server/bridge/receipts.ts",
        "src/server/bridge/statement-questions.ts",
        "src/server/partners/qbo-sync.ts",
        "src/server/api/handler.ts",
        "src/server/api/reads.ts",
        "src/lib/settlement.ts",
        "src/lib/statement-pay.ts",
        "src/lib/statement-pdf.ts",
        "src/lib/statement-filter.ts",
        "src/lib/deductions.ts",
        "src/lib/driver-pay.ts",
        "src/lib/driver-receipts.ts",
        "src/lib/adjustments.ts",
        "src/lib/escrow-interest.ts",
        "src/lib/lease-end.ts",
        "src/lib/pay.ts",
        "src/lib/pay-items.ts",
        "src/lib/pay-method.ts",
        "src/lib/pay-arrangement.ts",
        "src/lib/journal.ts",
    ],
    actions=[
        "startSettlementAction",
        "startSettlementsForAction",
        "saveSettlementAction",
        "finalizeSettlementAction",
        "markSettlementPaidAction",
        "markPaidBatchAction",
        "voidSettlementAction",
        "discardSettlementAction",
        "decidePayAction",
        "allowWithoutPodAction",
        "answerStatementQuestionAction",
        "recordLegMilesAction",
        "decideReceiptAction",
        "saveDeductionAction",
        "setDeductionActiveAction",
        "recordAdvanceAction",
        "setAdvanceActiveAction",
        "setEscrowRateAction",
        "savePayItemsAction",
        "setLeaseEndAction",
        "setPercentCoversAction",
        "setFreightFiguresAction",
    ],
    models=[
        "Settlement",
        "SettlementLoad",
        "SettlementLeg",
        "SettlementLine",
        "DriverPayDecision",
        "PodOverride",
        "PayItemRate",
        "EscrowInterestRate",
        "EscrowInterestClaim",
        "DriverDeduction",
        "DriverLedgerEntry",
        "DriverAdvance",
        "DriverReceipt",
        "StatementQuestion",
    ],
    exports=["settlements", "settlement-lines"],
    tests=[
        "tests/settlement.test.ts",
        "tests/settlement-below-zero.test.ts",
        "tests/settlement-fuel.test.ts",
        "tests/statement-accounting.test.ts",
        "tests/statement-filter.test.ts",
        "tests/statement-pdf.test.ts",
        "tests/deductions.test.ts",
        "tests/driver-pay.test.ts",
        "tests/driver-receipts.test.ts",
        "tests/escrow-interest.test.ts",
        "tests/adjustments.test.ts",
        "tests/pay.test.ts",
        "tests/pay-items.test.ts",
        "tests/pay-arrangement.test.ts",
        "tests/integration/accounting-statement-lines.integration.test.ts",
        "tests/integration/advances.integration.test.ts",
        "tests/integration/contractor-money.integration.test.ts",
        "tests/integration/deductions.integration.test.ts",
        "tests/integration/driver-pay.integration.test.ts",
        "tests/integration/driver-pay-scale.integration.test.ts",
        "tests/integration/driver-receipts.integration.test.ts",
        "tests/integration/escrow-interest.integration.test.ts",
        "tests/integration/escrow-return.integration.test.ts",
        "tests/integration/settlement-below-zero.integration.test.ts",
        "tests/integration/settlement-concurrency.integration.test.ts",
        "tests/integration/settlement-fuel.integration.test.ts",
        "tests/integration/settlement-fuel-refund.integration.test.ts",
        "tests/integration/settlement-no-loads.integration.test.ts",
        "tests/integration/settlement-papers.integration.test.ts",
        "tests/integration/settlement-road.integration.test.ts",
        "tests/integration/settlement-scale.integration.test.ts",
        "tests/integration/settlement-scope.integration.test.ts",
        "tests/integration/statement-pdf.integration.test.ts",
        "tests/integration/statement-questions.integration.test.ts",
        "tests/integration/statement-webhooks.integration.test.ts",
        "tests/integration/tl-wave7b.integration.test.ts",
        "tests/integration/read-api.integration.test.ts",
    ],
    phone=[
        "components/wallet/PayStatementView.tsx",
        "components/wallet/DriverPayHome.tsx",
        "components/wallet/ReceiptForm.tsx",
        "components/wallet/ReceiptsSection.tsx",
        "app/wallet/statement.tsx",
        "app/wallet/receipt.tsx",
        "lib/bridge/driverPay.ts",
        "lib/bridge/driverReceipts.ts",
        "lib/bridge/statementQuestions.ts",
        "lib/domain/driverPay.ts",
        "lib/domain/driverReceipts.ts",
        "lib/domain/statementQuestions.ts",
        "hooks/useDriverPay.ts",
        "hooks/useDriverReceipts.ts",
        "hooks/useStatementQuestions.ts",
        "supabase/migrations/20261122000500_bridge_driver_pay.sql",
        "supabase/migrations/20261122000600_bridge_driver_receipts.sql",
        "supabase/migrations/20261127000000_bridge_driver_pay_delayed.sql",
        "supabase/migrations/20261129000000_bridge_pay_after_unlink.sql",
        "supabase/migrations/20261129000100_bridge_statement_questions.sql",
    ],
    memory=[
        "settlements-module-status.md",
        "money-decisions-2026-11-26.md",
        "money-plan-status.md",
        "payroll-module-status.md",
        "money-tab-status.md",
        "sync-plan-status.md",
    ],
    plans=[
        "module-under-review-settlement-mellow-moore-of-b560aea4-ea85-4de6-b680-5794a4370723.md",
        "module-under-review-settlement-smooth-clover-of-ccef1bb7-8c0d-48f8-b18f-089989733487.md",
        "i-want-to-focus-federated-plum.md",
    ],
    docs=["MONEY_PLAN.md", "DESIGN_BRIEF.md"],
    handoff=["Money.dc.html"],
    workflows="the weekly run: start all owed, review drafts, finalize, pay (check, transfer, payroll); driver asks a statement question from the phone; driver uploads a receipt (`/receipts/[id]`); owner-op escrow interest & 45-day lease-end return; verify every N-1..N-38 commit through `cf6eb65`.",
    chaos="TONU and cancelled-after-dispatch pay decisions; relay legs paid to two drivers (and missing leg miles); negative statement carried forward vs employee wage floor $0; receipt sent twice or fuel receipt colliding with card purchase; fuel on a slip-seat truck; driver unlinked mid-period or lease ending; voided statement after payroll paid it; late delivery into an already-closed period; concurrent draft start/save/finalize.",
    edges="percent pay (`percentCovers`) over load revenue & optional 376.12(g) rated freight figures; hourly pay on actual vs estimated hours; escrow interest on daily balance; rounding to the cent across lines and YTD PDF totals; delivery dates formatted in workspace zone (not UTC); W-2 fuel/chargeback prohibition; `allowWithoutPod` override & 15-day clock.",
    partners="phone bridge (`mirrorDriverPay`, `syncDriverReceipts`, `syncStatementQuestions` in `/(public)/bridge/cron`, 400-line CHECK); payroll (`server/partners/payroll.ts`); QuickBooks (`qbo-sync.ts`: Bills & BillPayment status); outbound webhooks (`statement.finalized`, `statement.voided`, `statement.paid`, etc.); `GET /api/v1/settlements`; ACH/check printing intentionally left out per Q7 (confirm still true).",
    compliance="49 CFR 376.12 (lease terms for owner-operators: (f) 15-day payment from paperwork, (g) rated freight bill copy, (h) chargebacks documentation, (k) escrow accounting, quarterly T-bill interest, 45-day return); FLSA 29 CFR 531.35 (free and clear) & 29 CFR 516 (actual hours worked) for W-2; IRS 1099-NEC alignment; state wage-deduction laws.",
    infra="phone pay mirror query count & PDF uploads at 500 linked drivers; statement PDF generation time & memory; `/export/settlements` and `/export/settlement-lines` 25k cap, date filters, and CSV formula safety; `DriverLedgerEntry` and `VehiclePing` growth.",
    roles="`billing_details` / `bill` / `payout` / `writeoff` on every page, PDF, receipt photo (`/receipts/[id]`), search (`/search`), and CSV; terminal fence (including `inScope` vs `terminalFilter` case sensitivity) on statements, drivers, receipts, and questions; who may void; phone redaction of non-leased load revenue.",
    ux="`DocHead` paper-white statement sheet vs server PDF; `settlements/loading.tsx` & `error.tsx`; `useDraft` survival on every control in `settlement-forms.tsx`, `driver-deductions.tsx`, void/discard modals, and negative-confirm tick; receipt image preview & MIME validation; 1024/1440 layout at Night & Day.",
)

mod(
    7,
    "Payroll",
    "PY",
    ["/payroll", "/payroll/1099", "/export/payroll-import", "/export/contractor-1099"],
    "payroll,payroll?show=all,payroll/1099",
    [
        "src/app/(desk)/payroll",
        "src/components/desk/who-files-1099.tsx",
        "src/components/desk/partner-actions.tsx",
        "src/server/partners/payroll.ts",
        "src/server/partners/adapters/gusto.ts",
        "src/server/partners/events.ts",
        "src/server/partners/webhook.ts",
        "src/server/partners/gates.ts",
        "src/server/partners/call.ts",
        "src/server/tl/form1099.ts",
        "src/server/tl/worker-type.ts",
        "src/server/tl/tin-block.ts",
        "src/server/bridge/pay.ts",
        "src/app/(public)/partners/cron/route.ts",
        "src/lib/form1099.ts",
        "src/lib/pay-arrangement.ts",
        "src/lib/statement-pay.ts",
        "src/lib/settlement.ts",
        "src/lib/pay-method.ts",
    ],
    actions=[
        "sendToPayrollAction",
        "resolvePayrollStatusAction",
        "allowPayWithoutTinAction",
        "setWhoFiles1099Action",
        "saveDriverTaxAction",
    ],
    exports=["payroll-import", "contractor-1099"],
    tests=[
        "tests/payroll-parts.test.ts",
        "tests/payroll-phase4.test.ts",
        "tests/payroll-poll.test.ts",
        "tests/form1099.test.ts",
        "tests/partner-gates.test.ts",
        "tests/pay-arrangement.test.ts",
        "tests/integration/payroll-1099.integration.test.ts",
        "tests/integration/payroll-live-send.integration.test.ts",
        "tests/integration/payroll-poll.integration.test.ts",
        "tests/integration/payroll-run.integration.test.ts",
        "tests/integration/payroll-setup.integration.test.ts",
        "tests/integration/form1099.integration.test.ts",
        "tests/integration/money-moving.integration.test.ts",
        "tests/perf/scale.perf.test.ts",
    ],
    phone=[
        "lib/bridge/driverPay.ts",
        "lib/domain/driverPay.ts",
        "supabase/migrations/20261127000000_bridge_driver_pay_delayed.sql",
        "supabase/functions/payroll-run/index.ts",
    ],
    memory=[
        "payroll-module-status.md",
        "money-decisions-2026-11-26.md",
        "money-plan-status.md",
        "settlements-module-status.md",
    ],
    plans=[
        "pasted-content-id-c33c-module-parsed-quokka-of-eedaf65a-75bf-46b1-b88a-c4e9c21e75d6.md",
        "i-want-to-focus-federated-plum.md",
    ],
    docs=["MONEY_PLAN.md", "PARTNER_INTEGRATION_SPEC.md", "DESIGN_BRIEF.md"],
    handoff=["Money.dc.html"],
    workflows="send the week's finalized statements to payroll; resolve a rejected or stuck payroll run; mark paid outside payroll via `/export/payroll-import`; year-end 1099-NEC prep (`/payroll/1099`: who files, corporate exemptions, TIN holds, CSV export); verify every P-1..P-34 commit in `payroll-module-status.md`.",
    chaos="payroll batch partly rejected; driver reclassified mid-year (W-2 <-> 1099); missing or invalid TIN at threshold (backup withholding block + admin override); statement voided after payroll paid it; two drivers sharing one payroll id; unknown timeout/hang during send leaving `pending:<uuid>` claim.",
    edges="negative wages vs post-tax deductions vs reimbursements; `payrollParts` summing to total; YTD across reclassification; date-only `paid_at` across year-end in workspace timezone; corrections after 1099 filing; open contractor advances at year end.",
    partners="payroll providers (`gusto.ts` live `NotLive` stub vs sandbox, Check/ADP specs only as `[SOURCED]`); `money-moving` switch (`20261230000000_money_moving_switch`); IRS FIRE / IRIS e-filing & TIN matching (`[SOURCED]` only); phone delayed-payment wording (`20261127000000_bridge_driver_pay_delayed.sql`).",
    compliance="IRS Form 1099-NEC instructions (current threshold, filing/recipient deadlines, Box 1 gross vs chargebacks, corporate exemptions under 26 CFR 1.6041-3(p), IRC 3406 24% backup withholding); W-2 vs 1099 tests (IRS common-law, DOL economic reality, state ABC tests); FLSA 29 CFR 516; 49 CFR 376.12(f) 15-day pay deadline; state pay-frequency laws.",
    infra="batch size (200-id cap vs 50-row page), send idempotency, HTTP timeout & `pollPayrollStatus` inside `/(public)/partners/cron` (cannot stall webhook delivery/purges); `/payroll/1099` aggregation at 500 drivers (~26k statements/year).",
    roles="`billing_details` vs `payout` vs admin-only escape hatches (`resolvePayrollStatusAction`, `allowPayWithoutTinAction`, `setWhoFiles1099Action`); who can edit `payrollWorkerType`/`payrollEmployeeId` (`fleet.ts` vs tax profile); PII/TIN protection on `/payroll/1099` & `/export/contractor-1099` & `/export/payroll-import`; terminal fence.",
    ux="multi-page selection & `useDraft` survival on `/payroll` ticks and TIN/override dialogs; `payroll/loading.tsx` & `error.tsx`; honest gross vs net labels; CSV formula safety on exported legal names/notes; 1024/1440 layout at Night & Day.",
)

mod(
    8,
    "Fuel",
    "FU",
    ["/fuel", "/fuel/import", "GET /fuel/eia", "/export/fuel"],
    "fuel,fuel/import",
    [
        "src/app/(desk)/fuel",
        "src/components/desk/fuel-import-panel.tsx",
        "src/components/desk/fuel-flag-cell.tsx",
        "src/components/desk/fuel-bulk-clear.tsx",
        "src/components/desk/live-fuel-price.tsx",
        "src/server/partners/fuel-card.ts",
        "src/server/partners/fuel-import.ts",
        "src/server/partners/fuel-store.ts",
        "src/server/partners/fuel-flags.ts",
        "src/server/partners/fuel-scope.ts",
        "src/server/partners/connections.ts",
        "src/server/partners/adapters/wex.ts",
        "src/server/fuel/eia.ts",
        "src/server/fuel/diesel-history.ts",
        "src/server/fuel/fuel-price-answer.ts",
        "src/server/tl/budget.ts",
        "src/lib/fuel-csv.ts",
        "src/lib/fuel-match.ts",
        "src/lib/fuel-normalize.ts",
        "src/lib/fuel-exceptions.ts",
        "src/lib/eia.ts",
        "src/truelane/lib/eiaRegion.ts",
        "src/truelane/lib/fuelPriceForRates.ts",
    ],
    actions=[
        "importFuelAction",
        "saveFuelCardAction",
        "syncFuelCardsAction",
        "previewFuelImportAction",
        "commitFuelImportAction",
        "removeFuelImportAction",
        "clearFuelFlagAction",
        "clearFuelFlagsAction",
        "reopenFuelFlagAction",
    ],
    models=["FuelTransaction", "FuelFlagReview", "DieselPrice"],
    exports=["fuel"],
    tests=[
        "tests/fuel-csv.test.ts",
        "tests/fuel-match.test.ts",
        "tests/fuel-access.test.ts",
        "tests/fuel-exceptions.test.ts",
        "tests/fuel-normalize.test.ts",
        "tests/eia.test.ts",
        "tests/data-health-fuel.test.ts",
        "tests/settlement-fuel.test.ts",
        "tests/integration/fuel-flags.integration.test.ts",
        "tests/integration/fuel-import.integration.test.ts",
        "tests/integration/fuel-scope.integration.test.ts",
        "tests/integration/settlement-fuel-hold.integration.test.ts",
        "tests/integration/fuel-canada.integration.test.ts",
        "tests/integration/fuel-sync.integration.test.ts",
        "tests/integration/fuel-review-ux.integration.test.ts",
        "tests/integration/fuel-keys-moves.integration.test.ts",
        "tests/integration/fuel-export.integration.test.ts",
        "tests/integration/fuel-price-answer.integration.test.ts",
        "tests/perf/fuel-scale.perf.test.ts",
        "tests/integration/fuel-purchase-state.integration.test.ts",
        "tests/integration/data-health-fuel.integration.test.ts",
        "tests/integration/settlement-fuel.integration.test.ts",
        "tests/integration/settlement-fuel-refund.integration.test.ts",
    ],
    phone=[
        "supabase/functions/fuel-card-sync/index.ts",
        "lib/eiaRegion.ts",
        "lib/fuelPriceForRates.ts",
    ],
    memory=["money-plan-status.md", "spend-guardrails-status.md", "desk-uses-existing-keys.md"],
    plans=["i-want-to-focus-federated-plum.md", "lexical-giggling-pascal-of-81ec467d-4559-4abb-8583-00bbfd20f2c6.md"],
    docs=["MONEY_PLAN.md", "PARTNER_INTEGRATION_SPEC.md", "DESIGN_BRIEF.md"],
    handoff=["Money.dc.html"],
    workflows="sync or import (`/fuel/import`) the week's fuel card purchases; match transactions to trucks, drivers, and loads; review and clear/reopen exception flags; feed contractor settlement deductions/refunds and IFTA tax-paid credits; export `/export/fuel`.",
    chaos="card used on wrong truck or during a mid-week truck swap; purchase with no matching trip; reefer fuel & DEF mixed with tractor diesel; card CSV with duplicates, voids, rebates, or changed column layout; refund after a purchase was already deducted on a final settlement; fraud suspicion (over tank capacity, off-route, after-hours, far from ELD ping).",
    edges="gallons, discount, and price decimal precision; purchase timestamps across timezones/DST; Canadian purchases (litres, CAD); pending vs settled vs declined purchases; W-2 drivers blocked from fuel deduction even if card purchase exists; duplicate external IDs on re-import; zero-discount purchases flagged for Leak Ledger.",
    partners="fuel card providers (`wex.ts` sandbox vs live; AtoB, Comdata, EFS, Fleet One, TCS specs only as `[SOURCED]`); EIA diesel prices (`server/fuel/eia.ts`, `/fuel/eia`, API key, outage fallback, `DieselPrice` cache); `fuel-card-sync` Edge Function contract parity.",
    compliance="IFTA Procedures Manual fuel receipt requirements (retention, date, seller, fuel type, gallons/litres, price/total, unit/purchaser ID — fetch current text `[SOURCED]`); IRS substantiation for fuel expenses & excise/DEF separation.",
    infra="weekly fuel transaction volume & matching cost at 500 trucks; `FuelTransaction` & `FuelFlagReview` schema indexes; EIA API caching & spend budget; `/export/fuel` 25k cap & CSV formula safety; cron sync timeout & Partner Issues surfacing.",
    roles="`dispatcher` sees Fuel in the rail (`lib/nav.ts:62`) and calls `saveFuelCardAction` (`dispatch`) & `importFuelAction` (`figures`); verify whether plain dispatchers should see card rebates/discounts/totals, `driver_manager` & `viewer` server guards on `/fuel`, `/fuel/import`, `/fuel/eia`, `/export/fuel`, and terminal scoping across imported batches.",
    ux="`fuel-import-panel` column-mapping & preview `useDraft` survival; `fuel-flag-cell` clear/reopen interaction; `LiveFuelPrice` display; 1024/1440/1500/1700 table fit in Night & Day; honest empty/unmatched states.",
)

mod(
    9,
    "IFTA",
    "IF",
    ["/ifta", "/ifta/rates", "/ifta/trucks/[id]", "/export/ifta", "/export/ifta-audit"],
    "ifta,ifta/rates",
    [
        "src/app/(desk)/ifta",
        "src/components/desk/ifta-filing-panel.tsx",
        "src/components/desk/ifta-rates-panel.tsx",
        "src/components/desk/ifta-refused.tsx",
        "src/components/desk/ifta-id-form.tsx",
        "src/components/desk/ifta-miles-import-panel.tsx",
        "src/server/partners/ifta.ts",
        "src/server/partners/ifta-access.ts",
        "src/server/partners/ifta-id.ts",
        "src/server/partners/ifta-filing.ts",
        "src/server/partners/ifta-lock.ts",
        "src/server/partners/ifta-mileage.ts",
        "src/server/partners/ifta-mileage-import.ts",
        "src/server/partners/ifta-rates.ts",
        "src/server/partners/ifta-return.ts",
        "src/server/partners/adapters/promiles.ts",
        "src/server/partners/adapters/motive.ts",
        "src/server/partners/call.ts",
        "src/server/partners/eld.ts",
        "src/server/geo/road-route.ts",
        "src/lib/ifta-id.ts",
        "src/lib/ifta-legs.ts",
        "src/lib/ifta-mileage.ts",
        "src/lib/ifta-mileage-csv.ts",
        "src/lib/ifta-return.ts",
        "src/lib/ifta-rates-csv.ts",
        "src/lib/fuel-normalize.ts",
    ],
    actions=[
        "calculateIftaAction",
        "syncIftaMileageAction",
        "fileIftaReturnAction",
        "reopenIftaReturnAction",
        "previewIftaRatesAction",
        "commitIftaRatesAction",
        "loadSampleIftaRatesAction",
        "clearIftaRatesAction",
        "saveIftaIdAction",
        "previewMilesImportAction",
        "commitMilesImportAction",
        "clearMilesImportAction",
    ],
    models=["IftaMileage", "IftaReturn", "IftaReturnLine", "IftaRate"],
    exports=["ifta", "ifta-audit", "ifta-monthly"],
    tests=[
        "tests/ifta-filing.test.ts",
        "tests/ifta-id.test.ts",
        "tests/ifta-legs.test.ts",
        "tests/ifta-mileage-csv.test.ts",
        "tests/ifta-mileage-motive.test.ts",
        "tests/ifta-rates-csv.test.ts",
        "tests/ifta-return.test.ts",
        "tests/ifta-screen.test.ts",
        "tests/integration/ifta-access.integration.test.ts",
        "tests/integration/ifta-exports.integration.test.ts",
        "tests/integration/ifta-filing.integration.test.ts",
        "tests/integration/ifta-mileage.integration.test.ts",
        "tests/integration/ifta-miles-import.integration.test.ts",
        "tests/integration/ifta-parity.integration.test.ts",
        "tests/integration/ifta-phase5.integration.test.ts",
        "tests/integration/ifta-rates.integration.test.ts",
        "tests/integration/ifta-return.integration.test.ts",
        "tests/integration/ifta-routed.integration.test.ts",
        "tests/perf/ifta-flags.perf.test.ts",
    ],
    phone=["supabase/functions/ifta-calculate/index.ts"],
    memory=["money-plan-status.md", "roads-never-straight-lines.md"],
    plans=["i-want-to-focus-federated-plum.md", "compressed-wondering-aho-of-9598cfb8-8f4f-4846-8476-1ab3949eee3b.md"],
    docs=["MONEY_PLAN.md", "PARTNER_INTEGRATION_SPEC.md", "DESIGN_BRIEF.md"],
    handoff=["Money.dc.html"],
    workflows="close a quarter: load/check jurisdiction rates (`/ifta/rates`), sync ELD jurisdiction miles or calculate routed all-miles (empty + loaded), inspect per-truck audit (`/ifta/trucks/[id]`), compute & file the return (`fileIftaReturnAction`), lock the quarter, export `/export/ifta` & `/export/ifta-audit`, or reopen for an amended return.",
    chaos="miles missing for some trips (ELD gap or unroutable leg); fuel bought in a jurisdiction with zero miles driven; truck sold or added mid-quarter; late fuel purchase or rate revision after quarter locked; jurisdiction publishing split-rate or provisional-to-final rate change.",
    edges="taxable gallons vs fleet MPG rounding by jurisdiction; surcharge states (KY, IN, VA, NY HUT/etc.); Canadian provinces (km/L conversion); deadhead/empty miles MUST be included (not loaded-only); roads never straight lines (`road-route.ts`); quarter boundary timestamps across timezones.",
    partners="ELD mileage by jurisdiction (`motive.ts` `ifta/summary` / `ifta/trips`, `ifta-mileage.ts`); `promiles.ts` adapter (sandbox vs live); IFTA, Inc. quarterly tax matrix (`iftach.org`); base-state e-filing portals; `ifta-calculate` Edge Function parity.",
    compliance="IFTA Articles of Agreement & Procedures Manual (distance records P540 / odometer continuity, fuel records P560, 4-year record retention P700, quarterly filing deadlines — fetch current text `[SOURCED]`); IRP apportioned mileage overlap where tracked.",
    infra="mileage computation & Mapbox/ProMiles route cost per quarter at 500 trucks (`ServiceUsage` spend cap); `IftaMileage` & `IftaReturnLine` row count and indexes; lock contention when two users calculate/file simultaneously.",
    roles="`admin` and `accounting` only (`bill` vs `admin`); check server guards on `/ifta`, `/ifta/rates`, `/ifta/trucks/[id]`, `/export/ifta`, `/export/ifta-audit`, and every action (especially `reopenIftaReturnAction`, `loadSampleIftaRatesAction`, `clearIftaRatesAction`, and whether a terminal-scoped user can view/file fleet-wide IFTA).",
    ux="`ifta-rates-panel` CSV preview & provisional/final markers; `/ifta/trucks/[id]` per-unit audit table readability; `useDraft` on rate upload/filing forms; 1024/1440/1500/1700 table fit in Night & Day; clear blocker messages before filing.",
)

mod(
    10,
    "Drivers",
    "DR",
    ["/drivers", "/drivers/[id]", "/drivers/import", "GET /drivers/pick"],
    "drivers,drivers/import,drivers>a[href^='/drivers/']:not([href$=import])",
    [
        "src/app/(desk)/drivers",
        "src/components/desk/roster-table.tsx",
        "src/components/desk/driver-phone-link.tsx",
        "src/components/desk/driver-code-edit.tsx",
        "src/components/desk/fleet-forms.tsx",
        "src/components/desk/import-panel.tsx",
        "src/components/desk/carrier-status.tsx",
        "src/components/desk/driver-deductions.tsx",
        "src/components/desk/pay-items-form.tsx",
        "src/components/desk/partner-actions.tsx",
        "src/server/tl/driver-detail.ts",
        "src/server/tl/driver-codes.ts",
        "src/server/tl/fleet.ts",
        "src/server/tl/fleet-list.ts",
        "src/server/tl/import.ts",
        "src/server/tl/members.ts",
        "src/server/tl/plan.ts",
        "src/server/bridge/links.ts",
        "src/server/partners/vetting.ts",
        "src/lib/driver-link.ts",
        "src/lib/driver-link-roles.ts",
        "src/lib/driver-code.ts",
        "src/lib/driver-scorecard.ts",
        "src/lib/driver-status.ts",
        "src/lib/fleet-forms.ts",
        "src/lib/clearance.ts",
        "src/lib/import-csv.ts",
        "src/lib/lease-end.ts",
        "src/lib/pay-arrangement.ts",
    ],
    actions=[
        "saveDriverAction",
        "setDriverActiveAction",
        "setDriversHomeAction",
        "issueDriverInviteAction",
        "checkDriverLinkAction",
        "endDriverLinkAction",
        "setDriverCodeAction",
        "previewImportAction",
        "commitImportAction",
    ],
    models=["Driver", "DriverLinkInvite"],
    tests=[
        "tests/driver-code.test.ts",
        "tests/driver-link.test.ts",
        "tests/driver-scorecard.test.ts",
        "tests/driver-status.test.ts",
        "tests/clearance.test.ts",
        "tests/fleet-forms.test.ts",
        "tests/fleet-pages.test.ts",
        "tests/import-csv.test.ts",
        "tests/integration/driver-link.integration.test.ts",
        "tests/integration/driver-status.integration.test.ts",
        "tests/integration/tl-waveC2-driver.integration.test.ts",
    ],
    phone=[
        "app/profile/connect-carrier.tsx",
        "components/profile/ConnectCarrier.tsx",
        "lib/bridge/driverLink.ts",
        "lib/bridge/linkCache.ts",
        "supabase/migrations/20261121000100_bridge_driver_links.sql",
        "supabase/migrations/20261122000200_bridge_connection_kinds.sql",
    ],
    memory=[
        "driver-shifts-status.md",
        "desk-whereabouts-history-status.md",
        "bridge-dispatch-polish-status.md",
        "settlements-module-status.md",
        "payroll-module-status.md",
    ],
    plans=[
        "i-want-you-to-synthetic-canyon-of-0883a2c4-5eb3-4f72-8b98-4272323ba175.md",
        "review-prev-finalziation-plan-async-shamir-of-5ca0472d-2830-4a10-91e0-8679e19e3269.md",
        "glowing-tumbling-grove-of-81788128-b12e-40b6-a24f-e74b50d2df7b.md",
    ],
    docs=["DRIVER_LINK_DESIGN.md", "DRIVER_SHIFTS.md", "DESIGN_BRIEF.md"],
    handoff=["Fleet.dc.html"],
    workflows="hire and set up a driver (pay arrangement, terminal, compliance dates, tax profile, phone link); CSV bulk import (`/drivers/import` — check missing pay arrangement / worker type / payroll id columns); expiring CDL/medical/COI; deactivate or end lease; unlink and relink a new phone.",
    chaos="driver quits mid-trip or mid-settlement; driver rehired; two drivers with same name or duplicate payroll/phone ID; driver with no phone; link invite code shared, expired, or brute-forced; driver moved between terminals (`setDriversHomeAction` while loads/statements exist).",
    edges="compliance dates in the past or without year; phone numbers/emails formatting; duplicate invite creation races; `pullDriverLinks` in `/(public)/bridge/cron` vs manual `checkDriverLinkAction`; driver deactivated while escrow balance remains (`49 CFR 376.12(k)(6)`).",
    partners="TrueLane phone bridge (`server/bridge/links.ts`, `20261121000100_bridge_driver_links.sql`, `20261122000200_bridge_connection_kinds.sql`); ELD driver identities; MVR and FMCSA Clearinghouse queries (`vetting.ts` — `[SOURCED]` only).",
    compliance="49 CFR Part 391 (DQ file contents & retention 391.51, annual review 391.25, medical certificate 391.45 — fetch current text `[SOURCED]`); 49 CFR Part 382 (Clearinghouse pre-employment and annual queries); driver PII/TIN/CDL privacy.",
    infra="driver list & `/drivers/pick` query cost at 500 drivers (paging, sort, search); `DriverLinkInvite` expiry, rate limiting & brute-force resistance; `drivers/[id]` query count.",
    roles="re-verify Settlements N-6/N-24 and Payroll P-3/P-6: pay fields & tax/TIN/deductions visibility on `/drivers/[id]` without `billing_details`; terminal fence on `/drivers/[id]` reads AND writes (`saveDriverAction`, `saveDriverTaxAction`, `driverDeductions`, `/drivers/pick`); `driver_manager` (`roster` cap) vs `dispatcher` vs `accounting`.",
    ux="`useDraft` survival on `fleet-forms.tsx`, `driver-code-edit.tsx`, `import-panel.tsx`, `driver-deductions.tsx`; roster table columns & folding at 1024/1440/1500/1700 in Night & Day; dot+word compliance chips (no left-edge strips).",
)

mod(
    11,
    "Schedules",
    "SC",
    ["/schedules"],
    "schedules",
    [
        "src/app/(desk)/schedules",
        "src/components/desk/roster-table.tsx",
        "src/server/tl/shifts.ts",
        "src/server/tl/terminal.ts",
        "src/server/partners/eld.ts",
        "src/lib/shifts.ts",
        "src/lib/schedule.ts",
        "src/lib/hos-check.ts",
        "src/lib/hos-deficit.ts",
    ],
    actions=[
        "saveScheduleAction",
        "applyScheduleAction",
        "previewScheduleAction",
        "restoreSchedulesAction",
        "clearScheduleAction",
        "saveTimeOffAction",
        "removeTimeOffAction",
    ],
    models=["DriverSchedule", "DriverShiftException"],
    tests=[
        "tests/shifts.test.ts",
        "tests/hos-check.test.ts",
        "tests/hos-deficit.test.ts",
        "tests/planner-shift-style.test.ts",
        "tests/integration/driver-shifts.integration.test.ts",
    ],
    memory=["driver-shifts-status.md"],
    plans=[
        "prancy-coalescing-bubble-of-8918aa3d-cc52-4fca-b205-08c7f3320d22.md",
    ],
    docs=["DRIVER_SHIFTS.md", "DESIGN_BRIEF.md"],
    handoff=["Fleet.dc.html"],
    workflows="set weekly shifts per driver; apply a recurring template (`applyScheduleAction`); record time off or one-day shift exceptions; check who is available and has HOS hours for tomorrow at 6 a.m.",
    chaos="driver calls in sick on an already-dispatched load; shift crossing midnight and a time zone; daylight saving week (23h / 25h day); driver moved across terminals; `applyScheduleAction` accidentally overwriting custom shift exceptions.",
    edges="overlapping shift windows or inverted start/end times; time off recorded while driver is assigned/in_progress on a load; 34-hour restart and sleeper-berth splits vs static shift grid; workspace zone vs driver home terminal zone (`tz.ts`).",
    partners="ELD hours available (`server/partners/eld.ts`, Motive HOS clocks); calendar export (ICS) if any.",
    compliance="49 CFR Part 395 (11/14 hours, 60/70 hours, 34-hour restart, short-haul exemptions, sleeper berth — fetch current eCFR text `[SOURCED]`); FLSA motor carrier exemption 13(b)(1) vs small-vehicle exception; state meal/rest break rules where W-2 drivers are local.",
    infra="schedule grid query count & rendering at 500 drivers x 14 days (pagination, N+1 shift/exception lookups).",
    roles="`driver_manager` (`roster` cap) tools vs `dispatcher` read vs `accounting` (hidden in rail — check server `requirePage`); terminal fence on `/schedules` reads AND all 5 shift/time-off actions.",
    ux="`RosterTable` grid alignment & 1024/1440/1500/1700 horizontal fit (`check-layout.mjs`); `useDraft` on inline shift/time-off dialogs; `LiveSearch` & `Pager` URL persistence; `DateInput` used for time-off dates (no native browser picker).",
)

mod(
    12,
    "Trucks",
    "TK",
    ["/fleet", "/fleet/[id]", "/fleet/import", "GET /fleet/pick"],
    "fleet,fleet/import,fleet>table a[href^='/fleet/']",
    [
        "src/app/(desk)/fleet/page.tsx",
        "src/app/(desk)/fleet/[id]",
        "src/app/(desk)/fleet/import",
        "src/app/(desk)/fleet/pick",
        "src/components/desk/fleet-forms.tsx",
        "src/components/desk/unit-tabs.tsx",
        "src/components/desk/unit-history.tsx",
        "src/components/desk/unit-where.tsx",
        "src/components/desk/import-panel.tsx",
        "src/components/desk/check-call-form.tsx",
        "src/components/desk/partner-actions.tsx",
        "src/components/desk/radar-map.tsx",
        "src/server/tl/fleet.ts",
        "src/server/tl/fleet-list.ts",
        "src/server/tl/asset-history.ts",
        "src/server/tl/whereabouts.ts",
        "src/server/tl/stays.ts",
        "src/server/tl/check-calls.ts",
        "src/server/tl/import.ts",
        "src/server/tl/plan.ts",
        "src/server/partners/eld.ts",
        "src/server/partners/eld-import.ts",
        "src/server/partners/adapters/motive.ts",
        "src/server/partners/retention.ts",
        "src/lib/truck-specs.ts",
        "src/lib/import-csv.ts",
        "src/lib/asset-history.ts",
        "src/lib/stays.ts",
        "src/lib/whereabouts.ts",
        "src/lib/telematics.ts",
        "src/truelane/lib/costProfileSnapshot.ts",
        "src/truelane/lib/costProfileHero.ts",
        "src/truelane/lib/domain/costArchetype.ts",
        "src/truelane/constants/vehicleData.ts",
    ],
    actions=[
        "saveTruckAction",
        "setTruckArchivedAction",
        "saveCostProfileAction",
        "locateHomeBasesAction",
        "syncEldAction",
        "importEldFleetAction",
    ],
    models=["Vehicle", "CostProfile", "UnitStay", "VehiclePing"],
    tests=[
        "tests/fleet-forms.test.ts",
        "tests/fleet-pages.test.ts",
        "tests/truck-specs.test.ts",
        "tests/asset-history.test.ts",
        "tests/whereabouts.test.ts",
        "tests/whereabouts-firewall.test.ts",
        "tests/telematics.test.ts",
        "tests/telematics-adapter.test.ts",
        "tests/import-csv.test.ts",
        "tests/integration/asset-history.integration.test.ts",
        "tests/integration/whereabouts.integration.test.ts",
        "tests/integration/telematics.integration.test.ts",
        "tests/integration/tl-waveB2.integration.test.ts",
        "tests/integration/tl-waveB2-home.integration.test.ts",
        "tests/integration/plan-limits.integration.test.ts",
        "tests/integration/trucks-scope.integration.test.ts",
        "tests/integration/trucks-conflict.integration.test.ts",
        "tests/integration/trucks-audit.integration.test.ts",
        "tests/integration/trucks-vin.integration.test.ts",
        "tests/perf/whereabouts.perf.test.ts",
        "tests/perf/fleet.perf.test.ts",
    ],
    phone=[
        "lib/costProfileSnapshot.ts",
        "lib/costProfileHero.ts",
        "lib/domain/costArchetype.ts",
        "constants/vehicleData.ts",
        "supabase/functions/eld-sync/index.ts",
    ],
    memory=[
        "telematics-radar-status.md",
        "desk-whereabouts-history-status.md",
        "math-audit-status.md",
        "cost-profile-layout-only.md",
    ],
    plans=["elegant-toasting-rose-of-1109eedd-edb2-4fb6-b33d-9ae0d285505e.md"],
    docs=["ASSET_HISTORY.md", "TELEMATICS_RADAR.md", "DESIGN_BRIEF.md"],
    handoff=["Fleet.dc.html"],
    workflows="add trucks individually, by CSV (`/fleet/import`), or via ELD sync (`importEldFleetAction`); configure each truck's `CostProfile` & break-even floor and home base (`locateHomeBasesAction`); inspect `/fleet/[id]` whereabouts, stays, and loads; archive an out-of-service truck.",
    chaos="truck breaks down in the shop mid-load; truck sold or archived while assigned to open loads; plates or 17-char VINs mistyped; truck swapped between drivers mid-week; bad CSV import rows; plan truck cap exceeded mid-import; ELD reports duplicate/renamed unit numbers.",
    edges="duplicate VIN or unit number across workspace; truck with no `CostProfile` or missing MPG/home base; miles vs km; whereabouts firewall (`whereabouts-firewall.test.ts` — no straight-line fabrication); cost-profile math parity with phone (`costProfileSnapshot.ts`); invalid negative fixed/variable costs.",
    partners="ELD/telematics (`motive.ts` sandbox vs live, `eld-import.ts`, `eld-sync` Edge Function); maintenance systems (Fleetio etc. — `[SOURCED]` only); NHTSA vPIC VIN decoding (`[SOURCED]` only); Mapbox geocoding for `locateHomeBasesAction` (spend cap!).",
    compliance="49 CFR Part 396 (inspection, repair & maintenance records 396.3, annual inspection 396.17, DVIR 396.11 — fetch current text `[SOURCED]`); 49 CFR 390.21 (vehicle marking/USDOT); IRP/UCR registration expiry tracking.",
    infra="truck list & `/fleet/pick` at 500 units; `UnitStay` & `VehiclePing` table growth and `purgeOldPings`/`purgeOldStays` retention in `/(public)/partners/cron`; `whereabouts.perf.test.ts` benchmarks; `locateHomeBasesAction` Mapbox quota.",
    roles="who may edit `CostProfile` (`saveCostProfileAction` — `dispatch` vs `billing`/`admin`); `driver_manager` vs `dispatcher` vs `accounting` (hidden in rail — check server on `/fleet`, `/fleet/[id]`, `/fleet/import`, `/fleet/pick`); terminal fence on reads & writes.",
    ux="`unit-tabs` (Where it is default, map hidden by default per `desk-finalization-pass.md`); exact `durationText` for idle money vs `ageWords`/`agoText`; `useDraft` on `fleet-forms.tsx`, `CostProfile`, and CSV import; 1024/1440/1500/1700 table fit.",
)

mod(
    13,
    "Trailers",
    "TR",
    ["/trailers", "/trailers/[id]", "/trailers/import", "GET /trailers/pick", "/export/trailers"],
    "trailers,trailers/import,trailers>table a[href^='/trailers/']",
    [
        "src/app/(desk)/trailers",
        "src/components/desk/trailer-forms.tsx",
        "src/components/desk/dwell.tsx",
        "src/components/desk/import-panel.tsx",
        "src/components/desk/unit-tabs.tsx",
        "src/components/desk/unit-history.tsx",
        "src/components/desk/unit-where.tsx",
        "src/components/desk/radar-map.tsx",
        "src/server/tl/trailers.ts",
        "src/server/tl/dwell.ts",
        "src/server/tl/asset-history.ts",
        "src/server/tl/whereabouts.ts",
        "src/server/tl/stays.ts",
        "src/server/tl/import.ts",
        "src/lib/trailer-forms.ts",
        "src/lib/trailer-fit.ts",
        "src/lib/trailer-clearance.ts",
        "src/lib/asset-history.ts",
        "src/lib/whereabouts.ts",
        "src/lib/stays.ts",
        "src/lib/import-csv.ts",
        "src/lib/papers.ts",
        "src/truelane/constants/trailerData.ts",
    ],
    actions=[
        "saveTrailerAction",
        "setTrailerArchivedAction",
        "hookTrailerAction",
        "assignTrailerAction",
        "adjustTrailerDwellAction",
        "waiveTrailerDwellAction",
        "clearTrailerDwellAction",
    ],
    models=["Trailer", "TrailerMove", "UnitStay"],
    exports=["trailers"],
    tests=[
        "tests/trailers.test.ts",
        "tests/trailers-export.test.ts",
        "tests/import-csv.test.ts",
        "tests/asset-history.test.ts",
        "tests/whereabouts.test.ts",
        "tests/integration/tl-waveE2.integration.test.ts",
        "tests/integration/trailers-scope.integration.test.ts",
        "tests/integration/trailers-conflict.integration.test.ts",
        "tests/integration/asset-history.integration.test.ts",
        "tests/integration/whereabouts.integration.test.ts",
    ],
    phone=["constants/trailerData.ts"],
    memory=["telematics-radar-status.md", "desk-whereabouts-history-status.md"],
    plans=["calm-riding-mist-of-11c5b7c5-cb64-4096-a0ac-30a4f6a75923.md"],
    docs=["TELEMATICS_RADAR.md", "ASSET_HISTORY.md", "DESIGN_BRIEF.md"],
    handoff=["Fleet.dc.html"],
    workflows="add trailers individually or via CSV (`/trailers/import`); hook/drop (`hookTrailerAction`) and assign to loads (`assignTrailerAction`); track trailer dwell at customers and waive/adjust/clear dwell fees; export `/export/trailers`.",
    chaos="trailer dropped and forgotten at a shipper; customer disputes dwell calculation; trailer hooked to tractor A while UI/load thinks it is on tractor B; trailer interchange with another carrier; reefer unit alarm or compliance lapse; bad CSV rows on `/trailers/import`.",
    edges="dwell duration across timezones/DST; waived/adjusted dwell fees recorded accurately in `AuditEvent` for Leak Ledger (`dwell_forgone`); trailer with no plate/VIN; `trailerFit` & `trailerClearance` matching equipment rules; double-submit on hook/assign.",
    partners="trailer telematics (Samsara, SkyBitz, ORBCOMM — `[SOURCED]` only); reefer telematics; Motive/ELD trailer locations where ingested.",
    compliance="49 CFR Part 396 for trailers (annual inspection 396.17, maintenance 396.3 — fetch current text `[SOURCED]`); UIIA (Uniform Intermodal Interchange Agreement) if relevant — check, never assume.",
    infra="dwell computation query cost across 500+ trailers; `TrailerMove` & `UnitStay` growth; `/trailers/pick` search speed; `/export/trailers` 25k cap & formula safety.",
    roles="`driver_manager` and `accounting` hidden in rail (`lib/nav.ts:45`): check server enforcement on `/trailers`, `/trailers/[id]`, `/trailers/import`, `/trailers/pick`, `/export/trailers`, and all 7 actions (who may waive/adjust dwell money — `dispatch` vs `bill`?); terminal fence.",
    ux="`unit-tabs` & hidden-by-default map; `exact durationText` on dwell; `useDraft` on `trailer-forms.tsx`, `dwell.tsx`, and import; compliance dot+word chips; 1024/1440/1500/1700 table fit & CSV parity.",
)

mod(
    14,
    "Radar map",
    "MP",
    ["/fleet/map", "GET /fleet/map/data"],
    "fleet/map",
    [
        "src/app/(desk)/fleet/map",
        "src/components/desk/radar-map.tsx",
        "src/components/desk/radar-list.tsx",
        "src/components/desk/radius-search.tsx",
        "src/components/desk/partner-actions.tsx",
        "src/components/desk/maplibre-vendor.css",
        "src/server/tl/radar.ts",
        "src/server/tl/radar-query.ts",
        "src/server/tl/radar-route.ts",
        "src/server/tl/radar-near.ts",
        "src/server/tl/radar-open-loads.ts",
        "src/server/tl/radar-weather.ts",
        "src/server/tl/road-route-cache.ts",
        "src/server/tl/warm-routes.ts",
        "src/server/tl/whereabouts.ts",
        "src/server/tl/usage.ts",
        "src/server/geo/road-route.ts",
        "src/server/geo/mapbox.ts",
        "src/server/partners/eld.ts",
        "src/server/partners/adapters/motive.ts",
        "src/server/partners/retention.ts",
        "src/lib/radar.ts",
        "src/lib/radar-points.ts",
        "src/lib/radar-regions.ts",
        "src/lib/radius.ts",
        "src/lib/whereabouts.ts",
        "src/lib/telematics.ts",
        "src/lib/geo.ts",
        "src/lib/geo-line.ts",
        "src/lib/basemap/paint.ts",
        "src/lib/basemap/us-states.ts",
    ],
    tests=[
        "tests/radar-live.test.ts",
        "tests/radar-pan.test.ts",
        "tests/radar-regions.test.ts",
        "tests/radar-rules.test.ts",
        "tests/radar-weather.test.ts",
        "tests/radius.test.ts",
        "tests/road-route.test.ts",
        "tests/basemap-paint.test.ts",
        "tests/geo.test.ts",
        "tests/measure-refusal.test.ts",
        "tests/telematics.test.ts",
        "tests/telematics-adapter.test.ts",
        "tests/whereabouts.test.ts",
        "tests/whereabouts-firewall.test.ts",
        "tests/radar-roles.test.ts",
        "tests/mapbox-failure.test.ts",
        "src/lib/weather-area.ts",
        "src/server/geo/provider-health.ts",
        "tests/integration/eta-hos.integration.test.ts",
        "tests/integration/radar-dispatch.integration.test.ts",
        "tests/integration/radar-radius.integration.test.ts",
        "tests/integration/warm-routes.integration.test.ts",
        "tests/integration/telematics.integration.test.ts",
        "tests/integration/whereabouts.integration.test.ts",
        "tests/perf/whereabouts.perf.test.ts",
        "tests/perf/scale.perf.test.ts",
    ],
    phone=[
        "supabase/functions/location-stream/index.ts",
        "supabase/functions/eld-sync/index.ts",
    ],
    memory=[
        "radar-map-pass.md",
        "telematics-radar-status.md",
        "desk-supabase-folder-radar-clusters.md",
        "roads-never-straight-lines.md",
        "partner-clips-status.md",
        "spend-guardrails-status.md",
    ],
    plans=[
        "pasted-content-id-08c2-finish-and-vivid-melody.md",
        "stateless-knitting-kettle-of-f1377654-0dbf-4391-8945-531c3e129c09.md",
    ],
    docs=["TELEMATICS_RADAR.md", "DESIGN_BRIEF.md"],
    handoff=["Fleet.dc.html"],
    workflows="where is every truck & trailer right now; radius search for nearest ready truck to an open load; inspect route, stops, open loads, tolls/POIs, NWS weather, and idle/stopped trucks; verify items from `pasted-content-id-08c2-finish-and-vivid-melody.md`.",
    chaos="positions hours old; ELD feed stopped reporting; truck in Canada or Alaska or out of basemap bounds; severe NWS weather closing a corridor; Mapbox Directions quota exhausted or API down mid-shift.",
    edges="cluster math at low vs high zoom; stale vs live ping cutoff; route that cannot be computed (MUST refuse/hide, never straight-line fallback or `overview=simplified` per `roads-never-straight-lines.md`); ETA calculation speed assumptions; open-loads overlay mismatch with Dispatch queue.",
    partners="ELD/telematics feeds (`motive.ts`, Samsara/Geotab as `[SOURCED]` only); Mapbox Directions & Tiles (terms on keeping routes ONLY in server memory `road-route-cache.ts`, `BACKGROUND_DIRECTIONS` budget in `warm-routes.ts`); NWS weather API (`radar-weather.ts`); `location-stream` Edge Function.",
    compliance="driver location privacy (off-duty tracking & state notice/consent laws — `[SOURCED]` only); 49 CFR 395.8 & 49 CFR 390.36 (ELD harassment limits — fetch current text `[SOURCED]`).",
    infra="`/fleet/map/data` (`mode=points`, `mode=roads`, etc.) query count & response size at 500 trucks; Mapbox directions rate & spend cap (`ServiceUsage`); `VehiclePing` DB index & `purgeOldPings` retention.",
    roles="`accounting` excluded in rail (`lib/nav.ts:43`): check server `requirePage` on `/fleet/map` and `guardRoute` + terminal fence on `/fleet/map/data`; verify terminal scoping across points, open loads, radius results, and route inspector.",
    ux="MapLibre Night & Day contrast (`basemap/paint.ts`, `maplibre-vendor.css` cascade layer); cluster & exception filter usability; `radius-search` `useDraft`/URL persistence; split-pane layout at 1024/1440/1500/1700 without horizontal scroll.",
)

mod(
    15,
    "Messages",
    "MS",
    ["/messages", "POST /messages/send", "GET /messages/file/[id]"],
    "messages",
    [
        "src/app/(desk)/messages",
        "src/components/desk/messages",
        "src/server/tl/messages.ts",
        "src/server/tl/message-files.ts",
        "src/server/tl/storage.ts",
        "src/server/tl/shell.ts",
        "src/server/bridge/messages.ts",
        "src/server/bridge/service.ts",
        "src/server/bridge/outbox.ts",
        "src/app/(public)/bridge/cron/route.ts",
        "src/lib/messages.ts",
        "src/lib/driver-messages.ts",
        "src/lib/live-messages.ts",
        "src/lib/attachments.ts",
    ],
    actions=["retryMessageAction", "auditThreadPrintAction", "pullMessagesNowAction", "markThreadReadAction"],
    models=["Thread", "Message", "MessageAttachment"],
    tests=[
        "tests/messages.test.ts",
        "tests/driver-messages.test.ts",
        "tests/live-messages.test.ts",
        "tests/attachments.test.ts",
        "tests/file-store.test.ts",
        "tests/integration/driver-messages.integration.test.ts",
        "tests/integration/file-store.integration.test.ts",
        "tests/integration/bridge.integration.test.ts",
    ],
    phone=[
        "app/messages/carrier.tsx",
        "app/messages/hub.tsx",
        "components/messages/CarrierThread.tsx",
        "components/messages/CarrierThreadPicker.tsx",
        "lib/bridge/driverMessages.ts",
        "lib/bridge/carrierPhotos.ts",
        "lib/bridge/threadCopy.ts",
        "lib/domain/driverMessages.ts",
        "supabase/functions/driver-push/index.ts",
        "supabase/migrations/20261121000300_bridge_driver_messages.sql",
        "supabase/migrations/20261121000400_bridge_driver_messages_retention.sql",
        "supabase/migrations/20261122000300_bridge_sender_name.sql",
    ],
    memory=[
        "bridge-messages-retention.md",
        "desk-frontend-reconciliation.md",
        "sync-plan-status.md",
        "bridge-dispatch-polish-status.md",
    ],
    plans=[
        "i-want-you-to-synthetic-canyon-of-0883a2c4-5eb3-4f72-8b98-4272323ba175.md",
        "review-prev-finalziation-plan-async-shamir-of-5ca0472d-2830-4a10-91e0-8679e19e3269.md",
        "modular-wandering-jellyfish-of-0a27d770-3bec-45a3-8910-76bf09236eeb.md",
    ],
    docs=["DRIVER_LINK_DESIGN.md", "DESIGN_BRIEF.md"],
    handoff=["Messages.dc.html"],
    workflows="driver asks a question at 2 a.m.; dispatcher or billing answers from the desk; photos/BOLs sent both ways; tracking Sending / Delivered / Read / Saved-on-desk status; jumping from unread rail pill to unread threads.",
    chaos="phone offline for hours; message sent to an unlinked or deactivated driver; photo over 10 MB or 5+ attachments; driver texting while truck is moving; message lost or duplicated between desk and bridge; bridge cron stalled; unlinking a driver while messages remain.",
    edges="read receipts & `unreadMessages` shell pill agreement; 1-day post-read bridge retention purge (`purgeDriverMessages` in `/(public)/bridge/cron`) vs desk retention; sender name attribution (`20261122000300_bridge_sender_name.sql`); message ordering across device/server clocks; orphan attachment cleanup if `send` fails.",
    partners="TrueLane phone bridge (`server/bridge/messages.ts`, `purgeDriverMessages`); push notifications (`driver-push` Edge Function, FCM/APNs); SMS fallback (Twilio etc. — `[SOURCED]` only, TCPA & A2P 10DLC).",
    compliance="49 CFR 392.80 and 392.82 (prohibition on texting & hand-held mobile use while driving — fetch current text `[SOURCED]`; does the desk encourage unsafe messaging?); 49 CFR 390.6 (coercion through messages); record retention for dispatch/claim disputes; TCPA if SMS added.",
    infra="message & attachment volume at 500 drivers; `purgeDriverMessages` batching (files before rows!) in `/(public)/bridge/cron`; attachment storage limits; polling/live refresh cost.",
    roles="`viewer` sees Messages in the rail (`lib/nav.ts:32`) but may not send (`requireCan('message')`) — check server `requirePage` on `/messages`, `/messages/send`, `/messages/file/[id]`, and all 4 actions; should `accounting` send messages or only billing threads?; terminal fence on threads AND `/messages/file/[id]` IDOR; upload MIME validation & inline HTML/SVG XSS on `/messages/file/[id]`.",
    ux="`composer.tsx` `useDraft` survival per selected thread (including attachments note); unread indicator & polite live region for new arrivals; split-pane thread list + view fit at 1024/1440/1500/1700 in Night & Day.",
)

mod(
    16,
    "Alerts",
    "AL",
    ["/alerts", "/notifications"],
    "alerts",
    [
        "src/app/(desk)/alerts",
        "src/app/(desk)/notifications",
        "src/lib/notify-catalog.ts",
        "src/lib/notify-prefs.ts",
        "src/server/tl/notices.ts",
        "src/server/tl/notice-write.ts",
        "src/server/tl/session-renew.ts",
        "src/components/desk/notifier.tsx",
        "src/components/desk/notify-settings.tsx",
        "src/components/desk/follow-button.tsx",
        "src/components/desk/role-notify-card.tsx",
        "src/server/tl/notify-roles.ts",
        "src/server/tl/notice-email.ts",
        "src/lib/notice-email.ts",
        "src/components/desk/alert-groups.tsx",
        "src/components/desk/alert-bits.tsx",
        "src/server/tl/alerts.ts",
        "src/server/tl/alert-facts.ts",
        "src/server/tl/thresholds.ts",
        "src/server/tl/shell.ts",
        "src/server/tl/answer-cache.ts",
        "src/server/tl/queries.ts",
        "src/lib/alerts.ts",
        "src/lib/alert-groups.ts",
        "src/server/tl/link-flags.ts",
        "src/server/tl/aging.ts",
"src/components/desk/live-refresh.tsx",
        "src/components/desk/live-form.tsx",
                "src/components/desk/handled-button.tsx",
        "src/lib/thresholds.ts",
        "src/lib/clearance.ts",
        "src/lib/trailer-clearance.ts",
        "src/lib/push.ts",
        "src/server/push",
        "src/server/tl/push-devices.ts",
        "src/components/desk/notify-devices.tsx",
        "public/sw.js",
    ],
    tests=[
        "tests/alerts.test.ts",
        "tests/alerts-c2.test.ts",
        "tests/alerts-d.test.ts",
        "tests/alert-groups.test.ts",
        "tests/thresholds.test.ts",
        "tests/nav.test.ts",
        "tests/integration/alerts-r14.integration.test.ts",
        "tests/integration/notices.integration.test.ts",
        "tests/notify-catalog.test.ts",
        "tests/notify-prefs.test.ts",
        "tests/notify-roles.test.ts",
        "tests/integration/notify-roles.integration.test.ts",
        "tests/alerts-p5.test.ts",
        "tests/integration/alerts-p5.integration.test.ts",
        "tests/alerts-p6.test.ts",
        "tests/integration/alerts-p6.integration.test.ts",
        "tests/push.test.ts",
        "tests/integration/push-devices.integration.test.ts",
        "tests/perf/notices.perf.test.ts",
        "tests/perf/alerts.perf.test.ts",
        "tests/integration/tl-wave3.integration.test.ts",
        "tests/integration/tl-waveE1c.integration.test.ts",
    ],
    memory=["desk-audit-2026-11.md", "desk-signals-notifications-status.md"],
    plans=["pasted-content-id-4172-1-velvet-ladybug-of-58e8522c-c2c6-4a41-934c-5df52f714d0d.md", "velvety-humming-tarjan-of-fd2aa164-c38c-415d-81f3-169f3c12453f.md"],
    docs=["DESK_AUDIT_2026-11.md", "SIGNALS.md", "DESIGN_BRIEF.md"],
    handoff=["Alerts.dc.html"],
    actions=["addPushDeviceAction", "clearLinkFlagAction", "followLoadAction", "pauseNoticesAction", "removePushDeviceAction", "saveEscalateMinutesAction", "saveNotifyHowAction", "saveNotifyLevelAction", "saveNotifyPresetAction", "saveRoleNotifyAction", "takeNoticeAction", "testPushDeviceAction"],
    models=["DeskNotice", "NoticeRead", "PersonNotify", "LoadFollow", "RoleNotify", "PushDevice"],
    workflows="shift-start operational triage across all 20 rules (`DRIVER_LINK_FLAG` through `DETENTION_UNBILLED`); jumping from grouped alert rows into load drawers to clear blockers; understanding how Alerts (ephemeral live checks) stays distinct from Signals (persisted history/notifications).",
    chaos="flood of alerts after a bridge or ELD outage; alert lingering on a load already delivered/cancelled/deleted; two rules double-firing on the same load; threshold changed in Settings not reflecting immediately (`answer-cache.ts`).",
    edges="5,000-load cap per delivered-load rule (`RULE_CAP` in `server/tl/alerts.ts`) and whether the screen names the rule when truncated; exact agreement between `shell.ts` `alertsBlock` pill and `/alerts` Block tab; timezone correctness on `LATE_TO_PICKUP` / `LATE_ON_ROAD` / `INVOICE_OVERDUE`; workspace thresholds vs defaults.",
    partners="notification delivery belongs to Signals (`17_signals.md`); none required directly here.",
    compliance="none specific to Alerts itself; verify whether any compliance alert (`DRIVER_CLEARANCE`, `TRAILER_COMPLIANCE`, `CLEARANCE_SOON`) silently misses an expired/missing record because of read caps or null dates.",
    infra="alert evaluation query count and CPU cost on EVERY page load via `getShellData()` (`shell.ts`); `answer-cache.ts` hit rate and invalidation paths at 500 trucks.",
    roles="every role sees Alerts in the rail: should `viewer`, `driver_manager`, or plain `dispatcher` see money-related alerts (`INVOICE_OVERDUE`, `DETENTION_UNBILLED`, `BELOW_COST_UNASSIGNED`)?; terminal fence on `/alerts` and shell pill.",
    ux="grouped vs flat list readability (`alert-groups.tsx`); one action per row opening the load drawer; dot+word severity chips (never left-edge strips); `Pager` & tab filter URL persistence; 1024/1440/1500/1700 layout in Night & Day.",
)

mod(
    17,
    "Signals",
    "SG",
    ["/signals", "/signals/report (printable weekly report)", "POST /(public)/signals/cron"],
    "signals,signals?status=resolved,signals?status=sent,signals/report",
    [
        "src/app/(desk)/signals",
        "src/app/(public)/signals/cron/route.ts",
        "src/components/desk/acknowledge-signal.tsx",
        "src/components/desk/signal-settings-form.tsx",
        "src/server/tl/signals.ts",
        "src/server/tl/signals-cron.ts",
        "src/server/tl/signal-notify.ts",
        "src/server/tl/weekly-report.ts",
        "src/server/tl/alerts.ts",
        "src/server/tl/leaks.ts",
        "src/server/tl/data-health.ts",
        "src/server/notify/index.ts",
        "src/server/notify/deliver.ts",
        "src/server/notify/types.ts",
        "src/server/notify/adapters/resend.ts",
        "src/server/notify/adapters/slack.ts",
        "src/server/notify/adapters/webhook.ts",
        "src/server/notify/adapters/sandbox.ts",
        "src/lib/signals.ts",
        "src/lib/signal-settings.ts",
        "src/lib/weekly-report.ts",
        "src/lib/notify.ts",
    ],
    actions=["acknowledgeSignalAction", "saveSignalSettingsAction"],
    models=["Signal", "NotificationLog"],
    tests=[
        "tests/signals.test.ts",
        "tests/signal-settings.test.ts",
        "tests/signals-cron-route.test.ts",
        "tests/weekly-report.test.ts",
        "tests/notify.test.ts",
        "tests/notify-adapters.test.ts",
        "tests/integration/signals.integration.test.ts",
        "tests/integration/notify.integration.test.ts",
    ],
    memory=["desk-signals-notifications-status.md", "site-pivot-leak-read.md"],
    plans=["pasted-content-id-4172-1-velvet-ladybug-of-58e8522c-c2c6-4a41-934c-5df52f714d0d.md"],
    docs=["SIGNALS.md", "DESIGN_BRIEF.md"],
    handoff=["Alerts.dc.html"],
    workflows="review stored signals (`open`, `acknowledged`, `resolved`, `sent` history); acknowledge with a note; configure notification channels & weekly report hour; inspect/print `/signals/report`.",
    chaos="cron missed a day or a week (`vercel.json` has NO crons — how is `/(public)/signals/cron` invoked and what catches missed runs?); signal fired on bad data later corrected; notification sent to someone removed from workspace or wrong Slack/email; signal flapping between open and resolved.",
    edges="`diffSignals` reopen & escalation semantics; `notifyDue` deduplicating alerts vs re-sending on severity increase; duplicate signals across overlapping cron runs; weekly cut time across workspace timezones and DST; stale `originOf(req)` links in notification emails.",
    partners="notification adapters (`resend.ts`, `slack.ts`, `webhook.ts`, `sandbox.ts`); n8n webhook scheduling; Resend & Slack API rate limits/timeouts (`[SOURCED]` only).",
    compliance="data minimization & PII in outbound emails/Slack/webhooks (customer/driver/rate figures sent outside auth perimeter); unsubscribe/recipient hygiene.",
    infra="cron duration across ALL active workspaces in `runSignalsCron()` at 500 trucks each; one slow Resend/Slack/webhook call stalling later workspaces; `NotificationLog` & `Signal` table growth/indexes.",
    roles="who configures `saveSignalSettingsAction` vs acknowledges `acknowledgeSignalAction` (can `viewer` see `/signals` or acknowledge?); `/signals/report` includes Leak Ledger & Data Health dollars — check `requirePage` on `/signals/report` vs `bill` gate; terminal fence on signals & notifications.",
    ux="Signals table vs Alerts visual distinction (`desk-finalization-pass.md`); `acknowledge-signal.tsx` & `signal-settings-form.tsx` `useDraft` survival; `DocHead` paper-white `/signals/report` print fidelity; SSRF check on custom notification webhook URLs; 1024/1440/1500/1700 layout.",
)

mod(
    18,
    "Planner",
    "PL",
    ["/planner"],
    "planner",
    [
        "src/app/(desk)/planner",
        "src/app/(desk)/desk.css",
        "src/components/desk/planner-parts.tsx",
        "src/components/desk/assign-modal.tsx",
        "src/server/tl/planner.ts",
        "src/server/tl/plan.ts",
        "src/server/tl/shifts.ts",
        "src/server/tl/dispatch.ts",
        "src/server/tl/suggest.ts",
        "src/lib/planner.ts",
        "src/lib/shifts.ts",
        "src/lib/hos-check.ts",
        "src/lib/hos-deficit.ts",
        "src/lib/backhaul-detect.ts",
    ],
    tests=[
        "tests/planner.test.ts",
        "tests/planner-shift-style.test.ts",
        "tests/shifts.test.ts",
        "tests/hos-deficit.test.ts",
        "tests/dual-clock.test.ts",
        "tests/integration/tl-wave4.integration.test.ts",
    ],
    memory=["driver-shifts-status.md", "dispatch-queue-plan.md", "no-left-edge-strips.md"],
    plans=["pasted-content-id-4172-1-velvet-ladybug-of-58e8522c-c2c6-4a41-934c-5df52f714d0d.md"],
    docs=["DRIVER_SHIFTS.md", "DESIGN_BRIEF.md"],
    handoff=["Planner.dc.html"],
    workflows="plan tomorrow's and this week's coverage: which driver takes which unassigned/due load, backhaul opportunities, empty miles between consecutive loads, and shift coverage.",
    chaos="plan overtaken mid-day by a truck breakdown or relay; load added/edited after week started; driver HOS deficit or time-off conflict mid-week; relay leg spanning two days.",
    edges="workspace timezone vs hardcoded `parseCentralLocal` (verify `planner/page.tsx`!); multi-day loads crossing midnight & DST; unassigned loads (`DueNow`) without pickup time windows; empty miles shown between adjacent loads (must never draw straight-line deadhead estimates).",
    partners="none required directly; ELD available HOS hours where connected (`eld.ts`).",
    compliance="49 CFR Part 395 (HOS 11/14, 60/70, 34-hour restart as planning constraints — `[SOURCED]` only).",
    infra="planner query cost & N+1 checks at 500 drivers (`pageSize` pagination, shift & load overlap query).",
    roles="`accounting` excluded from rail (`lib/nav.ts:33`): check server `requirePage` on `/planner`; verify `AssignButton` is strictly gated behind `dispatch` (`CanGate` + server `assignOptionsAction`/`assignFromQueueAction`) so `viewer` and `driver_manager` see no dead buttons; terminal fence.",
    ux="check the known standing-rule violation documented in `no-left-edge-strips.md`: `.pl-load` chips in `src/app/(desk)/desk.css` use a 4px left-edge border strip!; 7-day grid horizontal fit at 1024/1440/1500/1700 (`check-layout.mjs`) in Night & Day; `LiveSearch` & `?start=` URL persistence; keyboard navigation across grid cells.",
)

mod(
    19,
    "Customers",
    "CU",
    ["/customers", "/customers/[id] (incl. /customers/new)", "GET /fmcsa/lookup", "/export/kpi-brokers"],
    "customers,customers/new,customers>table a[href^='/customers/']",
    [
        "src/app/(desk)/customers",
        "src/app/(desk)/fmcsa/lookup/route.ts",
        "src/components/desk/customer-form.tsx",
        "src/components/desk/customer-authority.tsx",
        "src/components/desk/carrier-status.tsx",
        "src/components/desk/kpi/parts.tsx",
        "src/server/tl/customers.ts",
        "src/server/tl/kpi.ts",
        "src/server/tl/budget.ts",
        "src/server/tl/answer-cache.ts",
        "src/server/fmcsa/lookup.ts",
        "src/server/partners/vetting.ts",
        "src/server/partners/adapters/highway.ts",
        "src/lib/customer.ts",
        "src/lib/customer-key.ts",
        "src/lib/customer-match.ts",
        "src/lib/customer-scorecard.ts",
        "src/lib/customer-pay.ts",
        "src/lib/carrier-status.ts",
        "src/lib/fmcsa.ts",
        "src/lib/name-match.ts",
        "src/lib/kpi-params.ts",
        "src/lib/kpi-periods.ts",
    ],
    actions=["saveCustomerAction", "vetCarrierAction", "checkCustomerAuthorityAction", "customerMergeOptionsAction", "mergeCustomerAction", "saveBackSolicitAction"],
    models=["Customer"],
    exports=["kpi-brokers"],
    tests=[
        "tests/customer.test.ts",
        "tests/customer-pay.test.ts",
        "tests/customer-wording.test.ts",
        "tests/fmcsa.test.ts",
        "tests/integration/tl-waveC3.integration.test.ts",
    ],
    phone=["supabase/functions/carrier-vet/index.ts"],
    memory=["dispatch-desk-status.md", "desk-uses-existing-keys.md", "spend-guardrails-status.md"],
    plans=["cheerful-dancing-ripple-of-af628a74-f443-4df8-bac4-57e24bff39ba.md"],
    docs=["PARTNER_INTEGRATION_SPEC.md", "DESIGN_BRIEF.md"],
    handoff=["Market.dc.html"],
    workflows="vet a new broker/shipper/direct customer via MC/DOT & Highway (`vetCarrierAction`), set payment terms and credit expectations, track slow payers and fall-throughs, open `/customers/[id]` scorecard, export `/export/kpi-brokers`.",
    chaos="broker authority revoked or bond cancelled mid-relationship; double brokering; customer renamed or merged when existing `Load` rows carry `brokerName` text vs `customerId`; two records for the same company; Highway/FMCSA outage during booking.",
    edges="name normalization & matching (case, punctuation, `LLC`/`Inc`, `customer-key.ts`, `customer-match.ts`); MC vs DOT lookup formats; customer pay terms vs load-level override; scorecard figures agreeing with Invoices days-to-pay and KPI dashboard.",
    partners="FMCSA QCMobile/SAFER (`/fmcsa/lookup`); Highway (`server/partners/adapters/highway.ts` sandbox vs live, `vetting.ts`); credit/onboarding sources (Ansonia, DAT CarrierWatch, RMIS — `[SOURCED]` only); factoring credit checks; `carrier-vet` Edge Function parity.",
    compliance="49 CFR Part 387 Subpart C (broker bond/trust 387.307 — `[SOURCED]` only); 49 CFR 371 (broker duties); FMCSA double-brokering & fraud guidance (fetch current `[SOURCED]`).",
    infra="FMCSA & Highway call caching/timeouts (`answer-cache.ts`, `ServiceUsage`); customer list query cost & scorecard aggregation over thousands of loads at 500 trucks; `/export/kpi-brokers` CSV safety.",
    roles="who may create/edit customer billing contact & pay terms (`dispatch` vs `billing_details` vs `admin`); `viewer` and `driver_manager` server checks on `/customers/[id]`, `/fmcsa/lookup`, `saveCustomerAction`, `vetCarrierAction`, and `/export/kpi-brokers`; terminal scope on scorecard loads.",
    ux="`customer-form.tsx` `useDraft` survival on `/customers/new` & edit; `customer-wording.test.ts` ('Customer' vs 'broker'); authority chips using dot+word (no left-edge strips); 1024/1440/1500/1700 table fit in Night & Day.",
)

mod(
    20,
    "Lanes",
    "LN",
    ["/lanes", "/lanes/detail", "/export/kpi-lanes"],
    "lanes,lanes>table a[href^='/lanes/detail']",
    [
        "src/app/(desk)/lanes",
        "src/components/desk/kpi/lanes.tsx",
        "src/components/desk/kpi/operations.tsx",
        "src/components/desk/kpi/parts.tsx",
        "src/server/tl/kpi.ts",
        "src/server/tl/history.ts",
        "src/server/tl/queries.ts",
        "src/lib/backhaul-detect.ts",
        "src/lib/kpi-params.ts",
        "src/lib/kpi-periods.ts",
        "src/lib/city-state.ts",
        "src/lib/thresholds.ts",
    ],
    actions=["setLaneTargetAction"],
    models=["LaneTarget"],
    exports=["kpi-lanes"],
    tests=[
        "tests/backhaul-detect.test.ts",
        "tests/tl-kpi.test.ts",
        "tests/kpi-lib.test.ts",
        "tests/integration/scope-kpi.integration.test.ts",
    ],
    memory=["desk-r2-r3-b4-b6-status.md"],
    docs=["DESIGN_BRIEF.md"],
    handoff=["Market.dc.html"],
    workflows="identify profitable vs losing lanes; inspect week-by-week trends (`LaneWeeksCard`) and drill into `/lanes/detail?lane=...`; spot backhaul candidates; set per-lane RPM targets (`setLaneTargetAction`); export `/export/kpi-lanes`.",
    chaos="lane with only 1 load skewing RPM averages; city spelling/punctuation variants splitting one metro lane into five rows; empty miles distorting lane profitability; period/terminal change showing stale `answer-cache`.",
    edges="city/state normalization (`city-state.ts`, metro/suburb grouping); missing or malformed `?lane=` parameter on `/lanes/detail`; period cut in workspace timezone; zero-mile or TONU loads on lane averages; `LaneTarget` saved in uppercase/whitespace variants.",
    partners="market rate benchmarks (DAT, Truckstop, Greenscreens — licensing/display constraints `[SOURCED]` only).",
    compliance="none specific beyond third-party market benchmark licensing terms if displayed.",
    infra="lane aggregation query count and in-memory sort/group cost over a full year of loads (~50k–100k rows at 500 trucks); `/export/kpi-lanes` CSV cap & formula injection.",
    roles="`accounting` excluded from rail (`lib/nav.ts:52`): check server `requirePage` on `/lanes` and `/lanes/detail`, `export/kpi-lanes`, and who may set `LaneTarget` (`setLaneTargetAction` — should `viewer` be refused?); terminal fence on lane stats and detail loads.",
    ux="`LaneScorecard` & `LaneWeeksCard` column sorting (`LANE_SORTERS`), pagination & 1024/1440/1500/1700 table fit; `useDraft` on lane target input; clickable rows opening load drawer from `/lanes/detail`; zero left-edge strips.",
)

mod(
    21,
    "Leak ledger",
    "LK",
    [
        "/leaks",
        "/leaks/intake",
        "/loads/import/weekly (imported history feeder)",
        "/export/leaks",
        "/export/leaks-weeks",
        "/export/leaks-items",
    ],
    "leaks,leaks/intake",
    [
        "src/app/(desk)/leaks",
        "src/app/(desk)/loads/import/weekly/page.tsx",
        "src/components/desk/leaks",
        "src/components/desk/tracker-import-panel.tsx",
        "src/components/desk/kpi/parts.tsx",
        "src/server/tl/leaks.ts",
        "src/server/tl/leak-intake.ts",
        "src/server/tl/tracker-import.ts",
        "src/server/tl/detention.ts",
        "src/server/tl/dwell.ts",
        "src/lib/leaks.ts",
        "src/lib/leak-intake.ts",
        "src/lib/tracker-import.ts",
        "src/lib/kpi-params.ts",
        "src/lib/kpi-periods.ts",
    ],
    actions=["saveLeakIntakeAction"],
    exports=["leaks", "leaks-weeks", "leaks-items"],
    tests=[
        "tests/leaks.test.ts",
        "tests/leaks-access.test.ts",
        "tests/leaks-partner.test.ts",
        "tests/leak-intake.test.ts",
        "tests/tracker-import.test.ts",
        "tests/integration/leaks.integration.test.ts",
        "tests/integration/leaks-partner.integration.test.ts",
        "tests/integration/tracker-import.integration.test.ts",
        "tests/perf/leaks.perf.test.ts",
    ],
    memory=["desk-leak-read-engine-status.md", "site-pivot-leak-read.md", "money-plan-status.md"],
    plans=["i-want-to-focus-federated-plum.md"],
    docs=["LEAK_LEDGER.md", "LEAK_AUDIT_2026-11.md", "MONEY_PLAN.md", "DESIGN_BRIEF.md"],
    handoff=["Money.dc.html"],
    workflows="quantify recoverable/leaked dollars across all 15 `LeakKey` lines (`billed_miss`, `choice`, `cost`, `money`, `lens`), configure carrier intake floor/detention terms (`/leaks/intake`), import TMS weekly history, drill into offending loads, export `/export/leaks*`.",
    chaos="same leak counted twice (`factoring_fees` vs `fee_short_pays`, `below_floor` lens vs `empty_miles`, `factor_chargebacks` lens); leak priced from corrected/voided data; imported TMS history with missing floors, missing detention terms, or negative/bad rows; `ifta_overpaid` calculated when a jurisdiction rate is still provisional or missing.",
    edges="strict separation between frozen-at-booking figures and `intake` figures (`INTAKE_FLOOR_TAG` / `INTAKE_TERMS_TAG`); unpriced items MUST be counted & explained, never fabricated; rounding to the cent across weekly buckets; periods in workspace timezone; terminal filtering (especially `ifta_overpaid` all-terminals only).",
    partners="TMS CSV/tracker imports (`load-import.ts`, `tracker-import.ts`); partner data feeding money leaks (`Invoice` factoring fees/chargebacks, `FuelTransaction` zero-discount rows, `IftaReturn` overpayments).",
    compliance="none specific; commercial integrity requirement that every figure shown in Leak Ledger and Leak Read reports is strictly auditable back to stored rows (site marketing claims rest on this math).",
    infra="computation & query cost across loads, stays, audits, fuel, invoices, and imported history at 500 trucks (`tests/perf/leaks.perf.test.ts`); `/export/leaks*` 25k cap & CSV formula safety.",
    roles="`admin` and `accounting` (`bill` capability): verify server enforcement on `/leaks`, `/leaks/intake`, `saveLeakIntakeAction`, and `/export/leaks*` (including `loads/import/weekly`); terminal fence on all leak lines.",
    ux="`intake-form.tsx` `useDraft` survival; clear visual separation between frozen vs intake lines and counted totals vs lens lines; drill-down links opening the load drawer; 1024/1440/1500/1700 layout in Night & Day.",
)

mod(
    22,
    "Why it moved",
    "WM",
    ["/kpi/moved"],
    "kpi/moved",
    [
        "src/app/(desk)/kpi/moved",
        "src/components/desk/moves/moves.tsx",
        "src/components/desk/moves/cash.tsx",
        "src/server/tl/moves.ts",
        "src/server/tl/cash.ts",
        "src/server/tl/kpi.ts",
        "src/server/tl/kpi-inputs.ts",
        "src/server/tl/answer-cache.ts",
        "src/lib/moves.ts",
        "src/lib/cash.ts",
        "src/lib/kpi-view.ts",
        "src/lib/kpi-periods.ts",
    ],
    tests=[
        "tests/moves.test.ts",
        "tests/cash.test.ts",
        "tests/cash-access.test.ts",
        "tests/integration/moves.integration.test.ts",
        "tests/integration/cash.integration.test.ts",
        "tests/integration/scope-kpi.integration.test.ts",
    ],
    memory=["desk-why-it-moved-status.md", "money-plan-status.md"],
    plans=["i-want-to-focus-federated-plum.md"],
    docs=["WHY_IT_MOVED.md", "MONEY_PLAN.md", "DESIGN_BRIEF.md"],
    handoff=["Kpi.dc.html"],
    workflows="explain why this week/period's margin AND cash moved versus the prior period, breaking down the exact seven bridge effects (`lib/moves.ts`) and customer/lane contributors (`DeskBridge`, `MoveList`, `CashMovesCard`).",
    chaos="period containing retroactive edits, voids, credit memos, or supplemental invoices after close; week with very few or zero loads; `withoutCosts` loads missing fuel/cost profiles.",
    edges="the seven effects MUST sum exactly to the period margin delta (zero residual drift); `MAX_AGO` (10) & `MOVE_ROWS` (25) bounds; `answer-cache.ts` invalidation after load/invoice/payment writes; workspace timezone week boundaries & DST.",
    partners="none directly; cash moves read `InvoicePayment` & `FactoringTerms` / factor receipts.",
    compliance="none specific.",
    infra="query cost & caching per period at 500 trucks (`getKpiRows`, `detentionOfLoad`, `supplementalDetentionByLoad`, `getCashMoves`).",
    roles="`admin` and `accounting` (`bill` capability): verify `requirePage(\"bill\")` on `/kpi/moved` and terminal scoping across `getMoves` and `getCashMoves`.",
    ux="`MovesHero`, `DeskBridge`, `CashMovesCard`, and folded `MovesHow` formula disclosure (`DESIGN_BRIEF.md` rule 5); Night & Day chart contrast; 1024/1440/1500/1700 layout fit; clickable lane/customer links.",
)

mod(
    23,
    "KPI dashboard",
    "KP",
    [
        "/kpi",
        "/kpi/report (printable management report)",
        "GET /kpi/choices",
        "/export/kpi-drivers",
        "/export/kpi-weeks",
        "/export/kpi-trucks",
        "/export/kpi-cash",
    ],
    "kpi,kpi/report",
    [
        "src/app/(desk)/kpi/page.tsx",
        "src/app/(desk)/kpi/report",
        "src/app/(desk)/kpi/choices",
        "src/components/desk/kpi",
        "src/server/tl/kpi.ts",
        "src/server/tl/kpi-extras.ts",
        "src/server/tl/kpi-choices.ts",
        "src/server/tl/kpi-inputs.ts",
        "src/server/tl/cash.ts",
        "src/server/tl/finished-totals.ts",
        "src/server/tl/answer-cache.ts",
        "src/server/tl/leaks.ts",
        "src/server/tl/tracker-import.ts",
        "src/server/tl/company.ts",
        "src/lib/kpi-extras.ts",
        "src/lib/kpi-params.ts",
        "src/lib/kpi-periods.ts",
        "src/lib/kpi-view.ts",
        "src/lib/cash.ts",
        "src/truelane/lib/analytics.ts",
    ],
    actions=["saveKpiNoteAction"],
    models=["KpiNote"],
    exports=["kpi-drivers", "kpi-weeks", "kpi-trucks", "kpi-cash"],
    tests=[
        "tests/tl-kpi.test.ts",
        "tests/kpi-lib.test.ts",
        "tests/kpi-extras.test.ts",
        "tests/kpi-quickwins.test.ts",
        "tests/cash.test.ts",
        "tests/cash-access.test.ts",
        "tests/integration/kpi-quickwins.integration.test.ts",
        "tests/integration/scope-kpi.integration.test.ts",
        "tests/integration/cash.integration.test.ts",
        "tests/integration/tl-wave3.integration.test.ts",
        "tests/integration/tl-waveE1c.integration.test.ts",
    ],
    phone=["lib/analytics.ts"],
    memory=[
        "dispatch-desk-status.md",
        "desk-why-it-moved-status.md",
        "money-plan-status.md",
        "desk-whereabouts-history-status.md",
    ],
    plans=["i-want-to-focus-federated-plum.md"],
    docs=["MONEY_PLAN.md", "DESIGN_BRIEF.md"],
    handoff=["Kpi.dc.html"],
    workflows="owner's Monday look across gross, margin, RPM, deadhead%, utilization, cash flow (`cash.tsx`), and driver/truck/lane/customer leaderboards; filtering via `/kpi/choices`; saving period annotations (`saveKpiNoteAction`); printing `/kpi/report`; exporting CSVs.",
    chaos="KPI gross/margin/cash figures disagreeing with `shell.ts` `finishedTotals`, Invoices, Settlements, Leak ledger, or phone `analytics.ts`; period containing voided invoices, credit memos, TONUs, or imported weekly tracker rows (`ImportedHistory`).",
    edges="one gross definition everywhere (`lib/load-gross.ts`); period cut in workspace timezone + DST; imported history kept strictly separate from desk loads; empty periods / zero miles division.",
    partners="none directly; phone `lib/analytics.ts` parity check.",
    compliance="none specific.",
    infra="KPI dashboard & `/kpi/choices` query count and memory usage over 50k–100k loads/year at 500 trucks; `answer-cache.ts` & `finished-totals.ts` invalidation; `/export/kpi-*` 25k caps & formula safety.",
    roles="everyone sees KPI dashboard in rail (`lib/nav.ts:68`): check what `viewer`, `dispatcher`, and `driver_manager` see on `/kpi`, `/kpi/report`, `/kpi/choices`, and exports (`/export/kpi-cash` requires `bill`, what about margin/revenue/driver pay on `kpi-drivers` & `kpi-trucks`?); who may call `saveKpiNoteAction`?; terminal fence.",
    ux="`ChartFrame` title/unit/caption/folded formula (`DESIGN_BRIEF.md` §4 & §8); Night & Day chart contrast; `DocHead` paper-white `/kpi/report` print fidelity; filter bar live URL state (`kpi-params.ts`); `useDraft` on `KpiNote` form; 1024/1440/1500/1700 layout.",
)

mod(
    24,
    "Data health",
    "DH",
    ["/data-health", "/data-health/report (Data readiness report)", "/export/data-health", "/export/data-health-checks"],
    "data-health,data-health/report",
    [
        "src/app/(desk)/data-health",
        "src/components/desk/data-health",
        "src/components/desk/kpi/print-button.tsx",
        "src/server/tl/data-health.ts",
        "src/server/tl/company.ts",
        "src/server/tl/answer-cache.ts",
        "src/lib/data-health.ts",
        "src/lib/money-integrity.ts",
        "src/lib/kpi-params.ts",
        "src/lib/kpi-periods.ts",
    ],
    exports=["data-health", "data-health-checks"],
    tests=[
        "tests/data-health.test.ts",
        "tests/data-health-access.test.ts",
        "tests/data-health-fuel.test.ts",
        "tests/money-integrity.test.ts",
        "tests/core-integrity.test.ts",
        "tests/integration/data-health.integration.test.ts",
        "tests/integration/data-health-fuel.integration.test.ts",
        "tests/integration/data-health-money.integration.test.ts",
    ],
    memory=["desk-r2-r3-b4-b6-status.md", "money-plan-status.md"],
    plans=["i-want-to-focus-federated-plum.md"],
    docs=["DATA_HEALTH.md", "MONEY_PLAN.md", "DESIGN_BRIEF.md"],
    handoff=["Money.dc.html"],
    workflows="inspect completeness checks (`LOAD_CHECKS`, `STOP_CHECK`, `TRUCK_CHECKS`, driver/trailer checks) and all 11 `MoneyCheckKey` cross-source checks (`invoice_lines_total`, `payments_over_total`, `load_projection`, `settled_load_voided`, `fuel_deducted_twice`, `fuel_voided_after_deduction`, `qbo_mismatch`, `factor_mismatch`, `payroll_run_stuck`, `escrow_due_back`, `phone_pay_not_delivered`), click through to fix broken records, print `/data-health/report`, export CSVs.",
    chaos="a check permanently red and ignored (false positive such as overpayment flagged on valid unapplied cash); a check falsely passing when data is missing ('not checked' must never pass); fuel voided after statement finalization; load deleted after settlement/invoice.",
    edges="every failing item has a direct fix path/link; row read caps and truncation disclosure; exact cent precision in `money-integrity.ts`; `qbo_mismatch` & `factor_mismatch` boundaries where external state is not mirrored locally.",
    partners="reads partner state from QuickBooks (`ExternalRef`), Factoring, Payroll (`NO_WORD_DAYS`), Fuel cards, and Phone bridge.",
    compliance="financial & operational record integrity (supporting 49 CFR 379 / IRS auditability).",
    infra="cost of running every completeness and cross-source integrity check on page load at 500 trucks (~100k invoices/loads); caching (`answer-cache.ts`) vs stale results after a user fixes a record; `/export/data-health*` cap.",
    roles="`admin` and `accounting` (`bill` capability): verify `requirePage(\"bill\")` on `/data-health` and `/data-health/report`, `guardRoute(\"bill\")` on `/export/data-health` & `/export/data-health-checks`, and terminal scoping across listed failing examples.",
    ux="`DocHead` paper-white `/data-health/report` print sheet fidelity; clear explanation (`why` + `EXAMPLES` + `gradeOf`) without walls of prose; clickable drill-down links; 1024/1440/1500/1700 fit in Night & Day.",
)

mod(
    25,
    "Partner issues",
    "PI",
    [
        "/partners/issues",
        "/partners/showcase",
        "GET /partners/status",
        "GET /partners/oauth/[provider]/callback",
        "POST /(public)/partners/cron",
        "POST /(public)/partners/webhook/[provider]/[token]",
    ],
    "partners/issues,partners/showcase",
    [
        "src/app/(desk)/partners",
        "src/app/(public)/partners/cron/route.ts",
        "src/app/(public)/partners/webhook/[provider]/[token]/route.ts",
        "src/components/desk/issues-board.tsx",
        "src/components/desk/partner-actions.tsx",
        "src/components/desk/integrations-panel.tsx",
        "src/components/desk/showcase-board.tsx",
        "src/server/partners/issues.ts",
        "src/server/partners/health.ts",
        "src/server/partners/sync.ts",
        "src/server/partners/call.ts",
        "src/server/partners/events.ts",
        "src/server/partners/gates.ts",
        "src/server/partners/not-implemented.ts",
        "src/server/partners/showcase.ts",
        "src/server/partners/connections.ts",
        "src/server/partners/credentials.ts",
        "src/server/partners/credentials-core.ts",
        "src/server/partners/oauth.ts",
        "src/server/partners/origin.ts",
        "src/server/partners/external-refs.ts",
        "src/server/partners/retention.ts",
        "src/server/partners/setup.ts",
        "src/server/partners/sync-policy.ts",
        "src/server/partners/test-event.ts",
        "src/server/partners/webhook.ts",
        "src/server/partners/webhook-core.ts",
        "src/server/partners/adapters/index.ts",
        "src/server/partners/adapters/types.ts",
        "src/server/partners/adapters/sandbox.ts",
        "src/server/partners/adapters/oauth-exchange.ts",
        "src/server/webhooks/deliver.ts",
        "src/server/webhooks/emit.ts",
        "src/server/webhooks/transport.ts",
        "src/lib/partner-gates.ts",
        "src/lib/partner-shelf.ts",
        "src/lib/connection.ts",
        "src/lib/oauth.ts",
        "src/lib/showcase.ts",
        "src/lib/secret-text.ts",
        "src/lib/webhook-events.ts",
        "src/lib/webhook-sign.ts",
        "src/lib/webhook-target.ts",
        "src/truelane/partners/contract.ts",
    ],
    actions=[
        "connectPartnerAction",
        "disconnectPartnerAction",
        "savePartnerKeysAction",
        "removePartnerKeysAction",
        "beginPartnerSignInAction",
        "signOutPartnerAction",
        "retryPartnerAction",
        "retryPartnerSyncAction",
        "resolvePartnerIssueAction",
        "replayPartnerEventAction",
        "retryWebhookDeliveryAction",
        "sendTestEventAction",
        "resetShowcaseAction",
        "runShowcaseStepAction",
    ],
    models=[
        "PartnerConnection",
        "PartnerCredential",
        "PartnerOAuthToken",
        "PartnerOAuthState",
        "PartnerEvent",
        "ExternalRef",
        "SyncCursor",
        "WebhookDelivery",
    ],
    tests=[
        "tests/partner-backbone.test.ts",
        "tests/partner-adapters.test.ts",
        "tests/partner-adapters-verticals.test.ts",
        "tests/partner-gates.test.ts",
        "tests/partner-screens.test.ts",
        "tests/partner-shelf.test.ts",
        "tests/partner-spec.test.ts",
        "tests/partners-cron-evidence.test.ts",
        "tests/connection.test.ts",
        "tests/oauth.test.ts",
        "tests/showcase.test.ts",
        "tests/webhooks.test.ts",
        "tests/phase6-ops.test.ts",
        "tests/integration/partner-backbone.integration.test.ts",
        "tests/integration/partner-issues.integration.test.ts",
        "tests/integration/partner-sandbox.integration.test.ts",
        "tests/integration/partner-sandbox-verticals.integration.test.ts",
        "tests/integration/partner-screens.integration.test.ts",
        "tests/integration/showcase.integration.test.ts",
        "tests/integration/webhooks.integration.test.ts",
        "tests/integration/phase6-ops.integration.test.ts",
        "tests/integration/tl-waveE4.integration.test.ts",
    ],
    phone=[
        "supabase/functions/_shared/partners/contract.ts",
        "supabase/functions/partner-webhook/index.ts",
        "supabase/functions/eld-sync/index.ts",
        "supabase/functions/factoring-submit/index.ts",
        "supabase/functions/fuel-card-sync/index.ts",
        "supabase/functions/ifta-calculate/index.ts",
        "supabase/functions/location-stream/index.ts",
        "supabase/functions/payroll-run/index.ts",
        "supabase/functions/carrier-vet/index.ts",
    ],
    memory=[
        "telematics-radar-status.md",
        "partner-clips-status.md",
        "spend-guardrails-status.md",
        "money-plan-status.md",
    ],
    plans=[
        "i-want-to-focus-federated-plum.md",
        "zany-noodling-puddle.md",
    ],
    docs=["PARTNER_BACKBONE.md", "PARTNER_INTEGRATION_SPEC.md", "MONEY_PLAN.md", "DESIGN_BRIEF.md"],
    handoff=["System.dc.html"],
    workflows="see every partner sync error, failed webhook delivery, dead-letter event, and expiring credential/OAuth token on `/partners/issues`; retry, replay, or resolve; run `/partners/showcase` in demo mode.",
    chaos="partner down for 24h; OAuth refresh token expired or revoked mid-sync; webhook replay causing double application (`partner_events` dedupe); `sandbox_` key leaked or tried in production (`keyMode` refusal); outbound webhook target down (auto-disable after 3 dead deliveries) or pointing at internal IP.",
    edges="idempotency keys & `PartnerEvent` dedupe; exponential backoff (`[5, 15, 60, 360]`); lease expiration (`LEASE_MS=120s`) when cron dies mid-delivery; OAuth state CSRF & origin spoofing (`origin.ts`); `secret-text.ts` redacting tokens from error messages.",
    partners="audit every entry in `SHIPPED` (`src/server/partners/adapters/index.ts`: `motive`, `triumphpay`, `wex`, `project44`, `highway`, `gusto`, `promiles`, `quickbooks`) — exact state of `sandbox` vs `live` (`NotLive` stubs vs real HTTP), plus `not-implemented.ts` shelf (`Samsara`, `AtoB`, `FourKites`, etc.) and Edge Function contracts (`TRUELANE/supabase/functions/_shared/partners/contract.ts`).",
    compliance="AES-256-GCM sealing & key rotation (`credentials.ts`, `resealCredentials`); timing-safe webhook HMAC verification (`webhook-core.ts`, `webhook-sign.ts`); SSRF validation (`webhook-target.ts`); partner data-processing terms (`[SOURCED]` only).",
    infra="`(public)/partners/cron/route.ts` sequential blast radius (one hung partner sync or payroll poll stalls `deliverDue`, `freezeRecentDeliveries`, `resealCredentials`, and purges); HTTP request timeouts in `call.ts` & `transport.ts`; webhook & event table growth/retention; missing `vercel.json` cron.",
    roles="`accounting` reads `/partners/issues` (`requirePage(\"bill\")`) while only `admin` acts (`retry*`, `resolve*`, `replay*`, `/partners/showcase`, `/partners/oauth/*/callback`); verify every action & `/partners/status` route; `/partners/showcase` blocked strictly when `showcaseAllowed()` is false.",
    ux="`issues-board.tsx` triage clarity & action feedback; `showcase-board.tsx` step-by-step runner; `useDraft` on any key/resolve forms; zero secrets ever rendered back in DOM (`secret-text.ts`); 1024/1440/1500/1700 layout in Night & Day.",
)

mod(
    26,
    "Audit log",
    "AU",
    ["/audit", "/export/audit"],
    "audit",
    [
        "src/app/(desk)/audit",
        "src/components/desk/audit-diff-button.tsx",
        "src/server/tl/audit.ts",
        "src/lib/audit-diff.ts",
        "src/lib/audit-range.ts",
    ],
    models=["AuditEvent"],
    exports=["audit"],
    tests=[
        "tests/audit-range.test.ts",
        "tests/integration/tl-audit.integration.test.ts",
        "tests/integration/scope-audit.integration.test.ts",
        "tests/integration/tl-waveC4.integration.test.ts",
    ],
    memory=["desk-audit-2026-11.md"],
    docs=["DESK_AUDIT_2026-11.md", "DESIGN_BRIEF.md"],
    handoff=["Audit.dc.html"],
    workflows="investigate who changed a load's rate, stop, assignment, invoice, settlement, or setting, when, and why; inspect before/after diffs (`audit-diff-button.tsx`); filter by group, actor, date range, and text; export `/export/audit`.",
    chaos="server action or route handler mutating money/compliance/settings with NO `AuditEvent` written (audit ALL 209 actions!); audit written outside the DB transaction so a rollback leaves a phantom log or a commit leaves no log; actor recorded as `'demo'` or system instead of real user.",
    edges="same-millisecond tie-break ordering (`createdAt desc, id asc`); date range filters across workspace timezones & DST (`audit-range.ts`); long/missing diff fields; deleted referenced load/driver/statement still displaying readable audit rows.",
    partners="none directly; cron/webhook/partner events recording system actors clearly.",
    compliance="49 CFR Part 379 Appendix A & IRS record retention for freight/settlement/tax/write-off changes (`[SOURCED]` only); immutability — verify no code path or DB role can `UPDATE` or `DELETE` `AuditEvent` rows (outside demo showcase workspace reset).",
    infra="table growth at 500 trucks (~millions of events/year); composite DB indexes on `(workspaceId, createdAt, id)` and entity/action filters; slow `contains` text search across JSON blobs; `/export/audit` 25k cap & CSV formula safety.",
    roles="everyone sees Audit log in the rail (`lib/nav.ts:74`): should `viewer`, `driver_manager`, or plain `dispatcher` see money diffs (driver pay, TIN changes, invoice write-offs, payroll/settlement diffs) or secrets?; terminal fence on `/audit` and `/export/audit`.",
    ux="diff modal focus trap & Escape (`kit/modal.tsx`); server-paged table MUST NOT be client-sortable (`DESIGN_BRIEF.md` §5); `LiveForm` + `DateInput` range filters in URL; 1024/1440/1500/1700 fit in Night & Day.",
)

mod(
    27,
    "Settings",
    "SE",
    [
        "/settings (tabs: company, plan, team, terminals, regions, integrations, accounting, display, rules)",
        "/settings/rules",
        "/settings/requests (platform admin)",
        "/ (splash/root), /sign-in, /sign-up, /sign-up/thanks, /enterprise, /enterprise/thanks, /no-workspace",
        "/auth/demo, /auth/enter, /auth/leave",
        "/export/[kind] (shared CSV export gateway)",
    ],
    "settings,settings?tab=integrations,settings?tab=team,settings/rules",
    [
        "src/app/(desk)/settings",
        "src/app/(desk)/export/[kind]/route.ts",
        "src/app/(desk)/layout.tsx",
        "src/app/(desk)/error.tsx",
        "src/app/(desk)/loading.tsx",
        "src/app/(desk)/not-found.tsx",
        "src/app/page.tsx",
        "src/app/layout.tsx",
        "src/app/error.tsx",
        "src/app/global-error.tsx",
        "src/app/not-found.tsx",
        "src/app/terminal.css",
        "src/app/globals.css",
        "src/app/legacy-flat.css",
        "src/app/(desk)/desk.css",
        "src/components/desk/cockpit.css",
        "src/app/(public)/layout.tsx",
        "src/app/(public)/actions.ts",
        "src/app/(public)/auth",
        "src/app/(public)/sign-in",
        "src/app/(public)/sign-up",
        "src/app/(public)/enterprise",
        "src/app/(public)/no-workspace",
        "src/middleware.ts",
        "src/components/desk/settings-tabs.tsx",
        "src/components/desk/team-card.tsx",
        "src/components/desk/terminals-card.tsx",
        "src/components/desk/regions-card.tsx",
        "src/components/desk/thresholds-form.tsx",
        "src/components/desk/api-keys-card.tsx",
        "src/components/desk/webhooks-card.tsx",
        "src/components/desk/money-moving-card.tsx",
        "src/components/desk/company-form.tsx",
        "src/components/desk/desk-shell.tsx",
        "src/components/desk/scope-menu.tsx",
        "src/components/desk/auth-sign-out.tsx",
        "src/components/desk/plan-limit.tsx",
        "src/components/desk/splash.tsx",
        "src/components/desk/public",
        "src/components/desk/accounting-accounts.tsx",
        "src/components/desk/escrow-rates.tsx",
        "src/components/desk/factoring-terms-form.tsx",
        "src/components/desk/integrations-panel.tsx",
        "src/components/desk/pay-items-form.tsx",
        "src/components/desk/signal-settings-form.tsx",
        "src/server/tl/workspace.ts",
        "src/server/tl/members.ts",
        "src/server/tl/company.ts",
        "src/server/tl/pay-settings.ts",
        "src/server/tl/zone-setting.ts",
        "src/server/tl/zone.ts",
        "src/server/tl/access.ts",
        "src/server/tl/identity.ts",
        "src/server/tl/session-token.ts",
        "src/server/tl/clerk.ts",
        "src/server/tl/shell.ts",
        "src/server/tl/scope.ts",
        "src/server/tl/regions.ts",
        "src/server/tl/terminal.ts",
        "src/server/tl/terminal-list.ts",
        "src/server/tl/terminal-sql.ts",
        "src/server/tl/terminals-in-use.ts",
        "src/server/tl/plan.ts",
        "src/server/tl/signup.ts",
        "src/server/tl/usage.ts",
        "src/server/tl/exports.ts",
        "src/server/api/keys.ts",
        "src/server/api/handler.ts",
        "src/server/api/reads.ts",
        "src/server/webhooks/endpoints.ts",
        "src/server/webhooks/deliver.ts",
        "src/lib/roles.ts",
        "src/lib/plans.ts",
        "src/lib/spend.ts",
        "src/lib/auth-route.ts",
        "src/lib/demo-session.ts",
        "src/lib/session-cookie.ts",
        "src/lib/scope.ts",
        "src/lib/terminal.ts",
        "src/lib/nav.ts",
        "src/lib/company.ts",
        "src/lib/api-keys.ts",
        "src/lib/signup.ts",
        "src/lib/appearance.ts",
        "src/lib/ui-zoom.ts",
        "src/lib/secret-text.ts",
    ],
    actions=[
        "addMemberAction",
        "setMemberRoleAction",
        "setMemberGrantsAction",
        "removeMemberAction",
        "setMemberScopeAction",
        "addTerminalAction",
        "renameTerminalAction",
        "archiveTerminalAction",
        "addRegionAction",
        "renameRegionAction",
        "archiveRegionAction",
        "setTerminalRegionAction",
        "saveCompanyAction",
        "saveTimezoneAction",
        "savePaySettingsAction",
        "saveLicenseNeedAction",
        "setAppearanceAction",
        "setMoneyMovingAction",
        "saveThresholdsAction",
        "createApiKeyAction",
        "revokeApiKeyAction",
        "createWebhookAction",
        "rotateWebhookSecretAction",
        "setWebhookActiveAction",
        "sendWebhookTestAction",
        "trucksStepAction",
        "submitRequestAction",
    ],
    models=[
        "Workspace",
        "Member",
        "MemberScope",
        "Terminal",
        "Region",
        "SignupRequest",
        "PartnerApiKey",
        "WebhookEndpoint",
        "ServiceUsage",
    ],
    tests=[
        "tests/roles.test.ts",
        "tests/demo-roles.test.ts",
        "tests/demo-login.test.ts",
        "tests/auth.test.ts",
        "tests/auth-guard.test.ts",
        "tests/workspace.test.ts",
        "tests/scope.test.ts",
        "tests/plans.test.ts",
        "tests/plan-guard.test.ts",
        "tests/api-keys.test.ts",
        "tests/api-tenancy.test.ts",
        "tests/webhooks.test.ts",
        "tests/spend.test.ts",
        "tests/signup.test.ts",
        "tests/site-pricing.test.ts",
        "tests/timezone.test.ts",
        "tests/appearance.test.ts",
        "tests/ui-zoom.test.ts",
        "tests/nav.test.ts",
        "tests/scale-pure.test.ts",
        "tests/environment-doc.test.ts",
        "tests/integration/auth.integration.test.ts",
        "tests/integration/scope.integration.test.ts",
        "tests/integration/scope-fences.integration.test.ts",
        "tests/integration/scope-shell.integration.test.ts",
        "tests/integration/plan-limits.integration.test.ts",
        "tests/integration/read-api.integration.test.ts",
        "tests/integration/usage.integration.test.ts",
        "tests/integration/timezone.integration.test.ts",
        "tests/integration/money-moving.integration.test.ts",
        "tests/integration/tl-waveE1.integration.test.ts",
        "tests/integration/tl-waveE1b.integration.test.ts",
    ],
    memory=[
        "desk-r2-r3-b4-b6-status.md",
        "spend-guardrails-status.md",
        "desk-frontend-reconciliation.md",
        "clerk-instance-check.md",
        "desk-uses-existing-keys.md",
        "terminal-redesign-status.md",
        "desk-ui-elevation-status.md",
    ],
    plans=[
        "propose-plan-and-if-quirky-hennessy-of-a11152d6-665e-439d-92e1-67faf4632a4f.md",
    ],
    docs=["AUTH.md", "SCOPE.md", "ENVIRONMENT.md", "DESIGN_BRIEF.md", "TERMINAL_MIGRATION.md"],
    handoff=["Settings.dc.html", "System.dc.html", "Desk.dc.html", "Public.dc.html", "States.dc.html"],
    workflows="invite/edit/remove members, set roles & `bill` grants, assign regions/terminals; manage terminals & regions; company details & timezone; pay defaults (`defaultPayArrangement`, `payMilesBasis`), factoring terms, accounting accounts, escrow rates, pay item defaults; thresholds & `/settings/rules`; API keys & outbound webhooks; `money-moving` switch; Clerk auth & self-serve `<50` / enterprise `>=50` signup + `/settings/requests`.",
    chaos="last admin demotes or removes themselves; removed member's active cookie/Clerk session or API key; terminal renamed or archived while loads/drivers/trucks/MemberScope reference it; workspace timezone changed on a live fleet; plan truck limit hit; signup spam on `/sign-up` & `/enterprise`.",
    edges="case-sensitivity of terminal names (`inScope` vs `terminalFilter` in `lib/scope.ts`); API key & webhook secrets shown ONCE only and never leaked in logs/audit; removing a region that holds terminals; `money-moving` toggle while payroll/factoring calls are in flight; `DESK_AUTH` vs `DEMO_LOGIN` env gating on `/auth/demo`.",
    partners="Clerk (`server/tl/clerk.ts`, auth/org terms `[SOURCED]` only); Stripe plans (`lib/plans.ts` if wired); Partner API keys (`/api/v1/*`) & outbound webhooks (`webhook-sign.ts`, `webhook-target.ts`).",
    compliance="least-privilege access control & immediate session revocation (`server/tl/access.ts`); secret storage & hashing (API keys, webhook secrets, OAuth/credential sealing); SSRF protection on webhook URLs; complete audit trail for all role/grant/key/webhook/money-switch changes.",
    infra="shell & settings queries run on EVERY desk page load (`getShellData()`, `checkAccess()`, workspace timezone); `ServiceUsage` metering overhead; `/sign-up` & `/enterprise` bot/rate limiting; `vercel.json` missing cron notice.",
    roles="who may view each of the 9 Settings tabs (every role sees Settings in the rail for Display/Appearance, check that admin-only forms & tabs like Team/Company/Integrations/API keys/Webhooks/MoneyMoving never render secrets or accept writes from non-admins); `isPlatformAdmin` (`DESK_ADMIN_EMAILS`) on `/settings/requests`; non-admin reaching `/settings/rules`.",
    ux="check `settings-tabs.tsx` keyboard shortcuts (comment says keys `1 to 6` while `settings/page.tsx` actually renders **9 tabs**!); `?tab=` & `#anchor` persistence across renders (`SettingsTabs` keeps all panels mounted — verify `useDraft` across every tab form); appearance/theme/density/zoom switching (Night/Day + `app` vs `cockpit`); `DeskShell` 1024/1440/1500/1700 layout; `Public` sign-in/sign-up/enterprise screens.",
)

# ------------------------------------------------------------------ validate & write
# Rate confirmations was folded into Quote on 2026-12-05 (number 3 is left unused so the other prompt files keep their names).
assert len(M) == 26, f"Expected 26 modules, got {len(M)}"

# Deduplicate check & lens check
REQ_LENSES = ("workflows", "chaos", "edges", "partners", "compliance", "infra", "roles", "ux")
for m in M:
    for k in ("routes", "files", "actions", "models", "exports", "tests", "phone", "memory", "plans", "docs", "handoff"):
        vals = m[k]
        if len(vals) != len(set(vals)):
            dupes = [v for v in set(vals) if vals.count(v) > 1]
            missing.append(f"DUPLICATE in module {m['n']} {k}: {dupes}")
    for lk in REQ_LENSES:
        if not m["lens"].get(lk, "").strip():
            missing.append(f"EMPTY LENS {lk} in module {m['n']}")

# Path existence checks
for x in GLOBAL_MEMORY:
    must(MEM / x)
for t in SHARED_GUARDRAIL_TESTS:
    must(WEB / t)
for m in M:
    for f in m["files"]:
        must(WEB / f)
    for t in m["tests"]:
        must(WEB / t)
    for x in m["memory"]:
        must(MEM / x)
    for x in m["plans"]:
        must(PLANS / x)
    for x in m["docs"]:
        must(DESK / "docs" / x)
    for x in m["handoff"]:
        must(DESK / "docs" / "design-handoff" / x)
    for p in m["phone"]:
        must(TL / p)

# Schema model coverage (80/80)
schema_txt = (DESK / "prisma" / "schema.prisma").read_text(encoding="utf-8")
all_models = set(re.findall(r"^model\s+(\w+)\s*\{", schema_txt, re.M))
cov_models = set()
for m in M:
    for mod_name in m["models"]:
        if mod_name not in all_models:
            missing.append(f"UNKNOWN MODEL {mod_name} in module {m['n']}")
        cov_models.add(mod_name)
uncovered_models = sorted(all_models - cov_models)
if uncovered_models:
    missing.append(f"UNCOVERED PRISMA MODELS ({len(uncovered_models)}): {uncovered_models}")

# Export kinds coverage (23/23)
exp_txt = (SRC / "server" / "tl" / "exports.ts").read_text(encoding="utf-8")
exp_block = re.search(r"export const EXPORT_KINDS\s*=\s*\[(.*?)\]\s*as const", exp_txt, re.S)
all_exports = set(re.findall(r'"([^"]+)"', exp_block.group(1))) if exp_block else set()
cov_exports = set()
for m in M:
    for ek in m["exports"]:
        if ek not in all_exports:
            missing.append(f"UNKNOWN EXPORT KIND {ek} in module {m['n']}")
        cov_exports.add(ek)
uncovered_exports = sorted(all_exports - cov_exports)
if uncovered_exports:
    missing.append(f"UNCOVERED EXPORT KINDS ({len(uncovered_exports)}): {uncovered_exports}")

# Server actions coverage (209/209)
all_actions = set()
for act_file in [SRC / "app" / "(desk)" / "actions.ts", SRC / "app" / "(public)" / "actions.ts"]:
    act_txt = act_file.read_text(encoding="utf-8")
    all_actions.update(re.findall(r"^export\s+(?:async\s+)?function\s+(\w+)", act_txt, re.M))
cov_actions = set()
for m in M:
    for a in m["actions"]:
        if a not in all_actions:
            missing.append(f"UNKNOWN SERVER ACTION {a} in module {m['n']}")
        cov_actions.add(a)
uncovered_actions = sorted(all_actions - cov_actions)
if uncovered_actions:
    missing.append(f"UNCOVERED SERVER ACTIONS ({len(uncovered_actions)}): {uncovered_actions}")

# App routes (every page.tsx and route.ts under src/app) coverage
all_routes = set()
for p in (SRC / "app").rglob("*.tsx"):
    if p.name in ("page.tsx", "layout.tsx", "error.tsx", "global-error.tsx", "loading.tsx", "not-found.tsx"):
        all_routes.add(p.relative_to(WEB).as_posix())
for p in (SRC / "app").rglob("route.ts"):
    all_routes.add(p.relative_to(WEB).as_posix())
cov_routes = set()
for m in M:
    for f in m["files"]:
        p = WEB / f
        if p.is_dir():
            for child in p.rglob("*"):
                if child.is_file():
                    rel = child.relative_to(WEB).as_posix()
                    if rel in all_routes:
                        cov_routes.add(rel)
        elif f in all_routes:
            cov_routes.add(f)
uncovered_routes = sorted(all_routes - cov_routes)
if uncovered_routes:
    missing.append(f"UNCOVERED APP ROUTES/BOUNDARIES ({len(uncovered_routes)}): {uncovered_routes}")

# Partner & notify adapters coverage
all_adapters = set()
for folder in [SRC / "server" / "partners" / "adapters", SRC / "server" / "notify" / "adapters"]:
    for p in folder.glob("*.ts"):
        all_adapters.add(p.relative_to(WEB).as_posix())
cov_adapters = set()
for m in M:
    for f in m["files"]:
        if f in all_adapters:
            cov_adapters.add(f)
uncovered_adapters = sorted(all_adapters - cov_adapters)
if uncovered_adapters:
    missing.append(f"UNCOVERED ADAPTERS ({len(uncovered_adapters)}): {uncovered_adapters}")

# Phone bridge migrations coverage (17/17)
all_bridge_migs = {p.relative_to(TL).as_posix() for p in (TL / "supabase" / "migrations").glob("*_bridge_*.sql")}
cov_bridge_migs = set()
for m in M:
    for p in m["phone"]:
        if p in all_bridge_migs:
            cov_bridge_migs.add(p)
uncovered_bridge = sorted(all_bridge_migs - cov_bridge_migs)
if uncovered_bridge:
    missing.append(f"UNCOVERED PHONE BRIDGE MIGRATIONS ({len(uncovered_bridge)}): {uncovered_bridge}")

# Facts the prompts state as true are checked against the code, so a prompt never asserts something that has since changed.
# Every `path:line` (or `path:a-b`) cited anywhere in the template or the module data needs an anchor here: text that must sit in that range.
LINE_ANCHORS = {
    "src/server/tl/access.ts:22-27": "grants: []",
    "src/lib/demo-session.ts:22-28": "DEMO_USERS",
    "lib/nav.ts:32": 'label: "Messages"',
    "lib/nav.ts:33": 'label: "Planner"',
    "lib/nav.ts:43": 'label: "Radar map"',
    "lib/nav.ts:45": 'label: "Trailers"',
    "lib/nav.ts:52": 'label: "Lanes"',
    "lib/nav.ts:62": 'label: "Fuel"',
    "lib/nav.ts:68": 'label: "KPI dashboard"',
    "lib/nav.ts:74": 'label: "Audit log"',
}
REF_RE = re.compile(r"((?:src/)?[A-Za-z0-9_./()\[\]-]+\.(?:ts|tsx|mjs|sql|prisma)):(\d+)(?:-(\d+))?")
cited = set()
for text in [COMMON_TOP, LENSES, COMMON_BOTTOM] + [repr(m) for m in M]:
    for r in REF_RE.finditer(text):
        cited.add(r.group(0))
for ref in sorted(cited):
    if ref not in LINE_ANCHORS:
        missing.append(f"LINE REFERENCE WITHOUT AN ANCHOR: {ref} (add the text it must point at to LINE_ANCHORS)")
for ref, needle in LINE_ANCHORS.items():
    path, rng = ref.rsplit(":", 1)
    a, _, b = rng.partition("-")
    f = SRC / path.removeprefix("src/")
    if not f.exists():
        missing.append(f"LINE REFERENCE TO A MISSING FILE: {ref}")
        continue
    lines = f.read_text(encoding="utf-8").splitlines()
    window = "\n".join(lines[int(a) - 1:int(b or a)])
    if needle not in window:
        missing.append(f"STALE LINE REFERENCE: {ref} no longer holds {needle!r}; fix the line numbers in the prompt text")
# "vercel.json has NO crons" is stated as fact in several prompts.
_vercel = (DESK / "vercel.json").read_text(encoding="utf-8")
if '"crons"' in _vercel:
    missing.append("vercel.json now has crons: the prompts' statement that it has none is false; reword those lines")
# The layout command wraps --only in double quotes, so a slug must not contain one.
for m in M:
    if '"' in m.get("layout_slugs", ""):
        missing.append(f"LAYOUT SLUGS WITH A DOUBLE QUOTE in {m['name']}: breaks the quoted --only value")

if missing:
    print("VALIDATION FAILED:")
    print("\n".join("  - " + x for x in missing))
    sys.exit(1)

OUT.mkdir(parents=True, exist_ok=True)
for m in M:
    fname = f"{m['n']:02d}_{re.sub(r'[^a-z0-9]+', '_', m['name'].lower()).strip('_')}.md"
    scope = [f"MODULE UNDER REVIEW: {m['name']} ({m['code']})", ""]
    scope.append("==========================================================================================================")
    scope.append("SCOPE (verified to exist on 2026-12-05; starting points — follow every import and caller)")
    scope.append("==========================================================================================================")
    scope.append("Routes: " + "; ".join(m["routes"]))
    scope.append("Layout check slugs (scripts/check-layout.mjs --base http://localhost:3104 --only ...): " + m["layout_slugs"])
    scope.append("Files to start from (paths from dispatch-desk/apps/web):")
    scope += [f"  - {f}" for f in m["files"]]
    scope.append("Owned server actions (src/app/(desk)/actions.ts & (public)/actions.ts): " + (", ".join(m["actions"]) or "none (read/display module; verify no unguarded writes)"))
    scope.append("Owned Prisma models (dispatch-desk/prisma/schema.prisma): " + (", ".join(m["models"]) or "reads shared models only (confirm in schema.prisma)"))
    if m["exports"]:
        scope.append("CSV exports (/export/<kind> via src/app/(desk)/export/[kind]/route.ts & src/server/tl/exports.ts): " + ", ".join(m["exports"]))
    scope.append("Tests for this module (verified paths from dispatch-desk/apps/web):")
    scope += [f"  - {t}" for t in m["tests"]]
    scope.append("Repo-wide guardrail tests to keep green (from dispatch-desk/apps/web):")
    scope += [f"  - {t}" for t in SHARED_GUARDRAIL_TESTS]
    if m["phone"]:
        scope.append("Phone (TrueLane) touchpoints (paths from TRUELANE/):")
        scope += [f"  - {p}" for p in m["phone"]]
    scope.append("Memory notes for this module (leads, re-check every claim): " + (", ".join(m["memory"]) or "none"))
    if m["plans"]:
        scope.append("Earlier review / plan files (re-check each item: fixed, open, or wrong):")
        scope += [f"  - {PLANS / x}" for x in m["plans"]]
    if m["docs"]:
        scope.append("Desk docs (dispatch-desk/docs): " + ", ".join(m["docs"]))
    if m["handoff"]:
        scope.append("Design handoff specs (dispatch-desk/docs/design-handoff): " + ", ".join(m["handoff"]))
    scope.append("")

    body = COMMON_TOP.format(
        desk=DESK,
        tl=TL,
        mem=MEM,
        globalmem=", ".join(GLOBAL_MEMORY),
        layout_slugs=m["layout_slugs"],
    )
    body += LENSES.format(**m["lens"])
    body += COMMON_BOTTOM.format(tl=TL)
    out_text = "\n".join(scope) + "\n" + body
    leftover = re.findall(r"\{(?:desk|tl|mem|globalmem|layout_slugs|workflows|chaos|edges|partners|compliance|infra|roles|ux)\}", out_text)
    if leftover:
        raise ValueError(f"Unexpanded placeholder(s) in {fname}: {leftover}")
    (OUT / fname).write_text(out_text, encoding="utf-8", newline="\n")
    print(
        f"{fname:28s} | files={len(m['files']):2d} actions={len(m['actions']):2d} "
        f"models={len(m['models']):2d} exports={len(m['exports']):1d} tests={len(m['tests']):2d} phone={len(m['phone']):2d}"
    )

print(
    f"\nCOVERAGE CHECK PASSED: {len(cov_routes)}/{len(all_routes)} app routes/boundaries, "
    f"{len(cov_models)}/{len(all_models)} models, {len(cov_exports)}/{len(all_exports)} exports, "
    f"{len(cov_actions)}/{len(all_actions)} actions, {len(cov_bridge_migs)}/{len(all_bridge_migs)} bridge migrations, "
    f"{len(cov_adapters)}/{len(all_adapters)} adapters."
)
