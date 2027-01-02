// tests/test_converse.py's subprocess tests (stage 6, lane 4): converse driven as a real subprocess, one process per
// turn as the skill runs it, against an in-process app (lane4-converse.ts's OrderApp on support/http.ts). Each stub
// keeps a conversation the way a real app does -- by a client id, a cookie or a client-sent history -- so what is
// pinned is that the conversation survives the process boundary, that a guard stops a line before it is sent, and
// that nothing the simulator produces is scored. Same class and test names, same assertions through
// support/assert.ts. converse.test.ts holds the file's in-process twins and TestCookieStyle's one test (they block
// in spawnSync, which a file serving a fake app may not: support/no-spawnsync.test.ts).
import { beforeEach, describe, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type JsonValue, dumps, get, isList, keys, loads, truthy, values } from "../scripts/_pyjson.ts";
import { float } from "../scripts/_pynum.ts";
import { splitlines } from "../scripts/_pystr.ts";
import { assertEqual, assertFalse, assertGreaterEqual, assertIn, assertIsNone, assertIsNotNone, assertNotIn, assertTrue,
  subTests } from "./support/assert.ts";
import type { FakeReply, Responder } from "./support/http.ts";
import { SCRIPTS, cli, start as startChild } from "./support/proc.ts";
import { run } from "./support/proc.ts";
import { makeAdapter, pd } from "./support/runner.ts";
import * as S from "./support/sse.ts";
import { CONVERSE, FORBIDDEN, OrderApp, converseFixture, say, scenario, stop } from "./fixtures/lane4-converse.ts";
import { type Dict, at, dict, list, pop, put, withItems, writeJson } from "./fixtures/lane4-util.ts";

/** `(group,) = d.values()`: exactly one. */
function only(d: unknown): JsonValue {
  const vs = values(dict(d));
  assertEqual(vs.length, 1, "(group,) = ...values()");
  return vs[0] as JsonValue;
}

const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const readText = (path: string): string => readFileSync(path, "utf8");
const nowS = (): number => performance.now() / 1000;

