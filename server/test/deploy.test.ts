import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type DeploymentConfig, type ErrorCode, ShipnookError } from "shipnook";
import { WriteEntry } from "tar";
import {
  API_URL,
  archiveOf,
  client,
  deployed,
  docker,
  packed,
  shipnook,
  visit,
  visitRequest,
  withFolder,
} from "./stack.ts";

const refusedAs = (code: ErrorCode) => (error: unknown) =>
  error instanceof ShipnookError && error.code === code;

const STATIC = { kind: "static" } as const;
const SERVER = { kind: "server", start: ["node", "app.js"] } as const;

/** Answers with what it was asked, and does what the query says. */
const APP = `
const http = require("http");
const net = require("net");
const fs = require("fs");
const read = (host, port) => new Promise((resolve) => {
  const socket = net.connect({ host, port });
  let got = "";
  const end = (text) => { resolve(text); socket.destroy(); };
  socket.on("data", (chunk) => { got += chunk; });
  socket.on("connect", () => { got ||= "open "; });
  socket.on("end", () => end(got)).on("error", () => end("shut"));
  setTimeout(() => end(got || "shut"), 1500);
});
const actions = {
  "/env": () => process.env,
  "/headers": (request) => request.headers,
  "/tcp": (_, query) => read(query.get("host"), Number(query.get("port"))),
  "/fetch": (_, query) => fetch(query.get("url")).then((r) => r.status, () => "refused"),
  "/tunnel": (_, query) => new Promise((resolve) => {
    http.request(process.env.HTTP_PROXY, { method: "CONNECT", path: query.get("to") })
      .on("connect", (answer, socket) => { socket.destroy(); resolve(answer.statusCode); })
      .on("error", () => resolve("cut")).end();
  }),
  "/write": () => { try { fs.writeFileSync("/app/x", ""); return "written"; } catch (e) { return e.code; } },
  "/mount": () => fs.readFileSync("/proc/self/mounts", "utf8").split("\\n").map((line) => line.split(" ")).find(([, place]) => place === "/app")[3].split(","),
  "/exit": () => { setTimeout(() => process.exit(3), 100); console.log("leaving now"); return "bye"; },
  "/": () => "version " + fs.readFileSync("version.txt", "utf8"),
};
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, "http://app");
  response.setHeader("set-cookie", ["mine=1", "wide=1; Domain=localhost"]);
  response.setHeader("clear-site-data", '"cookies"');
  response.end(JSON.stringify(await actions[url.pathname](request, url.searchParams)));
});
server.on("upgrade", (request, socket) => {
  if (request.url === "/no") return socket.end("HTTP/1.1 200 OK\\r\\ncontent-length: 2\\r\\n\\r\\nno");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nupgrade: echo\\r\\nconnection: Upgrade\\r\\n\\r\\n");
  socket.pipe(socket);
});
server.listen(process.env.PORT, process.env.HOST);
`;

const addressOf = (id: string) =>
  docker(
    "container",
    "inspect",
    `shipnook-test-app-${id}`,
    "--format",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
  );

