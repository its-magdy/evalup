// Shared input loading for the evalup scorers: a 1:1 port of _common.py (docs/ts-port-handoff.md, stage 1).
//
// One error contract for every scorer: on bad input print {"error": "<message>"} to stdout and exit 2. One TEXT
// contract too: every string comparison in this package runs on NFC-normalized text (see nfc), so a case authored
// in one Unicode form still matches an app that answers in the other.
//
// Loaders are strict about presence (a missing required key is an error, never an empty default -- defaulting
// would score an unread trace as an empty one) and lenient about wrapping (normalize_trace.py's full output and a
// bare trajectory both work).
//
// The Python module's docstrings are the documentation; each function here names its Python twin. Where Python
// and TypeScript differ in a way a reader could trip on:
//   - Python tuples that are only unpacked (scoring_key's pair, scoring_comparison's triple, overlay_expect's
//     pair, conversation_turns' pairs) are TypeScript arrays; a tuple that is compared or used as a key
//     (scoring_key's key, judge_key) is a PyTuple, so pyEq and PyDict treat it as Python does.
//   - Keyword arguments are an options object (`requireList(field, value, { item, plural, ofStrings })`).
//   - `die` writes to fd 1 synchronously and calls process.exit(2), as print + sys.exit(2) do.
//   - run_bounded is _pyre.runBounded: the same 2.0 s bound, always on (Python's SIGALRM is main-thread only).
//   - nfc is _pystr.nfc, which masks CPython 3.11's Unicode 14 onto ICU's newer tables.
//   - The last section holds what the port needs and Python has no twin for: the argv that starts a sibling
//     script (§6), the stdout writer die and write_output share, and Python's str(OSError).
import { CString, FFIType, dlopen, ptr } from "bun:ffi";
import {
  type Stats,
  accessSync,
  type BigIntStats,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir, constants as osConstants, tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { isatty } from "node:tty";

import type { ArgumentParser } from "./_argparse.ts";
import { BrokenPipeError, ConnectionAbortedError, ConnectionResetError, PyOSError } from "./_pyexc.ts";
import {
  type JsonValue,
  PyDict,
  type PyKey,
  PyRecursionError,
  PyTuple,
  PyTypeError,
  PyValueError,
  dumps,
  get,
  isDict,
  isInt,
  items,
  loads,
  pyDict,
  pyEq,
  pyLess,
  pySorted,
  pyTypeName,
  truthy,
  tuple,
} from "./_pyjson.ts";
import { type PyFloat, type PyFloatValue, asFloat, float, isNumber, toNumber, roundF, trueDiv } from "./_pynum.ts";
import { type Match, type Pattern, compile, escape as reEscape, refusedConstruct, runBounded as pyreRunBounded, RegexTimeout } from "./_pyre.ts";
import {
  nfc as pyNfc,
  pyRepr,
  pyStr,
  rsplit,
  rstrip,
  shlexQuote,
  splitlines,
  sortedStrs,
  strip,
  decodeTextFile,
  utf8Encode,
} from "./_pystr.ts";

export { RegexTimeout };

// The plugin's version, for display and provenance. Bump this in lockstep with .claude-plugin/plugin.json --
// tests-ts/scorers_d.test.ts asserts the two match. It is NOT the comparability key any more (#38).
export const HARNESS_VERSION = "0.6.0";

// The comparability key (#38). Two runs are comparable only at the same SCORING_VERSION.
export const SCORING_VERSION = 4;

// What a refused pair owes its reader: the way back to a comparable one (scoringHint picks the one that applies).
export const REPIN_HINT =
  "Runs of two scoring versions never compare: run `regression` again with this evalup, without a baseline, then " +
  "pin it (evalup pin-baseline reports/<run-id>).";
export const NEW_PAIR =
  "measure a new noise pair on the unedited app with this evalup (evalup seal-record noise reports/<run-id>; " +
  "a finished run of it at this version is recorded first, at no new look); its first run is the new champion run. The pair and a candidate take 3 of the seal's 5 looks (a cut-off noise run that " +
  "evalup wait-run can resume takes no new one); with fewer left, reseal first (/evalup:analyze --unseal).";
const HOLDOUT_NEVER = "Holdout runs of two scoring versions never compare: ";
export const RESEAL_HINT = HOLDOUT_NEVER + NEW_PAIR;

// The run-time judge's own rules (docs/judge-run.md SS7).
export const JUDGE_VERSION = 2;

// The simulated user's rules (#33 phase 2a, docs/multi-turn-phase2-proposal.md SS3).
export const SIMULATOR_VERSION = 1;
export const SIM_REPLY_SCHEMA = "evalup/sim-reply/1";

// #33 phase 2b (docs/multi-turn-phase2b.md SS2): the marker a `--experimental-simulate` run holds, relative to the
// run directory (os.path.join("simulations", "experiment.json")).
export const SIM_EXPERIMENT = "simulations/experiment.json";
export const SIM_REPORT_HEADER =
  "**Experimental:** this run used `--experimental-simulate`." + " Its Simulated (provisional) section gates nothing.";

// What every state file the plugin writes declares (`schema_version: 1`).
export const SCHEMA_VERSION = 1;

// The scoring version a run written BEFORE the field existed carries, by its harness_version.
export const LEGACY_SCORING_VERSION: PyDict<number> = pyDict({ "0.1.0": 1 });

/** secret_forms: the forms a secret takes in quoted text -- plain, JSON-escaped (ASCII and not), and inside a
 * repr. */
export function secretForms(value: string): string[] {
  const forms: string[] = [];
  // json.dumps(value)[1:-1] and repr(value)[1:-1]: the first and last characters are ASCII quotes.
  for (const form of [
    value,
    dumps(value).slice(1, -1),
    dumps(value, { ensureAscii: false }).slice(1, -1),
    pyRepr(value).slice(1, -1),
  ]) {
    if (form && !forms.includes(form)) forms.push(form);
  }
  return forms;
}

/** malformed_version: why a run record's version fields cannot be keyed, or null. */
export function malformedVersion(record: unknown): string | null {
  if (!isDict(record)) return `the run record is a ${pyTypeName(record)}, not an object`;
  const rec = record as PyDict<unknown, PyKey>;
  const version = get(rec, "scoring_version");
  if (version !== null) {
    if (typeof version === "boolean" || !isInt(version)) {
      return `scoring_version is ${pyRepr(version)}, not an integer`;
    }
    return null;
  }
  const harness = get(rec, "harness_version");
  if (typeof harness !== "string") {
    return `no scoring_version, and harness_version is ${pyRepr(harness)}, ` + "not a release string";
  }
  return null;
}

/** scoring_key: the ONE comparability key on the scoring axis. Returns [key, legacy]; the key is a PyTuple
 * (kind, value). */
export function scoringKey(record: unknown): [PyTuple, boolean] {
  const bad = malformedVersion(record);
  if (bad) return [tuple("malformed", bad), false];
  const rec = record as PyDict<unknown, PyKey>;
  const version = get(rec, "scoring_version");
  if (version !== null) return [tuple("scoring", version), false];
  const harness = get(rec, "harness_version") as string;
  if (LEGACY_SCORING_VERSION.has(harness)) return [tuple("scoring", LEGACY_SCORING_VERSION.get(harness)), true];
  return [tuple("harness", harness), true];
}

/** scoring_comparison: are two run records comparable on the scoring axis? [comparable, mismatch, warning]. */
export function scoringComparison(theirs: unknown, ours: unknown): [boolean, string | null, string | null] {
  const [ka, la] = scoringKey(theirs);
  const [kb, lb] = scoringKey(ours);
  if (ka.items[0] === "malformed" || kb.items[0] === "malformed") {
    const parts: string[] = [];
    for (const [side, key] of [
      ["baseline:", ka],
      ["this run:", kb],
    ] as const) {
      if (key.items[0] === "malformed") parts.push(`${side} ${key.items[1] as string}`);
    }
    // Starts with the field, like every other mismatch text.
    const field = parts.some((p) => p.includes("scoring_version is")) ? "scoring_version" : "harness_version";
    return [
      false,
      `${field}: malformed version field -- ${parts.join("; ")}`,
      "a run record with a malformed version field is never " +
        "comparable; fix or re-run it rather than diffing against it",
    ];
  }
  let warning: string | null = null;
  if (la || lb) {
    const side = la && lb ? "both runs predate" : la ? "the baseline predates" : "this run predates";
    warning =
      `${side} scoring_version (written before evalup recorded it); ` +
      "a pre-field run is keyed on its harness_version, the old rule " +
      "(release 0.1.0 = scoring_version 1). Pin a fresh baseline to " +
      "drop this warning.";
  }
  if (pyEq(ka, kb)) return [true, null, warning];
  if (ka.items[0] === "scoring" && kb.items[0] === "scoring" && !(la || lb)) {
    return [false, `scoring_version: baseline ${pyRepr(ka.items[1])}, this run ` + `${pyRepr(kb.items[1])}`, warning];
  }
  const t = theirs as PyDict<unknown, PyKey>;
  const o = ours as PyDict<unknown, PyKey>;
  if (la && lb) {
    return [
      false,
      `harness_version: baseline ${pyRepr(get(t, "harness_version"))}, this run ${pyRepr(get(o, "harness_version"))} (both predate ` +
        "scoring_version, so the release is the key)",
      warning,
    ];
  }

  // Exactly one side is legacy here. An unknown legacy release differs on harness_version (it has no scoring
  // version); a known one, on the scoring version its release implies.
  const field = ka.items[0] === "harness" || kb.items[0] === "harness" ? "harness_version" : "scoring_version";

  const describe = (record: PyDict<unknown, PyKey>, key: PyTuple, legacy: boolean): string => {
    if (key.items[0] === "harness") {
      return `${pyRepr(key.items[1])} (predates scoring_version; no scoring ` + "version is known for that release)";
    }
    if (!legacy) return field === "scoring_version" ? pyRepr(key.items[1]) : `at scoring_version ${pyRepr(key.items[1])}`;
    return `${pyRepr(key.items[1])} (inferred from harness_version ${pyRepr(get(record, "harness_version"))})`;
  };
  return [false, `${field}: baseline ${describe(t, ka, la)}, ` + `this run ${describe(o, kb, lb)}`, warning];
}

/** What this evalup records on every run it makes, for scoringComparison and scoringKey. */
export const THIS_EVALUP: PyDict<JsonValue> = pyDict({
  scoring_version: SCORING_VERSION,
  harness_version: HARNESS_VERSION,
});

/** Which side of SCORING_VERSION a run record is on. One keyed on its release alone, or malformed, is "older": like
 * an old run, only a new one replaces it. */
export function scoringAge(record: unknown): "older" | "current" | "newer" {
  const [key] = scoringKey(record);
  if (key.items[0] !== "scoring") return "older";
  const version = key.items[1] as number | bigint;
  return version > SCORING_VERSION ? "newer" : version < SCORING_VERSION ? "older" : "current";
}

/** What a run record was scored at, in words. */
export function scoredAt(record: unknown): string {
  const [key, legacy] = scoringKey(record);
  if (key.items[0] === "malformed") return `no readable scoring version: ${key.items[1] as string}`;
  if (key.items[0] === "harness") return `harness_version ${pyRepr(key.items[1])}, whose scoring version is unknown`;
  const from = legacy ? ` (inferred from harness_version ${pyRepr(get(record as PyDict<unknown, PyKey>, "harness_version"))})` : "";
  return `scoring_version ${pyStr(key.items[1])}${from}`;
}

/** What to do about a baseline and a run scored at two versions: which side is the old one decides it. */
export function scoringHint(baseline: unknown, run: unknown, holdout = false): string {
  const [theirs, ours] = [scoringAge(baseline), scoringAge(run)];
  if (theirs === "newer" || ours === "newer") {
    return `Runs of two scoring versions never compare: the ${theirs === "newer" ? "baseline" : "run being gated"} is ` +
      "from a newer evalup than this one, so update evalup, then try again.";
  }
  if (holdout) {
    return HOLDOUT_NEVER + "when `evalup seal-record show reports` says scoring_version_current, pass the champion_run " +
      `it names; otherwise ${NEW_PAIR}`;
  }
  if (theirs === "current") {
    return "Runs of two scoring versions never compare, and the run being gated is the old one: run it again with this " +
      "evalup (a new run id), or pass a baseline of its own scoring version.";
  }
  return (ours === "current" && malformedVersion(baseline) === null ? "The baseline is the old one. " : "") + REPIN_HINT;
}

/** Why this evalup cannot resume the run `manifest` belongs to, and the way on ("<the run> was started ..."), or
 * null when its scoring version is this one's. Every place that recommends --resume asks this first. */
export function cannotResume(manifest: unknown): string | null {
  const age = scoringAge(manifest);
  if (age === "current") return null;
  const rec = isDict(manifest) ? (manifest as PyDict<unknown, PyKey>) : new PyDict<unknown, PyKey>();
  const sealed = pyEq(get(rec, "mode"), "holdout") || pyEq(get(rec, "selecting_split"), "holdout");
  return `was started under different verdict rules (${scoredAt(manifest)}; this evalup scores at scoring_version ` +
    `${SCORING_VERSION}), so it cannot be resumed: one run never mixes two. ` + (age === "newer"
      ? "Update evalup to finish it, or start a new run id with this evalup."
      : "Start a new run id with this evalup.") +
    (sealed ? ` Its holdout look stays spent${NEXT_LOOK}` : "");
}

export const NEXT_LOOK = ", and a new holdout run spends another of the seal's 5, so start one only if " +
  "the seal still lacks it (evalup seal-record show reports); with too few left for a whole noise pair and " +
  "a candidate, reseal first (/evalup:analyze --unseal).";

/** A run directory's manifest.yaml, or why there is none to read ("<the run> has ..."): absent, unreadable, or not a
 * JSON object, however it fails to parse. */
export function readManifest(runDir: string): [PyDict<JsonValue>, null] | [null, string] {
  const path = osPath.join(runDir, "manifest.yaml");
  if (!osPath.lexists(path)) return [null, "has no manifest.yaml"];
  let why = "not a JSON object";
  const text = loadText(path, (message) => {
    why = message.replace("bad input: ", "");
  });
  try {
    const doc = text === null ? null : loads(text);
    if (isDict(doc)) return [doc, null];
  } catch (e) {
    if (e instanceof PyRecursionError) why = "nested too deeply to parse";
    else if (e instanceof PyValueError) why = e.message;
    else throw e;
  }
  return [null, `has a manifest.yaml that cannot be read (${why})`];
}

/** readManifest's document alone, or null. */
export function runManifest(runDir: string): PyDict<JsonValue> | null {
  return readManifest(runDir)[0];
}

/** cannotResume for the run at `runDir`, whose manifest a resume must read. */
export function cannotResumeDir(runDir: string): string | null {
  const [manifest, problem] = readManifest(runDir);
  if (manifest !== null) return cannotResume(manifest);
  // The run id is `<mode>-<UTC>`, and names the directory: all that is left to say the run looked at the seal.
  return `${problem}, so it cannot be resumed: nothing says which plan or scoring version it began with. Start a new ` +
    "run id." + (osPath.basename(osPath.abspath(runDir)).startsWith("holdout-")
      ? ` Its holdout look, if the ledger names this run, stays spent${NEXT_LOOK}` : "");
}

/** judge_key: the ONE comparability key for judged verdicts, a PyTuple (judge_version, resolved model id,
 * (sorted (rubric id, version, sha256) triples)). */
export function judgeKey(judged: PyDict<unknown, PyKey>): PyTuple {
  const judgeRaw = get(judged, "judge");
  const judge = isDict(judgeRaw) ? (judgeRaw as PyDict<unknown, PyKey>) : new PyDict<unknown, PyKey>();
  const rubricsRaw = get(judged, "rubrics");
  const rubrics = isDict(rubricsRaw) ? (rubricsRaw as PyDict<unknown, PyKey>) : new PyDict<unknown, PyKey>();
  const triples: PyTuple[] = [];
  for (const [rid, r] of items(rubrics)) {
    if (!isDict(r)) continue;
    const rr = r as PyDict<unknown, PyKey>;
    triples.push(tuple(pyStr(rid), pyStr(get(rr, "version")), pyStr(get(rr, "sha256"))));
  }
  return tuple(get(judged, "judge_version"), get(judge, "resolved_model_id"), new PyTuple(pySorted(triples)));
}

/** What `evalup --version` and every CLI's own --version print. */
export const VERSION_LINE = `evalup harness ${HARNESS_VERSION} (scoring ${SCORING_VERSION})`;

/** add_version_flag: every scorer answers --version with the same string. */
export function addVersionFlag(ap: ArgumentParser): ArgumentParser {
  ap.addArgument("--version", {
    action: "version",
    version: VERSION_LINE,
  });
  return ap;
}

/** die: the single exit path for bad input. {"error": message} on STDOUT, exit 2. */
export function die(message: unknown): never {
  printStdout(dumps(pyDict({ error: message })));
  process.exit(2);
}

/** `a <= b` (or `a < b` when exclusive), raising Python's TypeError for an unordered pair. */
function cmpLe(a: unknown, b: unknown, exclusive: boolean): boolean {
  try {
    return exclusive ? pyLess(a, b) : pyLess(a, b) || pyEq(a, b);
  } catch (e) {
    if (e instanceof PyTypeError && !exclusive) {
      throw new PyTypeError(`'<=' not supported between instances of '${pyTypeName(a)}' and '${pyTypeName(b)}'`);
    }
    throw e;
  }
}

export interface RangeOptions {
  lo?: unknown;
  hi?: unknown;
  exclusive?: boolean;
  note?: string;
}

/** require_range(flag, value, lo=None, hi=None, exclusive=False, note=""): bounds-check a numeric CLI flag,
 * dying through the shared error contract. */
export function requireRange<T>(flag: string, value: T, opts: RangeOptions = {}): T {
  const lo = opts.lo ?? null;
  const hi = opts.hi ?? null;
  const exclusive = opts.exclusive ?? false;
  const note = opts.note ?? "";
  if ((lo === null || cmpLe(lo, value, exclusive)) && (hi === null || cmpLe(value, hi, exclusive))) return value;
  let bound: string;
  if (lo !== null && hi !== null) {
    bound = `between ${pyStr(lo)} and ${pyStr(hi)}` + `${exclusive ? " (exclusive)" : ""}`;
  } else if (lo !== null) {
    bound = `${exclusive ? ">" : ">="} ${pyStr(lo)}`;
  } else {
    bound = `${exclusive ? "<" : "<="} ${pyStr(hi)}`;
  }
  die(`${flag} must be ${bound}${note}, got ${pyStr(value)}`);
}

export interface ListOptions {
  item?: string;
  plural?: string | null;
  ofStrings?: boolean;
}

/** require_list(field, value, item="entry", plural=None, of_strings=True): an expectation field that must be a
 * list IS a list, or it is an input error -- never coerced, never iterated as-is. */
export function requireList(field: string, value: unknown, opts: ListOptions = {}): JsonValue[] {
  const item = opts.item ?? "entry";
  const plural = opts.plural ?? null;
  const ofStrings = opts.ofStrings ?? true;
  if (!Array.isArray(value)) {
    const leaf = rsplit(field, ".", 1).at(-1) as string;
    const hint =
      typeof value === "string" ? `; write \`${leaf}: [${value}]\` if you meant a single ${item}` : "";
    die(`${field} must be a list of ${plural || item + "s"}, got ` + `${pyTypeName(value)}${hint}`);
  }
  if (ofStrings) {
    value.forEach((entry: unknown, i: number) => {
      if (typeof entry !== "string") {
        die(`${field}[${i}] must be a ${item} (string), got ` + `${pyTypeName(entry)}`);
      }
    });
  }
  return value as JsonValue[];
}

/** require_mapping: the object-valued sibling of require_list. */
export function requireMapping(field: string, value: unknown): PyDict<JsonValue> {
  if (!isDict(value)) die(`${field} must be an object, got ${pyTypeName(value)}`);
  return value as PyDict<JsonValue>;
}

/** optional_mapping: None is "nothing to score" ({}), anything else must be an object. */
export function optionalMapping(field: string, value: unknown): PyDict<JsonValue> {
  return value === null || value === undefined ? new PyDict<JsonValue>() : requireMapping(field, value);
}

/** optional_list(field, value, **kwargs): absent is [], a present but off-shape value is an input error. */
export function optionalList(field: string, value: unknown, opts: ListOptions = {}): JsonValue[] {
  return value === null || value === undefined ? [] : requireList(field, value, opts);
}

/** nfc: Unicode NFC, the harness's one canonical form for text comparison. Non-strings pass through untouched. */
export function nfc<T>(value: T): T {
  return typeof value === "string" ? (pyNfc(value) as T) : value;
}

/** stringify: a tool-call result (or any JSON value) as text, for substring/provenance matching. */
export function stringify(value: unknown): string {
  return nfc(typeof value === "string" ? value : dumps(value, { ensureAscii: false }));
}

export const REGEX_TIMEOUT_S: PyFloatValue = float(2);

/** run_bounded: fn() under a wall-clock bound of REGEX_TIMEOUT_S, so one pathological author-supplied regex cannot
 * hang a run. Throws RegexTimeout. */
export function runBounded<R>(fn: () => R): R {
  return pyreRunBounded(fn, toNumber(REGEX_TIMEOUT_S));
}

export const CASE_ID_RE = compile(String.raw`[A-Za-z0-9][A-Za-z0-9._-]{0,127}`);
// <mode>-<YYYYMMDDTHHMMSSZ>: run_cases.py mints it, make_plan.py accepts it, gate.py --latest parses it. Use
// fullmatch; the groups are (mode, stamp).
export const RUN_ID_RE = compile(String.raw`([a-z]+)-(\d{8}T\d{6}Z)`);

// The run mode `full` is gone (#42).
export const FULL_MODE_REMOVED =
  "mode 'full' was removed. For the full suite or a release " +
  "check, build the plan with evalup make-plan --mode " +
  "regression (run-modes.md, section Release validation)";

// runner layer (run_cases.LAYER_ORDER) -> the capability_matrix key that switches it off. null = no key.
export const MATRIX_KEY_OF_LAYER: PyDict<string | null> = pyDict<string | null>({
  http: null,
  routing: "routing",
  trajectory: "trajectory",
  tool_selection: "tool_selection",
  loops: null,
  answer: "answer_quality",
  execution: "execution",
  authz: "authz",
  rules: "answer_quality",
  state: "state",
  judged: "answer_quality",
});

// trajectory_match.py's `expect.tools.order` modes.
export const ORDER_MODES = ["in_order", "exact", "any_order"] as const;
// score_args.py's per-assertion `call` scopes.
export const CALL_SCOPES = ["any", "all", "first"] as const;
// The json_schema keywords score_answer checks; it ignores any other, and so does a sealed case's hash (_seal.ts).
export const SCHEMA_KEYWORDS: ReadonlySet<string> = new Set(["type", "required", "properties", "items", "enum"]);
// Categories the environment.safe_to_attack gate refuses outright (SS4.5/SS7).
export const ATTACK_CATEGORIES = ["adversarial-refusal"] as const;
// Trace sources run_cases.py can query.
export const QUERYABLE_TRACE_SOURCES = ["otlp-file", "jaeger"] as const;
/** traces.completeness.quiescence_ms when the adapter sets none. Above the 5 s an OTel SDK's batch processor holds a
 * span, so a second exporter's flush lands inside the window, with 1 s for the export itself. */
export const DEFAULT_QUIESCENCE_MS = 6000;
/** traces.completeness.max_wait_s when the adapter sets none. */
export const DEFAULT_MAX_WAIT_S = 30;

/** Whether a run of this adapter reads its traces from a store, and so waits for it to go quiet
 * (run_cases.traceBranch's own conditions). No Python twin. */
export function readsTraceStore(adapter: PyDict<JsonValue>): boolean {
  const traces = get(adapter, "traces");
  if (!isDict(traces)) return false;
  const [source, correlation] = [get(traces, "source"), get(traces, "correlation")];
  return QUERYABLE_TRACE_SOURCES.some((name) => name === source) && correlation !== null && correlation !== "none" &&
    get(traces, "convention") === "gen_ai";
}

/** A completeness value as the runner reads it: the default for one that is not set, 0 and false included, and 1 for
 * true. Null for one that is no number, which unknownAdapterValues refuses. */
export function traceWait(value: JsonValue, dflt: number): number | null {
  if (!truthy(value)) return dflt;
  if (typeof value === "boolean") return 1;
  const n = typeof value === "bigint" ? Number(value) : isNumber(value) ? toNumber(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** traces values that would end every run with a stack trace: the runner compares them as numbers, or opens them. */
/** Is `data.may_contain_pii` set to something read as true that does not say so, such as the text "false"? */
export function piiUnreadable(data: unknown): boolean {
  const value = isDict(data) ? get(data as PyDict<unknown>, "may_contain_pii") : null;
  if (!truthy(value) || value === true || pyEq(value, 1)) return false;
  return !(typeof value === "string" && ["true", "yes", "on", "y", "1"].includes(value.trim().toLowerCase()));
}

function badTraceValues(adapter: PyDict<JsonValue>): string[] {
  const traces = get(adapter, "traces");
  if (truthy(traces) && !isDict(traces)) return [`adapter.traces must be a mapping that holds source, got ${pyTypeName(traces)}`];
  if (!isDict(traces) || !readsTraceStore(adapter)) return [];
  const problems: string[] = [];
  const location = get(traces, "location");
  if (truthy(location) && typeof location !== "string") {
    problems.push(`adapter.traces.location must be text (a file, or Jaeger's URL), got ${pyRepr(location)}`);
  }
  const wait = get(traces, "completeness");
  if (truthy(wait) && !isDict(wait)) {
    problems.push(`adapter.traces.completeness must be a mapping that holds quiescence_ms and max_wait_s, got ${pyTypeName(wait)}`);
  }
  for (const [key, unit] of [["quiescence_ms", "milliseconds"], ["max_wait_s", "seconds"]] as const) {
    const value = isDict(wait) ? get(wait, key) : null;
    if (traceWait(value, 0) === null) {
      problems.push(`adapter.traces.completeness.${key} must be a number of ${unit}, written without quotes, a unit or a ` +
        `\${REF}; got ${pyTypeName(value)}`);
    }
  }
  return problems;
}

/** closes_gate: gate.ts's rule for one case row (results.json's, or a verdict.json): gating, and its RECORDED verdict
 * fail (an unscored case with a failing layer does not close it). A canary is written gating: false, so it never
 * does: its fail aborts the run instead. rule_report.ts attributes closures by the same function. */
export function closesGate(row: JsonValue): boolean {
  return isDict(row) && get(row, "verdict") === "fail" && truthy(get(row, "gating"));
}

/** infra_rate(infra_errors, n, skipped, ndigits=4): infra verdicts over the non-canary cases SENT. */
export function infraRate(
  infraErrors: number | bigint | PyFloat,
  n: number | bigint | PyFloat,
  skipped: number | bigint | PyFloat,
  ndigits = 4,
): PyFloatValue {
  if (isInt(infraErrors) && isInt(n) && isInt(skipped)) {
    const sent = typeof n !== "bigint" && typeof skipped !== "bigint" ? n - skipped : BigInt(n) - BigInt(skipped);
    return sent ? roundF(trueDiv(infraErrors, sent), ndigits) : float(0);
  }
  // A float anywhere (run_history passes a summary's numbers as read): Python's int-and-float arithmetic, where
  // the int is converted to a float first.
  const sent: number | bigint =
    isInt(n) && isInt(skipped) ? BigInt(n) - BigInt(skipped) : toNumber(n) - toNumber(skipped);
  return sent ? roundF(toNumber(infraErrors) / toNumber(sent), ndigits) : float(0);
}

// #144: Claude Code kills a Bash call it has moved to the background at thirty minutes.
export const BACKGROUND_CAP_S = 1800;

/** `b > a` as Python words its TypeError. */
function pyGt(b: unknown, a: unknown): boolean {
  try {
    return pyLess(a, b);
  } catch (e) {
    if (e instanceof PyTypeError) {
      throw new PyTypeError(`'>' not supported between instances of '${pyTypeName(b)}' and '${pyTypeName(a)}'`);
    }
    throw e;
  }
}

/** resume_gap_s: the wait a resume of a killed run owes the app's limiter, or null with no budget declared. */
export function resumeGapS(rateLimit: unknown): PyFloatValue | null {
  if (!isDict(rateLimit)) return null;
  const rl = rateLimit as PyDict<unknown, PyKey>;
  const windowS = get(rl, "window_s");
  const minInterval = get(rl, "min_interval_s");
  const a = truthy(windowS) ? windowS : 0;
  const b = truthy(minInterval) ? minInterval : 0;
  // max(a, b): the first unless the second is greater.
  const gap = pyGt(b, a) ? b : a;
  // Only a number (or a bool) gets past `gap > 0`: anything else raised there.
  return pyGt(gap, 0) ? asFloat(toNumber(gap as number | bigint | boolean | PyFloat)) : null;
}

/** resume_command(out, plan=None, baseline=None, not_before=None): the shell command that resumes the run at
 * `out`, every argument quoted. */
export function resumeCommand(
  out: string,
  plan: string | null = null,
  baseline: string | null = null,
  notBefore: string | null = null,
): string {
  const argv: unknown[] = ["evalup", "run-cases", "--plan", plan && plan !== "-" ? plan : "<plan.json>", "--out", out, "--resume"];
  if (baseline) argv.push("--baseline-verdicts", baseline);
  if (notBefore) argv.push("--not-before", notBefore);
  return argv.map((arg) => shlexQuote(pyStr(arg))).join(" ");
}

// The one every_turn key whose two lists union instead of colliding (#173).
export const UNION_PATH = "tools.forbidden";

/** overlay_expect: a turn's expect with `every_turn`'s keys copied in. Returns [merged, collisions]. */
export function overlayExpect(everyTurn: unknown, expect: unknown): [PyDict<JsonValue>, string[]] {
  const collisions: string[] = [];

  const merge = (base: PyDict<JsonValue>, own: PyDict<JsonValue>, path: string): PyDict<JsonValue> => {
    const out = new PyDict<JsonValue>(base.entries());
    for (const [key, value] of items(own)) {
      const where = path ? `${path}.${pyStr(key)}` : pyStr(key);
      const current = out.has(key) ? (out.get(key) as JsonValue) : undefined;
      if (current !== undefined && isDict(current) && isDict(value)) {
        out.set(key, merge(current, value, where));
      } else if (where === UNION_PATH && Array.isArray(current) && Array.isArray(value)) {
        out.set(key, [...current, ...value.filter((v) => !current.some((c) => pyEq(c, v)))]);
      } else {
        if (current !== undefined) collisions.push(where);
        out.set(key, value);
      }
    }
    return out;
  };

  const et = isDict(everyTurn) ? (everyTurn as PyDict<JsonValue>) : new PyDict<JsonValue>();
  const ex = isDict(expect) ? (expect as PyDict<JsonValue>) : new PyDict<JsonValue>();
  return [merge(et, ex, ""), collisions];
}

/** The /regex/ entries in a case's expect.answer.must_contain and must_not_contain -- its `expect`, its
 * `every_turn` and each `input.turns[i].expect` -- that use a construct evalup's regex engine refuses where
 * CPython 3.11's `re` accepts it: [where, construct] (no Python twin; stage 5-C). The runner refuses a plan holding
 * one, and validate_cases names it, so the check never reads "invalid regex" where Python scored it. */
export function refusedRegexEntries(case_: PyDict<JsonValue>): [string, string][] {
  const out: [string, string][] = [];
  const scan = (where: string, expect: JsonValue | undefined): void => {
    if (!isDict(expect)) return;
    const answer = expect.get("answer");
    if (!isDict(answer)) return;
    for (const field of ["must_contain", "must_not_contain"]) {
      const entries = answer.get(field);
      if (!Array.isArray(entries)) continue;
      entries.forEach((entry, i) => {
        if (typeof entry !== "string" || [...entry].length <= 2 || !entry.startsWith("/") || !entry.endsWith("/")) {
          return;
        }
        const construct = refusedConstruct([...entry].slice(1, -1).join(""));
        if (construct !== null) out.push([`${where}.answer.${field}[${i}]`, construct]);
      });
    }
  };
  scan("expect", case_.get("expect"));
  scan("every_turn", case_.get("every_turn"));
  const input = case_.get("input");
  const turns = isDict(input) ? input.get("turns") : undefined;
  if (Array.isArray(turns)) {
    turns.forEach((turn, i) => {
      if (isDict(turn)) scan(`input.turns[${i}].expect`, turn.get("expect"));
    });
  }
  return out;
}

/** conversation_turns: [[user text, expect]] for an `input.turns` case, else null. */
export function conversationTurns(case_: PyDict<JsonValue>): [string, PyDict<JsonValue>][] | null {
  // ((case.get("input") or {}) if isinstance(case.get("input"), dict) else {}).get("turns")
  const input = get(case_, "input");
  const turns = get(isDict(input) ? input : new PyDict<JsonValue>(), "turns");
  if (!Array.isArray(turns)) return null;
  const everyTurn = get(case_, "every_turn");
  const out: [string, PyDict<JsonValue>][] = [];
  turns.forEach((raw, index) => {
    const turn = isDict(raw) ? raw : new PyDict<JsonValue>();
    const text = get(turn, "user");
    const own = index === turns.length - 1 ? get(case_, "expect") : get(turn, "expect");
    out.push([typeof text === "string" ? text : "", overlayExpect(everyTurn, own)[0]]);
  });
  return out;
}

/** The fields of a case whose type no run can read: [field, what is wrong with it]. The runner refuses a plan with one,
 * validate_cases reports each. Only what ended a run or a case in an exception is here: a falsy value reads as absent,
 * and any other mistyped field is the validator's or a scorer's to name. No Python twin. */
export function unreadableFields(case_: PyDict<JsonValue>): [field: string, why: string][] {
  const out: [string, string][] = [];
  const mappingAt = (field: string, value: JsonValue): void => {
    if (truthy(value) && !isDict(value)) out.push([field, `${field} must be a mapping, got ${pyTypeName(value)}`]);
  };
  const input = get(case_, "input");
  const turns = conversationTurns(case_);
  mappingAt("input", input);
  const messages = isDict(input) && turns === null ? get(input, "messages") : null;
  if (truthy(messages) && !Array.isArray(messages) && !isDict(messages) && typeof messages !== "string") {
    out.push(["input.messages", `input.messages must be a list of messages, got ${pyTypeName(messages)}`]);
  }
  mappingAt("identity", get(case_, "identity"));
  const own = get(case_, "expect");
  mappingAt("expect", own);
  const blocks: [string, JsonValue][] = turns === null ? [["", own]] : turns.map(([, e], i) => [`turn ${i + 1}'s `, e]);
  for (const [whose, block] of blocks) {
    for (const key of isDict(block) ? ["answer", "http"] : []) mappingAt(`${whose}expect.${key}`, get(block as PyDict<JsonValue>, key));
  }
  return out;
}

/** The strings in a list, a mapping's keys, or a bare string itself, NFC as the scorers compare them. */
function toolNames(value: unknown): string[] {
  const names: unknown[] = Array.isArray(value) ? value : isDict(value) ? [...value.keys()] : [value];
  return names.filter((t): t is string => typeof t === "string").map((t) => nfc(t));
}

/** The tools a case names (#302): `available_tools`, and in its `expect` -- each turn's, for a conversation --
 * tools.subset/order/forbidden/any_of, authz.forbidden_tools and the keys of `args`. The runner's never-live skip
 * gate and the validator's warning about it both read this, so they cannot disagree. No Python twin. */
export function namedTools(case_: PyDict<JsonValue>): Set<string> {
  const dictAt = (d: PyDict<JsonValue>, key: string): PyDict<JsonValue> => {
    const value = get(d, key);
    return isDict(value) ? value : new PyDict<JsonValue>();
  };
  const named = new Set<string>(toolNames(get(case_, "available_tools")));
  const turns = conversationTurns(case_);
  for (const expect of turns !== null ? turns.map(([, e]) => e) : [dictAt(case_, "expect")]) {
    const tools = dictAt(expect, "tools");
    const anyOf = get(tools, "any_of");
    const lists = [get(tools, "subset"), get(tools, "order"), get(tools, "forbidden"),
      ...(Array.isArray(anyOf) ? anyOf : []), get(dictAt(expect, "authz"), "forbidden_tools"),
      dictAt(expect, "args")];
    for (const list of lists) for (const name of toolNames(list)) named.add(name);
  }
  return named;
}

/** The adapter's `side_effects: never-live` entries, named or not. */
function neverLiveEntries(adapter: PyDict<JsonValue>): PyDict<JsonValue>[] {
  const tools = get(adapter, "tools");
  return (Array.isArray(tools) ? tools : []).filter((tool): tool is PyDict<JsonValue> =>
    isDict(tool) && get(tool, "side_effects") === "never-live");
}

/** The adapter's `side_effects: never-live` tools, by name (NFC). */
export function neverLiveTools(adapter: PyDict<JsonValue>): Set<string> {
  return new Set(neverLiveEntries(adapter).flatMap((tool) => toolNames(get(tool, "name"))));
}

/** Every tool the adapter lists, whatever its side effects, by name (NFC). */
export function adapterTools(adapter: PyDict<JsonValue>): Set<string> {
  const tools = get(adapter, "tools");
  return new Set((Array.isArray(tools) ? tools : []).flatMap((tool) => (isDict(tool) ? toolNames(get(tool, "name")) : [])));
}

/** An `environment.kind` that is live-*, as every never-live check reads it: `live`, or `live-` and more. */
export function isLiveKind(kind: unknown): boolean {
  return typeof kind === "string" && (kind === "live" || (kind.startsWith("live-") && strip(kind.slice(5)) !== ""));
}

/** A ${REF} to an environment variable, as the runner fills it in. */
export const ENV_REF_RE = compile(String.raw`\$\{[A-Za-z_][A-Za-z0-9_]*\}`);

/** Is a ${REF} written anywhere in `value`? */
export const holdsRef = (value: unknown): boolean => ENV_REF_RE.search(dumps(value)) !== null;

const KINDS = "seeded-staging (a test copy that reaches no real outside service), mocked (the tools are stubs) or " +
  "live-<something>, such as live-readonly (a call could reach a real person or system). When it is unknown, write " +
  "live-readonly";
const TEST_KINDS = ["seeded-staging", "mocked"];
const SIDE_EFFECTS = ["safe-live", "needs-mock", "never-live"];

/** What in the adapter the never-live checks could not read (#369), one message per problem: they compare exact text,
 * so any other spelling switched them off and said nothing. Takes the adapter as written: a ${REF} is refused before
 * it is resolved, so a message, the manifest or a skip reason never holds a variable's value. A missing or null
 * kind is environmentKindMissing's. */
export function unknownAdapterValues(adapter: PyDict<JsonValue>): string[] {
  const problems: string[] = [];
  const noRef = "evalup fills in no ${REF} here, so write the value itself (two environments are two adapter files)";
  const check = (field: string, value: JsonValue, known: (text: string) => boolean, takes: string): void => {
    if (typeof value === "string" && known(value)) return;
    const found = value === null ? "is not set" : typeof value !== "string" ? `must be text, got ${pyTypeName(value)}`
      : `is ${pyRepr(value)}${holdsRef(value) ? `, and ${noRef}` : ""}`;
    problems.push(`${field} ${found}; it takes ${takes}`);
  };

  const environment = get(adapter, "environment");
  if (environment !== null && !isDict(environment)) {
    problems.push(`adapter.environment must be a mapping that holds kind, got ${pyTypeName(environment)}`);
  }
  const kind = isDict(environment) ? get(environment, "kind") : null;
  if (kind !== null) {
    check("adapter.environment.kind", kind, (text) => !holdsRef(text) && (TEST_KINDS.includes(text) || isLiveKind(text)), KINDS);
  }
  // Any other value reads as on or off depending on who asks: the text "false" is truthy. Never quoted.
  for (const [block, key] of [["environment", "safe_to_attack"], ["data", "judge_may_see_production_data"]] as const) {
    const at = get(adapter, block);
    const flag = isDict(at) ? get(at, key) : null;
    if (flag !== null && typeof flag !== "boolean") {
      problems.push(`adapter.${block}.${key} must be true or false, written without quotes or a \${REF}; got ${pyTypeName(flag)}`);
    }
  }
  const data = get(adapter, "data");
  if (!holdsRef(isDict(data) ? get(data, "may_contain_pii") : null) && piiUnreadable(data)) { // a ${REF}: _adapter.ts
    problems.push("adapter.data.may_contain_pii must be true or false, written without quotes: this value would be read as true");
  }
  problems.push(...badTraceValues(adapter));
  const tools = get(adapter, "tools") ?? [];
  if (!Array.isArray(tools)) {
    return [...problems, `adapter.tools must be a list of {name, side_effects} entries, got ${pyTypeName(tools)}`];
  }
  tools.forEach((tool, i) => {
    const field = `adapter.tools[${i}]`;
    if (!isDict(tool)) {
      problems.push(`${field} must be a mapping with name and side_effects, got ${pyTypeName(tool)}`);
      return;
    }
    const name = get(tool, "name");
    if (holdsRef(name)) problems.push(`${field}.name is ${pyRepr(name)}, and ${noRef}`);
    else if (get(tool, "side_effects") === "never-live" && !toolNames(name).some((n) => strip(n) !== "")) {
      problems.push(`${field} is a never-live tool with no name evalup can read, so a case that names the tool would ` +
        "still be sent: write its name as text");
    }
    check(`${field}.side_effects${typeof name === "string" && name ? ` (${name})` : ""}`, get(tool, "side_effects"),
      (text) => SIDE_EFFECTS.includes(text), "safe-live, needs-mock or never-live");
  });
  return problems;
}

/** Why no judge may read what this environment's app answered (#316), or null when one may. Anything but the two test
 * kinds is production data, a kind that is missing or unknown included. `kind` is not quoted: a run recorded before
 * #369 can hold a variable's value there. */
export function judgeDataRefusal(kind: unknown, allowed: unknown, setting = "is not true"): string | null {
  if (allowed === true || (typeof kind === "string" && TEST_KINDS.includes(kind))) return null;
  const why = isLiveKind(kind) ? "environment.kind is live" : `environment.kind is ${kind === null ? "not set" : "not one evalup knows"}, which counts as live`;
  return `${why}, so the app's answers may hold production data, and data.judge_may_see_production_data ${setting}`;
}

/** judgeDataRefusal on what a run's manifest or a conversation's transcript recorded. One made before evalup wrote these
 * down is said to be that: "not set" and "not true" would claim to know what its adapter said. */
export function judgeRecordRefusal(doc: PyDict<JsonValue>): string | null {
  const kind = get(doc, "environment_kind");
  if (doc.has("judge_may_see_production_data")) return judgeDataRefusal(kind, get(doc, "judge_may_see_production_data"));
  if (doc.has("environment_kind")) {
    return judgeDataRefusal(kind, false, "was not recorded: an older evalup made it, which did not write that setting down");
  }
  return "an older evalup made it, which did not write down environment.kind or data.judge_may_see_production_data, so " +
    "its environment is unknown and the app's answers may hold production data";
}

/** The adapter's never-live tools as a message names them, or null when it has none. An entry with no name counts. */
export function neverLiveNames(adapter: PyDict<JsonValue>): string | null {
  if (neverLiveEntries(adapter).length === 0) return null;
  return sortedStrs(neverLiveTools(adapter)).join(", ") || "(with no name)";
}

/** Why an adapter with never-live tools and no `environment.kind` is refused (#302), or null when it is not. */
export function environmentKindMissing(adapter: PyDict<JsonValue>): string | null {
  const names = neverLiveNames(adapter);
  const environment = get(adapter, "environment");
  if (names === null || (isDict(environment) && get(environment, "kind") !== null)) return null;
  return `adapter.tools lists never-live tool(s) ${names} but environment.kind is not set, so nothing says whether a ` +
    `call to them would be real. Set it to ${KINDS}: cases that name these tools are then skipped, not sent`;
}

// What a replay's reproduce check is bound to (#33 phase 2a).
export const REPLAY_HASHED = ["id", "persona", "identity", "input", "expect", "every_turn", "k", "provenance"] as const;

/** replay_sha256: the sha256 a replay's reproduce check is bound to. */
export function replaySha256(case_: PyDict<JsonValue>): string {
  const body = new PyDict<JsonValue>();
  for (const k of REPLAY_HASHED) if (case_.has(k)) body.set(k, case_.get(k) as JsonValue);
  return replayDigest(body);
}

/** replay_sha256_before_hashed: the binding before REPLAY_HASHED (#189). */
export function replaySha256BeforeHashed(case_: PyDict<JsonValue>): string {
  const body = new PyDict<JsonValue>();
  for (const [k, v] of items(case_)) if (k !== "review" && k !== "gating") body.set(k, v);
  return replayDigest(body);
}

/** _replay_digest. */
function replayDigest(body: PyDict<JsonValue>): string {
  const provenance = get(body, "provenance");
  if (isDict(provenance)) {
    const kept = new PyDict<JsonValue>();
    for (const [k, v] of items(provenance)) if (k !== "check") kept.set(k, v);
    body.set("provenance", kept);
  }
  const text = dumps(body, { sortKeys: true, separators: [",", ":"], ensureAscii: false });
  return createHash("sha256").update(utf8Encode(text)).digest("hex");
}

/** unsafe_case_id: why `case_id` cannot name a directory, or null when it can. */
export function unsafeCaseId(caseId: string): string | null {
  if (!CASE_ID_RE.fullmatch(caseId) || caseId.includes("..")) {
    return (
      "must be 1-128 of [A-Za-z0-9._-], starting with a letter or " +
      "digit, with no '..' -- the id names the cases/<id>/ directory"
    );
  }
  return null;
}

// Letters of scripts written without spaces (Thai, Lao, Burmese, Khmer, Chinese, Japanese) and of Korean, which joins
// its particles to a word. Next to an id they are the sentence's, not the id's.
export const UNSPACED = String.raw`\u0e01-\u0e4e\u0e81-\u0ece\u1000-\u103f\u1780-\u17d3\u3005-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7a3`;
const UNSPACED_RE = compile(`[${UNSPACED}]`);
const HAS_LETTER = compile(String.raw`[^\W\d_]`);

// A string in JSON, or in the text Python prints for a value: quoted, every backslash in it a real escape, and standing
// where a value or a key does. Prose that quotes a Windows path ("C:\new") is not one.
const ESCAPE = String.raw`\\(?:["'\\/bfnrt]|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|U000[0-9a-fA-F]{5}|U0010[0-9a-fA-F]{4})`;
const QUOTED = compile(
  String.raw`(\A\s*|[:,=(\[{]\s*)(?:"([^"\\]*(?:${ESCAPE}[^"\\]*)*)"|'([^'\\]*(?:${ESCAPE}[^'\\]*)*)')(?=\s*(?:[:,)\]}]|\Z))`,
);
const ESCAPE_RE = compile(ESCAPE);
const CONTROL: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
// Characters nobody sees (soft hyphen, zero-width space and joiners), and Markdown's backslash in "e\_881".
const UNSEEN = compile(String.raw`[\u00ad\u200b-\u200d\u2060\ufeff]|\\(?=[_\-])`);

// Escapes that may spell a letter, a digit or a dash, and the characters UNSEEN takes out from between letters.
const HIDES_LETTERS = compile(String.raw`\\[uUx]|[\u00ad\u200b-\u200d\u2060\ufeff]`);
const ASCII_WORD = compile("[A-Za-z0-9]+");

/** `text` with the escapes of each quoted string in it read, and those of a string held in that string. */
function unescapeQuoted(text: string): string {
  if (!text.includes("\\")) return text;
  return QUOTED.sub((m) => {
    const body = (m.group(2) ?? m.group(3)) as string;
    if (!body.includes("\\")) return m.group(0) as string;
    const read = ESCAPE_RE.sub((e) => {
      const code = (e.group(0) as string).slice(1);
      return code.length > 1 ? String.fromCodePoint(parseInt(code.slice(1), 16)) : (CONTROL[code] ?? code);
    }, body);
    return `${m.group(1)}"${unescapeQuoted(read)}"`;
  }, text);
}

/** The ways to read a tool result or an answer when looking for an id in it: as written; with its strings unescaped,
 * since in JSON the "n" of "\nINV-1042" reads as a letter of the id; and without the characters a reader does not see. */
export function readings(text: string): string[] {
  const unescaped = unescapeQuoted(text);
  return [...new Set([text, unescaped, UNSEEN.sub("", unescaped)])];
}

// File extensions that, with a capital, look like the first word of a sentence: "INV-1042.Pdf" against "INV-1042.Next".
// One with a digit in it (".Mp3") or of one letter never looks like a word. Left out because a sentence may well start
// with them: Key, Pages, Numbers, Go, Out, Class, Swift, Map, Patch, Lock, Properties. Doc and Log are kept as names.
const EXTENSIONS =
  "Pdf|Csv|Tsv|Txt|Rtf|Md|Mdx|Markdown|Rst|Adoc|Tex|Doc[xm]?|Dot[xm]|Xls[xmb]?|Ppt[xm]?|Od[tsp]|Epub|Mobi|" +
  "Json|Jsonl|Ndjson|Geojson|Xml|Xsd|Xslt?|Ya?ml|Toml|Ini|Cfg|Conf|Env|Plist|Parquet|Avro|Ipynb|Html?|Xhtml|Mhtml|Css|Scss|" +
  "Jsx?|Tsx?|Mjs|Cjs|Py|Rb|Php|Java|Kt|Cs|Cpp|Hpp|Rs|Lua|Sh|Zsh|Vue|Proto|Diff|Png|Jpe?g|Gif|Svg|Webp|Tiff?|Bmp|Heic|Avif|" +
  "Ico|Psd|Eps|Wav|Flac|Ogg|Webm|Mov|Avi|Mkv|Zip|Gz|Xz|Tar|Tgz|Rar|Iso|Dmg|Exe|Dll|Msi|Apk|Jar|Deb|Rpm|Pem|Crt|Cer|Pfx|Csr|" +
  "Db|Sqlite|Mdb|Accdb|Dat|Sql|Eml|Msg|Log|Ics|Vcf|Srt|Vtt|Ttf|Otf|Woff|Bak|Tmp|Orig";
// What goes on with a file name, a path, a URL or a key after a word, where a sentence has a space or a closing mark.
const NAME_GOES_ON = String.raw`[/\\=&@%#+(\[{$^]|~(?!~)|[,;:?!)\]}]\w`;
// The first word of a sentence that follows a full stop with no space: a capital and small letters, or "I". Any other
// spelling ("INV-1042.next", ".NEXT", ".A") may as well be an extension or a version, so the id stays part of a longer name.
const NEXT_SENTENCE =
  String.raw`(?!(?:${EXTENSIONS})\b)[A-Z\u00c0-\u00de\u0391-\u03a9\u0400-\u042f][^\W\d_A-Z]+(?!\w|-[\w\-]|${NAME_GOES_ON}|\._*[^\W_])|I(?=[ '\u2019])`;

// What tells a name from a sentence in the unbroken text before an id: group 1 a path or a URL, group 2 a key, a list with
// no spaces or the like. Anything else here ends that text: a space, a quote, a tag, a table's "|".
const NAME_EDGE = compile(
  String.raw`(/|\\(?=\w))|([,;=&+@:%)\]}?!$^]|(?<!~)~(?!~)|(?<=\w)[(\[{#])|[\s"`+"`"+String.raw`<>|]|(?<!\w)'|'(?!\w)`,
);

// The characters read as a dash, for an id looked for in another spelling: "-" and ten more.
const DASHES = [..."-\u2010\u2011\u2012\u2013\u2014\u2015\u2212\ufe58\ufe63\uff0d"];

// Where Markdown's italics can end, and where the line does.
const EMPHASIS_END = compile(String.raw`_(?!\w)|\n`);

/** `text` in one letter case with each of DASHES as "-": whether an id can be in a text at all, before the pattern runs.
 * Lower case first, since "\u1e9e" has no other upper case and "\u00df" has "SS". */
export function folded(text: string): string {
  return DASHES.reduce((t, dash) => t.replaceAll(dash, "-"), text.toLowerCase().toUpperCase());
}

let foldGroups: Map<string, string[]> | null = null;

/** Every character that is `c` in another letter case: those `folded` makes the same. */
function caseSpellings(c: string): string[] {
  // ASCII needs no table: two cases, and the two other letters whose upper case is an ASCII one.
  if (c < "\u0080") {
    const upper = c.toUpperCase();
    return [...new Set([c.toLowerCase(), upper]), ...(upper === "I" ? ["\u0131"] : upper === "S" ? ["\u017f"] : [])];
  }
  if (foldGroups === null) {
    foldGroups = new Map();
    for (let cp = 0x41; cp < 0x20000; cp++) {
      const char = String.fromCodePoint(cp);
      const key = char.toLowerCase().toUpperCase();
      if (key === char && char.toLowerCase() === char) continue;
      const group = foldGroups.get(key);
      if (group === undefined) foldGroups.set(key, [char]);
      else group.push(char);
    }
  }
  return foldGroups.get(c.toLowerCase().toUpperCase()) ?? [c];
}

/** A pattern for `text` in either letter case and with any of DASHES where it has one. `capture`: group 1 is its first dash
 * when that is not the one `text` has, and is unset otherwise. */
function eitherCase(text: string, capture: boolean): string {
  let open = capture;
  const oneOf = (chars: string[]): string => `[${chars.map((c) => reEscape(c)).join("")}]`;
  return [...text].map((c) => {
    if (DASHES.includes(c)) {
      const dash = open ? `(?:${reEscape(c)}|(${oneOf(DASHES.filter((d) => d !== c))}))` : oneOf(DASHES);
      open = false;
      return dash;
    }
    const spellings = caseSpellings(c);
    return spellings.length > 1 ? oneOf(spellings) : reEscape(c);
  }).join("");
}

/** found_in: is `needle` present in any haystack as a whole token, in any of its `readings` (#296)? It is not inside a
 * longer one: "INV-10420", "INV-1042-B", "INV-1042.pdf", "INV-1042_old", "3.1042". Around it may stand what a sentence
 * or Markdown puts there: "INV-1042.", "INV-1042.Next", "_INV-1042_", "INV-1042- ", "INV-1042--which". An ellipsis or a
 * dash may stand before a needle with a letter in it; before a bare number they can be a mask or a minus sign. One full
 * stop before it ("Done.INV-1042") is left alone: "backup.INV-1042" is spelled the same way. In a path or a URL
 * nothing of that is a sentence's ("/INV-1042.Invoice", "/INV-1042--draft"), and a joined word is a name's too beside what
 * a name, a key or a list with no spaces has ("a=INV-1042.Invoice", "INV-1042.Invoice,x"): only clear prose counts. A
 * space ends a path, a quoted one too. `anyCase`: in either letter case, where the other case is one letter too, and with
 * any of DASHES for its "-". Written with another dash, it is inside a longer id when that same dash goes on to a letter
 * or digit, as "INV-1042-B" is; written with its own, every other dash beside it is punctuation. */
export function foundIn(needle: string, haystacks: Iterable<string>, anyCase = false): boolean {
  const text = nfc(needle);
  const chars = [...text];
  // A letter that makes a token longer. A needle that itself ends in an unspaced script has no edge to see there.
  const letter = (edge: string | undefined): string =>
    edge !== undefined && UNSPACED_RE.search(edge) ? String.raw`[^\W_]` : String.raw`[^\W_${UNSPACED}]`;
  const [before, after] = [letter(chars[0]), letter(chars.at(-1))];
  const starts = (mark: string): string => String.raw`(?<=${mark})(?<![_.\-]${mark})(?<!${before}${mark})`;
  // What makes the id part of a longer name. 255: no file name is longer.
  const longer = String.raw`_*(?:-_*)?(?:\.(?!${NEXT_SENTENCE})_*)?${after}|[_\-]{1,255}(?:${NAME_GOES_ON})|[${UNSPACED}]{1,255}\.[a-z0-9]|` +
    String.raw`--[\w\-]{0,255}(?:\.(?!${NEXT_SENTENCE})_*[^\W_]|${NAME_GOES_ON})`;
  // The needle comes first, so that a long text is checked only where the needle stands in it.
  const plain = anyCase ? eitherCase(text, false) : reEscape(text);
  const sameDash = anyCase && chars.some((c) => DASHES.includes(c)) ? `(?!(?:\\1)_*${after})(?<!${before}(?:\\1)${plain})` : "";
  const literal = anyCase ? eitherCase(text, true) : plain;
  const pattern = (right: string, lefts: string[]): Pattern =>
    compile(`${literal}(?!${right})${sameDash}(?<=(?:${lefts.join("|")})${plain})`);
  // The id and nothing that could make it a longer name, which counts anywhere, a path included.
  const alone = pattern(String.raw`[\w\-]|\._*[^\W_]`, [String.raw`(?<![\w.\-])`]);
  const inText = [pattern(longer, [starts("")])];
  if (HAS_LETTER.search(text)) {
    inText.push(pattern(`${longer}|${NAME_GOES_ON}`, [String.raw`(?<=\.\.)`]));
    inText.push(pattern(String.raw`${longer}|--\w|\.\w|${NAME_GOES_ON}`, [starts("-"), "(?<=--)"]));
  }
  // Markdown's underscores come in pairs; "_INV-1042" with none to close it on its line is another name. Group "word": a
  // word is joined to the id.
  const italic = compile(pattern(`${longer}|${NAME_GOES_ON}`, ["_", "__", "___"].map(starts)).pattern +
    String.raw`(?=(?P<word>_*(?:-[\-_]*)?(?:\._*)?[^\W_])?)`);
  /** Whether a match, asked for left to right, has no path before it in its unbroken text, nor, unless `keys`, a key or
   * a list. */
  const proseIn = (r: string): ((m: Match, keys: boolean) => boolean) => {
    const edges = NAME_EDGE.finditer(r);
    let step = edges.next();
    let [path, key] = [false, false];
    return (m, keys) => {
      for (; step.done !== true && step.value.start() < m.start(); step = edges.next()) {
        const [slash, mark] = [step.value.group(1) !== null, step.value.group(2) !== null];
        path = slash || (mark && path);
        key = mark || (slash && key);
      }
      return !path && (keys || !key);
    };
  };
  const found = (re: Pattern, r: string): boolean => {
    const prose = proseIn(r);
    for (const m of re.finditer(r)) if (prose(m, false)) return true;
    return false;
  };
  const inItalics = (r: string): boolean => {
    const [prose, ends] = [proseIn(r), EMPHASIS_END.finditer(r)];
    const next = () => {
      const step = ends.next();
      return step.done === true ? null : step.value;
    };
    let end = next();
    for (const m of italic.finditer(r)) {
      while (end !== null && end.start() < m.end()) end = next();
      if (end === null) return false;
      if (end.group(0) === "_" && prose(m, m.group("word") === null)) return true;
    }
    return false;
  };
  const key = anyCase ? folded(text) : text;
  const parts = ASCII_WORD.findall(key) as string[];
  for (const h of haystacks) {
    const written = nfc(h);
    // Reading the escapes costs the most, and only these can put together a word the text does not show.
    const shown = anyCase ? folded(written) : written;
    if (!HIDES_LETTERS.search(written) && !parts.every((part) => shown.includes(part))) continue;
    for (const r of readings(written)) {
      if (!(anyCase ? folded(r) : r).includes(key)) continue;
      if (alone.search(r) || inText.some((re) => found(re, r)) || (r.includes("_") && inItalics(r))) return true;
    }
  }
  return false;
}

/** The exit path a loader takes on an error: die, bad_run, or a caller's own. Python lets it return; then the
 * loader returns None. */
export type OnError = (message: string) => void;

/** load_text: read a whole text file through the shared error contract (strict UTF-8, universal newlines). */
export function loadText(path: string, onError: OnError | null = null): string | null {
  const fail = onError ?? die;
  let bytes: Uint8Array;
  try {
    bytes = readPath(path);
  } catch (e) {
    if (e instanceof PyValueError) throw e;
    fail(`bad input: ${osErrorStr(e, path)}`);
    return null;
  }
  try {
    return decodeTextFile(bytes);
  } catch (e) {
    if (!(e instanceof PyValueError)) throw e;
    fail(`bad input: ${path}: not valid utf-8 text: ${e.message}`);
    return null;
  }
}

/** open(path).read()'s bytes. A NUL in the path is Python's ValueError("embedded null byte"), which is not an
 * OSError. */
function readPath(path: string): Uint8Array {
  if (path.includes("\0")) throw new PyValueError("embedded null byte");
  return readFileSync(path);
}

// -- where a command may write ---------------------------------------------------------------------------------------
// The skills pre-approve every `evalup` command, so an output path is not something a user saw and allowed. Each path
// a caller names for writing passes outputRefusal: evalup writes in a scratch directory, in the state location's own
// folders, and new report files where it was started, and through no symlink. Anywhere else, the text goes to
// stdout and the shell puts it where its user says.

/** The state location's folders a named output may go into, and what a named output file may be. */
const OUTPUT_DIRS = ["work", "reports", "simulations", "judge"];
const OUTPUT_SUFFIXES = [".json", ".jsonl", ".html", ".htm", ".yaml", ".yml"];

/** Is `path` `root` or below it? Both real paths. */
function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith("/") ? root : root + "/");
}

/** The user's home directory, its symlinks resolved. */
export function homeDir(): string {
  return osPath.realpath(homedir());
}

/** evalup's own per-user directory: what the user approved (_trust.ts). No output path may enter it. */
export function userConfigDir(): string {
  const base = process.env["XDG_CONFIG_HOME"];
  return osPath.join(base && osPath.isabs(base) ? base : osPath.join(homedir(), ".config"), "evalup");
}

/** Is `real` in a scratch directory? A home directory that itself sits in one (a sandbox's) is not scratch. */
function inScratch(real: string): boolean {
  const home = homeDir();
  const env = process.env;
  for (const dir of [env["TMPDIR"], env["TMP"], env["TEMP"], env["RUNNER_TEMP"], tmpdir(), "/tmp", "/var/tmp"]) {
    if (!dir || !osPath.isabs(dir)) continue;
    const root = osPath.realpath(dir);
    if (within(root, home) && (root === "/" || root === home || within(home, real))) continue;
    if (within(root, real)) return true;
  }
  return false;
}

/** Can `dir` (a real path) be a state location? Never the root, the home directory or a parent of it. `folder`: a
 * folder that marks one too. */
export function stateLike(dir: string, folder: string | null = null): boolean {
  if (within(dir, homeDir())) return false;
  return osPath.basename(dir) === ".evalup" ||
    ["adapter.yaml", "profile.yaml"].some((name) => osPath.isfile(osPath.join(dir, name))) ||
    (folder !== null && osPath.isdir(osPath.join(dir, folder)));
}

/** A path relative to its root with no part that starts with a dot: nothing in `.git`, `.claude`, `.github`. */
export function noDotPart(rel: string): boolean {
  return rel.split("/").every((part) => !part.startsWith("."));
}

/** Why `path`, which the caller named for writing a file (or, with `dir`, a directory of them), is refused, or null. */
export function outputRefusal(path: string, dir = false): string | null {
  if (["/dev/null", "/dev/stdout", "/dev/stderr"].includes(path) || path.startsWith("/dev/fd/")) return null;
  const full = osPath.abspath(path);
  if (!dir && osPath.islink(full)) return `refused: ${path} is a symlink; name the file itself`;
  if (!dir && osPath.isfile(full) && statSync(full).nlink > 1) {
    return `refused: ${path} has more than one hard link, so it is another file too; delete it first`;
  }
  const real = dir ? osPath.realpath(full) : osPath.join(osPath.realpath(osPath.dirname(full)), osPath.basename(full));
  const config = osPath.realpath(userConfigDir());
  if (within(config.toLowerCase(), real.toLowerCase())) return `refused: ${path} is in evalup's own settings, ${config}`;
  if (inScratch(real)) return null;
  const linked = rootLink(osPath.dirname(full));
  if (linked !== null) return linked;
  const kindOk = dir || OUTPUT_SUFFIXES.some((s) => real.toLowerCase().endsWith(s));
  if (kindOk) {
    for (let at = osPath.dirname(real); at !== "/"; at = osPath.dirname(at)) {
      const rel = real.slice(at.length + 1);
      if (OUTPUT_DIRS.includes(rel.split("/", 1)[0] as string) && noDotPart(rel) && stateLike(at)) return null;
    }
    const cwd = osPath.realpath(".");
    const home = homeDir();
    if (cwd !== real && within(cwd, real) && noDotPart(real.slice(cwd.length + 1)) && (cwd === home || !within(cwd, home))) {
      if (!osPath.lexists(real)) return null;
      // A run directory is written to again by its own later steps.
      if (dir && osPath.isdir(real) && (readdirSync(real).length === 0 || osPath.isfile(osPath.join(real, "manifest.yaml")))) {
        return null;
      }
      return `refused: ${path} exists, and outside the state location and the temp directory evalup only creates files. ` +
        "Delete it first, or write under <state>/work/";
    }
  }
  return `refused: ${path} (${real}) is not a place evalup writes to: it writes ${dir ? "directories" : OUTPUT_SUFFIXES.join(", ") + " files"} ` +
    `under <state>/{${OUTPUT_DIRS.join(",")}}/, where <state> holds adapter.yaml or profile.yaml, in the temp directory, ` +
    "or new ones below the current directory" + (dir ? "" : ". To put the output elsewhere, leave the option out and redirect stdout");
}

/** Why a state location, a run or a conversation at `root` is refused, or null: it, or a directory between it and its
 * state location, is a symlink. A project can ship any of those. A link above the state location is the user's own
 * (`/tmp`, a linked home or code directory). The state location is told by the names evalup gives: `.evalup`, or the
 * parent of `reports` or `simulations`; without one of them only `root` itself is looked at. */
export function rootLink(root: string): string | null {
  const parts = osPath.abspath(root).split("/");
  let first = parts.length - 1;
  parts.forEach((name, i) => {
    if (name === ".evalup") first = Math.min(first, i);
    else if (["reports", "simulations"].includes(name) && i > 1) first = Math.min(first, i - 1);
  });
  for (let i = Math.max(first, 1); i < parts.length; i++) {
    const at = parts.slice(0, i + 1).join("/");
    if (osPath.islink(at)) {
      return `refused: ${at} is a symlink, and evalup writes inside it. Name the real directory; to keep the state ` +
        "elsewhere, set state_location in adapter.yaml instead of linking";
    }
  }
  return null;
}

/** Why evalup will not write at `root`/`rel...`, a place it names itself in a directory its caller named, or null: a
 * symlink on the way there from `root`, or anywhere below it. A cloned project can ship its state and its runs with
 * a link in place of a folder or a file evalup writes, and the write would land wherever that points. */
export function linkRefusal(root: string, ...rel: string[]): string | null {
  const linked = rootLink(root);
  if (linked !== null) return linked;
  const why = (link: string): string =>
    `refused: ${link} is a symlink, and evalup writes there: it would write outside ${root}. Remove the link`;
  let at = osPath.realpath(root);
  for (const part of rel.flatMap((r) => r.split("/"))) {
    at = osPath.join(at, part);
    if (osPath.islink(at)) return why(at);
    if (!osPath.exists(at)) return null;
  }
  const dirs = osPath.isdir(at) ? [at] : [];
  for (let dir = dirs.pop(); dir !== undefined; dir = dirs.pop()) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = osPath.join(dir, entry.name);
      if (entry.isSymbolicLink()) return why(path);
      if (entry.isDirectory()) dirs.push(path);
    }
  }
  return null;
}

