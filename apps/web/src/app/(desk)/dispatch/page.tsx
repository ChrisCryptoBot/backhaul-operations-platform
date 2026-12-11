import Link from "next/link";
import React from "react";
import { listBoardRows, readBoardLoads, type BoardRow } from "@/server/tl/queries";
import { currentTerminal } from "@/server/tl/terminal";
import { getAlerts } from "@/server/tl/alerts";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { checkAccess } from "@/server/tl/access";
import { alertsByLoad, alertsFor, topLevel, type Alert } from "@/lib/alerts";
import { Card, PageHead, RowLink } from "@/components/desk/ui";
import { AssignButton } from "@/components/desk/assign-modal";
import { SendButton } from "@/components/desk/send-button";
import { AnswerForDriver, RetryDelivery } from "@/components/desk/answer-for-driver";
import { RecallForm } from "@/components/desk/recall-form";
import { DiscrepancyForm, ReceiveOnOpen } from "@/components/desk/relay-forms";
import { EmptyState } from "@/components/desk/kit/states";
import { dockTime, miles, shortDate, stopTime, usd } from "@/lib/desk-format";
import { ageWords } from "@/lib/telematics";
import { recalledLoads, type RecalledLoad } from "@/server/tl/assignment-events";
import { RECALL_LABELS, recallDeliveryText } from "@/lib/recall-reasons";
import { openHandoffs, type OpenHandoff } from "@/server/tl/relay";
import { HANDOFF_STATE_LABEL, OUTGOING_NEXT_LABEL, handoffLevel, waitWords, type HandoffState, type OutgoingNext } from "@/lib/relay";
import { NEEDS_ORDER, QUEUE_CHIP, floorSignal, queueColumnOf, type QueueColumn } from "@/lib/dispatch-queue";
import { recallAction, receiveRelayAction, receiveOptionsAction, discrepancyRelayAction } from "@/app/(desk)/actions";
import { LiveRefresh } from "@/components/desk/live-refresh";
import { linkStall } from "@/server/bridge/health";
import { LiveForm } from "@/components/desk/live-form";
import { filterParams, isFiltered, passes, readQueueFilter } from "@/lib/dispatch-filter";
import { workspaceTimezone } from "@/server/tl/zone";
import { dateKeyOf } from "@/lib/shifts";
import { shiftFlagsFor } from "@/server/tl/shifts";

export const metadata = { title: "Dispatch queue · TrueLane" };

/**
 * One signal per load: the most serious thing the alert rules say about it, else the verdict when it is not a plain "covers your cost", else
 * nothing. A load that is fine does not need a word.
 */
function Signal({ r, alerts, seesPay }: { r: BoardRow; alerts: Alert[] | undefined; seesPay: boolean }) {
  const level = topLevel(alerts);
  const worst = level && level !== "info" ? alerts!.find((a) => a.level === level) : null;
  if (worst) return <span className={`dq-sig ${worst.level}`}>{worst.message}</span>;
  if (r.verdict === "needs_fuel") return <span className="dq-sig warn">Needs fuel price</span>;
  // The gap to the floor is margin: the figure only with billing_details (lib/dispatch-queue.ts floorSignal).
  const floor = floorSignal(r, seesPay);
  return floor ? <span className={`dq-sig ${floor.level}`}>{floor.text}</span> : null;
}

const minutesSince = (d: Date | null | undefined, now: number) => (d ? Math.max(0, (now - d.getTime()) / 60_000) : 0);

