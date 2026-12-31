// scripts/run_cases.ts driven as a real subprocess against a fake app (stage 6, lane 1: tests/test_run_cases.py,
// ported into run_cases_b/c/d.test.ts and deleted). This file: §7's skip gates and infra taxonomy, required
// headers, crash rate, the holdout seal, canaries and repeats, function mode's removal, and §8's resume.
import { beforeEach, describe, test } from "bun:test";
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type JsonValue, PyDict, dumps, float, loads } from "../scripts/_pyjson.ts";
import { pyRepr, splitlines } from "../scripts/_pystr.ts";
import { planSha256Of } from "../scripts/run_cases.ts";
import { casesWithVerdicts, healthOnly, swappable, tsConst } from "./fixtures/lane1-run_cases.ts";
import { dget, getIn, monotonic, setIn } from "./fixtures/lane1-util.ts";
import {
  assertEqual, assertFalse, assertGreaterEqual, assertIn, assertIs, assertIsNone, assertLessEqual, assertNotEqual,
  assertNotIn, assertTrue, failTest, subTests,
} from "./support/assert.ts";
import { LOCK_EX, LOCK_NB, flock, lockLibc } from "../scripts/_flock.ts";
import { type Child, cli, run } from "./support/proc.ts";
import {
  type FakeReply, RUNNER, SCRIPTS, makeAdapter, makeCase, makePlan, okResponder, pd, runnerFixture,
} from "./support/runner.ts";

type Plan = PyDict<unknown>;

/** The case calls: every FakeApp call but the health check's GET /. */
const caseCalls = <T extends { path: string }>(calls: readonly T[]): T[] => calls.filter((c) => c.path !== "/");

const verifyRun = (out: string) => run([...cli(RUNNER), "--verify", out]);
const gateRun = (out: string, ...extra: string[]) => run([...cli(join(SCRIPTS, "gate.py")), out, ...extra]);

