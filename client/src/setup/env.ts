import { randomBytes } from "node:crypto";
import type { Isolation } from "../closed-sets.ts";
import { VERSION } from "./product.ts";

export interface Places {
  readonly ports: { readonly api: number; readonly apps: number };
  readonly appsUrl: string;
  /** Whether apps are opened at other names than those of this machine. */
  readonly needsProxy: boolean;
}

export interface Plan {
  readonly project: string;
  readonly places: Places;
  readonly isolation: Isolation;
  /** Empty for the usual place. */
  readonly socket: string;
}

const random = (bytes: number) => randomBytes(bytes).toString("hex");

export function envText({ project, places, isolation, socket }: Plan): string {
  const { ports, appsUrl } = places;
  return `# For the shipnook command. Whoever has the key can run programs on this machine.
DEPLOY_URL=http://127.0.0.1:${ports.api}
DEPLOY_API_KEY=${random(32)}

# Seals the values of apps. Without it they are lost: keep a copy apart from the data.
DEPLOY_ENCRYPTION_KEY=${random(32)}
DEPLOY_ISOLATION=${isolation}
# Where the socket of Docker is. Empty: /var/run/docker.sock
DOCKER_SOCKET=${socket}

# Tells this install apart from others. Its containers and data go by this name: do not change it.
COMPOSE_PROJECT_NAME=${project}
DEPLOY_INSTALL=${project}

DEPLOY_SERVER_IMAGE=ghcr.io/anbturki/shipnook:${VERSION}
DEPLOY_API_PORT=${ports.api}
DEPLOY_WEB_PORT=${ports.apps}
DEPLOY_BASE_URL=${appsUrl}
`;
}
