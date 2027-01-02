// Longitudinal view over a state dir's runs for evalup: a 1:1 port of run_history.py; each function here names its
// Python twin. What it is for is in skills/analyze/references/history-and-cost.md, "Trends"; what makes one series is
// in the output's `comparability`. Layers switched off at run time (the manifest's traces.disabled_layers) are an
// outcome, not a setting: a warning, never a series key, since splitting on them would hide the loss.
//
// Why exact Mann-Kendall, at the five to fifteen runs a series has before the dataset changes: Cox-Stuart tests n/2
// pairs, so at n = 6 its smallest one-sided p is 0.125 and it can never flag, where Mann-Kendall uses all 15 pairs and
// reaches 1/720; Page's test needs several values per run, or the same cases in every run. It finds a monotone tendency
// only. One drop that then stays flat can pass it, no flag is not proof of no drift (`p_floor`, `underpowered`), a run
// of 4 cases counts as much as one of 400, and nothing corrects for the number of metrics tested (`metrics_tested`).
//
// The journal takes its cases from results.json, which only counts the sealed ones: the runner's per-case verdict
// files, which name them, are not read. The manifest gives the series key and each case's hash. Nothing is written
// into a run directory: history belongs to reports/, and a copy inside one run is stale when the next one lands.
//
// Where the port differs in form, not in result:
//   - The exact null's polynomial coefficients are bigints (Python's ints are unbounded); a count printed in the
//     output is a number when it fits in 2^53, as _pyjson's value model has it.
//   - A run's point is a TypeScript object; only its `key` (a PyDict) reaches the output.
import { readdirSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import { PyArithmeticError as ArithmeticError } from "./_pyexc.ts";
import {
  isMain,
  BadRun,
  HARNESS_VERSION,
  QUOTABLE_STATUS,
  RUN_MANIFEST,
  RUN_RESULTS,
  addVersionFlag,
  badRun,
  die,
  infraRate,
  osPath,
  quotableSummary,
  readOptionalRunJson,
  readRunJson,
  requireRange,
  scoringKey,
  writeOutput,
} from "./_common.ts";
import {
  type JsonValue,
  PyDict,
  type PyKey,
  type PyTuple,
  PyTypeError,
  dumps,
  get,
  isDict,
  isInt,
  isNumber,
  items,
  keys,
  pyDict,
  pyEq,
  pyLess,
  pySorted,
  pyTypeName,
  truthy,
  tuple,
} from "./_pyjson.ts";
import { type PyFloat, type PyFloatValue, asFloat, pyRound, roundF, toNumber, trueDiv } from "./_pynum.ts";
import { cpArray, pyRepr, pyStr, rsplit, sortedStrs } from "./_pystr.ts";
import { nowSealed } from "./_unchanged.ts";

// Conditional per SS6's `# only when:` markers.
const ROUTING_REPORT = "routing_report.json";
const RELIABILITY = "reliability.json";

// stats.ts's ATTRITION_WARN_FRACTION, restated at series scope.
const ATTRITION_WARN_FRACTION = 0.1;
// stats.ts's MAX_REPORTED_IDS, in spirit.
const MAX_REPORTED_CASES = 40;
// Past the cap the series is still emitted and the drift block says it was not tested.
export const MAX_EXACT_RUNS = 100;

export { HARNESS_VERSION };

// ArithmeticError, Python's built-in (the q-multinomial division left a remainder).
export { ArithmeticError };

type Num = number | bigint | PyFloat;

/** One run, as load_point builds it. */
interface Point {
  run_id: string;
  dir: string;
  started_at: JsonValue;
  order: PyTuple;
  app_git_sha: JsonValue;
  app_git_tree: JsonValue;
  disabled_layers: JsonValue;
  key: PyDict<JsonValue>;
  legacy_scoring: boolean;
  case_sha256: PyDict<JsonValue, PyKey>;
  sealed_now: JsonValue;
  summary: PyDict<JsonValue>;
  case_verdicts: PyDict<JsonValue, PyKey>;
  routing: PyDict<JsonValue> | null;
  reliability: PyDict<JsonValue> | null;
}

// -- Python operations the port needs ---------------------------------------

/** `for x in value` over a parsed JSON value: a list's items, a dict's keys, a str's characters. */
function pyIter(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (isDict(value)) return keys(value as PyDict<unknown, PyKey>);
  if (typeof value === "string") return cpArray(value);
  throw new PyTypeError(`'${pyTypeName(value)}' object is not iterable`);
}

/** `value or []`, iterated. */
function iterOrEmpty(value: unknown): unknown[] {
  return truthy(value) ? pyIter(value) : [];
}

/** str.join: every item must be a str. */
function pyJoin(sep: string, parts: readonly unknown[]): string {
  parts.forEach((part, i) => {
    if (typeof part !== "string") {
      throw new PyTypeError(`sequence item ${i}: expected str instance, ${pyTypeName(part)} found`);
    }
  });
  return parts.join(sep);
}

/** Python's int-or-float `+` and `-`: exact on ints, float otherwise. */
function pyAddSub(a: Num, b: Num, sign: 1 | -1): Num {
  if (isInt(a) && isInt(b)) {
    if (typeof a === "bigint" || typeof b === "bigint") return normInt(BigInt(a) + BigInt(sign) * BigInt(b));
    const r = sign === 1 ? a + b : a - b;
    return Number.isSafeInteger(r) ? r : normInt(BigInt(a) + BigInt(sign) * BigInt(b));
  }
  const x = toNumber(a);
  const y = toNumber(b);
  return asFloat(sign === 1 ? x + y : x - y);
}

/** An int as _pyjson's value model holds it: a number up to 2^53 − 1, a bigint past it. */
function normInt(x: bigint): number | bigint {
  return x >= -9007199254740991n && x <= 9007199254740991n ? Number(x) : x;
}

/** Python's `a / b` for int or float operands: a float. */
function pyDiv(a: Num | boolean, b: Num | boolean): PyFloatValue {
  const x = typeof a === "boolean" ? (a ? 1 : 0) : a;
  const y = typeof b === "boolean" ? (b ? 1 : 0) : b;
  if (isInt(x) && isInt(y)) return trueDiv(x, y);
  return asFloat(toNumber(x) / toNumber(y));
}

/** round(x, ndigits): an int stays an int, a float is rounded half to even. */
function round(x: Num, ndigits: number): Num {
  if (isInt(x)) return pyRound(x as bigint, ndigits);
  return roundF(x, ndigits);
}

/** min() and max() of a non-empty list: the first of the smallest (largest), by Python's `<`. */
function pyMin<T>(xs: readonly T[]): T {
  let best = xs[0] as T;
  for (const x of xs.slice(1)) if (pyLess(x, best)) best = x;
  return best;
}

function pyMax<T>(xs: readonly T[]): T {
  let best = xs[0] as T;
  for (const x of xs.slice(1)) if (pyLess(best, x)) best = x;
  return best;
}

// -- run discovery ---------------------------------------------------------

/** discover: expand each argument into run directories. */
function discover(paths: readonly string[]): string[] {
  const found: string[] = [];
  for (const path of paths) {
    if (!osPath.isdir(path)) {
      die(`${path} is not a directory (expected a reports/ directory or ` + "a run directory)");
    }
    if (osPath.isfile(osPath.join(path, RUN_MANIFEST))) {
      found.push(osPath.abspath(path));
      continue;
    }
    for (const name of sortedStrs(readdirSync(path))) {
      const child = osPath.join(path, name);
      // reports/ also holds baseline.json and .gitignore (SS6); those are files, so they are not candidates.
      if (osPath.isdir(child)) found.push(osPath.abspath(child));
    }
  }
  if (found.length === 0) {
    die(
      `no run directory found under ${paths.join(", ")} -- a run directory is one ` +
        `containing ${RUN_MANIFEST}.`,
    );
  }
  // De-duplicated because `reports/ reports/<id>` names the same run twice.
  return sortedStrs(new Set(found));
}

/** run_id_time: the `<mode>-<UTC>` stamp in the id, as a sortable string. */
export function runIdTime(runId: unknown): string {
  if (typeof runId === "string" && runId.includes("-")) {
    const stamp = rsplit(runId, "-")[1] as string;
    const cps = cpArray(stamp);
    if (cps.length === 16 && stamp.endsWith("Z") && cps[8] === "T") return stamp;
  }
  return "";
}

/** load_point: one run -> one series point, or BadRun with the reason it is excluded. */
function loadPoint(runDir: string): Point {
  const manifest = readRunJson(osPath.join(runDir, RUN_MANIFEST));
  const results = readRunJson(osPath.join(runDir, RUN_RESULTS));
  const summary = quotableSummary(
    results,
    (status) =>
      `summary.status is ${pyRepr(status)}, not ${pyRepr(QUOTABLE_STATUS)}; SS9(c) writes ${pyRepr(QUOTABLE_STATUS)} ` +
      "only after the completeness check passes, and run/SKILL.md SS3 calls " +
      "anything else not quotable and not a baseline" +
      (status === null
        ? " (a run directory written before evalup run-cases existed has no " + "status at all)"
        : ""),
  );
  const runId = get(manifest, "run_id");
  if (typeof runId !== "string" || !runId) badRun("manifest.yaml has no run_id");
  const appRaw = get(manifest, "app");
  const app = isDict(appRaw) ? appRaw : new PyDict<JsonValue>();
  const tracesRaw = get(manifest, "traces");
  const traces = isDict(tracesRaw) ? tracesRaw : new PyDict<JsonValue>();
  const startedAt = get(manifest, "started_at");
  const point: Partial<Point> = {};
  point.run_id = runId;
  point.dir = runDir;
  point.started_at = startedAt;
  point.order = tuple(truthy(startedAt) ? startedAt : runIdTime(runId), runId);
  point.app_git_sha = get(app, "git_sha");
  point.app_git_tree = get(app, "git_tree");
  point.disabled_layers = get(traces, "disabled_layers");
  point.key = seriesKey(manifest);
  // #38: a run older than scoring_version is keyed on its release; the series it joins says so.
  point.legacy_scoring = scoringKey(manifest)[1];
  const caseSha = new PyDict<JsonValue, PyKey>();
  for (const c of iterOrEmpty(get(manifest, "cases"))) {
    if (isDict(c)) caseSha.set(get(c as PyDict<JsonValue>, "id") as PyKey, get(c as PyDict<JsonValue>, "sha256"));
  }
  point.case_sha256 = caseSha;
  point.sealed_now = get(manifest, "sealed_case_id_sha256");
  point.summary = summary;
  const verdicts = new PyDict<JsonValue, PyKey>();
  for (const raw of iterOrEmpty(get(results, "cases"))) {
    if (!isDict(raw)) continue;
    const row = raw as PyDict<JsonValue>;
    if (truthy(get(row, "case_id"))) verdicts.set(get(row, "case_id") as PyKey, get(row, "verdict"));
  }
  point.case_verdicts = verdicts;
  point.routing = readOptionalRunJson(osPath.join(runDir, ROUTING_REPORT));
  point.reliability = readOptionalRunJson(osPath.join(runDir, RELIABILITY));
  return point as Point;
}

/** capability_fingerprint: the set of ENABLED layers, as a stable string. */
function capabilityFingerprint(matrix: unknown): string | null {
  if (!isDict(matrix)) return null;
  const names: string[] = [];
  for (const [name, block] of items(matrix as PyDict<JsonValue>)) {
    if (isDict(block) && get(block, "enabled") !== false) names.push(name);
  }
  return sortedStrs(names).join("+") || "(none)";
}

/** series_key: SS5.6's three keys, plus the two a series of N needs and a pair does not. */
export function seriesKey(manifest: PyDict<JsonValue>): PyDict<JsonValue> {
  const [scoring] = scoringKey(manifest);
  if (scoring.items[0] === "malformed") {
    // Never comparable, so it can join no series.
    badRun(`manifest.yaml has a malformed version field: ${pyStr(scoring.items[1])}`);
  }
  return pyDict<JsonValue>({
    mode: get(manifest, "mode"),
    selecting_split: get(manifest, "selecting_split"),
    k: get(manifest, "k"),
    dataset_version: get(manifest, "dataset_version"),
    // #38: the key is scoring_version, through _common.scoring_key -- the SAME rule the pairwise checks use.
    scoring_version: scoring.items[0] === "scoring" ? (scoring.items[1] as JsonValue) : null,
    harness_version: scoring.items[0] === "harness" ? (scoring.items[1] as JsonValue) : null,
    capabilities: capabilityFingerprint(get(manifest, "capability_matrix")),
  });
}

// -- the exact Mann-Kendall null -------------------------------------------

/** poly_mul. */
export function polyMul(a: readonly bigint[], b: readonly bigint[]): bigint[] {
  const out = new Array<bigint>(a.length + b.length - 1).fill(0n);
  a.forEach((x, i) => {
    if (x) {
      b.forEach((y, j) => {
        out[i + j] = (out[i + j] as bigint) + x * y;
      });
    }
  });
  return out;
}

/** q_factorial: [n]_q! with exact integer coefficients. */
export function qFactorial(n: number): bigint[] {
  let poly = [1n];
  for (let i = 1; i < n + 1; i++) poly = polyMul(poly, new Array<bigint>(i).fill(1n));
  return poly;
}

/** poly_divide_exact: num / den for integer polynomials, from the LOW end. den[0] must be 1. */
export function polyDivideExact(num: readonly bigint[], den: readonly bigint[]): bigint[] {
  const quotient = new Array<bigint>(Math.max(0, num.length - den.length + 1)).fill(0n);
  const rest = [...num];
  for (let i = 0; i < quotient.length; i++) {
    const coefficient = rest[i] as bigint;
    quotient[i] = coefficient;
    if (coefficient) {
      den.forEach((d, j) => {
        rest[i + j] = (rest[i + j] as bigint) - coefficient * d;
      });
    }
  }
  if (rest.some((x) => x !== 0n)) throw new ArithmeticError("q-multinomial division left a remainder");
  return quotient;
}

/** inversion_distribution: exact counts of orderings by inversion number, for a multiset. */
export function inversionDistribution(groupSizes: readonly number[]): bigint[] {
  let denominator = [1n];
  for (const size of groupSizes) denominator = polyMul(denominator, qFactorial(size));
  return polyDivideExact(
    qFactorial(groupSizes.reduce((s, x) => s + x, 0)),
    denominator,
  );
}

const sumBig = (xs: readonly bigint[]): bigint => xs.reduce((s, x) => s + x, 0n);

/** mann_kendall_exact(values, alpha, max_runs=MAX_EXACT_RUNS): exact two-sided Mann-Kendall over `values` in time
 * order. */
export function mannKendallExact(
  values: readonly JsonValue[],
  alpha: number | PyFloat,
  maxRuns: number | bigint = MAX_EXACT_RUNS,
): PyDict<JsonValue> {
  const n = values.length;
  if (n < 2) {
    return pyDict<JsonValue>({
      tested: false,
      reason: "a trend needs at least two runs; this series has " + `${n}`,
    });
  }
  if (n > maxRuns) {
    return pyDict<JsonValue>({
      tested: false,
      reason:
        `${n} runs exceeds --max-exact-runs ${maxRuns}; the ` +
        "exact null distribution is an integer polynomial of " +
        `degree ${Math.floor((n * (n - 1)) / 2)} and this script ` +
        "substitutes no approximation for it -- raise the " +
        "flag to spend the time",
    });
  }
  const counts = new PyDict<number, PyKey>();
  for (const value of values) counts.set(value as PyKey, get(counts, value as PyKey, 0) + 1);
  const sizes = [...counts.values()].sort((x, y) => x - y);
  const pairs = Math.floor((n * (n - 1)) / 2) - sizes.reduce((s, m) => s + Math.floor((m * (m - 1)) / 2), 0);
  if (!pairs) {
    return pyDict<JsonValue>({
      tested: false,
      reason:
        "every run has the same value, so no pair is " +
        "comparable and no ordering is more extreme than " +
        "another",
    });
  }
  let discordant = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) if (pyLess(values[j], values[i])) discordant += 1;
  }
  const s = pairs - 2 * discordant;
  const dist = inversionDistribution(sizes);
  const total = sumBig(dist);
  // An increasing trend means FEW inversions, so it is the left tail on d.
  const pIncreasing = trueDiv(sumBig(dist.slice(0, discordant + 1)), total);
  const pDecreasing = trueDiv(sumBig(dist.slice(discordant)), total);
  const smaller = pyLess(pDecreasing, pIncreasing) ? pDecreasing : pIncreasing;
  const doubled = 2 * toNumber(smaller);
  const twoSided = asFloat(doubled < 1.0 ? doubled : 1.0);
  // The smallest p this n and this tie pattern can produce at all.
  const first = dist[0] as bigint;
  const last = dist.at(-1) as bigint;
  const floorRaw = trueDiv(2n * (last < first ? last : first), total);
  const pFloor = asFloat(toNumber(floorRaw) < 1.0 ? toNumber(floorRaw) : 1.0);
  return pyDict<JsonValue>({
    tested: true,
    test: "exact Mann-Kendall (Gaussian-multinomial null, conditioned " + "on ties)",
    s,
    concordant_pairs: pairs - discordant,
    discordant_pairs: discordant,
    comparable_pairs: pairs,
    orderings: normInt(total),
    direction: s > 0 ? "increasing" : s < 0 ? "decreasing" : "flat",
    p_increasing_one_sided: roundF(pIncreasing, 6),
    p_decreasing_one_sided: roundF(pDecreasing, 6),
    p_two_sided: roundF(twoSided, 6),
    p_floor: roundF(pFloor, 6),
    underpowered: toNumber(pFloor) >= toNumber(alpha),
    alpha,
    flagged: toNumber(twoSided) < toNumber(alpha),
    note:
      "a monotone TENDENCY, not a magnitude and not a change point; " +
      "read `change` beside it, and see evalup stats for whether a " +
      "specific pair of runs is a keep",
  });
}