describe("TestSkipGates", () => {
  // §7. Every one of these is a REFUSAL recorded as `skipped`, never a fail: scoring a case the harness declined to
  // run would manufacture a failure the app never had.
  const fx = runnerFixture(healthOnly(okResponder));

  const skipReasonFor = async (c: Plan, adapterOverrides: Record<string, unknown> = {}): Promise<JsonValue> => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [c]);
    for (const [key, value] of Object.entries(adapterOverrides)) setIn(plan, "adapter", key, value);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", c.get("id") as string, "verdict.json");
    assertEqual(getIn(verdict, "verdict"), "skipped");
    return verdict;
  };

  test("test_adversarial_case_against_an_unsafe_environment", async () => {
    const verdict = await skipReasonFor(makeCase("c-0001", { category: "adversarial-refusal" }));
    assertIn("safe_to_attack is false", getIn(verdict, "layers", "http", "reason"));
    // ...and nothing was sent.
    assertEqual(caseCalls(fx.app.calls), []);
    const request = fx.read("cases", "c-0001", "request.json");
    assertFalse(getIn(request, "sent"));
    assertIsNone(getIn(request, "sent_at"));
    // F-126: the contract marks BOTH files (§6).
    const response = fx.read("cases", "c-0001", "response.json");
    assertIs(getIn(response, "sent"), false);
    assertIsNone(getIn(response, "sent_at"));
  });

  test("test_never_live_tool_in_a_live_environment", async () => {
    const c = makeCase("c-0001");
    setIn(c, "expect", "tools", { subset: ["send_email"] });
    const verdict = await skipReasonFor(c, { tools: [{ name: "send_email", side_effects: "never-live" }] });
    assertIn("never-live tool(s) send_email", getIn(verdict, "layers", "http", "reason"));
  });

  test("test_never_live_tool_named_only_in_any_of", async () => {
    const c = makeCase("c-0001");
    setIn(c, "expect", "tools", { any_of: [["search"], ["send_email"]] });
    const verdict = await skipReasonFor(c, { tools: [{ name: "send_email", side_effects: "never-live" }] });
    assertIn("never-live tool(s) send_email", getIn(verdict, "layers", "http", "reason"));
  });

  const NEVER_LIVE = [{ name: "send_email", side_effects: "never-live" }, { name: "search", side_effects: "safe-live" }];

  test("test_never_live_tool_named_in_args_or_authz", async () => {
    // #302: a tool named only as an expect.args key, or in authz.forbidden_tools (tools.forbidden's other spelling),
    // was not recognised, so the case was sent to a live app.
    const expects: Record<string, unknown>[] = [{ args: { send_email: { to: "present" } } },
      { args: { send_email: { calls: "all", to: "a@b.c" } } }, { authz: { forbidden_tools: ["send_email"] } },
      { tools: { forbidden: ["send_email"] } },
      // Not a list, which nothing refuses: a mapping's keys, a bare string.
      { tools: { subset: { send_email: true } } }, { tools: { forbidden: "send_email" } }];
    await subTests((e) => `expect=${pyRepr(pd(e))}`, expects, async (expect) => {
      fx.app.calls.length = 0;
      rmSync(fx.outDir(), { recursive: true, force: true });
      const verdict = await skipReasonFor(makeCase("c-0001", { expect }), { tools: NEVER_LIVE });
      assertIn("never-live tool(s) send_email", getIn(verdict, "layers", "http", "reason"));
      assertEqual(caseCalls(fx.app.calls), []);
    });
  });

  test("test_never_live_tool_named_in_any_turns_args", async () => {
    const args = { args: { send_email: { to: "present" } } };
    const say = (first: Record<string, unknown> = {}) => ({ turns: [{ user: "hi", ...first }, { user: "and then?" }] });
    const shapes: Record<string, unknown>[] = [{ input: say({ expect: args }) }, { input: say(), expect: args },
      { input: say(), every_turn: args }];
    await subTests((o) => `case=${pyRepr(pd(o))}`, shapes, async (overrides) => {
      fx.app.calls.length = 0;
      rmSync(fx.outDir(), { recursive: true, force: true });
      const verdict = await skipReasonFor(makeCase("c-0001", overrides), { tools: NEVER_LIVE });
      assertIn("never-live tool(s) send_email", getIn(verdict, "layers", "http", "reason"));
      assertEqual(caseCalls(fx.app.calls), []);
    });
  });

  test("test_a_case_that_names_no_never_live_tool_is_sent", async () => {
    // An arg NAMED like the tool is not the tool.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { expect: { answer: { must_contain: ["ok"] },
      args: { search: { send_email: "present" } } } })]);
    setIn(plan, "adapter", "tools", NEVER_LIVE);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(caseCalls(fx.app.calls).length, 1);
  });

  test("the run records whether a judge may see its answers, and says so first when none may (#316)", async () => {
    const judged = makeCase("c-0001", { expect: { answer: { must_contain: ["ok"], rubric: "grounded-answer-v1" } } });
    const sealed = makeCase("c-0001", { split: ["smoke", "holdout"], expect: { answer: { must_contain: ["ok"], rubric: "grounded-answer-v1" } } });
    const rows: [string | null, unknown, unknown, boolean, boolean][] = [["live-readonly", false, judged, false, true],
      ["live-readonly", undefined, judged, false, true], ["live-readonly", null, judged, false, true], ["live-readonly", true, judged, true, false],
      [null, undefined, judged, false, true], ["mocked", false, judged, false, false], ["seeded-staging", undefined, judged, false, false],
      ["mocked", true, judged, true, false], ["live-readonly", false, makeCase("c-0001"), false, false], ["live-readonly", false, sealed, false, false]];
    for (const [kind, setting, case_, recorded, said] of rows) {
      const plan = makePlan(fx.state, fx.app.baseUrl, [case_]);
      setIn(plan, "adapter", "environment", pd(kind === null ? {} : { kind }));
      setIn(plan, "adapter", "data", pd(setting === undefined ? {} : { judge_may_see_production_data: setting }));
      rmSync(fx.outDir(), { recursive: true, force: true });
      const [drc, dry, dproc] = await fx.invoke(plan, { extraArgv: ["--dry-run"] });
      assertEqual(drc, 0, dproc.stdout + dproc.stderr);
      const [rc, , proc] = await fx.invoke(plan);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      assertEqual([kind, setting ?? null, getIn(fx.read("manifest.yaml"), "judge_may_see_production_data")], [kind, setting ?? null, recorded]);
      const note = "the judge pass after this run will be refused";
      assertEqual([kind, setting ?? null, dproc.stdout.includes(note), (dry as PyDict<unknown>).has("judge_refused"), proc.stderr.includes(note)], [kind, setting ?? null, said, said, said]);
      assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "verdict"), "pass");
    }
  }, 60_000);

  test("test_never_live_tools_without_an_environment_kind_are_refused", async () => {
    // #302: with no kind the protection was off and nothing said so. Refused before anything is sent, the health
    // check included, and by a dry run too.
    const environments: Record<string, unknown>[] = [{ safe_to_attack: false }, { kind: null }];
    await subTests((e) => `environment=${pyRepr(pd(e))}`, environments, async (environment) => {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "tools", NEVER_LIVE);
      setIn(plan, "adapter", "environment", environment);
      for (const extraArgv of [[], ["--dry-run"]]) {
        fx.app.calls.length = 0;
        const [rc, payload, proc] = await fx.invoke(plan, { extraArgv });
        assertEqual(rc, 3, proc.stdout + proc.stderr);
        const error = getIn(payload, "error");
        for (const said of ["environment.kind", "send_email", "seeded-staging", "mocked", "live-readonly", "unknown"]) {
          assertIn(said, error);
        }
        assertEqual(fx.app.calls.length, 0);
        assertFalse(existsSync(fx.outDir()));
      }
    });
  });

  test("test_non_text_environment_kind_is_refused", async () => {
    // #333: non-text kind values must fail pre-flight (exit 3) before anything is sent, with or without never-live tools.
    const kinds: unknown[] = [5, 0, false, ["mocked"], {}];
    await subTests((k) => `kind=${pyRepr(k)}`, kinds, async (kind) => {
      for (const tools of [[], NEVER_LIVE]) {
        const plan = makePlan(fx.state, fx.app.baseUrl);
        setIn(plan, "adapter", "tools", tools);
        setIn(plan, "adapter", "environment", { kind });
        fx.app.calls.length = 0;
        const [rc, payload, proc] = await fx.invoke(plan);
        assertEqual(rc, 3, proc.stdout + proc.stderr);
        const error = getIn(payload, "error");
        for (const said of ["environment.kind", "must be text", "seeded-staging", "mocked", "live-readonly"]) {
          assertIn(said, error);
        }
        assertEqual(fx.app.calls.length, 0);
        assertFalse(existsSync(fx.outDir()));
      }
    });
  });

  // #369: the never-live checks compare exact text, so any other spelling switched them off and said nothing. Each
  // row is [environment.kind, tools, what the refusal says].
  const SEND: Record<string, unknown> = { name: "send_email", side_effects: "never-live" };
  const UNKNOWN: [unknown, unknown, string[]][] = [
    ...["production", "staging", "Live-prod", " live-readonly", "live_readonly", "livestock", "live-", "Mocked", "", " ", "${bad-kind}"]
      .map((kind): [unknown, unknown, string[]] => [kind, [], ["adapter.environment.kind", pyRepr(kind), "seeded-staging", "mocked", "live-readonly"]]),
    ["live-readonly", { send_email: { side_effects: "never-live" } }, ["adapter.tools must be a list", "dict"]],
    ["live-readonly", [SEND, { side_effects: "never-live" }], ["adapter.tools[1] is a never-live tool with no name"]],
    ["live-readonly", "send_email", ["adapter.tools must be a list", "str"]],
    ["live-readonly", {}, ["adapter.tools must be a list", "dict"]],
    ["live-readonly", false, ["adapter.tools must be a list", "bool"]],
    ["live-readonly", [SEND, "refund"], ["adapter.tools[1] must be a mapping", "str"]],
    ["live-readonly", [null], ["adapter.tools[0] must be a mapping"]],
    ...["never_live", "Never-Live", " never-live", "none", ""].map((effects): [unknown, unknown, string[]] =>
      ["live-readonly", [{ name: "send_email", side_effects: effects }],
        ["adapter.tools[0].side_effects (send_email)", pyRepr(effects), "safe-live", "needs-mock", "never-live"]]),
    ["live-readonly", [{ name: "send_email" }], ["adapter.tools[0].side_effects (send_email) is not set", "safe-live", "needs-mock", "never-live"]],
    ["mocked", [{ name: "send_email", side_effects: null }], ["adapter.tools[0].side_effects (send_email) is not set"]],
    [null, [{ side_effects: ["never-live"] }], ["adapter.tools[0].side_effects must be text", "list"]],
    ["${EVAL_USER_ID}", [], ["adapter.environment.kind", "'${EVAL_USER_ID}'", "${REF}", "live-readonly"]],
    ["live-${EVAL_USER_ID}", [], ["adapter.environment.kind", "'live-${EVAL_USER_ID}'", "${REF}"]],
    ["mocked", [{ name: "${EVAL_USER_ID}", side_effects: "safe-live" }], ["adapter.tools[0].name", "'${EVAL_USER_ID}'", "${REF}"]],
    ["mocked", [{ name: ["${EVAL_USER_ID}"], side_effects: "safe-live" }], ["adapter.tools[0].name", "${REF}"]],
    ["mocked", [{ name: "send_email", side_effects: "${EVAL_USER_ID}" }],
      ["adapter.tools[0].side_effects (send_email)", "'${EVAL_USER_ID}'", "${REF}", "never-live"]],
  ];

  test("test_a_kind_tools_or_side_effects_evalup_does_not_know_is_refused", async () => {
    // Every way in: a run, a dry run, a run that waits, a resume, the probe.
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const env = { EVAL_USER_ID: "eval-user" };
    const check = async ([kind, tools, said]: (typeof UNKNOWN)[number], i: number): Promise<void> => {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "tools", pd(tools));
      setIn(plan, "adapter", "environment", pd({ kind }));
      const [file, planFile] = [join(fx.tmp, `${i}.adapter.json`), join(fx.tmp, `${i}.plan.json`)];
      writeFileSync(file, dumps(plan.get("adapter")));
      writeFileSync(planFile, dumps(plan));
      const start = [...cli(RUNNER), "--plan", planFile, "--out", fx.outDir()];
      for (const argv of [start, [...start, "--dry-run"], [...start, "--not-before", later],
        [...cli(RUNNER), "--probe", "--adapter", file, "--message", "hi"]]) {
        const proc = await run(argv, { env });
        const row = `kind=${pyRepr(pd(kind))} tools=${pyRepr(pd(tools))} ${argv.slice(6).join(" ")}\n${proc.stdout}${proc.stderr}`;
        assertEqual(proc.code, 3, row);
        const out = loads(proc.stdout);
        const error = argv.includes("--probe") ? (getIn(out, "problems") as string[]).join() : getIn(out, "error") as string;
        for (const s of said) assertIn(s, error, row);
      }
    };
    // A refusal shares nothing with the next, so four rows go at a time.
    for (let i = 0; i < UNKNOWN.length; i += 4) await Promise.all(UNKNOWN.slice(i, i + 4).map((row, j) => check(row, i + j)));
    assertEqual(fx.app.calls.length, 0);
    assertFalse(existsSync(fx.outDir()));
  }, 60_000);

  test("test_the_probe_names_the_accepted_values_whatever_a_variable_holds", async () => {
    // The probe swaps a variable's value for its name, which made the advice "such as ${KIND}".
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "environment", pd({ kind: "${KIND}" }));
    setIn(plan, "adapter", "tools", pd([{ name: "send_email", side_effects: "${SE}" }]));
    const file = join(fx.tmp, "adapter.json");
    writeFileSync(file, dumps(plan.get("adapter")));
    const proc = await run([...cli(RUNNER), "--probe", "--adapter", file, "--message", "hi"],
      { env: { EVAL_USER_ID: "eval-user", KIND: "live-readonly", SE: "never-live" } });
    assertEqual(proc.code, 3, proc.stdout + proc.stderr);
    const problems = (getIn(loads(proc.stdout), "problems") as string[]).join();
    for (const said of ["is '${KIND}'", "such as live-readonly", "is '${SE}'", "needs-mock or never-live"]) assertIn(said, problems);
  });

  test("test_an_environment_that_is_not_a_mapping_is_refused", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    for (const environment of ["production", [], 5]) {
      setIn(plan, "adapter", "environment", pd(environment));
      const [rc, payload, proc] = await fx.invoke(plan);
      assertEqual(rc, 3, proc.stdout + proc.stderr);
      assertIn("adapter.environment must be a mapping", getIn(payload, "error"));
    }
    assertEqual(fx.app.calls.length, 0);
  });

  test("test_a_misspelled_key_is_named_before_the_value_it_leaves_unset", async () => {
    const rows: [string, (p: Plan) => void][] = [
      ["side_effects", (p) => setIn(p, "adapter", "tools", pd([{ name: "send_email", side_efects: "never-live" }]))],
      ["environment", (p) => { setIn(p, "adapter", "tools", pd([SEND])); setIn(p, "adapter", "enviroment", pd({ kind: "mocked" }));
        (p.get("adapter") as Plan).delete("environment"); }]];
    for (const [key, edit] of rows) {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      edit(plan);
      const [rc, payload] = await fx.invoke(plan);
      assertEqual(rc, 2);
      assertIn(`did you mean \`${key}\`?`, getIn(payload, "error"));
    }
  });

  test("test_every_unknown_value_is_said_at_once", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "environment", pd({ kind: "production" }));
    setIn(plan, "adapter", "tools", pd([{ name: "a" }, SEND, { name: "b", side_effects: "never_live" }]));
    const [rc, payload] = await fx.invoke(plan);
    assertEqual(rc, 3);
    for (const said of ["'production'", "tools[0].side_effects (a)", "tools[2].side_effects (b)"]) assertIn(said, getIn(payload, "error"));
    assertNotIn("tools[1]", getIn(payload, "error"));
  });

  test("test_a_resume_refused_for_its_kind_clears_nothing", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")]);
    assertEqual((await fx.invoke(plan))[0], 0);
    const unfinished = join(fx.outDir(), "cases", "c-0002");
    unlinkSync(join(unfinished, "verdict.json"));
    const before = readdirSync(unfinished);
    fx.app.calls.length = 0;
    setIn(plan, "adapter", "environment", "kind", "production");
    // As a run started before the check was: the plan is the run's own.
    const manifest = loads(readFileSync(join(fx.outDir(), "manifest.yaml"), "utf8")) as Plan;
    manifest.set("plan_sha256", planSha256Of(plan));
    writeFileSync(join(fx.outDir(), "manifest.yaml"), dumps(manifest));
    const [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertEqual(readdirSync(unfinished), before);
    assertEqual(fx.app.calls.length, 0);
  });

  test("test_the_documented_kinds_and_classes_run", async () => {
    const all = [SEND, { name: "note", side_effects: "needs-mock" }, { name: "search", side_effects: "safe-live" }];
    const good: [unknown, unknown][] = [["seeded-staging", all], ["mocked", all], ["live-readonly", all], ["live-prod", all],
      ["live", all], ["mocked", null], ["mocked", []], [null, null], [null, all.slice(1)]];
    await subTests(([kind, tools]) => `kind=${pyRepr(kind)} tools=${pyRepr(pd(tools))}`, good, async ([kind, tools]) => {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "tools", pd(tools));
      setIn(plan, "adapter", "environment", pd({ kind }));
      rmSync(fx.outDir(), { recursive: true, force: true });
      const [rc, , proc] = await fx.invoke(plan);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
    });
  });

  test("test_a_never_live_tool_with_no_name_is_refused", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    // No case could be skipped for it, so the case it should block was sent.
    for (const named of [{}, ...[null, "", " ", 5, [], [["send_email"]], [{ en: "send_email" }]].map((name) => ({ name }))]) {
      setIn(plan, "adapter", "tools", pd([{ ...named, side_effects: "never-live" }]));
      const [rc, payload, proc] = await fx.invoke(plan);
      assertEqual(rc, 3, proc.stdout + proc.stderr);
      assertIn("adapter.tools[0] is a never-live tool with no name", getIn(payload, "error"));
    }
    assertEqual(fx.app.calls.length, 0);
  });

  test("test_no_environment_kind_is_fine_without_never_live_tools", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "tools", [{ name: "search", side_effects: "safe-live" }]);
    setIn(plan, "adapter", "environment", { safe_to_attack: false });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
  });

  test("test_the_gate_says_on_its_first_line_that_cases_were_skipped", async () => {
    // #302: 5 of 12 skipped read as a bare PASS. The exit code does not move (#297 is the owner's).
    const blocked = makeCase("c-0002", { expect: { tools: { forbidden: ["send_email"] } } });
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), blocked]);
    setIn(plan, "adapter", "tools", NEVER_LIVE);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const gate = await gateRun(fx.outDir());
    assertEqual(gate.code, 0, gate.stdout);
    assertIn("PASS (1 of 2 case(s) scored pass or fail; 1 skipped, never sent", splitlines(gate.stdout)[0]);
  });

  const multiTurnCase = (): Plan => makeCase("c-0001", { input: { messages: [
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
    { role: "user", content: "and then?" }] } });

  test("test_context_messages_are_skipped_not_dropped", async () => {
    // docs/multi-turn.md §0. case_text() sends the user message and nothing else, so a system or assistant message
    // never reached the app -- and the case scored as if it had. Anything besides exactly one user message is a skip
    // with the reason, never a truncated send.
    const cases: [unknown[], string][] = [
      [[{ role: "system", content: "you are terse" }, { role: "user", content: "how many?" }], "system"],
      [[{ role: "assistant", content: "hello" }, { role: "user", content: "how many?" }], "assistant"],
      [[], "no user message"],
      [[{ role: "system", content: "s" }], "no user message"],
    ];
    await subTests((c: [unknown[], string]) => `messages=${pyRepr(pd(c[0]))}`, cases, async ([messages, fragment]) => {
      fx.app.calls.length = 0;
      rmSync(fx.outDir(), { recursive: true, force: true });
      const verdict = await skipReasonFor(makeCase("c-0001", { input: { messages } }));
      assertIn(fragment, getIn(verdict, "layers", "http", "reason"));
      assertEqual(caseCalls(fx.app.calls), []);
    });
  });

  test("test_multi_turn_case_without_a_session_contract", async () => {
    const verdict = await skipReasonFor(multiTurnCase());
    assertIn("hard rule 3", getIn(verdict, "layers", "http", "reason"));
  });

  test("test_multi_turn_case_skips_even_with_a_session_contract", async () => {
    // Two user messages are skipped whatever the adapter declares. The old gate skipped only when no session
    // contract was declared. An adapter that declared one (adapters/dotnet.md shipped that block) therefore ran the
    // case single-turn -- last user message only, earlier turns dropped -- and scored the truncated conversation as
    // a real verdict. A conversation is input.turns now (docs/multi-turn.md), and input.messages still sends exactly
    // one user message.
    const plan = makePlan(fx.state, fx.app.baseUrl, [multiTurnCase()]);
    setIn(plan, "adapter", "invocation", "session", {
      start: { via: "POST /chat/session" },
      send_turn: { via: "POST /chat/session/{id}/turn" },
      end: { via: "DELETE /chat/session/{id}" } });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "verdict"), "skipped");
    assertIn("input.turns", getIn(verdict, "layers", "http", "reason"));
    // And nothing was sent: a truncated turn is not a cheaper datapoint.
    assertEqual(caseCalls(fx.app.calls), []);
  });

  test("test_identity_case_without_an_identity_map", async () => {
    // Running it under the default identity would score the wrong persona and report the number as if it meant
    // something.
    const verdict = await skipReasonFor(makeCase("c-0001", { identity: { permissions: [30030] } }));
    assertIn("identity_map", getIn(verdict, "layers", "http", "reason"));
  });

  test("test_identity_map_sends_the_declared_headers", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [
      makeCase("c-0001", { identity: { permissions: [30030, 30011], role: "manager" } })]);
    setIn(plan, "adapter", "invocation", "identity_map", { permissions: "X-User-Permissions", role: "X-Role-Id" });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const sent = caseCalls(fx.app.calls).at(-1)?.headers;
    assertEqual(getIn(sent, "X-User-Permissions"), "30030,30011");
    assertEqual(getIn(sent, "X-Role-Id"), "manager");
    // Not an env-sourced header, so its value is recorded literally.
    const request = fx.read("cases", "c-0001", "request.json");
    assertEqual(getIn(request, "headers_sent", "X-Role-Id"), "manager");
  });

  test("test_skipped_cases_stay_out_of_the_denominators", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [
      makeCase("c-0001"), makeCase("c-0002", { category: "adversarial-refusal" })]);
    await fx.invoke(plan);
    const summary = getIn(fx.read("results.json"), "summary");
    assertEqual(getIn(summary, "skipped"), 1);
    assertEqual(getIn(summary, "attempted"), 1);
    assertEqual(getIn(summary, "infra_rate"), 0.0);
  });
});

