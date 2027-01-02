// tests/test_multi_turn.py, all of it. The in-process tests of run_cases came first (stage 3), on
// scripts/run_cases.ts: TestSessionPlaceholder (render_template) and TestRollUpUnion (roll_up). The rest drive the
// runner as a subprocess against SS11's stub apps on support/http.ts, and followed in stage 6 (lane 4), same class
// and test names, same assertions through support/assert.ts. `ts_const("TURN_FILES")` is the import itself here.
import { beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { type JsonValue, PyDict, dumps, get, loads, pyEq } from "../scripts/_pyjson.ts";
import { type PyFloat, float, pyRound, pySum } from "../scripts/_pynum.ts";
import * as run_cases from "../scripts/run_cases.ts";
import { jd } from "./twins.ts";
import { assertEqual, assertFalse, assertGreaterEqual, assertIn, assertIsInstance, assertIsNone, assertLess,
  assertNotEqual, assertNotIn, assertTrue, subTests } from "./support/assert.ts";
import type { FakeReply, Header, Responder } from "./support/http.ts";
import { SCRIPTS, cli, run, useCleanups } from "./support/proc.ts";
import { RUNNER, makeCase, makePlan, otlp, pd, runnerFixture, span } from "./support/runner.ts";
import { LicenceApp, OTHER, TRACE, conversationCase, conversationFixture, licenceCase, withConversation }
  from "./fixtures/lane4-multi_turn.ts";
import { type Dict, at, dict, list, pop, put, withItems, writeJson } from "./fixtures/lane4-util.ts";

describe("TestSessionPlaceholder", () => {
  const template = (): PyDict =>
    jd('{"conversationId": "<session>", "message": "<user turn>", "note": "sid=<session>", "list": ["<session>"]}');

  test("test_unset_session_drops_the_key", () => {
    const body = run_cases.renderTemplate(template(),
      new PyDict<unknown>([["<user turn>", "hi"], ["<session>", null]])) as PyDict;
    expect(body.has("conversationId")).toBe(false);
    expect(body.get("note")).toBe("sid=");
    expect(body.get("message")).toBe("hi");
  });

  test("test_set_session_is_rendered", () => {
    const body = run_cases.renderTemplate(template(),
      new PyDict<unknown>([["<user turn>", "hi"], ["<session>", "abc"]])) as PyDict;
    expect(body.get("conversationId")).toBe("abc");
    expect(body.get("note")).toBe("sid=abc");
    expect(pyEq(body.get("list"), ["abc"])).toBe(true);
  });
});

describe("TestRollUpUnion", () => {
  const v = (verdict: string): PyDict<unknown> => new PyDict<unknown>([["verdict", verdict]]);
  const layers = (pairs: [string, string][]): PyDict<unknown> =>
    new PyDict<unknown>(pairs.map(([name, verdict]) => [name, v(verdict)]));

  test("test_http_alone_on_every_turn_is_a_pass", () => {
    expect(run_cases.rollUp(layers([["t1.http", "pass"], ["t2.http", "pass"]]), null)).toBe("pass");
  });

  test("test_loops_and_http_do_not_carry_an_unscored_turn", () => {
    expect(run_cases.rollUp(layers([["t1.http", "pass"], ["t1.loops", "pass"], ["t2.http", "pass"],
      ["t2.answer", "unscored"]]), null)).toBe("unscored");
  });

  test("test_a_checkpoint_fail_fails_the_union", () => {
    expect(run_cases.rollUp(layers([["t1.routing", "fail"], ["t2.answer", "pass"]]), null)).toBe("fail");
  });
});

// -- through the runner (stage 6, lane 4) -------------------------------------

const msg = (body: JsonValue): string => get(body as Dict, "message", "") as string;
const up = (): FakeReply => [200, pd({ message: "up" }), {}];

describe("TestConversationGate", () => {
  // SS2: invocation.conversation is the only switch.
  const fx = runnerFixture();

  const readRun = (runId: string, ...parts: string[]): JsonValue =>
    loads(readFileSync(join(fx.outDir(runId), ...parts), "utf8"));

  test("test_undeclared_conversation_is_skipped", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [conversationCase()]);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "skipped");
    assertIn("invocation.conversation", at(verdict, "layers", "http", "reason"));
    assertEqual(fx.app.calls.filter((c) => c.path !== "/"), []);
  });

  test("test_a_session_block_turns_nothing_on", async () => {
    // Hard rule 3's history: adapters/dotnet.md shipped a `session` block, and declaring one must never be enough to
    // drive turns.
    const plan = makePlan(fx.state, fx.app.baseUrl, [conversationCase()]);
    put(dict(plan, "adapter", "invocation"), "session", { start: { via: "POST /chat/session" } });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "skipped");
    assertEqual(fx.app.calls.filter((c) => c.path !== "/"), []);
  });

  test("test_manifest_records_the_block", async () => {
    const plan = withConversation(makePlan(fx.state, fx.app.baseUrl), { style: "client-id", memory: "user" });
    let [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(fx.read("manifest.yaml"), "conversation"),
      { style: "client-id", session_from: null, turn_delay_s: 0, memory: "user" });
    const plan2 = makePlan(fx.state, fx.app.baseUrl, null, { run_id: "smoke-20260908T120001Z" });
    [rc, , proc] = await fx.invoke(plan2);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertIsNone(at(readRun("smoke-20260908T120001Z", "manifest.yaml"), "conversation"));
  });
});

describe("TestConversationPreflight", () => {
  // A malformed block is exit 3 before any spend, like a malformed body template: finding out per conversation
  // would bill turn 1 of every case.
  const fx = runnerFixture();

  const assertPreflight = async (fragment: string, block: Record<string, unknown>, requestBody: string | null = null) => {
    const plan = withConversation(makePlan(fx.state, fx.app.baseUrl), block);
    if (requestBody !== null) put(dict(plan, "adapter", "invocation"), "request_body", requestBody);
    const [rc, payload, proc] = await fx.invoke(plan);
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertIn(fragment, at(payload, "error"));
    assertEqual(fx.app.calls, []);
  };

  test("test_bad_style", async () => {
    await assertPreflight("style must be one of", { style: "sticky" });
  });

  test("test_unknown_key", async () => {
    await assertPreflight("unknown key(s)", { style: "client-id", sesion_from: { body: "id" } });
  });

  test("test_server_id_needs_exactly_one_source", async () => {
    const body = '{"conversationId": "<session>", "message": "<user turn>"}';
    const sources = [null, {}, { body: "id", header: "X-Id" }, { cookie: "sid" }, { body: "" }];
    await subTests((source) => `source=${dumps(pd(source))}`, sources, async (source) => {
      await assertPreflight("exactly one of body", { style: "server-id", session_from: source }, body);
    });
  });

  test("test_server_id_needs_the_placeholder", async () => {
    await assertPreflight("no <session> placeholder", { style: "server-id", session_from: { body: "conversationId" } });
  });

  test("test_session_from_is_server_id_only", async () => {
    await assertPreflight("server-id only", { style: "client-id", session_from: { body: "id" } });
  });

  test("test_client_id_needs_uuid", async () => {
    await assertPreflight("no <uuid> placeholder", { style: "client-id" }, '{"message": "<user turn>"}');
  });

  test("test_style_none_needs_a_history", async () => {
    // docs/client-history.md SS2: `none` is legal only beside `history`, so a block still cannot turn a driver on by
    // omission.
    await assertPreflight("legal only beside history", { style: "none" });
  });

  test("test_delay_and_memory", async () => {
    await assertPreflight("turn_delay_s must be", { style: "client-id", turn_delay_s: -1 });
    await assertPreflight("memory must be one of", { style: "client-id", memory: "forever" });
  });
});

// -- the stub apps (SS11) are in fixtures/lane4-multi_turn.ts -----------------

/** The app answers turn 2 with a 200 whose body lacks the declared <answer> field: the final claim cannot be
 * scored. */
function noAnswerOnTurnTwo(licences: LicenceApp): Responder {
  return async (path, body, headers) => {
    const [status, payload, extra] = await licences.call(path, body, headers);
    if (msg(body).includes("expired")) return [200, pd({ error: "boom" }), {}];
    return [status, payload, extra];
  };
}

