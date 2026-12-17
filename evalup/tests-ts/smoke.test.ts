// Stage 0a's placeholder: it gives tsc, oxlint and `bun test` one real file, and holds the Bun floor. It imports
// nothing from scripts/. Delete it once a ported module's own bun:test file lands here.
import { expect, test } from "bun:test";

// The floor in package.json "engines" and, at cutover, hooks/check-bun.sh.
const FLOOR = [1, 4, 3] as const;

function atLeast(version: string, floor: readonly [number, number, number]): boolean {
  const parts = (version.split(/[-+]/)[0] ?? "").split(".").map((part) => Number(part));
  for (const [index, want] of floor.entries()) {
    const have = parts[index] ?? 0;
    if (Number.isNaN(have)) return false;
    if (have !== want) return have > want;
  }
  return true;
}

test("the running Bun is at or above the floor", () => {
  expect(atLeast(Bun.version, FLOOR)).toBe(true);
});

test("the floor comparison is numeric, not lexical", () => {
  expect(atLeast("1.4.3", FLOOR)).toBe(true);
  expect(atLeast("1.4.2", FLOOR)).toBe(false);
  expect(atLeast("1.10.0", FLOOR)).toBe(true);
  expect(atLeast("1.4.1", FLOOR)).toBe(false);
  expect(atLeast("0.9.9", FLOOR)).toBe(false);
  expect(atLeast("2.0.0-canary.1", FLOOR)).toBe(true);
});
