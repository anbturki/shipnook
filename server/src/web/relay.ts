import {
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
  request as sendRequest,
} from "node:http";
import type { Socket } from "node:net";
import { pipeline } from "node:stream/promises";
import type { GateClient } from "../adapters/gate-client.ts";
import { HTTP_STATUS, SECOND_MS } from "../constants.ts";
import { AppError, appErrorOf } from "../errors.ts";
import { forwardableHeaders, requestHeadersOf } from "../headers.ts";

const IDLE_TIMEOUT_MS = 600 * SECOND_MS;

export interface RelayTarget {
  readonly id: string;
  /** What the visitor uses, as the program is told. */
  readonly protocol: string;
  /** On a domain other apps are on too. */
  readonly isShared: boolean;
  readonly headers: Readonly<Record<string, string>>;
}

/** A cookie for a whole domain would reach the neighbours. */
const isOwnCookie = (cookie: string) =>
  !cookie.split(";").some((attribute) => /^\s*domain\s*=/i.test(attribute));

function headersFor(
  request: IncomingMessage,
  { protocol }: RelayTarget,
): OutgoingHttpHeaders {
  const before = request.headers["x-forwarded-for"];
  const peer = request.socket.remoteAddress ?? "";
  return {
    ...requestHeadersOf(request.headers),
    "x-forwarded-for": before === undefined ? peer : `${before}, ${peer}`,
    "x-forwarded-host": request.headers.host,
    "x-forwarded-proto": protocol,
  };
}

function answerHeaders(
  answer: IncomingMessage,
  { isShared, headers }: RelayTarget,
): OutgoingHttpHeaders {
  const kept = { ...forwardableHeaders(answer.headers), ...headers };
  if (!isShared) return kept;
  // It would clear the cookies of every host under the same domain.
  delete kept["clear-site-data"];
  const own = (answer.headers["set-cookie"] ?? []).filter(isOwnCookie);
  delete kept["set-cookie"];
  if (own.length > 0) kept["set-cookie"] = own;
  return kept;
}

async function connected(gate: GateClient, id: string): Promise<Socket> {
  const socket = await gate.connect(id);
  socket.setTimeout(IDLE_TIMEOUT_MS, () => socket.destroy());
  return socket;
}

/** Passes one request to a program, and its answer back. */
export async function relay(
  gate: GateClient,
  target: RelayTarget,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const socket = await connected(gate, target.id);
  if (response.destroyed) return void socket.destroy();
  const answer = await new Promise<IncomingMessage>((resolve, reject) => {
    const outgoing = sendRequest(
      {
        method: request.method,
        path: request.url,
        headers: { ...headersFor(request, target), connection: "close" },
        createConnection: () => socket,
      },
      resolve,
    );
    const fail = () => {
      socket.destroy();
      reject(new AppError("app_not_answering"));
    };
    outgoing.on("error", fail);
    outgoing.on("upgrade", fail);
    response.on("close", () => outgoing.destroy());
    request.pipe(outgoing);
  });
  response.writeHead(
    answer.statusCode ?? HTTP_STATUS.badGateway,
    answerHeaders(answer, target),
  );
  await pipeline(answer, response);
}

/**
 * Joins the two sides only once the program has agreed to switch. Handing on
 * any other answer raw would leave a proxy in front free to send the next
 * person's request down a connection that ends in the program.
 */
export async function relayUpgrade(
  gate: GateClient,
  target: RelayTarget,
  request: IncomingMessage,
  client: Socket,
  head: Buffer,
): Promise<void> {
  const socket = await connected(gate, target.id);
  if (client.destroyed) return void socket.destroy();
  client.on("close", () => socket.destroy());
  const outgoing = sendRequest({
    method: request.method,
    path: request.url,
    headers: {
      ...headersFor(request, target),
      connection: "Upgrade",
      upgrade: request.headers.upgrade,
    },
    createConnection: () => socket,
  });
  const refuse = () => {
    socket.destroy();
    refuseUpgrade(client, new AppError("app_not_answering"));
  };
  outgoing.on("response", refuse);
  outgoing.on("error", refuse);
  outgoing.on("upgrade", (answer, upstream: Socket, rest) => {
    const lines = Object.entries(forwardableHeaders(answer.headers))
      .filter(([name]) => name !== "set-cookie")
      .map(([name, value]) => `${name}: ${String(value)}\r\n`);
    client.write(
      `HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: ${answer.headers.upgrade ?? ""}\r\n${lines.join("")}\r\n`,
    );
    if (rest.length > 0) client.write(rest);
    if (head.length > 0) upstream.write(head);
    client.pipe(upstream);
    upstream.pipe(client);
    upstream.on("error", () => client.destroy());
    upstream.on("close", () => client.destroy());
  });
  outgoing.end();
}

export function refuseUpgrade(client: Socket, failure: unknown): void {
  if (client.destroyed) return;
  const { status } = appErrorOf(failure);
  client.write(
    `HTTP/1.1 ${status} Refused\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`,
  );
  client.destroySoon();
}
