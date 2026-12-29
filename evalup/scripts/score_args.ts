// Argument-correctness scorer for evalup: a 1:1 port of score_args.py (docs/ts-port-handoff.md, stage 2b). The
// Python module's docstring is the documentation (and its --help text); each function here names its Python twin.
//
// Where the port differs in form, not in result:
//   - check_call's (status, reason) pair and score_tool's (index, rows) pairs are arrays, Python's tuples only
//     unpacked; prefix[i] is a [captured_count, prior_errors] pair.
import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  CALL_SCOPES,
  addVersionFlag,
  die,
  foundIn,
  loadObject,
  loadTrajectory,
  nfc,
  optionalMapping,
  stringify,
  printStdout,
} from "./_common.ts";
import { sameJson } from "./_match.ts";
import {
  type JsonValue, PyDict, dumps, get, isBool, isDict, isList, isNumber, isStr, loads, pyDict, pyEq, truthy,
} from "./_pyjson.ts";
import { type Pattern, compile, escape } from "./_pyre.ts";
import { casefold, cpLen, cpSlice, pyRepr, pyStr, strip } from "./_pystr.ts";

const CALLS_KEY = "calls";

type Status = string;
type Checked = [status: Status, reason: string | null];
type Row = [arg: string, expectation: JsonValue, status: Status, reason: string | null];

/** Whether a string is `true` or `false` in any case: JSON writes "true", Python "True". */
function isTextOfBool(text: JsonValue, value: JsonValue): boolean {
  return isStr(text) && isBool(value) && casefold(text) === (value ? "true" : "false");
}

/** value_matches: the literal-expectation comparison, by value or by text, both sides NFC-normalized. A boolean equals
 * its own text and never a number (#309). */
function valueMatches(observed: JsonValue, expected: JsonValue): boolean {
  if (sameJson(observed, expected) || isTextOfBool(observed, expected) || isTextOfBool(expected, observed)) return true;
  if (nfc(pyStr(observed)) === nfc(pyStr(expected))) return true;
  // "1500.00" for an unquoted 1500. Not the other way round: a quoted expectation ("1.10") is text.
  return isNumber(expected) && isStr(observed) && PLAIN_NUMBER.fullmatch(observed) !== null &&
    trimZeros(observed) === shortestNumber(expected);
}

// A number written out in full, without the leading zeros of a code.
const PLAIN_NUMBER: Pattern = compile(String.raw`-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?`);
const TRAILING_ZEROS: Pattern = compile(String.raw`\.0+\Z|(?<=[1-9])0+\Z`);

function trimZeros(text: string): string {
  return text.includes(".") ? TRAILING_ZEROS.sub("", text) : text;
}

/** `value` without the zeros that change nothing, when it is a number, or a string holding a whole one; else null. */
function shortestNumber(value: JsonValue): string | null {
  if (!isNumber(value) && !isStr(value)) return null;
  const text = pyStr(value);
  if (!PLAIN_NUMBER.fullmatch(text)) return null;
  return isStr(value) && text.includes(".") ? null : trimZeros(text);
}

/** Whether `value`, a mapping or a list, is somewhere in a tool result: in any key order, and in JSON held as text (an
 * MCP result carries its JSON in a string). */
function holdsJson(result: JsonValue, value: JsonValue): boolean {
  if (sameJson(result, value)) return true;
  if (isList(result)) return result.some((x) => holdsJson(x, value));
  if (isDict(result)) return [...result.values()].some((x) => holdsJson(x, value));
  if (!isStr(result) || !["[", "{"].includes(cpSlice(strip(result), 0, 1))) return false;
  try {
    const parsed = loads(result);
    return !isStr(parsed) && holdsJson(parsed, value);
  } catch {
    return false; // text that only starts like JSON, or is nested past the reader's limit
  }
}

// A number of digits and separators, and one written with a comma before each three digits. "8,12,375,9" is a list:
// its commas do not all fall on a three.
const NUMERIC: Pattern = compile(String.raw`-?[0-9][0-9.,]*`);
const GROUPED: Pattern = compile(String.raw`(?<![0-9])(?<![0-9],)[1-9][0-9]{0,2}(?:,[0-9]{3})+(?![0-9]|,[0-9])`);

