// tests/test_sent_history.py, all of it. The in-process tests came first: of _history (TestRender's two
// _history.render tests, TestRepeatedIds), on scripts/_history.ts, and TestRender's two run_cases.render_template
// tests, on scripts/run_cases.ts (stage 3). The HistoryCase classes, which drive the runner as a subprocess against
// SS7's stub apps on support/http.ts's StubApp, followed in stage 6 (lane 4), same class and test names, same
// assertions through support/assert.ts. test_exec_mode's app is a Bun script now (exec mode is language-agnostic);
// test_function_mode stays on the Python worker, its subject.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { checkConfig, render, repeatedIds } from "../scripts/_history.ts";
import { type JsonValue, PyDict, dumps, get, isList, loads, pyEq } from "../scripts/_pyjson.ts";
import { renderTemplate } from "../scripts/run_cases.ts";
import { j, jd } from "./twins.ts";
import { assertEqual, assertFalse, assertIn, assertIs, assertIsNone, assertNotEqual, assertNotIn, assertTrue, subTests }
  from "./support/assert.ts";
import { StubApp } from "./support/http.ts";
import { bunArgv } from "./support/proc.ts";
import { makeCase, makePlan, pd } from "./support/runner.ts";
import * as S from "./support/sse.ts";
import { conversationFixture, withConversation } from "./fixtures/lane4-multi_turn.ts";
import { type Dict, at, dict, list, pop, put } from "./fixtures/lane4-util.ts";

describe("TestRender", () => {
  test("test_inserted_text_is_never_scanned", () => {
    const out = render(
      jd('{"t": "said: <text> (<message id>)", "whole": "<text>"}'),
      jd('{"<text>": "<message id> <uuid>", "<message id>": "m1"}'),
    );
    expect(pyEq(out, jd('{"t": "said: <message id> <uuid> (m1)", "whole": "<message id> <uuid>"}'))).toBe(true);
  });

  test("test_a_typed_value_stays_typed", () => {
    const out = render(jd('{"args": "<arguments>", "s": "a=<arguments>"}'), jd('{"<arguments>": {"q": 1}}'));
    expect(pyEq(out, jd('{"args": {"q": 1}, "s": "a={\\"q\\": 1}"}'))).toBe(true);
  });

  test("test_request_template_renders_history_as_a_typed_value", () => {
    const body = renderTemplate(jd('{"messages": "<history>", "note": "<uuid>"}'),
      new PyDict<unknown>([["<history>", j('[{"role": "user", "content": "<uuid>"}]')], ["<uuid>", "u-1"]]));
    expect(pyEq(body, jd('{"messages": [{"role": "user", "content": "<uuid>"}], "note": "u-1"}'))).toBe(true);
  });

  test("test_inserted_user_text_is_not_scanned_again", () => {
    const body = renderTemplate(jd('{"prompt": "<request id> User: <user turn>"}'),
      new PyDict<unknown>([["<user turn>", "what is a <request id> or <case id>?"], ["<request id>", "r-1"],
        ["<case id>", "c-1"]]));
    expect(pyEq(body, jd('{"prompt": "r-1 User: what is a <request id> or <case id>?"}'))).toBe(true);
  });
});

describe("TestRepeatedIds", () => {
  const config = (history: PyDict): PyDict => {
    const [cfg, problems] = checkConfig(history, history, null, true);
    expect(problems).toEqual([]);
    return cfg as PyDict;
  };

  test("test_a_nested_id_path_and_its_positions", () => {
    const cfg = config(
      jd(
        '{"user": "{\\"meta\\": {\\"key\\": \\"<message id>\\"}, \\"text\\": \\"<text>\\"}", ' +
          '"assistant": "{\\"meta\\": {\\"key\\": \\"<message id>\\"}, \\"text\\": \\"<text>\\"}"}',
      ),
    );
    const entries = j(
      '[{"meta": {"key": "u"}}, {"meta": {"key": "a"}}, {"meta": {"key": "a"}}, {"meta": {"key": "u"}}, {"meta": {}}]',
    ) as JsonValue[];
    expect(
      pyEq(repeatedIds(cfg, entries), j('[{"id": "u", "entries": [0, 3]}, {"id": "a", "entries": [1, 2]}]')),
    ).toBe(true);
  });

  test("test_a_template_with_no_message_id_has_none", () => {
    const cfg = config(jd('{"preset": "openai"}'));
    const entry = jd('{"role": "user", "content": "x"}');
    expect(repeatedIds(cfg, [entry, entry])).toEqual([]);
  });
});

// -- through the runner (stage 6, lane 4) -------------------------------------

const JSON_CT = "application/json";
type StubReply = readonly [number, string, unknown];
type StubResponder = (path: string, body: JsonValue) => StubReply;

/** The facts the stubs answer from: turn 1 states an order number, turn 2 asks about it, which only the history can
 * answer. */
function replyTo(text: string, seen: readonly string[]): string {
  if (text.includes("my order is")) return "Noted: order #42.";
  if (text.includes("arrive")) return seen.some((s) => s.includes("#42")) ? "Order #42 arrives Friday." : "Which order do you mean?";
  return "ok";
}

