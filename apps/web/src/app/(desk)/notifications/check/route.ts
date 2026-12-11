import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { DEVICE_COOKIE } from "@/lib/push";
import { SESSION_COOKIE } from "@/lib/session-cookie";
import { bridgeConfig } from "@/server/bridge/core";
import { pullAnswersNow, pullMessagesNow } from "@/server/bridge/live";
import { supabaseTransport } from "@/server/bridge/transport";
import { checkAccess, guardRoute } from "@/server/tl/access";
import { checkNotices, noticePerson } from "@/server/tl/notices";
import { pushAwayIfDue, seePushDevice } from "@/server/tl/push-devices";
import { renewSession } from "@/server/tl/session-renew";
import { SESSION_COOKIE_OPTIONS } from "@/server/tl/session-token";
import { syncSignalsIfStale } from "@/server/tl/signals";

/**
 * What an open desk asks every few seconds (src/components/desk/notifier.tsx). It keeps the sign-in alive, brings in what the drivers' phones have sent and what the alert rules now say, each
 * on the limit it already has however many desks ask, and answers with what this person should be told. A part that fails is left for the next look: the answer is never held up by it.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const renewed = await renewSession();
  const send = (body: object, init?: ResponseInit) => {
    const res = NextResponse.json(body, init);
    if (renewed) res.cookies.set(SESSION_COOKIE, renewed.token, SESSION_COOKIE_OPTIONS());
    return res;
  };
  // Their session had run out, so this request is still signed out: it carries the new one back, and the desk asks again.
  if (renewed?.lapsed) return send({ ok: true, again: true });
  const denied = await guardRoute("read");
  if (denied) return denied;

  const cfg = bridgeConfig(process.env as Record<string, string | undefined>);
  if (cfg) {
    const t = supabaseTransport(cfg);
    if ((await checkAccess("dispatch")).ok) await pullAnswersNow(t).catch(() => undefined);
    if ((await checkAccess("message")).ok) await pullMessagesNow(t).catch(() => undefined);
  }
  await syncSignalsIfStale().catch(() => undefined);

  const person = await noticePerson();
  if (!person) return NextResponse.json({ ok: false, error: "You are not on this desk." }, { status: 403 });
  const body = (await req.json().catch(() => null)) as { list?: unknown } | null;
  const here = cookies().get(DEVICE_COOKIE)?.value;
  const [answer] = await Promise.all([
    checkNotices(person, new Date(), { list: body?.list === true }),
    here ? seePushDevice(person, here).catch(() => undefined) : null,
    // A teammate whose desk is closed hears from whoever's is open.
    pushAwayIfDue(person.workspaceId).catch(() => undefined)
  ]);
  return send(answer);
}
