import { createHash } from "node:crypto";
import { prisma } from "@/lib/db";
import { emailList, invoiceEmailText, SENT_VIA_LABEL, isSentVia } from "@/lib/invoicing";
import type { Terminals } from "@/lib/scope";
import { emailRefusalText, switchedOff } from "@/lib/spend";
import { buildPacket } from "@/server/partners/factoring-packet";
import { factoringPrint } from "@/server/partners/factoring-terms";
import { recordAudit } from "./audit";
import { getInvoice, invoiceInScope } from "./invoicing";
import { invoicePdf } from "./invoice-pdf";
import { allowedFor } from "./scope";
import { claimUsage, releaseUsage } from "./usage";
import { currentWorkspaceId } from "./workspace";

/**
 * Email an invoice to the customer from the desk (Invoices review 2.3), through Resend. Its own setup, not the alert emails': RESEND_API_KEY plus INVOICE_FROM_EMAIL, the address invoices
 * come from (a domain verified on Resend). NOTIFY_TO_EMAIL is the desk's alerts and plays no part. Until both are set the button falls back to the PDF and the person's own email, and says why.
 *
 * The PDF always goes. The packet (the PDF, rate confirmation, proof of delivery and receipts in one file) goes when ticked and when it fits: Resend takes 40 MB an email after Base64, which
 * grows a file by a third, so the attachments stay under INVOICE_EMAIL_LIMIT_BYTES; above it the PDF goes alone and the result says so. Reply-to is the company email on Settings.
 *
 * Refused on a void invoice. A factored one goes only when the factoring terms say who to pay (the PDF prints the notice of assignment from them), and only after the person confirms that
 * the customer must pay the factor. Each email is claimed against the spend ceiling first (lib/spend.ts, resend_invoice). The idempotency key is the invoice, its send count and what is sent,
 * so a double click makes one email and a deliberate resend makes another. Success marks it sent by email (2.2) and is in the audit log.
 */
const ENDPOINT = "https://api.resend.com/emails";
const TIMEOUT_MS = 20_000;
/** What the attachments may weigh before Base64: 40 MB after it, less room for the body and headers. */
export const INVOICE_EMAIL_LIMIT_BYTES = 28 * 1024 * 1024;

type Env = Record<string, string | undefined>;
type Fetch = typeof fetch;

const ADDRESS = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

/** Whether the desk can email invoices, and if not why, in words for the person at the button. */
export function invoiceEmailSetup(env: Env = process.env): { ok: true; key: string; from: string } | { ok: false; why: string } {
  if (switchedOff("resend_invoice", env.DESK_SERVICES_OFF)) return { ok: false, why: "Emailing invoices is switched off on this desk." };
  const key = env.RESEND_API_KEY?.trim();
  const from = env.INVOICE_FROM_EMAIL?.trim() ?? "";
  const bare = /<([^>]+)>\s*$/.exec(from)?.[1]?.trim() ?? from;
  if (!key) return { ok: false, why: "Emailing invoices is not set up on this desk yet: the server has no Resend key." };
  if (!ADDRESS.test(bare)) return { ok: false, why: "Emailing invoices is not set up on this desk yet: the server has no address to send invoices from (INVOICE_FROM_EMAIL)." };
  return { ok: true, key, from };
}

export type EmailInvoiceInput = { to?: unknown; withPacket?: unknown; confirmFactored?: unknown; message?: unknown };
export type EmailInvoiceResult =
  | { ok: true; number: string; to: string[]; packet: "attached" | "too_big" | "none" }
  | { ok: false; error: string; code?: "not_configured" | "confirm_factored" | "refused" };

const FACTORED = (s: string) => s !== "none" && s !== "rejected";
const hash = (x: string) => createHash("sha256").update(x).digest("hex").slice(0, 12);
/** "Acme Freight <billing@acme.com>" from a bare address, so the customer sees who it is from. */
const fromLine = (from: string, company: string) => (from.includes("<") ? from : `${company.replace(/[<>",;\r\n]/g, " ").trim().slice(0, 80) || "Invoices"} <${from}>`);
const toBase64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

