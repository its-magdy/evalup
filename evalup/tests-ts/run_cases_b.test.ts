// scripts/run_cases.ts, the execution engine (docs/runner-contract.md), driven as a REAL subprocess: its contract
// with the calling skill is argv + stdout JSON + exit code, not an API. The app under test is a fake HTTP app on this
// process's event loop: every behaviour these tests assert (a 500 storm, a deliberate 400, a hang) is a behaviour a
// real app has, and none of them should need a real app to reproduce.
//
// Stage 6, lane 1: tests/test_run_cases.py, ported class for class into run_cases_b/c/d.test.ts (this file: §2 plan
// validation through the dry run's estimate) and deleted. run_cases.test.ts keeps the in-process twins.
import { describe, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { type JsonValue, PyDict, dumps, float, loads } from "../scripts/_pyjson.ts";
import { pyRepr } from "../scripts/_pystr.ts";
import { withoutUrl } from "../scripts/run_cases.ts";
import {
  filesUnder, healthOnly, nowS, pathsUnder, readLenient, stamp, tsConst,
} from "./fixtures/lane1-run_cases.ts";
import { delIn, getIn, monotonic, setIn, sortedKeys } from "./fixtures/lane1-util.ts";
import {
  assertAlmostEqual, assertEqual, assertFalse, assertGreater, assertGreaterEqual, assertIn, assertIs, assertIsInstance,
  assertIsNone, assertIsNotNone, assertLess, assertLessEqual, assertNotIn, assertTrue, subTests,
} from "./support/assert.ts";
import { cli, run } from "./support/proc.ts";
import {
  RUN_ID, SCRIPTS, makeCase, makePlan, okResponder, otlp, pd, runnerFixture, span,
} from "./support/runner.ts";

type Plan = PyDict<unknown>;

describe("TestPlanValidation", () => {
  // §2. Every one of these is exit 2, before any spend, on stdout.
  const fx = runnerFixture();

  const assertRejected = async (plan: Plan, fragment: string, code = 2): Promise<JsonValue> => {
    const [rc, payload, proc] = await fx.invoke(plan);
    assertEqual(rc, code, proc.stdout + proc.stderr);
    assertIsNotNone(payload, "non-zero exit must print JSON on stdout");
    assertIn(fragment, getIn(payload, "error"));
    return payload;
  };

  test("test_unknown_top_level_key_is_fatal", async () => {
    // Not ignored: a typo'd key must not silently disable a layer.
    const plan = makePlan(fx.state, fx.app.baseUrl);
    plan.set("scorring", pd({}));
    await assertRejected(plan, "unknown top-level key(s)");
  });

  test("test_missing_required_key", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    delIn(plan, "capability_matrix");
    await assertRejected(plan, "missing required key(s): capability_matrix");
  });

  test("test_plan_version", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { plan_version: 2 });
    await assertRejected(plan, "plan_version must be 1");
  });

  test("test_run_id_shape", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { run_id: "smoke-run-1" });
    await assertRejected(plan, "run_id must match");
  });

  test("test_out_basename_must_equal_run_id", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const [rc, payload] = await fx.invoke(plan, { out: join(fx.state, "reports", "other") });
    assertEqual(rc, 2);
    assertIn("--out basename must equal run_id", getIn(payload, "error"));
  });

  test("test_k_below_one", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { k: 0 });
    await assertRejected(plan, "k must be an integer >= 1");
  });

  test("test_empty_cases", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, []);
    await assertRejected(plan, "cases must be a non-empty list");
  });

  test("test_duplicate_case_id", async () => {
    // Two cases would collide in cases/<case-id>/ and the run would report N cases from N-1 results.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0001")]);
    await assertRejected(plan, "duplicate case id 'c-0001'");
  });

  test("test_ids_that_differ_only_by_letter_case_are_refused_before_any_call", async () => {
    // #327: where letter case is ignored (macOS, Windows) both ids name one folder, so every call was sent, one case
    // overwrote the other and the run exited 6. Refused everywhere, so a suite does not depend on the machine.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-Aa"), makeCase("c-0001"), makeCase("c-aa")]);
    await subTests((argv: string[]) => pyRepr(argv), [[], ["--dry-run"], ["--dry-run", "--resume"]], async (extraArgv) => {
      const [rc, payload, proc] = await fx.invoke(plan, { extraArgv });
      assertEqual(rc, 2, proc.stdout + proc.stderr);
      assertIn("case ids 'c-Aa' and 'c-aa' differ only by letter case", getIn(payload, "error"));
    });
    assertEqual(fx.app.calls.length, 0);
    assertFalse(existsSync(fx.outDir()));
  });

  test("test_a_sealed_id_is_not_named_when_letter_case_is_the_only_difference", async () => {
    // Nor is its open twin: that is the sealed id but for letter case.
    const sealed = makeCase("c-Aa", { split: ["smoke", "holdout"] });
    await subTests((c: Plan[]) => pyRepr(c.map((x) => x.get("split"))), [
      [sealed, makeCase("c-aa")], [makeCase("c-aa"), sealed],
      [sealed, makeCase("c-aa", { split: ["smoke", "holdout"] })],
      [makeCase("c-aa"), makeCase("C-aa"), sealed],
    ], async (cases) => {
      const plan = makePlan(fx.state, fx.app.baseUrl, cases);
      setIn(plan, "paths", "holdout_ledger", join(fx.state, "datasets", "holdout-looks.jsonl"));
      const [rc, payload, proc] = await fx.invoke(plan);
      assertEqual(rc, 2, proc.stdout + proc.stderr);
      assertIn("differ only by letter case", getIn(payload, "error"));
      assertIn("`analyze --unseal` and a reseal", getIn(payload, "error"));
      assertNotIn("c-aa", (proc.stdout + proc.stderr).toLowerCase());
    });
    assertEqual(fx.app.calls.length, 0);
    assertFalse(existsSync(join(fx.state, "datasets", "holdout-looks.jsonl")));
  });

  test("test_a_regex_the_engine_refuses_is_refused_before_any_call", async () => {
    // Stage 5-C: CPython's re compiles \N{...}; evalup's engine does not, so the check would read 'invalid regex'
    // where Python scored it (a must_not_contain could never fail). The plan is refused, naming the case and the
    // construct, never the entry (it may be sealed).
    const cases: [string, Plan][] = [
      ["expect.answer.must_not_contain[1]", makeCase("c-0001",
        { expect: { answer: { must_not_contain: ["x", "/\\N{EM DASH}/"] } } })],
      ["input.turns[0].expect.answer.must_contain[0]", makeCase("c-0001", {
        input: { turns: [
          { user: "a", expect: { answer: { must_contain: ["/" + "(".repeat(485) + "a" + ")".repeat(485) + "/"] } } },
          { user: "b" }] },
      })],
    ];
    await subTests((c: [string, Plan]) => `where=${pyRepr(c[0])}`, cases, async ([where, c]) => {
      const plan = makePlan(fx.state, fx.app.baseUrl, [c]);
      await assertRejected(plan, `cases[0] (c-0001) ${where} uses `);
    });
    let plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001")]);
    setIn(plan, "adapter", "invocation", "result_pattern", "n=(\\N{DIGIT ONE})");
    await assertRejected(plan, "adapter.invocation.result_pattern uses named character escape");
    // Atomic groups and possessive quantifiers are built, so not refused
    plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001",
      { expect: { answer: { must_not_contain: ["/(?>invoice)/", "/x*+/"] } } })]);
    const [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
  });

  test("test_case_id_that_is_not_a_directory_name", async () => {
    // The id becomes cases/<id>/. `../..` and an absolute path (which os.path.join lets replace the whole prefix)
    // both wrote six files outside --out before exit 6 noticed (2026-09 audit). Exit 2 writes nothing at all, which
    // assertRejected checks.
    const escaped = join(dirname(fx.state), "ESCAPED");
    await subTests((bad: string) => `case_id=${pyRepr(bad)}`,
      ["../../../../ESCAPED", escaped, "a/b", "a\\b", "..", ".hidden", "has space", "x".repeat(129)], async (bad) => {
        const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase(bad)]);
        await assertRejected(plan, "names the cases/<id>/ directory");
      });
    assertFalse(existsSync(escaped));
  });

  test("test_case_not_in_selecting_split", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { split: ["full"] })]);
    await assertRejected(plan, "does not contain selecting_split 'smoke'");
  });

  test("test_backoff_length_must_match_attempts", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "execution", "max_attempts", 3);
    setIn(plan, "execution", "backoff_s", [1]);
    await assertRejected(plan, "exactly max_attempts-1 = 2 entries");
  });

  test("test_unknown_execution_key", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "execution", "retries", 3);
    await assertRejected(plan, "unknown key(s) in execution: retries");
  });

  test("test_scripts_dir_must_hold_every_scorer", async () => {
    const empty = join(fx.tmp, "no-scripts");
    mkdirSync(empty);
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "paths", "scripts_dir", empty);
    const payload = await assertRejected(plan, "missing scorer script(s)");
    assertIn("score_routing.ts", getIn(payload, "error"));
  });

  test("test_holdout_mode_without_ledger", async () => {
    // An uncounted holdout run makes the N=5 reseal trigger a number nobody is keeping.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { split: ["holdout"] })],
      { run_id: "holdout-20260908T120000Z", mode: "holdout", selecting_split: "holdout" });
    setIn(plan, "paths", "holdout_ledger", null);
    await assertRejected(plan, "paths.holdout_ledger is null");
  });

  test("test_the_removed_full_mode_is_refused_with_its_migration", async () => {
    // #42: a plan.json kept from before the removal says how to migrate, rather than listing the four modes left.
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { mode: "full" });
    const payload = await assertRejected(plan, "mode 'full' was removed");
    assertIn("evalup make-plan --mode regression (", getIn(payload, "error"));
    assertNotIn("holdout", getIn(payload, "error")); // #301: a release check never spends a look
    assertEqual(fx.app.calls, []);
  });

  test("test_max_concurrency_is_refused_not_downgraded", async () => {
    // Decision D5: refuse, rather than warn and serialize. A warning scrolls past and leaves the adapter field
    // looking supported while every run is serial.
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "max_concurrency", 4);
    await assertRejected(plan, "max_concurrency is 4");
    assertEqual(fx.app.calls, [], "refusal must precede any call");
  });

  test("test_nothing_is_written_on_a_rejected_plan", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { k: 0 });
    await fx.invoke(plan);
    assertFalse(existsSync(fx.outDir()));
  });
});

