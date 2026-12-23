import { mkdirSync } from "node:fs";
import { appendFile, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { MEBIBYTE } from "../constants.ts";

const MAX_BYTES = MEBIBYTE;
const READ_BYTES = 256 * 1_024;
const SUFFIX = ".log";
const CUT = "\n[the log is full, the rest is left out]\n";

const LONGEST_CHARACTER = 4;

/** How many bytes the UTF-8 character has that starts with this one. */
function lengthOf(firstByte: number): number {
  if (firstByte >= 0xf0) return 4;
  if (firstByte >= 0xe0) return 3;
  return firstByte >= 0xc0 ? 2 : 1;
}

/** How many bytes at the end begin a character that has not come whole. */
function unfinishedBytes(bytes: Buffer): number {
  const tail = bytes.subarray(-LONGEST_CHARACTER);
  const start = tail.findLastIndex((byte) => (byte & 0xc0) !== 0x80);
  if (start === -1) return 0;
  const present = tail.length - start;
  return lengthOf(tail[start] ?? 0) > present ? present : 0;
}

/** What each build printed. A build cannot fill the disk with it. */
export class BuildLogs {
  readonly #folder: string;
  readonly #sizes = new Map<string, number>();

  constructor(folder: string) {
    this.#folder = folder;
    mkdirSync(folder, { recursive: true });
  }

  async add(id: string, output: Uint8Array | string): Promise<void> {
    const bytes = Buffer.from(output);
    const size = this.#sizes.get(id) ?? 0;
    if (size >= MAX_BYTES) return;
    this.#sizes.set(id, size + bytes.length);
    const isLast = size + bytes.length >= MAX_BYTES;
    const kept = bytes.subarray(0, MAX_BYTES - size);
    const written = isLast ? Buffer.concat([kept, Buffer.from(CUT)]) : kept;
    await appendFile(this.#pathOf(id), written);
  }

  /** One of the server's own lines, which are shown even in a full log. */
  async note(id: string, line: string): Promise<void> {
    await appendFile(this.#pathOf(id), `> ${line}\n`);
  }

  async read(
    id: string,
    from: number,
  ): Promise<{ text: string; next: number }> {
    const file = await open(this.#pathOf(id)).catch(() => null);
    if (file === null) return { text: "", next: from };
    try {
      const buffer = Buffer.alloc(READ_BYTES);
      const { bytesRead } = await file.read(buffer, 0, READ_BYTES, from);
      const bytes = buffer.subarray(0, bytesRead);
      const whole = bytes.subarray(0, bytesRead - unfinishedBytes(bytes));
      return { text: whole.toString("utf8"), next: from + whole.length };
    } finally {
      await file.close();
    }
  }

  async list(): Promise<string[]> {
    const names = await readdir(this.#folder);
    return names.map((name) => name.slice(0, -SUFFIX.length));
  }

  async remove(id: string): Promise<void> {
    this.#sizes.delete(id);
    await rm(this.#pathOf(id), { force: true });
  }

  #pathOf(id: string): string {
    return join(this.#folder, `${id}${SUFFIX}`);
  }
}
