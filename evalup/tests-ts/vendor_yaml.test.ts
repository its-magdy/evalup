// scripts/vendor/yaml.js is the committed bundle of the `yaml` version bun.lock pins, and nothing else under scripts/
// imports from node_modules at run time: the `.ts` files ship and run as they are, with no node_modules beside them.
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { buildVendorYaml, EVALUP_DIR, VENDORED } from "./tools/build_vendor_yaml.ts";

const SCRIPTS = join(EVALUP_DIR, "scripts");

test("the committed yaml.js is byte-identical to a fresh build from bun.lock's versions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evalup-vendor-yaml-"));
  try {
    const rebuilt = join(dir, "yaml.js");
    writeFileSync(rebuilt, await buildVendorYaml());
    const fresh = readFileSync(rebuilt);
    const committed = readFileSync(VENDORED);
    expect(fresh.length).toBe(committed.length);
    expect(Buffer.compare(fresh, committed)).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

/** Every module specifier in a source text: static and dynamic import, export-from, require. */
function specifiers(text: string): string[] {
  const found: string[] = [];
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?["']([^"']+)["']/g,
    /\bexport\s+(?:type\s+)?(?:\*|\{[^}]*\})(?:\s+as\s+\w+)?\s+from\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
    /\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) found.push(match[1] ?? "");
  }
  return found;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else out.push(path);
  }
  return out;
}

/** Runtime files: .ts, .js, .mjs; a .d.ts is erased and never loaded. */
function runtimeFiles(): string[] {
  return walk(SCRIPTS).filter((p) => /\.(?:ts|js|mjs)$/.test(p) && !p.endsWith(".d.ts"));
}

test("the specifier scan finds every import form it is meant to", () => {
  const text = [
    'import { a } from "node:fs";',
    'import type { B } from "./b.ts";',
    'import "./side.ts";',
    'import * as y from "./vendor/yaml.js";',
    'export * from "zod";',
    'export { c } from "./c.ts";',
    'const d = await import("lodash");',
    'const e = require("left-pad");',
  ].join("\n");
  expect(specifiers(text).sort()).toEqual(
    ["./b.ts", "./c.ts", "./side.ts", "./vendor/yaml.js", "left-pad", "lodash", "node:fs", "zod"].sort(),
  );
});

test("scripts/ imports only node: and bun: builtins, relative .ts files, and the vendored yaml.js", () => {
  const bad: string[] = [];
  for (const path of runtimeFiles()) {
    const rel = relative(SCRIPTS, path);
    const text = readFileSync(path, "utf8");
    if (path === VENDORED) {
      // The bundle is self-contained: no import or require of anything.
      for (const spec of specifiers(text)) bad.push(`${rel}: ${spec}`);
      continue;
    }
    for (const spec of specifiers(text)) {
      if (spec.startsWith("node:") || spec === "bun" || spec.startsWith("bun:")) continue;
      if (spec === "./vendor/yaml.js") {
        if (rel !== "_yaml11.ts") bad.push(`${rel}: ${spec} (only _yaml11.ts may import the vendored yaml)`);
        continue;
      }
      if ((spec.startsWith("./") || spec.startsWith("../")) && spec.endsWith(".ts") && !spec.endsWith(".d.ts")) {
        continue;
      }
      bad.push(`${rel}: ${spec}`);
    }
  }
  expect(bad).toEqual([]);
});
