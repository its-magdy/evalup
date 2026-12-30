// Read a finished run and say, in an exit code, whether it may merge: a 1:1 port of gate.py
// (docs/ts-port-handoff.md, stage 2b-C). The Python module's docstring is the documentation (and its --help text);
// each function here names its Python twin.
//
// Where the port differs in form, not in result:
//   - A count is an int of any size (_pyjson gives a bigint past 2^53 - 1), and Python's bool is an int: the
//     arithmetic on counts goes through intOf/intAdd/intSub, which follow Python's.
//   - `map(str, x)` over a value that is not a list iterates it as Python would (a str by code point, a dict by
//     key) and raises Python's TypeError for one that is not iterable, through pyIter.
//   - run_cases --verify is started with _common.scriptArgv(<scripts>/run_cases.ts) (stage 3). Messages keep the
//     run_cases.py wording.
import { readFileSync, readdirSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import * as re from "./_pyre.ts";
import {
  isMain,
  MATRIX_KEY_OF_LAYER,
  RUN_ID_RE,
  closesGate,
  addVersionFlag,
  die,
  loadObject,
  osErrorStr,
  osPath,
  requireRange,
  scoringComparison,
  scoringHint,
  scriptArgv,
  spawnEnv,
  unsafeCaseId,
  printStdout,
} from "./_common.ts";
import {
  type JsonValue,
  PyDict,
  PyTypeError,
  PyValueError,
  compareCodePoints,
  dumps,
  get,
  isBool,
  isDict,
  isInt,
  isNumber,
  items,
  keys,
  loads,
  pyEq,
  pyLess,
  pyTypeName,
  truthy,
} from "./_pyjson.ts";
import { type PyFloatValue, fmt, float, trueDiv } from "./_pynum.ts";
import { cpArray, cpLen, cpSlice, decodeTextFile, pyRepr, pyStr, sortedStrs } from "./_pystr.ts";
import { UNDECODED } from "./_reply.ts";

const PASS = "pass";
const FAIL = "fail";
const UNSCORED = "unscored";
const SKIPPED = "skipped";

type Int = number | bigint;

/** A Python int's value: a bool is 0 or 1. */
function intOf(x: unknown): Int {
  if (isBool(x)) return x ? 1 : 0;
  return x as Int;
}

/** A bigint back to a number when it fits, as _pyjson's value model has it. */
function norm(x: bigint): Int {
  return x >= BigInt(Number.MIN_SAFE_INTEGER) && x <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(x) : x;
}

/** a + b over Python ints. */
function intAdd(a: unknown, b: unknown): Int {
  const x = intOf(a);
  const y = intOf(b);
  if (typeof x === "bigint" || typeof y === "bigint") return norm(BigInt(x) + BigInt(y));
  const s = x + y;
  return Number.isSafeInteger(s) ? s : norm(BigInt(x) + BigInt(y));
}

/** a - b over Python ints. */
function intSub(a: unknown, b: unknown): Int {
  const x = intOf(a);
  const y = intOf(b);
  if (typeof x === "bigint" || typeof y === "bigint") return norm(BigInt(x) - BigInt(y));
  const s = x - y;
  return Number.isSafeInteger(s) ? s : norm(BigInt(x) - BigInt(y));
}

/** iter(x) for a parsed JSON value: a list's items, a str's code points, a dict's keys; else Python's TypeError. */
function pyIter(x: unknown): unknown[] {
  if (Array.isArray(x)) return x;
  if (typeof x === "string") return cpArray(x);
  if (isDict(x)) return keys(x as PyDict);
  throw new PyTypeError(`'${pyTypeName(x)}' object is not iterable`);
}

/** x in (0, None): Python's `in` compares with ==, so False and 0.0 are 0 too. */
function inZeroOrNone(x: unknown): boolean {
  return x === null || x === undefined || pyEq(x, 0);
}

/** latest_run. */
export function latestRun(reportsDir: string, mode: string | null): string {
  if (!osPath.isdir(reportsDir)) die(`bad input: ${reportsDir}: not a directory`);
  const runs: [string, string][] = [];
  for (const name of readdirSync(reportsDir)) {
    const match = RUN_ID_RE.fullmatch(name);
    if (!match || (mode && match.group(1) !== mode)) continue;
    if (osPath.isfile(osPath.join(reportsDir, name, "results.json"))) {
      runs.push([match.group(2) as string, name]);
    }
  }
  if (runs.length === 0) {
    const wanted = mode ? `${mode} ` : "";
    die(
      `bad input: ${reportsDir}: no ${wanted}run directory holding a ` +
        "results.json -- a run id is <mode>-<YYYYMMDDTHHMMSSZ>",
    );
  }
  let best = runs[0] as [string, string];
  for (const run of runs.slice(1)) {
    const c = compareCodePoints(run[0], best[0]);
    if (c > 0 || (c === 0 && compareCodePoints(run[1], best[1]) > 0)) best = run;
  }
  return osPath.join(reportsDir, best[1]);
}

const REQUIRED_COUNTS = ["n", "passes", "failures", "gating_failures"] as const;
// May be absent (an older run), but never a string or a float.
const OPTIONAL_COUNTS = ["unscored", "skipped", "scorer_errors", "repeated_5xx", "unsettled_traces"] as const;

/** count. */
function count(summary: PyDict, key: string): Int {
  const value = get(summary, key);
  return isInt(value) ? value : 0;
}

/** is_count. */
function isCount(value: unknown): value is Int {
  return isInt(value) && value >= 0;
}

/** malformed_counts: a count that is absent or not an int closes the gate; it is never 0. */
function malformedCounts(summary: PyDict): string[] {
  const bad: string[] = [];
  for (const key of [...REQUIRED_COUNTS, ...OPTIONAL_COUNTS]) {
    const value = get(summary, key);
    if (value === null && (OPTIONAL_COUNTS as readonly string[]).includes(key)) continue;
    if (!isInt(value) || value < 0) bad.push(`summary.${key} is ${pyRepr(value)}, not a count`);
  }
  return bad;
}

/** subprocess.run's TimeoutExpired, as str() words it. */
class TimeoutExpired extends Error {
  override name = "TimeoutExpired";
}

/** verify_reasons: run_cases.py --verify, as a subprocess like every scorer call here. */
export function verifyReasons(runDir: string): string[] {
  const runner = osPath.join(osPath.dirname(osPath.abspath(import.meta.path)), "run_cases.ts");
  let proc: { returncode: number; stdout: string };
  let payload: JsonValue;
  try {
    const argv = [...scriptArgv(runner), "--verify", runDir];
    let child: ReturnType<typeof Bun.spawnSync>;
    try {
      child = Bun.spawnSync(argv, {
        ...spawnEnv(),
        stdin: "inherit",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 120_000,
        killSignal: "SIGKILL",
      });
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorStr(e, argv[0] as string) });
    }
    if (child.exitedDueToTimeout) {
      throw new TimeoutExpired(`Command '${pyRepr(argv)}' timed out after 120 seconds`);
    }
    // text=True: stdout, then stderr, decoded strictly with universal newlines; either can raise.
    const stdout = decodeTextFile(child.stdout as Uint8Array);
    decodeTextFile(child.stderr as Uint8Array);
    // A child a signal killed has no exit code (Python's returncode is -signum); only `== 0` is read below.
    proc = { returncode: child.exitCode ?? -1, stdout };
    payload = loads(proc.stdout);
  } catch (e) {
    const pyText = (e as { pyText?: unknown }).pyText;
    let text: string;
    if (typeof pyText === "string") text = pyText;
    else if (e instanceof PyValueError || e instanceof TimeoutExpired) text = e.message;
    else throw e;
    return [`evalup run-cases --verify could not check ${runDir}: ${text}`];
  }
  if (proc.returncode === 0) return [];
  const obj = isDict(payload) ? payload : new PyDict();
  const itemsFound = get(obj, "missing_artifacts");
  const detail = truthy(itemsFound)
    ? pyIter(itemsFound).map(pyStr).join("; ")
    : pyStr(truthy(obj) ? get(obj, "error") : payload);
  return [`the run directory fails evalup run-cases --verify: ${detail}`];
}

