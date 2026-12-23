import { ERROR_CODES, type ErrorCode } from "./closed-sets.ts";

export class ShipnookError extends Error {
  readonly status: number;
  /** `null` when the answer did not come from the server. */
  readonly code: ErrorCode | null;

  constructor(status: number, code: ErrorCode | null, message: string) {
    super(message);
    this.name = "ShipnookError";
    this.status = status;
    this.code = code;
  }
}

function textField(body: unknown, field: string): string | null {
  if (typeof body !== "object" || body === null) return null;
  const value: unknown = Reflect.get(body, field);
  return typeof value === "string" ? value : null;
}

export async function apiErrorOf(response: Response): Promise<ShipnookError> {
  const body: unknown = await response.json().catch(() => null);
  const name = textField(body, "code");
  const code = ERROR_CODES.find((known) => known === name) ?? null;
  const message = textField(body, "detail") ?? `HTTP ${response.status}`;
  return new ShipnookError(response.status, code, message);
}