describe("TestConversationDriver", () => {
  // SS3: live scripted turns in one conversation.
  const { fx, start, asks, planFor, runOk } = conversationFixture();

  test("test_an_app_that_remembers_passes", async () => {
    const app = await start(new LicenceApp().call);
    await runOk(planFor(app, [licenceCase()]));
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "pass");
    assertEqual([at(verdict, "multi_turn"), at(verdict, "turns_sent"), at(verdict, "failed_turn")], [true, 2, null]);
    // The union, keyed t<n>.<layer> (SS3).
    assertEqual(at(verdict, "layers", "t1.answer", "verdict"), "pass");
    assertEqual(at(verdict, "layers", "t2.answer", "verdict"), "pass");
    assertNotIn("answer", at(verdict, "layers"));
    // client-id: one <uuid> for the whole conversation.
    const sids = asks(app).map((c) => at(c.body, "sessionId"));
    assertEqual(sids.length, 2);
    assertEqual(sids[0], sids[1]);
    // The case-level files are the deciding (last) turn's.
    assertEqual(readFileSync(join(fx.outDir(), "cases", "c-convo-01", "answer.txt"), "utf8"),
      "Cairo team expired licences: A");
    assertEqual(fx.read("cases", "c-convo-01", "expect.json"), at(licenceCase(), "expect"));
    assertEqual(at(fx.read("cases", "c-convo-01", "request.json"), "turn"), 2);
  });

  test("test_an_app_that_forgets_fails_at_turn_two", async () => {
    // The bug class this feature exists to catch.
    const app = await start(new LicenceApp({ forget: true }).call);
    await runOk(planFor(app, [licenceCase()]));
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "fail");
    assertEqual([at(verdict, "turns_sent"), at(verdict, "failed_turn")], [2, 2]);
    assertIn("turn 2", at(verdict, "stop_reason"));
    assertEqual(fx.jsonl("verdicts_for_stats.jsonl"), [{ case_id: "c-convo-01", verdict: "fail" }]);
  });

  test("test_a_failed_checkpoint_stops_the_conversation", async () => {
    // Anything sent after a fail is built on a derailed conversation.
    const app = await start((path) => (path === "/" ? up() : [400, pd({ message: "no" }), {}]));
    const c = licenceCase();
    put(dict(c, "input", "turns", 0), "expect", { http: { status: 200 } });
    await runOk(planFor(app, [c]));
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "fail");
    assertEqual([at(verdict, "turns_sent"), at(verdict, "failed_turn")], [1, 1]);
    assertEqual(asks(app).length, 1);
    assertIn("HTTP 400", at(verdict, "stop_reason"));
    assertNotIn("t2.http", at(verdict, "layers"));
  });

  test("test_an_unscored_checkpoint_does_not_stop_it", async () => {
    // `unscored` is the harness unable to look -- a trace-less adapter with no route source -- not the app failing.
    // Stopping there would never send a final turn that CAN be scored.
    const app = await start(new LicenceApp().call);
    const c = licenceCase();
    put(dict(c, "input", "turns", 0), "expect", { route: "licences" });
    await runOk(planFor(app, [c]));
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "layers", "t1.routing", "verdict"), "unscored");
    assertEqual(asks(app).length, 2);
    assertEqual(at(verdict, "verdict"), "pass");
  });

  test("test_a_checkpoint_cannot_certify_an_unscored_final_turn", async () => {
    // SS1: the final turn is the claim. A passing turn-1 checkpoint used to carry this case to `pass` (2026-10-06
    // review).
    const app = await start(noAnswerOnTurnTwo(new LicenceApp()));
    await runOk(planFor(app, [licenceCase()]));
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "layers", "t1.answer", "verdict"), "pass");
    assertEqual(at(verdict, "verdict"), "unscored");
    assertEqual(at(fx.read("cases", "c-convo-01", "turns", "2", "verdict.json"), "verdict"), "unscored");
    assertIsNone(at(verdict, "failed_turn"));
  });

  test("test_an_every_turn_copy_cannot_certify_it_either", async () => {
    const app = await start(noAnswerOnTurnTwo(new LicenceApp()));
    const c = licenceCase("c-convo-01", { every_turn: { answer: { must_not_contain: ["zzz"] } } });
    pop(dict(c, "input", "turns", 0), "expect");
    put(c, "expect", {});
    await runOk(planFor(app, [c]));
    assertEqual(at(fx.read("cases", "c-convo-01", "verdict.json"), "verdict"), "unscored");
  });

  test("test_an_http_only_final_turn_beside_a_graded_checkpoint", async () => {
    // The final turn's own rollup is `pass` by rule 6 here, so "the final turn passed" alone would not have caught
    // it.
    const app = await start(new LicenceApp({ forget: true }).call);
    const c = licenceCase();
    put(c, "expect", { http: { status: 200 } });
    await runOk(planFor(app, [c]));
    assertEqual(at(fx.read("cases", "c-convo-01", "verdict.json"), "verdict"), "unscored");
  });

  test("test_a_liveness_only_conversation_still_passes", async () => {
    const app = await start(new LicenceApp().call);
    const c = licenceCase();
    pop(dict(c, "input", "turns", 0), "expect");
    put(c, "expect", { http: { status: 200 } });
    await runOk(planFor(app, [c]));
    assertEqual(at(fx.read("cases", "c-convo-01", "verdict.json"), "verdict"), "pass");
  });

  test("test_a_demoted_repeat_folds_to_unscored", async () => {
    const licences = new LicenceApp();
    let n = 0;
    const app = await start(async (path, body, headers) => {
      const [status, payload, extra] = await licences.call(path, body, headers);
      if (path !== "/") {
        n += 1;
        if (n === 4) return [200, pd({ error: "boom" }), {}];
      }
      return [status, payload, extra];
    });
    const plan = planFor(app, [licenceCase()]);
    put(plan, "k", 2);
    await runOk(plan);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(list(verdict, "repeats").map((r) => at(r, "verdict")), ["pass", "unscored"]);
    assertEqual(at(verdict, "verdict"), "unscored");
  });

  test("test_every_turn_checks_a_turn_with_no_expect_of_its_own", async () => {
    const app = await start(new LicenceApp().call);
    const c = licenceCase("c-convo-01", { every_turn: { answer: { must_not_contain: ["(expired)"] } } });
    pop(dict(c, "input", "turns", 0), "expect");
    await runOk(planFor(app, [c]));
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual([at(verdict, "verdict"), at(verdict, "failed_turn")], ["fail", 1]);
  });

  test("test_repeats_rerun_the_whole_conversation", async () => {
    const app = await start(new LicenceApp().call);
    const plan = planFor(app, [licenceCase()]);
    put(plan, "k", 2);
    await runOk(plan);
    const sids = asks(app).map((c) => at(c.body, "sessionId"));
    assertEqual(sids.length, 4);
    assertEqual(new Set(sids).size, 2);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(list(verdict, "repeats").map((r) => [at(r, "verdict"), at(r, "turns_sent")]), [["pass", 2], ["pass", 2]]);
  });

  test("test_latency_is_the_sum_of_the_turns", async () => {
    const app = await start(new LicenceApp().call);
    await runOk(planFor(app, [licenceCase()]));
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    const turns = ["1", "2"].map((turn) => at(fx.read("cases", "c-convo-01", "turns", turn, "response.json"), "latency_s"));
    // Not `> 0`: each turn is rounded to the millisecond, and a stub on localhost can answer both in under half of one
    // (a CI flake, 2026-10-09).
    assertIsInstance(at(verdict, "latency_s"), "float");
    assertEqual(at(verdict, "latency_s"), pyRound(pySum(turns as number[]), 3));
  });

  test("test_max_turns_skips_a_longer_case", async () => {
    const app = await start(new LicenceApp().call);
    const c = licenceCase();
    list(c, "input", "turns").unshift(pd({ user: "hello" }));
    const plan = planFor(app, [c]);
    put(dict(plan, "execution"), "max_turns", 2);
    await runOk(plan);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "skipped");
    assertIn("execution.max_turns 2", at(verdict, "layers", "http", "reason"));
    assertEqual(asks(app), []);
  });

  test("test_a_claim_the_runner_would_drop_is_refused", async () => {
    // Each shape below is a validator ERROR; run unvalidated, the runner used to drop the claim and score an
    // http-only pass on an app that forgets (2026-10-06 review).
    const finalTurnExpect = (c: Dict) => void put(dict(c, "input", "turns", 1), "expect", pop(c, "expect"));
    const bareString = (c: Dict) => void (list(c, "input", "turns")[0] = "show me the licences");
    const both = (c: Dict) => void put(dict(c, "input"), "messages", [{ role: "user", content: "x" }]);
    const mutations: [string, (c: Dict) => void][] = [
      ["final_turn_expect", finalTurnExpect], ["bare_string", bareString], ["both", both],
    ];
    await subTests(([name]) => `mutate=${name}`, mutations, async ([, mutate]) => {
      rmSync(fx.outDir(), { recursive: true, force: true });
      const app = await start(new LicenceApp({ forget: true }).call);
      const c = licenceCase();
      mutate(c);
      await runOk(planFor(app, [c]));
      const verdict = fx.read("cases", "c-convo-01", "verdict.json");
      assertEqual(at(verdict, "verdict"), "skipped");
      assertIn("malformed", at(verdict, "layers", "http", "reason"));
      assertEqual(asks(app), []);
    });
  });

  test("test_max_turns_is_validated", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    put(dict(plan, "execution"), "max_turns", 1);
    const [rc, payload] = await fx.invoke(plan);
    assertEqual(rc, 2);
    assertIn("execution.max_turns", at(payload, "error"));
  });
});