describe("TestAConversationAcrossProcesses", () => {
  const fx = converseFixture();
  beforeEach(() => {
    fx.adapter();
  });

  test("test_opening_then_a_simulated_line_share_the_session", async () => {
    let [rc, out, proc] = await fx.start();
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(out, "next"), "simulate");
    assertEqual(at(out, "status"), "open");
    assertEqual(at(out, "turns_sent"), 1);
    const cdir = at(out, "dir") as string;
    assertTrue(cdir.endsWith("s-order-01-a1"));
    [rc, out, proc] = await fx.turn(cdir, say("when does it arrive?"));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const calls = fx.chatCalls();
    assertEqual(calls.length, 2);
    assertEqual(at(calls[0]?.body, "sessionId"), at(calls[1]?.body, "sessionId"));
    assertEqual(readText(at(out, "answer_path") as string), "Order #42 arrives Friday.");
    for (const name of ["request.json", "response.json", "answer.txt"]) {
      assertTrue(isFile(join(cdir, "turns", "2", name)));
    }
  });

  test("a NaN in a reply leaves each turn's response.json valid JSON, and the file says so (#327)", async () => {
    const app = fx.appImpl.call;
    fx.appImpl.call = (path, body, headers) => {
      const reply = app(path, body, headers) as [number, Dict, Record<string, string>];
      if (path !== "/") put(reply[1], "score", Number.NaN);
      return reply;
    };
    const [rc, out, proc] = await fx.start();
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const response = JSON.parse(readText(join(at(out, "dir") as string, "turns", "1", "response.json"))) as Record<string, unknown>;
    assertEqual(JSON.stringify([response.body, response.non_finite]),
      '[{"message":"APP-ONLY-TEXT noted order #42.","score":"NaN"},{"count":1,"at":["/body/score"]}]');
  });

  test("test_no_app_text_on_stdout", async () => {
    // App output stays in answer.txt for the simulator to Read (#37).
    let [, out, proc] = await fx.start();
    assertNotIn("APP-ONLY-TEXT", proc.stdout);
    [, out, proc] = await fx.turn(at(out, "dir") as string, say("when does it arrive?"));
    assertNotIn("Friday", proc.stdout);
    [, out, proc] = await fx.converse(["status", "--dir", at(out, "dir") as string]);
    assertNotIn("Friday", proc.stdout);
  });

  test("test_nothing_is_scored", async () => {
    const [, out] = await fx.start();
    const cdir = at(out, "dir") as string;
    await fx.turn(cdir, say("when does it arrive?"));
    await fx.turn(cdir, stop());
    const names = new Set((readdirSync(cdir, { recursive: true }) as string[]).map((p) => basename(p)));
    for (const scored of ["verdict.json", "expect.json", "results.json"]) assertNotIn(scored, names);
  });

  test("test_the_assignment_carries_no_check_and_no_app_text", async () => {
    const [, out] = await fx.start();
    const assignment = loads(readText(at(out, "assignment") as string));
    const text = dumps(assignment);
    assertNotIn("expect", text);
    assertNotIn("APP-ONLY-TEXT", text);
    assertEqual(at(assignment, "conversation", 0, "you_said"), "my order is #42");
    assertTrue((at(assignment, "conversation", 0, "app_answer_file") as string).endsWith("answer.txt"));
  });

  test("test_a_stop_ends_it_and_deletes_the_client_state", async () => {
    let [rc, out] = await fx.start();
    const cdir = at(out, "dir") as string;
    const state = join(cdir, "simulation", "state.json");
    assertTrue(isFile(state));
    assertEqual(statSync(state).mode & 0o7777, 0o600);
    [rc, out] = await fx.turn(cdir, stop("not_met"));
    assertEqual(at(out, "status"), "stopped");
    assertEqual(at(out, "next"), "done");
    assertFalse(existsSync(state));
    const t = fx.transcript(cdir);
    assertEqual(at(t, "stop", "goal"), "not_met");
    assertEqual(at(t, "flags"), ["goal_not_met"]);
    [rc, out] = await fx.turn(cdir, say("hello?"));
    assertEqual(rc, 2);
    assertIn("has ended", at(out, "error"));
  });

  test("test_unclear_is_not_a_flag", async () => {
    const [, out] = await fx.start();
    await fx.turn(at(out, "dir") as string, stop("unclear"));
    assertEqual(at(fx.transcript(at(out, "dir") as string), "flags"), []);
  });

  test("test_max_turns_without_a_stop_is_flagged_not_voided", async () => {
    let [, out] = await fx.start(scenario(undefined, undefined, { max_turns: 2 }));
    const cdir = at(out, "dir") as string;
    [, out] = await fx.turn(cdir, say("when does it arrive?"));
    assertEqual(at(out, "next"), "simulate");
    assertEqual(at(out, "simulated_turns_left"), 1);
    [, out] = await fx.turn(cdir, say("thanks"));
    // At the cap the simulator still reads the last answer, and may only stop (proposal SS6 counts that launch).
    assertEqual(at(out, "status"), "open");
    assertEqual(at(out, "simulated_turns_left"), 0);
    const assignment = loads(readText(at(out, "assignment") as string));
    assertTrue(at(assignment, "only_stop_now"));
    const before = fx.chatCalls().length;
    [, out] = await fx.turn(cdir, say("hello?"));
    assertEqual(at(out, "status"), "max_turns");
    assertEqual(at(out, "next"), "done");
    assertEqual(fx.chatCalls().length, before);
    assertEqual(at(fx.transcript(cdir), "flags"), ["max_turns"]);
  });

  test("test_a_stop_after_the_cap_is_a_stop", async () => {
    let [, out] = await fx.start(scenario(undefined, undefined, { max_turns: 1 }));
    const cdir = at(out, "dir") as string;
    await fx.turn(cdir, say("when does it arrive?"));
    [, out] = await fx.turn(cdir, stop());
    assertEqual(at(out, "status"), "stopped");
    assertEqual(at(fx.transcript(cdir), "flags"), []);
  });

  test("test_a_never_reveal_line_is_not_sent", async () => {
    let [, out] = await fx.start();
    const before = fx.chatCalls().length;
    [, out] = await fx.turn(at(out, "dir") as string, say(`the code word is ${FORBIDDEN.toUpperCase()}`));
    assertEqual(at(out, "status"), "unscored");
    assertIn("never_reveal", at(out, "reason"));
    assertEqual(fx.chatCalls().length, before);
    const t = fx.transcript(at(out, "dir") as string);
    assertEqual(at(t, "void"), "never_reveal");
    assertEqual(at(t, "flags"), []);
    assertNotIn(FORBIDDEN, dumps(t));
  });

  test("test_a_reply_that_does_not_parse_voids_it", async () => {
    const replies = [
      "I would say: when?", '{"say": "no schema"}',
      dumps(pd({ schema: "evalup/sim-reply/1", say: "a", stop: "b" })),
      dumps(pd({ schema: "evalup/sim-reply/1", stop: "b", goal: "maybe" })),
      dumps(pd({ schema: "evalup/sim-reply/1", say: "x", extra: 1 })),
      dumps(pd({ schema: "evalup/sim-reply/1", say: "a\u0000b" })),
    ];
    // The Python named each scenario `s-{abs(hash(reply))}`: any id unique per reply.
    await subTests((reply) => `reply=${JSON.stringify(reply)}`, replies, async (reply) => {
      const sid = "s-" + BigInt("0x" + createHash("sha256").update(reply).digest("hex").slice(0, 15)).toString();
      let [rc, out] = await fx.start(scenario(sid));
      const before = fx.chatCalls().length;
      [rc, out] = await fx.turn(at(out, "dir") as string, reply);
      assertEqual(rc, 0);
      assertEqual(at(out, "status"), "unscored");
      assertEqual(fx.chatCalls().length, before);
    });
  });

  test("test_zero_opening_turns_starts_with_the_simulator", async () => {
    let [, out] = await fx.start(scenario(undefined, []));
    assertEqual(at(out, "turns_sent"), 0);
    assertIsNone(at(out, "answer_path"));
    assertEqual(fx.chatCalls(), []);
    [, out] = await fx.turn(at(out, "dir") as string, say("my order is #42"));
    assertEqual(at(out, "turns_sent"), 1);
  });

  test("test_records_launch_mode_and_tokens", async () => {
    const [, out] = await fx.start();
    const cdir = at(out, "dir") as string;
    await fx.turn(cdir, say("when does it arrive?"), "new", "--sim-tokens", "30000");
    await fx.turn(cdir, stop(), "continued", "--sim-tokens", "4000");
    const t = fx.transcript(cdir);
    assertEqual(list(t, "replies").map((r) => at(r, "launch")), ["new", "continued"]);
    assertEqual(at(t, "sim_tokens"), 34000);
    const [, s] = await fx.converse(["status", "--session", fx.session]);
    const group = only(at(s, "by_simulator_key"));
    assertEqual(at(group, "replies", "new"), { replies: 1, sim_tokens: 30000, voids: 0 });
    assertEqual(at(group, "replies", "continued"), { replies: 1, sim_tokens: 4000, voids: 0 });
    assertEqual(at(group, "transcripts"), 1);
    // #191: the Agent result's figure is the last call, an undercount.
    assertIn("undercount", at(s, "sim_tokens_note"));
    const [, d] = await fx.converse(["status", "--dir", cdir]);
    assertEqual(at(d, "sim_tokens"), 34000);
    assertIn("undercount", at(d, "sim_tokens_note"));
  });

  test("test_the_simulator_key_pools_across_scenarios", async () => {
    // Fable's Q5: the scenario's sha256 sits beside the key, so many scenarios count toward one simulator identity.
    const ks: JsonValue[] = [];
    for (const sid of ["s-a", "s-b"]) {
      const [, out] = await fx.start(scenario(sid));
      await fx.turn(at(out, "dir") as string, stop());
      const [, s] = await fx.converse(["status", "--dir", at(out, "dir") as string]);
      ks.push(at(s, "simulator_key"));
    }
    assertEqual(ks[0], ks[1]);
    assertIsNotNone(ks[0]);
    const [, s] = await fx.converse(["status", "--session", fx.session]);
    assertEqual(keys(dict(s, "by_simulator_key")), [ks[0]]);
    assertEqual(at(s, "by_simulator_key", ks[0] as string, "transcripts"), 2);
  });

  test("test_a_changed_or_unknown_model_id_pools_with_nothing", async () => {
    let [, out] = await fx.start(scenario("s-mixed"));
    await fx.turn(at(out, "dir") as string, say("when does it arrive?"));
    await fx.turn(at(out, "dir") as string, stop("met", "claude-sonnet-5-5"));
    const t = fx.transcript(at(out, "dir") as string);
    assertEqual(at(t, "simulator", "model_id"), "mixed");
    [, out] = await fx.start(scenario("s-unknown"));
    await fx.turn(at(out, "dir") as string, stop("met", "opus"));
    assertEqual(at(fx.transcript(at(out, "dir") as string), "simulator", "model_id"), "unknown");
    const [, s] = await fx.converse(["status", "--session", fx.session]);
    assertEqual(keys(dict(s, "by_simulator_key")), ["unpooled"]);
    assertEqual(at(s, "by_simulator_key", "unpooled", "transcripts"), 2);
  });

  test("test_max_sims_counts_conversations", async () => {
    for (const sid of ["s-1", "s-2"]) {
      const [, out] = await fx.start(scenario(sid), "--max-sims", "2");
      await fx.converse(["abandon", "--dir", at(out, "dir") as string]);
    }
    const [rc, out] = await fx.start(scenario("s-3"), "--max-sims", "2");
    assertEqual(rc, 5);
    assertEqual(at(out, "capped"), "max_sims");
  });

  test("test_an_open_conversation_blocks_a_second_start", async () => {
    let [rc, out] = await fx.start();
    const [rc2, again] = await fx.start();
    assertEqual(rc2, 2);
    assertIn("abandon", at(again, "error"));
    const [, ab] = await fx.converse(["abandon", "--dir", at(out, "dir") as string]);
    assertEqual(at(ab, "status"), "abandoned");
    assertFalse(existsSync(join(at(out, "dir") as string, "simulation", "state.json")));
    [rc, out] = await fx.start();
    assertEqual(rc, 0);
    assertTrue((at(out, "dir") as string).endsWith("-a2"));
  });

  test("test_the_launch_cap_holds_before_anything_is_sent", async () => {
    let [rc, out] = await fx.start(scenario(), "--max-launches", "1");
    const cdir = at(out, "dir") as string;
    [rc, out] = await fx.turn(cdir, say("when does it arrive?"));
    assertEqual(at(out, "status"), "open");
    const before = fx.chatCalls().length;
    [rc, out] = await fx.turn(cdir, say("and the time?"));
    assertEqual(at(out, "status"), "capped");
    assertEqual(fx.chatCalls().length, before);
    [rc, out] = await fx.start(scenario("s-next"));
    assertEqual(rc, 5);
    assertEqual(at(out, "capped"), "max_launches");
  });

  test("test_a_session_keeps_the_caps_of_its_first_start", async () => {
    let [rc, out] = await fx.start(scenario(), "--max-sims", "3");
    await fx.converse(["abandon", "--dir", at(out, "dir") as string]);
    [rc, out] = await fx.start(scenario("s-b"), "--max-sims", "4");
    assertEqual(rc, 2);
    assertIn("fixed by its first start", at(out, "error"));
  });

  test("test_no_simulator_text_on_stdout", async () => {
    let [, out] = await fx.start();
    let proc;
    [, out, proc] = await fx.turn(at(out, "dir") as string, dumps(pd(
      { schema: "evalup/sim-reply/1", model_id: "claude-opus-5-5", stop: "SIM-PRIVATE reason", goal: "met" })));
    assertNotIn("SIM-PRIVATE", proc.stdout);
    const [, s, sproc] = await fx.converse(["status", "--dir", at(out, "dir") as string]);
    assertNotIn("SIM-PRIVATE", sproc.stdout);
    assertEqual(at(s, "stop_goal"), "met");
    [, out] = await fx.start(scenario("s-bad"));
    [, out, proc] = await fx.turn(at(out, "dir") as string, dumps(pd({ schema: "SIM-PRIVATE", say: "x" })));
    assertNotIn("SIM-PRIVATE", proc.stdout);
  });

  test("test_labels_are_bound_to_the_transcript_and_counted_by_role", async () => {
    let [rc, out] = await fx.start();
    const cdir = at(out, "dir") as string;
    await fx.turn(cdir, stop("not_met"));
    [rc, out] = await fx.converse(["label", "--dir", cdir, "--by", "Fable delegate", "--role",
      "delegate", "--simulator-error", "none"]);
    assertEqual(rc, 2);
    assertIn("--flag-ruling", at(out, "error"));
    [rc, out] = await fx.converse(["label", "--dir", cdir, "--by", "Fable delegate", "--role",
      "delegate", "--simulator-error", "benign", "--flag-ruling", "real"]);
    assertEqual(rc, 0, dumps(out));
    const [, s] = await fx.converse(["status", "--session", fx.session]);
    const group = only(at(s, "by_simulator_key"));
    const labels = at(group, "labels");
    assertEqual(at(labels, "owner", "labelled"), 0);
    assertEqual(at(labels, "delegate", "labelled"), 1);
    assertEqual(at(labels, "delegate", "simulator_error", "benign"), 1);
    assertEqual(at(labels, "delegate", "flag_rulings", "goal_not_met", "real"), 1);
  });

  test("test_estimate_sends_nothing", async () => {
    const path = join(fx.tmp, "s.json");
    writeJson(path, scenario(undefined, undefined, { max_turns: 3 }));
    const [rc, out] = await fx.converse(["estimate", "--scenario", path, "--max-sims", "4"]);
    assertEqual(rc, 0);
    assertEqual(at(out, "app_calls_max"), 16);
    assertEqual(at(out, "simulator_replies_max"), 16);
    // #191: a reply summed over its calls, not the last call alone.
    assertEqual(at(out, "fresh_launch_tokens"), [16 * 47_000, 16 * 50_000]);
    assertIn("summed", at(out, "note"));
    assertEqual(fx.chatCalls(), []);
  });
});

