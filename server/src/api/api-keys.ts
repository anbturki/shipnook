import { createHash, timingSafeEqual } from "node:crypto";

const BEARER = /^Bearer (\S+)$/i;

const digestOf = (text: string) => createHash("sha256").update(text).digest();

export class ApiKeys {
  readonly #digests: readonly { name: string; digest: Buffer }[];

  constructor(keys: ReadonlyMap<string, string>) {
    this.#digests = [...keys].map(([name, key]) => ({
      name,
      digest: digestOf(key),
    }));
  }

  /** The name of the key, or `null`. */
  nameOf(authorization: string | undefined): string | null {
    const [, given] = BEARER.exec(authorization ?? "") ?? [];
    if (given === undefined) return null;
    const digest = digestOf(given);
    const matches = this.#digests.filter((key) =>
      timingSafeEqual(key.digest, digest),
    );
    return matches[0]?.name ?? null;
  }
}