describe("TestEnvAndSecrets", () => {
  // §3. Adapter hard rule 4, and the rule that no secret reaches disk.
  const fx = runnerFixture();

  test("test_every_missing_env_var_is_named_at_once", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "auth", "headers", {
      "X-User-Id": "${EVAL_USER_ID}",
      "X-Role-Id": "${EVAL_ROLE_ID}",
      "X-User-Permissions": "${EVAL_PERMS}",
    });
    const [rc, payload] = await fx.invoke(plan, { env: { EVAL_USER_ID: null } });
    assertEqual(rc, 3);
    // All three, not the first: discovering them one run at a time is the complaint the field test's
    // identity_headers note records.
    for (const name of ["EVAL_USER_ID", "EVAL_ROLE_ID", "EVAL_PERMS"]) assertIn(name, getIn(payload, "error"));
    assertEqual(getIn(payload, "missing_env"), ["EVAL_PERMS", "EVAL_ROLE_ID", "EVAL_USER_ID"]);
  });

  test("test_bearer_token_env_is_required_and_never_written", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "auth", { type: "bearer", token_env: "APP_TOKEN" });
    let [rc, payload] = await fx.invoke(plan, { env: { APP_TOKEN: null } });
    assertEqual(rc, 3);
    assertIn("APP_TOKEN", getIn(payload, "error"));

    let proc;
    [rc, payload, proc] = await fx.invoke(plan, { env: { APP_TOKEN: "s3cret" } });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const request = fx.read("cases", "c-0001", "request.json");
    assertEqual(getIn(request, "headers_sent", "Authorization"), "<redacted>");
    for (const path of filesUnder(fx.outDir())) {
      assertNotIn("s3cret", readLenient(path), `secret leaked into ${path.split("/").pop() as string}`);
    }
  });

  test("test_env_ref_in_request_body_is_never_written", async () => {
    // redact() only ever covered headers, so `${API_KEY}` inside request_body was resolved, sent, and written
    // verbatim into every request.json (2026-09 audit). The app must still RECEIVE the value; the record must carry
    // the reference back instead.
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const invocation = getIn(plan, "adapter", "invocation") as PyDict;
    const template = loads(invocation.get("request_body") as string) as PyDict;
    template.set("api_key", "${APP_BODY_KEY}");
    invocation.set("request_body", dumps(template));
    const [rc, , proc] = await fx.invoke(plan, { env: { APP_BODY_KEY: "sk-body-s3cret" } });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(fx.app.calls.at(-1)?.body, "api_key"), "sk-body-s3cret");
    const request = fx.read("cases", "c-0001", "request.json");
    assertEqual(getIn(request, "body", "api_key"), "${APP_BODY_KEY}");
    for (const path of filesUnder(fx.outDir())) {
      assertNotIn("sk-body-s3cret", readLenient(path), `secret leaked into ${path.split("/").pop() as string}`);
    }
  });

  test("test_header_value_from_env_is_redacted_but_named", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const [rc, , proc] = await fx.invoke(plan, { env: { EVAL_USER_ID: "42" } });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const request = fx.read("cases", "c-0001", "request.json");
    assertEqual(getIn(request, "headers_sent", "X-User-Id"), "<redacted>");
    // ...and it really was sent, resolved, to the app.
    assertEqual(getIn(fx.app.calls.at(-1)?.headers, "X-User-Id"), "42");
    // The manifest records the NAMES so a run is reproducible without the credential.
    const manifest = fx.read("manifest.yaml");
    assertEqual(getIn(manifest, "identity_headers"), { names: ["X-User-Id"], source: "env" });
    assertEqual(getIn(request, "headers_sent", "Content-Type"), "application/json");
  });
});

describe("TestOutputTree", () => {
  // §6 + §9(a): what a completed run leaves on disk.
  const fx = runnerFixture(healthOnly(okResponder));

  test("test_happy_run_writes_the_whole_tree", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    const [rc, payload, proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertIsNone(payload, "exit 0 prints nothing on stdout");

    const out = fx.outDir();
    const isFile = (p: string): boolean => existsSync(p) && statSync(p).isFile();
    for (const name of ["manifest.yaml", "results.json", "verdicts.jsonl", "verdicts_for_stats.jsonl", "run.log"]) {
      assertTrue(isFile(join(out, name)), name);
    }
    for (const caseId of ["c-0001", "c-0002"]) {
      for (const name of ["request.json", "response.json", "verdict.json", "expect.json", "answer.txt"]) {
        assertTrue(isFile(join(out, "cases", caseId, name)), `${caseId}/${name}`);
      }
    }
    // Files this run had no reason to write are absent, not empty.
    for (const name of ["routing_results.jsonl", "repeats.jsonl", "reliability.json"]) {
      assertFalse(existsSync(join(out, name)), name);
    }
    assertFalse(existsSync(join(out, "cases", "c-0001", "trace.json")));
  });

  test("test_no_temp_files_survive", async () => {
    // §6: every write is temp-then-rename, and the temp name is gone.
    const plan = makePlan(fx.state, fx.app.baseUrl);
    await fx.invoke(plan);
    const leftovers = pathsUnder(fx.outDir()).map((p) => p.split("/").pop() as string).filter((n) => n.includes(".tmp."));
    assertEqual(leftovers, []);
  });

  test("test_verdicts_jsonl_is_derived_from_the_case_dirs", async () => {
    // §9(a). The shipped run's failure, made unreachable.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    await fx.invoke(plan);
    const rows = fx.jsonl("verdicts.jsonl");
    assertEqual(rows.map((r) => getIn(r, "case_id")), ["c-0001", "c-0002"]);
    for (const row of rows) {
      assertEqual(getIn(row, "set"), "smoke");
      assertEqual(getIn(row, "verdict"), "pass");
      assertTrue(getIn(row, "gating"));
      assertIsInstance(getIn(row, "layers"), "dict");
      // Flattened to verdict STRINGS here; the scorer objects live in the case's own verdict.json.
      for (const value of (getIn(row, "layers") as PyDict).values()) assertIsInstance(value, "str");
    }
    assertTrue(existsSync(join(fx.outDir(), "verdicts_for_stats.jsonl")));
    assertEqual(fx.jsonl("verdicts_for_stats.jsonl"),
      [{ case_id: "c-0001", verdict: "pass" }, { case_id: "c-0002", verdict: "pass" }]);
  });

  test("test_results_json_summary", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    await fx.invoke(plan);
    const results = fx.read("results.json");
    assertEqual(getIn(results, "run_id"), RUN_ID);
    assertEqual(getIn(results, "dataset_version"), 1);
    assertEqual(getIn(results, "exit_code"), 0);
    const summary = getIn(results, "summary");
    assertEqual(getIn(summary, "status"), "ok");
    assertEqual([getIn(summary, "n"), getIn(summary, "attempted")], [2, 2]);
    assertEqual([getIn(summary, "passes"), getIn(summary, "failures")], [2, 0]);
    assertEqual(getIn(summary, "unscored"), 0);
    assertEqual(getIn(summary, "infra_errors"), 0);
    assertEqual(getIn(summary, "scorer_errors"), 0);
    assertEqual(getIn(summary, "missing_artifacts"), []);
    // The capability matrix's disabled layers, plus the trace-less ones.
    assertIn("trajectory", getIn(summary, "unscorable_layers"));
    assertEqual(getIn(summary, "unjudged"), "mode: smoke");
  });

  test("test_manifest_records_what_makes_a_run_comparable", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    await fx.invoke(plan);
    const manifest = fx.read("manifest.yaml");
    assertEqual(getIn(manifest, "run_id"), RUN_ID);
    assertEqual(getIn(manifest, "selecting_split"), "smoke");
    assertEqual(getIn(manifest, "runner_version"), 1);
    assertEqual((getIn(manifest, "plan_sha256") as string).length, 64);
    assertEqual((getIn(manifest, "cases") as JsonValue[]).map((c) => getIn(c, "id")), ["c-0001"]);
    assertEqual((getIn(manifest, "cases", 0, "sha256") as string).length, 64);
    assertEqual((getIn(manifest, "cases", 0, "content_sha256") as string).length, 64);
    assertFalse(getIn(manifest, "traces", "collected"));
    assertIn("trajectory", getIn(manifest, "traces", "disabled_layers"));
    // D1: JSON bytes in a .yaml file, so `yq -r '.run_id'` still reads it.
    assertTrue(existsSync(join(fx.outDir(), "manifest.yaml")));
  });

  test("test_verdict_json_shape", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    await fx.invoke(plan);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "case_id"), "c-0001");
    assertEqual(getIn(verdict, "category"), "happy");
    assertFalse(getIn(verdict, "canary"));
    assertFalse(getIn(verdict, "holdout"));
    assertEqual(getIn(verdict, "k"), 1);
    assertIsNone(getIn(verdict, "repeats"));
    assertEqual(getIn(verdict, "notes"), "");
    assertFalse(getIn(verdict, "trace", "expected"));
    assertEqual(getIn(verdict, "trace", "reason"), "traces.source: view-only");
    // §5: every layer in the table gets a row on every case. An absent row and an `n/a` row are not the same
    // statement.
    assertEqual(sortedKeys(getIn(verdict, "layers")), [...(tsConst("LAYER_ORDER") as string[])].sort());
    assertEqual(getIn(verdict, "layers", "http"), { layer: "http", verdict: "pass", status: 200, expected: 200 });
    // score_answer's own object, verbatim -- the runner invents no fields and drops none.
    assertEqual(getIn(verdict, "layers", "answer", "verdict"), "pass");
    assertEqual(getIn(verdict, "layers", "answer", "layer"), "answer");
    // Applicable but disabled by the capability matrix: `unscorable`, with blocked_by COPIED from the matrix, never
    // composed here.
    assertEqual(getIn(verdict, "layers", "trajectory"), { layer: "trajectory", verdict: "n/a" });
    assertEqual(getIn(verdict, "layers", "authz"), { layer: "authz", verdict: "n/a" });
  });

  test("test_answer_and_expect_are_kept_for_rescoring", async () => {
    // D9: a run can be re-scored without re-invoking the app.
    const plan = makePlan(fx.state, fx.app.baseUrl);
    await fx.invoke(plan);
    const answer = readFileSync(join(fx.outDir(), "cases", "c-0001", "answer.txt"), "utf8");
    assertEqual(answer, "ok");
    assertEqual(fx.read("cases", "c-0001", "expect.json"), getIn(makeCase("c-0001"), "expect"));
  });

  test("test_request_body_template_is_rendered_from_the_adapter", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    await fx.invoke(plan);
    const sent = fx.app.calls.at(-1)?.body;
    assertEqual(getIn(sent, "message"), "how many?");
    assertEqual((getIn(sent, "sessionId") as string).length, 36); // a real uuid4
  });
});

