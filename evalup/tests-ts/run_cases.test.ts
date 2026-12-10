// tests/test_run_cases.py's in-process tests, on scripts/run_cases.ts (stage 3). The rest of the file starts the
// runner as a subprocess and runs against run_cases.ts through the oracle (docs/ts-port-handoff.md §7).
//
// Tests that import run_cases for a constant alone (no call) have no twin; the oracle runs them against the TS
// runner: TestOutputTree.test_verdict_json_shape (LAYER_ORDER), TestDryRunEstimate.test_an_unnamed_model_keeps_the_
// declared_one (ABSENT_MODEL_KEY), TestHoldoutSeal.test_holdout_ids_appear_nowhere_in_results_json (SEALED_CASE),
// TestResume's two scoring-version tests (SCORING_VERSION), TestCompleteness's two contract tests (the REQUIRED_*
// tables against docs/runner-contract.md), TestLayerTable.test_http_has_no_matrix_key (MATRIX_KEY_OF_LAYER,
// LAYER_ORDER) and TestBaselineComparison (HARNESS_VERSION, SCORING_VERSION).
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type JsonValue, PyDict, dumps, loads, pyEq } from "../scripts/_pyjson.ts";
import { PyDateTime, addSeconds, epochMicros, fromEpochMicros, strftime, utcNow } from "../scripts/_pystr.ts";
import * as run_cases from "../scripts/run_cases.ts";
import { ABSENT_MODEL } from "../scripts/score_cost.ts";
import { PYTHON, SCRIPTS, jd } from "./twins.ts";

type Obj = PyDict<unknown>;

/** captureMain for an async main: fd 1 captured while `body` runs. */
async function captureMainAsync(body: () => Promise<number>): Promise<{ code: number; stdout: string }> {
  const chunks: Uint8Array[] = [];
  const real = fs.writeSync;
  const w = spyOn(fs, "writeSync").mockImplementation(((fd: number, data: Uint8Array, off?: number) => {
    if (fd !== 1) return (real as (...a: unknown[]) => number)(fd, data, off);
    const bytes = data.subarray(off ?? 0);
    chunks.push(bytes.slice());
    return bytes.length;
  }) as never);
  let code: number;
  try {
    code = await body();
  } finally {
    w.mockRestore();
  }
  return { code, stdout: Buffer.concat(chunks).toString("utf8") };
}

const RUN_ID = "smoke-20260908T120000Z";

/** make_case. */
function makeCase(caseId: string): PyDict {
  const c = jd(
    '{"id": "", "unit": "billing", "split": ["smoke", "full"], "category": "happy", "test_type": "MFT", ' +
      '"template_id": null, "input": {"messages": [{"role": "user", "content": "how many?"}]}, ' +
      '"expect": {"http": {"status": 200}, "answer": {"must_contain": ["ok"]}}, "gating": true}',
  );
  c.set("id", caseId);
  return c;
}

/** make_adapter. */
function makeAdapter(baseUrl: string): PyDict {
  const a = jd(
    '{"app": {"name": "fake-app"}, "invocation": {"mode": "http", "base_url": "", "endpoint": "POST /api/chat/ask", ' +
      '"request_body": "{\\"sessionId\\": \\"<uuid>\\", \\"message\\": \\"<user turn>\\"}", ' +
      '"response_body": "{\\"message\\": \\"<answer>\\"}", ' +
      '"auth": {"type": "headers", "headers": {"X-User-Id": "${EVAL_USER_ID}"}}, "timeout_s": 5, "max_concurrency": 1}, ' +
      '"traces": {"source": "view-only", "convention": "gen_ai", "correlation": "none"}, ' +
      '"environment": {"kind": "live-readonly", "safe_to_attack": false}, "tools": [], "data": {"may_contain_pii": false}}',
  );
  (a.get("invocation") as PyDict).set("base_url", baseUrl);
  return a;
}

