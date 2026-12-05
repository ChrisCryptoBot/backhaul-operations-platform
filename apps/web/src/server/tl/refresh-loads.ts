import { revalidatePath } from "next/cache";

/** Every screen a change to a load shows on, drawn again: the actions (refreshLoads) and the routes that change a load outside them (the document upload) use the same list. */
export function refreshLoadPaths(): void {
  for (const path of ["/loads", "/dispatch", "/planner", "/alerts", "/audit", "/kpi", "/invoices", "/customers", "/lanes"]) revalidatePath(path);
  revalidatePath("/", "layout");
}
