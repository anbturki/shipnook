import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { APP_PORT, HTTP_STATUS, MEBIBYTE } from "../constants.ts";
import { AppError } from "../errors.ts";
import { readJson, sendProblem } from "../http.ts";
import type { Logger } from "../logger.ts";
import { type ContainerTable, tableSchema } from "./container-table.ts";
import { dial, joinTunnel, refuseTunnel } from "./tunnel.ts";

const TABLE_MAX_BYTES = 16 * MEBIBYTE;

/** For the server alone, on a Unix socket: sets the table, and opens a connection to a program. */
export function createControlServer(table: ContainerTable, logger: Logger) {
  async function setTable(request: IncomingMessage): Promise<void> {
    if (request.method !== "PUT" || request.url !== "/containers") {
      throw new AppError("not_found");
    }
    table.replace(tableSchema.parse(await readJson(request, TABLE_MAX_BYTES)));
  }

  /** The target's port is always the one programs are told to listen on. */
  async function open(target: string, client: Socket, head: Buffer) {
    const [id = ""] = target.split(":");
    const app = table.withId("app", id);
    if (app === undefined) return refuseTunnel(client, HTTP_STATUS.notFound);
    if (!table.hold(app, "in", client)) {
      return refuseTunnel(client, HTTP_STATUS.tooMany);
    }
    const upstream = await dial(app.address, APP_PORT);
    if (client.destroyed) return void upstream.destroy();
    joinTunnel(client, upstream, head);
  }

  const server = createServer((request, response) => {
    setTable(request)
      .then(() => response.writeHead(HTTP_STATUS.noContent).end())
      .catch((error) => {
        logger.warn({ err: error }, "control call refused");
        sendProblem(response, error);
      });
  });
  server.on("connect", (request: IncomingMessage, client: Socket, head) => {
    client.on("error", () => client.destroy());
    open(request.url ?? "", client, head).catch(() =>
      refuseTunnel(client, HTTP_STATUS.badGateway),
    );
  });
  return server;
}