/** make_plan. */
function makePlan(stateDir: string, baseUrl: string, runId = RUN_ID): PyDict {
  const p = jd(
    '{"plan_version": 1, "run_id": "", "mode": "smoke", "k": 1, "gate": "soft", "selecting_split": "smoke", ' +
      '"paths": {"scripts_dir": "", "state_dir": "", "holdout_ledger": "datasets/holdout-looks.jsonl"}, ' +
      '"adapter": null, "capability_matrix": {"routing": {"enabled": true}, "trajectory": {"enabled": false, ' +
      '"blocked_by": "no trace-id correlation"}, "answer_quality": {"enabled": true, "judged": "provisional"}}, ' +
      '"cases": [], "execution": {"timeout_s": 5, "max_attempts": 2, "backoff_s": [0], "infra_rate_abort": 0.25, ' +
      '"insecure_tls": false}, "manifest_extra": {"dataset_version": 1, "judge": {"model": null, "status": ' +
      '"uncalibrated"}}}',
  );
  p.set("run_id", runId);
  (p.get("paths") as PyDict).set("scripts_dir", SCRIPTS);
  (p.get("paths") as PyDict).set("state_dir", stateDir);
  p.set("adapter", makeAdapter(baseUrl));
  p.set("cases", [makeCase("c-0001")]);
  return p;
}

const STAMP = "%Y-%m-%dT%H:%M:%SZ";

describe("TestNotBefore", () => {
  /** at(seconds): now + seconds, as --not-before's form. */
  const at = (seconds: number): string => strftime(addSeconds(utcNow(), seconds), STAMP);

  test("test_the_iso_forms_other_tools_write_are_accepted", () => {
    const base = at(-60).slice(0, -1);
    for (const value of [base + ".123Z", base + ".123456+00:00", base + "+0000", base + "z"]) {
      const when = run_cases.parseNotBefore(value);
      expect(when.utcoffset).not.toBeNull();
    }
  });
});

describe("TestEarliestStart", () => {
  const BUDGET = jd('{"requests": 5, "window_s": 600}');
  const stamp = (when: PyDateTime): string => strftime(when, STAMP);
  const now = (): PyDateTime => {
    const t = utcNow();
    return new PyDateTime(t.year, t.month, t.day, t.hour, t.minute, t.second, 0, 0);
  };

  test("test_a_run_that_finished_a_minute_ago_names_the_start", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "evalup-rc-"));
    try {
      const state = join(tmp, ".evalup");
      const prior = (runId: string, ...events: [string, PyDateTime][]): void => {
        const runDir = join(state, "reports", runId);
        mkdirSync(runDir, { recursive: true });
        writeFileSync(join(runDir, "run.log"), events.map(([event, ts]) =>
          dumps(new PyDict<JsonValue>([["ts", stamp(ts)], ["event", event]])) + "\n").join(""));
      };
      const done = addSeconds(now(), -60);
      prior("smoke-a", ["preflight", addSeconds(done, -60)], ["finalize", done]);
      prior("smoke-b", ["preflight", addSeconds(done, -120)], ["finalize", addSeconds(done, -60)]);
      const plan = makePlan(state, "http://127.0.0.1:9", "smoke-20261129T000001Z");
      ((plan.get("adapter") as PyDict).get("invocation") as PyDict).set("rate_limit", BUDGET);
      const planPath = join(tmp, "plan.json");
      writeFileSync(planPath, dumps(plan));
      const out = join(state, "reports", "smoke-20261129T000001Z");
      const { code, stdout } = await captureMainAsync(() =>
        run_cases.main(["--plan", planPath, "--out", out, "--dry-run"]));
      expect(code).toBe(0);
      const start = (loads(stdout) as PyDict).get("earliest_start") as PyDict;
      expect(start.get("not_before")).toBe(stamp(addSeconds(done, 601)));
      expect(pyEq([start.get("after"), start.get("gap_s")], ["smoke-a", 600])).toBe(true);
      expect(start.get("note") as string).toContain("--not-before " + (start.get("not_before") as string));
      run_cases.parseNotBefore(start.get("not_before") as string);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("test_a_day_long_window_prints_a_time_not_before_accepts", () => {
    const stampUp = run_cases.stampUp(fromEpochMicros(epochMicros(utcNow()) + BigInt((86400 + 1.5) * 1e6), 0));
    expect(run_cases.parseNotBefore(stampUp)).not.toBeNull();
  });
});