/** The state of a row, as a dot and a word (never a coloured edge): which of Needs a driver it is, or where a sent offer is. */
function Chip({ col, r, now }: { col: QueueColumn; r: BoardRow; now: number }) {
  if (col === "sent") {
    const a = r.assignment;
    const age = ageWords(minutesSince(a?.dispatchedAt, now));
    if (!r.driverLinked) return <span className="tl-chip warn">No app · sent {age} ago</span>;
    if (a?.bridgeError) return <span className="tl-chip warn">Not on the phone yet · {age}</span>;
    if (a?.bridgeSyncedAt) return <span className="tl-chip">On the phone · {age}</span>;
    return <span className="tl-chip">Going to the phone · {age}</span>;
  }
  if (col === "declined") return <span className="tl-chip warn">{QUEUE_CHIP.declined}{r.driverName ? ` by ${r.driverName}` : ""}</span>;
  if (col === "ready_to_send") return <span className="tl-chip">{QUEUE_CHIP.ready_to_send}{r.driverName ? ` · ${r.driverName}` : ""}</span>;
  if (col === "no_driver") return <span className="tl-chip">{QUEUE_CHIP.no_driver}</span>;
  return null;
}

/** What the freight is, in one line: the customer, the equipment and weight, and how many stops when it is more than a pickup and a delivery. */
function What({ r }: { r: BoardRow }) {
  const parts = [r.brokerName, r.equipment ? r.equipment.replace(/_/g, " ") : null, r.weightLbs ? `${r.weightLbs.toLocaleString("en-US")} lb` : null, r.stopCount > 2 ? `${r.stopCount} stops` : null].filter(Boolean);
  return parts.length > 0 ? <div className="tl-sub cut">{parts.join(" · ")}</div> : null;
}

/** One load in a column: which and for how much, where and when, what it is, the one thing to know, and the next step. The load number opens it; the buttons act without opening it. */
function Row({ r, col, alerts, may, seesPay, recall, now, offDuty }: { r: BoardRow; col: QueueColumn; alerts: Alert[] | undefined; may: boolean; seesPay: boolean; recall?: RecalledLoad; now: number; /** The driver is off duty on a coming stop (Schedules). */ offDuty?: { words: string } }) {
  const label = r.loadNumber ?? "This load";
  const onRoad = r.status === "in_progress";
  return (
    <li className="dq-row row-open">
      <div className="dq-top">
        <span>
          <RowLink href={`/loads/${r.id}`}>{r.loadNumber ?? "Load"}</RowLink> <span className="dq-rate">{usd(r.grossRevenue)}</span>
        </span>
        {onRoad && r.deliveryAt ? (
          <span className="tl-sub" title={stopTime(r.deliveryAt, r.deliveryZone)}>Delivers {dockTime(r.deliveryAt, r.deliveryZone)}</span>
        ) : (
          <span className="tl-sub" title={r.pickupAt ? stopTime(r.pickupAt, r.pickupZone) : undefined}>{r.pickupAt ? dockTime(r.pickupAt, r.pickupZone) : shortDate(r.scheduledDate)}</span>
        )}
      </div>
      <div className="dq-lane">
        <span className="cut">
          {r.origin} → {r.destination} · {miles(r.totalMiles)}
        </span>
        {r.driverName && col !== "declined" && col !== "ready_to_send" ? <span>{r.driverName}</span> : null}
      </div>
      <What r={r} />
      {offDuty && r.driverName ? (
        <div className="tl-sub">
          <span className="dq-sig warn" title={`${r.driverName}: ${offDuty.words} See Schedules.`}>Off duty that day</span>
        </div>
      ) : null}
      {recall ? (
        <div className="tl-sub">
          <span className="dq-sig warn">Recalled{recall.code ? ` · ${RECALL_LABELS[recall.code]}` : ""}{recall.driverName ? ` · was ${recall.driverName}` : ""}</span>
          <div>{recallDeliveryText(recall.delivery)}</div>
          {recall.note ? <div>“{recall.note}”</div> : null}
        </div>
      ) : null}
      {col === "declined" && r.assignment?.declineNote ? <div className="tl-sub">“{r.assignment.declineNote}”{r.assignment.respondedAt ? ` · ${ageWords(minutesSince(r.assignment.respondedAt, now))} ago` : ""}</div> : null}
      <div className="dq-foot">
        <span className="dq-who">
          <Chip col={col} r={r} now={now} />
          <Signal r={r} alerts={alerts} seesPay={seesPay} />
        </span>
        {may ? <RowActions r={r} col={col} label={label} /> : <span className="row-go" aria-hidden="true">›</span>}
      </div>
    </li>
  );
}