describe("a declared health check signs in (#327)", () => {
  const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
  const env = { APP_LOGIN: "tok-s3cret/\u00e9" };
  // An app behind a login on every path, GET / included.
  const wants = (headers: PyDict<string>): boolean =>
    [...headers].some(([k, v]) => ["authorization", "cookie", "x-key"].includes(k.toLowerCase()) && v.includes("tok-s3cret"));
  const fx = runnerFixture((path, _body, headers) => (wants(headers)
    ? [200, pd({ message: "ok", traceId: TRACE_ID, ...(path === "/me" ? { key: env.APP_LOGIN } : {}) }), {}]
    : [401, pd({ message: "sign in" }), {}]));
  const auths = {
    bearer: { type: "bearer", token_env: "APP_LOGIN" },
    cookie: { type: "cookie", cookie_env: "APP_LOGIN" },
    headers: { type: "headers", headers: { "X-Key": "${APP_LOGIN}" } },
  };

  const plan = (auth: unknown): Plan => {
    const spans = join(fx.tmp, "spans.json");
    writeFileSync(spans, dumps(otlp([span(TRACE_ID, "aaaaaaaaaaaaaaa1", "invoke_agent", "units")])));
    const p = makePlan(fx.state, fx.app.baseUrl);
    setIn(p, "adapter", "invocation", "auth", auth);
    setIn(p, "adapter", "invocation", "health_check", { method: "GET", path: "/me", expect_status: [200] });
    setIn(p, "adapter", "traces", { source: "otlp-file", convention: "gen_ai", correlation: "response-field:traceId",
      location: spans, completeness: { quiescence_ms: 10, max_wait_s: 2 } });
    return p;
  };

  for (const [kind, auth] of Object.entries(auths)) {
    test(`${kind}: the trace join is verified and no file or output holds the login`, async () => {
      const [rc, , proc] = await fx.invoke(plan(auth), { env });
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      assertEqual(fx.app.calls.map((c) => [c.path, wants(c.headers)]), [["/me", true], ["/api/chat/ask", true]]);
      // The body-less check says nothing about a body.
      assertFalse([...(fx.app.calls[0]?.headers ?? [])].some(([k]) => k.toLowerCase() === "content-type"));
      assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "verdict"), "pass");
      assertNotIn("tok-s3cret", proc.stdout + proc.stderr);
      for (const file of filesUnder(fx.outDir())) assertNotIn("tok-s3cret", readFileSync(file, "latin1"), file);
    });
  }

  test("undeclared, GET base_url carries no login", async () => {
    const p = plan(auths.bearer);
    delIn(p, "adapter", "invocation", "health_check");
    setIn(p, "adapter", "traces", { source: "view-only" });
    const [rc, , proc] = await fx.invoke(p, { env });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(fx.app.calls.map((c) => [c.path, wants(c.headers)]), [["/", false], ["/api/chat/ask", true]]);
  });

  test("with auth none it is refused as before", async () => {
    const [rc, payload] = await fx.invoke(plan({ type: "none" }));
    assertEqual(rc, 3);
    assertEqual(getIn(payload, "error"), `health check GET ${fx.app.baseUrl}/me returned 401, expected one of [200]`);
    assertEqual(fx.app.calls.map((c) => [c.path, wants(c.headers)]), [["/me", false]]);
  });

  test("a login no header can carry is exit 3 without its value", async () => {
    // A YAML block scalar ends in a newline; a pasted token can hold a curly quote.
    for (const [value, login] of [["${APP_LOGIN}\n", env.APP_LOGIN], ["${APP_LOGIN}", "tok-s3cret\u201d"]] as const) {
      const [rc, payload, proc] = await fx.invoke(plan({ type: "headers", headers: { "X-Key": value } }), { env: { APP_LOGIN: login } });
      assertEqual(rc, 3, proc.stdout + proc.stderr);
      assertIn(`health check GET ${fx.app.baseUrl}/me could not be sent`, getIn(payload, "error"));
      assertNotIn("tok-s3cret", proc.stdout + proc.stderr);
      assertEqual(fx.app.calls, []);
    }
    const [rc, payload] = await fx.invoke(plan({ type: "headers", headers: "X-Key" }), { env });
    assertEqual([rc, fx.app.calls], [3, []]);
    assertIn("adapter.invocation.auth.headers must be a mapping", getIn(payload, "error"));
  });

  test("a trace id that is the login is reported without it", async () => {
    const p = plan(auths.bearer);
    setIn(p, "adapter", "traces", "correlation", "response-field:key");
    setIn(p, "adapter", "traces", "completeness", { quiescence_ms: 10, max_wait_s: 0.1 });
    const [rc, payload, proc] = await fx.invoke(p, { env });
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertIn("health-check trace ${APP_LOGIN} did not arrive", getIn(payload, "error"));
    assertNotIn("tok-s3cret", proc.stdout + proc.stderr);
  });
});

