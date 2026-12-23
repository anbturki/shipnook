import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { ContainerRuntime } from "../application/container-runtime.ts";
import { DEPLOYMENT_ID } from "../application/deployment-id.ts";
import { HTTP_STATUS, MEBIBYTE } from "../constants.ts";
import {
  appSpecSchema,
  buildSchema,
  COMMAND_HEADER,
  decodeCommand,
  IMAGE_HEADER,
  INPUT_HEADER,
} from "../driver-protocol.ts";
import { AppError, appErrorOf } from "../errors.ts";
import { encodeFrame, FRAME_KIND, type Frame } from "../frames.ts";
import { drained, readJson, sendJson, sendProblem } from "../http.ts";
import type { Logger } from "../logger.ts";

const MAX_HEADER_BYTES = 2 * MEBIBYTE;
const MAX_SPEC_BYTES = 8 * MEBIBYTE;

function encodeOutput(frame: Frame): Buffer {
  if (frame.kind !== FRAME_KIND.exit) {
    return encodeFrame(frame.kind, frame.bytes);
  }
  return encodeFrame(frame.kind, Buffer.from(JSON.stringify(frame.exitCode)));
}

async function serveRun(
  runtime: ContainerRuntime,
  id: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const command = decodeCommand(request.headers[COMMAND_HEADER]);
  const stdin = request.headers[INPUT_HEADER] === "true" ? request : undefined;
  const gone = new AbortController();
  response.on("close", () => gone.abort());
  const options = { stdin, signal: gone.signal };
  try {
    for await (const frame of runtime.runInBuild(id, command, options)) {
      if (response.destroyed) return;
      if (!response.headersSent) response.writeHead(HTTP_STATUS.ok);
      if (!response.write(encodeOutput(frame))) await drained(response);
    }
  } catch (error) {
    if (!response.headersSent) throw error;
    response.write(
      encodeFrame(FRAME_KIND.error, Buffer.from(appErrorOf(error).code)),
    );
  }
  response.end();
}

/** All that `server` can ask of Docker. */
async function route(
  runtime: ContainerRuntime,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://driver");
  const [collection = "", id = "", action = ""] = url.pathname
    .split("/")
    .slice(1);
  const json = (body: unknown) => sendJson(response, HTTP_STATUS.ok, body);
  const done = async (work: Promise<void>) => {
    await work;
    response.writeHead(HTTP_STATUS.noContent).end();
  };
  const call = `${request.method} ${collection}`;
  if (id === "") {
    if (call === "GET facts") return json(await runtime.facts());
    if (call === "GET containers") return json(await runtime.list());
    if (call === "GET files") return json(await runtime.listFiles());
    const body = await readJson(request, MAX_SPEC_BYTES);
    if (call === "POST builds") {
      const build = buildSchema.parse(body);
      return json(await runtime.startBuild(build.id, build.image));
    }
    if (call === "POST apps") {
      return json(await runtime.startApp(appSpecSchema.parse(body)));
    }
    throw new AppError("not_found");
  }
  if (!DEPLOYMENT_ID.test(id)) throw new AppError("not_found");
  if (action === "run" && call === "POST builds") {
    return serveRun(runtime, id, request, response);
  }
  if (action === "logs" && call === "GET apps") {
    const lines = Number(url.searchParams.get("lines"));
    return json(await runtime.appLogs(id, lines));
  }
  if (action !== "") throw new AppError("not_found");
  if (call === "DELETE builds") return done(runtime.removeBuild(id));
  if (call === "DELETE apps") return done(runtime.stopApp(id));
  if (call === "DELETE files") return done(runtime.removeFiles(id));
  if (call === "PUT files") {
    const image = String(request.headers[IMAGE_HEADER] ?? "");
    return done(runtime.putFiles(id, image, request));
  }
  throw new AppError("not_found");
}

/** Only ever listens on a Unix socket. */
export function createDriverServer(runtime: ContainerRuntime, logger: Logger) {
  return createServer(
    { maxHeaderSize: MAX_HEADER_BYTES, requestTimeout: 0 },
    (request, response) => {
      route(runtime, request, response).catch((error) => {
        if (!(error instanceof AppError)) {
          // The server hangs up on a build that is out of time or removed.
          const level = response.destroyed ? "debug" : "error";
          logger[level]({ err: error, method: request.method }, "call failed");
        }
        sendProblem(response, error);
      });
    },
  );
}