const up = (): StubReply => [200, JSON_CT, pd({ message: "up" })];
const role = (m: unknown): unknown => get(m as PyDict<unknown>, "role");

/** Stateless, OpenAI-shaped (`messages`): remembers only what the posted array says. Every reply carries a nonce and
 * is kept; a posted assistant entry that is not one of its own replies, verbatim, is a 400. That pins "never an
 * invented line" and "carried is scored" (SS7).
 *
 * ignore: reads only the last user entry, so it fails at turn 2.
 * beside: takes `question` + `chat_history` (SS2, the turn beside it).
 * extra:  appended to every reply (a reply containing a placeholder). */
function historyApp(opts: { ignore?: boolean; beside?: boolean; extra?: string } = {}): StubResponder {
  const issued = new Set<string>();
  let nonce = 0;
  return (path, body) => {
    if (path === "/") return up();
    const b = body as Dict;
    const messages = get(b, opts.beside ? "chat_history" : "messages");
    if (!isList(messages)) return [400, JSON_CT, pd({ error: "no messages" })];
    let current: unknown;
    let earlier: unknown[];
    if (opts.beside) {
      current = get(b, "question");
      earlier = messages;
    } else {
      if (messages.length === 0 || role(messages[messages.length - 1]) !== "user") {
        return [400, JSON_CT, pd({ error: "last message is not the user's" })];
      }
      current = at(messages, -1, "content");
      earlier = messages.slice(0, -1);
    }
    for (const message of earlier) {
      if (role(message) !== "user" && role(message) !== "assistant") return [400, JSON_CT, pd({ error: "bad role" })];
      if (at(message, "role") === "assistant" && !issued.has(get(message as Dict, "content") as string)) {
        return [400, JSON_CT, pd({ error: "an assistant line I never said" })];
      }
    }
    const seen = opts.ignore ? [] : earlier.filter((m) => at(m, "role") === "user").map((m) => at(m, "content") as string);
    nonce += 1;
    const reply = `${replyTo(current as string, seen)} [n${nonce}]${opts.extra ?? ""}`;
    issued.add(reply);
    return [200, JSON_CT, pd({ message: reply })];
  };
}

/** Validates AG-UI's RunAgentInput (SS7): a threadId, a runId never seen before, an id and a known role on every
 * message, no `system`, the last message the user's; and an assistant entry must be one of its own messages -- its
 * messageId and its text. Answers with an AG-UI stream.
 *
 * failOnceAt: a turn index whose first request gets one 500.
 * snapshot:   also emits a MESSAGES_SNAPSHOT. */
function strictAgUi(opts: { failOnceAt?: number | null; snapshot?: boolean } = {}): StubResponder {
  let failOnceAt = opts.failOnceAt ?? null;
  const runIds: unknown[] = [];
  const issued = new Map<string, unknown>();
  let nonce = 0;
  return (path, body) => {
    if (path === "/") return up();
    const b = body as Dict;
    const messages = get(b, "messages");
    let problem: string | null = null;
    if (typeof get(b, "threadId") !== "string") problem = "no threadId";
    else if (runIds.some((r) => pyEq(r, get(b, "runId"))) || typeof get(b, "runId") !== "string") problem = "runId seen before";
    runIds.push(get(b, "runId"));
    if (problem === null && !isList(messages)) problem = "no messages";
    for (const message of problem === null ? (messages as unknown[]) : []) {
      const m = message as Dict;
      if (typeof get(m, "id") !== "string") problem = "a message with no id";
      else if (!["user", "assistant", "tool"].includes(get(m, "role") as string)) {
        problem = `role ${pyReprLite(get(m, "role"))}`;
      } else if (at(m, "role") === "assistant" && !pyEq(issued.get(at(m, "id") as string) ?? null, at(m, "content"))) {
        problem = "an assistant message I never sent";
      }
    }
    const list_ = messages as unknown[];
    if (problem === null && role(list_[list_.length - 1]) !== "user") problem = "last message is not the user's";
    if (problem) return [400, JSON_CT, pd({ error: problem })];
    const turn = list_.filter((m) => at(m, "role") === "user").length;
    if (turn === failOnceAt) {
      failOnceAt = null;
      return [500, JSON_CT, pd({ error: "boom" })];
    }
    const seen = list_.slice(0, -1).filter((m) => at(m, "role") === "user").map((m) => at(m, "content") as string);
    nonce += 1;
    const mid = `m-${nonce}`;
    const text = replyTo(at(list_, -1, "content") as string, seen);
    issued.set(mid, text);
    const events: unknown[] = [S.STARTED, ...S.textMessage(mid, text)];
    if (opts.snapshot) events.push(pd({ type: "MESSAGES_SNAPSHOT", messages: [] }));
    return [200, S.EVENT_STREAM, S.stream([...events, S.FINISHED])];
  };
}

/** repr() of a role value, for the one message that quotes it (a str or None in practice). */
function pyReprLite(x: unknown): string {
  return x === null ? "None" : typeof x === "string" ? `'${x}'` : dumps(x);
}

/** A streaming tool agent: two text messages around a tool call whose parentMessageId names the first (SS7).
 * `broken` makes turn 2 end on a RUN_ERROR, a call with no result (pending), or an approval interrupt with no
 * text. */