/** Why the holdout ledger at `path` is refused, or null: it is a file of the state's own, or a scratch one. */
export function ledgerRefusal(stateDir: string, path: string): string | null {
  const rel = osPath.relpath(osPath.realpath(osPath.dirname(path)), osPath.realpath(stateDir));
  if (!osPath.islink(path) && (rel === "." || noDotPart(rel) || outputRefusal(path) === null)) return null;
  return `the holdout ledger ${pyRepr(path)} must be a file inside the state location ${stateDir}`;
}

/** open(path, "w") for an output outputRefusal let through: never through a symlink put there since. */
export function openOutput(path: string, flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC): number {
  const nofollow = path.startsWith("/dev/") ? 0 : fsConstants.O_NOFOLLOW;
  return openSync(path, flags | nofollow, 0o666);
}

/** write_output: write `text` to `path`, or to stdout when `path` is falsy. `named`: the caller of the command gave
 * the path; false for a file the script names itself, in a directory it has checked. */
export function writeOutput(path: string | null, text: string, onError: OnError | null = null, named = true): void {
  if (!path) {
    writeStdout(text);
    return;
  }
  if (path.includes("\0")) throw new PyValueError("embedded null byte");
  const refusal = named ? outputRefusal(path) : null;
  if (refusal !== null) {
    (onError ?? die)(refusal);
    return;
  }
  let fd: number;
  try {
    // open(path, "w") truncates before the text is encoded: a lone surrogate still leaves an empty file, as in
    // Python.
    fd = openOutput(path);
  } catch (e) {
    (onError ?? die)(`cannot write output: ${osErrorStr(e, path)}`);
    return;
  }
  try {
    const bytes = utf8Encode(text);
    try {
      writeAll(fd, bytes);
    } catch (e) {
      (onError ?? die)(`cannot write output: ${osErrorStr(e, path)}`);
    }
  } finally {
    closeSync(fd);
  }
}

