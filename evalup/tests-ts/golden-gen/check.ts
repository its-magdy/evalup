// The local fuzz: check a golden-format file (any size, any seed) against the stage-0b modules.
//
//   uv run --python 3.11.11 --no-project python tests-ts/golden-gen/gen_pyjson.py --seed 7 --count 100000 \
//     --out /tmp/fuzz-pyjson.jsonl.gz
//   bun tests-ts/golden-gen/check.ts pyjson /tmp/fuzz-pyjson.jsonl.gz
//
// Prints the record count, the CPython that wrote the file, and every mismatch (the first 50); exit 1 on any.
import { checkPyjson } from "./check_pyjson.ts";
import { collect, readGolden } from "./golden.ts";

const CHECKS: Record<string, (rec: Record<string, unknown>) => string[]> = {
  pyjson: checkPyjson,
};

export function main(argv: string[]): number {
  const [kind, path] = argv;
  const check = kind === undefined ? undefined : CHECKS[kind];
  if (check === undefined || path === undefined) {
    process.stderr.write("usage: check.ts pyjson|pynum|pystr FILE\n");
    return 2;
  }
  const { header, records } = readGolden(path);
  const bad = collect(records, check);
  process.stdout.write(
    `${path}: ${records.length} records from ${header.generator} seed ${header.seed} on ` +
      `${header.implementation} ${header.python}: ${bad.length} mismatches\n`,
  );
  for (const line of bad.slice(0, 50)) process.stdout.write(line + "\n");
  return bad.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
