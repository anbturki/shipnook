import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { client, deployed, docker, packed, visit } from "./stack.ts";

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
