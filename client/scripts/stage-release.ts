import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import source from "../package.json" with { type: "json" };
import { STACK_FILES } from "../src/setup/product.ts";

const CLIENT = resolve(import.meta.dirname, "..");
const STAGE = resolve(CLIENT, "out");

const COPIED = [
  { from: "../LICENSE", to: "LICENSE" },
  { from: "../NOTICE", to: "NOTICE" },
  { from: "README.md", to: "README.md" },
] as const;

/** The workspace runs the client's source; the published package runs its build. */
const { scripts: _, exports: __, bin: ___, ...published } = source;
const COMMAND_FILE = "dist/command.js";
const EXECUTABLE = 0o755;
const manifest = {
  ...published,
  sideEffects: false,
  exports: {
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
  },
  bin: { shipnook: COMMAND_FILE },
  files: ["dist", "stack", "NOTICE"],
};

for (const { from, to } of COPIED) {
  await copyFile(resolve(CLIENT, from), resolve(STAGE, to));
}
/** An install runs the published image and has no source to build from. */
const forInstall = (text: string) =>
  text
    .replace(/^# Run `sh scripts\/setup\.sh` once first.*\n/, "")
    .replace(/^ +build: .*\n/gm, "")
    .replaceAll("run sh scripts/setup.sh first", "it is missing in .env");

for (const file of STACK_FILES) {
  const to = resolve(STAGE, "stack", file);
  await mkdir(dirname(to), { recursive: true });
  const text = await readFile(resolve(CLIENT, "..", file), "utf8");
  await writeFile(to, forInstall(text));
}
await chmod(resolve(STAGE, COMMAND_FILE), EXECUTABLE);
await writeFile(
  resolve(STAGE, "package.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
