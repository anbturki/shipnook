import { connect, createServer } from "node:net";
import { UsageError } from "./usage-error.ts";

const HOST = "127.0.0.1";
const LOWEST = 1_024;
const HIGHEST = 65_535;
const ANSWER_MS = 1_000;

/** A program that listens on every address does not always stop a second one on this address. */
const answers = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host: HOST, port });
    const finish = (isOpen: boolean) => {
      socket.destroy();
      resolve(isOpen);
    };
    socket.setTimeout(ANSWER_MS, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });

const canListen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ host: HOST, port }, () =>
      server.close(() => resolve(true)),
    );
  });

const isFree = async (port: number) =>
  !(await answers(port)) && (await canListen(port));

export async function busyPort(
  ports: readonly number[],
): Promise<number | null> {
  for (const port of ports) {
    if (!(await isFree(port))) return port;
  }
  return null;
}

/** The first of `count` free ports in a row, from `start` on. */
export async function freePorts(start: number, count: number): Promise<number> {
  for (let first = start; first + count <= HIGHEST; first += count) {
    const row = Array.from({ length: count }, (_, index) => first + index);
    if ((await busyPort(row)) === null) return first;
  }
  throw new UsageError(`No port from ${start} on is free.`);
}

export function parsePort(text: string): number {
  const port = Number(text);
  const isInRange = port >= LOWEST && port <= HIGHEST;
  if (Number.isInteger(port) && isInRange) return port;
  throw new UsageError(
    `A port is a whole number from ${LOWEST} to ${HIGHEST}.`,
  );
}