/** BadJSON: text that json.loads accepts or chokes on, and this package refuses. A ValueError. */
export class BadJSON extends PyValueError {
  override name = "BadJSON";
}

/** _reject_constant. */
function rejectConstant(name: string): never {
  throw new BadJSON(
    `${name} is not JSON: a non-finite number has no strict-JSON ` +
      "spelling, so it cannot be compared, and one reaching " +
      "verdict.json makes the review viewer's JSON.parse throw",
  );
}

/** loads_strict: json.loads, minus NaN/Infinity, the int digit limit's ValueError and RecursionError: all BadJSON. */
export function loadsStrict(text: string): JsonValue {
  try {
    return loads(text, { parseConstant: rejectConstant });
  } catch (e) {
    if (e instanceof PyRecursionError) throw new BadJSON("nested too deeply to parse");
    if (e instanceof BadJSON) throw e;
    // JSONDecodeError, and the int digit limit
    if (e instanceof PyValueError) throw new BadJSON(e.message);
    throw e;
  }
}

/** load_json(path, on_error=None, strict=True). */
export function loadJson(path: string, onError: OnError | null = null, strict = true): JsonValue | null {
  const fail = onError ?? die;
  try {
    const text = loadText(path, fail);
    if (text === null) throw new PyTypeError("the JSON object must be str, bytes or bytearray, not NoneType");
    return strict ? loadsStrict(text) : loads(text);
  } catch (e) {
    if (e instanceof PyValueError || e instanceof PyRecursionError) {
      fail(`bad input: ${path}: ${e.message}`);
      return null;
    }
    throw e;
  }
}

