import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { COMMAND, NAME, STACK_FILES, VERSION } from "./product.ts";
import { UsageError } from "./usage-error.ts";

const MARK = `.${NAME}-setup.json`;
const STACK = new URL("../../stack/", import.meta.url);
const OWNER_ONLY = 0o600;
/** A container reads some of them as another user, also when this one hides new files from others. */
const READABLE = 0o644;
const PROJECT = /^[a-z0-9][a-z0-9-]{0,24}-[0-9a-f]{6}$/;
const LONGEST_NAME = 25;
const PLAIN_PATH = /^[\w./-]+$/;

/** For a command that the person copies. */
export const quoted = (path: string) =>
  PLAIN_PATH.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;

const isMissing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

async function find(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Takes a folder that is not there, or is there and empty. */
export async function parseNewFolder(text: string): Promise<string> {
  if (text === "") throw new UsageError("Name a folder.");
  const folder = resolve(text);
  const found = await find(folder);
  if (found === null) return folder;
  if (!found.isDirectory()) {
    throw new UsageError(`${folder} is there already, and is not a folder.`);
  }
  const files = await readdir(folder);
  if (files.includes(MARK)) {
    throw new UsageError(
      `${folder} holds an install already. Start it with \`${COMMAND} start\`, remove it with \`${COMMAND} uninstall\`, or name another folder.`,
    );
  }
  if (files.length > 0) {
    throw new UsageError(`${folder} is not empty. Name a new folder.`);
  }
  return folder;
}

/** Tells this install apart from every other one on the machine, in Docker's own names too. */
export function newProject(folder: string): string {
  const name = basename(folder)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")
    .slice(0, LONGEST_NAME)
    .replace(/-$/, "");
  return `${name || NAME}-${randomBytes(3).toString("hex")}`;
}

/** The path tells the folder from a copy of it, which names the same containers and data. */
const markText = (project: string, folder: string) =>
  `${JSON.stringify({ project, folder, version: VERSION })}\n`;

export async function writeFolder(
  folder: string,
  project: string,
  env: string,
): Promise<void> {
  await parseNewFolder(folder);
  await mkdir(folder, { recursive: true });
  const write = async (file: string, text: string, mode?: number) => {
    await mkdir(dirname(join(folder, file)), { recursive: true });
    await writeFile(join(folder, file), text, { flag: "wx", mode });
  };
  await write(MARK, markText(project, await realpath(folder)));
  await write(".gitignore", ".env*\n");
  for (const file of STACK_FILES) {
    await write(file, await readFile(new URL(file, STACK), "utf8"));
    await chmod(join(folder, file), READABLE);
  }
  await write(".env", env, OWNER_ONLY);
}

interface Mark {
  readonly project: string;
  readonly folder: string;
}

/** `null` when setup did not make the folder. */
async function readMark(folder: string): Promise<Mark | null> {
  const isFolder = (await find(folder))?.isDirectory() === true;
  if (!isFolder) return null;
  const isFile = (await find(join(folder, MARK)))?.isFile() === true;
  if (!isFile) return null;
  try {
    const text = await readFile(join(folder, MARK), "utf8");
    const found: { project?: unknown; folder?: unknown } = JSON.parse(text);
    const { project, folder: made } = found;
    if (typeof project !== "string" || !PROJECT.test(project)) return null;
    return typeof made === "string" ? { project, folder: made } : null;
  } catch {
    return null;
  }
}

/** The Docker project of an install. Refuses a folder that setup did not make, and a copy of one. */
export async function readProject(folder: string): Promise<string> {
  if ((await find(folder)) === null) {
    throw new UsageError(`There is no folder ${folder}.`);
  }
  const mark = await readMark(folder);
  if (mark === null) {
    throw new UsageError(
      `${folder} was not made by \`${COMMAND} setup\`, so it stays as it is.`,
    );
  }
  if (mark.folder === (await realpath(folder))) return mark.project;
  const first = await readMark(mark.folder);
  if (first?.project !== mark.project) return mark.project;
  throw new UsageError(
    `${folder} is a copy of ${mark.folder}, and both name the same containers and data. Name that folder instead.`,
  );
}

/** Notes where a moved folder is now, so that a later copy of it is known as one. */
export async function claimFolder(
  folder: string,
  project: string,
): Promise<void> {
  await writeFile(
    join(folder, MARK),
    markText(project, await realpath(folder)),
  );
}

/** The folders a file is in below the install's own, the innermost first. */
function parentsOf(file: string): string[] {
  const parent = dirname(file);
  return parent === "." ? [] : [parent, ...parentsOf(parent)];
}

async function areFolders(paths: readonly string[]): Promise<boolean> {
  const found = await Promise.all(paths.map(find));
  return found.every((path) => path?.isDirectory() === true);
}

/** Removes what setup wrote. Returns what else is in the folder, which stays. */
export async function removeFolder(folder: string): Promise<string[]> {
  for (const file of [...STACK_FILES, ".env", ".gitignore"]) {
    const parents = parentsOf(file).map((parent) => join(folder, parent));
    if (!(await areFolders(parents))) continue;
    await rm(join(folder, file), { force: true });
    for (const parent of parents) {
      if ((await readdir(parent)).length === 0) await rmdir(parent);
    }
  }
  await rm(join(folder, MARK), { force: true });
  const others = await readdir(folder);
  if (others.length === 0) await rmdir(folder);
  return others;
}
