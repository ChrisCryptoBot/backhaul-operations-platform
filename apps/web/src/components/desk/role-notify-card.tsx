"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { saveEscalateMinutesAction, saveRoleNotifyAction } from "@/app/(desk)/actions";
import { NOTIFY_GROUPS, NOTIFY_LEVELS, NOTIFY_LEVEL_LABEL, type NotifyLevel } from "@/lib/notify-catalog";
import { ROLE_LABEL, type Role } from "@/lib/roles";
import type { RoleNotifySettings } from "@/server/tl/notify-roles";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";

const MINUTES = [5, 10, 15, 30, 60] as const;
type Saved = { ok: true } | { ok: false; error: string };

/**
 * What each role is told, as the admin sets it (Alerts review Phase 4): one role at a time, every item it is offered with its starting level and whether a person may go below it, and how long
 * an urgent alert waits before it goes to the admins. Saves as you click; a change reaches everyone in the role who has not chosen otherwise on their next check.
 */
export function RoleNotifyCard({ settings }: { settings: RoleNotifySettings }) {
  const router = useRouter();
  const toast = useToast();
  const [s, setS] = React.useState(settings);
  React.useEffect(() => setS(settings), [settings]);
  const [role, setRole] = React.useState<Role>("dispatcher");
  const items = s.roles.find((r) => r.role === role)?.items ?? [];

  const save = async (next: RoleNotifySettings, call: () => Promise<Saved>) => {
    const was = s;
    setS(next);
    const got = await tried(call);
    const why = !got.ok ? got.message : !got.value.ok ? got.value.error : null;
    if (why) {
      setS(was);
      toast({ text: why, tone: "bad" });
      return;
    }
    router.refresh();
  };
  const change = (key: string, c: { level?: NotifyLevel; required?: boolean }) =>
    save(
      {
        ...s,
        roles: s.roles.map((r) => (r.role !== role ? r : { ...r, items: r.items.map((i) => (i.key !== key ? i : { ...i, level: c.level ?? i.level, required: c.level === "off" ? false : (c.required ?? i.required) })) }))
      },
      () => saveRoleNotifyAction(role, key, c)
    );

  return (
    <>
      <p className="tl-note nt-intro">
        Where each role starts. A person can change their own, except a line marked Required, which they can make louder but never quieter. Nobody is ever offered what their role may not see.
      </p>
      <div className="nt-line nt-gap">
        <span className="th-label" id="rn-escalate">Urgent alerts nobody picks up go to the admins after</span>
        <div className="t-seg" role="group" aria-labelledby="rn-escalate">
          {MINUTES.map((m) => (
            <button key={m} type="button" aria-pressed={s.escalateMinutes === m} onClick={() => void (s.escalateMinutes === m ? undefined : save({ ...s, escalateMinutes: m }, () => saveEscalateMinutesAction(m)))}>
              {m} min
            </button>
          ))}
          <button type="button" aria-pressed={s.escalateMinutes == null} onClick={() => void (s.escalateMinutes == null ? undefined : save({ ...s, escalateMinutes: null }, () => saveEscalateMinutesAction(null)))}>
            Never
          </button>
        </div>
      </div>
      <div className="nt-line nt-gap">
        <span className="th-label" id="rn-role">Role</span>
        <div className="t-seg" role="group" aria-labelledby="rn-role">
          {s.roles.map((r) => (
            <button key={r.role} type="button" aria-pressed={role === r.role} onClick={() => setRole(r.role)}>
              {ROLE_LABEL[r.role]}
            </button>
          ))}
        </div>
      </div>
      {NOTIFY_GROUPS.map((g) => {
        const rows = items.filter((i) => i.group === g.key);
        if (rows.length === 0) return null;
        return (
          <React.Fragment key={g.key}>
            <h3 className="nt-group">{g.label}</h3>
            <div className="nt-set">
              {rows.map((i) => (
                <div key={i.key}>
                  <span id={`rn-${i.key}`}>
                    {i.label}
                    {i.level !== i.standard ? <span className="nt-req">Usually {NOTIFY_LEVEL_LABEL[i.standard]}</span> : null}
                  </span>
                  <span className="nt-line">
                    <span className="t-seg" role="group" aria-labelledby={`rn-${i.key}`}>
                      {NOTIFY_LEVELS.map((l) => (
                        <button key={l} type="button" aria-pressed={i.level === l} onClick={() => void (i.level === l ? undefined : change(i.key, { level: l }))}>
                          {NOTIFY_LEVEL_LABEL[l]}
                        </button>
                      ))}
                    </span>
                    <label className="nt-check" data-off={i.level === "off" ? "true" : undefined}>
                      <input type="checkbox" aria-label={`Required: ${i.label}`} checked={i.required} disabled={i.level === "off"} onChange={(e) => void change(i.key, { required: e.target.checked })} /> Required
                    </label>
                  </span>
                </div>
              ))}
            </div>
          </React.Fragment>
        );
      })}
    </>
  );
}
