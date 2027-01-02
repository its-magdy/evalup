// Tool-loop and redundancy detector for evalup: a 1:1 port of detect_loops.py; each function here names its Python
// twin.
//
// Three findings in one trajectory: one tool called with the same arguments threshold times or more; one tool called
// with twice that many different argument sets or more (flailing); more calls than the budget. The built-in threshold
// is 3 because two identical calls are one retry, normal after a transient tool error, while three mean the agent saw
// the same result twice and tried the same thing again. 2 is the strict setting.
//
// Where the port differs in form, not in result:
//   - Counter((name, hash)) is a Map keyed by the 12-hex-digit hash and the name, kept in first-seen order as
//     Python's Counter is; load_trajectory guarantees every name is a string.
//
// Where it differs in result, since #308 (no Python twin):
//   - A call whose arguments the trace does not carry (`args` absent or null, or normalize-trace's
//     `{"_unparsed": true}`) has UNKNOWN arguments: it joins no group of identical calls and adds no distinct
//     argument set, and `args_unknown` counts such calls. `{}` is carried and empty: a call with no arguments.
//   - A limit nobody set fails nothing. Without --repeat-threshold the repeat and flailing findings are measured at
//     3 and listed under `report_only`; without --call-budget, the budget at 15. `findings` holds only what a set
//     limit found, so `verdict` is `fail` exactly when `findings` is not empty.
import { createHash } from "node:crypto";

import { ArgumentParser } from "./_argparse.ts";
import { isMain, addVersionFlag, loadTrajectory, requireRange, printStdout } from "./_common.ts";
import { type JsonValue, PyDict, dumps, get, pyDict, pyLess, truthy } from "./_pyjson.ts";
import { utf8Encode } from "./_pystr.ts";

/** The limits a finding is measured against when nobody set one: reported, never failed on (#308). */
export const DEFAULT_REPEAT_THRESHOLD = 3;
export const DEFAULT_CALL_BUDGET = 15;

/** args_hash */
export function argsHash(args: unknown): string {
  return createHash("sha256")
    .update(utf8Encode(dumps(truthy(args) ? args : new PyDict(), { sortKeys: true })))
    .digest("hex")
    .slice(0, 12);
}

/** Are this call's arguments unknown? Absent or null (the trace carries none), or normalize-trace's marker for
 * argument JSON it could not parse. An empty object is an answer: the call had no arguments. */
export function argsUnknown(args: unknown): boolean {
  return args === null || args === undefined || (args instanceof PyDict && truthy(get(args as PyDict<JsonValue>, "_unparsed")));
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Flag tool-call loops and redundancy in a normalized " +
      "trajectory: identical repeats, flailing (many distinct " +
      "arg sets on one tool), and call-budget overrun. Only a limit you " +
      "set fails: with neither flag the verdict is pass and what the built-in " +
      "limits found is listed under report_only. A call whose arguments the " +
      "trace does not carry is counted under args_unknown and is never " +
      "identical to another.",
  });
  addVersionFlag(ap);
  ap.addArgument("trajectory", { help: "evalup normalize-trace output, or {'tool_calls': [...]}" });
  ap.addArgument("--repeat-threshold", {
    type: "int",
    default: null,
    help:
      "identical calls needed to flag a repeat loop; " +
      "flailing triggers at 2x this many distinct arg " +
      "sets. Set: both findings fail. Not set: measured at " +
      `${DEFAULT_REPEAT_THRESHOLD} and reported only`,
  });
  ap.addArgument("--call-budget", {
    type: "int",
    default: null,
    help:
      "total calls above which the budget is exceeded. Set: the finding fails. " +
      `Not set: measured at ${DEFAULT_CALL_BUDGET} and reported only`,
  });
  const a = ap.parseArgs(argv);
  const repeatFlag = a["repeat_threshold"] as number | bigint | null;
  const budgetFlag = a["call_budget"] as number | bigint | null;
  // At --repeat-threshold 0 or 1 every single call is "a repeat loop" and any tool at all is "flailing", so a clean
  // trajectory reports fail.
  if (repeatFlag !== null) {
    requireRange("--repeat-threshold", repeatFlag, { lo: 2, note: " (2 = strict, flag the first retry)" });
  }
  if (budgetFlag !== null) requireRange("--call-budget", budgetFlag, { lo: 1 });
  const repeatThreshold = repeatFlag ?? DEFAULT_REPEAT_THRESHOLD;
  const callBudget = budgetFlag ?? DEFAULT_CALL_BUDGET;

  const calls = loadTrajectory(a["trajectory"] as string);

  // Only calls whose arguments are known can be identical to, or distinct from, one another.
  const exact = new Map<string, { name: string; h: string; n: number }>();
  const byName = new Map<string, number>();
  const distinctArgs = new Map<string, Set<string>>();
  let unknown = 0;
  for (const c of calls) {
    const name = get(c, "name") as string;
    byName.set(name, (byName.get(name) ?? 0) + 1);
    if (argsUnknown(get(c, "args"))) {
      unknown += 1;
      continue;
    }
    const h = argsHash(get(c, "args"));
    const key = `${h}:${name}`;
    const e = exact.get(key);
    if (e === undefined) exact.set(key, { name, h, n: 1 });
    else e.n += 1;
    let s = distinctArgs.get(name);
    if (s === undefined) {
      s = new Set<string>();
      distinctArgs.set(name, s);
    }
    s.add(h);
  }

  // `n >= a.repeat_threshold`, with Python's int comparison (the flag may be a bigint).
  const atLeast = (n: number, bound: number | bigint): boolean => !pyLess(n, bound);
  const doubled = typeof repeatThreshold === "bigint" ? repeatThreshold * 2n : repeatThreshold * 2;

  const identicalRepeats: JsonValue[] = [];
  for (const { name, h, n } of exact.values()) {
    if (atLeast(n, repeatThreshold)) identicalRepeats.push(pyDict<JsonValue>({ tool: name, args_hash: h, count: n }));
  }
  // Flailing is measured in DISTINCT argument sets, not raw call count, so the two findings stay independent: N
  // identical calls are a repeat loop only, and a tool that repeats itself and churns through arguments reports both.
  const heavyTools: JsonValue[] = [];
  for (const [name, hashes] of distinctArgs) {
    if (atLeast(hashes.size, doubled)) {
      heavyTools.push(
        pyDict<JsonValue>({ tool: name, count: byName.get(name) ?? 0, distinct_arg_sets: hashes.size }),
      );
    }
  }

  // A finding fails only against a limit somebody set; against a built-in one it is reported.
  const findings: JsonValue[] = [];
  const reportOnly: JsonValue[] = [];
  const found = (name: string, limitSet: boolean): void => void (limitSet ? findings : reportOnly).push(name);
  if (identicalRepeats.length > 0) found("identical-repeat-loop", repeatFlag !== null);
  if (heavyTools.length > 0) found("possible-flailing", repeatFlag !== null);
  if (pyLess(callBudget, calls.length)) found("call-budget-exceeded", budgetFlag !== null);

  // The two keys below appear only when they say something, so a trajectory with neither has the row it always had.
  const row = pyDict<JsonValue>({
    layer: "loops",
    verdict: findings.length > 0 ? "fail" : "pass",
    total_calls: calls.length,
    findings,
    identical_repeats: identicalRepeats,
    heavy_tools: heavyTools,
  });
  if (reportOnly.length > 0) row.set("report_only", reportOnly);
  if (unknown > 0) row.set("args_unknown", unknown);
  printStdout(dumps(row, { indent: 2 }));
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