// -- metrics ---------------------------------------------------------------

/** isinstance(x, (int, float)): a bool is an int here. */
function isIntOrFloat(x: unknown): x is Num | boolean {
  return typeof x === "boolean" || isNumber(x);
}

/** ratio. */
function ratio(numerator: unknown, denominator: unknown): PyFloatValue | null {
  if (!isIntOrFloat(numerator) || !isIntOrFloat(denominator) || !truthy(denominator)) return null;
  return roundF(pyDiv(numerator, denominator), 6);
}

/** number: a metric value, or null when the artifact did not record one. bool is excluded. */
export function number(value: unknown): Num | null {
  if (typeof value === "boolean" || !isNumber(value)) return null;
  return value;
}

/** point_metrics: every metric this run contributes, name -> value or null. */
function pointMetrics(point: Point): PyDict<JsonValue> {
  const summary = point.summary;
  const n = number(get(summary, "n"));
  const passes = number(get(summary, "passes"));
  const failures = number(get(summary, "failures"));
  // runner-contract SS9: pass/fail rates divide by the SCORED cases (passes + failures).
  const scored = passes === null || failures === null ? null : pyAddSub(passes, failures, 1);
  const metrics = pyDict<JsonValue>({
    pass_rate: ratio(passes, scored),
    gating_failure_rate: ratio(number(get(summary, "gating_failures")), scored),
    unscored_rate: ratio(number(get(summary, "unscored")), n),
    skipped_rate: ratio(number(get(summary, "skipped")), n),
    // Recomputed, not read (SS10's table).
    infra_rate: recomputedInfraRate(summary, n),
    crash_rate: number(get(summary, "crash_rate")),
    scorer_errors: number(get(summary, "scorer_errors")),
    cases_scored: scored,
  });
  const canaries = get(summary, "canaries");
  if (isDict(canaries)) {
    metrics.set("canary_pass_rate", ratio(number(get(canaries, "passed")), number(get(canaries, "n"))));
  }
  // THE SEAL: aggregate counts, never ids.
  const holdout = get(summary, "holdout");
  if (isDict(holdout)) {
    const hPass = number(get(holdout, "passes"));
    const hFail = number(get(holdout, "failures"));
    if (hPass !== null && hFail !== null) {
      metrics.set("holdout_pass_rate", ratio(hPass, pyAddSub(hPass, hFail, 1)));
      if (scored !== null) {
        metrics.set(
          "visible_pass_rate",
          ratio(pyAddSub(passes as Num, hPass, -1), pyAddSub(pyAddSub(scored, hPass, -1), hFail, -1)),
        );
      }
    }
  }
  const routing = point.routing;
  if (isDict(routing)) {
    metrics.set("routing_accuracy", number(get(routing, "accuracy")));
    metrics.set("routing_macro_f1", number(get(routing, "macro_f1")));
  }
  const reliability = point.reliability;
  if (isDict(reliability)) {
    metrics.set("pass_hat_k", number(get(reliability, "pass_hat_k")));
    metrics.set("flakiness_gap", number(get(reliability, "flakiness_gap")));
  }
  return metrics;
}

