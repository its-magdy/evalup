// scripts/_difflib.ts against CPython 3.11's difflib: the committed golden (tests-ts/golden-gen/gen_difflib.py),
// zero differences.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { SequenceMatcher, unifiedDiff } from "../scripts/_difflib.ts";
import { collect, readGolden, show } from "./golden-gen/golden.ts";

const GOLDEN = join(import.meta.dir, "golden", "difflib.jsonl.gz");

function check(rec: Record<string, unknown>): string[] {
  const a = rec["a"] as string[];
  const b = rec["b"] as string[];
  const n = rec["n"] as number;
  const got: Record<string, unknown> = {
    opcodes: new SequenceMatcher(a, b).getOpcodes(),
    opcodes_nojunk: new SequenceMatcher(a, b, false).getOpcodes(),
    grouped: new SequenceMatcher(a, b).getGroupedOpcodes(n),
    unified: unifiedDiff(a, b, "a/f", "b/f", "", "", n),
  };
  const bad: string[] = [];
  for (const key of ["opcodes", "opcodes_nojunk", "grouped", "unified"]) {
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
  });

  test("every record matches CPython", () => {
    const bad = collect(records, check);
    expect(bad.slice(0, 5)).toEqual([]);
  });

  test("the autojunk path is exercised", () => {
    expect(records.some((r) => (r["b"] as string[]).length >= 200 && show(r["opcodes"]) !== show(r["opcodes_nojunk"]))).toBe(true);
  });
});