describe("TestDryRunEstimate", () => {
  test("test_the_absent_model_key_is_score_costs", () => {
    expect(run_cases.ABSENT_MODEL_KEY).toBe(ABSENT_MODEL);
  });
});

describe("TestRequiredHeaders", () => {
  test("test_same_4xx_reads_every_turn_of_a_conversation", () => {
    const attempt = (...statuses: number[]): Obj => new PyDict<unknown>([
      ["multi_turn", true], ["record", null],
      ["turns", statuses.map((s) => new PyDict<unknown>([
        ["record", new PyDict<unknown>([["response", new PyDict<unknown>([["status", s]])]])],
      ]))],
    ]);
    expect(run_cases.same4xx([attempt(403, 403)])).toBe(403);
    expect(run_cases.same4xx([attempt(200, 403)])).toBeNull();
    expect(run_cases.same4xx([attempt(429)])).toBeNull();
    expect(run_cases.same4xx([attempt(403), attempt(401)])).toBeNull();
  });
});

describe("TestReliability", () => {
  test("test_the_fold_over_every_repeat_pair", () => {
    const [P, F, U] = [run_cases.PASS, run_cases.FAIL, run_cases.UNSCORED];
    const [E, C] = [run_cases.INFRA_ERROR, run_cases.INFRA_INCOMPLETE];
    const expected: [string, string, string][] = [
      [P, P, P], [P, F, F], [P, E, E], [P, C, C], [P, U, U], [F, E, F], [F, U, F], [E, C, E], [E, U, E], [C, U, C],
      [U, U, U],
    ];
    for (const [a, b, want] of expected) {
      for (const pair of [[a, b], [b, a]]) expect(run_cases.foldRepeats(pair)).toBe(want);
    }
  });

  test("test_body_key_never_raises", () => {
    expect(run_cases.bodyKey(jd('{"x": 1}'))).toBe('{"x": 1}');
    const mixed = (): PyDict<unknown, number | string> => new PyDict<unknown, number | string>([[1, "a"], ["b", 2]]);
    expect(run_cases.bodyKey(mixed())).toBe(run_cases.bodyKey(mixed()));
  });
});

describe("TestRetryWait", () => {
  const result = (status: number, headers: string): Obj =>
    new PyDict<unknown>([["status", status], ["headers", jd(headers)]]);

  test("test_a_longer_retry_after_wins_on_429_and_503", () => {
    for (const status of [429, 503]) expect(run_cases.retryWait(1, result(status, '{"Retry-After": "7"}'))).toBe(7);
  });

  test("test_the_header_name_is_case_insensitive", () => {
    expect(run_cases.retryWait(1, result(429, '{"retry-after": " 7 "}'))).toBe(7);
  });

  test("test_the_declared_backoff_is_a_floor", () => {
    expect(run_cases.retryWait(4, result(429, '{"Retry-After": "1"}'))).toBe(4);
  });

  test("test_it_is_capped", () => {
    expect(run_cases.retryWait(1, result(429, '{"Retry-After": "86400"}'))).toBe(run_cases.RETRY_AFTER_CAP_S);
  });

  test("test_everything_else_keeps_the_declared_backoff", () => {
    for (const r of [null, result(500, '{"Retry-After": "9"}'), result(429, "{}"),
      result(429, '{"Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT"}'), result(429, '{"Retry-After": "-5"}')]) {
      expect(run_cases.retryWait(2, r)).toBe(2);
    }
  });
});

/** span(trace_id, span_id, op, name): one OTel gen_ai span. */
function span(traceId: string, spanId: string, op: string, name: string): PyDict {
  const s = jd('{"traceId": "", "spanId": "", "name": "", "startTimeUnixNano": "1000000000", ' +
    '"endTimeUnixNano": "2000000000", "attributes": []}');
  s.set("traceId", traceId);
  s.set("spanId", spanId);
  s.set("name", name);
  const attrs: JsonValue[] = [new PyDict<JsonValue>([["key", "gen_ai.operation.name"],
    ["value", new PyDict<JsonValue>([["stringValue", op]])]])];
  if (op === "invoke_agent") {
    attrs.push(new PyDict<JsonValue>([["key", "gen_ai.agent.name"], ["value", new PyDict<JsonValue>([["stringValue", name]])]]));
  }
  s.set("attributes", attrs);
  return s;
}

