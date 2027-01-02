// scripts/wait_run.ts: the bounded wait `run` loops on under `claude -p`.
//
// The 2026-09 field test's headless `run` and `start` sessions launched the runner with `run_in_background`, ended
// the turn, and the CLI's exit killed the runner mid-case, leaving results.json at `status: "running"`. The skill
// now waits in the foreground and, past the ten-minute cap, loops on this script. These tests pin its four exits:
// finalized (0), still running (3), the runner is gone (4), and bad input (2) -- and that it never writes.
//
// The in-process tests are on scripts/wait_run.ts (and, for the two #153 plan tests, on scripts/run_cases.ts,
// stage 3). The rest start wait_run as a subprocess (stage 6, lane 1: ported from tests/test_wait_run.py, deleted).
// A stand-in runner is any long-lived process whose command line looks like one: Python's tests used
// `python -c "import time; time.sleep(30)" run_cases.py --out X`; here it is `bun -e "setTimeout(...)"` with the
// same trailing argv, and `fakeRunner` checks that `ps` shows that argv before the test goes on.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { SCORING_VERSION } from "../scripts/_common.ts";
import { type JsonValue, PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { PyDateTime, split } from "../scripts/_pystr.ts";
import { Runner, deepcopy, sha256Of, validatePlan } from "../scripts/run_cases.ts";
import * as module from "../scripts/wait_run.ts";
import { getIn, monotonic, shlexSplit as pyShlexSplit } from "./fixtures/lane1-util.ts";
import {
  assertEqual, assertFalse, assertGreaterEqual, assertIn, assertIsNone, assertLess, assertLessEqual, assertNotIn,
  assertTrue, subTests,
} from "./support/assert.ts";
import { BUN, type Child, type RunResult, cli, run, start, useCleanups } from "./support/proc.ts";
import { makeCase as fxMakeCase, makePlan as fxMakePlan, stdoutJson } from "./support/runner.ts";
import { SCRIPTS, captureMain, jd } from "./twins.ts";

const SCRIPT = join(SCRIPTS, "wait_run.ts");
const EVALUP = join(SCRIPTS, "..", "bin", "evalup");

/** wait_run(*argv): (returncode, the stdout JSON or null, the process). */
async function waitRun(...argv: string[]): Promise<[number, JsonValue | null, RunResult]> {
  const proc = await run([...cli(SCRIPT), ...argv]);
  return [proc.code, stdoutJson(proc.stdout), proc];
}

/** A stand-in runner: a process that lives 30 s with `trailing` as its command line's tail. Resolves once `ps` shows
 * that tail (on Linux and macOS alike), so the probe under test sees what Python's `python -c ... <argv>` showed. */
async function fakeRunner(trailing: string[]): Promise<Child> {
  const child = start([BUN, "-e", "setTimeout(() => {}, 3e4)", ...trailing]);
  const want = trailing.join(" ");
  const deadline = monotonic() + 10;
  for (;;) {
    const ps = await run(["ps", "-ww", "-o", "command=", "-p", String(child.pid)]);
    if (ps.stdout.includes(want)) return child;
    if (monotonic() > deadline) throw new Error(`ps never showed the stand-in's argv ${want}: ${ps.stdout}`);
    await Bun.sleep(20);
  }
}

/** results(run_id, status, exit_code=None) */
function results(runId: string, status: string, exitCode: number | null = null): PyDict {
  const r = jd('{"run_id": "", "mode": "smoke", "cases": [], "summary": {"status": ""}, "exit_code": null}');
  r.set("run_id", runId);
  (r.get("summary") as PyDict).set("status", status);
  r.set("exit_code", exitCode);
  return r;
}

/** shlex.split for the commands shlex.quote built: words, single-quoted spans. */
function shlexSplit(text: string): string[] {
  const out: string[] = [];
  let word: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      word = (word ?? "") + text.slice(i + 1, end);
      i = end;
    } else if (c === " ") {
      if (word !== null) out.push(word);
      word = null;
    } else {
      word = (word ?? "") + c;
    }
  }
  if (word !== null) out.push(word);
  return out;
}

