import type { Store } from "../store/store.ts";
import { DEPLOYMENT_ID } from "./deployment-id.ts";

const HOST_LABELS =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;
const MAX_HOST = 253;

const urlWith = (baseUrl: string, label: string): URL => {
  const url = new URL(baseUrl);
  url.hostname = `${label}.${url.hostname}`;
  return url;
};

/** The address of an app's production, or of one deployment. */
export const urlOf = (baseUrl: string, label: string) =>
  urlWith(baseUrl, label).origin;

export const hostOfDeployment = (baseUrl: string, id: string) =>
  urlWith(baseUrl, id).host;

/** Lower case, with no port and no dot at the end. */
const nameOf = (host: string) =>
  host.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");

export interface Target {
  readonly deployment: string;
  /** Asked for through an app's own name or domain, not through a deployment's address. */
  readonly isProduction: boolean;
  /** On the base domain, which all apps share. */
  readonly isShared: boolean;
}

/** Says which deployment a host name shows. */
export class Hosts {
  readonly #store: Store;
  readonly #baseUrl: string;
  readonly #base: string;

  constructor(store: Store, baseUrl: string) {
    this.#store = store;
    this.#baseUrl = baseUrl;
    this.#base = new URL(baseUrl).hostname;
  }

  urlOf(label: string): string {
    return urlOf(this.#baseUrl, label);
  }

  /** `null` when nothing is deployed there. */
  targetOf(host: string | undefined): Target | null {
    const name = nameOf(host ?? "");
    const isShared = name.endsWith(`.${this.#base}`);
    const label = name.slice(0, -this.#base.length - 1);
    if (isShared && DEPLOYMENT_ID.test(label)) {
      const deployment = this.#store.findDeployment(label);
      const isReady = deployment?.status === "ready";
      return isReady
        ? { deployment: label, isProduction: false, isShared }
        : null;
    }
    const app = isShared ? label : this.#store.appOfDomain(name);
    if (app === null) return null;
    const deployment = this.#store.productionOf(app);
    return deployment === null
      ? null
      : { deployment, isProduction: true, isShared };
  }

  /** Whether a certificate for this name is worth asking for. */
  isKnown(host: string): boolean {
    return this.targetOf(host) !== null;
  }

  /** The form a custom domain is kept in, or `null` when it cannot be one. */
  domainOf(text: string): string | null {
    const host = text.toLowerCase();
    const isOurs = host === this.#base || host.endsWith(`.${this.#base}`);
    const isValid = HOST_LABELS.test(host) && host.length <= MAX_HOST;
    return isValid && !isOurs ? host : null;
  }
}
