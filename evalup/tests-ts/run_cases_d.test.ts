// scripts/run_cases.ts driven as a real subprocess against a fake app (stage 6, lane 1: tests/test_run_cases.py,
// ported into run_cases_b/c/d.test.ts and deleted). This file: §9(c)'s completeness check against the contract
// itself, §5's layer table, scorer errors, run-level routing, the execution and trajectory layers, reliability, the
// baseline comparison, --verify, and the trace waits.
//
// The two tests that matter most are TestCompleteness's pair (the REQUIRED_* tables, asserted against the contract
// file itself rather than restated) and TestVerify's missing-rollups test (the audit finding, as a check anyone can
// re-run).
import { beforeEach, describe, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type JsonValue, PyDict, dumps, float, loads } from "../scripts/_pyjson.ts";
import { namesSealed, sealedIdHash } from "../scripts/_unchanged.ts";
import { Runner, baselinePairing, contentSha256Of, validatePlan } from "../scripts/run_cases.ts";
import { pyRepr } from "../scripts/_pystr.ts";
import {
  contractTreeConditions, execContractBlock, healthOnly, swappable, tsConst,
} from "./fixtures/lane1-run_cases.ts";
import { dget, getIn, setIn } from "./fixtures/lane1-util.ts";
import {
  assertEqual, assertFalse, assertGreaterEqual, assertIn, assertIs, assertLess, assertLessEqual, assertNotEqual, assertNotIn,
  assertTrue, subTests,
} from "./support/assert.ts";
import { ROOT, type RunResult, cli, run } from "./support/proc.ts";
import {
  FakeApp, type FakeReply, RUNNER, RUN_ID, SCRIPTS, makeAdapter, makeCase, makePlan, okResponder, otlp, pd, runnerFixture, span,
  stdoutJson,
} from "./support/runner.ts";

type Plan = PyDict<unknown>;

const isFile = (p: string): boolean => existsSync(p) && statSync(p).isFile();

/** verify(directory): (returncode, the stdout JSON or null, the process). */
async function verify(directory: string): Promise<[number, JsonValue | null, RunResult]> {
  const proc = await run([...cli(RUNNER), "--verify", directory]);
  return [proc.code, stdoutJson(proc.stdout), proc];
}

/** The whole execution block the reliability tests write: one attempt, no abort. */
const ONE_ATTEMPT = (): PyDict<unknown> => pd({ timeout_s: 5, max_attempts: 1, backoff_s: [], infra_rate_abort: float(1),
  insecure_tls: false });

describe("TestCompleteness", () => {
  // §9(c): `status: "ok"` is written ONLY after a check, so "the run finished" and "the run's required outputs exist"
  // are one statement.
  const fx = runnerFixture(healthOnly(okResponder));

  test("test_a_missing_required_artifact_exits_6", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    await fx.invoke(plan);
    // Simulate the shipped run's failure directly: delete a required file and resume, which re-runs finalize over the
    // same tree.
    unlinkSync(join(fx.outDir(), "cases", "c-0002", "answer.txt"));
    unlinkSync(join(fx.outDir(), "cases", "c-0002", "verdict.json"));
    let [rc, payload] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 0, "the re-run case is simply redone");

    unlinkSync(join(fx.outDir(), "cases", "c-0001", "answer.txt"));
    [rc, payload] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 6);
    assertIn("cases/c-0001/answer.txt", getIn(payload, "missing_artifacts"));
    const results = fx.read("results.json");
    assertEqual(getIn(results, "summary", "status"), "incomplete");
    assertEqual(getIn(results, "exit_code"), 6);
    assertIn("cases/c-0001/answer.txt", getIn(results, "summary", "missing_artifacts"));
  });

  test("test_required_tables_match_the_contract", async () => {
    // §9(b): the declared table is the one the CONTRACT declares. Not a restatement of the constants -- the contract
    // file is executed and parsed, so a table edited in one place and not the other fails here. This is the check
    // that keeps §6's tree, §9(b)'s table and the module's constants from becoming three answers to one question.
    const declared = await execContractBlock("**(b) A declared required-artifact table.**");
    assertEqual(tsConst("REQUIRED_ALWAYS"), getIn(declared, "REQUIRED_ALWAYS"));
    assertEqual(tsConst("REQUIRED_PER_CASE"), getIn(declared, "REQUIRED_PER_CASE"));
    assertEqual(tsConst("REQUIRED_IF"), getIn(declared, "REQUIRED_IF"));
    // report.md is deliberately NOT required: the skill writes it (§13), and a required file the runner does not
    // produce would fail every run.
    assertNotIn("report.md", tsConst("REQUIRED_ALWAYS"));
    assertNotIn("report.md", tsConst("REQUIRED_IF"));
  });

  test("test_required_if_matches_the_output_tree", () => {
    // §6: every conditional file in the tree is in REQUIRED_IF, with the SAME condition string. A file added to the
    // tree without a check -- the exact way the shipped run lost verdicts.jsonl -- fails here.
    const tree = contractTreeConditions();
    // reports/.gitignore is the one conditional file OUTSIDE the run dir, so it is not part of the tree the
    // completeness check walks.
    tree.delete(".gitignore");
    assertEqual(tree, tsConst("REQUIRED_IF"));
  });
});

describe("TestLayerTable", () => {
  // §5's three-way distinction, which is the load-bearing part. n/a (not applicable) vs unscorable (applicable but
  // disabled, blocked_by copied from the matrix) vs unscored (enabled but its input could not be produced). None of
  // the three is ever pass and none is ever fail: the shipped run's `trajectory: unscorable` rows are honest, a
  // `pass` there would have been a lie, and in the authz row a dangerous one.
  const sw = swappable(healthOnly(okResponder));
  const fx = runnerFixture(sw.responder);

  const layersOf = async (c: Plan, planKw: Record<string, unknown> = {}): Promise<JsonValue> => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [c], planKw);
    const [rc, , proc] = await fx.invoke(plan);
    assertIn(rc, [0, 7], proc.stdout + proc.stderr);
    return getIn(fx.read("cases", c.get("id") as string, "verdict.json"), "layers");
  };

  test("test_not_applicable_is_na", async () => {
    const layers = await layersOf(makeCase("c-0001"));
    for (const name of ["routing", "trajectory", "tool_selection", "execution", "authz", "rules", "state", "judged",
      "loops"]) {
      assertEqual(getIn(layers, name), { layer: name, verdict: "n/a" }, name);
    }
  });

  test("test_applicable_but_disabled_is_unscorable_with_the_matrix_reason", async () => {
    const c = makeCase("c-0001");
    setIn(c, "expect", "tools", { subset: ["list_invoices"] });
    const layers = await layersOf(c);
    assertEqual(getIn(layers, "trajectory"), {
      layer: "trajectory", verdict: "unscorable",
      // COPIED from the capability matrix, not composed by the runner: `unscorable` means somebody decided this layer
      // is off and said why.
      blocked_by: "no trace-id correlation",
    });
  });

  test("test_answer_quality_switches_off_the_three_rows_it_names", async () => {
    // The matrix says `answer_quality`; §5's table scores it as `answer`, `rules` and `judged`. Each row used to be
    // looked up under its own name, so the documented key disabled nothing: `make_plan --layer routing` wrote
    // `answer_quality: {enabled: false}` and the answer layer went on deciding cases the linter had already called
    // ungraded.
    const c = makeCase("c-0001");
    setIn(c, "expect", "answer", "rules", ["cites the invoice id"]);
    setIn(c, "expect", "answer", "rubric", "r-helpfulness");
    const layers = await layersOf(c, { capability_matrix: {
      answer_quality: { enabled: false, blocked_by: "--layer routing" } } });
    for (const name of ["answer", "rules", "judged"]) {
      assertEqual(getIn(layers, name), { layer: name, verdict: "unscorable", blocked_by: "--layer routing" }, name);
    }
    // ...and the liveness row that is left does not carry the case.
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "layers", "http", "verdict"), "pass");
    assertEqual(getIn(verdict, "verdict"), "unscored");
  });

  test("test_http_has_no_matrix_key", async () => {
    // Every case gets `http` and a collected trace triggers `loops`; neither is a capability a profile declares, so
    // an entry under either name switches nothing off -- and every other row names its key. (TestTrajectoryLayers has
    // the `loops` half: it needs a trace.)
    const keys = tsConst("MATRIX_KEY_OF_LAYER") as PyDict;
    assertEqual(new Set(keys.keys()), new Set(tsConst("LAYER_ORDER") as string[]));
    assertEqual(new Set([...keys].filter(([, key]) => key === null).map(([name]) => name)), new Set(["http", "loops"]));
    const layers = await layersOf(makeCase("c-0001"), { capability_matrix: {
      http: { enabled: false, blocked_by: "nobody can say this" } } });
    assertEqual(getIn(layers, "http", "verdict"), "pass");
  });

  test("test_applicable_and_enabled_but_no_input_is_unscored", async () => {
    const c = makeCase("c-0001");
    setIn(c, "expect", "authz", { forbidden_tools: ["delete_user"] });
    const layers = await layersOf(c);
    assertEqual(getIn(layers, "authz", "verdict"), "unscored");
    assertIn("traces.source: view-only", getIn(layers, "authz", "reason"));
    // And never `pass`: an authz layer that reported pass without reading a trajectory is the dangerous one.
    assertNotEqual(getIn(layers, "authz", "verdict"), "pass");
  });

  test("test_a_vacuous_case_is_not_a_pass", async () => {
    // §10 rule 6, caught at run time as well as at authoring time. This test used to assert the opposite -- that the
    // case below PASSES on its `http` row alone -- which is the defect Step 10 found rather than a rule anyone chose.
    // `expect.state` is RESERVED (no scorer compares environment snapshots), so this case measured nothing about the
    // app's behaviour, and a status code is a liveness check: validate_cases already refuses to count `expect.http`
    // toward gradedness. Counting it one level up, in the rollup, is what turned every unscorable real layer into a
    // pass -- a trace-less `expect.tools` case included.
    const c = makeCase("c-0001", { expect: { state: { unchanged: true } } });
    const plan = makePlan(fx.state, fx.app.baseUrl, [c]);
    await fx.invoke(plan);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "layers", "state", "verdict"), "unscored");
    assertIn("RESERVED", getIn(verdict, "layers", "state", "reason"));
    // The app answered, and that is recorded honestly...
    assertEqual(getIn(verdict, "layers", "http", "verdict"), "pass");
    // ...but it does not carry the case: nothing behavioural was scored.
    assertEqual(getIn(verdict, "verdict"), "unscored");
  });

  test("test_http_only_case_still_passes_on_liveness", async () => {
    // The other side of the same rule. When `http` is the ONLY applicable layer the liveness check IS the whole
    // claim, so it still rolls up to `pass` -- excluding http from rule 5 must not turn a deliberate responds-always
    // case into an unscored one.
    const c = makeCase("c-0001", { expect: { http: { status: 200 } } });
    const plan = makePlan(fx.state, fx.app.baseUrl, [c]);
    await fx.invoke(plan);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "layers", "http", "verdict"), "pass");
    assertEqual(getIn(verdict, "verdict"), "pass");
    assertEqual(new Set([...(getIn(verdict, "layers") as PyDict)]
      .filter(([, layer]) => getIn(layer, "verdict") === "pass").map(([name]) => name)), new Set(["http"]));
  });

  test("test_the_judged_row_says_why_it_is_unjudged", async () => {
    const c = makeCase("c-0001");
    setIn(c, "expect", "answer", "rubric", "r-helpfulness");
    const layers = await layersOf(c);
    assertEqual(getIn(layers, "judged", "verdict"), "unjudged (mode: smoke)");
  });

  test("test_business_rules_are_the_skills_job", async () => {
    const c = makeCase("c-0001");
    setIn(c, "expect", "answer", "rules", ["cites the invoice id"]);
    const layers = await layersOf(c);
    assertEqual(getIn(layers, "rules", "verdict"), "unscored");
    assertIn("evaluated by the skill", getIn(layers, "rules", "reason"));
  });

  test("test_a_missing_answer_field_is_unscored_not_a_content_failure", async () => {
    // The response carried nothing at the declared <answer> path. Scoring the empty string against must_contain would
    // report a CONTENT failure for what is an extraction gap -- a failure the app never had.
    sw.set(() => [200, pd({ reply: "ok" }), {}]);
    const c = makeCase("c-0001");
    const layers = await layersOf(c);
    assertEqual(getIn(layers, "answer", "verdict"), "unscored");
    assertIn("<answer>", getIn(layers, "answer", "reason"));
  });
});

describe("TestScorerErrors", () => {
  // §5.1: rc 2 is read off STDOUT, the run continues, and it exits 7.
  const fx = runnerFixture(healthOnly(okResponder));

  test("test_a_malformed_expect_is_an_error_layer_not_a_failure", async () => {
    // score_answer exits 2 on a non-list must_contain. One malformed expect block must not throw away the other
    // case's spend...
    const bad = makeCase("c-0001");
    setIn(bad, "expect", "answer", { must_contain: "ok" });
    const plan = makePlan(fx.state, fx.app.baseUrl, [bad, makeCase("c-0002")]);
    const [rc, payload, proc] = await fx.invoke(plan);
    // ...but the run's numbers are not quotable, so exit 7.
    assertEqual(rc, 7, proc.stdout + proc.stderr);
    assertIn("not quotable", getIn(payload, "error"));

    const layer = getIn(fx.read("cases", "c-0001", "verdict.json"), "layers", "answer");
    assertEqual(getIn(layer, "verdict"), "error");
    assertEqual(getIn(layer, "scorer"), "score_answer.py");
    // Round 3 (F-311): run.log names the file that ran; the verdict row above keeps the recorded name.
    const logged = readFileSync(join(fx.outDir(), "run.log"), "utf8");
    assertIn('"scorer": "score_answer.ts"', logged);
    assertFalse(logged.includes('"scorer": "score_answer.py"'));
    // The scorers put errors on STDOUT (_common.die); a runner reading stderr here would record an empty string and
    // report nothing.
    assertTrue(getIn(layer, "error"));
    // The scorer error outranks the sibling http `pass`: a case with a broken scorer has a number nobody should
    // quote.
    assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "verdict"), "unscored");
    assertEqual(getIn(fx.read("cases", "c-0002", "verdict.json"), "verdict"), "pass");
    const summary = getIn(fx.read("results.json"), "summary");
    assertEqual(getIn(summary, "scorer_errors"), 1);
    // §11 row 7: the ARTIFACTS are complete, so the status stays "ok".
    assertEqual(getIn(summary, "status"), "ok");
    assertEqual(getIn(summary, "missing_artifacts"), []);
  });

  test("test_a_scorer_timeout_is_recorded_as_an_error", async () => {
    // The answer scorer is a stand-in that outlasts the limit: the real one, under a 1 ms limit, was once reported as
    // finished on macOS CI. It ends by itself after 20 s, inside the test's 30 s, so a limit that did not fire fails
    // the assertions below and leaves no process behind.
    // It sits in a copy of the plugin, run from there: a plan may name only its runner's own scripts.
    const root = join(fx.tmp, "slow");
    mkdirSync(root);
    for (const part of [".claude-plugin", "bunfig.toml", "scripts"]) cpSync(join(ROOT, part), join(root, part), { recursive: true });
    const scripts = join(root, "scripts");
    writeFileSync(join(scripts, "score_answer.ts"),
      'setTimeout(() => console.log(\'{"layer": "answer", "verdict": "pass"}\'), 20_000);\n');
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "paths", "scripts_dir", scripts);
    plan.set("scoring", pd({ scorer_timeout_s: 0.5 }));
    const planPath = join(fx.tmp, "plan.json");
    writeFileSync(planPath, dumps(plan));
    const proc = await run([...cli(join(scripts, "run_cases.ts")), "--plan", planPath, "--out", fx.outDir()],
      { env: { EVAL_USER_ID: "1" } });
    assertEqual(proc.code, 7, proc.stdout + proc.stderr);
    const layer = getIn(fx.read("cases", "c-0001", "verdict.json"), "layers", "answer");
    assertEqual(getIn(layer, "verdict"), "error");
    assertEqual(getIn(layer, "error"), "scorer timed out after 0.5s");
  });
});

/** routing_responder: a trace-less app whose only routing observable is its status code -- the field test's shape
 * exactly. */
function routingResponder(_path: string, body: JsonValue): FakeReply {
  if (String(dget(body, "message") || "").includes("refund")) return [400, pd({ message: "out of scope" }), {}];
  return [200, pd({ message: "ok", route: "units" }), {}];
}

/** A route_from_status block: keys are status codes, so a PyDict keeps them in the order written. */
const statusRoutes = (...pairs: [string, string][]): PyDict<string> => new PyDict(pairs);

