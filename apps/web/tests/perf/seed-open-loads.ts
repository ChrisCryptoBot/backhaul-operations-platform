import { Prisma, type PrismaClient } from "@prisma/client";

/** The open loads of a big fleet, for the speed tests: 2,000 across every column of the Dispatch queue and 20 waiting in a yard. Numbered DQP-… and removed by `removeOpenLoads`. */
export const PREFIX = "DQP-";
export const LOADS = 2_000;
export const HANDOFFS = 20;
/** The fleet the review sized the queue for (DQ review M6): 500 trucks with about four open loads each. */
const TRUCKS = 500;

export const removeOpenLoads = (client: PrismaClient) => client.load.deleteMany({ where: { loadNumber: { startsWith: PREFIX } } });

export async function seedOpenLoads(client: PrismaClient, ws: string) {
  await removeOpenLoads(client);
  const trucks = await client.vehicle.findMany({ where: { workspaceId: ws, archivedAt: null }, select: { id: true }, take: TRUCKS, orderBy: { name: "asc" } });
  const drivers = await client.driver.findMany({ where: { workspaceId: ws, active: true }, select: { id: true }, orderBy: { name: "asc" } });
  const day = 24 * 3600_000;
  const now = Date.now();
  // The columns, in the shares a busy afternoon has: nobody yet, picked, declined, sent, accepted, on the road.
  const kind = (i: number) => (i < 500 ? "none" : i < 800 ? "ready" : i < 900 ? "declined" : i < 1300 ? "sent" : i < 1700 ? "accepted" : "rolling");
  await client.load.createMany({
    data: Array.from({ length: LOADS }, (_, i) => ({
      workspaceId: ws,
      loadNumber: `${PREFIX}${i}`,
      vehicleId: trucks[i % trucks.length]!.id,
      status: kind(i) === "accepted" ? "accepted" : kind(i) === "rolling" ? "in_progress" : "draft",
      quotedRevenue: 1500,
      loadedMiles: 400,
      originAddress: "Dallas, TX",
      destinationAddress: "Tulsa, OK"
    }))
  });
  const loads = await client.load.findMany({ where: { loadNumber: { startsWith: PREFIX } }, select: { id: true, loadNumber: true } });
  const index = (n: string | null) => Number((n ?? "").slice(PREFIX.length));
  await client.stop.createMany({
    data: loads.flatMap((l) => {
      const at = now + (index(l.loadNumber) % 7) * day;
      return [
        { loadId: l.id, stopSequence: 1, stopType: "pickup", addressString: "Dallas, TX", lat: 32.78, lng: -96.8, timeWindowEarliest: new Date(at), timeWindowLatest: new Date(at + 2 * 3600_000) },
        { loadId: l.id, stopSequence: 2, stopType: "delivery", addressString: "Tulsa, OK", lat: 36.15, lng: -95.99, timeWindowEarliest: new Date(at + 8 * 3600_000), timeWindowLatest: new Date(at + 10 * 3600_000) }
      ];
    })
  });
  const status: Record<string, string> = { ready: "draft", declined: "declined", sent: "dispatched", accepted: "accepted", rolling: "accepted" };
  await client.assignment.createMany({
    data: loads
      .filter((l) => kind(index(l.loadNumber)) !== "none")
      .map((l) => ({ loadId: l.id, driverId: drivers[index(l.loadNumber) % drivers.length]!.id, payKind: "cpm", payRate: new Prisma.Decimal(0.5), status: status[kind(index(l.loadNumber))]! }))
  });
  // The handoffs: loads on the road whose driver left them in a yard.
  const rolling = loads.filter((l) => kind(index(l.loadNumber)) === "rolling").slice(0, HANDOFFS);
  await client.handoff.createMany({
    data: rolling.map((l, i) => ({ workspaceId: ws, loadId: l.id, type: "drop_hook", reason: "planned", state: "dropped", outLegSeq: 1, locationName: "Dallas yard", droppedAt: new Date(now - (i + 1) * 3600_000) }))
  });
}
