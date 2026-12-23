import { type IncomingMessage, request } from "node:http";
import type { Socket } from "node:net";
import { text } from "node:stream/consumers";
import { HTTP_STATUS } from "../constants.ts";

/** Engine 28.0, the first with bridge networks that leave the host without an address on them. */
const API_VERSION = "v1.48";
const CALL_TIMEOUT_MS = 60_000;
const PULL_IDLE_TIMEOUT_MS = 120_000;

export class DockerError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DockerError";
    this.status = status;
  }
}

interface EngineCall {
  readonly query?: Readonly<Record<string, string>>;
  readonly json?: unknown;
  readonly timeoutMs?: number;
}

function messageOf(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && "message" in parsed) {
      return String(parsed.message);
    }
  } catch {
    return body;
  }
  return body;
}

const isSuccess = (response: IncomingMessage) =>
  (response.statusCode ?? 0) < HTTP_STATUS.badRequest;

async function refuse(response: IncomingMessage): Promise<never> {
  const body = await text(response);
  throw new DockerError(response.statusCode ?? 0, messageOf(body));
}

/** Calls the Docker Engine API over its socket. */
export class DockerEngine {
  readonly #socketPath: string;

  constructor(socketPath: string) {
    this.#socketPath = socketPath;
  }

  #open(method: string, path: string, call: EngineCall) {
    const query = new URLSearchParams(call.query);
    const body = call.json === undefined ? "" : JSON.stringify(call.json);
    return {
      body,
      options: {
        socketPath: this.#socketPath,
        method,
        path: `/${API_VERSION}${path}?${query}`,
        headers: {
          host: "docker",
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
    };
  }

  #send(
    method: string,
    path: string,
    call: EngineCall,
  ): Promise<IncomingMessage> {
    const { body, options } = this.#open(method, path, call);
    const timeout = call.timeoutMs ?? CALL_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const outgoing = request({ ...options, timeout }, resolve);
      outgoing.on("timeout", () =>
        outgoing.destroy(new Error("The Docker Engine did not answer in time")),
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  }

  async call(
    method: string,
    path: string,
    call: EngineCall = {},
  ): Promise<string> {
    const response = await this.#send(method, path, call);
    return isSuccess(response) ? text(response) : refuse(response);
  }

  async read<T>(path: string, query?: EngineCall["query"]): Promise<T> {
    return JSON.parse(await this.call("GET", path, { query })) as T;
  }

  async stream(
    path: string,
    query?: EngineCall["query"],
  ): Promise<IncomingMessage> {
    const response = await this.#send("GET", path, { query });
    return isSuccess(response) ? response : refuse(response);
  }

  /** The engine answers 200 before the pull and says how it went in the body's lines. */
  async pull(reference: string): Promise<void> {
    const progress = await this.call("POST", "/images/create", {
      query: { fromImage: reference },
      timeoutMs: PULL_IDLE_TIMEOUT_MS,
    });
    const failed = progress
      .split("\n")
      .find((line) => line.includes('"errorDetail"'));
    if (failed !== undefined) {
      throw new DockerError(HTTP_STATUS.serverError, failed.trim());
    }
  }

  /** Starts an exec and hands over the raw connection to it. */
  attach(execId: string): Promise<Socket> {
    const { body, options } = this.#open("POST", `/exec/${execId}/start`, {
      json: { Detach: false, Tty: false },
    });
    const headers = {
      ...options.headers,
      connection: "Upgrade",
      upgrade: "tcp",
    };
    return new Promise((resolve, reject) => {
      const outgoing = request({ ...options, headers });
      outgoing.on("upgrade", (_response, socket: Socket, head) => {
        if (head.length > 0) socket.unshift(head);
        resolve(socket);
      });
      outgoing.on("response", (response) => {
        refuse(response).catch(reject);
      });
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  }
}
