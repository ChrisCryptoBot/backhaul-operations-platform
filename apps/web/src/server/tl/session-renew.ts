import { cookies } from "next/headers";
import { prisma } from "@/lib/db";
import type { Role } from "@/lib/roles";
import { SESSION_COOKIE, SESSION_TTL_SECONDS } from "@/lib/session-cookie";
import { clerkSeam } from "./clerk";
import { authOn } from "./identity";
import { signSession, usableSecret, verifySession } from "./session-token";

/**
 * Keeping an open desk signed in. The desk's session lasts an hour and only opening a page made a new one, so a tab left open all shift stopped hearing anything after an hour with no word
 * (Alerts review Phase 3). The notification check calls this: while the person is still signed in to the provider and still on the desk, a session more than half used is made again. It gives
 * nobody anything they could not have by opening a page: the same two things are asked as when they sign in.
 */
export type Renewed = { token: string; /** The one they had no longer counts, so this request is still signed out; the next is not. */ lapsed: boolean };

export async function renewSession(nowMs = Date.now()): Promise<Renewed | null> {
  if (!authOn()) return null;
  const secret = process.env.DESK_SESSION_SECRET;
  const uid = clerkSeam.userId();
  if (!uid || !usableSecret(secret)) return null;
  const p = verifySession(cookies().get(SESSION_COOKIE)?.value, secret, nowMs);
  const good = p != null && p.uid === uid;
  if (good && p.exp * 1000 - nowMs > (SESSION_TTL_SECONDS * 1000) / 2) return null;
  const m = await prisma.member.findUnique({ where: { clerkUserId: uid } });
  if (!m) return null;
  return { token: signSession({ uid, ws: m.workspaceId, role: m.role as Role, name: m.name, email: m.email }, secret, nowMs), lapsed: !good };
}