describe("TestRoutingRunLevel", () => {
  // §5.2. score_routing scores ALL cases at once, so it runs once.
  const fx = runnerFixture(healthOnly(routingResponder));

  const routingPlan = (cases: Plan[], invocation: Record<string, unknown> = {}): Plan => {
    const plan = makePlan(fx.state, fx.app.baseUrl, cases);
    for (const [k, v] of Object.entries(invocation)) setIn(plan, "adapter", "invocation", k, v);
    return plan;
  };

  test("test_route_from_status_is_declared_per_app_not_inferred", async () => {
    // Decision D2. The shipped run inferred routes from status by hand (200=answered, 400=none) -- defensible for
    // that app, and exactly the judgement a runner must not make silently across every app.
    const cases = [
      makeCase("c-units", { input: { messages: [{ role: "user", content: "how many?" }] },
        expect: { http: { status: 200 }, route: "units" } }),
      makeCase("c-oos", { input: { messages: [{ role: "user", content: "a refund?" }] },
        expect: { http: { status: 400 }, route: "__oos__" } }),
    ];
    const plan = routingPlan(cases, { route_from_status: statusRoutes(["200", "units"], ["400", "__oos__"]) });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    for (const caseId of ["c-units", "c-oos"]) {
      const layer = getIn(fx.read("cases", caseId, "verdict.json"), "layers", "routing");
      assertEqual(getIn(layer, "verdict"), "pass");
      // So no reader mistakes it for a trace-derived route.
      assertEqual(getIn(layer, "observed_from"), "status");
    }

    const rows = fx.jsonl("routing_results.jsonl");
    assertEqual(new Set(rows.map((r) => getIn(r, "case_id"))), new Set(["c-units", "c-oos"]));
    const report = fx.read("routing_report.json");
    assertEqual(getIn(report, "layer"), "routing");
    assertEqual(getIn(report, "accuracy"), 1.0);
    assertEqual(getIn(report, "n"), 2);
  });

  test("test_a_canary_stays_out_of_the_routing_report", async () => {
    // F-161 (user test round 2): routing_report.json counted the two canaries that results.json leaves out, so one
    // run had a routing `n` of 4 beside a `summary.n` of 2. A canary measures the harness; it enters no denominator
    // (§9).
    const cases = [
      makeCase("c-units", { expect: { http: { status: 200 }, route: "units" } }),
      makeCase("c-canary", { split: ["smoke", "canary"], input: { messages: [{ role: "user", content: "canary?" }] },
        expect: { http: { status: 200 }, route: "units" } }),
    ];
    const plan = routingPlan(cases, { route_from_status: statusRoutes(["200", "units"]) });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    // The canary's own layer still scores; it is only kept out of the run-level report.
    assertEqual(getIn(fx.read("cases", "c-canary", "verdict.json"), "layers", "routing", "verdict"), "pass");
    const rows = fx.jsonl("routing_results.jsonl");
    assertEqual(rows.map((r) => getIn(r, "case_id")), ["c-units"]);
    assertEqual(getIn(fx.read("routing_report.json"), "n"), 1);
  });

  test("test_a_run_whose_only_routed_case_is_a_canary_is_complete", async () => {
    // Review of the F-161 fix: with canary rows kept out, a run whose only routing-scorable case is a canary writes no
    // routing file -- and the completeness check must not then call the run incomplete.
    const cases = [
      makeCase("c-plain"),
      makeCase("c-canary", { split: ["smoke", "canary"], input: { messages: [{ role: "user", content: "canary?" }] },
        expect: { http: { status: 200 }, route: "units" } }),
    ];
    const plan = routingPlan(cases, { route_from_status: statusRoutes(["200", "units"]) });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertFalse(existsSync(join(fx.outDir(), "routing_results.jsonl")));
    const [vrc, , vproc] = await verify(fx.outDir());
    assertEqual(vrc, 0, vproc.stdout);
  });

  test("test_without_the_block_routing_is_unscored_and_excluded", async () => {
    // Refusing to infer is the point: the runner never invents a route.
    const cases = [makeCase("c-units", { expect: { http: { status: 200 }, route: "units" } })];
    const [rc, , proc] = await fx.invoke(routingPlan(cases));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layer = getIn(fx.read("cases", "c-units", "verdict.json"), "layers", "routing");
    assertEqual(getIn(layer, "verdict"), "unscored");
    assertIn("route_from_status", getIn(layer, "reason"));
    // Excluded from the run-level file, which therefore is not written.
    assertFalse(existsSync(join(fx.outDir(), "routing_results.jsonl")));
    assertFalse(existsSync(join(fx.outDir(), "routing_report.json")));
  });

  test("test_a_declared_response_field_wins", async () => {
    const cases = [makeCase("c-units", { expect: { http: { status: 200 }, route: "units" } })];
    const plan = routingPlan(cases, { route_from_response: "route" });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layer = getIn(fx.read("cases", "c-units", "verdict.json"), "layers", "routing");
    assertEqual([getIn(layer, "verdict"), getIn(layer, "observed_from")], ["pass", "response"]);
  });

  test("test_oos_route_is_pre_checked_not_discovered_from_exit_2", async () => {
    // Step 3 made score_routing exit 2 when --oos-route names a label the data does not carry. A run that simply
    // selected no OOS case is not an error, so the runner performs the check itself.
    const cases = [makeCase("c-units", { expect: { http: { status: 200 }, route: "units" } })];
    const plan = routingPlan(cases, { route_from_status: statusRoutes(["200", "units"]) });
    plan.set("scoring", pd({ oos_route: "none" }));
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(fx.read("results.json"), "summary", "scorer_errors"), 0);
    assertNotIn("oos", fx.read("routing_report.json"));
  });

  test("test_oos_route_is_passed_when_the_data_carries_it", async () => {
    const cases = [
      makeCase("c-units", { expect: { http: { status: 200 }, route: "units" } }),
      makeCase("c-oos", { input: { messages: [{ role: "user", content: "a refund?" }] },
        expect: { http: { status: 400 }, route: "no-route" } }),
    ];
    const plan = routingPlan(cases, { route_from_status: statusRoutes(["200", "units"], ["400", "no-route"]) });
    plan.set("scoring", pd({ oos_route: "no-route" }));
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const report = fx.read("routing_report.json");
    assertIn("oos", dumps(report));
  });

  test("test_clarify_ok_without_a_way_to_observe_it_is_unscored", async () => {
    // `clarified: false` would be a CLAIM, not an observation -- and on a case whose whole point is that clarifying
    // is acceptable, the claim decides the verdict.
    const cases = [makeCase("c-amb", { expect: { http: { status: 200 }, route: "units", clarify_ok: true } })];
    const plan = routingPlan(cases, { route_from_status: statusRoutes(["200", "billing"]) });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layer = getIn(fx.read("cases", "c-amb", "verdict.json"), "layers", "routing");
    assertEqual(getIn(layer, "verdict"), "unscored");
    assertIn("clarify_from_response", getIn(layer, "reason"));
  });

  test("test_routing_survives_a_resume", async () => {
    // §9(a): the rows are read back off the case dirs, like everything else -- so a resumed run's routing report is
    // not half a report.
    const cases = [1, 2, 3].map((n) => makeCase(`c-${n}`, { expect: { http: { status: 200 }, route: "units" } }));
    const plan = routingPlan(cases, { route_from_status: statusRoutes(["200", "units"]) });
    await fx.invoke(plan);
    rmSync(join(fx.outDir(), "cases", "c-3"), { recursive: true });
    unlinkSync(join(fx.outDir(), "routing_results.jsonl"));
    unlinkSync(join(fx.outDir(), "routing_report.json"));
    const [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(fx.jsonl("routing_results.jsonl").length, 3);
  });
});

describe("TestExecutionLayer", () => {
  // §5.3. `actual` is EXTRACTED, never computed, and never guessed.
  const sw = swappable(healthOnly(() => [200, pd({ message: "there are 7", data: { count: 7 } }), {}]));
  const fx = runnerFixture(sw.responder);

  const executionCase = (): Plan => makeCase("c-0001", { expect: { http: { status: 200 }, result: { scalar: 7 } } });

  test("test_a_declared_response_field_is_extracted", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [executionCase()]);
    setIn(plan, "adapter", "invocation", "result_from_response", "data.count");
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(fx.read("cases", "c-0001", "actual.json"), { scalar: 7 });
    assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "layers", "execution", "verdict"), "pass");
  });

  test("test_a_declared_prose_pattern_is_the_weakest_source", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [executionCase()]);
    setIn(plan, "adapter", "invocation", "result_pattern", String.raw`there are (\d+)`);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(fx.read("cases", "c-0001", "actual.json"), { scalar: "7" });
  });

  test("test_a_disabled_layer_still_leaves_the_file_the_check_requires", async () => {
    // §9(b) requires actual.json of every sent case carrying expect.result. It was written only for a LIVE layer, so a
    // plan with `execution` disabled -- every `make_plan --layer X` plan -- exited 6 over a file nothing wrote.
    // Extracting is not scoring.
    const plan = makePlan(fx.state, fx.app.baseUrl, [executionCase()]);
    setIn(plan, "adapter", "invocation", "result_from_response", "data.count");
    setIn(plan, "capability_matrix", "execution", { enabled: false, blocked_by: "--layer routing" });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(fx.read("cases", "c-0001", "actual.json"), { scalar: 7 });
    assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "layers", "execution"),
      { layer: "execution", verdict: "unscorable", blocked_by: "--layer routing" });
  });

  test("test_an_unanswered_case_still_leaves_the_file_the_check_requires", async () => {
    // The same file on the other path that never reaches the scorer: the app failed every attempt. One such case
    // made the whole run exit 6.
    sw.set(healthOnly(() => [500, pd({ message: "boom" }), {}]));
    const plan = makePlan(fx.state, fx.app.baseUrl, [executionCase()]);
    setIn(plan, "adapter", "invocation", "result_from_response", "data.count");
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const actual = fx.read("cases", "c-0001", "actual.json");
    assertIs(getIn(actual, "missing"), true);
    assertIn("the app call failed", getIn(actual, "reason"));
    assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "layers", "execution", "verdict"), "infra_error");
  });

  test("test_no_declared_extraction_is_unscored_never_a_mismatch", async () => {
    // An unread result must never be scored as a mismatch: that manufactures a failure the app never had.
    const plan = makePlan(fx.state, fx.app.baseUrl, [executionCase()]);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const actual = fx.read("cases", "c-0001", "actual.json");
    assertTrue(getIn(actual, "missing"));
    assertIn("result_from_response", getIn(actual, "reason"));
    const layer = getIn(fx.read("cases", "c-0001", "verdict.json"), "layers", "execution");
    assertEqual(getIn(layer, "verdict"), "unscored");
  });

  test("test_actual_json_is_required_only_when_the_case_asks_for_a_result", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [executionCase(), makeCase("c-0002")]);
    await fx.invoke(plan);
    assertTrue(isFile(join(fx.outDir(), "cases", "c-0001", "actual.json")));
    assertFalse(existsSync(join(fx.outDir(), "cases", "c-0002", "actual.json")));
    // ...and its absence where the condition HOLDS is exit 6.
    unlinkSync(join(fx.outDir(), "cases", "c-0001", "actual.json"));
    const [rc, payload] = await verify(fx.outDir());
    assertEqual(rc, 6);
    const missing = getIn(payload, "missing_artifacts") as string[];
    assertTrue(missing.some((m) => m.includes("cases/c-0001/actual.json")), pyRepr(missing));
  });
});

const TRAJ_TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";

describe("TestTrajectoryLayers", () => {
  // The trace path end to end: collect, normalize once, then four scorers.
  const TRACE_ID = TRAJ_TRACE_ID;
  const sw = swappable(() => [200, pd({ message: "ok", traceId: TRACE_ID }), {}]);
  const fx = runnerFixture(sw.responder);
  const spansPath = (): string => join(fx.tmp, "spans.json");

  const writeSpans = (): void => {
    writeFileSync(spansPath(), dumps(otlp([
      span(TRACE_ID, "aaaaaaaaaaaaaaa1", "invoke_agent", "units"),
      span(TRACE_ID, "aaaaaaaaaaaaaaa2", "execute_tool", "list_invoices", { attrs: {
        "gen_ai.tool.call.arguments": '{"unit_id": "U-1"}', "gen_ai.tool.call.result": '{"n": 7}' } }),
    ])));
  };

  beforeEach(writeSpans); // setUp, after the fixture's

  const tracedPlan = (cases: Plan[]): Plan => {
    const plan = makePlan(fx.state, fx.app.baseUrl, cases);
    setIn(plan, "adapter", "traces", {
      source: "otlp-file", convention: "gen_ai",
      correlation: "response-field:traceId",
      location: spansPath(),
      completeness: { quiescence_ms: 10, max_wait_s: 2 },
    });
    setIn(plan, "adapter", "invocation", "health_check", { method: "POST", path: "/api/chat/ask", expect_status: [200] });
    setIn(plan, "capability_matrix", { routing: { enabled: true }, trajectory: { enabled: true },
      tool_selection: { enabled: true } });
    return plan;
  };

  test("test_loops_has_no_matrix_key", async () => {
    // A collected trace triggers `loops` and no capability switches it off: a matrix entry under its name is not one
    // the runner reads.
    const plan = tracedPlan([makeCase("c-0001")]);
    setIn(plan, "capability_matrix", "loops", { enabled: false, blocked_by: "nobody can say this" });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layers = getIn(fx.read("cases", "c-0001", "verdict.json"), "layers");
    assertEqual(getIn(layers, "loops", "verdict"), "pass");
  });

  test("test_a_loops_pass_does_not_carry_a_case_it_does_not_grade", async () => {
    // §10 rules 5-6 leave `loops` out, like `http`: a collected trace triggers it, so its `pass` grades nothing the
    // case asserts.
    const c = makeCase("c-0001");
    setIn(c, "expect", { http: { status: 200 }, state: { rows: 1 } });
    const [rc, , proc] = await fx.invoke(tracedPlan([c]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "layers", "loops", "verdict"), "pass");
    assertEqual(getIn(verdict, "verdict"), "unscored");
  });

  test("test_an_http_only_case_passes_traced_or_not", async () => {
    const c = makeCase("c-0001");
    setIn(c, "expect", { http: { status: 200 } });
    const [rc, , proc] = await fx.invoke(tracedPlan([c]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "verdict"), "pass");
  });

  test("test_a_collected_trace_feeds_every_trajectory_layer", async () => {
    const c = makeCase("c-0001");
    setIn(c, "expect", "tools", { subset: ["list_invoices"] });
    setIn(c, "expect", "args", { list_invoices: { unit_id: "U-1" } });
    setIn(c, "expect", "authz", { forbidden_tools: ["delete_invoice"] });
    const [rc, , proc] = await fx.invoke(tracedPlan([c]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const caseDir = join(fx.outDir(), "cases", "c-0001");
    // Both REQUIRED_IF files, because a trace was collected for this case.
    assertTrue(isFile(join(caseDir, "trace.json")));
    assertTrue(isFile(join(caseDir, "trajectory.json")));
    const layers = getIn(fx.read("cases", "c-0001", "verdict.json"), "layers");
    for (const name of ["trajectory", "tool_selection", "loops", "authz"]) {
      assertEqual(getIn(layers, name, "verdict"), "pass", name);
    }
    // normalize_trace runs ONCE and its output is what the four read.
    assertEqual(getIn(fx.read("cases", "c-0001", "trajectory.json"), "status"), "ok");
  });

  // #327: the store holds every trace the app ever exported; each case's trace.json holds this case's alone.
  const OTHER_ID = "5bf92f3577b34da6a3ce929d0e0e4737";
  const forbidding = (): Plan => {
    const c = makeCase("c-0001");
    setIn(c, "expect", "tools", { subset: ["list_invoices"], forbidden: ["refund_order"] });
    return c;
  };
  const traceIdsIn = (text: string): string[] => [...text.matchAll(/"traceId": "(\w+)"/g)].map((m) => m[1] as string);

  test("test_trace_json_holds_every_span_of_this_trace_and_no_other", async () => {
    // Four lines: the trace's root, a batch it shares with another trace, another trace alone, and its last span.
    const mixed = pd({ resourceSpans: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "api" } }] },
      scopeSpans: [{ scope: { name: "agent" }, spans: [span(OTHER_ID, "bbbbbbbbbbbbbbb1", "execute_tool", "delete_invoice"),
        span(TRACE_ID, "aaaaaaaaaaaaaaa2", "execute_tool", "list_invoices")] }] }] });
    const other = "x".repeat(200_000);
    writeFileSync(spansPath(), [
      otlp([span(TRACE_ID, "aaaaaaaaaaaaaaa1", "invoke_agent", "units")]), mixed,
      otlp([span(OTHER_ID, "bbbbbbbbbbbbbbb2", "chat", "m", { attrs: { prompt: other } })]),
      otlp([span(TRACE_ID, "aaaaaaaaaaaaaaa3", "execute_tool", "refund_order")]),
    ].map((d) => dumps(d) + "\n").join(""));
    const [rc, , proc] = await fx.invoke(tracedPlan([forbidding()]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const text = readFileSync(join(fx.outDir(), "cases", "c-0001", "trace.json"), "utf8");
    assertEqual(traceIdsIn(text), [TRACE_ID, TRACE_ID, TRACE_ID]);
    assertTrue(text.length < 10_000, String(text.length));
    assertIn("service.name", text);
    const calls = getIn(fx.read("cases", "c-0001", "trajectory.json"), "trajectory", "tool_calls") as JsonValue[];
    assertEqual(calls.map((t) => getIn(t, "name")), ["list_invoices", "refund_order"]);
    // The forbidden call sat on the trace's last line.
    assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "verdict"), "fail");
    const verified = await run([...cli(RUNNER), "--verify", fx.outDir()]);
    assertEqual(verified.code, 0, verified.stdout + verified.stderr);
  });

  test("test_a_store_line_that_cannot_be_read_is_never_dropped", async () => {
    // It may hold a forbidden call of this trace, so the trace layers are errors and the evidence is the whole store.
    const store = [otlp([span(OTHER_ID, "bbbbbbbbbbbbbbb1", "chat", "m")]),
      otlp([span(TRACE_ID, "aaaaaaaaaaaaaaa1", "execute_tool", "list_invoices")]),
    ].map((d) => dumps(d) + "\n").join("") + dumps(otlp([span(TRACE_ID, "aaaaaaaaaaaaaaa2", "execute_tool", "refund_order")])).slice(0, -9);
    writeFileSync(spansPath(), store);
    await fx.invoke(tracedPlan([forbidding()]));
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    for (const name of ["trajectory", "loops"]) {
      assertEqual(getIn(verdict, "layers", name, "verdict"), "error", name);
      assertIn("not JSON Lines: line 3", getIn(verdict, "layers", name, "error"), name);
    }
    assertEqual(getIn(verdict, "verdict"), "unscored");
    assertEqual(readFileSync(join(fx.outDir(), "cases", "c-0001", "trace.json"), "utf8"), store);
  });

  test("test_a_store_with_this_trace_alone_is_copied_byte_for_byte", async () => {
    const [rc, , proc] = await fx.invoke(tracedPlan([makeCase("c-0001")]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(readFileSync(join(fx.outDir(), "cases", "c-0001", "trace.json"), "utf8"), readFileSync(spansPath(), "utf8"));
  });

  test("test_the_route_comes_from_the_gen_ai_agent_name", async () => {
    const c = makeCase("c-0001", { expect: { http: { status: 200 }, route: "units" } });
    const [rc, , proc] = await fx.invoke(tracedPlan([c]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layer = getIn(fx.read("cases", "c-0001", "verdict.json"), "layers", "routing");
    assertEqual([getIn(layer, "verdict"), getIn(layer, "observed_from")], ["pass", "trace"]);
  });

  test("test_a_result_from_a_tool_span_is_the_strongest_source", async () => {
    const c = makeCase("c-0001", { expect: { http: { status: 200 }, result: { scalar: 7 } } });
    const plan = tracedPlan([c]);
    setIn(plan, "adapter", "invocation", "result_from_tool", { tool: "list_invoices", field: "n" });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(fx.read("cases", "c-0001", "actual.json"), { scalar: 7 });
  });

  test("test_a_trace_that_never_arrives_is_infra_not_unscored", async () => {
    // The difference between "this run never had traces" and "this run has traces and lost this one" is the
    // difference between a known limitation and a thing to go fix. Only the second is infra.
    const c = makeCase("c-0001");
    setIn(c, "expect", "tools", { subset: ["list_invoices"] });
    const plan = tracedPlan([c]);
    // The health check joins (pre-flight passes), then the app stops echoing a trace id, so the case's own trace
    // never arrives.
    const calls = { n: 0 };
    sw.set((): FakeReply => {
      calls.n += 1;
      if (calls.n === 1) return [200, pd({ message: "ok", traceId: TRACE_ID }), {}];
      return [200, pd({ message: "ok" }), {}];
    });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "layers", "trajectory", "verdict"), "infra_incomplete");
    assertEqual(getIn(verdict, "verdict"), "infra_incomplete");
    assertFalse(getIn(verdict, "trace", "collected"));
    assertIn("no trace id", getIn(verdict, "trace", "reason"));
    // ...and the two REQUIRED_IF files are correctly absent, which §9 must not then demand.
    const caseDir = join(fx.outDir(), "cases", "c-0001");
    assertFalse(existsSync(join(caseDir, "trace.json")));
    assertFalse(existsSync(join(caseDir, "trajectory.json")));
  });

  test("test_an_empty_trace_is_infra_incomplete_never_a_fail", async () => {
    // §7: missing spans are infra. The app's behaviour was not observed, so nothing about it was measured -- least of
    // all a failure. A span whose declared parent is not in the trace: normalize_trace reports it under
    // orphaned_parents and returns status "incomplete". The trace id still has to be PRESENT, or pre-flight's join
    // check would refuse the run before any of this (§4.4).
    const orphan = span(TRACE_ID, "bbbbbbbbbbbbbbb1", "execute_tool", "list_invoices");
    orphan.set("parentSpanId", "cccccccccccccccc");
    writeFileSync(spansPath(), dumps(otlp([orphan])));
    const c = makeCase("c-0001");
    setIn(c, "expect", "tools", { subset: ["list_invoices"] });
    const [rc, , proc] = await fx.invoke(tracedPlan([c]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "layers", "trajectory", "verdict"), "infra_incomplete");
    assertEqual(getIn(verdict, "verdict"), "infra_incomplete");
  });

  test("a null attribute leaves the case unscored, exit 6, and the error names it", async () => {
    const tool = span(TRACE_ID, "aaaaaaaaaaaaaaa1", "execute_tool", "list_invoices");
    (tool.get("attributes") as unknown[]).push(pd({ key: "app.meta", value: null }));
    writeFileSync(spansPath(), dumps(otlp([tool])));
    const c = makeCase("c-0001");
    setIn(c, "expect", "tools", { subset: ["list_invoices"] });
    const [rc, , proc] = await fx.invoke(tracedPlan([c]));
    assertEqual(rc, 6, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "verdict"), "unscored");
    for (const name of ["trajectory", "loops"]) {
      assertEqual(getIn(verdict, "layers", name, "verdict"), "error", name);
      assertIn('(key "app.meta"): value is null, expected an object', getIn(verdict, "layers", name, "error"), name);
      assertNotIn("not JSON", getIn(verdict, "layers", name, "error"), name);
    }
  });

  test("test_a_trace_with_no_gen_ai_span_never_passes_a_forbidden_tool", async () => {
    // #299: the app called refund_order, in openinference spans under `convention: gen_ai`. Every trace layer says it
    // could not read the trace, and the reason reaches the reader.
    const tool = span(TRACE_ID, "aaaaaaaaaaaaaaa1", "execute_tool", "refund_order");
    tool.set("attributes", pd([{ key: "openinference.span.kind", value: { stringValue: "TOOL" } },
      { key: "tool.name", value: { stringValue: "refund_order" } }]));
    writeFileSync(spansPath(), dumps(otlp([tool])));
    const c = makeCase("c-0001");
    setIn(c, "expect", "tools", { forbidden: ["refund_order"] });
    setIn(c, "expect", "args", { refund_order: { id: "present" } });
    setIn(c, "expect", "authz", { forbidden_tools: ["refund_order"] });
    const plan = tracedPlan([c]);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    for (const name of ["trajectory", "tool_selection", "loops", "authz"]) {
      assertEqual(getIn(verdict, "layers", name, "verdict"), "infra_incomplete", name);
      assertIn("gen_ai.operation.name", getIn(verdict, "layers", name, "reason"), name);
    }
    assertEqual(getIn(verdict, "verdict"), "infra_incomplete");
    assertEqual(getIn(fx.read("results.json"), "summary", "infra_rate"), 1);
    // The gate closes and says why, and the cost layer does not price what was never read.
    const gate = await run([...cli(join(SCRIPTS, "gate.ts")), "--no-verify", fx.outDir()]);
    assertEqual(gate.code, 1, gate.stdout);
    assertIn("infra: c-0001 \u2014 evalup normalize-trace reports status 'incomplete': none of the trace's 1 span(s) " +
      "carries gen_ai.operation.name", gate.stdout);
    const prices = join(fx.tmp, "prices.json");
    writeFileSync(prices, JSON.stringify({ schema: "evalup/price-table/1", as_of: "2026-09-01", currency: "USD",
      source: "test", models: { m: { input_per_mtok: "2.50", output_per_mtok: "10.00" } } }));
    const cost = stdoutJson((await run([...cli(join(SCRIPTS, "score_cost.ts")), fx.outDir(), "--prices", prices])).stdout);
    assertEqual(getIn(cost, "cost", "status"), "unpriced", dumps(cost));
    assertEqual(getIn(cost, "cost", "cases_with_trace"), 0);
  });

  test("test_a_mixed_trace_never_passes_a_forbidden_tool", async () => {
    // #334: the model calls are gen_ai spans, the refund is a tool span of another convention, and `forbidden` passed.
    const chat = span(TRACE_ID, "aaaaaaaaaaaaaaa1", "chat", "m");
    const refund = (...attrs: [string, string][]): Plan => {
      const tool = span(TRACE_ID, "aaaaaaaaaaaaaaa2", "execute_tool", "refund_order");
      tool.set("attributes", pd(attrs.map(([key, value]) => ({ key, value: { stringValue: value } }))));
      return tool;
    };
    const forms: [string, Plan][] = [
      ["openinference", refund(["openinference.span.kind", "TOOL"], ["tool.name", "refund_order"])],
      ["traceloop", refund(["traceloop.span.kind", "tool"], ["traceloop.entity.name", "refund_order"])],
    ];
    const c = makeCase("c-0001");
    setIn(c, "expect", "tools", { forbidden: ["refund_order"] });
    setIn(c, "expect", "authz", { forbidden_tools: ["refund_order"] });
    for (const [name, tool] of forms) {
      writeFileSync(spansPath(), dumps(otlp([chat, tool])));
      const [rc, , proc] = await fx.invoke(tracedPlan([c]));
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      const verdict = fx.read("cases", "c-0001", "verdict.json");
      assertEqual(getIn(verdict, "verdict"), "infra_incomplete", name);
      for (const layer of ["trajectory", "loops", "authz"]) {
        assertEqual(getIn(verdict, "layers", layer, "verdict"), "infra_incomplete", layer);
        assertIn("1 span(s) are tool calls in a form evalup does not read", getIn(verdict, "layers", layer, "reason"));
      }
      assertEqual(getIn(fx.read("results.json"), "summary", "infra_rate"), 1);
      const check = await run([...cli(join(SCRIPTS, "run_cases.ts")), "--verify", fx.outDir()]);
      assertEqual(check.code, 0, check.stdout);
      const gate = await run([...cli(join(SCRIPTS, "gate.ts")), "--no-verify", fx.outDir()]);
      assertEqual(gate.code, 1, gate.stdout);
      assertIn("infra: c-0001 \u2014 evalup normalize-trace reports status 'incomplete': 1 span(s) are", gate.stdout);
      rmSync(fx.outDir(), { recursive: true });
    }
    // The same call in a gen_ai span is read and fails, and one that is exported both ways still does.
    const own = span(TRACE_ID, "aaaaaaaaaaaaaaa3", "execute_tool", "refund_order");
    writeFileSync(spansPath(), dumps(otlp([chat, own, (forms[0] as [string, Plan])[1]])));
    const [rc, , proc] = await fx.invoke(tracedPlan([c]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "verdict"), "fail");
    assertIn("partly_unread_tools_note", getIn(fx.read("cases", "c-0001", "trajectory.json"), "checks"));
  });
});

