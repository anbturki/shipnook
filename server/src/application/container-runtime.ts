import type { Isolation } from "shipnook";
import type { Frame } from "../frames.ts";

export const CONTAINER_ROLES = ["build", "app"] as const;
export type ContainerRole = (typeof CONTAINER_ROLES)[number];

export interface AppSpec {
  /** The deployment's id. */
  readonly id: string;
  /** One of the configured names, never an image reference. */
  readonly image: string;
  readonly command: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly services: readonly string[];
}

export interface ContainerRecord {
  readonly role: ContainerRole;
  readonly id: string;
  /** Where the gate reaches it. */
  readonly address: string;
  readonly services: readonly string[];
  readonly isRunning: boolean;
}

export interface RuntimeFacts {
  readonly isolation: Isolation;
  readonly dockerRuntime: string;
  readonly dockerVersion: string;
}

export interface BuildCommand {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface RunOptions {
  /** Its bytes become the command's input, which then ends. */
  readonly stdin?: AsyncIterable<Uint8Array>;
  /** Stops listening. It does not end the command. */
  readonly signal?: AbortSignal;
}

/** Runs builds and deployed programs. Every limit is the runtime's own: a caller cannot ask for more. */
export interface ContainerRuntime {
  facts(): Promise<RuntimeFacts>;
  /** Builds and programs, those made before a restart included, and those that ended by themselves. */
  list(): Promise<readonly ContainerRecord[]>;
  /** An empty container for one build. It ends by itself some time after a build has to. */
  startBuild(id: string, image: string): Promise<ContainerRecord>;
  /** Runs a command in a build's container: its output, then its exit code as the last frame. */
  runInBuild(
    id: string,
    command: BuildCommand,
    options?: RunOptions,
  ): AsyncIterable<Frame>;
  removeBuild(id: string): Promise<void>;
  /** Keeps a deployment's files, given as a tar, for its programs alone. */
  putFiles(
    id: string,
    image: string,
    tar: AsyncIterable<Uint8Array>,
  ): Promise<void>;
  /** The ids whose files are kept. */
  listFiles(): Promise<readonly string[]>;
  /** Removes a deployment's program and files. Removing what is not there succeeds. */
  removeFiles(id: string): Promise<void>;
  /** Starts the program over the files kept for it, in place of one that ran before. */
  startApp(spec: AppSpec): Promise<ContainerRecord>;
  stopApp(id: string): Promise<void>;
  /** The last lines the program printed, from its latest start. */
  appLogs(id: string, lines: number): Promise<string>;
}
