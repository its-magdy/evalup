// Block until a run directory is finalized, in bounded slices a skill can loop: a 1:1 port of wait_run.py
// (docs/ts-port-handoff.md, stage 2a). The Python module's docstring is the documentation; each function here names
// its Python twin.
//
// Timing is Python's: the elapsed time is read from _common.monotonic, which is time.monotonic's own clock
// (mach_absolute_time on macOS, so a machine asleep does not run the --timeout-s clock down), and each sleep is
// min(--interval-s, what is left), as time.sleep is called.
//
// TEMPORARY: plan_of imports run_cases.plan_sha256_of in Python. run_cases is ported in stage 3; until then the
// four definitions it needs (canonical_json, sha256_of, the two default blocks, validate_execution_block) are
// copied below, verbatim in behaviour, and are to be replaced by that import. No CLI imports another CLI's main;
// these are not mains.
import { createHash } from "node:crypto";

import { ArgumentParser } from "./_argparse.ts";
import {
  addVersionFlag,
  die,
  findExecutable,
  loadText,
  monotonic,
  osPath,
  requireRange,
  resumeCommand,
  resumeGapS,
  spawnEnv,
  writeStdout,
} from "./_common.ts";
import {
  type JsonValue,
  PyDict,
  PyValueError,
  dumps,
  get,
  isDict,
  isInt,
  isNumber,
  items,
  loads,
  pyDict,
  pyTypeName,
  truthy,
} from "./_pyjson.ts";
import { type PyFloat, type PyFloatValue, float, roundF, toNumber } from "./_pynum.ts";
import {
  type PyDateTime,
  addSeconds,
  decodeTextFile,
  replaceMicrosecond,
  rstrip,
  sortedStrs,
  split,
  splitlines,
  strftime,
  strip,
  utcNow,
  utf8Encode,
} from "./_pystr.ts";

const STILL_RUNNING = 3;
const RUNNER_GONE = 4;
const PLAN_NOTE =
  "<plan.json> is a placeholder, not a path: replace it with the " +
  "plan file this run was started from. <state>/work/plan.json " +
  "is missing or no longer hashes to the manifest's plan_sha256 " +
  "(rebuilt since?), and --resume refuses any other plan";

/** json.loads(text): ValueError is the caller's to catch; a RecursionError is not one. */
function jsonLoads(text: string): JsonValue {
  return loads(text);
}

/** read_results: results.json, or null while it is unreadable. */
function readResults(runDir: string): PyDict<JsonValue> | null {
  const path = osPath.join(runDir, "results.json");
  if (!osPath.isfile(path)) return null;
  let doc: JsonValue;
  try {
    doc = jsonLoads(loadText(path, () => undefined) || "");
  } catch (e) {
    if (e instanceof PyValueError) return null;
    throw e;
  }
  return isDict(doc) ? (doc) : null;
}

/** last_log_event. */
function lastLogEvent(runDir: string): JsonValue {
  const path = osPath.join(runDir, "run.log");
  if (!osPath.isfile(path)) return null;
  const text = loadText(path, () => undefined) || "";
  for (const raw of splitlines(text).reverse()) {
    const line = strip(raw);
    if (!line) continue;
    try {
      return jsonLoads(line);
    } catch (e) {
      if (e instanceof PyValueError) return pyDict<JsonValue>({ event: "<unparseable line>" });
      throw e;
    }
  }
  return null;
}

