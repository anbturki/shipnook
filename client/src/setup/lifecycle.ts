import { access, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  docker,
  dockerLines,
  requireDocker,
  startStack,
  stopStack,
} from "./docker.ts";
import { claimFolder, quoted, readProject, removeFolder } from "./folder.ts";
import {
  COMMAND,
  DATA,
  INSTALL_LABELS,
  KEPT_ON_STOP,
  LOST_ON_STOP,
  NAME,
} from "./product.ts";
import { openTerminal, print } from "./terminal.ts";
import { UsageError } from "./usage-error.ts";

const STOP_WARNING =
  LOST_ON_STOP === null
    ? ""
    : `                                       Deletes ${LOST_ON_STOP}, and asks first.\n`;

export const LIFECYCLE_USAGE = `Usage:
  ${COMMAND} start [FOLDER]             Starts it again, or takes a change in .env.
  ${COMMAND} stop [FOLDER] [--yes]      Stops it and keeps ${KEPT_ON_STOP}.
${STOP_WARNING}  ${COMMAND} uninstall [FOLDER] [--yes] Removes it with its data and the folder.
                                       --yes asks nothing.
`;

const LABEL = {
  project: "com.docker.compose.project",
  folder: "com.docker.compose.project.working_dir",
} as const;

const REMOVE_ATTEMPTS = 20;
const REMOVE_PAUSE_MS = 1_000;
const REMOVE_MS = 120_000;

const isThere = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

/** Compose's own label finds the stack, the others what its servers made. */
async function labelled(
  command: readonly string[],
  project: string,
  labels: readonly string[] = [LABEL.project, ...INSTALL_LABELS],
): Promise<string[]> {
  const found = await Promise.all(
    labels.map((label) =>
      dockerLines([...command, "--filter", `label=${label}=${project}`]),
    ),
  );
  return [...new Set(found.flat())];
}

const KINDS = {
  containers: {
    list: ["ps", "--all", "--quiet", "--no-trunc"],
    remove: ["rm", "--force", "--volumes"],
  },
  networks: {
    list: ["network", "ls", "--quiet", "--no-trunc"],
    remove: ["network", "rm"],
  },
  volumes: { list: ["volume", "ls", "--quiet"], remove: ["volume", "rm"] },
} as const;

/** Some containers go away by themselves once stopped, and hold their networks and volumes until then. */
async function removeEvery(
  kind: keyof typeof KINDS,
  project: string,
): Promise<void> {
  const { list, remove } = KINDS[kind];
  let problem = "";
  for (let attempt = 0; attempt < REMOVE_ATTEMPTS; attempt += 1) {
    const found = await labelled(list, project);
    if (found.length === 0) return;
    const { errors } = await docker([...remove, ...found], {
      timeoutMs: REMOVE_MS,
    });
    problem = errors.trim();
    if (problem !== "") await sleep(REMOVE_PAUSE_MS);
  }
  throw new Error(
    `Some ${kind} are still there, so the folder stays. Run this again.\n${problem}`,
  );
}

/** A copy of the folder names the same containers, and they belong to the first one. */
async function refuseCopy(folder: string, project: string): Promise<void> {
  const format = `{{.Label "${LABEL.folder}"}}`;
  const command = ["ps", "--all", "--format", format];
  const own = await realpath(folder);
  for (const other of await labelled(command, project, [LABEL.project])) {
    const isElsewhere = (await realpath(other).catch(() => own)) !== own;
    if (isElsewhere && (await isThere(other))) {
      throw new UsageError(
        `These containers were started from ${other}. Name that folder instead.`,
      );
    }
  }
}

async function removeContainers(folder: string, project: string) {
  if (!(await stopStack(folder))) {
    const own = await labelled(KINDS.containers.list, project, [LABEL.project]);
    if (own.length > 0) await dockerLines(["stop", ...own]);
  }
  const made = await labelled(KINDS.containers.list, project, INSTALL_LABELS);
  if (made.length > 0) await docker(["stop", ...made]);
  await removeEvery("containers", project);
  await removeEvery("networks", project);
}

async function find(folder: string | undefined) {
  const path = resolve(folder ?? NAME);
  const project = await readProject(path);
  await requireDocker();
  await refuseCopy(path, project);
  return { folder: path, project };
}

function read(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      yes: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (positionals.length > 1) throw new UsageError("Name one folder.");
  return { ...values, folder: positionals[0] };
}

export function startProblem(folder: string): Error {
  const at = quoted(folder);
  return new Error(
    `\nIt did not start. The folder ${folder} stays as it is.\n  See why:    cd ${at} && docker compose logs --tail 50\n  Try again:  ${COMMAND} start ${at}\n  Remove it:  ${COMMAND} uninstall ${at}`,
  );
}

export async function start(args: string[]): Promise<void> {
  const given = read(args);
  if (given.help) return print(LIFECYCLE_USAGE);
  const { folder, project } = await find(given.folder);
  await claimFolder(folder, project);
  if (!(await startStack(folder))) throw startProblem(folder);
  print(`\n${NAME} runs, from ${folder}.`);
}

/** What the servers made, without the parts of the stack that carry the same label. */
async function madeByServers(project: string): Promise<string[]> {
  const { list } = KINDS.containers;
  const stack = await labelled(list, project, [LABEL.project]);
  const all = await labelled(list, project, INSTALL_LABELS);
  return all.filter((id) => !stack.includes(id));
}

async function isSure(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    throw new UsageError(
      "This deletes data and there is no terminal to ask in. Add --yes to go on.",
    );
  }
  const terminal = openTerminal();
  const choice = terminal.choose(`${question} It cannot be undone.`, [
    { value: false, label: "No" },
    { value: true, label: "Yes, delete" },
  ]);
  return choice.finally(() => terminal.close());
}

async function mayStop(project: string): Promise<boolean> {
  if (LOST_ON_STOP === null) return true;
  const { length } = await madeByServers(project);
  if (length === 0) return true;
  print(`Running now: ${length}. A stop deletes ${LOST_ON_STOP}.\n`);
  return isSure(`Stop, and delete ${LOST_ON_STOP}?`);
}

export async function stop(args: string[]): Promise<void> {
  const given = read(args);
  if (given.help) return print(LIFECYCLE_USAGE);
  const { folder, project } = await find(given.folder);
  if (!given.yes && !(await mayStop(project))) {
    print("Nothing was stopped.");
    return;
  }
  print("Stopping, which can take a minute.");
  await removeContainers(folder, project);
  print(`Stopped ${folder}. It keeps ${KEPT_ON_STOP}. Start it again:\n`);
  print(`  ${COMMAND} start ${quoted(folder)}`);
}

export async function uninstall(args: string[]): Promise<void> {
  const given = read(args);
  if (given.help) return print(LIFECYCLE_USAGE);
  const { folder, project } = await find(given.folder);
  const containers = await labelled(KINDS.containers.list, project);
  const volumes = await labelled(KINDS.volumes.list, project);
  print(`${folder}, with its passwords and keys`);
  print(`${containers.length} containers`);
  print(`${volumes.length} volumes, with ${DATA}\n`);
  if (!given.yes && !(await isSure("Delete all of this?"))) {
    print("Nothing was removed.");
    return;
  }
  print("Removing, which can take a minute.");
  await removeContainers(folder, project);
  await removeEvery("volumes", project);
  const others = await removeFolder(folder);
  if (others.length > 0) {
    print(`These are not from setup and stay in ${folder}:`);
    print(`  ${others.join("\n  ")}`);
  }
  print("Removed. The downloaded images stay: `docker image prune -a` deletes");
  print("every image that no container uses, those of other projects too.");
}