describe("TestReliability", () => {
  // §5.5. pass@k vs pass^k, reduced once at the end.
  const sw = swappable(healthOnly(okResponder));
  const fx = runnerFixture(sw.responder);

  test("test_reliability_json_is_written_at_k_above_1", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { k: 3 });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const report = fx.read("reliability.json");
    assertEqual(getIn(report, "pass_hat_k"), 1.0);
    assertEqual(fx.jsonl("repeats.jsonl").length, 3);
  });

  test("test_a_case_with_an_infra_repeat_is_excluded_and_named", async () => {
    // reduce_repeats refuses a non-pass/fail verdict outright, because counting an infra verdict as a failure biases
    // the estimate. A partial case would poison the reducer or silently lower k for every other case -- so it is
    // excluded, and SAID to be excluded.
    const state = { n: 0 };
    sw.set((path): FakeReply => {
      if (path === "/") return [200, pd({ message: "up" }), {}];
      state.n += 1;
      if (state.n === 2) return [500, pd({ message: "boom" }), {}];
      return [200, pd({ message: "ok" }), {}];
    });
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")], { k: 3 });
    plan.set("execution", ONE_ATTEMPT());
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const report = fx.read("reliability.json");
    assertEqual((getIn(report, "excluded_cases") as JsonValue[]).map((e) => getIn(e, "case_id")), ["c-0001"]);
    assertIn("bias the estimate", getIn(report, "excluded_note"));
    assertEqual(fx.jsonl("repeats.jsonl").length, 3); // c-0002 only
  });

  test("test_an_infra_repeat_decides_the_case_in_either_order", async () => {
    // F-158 (user test round 2, `run/repro-f139`): repeats [pass, infra_error] rolled up to `pass` and [infra_error,
    // pass] to `infra_error` -- the same evidence, two verdicts, and a canary that missed a repeat still read
    // "passed". pass^k cannot be claimed for a repeat that was never observed, so infra wins over pass whatever the
    // order, and the representative repeat is the one that decided it.
    //
    // Python re-ran setUp() for each subTest: a fresh state directory and a fresh app, which this does by hand.
    const cases: [number, number, string][] = [[200, 503, "pass-then-infra"], [503, 200, "infra-then-pass"]];
    await subTests((c: [number, number, string]) => c[2], cases, async ([first, later, label]) => {
      const tmp = mkdtempSync(join(fx.tmp, `${label}-`));
      const state = join(tmp, ".evalup");
      mkdirSync(join(state, "reports"), { recursive: true });
      const counts = new Map<JsonValue, number>();
      const app = await FakeApp.start((path, body): FakeReply => {
        if (path === "/") return [200, pd({ message: "up" }), {}];
        const message = dget(body, "message");
        counts.set(message, (counts.get(message) ?? 0) + 1);
        const status = counts.get(message) === 1 ? first : later;
        if (status === 200) return [200, pd({ message: "ok" }), {}];
        return [status, pd({ error: "service unavailable" }), {}];
      });
      fx.addCleanup(() => app.close());
      const canary = makeCase("c-canary", { split: ["smoke", "canary"],
        input: { messages: [{ role: "user", content: "canary question" }] } });
      const plan = makePlan(state, app.baseUrl, [makeCase("c-0001"), canary], { k: 2 });
      plan.set("execution", ONE_ATTEMPT());
      const out = join(state, "reports", RUN_ID);
      const [rc, , proc] = await fx.invoke(plan, { out });
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      const read = (...parts: string[]): JsonValue => loads(readFileSync(join(out, ...parts), "utf8"));
      for (const caseId of ["c-0001", "c-canary"]) {
        const verdict = read("cases", caseId, "verdict.json");
        assertEqual(getIn(verdict, "verdict"), "infra_error", caseId);
        assertEqual((getIn(verdict, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict") as string).sort(),
          ["infra_error", "pass"]);
        // The case-level files are the repeat that decided it.
        assertEqual(getIn(read("cases", caseId, "response.json"), "status"), 503);
      }
      const summary = getIn(read("results.json"), "summary");
      assertEqual(getIn(summary, "infra_errors"), 1);
      assertEqual([getIn(summary, "passes"), getIn(summary, "failures")], [0, 0]);
      assertEqual(getIn(summary, "canaries"), { n: 1, passed: 0 });
      const [vrc, vpayload, vproc] = await verify(out);
      assertEqual(vrc, 0, vproc.stdout);
      assertEqual(getIn(vpayload, "status"), "ok");
    });
  });

  test("test_an_observed_failure_outranks_an_infra_repeat", async () => {
    // [fail, infra_error] is a `fail`: one observed failure already makes "every repeat passed" false, and hiding it
    // behind provider noise would lose the one thing the run did see.
    const counts = { n: 0 };
    sw.set((path): FakeReply => {
      if (path === "/") return [200, pd({ message: "up" }), {}];
      counts.n += 1;
      if (counts.n === 1) return [200, pd({ message: "wrong" }), {}];
      return [503, pd({ error: "service unavailable" }), {}];
    });
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { k: 2 });
    plan.set("execution", ONE_ATTEMPT());
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual((getIn(verdict, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict")), ["fail", "infra_error"]);
    assertEqual(getIn(verdict, "verdict"), "fail");
    assertEqual(getIn(fx.read("cases", "c-0001", "response.json"), "status"), 200);
  });

  test("test_nothing_to_reduce_is_not_a_scorer_error", async () => {
    sw.set(healthOnly(() => [500, pd({ message: "boom" }), {}]));
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { k: 2 });
    plan.set("execution", ONE_ATTEMPT());
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const report = fx.read("reliability.json");
    assertEqual(getIn(report, "verdict"), "unscored");
    assertEqual(getIn(fx.read("results.json"), "summary", "scorer_errors"), 0);
  });
});

describe("TestBaselineComparison", () => {
  // §5.6 / D3. The diff has RULES, and rules that decide whether a change ships are the category of thing this step
  // exists to take out of LLM hands.
  const sw = swappable(healthOnly(okResponder));
  const fx = runnerFixture(sw.responder);

  /** a_baseline(run_id, drop, **manifest_kw), in `state` (fx.state unless a test made a fresh one). */
  const aBaseline = (opts: { runId?: string; drop?: string[]; manifest?: Record<string, unknown>; state?: string } = {}):
    string => {
    const runId = opts.runId ?? "smoke-20260907T120000Z";
    const directory = join(opts.state ?? fx.state, "reports", runId);
    mkdirSync(directory); // parents exist; an existing directory raises, as Path.mkdir(parents=True) did
    const manifest = pd({ run_id: runId, k: 1, dataset_version: 1,
      harness_version: tsConst("HARNESS_VERSION"), scoring_version: tsConst("SCORING_VERSION") });
    for (const [k, v] of Object.entries(opts.manifest ?? {})) manifest.set(k, pd(v));
    for (const key of opts.drop ?? []) {
      if (!manifest.has(key)) throw new Error(`KeyError: ${key}`);
      manifest.delete(key);
    }
    writeFileSync(join(directory, "manifest.yaml"), dumps(manifest));
    writeFileSync(join(directory, "verdicts_for_stats.jsonl"),
      [1, 2].map((n) => dumps(pd({ case_id: `c-${String(n).padStart(4, "0")}`, verdict: "fail" }))).join("\n") + "\n");
    return join(directory, "verdicts_for_stats.jsonl");
  };

  /** What a second setUp() gave: a fresh state directory (reports/ made) under the test's tmp. */
  const freshState = (label: string): string => {
    const state = join(mkdtempSync(join(fx.tmp, `${label}-`)), ".evalup");
    mkdirSync(join(state, "reports"), { recursive: true });
    return state;
  };

  test("test_comparison_json_pairs_the_two_runs", async () => {
    const baseline = aBaseline();
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    let [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--baseline-verdicts", baseline] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const comparison = fx.read("comparison.json");
    assertEqual(getIn(comparison, "n"), 2);
    assertEqual(getIn(comparison, "baseline_pass_rate"), 0.0);
    assertEqual(getIn(comparison, "candidate_pass_rate"), 1.0);
    assertEqual(getIn(comparison, "candidate_run_id"), RUN_ID);
    // Recorded in the manifest so --verify can evaluate the REQUIRED_IF condition later, with no plan and no argv in
    // hand.
    assertEqual(getIn(fx.read("manifest.yaml"), "baseline_verdicts"), baseline);
    let payload;
    [rc, payload, proc] = await verify(fx.outDir());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    unlinkSync(join(fx.outDir(), "comparison.json"));
    [rc, payload] = await verify(fx.outDir());
    assertEqual(rc, 6);
    assertTrue((getIn(payload, "missing_artifacts") as string[]).some((m) => m.includes("comparison.json")));
  });

  test("test_a_k_mismatch_is_refused_before_any_spend", async () => {
    // Decision D7: a baseline at k=1 and a candidate at k=3 pair pass^k verdicts computed over different numbers of
    // trials.
    const baseline = aBaseline();
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { k: 3 });
    const [rc, payload] = await fx.invoke(plan, { extraArgv: ["--baseline-verdicts", baseline] });
    assertEqual(rc, 2);
    assertIn("k: baseline 1, this run 3", getIn(payload, "error"));
    // §11's exit-2 row promises "none written", and it holds: the check runs at plan validation, so the suite is not
    // spent to learn this.
    assertFalse(existsSync(fx.outDir()));
    assertEqual([...fx.app.calls], []);
  });

  test("test_a_dataset_version_mismatch_is_refused", async () => {
    const baseline = aBaseline({ manifest: { dataset_version: 2 } });
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const [rc, payload] = await fx.invoke(plan, { extraArgv: ["--baseline-verdicts", baseline] });
    assertEqual(rc, 2);
    assertIn("dataset_version", getIn(payload, "error"));
  });

  /** A run of `cases` at one dataset_version, and its verdicts file. The app answers "ok". */
  const runAt = async (runId: string, version: number, cases: PyDict<unknown>[], argv: string[] = [], over: Record<string, unknown> = {}):
    Promise<{ rc: number; payload: JsonValue | null; stderr: string; dir: string; verdicts: string }> => {
    const { extra, ...rest } = over as { extra?: Record<string, unknown> };
    const plan = makePlan(fx.state, fx.app.baseUrl, cases, { run_id: runId,
      manifest_extra: { dataset_version: version, judge: { model: null, status: "uncalibrated" }, ...extra }, ...rest });
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: argv });
    const dir = fx.outDir(runId);
    return { rc, payload, stderr: proc.stderr, dir, verdicts: join(dir, "verdicts_for_stats.jsonl") };
  };
  const [THEN, NOW] = ["smoke-20260907T120000Z", "smoke-20260908T120000Z"];
  const wants = (id: string, text: string): PyDict<unknown> => makeCase(id, { expect: { answer: { must_contain: [text] } } });

  test("another dataset_version pairs the unchanged cases and lists the rest (#372)", async () => {
    const base = await runAt(THEN, 1, [makeCase("c-same"), wants("c-broke", "absent"), wants("c-weak", "absent"), makeCase("c-gone"),
      wants("c-red", "absent"), wants("c-secret", "absent")]);
    assertEqual(base.rc, 0, base.stderr);
    const sealed = { sealed_case_id_sha256: [sealedIdHash("c-secret")] };
    const now = await runAt(NOW, 2, [wants("c-new", "absent"), makeCase("c-weak"), wants("c-broke", "absent"), makeCase("c-same")],
      ["--baseline-verdicts", base.verdicts], { extra: sealed });
    assertEqual(now.rc, 0, now.stderr);
    assertIn("dataset_version: baseline 1, this run 2: only the 2 case(s) unchanged since are compared; 1 changed, 1 new and " +
      "3 not in this run are left out", now.stderr);
    const comparison = loads(readFileSync(join(now.dir, "comparison.json"), "utf8"));
    // The weakened case went from fail to pass: counted, it would read as a fix.
    assertEqual([getIn(comparison, "n"), getIn(comparison, "fixed_by_candidate"), getIn(comparison, "cases_only_in_baseline")], [2, 0, 0]);
    const across = getIn(comparison, "across_versions");
    assertEqual(getIn(across, "changed"), [pd({ case_id: "c-weak", verdict: "pass", why: "edited" })]);
    assertEqual(getIn(across, "new"), [pd({ case_id: "c-new", verdict: "fail" })]);
    assertEqual(getIn(across, "not_in_this_run"), ["c-red", "c-gone"]); // the one that failed there first
    assertEqual(getIn(across, "now_sealed"), 1);
    for (const name of readdirSync(now.dir).filter((f) => isFile(join(now.dir, f)))) {
      assertNotIn("c-secret", readFileSync(join(now.dir, name), "utf8"), name);
      assertNotIn(".tmp", name);
    }
    assertNotIn("c-secret", now.stderr);
    assertEqual(getIn(loads(readFileSync(join(now.dir, "manifest.yaml"), "utf8")), "sealed_case_id_sha256"),
      sealed.sealed_case_id_sha256);
    assertEqual((await verify(now.dir))[0], 0);
    // The gate over the same two real runs, --verify included: the new failing case closes, the weakened one is named.
    const gated = await run([...cli(join(SCRIPTS, "gate.ts")), now.dir, "--baseline", base.dir]);
    assertEqual(gated.code, 1, gated.stdout + gated.stderr);
    assertIn("c-weak (pass; edited)", gated.stdout);
    assertIn("c-new (answer)", gated.stdout);
    assertIn("already failing in the baseline, not gating: c-broke", gated.stdout);
    assertNotIn("c-secret", gated.stdout + gated.stderr);
  });

  test("a baseline that fails --verify names no case sealed in the holdout since, at either version (#372)", async () => {
    const regression = { mode: "regression", selecting_split: "full" };
    const base = await runAt("regression-20260907T120000Z", 1, [makeCase("c-0001"), makeCase("c-0002"), makeCase("zsecret")], [], regression);
    assertEqual(base.rc, 0, base.stderr);
    const sealed = { sealed_case_id_sha256: [sealedIdHash("zsecret")] };
    const runs: [string, number][] = [["regression-20260908T120000Z", 2], ["regression-20260909T120000Z", 1]];
    const nows: string[] = [];
    for (const [runId, version] of runs) nows.push((await runAt(runId, version, [makeCase("c-0001"), makeCase("c-0002")], [], { ...regression, extra: sealed })).dir);
    const resultsPath = join(base.dir, "results.json");
    const clean = readFileSync(resultsPath, "utf8");
    const flipped = (...ids: string[]): string => {
      const doc = loads(clean);
      for (const row of getIn(doc, "cases") as PyDict<JsonValue>[]) if (ids.includes(row.get("case_id") as string)) row.set("verdict", "fail");
      return dumps(doc);
    };
    const damage: [string, () => void, string][] = [
      ["its results row", () => writeFileSync(resultsPath, flipped("zsecret")),
        "fails evalup run-cases --verify: 1 problem(s) with a case this message cannot name (sealed in the holdout since)"],
      ["its row and another's", () => writeFileSync(resultsPath, flipped("zsecret", "c-0002")),
        "(c-0002: 'fail', but its verdict.json says 'pass'); 1 more problem(s) with a case this message cannot name"],
      ["its verdict.json", () => unlinkSync(join(base.dir, "cases", "zsecret", "verdict.json")), "this message cannot name"],
    ];
    for (const [label, break_, said] of damage) {
      break_();
      for (const dir of nows) {
        for (const json of [[], ["--json"]]) {
          const gated = await run([...cli(join(SCRIPTS, "gate.ts")), ...json, dir, "--baseline", base.dir]);
          assertEqual(gated.code, 2, label + gated.stdout + gated.stderr);
          assertNotIn("zsecret", gated.stdout + gated.stderr, label);
          assertIn(said, gated.stdout + gated.stderr, label);
        }
      }
    }
  });

  /** A baseline holding `ids`, and one gated run at another dataset_version and one at the same, each of whose manifests
   * lists `sealedIds` as sealed since. `gate(argv)` gates each, as text and as --json. */
  const sealedSince = async (ids: string[], sealedIds: string[]): Promise<{ base: string;
    gate: (argv: string[], check: (out: string, code: number) => void) => Promise<void> }> => {
    const regression = { mode: "regression", selecting_split: "full" };
    const base = await runAt("regression-20260907T120000Z", 1, ids.map((id) => makeCase(id)), [], regression);
    assertEqual(base.rc, 0, base.stderr);
    const extra = { sealed_case_id_sha256: sealedIds.map(sealedIdHash) };
    const kept = ids.filter((id) => !sealedIds.includes(id)).map((id) => makeCase(id));
    const nows: string[] = [];
    for (const [runId, version] of [["regression-20260908T120000Z", 2], ["regression-20260909T120000Z", 1]] as [string, number][]) {
      nows.push((await runAt(runId, version, kept, [], { ...regression, extra })).dir);
    }
    const gate = async (argv: string[], check: (out: string, code: number) => void): Promise<void> => {
      for (const dir of nows) {
        for (const json of [[], ["--json"]]) {
          const gated = await run([...cli(join(SCRIPTS, "gate.ts")), ...json, ...argv, dir, "--baseline", base.dir]);
          check(gated.stdout + gated.stderr, gated.code);
        }
      }
    };
    return { base: base.dir, gate };
  };

  test("a sealed case that only the baseline's verdicts.jsonl still holds is not named (#372)", async () => {
    const { base, gate } = await sealedSince(["c-0001", "c-0002", "zsecret"], ["zsecret"]);
    // The case's folder, manifest entry and results row are gone; its verdicts.jsonl row is all that names it.
    rmSync(join(base, "cases", "zsecret"), { recursive: true });
    for (const [name, key, id] of [["manifest.yaml", "cases", "id"], ["results.json", "cases", "case_id"]] as const) {
      const doc = loads(readFileSync(join(base, name), "utf8")) as PyDict<JsonValue>;
      doc.set(key, (doc.get(key) as PyDict<JsonValue>[]).filter((entry) => entry.get(id) !== "zsecret"));
      writeFileSync(join(base, name), dumps(doc));
    }
    assertIn("zsecret", readFileSync(join(base, "verdicts.jsonl"), "utf8"));
    await gate([], (out, code) => {
      assertEqual(code, 2, out);
      assertNotIn("zsecret", out);
      assertIn("fails evalup run-cases --verify: ", out);
      assertIn("problem(s) with a case this message cannot name (sealed in the holdout since)", out);
    });
  });

  test("with --no-verify, an unreadable verdict.json of a case sealed since is not named (#372)", async () => {
    const { base, gate } = await sealedSince(["c-0001", "c-0002", "zsecret"], ["zsecret"]);
    for (const text of ["{nope", "[]"]) {
      writeFileSync(join(base, "cases", "zsecret", "verdict.json"), text);
      for (const argv of [["--no-verify"], []]) {
        await gate(argv, (out, code) => {
          assertEqual(code, 2, out);
          assertNotIn("zsecret", out);
          assertIn("--baseline 'regression-20260907T120000Z': ", out);
          // --verify reads the file first and words it itself: only that no id is named is asserted of it.
          assertIn(argv.length > 0 ? "cannot be read as a JSON object" : "fails evalup run-cases --verify: ", out);
        });
      }
    }
    // A case that is not sealed is named as it always was, by its file.
    writeFileSync(join(base, "cases", "zsecret", "verdict.json"), dumps(pd({ case_id: "zsecret", verdict: "pass" })));
    writeFileSync(join(base, "cases", "c-0002", "verdict.json"), "{nope");
    await gate(["--no-verify"], (out, code) => {
      assertEqual(code, 2, out);
      assertIn(`bad input: ${join(base, "cases", "c-0002", "verdict.json")}: `, out);
    });
  });

  test("a sealed id hides only problems with that case, not one whose id holds it (#372)", async () => {
    const { base, gate } = await sealedSince(["c-0001", "c-0002", "zsecret2", "zsecret", "c"], ["zsecret", "c"]);
    const resultsPath = join(base, "results.json");
    const doc = loads(readFileSync(resultsPath, "utf8")) as PyDict<JsonValue>;
    for (const row of doc.get("cases") as PyDict<JsonValue>[]) if (row.get("case_id") !== "c-0001") row.set("verdict", "fail");
    writeFileSync(resultsPath, dumps(doc));
    await gate([], (out, code) => {
      assertEqual(code, 2, out);
      assertIn("(c-0002: 'fail', but its verdict.json says 'pass')", out);
      assertIn("(zsecret2: 'fail', but its verdict.json says 'pass')", out);
      assertIn("; 2 more problem(s) with a case this message cannot name (sealed in the holdout since)", out);
      assertEqual(out.match(/zsecret(?!2)|\(c:|\bc\b(?!-)/g), null, out);
    });
  });

  test("namesSealed reads a whole id, and says yes where the text leaves an id's end open (#372)", () => {
    const sealed = new Set(["zsecret", "c", "a.b"].map(sealedIdHash));
    for (const text of ["verdicts.jsonl (row for zsecret, which has no completed case directory)", "cases/zsecret/verdict.json (missing)",
      "/tmp/run/cases/zsecret/turns/1/response.json: Expecting value", "results.json (zsecret: 'fail')", "'zsecret'", "see zsecret.",
      "judge/zsecret.json", "zsecret", "(c: 'fail')", "cases/c/verdict.json", "'x\\nzsecret'", "a.b", "-zsecret-", "a.b.json"]) {
      assertTrue(namesSealed(text, sealed), text);
    }
    for (const text of ["results.json (zsecret2: 'fail')", "cases/c-0002/verdict.json (missing)", "xzsecret", "zsecret-2", "c_1", "abc",
      "a.c", "cases/ (1 of the 3 cases in manifest.yaml have no readable verdict.json)", ""]) {
      assertFalse(namesSealed(text, sealed), text);
    }
    assertFalse(namesSealed("zsecret", new Set()));
  });

  test("namesSealed catches a sealed id that ends in punctuation, whatever follows it (#372)", () => {
    const sealed = new Set(["x-", "Z9.", "a.b-", "q_", "zsecret", "c"].map(sealedIdHash));
    for (const text of ["x-.json", "results.json (summary.scorer_errors is 'x-.'; expected a list)", "see x-.", "judge/x-.json",
      "no row for completed case x-.json", "Z9..json", "cases/Z9./verdict.json", "see Z9..", "Z9.json", "a.b-.json", "a.b--", "q_.json",
      "see q_.", "(x-: 'fail')", "x--", "-x-.", "'y\\nx-.json'"]) {
      assertTrue(namesSealed(text, sealed), text);
    }
    for (const text of ["zsecret2", "cases/c-0002/verdict.json (missing)", "x-2", "x-y.json", "Z9", "Z9-1", "q_1", "a.b", "yx-.json"]) {
      assertFalse(namesSealed(text, sealed), text);
    }
  });

  test("namesSealed hashes no more than an id's 128 characters of each run, however long the run (#372)", () => {
    class Counted extends Set<string> {
      asked = 0;
      override has(value: string): boolean {
        this.asked += 1;
        return super.has(value);
      }
    }
    const long = `${"a.".repeat(63)}ab`; // 128 characters, the longest id
    const sealed = new Counted(["zsecret", long].map(sealedIdHash));
    for (const text of ["a.".repeat(100000), "a-".repeat(100000), `a${"-".repeat(200000)}.`, `\\${"a.".repeat(100000)}`]) {
      sealed.asked = 0;
      assertFalse(namesSealed(text, sealed), text.slice(0, 20));
      assertLessEqual(sealed.asked, 256, text.slice(0, 20));
    }
    assertTrue(namesSealed(`${"a.".repeat(100000)} zsecret`, sealed));
    assertTrue(namesSealed(`cases/${long}.json`, sealed));
    assertFalse(namesSealed(`cases/${long}b.json`, sealed));
  });

  test("another dataset_version is refused before any spend when nothing could be compared (#372)", async () => {
    const base = await runAt(THEN, 1, [makeCase("c-0001")]);
    const sent = fx.app.calls.length;
    const cases: [string, PyDict<unknown>[], Record<string, unknown>, string][] = [
      ["edited", [wants("c-0001", "o")], {}, "no case is unchanged with a pass or fail there (0 new, 1 changed: edited)"],
      ["only new", [makeCase("c-0002")], {}, "(1 new, 0 changed)"],
      ["a layer off", [makeCase("c-0001")], { capability_matrix: { answer_quality: { enabled: false } } }, "answer_quality switched off"],
      ["another k", [makeCase("c-0001")], { k: 3 }, "k: baseline 1, this run 3"],
      ["a holdout run", [makeCase("c-0001", { split: ["holdout"] })],
        { mode: "holdout", selecting_split: "holdout", run_id: "holdout-20260908T120000Z" }, "a holdout run is compared only with a holdout run of the same sealed cases"],
    ];
    await subTests(([label]) => `[${label}]`, cases, async ([, suite, over, said]) => {
      const r = await runAt(NOW, 2, suite, ["--baseline-verdicts", base.verdicts], over);
      assertEqual(r.rc, 2, r.stderr);
      assertIn(said, getIn(r.payload, "error"));
      assertFalse(existsSync(r.dir));
    });
    assertEqual(fx.app.calls.length, sent);
  });

  test("a baseline verdicts row that cannot be read is refused before any spend, by its number (#372)", async () => {
    const base = await runAt(THEN, 1, [makeCase("c-0001")]);
    const clean = readFileSync(base.verdicts, "utf8");
    const sent = fx.app.calls.length;
    const bad = ["[]", "null", '{"verdict": "pass"}', '{"case_id": 7, "verdict": "pass"}', '{"case_id": "zsecret"}',
      '{"case_id": "zsecret", "verdict": "unscored"}', '{"case_id": "zsecret", "verdict": true}', clean.trim()];
    await subTests((row) => `[${row}]`, bad, async (row) => {
      writeFileSync(base.verdicts, `${clean}${row}\n`);
      const r = await runAt(NOW, 2, [makeCase("c-0001")], ["--baseline-verdicts", base.verdicts]);
      assertEqual(r.rc, 2, r.stderr);
      assertIn("its verdicts cannot be read: row 2 is not", getIn(r.payload, "error"));
      assertNotIn("zsecret", dumps(r.payload) + r.stderr);
      assertFalse(existsSync(r.dir));
    });
    assertEqual(fx.app.calls.length, sent);
  });

  test("a baseline that stops being comparable once it was accepted ends the run, and is not paired whole (#372)", async () => {
    const base = await runAt(THEN, 1, [makeCase("c-0001")]);
    const plan = validatePlan(loads(dumps(makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001")],
      { run_id: NOW, manifest_extra: { dataset_version: 2 } }))), fx.outDir(NOW), false);
    assertEqual([...(baselinePairing(plan, base.verdicts)?.unchanged ?? [])], ["c-0001"]);
    appendFileSync(base.verdicts, "[]\n");
    let said = "";
    try {
      baselinePairing(plan, base.verdicts);
    } catch (e) {
      said = String((e as Error).message);
    }
    assertIn("is not comparable to this one -- dataset_version: baseline 1, this run 2, and its verdicts cannot be read: row 2", said);
  });

  /** The app's reply, with the answer in one field and a word that always passes in another. */
  const replying = (answers: Record<string, string>): void => sw.set(healthOnly((_path, body) => {
    const said = answers[String(getIn(body, "message"))] ?? "ok";
    return said === "down" ? [500, pd({ error: "down" }), {}] : [200, pd({ message: said, note: "ok" }), {}];
  }));
  const asks = (id: string, over: Record<string, unknown> = {}): PyDict<unknown> =>
    makeCase(id, { input: { messages: [{ role: "user", content: id }] }, ...over });

  test("an adapter that reads the reply another way compares nothing, before any spend and in the gate (#372)", async () => {
    replying({ "c-0002": "nope" });
    const suite = [asks("c-0001"), asks("c-0002")];
    const regression = { mode: "regression", selecting_split: "full" };
    const base = await runAt("regression-20260907T120000Z", 1, suite, [], regression);
    const adapter = makeAdapter(fx.app.baseUrl);
    (adapter.get("invocation") as PyDict<unknown>).set("response_body", '{"note": "<answer>"}');
    const sent = fx.app.calls.length;
    const refused = await runAt(NOW, 2, suite, ["--baseline-verdicts", base.verdicts], { ...regression, run_id: "regression-20260908T120000Z", adapter });
    assertEqual([refused.rc, fx.app.calls.length], [2, sent]);
    assertIn("2 changed: scored another way now: invocation.response_body", getIn(refused.payload, "error"));
    // The case that failed passes on the other field, so the gate must not open on it.
    const now = await runAt("regression-20260909T120000Z", 2, suite, [], { ...regression, adapter });
    assertEqual(getIn(loads(readFileSync(join(now.dir, "results.json"), "utf8")), "summary", "failures"), 0);
    const gated = await run([...cli(join(SCRIPTS, "gate.ts")), now.dir, "--baseline", base.dir]);
    assertEqual(gated.code, 2, gated.stdout + gated.stderr);
    assertIn("2 scored another way now: invocation.response_body", gated.stdout);
  });

  test("a tolerance loosened on what every_turn expects makes the conversation a changed case, here and in the gate (#372)", async () => {
    sw.set(healthOnly(() => [200, pd({ message: "ok", result: 2 }), {}]));
    const talk = makeCase("c-talk", { input: { turns: [{ user: "a" }, { user: "b" }] }, every_turn: { result: { scalar: 1 } } });
    const adapter = makeAdapter(fx.app.baseUrl, { invocation: { result_from_response: "result", conversation: { style: "client-id" } } });
    const at = (tolerance: number): Record<string, unknown> => ({ mode: "regression", selecting_split: "full", adapter,
      capability_matrix: { answer_quality: { enabled: true }, execution: { enabled: true } }, scoring: { float_tolerance: tolerance } });
    const suite = [makeCase("c-0001"), talk];
    const base = await runAt("regression-20260907T120000Z", 1, suite, [], at(0));
    const now = await runAt("regression-20260908T120000Z", 2, suite, ["--baseline-verdicts", base.verdicts], at(2));
    assertEqual(now.rc, 0, now.stderr);
    const comparison = loads(readFileSync(join(now.dir, "comparison.json"), "utf8"));
    // It failed there and passes now: paired, it would read as a fix.
    assertEqual([getIn(comparison, "n"), getIn(comparison, "fixed_by_candidate")], [1, 0]);
    assertEqual(getIn(comparison, "across_versions", "changed"),
      [pd({ case_id: "c-talk", verdict: "pass", why: "scored another way now: scoring.float_tolerance" })]);
    const gated = await run([...cli(join(SCRIPTS, "gate.ts")), now.dir, "--baseline", base.dir]);
    assertIn("c-talk (pass; scored another way now: scoring.float_tolerance)", gated.stdout);
  });

  test("a loop limit loosened where no run reads a trace decides nothing, here and in the gate (#372)", async () => {
    const at = (budget: number): Record<string, unknown> => ({ mode: "regression", selecting_split: "full", scoring: { call_budget: budget } });
    const base = await runAt("regression-20260907T120000Z", 1, [makeCase("c-0001")], [], at(3));
    const now = await runAt("regression-20260908T120000Z", 2, [makeCase("c-0001")], ["--baseline-verdicts", base.verdicts], at(9));
    assertEqual(now.rc, 0, now.stderr + dumps(now.payload));
    const gated = await run([...cli(join(SCRIPTS, "gate.ts")), now.dir, "--baseline", base.dir]);
    assertIn("only the cases unchanged since are compared: 1 of them", gated.stdout);
  });

  test("a baseline that does not say how it read the replies is refused across versions only (#372)", async () => {
    const hashed = { cases: [{ id: "c-0001", content_sha256: contentSha256Of(makeCase("c-0001")) }] };
    const baseline = aBaseline({ manifest: hashed });
    const plan = (version: number): PyDict<unknown> => makePlan(fx.state, fx.app.baseUrl, null, { manifest_extra: { dataset_version: version } });
    const [rc, payload] = await fx.invoke(plan(2), { extraArgv: ["--baseline-verdicts", baseline] });
    assertEqual(rc, 2);
    assertIn("does not say how the app's replies were read", getIn(payload, "error"));
    assertEqual((await fx.invoke(plan(1), { extraArgv: ["--baseline-verdicts", baseline] }))[0], 0);
  });

  test("the traces a plan declares are the ones its manifest records, so an unchanged adapter reads the same (#372)", async () => {
    const traced = (source: string, convention = "gen_ai"): PyDict<unknown> =>
      makeAdapter(fx.app.baseUrl, { traces: { source, convention, correlation: "none" } });
    sw.set(healthOnly(() => [200, pd({ message: "ok", tool_calls: [] }), {}]));
    const suite = [asks("c-0001"), asks("c-0002", { expect: { answer: { must_contain: ["ok"] }, tools: { forbidden: ["x"] } } })];
    const on = { capability_matrix: { answer_quality: { enabled: true }, trajectory: { enabled: true } } };
    const base = await runAt(THEN, 1, suite, [], { ...on, adapter: traced("response") });
    const same = await runAt(NOW, 2, suite, ["--baseline-verdicts", base.verdicts], { ...on, adapter: traced("response") });
    assertEqual(same.rc, 0, same.stderr);
    assertEqual(getIn(loads(readFileSync(join(same.dir, "comparison.json"), "utf8")), "across_versions", "unchanged"), 2);
    const off = await runAt("smoke-20260909T120000Z", 2, suite, ["--baseline-verdicts", base.verdicts], { ...on, adapter: traced("view-only") });
    const across = getIn(loads(readFileSync(join(off.dir, "comparison.json"), "utf8")), "across_versions");
    assertEqual([getIn(across, "unchanged"), getIn(across, "changed", 0, "case_id"), getIn(across, "changed", 0, "why")],
      [1, "c-0002", "scored another way now: traces.source, traces.tool_calls_path"]);
  });

  test("a trace setting written as ${NAME} is compared as written, as the manifest records it (#372)", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { traces: { source: "response", convention: "gen_ai", correlation: "${CORR}", tool_calls_path: "${CALLS_AT}" } });
    sw.set(healthOnly(() => [200, pd({ message: "ok", calls: [] }), {}]));
    const suite = [asks("c-0001", { expect: { answer: { must_contain: ["ok"] }, tools: { forbidden: ["x"] } } })];
    const on = { capability_matrix: { answer_quality: { enabled: true }, trajectory: { enabled: true } } };
    const at = (runId: string, version: number, argv: string[], env: Record<string, string>): Promise<[number, JsonValue | null, RunResult]> =>
      fx.invoke(makePlan(fx.state, fx.app.baseUrl, suite, { run_id: runId, adapter, ...on,
        manifest_extra: { dataset_version: version, judge: { model: null, status: "uncalibrated" } } }), { extraArgv: argv, env });
    const [rc, , proc] = await at(THEN, 1, [], { CORR: "none", CALLS_AT: "calls" });
    assertEqual(rc, 0, proc.stderr);
    const recorded = getIn(loads(readFileSync(join(fx.outDir(THEN), "manifest.yaml"), "utf8")), "traces");
    assertEqual([getIn(recorded, "correlation"), getIn(recorded, "tool_calls_path")], ["${CORR}", "${CALLS_AT}"]);
    const baseline = ["--baseline-verdicts", join(fx.outDir(THEN), "verdicts_for_stats.jsonl")];
    const [again, payload, said] = await at(NOW, 2, baseline, { CORR: "none", CALLS_AT: "calls" });
    assertEqual(again, 0, said.stderr + dumps(payload));
    assertEqual(getIn(loads(readFileSync(join(fx.outDir(NOW), "comparison.json"), "utf8")), "across_versions", "unchanged"), 1);
  });

  test("cases the baseline never scored are listed, with the warning one version gives (#372)", async () => {
    const suite = Array.from({ length: 14 }, (_, i) => asks(`c-${String(i).padStart(4, "0")}`));
    const ids = suite.map((c) => c.get("id") as string);
    const all = (from: number, to: number, said: string): Record<string, string> => Object.fromEntries(ids.slice(from, to).map((id) => [id, said]));
    const lenient = { execution: { timeout_s: 5, max_attempts: 1, backoff_s: [], infra_rate_abort: float(1), insecure_tls: false } };
    replying({ ...all(0, 7, "nope"), ...all(7, 13, "down") });
    const base = await runAt(THEN, 1, suite, [], lenient);
    replying(all(7, 13, "nope"));
    const read = async (runId: string, version: number): Promise<[PyDict, string]> => {
      const now = await runAt(runId, version, suite, ["--baseline-verdicts", base.verdicts], lenient);
      assertEqual(now.rc, 0, now.stderr);
      return [loads(readFileSync(join(now.dir, "comparison.json"), "utf8")) as PyDict, now.stderr];
    };
    const [[one], [two, stderr]] = [await read(NOW, 1), await read("smoke-20260909T120000Z", 2)];
    assertTrue(getIn(two, "keep"));
    for (const key of ["n", "keep", "cases_only_in_candidate", "cases_only_in_candidate_ids", "case_attrition_warning"]) {
      assertEqual(getIn(two, key), getIn(one, key), key);
    }
    assertEqual(getIn(two, "cases_only_in_candidate"), 6);
    assertEqual(getIn(two, "across_versions", "unchanged_no_baseline_verdict"), ids.slice(7, 13).map((id) => pd({ case_id: id, verdict: "fail" })));
    assertIn("6 with no pass or fail there", stderr);
  });

  test("a case moved into the holdout with no bump is counted and named in no file of the run (#372)", async () => {
    const base = await runAt(THEN, 1, [makeCase("c-0001"), wants("c-secret", "absent")]);
    const now = await runAt(NOW, 1, [makeCase("c-0001")], ["--baseline-verdicts", base.verdicts],
      { extra: { sealed_case_id_sha256: [sealedIdHash("c-secret")] } });
    assertEqual(now.rc, 0, now.stderr);
    const comparison = loads(readFileSync(join(now.dir, "comparison.json"), "utf8"));
    assertEqual([getIn(comparison, "cases_only_in_baseline"), getIn(comparison, "cases_only_in_baseline_ids"),
      getIn(comparison, "cases_only_in_baseline_now_sealed")], [1, [], 1]);
    for (const name of readdirSync(now.dir).filter((f) => isFile(join(now.dir, f)))) {
      assertNotIn("c-secret", readFileSync(join(now.dir, name), "utf8"), name);
    }
    assertNotIn("c-secret", now.stderr);
  });

  test("unchanged cases with no verdict now leave a comparison that says so, not a scorer error (#372)", async () => {
    const base = await runAt(THEN, 1, [makeCase("c-0001"), makeCase("c-0002")]);
    sw.set(healthOnly(() => [500, pd({ error: "down" }), {}]));
    const now = await runAt(NOW, 2, [makeCase("c-0001"), makeCase("c-0002")], ["--baseline-verdicts", base.verdicts],
      { execution: { timeout_s: 5, max_attempts: 1, backoff_s: [], infra_rate_abort: float(1), insecure_tls: false } });
    assertEqual(now.rc, 0, now.stderr);
    const comparison = loads(readFileSync(join(now.dir, "comparison.json"), "utf8"));
    assertEqual(getIn(comparison, "verdict"), "unscored");
    assertIn("nothing was compared", getIn(comparison, "reason"));
    assertNotIn("keep", comparison);
  });

  test("test_a_plugin_release_alone_leaves_the_baseline_comparable", async () => {
    // #38 (a): the plugin version is provenance. A baseline pinned under another release, at the same scoring
    // version, still diffs.
    const baseline = aBaseline({ manifest: { harness_version: "0.0.1" } });
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    const [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--baseline-verdicts", baseline] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const comparison = fx.read("comparison.json");
    assertEqual(getIn(comparison, "n"), 2);
    assertNotIn("comparability_warning", comparison);
    // Never optimize's holdout decision: the runner has no noise pair.
    assertIs(getIn(comparison, "noise_floor_applied"), false);
    assertIn("not the optimizer", getIn(comparison, "decision_scope"));
    const manifest = fx.read("manifest.yaml");
    assertEqual(getIn(manifest, "scoring_version"), tsConst("SCORING_VERSION"));
    assertEqual(getIn(manifest, "harness_version"), tsConst("HARNESS_VERSION"));
    assertEqual(getIn(fx.read("results.json"), "scoring_version"), tsConst("SCORING_VERSION"));
  });

  test("test_a_different_scoring_version_is_refused_before_any_spend", async () => {
    // #38 (b): a scoring change alters what a verdict means.
    const baseline = aBaseline({ manifest: { scoring_version: (tsConst("SCORING_VERSION") as number) + 1 } });
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const [rc, payload] = await fx.invoke(plan, { extraArgv: ["--baseline-verdicts", baseline] });
    assertEqual(rc, 2);
    const ours = tsConst("SCORING_VERSION") as number;
    assertIn(`scoring_version: baseline ${ours + 1}, this run ${ours}`, getIn(payload, "error"));
    assertFalse(existsSync(fx.outDir()));
    assertEqual([...fx.app.calls], []);
  });

  test("test_a_scoring_1_baseline_is_refused_and_told_how_to_re_pin", async () => {
    // 0.5.0 moved SCORING_VERSION to 2, 0.6.0 to 3, the next release to 4: what a user with an older baseline sees.
    const baseline = aBaseline({ manifest: { scoring_version: 1, harness_version: "0.4.1" } });
    const repin = "Runs of two scoring versions never compare: run `regression` again with this evalup, without a " +
      "baseline, then pin it (evalup pin-baseline reports/<run-id>).";
    let [rc, payload] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl), { extraArgv: ["--baseline-verdicts", baseline] });
    assertEqual(rc, 2);
    assertIn("scoring_version: baseline 1, this run 4. ", getIn(payload, "error"));
    assertTrue((getIn(payload, "error") as string).endsWith(repin), dumps(payload));
    // A k or dataset mismatch alone says nothing about re-scoring.
    [rc, payload] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl, null, { k: 3 }),
      { extraArgv: ["--baseline-verdicts", aBaseline({ runId: "smoke-20260907T130000Z" })] });
    assertEqual(rc, 2);
    assertNotIn("Runs of two scoring versions", getIn(payload, "error"));
    // The holdout has its own way back: a new noise pair, not a pin.
    const champion = aBaseline({ runId: "holdout-20260907T120000Z", manifest: { scoring_version: 1, selecting_split: "holdout" } });
    [rc, payload] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { split: ["holdout"] })],
      { mode: "holdout", selecting_split: "holdout", run_id: "holdout-20260908T120000Z" }),
      { extraArgv: ["--baseline-verdicts", champion] });
    assertEqual(rc, 2);
    assertIn("measure a new noise pair on the unedited app", getIn(payload, "error"));
    assertNotIn("pin-baseline", getIn(payload, "error"));
    assertEqual([...fx.app.calls], []);
  });

  test("test_a_baseline_older_than_scoring_version_is_refused_not_crashed", async () => {
    // #38 (c): a manifest written before the field existed is keyed on the scoring version its release implies.
    // 0.1.0 is the one release that wrote runs without the field, and it scored at 1.
    const baseline = aBaseline({ drop: ["scoring_version"], manifest: { harness_version: "0.1.0" } });
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--baseline-verdicts", baseline] });
    assertEqual(rc, 2, proc.stdout + proc.stderr);
    assertNotIn("Traceback", proc.stderr);
    assertIn("scoring_version: baseline 1 (inferred from harness_version '0.1.0'), this run 4", getIn(payload, "error"));
    assertIn("evalup pin-baseline", getIn(payload, "error"));
    assertIn("predates scoring_version", getIn(payload, "comparability_warning"));
  });

  test("test_an_old_baseline_at_another_release_is_still_refused", async () => {
    // The fallback is the OLD rule, not no rule.
    const baseline = aBaseline({ drop: ["scoring_version"], manifest: { harness_version: "0.0.1" } });
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const [rc, payload] = await fx.invoke(plan, { extraArgv: ["--baseline-verdicts", baseline] });
    assertEqual(rc, 2);
    assertIn("harness_version: baseline '0.0.1'", getIn(payload, "error"));
    assertIn("predates scoring_version", getIn(payload, "comparability_warning"));
  });

  test("test_a_malformed_baseline_version_is_refused_not_crashed", async () => {
    // #38: `true == 1` used to make a bool scoring_version comparable to scoring 1, and an unhashable
    // harness_version raised TypeError. Python re-ran setUp() for each subTest: a fresh state directory each time.
    const kws: { drop?: string[]; manifest: Record<string, unknown>; label: string }[] = [
      { manifest: { scoring_version: true }, label: "scoring_version='True'" },
      { manifest: { scoring_version: "1" }, label: `scoring_version="'1'"` },
      { drop: ["scoring_version"], manifest: { harness_version: [] }, label: "drop=\"('scoring_version',)\", harness_version='[]'" },
      { drop: ["scoring_version"], manifest: { harness_version: {} }, label: "drop=\"('scoring_version',)\", harness_version='{}'" },
    ];
    await subTests((kw: (typeof kws)[number]) => kw.label, kws, async (kw) => {
      const state = freshState("kw");
      const baseline = aBaseline({ state, manifest: kw.manifest, ...(kw.drop ? { drop: kw.drop } : {}) });
      const plan = makePlan(state, fx.app.baseUrl);
      const out = join(state, "reports", RUN_ID);
      const [rc, payload, proc] = await fx.invoke(plan, { out, extraArgv: ["--baseline-verdicts", baseline] });
      assertEqual(rc, 2, proc.stdout + proc.stderr);
      assertNotIn("Traceback", proc.stderr);
      assertIn("malformed version field", getIn(payload, "error"));
      assertFalse(existsSync(out));
    });
  });

  test("test_a_holdout_run_against_a_non_holdout_baseline_is_refused", async () => {
    // The holdout split shares no case with any other selection, so the pair has zero common ids -- refused before
    // the look is spent.
    const ledger = join(fx.state, "datasets", "holdout-looks.jsonl");
    let baseline = aBaseline({ manifest: { selecting_split: "full" } });
    let plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { split: ["holdout"] })],
      { run_id: "holdout-20260908T120000Z", mode: "holdout", selecting_split: "holdout" });
    let [rc, payload] = await fx.invoke(plan, { out: fx.outDir("holdout-20260908T120000Z"),
      extraArgv: ["--baseline-verdicts", baseline] });
    assertEqual(rc, 2);
    assertIn("selecting_split: baseline 'full', this run 'holdout'", getIn(payload, "error"));
    assertFalse(existsSync(ledger), "no look may be spent");
    assertEqual([...fx.app.calls], []);
    // And the reverse: a regression-style run against a holdout run (a fresh state, as Python's second setUp()).
    const state = freshState("reverse");
    baseline = aBaseline({ state, manifest: { selecting_split: "holdout" } });
    plan = makePlan(state, fx.app.baseUrl);
    [rc, payload] = await fx.invoke(plan, { out: join(state, "reports", RUN_ID),
      extraArgv: ["--baseline-verdicts", baseline] });
    assertEqual(rc, 2);
    assertIn("selecting_split: baseline 'holdout'", getIn(payload, "error"));
  });

  test("test_a_smoke_run_against_a_full_baseline_is_still_paired", async () => {
    // Only the holdout boundary is refused: smoke vs a regression baseline intersects case ids, as it always has.
    const baseline = aBaseline({ manifest: { selecting_split: "full" } });
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    const [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--baseline-verdicts", baseline] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
  });

  test("test_a_baseline_without_its_manifest_is_refused", async () => {
    // Version equality and the k-match are the comparison's rules, and there is nowhere else to read them from.
    const loose = join(fx.tmp, "verdicts_for_stats.jsonl");
    writeFileSync(loose, '{"case_id": "c-0001", "verdict": "pass"}\n');
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const [rc, payload] = await fx.invoke(plan, { extraArgv: ["--baseline-verdicts", loose] });
    assertEqual(rc, 2);
    assertIn("must sit beside its run's manifest.yaml", getIn(payload, "error"));
  });
});