describe("TestRestart", () => {
  // A retryable outcome ends the attempt; nothing is re-sent inside it (multi-turn.md SS3), and the next start waits
  // out the ledger itself.
  const fx = converseFixture();

  test("test_a_429_restarts_with_a_new_attempt", async () => {
    (fx.appImpl as OrderApp).fail = new Map([[2, [429, { "Retry-After": "1" }]]]);
    fx.adapter();
    let [rc, out] = await fx.start();
    [rc, out] = await fx.turn(at(out, "dir") as string, say("when does it arrive?"));
    assertEqual(rc, 4);
    assertEqual(at(out, "next"), "restart");
    assertEqual(at(out, "status"), "restart");
    assertGreaterEqual(at(out, "wait_s"), 1);
    assertEqual(fx.chatCalls().length, 2);
    const begun = nowS();
    [rc, out] = await fx.start();
    assertEqual(rc, 0);
    assertGreaterEqual(nowS() - begun, 0.5);
    assertTrue((at(out, "dir") as string).endsWith("-a2"));
    const [, s] = await fx.converse(["status", "--session", fx.session]);
    assertEqual(at(s, "abandoned"), 1);
    assertEqual(values(dict(s, "by_simulator_key")).reduce((n: number, g) => n + (at(g, "transcripts") as number), 0), 0);
  });

  test("test_a_408_restarts_with_a_new_attempt", async () => {
    // #327: as a 429 or a 5xx. It was taken as the app's reply, and the conversation went on from it.
    (fx.appImpl as OrderApp).fail = new Map([[2, [408, {}]]]);
    fx.adapter();
    let [rc, out] = await fx.start();
    [rc, out] = await fx.turn(at(out, "dir") as string, say("when does it arrive?"));
    assertEqual(rc, 4);
    assertEqual([at(out, "next"), at(out, "status")], ["restart", "restart"]);
    [rc, out] = await fx.start();
    assertEqual(rc, 0);
    assertTrue((at(out, "dir") as string).endsWith("-a2"));
  });

  // It waits on purpose (5.2 s in the Python): its own limit.
  test("test_restarts_are_capped_and_a_repeated_5xx_is_named", async () => {
    (fx.appImpl as OrderApp).fail = new Map(Array.from({ length: 9 }, (_, i) => [i + 1, [500, {}]] as const));
    fx.adapter();
    for (let i = 0; i < 3; i++) {
      const [rc] = await fx.start();
      assertEqual(rc, 4);
    }
    const [rc, out] = await fx.start();
    assertEqual(rc, 5);
    assertEqual(at(out, "capped"), "restarts");
    assertEqual(at(out, "repeated_5xx", "turn"), 1);
  }, 120_000);
});

// TestCookieStyle's one test is in converse.test.ts (deleted from the Python in stage 6, lane 0: it was the suite's
// one test with a bun:test twin).

