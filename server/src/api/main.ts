import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DriverClient } from "../adapters/driver-client.ts";
import { GateClient } from "../adapters/gate-client.ts";
import { AppValues } from "../application/app-values.ts";
import { Deployer } from "../application/deployer.ts";
import { Fleet } from "../application/fleet.ts";
import { Hosts } from "../application/hosts.ts";
import { Releases } from "../application/releases.ts";
import { MEBIBYTE, SECOND_MS } from "../constants.ts";
import { readServerEnv } from "../env.ts";
import { BuildLogs } from "../files/build-logs.ts";
import { Sites } from "../files/sites.ts";
import { createLogger } from "../logger.ts";
import { Store } from "../store/store.ts";
import { createWebServer } from "../web/web-server.ts";
import { ApiKeys } from "./api-keys.ts";
import { createApiServer } from "./api-server.ts";

const SYNC_INTERVAL_MS = 5 * SECOND_MS;
const SWEEP_INTERVAL_MS = 60 * SECOND_MS;
const START_RETRY_MS = SECOND_MS;

const env = readServerEnv();
const logger = createLogger("server", env.LOG_LEVEL);
const runtime = new DriverClient(env.DEPLOY_DRIVER_SOCKET);
const gate = new GateClient(env.DEPLOY_GATE_SOCKET);
const store = new Store(env.DEPLOY_DATA_FOLDER);
const sites = new Sites(join(env.DEPLOY_DATA_FOLDER, "sites"));
const logs = new BuildLogs(join(env.DEPLOY_DATA_FOLDER, "logs"));
const values = new AppValues(store, env.DEPLOY_ENCRYPTION_KEY);
const hosts = new Hosts(store, env.DEPLOY_BASE_URL);
const images = [...env.DEPLOY_IMAGES.keys()];
const [defaultImage = ""] = images;

const fleet = new Fleet({
  runtime,
  gate,
  store,
  values,
  defaultImage,
  baseUrl: env.DEPLOY_BASE_URL,
  maxRunning: env.DEPLOY_MAX_RUNNING,
  idleMs: env.DEPLOY_IDLE_SECONDS * SECOND_MS,
  startMs: env.DEPLOY_START_SECONDS * SECOND_MS,
  logger,
});
const keep = env.DEPLOY_KEEP;
const releases = new Releases({ store, fleet, sites, logs, keep });
const deployer = new Deployer({
  runtime,
  fleet,
  releases,
  store,
  sites,
  logs,
  uploads: join(env.DEPLOY_DATA_FOLDER, "uploads"),
  defaultImage,
  maxBuilds: env.DEPLOY_MAX_BUILDS,
  buildMs: env.DEPLOY_BUILD_SECONDS * SECOND_MS,
  maxUploadBytes: env.DEPLOY_MAX_UPLOAD_MB * MEBIBYTE,
  limits: {
    maxBytes: env.DEPLOY_MAX_FILES_MB * MEBIBYTE,
    maxFiles: env.DEPLOY_MAX_FILES,
  },
  logger,
});

async function firstFacts() {
  while (true) {
    try {
      const facts = await runtime.facts();
      await fleet.sync();
      return facts;
    } catch (error) {
      logger.info({ err: error }, "waiting for the driver and the gate");
      await sleep(START_RETRY_MS);
    }
  }
}

/** Runs `work` again and again, each time a while after the last one ended. */
async function repeat(everyMs: number, work: () => Promise<void>) {
  while (true) {
    await sleep(everyMs);
    await work().catch((error) =>
      logger.warn({ err: error }, "a pass failed, trying again"),
    );
  }
}

const facts = await firstFacts();
await deployer.resume();

const { protocol } = new URL(env.DEPLOY_BASE_URL);
const web = createWebServer({
  store,
  hosts,
  sites,
  fleet,
  gate,
  protocol: protocol.slice(0, -1),
});
const api = createApiServer({
  keys: new ApiKeys(env.DEPLOY_API_KEYS),
  store,
  hosts,
  values,
  deployer,
  releases,
  fleet,
  logs,
  runtime,
  info: {
    images,
    services: env.DEPLOY_SERVICES,
    baseUrl: env.DEPLOY_BASE_URL,
    maxUploadBytes: env.DEPLOY_MAX_UPLOAD_MB * MEBIBYTE,
  },
  logger,
});

web.listen(env.DEPLOY_WEB_PORT);
api.listen(env.DEPLOY_API_PORT);
logger.info(facts, "ready");

void repeat(SYNC_INTERVAL_MS, () => fleet.sync());
void repeat(SWEEP_INTERVAL_MS, () => deployer.sweep());
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    store.close();
    process.exit(0);
  });
}