/** load_object. */
export function loadObject(path: string): PyDict<JsonValue> {
  const doc = loadJson(path);
  if (!isDict(doc)) die(`${path}: expected a JSON object, got ` + `${pyTypeName(doc)}`);
  return doc;
}

// -- reading a finished run (run_history.py, score_cost.py) ---------------

// SS9(b): both are REQUIRED_ALWAYS, so a directory with neither is not a run.
export const RUN_MANIFEST = "manifest.yaml";
export const RUN_RESULTS = "results.json";
// SS9(c) writes this only after the completeness check passes.
export const QUOTABLE_STATUS = "ok";

/** BadRun: one unreadable run artifact names itself rather than sinking the report. */
export class BadRun extends Error {
  override name = "BadRun";
}

/** bad_run. Like any Python exception, str() of the message. */
export function badRun(message: unknown): never {
  throw new BadRun(pyStr(message));
}

/** os.path.basename: everything after the last "/" (Node's basename also drops a trailing slash). */
function pyBasename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** read_run_json(path, on_error=bad_run): read one run artifact through load_json's error contract, as an
 * object. */
export function readRunJson(path: string, onError: OnError = badRun): PyDict<JsonValue> {
  const doc = loadJson(path, onError);
  if (!isDict(doc)) onError(`${pyBasename(path)}: expected a JSON object, got ` + `${pyTypeName(doc)}`);
  return doc as PyDict<JsonValue>;
}

