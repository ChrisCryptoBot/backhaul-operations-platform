import { cookies } from "next/headers";
import Link from "next/link";
import React from "react";
import { PayItemsForm } from "@/components/desk/pay-items-form";
import { COVER_KINDS, coversText, coversWords, parseCovers } from "@/lib/pay-items";
import { payItemRates } from "@/server/tl/pay-items";
import { saveInvoiceSettingsAction, saveLicenseNeedAction, savePaySettingsAction, saveTimezoneAction, setAppearanceAction } from "../actions";
import { LICENSE_NEED_LABEL, LICENSE_NEEDS } from "@/lib/clearance";
import { fleetLicenseNeed } from "@/server/tl/license-need";
import { getInvoiceSettings } from "@/server/tl/invoice-settings";
import { PAY_ARRANGEMENTS, PAY_ARRANGEMENT_LABEL, PAY_MILES_BASES, PAY_MILES_BASIS_LABEL } from "@/lib/pay-arrangement";
import { workspacePaySettings } from "@/server/tl/dispatch";
import { EscrowRates } from "@/components/desk/escrow-rates";
import { listEscrowRates } from "@/server/tl/escrow-interest";
import { Card, PageHead } from "@/components/desk/ui";
import { SleepNowButton } from "@/components/desk/splash";
import { ThresholdsForm } from "@/components/desk/thresholds-form";
import { BackSolicitForm } from "@/components/desk/back-solicit-form";
import { backSolicitMonths } from "@/server/tl/back-solicit";
import { SignalSettingsForm } from "@/components/desk/signal-settings-form";
import { getSignalSettings } from "@/server/tl/signals";
import { NotifySettingsForm } from "@/components/desk/notify-settings";
import { noticePerson, notifySettings } from "@/server/tl/notices";
import { DEVICE_COOKIE, pushKeys } from "@/lib/push";
import { pushDevices } from "@/server/tl/push-devices";
import { channelWords, configuredChannels } from "@/server/notify";
import {
  MAX_SLEEP_MINUTES,
  SLEEP_COOKIE,
  SLEEP_PRESETS,
  asSleepMinutes,
  sleepBlurb,
  sleepPresetLabel
} from "@/lib/appearance";
import { THRESHOLD_FIELDS, type Thresholds } from "@/lib/thresholds";
import { getDeskKpi } from "@/server/tl/kpi";
import { getStoredThresholds } from "@/server/tl/thresholds";
import { CompanyForm } from "@/components/desk/company-form";
import { toCompanyValues } from "@/lib/company";
import { getCompany } from "@/server/tl/company";
import { IftaIdForm } from "@/components/desk/ifta-id-form";
import { toIftaIdValues } from "@/lib/ifta-id";
import { getIftaId } from "@/server/partners/ifta-id";
import { planSummary } from "@/server/tl/plan";
import { partnerStatus } from "@/server/partners/connections";
import { IntegrationsPanel } from "@/components/desk/integrations-panel";
import { allCredentialStatus, credentialsAvailable } from "@/server/partners/credentials";
import { sandboxAllowed } from "@/server/partners/adapters/sandbox";
import { webhookPaths } from "@/server/partners/connections";
import { headers } from "next/headers";
import { currentAllowed } from "@/server/tl/scope";
import { dateTime } from "@/lib/desk-format";
import { PLANS, priceText } from "@/lib/plans";
import { TeamCard } from "@/components/desk/team-card";
import { RoleNotifyCard } from "@/components/desk/role-notify-card";
import { roleNotifySettings } from "@/server/tl/notify-roles";
import { FactoringTermsForm } from "@/components/desk/factoring-terms-form";
import { getFactoringTerms, termsForm } from "@/server/partners/factoring-terms";
import { TerminalsCard } from "@/components/desk/terminals-card";
import { RegionsCard } from "@/components/desk/regions-card";
import { regionRows } from "@/server/tl/regions";
import { terminalRows } from "@/server/tl/terminal-list";
import { isPlatformAdmin, requirePage } from "@/server/tl/access";
import { listMembers } from "@/server/tl/members";
import { can } from "@/lib/roles";
import { CARRIER_ZONES, clockName } from "@/lib/tz";
import { workspaceTimezone } from "@/server/tl/zone";
import { SettingsTabs, type SettingsTab } from "@/components/desk/settings-tabs";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { OAUTH_PROVIDERS } from "@/lib/oauth";
import { oauthStatus } from "@/server/partners/oauth";
import { providerName } from "@/server/partners/call";
import { ACCOUNT_KEYS } from "@/lib/accounting-map";
import { accountMapOf } from "@/server/partners/accounting";
import { AccountingAccountsForm, AccountingSync, JournalExport } from "@/components/desk/accounting-accounts";
import { readCursor } from "@/server/partners/external-refs";
import type { OAuthView } from "@/components/desk/integrations-panel";
import { MoneyMovingCard } from "@/components/desk/money-moving-card";
import { checkFeature, moneyMovingState } from "@/server/partners/gates";
import { ApiKeysCard } from "@/components/desk/api-keys-card";
import { listApiKeys } from "@/server/api/keys";
import { WebhooksCard } from "@/components/desk/webhooks-card";
import { listWebhooks } from "@/server/webhooks/endpoints";

