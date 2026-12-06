"use client";

import React from "react";
import { forgetAllRateCons } from "@/lib/quote-file-store";

/**
 * On the sign-in page: whoever was here last signed out (both sign-outs, the provider's and the demo's, end at /auth/leave, which sends here), or was never signed in. The rate
 * confirmations a quote kept in this browser go, so the next person on this computer does not find someone else's documents. Typed drafts are not touched here: they are kept by desk
 * and person (kit/use-draft.tsx), and are the person's own to come back to.
 */
export function ForgetKeptFiles() {
  React.useEffect(() => {
    void forgetAllRateCons();
  }, []);
  return null;
}
