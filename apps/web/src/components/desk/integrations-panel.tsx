"use client";

import { useRouter } from "next/navigation";
import React from "react";
import Link from "next/link";
import { beginPartnerSignInAction, connectPartnerAction, disconnectPartnerAction, signOutPartnerAction, importEldFleetAction, removePartnerKeysAction, retryPartnerAction, savePartnerKeysAction, sendTestEventAction } from "@/app/(desk)/actions";
import { tried } from "./kit/tried";
import { useToast } from "./kit/toast";

export type KeyField = { name: string; set: boolean; hint: string | null; from: "fleet" | "server" | null };
export type IntegrationItem = {
  capability: string;
  label: string;
  provider: string;
  name: string;
  /** Every key the company needs is set (the fleet's own, or the server's). */
  configured: boolean;
  /** pending | connected | error | revoked, or none. */
  status: string;
  lastError: string | null;
  failures: number;
  lastSyncedAt: string | null;
  /** How this kind of company reaches the desk, in a sentence. */
  rhythm: string;
  /** Read on a clock, and has not answered for longer than that rhythm allows. */
  overdue: boolean;
  /** The keys are test keys: calls go to the built-in simulator and nothing leaves the desk. */
  sandbox: boolean;
  fields: KeyField[];
  /** Where the company posts its events for this fleet, once connected. */
  webhookPath: string | null;
  /** For a company that connects by signing in (QuickBooks): where the sign-in stands. Never a token. Null for a company that takes keys. */
  oauth: OAuthView | null;
};

export type OAuthView = { signedIn: boolean; expired: boolean; accountId: string | null; renewsUntil: string | null; connectedBy: string | null };

const WHY: Record<string, string> = { upstream_error: "The company did not answer." };

function stateOf(r: IntegrationItem): { word: string; tone: "ok" | "warn" | "bad" | undefined } {
  if (r.oauth?.expired) return { word: "Sign in again", tone: "bad" };
  if (r.oauth?.signedIn && r.status === "connected") return { word: "Signed in", tone: "ok" };
  // Signed in, but its calls are failing: that is the company or the network, not the sign-in.
  if (r.status === "error") return { word: "Needs attention", tone: "bad" };
  if (r.oauth && r.status !== "connected") return r.configured ? { word: "Ready to sign in", tone: "warn" } : { word: "Keys needed", tone: undefined };
  if (r.status === "connected") return { word: "Connected", tone: "ok" };
  if (r.status === "error") return { word: "Needs attention", tone: "bad" };
  if (r.status === "revoked") return { word: "Disconnected", tone: undefined };
  return r.configured ? { word: "Ready to connect", tone: "warn" } : { word: "Keys needed", tone: undefined };
}

/**
 * Settings, Integrations: for each company, where it stands (keys needed, ready, connected, needs attention), the fleet's own keys (sealed on the server; only the last four characters ever come back),
 * the address the company posts its events to, and the buttons that move it. Secrets are typed here and sent once: they are never kept in the browser (no draft, no storage), and the
 * boxes are emptied the moment they are saved. The live link to a company is its own piece of work: a connected company says so honestly until its link is switched on.
 */
