import {
  Agent,
  type ClientRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  request,
} from "node:http";
import { text } from "node:stream/consumers";
import { ERROR_CODES, type ErrorCode } from "shipnook";
import type {
  AppSpec,
  BuildCommand,
  ContainerRecord,
  ContainerRuntime,
  RunOptions,
  RuntimeFacts,
} from "../application/container-runtime.ts";
import { HTTP_STATUS } from "../constants.ts";
import {
  COMMAND_HEADER,
  encodeCommand,
  IMAGE_HEADER,
  INPUT_HEADER,
} from "../driver-protocol.ts";
import { AppError } from "../errors.ts";
import { FRAME_KIND, type Frame, readFrames } from "../frames.ts";
import { drained } from "../http.ts";

interface Call {
  readonly headers?: OutgoingHttpHeaders;
  readonly body?: string | AsyncIterable<Uint8Array>;
  readonly signal?: AbortSignal;
}

function codeOf(value: unknown): ErrorCode {
  return ERROR_CODES.find((known) => known === value) ?? "unavailable";
}

async function refusalOf(response: IncomingMessage): Promise<AppError> {
  const body: unknown = JSON.parse(await text(response));
  const isProblem = typeof body === "object" && body !== null;
  return new AppError(codeOf(isProblem ? Reflect.get(body, "code") : null));
}

async function feed(
  outgoing: ClientRequest,
  body: AsyncIterable<Uint8Array>,
): Promise<void> {
  try {
    for await (const chunk of body) {
      if (outgoing.destroyed) return;
      if (!outgoing.write(chunk)) await drained(outgoing);
    }
    outgoing.end();
  } catch (error) {
    outgoing.destroy(error instanceof Error ? error : undefined);
  }
}

/** The runtime as the server sees it: calls to the driver, the one part that holds the Docker socket. */
export class DriverClient implements ContainerRuntime {
  readonly #socketPath: string;
  readonly #agent = new Agent({ maxSockets: Number.POSITIVE_INFINITY });

  constructor(socketPath: string) {
    this.#socketPath = socketPath;
  }

  async #send(
    method: string,
    path: string,
    { headers, body = "", signal }: Call = {},
  ): Promise<IncomingMessage> {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = request(
        {
          socketPath: this.#socketPath,
          agent: this.#agent,
          method,
          path,
          headers,
          signal,
        },
        resolve,
      );
      outgoing.on("error", reject);
      if (typeof body === "string") outgoing.end(body);
      else void feed(outgoing, body);
    });
    if ((response.statusCode ?? 0) >= HTTP_STATUS.badRequest) {
      throw await refusalOf(response);
    }
    return response;
  }

  async #read<T>(method: string, path: string, json?: unknown): Promise<T> {
    const body = json === undefined ? undefined : JSON.stringify(json);
    return JSON.parse(
      await text(await this.#send(method, path, { body })),
    ) as T;
  }

  async #do(method: string, path: string, call?: Call): Promise<void> {
    (await this.#send(method, path, call)).resume();
  }

  facts = () => this.#read<RuntimeFacts>("GET", "/facts");
  list = () => this.#read<ContainerRecord[]>("GET", "/containers");
  listFiles = () => this.#read<string[]>("GET", "/files");
  startBuild = (id: string, image: string) =>
    this.#read<ContainerRecord>("POST", "/builds", { id, image });
  startApp = (spec: AppSpec) =>
    this.#read<ContainerRecord>("POST", "/apps", spec);
  appLogs = (id: string, lines: number) =>
    this.#read<string>("GET", `/apps/${id}/logs?lines=${lines}`);
  removeBuild = (id: string) => this.#do("DELETE", `/builds/${id}`);
  stopApp = (id: string) => this.#do("DELETE", `/apps/${id}`);
  removeFiles = (id: string) => this.#do("DELETE", `/files/${id}`);
  putFiles = (id: string, image: string, tar: AsyncIterable<Uint8Array>) =>
    this.#do("PUT", `/files/${id}`, {
      headers: { [IMAGE_HEADER]: image },
      body: tar,
    });

  async *runInBuild(
    id: string,
    command: BuildCommand,
    { stdin, signal }: RunOptions = {},
  ): AsyncGenerator<Frame> {
    const headers = {
      [COMMAND_HEADER]: encodeCommand({
        argv: [...command.argv],
        env: { ...command.env },
      }),
      [INPUT_HEADER]: String(stdin !== undefined),
    };
    const call = { headers, body: stdin, signal };
    const response = await this.#send("POST", `/builds/${id}/run`, call);
    try {
      for await (const { kind, bytes } of readFrames(response)) {
        if (kind === FRAME_KIND.error) throw new AppError(codeOf(`${bytes}`));
        if (kind === FRAME_KIND.exit) {
          const exitCode = JSON.parse(`${bytes}`) as number | null;
          yield { kind, exitCode };
        } else yield { kind, bytes };
      }
    } finally {
      response.destroy();
    }
  }
}
