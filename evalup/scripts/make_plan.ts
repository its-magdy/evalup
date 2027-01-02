// Build run_cases.ts's plan.json from convert_suite.ts's output, mechanically: a 1:1 port of make_plan.py; each
// function here names its Python twin. Each mode's selection, k and gate, and the flags, are in
// skills/run/references/run-modes.md. It selects and assembles only. It fills in no `${VAR}`, so no secret reaches
// the plan file: the runner does (docs/runner-contract.md §3).
//
// The summary's `run` command is `<plugin>/bin/evalup run-cases ...` since the cutover (0.4.0); the Python's was
// `python3 <scripts>/run_cases.py ...`.
import { closeMatch } from "./_difflib.ts";
import { ArgumentParser } from "./_argparse.ts";
import { SPLITS, mistypedSplit } from "./_keys.ts";
import {
  isMain,
  FULL_MODE_REMOVED,
  HARNESS_VERSION,
  MATRIX_KEY_OF_LAYER,
  RUN_ID_RE,
  SCORING_VERSION,
  addVersionFlag,
  die,
  findExecutable,
  loadJsonl,
  loadObject,
  loadText,
  osPath,
  scoringComparison,
  spawnEnv,
  writeOutput,
  printStderr,
  printStdout,
} from "./_common.ts";
import {
  type JsonValue,
  PyDict,
  type PyKey,
  PyTypeError,
  PyValueError,
  dumps,
  get,
  isDict,
  isInt,
  items,
  keys,
  pyDict,
  pyEq,
  pyTypeName,
  truthy,
} from "./_pyjson.ts";
import { type PyFloat, pyFloatFromStr, toNumber } from "./_pynum.ts";
import {
  decodeTextFile,
  pyRepr,
  pyStr,
  sortedStrs,
  strftime,
  strip,
  utcNow,
} from "./_pystr.ts";
import { sealedIdHash } from "./_unchanged.ts";
import { TRUST_ENV, isApproved, reach } from "./_trust.ts";
import { adapterEnvNames } from "./run_cases.ts";
import { assertedLayers, isSealed } from "./validate_cases.ts";

type Dict = PyDict<JsonValue>;

// docs/multi-turn.md SS3/SS10: run_cases.ts's own default, written into a plan that selects a conversation.
const MAX_TURNS_DEFAULT = 12;

// The longest wait --max-attempts writes by itself (#327): uncapped, the 11th retry waited 12 days.
const MAX_BACKOFF_S = 300;

// mode -> (selecting_split, default k, gate)
export const MODES = new Map<string, [string, number, string]>([
  ["smoke", ["smoke", 1, "soft"]],
  ["regression", ["full", 3, "hard"]],
  ["targeted", ["full", 1, "soft"]],
  // k=3 (#36): the keep/revert call reads this run's per-case pass^k verdicts.
  ["holdout", ["holdout", 3, "decision"]],
]);
const DEFAULT_LEDGER = "datasets/holdout-looks.jsonl";
const DEFAULT_CALIBRATION = "judge/calibration.json";

// -- Python operations the port needs ---------------------------------------

/** `x.get(key)` on a value Python only knows to be truthy: AttributeError unless it is a dict. */
function dictGet(x: unknown, key: string): JsonValue {
  if (!isDict(x)) throw new PyTypeError(`AttributeError: '${pyTypeName(x)}' object has no attribute 'get'`);
  return get(x as Dict, key);
}

/** `x or {}`. */
function orEmpty(x: JsonValue): JsonValue {
  return truthy(x) ? x : new PyDict<JsonValue>();
}

/** `item in seq` for a list. */
function inList(item: unknown, seq: readonly unknown[]): boolean {
  return seq.some((x) => x === item || pyEq(x, item));
}

/** is_conversation: an `input.turns` case (docs/multi-turn.md SS1). */
function isConversation(case_: Dict): boolean {
  const inp = get(case_, "input");
  return isDict(inp) && Array.isArray(get(inp, "turns"));
}

/** select. */
export function select(cases: readonly Dict[], split: string, tag: string | null): Dict[] {
  let chosen = cases.filter((c) => {
    const s = get(c, "split");
    return Array.isArray(s) && inList(split, s);
  });
  if (tag !== null) {
    const route = (c: Dict): JsonValue => {
      const expect = get(c, "expect");
      return isDict(expect) ? get(expect, "route") : null;
    };
    chosen = chosen.filter((c) => pyEq(get(c, "unit"), tag) || pyEq(route(c), tag));
  }
  return chosen;
}

/** The note naming the suite's canaries a targeted selection leaves out, or null when it leaves none. A case also
 * tagged `holdout` (a suite the validator refuses) is sealed, so its id is never read here. */
