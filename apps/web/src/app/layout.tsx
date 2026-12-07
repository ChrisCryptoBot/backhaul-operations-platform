import "./terminal.css";
import "./globals.css";
import "./legacy-flat.css";
import type { Metadata } from "next";
import { Barlow, Barlow_Condensed, IBM_Plex_Mono, IBM_Plex_Sans } from "next/font/google";
import { ClerkProvider } from "@clerk/nextjs";
import React from "react";
import { authOn } from "@/server/tl/identity";

// Figures and labels are set in Plex Mono (tabular, so a column of money lines up to the digit); sentences in Plex Sans.
const plexMono = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-plex-mono", display: "swap" });
const plexSans = IBM_Plex_Sans({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-plex-sans", display: "swap" });
// The desk's one interface style, the TrueLane app's, uses the phone app's type: Barlow for text and figures, Barlow Condensed for headings and labels.
const barlow = Barlow({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-barlow", display: "swap" });
const barlowCondensed = Barlow_Condensed({ subsets: ["latin"], weight: ["400", "600"], variable: "--font-barlow-condensed", display: "swap" });

export const metadata: Metadata = {
  title: "Dispatch · TrueLane",
  description: "A dispatcher's desk built on TrueLane's data model."
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  // One look: the TrueLane app style, dark (Chris, 2026-12-06: the Cockpit and its Night/Day themes are gone). terminal.css keys the app tokens and curves off data-ui="app" over the
  // night base, so both attributes are fixed here.
  const page = (
    <html lang="en" data-ui="app" data-theme="night" className={`${plexMono.variable} ${plexSans.variable} ${barlow.variable} ${barlowCondensed.variable}`}>
      <body>{children}</body>
    </html>
  );
  // The provider is mounted only when sign-in is on; with it off nothing of it runs.
  return authOn() ? <ClerkProvider publishableKey={process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? process.env.CLERK_PUBLISHABLE_KEY}>{page}</ClerkProvider> : page;
}