/** The next step for the row, done in place. Only for someone who may dispatch; the server refuses everyone else anyway. */
function RowActions({ r, col, label }: { r: BoardRow; col: QueueColumn; label: string }) {
  if (col === "no_driver") return <AssignButton loadId={r.id} loadNumber={label} />;
  if (col === "declined") return <AssignButton loadId={r.id} loadNumber={label} label="Pick another" />;
  if (col === "ready_to_send")
    return (
      <span className="dq-acts">
        <AssignButton loadId={r.id} loadNumber={label} label="Change" />
        <SendButton loadId={r.id} loadNumber={label} />
      </span>
    );
  if (col === "sent")
    return (
      <span className="dq-acts">
        {!r.driverLinked ? <AnswerForDriver loadId={r.id} loadNumber={label} driverName={r.driverName ?? "the driver"} /> : r.assignment?.bridgeError ? <RetryDelivery loadId={r.id} loadNumber={label} /> : null}
        <AssignButton loadId={r.id} loadNumber={label} label="Change driver" />
      </span>
    );
  // Accepted and not yet picked up: the driver can still be changed (a reason is asked) or recalled (a no-show, a breakdown). On the road it is a handoff, from the load.
  if (col === "moving" && r.status === "accepted" && r.driverName)
    return (
      <span className="dq-acts">
        <AssignButton loadId={r.id} loadNumber={label} label="Change driver" />
        <RecallForm action={recallAction} loadId={r.id} driverName={r.driverName} loadNumber={label} accepted />
      </span>
    );
  return <span className="row-go" aria-hidden="true">›</span>;
}

/** A load a driver dropped at a relay point, waiting in the yard for its next driver: handed over from here, with the same form as on the load. */
function HandoffRow({ h, may }: { h: OpenHandoff; may: boolean }) {
  const level = handoffLevel(h, new Date());
  return (
    <li className="dq-row row-open">
      <div className="dq-top">
        <RowLink href={`/loads/${h.load.id}`}>{h.load.loadNumber ?? "Load"}</RowLink>
        <span className="tl-sub">{waitWords(h.waitedMinutes)} waiting</span>
      </div>
      <div className="tl-sub">{h.badge}</div>
      <div className="tl-sub">
        {h.outDriverName ?? "The driver"} left it{h.locationSlot ? ` at spot ${h.locationSlot}` : ""}{h.trailerNumber ? ` · trailer ${h.trailerNumber}` : ""}
        {h.outgoingNext ? ` · they ${OUTGOING_NEXT_LABEL[h.outgoingNext as OutgoingNext]?.toLowerCase() ?? h.outgoingNext}` : ""}
      </div>
      <div className="dq-foot">
        <span className="dq-who">
          {h.discrepancyFlagged && !h.ackAt ? <span className="dq-sig block">Something was reported wrong</span> : level ? <span className={`dq-sig ${level}`}>{HANDOFF_STATE_LABEL[h.state as HandoffState]}, getting long</span> : <span className="tl-sub">{HANDOFF_STATE_LABEL[h.state as HandoffState]}</span>}
        </span>
        {may ? (
          <span className="dq-acts">
            {h.state === "dropped" ? <DiscrepancyForm action={discrepancyRelayAction} loadId={h.load.id} handoffId={h.id} location={h.locationName ?? "the handoff"} /> : null}
            {/* The drivers and trucks are read when Receive is pressed (DQ review M4), with pay decided on the server. */}
            <ReceiveOnOpen
              options={receiveOptionsAction}
              action={receiveRelayAction}
              loadId={h.load.id}
              handoff={{ id: h.id, type: h.type, locationName: h.locationName, tractorOutId: h.tractorOutId, tractorOutName: h.tractorOutName, sealNumber: h.sealNumber }}
              blockedByDiscrepancy={h.state === "disputed"}
            />
          </span>
        ) : null}
      </div>
    </li>
  );
}

