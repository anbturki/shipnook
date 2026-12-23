import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { App, Deployment, Page, ServerInfo } from "shipnook";
import type { AppValues } from "../application/app-values.ts";
import type { ContainerRuntime } from "../application/container-runtime.ts";
import type { Deployer } from "../application/deployer.ts";
import type { Fleet } from "../application/fleet.ts";
import type { Hosts } from "../application/hosts.ts";
import type { Releases } from "../application/releases.ts";
import { HTTP_STATUS, MEBIBYTE } from "../constants.ts";
import { AppError } from "../errors.ts";
import type { BuildLogs } from "../files/build-logs.ts";
import { readJson, sendJson, sendProblem } from "../http.ts";
import type { Logger } from "../logger.ts";
import type { AppRecord, DeploymentRecord, Store } from "../store/store.ts";
import type { ApiKeys } from "./api-keys.ts";
import {
  appNameSchema,
  buildLogSchema,
  createDeploymentSchema,
  cursorOf,
  logsSchema,
  pageSchema,
  parseInput,
  setValueSchema,
  valueNameSchema,
} from "./schemas.ts";

const ANY_ORIGIN = "http://api";

export interface ApiServerOptions {
  readonly keys: ApiKeys;
  readonly store: Store;
  readonly hosts: Hosts;
  readonly values: AppValues;
  readonly deployer: Deployer;
  readonly releases: Releases;
  readonly fleet: Fleet;
  readonly logs: BuildLogs;
  readonly runtime: Pick<ContainerRuntime, "facts">;
  readonly info: Omit<ServerInfo, "isolation">;
  readonly logger: Logger;
}

interface Exchange {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly query: Readonly<Record<string, string>>;
  readonly logger: Logger;
}

/** One record more than asked for says that there is another page. */
function pageOf<T, R>(
  records: readonly T[],
  limit: number,
  placeOf: (record: T) => string | number,
  show: (record: T) => R,
): Page<R> {
  const shown = records.slice(0, limit);
  const last = shown.at(-1);
  const hasMore = records.length > limit && last !== undefined;
  return {
    data: shown.map(show),
    nextCursor: hasMore ? cursorOf(placeOf(last)) : null,
  };
}

