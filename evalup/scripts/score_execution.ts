// Deterministic execution-accuracy scorer for data-Q&A agents: a 1:1 port of score_execution.py
// (docs/ts-port-handoff.md, stage 2b). The Python module's docstring is the documentation (and its --help text);
// each function here names its Python twin.
//
// Where the port differs in form, not in result:
//   - as_number's float is a JavaScript number (a Python float is an IEEE double); it is never output, only
//     compared. `abs(e - a) <= tol` compares that double with the tolerance as Python does, exactly, whatever the
//     tolerance's type (an int past 2^53 included).
//   - Counter(json.dumps(...)) in canonical_bag is a Map from the dumped text to its count.
//   - bag_match's explicit stack keeps each frame's iterator as a position in adj[i], consumed as Python's
//     iterator is.
import { ArgumentParser } from "./_argparse.ts";
import {
  addVersionFlag,
  die,
  loadObject,
  nfc,
  optionalMapping,
  requireList,
  requireRange,
  writeStdout,
} from "./_common.ts";
import {
  type JsonValue,
  PyDict,
  dumps,
  get,
  isBool,
  isDict,
  isList,
  isNumber,
  isStr,
  pyDict,
  pyEq,
  pyLess,
  pyTypeName,
  truthy,
} from "./_pyjson.ts";
import { float, isFloat, pyFloatFromStr, toNumber } from "./_pynum.ts";
import { type Pattern, compile } from "./_pyre.ts";
import { casefold, cpArray, cpSlice, pyRepr, pyStr, sortedStrs, strip } from "./_pystr.ts";

// A negative tolerance makes `abs(expected - actual) <= tol` false even when the two values are identical.
const _TOL_NOTE = " (a negative tolerance fails even exact matches)";

// Leading currency/symbol or trailing unit/percent that a correct numeric answer routinely carries.
const _THOUSANDS: Pattern = compile(String.raw`(?<=\d),(?=\d\d\d\b)`);
const _NUM_RE: Pattern = compile(String.raw`^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$`);
const _TRAILING_UNIT: Pattern = compile(String.raw`\s*([A-Za-z%]+)$`);
// A bare `e`/`E` welded to the digits is a HALF-WRITTEN EXPONENT, not a unit.
const _EXPONENT_FRAGMENT: Pattern = compile(String.raw`\d[eE]$`);
const _CURRENCY: readonly string[] = cpArray("$€£¥");
// norm_string's `re.sub(r"\s+", " ", ...)`.
const _WHITESPACE_RUN: Pattern = compile(String.raw`\s+`);

/** split_unit: split "$1,200" / "45%" / "1200 hrs" into (numeric core, unit token). */
function splitUnit(s: string): [string, string | null] {
  const unitParts: string[] = [];
  let core = s;
  // startswith, not `core[:1] in _CURRENCY`: empty-safe by construction.
  if (_CURRENCY.some((c) => core.startsWith(c))) {
    unitParts.push(cpArray(core)[0] as string);
    core = strip(cpSlice(core, 1));
  }
  const trailing = _TRAILING_UNIT.search(core);
  if (trailing && !_EXPONENT_FRAGMENT.search(core)) {
    unitParts.push(trailing.group(1) as string);
    core = strip(cpSlice(core, null, trailing.start()));
  }
  return [core, unitParts.length > 0 ? casefold(unitParts.join(" ")) : null];
}

/** as_number: (number, unit) if `value` is (or spells) a number, else (None, None). bool is not a number here. */
function asNumber(value: JsonValue): [number | null, string | null] {
  if (isBool(value)) return [null, null];
  if (isNumber(value)) {
    if (isFloat(value) && Number.isNaN(toNumber(value))) return [null, null];
    return [toNumber(value), null];
  }
  if (isStr(value)) {
    const s = _THOUSANDS.sub("", strip(value));
    if (_NUM_RE.match(s)) return [toNumber(pyFloatFromStr(s)), null];
    const [core, unit] = splitUnit(s);
    if (unit !== null && _NUM_RE.match(core)) return [toNumber(pyFloatFromStr(core)), unit];
  }
  return [null, null];
}

/** norm_string: NFC + casefold + collapse whitespace, for the non-numeric scalar path. */
function normString(value: JsonValue): string {
  return casefold(_WHITESPACE_RUN.sub(" ", strip(nfc(pyStr(value)))));
}

const _MISMATCH = "answer value does not match ground truth";

/** compare: one value vs one value, type-aware: the reason they differ, or None when they are equal. */
function compare(expected: JsonValue, actual: JsonValue, tol: JsonValue): string | null {
  if (expected === null || actual === null) return expected === null && actual === null ? null : _MISMATCH;
  const [en, eu] = asNumber(expected);
  const [an, au] = asNumber(actual);
  if (en !== null && an !== null) {
    const d = Math.abs(en - an);
    const near = pyLess(d, tol) || pyEq(d, tol);
    // A unit on ONE side is tolerated; DIFFERENT units on BOTH sides are a real disagreement.
    if (eu !== null && au !== null && eu !== au) {
      return near
        ? "numeric values match but the units differ " +
            `(${pyRepr(eu)} vs ${pyRepr(au)}); if the unit is not part of ` +
            "the answer, write expect.result.scalar as a bare " +
            "number"
        : _MISMATCH;
    }
    return near ? null : _MISMATCH;
  }
  if ((en === null) !== (an === null)) {
    // one is a number, the other a genuine string -> unequal
    return _MISMATCH;
  }
  return normString(expected) === normString(actual) ? null : _MISMATCH;
}

