// Tool-loop and redundancy detector for evalup: a 1:1 port of detect_loops.py (docs/ts-port-handoff.md, stage 2b).
// The Python module's docstring is the documentation (and its --help text); each function here names its Python
// twin.
//
// Where the port differs in form, not in result:
//   - Counter((name, hash)) is a Map keyed by the 12-hex-digit hash and the name, kept in first-seen order as
//     Python's Counter is; load_trajectory guarantees every name is a string.
import { createHash } from "node:crypto";

import { ArgumentParser } from "./_argparse.ts";
import { isMain, addVersionFlag, loadTrajectory, requireRange, printStdout } from "./_common.ts";
import { type JsonValue, PyDict, dumps, get, pyDict, pyLess, truthy } from "./_pyjson.ts";
import { utf8Encode } from "./_pystr.ts";

/** args_hash */
export function argsHash(args: unknown): string {
  return createHash("sha256")
    .update(utf8Encode(dumps(truthy(args) ? args : new PyDict(), { sortKeys: true })))
    .digest("hex")
    .slice(0, 12);
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Flag tool-call loops and redundancy in a normalized " +
      "trajectory: identical repeats, flailing (many distinct " +
      "arg sets on one tool), and call-budget overrun.",
  });
  addVersionFlag(ap);
  ap.addArgument("trajectory", { help: "evalup normalize-trace output, or {'tool_calls': [...]}" });
  ap.addArgument("--repeat-threshold", {
    type: "int",
    default: 3,
    help:
      "identical calls needed to flag a repeat loop; " +
      "flailing triggers at 2x this many distinct arg " +
      "sets (default: 3)",
  });
  ap.addArgument("--call-budget", {
    type: "int",
    default: 15,
    help: "total calls above which the budget is exceeded " + "(default: 15)",
  });
  const a = ap.parseArgs(argv);
  const repeatThreshold = a["repeat_threshold"] as number | bigint;
  const callBudget = a["call_budget"] as number | bigint;
  // At --repeat-threshold 0 or 1 every single call is "a repeat loop" and any tool at all is "flailing", so a clean
  // trajectory reports fail.
  requireRange("--repeat-threshold", repeatThreshold, { lo: 2, note: " (2 = strict, flag the first retry)" });
  requireRange("--call-budget", callBudget, { lo: 1 });

  const calls = loadTrajectory(a["trajectory"] as string);

  const exact = new Map<string, { name: string; h: string; n: number }>();
  const byName = new Map<string, number>();
  const distinctArgs = new Map<string, Set<string>>();
  for (const c of calls) {
    const name = get(c, "name") as string;
    const h = argsHash(get(c, "args"));
    const key = `${h}:${name}`;
    const e = exact.get(key);
    if (e === undefined) exact.set(key, { name, h, n: 1 });
    else e.n += 1;
    byName.set(name, (byName.get(name) ?? 0) + 1);
  }
  for (const c of calls) {
    const name = get(c, "name") as string;
    let s = distinctArgs.get(name);
    if (s === undefined) {
      s = new Set<string>();
      distinctArgs.set(name, s);
    }
    s.add(argsHash(get(c, "args")));
  }

  // `n >= a.repeat_threshold`, with Python's int comparison (the flag may be a bigint).
  const atLeast = (n: number, bound: number | bigint): boolean => !pyLess(n, bound);
  const doubled = typeof repeatThreshold === "bigint" ? repeatThreshold * 2n : repeatThreshold * 2;

  const identicalRepeats: JsonValue[] = [];
  for (const { name, h, n } of exact.values()) {
    if (atLeast(n, repeatThreshold)) identicalRepeats.push(pyDict<JsonValue>({ tool: name, args_hash: h, count: n }));
  }
  // Flailing is measured in DISTINCT argument sets, not raw call count, so the two findings stay independent (see
  // detect_loops.py).
  const heavyTools: JsonValue[] = [];
  for (const [name, hashes] of distinctArgs) {
    if (atLeast(hashes.size, doubled)) {
      heavyTools.push(
        pyDict<JsonValue>({ tool: name, count: byName.get(name) ?? 0, distinct_arg_sets: hashes.size }),
      );
    }
  }

  const findings: JsonValue[] = [];
  if (identicalRepeats.length > 0) findings.push("identical-repeat-loop");
  if (heavyTools.length > 0) findings.push("possible-flailing");
  if (pyLess(callBudget, calls.length)) findings.push("call-budget-exceeded");

  printStdout(
    dumps(
      pyDict<JsonValue>({
        layer: "loops",
        verdict: findings.length > 0 ? "fail" : "pass",
        total_calls: calls.length,
        findings,
        identical_repeats: identicalRepeats,
        heavy_tools: heavyTools,
      }),
      { indent: 2 },
    ),
  );
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
