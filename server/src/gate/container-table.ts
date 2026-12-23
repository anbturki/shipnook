import type { Socket } from "node:net";
import { z } from "zod";
import {
  CONTAINER_ROLES,
  type ContainerRole,
} from "../application/container-runtime.ts";
import { DEPLOYMENT_ID } from "../application/deployment-id.ts";
import { SECOND_MS } from "../constants.ts";

/** Counted apart, so visitors cannot use up what a program needs for its own calls. */
const DIRECTIONS = ["in", "out"] as const;
type Direction = (typeof DIRECTIONS)[number];
const MAX_CONNECTIONS = 512;
/** Longer than the server takes to give a gate that restarted its table again. */
const INTRODUCTION_MS = 8 * SECOND_MS;
const MAX_WAITING = 1_024;

export const tableSchema = z.array(
  z.strictObject({
    role: z.enum(CONTAINER_ROLES),
    id: z.string().regex(DEPLOYMENT_ID),
    address: z.ipv4(),
    services: z.array(z.string()).readonly(),
  }),
);
export type TableEntry = z.output<typeof tableSchema>[number];

type Named = Pick<TableEntry, "role" | "id">;
const keyOf = ({ role, id }: Named) => `${role}-${id}`;

/** The containers the gate serves, as the server last gave them, and the connections open for each. */
export class ContainerTable {
  readonly #byKey = new Map<string, TableEntry>();
  readonly #byAddress = new Map<string, TableEntry>();
  readonly #connections: Record<Direction, Map<string, Set<Socket>>> = {
    in: new Map(),
    out: new Map(),
  };

  readonly #waiting = new Set<() => void>();

  replace(entries: readonly TableEntry[]): void {
    const before = new Map(this.#byKey);
    this.#byKey.clear();
    this.#byAddress.clear();
    for (const entry of entries) {
      this.#byKey.set(keyOf(entry), entry);
      this.#byAddress.set(entry.address, entry);
    }
    for (const direction of DIRECTIONS) {
      const connections = this.#connections[direction];
      for (const [key, sockets] of connections) {
        const address = this.#byKey.get(key)?.address;
        if (address === before.get(key)?.address) continue;
        for (const socket of sockets) socket.destroy();
        connections.delete(key);
      }
    }
    for (const look of [...this.#waiting]) look();
  }

  withId(role: ContainerRole, id: string): TableEntry | undefined {
    return this.#byKey.get(keyOf({ role, id }));
  }

  withAddress(address: string | undefined): TableEntry | undefined {
    return this.#byAddress.get(address ?? "");
  }

  /**
   * The container a connection comes from, once it counts among that
   * container's. A program can call before the server has said that it runs,
   * so an address nobody knows gets a little time.
   */
  async admit(socket: Socket): Promise<TableEntry | null> {
    const entry =
      this.withAddress(socket.remoteAddress) ??
      (await this.#introduced(socket));
    const isAdmitted =
      entry !== undefined &&
      !socket.destroyed &&
      this.hold(entry, "out", socket);
    if (!isAdmitted) socket.destroy();
    return isAdmitted ? entry : null;
  }

  #introduced(socket: Socket): Promise<TableEntry | undefined> {
    if (this.#waiting.size >= MAX_WAITING) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const look = (isLast = false) => {
        const entry = this.withAddress(socket.remoteAddress);
        if (entry === undefined && !isLast) return;
        this.#waiting.delete(look);
        clearTimeout(timer);
        resolve(entry);
      };
      const timer = setTimeout(look, INTRODUCTION_MS, true);
      this.#waiting.add(look);
      socket.once("close", () => look(true));
    });
  }

  /** `false` when the container already has as many connections as it may. */
  hold(entry: Named, direction: Direction, socket: Socket): boolean {
    const key = keyOf(entry);
    const connections = this.#connections[direction];
    const held = connections.get(key) ?? new Set<Socket>();
    if (held.size >= MAX_CONNECTIONS) return false;
    connections.set(key, held);
    held.add(socket);
    socket.once("close", () => held.delete(socket));
    return true;
  }
}
