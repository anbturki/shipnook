import { request } from "node:http";
import type { Socket } from "node:net";
import type { ContainerRecord } from "../application/container-runtime.ts";
import { APP_PORT, HTTP_STATUS, SECOND_MS } from "../constants.ts";
import { AppError } from "../errors.ts";

const TIMEOUT_MS = 15 * SECOND_MS;

/** The gate, the one part that is on the networks of builds and programs. */
export class GateClient {
  readonly #socketPath: string;

  constructor(socketPath: string) {
    this.#socketPath = socketPath;
  }

  /** Replaces what the gate knows; it forgets everything when it restarts. */
  setContainers(containers: readonly ContainerRecord[]): Promise<void> {
    const table = containers.map(({ role, id, address, services }) => ({
      role,
      id,
      address,
      services,
    }));
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          socketPath: this.#socketPath,
          method: "PUT",
          path: "/containers",
          timeout: TIMEOUT_MS,
        },
        (response) => {
          response.resume();
          if (response.statusCode === HTTP_STATUS.noContent) resolve();
          else reject(new Error(`The gate answered ${response.statusCode}`));
        },
      );
      outgoing.on("timeout", () => outgoing.destroy(new Error("No answer")));
      outgoing.on("error", reject);
      outgoing.end(JSON.stringify(table));
    });
  }

  /** A connection to a deployment's program. */
  connect(id: string): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const fail = () => reject(new AppError("app_not_answering"));
      const outgoing = request({
        socketPath: this.#socketPath,
        method: "CONNECT",
        path: `${id}:${APP_PORT}`,
        timeout: TIMEOUT_MS,
      });
      outgoing.on("connect", (response, socket: Socket, head) => {
        if (response.statusCode !== HTTP_STATUS.ok) {
          socket.destroy();
          return fail();
        }
        if (head.length > 0) socket.unshift(head);
        socket.setTimeout(0);
        resolve(socket);
      });
      outgoing.on("response", fail);
      outgoing.on("timeout", () => outgoing.destroy());
      outgoing.on("error", fail);
      outgoing.on("close", fail);
      outgoing.end();
    });
  }
}
