import { AppError } from "../errors.ts";
import type { BuildLogs } from "../files/build-logs.ts";
import type { Sites } from "../files/sites.ts";
import type { DeploymentRecord, Store } from "../store/store.ts";
import type { Fleet } from "./fleet.ts";

export interface ReleasesOptions {
  readonly store: Store;
  readonly fleet: Fleet;
  readonly sites: Sites;
  readonly logs: BuildLogs;
  /** How many finished deployments of an app stay, besides those production needs. */
  readonly keep: number;
}

const FINISHED = ["ready", "failed"];

/** What an app's own address shows, and which deployments are left to go back to. */
export class Releases {
  readonly #options: ReleasesOptions;

  constructor(options: ReleasesOptions) {
    this.#options = options;
  }

  /** A program answers before the address moves to it, so visitors never meet one that does not run. */
  async promote(id: string): Promise<DeploymentRecord> {
    const { store, fleet } = this.#options;
    const { status, config } = store.deployment(id);
    if (status !== "ready") throw new AppError("deployment_not_ready");
    if (config.kind === "server") await fleet.ensure(id);
    store.promote(id);
    return store.deployment(id);
  }

  async rollBack(app: string): Promise<DeploymentRecord> {
    this.#options.store.app(app);
    const target = this.#previousOf(app);
    if (target === null) throw new AppError("nothing_to_roll_back_to");
    return this.promote(target.id);
  }

  async restart(app: string): Promise<void> {
    const { store, fleet } = this.#options;
    const { production } = store.app(app);
    const config = production && store.deployment(production).config;
    if (!production || !config || config.kind !== "server") {
      throw new AppError("no_production");
    }
    await fleet.restart(production);
  }

  /** Unless a later one was promoted while this one was made. */
  async promoteIfLatest({ id, app, number }: DeploymentRecord) {
    const hasLater = this.#options.store
      .deploymentsOf(app)
      .some((other) => other.number > number && other.promotedAt !== null);
    if (!hasLater) await this.promote(id);
    return !hasLater;
  }

  async prune(app: string): Promise<void> {
    const { store, keep } = this.#options;
    const previous = this.#previousOf(app)?.id;
    const finished = store
      .deploymentsOf(app)
      .filter(({ status }) => FINISHED.includes(status));
    for (const { id } of finished.slice(keep)) {
      const isNeeded = id === previous || store.isInProduction(id);
      if (!isNeeded && store.deleteDeployment(id)) await this.discard(id);
    }
  }

  /** Removes what is left of a deployment the store has forgotten. */
  async discard(id: string): Promise<void> {
    const { fleet, sites, logs } = this.#options;
    await Promise.all([fleet.forget(id), sites.remove(id), logs.remove(id)]);
  }

  /** Of the deployments made before the one in production, the one that was there last. */
  #previousOf(app: string): DeploymentRecord | null {
    const { store } = this.#options;
    const production = store.productionOf(app);
    if (production === null) return null;
    const { number } = store.deployment(production);
    const promotedAt = (one: DeploymentRecord) => one.promotedAt ?? "";
    const [latest] = store
      .deploymentsOf(app, undefined, number)
      .filter((one) => one.status === "ready" && one.promotedAt !== null)
      .sort((one, other) => promotedAt(other).localeCompare(promotedAt(one)));
    return latest ?? null;
  }
}