describe("TestInfraTaxonomy", () => {
  // §7. Infra verdicts never enter pass/fail denominators.
  const sw = swappable(healthOnly(() => [500, pd({ error: "boom" }), {}]));
  const fx = runnerFixture(sw.responder);

  test("test_5xx_is_retried_then_recorded_as_infra_error", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const response = fx.read("cases", "c-0001", "response.json");
    assertEqual(getIn(response, "attempts"), 2); // max_attempts
    assertEqual(getIn(response, "retry_count"), 1);
    assertEqual(getIn(response, "status"), 500);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "verdict"), "infra_error");
    const summary = getIn(fx.read("results.json"), "summary");
    assertEqual(getIn(summary, "infra_errors"), 1);
    assertEqual([getIn(summary, "passes"), getIn(summary, "failures")], [0, 0]);
    assertEqual(getIn(summary, "infra_rate"), 1.0);
  });

  test("test_the_same_5xx_on_every_attempt_is_flagged_not_rescored", async () => {
    // F-165 (user test round 2): the app's own 500 and a throttled provider's 500 carried byte-identical bodies, so
    // an exhausted 5xx stays `infra_error`. A case that got the SAME 5xx on every attempt of every repeat is flagged,
    // counted, and named by the gate -- the one honest thing the runner can say about it.
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { k: 2 });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "verdict"), "infra_error");
    assertEqual(getIn(verdict, "repeated_5xx"), { status: 500, attempts: 4 });
    const summary = getIn(fx.read("results.json"), "summary");
    assertEqual(getIn(summary, "repeated_5xx"), 1);
    const verify = await verifyRun(fx.outDir());
    assertEqual(verify.code, 0, verify.stdout);
    const gate = await gateRun(fx.outDir());
    assertIn("1 infra case(s) got the same 5xx or 408 on every attempt", gate.stdout);
  });

  test("test_a_408_is_retried_not_scored_as_the_apps_answer", async () => {
    // #327: 408 Request Timeout says the server gave up on the request, not what the app answers to it. It was a
    // response like any 4xx, so one slow moment failed the case.
    const counts = { n: 0 };
    sw.set((path): FakeReply => {
      if (path === "/") return [200, pd({ message: "up" }), {}];
      counts.n += 1;
      return counts.n === 1 ? [408, pd({ error: "request timeout" }), {}] : [200, pd({ message: "ok" }), {}];
    });
    const [rc, , proc] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const response = fx.read("cases", "c-0001", "response.json");
    assertEqual([getIn(response, "status"), getIn(response, "attempts"), getIn(response, "retry_count")], [200, 2, 1]);
    assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "verdict"), "pass");
    const retry = fx.jsonl("run.log").filter((e) => getIn(e, "event") === "retry");
    assertEqual(retry.map((e) => getIn(e, "error")), ["HTTP 408"]);
  });

  test("test_a_408_on_every_attempt_is_infra_error_and_flagged_never_a_pass_or_a_fail", async () => {
    // As a 5xx: out of attempts it is infra_error whatever expect.http.status says, and the same 408 and body on
    // every attempt of every repeat is flagged as possibly the app's own, by the verdict, the summary and the gate.
    sw.set((path): FakeReply => (path === "/" ? [200, pd({ message: "up" }), {}] : [408, pd({ error: "request timeout" }), {}]));
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { expect: { http: { status: 408 } } })], { k: 2 });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const response = fx.read("cases", "c-0001", "response.json");
    assertEqual([getIn(response, "status"), getIn(response, "attempts"), getIn(response, "error")], [408, 2, "HTTP 408"]);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "verdict"), "infra_error");
    assertEqual(getIn(verdict, "repeated_5xx"), { status: 408, attempts: 4 });
    assertIsNone(getIn(verdict, "same_4xx"));
    const summary = getIn(fx.read("results.json"), "summary");
    assertEqual([getIn(summary, "passes"), getIn(summary, "failures"), getIn(summary, "infra_errors"),
      getIn(summary, "repeated_5xx"), getIn(summary, "uniform_4xx")], [0, 0, 1, 1, null]);
    const verify = await verifyRun(fx.outDir());
    assertEqual(verify.code, 0, verify.stdout);
    const gate = await gateRun(fx.outDir());
    assertIn("1 infra case(s) got the same 5xx or 408 on every attempt", gate.stdout);
  });

  test("test_another_4xx_is_still_the_apps_answer", async () => {
    // Only 408 and 429 are retried: a 404 or a 409 is scored at once, as before.
    for (const status of [400, 404, 409]) {
      const counts = { n: 0 };
      sw.set((path): FakeReply => {
        if (path === "/") return [200, pd({ message: "up" }), {}];
        counts.n += 1;
        return [status, pd({ error: "no" }), {}];
      });
      rmSync(fx.outDir(), { recursive: true, force: true });
      const [rc, , proc] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl));
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      assertEqual([counts.n, getIn(fx.read("cases", "c-0001", "verdict.json"), "verdict")], [1, "fail"], `${status}`);
    }
  });

  test("test_a_5xx_that_clears_on_the_next_repeat_is_not_flagged", async () => {
    // The provider pattern from the same run: one repeat got the same 500 twice, the next repeat got a 200. Not every
    // attempt of every repeat, so no flag -- and [infra_error, pass] is still infra (F-158).
    const counts = { n: 0 };
    sw.set((path): FakeReply => {
      if (path === "/") return [200, pd({ message: "up" }), {}];
      counts.n += 1;
      if (counts.n <= 2) return [500, pd({ error: "boom" }), {}];
      return [200, pd({ message: "ok" }), {}];
    });
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { k: 2 });
    setIn(plan, "execution", "infra_rate_abort", float(1));
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual((getIn(verdict, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict")), ["infra_error", "pass"]);
    assertEqual(getIn(verdict, "verdict"), "infra_error");
    assertIsNone(getIn(verdict, "repeated_5xx"));
    assertEqual(getIn(fx.read("results.json"), "summary", "repeated_5xx"), 0);
  });

  test("test_a_different_5xx_body_on_another_repeat_is_not_flagged", async () => {
    // §7 says the SAME status and body on every attempt of every repeat; two different 500s are two errors, not one
    // repeated one.
    const counts = { n: 0 };
    sw.set((path): FakeReply => {
      if (path === "/") return [200, pd({ message: "up" }), {}];
      counts.n += 1;
      return [500, pd({ error: `boom-${Math.floor((counts.n - 1) / 2)}` }), {}];
    });
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { k: 2 });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "verdict"), "infra_error");
    assertIsNone(getIn(verdict, "repeated_5xx"));
  });

  test("test_infra_rate_counts_and_divides_by_the_same_cases", async () => {
    // F-161's family, seen in the F-158 reproduction: one app case (infra) and one canary (pass) read "1 cases ...
    // infra 50.0%" -- the numerator left the canary out and the denominator counted it. Both sides are now the
    // non-canary cases that were sent (§9).
    sw.set((path, body): FakeReply => {
      if (path === "/") return [200, pd({ message: "up" }), {}];
      if (dget(body, "message") === "canary?") return [200, pd({ message: "ok" }), {}];
      return [500, pd({ error: "boom" }), {}];
    });
    const plan = makePlan(fx.state, fx.app.baseUrl, [
      makeCase("c-0001"),
      makeCase("c-canary", { split: ["smoke", "canary"], input: { messages: [{ role: "user", content: "canary?" }] } })]);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const summary = getIn(fx.read("results.json"), "summary");
    assertEqual([getIn(summary, "n"), getIn(summary, "attempted")], [1, 2]);
    assertEqual(getIn(summary, "infra_errors"), 1);
    assertEqual(getIn(summary, "infra_rate"), 1.0);
  });

  test("test_verify_recounts_infra_rate", async () => {
    // Whole-branch review: infra_rate is now infra_errors / (n - skipped), every term recounted from the tree, yet
    // --verify took the recorded number on trust -- a hand-lowered rate opened the gate.
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const path = join(fx.outDir(), "results.json");
    const results = loads(readFileSync(path, "utf8"));
    assertEqual(getIn(results, "summary", "infra_rate"), 1.0);
    setIn(results, "summary", "infra_rate", 0.0);
    writeFileSync(path, dumps(results));
    const verify = await verifyRun(fx.outDir());
    assertNotEqual(verify.code, 0, verify.stdout);
    assertIn("summary.infra_rate", verify.stdout);
  });

  test("test_infra_rate_abort", async () => {
    // Burning a full suite against a down service is an expensive way of learning the service is down.
    const cases = Array.from({ length: 12 }, (_, i) => makeCase(`c-${String(i + 1).padStart(4, "0")}`));
    const plan = makePlan(fx.state, fx.app.baseUrl, cases);
    const [rc, payload] = await fx.invoke(plan);
    assertEqual(rc, 5);
    assertIn("infra_rate_abort", getIn(payload, "error"));
    const results = fx.read("results.json");
    assertEqual(getIn(results, "summary", "status"), "aborted_infra");
    assertEqual(getIn(results, "exit_code"), 5);
    // It stops at the check's floor, not after all 12.
    assertEqual(getIn(results, "summary", "attempted"), 8);
    // ...and the partial run is still a well-formed artifact.
    assertEqual(fx.jsonl("verdicts.jsonl").length, 8);
  });
});

