import { createServer, type Socket } from "node:net";
import type { Logger } from "../logger.ts";
import type { ContainerTable } from "./container-table.ts";
import { NameLookup } from "./name-lookup.ts";
import { dial, join } from "./tunnel.ts";

const portOf = (service: string) =>
  Number(service.slice(service.lastIndexOf(":") + 1));
const hostOf = (service: string) => service.slice(0, service.lastIndexOf(":"));

/**
 * One listener for each port among the services the operator offers. The
 * caller's address says which program it is, and that program's own list says
 * where the connection goes: no byte of the caller's is read to decide.
 */
export function listenForServices(
  offered: readonly string[],
  table: ContainerTable,
  logger: Logger,
): void {
  const names = new NameLookup();

  async function serve(client: Socket, port: number): Promise<void> {
    const caller = await table.admit(client);
    const service = caller?.services.find((name) => portOf(name) === port);
    const isServed = service !== undefined && offered.includes(service);
    if (!caller || !isServed) {
      return void client.destroy();
    }
    const [address] = await names.find(caller.id, hostOf(service), client);
    if (address === undefined) return void client.destroy();
    const upstream = await dial(address, port);
    if (client.destroyed) return void upstream.destroy();
    for (const socket of [client, upstream]) socket.setKeepAlive(true);
    join(client, upstream);
  }

  for (const port of new Set(offered.map(portOf))) {
    const server = createServer((client) => {
      client.on("error", () => client.destroy());
      serve(client, port).catch((error) => {
        logger.warn({ err: error, port }, "a service does not answer");
        client.destroy();
      });
    });
    server.listen(port, "0.0.0.0");
  }
}
