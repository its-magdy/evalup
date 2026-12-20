// The dev tools' package.json and bun.lock live at the repository root, not in evalup/. Claude Code runs a
// dependency install in an installed plugin's copy when the plugin root holds a package.json and a supported
// lockfile (code.claude.com/docs/en/plugins/loading, "Node.js package dependencies"), and it copies only the plugin
// directory. With them in evalup/, a user's install got ~91 MB of typescript, oxlint and esbuild (measured
// 2026-12-20, Claude Code 2.1.352). The CLIs import nothing from node_modules at run time (vendor_yaml.test.ts).
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const EVALUP_DIR = resolve(import.meta.dir, "..");
const REPO_DIR = resolve(EVALUP_DIR, "..");

test("the plugin directory has no package.json or lockfile, so an install gets no node_modules", () => {
  // package.json alone triggers nothing, but it is the half that names the dependencies: keep both out.
  for (const name of ["package.json", "bun.lock", "bun.lockb", "npm-shrinkwrap.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"]) {
    expect({ name, present: existsSync(join(EVALUP_DIR, name)) }).toEqual({ name, present: false });
  }
  expect(existsSync(join(REPO_DIR, "package.json"))).toBe(true);
  expect(existsSync(join(REPO_DIR, "bun.lock"))).toBe(true);
});

test("no stale evalup/node_modules shadows the root one", () => {
  // A checkout from before #276 keeps its ignored evalup/node_modules through `bun install`, which now fills the
  // root's. Node resolution walks up from evalup/, so tsc, oxlint and imports would take the old one first.
  const stale = join(EVALUP_DIR, "node_modules");
  expect({ stale, present: existsSync(stale), fix: "rm -rf evalup/node_modules, then bun install --frozen-lockfile" })
    .toEqual({ stale, present: false, fix: "rm -rf evalup/node_modules, then bun install --frozen-lockfile" });
});

function bunfig(path: string): Record<string, unknown> {
  return Bun.TOML.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

test("the root bunfig.toml's [install] and [run] equal evalup/bunfig.toml's", () => {
  const root = bunfig(join(REPO_DIR, "bunfig.toml"));
  const plugin = bunfig(join(EVALUP_DIR, "bunfig.toml"));
  expect(root["install"]).toEqual(plugin["install"]);
  expect(root["run"]).toEqual(plugin["run"]);
  expect(Object.keys(root).sort()).toEqual(["install", "run"]);
});