/** describe: "<case id> (<failed layers>)", the form every named failure takes. */
function describe(row: PyDict): string {
  const layers = get(row, "layers");
  const failed = isDict(layers)
    ? sortedStrs(items(layers).filter(([, verdict]) => verdict === FAIL).map(([name]) => name))
    : [];
  return `${pyStr(get(row, "case_id"))} (${failed.join(", ") || "no failed layer"})`;
}

/** gating_fail_rows. */
function gatingFailRows(results: PyDict): PyDict[] {
  const rows = get(results, "cases");
  return (Array.isArray(rows) ? rows : []).filter(
    (row): row is PyDict => isDict(row) && closesGate(row),
  );
}

/** capped. */
export function capped(named: string[], limit = 5): string[] {
  const more = named.length - limit;
  return [...named.slice(0, limit), ...(more > 0 ? [`and ${more} more`] : [])];
}

const LISTED_SHOWN = 20;

/** The failures the gate does not count, as "<case id> (<failed layers>)", display only (#313). A sealed run names none,
 * and a canary's is left out, as it is of the counts. */
export function notGatingFailures(runDir: string, results: PyDict): string[] {
  if (sealed(results)) return [];
  const rows = get(results, "cases");
  const named: string[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isDict(row) || get(row, "verdict") !== FAIL || closesGate(row)) continue;
    const caseId = get(row, "case_id");
    if (typeof caseId !== "string" || unsafeCaseId(caseId) !== null) continue;
    const doc = caseVerdict(runDir, caseId);
    if (doc !== null && (truthy(get(doc, "canary")) || get(doc, "holdout") === true)) continue;
    named.push(asData(describe(row)));
  }
  return capped(named, LISTED_SHOWN);
}

/** Does any case of the run gate? From its rows; a sealed case has none and a canary's is `gating: false`. */
function anyGates(results: PyDict): boolean {
  const rows = get(results, "cases");
  return (Array.isArray(rows) ? rows : []).some((row) => isDict(row) && truthy(get(row, "gating")));
}

/** gating_rows: the first few gating failures, as "<case id> (<failed layers>)". */
function gatingRows(results: PyDict, limit = 5): string[] {
  return capped(gatingFailRows(results).map(describe), limit);
}

// -- --baseline (#40): a gate policy over verdicts already written ----------

/** resolve_baseline: a run directory, or a baseline.json pointer (pin_baseline.py's). */
function resolveBaseline(path: string): string {
  if (osPath.isdir(path)) return path;
  if (osPath.isfile(path)) {
    const runId = get(loadObject(path), "run_id");
    if (typeof runId !== "string" || !RUN_ID_RE.fullmatch(runId)) {
      die(
        `bad input: --baseline ${path}: run_id is ${pyRepr(runId)}, not a ` +
          "run id (<mode>-<YYYYMMDDTHHMMSSZ>)",
      );
    }
    return osPath.join(osPath.dirname(osPath.abspath(path)), runId);
  }
  die(`bad input: --baseline ${path}: not a run directory or a ` + "baseline.json pointer");
}

/** The layers a row or a repeat gave this verdict. */
function layersWith(layers: unknown, wanted: string): Set<string> {
  if (!isDict(layers)) return new Set();
  const out = new Set<string>();
  for (const [name, layer] of items(layers as PyDict)) {
    if ((isDict(layer) ? get(layer, "verdict") : layer) === wanted) out.add(name);
  }
  return out;
}

/** failed_layers: the layers a row or a repeat failed. */
function failedLayers(layers: unknown): Set<string> {
  return layersWith(layers, FAIL);
}

type Trial = [verdict: string, failed: Set<string>, passed: Set<string>];

/** Every repeat one run holds for one case, as (verdict, layers); the row stands for a case with none recorded. */
function caseRepeats(runDir: string, row: PyDict): [JsonValue, JsonValue][] {
  const caseId = get(row, "case_id");
  if (typeof caseId === "string" && unsafeCaseId(caseId) === null) {
    const path = osPath.join(runDir, "cases", caseId, "verdict.json");
    if (osPath.isfile(path)) {
      const repeats = get(loadObject(path), "repeats");
      if (Array.isArray(repeats) && repeats.length > 0) {
        return repeats.filter((r): r is PyDict => isDict(r)).map((r) => [get(r, "verdict"), get(r, "layers")]);
      }
    }
  }
  return [[get(row, "verdict"), get(row, "layers")]];
}

/** case_trials: the pass/fail trials among a case's repeats, with the layers each failed and passed. */
function caseTrials(repeats: [JsonValue, JsonValue][]): Trial[] {
  const out: Trial[] = [];
  for (const [verdict, layers] of repeats) {
    if (verdict === PASS || verdict === FAIL) out.push([verdict, failedLayers(layers), layersWith(layers, PASS)]);
  }
  return out;
}

/** sealed. */
function sealed(results: PyDict): boolean {
  const summary = get(results, "summary");
  const holdout = isDict(summary) ? get((truthy(summary) ? summary : new PyDict()), "holdout") : null;
  return get(results, "mode") === "holdout" || isDict(holdout);
}

// -- infra cases' recorded error, for the reader (round 3, F-306) -------------

const INFRA_VERDICTS = ["infra_error", "infra_incomplete"];
const EXCERPT_CASES = 3;
const EXCERPT_CHARS = 160;

/** as_data: untrusted app text made one inert line -- every control character (C0, DEL, C1), line or paragraph
 * separator and bidi control becomes a space, runs of spaces one, `##[` becomes `# #[` and `::` `: :` (CI workflow
 * commands), cut at `limit` code points. Never interpreted. */
export function asData(text: string, limit = EXCERPT_CHARS): string {
  const chars = cpArray(text).map((c) => {
    const cp = c.codePointAt(0) as number;
    const control = cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029 ||
      cp === 0x200e || cp === 0x200f || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069);
    return control ? " " : c;
  });
  const out: string[] = [];
  for (const c of chars) if (!(c === " " && (out.length === 0 || out.at(-1) === " "))) out.push(c);
  // GitHub Actions reads `::command::` at a line's start and the legacy `##[command]` anywhere in it: break both.
  let line = out.join("").trimEnd().split("##[").join("# #[");
  while (line.includes("::")) line = line.split("::").join(": :");
  return cpLen(line) > limit ? cpSlice(line, 0, limit - 1) + "\u2026" : line;
}

/** The response.json an infra case's error is in: the failed turn's for a conversation, else the case's. */
function infraResponse(runDir: string, row: PyDict): JsonValue {
  const caseId = get(row, "case_id") as string;
  const turn = get(row, "failed_turn");
  const paths = isInt(turn) && !isBool(turn) ? [osPath.join(runDir, "cases", caseId, "turns", String(turn), "response.json")]
    : [];
  paths.push(osPath.join(runDir, "cases", caseId, "response.json"));
  for (const path of paths) {
    if (!osPath.isfile(path)) continue;
    try {
      return loads(decodeTextFile(readFileSync(path)));
    } catch {
      return null;
    }
  }
  return null;
}

/** What a response.json says went wrong: the runner's `error` (an HTTP status, a crash, an exception's text) and
 * the app's own body `error` (an exec shim's or an http error body's), labelled, as data. */
function errorText(response: JsonValue): string {
  if (!isDict(response)) return "no readable response.json";
  const parts: string[] = [];
  const error = get(response, "error");
  if (typeof error === "string" && error) parts.push(`error: ${error}`);
  const body = get(response, "body");
  let app: JsonValue = isDict(body) ? get(body, "error") : null;
  if (isDict(app)) app = get(app, "message") ?? dumps(app, { ensureAscii: false });
  if (typeof app === "string" && app) parts.push(`app error: ${app}`);
  return parts.length > 0 ? parts.join("; ") : "no error text in response.json";
}

/** What the run's manifest.yaml records as `data_may_contain_pii` (runner contract SS10): false, true, or null for
 * null, an old run without the key, or no readable manifest. Only false lets an infra case's error text reach stdout
 * (a CI log). */
function piiRecorded(runDir: string): boolean | null {
  const path = osPath.join(runDir, "manifest.yaml");
  if (!osPath.isfile(path)) return null;
  try {
    const manifest = loads(decodeTextFile(readFileSync(path)));
    const value = isDict(manifest) ? get(manifest, "data_may_contain_pii") : null;
    return value === false || value === true ? value : null;
  } catch {
    return null;
  }
}

