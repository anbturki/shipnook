import { type RequestOptions, request } from "node:http";
import { PROXY_PORT } from "./constants.ts";

const TIMEOUT_MS = 3_000;
const TARGETS: Readonly<Record<string, RequestOptions>> = {
  server: { port: process.env.DEPLOY_API_PORT || 3930, path: "/readyz" },
  driver: {
    socketPath: process.env.DEPLOY_DRIVER_SOCKET || "/run/driver/driver.sock",
    path: "/facts",
  },
  gate: { port: PROXY_PORT, path: "/" },
};

/** The gate refuses a caller it does not know, which shows that it is up. */
const EXPECTED: Readonly<Record<string, number>> = { gate: 403 };
const SUCCESS = 200;

const part = process.argv[2] ?? "";
const target = TARGETS[part];
if (target === undefined) process.exit(1);
request({ host: "127.0.0.1", ...target, timeout: TIMEOUT_MS }, (response) => {
  process.exit(response.statusCode === (EXPECTED[part] ?? SUCCESS) ? 0 : 1);
})
  .on("timeout", () => process.exit(1))
  .on("error", () => process.exit(1))
  .end();
