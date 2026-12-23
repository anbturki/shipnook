/** Where a deployed program finds its files, read-only. */
export const APP_FOLDER = "/app";
/** Where a build finds its source, in memory. */
export const WORKSPACE = "/workspace";
export const TEMP = "/tmp";

/** The user every build and app runs as. */
export const RUN_UID = 1000;

export const APP_PORT = 8080;
export const PROXY_PORT = 3128;
/** What the proxy lets builds and apps reach on the internet. */
export const OUTBOUND_PORTS = [80, 443];

export const SECOND_MS = 1_000;
export const MEBIBYTE = 1_048_576;

export const HTTP_STATUS = {
  ok: 200,
  created: 201,
  accepted: 202,
  noContent: 204,
  partialContent: 206,
  notModified: 304,
  permanentRedirect: 308,
  badRequest: 400,
  unauthorized: 401,
  forbidden: 403,
  notFound: 404,
  methodNotAllowed: 405,
  conflict: 409,
  tooLarge: 413,
  rangeNotSatisfiable: 416,
  tooMany: 429,
  serverError: 500,
  badGateway: 502,
  unavailable: 503,
} as const;
