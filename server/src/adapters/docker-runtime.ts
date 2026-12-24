import type { Socket } from "node:net";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  AppSpec,
  BuildCommand,
  ContainerRecord,
  ContainerRole,
  ContainerRuntime,
  RunOptions,
  RuntimeFacts,
} from "../application/container-runtime.ts";
import {
  APP_FOLDER,
  HTTP_STATUS,
  MEBIBYTE,
  RUN_UID,
  WORKSPACE,
} from "../constants.ts";
import type { DriverEnv } from "../env.ts";
import { AppError } from "../errors.ts";
import { FRAME_KIND, type Frame, readFrames } from "../frames.ts";
import { drained } from "../http.ts";
import type { Logger } from "../logger.ts";
import { LABEL_PREFIX } from "../product.ts";
import {
  appConfig,
  buildConfig,
  FILES_ROLE,
  GATE_ROLE,
  LABEL,
  type Labels,
  LOADER_ROLE,
  loaderConfig,
  recordOf,
} from "./container-config.ts";
import { type DockerEngine, DockerError } from "./docker-engine.ts";
import { type Subnet, subnetsOf } from "./subnets.ts";

const RUNNING = "running";
const PLAIN_RUNTIME = "runc";
const BRIDGE_PREFIX = { build: "shb", app: "sha" } as const;
const OVERLAP = /overlap/i;
const EXIT_CODE_POLLS = 40;
const EXIT_CODE_POLL_MS = 25;
const NETWORK_REMOVE_ATTEMPTS = 20;
const NETWORK_REMOVE_PAUSE_MS = 250;
const STOP_GRACE_SECONDS = 10;
const ROOT = 0;
/** Headers and padding of one entry, long names included. */
const TAR_OVERHEAD_BYTES = 4_096;

interface ContainerSummary {
  readonly Id: string;
  readonly State: string;
  readonly Labels: Labels;
}

interface NetworkSummary {
  readonly Name: string;
  readonly Labels: Labels;
  readonly IPAM: { readonly Config: readonly { readonly Subnet: string }[] };
}

interface NetworkDetail {
  readonly Containers: Readonly<Record<string, unknown>> | null;
}

export interface DockerRuntimeOptions {
  readonly engine: DockerEngine;
  readonly env: DriverEnv;
  readonly logger: Logger;
}

/** Linux allows 15 characters. One prefix for all, so that one firewall rule on the host covers them. */
const bridgeNameOf = (role: ContainerRole, id: string) =>
  `${BRIDGE_PREFIX[role]}${id.slice(1, 13)}`;

function hasStatus(error: unknown, ...statuses: number[]): boolean {
  return error instanceof DockerError && statuses.includes(error.status);
}

async function ignoreMissing(work: Promise<unknown>): Promise<void> {
  try {
    await work;
  } catch (error) {
    if (!hasStatus(error, HTTP_STATUS.notFound)) throw error;
  }
}

async function* atMost(source: AsyncIterable<Uint8Array>, bytes: number) {
  let left = bytes;
  for await (const chunk of source) {
    left -= chunk.length;
    if (left < 0) throw new Error("The files are over the limit");
    yield chunk;
  }
}

export class DockerRuntime implements ContainerRuntime {
  readonly #options: DockerRuntimeOptions;
  readonly #engine: DockerEngine;
  readonly #env: DriverEnv;
  readonly #dockerRuntime: string;
  /** Names being made or taken away: nothing else touches them. */
  readonly #busy = new Set<string>();
  #networkTurn: Promise<unknown> = Promise.resolve();
  #loadTurn: Promise<unknown> = Promise.resolve();

  constructor(options: DockerRuntimeOptions) {
    this.#options = options;
    this.#engine = options.engine;
    this.#env = options.env;
    const isGvisor = options.env.DEPLOY_ISOLATION === "gvisor";
    this.#dockerRuntime = isGvisor
      ? options.env.DEPLOY_GVISOR_RUNTIME
      : PLAIN_RUNTIME;
  }