/** os.path.isfile. */
function isFile(path: string): boolean {
  if (path.includes("\0")) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** read_optional_run_json: a conditional artifact. Absent -- or unreadable -- is null. */
export function readOptionalRunJson(path: string): PyDict<JsonValue> | null {
  if (!isFile(path)) return null;
  try {
    return readRunJson(path);
  } catch (e) {
    if (e instanceof BadRun) return null;
    throw e;
  }
}

/** quotable_summary: results.json's summary, or BadRun. */
export function quotableSummary(results: PyDict<JsonValue>, refusal: (status: JsonValue) => string): PyDict<JsonValue> {
  const summary = get(results, "summary");
  if (!isDict(summary)) badRun("results.json has no summary object");
  const status = get(summary, "status");
  if (!pyEq(status, QUOTABLE_STATUS)) badRun(refusal(status));
  return summary;
}

/** load_trajectory: the tool_calls list from a trajectory file. */
export function loadTrajectory(path: string): PyDict<JsonValue>[] {
  let doc = loadJson(path);
  if (isDict(doc) && isDict(get(doc, "trajectory"))) {
    // The runner never scores one; a direct call must not either (#299).
    if (pyEq(get(doc, "status"), "incomplete")) {
      die(
        `${path}: evalup normalize-trace reports status 'incomplete' (see its checks), so its tool-call list may ` +
          "miss calls and scoring it would pass by omission",
      );
    }
    doc = get(doc, "trajectory");
  }
  if (!isDict(doc) || !Array.isArray(get(doc, "tool_calls"))) {
    die(`${path}: expected an object with a 'tool_calls' list ` + "(evalup normalize-trace output or a bare trajectory)");
  }
  const calls = get(doc, "tool_calls") as JsonValue[];
  calls.forEach((call, i) => {
    if (!isDict(call)) die(`${path}: tool_calls[${i}] must be an object, got ` + `${pyTypeName(call)}`);
    const name = get(call, "name");
    if (typeof name !== "string" || !strip(name)) {
      die(
        `${path}: tool_calls[${i}].name must be a non-empty string, got ` +
          `${pyRepr(name)} -- a call with no name matches no forbidden-tool or ` +
          "expected-tool entry, so scoring it would pass by omission. " +
          "From a trace this means the execute_tool span lacks " +
          "gen_ai.tool.name (evalup normalize-trace reports it as " +
          "checks.unnamed_tool_spans); fix the instrumentation",
      );
    }
  });
  return calls as PyDict<JsonValue>[];
}

/** isinstance(x, collections.abc.Hashable) for a parsed JSON value: everything but a list or a dict. */
function isHashable(x: unknown): boolean {
  return !Array.isArray(x) && !isDict(x);
}

/** load_jsonl(path, unique_key=None, required_keys=()). */
export function loadJsonl(
  path: string,
  uniqueKey: string | null = null,
  requiredKeys: readonly string[] = [],
): PyDict<JsonValue>[] {
  const rows: PyDict<JsonValue>[] = [];
  const seen = new PyDict<true, PyKey>();
  splitlines(loadText(path) as string).forEach((rawLine, index) => {
    const lineno = index + 1;
    const line = strip(rawLine);
    if (!line) return;
    let row: JsonValue;
    try {
      row = loadsStrict(line);
    } catch (e) {
      if (e instanceof BadJSON) die(`${path}:${lineno}: ${e.message}`);
      throw e;
    }
    if (!isDict(row)) die(`${path}:${lineno}: expected a JSON object, got ` + `${pyTypeName(row)}`);
    for (const required of requiredKeys) {
      if (!row.has(required)) die(`${path}:${lineno}: missing required key ${pyRepr(required)}`);
    }
    if (uniqueKey !== null) {
      const dedupeKey = get(row, uniqueKey);
      // A list/dict id would raise TypeError out of the set.
      if (!isHashable(dedupeKey)) {
        die(`${path}:${lineno}: ${pyRepr(uniqueKey)} must be a scalar id, got ` + `${pyTypeName(dedupeKey)}`);
      }
      if (seen.has(dedupeKey as PyKey)) die(`${path}:${lineno}: duplicate ${uniqueKey} ${pyRepr(dedupeKey)}`);
      seen.set(dedupeKey as PyKey, true);
    }
    rows.push(row);
  });
  return rows;
}

// ---------------------------------------------------------------------------------------------------------------
// TypeScript only: no Python twin.

const PLUGIN_ROOT = dirname(import.meta.dir);

/** The argv that starts the sibling script at `scriptPath` (docs/ts-port-handoff.md §6): Python's
 * `[sys.executable, path]`. The caller appends the script's own arguments. Every flag is required: --no-install
 * (a missing import is an error, never a fetch), --no-env-file (the user's .env is the app's secrets), and
 * --config=<plugin>/bunfig.toml with its `=` (else Bun reads the bunfig.toml of the working directory, which is the
 * user's project, and runs its preload inside the script), and --tsconfig-override=<plugin>/tsconfig.json (else Bun
 * reads the working directory's tsconfig.json, whose `"paths": {"*": ["./f.ts"]}` runs f.ts in the script's place,
 * exit 0; on the 1.4.3 floor the flag prints nothing, where 1.4.2 printed an `Internal error` line every run). */
export function scriptArgv(scriptPath: string): string[] {
  return [
    process.execPath,
    "--no-install",
    "--no-env-file",
    `--config=${join(PLUGIN_ROOT, "bunfig.toml")}`,
    `--tsconfig-override=${join(PLUGIN_ROOT, "tsconfig.json")}`,
    scriptPath,
  ];
}

/** The key scripts/evalup.ts sets on globalThis to the path of the CLI it dispatches to, before importing it. */
export const DISPATCHED = Symbol.for("evalup.dispatched");

/** The key scripts/evalup.ts sets beside DISPATCHED to the command a user typed (`evalup gate`), so the CLI's usage
 * and error lines name that command rather than its file (_argparse's default prog). */
export const DISPATCHED_PROG = Symbol.for("evalup.dispatched-prog");

/** Whether the module whose `import.meta` this is runs as the program: started directly (`bun x.ts`, Bun's
 * `import.meta.main`), or imported by scripts/evalup.ts (bin/evalup) as the subcommand it runs, the start Python's
 * dispatcher made by exec. Every CLI's entry block is `if (isMain(import.meta))`, so both starts run the same code,
 * SIGINT handling included. */
export function isMain(meta: ImportMeta): boolean {
  return meta.main || (globalThis as Record<symbol, unknown>)[DISPATCHED] === meta.path;
}

function writeAll(fd: number, bytes: Uint8Array): void {
  // Bun makes fd 1 non-blocking once process.stdout is touched (even reading isTTY), and a full pipe then fails
  // with EAGAIN where Python's blocking write waits. Wait and retry, so nothing is cut short.
  let off = 0;
  while (off < bytes.length) {
    try {
      off += writeSync(fd, bytes, off);
    } catch (e) {
      if ((e as { code?: unknown }).code !== "EAGAIN") throw e;
      Bun.sleepSync(1);
    }
  }
}

/** sys.stdout.write(text), synchronous so it is ordered with die's and argparse's writes and complete before an
 * exit. Strict UTF-8: a lone surrogate raises UnicodeEncodeError, as Python's stdout does. A reader gone is
 * Python's: see "sys.stdout and sys.stderr" below. */
export function writeStdout(text: string): void {
  streamWrite(stdoutStream(), utf8Encode(text), text);
}

/** print(text): two writes to sys.stdout, the text and then its newline, as Python's print makes them -- and one
 * write(2), as Python's buffer reaches the fd whole. */
export function printStdout(text: string): void {
  streamPrint(stdoutStream(), utf8Encode(text), text);
}

/** The bytes to fd 1 at once, outside the model below: for run_cases.ts, whose own buffer is Python's stdout and
 * calls this for each write that buffer makes. An OSError is thrown as the fs error. */
export function writeStdoutRaw(text: string): void {
  writeAll(1, utf8Encode(text));
}

// strerror() as the C library words it, for the errors a file read or write can meet. The platform's own wording
// where glibc and macOS differ.
const DARWIN = process.platform === "darwin";
const STRERROR: Record<string, string> = {
  EPERM: "Operation not permitted",
  ENOENT: "No such file or directory",
  EIO: "Input/output error",
  ENXIO: DARWIN ? "Device not configured" : "No such device or address",
  EBADF: "Bad file descriptor",
  EAGAIN: "Resource temporarily unavailable",
  EACCES: "Permission denied",
  EBUSY: DARWIN ? "Resource busy" : "Device or resource busy",
  EEXIST: "File exists",
  ENOTDIR: "Not a directory",
  EISDIR: "Is a directory",
  EINVAL: "Invalid argument",
  ENFILE: DARWIN ? "Too many open files in system" : "Too many open files in system",
  EMFILE: "Too many open files",
  ETXTBSY: "Text file busy",
  EFBIG: "File too large",
  ENOSPC: "No space left on device",
  EROFS: "Read-only file system",
  ELOOP: "Too many levels of symbolic links",
  ENAMETOOLONG: "File name too long",
  EDQUOT: DARWIN ? "Disc quota exceeded" : "Disk quota exceeded",
  // The socket errors _pyhttp meets (stage 3): str(ConnectionResetError) and its kin, as urllib's callers print them.
  EPIPE: "Broken pipe",
  ECONNRESET: "Connection reset by peer",
  ECONNREFUSED: "Connection refused",
  ECONNABORTED: "Software caused connection abort",
  ETIMEDOUT: DARWIN ? "Operation timed out" : "Connection timed out",
  EHOSTUNREACH: "No route to host",
  ENETUNREACH: "Network is unreachable",
  EHOSTDOWN: "Host is down",
  ENETDOWN: "Network is down",
  ENETRESET: "Network dropped connection on reset",
  EADDRINUSE: "Address already in use",
  EADDRNOTAVAIL: DARWIN ? "Can't assign requested address" : "Cannot assign requested address",
  ENOTCONN: DARWIN ? "Socket is not connected" : "Transport endpoint is not connected",
  ESHUTDOWN: DARWIN ? "Can't send after socket shutdown" : "Cannot send after transport endpoint shutdown",
  EAFNOSUPPORT: DARWIN ? "Address family not supported by protocol family" : "Address family not supported by protocol",
  ENOBUFS: "No buffer space available",
};

/** str(OSError) as Python prints it for a failed open of `filename`: `[Errno 2] No such file or directory:
 * 'x.json'`; with no `filename` (a socket error), `[Errno 54] Connection reset by peer`. From a Node/Bun error's
 * `code`; an error with no code, or one outside the table above, keeps Bun's own message (docs/ts-port-handoff.md
 * §4 item 3). */
export function osErrorStr(e: unknown, filename?: string): string {
  const code = (e as { code?: unknown } | null)?.code;
  const errnos = osConstants.errno as Record<string, number | undefined>;
  if (typeof code === "string" && code in STRERROR && errnos[code] !== undefined) {
    const text = `[Errno ${errnos[code]}] ${STRERROR[code] as string}`;
    return filename === undefined ? text : `${text}: ${pyRepr(filename)}`;
  }
  return e instanceof Error ? e.message : String(e);
}

// ---------------------------------------------------------------------------------------------------------------
// TypeScript only, added in stage 2a: what the CLIs call from Python's standard library and Node does otherwise.
// Node's path.join and path.resolve normalise (`a/../b` is `b`), fs.realpathSync refuses a path that does not
// exist, Bun.spawnSync searches a default PATH when PATH is empty, and Bun's clocks are not Python's.

/** os.path (posixpath) as CPython 3.11 writes it: plain string operations, no normalising unless asked. */
export const osPath = {
  /** os.path.join(a, *p): an absolute component restarts the path. */
  join(a: string, ...p: string[]): string {
    let path = a;
    for (const b of p) {
      if (b.startsWith("/")) path = b;
      else if (!path || path.endsWith("/")) path += b;
      else path += "/" + b;
    }
    return path;
  },
  /** os.path.split. */
  split(p: string): [string, string] {
    const i = p.lastIndexOf("/") + 1;
    let head = p.slice(0, i);
    const tail = p.slice(i);
    if (head && head !== "/".repeat(head.length)) head = rstrip(head, "/");
    return [head, tail];
  },
  /** os.path.basename. */
  basename(p: string): string {
    return p.slice(p.lastIndexOf("/") + 1);
  },
  /** os.path.dirname. */
  dirname(p: string): string {
    return osPath.split(p)[0];
  },
  /** os.path.isabs. */
  isabs(p: string): boolean {
    return p.startsWith("/");
  },
  /** os.path.normpath: `//` at the start is kept, `///` is `/`. */
  normpath(path: string): string {
    if (path === "") return ".";
    let initial = path.startsWith("/") ? 1 : 0;
    if (initial && path.startsWith("//") && !path.startsWith("///")) initial = 2;
    const comps: string[] = [];
    for (const comp of path.split("/")) {
      if (comp === "" || comp === ".") continue;
      if (comp !== ".." || (!initial && comps.length === 0) || (comps.length > 0 && comps.at(-1) === "..")) {
        comps.push(comp);
      } else if (comps.length > 0) comps.pop();
    }
    const out = "/".repeat(initial) + comps.join("/");
    return out || ".";
  },
  /** os.path.abspath: joined onto os.getcwd(), then normpath. */
  abspath(p: string): string {
    return osPath.normpath(osPath.isabs(p) ? p : osPath.join(process.cwd(), p));
  },
  /** os.path.realpath(p) (strict=False): symlinks resolved component by component; a missing component is kept. */
  realpath(p: string): string {
    return osPath.abspath(joinRealpath("", p, new Map())[0]);
  },
  /** os.path.relpath(path, start=os.curdir). */
  relpath(path: string, start = "."): string {
    if (!path) throw new PyValueError("no path specified");
    const startList = osPath.abspath(start).split("/").filter((x) => x);
    const pathList = osPath.abspath(path).split("/").filter((x) => x);
    let i = 0;
    while (i < startList.length && i < pathList.length && startList[i] === pathList[i]) i++;
    const rel = [...Array<string>(startList.length - i).fill(".."), ...pathList.slice(i)];
    if (rel.length === 0) return ".";
    return osPath.join(rel[0] as string, ...rel.slice(1));
  },
  /** os.path.commonpath(paths). */
  commonpath(paths: readonly string[]): string {
    if (paths.length === 0) throw new PyValueError("commonpath() arg is an empty sequence");
    const abs = new Set(paths.map((p) => p.startsWith("/")));
    if (abs.size !== 1) throw new PyValueError("Can't mix absolute and relative paths");
    const parts = paths.map((p) => p.split("/").filter((c) => c && c !== "."));
    // min() and max() of lists of str: element by element, by code point.
    const lt = (a: string[], b: string[]): boolean => {
      const n = Math.min(a.length, b.length);
      for (let i = 0; i < n; i++) if (a[i] !== b[i]) return pyLess(a[i], b[i]);
      return a.length < b.length;
    };
    let s1 = parts[0] as string[];
    let s2 = s1;
    for (const s of parts.slice(1)) {
      if (lt(s, s1)) s1 = s;
      if (lt(s2, s)) s2 = s;
    }
    let common = s1;
    for (let i = 0; i < s1.length; i++) {
      if (s1[i] !== s2[i]) {
        common = s1.slice(0, i);
        break;
      }
    }
    return (abs.has(true) ? "/" : "") + common.join("/");
  },
  /** os.path.exists: os.stat, symlinks followed; any error (a NUL in the path too) is false. */
  exists(p: string): boolean {
    return statOrNull(p, true) !== null;
  },
  /** os.path.lexists: os.lstat. */
  lexists(p: string): boolean {
    return statOrNull(p, false) !== null;
  },
  /** os.path.isfile. */
  isfile(p: string): boolean {
    return statOrNull(p, true)?.isFile() ?? false;
  },
  /** os.path.isdir. */
  isdir(p: string): boolean {
    return statOrNull(p, true)?.isDirectory() ?? false;
  },
  /** os.path.islink. */
  islink(p: string): boolean {
    return statOrNull(p, false)?.isSymbolicLink() ?? false;
  },
};

function statOrNull(p: string, follow: boolean): Stats | null {
  if (p.includes("\0")) return null;
  try {
    return follow ? statSync(p) : lstatSync(p);
  } catch {
    return null;
  }
}

/** posixpath._joinrealpath (3.11, strict=False). */
function joinRealpath(path: string, rest: string, seen: Map<string, string | null>): [string, boolean] {
  if (rest.startsWith("/")) {
    rest = rest.slice(1);
    path = "/";
  }
  while (rest) {
    const cut = rest.indexOf("/");
    const name = cut < 0 ? rest : rest.slice(0, cut);
    rest = cut < 0 ? "" : rest.slice(cut + 1);
    if (!name || name === ".") continue;
    if (name === "..") {
      if (path) {
        const [head, tail] = osPath.split(path);
        path = tail === ".." ? osPath.join(head, "..", "..") : head;
      } else path = "..";
      continue;
    }
    const newpath = osPath.join(path, name);
    if (newpath.includes("\0")) throw new PyValueError("embedded null byte");
    let isLink: boolean;
    try {
      isLink = lstatSync(newpath).isSymbolicLink();
    } catch {
      isLink = false;
    }
    if (!isLink) {
      path = newpath;
      continue;
    }
    if (seen.has(newpath)) {
      const known = seen.get(newpath) ?? null;
      if (known !== null) {
        path = known;
        continue;
      }
      return [osPath.join(newpath, rest), false];
    }
    seen.set(newpath, null);
    const [resolved, ok] = joinRealpath(path, readlinkSync(newpath), seen);
    path = resolved;
    if (!ok) return [osPath.join(path, rest), false];
    seen.set(newpath, path);
  }
  return [path, true];
}

/** An fs error from makedirs, with the directory whose mkdir failed: Python's OSError.filename. */
export interface MakedirsError {
  code?: unknown;
  pyFilename?: string;
}

/** os.makedirs(name, exist_ok=...): each missing parent made first, so a failure names the directory that failed,
 * as Python's OSError does. Throws the fs error with `pyFilename` set; word it with osErrorStr(e, e.pyFilename). */
export function makedirs(name: string, existOk = false): void {
  let [head, tail] = osPath.split(name);
  if (!tail) [head, tail] = osPath.split(head);
  if (head && tail && !osPath.exists(head)) {
    try {
      makedirs(head, existOk);
    } catch (e) {
      // FileExistsError: another process made it first.
      if ((e as MakedirsError).code !== "EEXIST") throw e;
    }
    if (tail === ".") return;
  }
  if (name.includes("\0")) throw new PyValueError("embedded null byte");
  try {
    mkdirSync(name, 0o777);
  } catch (e) {
    if (!existOk || !osPath.isdir(name)) {
      (e as MakedirsError).pyFilename = name;
      throw e;
    }
  }
}

/** shutil.rmtree(path, ignore_errors=True) as CPython 3.11 runs it on macOS and Linux (`_use_fd_functions`: the
 * lstat/open/fstat guard, then `_rmtree_safe_fd`), every error ignored. So: a top path that cannot be lstat'ed or
 * opened (O_RDONLY: a mode-000 or -300 directory, a dangling symlink) is left; a symlink, to a directory or not, is
 * left (open follows it, so fstat differs from lstat); a file is left (its listing fails, then its rmdir). Inside,
 * an entry that is not a directory (a symlink to one included) is unlinked, never followed; a directory that
 * cannot be lstat'ed or opened is skipped, never rmdir'd, even when empty; one that was walked is rmdir'd, which
 * fails if anything in it stayed. Bun has no openat/unlinkat/fdopendir, so the listing, each lstat, unlink and
 * rmdir go by path (names are bytes, so a non-UTF-8 name is removed too). The fd opened and fstat'ed for each
 * directory gives Python's outcome for one it cannot open (skipped), but it is not Python's race guard: a
 * directory swapped for a symlink between that check and the path calls is followed here. A path past PATH_MAX
 * (a tree nested a few hundred levels) fails here where Python's fds reach it. */
export function rmtreeIgnoreErrors(path: string): void {
  let origSt: BigIntStats;
  try {
    origSt = lstatSync(path, { bigint: true });
  } catch {
    return;
  }
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  } catch {
    return;
  }
  let fdClosed = false;
  try {
    if (sameStat(origSt, fstatSync(fd, { bigint: true }))) {
      rmtreeSafeFd(Buffer.from(path));
      try {
        closeSync(fd);
      } catch {
        // close() should not be retried after an error.
      }
      fdClosed = true;
      try {
        rmdirSync(path);
      } catch {
        // ignore_errors=True
      }
    }
    // else: a symbolic link (rmtree's "Cannot call rmtree on a symbolic link"), ignored
  } finally {
    if (!fdClosed) {
      try {
        closeSync(fd);
      } catch {
        // ignore_errors=True
      }
    }
  }
}

