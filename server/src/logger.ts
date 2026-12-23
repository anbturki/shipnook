import { type Logger, pino } from "pino";

export const LOG_LEVELS = [
  "trace",
  "debug",
  "info",
  "warn",
  "error",
  "fatal",
  "silent",
] as const;

export type { Logger };

export function createLogger(part: string, level: string): Logger {
  return pino({ level, base: { part } });
}