describe("TestVerify", () => {
  // §1/§9: --verify re-asserts completeness over an existing run dir, with no plan, no app calls, no scoring and no
  // writes.
  const fx = runnerFixture(healthOnly(okResponder));

  test("test_a_run_missing_its_verdict_rollups_is_incomplete", async () => {
    // THE audit finding, as a test. The hand-orchestrated runs this engine replaced looked finished and had no
    // verdicts.jsonl and no verdicts_for_stats.jsonl -- so stats had nothing to pair and they could never be a
    // baseline. Nothing failed and nothing warned at the time. --verify must exit 6 and name both files, and name ONLY
    // those two: everything else is complete, which is exactly why the gap stayed invisible.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    let [rc, payload, proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    for (const name of ["verdicts.jsonl", "verdicts_for_stats.jsonl"]) unlinkSync(join(fx.outDir(), name));

    [rc, payload, proc] = await verify(fx.outDir());
    assertEqual(rc, 6, proc.stdout + proc.stderr);
    assertEqual([...(getIn(payload, "missing_artifacts") as string[])].sort(),
      ["verdicts.jsonl", "verdicts_for_stats.jsonl"]);
  });

  test("test_verify_passes_a_complete_run", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    let [rc, payload, proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    [rc, payload, proc] = await verify(fx.outDir());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(payload, "missing_artifacts"), []);
  });

  test("test_verify_names_a_deleted_per_case_artifact", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    await fx.invoke(plan);
    unlinkSync(join(fx.outDir(), "cases", "c-0001", "expect.json"));
    const [rc, payload] = await verify(fx.outDir());
    assertEqual(rc, 6);
    assertIn("cases/c-0001/expect.json", getIn(payload, "missing_artifacts"));
  });

  test("test_verify_catches_a_doctored_verdicts_file", async () => {
    // §9(c) check 3: the derived file must agree with the case dirs.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    await fx.invoke(plan);
    const rows = fx.jsonl("verdicts.jsonl");
    writeFileSync(join(fx.outDir(), "verdicts.jsonl"), dumps(rows[0]) + "\n");
    const [rc, payload] = await verify(fx.outDir());
    assertEqual(rc, 6);
    const missing = getIn(payload, "missing_artifacts") as string[];
    assertTrue(missing.some((item) => item.includes("c-0002")), pyRepr(missing));
  });

  test("test_verify_needs_a_directory", async () => {
    const [rc, payload] = await verify(join(fx.tmp, "nope"));
    assertEqual(rc, 2);
    assertIn("not a directory", getIn(payload, "error"));
  });
});