describe("TestRestartOnRetry", () => {
  // SS3: a retryable outcome on any turn restarts the conversation.
  const { fx, start, asks, planFor, runOk } = conversationFixture();

  test("test_a_turn_stored_then_timed_out_restarts_from_turn_one", async () => {
    // The app stores turn 2 and then times out. Re-sending turn 2 into that session would show it twice ("you
    // already asked that"); a restart opens a fresh session and the conversation passes.
    const licences = new LicenceApp();
    let firstSid: unknown = null;
    const app = await start(async (path, body, headers) => {
      const reply = await licences.call(path, body, headers);
      if (path !== "/" && msg(body).includes("expired") && (firstSid === null || pyEq(firstSid, at(body, "sessionId")))) {
        firstSid = at(body, "sessionId");
        await Bun.sleep(1500);
      }
      return reply;
    });
    const plan = planFor(app, [licenceCase()]);
    put(dict(plan, "execution"), "timeout_s", 1);
    await runOk(plan);
    const sids = asks(app).map((c) => at(c.body, "sessionId"));
    assertEqual(sids.length, 4);
    assertEqual(sids[0], sids[1]);
    assertEqual(sids[2], sids[3]);
    assertNotEqual(sids[0], sids[2]);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "pass");
    assertEqual(at(fx.read("cases", "c-convo-01", "response.json"), "attempts"), 2);
  });

  test("test_the_same_5xx_at_the_same_turn_on_every_attempt", async () => {
    const app = await start((path, body) => {
      if (path === "/") return up();
      if (msg(body).includes("expired")) return [500, pd({ error: "boom" }), {}];
      return [200, pd({ message: "Cairo team licences" }), {}];
    });
    await runOk(planFor(app, [licenceCase()]));
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "infra_error");
    assertEqual(at(verdict, "repeated_5xx"), { status: 500, attempts: 2, turn: 2 });
    assertEqual(at(verdict, "failed_turn"), 2);
    // Turn 1 is replayed on every attempt: the cost the spec states.
    assertEqual(asks(app).length, 4);
    const summary = at(fx.read("results.json"), "summary");
    assertEqual(at(summary, "repeated_5xx"), 1);
  });

  test("test_a_408_on_turn_two_restarts_the_conversation_and_passes", async () => {
    // #327: a 408 was the turn's reply, so the turn failed on its status. It restarts the conversation, as a 5xx.
    const licences = new LicenceApp();
    let n = 0;
    const app = await start((path, body, headers) => {
      if (path !== "/") {
        n += 1;
        if (n === 2) return [408, pd({ error: "request timeout" }), {}];
      }
      return licences.call(path, body, headers);
    });
    await runOk(planFor(app, [licenceCase()]));
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual([at(verdict, "verdict"), at(verdict, "repeated_5xx")], ["pass", null]);
    assertEqual(asks(app).length, 4, "turn 1, the 408, then both turns again");
  });

  test("test_a_429_on_turn_one_restarts_and_passes", async () => {
    const licences = new LicenceApp();
    let n = 0;
    const app = await start((path, body, headers) => {
      if (path !== "/") {
        n += 1;
        if (n === 1) return [429, pd({ error: "slow down" }), {}];
      }
      return licences.call(path, body, headers);
    });
    await runOk(planFor(app, [licenceCase()]));
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "pass");
    assertIsNone(at(verdict, "repeated_5xx"));
  });
});

describe("TestServerId", () => {
  // SS2: the app mints the id on turn 1; <session> carries it after.
  const BODY = '{"conversationId": "<session>", "message": "<user turn>"}';
  const { fx, start, asks, planFor, runOk } = conversationFixture();

  const serverApp = (mintIn = "body", header = "X-Conversation-ID") => {
    const licences = new LicenceApp({ sessionKey: "conversationId" });
    return start(async (path, body, headers) => {
      if (path === "/") return up();
      if (get(body as Dict, "conversationId") === null) {
        const minted = withItems(body, { conversationId: "conv-1" });
        const [, payload] = await licences.call(path, minted as JsonValue, headers);
        if (mintIn === "body") return [200, withItems(payload, { conversationId: "conv-1" }), {}];
        if (mintIn === "header") return [200, payload, { [header]: "conv-1" }];
        return [200, payload, {}];
      }
      return licences.call(path, body, headers);
    });
  };

  const serverPlan = (app: { baseUrl: string }, source: Record<string, unknown>) => {
    const plan = planFor(app, [licenceCase()], { style: "server-id", session_from: source });
    put(dict(plan, "adapter", "invocation"), "request_body", BODY);
    return plan;
  };

  test("test_from_the_body_and_omitted_on_turn_one", async () => {
    const app = await serverApp("body");
    await runOk(serverPlan(app, { body: "conversationId" }));
    const bodies = asks(app).map((c) => c.body);
    // Omitted, not null: an app binding a non-nullable id 400s on null.
    assertNotIn("conversationId", bodies[0]);
    assertEqual(at(bodies[1], "conversationId"), "conv-1");
    assertEqual(at(fx.read("cases", "c-convo-01", "verdict.json"), "verdict"), "pass");
  });

  test("test_from_a_header_case_insensitively", async () => {
    const app = await serverApp("header");
    await runOk(serverPlan(app, { header: "x-conversation-id" }));
    assertEqual(at(asks(app)[1]?.body, "conversationId"), "conv-1");
    assertEqual(at(fx.read("cases", "c-convo-01", "verdict.json"), "verdict"), "pass");
  });

  test("test_a_passing_checkpoint_does_not_rescue_a_missing_session", async () => {
    const app = await serverApp("nowhere");
    const plan = serverPlan(app, { body: "conversationId" });
    await runOk(plan);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "layers", "t1.answer", "verdict"), "pass");
    assertEqual(at(verdict, "verdict"), "unscored");
  });

  test("test_no_session_on_turn_one_is_unscored_and_turn_two_unsent", async () => {
    const app = await serverApp("nowhere");
    await runOk(serverPlan(app, { body: "conversationId" }));
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "unscored");
    assertEqual(asks(app).length, 1);
    assertIn("session_from.body", at(verdict, "stop_reason"));
    assertIsNone(at(verdict, "failed_turn"));
  });
});