/** otlp(spans). */
function otlp(spans: JsonValue[]): PyDict {
  return new PyDict<JsonValue>([["resourceSpans", [new PyDict<JsonValue>([["scopeSpans",
    [new PyDict<JsonValue>([["spans", spans]])]]])]]]);
}

describe("TestSettleStore", () => {
  const A = "a".repeat(32);
  const B = "b".repeat(32);

  const fixture = (): { tmp: string; spans: string; runner: run_cases.Runner } => {
    const tmp = mkdtempSync(join(tmpdir(), "evalup-settle-"));
    const spans = join(tmp, "spans.jsonl");
    const plan = makePlan(join(tmp, ".evalup"), "http://unused.invalid");
    (plan.get("adapter") as PyDict).set("traces", new PyDict<JsonValue>([
      ["source", "otlp-file"], ["location", spans],
      ["completeness", new PyDict<JsonValue>([["quiescence_ms", 50], ["max_wait_s", 2]])],
    ]));
    const runner = new run_cases.Runner(plan, join(tmp, "out"));
    runner.adapter = plan.get("adapter") as PyDict;
    runner.storeLocation = spans;
    runner.traceState.set("collected", true);
    runner.traceState.set("source", "otlp-file");
    runner.traceState.set("location", spans);
    runner.traceState.set("correlation", "traceparent-echo");
    return { tmp, spans, runner };
  };
  const write = (spans: string, ...traceIds: string[]): void =>
    writeFileSync(spans, traceIds.map((t) => dumps(otlp([span(t, "aaaaaaaaaaaaaaa1", "invoke_agent", "units")])) + "\n").join(""));
  const record = (traceId: string, error: string | null = null): Obj =>
    new PyDict<unknown>([["response", new PyDict<unknown>([["trace_id", traceId]])], ["error", error]]);

  test("test_every_repeat_is_collected_from_one_snapshot", async () => {
    const { tmp, spans, runner } = fixture();
    try {
      write(spans, A, B);
      const settled = await runner.settleStore([record(A), record(B)]) as Obj;
      const before = readFileSync(spans, "utf8");
      expect(settled.get("quiet")).toBe(true);
      fs.appendFileSync(spans, '{"resourceSpans": [');
      for (const traceId of [A, B]) {
        const caseDir = join(tmp, traceId.slice(0, 4));
        mkdirSync(caseDir, { recursive: true });
        const [joined] = await runner.collectTrace(caseDir, traceId, null, settled);
        expect(joined).toBe(true);
        expect(readFileSync(join(caseDir, "trace.json"), "utf8")).toBe(before);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("test_a_failed_call_is_not_waited_for", async () => {
    const { tmp, spans, runner } = fixture();
    try {
      write(spans, A);
      const started = Date.now();
      const settled = await runner.settleStore([record(A), record(B, "HTTP 503")]) as Obj;
      expect(Date.now() - started).toBeLessThan(1500);
      expect(settled.get("quiet")).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("test_k1_is_left_to_collect_trace", async () => {
    const { tmp, spans, runner } = fixture();
    try {
      write(spans, A);
      expect(await runner.settleStore([record(A)])).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("TestRollUpRunTriggeredRows", () => {
  const roll = (verdicts: Record<string, string>): string => run_cases.rollUp(
    new PyDict<unknown>(Object.entries(verdicts).map(([name, v]) => [name, new PyDict<unknown>([["verdict", v]])])), null);

  test("test_loops_pass_beside_nothing_scored_is_unscored", () => {
    expect(roll({ http: "pass", judged: "unscored", state: "unscored", loops: "pass" })).toBe("unscored");
  });

  test("test_http_only_is_a_pass_whatever_loops_says", () => {
    for (const loops of ["pass", "unscored", "unscorable", "n/a"]) {
      expect(roll({ http: "pass", answer: "n/a", loops })).toBe("pass");
    }
  });

  test("test_a_loops_infra_verdict_is_still_infra", () => {
    expect(roll({ http: "pass", answer: "n/a", loops: "infra_incomplete" })).toBe("infra_incomplete");
  });

  test("test_a_loops_fail_still_fails_the_case", () => {
    expect(roll({ http: "pass", answer: "pass", loops: "fail" })).toBe("fail");
  });
});

describe("TestMalformedReplies", () => {
  /** serve(payload): one connection, answered with `payload`, then a half-close; held open until the client is done. */
  const serve = async (payload: Buffer): Promise<[string, net.Server]> => {
    const server = net.createServer((conn) => {
      conn.once("data", () => {
        conn.write(payload);
        conn.end();
      });
      conn.setTimeout(5000, () => conn.destroy());
      conn.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    return [`http://127.0.0.1:${port}/`, server];
  };

  const kindOf = async (payload: string): Promise<string> => {
    const [url, server] = await serve(Buffer.from(payload, "latin1"));
    try {
      await run_cases.sendHttp(url, "POST", new PyDict<unknown, string>(), jd('{"x": 1}'), 5, false);
    } catch (e) {
      if (e instanceof run_cases.TransportError) return e.kind;
      throw e;
    } finally {
      server.close();
    }
    throw new Error("no TransportError");
  };

  test("test_a_body_cut_short_is_the_app_dropping_the_connection", async () => {
    expect(await kindOf('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"a":')).toBe("connection");
  });

  test("test_an_error_body_cut_short_is_caught_too", async () => {
    expect(await kindOf('HTTP/1.1 500 Oops\r\nContent-Length: 100\r\n\r\n{"a":')).toBe("connection");
  });

  test("test_a_reply_that_is_not_http_is_transport", async () => {
    expect(await kindOf("SSH-2.0-OpenSSH_9.0\r\n")).toBe("transport");
  });
});


// Not a twin (stage 4-F): a function-mode app's KeyboardInterrupt while stdout's reader is gone. Python's one process
// prints the traceback, fails to flush stdout ("Exception ignored", Py_FinalizeEx's 120) and then dies by SIGINT
// (exit_sigint); the worker's own 120 was taken for the runner's status before the interrupt was checked.
describe("a KeyboardInterrupt with stdout's reader gone (stage 4-F)", () => {
  const IGNORED = "Exception ignored in: <_io.TextIOWrapper name='<stdout>' mode='w' encoding='utf-8'>\n" +
    "BrokenPipeError: [Errno 32] Broken pipe\n";
  const PY311 = Bun.spawnSync([PYTHON, "-c", "import sys; print(sys.version_info[:2] == (3, 11))"], { stdout: "pipe" })
    .stdout.toString().trim() === "True";
  /** argv run with fd 1 a pipe whose read end is closed (Python makes the pipe; Bun cannot): status, stderr. */
  const brokenPipe = (cwd: string, argv: string[]): { code: number; stderr: string } => {
    const p = Bun.spawnSync([PYTHON, "-c", "import os, subprocess, sys\nr, w = os.pipe()\nos.close(r)\n" +
      "p = subprocess.run(sys.argv[1:], stdout=w, stderr=subprocess.PIPE)\nprint(p.returncode)\n" +
      "sys.stdout.write(p.stderr.decode())\n", ...argv],
    { stdout: "pipe", stderr: "pipe", cwd, env: { ...process.env, EVALUP_PYTHON: PYTHON, EVAL_USER_ID: "1" } });
    const [code, ...rest] = p.stdout.toString().split("\n");
    return { code: Number(code), stderr: rest.join("\n") };
  };

  test("--probe dies by SIGINT after the Exception ignored, as Python's", () => {
    const tmp = mkdtempSync(join(tmpdir(), "rc-kbi-"));
    try {
      writeFileSync(join(tmp, "kbiapp.py"),
        "import sys\ndef handle(r):\n    sys.__stdout__.write('RAW\\n')\n    raise KeyboardInterrupt\n");
      const adapter = makeAdapter("http://127.0.0.1:9");
      adapter.set("app", jd(`{"name": "fake", "repo": ${JSON.stringify(tmp)}}`));
      adapter.set("invocation", jd('{"mode": "function", "entrypoint": "kbiapp:handle", ' +
        '"request_body": "{\\"message\\": \\"<user turn>\\"}", "timeout_s": 5, "max_concurrency": 1}'));
      writeFileSync(join(tmp, "adapter.json"), dumps(adapter));
      const args = ["--probe", "--adapter", join(tmp, "adapter.json"), "--message", "x"];
      const ts = brokenPipe(tmp, [process.execPath, "--no-install", "--no-env-file",
        `--config=${join(SCRIPTS, "..", "bunfig.toml")}`, join(SCRIPTS, "run_cases.ts"), ...args]);
      const py = brokenPipe(tmp, [PYTHON, join(SCRIPTS, "run_cases.py"), ...args]);
      expect(py.code).toBe(-2);
      expect(ts.code).toBe(-2);
      expect(ts.stderr.startsWith("Traceback (most recent call last):\n")).toBe(true);
      // The worker prints the unraisable line, in its Python's words (3.14: "while flushing sys.stdout:").
      const tail = ts.stderr.slice(ts.stderr.lastIndexOf("KeyboardInterrupt\n"));
      expect(tail.startsWith("KeyboardInterrupt\nException ignored ")).toBe(true);
      expect(tail.endsWith("\nBrokenPipeError: [Errno 32] Broken pipe\n")).toBe(true);
      if (PY311) expect(tail).toBe("KeyboardInterrupt\n" + IGNORED);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// Not a twin (stage 4-F, review A): an app's os._exit in an atexit handler skips Python's flush_std_files, so its
// status stands even when stderr's reader is gone (a held traceback would otherwise make it 120).
describe("os._exit at the app's exit with stderr's reader gone (stage 4-F)", () => {
  const deadStderr = (cwd: string, argv: string[]): number => {
    const p = Bun.spawnSync([PYTHON, "-c", "import os, subprocess, sys\nr, w = os.pipe()\nos.close(r)\n" +
      "p = subprocess.run(sys.argv[1:], stdout=subprocess.DEVNULL, stderr=w)\nprint(p.returncode)\n", ...argv],
    { stdout: "pipe", stderr: "pipe", cwd, env: { ...process.env, EVALUP_PYTHON: PYTHON, EVAL_USER_ID: "1" } });
    return Number(p.stdout.toString().trim());
  };

  for (const [name, body] of [["SystemExit('bye')", "raise SystemExit('bye')"], ["KeyboardInterrupt", "raise KeyboardInterrupt"],
    ["ValueError", "raise ValueError('v')"]] as const) {
    test(`--probe, the app raises ${name} and its atexit calls os._exit(3): status 3, as Python's`, () => {
      const tmp = mkdtempSync(join(tmpdir(), "rc-osexit-"));
      try {
        writeFileSync(join(tmp, "exitapp.py"),
          `import atexit, os\natexit.register(lambda: os._exit(3))\ndef handle(r):\n    ${body}\n`);
        const adapter = makeAdapter("http://127.0.0.1:9");
        adapter.set("app", jd(`{"name": "fake", "repo": ${JSON.stringify(tmp)}}`));
        adapter.set("invocation", jd('{"mode": "function", "entrypoint": "exitapp:handle", ' +
          '"request_body": "{\\"message\\": \\"<user turn>\\"}", "timeout_s": 5, "max_concurrency": 1}'));
        writeFileSync(join(tmp, "adapter.json"), dumps(adapter));
        const args = ["--probe", "--adapter", join(tmp, "adapter.json"), "--message", "x"];
        const ts = deadStderr(tmp, [process.execPath, "--no-install", "--no-env-file",
          `--config=${join(SCRIPTS, "..", "bunfig.toml")}`, join(SCRIPTS, "run_cases.ts"), ...args]);
        const py = deadStderr(tmp, [PYTHON, join(SCRIPTS, "run_cases.py"), ...args]);
        expect(py).toBe(3);
        expect(ts).toBe(3);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  }
});