/** project: restrict a row object to the expected columns. */
function project(row: JsonValue, columns: readonly string[]): PyDict<JsonValue> {
  const out = new PyDict<JsonValue>();
  if (!isDict(row)) {
    for (const c of columns) out.set(c, null);
    return out;
  }
  for (const c of columns) out.set(c, get(row, c));
  return out;
}

/** rows_equal */
function rowsEqual(expectedRow: PyDict<JsonValue>, actualRow: PyDict<JsonValue>, columns: readonly string[], tol: JsonValue): boolean {
  return columns.every((c) => compare(get(expectedRow, c), get(actualRow, c), tol) === null);
}

/** canonical_bag: a hashable multiset key for the projected rows. */
function canonicalBag(rows: readonly PyDict<JsonValue>[], columns: readonly string[]): Map<string, number> {
  const bag = new Map<string, number>();
  for (const row of rows) {
    const key = dumps(
      columns.map((c) => get(row, c)),
      { sortKeys: true, default: (o) => pyStr(o) },
    );
    bag.set(key, (bag.get(key) ?? 0) + 1);
  }
  return bag;
}

function bagsEqual(a: Map<string, number>, b: Map<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, n] of a) if (b.get(k) !== n) return false;
  return true;
}

/** bag_match: multiset equality, every expected row paired with a DISTINCT actual row (Kuhn's augmenting path,
 * iterative). */
function bagMatch(
  expected: readonly PyDict<JsonValue>[],
  actual: readonly PyDict<JsonValue>[],
  columns: readonly string[],
  tol: JsonValue,
): boolean {
  if (expected.length !== actual.length) return false;
  const n = expected.length;
  // Fast path: the two bags are already equal cell-for-cell.
  if (bagsEqual(canonicalBag(expected, columns), canonicalBag(actual, columns))) return true;
  const adj: number[][] = [];
  for (let i = 0; i < n; i++) {
    const row: number[] = [];
    for (let j = 0; j < n; j++) {
      if (rowsEqual(expected[i] as PyDict<JsonValue>, actual[j] as PyDict<JsonValue>, columns, tol)) row.push(j);
    }
    adj.push(row);
  }
  const matchTo: number[] = new Array<number>(n).fill(-1); // actual index -> the expected index it's paired with

  /** augment: DFS for an augmenting path from expected row `start`. A frame is [expected row, position in its
   * candidates, the actual row it is currently trying]. */
  const augment = (start: number): boolean => {
    const seen: boolean[] = new Array<boolean>(n).fill(false);
    const stack: [number, number, number][] = [[start, 0, -1]];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as [number, number, number];
      const candidates = adj[frame[0]] as number[];
      let j: number | null = null;
      while (frame[1] < candidates.length) {
        const c = candidates[frame[1]] as number;
        frame[1] += 1;
        if (!seen[c]) {
          j = c;
          break;
        }
      }
      if (j === null) {
        stack.pop(); // row exhausted; back up to its predecessor
        continue;
      }
      seen[j] = true;
      frame[2] = j;
      if (matchTo[j] === -1) {
        for (const [i, , taken] of stack) matchTo[taken] = i;
        return true;
      }
      stack.push([matchTo[j] as number, 0, -1]);
    }
    return false;
  };

  for (let i = 0; i < n; i++) {
    if (!augment(i)) return false; // expected row i cannot be paired -> not a perfect match
  }
  return true;
}

/** score_scalar */
function scoreScalar(expected: JsonValue, actual: JsonValue, tol: JsonValue): PyDict<JsonValue> {
  const reason = compare(expected, actual, tol);
  const check = pyDict<JsonValue>({ check: "scalar", status: reason ? "fail" : "pass", expected, actual });
  if (reason) check.set("reason", reason);
  return check;
}

