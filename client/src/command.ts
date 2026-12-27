#!/usr/bin/env node
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { ShipnookError } from "./api-error.ts";
import { createDeployClient } from "./client.ts";
import { CONFIG_FILE, filesToSend, pack, readProject } from "./project.ts";
import { start, stop, uninstall } from "./setup/lifecycle.ts";
import { setup } from "./setup/setup.ts";
import { UsageError } from "./setup/usage-error.ts";
import type { App, Page } from "./types.ts";

const URL_VARIABLE = "DEPLOY_URL";
const KEY_VARIABLE = "DEPLOY_API_KEY";
const HTTP_VARIABLE = "DEPLOY_ALLOW_HTTP";
const EXIT = { failed: 1, usage: 2 } as const;
const PAGE = 100;
const DEPLOYMENT_ID = /^d[0-9a-f]{24}$/;

const USAGE = `Usage:
  shipnook setup [FOLDER]           Installs the server with Docker. --help lists the settings.
  shipnook start [FOLDER]           Starts that server again, or takes a change in its .env.
  shipnook stop [FOLDER]            Stops that server and keeps its data and the folder.
  shipnook uninstall [FOLDER] [--yes]
      Removes that server with its data and the folder. --yes asks nothing.

  shipnook deploy [FOLDER] [--production]
      Sends the folder and builds it, as its ${CONFIG_FILE} says.

  shipnook list                     The apps.
  shipnook list APP                 An app's deployments, newest first.
  shipnook promote ID               Puts a deployment into production.
  shipnook rollback APP             Puts back what was there before.
  shipnook restart APP              Starts the program in production anew.
  shipnook logs APP|ID [--build] [--lines N]
      What the program printed last, or what the build printed.
  shipnook set APP NAME             Reads the value from standard input.
  shipnook unset APP NAME
  shipnook domain add|remove APP HOST
  shipnook delete APP|ID            An app with all it has, or one deployment.

All but the first four read ${URL_VARIABLE} and ${KEY_VARIABLE} from the environment.
`;

// biome-ignore lint/suspicious/noControlCharactersInRegex: these are what a terminal would obey
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Builds and programs print what they like: shown, never obeyed by the terminal. */
const shown = (given: string) =>
  given
    .replaceAll("\r\n", "\n")
    .replace(
      CONTROL,
      (one) => `\\x${one.charCodeAt(0).toString(16).padStart(2, "0")}`,
    );
const say = (line: string) => process.stderr.write(`${shown(line)}\n`);
const print = (line: string) => process.stdout.write(`${shown(line)}\n`);

function connected() {
  const url = process.env[URL_VARIABLE];
  const apiKey = process.env[KEY_VARIABLE];
  if (!url || !apiKey) {
    throw new UsageError(`Set ${URL_VARIABLE} and ${KEY_VARIABLE}.`);
  }
  const allowHttp = process.env[HTTP_VARIABLE] === "true";
  return createDeployClient({ url, apiKey, allowHttp });
}

function plain(args: string[], count: number): string[] {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  if (positionals.length !== count) {
    throw new UsageError("This command takes other arguments.");
  }
  return positionals;
}

async function everyPage<T>(
  read: (cursor?: string) => Promise<Page<T>>,
): Promise<T[]> {
  const found: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await read(cursor);
    found.push(...page.data);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return found;
}

async function deploy(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { production: { type: "boolean" } },
  });
  if (positionals.length > 1) throw new UsageError("Give one folder.");
  const folder = resolve(positionals[0] ?? ".");
  const { app, config } = await readProject(folder);
  const client = connected();
  const files = await filesToSend(folder, config);
  if (files.length === 0) throw new Error("There are no files to send.");
  const archive = await pack(folder, files);
  await client.ensureApp(app);
  const { production } = values;
  const { id, number } = await client.createDeployment(app, {
    config,
    production,
  });
  say(`${app} #${number} ${id}: sending ${files.length} files`);
  await client.sendFiles(id, archive);
  const onOutput = (output: string) => process.stderr.write(shown(output));
  const done = await client.wait(id, { onOutput });
  if (done.status === "failed") {
    throw new Error(`The deployment failed: ${done.failure}.`);
  }
  print(done.url);
  if (done.isProduction) {
    const { url, domains } = await client.getApp(app);
    for (const address of [url, ...domains]) print(address);
  }
}

