import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { GateClient } from "../adapters/gate-client.ts";
import { HTTP_STATUS, SECOND_MS } from "../constants.ts";
import { AppError } from "../errors.ts";
import type { Logger } from "../logger.ts";
import type { DeploymentRecord, Store } from "../store/store.ts";
import type { AppValues } from "./app-values.ts";
import type { ContainerRecord, ContainerRuntime } from "./container-runtime.ts";
import { hostOfDeployment } from "./hosts.ts";

const PROBE_PAUSE_MS = 250;
const PROBE_TIMEOUT_MS = 5 * SECOND_MS;
const FIRST_RETRY_MS = SECOND_MS;
const LONGEST_RETRY_MS = 60 * SECOND_MS;
/** A program that ran this long before it ended starts its count of failures anew. */
const STEADY_MS = 60 * SECOND_MS;
const LAST_LINES = 200;

/** What the server knows of one deployment's program. */
interface Program {
  /** Set while it starts: whoever needs it waits for the same start. */
  starting: Promise<void> | null;
  /** Set while it goes away: a start waits for the end of it. */
  stopping: Promise<void> | null;
  isUp: boolean;
  upSince: number;
  /** When it last came up or went. A list read before that says nothing about it. */
  changedAt: number;
  uses: number;
  lastUsedAt: number;
  failures: number;
  retryAt: number;
  /** What it printed before it ended. */
  lastOutput: string;
}

export interface FleetOptions {
  readonly runtime: ContainerRuntime;
  readonly gate: GateClient;
  readonly store: Store;
  readonly values: AppValues;
  readonly defaultImage: string;
  readonly baseUrl: string;
  readonly maxRunning: number;
  readonly idleMs: number;
  readonly startMs: number;
  readonly logger: Logger;
}

/** Keeps the programs in production running, and starts the others when somebody asks for them. */
export class Fleet {
  readonly #options: FleetOptions;
  readonly #programs = new Map<string, Program>();
  #publishing: Promise<unknown> = Promise.resolve();
  #lastSyncAt = 0;

  constructor(options: FleetOptions) {
    this.#options = options;
  }

  /** Counts a visitor, which keeps the program from being stopped, until the function returned is called. */
  use(id: string): () => void {
    const program = this.#programOf(id);
    program.uses += 1;
    let isReleased = false;
    return () => {
      if (isReleased) return;
      isReleased = true;
      program.uses -= 1;
      program.lastUsedAt = Date.now();
    };
  }