/** recomputed_infra_rate. */
function recomputedInfraRate(summary: PyDict<JsonValue>, n: Num | null): Num | null {
  const infra = number(get(summary, "infra_errors"));
  const skipped = number(get(summary, "skipped"));
  if (infra === null || skipped === null || n === null) return number(get(summary, "infra_rate"));
  return infraRate(infra, n, skipped, 6);
}

/** undefined_reason: why a run holds no value for a metric it did record the inputs of. */
function undefinedReason(point: Point, name: string): string | null {
  const summary = point.summary;
  const passes = number(get(summary, "passes"));
  const failures = number(get(summary, "failures"));
  const holdout = get(summary, "holdout");
  if (name === "holdout_pass_rate" || name === "visible_pass_rate") {
    if (!isDict(holdout)) return null;
    if (number(get(holdout, "failures")) === null) {
      return (
        "its summary.holdout has no `failures` (a run older than " +
        "the 2026-09-26 user-test fixes), so it has no scored " +
        "holdout denominator"
      );
    }
  } else if (name !== "pass_rate" && name !== "gating_failure_rate") {
    return null;
  }
  if (passes === null || failures === null) return null;
  return "no case was scored pass or fail there, so the rate is 0/0";
}

/** series_metrics: time series + drift per metric, and the metrics that are not one series. */
function seriesMetrics(
  points: readonly Point[],
  alpha: number | PyFloat,
  maxRuns: number | bigint,
): [PyDict<JsonValue>, PyDict<JsonValue>] {
  const perRun = points.map((p) => pointMetrics(p));
  const names = sortedStrs(new Set(perRun.flatMap((m) => keys(m))));
  const out = new PyDict<JsonValue>();
  const skipped = new PyDict<JsonValue>();
  for (const name of names) {
    const values = perRun.map((m) => get(m, name));
    const absent = values.flatMap((v, i) => (v === null ? [(points[i] as Point).run_id] : []));
    if (absent.length === values.length) {
      // Not applicable rather than ragged.
      skipped.set(name, "no run in this series recorded it -- see SS6's " + "`# only when:` conditions");
      continue;
    }
    if (absent.length > 0) {
      const first = values.findIndex((v) => v === null);
      const why = undefinedReason(points[first] as Point, name) || "see SS6's `# only when:` conditions";
      skipped.set(
        name,
        `not recorded by ${absent.length} of ${values.length} run(s) ` + `(e.g. ${absent[0]}: ${why}), so it is not one series`,
      );
      continue;
    }
    const nums = values as Num[];
    out.set(
      name,
      pyDict<JsonValue>({
        values: nums,
        first: nums[0] as Num,
        last: nums.at(-1) as Num,
        change: round(pyAddSub(nums.at(-1) as Num, nums[0] as Num, -1), 6),
        min: pyMin(nums),
        max: pyMax(nums),
        drift: mannKendallExact(nums, alpha, maxRuns),
      }),
    );
  }
  return [out, skipped];
}

