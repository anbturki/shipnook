import { UsageError } from "./usage-error.ts";

/** A name or a bracketed IPv6 address, and a port. It ends up in a file that shells read. */
const PLAIN_HOST = /^([a-z0-9]([a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])(:\d+)?$/;

/** An address with a host and no path. */
export function parseOrigin(text: string): string {
  const url = URL.parse(text);
  const isWeb = url?.protocol === "https:" || url?.protocol === "http:";
  const isBare = url?.origin === text.toLowerCase().replace(/\/$/, "");
  if (url !== null && isWeb && isBare && PLAIN_HOST.test(url.host))
    return url.origin;
  throw new UsageError(
    "Give an address without a path, such as https://apps.example.com.",
  );
}
