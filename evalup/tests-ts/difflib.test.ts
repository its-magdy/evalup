// scripts/_difflib.ts against CPython 3.11's difflib: the committed golden (tests-ts/golden-gen/gen_difflib.py),
// zero differences.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { SequenceMatcher, closeMatch, unifiedDiff } from "../scripts/_difflib.ts";
import { collect, readGolden, show } from "./golden-gen/golden.ts";

const GOLDEN = join(import.meta.dir, "golden", "difflib.jsonl.gz");

function check(rec: Record<string, unknown>): string[] {
  const a = rec["a"] as string[];
  const b = rec["b"] as string[];
  const n = rec["n"] as number;
  const got: Record<string, unknown> = {
    opcodes: new SequenceMatcher(a, b).getOpcodes(),
    opcodes_nojunk: new SequenceMatcher(a, b, false).getOpcodes(),
  };
  // _difflib always gives 3 lines of context
  if (n === 3) {
    got["grouped"] = new SequenceMatcher(a, b).getGroupedOpcodes();
    got["unified"] = unifiedDiff(a, b, "a/f", "b/f");
  }
  const bad: string[] = [];
  for (const key of Object.keys(got)) {
    if (show(got[key]) !== show(rec[key])) bad.push(`${key} a=${show(a)} b=${show(b)} n=${n}: ${show(got[key])}`);
  }
  return bad;
}

describe("golden", () => {
  const { header, records } = readGolden(GOLDEN);

  test("was written by CPython 3.11", () => {
    expect(header.implementation).toBe("CPython");
    expect(header.python.startsWith("3.11.")).toBe(true);
    expect(records.length).toBe(3000);
    expect(records.filter((r) => r["n"] === 3).length).toBe(724);
  });

  test("every record matches CPython", () => {
    const bad = collect(records, check);
    expect(bad.slice(0, 5)).toEqual([]);
  });

  test("the autojunk path is exercised", () => {
    expect(records.some((r) => (r["b"] as string[]).length >= 200 && show(r["opcodes"]) !== show(r["opcodes_nojunk"]))).toBe(true);
  });
});

describe("difflib", () => {
  test("unified_diff, with the 'No newline' line left to the caller", () => {
    expect(unifiedDiff(["a\n", "b\n", "c"], ["a\n", "c"], "a/x", "b/x")).toEqual([
      "--- a/x\n", "+++ b/x\n", "@@ -1,3 +1,2 @@\n", " a\n", "-b\n", " c",
    ]);
  });

  test("SequenceMatcher opcodes and get_close_matches", () => {
    const sm = new SequenceMatcher("the cat sat".split(" "), "the dog sat down".split(" "), false);
    expect(sm.getOpcodes()).toEqual([
      ["equal", 0, 1, 0, 1], ["replace", 1, 2, 1, 2], ["equal", 2, 3, 2, 3], ["insert", 3, 3, 3, 4],
    ]);
    expect(closeMatch("harnes", ["harness_version", "model", "git_sha"])).toBeNull();
    expect(closeMatch("modle", ["model", "mode", "git_sha"])).toBe("mode");
  });
});