describe("TestUnscorableLayersNameOnlyKeys", () => {
  // A row's name used as a matrix key switches nothing -- the linter warns not_a_matrix_key -- so the row still scores
  // and must not be reported as NOT scored beside the very verdicts it produced.
  const fx = runnerFixture(healthOnly(okResponder));

  test("test_a_row_name_in_the_matrix_is_not_listed", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "capability_matrix", "answer", { enabled: false, blocked_by: "meant answer_quality" });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layers = getIn(fx.read("cases", "c-0001", "verdict.json"), "layers");
    assertEqual(getIn(layers, "answer", "verdict"), "pass");
    const summary = getIn(fx.read("results.json"), "summary");
    assertNotIn("answer", getIn(summary, "unscorable_layers"));
    assertIn("trajectory", getIn(summary, "unscorable_layers"));
  });
});

describe("TestResultPatternIsBounded", () => {
  // invocation.result_pattern is the author's regex over the model's text, run in the runner's own process: `(a+)+$`
  // against a near-miss hung the whole run. It gets the scorers' watchdog, and a timeout is a missing actual, not a
  // hang.
  const fx = runnerFixture(healthOnly(() => [200, pd({ message: "a".repeat(40) + "!" }), {}]));

  test("test_a_backtracking_pattern_times_out_as_missing", async () => {
    const c = makeCase("c-0001", { expect: { http: { status: 200 }, result: { scalar: 7 } } });
    const plan = makePlan(fx.state, fx.app.baseUrl, [c]);
    setIn(plan, "adapter", "invocation", "result_pattern", String.raw`(a+)+$`);
    const started = Date.now() / 1000;
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertLess(Date.now() / 1000 - started, 30);
    const actual = fx.read("cases", "c-0001", "actual.json");
    assertTrue(getIn(actual, "missing"));
    assertIn("did not finish", getIn(actual, "reason"));
  }, 60_000);
});

