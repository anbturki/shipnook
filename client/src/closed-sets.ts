/** `static`: files the server sends itself. `server`: a program of yours, in a container. */
export const DEPLOYMENT_KINDS = ["static", "server"] as const;
export type DeploymentKind = (typeof DEPLOYMENT_KINDS)[number];

export const DEPLOYMENT_STATUSES = [
  "awaiting_files",
  "queued",
  "building",
  "starting",
  "ready",
  "failed",
] as const;
export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

export const DEPLOYMENT_FAILURES = [
  "files_not_sent",
  "files_not_valid",
  "build_failed",
  "build_timed_out",
  "output_missing",
  "output_too_large",
  "did_not_start",
  "interrupted",
  "server_error",
] as const;
export type DeploymentFailure = (typeof DEPLOYMENT_FAILURES)[number];

/** What a static site answers where it has no file: its own `404.html`, or `index.html` for an app that routes in the browser. */
export const NOT_FOUND_ANSWERS = ["404", "index"] as const;
export type NotFoundAnswer = (typeof NOT_FOUND_ANSWERS)[number];

/** What stands between a container and the host's kernel. */
export const ISOLATIONS = ["gvisor", "container"] as const;
export type Isolation = (typeof ISOLATIONS)[number];

export const ERROR_CODES = [
  "invalid_request",
  "unauthorized",
  "not_found",
  "method_not_allowed",
  "range_not_satisfiable",
  "app_not_found",
  "deployment_not_found",
  "domain_not_found",
  "value_not_found",
  "site_not_found",
  "domain_taken",
  "files_already_sent",
  "deployment_not_ready",
  "deployment_in_production",
  "nothing_to_roll_back_to",
  "no_production",
  "image_not_allowed",
  "service_not_allowed",
  "body_too_large",
  "too_many_running",
  "image_unavailable",
  "app_not_answering",
  "unavailable",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
