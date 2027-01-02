// Builds scripts/vendor/yaml.js: eemeli `yaml`, the one third-party runtime dependency (CONTRIBUTING.md, "The runtime,
// and why it looks like this"), as one self-contained ESM file. A dev tool, not a CLI: it lives in tests-ts/ so
// nothing in scripts/ can be mistaken for it. Run from evalup/:
//
//   bun run build:vendor-yaml            # rewrites scripts/vendor/yaml.js
//
// tests-ts/vendor_yaml.test.ts rebuilds into a temporary directory and byte-compares with the committed file, so a
// bump of `yaml` or `esbuild` in bun.lock without a rebuild fails `bun test`.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type * as Esbuild from "esbuild";

/** evalup/ (this file is evalup/tests-ts/tools/build_vendor_yaml.ts). */
export const EVALUP_DIR = resolve(import.meta.dir, "..", "..");
export const VENDORED = join(EVALUP_DIR, "scripts", "vendor", "yaml.js");
/** The repository root, which holds package.json, bun.lock and node_modules: outside evalup/, the plugin directory
 * Claude Code copies into a user's install, so a user's install never gets the dev tools (CONTRIBUTING.md). */
export const REPO_DIR = resolve(EVALUP_DIR, "..");

/** The version bun.lock pins for `name`, read from the lockfile's package line. */
export function lockedVersion(name: string): string {
  const lock = readFileSync(join(REPO_DIR, "bun.lock"), "utf8");
  const marker = `"${name}": ["${name}@`;
  const at = lock.indexOf(marker);
  if (at < 0) throw new Error(`${name} is not in bun.lock`);
  const end = lock.indexOf('"', at + marker.length);
  return lock.slice(at + marker.length, end);
}

/** The version actually installed in node_modules, which must be the locked one. */
function installedVersion(name: string): string {
  const pkg: unknown = JSON.parse(readFileSync(join(REPO_DIR, "node_modules", name, "package.json"), "utf8"));
  if (typeof pkg !== "object" || pkg === null || !("version" in pkg) || typeof pkg.version !== "string") {
    throw new Error(`node_modules/${name}/package.json has no version`);
  }
  return pkg.version;
}

/** The bundle's text: a generated-file header, then the esbuild output. Deterministic for one yaml + esbuild. */
export async function buildVendorYaml(): Promise<string> {
  const yamlVersion = lockedVersion("yaml");
  const esbuildVersion = lockedVersion("esbuild");
  for (const [name, locked] of [["yaml", yamlVersion], ["esbuild", esbuildVersion]] as const) {
    const installed = installedVersion(name);
    if (installed !== locked) {
      throw new Error(`node_modules has ${name} ${installed} but bun.lock pins ${locked}: run bun install --frozen-lockfile`);
    }
  }
  const licence = readFileSync(join(REPO_DIR, "node_modules", "yaml", "LICENSE"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => (line === "" ? "//" : `// ${line}`));
  const banner = [
    `// GENERATED FILE, do not edit. eemeli yaml ${yamlVersion}, bundled by esbuild ${esbuildVersion} from`,
    "// node_modules/yaml/browser/dist/index.js (the package's ESM build), as bun.lock pins both.",
    "// Rebuild from evalup/ with `bun run build:vendor-yaml`; tests-ts/vendor_yaml.test.ts byte-compares it.",
    "// Only scripts/_yaml11.ts imports it (CONTRIBUTING.md).",
    "//",
    "// The package's LICENSE (ISC):",
    "//",
    ...licence,
  ].join("\n");
  // esbuild from REPO_DIR's node_modules, the installation whose version was just checked: a plain import resolves
  // from this file upward and would take a stale evalup/node_modules first, left by a checkout from before the dev
  // tools moved to the repo root (#276).
  const { build } = (await import(Bun.resolveSync("esbuild", REPO_DIR))) as typeof Esbuild;
  const result = await build({
    absWorkingDir: REPO_DIR,
    entryPoints: ["node_modules/yaml/browser/dist/index.js"],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    minify: false,
    legalComments: "inline",
    charset: "utf8",
    banner: { js: banner },
    write: false,
    logLevel: "silent",
  });
  const [file] = result.outputFiles;
  if (file === undefined || result.outputFiles.length !== 1) throw new Error("esbuild wrote no single output file");
  return file.text;
}

if (import.meta.main) {
  writeFileSync(VENDORED, await buildVendorYaml());
  console.log(`wrote ${VENDORED}`);
}
