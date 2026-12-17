// tests/test_wait_run.py's in-process tests, on scripts/wait_run.ts (and, for the two #153 plan tests, on
// scripts/run_cases.ts, stage 3). The rest of the file starts wait_run as a subprocess and runs against wait_run.ts
// through the oracle (docs/ts-port-handoff.md §7).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type JsonValue, PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { PyDateTime } from "../scripts/_pystr.ts";
import { Runner, deepcopy, sha256Of, validatePlan } from "../scripts/run_cases.ts";
import * as module from "../scripts/wait_run.ts";
import { SCRIPTS, captureMain, jd } from "./twins.ts";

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

/** test_run_cases.make_plan(state_dir, base_url, run_id=..., scoring=...), as test_wait_run builds it. */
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
  const write = (name: string, obj: unknown): void => writeFileSync(join(runDir, name), dumps(obj));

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
});