/** The runner-authored head of a response.json `error`: what follows it may be the app's. */
const RUNNER_ERROR_HEAD = re.compile(
  // run_cases.ts's EXEC_ERROR_REPLY is whole: the app's text is in the body, never in it.
  String.raw`HTTP \d{3}$|the command exited 0 with an error and no answer$|` +
    String.raw`(?:the command (?:exited -?\d+|killed by signal \d+)|timed out after [0-9.]+s` +
    String.raw`(?:; killed its process group(?=; evalup failed to read its ))?)` +
    // evalup's own failed read of the command's output (_exec.ts readFailures), right after: no app text in it.
    String.raw`(?:; evalup failed to read its (?:stdout|stderr) \([^()]*\), so this may not be its own failure)*`,
);

/** What the runner itself recorded about an infra case, with no app text: the runner-authored head of `error` (an
 * HTTP status, "the command exited N", "timed out after Ns"), else the recorded status, and whether it crashed. The
 * rest of `error` (a stderr tail, an exception's message) and the body are the app's and stay withheld. */
export function runnerDiagnostic(response: JsonValue): string {
  if (!isDict(response)) return "no readable response.json";
  const parts: string[] = [];
  const error = get(response, "error");
  const head = typeof error === "string" ? RUNNER_ERROR_HEAD.match(error) : null;
  const status = get(response, "status");
  if (head) parts.push(head.group());
  else if (isInt(status) && !isBool(status)) parts.push(`HTTP ${String(status)}`);
  if (get(response, "crashed") === true) parts.push("crashed");
  return parts.length > 0 ? parts.join(", ") : "no runner diagnostic";
}

export const PII_HINT = "set data.may_contain_pii: false in adapter.yaml to see the app's error text";

/** Why evalup could not read an infra_incomplete case's trace or decode its reply, from verdict.json, or null. The
 * runner's own words, with no app text in them (of a declared charset, only _reply.charsetToken's characters); any
 * other layer's reason may quote the app and is left out. */
function unreadTrace(runDir: string, row: PyDict): string | null {
  const path = osPath.join(runDir, "cases", get(row, "case_id") as string, "verdict.json");
  if (!pyEq(get(row, "verdict"), "infra_incomplete") || !osPath.isfile(path)) return null;
  try {
    const verdict = loads(decodeTextFile(readFileSync(path)));
    const layers = isDict(verdict) ? get(verdict, "layers") : null;
    for (const layer of isDict(layers) ? layers.values() : []) {
      const reason = isDict(layer) ? get(layer, "reason") : null;
      if (typeof reason === "string" && (reason.startsWith("evalup normalize-trace reports status ") ||
        reason.startsWith(`${UNDECODED}: `))) return reason;
    }
  } catch {
    // An unreadable verdict.json is --verify's to report.
  }
  return null;
}

/** infra_excerpts: "<case id> -- <what its response.json says>" for the first few infra cases, display only (the
 * verdicts, rates and the gate are untouched). Unless the manifest records `data_may_contain_pii: false`, only the
 * runner's own diagnostic is shown, and once, a hint to declare it when it is undeclared. None for a sealed run: its
 * case directories stay closed. */
export function infraExcerpts(runDir: string, results: PyDict): string[] {
  if (sealed(results)) return [];
  const rows = get(results, "cases");
  const infra = (Array.isArray(rows) ? rows : []).filter((row): row is PyDict => isDict(row) &&
    INFRA_VERDICTS.includes(get(row, "verdict") as string) && typeof get(row, "case_id") === "string" &&
    unsafeCaseId(get(row, "case_id") as string) === null);
  if (infra.length === 0) return [];
  const pii = piiRecorded(runDir);
  const lines = infra.slice(0, EXCERPT_CASES).map((row) => {
    const unread = unreadTrace(runDir, row);
    if (unread !== null) return `${pyStr(get(row, "case_id"))} \u2014 ${asData(unread)}`;
    const response = infraResponse(runDir, row);
    return `${pyStr(get(row, "case_id"))} \u2014 ` + (pii === false ? asData(errorText(response))
      : `${asData(runnerDiagnostic(response))}; app error text withheld (data.may_contain_pii is not false)`);
  });
  if (infra.length > EXCERPT_CASES) lines.push(`and ${infra.length - EXCERPT_CASES} more case(s)`);
  if (pii === null) lines.push(PII_HINT);
  return lines;
}

// -- passing cases whose answer no check scored, for the reader (round 3, F-316) --

const NOT_APPLICABLE = "n/a";

/** One repeat's (or one results.json row's) `answer` layers, a conversation's per turn (`t1.answer`): whether one
 * scored `pass`, and whether the case declares an answer expectation at all (else each is `n/a`). */
function answerState(layers: unknown): { scored: boolean; declared: boolean } {
  const verdicts = isDict(layers)
    ? items(layers as PyDict).filter(([name]) => name === "answer" || name.endsWith(".answer"))
      .map(([, layer]) => (isDict(layer) ? get(layer, "verdict") : layer))
    : [];
  return { scored: verdicts.includes(PASS), declared: verdicts.some((v) => v !== null && v !== NOT_APPLICABLE) };
}

/** A case's verdict.json, or null when it cannot be read: display only, so it never ends the gate. */
function caseVerdict(runDir: string, caseId: string): PyDict | null {
  try {
    const doc = loads(decodeTextFile(readFileSync(osPath.join(runDir, "cases", caseId, "verdict.json"))));
    return isDict(doc) ? doc : null;
  } catch {
    return null;
  }
}

/** answer_unchecked: one line on how many of the passing cases the counts line reports had no answer check scored in
 * some repeat, or null for none. Display only: the counts, the verdicts and the gate are untouched. A pass needs only
 * one scored layer (runner contract SS10), so a tool-only case passes with nothing wrong; the line splits those off.
 * Canaries are left out, as they are of the counts. `canary` and the repeats are in each case's verdict.json; without
 * one the results.json row stands for the case, unless it may be a canary's, and the count is a floor. A sealed run's
 * case directories stay closed, and results.json names none of its cases: null. */
export function answerUnchecked(runDir: string, results: PyDict): string | null {
  if (sealed(results)) return null;
  const summary = get(results, "summary");
  const canaries = isDict(summary) ? get(summary, "canaries") : null;
  const noCanary = isDict(canaries) && pyEq(get(canaries, "n"), 0);
  const rows = get(results, "cases");
  let expected = 0;
  let none = 0;
  let someRepeats = 0;
  let floor = false;
  let unread = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isDict(row) || get(row, "verdict") !== PASS) continue;
    const caseId = get(row, "case_id");
    const doc = typeof caseId === "string" && unsafeCaseId(caseId) === null ? caseVerdict(runDir, caseId) : null;
    if (doc === null) {
      floor = true;
      if (!noCanary && !truthy(get(row, "gating"))) {
        unread += 1;
        continue;
      }
    } else if (truthy(get(doc, "canary"))) continue;
    const repeats = doc === null ? null : get(doc, "repeats");
    const states = Array.isArray(repeats) && repeats.length > 0
      ? repeats.map((r) => answerState(isDict(r) ? get(r, "layers") : null))
      : [answerState(get(doc ?? row, "layers"))];
    if (states.every((s) => s.scored)) {
      if (doc === null) unread += 1; // the row is the first repeat's alone
      continue;
    }
    if (states.some((s) => s.scored)) someRepeats += 1;
    if (states.some((s) => s.declared)) expected += 1;
    else none += 1;
  }
  const n = expected + none;
  if (n === 0) {
    return unread === 0 ? null : `cannot tell whether ${unread} passing case(s) had an answer check scored: no readable ` +
      "verdict.json (canaries may be among them)";
  }
  const parts: string[] = [];
  if (expected) {
    parts.push(`${expected} with an answer or rubric expectation left unscored`);
  }
  if (none) parts.push(`${none} checked only another way (tools, route, result or HTTP status)`);
  return `${floor ? "at least " : ""}${n} of ${pyStr(isDict(summary) ? get(summary, "passes") : null)} passing ` +
    `case(s) had no answer check scored${someRepeats ? `, ${someRepeats} of them only in some repeats` : ""} ` +
    `(canaries not counted): ${parts.join("; ")}`;
}

