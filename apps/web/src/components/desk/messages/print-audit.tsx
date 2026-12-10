"use client";

import React from "react";
import { auditThreadPrintAction } from "@/app/(desk)/actions";

/**
 * Says to the audit log that the conversation was printed or saved as a PDF (Messages review Phase 4, Chris 2026-12-10). It listens for the browser starting to print, so the button and
 * the browser's own Print (Ctrl+P) both count. One row a print: the dialog opening and closing again is one.
 */
export function PrintAudit({ driverId, from, to }: { driverId: string; from: string; to: string }) {
  React.useEffect(() => {
    let last = 0;
    const said = () => {
      const now = Date.now();
      if (now - last < 2000) return;
      last = now;
      void auditThreadPrintAction(driverId, from, to).catch(() => undefined);
    };
    window.addEventListener("beforeprint", said);
    return () => window.removeEventListener("beforeprint", said);
  }, [driverId, from, to]);
  return null;
}