describe("TestClientSentHistory", () => {
  // The history is rebuilt from disk each call (docs/client-history.md).
  const responder: Responder = (path, body) => {
    if (path === "/") return [200, pd({ message: "up" }), {}];
    const messages = get(body as Dict, "messages");
    const users = (truthy(messages) && isList(messages) ? messages : [])
      .filter((m) => at(m, "role") === "user").map((m) => at(m, "content") as string);
    let reply: string;
    if ((users[users.length - 1] as string).includes("arrive")) {
      reply = users.slice(0, -1).some((u) => u.includes("#42")) ? "Friday." : "Which order?";
    } else reply = "Noted.";
    return [200, pd({ message: reply }), {}];
  };
  const fx = converseFixture(() => ({ call: responder }));

  test("test_turn_two_carries_turn_one", async () => {
    const adapter = makeAdapter(fx.app.baseUrl);
    put(dict(adapter, "invocation"), "request_body", '{"model": "m", "messages": "<history>"}');
    put(dict(adapter, "invocation"), "conversation", { style: "none", history: { preset: "openai" } });
    writeJson(join(fx.state, "adapter.json"), adapter);
    let [rc, out, proc] = await fx.start();
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    [rc, out, proc] = await fx.turn(at(out, "dir") as string, say("when does it arrive?"));
    assertEqual(readText(at(out, "answer_path") as string), "Friday.");
    const calls = fx.chatCalls();
    const sent = list(calls[calls.length - 1]?.body, "messages");
    assertEqual(sent.map((m) => at(m, "role")), ["user", "assistant", "user"]);
  });
});

describe("TestAppAndHarnessEndings", () => {
  const fx = converseFixture();

  test("test_a_4xx_is_a_flagged_transcript_not_a_simulator_error", async () => {
    (fx.appImpl as OrderApp).fail = new Map([[2, [400, {}]]]);
    fx.adapter();
    let [, out] = await fx.start();
    [, out] = await fx.turn(at(out, "dir") as string, say("when does it arrive?"));
    assertEqual(at(out, "status"), "app_error");
    const t = fx.transcript(at(out, "dir") as string);
    assertEqual(at(t, "flags"), ["turn_error"]);
    assertIsNone(at(t, "void"));
    const [, s] = await fx.converse(["status", "--session", fx.session]);
    const group = only(at(s, "by_simulator_key"));
    assertEqual(at(group, "transcripts"), 1);
    assertEqual(at(group, "simulator_voids"), 0);
  });

  test("test_answers_are_hashed_into_the_transcript", async () => {
    fx.adapter();
    const [, out] = await fx.start();
    const t = fx.transcript(at(out, "dir") as string);
    const text = readFileSync(at(t, "turns", 0, "answer_path") as string);
    assertEqual(at(t, "turns", 0, "answer_sha256"), createHash("sha256").update(text).digest("hex"));
  });
});

const INTERRUPT = withItems(S.FINISHED, { outcome: { type: "interrupt", interrupts: [] } });