describe("TestPreflight", () => {
  // §4. Every failure here is exit 3 with zero app calls billed.
  const fx = runnerFixture(healthOnly(okResponder));

  test("test_unimplemented_invocation_mode", async () => {
    // `cli` stays reserved (#39) and points at exec, its implemented form; any other name lists the three modes.
    for (const [mode, fragment] of [["cli", "is invocation.mode: exec"], ["grpc", "http and exec only"]]) {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "invocation", "mode", mode);
      const [rc, payload] = await fx.invoke(plan);
      assertEqual(rc, 3);
      assertIn(fragment, getIn(payload, "error"));
      assertEqual(fx.app.calls, []);
    }
  });

  test("test_health_check_failure", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "base_url", "http://127.0.0.1:1");
    const [rc, payload] = await fx.invoke(plan);
    assertEqual(rc, 3);
    assertIn("health check", getIn(payload, "error"));
  });

  test("test_a_failed_health_check_never_prints_a_resolved_credential", async () => {
    // 2026-09-21 audit: every recording path used record_url and this message used the RESOLVED base_url -- on
    // stdout, so in CI logs and an agent's transcript. §3 covers a message as much as a file.
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "base_url", "http://user:${APP_URL_TOKEN}@127.0.0.1:1");
    const [rc, payload, proc] = await fx.invoke(plan, { env: { APP_URL_TOKEN: "tok-s3cret" } });
    assertEqual(rc, 3);
    assertIn("${APP_URL_TOKEN}", getIn(payload, "error"));
    assertNotIn("tok-s3cret", proc.stdout + proc.stderr);
  });

  test("a request placeholder in the endpoint is refused, not sent as written (#327)", async () => {
    const paths = (tsConst("REQUEST_PLACEHOLDERS") as string[]).map((marker) => [marker, `/chat/${marker}`]);
    paths.push(["<uuid>", "/chat?sid=x-<uuid>&v=1"], ["<session>", "/c/${CHAT_PATH}"]);
    await subTests(([, path]) => `path=${path}`, paths, async ([marker, path]) => {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "invocation", "endpoint", `POST ${path}`);
      for (const extraArgv of [[], ["--dry-run"]]) {
        const [rc, payload, proc] = await fx.invoke(plan, { extraArgv, env: { CHAT_PATH: "tok-s3cret/<session>" } });
        assertEqual(rc, 3, proc.stdout + proc.stderr);
        assertIn(`adapter.invocation.endpoint contains ${marker}`, getIn(payload, "error"));
        assertNotIn("tok-s3cret", proc.stdout + proc.stderr);
        assertEqual(fx.app.calls, []);
        assertFalse(existsSync(fx.outDir()));
      }
    });
  });

  test("a malformed endpoint is quoted as the adapter writes it, never as a ${REF}'s value", async () => {
    // [as written, the variable's value]: the whole endpoint, its path, its method, and a value of two words.
    const cases = [
      ["${CHAT_ENDPOINT}", "tok-s3cret"], ["POST ${CHAT_ENDPOINT}", "tok-s3cret"], ["POST${CHAT_ENDPOINT}", "/tok-s3cret"],
      ["${CHAT_ENDPOINT}", "POST tok-s3cret/chat"],
    ] as const;
    await subTests(([written, value]) => `endpoint=${written} value=${value}`, cases, async ([written, value]) => {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "invocation", "endpoint", written);
      for (const extraArgv of [[], ["--dry-run"]]) {
        const [rc, payload, proc] = await fx.invoke(plan, { extraArgv, env: { CHAT_ENDPOINT: value } });
        assertEqual(rc, 3, proc.stdout + proc.stderr);
        assertIn(`adapter.invocation.endpoint must be "<METHOD> /<path>", got '${written}'`, getIn(payload, "error"));
        assertIn("values are not shown", getIn(payload, "error"));
        assertNotIn("tok-s3cret", proc.stdout + proc.stderr);
        assertEqual(fx.app.calls, []);
        assertFalse(existsSync(fx.outDir()));
      }
    });
  });

  test("a malformed literal endpoint is still quoted in full", async () => {
    await subTests((e) => `endpoint=${e}`, ["/api/chat/ask", "POST api/chat/ask", "POST"], async (endpoint) => {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "invocation", "endpoint", endpoint);
      const [rc, payload] = await fx.invoke(plan);
      assertEqual(rc, 3);
      assertEqual(getIn(payload, "error"), `adapter.invocation.endpoint must be "<METHOD> /<path>", got '${endpoint}'`);
    });
  });

  test("a valid endpoint from a ${REF} still runs", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "endpoint", "${CHAT_ENDPOINT}");
    const [rc, , proc] = await fx.invoke(plan, { env: { CHAT_ENDPOINT: "POST /api/chat/ask" } });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertGreater(fx.app.calls.length, 0);
  });

  // The fields whose refusal quotes them: [the field, how a plan gets it, a word of the message].
  const refused: [string, (plan: Plan, text: unknown) => void, string][] = [
    ["mode", (p, v) => { setIn(p, "adapter", "invocation", "mode", v); }, "http and exec only"],
    ["response_format", (p, v) => { setIn(p, "adapter", "invocation", "response_format", v); }, "must be json or sse"],
    ["sse.protocol", (p, v) => {
      setIn(p, "adapter", "invocation", "response_format", "sse");
      setIn(p, "adapter", "invocation", "sse", { protocol: v });
    }, "invocation.sse.protocol must be one of"],
    ["health_check.path", (p, v) => { setIn(p, "adapter", "invocation", "health_check", { path: v }); }, 'must start with "/"'],
    ["conversation.style", (p, v) => { setIn(p, "adapter", "invocation", "conversation", { style: v }); }, "style must be one of"],
    ["conversation.memory", (p, v) => { setIn(p, "adapter", "invocation", "conversation", { style: "client-id", memory: v }); },
      "memory must be one of"],
    ["conversation.turn_delay_s", (p, v) => {
      setIn(p, "adapter", "invocation", "conversation", { style: "client-id", turn_delay_s: v });
    }, "turn_delay_s must be a number"],
    ["conversation.session_from", (p, v) => {
      setIn(p, "adapter", "invocation", "conversation", { style: "server-id", session_from: v });
    }, "session_from must name exactly one"],
    ["traces.source", (p, v) => { setIn(p, "adapter", "traces", "source", v); }, "traces.source must be one of"],
    ["timeout_s", (p, v) => {
      setIn(p, "execution", "timeout_s", null);
      setIn(p, "adapter", "invocation", "timeout_s", v);
    }, "adapter.invocation.timeout_s must be a plain number"],
  ];

  for (const [field, set, message] of refused) {
    test(`a wrong ${field} from a \${REF} names the variable, never its value; a literal one is quoted`, async () => {
      // A run and its dry run, with the variable; then the same text in the adapter itself.
      for (const [i, text] of ["${FIELD}", "${FIELD}", "tok-s3cret"].entries()) {
        const plan = makePlan(fx.state, fx.app.baseUrl);
        set(plan, text);
        const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: i === 1 ? ["--dry-run"] : [], env: { FIELD: "tok-s3cret" } });
        assertEqual(rc, 3, proc.stdout + proc.stderr);
        const error = getIn(payload, "error") as string;
        assertIn(message, error);
        if (i < 2) {
          assertIn("'${FIELD}' after its environment variables are filled in (their values are not shown)", error);
          assertNotIn("tok-s3cret", proc.stdout + proc.stderr);
        } else {
          assertIn("'tok-s3cret'", error);
          assertNotIn("not shown", error);
        }
      }
      // No case was sent: traces.source is read after the check that the host is up.
      assertEqual(fx.app.calls.filter((c) => c.path !== "/"), []);
    });
  }

  test("conversation.history's preset and tools from a ${REF} are refused without the value", async () => {
    await subTests(([key]) => key, [["preset", "ag-ui|openai"], ["tools", "text-only|carried"]] as const, async ([key, allowed]) => {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "invocation", "request_body", '{"messages": "<history>"}');
      setIn(plan, "adapter", "invocation", "conversation", { style: "none", history: { preset: "openai", [key]: "${FIELD}" } });
      const [rc, payload, proc] = await fx.invoke(plan, { env: { FIELD: "tok-s3cret" } });
      assertEqual(rc, 3);
      assertIn(`history.${key} must be one of ${allowed}, got '\${FIELD}'`, getIn(payload, "error"));
      assertNotIn("tok-s3cret", proc.stdout + proc.stderr);
    });
  });

  test("a base_url's scheme is named only when the adapter spells it out", async () => {
    const cases = [
      ["${API_BASE}", "tok-s3cret:pw", "it holds ${API_BASE}, whose value is not shown"],
      ["${API_BASE}://h", "tok-s3cret", "it holds ${API_BASE}, whose value is not shown"],
      ["ftp://${API_BASE}", "tok-s3cret", "its scheme is 'ftp'"], ["ftp://h", "tok-s3cret", "its scheme is 'ftp'"],
    ] as const;
    await subTests(([written]) => written, cases, async ([written, value, why]) => {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "invocation", "base_url", written);
      const [rc, payload, proc] = await fx.invoke(plan, { env: { API_BASE: value } });
      assertEqual(rc, 3);
      assertEqual(getIn(payload, "error"), `adapter.invocation.base_url must be an http:// or https:// URL (${why})`);
      assertNotIn("tok-s3cret", proc.stdout + proc.stderr);
    });
  });

  test("a health check that fails names its ${REF}s, not their values", async () => {
    const base = fx.app.baseUrl;
    // [base_url, health_check, FIELD, the error's start]: a refused status, a method no request can carry, a URL
    // http.client refuses (it quotes the URL), and a port that is part of the value.
    const cases: [string, Record<string, unknown>, string, string][] = [
      [base, { path: "/me?key=${FIELD}", expect_status: [204] }, "tok-s3cret",
        `health check GET ${base}/me?key=\${FIELD} returned 200, expected one of [204]`],
      [base, { path: "/me", expect_status: ["${FIELD}"] }, "tok-s3cret",
        "adapter.invocation.health_check.expect_status must be a list of numbers"],
      [base, { path: "/me", method: "${FIELD}" }, "tok-s3cret\n", "adapter.invocation.health_check.method must be one HTTP method"],
      [base, { path: "/${FIELD}" }, "tok-s3cret x", `health check GET ${base}/\${FIELD} failed: InvalidURL (its text quotes the URL, which is not shown)`],
      ["${FIELD}", { path: "/me" }, "http://h:tok-s3cret", "health check GET ${FIELD}/me failed: InvalidURL (its text quotes the URL, which is not shown)"],
      ["${FIELD}", { path: "/me" }, "http://h\u00e9s3cret", "health check GET ${FIELD}/me failed: "],
      [base, { path: "/a b" }, "x", `health check GET ${base}/a b failed: InvalidURL: URL can't contain control characters. '/a b'`],
    ];
    await subTests(([, check]) => JSON.stringify(check), cases, async ([baseUrl, check, value, start]) => {
      const plan = makePlan(fx.state, baseUrl);
      setIn(plan, "adapter", "invocation", "health_check", check);
      const [rc, payload, proc] = await fx.invoke(plan, { env: { FIELD: value } });
      assertEqual(rc, 3, proc.stdout + proc.stderr);
      assertEqual((getIn(payload, "error") as string).slice(0, start.length), start);
      assertNotIn("s3cret", (proc.stdout + proc.stderr).toLowerCase());
    });
  });

  test("a failed call's message loses the URL's parts only, and only for a ${REF}", () => {
    const cert = "[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: Hostname mismatch, certificate is not valid for 'h1.example'.";
    const dns = "[Errno 8] nodename nor servname provided, or not known";
    const cases: [string, string, string][] = [
      [cert, "https://h1.example", "[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: Hostname mismatch, certificate is " +
        "not valid for the URL's host (not shown)"],
      [dns, "http://name", dns], ["[Errno -2] Name or service not known", "http://service", "[Errno -2] Name or service not known"],
      ["timed out after 5s: the app had not answered in that time", "http://app:3000", "timed out after 5s: the app had not answered in that time"],
      ["RemoteDisconnected: the end closed", "http://h1.example", "RemoteDisconnected: the end closed"],
      ["query service answered HTTP 307, a redirect to https://h1.example, which evalup does not follow", "http://h1.example:1/k",
        "query service answered HTTP 307 (its text quotes the URL, which is not shown)"],
    ];
    for (const [message, url, want] of cases) {
      assertEqual(withoutUrl(message, "${API_BASE}", url), want);
      assertEqual(withoutUrl(message, url, url), message);
    }
  });

  test("a base_url no URL parser takes, from a ${REF}, is exit 3 without its value", async () => {
    const plan = makePlan(fx.state, "${API_BASE}");
    const [rc, payload, proc] = await fx.invoke(plan, { env: { API_BASE: "http://s3cret\u2100.com" } });
    assertEqual(rc, 3);
    assertEqual(getIn(payload, "error"),
      "adapter.invocation.base_url is not a valid URL (it holds ${API_BASE}, whose value is not shown)");
    assertNotIn("s3cret", proc.stdout + proc.stderr);
  });

  test("an empty health_check is still none", async () => {
    await subTests((v) => JSON.stringify(v), [false, ""], async (declared) => {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "invocation", "health_check", declared);
      const [rc, , proc] = await fx.invoke(plan, { out: join(fx.tmp, JSON.stringify(declared).replaceAll(/\W/g, ""), RUN_ID) });
      assertEqual(rc, 0, proc.stdout + proc.stderr);
    });
  });

  test("a trace store's location from a ${REF} is never shown filled in", async () => {
    // A path http.client refuses, a host IDNA refuses, and a location that is a list.
    const cases = [[`${fx.app.baseUrl}/\${FIELD}`, "tok-s3cret x"], ["${FIELD}", "http://h\u00e9s3cret"], [["${FIELD}"], "tok-s3cret"]] as const;
    await subTests(([location]) => JSON.stringify(location), cases, async ([location, value]) => {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "invocation", "health_check", { path: "/me" });
      setIn(plan, "adapter", "traces", { source: "jaeger", convention: "gen_ai", correlation: "response-field:message", location });
      const [rc, payload, proc] = await fx.invoke(plan, { env: { FIELD: value } });
      assertEqual(rc, 3, proc.stdout + proc.stderr);
      assertIn("${FIELD}", getIn(payload, "error"));
      assertNotIn("s3cret", proc.stdout + proc.stderr);
    });
  });

  test("an unjoinable traces.correlation from a ${REF} is refused without its value", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const spans = join(fx.tmp, "spans.json");
    writeFileSync(spans, "{}");
    setIn(plan, "adapter", "traces", { source: "otlp-file", convention: "gen_ai", correlation: "response-field:${FIELD}",
      location: spans });
    const [rc, payload, proc] = await fx.invoke(plan, { env: { FIELD: "tok-s3cret" } });
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertIn("correlation 'response-field:${FIELD}' after its environment variables", getIn(payload, "error"));
    assertNotIn("tok-s3cret", proc.stdout + proc.stderr);
  });

  test("valid values from ${REF}s still run", async () => {
    const plan = makePlan(fx.state, "${API_BASE}");
    setIn(plan, "adapter", "invocation", "mode", "${MODE}");
    setIn(plan, "adapter", "invocation", "response_format", "${FORMAT}");
    setIn(plan, "adapter", "invocation", "health_check", { method: "${METHOD}", path: "${CHECK}", expect_status: [200] });
    setIn(plan, "adapter", "invocation", "conversation", { style: "${STYLE}", memory: "${MEMORY}" });
    setIn(plan, "adapter", "traces", "source", "${SOURCE}");
    const [rc, , proc] = await fx.invoke(plan, { env: { API_BASE: fx.app.baseUrl, MODE: "http", FORMAT: "json", METHOD: "get",
      CHECK: "/me", STYLE: "client-id", MEMORY: "session", SOURCE: "view-only" } });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(fx.app.calls.map((c) => c.path), ["/me", "/api/chat/ask"]);
  });

  // timeout_s: a bad one crashed an http run and made every exec case infra_error.
  const timeoutPlan = (mode: string, where: string, value: unknown): Plan => {
    const plan = makePlan(fx.state, mode === "http" ? fx.app.baseUrl : "http://unused.invalid");
    if (mode === "exec") {
      setIn(plan, "adapter", "invocation", {
        mode: "exec", exec: { argv: ["/bin/sh", "-c", `echo x >> '${join(fx.tmp, "called")}'; echo '{"text": "ok"}'`], cwd: "." },
        request_body: '{"message": "<user turn>"}', response_body: '{"text": "<answer>"}', max_concurrency: 1,
      });
    }
    setIn(plan, "execution", "timeout_s", where === "plan" ? value : null);
    // A plan's own value replaces the adapter's, so the adapter's bad one is not in force there.
    setIn(plan, "adapter", "invocation", "timeout_s", where === "plan" ? "30s" : value);
    return plan;
  };
  const called = (): boolean => fx.app.calls.length > 0 || existsSync(join(fx.tmp, "called"));

  for (const mode of ["http", "exec"]) {
    for (const where of ["adapter", "plan"]) {
      test(`a bad timeout_s in the ${where} is refused before anything is sent (${mode})`, async () => {
        const bad: [unknown, string][] = [
          ["30s", "'30s'; a quoted number"], ["30", "'30'; a quoted number"], ["nan", "'nan'; "], ["1e2", "'1e2'; "], ["0", "'0'; "],
          [-5, "-5"], [float(-0.5), "-0.5"], [true, "True"], [[5], "[5]"], [10n ** 400n, "1000"],
        ];
        await subTests(([v]) => pyRepr(v), bad, async ([value, got]) => {
          const [rc, payload, proc] = await fx.invoke(timeoutPlan(mode, where, value), { extraArgv: value === true ? ["--dry-run"] : [] });
          assertEqual(rc, 3, proc.stdout + proc.stderr);
          assertIn(`${where === "plan" ? "execution.timeout_s (the plan's, or the command's timeout flag)" : "adapter.invocation.timeout_s"
          } must be a plain number of seconds above 0, such as 30, got ${got}`, getIn(payload, "error"));
          assertFalse(called());
          assertFalse(existsSync(fx.outDir()));
        });
      });
    }

    test(`a timeout_s that is unset, 0 or empty still means 60, and a number is kept (${mode})`, async () => {
      const cases: [unknown, number][] = [[null, 60], [0, 60], ["", 60], [false, 60], [30, 30], [float(30.5), 30.5], [9_223_372_036, 9_223_372_036]];
      await subTests(([v]) => pyRepr(v), cases, async ([value, want]) => {
        const out = join(fx.tmp, `out-${pyRepr(value).replaceAll(/\W/g, "_")}`, RUN_ID);
        const [rc, , proc] = await fx.invoke(timeoutPlan(mode, "adapter", value), { out });
        assertEqual(rc, 0, proc.stdout + proc.stderr);
        assertEqual(Number(getIn(loads(readFileSync(join(out, "manifest.yaml"), "utf8")), "invocation", "timeout_s")), want);
        assertTrue(called());
      });
    });
  }

  test("a timeout_s past what a socket can hold is refused over http only", async () => {
    let [rc, payload, proc] = await fx.invoke(timeoutPlan("http", "adapter", 9_223_372_037));
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertIn("must be at most 9223372036 seconds in invocation.mode: http, got 9223372037", getIn(payload, "error"));
    assertFalse(called());
    [rc, payload, proc] = await fx.invoke(timeoutPlan("exec", "adapter", 9_223_372_037));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
  });

  test("test_base_url_must_be_http_or_https", async () => {
    // urlopen also reads file://, so a base_url could put a local file in every response.json. An allowlist, not a
    // denylist.
    const secret = join(fx.state, "local-secret.txt");
    writeFileSync(secret, "LOCAL-FILE-CONTENT");
    await subTests((b: string) => `base=${pyRepr(b)}`, [pathToFileURL(secret).href, "ftp://127.0.0.1/x", "127.0.0.1:8080"],
      async (base) => {
        const plan = makePlan(fx.state, fx.app.baseUrl);
        setIn(plan, "adapter", "invocation", "base_url", base);
        const [rc, payload, proc] = await fx.invoke(plan);
        assertEqual(rc, 3, proc.stdout + proc.stderr);
        assertIn("http:// or https://", getIn(payload, "error"));
        assertNotIn("LOCAL-FILE-CONTENT", proc.stdout);
      });
  });

  test("test_declared_health_check_status_is_enforced", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "health_check", { method: "GET", path: "/healthz", expect_status: [204] });
    const [rc, payload] = await fx.invoke(plan);
    assertEqual(rc, 3);
    assertIn("expected one of [204]", getIn(payload, "error"));
  });

  test("test_unimplemented_trace_store_is_refused_not_downgraded", async () => {
    // An unimplemented store must not masquerade as `no trace`. Silently treating it as trace-less would downgrade
    // a fully instrumented app to trace-less scoring and report the result as normal.
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "traces", { source: "tempo", convention: "gen_ai", correlation: "traceparent-echo" });
    const [rc, payload] = await fx.invoke(plan);
    assertEqual(rc, 3);
    assertIn("traces.source: otlp-file|jaeger only", getIn(payload, "error"));
  });

  test("test_an_unknown_trace_source_is_refused_naming_the_allowed_set", async () => {
    // #181: a misspelt source is neither run as otlp-file (`otlp`) nor refused for a trace file's location
    // (`viewonly`, correlated).
    const spans = join(fx.tmp, "spans.json");
    writeFileSync(spans, "[]");
    const combos: [unknown, string | null][] = [];
    for (const source of ["otlp", "viewonly", "", "OTLP-FILE", false, 0]) {
      for (const correlation of ["traceparent-echo", null]) combos.push([source, correlation]);
    }
    await subTests((c: [unknown, string | null]) => `source=${pyRepr(c[0])}, correlation=${pyRepr(c[1])}`, combos,
      async ([source, correlation]) => {
        const plan = makePlan(fx.state, fx.app.baseUrl);
        setIn(plan, "adapter", "traces", { source, convention: "gen_ai", location: spans, correlation });
        const [rc, payload] = await fx.invoke(plan);
        assertEqual(rc, 3);
        assertIn("traces.source must be one of otlp-file | jaeger | response | view-only | none",
          getIn(payload, "error"));
        assertIn(pyRepr(source), getIn(payload, "error"));
      });
  });

  test("test_an_absent_trace_source_is_trace_less_not_refused", async () => {
    const variants: unknown[] = [null, {}, { source: null }];
    await subTests((c: [number, unknown]) => `traces=${c[1] === null ? "None" : dumps(pd(c[1]))}`,
      variants.map((t, i): [number, unknown] => [i, t]), async ([i, traces]) => {
        const plan = makePlan(fx.state, fx.app.baseUrl);
        if (traces === null) (getIn(plan, "adapter") as PyDict).delete("traces");
        else setIn(plan, "adapter", "traces", traces);
        const out = join(fx.tmp, `out-${i}`, plan.get("run_id") as string);
        const [rc, , proc] = await fx.invoke(plan, { out });
        assertEqual(rc, 0, proc.stdout + proc.stderr);
      });
  });

  test("test_a_declared_mapping_shim_is_refused_before_any_call", async () => {
    // #299: nothing runs one. Accepting it fed raw spans to the normalizer, and a forbidden call passed.
    const spans = join(fx.tmp, "spans.json");
    writeFileSync(spans, "[]");
    for (const convention of ["openinference", "gen_ai"]) {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "traces", { source: "otlp-file", location: spans, convention,
        correlation: "traceparent-echo", mapping_shim: "shim/does-not-exist.py" });
      for (const extraArgv of [[], ["--dry-run"]]) {
        const [rc, payload, proc] = await fx.invoke(plan, { extraArgv });
        assertEqual(rc, 3, proc.stdout + proc.stderr);
        assertIn("mapping_shim", getIn(payload, "error"));
        assertIn("traces.source: response", getIn(payload, "error"));
      }
    }
    assertEqual(fx.app.calls, []);
  });

  test("test_non_gen_ai_convention_without_a_shim_is_trace_less", async () => {
    // Adapter hard rule 5: raw non-gen_ai spans never reach the normalizer, which would silently produce empty
    // trajectories.
    const spans = join(fx.tmp, "spans.json");
    writeFileSync(spans, "[]");
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "traces", { source: "otlp-file", location: spans, convention: "openinference",
      correlation: "traceparent-echo", mapping_shim: null });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const manifest = fx.read("manifest.yaml");
    assertFalse(getIn(manifest, "traces", "collected"));
    assertIn("hard rule 5", getIn(manifest, "traces", "reason"));
  });

  test("test_gitignore_is_written_before_the_first_case", async () => {
    // §4.6. Raw per-case material stays local when PII is possible.
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "data", { may_contain_pii: true });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(readFileSync(join(fx.state, "reports", ".gitignore"), "utf8"),
      "*/cases/\n*/judge/\n*/simulations/\n*/run.log\n*.html\n");
    assertEqual(readFileSync(join(fx.state, ".gitignore"), "utf8"), "/work/\n");
    assertFalse(existsSync(join(fx.state, "simulations"))); // not made for its lines alone
    assertIs(getIn(fx.read("manifest.yaml"), "data_may_contain_pii"), true);
  });

  test("the user's own .gitignore lines survive a run, and a second run adds nothing (#316)", async () => {
    // A BOM, CRLF, no final newline and a byte that is not UTF-8; `*.html ` is there already, as git reads it.
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const mine = Buffer.concat([Buffer.from("# mine\r\n*/cases/\r\n*/judge/\t\r\n!r1/viewer.html\r\n*.html \r\ncaf"), Buffer.from([0xe9])]);
    const path = join(fx.state, "reports", ".gitignore");
    mkdirSync(join(fx.state, "simulations"), { recursive: true });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.concat([bom, mine]));
    chmodSync(path, 0o640);
    writeFileSync(join(fx.state, ".gitignore"), "quotes.local.md\n");
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "data", { may_contain_pii: true });
    const wanted = Buffer.concat([bom, Buffer.from("*/judge/\n*/simulations/\n*/run.log\n"), mine]);
    for (const n of [1, 2]) {
      rmSync(fx.outDir(), { recursive: true, force: true });
      const [rc, , proc] = await fx.invoke(plan);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      assertTrue(readFileSync(path).equals(wanted), `run ${n}: ${readFileSync(path, "latin1")}`);
      assertEqual(statSync(path).mode & 0o777, 0o640);
      assertEqual(readFileSync(join(fx.state, ".gitignore"), "utf8"), "/work/\nquotes.local.md\n");
      // An older evalup's sessions and replay checks: covered from the next run on.
      assertEqual(readFileSync(join(fx.state, "simulations", ".gitignore"), "utf8"), "/runs/\n/checks/\n*.html\n");
    }
  });

  test("git takes what is meant for it and no file that can hold an answer (#316)", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "data", { may_contain_pii: true });
    for (const out of [fx.outDir(), join(fx.state, "reports", "deep", RUN_ID)]) {
      const [rc, , proc] = await fx.invoke(plan, { out });
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      for (const rel of ["viewer.html", "judge/judged.json", "simulations/packets/p/answer.txt", "report.md", "clusters.json"]) {
        mkdirSync(dirname(join(out, rel)), { recursive: true });
        writeFileSync(join(out, rel), "x");
      }
    }
    for (const rel of ["reports/baseline.json", "reports/holdout-seal.json", "datasets/smoke.yaml", "datasets/cases/a.yaml",
      "adapter.yaml", "simulations/s-1.yaml", "simulations/replays/s-1.yaml", "work/records.json"]) {
      mkdirSync(dirname(join(fx.state, rel)), { recursive: true });
      writeFileSync(join(fx.state, rel), "x");
    }
    const git = (...argv: string[]): ReturnType<typeof run> =>
      run(["git", "-C", fx.state, "-c", "core.excludesFile=/dev/null", ...argv]);
    assertEqual((await git("init", "-q")).code, 0);
    const seen = (await git("ls-files", "--others", "--exclude-standard")).stdout.trim().split("\n").sort();
    const ofRun = ["clusters.json", "manifest.yaml", "report.md", "results.json", "verdicts.jsonl", "verdicts_for_stats.jsonl"];
    const deep = `reports/deep/${RUN_ID}`;
    assertEqual(seen, [
      ".gitignore", "adapter.yaml", "datasets/cases/a.yaml", "datasets/smoke.yaml", "reports/.gitignore",
      "reports/baseline.json", "reports/holdout-seal.json", "simulations/replays/s-1.yaml", "simulations/s-1.yaml",
      ...ofRun.map((name) => `reports/${RUN_ID}/${name}`), `${deep}/.gitignore`, ...ofRun.map((name) => `${deep}/${name}`),
    ].sort());
  });

  test("no .gitignore line without may_contain_pii: true, and a linked one is refused (#316)", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    for (const data of [{ may_contain_pii: false }, {}]) {
      rmSync(fx.outDir(), { recursive: true, force: true });
      setIn(plan, "adapter", "data", data);
      const [rc, , proc] = await fx.invoke(plan);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      assertFalse(existsSync(join(fx.state, "reports", ".gitignore")) || existsSync(join(fx.state, ".gitignore")));
    }
    rmSync(fx.outDir(), { recursive: true, force: true });
    setIn(plan, "adapter", "data", { may_contain_pii: true });
    const mine = join(fx.state, "..", "mine.txt");
    writeFileSync(mine, "mine\n");
    symlinkSync(mine, join(fx.state, ".gitignore")); // the state's own is best effort: said, and never followed
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertIn("WARNING: /work/ not git-ignored", proc.stderr);
    rmSync(join(fx.state, "reports", ".gitignore"));
    symlinkSync(mine, join(fx.state, "reports", ".gitignore"));
    rmSync(fx.outDir(), { recursive: true, force: true });
    assertEqual((await fx.invoke(plan))[0], 2);
    assertEqual(readFileSync(mine, "utf8"), "mine\n");
    rmSync(join(fx.state, "reports", ".gitignore"));
    mkdirSync(join(fx.state, "reports", ".gitignore")); // no line can be added: said, before a case is sent
    const [code, payload] = await fx.invoke(plan);
    assertEqual(code, 2);
    assertIn("cannot git-ignore the raw answers", getIn(payload, "error"));
  });

  test("test_the_manifest_records_may_contain_pii_false_only_when_declared", async () => {
    // §10: gate.ts prints an infra case's error text only on an explicit false, so an undeclared flag is null.
    for (const [data, recorded] of [[{ may_contain_pii: false }, false], [{}, null]] as const) {
      rmSync(fx.outDir(), { recursive: true, force: true });
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "data", data);
      const [rc, , proc] = await fx.invoke(plan);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      assertIs(getIn(fx.read("manifest.yaml"), "data_may_contain_pii"), recorded);
    }
  });

  test("test_a_resume_clears_error_text_only_if_the_resumed_run_had_cleared_it_too", async () => {
    // §10: an adopted case was written under the previous manifest. A run from before the key (or one that recorded
    // null) resumed under an adapter that now declares false stays null, so gate.ts keeps withholding its text;
    // false survives a resume only when both say false.
    for (const [prior, recorded] of [["absent", null], [null, null], [false, false]] as const) {
      rmSync(fx.outDir(), { recursive: true, force: true });
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "data", { may_contain_pii: false });
      const [rc, , proc] = await fx.invoke(plan);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      const path = join(fx.outDir(), "manifest.yaml");
      const manifest = loads(readFileSync(path, "utf8")) as PyDict;
      if (prior === "absent") manifest.delete("data_may_contain_pii");
      else manifest.set("data_may_contain_pii", prior);
      writeFileSync(path, dumps(manifest));
      const [rc2, , proc2] = await fx.invoke(plan, { extraArgv: ["--resume"] });
      assertEqual(rc2, 0, proc2.stdout + proc2.stderr);
      assertIs(getIn(fx.read("manifest.yaml"), "data_may_contain_pii"), recorded, String(prior));
    }
  });

  test("test_dry_run_writes_nothing_and_calls_nothing", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertTrue(getIn(payload, "dry_run"));
    assertEqual(getIn(payload, "app_calls_planned"), 2);
    assertEqual((getIn(payload, "cases") as JsonValue[]).map((c) => getIn(c, "id")), ["c-0001", "c-0002"]);
    assertFalse(existsSync(fx.outDir()));
    assertEqual(fx.app.calls, []);
  });

  test("test_dry_run_states_the_worst_case_with_retries", async () => {
    // #48: a rate-limited app has to absorb every retry, so the dry run says cases x k x max_attempts next to the
    // no-retry floor.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    plan.set("k", 2);
    setIn(plan, "execution", "max_attempts", 3);
    setIn(plan, "execution", "backoff_s", [0, 0]);
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(payload, "app_calls_planned"), 2 * 2);
    assertEqual(getIn(payload, "app_calls_max"), 2 * 2 * 3);
    assertEqual(fx.app.calls, []);
  });

  test("test_dry_run_counts_no_quiescence_for_a_response_trace", async () => {
    // #48: traces.source: response is never waited on (no store to settle), so the wait floor must not add 3 s per
    // call for it.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    setIn(plan, "adapter", "traces", { source: "response" });
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertTrue(getIn(payload, "traces", "collected"));
    assertEqual(getIn(payload, "wait_floor_s"), 0);
  });
});

