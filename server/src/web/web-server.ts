import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import type { GateClient } from "../adapters/gate-client.ts";
import type { Fleet } from "../application/fleet.ts";
import type { Hosts } from "../application/hosts.ts";
import { AppError } from "../errors.ts";
import type { Sites } from "../files/sites.ts";
import { sendProblem } from "../http.ts";
import type { Store } from "../store/store.ts";
import {
  type RelayTarget,
  refuseUpgrade,
  relay,
  relayUpgrade,
} from "./relay.ts";
import { serveSite } from "./static-site.ts";

export interface WebServerOptions {
  readonly store: Store;
  readonly hosts: Hosts;
  readonly sites: Sites;
  readonly fleet: Fleet;
  readonly gate: GateClient;
  /** `http` or `https`: what visitors use, whatever stands in front. */
  readonly protocol: string;
}

/** Shows deployments to visitors: the host name of a request says which one. */
export function createWebServer(options: WebServerOptions) {
  const { store, hosts, sites, fleet, gate, protocol } = options;

  function targetOf(request: IncomingMessage) {
    const target = hosts.targetOf(request.headers.host);
    if (target === null) throw new AppError("site_not_found");
    const { config } = store.deployment(target.deployment);
    // An earlier or a tried version is not for search engines.
    const headers: Record<string, string> = target.isProduction
      ? {}
      : { "x-robots-tag": "noindex" };
    const { deployment: id, isShared } = target;
    return { config, relayed: { id, protocol, isShared, headers } };
  }

  async function serve(request: IncomingMessage, response: ServerResponse) {
    const { config, relayed } = targetOf(request);
    const { id, headers } = relayed;
    if (config.kind === "static") {
      const notFound = config.notFound ?? "404";
      return serveSite(sites, { id, notFound, headers }, request, response);
    }
    response.on("close", fleet.use(id));
    await fleet.ensureForVisitor(id);
    await relay(gate, relayed, request, response);
  }

  async function upgrade(
    request: IncomingMessage,
    client: Socket,
    head: Buffer,
  ): Promise<void> {
    const { config, relayed } = targetOf(request);
    if (config.kind === "static") throw new AppError("method_not_allowed");
    const target: RelayTarget = relayed;
    client.on("close", fleet.use(target.id));
    await fleet.ensureForVisitor(target.id);
    await relayUpgrade(gate, target, request, client, head);
  }

  const server = createServer((request, response) => {
    serve(request, response).catch((error) => sendProblem(response, error));
  });
  server.on("upgrade", (request: IncomingMessage, client: Socket, head) => {
    client.on("error", () => client.destroy());
    upgrade(request, client, head).catch((error) =>
      refuseUpgrade(client, error),
    );
  });
  return server;
}