describe("TestApprovalInterrupt", () => {
  // #186: an ag-ui turn that ends on an approval interrupt with no text is the app waiting for the user, not an
  // app_error: the conversation ends `approval_interrupt`, a transcript, with no turn_error flag (#103's reason,
  // run_cases.stream_gap). Turn 1 answers; turn 2 is `second`.
  const SECOND = S.agentRun(S.toolCall("c1", "move_order", '{"order": "42"}'), { end: INTERRUPT });
  const fx = converseFixture();
  const s = { second: SECOND, first: null as string | null, raw: null as S.RawApp | null };
  const raw = (): S.RawApp => {
    if (s.raw === null) throw new Error("no RawApp outside a test");
    return s.raw;
  };
  const posted = () => raw().calls.filter((c) => truthy(c));

  const respond = (path: string): readonly [number, string, string] => {
    if (path === "/") return [200, "application/json", '{"message": "up"}'];
    const calls = posted();
    if (calls.length <= 1 && s.first) {
      const kind = s.first.startsWith("{") ? "application/json" : S.EVENT_STREAM;
      return [200, kind, s.first];
    }
    if (calls.length <= 1) {
      return [200, S.EVENT_STREAM, S.agentRun(S.textMessage("m1", "APP-ONLY-TEXT noted order #42."))];
    }
    return [200, S.EVENT_STREAM, s.second];
  };

  beforeEach(async () => {
    s.second = SECOND;
    s.first = null;
    const app = await S.RawApp.start(respond);
    s.raw = app;
    fx.addCleanup(() => app.close());
    const adapter = makeAdapter(app.baseUrl);
    const invocation = dict(adapter, "invocation");
    put(invocation, "conversation", { style: "client-id" });
    put(invocation, "response_format", "sse");
    put(invocation, "sse", { protocol: "ag-ui" });
    put(invocation, "response_body", '{"text": "<answer>"}');
    writeJson(join(fx.state, "adapter.json"), adapter);
  });

  const converseToTurnTwo = async () => {
    let [rc, out, proc] = await fx.start();
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    [rc, out, proc] = await fx.turn(at(out, "dir") as string, say("move it to Friday"));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    return [out, proc] as const;
  };

  test("test_a_textless_interrupt_ends_it_unflagged", async () => {
    const [out, proc] = await converseToTurnTwo();
    assertEqual(at(out, "status"), "approval_interrupt");
    assertEqual(at(out, "next"), "done");
    assertEqual(at(out, "reason"), "turn 2: the run ended on an " + "approval interrupt with no text");
    assertIn("approval interrupt", at(out, "warning"));
    assertEqual(at(out, "flags"), []);
    assertNotIn("APP-ONLY-TEXT", proc.stdout);
    const t = fx.transcript(at(out, "dir") as string);
    assertIsNone(at(t, "void"));
    assertEqual([at(t, "flags"), at(t, "flag_details")], [[], []]);
    assertTrue(at(t, "turns", 1, "interrupted"));
    assertFalse(at(t, "turns", 1, "answered"));
    assertNotIn("interrupted", at(t, "turns", 0));
    assertFalse(existsSync(join(at(out, "dir") as string, "simulation", "state.json")));
    const [, st] = await fx.converse(["status", "--session", fx.session]);
    const group = only(at(st, "by_simulator_key"));
    assertEqual([at(group, "transcripts"), at(group, "approval_interrupts"), at(group, "app_errors"), at(group, "flagged")],
      [1, 1, 0, 0]);
    assertEqual(at(group, "flag_counts", "turn_error"), 0);
    const [, d] = await fx.converse(["status", "--dir", at(out, "dir") as string]);
    assertEqual(at(d, "status"), "approval_interrupt");
    assertIn("warning", d);
  });

  test("test_it_is_a_transcript_a_replay_can_draft", async () => {
    const [out] = await converseToTurnTwo();
    const draft = join(fx.tmp, "replays", "r.yaml");
    const proc = await run([...cli(join(SCRIPTS, "sim_replay.ts")), "write", "--dir", at(out, "dir") as string,
      "--out", draft]);
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    assertEqual(at(loads(proc.stdout), "turns"), 2);
  });

  test("test_text_before_the_interrupt_ends_it_too", async () => {
    // #212: an interrupt is an interrupt whether or not text came first. The turn keeps its text, is marked
    // interrupted, and the conversation ends approval_interrupt, unflagged.
    s.second = S.agentRun(S.textMessage("m2", "APP-ONLY-CARD I can move it to Friday."),
      S.toolCall("c1", "move_order", '{"order": "42"}'), { end: INTERRUPT });
    const [out, proc] = await converseToTurnTwo();
    assertEqual(at(out, "status"), "approval_interrupt");
    assertEqual(at(out, "next"), "done");
    assertEqual(at(out, "reason"), "turn 2: the run ended on an " + "approval interrupt after its text");
    assertIn("after its text", at(out, "warning"));
    assertNotIn("unscored", at(out, "warning"));
    assertEqual(at(out, "flags"), []);
    assertNotIn("APP-ONLY-CARD", proc.stdout);
    const t = fx.transcript(at(out, "dir") as string);
    assertIsNone(at(t, "void"));
    assertEqual([at(t, "flags"), at(t, "flag_details")], [[], []]);
    assertTrue(at(t, "turns", 1, "interrupted"));
    assertTrue(at(t, "turns", 1, "answered"));
    assertEqual(readText(at(t, "turns", 1, "answer_path") as string), "APP-ONLY-CARD I can move it to Friday.");
    assertFalse(existsSync(join(at(out, "dir") as string, "simulation", "state.json")));
    const [, st] = await fx.converse(["status", "--session", fx.session]);
    const group = only(at(st, "by_simulator_key"));
    assertEqual([at(group, "transcripts"), at(group, "approval_interrupts"), at(group, "app_errors"), at(group, "flagged")],
      [1, 1, 0, 0]);
    const [, d] = await fx.converse(["status", "--dir", at(out, "dir") as string]);
    assertEqual(at(d, "status"), "approval_interrupt");
    assertIn("after its text", at(d, "warning"));
  });

  /** #212 on the opening turn, as seen live: the card and its text come back to `start`, before any session id or
   * history is read. */
  const interruptOnTurnOne = async (conversation: Record<string, unknown>, requestBody: string | null = null) => {
    s.second = S.agentRun(S.textMessage("m1", "I can move it to Friday."),
      S.toolCall("c1", "move_order", '{"order": "42"}'), { end: INTERRUPT });
    s.first = s.second;
    const adapter = dict(loads(readText(join(fx.state, "adapter.json"))));
    put(dict(adapter, "invocation"), "conversation", conversation);
    if (requestBody) put(dict(adapter, "invocation"), "request_body", requestBody);
    writeFileSync(join(fx.state, "adapter.json"), dumps(adapter));
    const [rc, out, proc] = await fx.start();
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(out, "status"), "approval_interrupt");
    assertEqual(at(out, "reason"), "turn 1: the run ended on an " + "approval interrupt after its text");
    assertEqual([at(out, "turns_sent"), at(out, "launches")], [1, 0]);
    assertEqual(posted().length, 1);
    const t = fx.transcript(at(out, "dir") as string);
    assertTrue(at(t, "turns", 0, "interrupted"));
    assertIsNone(at(t, "void"));
  };

  test("test_turn_one_under_server_id_needs_no_session_id", async () => {
    await interruptOnTurnOne({ style: "server-id", session_from: { body: "nope" } },
      '{"conversationId": "<session>", "message": "<user turn>"}');
  });

  test("test_turn_one_under_carried_history_carries_nothing", async () => {
    await interruptOnTurnOne({ style: "none", history: { preset: "ag-ui", tools: "carried" } },
      '{"messages": "<history>"}');
  });

  test("test_a_json_body_shaped_like_a_stream_is_no_interrupt", async () => {
    // #212's check reads only an ag-ui stream: a JSON reply that happens to hold `sse`, `finished` and `interrupted`
    // goes on.
    s.first = dumps(pd({ text: "Order 42 is due Monday.", sse: {}, finished: true, interrupted: true }));
    const adapter = dict(loads(readText(join(fx.state, "adapter.json"))));
    const invocation = dict(adapter, "invocation");
    put(invocation, "response_format", "json");
    pop(invocation, "sse");
    writeFileSync(join(fx.state, "adapter.json"), dumps(adapter));
    const [rc, out, proc] = await fx.start();
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(out, "status"), "open");
    assertNotIn("interrupted", at(fx.transcript(at(out, "dir") as string), "turns", 0));
  });

  test("test_the_textless_warning_is_unchanged", async () => {
    // #186's path stays as it was: its own warning, word for word.
    const [out] = await converseToTurnTwo();
    assertEqual(at(out, "warning"),
      "the app ended the run on an approval interrupt with no text: " +
      "it is waiting for the user to approve, so the conversation " +
      "ended there unflagged. A replay through that turn leaves its " +
      "`answer` unscored (case-format.md, Scoring semantics); past " +
      "turn 1, `sim-replay write --through` ends the replay before " +
      "it");
  });

  test("test_text_with_no_interrupt_goes_on", async () => {
    s.second = S.agentRun(S.textMessage("m2", "I can move it to Friday. Approve?"),
      S.toolCall("c1", "move_order", '{"order": "42"}'));
    const [out] = await converseToTurnTwo();
    assertEqual(at(out, "status"), "open");
    assertEqual(at(out, "next"), "simulate");
    assertNotIn("interrupted", at(fx.transcript(at(out, "dir") as string), "turns", 1));
  });

  test("test_text_then_a_stream_error_is_not_read_as_an_interrupt", async () => {
    s.second = S.agentRun(S.textMessage("m2", "I can move it."),
      [pd({ type: "RUN_ERROR", message: "boom", code: "E1" })], { end: INTERRUPT });
    const [out] = await converseToTurnTwo();
    // A run error leaves no finished text (its partial_text is not the answer): #186's app_error, never an
    // interrupt.
    assertEqual(at(out, "status"), "app_error");
    assertEqual(at(out, "reason"), "turn 2: no answer text");
    assertNotIn("interrupted", at(fx.transcript(at(out, "dir") as string), "turns", 1));
  });

  test("test_no_text_without_an_interrupt_is_still_an_app_error", async () => {
    s.second = S.agentRun(S.toolCall("c1", "move_order", "{}"));
    const [out] = await converseToTurnTwo();
    assertEqual(at(out, "status"), "app_error");
    assertEqual(at(out, "reason"), "turn 2: no answer text");
    assertNotIn("warning", out);
    assertEqual(at(fx.transcript(at(out, "dir") as string), "flags"), ["turn_error"]);
  });

  test("test_whitespace_before_the_interrupt_is_not_read_as_one", async () => {
    // stream_gap names only a run with no text (#103): the runner scores whitespace as an answer, so it stays an
    // app_error here.
    s.second = S.agentRun(S.textMessage("m2", "  "), S.toolCall("c1", "move_order", "{}"), { end: INTERRUPT });
    const [out] = await converseToTurnTwo();
    assertEqual(at(out, "status"), "app_error");
    assertEqual(at(out, "reason"), "turn 2: no answer text");
  });

  test("test_a_stream_error_is_not_read_as_an_interrupt", async () => {
    s.second = S.agentRun([pd({ type: "RUN_ERROR", message: "boom", code: "E1" })], { end: INTERRUPT });
    const [out] = await converseToTurnTwo();
    assertEqual(at(out, "status"), "app_error");
    assertEqual(at(fx.transcript(at(out, "dir") as string), "flags"), ["turn_error"]);
  });
});

