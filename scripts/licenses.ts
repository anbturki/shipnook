import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $, Glob } from "bun";

const ROOT = join(import.meta.dir, "..");
const MANIFESTS = [
  "package.json",
  "bun.lock",
  "client/package.json",
  "server/package.json",
];
const NO_FILE = "No license file is published with this package.";

interface Manifest {
  readonly name: string;
  readonly version: string;
  readonly license: string;
}

const folder = await mkdtemp(join(tmpdir(), "licenses-"));
try {
  for (const path of MANIFESTS) await cp(join(ROOT, path), join(folder, path));
  await $`bun install --frozen-lockfile --production --ignore-scripts --linker hoisted`
    .cwd(folder)
    .quiet();
  const paths = ["*", "@*/*"].flatMap((name) => [
    ...new Glob(`node_modules/${name}/package.json`).scanSync(folder),
  ]);
  const texts: string[] = [];
  for (const path of paths.sort()) {
    const { name, version, license }: Manifest = await Bun.file(
      join(folder, path),
    ).json();
    const home = join(folder, path, "..");
    const [file] = new Glob("{license,LICENSE,LICENCE}*").scanSync(home);
    const text = file ? await Bun.file(join(home, file)).text() : NO_FILE;
    texts.push(`${name} ${version} (${license})\n\n${text.trim()}\n`);
  }
  const rule = `\n${"=".repeat(72)}\n\n`;
  await Bun.write(join(ROOT, "THIRD_PARTY_LICENSES"), texts.join(rule));
} finally {
  await rm(folder, { recursive: true });
}