function droppedCanaries(all: Dict[], chosen: Dict[], tag: string, split: string, failingIn: string | null): string | null {
  const isCanary = (c: Dict): boolean => {
    const s = get(c, "split");
    return Array.isArray(s) && inList("canary", s) && !isSealed(c);
  };
  const canaries = all.filter(isCanary);
  const kept = chosen.filter(isCanary).length;
  const dropped = canaries.filter((c) => !chosen.includes(c)).map((c) => pyStr(get(c, "id")));
  if (dropped.length === 0) return null;
  const more = dropped.length - 5;
  return `this targeted selection (split ${pyRepr(split)}, tag ${pyRepr(tag)}${failingIn ? ", --failing-in" : ""}) ` +
    `leaves out ${dropped.length} of the suite's ${canaries.length} canary case(s): ` +
    [...dropped.slice(0, 5), ...(more > 0 ? [`and ${more} more`] : [])].join(", ") +
    (kept > 0 ? `; ${kept} selected` : "; no canary checks the harness on this run");
}

/** failing_ids(run_dir, dataset_version, notes=None): ids that run scored `fail`, or null when it is not
 * comparable. */
export function failingIds(runDir: string, datasetVersion: JsonValue, notes: string[] | null = null): PyDict<true, PyKey> | null {
  // manifest.yaml is written as JSON (a YAML subset) by the stdlib-only runner.
  const manifest = loadObject(osPath.join(runDir, "manifest.yaml"));
  const [comparable, , warning] = scoringComparison(
    manifest,
    pyDict<JsonValue>({ scoring_version: SCORING_VERSION, harness_version: HARNESS_VERSION }),
  );
  if (warning && notes !== null) notes.push(`${runDir}: ${warning}`);
  if (!pyEq(get(manifest, "dataset_version"), datasetVersion) || !comparable) return null;
  const rows = loadJsonl(osPath.join(runDir, "verdicts.jsonl"));
  const failed = new PyDict<true, PyKey>();
  for (const row of rows) if (pyEq(get(row, "verdict"), "fail")) failed.set(get(row, "case_id") as PyKey, true);
  return failed;
}

/** One finished git call: subprocess.run(...).returncode and .stdout. */
interface GitResult {
  returncode: number;
  stdout: string;
}

/** OSError or TimeoutExpired from a git call. */
class GitUnavailable extends Error {}

/** Would git take `repo` for part of a bare repository, one a project can carry as ordinary files? Its config is the
 * project's, and git runs commands a config names (core.fsmonitor, a filter), so it is never asked about one. Git looks for a .git first in each directory, going up. */
function inBareRepository(repo: string): boolean {
  for (let at = osPath.realpath(repo); ; at = osPath.dirname(at)) {
    if (osPath.lexists(osPath.join(at, ".git"))) return false;
    if (osPath.lexists(osPath.join(at, "HEAD")) && ["objects", "refs"].some((d) => osPath.lexists(osPath.join(at, d)))) return true;
    if (at === osPath.dirname(at)) return false;
  }
}

/** git_state(repo, state_dir=None): [sha, "clean"|"dirty"] of the app checkout, or [null, "n/a"]. */
export function gitState(repo: string, stateDir: string | null = null): [string | null, string] {
  const git = (...argv: string[]): GitResult => {
    const exe = findExecutable("git");
    if (exe === null) throw new GitUnavailable("git");
    if (repo.includes("\0")) throw new PyValueError("embedded null byte");
    let proc: ReturnType<typeof Bun.spawnSync>;
    try {
      proc = Bun.spawnSync([exe, "-c", "safe.bareRepository=explicit", "-c", "core.fsmonitor=false", "-C", repo, ...argv], {
        ...spawnEnv(),
        stdin: "inherit",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
        killSignal: "SIGKILL",
      });
    } catch {
      throw new GitUnavailable("git");
    }
    if (proc.exitedDueToTimeout) throw new GitUnavailable("timeout");
    return { returncode: proc.exitCode ?? -1, stdout: decodeTextFile(proc.stdout as Uint8Array) };
  };
  if (!repo.includes("\0") && inBareRepository(repo)) return [null, "n/a"];
  let head: GitResult;
  let dirty: string;
  try {
    head = git("rev-parse", "HEAD");
    if (head.returncode !== 0) return [null, "n/a"];
    let spec: string[] = [];
    const top = strip(git("rev-parse", "--show-toplevel").stdout);
    if (stateDir && top) {
      const rel = osPath.relpath(osPath.realpath(stateDir), osPath.realpath(top));
      if (rel !== "." && rel !== ".." && !rel.startsWith("../")) {
        spec = ["--", ":/", ":(top,exclude)" + rel];
      }
    }
    dirty = strip(git("status", "--porcelain", ...spec).stdout);
  } catch (e) {
    if (e instanceof GitUnavailable) return [null, "n/a"];
    throw e;
  }
  return [strip(head.stdout), dirty ? "dirty" : "clean"];
}

// Keys --manifest-extra may not overwrite: the script computes them from the checkout and the dataset.
const PROTECTED_EXTRA = ["dataset_version", "app.git_sha", "app.git_tree"] as const;