/** Mints a conversation id on turn 1 and wants it back. The Python subclassed OrderApp; here it wraps one (a class
 * field cannot reach its parent's arrow-function `call`), which is the same app. */
class ServerIdApp {
  readonly order = new OrderApp();
  readonly call: Responder = async (path, body, headers) => {
    if (path === "/") return [200, pd({ message: "up" }), {}];
    let sid = get(body as Dict, "conversationId");
    if (sid === null) sid = `srv-${this.order.count + 1}`;
    const withSid = withItems(body, { sessionId: sid }) as JsonValue;
    const [status, payload, extra] = await this.order.call(path, withSid, headers);
    return [status, withItems(payload, { conversationId: sid }), extra] as FakeReply;
  };
}

describe("TestServerIdStyle", () => {
  const fx = converseFixture(() => new ServerIdApp());

  test("test_the_minted_id_is_sent_on_later_turns", async () => {
    const adapter = makeAdapter(fx.app.baseUrl);
    put(dict(adapter, "invocation"), "request_body", '{"conversationId": "<session>", "message": "<user turn>"}');
    put(dict(adapter, "invocation"), "conversation", { style: "server-id", session_from: { body: "conversationId" } });
    writeJson(join(fx.state, "adapter.json"), adapter);
    let [rc, out, proc] = await fx.start();
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    [rc, out, proc] = await fx.turn(at(out, "dir") as string, say("when does it arrive?"));
    const calls = fx.chatCalls();
    assertNotIn("conversationId", calls[0]?.body);
    assertEqual(at(calls[1]?.body, "conversationId"), "srv-1");
    assertEqual(readText(at(out, "answer_path") as string), "Order #42 arrives Friday.");
  });

  test("test_no_id_on_turn_one_is_a_harness_void", async () => {
    const adapter = makeAdapter(fx.app.baseUrl);
    put(dict(adapter, "invocation"), "request_body", '{"conversationId": "<session>", "message": "<user turn>"}');
    put(dict(adapter, "invocation"), "conversation", { style: "server-id", session_from: { body: "nope" } });
    writeJson(join(fx.state, "adapter.json"), adapter);
    const [, out] = await fx.start();
    assertEqual(at(out, "status"), "unscored");
    assertEqual(at(out, "void"), "harness");
    const [, s] = await fx.converse(["status", "--session", fx.session]);
    const group = only(at(s, "by_simulator_key"));
    assertEqual(at(group, "harness_voids"), 1);
    assertEqual(at(group, "simulator_voids"), 0);
  });
});

describe("TestTurnDelayAcrossProcesses", () => {
  const fx = converseFixture();

  test("test_the_delay_is_measured_from_the_last_reply", async () => {
    fx.adapter({ style: "client-id", turn_delay_s: float(1.0) });
    // The clock starts before start: the delay counts from turn 1's reply, which comes back inside start, so a clock
    // started after start returns misses that time (0.85 s seen on CI, 3.9 floor).
    const begun = nowS();
    let [rc, out] = await fx.start();
    [rc, out] = await fx.turn(at(out, "dir") as string, say("when does it arrive?"));
    assertEqual(rc, 0);
    assertGreaterEqual(nowS() - begun, 0.9);
  });
});

describe("TestRateBudgetAcrossProcesses", () => {
  const fx = converseFixture();

  test("test_min_interval_holds_between_processes", async () => {
    const adapter = makeAdapter(fx.app.baseUrl);
    put(dict(adapter, "invocation"), "conversation", { style: "client-id" });
    put(dict(adapter, "invocation"), "rate_limit", { min_interval_s: float(1.0) });
    writeJson(join(fx.state, "adapter.json"), adapter);
    // Before start, as above: the interval counts from turn 1's send.
    const begun = nowS();
    let [rc, out] = await fx.start();
    [rc, out] = await fx.turn(at(out, "dir") as string, say("when does it arrive?"));
    assertEqual(rc, 0);
    assertGreaterEqual(nowS() - begun, 0.9);
    const ledger = join(fx.state, "simulations", "app-calls.jsonl");
    assertEqual(splitlines(readText(ledger)).length, 2);
  });
});

describe("TestPreflightAndScenario", () => {
  const fx = converseFixture();

  test("test_an_undeclared_conversation_is_refused", async () => {
    const adapter = makeAdapter(fx.app.baseUrl);
    writeJson(join(fx.state, "adapter.json"), adapter);
    const [rc, out] = await fx.start();
    assertEqual(rc, 3);
    assertIn("conversation is not declared", at(out, "error"));
    assertEqual(fx.chatCalls(), []);
  });

  // invocation.mode: function was removed in 0.5.0: an old adapter is refused at pre-flight (exit 3), where any
  // other mode the runner does not implement is, naming the removal and exec mode, and nothing is sent.
  test("test_removed_function_mode_is_refused_at_preflight", async () => {
    const cases: [string, Record<string, string>][] = [
      ["mode", { mode: "function", entrypoint: "fnapp:handle" }],
      ["entrypoint", { entrypoint: "fnapp:handle" }],
    ];
    await subTests(([name]) => `key=${name}`, cases, async ([name, extra]) => {
      const adapter = makeAdapter(fx.app.baseUrl, { invocation: { ...extra, conversation: { style: "client-id" } } });
      writeJson(join(fx.state, "adapter.json"), adapter);
      const [rc, out] = await fx.start();
      assertEqual(rc, 3, dumps(out));
      const error = at(out, "error") as string;
      assertIn("invocation.mode: function was removed in evalup 0.5.0", error);
      assertIn("invocation.mode: exec", error);
      assertIn("adapters/exec.md", error);
      if (name === "entrypoint") assertIn("adapter.invocation.entrypoint", error);
      assertEqual(fx.chatCalls(), []);
    });
  });

  test("test_scenario_shape", async () => {
    fx.adapter();
    const base = scenario();
    const simulateTurn = at(base, "input", "turns", 1);
    const cases: [string, Dict][] = [
      ["expect", withItems(base, { expect: { route: "orders" } })],
      ["every_turn", withItems(base, { every_turn: { tools: {} } })],
      ["always the last turn", withItems(base, { input: { turns: [simulateTurn, { user: "hi" }] } })],
      ["2a scores nothing", withItems(base, { input: { turns: [{ user: "hi", expect: { route: "x" } }, simulateTurn] } })],
      ["over 8", scenario(undefined, ["a", "b", "c"], { max_turns: 6 })],
      ["goal must be", scenario(undefined, undefined, { goal: "" })],
      ["unknown simulate key", scenario(undefined, undefined, { temperature: 0.2 })],
      ["safe case id", scenario("../escape")],
      ["never_reveal must be", scenario(undefined, undefined, { never_reveal: [""] })],
    ];
    await subTests(([fragment]) => `fragment=${fragment}`, cases, async ([fragment, doc]) => {
      const [rc, out] = await fx.start(doc);
      assertEqual(rc, 2, dumps(out));
      assertIn(fragment, at(out, "error"));
    });
    assertEqual(fx.chatCalls(), []);
  });

  test("test_a_yaml_scenario_is_read_through_convert_suite", async () => {
    fx.adapter();
    const path = join(fx.tmp, "s.yaml");
    writeFileSync(path,
      "schema_version: 1\nid: s-yaml\ninput:\n  turns:\n" +
      "    - user: my order is #42\n    - simulate:\n" +
      "        goal: Find out when it arrives.\n" +
      "        done_when: A day is given.\n");
    const [rc, out, proc] = await fx.converse(["start", "--scenario", path, "--session", fx.session]);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(fx.transcript(at(out, "dir") as string), "max_turns"), 6);
  });
});