/** The runner fixtures' make_plan(state_dir, base_url, run_id=..., scoring=...), as the #153 plan tests build it. */
function makePlan(stateDir: string, baseUrl: string, runId: string): PyDict {
  const p = jd(
    '{"plan_version": 1, "run_id": "", "mode": "smoke", "k": 1, "gate": "soft", "selecting_split": "smoke", ' +
      '"paths": {"scripts_dir": "", "state_dir": "", "holdout_ledger": "datasets/holdout-looks.jsonl"}, ' +
      '"adapter": {"app": {"name": "fake-app"}, "invocation": {"mode": "http", "base_url": "", ' +
      '"endpoint": "POST /api/chat/ask", "request_body": "{\\"sessionId\\": \\"<uuid>\\", \\"message\\": ' +
      '\\"<user turn>\\"}", "response_body": "{\\"message\\": \\"<answer>\\"}", "auth": {"type": "headers", ' +
      '"headers": {"X-User-Id": "${EVAL_USER_ID}"}}, "timeout_s": 5, "max_concurrency": 1}, "traces": {"source": ' +
      '"view-only", "convention": "gen_ai", "correlation": "none"}, "environment": {"kind": "live-readonly", ' +
      '"safe_to_attack": false}, "tools": [], "data": {"may_contain_pii": false}}, ' +
      '"capability_matrix": {"routing": {"enabled": true}, "trajectory": {"enabled": false, "blocked_by": ' +
      '"no trace-id correlation"}, "answer_quality": {"enabled": true, "judged": "provisional"}}, ' +
      '"cases": [{"id": "c-0001", "unit": "billing", "split": ["smoke", "full"], "category": "happy", ' +
      '"test_type": "MFT", "template_id": null, "input": {"messages": [{"role": "user", "content": "how many?"}]}, ' +
      '"expect": {"http": {"status": 200}, "answer": {"must_contain": ["ok"]}}, "gating": true}], ' +
      '"execution": {"timeout_s": 5, "max_attempts": 2, "backoff_s": [0], "infra_rate_abort": 0.25, ' +
      '"insecure_tls": false}, "manifest_extra": {"dataset_version": 1, "judge": {"model": null, ' +
      '"status": "uncalibrated"}}, "scoring": {"oos_route": null}}',
  );
  p.set("run_id", runId);
  (p.get("paths") as PyDict).set("scripts_dir", SCRIPTS);
  (p.get("paths") as PyDict).set("state_dir", stateDir);
  ((p.get("adapter") as PyDict).get("invocation") as PyDict).set("base_url", baseUrl);
  return p;
}