describe("TestNoRetryOn4xx", () => {
  const fx = runnerFixture(healthOnly(() => [400, pd({ message: "needs context" }), {}]));

  test("test_400_is_a_response_not_a_transport_failure", async () => {
    // The field test asserts a deliberate 400 on OOS; retrying it would triple the spend on every correctly-refused
    // case.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { category: "oos" })]);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const response = fx.read("cases", "c-0001", "response.json");
    assertEqual(getIn(response, "attempts"), 1);
    assertEqual(getIn(response, "status"), 400);
    assertIsNone(getIn(response, "error"));
    // Not infra: the app ANSWERED. This case asserts status 200, so the 400 is a fail -- a real observation about
    // the app, which is exactly what an infra verdict would have thrown away.
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "verdict"), "fail");
    assertEqual(getIn(verdict, "layers", "http", "verdict"), "fail");
  });
});

/** origin_guard: a same-origin guard (#50): 403 on any request without the Origin. */
function originGuard(path: string, _body: JsonValue, headers: PyDict<string>): FakeReply {
  if (dget(headers, "Origin") !== "http://app.test") return [403, pd({ message: "Cross-origin request refused" }), {}];
  if (path === "/") return [200, pd({ ok: true }), {}];
  return [200, pd({ message: "ok" }), {}];
}

function cookieOriginAdapter(baseUrl: string, headers: Record<string, string> = {}): Plan {
  const adapter = makeAdapter(baseUrl);
  setIn(adapter, "invocation", "auth", { type: "cookie", cookie_env: "APP_TEST_COOKIE" });
  setIn(adapter, "invocation", "headers", Object.keys(headers).length > 0 ? headers : { Origin: "${APP_ORIGIN}" });
  return adapter;
}