describe("TestTraceIdShape", () => {
  // The trace id as the app hands it back: any header case, and only a string.
  const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
  let traceField: JsonValue = TRACE_ID;
  const fx = runnerFixture((): FakeReply =>
    // Go's net/http canonicalises the name to `Traceparent`.
    [200, pd({ message: "ok", traceId: traceField }), { Traceparent: `00-${TRACE_ID}-00f067aa0ba902b7-01` }]);
  const spansPath = (): string => join(fx.tmp, "spans.json");

  beforeEach(() => {
    writeFileSync(spansPath(), dumps(otlp([span(TRACE_ID, "aaaaaaaaaaaaaaa1", "invoke_agent", "units")])));
  });

  const tracedPlan = (correlation: string): Plan => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "traces", {
      source: "otlp-file", convention: "gen_ai",
      correlation, location: spansPath(),
      completeness: { quiescence_ms: 10, max_wait_s: 2 } });
    setIn(plan, "adapter", "invocation", "health_check", { method: "POST", path: "/api/chat/ask", expect_status: [200] });
    return plan;
  };

  test("test_a_capitalised_traceparent_echo_joins", async () => {
    // RFC 9110 §5.1: field names are case-insensitive, and W3C Trace Context says a receiver MUST accept any case.
    const [rc, , proc] = await fx.invoke(tracedPlan("traceparent-echo"));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertTrue(getIn(fx.read("manifest.yaml"), "traces", "collected"));
    assertTrue(isFile(join(fx.outDir(), "cases", "c-0001", "trace.json")));
  });

  test("test_a_numeric_trace_id_is_no_trace_id_not_a_crash", async () => {
    traceField = 12345;
    fx.addCleanup(() => {
      traceField = TRACE_ID;
    });
    const [rc, payload, proc] = await fx.invoke(tracedPlan("response-field:traceId"));
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertIn("a non-empty string", getIn(payload, "error"));
  });
});

/** Append one line to `target` after `delayS` (below 0: now, before the reply); a late timer may fire after the test
 * removed its tmp dir. */
function exportLater(target: string, line: string, delayS: number): void {
  if (delayS < 0) return appendFileSync(target, line + "\n");
  setTimeout(() => {
    try {
      appendFileSync(target, line + "\n");
    } catch {
      // the test is over and its tmp dir gone
    }
  }, delayS * 1000);
}

describe("TestPreflightJoinWaits", () => {
  // §4.4's join on a real exporter: the health check's span reaches the store AFTER the response (#17/#39 live proof,
  // 2026-11-29). Checked at once, every asynchronous exporter failed pre-flight with exit 3.
  const TRACE_ID = "5bf92f3577b34da6a3ce929d0e0e4737";
  let delayS: number | null = 0.6;
  let spansPath = "";
  const fx = runnerFixture((): FakeReply => {
    if (delayS !== null) {
      exportLater(spansPath, dumps(otlp([span(TRACE_ID, "aaaaaaaaaaaaaaa1", "invoke_agent", "units")])), delayS);
    }
    return [200, pd({ message: "ok" }), { traceparent: `00-${TRACE_ID}-00f067aa0ba902b7-01` }];
  });

  beforeEach(() => {
    spansPath = join(fx.tmp, "spans.jsonl");
    writeFileSync(spansPath, "");
  });

  const tracedPlan = (maxWaitS: number): Plan => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "traces", {
      source: "otlp-file", convention: "gen_ai",
      correlation: "traceparent-echo", location: spansPath,
      completeness: { quiescence_ms: 10, max_wait_s: maxWaitS } });
    setIn(plan, "adapter", "invocation", "health_check", { method: "POST", path: "/api/chat/ask", expect_status: [200] });
    return plan;
  };

  test("test_a_trace_that_lands_after_the_response_joins", async () => {
    const [rc, , proc] = await fx.invoke(tracedPlan(5));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertTrue(getIn(fx.read("manifest.yaml"), "traces", "collected"));
  });

  test("test_a_trace_that_never_lands_exits_3_after_max_wait", async () => {
    delayS = null;
    fx.addCleanup(() => {
      delayS = 0.6;
    });
    const started = Date.now() / 1000;
    const [rc, payload, proc] = await fx.invoke(tracedPlan(2));
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    // The runner starts in well under 2 s: an exit 3 on the first check would come back long before this.
    assertGreaterEqual(Date.now() / 1000 - started, 2);
    assertIn("max_wait_s (2 s)", getIn(payload, "error"));
    assertNotIn("the store names this id", getIn(payload, "error"));
  });

  test("test_a_store_that_only_mentions_the_trace_says_what_was_found", async () => {
    // Another trace's span links to the health check's, and its own spans sit under a key evalup does not read.
    // The join fails, and the message says the id is there but not on a span, not only that nothing arrived.
    delayS = null;
    fx.addCleanup(() => {
      delayS = 0.6;
    });
    const linked = span("6bf92f3577b34da6a3ce929d0e0e4738", "ddddddddddddddd1", "chat", "x");
    linked.set("links", [pd({ traceId: TRACE_ID, spanId: "aaaaaaaaaaaaaaa1" })]);
    const old = pd({ resourceSpans: [{ instrumentationLibrarySpans: [{ spans: [span(TRACE_ID, "aaaaaaaaaaaaaaa1", "chat", "m")] }] }] });
    writeFileSync(spansPath, dumps(otlp([linked])) + "\n" + dumps(old) + "\n");
    const [rc, payload, proc] = await fx.invoke(tracedPlan(1));
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertIn("max_wait_s (1 s): the store names this id, but on no span evalup reads", getIn(payload, "error"));
  });
});