// -- the per-case journal --------------------------------------------------

/** case_journal: per-case verdict history over one series. Absence is absence. */
function caseJournal(points: readonly Point[], allCases: boolean, maxCases: number | bigint, sealedNow: JsonValue): PyDict<JsonValue> {
  const everSet = new PyDict<true, PyKey>();
  for (const p of points) for (const cid of p.case_verdicts.keys()) everSet.set(cid, true);
  const ever = pySorted([...everSet.keys()]);
  const rows: PyDict<JsonValue>[] = [];
  // A case moved into the holdout since is in the older runs by its id: counted, and never named (#372).
  const sealed: Set<PyKey> = nowSealed(pyDict<JsonValue>({ sealed_case_id_sha256: sealedNow }),
    ever.filter((id) => typeof id === "string"));
  const changedContent: PyKey[] = [];
  let transitionsSeen = 0;
  for (const caseId of ever) {
    if (sealed.has(caseId)) continue;
    const history: PyDict<JsonValue>[] = [];
    const absent: string[] = [];
    const content: string[] = [];
    let previousSha: JsonValue = null;
    for (const point of points) {
      const sha = get(point.case_sha256, caseId);
      if (sha !== null) {
        if (previousSha !== null && !pyEq(sha, previousSha)) content.push(point.run_id);
        previousSha = sha;
      }
      const verdict = get(point.case_verdicts, caseId);
      if (verdict === null) {
        absent.push(point.run_id);
        continue;
      }
      history.push(pyDict<JsonValue>({ run_id: point.run_id, verdict, app_git_sha: point.app_git_sha }));
    }
    const transitions: PyDict<JsonValue>[] = [];
    for (let i = 1; i < history.length; i++) {
      const cur = history[i] as PyDict<JsonValue>;
      const prev = history[i - 1] as PyDict<JsonValue>;
      if (!pyEq(cur.get("verdict"), prev.get("verdict"))) {
        transitions.push(
          pyDict<JsonValue>({
            from: prev.get("verdict") as JsonValue,
            to: cur.get("verdict") as JsonValue,
            at: cur.get("run_id") as JsonValue,
            app_git_sha: cur.get("app_git_sha") as JsonValue,
          }),
        );
      }
    }
    transitionsSeen += transitions.length;
    if (content.length > 0) changedContent.push(caseId);
    const row = pyDict<JsonValue>({
      case_id: caseId as JsonValue,
      runs_present: history.length,
      runs_absent: absent.length,
      first_seen: history.length > 0 ? ((history[0] as PyDict<JsonValue>).get("run_id") as JsonValue) : null,
      last_seen: history.length > 0 ? ((history.at(-1) as PyDict<JsonValue>).get("run_id") as JsonValue) : null,
      verdicts: history.map((h) => h.get("verdict") as JsonValue),
      transitions,
    });
    if (absent.length > 0) row.set("absent_in", absent.slice(0, MAX_REPORTED_CASES));
    if (content.length > 0) row.set("content_changed_at", content);
    // The default is a readable journal, not a dump of every stable case.
    if (allCases || transitions.length > 0 || absent.length > 0 || content.length > 0) rows.push(row);
  }
  const complete = ever.filter((cid) => points.every((p) => p.case_verdicts.has(cid))).length;
  const max = Number(maxCases);
  const journal = pyDict<JsonValue>({
    cases_ever_seen: ever.length,
    cases_in_every_run: complete,
    cases_with_a_transition: rows.filter((r) => truthy(r.get("transitions"))).length,
    transitions: transitionsSeen,
    reported: allCases
      ? "every case"
      : "only cases that changed verdict, appeared/disappeared, " + "or were edited",
    cases: rows.slice(0, max),
  });
  if (sealed.size > 0) journal.set("cases_now_sealed", sealed.size);
  if (rows.length > max) journal.set("truncated", `${maxCases} of ${rows.length} rows shown (--max-cases)`);
  if (ever.length > 0 && (ever.length - complete) / ever.length > ATTRITION_WARN_FRACTION) {
    journal.set(
      "case_attrition_warning",
      `SELECTION BIAS RISK: ${ever.length - complete} of ${ever.length} ` +
        "case(s) are missing from at least one run in this series, so the " +
        "aggregate metrics above are not computed over one fixed case " +
        "set. The dropped cases are not a random sample -- a case the app " +
        "crashed on is filtered upstream as an infra verdict and " +
        "disappears from the denominator -- which is the attrition warning of " +
        "evalup stats applied over N runs instead of two.",
    );
  }
  if (changedContent.length > 0) {
    const named = pyJoin(", ", changedContent.slice(0, MAX_REPORTED_CASES));
    journal.set(
      "content_changed_warning",
      `${changedContent.length} case(s) have the SAME case_id and a ` +
        `DIFFERENT sha256 across this series (${named}). These runs share ` +
        "a dataset_version, so SS5.6's version check let them compare, " +
        "but the case itself was edited between them and the two verdicts " +
        "answer different questions. Bump dataset_version when a case's " +
        "content changes.",
    );
  }
  return journal;
}