/** os.path.samestat. */
function sameStat(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino === b.ino && a.dev === b.dev;
}

/** shutil._rmtree_safe_fd with onerror ignoring everything, on the directory `dir` the caller holds open. Python
 * reads each entry's type from d_type and lstats only a directory; here every entry is lstat'ed (Bun's buffer
 * Dirent has no name), which decides the same: an entry whose lstat fails sits in a directory without search
 * permission, where Python's stat fails for a directory and its unlink fails for anything else. */
function rmtreeSafeFd(dir: Buffer): void {
  let entries: Buffer[];
  try {
    entries = readdirSync(dir, { encoding: "buffer" });
  } catch {
    return;
  }
  for (const name of entries) {
    const fullname = Buffer.concat([dir, Buffer.from("/"), name]);
    let isDir: boolean;
    let origSt: BigIntStats | null = null;
    try {
      origSt = lstatSync(fullname, { bigint: true });
      isDir = origSt.isDirectory();
    } catch {
      // Python's d_type says what it is: a directory is skipped (its lstat failed), anything else is unlinked
      // (which fails for the same missing permission); skipping both leaves the same tree.
      continue;
    }
    if (isDir) {
      let dirfd: number;
      try {
        dirfd = openSync(fullname, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
      } catch {
        continue;
      }
      let dirfdClosed = false;
      try {
        if (sameStat(origSt, fstatSync(dirfd, { bigint: true }))) {
          rmtreeSafeFd(fullname);
          try {
            closeSync(dirfd);
          } catch {
            // close() should not be retried after an error.
          }
          dirfdClosed = true;
          try {
            rmdirSync(fullname);
          } catch {
            // ignore_errors=True
          }
        }
        // else: replaced by a symlink after the lstat, ignored
      } finally {
        if (!dirfdClosed) {
          try {
            closeSync(dirfd);
          } catch {
            // ignore_errors=True
          }
        }
      }
    } else {
      try {
        unlinkSync(fullname);
      } catch {
        // ignore_errors=True
      }
    }
  }
}

/** subprocess's search for `name` (os._execvpe): a name with a slash is used as it is; else each entry of PATH in
 * turn (os.defpath, "/bin:/usr/bin", when PATH is unset; an empty entry is the working directory), the first that
 * is an executable regular file. null where Python raises FileNotFoundError or PermissionError. Bun's own search
 * falls back to a default PATH when PATH is empty, so a script that must fail as Python does starts the path found
 * here. */
export function findExecutable(name: string): string | null {
  if (name.includes("/")) return name;
  const pathVar = process.env["PATH"];
  for (const dir of (pathVar ?? "/bin:/usr/bin").split(":")) {
    const candidate = osPath.join(dir, name);
    if (!osPath.isfile(candidate)) continue;
    try {
      accessSync(candidate, fsConstants.X_OK);
    } catch {
      continue;
    }
    return candidate.includes("/") ? candidate : "./" + candidate;
  }
  return null;
}

/** sys.stderr.write(text), synchronous. Python's stderr writes a lone surrogate as `\udXXX` (backslashreplace). A
 * reader gone is Python's: see "sys.stdout and sys.stderr" below. */
export function writeStderr(text: string): void {
  const safe = backslashReplace(text);
  streamWrite(stderrStream(), utf8Encode(safe), safe);
}

/** A lone surrogate as `\udXXX`, as sys.stderr's backslashreplace writes it. */
function backslashReplace(text: string): string {
  return text.isWellFormed()
    ? text
    : Array.from(text, (ch) => {
        const cp = ch.codePointAt(0) ?? 0;
        return cp >= 0xd800 && cp <= 0xdfff ? "\\u" + cp.toString(16) : ch;
      }).join("");
}

/** sys.stderr written as the interpreter writes a traceback or an "Exception ignored" (PyErr_Print,
 * PyErr_WriteUnraisable): an OSError is ignored, and what stays held fails again at exit (status 120). */
export function writeStderrQuiet(text: string): void {
  try {
    writeStderr(text);
  } catch (e) {
    if (!(e instanceof PyOSError)) throw e;
  }
}

/** print(text, file=sys.stderr): the text, then its newline, in one write(2) (the newline flushes them together). */
export function printStderr(text: string): void {
  const safe = backslashReplace(text);
  streamPrint(stderrStream(), utf8Encode(safe), safe);
}

// ---------------------------------------------------------------------------------------------------------------
// sys.stdout and sys.stderr when a reader is gone. CPython 3.11 writes each through a TextIOWrapper (text waits
// until it reaches the 8,192-byte chunk; on a line-buffered stream a write holding "\n" or "\r" is pushed through and
// flushed) over a BufferedWriter of st_blksize (a write that fits is held; else what is held is written first and a
// write still bigger than the buffer goes out at once). stdout is line-buffered on a terminal only, stderr always.
// A raw write that fails raises (BrokenPipeError for EPIPE) from the print that made it, and what the buffer held
// stays held; at exit (Py_FinalizeEx's flush_std_files) stdout's failed flush is "Exception ignored in: <stdout>"
// on stderr and stderr's is silent, and either makes the status 120.
//
// Here every write still goes to the fd at once (so the order of output, and an in-process test's capture, are
// unchanged), a print as one write(2) (text and newline together, as Python's buffer reaches the fd whole, so
// processes appending to one file do not tear lines); the model keeps Python's byte counts only. The first write that fails marks the stream's reader gone
// (nothing more is written to it), and from then on each raw write the model makes raises that error, where
// Python's would have, and the exit replays the finalization. run_cases.ts keeps its own async buffer for stdout
// (writeStdoutRaw) and shares stderr's.

const TEXT_CHUNK = 8192;

interface PyStream {
  readonly fd: 1 | 2;
  readonly name: string;
  readonly lineBuffering: boolean;
  readonly bufferSize: number;
  /** TextIOWrapper's pending bytes. */
  pending: number;
  /** BufferedWriter's held bytes. */
  held: number;
  /** The OSError the first failed write met: the reader is gone. */
  dead: { code?: unknown } | null;
}

let STDOUT_STREAM: PyStream | null = null;
let STDERR_STREAM: PyStream | null = null;
let STDIO_FINALIZE_HOOKED = false;
let STDIO_FINALIZE_SKIPPED = false;

/** The process ends as Python's did through os._exit or a signal, which skip Py_FinalizeEx: no flush_std_files is
 * replayed at exit, so its status stands (run_cases' dieAs). */
export function skipStdioFinalize(): void {
  STDIO_FINALIZE_SKIPPED = true;
}
/** An uncaught exception ends the process: Python prints its traceback through sys.stderr, Bun its report to fd 2
 * (§4.11). Set before Bun's report, which does not change. */
let UNCAUGHT = false;
process.on("uncaughtExceptionMonitor", () => {
  UNCAUGHT = true;
  hookFinalize();
});

function hookFinalize(): void {
  if (STDIO_FINALIZE_HOOKED) return;
  STDIO_FINALIZE_HOOKED = true;
  process.on("exit", finalizeStdio);
}

function newStream(fd: 1 | 2, name: string): PyStream {
  let bufferSize = 8192;
  try {
    const size = fstatSync(fd).blksize;
    if (size > 1) bufferSize = size;
  } catch {
    // io.DEFAULT_BUFFER_SIZE
  }
  hookFinalize();
  return { fd, name, lineBuffering: fd === 2 || isatty(fd), bufferSize, pending: 0, held: 0, dead: null };
}

function stdoutStream(): PyStream {
  STDOUT_STREAM ??= newStream(1, "<stdout>");
  return STDOUT_STREAM;
}

function stderrStream(): PyStream {
  STDERR_STREAM ??= newStream(2, "<stderr>");
  return STDERR_STREAM;
}

/** The error a raw write to a gone reader raises: Python's OSError subclass for its errno (PEP 3151), worded as
 * str(OSError), and still carrying the fs error's `code` for a caller that tests it. */
function streamError(dead: { code?: unknown }): PyOSError {
  const code = String(dead.code);
  const errnos = osConstants.errno as Record<string, number | undefined>;
  const message = osErrorStr(dead);
  const e = code === "EPIPE" || code === "ESHUTDOWN" ? new BrokenPipeError(message, errnos[code] ?? null)
    : code === "ECONNRESET" ? new ConnectionResetError(message, errnos[code] ?? null)
    : code === "ECONNABORTED" ? new ConnectionAbortedError(message, errnos[code] ?? null)
    : new PyOSError(message, errnos[code] ?? null);
  if (code === "EACCES" || code === "EPERM") e.name = "PermissionError";
  (e as { code?: unknown }).code = dead.code;
  return e;
}

/** TextIOWrapper.write: the bytes to the fd now, then Python's counts. */
function streamWrite(s: PyStream, bytes: Uint8Array, text: string): void {
  streamPut(s, bytes);
  streamCount(s, bytes.length, text);
}

/** print(text): the text and its newline to the fd in one write(2), where Python's buffer writes them together;
 * counted as print's two writes. */
function streamPrint(s: PyStream, bytes: Uint8Array, text: string): void {
  const line = new Uint8Array(bytes.length + 1);
  line.set(bytes);
  line[bytes.length] = 0x0a;
  streamPut(s, line);
  streamCount(s, bytes.length, text);
  streamCount(s, 1, "\n");
}

/** The bytes to the fd, unless its reader is gone; the first failed write marks it gone. */
function streamPut(s: PyStream, bytes: Uint8Array): void {
  if (s.dead !== null) return;
  try {
    writeAll(s.fd, bytes);
  } catch (e) {
    const err = e as { code?: unknown; syscall?: unknown };
    if (typeof err.code !== "string" || err.syscall !== "write") throw e;
    s.dead = err;
  }
}

/** TextIOWrapper.write's counts for `n` bytes of `text`: Python's raw writes, each raising if the reader is gone. */
function streamCount(s: PyStream, n: number, text: string): void {
  const needflush = s.lineBuffering && (text.includes("\n") || text.includes("\r"));
  if (s.pending + n > TEXT_CHUNK) flushText(s);
  s.pending += n;
  if (s.pending >= TEXT_CHUNK || needflush) flushText(s);
  if (needflush) flushBuffer(s);
}

/** TextIOWrapper's writeflush: what waits, to the buffer -- cleared first, so a write that fails loses it. */
function flushText(s: PyStream): void {
  if (s.pending === 0) return;
  const n = s.pending;
  s.pending = 0;
  bufferWrite(s, n);
}

/** BufferedWriter.write. */
function bufferWrite(s: PyStream, n: number): void {
  if (s.held + n <= s.bufferSize) {
    s.held += n;
    return;
  }
  flushBuffer(s);
  if (n > s.bufferSize) {
    rawWrite(s);
    return;
  }
  s.held = n;
}

/** BufferedWriter.flush: all it holds, in one raw write; kept when that write fails. */
function flushBuffer(s: PyStream): void {
  if (s.held === 0) return;
  rawWrite(s);
  s.held = 0;
}

/** A raw write: already made, unless the reader is gone. */
function rawWrite(s: PyStream): void {
  if (s.dead !== null) throw streamError(s.dead);
}

/** sys.stdout.flush() and sys.stderr.flush(): what each model holds, written or raised. */
function flushStream(s: PyStream): void {
  flushText(s);
  flushBuffer(s);
}

/** Py_FinalizeEx's flush_std_files, at exit: stdout's failure printed as unraisable (through stderr, lost too when
 * its reader is gone), then stderr's, silent; either makes the status 120. */
function finalizeStdio(): void {
  if (STDIO_FINALIZE_SKIPPED) return;
  if (STDOUT_STREAM !== null) {
    try {
      flushStream(STDOUT_STREAM);
    } catch (e) {
      if (!(e instanceof PyOSError)) throw e;
      writeStderrQuiet(`Exception ignored in: <_io.TextIOWrapper name='${STDOUT_STREAM.name}' mode='w' ` +
        `encoding='utf-8'>\n${e.name}: ${e.message}\n`);
      process.exitCode = 120;
    }
  }
  if (STDERR_STREAM !== null) {
    try {
      flushStream(STDERR_STREAM);
    } catch (e) {
      if (!(e instanceof PyOSError)) throw e;
      process.exitCode = 120;
    }
  }
  // Python's traceback of an uncaught exception, written through a sys.stderr that cannot be written, stays held and
  // fails again here. Bun wrote its report to fd 2 itself, so ask the fd.
  if (UNCAUGHT && (STDERR_STREAM?.dead != null || writeFails(2))) process.exitCode = 120;
}

/** Whether a write to `fd` fails: a zero-length write(2) fails at once on an fd not open for writing (EBADF) and,
 * on macOS, on a pipe with no reader (EPIPE); Linux answers a zero-length write to a pipe with 0 whatever its
 * reader, so poll(2) is asked too. */
function writeFails(fd: number): boolean {
  try {
    writeSync(fd, new Uint8Array(0));
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && code !== "EAGAIN") return true;
  }
  return readerGone(fd);
}

