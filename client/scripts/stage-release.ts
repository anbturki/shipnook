import { copyFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import source from "../package.json" with { type: "json" };

const CLIENT = resolve(import.meta.dirname, "..");
const STAGE = resolve(CLIENT, "out");

const COPIED = [
  { from: "../LICENSE", to: "LICENSE" },
  { from: "../NOTICE", to: "NOTICE" },
  { from: "README.md", to: "README.md" },
] as const;

/** The workspace runs the client's source; the published package runs its build. */
const { scripts: _, exports: __, bin: ___, ...published } = source;
const manifest = {
  ...published,
  sideEffects: false,
  exports: {
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
  },
  bin: { shipnook: "dist/command.js" },
  files: ["dist", "NOTICE"],
};

for (const { from, to } of COPIED) {
  await copyFile(resolve(CLIENT, from), resolve(STAGE, to));
}
await writeFile(
  resolve(STAGE, "package.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