/** TestNotBefore.at(seconds): now + seconds, as `%Y-%m-%dT%H:%M:%SZ`. */
const at = (seconds: number): string => stamp(Date.now() + seconds * 1000);

describe("TestNotBefore", () => {
  // #111: optimize spaces runs a rate-limit window apart, and nothing could wait for a run that had not started but
  // a sleep loop. The runner now waits itself, before pre-flight and before any write.
  const fx = runnerFixture();

  test("test_the_runner_waits_writing_nothing_then_runs", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const target = at(6);
    const proc = fx.invokeNoWait(plan, { extraArgv: ["--not-before", target] });
    fx.addCleanup(() => proc.wait());
    fx.addCleanup(() => proc.kill());
    await Bun.sleep(1000);
    assertIsNone(proc.poll());
    assertFalse(existsSync(fx.outDir()));
    assertEqual(fx.app.calls, []);
    // wait_run waits on it while it is still in that wait.
    const wait = await run([...cli(join(SCRIPTS, "wait_run.py")), fx.outDir(), "--timeout-s", "30",
      "--interval-s", "0.2"], { timeoutS: 60 });
    assertEqual(wait.code, 0, wait.stdout + wait.stderr);
    assertEqual(getIn(loads(wait.stdout), "status"), "ok");
    const done = await proc.communicate(60);
    assertEqual(done.code, 0, done.stderr);
    assertIn("not_before", done.stderr);
    // Same fixed-width UTC format, so the strings order as times.
    assertGreaterEqual(getIn(fx.read("manifest.yaml"), "started_at"), target);
    assertTrue(fx.app.calls.length > 0);
  }, 60_000);

  test("test_a_past_time_starts_at_once_and_bad_times_are_exit_2", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--not-before", at(-60)] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const cases: [string, string][] = [["tomorrow", "ISO 8601"], ["2026-11-22T14:05:00", "no UTC offset"],
      [at(30 * 3600), "limit is 24 h"]];
    await subTests((c: [string, string]) => `value=${pyRepr(c[0])}`, cases, async ([value, fragment]) => {
      const [rc2, payload] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl, null, { run_id: "smoke-20260101T000001Z" }),
        { out: fx.outDir("smoke-20260101T000001Z"), extraArgv: ["--not-before", value] });
      assertEqual(rc2, 2);
      assertIn(fragment, getIn(payload, "error"));
      assertFalse(existsSync(fx.outDir("smoke-20260101T000001Z")));
    });
  });

  test("test_a_dry_run_reports_the_wait_without_waiting", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const started = monotonic();
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run", "--not-before", at(600)] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertLess(monotonic() - started, 30);
    assertGreater(getIn(payload, "start_wait_s"), 500);
    assertTrue((getIn(payload, "not_before") as string).endsWith("Z"));
  });
});

