"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import React from "react";
import { createPortal } from "react-dom";
import { pauseNoticesAction, saveNotifyLevelAction, takeNoticeAction } from "@/app/(desk)/actions";
import { dateTime } from "@/lib/desk-format";
import { notifyItem, type NotifyLevel } from "@/lib/notify-catalog";
import { CHECK_EVERY_MS, CHECK_HIDDEN_MS, MAX_POPUPS, POPUP_MS, agoText, type NoticeCheck, type NoticeLine } from "@/lib/notify-prefs";
import { uiZoom } from "@/lib/ui-zoom";
import { Icon } from "./kit/icons";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";

/**
 * Telling a person as it happens (Alerts review Phase 3): the bell, what shows on screen, the sound and the computer pop-up. While a desk is open it asks /notifications/check every
 * CHECK_EVERY_MS (CHECK_HIDDEN_MS behind something else); one tab asks for all of a person's tabs and passes on what it heard. What each person is told, and how loud, the server decides
 * (src/server/tl/notices.ts); this only shows it. When it is not working it says so, in the bell.
 */

/** Anything happened on the desk: an open list may read itself again (messages/live.tsx). */
export const DESK_NEWS_EVENT = "desk:news";
/** How this person is told was changed: look again now. */
export const NOTIFY_CHANGED_EVENT = "desk:notify-changed";
/** Show a sample, the way a real one would come. */
export const NOTICE_TEST_EVENT = "desk:notice-test";

const CHANNEL = "desk-notices";
const LAST = "desk-notices:last";
/** Ids already shown on screen, and already sounded, in this browser: a second tab, or a reload, does not say it twice. */
const SHOWN = "desk-notices:shown";
const HEARD = "desk-notices:heard";
const KEEP_MS = 24 * 3_600_000;
const TICK_MS = 5_000;
const TEST_ID = "test";

/** ok: working. out: signed out. lost: the desk did not answer, twice running. */
type Working = "ok" | "out" | "lost";
type Ctx = {
  check: NoticeCheck | null;
  working: Working;
  look: (list: boolean) => void;
  setOpen: (open: boolean) => void;
  read: (ids: readonly string[]) => void;
  readAll: () => void;
};
const NoticesCtx = React.createContext<Ctx | null>(null);