// The manifest_extra keys run_cases.ts records in manifest.yaml (#111).
export const RECORDED_EXTRA = [
  "dataset_version",
  "app",
  "prompt_snapshot_hashes",
  "judge",
  "rubric_versions",
  "temperature",
  "cost_estimate",
] as const;
// Keys the runner records from somewhere other than manifest_extra.
const EXTRA_ELSEWHERE = new Map<string, string>([
  ["sealed_case_id_sha256", "make-plan computes it from the suite's holdout split"],
  ["environment_kind", "the runner records the adapter's environment.kind"],
  ["app_model", 'the key is app.model: {"app": {"model": ...}}'],
  ["model", 'the app\'s model is app.model: {"app": {"model": ...}}'],
  ["app.model", 'nest it: {"app": {"model": ...}}'],
]);
// The `app` keys anything reads.
const APP_KEYS = ["name", "repo", "git_sha", "git_tree", "model"] as const;

/** unrecorded_keys: one note per --manifest-extra key the runner would drop. */
function unrecordedKeys(caller: Dict): string[] {
  const out: string[] = [];
  for (const key of sortedStrs(keys(caller))) {
    if ((RECORDED_EXTRA as readonly string[]).includes(key)) continue;
    let hint = EXTRA_ELSEWHERE.get(key) ?? null;
    if (hint === null) {
      const close = closeMatch(key, RECORDED_EXTRA);
      hint = close !== null ? `did you mean ${pyRepr(close)}?` : null;
    }
    out.push(
      `--manifest-extra ${pyRepr(key)} is not a key evalup run-cases ` +
        "records, so it will not reach manifest.yaml" +
        (hint ? ` (${hint})` : "") +
        `; the recorded keys are ${RECORDED_EXTRA.join(", ")}`,
    );
  }
  const app = get(caller, "app");
  for (const key of sortedStrs(isDict(app) ? keys(app) : [])) {
    if (!(APP_KEYS as readonly string[]).includes(key)) {
      const close = closeMatch(key, APP_KEYS);
      out.push(
        `--manifest-extra app.${key} is not a key anything ` +
          "reads" +
          (close !== null ? ` (did you mean app.${close}?)` : "") +
          `; the app keys are ${APP_KEYS.join(", ")}`,
      );
    }
  }
  return out;
}

/** app_model: profile.yaml's `app_model` (#104), or null when absent or malformed. */
function appModel(profile: JsonValue): JsonValue {
  const value = dictGet(orEmpty(profile), "app_model");
  if (typeof value === "string") return strip(value) || null;
  if (isDict(value)) {
    const entries = items(value);
    if (entries.length > 0 && entries.every(([k, v]) => typeof k === "string" && typeof v === "string" && strip(v))) {
      return new PyDict<JsonValue>(entries);
    }
  }
  return null;
}

/** merge_extra: --manifest-extra merged over the computed manifest_extra, one level deep. */
function mergeExtra(computed: Dict, caller: Dict, notes: string[]): Dict {
  const merged = new PyDict<JsonValue>(computed.entries());
  for (const [key, value] of items(caller)) {
    const current = get(merged, key);
    if (isDict(current)) {
      if (!isDict(value)) {
        die(
          `--manifest-extra: ${pyRepr(key)} must be an object to merge ` +
            `over the computed one, got ${pyTypeName(value)}`,
        );
      }
      const both = new PyDict<JsonValue>((current).entries());
      for (const [k, v] of items(value)) both.set(k, v);
      merged.set(key, both);
    } else {
      merged.set(key, value);
    }
  }
  for (const dotted of PROTECTED_EXTRA) {
    const cut = dotted.indexOf(".");
    const head = cut < 0 ? dotted : dotted.slice(0, cut);
    const tail = cut < 0 ? "" : dotted.slice(cut + 1);
    let given: JsonValue;
    let kept: JsonValue;
    if (tail) {
      const supplied = orEmpty(get(caller, head));
      if (!isDict(supplied) || !(supplied).has(tail)) continue;
      given = (supplied).get(tail) as JsonValue;
      kept = ((computed.get(head) as Dict).get(tail) ?? null);
      (merged.get(head) as Dict).set(tail, kept);
    } else {
      if (!caller.has(head)) continue;
      given = caller.get(head) as JsonValue;
      kept = computed.get(head) as JsonValue;
      merged.set(head, kept);
    }
    if (!pyEq(given, kept)) {
      notes.push(`--manifest-extra ${dotted} (${pyRepr(given)}) ignored: ` + `the script computes it (${pyRepr(kept)})`);
    }
  }
  return merged;
}

/** int(w) for a float w whose is_integer() is true: a number, or a bigint past 2^53. */
function floatToInt(w: number): number | bigint {
  if (Number.isSafeInteger(w)) return w === 0 ? 0 : w;
  return BigInt(w);
}