describe("TestDryRunLogin", () => {
  // #168 item 3: a dry run sends nothing, so an unset login env var is reported, not exit 3 -- and a real run still
  // refuses at pre-flight.
  const fx = runnerFixture();

  const bearerPlan = (): Plan => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "auth", { type: "bearer", token_env: "APP_TOKEN" });
    return plan;
  };

  test("test_a_priced_dry_run_needs_no_token_and_says_it_is_unset", async () => {
    const cost = join(fx.tmp, "cost.json");
    writeFileSync(cost, dumps(pd({ run: { run_id: "r" },
      cost: { status: "unpriced", reason: "no price table", models: {} } })));
    const plan = bearerPlan();
    let [rc, payload, proc] = await fx.invoke(plan, { env: { APP_TOKEN: null },
      extraArgv: ["--dry-run", "--cost-from", cost] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(payload, "unresolved_login", "env"), ["APP_TOKEN"]);
    assertIn("exit 3", getIn(payload, "unresolved_login", "note"));
    assertIn("estimate", payload);
    assertEqual(fx.app.calls, []);
    assertFalse(existsSync(fx.outDir()));
    // The real run is refused exactly as before, naming the same var.
    [rc, payload, proc] = await fx.invoke(plan, { env: { APP_TOKEN: null } });
    assertEqual(rc, 3);
    assertEqual(getIn(payload, "missing_env"), ["APP_TOKEN"]);
    assertEqual(fx.app.calls, []);
  });

  test("test_a_header_ref_and_a_cookie_are_login_too", async () => {
    // make_adapter's auth.headers carry ${EVAL_USER_ID}.
    let [rc, payload, proc] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl),
      { env: { EVAL_USER_ID: null }, extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(payload, "unresolved_login", "env"), ["EVAL_USER_ID"]);
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "auth", { type: "cookie", cookie_env: "APP_COOKIE" });
    setIn(plan, "adapter", "invocation", "headers", { "X-Tenant": "${TENANT}" });
    [rc, payload, proc] = await fx.invoke(plan, { env: { APP_COOKIE: null, TENANT: null }, extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(payload, "unresolved_login", "env"), ["APP_COOKIE", "TENANT"]);
    [rc, payload] = await fx.invoke(plan, { env: { APP_COOKIE: null, TENANT: null } });
    assertEqual(rc, 3);
    assertEqual(getIn(payload, "missing_env"), ["APP_COOKIE", "TENANT"]);
  });

  test("test_a_ref_the_body_or_url_needs_still_fails_the_dry_run", async () => {
    let plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "request_body",
      '{"message": "<user turn>", "tenant": "${TENANT}", "user": "${EVAL_USER_ID}"}');
    // TENANT only in the body; EVAL_USER_ID in the body AND a header.
    await subTests((u: string) => `unset=${pyRepr(u)}`, ["TENANT", "EVAL_USER_ID"], async (unset) => {
      const [rc, payload] = await fx.invoke(plan, { env: { TENANT: "t", [unset]: null }, extraArgv: ["--dry-run"] });
      assertEqual(rc, 3);
      assertEqual(getIn(payload, "missing_env"), [unset]);
    });
    plan = makePlan(fx.state, "${APP_URL}");
    const [rc, payload] = await fx.invoke(plan, { env: { APP_URL: null }, extraArgv: ["--dry-run"] });
    assertEqual(rc, 3);
    assertEqual(getIn(payload, "missing_env"), ["APP_URL"]);
  });

  test("test_with_the_token_and_a_body_ref_unset_the_body_ref_fails", async () => {
    const plan = bearerPlan();
    setIn(plan, "adapter", "invocation", "request_body", '{"message": "<user turn>", "tenant": "${TENANT}"}');
    let [rc, payload] = await fx.invoke(plan, { env: { APP_TOKEN: null, TENANT: null }, extraArgv: ["--dry-run"] });
    assertEqual(rc, 3);
    assertEqual(getIn(payload, "missing_env"), ["TENANT"]);
    [rc, payload] = await fx.invoke(plan, { env: { APP_TOKEN: null, TENANT: null } });
    assertEqual(getIn(payload, "missing_env"), ["APP_TOKEN", "TENANT"]);
  });

  test("test_nothing_unset_says_nothing", async () => {
    const [rc, payload, proc] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl), { extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertNotIn("unresolved_login", payload);
  });
});

