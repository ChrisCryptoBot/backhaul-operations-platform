import Link from "next/link";
import React from "react";
import type { Metadata } from "next";
import { Composer, MarkRead, RetryDelivery } from "@/components/desk/messages/composer";
import { LiveMessages } from "@/components/desk/messages/live";
import { Attachments, MessageText } from "@/components/desk/messages/parts";
import { LiveSearch } from "@/components/desk/kit/search-box";
import { phoneText, telHref } from "@/lib/contact";
import { EmptyState } from "@/components/desk/kit/states";
import { PageHead, Tabs } from "@/components/desk/ui";
import { arrivedLate, deliveryNote, groupByDay, snippet, stamp, THREAD_WINDOW, THREAD_WINDOW_MAX, timeLabel, windowOf } from "@/lib/messages";
import { deliveryWords, deskDelivery, type DeskDelivery } from "@/lib/driver-messages";
import { ageWords } from "@/lib/telematics";
import { failedMessageCount, linkStall } from "@/server/bridge/health";
import { getConversation, listThreadPage, startableDrivers } from "@/server/tl/messages";
import { CanGate } from "@/components/desk/kit/can-gate";
import { currentTerminal } from "@/server/tl/terminal";
import { checkAccess } from "@/server/tl/access";

export const metadata: Metadata = { title: "Messages · TrueLane" };

type Params = { driver?: string; find?: string; show?: string; more?: string; after?: string; load?: string };

/** The address of this page with what is set (blank ones left out), so a link keeps the list's filter and page, and Back walks them. */
function hrefOf(p: Partial<Record<keyof Params, string | null | undefined>>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v) q.set(k, v);
  const text = q.toString();
  return text ? `/messages?${text}` : "/messages";
}