  async facts(): Promise<RuntimeFacts> {
    const info = await this.#engine.read<{
      Runtimes: Record<string, unknown>;
      ServerVersion: string;
    }>("/info");
    const dockerRuntime = this.#dockerRuntime;
    if (!(dockerRuntime in info.Runtimes)) {
      throw new Error(
        `Docker has no runtime "${dockerRuntime}". Install gVisor, or set DEPLOY_ISOLATION=container and read what that gives up`,
      );
    }
    return {
      isolation: this.#env.DEPLOY_ISOLATION,
      dockerRuntime,
      dockerVersion: info.ServerVersion,
    };
  }

  async list(): Promise<readonly ContainerRecord[]> {
    const records: ContainerRecord[] = [];
    for (const { State, Labels } of await this.#containers()) {
      const record = recordOf(Labels, State === RUNNING);
      if (record === null) continue;
      if (this.#busy.has(this.#nameOf(record.role, record.id))) continue;
      records.push(record);
    }
    return records;
  }

  startBuild(id: string, image: string): Promise<ContainerRecord> {
    const most = this.#env.DEPLOY_MAX_BUILDS;
    return this.#start("build", id, image, most, (place) =>
      buildConfig(this.#env, place, id),
    );
  }

  startApp(spec: AppSpec): Promise<ContainerRecord> {
    const offered = this.#env.DEPLOY_SERVICES;
    if (!spec.services.every((service) => offered.includes(service))) {
      throw new AppError("service_not_allowed");
    }
    const files = this.#nameOf(FILES_ROLE, spec.id);
    const most = this.#env.DEPLOY_MAX_RUNNING;
    return this.#start("app", spec.id, spec.image, most, (place) =>
      appConfig(this.#env, place, spec, files),
    );
  }

  /** Makes the container on a network of its own, or leaves nothing behind. */
  async #start(
    role: ContainerRole,
    id: string,
    imageName: string,
    most: number,
    configOf: (place: Parameters<typeof appConfig>[1]) => object,
  ): Promise<ContainerRecord> {
    const name = this.#nameOf(role, id);
    return this.#alone(name, async () => {
      const others = (await this.#containers(role))
        .filter(({ State }) => State === RUNNING)
        .map(({ Labels }) => this.#nameOf(role, Labels[LABEL.id] ?? ""));
      const making = [...this.#busy].filter((busy) =>
        busy.startsWith(this.#nameOf(role, "")),
      );
      // This one is among those being made.
      if (new Set([...others, ...making]).size > most) {
        throw new AppError("too_many_running");
      }
      const image = await this.#requireImage(imageName);
      await this.#clear(name);
      try {
        const subnet = await this.#makeNetwork(name, role, id);
        const config = configOf({
          install: this.#env.DEPLOY_INSTALL,
          dockerRuntime: this.#dockerRuntime,
          image,
          network: name,
          subnet,
        });
        await this.#create(name, config);
        const record = recordOf((config as { Labels: Labels }).Labels, true);
        if (record === null) throw new Error("A container without its labels");
        return record;
      } catch (error) {
        await this.#clear(name).catch((cause) =>
          this.#options.logger.warn({ cause, name }, "clean-up is late"),
        );
        throw error;
      }
    });
  }

  async #create(name: string, json: object): Promise<void> {
    const query = { name };
    await this.#engine.call("POST", "/containers/create", { query, json });
    await this.#engine.call("POST", `/containers/${name}/start`);
  }

  async #alone<T>(name: string, work: () => Promise<T>): Promise<T> {
    if (this.#busy.has(name)) throw new AppError("unavailable");
    this.#busy.add(name);
    try {
      return await work();
    } finally {
      this.#busy.delete(name);
    }
  }

  runInBuild(
    id: string,
    command: BuildCommand,
    options: RunOptions = {},
  ): AsyncGenerator<Frame> {
    const exec = {
      User: `${RUN_UID}:${RUN_UID}`,
      WorkingDir: WORKSPACE,
      Cmd: command.argv,
      Env: Object.entries(command.env).map(([key, value]) => `${key}=${value}`),
    };
    return this.#run(this.#nameOf("build", id), exec, options);
  }

  async removeBuild(id: string): Promise<void> {
    await this.#clear(this.#nameOf("build", id));
  }

  /** One at a time, however many a caller asks for. */
  putFiles(
    id: string,
    image: string,
    tar: AsyncIterable<Uint8Array>,
  ): Promise<void> {
    const most =
      this.#env.DEPLOY_MAX_FILES_MB * MEBIBYTE +
      this.#env.DEPLOY_MAX_FILES * TAR_OVERHEAD_BYTES;
    const turn = this.#loadTurn.then(() =>
      this.#load(id, image, atMost(tar, most)),
    );
    this.#loadTurn = turn.catch(() => undefined);
    return turn;
  }

  async #load(
    id: string,
    imageName: string,
    tar: AsyncIterable<Uint8Array>,
  ): Promise<void> {
    const files = this.#nameOf(FILES_ROLE, id);
    const loader = this.#nameOf(LOADER_ROLE, id);
    await this.#alone(files, async () => {
      const image = await this.#requireImage(imageName);
      const json = {
        Name: files,
        Labels: {
          [LABEL.install]: this.#env.DEPLOY_INSTALL,
          [LABEL.role]: FILES_ROLE,
          [LABEL.id]: id,
        },
      };
      await this.#engine.call("POST", "/volumes/create", { json });
      try {
        const place = {
          install: this.#env.DEPLOY_INSTALL,
          dockerRuntime: this.#dockerRuntime,
          image,
        };
        await this.#create(loader, loaderConfig(place, id, files));
        const argv = ["tar", "-xf", "-", "--no-same-owner", "-C", APP_FOLDER];
        const exec = { User: `${ROOT}:${ROOT}`, Cmd: argv };
        let exitCode: number | null = null;
        for await (const frame of this.#run(loader, exec, { stdin: tar })) {
          if (frame.kind === FRAME_KIND.exit) exitCode = frame.exitCode;
        }
        if (exitCode !== 0) throw new Error(`Unpacking ended with ${exitCode}`);
      } catch (error) {
        await this.#removeContainer(loader);
        await this.#removeVolume(files);
        throw error;
      }
      await this.#removeContainer(loader);
    });
  }

  async listFiles(): Promise<readonly string[]> {
    const { Volumes } = await this.#engine.read<{
      Volumes: { Labels: Labels | null }[] | null;
    }>("/volumes", this.#filters(FILES_ROLE));
    return (Volumes ?? []).flatMap(({ Labels }) => {
      const id = Labels?.[LABEL.id];
      const isBusy =
        id === undefined || this.#busy.has(this.#nameOf(FILES_ROLE, id));
      return isBusy ? [] : [id];
    });
  }

  async removeFiles(id: string): Promise<void> {
    await this.#clear(this.#nameOf("app", id));
    await this.#removeVolume(this.#nameOf(FILES_ROLE, id));
  }

  /** A container that was forced away can hold its volume for a moment. */
  async #removeVolume(name: string): Promise<void> {
    await this.#persist(() => this.#engine.call("DELETE", `/volumes/${name}`));
  }

  async stopApp(id: string): Promise<void> {
    const name = this.#nameOf("app", id);
    await this.#alone(name, async () => {
      await ignoreMissing(
        this.#engine.call("POST", `/containers/${name}/stop`, {
          query: { t: String(STOP_GRACE_SECONDS) },
        }),
      );
      await this.#clear(name);
    });
  }

  async appLogs(id: string, lines: number): Promise<string> {
    const name = this.#nameOf("app", id);
    const query = { stdout: "true", stderr: "true", tail: String(lines) };
    const answer = await this.#engine
      .stream(`/containers/${name}/logs`, query)
      .catch((error) => {
        if (hasStatus(error, HTTP_STATUS.notFound)) return Readable.from([]);
        throw error;
      });
    const chunks: Buffer[] = [];
    for await (const { bytes } of readFrames(answer)) chunks.push(bytes);
    return Buffer.concat(chunks).toString("utf8");
  }

  /** Clears what a crash left behind, and joins a gate that was made anew to every network. */
  async tidy(): Promise<void> {
    const gate = await this.#gateId();
    for (const network of await this.#networks()) {
      const name = network.Name;
      if (this.#busy.has(name)) continue;
      const hasContainer = await this.#exists(name);
      if (this.#busy.has(name)) continue;
      if (!hasContainer) {
        await this.#clear(name);
        continue;
      }
      const address = network.Labels[LABEL.gate];
      const detail = await this.#engine
        .read<NetworkDetail>(`/networks/${name}`)
        .catch(() => null);
      if (address === undefined || detail === null) continue;
      if (!(gate in (detail.Containers ?? {}))) {
        await this.#joinGate(name, gate, address);
      }
    }
  }

  /** Removes what was made with another isolation than the one chosen now. The server starts its programs again. */
  async removeOtherRuntimes(): Promise<void> {
    const dockerRuntime = this.#dockerRuntime;
    for (const { Id, Labels } of await this.#containers()) {
      const made = await this.#engine
        .read<{ HostConfig: { Runtime: string } }>(`/containers/${Id}/json`)
        .catch((error) => {
          if (hasStatus(error, HTTP_STATUS.notFound)) return null;
          throw error;
        });
      const before = made?.HostConfig.Runtime ?? dockerRuntime;
      if (before === dockerRuntime) continue;
      const name = this.#nameOf(
        Labels[LABEL.role] ?? "",
        Labels[LABEL.id] ?? "",
      );
      this.#options.logger.warn(
        { name, before, dockerRuntime },
        "removing a container made with another isolation",
      );
      await this.#removeContainer(Id);
      await this.#clear(name);
    }
  }

  /** Every container, network and file of this install. */
  async removeAll(): Promise<number> {
    const names = [
      ...(await this.#containers()).map(({ Labels }) => Labels),
      ...(await this.#networks()).map(({ Labels }) => Labels),
    ].map((labels) =>
      this.#nameOf(labels[LABEL.role] ?? "", labels[LABEL.id] ?? ""),
    );
    const files = await this.listFiles();
    for (const name of new Set(names)) await this.#clear(name);
    for (const id of files) await this.removeFiles(id);
    return new Set(names).size + files.length;
  }

  #nameOf(role: string, id: string): string {
    return `${LABEL_PREFIX}-${this.#env.DEPLOY_INSTALL}-${role}-${id}`;
  }

  #filters(role?: string): Record<string, string> {
    const label = [`${LABEL.install}=${this.#env.DEPLOY_INSTALL}`];
    if (role !== undefined) label.push(`${LABEL.role}=${role}`);
    return { filters: JSON.stringify({ label }) };
  }

  /** Those of one role, or all but the gate. */
  async #containers(role?: ContainerRole): Promise<ContainerSummary[]> {
    const query = { ...this.#filters(role), all: "true" };
    const found = await this.#engine.read<ContainerSummary[]>(
      "/containers/json",
      query,
    );
    return found.filter(({ Labels }) => Labels[LABEL.role] !== GATE_ROLE);
  }

  #networks(): Promise<NetworkSummary[]> {
    return this.#engine.read("/networks", this.#filters());
  }

  async #exists(name: string): Promise<boolean> {
    try {
      await this.#engine.call("GET", `/containers/${name}/json`);
      return true;
    } catch (error) {
      if (hasStatus(error, HTTP_STATUS.notFound)) return false;
      throw error;
    }
  }

  async #gateId(): Promise<string> {
    const [gate] = await this.#engine.read<ContainerSummary[]>(
      "/containers/json",
      this.#filters(GATE_ROLE),
    );
    if (gate === undefined) throw new Error("The gate is not running");
    return gate.Id;
  }

  async #requireImage(name: string): Promise<string> {
    const image = this.#env.DEPLOY_IMAGES.get(name);
    if (image === undefined) throw new AppError("image_not_allowed");
    const path = `/images/${encodeURIComponent(image)}/json`;
    const inspect = () =>
      this.#engine.read<{ Config: { Volumes?: object | null } | null }>(path);
    try {
      const found = await inspect().catch(async (error) => {
        if (!hasStatus(error, HTTP_STATUS.notFound)) throw error;
        this.#options.logger.info({ image }, "pulling an image");
        await this.#engine.pull(image);
        return inspect();
      });
      if (Object.keys(found.Config?.Volumes ?? {}).length > 0) {
        throw new Error("The image declares a VOLUME, which has no size limit");
      }
      return image;
    } catch (error) {
      this.#options.logger.error({ err: error, image }, "image not usable");
      throw new AppError("image_unavailable");
    }
  }

  /** One at a time, so two containers never pick the same block. */
  #makeNetwork(name: string, role: ContainerRole, id: string): Promise<Subnet> {
    const turn = this.#networkTurn.then(() => this.#takeSubnet(name, role, id));
    this.#networkTurn = turn.catch(() => undefined);
    return turn;
  }

  async #takeSubnet(
    name: string,
    role: ContainerRole,
    id: string,
  ): Promise<Subnet> {
    const taken = new Set<string>();
    for (const network of await this.#networks()) {
      for (const { Subnet } of network.IPAM.Config) taken.add(Subnet);
    }
    for (const subnet of subnetsOf(this.#env.DEPLOY_NETWORK_POOL)) {
      if (taken.has(subnet.cidr)) continue;
      if (await this.#createNetwork(name, role, id, subnet)) {
        await this.#joinGate(name, await this.#gateId(), subnet.gate);
        return subnet;
      }
    }
    throw new Error("No subnet is free in DEPLOY_NETWORK_POOL");
  }

  /** `false` when another network on this host already covers the block. */
  async #createNetwork(
    name: string,
    role: ContainerRole,
    id: string,
    subnet: Subnet,
  ): Promise<boolean> {
    const json = {
      Name: name,
      Driver: "bridge",
      Internal: true,
      EnableIPv6: false,
      IPAM: { Driver: "default", Config: [{ Subnet: subnet.cidr }] },
      Options: {
        "com.docker.network.bridge.gateway_mode_ipv4": "isolated",
        "com.docker.network.bridge.name": bridgeNameOf(role, id),
      },
      Labels: {
        [LABEL.install]: this.#env.DEPLOY_INSTALL,
        [LABEL.role]: role,
        [LABEL.id]: id,
        [LABEL.gate]: subnet.gate,
      },
    };
    try {
      await this.#engine.call("POST", "/networks/create", { json });
      return true;
    } catch (error) {
      if (error instanceof DockerError && OVERLAP.test(error.message)) {
        return false;
      }
      throw error;
    }
  }

  async #joinGate(network: string, gate: string, address: string) {
    await this.#engine.call("POST", `/networks/${network}/connect`, {
      json: {
        Container: gate,
        EndpointConfig: { IPAMConfig: { IPv4Address: address } },
      },
    });
  }

  /** A container and its network share one name. */
  async #clear(name: string): Promise<void> {
    await this.#removeContainer(name);
    const gate = await this.#gateId().catch(() => null);
    if (gate !== null) {
      await this.#engine
        .call("POST", `/networks/${name}/disconnect`, {
          json: { Container: gate, Force: true },
        })
        .catch(() => undefined);
    }
    await this.#persist(() => this.#engine.call("DELETE", `/networks/${name}`));
  }

  async #removeContainer(name: string): Promise<void> {
    await this.#engine
      .call("DELETE", `/containers/${name}`, { query: { force: "true" } })
      .catch((error) => {
        const isGoing = hasStatus(
          error,
          HTTP_STATUS.notFound,
          HTTP_STATUS.conflict,
        );
        if (!isGoing) throw error;
      });
  }

  /** Removes what a container that is still going away holds for a moment. */
  async #persist(remove: () => Promise<unknown>): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await ignoreMissing(remove());
      } catch (error) {
        const isHeld = hasStatus(
          error,
          HTTP_STATUS.forbidden,
          HTTP_STATUS.conflict,
        );
        if (!isHeld || attempt === NETWORK_REMOVE_ATTEMPTS) throw error;
        await sleep(NETWORK_REMOVE_PAUSE_MS);
      }
    }
  }

  async *#run(
    container: string,
    exec: object,
    { stdin, signal }: RunOptions,
  ): AsyncGenerator<Frame> {
    const execId = await this.#makeExec(container, exec, stdin !== undefined);
    const socket = await this.#engine.attach(execId);
    const stop = () => socket.destroy();
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted === true) stop();
    socket.on("error", () => undefined);
    void this.#feed(socket, stdin);
    try {
      for await (const { kind, bytes } of readFrames(socket)) {
        const isOutput =
          kind === FRAME_KIND.stdout || kind === FRAME_KIND.stderr;
        if (isOutput) yield { kind, bytes };
      }
      const exitCode = await this.#exitCodeOf(execId);
      yield { kind: FRAME_KIND.exit, exitCode };
    } finally {
      signal?.removeEventListener("abort", stop);
      socket.destroy();
    }
  }

  async #makeExec(
    container: string,
    exec: object,
    hasInput: boolean,
  ): Promise<string> {
    const json = {
      AttachStdin: hasInput,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Privileged: false,
      ...exec,
    };
    try {
      const path = `/containers/${container}/exec`;
      const made = await this.#engine.call("POST", path, { json });
      return (JSON.parse(made) as { Id: string }).Id;
    } catch (error) {
      if (hasStatus(error, HTTP_STATUS.notFound, HTTP_STATUS.conflict)) {
        throw new AppError("deployment_not_found");
      }
      throw error;
    }
  }

  async #feed(socket: Socket, stdin: RunOptions["stdin"]): Promise<void> {
    if (stdin === undefined) return;
    try {
      for await (const chunk of stdin) {
        if (socket.destroyed) return;
        if (!socket.write(chunk)) await drained(socket);
      }
    } catch {
      socket.destroy();
      return;
    }
    socket.end();
  }

  /** The output can end a moment before the engine has noted the exit. `null` when the container went first. */
  async #exitCodeOf(execId: string): Promise<number | null> {
    for (let poll = 0; poll < EXIT_CODE_POLLS; poll += 1) {
      const state = await this.#engine
        .read<{ Running: boolean; ExitCode: number | null }>(
          `/exec/${execId}/json`,
        )
        .catch(() => null);
      if (state === null) return null;
      if (!state.Running) return state.ExitCode;
      await sleep(EXIT_CODE_POLL_MS);
    }
    return null;
  }
}
