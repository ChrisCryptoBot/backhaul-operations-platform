import React from "react";
import { PageHead } from "@/components/desk/ui";
import { IFTA_LIMITED } from "@/server/partners/ifta-access";

/** What an IFTA page shows someone limited to some terminals: the module's head and why, nothing of the return (IFTA review M2; Chris, 2026-12-07: a page that says why). */
export function IftaRefused() {
  return <PageHead title="IFTA" sub={IFTA_LIMITED} />;
}