export interface Baseline {
  runs: string[];
  trials: Map<string, Trial[]>;
  /** The cases that a repeat of a baseline run left `unscored`. */
  unscored: Set<string>;
  /** Each baseline run's case ids, with the hashes its manifest records for them. */
  cases: { run: string; hashes: Map<string, CaseHashes> }[];
  warnings: string[];
  run_dir: string;
}

interface CaseHashes {
  /** `content_sha256`: the case without `notes` and `review`. Null in a run made before the field (#303). */
  content: string | null;
  /** `sha256`: the whole case. */
  whole: string | null;
}

/** The hashes a run's manifest.yaml records per case, for each case in its rows or its manifest; null ones where it
 * records none, or cannot be read. */
function caseHashes(runDir: string, results: PyDict): Map<string, CaseHashes> {
  const out = new Map<string, CaseHashes>();
  const rows = get(results, "cases");
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = isDict(row) ? get(row, "case_id") : null;
    if (typeof id === "string") out.set(id, { content: null, whole: null });
  }
  const path = osPath.join(runDir, "manifest.yaml");
  if (!osPath.isfile(path)) return out;
  let listed: JsonValue = null;
  try {
    const manifest = loads(decodeTextFile(readFileSync(path)));
    listed = isDict(manifest) ? get(manifest, "cases") : null;
  } catch {
    return out; // An unreadable manifest.yaml is --verify's to report.
  }
  const text = (value: JsonValue): string | null => (typeof value === "string" && value ? value : null);
  for (const entry of Array.isArray(listed) ? listed : []) {
    const id = isDict(entry) ? get(entry, "id") : null;
    if (!isDict(entry) || typeof id !== "string") continue;
    out.set(id, { content: text(get(entry, "content_sha256")), whole: text(get(entry, "sha256")) });
  }
  return out;
}

interface CaseChanges {
  changed: string[];
  maybe: string[];
  added: string[];
  /** The cases with a baseline that could not be compared, and the runs whose manifest gives no hash for one. */
  unchecked: string[];
  unhashed: string[];
}

/** The cases of this run that are not the baseline's, though both runs carry one `dataset_version` (#303). Listed, never
 * gating: a hash says that a case was edited, not whether the edit weakened it. Matched by id, so order says nothing; a
 * baseline case this run lacks may only be unselected, and is not mentioned. A run made before `content_sha256` has the
 * whole case's hash alone: an equal one proves the case unchanged, a different one may be a note's. */
function caseChanges(results: PyDict, baseline: Baseline): CaseChanges {
  const out: CaseChanges = { changed: [], maybe: [], added: [], unchecked: [], unhashed: [] };
  const mine = caseHashes(baseline.run_dir, results);
  const unhashed = new Set<string>();
  const rows = (Array.isArray(get(results, "cases")) ? get(results, "cases") as JsonValue[] : [])
    .filter((row): row is PyDict => isDict(row) && typeof get(row, "case_id") === "string");
  // Passing first: a long list is cut in the text, and a weakened case that passes is the one nothing else names.
  const passing = (row: PyDict): boolean => get(row, "verdict") === PASS;
  for (const row of [...rows.filter(passing), ...rows.filter((r) => !passing(r))]) {
    const id = get(row, "case_id") as string;
    const now = mine.get(id) as CaseHashes;
    let [found, changed, maybe, unchecked] = [false, false, false, false];
    for (const { run, hashes } of baseline.cases) {
      const then = hashes.get(id);
      if (then === undefined) continue;
      found = true;
      if (then.content !== null && now.content !== null) changed ||= then.content !== now.content;
      else if (then.whole !== null && now.whole !== null) maybe ||= then.whole !== now.whole;
      else {
        unchecked = true;
        unhashed.add(then.whole === null ? run : pyStr(get(results, "run_id")));
      }
    }
    const text = asData(`${id} (${pyStr(get(row, "verdict"))})`);
    if (!found) out.added.push(text);
    else if (changed) out.changed.push(text);
    else if (maybe) out.maybe.push(text);
    else if (unchecked) out.unchecked.push(text);
  }
  out.unhashed = [...unhashed];
  return out;
}

/** load_baselines: the baseline runs' trials, or exit 2 on a baseline that cannot be one. */
export function loadBaselines(paths: string[], results: PyDict, verify: boolean, runDir: string): Baseline {
  const currentDir = runDir;
  if (sealed(results)) {
    die(
      "bad input: --baseline cannot gate a run holding sealed holdout " +
        "cases: they have no per-case row in results.json to compare, " +
        "so a regression among them could not be seen",
    );
  }
  const runs: string[] = [];
  const trials = new Map<string, Trial[]>();
  const unscored = new Set<string>();
  const cases: Baseline["cases"] = [];
  const warnings: string[] = [];
  for (const path of paths) {
    const baseDir = resolveBaseline(path);
    const resultsPath = osPath.join(baseDir, "results.json");
    if (!osPath.isfile(resultsPath)) {
      die(`bad input: --baseline ${path}: ${baseDir} holds no ` + "results.json");
    }
    const base = loadObject(resultsPath);
    const runId = get(base, "run_id");
    const summary = get(base, "summary");
    const status = isDict(summary) ? get(summary, "status") : null;
    if (status !== "ok" || !inZeroOrNone(get(base, "exit_code"))) {
      die(
        `bad input: --baseline ${pyRepr(runId)}: status ${pyRepr(status)}, exit ` +
          `code ${pyRepr(get(base, "exit_code"))} -- a run that did not finish ` +
          "clean is not quotable, so it is not a baseline",
      );
    }
    if (typeof runId !== "string" || !RUN_ID_RE.fullmatch(runId)) {
      die(`bad input: --baseline ${path}: results.json's run_id is ` + `${pyRepr(runId)}, not a run id`);
    }
    if (pyEq(runId, get(results, "run_id")) || runs.includes(runId)) {
      die(`bad input: --baseline ${pyRepr(runId)} is the run being gated, ` + "or was passed twice");
    }
    if (sealed(base)) {
      die(`bad input: --baseline ${pyRepr(runId)} holds sealed holdout ` + "cases, which have no per-case row to compare");
    }
    const [comparable, mismatch, warning] = scoringComparison(base, results);
    if (!comparable) {
      die(`bad input: --baseline ${pyRepr(runId)} is not comparable to this ` + `run -- ${pyStr(mismatch)}. ${scoringHint(base, results)}`);
    }
    if (!pyEq(get(base, "dataset_version"), get(results, "dataset_version"))) {
      die(
        `bad input: --baseline ${pyRepr(runId)} is not comparable to this ` +
          `run -- dataset_version: baseline ` +
          `${pyRepr(get(base, "dataset_version"))}, this run ` +
          `${pyRepr(get(results, "dataset_version"))}`,
      );
    }
    if (warning) warnings.push(warning);
    if (verify) {
      const problems = verifyReasons(baseDir);
      if (problems.length > 0) die(`bad input: --baseline ${pyRepr(runId)}: ` + problems.join("; "));
    }
    const rows = get(base, "cases");
    for (const row of Array.isArray(rows) ? rows : []) {
      if (isDict(row) && typeof get(row, "case_id") === "string") {
        const caseId = get(row, "case_id") as string;
        if (!trials.has(caseId)) trials.set(caseId, []);
        const repeats = caseRepeats(baseDir, row);
        (trials.get(caseId) as Trial[]).push(...caseTrials(repeats));
        if (repeats.some(([verdict]) => verdict === UNSCORED)) unscored.add(caseId);
      }
    }
    cases.push({ run: runId, hashes: caseHashes(baseDir, base) });
    runs.push(runId);
  }
  return { runs, trials, unscored, cases, warnings, run_dir: currentDir };
}

/** standing: a case's standing in the baseline, from its pass/fail trials. */
function standing(trials: Trial[]): string {
  if (trials.length === 0) return "unknown";
  if (trials.every(([verdict]) => verdict === PASS)) return "reliable";
  return trials.every(([verdict]) => verdict === FAIL) ? "failing" : "flaky";
}

/** The gating cases that passed every baseline trial and have no pass/fail verdict now (#297), as
 * "<case id> (<why>) [n/n baseline trials passed]": `lost` closes the gate, `excused` is only listed. Excused is a case
 * this run chose not to score or could not: one skipped before it was sent; an infra case, which is --max-infra-rate's
 * (and a repeated 5xx stays infra); one that a baseline trial passed only with a layer switched off for the whole run
 * (summary.unscorable_layers: --layer, the profile's matrix, an adapter with no trace -- never a row that alone reads
 * `unscorable`, as one with a reused trace id does); and one the baseline itself left unscored in some repeat. A case with
 * no row was not selected, and says nothing either way. */
