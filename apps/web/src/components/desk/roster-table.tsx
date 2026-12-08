"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import React from "react";
import { applyScheduleAction, clearScheduleAction, previewScheduleAction, removeTimeOffAction, restoreSchedulesAction, saveScheduleAction, saveTimeOffAction, setDriverCodeAction, setDriversHomeAction } from "@/app/(desk)/actions";
import { addDaysKey, checkShift, minutesText, parseMinutes, realDateKey, restAroundDays, restCautions, shiftText, weekdayOf, type Shift } from "@/lib/shifts";
import type { ConflictView, DayCell, ScheduleUndo, ShiftResult } from "@/server/tl/shifts";
import { DateInput } from "./date-input";
import { ConfirmDialog, Modal } from "./kit/modal";
import { useToast } from "./kit/toast";
import { useDraft } from "./kit/use-draft";

/**
 * The roster: every driver's shifts for one dated week, set by a driver manager or an admin (anyone else reads it). Each row opens an editor for the weekly template, time off and the
 * driver's code and home terminal; ticked rows (or every driver that matches) take one schedule or one home terminal together, after a confirm that says whose week it replaces. A change that
 * would put booked freight outside the new shift is held and listed first, and can still be saved anyway. Apply and Clear can be undone for a few seconds.
 */
export type RosterRow = {
  driverId: string;
  name: string;
  code: string | null;
  terminal: string | null;
  week: Array<Shift | null> | null;
  timeOff: Array<{ dateKey: string; kind: "off" | "shift"; start: number | null; end: number | null; note: string | null }>;
  /** The schedule as opened (its updated time, or "none"): a save from an older opening is refused. */
  version: string;
  /** What each day of the dated week shows, the same blocks as the Planner. */
  cells: DayCell[];
};
export type RosterDay = { key: string; label: string; title: string; today: boolean };

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** One day of the editor as typed: on or off, and the two times. */
type DayEdit = { on: boolean; start: string; end: string };
type WeekEdit = DayEdit[];
const BLANK_WEEK: WeekEdit = DAYS.map(() => ({ on: false, start: "06:00", end: "18:00" }));
const WEEKDAYS: WeekEdit = DAYS.map((_, i) => ({ on: i >= 1 && i <= 5, start: "06:00", end: "18:00" }));

const toEdit = (week: Array<Shift | null> | null): WeekEdit => (week ? week.map((s) => (s ? { on: true, start: minutesText(s.start), end: minutesText(s.end) } : { on: false, start: "06:00", end: "18:00" })) : BLANK_WEEK);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The week as the server wants it, or the first problem in words. */
function toWeek(edit: WeekEdit): { ok: true; week: Array<Shift | null> } | { ok: false; error: string } {
  const week: Array<Shift | null> = [];
  for (let i = 0; i < 7; i++) {
    const d = edit[i]!;
    if (!d.on) {
      week.push(null);
      continue;
    }
    const s = parseMinutes(d.start);
    const e = parseMinutes(d.end);
    if (s == null || e == null) return { ok: false, error: `${LONG[i]}: type the times as 06:00 (or 0600).` };
    const c = checkShift(s, e);
    if (!c.ok) return { ok: false, error: `${LONG[i]}: ${c.error}` };
    week.push({ start: s, end: e });
  }
  return { ok: true, week };
}

