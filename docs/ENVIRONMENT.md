# Environment variables

Every variable the desk reads, in one place. **Names only: no value is written here, in the repo or in a log.** Set them in the host's environment (Vercel project settings, or the shell for local work); `apps/web/.env.local` is for a developer's machine and is never committed. `tests/environment-doc.test.ts` fails if the source reads a variable this page does not name, so a new one cannot go undocumented.

Legend: **Required** = the desk does not work without it. **Secret** = never printed, logged, sent to a browser or stored in the database. "Off" means the feature is dark until it is set.

## Core
| Name | Required | Secret | What it does |
|---|---|---|---|
| `DATABASE_URL` | yes | yes | The Postgres connection (Prisma). One database for the whole desk; every row carries its workspace. |
| `NODE_ENV` | set by the host | no | `production` makes cookies `secure` and ignores the development workspace cookie. |
| `NEXT_DIST_DIR` | no | no | A production build can go to its own folder (for example `.next-prod`) so a check never disturbs the dev server. |

## Sign-in and tenancy
| Name | Required | Secret | What it does |
|---|---|---|---|
| `DESK_AUTH` | no | no | `on` turns real sign-in on (Clerk). Anything else is the demo desk, which has its own one-button demo sign-in. |
| `DESK_SESSION_SECRET` | with `DESK_AUTH=on` | yes | Signs the desk's session cookie; 32 characters or more. Without it sign-in answers 503. |
| `CLERK_PUBLISHABLE_KEY` / `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | with `DESK_AUTH=on` | no | The Clerk instance the desk signs people in with (the public key is allowed in the browser). |
| `CLERK_SECRET_KEY` | with `DESK_AUTH=on` | yes | Read by the Clerk SDK itself, not by desk code. Listed because sign-in does not work without it. |
| `DESK_ADMIN_EMAILS` | no | no | Comma-separated emails of platform admins (people who see every fleet's sign-up requests). Not a role on any desk. |
| `DESK_WORKSPACE_COOKIE` | no | no | `on` lets a development cookie pick the workspace. Ignored in production and when sign-in is on. |
| `DEMO_LOGIN` | no | no | `off` turns the demo sign-in door off (the desk is then open when sign-in is off, as it was). Never read when `DESK_AUTH=on`. The demo door has a button for each way of using the desk (admin, dispatcher, billing, viewer): each makes a cookie naming that person, the demo desk holds them to the real role matrix, and each lands where that job starts (`/loads`, `/dispatch`, `/invoices`, `/loads`). Settings shows the company, plan, team and integrations tabs only to the admin. |

## Outside services the desk calls (each is off until its key is set)
| Name | Required | Secret | What it does |
|---|---|---|---|
| `ANTHROPIC_API_KEY` | for the rate-confirmation reader | yes | Reads a rate confirmation into a draft a person checks. Metered per plan per day. |
| `MAPBOX_ACCESS_TOKEN` | for address search and miles | yes | Suggestions, geocoding and routes, server side only. |
| `EIA_API_KEY` | for live diesel prices | yes | Weekly regional fuel price. |
| `FMCSA_WEBKEY` | for authority lookups | yes | Carrier and broker authority by MC or DOT. |
| `DESK_SERVICES_OFF` | no | no | The kill switch: `mapbox_geocode,anthropic_desk` (or `all`) switches those services off whatever the keys say. |
| `DESK_SPEND_METER` | no | no | `off` turns the spend ledger off (unit tests, which have no database). |
| `DESK_UPLOAD_DIR` | no | no | Where attachments are kept on disk when `DESK_FILE_STORE` is `disk` and the host has a writable folder for them. |
| `DESK_FILE_STORE` | no | no | `supabase` stores load documents, message attachments and driver receipts in a private Supabase Storage bucket; `disk` (the default) stores them in `.uploads/messages`. |
| `DESK_FILES_SUPABASE_URL` | with `DESK_FILE_STORE=supabase` | no | The Supabase project URL (`https://...`) hosting the private files bucket. Separate from `BRIDGE_SUPABASE_URL`. |
| `DESK_FILES_SUPABASE_SERVICE_KEY` | with `DESK_FILE_STORE=supabase` | yes | Service-role key for reading, writing and removing objects in the private files bucket. Separate from `BRIDGE_SUPABASE_SERVICE_KEY`. |
| `DESK_FILES_SUPABASE_BUCKET` | no | no | Private Storage bucket name when `DESK_FILE_STORE=supabase` (defaults to `desk-files`). |