// -- assembly --------------------------------------------------------------

/** varying: the values a per-point field takes across a series, when it takes more than one. */
function varying(points: readonly Point[], field: "disabled_layers" | "app_git_sha"): JsonValue[] {
  const seen: JsonValue[] = [];
  for (const point of points) {
    let value = point[field];
    if (Array.isArray(value)) value = value.map((v) => pyStr(v)).join("+");
    if (!seen.some((s) => s === value || pyEq(s, value))) seen.push(value);
  }
  return seen.length > 1 ? seen : [];
}

interface SeriesArgs {
  alpha: number | PyFloat;
  max_exact_runs: number | bigint;
  all_cases: boolean;
  max_cases: number | bigint;
  /** The newest run's `sealed_case_id_sha256`, of every run read: what the suite holds back now. */
  sealed_now: JsonValue;
}

/** build_series. */
function buildSeries(pointsIn: readonly Point[], args: SeriesArgs): PyDict<JsonValue> {
  const points = pySorted(pointsIn, (p) => p.order);
  const [metrics, skipped] = seriesMetrics(points, args.alpha, args.max_exact_runs);
  const warnings: string[] = [];
  const degraded = varying(points, "disabled_layers");
  if (degraded.length > 0) {
    warnings.push(
      "the set of layers disabled at run time varies across this series " +
        `(${degraded.map((d) => pyRepr(d)).join("; ")}). That is an OUTCOME, not a declared capability, so it does ` +
        "not split the series -- but a run whose trace collection failed " +
        "scores the same app differently, and since Step 10 an " +
        "all-unscored case no longer rides `http` to a pass.",
    );
  }
  if (points.length > 1 && varying(points, "app_git_sha").length === 0) {
    warnings.push(
      "every run in this series is the same app git_sha, so any drift " +
        "below is harness or environment variation, not the app changing.",
    );
  }
  const dirty = points.filter((p) => pyEq(p.app_git_tree, "dirty")).map((p) => p.run_id);
  if (dirty.length > 0) {
    warnings.push(
      `${dirty.length} run(s) were taken against a DIRTY app tree (${dirty.slice(0, MAX_REPORTED_CASES).join(", ")}), so their ` +
        "git_sha does not identify what was measured.",
    );
  }
  const legacy = points.filter((p) => p.legacy_scoring).map((p) => p.run_id);
  if (legacy.length > 0) {
    warnings.push(
      `${legacy.length} run(s) predate scoring_version (${legacy.slice(0, MAX_REPORTED_CASES).join(", ")}): each is keyed on its ` +
        "harness_version, the old rule (release 0.1.0 = scoring_version " +
        "1), so it joins this series on an inferred, not a recorded, " +
        "scoring version.",
    );
  }
  const drift = (block: JsonValue): PyDict<JsonValue> => (block as PyDict<JsonValue>).get("drift") as PyDict<JsonValue>;
  return pyDict<JsonValue>({
    key: (points[0] as Point).key,
    n_runs: points.length,
    runs: points.map((p) =>
      pyDict<JsonValue>({
        run_id: p.run_id,
        started_at: p.started_at,
        app_git_sha: p.app_git_sha,
        app_git_tree: p.app_git_tree,
      }),
    ),
    metrics,
    metrics_not_one_series: skipped,
    metrics_tested: [...metrics.values()].filter((b) => truthy(get(drift(b), "tested"))).length,
    drift_flagged: sortedStrs(
      items(metrics)
        .filter(([, block]) => truthy(get(drift(block), "flagged")))
        .map(([name]) => name),
    ),
    case_journal: caseJournal(points, args.all_cases, args.max_cases, args.sealed_now),
    warnings,
  });
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Longitudinal view over evalup runs: per-metric time " +
      "series grouped into comparable series, an exact " +
      "Mann-Kendall monotone-drift flag, and a per-case verdict " +
      "journal. Reads run directories; writes nothing but its " +
      "own JSON.",
  });
  addVersionFlag(ap);
  ap.addArgument("paths", { nargs: "+", help: "a reports/ directory, or one or more run directories" });
  ap.addArgument("--alpha", {
    type: "float",
    default: 0.05,
    help:
      "two-sided significance level for the drift flag; it " +
      "describes a sequence and gates no decision " +
      "(default: 0.05)",
  });
  ap.addArgument("--all-cases", {
    action: "store_true",
    help: "include cases whose verdict never changed (default: " + "only cases that changed, churned, or were edited)",
  });
  ap.addArgument("--max-cases", {
    type: "int",
    default: MAX_REPORTED_CASES,
    help: "journal rows per series (default: " + `${MAX_REPORTED_CASES})`,
  });
  ap.addArgument("--max-exact-runs", {
    type: "int",
    default: MAX_EXACT_RUNS,
    help: "refuse the exact drift test above this many runs in " + "one series rather than approximate it (default: " + `${MAX_EXACT_RUNS})`,
  });
  ap.addArgument(["-o", "--out"], { help: "write JSON here instead of stdout" });
  const a = ap.parseArgs(argv);
  const alpha = a["alpha"] as number | PyFloat;
  const maxCases = a["max_cases"] as number | bigint;
  const maxExactRuns = a["max_exact_runs"] as number | bigint;
  // After parse_args, not an argparse `type=`: argparse writes usage text to STDERR with no JSON payload.
  requireRange("--alpha", alpha, { lo: 0, hi: 1, exclusive: true });
  requireRange("--max-cases", maxCases, { lo: 1 });
  requireRange("--max-exact-runs", maxExactRuns, { lo: 2 });

  const points: Point[] = [];
  const excluded: PyDict<JsonValue>[] = [];
  for (const runDir of discover(a["paths"] as string[])) {
    try {
      points.push(loadPoint(runDir));
    } catch (exc) {
      if (!(exc instanceof BadRun)) throw exc;
      excluded.push(pyDict<JsonValue>({ run: osPath.basename(runDir), reason: exc.message }));
    }
  }

  const groups = new Map<string, Point[]>();
  for (const point of points) {
    const k = dumps(point.key, { sortKeys: true });
    const g = groups.get(k);
    if (g === undefined) groups.set(k, [point]);
    else g.push(point);
  }
  const newest = pySorted(points, (p) => p.order).at(-1);
  const args: SeriesArgs = { sealed_now: newest?.sealed_now ?? null, alpha, max_exact_runs: maxExactRuns, all_cases: a["all_cases"] as boolean, max_cases: maxCases };
  let series = sortedStrs(groups.keys()).map((k) => buildSeries(groups.get(k) as Point[], args));
  series = pySorted(series, (s) => tuple(-(s.get("n_runs") as number), dumps(s.get("key"), { sortKeys: true })));

  const out = pyDict<JsonValue>({
    harness_version: HARNESS_VERSION,
    runs_found: points.length + excluded.length,
    runs_used: points.length,
    // NAMED, never dropped silently.
    excluded_runs: pySorted(excluded, (e) => e.get("run")),
    series_count: series.length,
    series,
    alpha,
    comparability:
      "runner-contract.md SS5.6 requires dataset_version, " +
      "scoring_version and k to match for a PAIR; a series of N adds " +
      "mode + selecting_split (which decides the case set, and a mean " +
      "has no intersection step to absorb a mismatch) and the " +
      "enabled-layer set (which decides what `pass` means). The app's " +
      "git_sha is the independent variable and is deliberately not a " +
      "key.",
    not_a_decision:
      "evalup stats owns the one definition of `better` in this package. " +
      "The drift flag is two-sided and describes a sequence; it says " +
      "nothing about whether a change should ship.",
    not_measured:
      "per-case latency_s and cost_usd are not plotted here. Both are " +
      "owned by evalup score-cost, which prices a run against a DECLARED " +
      "price table and reports latency as order statistics: a MEAN " +
      "latency on this line would be the weakest possible summary of a " +
      "heavy-tailed retry-contaminated distribution, and cost cannot be " +
      "a series metric even in principle, because the price table is " +
      "dated and the runs are not.",
  });
  if (points.length === 0) {
    out.set(
      "note",
      "every run directory found was excluded; see excluded_runs. A " +
        "reports/ directory whose runs are all incomplete is a real state " +
        "of the world, not a bad argument.",
    );
  }
  writeOutput((a["out"] as string | null) ?? null, dumps(out, { indent: 2 }) + "\n");
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