describe("TestCookieStyle", () => {
  // SS2: a session cookie, under cookie AUTH, reaches turn 2.
  const { fx, start, asks, planFor } = conversationFixture();

  const cookieApp = (failTurnTwoOnce = false) => {
    const licences = new LicenceApp();
    let failed = false;
    return start(async (path, body, headers) => {
      if (path === "/") return up();
      const cookies = new Map<string, string>();
      for (const part of (headers.get("Cookie") || "").split(";")) {
        if (!part.includes("=")) continue;
        const t = part.trim();
        const eq = t.indexOf("=");
        cookies.set(t.slice(0, eq), t.slice(eq + 1));
      }
      if (cookies.get("auth") !== "secret-auth") return [401, pd({ message: "no auth cookie" }), {}];
      let sid = cookies.get("sid");
      if (sid === undefined) {
        // Turn 1: a fresh session. The session cookie is the FIRST of two Set-Cookie headers, so last-one-wins loses
        // it. (MultiHeaders in the Python: a list of pairs, which FakeApp sends as they are.)
        sid = `s${licences.history.size + 1}`;
        const [, payload] = await licences.call(path, withItems(body, { sessionId: sid }) as JsonValue, headers);
        const pairs: Header[] = [["Set-Cookie", `sid=${sid}; Path=/`], ["Set-Cookie", "theme=dark; Path=/"]];
        return [200, payload, pairs];
      }
      if (failTurnTwoOnce && !failed) {
        failed = true;
        return [503, pd({ error: "busy" }), {}];
      }
      return licences.call(path, withItems(body, { sessionId: sid }) as JsonValue, headers);
    });
  };

  const cookiePlan = (app: { baseUrl: string }) => {
    const plan = planFor(app, [licenceCase()], { style: "cookie" });
    put(dict(plan, "adapter", "invocation"), "auth", { type: "cookie", cookie_env: "APP_COOKIE" });
    return plan;
  };

  const invokeCookie = async (plan: Dict) => {
    const [rc, , proc] = await fx.invoke(plan, { env: { APP_COOKIE: "auth=secret-auth" } });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
  };

  /** Every file under `dir`, read as text with errors="replace". */
  const treeText = (dir: string): string => {
    const decoder = new TextDecoder("utf-8");
    let out = "";
    for (const rel of readdirSync(dir, { recursive: true }) as string[]) {
      const path = join(dir, rel);
      if (statSync(path).isFile()) out += decoder.decode(readFileSync(path));
    }
    return out;
  };

  test("test_session_cookie_and_auth_cookie_in_one_header", async () => {
    const app = await cookieApp();
    await invokeCookie(cookiePlan(app));
    const a = asks(app);
    assertEqual(a.length, 2);
    assertEqual(at(a[0]?.headers, "Cookie"), "auth=secret-auth");
    const turnTwo = at(a[1]?.headers, "Cookie") as string;
    assertTrue(turnTwo.startsWith("auth=secret-auth; "), turnTwo);
    assertIn("sid=s1", turnTwo);
    assertIn("theme=dark", turnTwo);
    assertEqual(at(fx.read("cases", "c-convo-01", "verdict.json"), "verdict"), "pass");
    // A session cookie is a credential: never on disk.
    const sent = fx.read("cases", "c-convo-01", "request.json");
    assertEqual(at(sent, "headers_sent", "Cookie"), "<redacted>");
    const tree = treeText(fx.outDir());
    assertNotIn("sid=s1", tree);
    assertNotIn("secret-auth", tree);
  });

  test("test_a_required_header_rides_every_turn", async () => {
    // #50: invocation.headers beside the cookie jar, turn by turn.
    const app = await cookieApp();
    const plan = cookiePlan(app);
    put(dict(plan, "adapter", "invocation"), "headers", { Origin: "http://app.test" });
    await invokeCookie(plan);
    const a = asks(app);
    assertEqual(a.length, 2);
    assertEqual(a.map((x) => get(x.headers, "Origin")), ["http://app.test", "http://app.test"]);
    assertIn("sid=s1", at(a[1]?.headers, "Cookie"));
  });

  test("test_a_restart_gets_a_fresh_jar", async () => {
    const app = await cookieApp(true);
    await invokeCookie(cookiePlan(app));
    const cookies = asks(app).map((c) => at(c.headers, "Cookie"));
    assertEqual(cookies.length, 4);
    assertIn("sid=s1", cookies[1]);
    // Attempt 2's turn 1 carries no cookie from the abandoned attempt.
    assertEqual(cookies[2], "auth=secret-auth");
    assertIn("sid=s2", cookies[3]);
    assertEqual(at(fx.read("cases", "c-convo-01", "verdict.json"), "verdict"), "pass");
  });
});

describe("TestSharedTraceId", () => {
  // SS5: two turns returning one trace id cannot be attributed.
  const { fx, runOk, traced } = conversationFixture();

  test("test_a_reused_trace_id_makes_every_trace_layer_unscorable", async () => {
    await runOk(await traced([TRACE, TRACE]));
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    const layers = at(verdict, "layers");
    for (const name of ["t1.loops", "t2.loops", "t2.trajectory"]) {
      assertEqual(at(layers, name, "verdict"), "unscorable", name);
      assertIn("same trace id", at(layers, name, "blocked_by"));
    }
    assertEqual(at(layers, "t1.trajectory", "verdict"), "n/a");
    // The answer still scores: honest degradation, not a lost case.
    assertEqual(at(verdict, "verdict"), "pass");
    assertFalse(at(verdict, "trace", "collected"));
  });

  test("test_distinct_trace_ids_score_per_turn", async () => {
    await runOk(await traced([TRACE, OTHER]));
    const layers = at(fx.read("cases", "c-convo-01", "verdict.json"), "layers");
    assertEqual(at(layers, "t2.trajectory", "verdict"), "pass");
    assertEqual(at(layers, "t1.loops", "verdict"), "pass");
  });
});