const time = (d: Date | null | undefined) => d?.getTime() ?? Infinity;
/** Soonest first, by the time the row shows: the first stop's window for a load still to be picked up, the last stop's for one on the road. */
const bySoonest = (a: BoardRow, b: BoardRow) => time(a.pickupAt ?? a.scheduledDate) - time(b.pickupAt ?? b.scheduledDate);
const byMoving = (a: BoardRow, b: BoardRow) => time(a.status === "in_progress" ? a.deliveryAt : (a.pickupAt ?? a.scheduledDate)) - time(b.status === "in_progress" ? b.deliveryAt : (b.pickupAt ?? b.scheduledDate));

/** Loads shown in each column at a time; a big fleet has hundreds waiting. "Show more" adds this many (the soonest are first, so what matters is on top). */
const COLUMN_STEP = 30;

export default async function DispatchPage({ searchParams }: { searchParams?: { needs?: string; sent?: string; road?: string; yard?: string; q?: string; day?: string; state?: string; eq?: string } }) {
  const ws = currentWorkspaceId();
  const terminal = await currentTerminal();
  // The open loads are read once for the board and the alerts both (DQ review M6: at 2,000 open loads each read was about a second).
  const open = readBoardLoads(ws, "open", terminal);
  // Schedules plan Phase 3 (Q5 = A): the loads whose driver is off duty on a coming stop, read from the same open loads (only their drivers' schedules are added).
  const [rows, { alerts: everyAlert }, dispatchAccess, quoteAccess, waiting, stall, offDuty] = await Promise.all([listBoardRows(ws, "open", terminal, open), getAlerts(new Date(), ws, "open", terminal, open), checkAccess("dispatch"), checkAccess("quote"), openHandoffs(ws, terminal), linkStall(ws), open.then((l) => shiftFlagsFor(l, Date.now(), ws))]);
  const now = Date.now();
  // The filters live in the address, so they survive a refresh and a trip elsewhere and back. The day is the carrier's.
  const filter = readQueueFilter(searchParams);
  const filtered = isFiltered(filter);
  const tz = await workspaceTimezone(ws);
  const keyOf = (ms: number) => dateKeyOf(ms, tz);
  const today = keyOf(now);
  const tomorrow = keyOf(now + 86_400_000);
  // A viewer, a driver manager or the accounting office reads this page; the buttons that change a driver are only for someone the server would let do it.
  const mayAssign = dispatchAccess.ok;
  // Margin only for someone who may see pay (billing_details), whether or not they may assign (the accounting office reads this page too): the rate against the floor is shown in words
  // to everyone else. The Receive form asks the server itself.
  const seesPay = (await checkAccess("billing_details")).ok;
  const inYard = new Set(waiting.map((h) => h.loadId));
  const equipments = [...new Set(rows.map((r) => r.equipment).filter((e): e is string => e != null))].sort();
  const placed = rows.filter((r) => passes(r, filter, now, keyOf, today, tomorrow)).map((r) => ({ r, col: queueColumnOf(r, inYard.has(r.id)) }));
  const needsAll = placed.filter((p) => p.col === "no_driver" || p.col === "ready_to_send" || p.col === "declined");
  // A load whose last move was a recall is pinned first: someone was taken off it, and it should not sit quietly among the rest. Then a driver's no, then nobody, then ready to go.
  const recalls = await recalledLoads(
    needsAll.map((p) => p.r.id),
    ws
  );
  // The state filter narrows Needs a driver only: the other columns are one state each.
  const inState = (p: (typeof needsAll)[number]) => !filter.state || (filter.state === "recalled" ? recalls.has(p.r.id) : p.col === filter.state && !recalls.has(p.r.id));
  const needs = needsAll.filter(inState).sort((x, y) => Number(recalls.has(y.r.id)) - Number(recalls.has(x.r.id)) || (NEEDS_ORDER[x.col!] ?? 9) - (NEEDS_ORDER[y.col!] ?? 9) || bySoonest(x.r, y.r));
  const sent = placed.filter((p) => p.col === "sent").sort((x, y) => bySoonest(x.r, y.r));
  const road = placed.filter((p) => p.col === "moving").sort((x, y) => byMoving(x.r, y.r));
  // The alerts are said once, on the Alerts page and on each load below; here they are a count and a way in, so the three columns are what is on screen.
  // Only what this person would find behind the link: what a customer owes is for someone with figures (Chris, Invoices Q-1A).
  const seesAr = (await checkAccess("figures")).ok;
  const alerts = alertsFor(everyAlert, seesAr);
  const byLoad = alertsByLoad(alerts);
  const blocks = alerts.filter((a) => a.level === "block");
  const warns = alerts.filter((a) => a.level === "warn");
  const unsent = blocks.filter((a) => a.code === "PICKUP_NO_DRIVER").length;
  const clashes = blocks.filter((a) => a.code === "DOUBLE_BOOKED" || a.code === "TRUCK_DOUBLE_BOOKED").length;
  const silent = blocks.filter((a) => a.code === "SENT_NO_ANSWER").length;
  const other = blocks.length - unsent - clashes - silent;
  const shownOf = (param: string | undefined) => Math.max(COLUMN_STEP, Math.min(Number.parseInt(param ?? "", 10) || COLUMN_STEP, 5_000));
  const limits = { needs: shownOf(searchParams?.needs), sent: shownOf(searchParams?.sent), road: shownOf(searchParams?.road), yard: shownOf(searchParams?.yard) };
  const moreHref = (column: keyof typeof limits) => {
    const u = new URLSearchParams(filterParams(filter));
    for (const [k, v] of Object.entries({ ...limits, [column]: limits[column] + COLUMN_STEP })) if (v > COLUMN_STEP) u.set(k, String(v));
    return `/dispatch?${u.toString()}`;
  };
  // The yard is in the order the loads were left there, so its first rows are the ones waiting longest.
  const More = ({ column, total }: { column: keyof typeof limits; total: number }) =>
    total > limits[column] ? (
      <p className="tl-note u-mt10">
        The {column === "yard" ? "longest waiting" : "soonest"} {limits[column]} of {total}. <Link href={moreHref(column)} scroll={false}>Show {Math.min(COLUMN_STEP, total - limits[column])} more</Link>
      </p>
    ) : null;
  const counts = { declined: needs.filter((p) => p.col === "declined").length, ready: needs.filter((p) => p.col === "ready_to_send").length };

  return (
    <>
      <LiveRefresh pull={mayAssign} />
      <PageHead title="Dispatch queue" sub="What needs a driver, what is waiting on an answer, and what is moving. Soonest first.">
        {quoteAccess.ok ? <Link href="/quote" className="tl-btn ghost">Price an offer</Link> : null}
      </PageHead>

      {stall && mayAssign ? (
        <p className="dq-strip" data-level="block" role="alert">
          <b>The driver link has not run for {ageWords(stall.minutes)}</b>
          <span>Offers wait to reach the drivers&apos; phones and their answers wait to come back. This page looks on the link itself while it is open; the schedule that calls the link is not running.</span>
        </p>
      ) : null}

      {blocks.length + warns.length > 0 ? (
        <p className="dq-strip row-open" data-level={blocks.length > 0 ? "block" : "warn"} role="status">
          <b>{blocks.length > 0 ? `${blocks.length} to fix before they go out` : `${warns.length} to look at soon`}</b>
          <span>
            {[
              unsent > 0 ? `${unsent} ${unsent === 1 ? "pickup" : "pickups"} with no driver sent` : null,
              silent > 0 ? `${silent} ${silent === 1 ? "pickup" : "pickups"} close with no answer` : null,
              clashes > 0 ? `${clashes} on overlapping loads` : null,
              other > 0 ? `${other} other` : null,
              blocks.length > 0 && warns.length > 0 ? `${warns.length} more to look at soon` : null
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          <RowLink href={blocks.length > 0 ? "/alerts?level=block" : "/alerts?level=warn"}>See them in Alerts</RowLink>
          <i className="row-go" aria-hidden="true">›</i>
        </p>
      ) : null}

      {waiting.length > 0 ? (
        <Card title={`Awaiting handoff · ${waiting.length}`} className="tl-card">
          <ul className="dq">
            {waiting.slice(0, limits.yard).map((h) => (
              <HandoffRow key={h.id} h={h} may={mayAssign} />
            ))}
          </ul>
          <More column="yard" total={waiting.length} />
        </Card>
      ) : null}

      <div className="dt-toolbar">
        <LiveForm path="/dispatch" label="Filter the queue" className="audit-filters">
          <input type="search" name="q" defaultValue={filter.q} placeholder="Load, PO, BOL, customer, city or driver…" aria-label="Search the queue" autoComplete="off" className="audit-q" />
          <select name="day" defaultValue={filter.day ?? ""} aria-label="Pickup day">
            <option value="">Any pickup day</option>
            <option value="overdue">Pickup passed</option>
            <option value="today">Today</option>
            <option value="tomorrow">Tomorrow</option>
          </select>
          <select name="state" defaultValue={filter.state ?? ""} aria-label="Needs a driver">
            <option value="">Every load that needs a driver</option>
            <option value="no_driver">Nobody on it</option>
            <option value="ready_to_send">Ready to send</option>
            <option value="declined">Declined</option>
            <option value="recalled">Recalled</option>
          </select>
          <select name="eq" defaultValue={filter.eq ?? ""} aria-label="Equipment">
            <option value="">Any equipment</option>
            {equipments.map((e) => (
              <option key={e} value={e}>{e.replace(/_/g, " ")}</option>
            ))}
          </select>
        </LiveForm>
        {isFiltered(filter) ? <Link href="/dispatch" className="tl-btn ghost">Clear filters</Link> : null}
      </div>

      <div className="tl-cols dq-cols">
        <Card title={`Needs a driver · ${needs.length}${counts.declined + counts.ready > 0 ? ` (${[counts.declined ? `${counts.declined} declined` : null, counts.ready ? `${counts.ready} ready to send` : null].filter(Boolean).join(", ")})` : ""}`}>
          {needs.length === 0 ? (
            <EmptyState icon="check" title={filtered ? "Nothing matches" : "Nothing waiting"}>{filtered ? "No load that needs a driver matches these filters." : "Every load has a driver."}</EmptyState>
          ) : (
            <ul className="dq">
              {needs.slice(0, limits.needs).map((p) => (
                <Row key={p.r.id} r={p.r} col={p.col!} alerts={byLoad.get(p.r.id)} may={mayAssign} seesPay={seesPay} recall={recalls.get(p.r.id)} now={now} offDuty={offDuty.get(p.r.id)} />
              ))}
            </ul>
          )}
          <More column="needs" total={needs.length} />
        </Card>
        <Card title={`Sent, waiting · ${sent.length}`}>
          {sent.length === 0 ? (
            <EmptyState icon="dispatch" title={filtered ? "Nothing matches" : "Nothing out for an answer"}>{filtered ? "No sent load matches these filters." : "Loads you send appear here until the driver answers."}</EmptyState>
          ) : (
            <ul className="dq">
              {sent.slice(0, limits.sent).map((p) => (
                <Row key={p.r.id} r={p.r} col="sent" alerts={byLoad.get(p.r.id)} may={mayAssign} seesPay={seesPay} now={now} offDuty={offDuty.get(p.r.id)} />
              ))}
            </ul>
          )}
          <More column="sent" total={sent.length} />
        </Card>
        <Card title={`Accepted and moving · ${road.length}`}>
          {road.length === 0 ? (
            <EmptyState icon="trucks" title={filtered ? "Nothing matches" : "Nothing on the road"}>{filtered ? "No moving load matches these filters." : "Accepted loads show here until they are delivered."}</EmptyState>
          ) : (
            <ul className="dq">
              {road.slice(0, limits.road).map((p) => (
                <Row key={p.r.id} r={p.r} col="moving" alerts={byLoad.get(p.r.id)} may={mayAssign} seesPay={seesPay} now={now} offDuty={offDuty.get(p.r.id)} />
              ))}
            </ul>
          )}
          <More column="road" total={road.length} />
        </Card>
      </div>
    </>
  );
}
