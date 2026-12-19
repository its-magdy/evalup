// Every file that declares tests is one `bun test` collects (Sol's review of #255): a test file renamed or moved to a
// name Bun does not pick up is silently never run, and CI stays green without it. Bun collects *.test.ts, *_test.ts,
// *.spec.ts and *_spec.ts under bunfig.toml's root (tests-ts/); a helper may import `expect` from bun:test, but only a
// collected file may call describe, test or it.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = import.meta.dir;
const COLLECTED = /(\.test|_test|\.spec|_spec)\.(ts|tsx|js|jsx|mjs|cjs)$/;
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
// A declaration at the start of a line: describe(, test(, it(, and their .skip/.only/.each/.if forms.
const DECLARES = /^\s*(describe|test|it)(\.\w+)*\s*\(/m;

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "golden") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(path));
    else if (SOURCE.test(entry.name)) out.push(path);
  }
  return out;
}

describe("test files", () => {
  test("a file that declares tests has a name bun test collects", () => {
    const missed = sources(ROOT)
      .filter((path) => !COLLECTED.test(path) && DECLARES.test(readFileSync(path, "utf8")))
      .map((path) => relative(ROOT, path));
    expect(missed).toEqual([]);
  });

  test("the check sees a declaration in a misnamed file", () => {
    expect(DECLARES.test('import { test } from "bun:test";\ntest("x", () => {});\n')).toBe(true);
    expect(DECLARES.test("  describe.skip(\"y\", () => {});")).toBe(true);
    expect(DECLARES.test('const t = "test(";\nexpect(1).toBe(1);')).toBe(false);
    expect(COLLECTED.test("a.test.ts") && COLLECTED.test("b_spec.js") && !COLLECTED.test("c.ts")).toBe(true);
  });
});