function lostVerdicts(results: PyDict, baseline: Baseline): { lost: string[]; excused: string[]; trials: number[] } {
  const lost: string[] = [];
  const excused: string[] = [];
  const trials: number[] = [];
  const summary = get(results, "summary");
  const listed = isDict(summary) ? get(summary, "unscorable_layers") : null;
  const offKeys = new Set<unknown>(Array.isArray(listed) ? listed : []);
  const base = (name: string): string => name.slice(name.lastIndexOf(".") + 1); // a conversation's `t1.answer`
  // http and loops score nothing on their own (runner contract SS10's rollup, rule 5).
  const graded = (name: string): boolean => !["http", "loops"].includes(base(name));
  const turnOf = (name: string): number => Number(name.startsWith("t") ? name.slice(1, Math.max(1, name.indexOf("."))) : 0);
  // `loops` has no matrix key, so it is listed only when the whole run read no trace. authz needs one too, and an
  // unscored route there means the adapter has nowhere else to read it from; neither is in the list.
  const traceless = offKeys.has("loops");
  const rows = get(results, "cases");
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isDict(row) || !truthy(get(row, "gating"))) continue;
    const verdict = get(row, "verdict");
    const caseId = get(row, "case_id");
    if (verdict === PASS || verdict === FAIL || typeof caseId !== "string") continue;
    const found = baseline.trials.get(caseId) ?? [];
    if (standing(found) !== "reliable") continue;
    const passed = new Set(found.flatMap(([, , names]) => [...names]).filter(graded));
    const now = layersWith(get(row, "layers"), PASS);
    const unscoredNow = layersWith(get(row, "layers"), UNSCORED);
    const isOff = (name: string): boolean => offKeys.has(get(MATRIX_KEY_OF_LAYER, base(name), base(name))) ||
      (traceless && ["authz", "routing"].includes(base(name)) && unscoredNow.has(name));
    // Without the layers that are off, would this trial still have passed? It needs a graded pass, and a conversation
    // needs one on its final turn (SS7.1, finalTurnCertifies).
    const restsOnOff = ([, , names]: Trial): boolean => {
      const last = Math.max(0, ...[...names].map(turnOf));
      return [...names].some((name) => graded(name) && isOff(name)) &&
        ![...names].some((name) => graded(name) && !isOff(name) && turnOf(name) === last);
    };
    const gone = sortedStrs([...passed].filter((name) => !isOff(name) && !now.has(name)));
    let why: string | null = null;
    if (verdict === SKIPPED || INFRA_VERDICTS.includes(verdict as string)) why = verdict as string;
    else if (found.some(restsOnOff)) {
      why = `switched off in this run: ${sortedStrs([...passed].filter(isOff)).join(", ")}`;
    } else if (baseline.unscored.has(caseId)) why = "unscored in some baseline repeat too";
    const text = `${caseId} (${why ?? (gone.length > 0 ? `no verdict on ${gone.join(", ")}` : pyStr(verdict))}) ` +
      `[${found.length}/${found.length} baseline trials passed]`;
    if (why === null) {
      lost.push(text);
      trials.push(found.length);
    } else excused.push(text);
  }
  return { lost, excused, trials };
}

/** baseline_reasons: (reasons, facts) for the relative rule. */
function baselineReasons(results: PyDict, gating: Int, baseline: Baseline): [string[], PyDict<unknown>] {
  const groups = new Map<string, string[]>([
    ["reliable", []],
    ["unknown", []],
    ["flaky", []],
    ["failing", []],
    ["new_layer", []],
  ]);
  const g = (name: string): string[] => groups.get(name) as string[];
  const rows = gatingFailRows(results);
  const counts: number[] = [];
  for (const row of rows) {
    const caseId = get(row, "case_id");
    const found = typeof caseId === "string" ? (baseline.trials.get(caseId) ?? []) : [];
    const passed = found.filter(([verdict]) => verdict === PASS).length;
    let group = standing(found);
    // An excuse covers the layers the baseline saw fail, not the case: a case flaky on `routing` that now fails
    // `authz` has a new failure. The layers failing now are every repeat's, not only the row's.
    const now = failedLayers(get(row, "layers"));
    for (const [, layers] of caseTrials(caseRepeats(baseline.run_dir, row))) for (const l of layers) now.add(l);
    const seen = new Set<string>();
    for (const [, layers] of found) for (const l of layers) seen.add(l);
    const fresh = sortedStrs([...now].filter((l) => !seen.has(l)));
    if ((group === "flaky" || group === "failing") && fresh.length > 0) group = "new_layer";
    if (found.length > 0) counts.push(found.length);
    g(group).push(
      `${describe(row)} [${passed}/${found.length} baseline trials passed` +
        (group === "new_layer" ? `; never failed ${fresh.join(", ")} there` : "") +
        "]",
    );
  }
  const { lost, excused, trials: lostTrials } = lostVerdicts(results, baseline);
  counts.push(...lostTrials);
  const reasons: string[] = [];
  if (g("reliable").length > 0) {
    reasons.push(
      `${g("reliable").length} regression(s): passed every baseline trial, fail ` +
        `now: ${capped(g("reliable")).join("; ")}`,
    );
  }
  if (g("unknown").length > 0) {
    reasons.push(
      `${g("unknown").length} gating failure(s) with no pass/fail verdict in the baseline ` +
        "(new, or never scored there -- not known to be flaky, so they " +
        `gate): ${capped(g("unknown")).join("; ")}`,
    );
  }
  if (g("new_layer").length > 0) {
    reasons.push(
      `${g("new_layer").length} gating failure(s) on a layer the case never failed in the ` +
        "baseline (flaky or failing there on other layers only): " +
        `${capped(g("new_layer")).join("; ")}`,
    );
  }
  if (lost.length > 0) {
    reasons.push(
      `${lost.length} gating case(s) passed every baseline trial and got no pass or fail in this run: ` +
        capped(lost).join("; "),
    );
  }
  if (!pyEq(rows.length, gating)) {
    // The rows are what this rule reads; the count is what the default rule reads. A gap means one of them was not
    // written by the runner.
    reasons.push(
      `results.json's case rows hold ${rows.length} gating ` + `failure(s), summary.gating_failures says ${gating}`,
    );
  }
  const facts = new PyDict<unknown>();
  facts.set("runs", baseline.runs);
  facts.set("regressions", g("reliable"));
  facts.set("no_baseline_verdict", g("unknown"));
  facts.set("new_layer_failures", g("new_layer"));
  facts.set("flaky_excused", g("flaky"));
  facts.set("failing_excused", g("failing"));
  facts.set("lost_verdicts", lost);
  facts.set("lost_verdicts_excused", excused);
  const changes = caseChanges(results, baseline);
  facts.set("changed_cases", changes.changed);
  facts.set("maybe_changed_cases", changes.maybe);
  facts.set("new_cases", changes.added);
  facts.set("unchecked_cases", changes.unchecked);
  facts.set("unchecked_runs", changes.unhashed);
  facts.set("min_trials", counts.length > 0 ? Math.min(...counts) : 0);
  facts.set("warnings", baseline.warnings);
  return [reasons, facts];
}

interface ScoredShare {
  scored: Int;
  n: Int;
  gatingOnly: boolean;
}

/** What --min-scored-share divides (#297): the gating cases with a pass or fail over the gating cases selected, since
 * they are what the gate reads. Skipped and infra cases stay in the denominator: neither was scored. Over every
 * non-canary case when none gates, or when the run is sealed (a sealed case has no row to say whether it gates). */
function scoredShare(results: PyDict, summary: PyDict): ScoredShare {
  const rows = get(results, "cases");
  const gating = sealed(results) || !Array.isArray(rows) ? []
    : rows.filter((row): row is PyDict => isDict(row) && truthy(get(row, "gating")));
  if (gating.length === 0) {
    return { scored: intAdd(count(summary, "passes"), count(summary, "failures")), n: count(summary, "n"), gatingOnly: false };
  }
  const scored = gating.filter((row) => [PASS, FAIL].includes(get(row, "verdict") as string)).length;
  return { scored, n: gating.length, gatingOnly: true };
}

