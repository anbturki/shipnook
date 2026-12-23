import { createReadStream, createWriteStream, mkdirSync } from "node:fs";
import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SECOND_MS, WORKSPACE } from "../constants.ts";
import { AppError } from "../errors.ts";
import { Failure } from "../failure.ts";
import {
  type ArchiveEntry,
  type ArchiveLimits,
  packArchive,
  readArchive,
} from "../files/archive.ts";
import type { BuildLogs } from "../files/build-logs.ts";
import type { Sites } from "../files/sites.ts";
import { FRAME_KIND, type Frame } from "../frames.ts";
import type { Logger } from "../logger.ts";
import type { DeploymentRecord, Store } from "../store/store.ts";
import type {
  BuildCommand,
  ContainerRuntime,
  RunOptions,
} from "./container-runtime.ts";
import type { Fleet } from "./fleet.ts";
import type { Releases } from "./releases.ts";

/** For the files on their way in and out of a build, each. */
const TRANSFER_MS = 300 * SECOND_MS;
const UNSENT_MS = 3_600 * SECOND_MS;
const MAX_LINKS_NAMED = 20;
const LAST_LINES = 200;
const PART = ".part";

export interface DeployerOptions {
  readonly runtime: ContainerRuntime;
  readonly fleet: Fleet;
  readonly releases: Releases;
  readonly store: Store;
  readonly sites: Sites;
  readonly logs: BuildLogs;
  readonly uploads: string;
  readonly defaultImage: string;
  readonly maxBuilds: number;
  readonly buildMs: number;
  readonly maxUploadBytes: number;
  readonly limits: ArchiveLimits;
  readonly logger: Logger;
}

/** Takes a deployment from its files to an address that answers. */
export class Deployer {
  readonly #options: DeployerOptions;
  readonly #active = new Map<string, AbortController>();
  readonly #receiving = new Set<string>();
  /** Failures the store could not take, as when the disk is full. */
  readonly #unwritten = new Map<string, Failure>();

  constructor(options: DeployerOptions) {
    this.#options = options;
    mkdirSync(options.uploads, { recursive: true });
  }

  /** Goes on after a restart: what was under way has failed, what waited still waits. */
  async resume(): Promise<void> {
    const { store, sites, logs, uploads, runtime, logger } = this.#options;
    for (const { role, id } of await runtime.list()) {
      if (role !== "build") continue;
      await runtime
        .removeBuild(id)
        .catch((error) => logger.warn({ err: error, id }, "clean-up is late"));
    }
    for (const { id } of store.withStatus("building", "starting")) {
      await this.#fail(id, new Failure("interrupted", "The server restarted."));
    }
    const isForgotten = (id: string) => store.findDeployment(id) === null;
    for (const id of (await sites.list()).filter(isForgotten)) {
      await sites.remove(id);
    }
    for (const id of (await logs.list()).filter(isForgotten)) {
      await logs.remove(id);
    }
    const waiting = store.withStatus("queued").map(({ id }) => id);
    for (const name of await readdir(uploads)) {
      if (!waiting.includes(name)) await rm(join(uploads, name));
    }
    this.#next();
  }

