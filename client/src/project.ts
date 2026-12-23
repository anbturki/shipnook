import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { create } from "tar";
import type { DeploymentConfig } from "./types.ts";

export const CONFIG_FILE = "shipnook.json";
const GIT_OUTPUT_BYTES = 64 * 1_048_576;
/** Never sent: a repository's history, and local secrets. */
const PRIVATE_PART = /^\.(?:git|env.*|git-credentials|netrc|htpasswd|pypirc)$/i;
const DEPENDENCIES = "node_modules";

export interface Project {
  readonly app: string;
  readonly config: DeploymentConfig;
}

/** The server checks the rest, so the two can never disagree about it. */
export async function readProject(folder: string): Promise<Project> {
  const path = join(folder, CONFIG_FILE);
  const text = await readFile(path, "utf8").catch(() => {
    throw new Error(`There is no ${path}.`);
  });
  const parsed = JSON.parse(text) as {
    $schema?: string;
  } & Project["config"] & {
      app?: unknown;
    };
  const { app, $schema: _, ...config } = parsed;
  if (typeof app !== "string") {
    throw new Error(`${path} needs "app": the app's name.`);
  }
  return { app, config };
}

const isPrivate = (path: string) =>
  path.split("/").some((part) => PRIVATE_PART.test(part));

function isInRepository(folder: string): boolean {
  if (existsSync(join(folder, ".git"))) return true;
  const parent = dirname(folder);
  return parent !== folder && isInRepository(parent);
}

/** What git tracks, and what is new and not ignored. A repository inside answers for its own files. */
async function filesOfGit(folder: string, below = ""): Promise<string[]> {
  const args = ["ls-files", "-co", "--exclude-standard", "-z"];
  const { stdout } = await promisify(execFile)("git", args, {
    cwd: join(folder, below),
    maxBuffer: GIT_OUTPUT_BYTES,
  }).catch((cause) => {
    // Going on without git would send the files it ignores.
    throw new Error("git could not list the files", { cause });
  });
  const found = new Set<string>();
  for (const name of stdout.split("\0").filter(Boolean)) {
    // git answers so for a folder whose own .git is broken.
    if (name === "./") throw new Error(`${below}/.git is not a repository`);
    const path = join(below, name);
    const stats = await lstat(join(folder, path)).catch(() => null);
    if (stats === null || isPrivate(path)) continue;
    const isRepository =
      stats.isDirectory() && existsSync(join(folder, path, ".git"));
    if (isRepository) {
      for (const inner of await filesOfGit(folder, path)) found.add(inner);
    } else if (!stats.isDirectory()) found.add(path);
  }
  return [...found];
}

async function walk(
  folder: string,
  below: string,
  hasDependencies: boolean,
): Promise<string[]> {
  const entries = await readdir(join(folder, below), { withFileTypes: true });
  const found: string[] = [];
  for (const entry of entries) {
    const path = below === "" ? entry.name : `${below}/${entry.name}`;
    const isLeftOut = !hasDependencies && entry.name === DEPENDENCIES;
    if (isLeftOut || isPrivate(entry.name)) continue;
    if (entry.isDirectory()) {
      found.push(...(await walk(folder, path, hasDependencies)));
    } else if (entry.isFile() || entry.isSymbolicLink()) found.push(path);
  }
  return found;
}

/**
 * The paths to send. With a build: the source, and the server installs what it
 * needs. Without one: what is there now, which is what runs.
 */
export async function filesToSend(
  folder: string,
  { kind, build, output = "" }: DeploymentConfig,
): Promise<string[]> {
  if (build === undefined) {
    const start = output.replace(/^\.\/|\/+$/g, "").replace(/^\.$/, "");
    return walk(folder, start, kind === "server");
  }
  return isInRepository(folder) ? filesOfGit(folder) : walk(folder, "", false);
}

export async function pack(
  folder: string,
  files: readonly string[],
): Promise<Blob> {
  const options = {
    gzip: true,
    cwd: folder,
    portable: true,
    noDirRecurse: true,
  };
  // A path that began with @ would name an archive to add.
  const stream = create(
    options,
    files.map((path) => `./${path}`),
  );
  return new Response(stream).blob();
}