## The driver link (docs/DRIVER_LINK_DESIGN.md; dark until all three are set)
| Name | Required | Secret | What it does |
|---|---|---|---|
| `BRIDGE_SUPABASE_URL` | for the link | no | The Supabase project the bridge table lives in (`https://...`). |
| `BRIDGE_SUPABASE_SERVICE_KEY` | for the link | yes | The service key the desk writes the bridge table with. Read at the moment of each call. |
| `BRIDGE_CRON_SECRET` | for the link | yes | The secret the schedule sends to `/bridge/cron`: as the `x-bridge-cron` header on a `POST`, or as `Authorization: Bearer <secret>` on a `GET`. Without it the route answers 404. |

A fleet is switched on by setting its Clerk Organization id on the workspace (`workspaces.bridge_org_id`) and each driver's phone account (`drivers.phone_user_id`); neither is an environment variable.

**What calls `/bridge/cron` every minute.** Either works; use one.

- **Supabase pg_cron** (any plan): a job that runs `net.http_post` to `https://<desk>/bridge/cron` every minute with the header `x-bridge-cron: <BRIDGE_CRON_SECRET>`.
- **Vercel cron**: Vercel calls with `GET` and sends the project's `CRON_SECRET` as `Authorization: Bearer <CRON_SECRET>`, so set `CRON_SECRET` to the same value as `BRIDGE_CRON_SECRET` and add `{ "path": "/bridge/cron", "schedule": "* * * * *" }` under `crons` in `vercel.json`. A schedule every minute needs a paid Vercel plan (a Hobby deploy with it fails), which is why the repo's `vercel.json` does not carry it.

Without a schedule the Dispatch queue still looks on the link itself while it is open, and says "The driver link has not run" once something has waited more than five minutes.

## The partner backbone (docs/PARTNER_BACKBONE.md)
| Name | Required | Secret | What it does |
|---|---|---|---|
| `DESK_CREDENTIAL_KEY` | to let a fleet keep its own keys | yes | 32 random bytes in base64. Seals each fleet's partner keys (AES-256-GCM) before they are stored; the database alone opens nothing. Without it, a fleet cannot save keys and Settings says so. Losing it loses the stored keys (they must be pasted again). |
| `DESK_CREDENTIAL_KEY_PREVIOUS` | only while rotating | yes | The old `DESK_CREDENTIAL_KEY`, kept for as long as some fleet's keys are still sealed under it. To rotate: set the new key as `DESK_CREDENTIAL_KEY` and the old one here; keys sealed under the old one still read, and the schedule re-seals them under the new one (its answer says how many: `resealed`, and `unreadable` for rows neither key opens). Remove this when `resealed` is 0 on a run. |
| `DESK_PARTNER_SANDBOX` | no | no | `on` lets the built-in partner simulator run on a desk that has sign-in on. The simulator answers realistic ELD and factoring payloads from inside the desk (no network) for a company key that starts with `sandbox_`. It is always on for the demo desk (sign-in off) and off for a real desk unless this is set, so a real fleet cannot be handed invented hours or positions by typing a word into a box. |
| `MONEY_MOVING_COUNSEL_APPROVED` | before any live money-moving call | no | `yes` records that counsel signed off this deployment for sending money through a real company (selling an invoice to a factor, sending a pay run to payroll). Without it every such live call is refused before it reaches the company, and no fleet can switch money moving on; with it, each fleet's admin still has to switch it on in Settings, Integrations, with a reason (audited). The simulator (a `sandbox_` key on the demo desk) and reading from a company never need it (docs/MONEY_PLAN.md Gap 14). |
| `PARTNER_CRON_SECRET` | for the schedule | yes | The secret the schedule sends (header `x-partner-cron`) to `POST /partners/cron`, which reads the connections that run on a clock (ELD hours, carrier checks), re-seals keys after a rotation, and removes webhook events older than 90 days. Without it the route answers 404. |