describe("TestEarliestStart", () => {
  // #168 item 2: pacing is per process, so a dry run names the earliest --not-before that clears the last window of
  // a run evalup recorded beside --out -- and says nothing it cannot know.
  const fx = runnerFixture();
  const BUDGET = { requests: 5, window_s: 600 };

  /** A run beside --out whose run.log holds (event, ts) rows. */
  const prior = (runId: string, ...events: [string, number][]): void => {
    const runDir = join(fx.state, "reports", runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "run.log"),
      events.map(([event, ts]) => dumps(pd({ ts: stamp(ts), event })) + "\n").join(""));
  };

  const dryRun = async (opts: { budget?: unknown; extra?: string[] } = {}): Promise<JsonValue> => {
    const budget = "budget" in opts ? opts.budget : BUDGET;
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { run_id: "smoke-20261129T000001Z" });
    if (budget) setIn(plan, "adapter", "invocation", "rate_limit", budget);
    const [rc, payload, proc] = await fx.invoke(plan, { out: fx.outDir("smoke-20261129T000001Z"),
      extraArgv: ["--dry-run", ...(opts.extra ?? [])] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    return payload;
  };

  test("test_nothing_is_said_without_a_budget_or_a_recent_call", async () => {
    const done = nowS() - 60_000;
    prior("smoke-a", ["preflight", done], ["finalize", done]);
    assertNotIn("earliest_start", await dryRun({ budget: null }));
    // min_interval_s alone is the gap: 30 s, long past.
    assertNotIn("earliest_start", await dryRun({ budget: { min_interval_s: 30 } }));
    // A log naming neither event is not a run evalup recorded.
    mkdirSync(join(fx.state, "reports", "other"));
    writeFileSync(join(fx.state, "reports", "other", "run.log"), "not json\n");
    const old = nowS() - 700_000;
    rmSync(join(fx.state, "reports", "smoke-a"), { recursive: true });
    prior("smoke-a", ["preflight", old], ["finalize", old]);
    assertNotIn("earliest_start", await dryRun());
  });

  test("test_the_gap_is_the_larger_of_window_and_interval", async () => {
    const done = nowS() - 60_000;
    prior("smoke-a", ["preflight", done], ["finalize", done]);
    const cases: [unknown, number][] = [[{ min_interval_s: 120 }, 120],
      [{ requests: 5, window_s: 90, min_interval_s: 120 }, 120]];
    await subTests((c: [unknown, number]) => `budget=${dumps(pd(c[0]))}`, cases, async ([budget, gap]) => {
      const start = getIn(await dryRun({ budget }), "earliest_start");
      assertEqual(getIn(start, "gap_s"), gap);
      assertEqual(getIn(start, "not_before"), stamp(done + (gap + 1) * 1000));
    });
  });

  test("test_an_unfinished_run_names_no_time", async () => {
    const done = nowS() - 3_000_000;
    // Finished once, then resumed and not finished again: killed or still running, and its last call's end is on no
    // record.
    prior("smoke-a", ["preflight", done], ["finalize", done], ["preflight", done]);
    const start = getIn(await dryRun(), "earliest_start");
    assertIsNone(getIn(start, "not_before"));
    assertEqual(getIn(start, "unfinished"), ["smoke-a"]);
    assertIn("wait-run", getIn(start, "note"));
  });

  test("test_a_given_not_before_is_checked_against_it", async () => {
    const done = nowS() - 60_000;
    prior("smoke-a", ["preflight", done], ["finalize", done]);
    const late = stamp(done + 700_000);
    const early = stamp(done + 300_000);
    assertTrue(getIn(await dryRun({ extra: ["--not-before", late] }), "earliest_start", "covered_by_not_before"));
    assertFalse(getIn(await dryRun({ extra: ["--not-before", early] }), "earliest_start", "covered_by_not_before"));
  });

  test("test_a_real_run_then_a_dry_run_for_the_next", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "rate_limit", BUDGET);
    const before = nowS();
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const start = getIn(await dryRun(), "earliest_start");
    assertEqual(getIn(start, "after"), RUN_ID);
    assertGreaterEqual(getIn(start, "not_before"), stamp(before + 600_000));
    assertLessEqual(getIn(start, "not_before"), stamp(nowS() + 602_000));
  });
});

