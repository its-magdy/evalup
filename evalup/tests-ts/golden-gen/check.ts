// The local fuzz: check a golden-format file (any size, any seed) against the stage-0b modules.
//
//   uv run --python 3.11.11 --no-project python tests-ts/golden-gen/gen_pyjson.py --seed 7 --count 100000 \
//     --out /tmp/fuzz-pyjson.jsonl.gz
//   bun tests-ts/golden-gen/check.ts pyjson /tmp/fuzz-pyjson.jsonl.gz
//
// Prints the record count, the CPython that wrote the file, and every mismatch (the first 50); exit 1 on any.
import { checkPyjson } from "./check_pyjson.ts";
import { checkPynum } from "./check_pynum.ts";
import { checkPystr } from "./check_pystr.ts";
import { collect, readGolden } from "./golden.ts";

const CHECKS: Record<string, (rec: Record<string, unknown>) => string[]> = {
  pyjson: checkPyjson,
  pynum: checkPynum,
  pystr: checkPystr,
};

export function main(argv: string[]): number {
  const [kind, path] = argv;
  const check = kind === undefined ? undefined : CHECKS[kind];
  if (check === undefined || path === undefined) {
    process.stderr.write("usage: check.ts pyjson|pynum|pystr FILE\n");
    return 2;
  }
  const { header, records } = readGolden(path);
  const all = collect(records, check);
  const platformBound = all.filter((line) => line.startsWith("PLATFORM"));
  const bad = all.filter((line) => !line.startsWith("PLATFORM"));
  process.stdout.write(
    `${path}: ${records.length} records from ${header.generator} seed ${header.seed} on ` +
      `${header.implementation} ${header.python} (${header.machine}): ${bad.length} mismatches, ` +
      `${platformBound.length} platform-bound differences (golden from another platform)\n`,
  );
  const show = Number(process.env["CHECK_SHOW"] ?? 50);
  for (const line of [...bad.slice(0, show), ...platformBound.slice(0, 5)]) process.stdout.write(line + "\n");
  return bad.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