/** runner_process: is a run_cases.py writing this run directory still alive? "alive", "gone" or "unknown". */
export function runnerProcess(runDir: string): string {
  let out: string;
  const ps = findExecutable("ps");
  if (ps === null) return "unknown";
  try {
    const proc = Bun.spawnSync([ps, "-axo", "pid=,command="], {
      ...spawnEnv(),
      stdin: "inherit",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
    if (proc.exitedDueToTimeout) return "unknown";
    out = decodeTextFile(proc.stdout);
  } catch (e) {
    if (e instanceof PyValueError) throw e;
    return "unknown";
  }
  const me = String(process.pid);
  const target = rstrip(osPath.abspath(runDir), "/");
  const runId = osPath.basename(target);
  for (const line of splitlines(out)) {
    const parts = split(strip(line), null, 1);
    if (parts.length !== 2 || parts[0] === me) continue;
    // Whole tokens, not substrings: a shell whose command line merely MENTIONS run_cases.py and this run id is
    // not a runner.
    const tokens = split(parts[1] as string).map((t) => rstrip(t, "/"));
    // An absolute token must be this directory; a relative one is matched on the run id.
    if (
      tokens.some((t) => osPath.basename(t) === "run_cases.py") &&
      tokens.some((t) => (osPath.isabs(t) ? t === target : osPath.basename(t) === runId))
    ) {
      return "alive";
    }
  }
  return "gone";
}

// -- TEMPORARY copies from run_cases.py (stage 3 replaces them with an import) --------------------------------

const SCORING_DEFAULTS = (): PyDict<JsonValue> =>
  pyDict<JsonValue>({
    oos_route: null,
    id_pattern: null,
    float_tolerance: float(0),
    repeat_threshold: 3,
    call_budget: 15,
    fail_on_errored_calls: false,
    scorer_timeout_s: 30,
  });
const EXECUTION_DEFAULTS = (): PyDict<JsonValue> =>
  pyDict<JsonValue>({
    timeout_s: null,
    max_attempts: 3,
    backoff_s: [1, 4],
    infra_rate_abort: 0.25,
    insecure_tls: false,
    max_turns: 12,
  });

/** run_cases.RunnerExit, as far as plan_sha256_of can tell: a plan the runner would refuse. */
class RunnerExit extends Error {}

/** run_cases.validate_execution_block: the defaults filled in, or RunnerExit. */
function validateExecutionBlock(plan: PyDict<JsonValue>): void {
  for (const [name, defaults] of [
    ["scoring", SCORING_DEFAULTS()],
    ["execution", EXECUTION_DEFAULTS()],
  ] as const) {
    let block = get(plan, name);
    if (block === null) block = new PyDict<JsonValue>();
    if (!isDict(block)) throw new RunnerExit(`${name} must be an object, got ${pyTypeName(block)}`);
    const own = block;
    const unknown = sortedStrs([...own.keys()].filter((k) => !defaults.has(k)));
    if (unknown.length > 0) throw new RunnerExit(`unknown key(s) in ${name}: ${unknown.join(", ")}`);
    const merged = new PyDict<JsonValue>(defaults.entries());
    for (const [k, v] of items(own)) merged.set(k, v);
    plan.set(name, merged);
  }
  const execution = plan.get("execution") as PyDict<JsonValue>;
  const attempts = execution.get("max_attempts");
  if (!isInt(attempts) || attempts < 1) throw new RunnerExit("execution.max_attempts");
  const backoff = execution.get("backoff_s");
  if (!Array.isArray(backoff) || BigInt(backoff.length) !== BigInt(attempts) - 1n) {
    throw new RunnerExit("execution.backoff_s");
  }
  const rate = execution.get("infra_rate_abort");
  if (!isNumber(rate) || !(0 < toNumber(rate) && toNumber(rate) <= 1)) throw new RunnerExit("execution.infra_rate_abort");
  const cap = execution.get("max_turns");
  if (!isInt(cap) || cap < 2) throw new RunnerExit("execution.max_turns");
}

/** run_cases.plan_sha256_of: the `plan_sha256` the manifest records for this plan, or null for a plan the runner
 * would refuse. */
function planSha256Of(plan: JsonValue): string | null {
  if (!isDict(plan)) return null;
  // copy.deepcopy in Python: validate_execution_block replaces two top-level values and mutates nothing nested,
  // so a copy of the top level is the same.
  const copy = new PyDict<JsonValue>((plan).entries());
  try {
    validateExecutionBlock(copy);
  } catch (e) {
    if (e instanceof RunnerExit) return null;
    throw e;
  }
  return createHash("sha256")
    .update(utf8Encode(dumps(copy, { sortKeys: true, separators: [",", ":"], ensureAscii: false })))
    .digest("hex");
}

// -- end of the TEMPORARY copies ---------------------------------------------------------------------------------

/** plan_of: #153, the plan file this run started from, or null. */
function planOf(runDir: string, doc: PyDict<JsonValue>): string | null {
  const want = get(doc, "plan_sha256");
  if (typeof want !== "string") return null;
  const state = osPath.dirname(osPath.dirname(osPath.normpath(runDir)));
  const candidate = osPath.join(state, "work", "plan.json");
  const text = loadText(candidate, () => undefined);
  if (text === null) return null;
  let plan: JsonValue;
  try {
    plan = jsonLoads(text);
  } catch (e) {
    if (e instanceof PyValueError) return null;
    throw e;
  }
  // The runner's own hash, defaults filled in as it does, not a copy.
  return planSha256Of(plan) === want ? candidate : null;
}

/** resume_of(run_dir, now=None): #144, the command that resumes a killed run, and the --not-before it carries.
 * Returns [command, not_before, plan]. */
export function resumeOf(runDir: string, now: PyDateTime | null = null): [string, string | null, string | null] {
  const manifest = loadText(osPath.join(runDir, "manifest.yaml"), () => undefined) || "";
  let parsed: JsonValue;
  try {
    parsed = jsonLoads(manifest);
  } catch (e) {
    if (!(e instanceof PyValueError)) throw e;
    parsed = null;
  }
  const doc = isDict(parsed) ? (parsed) : new PyDict<JsonValue>();
  const plan = planOf(runDir, doc);
  const invocation = get(doc, "invocation");
  const gap = resumeGapS(isDict(invocation) ? get(invocation, "rate_limit") : null);
  const baselineRaw = get(doc, "baseline_verdicts");
  const baseline = typeof baselineRaw === "string" ? baselineRaw : null;
  let when: string | null = null;
  if (gap !== null) {
    let at = addSeconds(now ?? utcNow(), toNumber(gap));
    if (at.microsecond) at = addSeconds(replaceMicrosecond(at, 0), 1);
    when = strftime(at, "%Y-%m-%dT%H:%M:%SZ");
  }
  return [resumeCommand(runDir, plan, baseline, when), when, plan];
}

/** started_run: has run_cases.py written this run directory yet? */
function startedRun(runDir: string): boolean {
  return ["results.json", "manifest.yaml"].some((name) => osPath.isfile(osPath.join(runDir, name)));
}

/** status_of. */
function statusOf(results: PyDict<JsonValue> | null): JsonValue {
  const summary = truthy(results) ? get(results as PyDict<JsonValue>, "summary") : null;
  if (isDict(summary)) return get(summary, "status");
  return null;
}

/** time.sleep(seconds). */
function sleep(seconds: number): void {
  if (seconds > 0) Bun.sleepSync(seconds * 1000);
}

/** round(time.monotonic() - started, 1). */
function waited(started: number): PyFloatValue {
  return roundF(monotonic() - started, 1);
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Wait, in one bounded slice, for run_cases.py to finalize " +
      "a run directory. Exit 0 finalized, 3 still running " +
      "(call again), 4 the runner is gone (--resume it).",
  });
  addVersionFlag(ap);
  ap.addArgument("run_dir", { help: "the run directory (reports/<run-id>)" });
  ap.addArgument("--timeout-s", {
    type: "float",
    default: float(540),
    help:
      "how long to wait before exiting 3, at most 600 " +
      "(default 540.0: under the ten-minute cap on a " +
      "single Bash call; past it the call is moved to the " +
      "background). To wait longer, call again on exit 3",
  });
  ap.addArgument("--interval-s", { type: "float", default: float(5), help: "seconds between checks (default 5.0)" });
  const a = ap.parseArgs(argv);
  const timeoutRaw = a["timeout_s"] as number | PyFloat;
  const intervalRaw = a["interval_s"] as number | PyFloat;
  requireRange("--timeout-s", timeoutRaw, {
    lo: 0,
    hi: 600,
    note: " (one Bash call is capped at ten minutes; to " + "wait longer, call wait-run again while it exits 3)",
  });
  requireRange("--interval-s", intervalRaw, { lo: 0.1, hi: 60 });
  const timeoutS = toNumber(timeoutRaw);
  const intervalS = toNumber(intervalRaw);

  const runDir = a["run_dir"] as string;
  const started = monotonic();
  // #111: a runner launched with --not-before writes nothing until its time comes; waited on like a running one
  // as long as a runner naming it is alive. With none, it is the bad input it was.
  while (!startedRun(runDir)) {
    const proc = runnerProcess(runDir);
    // Only "gone" is fatal: with `ps` unavailable ("unknown") a runner may still be waiting.
    if (proc === "gone") {
      // Re-read, as the loop below does: the runner may have started AND finished between the two probes.
      if (startedRun(runDir)) break;
      if (!osPath.isdir(runDir)) {
        die(
          `bad input: ${runDir}: not a directory, and no ` +
            "run_cases.py process names it (a --not-before runner " +
            "killed while it waited leaves nothing: relaunch it " +
            "with the SAME --not-before, so it keeps its window)",
        );
      }
      die(`bad input: ${runDir}: no results.json or manifest.yaml; ` + "this is not a run directory run_cases.py has started");
    }
    if (monotonic() - started >= timeoutS) {
      writeStdout(
        dumps(
          pyDict<JsonValue>({
            run_id: osPath.basename(osPath.abspath(runDir)),
            status: "not_started",
            exit_code: null,
            runner_process: proc,
            last_event: null,
            waited_s: waited(started),
          }),
          { ensureAscii: false },
        ) + "\n",
      );
      return STILL_RUNNING;
    }
    sleep(Math.min(intervalS, Math.max(0.0, timeoutS - (monotonic() - started))));
  }

  for (;;) {
    let results = readResults(runDir);
    let status = statusOf(results);
    if (status !== null && status !== "running") {
      const report = pyDict<JsonValue>({
        run_id: get(results as PyDict<JsonValue>, "run_id"),
        status,
        exit_code: get(results as PyDict<JsonValue>, "exit_code"),
        last_event: lastLogEvent(runDir),
        waited_s: waited(started),
      });
      writeStdout(dumps(report, { ensureAscii: false }) + "\n");
      return 0;
    }
    const proc = runnerProcess(runDir);
    if (proc === "gone") {
      // Re-read: the runner may have finalized between the two probes.
      results = readResults(runDir);
      status = statusOf(results);
      if (status !== null && status !== "running") continue;
      const [command, notBefore, plan] = resumeOf(runDir);
      const runIdRaw = get(results ?? new PyDict<JsonValue>(), "run_id");
      const out = pyDict<JsonValue>({
        run_id: truthy(runIdRaw) ? runIdRaw : osPath.basename(osPath.abspath(runDir)),
        status: truthy(status) ? status : "running",
        exit_code: null,
        runner_process: "gone",
        last_event: lastLogEvent(runDir),
        waited_s: waited(started),
        resume: command,
      });
      if (notBefore) out.set("not_before", notBefore);
      if (!plan) out.set("plan_note", PLAN_NOTE);
      out.set("holdout_look", "a resume spends no new one: the ledger " + "holds one row per run id");
      writeStdout(dumps(out, { ensureAscii: false }) + "\n");
      return RUNNER_GONE;
    }
    if (monotonic() - started >= timeoutS) {
      const runIdRaw = get(results ?? new PyDict<JsonValue>(), "run_id");
      writeStdout(
        dumps(
          pyDict<JsonValue>({
            run_id: truthy(runIdRaw) ? runIdRaw : osPath.basename(osPath.abspath(runDir)),
            status: truthy(status) ? status : "running",
            exit_code: null,
            runner_process: proc,
            last_event: lastLogEvent(runDir),
            waited_s: waited(started),
          }),
          { ensureAscii: false },
        ) + "\n",
      );
      return STILL_RUNNING;
    }
    sleep(Math.min(intervalS, Math.max(0.0, timeoutS - (monotonic() - started))));
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