export const metadata = { title: "Settings · TrueLane" };

/** Settings: appearance (idle sleep mode; the desk has one look) and the thresholds the desk judges by. Appearance buttons save straight away. */
export default async function SettingsPage({ searchParams }: { searchParams?: { tab?: string; signin?: string; result?: string; why?: string } }) {
  const jar = cookies();
  const sleepMinutes = asSleepMinutes(jar.get(SLEEP_COOKIE)?.value);
  const isCustomSleep = !(SLEEP_PRESETS as readonly number[]).includes(sleepMinutes);
  const me = await requirePage("read");
  // The company, the plan, the team, the integrations, the clock and the thresholds are the admin's: everyone else sees how the desk looks for them and the alert rules, and the actions behind the rest refuse them as well.
  const admin = can(me.role, me.grants, "admin");
  // The journal and the QuickBooks sync are the whole company's books: for someone who works every terminal (Invoices review 1.8).
  const ledgerLimited = (await currentAllowed()) != null;
  const zone = await workspaceTimezone(currentWorkspaceId());
  const paySettings = await workspacePaySettings(currentWorkspaceId());
  const invoiceSettings = await getInvoiceSettings(currentWorkspaceId());
  const fleetNeed = await fleetLicenseNeed(currentWorkspaceId());
  const covers = parseCovers(paySettings.percentCovers);
  const [keyStatus, hooks, factoringTerms] = await Promise.all([allCredentialStatus(), webhookPaths(), getFactoringTerms()]);
  const host = headers().get("x-forwarded-host") ?? headers().get("host") ?? "";
  const integrationsOrigin = host ? `${headers().get("x-forwarded-proto") ?? "https"}://${host}` : "";
  const [row, kpi, company, plan, partners, members] = await Promise.all([getStoredThresholds(), getDeskKpi({ period: "4w", compare: false }), getCompany(), planSummary(), partnerStatus(), listMembers()]);
  const signalSettings = await getSignalSettings();
  // How the person themselves is told: everyone has this tab, and only what is theirs to hear is on it.
  const notifyPerson = await noticePerson();
  const notify = notifyPerson ? await notifySettings(notifyPerson) : null;
  // Pop-ups with the desk closed (Alerts review Phase 7): the server's public key, and the browsers this person has it on for.
  const closedDesk = { publicKey: pushKeys(process.env)?.publicKey ?? null, devices: notifyPerson ? await pushDevices(notifyPerson, cookies().get(DEVICE_COOKIE)?.value ?? null) : [] };
  const moneyMoving = admin ? await moneyMovingState(currentWorkspaceId()) : null;
  // What each role is told: the admin's (Alerts review Phase 4).
  const roleNotify = admin ? await roleNotifySettings() : null;
  // The read API's keys are the admin's: nobody else is shown that they exist.
  const apiKeys = admin ? await listApiKeys(currentWorkspaceId()) : null;
  const readApi = admin ? await checkFeature("read_api", currentWorkspaceId()) : null;
  const webhooks = admin ? await listWebhooks(currentWorkspaceId()) : null;
  const outbound = admin ? await checkFeature("outbound_webhooks", currentWorkspaceId()) : null;
  // Companies signed in to by OAuth (QuickBooks): where each sign-in stands, never a token. And the fleet's accounting accounts (rules D and E).
  // Read for every viewer: the sign-in view carries no token, and the accounts are names, so a billing user checking the journal sees the accounts as they are, not as blanks.
  const oauthViews = new Map<string, OAuthView>();
  for (const provider of Object.keys(OAUTH_PROVIDERS)) {
    const st = await oauthStatus(provider);
    oauthViews.set(provider, { signedIn: st.signedIn, expired: st.status === "expired", accountId: st.accountId, renewsUntil: st.refreshExpiresAt ? dateTime(st.refreshExpiresAt) : null, connectedBy: st.connectedBy });
  }
  const accounts = await accountMapOf();
  const qboSync = await readCursor("quickbooks", "changes");
  const accountRows = ACCOUNT_KEYS.map((k) => {
    const m = accounts[k.key] ?? null;
    return { key: k.key, account: m && !m.fallback ? m.account : "", number: m && !m.fallback ? (m.number ?? "") : "", fallback: k.fallback };
  });
  const signin = searchParams?.signin && OAUTH_PROVIDERS[searchParams.signin] ? { name: providerName(searchParams.signin), ok: searchParams.result === "ok", why: searchParams.why ? searchParams.why.slice(0, 200) : null } : null;
  const terminals = admin ? await terminalRows() : [];
  const regionData = admin ? await regionRows() : { regions: [], unassigned: [] };
  const seats = plan.units.find((u) => u.kind === "member")!;
  const stored = Object.fromEntries(THRESHOLD_FIELDS.map((f) => [f.key, row[f.key] ?? null])) as Record<keyof Thresholds, number | null>;

  // The IFTA license and base jurisdiction sit with the company's details: the admin's (IFTA review Q5).
  const iftaId = await getIftaId();
  const companyTab = (
    <>
      <Card title="Company" className="tl-card">
        <p className="tl-note" style={{ marginBottom: 14, maxWidth: "72ch" }}>
          Printed at the top of every invoice and driver statement, with where a customer should send the payment. Only the name is required; a sheet prints just what is filled in.
        </p>
        <CompanyForm stored={toCompanyValues(company)} />
      </Card>
      <Card title="IFTA" className="tl-card">
        <p className="tl-note" style={{ marginBottom: 14, maxWidth: "72ch" }}>
          The fuel-tax license, printed on every row of the IFTA Return CSV. Both are optional.
        </p>
        <IftaIdForm stored={toIftaIdValues(iftaId)} />
      </Card>
    </>
  );
  const terminalsTab = (
    <>
      <Card title="Terminals" className="tl-card">
        <TerminalsCard rows={terminals} canEdit={admin} regions={regionData.regions.map((r) => ({ id: r.id, name: r.name }))} />
      </Card>
    </>
  );
  const regionsTab = (
    <>
      <Card title="Regions" className="tl-card">
        <RegionsCard regions={regionData.regions} unassigned={regionData.unassigned} canEdit={admin} />
      </Card>
    </>
  );
  const planTab = (
    <>
      <div id="plan">
      <Card title="Plan" className="tl-card">
        <p style={{ margin: "0 0 6px" }}>
          <b>{plan.label}</b> · {plan.price} · {plan.trucks} {plan.trucks === 1 ? "truck" : "trucks"} in service · <b>{plan.monthly} a month</b> <span className="tl-sub">({plan.parts})</span>
        </p>
        <p className="tl-note" style={{ marginBottom: 10, maxWidth: "72ch" }}>
          {plan.chosen ? `This fleet is on the ${plan.label} plan.` : `No plan is set for this fleet, so it is held to the ${plan.label} plan.`} A plan holds its trucks and twice as many drivers and trailers; the desk stops at a limit and says which plan comes next. Talk to a person to change the plan. Nothing is charged by the desk yet.
        </p>
        <table className="tl-table" aria-label="What this plan holds">
          <tbody>
            {plan.units.map((u) => (
              <tr key={u.kind} aria-current={u.full ? "true" : undefined}>
                <td><b>{u.word.charAt(0).toUpperCase() + u.word.slice(1)}</b></td>
                <td>{u.used} of {u.limit ?? "no automatic limit"} in service</td>
                <td style={{ width: "40%" }}>
                  {u.limit != null ? (
                    <div role="img" aria-label={`${u.used} of ${u.limit} ${u.word}`} style={{ height: 8, background: "color-mix(in srgb, currentColor 14%, transparent)" }}>
                      <div style={{ height: "100%", width: `${Math.min(100, (u.used / u.limit) * 100)}%`, background: u.full ? "var(--neg, #c24d4d)" : "var(--accent, #e8a020)" }} />
                    </div>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p style={{ margin: "14px 0 6px" }}><b>The plans</b></p>
        <table className="tl-table" aria-label="Plans">
          <tbody>
            {PLANS.map((p) => (
              <tr key={p.key} aria-current={p.key === plan.key ? "true" : undefined}>
                <td><b>{p.label}</b></td>
                <td>{p.max == null ? `${p.min} trucks and up` : `${p.min} to ${p.max} trucks`}</td>
                <td>{priceText(p.key)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      </div>
    </>
  );
  const teamTab = (
    <>
      <Card title="Team" className="tl-card">
        <TeamCard rows={members.map((m) => ({ id: m.id, email: m.email, name: m.name, role: m.role, grants: m.grants, signedIn: m.signedIn, you: m.email === me.email, scope: m.scope }))} regions={regionData.regions.map((r) => ({ id: r.id, name: r.name }))} terminals={terminals.map((t) => t.name)} canEdit={can(me.role, me.grants, "admin")} seats={{ used: seats.used, limit: seats.limit }} />
      </Card>
      {roleNotify ? (
        <Card title="What each role is told" className="tl-card">
          <RoleNotifyCard settings={roleNotify} />
        </Card>
      ) : null}
    </>
  );
  // The accounts and the journal: the admin sets the accounts (under Integrations); the billing office reads them and downloads the journal (its own tab when it is not an admin).
  const accountingCards = (
    <>
      <Card title="Accounting accounts" className="tl-card">
        <p className="tl-note acct-intro">
          Where each kind of money is booked in this fleet&apos;s books: every invoice line to an income account, and the expenses and balance accounts the journal and the QuickBooks sync use. A
          blank box uses the default shown in it. Pay for 1099 owner-operators is booked as a bill to the driver; a W-2 company driver&apos;s pay is booked by payroll, never here.
        </p>
        <AccountingAccountsForm rows={accountRows} canEdit={can(me.role, me.grants, "admin")} />
      </Card>
      <Card title="Sync with QuickBooks Online" className="tl-card">
        <AccountingSync signedIn={oauthViews.get("quickbooks")?.signedIn ?? false} canSync={can(me.role, me.grants, "bill")} limited={ledgerLimited} lastSync={qboSync.lastOkAt ? dateTime(qboSync.lastOkAt) : null} />
      </Card>
      <Card title="Journal for another accounting system" className="tl-card">
        <p className="tl-note acct-intro">
          A double-entry journal of invoices, payments, credit memos, factoring (advances, fees, reserve, chargebacks), 1099 statements and fuel card purchases, for any accounting system that is not
          QuickBooks. Every entry balances, and what customers owe adds up to the invoice records.
        </p>
        <JournalExport canExport={can(me.role, me.grants, "bill")} limited={ledgerLimited} />
      </Card>
    </>
  );
  const integrationsTab = (
    <>
      <Card title="Integrations" className="tl-card">
        <p className="tl-note" style={{ marginBottom: 14, maxWidth: "72ch" }}>
          Companies TrueLane can work with for the freight, trucks, fuel, insurance and pay of this fleet. Each takes this fleet&apos;s own keys (kept sealed on the server; only the last four characters are ever shown) or the server&apos;s. Nothing is sent to a company that is not connected.
          {credentialsAvailable() ? "" : " This server cannot keep a fleet's own keys yet: whoever runs it needs to set a credential key."}
        </p>
        <IntegrationsPanel
          canKeep={credentialsAvailable() && can(me.role, me.grants, "admin")}
          sandboxOn={sandboxAllowed()}
          whyNot={credentialsAvailable() ? "An admin sets the keys." : "This server cannot keep a fleet's own keys yet. Whoever runs it sets the credential key first."}
          origin={integrationsOrigin}
          items={partners.map((r) => ({
            capability: r.capability,
            label: r.label,
            provider: r.provider,
            name: r.name,
            configured: r.configured,
            status: r.status,
            lastError: r.lastError,
            failures: r.failures,
            lastSyncedAt: r.lastSyncedAt ? dateTime(r.lastSyncedAt) : null,
            rhythm: r.rhythm,
            overdue: r.overdue,
            sandbox: r.sandbox,
            fields: keyStatus.get(r.provider) ?? [],
            webhookPath: hooks.get(`${r.capability}:${r.provider}`) ?? null,
            oauth: oauthViews.get(r.provider) ?? null
          }))}
          signedInResult={signin}
        />
        {sandboxAllowed() && admin ? (
          <p className="tl-sub sc-link">
            <Link href="/partners/showcase">Partner showcase</Link>: one load through every simulator, a signed webhook and the read API, in a fleet of its own. <Link href="/partners/issues">Partner issues</Link>
          </p>
        ) : null}
      </Card>
      <Card title="Factoring terms" className="tl-card">
        <p className="tl-note" style={{ marginBottom: 14, maxWidth: "72ch" }}>
          If this fleet factors its invoices, say here where a factored invoice must be paid and what the factor charges. The invoice PDF then carries the factor&apos;s notice of assignment and remit-to, and
          TrueLane works out the advance, the fee and the reserve when the factor funds an invoice.
        </p>
        <FactoringTermsForm initial={termsForm(factoringTerms)} canEdit={can(me.role, me.grants, "admin")} />
      </Card>
      {moneyMoving ? (
        <Card title="Money moving through companies" className="tl-card">
          <MoneyMovingCard view={{ counsel: moneyMoving.counsel, live: moneyMoving.live, by: moneyMoving.by, at: moneyMoving.at ? dateTime(moneyMoving.at) : null, reason: moneyMoving.reason }} canEdit={admin} />
        </Card>
      ) : null}
      {apiKeys ? (
        <Card title="Read API keys" className="tl-card">
          <ApiKeysCard
            rows={apiKeys.map((k) => ({ id: k.id, label: k.label, masked: k.masked, scopes: k.scopes, createdBy: k.createdBy, createdAt: dateTime(k.createdAt), lastUsedAt: k.lastUsedAt ? dateTime(k.lastUsedAt) : null, revokedAt: k.revokedAt ? dateTime(k.revokedAt) : null, revokedBy: k.revokedBy }))}
            canEdit={admin}
            planRefusal={readApi && !readApi.ok ? readApi.error : null}
            origin={integrationsOrigin}
          />
        </Card>
      ) : null}
      {webhooks ? (
        <Card title="Outbound webhooks" className="tl-card">
          <WebhooksCard
            endpoints={webhooks.endpoints.map((e) => ({ ...e, disabledAt: e.disabledAt ? dateTime(e.disabledAt) : null, createdAt: dateTime(e.createdAt) }))}
            deliveries={webhooks.deliveries.map((d) => ({ ...d, createdAt: dateTime(d.createdAt), sentAt: d.sentAt ? dateTime(d.sentAt) : null, nextAttemptAt: dateTime(d.nextAttemptAt) }))}
            canEdit={admin}
            planRefusal={outbound && !outbound.ok ? outbound.error : null}
            keyMissing={!credentialsAvailable()}
          />
        </Card>
      ) : null}
      {accountingCards}
    </>
  );
  const displayTab = (
    <>
      <Card title="Appearance" className="tl-card">
        <div className="st-row">
          <span className="th-label" id="st-sleep">Sleep mode</span>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <form action={setAppearanceAction} className="t-seg" role="group" aria-labelledby="st-sleep">
              {SLEEP_PRESETS.map((m) => (
                <button key={m} type="submit" name="sleep" value={String(m)} aria-pressed={sleepMinutes === m}>
                  {sleepPresetLabel(m)}
                </button>
              ))}
            </form>
            <form action={setAppearanceAction} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <label className="tl-field" style={{ flexDirection: "row", alignItems: "center", gap: 6, margin: 0 }}>
                <input
                  type="number"
                  name="sleep"
                  min={1}
                  max={MAX_SLEEP_MINUTES}
                  defaultValue={sleepMinutes > 0 ? sleepMinutes : 15}
                  aria-label="Custom sleep timeout in minutes"
                  style={{ width: 68, minHeight: 34, fontVariantNumeric: "tabular-nums" }}
                />
                <span>min</span>
              </label>
              <button type="submit" className="tl-btn sm" aria-pressed={isCustomSleep ? "true" : undefined}>
                Set
              </button>
            </form>
            <SleepNowButton />
          </div>
          <span className="tl-sub">{sleepBlurb(sleepMinutes)}</span>
        </div>
      </Card>
      {admin ? (
        <>
      <Card title="Time zone" className="tl-card">
        <p className="tl-note" style={{ marginBottom: 14, maxWidth: "72ch" }}>
          The carrier&apos;s own clock. It decides where a billing day ends, how an invoice ages, which week a driver&apos;s statement covers and what &ldquo;this month&rdquo; means, and every time on the desk is
          shown on it. A stop keeps its own clock: an appointment at a dock in another zone is shown where the dock is, with your time beside it.
        </p>
        <div className="st-row">
          <span className="th-label" id="st-zone">Your clock</span>
          {can(me.role, me.grants, "admin") ? (
            <form action={saveTimezoneAction} className="t-seg" role="group" aria-labelledby="st-zone">
              {CARRIER_ZONES.map((z) => (
                <button key={z.id} type="submit" name="timezone" value={z.id} aria-pressed={zone === z.id} title={z.name}>
                  {z.abbr}
                </button>
              ))}
            </form>
          ) : (
            <span>{CARRIER_ZONES.find((z) => z.id === zone)?.name ?? zone}</span>
          )}
          <span className="tl-sub">{clockName(zone)}. {can(me.role, me.grants, "admin") ? "Saves straight away." : "An admin can change it."}</span>
        </div>
      </Card>
        </>
      ) : null}
    </>
  );
  const rulesTab = (
    <>
      {admin ? (
        <>
      <Card title="Driver pay defaults" className="tl-card">
        <p className="tl-note" style={{ marginBottom: 14, maxWidth: "72ch" }}>
          Each driver&apos;s pay arrangement drives which options and estimates appear across the desk. Set the workspace default here (individual drivers can override on Drivers), and pick whether per-mile driver pay reads logged/ELD miles or billable loaded miles.
        </p>
        <div className="st-row">
          <span className="th-label" id="st-pay-arr">Default arrangement</span>
          <form action={savePaySettingsAction} className="t-seg" role="group" aria-labelledby="st-pay-arr">
            {PAY_ARRANGEMENTS.map((arr) => (
              <button key={arr} type="submit" name="defaultPayArrangement" value={arr} aria-pressed={paySettings.defaultPayArrangement === arr}>
                {PAY_ARRANGEMENT_LABEL[arr]}
              </button>
            ))}
          </form>
          <span className="tl-sub">{PAY_ARRANGEMENT_LABEL[paySettings.defaultPayArrangement]} by default when a driver has no override.</span>
        </div>
        <div className="st-row">
          <span className="th-label" id="st-pay-mi">Per-mile basis</span>
          <form action={savePaySettingsAction} className="t-seg" role="group" aria-labelledby="st-pay-mi">
            {PAY_MILES_BASES.map((b) => (
              <button key={b} type="submit" name="payMilesBasis" value={b} aria-pressed={paySettings.payMilesBasis === b}>
                {b === "logged" ? "Logged / ELD miles" : "Billable miles"}
              </button>
            ))}
          </form>
          <span className="tl-sub">{PAY_MILES_BASIS_LABEL[paySettings.payMilesBasis]}.</span>
        </div>
        <div className="st-row">
          <span className="th-label" id="st-pay-pct">A percent also covers</span>
          <form action={savePaySettingsAction} className="t-seg" role="group" aria-labelledby="st-pay-pct">
            {COVER_KINDS.map((c) => (
              <button key={c.key} type="submit" name="percentCovers" value={coversText(covers.includes(c.key) ? covers.filter((k) => k !== c.key) : [...covers, c.key])} aria-pressed={covers.includes(c.key)}>
                {c.label}
              </button>
            ))}
          </form>
          <span className="tl-sub">A driver paid a percent gets it of {coversWords(covers)}, as billed. A driver&apos;s own agreement, or one load on a statement, can differ.</span>
        </div>
        <div className="st-row">
          <span className="th-label" id="st-pay-pod">Hold pay until the POD is in</span>
          <form action={savePaySettingsAction} className="t-seg" role="group" aria-labelledby="st-pay-pod">
            {(["off", "on"] as const).map((v) => (
              <button key={v} type="submit" name="podHold" value={v} aria-pressed={paySettings.podHold === (v === "on")}>
                {v === "on" ? "On" : "Off"}
              </button>
            ))}
          </form>
          <span className="tl-sub">{paySettings.podHold ? "A contractor's load delivered with no proof of delivery stays off their statement until one is added or someone overrides it." : "A load delivered with no proof of delivery is paid, with a caution on the statement."}</span>
        </div>
      </Card>
      <Card title="Driver papers" className="tl-card">
        <div className="st-row">
          <span className="th-label" id="st-license-need">Papers needed</span>
          <form action={saveLicenseNeedAction} className="t-seg" role="group" aria-labelledby="st-license-need">
            {LICENSE_NEEDS.map((n) => (
              <button key={n} type="submit" name="defaultLicenseNeed" value={n} aria-pressed={fleetNeed === n}>
                {n === "cdl" ? "CDL and medical card" : n === "medical" ? "Medical card only" : "Neither"}
              </button>
            ))}
          </form>
          <span className="tl-sub">
            A driver needs {LICENSE_NEED_LABEL[fleetNeed].toLowerCase()} on file to take a load, unless their own setting on Drivers says otherwise. A typed date that has lapsed always blocks.
          </span>
        </div>
      </Card>
      <Card title="Invoicing" className="tl-card">
        <div className="st-row">
          <span className="th-label" id="st-inv-pod">Invoice only with the POD</span>
          <form action={saveInvoiceSettingsAction} className="t-seg" role="group" aria-labelledby="st-inv-pod">
            {(["off", "on"] as const).map((v) => (
              <button key={v} type="submit" name="podToInvoice" value={v} aria-pressed={invoiceSettings.podToInvoice === (v === "on")}>
                {v === "on" ? "On" : "Off"}
              </button>
            ))}
          </form>
          <span className="tl-sub">
            {invoiceSettings.podToInvoice
              ? "A delivered load with no proof of delivery is not invoiced until one is added, or someone invoices it without the POD and says why (kept in the audit log). A TONU never needs one."
              : "A load with no proof of delivery can be invoiced, with a caution. Many customers and factors hold payment until they have it."}
          </span>
        </div>
      </Card>
      <Card title="Pay for extras" className="tl-card">
        <p className="tl-note st-ded-note">
          What drivers are paid for detention, layover, an extra stop and a tarp. Statements suggest them from what a load&apos;s stops recorded; nothing is paid until someone adds it. Zero means never suggested.
        </p>
        <PayItemsForm rates={await payItemRates(currentWorkspaceId())} />
      </Card>
      <Card title="Escrow interest" className="tl-card">
        <p className="tl-note st-ded-note">
          Escrow held for a leased owner-operator earns interest at least every quarter (49 CFR 376.12(k)(5)). Enter each quarter&apos;s rate: at least the 91-day Treasury bill yield on the quarter&apos;s first day. It is paid on the driver&apos;s next statement after the quarter ends, on the average balance held.
        </p>
        <EscrowRates rows={await listEscrowRates(currentWorkspaceId())} />
      </Card>
      <Card title="Thresholds" className="tl-card">
        <p className="tl-note" style={{ marginBottom: 14, maxWidth: "72ch" }}>
          The lines the dashboard, the alerts, the invoices and the verdict card judge by. They are shared by everyone using this desk, and each change is recorded in the audit log.
        </p>
        <ThresholdsForm stored={stored} fleetEmptyShare={kpi.current.emptyShare} />
      </Card>
      <Card title="Working direct with a shipper" className="tl-card">
        <p className="tl-note" style={{ marginBottom: 14, maxWidth: "72ch" }}>
          When the desk adds or books a shipper or direct customer, it says so if you hauled for that place through another customer within these months, so you check that agreement first. A reminder, never a block.
        </p>
        <BackSolicitForm stored={await backSolicitMonths(currentWorkspaceId())} />
      </Card>
      <Card title="Signals" className="tl-card">
        <p className="tl-note" style={{ marginBottom: 14, maxWidth: "72ch" }}>
          Which alerts the desk tells people about, and when the weekly report goes. The signals list keeps every alert either way.
        </p>
        <SignalSettingsForm current={signalSettings} channels={channelWords(configuredChannels().map((c) => c.name))} />
      </Card>
        </>
      ) : null}
      <Card title="Alert rules" className="tl-card">
        <p className="tl-note u-mb10">What raises a block, warn or info alert on a load, with the timings above.</p>
        <Link href="/settings/rules" className="tl-btn">See the rules</Link>
      </Card>
      {isPlatformAdmin(me) ? (
        <Card title="Sign-up requests" className="tl-card">
          <p className="tl-note u-mb10">Who has asked for an account, and which large fleets are waiting for a person to set them up.</p>
          <Link href="/settings/requests" className="tl-btn">See the requests</Link>
        </Card>
      ) : null}
    </>
  );
  // The same tabs the load drawer has. The company, the plan, the team and the integrations are the admin's, so everyone else is not even shown them.
  const tabs: SettingsTab[] = [
    ...(admin ? [{ key: "company", label: "Company", panel: companyTab }, { key: "plan", label: "Plan", panel: planTab }, { key: "team", label: "Team", panel: teamTab }, { key: "terminals", label: "Terminals", panel: terminalsTab }, { key: "regions", label: "Regions", panel: regionsTab }, { key: "integrations", label: "Integrations", panel: integrationsTab }] : []),
    ...(!admin && can(me.role, me.grants, "bill") ? [{ key: "accounting", label: "Accounting", panel: accountingCards }] : []),
    ...(notify ? [{ key: "notifications", label: "Notifications", panel: <NotifySettingsForm settings={notify} closed={closedDesk} /> }] : []),
    { key: "display", label: "Display", panel: displayTab },
    { key: "rules", label: "Rules", panel: rulesTab }
  ];

  return (
    <>
      <PageHead title="Settings" sub={admin ? "Your company on the paperwork, how the desk looks, and the numbers it judges by." : "How the desk looks for you, and what raises an alert."} />
      {admin ? null : (
        <p className="tl-note" role="note" style={{ marginBottom: 14 }}>
          The company, the plan, the team, the integrations, the clock and the thresholds are changed by an admin.
        </p>
      )}
      <SettingsTabs tabs={tabs} initial={searchParams?.tab} anchors={{ plan: "plan", "team-card": "team" }} />
    </>
  );
}
