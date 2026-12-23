import type {
  DeploymentFailure,
  DeploymentKind,
  DeploymentStatus,
  Isolation,
  NotFoundAnswer,
} from "./closed-sets.ts";

export interface DeploymentConfig {
  readonly kind: DeploymentKind;
  /** One of the server's images, for the build and for a `server`. The first one when left out. */
  readonly image?: string;
  /** A shell command, run where the files were unpacked. No build when left out. */
  readonly build?: string;
  /** Values the build sees. They are kept as they are and shown again: never secrets. */
  readonly buildEnv?: Readonly<Record<string, string>>;
  /** The folder to deploy, below the files' root. All of it when left out. */
  readonly output?: string;
  /** The program of a `server` and its arguments, run in the deployed folder. */
  readonly start?: readonly string[];
  /** A path a `server` answers with a status below 400 once it is up. `/` when left out. */
  readonly healthPath?: string;
  /** `host:port` names of private services the `server` may reach, out of those the operator lists. */
  readonly services?: readonly string[];
  /** For a `static` site. `404` when left out. */
  readonly notFound?: NotFoundAnswer;
}

export interface NewDeployment {
  readonly config: DeploymentConfig;
  /** Puts it into production as soon as it is ready. */
  readonly production?: boolean;
}

export interface Deployment {
  readonly id: string;
  readonly app: string;
  /** Counts up within the app. */
  readonly number: number;
  readonly status: DeploymentStatus;
  readonly failure: DeploymentFailure | null;
  readonly config: DeploymentConfig;
  /** Its own address, which never shows another deployment. */
  readonly url: string;
  readonly isProduction: boolean;
  readonly createdAt: string;
  readonly readyAt: string | null;
}

export interface App {
  readonly name: string;
  /** The address of whatever is in production. */
  readonly url: string;
  readonly productionDeployment: string | null;
  readonly domains: readonly string[];
  /** Names only. A value is never given back. */
  readonly values: readonly string[];
  readonly createdAt: string;
}

export interface Page<T> {
  readonly data: readonly T[];
  /** `null` on the last page. */
  readonly nextCursor: string | null;
}

export interface PageOptions {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface BuildLog {
  readonly text: string;
  /** Where to go on reading. */
  readonly next: number;
}

export interface ServerInfo {
  readonly isolation: Isolation;
  readonly images: readonly string[];
  readonly services: readonly string[];
  readonly baseUrl: string;
  readonly maxUploadBytes: number;
}
