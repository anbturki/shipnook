import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { z } from "zod";
import { Failure } from "../failure.ts";
import type { ArchiveEntry } from "./archive.ts";

const INDEX = "index.json";
/** Files named in the indexes held in memory, all sites together. */
const MAX_HELD = 200_000;

const indexSchema = z.array(
  z.strictObject({ path: z.string(), hash: z.string(), size: z.number() }),
);

export interface SiteFile {
  readonly hash: string;
  readonly size: number;
}
export type SiteIndex = ReadonlyMap<string, SiteFile>;

export interface ByteRange {
  readonly start: number;
  /** The last byte, itself included. */
  readonly end: number;
}

/**
 * The files of static sites. Each is kept under the hash of its content, and an
 * index says which path shows which: no path from outside ever names a file on
 * this disk.
 */
export class Sites {
  readonly #folder: string;
  /** The latest used last. */
  readonly #indexes = new Map<string, SiteIndex>();

  constructor(folder: string) {
    this.#folder = folder;
  }

  /** Keeps the files, and returns the paths of the links it left out. */
  async write(
    id: string,
    files: AsyncIterable<ArchiveEntry>,
  ): Promise<string[]> {
    const folder = join(this.#folder, id);
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
    const index = new Map<string, SiteFile>();
    const links: string[] = [];
    for await (const file of files) {
      if (file.kind === "symlink") links.push(file.path);
      if (file.kind === "file") {
        index.set(file.path, await keep(folder, file.body));
      }
      const same =
        file.kind === "hardlink" ? index.get(file.target) : undefined;
      if (same !== undefined) index.set(file.path, same);
    }
    if (index.size === 0) {
      throw new Failure("output_missing", "There are no files to deploy.");
    }
    const entries = [...index].map(([path, file]) => ({ path, ...file }));
    await writeFile(join(folder, INDEX), JSON.stringify(entries));
    return links;
  }

  async indexOf(id: string): Promise<SiteIndex> {
    const known = this.#indexes.get(id);
    if (known !== undefined) {
      this.#indexes.delete(id);
      this.#indexes.set(id, known);
      return known;
    }
    const text = await readFile(join(this.#folder, id, INDEX), "utf8");
    const entries = indexSchema.parse(JSON.parse(text));
    const index = new Map(
      entries.map(({ path, hash, size }) => [path, { hash, size }]),
    );
    this.#indexes.set(id, index);
    this.#letGo(id);
    return index;
  }

  #letGo(latest: string): void {
    let held = 0;
    for (const { size } of this.#indexes.values()) held += size;
    for (const [id, { size }] of this.#indexes) {
      if (held <= MAX_HELD || id === latest) return;
      this.#indexes.delete(id);
      held -= size;
    }
  }

  read(id: string, file: SiteFile, range?: ByteRange): Readable {
    return createReadStream(join(this.#folder, id, file.hash), range);
  }

  async list(): Promise<string[]> {
    await mkdir(this.#folder, { recursive: true });
    return readdir(this.#folder);
  }

  async remove(id: string): Promise<void> {
    this.#indexes.delete(id);
    await rm(join(this.#folder, id), { recursive: true, force: true });
  }
}

async function keep(
  folder: string,
  body: AsyncIterable<Uint8Array>,
): Promise<SiteFile> {
  const draft = join(folder, "draft");
  const digest = createHash("sha256");
  let size = 0;
  await using target = await open(draft, "w");
  for await (const chunk of body) {
    digest.update(chunk);
    size += chunk.length;
    await target.writeFile(chunk);
  }
  const hash = digest.digest("hex");
  await rename(draft, join(folder, hash));
  return { hash, size };
}