function toolAgent(broken: string | null = null): StubResponder {
  return (path, body) => {
    if (path === "/") return up();
    const msgs = get(body as Dict, "messages");
    const turn = (isList(msgs) ? msgs : []).filter((m) => role(m) === "user").length;
    const first = S.textMessage(`a${turn}`, "Looking that up.");
    const call = S.toolCall(`c${turn}`, "list_licences", '{"team": "Cairo"}', { result: '{"n": 3}' });
    put(call[0] as Dict, "parentMessageId", `a${turn}`);
    const second = S.textMessage(`b${turn}`, "Found 3 licences.");
    if (turn === 2 && broken === "run_error") {
      return [200, S.EVENT_STREAM, S.stream([S.STARTED, ...first, { type: "RUN_ERROR", message: "provider", code: "overloaded" }])];
    }
    if (turn === 2 && broken === "pending") {
      const pending = S.toolCall("p2", "commit_edits", "{}");
      put(pending[0] as Dict, "parentMessageId", "a2");
      return [200, S.EVENT_STREAM, S.stream([S.STARTED, ...first, ...pending, S.FINISHED])];
    }
    if (turn === 2 && broken === "interrupt") {
      return [200, S.EVENT_STREAM, S.stream([S.STARTED, ...S.toolCall("p2", "commit_edits", "{}"), S.INTERRUPT])];
    }
    return [200, S.EVENT_STREAM, S.stream([S.STARTED, ...first, ...call, ...second, S.FINISHED])];
  };
}

function orderCase(caseId = "c-hist-01", turns: unknown[] | null = null): Dict {
  const c = makeCase(caseId);
  put(c, "input", {
    turns: turns ?? [
      { user: "my order is #42", expect: { answer: { must_contain: ["#42"] } } },
      { user: "when does it arrive?" },
    ],
  });
  put(c, "expect", { answer: { must_contain: ["Friday"], must_not_contain: ["Which order"] } });
  return c;
}

function threeTurns(caseId = "c-hist-03"): Dict {
  const c = makeCase(caseId);
  put(c, "input", {
    turns: [{ user: "show me the licences" }, { user: "only the expired ones" }, { user: "and the active ones?" }],
  });
  put(c, "expect", { answer: { must_contain: ["Found"] } });
  return c;
}

const OPENAI_BODY = '{"model": "m", "messages": "<history>"}';
const AG_UI_BODY = '{"threadId": "<uuid>", "runId": "<request id>", ' +
  '"messages": "<history>", "tools": [], "context": []}';

/** HistoryCase: ConversationCase with history plans and a raw-body stub app. */
function historyCase() {
  const conv = conversationFixture();
  const { fx } = conv;

  const stub = async (responder: StubResponder): Promise<StubApp> => {
    const app = await StubApp.start(responder);
    fx.addCleanup(() => app.close());
    return app;
  };

  const historyPlan = (app: { baseUrl: string }, cases: unknown[], history: unknown = null,
    opts: { body?: string; style?: string; sse?: boolean; block?: Record<string, unknown> } = {}): Dict => {
    const plan = makePlan(fx.state, app.baseUrl, cases);
    const invocation = dict(plan, "adapter", "invocation");
    put(invocation, "request_body", opts.body ?? OPENAI_BODY);
    if (opts.sse === true) {
      put(invocation, "response_format", "sse");
      put(invocation, "sse", { protocol: "ag-ui" });
      put(invocation, "response_body", '{"text": "<answer>"}');
    }
    return withConversation(plan, {
      style: opts.style ?? "none",
      history: history ?? { preset: "openai" },
      ...(opts.block ?? {}),
    });
  };

  const agUiPlan = (app: { baseUrl: string }, cases: unknown[], tools = "text-only", traces = false): Dict => {
    const plan = historyPlan(app, cases, { preset: "ag-ui", tools }, { body: AG_UI_BODY, style: "client-id", sse: true });
    if (traces) {
      put(dict(plan, "adapter"), "traces", { source: "response" });
      put(dict(plan, "capability_matrix"), "trajectory", { enabled: true });
      put(dict(plan, "capability_matrix"), "tool_selection", { enabled: true });
    }
    return plan;
  };

  const turnAnswer = (caseId: string, turn: number): string =>
    readFileSync(join(fx.outDir(), "cases", caseId, "turns", String(turn), "answer.txt"), "utf8");

  return { ...conv, stub, historyPlan, agUiPlan, turnAnswer };
}

/** `a, b = (f(c) for c in calls)`: exactly two. */
function two<T>(xs: T[]): [T, T] {
  assertEqual(xs.length, 2, "expected two values to unpack");
  return [xs[0] as T, xs[1] as T];
}

