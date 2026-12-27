import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { STACK_FILES } from "./product.ts";
import { UsageError } from "./usage-error.ts";

const OLDEST_ENGINE = 28;
const OLDEST_COMPOSE = { major: 2, minor: 21 } as const;
const ANSWER_MS = 60_000;
const STOP_MS = 180_000;
const START_SECONDS = 600;
const GVISOR_RUNTIME = "runsc";
const VARIABLE = /\b[A-Z][A-Z0-9_]{2,}\b/g;

const COMPOSE_FILES = STACK_FILES.filter((file) => file.endsWith(".yaml"));

interface Outcome {
  readonly succeeded: boolean;
  readonly output: string;
  readonly errors: string;
  readonly isMissing: boolean;
}

interface Options {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export function docker(
  args: readonly string[],
  { cwd, env, timeoutMs = ANSWER_MS }: Options = {},
): Promise<Outcome> {
  return new Promise((resolve) => {
    const program = spawn("docker", args, {
      cwd,
      env,
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let errors = "";
    program.stdout.setEncoding("utf8").on("data", (text) => {
      output += text;
    });
    program.stderr.setEncoding("utf8").on("data", (text) => {
      errors += text;
    });
    program.on("error", (error) => {
      const isMissing = "code" in error && error.code === "ENOENT";
      const { message } = error;
      resolve({ succeeded: false, output, errors: message, isMissing });
    });
    program.on("close", (code) => {
      resolve({ succeeded: code === 0, output, errors, isMissing: false });
    });
  });
}

/** Throws with what Docker said, for a call that has to work. */
export async function dockerLines(args: readonly string[]): Promise<string[]> {
  const { succeeded, output, errors } = await docker(args, {
    timeoutMs: STOP_MS,
  });
  if (succeeded) return output.split("\n").filter((line) => line !== "");
  throw new Error(errors.trim() || `docker ${args[0]} did not finish.`);
}

export interface DockerFacts {
  readonly engine: string;
  readonly compose: string;
  readonly hasGvisor: boolean;
}

function versionOf(text: string): { major: number; minor: number } {
  const [major = 0, minor = 0] = text.replace(/^v/, "").split(".").map(Number);
  return { major, minor };
}

export async function requireDocker(): Promise<DockerFacts> {
  const server = await docker(["version", "--format", "{{.Server.Version}}"]);
  if (server.isMissing) {
    throw new UsageError(
      "Docker is not installed. Get it from https://docs.docker.com/get-docker/ and run this again.",
    );
  }
  if (!server.succeeded) {
    throw new UsageError(
      `Docker does not answer. Start it, and check that you may use it.\n${server.errors.trim()}`,
    );
  }
  const engine = server.output.trim();
  if (versionOf(engine).major < OLDEST_ENGINE) {
    throw new UsageError(
      `This needs Docker Engine ${OLDEST_ENGINE} or later, and you have ${engine}: https://docs.docker.com/engine/install/`,
    );
  }
  const plugin = await docker(["compose", "version", "--short"]);
  const compose = plugin.output.trim();
  const { major, minor } = versionOf(compose);
  const isRecent =
    major > OLDEST_COMPOSE.major ||
    (major === OLDEST_COMPOSE.major && minor >= OLDEST_COMPOSE.minor);
  if (!plugin.succeeded || !isRecent) {
    const found = plugin.succeeded ? `you have ${compose}` : "it is missing";
    throw new UsageError(
      `This needs Docker Compose ${OLDEST_COMPOSE.major}.${OLDEST_COMPOSE.minor} or later, and ${found}: https://docs.docker.com/compose/install/`,
    );
  }
  const [runtimes = "{}"] = await dockerLines([
    "info",
    "--format",
    "{{json .Runtimes}}",
  ]);
  const hasGvisor = GVISOR_RUNTIME in JSON.parse(runtimes);
  return { engine, compose, hasGvisor };
}

/** Compose prefers the shell to `.env`, so a variable left there by something else would win. */
async function environmentFor(folder: string): Promise<NodeJS.ProcessEnv> {
  const texts = await Promise.all(
    [".env", ...COMPOSE_FILES].map((file) =>
      readFile(join(folder, file), "utf8").catch(() => ""),
    ),
  );
  const ours = new Set(texts.join("\n").match(VARIABLE));
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !ours.has(name) && !name.startsWith("COMPOSE_"),
    ),
  );
}

/** Its progress goes to the terminal as it comes. */
export async function startStack(folder: string): Promise<boolean> {
  const env = await environmentFor(folder);
  const args = ["compose", "up", "--detach", "--no-build", "--wait"];
  args.push("--wait-timeout", String(START_SECONDS));
  return new Promise((resolve) => {
    const program = spawn("docker", args, {
      cwd: folder,
      env,
      stdio: ["ignore", "inherit", "inherit"],
    });
    program.on("error", () => resolve(false));
    program.on("close", (code) => resolve(code === 0));
  });
}

/** In the order Compose knows, so that a part can finish while those it needs still run. */
export async function stopStack(folder: string): Promise<boolean> {
  const env = await environmentFor(folder);
  const args = ["compose", "stop"];
  const { succeeded } = await docker(args, {
    cwd: folder,
    env,
    timeoutMs: STOP_MS,
  });
  return succeeded;
}