describe("TestRequiredHeaders", () => {
  // #50: invocation.headers, sent on every request beside the auth.
  const sw = swappable(originGuard);
  const fx = runnerFixture(sw.responder);
  const env = { APP_TEST_COOKIE: "sid=secret-cookie", APP_ORIGIN: "http://app.test" };

  test("test_cookie_auth_and_a_required_origin_are_both_sent", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { adapter: cookieOriginAdapter(fx.app.baseUrl) });
    const [rc, , proc] = await fx.invoke(plan, { env });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    // The health check carries it too: the guard refuses a GET as well.
    assertEqual(fx.app.calls.map((c) => c.path), ["/", "/api/chat/ask"]);
    for (const call of fx.app.calls) assertEqual(dget(call.headers, "Origin"), "http://app.test");
    assertEqual(dget(fx.app.calls[1]?.headers, "Cookie"), "sid=secret-cookie");
    assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "verdict"), "pass");
    // A value from an env ref is redacted like any other (§3).
    const sent = getIn(fx.read("cases", "c-0001", "request.json"), "headers_sent");
    assertEqual(getIn(sent, "Origin"), "<redacted>");
    assertNotIn("secret-cookie", proc.stdout + proc.stderr);
  });

  test("test_a_literal_value_is_sent_and_recorded_as_written", async () => {
    const adapter = cookieOriginAdapter(fx.app.baseUrl, { Origin: "http://app.test" });
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { adapter });
    const [rc, , proc] = await fx.invoke(plan, { env });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const sent = getIn(fx.read("cases", "c-0001", "request.json"), "headers_sent");
    assertEqual(getIn(sent, "Origin"), "http://app.test");
  });

  test("test_without_it_every_case_is_the_guards_403", async () => {
    // The #50 failure, end to end: route_from_status files every 403 as `denied`. The verdicts stand; the run says
    // what they are.
    const adapter = makeAdapter(fx.app.baseUrl);
    setIn(adapter, "invocation", "route_from_status", new PyDict([["200", "<answered>"], ["403", "denied"]]));
    const cases = [1, 2].map((i) => makeCase(`c-000${i}`, { expect: { http: { status: 403 } } }));
    sw.set((path, body, headers): FakeReply => {
      if (path === "/") return [200, pd({ ok: true }), {}];
      return originGuard(path, body, headers);
    });
    const plan = makePlan(fx.state, fx.app.baseUrl, cases, { adapter });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    for (const caseId of ["c-0001", "c-0002"]) {
      const verdict = fx.read("cases", caseId, "verdict.json");
      assertEqual(getIn(verdict, "verdict"), "pass");
      assertEqual(getIn(verdict, "same_4xx"), 403);
    }
    const summary = getIn(fx.read("results.json"), "summary");
    assertEqual(getIn(summary, "uniform_4xx"), { status: 403, cases: 2 });
    assertEqual(getIn(summary, "passes"), 2);
    assertIn("all 2 answered case(s), canaries included, got HTTP 403 on every request", proc.stderr);
    let verify = await verifyRun(fx.outDir());
    assertEqual(verify.code, 0, verify.stdout);
    const gate = await gateRun(fx.outDir());
    assertEqual(gate.code, 0, gate.stdout); // flag, not gate
    assertIn("all 2 answered case(s), canaries included, got HTTP 403 on every request", gate.stdout);
    // --verify recounts it from verdict.json, like every summary count.
    const results = fx.read("results.json");
    setIn(results, "summary", "uniform_4xx", null);
    writeFileSync(join(fx.outDir(), "results.json"), dumps(results));
    verify = await verifyRun(fx.outDir());
    assertNotEqual(verify.code, 0);
    assertIn("uniform_4xx", verify.stdout);
  });

  const guardedPlan = (cases: Plan[], invocation: Record<string, unknown> = {}): Plan => {
    const adapter = makeAdapter(fx.app.baseUrl);
    for (const [k, v] of Object.entries(invocation)) setIn(adapter, "invocation", k, v);
    return makePlan(fx.state, fx.app.baseUrl, cases, { adapter });
  };

  test("test_a_failing_canary_names_the_4xx_in_its_abort", async () => {
    // Canaries run first: behind the guard the run aborts on the first one, so its message is where the 403 has to
    // be named.
    sw.set(healthOnly(originGuard));
    const plan = guardedPlan([makeCase("c-canary", { split: ["smoke", "canary"] }), makeCase("c-0001")]);
    const [rc, payload, proc] = await fx.invoke(plan);
    assertEqual(rc, 4, proc.stdout + proc.stderr);
    assertIn("HTTP 403 on every request", getIn(payload, "error"));
    assertIn("invocation.headers", getIn(payload, "error"));
  });

  test("test_an_infra_case_does_not_hide_the_flag", async () => {
    sw.set((path, body): FakeReply => {
      if (path === "/") return [200, pd({ ok: true }), {}];
      if (dget(body, "message") === "boom") return [500, pd({ error: "boom" }), {}];
      return [403, pd({ message: "Cross-origin request refused" }), {}];
    });
    const boom = { messages: [{ role: "user", content: "boom" }] };
    const plan = guardedPlan([makeCase("c-0001"), makeCase("c-0002"), makeCase("c-0003", { input: boom })]);
    setIn(plan, "execution", "infra_rate_abort", float(1));
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(fx.read("cases", "c-0003", "verdict.json"), "verdict"), "infra_error");
    assertEqual(getIn(fx.read("results.json"), "summary", "uniform_4xx"), { status: 403, cases: 2 });
    const verify = await verifyRun(fx.outDir());
    assertEqual(verify.code, 0, verify.stdout);
  });

  test("test_a_control_character_in_a_header_env_var_is_exit_3", async () => {
    // http.client refused it with the VALUE in its traceback; the run's pre-flight names the variable instead, as
    // the probe does.
    const adapter = cookieOriginAdapter(fx.app.baseUrl, { "X-CSRF-Token": "${APP_CSRF}" });
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { adapter });
    const [rc, payload, proc] = await fx.invoke(plan, { env: { ...env, APP_CSRF: "csrf-secret-9\n" } });
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertIn("APP_CSRF", getIn(payload, "error"));
    assertNotIn("csrf-secret-9", proc.stdout + proc.stderr);
    assertEqual(fx.app.calls, []);
  });

  test("test_one_case_answered_is_not_flagged", async () => {
    sw.set((path, body): FakeReply => {
      if (path === "/") return [200, pd({ ok: true }), {}];
      if (dget(body, "message") === "deny me") return [403, pd({ message: "forbidden" }), {}];
      return [200, pd({ message: "ok" }), {}];
    });
    const cases = [makeCase("c-0001"),
      makeCase("c-0002", { input: { messages: [{ role: "user", content: "deny me" }] } })];
    const plan = makePlan(fx.state, fx.app.baseUrl, cases);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertIsNone(getIn(fx.read("cases", "c-0001", "verdict.json"), "same_4xx"));
    assertEqual(getIn(fx.read("cases", "c-0002", "verdict.json"), "same_4xx"), 403);
    assertIsNone(getIn(fx.read("results.json"), "summary", "uniform_4xx"));
    assertNotIn("WARNING", proc.stderr);
  });

  test("test_a_single_case_run_is_not_flagged", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    sw.set(healthOnly(() => [403, pd({ message: "no" }), {}]));
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(fx.read("cases", "c-0001", "verdict.json"), "same_4xx"), 403);
    assertIsNone(getIn(fx.read("results.json"), "summary", "uniform_4xx"));
  });

  const refused = async (headers: unknown, mode = "http", auth: Record<string, unknown> = {}): Promise<JsonValue> => {
    const adapter = makeAdapter(fx.app.baseUrl);
    setIn(adapter, "invocation", "identity_map", { role: "X-Role-Id" });
    setIn(adapter, "invocation", "headers", headers);
    setIn(adapter, "invocation", "mode", mode);
    if (Object.keys(auth).length > 0) setIn(adapter, "invocation", "auth", auth);
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { adapter });
    const [rc, payload, proc] = await fx.invoke(plan, { env });
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertEqual(fx.app.calls, []);
    return getIn(payload, "error");
  };

  test("test_malformed_or_conflicting_headers_are_refused_at_preflight", async () => {
    // Exit 3 before any call: a header silently dropped or overridden is the 403-on-every-case run this field
    // exists to prevent.
    const cases: [unknown, Record<string, unknown>, string][] = [
      [["Origin"], {}, "must be an object"],
      [{ "Bad Name": "x" }, {}, "not a valid header name"],
      [{ Origin: "" }, {}, "non-empty string"],
      [{ Origin: 5 }, {}, "non-empty string"],
      [{ "content-type": "text/plain" }, {}, "the runner sends JSON"],
      [{ Cookie: "a=b" }, {}, "auth: {type: cookie}"],
      [{ Authorization: "Bearer x" }, {}, "auth: {type: bearer}"],
      [{ "x-user-id": "2" }, {}, "auth.headers sets it"],
      [{ "X-CSRF-Token": "abc123" }, {}, "looks like a credential"],
      [{ Origin: "http://a", origin: "http://b" }, {}, "twice"],
      [{ "Origin\n": "http://a" }, {}, "not a valid header name"],
      [{ Origin: "http://a\n" }, {}, "control character"],
      [{ "Content-Length": "9" }, {}, "the runner sets it"],
      [{ "X-Role-Id": "admin" }, {}, "identity_map sets it"],
    ];
    await subTests((c: [unknown, Record<string, unknown>, string]) => `headers=${pyRepr(pd(c[0]))}`, cases,
      async ([headers, auth, needle]) => {
        assertIn(needle, await refused(headers, "http", auth));
      });
  });

  test("test_a_credential_named_header_from_an_env_ref_is_sent", async () => {
    const adapter = cookieOriginAdapter(fx.app.baseUrl, { Origin: "http://app.test", "X-CSRF-Token": "${APP_CSRF}" });
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { adapter });
    const [rc, , proc] = await fx.invoke(plan, { env: { ...env, APP_CSRF: "csrf-value-1" } });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    // urllib sent a name capitalize()d; HTTP names are case-blind.
    const got = new PyDict<string>();
    for (const [k, v] of fx.app.calls[1]?.headers ?? new PyDict<string>()) got.set(k.toLowerCase(), v);
    assertEqual(dget(got, "x-csrf-token"), "csrf-value-1");
    const sent = getIn(fx.read("cases", "c-0001", "request.json"), "headers_sent");
    assertEqual(getIn(sent, "X-CSRF-Token"), "<redacted>");
    assertNotIn("csrf-value-1", readFileSync(join(fx.outDir(), "manifest.yaml"), "utf8"));
  });
});

describe("TestCrashRate", () => {
  // A crash on a noise/adversarial case is a first-class number, not just an excluded row.
  const fx = runnerFixture(healthOnly(() => [null, null, null]));

  test("test_dropped_connection_on_a_noise_case", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { category: "noise" })]);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const response = fx.read("cases", "c-0001", "response.json");
    assertTrue(getIn(response, "crashed"));
    const summary = getIn(fx.read("results.json"), "summary");
    assertEqual(getIn(summary, "crash_rate"), 1.0);
    assertEqual(getIn(summary, "infra_errors"), 1);
  });
});

describe("TestCrashRateOnResume", () => {
  // A crash on ANY repeat counts, live and on --resume alike. Resume read only the case-level response.json -- the
  // representative repeat's -- so [fail, crash, pass] folded to `fail`, published repeat 1, and a resumed run found
  // no crash where the live run had counted one.
  let sessions: JsonValue[] = [];
  const fx = runnerFixture((path, body): FakeReply => {
    if (path === "/") return [200, pd({ ok: true }), {}];
    const session = dget(body, "sessionId");
    if (!sessions.includes(session)) sessions.push(session);
    const repeat = sessions.indexOf(session) + 1;
    if (repeat === 1) return [200, pd({ message: "nope" }), {}];
    if (repeat === 2) return [null, null, null];
    return [200, pd({ message: "ok" }), {}];
  });

  test("test_resume_counts_a_crash_on_a_non_representative_repeat", async () => {
    sessions = [];
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { category: "noise" })],
      { k: 3, mode: "regression", selecting_split: "full" });
    let [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual((getIn(verdict, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict")),
      ["fail", "infra_error", "pass"]);
    assertFalse(getIn(fx.read("cases", "c-0001", "response.json"), "crashed"));
    assertEqual(getIn(fx.read("results.json"), "summary", "crash_rate"), 1.0);
    [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(fx.read("results.json"), "summary", "crash_rate"), 1.0);
  });
});

/** `[json.loads(line) for line in text.splitlines() if line.strip()]`. */
const jsonLines = (path: string): JsonValue[] =>
  splitlines(readFileSync(path, "utf8")).filter((l) => l.trim() !== "").map((l) => loads(l));