/** evaluate: (reasons, facts). An empty `reasons` is an open gate. */
export function evaluate(
  results: PyDict,
  maxInfraRate: PyFloatValue,
  requireCanaries = false,
  baseline: Baseline | null = null,
  minPassRate: PyFloatValue | null = null,
  minScoredShare: PyFloatValue | null = null,
): [string[], PyDict<unknown>] {
  const summaryRaw = get(results, "summary");
  if (!isDict(summaryRaw)) die("bad input: results.json has no summary object");
  const summary = summaryRaw;
  const reasons = malformedCounts(summary);
  const status = get(summary, "status");
  if (status !== "ok") {
    reasons.push(`run status is ${pyRepr(status)}, not 'ok' -- its numbers are ` + "not quotable");
  }
  const exitCode = get(results, "exit_code");
  if (!inZeroOrNone(exitCode)) {
    reasons.push(`the runner exited ${pyStr(exitCode)} (runner-contract.md ` + "SS11)");
  }
  const gating = count(summary, "gating_failures");
  const holdout = get(summary, "holdout");
  const holdoutGating = isDict(holdout) ? count(holdout, "gating_failures") : 0;
  // SS10: holdout cases are inside summary's counts, and `holdout` is their aggregate so a reader can take them
  // OUT. Adding it back would count every sealed failure twice -- "1 fail (2 gating)".
  let baselineFacts: PyDict<unknown> | null = null;
  if (baseline !== null) {
    const [relative, facts] = baselineReasons(results, gating, baseline);
    baselineFacts = facts;
    reasons.push(...relative);
  } else if (gating) {
    const rows = gatingRows(results);
    reasons.push(
      `${gating} gating failure(s)` +
        (rows.length > 0 ? ": " + rows.join("; ") : "") +
        (holdoutGating ? ` (${holdoutGating} of them in the sealed holdout, ` + "aggregate only)" : ""),
    );
  }
  if (holdoutGating > gating) {
    // A part larger than its whole: these counts were not written by the runner's summary(), and the gate does not
    // guess which one is right.
    reasons.push(
      `summary.holdout.gating_failures (${holdoutGating}) ` +
        `exceeds summary.gating_failures (${gating}), which ` +
        "includes it",
    );
  }
  const infraRate = get(summary, "infra_rate");
  if (isNumber(infraRate) && pyLess(maxInfraRate, infraRate)) {
    reasons.push(`infra rate ${fmt(infraRate, ".1%")} is above ` + `${fmt(maxInfraRate, ".1%")}`);
  }
  const missingRaw = get(summary, "missing_artifacts");
  const missing = truthy(missingRaw) ? missingRaw : [];
  if (truthy(missing)) {
    reasons.push("missing artifacts: " + pyIter(missing).map(pyStr).join(", "));
  }
  const scored = intAdd(count(summary, "passes"), count(summary, "failures"));
  if (!scored) {
    reasons.push(
      `no case was scored pass or fail (${count(summary, "skipped")} skipped, ` +
        `${count(summary, "unscored")} unscored of ${count(summary, "n")}) ` +
        "-- nothing was measured, so there is nothing to pass",
    );
  }
  const passRate = scored ? trueDiv(count(summary, "passes"), scored) : null;
  if (minPassRate !== null && passRate !== null && pyLess(passRate, minPassRate)) {
    reasons.push(
      `pass rate ${fmt(passRate, ".1%")} (${count(summary, "passes")}` +
        `/${scored} scored) is below the --min-pass-rate floor ` +
        `${fmt(minPassRate, ".1%")}`,
    );
  }
  const share = scoredShare(results, summary);
  const shareRate = share.n ? trueDiv(share.scored, share.n) : null;
  if (minScoredShare !== null && (shareRate === null || pyLess(shareRate, minScoredShare))) {
    reasons.push(
      `scored share ${percent(shareRate)} (${share.scored}/${share.n} ${share.gatingOnly ? "gating " : ""}case(s) got a ` +
        `pass or fail) is below the --min-scored-share floor ${fmt(minScoredShare, ".1%")}`,
    );
  }

  const canaries = get(summary, "canaries");
  if (requireCanaries) {
    // Open only on 0 < passed == n, both real counts. Anything else -- absent, malformed, negative, passed > n --
    // is the closed reading: nothing here verified the harness.
    const block = isDict(canaries) ? canaries : new PyDict();
    const total = get(block, "n");
    const passed = get(block, "passed");
    let why: string | null = null;
    if (canaries === null || (pyEq(total, 0) && pyEq(passed, 0) && isCount(total) && isCount(passed))) {
      why = "the run carries no canary";
    } else if (!(isCount(total) && isCount(passed) && passed <= total)) {
      why = `summary.canaries is ${pyRepr(canaries)}, not a pair of counts`;
    } else if (passed < total) {
      why = `${passed}/${total} canaries passed`;
    }
    if (why) reasons.push(`harness not verified (--require-canaries): ${why}`);
  }

  const facts = new PyDict<unknown>();
  facts.set("run_id", get(results, "run_id"));
  facts.set("mode", get(results, "mode"));
  facts.set("status", status);
  facts.set("n", count(summary, "n"));
  facts.set("passes", count(summary, "passes"));
  facts.set("failures", count(summary, "failures"));
  facts.set("gating_failures", gating);
  facts.set("unscored", count(summary, "unscored"));
  facts.set("skipped", count(summary, "skipped"));
  facts.set("infra_errors", count(summary, "infra_errors"));
  facts.set("repeated_5xx", count(summary, "repeated_5xx"));
  facts.set("uniform_4xx", uniform4xxFact(summary));
  facts.set("unsettled_traces", count(summary, "unsettled_traces"));
  facts.set("infra_rate", infraRate);
  facts.set("crash_rate", get(summary, "crash_rate"));
  facts.set("scorer_errors", count(summary, "scorer_errors"));
  const unscorable = get(summary, "unscorable_layers");
  facts.set("unscorable_layers", truthy(unscorable) ? unscorable : []);
  facts.set("unjudged", get(summary, "unjudged"));
  facts.set("canaries", canaries);
  facts.set("require_canaries", requireCanaries);
  facts.set("holdout", holdout);
  facts.set("multi_turn", get(summary, "multi_turn"));
  facts.set("memory", get(results, "memory"));
  facts.set("pass_rate", passRate);
  facts.set("min_pass_rate", minPassRate);
  facts.set("scored_share", shareRate);
  facts.set("scored_share_cases", new PyDict<unknown>([
    ["scored", share.scored], ["n", share.n], ["gating_only", share.gatingOnly],
  ]));
  facts.set("min_scored_share", minScoredShare);
  facts.set("baseline", baselineFacts);
  return [reasons, facts];
}

/** uniform_4xx_fact: summary.uniform_4xx when it is {status, cases} counts, else None. */
function uniform4xxFact(summary: PyDict): JsonValue {
  const found = get(summary, "uniform_4xx");
  if (isDict(found) && isCount(get(found, "status")) && isCount(get(found, "cases"))) return found;
  return null;
}

/** percent. */
function percent(value: unknown): string {
  return isNumber(value) ? fmt(value, ".1%") : "n/a";
}

/** conversation_lines: conversations' pass rate BESIDE the single-turn one, never only the blend. */
function conversationLines(facts: PyDict<unknown>): string[] {
  const lines: string[] = [];
  const multi = get(facts, "multi_turn");
  if (isDict(multi) && ["n", "passes", "failures"].every((key) => isCount(get(multi as PyDict, key)))) {
    const m = multi as PyDict;
    const singlePass = intSub(get(facts, "passes"), get(m, "passes"));
    const singleFail = intSub(get(facts, "failures"), get(m, "failures"));
    lines.push(
      `  multi-turn: ${pyStr(get(m, "passes"))}/${intAdd(get(m, "passes"), get(m, "failures"))} pass ` +
        `(${pyStr(get(m, "n"))} conversation(s)); single-turn: ` +
        `${singlePass}/${intAdd(singlePass, singleFail)} pass`,
    );
  }
  if (get(facts, "memory") === "user") {
    lines.push(
      "  conversation memory outlives the session (memory: user): a " +
        "case may see an earlier case's turns, so any verdict may be " +
        "contaminated",
    );
  }
  return lines;
}