## Signals and notifications (docs/SIGNALS.md; each channel is off until everything it needs is set, and none is ever set from a form)
| Name | Required | Secret | What it does |
|---|---|---|---|
| `SIGNALS_CRON_SECRET` | for the schedule | yes | The secret the schedule sends (header `x-signals-cron`) to `POST /signals/cron`, which keeps every desk's signals up to date, tells people about what is due, and sends the weekly report when its hour has come. Without it the route answers 404. n8n's Schedule trigger is the clock. |
| `NOTIFY_WEBHOOK_URL` | for the webhook channel | yes | Where the desk posts each notice as signed JSON: an n8n Webhook trigger, or any receiver. `https` only (plain `http` only to this machine on the demo desk). Never typed into the desk. |
| `NOTIFY_WEBHOOK_SECRET` | with `NOTIFY_WEBHOOK_URL` | yes | Signs each post: header `x-desk-signature` is `v1=` and the HMAC-SHA256, in hex, of `<x-desk-timestamp>.<body>` with this secret. The receiver checks it. |
| `NOTIFY_DESK_URL` | no | no | The desk's own address (`https://...`) for the links inside messages. Left out, the address the cron call came in on is used. |
| `RESEND_API_KEY` | for email | yes | Email through Resend. Dark until this, `NOTIFY_FROM_EMAIL` and `NOTIFY_TO_EMAIL` are all set. |
| `NOTIFY_FROM_EMAIL` | for email | no | The sender address Resend sends from (a domain verified on Resend). |
| `NOTIFY_TO_EMAIL` | for email | no | Who the email goes to: one address or several, separated by commas. |
| `INVOICE_FROM_EMAIL` | for invoice email | no | The address invoices are emailed from (a domain verified on Resend), bare or as `Name <address>`. With `RESEND_API_KEY` it turns on Email invoice on the invoice sheet (Invoices review 2.3); replies go to the company email on Settings. Unset: the sheet offers the PDF and the person's own email instead. `NOTIFY_TO_EMAIL` plays no part. Capped by `resend_invoice` in `lib/spend.ts`; `DESK_SERVICES_OFF=resend_invoice` switches it off. |
| `PUSH_VAPID_PUBLIC_KEY` | for pop-ups with the desk closed | no | The public half of the desk's own key pair for browser pop-ups (Alerts review Phase 7). Make the pair once with `npx web-push generate-vapid-keys` and keep it: a new pair turns every browser off until its person turns it on again. The feature is off, and Settings says so, until all three are set. |
| `PUSH_VAPID_PRIVATE_KEY` | for pop-ups with the desk closed | yes | The private half. It signs what the desk sends to the browsers' push services (Google, Mozilla, Microsoft, Apple); nothing else. |
| `PUSH_VAPID_SUBJECT` | for pop-ups with the desk closed | no | How a push service would reach whoever runs the desk: `mailto:` and an address, or an `https` page. The services see it. |
| `SLACK_WEBHOOK_URL` | for Slack without n8n | yes | A Slack incoming webhook (`https://hooks.slack.com/...`, no other host is accepted). |

## Partner companies (docs/platform/PARTNER_API_READINESS.md; each is off until its keys are set and a fleet connects it)
| Name | Secret | Company and use |
|---|---|---|
| `TRIUMPHPAY_API_KEY`, `TRIUMPHPAY_WEBHOOK_SECRET` | yes | Factoring |
| `MOTIVE_API_KEY`, `MOTIVE_WEBHOOK_SECRET` | yes | ELD and hours |
| `SAMSARA_API_KEY`, `SAMSARA_WEBHOOK_SECRET` | yes | ELD and hours |
| `ATOB_API_KEY`, `ATOB_WEBHOOK_SECRET` | yes | Fuel cards |
| `WEX_API_KEY`, `WEX_WEBHOOK_SECRET` | yes | Fuel cards |
| `PROJECT44_CLIENT_ID`, `PROJECT44_CLIENT_SECRET`, `PROJECT44_WEBHOOK_SECRET` | yes | Load tracking |
| `FOURKITES_API_KEY`, `FOURKITES_WEBHOOK_SECRET` | yes | Load tracking |
| `HIGHWAY_API_KEY`, `HIGHWAY_WEBHOOK_SECRET` | yes | Carrier vetting |
| `GUSTO_CLIENT_ID`, `GUSTO_CLIENT_SECRET`, `GUSTO_WEBHOOK_SECRET` | yes | Payroll |
| `PROMILES_API_KEY`, `PROMILES_WEBHOOK_SECRET` | yes | Fuel tax (IFTA) |
| `QUICKBOOKS_CLIENT_ID`, `QUICKBOOKS_CLIENT_SECRET`, `QUICKBOOKS_WEBHOOK_SECRET` | yes | Accounting (QuickBooks Online): the app's OAuth client and Intuit's webhook verifier token |

These are the server's own keys, used when a fleet has not saved its own. A fleet's own account with a company is kept sealed per workspace (Settings, Integrations) and wins over these.

## Tests and scripts only
| Name | What it does |
|---|---|
| `RUN_DB_INTEGRATION` | `true` runs the database tests (they write to the demo database and put everything back). |
| `RUN_SCALE` | `true` runs the scale budget tests against `demo_scale`. |
| `TRUELANE_ROOT` | Where the phone app's checkout is, for `scripts/vendor-truelane.mjs`. |
| `DRIVERS`, `TRUCKS`, `TRAILERS`, `LOADS` | How many rows `scripts/seed-scale.ts` makes. |

## Not environment variables (they live in the database, set in Settings)
The fleet's time zone (`workspaces.timezone`; Settings, Time zone), plan, company details, thresholds, bridge organisation and each driver's phone account. The browser also holds three display cookies (`desk-theme`, `desk-density`, `desk-tz`) which are preferences, never credentials.