describe("WaitRunTest", () => {
  let tmp = "";
  const runId = "smoke-20260924T143704Z";
  let runDir = "";
  /** A manifest carries the scoring version, as every run of this evalup does: without one it cannot be resumed. */
  const write = (name: string, obj: unknown): void => {
    if (name === "manifest.yaml") (obj as PyDict).set("scoring_version", SCORING_VERSION);
    writeFileSync(join(runDir, name), dumps(obj));
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-wait-run-"));
    runDir = join(tmp, "reports", runId);
    mkdirSync(runDir, { recursive: true });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  test("test_not_before_rounds_up_to_the_second", () => {
    write("manifest.yaml", jd('{"invocation": {"rate_limit": {"min_interval_s": 0.4}}}'));
    const now = new PyDateTime(2026, 11, 23, 10, 0, 0, 700000, 0);
    const [, when] = module.resumeOf(runDir, now);
    expect(when).toBe("2026-11-23T10:00:02Z");
  });

  test("test_a_run_that_starts_and_ends_inside_one_ps_probe_is_finalized", () => {
    // The --not-before runner test's flake: probed absent, then found gone, a run that started and finished
    // inside one `ps` call was reported as bad input over a finished run. The probe here plays that interleaving.
    //
    // Python patches wait_run.runner_process; an ES module's own calls cannot be patched, so the probe is played
    // one level down: the `ps` that runnerProcess starts is a script on PATH that starts and finishes the run and
    // lists no process, so runnerProcess answers "gone".
    const pending = join(tmp, "reports", "regression-20261129T120000Z");
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    const done = join(tmp, "results.json");
    writeFileSync(done, dumps(results("regression-20261129T120000Z", "ok", 0)));
    const calls = join(tmp, "ps-calls");
    writeFileSync(
      join(bin, "ps"),
      "#!/bin/sh\n" +
        `/bin/mkdir -p '${pending}'\n` +
        `printf '{}' > '${join(pending, "manifest.yaml")}'\n` +
        `/bin/cp '${done}' '${join(pending, "results.json")}'\n` +
        `printf x >> '${calls}'\n`,
      { mode: 0o755 },
    );
    const savedPath = process.env["PATH"];
    process.env["PATH"] = bin;
    let result: { code: number; stdout: string };
    try {
      result = captureMain(() => module.main([pending, "--timeout-s", "5", "--interval-s", "0.2"]));
    } finally {
      process.env["PATH"] = savedPath;
    }
    expect(readFileSync(calls, "utf8")).toBe("x");
    expect(result.code).toBe(0);
    const out = loads(result.stdout) as PyDict;
    expect([out.get("status"), out.get("exit_code")]).toEqual(["ok", 0]);
  });
  /** plan_at_work: <state>/work/plan.json, as json.dumps(plan, indent=2). */
  const planAtWork = (plan: PyDict): string => {
    const work = join(tmp, "work");
    mkdirSync(work, { recursive: true });
    const path = join(work, "plan.json");
    writeFileSync(path, dumps(plan, { indent: 2 }));
    return path;
  };

  test("test_the_resume_names_the_plan_the_run_started_from", () => {
    const plan = makePlan(tmp, "http://127.0.0.1:9", runId);
    plan.delete("execution");
    const path = planAtWork(plan);
    const validated = deepcopy(plan);
    validatePlan(validated, runDir);
    const recorded = new Runner(validated, runDir).planSha256;
    expect(recorded).not.toBe(sha256Of(plan));
    write("results.json", results(runId, "running"));
    write("manifest.yaml", new PyDict<JsonValue>([["plan_sha256", recorded], ["invocation", jd('{"mode": "http"}')]]));
    const { code, stdout } = captureMain(() => module.main([runDir, "--timeout-s", "30"]));
    expect(code).toBe(4);
    const out = loads(stdout) as PyDict;
    const argv = shlexSplit(out.get("resume") as string);
    expect(argv[argv.indexOf("--plan") + 1]).toBe(path);
    expect(out.has("plan_note")).toBe(false);
    // optimize's copy, once the next plan has replaced work/plan.json.
    const copy = join(tmp, "work", `plan-${runId}.json`);
    renameSync(path, copy);
    planAtWork(jd('{"run_id": "regression-20990101T000000Z", "k": 1}'));
    const later = loads(captureMain(() => module.main([runDir, "--timeout-s", "30"])).stdout) as PyDict;
    const kept = shlexSplit(later.get("resume") as string);
    expect(kept[kept.indexOf("--plan") + 1]).toBe(copy);
    expect(later.has("plan_note")).toBe(false);
    // `evalup run`'s own, in the run's directory; a plan there that is not this run's is passed over.
    const own = join(tmp, "work", runId, "plan.json");
    mkdirSync(dirname(own));
    writeFileSync(own, "{}");
    const planNamed = (): string => {
      const words = shlexSplit((loads(captureMain(() => module.main([runDir, "--timeout-s", "30"])).stdout) as PyDict).get("resume") as string);
      return words[words.indexOf("--plan") + 1] as string;
    };
    expect(planNamed()).toBe(copy);
    renameSync(copy, own);
    expect(planNamed()).toBe(own);
  });

  test("test_a_rebuilt_plan_is_not_named", () => {
    planAtWork(jd('{"run_id": "smoke-20990101T000000Z", "k": 1}'));
    write("results.json", results(runId, "running"));
    const rebuilt = new PyDict<JsonValue>([["run_id", runId], ["k", 3]]);
    write("manifest.yaml", new PyDict<JsonValue>([["plan_sha256", sha256Of(rebuilt)], ["invocation", jd('{"mode": "http"}')]]));
    const { code, stdout } = captureMain(() => module.main([runDir, "--timeout-s", "30"]));
    expect(code).toBe(4);
    const out = loads(stdout) as PyDict;
    const argv = shlexSplit(out.get("resume") as string);
    expect(argv[argv.indexOf("--plan") + 1]).toBe("<plan.json>");
    expect(out.get("plan_note") as string).toContain("plan_sha256");
  });

  test("a runner writing a sibling directory with the same run id is not this run's", () => {
    // Sol's 2026-12-17 re-review: the runner's own --out names its directory, so an absolute one elsewhere (spelled
    // --out X, --out=X, or holding a space) is another run, and only a relative one falls back to the run id.
    const id = "regression-20261217T120000Z";
    const mine = join(tmp, "reports", id);
    const other = join(tmp, "other project", id);
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    const savedPath = process.env["PATH"];
    const probe = (command: string): string => {
      writeFileSync(join(bin, "ps"), `#!/bin/sh\nprintf '%s\\n' '4242 ${command}'\n`, { mode: 0o755 });
      process.env["PATH"] = bin;
      try {
        return module.runnerProcess(mine);
      } finally {
        process.env["PATH"] = savedPath;
      }
    };
    const start = "bun /p/scripts/evalup.ts run-cases --plan /p/plan.json";
    expect(probe(`${start} --out ${other} --not-before 2099-01-01T00:00:00Z`)).toBe("gone");
    expect(probe(`${start} --out=${other}`)).toBe("gone");
    expect(probe(`${start} --out ${mine}/ --not-before 2099-01-01T00:00:00Z`)).toBe("alive");
    expect(probe(`${start} --out=${mine}`)).toBe("alive");
    expect(probe(`${start} --out reports/${id}`)).toBe("alive");
    expect(probe(`bun /p/scripts/evalup.ts gate ${mine}`)).toBe("gone");
  });

  test("runnerOut reads --out X and --out=X up to the next option, spaces kept", () => {
    expect(module.runnerOut("bun x.ts --plan p --out /a b/c --not-before t")).toBe("/a b/c");
    expect(module.runnerOut("bun x.ts --out=/a/c/")).toBe("/a/c");
    expect(module.runnerOut("bun x.ts --plan p")).toBeNull();
    expect(module.runnerOut("bun x.ts --outdir /a")).toBeNull();
  });

  // --- ported from tests/test_wait_run.py (stage 6, lane 1) ---
  const cleanups = useCleanups();
  /** reap_later: kill, then wait, after the test. */
  const reapLater = (proc: Child): void => {
    cleanups.add(() => proc.wait());
    cleanups.add(() => proc.kill());
  };
  const snapshot = (): [string, string][] =>
    readdirSync(runDir).map((name): [string, string] =>
      [name, String(statSync(join(runDir, name), { bigint: true }).mtimeNs)])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));

  test("test_a_finalized_run_exits_0_with_its_status_and_exit_code", async () => {
    write("results.json", results(runId, "ok", 0));
    writeFileSync(join(runDir, "run.log"), dumps(jd('{"event": "case_done"}')) + "\n"
      + dumps(jd('{"event": "finalize", "status": "ok", "exit_code": 0}')) + "\n");
    const before = snapshot();
    const [rc, out, proc] = await waitRun(runDir, "--timeout-s", "5");
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual([getIn(out, "run_id"), getIn(out, "status"), getIn(out, "exit_code")], [runId, "ok", 0]);
    assertEqual(getIn(out, "last_event", "event"), "finalize");
    // It reads; it never writes.
    assertEqual(snapshot(), before);
  });

  test("test_an_aborted_run_is_finalized_too", async () => {
    // exit 5 (infra) or 4 (canary) still writes a final results.json; "finalized" is "no longer running", not
    // "passed".
    write("results.json", results(runId, "aborted", 5));
    const [rc, out] = await waitRun(runDir, "--timeout-s", "5");
    assertEqual(rc, 0);
    assertEqual([getIn(out, "status"), getIn(out, "exit_code")], ["aborted", 5]);
  });

  test("test_still_running_with_a_live_runner_exits_3_at_the_timeout", async () => {
    write("results.json", results(runId, "running"));
    // A stand-in for the runner: its command line names the script and this run's --out, which is what the
    // process probe matches on.
    const fake = await fakeRunner(["run_cases.py", "--out", runDir]);
    reapLater(fake);
    const started = monotonic();
    const [rc, out, proc] = await waitRun(runDir, "--timeout-s", "1", "--interval-s", "0.2");
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertEqual(getIn(out, "status"), "running");
    assertEqual(getIn(out, "runner_process"), "alive");
    assertGreaterEqual(monotonic() - started, 1.0);
    assertLess(monotonic() - started, 8.0);
  });

  test("test_running_with_no_runner_process_exits_4_and_names_resume", async () => {
    write("results.json", results(runId, "running"));
    write("manifest.yaml", jd('{"invocation": {"mode": "http"}}'));
    writeFileSync(join(runDir, "run.log"), dumps(jd('{"event": "case_start", "case_id": "c-1"}')) + "\n");
    const [rc, out, proc] = await waitRun(runDir, "--timeout-s", "30");
    assertEqual(rc, 4, proc.stdout + proc.stderr);
    assertEqual(getIn(out, "runner_process"), "gone");
    assertEqual(getIn(out, "status"), "running");
    assertEqual(getIn(out, "last_event", "event"), "case_start");
    assertIn("--resume", getIn(out, "resume"));
    assertLess(getIn(out, "waited_s"), 10);
  });

  test("test_a_rate_limited_resume_carries_not_before_one_window_on", async () => {
    // #144: --resume at once would share the killed run's last window.
    write("results.json", results(runId, "running"));
    write("manifest.yaml", jd('{"invocation": {"mode": "http", "rate_limit": {"requests": 20, "window_s": 2400}}}'));
    const before = Math.floor(Date.now() / 1000) * 1000; // now(utc).replace(microsecond=0), in ms
    const [rc, out, proc] = await waitRun(runDir, "--timeout-s", "30");
    const after = Date.now();
    assertEqual(rc, 4, proc.stdout + proc.stderr);
    const notBefore = getIn(out, "not_before") as string;
    // datetime.strptime(..., "%Y-%m-%dT%H:%M:%SZ"): exactly that shape, read as UTC.
    expect(notBefore).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const when = Date.parse(notBefore);
    assertLessEqual(before + 2400 * 1000, when);
    assertLessEqual(when, after + 2401 * 1000); // rounded up
    assertEqual(pyShlexSplit(getIn(out, "resume") as string),
      ["evalup", "run-cases", "--plan", "<plan.json>", "--out", runDir, "--resume", "--not-before", notBefore]);
    assertIn("no new one", getIn(out, "holdout_look"));
    // #153: no plan_sha256, so no plan is named, and the note says the placeholder must be substituted.
    assertIn("placeholder", getIn(out, "plan_note"));
  });

  test("test_the_resume_keeps_the_baseline_and_quotes_its_paths", async () => {
    // #144: a resume without --baseline-verdicts rewrites the manifest with none and scores no comparison; a space
    // must not split a path.
    const spaced = join(tmp, "My App", runId);
    mkdirSync(spaced, { recursive: true });
    runDir = spaced;
    write("results.json", results(runId, "running"));
    const baseline = "My App/reports/base/verdicts_for_stats.jsonl";
    write("manifest.yaml", new PyDict<JsonValue>([["baseline_verdicts", baseline], ["invocation", jd('{"mode": "http"}')]]));
    const [rc, out] = await waitRun(spaced, "--timeout-s", "30");
    assertEqual(rc, 4);
    const argv = pyShlexSplit(getIn(out, "resume") as string);
    assertEqual(argv[argv.indexOf("--out") + 1], spaced);
    assertEqual(argv[argv.indexOf("--baseline-verdicts") + 1], baseline);
  });

  test("test_with_no_budget_the_resume_has_no_not_before", async () => {
    write("results.json", results(runId, "running"));
    write("manifest.yaml", jd('{"invocation": {"mode": "http"}}'));
    const [rc, out] = await waitRun(runDir, "--timeout-s", "30");
    assertEqual(rc, 4);
    assertNotIn("--not-before", getIn(out, "resume"));
    assertNotIn("not_before", out);
  });

  test("test_returns_0_as_soon_as_the_run_finalizes_during_the_wait", async () => {
    write("results.json", results(runId, "running"));
    const fake = await fakeRunner(["run_cases.py", "--out", runDir]);
    reapLater(fake);
    const finalizeLater = setTimeout(() => write("results.json", results(runId, "ok", 0)), 1000);
    cleanups.add(() => clearTimeout(finalizeLater));
    const started = monotonic();
    const [rc, out, proc] = await waitRun(runDir, "--timeout-s", "20", "--interval-s", "0.2");
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(out, "status"), "ok");
    assertLess(monotonic() - started, 10.0);
  });

  test("test_a_manifest_without_results_yet_counts_as_a_started_run", async () => {
    // results.json is written at pre-flight, so this window is short, but a run directory with only manifest.yaml
    // is a run, not bad input.
    writeFileSync(join(runDir, "manifest.yaml"), "run_id: x\n");
    const [rc] = await waitRun(runDir, "--timeout-s", "30");
    assertEqual(rc, 4); // no results, no runner: killed at pre-flight
  });

  test("test_a_run_not_yet_started_is_waited_on_while_its_runner_lives", async () => {
    // #111: the runner's --not-before writes nothing while it waits, so the directory is absent; a live runner
    // naming it makes that a run not started yet (exit 3, call again), not bad input.
    const pending = join(dirname(runDir), "regression-20260924T150000Z");
    const fake = await fakeRunner(["run_cases.py", "--not-before", "2026-09-24T15:00:00Z", "--out", pending]);
    reapLater(fake);
    let [rc, out, proc] = await waitRun(pending, "--timeout-s", "1", "--interval-s", "0.2");
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertEqual([getIn(out, "status"), getIn(out, "runner_process")], ["not_started", "alive"]);
    assertFalse(existsSync(pending)); // it reads; it never writes

    const startAndFinish = setTimeout(() => {
      mkdirSync(pending);
      writeFileSync(join(pending, "results.json"), dumps(results(basename(pending), "ok", 0)));
    }, 800);
    cleanups.add(() => clearTimeout(startAndFinish));
    [rc, out, proc] = await waitRun(pending, "--timeout-s", "20", "--interval-s", "0.2");
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(out, "status"), "ok");
    // With the runner gone, an absent directory is bad input again.
    fake.kill();
    await fake.wait();
    [rc, out] = await waitRun(join(dirname(runDir), "smoke-20260924T160000Z"));
    assertEqual(rc, 2);
    assertIn("relaunch", getIn(out, "error"));
  });

  test("test_a_runner_started_through_bin_evalup_is_seen", async () => {
    // Stage 5-C (Sol's finding 3): bin/evalup execs `bun ... scripts/evalup.ts run-cases ...`, so no run_cases.ts
    // token is in the process table. A real runner started that way, waiting on --not-before (it writes nothing
    // yet), is alive: exit 3, not 2.
    const state = join(tmp, "state");
    mkdirSync(state);
    const plan = fxMakePlan(state, "http://127.0.0.1:9", [fxMakeCase("c-0001")]);
    const planPath = join(state, "plan.json");
    writeFileSync(planPath, dumps(plan));
    const pending = join(dirname(runDir), plan.get("run_id") as string);
    const when = new Date(Date.now() + 10 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const runner = start([EVALUP, "run-cases", "--plan", planPath, "--out", pending, "--not-before", when],
      { env: { EVAL_USER_ID: "1" } });
    reapLater(runner);
    // Its plan is validated and its wait begun once ps shows it; poll wait-run itself, through the dispatcher too,
    // as `run` does.
    const deadline = monotonic() + 20;
    let proc: RunResult;
    for (;;) {
      proc = await run([EVALUP, "wait-run", pending, "--timeout-s", "0.2", "--interval-s", "0.1"]);
      if (proc.code === 3 || monotonic() > deadline) break;
      await Bun.sleep(200);
    }
    assertEqual(proc.code, 3, proc.stdout + proc.stderr);
    const out = loads(proc.stdout);
    assertEqual([getIn(out, "status"), getIn(out, "runner_process")], ["not_started", "alive"]);
    assertIsNone(runner.poll());
    assertFalse(existsSync(pending));
  }, 60_000);

  test("test_every_dispatcher_form_of_the_runner_is_seen", async () => {
    // scripts/evalup.ts accepts run-cases, run_cases and run-cases.py; another subcommand naming the run is not a
    // runner.
    const forms = ["run-cases", "run_cases", "run-cases.py", "run_cases.py", "gate"];
    await subTests((c: [number, string]) => `form=${c[1]}`, forms.map((f, i): [number, string] => [i, f]),
      async ([i, form]) => {
        const pending = join(dirname(runDir), `regression-20260924T1${i}0000Z`);
        const fake = await fakeRunner(["/x/scripts/evalup.ts", form, "--out", pending]);
        reapLater(fake);
        const [rc, out, proc] = await waitRun(pending, "--timeout-s", "0.3", "--interval-s", "0.1");
        if (form === "gate") {
          assertEqual(rc, 2, proc.stdout + proc.stderr);
        } else {
          assertEqual(rc, 3, proc.stdout + proc.stderr);
          assertEqual(getIn(out, "runner_process"), "alive");
        }
      });
  });

  test("test_without_ps_a_run_not_started_is_still_waited_on", async () => {
    // Review of #111: "unknown" (no ps) is not "gone" -- an exit 2 there would invite a second launch beside a
    // runner still waiting.
    const pending = join(dirname(runDir), "regression-20260924T170000Z");
    const proc = await run([...cli(SCRIPT), pending, "--timeout-s", "1", "--interval-s", "0.2"], { env: { PATH: "" } });
    assertEqual(proc.code, 3, proc.stdout + proc.stderr);
    const out = loads(proc.stdout);
    assertEqual([getIn(out, "status"), getIn(out, "runner_process")], ["not_started", "unknown"]);
  });

  test("test_bad_input_exits_2_with_the_error_object", async () => {
    let [rc, out] = await waitRun(join(runDir, "missing"));
    assertEqual(rc, 2);
    assertIn("not a directory", getIn(out, "error"));
    const empty = join(tmp, "empty");
    mkdirSync(empty);
    [rc, out] = await waitRun(empty);
    assertEqual(rc, 2);
    assertIn("not a run directory", getIn(out, "error"));
    write("results.json", results(runId, "ok", 0));
    [rc, out] = await waitRun(runDir, "--timeout-s", "601");
    assertEqual(rc, 2);
    assertIn("--timeout-s", getIn(out, "error"));
    // #153: the cap is said, with the way to wait longer.
    assertIn("call wait-run again", getIn(out, "error"));
  });

  test("test_help_and_version", async () => {
    for (const flag of ["--help", "--version"]) {
      const proc = await run([...cli(SCRIPT), flag]);
      assertEqual(proc.code, 0, flag);
      assertTrue((proc.stdout + proc.stderr).trim(), flag);
      if (flag === "--help") assertIn("at most 600", split(proc.stdout).join(" "));
    }
  });
});