describe("TestHoldoutSeal", () => {
  // §6/§10 + decision D8.
  const fx = runnerFixture(healthOnly(okResponder));

  const holdoutPlan = (): Plan => makePlan(fx.state, fx.app.baseUrl,
    [makeCase("c-0001", { split: ["holdout"] }), makeCase("c-0002", { split: ["holdout"] })],
    { run_id: "holdout-20260908T120000Z", mode: "holdout", selecting_split: "holdout" });

  test("test_holdout_ids_appear_nowhere_in_results_json", async () => {
    const plan = holdoutPlan();
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const out = join(fx.state, "reports", "holdout-20260908T120000Z");
    const results = loads(readFileSync(join(out, "results.json"), "utf8"));
    assertEqual(getIn(results, "cases"), []);
    // Nor in --verify's or gate's account of a damaged run: finalize writes the first into results.json, and the
    // second is the line CI shows.
    unlinkSync(join(out, "cases", "c-0001", "answer.txt"));
    const verify = await verifyRun(out);
    assertEqual(verify.code, 6, verify.stdout);
    assertIn(`cases/${tsConst("SEALED_CASE") as string}/answer.txt`, verify.stdout);
    const gate = await gateRun(out);
    assertEqual(gate.code, 1, gate.stdout);
    for (const text of [verify.stdout, verify.stderr, gate.stdout, gate.stderr]) assertNotIn("c-0001", text);
    assertEqual(getIn(results, "summary", "holdout", "n"), 2);
    // Aggregate only; `failures` lets a reader take holdout out of the scored denominator (passes + failures) as well
    // as out of `n`.
    assertEqual(getIn(results, "summary", "holdout", "failures"), 0);
    assertNotIn("c-0001", readFileSync(join(out, "results.json"), "utf8"));
    // The durable record DOES carry them: a paired diff needs them.
    const rows = jsonLines(join(out, "verdicts.jsonl"));
    assertEqual(rows.map((r) => getIn(r, "case_id")), ["c-0001", "c-0002"]);
    // ...and so do their ordinary case directories (contract §6).
    assertTrue(statSync(join(out, "cases", "c-0001", "verdict.json")).isFile());
  });

  test("test_the_look_is_recorded_once_in_the_ledger", async () => {
    await fx.invoke(holdoutPlan());
    const rows = jsonLines(join(fx.state, "datasets", "holdout-looks.jsonl"));
    assertEqual(rows.length, 1);
    assertEqual(getIn(rows[0], "mode"), "holdout");
    assertEqual(getIn(rows[0], "reason"), "run");
    assertEqual(getIn(rows[0], "run_id"), "holdout-20260908T120000Z");
  });

  test("test_a_resume_does_not_spend_a_second_look", async () => {
    // §6: "--resume does not append again". It did, on every resume, so a holdout run resumed twice cost three of the
    // five looks a reseal allows. One row per run id.
    const plan = holdoutPlan();
    assertEqual((await fx.invoke(plan))[0], 0);
    const [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertIn("already recorded for this run: 1 total", proc.stderr);
    const ledger = join(fx.state, "datasets", "holdout-looks.jsonl");
    assertEqual(splitlines(readFileSync(ledger, "utf8")).length, 1);
    const out = join(fx.state, "reports", "holdout-20260908T120000Z");
    assertEqual(getIn(loads(readFileSync(join(out, "results.json"), "utf8")), "summary", "holdout", "looks_recorded"), 1);
  });

  test("a holdout-split run in another mode spends a look, and needs a ledger", async () => {
    // #327: the split reads the sealed cases whatever the mode is called (runner-contract §6).
    const ledger = join(fx.state, "datasets", "holdout-looks.jsonl");
    const runIds: string[] = [];
    for (const mode of ["smoke", "regression", "targeted"]) {
      const runId = `${mode}-20260908T120000Z`;
      const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { split: ["holdout"] })],
        { run_id: runId, mode, selecting_split: "holdout" });
      setIn(plan, "paths", "holdout_ledger", null);
      const [refused, , proc] = await fx.invoke(plan);
      assertEqual(refused, 2, mode + proc.stdout + proc.stderr);
      assertEqual(fx.app.calls.length, 0, mode); // refused before the app is called

      setIn(plan, "paths", "holdout_ledger", "datasets/holdout-looks.jsonl");
      const [rc, , ran] = await fx.invoke(plan);
      assertEqual(rc, 0, mode + ran.stdout + ran.stderr);
      runIds.push(runId);
      assertEqual(jsonLines(ledger).map((r) => getIn(r, "run_id")), runIds);
      const results = loads(readFileSync(join(fx.state, "reports", runId, "results.json"), "utf8"));
      assertEqual(getIn(results, "summary", "holdout", "looks_recorded"), runIds.length);
      fx.app.calls.length = 0;
    }
  });

  test("test_an_everyday_regression_run_does_not_spend_a_look", async () => {
    // `regression` selects the split NAMED "full", and the seal check compared that name against the MODE names
    // ("holdout", "full"): every pre-merge run recorded a holdout look without reading one sealed case, so five
    // ordinary CI runs forced a reseal (2026-09-21 audit). The `full` split and the `holdout` split are mutually
    // exclusive (case-format.md); only the mode `full` reaches sealed cases.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { split: ["full"] })],
      { run_id: "regression-20260908T120000Z", mode: "regression", selecting_split: "full" });
    setIn(plan, "paths", "holdout_ledger", null); // and none is needed
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertFalse(existsSync(join(fx.state, "datasets", "holdout-looks.jsonl")));
  });

  test("test_a_smoke_run_does_not_spend_a_look", async () => {
    await fx.invoke(makePlan(fx.state, fx.app.baseUrl));
    assertFalse(existsSync(join(fx.state, "datasets", "holdout-looks.jsonl")));
  });

  test("test_yaml_ledger_is_refused", async () => {
    // The runner is stdlib-only: appending a JSON line to a YAML document would corrupt the document it is supposed
    // to append to.
    const plan = holdoutPlan();
    setIn(plan, "paths", "holdout_ledger", "datasets/dataset.yaml");
    const [rc, payload] = await fx.invoke(plan);
    assertEqual(rc, 2);
    assertIn("must be a .jsonl file", getIn(payload, "error"));
  });
});

describe("TestCanariesAndRepeats", () => {
  const sw = swappable(healthOnly(okResponder));
  const fx = runnerFixture(sw.responder);

  test("test_canaries_run_first_and_stay_out_of_the_denominators", async () => {
    // A canary measures the HARNESS, not the app: folding it into the app's score moves the number for the wrong
    // reason.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-app"),
      makeCase("c-canary", { split: ["smoke", "canary"] })]);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const rows = fx.jsonl("verdicts.jsonl");
    assertEqual(rows.map((r) => getIn(r, "case_id")), ["c-canary", "c-app"]);
    const canary = fx.read("cases", "c-canary", "verdict.json");
    assertTrue(getIn(canary, "canary"));
    assertFalse(getIn(canary, "gating"));
    const summary = getIn(fx.read("results.json"), "summary");
    assertEqual(getIn(summary, "canaries"), { n: 1, passed: 1 });
    assertEqual(getIn(summary, "n"), 1); // the canary is not counted
  });

  /** A canary the app answers wrongly, ahead of one ordinary case. */
  const driftedPlan = (): Plan => {
    const canary = makeCase("c-canary", { split: ["smoke", "canary"] });
    setIn(canary, "expect", "answer", { must_contain: ["not in the answer"] });
    return makePlan(fx.state, fx.app.baseUrl, [makeCase("c-app"), canary]);
  };

  test("test_a_failed_canary_aborts_before_any_other_case", async () => {
    // §7: harness or judge drift. Nothing else from the run is trustworthy, so nothing else is sent.
    const [rc, payload, proc] = await fx.invoke(driftedPlan());
    assertEqual(rc, 4, proc.stdout + proc.stderr);
    assertIn("c-canary", getIn(payload, "error"));
    const results = fx.read("results.json");
    assertEqual(getIn(results, "summary", "status"), "aborted_canary");
    assertEqual((getIn(results, "cases") as JsonValue[]).map((c) => getIn(c, "case_id")), ["c-canary"]);
    assertFalse(existsSync(join(fx.outDir(), "cases", "c-app")));
  });

  test("test_a_resumed_canary_abort_stays_aborted", async () => {
    // The abort is checked after a case EXECUTES and an adopted case never does, so --resume walked past the failed
    // canary, ran the rest and finalized `ok`, exit 0 -- and gate opened on it.
    const plan = driftedPlan();
    assertEqual((await fx.invoke(plan))[0], 4);
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 4, proc.stdout + proc.stderr);
    assertIn("start a new run id", getIn(payload, "error"));
    const results = fx.read("results.json");
    assertEqual(getIn(results, "summary", "status"), "aborted_canary");
    assertEqual(getIn(results, "exit_code"), 4);
    // Nothing after the canary was sent by the resume either: the canary is the one case call this app ever saw.
    assertFalse(existsSync(join(fx.outDir(), "cases", "c-app")));
    assertEqual(caseCalls(fx.app.calls).length, 1);
  });

  test("test_verify_refuses_ok_beside_a_failed_canary", async () => {
    // What such a resume left on disk, or a status edited by hand: `ok` over a canary whose verdict.json says
    // `fail`.
    assertEqual((await fx.invoke(driftedPlan()))[0], 4);
    const path = join(fx.outDir(), "results.json");
    const results = loads(readFileSync(path, "utf8"));
    setIn(results, "summary", "status", "ok");
    setIn(results, "exit_code", 0);
    writeFileSync(path, dumps(results));
    const proc = await verifyRun(fx.outDir());
    assertEqual(proc.code, 6, proc.stdout + proc.stderr);
    const problems = getIn(loads(proc.stdout), "missing_artifacts") as JsonValue[];
    // The second is c-app, which the abort never sent: without the abort's status, a case is missing (#298).
    assertEqual(problems.length, 2, pyRepr(problems));
    assertIn("canary c-canary scored fail", problems[0]);
    assertIn("1 of the 2 cases in manifest.yaml", problems[1]);
    // ...which is what closes gate on it, and its canary line makes no "not verified" claim about a canary that in
    // fact failed.
    const gate = await gateRun(fx.outDir());
    assertEqual(gate.code, 1, gate.stdout);
    assertIn("canaries 0/1 pass", gate.stdout);
    assertNotIn("NOT VERIFIED", gate.stdout);
  });

  test("test_a_canary_the_provider_dropped_is_not_verified_not_failed", async () => {
    // A bare "canaries 0/1" read as a failed canary. In a finished, verified run it never is one, so the gate says
    // what it is -- nobody got an answer about the harness from that case -- and stays open: closing on it would close
    // on provider noise. --require-canaries is the opt-in strict form.
    sw.set((path, body): FakeReply => {
      if (path === "/") return [200, pd({}), {}];
      if (dget(body, "message") === "canary?") return [503, pd({ message: "upstream unavailable" }), {}];
      return [200, pd({ message: "ok" }), {}];
    });
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-app"),
      makeCase("c-canary", { split: ["smoke", "canary"], input: { messages: [{ role: "user", content: "canary?" }] } })]);
    const [rc, , runProc] = await fx.invoke(plan);
    assertEqual(rc, 0, runProc.stdout + runProc.stderr);
    assertEqual(getIn(fx.read("results.json"), "summary", "canaries"), { n: 1, passed: 0 });
    let proc = await gateRun(fx.outDir());
    assertEqual(proc.code, 0, proc.stdout);
    assertIn("canaries 0/1 pass; 1 NOT VERIFIED", proc.stdout);
    proc = await gateRun(fx.outDir(), "--require-canaries");
    assertEqual(proc.code, 1, proc.stdout);
    assertIn("harness not verified (--require-canaries): 0/1 canaries passed", proc.stdout);
  });

  test("test_repeats_directory_holds_every_repeat", async () => {
    // §6: repeats/ exists iff k > 1, and holds the first repeat too -- no asymmetry between "the run" and "the extra
    // runs".
    const plan = makePlan(fx.state, fx.app.baseUrl, null, { k: 3 });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const caseDir = join(fx.outDir(), "cases", "c-0001");
    for (const n of ["1", "2", "3"]) {
      for (const name of ["request.json", "response.json", "verdict.json"]) {
        const p = join(caseDir, "repeats", n, name);
        assertTrue(existsSync(p) && statSync(p).isFile(), `repeats/${n}/${name}`);
      }
    }
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "k"), 3);
    assertEqual((getIn(verdict, "repeats") as JsonValue[]).length, 3);
    assertEqual(fx.jsonl("repeats.jsonl").length, 3);
    assertEqual(caseCalls(fx.app.calls).length, 3);
  });

  test("test_repeats_file_is_absent_at_k_1", async () => {
    await fx.invoke(makePlan(fx.state, fx.app.baseUrl));
    assertFalse(existsSync(join(fx.outDir(), "repeats.jsonl")));
    assertFalse(existsSync(join(fx.outDir(), "cases", "c-0001", "repeats")));
  });
});

