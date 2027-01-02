// Block until a run directory is finalized, in bounded slices a skill can loop: a 1:1 port of wait_run.py; each
// function here names its Python twin. When a skill calls it, and what exits 0, 3 and 4 ask for, is skills/run/SKILL.md
// §2. Why it must: under `claude -p` a background shell dies seconds after the turn ends, and the runner with it, which
// killed two runs in the 2026-09-24 field test (8488f95c); a foreground Bash call is capped at ten minutes, so one call
// cannot outlast a long run. It only reads.
//
// Timing is Python's: the elapsed time is read from _common.monotonic, which is time.monotonic's own clock
// (mach_absolute_time on macOS, so a machine asleep does not run the --timeout-s clock down), and each sleep is
// min(--interval-s, what is left), as time.sleep is called.
//
import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  addVersionFlag,
  cannotResumeDir,
  die,
  findExecutable,
  loadText,
  monotonic,
  osPath,
  requireRange,
  runManifest,
  resumeCommand,
  resumeGapS,
  spawnEnv,
  printStdout,
} from "./_common.ts";
import {
  type JsonValue,
  PyDict,
  PyValueError,
  dumps,
  get,
  isDict,
  loads,
  pyDict,
  truthy,
} from "./_pyjson.ts";
import { type PyFloat, type PyFloatValue, float, roundF, toNumber } from "./_pynum.ts";
import {
  type PyDateTime,
  addSeconds,
  decodeTextFile,
  lstrip,
  replaceMicrosecond,
  rstrip,
  split,
  splitlines,
  strftime,
  strip,
  utcNow,
} from "./_pystr.ts";
import { planSha256Of } from "./run_cases.ts";

const STILL_RUNNING = 3;
const RUNNER_GONE = 4;
const PLAN_NOTE =
  "<plan.json> is a placeholder, not a path: replace it with the " +
  "plan file this run was started from. <state>/work/plan.json " +
  "(or work/<run-id>/plan.json, or work/plan-<run-id>.json) is missing or no longer hashes to the " +
  "manifest's plan_sha256 (rebuilt since?), and --resume refuses any other plan";

/** read_results: results.json, or null while it is unreadable. */
function readResults(runDir: string): PyDict<JsonValue> | null {
  const path = osPath.join(runDir, "results.json");
  if (!osPath.isfile(path)) return null;
  let doc: JsonValue;
  try {
    doc = loads(loadText(path, () => undefined) || "");
  } catch (e) {
    if (e instanceof PyValueError) return null;
    throw e;
  }
  return isDict(doc) ? (doc) : null;
}

function lastLogEvent(runDir: string): JsonValue {
  const path = osPath.join(runDir, "run.log");
  if (!osPath.isfile(path)) return null;
  const text = loadText(path, () => undefined) || "";
  for (const raw of splitlines(text).reverse()) {
    const line = strip(raw);
    if (!line) continue;
    try {
      return loads(line);
    } catch (e) {
      if (e instanceof PyValueError) return pyDict<JsonValue>({ event: "<unparseable line>" });
      throw e;
    }
  }
  return null;
}

// The runner's script name in a process's command line: the Python's and the TypeScript's.
const RUNNER_SCRIPTS = ["run_cases.py", "run_cases.ts"];
// Started through bin/evalup, the process is `bun ... <plugin>/scripts/evalup.ts run-cases ...`: the dispatcher,
// then the subcommand in any form it accepts (`run-cases`, `run_cases`, `run-cases.py`; scripts/evalup.ts lookup).
const DISPATCHER = "evalup.ts";

/** Does the token name the runner as a subcommand of the dispatcher? (no Python twin) */
function runnerSubcommand(token: string): boolean {
  let name = token.replaceAll("_", "-");
  if (name.endsWith(".py")) name = name.slice(0, -3);
  return name === "run-cases";
}

/** Is this command line's program the runner: run_cases.py/.ts, or the dispatcher starting run-cases? */
function isRunner(tokens: readonly string[]): boolean {
  return tokens.some(
    (t, i) =>
      RUNNER_SCRIPTS.includes(osPath.basename(t)) ||
      (osPath.basename(t) === DISPATCHER && i + 1 < tokens.length && runnerSubcommand(tokens[i + 1] as string)),
  );
}

/** runner_process: is a run_cases.ts writing this run directory still alive? "alive", "gone" or "unknown". */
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
    // not a runner. The runner is run_cases.ts (`bun ... run_cases.ts`) as well as run_cases.py.
    const tokens = split(parts[1] as string).map((t) => rstrip(t, "/"));
    if (!isRunner(tokens)) continue;
    // The runner's own --out names the directory it writes. An absolute one must be this directory (a sibling run
    // with the same id, or a path with a space, is not); a relative one, resolved against a cwd ps does not show, is
    // matched on the run id. Without a readable --out, the old whole-token rule.
    const outArg = runnerOut(parts[1] as string);
    if (outArg !== null) {
      if (osPath.isabs(outArg) ? rstrip(osPath.normpath(outArg), "/") === target : osPath.basename(outArg) === runId) {
        return "alive";
      }
      continue;
    }
    if (tokens.some((t) => (osPath.isabs(t) ? t === target : osPath.basename(t) === runId))) return "alive";
  }
  return "gone";
}