export function createApiServer(options: ApiServerOptions) {
  const { store, hosts, values, deployer, releases, fleet, logs } = options;

  const showApp = ({ name, production, createdAt }: AppRecord): App => ({
    name,
    url: hosts.urlOf(name),
    productionDeployment: production,
    domains: store.domainsOf(name),
    values: store.valuesOf(name).map((value) => value.name),
    createdAt,
  });

  const showDeployment = (record: DeploymentRecord): Deployment => ({
    id: record.id,
    app: record.app,
    number: record.number,
    status: record.status,
    failure: record.failure,
    config: record.config,
    url: hosts.urlOf(record.id),
    isProduction: store.isInProduction(record.id),
    createdAt: record.createdAt,
    readyAt: record.readyAt,
  });

  const ok = (response: ServerResponse, body: unknown) =>
    sendJson(response, HTTP_STATUS.ok, body);
  const done = (response: ServerResponse) =>
    void response.writeHead(HTTP_STATUS.noContent).end();

  function sendText(response: ServerResponse, text: string, next?: number) {
    if (next !== undefined) response.setHeader("x-next-offset", next);
    response.writeHead(HTTP_STATUS.ok, {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    response.end(text);
  }

  function listApps({ query, response }: Exchange): void {
    const { limit, cursor } = parseInput(pageSchema, query);
    const records = store.apps(limit + 1, cursor);
    ok(
      response,
      pageOf(records, limit, ({ name }) => name, showApp),
    );
  }

  function listDeployments({ query, response }: Exchange, app: string): void {
    const { limit, cursor } = parseInput(pageSchema, query);
    store.app(app);
    const before = cursor === undefined ? undefined : Number(cursor);
    if (Number.isNaN(before)) throw new AppError("invalid_request");
    const records = store.deploymentsOf(app, limit + 1, before);
    const page = pageOf(records, limit, ({ number }) => number, showDeployment);
    ok(response, page);
  }

  async function createDeployment(exchange: Exchange, app: string) {
    const { request, response, logger } = exchange;
    const body = await readJson(request, 4 * MEBIBYTE);
    const { config, production } = parseInput(createDeploymentSchema, body);
    const { images, services } = options.info;
    if (config.image !== undefined && !images.includes(config.image)) {
      throw new AppError("image_not_allowed");
    }
    const asked = config.services ?? [];
    if (!asked.every((service) => services.includes(service))) {
      throw new AppError("service_not_allowed");
    }
    // Kept with the deployment, so a change of the server's default never changes a rollback.
    const image = config.image ?? images[0];
    const wantsProduction = production ?? false;
    const made = store.createDeployment(
      app,
      { ...config, image },
      wantsProduction,
    );
    logger.info({ id: made.id, app, number: made.number }, "deployment made");
    sendJson(response, HTTP_STATUS.created, showDeployment(made));
  }

  async function oneValue(exchange: Exchange, app: string, given: string) {
    const { request, response } = exchange;
    const name = parseInput(valueNameSchema, given);
    if (request.method === "DELETE") store.deleteValue(app, name);
    else if (request.method === "PUT") {
      const body = await readJson(request, MEBIBYTE);
      values.set(app, name, parseInput(setValueSchema, body).value);
    } else throw new AppError("not_found");
    done(response);
  }

  function oneDomain(
    { request, response }: Exchange,
    app: string,
    given: string,
  ) {
    const host = hosts.domainOf(given);
    if (host === null) {
      const detail = "Use a host name of your own, outside the base domain";
      throw new AppError("invalid_request", detail);
    }
    if (request.method === "PUT") store.addDomain(app, host);
    else if (request.method === "DELETE") store.removeDomain(app, host);
    else throw new AppError("not_found");
    done(response);
  }

  async function appRoute(exchange: Exchange, given: string, rest: string[]) {
    const { request, response, logger } = exchange;
    const name = parseInput(appNameSchema, given);
    const [action = "", item] = rest;
    if (item !== undefined) {
      if (action === "values") return oneValue(exchange, name, item);
      if (action === "domains") return oneDomain(exchange, name, item);
      throw new AppError("not_found");
    }
    switch (`${request.method} ${action}`) {
      case "PUT ":
        return ok(response, showApp(store.ensureApp(name)));
      case "GET ":
        return ok(response, showApp(store.app(name)));
      case "DELETE ":
        await deployer.removeApp(name);
        logger.info({ app: name }, "app removed");
        return done(response);
      case "GET deployments":
        return listDeployments(exchange, name);
      case "POST deployments":
        return createDeployment(exchange, name);
      case "POST rollback": {
        const { id } = await releases.rollBack(name);
        logger.info({ id, app: name }, "rolled back");
        return ok(response, showApp(store.app(name)));
      }
      case "POST restart":
        await releases.restart(name);
        return done(response);
      default:
        throw new AppError("not_found");
    }
  }

  async function deploymentRoute(
    exchange: Exchange,
    id: string,
    rest: string[],
  ) {
    const { request, response, query, logger } = exchange;
    const [action = "", item] = rest;
    if (item !== undefined) throw new AppError("not_found");
    const deployment = store.deployment(id);
    switch (`${request.method} ${action}`) {
      case "GET ":
        return ok(response, showDeployment(deployment));
      case "DELETE ":
        await deployer.remove(id);
        logger.info({ id, app: deployment.app }, "deployment removed");
        return done(response);
      case "PUT files":
        await deployer.receive(id, request);
        return sendJson(
          response,
          HTTP_STATUS.accepted,
          showDeployment(store.deployment(id)),
        );
      case "GET build-log": {
        const { from } = parseInput(buildLogSchema, query);
        const { text, next } = await logs.read(id, from);
        return sendText(response, text, next);
      }
      case "GET logs": {
        const { lines } = parseInput(logsSchema, query);
        return sendText(response, await fleet.logs(id, lines));
      }
      case "POST promote": {
        const { app } = await releases.promote(id);
        logger.info({ id, app }, "promoted");
        return ok(response, showApp(store.app(app)));
      }
      default:
        throw new AppError("not_found");
    }
  }

  /** Asked without a key: by whatever watches the server, and by a proxy about to ask for a certificate. */
  function openRoute(url: URL): number | null {
    if (url.pathname === "/healthz") return HTTP_STATUS.ok;
    if (url.pathname === "/readyz") {
      return fleet.isInTouch() ? HTTP_STATUS.ok : HTTP_STATUS.unavailable;
    }
    if (url.pathname !== "/domain-check") return null;
    const isKnown = hosts.isKnown(url.searchParams.get("domain") ?? "");
    return isKnown ? HTTP_STATUS.ok : HTTP_STATUS.notFound;
  }

  async function route(request: IncomingMessage, response: ServerResponse) {
    const url = URL.parse(request.url ?? "/", ANY_ORIGIN);
    if (url === null) throw new AppError("not_found");
    const status = openRoute(url);
    if (status !== null) return void response.writeHead(status).end();
    const key = options.keys.nameOf(request.headers.authorization);
    if (key === null) throw new AppError("unauthorized");
    const exchange = {
      request,
      response,
      query: Object.fromEntries(url.searchParams),
      logger: options.logger.child({ key }),
    };
    const [version, resource, id, ...rest] = url.pathname.split("/").slice(1);
    if (version !== "v1" || rest.length > 2) throw new AppError("not_found");
    const isRead = request.method === "GET";
    if (resource === "info" && id === undefined && isRead) {
      // Asked each time: the driver can restart with another isolation.
      const { isolation } = await options.runtime.facts();
      return ok(response, { isolation, ...options.info });
    }
    if (resource === "apps" && id === undefined && isRead) {
      return listApps(exchange);
    }
    if (resource === "apps" && id) return appRoute(exchange, id, rest);
    if (resource === "deployments" && id) {
      return deploymentRoute(exchange, id, rest);
    }
    throw new AppError("not_found");
  }

  return createServer({ requestTimeout: 0 }, (request, response) => {
    const requestId = crypto.randomUUID();
    response.setHeader("x-request-id", requestId);
    route(request, response).catch((error) => {
      const isOurs = error instanceof AppError && error.cause === undefined;
      if (!isOurs && !response.destroyed) {
        const { method } = request;
        options.logger.error({ err: error, method, requestId }, "call failed");
      }
      sendProblem(response, error);
    });
  });
}
