import { readFileSync } from "node:fs";

interface Manifest {
  readonly version: string;
}

const manifest: Manifest = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
);

export const VERSION = manifest.version;
export const NAME = "shipnook";
const TAG = VERSION.includes("-") ? "@next" : "";
export const COMMAND = `npx ${NAME}${TAG}`;
/** What the server labels the containers with that it makes itself. */
export const INSTALL_LABELS = ["shipnook.install"] as const;
/** What an uninstall deletes. */
export const DATA = "all apps, their values and deployments";
/** What a stop leaves, and what of value it deletes. */
export const KEPT_ON_STOP = "its data and the folder";
export const LOST_ON_STOP: string | null = null;
/** Kept as they are in the repository, below `stack/` in the package. */
export const STACK_FILES = [
  "compose.yaml",
  "examples/caddy/Caddyfile",
  "examples/caddy/compose.https.yaml",
] as const;
