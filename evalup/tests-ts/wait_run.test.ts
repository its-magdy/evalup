// tests/test_wait_run.py's in-process tests, on scripts/wait_run.ts. The rest of the file starts wait_run as a
// subprocess and runs against wait_run.ts through the oracle (docs/ts-port-handoff.md §7).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { PyDateTime } from "../scripts/_pystr.ts";
import * as module from "../scripts/wait_run.ts";
import { captureMain, jd } from "./twins.ts";

/** results(run_id, status, exit_code=None) */
function results(runId: string, status: string, exitCode: number | null = null): PyDict {
  const r = jd('{"run_id": "", "mode": "smoke", "cases": [], "summary": {"status": ""}, "exit_code": null}');
  r.set("run_id", runId);
  (r.get("summary") as PyDict).set("status", status);
  r.set("exit_code", exitCode);
  return r;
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
});