export default async function MessagesPage({ searchParams }: { searchParams?: Params }) {
  // Conversations and who to start one with are the drivers of the terminals in view; a driver outside what the person may see is not found, whatever the address says.
  const terminal = await currentTerminal();
  const find = (searchParams?.find ?? "").trim().slice(0, 60);
  const show = searchParams?.show === "unread" ? "unread" : "all";
  const after = searchParams?.after ?? null;
  const size = windowOf(searchParams?.more);
  // Review 2.2/2.4: a page of conversations, unread first, found on the server. Q3 (Chris 2026-12-10): no conversation opens until one is picked; a dispatcher who did not pick it did not read it.
  const [page, starters, stall, notDelivered, canMessage] = await Promise.all([listThreadPage(undefined, terminal, { show, find, after }), startableDrivers(undefined, terminal, find), linkStall(), failedMessageCount(), checkAccess("message").then((a) => a.ok)]);
  const wanted = searchParams?.driver ?? null;
  const convo = wanted ? await getConversation(wanted, undefined, undefined, { window: size }) : null;
  const unreadIds = (convo?.messages ?? []).filter((m) => m.direction === "in" && !m.readAt).map((m) => m.id);
  const now = new Date();
  const listed = page.threads;
  const keep = { show: show === "unread" ? "unread" : null, find: find || null };

  return (
    <>
      <PageHead title="Messages" sub="Your conversations with drivers. A driver who connected the TrueLane app gets them on the phone; the desk keeps the record." />
      <LiveMessages />
      {/* Messages review M3: one note when the link has stopped or messages gave up; each such message also says so, with its own Retry. */}
      {stall ? (
        <p className="dq-strip" data-level="block" role="alert">
          <b>The driver link has not run for {ageWords(stall.minutes)}</b>
          <span>
            Messages wait to reach the drivers&apos; phones and theirs wait to reach the desk. This page looks on the link while it is open; the schedule that calls the link is not running.
            {notDelivered > 0 ? ` ${notDelivered} ${notDelivered === 1 ? "message was" : "messages were"} not delivered.` : ""}
          </span>
        </p>
      ) : notDelivered > 0 ? (
        <p className="dq-strip" data-level="warn" role="status">
          <b>
            {notDelivered} {notDelivered === 1 ? "message" : "messages"} not delivered
          </b>
          <span>Each says Not delivered in its conversation, with a Retry. Call the driver if it matters now.</span>
        </p>
      ) : null}
      <div className="ms">
        <aside className="ms-list" aria-label="Conversations">
          {/* One box: it narrows the conversations, and offers the drivers who have none yet. */}
          <div className="ms-find">
            <LiveSearch path="/messages" name="find" q={find} keep={{ ...(wanted ? { driver: wanted } : {}), ...(show === "unread" ? { show } : {}) }} placeholder="Find or message a driver" label="Find a driver to message" />
          </div>
          <Tabs
            label="Which conversations"
            active={show}
            items={[
              { key: "all", label: "All" },
              { key: "unread", label: "Unread", count: page.unreadThreads }
            ]}
            hrefFor={(k) => hrefOf({ driver: wanted, find: find || null, show: k === "unread" ? "unread" : null })}
          />
          {listed.length === 0 ? (
            <p className="ms-none">{find ? "No conversation with that driver." : show === "unread" ? "Nothing unread." : "No conversations yet."}</p>
          ) : (
            <ul>
              {listed.map((t) => (
                <li key={t.driverId}>
                  <Link href={hrefOf({ ...keep, after, driver: t.driverId })} aria-current={t.driverId === wanted ? "true" : undefined} className="ms-row">
                    <span className="ms-row-top">
                      <b>{t.driverName}</b>
                      {t.oldestUnreadAt ? (
                        <time dateTime={t.oldestUnreadAt.toISOString()} className="ms-waiting" title="How long the oldest unread message has waited since it reached the desk">
                          waiting {ageWords((now.getTime() - t.oldestUnreadAt.getTime()) / 60_000)}
                        </time>
                      ) : (
                        <time dateTime={t.lastAt.toISOString()}>{stamp(t.lastAt, now)}</time>
                      )}
                    </span>
                    <span className="ms-row-bottom">
                      <span className="ms-snip">
                        {t.lastDirection === "out" ? "You: " : ""}
                        {snippet(t.lastBody)}
                      </span>
                      {t.unread > 0 ? (
                        <span className="ms-unread" aria-label={`${t.unread} unread`}>
                          {t.unread}
                        </span>
                      ) : null}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {page.next ? (
            <Link className="ms-more" href={hrefOf({ ...keep, driver: wanted, after: page.next })}>
              More conversations
            </Link>
          ) : null}
          {starters.length > 0 ? (
            <details className="ms-new" open={find !== "" || listed.length === 0 || undefined}>
              <summary>
                {find ? "Start one with" : "Start a conversation"} <em>{starters.length}</em>
              </summary>
              <ul>
                {starters.map((d) => (
                  <li key={d.id}>
                    <Link href={`/messages?driver=${d.id}`} className="ms-row">
                      {d.name}
                    </Link>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </aside>

        <section className="ms-pane" aria-label={convo ? `Conversation with ${convo.driver.name}` : "Conversation"}>
          {!convo ? (
            <EmptyState icon="message" title={wanted ? "That driver is not on this desk" : listed.length === 0 && !after ? "No conversations yet" : "Pick a conversation"}>
              {wanted || listed.length > 0 ? "Choose one on the left. Unread ones are at the top." : starters.length > 0 ? "Choose a driver on the left to start one." : "Add a driver first, then start a conversation here."}
            </EmptyState>
          ) : (
            <>
              <MarkRead driverId={convo.driver.id} ids={unreadIds} />
              <header className="ms-head">
                <div>
                  <h2>{convo.driver.name}</h2>
                  <p>
                    {[convo.driver.truck, convo.driver.terminal, phoneText(convo.driver.phone)].filter(Boolean).join(" · ") || "No truck, terminal or phone on file"}
                  </p>
                </div>
                <span className="ms-head-actions">
                  {/* Review Phase 4: a copy for a dispute or an audit, for someone who answers drivers only (Chris 2026-12-10: not a viewer). */}
                  {canMessage ? (
                    <Link href={`/messages/print?driver=${convo.driver.id}`} className="tl-btn sm">
                      Print or export
                    </Link>
                  ) : null}
                  <Link href={`/drivers/${convo.driver.id}`} className="tl-btn sm">
                    Driver page
                  </Link>
                </span>
              </header>
              <div className="ms-log" role="log" aria-live="polite" tabIndex={0} aria-label="Messages">
                {convo.earlier > 0 && size < THREAD_WINDOW_MAX ? (
                  <Link className="ms-earlier" href={hrefOf({ ...keep, after, driver: convo.driver.id, more: String(size + THREAD_WINDOW) })} scroll={false}>
                    Show earlier ({convo.earlier} more)
                  </Link>
                ) : convo.earlier > 0 ? (
                  <p className="ms-none">{convo.earlier} earlier messages are kept; the newest {THREAD_WINDOW_MAX} are shown here.</p>
                ) : null}
                {convo.messages.length === 0 ? (
                  <p className="ms-none">No messages with {convo.driver.name} yet.</p>
                ) : (
                  groupByDay(convo.messages, now).map((g) => (
                    <div key={g.day} className="ms-day">
                      <div className="ms-daylabel">{g.day}</div>
                      {g.items.map((m) =>
                        m.direction === "system" ? (
                          <p key={m.id} className="ms-sys">
                            {m.body} <time dateTime={m.sentAt.toISOString()}>{timeLabel(m.sentAt)}</time>
                          </p>
                        ) : (
                          <div key={m.id} className={`ms-msg ${m.direction}`} data-unread={m.direction === "in" && !m.readAt ? "true" : undefined}>
                            <div className="ms-bubble">
                              {m.load ? (
                                <Link href={`/loads/${m.load.id}`} className="ms-load">
                                  {m.load.loadNumber ?? "Load"}
                                </Link>
                              ) : null}
                              <MessageText body={m.body} />
                              <Attachments items={m.attachments} />
                            </div>
                            <span className="ms-meta">
                              {m.direction === "out" && m.sentBy ? <span className="ms-by">{m.sentBy}</span> : null}
                              {m.direction === "in" && !m.readAt ? <span className="ms-fresh">New</span> : null}
                              {m.direction === "in" && arrivedLate(m.sentAt, m.deliveredAt) ? (
                                // Review m12: the phone's clock and the desk's, when the phone was offline a while.
                                <span>
                                  written <time dateTime={m.sentAt.toISOString()}>{timeLabel(m.sentAt)}</time> · reached the desk <time dateTime={m.deliveredAt!.toISOString()}>{stamp(m.deliveredAt!, now)}</time>
                                </span>
                              ) : (
                                <time dateTime={m.sentAt.toISOString()}>{timeLabel(m.sentAt)}</time>
                              )}
                              {m.direction === "out" ? <DeliveryState state={deskDelivery(m, convo.bridged)} sentAt={m.sentAt} now={now} messageId={m.id} /> : null}
                            </span>
                          </div>
                        )
                      )}
                    </div>
                  ))
                )}
              </div>
              {/* Review Q4 (Chris 2026-12-10): an out-of-service driver can still be written to (final pay, paperwork), and the composer says where it goes. */}
              {!convo.driver.active ? (
                <p className="ms-note t-stale" role="note">
                  <b>Out of service.</b> {convo.bridged ? "Messages still reach the phone this driver connected." : "Messages are saved on the desk only; call them for anything that matters."}
                </p>
              ) : null}
              {convo.bridged ? (
                <p className="ms-note">{deliveryNote(convo.bridged)}</p>
              ) : (
                <p className="ms-note t-stale" role="note">
                  Desk log only{convo.driver.phone ? <>: call or text <a href={telHref(convo.driver.phone)}>{phoneText(convo.driver.phone)}</a></> : null} <span>{deliveryNote(convo.bridged)}</span>
                </p>
              )}
              <CanGate caps={["message"]} banner who="A dispatcher, a driver manager or the accounting office" what="this conversation">
                <Composer driverId={convo.driver.id} driverName={convo.driver.name} loads={convo.loads} bridged={convo.bridged} pickLoad={searchParams?.load ?? null} />
              </CanGate>
            </>
          )}
        </section>
      </div>
    </>
  );
}

/**
 * Where a sent message stands: Sending (on its way to the phone link; with its age once past 15 minutes), Delivered, Read, Not delivered (with a Retry for whoever may send), or Saved
 * on the desk for a driver without the app. Read carries the positive tone, Not delivered the negative one.
 */
function DeliveryState({ state, sentAt, now, messageId }: { state: DeskDelivery; sentAt: Date; now: Date; messageId: string }) {
  return (
    <>
      {" · "}
      <span className={`ms-state ${state}`} data-state={state}>
        {deliveryWords(state, sentAt, now)}
      </span>
      {state === "failed" ? (
        <CanGate caps={["message"]}>
          <RetryDelivery messageId={messageId} />
        </CanGate>
      ) : null}
    </>
  );
}