/** Whether `token` is in `text`. `numeric`: not as a piece of a number written with thousands. */
function tokenIn(token: Pattern, numeric: boolean, text: string): boolean {
  let inside: Uint8Array | null = null; // 1 at each place strictly within a grouped number
  for (const m of token.finditer(text)) {
    if (!numeric) return true;
    if (inside === null) {
      inside = new Uint8Array(text.length + 1);
      for (const g of GROUPED.finditer(text)) inside.fill(1, g.start() + 1, g.end());
    }
    if (!inside[m.start()] && !inside[m.end()]) return true;
  }
  return false;
}

/** JSON that a result holds as text (an MCP result does), written out again as a result is, with ", " between
 * values. */
function jsonHeldAsText(result: JsonValue, out: string[] = []): string[] {
  if (isList(result)) for (const x of result) jsonHeldAsText(x, out);
  else if (isDict(result)) for (const x of result.values()) jsonHeldAsText(x, out);
  else if (isStr(result) && ["[", "{"].includes(cpSlice(strip(result), 0, 1))) {
    try {
      const parsed = loads(result);
      if (!isStr(parsed)) {
        out.push(stringify(parsed));
        jsonHeldAsText(parsed, out);
      }
    } catch {
      // text that only starts like JSON, or is nested past the reader's limit
    }
  }
  return out;
}

/** Whether a value written `needle`, matched by the pattern `core`, is in a prior result as a whole token. As found_in
 * (_common.ts) reads it, but for two things #309 found wrong for an argument's source: a value that ends a sentence
 * ("The total is 1500.") is found, and a number is not found as a piece of one written with thousands ("500" in
 * "1,500", "150" in "150,000"). found_in itself is the authorization check's too and stays as it is. */
function sourcedIn(core: string, needle: string, results: readonly string[], values: readonly JsonValue[]): boolean {
  const token = compile(String.raw`(?<![\w.\-])(?:${core})(?![\w\-])(?!\.\w)`);
  const numeric = NUMERIC.fullmatch(needle) !== null;
  const within = (texts: readonly string[]): boolean => texts.some((t) => tokenIn(token, numeric, nfc(t)));
  if (within(results)) return true;
  // "[101,102,103]" in JSON held as text is three values, not a hundred million: where only the thousands reading
  // hides a value found until now, the JSON is read as JSON.
  return numeric && foundIn(needle, results) && within(values.flatMap((v) => jsonHeldAsText(v)));
}

/** check_call: `prior_count` is how many captured results precede this call and `prior_errors` how many earlier
 * calls errored. */
