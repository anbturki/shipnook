import type {
  AppSpec,
  ContainerRecord,
  ContainerRole,
} from "../application/container-runtime.ts";
import { CONTAINER_ROLES } from "../application/container-runtime.ts";
import {
  APP_FOLDER,
  APP_PORT,
  MEBIBYTE,
  PROXY_PORT,
  RUN_UID,
  TEMP,
  WORKSPACE,
} from "../constants.ts";
import type { DriverEnv } from "../env.ts";
import { LABEL_PREFIX } from "../product.ts";
import type { Subnet } from "./subnets.ts";

export const LABEL = {
  install: `${LABEL_PREFIX}.install`,
  role: `${LABEL_PREFIX}.role`,
  id: `${LABEL_PREFIX}.id`,
  address: `${LABEL_PREFIX}.address`,
  gate: `${LABEL_PREFIX}.gate-address`,
  services: `${LABEL_PREFIX}.services`,
} as const;
export const GATE_ROLE = "gate";
export const LOADER_ROLE = "loader";
export const FILES_ROLE = "files";

const NANO = 1_000_000_000;
const SHARED_MEMORY_MB = 64;
const OPEN_FILES = 16_384;
/** The user of the process whose end is the build's end. The build runs as another, so it cannot hold it back. */
const KEEPER_UID = 65_534;
/** Docker's resolver leaves out its own address, so a query is forwarded to nobody. */
const NO_RESOLVER = "127.0.0.11";
/** Under memory pressure on the host these go before the host's own programs. */
const OOM_SCORE = 500;
const LOADER_MEMORY_MB = 256;
/** Docker counts the threads of gVisor itself as well, and refuses to run a command when they do not fit. */
const LOADER_PROCESSES = 256;
const LOADER_SECONDS = 600;
/** How long a build's container outlives the time a build may take: for its files on the way in and out. */
const BUILD_MARGIN_SECONDS = 600;

export type Labels = Readonly<Record<string, string | undefined>>;

export interface Place {
  readonly install: string;
  readonly dockerRuntime: string;
  readonly image: string;
  readonly network: string;
  readonly subnet: Subnet;
}

/** Docker adds `noexec` unless told otherwise, and builds run programs they have just installed. */
function tmpfs(sizeMb: number, access: string): string {
  const owner = `uid=${RUN_UID},gid=${RUN_UID},mode=0700`;
  return `rw,${access},nosuid,nodev,size=${sizeMb}m,${owner}`;
}

function outboundEnv(subnet: Subnet, services: readonly string[]): string[] {
  const proxy = `http://${subnet.gate}:${PROXY_PORT}`;
  const direct = ["localhost", "127.0.0.1", ...services.map(hostOf)].join(",");
  return [
    `HTTP_PROXY=${proxy}`,
    `HTTPS_PROXY=${proxy}`,
    `NO_PROXY=${direct}`,
    `http_proxy=${proxy}`,
    `https_proxy=${proxy}`,
    `no_proxy=${direct}`,
    "NODE_USE_ENV_PROXY=1",
  ];
}

const hostOf = (service: string) => service.slice(0, service.lastIndexOf(":"));

/** What holds every container in. None of it comes from a caller. */
function confinement(dockerRuntime: string, memoryMb: number, cpus: number) {
  return {
    Runtime: dockerRuntime,
    Init: true,
    ReadonlyRootfs: true,
    Privileged: false,
    CapDrop: ["ALL"],
    SecurityOpt: ["no-new-privileges:true"],
    IpcMode: "private",
    CgroupnsMode: "private",
    Memory: memoryMb * MEBIBYTE,
    MemorySwap: memoryMb * MEBIBYTE,
    NanoCpus: Math.round(cpus * NANO),
    OomScoreAdj: OOM_SCORE,
    ShmSize: SHARED_MEMORY_MB * MEBIBYTE,
    Ulimits: [
      { Name: "nofile", Soft: OPEN_FILES, Hard: OPEN_FILES },
      { Name: "core", Soft: 0, Hard: 0 },
    ],
  };
}

function labelsOf(
  place: Pick<Place, "install">,
  role: string,
  id: string,
  more: Labels = {},
) {
  return {
    [LABEL.install]: place.install,
    [LABEL.role]: role,
    [LABEL.id]: id,
    ...more,
  };
}

const endpoint = ({ network, subnet }: Place) => ({
  EndpointsConfig: {
    [network]: { IPAMConfig: { IPv4Address: subnet.container } },
  },
});