/** score_rows */
function scoreRows(spec: PyDict<JsonValue>, expected: JsonValue[], actual: JsonValue, tol: JsonValue): PyDict<JsonValue> {
  if (!isList(actual)) {
    return pyDict<JsonValue>({
      check: "rows",
      status: "fail",
      reason: "actual.rows must be a list, got " + `${pyTypeName(actual)}`,
    });
  }
  // OMITTED and EXPLICITLY EMPTY `columns` must stay distinguishable (see score_execution.py).
  let columns: string[];
  let scalarRows: boolean;
  const declared = get(spec, "columns");
  if (declared !== null) {
    requireList("expect.result.columns", declared, { item: "column name" });
    columns = declared as string[];
    if (columns.length === 0) {
      die(
        "expect.result.columns is empty; omit the key to compare every " +
          "column the expected rows define, or name at least one column",
      );
    }
    scalarRows = false;
  } else {
    const keys = new Set<string>();
    for (const r of expected) if (isDict(r)) for (const k of r.keys()) keys.add(k);
    columns = sortedStrs(keys);
    // Only an omitted `columns` can mean this: no expected row is an object.
    scalarRows = columns.length === 0;
  }
  let exp: PyDict<JsonValue>[];
  let act: PyDict<JsonValue>[];
  if (scalarRows) {
    columns = ["_v"];
    exp = expected.map((r) => pyDict<JsonValue>({ _v: r }));
    act = actual.map((r) => pyDict<JsonValue>({ _v: r }));
  } else {
    if (!expected.every((r) => isDict(r))) die("expect.result.rows mixes object and scalar rows; use one shape");
    exp = expected.filter((r) => isDict(r));
    act = actual.map((r) => project(r, columns));
  }

  const ordered = truthy(get(spec, "ordered"));
  let ok: boolean;
  if (ordered) {
    ok =
      exp.length === act.length &&
      exp.every((e, i) => rowsEqual(e, act[i] as PyDict<JsonValue>, columns, tol));
  } else {
    ok = bagMatch(exp, act, columns, tol);
  }
  const check = pyDict<JsonValue>({
    check: "rows",
    status: ok ? "pass" : "fail",
    expected_count: exp.length,
    actual_count: act.length,
    columns,
    ordered,
  });
  if (!ok) check.set("reason", ordered ? "row sets differ (order-sensitive)" : "row sets differ (as multisets)");
  return check;
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Score expect.result (scalar or row set) against the " +
      "result the app actually produced — execution accuracy for " +
      "data-Q&A agents (see case-format.md).",
  });
  addVersionFlag(ap);
  ap.addArgument("actual", { help: 'JSON: {"scalar":..} | {"rows":[..]} | ' + '{"missing":true,"reason":..}' });
  ap.addArgument("expect", { help: "case 'expect' object JSON" });
  ap.addArgument("--float-tolerance", {
    type: "float",
    default: float(0),
    help:
      "absolute tolerance for numeric cell comparison " +
      "(default 0.0 = exact); overridden per-case by " +
      "expect.result.float_tolerance",
  });
  const a = ap.parseArgs(argv);
  const floatTolerance = a["float_tolerance"] as JsonValue;
  // Validated after parse_args() rather than through an argparse `type=` callable (see _common.require_range).
  requireRange("--float-tolerance", floatTolerance, { lo: 0, note: _TOL_NOTE });

  const expect = loadObject(a["expect"] as string);
  // The same optional_mapping the sibling scorers apply to their own expectation blocks.
  const spec = optionalMapping("expect.result", get(expect, "result"));
  if (!truthy(spec) || (!spec.has("scalar") && !spec.has("rows"))) {
    // Nothing to score for this layer — not every case is a data question.
    writeStdout(
      dumps(pyDict<JsonValue>({ layer: "execution", verdict: "unscored", checks: [], unscorable: 0 }), { indent: 2 }) +
        "\n",
    );
    return 0;
  }
  if (spec.has("scalar") && spec.has("rows")) die("expect.result has both 'scalar' and 'rows'; use exactly one");

  const tol = get(spec, "float_tolerance", floatTolerance);
  if (!isNumber(tol)) die("expect.result.float_tolerance must be a number");
  requireRange("expect.result.float_tolerance", tol, { lo: 0, note: _TOL_NOTE });

  const actual = loadObject(a["actual"] as string);
  if (truthy(get(actual, "missing"))) {
    const reason = get(actual, "reason", "runner could not extract a result set");
    writeStdout(
      dumps(
        pyDict<JsonValue>({
          layer: "execution",
          verdict: "unscored",
          checks: [pyDict<JsonValue>({ check: spec.has("scalar") ? "scalar" : "rows", status: "unscorable", reason })],
          unscorable: 1,
        }),
        { indent: 2 },
      ) + "\n",
    );
    return 0;
  }

  let check: PyDict<JsonValue>;
  if (spec.has("scalar")) {
    if (!actual.has("scalar")) die("case expects a scalar result but actual has no 'scalar' key");
    check = scoreScalar(spec.get("scalar") as JsonValue, actual.get("scalar") as JsonValue, tol);
  } else {
    if (!actual.has("rows")) die("case expects rows but actual has no 'rows' key");
    const rows = spec.get("rows");
    if (!isList(rows)) die("expect.result.rows must be a list");
    check = scoreRows(spec, rows, actual.get("rows") as JsonValue, tol);
  }

  const status = check.get("status") as string;
  writeStdout(
    dumps(
      pyDict<JsonValue>({
        layer: "execution",
        verdict: status === "pass" || status === "fail" ? status : "unscored",
        checks: [check],
        unscorable: status === "unscorable" ? 1 : 0,
      }),
      { indent: 2 },
    ) + "\n",
  );
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