describe("the deploy server", { concurrency: 3 }, () => {
  test("a static site goes live, is replaced and comes back", () =>
    withFolder(
      {
        "shipnook.json": JSON.stringify({
          app: "site",
          kind: "static",
          output: "public",
        }),
        "public/index.html": "<h1>one</h1>",
        "public/about.html": "about us",
        "public/docs/index.html": "the docs",
        "public/404.html": "lost",
        "public/data.txt": "0123456789",
        "public/.env": "SECRET=1",
        "public/.npmrc": "token",
        "secret.txt": "outside",
      },
      async (folder) => {
        const first = await shipnook(["deploy", folder, "--production"]);
        assert.equal(first.exitCode, 0, first.stderr);
        const [own = "", production = ""] = first.stdout.trim().split("\n");
        assert.match(production, /^http:\/\/site\.localhost:3937$/);

        const home = await visit(production);
        assert.deepEqual([home.status, home.body], [200, "<h1>one</h1>"]);
        assert.equal(home.headers["content-type"], "text/html; charset=utf-8");
        assert.equal(home.headers["x-robots-tag"], undefined);
        assert.equal((await visit(own)).headers["x-robots-tag"], "noindex");
        const etag = home.headers.etag ?? "";
        const again = { headers: { "if-none-match": etag } };
        assert.equal((await visit(production, again)).status, 304);

        const at = (path: string, headers?: Record<string, string>) =>
          visit(production, { path, headers });
        assert.equal((await at("/about")).body, "about us");
        assert.equal((await at("/docs/")).body, "the docs");
        const moved = await at("//evil.example/..//docs");
        assert.notEqual(moved.status, 200);
        assert.equal((await at("//docs?a=1")).headers.location, "/docs/?a=1");
        const part = await at("/data.txt", { range: "bytes=2-4" });
        assert.deepEqual(
          [part.status, part.body, part.headers["content-range"]],
          [206, "234", "bytes 2-4/10"],
        );
        for (const path of [
          "/.env",
          "/.npmrc",
          "/secret.txt",
          "/../secret.txt",
          "/%2e%2e/secret.txt",
          "/index.json",
        ]) {
          const missing = await at(path);
          assert.deepEqual([missing.status, missing.body], [404, "lost"]);
        }

        const { deployment } = await deployed(
          "site",
          STATIC,
          await packed({ "index.html": "two" }),
        );
        assert.equal((await visit(production)).body, "<h1>one</h1>");
        assert.equal((await visit(deployment.url)).body, "two");
        await client.promote(deployment.id);
        assert.equal((await visit(production)).body, "two");
        const back = await shipnook(["rollback", "site"]);
        assert.equal(back.exitCode, 0, back.stderr);
        assert.equal((await visit(production)).body, "<h1>one</h1>");
        await assert.rejects(
          client.rollBack("site"),
          refusedAs("nothing_to_roll_back_to"),
        );

        const app = await client.getApp("site");
        await assert.rejects(
          client.deleteDeployment(app.productionDeployment ?? ""),
          refusedAs("deployment_in_production"),
        );
        await client.deleteApp("site");
        assert.equal((await visit(production)).status, 404);
      },
    ));

  test("a program is built, gets its values and keeps to its place", async () => {
    await client.ensureApp("shop");
    const set = await shipnook(["set", "shop", "API_TOKEN"], "s3cret\n");
    assert.equal(set.exitCode, 0, set.stderr);
    const config: DeploymentConfig = {
      ...SERVER,
      build:
        "mkdir out && cp app.js out && printf $LABEL > out/version.txt && env && ln -s version.txt out/link",
      buildEnv: { LABEL: "one" },
      output: "out",
      services: ["private-service:3935"],
    };
    const { deployment, log } = await deployed(
      "shop",
      config,
      await packed({ "app.js": APP }),
      true,
    );
    assert.equal(deployment.status, "ready", log);
    assert.doesNotMatch(log, /s3cret|API_TOKEN/);
    const { url } = await client.getApp("shop");
    const json = async (path: string, headers?: Record<string, string>) =>
      JSON.parse((await visit(url, { path, headers })).body);

    assert.equal(await json("/"), "version one");
    const env = await json("/env");
    assert.equal(env.API_TOKEN, "s3cret");
    assert.equal(env.LABEL, undefined);
    // Linux names the mount first and gVisor the folder's owner.
    assert.match(await json("/write"), /^(EROFS|EACCES)$/);
    assert.ok((await json("/mount")).includes("ro"));
    const seen = await json("/headers", { "x-forwarded-for": "203.0.113.9" });
    assert.match(seen["x-forwarded-for"], /^203\.0\.113\.9, /);
    assert.equal(seen.host, new URL(url).host);
    const { headers } = await visit(url);
    assert.deepEqual(headers["set-cookie"], ["mine=1"]);
    assert.equal(headers["clear-site-data"], undefined);

    const other = await deployed(
      "neighbour",
      SERVER,
      await packed({ "app.js": APP, "version.txt": "other" }),
      true,
    );
    const tcp = (host: string, port: number) =>
      json(`/tcp?host=${host}&port=${port}`);
    const neighbour = await addressOf(other.deployment.id);
    assert.match(neighbour, /^10\.215\./);
    assert.equal(await tcp(neighbour, 8080), "shut");
    const gate = new URL(env.HTTP_PROXY).hostname;
    assert.notEqual(await tcp(gate, 3128), "shut");
    for (const [host, port] of [
      ["169.254.169.254", 80],
      ["1.1.1.1", 443],
      [gate.replace(/\d+$/, (last) => String(Number(last) - 1)), 22],
    ] as const) {
      assert.equal(await tcp(host, port), "shut", `${host}:${port} is open`);
    }
    const fetched = (target: string) =>
      json(`/fetch?url=${encodeURIComponent(target)}`);
    assert.equal(await fetched("https://example.com"), 200);
    assert.equal(await fetched("http://169.254.169.254/"), "refused");
    const tunnelled = (to: string) => json(`/tunnel?to=${to}`);
    assert.equal(await tunnelled("example.com:443"), 200);
    for (const to of [
      "example.com:22",
      "169.254.169.254:80",
      `${neighbour}:80`,
      "127.0.0.1:80",
      "private-service:80",
    ]) {
      assert.equal(await tunnelled(to), 403, `${to} is open`);
    }

    assert.match(await tcp("private-service", 3935), /private answer/);
    const asNeighbour = await visit((await client.getApp("neighbour")).url, {
      path: `/tcp?host=${gate}&port=3935`,
    });
    assert.equal(JSON.parse(asNeighbour.body), "shut");

    await assert.rejects(
      client.createDeployment("shop", {
        config: { ...SERVER, services: ["other-service:5432"] },
      }),
      refusedAs("service_not_allowed"),
    );
    await client.deleteApp("shop");
    await client.deleteApp("neighbour");
    const left = await docker(
      "volume",
      "ls",
      "--quiet",
      "--filter",
      `name=${deployment.id}`,
    );
    assert.equal(left, "");
  });

  test("a WebSocket reaches the program, and any other answer to it is not passed on", async () => {
    const { deployment } = await deployed(
      "sockets",
      SERVER,
      await packed({ "app.js": APP, "version.txt": "ws" }),
    );
    const upgraded = (path: string) =>
      new Promise<string>((resolve, reject) => {
        const headers = { connection: "Upgrade", upgrade: "echo" };
        visitRequest(deployment.url, { path, headers })
          .on("upgrade", (_response, socket) => {
            socket.on("data", (chunk) => {
              socket.destroy();
              resolve(chunk.toString());
            });
            socket.write("hello");
          })
          .on("response", (response) => {
            response.resume();
            resolve(String(response.statusCode));
          })
          .on("error", reject)
          .end();
      });
    assert.equal(await upgraded("/"), "hello");
    assert.equal(await upgraded("/no"), "502");
    await client.deleteApp("sockets");
  });

  test("a preview sleeps when nobody asks and wakes for the next visitor", async () => {
    const { deployment } = await deployed(
      "sleepy",
      SERVER,
      await packed({ "app.js": APP, "version.txt": "zzz" }),
    );
    const isThere = async () =>
      (await addressOf(deployment.id).catch(() => "")) !== "";
    assert.equal(await isThere(), true);
    for (let tries = 0; (await isThere()) && tries < 40; tries += 1) {
      await sleep(500);
    }
    assert.equal(await isThere(), false);
    const woken = await visit(deployment.url);
    assert.equal(woken.body, '"version zzz"');
    await client.deleteApp("sleepy");
  });

  test("a program that ends is started again, and one that cannot start never replaces it", async () => {
    const files = { "app.js": APP, "version.txt": "good" };
    const good = await deployed("steady", SERVER, await packed(files), true);
    assert.equal(good.deployment.isProduction, true);
    const { url } = await client.getApp("steady");
    const bad = await deployed(
      "steady",
      SERVER,
      await packed({ "app.js": "console.log('no luck'); process.exit(1)" }),
      true,
    );
    assert.equal(bad.deployment.failure, "did_not_start");
    assert.match(bad.log, /no luck/);
    assert.equal((await visit(url)).body, '"version good"');

    await visit(url, { path: "/exit" });
    await sleep(500);
    let body = "";
    for (let tries = 0; body !== '"version good"' && tries < 40; tries += 1) {
      await sleep(500);
      body = (await visit(url).catch(() => ({ body: "" }))).body;
    }
    assert.equal(body, '"version good"');
    await client.deleteApp("steady");
  });

  test("a build that fails, hangs or fills its disk ends as failed", async () => {
    const files = await packed({ "index.html": "x" });
    const build = (script: string, output?: string) =>
      deployed("builds", { ...STATIC, build: script, output }, files);
    const [failed, missing, full, greedy, hung] = await Promise.all([
      build("echo before; exit 7"),
      build("true", "dist"),
      build("head -c 60000000 /dev/zero > big"),
      build("mkdir o && head -c 20000000 /dev/zero > o/big", "o"),
      build("sleep 100"),
    ]);
    assert.equal(failed.deployment.failure, "build_failed");
    assert.match(failed.log, /before\n> The build ended with 7/);
    assert.equal(missing.deployment.failure, "output_missing");
    assert.equal(full.deployment.failure, "build_failed");
    assert.equal(greedy.deployment.failure, "output_too_large");
    assert.equal(hung.deployment.failure, "build_timed_out");

    const doomed = await client.createDeployment("builds", {
      config: { ...STATIC, build: "sleep 100" },
    });
    await client.sendFiles(doomed.id, files);
    await sleep(2_000);
    await client.deleteApp("builds");
    await sleep(1_000);
    const left = await docker(
      "container",
      "ls",
      "--all",
      "--quiet",
      "--filter",
      `name=shipnook-test-build-${doomed.id}`,
    );
    assert.equal(left, "", "a removed build still runs");
  });

  test("an archive cannot leave its place", async () => {
    const link = (path: string, linkpath: string) =>
      new WriteEntry({ path, type: "SymbolicLink", linkpath });
    const page = new WriteEntry({ path: "index.html" }, "ok");
    const failureOf = async (config: DeploymentConfig, archive: Blob) =>
      (await deployed("archives", config, archive)).deployment.failure;

    const up = await archiveOf([new WriteEntry({ path: "../up" }, "x")]);
    assert.equal(await failureOf(STATIC, up), "files_not_valid");
    assert.equal(await failureOf(SERVER, up), "files_not_valid");
    const root = await archiveOf([new WriteEntry({ path: "/etc/x" }, "x")]);
    assert.equal(await failureOf(STATIC, root), "files_not_valid");
    const device = new WriteEntry({ path: "zero", type: "CharacterDevice" });
    const odd = await archiveOf([page, device]);
    assert.equal(await failureOf(STATIC, odd), "files_not_valid");
    const text = new Blob(["not a tar"]);
    assert.equal(await failureOf(STATIC, text), "files_not_valid");
    const bomb = await packed({ "big.txt": "0".repeat(9_000_000) });
    assert.equal(await failureOf(STATIC, bomb), "output_too_large");

    const { deployment, log } = await deployed(
      "archives",
      STATIC,
      await archiveOf([
        page,
        link("passwd", "/etc/passwd"),
        link("d", "/data"),
      ]),
    );
    assert.match(log, /Left out 2 links: passwd, d/);
    const stolen = await visit(deployment.url, { path: "/passwd" });
    assert.equal(stolen.status, 404);

    const { id } = await client.createDeployment("archives", {
      config: STATIC,
    });
    const huge = new Blob([crypto.getRandomValues(new Uint8Array(60_000))]);
    await assert.rejects(
      client.sendFiles(id, new Blob(Array(50).fill(huge))),
      refusedAs("body_too_large"),
    );
    await client.deleteApp("archives");
  });

  test("names, domains and keys are checked", async () => {
    const anonymous = await fetch(`${API_URL}/v1/apps`);
    assert.equal(anonymous.status, 401);
    await assert.rejects(
      client.ensureApp(`d${"0".repeat(24)}`),
      refusedAs("invalid_request"),
    );
    await client.ensureApp("domains-a");
    await client.ensureApp("domains-b");
    const { deployment } = await deployed(
      "domains-a",
      STATIC,
      await packed({ "index.html": "mine" }),
      true,
    );
    assert.equal(deployment.status, "ready");
    await client.addDomain("domains-a", "www.example.org");
    await assert.rejects(
      client.addDomain("domains-b", "www.example.org"),
      refusedAs("domain_taken"),
    );
    await assert.rejects(
      client.addDomain("domains-b", "domains-a.localhost"),
      refusedAs("invalid_request"),
    );
    assert.equal((await visit("http://www.example.org")).body, "mine");
    const check = async (domain: string) =>
      (await fetch(`${API_URL}/domain-check?domain=${domain}`)).status;
    assert.equal(await check("www.example.org"), 200);
    assert.equal(await check("other.example.org"), 404);
    await client.removeDomain("domains-a", "www.example.org");
    assert.equal((await visit("http://www.example.org")).status, 404);
    const page = await client.listApps({ limit: 1 });
    assert.equal(page.data.length, 1);
    assert.notEqual(page.nextCursor, null);
    await client.deleteApp("domains-a");
    await client.deleteApp("domains-b");
  });
});