/** retry_schedule: the `execution` keys for --max-attempts / --backoff-s, or {} when neither was given. */
function retrySchedule(maxAttemptsIn: number | bigint | null, backoffS: string | null): Dict {
  if (maxAttemptsIn === null && backoffS === null) return new PyDict<JsonValue>();
  let maxAttempts = maxAttemptsIn;
  if (maxAttempts !== null && maxAttempts < 1) die(`--max-attempts must be >= 1, got ${maxAttempts}`);
  let waits: (number | bigint)[] | null = null;
  if (backoffS !== null) {
    let parsed: number[];
    try {
      parsed = backoffS
        .split(",")
        .filter((x) => strip(x))
        .map((x) => toNumber(pyFloatFromStr(x)));
    } catch (e) {
      if (!(e instanceof PyValueError)) throw e;
      die("--backoff-s must be seconds separated by commas, got " + `${pyRepr(backoffS)}`);
    }
    if (parsed.some((w) => !Number.isFinite(w) || w < 0)) {
      die(`--backoff-s waits must be finite and >= 0, got ${pyRepr(backoffS)}`);
    }
    waits = parsed.map((w) => (Number.isInteger(w) ? floatToInt(w) : w));
  }
  if (maxAttempts === null) maxAttempts = (waits as (number | bigint)[]).length + 1;
  if (waits === null) {
    // The runner's own schedule (1 s, 4 s) continued: 1, 4, 16, 64, 256, then 300 each. A wait given with
    // --backoff-s is the user's, and is not capped.
    waits = [];
    for (let i = 0; i < Number(maxAttempts) - 1; i++) waits.push(Math.min(4 ** i, MAX_BACKOFF_S));
  }
  const retries = BigInt(maxAttempts) - 1n;
  if (BigInt(waits.length) !== retries) {
    die(
      `--backoff-s needs exactly max_attempts-1 = ${retries} ` +
        `wait(s), one per retry; got ${waits.length}: ${pyRepr(waits)}`,
    );
  }
  return pyDict<JsonValue>({ max_attempts: maxAttempts, backoff_s: waits });
}

/** oos_route. */
function oosRoute(converted: Dict, flag: string | null): string | null {
  if (flag !== null) return flag || null;
  const handling = dictGet(orEmpty(get(converted, "scoring")), "oos_handling");
  if (typeof handling === "string" && handling.startsWith("route:")) {
    return strip(handling.slice(handling.indexOf(":") + 1)) || null;
  }
  return null;
}

/** The plan's scoring.repeat_threshold and scoring.call_budget, from profile.yaml's `loop_limits` (#308). Only a
 * limit written there is set, 3 or 15 included; with none the loop check reports and fails nothing. */
