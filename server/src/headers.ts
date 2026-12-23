import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";

/** RFC 9110 section 7.6.1, and the older names still in use. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** A sender may not name these as meant for one connection: without them the next hop reads another message. */
const ALWAYS_KEPT = ["content-length", "host"];

/** A request's headers for the next hop. A body with no length keeps its framing, which Node drops for GET and DELETE. */
export function requestHeadersOf(
  headers: IncomingHttpHeaders,
): OutgoingHttpHeaders {
  const kept = forwardableHeaders(headers);
  const isChunked = headers["transfer-encoding"] !== undefined;
  return isChunked ? { ...kept, "transfer-encoding": "chunked" } : kept;
}

/** A message's headers without those meant for one connection alone. */
export function forwardableHeaders(
  headers: IncomingHttpHeaders,
): OutgoingHttpHeaders {
  const named = (headers.connection ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => !ALWAYS_KEPT.includes(name));
  const kept = Object.entries(headers).filter(
    ([name]) => !HOP_BY_HOP.has(name) && !named.includes(name),
  );
  return Object.fromEntries(kept);
}