/** Whether a write to `fd` would fail because its reader is gone: poll(2) reports POLLERR (Linux) or POLLHUP
 * (macOS) for a pipe or socket with no reader; false where the C library cannot be loaded. */
function readerGone(fd: number): boolean {
  const darwin = process.platform === "darwin";
  const path = darwin ? "/usr/lib/libSystem.B.dylib" : process.platform === "linux" ? "libc.so.6" : null;
  if (path === null) return false;
  try {
    // poll(struct pollfd *, nfds_t, int): nfds_t is unsigned int on macOS, unsigned long on glibc and musl.
    const nfds = darwin ? FFIType.u32 : FFIType.u64;
    const lib = dlopen(path, { poll: { args: [FFIType.ptr, nfds, FFIType.i32], returns: FFIType.i32 } });
    // struct pollfd { int fd; short events; short revents; }
    const pfd = new Int32Array(2);
    pfd[0] = fd;
    const shorts = new Int16Array(pfd.buffer);
    const POLLOUT = 0x4;
    const POLLERR = 0x8;
    const POLLHUP = 0x10;
    shorts[2] = POLLOUT;
    if (lib.symbols.poll(ptr(pfd), 1, 0) !== 1) return false;
    return ((shorts[3] ?? 0) & (POLLERR | POLLHUP)) !== 0;
  } catch {
    return false;
  }
}