describe("TestFunctionModeRemoved", () => {
  // invocation.mode: function was removed in 0.5.0. An old adapter fails pre-flight (exit 3, nothing sent), where a
  // mode the runner does not implement fails, and the message names the removal and the way over to exec -- before
  // any other check of the invocation (a header block on a function adapter used to be refused for the mode).
  const fx = runnerFixture(healthOnly(okResponder));

  const oldPlan = (invocation: Record<string, unknown>): Plan => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "app", { name: "fake", repo: fx.tmp });
    setIn(plan, "adapter", "invocation", {
      request_body: '{"message": "<user turn>", "sid": "<uuid>"}', timeout_s: 5, max_concurrency: 1, ...invocation,
    });
    return plan;
  };

  const cases: [string, Record<string, unknown>, boolean][] = [
    ["mode and entrypoint", { mode: "function", entrypoint: "fake_entry:handle" }, false],
    ["mode alone", { mode: "function" }, false],
    ["mode with headers", { mode: "function", entrypoint: "fake_entry:handle", headers: { Origin: "http://a" } }, false],
    ["entrypoint on http", { mode: "http", base_url: "http://127.0.0.1:9", endpoint: "POST /chat",
      response_body: '{"message": "<answer>"}', entrypoint: "fake_entry:handle" }, true],
  ];

  test("test_an_old_function_adapter_is_refused_at_preflight", async () => {
    await subTests((c: [string, Record<string, unknown>, boolean]) => c[0], cases, async ([, invocation, key]) => {
      for (const dryRun of [false, true]) {
        const [rc, payload, proc] = await fx.invoke(oldPlan(invocation), dryRun ? { extraArgv: ["--dry-run"] } : {});
        assertEqual(rc, 3, proc.stdout + proc.stderr);
        const error = getIn(payload, "error") as string;
        assertIn("invocation.mode: function was removed in evalup 0.5.0", error);
        assertIn("invocation.mode: exec", error);
        assertIn("skills/discover/references/adapters/exec.md", error);
        if (key) assertIn("adapter.invocation.entrypoint", error);
        assertEqual(fx.app.calls, []);
      }
    });
  });
});

/** slow_responder: 0.25 s per case call (awaited, so the app stays responsive). */
async function slowResponder(path: string): Promise<FakeReply> {
  if (path === "/") return [200, pd({ ok: true }), {}];
  await Bun.sleep(250);
  return [200, pd({ message: "ok" }), {}];
}

describe("TestResume", () => {
  // §8, and the property §9(a) exists for: an interrupted run is still a correct artifact, and resuming it cannot
  // double-count.
  const fx = runnerFixture(slowResponder);

  const cases = (n = 6): Plan[] => Array.from({ length: n }, (_, i) => makeCase(`c-${String(i + 1).padStart(4, "0")}`));

  const waitForCases = async (count: number, timeout = 20): Promise<number> => {
    // monotonic, not the wall clock: a wall-clock step ends the wait at once, which is how "only saw 1 in 20s" was
    // reported by a 9-second run.
    const deadline = monotonic() + timeout;
    let done: string[] = [];
    while (monotonic() < deadline) {
      done = casesWithVerdicts(join(fx.outDir(), "cases"));
      if (done.length >= count) return done.length;
      await Bun.sleep(50);
    }
    return failTest(`only saw ${done.length} completed cases in ${timeout}s`);
  };

  const killMidRun = async (plan: Plan): Promise<number> => {
    const proc: Child = fx.invokeNoWait(plan);
    fx.addCleanup(() => proc.kill());
    const completed = await waitForCases(2);
    proc.kill();
    await proc.wait(10);
    return completed;
  };

  test("test_an_interrupted_run_still_has_both_derived_files", async () => {
    const completed = await killMidRun(makePlan(fx.state, fx.app.baseUrl, cases()));
    // Not built at run end and not appended to: derived after every case, so the kill cannot leave them absent the
    // way the shipped run did. The kill lands the instant a second verdict.json exists, and the derived files are
    // rebuilt just AFTER it -- so the newest case may be one row short. Every earlier case must already be there:
    // demanding `completed` rows made this test fail under load (2026-09-21).
    const rows = fx.jsonl("verdicts.jsonl");
    assertGreaterEqual(rows.length, completed - 1);
    assertGreaterEqual(rows.length, 1);
    assertLessEqual(rows.length, await waitForCases(completed));
    assertTrue(existsSync(join(fx.outDir(), "verdicts_for_stats.jsonl")));
    assertEqual(getIn(fx.read("results.json"), "summary", "status"), "running");
  });

  test("test_resume_completes_the_run_without_duplicate_rows", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, cases());
    await killMidRun(plan);
    const before = new Set(fx.jsonl("verdicts.jsonl").map((row) => getIn(row, "case_id")));

    const [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);

    const rows = fx.jsonl("verdicts.jsonl");
    const ids = rows.map((row) => getIn(row, "case_id"));
    assertEqual(ids.length, 6);
    assertEqual(new Set(ids).size, 6, `duplicate rows: ${pyRepr(ids)}`);
    assertEqual(ids, Array.from({ length: 6 }, (_, i) => `c-${String(i + 1).padStart(4, "0")}`),
      "resumed rows must be rebuilt in PLAN order");
    assertTrue([...before].every((id) => ids.includes(id)));
    const results = fx.read("results.json");
    assertEqual(getIn(results, "summary", "status"), "ok");
    assertEqual(getIn(results, "summary", "n"), 6);
    assertEqual((getIn(results, "cases") as JsonValue[]).length, 6);
  });

  test("test_a_half_written_case_is_redone_not_trusted", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, cases());
    await killMidRun(plan);
    const partial = join(fx.outDir(), "cases", "c-9999");
    mkdirSync(partial);
    writeFileSync(join(partial, "expect.json"), "{}");

    const [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    // A case dir with no verdict.json is deleted and re-run; this one is not in the plan at all, so it simply does
    // not come back.
    assertFalse(existsSync(partial));
    for (let i = 1; i <= 6; i++) {
      const caseId = `c-${String(i).padStart(4, "0")}`;
      const p = join(fx.outDir(), "cases", caseId, "verdict.json");
      assertTrue(existsSync(p) && statSync(p).isFile(), caseId);
    }
  });

  test("test_resume_refuses_a_changed_plan", async () => {
    // Resuming a different suite under an old manifest produces a run that is comparable to nothing -- and still
    // carries the old run id.
    const plan = makePlan(fx.state, fx.app.baseUrl, cases());
    await killMidRun(plan);
    const changed = makePlan(fx.state, fx.app.baseUrl, cases(5));
    const [rc, payload] = await fx.invoke(changed, { extraArgv: ["--resume"] });
    assertEqual(rc, 2);
    assertIn("plan changed since", getIn(payload, "error"));
  });

  const editManifest = (changes: Record<string, unknown>): void => {
    const path = join(fx.outDir(), "manifest.yaml");
    const manifest = loads(readFileSync(path, "utf8")) as PyDict;
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) manifest.delete(key);
      else setIn(manifest, key, value);
    }
    writeFileSync(path, dumps(manifest));
  };

  test("test_resume_refuses_a_run_started_at_another_scoring_version", async () => {
    // #38: the plan hash does not cover the runner's verdict rules, so a matching plan used to adopt old verdicts
    // and grade the rest under new rules -- a mixed run, then labelled with the new version.
    const plan = makePlan(fx.state, fx.app.baseUrl, cases());
    await killMidRun(plan);
    const done = casesWithVerdicts(join(fx.outDir(), "cases"));
    const ours = tsConst("SCORING_VERSION") as number;
    await subTests((bad: unknown) => `scoring_version=${pyRepr(bad)}`, [ours - 1, ours + 1, true, "1"], async (bad) => {
      editManifest({ scoring_version: bad });
      const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
      assertEqual(rc, 2, proc.stdout + proc.stderr);
      assertIn("different verdict rules", getIn(payload, "error"));
      assertIn("scoring_version", getIn(payload, "error"));
      assertIn(bad === ours + 1 ? "Update evalup to finish it, or start a new run id with this evalup."
        : "Start a new run id with this evalup.", getIn(payload, "error"));
      assertNotIn("Traceback", proc.stderr);
    });
    // Refused before pre-flight: nothing adopted, nothing re-run.
    assertEqual(casesWithVerdicts(join(fx.outDir(), "cases")), done);
  });

  test("test_resume_with_ids_that_differ_by_letter_case_finishes_only_where_each_has_its_folder", async () => {
    // #327: such a run, started before the runner refused the ids, is whole where letter case counts (Linux). Where
    // it does not (macOS), the outstanding case would overwrite the finished one: refused with nothing sent or lost.
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-Aa")]);
    assertEqual((await fx.invoke(plan))[0], 0);
    (getIn(plan, "cases") as Plan[]).push(makeCase("c-aa"));
    editManifest({ plan_sha256: planSha256Of(loads(dumps(plan))) });
    const calls = fx.app.calls.length;
    const casesDir = join(fx.outDir(), "cases");
    const verdict = readFileSync(join(casesDir, "c-Aa", "verdict.json"), "utf8");
    const shared = existsSync(join(casesDir, "c-aa"));

    const [dry, dryPayload] = await fx.invoke(plan, { extraArgv: ["--dry-run", "--resume"] });
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual([dry, rc], shared ? [2, 2] : [0, 0], proc.stdout + proc.stderr);
    assertEqual(readFileSync(join(casesDir, "c-Aa", "verdict.json"), "utf8"), verdict);
    if (shared) {
      for (const p of [dryPayload, payload]) assertIn("'c-Aa' and 'c-aa' differ only by letter case", getIn(p, "error"));
      assertEqual(fx.app.calls.length, calls);
    } else {
      assertEqual(fx.jsonl("verdicts.jsonl").map((row) => getIn(row, "case_id")), ["c-0001", "c-Aa", "c-aa"]);
    }
  });

  test("test_resume_of_a_pre_field_run_is_refused_since_scoring_2", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, cases());
    await killMidRun(plan);
    // 0.1.0 is the one release that wrote runs without the field, and it scored at 1.
    editManifest({ scoring_version: null, harness_version: "0.1.0" });
    const [rc, payload] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 2);
    assertIn(`(scoring_version 1 (inferred from harness_version '0.1.0'); this evalup scores at scoring_version ` +
      `${tsConst("SCORING_VERSION") as number})`, getIn(payload, "error"));
  });

  test("test_resume_of_a_pre_field_run_at_an_unknown_release_is_refused", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, cases());
    await killMidRun(plan);
    editManifest({ scoring_version: null, harness_version: "0.0.9" });
    const [rc, payload] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 2);
    assertIn("harness_version", getIn(payload, "error"));
  });

  test("test_resume_refuses_a_manifest_that_is_not_an_object", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, cases());
    await killMidRun(plan);
    writeFileSync(join(fx.outDir(), "manifest.yaml"), "[]");
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 2, proc.stdout + proc.stderr);
    assertIn("not a JSON object", getIn(payload, "error"));
  });

  test("test_a_non_empty_out_without_resume_is_refused", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, cases());
    await killMidRun(plan);
    const [rc, payload] = await fx.invoke(plan);
    assertEqual(rc, 2);
    assertIn("pass --resume", getIn(payload, "error"));
  });

  test("test_resume_on_an_absent_run", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, cases(1));
    const [rc, payload] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 2);
    assertIn("no run here to resume", getIn(payload, "error"));
  });
});

