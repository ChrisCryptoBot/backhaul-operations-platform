"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { pauseNoticesAction, saveNotifyHowAction, saveNotifyLevelAction, saveNotifyPresetAction } from "@/app/(desk)/actions";
import { dateTime } from "@/lib/desk-format";
import { NOTIFY_GROUPS, NOTIFY_LEVELS, NOTIFY_LEVEL_LABEL, NOTIFY_LEVEL_NOTE, type NotifyLevel } from "@/lib/notify-catalog";
import { OUTSIDE, OUTSIDE_LABEL, PRESETS, PRESET_LABEL, minuteLabel, type Hours, type Outside, type Preset, type Reach } from "@/lib/notify-prefs";
import type { NotifySettings } from "@/server/tl/notices";
import { ClosedDeskCard, type ClosedDesk } from "./notify-devices";
import { Card } from "./ui";
import { NOTICE_TEST_EVENT, NOTIFY_CHANGED_EVENT } from "./notifier";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";

const DAYS = [
  [1, "Mon"],
  [2, "Tue"],
  [3, "Wed"],
  [4, "Thu"],
  [5, "Fri"],
  [6, "Sat"],
  [0, "Sun"]
] as const;
const TIMES = Array.from({ length: 48 }, (_, i) => i * 30);

type Saved = { ok: true } | { ok: false; error: string };

/**
 * How one person is told (Alerts review Phase 3): how much each thing matters to them, and how the loud ones reach them. Every choice saves as it is made; one that does not save goes back
 * to what it was and says why.
 */