  /** Keeps a deployment's files, and puts it in the queue. */
  async receive(id: string, source: AsyncIterable<Buffer>): Promise<void> {
    const { store } = this.#options;
    const isExpected = store.deployment(id).status === "awaiting_files";
    if (!isExpected || this.#receiving.has(id)) {
      throw new AppError("files_already_sent");
    }
    this.#receiving.add(id);
    const path = this.#uploadOf(id);
    try {
      const limit = atMost(this.#options.maxUploadBytes);
      await pipeline(source, limit, createWriteStream(path + PART));
      store.deployment(id);
      await rename(path + PART, path);
    } catch (error) {
      await rm(path + PART, { force: true });
      throw error;
    } finally {
      this.#receiving.delete(id);
    }
    store.setStatus(id, "queued");
    this.#next();
  }

  async remove(id: string): Promise<void> {
    const { store, releases } = this.#options;
    store.deployment(id);
    if (!store.deleteDeployment(id)) {
      throw new AppError("deployment_in_production");
    }
    this.#active.get(id)?.abort();
    await rm(this.#uploadOf(id), { force: true });
    await releases.discard(id);
  }

  async removeApp(app: string): Promise<void> {
    const { store, releases } = this.#options;
    store.app(app);
    const ids = store.deploymentsOf(app).map(({ id }) => id);
    store.deleteApp(app);
    for (const id of ids) this.#active.get(id)?.abort();
    for (const id of ids) {
      await rm(this.#uploadOf(id), { force: true });
      await releases.discard(id);
    }
  }

  /** Clears what nobody waits for any more. */
  async sweep(): Promise<void> {
    const { store, runtime, fleet } = this.#options;
    for (const [id, failure] of [...this.#unwritten]) {
      this.#unwritten.delete(id);
      if (store.findDeployment(id) !== null) await this.#fail(id, failure);
    }
    const before = new Date(Date.now() - UNSENT_MS).toISOString();
    for (const { id, createdAt } of store.withStatus("awaiting_files")) {
      if (createdAt >= before || this.#receiving.has(id)) continue;
      const message = "Its files were not sent.";
      await this.#fail(id, new Failure("files_not_sent", message));
    }
    for (const { role, id } of await runtime.list()) {
      if (role === "build" && !this.#active.has(id)) {
        await runtime.removeBuild(id);
      }
    }
    for (const id of await runtime.listFiles()) {
      if (store.findDeployment(id) === null) await fleet.forget(id);
    }
  }

  #next(): void {
    const { store, maxBuilds } = this.#options;
    for (const deployment of store.withStatus("queued")) {
      if (this.#active.size >= maxBuilds) return;
      const { id } = deployment;
      if (this.#active.has(id) || this.#unwritten.has(id)) continue;
      this.#run(deployment).catch((error) =>
        this.#options.logger.error({ err: error, id }, "a deploy was lost"),
      );
    }
  }

  async #run(deployment: DeploymentRecord): Promise<void> {
    const { store, releases, logs, logger } = this.#options;
    const { id, app, number, wantsProduction } = deployment;
    const abort = new AbortController();
    this.#active.set(id, abort);
    try {
      store.setStatus(id, "building");
      await this.#deploy(deployment, abort.signal);
      abort.signal.throwIfAborted();
      store.markReady(id);
      await logs.note(id, "Ready.");
      logger.info({ id, app, number }, "deployed");
      if (wantsProduction) await this.#promote(deployment);
    } catch (error) {
      // One that was removed while it was made leaves nothing behind.
      if (store.findDeployment(id) === null) await this.#discard(id);
      else await this.#fail(id, error);
    } finally {
      this.#active.delete(id);
      await rm(this.#uploadOf(id), { force: true });
      this.#next();
    }
    await releases
      .prune(app)
      .catch((error) => logger.warn({ err: error, app }, "clean-up is late"));
  }

  async #promote(deployment: DeploymentRecord): Promise<void> {
    const { releases, logs } = this.#options;
    const isPromoted = await releases.promoteIfLatest(deployment);
    const line = isPromoted
      ? "In production."
      : "Not in production: a later deployment already is.";
    await logs.note(deployment.id, line);
  }

  async #discard(id: string): Promise<void> {
    const { releases, logger } = this.#options;
    await releases
      .discard(id)
      .catch((error) => logger.warn({ err: error, id }, "clean-up is late"));
  }

  async #fail(id: string, error: unknown): Promise<void> {
    const { store, logs, fleet, sites, logger } = this.#options;
    const failure =
      error instanceof Failure
        ? error
        : new Failure("server_error", "The server could not go on.");
    if (error !== failure) logger.error({ err: error, id }, "a deploy failed");
    if (store.findDeployment(id)?.status === "ready") return;
    try {
      store.setStatus(id, "failed", failure.reason);
    } catch (cause) {
      this.#unwritten.set(id, failure);
      logger.error({ err: cause, id }, "a failure could not be written down");
    }
    await logs
      .note(id, failure.message)
      .catch((cause) => logger.warn({ err: cause, id }, "a log is not whole"));
    try {
      await sites.remove(id);
      await fleet.forget(id);
    } catch (cause) {
      logger.warn({ err: cause, id }, "clean-up is late");
    }
  }

  async #deploy(deployment: DeploymentRecord, signal: AbortSignal) {
    const { limits } = this.#options;
    const { id, config } = deployment;
    if (config.build !== undefined) {
      return this.#build(deployment, config.build, signal);
    }
    const transfer = AbortSignal.any([
      signal,
      AbortSignal.timeout(TRANSFER_MS),
    ]);
    const upload = createReadStream(this.#uploadOf(id), { signal: transfer });
    await this.#place(deployment, readArchive(upload, limits, config.output));
  }

  /** Runs the build in a container of its own, and takes its output from there. */
  async #build(
    deployment: DeploymentRecord,
    script: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { runtime, fleet, logs, limits, buildMs, defaultImage, logger } =
      this.#options;
    const { id, config } = deployment;
    const run = (argv: string[], options: RunOptions) =>
      this.#runLogged(id, { argv, env: config.buildEnv ?? {} }, options);
    try {
      await runtime.startBuild(id, config.image ?? defaultImage);
      await fleet.publish();

      const unpacked = await run(["tar", "-xzf", "-", "--no-same-owner"], {
        stdin: createReadStream(this.#uploadOf(id)),
        signal: AbortSignal.any([signal, AbortSignal.timeout(TRANSFER_MS)]),
      });
      if (unpacked !== 0) {
        throw new Failure("files_not_valid", "The files did not unpack.");
      }

      await logs.note(id, script);
      const deadline = AbortSignal.timeout(buildMs);
      const exitCode = await run(["sh", "-c", script], {
        signal: AbortSignal.any([signal, deadline]),
      }).catch((error) => {
        if (!deadline.aborted) throw error;
        const seconds = buildMs / SECOND_MS;
        throw new Failure("build_timed_out", `Not done in ${seconds} seconds.`);
      });
      if (exitCode === null) {
        throw new Failure("build_failed", "The build's container ended.");
      }
      if (exitCode !== 0) {
        throw new Failure("build_failed", `The build ended with ${exitCode}.`);
      }

      const output = `${WORKSPACE}/${config.output ?? ""}`;
      const isThere = await run(["test", "-d", output], { signal });
      if (isThere !== 0) {
        const name = config.output ?? "";
        throw new Failure("output_missing", `The build made no ${name}.`);
      }
      const frames = runtime.runInBuild(
        id,
        { argv: ["tar", "-cf", "-", "-C", output, "."], env: {} },
        { signal: AbortSignal.any([signal, AbortSignal.timeout(TRANSFER_MS)]) },
      );
      await this.#place(deployment, readArchive(bytesOf(frames), limits));
    } finally {
      await runtime.removeBuild(id);
      await fleet
        .publish()
        .catch((error) => logger.warn({ err: error, id }, "the gate is late"));
    }
  }

  async #runLogged(
    id: string,
    command: BuildCommand,
    options: RunOptions,
  ): Promise<number | null> {
    const { runtime, logs } = this.#options;
    let exitCode: number | null = null;
    for await (const frame of runtime.runInBuild(id, command, options)) {
      if (frame.kind === FRAME_KIND.exit) exitCode = frame.exitCode;
      else await logs.add(id, frame.bytes);
    }
    options.signal?.throwIfAborted();
    return exitCode;
  }

  /** Puts the files where they are served or run from, and makes sure a program answers. */
  async #place(
    { id, config }: DeploymentRecord,
    files: AsyncIterable<ArchiveEntry>,
  ): Promise<void> {
    const { sites, logs, runtime, store, fleet, defaultImage } = this.#options;
    if (config.kind === "static") {
      const links = await sites.write(id, files);
      if (links.length > 0) {
        const named = links.slice(0, MAX_LINKS_NAMED).join(", ");
        await logs.note(id, `Left out ${links.length} links: ${named}`);
      }
      return;
    }
    await runtime.putFiles(
      id,
      config.image ?? defaultImage,
      packArchive(files),
    );
    store.setStatus(id, "starting");
    await logs.note(id, `Starting ${(config.start ?? []).join(" ")}`);
    try {
      await fleet.ensure(id);
    } catch (error) {
      await logs.add(id, await fleet.logs(id, LAST_LINES));
      throw new Failure("did_not_start", reasonOf(error));
    }
  }

  #uploadOf(id: string): string {
    return join(this.#options.uploads, id);
  }
}

/** The fleet says that a program does not answer, and keeps why as the cause. */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return "The program did not start.";
  return error.cause instanceof Error ? error.cause.message : error.message;
}

function atMost(maxBytes: number): Transform {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > maxBytes) done(new AppError("body_too_large"));
      else done(null, chunk);
    },
  });
}

/** What a command prints to its standard output, or a failure when it ends badly. */
async function* bytesOf(frames: AsyncIterable<Frame>) {
  for await (const frame of frames) {
    if (frame.kind === FRAME_KIND.stdout) yield frame.bytes;
    if (frame.kind === FRAME_KIND.exit && frame.exitCode !== 0) {
      throw new Failure("server_error", "The build's output did not come out.");
    }
  }
}