describe("TestRemembersOnlyFromTheHistory", () => {
  const { fx, stub, historyPlan, runOk, turnAnswer } = historyCase();

  test("test_the_array_carries_the_conversation", async () => {
    const app = await stub(historyApp());
    await runOk(historyPlan(app, [orderCase()]));
    const verdict = fx.read("cases", "c-hist-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "pass", dumps(verdict));
    const [first, second] = two(app.calls.map((c) => at(c.body, "messages")));
    assertEqual(first, [{ role: "user", content: "my order is #42" }]);
    // What is carried is what was scored: turn 1's answer.txt, byte for byte, and the app accepted it as its own
    // reply.
    assertEqual(second, [
      { role: "user", content: "my order is #42" },
      { role: "assistant", content: turnAnswer("c-hist-01", 1) },
      { role: "user", content: "when does it arrive?" },
    ]);
    // request.json keeps the full array each turn sent.
    assertEqual(at(fx.read("cases", "c-hist-01", "turns", "2", "request.json"), "body", "messages"), second);
  });

  test("test_an_app_that_ignores_the_history_fails_at_turn_two", async () => {
    // The client-history twin of LicenceApp(forget=True).
    const app = await stub(historyApp({ ignore: true }));
    await runOk(historyPlan(app, [orderCase()]));
    const verdict = fx.read("cases", "c-hist-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "fail");
    assertEqual([at(verdict, "turns_sent"), at(verdict, "failed_turn")], [2, 2]);
  });

  test("test_the_manifest_records_the_expanded_preset", async () => {
    const app = await stub(historyApp());
    await runOk(historyPlan(app, [orderCase()]));
    const history = at(fx.read("manifest.yaml"), "conversation", "history");
    assertEqual(at(history, "preset"), "openai");
    assertEqual(at(history, "tools"), "text-only");
    assertEqual(at(history, "user"), { role: "user", content: "<text>" });
    assertEqual(at(history, "tool_calls_at"), "tool_calls");
  });

  test("test_a_placeholder_in_a_reply_or_a_turn_goes_out_as_written", async () => {
    const app = await stub(historyApp({ extra: " (<uuid> <message id>)" }));
    const c = orderCase("c-hist-01", [{ user: "my order is #42, <uuid> <text>" }, { user: "when does it arrive?" }]);
    await runOk(historyPlan(app, [c]));
    assertEqual(at(fx.read("cases", "c-hist-01", "verdict.json"), "verdict"), "pass");
    const messages = list(app.calls[1]?.body, "messages");
    assertEqual(messages.length, 3, "user, assistant, _ = ...");
    const [user, assistant] = messages;
    assertEqual(at(user, "content"), "my order is #42, <uuid> <text>");
    assertTrue((at(assistant, "content") as string).endsWith(" (<uuid> <message id>)"));
  });

  test("test_history_beside_the_turn_holds_the_earlier_turns_only", async () => {
    const app = await stub(historyApp({ beside: true }));
    const plan = historyPlan(app, [orderCase()], null,
      { body: '{"question": "<user turn>", "chat_history": "<history>"}' });
    await runOk(plan);
    assertEqual(at(fx.read("cases", "c-hist-01", "verdict.json"), "verdict"), "pass");
    const [first, second] = two(app.calls.map((c) => c.body));
    assertEqual(at(first, "chat_history"), []);
    assertEqual(at(second, "question"), "when does it arrive?");
    assertEqual(list(second, "chat_history").map((m) => at(m, "role")), ["user", "assistant"]);
  });

  test("test_explicit_templates", async () => {
    // The explicit form, for a shape no preset fits (SS2).
    const partsApp: StubResponder = (path, body) => {
      if (path === "/") return up();
      const contents = list(body, "contents");
      const texts = contents.map((m) => at(m, "parts", 0, "text") as string);
      const roles = contents.map((m) => at(m, "role") as string);
      return [200, JSON_CT, pd({ message: replyTo(texts[texts.length - 1] as string, texts.slice(0, -1)) + " " + roles.join("/") })];
    };
    const app = await stub(partsApp);
    const plan = historyPlan(app, [orderCase()], {
      user: '{"role": "user", "parts": [{"text": "<text>"}]}',
      assistant: '{"role": "model", "parts": [{"text": "<text>"}]}',
    }, { body: '{"contents": "<history>"}' });
    await runOk(plan);
    const verdict = fx.read("cases", "c-hist-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "pass", dumps(verdict));
    assertTrue(turnAnswer("c-hist-01", 2).endsWith("user/model/user"));
  });
});

describe("TestStrictAgUi", () => {
  const { fx, stub, agUiPlan, runOk } = historyCase();

  test("test_the_preset_and_request_id_satisfy_run_agent_input", async () => {
    const app = await stub(strictAgUi());
    await runOk(agUiPlan(app, [orderCase()]));
    const verdict = fx.read("cases", "c-hist-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "pass", dumps(verdict));
    const [first, second] = two(app.calls.map((c) => c.body));
    assertEqual(at(first, "threadId"), at(second, "threadId"));
    assertNotEqual(at(first, "runId"), at(second, "runId"));
    // The assistant entry carries the app's own messageId; the user entry keeps the id it was minted with.
    assertEqual(at(second, "messages", 0, "id"), at(first, "messages", 0, "id"));
    assertEqual(at(second, "messages", 1, "id"), "m-1");
    const response = fx.read("cases", "c-hist-01", "turns", "1", "response.json");
    assertIs(at(response, "snapshot_seen"), false);
  });

  test("test_a_snapshot_is_recorded_never_adopted", async () => {
    const app = await stub(strictAgUi({ snapshot: true }));
    await runOk(agUiPlan(app, [orderCase()]));
    assertEqual(at(fx.read("cases", "c-hist-01", "verdict.json"), "verdict"), "pass");
    assertIs(at(fx.read("cases", "c-hist-01", "turns", "2", "response.json"), "snapshot_seen"), true);
    assertEqual(list(app.calls[1]?.body, "messages").length, 3);
  });

  test("test_a_restart_carries_nothing_from_the_abandoned_attempt", async () => {
    // SS4, retries: one 500 at turn 2 restarts from turn 1, whose request holds no entry from attempt 1, and every
    // id is fresh.
    const app = await stub(strictAgUi({ failOnceAt: 2 }));
    await runOk(agUiPlan(app, [orderCase()]));
    const verdict = fx.read("cases", "c-hist-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "pass", dumps(verdict));
    const bodies = app.calls.map((c) => c.body);
    assertEqual(bodies.length, 4);
    const restart = bodies[2];
    assertEqual(list(restart, "messages").map((m) => at(m, "role")), ["user"]);
    assertNotEqual(at(restart, "threadId"), at(bodies[0], "threadId"));
    assertNotEqual(at(restart, "messages", 0, "id"), at(bodies[0], "messages", 0, "id"));
    assertEqual(new Set(bodies.map((b) => at(b, "runId"))).size, 4);
  });

  test("test_a_single_turn_case_sends_its_one_user_entry", async () => {
    const app = await stub(strictAgUi());
    const c = makeCase("c-0001", { expect: { answer: { must_contain: ["ok"] } } });
    await runOk(agUiPlan(app, [c]));
    assertEqual(at(fx.read("cases", "c-0001", "verdict.json"), "verdict"), "pass");
    assertEqual(app.calls.length, 1, "(call,) = app.calls");
    const call = app.calls[0];
    assertEqual(list(call?.body, "messages").map((m) => [at(m, "role"), at(m, "content")]), [["user", "how many?"]]);
  });
});

describe("TestToolAgent", () => {
  const { fx, stub, agUiPlan, runOk, turnAnswer } = historyCase();

  test("test_text_only_carries_two_entries_and_no_tool_parts", async () => {
    const app = await stub(toolAgent());
    await runOk(agUiPlan(app, [orderCase("c-hist-01", [{ user: "show me the licences" }, { user: "only expired" }])],
      "text-only", true));
    const messages = list(app.calls[1]?.body, "messages");
    assertEqual(messages.map((m) => [at(m, "role"), get(m as Dict, "content")]), [
      ["user", "show me the licences"],
      ["assistant", "Looking that up."],
      ["assistant", "Found 3 licences."],
      ["user", "only expired"],
    ]);
    assertFalse(messages.some((m) => (m as Dict).has("toolCalls")));
    assertEqual(messages.slice(1, 3).map((m) => at(m, "content") as string).join("\n\n"), turnAnswer("c-hist-01", 1));
  });

  test("test_carried_pairs_each_call_with_its_result", async () => {
    const app = await stub(toolAgent());
    await runOk(agUiPlan(app, [orderCase("c-hist-01", [{ user: "show me the licences" }, { user: "only expired" }])],
      "carried", true));
    const messages = list(app.calls[1]?.body, "messages");
    assertEqual(messages.map((m) => at(m, "role")), ["user", "assistant", "tool", "assistant", "user"]);
    const [assistant, result] = [messages[1], messages[2]];
    assertEqual(at(assistant, "id"), "a1");
    assertEqual(at(assistant, "toolCalls"), [{
      id: "c1", type: "function",
      function: { name: "list_licences", arguments: '{"team": "Cairo"}' },
    }]);
    assertEqual([at(result, "toolCallId"), at(result, "content")], ["c1", '{"n": 3}']);
    assertEqual(at(messages, 3, "id"), "b1");
    assertNotIn("toolCalls", messages[3]);
  });

  const assertStopsAtTurnTwo = async (broken: string, tools = "text-only"): Promise<JsonValue> => {
    const app = await stub(toolAgent(broken));
    await runOk(agUiPlan(app, [threeTurns()], tools, true));
    const verdict = fx.read("cases", "c-hist-03", "verdict.json");
    assertEqual(at(verdict, "verdict"), "unscored", dumps(verdict));
    assertEqual(at(verdict, "turns_sent"), 2);
    assertIsNone(at(verdict, "failed_turn"));
    assertIn("cannot be carried into turn 3", at(verdict, "stop_reason"));
    assertEqual(app.calls.length, 2); // turn 3 never sent
    return at(verdict, "stop_reason");
  };

  test("test_a_run_error_stops_the_conversation", async () => {
    assertIn("run error (overloaded)", await assertStopsAtTurnTwo("run_error"));
  });

  test("test_an_interrupt_with_no_text_stops_it", async () => {
    assertIn("approval interrupt with no text", await assertStopsAtTurnTwo("interrupt"));
  });

  test("test_a_pending_call_stops_it_under_carried", async () => {
    assertIn("'commit_edits' has no result", await assertStopsAtTurnTwo("pending", "carried"));
  });

  test("test_a_pending_call_is_carried_as_text_under_text_only", async () => {
    const app = await stub(toolAgent("pending"));
    await runOk(agUiPlan(app, [threeTurns()], "text-only", true));
    assertEqual(app.calls.length, 3);
  });

  test("test_a_fail_on_the_same_turn_outranks_the_stop", async () => {
    const app = await stub(toolAgent("run_error"));
    const c = threeTurns();
    put(dict(c, "input", "turns", 1), "expect", { http: { status: 201 } });
    await runOk(agUiPlan(app, [c], "text-only", true));
    const verdict = fx.read("cases", "c-hist-03", "verdict.json");
    assertEqual([at(verdict, "verdict"), at(verdict, "failed_turn")], ["fail", 2]);
  });
});

describe("TestCarriedJsonBody", () => {
  // tools: carried on a JSON body read through traces.tool_calls_path.
  const { fx, stub, historyPlan, runOk } = historyCase();

  test("test_calls_before_the_answer_each_with_its_result", async () => {
    const app = await stub((path) => {
      if (path === "/") return up();
      return [200, JSON_CT, pd({ message: "Found 3.", tool_calls: [{ id: "x1", name: "count", arguments: "{}", result: "3" }] })];
    });
    const plan = historyPlan(app, [threeTurns()], { preset: "openai", tools: "carried" });
    put(dict(plan, "adapter"), "traces", { source: "response" });
    await runOk(plan);
    const messages = list(app.calls[1]?.body, "messages");
    assertEqual(messages[1], {
      role: "assistant", content: "",
      tool_calls: [{ id: "x1", type: "function", function: { name: "count", arguments: "{}" } }],
    });
    assertEqual(messages[2], { role: "tool", tool_call_id: "x1", content: "3" });
    assertEqual(messages[3], { role: "assistant", content: "Found 3." });
  });

  test("test_no_string_at_the_answer_stops_it", async () => {
    const app = await stub((path) => {
      if (path === "/") return up();
      return [200, JSON_CT, pd({ message: null, tool_calls: [] })];
    });
    const c = threeTurns();
    put(c, "expect", { http: { status: 200 } });
    await runOk(historyPlan(app, [c]));
    const verdict = fx.read("cases", "c-hist-03", "verdict.json");
    assertEqual([at(verdict, "verdict"), at(verdict, "turns_sent")], ["unscored", 1]);
    assertIn("no finished text", at(verdict, "stop_reason"));
  });
});

describe("TestReviewFixes", () => {
  // PR #165's review: the cases its first suite did not hit.
  const { fx, stub, historyPlan, agUiPlan, runOk, turnAnswer } = historyCase();

  const jsonApp = (reply: unknown) => stub((path) => (path === "/" ? up() : [200, JSON_CT, pd(reply)]));

  const carriedJsonPlan = (app: { baseUrl: string }, c: Dict) => {
    const plan = historyPlan(app, [c], { preset: "openai", tools: "carried" });
    put(dict(plan, "adapter"), "traces", { source: "response" });
    return plan;
  };

  test("test_an_absent_tool_call_list_carries_the_text_alone", async () => {
    const app = await jsonApp({ message: "Noted: order #42." });
    const c = threeTurns();
    put(c, "expect", { http: { status: 200 } });
    await runOk(carriedJsonPlan(app, c));
    assertEqual(app.calls.length, 3);
    assertEqual(at(app.calls[1]?.body, "messages", 1), { role: "assistant", content: "Noted: order #42." });
  });

  test("test_an_integer_call_id_is_carried_as_a_string", async () => {
    const app = await jsonApp({ message: "Found 3.", tool_calls: [{ id: 1, name: "count", arguments: "{}", result: "3" }] });
    await runOk(carriedJsonPlan(app, threeTurns()));
    const messages = list(app.calls[1]?.body, "messages");
    assertEqual(at(messages, 1, "tool_calls", 0, "id"), "1");
    assertEqual(at(messages, 2, "tool_call_id"), "1");
  });

  test("test_a_late_text_for_an_early_parent_keeps_the_stream_order", async () => {
    const app = await stub((path) => {
      if (path === "/") return up();
      const first = S.toolCall("c1", "count", "{}", { result: "3" });
      put(first[0] as Dict, "parentMessageId", "m1");
      return [200, S.EVENT_STREAM, S.stream([
        S.STARTED, ...first, ...S.textMessage("m2", "Checking."),
        ...S.textMessage("m1", "Done."),
        ...S.toolCall("c2", "count", "{}", { result: "4" }), S.FINISHED,
      ])];
    });
    const c = threeTurns();
    put(c, "expect", { http: { status: 200 } });
    await runOk(agUiPlan(app, [c], "carried", true));
    assertEqual(app.calls.length, 3);
    const texts = list(app.calls[1]?.body, "messages")
      .filter((m) => at(m, "role") === "assistant" && at(m, "content"))
      .map((m) => at(m, "content") as string);
    assertEqual(texts.join("\n\n"), turnAnswer("c-hist-03", 1));
    assertEqual(texts, ["Checking.", "Done."]);
  });

  test("test_a_final_turn_with_no_text_is_scored_not_stopped", async () => {
    const app = await stub((path, body) => {
      if (path === "/") return up();
      const msgs = get(body as Dict, "messages");
      const turn = (isList(msgs) ? msgs : []).filter((m) => role(m) === "user").length;
      if (turn === 2) return [200, S.EVENT_STREAM, S.stream([S.STARTED, S.FINISHED])];
      return [200, S.EVENT_STREAM, S.stream([S.STARTED, ...S.textMessage("m1", "Noted #42."), S.FINISHED])];
    });
    await runOk(agUiPlan(app, [orderCase()]));
    const verdict = fx.read("cases", "c-hist-01", "verdict.json");
    // Scored by the answer layer as any final turn is, not stopped.
    assertEqual(at(verdict, "turns_sent"), 2);
    assertIsNone(at(verdict, "stop_reason"));
    assertEqual(at(verdict, "layers", "t2.answer", "verdict"), "unscored");
  });

  test("test_a_single_turn_retry_gets_fresh_ids", async () => {
    const app = await stub(strictAgUi({ failOnceAt: 1 }));
    const c = makeCase("c-0001", { expect: { answer: { must_contain: ["ok"] } } });
    await runOk(agUiPlan(app, [c]));
    const [first, retry] = two(app.calls.map((x) => x.body));
    assertNotEqual(at(first, "runId"), at(retry, "runId"));
    assertNotEqual(at(first, "messages", 0, "id"), at(retry, "messages", 0, "id"));
  });
});

describe("TestPhaseOneRequestId", () => {
  const { fx, stub, runOk } = historyCase();

  const jsonAppPlain = () => stub(() => [200, JSON_CT, pd({ message: "ok" })]);

  test("test_a_turn_mentioning_request_id_is_sent_as_written", async () => {
    const app = await jsonAppPlain();
    const plan = makePlan(fx.state, app.baseUrl, [makeCase("c-0001", {
      input: { messages: [{ role: "user", content: "what is a <request id>?" }] },
    })]);
    put(dict(plan, "adapter", "invocation"), "request_body", '{"prompt": "User: <user turn>"}');
    await runOk(plan);
    assertEqual(at(app.calls[0]?.body, "prompt"), "User: what is a <request id>?");
  });
});

describe("TestOtherModesReceiveTheArray", () => {
  const { fx, runOk } = historyCase();

  test("test_function_mode", async () => {
    writeFileSync(join(fx.tmp, "hist_entry.py"),
      "def handle(request):\n" +
      "    texts = [m['content'] for m in request['messages']]\n" +
      "    if 'arrive' in texts[-1] and any('#42' in t for t in " +
      "texts[:-1]):\n" +
      "        return 'Order #42 arrives Friday.'\n" +
      "    return 'Noted: order #42.' if '#42' in texts[-1] else '?'\n");
    const plan = makePlan(fx.state, "http://127.0.0.1:9", [orderCase()]);
    put(dict(plan, "adapter"), "app", { name: "fake", repo: fx.tmp });
    put(dict(plan, "adapter"), "invocation", {
      mode: "function", entrypoint: "hist_entry:handle",
      request_body: '{"messages": "<history>"}',
      conversation: { style: "none", history: { preset: "openai" } },
      timeout_s: 5, max_concurrency: 1,
    });
    await runOk(plan);
    assertEqual(at(fx.read("cases", "c-hist-01", "verdict.json"), "verdict"), "pass");
  });

  test("test_exec_mode", async () => {
    // The exec app was a Python script; exec mode is language-agnostic, so it is a Bun script here, started with the
    // plugin's flags. It reads one JSON request on stdin and prints one JSON object, as the Python's did.
    const script = join(fx.tmp, "hist_exec.ts");
    writeFileSync(script,
      "const request = JSON.parse(await Bun.stdin.text());\n" +
      "const texts: string[] = request.messages.map((m: { content: string }) => m.content);\n" +
      "const last = texts[texts.length - 1] ?? '';\n" +
      "const ok = last.includes('arrive') && texts.slice(0, -1).some((t) => t.includes('#42'));\n" +
      "const text = ok ? 'Order #42 arrives Friday.' : 'Noted: order #42.';\n" +
      "console.log(JSON.stringify({ text }));\n");
    const plan = makePlan(fx.state, "http://127.0.0.1:9", [orderCase()]);
    put(dict(plan, "adapter"), "invocation", {
      mode: "exec", auth: { type: "none" },
      exec: { argv: bunArgv(script), cwd: fx.tmp },
      request_body: '{"messages": "<history>"}',
      response_body: '{"text": "<answer>"}',
      conversation: { style: "none", history: { preset: "openai" } },
      timeout_s: 10, max_concurrency: 1,
    });
    await runOk(plan);
    assertEqual(at(fx.read("cases", "c-hist-01", "verdict.json"), "verdict"), "pass");
  });
});

describe("TestSingleTurnUnchanged", () => {
  // SS4: a single-turn case scores as it does without a history.
  const { fx, stub, historyPlan, runOk } = historyCase();

  test("test_the_same_verdict_with_and_without_a_history", async () => {
    const app = await stub(() => [200, JSON_CT, pd({ message: "ok" })]);
    const verdicts: Dict[] = [];
    for (const [n, history] of [true, false].entries()) {
      let plan = makePlan(fx.state, app.baseUrl, null, { run_id: `smoke-20260908T12000${n}Z` });
      if (history) {
        plan = historyPlan(app, list(plan, "cases"));
        put(plan, "run_id", "smoke-20260908T120000Z");
      }
      await runOk(plan);
      const verdict = dict(loads(readFileSync(join(fx.outDir(at(plan, "run_id") as string), "cases", "c-0001",
        "verdict.json"), "utf8")));
      pop(verdict, "latency_s");
      verdicts.push(verdict);
    }
    assertEqual(verdicts[0], verdicts[1]);
    assertEqual(at(verdicts[0], "verdict"), "pass");
  });
});

describe("TestHistoryPreflight", () => {
  // SS2's pre-flight: every refusal is exit 3 with nothing billed.
  const { fx } = historyCase();

  const assertRefused = async (fragment: string, plan: Dict) => {
    const [rc, payload, proc] = await fx.invoke(plan);
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertIn(fragment, at(payload, "error"));
    assertEqual(fx.app.calls, []);
  };

  const plan = (history: unknown = null, opts: { body?: string; style?: string; kw?: Record<string, unknown> } = {}) => {
    const p = makePlan(fx.state, fx.app.baseUrl);
    put(dict(p, "adapter", "invocation"), "request_body", opts.body ?? OPENAI_BODY);
    if (history !== null) withConversation(p, { style: opts.style ?? "none", history });
    for (const [k, v] of Object.entries(opts.kw ?? {})) put(dict(p, "adapter", "invocation"), k, v);
    return p;
  };

  test("test_history_outside_conversation", async () => {
    const p = plan();
    put(dict(p, "adapter", "invocation"), "history", { preset: "openai" });
    await assertRefused("belongs inside", p);
  });

  test("test_unknown_key_and_bad_values", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ preset: "openai", tool: "carried" }, "unknown key"],
      [{ preset: "anthropic" }, "preset must be one of"],
      [{ preset: "openai", tools: "all" }, "tools must be one of"],
    ];
    await subTests(([history]) => `history=${dumps(pd(history))}`, cases, async ([history, fragment]) => {
      await assertRefused(fragment, plan(history));
    });
  });

  test("test_preset_beside_a_template_or_neither", async () => {
    await assertRefused("preset is declared beside", plan({ preset: "openai", user: '{"role": "user", "c": "<text>"}' }));
    await assertRefused("needs a preset", plan({ tools: "text-only" }));
  });

  test("test_bad_templates", async () => {
    const good = '{"role": "assistant", "content": "<text>"}';
    const cases: [string, string][] = [
      ["[1]", "must be a JSON object"],
      ['{"role": ', "is not valid JSON"],
      ['{"role": "user"}', "no <text> placeholder"],
    ];
    await subTests(([user]) => `user=${user}`, cases, async ([user, fragment]) => {
      await assertRefused(fragment, plan({ user, assistant: good }));
    });
  });

  test("test_history_marker_placement", async () => {
    const cases: [string, string][] = [
      ['{"messages": []}', "no <history> placeholder"],
      ['{"a": "<history>", "b": "<history>"}', "2 times"],
      ['{"messages": "x <history>"}', "whole text"],
    ];
    await subTests(([body]) => `body=${body}`, cases, async ([body, fragment]) => {
      await assertRefused(fragment, plan({ preset: "openai" }, { body }));
    });
  });

  test("test_history_marker_without_a_history", async () => {
    await assertRefused("declares no invocation.conversation.history", plan(null, { body: OPENAI_BODY }));
    const p = plan(null, { body: '{"sessionId": "<uuid>", "m": "<history>"}' });
    withConversation(p, { style: "client-id" });
    await assertRefused("declares no invocation.conversation.history", p);
  });

  test("test_carried_needs_tool_templates_and_a_tool_source", async () => {
    const templates = {
      user: '{"role": "user", "content": "<text>"}',
      assistant: '{"role": "assistant", "content": "<text>"}',
      tools: "carried",
    };
    let p = plan(templates);
    put(dict(p, "adapter"), "traces", { source: "response" });
    await assertRefused("needs the tool_calls_at", p);
    // A JSON body with no tool-call source.
    await assertRefused("needs a tool source", plan({ preset: "openai", tools: "carried" }));
    // A data-path stream carries no tool calls.
    p = plan({ preset: "openai", tools: "carried" }, {
      kw: {
        response_format: "sse",
        sse: { protocol: "data-path", text_path: "choices.0.delta.content" },
        response_body: '{"text": "<answer>"}',
      },
    });
    await assertRefused("data-path stream carries no tool calls", p);
  });

  test("test_tool_templates_go_together", async () => {
    await assertRefused("go together", plan({
      user: '{"role": "user", "content": "<text>"}',
      assistant: '{"role": "assistant", "content": "<text>"}',
      tool_calls_at: "tool_calls",
    }));
  });

  test("test_an_env_ref_in_a_template", async () => {
    const p = plan({
      user: '{"role": "user", "content": "<text>", ' + '"k": "${EVAL_USER_ID}"}',
      assistant: '{"role": "assistant", "content": "<text>"}',
    });
    await assertRefused("holds a ${REF}", p);
  });
});