  /** Resolves once the program answers. */
  async ensure(id: string): Promise<void> {
    const program = this.#programOf(id);
    program.lastUsedAt = Date.now();
    if (program.isUp) return;
    if (program.starting === null && Date.now() < program.retryAt) {
      throw new AppError("app_not_answering");
    }
    program.starting ??= this.#start(id, program).finally(() => {
      program.starting = null;
    });
    await program.starting;
  }

  /** Starts it with the values of now, in place of the one that runs. */
  async restart(id: string): Promise<void> {
    const program = this.#programOf(id);
    await program.starting?.catch(() => undefined);
    program.isUp = false;
    program.retryAt = 0;
    await this.ensure(id);
  }

  async logs(id: string, lines: number): Promise<string> {
    const output = await this.#options.runtime.appLogs(id, lines);
    if (output !== "") return output;
    return this.#programs.get(id)?.lastOutput ?? "";
  }

  /** Removes the program and its files. */
  async forget(id: string): Promise<void> {
    const starting = this.#programs.get(id)?.starting ?? null;
    this.#programs.delete(id);
    await this.#options.runtime.removeFiles(id);
    await this.publish().catch(() => undefined);
    if (starting === null) return;
    // It sees that its container is gone, and may have made it a moment ago.
    await starting.catch(() => undefined);
    await this.#options.runtime.removeFiles(id);
  }

  /** Whether the driver and the gate answered lately. */
  isInTouch(): boolean {
    return Date.now() - this.#lastSyncAt < 60 * SECOND_MS;
  }

  /**
   * Tells the gate which containers there are. One at a time, each with a list
   * read in its own turn, so an old list never replaces a newer one.
   */
  publish(): Promise<readonly ContainerRecord[]> {
    const turn = this.#publishing.then(async () => {
      const records = await this.#options.runtime.list();
      const running = records.filter(({ isRunning }) => isRunning);
      await this.#options.gate.setContainers(running);
      return records;
    });
    this.#publishing = turn.catch(() => undefined);
    return turn;
  }

  /** One pass that brings what runs in line with what should. */
  async sync(): Promise<void> {
    const listedAt = Date.now();
    const records = await this.publish();
    this.#lastSyncAt = Date.now();
    const apps = records.filter(({ role }) => role === "app");
    for (const { id, isRunning } of apps) {
      if (this.#programOf(id).changedAt < listedAt) {
        await this.#check(id, isRunning);
      }
    }
    const seen = new Set(apps.map(({ id }) => id));
    for (const [id, program] of this.#programs) {
      const isGone = program.isUp && !seen.has(id);
      if (isGone && program.changedAt < listedAt) this.#noteEnd(program);
    }
    await this.#stopIdle();
    for (const { id, config } of this.#options.store.inProduction()) {
      const program = this.#programOf(id);
      const isDue = config.kind === "server" && Date.now() >= program.retryAt;
      // A failure is logged where it happens, and tried again in a later pass.
      if (isDue) void this.ensure(id).catch(() => undefined);
    }
  }

  async #check(id: string, isRunning: boolean): Promise<void> {
    const { runtime, store, logger } = this.#options;
    const deployment = store.findDeployment(id);
    if (deployment === null) return runtime.removeFiles(id);
    const program = this.#programOf(id);
    if (program.starting !== null || program.stopping !== null) return;
    if (isRunning) {
      // One from before this server started.
      if (!program.isUp) this.#noteUp(program);
      return;
    }
    program.lastOutput = await runtime.appLogs(id, LAST_LINES);
    this.#noteEnd(program);
    logger.warn({ id, app: deployment.app }, "a program ended by itself");
    await this.#stop(id, program);
  }

  #programOf(id: string): Program {
    const known = this.#programs.get(id);
    if (known !== undefined) return known;
    const program: Program = {
      starting: null,
      stopping: null,
      isUp: false,
      upSince: 0,
      changedAt: 0,
      uses: 0,
      lastUsedAt: Date.now(),
      failures: 0,
      retryAt: 0,
      lastOutput: "",
    };
    this.#programs.set(id, program);
    return program;
  }

  #noteUp(program: Program): void {
    program.isUp = true;
    program.upSince = Date.now();
    program.changedAt = Date.now();
    program.lastUsedAt = Date.now();
  }

  /** Waits longer after each failure, so a program that cannot run does not keep the host busy. */
  #noteEnd(program: Program): void {
    const wasSteady = program.isUp && Date.now() - program.upSince >= STEADY_MS;
    program.isUp = false;
    program.changedAt = Date.now();
    program.failures = wasSteady ? 1 : program.failures + 1;
    const pause = FIRST_RETRY_MS * 2 ** Math.min(program.failures - 1, 10);
    program.retryAt = Date.now() + Math.min(pause, LONGEST_RETRY_MS);
  }

  async #start(id: string, program: Program): Promise<void> {
    const { runtime, store, values, logger, defaultImage } = this.#options;
    const deployment = store.deployment(id);
    const { app, config } = deployment;
    try {
      await program.stopping;
      await this.#makeRoom(id);
      await runtime.startApp({
        id,
        image: config.image ?? defaultImage,
        command: config.start ?? [],
        env: values.of(app),
        services: config.services ?? [],
      });
      await this.publish();
      await this.#answered(deployment);
      this.#noteUp(program);
    } catch (error) {
      if (error instanceof AppError && error.code === "too_many_running") {
        throw error;
      }
      this.#noteEnd(program);
      logger.warn({ err: error, id, app }, "a program did not start");
      program.lastOutput = await runtime
        .appLogs(id, LAST_LINES)
        .catch(() => "");
      await this.#takeAway(id).catch(() => undefined);
      throw new AppError("app_not_answering", undefined, { cause: error });
    }
  }

  /** Asks the program for its health path until it answers well, ends, or is out of time. */
  async #answered(deployment: DeploymentRecord): Promise<void> {
    const { runtime, startMs } = this.#options;
    const { id } = deployment;
    const deadline = Date.now() + startMs;
    let last = "nothing listens on its port";
    while (Date.now() < deadline) {
      const status = await this.#probe(deployment).catch(() => null);
      if (status !== null && status < HTTP_STATUS.badRequest) return;
      if (status !== null) last = `its health path answers ${status}`;
      const records = await runtime.list();
      const isRunning = records.some(
        (record) =>
          record.role === "app" && record.id === id && record.isRunning,
      );
      if (!isRunning) throw new Error("The program ended");
      await sleep(PROBE_PAUSE_MS);
    }
    throw new Error(`The program was not up in time: ${last}`);
  }

  async #probe({ id, config }: DeploymentRecord): Promise<number> {
    const socket = await this.#options.gate.connect(id);
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          path: config.healthPath ?? "/",
          headers: {
            host: hostOfDeployment(this.#options.baseUrl, id),
            connection: "close",
          },
          createConnection: () => socket,
          timeout: PROBE_TIMEOUT_MS,
        },
        (response) => {
          resolve(response.statusCode ?? 0);
          response.destroy();
        },
      );
      outgoing.on("timeout", () => outgoing.destroy(new Error("No answer")));
      outgoing.on("error", reject);
      outgoing.end();
    });
  }

  #canStop(id: string, { starting, isUp, uses }: Program): boolean {
    const isIdle = isUp && starting === null && uses === 0;
    return isIdle && !this.#options.store.isInProduction(id);
  }

  async #stop(id: string, program: Program): Promise<void> {
    program.isUp = false;
    program.changedAt = Date.now();
    program.stopping ??= this.#takeAway(id).finally(() => {
      program.changedAt = Date.now();
      program.stopping = null;
    });
    await program.stopping;
  }

  /** The gate hears of it at once: the next program may get the same address. */
  async #takeAway(id: string): Promise<void> {
    await this.#options.runtime.stopApp(id);
    await this.publish();
  }

  async #stopIdle(): Promise<void> {
    const before = Date.now() - this.#options.idleMs;
    for (const [id, program] of this.#programs) {
      const isDue = program.lastUsedAt < before;
      if (isDue && this.#canStop(id, program)) await this.#stop(id, program);
    }
  }

  /** Stops the preview nobody has used for longest when the host runs as many programs as it may. */
  async #makeRoom(id: string): Promise<void> {
    const others = [...this.#programs].filter(
      ([other, { isUp, starting }]) =>
        other !== id && (isUp || starting !== null),
    );
    if (others.length < this.#options.maxRunning) return;
    const [longest] = others
      .filter(([other, program]) => this.#canStop(other, program))
      .sort(([, one], [, other]) => one.lastUsedAt - other.lastUsedAt);
    if (longest === undefined) throw new AppError("too_many_running");
    await this.#stop(...longest);
  }
}
