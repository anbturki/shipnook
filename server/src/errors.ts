import type { ErrorCode } from "shipnook";
import { HTTP_STATUS } from "./constants.ts";

const PROBLEMS: Record<ErrorCode, { status: number; detail: string }> = {
  invalid_request: {
    status: HTTP_STATUS.badRequest,
    detail: "The request is not valid",
  },
  unauthorized: {
    status: HTTP_STATUS.unauthorized,
    detail: "Send a valid API key as `Authorization: Bearer <key>`",
  },
  not_found: { status: HTTP_STATUS.notFound, detail: "No such address" },
  method_not_allowed: {
    status: HTTP_STATUS.methodNotAllowed,
    detail: "A static site only answers GET and HEAD",
  },
  range_not_satisfiable: {
    status: HTTP_STATUS.rangeNotSatisfiable,
    detail: "The file has no such part",
  },
  app_not_found: { status: HTTP_STATUS.notFound, detail: "No such app" },
  deployment_not_found: {
    status: HTTP_STATUS.notFound,
    detail: "No such deployment",
  },
  domain_not_found: {
    status: HTTP_STATUS.notFound,
    detail: "The app has no such domain",
  },
  value_not_found: {
    status: HTTP_STATUS.notFound,
    detail: "The app has no such value",
  },
  site_not_found: {
    status: HTTP_STATUS.notFound,
    detail: "Nothing is deployed at this address",
  },
  domain_taken: {
    status: HTTP_STATUS.conflict,
    detail: "Another app has this domain",
  },
  files_already_sent: {
    status: HTTP_STATUS.conflict,
    detail: "This deployment has its files. Make a new one",
  },
  deployment_not_ready: {
    status: HTTP_STATUS.conflict,
    detail: "The deployment is not ready",
  },
  deployment_in_production: {
    status: HTTP_STATUS.conflict,
    detail: "The deployment is in production. Promote another one first",
  },
  nothing_to_roll_back_to: {
    status: HTTP_STATUS.conflict,
    detail: "No earlier deployment that was in production is left",
  },
  no_production: {
    status: HTTP_STATUS.conflict,
    detail: "The app has no program in production",
  },
  image_not_allowed: {
    status: HTTP_STATUS.badRequest,
    detail: "The server does not offer this image",
  },
  service_not_allowed: {
    status: HTTP_STATUS.badRequest,
    detail: "The server does not offer this service",
  },
  body_too_large: {
    status: HTTP_STATUS.tooLarge,
    detail: "The body is too large",
  },
  too_many_running: {
    status: HTTP_STATUS.unavailable,
    detail: "This server runs as many programs as it may",
  },
  image_unavailable: {
    status: HTTP_STATUS.unavailable,
    detail: "The image could not be used; the driver's log says why",
  },
  app_not_answering: {
    status: HTTP_STATUS.badGateway,
    detail: "The app does not answer",
  },
  unavailable: {
    status: HTTP_STATUS.unavailable,
    detail: "The server could not do this now",
  },
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, detail?: string, options?: ErrorOptions) {
    super(detail ?? PROBLEMS[code].detail, options);
    this.name = "AppError";
    this.code = code;
    this.status = PROBLEMS[code].status;
  }
}

/** The refusal to show for any failure; what is not ours is said to be `unavailable`. */
export function appErrorOf(error: unknown): AppError {
  if (error instanceof AppError) return error;
  return new AppError("unavailable", undefined, { cause: error });
}

/** RFC 9457. */
export function problemOf(error: AppError): string {
  return JSON.stringify({
    type: "about:blank",
    title: error.code,
    status: error.status,
    code: error.code,
    detail: error.message,
  });
}