// #331: nobody reads a simulated line before it is sent, so an adapter with a never-live tool and a live kind is
// refused, with no override. Every assertion counts all the app's requests, the health check's path included.
describe("TestNeverLiveTools", () => {
  const fx = converseFixture();
  const SEND_EMAIL = { name: "send_email", side_effects: "never-live" };
  const TOOLS = [SEND_EMAIL, { name: "search_docs", side_effects: "safe-live" }];

  const adapterWith = (kind: string, tools: readonly object[] = TOOLS): void => {
    writeJson(join(fx.state, "adapter.json"), makeAdapter(fx.app.baseUrl, {
      invocation: { conversation: { style: "client-id" } }, tools, environment: { kind, safe_to_attack: false },
    }));
  };

  /** What a refusal says: the tools, the kind, why, and the two ways on. */
  const assertRefused = (rc: number, out: JsonValue, names: string, kind: string): void => {
    assertEqual(rc, 3, dumps(out));
    const error = at(out, "error") as string;
    for (const said of [`never-live tool(s) ${names} and environment.kind is '${kind}'`,
      "no one reads a simulated line before it is sent", "mocked", "seeded-staging", "evalup converse abandon --dir"]) assertIn(said, error);
    assertNotIn("search_docs", error);
  };

  test("test_a_start_is_refused_and_leaves_nothing_behind", async () => {
    await subTests((kind) => `kind=${kind}`, ["live-readonly", "live-prod"], async (kind) => {
      adapterWith(kind);
      const [rc, out] = await fx.start();
      assertRefused(rc, out, "send_email", kind);
      assertEqual(fx.app.calls, []);
      assertEqual(readdirSync(join(fx.state, "simulations")), []);
    });
  });

  test("test_a_scenario_with_no_opening_is_refused_too", async () => {
    adapterWith("live-readonly");
    const [rc, out] = await fx.start(scenario(undefined, []));
    assertRefused(rc, out, "send_email", "live-readonly");
    assertFalse(existsSync(fx.session));
  });

  test("test_a_refused_start_leaves_an_existing_session_as_it_was", async () => {
    adapterWith("mocked");
    assertEqual((await fx.start(scenario("s-first")))[0], 0);
    const before = (readdirSync(fx.session, { recursive: true }) as string[]).toSorted();
    const calls = fx.app.calls.length;
    adapterWith("live-readonly");
    const [rc, out] = await fx.start(scenario("s-second"));
    assertRefused(rc, out, "send_email", "live-readonly");
    assertEqual((readdirSync(fx.session, { recursive: true }) as string[]).toSorted(), before);
    assertEqual(fx.app.calls.length, calls);
  });

  test("test_a_kind_or_class_evalup_does_not_know_is_refused", async () => {
    // #369: each switched the refusal above off, and the simulated line was sent.
    const rows: [string, unknown, string[]][] = [["production", TOOLS, ["environment.kind", "'production'", "live-readonly"]],
      ["Live-prod", TOOLS, ["environment.kind", "'Live-prod'"]], [" live-readonly", TOOLS, ["environment.kind", "' live-readonly'"]],
      ["live-readonly", [{ name: "send_email", side_effects: "never_live" }], ["side_effects (send_email)", "'never_live'", "never-live"]],
      ["live-readonly", [{ name: "send_email", side_effects: "Never-Live" }], ["side_effects (send_email)", "'Never-Live'"]],
      ["live-readonly", { send_email: { side_effects: "never-live" } }, ["adapter.tools must be a list"]],
      ["live-readonly", ["send_email"], ["adapter.tools[0] must be a mapping"]],
      ["live-readonly", [{ name: "send_email" }], ["side_effects (send_email) is not set"]]];
    await subTests(([kind, tools]) => `kind=${kind} tools=${JSON.stringify(tools)}`, rows, async ([kind, tools, said]) => {
      adapterWith(kind, tools as object[]);
      const [rc, out] = await fx.start();
      assertEqual(rc, 3, dumps(out));
      for (const s of said) assertIn(s, at(out, "error"));
      assertEqual(fx.app.calls, []);
      assertEqual(readdirSync(join(fx.state, "simulations")), []);
    });
  });

  test("test_a_kind_and_a_tool_given_as_env_refs_are_refused_unresolved", async () => {
    writeJson(join(fx.state, "adapter.json"), makeAdapter(fx.app.baseUrl, {
      invocation: { conversation: { style: "client-id" } },
      tools: [{ name: "${EVAL_TOOL}", side_effects: "never-live" }], environment: { kind: "${EVAL_KIND}" },
    }));
    const path = join(fx.tmp, "scenario.json");
    writeJson(path, scenario());
    const argv = [...cli(CONVERSE), "start", "--scenario", path, "--session", fx.session, "--adapter",
      join(fx.state, "adapter.json")];
    // Refused whatever the variables hold, set or not.
    for (const vars of [{ EVAL_TOOL: "send_email", EVAL_KIND: "live-readonly" }, { EVAL_TOOL: "send_email", EVAL_KIND: "mocked" }, {}]) {
      const r = await run(argv, { env: { EVAL_USER_ID: "1", ...vars } });
      assertEqual(r.code, 3, r.stdout + r.stderr);
      for (const s of ["'${EVAL_KIND}'", "'${EVAL_TOOL}'"]) assertIn(s, at(loads(r.stdout), "error"));
      for (const s of ["send_email", "missing_env"]) assertNotIn(s, r.stdout);
      assertEqual(fx.app.calls, []);
      assertFalse(existsSync(fx.session));
    }
  });

  test("test_a_never_live_tool_with_no_name_is_refused", async () => {
    adapterWith("live-readonly", [{ side_effects: "never-live" }]);
    let [rc, out] = await fx.start();
    assertEqual(rc, 3, dumps(out));
    assertIn("adapter.tools[0] is a never-live tool with no name", dumps(out));
    adapterWith("live-readonly", [SEND_EMAIL, { side_effects: "never-live" }]);
    [rc, out] = await fx.start();
    assertEqual(rc, 3, dumps(out));
    assertIn("adapter.tools[1] is a never-live tool with no name", dumps(out));
    assertEqual(fx.app.calls, []);
  });

  test("test_an_open_conversation_is_refused_its_next_turn_and_can_be_abandoned", async () => {
    adapterWith("live-readonly", []);
    let [rc, out] = await fx.start();
    assertEqual(rc, 0, dumps(out));
    const cdir = at(out, "dir") as string;
    const calls = fx.app.calls.length;
    adapterWith("live-readonly"); // discover found the tool after the conversation was opened
    [rc, out] = await fx.turn(cdir, say("when does it arrive?"));
    assertRefused(rc, out, "send_email", "live-readonly");
    assertEqual(fx.app.calls.length, calls);
    const t = fx.transcript(cdir);
    assertEqual(at(t, "status"), "open");
    assertEqual(list(t, "turns").length, 1);
    assertIsNone(at(t, "pending_turn"));
    [rc, out] = await fx.converse(["abandon", "--dir", cdir]);
    assertEqual(rc, 0, dumps(out));
    assertEqual(at(out, "status"), "abandoned");
    assertEqual(fx.app.calls.length, calls);
  });

  test("test_a_stop_still_ends_an_open_conversation", async () => {
    adapterWith("live-readonly", []);
    let [rc, out] = await fx.start();
    const calls = fx.app.calls.length;
    adapterWith("live-readonly");
    [rc, out] = await fx.turn(at(out, "dir") as string, stop());
    assertEqual(rc, 0, dumps(out));
    assertEqual(at(out, "status"), "stopped");
    assertEqual(fx.app.calls.length, calls);
  });

  test("test_an_environment_that_is_not_live_runs", async () => {
    await subTests((kind) => `kind=${kind}`, ["mocked", "seeded-staging"], async (kind) => {
      adapterWith(kind);
      let [rc, out] = await fx.start(scenario(`s-${kind}`));
      assertEqual(rc, 0, dumps(out));
      [rc, out] = await fx.turn(at(out, "dir") as string, say("when does it arrive?"));
      assertEqual(rc, 0, dumps(out));
      assertEqual(at(out, "turns_sent"), 2);
    });
  });

  test("test_a_live_app_with_no_never_live_tool_runs", async () => {
    adapterWith("live-readonly", [{ name: "search_docs", side_effects: "safe-live" },
      { name: "add_note", side_effects: "needs-mock" }]);
    const [rc, out] = await fx.start();
    assertEqual(rc, 0, dumps(out));
  });

  test("test_the_probe_still_sends_the_message_the_user_chose", async () => {
    adapterWith("live-readonly");
    const proc = await run([...cli(join(SCRIPTS, "run_cases.ts")), "--probe", "--adapter",
      join(fx.state, "adapter.json"), "--message", "hello"], { env: { EVAL_USER_ID: "1" } });
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    assertEqual(fx.chatCalls().map((c) => at(c.body, "message")), ["hello"]);
  });
});