function checkCall(
  idx: number,
  call: PyDict<JsonValue>,
  argName: string,
  expectation: JsonValue,
  results: readonly string[],
  values: readonly JsonValue[],
  priorCount = 0,
  priorErrors = 0,
): Checked {
  const rawArgs = get(call, "args");
  if (!isDict(rawArgs) || truthy(get(rawArgs, "_unparsed"))) {
    return ["unscorable", "call arguments not captured/parseable"];
  }
  // Arg NAMES are compared in NFC too, on both sides.
  const args = new PyDict<JsonValue>();
  for (const [k, v] of rawArgs) args.set(nfc(k), v);
  argName = nfc(argName);
  if (!args.has(argName)) return ["fail", `arg ${pyRepr(argName)} absent from call #${idx}`];
  const val = args.get(argName) as JsonValue;
  if (pyEq(expectation, "present")) {
    if ([null, "", [], new PyDict()].some((empty) => pyEq(val, empty))) {
      return ["fail", `arg ${pyRepr(argName)} empty on call #${idx}`];
    }
    return ["pass", null];
  }
  if (pyEq(expectation, "from_tool_result")) {
    if (idx === 0) {
      return [
        "fail",
        `arg ${pyRepr(argName)}=${pyRepr(val)} on call #${idx}: no ` +
          "earlier tool call exists to source this value " +
          "from (provenance impossible)",
      ];
    }
    if (!priorCount) {
      // Two different worlds: name the one that applies.
      if (priorErrors) {
        return ["unscorable", "no prior tool result to source from: " + `${priorErrors} earlier tool call(s) errored`];
      }
      return ["unscorable", "no prior tool results captured (content capture off?)"];
    }
    // A list-valued arg commonly sources each element from a separate scalar field in a prior result.
    const elements = isList(val) ? val : [val];
    if (elements.length === 0) {
      return ["unscorable", `value ${pyRepr(val)} too short to carry ` + "provenance signal"];
    }
    const priorResults = results.slice(0, priorCount);
    const priorValues = values.slice(0, priorCount);
    for (const element of elements) {
      const needle = stringify(element);
      if (cpLen(needle) < 3) {
        return ["unscorable", `value ${pyRepr(element)} too short to carry ` + "provenance signal"];
      }
      let found = sourcedIn(escape(needle), needle, priorResults, priorValues);
      if (!found && (isDict(element) || isList(element))) {
        found = priorValues.some((v) => holdsJson(v, element));
      }
      const number = found ? null : shortestNumber(element);
      if (number !== null) {
        // 1500 is in a result that says 1500.0, and 12.5 in one that says 12.50 (#309).
        const spelled = escape(number) + (number.includes(".") ? "0*" : String.raw`(?:\.0+)?`);
        found = sourcedIn(spelled, number, priorResults, priorValues);
        if (found && cpLen(number) < 3) {
          return ["unscorable", `value ${pyRepr(element)} too short to carry ` + "provenance signal"];
        }
      }
      if (!found) {
        return [
          "fail",
          `arg ${pyRepr(argName)}=${pyRepr(val)} on call #${idx}: ` +
            `element ${pyRepr(element)} not found in any prior ` +
            "tool result (possible hallucinated arg)",
        ];
      }
    }
    return ["pass", null];
  }
  if (valueMatches(val, expectation)) return ["pass", null];
  return ["fail", `arg ${pyRepr(argName)} on call #${idx}: ` + `expected ${pyRepr(expectation)}, observed ${pyRepr(val)}`];
}

/** split_scope: peel the reserved "calls" key off a tool's expectation entry, returning (scope, arg specs). */
function splitScope(tool: string, assertions: PyDict<JsonValue>): [string, PyDict<JsonValue>] {
  const scope = get(assertions, CALLS_KEY, "any");
  if (!isStr(scope) || !(CALL_SCOPES as readonly string[]).includes(scope)) {
    die(`expect.args.${tool}.${CALLS_KEY} must be one of ` + `${pyRepr([...CALL_SCOPES])}, got ${pyRepr(scope)}`);
  }
  const specs = new PyDict<JsonValue>();
  for (const [k, v] of assertions) if (k !== CALLS_KEY) specs.set(k, v);
  // Nothing left after the peel means the author named a tool and asserted nothing about it.
  if (specs.size === 0) {
    die(
      `expect.args.${tool} asserts nothing; an entry with no arg specs ` +
        "is never evaluated and passes every trajectory — give it an arg " +
        "expectation, or remove the key (a tool that must merely be " +
        "called belongs in expect.tools)",
    );
  }
  return [scope, specs];
}

/** score_one_call: every arg spec evaluated against ONE call, in expectation order. */
function scoreOneCall(
  idx: number,
  call: PyDict<JsonValue>,
  specs: PyDict<JsonValue>,
  captured: readonly string[],
  values: readonly JsonValue[],
  prefix: readonly [number, number][],
): Row[] {
  const [priorCount, priorErrors] = prefix[idx] as [number, number];
  return [...specs].map(([arg, expectation]) => [
    arg,
    expectation,
    ...checkCall(idx, call, arg, expectation, captured, values, priorCount, priorErrors),
  ]);
}

/** best_effort_call: the call that came closest: most passes first, then fewest outright fails. */
function bestEffortCall(scored: [number, Row[]][]): [number, Row[]] {
  const rank = (entry: [number, Row[]]): [number, number] => {
    const rows = entry[1];
    return [rows.filter((r) => r[2] === "pass").length, -rows.filter((r) => r[2] === "fail").length];
  };
  let best = scored[0] as [number, Row[]];
  let bestRank = rank(best);
  for (const entry of scored.slice(1)) {
    const r = rank(entry);
    if (r[0] > bestRank[0] || (r[0] === bestRank[0] && r[1] > bestRank[1])) {
      best = entry;
      bestRank = r;
    }
  }
  return best;
}

