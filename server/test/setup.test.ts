import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const COMMAND = fileURLToPath(
  new URL("../../client/out/dist/command.js", import.meta.url),
);
const NAME = "shipnook-setup-test";
const PORT = "3938";
const run = promisify(execFile);

const answers = () =>
  fetch(`http://127.0.0.1:${PORT}/`).then(
    () => true,
    () => false,
  );

async function volumes(): Promise<number> {
  const args = ["volume", "ls", "--quiet", "--filter", `name=${NAME}`];
  return (await run("docker", args)).stdout.split("\n").filter(Boolean).length;
}

test("the built package sets up an install, stops it, starts it and removes it", {
  skip: process.env.CI === undefined && "it needs the image of this version",
}, async () => {
  const work = await mkdtemp(join(tmpdir(), "shipnook-"));
  const folder = join(work, NAME);
  const perform = (...args: string[]) =>
    run(process.execPath, [COMMAND, ...args]);
  try {
    await perform("setup", folder, "--yes", "--port", PORT);
    assert.equal(await answers(), true);
    await perform("stop", folder);
    assert.equal(await answers(), false);
    assert.notEqual(await volumes(), 0);
    await perform("start", folder);
    assert.equal(await answers(), true);
    await perform("uninstall", folder, "--yes");
    assert.equal(await volumes(), 0);
    await assert.rejects(access(folder));
  } finally {
    await perform("uninstall", folder, "--yes").catch(() => undefined);
    await rm(work, { recursive: true, force: true });
  }
});