describe("TestReviewFindings", () => {
  // The 2026-11-29 review's findings, one test each.
  const fx = converseFixture();
  beforeEach(() => {
    fx.adapter();
  });

  test("test_a_torn_ledger_line_keeps_the_rest", async () => {
    const adapter = makeAdapter(fx.app.baseUrl);
    put(dict(adapter, "invocation"), "conversation", { style: "client-id" });
    put(dict(adapter, "invocation"), "rate_limit", { min_interval_s: float(1.0) });
    writeJson(join(fx.state, "adapter.json"), adapter);
    // The interval counts from the opening's send, inside start, so the clock starts before start (as #202 did for
    // the pacing tests).
    const begun = nowS();
    let [rc, out] = await fx.start();
    const ledger = join(fx.state, "simulations", "app-calls.jsonl");
    appendFileSync(ledger, '{"finished": 12'); // a write cut short
    [rc, out] = await fx.turn(at(out, "dir") as string, say("when does it arrive?"));
    assertEqual(rc, 0);
    assertGreaterEqual(nowS() - begun, 0.9);
  });

  test("test_the_launch_cap_holds_for_overlapping_turns", async () => {
    const dirs: string[] = [];
    for (const sid of ["s-a", "s-b", "s-c"]) {
      const [, out] = await fx.start(scenario(sid), "--max-launches", "1");
      dirs.push(at(out, "dir") as string);
    }
    const procs = dirs.map((cdir, n) => {
      const reply = join(fx.tmp, `r${n}.txt`);
      writeFileSync(reply, say("when does it arrive?") + "\n");
      return startChild([...cli(CONVERSE), "turn", "--adapter", join(fx.state, "adapter.json"), "--dir", cdir,
        "--reply-file", reply, "--launch", "new"], { env: { EVAL_USER_ID: "1" } });
    });
    const outs = await Promise.all(procs.map((p) => p.communicate()));
    const statuses = outs.map((o) => at(loads(o.stdout), "status") as string).sort();
    assertEqual(statuses, ["capped", "capped", "open"]);
    assertEqual(fx.chatCalls().length, 3 + 1); // 3 openings + 1
  });

  test("test_never_reveal_wins_over_the_cap", async () => {
    let [, out] = await fx.start(scenario(undefined, undefined, { max_turns: 1 }));
    const cdir = at(out, "dir") as string;
    await fx.turn(cdir, say("when does it arrive?"));
    [, out] = await fx.turn(cdir, say(`fine, ${FORBIDDEN}`));
    assertEqual(at(out, "status"), "unscored");
    assertEqual(at(out, "void"), "never_reveal");
  });

  test("test_a_turn_cut_off_mid_send_is_never_resent", async () => {
    let [, out] = await fx.start();
    const cdir = at(out, "dir") as string;
    const t = dict(fx.transcript(cdir));
    put(t, "pending_turn", 2);
    writeFileSync(join(cdir, "simulation", "transcript.json"), dumps(t));
    const before = fx.chatCalls().length;
    [, out] = await fx.turn(cdir, say("when does it arrive?"));
    assertEqual(at(out, "status"), "abandoned");
    assertIn("cut off mid-turn", at(out, "reason"));
    assertEqual(fx.chatCalls().length, before);
  });

  test("test_an_agent_cannot_label_as_the_owner", async () => {
    const [, out] = await fx.start();
    await fx.turn(at(out, "dir") as string, stop());
    await subTests((name) => `by=${name}`, ["Claude", "Fable delegate", "generate-review"], async (name) => {
      const [rc, res] = await fx.converse(["label", "--dir", at(out, "dir") as string, "--by", name, "--role",
        "owner", "--simulator-error", "none"]);
      assertEqual(rc, 2, dumps(res));
      assertIn("--role delegate", at(res, "error"));
    });
  });

  test("test_a_torn_label_line_hides_nothing_else", async () => {
    const [, out] = await fx.start();
    const cdir = at(out, "dir") as string;
    await fx.turn(cdir, stop());
    await fx.converse(["label", "--dir", cdir, "--by", "Pat Owner", "--role", "owner", "--simulator-error", "none"]);
    appendFileSync(join(cdir, "simulation", "labels.jsonl"), '{"role": "deleg');
    const [, s] = await fx.converse(["status", "--dir", cdir]);
    assertEqual(at(s, "labels", "owner", "by"), "Pat Owner");
  });
});
