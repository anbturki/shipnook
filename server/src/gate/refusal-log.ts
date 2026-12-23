import { SECOND_MS } from "../constants.ts";
import type { Logger } from "../logger.ts";

const WINDOW_MS = 60 * SECOND_MS;
const MAX_LINES = 20;
const MAX_NAME_LENGTH = 253;

/** Says what was refused, few lines a minute for each container: a program must not be able to fill the host's log. */
export class RefusalLog {
  readonly #logger: Logger;
  readonly #lines = new Map<string, number>();

  constructor(logger: Logger) {
    this.#logger = logger;
    setInterval(() => this.#lines.clear(), WINDOW_MS).unref();
  }

  add(id: string, host: string, reason: string): void {
    const count = this.#lines.get(id) ?? 0;
    if (count >= MAX_LINES) return;
    this.#lines.set(id, count + 1);
    const isLast = count + 1 === MAX_LINES;
    const name = host.slice(0, MAX_NAME_LENGTH);
    this.#logger.info(
      { id, host: name, reason, isLast: isLast || undefined },
      "outbound request refused",
    );
  }
}