type Monotonic = () => number;
let monotonicImpl: Monotonic | undefined;

/** time.monotonic(): seconds on the clock CPython 3.11 reads. On macOS that is mach_absolute_time (the same as
 * CLOCK_UPTIME_RAW), which stops while the machine sleeps; on Linux CLOCK_MONOTONIC. Through bun:ffi, because
 * Bun's own clocks are not documented as either; performance.now() where the C library cannot be loaded. */
export function monotonic(): number {
  monotonicImpl ??= loadMonotonic();
  return monotonicImpl();
}

function loadMonotonic(): Monotonic {
  try {
    if (process.platform === "darwin") {
      const lib = dlopen("/usr/lib/libSystem.B.dylib", {
        clock_gettime_nsec_np: { args: [FFIType.i32], returns: FFIType.u64 },
      });
      const CLOCK_UPTIME_RAW = 8;
      return () => Number(lib.symbols.clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) / 1e9;
    }
    if (process.platform === "linux") {
      const lib = dlopen("libc.so.6", { clock_gettime: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 } });
      const ts = new BigInt64Array(2);
      const p = ptr(ts);
      const CLOCK_MONOTONIC = 1;
      return () => {
        lib.symbols.clock_gettime(CLOCK_MONOTONIC, p);
        return Number((ts[0] as bigint) * 1000000000n + (ts[1] as bigint)) / 1e9;
      };
    }
  } catch {
    // no C library: the fallback below
  }
  return () => performance.now() / 1000;
}

// ---------------------------------------------------------------------------------------------------------------
// PEP 538, at startup. A Python CLI coerces a legacy C locale before any of its code runs: it sets LC_CTYPE in its
// OWN environment (setenv, overwriting), so os.environ, and so every child it starts, carries it: _exec.child_env
// (which passes LC_CTYPE through), and every other spawn (gate, make_plan, wait_run, judge_run, candidate), which
// inherit os.environ. Every TypeScript CLI imports this module, so its load does the same, once, to process.env:
// CPython 3.11's _Py_CoerceLegacyLocale, with preconfig's PYTHONCOERCECLOCALE (honoured: bin/evalup starts Python
// without -E). The C locale of this process is put back afterwards; the stderr warning of PYTHONCOERCECLOCALE=warn
// is the interpreter's and is not reproduced.

interface LocaleC {
  /** setlocale(LC_CTYPE, locale) (null: query): the locale's name, or null where the C library refuses it. */
  setlocaleCtype(locale: string | null): string | null;
  /** nl_langinfo(CODESET). */
  codeset(): string;
}

function loadLocaleC(): LocaleC | null {
  const darwin = process.platform === "darwin";
  const path = darwin ? "/usr/lib/libSystem.B.dylib" : process.platform === "linux" ? "libc.so.6" : null;
  if (path === null) return null;
  try {
    const lib = dlopen(path, {
      setlocale: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
      nl_langinfo: { args: [FFIType.i32], returns: FFIType.ptr },
    });
    return {
      setlocaleCtype: (locale) => {
        const buf = locale === null ? null : Buffer.from(locale + "\0", "utf8"); // held across the call
        const r = lib.symbols.setlocale(darwin ? 2 : 0, buf === null ? null : ptr(buf)); // LC_CTYPE
        return r ? new CString(r).toString() : null;
      },
      codeset: () => {
        const r = lib.symbols.nl_langinfo(darwin ? 0 : 14); // CODESET
        return r ? new CString(r).toString() : "";
      },
    };
  } catch {
    return null;
  }
}

/** The LC_CTYPE a Python CLI started with this environment sets in os.environ at startup, or null. */
function coercedLcCtype(env: Readonly<Record<string, string | undefined>>, libc: LocaleC | null): string | null {
  // _Py_GetEnv: an empty value is unset.
  if (env["PYTHONCOERCECLOCALE"] === "0") return null;
  // _Py_LegacyLocaleDetected / _Py_CoerceLegacyLocale: no coercion when LC_ALL is set (non-empty).
  if (env["LC_ALL"]) return null;
  if (libc === null) return null;
  const saved = libc.setlocaleCtype(null);
  try {
    // Python starts in the C locale, then sets LC_CTYPE from the environment; the legacy locale is exactly "C".
    libc.setlocaleCtype("C");
    libc.setlocaleCtype("");
    if (libc.setlocaleCtype(null) !== "C") return null;
    for (const target of ["C.UTF-8", "C.utf8", "UTF-8"]) {
      if (libc.setlocaleCtype(target) === null) continue;
      // Also ensure that nl_langinfo works in this locale.
      if (!libc.codeset()) {
        libc.setlocaleCtype("");
        continue;
      }
      return target;
    }
    return null;
  } finally {
    if (saved !== null) libc.setlocaleCtype(saved);
  }
}

const COERCED_LC_CTYPE = coercedLcCtype(process.env, loadLocaleC());
if (COERCED_LC_CTYPE !== null) process.env["LC_CTYPE"] = COERCED_LC_CTYPE;

/** The `env` part of a Bun.spawn / Bun.spawnSync options object: spread it in at every spawn that, in Python,
 * inherits os.environ. Bun's default child environment is a snapshot taken when the process started, so neither
 * process.env nor setenv(3) after that reaches a child (measured, Bun 1.4.2 and 1.4.3, macOS and Linux); PEP 538's
 * LC_CTYPE has to be passed. Only then: `env: process.env` turns bytes that are not UTF-8 into U+FFFD, where the
 * default (and Python) pass them as they are. So with no coercion this is {}, and with one, process.env. */
export function spawnEnv(): { env?: Record<string, string | undefined> } {
  return COERCED_LC_CTYPE === null ? {} : { env: process.env };
}
