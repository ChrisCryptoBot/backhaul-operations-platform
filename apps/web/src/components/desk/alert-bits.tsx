import React from "react";
import { LEVEL_LABEL, RULES, alertHref, alertWho, topLevel, whenWords, type Alert, type AlertCode } from "@/lib/alerts";
import { RowLink } from "./ui";

/** A small coloured dot for a table row: the most serious alert on the load, with every message as its tooltip. */
export function AlertDot({ alerts }: { alerts: Alert[] | undefined }) {
  const level = topLevel(alerts);
  if (!level || !alerts) return null;
  const text = alerts.map((a) => a.message).join(" ");
  return <span className={`al-dot ${level}`} title={text} role="img" aria-label={`${LEVEL_LABEL[level]} alert: ${text}`} />;
}

/** The button a person gets on an alert they can settle where they read it; null for the rest. */
export type AlertAction = (a: { key: string; code: AlertCode; loadId: string | null; loadNumber: string | null }) => React.ReactNode;

/** The alerts one by one. With `withLoad` each names its load (or its driver, trailer or the fleet) and the row opens it. */
export function AlertList({ alerts, withLoad, action, now }: { alerts: Alert[]; withLoad?: boolean; action?: AlertAction; now?: number }) {
  return (
    <div className="al-list">
      {alerts.map((a) => {
        const rule = RULES.find((r) => r.code === a.code)?.title ?? a.code;
        const inner = (
          <>
            <span className="lvl">{LEVEL_LABEL[a.level]}</span>
            <div>{a.message}</div>
            {action?.(a)}
          </>
        );
        return withLoad ? (
          <div key={a.key} className="al row-open" data-level={a.level}>
            <span className="lvl">{LEVEL_LABEL[a.level]}</span>
            <div>
              <RowLink href={alertHref(a)}>{a.message}</RowLink>
              <div className="who">
                {alertWho(a)} · {rule}
                {now != null && whenWords(a.when, now) ? ` · ${whenWords(a.when, now)}` : null}
              </div>
            </div>
            {action?.(a)}
            <i className="row-go" aria-hidden="true">›</i>
          </div>
        ) : (
          <div key={a.key} className="al" data-level={a.level}>
            {inner}
          </div>
        );
      })}
    </div>
  );
}
