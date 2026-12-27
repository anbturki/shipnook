import { UsageError } from "./usage-error.ts";

const VARIABLE = "DOCKER_SOCKET";
const PLAIN_PATH = /^\/[\w./@+-]+$/;

/** Where Docker's socket is on its host, when it is not in the usual place. */
export function givenSocket(): string {
  const path = process.env[VARIABLE] ?? "";
  if (path === "" || PLAIN_PATH.test(path)) return path;
  throw new UsageError(
    `${VARIABLE} in your environment is not a plain path from /, such as /run/user/1000/docker.sock.`,
  );
}
