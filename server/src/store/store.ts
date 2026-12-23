import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  DeploymentConfig,
  DeploymentFailure,
  DeploymentStatus,
} from "shipnook";
import { newDeploymentId } from "../application/deployment-id.ts";
import { AppError } from "../errors.ts";

const SCHEMA_VERSION = 1;
const SCHEMA = `
  CREATE TABLE apps (
    name TEXT PRIMARY KEY,
    last_number INTEGER NOT NULL DEFAULT 0,
    production TEXT REFERENCES deployments (id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE deployments (
    id TEXT PRIMARY KEY,
    app TEXT NOT NULL REFERENCES apps (name) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    status TEXT NOT NULL,
    failure TEXT,
    config TEXT NOT NULL,
    wants_production INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    ready_at TEXT,
    promoted_at TEXT,
    UNIQUE (app, number)
  ) STRICT;
  CREATE INDEX deployments_by_status ON deployments (status, created_at);
  CREATE TABLE domains (
    host TEXT PRIMARY KEY,
    app TEXT NOT NULL REFERENCES apps (name) ON DELETE CASCADE,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX domains_by_app ON domains (app);
  CREATE TABLE app_values (
    app TEXT NOT NULL REFERENCES apps (name) ON DELETE CASCADE,
    name TEXT NOT NULL,
    sealed BLOB NOT NULL,
    PRIMARY KEY (app, name)
  ) STRICT;
  PRAGMA user_version = ${SCHEMA_VERSION};
`;

export interface AppRecord {
  readonly name: string;
  readonly production: string | null;
  readonly createdAt: string;
}

export interface DeploymentRecord {
  readonly id: string;
  readonly app: string;
  readonly number: number;
  readonly status: DeploymentStatus;
  readonly failure: DeploymentFailure | null;
  readonly config: DeploymentConfig;
  readonly wantsProduction: boolean;
  readonly createdAt: string;
  readonly readyAt: string | null;
  readonly promotedAt: string | null;
}

interface AppRow {
  name: string;
  production: string | null;
  created_at: string;
}

interface DeploymentRow {
  id: string;
  app: string;
  number: number;
  status: DeploymentStatus;
  failure: DeploymentFailure | null;
  config: string;
  wants_production: number;
  created_at: string;
  ready_at: string | null;
  promoted_at: string | null;
}

const now = () => new Date().toISOString();

const appOf = (row: AppRow): AppRecord => ({
  name: row.name,
  production: row.production,
  createdAt: row.created_at,
});

const deploymentOf = (row: DeploymentRow): DeploymentRecord => ({
  id: row.id,
  app: row.app,
  number: row.number,
  status: row.status,
  failure: row.failure,
  config: JSON.parse(row.config) as DeploymentConfig,
  wantsProduction: row.wants_production === 1,
  createdAt: row.created_at,
  readyAt: row.ready_at,
  promotedAt: row.promoted_at,
});

/** All the server remembers, in one SQLite file. */
export class Store {
  readonly #database: DatabaseSync;

