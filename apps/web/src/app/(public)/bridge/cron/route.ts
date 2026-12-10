import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { BRIDGE_ENV, bridgeConfig } from "@/server/bridge/core";
import { flushBridgeOutbox, mirrorDriverStatus, pullBridgeResponses, pullDriverMessages, purgeDriverMessages } from "@/server/bridge/service";
import { pullStopEvents } from "@/server/bridge/stops";
import { mirrorLoadDocuments } from "@/server/bridge/documents";
import { mirrorDriverPay } from "@/server/bridge/pay";
import { syncDriverReceipts } from "@/server/bridge/receipts";
import { syncStatementQuestions } from "@/server/bridge/statement-questions";
import { supabaseTransport } from "@/server/bridge/transport";
import { fleetsWithLinksToPull, pullDriverLinks } from "@/server/bridge/links";
import { purgeDeliveredOutbox } from "@/server/bridge/outbox-purge";
import { markCronRun } from "@/server/bridge/health";

/**
 * The driver link's heartbeat: deliver what is waiting for the drivers' phones and read what the phones have written. Called on a schedule (every minute) by whatever runs the desk's cron, with the
 * secret in a header. It does not exist (404) until the server holds the secret and the link's keys, and a wrong secret is a plain 401 with no detail. It first reads claimed phone links (fleets
 * already linked, and fleets with a code waiting), then touches only fleets that were switched on (a bridge org set); the answer is counts, never a row, an id or a key. Open to a signed-out caller on purpose: the secret is the credential, not a session.
 */
export const dynamic = "force-dynamic";

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** For a schedule that posts (Supabase pg_cron with pg_net, a server's own cron): the secret in the `x-bridge-cron` header. */
export async function POST(req: NextRequest) {
  return run(req.headers.get("x-bridge-cron") ?? "");
}

/**
 * For Vercel cron, which calls with GET and sends the project's CRON_SECRET as `Authorization: Bearer <secret>`: set that to the same value as the link's secret. Not set up by the repo's
 * vercel.json on purpose: a schedule every minute needs a paid Vercel plan (docs/ENVIRONMENT.md).
 */
export async function GET(req: NextRequest) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
  return run(m ? m[1]!.trim() : "");
}

async function run(given: string) {
  const secret = process.env[BRIDGE_ENV.cron]?.trim();
  const cfg = bridgeConfig(process.env as Record<string, string | undefined>);
  if (!secret || !cfg) return NextResponse.json({ ok: false, error: "Not found." }, { status: 404 });
  if (!same(given, secret)) return NextResponse.json({ ok: false, error: "Not allowed." }, { status: 401 });

  const transport = supabaseTransport(cfg);
  // Phone links first (Phase 2 step 1): a driver who just typed their code is linked before this minute's deliveries, and a fleet's first link switches it onto the bridge.
  const linking = await fleetsWithLinksToPull();
  const links = { linked: 0, unlinked: 0 };
  for (const id of linking) {
    try {
      const got = await pullDriverLinks(transport, { workspaceId: id });
      links.linked += got.linked;
      links.unlinked += got.unlinked;
    } catch {
      // The link check failing for one fleet never stops the others or the deliveries below.
    }
  }
  const fleets = await prisma.workspace.findMany({ where: { bridgeOrgId: { not: null } }, select: { id: true } });
  const out = { fleets: fleets.length, delivered: 0, failed: 0, retrying: 0, read: 0, applied: 0, flagged: 0, stopEvents: 0, messages: 0, purged: 0, outboxCleared: 0, clocks: 0, documents: 0, pay: 0, receipts: 0, questions: 0, ...links };
  // One step failing (the link down for one call, a bad row) never stops the fleet's other steps, nor the other fleets (DQ review m3): each counts as one retry, and runs again next minute.
  let failedSteps = 0;
  const step = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch {
      out.retrying += 1;
      failedSteps += 1;
    }
  };
  for (const f of fleets) {
    const ws = { workspaceId: f.id };
    failedSteps = 0;
    await step(async () => {
      const sent = await flushBridgeOutbox(transport, ws);
      out.delivered += sent.delivered;
      out.failed += sent.failed;
      out.retrying += sent.retrying;
    });
    await step(async () => {
      const got = await pullBridgeResponses(transport, ws);
      out.read += got.read;
      out.applied += got.applied;
      out.flagged += got.flagged;
    });
    // Sync plan Step 2: what the driver recorded at each stop, and check calls. After the answers, so a stop event lands on a load the desk already has on the road.
    await step(async () => {
      const stopped = await pullStopEvents(transport, ws);
      out.stopEvents += stopped.applied + stopped.checkCalls;
      out.flagged += stopped.flagged;
    });
    // Phase 2 step 3: what drivers wrote, and read marks both ways. Then retention: messages read more than a day ago leave the bridge (the desk keeps the record), after the pull so the
    // last read marks are in.
    await step(async () => {
      out.messages += (await pullDriverMessages(transport, ws)).taken;
      out.purged += (await purgeDriverMessages(transport, ws)).removed;
    });
    // Phase 2 step 4: the HOS read mirror, written only when a driver's clocks changed since the last run.
    await step(async () => {
      out.clocks += (await mirrorDriverStatus(transport, ws)).written;
    });
    // Sync plan Step 4: the files on a load that its driver may see, sent and taken back as the desk stands now.
    await step(async () => {
      const filed = await mirrorLoadDocuments(transport, ws);
      out.documents += filed.sent + filed.removed;
      out.retrying += filed.failed;
    });
    // Sync plan Step 5a: each linked driver's own statements and balances.
    await step(async () => {
      const paid = await mirrorDriverPay(transport, ws);
      out.pay += paid.statements + paid.removed + paid.balances;
      out.retrying += paid.failed;
    });
    // Sync plan Step 5b: receipts in, and where each stands back out.
    await step(async () => {
      const slips = await syncDriverReceipts(transport, ws);
      out.receipts += slips.taken + slips.told;
      out.retrying += slips.waiting;
    });
    // Settlements plan Phase 6: drivers' questions about their statement lines in, and the answers back out.
    await step(async () => {
      const asked = await syncStatementQuestions(transport, ws);
      out.questions += asked.taken + asked.answered;
    });
    // DQ review m4: what was delivered to the phones more than 30 days ago leaves the outbox (failed rows, an open load's cancel and an unconfirmed message stay; outbox-purge.ts).
    await step(async () => {
      out.outboxCleared += (await purgeDeliveredOutbox(ws)).removed;
    });
    // Messages review 1.4: the schedule ran for this fleet. The Messages page and the Dispatch queue say when this stops (an open tab's own pull never stands in for it).
    await markCronRun(f.id, new Date(), failedSteps).catch(() => undefined);
  }
  return NextResponse.json({ ok: true, ...out });
}