export function IntegrationsPanel({
  items,
  canKeep,
  whyNot = "An admin sets the keys.",
  sandboxOn = false,
  origin,
  signedInResult = null
}: {
  items: IntegrationItem[];
  canKeep: boolean;
  whyNot?: string;
  /** The built-in simulator may run on this desk (the demo desk). */
  sandboxOn?: boolean;
  origin: string;
  /** What a company's sign-in said when it sent the person back here. */
  signedInResult?: { name: string; ok: boolean; why: string | null } | null;
}) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  const [open, setOpen] = React.useState<string | null>(null);
  const [typed, setTyped] = React.useState<Record<string, string>>({});
  const [error, setError] = React.useState("");
  /** What the last test event did, by company: the receipt a person can point at. */
  const [receipts, setReceipts] = React.useState<Record<string, { what: string; result: string; loadId: string | null }>>({});
  const key = (r: IntegrationItem) => `${r.capability}:${r.provider}`;
  // What the sign-in said is shown once: the address loses its words, so a reload or the next change (signing out) does not show it again.
  const [signinNote, setSigninNote] = React.useState(signedInResult);
  React.useEffect(() => {
    if (!signedInResult) return;
    const url = new URL(window.location.href);
    for (const k of ["signin", "result", "why"]) url.searchParams.delete(k);
    window.history.replaceState(window.history.state, "", url.toString());
  }, [signedInResult]);

  const run = (label: string, fn: () => Promise<{ ok: boolean; error?: string }>) =>
    start(async () => {
      const got = await tried(fn);
      if (!got.ok) return setError(got.message);
      if (!got.value.ok) return setError(got.value.error ?? "That did not work.");
      setError("");
      setSigninNote(null);
      toast({ text: label, tone: "ok" });
      router.refresh();
    });

  const testEvent = (r: IntegrationItem) =>
    start(async () => {
      const got = await tried(() => sendTestEventAction(r.capability, r.provider));
      if (!got.ok) return setError(got.message);
      if (!got.value.ok) return setError(got.value.error);
      setError("");
      const { what, result, loadId } = got.value;
      setReceipts((m) => ({ ...m, [key(r)]: { what, result, loadId } }));
      toast({ text: what, tone: "ok" });
      router.refresh();
    });

  /** Off to the company's sign-in page (the simulator comes straight back to the desk's callback). */
  const signIn = (r: IntegrationItem) =>
    start(async () => {
      const got = await tried(() => beginPartnerSignInAction(r.provider));
      if (!got.ok) return setError(got.message);
      if (!got.value.ok) return setError(got.value.error);
      setError("");
      window.location.assign(got.value.url);
    });

  const saveKeys = (r: IntegrationItem) => {
    const values = Object.fromEntries(r.fields.map((f) => [f.name, typed[`${r.provider}:${f.name}`] ?? ""]).filter(([, v]) => (v as string).trim() !== ""));
    start(async () => {
      const got = await tried(() => savePartnerKeysAction(r.provider, values as Record<string, string>));
      if (!got.ok) return setError(got.message);
      if (!got.value.ok) return setError(got.value.error);
      // The secrets leave this page the moment they are saved.
      setTyped((t) => Object.fromEntries(Object.entries(t).filter(([k]) => !k.startsWith(`${r.provider}:`))));
      setError("");
      const im = got.value.imported;
      const added = im?.ok ? ` Imported ${im.trucks} ${im.trucks === 1 ? "truck" : "trucks"} and ${im.drivers} ${im.drivers === 1 ? "driver" : "drivers"}; ${im.onMap} on the map.${im.skippedTrucks + im.skippedDrivers > 0 ? ` ${im.skippedTrucks + im.skippedDrivers} left out: the plan is full.` : ""}${im.duplicates > 0 ? ` ${im.duplicates} listed twice by the ELD, added once.` : ""}` : im ? ` The fleet could not be imported: ${im.error}` : "";
      toast({ text: (got.value.sandbox && got.value.connected ? `${r.name} keys saved. Connected to the simulator.` : `${r.name} keys saved.`) + added, tone: im && !im.ok ? "plain" : "ok" });
      router.refresh();
    });
  };

  return (
    <>
      {signinNote ? (
        <p className={signinNote.ok ? "tl-note" : "tl-note acct-bad"} role={signinNote.ok ? "status" : "alert"}>
          {signinNote.ok ? `Signed in to ${signinNote.name}.` : `The sign-in to ${signinNote.name} did not work: ${signinNote.why ?? "start again."}`}
        </p>
      ) : null}
      <table className="t-tbl" aria-label="Partner companies">
        <thead>
          <tr>
            <th scope="col">Service</th>
            <th scope="col">Company</th>
            <th scope="col">State</th>
            <th scope="col" />
          </tr>
        </thead>
        <tbody>
          {items.map((r) => {
            const st = stateOf(r);
            const isOpen = open === key(r);
            return (
              <React.Fragment key={key(r)}>
                <tr>
                  <td>{r.label}</td>
                  <td>{r.name}</td>
                  <td>
                    <span className="t-st" data-tone={st.tone}>{st.word}</span>
                    {r.status === "error" ? <span className="t-dim"> · {WHY[r.lastError ?? ""] ?? "Calls are failing."} ({r.failures} in a row)</span> : null}
                    {r.oauth?.signedIn && r.oauth.accountId ? <span className="t-dim"> · company {r.oauth.accountId}</span> : null}
                    {r.status === "connected" && !r.oauth ? <span className="t-dim"> · {r.lastSyncedAt ? `answered ${r.lastSyncedAt}` : "not called yet"}</span> : null}
                    {r.sandbox ? <span className="t-st" data-tone="warn" title="These are test keys. Calls go to the built-in simulator and nothing leaves the desk.">Simulator</span> : null}
                    {r.overdue ? <span className="t-st" data-tone="warn" title="This one is read on a clock and has not answered for longer than it should.">Overdue</span> : null}
                  </td>
                  <td className="n">
                    <button type="button" className="t-btn sm" aria-expanded={isOpen} aria-controls={`int-${key(r)}`} onClick={() => setOpen(isOpen ? null : key(r))}>
                      {isOpen ? "Close" : "Set up"}
                    </button>
                  </td>
                </tr>
                {isOpen ? (
                  <tr id={`int-${key(r)}`}>
                    <td colSpan={4} className="int-detail">
                      <div style={{ display: "grid", gap: 10, padding: "8px 0 12px", maxWidth: 640 }}>
                        <div>
                          <div className="t-lbl">{r.oauth ? `The app's keys for ${r.name}` : <>This fleet&apos;s keys for {r.name}</>}</div>
                          {r.oauth ? <p className="t-note">{r.name} connects by signing in to it, not by a key. These are the keys of the app the sign-in goes through: normally set on the server; a fleet types its own only if it has its own app with {r.name}.</p> : null}
                          {canKeep ? (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                saveKeys(r);
                              }}
                              autoComplete="off"
                              style={{ display: "grid", gap: 6, marginTop: 4 }}
                            >
                              {r.fields.map((f) => (
                                <label key={f.name} className="t-fld">
                                  <span>{f.name}</span>
                                  <span className="t-in">
                                    <input
                                      type="password"
                                      autoComplete="new-password"
                                      spellCheck={false}
                                      value={typed[`${r.provider}:${f.name}`] ?? ""}
                                      placeholder={f.set ? (f.from === "fleet" ? `Saved ${f.hint ?? ""}. Type to replace.` : "Set on the server. Type to use your own.") : "Not set"}
                                      onChange={(e) => setTyped((t) => ({ ...t, [`${r.provider}:${f.name}`]: e.target.value }))}
                                    />
                                  </span>
                                </label>
                              ))}
                              <div style={{ display: "flex", gap: 6 }}>
                                <button type="submit" className="t-btn sm pri" disabled={pending || r.fields.every((f) => !(typed[`${r.provider}:${f.name}`] ?? "").trim())}>
                                  Save keys
                                </button>
                                {r.fields.some((f) => f.from === "fleet") ? (
                                  <button type="button" className="t-btn sm" disabled={pending} onClick={() => run(`${r.name} keys removed.`, () => removePartnerKeysAction(r.provider))}>
                                    Remove this fleet&apos;s keys
                                  </button>
                                ) : null}
                              </div>
                            </form>
                          ) : (
                            <p className="t-note">{whyNot}</p>
                          )}
                        </div>
                        {r.webhookPath ? (
                          <div>
                            <div className="t-lbl">Where {r.name} sends its events</div>
                            <code className="t-typed" style={{ wordBreak: "break-all" }}>{`${origin}${r.webhookPath}`}</code>
                            <p className="t-note">Paste this into {r.name}&apos;s webhook settings, with the signing secret above. It carries a private token: do not share it.</p>
                          </div>
                        ) : null}
                        {r.rhythm ? <p className="t-note">{r.rhythm}</p> : null}
                        {sandboxOn ? <p className="t-note">To try {r.name} without an account, type a key that starts with sandbox_ (any text after it). It runs the built-in simulator{r.oauth ? ": Sign in then comes straight back signed in to a test company" : ", connects at once"}, and nothing leaves the desk.</p> : null}
                        {r.oauth ? (
                          <div className="int-signin" role="status">
                            {r.oauth.expired ? <p className="t-note">The sign-in to {r.name} has run out or was refused. Sign in again to carry on; nothing is sent until then.</p> : null}
                            {r.oauth.signedIn ? (
                              <p className="t-note">
                                Signed in to company {r.oauth.accountId}
                                {r.oauth.connectedBy ? ` by ${r.oauth.connectedBy}` : ""}. The sign-in renews itself each time it is used{r.oauth.renewsUntil ? `; left unused until ${r.oauth.renewsUntil}, it runs out and someone signs in again` : ""}. No token is ever shown here.
                              </p>
                            ) : null}
                          </div>
                        ) : null}
                        <p className="t-note">
                          {r.status === "connected" || r.status === "error"
                            ? `The keys and the webhook address are ready. The live call to ${r.name} is not switched on yet, so nothing is sent to them.`
                            : `Nothing is sent to ${r.name} until it is connected.`}
                        </p>
                        {receipts[key(r)] ? (
                          <p className="t-note" role="status">
                            {receipts[key(r)]!.what}: {receipts[key(r)]!.result}.{" "}
                            {receipts[key(r)]!.loadId ? <Link href={`/loads/${receipts[key(r)]!.loadId}`}>Open the load</Link> : null}
                          </p>
                        ) : null}
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          {r.oauth ? (
                            <>
                              {!r.oauth.signedIn || r.oauth.expired ? (
                                <button type="button" className="t-btn sm pri" disabled={pending || !r.configured || !canKeep} title={r.configured ? undefined : "The app's keys are needed first."} onClick={() => signIn(r)}>
                                  {r.oauth.expired ? `Sign in to ${r.name} again` : `Sign in to ${r.name}`}
                                </button>
                              ) : null}
                              {r.oauth.signedIn && !r.oauth.expired && r.status === "error" ? (
                                <button type="button" className="t-btn sm pri" disabled={pending || !canKeep} onClick={() => run("Trying again.", () => retryPartnerAction(r.capability, r.provider))}>
                                  Retry
                                </button>
                              ) : null}
                              {r.oauth.signedIn || r.oauth.expired || r.status === "connected" || r.status === "error" ? (
                                <button type="button" className="t-btn sm" disabled={pending || !canKeep} onClick={() => run(`Signed out of ${r.name}.`, () => signOutPartnerAction(r.provider))}>
                                  Sign out
                                </button>
                              ) : null}
                            </>
                          ) : r.status === "connected" || r.status === "error" ? (
                            <>
                              {r.sandbox && canKeep ? (
                                <button type="button" className="t-btn sm" disabled={pending} title="Runs a signed simulator event through the desk's own receiver. Nothing leaves the desk." onClick={() => testEvent(r)}>
                                  {r.capability === "eld" ? "Read ELD now" : "Send test event"}
                                </button>
                              ) : null}
                              {r.capability === "eld" && r.sandbox && canKeep ? (
                                <button
                                  type="button"
                                  className="t-btn sm"
                                  disabled={pending}
                                  title="Reads everything the company has and adds any truck or driver the desk does not have yet. Nothing the desk has is changed."
                                  onClick={() =>
                                    start(async () => {
                                      const got = await tried(() => importEldFleetAction());
                                      if (!got.ok) return setError(got.message);
                                      if (!got.value.ok) return setError(got.value.error);
                                      setError("");
                                      toast({ text: `Imported ${got.value.trucks} ${got.value.trucks === 1 ? "truck" : "trucks"} and ${got.value.drivers} ${got.value.drivers === 1 ? "driver" : "drivers"}; ${got.value.onMap} on the map.${got.value.duplicates > 0 ? ` ${got.value.duplicates} listed twice by the ELD, added once.` : ""}`, tone: "ok" });
                                      router.refresh();
                                    })
                                  }>
                                  Import fleet from the ELD
                                </button>
                              ) : null}
                              {r.status === "error" ? (
                                <button type="button" className="t-btn sm pri" disabled={pending} onClick={() => run("Trying again.", () => retryPartnerAction(r.capability, r.provider))}>
                                  Try again now
                                </button>
                              ) : null}
                              <button type="button" className="t-btn sm" disabled={pending} onClick={() => run(`${r.name} disconnected.`, () => disconnectPartnerAction(r.capability, r.provider))}>
                                Disconnect
                              </button>
                            </>
                          ) : (
                            <button type="button" className="t-btn sm pri" disabled={pending || !r.configured} title={r.configured ? undefined : "Save this fleet's keys first."} onClick={() => run(`${r.name} connected.`, () => connectPartnerAction(r.capability, r.provider, null))}>
                              Connect
                            </button>
                          )}
                        </div>
                      </div>
                    </td>
                  </tr>
                ) : null}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
      {error ? (
        <p className="t-note int-err" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}