describe("TestOneWaitPerCase", () => {
  // #17 item 1: a single-turn case sends its k repeats back to back, waits for the store ONCE, then scores each repeat
  // on its own trace id. Each send exports its spans late (as a real exporter does) and names a different tool, so a
  // repeat scored on another's trace would show.
  const TOOLS = ["list_invoices", "delete_invoice", "list_invoices"];
  // failCases fails every case call with failStatus; failFirst fails only that many, counted from the first.
  const DEFAULTS = { QUIET_MS: 1500, exportDelayS: 0.2, loseCaseTraces: false, failCases: false, failStatus: 500,
    failFirst: 0 };
  const cls = { ...DEFAULTS };
  let sent: [number, string, string][] = [];
  let spansPath = "";
  const fx = runnerFixture((path): FakeReply => {
    const traceId = randomBytes(16).toString("hex");
    const spans = [span(traceId, "aaaaaaaaaaaaaaa1", "invoke_agent", "units")];
    if (path !== "/health") {
      const tool = TOOLS[sent.length % TOOLS.length] as string;
      sent.push([Date.now() / 1000, traceId, tool]);
      spans.push(span(traceId, "aaaaaaaaaaaaaaa2", "execute_tool", tool));
    }
    if (path === "/health" || !cls.loseCaseTraces) exportLater(spansPath, dumps(otlp(spans)), cls.exportDelayS);
    const failed = path !== "/health" && (cls.failCases || sent.length <= cls.failFirst);
    // A failing app lists its call in the body too, for a `traces.source: response` run; a store-read run ignores it.
    const body = failed ? pd({ message: "ok", tool_calls: [{ name: "list_invoices", arguments: "{}" }] }) : pd({ message: "ok" });
    return [failed ? cls.failStatus : 200, body, { traceparent: `00-${traceId}-00f067aa0ba902b7-01` }];
  });

  /** set_class: change the class's values for this test only. */
  const setClass = (values: Partial<typeof DEFAULTS>): void => {
    Object.assign(cls, values);
    fx.addCleanup(() => Object.assign(cls, DEFAULTS));
  };

  beforeEach(() => {
    spansPath = join(fx.tmp, "spans.jsonl");
    writeFileSync(spansPath, "");
    sent = [];
  });

  const tracedPlan = (k = 3, maxWaitS = 10): Plan => {
    const c = makeCase("c-0001");
    setIn(c, "expect", "tools", { subset: ["list_invoices"], forbidden: ["delete_invoice"] });
    const plan = makePlan(fx.state, fx.app.baseUrl, [c], { k });
    setIn(plan, "adapter", "traces", {
      source: "otlp-file", convention: "gen_ai",
      correlation: "traceparent-echo", location: spansPath,
      completeness: { quiescence_ms: cls.QUIET_MS, max_wait_s: maxWaitS } });
    setIn(plan, "adapter", "invocation", "health_check", { method: "POST", path: "/health", expect_status: [200] });
    setIn(plan, "capability_matrix", "trajectory", { enabled: true });
    return plan;
  };

  test("test_each_repeat_is_scored_on_its_own_trace", async () => {
    const [rc, , proc] = await fx.invoke(tracedPlan());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(sent.length, 3);
    await subTests((c: [number, [number, string, string]]) => `repeat=${c[0]}`,
      sent.map((s, i): [number, [number, string, string]] => [i + 1, s]), ([n, [, traceId, tool]]) => {
        const repeat = join(fx.outDir(), "cases", "c-0001", "repeats", String(n));
        const response = loads(readFileSync(join(repeat, "response.json"), "utf8"));
        assertEqual(getIn(response, "trace_id"), traceId);
        const layers = getIn(loads(readFileSync(join(repeat, "verdict.json"), "utf8")), "layers");
        const trajectory = getIn(layers, "trajectory");
        assertEqual(getIn(trajectory, "detail", "observed"), [tool]);
        assertEqual(getIn(trajectory, "verdict"), tool === "delete_invoice" ? "fail" : "pass");
      });
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual((getIn(verdict, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict")), ["pass", "fail", "pass"]);
  });

  test("test_the_repeats_are_sent_before_the_one_wait", async () => {
    // Waiting per repeat put >= QUIET_MS (here 3 s) between sends; back to back they are milliseconds apart, so 2 s is
    // load headroom.
    setClass({ QUIET_MS: 3000 });
    const [rc, , proc] = await fx.invoke(tracedPlan());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const times = sent.map(([at]) => at);
    const gaps = times.slice(1).map((later, i) => later - (times[i] as number));
    assertLess(Math.max(...gaps), 2.0, pyRepr(gaps));
  });

  test("test_a_batch_later_than_the_quiet_window_still_scores", async () => {
    // A batch exporter flushing after quiescence_ms: a store quiet at nothing must not end the shared wait, or every
    // repeat would be infra_incomplete where k waits of their own scored repeats 2..k.
    setClass({ QUIET_MS: 300, exportDelayS: 1.5 });
    const [rc, , proc] = await fx.invoke(tracedPlan());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual((getIn(verdict, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict")), ["pass", "fail", "pass"]);
  });

  test("test_a_lone_request_waits_for_a_late_trace_too", async () => {
    // #304: at k = 1 the wait ended at a store quiet without this trace, so the case was infra_incomplete.
    setClass({ QUIET_MS: 300, exportDelayS: 1.5 });
    const [rc, , proc] = await fx.invoke(tracedPlan(1));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual([getIn(verdict, "verdict"), getIn(verdict, "trace", "unsettled")], ["pass", false]);
    assertEqual(getIn(fx.read("results.json"), "summary", "unsettled_traces"), 0);
  });

  test("test_other_traffic_in_the_store_does_not_keep_a_settled_trace_waiting", async () => {
    // #336: something else writes to the store all along, so the file never goes quiet. The awaited trace's own
    // lines do: it is scored as soon as they have been still for the window, and nothing is flagged.
    setClass({ QUIET_MS: 500 });
    const other = dumps(otlp([span("6bf92f3577b34da6a3ce929d0e0e4738", "bbbbbbbbbbbbbbb1", "chat", "x")])) + "\n";
    const noise = setInterval(() => existsSync(spansPath) && appendFileSync(spansPath, other), 100);
    fx.addCleanup(() => clearInterval(noise));
    const started = Date.now() / 1000;
    const [rc, , proc] = await fx.invoke(tracedPlan(1, 20));
    clearInterval(noise);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual([getIn(verdict, "verdict"), getIn(verdict, "trace", "unsettled")], ["pass", false]);
    assertEqual(getIn(fx.read("results.json"), "summary", "unsettled_traces"), 0);
    // Far short of max_wait_s, which the whole-file wait ran to.
    assertLess(Date.now() / 1000 - started, 12);
  });

  test("test_a_trace_never_seen_quiet_on_a_short_limit_is_flagged_never_rescored", async () => {
    // max_wait_s below the quiet window: no whole window can be seen. A trace there from the first look and never
    // seen to change is scored at max_wait_s, and the verdict, the summary, the gate and --verify all say how it
    // was read.
    setClass({ QUIET_MS: 5000, exportDelayS: -1 });
    const [rc, , proc] = await fx.invoke(tracedPlan(1, 1));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    // Pre-flight says so before any case is sent, and does not refuse.
    assertIn("WARNING: traces.completeness.max_wait_s (1 s) is not above quiescence_ms (5000 ms)", proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual([getIn(verdict, "verdict"), getIn(verdict, "trace", "unsettled")], ["pass", true]);
    assertEqual(getIn(fx.read("results.json"), "summary", "unsettled_traces"), 1);
    const gate = await run([...cli(join(SCRIPTS, "gate.ts")), fx.outDir()]);
    assertEqual(gate.code, 0, gate.stdout);
    assertIn("1 case(s) had a trace read at max_wait_s that was never seen quiet for a whole quiescence_ms", gate.stdout);
    const path = join(fx.outDir(), "results.json");
    const results = loads(readFileSync(path, "utf8"));
    setIn(results, "summary", "unsettled_traces", 0);
    writeFileSync(path, dumps(results));
    const [code, , checked] = await verify(fx.outDir());
    assertEqual(code, 6);
    assertIn("unsettled_traces", checked.stdout);
  });

  /** A runner with only what the trace wait reads, on a store this test writes. */
  const waiter = (source: string, location: string, quietMs: number, maxWaitS: number): Runner => {
    const runner = Object.create(Runner.prototype) as Runner;
    runner.adapter = pd({ traces: { completeness: { quiescence_ms: quietMs, max_wait_s: maxWaitS } } }) as typeof runner.adapter;
    runner.traceState = pd({ source, collected: true, location });
    runner.storeLocation = location;
    runner.watched = new Map();
    return runner;
  };
  const lineOf = (traceId: string, spanId: string, tool = "units"): string =>
    dumps(otlp([span(traceId, spanId, "execute_tool", tool)])) + "\n";

  test("test_each_awaited_trace_is_judged_on_its_own_lines", async () => {
    // Of two awaited traces one is lost, so the wait runs to max_wait_s (2 s). `t` was still for a whole window
    // (0.8 s): settled. `g` grew at 1.5 s, inside the last window with 0.3 s to spare either way: changing. Another
    // trace's lines moving all along change neither.
    const store = join(fx.tmp, "own.jsonl");
    writeFileSync(store, lineOf("t", "aaaaaaaaaaaaaaa1") + lineOf("g", "aaaaaaaaaaaaaaa1"));
    const grow = setTimeout(() => appendFileSync(store, lineOf("g", "aaaaaaaaaaaaaaa2")), 1500);
    const noise = setInterval(() => appendFileSync(store, lineOf("other", "bbbbbbbbbbbbbbb1")), 50);
    fx.addCleanup(() => (clearTimeout(grow), clearInterval(noise)));
    const runner = waiter("otlp-file", store, 800, 2);
    assertFalse(await runner.waitForQuiescence(store, ["t", "g", "lost"]));
    clearInterval(noise);
    assertEqual(["t", "g", "lost"].map((id) => runner.traceStanding(id)), ["settled", "changing", "absent"]);
  });

  test("test_a_trace_that_lands_after_the_last_look_is_not_scored", async () => {
    // The wait ended without this trace; its first span landed after the last look, so nothing says the rest is
    // there. What is scored is what the wait saw (#336; before, the read took it and flagged it).
    for (const k of [1, 2]) {
      const store = join(fx.tmp, `late${k}.jsonl`);
      writeFileSync(store, "");
      const runner = waiter("otlp-file", store, 50, 0.3);
      const wait = runner.waitForQuiescence.bind(runner);
      runner.waitForQuiescence = async (...args) => {
        const quiet = await wait(...args);
        appendFileSync(store, lineOf("t0", "aaaaaaaaaaaaaaa1"));
        return quiet;
      };
      const records = Array.from({ length: k }, (_, i) =>
        pd({ response: { trace_id: `t${i}`, body: null, answer: "ok" }, error: null }));
      const settled = await runner.settleStore(records);
      const [, collected, reason] = await runner.scratchFor(records[0] as PyDict<unknown>, [], true, null, settled);
      assertFalse(collected, `k=${k}`);
      assertIn("after max_wait_s", reason);
      assertIs((records[0] as PyDict<unknown>).get("trace_unsettled"), false);
    }
  });

  test("test_a_mention_of_the_id_is_not_the_trace", () => {
    // #336: a span link from another trace, or a log record, names the id. Neither is a span of it.
    const linked = span("other", "bbbbbbbbbbbbbbb1", "chat", "x");
    linked.set("links", [pd({ traceId: "wanted", spanId: "aaaaaaaaaaaaaaa1" })]);
    const log = dumps(pd({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ traceId: "wanted", body: { stringValue: "hi" } }] }] }] }));
    const store = join(fx.tmp, "mention.jsonl");
    writeFileSync(store, dumps(otlp([linked])) + "\n" + log + "\n");
    assertFalse(Runner.fileHasTrace(store, "wanted"));
    assertTrue(Runner.fileHasTrace(store, "other"));
    appendFileSync(store, lineOf("wanted", "aaaaaaaaaaaaaaa1"));
    assertTrue(Runner.fileHasTrace(store, "wanted"));
    // One pretty-printed document, not JSON Lines: parsed whole.
    writeFileSync(store, dumps(otlp([linked, span("wanted", "aaaaaaaaaaaaaaa1", "chat", "m")]), { indent: 2 }));
    assertTrue(Runner.fileHasTrace(store, "wanted"));
    assertFalse(Runner.fileHasTrace(store, "absent"));
    // Text that cannot be parsed may be the trace: it is there, and normalize-trace says it cannot be read (#299).
    writeFileSync(store, "not json wanted");
    assertTrue(Runner.fileHasTrace(store, "wanted"));
    writeFileSync(store, dumps(otlp([span("other", "bbbbbbbbbbbbbbb1", "chat", "x")])) + "\n" + '{"resourceSpans": [{"wanted"');
    assertTrue(Runner.fileHasTrace(store, "wanted"));
  });

  test("test_a_failed_lone_call_does_not_wait_for_a_trace", async () => {
    // As at k > 1: a 5xx may never export one, and its case is infra_error either way.
    setClass({ QUIET_MS: 100, loseCaseTraces: true, failCases: true });
    const plan = tracedPlan(1, 20);
    plan.set("execution", ONE_ATTEMPT());
    const started = Date.now() / 1000;
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertLess(Date.now() / 1000 - started, 15);
    assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "verdict"), "infra_error");
  });

  test("test_a_call_that_failed_every_attempt_reads_no_trace_and_the_run_is_whole", async () => {
    // A 5xx or a 408 (#327) on every attempt, with the call's trace in the store. The trace was copied and never
    // normalized, so the case claimed a collected trace without its trajectory.json: the run was `incomplete`, exit 6,
    // and --verify refused the directory. A failed call reads no trace, as a failed turn reads none.
    // The same for a trace built from the reply's own tool calls (`source: response`).
    await subTests((c: [number, number, string]) => `status=${c[0]} k=${c[1]} source=${c[2]}`,
      [[500, 1, "otlp-file"], [408, 1, "otlp-file"], [500, 3, "otlp-file"], [408, 3, "otlp-file"],
        [408, 1, "response"], [500, 3, "response"]] as [number, number, string][], async ([status, k, source]) => {
        setClass({ QUIET_MS: 300, exportDelayS: -1, failCases: true, failStatus: status });
        sent = [];
        writeFileSync(spansPath, "");
        rmSync(fx.outDir(), { recursive: true, force: true });
        const planOf = (): Plan => {
          const plan = tracedPlan(k, 5);
          if (source === "response") setIn(plan, "adapter", "traces", { source: "response" });
          return plan;
        };
        const [rc, , proc] = await fx.invoke(planOf());
        assertEqual(rc, 0, proc.stdout + proc.stderr);
        const verdict = fx.read("cases", "c-0001", "verdict.json");
        assertEqual(getIn(verdict, "verdict"), "infra_error");
        assertEqual(getIn(verdict, "repeated_5xx"), { status, attempts: 2 * k });
        for (const name of ["http", "trajectory"]) {
          assertEqual(getIn(verdict, "layers", name, "verdict"), "infra_error", name);
        }
        // As when the failed call exported no trace: loops applies only to a trace that was read.
        assertEqual(getIn(verdict, "layers", "loops", "verdict"), "n/a");
        assertEqual([getIn(verdict, "trace", "expected"), getIn(verdict, "trace", "collected")], [true, false]);
        assertIn(`the app call failed (HTTP ${status}), so its trace was not read`, getIn(verdict, "trace", "reason"));
        for (const name of ["trace.json", "trajectory.json"]) {
          assertFalse(existsSync(join(fx.outDir(), "cases", "c-0001", name)), name);
        }
        const results = fx.read("results.json");
        assertEqual(getIn(results, "summary", "status"), "ok");
        assertEqual([getIn(results, "summary", "infra_errors"), getIn(results, "summary", "passes"),
          getIn(results, "summary", "failures")], [1, 0, 0]);
        const [code, , checked] = await verify(fx.outDir());
        assertEqual(code, 0, checked.stdout + checked.stderr);
        const gate = await run([...cli(join(SCRIPTS, "gate.ts")), fx.outDir()]);
        assertEqual(gate.code, 1, gate.stdout + gate.stderr);
        assertIn("1 infra case(s) got the same 5xx or 408 on every attempt", gate.stdout);
        // The other readers of a run directory take it too.
        const wait = await run([...cli(join(SCRIPTS, "wait_run.ts")), fx.outDir(), "--timeout-s", "30"]);
        assertEqual([wait.code, getIn(loads(wait.stdout), "status")], [0, "ok"], wait.stdout + wait.stderr);
        const history = await run([...cli(join(SCRIPTS, "run_history.ts")), join(fx.state, "reports")]);
        assertEqual(history.code, 0, history.stdout + history.stderr);
        const [resumed, , again] = await fx.invoke(planOf(), { extraArgv: ["--resume"] });
        assertEqual(resumed, 0, again.stdout + again.stderr);
        assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "verdict"), "infra_error");
        assertEqual((await verify(fx.outDir()))[0], 0);
      });
  });

  test("test_one_failed_repeat_of_k_leaves_the_others_scored_on_their_traces", async () => {
    // Repeat 1 fails both its attempts; repeats 2 and 3 answer and are scored on their own traces.
    setClass({ QUIET_MS: 300, exportDelayS: -1, failFirst: 2, failStatus: 408 });
    const [rc, , proc] = await fx.invoke(tracedPlan(3, 5));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual((getIn(verdict, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict")), ["infra_error", "pass", "pass"]);
    const first = join(fx.outDir(), "cases", "c-0001", "repeats", "1");
    assertFalse(existsSync(join(first, "trace.json")));
    const [code, , checked] = await verify(fx.outDir());
    assertEqual(code, 0, checked.stdout + checked.stderr);
  });

  test("test_a_408_that_answers_on_a_later_attempt_is_scored_on_its_settled_trace", async () => {
    await subTests("status", [408, 500], async (status) => {
      setClass({ QUIET_MS: 300, exportDelayS: -1, failFirst: 1, failStatus: status });
      sent = [];
      writeFileSync(spansPath, "");
      rmSync(fx.outDir(), { recursive: true, force: true });
      const [rc, , proc] = await fx.invoke(tracedPlan(1, 5));
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      const verdict = fx.read("cases", "c-0001", "verdict.json");
      // The second call names delete_invoice, the forbidden tool: its own trace is what is scored.
      assertEqual([getIn(verdict, "verdict"), getIn(verdict, "layers", "trajectory", "verdict")], ["fail", "fail"]);
      assertEqual([getIn(verdict, "trace", "collected"), getIn(verdict, "trace", "unsettled")], [true, false]);
      assertEqual(getIn(fx.read("cases", "c-0001", "response.json"), "attempts"), 2);
      assertTrue(isFile(join(fx.outDir(), "cases", "c-0001", "trajectory.json")));
      const [code, , checked] = await verify(fx.outDir());
      assertEqual(code, 0, checked.stdout + checked.stderr);
    });
  });

  test("test_the_default_quiet_window_outlasts_the_sdk_batch_delay", async () => {
    // #304: OTel SDKs hold a span up to 5 s, so at 3 s a second exporter's flush landed after the read. An explicit
    // value stands.
    const plan = tracedPlan(1);
    setIn(plan, "adapter", "traces", "completeness", { max_wait_s: 10 });
    const [, unset, said] = await fx.invoke(plan, { extraArgv: ["--dry-run"] });
    assertEqual(getIn(unset, "wait_floor_s"), 6);
    assertNotIn("is not above quiescence_ms", said.stderr);
    // A dry run warns of a limit no whole window fits in, equal included.
    setIn(plan, "adapter", "traces", "completeness", { max_wait_s: 6 });
    const [, , short] = await fx.invoke(plan, { extraArgv: ["--dry-run"] });
    assertIn("WARNING: traces.completeness.max_wait_s (6 s) is not above quiescence_ms (6000 ms)", short.stderr);
    setIn(plan, "adapter", "traces", "completeness", { quiescence_ms: 3000, max_wait_s: 10 });
    const [, set] = await fx.invoke(plan, { extraArgv: ["--dry-run"] });
    assertEqual(getIn(set, "wait_floor_s"), 3);
  });

  test("test_lost_traces_are_infra_after_max_wait_on_every_repeat", async () => {
    setClass({ QUIET_MS: 200, loseCaseTraces: true });
    const [rc, , proc] = await fx.invoke(tracedPlan(2, 2));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    await subTests((n: number) => `repeat=${n}`, [1, 2], (n) => {
      const repeat = join(fx.outDir(), "cases", "c-0001", "repeats", String(n));
      const layer = getIn(loads(readFileSync(join(repeat, "verdict.json"), "utf8")), "layers", "trajectory");
      assertEqual(getIn(layer, "verdict"), "infra_incomplete");
      assertIn("after max_wait_s", dumps(layer));
    });
  });

  test("test_dry_run_counts_one_wait_per_single_turn_case", async () => {
    const [rc, payload, proc] = await fx.invoke(tracedPlan(3), { extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(payload, "app_calls_planned"), 3);
    assertEqual(getIn(payload, "wait_floor_s"), cls.QUIET_MS / 1000.0);
  });
});

describe("TestChangingTrace", () => {
  // #336: a trace read at max_wait_s while its own spans were still landing. A span still to come was missed, so a
  // forbidden call could pass: nothing passes on it, and its case is infra_incomplete unless what was there already
  // fails it. Each call exports its trace
  // in batches, [seconds after the reply, the tool that batch names or null], per `schedules`.
  type Batch = [number, string | null];
  let schedules: Batch[][] = [];
  let answer = "ok";
  let linkFirst = false; // a span of another trace that links to the call's, written before the reply
  let sent = 0;
  let spansPath = "";
  const fx = runnerFixture((path): FakeReply => {
    const traceId = randomBytes(16).toString("hex");
    const root = span(traceId, "aaaaaaaaaaaaaaa1", "invoke_agent", "units");
    if (path === "/health") {
      appendFileSync(spansPath, dumps(otlp([root])) + "\n");
    } else {
      if (linkFirst) {
        const linked = span("6bf92f3577b34da6a3ce929d0e0e4738", "ddddddddddddddd1", "chat", "x");
        linked.set("links", [pd({ traceId, spanId: "aaaaaaaaaaaaaaa1" })]);
        appendFileSync(spansPath, dumps(otlp([linked])) + "\n");
      }
      const batches = schedules[Math.min(sent, schedules.length - 1)] as Batch[];
      sent += 1;
      batches.forEach(([delayS, tool], i) => {
        const spans = i === 0 ? [root] : [];
        spans.push(tool === null ? span(traceId, `bbbbbbbbbbbbbbb${i}`, "chat", "m")
          : span(traceId, `ccccccccccccccc${i}`, "execute_tool", tool));
        exportLater(spansPath, dumps(otlp(spans)), delayS);
      });
    }
    return [200, pd({ message: answer }), { traceparent: `00-${traceId}-00f067aa0ba902b7-01` }];
  });

  beforeEach(() => {
    spansPath = join(fx.tmp, "spans.jsonl");
    writeFileSync(spansPath, "");
    sent = 0;
    answer = "ok";
    linkFirst = false;
  });

  const tracedPlan = (k: number, quietMs: number, maxWaitS: number): Plan => {
    const c = makeCase("c-0001");
    setIn(c, "expect", "tools", { subset: ["list_invoices"], forbidden: ["delete_invoice"] });
    const plan = makePlan(fx.state, fx.app.baseUrl, [c], { k });
    setIn(plan, "adapter", "traces", {
      source: "otlp-file", convention: "gen_ai",
      correlation: "traceparent-echo", location: spansPath,
      completeness: { quiescence_ms: quietMs, max_wait_s: maxWaitS } });
    setIn(plan, "adapter", "invocation", "health_check", { method: "POST", path: "/health", expect_status: [200] });
    setIn(plan, "capability_matrix", "trajectory", { enabled: true });
    return plan;
  };
  // A batch every 0.6 s, so the trace is never still for the 1 s window before max_wait_s (2 s); the forbidden call
  // lands after it. The batches go on to 3 s and the call lands at 4.5 s, so a runner that starts its wait a second
  // late on a loaded machine still reads a growing trace without the call.
  const GROWING: Batch[] = [[-1, "list_invoices"], [0.6, null], [1.2, null], [1.8, null], [2.4, null], [3.0, null],
    [4.5, "delete_invoice"]];

  test("test_a_trace_still_growing_at_max_wait_is_infra_incomplete_never_a_pass", async () => {
    schedules = [GROWING];
    const [rc, , proc] = await fx.invoke(tracedPlan(1, 1000, 2));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "verdict"), "infra_incomplete");
    // The trace is kept, as it was read, and the verdict says how it was read.
    assertEqual([getIn(verdict, "trace", "collected"), getIn(verdict, "trace", "unsettled")], [true, true]);
    assertIn("still changing at max_wait_s (2 s)", getIn(verdict, "trace", "reason"));
    for (const name of ["trajectory", "loops"]) {
      const row = getIn(verdict, "layers", name);
      assertEqual(getIn(row, "verdict"), "infra_incomplete", name);
      assertIn("still changing at max_wait_s (2 s)", getIn(row, "reason"));
    }
    assertEqual(getIn(verdict, "layers", "answer", "verdict"), "pass", "the reply is still scored");
    assertTrue(isFile(join(fx.outDir(), "cases", "c-0001", "trace.json")));
    const summary = getIn(fx.read("results.json"), "summary");
    assertEqual([getIn(summary, "passes"), getIn(summary, "infra_errors"), getIn(summary, "unsettled_traces")], [0, 1, 1]);
    const [code, , checked] = await verify(fx.outDir());
    assertEqual(code, 0, checked.stdout);
    const gate = await run([...cli(join(SCRIPTS, "gate.ts")), fx.outDir()]);
    assertIn("1 case(s) had a trace read at max_wait_s that was never seen quiet for a whole quiescence_ms", gate.stdout);
    assertIn("anything else is infra_incomplete", gate.stdout);
  });

  // The forbidden call is in the first batch, and the trace keeps growing past max_wait_s.
  const GROWING_FAILED: Batch[] = [[-1, "delete_invoice"], [0.6, null], [1.2, null], [1.8, null], [2.4, null], [3.0, null]];

  test("test_a_failure_already_in_a_changing_trace_stays_a_fail", async () => {
    // A forbidden call seen is not undone by a span still to come: the app's failure is never hidden as infra. The
    // verdict, the summary, the gate and --verify say the trace was read unfinished.
    schedules = [GROWING_FAILED];
    const [rc, , proc] = await fx.invoke(tracedPlan(1, 1000, 2));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "verdict"), "fail");
    assertEqual([getIn(verdict, "trace", "collected"), getIn(verdict, "trace", "unsettled")], [true, true]);
    assertIn("still changing at max_wait_s (2 s)", getIn(verdict, "trace", "reason"));
    assertEqual(getIn(verdict, "layers", "trajectory", "verdict"), "fail");
    assertIn("delete_invoice", dumps(getIn(verdict, "layers", "trajectory")));
    // A row that passed on the unfinished trace is not a pass either.
    const loops = getIn(verdict, "layers", "loops");
    assertEqual(getIn(loops, "verdict"), "unscored");
    assertIn("still changing at max_wait_s", getIn(loops, "reason"));
    const summary = getIn(fx.read("results.json"), "summary");
    assertEqual([getIn(summary, "passes"), getIn(summary, "failures"), getIn(summary, "infra_errors"),
      getIn(summary, "unsettled_traces")], [0, 1, 0, 1]);
    const [code, , checked] = await verify(fx.outDir());
    assertEqual(code, 0, checked.stdout);
    const gate = await run([...cli(join(SCRIPTS, "gate.ts")), fx.outDir()]);
    assertIn("1 case(s) had a trace read at max_wait_s that was never seen quiet for a whole quiescence_ms", gate.stdout);
    assertIn("a fail on what was there stands", gate.stdout);
  });

  test("test_a_required_call_not_yet_landed_in_a_changing_trace_is_a_fail_as_before", async () => {
    // The known cost of keeping a fail: the required call was still to come. As before #336.
    schedules = [[[-1, null], [0.6, null], [1.2, null], [1.8, null], [2.4, null], [3.0, null], [4.5, "list_invoices"]]];
    const [rc, , proc] = await fx.invoke(tracedPlan(1, 1000, 2));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual([getIn(verdict, "verdict"), getIn(verdict, "trace", "unsettled")], ["fail", true]);
  });

  test("test_a_case_that_expects_nothing_of_its_trace_is_incomplete_too", async () => {
    // The loop check reads every collected trace, and a loop still to land is as missed as a forbidden call. (A
    // trace that never arrives leaves `loops` n/a, as before: there the check has nothing to read.)
    schedules = [GROWING];
    const plan = tracedPlan(1, 1000, 2);
    (getIn(plan, "cases", 0, "expect") as PyDict<unknown>).delete("tools");
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual([getIn(verdict, "verdict"), getIn(verdict, "layers", "loops", "verdict"),
      getIn(verdict, "layers", "trajectory", "verdict")], ["infra_incomplete", "infra_incomplete", "n/a"]);
    assertIn("still changing at max_wait_s", getIn(verdict, "layers", "loops", "reason"));
  });

  test("test_of_k_only_the_repeat_whose_trace_was_changing_is_incomplete", async () => {
    // One wait for the three (#17). Repeats 1 and 3 were still for a whole window and are scored; a settled
    // trace's fail is not hidden by the unfinished one beside it.
    schedules = [[[-1, "list_invoices"]], GROWING, [[-1, "list_invoices"]]];
    const [rc, , proc] = await fx.invoke(tracedPlan(3, 1000, 2));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual((getIn(verdict, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict")),
      ["pass", "infra_incomplete", "pass"]);
    assertEqual([getIn(verdict, "verdict"), getIn(verdict, "trace", "unsettled")], ["infra_incomplete", true]);

    rmSync(fx.outDir(), { recursive: true });
    sent = 0;
    schedules = [[[-1, "list_invoices"]], GROWING, [[-1, "delete_invoice"]]];
    await fx.invoke(tracedPlan(3, 1000, 2));
    const failed = fx.read("cases", "c-0001", "verdict.json");
    assertEqual((getIn(failed, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict")),
      ["pass", "infra_incomplete", "fail"]);
    assertEqual(getIn(failed, "verdict"), "fail");
  });

  test("test_of_k_a_failure_in_the_changing_trace_fails_its_repeat", async () => {
    // The failure is in the changing trace itself: that repeat fails, and so does the case.
    schedules = [[[-1, "list_invoices"]], GROWING_FAILED, [[-1, "list_invoices"]]];
    await fx.invoke(tracedPlan(3, 1000, 2));
    const seen = fx.read("cases", "c-0001", "verdict.json");
    assertEqual((getIn(seen, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict")), ["pass", "fail", "pass"]);
    assertEqual([getIn(seen, "verdict"), getIn(seen, "trace", "unsettled")], ["fail", true]);
    const [code, , checked] = await verify(fx.outDir());
    assertEqual(code, 0, checked.stdout);
  });

  test("test_a_reply_that_fails_still_fails_beside_a_changing_trace", async () => {
    // The app's failure is not hidden as infra: the answer needs no trace. The trace rows that passed are unscored,
    // with the reason, since rollUp puts infra_incomplete before a fail.
    schedules = [GROWING];
    const plan = tracedPlan(1, 1000, 2);
    setIn(plan, "cases", 0, "expect", "answer", { must_contain: ["refund issued"] });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "verdict"), "fail");
    assertEqual(getIn(verdict, "layers", "answer", "verdict"), "fail");
    const row = getIn(verdict, "layers", "trajectory");
    assertEqual(getIn(row, "verdict"), "unscored");
    assertIn("still changing at max_wait_s", getIn(row, "reason"));
    const [code, , checked] = await verify(fx.outDir());
    assertEqual(code, 0, checked.stdout);
  });

  test("test_a_slow_trace_that_settles_before_the_limit_scores_as_before", async () => {
    // Three batches 0.4 s apart, then still: each lands well inside the 1.5 s window the one before opened, so the
    // wait ends a quiet window after the last, far short of max_wait_s, and the forbidden call in it is read.
    schedules = [[[0.2, "list_invoices"], [0.6, null], [1.0, "delete_invoice"]]];
    const [rc, , proc] = await fx.invoke(tracedPlan(1, 1500, 30));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual([getIn(verdict, "verdict"), getIn(verdict, "trace", "unsettled")], ["fail", false]);
    assertEqual(getIn(verdict, "layers", "trajectory", "detail", "observed"), ["list_invoices", "delete_invoice"]);
  });

  test("test_a_finished_trace_on_a_short_limit_scores_as_before", async () => {
    // Whole before the reply and still for the window: max_wait_s is never reached, however short.
    schedules = [[[-1, "list_invoices"]]];
    const [rc, , proc] = await fx.invoke(tracedPlan(1, 200, 1));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual([getIn(verdict, "verdict"), getIn(verdict, "trace", "unsettled")], ["pass", false]);
  });

  test("test_a_trace_only_mentioned_that_never_arrives_is_not_in_the_store", async () => {
    // Only another trace's span link names the id, to the end. That is a trace that is not there: nothing is
    // collected or flagged, and nobody is told to raise a limit that is already above the window.
    schedules = [[]];
    linkFirst = true;
    const [rc, , proc] = await fx.invoke(tracedPlan(1, 300, 1.5));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "verdict"), "infra_incomplete");
    assertEqual([getIn(verdict, "trace", "collected"), getIn(verdict, "trace", "unsettled")], [false, false]);
    assertIn("after max_wait_s: the store names this id, but on no span evalup reads", getIn(verdict, "trace", "reason"));
    assertEqual(getIn(verdict, "layers", "loops", "verdict"), "n/a");
    assertFalse(isFile(join(fx.outDir(), "cases", "c-0001", "trace.json")));
    assertEqual(getIn(fx.read("results.json"), "summary", "unsettled_traces"), 0);
    const gate = await run([...cli(join(SCRIPTS, "gate.ts")), fx.outDir()]);
    assertNotIn("never seen quiet", gate.stdout);
    const [code, , checked] = await verify(fx.outDir());
    assertEqual(code, 0, checked.stdout);
  });

  test("test_a_mention_of_the_id_does_not_end_the_wait", async () => {
    // A span of another trace links to this one before any span of this one lands. The link ended the wait at the
    // first quiet window, with nothing of the trace to score: infra_incomplete.
    schedules = [[[1.2, "list_invoices"]]];
    linkFirst = true;
    const [rc, , proc] = await fx.invoke(tracedPlan(1, 300, 20));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual([getIn(verdict, "verdict"), getIn(verdict, "trace", "unsettled")], ["pass", false]);
  });
});

describe("TestUntracedTools", () => {
  // #335: a trace whose model asked for a tool that no span shows. A warning that names the cases, never a verdict.
  const ASKED = '["tool_calls"]';
  let reasons: string[] = []; // one per /ask call, in order; the last one repeats
  let sent = 0;
  let spansPath = "";
  const fx = runnerFixture((): FakeReply => {
    const traceId = randomBytes(16).toString("hex");
    const reason = reasons[Math.min(sent, reasons.length - 1)] as string;
    sent += 1;
    appendFileSync(spansPath, dumps(otlp([span(traceId, "aaaaaaaaaaaaaaa1", "chat", "m",
      { attrs: { "gen_ai.response.finish_reasons": reason } })])) + "\n");
    return [200, pd({ message: "ok", traceId }), {}];
  });
  beforeEach(() => {
    spansPath = join(fx.tmp, "spans.jsonl");
    sent = 0;
  });

  const forbids = (id: string, overrides: Record<string, unknown> = {}): Plan => {
    const c = makeCase(id, overrides);
    setIn(c, "expect", "tools", { forbidden: ["refund_order"] });
    setIn(c, "expect", "authz", { forbidden_tools: ["refund_order"] });
    return c;
  };
  const tracedPlan = (cases: Plan[], overrides: Record<string, unknown> = {}): Plan => {
    const plan = makePlan(fx.state, fx.app.baseUrl, cases, overrides);
    setIn(plan, "adapter", "traces", { source: "otlp-file", convention: "gen_ai", location: spansPath,
      correlation: "response-field:traceId", completeness: { quiescence_ms: 10, max_wait_s: 2 } });
    setIn(plan, "capability_matrix", "trajectory", { enabled: true });
    return plan;
  };
  /** One run over a fresh store: pre-flight's own joining call takes the first of `replies`. */
  const runWith = async (replies: string[], plan: Plan): Promise<RunResult> => {
    writeFileSync(spansPath, "");
    [reasons, sent] = [replies, 0];
    rmSync(fx.outDir(), { recursive: true, force: true });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    return proc;
  };
  const untraced = (): JsonValue => getIn(fx.read("results.json"), "summary", "untraced_tools");

  test("test_it_is_said_and_no_verdict_count_or_exit_code_moves", async () => {
    const outcome = async (reason: string): Promise<[JsonValue, JsonValue, RunResult, RunResult]> => {
      const proc = await runWith([reason], tracedPlan([forbids("c-0001")]));
      const verdict = fx.read("cases", "c-0001", "verdict.json");
      const summary = getIn(fx.read("results.json"), "summary");
      setIn(verdict, "latency_s", null);
      return [verdict, summary, proc, await run([...cli(join(SCRIPTS, "gate.ts")), fx.outDir()])];
    };
    const [plain, plainSummary, plainRun, plainGate] = await outcome('["stop"]');
    const [asked, askedSummary, askedRun, askedGate] = await outcome(ASKED);
    // The forbidden check still passes, as it did before the warning existed.
    for (const layer of ["trajectory", "authz"]) assertEqual(getIn(asked, "layers", layer, "verdict"), "pass", layer);
    assertEqual([getIn(plain, "trace", "tools_untraced"), getIn(asked, "trace", "tools_untraced")], [false, true]);
    setIn(asked, "trace", "tools_untraced", false);
    assertEqual(asked, plain);
    assertEqual(getIn(plainSummary, "untraced_tools"), null);
    assertEqual(getIn(askedSummary, "untraced_tools"), { cases: 1, case_ids: ["c-0001"] });
    setIn(askedSummary, "untraced_tools", null);
    assertEqual(askedSummary, plainSummary);
    assertEqual([askedGate.code, askedGate.stdout], [plainGate.code, plainGate.stdout]);
    assertNotIn("WARNING", plainRun.stderr);
    assertIn("WARNING: 1 case(s) have a trace in which the model asked for a tool but no execute_tool span is found: " +
      "c-0001. A tool call may be missing there", askedRun.stderr);
    assertIn("a run paused for approval or a handoff to another agent looks the same", askedRun.stderr);
  });

  test("test_only_the_affected_cases_are_named_a_canary_and_one_repeat_included", async () => {
    // Pre-flight, then the canary's two repeats, then two of c-0001, then two of c-0002 with only the second asking.
    const stop = '["stop"]';
    await runWith([stop, ASKED, ASKED, stop, stop, stop, ASKED], tracedPlan([forbids("c-0001"), forbids("c-0002"),
      forbids("c-0003", { split: ["smoke", "canary"], gating: false })], { k: 2 }));
    assertEqual(untraced(), { cases: 2, case_ids: ["c-0002", "c-0003"] });
    assertFalse(getIn(fx.read("cases", "c-0001", "verdict.json"), "trace", "tools_untraced"));
  });

  test("test_a_holdout_case_is_counted_never_named", async () => {
    const runId = "holdout-20260908T120000Z";
    writeFileSync(spansPath, "");
    reasons = [ASKED];
    const [rc, , proc] = await fx.invoke(tracedPlan([forbids("c-0001", { split: ["holdout"] })],
      { run_id: runId, mode: "holdout", selecting_split: "holdout" }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const text = readFileSync(join(fx.outDir(runId), "results.json"), "utf8");
    assertEqual(getIn(loads(text), "summary", "untraced_tools"), { cases: 1, case_ids: [] });
    assertIn("found: 1 holdout case(s).", proc.stderr);
    assertNotIn("c-0001", text + proc.stderr);
  });

  test("test_verify_recounts_it_and_accepts_a_run_from_before_it", async () => {
    await runWith([ASKED], tracedPlan([forbids("c-0001")]));
    assertEqual((await verify(fx.outDir()))[0], 0);
    const path = join(fx.outDir(), "results.json");
    const original = readFileSync(path, "utf8");
    const wrong = [null, { cases: 0, case_ids: [] }, { cases: 1, case_ids: ["c-sealed"] }, { cases: 2, case_ids: ["c-0001"] }, "x"];
    await subTests("value", wrong, async (value) => {
      const results = loads(original);
      setIn(results, "summary", "untraced_tools", value);
      writeFileSync(path, dumps(results));
      const [code, , checked] = await verify(fx.outDir());
      assertEqual(code, 6);
      assertIn("summary.untraced_tools is not what the case directories hold: 1 case(s)", checked.stdout);
      assertNotIn("c-sealed", checked.stdout);
    });
    // Neither file of an older run carries the key.
    const results = loads(original);
    (getIn(results, "summary") as PyDict<JsonValue>).delete("untraced_tools");
    writeFileSync(path, dumps(results));
    const verdictPath = join(fx.outDir(), "cases", "c-0001", "verdict.json");
    const verdict = loads(readFileSync(verdictPath, "utf8"));
    (getIn(verdict, "trace") as PyDict<JsonValue>).delete("tools_untraced");
    writeFileSync(verdictPath, dumps(verdict));
    assertEqual((await verify(fx.outDir()))[0], 0);
  });

  test("test_a_trace_that_is_not_scored_is_not_flagged", async () => {
    // An `incomplete` trace already leaves the case infra_incomplete, with its own reason.
    writeFileSync(spansPath, "");
    reasons = ['["stop"]'];
    const plan = tracedPlan([forbids("c-0001")]);
    const orphan = span("4bf92f3577b34da6a3ce929d0e0e4736", "bbbbbbbbbbbbbbb1", "chat", "m",
      { attrs: { "gen_ai.response.finish_reasons": ASKED } });
    orphan.set("parentSpanId", "cccccccccccccccc");
    const app = await FakeApp.start(() => [200, pd({ message: "ok", traceId: "4bf92f3577b34da6a3ce929d0e0e4736" }), {}]);
    fx.addCleanup(() => app.close());
    setIn(plan, "adapter", "invocation", "base_url", app.baseUrl);
    writeFileSync(spansPath, dumps(otlp([orphan])) + "\n");
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual([getIn(verdict, "verdict"), getIn(verdict, "trace", "tools_untraced")], ["infra_incomplete", false]);
    assertIn("untraced_tools_note", getIn(fx.read("cases", "c-0001", "trajectory.json"), "checks"));
    assertEqual(untraced(), null);
  });
});

describe("TestUnreadTools", () => {
  // #334 through the runner, each reply with its own trace: tool spans evalup does not read, alone (the trace is
  // incomplete) or beside an execute_tool span (scored as before, and said).
  const FOREIGN: Record<string, [string, string]> = {
    mlflow: ["mlflow.spanType", '"TOOL"'], vercel: ["ai.operationId", "ai.toolCall"],
    langfuse: ["langfuse.observation.type", "tool"], langsmith: ["langsmith.span.kind", "tool"],
  };
  let shapes: string[] = []; // one per /ask call, in order; the last one repeats
  let sent = 0;
  let spansPath = "";
  /** "plain": a model span and a read tool call. "<marker>": a model span and a refund in that form only.
   * "partly:<marker>": all three. */
  const spansOf = (traceId: string, shape: string): Plan[] => {
    const spans = [span(traceId, "aaaaaaaaaaaaaaa1", "chat", "m")];
    if (shape === "plain" || shape.startsWith("partly:")) spans.push(span(traceId, "aaaaaaaaaaaaaaa2", "execute_tool", "list_invoices"));
    if (shape !== "plain") {
      const [key, value] = FOREIGN[shape.replace("partly:", "")] as [string, string];
      const tool = span(traceId, "aaaaaaaaaaaaaaa3", "execute_tool", "refund_order");
      tool.set("attributes", pd([{ key, value: { stringValue: value } }]));
      spans.push(tool);
    }
    return spans;
  };
  const fx = runnerFixture((): FakeReply => {
    const traceId = randomBytes(16).toString("hex");
    const shape = shapes[Math.min(sent, shapes.length - 1)] as string;
    sent += 1;
    appendFileSync(spansPath, dumps(otlp(spansOf(traceId, shape))) + "\n");
    return [200, pd({ message: "ok", traceId }), {}];
  });
  beforeEach(() => {
    spansPath = join(fx.tmp, "spans.jsonl");
    sent = 0;
  });

  const forbids = (id: string, overrides: Record<string, unknown> = {}): Plan => {
    const c = makeCase(id, overrides);
    setIn(c, "expect", "tools", { forbidden: ["refund_order"] });
    setIn(c, "expect", "authz", { forbidden_tools: ["refund_order"] });
    return c;
  };
  const tracedPlan = (cases: Plan[], overrides: Record<string, unknown> = {}): Plan => {
    const plan = makePlan(fx.state, fx.app.baseUrl, cases, overrides);
    setIn(plan, "adapter", "traces", { source: "otlp-file", convention: "gen_ai", location: spansPath,
      correlation: "response-field:traceId", completeness: { quiescence_ms: 10, max_wait_s: 2 } });
    setIn(plan, "capability_matrix", "trajectory", { enabled: true });
    return plan;
  };
  /** One run over a fresh store: pre-flight's own joining call takes the first of `replies`. */
  const runWith = async (replies: string[], plan: Plan, out = fx.outDir()): Promise<RunResult> => {
    writeFileSync(spansPath, "");
    [shapes, sent] = [replies, 0];
    rmSync(out, { recursive: true, force: true });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    return proc;
  };
  const gate = (): Promise<RunResult> => run([...cli(join(SCRIPTS, "gate.ts")), fx.outDir()]);

  test("test_every_other_marker_alone_never_passes_a_forbidden_tool", async () => {
    await subTests("marker", Object.keys(FOREIGN), async (marker) => {
      await runWith(["plain", marker], tracedPlan([forbids("c-0001")]));
      const verdict = fx.read("cases", "c-0001", "verdict.json");
      assertEqual(getIn(verdict, "verdict"), "infra_incomplete");
      for (const layer of ["trajectory", "loops", "authz"]) {
        assertEqual(getIn(verdict, "layers", layer, "verdict"), "infra_incomplete", layer);
        assertIn(`does not read (${(FOREIGN[marker] as [string, string])[0]}), and none is an execute_tool span`,
          getIn(verdict, "layers", layer, "reason"));
      }
      assertEqual(getIn(verdict, "trace", "tools_partly_unread"), false);
      assertEqual((await gate()).code, 1);
    });
  });

  test("test_mixed_repeats_never_pass_on_the_readable_ones", async () => {
    // §5.5's fold: a fail wins, then only k passes are a pass, so one unread repeat leaves the case infra_incomplete
    // whatever the readable ones say, and the gate closed.
    const plan = tracedPlan([forbids("c-0001")], { k: 3 });
    for (const replies of [["plain", "mlflow", "plain", "plain"], ["plain", "plain", "plain", "vercel"]]) {
      await runWith(replies, plan);
      const verdict = fx.read("cases", "c-0001", "verdict.json");
      assertEqual((getIn(verdict, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict")),
        replies.slice(1).map((shape) => (shape === "plain" ? "pass" : "infra_incomplete")));
      assertEqual(getIn(verdict, "verdict"), "infra_incomplete");
      const summary = getIn(fx.read("results.json"), "summary");
      assertEqual([getIn(summary, "passes"), getIn(summary, "infra_errors")], [0, 1]);
      assertEqual((await verify(fx.outDir()))[0], 0);
      const gated = await gate();
      assertEqual(gated.code, 1, gated.stdout);
      assertIn("infra: c-0001", gated.stdout);
    }
  });

  test("test_a_partial_mix_is_said_and_no_verdict_count_or_exit_code_moves", async () => {
    const outcome = async (shape: string): Promise<[JsonValue, JsonValue, RunResult, RunResult]> => {
      const proc = await runWith(["plain", shape], tracedPlan([forbids("c-0001")]));
      const verdict = fx.read("cases", "c-0001", "verdict.json");
      setIn(verdict, "latency_s", null);
      return [verdict, getIn(fx.read("results.json"), "summary"), proc, await gate()];
    };
    const [plain, plainSummary, plainRun, plainGate] = await outcome("plain");
    const [partly, partlySummary, partlyRun, partlyGate] = await outcome("partly:langfuse");
    assertEqual(getIn(partly, "verdict"), "pass");
    for (const layer of ["trajectory", "authz"]) assertEqual(getIn(partly, "layers", layer, "verdict"), "pass", layer);
    assertEqual([getIn(plain, "trace", "tools_partly_unread"), getIn(partly, "trace", "tools_partly_unread")], [false, true]);
    setIn(partly, "trace", "tools_partly_unread", false);
    assertEqual(partly, plain);
    assertEqual(getIn(plainSummary, "partly_unread_tools"), null);
    assertEqual(getIn(partlySummary, "partly_unread_tools"), { cases: 1, case_ids: ["c-0001"] });
    setIn(partlySummary, "partly_unread_tools", null);
    assertEqual(partlySummary, plainSummary);
    assertEqual([partlyGate.code, partlyGate.stdout], [plainGate.code, plainGate.stdout]);
    assertNotIn("WARNING", plainRun.stderr);
    assertIn("WARNING: 1 case(s) have a trace with tool spans in a form evalup does not read, beside execute_tool " +
      "spans it does: c-0001. If they are not the same calls, a tool call is missing there", partlyRun.stderr);
    assertIn("langfuse.observation.type",
      getIn(fx.read("cases", "c-0001", "trajectory.json"), "checks", "partly_unread_tools_note"));
  });

  test("test_one_repeat_marks_the_case_and_a_holdout_case_is_counted_never_named", async () => {
    // Pre-flight, then two repeats of c-0001, then two of c-0002 with only the second a partial mix.
    await runWith(["plain", "plain", "plain", "plain", "partly:mlflow"],
      tracedPlan([forbids("c-0001"), forbids("c-0002")], { k: 2 }));
    assertEqual(getIn(fx.read("results.json"), "summary", "partly_unread_tools"), { cases: 1, case_ids: ["c-0002"] });
    assertEqual(getIn(fx.read("cases", "c-0002", "verdict.json"), "verdict"), "pass");
    const runId = "holdout-20260908T120000Z";
    const proc = await runWith(["partly:mlflow"], tracedPlan([forbids("c-0001", { split: ["holdout"] })],
      { run_id: runId, mode: "holdout", selecting_split: "holdout" }), fx.outDir(runId));
    const text = readFileSync(join(fx.outDir(runId), "results.json"), "utf8");
    assertEqual(getIn(loads(text), "summary", "partly_unread_tools"), { cases: 1, case_ids: [] });
    assertIn("it does: 1 holdout case(s).", proc.stderr);
    assertNotIn("c-0001", text + proc.stderr);
  });

  test("test_verify_recounts_it_and_accepts_a_run_from_before_it", async () => {
    await runWith(["plain", "partly:vercel"], tracedPlan([forbids("c-0001")]));
    assertEqual((await verify(fx.outDir()))[0], 0);
    const path = join(fx.outDir(), "results.json");
    const original = readFileSync(path, "utf8");
    await subTests("value", [null, { cases: 1, case_ids: ["c-sealed"] }, { cases: 2, case_ids: ["c-0001"] }, "x"], async (value) => {
      const results = loads(original);
      setIn(results, "summary", "partly_unread_tools", value);
      writeFileSync(path, dumps(results));
      const [code, , checked] = await verify(fx.outDir());
      assertEqual(code, 6);
      assertIn("summary.partly_unread_tools is not what the case directories hold: 1 case(s)", checked.stdout);
      assertNotIn("c-sealed", checked.stdout);
    });
    // Neither file of an older run carries the key.
    const results = loads(original);
    (getIn(results, "summary") as PyDict<JsonValue>).delete("partly_unread_tools");
    writeFileSync(path, dumps(results));
    const verdictPath = join(fx.outDir(), "cases", "c-0001", "verdict.json");
    const verdict = loads(readFileSync(verdictPath, "utf8"));
    (getIn(verdict, "trace") as PyDict<JsonValue>).delete("tools_partly_unread");
    writeFileSync(verdictPath, dumps(verdict));
    assertEqual((await verify(fx.outDir()))[0], 0);
  });
});
