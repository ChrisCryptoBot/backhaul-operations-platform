import { NextResponse, type NextRequest } from "next/server";
import { DEMO_COOKIE } from "@/lib/demo-session";
import { DEVICE_COOKIE } from "@/lib/push";
import { SESSION_COOKIE } from "@/lib/session-cookie";
import { forgetPushDevice } from "@/server/tl/push-devices";

/** The end of signing out: the provider has ended its session (or, in the demo, there never was one), and this removes the desk's own cookie and the demo cookie and goes to the sign-in page. This browser is told nothing with the desk closed after it (Alerts review Phase 7). Safe for anyone to open. */
export async function GET(req: NextRequest) {
  const device = req.cookies.get(DEVICE_COOKIE)?.value;
  // Signing out is never held up by it.
  if (device) await forgetPushDevice(device).catch(() => undefined);
  const res = NextResponse.redirect(new URL("/sign-in", req.url));
  res.cookies.set(SESSION_COOKIE, "", { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 0 });
  res.cookies.set(DEMO_COOKIE, "", { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 0 });
  res.cookies.set(DEVICE_COOKIE, "", { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 0 });
  return res;
}