describe("TestTurnTree", () => {
  // SS7: every sent turn on disk, and --verify holding the tree to it.
  const { fx, start, planFor, runOk, traced } = conversationFixture();

  const verify = async (): Promise<[number, JsonValue]> => {
    const proc = await run([...cli(RUNNER), "--verify", fx.outDir()]);
    return [proc.code, loads(proc.stdout)];
  };

  const runLicences = async (k = 1, cases: unknown[] | null = null): Promise<string> => {
    const app = await start(new LicenceApp().call);
    const plan = planFor(app, cases ?? [licenceCase()]);
    put(plan, "k", k);
    await runOk(plan);
    return join(fx.outDir(), "cases", "c-convo-01");
  };

  const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

  test("test_every_sent_turn_has_its_five_files", async () => {
    const caseDir = await runLicences();
    for (const turn of ["1", "2"]) {
      for (const name of run_cases.TURN_FILES) {
        assertTrue(isFile(join(caseDir, "turns", turn, name)), `turns/${turn}/${name}`);
      }
    }
    const turnOne = loads(readFileSync(join(caseDir, "turns", "1", "verdict.json"), "utf8"));
    assertEqual([at(turnOne, "turn"), at(turnOne, "verdict")], [1, "pass"]);
    assertEqual(loads(readFileSync(join(caseDir, "turns", "1", "expect.json"), "utf8")), { answer: { must_contain: ["Cairo"] } });
    assertEqual((await verify())[0], 0);
  });

  test("test_verify_names_a_missing_turn_file", async () => {
    const caseDir = await runLicences();
    unlinkSync(join(caseDir, "turns", "2", "answer.txt"));
    const [rc, payload] = await verify();
    assertEqual(rc, 6);
    assertIn("cases/c-convo-01/turns/2/answer.txt (the case is " + "multi-turn)", at(payload, "missing_artifacts"));
  });

  test("test_verify_counts_turns_against_turns_sent", async () => {
    const caseDir = await runLicences();
    rmSync(join(caseDir, "turns", "2"), { recursive: true });
    const [rc, payload] = await verify();
    assertEqual(rc, 6);
    assertTrue(list(payload, "missing_artifacts").some((m) => (m as string).includes("expected turns 1..2")), dumps(payload));
    cpSync(join(caseDir, "turns", "1"), join(caseDir, "turns", "2"), { recursive: true });
    cpSync(join(caseDir, "turns", "1"), join(caseDir, "turns", "3"), { recursive: true });
    assertEqual((await verify())[0], 6);
  });

  // The walk went up to the number the file claims: hours for 1e9, so a run past the time limit is the old hang.
  const verifyInTime = async (): Promise<string[]> => {
    const proc = await run([...cli(RUNNER), "--verify", fx.outDir()], { timeoutS: 20 });
    assertEqual(proc.code, 6, proc.stderr);
    return list(loads(proc.stdout), "missing_artifacts") as string[];
  };

  const claim = (caseDir: string, edit: (verdict: Dict) => void): void => {
    const path = join(caseDir, "verdict.json");
    const verdict = loads(readFileSync(path, "utf8")) as Dict;
    edit(verdict);
    writeFileSync(path, dumps(verdict));
  };

  test.each([1_000_000_000, 10n ** 30n])("a turns_sent of %p is refused in time, its missing turns not all listed", async (huge) => {
    const caseDir = await runLicences();
    claim(caseDir, (v) => v.set("turns_sent", huge));
    const problems = await verifyInTime();
    assertIn(`cases/c-convo-01/turns (holds ['1', '2'], expected turns 1..${huge}: verdict.json's turns_sent; ` +
      "files checked for turns 1..22 only)", problems);
    const files = problems.filter((p) => /\/turns\/\d+\//.test(p));
    assertEqual(files.length, 20 * run_cases.TURN_FILES.length);
    assertTrue(files.every((p) => Number(/\/turns\/(\d+)\//.exec(p)?.[1]) > 2), dumps(files));
  });

  test("a repeat's huge turns_sent is refused in time", async () => {
    const caseDir = await runLicences(2);
    claim(caseDir, (v) => (at(v, "repeats", 1) as Dict).set("turns_sent", 1_000_000_000));
    const problems = await verifyInTime();
    assertTrue(problems.some((p) => p.startsWith("cases/c-convo-01/repeats/2/turns (holds ['1', '2'], expected turns 1..1000000000: ")),
      dumps(problems));
    assertFalse(problems.some((p) => p.startsWith("cases/c-convo-01/turns")), dumps(problems));
  });

  // Read as 0, a negative count matched a repeat whose turns are gone.
  test("a repeat's negative turns_sent is not a count", async () => {
    const caseDir = await runLicences(2);
    assertEqual((await verify())[0], 0);
    claim(caseDir, (v) => (at(v, "repeats", 1) as Dict).set("turns_sent", -3));
    rmSync(join(caseDir, "repeats", "2", "turns"), { recursive: true });
    const [rc, payload] = await verify();
    assertEqual([rc, at(payload, "missing_artifacts")], [6, ["cases/c-convo-01/repeats/2/turns (turns_sent is -3, not a count)"]]);
  });

  test("a repeat that sent no turn still verifies", async () => {
    const caseDir = await runLicences(2);
    rmSync(join(caseDir, "repeats", "2", "turns"), { recursive: true });
    claim(caseDir, (v) => (at(v, "repeats", 1) as Dict).set("turns_sent", 0));
    assertEqual((await verify())[0], 0);
  });

  test("a missing, an extra and a misnumbered turn keep their messages", () => {
    const root = join(fx.state, "tree");
    const tree = (...turns: (string | number)[]): void => {
      rmSync(root, { recursive: true, force: true });
      for (const turn of turns) {
        mkdirSync(join(root, "turns", String(turn)), { recursive: true });
        for (const name of run_cases.TURN_FILES) writeFileSync(join(root, "turns", String(turn), name), "{}");
      }
    };
    const check = (sent: unknown): string[] =>
      run_cases.checkTurnTree(root, new PyDict<unknown>([["multi_turn", true], ["turns_sent", sent]]), "c");
    const count = (holds: string, sent: number): string =>
      `c/turns (holds ${holds}, expected turns 1..${sent}: verdict.json's turns_sent)`;
    const files = (turn: number): string[] => run_cases.TURN_FILES.map((name) => `c/turns/${turn}/${name} (the case is multi-turn)`);
    const upTo = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

    tree(1, 2);
    assertEqual(check(2), []);
    assertEqual(check(3), [count("['1', '2']", 3), ...files(3)]);
    assertEqual(check(1), [count("['1', '2']", 1)]);
    tree(1, 3);
    assertEqual(check(2), [count("['1', '3']", 2), ...files(2)]);
    tree(1, "02");
    assertEqual(check(2), [count("['02', '1']", 2), ...files(2)]);
    tree();
    assertEqual(check(0), []);
    assertEqual(check(20), [count("nothing", 20), ...upTo(20).flatMap(files)]);
    // A conversation longer than the cap is still checked to its last turn.
    tree(...upTo(30));
    assertEqual(check(30), []);
    unlinkSync(join(root, "turns", "30", "answer.txt"));
    assertEqual(check(30), ["c/turns/30/answer.txt (the case is multi-turn)"]);
  });

  test("test_a_stray_file_is_not_a_turn", async () => {
    const caseDir = await runLicences();
    writeFileSync(join(caseDir, "turns", ".DS_Store"), "x");
    assertEqual((await verify())[0], 0);
  });

  test("test_a_single_turn_case_has_no_turns", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    await runOk(plan);
    const caseDir = join(fx.outDir(), "cases", "c-0001");
    assertFalse(existsSync(join(caseDir, "turns")));
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual([at(verdict, "multi_turn"), at(verdict, "turns_sent")], [false, 1]);
    assertEqual((await verify())[0], 0);
    mkdirSync(join(caseDir, "turns", "1"), { recursive: true });
    const [rc, payload] = await verify();
    assertEqual(rc, 6);
    assertTrue(list(payload, "missing_artifacts").some((m) => (m as string).includes("a single-turn case has no turns/")));
  });

  test("test_a_skipped_conversation_sent_no_turn", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl, [licenceCase()]);
    await runOk(plan);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual([at(verdict, "verdict"), at(verdict, "multi_turn"), at(verdict, "turns_sent")], ["skipped", true, 0]);
    assertEqual((await verify())[0], 0);
  });

  test("test_repeats_hold_their_turns", async () => {
    const caseDir = await runLicences(2);
    for (const n of ["1", "2"]) {
      for (const turn of ["1", "2"]) {
        for (const name of run_cases.TURN_FILES) {
          assertTrue(isFile(join(caseDir, "repeats", n, "turns", turn, name)), `repeats/${n}/turns/${turn}/${name}`);
        }
      }
    }
    assertEqual((await verify())[0], 0);
    unlinkSync(join(caseDir, "repeats", "2", "turns", "2", "request.json"));
    const [rc, payload] = await verify();
    assertEqual(rc, 6);
    assertIn("cases/c-convo-01/repeats/2/turns/2/request.json (the " + "case is multi-turn)", at(payload, "missing_artifacts"));
  });

  test("test_a_turns_trace_is_required_when_collected", async () => {
    await runOk(await traced([TRACE, OTHER]));
    const caseDir = join(fx.outDir(), "cases", "c-convo-01");
    for (const turn of ["1", "2"]) {
      for (const name of run_cases.TURN_TRACE_FILES) assertTrue(isFile(join(caseDir, "turns", turn, name)));
    }
    // #327: a turn's trace.json holds that turn's trace, not the store both came from.
    for (const [turn, own, other] of [["1", TRACE, OTHER], ["2", OTHER, TRACE]] as const) {
      const text = readFileSync(join(caseDir, "turns", turn, "trace.json"), "utf8");
      assertIn(own, text);
      assertNotIn(other, text);
    }
    assertEqual((await verify())[0], 0);
    unlinkSync(join(caseDir, "turns", "1", "trace.json"));
    const [rc, payload] = await verify();
    assertEqual(rc, 6);
    assertIn("cases/c-convo-01/turns/1/trace.json (a trace was " + "collected for this turn)", at(payload, "missing_artifacts"));
  });

  test("test_a_turn_whose_tool_request_shows_no_tool_span_is_marked", async () => {
    // #335: turn 1's model asked for a tool its trace does not show, turn 2's did not. No verdict moves.
    const plan = await traced([TRACE, OTHER]);
    const asked = span(TRACE, "aaaaaaaaaaaaaa00", "chat", "m",
      { attrs: { "gen_ai.response.finish_reasons": '["tool_calls"]' } });
    writeFileSync(join(fx.tmp, "spans.json"),
      dumps(otlp([asked, span(OTHER, "aaaaaaaaaaaaaa10", "execute_tool", "list_licences")])));
    await runOk(plan);
    const turn = (n: string): JsonValue => fx.read("cases", "c-convo-01", "turns", n, "verdict.json");
    assertEqual([at(turn("1"), "trace", "tools_untraced"), at(turn("2"), "trace", "tools_untraced")], [true, false]);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual([at(verdict, "verdict"), at(verdict, "trace", "tools_untraced")], ["pass", true]);
    assertEqual(at(fx.read("results.json"), "summary", "untraced_tools"), { cases: 1, case_ids: ["c-convo-01"] });
    assertEqual((await verify())[0], 0);
  });

  test("test_a_turn_with_unread_tool_spans_never_passes", async () => {
    // #334: turn 1's tool call is an openinference span beside a gen_ai one. Turn 2's trace is read as ever.
    const plan = await traced([TRACE, OTHER]);
    const foreign = span(TRACE, "aaaaaaaaaaaaaa01", "execute_tool", "refund_order");
    foreign.set("attributes", pd([{ key: "openinference.span.kind", value: { stringValue: "TOOL" } }]));
    writeFileSync(join(fx.tmp, "spans.json"), dumps(otlp([span(TRACE, "aaaaaaaaaaaaaa00", "chat", "m"), foreign,
      span(OTHER, "aaaaaaaaaaaaaa10", "execute_tool", "list_licences")])));
    await runOk(plan);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "infra_incomplete");
    assertEqual(at(verdict, "layers", "t1.loops", "verdict"), "infra_incomplete");
    assertIn("in a form evalup does not read", at(verdict, "layers", "t1.loops", "reason"));
    assertEqual((await verify())[0], 0);
  });

  test("test_a_turn_with_a_partial_mix_is_marked_and_scored_as_before", async () => {
    // #334: turn 1 has a tool span evalup reads and one it does not. No verdict moves.
    const plan = await traced([TRACE, OTHER]);
    const foreign = span(TRACE, "aaaaaaaaaaaaaa02", "execute_tool", "refund_order");
    foreign.set("attributes", pd([{ key: "mlflow.spanType", value: { stringValue: "TOOL" } }]));
    writeFileSync(join(fx.tmp, "spans.json"), dumps(otlp([span(TRACE, "aaaaaaaaaaaaaa00", "chat", "m"),
      span(TRACE, "aaaaaaaaaaaaaa01", "execute_tool", "list_licences"), foreign,
      span(OTHER, "aaaaaaaaaaaaaa10", "execute_tool", "list_licences")])));
    await runOk(plan);
    const turn = (n: string): JsonValue => fx.read("cases", "c-convo-01", "turns", n, "verdict.json");
    assertEqual([at(turn("1"), "trace", "tools_partly_unread"), at(turn("2"), "trace", "tools_partly_unread")], [true, false]);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual([at(verdict, "verdict"), at(verdict, "trace", "tools_partly_unread")], ["pass", true]);
    assertEqual(at(fx.read("results.json"), "summary", "partly_unread_tools"), { cases: 1, case_ids: ["c-convo-01"] });
    assertEqual((await verify())[0], 0);
  });

  test("test_turns_sharing_a_trace_id_are_not_marked", async () => {
    // Turn 1 was marked, then turn 2 returned its trace id: no layer reads that trace, so nothing is said of it.
    const plan = await traced([TRACE, TRACE]);
    writeFileSync(join(fx.tmp, "spans.json"), dumps(otlp([span(TRACE, "aaaaaaaaaaaaaa00", "chat", "m",
      { attrs: { "gen_ai.response.finish_reasons": '["tool_calls"]' } })])));
    await runOk(plan);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual([at(verdict, "trace", "collected"), at(verdict, "trace", "tools_untraced")], [false, false]);
    assertEqual(at(fx.read("results.json"), "summary", "untraced_tools"), null);
  });

  test("test_turns_sharing_a_trace_id_are_not_marked_partly_unread", async () => {
    // #334's partial mix (Langfuse beside execute_tool) on turn 1, then turn 2 returned the same trace id.
    const plan = await traced([TRACE, TRACE]);
    const foreign = span(TRACE, "aaaaaaaaaaaaaa02", "execute_tool", "refund_order");
    foreign.set("attributes", pd([{ key: "langfuse.observation.type", value: { stringValue: "tool" } }]));
    writeFileSync(join(fx.tmp, "spans.json"), dumps(otlp([span(TRACE, "aaaaaaaaaaaaaa00", "chat", "m"),
      span(TRACE, "aaaaaaaaaaaaaa01", "execute_tool", "list_licences"), foreign])));
    await runOk(plan);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual([at(verdict, "trace", "collected"), at(verdict, "trace", "tools_partly_unread")], [false, false]);
    for (const n of ["1", "2"]) {
      assertEqual(at(fx.read("cases", "c-convo-01", "turns", n, "verdict.json"), "trace", "tools_partly_unread"), false, n);
    }
    assertEqual(at(fx.read("results.json"), "summary", "partly_unread_tools"), null);
  });
});