  constructor(folder: string) {
    mkdirSync(folder, { recursive: true });
    this.#database = new DatabaseSync(join(folder, "shipnook.db"));
    this.#database.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;",
    );
    const version = this.#one<{ user_version: number }>("PRAGMA user_version");
    if (version?.user_version === 0) this.#together(() => this.#create());
    else if (version?.user_version !== SCHEMA_VERSION) {
      throw new Error("The data was written by another version of the server");
    }
  }

  close(): void {
    this.#database.close();
  }

  ensureApp(name: string): AppRecord {
    this.#run(
      "INSERT INTO apps (name, created_at) VALUES (?, ?) ON CONFLICT DO NOTHING",
      name,
      now(),
    );
    return this.app(name);
  }

  app(name: string): AppRecord {
    const row = this.#one<AppRow>("SELECT * FROM apps WHERE name = ?", name);
    if (row === undefined) throw new AppError("app_not_found");
    return appOf(row);
  }

  apps(limit: number, after = ""): AppRecord[] {
    return this.#all<AppRow>(
      "SELECT * FROM apps WHERE name > ? ORDER BY name LIMIT ?",
      after,
      limit,
    ).map(appOf);
  }

  deleteApp(name: string): void {
    this.#run("DELETE FROM apps WHERE name = ?", name);
  }

  domainsOf(app: string): string[] {
    return this.#all<{ host: string }>(
      "SELECT host FROM domains WHERE app = ? ORDER BY host",
      app,
    ).map(({ host }) => host);
  }

  addDomain(app: string, host: string): void {
    this.#together(() => {
      this.app(app);
      const owner = this.appOfDomain(host);
      if (owner !== null && owner !== app) throw new AppError("domain_taken");
      this.#run(
        "INSERT INTO domains (host, app, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
        host,
        app,
        now(),
      );
    });
  }

  removeDomain(app: string, host: string): void {
    const sql = "DELETE FROM domains WHERE app = ? AND host = ?";
    if (this.#run(sql, app, host) === 0) throw new AppError("domain_not_found");
  }

  appOfDomain(host: string): string | null {
    const sql = "SELECT app FROM domains WHERE host = ?";
    return this.#one<{ app: string }>(sql, host)?.app ?? null;
  }

  /** As they are kept: sealed. */
  valuesOf(app: string): { name: string; sealed: Uint8Array }[] {
    const sql =
      "SELECT name, sealed FROM app_values WHERE app = ? ORDER BY name";
    return this.#all(sql, app);
  }

  setValue(app: string, name: string, sealed: Uint8Array): void {
    this.#together(() => {
      this.app(app);
      this.#run(
        "INSERT INTO app_values (app, name, sealed) VALUES (?, ?, ?) ON CONFLICT (app, name) DO UPDATE SET sealed = excluded.sealed",
        app,
        name,
        sealed,
      );
    });
  }

  deleteValue(app: string, name: string): void {
    const sql = "DELETE FROM app_values WHERE app = ? AND name = ?";
    if (this.#run(sql, app, name) === 0) throw new AppError("value_not_found");
  }

  createDeployment(
    app: string,
    config: DeploymentConfig,
    wantsProduction: boolean,
  ): DeploymentRecord {
    const id = newDeploymentId();
    this.#together(() => {
      const made = this.#one<{ last_number: number }>(
        "UPDATE apps SET last_number = last_number + 1 WHERE name = ? RETURNING last_number",
        app,
      );
      if (made === undefined) throw new AppError("app_not_found");
      this.#run(
        "INSERT INTO deployments (id, app, number, status, config, wants_production, created_at) VALUES (?, ?, ?, 'awaiting_files', ?, ?, ?)",
        id,
        app,
        made.last_number,
        JSON.stringify(config),
        wantsProduction ? 1 : 0,
        now(),
      );
    });
    return this.deployment(id);
  }

  findDeployment(id: string): DeploymentRecord | null {
    const sql = "SELECT * FROM deployments WHERE id = ?";
    const row = this.#one<DeploymentRow>(sql, id);
    return row === undefined ? null : deploymentOf(row);
  }

  deployment(id: string): DeploymentRecord {
    const found = this.findDeployment(id);
    if (found === null) throw new AppError("deployment_not_found");
    return found;
  }

  /** Newest first. */
  deploymentsOf(
    app: string,
    limit: number = Number.MAX_SAFE_INTEGER,
    before: number = Number.MAX_SAFE_INTEGER,
  ): DeploymentRecord[] {
    return this.#all<DeploymentRow>(
      "SELECT * FROM deployments WHERE app = ? AND number < ? ORDER BY number DESC LIMIT ?",
      app,
      before,
      limit,
    ).map(deploymentOf);
  }

  /** Oldest first. */
  withStatus(...statuses: DeploymentStatus[]): DeploymentRecord[] {
    const marks = statuses.map(() => "?").join(", ");
    return this.#all<DeploymentRow>(
      `SELECT * FROM deployments WHERE status IN (${marks}) ORDER BY created_at, number`,
      ...statuses,
    ).map(deploymentOf);
  }

  inProduction(): DeploymentRecord[] {
    return this.#all<DeploymentRow>(
      "SELECT deployments.* FROM deployments JOIN apps ON apps.production = deployments.id",
    ).map(deploymentOf);
  }

  productionOf(app: string): string | null {
    const sql = "SELECT production FROM apps WHERE name = ?";
    return this.#one<AppRow>(sql, app)?.production ?? null;
  }

  isInProduction(id: string): boolean {
    const sql = "SELECT 1 FROM apps WHERE production = ?";
    return this.#one(sql, id) !== undefined;
  }

  setStatus(
    id: string,
    status: DeploymentStatus,
    failure: DeploymentFailure | null = null,
  ): void {
    this.#run(
      "UPDATE deployments SET status = ?, failure = ? WHERE id = ?",
      status,
      failure,
      id,
    );
  }

  markReady(id: string): void {
    this.#run(
      "UPDATE deployments SET status = 'ready', ready_at = ? WHERE id = ?",
      now(),
      id,
    );
  }

  promote(id: string): void {
    this.#together(() => {
      const { app, status } = this.deployment(id);
      if (status !== "ready") throw new AppError("deployment_not_ready");
      this.#run("UPDATE apps SET production = ? WHERE name = ?", id, app);
      this.#run(
        "UPDATE deployments SET promoted_at = ? WHERE id = ?",
        now(),
        id,
      );
    });
  }

  /** `false` when the deployment is in production, which keeps it. */
  deleteDeployment(id: string): boolean {
    const sql =
      "DELETE FROM deployments WHERE id = ? AND id NOT IN (SELECT production FROM apps WHERE production IS NOT NULL)";
    return this.#run(sql, id) > 0;
  }

  #create(): void {
    this.#database.exec(SCHEMA);
  }

  #together(work: () => void): void {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.#database.exec("COMMIT");
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  #run(sql: string, ...values: SQLInputValue[]): number {
    return Number(this.#database.prepare(sql).run(...values).changes);
  }

  #one<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.#database.prepare(sql).get(...values) as T | undefined;
  }

  #all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.#database.prepare(sql).all(...values) as T[];
  }
}
