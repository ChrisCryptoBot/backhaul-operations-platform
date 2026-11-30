import { notQuote } from "@/lib/quote-status";
import { prisma } from "@/lib/db";
import { currentWorkspaceId } from "./workspace";
import { terminalFilter, type Terminals, terminalIs } from "@/lib/scope";
import { inTerminal } from "./terminal-sql";
import { periodText } from "@/lib/settlement";
import { usd } from "@/lib/desk-format";
import { num } from "./convert";

/**
 * The header search: loads, drivers, brokers and cities that match what was typed.
 * A driver, broker or city opens the Loads screen filtered to it (/loads?q=...), a load opens the load.
 */
export type SearchHit = { kind: "load" | "driver" | "broker" | "city" | "statement"; label: string; sub: string; href: string };

const filterHref = (text: string) => `/loads?q=${encodeURIComponent(text)}`;

/** Only what is in the terminals in view: loads on their trucks or drivers (or not placed yet), their drivers, and the customers and cities on those loads. */
/**
 * `statements`: the person may see driver pay (billing_details). Settlements plan 5.2 (N-37): their pay statements are found by number (ST-0042) or by driver, inside the same terminals; anyone
 * else gets none, so a statement number never shows to a role that cannot open it.
 */
export async function searchDesk(raw: string, workspaceId = currentWorkspaceId(), terminals: Terminals = null, opts: { statements?: boolean } = {}): Promise<SearchHit[]> {
  const q = raw.trim();
  if (q.length < 2) return [];
  const has = (field: string) => ({ [field]: { contains: q, mode: "insensitive" as const } });
  const here = inTerminal(terminals);
  const mine = terminals == null ? {} : { terminal: terminalFilter(terminals) };

  const [loads, drivers, brokers, lanes, statements] = await Promise.all([
    prisma.load.findMany({
      where: {
        workspaceId,
        deletedAt: null,
        ...notQuote,
        AND: [
          here,
          {
            OR: [
              has("loadNumber"),
              has("rateConNumber"),
              has("proNumber"),
              has("poNumber"),
              has("bolNumber"),
              has("brokerName"),
              has("originAddress"),
              has("destinationAddress")
            ]
          }
        ]
      },
      orderBy: [{ scheduledDate: "desc" }, { createdAt: "desc" }],
      take: 6
    }),
    prisma.driver.findMany({ where: { workspaceId, ...mine, OR: [has("name"), has("phone")] }, orderBy: { name: "asc" }, take: 4 }),
    prisma.load.groupBy({ by: ["brokerName"], where: { workspaceId, deletedAt: null, ...notQuote, ...has("brokerName"), AND: [here] }, _count: { _all: true }, orderBy: { brokerName: "asc" }, take: 4 }),
    prisma.load.findMany({ where: { workspaceId, deletedAt: null, ...notQuote, AND: [here, { OR: [has("originAddress"), has("destinationAddress")] }] }, select: { originAddress: true, destinationAddress: true }, take: 300 }),
    opts.statements
      ? prisma.settlement.findMany({
          where: { workspaceId, ...(terminals == null ? {} : { driver: terminalIs(terminals) }), OR: [has("number"), { driver: has("name") }] },
          select: { id: true, number: true, status: true, periodStart: true, periodEnd: true, total: true, driver: { select: { name: true } } },
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          take: 5
        })
      : Promise.resolve([])
  ]);

  const needle = q.toLowerCase();
  const cities = [...new Set(lanes.flatMap((l) => [l.originAddress, l.destinationAddress]).filter((c): c is string => !!c && c.toLowerCase().includes(needle)))].sort().slice(0, 4);

  return [
    ...loads.map((l): SearchHit => ({ kind: "load", label: l.loadNumber ?? "Load", sub: `${l.originAddress ?? "?"} → ${l.destinationAddress ?? "?"} · ${l.brokerName ?? "no customer"}`, href: `/loads/${l.id}` })),
    ...drivers.map((d): SearchHit => ({ kind: "driver", label: d.name, sub: "Their loads", href: filterHref(d.name) })),
    ...brokers.filter((b) => b.brokerName).map((b): SearchHit => ({ kind: "broker", label: b.brokerName!, sub: `${b._count._all} ${b._count._all === 1 ? "load" : "loads"}`, href: filterHref(b.brokerName!) })),
    ...cities.map((c): SearchHit => ({ kind: "city", label: c, sub: "Loads to or from here", href: filterHref(c) })),
    ...statements.map((s): SearchHit => ({ kind: "statement", label: s.number, sub: `${s.driver.name} · ${periodText(s.periodStart.toISOString().slice(0, 10), s.periodEnd.toISOString().slice(0, 10))} · ${s.status === "draft" ? "draft" : s.status === "void" ? "void" : usd(num(s.total), 2)}`, href: `/settlements/${s.id}` }))
  ];
}