/** score_tool */
function scoreTool(
  tool: string,
  scope: string,
  specs: PyDict<JsonValue>,
  indexed: [number, PyDict<JsonValue>][],
  captured: readonly string[],
  values: readonly JsonValue[],
  prefix: readonly [number, number][],
): PyDict<JsonValue>[] {
  const scored: [number, Row[]][] = indexed.map(([i, call]) => [i, scoreOneCall(i, call, specs, captured, values, prefix)]);
  let chosen: [number, Row[]][];
  if (scope === "first") {
    chosen = [scored[0] as [number, Row[]]];
  } else if (scope === "all") {
    chosen = scored;
  } else {
    const satisfied = scored.find((e) => e[1].every((r) => r[2] === "pass"));
    chosen = [satisfied ?? bestEffortCall(scored)];
  }
  let note: string | null = null;
  if (scope === "any" && scored.length > 1) {
    note =
      `scope 'any': ${scored.length} calls to ${pyRepr(tool)}; reporting the ` +
      "call that best satisfies this expectation";
  }
  const checks: PyDict<JsonValue>[] = [];
  for (const [i, rows] of chosen) {
    for (const [arg, expectation, status, reason] of rows) {
      const check = pyDict<JsonValue>({
        tool,
        arg,
        expectation,
        call_index: i,
        calls: scope,
        status,
      });
      if (reason) check.set("reason", reason);
      if (note) check.set("note", note);
      checks.push(check);
    }
  }
  return checks;
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description: "Score expect.args assertions against a normalized " + "trajectory (see case-format.md).",
  });
  addVersionFlag(ap);
  ap.addArgument("trajectory", { help: "normalized trajectory JSON" });
  ap.addArgument("expect", { help: "case 'expect' object JSON" });
  const a = ap.parseArgs(argv);
  const calls = loadTrajectory(a["trajectory"] as string);
  // `is not None`, not truthiness (see score_args.py).
  const expectArgs = optionalMapping("expect.args", get(loadObject(a["expect"] as string), "args"));

  // Serialized once per call. `prefix[i]` is (how much of `captured` was captured strictly before call i, how many
  // calls before i errored).
  const captured: string[] = [];
  const values: JsonValue[] = [];
  const prefix: [number, number][] = [];
  let errors = 0;
  for (const c of calls) {
    prefix.push([captured.length, errors]);
    if (get(c, "error") !== null) errors += 1;
    const result = get(c, "result");
    if (result !== null) {
      captured.push(stringify(result));
      values.push(result);
    }
  }

  const checks: PyDict<JsonValue>[] = [];
  for (const [tool, rawAssertions] of expectArgs) {
    // Validated BEFORE the tool_not_called short-circuit below.
    const assertions = optionalMapping(`expect.args.${tool}`, rawAssertions);
    const [scope, specs] = splitScope(tool, assertions);
    // NFC on both sides.
    const indexed: [number, PyDict<JsonValue>][] = [];
    calls.forEach((c, i) => {
      if (pyEq(nfc(get(c, "name")), nfc(tool))) indexed.push([i, c]);
    });
    if (indexed.length === 0) {
      checks.push(
        pyDict<JsonValue>({
          tool,
          status: "tool_not_called",
          note: "missing tool is a trajectory-layer " + "finding, not scored here",
        }),
      );
      continue;
    }
    checks.push(...scoreTool(tool, scope, specs, indexed, captured, values, prefix));
  }

  const statuses = checks.map((c) => c.get("status") as string);
  let verdict: string;
  if (statuses.includes("fail")) verdict = "fail";
  else if (statuses.includes("pass")) verdict = "pass";
  else verdict = "unscored";
  printStdout(
    dumps(
      pyDict<JsonValue>({
        layer: "args",
        verdict,
        checks,
        unscorable: statuses.filter((s) => s === "unscorable").length,
      }),
      { indent: 2 },
    ),
  );
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
