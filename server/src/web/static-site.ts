import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import type { NotFoundAnswer } from "shipnook";
import { HTTP_STATUS } from "../constants.ts";
import { AppError } from "../errors.ts";
import type { ByteRange, SiteFile, SiteIndex, Sites } from "../files/sites.ts";
import { contentTypeOf } from "./content-types.ts";

const RANGE = /^bytes=(\d*)-(\d*)$/;
const READ_METHODS = ["GET", "HEAD"];

type Found =
  | { readonly kind: "file"; readonly path: string; readonly file: SiteFile }
  | { readonly kind: "moved"; readonly location: string }
  | { readonly kind: "none" };

function partsOf(pathname: string): string[] {
  try {
    return pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new AppError("invalid_request", "The address is not valid");
  }
}

function find(index: SiteIndex, pathname: string, search: string): Found {
  const parts = partsOf(pathname);
  const path = parts.join("/");
  const isFolder = path === "" || pathname.endsWith("/");
  const inFolder = path === "" ? "index.html" : `${path}/index.html`;
  const names = isFolder ? [inFolder] : [path, `${path}.html`];
  for (const name of names) {
    const file = index.get(name);
    if (file !== undefined) return { kind: "file", path: name, file };
  }
  if (isFolder || !index.has(inFolder)) return { kind: "none" };
  // Written anew from its parts, so it never starts with the two slashes that name another host.
  const location = `/${parts.map(encodeURIComponent).join("/")}/${search}`;
  return { kind: "moved", location };
}

/** One range, as RFC 9110 section 14 has it. `null` when all of the file is to be sent. */
function rangeOf(header: string | undefined, size: number): ByteRange | null {
  const [, first = "", last = ""] = RANGE.exec(header ?? "") ?? [];
  if (first === "" && last === "") return null;
  const isSuffix = first === "";
  const start = isSuffix ? Math.max(0, size - Number(last)) : Number(first);
  const isOpen = isSuffix || last === "";
  const end = isOpen ? size - 1 : Math.min(Number(last), size - 1);
  if (start > end) throw new AppError("range_not_satisfiable");
  return { start, end };
}

const isSame = (header: string | undefined, etag: string) =>
  (header ?? "")
    .split(",")
    .map((one) => one.trim().replace(/^W\//, ""))
    .includes(etag);

export interface SiteRequest {
  readonly id: string;
  readonly notFound: NotFoundAnswer;
  readonly headers: Readonly<Record<string, string>>;
}

/** Answers from the files of a static site. */
export async function serveSite(
  sites: Sites,
  { id, notFound, headers }: SiteRequest,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (!READ_METHODS.includes(request.method ?? "")) {
    throw new AppError("method_not_allowed");
  }
  const index = await sites.indexOf(id);
  const [pathname = "/", query] = (request.url ?? "/").split("?", 2);
  const search = query === undefined ? "" : `?${query}`;
  const found = find(index, pathname, search);
  if (found.kind === "moved") {
    const { location } = found;
    response.writeHead(HTTP_STATUS.permanentRedirect, { ...headers, location });
    return void response.end();
  }
  const isFound = found.kind === "file";
  const fallback = notFound === "index" ? "index.html" : "404.html";
  const path = isFound ? found.path : fallback;
  const file = isFound ? found.file : index.get(fallback);
  if (file === undefined) throw new AppError("not_found");

  const isWhole = isFound || notFound === "index";
  const etag = `"${file.hash}"`;
  const common = {
    ...headers,
    "content-type": contentTypeOf(path),
    "x-content-type-options": "nosniff",
    "cache-control": "public, max-age=0, must-revalidate",
    etag,
  };
  if (isWhole && isSame(request.headers["if-none-match"], etag)) {
    return void response.writeHead(HTTP_STATUS.notModified, common).end();
  }
  const ifRange = request.headers["if-range"];
  const mayBePart = isWhole && (ifRange === undefined || ifRange === etag);
  const range = mayBePart ? rangeOf(request.headers.range, file.size) : null;
  const length = range === null ? file.size : range.end - range.start + 1;
  const full = isWhole ? HTTP_STATUS.ok : HTTP_STATUS.notFound;
  if (range !== null) {
    const part = `bytes ${range.start}-${range.end}/${file.size}`;
    response.setHeader("content-range", part);
  }
  response.writeHead(range === null ? full : HTTP_STATUS.partialContent, {
    ...common,
    "accept-ranges": "bytes",
    "content-length": length,
  });
  if (request.method === "HEAD" || length === 0) return void response.end();
  await pipeline(sites.read(id, file, range ?? undefined), response);
}