/** The value of the runner's last --out in a ps command line (`--out X` or `--out=X`), up to the next ` --` option,
 * so a path with a space survives; trailing slashes dropped. null when there is none. */
export function runnerOut(command: string): string | null {
  const padded = ` ${command}`;
  const at = padded.lastIndexOf(" --out");
  if (at < 0) return null;
  let rest = padded.slice(at + " --out".length);
  if (rest.startsWith("=")) rest = rest.slice(1);
  else if (rest.startsWith(" ")) rest = lstrip(rest, " ");
  else return null;
  const next = rest.indexOf(" --");
  const value = rstrip(next < 0 ? rest : rest.slice(0, next), " /");
  return value === "" ? null : value;
}

/** plan_of: #153, the plan file this run started from, or null: work/plan.json, else the one
 * `evalup run` made it from (run.ts), else the copy optimize keeps of a cut-off run's plan before it builds another. */
function planOf(runDir: string, doc: PyDict<JsonValue>): string | null {
  const want = get(doc, "plan_sha256");
  if (typeof want !== "string") return null;
  const state = osPath.dirname(osPath.dirname(osPath.normpath(runDir)));
  const id = osPath.basename(osPath.abspath(runDir));
  for (const name of ["plan.json", osPath.join(id, "plan.json"), `plan-${id}.json`]) {
    const candidate = osPath.join(state, "work", name);
    const text = loadText(candidate, () => undefined);
    if (text === null) continue;
    let plan: JsonValue;
    try {
      plan = loads(text);
    } catch (e) {
      if (e instanceof PyValueError) continue;
      throw e;
    }
    // The runner's own hash, defaults filled in as it does, not a copy.
    if (planSha256Of(plan) === want) return candidate;
  }
  return null;
}

/** resume_of(run_dir, now=None): #144, the command that resumes a killed run, and the --not-before it carries.
 * Returns [command, not_before, plan]. */
export function resumeOf(runDir: string, now: PyDateTime | null = null): [string, string | null, string | null] {
  const doc = runManifest(runDir) ?? new PyDict<JsonValue>();
  const plan = planOf(runDir, doc);
  const invocation = get(doc, "invocation");
  const gap = resumeGapS(isDict(invocation) ? get(invocation, "rate_limit") : null);
  const baselineRaw = get(doc, "baseline_verdicts");
  const baseline = typeof baselineRaw === "string" ? baselineRaw : null;
  let when: string | null = null;
  if (gap !== null) {
    let at = addSeconds(now ?? utcNow(), toNumber(gap));
    if (at.microsecond) at = addSeconds(replaceMicrosecond(at), 1);
    when = strftime(at, "%Y-%m-%dT%H:%M:%SZ");
  }
  return [resumeCommand(runDir, plan, baseline, when), when, plan];
}

/** started_run: has run_cases.ts written this run directory yet? */
function startedRun(runDir: string): boolean {
  return ["results.json", "manifest.yaml"].some((name) => osPath.isfile(osPath.join(runDir, name)));
}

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
      "Wait, in one bounded slice, for evalup run-cases to finalize " +
      "a run directory. Exit 0 finalized, 3 still running " +
      "(call again), 4 the runner is gone (it prints `resume`, " +
      "or `cannot_resume` for a run of another scoring version, " +
      "or with no manifest.yaml to read).",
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
            "evalup run-cases process names it (a --not-before runner " +
            "killed while it waited leaves nothing: relaunch it " +
            "with the SAME --not-before, so it keeps its window)",
        );
      }
      die(`bad input: ${runDir}: no results.json or manifest.yaml; ` + "this is not a run directory evalup run-cases has started");
    }
    if (monotonic() - started >= timeoutS) {
      printStdout(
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
        ),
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
      printStdout(dumps(report, { ensureAscii: false }));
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
      });
      // A new run owes the limiter the same wait as a resume, so not_before is printed either way.
      const why = cannotResumeDir(runDir);
      if (why === null) out.set("resume", command);
      else out.set("cannot_resume", `this run ${why}`);
      if (notBefore) out.set("not_before", notBefore);
      if (why === null) {
        if (!plan) out.set("plan_note", PLAN_NOTE);
        out.set("holdout_look", "a resume spends no new one: the ledger " + "holds one row per run id");
      }
      printStdout(dumps(out, { ensureAscii: false }));
      return RUNNER_GONE;
    }
    if (monotonic() - started >= timeoutS) {
      const runIdRaw = get(results ?? new PyDict<JsonValue>(), "run_id");
      printStdout(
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
        ),
      );
      return STILL_RUNNING;
    }
    sleep(Math.min(intervalS, Math.max(0.0, timeoutS - (monotonic() - started))));
  }
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