export async function emailInvoice(
  invoiceId: string,
  input: EmailInvoiceInput,
  now = new Date(),
  workspaceId = currentWorkspaceId(),
  allowed?: Terminals,
  deps: { fetch?: Fetch; env?: Env } = {}
): Promise<EmailInvoiceResult> {
  const setup = invoiceEmailSetup(deps.env ?? process.env);
  if (!setup.ok) return { ok: false, error: setup.why, code: "not_configured" };
  const scope = await allowedFor(workspaceId, allowed);
  const rec = await prisma.invoice.findFirst({
    where: { id: invoiceId, workspaceId, kind: "invoice" },
    select: {
      id: true,
      number: true,
      status: true,
      supplementOfId: true,
      factoringStatus: true,
      emailCount: true,
      sentAt: true,
      sentVia: true,
      sentTo: true,
      billToEmail: true,
      loads: { select: { loadId: true, load: { select: { loadNumber: true } } } },
      lines: { select: { loadId: true } },
      supplementOf: { select: { loads: { select: { loadId: true } } } }
    }
  });
  if (!rec || !(await invoiceInScope(rec.id, workspaceId, scope))) return { ok: false, error: "That invoice does not exist." };
  if (rec.status === "void") return { ok: false, error: `${rec.number} was taken back. A void invoice is not sent.`, code: "refused" };

  const to = emailList(input.to ?? rec.billToEmail ?? "");
  if (to.bad) return { ok: false, error: "One of the addresses is not an email address. Separate several with commas (five at most)." };
  if (to.list.length === 0) return { ok: false, error: "Say who it goes to: the customer's accounts payable email. Save it on the customer to have it filled in next time." };

  // The factor collects a factored invoice: it goes only with the notice saying so, and the person confirms it.
  const factored = FACTORED(rec.factoringStatus);
  const print = factored ? await factoringPrint(workspaceId) : null;
  if (factored && !print?.remitTo && !print?.noaText) {
    return { ok: false, error: `${rec.number} is with the factor, and the factoring terms do not say where the customer pays. An admin adds the remit-to or the notice in Settings, Factoring terms, first.`, code: "refused" };
  }
  if (factored && input.confirmFactored !== true) return { ok: false, error: `${rec.number} is with the factor. Confirm that the customer must pay the factor, not you.`, code: "confirm_factored" };

  // The sheet's own view: the PDF and the email say the same amount, due date and loads.
  const supplemental = rec.supplementOfId != null;
  const leadLoad = rec.loads[0]?.loadId ?? rec.lines.find((l) => l.loadId)?.loadId ?? rec.supplementOf?.loads[0]?.loadId ?? null;
  const key = supplemental ? rec.id : leadLoad;
  if (!key) return { ok: false, error: "That invoice has no load to print it from." };
  const [inv, pdf] = await Promise.all([getInvoice(key, workspaceId, scope), invoicePdf(key, workspaceId, scope)]);
  if (!inv || !pdf) return { ok: false, error: "The invoice PDF could not be made. Open the invoice and try again." };

  const files: Array<{ filename: string; content: string }> = [{ filename: pdf.filename, content: toBase64(pdf.bytes) }];
  let packet: "attached" | "too_big" | "none" = "none";
  if (input.withPacket === true) {
    if (!leadLoad) return { ok: false, error: "That invoice has no load, so it has no packet. Untick the packet to send the invoice alone." };
    const p = await buildPacket(leadLoad, workspaceId, scope, { invoiceId: supplemental ? rec.id : undefined });
    if (!p.ok) return { ok: false, error: `The packet could not be made: ${p.error} Untick the packet to send the invoice alone.` };
    if (pdf.bytes.length + p.bytes.length > INVOICE_EMAIL_LIMIT_BYTES) packet = "too_big";
    else {
      files.push({ filename: p.filename, content: toBase64(p.bytes) });
      packet = "attached";
    }
  }

  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { name: true, phone: true, email: true } });
  const company = ws?.name ?? inv.issuer;
  const message = typeof input.message === "string" ? input.message : null;
  const { subject, text } = invoiceEmailText({
    company,
    phone: ws?.phone ?? null,
    number: rec.number,
    loadNumbers: inv.loads.map((x) => x.number ?? "").filter(Boolean),
    poNumber: inv.poNumber ?? null,
    amount: inv.balance,
    due: inv.due ?? null,
    withPacket: packet === "attached",
    factor: factored && print ? { name: print.factor ?? "the factoring company", remitTo: print.remitTo, noaText: print.noaText } : null,
    message
  });
  const replyTo = ws?.email && ADDRESS.test(ws.email.trim()) ? ws.email.trim() : null;

  const claim = await claimUsage("resend_invoice", { workspaceId, now });
  if (!claim.ok) return { ok: false, error: emailRefusalText(claim.reason), code: "refused" };

  // Same invoice, same send count, same email: one email, however many clicks. A changed address or packet is a new email.
  const idem = `invoice-${rec.id}-${rec.emailCount}-${hash([to.list.join(","), packet, subject, message ?? ""].join("|"))}`;
  const doFetch = deps.fetch ?? fetch;
  let failure: string | null = null;
  try {
    const res = await doFetch(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${setup.key}`, "idempotency-key": idem },
      body: JSON.stringify({ from: fromLine(setup.from, company), to: to.list, subject, text, attachments: files, ...(replyTo ? { reply_to: replyTo } : {}) }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!res.ok) failure = await resendFailure(res);
  } catch (e) {
    failure = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? "Resend did not answer in time. It may still go out: look at the invoice in a minute before sending again." : "Resend could not be reached. Nothing was sent. Try again in a minute.";
  }
  if (failure) {
    await releaseUsage(claim);
    return { ok: false, error: failure };
  }

  const sentTo = to.list.join(", ").slice(0, 200);
  await prisma.$transaction(async (tx) => {
    // The send count moves once per email: a second click that reached Resend with the same key found it already sent, and records nothing twice.
    const moved = await tx.invoice.updateMany({ where: { id: rec.id, emailCount: rec.emailCount }, data: { sentAt: now, sentVia: "email", sentTo, emailCount: rec.emailCount + 1 } });
    if (moved.count === 0) return;
    const lead = rec.loads[0] ?? null;
    await recordAudit(
      {
        entity: "invoice",
        entityId: rec.id,
        action: "invoice_sent",
        loadId: lead?.loadId ?? leadLoad,
        loadNumber: lead?.load.loadNumber ?? null,
        summary: `${rec.number} ${rec.sentAt ? "emailed again" : "emailed"} to ${sentTo}${packet === "attached" ? " with the packet" : packet === "too_big" ? " (the packet was too large to attach)" : ""}`,
        before: { Sent: rec.sentAt ? `${isSentVia(rec.sentVia) ? SENT_VIA_LABEL[rec.sentVia] : (rec.sentVia ?? "Other")}${rec.sentTo ? `, ${rec.sentTo}` : ""}` : "Not sent" },
        after: { Sent: `Email, ${sentTo}` },
        at: now,
        workspaceId
      },
      tx
    );
  });
  return { ok: true, number: rec.number, to: to.list, packet };
}

/** Resend's refusal in words. Its own message is shown for a 422 (an address or attachment it will not take); keys and limits are said plainly. */
async function resendFailure(res: Response): Promise<string> {
  let said = "";
  try {
    const body = (await res.json()) as { message?: unknown };
    if (typeof body?.message === "string") said = body.message.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "").slice(0, 200);
  } catch {
    /* no body */
  }
  if (res.status === 401 || res.status === 403) return "Resend refused the desk's key. Nothing was sent. The server's Resend key or sending domain needs checking.";
  if (res.status === 409) return "That email is already on its way, or was changed while sending. Look at the invoice in a minute before sending again.";
  if (res.status === 429) return "Resend is limiting how fast the desk sends, or its daily allowance is used. Nothing was sent. Try again later.";
  if (res.status === 422 || res.status === 400) return `Resend would not send it${said ? `: ${said}` : ""}. Nothing was sent.`;
  return "Resend could not send it right now. Nothing was sent. Try again in a minute.";
}
