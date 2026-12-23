import { DEPLOYMENT_KINDS, NOT_FOUND_ANSWERS } from "shipnook";
import { z } from "zod";
import { DEPLOYMENT_ID } from "../application/deployment-id.ts";
import { AppError } from "../errors.ts";

const APP_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const VALUE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** What the server sets itself, so an app's own would do nothing. */
const RESERVED_VALUES = [
  "PORT",
  "HOST",
  "HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "NODE_USE_ENV_PROXY",
];
const FOLDER = /^(?!\/)[^\0]+$/;
const HEALTH_PATH = /^\/[\x21-\x7e]*$/;
const MAX_VALUE = 65_536;
const MAX_SCRIPT = 16_384;
const MAX_ITEMS = 100;
const MAX_PAGE = 100;
const DEFAULT_PAGE = 20;
const MAX_LOG_LINES = 5_000;

const text = z
  .string()
  .max(MAX_SCRIPT)
  .regex(/^[^\0]*$/, "may not hold a NUL character");

const portOf = (service: string) => service.slice(service.lastIndexOf(":") + 1);

const configSchema = z
  .strictObject({
    kind: z.enum(DEPLOYMENT_KINDS),
    image: z.string().max(64).optional(),
    build: text.min(1).optional(),
    buildEnv: z
      .record(z.string().regex(VALUE_NAME), text)
      .refine((env) => Object.keys(env).length <= MAX_ITEMS)
      .optional(),
    output: z
      .string()
      .max(512)
      .regex(FOLDER, "use a folder below the files")
      .refine((path) => !path.split("/").includes(".."), "may not hold ..")
      .optional(),
    start: z.array(text).min(1).max(MAX_ITEMS).optional(),
    healthPath: z.string().max(512).regex(HEALTH_PATH).optional(),
    services: z.array(z.string().max(300)).max(20).optional(),
    notFound: z.enum(NOT_FOUND_ANSWERS).optional(),
  })
  .superRefine((config, context) => {
    const refuse = (message: string) =>
      context.addIssue({ code: "custom", message });
    const isServer = config.kind === "server";
    if (isServer && config.start === undefined) refuse("a server needs start");
    if (isServer && config.notFound !== undefined) {
      refuse("notFound is for a static site");
    }
    const { start, healthPath, services } = config;
    const isMixed = [start, healthPath, services].some((one) => one);
    if (!isServer && isMixed) {
      refuse("start, healthPath and services are for a server");
    }
    if (config.buildEnv !== undefined && config.build === undefined) {
      refuse("buildEnv goes with build");
    }
    const ports = (services ?? []).map(portOf);
    if (new Set(ports).size !== ports.length) {
      refuse("two services on one port cannot be told apart");
    }
  });

export const createDeploymentSchema = z.strictObject({
  config: configSchema,
  production: z.boolean().optional(),
});

export const setValueSchema = z.strictObject({
  value: z
    .string()
    .max(MAX_VALUE)
    .regex(/^[^\0]*$/, "may not hold a NUL character"),
});

export const appNameSchema = z
  .string()
  .regex(APP_NAME, "use up to 40 lower-case letters, digits and hyphens")
  .refine((name) => !name.endsWith("-"), "may not end with a hyphen")
  .refine((name) => !DEPLOYMENT_ID.test(name), "looks like a deployment's id");

export const valueNameSchema = z
  .string()
  .regex(VALUE_NAME, "use letters, digits and underscores")
  .refine(
    (name) => !RESERVED_VALUES.includes(name.toUpperCase()),
    "the server sets this one itself",
  );

const whole = (minimum: number, maximum: number, fallback: number) =>
  z.coerce.number().int().min(minimum).max(maximum).default(fallback);

export const pageSchema = z.object({
  limit: whole(1, MAX_PAGE, DEFAULT_PAGE),
  cursor: z
    .string()
    .max(256)
    .transform((cursor) => Buffer.from(cursor, "base64url").toString("utf8"))
    .optional(),
});
export const buildLogSchema = z.object({
  from: whole(0, Number.MAX_SAFE_INTEGER, 0),
});
export const logsSchema = z.object({ lines: whole(1, MAX_LOG_LINES, 200) });

export const cursorOf = (place: string | number) =>
  Buffer.from(String(place)).toString("base64url");

export function parseInput<T extends z.ZodType>(
  schema: T,
  input: unknown,
): z.output<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const detail = z.prettifyError(result.error).replaceAll("\n", " ");
  throw new AppError("invalid_request", detail);
}
