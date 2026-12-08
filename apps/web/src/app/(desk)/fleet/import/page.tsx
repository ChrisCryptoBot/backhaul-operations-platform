import Link from "next/link";
import React from "react";
import { PageHead } from "@/components/desk/ui";
import { ImportPanel } from "@/components/desk/import-panel";
import { toLocate } from "@/server/tl/import";
import { CanGate } from "@/components/desk/kit/can-gate";
import { checkAccess } from "@/server/tl/access";

export const dynamic = "force-dynamic";

/** Load a fleet's trucks from a spreadsheet saved as CSV. */
export default async function ImportTrucksPage() {
  // Only someone who may import counts the trucks still to place, and only their own terminals' (Trucks plan 1.3).
  const mayImport = (await checkAccess("dispatch")).ok;
  return (
    <>
      <PageHead title="Import trucks" sub="Add many trucks at once from a CSV. Each row is checked like the Add truck form; a name already in service, or repeated in the file, is left out.">
        <Link href="/fleet" className="tl-btn">All trucks</Link>
      </PageHead>
      <CanGate caps={["dispatch"]} banner who="A dispatcher" what="this page">
        <ImportPanel kind="trucks" toLocate={mayImport ? await toLocate() : 0} />
      </CanGate>
    </>
  );
}