const TRAJ = dumps(pd({ trajectory: { llm_calls: [] } }));

describe("TestDryRunEstimate", () => {
  // #105: the per-message guess was about 2x low on a caching agent. The estimate's dollars now come only from a
  // priced run's measured dollars per message; with none, messages only, the models named, no rate.
  const fx = runnerFixture();

  const pricedRun = (usd: number | ReturnType<typeof float>, opts: { status?: string; traced?: string[];
    conversation?: [string, number] | null; models?: string[]; k?: number | null; allRepeats?: PyDict<unknown> | null } = {}):
    string => {
    const status = opts.status ?? "priced";
    const traced = opts.traced ?? ["c-a", "c-b"];
    const models = opts.models ?? ["claude-sonnet-5-5"];
    const runId = "regression-20261101T000000Z";
    const runDir = join(fx.state, "reports", runId);
    const rows: unknown[] = [];
    for (const caseId of ["c-a", "c-b", "c-c"]) {
      mkdirSync(join(runDir, "cases", caseId), { recursive: true });
      rows.push(pd({ case_id: caseId }));
      // c-c's file is one score_cost would not price (no `trajectory` object), so it must not join the denominator.
      writeFileSync(join(runDir, "cases", caseId, "trajectory.json"), traced.includes(caseId) ? TRAJ : "{}");
    }
    if (opts.conversation) {
      const [caseId, turns] = opts.conversation;
      rows.push(pd({ case_id: caseId, multi_turn: true, turns_sent: turns }));
      for (let t = 1; t <= turns; t++) {
        const turn = join(runDir, "cases", caseId, "turns", String(t));
        mkdirSync(turn, { recursive: true });
        writeFileSync(join(turn, "trajectory.json"), TRAJ);
      }
    }
    writeFileSync(join(runDir, "results.json"), dumps(pd({ run_id: runId, cases: rows })));
    const modelsD = new PyDict<unknown>();
    for (const m of models) modelsD.set(m, pd({ calls: 9 }));
    const cost = pd({ status, cache_accounting: "none", models: modelsD });
    if (status === "priced") {
      cost.set("usd", usd);
      cost.set("price_table", pd({ as_of: "2026-11-01" }));
    } else cost.set("reason", "no price table declared");
    if (opts.allRepeats !== undefined && opts.allRepeats !== null) cost.set("all_repeats", opts.allRepeats);
    const meta = pd({ run_id: runId });
    if (opts.k !== undefined && opts.k !== null) meta.set("k", opts.k);
    const path = join(fx.tmp, "cost.json");
    writeFileSync(path, dumps(pd({ run: meta, cost })));
    return path;
  };

  test("test_a_k1_rate_for_a_k3_plan_says_it_overstates_a_cached_app", async () => {
    // #129: $0.93 estimated, $0.56 spent -- the k=1 run's messages were all cache writes. The rate stands; the note
    // says which way it errs.
    const cost = pricedRun(0.9, { k: 1 });
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001")]);
    plan.set("k", 3);
    let [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run", "--cost-from", cost] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const est = getIn(payload, "estimate");
    assertEqual([getIn(est, "source_k"), getIn(est, "k"), getIn(est, "rate_basis")], [1, 3, "representative"]);
    assertAlmostEqual(getIn(est, "usd_per_message"), 0.45);
    assertIn("ran at k = 1 and this plan at k = 3", getIn(est, "note"));
    assertIn("overstates a k > 1 run", getIn(est, "note"));
    // The same k needs no caveat.
    plan.set("k", 1);
    [rc, payload] = await fx.invoke(plan, { extraArgv: ["--dry-run", "--cost-from", cost] });
    assertNotIn("overstates", getIn(payload, "estimate", "note"));
  });

  test("test_a_k3_run_priced_over_every_repeat_gives_that_rate", async () => {
    // cost.usd 0.90 is one repeat of 2 traced cases; all_repeats says the run spent 1.20 over its 6 messages: $0.20
    // a message.
    const every = pd({ status: "priced", usd: 1.2, messages_with_usage: 6 });
    let cost = pricedRun(0.9, { k: 3, allRepeats: every });
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    plan.set("k", 3);
    let [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run", "--cost-from", cost] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    let est = getIn(payload, "estimate");
    assertEqual([getIn(est, "rate_basis"), getIn(est, "source_messages")], ["all_repeats", 6]);
    assertAlmostEqual(getIn(est, "usd_per_message"), 0.2);
    assertAlmostEqual(getIn(est, "usd"), 1.2);
    assertIn("over every repeat", getIn(est, "note"));
    assertNotIn("overstates", getIn(est, "note"));
    // An all-repeats block with no dollars falls back to the representative rate, and says it is one repeat's.
    every.set("status", "unpriced");
    cost = pricedRun(0.9, { k: 3, allRepeats: every });
    [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run", "--cost-from", cost] });
    est = getIn(payload, "estimate");
    assertEqual(getIn(est, "rate_basis"), "representative");
    assertAlmostEqual(getIn(est, "usd_per_message"), 0.45);
    assertIn("representative repeat's", getIn(est, "note"));
  });

  test("test_a_priced_probe_gives_a_first_estimate", async () => {
    // #167: score_cost --probe's output, before any run was priced: its dollars over the requests that reported
    // usage, said as a cold-cache upper bound.
    const path = join(fx.tmp, "probe-cost.json");
    writeFileSync(path, dumps(pd({
      run: { run_id: null, k: 1, source: "probe" },
      cost: { status: "priced", usd: 0.1, cache_accounting: "priced", models: {},
        price_table: { as_of: "2026-11-01" }, probe: { requests: 2, messages_with_usage: 2 } },
    })));
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    plan.set("k", 3);
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run", "--cost-from", path] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const est = getIn(payload, "estimate");
    assertEqual([getIn(est, "rate_basis"), getIn(est, "from_run")], ["probe", "the probe"]);
    assertAlmostEqual(getIn(est, "usd_per_message"), 0.05);
    assertAlmostEqual(getIn(est, "usd"), 0.3);
    assertIn("upper bound", getIn(est, "note"));
  });

  test("test_no_priced_run_estimates_messages_and_names_the_model", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    setIn(plan, "manifest_extra", "app", { model: { agent: "claude-x" } });
    let [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const est = getIn(payload, "estimate");
    assertEqual([getIn(est, "messages"), getIn(est, "usd"), getIn(est, "usd_per_message")], [2, null, null]);
    assertEqual(getIn(est, "models"), ["claude-x"]);
    assertIn("ask the user for their prices", getIn(est, "note"));
    // An unpriced cost file is no better: still no dollars.
    [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run", "--cost-from",
      pricedRun(0, { status: "unpriced" })] });
    assertEqual(rc, 0);
    assertIsNone(getIn(payload, "estimate", "usd"));
    assertEqual(getIn(payload, "estimate", "models"), ["claude-sonnet-5-5"]);
  });

  test("test_a_priced_run_gives_its_measured_dollars_per_message", async () => {
    // $0.90 over 2 traced single-turn cases + a 4-turn conversation = 6 messages, so $0.15 a message; c-c's trace is
    // unusable and is not divided by. This plan: 2 cases x k=2 = 4 messages, max x2.
    const cost = pricedRun(0.9, { conversation: ["c-conv", 4] });
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    plan.set("k", 2);
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run", "--cost-from", cost] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const est = getIn(payload, "estimate");
    assertEqual(getIn(est, "source_messages"), 6);
    assertAlmostEqual(getIn(est, "usd_per_message"), 0.15);
    assertAlmostEqual(getIn(est, "usd"), 0.6);
    assertAlmostEqual(getIn(est, "usd_max"), 1.2);
    assertEqual(getIn(est, "from_run"), "regression-20261101T000000Z");
    assertIn("no cache count was split out", getIn(est, "note"));
  });

  test("test_the_cache_caveat_follows_the_cost_files_accounting", async () => {
    // #117's note was written before #118 made cache_accounting three values; a priced split must not be told it
    // was not priced.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001")]);
    const costPath = pricedRun(0.9);
    const expect: [string, string][] = [["priced", "priced at their own rates"], ["unpriced", "full input rate"],
      ["none", "no cache count was split out"]];
    await subTests((c: [string, string]) => `accounting=${pyRepr(c[0])}`, expect, async ([accounting, phrase]) => {
      const doc = loads(readFileSync(costPath, "utf8"));
      setIn(doc, "cost", "cache_accounting", accounting);
      writeFileSync(costPath, dumps(doc));
      const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run", "--cost-from", costPath] });
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      const est = getIn(payload, "estimate");
      assertEqual(getIn(est, "cache_accounting"), accounting);
      assertIn(phrase, getIn(est, "note"));
      if (accounting === "priced") assertNotIn("far off", getIn(est, "note"));
    });
  });

  test("test_an_unnamed_model_keeps_the_declared_one", async () => {
    // A `traces.source: response` run's calls name no model, so score_cost keys them `<model attribute absent>`:
    // nothing a user could price. The declared app.model stays (quickstart e2e).
    const cost = pricedRun(0.9, { models: [tsConst("ABSENT_MODEL_KEY") as string] });
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001")]);
    setIn(plan, "manifest_extra", "app", { model: "gpt-x" });
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run", "--cost-from", cost] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const est = getIn(payload, "estimate");
    assertEqual(getIn(est, "models"), ["gpt-x"]);
    assertIsNotNone(getIn(est, "usd"));
  });

  test("test_cost_from_is_a_dry_run_flag_and_must_be_cost_output", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    let [rc, payload] = await fx.invoke(plan, { extraArgv: ["--cost-from", pricedRun(float(1.0))] });
    assertEqual(rc, 2);
    assertIn("--dry-run flag", getIn(payload, "error"));
    assertFalse(existsSync(fx.outDir()));
    const bogus = join(fx.tmp, "bogus.json");
    writeFileSync(bogus, "{}");
    [rc, payload] = await fx.invoke(plan, { extraArgv: ["--dry-run", "--cost-from", bogus] });
    assertEqual(rc, 2);
    assertIn("not the output of evalup score-cost", getIn(payload, "error"));
  });
});
