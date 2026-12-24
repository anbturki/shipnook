import { chmod, rm } from "node:fs/promises";
import { DockerEngine } from "../adapters/docker-engine.ts";
import { DockerRuntime } from "../adapters/docker-runtime.ts";
import { readDriverEnv } from "../env.ts";
import { createLogger } from "../logger.ts";
import { createDriverServer } from "./server.ts";

const TIDY_INTERVAL_MS = 10_000;
/** The socket's folder is shared with the server alone, which runs as another user. */
const SOCKET_MODE = 0o666;
const REMOVE_ALL = "remove-all";

const env = readDriverEnv();
const logger = createLogger("driver", env.LOG_LEVEL);
const engine = new DockerEngine(env.DOCKER_SOCKET);
const runtime = new DockerRuntime({ engine, env, logger });

async function serve(): Promise<void> {
  const facts = await runtime.facts();
  if (facts.isolation === "gvisor") {
    logger.info(facts, "builds and apps run under gVisor");
  } else {
    logger.warn(
      facts,
      "builds and apps share the host's kernel: deploy only code you trust. Set DEPLOY_ISOLATION=gvisor for a stronger boundary",
    );
  }

  // Before the first call is taken, so nobody is told of an isolation that some do not have.
  await runtime.removeOtherRuntimes();

  let isTidying = false;
  const tidy = async () => {
    if (isTidying) return;
    isTidying = true;
    try {
      await runtime.tidy();
    } catch (error) {
      logger.warn({ err: error }, "tidying failed, trying again");
    } finally {
      isTidying = false;
    }
  };
  await tidy();
  setInterval(tidy, TIDY_INTERVAL_MS);

  await rm(env.DEPLOY_DRIVER_SOCKET, { force: true });
  createDriverServer(runtime, logger).listen(
    env.DEPLOY_DRIVER_SOCKET,
    async () => {
      await chmod(env.DEPLOY_DRIVER_SOCKET, SOCKET_MODE);
      logger.info("ready");
    },
  );
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => process.exit(0));
  }
}

if (process.argv[2] === REMOVE_ALL) {
  logger.info({ removed: await runtime.removeAll() }, "removed everything");
} else {
  await serve();
}