describe("TestRoutingStaysSingleTurn", () => {
  // SS4: the run-level routing report keeps meaning single-turn routing, and its file is required only by a
  // single-turn routing row. The two changes together, or every run with a conversation ends incomplete.
  const { fx, start, planFor, runOk } = conversationFixture();

  const routedApp = () => {
    const licences = new LicenceApp();
    return start(async (path, body, headers) => {
      const [status, payload, extra] = await licences.call(path, body, headers);
      return [status, withItems(payload, { route: "licences" }), extra];
    });
  };

  const routedConversation = () => {
    const c = licenceCase();
    put(dict(c, "expect"), "route", "licences");
    return c;
  };

  const planRouted = (app: { baseUrl: string }, cases: unknown[]) => {
    const plan = planFor(app, cases);
    put(dict(plan, "adapter", "invocation"), "route_from_response", "route");
    return plan;
  };

  test("test_a_conversation_alone_requires_no_routing_file", async () => {
    const app = await routedApp();
    const plain = makeCase("c-plain", { expect: { answer: { must_contain: ["hello"] } } });
    put(plain, "input", { messages: [{ role: "user", content: "hi" }] });
    const [rc, , proc] = await fx.invoke(planRouted(app, [plain, routedConversation()]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "layers", "t2.routing", "verdict"), "pass");
    assertFalse(existsSync(join(fx.outDir(), "routing_results.jsonl")));
  });

  test("test_only_single_turn_rows_reach_the_report", async () => {
    const app = await routedApp();
    const routed = makeCase("c-routed", { expect: { route: "licences" } });
    await runOk(planRouted(app, [routed, routedConversation()]));
    assertEqual(fx.jsonl("routing_results.jsonl").map((row) => at(row, "case_id")), ["c-routed"]);
  });
});

describe("TestOneConversationOneRow", () => {
  // SS4: verdicts.jsonl, results.json and the gate see one row per conversation; the row says how far it got; the
  // summary keeps the conversations' own rate beside the blend.
  const { fx, start, planFor, runOk } = conversationFixture();

  const mixedRun = async (forget = true, memory: string | null = null) => {
    const app = await start(new LicenceApp({ forget }).call);
    const plain = makeCase("c-plain", { expect: { answer: { must_contain: ["hello"] } } });
    const block: Record<string, unknown> = { style: "client-id" };
    if (memory) block["memory"] = memory;
    await runOk(planFor(app, [plain, licenceCase()], block));
  };

  const gate = async (): Promise<string> => {
    const proc = await run([...cli(join(SCRIPTS, "gate.ts")), fx.outDir()]);
    return proc.stdout + proc.stderr;
  };

  test("test_rows_carry_the_conversation_fields", async () => {
    await mixedRun();
    const fields = ["multi_turn", "turns_sent", "failed_turn"];
    for (const rows of [fx.jsonl("verdicts.jsonl"), list(fx.read("results.json"), "cases")]) {
      const byId = new Map(rows.map((row) => [at(row, "case_id") as string, row]));
      const pick = (id: string) => new PyDict(fields.map((k) => [k, at(byId.get(id), k)]));
      assertEqual(pick("c-convo-01"), { multi_turn: true, turns_sent: 2, failed_turn: 2 });
      assertEqual(pick("c-plain"), { multi_turn: false, turns_sent: 1, failed_turn: null });
    }
    // stats.ts's input is unchanged: one {case_id, verdict} per case.
    const stats = fx.jsonl("verdicts_for_stats.jsonl")
      .sort((a, b) => ((at(a, "case_id") as string) < (at(b, "case_id") as string) ? -1 : 1));
    assertEqual(stats, [{ case_id: "c-convo-01", verdict: "fail" }, { case_id: "c-plain", verdict: "pass" }]);
  });

  test("test_summary_splits_the_conversations_out", async () => {
    await mixedRun();
    const summary = at(fx.read("results.json"), "summary");
    assertEqual(at(summary, "multi_turn"), { n: 1, passes: 0, failures: 1, gating_failures: 1 });
    assertEqual([at(summary, "n"), at(summary, "passes"), at(summary, "failures")], [2, 1, 1]);
  });

  test("test_a_single_turn_run_has_no_split", async () => {
    await runOk(makePlan(fx.state, fx.app.baseUrl));
    assertIsNone(at(fx.read("results.json"), "summary", "multi_turn"));
    assertIsNone(at(fx.read("results.json"), "memory"));
  });

  test("test_verify_recounts_the_split", async () => {
    await mixedRun();
    const path = join(fx.outDir(), "results.json");
    const results = loads(readFileSync(path, "utf8"));
    put(dict(results, "summary", "multi_turn"), "failures", 0);
    writeFileSync(path, dumps(results));
    const proc = await run([...cli(RUNNER), "--verify", fx.outDir()]);
    assertEqual(proc.code, 6);
    assertIn("summary.multi_turn", proc.stdout);
  });

  test("test_gate_prints_both_rates", async () => {
    await mixedRun();
    const text = await gate();
    assertIn("multi-turn: 0/1 pass (1 conversation(s)); " + "single-turn: 1/1 pass", text);
    assertNotIn("memory: user", text);
  });

  test("test_user_memory_is_said", async () => {
    // SS6: memory that outlives the session can contaminate ANY case, and no per-case verdict can see it -- so the run
    // says it.
    await mixedRun(false, "user");
    assertEqual(at(fx.read("results.json"), "memory"), "user");
    assertIn("memory: user", await gate());
  });
});

