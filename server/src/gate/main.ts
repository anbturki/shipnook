import { rm } from "node:fs/promises";
import { PROXY_PORT } from "../constants.ts";
import { readGateEnv } from "../env.ts";
import { createLogger } from "../logger.ts";
import { ContainerTable } from "./container-table.ts";
import { createControlServer } from "./control.ts";
import { createOutboundProxy } from "./outbound-proxy.ts";
import { createAddressCheck } from "./public-address.ts";
import { listenForServices } from "./services.ts";

const env = readGateEnv();
const logger = createLogger("gate", env.LOG_LEVEL);
const table = new ContainerTable();
const mayDial = createAddressCheck(env.DEPLOY_DENIED_ADDRESSES);

await rm(env.DEPLOY_GATE_SOCKET, { force: true });
createControlServer(table, logger).listen(env.DEPLOY_GATE_SOCKET);
listenForServices(env.DEPLOY_SERVICES, table, logger);
createOutboundProxy(table, mayDial, logger).listen(PROXY_PORT, "0.0.0.0", () =>
  logger.info("ready"),
);
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => process.exit(0));
}
