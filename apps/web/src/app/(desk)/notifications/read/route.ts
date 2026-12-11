import { NextResponse } from "next/server";
import { guardRoute } from "@/server/tl/access";
import { noticePerson, readAllNotices, readNotices } from "@/server/tl/notices";

/** This person has read these notices, or all of them. A route and not a server action, so opening one can say so and move to its page at the same time. */
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const denied = await guardRoute("read");
  if (denied) return denied;
  const person = await noticePerson();
  if (!person) return NextResponse.json({ ok: false, error: "You are not on this desk." }, { status: 403 });
  const body = (await req.json().catch(() => null)) as { ids?: unknown; all?: unknown } | null;
  if (body?.all === true) await readAllNotices(person);
  else if (Array.isArray(body?.ids)) await readNotices(person, body.ids.filter((x): x is string => typeof x === "string"));
  return NextResponse.json({ ok: true });
}