describe("TestTurnDelayFromReply", () => {
  // #17 item 2: turn_delay_s runs from the previous reply. The gap after a reply is never shorter than the delay, and
  // the quiescence wait since the reply counts toward it instead of being added to it.
  const { fx, start, planFor, runOk } = conversationFixture();

  /** `inner`, recording (arrived, replied) monotonic times per ask. `replied` is taken before the bytes leave, so a
   * gap measured from it is never shorter than the runner's own: the app's view. */
  const timed = (inner: Responder): [Responder, [number, number][]] => {
    const times: [number, number][] = [];
    const handler: Responder = async (path, body, headers) => {
      const arrived = performance.now() / 1000;
      const result = await inner(path, body, headers);
      if (path !== "/") times.push([arrived, performance.now() / 1000]);
      return result;
    };
    return [handler, times];
  };

  const gaps = (times: [number, number][]) => times.slice(0, -1).map((t, i) => (times[i + 1] as [number, number])[0] - t[1]);

  test("test_never_shorter_than_the_delay", async () => {
    const [handler, times] = timed(new LicenceApp().call);
    const app = await start(handler);
    const c = licenceCase();
    list(c, "input", "turns").push(pd({ user: "and the active ones?" }));
    await runOk(planFor(app, [c], { style: "client-id", turn_delay_s: 0.4 }));
    assertEqual(times.length, 3);
    for (const gap of gaps(times)) assertGreaterEqual(gap, 0.4);
  });

  test("test_the_quiescence_wait_counts_toward_it", async () => {
    const spans = join(fx.tmp, "spans.json");
    writeJson(spans, otlp([TRACE, OTHER].map((tid, i) => span(tid, `aaaaaaaaaaaaaa${i}0`, "execute_tool", "list_licences"))));
    const licences = new LicenceApp();
    const ids = [TRACE, OTHER][Symbol.iterator]();
    const tracedApp: Responder = async (path, body, headers) => {
      const [status, payload, extra] = await licences.call(path, body, headers);
      let tid = TRACE;
      if (path !== "/") {
        const next = ids.next();
        if (next.done === true) throw new Error("StopIteration");
        tid = next.value;
      }
      return [status, withItems(payload, { traceId: tid }), extra];
    };
    const [handler, times] = timed(tracedApp);
    const app = await start(handler);
    const plan = planFor(app, [licenceCase()], { style: "client-id", turn_delay_s: 1.5 });
    put(dict(plan, "adapter"), "traces", {
      source: "otlp-file", convention: "gen_ai",
      correlation: "response-field:traceId", location: spans,
      completeness: { quiescence_ms: 1200, max_wait_s: 5 },
    });
    await runOk(plan);
    const all = gaps(times);
    assertEqual(all.length, 1, "[gap] = self.gaps(times)");
    const gap = all[0];
    assertGreaterEqual(gap, 1.5);
    // Added to the wait, as before #17, the gap would be >= 2.7 s.
    assertLess(gap, 2.5);
  });

  test("test_a_turn_waits_for_its_own_late_trace", async () => {
    // #304: turn 2's trace lands after the quiet window; the turn's wait must not end without it.
    const spans = join(fx.tmp, "spans.jsonl");
    const line = (tid: string, i: number): string =>
      dumps(otlp([span(tid, `aaaaaaaaaaaaaa${i}0`, "execute_tool", "list_licences")])) + "\n";
    writeFileSync(spans, line(TRACE, 0));
    const licences = new LicenceApp();
    let sent = 0;
    const app = await start(async (path, body, headers) => {
      const [status, payload, extra] = await licences.call(path, body, headers);
      if (path !== "/") sent += 1;
      if (sent === 2) setTimeout(() => existsSync(spans) && appendFileSync(spans, line(OTHER, 1)), 1200);
      return [status, withItems(payload, { traceId: sent === 2 ? OTHER : TRACE }), extra];
    });
    const plan = planFor(app, [licenceCase()], { style: "client-id" });
    put(dict(plan, "adapter"), "traces", {
      source: "otlp-file", convention: "gen_ai",
      correlation: "response-field:traceId", location: spans,
      completeness: { quiescence_ms: 200, max_wait_s: 10 },
    });
    await runOk(plan);
    const loops = at(fx.read("cases", "c-convo-01", "verdict.json"), "layers", "t2.loops");
    assertEqual(at(loops, "verdict"), "pass", dumps(loops));
    assertEqual(at(fx.read("cases", "c-convo-01", "turns", "2", "verdict.json"), "trace", "unsettled"), false);
  });

  test("test_a_turn_that_fails_every_attempt_reads_no_trace_and_the_run_is_whole", async () => {
    // Turn 2 answers 408 (#327) or 500 on every attempt while its trace is in the store: infra_error at turn 2, no
    // trace copied, and --verify takes the run directory.
    await subTests("status", [408, 500], async (failing) => {
      const spans = join(fx.tmp, "spans.jsonl");
      const line = (tid: string, i: number): string =>
        dumps(otlp([span(tid, `aaaaaaaaaaaaaa${i}0`, "execute_tool", "list_licences")])) + "\n";
      writeFileSync(spans, line(TRACE, 0) + line(OTHER, 1));
      const licences = new LicenceApp();
      let asked = 0;
      const app = await start(async (path, body, headers) => {
        const [status, payload, extra] = await licences.call(path, body, headers);
        if (path === "/") return [status, withItems(payload, { traceId: TRACE }), extra];
        // Turn 1 answers and turn 2 fails, so the conversation restarts: every even ask is a turn 2.
        asked += 1;
        return asked % 2 === 1 ? [status, withItems(payload, { traceId: TRACE }), extra]
          : [failing, withItems(payload, { traceId: OTHER }), extra];
      });
      const plan = planFor(app, [licenceCase()], { style: "client-id" });
      put(dict(plan, "adapter"), "traces", {
        source: "otlp-file", convention: "gen_ai",
        correlation: "response-field:traceId", location: spans,
        completeness: { quiescence_ms: 200, max_wait_s: 5 },
      });
      rmSync(fx.outDir(), { recursive: true, force: true });
      await runOk(plan);
      const verdict = fx.read("cases", "c-convo-01", "verdict.json");
      assertEqual([at(verdict, "verdict"), at(verdict, "failed_turn")], ["infra_error", 2]);
      const turn = fx.read("cases", "c-convo-01", "turns", "2", "verdict.json");
      assertEqual([at(turn, "verdict"), at(turn, "trace", "collected")], ["infra_error", false]);
      assertIn(`the app call failed (HTTP ${failing}), so its trace was not read`, at(turn, "trace", "reason"));
      assertFalse(existsSync(join(fx.outDir(), "cases", "c-convo-01", "turns", "2", "trace.json")));
      const checked = await run([...cli(RUNNER), "--verify", fx.outDir()]);
      assertEqual(checked.code, 0, checked.stdout + checked.stderr);
    });
  });

  /** #336: turn 2's trace gains a span every 0.25 s, past max_wait_s (2 s; the window is 0.6 s). A turn waits for its
   * own trace. Each span is another tool (`step_<i>`), so the loop check has nothing to say. Returns the case's verdict
   * and turn 2's. */
  const changingTurn = async (forbidden: string): Promise<[JsonValue, JsonValue]> => {
    const spans = join(fx.tmp, "spans.jsonl");
    const line = (tid: string, i: number): string =>
      dumps(otlp([span(tid, `aaaaaaaaaaaaa${100 + i}`, "execute_tool", `step_${i}`)])) + "\n";
    writeFileSync(spans, line(TRACE, 0));
    const licences = new LicenceApp();
    let sent = 0;
    let timer: ReturnType<typeof setInterval> | null = null;
    fx.addCleanup(() => timer !== null && clearInterval(timer));
    const app = await start(async (path, body, headers) => {
      const [status, payload, extra] = await licences.call(path, body, headers);
      if (path !== "/") sent += 1;
      if (sent === 2 && timer === null) {
        let i = 1;
        appendFileSync(spans, line(OTHER, i));
        timer = setInterval(() => existsSync(spans) && appendFileSync(spans, line(OTHER, ++i)), 250);
      }
      return [status, withItems(payload, { traceId: sent === 2 ? OTHER : TRACE }), extra];
    });
    const c = licenceCase();
    put(dict(c, "expect"), "tools", { forbidden: [forbidden] }); // the final turn's; turn 1 is a checkpoint on its answer
    const plan = planFor(app, [c], { style: "client-id" });
    put(dict(plan, "capability_matrix"), "trajectory", { enabled: true });
    put(dict(plan, "adapter"), "traces", {
      source: "otlp-file", convention: "gen_ai",
      correlation: "response-field:traceId", location: spans,
      completeness: { quiescence_ms: 600, max_wait_s: 2 },
    });
    await runOk(plan);
    return [fx.read("cases", "c-convo-01", "verdict.json"), fx.read("cases", "c-convo-01", "turns", "2", "verdict.json")];
  };

  test("test_a_turn_whose_trace_is_still_changing_at_max_wait_is_infra_incomplete", async () => {
    // Nothing in the spans that were there fails the turn, and one never seen still cannot pass it: the turn is
    // infra_incomplete, not a pass on what was read.
    const [verdict, turn] = await changingTurn("revoke_licence");
    assertEqual([at(verdict, "verdict"), at(verdict, "failed_turn")], ["infra_incomplete", 2]);
    assertEqual([at(turn, "verdict"), at(turn, "trace", "collected"), at(turn, "trace", "unsettled")],
      ["infra_incomplete", true, true]);
    assertIn("still changing at max_wait_s", at(turn, "trace", "reason"));
  });

  test("test_a_turn_that_already_fails_on_its_changing_trace_is_a_fail", async () => {
    // The forbidden call is in the spans that were there: no later span undoes it, and the turn fails.
    const [verdict, turn] = await changingTurn("step_1");
    assertEqual([at(verdict, "verdict"), at(verdict, "failed_turn")], ["fail", 2]);
    assertEqual([at(turn, "verdict"), at(turn, "trace", "collected"), at(turn, "trace", "unsettled")], ["fail", true, true]);
    assertEqual(at(verdict, "trace", "unsettled"), true);
  });
});