function kept(key: string): Record<string, number> {
  try {
    const v = JSON.parse(window.localStorage.getItem(key) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}
function keep(key: string, ids: readonly string[]) {
  try {
    const now = Date.now();
    const next = Object.fromEntries(Object.entries(kept(key)).filter(([, at]) => now - at < KEEP_MS));
    for (const id of ids) next[id] = now;
    window.localStorage.setItem(key, JSON.stringify(next));
  } catch {
    /* storage blocked: it may be said twice, never not at all */
  }
}

// ── Sound: made here, no file. A browser plays none until the page has been clicked once. ─────────

let audio: AudioContext | null = null;
function wakeSound() {
  try {
    audio ??= new AudioContext();
    if (audio.state === "suspended") void audio.resume();
  } catch {
    /* no sound on this machine */
  }
}
/** One soft note for a pop-up, three for an urgent one. False when the browser is not letting it play. */
function sound(urgent: boolean): boolean {
  if (!audio || audio.state !== "running") return false;
  const at = audio.currentTime;
  for (let i = 0; i < (urgent ? 3 : 1); i += 1) {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    const t = at + i * 0.22;
    osc.frequency.value = urgent ? 880 : 660;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.18, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
    osc.connect(gain).connect(audio.destination);
    osc.start(t);
    osc.stop(t + 0.2);
  }
  return true;
}

export function NoticesProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [check, setCheck] = React.useState<NoticeCheck | null>(null);
  const [working, setWorking] = React.useState<Working>("ok");
  const [cards, setCards] = React.useState<NoticeLine[]>([]);
  const [soundOff, setSoundOff] = React.useState(false);
  const open = React.useRef(false);
  const mark = React.useRef<string | null>(null);
  const misses = React.useRef(0);
  /** Read on this screen: an answer already on its way when it was read does not bring it back. */
  const gone = React.useRef(new Set<string>());
  const channel = React.useRef<BroadcastChannel | null>(null);

  const read = React.useCallback((ids: readonly string[], tell = true) => {
    for (const id of ids) gone.current.add(id);
    const has = (l: NoticeLine) => l.ids.some((id) => ids.includes(id));
    setCards((xs) => xs.filter((l) => !has(l)));
    setCheck((c) => {
      if (!c) return c;
      const fewer = (c.list ?? c.pops).filter((l) => !l.read && !l.cleared && has(l)).reduce((n, l) => n + l.ids.length, 0);
      const list = c.list?.map((l) => (has(l) ? { ...l, read: true } : l));
      const pops = c.pops.filter((l) => !has(l));
      const unread = Math.max(0, c.unread - fewer);
      return { ...c, unread, urgent: list ? list.some((l) => l.level === "urgent" && !l.read && !l.cleared) : c.urgent && unread > 0, pops, ...(list ? { list } : {}) };
    });
    if (!tell) return;
    channel.current?.postMessage({ read: ids });
    const real = ids.filter((id) => id !== TEST_ID);
    if (real.length > 0) void fetch("/notifications/read", { method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: real }) }).catch(() => undefined);
  }, []);

  const go = React.useCallback(
    (l: NoticeLine) => {
      read(l.ids);
      router.push(l.href);
    },
    [read, router]
  );

  /** Outside the desk's own page: only what happened, never money or a customer (lib/notify-catalog.ts). */
  const onComputer = React.useCallback(
    (l: NoticeLine) => {
      try {
        const n = new Notification(l.what, { body: "TrueLane Dispatch", tag: l.ids[0], requireInteraction: l.level === "urgent" });
        n.onclick = () => {
          window.focus();
          n.close();
          go(l);
        };
      } catch {
        /* the browser will not show one from here */
      }
    },
    [go]
  );

  const show = React.useCallback((lines: readonly NoticeLine[]) => {
    const ids = new Set(lines.flatMap((l) => l.ids));
    setCards((xs) => [...lines, ...xs.filter((x) => !x.ids.some((id) => ids.has(id)))]);
  }, []);

  /** What an answer means for this tab. `asked`: this tab asked, so the sound and the computer pop-up are its to make. */
  const take = React.useCallback(
    (c: NoticeCheck, asked: boolean) => {
      const not = (l: NoticeLine) => !l.ids.every((id) => gone.current.has(id));
      const pops = c.pops.filter(not);
      setCheck((was) => ({ ...c, pops, list: c.list ?? was?.list }));
      setWorking("ok");
      misses.current = 0;
      if (mark.current != null && c.mark !== mark.current) window.dispatchEvent(new Event(DESK_NEWS_EVENT));
      mark.current = c.mark;

      if (asked) {
        const heard = kept(HEARD);
        const fresh = pops.filter((l) => l.ids.some((id) => heard[id] == null));
        if (fresh.length > 0) {
          keep(HEARD, fresh.flatMap((l) => l.ids));
          const want = fresh.filter((l) => c.reach[l.level === "urgent" ? "urgent" : "popup"].sound);
          if (want.length > 0) setSoundOff(!sound(want.some((l) => l.level === "urgent")));
          if ((document.hidden || !document.hasFocus()) && "Notification" in window && Notification.permission === "granted")
            for (const l of fresh.filter((x) => c.reach[x.level === "urgent" ? "urgent" : "popup"].computer).slice(0, MAX_POPUPS)) onComputer(l);
        }
      }
      // What is no longer to be told (read in another tab, or put right) leaves the screen.
      const still = new Set(pops.flatMap((l) => l.ids));
      setCards((xs) => xs.filter((l) => l.ids[0] === TEST_ID || l.ids.some((id) => still.has(id))));
      // A tab nobody is looking at shows none: they wait for one that is.
      if (document.hidden) return;
      const shown = kept(SHOWN);
      const soft = pops.filter((l) => l.level === "popup" && l.ids.some((id) => shown[id] == null));
      if (soft.length === 0) return;
      keep(SHOWN, soft.flatMap((l) => l.ids));
      show(soft);
    },
    [onComputer, show]
  );

  const look = React.useCallback(
    async (list: boolean, again = false): Promise<void> => {
      try {
        window.localStorage.setItem(LAST, String(Date.now()));
      } catch {
        /* storage blocked: every tab asks for itself */
      }
      try {
        const res = await fetch("/notifications/check", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ list }) });
        if (res.status === 401 || res.status === 403) return setWorking("out");
        if (!res.ok || res.redirected) throw new Error(String(res.status));
        const c = (await res.json()) as NoticeCheck;
        if (c.again) return again ? setWorking("out") : look(list, true);
        take(c, true);
        channel.current?.postMessage({ check: c });
      } catch {
        misses.current += 1;
        if (misses.current >= 2) setWorking("lost");
      }
    },
    [take]
  );

  React.useEffect(() => {
    const ch = "BroadcastChannel" in window ? new BroadcastChannel(CHANNEL) : null;
    channel.current = ch;
    if (ch)
      ch.onmessage = (e: MessageEvent<{ check?: NoticeCheck; read?: string[] }>) => {
        if (e.data.check) take({ ...e.data.check, list: open.current ? e.data.check.list : undefined }, false);
        if (e.data.read) read(e.data.read, false);
      };
    void look(false);
    const due = () => {
      let last = 0;
      try {
        last = Number(window.localStorage.getItem(LAST) ?? 0);
      } catch {
        /* storage blocked */
      }
      return Date.now() - last >= (document.hidden ? CHECK_HIDDEN_MS : CHECK_EVERY_MS) - 1_000;
    };
    const timer = window.setInterval(() => {
      if (due()) void look(open.current);
    }, TICK_MS);
    const back = () => {
      if (!document.hidden) void look(open.current);
    };
    const changed = () => void look(open.current);
    const wake = () => {
      wakeSound();
      setSoundOff(false);
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener(NOTIFY_CHANGED_EVENT, changed);
    window.addEventListener("pointerdown", wake);
    window.addEventListener("keydown", wake, { once: true });
    return () => {
      ch?.close();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener(NOTIFY_CHANGED_EVENT, changed);
      window.removeEventListener("pointerdown", wake);
      window.removeEventListener("keydown", wake);
    };
  }, [look, read, take]);

  // A pop-up shown with the desk closed, clicked after a desk was opened (public/sw.js): this desk goes there, and answers that it did.
  React.useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const asked = (e: MessageEvent<{ deskNotice?: { href: string; ids: string[] } }>) => {
      const n = e.data?.deskNotice;
      if (!n) return;
      e.ports[0]?.postMessage(true);
      read(n.ids);
      router.push(n.href);
    };
    navigator.serviceWorker.addEventListener("message", asked);
    navigator.serviceWorker.startMessages();
    return () => navigator.serviceWorker.removeEventListener("message", asked);
  }, [read, router]);

  React.useEffect(() => {
    const test = () => {
      const line: NoticeLine = { ids: [TEST_ID], kind: "test", level: "popup", what: "This is a test. A real one looks and sounds like this.", detail: null, by: null, href: "/notifications", at: Date.now(), read: false, cleared: false, taken: null, canTake: false };
      show([line]);
      const reach = check?.reach;
      if (reach && (reach.popup.sound || reach.urgent.sound)) setSoundOff(!sound(reach.urgent.sound));
      if (reach && (reach.popup.computer || reach.urgent.computer) && "Notification" in window && Notification.permission === "granted") onComputer(line);
    };
    window.addEventListener(NOTICE_TEST_EVENT, test);
    return () => window.removeEventListener(NOTICE_TEST_EVENT, test);
  }, [check?.reach, onComputer, show]);

  const value = React.useMemo<Ctx>(
    () => ({
      check,
      working,
      look: (list) => void look(list),
      setOpen: (o) => {
        open.current = o;
        if (o) void look(true);
      },
      read: (ids) => read(ids),
      readAll: () => {
        setCards([]);
        setCheck((c) => (c ? { ...c, unread: 0, urgent: false, pops: [], list: c.list?.map((l) => ({ ...l, read: true })) } : c));
        void fetch("/notifications/read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ all: true }) })
          .then(() => look(open.current))
          .catch(() => undefined);
      }
    }),
    [check, working, look, read]
  );

  const urgent = (check?.pops ?? []).filter((l) => l.level === "urgent");
  const all = [...urgent, ...cards];
  const more = all.length - MAX_POPUPS;
  return (
    <NoticesCtx.Provider value={value}>
      {children}
      {all.length > 0 && typeof document !== "undefined"
        ? createPortal(
            <section className="nt-cards" aria-label="Notifications">
              {all.slice(0, MAX_POPUPS).map((l) => (
                <Card key={l.ids[0]} line={l} onOpen={() => read(l.ids)} onDone={() => (l.level === "urgent" ? read(l.ids) : setCards((xs) => xs.filter((x) => x !== l)))} />
              ))}
              {more > 0 ? <p className="nt-more">and {more} more in the bell</p> : null}
              {soundOff ? <p className="nt-more">Sound is off until you click the page.</p> : null}
            </section>,
            document.body
          )
        : null}
    </NoticesCtx.Provider>
  );
}