/** A time field: takes 06:00, 6:00, 0600, 600 or 6, and shows what it read as 06:00 once the person leaves it, so every time on the screen looks the same. */
function TimeInput({ value, onChange, ...rest }: { value: string; onChange: (v: string) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) {
  return (
    <input
      {...rest}
      value={value}
      size={6}
      inputMode="numeric"
      onChange={(e) => onChange(e.target.value)}
      onBlur={() => {
        const m = parseMinutes(value);
        if (m != null && minutesText(m) !== value) onChange(minutesText(m));
      }}
    />
  );
}

/** "Mon Dec 14" for a date key. */
function dayText(key: string): string {
  const [, m, d] = key.split("-").map(Number) as [number, number, number];
  return `${DAYS[weekdayOf(key)]} ${MONTHS[m - 1]} ${d}`;
}

/** A dated day of the roster: the shifts that run in it (the night before's tail too), off duty, or nothing when the driver has no schedule. */
function Cell({ cell }: { cell: DayCell }) {
  if (cell.kind === "unset") return <span className="dim">No shift</span>;
  if (cell.kind === "off") return <span className="dim" title={cell.changed ? "Time off" : "Off duty in the weekly shifts"}>Off{cell.note ? ` · ${cell.note}` : ""}</span>;
  return (
    <>
      {cell.parts.map((p, i) => (
        <span key={i} className="pl-shift on" title={p.title}>
          {p.text}
          {p.changed && !p.tail ? <span className="tl-chip info" style={{ marginLeft: 4 }}>Changed</span> : null}
        </span>
      ))}
    </>
  );
}

/** Time off as the editor lists it: consecutive days with the same kind, hours and note make one line with one Remove. */
type OffGroup = { from: string; to: string; days: number; kind: "off" | "shift"; start: number | null; end: number | null; note: string | null };
function groupTimeOff(list: RosterRow["timeOff"]): OffGroup[] {
  const out: OffGroup[] = [];
  for (const t of [...list].sort((a, b) => (a.dateKey < b.dateKey ? -1 : 1))) {
    const last = out[out.length - 1];
    if (last && addDaysKey(last.to, 1) === t.dateKey && last.kind === t.kind && last.start === t.start && last.end === t.end && (last.note ?? "").trim() === (t.note ?? "").trim()) {
      last.to = t.dateKey;
      last.days += 1;
    } else out.push({ from: t.dateKey, to: t.dateKey, days: 1, kind: t.kind, start: t.start, end: t.end, note: t.note });
  }
  return out;
}

/**
 * The loads a change would put outside the shift, each with its status, and Save anyway. When one is live (already sent to the driver) the person says why first: the reason goes on the audit
 * entry for dispatch to read (Schedules plan Phase 3). The reason is kept like any typed field until the save goes through.
 */
function Conflicts({ items, onAnyway, busy, draftKey }: { items: ConflictView[]; onAnyway: (reason: string) => Promise<boolean>; busy: boolean; draftKey: string }) {
  const [reason, setReason, draft] = useDraft(draftKey, "");
  const live = items.some((c) => c.loads.some((l) => l.live));
  const short = live && reason.trim().length < 3;
  return (
    <div className="tl-note warn" role="alert" style={{ display: "grid", gap: 6 }}>
      <b>This puts booked freight outside the shift.</b>
      {items.map((c) => (
        <p key={c.driverId} className="u-m0">
          {c.text}{" "}
          {c.loads.map((l, i) => (
            <React.Fragment key={l.loadId}>
              {i > 0 ? ", " : null}
              <Link href={`/loads/${l.loadId}`} target="_blank" title={l.status ? `Assignment: ${l.status.replace(/_/g, " ")}` : undefined}>
                {l.loadNumber ?? "Load"}
              </Link>
            </React.Fragment>
          ))}
        </p>
      ))}
      {live ? (
        <label className="tl-field">
          Why it goes ahead (dispatch reads this with the change)
          <input value={reason} maxLength={300} placeholder="Called in sick; dispatch told to cover" onChange={(e) => setReason(e.target.value)} aria-required="true" />
        </label>
      ) : null}
      <div>
        <button type="button" className="tl-btn sm" disabled={busy || short} title={short ? "Say why first: a load here is already with the driver." : undefined} onClick={() => void onAnyway(reason.trim()).then((ok) => (ok ? draft.saved() : undefined))}>
          Save anyway
        </button>
      </div>
    </div>
  );
}

function WeekFields({ week, setWeek }: { week: WeekEdit; setWeek: (w: WeekEdit) => void }) {
  const set = (i: number, patch: Partial<DayEdit>) => setWeek(week.map((d, k) => (k === i ? { ...d, ...patch } : d)));
  // Rest between the shifts as typed (Schedules plan 4.3): said under the week, never a refusal.
  const typed = toWeek(week);
  const rest = typed.ok ? restCautions(typed.week) : [];
  return (
    <>
    <table className="dt" aria-label="Weekly shifts" style={{ width: "100%" }}>
      <tbody>
        {DAYS.map((d, i) => (
          <tr key={d}>
            <th scope="row" style={{ width: 90, textAlign: "left" }}>
              {LONG[i]}
            </th>
            <td>
              <label>
                <input type="checkbox" checked={week[i]!.on} onChange={(e) => set(i, { on: e.target.checked })} /> {week[i]!.on ? "Works" : "Off duty"}
              </label>
            </td>
            <td>
              <TimeInput aria-label={`${LONG[i]} start`} value={week[i]!.start} disabled={!week[i]!.on} onChange={(v) => set(i, { start: v })} placeholder="06:00" />
              {" to "}
              <TimeInput aria-label={`${LONG[i]} end`} value={week[i]!.end} disabled={!week[i]!.on} onChange={(v) => set(i, { end: v })} placeholder="18:00" />
              {week[i]!.on && (() => {
                const s = parseMinutes(week[i]!.start);
                const e = parseMinutes(week[i]!.end);
                const c = s != null && e != null ? checkShift(s, e) : null;
                return c?.ok ? <small className="tl-sub"> {Math.round((c.minutes / 60) * 2) / 2} h{e! <= s! ? ", into the next morning" : ""}{c.caution ? `. ${c.caution}` : ""}</small> : null;
              })()}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    {rest.length > 0 ? (
      <div className="tl-note warn" role="status">
        {rest.map((r) => (
          <p key={r} className="u-m0">
            {r}
          </p>
        ))}
        <p className="tl-sub u-m0">A caution only: the shifts still save.</p>
      </div>
    ) : null}
    </>
  );
}

/** Undo of an apply or a clear: put back what the change answered, where nothing changed since, and say who was left alone. */
function useUndo() {
  const router = useRouter();
  const toast = useToast();
  return React.useCallback(
    (undo: ScheduleUndo | undefined, versions: Record<string, string>) => async () => {
      if (!undo || undo.length === 0) return;
      const out = await restoreSchedulesAction(undo, versions);
      if (!out.ok) toast({ text: out.error, tone: "bad" });
      else if (out.skipped.length > 0) toast({ text: `Put back for ${plural(out.restored, "driver", "drivers")}. Left alone, changed since: ${out.skipped.slice(0, 5).join(", ")}${out.skipped.length > 5 ? ` and ${out.skipped.length - 5} more` : ""}.`, tone: "plain" });
      else toast({ text: `Put back for ${plural(out.restored, "driver", "drivers")}.`, tone: "ok" });
      router.refresh();
    },
    [router, toast]
  );
}

const UNDO_MS = 10_000;
/** A held write: run again with `force` (Save anyway) and the reason for it. */
type Go = (force: boolean, reason?: string) => Promise<ShiftResult>;

function Editor({ row, terminals, canClearHome, canEdit, onClose }: { row: RosterRow; terminals: string[]; canClearHome: boolean; canEdit: boolean; onClose: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const undoOf = useUndo();
  const [pending, start] = React.useTransition();
  const [form, setForm, draft] = useDraft(`schedule:${row.driverId}`, { week: toEdit(row.week), code: row.code ?? "", terminal: row.terminal ?? "", off: { from: "", to: "", kind: "off", start: "06:00", end: "18:00", note: "" } });
  const [error, setError] = React.useState("");
  const [conflicts, setConflicts] = React.useState<ConflictView[] | null>(null);
  const [held, setHeld] = React.useState<Go | null>(null);
  // What the toast says when a held write goes through with Save anyway (the write it held, not a generic word).
  const [pendingDone, setPendingDone] = React.useState("Saved.");
  const [asking, setAsking] = React.useState(false);
  // The version this editor writes against: the row's, then each save's own answer, so two saves in a row from one opening do not refuse each other before the page has refreshed.
  const [version, setVersion] = React.useState(row.version);
  React.useEffect(() => setVersion(row.version), [row.version]);
  const groups = groupTimeOff(row.timeOff);

  const settle = (out: ShiftResult, go: Go, done: string, opts: { clearOff?: boolean } = {}) => {
    if (out.ok) {
      setError("");
      setConflicts(null);
      setHeld(null);
      const v = out.versions[row.driverId];
      if (v) setVersion(v);
      draft.saved();
      if (opts.clearOff) setForm((f) => ({ ...f, off: { ...f.off, from: "", to: "", note: "" } }));
      toast({ text: done, tone: "ok" });
      router.refresh();
      return true;
    }
    if ("conflicts" in out) {
      setConflicts(out.conflicts);
      setHeld(() => go);
      setError(out.needReason ? "Say why this goes ahead: a load here is already with the driver." : "");
      setPendingDone(done);
      return false;
    }
    setError(out.error);
    setConflicts(null);
    return false;
  };
  const run = (go: Go, done: string, opts: { clearOff?: boolean } = {}) => {
    start(async () => {
      settle(await go(false), go, done, opts);
    });
  };

  const saveWeek = () => {
    const w = toWeek(form.week);
    if (!w.ok) return setError(w.error);
    run((force, reason) => saveScheduleAction(row.driverId, w.week, force, version, reason), "Shifts saved.");
  };
  const clear = () =>
    start(async () => {
      const out = await clearScheduleAction(row.driverId, version);
      setAsking(false);
      if (!out.ok) return setError("error" in out ? out.error : "That did not save.");
      setError("");
      const v = out.versions[row.driverId];
      if (v) setVersion(v);
      toast({ text: `${row.name}'s schedule cleared.`, tone: "ok", ms: UNDO_MS, action: { label: "Undo", run: () => void undoOf(out.undo, out.versions)() } });
      router.refresh();
    });
  const saveCode = () =>
    start(async () => {
      const out = await setDriverCodeAction(row.driverId, form.code);
      if (!out.ok) return setError(out.error);
      setError("");
      draft.saved();
      toast({ text: "Code saved.", tone: "ok" });
      router.refresh();
    });
  const saveHome = () =>
    start(async () => {
      const out = await setDriversHomeAction([row.driverId], form.terminal || null);
      if (!out.ok) return setError(out.error);
      setError("");
      draft.saved();
      toast({ text: "Home terminal saved.", tone: "ok" });
      router.refresh();
    });
  const addOff = () => {
    const o = form.off;
    if (!o.from) return setError("Pick the first day.");
    const to = o.to || o.from;
    const s = parseMinutes(o.start);
    const e = parseMinutes(o.end);
    const what = o.kind === "off" ? "Time off" : "Shift for those days";
    run(
      (force, reason) => saveTimeOffAction(row.driverId, { from: o.from, to, kind: o.kind, start: o.kind === "shift" ? s : null, end: o.kind === "shift" ? e : null, note: o.note }, force, version, reason),
      `${what} saved${to !== o.from ? ` (${dayText(o.from)} to ${dayText(to)})` : ""}.`,
      { clearOff: true }
    );
  };
  const comingOff = row.timeOff.length;
  // A different shift on some days, against the days around them (Schedules plan 4.3).
  const offRest = (() => {
    const o = form.off;
    const s = parseMinutes(o.start ?? "");
    const e = parseMinutes(o.end ?? "");
    const to = o.to || o.from;
    if (!row.week || o.kind !== "shift" || !realDateKey(o.from) || !realDateKey(to) || s == null || e == null || !checkShift(s, e).ok || to < o.from) return [];
    const keys: string[] = [];
    for (let k = o.from; k <= to && keys.length < 31; k = addDaysKey(k, 1)) keys.push(k);
    const typed = keys.map((dateKey) => ({ dateKey, kind: "shift" as const, start: s, end: e, note: null }));
    return restAroundDays(row.week, [...row.timeOff.filter((t) => !keys.includes(t.dateKey)), ...typed], o.from, to);
  })();

  return (
    <div style={{ display: "grid", gap: 14 }}>
      <fieldset disabled={!canEdit || pending} style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 14 }}>
        <section style={{ display: "grid", gap: 8 }}>
          <h3>Weekly shifts</h3>
          <p className="tl-sub">On the carrier&apos;s clock. An end at or before the start runs into the next morning (22:00 to 06:00). {row.week ? "" : "No schedule is set, so this driver is never flagged and is not counted as available."}</p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="tl-btn ghost sm" onClick={() => setForm({ ...form, week: WEEKDAYS })}>
              Mon to Fri, 06:00 to 18:00
            </button>
            <button
              type="button"
              className="tl-btn ghost sm"
              onClick={() => {
                const first = form.week.find((d) => d.on) ?? form.week[1]!;
                setForm({ ...form, week: form.week.map((d) => (d.on ? { ...d, start: first.start, end: first.end } : d)) });
              }}>
              Same hours on every working day
            </button>
          </div>
          <WeekFields week={form.week} setWeek={(w) => setForm({ ...form, week: w })} />
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="tl-btn sm" onClick={saveWeek} aria-busy={pending || undefined}>
              Save shifts
            </button>
            {row.week ? (
              <button type="button" className="tl-btn ghost sm" onClick={() => setAsking(true)}>
                Clear schedule
              </button>
            ) : null}
          </div>
        </section>

        <section style={{ display: "grid", gap: 8 }}>
          <h3>Time off and one-day changes</h3>
          {groups.length === 0 ? <p className="tl-sub">None coming up.</p> : null}
          <ul className="feed">
            {groups.map((g) => (
              <li key={`${g.from}:${g.to}:${g.kind}`}>
                <b>{g.days === 1 ? dayText(g.from) : `${dayText(g.from)} to ${dayText(g.to)}`}</b>
                {g.days > 1 ? <span className="tl-sub"> ({g.days} days)</span> : null} {g.kind === "off" ? "Off duty" : `Shift ${shiftText({ start: g.start!, end: g.end! })}`}
                {g.note ? <span className="tl-sub"> {"·"} {g.note}</span> : null}{" "}
                <button
                  type="button"
                  className="tl-btn ghost sm"
                  onClick={() => run((force, reason) => removeTimeOffAction(row.driverId, { from: g.from, to: g.to, kind: g.kind, start: g.start, end: g.end, note: g.note }, force, version, reason), g.days === 1 ? "Back to the weekly shift." : `Back to the weekly shift for those ${g.days} days.`)}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
          {row.week ? (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}>
              <label className="tl-field">
                From
                <DateInput value={form.off.from ?? ""} aria-label="First day" onChange={(e) => setForm({ ...form, off: { ...form.off, from: e.target.value } })} />
              </label>
              <label className="tl-field">
                To
                <DateInput value={form.off.to ?? ""} aria-label="Last day (blank for one day)" onChange={(e) => setForm({ ...form, off: { ...form.off, to: e.target.value } })} />
              </label>
              <label className="tl-field">
                What
                <select value={form.off.kind} onChange={(e) => setForm({ ...form, off: { ...form.off, kind: e.target.value } })}>
                  <option value="off">Off duty</option>
                  <option value="shift">A different shift</option>
                </select>
              </label>
              {form.off.kind === "shift" ? (
                <>
                  <label className="tl-field">
                    Start
                    <TimeInput value={form.off.start} placeholder="06:00" onChange={(v) => setForm((f) => ({ ...f, off: { ...f.off, start: v } }))} />
                  </label>
                  <label className="tl-field">
                    End
                    <TimeInput value={form.off.end} placeholder="18:00" onChange={(v) => setForm((f) => ({ ...f, off: { ...f.off, end: v } }))} />
                  </label>
                </>
              ) : null}
              <label className="tl-field">
                Note
                <input value={form.off.note} maxLength={120} placeholder="Home time, PTO" onChange={(e) => setForm({ ...form, off: { ...form.off, note: e.target.value } })} />
              </label>
              <button type="button" className="tl-btn sm" onClick={addOff}>
                Add
              </button>
              <span className="tl-sub">Up to 31 days at a time; leave To blank for one day.</span>
              {offRest.length > 0 ? (
                <div className="tl-note warn" role="status" style={{ flexBasis: "100%" }}>
                  {offRest.map((r) => (
                    <p key={r} className="u-m0">
                      {r}
                    </p>
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            <p className="tl-sub">Set the weekly shifts first; time off is a change to them.</p>
          )}
        </section>

        <section style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "end" }}>
          <label className="tl-field">
            Driver code
            <input value={form.code} maxLength={8} size={10} onChange={(e) => setForm({ ...form, code: e.target.value })} />
          </label>
          <button type="button" className="tl-btn sm" onClick={saveCode}>
            Save code
          </button>
          <label className="tl-field">
            Home terminal
            <select value={form.terminal} onChange={(e) => setForm({ ...form, terminal: e.target.value })}>
              {canClearHome || !form.terminal ? <option value="">None</option> : null}
              {terminals.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="tl-btn sm" onClick={saveHome}>
            Save home
          </button>
          <span className="tl-sub">A home base, not a limit: any driver can be given a load from anywhere.</span>
        </section>
      </fieldset>
      {conflicts && held ? (
        <Conflicts
          items={conflicts}
          busy={pending}
          draftKey={`schedule:${row.driverId}:why`}
          onAnyway={(reason) =>
            new Promise<boolean>((done) =>
              start(async () => {
                done(settle(await held(true, reason), held, pendingDone));
              })
            )
          }
        />
      ) : null}
      {error ? (
        <p className="tl-note warn" role="alert">
          {error}
        </p>
      ) : null}
      <div>
        <button
          type="button"
          className="tl-btn ghost sm"
          onClick={() => {
            draft.discard();
            onClose();
          }}>
          Close
        </button>
      </div>
      <ConfirmDialog open={asking} onClose={() => setAsking(false)} onConfirm={clear} title={`Clear ${row.name}'s schedule?`} eyebrow="Shifts" confirmLabel="Clear schedule" destructive>
        <p className="u-m0">
          {row.name} goes back to no schedule: never flagged, and not counted as available. {comingOff > 0 ? `The ${plural(comingOff, "day", "days")} of time off still to come go with it; past ones stay. ` : ""}You can undo it for a few seconds.
        </p>
      </ConfirmDialog>
    </div>
  );
}

/** Who a roster change is for: the ticked drivers, or every driver that matches the search (and the terminal the desk is on). */
type Ask = string[] | { all: { q: string } };
type Confirming = { week: Array<Shift | null>; count: number; replaced: string[]; replacedCount: number; unset: number; token: string };

function BulkBar({ ask, count, versions, terminals, canClearHome, canTickAll, total, onTickAll, clear }: { ask: Ask; count: number; versions: Record<string, string>; terminals: string[]; canClearHome: boolean; canTickAll: boolean; total: number; onTickAll: () => void; clear: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const undoOf = useUndo();
  const [pending, start] = React.useTransition();
  const [form, setForm, draft] = useDraft("roster:bulk", { week: WEEKDAYS, terminal: "" });
  const [error, setError] = React.useState("");
  const [conflicts, setConflicts] = React.useState<ConflictView[] | null>(null);
  const [confirming, setConfirming] = React.useState<Confirming | null>(null);
  const [token, setToken] = React.useState<string | null>(null);
  const [heldWeek, setHeldWeek] = React.useState<Array<Shift | null> | null>(null);
  const all = !Array.isArray(ask);
  const who = all ? `all ${plural(count, "driver", "drivers")} that match` : `the ${plural(count, "ticked driver", "ticked drivers")}`;

  // Step one: ask the server what this would do (and fix the drivers it means with a token), then confirm.
  const look = () => {
    const w = toWeek(form.week);
    if (!w.ok) return setError(w.error);
    start(async () => {
      const out = await previewScheduleAction(ask, w.week);
      if (!out.ok) return setError(out.error);
      setError("");
      setConflicts(null);
      setConfirming({ week: w.week, count: out.count, replaced: out.replaced, replacedCount: out.replacedCount, unset: out.unset, token: out.token });
    });
  };
  const apply = (week: Array<Shift | null>, tok: string, force: boolean, reason?: string) =>
    new Promise<boolean>((settled) =>
    start(async () => {
      const out = await applyScheduleAction(ask, week, force, all ? undefined : versions, tok, reason);
      setConfirming(null);
      settled(out.ok);
      if (out.ok) {
        setError("");
        setConflicts(null);
        setToken(null);
        draft.saved();
        const n = Object.keys(out.versions).length;
        toast({ text: `Shifts saved for ${plural(n, "driver", "drivers")}.`, tone: "ok", ms: UNDO_MS, action: { label: "Undo", run: () => void undoOf(out.undo, out.versions)() } });
        clear();
        router.refresh();
      } else if ("conflicts" in out) {
        setConflicts(out.conflicts);
        setToken(tok);
        setHeldWeek(week);
        setError(out.needReason ? "Say why this goes ahead: a load here is already with the driver." : "");
      } else setError(out.error);
    })
    );
  const home = () =>
    start(async () => {
      const out = await setDriversHomeAction(ask, form.terminal || null);
      if (!out.ok) return setError(out.error);
      setError("");
      draft.saved();
      toast({ text: `Home terminal saved for ${who}.`, tone: "ok" });
      clear();
      router.refresh();
    });
  return (
    <div className="tl-note" style={{ display: "grid", gap: 8 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "baseline" }}>
        <b>{all ? `All ${plural(count, "driver", "drivers")} that match` : `${plural(count, "driver", "drivers")} ticked`}</b>
        {canTickAll && !all ? (
          <button type="button" className="t-linkbtn" onClick={onTickAll}>
            Tick all {total} that match
          </button>
        ) : null}
      </div>
      <WeekFields week={form.week} setWeek={(w) => setForm({ ...form, week: w })} />
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}>
        <button type="button" className="tl-btn sm" disabled={pending} onClick={look}>
          Apply these shifts to {who}
        </button>
        <label className="tl-field">
          Home terminal
          <select value={form.terminal} onChange={(e) => setForm({ ...form, terminal: e.target.value })}>
            {canClearHome ? <option value="">None</option> : <option value="">Pick a terminal</option>}
            {terminals.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="tl-btn sm" disabled={pending} onClick={home}>
          Set home terminal
        </button>
        <button type="button" className="tl-btn ghost sm" onClick={clear}>
          Untick all
        </button>
      </div>
      {conflicts && token && heldWeek ? <Conflicts items={conflicts} busy={pending} draftKey="roster:bulk:why" onAnyway={(reason) => apply(heldWeek, token, true, reason)} /> : null}
      {error ? (
        <p className="tl-note warn" role="alert">
          {error}
        </p>
      ) : null}
      <ConfirmDialog open={confirming != null} onClose={() => setConfirming(null)} onConfirm={() => {
          if (confirming) void apply(confirming.week, confirming.token, false);
        }} title={`Apply these shifts to ${confirming ? plural(confirming.count, "driver", "drivers") : ""}?`} eyebrow="Shifts" confirmLabel="Apply">
        {confirming ? (
          <div style={{ display: "grid", gap: 6 }}>
            {confirming.replacedCount > 0 ? (
              <p className="u-m0">
                This replaces the different week of {confirming.replaced.join(", ")}
                {confirming.replacedCount > confirming.replaced.length ? ` and ${confirming.replacedCount - confirming.replaced.length} more` : ""}.
              </p>
            ) : (
              <p className="u-m0">No one&apos;s different week is replaced.</p>
            )}
            {confirming.unset > 0 ? <p className="u-m0">{confirming.unset === 1 ? "1 driver has no schedule yet and gets this one." : `${confirming.unset} drivers have no schedule yet and get this one.`}</p> : null}
            <p className="tl-sub u-m0">Time off and one-day changes stay. You can undo it for a few seconds.</p>
          </div>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}

/** The ticks, kept across a refresh, for one view (search, page, week and terminal): a change of view drops them, so nothing off the screen is ever applied. */
type Ticks = { scope: string; ids: string[]; all: boolean };

export function RosterTable({ rows, extra = null, days, terminals, canClearHome, canEdit, total, q, scope }: { rows: RosterRow[]; /** The driver the address names when they are not on this page. */ extra?: RosterRow | null; days: RosterDay[]; terminals: string[]; canClearHome: boolean; canEdit: boolean; total: number; q: string; scope: string }) {
  // The open editor is in the address (?driver=, Schedules plan 4.2), so a refresh opens it again; paging, a search or another week drop it (their links do not carry it).
  const params = useSearchParams();
  const pathname = usePathname();
  // The editor is a window drawn into the page's body, so it opens after the page is in the browser, never while the server draws it.
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => setMounted(true), []);
  const open = mounted ? params.get("driver") : null;
  const setOpen = (id: string | null) => {
    const u = new URLSearchParams(params.toString());
    if (id) u.set("driver", id);
    else u.delete("driver");
    const text = u.toString();
    window.history.replaceState(null, "", text ? `${pathname}?${text}` : pathname);
  };
  const [kept, setKept] = useDraft<Ticks>("roster:ticked", { scope: "", ids: [], all: false });
  const ticks: Ticks = kept.scope === scope ? kept : { scope, ids: [], all: false };
  const onPage = new Set(rows.map((r) => r.driverId));
  const ticked = ticks.ids.filter((id) => onPage.has(id));
  const setTicked = (ids: string[], all = false) => setKept({ scope, ids, all });
  const row = rows.find((r) => r.driverId === open) ?? (extra && extra.driverId === open ? extra : null);
  const toggle = (id: string) => setTicked(ticked.includes(id) ? ticked.filter((x) => x !== id) : [...ticked, id]);
  const pageAll = rows.length > 0 && ticked.length === rows.length;
  const ask: Ask = ticks.all ? { all: { q } } : ticked;
  return (
    <>
      {canEdit && (ticks.all || ticked.length > 0) ? (
        <BulkBar
          ask={ask}
          count={ticks.all ? total : ticked.length}
          versions={Object.fromEntries(rows.filter((r) => ticked.includes(r.driverId)).map((r) => [r.driverId, r.version]))}
          terminals={terminals}
          canClearHome={canClearHome}
          canTickAll={pageAll && total > rows.length}
          total={total}
          onTickAll={() => setTicked(rows.map((r) => r.driverId), true)}
          clear={() => setTicked([])}
        />
      ) : null}
      <div className="dt-wrap">
        <table className="dt roster" aria-label="Driver shifts">
          <thead>
            <tr>
              {canEdit ? (
                <th scope="col">
                  <input type="checkbox" aria-label="Tick every driver on this page" checked={pageAll} onChange={(e) => setTicked(e.target.checked ? rows.map((r) => r.driverId) : [])} />
                </th>
              ) : null}
              <th scope="col">Driver</th>
              <th scope="col" data-pr="2">Home</th>
              {days.map((d) => (
                <th scope="col" key={d.key} className={d.today ? "today" : undefined} title={d.title}>
                  {d.label}
                  {d.today ? <em> today</em> : null}
                </th>
              ))}
              <th scope="col" data-pr="2">Time off</th>
              <th scope="col" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.driverId}>
                {canEdit ? (
                  <td>
                    <input type="checkbox" aria-label={`Tick ${r.name}`} checked={ticks.all || ticked.includes(r.driverId)} disabled={ticks.all} onChange={() => toggle(r.driverId)} />
                  </td>
                ) : null}
                <td>
                  <button type="button" className="t-linkbtn" onClick={() => setOpen(r.driverId)}>
                    {r.name}
                  </button>
                  {r.code ? <i className="pl-code">{r.code}</i> : null}
                  <span className="sub fold-2">{[r.terminal, r.timeOff.length > 0 ? `${r.timeOff.length} off` : null].filter(Boolean).join(" · ")}</span>
                </td>
                <td data-pr="2">{r.terminal ?? <span className="dim">{"—"}</span>}</td>
                {days.map((d, i) => (
                  <td key={d.key} className={d.today ? "today" : undefined}>
                    <Cell cell={r.cells[i] ?? { kind: "unset" }} />
                  </td>
                ))}
                <td data-pr="2">{r.timeOff.length > 0 ? r.timeOff.length : <span className="dim">{"—"}</span>}</td>
                <td data-col="act">
                  <button type="button" className="tl-btn ghost sm" onClick={() => setOpen(r.driverId)}>
                    {canEdit ? "Edit" : "View"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Modal open={row != null} onClose={() => setOpen(null)} title={row ? `${row.name}${row.code ? ` (${row.code})` : ""}` : ""} eyebrow="Shifts" wide>
        {row ? <Editor key={row.driverId} row={row} terminals={terminals} canClearHome={canClearHome} canEdit={canEdit} onClose={() => setOpen(null)} /> : null}
      </Modal>
    </>
  );
}
