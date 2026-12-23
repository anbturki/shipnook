import { open, seal } from "../sealing/cipher.ts";
import type { Store } from "../store/store.ts";

/** The values an app's programs get, sealed where they are kept and bound to their place. */
export class AppValues {
  readonly #store: Store;
  readonly #key: Uint8Array;

  constructor(store: Store, key: Uint8Array) {
    this.#store = store;
    this.#key = key;
  }

  set(app: string, name: string, value: string): void {
    const sealed = seal(this.#key, Buffer.from(value, "utf8"), [app, name]);
    this.#store.setValue(app, name, sealed);
  }

  of(app: string): Record<string, string> {
    const opened = this.#store
      .valuesOf(app)
      .map(({ name, sealed }): [string, string] => [
        name,
        open(this.#key, sealed, [app, name]).toString("utf8"),
      ]);
    return Object.fromEntries(opened);
  }
}
