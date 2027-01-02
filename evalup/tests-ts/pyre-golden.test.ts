// scripts/_pyre.ts against CPython 3.11's `re`, on the committed golden files: zero differences.
//
// The files are written by tests-ts/golden-gen/gen_pyre_fuzz.py (the commands are in its docstring) and are a
// subset: the full run of docs/ts-port-handoff.md stage 0c is >= 200k random triples through
// `bun tests-ts/pyre_fuzz.ts`. To regenerate, from evalup/:
//
//   uv run --python 3.11 --no-project python tests-ts/golden-gen/gen_pyre_fuzz.py random --seed 1 \
//       --count 13000 --out tests-ts/golden/pyre-random.jsonl.gz
//   uv run --python 3.11 --no-project python tests-ts/golden-gen/gen_pyre_fuzz.py targeted --seed 7 \
//       --out tests-ts/golden/pyre-targeted.jsonl.gz
//   uv run --python 3.11 --no-project python tests-ts/golden-gen/gen_pyre_fuzz.py corpus --seed 1 \
//       --out tests-ts/golden/pyre-corpus.jsonl.gz
//   uv run --python 3.11 --no-project python tests-ts/golden-gen/gen_pyre_fuzz.py tables \
//       --out tests-ts/golden/pyre-tables.jsonl.gz
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { CPYTHON_VERSION, UNICODE_VERSION } from "../scripts/_pyre_tables.ts";
import { checkFile, type Tally } from "./pyre_golden.ts";

const GOLDEN = join(import.meta.dir, "golden");

// file, the fewest records it may hold (a truncated or emptied file must not pass)
const FILES: [string, number][] = [
  ["pyre-random.jsonl.gz", 12500],
  ["pyre-corpus.jsonl.gz", 3000],
  ["pyre-tables.jsonl.gz", 2900],
  ["pyre-targeted.jsonl.gz", 1300],
];

for (const [name, atLeast] of FILES) {
  test(
    `${name}: zero differences from CPython`,
    () => {
      const path = join(GOLDEN, name);
      const first = new TextDecoder().decode(Bun.gunzipSync(readFileSync(path))).split("\n", 1)[0] ?? "";
      const meta = (JSON.parse(first) as { meta: { python: string; unicode: string } }).meta;
      // the oracle is CPython 3.11, and the engine's tables must come from the same Unicode
      expect(meta.python.startsWith("3.11.")).toBe(true);
      expect(meta.unicode).toBe(UNICODE_VERSION);
      expect(CPYTHON_VERSION.startsWith("3.11.")).toBe(true);
      const tally: Tally = { records: 0, refused: 0, differences: [] };
      checkFile(path, tally);
      expect(tally.differences.filter((d) => d !== "")).toEqual([]);
      expect(tally.differences.length).toBe(0);
      expect(tally.records).toBeGreaterThanOrEqual(atLeast);
      // a refusal is only ever one of the named constructs; a handful per thousand in the random file
      expect(tally.refused).toBeLessThan(tally.records / 20);
    },
    600_000,
  );
}