export function loopLimits(converted: Dict): [string, JsonValue][] {
  const limits = dictGet(orEmpty(get(converted, "scoring")), "loop_limits");
  if (limits === null || limits === undefined) return [];
  const names: readonly (readonly [string, number])[] = [["repeat_threshold", 2], ["call_budget", 1]];
  const say = "profile.yaml loop_limits takes `repeat_threshold` (an integer >= 2: this many identical calls to one " +
    "tool fail the case, and twice as many different argument sets on one tool) and `call_budget` (an integer >= 1: " +
    "more tool calls than this fail the case), either or both";
  if (!isDict(limits)) die(`${say}; got ${pyRepr(limits)}`);
  const unknown = keys(limits).filter((k) => !names.some(([name]) => name === k));
  if (unknown.length > 0) die(`${say}; it has unknown key(s): ${unknown.map((k) => pyStr(k)).join(", ")}`);
  const out: [string, JsonValue][] = [];
  for (const [name, lo] of names) {
    if (!limits.has(name)) continue;
    const value = limits.get(name) as JsonValue;
    // null is "not set", as a key left out is.
    if (value === null) continue;
    if (!isInt(value) || value < lo) die(`${say}; ${name} is ${pyRepr(value)}`);
    out.push([name, value]);
  }
  return out;
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Build the plan.json evalup run-cases reads from evalup " +
      "convert-suite's combined document: select the mode's cases, fill the " +
      "required keys, leave ${VAR} refs unresolved.",
  });
  addVersionFlag(ap);
  ap.addArgument("converted", { help: "evalup convert-suite's combined document " + "(its -o file)" });
  ap.addArgument("--mode", { required: true, help: "smoke | regression | targeted | holdout" });
  ap.addArgument("--state-dir", {
    required: true,
    help: "the state location (e.g. <app>/.evalup); the run is " + "written to <state-dir>/reports/<run-id>",
  });
  ap.addArgument(["-o", "--output"], {
    help: "write the plan here and print a " + "summary (default: the plan itself on stdout)",
  });
  ap.addArgument("--run-id", { help: "default: <mode>-<UTC now>" });
  ap.addArgument("--k", { type: "int", help: "repeats per case (not under smoke)" });
  ap.addArgument("--tag", { help: "targeted: the unit / expect.route to select" });
  ap.addArgument("--split", { choices: ["full", "smoke"], help: "targeted: the split to filter (default: full)" });
  ap.addArgument("--failing-in", { metavar: "RUN_DIR", help: "targeted: only cases that run scored fail" });
  ap.addArgument("--cases-from", {
    metavar: "FILE",
    help:
      "targeted: exactly the case ids FILE lists, one per line, in place of --tag -- the re-run of the failures " +
      "`evalup gate --rerun-list FILE` names, for `evalup gate --rerun`. Pass the gated run's --k (and --layer); no " +
      "canary is added. An id the split does not hold, or an empty list, is refused",
  });
  ap.addArgument("--layer", { help: "score only this capability-matrix layer" });
  ap.addArgument("--oos-route", {
    help: "the app's out-of-scope route name " + "(default: profile oos_handling `route:<name>`; '' = none)",
  });
  ap.addArgument("--holdout-ledger", { help: "relative to --state-dir " + `(default for holdout: ${DEFAULT_LEDGER})` });
  ap.addArgument("--judge-calibration", {
    help: "relative to --state-dir " + `(default: ${DEFAULT_CALIBRATION} when that file exists)`,
  });
  ap.addArgument("--dataset-version", { type: "int", help: "default: dataset.yaml's dataset_version, else 1" });
  ap.addArgument("--timeout-s", { type: "float", help: "per app call" });
  ap.addArgument("--max-attempts", {
    type: "int",
    metavar: "N",
    help: "execution.max_attempts: tries per app call (runner default 3); without --backoff-s the waits " +
      "between them are 1, 4, 16, 64, 256, then 300 s each",
  });
  ap.addArgument("--backoff-s", {
    metavar: "S[,S...]",
    help:
      "execution.backoff_s: one wait per retry, so N-1 " +
      "entries, e.g. 5,30 (runner default 1,4); a " +
      "throttled provider or an app that already retries " +
      "wants longer, fewer waits",
  });
  ap.addArgument("--single-turn", {
    action: "store_true",
    help:
      "leave conversations (input.turns cases) out of the " +
      "selection: optimize's inner loop, which measures " +
      "candidates on single-turn cases unless told " +
      "--include-multi-turn. Refused under --mode holdout, " +
      "the final check that always runs them",
  });
  ap.addArgument("--max-turns", {
    type: "int",
    metavar: "N",
    help:
      "the runner's hard cap on a conversation's turns " +
      "(default 12; a longer input.turns case is " +
      "skipped). Written only when the selection holds a " +
      "conversation",
  });
  ap.addArgument("--insecure-tls", {
    action: "store_true",
    help:
      "set execution.insecure_tls: skip certificate " +
      "verification for a self-signed LOCAL dev host only " +
      "(runner-contract SS2); never for anything real",
  });
  ap.addArgument("--manifest-extra", {
    metavar: "FILE",
    help:
      "a JSON object " +
      "merged over the computed manifest_extra (models, prompt " +
      "hashes, temperature, cost estimate -- what only the " +
      "caller knows); objects merge one level deep, so " +
      "`app.model` keeps the computed `app.git_sha` (and " +
      "overrides the profile's app_model). A key the runner " +
      "does not record is warned about on stderr",
  });
  const a = ap.parseArgs(argv);
  const mode = a["mode"] as string;
  const tag = (a["tag"] as string | null) ?? null;
  const splitFlag = (a["split"] as string | null) ?? null;
  const failingIn = (a["failing_in"] as string | null) ?? null;
  const casesFrom = (a["cases_from"] as string | null) ?? null;
  const kFlag = (a["k"] as number | bigint | null) ?? null;
  const runIdFlag = (a["run_id"] as string | null) ?? null;
  const layer = (a["layer"] as string | null) ?? null;
  const maxTurns = (a["max_turns"] as number | bigint | null) ?? null;
  const output = (a["output"] as string | null) ?? null;

  if (mode === "full") die(FULL_MODE_REMOVED);
  const modeRow = MODES.get(mode);
  if (modeRow === undefined) die(`--mode must be one of ${[...MODES.keys()].join(", ")}, got ${pyRepr(mode)}`);
  let [split, k, gate]: [string, number | bigint, string] = modeRow;
  if (mode === "targeted") {
    if (casesFrom !== null && (tag || failingIn)) {
      die("--cases-from lists the cases itself: it does not combine with --tag or --failing-in");
    }
    if (!tag && casesFrom === null) {
      die("--mode targeted needs --tag <unit or route>: it has no " + "'everything' form (that is regression)");
    }
    split = splitFlag || split;
  } else if (casesFrom !== null) {
    die("--cases-from only narrows --mode targeted");
  } else if (tag || splitFlag || failingIn) {
    die("--tag, --split and --failing-in only narrow --mode targeted");
  }
  // The same rule as `run-cases --probe --timeout`. requireRange with only a lower bound would let inf through.
  const timeoutS = (a["timeout_s"] as number | PyFloat | null) ?? null;
  if (timeoutS !== null && !(Number.isFinite(toNumber(timeoutS)) && toNumber(timeoutS) > 0)) {
    die(`--timeout-s must be > 0, got ${pyStr(timeoutS)}`);
  }
  const retries = retrySchedule((a["max_attempts"] as number | bigint | null) ?? null, (a["backoff_s"] as string | null) ?? null);
  if (kFlag !== null) {
    if (kFlag < 1) die(`--k must be >= 1, got ${kFlag}`);
    if (mode === "smoke") {
      die("--k does not apply to --mode smoke (k is 1 by definition); " + "use --mode regression --k N for repeats");
    }
    k = kFlag;
  }
  if (runIdFlag && !RUN_ID_RE.fullmatch(runIdFlag)) {
    // #173: kept strict. A custom name would be refused by every reader that parses it.
    die(
      "--run-id must match <mode>-<YYYYMMDDTHHMMSSZ>, got " +
        `${pyRepr(runIdFlag)}: the id names the run directory, evalup run-cases ` +
        "refuses a plan whose run_id has another shape, and evalup gate " +
        "--latest and evalup judge-run find runs by its mode and timestamp. " +
        "Omit --run-id for <mode>-<UTC now>",
    );
  }
  const stateDirFlag = a["state_dir"] as string;
  if (!osPath.isdir(stateDirFlag)) die(`bad input: ${stateDirFlag}: not a directory`);
  const stateDir = osPath.abspath(stateDirFlag);

  const convertedPath = a["converted"] as string;
  const converted = loadObject(convertedPath);
  for (const key of ["adapter", "capability_matrix", "cases"]) {
    if (!converted.has(key)) {
      die(`bad input: ${convertedPath}: no ${pyRepr(key)} -- this is not ` + "evalup convert-suite's combined document (its -o file)");
    }
  }
  const casesRaw = converted.get("cases");
  if (!Array.isArray(casesRaw)) die(`bad input: ${convertedPath}: cases must be a list`);
  const allCases = casesRaw.filter((c) => isDict(c)) as Dict[];

  const manifest = orEmpty(get(converted, "manifest"));
  let datasetVersion: JsonValue = (a["dataset_version"] as number | bigint | null) ?? null;
  if (datasetVersion === null) {
    const fallback = dictGet(manifest, "version");
    const m = manifest as Dict;
    const declared = m.has("dataset_version") ? (m.get("dataset_version") as JsonValue) : fallback;
    datasetVersion = isInt(declared) ? declared : 1;
  }

  let cases = select(allCases, split, tag);
  const notes: string[] = [];
  if (casesFrom !== null) {
    // The gate's list of failures to re-run (#307): those cases and no other, or no plan. A re-run that quietly ran
    // something else would be read as an answer about cases it never sent.
    const wanted = [...new Set((loadText(casesFrom) ?? "").split("\n").map((line) => strip(line)).filter((line) => line !== ""))];
    if (wanted.length === 0) die(`bad input: --cases-from ${casesFrom}: lists no case id, so there is nothing to re-run`);
    const byId = new Map(cases.map((c) => [get(c, "id"), c] as const));
    const absent = wanted.filter((id) => !byId.has(id));
    if (absent.length > 0) {
      die(
        `bad input: --cases-from ${casesFrom}: ${absent.length} id(s) are not in the suite's ${pyRepr(split)} split: ` +
          absent.slice(0, 5).map((id) => pyRepr(id)).join(", ") + (absent.length > 5 ? `, and ${absent.length - 5} more` : ""),
      );
    }
    cases = wanted.map((id) => byId.get(id) as Dict);
    notes.push(`--cases-from: ${cases.length} listed case(s) and no canary; this run answers for those cases only`);
  }
  if (a["single_turn"]) {
    // docs/multi-turn.md SS8: optimize keeps conversations out of the keep/revert inner loop by default; the
    // holdout gate, which decides, always runs them.
    if (mode === "holdout") {
      die(
        "--single-turn does not apply to --mode holdout: the sealed " +
          "final check always runs conversations (docs/multi-turn.md " +
          "SS8)",
      );
    }
    const dropped = cases.filter((c) => isConversation(c));
    cases = cases.filter((c) => !isConversation(c));
    if (dropped.length > 0) {
      notes.push(
        `--single-turn left out ${dropped.length} ` +
          "conversation(s); a candidate selected on this run " +
          "was measured on single-turn cases only",
      );
    }
  }
  if (failingIn) {
    const failed = failingIds(failingIn, datasetVersion, notes);
    if (failed === null) {
      notes.push(`${failingIn} is not comparable (dataset or ` + "scoring version differs): running every tagged case");
    } else {
      const narrowed = cases.filter((c) => failed.has(get(c, "id") as PyKey));
      if (narrowed.length > 0) cases = narrowed;
      else notes.push(`no tagged case failed in ${failingIn}: ` + "running every tagged case");
    }
  }
  // After every narrowing, so only a case the plan would hold refuses it, and before anything is written.
  // A count alone: such a case may have been meant for the sealed holdout, so no id and no value is shown (#337).
  const mistyped = cases.filter((c) => mistypedSplit(get(c, "split"))).length;
  if (mistyped > 0) {
    die(`bad input: ${mistyped} of the ${cases.length} case(s) chosen for the ${pyRepr(split)} split have a split that is not a ` +
      `list of ${SPLITS.join(", ")}: one may have been meant as a holdout or canary case, so no plan is written -- ` +
      "fix the split and convert again (evalup validate-cases names each)");
  }
  if (cases.length === 0) {
    const have = new Set<string>();
    for (const c of allCases) {
      const s = get(c, "split");
      for (const name of Array.isArray(s) ? s : []) if (typeof name === "string") have.add(name);
    }
    const sorted = sortedStrs(have);
    die(
      `no case selected: mode ${mode} reads split ${pyRepr(split)}` +
        (tag ? ` and tag ${pyRepr(tag)}` : "") +
        `; the suite's splits are ${sorted.length > 0 ? pyRepr(sorted) : "absent"}`,
    );
  }
  if (mode === "targeted" && casesFrom === null) {
    // F-161: a canary is a case like any other to the filters, so a targeted run may check the harness with none, and
    // evalup gate then prints no canary line at all. Said here, on stdout and stderr only: never in the plan.
    const note = droppedCanaries(allCases, cases, tag as string, split, failingIn);
    if (note !== null) {
      printStderr(note);
      notes.push(note);
    }
  }

  let matrix = converted.get("capability_matrix") as JsonValue;
  if (layer) {
    // The runner's row names are accepted for the matrix key that switches them.
    const keep = get(MATRIX_KEY_OF_LAYER, layer, layer);
    if (keep === null) {
      die(
        `--layer ${pyRepr(layer)} is not a capability: no matrix key ` +
          "switches it off (`http` is scored on every case, `loops` " +
          "whenever a trace is collected), so it cannot be the one " +
          "layer kept",
      );
    }
    if (!isDict(matrix) || !(matrix).has(keep)) {
      const meant = keep === layer ? "" : ` (the matrix key ${pyRepr(keep)})`;
      die(
        `--layer ${pyRepr(layer)}${meant} is not in the capability matrix: ` +
          `${isDict(matrix) ? pyRepr(sortedStrs(keys(matrix))) : pyStr(matrix)}`,
      );
    }
    const kept = new PyDict<JsonValue>();
    for (const [name, body] of items(matrix)) {
      kept.set(name, name === keep ? body : pyDict<JsonValue>({ enabled: false, blocked_by: `--layer ${layer}` }));
    }
    matrix = kept;
    // A canary verifies the harness through whatever it asserts; one that asserts only disabled layers rolls up
    // `unscored`, and gate.ts reports it NOT VERIFIED.
    const live = new Set<string>();
    for (const [name, body] of items(kept)) {
      if (!(isDict(body) && get(body, "enabled") === false)) live.add(name);
    }
    const unverified: string[] = [];
    for (const case_ of cases) {
      const expect = get(case_, "expect");
      // The linter's own notion of "asserts something" (`http` is liveness and counts for nothing there either).
      const asserted = isDict(expect) ? assertedLayers(expect) : new Set<string>();
      const id = get(case_, "id");
      if (
        inList("canary", case_.get("split") as JsonValue[]) &&
        typeof id === "string" &&
        asserted.size > 0 &&
        ![...asserted].some((l) => live.has(l))
      ) {
        unverified.push(id);
      }
    }
    const sortedUnverified = sortedStrs(unverified);
    if (sortedUnverified.length > 0) {
      const note =
        `--layer ${layer} leaves canary ${sortedUnverified.join(", ")} with no enabled layer: ` +
        "unscored on this run, so evalup gate will report the harness " +
        `as not verified by ${sortedUnverified.length === 1 ? "it" : "them"}`;
      printStderr(note);
      notes.push(note);
    }
  }

  let ledger = (a["holdout_ledger"] as string | null) ?? null;
  if (ledger === null && split === "holdout") ledger = DEFAULT_LEDGER;
  let calibration = (a["judge_calibration"] as string | null) ?? null;
  if (calibration === null && osPath.isfile(osPath.join(stateDir, DEFAULT_CALIBRATION))) {
    calibration = DEFAULT_CALIBRATION;
  }

  const adapter = converted.get("adapter") as JsonValue;
  const app = isDict(adapter) ? orEmpty(get(adapter, "app")) : new PyDict<JsonValue>();
  const repo = dictGet(app, "repo");
  let repoPath: string;
  if (typeof repo === "string" && osPath.isabs(repo)) repoPath = repo;
  else {
    const rel = truthy(repo) ? repo : ".";
    if (typeof rel !== "string") throw new PyTypeError(`expected str, bytes or os.PathLike object, not ${pyTypeName(rel)}`);
    repoPath = osPath.normpath(osPath.join(stateDir, rel));
  }
  // Git runs commands a repository's own config names, and which repository is the adapter's choice: none is asked
  // before the user approved the adapter (_trust.ts).
  const line = reach(adapter, stateDir, adapterEnvNames(adapter, true));
  const trusted = process.env[TRUST_ENV] === "1" || (line !== null && isApproved(line));
  const [sha, tree] = trusted ? gitState(repoPath, stateDir) : [null, "n/a"];
  if (!trusted) {
    notes.push("the app's commit is not recorded (app.git_sha is null): the adapter is not approved on this machine yet. " +
      "Make the plan again after approving it, if the run should name the commit");
  }
  const profile = orEmpty(get(converted, "profile"));
  const profileJudge = dictGet(profile, "judge");
  const model = appModel(profile);
  if (model === null && dictGet(profile, "app_model") !== null) {
    notes.push(
      "profile app_model is neither a model id nor a mapping " +
        "of role -> model id: left out of the manifest, so the " +
        "judge's same-family check reads `unknown`",
    );
  }
  const appBlock = pyDict<JsonValue>({ name: dictGet(app, "name"), repo, git_sha: sha, git_tree: tree });
  if (model !== null) appBlock.set("model", model);
  let extra = pyDict<JsonValue>({
    dataset_version: datasetVersion,
    app: appBlock,
    judge: isDict(profileJudge) ? profileJudge : pyDict<JsonValue>({ model: null, status: "uncalibrated" }),
  });
  const manifestExtra = (a["manifest_extra"] as string | null) ?? null;
  if (manifestExtra) {
    const caller = loadObject(manifestExtra);
    const mergeNotes = unrecordedKeys(caller);
    extra = mergeExtra(extra, caller, mergeNotes);
    for (const note of mergeNotes) printStderr(note);
    notes.push(...mergeNotes);
  }
  // A case moved into the holdout is still in an older run by its id: with these a diff counts it and never names it.
  const inHoldout = allCases.filter((c) => isSealed(c))
    .map((c) => get(c, "id")).filter((id): id is string => typeof id === "string");
  extra.delete("sealed_case_id_sha256");
  if (inHoldout.length > 0) extra.set("sealed_case_id_sha256", sortedStrs(inHoldout.map(sealedIdHash)));

  const stamp = utcNow();
  const runId = runIdFlag || `${mode}-${strftime(stamp, "%Y%m%dT%H%M%SZ")}`;
  const scoring = pyDict<JsonValue>({
    oos_route: oosRoute(converted, (a["oos_route"] as string | null) ?? null),
    id_pattern: dictGet(orEmpty(get(converted, "scoring")), "record_id_pattern"),
  });
  for (const [name, value] of loopLimits(converted)) scoring.set(name, value);
  const scriptsDir = osPath.dirname(osPath.abspath(import.meta.path));
  const plan = pyDict<JsonValue>({
    plan_version: 1,
    run_id: runId,
    mode,
    k,
    gate,
    selecting_split: split,
    paths: pyDict<JsonValue>({
      scripts_dir: scriptsDir,
      state_dir: stateDir,
      holdout_ledger: ledger,
      judge_calibration: calibration,
    }),
    adapter,
    capability_matrix: matrix,
    cases,
    scoring,
    manifest_extra: extra,
  });
  const execution = new PyDict<JsonValue>();
  if (timeoutS !== null) execution.set("timeout_s", timeoutS);
  for (const [key, value] of items(retries)) execution.set(key, value);
  if (a["insecure_tls"]) execution.set("insecure_tls", true);
  // docs/multi-turn.md SS3: the cap on a conversation's turns is the plan's, only when a selected case is a
  // conversation.
  if (maxTurns !== null && maxTurns < 2) {
    die("--max-turns must be >= 2 (a conversation has at least two " + `turns), got ${maxTurns}`);
  }
  if (cases.some((c) => isConversation(c))) execution.set("max_turns", maxTurns || MAX_TURNS_DEFAULT);
  if (execution.size > 0) plan.set("execution", execution);

  const text = dumps(plan, { indent: 2, ensureAscii: false }) + "\n";
  if (!output) {
    writeOutput(null, text);
    return 0;
  }
  writeOutput(output, text);
  const outDir = osPath.join(stateDir, "reports", runId);
  const evalup = osPath.join(osPath.dirname(scriptsDir), "bin", "evalup");
  const planPath = osPath.abspath(output);
  printStdout(
    dumps(
      pyDict<JsonValue>({
        plan: planPath,
        run_id: runId,
        mode,
        selecting_split: split,
        k,
        gate,
        cases: cases.length,
        out: outDir,
        notes,
        run: `"${evalup}" run-cases --plan "${planPath}" ` + `--out "${outDir}"`,
      }),
      { indent: 2, ensureAscii: false },
    ),
  );
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