/** baseline_lines. */
function baselineLines(facts: PyDict<unknown>): string[] {
  const lines: string[] = [];
  if (get(facts, "min_pass_rate") !== null) {
    lines.push(`  pass rate ${percent(get(facts, "pass_rate"))}, floor ` + `${percent(get(facts, "min_pass_rate"))}`);
  }
  if (get(facts, "min_scored_share") !== null) {
    const of = get(facts, "scored_share_cases") as PyDict<unknown>;
    lines.push(
      `  scored share ${percent(get(facts, "scored_share"))} (${pyStr(get(of, "scored"))}/${pyStr(get(of, "n"))} ` +
        `${get(of, "gating_only") === true ? "gating " : ""}case(s)), floor ${percent(get(facts, "min_scored_share"))}`,
    );
  }
  const base = get(facts, "baseline") as PyDict<unknown> | null;
  if (!base) return lines;
  const list = (key: string): string[] => get(base, key) as string[];
  lines.push(
    `  baseline ${list("runs").map(pyStr).join(", ")}: ${list("regressions").length} regression(s), ` +
      `${list("lost_verdicts").length} lost verdict(s), ` +
      `${list("no_baseline_verdict").length} with no baseline ` +
      `verdict, ${list("new_layer_failures").length} on a new layer, ` +
      `${list("flaky_excused").length} flaky and ${list("failing_excused").length} already failing ` +
      "(excused)",
  );
  for (const [label, key] of [
    ["flaky in the baseline, not gating", "flaky_excused"],
    ["already failing in the baseline, not gating", "failing_excused"],
    ["passed in the baseline, no pass or fail now, not gating", "lost_verdicts_excused"],
  ] as const) {
    if (list(key).length > 0) lines.push(`  ${label}: ` + capped(list(key)).join("; "));
  }
  for (const [label, key] of [
    ["changed since the baseline while dataset_version did not (listed, not gating), so the two runs' verdicts answer " +
      "different questions; if the edit is meant, bump it and re-pin", "changed_cases"],
    ["may have changed since the baseline (listed, not gating): a run made before evalup recorded a hash without notes " +
      "and review cannot tell an edited note from an edited expectation; compare the cases, or re-pin",
      "maybe_changed_cases"],
    ["not in the baseline (new, or not selected there)", "new_cases"],
  ] as const) {
    if (list(key).length > 0) lines.push(`  ${list(key).length} case(s) ${label}: ` + capped(list(key), LISTED_SHOWN).join("; "));
  }
  if (list("unchecked_cases").length > 0) {
    lines.push(
      `  cannot tell whether ${list("unchecked_cases").length} case(s) changed since the baseline: no case hash in the ` +
        `manifest.yaml of ${list("unchecked_runs").join(", ")}`,
    );
  }
  const minTrials = get(base, "min_trials") as number;
  if (minTrials > 0 && minTrials < 3) {
    // One lucky pass reads as "reliable". Said, not refused: a k = 1 baseline is what most suites have.
    lines.push(
      `  a failing or unscored case's baseline rests on ${minTrials} ` +
        "trial(s): a " +
        "flaky case that passed them counts as reliable -- pass more " +
        "--baseline runs, or pin a k >= 3 run, to tell flaky from lucky",
    );
  }
  lines.push(...list("warnings").map((w) => `  baseline comparability warning: ${w}`));
  return lines;
}

