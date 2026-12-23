import { create, entries, type ReadEntry, WriteEntry } from "tar/core";
import { Failure } from "../failure.ts";

type EntryTypeName = ReadEntry["type"];

export interface ArchiveLimits {
  readonly maxBytes: number;
  readonly maxFiles: number;
}

const ENTRY_KINDS = ["file", "folder", "symlink", "hardlink"] as const;
type EntryKind = (typeof ENTRY_KINDS)[number];

const KIND_OF: Partial<Record<EntryTypeName, EntryKind>> = {
  File: "file",
  OldFile: "file",
  ContiguousFile: "file",
  Directory: "folder",
  GNUDumpDir: "folder",
  SymbolicLink: "symlink",
  Link: "hardlink",
};

export interface ArchiveEntry {
  /** Relative, with no empty, `.` or `..` part. */
  readonly path: string;
  readonly kind: EntryKind;
  readonly target: string;
  readonly size: number;
  readonly isProgram: boolean;
  readonly modifiedAt: Date | undefined;
  readonly body: AsyncIterable<Uint8Array>;
}

const MAX_PATH = 1_024;
/** On average, over as many files as are allowed: a site's paths are held in memory while it has visitors. */
const MEAN_PATH = 200;
const OWNER_RUNS = 0o100;
const MODE = { program: 0o755, plain: 0o644 } as const;
/** Left out of whatever is deployed: a repository's history and local secrets are not for visitors. */
const PRIVATE_PART =
  /^\.(?:git|env.*|git-credentials|netrc|htpasswd|pypirc|npmrc)$/i;

/** The parts of a path in an archive, or a failure when it leaves the archive. */
function partsOf(path: string): string[] {
  const isLeaving = path.startsWith("/") || path.split("/").includes("..");
  if (isLeaving || path.includes("\0") || path.length > MAX_PATH) {
    throw new Failure("files_not_valid", `A path is not allowed: ${path}`);
  }
  return path.split("/").filter((part) => part !== "" && part !== ".");
}

/** `null` for a path outside the folder. */
function below(folder: readonly string[], path: string): string | null {
  const parts = partsOf(path);
  const isInside = folder.every((part, index) => parts[index] === part);
  return isInside ? parts.slice(folder.length).join("/") : null;
}

/**
 * The files of a tar nobody here made: from a client, or from a build. A body
 * must be read before the next entry is asked for.
 */
export async function* readArchive(
  source: AsyncIterable<Uint8Array>,
  limits: ArchiveLimits,
  folder = "",
): AsyncGenerator<ArchiveEntry> {
  const root = partsOf(folder);
  const reading = new Reading(source);
  let bytes = 0;
  let count = 0;
  let pathBytes = 0;
  try {
    for await (const entry of reading.entries()) {
      const kind = KIND_OF[entry.type];
      bytes += entry.size;
      count += 1;
      pathBytes += entry.path.length;
      if (kind === undefined) {
        throw new Failure("files_not_valid", `Not a file: ${entry.path}`);
      }
      if (bytes > limits.maxBytes || count > limits.maxFiles) {
        throw new Failure(
          "output_too_large",
          `The files are over ${limits.maxBytes} bytes or ${limits.maxFiles} entries.`,
        );
      }
      if (pathBytes > limits.maxFiles * MEAN_PATH) {
        throw new Failure("output_too_large", "The files' names are too long.");
      }
      const path = below(root, entry.path);
      if (path === null || path === "") continue;
      if (path.split("/").some((part) => PRIVATE_PART.test(part))) continue;
      const link = entry.linkpath ?? "";
      const target = kind === "hardlink" ? below(root, link) : link;
      if (target === null) {
        throw new Failure(
          "files_not_valid",
          `A link leaves the folder: ${path}`,
        );
      }
      yield {
        path,
        kind,
        target,
        size: entry.size,
        isProgram: ((entry.mode ?? 0) & OWNER_RUNS) !== 0,
        modifiedAt: entry.mtime,
        body: reading.bodyOf(entry),
      };
    }
    await reading.drain();
  } finally {
    await reading.close();
  }
}

/** Whatever goes wrong while reading is the archive's fault, unless its source failed. */
class Reading {
  readonly #source: AsyncIterator<Uint8Array>;
  #lost: { readonly error: unknown } | null = null;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.#source = source[Symbol.asyncIterator]();
  }

  entries(): AsyncGenerator<ReadEntry> {
    return this.#blamed(entries(this.#watched(), { strict: true }));
  }

  bodyOf(entry: ReadEntry): AsyncGenerator<Uint8Array> {
    return this.#blamed(entry.body);
  }

  /** What follows the archive's end can still say that its making failed. */
  async drain(): Promise<void> {
    for await (const _ of this.#watched());
  }

  async close(): Promise<void> {
    await this.#source.return?.();
  }

  async *#watched() {
    try {
      while (true) {
        const step = await this.#source.next();
        if (step.done === true) return;
        yield step.value;
      }
    } catch (error) {
      this.#lost = { error };
      throw error;
    }
  }

  async *#blamed<T>(steps: AsyncIterable<T>): AsyncGenerator<T> {
    const iterator = steps[Symbol.asyncIterator]();
    try {
      while (true) {
        const step = await iterator.next().catch((error: unknown) => {
          if (this.#lost !== null) throw this.#lost.error;
          const why = error instanceof Error ? error.message : "";
          throw new Failure("files_not_valid", `Not a valid tar. ${why}`);
        });
        if (step.done === true) return;
        yield step.value;
      }
    } finally {
      await iterator.return?.();
    }
  }
}

/** The same files as a tar of our own: owned by root, readable by all, with no special bits. */
export function packArchive(
  files: AsyncIterable<ArchiveEntry>,
): AsyncIterable<Uint8Array> {
  return create({}, [packed(files)]);
}

const TYPE_OF: Record<EntryKind, EntryTypeName> = {
  file: "File",
  folder: "Directory",
  symlink: "SymbolicLink",
  hardlink: "Link",
};

async function* packed(files: AsyncIterable<ArchiveEntry>) {
  for await (const file of files) {
    const { kind, isProgram, target, modifiedAt } = file;
    const isLink = kind === "symlink" || kind === "hardlink";
    const mode = isProgram || kind === "folder" ? MODE.program : MODE.plain;
    const data = {
      path: kind === "folder" ? `${file.path}/` : file.path,
      type: TYPE_OF[kind],
      mode,
      uid: 0,
      gid: 0,
      mtime: modifiedAt,
      linkpath: isLink ? target : undefined,
      size: kind === "file" ? file.size : 0,
    };
    yield new WriteEntry(data, kind === "file" ? file.body : undefined);
  }
}
