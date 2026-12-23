import { lookup } from "node:dns/promises";
import type { Socket } from "node:net";

const MAX_LOOKUPS = 4;
const MAX_PENDING = 128;

interface Queue {
  readonly underWay: Map<string, Promise<string[]>>;
  /** Each wakes one caller, first come first served. */
  readonly waiting: Set<() => void>;
  pending: number;
}

/**
 * Finds the addresses of names. The system resolver has few threads for
 * everyone, so each container has few lookups at once and the rest wait their
 * turn. Asking twice for one name counts once.
 */
export class NameLookup {
  readonly #queues = new Map<string, Queue>();

  async find(
    callerId: string,
    host: string,
    caller: Socket,
  ): Promise<string[]> {
    const queue = this.#queues.get(callerId) ?? {
      underWay: new Map(),
      waiting: new Set(),
      pending: 0,
    };
    const alreadyAsked = queue.underWay.get(host);
    if (alreadyAsked !== undefined) return alreadyAsked;
    if (queue.pending >= MAX_PENDING) throw new Error("Too many names");
    this.#queues.set(callerId, queue);
    queue.pending += 1;
    try {
      while (!queue.underWay.has(host) && queue.underWay.size >= MAX_LOOKUPS) {
        await turnIn(queue, caller);
      }
      return await (queue.underWay.get(host) ?? start(queue, host));
    } finally {
      queue.pending -= 1;
      if (queue.pending === 0) this.#queues.delete(callerId);
      wakeNext(queue);
    }
  }
}

function wakeNext({ underWay, waiting }: Queue): void {
  const [next] = waiting;
  if (underWay.size < MAX_LOOKUPS) next?.();
}

function start(queue: Queue, host: string): Promise<string[]> {
  const found = lookup(host, { all: true, verbatim: false })
    .then((entries) => entries.map(({ address }) => address))
    .finally(() => {
      queue.underWay.delete(host);
    });
  queue.underWay.set(host, found);
  return found;
}

/** Waits for a turn, or fails once the caller has left. */
function turnIn({ waiting }: Queue, caller: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    if (caller.destroyed) return reject(new Error("The caller left"));
    const forget = () => {
      waiting.delete(take);
      caller.off("close", leave);
    };
    const take = () => {
      forget();
      resolve();
    };
    const leave = () => {
      forget();
      reject(new Error("The caller left"));
    };
    waiting.add(take);
    caller.once("close", leave);
  });
}