/** render: one screen. */
export function render(
  facts: PyDict<unknown>,
  reasons: string[],
  excerpts: string[] = [],
  unchecked: string | null = null,
  notGating: string[] = [],
  gates = false,
): string {
  let verdict = reasons.length > 0 ? "FAIL" : "PASS";
  const failures = get(facts, "failures") as Int;
  const gating = get(facts, "gating_failures") as Int;
  const holdoutLook = get(facts, "mode") === "holdout" || isDict(get(facts, "holdout"));
  const openOverFailures = reasons.length === 0 && failures > gating && !intOf(gating) && !holdoutLook;
  if (openOverFailures) {
    // A suite where nothing gates yet (every case still `pending`) opens the gate on 3 of 5 failing, and a reader
    // who stops at the first word must not read that as a pass (#313). A suite that does gate says OPEN: its other
    // cases passed. The gate's decision is the same.
    verdict = `${gates ? "OPEN" : "NOT GATING YET"}: ${pyStr(failures)} of ${intAdd(get(facts, "passes"), failures)} scored case(s) failed, ` +
      "none of them a gating case, so the gate is open";
  } else if (failures > gating) {
    // Same reason, beside a closed gate, an excused gating failure or a holdout look: what the verdict leaves out.
    verdict += ` (${intSub(failures, gating)} failure(s) on non-gating cases,` + " not counted)";
  }
  const scored = intAdd(get(facts, "passes"), failures);
  if (pyLess(scored, get(facts, "n") as Int)) {
    // Same reason: 5 of 12 cases skipped (#302), or 19 of 20 unscored (#297), read as a bare PASS. Said, not gated.
    verdict += ` (${scored} of ${pyStr(get(facts, "n"))} case(s) scored pass or fail` +
      (truthy(get(facts, "skipped")) ? `; ${pyStr(get(facts, "skipped"))} skipped, never sent to the app)` : ")");
  }
  if (reasons.length === 0 && holdoutLook) {
    // #145: a holdout look's cases are unreviewed (reading one unseals it), so none gates and the gate opens beside
    // stats' keep: false. The verdict stands; the line says whose decision the look is.
    verdict += " -- a holdout look: this gate does not decide it; " + "`evalup stats` (the keep rule) does";
  }
  const base = get(facts, "baseline") as PyDict<unknown> | null;
  const excused = base
    ? (get(base, "flaky_excused") as string[]).length + (get(base, "failing_excused") as string[]).length
    : 0;
  if (excused) {
    // Same reason as above: an excused failure is still a failure.
    verdict += ` (${excused} gating failure(s) excused by the baseline:` + " flaky or already failing there)";
  }
  if (base) {
    // Same reason: a weakened case passes, so nothing else on this line or in the counts names it (#303).
    const changed = (get(base, "changed_cases") as string[]).length;
    const maybe = (get(base, "maybe_changed_cases") as string[]).length;
    if (changed) verdict += ` (${changed} case(s) changed since the baseline)`;
    if (maybe) verdict += ` (${maybe} case(s) may have changed since the baseline)`;
    const unchecked = (get(base, "unchecked_cases") as string[]).length;
    if (unchecked) verdict += ` (${unchecked} case(s) not checked for changes since the baseline)`;
  }
  const f = (key: string): string => pyStr(get(facts, key));
  const lines = [
    `${f("run_id")}: ${verdict}`,
    `  ${f("n")} cases: ${f("passes")} pass, ` +
      `${f("failures")} fail (${f("gating_failures")} gating), ` +
      `${f("unscored")} unscored, ${f("skipped")} skipped`,
    // A gate closed by its gating failures names those alone; closed by anything else (infra), it still names these.
    ...(!intOf(gating) && notGating.length > 0 ? [`  failed, not gating: ${notGating.join("; ")}`] : []),
    // `unscored` counts cases, never layer rows: a pass may rest on tools alone.
    ...(unchecked === null ? [] : [`  ${unchecked}`]),
    `  infra ${percent(get(facts, "infra_rate"))}, crash ` +
      `${percent(get(facts, "crash_rate"))}, scorer errors ` +
      `${f("scorer_errors")}`,
  ];
  // An infra case is never a fail, and its cause may be the app's own (an exception under exec): show what was
  // recorded, as data, beside the rate.
  lines.push(...excerpts.map((line) => `  infra: ${line}`));
  if (get(facts, "repeated_5xx")) {
    // An exhausted 5xx or 408 is infra, never a fail -- but a case that got the SAME one on every attempt of every
    // repeat may be the app's own error (F-165). A holdout run's case directories are sealed: say what, not where.
    const where = truthy(get(facts, "holdout"))
      ? "the cases are sealed; do not open them"
      : "read their response.json before re-running";
    lines.push(
      `  ${f("repeated_5xx")} infra case(s) got the same 5xx or 408 on ` +
        "every attempt: possibly the app's own error, not the provider " +
        `-- ${where}`,
    );
  }
  if (truthy(get(facts, "uniform_4xx"))) {
    // Every sent case got one 4xx on every request (#50).
    const found = get(facts, "uniform_4xx") as PyDict;
    lines.push(
      `  all ${pyStr(get(found, "cases"))} answered case(s), canaries included, ` +
        `got HTTP ${pyStr(get(found, "status"))} on every request: likely the ` +
        "harness refused (same-origin/CSRF guard, auth) or misaddressed, " +
        "not the app's answer -- check invocation.headers, auth, " +
        "endpoint and request_body before reading these verdicts",
    );
  }
  if (get(facts, "unsettled_traces")) {
    lines.push(
      `  ${f("unsettled_traces")} case(s) had a trace read at max_wait_s that was never seen quiet for a whole ` +
        "quiescence_ms: a tool call exported later is missed. On a trace seen still changing, a fail on what was there " +
        "stands (a required call may have been still to come) and anything else is infra_incomplete; one there from " +
        "the first look and never seen to change is scored as it stood, so a forbidden call could pass -- raise " +
        "traces.completeness.max_wait_s (it must be above quiescence_ms)",
    );
  }
  lines.push(...conversationLines(facts));
  lines.push(...baselineLines(facts));
  const canaries = get(facts, "canaries");
  if (isDict(canaries) && truthy(get(canaries as PyDict, "n"))) {
    const passed = get(canaries as PyDict, "passed");
    const total = get(canaries as PyDict, "n");
    let line = `  canaries ${pyStr(passed)}/${pyStr(total)} pass`;
    if (
      get(facts, "status") === "ok" &&
      get(facts, "verify_clean") === true &&
      isCount(passed) &&
      isCount(total) &&
      passed < total
    ) {
      // A bare "0/1" reads as a failed canary, and in a run that finished it never is one: a canary `fail` aborts,
      // and --verify refuses `ok` beside one.
      line +=
        `; ${intSub(total, passed)} NOT VERIFIED (infra, unscored or ` +
        "skipped -- no verdict either way; a canary `fail` " +
        "aborts the run)";
    }
    lines.push(line);
  }
  const holdout = get(facts, "holdout");
  if (isDict(holdout)) {
    // Over the SCORED holdout cases when the run records failures (runner-contract SS10: `n` is never a pass-rate
    // denominator); an older run has only `n`.
    const h = holdout as PyDict;
    let scored: unknown = get(h, "n");
    const pyIntish = (x: unknown): boolean => isInt(x) || isBool(x);
    if (pyIntish(get(h, "failures")) && pyIntish(get(h, "passes"))) {
      scored = intAdd(get(h, "passes"), get(h, "failures"));
    }
    lines.push(`  holdout (aggregate only): ${pyStr(get(h, "passes"))}/` + `${pyStr(scored)} pass`);
  }
  const unscorable = get(facts, "unscorable_layers");
  if (truthy(unscorable)) {
    lines.push("  NOT scored this run: " + pyIter(unscorable).map(pyStr).join(", "));
  }
  if (truthy(get(facts, "unjudged"))) lines.push(`  judged layers: unjudged (${f("unjudged")})`);
  if (!get(facts, "verified")) {
    lines.push("  artifacts NOT verified (--no-verify): this verdict " + "rests on results.json alone");
  }
  lines.push(...reasons.map((reason) => `  gate closed: ${reason}`));
  return lines.join("\n");
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Turn a finished run's results.json into a pass/fail exit " +
      "code (0 open, 1 closed, 2 bad input) and a one-screen " +
      "summary. No LLM involved: this is the CI gate.",
  });
  addVersionFlag(ap);
  ap.addArgument("path", {
    help: "a run directory (reports/<run-id>), or with " + "--latest the reports/ directory",
  });
  ap.addArgument("--latest", {
    action: "store_true",
    help: "treat path as reports/ and gate its newest run, by " + "the run id's timestamp segment (never mtime)",
  });
  ap.addArgument("--mode", {
    help:
      "with --latest, only runs of this mode " +
      "(e.g. regression); with a run directory, " +
      "refuse a run of any other mode",
  });
  ap.addArgument("--max-infra-rate", {
    type: "float",
    default: float(0.05),
    help: "close the gate above this infra_rate " + "(default: 0.05)",
  });
  ap.addArgument("--require-canaries", {
    action: "store_true",
    help:
      "also close the gate when the harness was not " +
      "verified: a canary did not pass, or the run has " +
      "none (for a release gate; not for a holdout run, " +
      "whose split holds no canary)",
  });
  ap.addArgument("--baseline", {
    action: "append",
    metavar: "RUN",
    help:
      "gate relative to this run (a reports/<run-id> " +
      "directory or the reports/baseline.json pointer; " +
      "repeatable): a gating failure closes only if the " +
      "case passed every baseline trial or has none -- " +
      "one flaky or already failing there is reported, " +
      "not gating; a gating case that passed them all and got " +
      "no pass or fail now closes too, unless it was " +
      "skipped, is an infra case, rests on a switched-off layer, or " +
      "was unscored in some baseline repeat; a case edited since " +
      "the baseline (notes and review aside) is listed, not gating",
  });
  ap.addArgument("--min-pass-rate", {
    type: "float",
    metavar: "R",
    help: "also close the gate when passes / (passes + " + "failures) is below R (0-1): the absolute floor",
  });
  ap.addArgument("--min-scored-share", {
    type: "float",
    metavar: "R",
    help:
      "also close the gate when the share of the selected gating cases " +
      "that got a pass or fail is below R (0-1); skipped and " +
      "infra cases count as not scored, canaries are left out " +
      "(over every case when none gates, or on a holdout run; default: no floor)",
  });
  ap.addArgument("--no-verify", {
    action: "store_true",
    help:
      "skip evalup run-cases --verify over the run directory " +
      "(for a results.json shipped without its cases/); " +
      "the summary then says the artifacts were not " +
      "checked",
  });
  ap.addArgument("--json", { action: "store_true", help: "print the summary as JSON instead of text" });
  const a = ap.parseArgs(argv);
  const maxInfraRate = a["max_infra_rate"] as PyFloatValue;
  const minPassRate = (a["min_pass_rate"] as PyFloatValue | null) ?? null;
  const minScoredShare = (a["min_scored_share"] as PyFloatValue | null) ?? null;
  const mode = (a["mode"] as string | null) ?? null;
  const latest = a["latest"] as boolean;
  const noVerify = a["no_verify"] as boolean;
  const baselines = (a["baseline"] as string[] | null) ?? null;
  requireRange("--max-infra-rate", maxInfraRate, { lo: 0, hi: 1 });
  if (minPassRate !== null) requireRange("--min-pass-rate", minPassRate, { lo: 0, hi: 1 });
  if (minScoredShare !== null) requireRange("--min-scored-share", minScoredShare, { lo: 0, hi: 1 });
  const runDir = latest ? latestRun(a["path"] as string, mode) : (a["path"] as string);
  const resultsPath = osPath.join(runDir, "results.json");
  if (!osPath.isfile(resultsPath)) {
    die(
      `bad input: ${runDir}: holds no results.json -- a run directory is ` +
        "reports/<run-id>; pass --latest to gate the newest run under a " +
        "reports/ directory",
    );
  }
  const results = loadObject(resultsPath);
  if (mode && !latest && get(results, "mode") !== mode) {
    die(
      `bad input: --mode ${mode}, but ${runDir} is a ` +
        `${pyRepr(get(results, "mode"))} run -- gate the run you meant, or drop ` +
        "--mode",
    );
  }
  const baseline = baselines && baselines.length > 0 ? loadBaselines(baselines, results, !noVerify, runDir) : null;
  const [reasons, facts] = evaluate(results, maxInfraRate, a["require_canaries"] as boolean, baseline, minPassRate,
    minScoredShare);
  const problems = noVerify ? [] : verifyReasons(runDir);
  reasons.push(...problems);
  facts.set("verified", !noVerify);
  facts.set("verify_clean", !noVerify && problems.length === 0);
  if (a["json"]) {
    facts.set("gate", reasons.length > 0 ? "closed" : "open");
    facts.set("reasons", reasons);
    printStdout(dumps(facts, { ensureAscii: false }));
  } else {
    printStdout(render(facts, reasons, infraExcerpts(runDir, results), answerUnchecked(runDir, results),
      notGatingFailures(runDir, results), anyGates(results)));
  }
  return reasons.length > 0 ? 1 : 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