const TONE: Partial<Record<NotifyLevel, string>> = { urgent: "bad", popup: "warn" };

/** One on screen. An urgent one stays; a pop-up goes on its own, unless it is being read. */
function Card({ line, onOpen, onDone }: { line: NoticeLine; onOpen: () => void; onDone: () => void }) {
  const urgent = line.level === "urgent";
  const [held, setHeld] = React.useState(false);
  const done = React.useRef(onDone);
  done.current = onDone;
  React.useEffect(() => {
    if (urgent || held) return;
    const t = window.setTimeout(() => done.current(), POPUP_MS);
    return () => window.clearTimeout(t);
  }, [urgent, held, line]);
  return (
    <div className="nt-card" role={urgent ? "alert" : "status"} data-level={line.level} onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)} onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}>
      <span className="t-st" data-tone={TONE[line.level]}>
        {urgent ? "Urgent" : "New"}
      </span>
      <b>{line.what}</b>
      {line.detail ? <p>{line.detail}</p> : null}
      {line.taken ? <p>{line.taken} is on it</p> : null}
      <div className="nt-acts">
        <Link href={line.href} prefetch={false} className="tl-btn sm primary" onClick={onOpen}>
          Open
        </Link>
        {line.canTake ? <TakeButton id={line.ids[0]!} /> : null}
        <button type="button" className="tl-btn sm" onClick={onDone}>
          {urgent ? "Got it" : "Dismiss"}
        </button>
      </div>
    </div>
  );
}

