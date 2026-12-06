import { NextResponse } from "next/server";
import { refreshLoadPaths } from "@/server/tl/refresh-loads";
import { UPLOAD_MAX_BYTES, UPLOAD_MAX_TEXT, checkAttachment } from "@/lib/attachments";
import { guardRoute } from "@/server/tl/access";
import { addLoadDocument } from "@/server/tl/documents";
import { currentActor } from "@/server/tl/identity";

/**
 * Keep a file on a load. A route and not a server action, so a document never waits behind one. Up to 4 MB (the platform refuses a request over 4.5 MB before the desk sees it,
 * lib/attachments.ts UPLOAD_MAX_BYTES). The file is judged by its own bytes (its real type, its size, a picture's location removed) before anything is kept.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const denied = await guardRoute("documents");
  if (denied) return denied;
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ ok: false, error: "That could not be read. Try again." }, { status: 400 });
  }
  const text = (k: string) => {
    const v = form.get(k);
    return typeof v === "string" ? v : "";
  };
  const file = form.get("file");
  if (typeof file === "string" || !file || file.size === 0) return NextResponse.json({ ok: false, error: "Choose a file." }, { status: 400 });
  if (file.size > UPLOAD_MAX_BYTES) return NextResponse.json({ ok: false, error: `That file is over ${UPLOAD_MAX_TEXT}. A scan at 150 dpi, or a photo of each page, fits.` }, { status: 400 });
  const checked = checkAttachment(file.name, file.type, new Uint8Array(await file.arrayBuffer()));
  if (!checked.ok) return NextResponse.json({ ok: false, error: checked.error }, { status: 400 });
  const out = await addLoadDocument(text("loadId"), text("kind"), checked, new Date(), undefined, currentActor(), text("stopId") || null, text("toDriver") === "1");
  if (!out.ok) return NextResponse.json(out, { status: 400 });
  refreshLoadPaths();
  return NextResponse.json(out);
}
