import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import type { Socket } from "node:net";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { Isolation } from "shipnook";
import {
  client,
  deployed,
  docker,
  packed,
  visit,
  visitRequest,
} from "./stack.ts";

const APP = `require("http").createServer((_, response) => response.end("still here")).listen(process.env.PORT)`;

test("after a crash production answers again and nothing half made is left", async () => {
  const program = await deployed(
    "kept",
    { kind: "server", start: ["node", "app.js"] },
    await packed({ "app.js": APP }),
    true,
  );
  const site = await deployed(
    "pages",
    { kind: "static" },
    await packed({ "index.html": "a page" }),
    true,
  );
  const half = await client.createDeployment("pages", {
    config: { kind: "static", build: "sleep 15" },
  });
  await client.sendFiles(half.id, await packed({ "index.html": "never" }));
  await sleep(2_000);

  const parts = ["server", "driver", "gate"].map(
    (part) => `shipnook-test-${part}-1`,
  );
  await docker("kill", ...parts);
  await docker("kill", `shipnook-test-app-${program.deployment.id}`);
  await docker("start", ...parts);

  const { url } = await client.getApp("kept").catch(async () => {
    await sleep(8_000);
    return client.getApp("kept");
  });
  let body = "";
  for (let tries = 0; body !== "still here" && tries < 60; tries += 1) {
    await sleep(500);
    body = (await visit(url).catch(() => ({ body: "" }))).body;
  }
  assert.equal(body, "still here");
  assert.equal((await visit(site.deployment.url)).body, "a page");
  assert.equal((await client.getDeployment(half.id)).failure, "interrupted");
  const builds = await docker(
    "container",
    "ls",
    "--all",
    "--quiet",
    "--filter",
    "name=shipnook-test-build-",
  );
  assert.equal(builds, "");
  await client.deleteApp("kept");
  await client.deleteApp("pages");
});

const HOLDER = `require("http").createServer((_, response) => response.end("up")).on("upgrade", (_, socket) => {
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nupgrade: echo\\r\\nconnection: Upgrade\\r\\n\\r\\n");
}).listen(process.env.PORT)`;

test("visitors who hold every preview open keep no deploy and no production out", async () => {
  const config = { kind: "server", start: ["node", "app.js"] } as const;
  const files = await packed({ "app.js": HOLDER });
  const held: { id: string; isOpen: () => boolean; close: () => void }[] = [];
  for (let made = 0; made < Number(process.env.DEPLOY_MAX_RUNNING); made += 1) {
    const { deployment } = await deployed(`held-${made}`, config, files);
    const headers = { connection: "Upgrade", upgrade: "echo" };
    const socket = await new Promise<Socket>((resolve, reject) => {
      visitRequest(deployment.url, { headers })
        .on("upgrade", (_, opened) => resolve(opened))
        .on("error", reject)
        .end();
    });
    socket.on("error", () => socket.destroy());
    held.push({
      id: deployment.id,
      isOpen: () => !socket.destroyed,
      close: () => socket.destroy(),
    });
  }
  assert.deepEqual(
    held.filter(({ isOpen }) => !isOpen()),
    [],
  );

  const { deployment } = await deployed("wanted", config, files, true);
  assert.equal(deployment.status, "ready");
  const { url } = await client.getApp("wanted");
  assert.equal((await visit(url)).body, "up");
  const [longest, ...others] = held;
  assert.equal(longest?.isOpen(), false);
  assert.ok(others.every(({ isOpen }) => isOpen()));
  const refused = await visit((await client.getDeployment(longest.id)).url);
  assert.equal(refused.status, 503);

  for (const { close } of held) close();
  for (const [made] of held.entries()) await client.deleteApp(`held-${made}`);
  await client.deleteApp("wanted");
});

const KERNEL = `require("http").createServer((_, response) => response.end(require("os").release())).listen(process.env.PORT)`;

/** As an operator does it: a changed setting makes the driver anew, and nothing else. */
async function switchTo(DEPLOY_ISOLATION: Isolation) {
  const up = ["compose", "up", "--detach", "--wait", "--no-build", "driver"];
  await promisify(execFile)("docker", up, {
    env: { ...process.env, DEPLOY_ISOLATION },
  });
}

test("a switch to gVisor leaves no program in a plain container", {
  skip: process.env.DEPLOY_ISOLATION !== "gvisor",
}, async () => {
  await switchTo("container");
  const { deployment } = await deployed(
    "moved",
    { kind: "server", start: ["node", "app.js"] },
    await packed({ "app.js": KERNEL }),
    true,
  );
  const name = `shipnook-test-app-${deployment.id}`;
  const runtimeAndId = () =>
    docker("inspect", "--format", "{{.HostConfig.Runtime}} {{.Id}}", name);
  const { url } = await client.getApp("moved");
  assert.doesNotMatch((await visit(url)).body, /gvisor/i);
  const plain = await runtimeAndId();
  assert.match(plain, /^runc /);
  await docker("restart", "shipnook-test-driver-1");
  await switchTo("container");
  assert.equal(await runtimeAndId(), plain);

  await switchTo("gvisor");
  assert.equal((await client.info()).isolation, "gvisor");
  assert.notEqual(await runtimeAndId().catch(() => "gone"), plain);
  let body = "";
  for (let tries = 0; !/gvisor/i.test(body) && tries < 60; tries += 1) {
    await sleep(500);
    body = (await visit(url).catch(() => ({ body: "" }))).body;
  }
  assert.match(body, /gvisor/i);
  assert.match(await runtimeAndId(), /^runsc /);
  await client.deleteApp("moved");
});