export function NotifySettingsForm({ settings, closed }: { settings: NotifySettings; closed: ClosedDesk }) {
  const router = useRouter();
  const toast = useToast();
  const [s, setS] = React.useState(settings);
  React.useEffect(() => setS(settings), [settings]);

  const save = async (next: Partial<NotifySettings>, call: () => Promise<Saved>) => {
    const was = s;
    setS({ ...s, ...next });
    const got = await tried(call);
    const why = !got.ok ? got.message : !got.value.ok ? got.value.error : null;
    if (why) {
      setS(was);
      toast({ text: why, tone: "bad" });
      return;
    }
    window.dispatchEvent(new Event(NOTIFY_CHANGED_EVENT));
    router.refresh();
  };
  const level = (key: string, l: NotifyLevel) => save({ items: s.items.map((i) => (i.key === key ? { ...i, level: l } : i)), preset: null }, () => saveNotifyLevelAction(key, l));
  const preset = (p: Preset) => save({ preset: p }, () => saveNotifyPresetAction(p));
  const reach = (r: Reach) => save({ reach: r }, () => saveNotifyHowAction({ reach: r }));
  const hours = (h: Hours) => save({ hours: h }, () => saveNotifyHowAction({ hours: h }));
  const summary = (m: number | null) => save({ summaryAt: m }, () => saveNotifyHowAction({ summaryAt: m }));
  const pause = async (how: "hour" | "tomorrow" | "off") => {
    const got = await tried(() => pauseNoticesAction(how));
    if (!got.ok || !got.value.ok) return toast({ text: !got.ok ? got.message : "That did not save. Try again.", tone: "bad" });
    setS((x) => ({ ...x, pausedUntil: got.value.ok ? got.value.until : null }));
    window.dispatchEvent(new Event(NOTIFY_CHANGED_EVENT));
    router.refresh();
  };

  return (
    <>
      <Card title="What you are told about" className="tl-card">
        <p className="tl-note nt-intro">
          These are yours alone, and save as you click. {NOTIFY_LEVELS.map((l) => `${NOTIFY_LEVEL_LABEL[l]}: ${NOTIFY_LEVEL_NOTE[l]}.`).join(" ")}
        </p>
        <div className="nt-line nt-gap">
          <span className="th-label" id="nt-preset">Start from</span>
          <div className="t-seg" role="group" aria-labelledby="nt-preset">
            {PRESETS.map((p) => (
              <button key={p} type="button" aria-pressed={s.preset === p} onClick={() => void preset(p)}>
                {PRESET_LABEL[p]}
              </button>
            ))}
          </div>
          <span className="tl-sub">{s.preset === null ? "Your own mix. Picking one sets every line below." : "Sets every line below."}</span>
        </div>
        {NOTIFY_GROUPS.map((g) => {
          const items = s.items.filter((i) => i.group === g.key);
          if (items.length === 0) return null;
          return (
            <React.Fragment key={g.key}>
              <h3 className="nt-group">{g.label}</h3>
              <div className="nt-set">
                {items.map((i) => (
                  <div key={i.key}>
                    <span id={`nt-${i.key}`}>
                      {i.label}
                      {i.floor ? <span className="nt-req">Required by your admin</span> : null}
                    </span>
                    <div className="t-seg" role="group" aria-labelledby={`nt-${i.key}`}>
                      {NOTIFY_LEVELS.map((l) => {
                        const locked = i.floor != null && NOTIFY_LEVELS.indexOf(l) < NOTIFY_LEVELS.indexOf(i.floor);
                        return (
                          <button key={l} type="button" aria-pressed={i.level === l} disabled={locked} title={locked ? `Your admin requires ${NOTIFY_LEVEL_LABEL[i.floor!]} or louder` : undefined} onClick={() => void (i.level === l ? undefined : level(i.key, l))}>
                            {NOTIFY_LEVEL_LABEL[l]}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </React.Fragment>
          );
        })}
      </Card>

      <Card title="How it reaches you" className="tl-card">
        <div className="nt-set">
          {(["popup", "urgent"] as const).map((k) => (
            <div key={k} className="nt-ways">
              <span>{NOTIFY_LEVEL_LABEL[k]}</span>
              <span className="nt-line">
                <label className="nt-check" data-off="true">
                  <input type="checkbox" checked disabled readOnly /> On the desk
                </label>
                <label className="nt-check">
                  <input type="checkbox" checked={s.reach[k].sound} onChange={(e) => void reach({ ...s.reach, [k]: { ...s.reach[k], sound: e.target.checked } })} /> Sound
                </label>
                <label className="nt-check">
                  <input
                    type="checkbox"
                    checked={s.reach[k].computer}
                    onChange={(e) => {
                      const on = e.target.checked;
                      if (on) ask();
                      void reach({ ...s.reach, [k]: { ...s.reach[k], computer: on } });
                    }}
                  />{" "}
                  On the computer, when the desk is behind something else
                </label>
                <label className="nt-check" data-off={closed.publicKey == null ? "true" : undefined}>
                  <input type="checkbox" checked={s.reach[k].closed} disabled={closed.publicKey == null} onChange={(e) => void reach({ ...s.reach, [k]: { ...s.reach[k], closed: e.target.checked } })} /> With the desk closed
                </label>
                {k === "urgent" ? (
                  <label className="nt-check" data-off={s.email.via === "none" ? "true" : undefined}>
                    <input type="checkbox" checked={s.reach.urgent.email} disabled={s.email.via === "none"} onChange={(e) => void reach({ ...s.reach, urgent: { ...s.reach.urgent, email: e.target.checked } })} /> By email, when one waits 10 minutes unread
                  </label>
                ) : null}
              </span>
            </div>
          ))}
          <div>
            <span id="nt-summary">A daily summary by email</span>
            <span className="nt-line">
              <select className="t-in" aria-labelledby="nt-summary" disabled={s.email.via === "none"} value={s.summaryAt ?? ""} onChange={(e) => void summary(e.target.value === "" ? null : Number(e.target.value))}>
                <option value="">None</option>
                {TIMES.filter((m) => m % 60 === 0).map((m) => (
                  <option key={m} value={m}>
                    At {minuteLabel(m)}
                  </option>
                ))}
              </select>
            </span>
          </div>
        </div>
        <p className="tl-sub nt-hint">
          {s.email.via === "email"
            ? `Emails go to ${s.email.address}, at most one a quarter hour. They name the load and the driver, never money or a customer.`
            : s.email.via === "simulator"
              ? "With sign-in off, emails go to the simulator: nothing leaves the desk, and each shows under Signals, Sent."
              : s.email.why}
        </p>
        <ComputerState wanted={s.reach.popup.computer || s.reach.urgent.computer} />
        <div className="nt-line nt-gap">
          <button type="button" className="tl-btn" onClick={() => window.dispatchEvent(new Event(NOTICE_TEST_EVENT))}>
            Send me a test
          </button>
          <span className="tl-sub">The desk has to be open in a tab. Sound needs one click on the page first.</span>
        </div>
      </Card>

      <ClosedDeskCard closed={closed} wanted={s.reach.popup.closed || s.reach.urgent.closed} />

      <Card title="Whose loads" className="tl-card">
        <div className="t-seg" role="group" aria-label="Whose loads">
          <button type="button" aria-pressed={!s.onlyMine} onClick={() => void save({ onlyMine: false }, () => saveNotifyHowAction({ onlyMine: false }))}>
            Everything I can see
          </button>
          <button type="button" aria-pressed={s.onlyMine} onClick={() => void save({ onlyMine: true }, () => saveNotifyHowAction({ onlyMine: true }))}>
            Loads I sent or follow
          </button>
        </div>
        <p className="tl-sub nt-hint">Follow a load from its drawer. What happens on it then always shows on screen, unless you have that line off.</p>
      </Card>

      <Card title="When" className="tl-card">
        <div className="nt-set">
          <div>
            <span>{s.pausedUntil ? `Paused until ${dateTime(new Date(s.pausedUntil), s.timezone)}` : "Pause"}</span>
            <span className="nt-line">
              <button type="button" className="tl-btn sm" onClick={() => void pause("hour")}>
                1 hour
              </button>
              <button type="button" className="tl-btn sm" onClick={() => void pause("tomorrow")}>
                Until tomorrow
              </button>
              {s.pausedUntil ? (
                <button type="button" className="tl-btn sm" onClick={() => void pause("off")}>
                  Turn back on
                </button>
              ) : null}
            </span>
          </div>
          <div>
            <span>My days</span>
            <span className="nt-line">
              {DAYS.map(([d, label]) => (
                <label key={d} className="nt-check">
                  <input type="checkbox" checked={s.hours.days.includes(d)} onChange={(e) => void hours({ ...s.hours, days: e.target.checked ? [...s.hours.days, d].sort((a, b) => a - b) : s.hours.days.filter((x) => x !== d) })} /> {label}
                </label>
              ))}
            </span>
          </div>
          <div>
            <span>My hours</span>
            <span className="nt-line">
              <select className="t-in" aria-label="From" value={s.hours.from} onChange={(e) => void hours({ ...s.hours, from: Number(e.target.value) })}>
                {TIMES.map((m) => (
                  <option key={m} value={m}>
                    {minuteLabel(m)}
                  </option>
                ))}
              </select>
              <span>to</span>
              <select className="t-in" aria-label="To" value={s.hours.to} onChange={(e) => void hours({ ...s.hours, to: Number(e.target.value) })}>
                {TIMES.map((m) => (
                  <option key={m} value={m}>
                    {minuteLabel(m)}
                  </option>
                ))}
              </select>
            </span>
          </div>
          <div>
            <span id="nt-outside">Outside them, what comes up on screen</span>
            <div className="t-seg" role="group" aria-labelledby="nt-outside">
              {OUTSIDE.map((o: Outside) => (
                <button key={o} type="button" aria-pressed={s.hours.outside === o} onClick={() => void hours({ ...s.hours, outside: o })}>
                  {OUTSIDE_LABEL[o]}
                </button>
              ))}
            </div>
          </div>
        </div>
        <p className="tl-sub nt-hint">On the desk&apos;s clock. Whatever does not come up still waits in the bell.</p>
      </Card>
    </>
  );
}

function ask() {
  if ("Notification" in window && Notification.permission === "default") void Notification.requestPermission().then(() => window.dispatchEvent(new Event(NOTIFY_CHANGED_EVENT)));
}

/** Whether this browser will show one outside the desk. */
function ComputerState({ wanted }: { wanted: boolean }) {
  const [state, setState] = React.useState<NotificationPermission | "none" | null>(null);
  React.useEffect(() => {
    const look = () => setState("Notification" in window ? Notification.permission : "none");
    look();
    window.addEventListener(NOTIFY_CHANGED_EVENT, look);
    return () => window.removeEventListener(NOTIFY_CHANGED_EVENT, look);
  }, []);
  if (!wanted || state === null || state === "granted") return null;
  if (state === "default")
    return (
      <div className="nt-line nt-gap">
        <button type="button" className="tl-btn sm" onClick={ask}>
          Allow on this computer
        </button>
        <span className="tl-sub">This browser has not been asked yet, so nothing shows outside the desk.</span>
      </div>
    );
  return <p className="tl-sub nt-gap">{state === "denied" ? "This browser is blocking them. Allow notifications for this site in the browser's own settings." : "This browser cannot show them."}</p>;
}
