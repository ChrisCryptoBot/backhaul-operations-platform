import Link from "next/link";
import React from "react";
import { LEVEL_LABEL, whenWords } from "@/lib/alerts";
import type { AlertGroup } from "@/lib/alert-groups";
import type { AlertAction } from "./alert-bits";
import { RowLink } from "./ui";

/** Loads named on a line before "all 43". */
const NAMED = 8;
/** Loads with their own words shown before the rest are one press away. */
const SAID = 3;

/**
 * The to-do list: each problem once. On one load (or driver, trailer, the fleet), the whole row opens it. On several that all say the same, the loads are named on the line. On several that each say their own, the first few are listed under it.
 * Each load is listed most urgent first, with its time ("Pickup 3 h ago") when `now` is given (Alerts review 6.1).
 */
export function AlertGroups({ groups, allHref, action, now }: { groups: AlertGroup[]; allHref: (g: AlertGroup) => string; action?: AlertAction; now?: number }) {
  const when = (l: AlertGroup["loads"][number]) => (now == null ? null : whenWords(l.when, now));
  return (
    <div className="al-list">
      {groups.map((g) => {
        const one = g.loads.length === 1 ? g.loads[0]! : null;
        const own = g.loads.some((l) => l.detail != null);
        if (one)
          return (
            <div key={g.key} className="al row-open" data-level={g.level}>
              <span className="lvl">{LEVEL_LABEL[g.level]}</span>
              <div>
                <RowLink href={one.href}>{one.detail ?? g.title}</RowLink>
                <div className="who">
                  {one.who}
                  {when(one) ? ` · ${when(one)}` : null}
                </div>
              </div>
              {action?.({ key: one.key, code: g.code, loadId: one.loadId, loadNumber: one.loadNumber })}
              <i className="row-go" aria-hidden="true">›</i>
            </div>
          );
        return (
          <div key={g.key} className="al many" data-level={g.level}>
            <span className="lvl">{LEVEL_LABEL[g.level]}</span>
            <div>
              {g.title}
              {own ? (
                <ul className="al-own">
                  {g.loads.slice(0, SAID).map((l) => (
                    <li key={l.key}>
                      <Link href={l.href}>{l.who}</Link> <span>{l.detail}</span>
                      {when(l) ? <span className="al-when">{when(l)}</span> : null}
                      {action?.({ key: l.key, code: g.code, loadId: l.loadId, loadNumber: l.loadNumber })}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="who al-loads">
                  {g.loads.slice(0, NAMED).map((l) => (
                    <span key={l.key} className="al-ld">
                      <Link href={l.href}>{l.who}</Link>
                      {when(l) ? <span className="al-when">{when(l)}</span> : null}
                      {action?.({ key: l.key, code: g.code, loadId: l.loadId, loadNumber: l.loadNumber })}
                    </span>
                  ))}
                </div>
              )}
            </div>
            {g.loads.length > (own ? SAID : NAMED) ? (
              <Link href={allHref(g)} className="tl-btn ghost sm">
                All {g.loads.length}
              </Link>
            ) : (
              <span className="al-n">{g.count}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}
