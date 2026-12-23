import { ISOLATIONS } from "shipnook";
import { z } from "zod";
import { PROXY_PORT } from "./constants.ts";
import { LOG_LEVELS } from "./logger.ts";

const KEY_MIN_LENGTH = 32;
const DEFAULT_IMAGES = [
  "node=node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202",
  "python=python:3.14-slim@sha256:f184ac0582d6fbb935f7398493e0e2dc0a378afb0ee0ce9fe9cf42529e419f76",
].join(",");

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Ends in a tag or a digest: the engine reads a bare name as every tag of the image. */
const IMAGE_REFERENCE =
  /^[a-z0-9][A-Za-z0-9._:/-]{0,190}(?::[\w.-]{1,128}|@sha256:[0-9a-f]{64})$/;
/** RFC 1918 ranges, /16 to /24. */
const PRIVATE_POOL =
  /^(10\.\d{1,3}|172\.(1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.0\/(1[6-9]|2[0-4])$/;
const SERVICE = /^([a-z0-9](?:[a-z0-9._-]{0,251}[a-z0-9])?):(\d{1,5})$/;
const MAX_PORT = 65_535;

function whole(fallback: number, minimum: number, maximum: number) {
  return z.coerce.number().int().min(minimum).max(maximum).default(fallback);
}

const megabytes = (fallback: number, minimum: number) =>
  whole(fallback, minimum, 262_144);

const list = z
  .string()
  .transform((text) => text.split(",").map((part) => part.trim()));

/** `name=value` entries separated by commas, each name once. */
function pairs(value: z.ZodType<string>) {
  return z.string().transform((text, context) => {
    const entries = new Map<string, string>();
    for (const entry of text.split(",").map((part) => part.trim())) {
      const at = entry.indexOf("=");
      const name = entry.slice(0, at);
      const parsed = value.safeParse(entry.slice(at + 1));
      if (at < 1 || !NAME.test(name) || !parsed.success || entries.has(name)) {
        context.addIssue({
          code: "custom",
          message: "use name=value entries separated by commas, each name once",
        });
        return z.NEVER;
      }
      entries.set(name, parsed.data);
    }
    return entries;
  });
}

function isService(text: string): boolean {
  const port = Number(SERVICE.exec(text)?.[2] ?? 0);
  return port >= 1 && port <= MAX_PORT && port !== PROXY_PORT;
}

/** An address with a host and no path, under which each app and deployment gets a name. */
const baseUrl = z.url({ protocol: /^https?$/ }).refine((text) => {
  const { pathname, search, hash, username } = new URL(text);
  return pathname === "/" && !search && !hash && !username;
}, "use an address without a path");

const common = {
  LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  DEPLOY_DRIVER_SOCKET: z.string().default("/run/driver/driver.sock"),
  DEPLOY_GATE_SOCKET: z.string().default("/run/gate/gate.sock"),
  DEPLOY_IMAGES: pairs(z.string().regex(IMAGE_REFERENCE)).prefault(
    DEFAULT_IMAGES,
  ),
  /** The private services apps may ask for. */
  DEPLOY_SERVICES: list
    .pipe(z.array(z.string().refine(isService, "use host:port entries")))
    .default([]),
  DEPLOY_MAX_RUNNING: whole(20, 1, 1_000),
  DEPLOY_MAX_BUILDS: whole(1, 1, 64),
  DEPLOY_BUILD_SECONDS: whole(600, 5, 86_400),
  DEPLOY_MAX_FILES_MB: megabytes(512, 1),
  DEPLOY_MAX_FILES: whole(50_000, 1, 1_000_000),
};

const serverSchema = z.object({
  ...common,
  DEPLOY_API_KEYS: pairs(z.string().min(KEY_MIN_LENGTH)),
  DEPLOY_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-f]{64}$/i, "use 64 hexadecimal digits")
    .transform((text) => Buffer.from(text, "hex")),
  DEPLOY_BASE_URL: baseUrl.default("http://localhost:3931"),
  DEPLOY_DATA_FOLDER: z.string().default("/data"),
  DEPLOY_API_PORT: whole(3930, 1, MAX_PORT),
  DEPLOY_WEB_PORT: whole(3931, 1, MAX_PORT),
  DEPLOY_KEEP: whole(10, 1, 1_000),
  DEPLOY_IDLE_SECONDS: whole(900, 5, 2_592_000),
  DEPLOY_START_SECONDS: whole(60, 1, 3_600),
  DEPLOY_MAX_UPLOAD_MB: megabytes(100, 1),
});

const driverSchema = z.object({
  ...common,
  DOCKER_SOCKET: z.string().default("/var/run/docker.sock"),
  /** Tells apart two copies of the product on one Docker host. */
  DEPLOY_INSTALL: z.string().regex(NAME).default("default"),
  DEPLOY_ISOLATION: z.enum(ISOLATIONS).default("gvisor"),
  DEPLOY_GVISOR_RUNTIME: z.string().min(1).default("runsc"),
  DEPLOY_NETWORK_POOL: z.string().regex(PRIVATE_POOL).default("10.214.0.0/16"),
  DEPLOY_APP_CPUS: z.coerce.number().min(0.1).max(64).default(1),
  DEPLOY_APP_MEMORY_MB: megabytes(512, 64),
  DEPLOY_APP_TEMP_MB: megabytes(64, 1),
  DEPLOY_APP_PROCESSES: whole(256, 16, 32_768),
  DEPLOY_BUILD_CPUS: z.coerce.number().min(0.1).max(64).default(2),
  DEPLOY_BUILD_MEMORY_MB: megabytes(3_072, 64),
  DEPLOY_BUILD_DISK_MB: megabytes(1_536, 8),
  DEPLOY_BUILD_PROCESSES: whole(512, 16, 32_768),
});

const gateSchema = z.object({
  ...common,
  /** Public addresses no build or app may reach, such as the host's own. */
  DEPLOY_DENIED_ADDRESSES: list
    .pipe(z.array(z.union([z.cidrv4(), z.cidrv6()])))
    .default([]),
});

/** An empty variable counts as one that is not set. */
function parse<T extends z.ZodType>(schema: T): z.output<T> {
  const given = Object.entries(process.env).filter(([, value]) => value !== "");
  const result = schema.safeParse(Object.fromEntries(given));
  if (result.success) return result.data;
  const problems = result.error.issues.map(
    (issue) => `${issue.path.join(".")}: ${issue.message}`,
  );
  throw new Error(`Settings are not valid. ${problems.join("; ")}`);
}

export const readServerEnv = () => parse(serverSchema);
export const readDriverEnv = () => parse(driverSchema);
export const readGateEnv = () => parse(gateSchema);

export type ServerEnv = ReturnType<typeof readServerEnv>;
export type DriverEnv = ReturnType<typeof readDriverEnv>;