describe("TestDryRunCountsTurns", () => {
  // SS5: app calls are turns, not cases, and a wait floor is stated.
  const { fx, planFor } = conversationFixture();

  test("test_calls_and_floor", async () => {
    const c = licenceCase();
    list(c, "input", "turns").push(pd({ user: "and the active ones?" }));
    const plan = planFor(fx.app, [c, makeCase("c-plain")], { style: "client-id", turn_delay_s: 2 });
    put(plan, "k", 2);
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(payload, "app_calls_planned"), 2 * 3 + 2 * 1);
    // #48: a retry replays the whole conversation, up to max_attempts.
    assertEqual(at(payload, "app_calls_max"), (2 * 3 + 2 * 1) * (at(plan, "execution", "max_attempts") as number));
    // Trace-less: no quiescence; two gaps of 2 s per repeat.
    assertEqual(at(payload, "wait_floor_s"), 2 * 2 * 2);
    const convo = list(payload, "cases").find((x) => at(x, "id") === "c-convo-01");
    if (convo === undefined) throw new Error("StopIteration");
    assertEqual(at(convo, "turns"), 3);
  });

  /** wait_floor_s of one 3-turn conversation, k=1, turn_delay_s=2. */
  const floorFor = async (traces: Record<string, unknown>) => {
    const c = licenceCase();
    list(c, "input", "turns").push(pd({ user: "and the active ones?" }));
    const plan = planFor(fx.app, [c], { style: "client-id", turn_delay_s: 2 });
    put(plan, "k", 1);
    put(dict(plan, "adapter"), "traces", traces);
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertTrue(at(payload, "traces", "collected"));
    return at(payload, "wait_floor_s");
  };

  test("test_floor_by_trace_source", async () => {
    // #48: a store's quiescence window is waited after every turn; a response-borne trace has none -- but
    // turn_delay_s stays either way.
    const spans = join(fx.tmp, "spans.json");
    writeFileSync(spans, "[]");
    const store = {
      source: "otlp-file", convention: "gen_ai",
      correlation: "response-field:traceId",
      location: spans,
      completeness: { quiescence_ms: 500, max_wait_s: 2 },
    };
    // The delay runs from the reply, so each gap is max(0.5, 2), not their sum (#17); the last turn still waits out
    // its window.
    assertEqual(await floorFor(store), 3 * 0.5 + 2 * (2 - 0.5));
    assertEqual(await floorFor({ source: "response" }), 2 * 2);
  });
});

describe("TestCostOfAConversation", () => {
  // docs/multi-turn.md SS5: a conversation is priced as one case, the sum of its turns. SS4: a pair that sent different
  // numbers of turns is left out of the paired tests and named.
  const PRICES = {
    schema: "evalup/price-table/1", as_of: "2026-10-06",
    currency: "USD", source: "test",
    models: { "m-1": { input_per_mtok: "1.00", output_per_mtok: "1.00" } },
  };
  const cleanups = useCleanups();
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-cost-"));
    const dir = tmp;
    cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
  });

  const writeJsonFile = (path: string, obj: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, obj);
  };

  const trajectory = (nIn: number, nOut: number) => pd({
    status: "ok", trajectory: {
      trace_id: "t", agents: [], tool_calls: [],
      llm_calls: [{ model: "m-1", duration_ms: 1, usage: { input_tokens: nIn, output_tokens: nOut } }],
      usage: { input_tokens: nIn, output_tokens: nOut },
    },
    checks: {},
  });

  /** One run with a single conversation, c-convo, that sent turnUsage.length turns. */
  const writeRun = (runId: string, turnUsage: [number, number][], latency: number | PyFloat, verdict = "pass",
    dropTurn: number | null = null): string => {
    const out = join(tmp, runId);
    writeJsonFile(join(out, "manifest.yaml"), {
      run_id: runId, mode: "smoke", k: 1,
      selecting_split: "smoke", harness_version: "0.1.0",
      dataset_version: 1,
    });
    const caseDir = join(out, "cases", "c-convo");
    turnUsage.forEach(([nIn, nOut], i) => {
      const turn = i + 1;
      if (turn !== dropTurn) writeJsonFile(join(caseDir, "turns", String(turn), "trajectory.json"), trajectory(nIn, nOut));
    });
    // The case-level file is the deciding turn's only.
    const last = turnUsage[turnUsage.length - 1] as [number, number];
    writeJsonFile(join(caseDir, "trajectory.json"), trajectory(...last));
    const rows = [
      {
        case_id: "c-convo", verdict, gating: true,
        layers: {}, latency_s: latency, multi_turn: true,
        turns_sent: turnUsage.length, failed_turn: null,
      },
      {
        case_id: "c-plain", verdict: "pass", gating: true,
        layers: {}, latency_s: float(1.0), multi_turn: false,
        turns_sent: 1, failed_turn: null,
      },
    ];
    writeJsonFile(join(out, "results.json"), {
      run_id: runId, harness_version: "0.1.0",
      dataset_version: 1, mode: "smoke", cases: rows,
      summary: { status: "ok", n: 2, passes: 2, holdout: null }, exit_code: 0,
    });
    return out;
  };

  const cost = async (...argv: string[]) => {
    const prices = join(tmp, "prices.json");
    writeJsonFile(prices, PRICES);
    const proc = await run([...cli(join(SCRIPTS, "score_cost.ts")), ...argv, "--prices", prices]);
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    return loads(proc.stdout);
  };

  test("test_a_conversation_is_the_sum_of_its_turns", async () => {
    const r = writeRun("smoke-20261006T000000Z", [[100, 10], [200, 20], [300, 30]], float(3.0));
    const out = await cost(r);
    assertEqual(at(out, "cost", "tokens", "input"), 600);
    assertEqual(at(out, "cost", "cases_with_trace"), 1);
  });

  test("test_one_turn_without_a_trace_withholds_the_case", async () => {
    const r = writeRun("smoke-20261006T000000Z", [[100, 10], [200, 20]], float(2.0), "pass", 1);
    const out = await cost(r);
    assertEqual(at(out, "cost", "cases_without_trace"), 2);
  });

  test("test_pairs_that_reached_different_turns_are_refused", async () => {
    const base = writeRun("smoke-20261006T000000Z", [[100, 10]], 1.2, "fail");
    const cand = writeRun("smoke-20261006T000001Z", Array.from({ length: 4 }, () => [100, 10] as [number, number]), 4.8);
    const out = await cost(cand, "--baseline", base);
    const paired = at(out, "paired");
    assertEqual(at(paired, "turns_sent_mismatch", "case_ids"), ["c-convo"]);
    // Only the single-turn case pairs; the conversation is named above and is not counted as a case dropped for a
    // missing trace either. (c-plain has no trajectory in this fixture, so cost pairs none.)
    assertEqual(at(paired, "latency", "n_paired"), 1);
    assertEqual(at(paired, "cost", "n_paired"), 0);
    assertEqual(at(paired, "cost", "cases_dropped_for_missing_trace"), 1);
  });

  test("test_pairs_that_sent_the_same_turns_are_paired", async () => {
    const two = (): [number, number][] => [[100, 10], [100, 10]];
    const base = writeRun("smoke-20261006T000000Z", two(), float(2.0));
    const cand = writeRun("smoke-20261006T000001Z", two(), float(3.0));
    const paired = at(await cost(cand, "--baseline", base), "paired");
    assertNotIn("turns_sent_mismatch", paired);
    assertEqual(at(paired, "latency", "n_paired"), 2);
  });
});
