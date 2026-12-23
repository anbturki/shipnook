import { apiErrorOf } from "./api-error.ts";
import type {
  App,
  BuildLog,
  Deployment,
  NewDeployment,
  Page,
  PageOptions,
  ServerInfo,
} from "./types.ts";

export interface DeployClientOptions {
  /** Where the API is, such as `https://deploy.example.com`. */
  readonly url: string;
  /** Runs code on the server: keep it away from browsers. */
  readonly apiKey: string;
  /** Sends the key over plain `http` to another machine, such as inside a private network. */
  readonly allowHttp?: boolean;
  readonly fetch?: typeof fetch;
}

interface Call {
  readonly method?: "GET" | "POST" | "PUT" | "DELETE";
  readonly json?: unknown;
  readonly body?: Uint8Array<ArrayBuffer> | Blob;
}

export interface WaitOptions {
  /** Gets the build's output as it comes. */
  readonly onOutput?: (text: string) => void;
  readonly signal?: AbortSignal;
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const POLL_MS = 1_000;
const NEXT_HEADER = "x-next-offset";

function requirePrivate({ url, allowHttp }: DeployClientOptions): void {
  const { protocol, hostname } = new URL(url);
  const isPrivate = protocol === "https:" || LOOPBACK_HOSTS.includes(hostname);
  if (isPrivate || allowHttp) return;
  throw new Error(
    "The address is not https, so the key and the files could be read on the way. Set allowHttp (DEPLOY_ALLOW_HTTP=true for the command) if the network is private.",
  );
}

function pageQuery({ limit, cursor }: PageOptions): string {
  const query = new URLSearchParams();
  if (limit !== undefined) query.set("limit", String(limit));
  if (cursor !== undefined) query.set("cursor", cursor);
  return query.size === 0 ? "" : `?${query}`;
}

export function createDeployClient(options: DeployClientOptions) {
  requirePrivate(options);
  const base = options.url.replace(/\/+$/, "");
  const send = options.fetch ?? fetch;

  async function call(path: string, request: Call = {}): Promise<Response> {
    const headers = new Headers({ authorization: `Bearer ${options.apiKey}` });
    const isJson = request.json !== undefined;
    if (isJson) headers.set("content-type", "application/json");
    const response = await send(`${base}/v1${path}`, {
      method: request.method ?? "GET",
      headers,
      body: isJson ? JSON.stringify(request.json) : request.body,
      // A redirect could carry the key to another address.
      redirect: "error",
    });
    if (!response.ok) throw await apiErrorOf(response);
    return response;
  }

  async function read<T>(path: string, request?: Call): Promise<T> {
    const response = await call(path, request);
    return (await response.json()) as T;
  }

  async function change(path: string, request: Call): Promise<void> {
    const response = await call(path, request);
    await response.body?.cancel();
  }

  const appPath = (name: string) => `/apps/${encodeURIComponent(name)}`;
  const deploymentPath = (id: string) =>
    `/deployments/${encodeURIComponent(id)}`;

  const getDeployment = (id: string) => read<Deployment>(deploymentPath(id));

  async function buildLog(id: string, from = 0): Promise<BuildLog> {
    const path = `${deploymentPath(id)}/build-log?from=${from}`;
    const response = await call(path);
    const next = Number(response.headers.get(NEXT_HEADER) ?? from);
    return { text: await response.text(), next };
  }

  return {
    info: () => read<ServerInfo>("/info"),

    /** Makes the app, or changes nothing when it is there. */
    ensureApp: (name: string) => read<App>(appPath(name), { method: "PUT" }),
    getApp: (name: string) => read<App>(appPath(name)),
    listApps: (page: PageOptions = {}) =>
      read<Page<App>>(`/apps${pageQuery(page)}`),
    /** Removes the app with all its deployments, values and domains. */
    deleteApp: (name: string) => change(appPath(name), { method: "DELETE" }),

    /** The app's values are given to its programs at their next start. */
    setValue: (app: string, name: string, value: string) =>
      change(`${appPath(app)}/values/${encodeURIComponent(name)}`, {
        method: "PUT",
        json: { value },
      }),
    deleteValue: (app: string, name: string) =>
      change(`${appPath(app)}/values/${encodeURIComponent(name)}`, {
        method: "DELETE",
      }),

    addDomain: (app: string, host: string) =>
      change(`${appPath(app)}/domains/${encodeURIComponent(host)}`, {
        method: "PUT",
      }),
    removeDomain: (app: string, host: string) =>
      change(`${appPath(app)}/domains/${encodeURIComponent(host)}`, {
        method: "DELETE",
      }),

    createDeployment: (app: string, input: NewDeployment) =>
      read<Deployment>(`${appPath(app)}/deployments`, {
        method: "POST",
        json: input,
      }),
    /** A gzipped tar. The deployment starts once it has arrived. */
    sendFiles: (id: string, archive: Uint8Array<ArrayBuffer> | Blob) =>
      read<Deployment>(`${deploymentPath(id)}/files`, {
        method: "PUT",
        body: archive,
      }),
    getDeployment,
    listDeployments: (app: string, page: PageOptions = {}) =>
      read<Page<Deployment>>(`${appPath(app)}/deployments${pageQuery(page)}`),
    deleteDeployment: (id: string) =>
      change(deploymentPath(id), { method: "DELETE" }),

    promote: (id: string) =>
      read<App>(`${deploymentPath(id)}/promote`, { method: "POST" }),
    /** Puts back what was in production before. */
    rollBack: (app: string) =>
      read<App>(`${appPath(app)}/rollback`, { method: "POST" }),
    /** Starts the program in production anew, with the app's values as they are now. */
    restart: (app: string) =>
      change(`${appPath(app)}/restart`, { method: "POST" }),

    buildLog,
    /** What the program printed last. Empty when it is not running. */
    logs: async (id: string, lines = 200) => {
      const path = `${deploymentPath(id)}/logs?lines=${lines}`;
      return (await call(path)).text();
    },

    /** Resolves once the deployment is `ready` or `failed`. */
    wait: async (
      id: string,
      { onOutput, signal }: WaitOptions = {},
    ): Promise<Deployment> => {
      let from = 0;
      for (;;) {
        signal?.throwIfAborted();
        // Read first, so nothing printed before the end is missed.
        const deployment = await getDeployment(id);
        const log = await buildLog(id, from);
        from = log.next;
        if (log.text !== "") onOutput?.(log.text);
        const isDone = ["ready", "failed"].includes(deployment.status);
        if (isDone && log.text === "") return deployment;
        if (isDone) continue;
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
    },
  };
}

export type DeployClient = ReturnType<typeof createDeployClient>;
