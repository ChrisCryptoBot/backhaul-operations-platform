// Pop-ups with the desk closed (Alerts review Phase 7). The browser runs this by itself when the desk's server has something to say to a person on this browser (src/server/tl/push-devices.ts).
// It shows what it was sent and opens the desk when that is clicked. It keeps nothing and never touches the desk's own pages or requests.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

/** A place on this desk, or its notifications list for anything else. */
const placeOn = (href) => {
  try {
    const u = new URL(href, self.location.origin);
    return typeof href === "string" && u.origin === self.location.origin ? u.pathname + u.search + u.hash : "/notifications";
  } catch {
    return "/notifications";
  }
};

self.addEventListener("push", (event) => {
  let m = {};
  try {
    m = event.data.json() || {};
  } catch {
    // Not one of ours to read; a browser that was told to show something must still show something.
  }
  const ids = Array.isArray(m.ids) ? m.ids.filter((x) => typeof x === "string") : [];
  event.waitUntil(
    self.registration.showNotification(typeof m.title === "string" && m.title ? m.title : "Something new on the desk", {
      body: "TrueLane Dispatch",
      // The same name the open desk gives it (components/desk/notifier.tsx), so one never shows beside the other.
      tag: ids[0] || m.href || "desk",
      renotify: true,
      requireInteraction: m.urgent === true,
      data: { href: placeOn(m.href), ids }
    })
  );
});

/** An open desk goes there itself, as its own pop-up would, keeping what was being typed; it answers when it does. A window that does not answer is not a desk, or is asleep. */
const goesThere = (client, data) =>
  new Promise((done) => {
    const line = new MessageChannel();
    const late = setTimeout(() => done(false), 800);
    line.port1.onmessage = () => {
      clearTimeout(late);
      done(true);
    };
    client.postMessage({ deskNotice: data }, [line.port2]);
  });

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || { href: "/notifications", ids: [] };
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      // One a person is looking at before one behind it. Only one is asked, so two do not both go.
      const client = windows.find((w) => w.visibilityState === "visible") || windows[0];
      if (client) {
        // Focusing first: a window behind others may be asleep.
        const front = await client.focus().catch(() => client);
        if (await goesThere(front, data)) return;
      }
      const reading = data.ids.length === 0 ? null : fetch("/notifications/read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: data.ids }) }).catch(() => undefined);
      await self.clients.openWindow(data.href);
      await reading;
    })()
  );
});
