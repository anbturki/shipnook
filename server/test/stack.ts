import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { type IncomingMessage, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";
import {
  createDeployClient,
  type Deployment,
  type DeploymentConfig,
} from "shipnook";
import { create, WriteEntry } from "tar";

const { DEPLOY_API_KEY = "", DEPLOY_API_PORT, DEPLOY_WEB_PORT } = process.env;
if (DEPLOY_API_KEY === "") throw new Error("Run sh scripts/test.sh");

export const API_URL = `http://127.0.0.1:${DEPLOY_API_PORT}`;
export const client = createDeployClient({
  url: API_URL,
  apiKey: DEPLOY_API_KEY,
});
export const docker = async (...args: string[]) =>
  (await promisify(execFile)("docker", args)).stdout.trim();

const COMMAND = join(import.meta.dirname, "../../client/src/command.ts");

/** Runs the command as a person does, in a folder with these files. */
export async function shipnook(args: string[], input = "") {
  const env = { ...process.env, DEPLOY_URL: API_URL, DEPLOY_API_KEY };
  const child = spawn(process.execPath, [COMMAND, ...args], { env });
  child.stdin.end(input);
  const ended = new Promise<number | null>((resolve) =>
    child.on("close", resolve),
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    ended,
  ]);
  return { stdout, stderr, exitCode };
}

export type Files = Readonly<Record<string, string>>;

export async function withFolder<T>(
  files: Files,
  work: (folder: string) => Promise<T>,
): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), "shipnook-test-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await writeFile(join(folder, path), content);
    }
    return await work(folder);
  } finally {
    await rm(folder, { recursive: true });
  }
}

/** Any tar at all, also one no honest client makes. */
export function archiveOf(entries: readonly WriteEntry[]): Promise<Blob> {
  const stream = create({ gzip: true, preservePaths: true }, [...entries]);
  return new Response(stream).blob();
}

export const packed = (files: Files) =>
  archiveOf(
    Object.entries(files).map(
      ([path, content]) => new WriteEntry({ path, mode: 0o644 }, content),
    ),
  );

export async function deployed(
  app: string,
  config: DeploymentConfig,
  archive: Blob,
  production = false,
): Promise<{ deployment: Deployment; log: string }> {
  await client.ensureApp(app);
  const { id } = await client.createDeployment(app, { config, production });
  await client.sendFiles(id, archive);
  let log = "";
  const onOutput = (output: string) => {
    log += output;
  };
  return { deployment: await client.wait(id, { onOutput }), log };
}

interface Visit {
  readonly path?: string;
  readonly headers?: Record<string, string>;
}

/** Asks the web port with a `Host` of our choice, so no name has to resolve and no path is tidied up. */
export function visitRequest(address: string, { path, headers }: Visit = {}) {
  const url = new URL(address);
  return request({
    host: "127.0.0.1",
    port: DEPLOY_WEB_PORT,
    path: path ?? `${url.pathname}${url.search}`,
    headers: { host: url.host, ...headers },
    agent: false,
  });
}

export async function visit(address: string, options?: Visit) {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    visitRequest(address, options)
      .on("response", resolve)
      .on("error", reject)
      .end();
  });
  return {
    status: response.statusCode,
    headers: response.headers,
    body: await text(response),
  };
}