export function buildConfig(env: DriverEnv, place: Place, id: string) {
  const { subnet } = place;
  const lifetime = env.DEPLOY_BUILD_SECONDS + BUILD_MARGIN_SECONDS;
  const tempMb = Math.ceil(env.DEPLOY_BUILD_DISK_MB / 4);
  return {
    Image: place.image,
    Hostname: "build",
    User: `${KEEPER_UID}:${KEEPER_UID}`,
    WorkingDir: "/",
    Env: [`HOME=${TEMP}`, "CI=1", ...outboundEnv(subnet, [])],
    Entrypoint: ["sleep"],
    Cmd: [String(lifetime)],
    Healthcheck: { Test: ["NONE"] },
    Labels: labelsOf(place, "build", id, { [LABEL.address]: subnet.container }),
    HostConfig: {
      ...confinement(
        place.dockerRuntime,
        env.DEPLOY_BUILD_MEMORY_MB,
        env.DEPLOY_BUILD_CPUS,
      ),
      NetworkMode: place.network,
      AutoRemove: true,
      PidsLimit: env.DEPLOY_BUILD_PROCESSES,
      Tmpfs: {
        [WORKSPACE]: tmpfs(env.DEPLOY_BUILD_DISK_MB, "exec"),
        [TEMP]: tmpfs(tempMb, "exec"),
      },
      LogConfig: { Type: "none" },
      Dns: [NO_RESOLVER],
    },
    NetworkingConfig: endpoint(place),
  };
}

export function appConfig(
  env: DriverEnv,
  place: Place,
  spec: AppSpec,
  files: string,
) {
  const { subnet } = place;
  const given = Object.entries(spec.env).map(
    ([name, value]) => `${name}=${value}`,
  );
  return {
    Image: place.image,
    Hostname: "app",
    User: `${RUN_UID}:${RUN_UID}`,
    WorkingDir: APP_FOLDER,
    // The last of two with one name counts, so an app's own values change none of these.
    Env: [
      "NODE_ENV=production",
      ...given,
      `HOME=${TEMP}`,
      `PORT=${APP_PORT}`,
      "HOST=0.0.0.0",
      ...outboundEnv(subnet, spec.services),
    ],
    Entrypoint: [...spec.command],
    Cmd: [],
    Healthcheck: { Test: ["NONE"] },
    Labels: labelsOf(place, "app", spec.id, {
      [LABEL.address]: subnet.container,
      [LABEL.services]: spec.services.join(","),
    }),
    HostConfig: {
      ...confinement(
        place.dockerRuntime,
        env.DEPLOY_APP_MEMORY_MB,
        env.DEPLOY_APP_CPUS,
      ),
      NetworkMode: place.network,
      PidsLimit: env.DEPLOY_APP_PROCESSES,
      Tmpfs: { [TEMP]: tmpfs(env.DEPLOY_APP_TEMP_MB, "noexec") },
      Mounts: [filesMount(files, true)],
      LogConfig: {
        Type: "json-file",
        Config: { "max-size": "1m", "max-file": "2" },
      },
      Dns: [NO_RESOLVER],
      // A service keeps its own name, so its certificate still matches.
      ExtraHosts: spec.services.map(
        (service) => `${hostOf(service)}:${subnet.gate}`,
      ),
    },
    NetworkingConfig: endpoint(place),
  };
}

function filesMount(name: string, isReadOnly: boolean) {
  return {
    Type: "volume",
    Source: name,
    Target: APP_FOLDER,
    ReadOnly: isReadOnly,
    VolumeOptions: { NoCopy: true },
  };
}

/** Unpacks a deployment's files into its volume. It has no network, and runs nothing of the deployment. */
export function loaderConfig(
  place: Pick<Place, "install" | "dockerRuntime" | "image">,
  id: string,
  files: string,
) {
  return {
    Image: place.image,
    Hostname: "loader",
    User: "0:0",
    WorkingDir: APP_FOLDER,
    Entrypoint: ["sleep"],
    Cmd: [String(LOADER_SECONDS)],
    Healthcheck: { Test: ["NONE"] },
    Labels: labelsOf(place, LOADER_ROLE, id),
    HostConfig: {
      ...confinement(place.dockerRuntime, LOADER_MEMORY_MB, 1),
      NetworkMode: "none",
      AutoRemove: true,
      PidsLimit: LOADER_PROCESSES,
      Mounts: [filesMount(files, false)],
      LogConfig: { Type: "none" },
    },
  };
}

/** `null` for a container whose labels are not ours to read. */
export function recordOf(
  labels: Labels,
  isRunning: boolean,
): ContainerRecord | null {
  const role: ContainerRole | undefined = CONTAINER_ROLES.find(
    (known) => known === labels[LABEL.role],
  );
  const id = labels[LABEL.id];
  const address = labels[LABEL.address];
  if (role === undefined || id === undefined || address === undefined) {
    return null;
  }
  const services = (labels[LABEL.services] ?? "").split(",").filter(Boolean);
  return { role, id, address, services, isRunning };
}