async function list(args: string[]): Promise<void> {
  const { positionals } = parseArgs({ args, allowPositionals: true });
  const [app, ...more] = positionals;
  if (more.length > 0) throw new UsageError("Give one app.");
  const client = connected();
  if (app === undefined) {
    const apps = await everyPage((cursor) =>
      client.listApps({ limit: PAGE, cursor }),
    );
    for (const { name, url, productionDeployment, domains } of apps) {
      const at = productionDeployment ?? "nothing in production";
      print([name, url, at, ...domains].join("  "));
    }
    return;
  }
  const deployments = await everyPage((cursor) =>
    client.listDeployments(app, { limit: PAGE, cursor }),
  );
  for (const { id, number, status, failure, ...rest } of deployments) {
    const state = failure === null ? status : `${status} (${failure})`;
    const mark = rest.isProduction ? "  in production" : "";
    print(`#${number}  ${id}  ${state}  ${rest.createdAt}${mark}`);
  }
}

function describe({ name, url, productionDeployment }: App): void {
  print(`${name}: ${productionDeployment} is in production at ${url}`);
}

async function promote(args: string[]): Promise<void> {
  const [id = ""] = plain(args, 1);
  describe(await connected().promote(id));
}

async function rollBack(args: string[]): Promise<void> {
  const [app = ""] = plain(args, 1);
  describe(await connected().rollBack(app));
}

async function restart(args: string[]): Promise<void> {
  const [app = ""] = plain(args, 1);
  await connected().restart(app);
}

async function logs(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { build: { type: "boolean" }, lines: { type: "string" } },
  });
  const [name = "", ...more] = positionals;
  if (name === "" || more.length > 0) {
    throw new UsageError("Give an app or a deployment's id.");
  }
  const lines = Number(values.lines ?? 200);
  if (!Number.isInteger(lines)) {
    throw new UsageError("--lines takes a whole number.");
  }
  const client = connected();
  const id = DEPLOYMENT_ID.test(name)
    ? name
    : (await client.getApp(name)).productionDeployment;
  if (id === null) throw new Error(`${name} has nothing in production.`);
  if (!values.build) {
    process.stdout.write(shown(await client.logs(id, lines)));
    return;
  }
  let from = 0;
  for (;;) {
    const log = await client.buildLog(id, from);
    if (log.text === "") return;
    process.stdout.write(shown(log.text));
    from = log.next;
  }
}

async function set(args: string[]): Promise<void> {
  const [app = "", name = ""] = plain(args, 2);
  const client = connected();
  if (process.stdin.isTTY) say("Type the value, then Enter and Ctrl-D.");
  const value = (await text(process.stdin)).replace(/\r?\n$/, "");
  await client.ensureApp(app);
  await client.setValue(app, name, value);
  say(`Programs get it at their next start: shipnook restart ${app}`);
}

async function unset(args: string[]): Promise<void> {
  const [app = "", name = ""] = plain(args, 2);
  await connected().deleteValue(app, name);
}

async function domain(args: string[]): Promise<void> {
  const [action = "", app = "", host = ""] = plain(args, 3);
  if (action === "add") return connected().addDomain(app, host);
  if (action === "remove") return connected().removeDomain(app, host);
  throw new UsageError("Use domain add or domain remove.");
}

async function remove(args: string[]): Promise<void> {
  const [name = ""] = plain(args, 1);
  const client = connected();
  if (DEPLOYMENT_ID.test(name)) return client.deleteDeployment(name);
  return client.deleteApp(name);
}

type Command = (args: string[]) => Promise<void>;

/** These run on the server's own machine, and explain their arguments themselves. */
const SERVER_COMMANDS: ReadonlyMap<string, Command> = new Map([
  ["setup", setup],
  ["start", start],
  ["stop", stop],
  ["uninstall", uninstall],
]);

const COMMANDS: ReadonlyMap<string, Command> = new Map([
  ...SERVER_COMMANDS,
  ["deploy", deploy],
  ["list", list],
  ["promote", promote],
  ["rollback", rollBack],
  ["restart", restart],
  ["logs", logs],
  ["set", set],
  ["unset", unset],
  ["domain", domain],
  ["delete", remove],
]);

async function main([command = "", ...args]: string[]): Promise<number> {
  if (command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return 0;
  }
  const perform = COMMANDS.get(command);
  if (perform === undefined) throw new UsageError("Name a command.");
  await perform(args);
  return 0;
}

function isUsageProblem(error: unknown): boolean {
  if (error instanceof UsageError) return true;
  const code = error instanceof Error && "code" in error ? error.code : "";
  return String(code).startsWith("ERR_PARSE_ARGS");
}

function messageOf(error: unknown): string {
  if (error instanceof ShipnookError) {
    return `${error.message} (${error.code ?? error.status})`;
  }
  if (!(error instanceof Error)) return "Something went wrong.";
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return `${error.message}${cause}`;
}

process.exitCode = await main(process.argv.slice(2)).catch((error: unknown) => {
  say(messageOf(error));
  if (!isUsageProblem(error)) return EXIT.failed;
  if (SERVER_COMMANDS.has(process.argv[2] ?? "")) return EXIT.usage;
  say(`\n${USAGE}`);
  return EXIT.usage;
});
