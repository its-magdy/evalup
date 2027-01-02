// Compare scripts/_pyre.ts with CPython on golden files written by tests-ts/golden-gen/gen_pyre_fuzz.py:
//
//     bun tests-ts/pyre_fuzz.ts /tmp/pyre-fuzz-1.jsonl.gz [more files...]
//
// Prints one summary line per file and the first differences; exits 1 on any difference. This is the local run, for
// 200k random triples or more with none different; `bun test` runs the committed subset.
import { checkFile, type Tally } from "./pyre_golden.ts";

function main(argv: string[]): number {
  if (argv.length === 0) {
    console.error("usage: bun tests-ts/pyre_fuzz.ts <golden.jsonl[.gz]>...");
    return 2;
  }
  const total: Tally = { records: 0, refused: 0, differences: [] };
  for (const path of argv) {
    const tally: Tally = { records: 0, refused: 0, differences: [] };
    const started = performance.now();
    checkFile(path, tally);
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    console.log(
      `${path}: ${tally.records} records, ${tally.refused} refused by name, ` +
        `${tally.differences.length} differences (${seconds}s)`,
    );
    for (const difference of tally.differences.slice(0, 12)) if (difference) console.log(`  ${difference}`);
    total.records += tally.records;
    total.refused += tally.refused;
    total.differences.push(...tally.differences);
  }
  console.log(
    `TOTAL: ${total.records} records, ${total.refused} refused by name, ${total.differences.length} differences`,
  );
  return total.differences.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
