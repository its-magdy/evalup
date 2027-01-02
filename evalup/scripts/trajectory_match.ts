// Trajectory matching for evalup: a 1:1 port of trajectory_match.py; each function here names its Python twin. The
// modes are in skills/generate/references/case-format.md (`tools`) and case-fields.md ("Tool order"). Precision and
// recall come from the list the verdict used (`order` when present, else `subset`; under `any_of` the alternative
// `pr_alternative` names), so they never contradict the mode.
//
// Where the port differs in form, not in result:
//   - A Counter over tool names is a Map<string, number> (every name is an NFC string by then); `Counter(a) |
//     Counter(b)` is the per-name maximum, read only through `need[t]` and `sorted(need)`, so its order is moot.
//   - match() returns a [mode, passed, detail, expected] array, Python's tuple only unpacked.
import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  ORDER_MODES,
  addVersionFlag,
  die,
  loadObject,
  loadTrajectory,
  nfc,
  optionalList,
  optionalMapping,
  requireList,
  printStdout,
} from "./_common.ts";
import { type JsonValue, type PyDict, dumps, get, pyDict, pyEq, pyTypeName, truthy } from "./_pyjson.ts";
import { type PyFloatValue, roundF, trueDiv } from "./_pynum.ts";
import { pyRepr, sortedStrs } from "./_pystr.ts";

type Counter = Map<string, number>;

function counter(xs: readonly string[]): Counter {
  const c: Counter = new Map();
  for (const x of xs) c.set(x, (c.get(x) ?? 0) + 1);
  return c;
}

function count(c: Counter, k: string): number {
  return c.get(k) ?? 0;
}

/** Counter == Counter: the same positive count for every key. */
function counterEq(a: Counter, b: Counter): boolean {
  if (a.size !== b.size) return false;
  for (const [k, n] of a) if (b.get(k) !== n) return false;
  return true;
}

/** is_subsequence */
function isSubsequence(needle: readonly string[], haystack: readonly string[]): boolean {
  let i = 0;
  for (const item of needle) {
    while (i < haystack.length && haystack[i] !== item) i++;
    if (i >= haystack.length) return false;
    i++;
  }
  return true;
}

/** asserted_list: a tool-list key the author WROTE, so it must actually assert something. */
function assertedList(field: string, value: unknown): string[] {
  const entries = requireList(field, value, { item: "tool name" }) as string[];
  if (entries.length === 0) {
    die(
      `${field} is present but empty; an empty list asserts nothing and ` +
        "passes every trajectory — remove the key instead",
    );
  }
  return entries.map((e) => nfc(e));
}

/** any_of_alternatives: expect.tools.any_of as a list of non-empty tool-name lists. */
function anyOfAlternatives(value: unknown): string[][] {
  const alternatives = requireList("expect.tools.any_of", value, { item: "alternative", ofStrings: false });
  if (alternatives.length === 0) {
    die("expect.tools.any_of is present but empty; it asserts nothing — " + "remove the key instead");
  }
  const out: string[][] = [];
  alternatives.forEach((alt, i) => {
    if (!Array.isArray(alt)) {
      die(
        `expect.tools.any_of[${i}] must be a list of tool names ` +
          "(any_of is a list of lists, e.g. [[a], [b]]), got " +
          `${pyTypeName(alt)}`,
      );
    }
    out.push(assertedList(`expect.tools.any_of[${i}]`, alt));
  });
  return out;
}

type Matched = [mode: string, passed: boolean, detail: JsonValue, expected: string[]];

/** The missing calls of `need` against `obs`, in sorted tool order, one entry per missing call. */
function missingOf(need: Counter, obs: Counter): string[] {
  const missing: string[] = [];
  for (const t of sortedStrs(need.keys())) {
    for (let k = 0; k < Math.max(0, count(need, t) - count(obs, t)); k++) missing.push(t);
  }
  return missing;
}

/** match_any_of: alternatives ANDed with `subset`. */
function matchAnyOf(observedNames: string[], expectTools: PyDict<JsonValue>): Matched {
  if (expectTools.has("order")) {
    die(
      "expect.tools.any_of cannot be combined with expect.tools.order: " +
        "an order assertion fixes one sequence and any_of names several; " +
        "write one or the other",
    );
  }
  const alternatives = anyOfAlternatives(expectTools.get("any_of"));
  const subset = expectTools.has("subset") ? assertedList("expect.tools.subset", expectTools.get("subset")) : [];
  const obs = counter(observedNames);
  const scored: [number, string[], string[]][] = [];
  alternatives.forEach((alt, i) => {
    const need = counter(subset);
    for (const [t, n] of counter(alt)) need.set(t, Math.max(count(need, t), n));
    // In first-appearance order, subset first: a stable, readable list.
    const expected: string[] = [];
    for (const t of [...subset, ...alt]) {
      if (expected.filter((x) => x === t).length < count(need, t)) expected.push(t);
    }
    scored.push([i, expected, missingOf(need, obs)]);
  });
  const met = scored.filter((s) => s[2].length === 0);
  // The first alternative met; when none is, the one missing the fewest calls (first on a tie).
  let chosen: [number, string[], string[]];
  if (met.length > 0) {
    chosen = met[0] as [number, string[], string[]];
  } else {
    chosen = scored[0] as [number, string[], string[]];
    for (const s of scored) {
      if (s[2].length < chosen[2].length || (s[2].length === chosen[2].length && s[0] < chosen[0])) chosen = s;
    }
  }
  const [index, expected, missing] = chosen;
  const detail = pyDict<JsonValue>({
    any_of: alternatives,
    matched: met.length > 0 ? index : null,
    scored_against: index,
    expected,
    missing,
    observed: observedNames,
  });
  if (subset.length > 0) detail.set("expected_subset", subset);
  return ["any_of", met.length > 0, detail, expected];
}