/** "I'm on it": says this person has it, for everyone told of it to see, and looks again. */
function TakeButton({ id }: { id: string }) {
  const toast = useToast();
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  return (
    <button
      type="button"
      className="tl-btn sm"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        const got = await tried(() => takeNoticeAction(id));
        setBusy(false);
        const why = !got.ok ? got.message : !got.value.ok ? got.value.error : null;
        toast(why ? { text: why, tone: "bad" } : { text: "You're on it. Everyone told of it sees your name.", tone: "ok" });
        window.dispatchEvent(new Event(NOTIFY_CHANGED_EVENT));
        router.refresh();
      }}>
      {busy ? "Saving…" : "I'm on it"}
    </button>
  );
}

/** The bell in the header, and its list. */
export function NoticeBell() {
  const ctx = React.useContext(NoticesCtx);
  const [open, setOpen] = React.useState(false);
  const [at, setAt] = React.useState<{ top: number; left: number } | null>(null);
  const button = React.useRef<HTMLButtonElement>(null);
  const pop = React.useRef<HTMLDivElement>(null);
  const tell = ctx?.setOpen;
  React.useEffect(() => tell?.(open), [open, tell]);

  React.useEffect(() => {
    if (!open) return;
    const r = button.current?.getBoundingClientRect();
    if (r) {
      const z = uiZoom();
      setAt({ top: r.bottom / z + 4, left: Math.max(8, Math.min(r.left / z, window.innerWidth / z - 396)) });
    }
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!pop.current?.contains(t) && !button.current?.contains(t)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && (setOpen(false), button.current?.focus());
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  if (!ctx) return null;
  const { check, working } = ctx;
  const unread = check?.unread ?? 0;
  const quiet = working !== "ok" || check?.pausedUntil != null;
  return (
    <>
      <button ref={button} type="button" className="nt-bell" data-urgent={check?.urgent ? "true" : undefined} data-quiet={quiet ? "true" : undefined} aria-expanded={open} aria-label={`Notifications, ${unread === 0 ? "none unread" : `${unread} unread`}${quiet ? ", paused" : ""}`} onClick={() => setOpen((o) => !o)}>
        <Icon name="bell" size={16} />
        {unread > 0 ? <em>{unread > 99 ? "99+" : unread}</em> : null}
        {quiet ? <small>paused</small> : null}
      </button>
      {open && typeof document !== "undefined"
        ? createPortal(
            <div ref={pop} className="nt-pop" role="group" aria-label="Notifications" style={at ?? undefined}>
              <div className="nt-head">
                <b>Notifications</b>
                {unread > 0 ? (
                  <button type="button" className="tl-btn sm" onClick={ctx.readAll}>
                    Mark all read
                  </button>
                ) : null}
              </div>
              <NotWorking working={working} pausedUntil={check?.pausedUntil ?? null} />
              {check?.list == null ? (
                working === "ok" ? <p className="nt-none">Looking.</p> : null
              ) : check.list.length === 0 ? (
                <p className="nt-none">Nothing yet. What happens on your loads shows here.</p>
              ) : (
                <NoticeRows lines={check.list} onOpen={() => setOpen(false)} />
              )}
              <div className="nt-foot">
                <Link href="/notifications" prefetch={false} className="tl-btn sm" onClick={() => setOpen(false)}>
                  See all
                </Link>
                <Link href="/settings?tab=notifications" prefetch={false} className="tl-btn sm" onClick={() => setOpen(false)}>
                  Choose what you are told
                </Link>
              </div>
            </div>,
            document.body
          )
        : null}
    </>
  );
}

/** Why nothing is coming, whenever it is not. */
function NotWorking({ working, pausedUntil }: { working: Working; pausedUntil: number | null }) {
  const toast = useToast();
  const [busy, setBusy] = React.useState(false);
  if (working === "out")
    return (
      <p className="nt-off">
        Notifications paused: you are signed out. <a href="/sign-in" className="t-linkbtn">Sign in</a>
      </p>
    );
  if (working === "lost") return <p className="nt-off">Notifications paused: the desk cannot be reached. Trying again.</p>;
  if (pausedUntil == null) return null;
  const resume = async () => {
    setBusy(true);
    const got = await tried(() => pauseNoticesAction("off"));
    setBusy(false);
    if (!got.ok || !got.value.ok) return toast({ text: got.ok ? "That did not save. Try again." : got.message, tone: "bad" });
    window.dispatchEvent(new Event(NOTIFY_CHANGED_EVENT));
  };
  return (
    <p className="nt-off">
      Paused until {dateTime(new Date(pausedUntil))}. They still wait here.{" "}
      <button type="button" className="t-linkbtn" disabled={busy} onClick={() => void resume()}>
        Turn back on
      </button>
    </p>
  );
}

/** A list of them, newest first: the bell's and the Notifications page's. */
export function NoticeRows({ lines, onOpen, now = Date.now() }: { lines: readonly NoticeLine[]; onOpen?: () => void; now?: number }) {
  const ctx = React.useContext(NoticesCtx);
  const router = useRouter();
  const toast = useToast();
  const [menu, setMenu] = React.useState<string | null>(null);
  /** Read since the list was drawn. */
  const [seen, setSeen] = React.useState<readonly string[]>([]);
  const readThese = (ids: readonly string[]) => {
    setSeen((s) => [...s, ...ids]);
    ctx?.read(ids);
  };

  const setLevel = async (kind: string, level: NotifyLevel): Promise<boolean> => {
    const got = await tried(() => saveNotifyLevelAction(kind, level));
    const why = !got.ok ? got.message : !got.value.ok ? got.value.error : null;
    if (why) {
      toast({ text: why, tone: "bad" });
      return false;
    }
    window.dispatchEvent(new Event(NOTIFY_CHANGED_EVENT));
    router.refresh();
    return true;
  };
  const stop = async (l: NoticeLine) => {
    setMenu(null);
    const label = notifyItem(l.kind)?.label ?? l.what;
    if (await setLevel(l.kind, "off")) toast({ text: `Off: ${label}. You are not told about it any more.`, tone: "ok", action: { label: "Turn back on", run: () => void setLevel(l.kind, l.level) } });
  };

  return (
    <ul className="nt-list">
      {lines.map((l) => {
        const key = l.ids[0]!;
        const fresh = !l.read && !l.cleared && !l.ids.some((id) => seen.includes(id));
        return (
          <li key={key} data-fresh={fresh ? "true" : undefined}>
            <Link
              href={l.href}
              prefetch={false}
              className="nt-row"
              onClick={() => {
                if (fresh) readThese(l.ids);
                onOpen?.();
              }}>
              <span className="nt-what">
                {fresh ? <span className="t-sq" data-tone={TONE[l.level]} title={l.level === "urgent" ? "Urgent, not read" : "Not read"} /> : null}
                {l.what}
              </span>
              {l.detail ? <span className="nt-detail">{l.detail}</span> : null}
              <span className="nt-meta" suppressHydrationWarning>
                {[l.cleared ? "Cleared" : l.level === "urgent" && fresh && !l.taken ? "Urgent" : null, l.taken ? `${l.taken} is on it` : null, agoText(l.at, now), l.by].filter(Boolean).join(" · ")}
              </span>
            </Link>
            {l.canTake ? (
              <div className="nt-take">
                <TakeButton id={key} />
              </div>
            ) : null}
            <button type="button" className="nt-dots" aria-expanded={menu === key} aria-label={`More about: ${l.what}`} onClick={() => setMenu((m) => (m === key ? null : key))}>
              …
            </button>
            {menu === key ? (
              <div className="nt-menu">
                {fresh ? (
                  <button
                    type="button"
                    className="tl-btn sm"
                    onClick={() => {
                      setMenu(null);
                      readThese(l.ids);
                    }}>
                    Mark read
                  </button>
                ) : null}
                <button type="button" className="tl-btn sm" onClick={() => void stop(l)}>
                  Stop telling me about this
                </button>
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** Marks every one read, on the Notifications page. */
export function ReadAllButton() {
  const ctx = React.useContext(NoticesCtx);
  const router = useRouter();
  return (
    <button
      type="button"
      className="tl-btn"
      disabled={(ctx?.check?.unread ?? 0) === 0}
      onClick={() => {
        ctx?.readAll();
        window.setTimeout(() => router.refresh(), 400);
      }}>
      Mark all read
    </button>
  );
}