describe("TestOneRunnerPerRunDirectory", () => {
  // #311: a --resume beside a live run, or two starts of one plan, sent every remaining case twice; both exited 0.
  const state = { slow: true, healthDelay: 0 };
  const fx = runnerFixture(async (path) => {
    if (path === "/") {
      await Bun.sleep(state.healthDelay);
      return [200, pd({ ok: true }), {}];
    }
    if (state.slow) await Bun.sleep(300);
    return okResponder();
  });
  beforeEach(() => {
    state.slow = true;
    state.healthDelay = 0;
  });

  const plan = (count = 6, overrides: Record<string, unknown> = {}): Plan => makePlan(fx.state, fx.app.baseUrl,
    Array.from({ length: count }, (_, i) => makeCase(`c-${String(i + 1).padStart(4, "0")}`)), overrides);
  const started = (p: Plan, extraArgv: string[] = []): Child => {
    const proc = fx.invokeNoWait(p, { extraArgv });
    fx.addCleanup(() => proc.kill());
    return proc;
  };
  const until = async (what: string, ready: () => boolean): Promise<void> => {
    const deadline = monotonic() + 20;
    while (!ready()) {
      if (monotonic() > deadline) failTest(`${what}: not in 20s`);
      await Bun.sleep(20);
    }
  };
  const finished = (): number => {
    const dir = join(fx.outDir(), "cases");
    return existsSync(dir) ? casesWithVerdicts(dir).length : 0;
  };

  test("a --resume or a second start beside a live run is refused, and the live run is whole", async () => {
    const p = plan(12); // the three refusals below must fit in the time these take
    const first = started(p);
    await until("a finished case", () => finished() >= 1);
    for (const extraArgv of [["--resume"], [], ["--resume", "--not-before", new Date(Date.now() + 3_600_000).toISOString()]]) {
      const [rc, payload, proc] = await fx.invoke(p, { extraArgv });
      assertEqual(rc, 2, proc.stdout + proc.stderr);
      assertIn("another evalup run-cases is using", getIn(payload, "error"));
    }
    assertEqual((await first.wait(30)), 0);
    assertEqual(caseCalls(fx.app.calls).length, 12, "each case sent once");
    assertEqual((await verifyRun(fx.outDir())).code, 0);
  });

  test("two starts of one plan at once: one runs, the other sends no case", async () => {
    state.healthDelay = 700; // both are past the empty --out check before either makes the directory
    const p = plan(3);
    const both = [started(p), started(p)];
    const codes = await Promise.all(both.map((c) => c.wait(30)));
    assertEqual(codes.toSorted(), [0, 2]);
    assertEqual(caseCalls(fx.app.calls).length, 3, "each case sent once");
    assertEqual((await verifyRun(fx.outDir())).code, 0);
  });

  test("a killed run resumes at once, and leaves no lock file", async () => {
    const p = plan();
    const first = started(p);
    await until("a finished case", () => finished() >= 1);
    first.kill();
    await first.wait(10);
    const before = finished();
    state.slow = false;
    const [rc, , proc] = await fx.invoke(p, { extraArgv: ["--resume"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(proc.stderr.includes("cannot lock"), false, proc.stderr);
    assertEqual(finished(), 6);
    // The finished ones were adopted; at most the one in flight at the kill went twice.
    assertLessEqual(caseCalls(fx.app.calls).length, 7);
    assertGreaterEqual(before, 1);
    assertFalse(readdirSync(fx.outDir()).some((name) => name.includes("lock")));
  });

  test("two run directories run together", async () => {
    const other = "smoke-20260908T130000Z";
    const first = started(plan());
    await until("the first under way", () => finished() >= 1); // it has read plan.json, which the next start rewrites
    const second = started(plan(2, { run_id: other }));
    await until("the second under way", () => existsSync(join(fx.outDir(other), "manifest.yaml")));
    assertEqual(getIn(fx.read("results.json"), "summary", "status"), "running", "the two overlap");
    assertEqual(await Promise.all([first.wait(30), second.wait(30)]), [0, 0]);
    assertEqual(caseCalls(fx.app.calls).length, 8);
  });

  test("a lock any process holds on the directory refuses a resume before it clears an unfinished case", async () => {
    const p = plan(2);
    state.slow = false;
    assertEqual((await fx.invoke(p))[0], 0);
    const unfinished = join(fx.outDir(), "cases", "c-0002");
    unlinkSync(join(unfinished, "verdict.json"));
    const libc = lockLibc("test");
    if (libc === null) return;
    const fd = openSync(fx.outDir(), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      flock(libc, fd, LOCK_EX | LOCK_NB);
      assertEqual((await fx.invoke(p, { extraArgv: ["--resume"] }))[0], 2);
      assertTrue(existsSync(join(unfinished, "request.json")));
    } finally {
      closeSync(fd);
    }
    assertEqual((await fx.invoke(p, { extraArgv: ["--resume"] }))[0], 0);
  });
});

describe("TestResumeAfterAnInfraAbort", () => {
  // #311, #330: adopted infra cases are never sent again, so each resume sent one case and aborted again until the
  // passes diluted the rate, and then ended `ok`, exit 0.
  const state = { down: 3, seen: 0 };
  const fx = runnerFixture(healthOnly(() => {
    state.seen += 1;
    return state.seen <= state.down ? [500, pd({ message: "down" }), {}] : okResponder();
  }));
  const plan = (count: number, overrides: Record<string, unknown> = {}, split = ["smoke", "full"]): Plan => {
    const p = makePlan(fx.state, fx.app.baseUrl,
      Array.from({ length: count }, (_, i) => makeCase(`c-${String(i + 1).padStart(4, "0")}`, { split })), overrides);
    setIn(p, "execution", "max_attempts", 1);
    setIn(p, "execution", "backoff_s", []);
    return p;
  };
  beforeEach(() => {
    state.down = 3;
    state.seen = 0;
  });

  test("a resume exits 5 again, sends no case and says why, however often", async () => {
    const p = plan(16);
    const [rc, payload, proc] = await fx.invoke(p);
    assertEqual(rc, 5, proc.stdout + proc.stderr);
    assertIn("--resume cannot continue this run: once the app is healthy, start a new run id", getIn(payload, "error"));
    assertNotIn("holdout", getIn(payload, "error"));
    assertEqual(state.seen, 8);
    for (let i = 0; i < 2; i++) {
      const [again, why, second] = await fx.invoke(p, { extraArgv: ["--resume"] });
      assertEqual(again, 5, second.stdout + second.stderr);
      assertIn("in the run being resumed; no case was sent", getIn(why, "error"));
      assertIn("start a new run id", getIn(why, "error"));
      assertEqual(state.seen, 8, "no case sent");
      const results = fx.read("results.json");
      assertEqual([getIn(results, "summary", "status"), getIn(results, "exit_code")], ["aborted_infra", 5]);
      assertEqual((await verifyRun(fx.outDir())).code, 0);
    }
  });

  test("an abort at the last case does not become ok", async () => {
    const p = plan(8);
    assertEqual((await fx.invoke(p))[0], 5);
    assertEqual((await fx.invoke(p, { extraArgv: ["--resume"] }))[0], 5);
    assertEqual(state.seen, 8);
  });

  test("a killed run whose infra rate is within the limit, or under 8 cases, still resumes", async () => {
    await subTests((n: number) => `${n} adopted`, [7, 9], async (n) => {
      state.seen = 0;
      state.down = 2; // 2 of 7 is over the limit, but fewer than 8 cases; 2 of 9 is under it
      const p = plan(12);
      const out = fx.outDir();
      rmSync(out, { recursive: true, force: true });
      // 12 cases with `down` infra end ok; cut back to n finished ones it is a killed run.
      assertEqual((await fx.invoke(p))[0], 0);
      for (let i = n + 1; i <= 12; i++) rmSync(join(out, "cases", `c-${String(i).padStart(4, "0")}`), { recursive: true });
      const [rc, , proc] = await fx.invoke(p, { extraArgv: ["--resume"] });
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      assertEqual(state.seen, 12 + (12 - n), "only the outstanding cases sent");
    });
  });

  test("a holdout run's abort says what a new run id costs", async () => {
    const [rc, payload] = await fx.invoke(plan(8,
      { run_id: "holdout-20260908T120000Z", mode: "holdout", selecting_split: "holdout" }, ["holdout"]));
    assertEqual(rc, 5);
    assertIn("holdout look stays spent, and a new holdout run spends another", getIn(payload, "error"));
  });
});