/** match: returns (mode, passed, detail, expected_used). */
function match(observedNames: string[], expectTools: PyDict<JsonValue>): Matched {
  if (!truthy(expectTools)) return ["none", true, "no tool expectations", []];
  // An addition at the edge: a case without the key takes the code below unchanged.
  if (expectTools.has("any_of")) return matchAnyOf(observedNames, expectTools);

  if (expectTools.has("order")) {
    const expected = assertedList("expect.tools.order", expectTools.get("order"));
    const mode = get(expectTools, "order_mode", "in_order");
    // A typo must never silently degrade to in_order.
    if (!ORDER_MODES.some((m) => pyEq(m, mode))) {
      die(`unknown order_mode ${pyRepr(mode)}; expected one of ` + `${ORDER_MODES.join(", ")}`);
    }
    let passed: boolean;
    if (mode === "exact") {
      passed = observedNames.length === expected.length && observedNames.every((x, i) => x === expected[i]);
    } else if (mode === "any_order") {
      passed = counterEq(counter(observedNames), counter(expected));
    } else {
      // in_order
      passed = isSubsequence(expected, observedNames);
    }
    const detail = pyDict<JsonValue>({ expected, observed: observedNames });
    if (expectTools.has("subset")) {
      detail.set("warning", "both 'order' and 'subset' present; " + "'order' takes precedence, 'subset' ignored");
    }
    return [mode as string, passed, detail, expected];
  }

  if (expectTools.has("subset")) {
    const expected = assertedList("expect.tools.subset", expectTools.get("subset"));
    const missing = missingOf(counter(expected), counter(observedNames));
    return [
      "subset",
      missing.length === 0,
      pyDict<JsonValue>({ expected_subset: expected, missing, observed: observedNames }),
      expected,
    ];
  }

  return ["none", true, "no order/subset key", []];
}

/** precision_recall */
function precisionRecall(
  observedNames: string[],
  expectedNames: string[],
): [PyFloatValue | null, PyFloatValue | null] {
  if (expectedNames.length === 0) return [null, null];
  const obs = counter(observedNames);
  const exp = counter(expectedNames);
  let tp = 0;
  for (const [t, n] of exp) tp += Math.min(count(obs, t), n);
  // No observed calls -> precision is undefined, not 0.
  const precision = obs.size > 0 ? roundF(trueDiv(tp, observedNames.length), 4) : null;
  const recall = roundF(trueDiv(tp, expectedNames.length), 4);
  return [precision, recall];
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description: "Match an observed tool-call trajectory against a case's " + "'expect' object (see case-format.md).",
  });
  addVersionFlag(ap);
  ap.addArgument("trajectory", { help: "trajectory JSON ({'tool_calls': [...]})" });
  ap.addArgument("expect", { help: "case 'expect' object JSON" });
  ap.addArgument("--fail-on-errored-calls", {
    action: "store_true",
    help:
      "fail the case when any observed tool call reported " +
      "an error (default: report them, do not fail — " +
      "whether a failed tool means a failed CASE is a " +
      "case-format decision, and flipping it silently " +
      "would re-score every existing dataset)",
  });
  const a = ap.parseArgs(argv);
  const failOnErrored = a["fail_on_errored_calls"] as boolean;
  const calls = loadTrajectory(a["trajectory"] as string);
  // Normalized once, here; errored_calls keeps the raw name on purpose.
  const observed = calls.map((c) => nfc(get(c, "name")) as string);
  const errored: JsonValue[] = [];
  calls.forEach((c, i) => {
    if (get(c, "error") !== null) {
      errored.push(pyDict<JsonValue>({ index: i, tool: get(c, "name"), error: get(c, "error") }));
    }
  });
  // The CONTAINER, before optional_list validates what is inside it.
  const expectTools = optionalMapping("expect.tools", get(loadObject(a["expect"] as string), "tools"));

  const [mode, matched, detail, expectedFlat] = match(observed, expectTools);
  let passed = matched;

  const forbidden = new Set(
    optionalList("expect.tools.forbidden", get(expectTools, "forbidden"), { item: "tool name" }).map(
      (t) => nfc(t) as string,
    ),
  );
  const violations = observed.filter((t) => forbidden.has(t));
  if (violations.length > 0) passed = false;
  if (errored.length > 0 && failOnErrored) passed = false;

  const [precision, recall] = precisionRecall(observed, expectedFlat);

  const out = pyDict<JsonValue>({
    layer: "trajectory",
    mode,
    verdict: passed ? "pass" : "fail",
    forbidden_violations: violations,
    errored_calls: errored,
    precision,
    recall,
    detail,
  });
  if (mode === "any_of") out.set("pr_alternative", get(detail as PyDict<JsonValue>, "scored_against"));
  if (errored.length > 0 && !failOnErrored) {
    out.set(
      "warning",
      `${errored.length} observed tool call(s) reported an ` +
        "error; this layer scores which tools were CALLED, " +
        "not whether they succeeded — pass " +
        "--fail-on-errored-calls to gate on it",
    );
  }
  printStdout(dumps(out, { indent: 2 }));
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
