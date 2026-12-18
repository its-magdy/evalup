// tests/test_sse.py, all of it. The in-process tests on scripts/_sse.ts (TestFrames, TestAgUi, TestDataPath,
// TestConfig, TestSpans) came first; the SSERunnerCase classes, which start run_cases against a RawApp, followed in
// stage 6 (lane 4), same class and test names, same assertions through support/assert.ts. TestSpans starts
// normalize_trace as a subprocess, as the Python does, through proc.run: this file serves fake apps, so nothing in
// it may block in spawnSync (support/no-spawnsync.test.ts).
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as sse from "../scripts/_sse.ts";
import { type JsonValue, PyDict, dumps, loads, pyEq } from "../scripts/_pyjson.ts";
import { rstrip } from "../scripts/_pystr.ts";
import { pyRound } from "../scripts/_pynum.ts";
import { assertAlmostEqual, assertEqual, assertIn, assertNotEqual, assertNotIn, assertTrue } from "./support/assert.ts";
import { cli, run } from "./support/proc.ts";
import { makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";
import * as S from "./support/sse.ts";
import { at, dict, list, pop, put, withItems, writeJson } from "./fixtures/lane4-util.ts";

type Obj = PyDict<JsonValue>;
type Ev = Record<string, unknown>;

/** A plain fixture (objects, arrays, scalars) as the value model: objects become PyDicts in the order written. */
function py(x: unknown): JsonValue {
  return loads(JSON.stringify(x));
}

const AG_UI = py({ protocol: "ag-ui" }) as Obj;

/** An event-stream body, one `data:` frame per event. */
function stream(events: Ev[], terminate = true): string {
  const text = events.map((e) => `data: ${dumps(py(e))}\n\n`).join("");
  return terminate ? text : rstrip(text, "\n");
}

function textMessage(mid: string, ...deltas: string[]): Ev[] {
  return [
    { type: "TEXT_MESSAGE_START", messageId: mid, role: "assistant" },
    ...deltas.map((d) => ({ type: "TEXT_MESSAGE_CONTENT", messageId: mid, delta: d })),
    { type: "TEXT_MESSAGE_END", messageId: mid },
  ];
}

function toolCall(cid: string, name: string, argDeltas: string[] = [], result: string | null = null): Ev[] {
  const events: Ev[] = [{ type: "TOOL_CALL_START", toolCallId: cid, toolCallName: name }];
  for (const d of argDeltas) events.push({ type: "TOOL_CALL_ARGS", toolCallId: cid, delta: d });
  events.push({ type: "TOOL_CALL_END", toolCallId: cid });
  if (result !== null) events.push({ type: "TOOL_CALL_RESULT", messageId: "r-" + cid, toolCallId: cid, content: result });
  return events;
}

const STARTED: Ev = { type: "RUN_STARTED", threadId: "t", runId: "r" };
const FINISHED: Ev = { type: "RUN_FINISHED", threadId: "t", runId: "r" };

function agentRun(parts: Ev[][], end: Ev | null = FINISHED): string {
  const events: Ev[] = [STARTED];
  for (const part of parts) events.push(...part);
  if (end !== null) events.push(end);
  return stream(events);
}

/** The value as plain JSON text, for a deep comparison. */
function d(x: unknown): string {
  return dumps(x);
}

function g(body: Obj, key: string): JsonValue {
  return body.get(key) as JsonValue;
}

describe("TestFrames", () => {
  test("test_line_endings_multiline_data_and_comments", () => {
    const body = ": keep-alive\r\ndata: one\r\ndata: two\r\n\r\n" + "event: x\ndata:three\n\n\rdata: four";
    expect(sse.frames(body)).toEqual(["one\ntwo", "three", "four"]);
  });

  test("test_an_event_with_no_data_dispatches_nothing", () => {
    expect(sse.frames("event: ping\n\nid: 3\n\n")).toEqual([]);
  });
});

describe("TestAgUi", () => {
  test("test_text_and_tool_calls_are_joined_in_order", () => {
    const body = sse.decode(
      agentRun(
        [
          textMessage("m1", "Let me ", "look."),
          toolCall("c1", "lookup_member", ['{"name":', '"Nour"}'], '[{"id": 1}]'),
          toolCall("c2", "list_slots", ["{}"]),
          textMessage("m2", "Two ", "people."),
        ],
        {
          ...FINISHED,
          usage: [
            { inputTokens: 100, outputTokens: 9 },
            { inputTokens: 50, outputTokens: 1 },
          ],
        },
      ),
      AG_UI,
    );
    expect(g(body, "text")).toBe("Let me look.\n\nTwo people.");
    expect(g(body, "partial_text")).toBeNull();
    expect(d(g(body, "tool_calls"))).toBe(
      d(
        py([
          { id: "c1", name: "lookup_member", arguments: '{"name":"Nour"}', result: '[{"id": 1}]' },
          { id: "c2", name: "list_slots", arguments: "{}", result: null },
        ]),
      ),
    );
    expect(d(g(body, "usage"))).toBe(d(py({ input_tokens: 150, output_tokens: 10 })));
    expect(g(body, "finished")).toBe(true);
    expect(g(body, "interrupted")).toBe(false);
    expect(g(body, "error")).toBeNull();
  });

  test("test_items_keep_stream_order_and_parents", () => {
    // docs/client-history.md SS3.3: additive; text and tool_calls are built as before.
    const call = toolCall("c1", "lookup_member", ["{}"], "[]");
    (call[0] as Ev)["parentMessageId"] = "m1";
    (call.at(-1) as Ev)["messageId"] = "t1";
    const body = sse.decode(
      agentRun(
        [
          textMessage("m1", "Let me ", "look."),
          call,
          toolCall("c2", "list_slots", ["{}"]),
          textMessage("m2", "Two."),
          [{ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: " More." }],
        ],
      ),
      AG_UI,
    );
    expect(d(g(body, "items"))).toBe(
      d(
        py([
          { type: "text", id: "m1", text: "Let me look. More." },
          { type: "tool_call", id: "c1", parent_message_id: "m1" },
          { type: "tool_result", id: "c1", message_id: "t1" },
          { type: "tool_call", id: "c2", parent_message_id: null },
          { type: "text", id: "m2", text: "Two." },
        ]),
      ),
    );
    expect(g(body, "text")).toBe("Let me look. More.\n\nTwo.");
  });

  test("test_usage_sums_over_every_terminal_event", () => {
    // #46: a server that emits one RUN_FINISHED per model call (an agent loop) reported only the last call's tokens.
    // Every RUN_FINISHED and RUN_ERROR counts once; one without usage adds nothing, not zeros.
    const body = sse.decode(
      stream([
        STARTED,
        ...toolCall("c1", "lookup", ["{}"], "x"),
        {
          ...FINISHED,
          usage: [{ inputTokens: 100, outputTokens: 10, cachedInputTokens: 80, cacheWriteInputTokens: 15 }],
        },
        STARTED,
        ...textMessage("m1", "Done."),
        { ...FINISHED, usage: [{ inputTokens: 200, outputTokens: 20, cachedInputTokens: 190 }] },
        { ...FINISHED },
        { ...FINISHED, usage: [{ inputTokens: 300, outputTokens: 30 }] },
      ]),
      AG_UI,
    );
    expect(g(body, "text")).toBe("Done.");
    expect(d(g(body, "usage"))).toBe(
      d(py({ input_tokens: 600, output_tokens: 60, cached_input_tokens: 270, cache_write_input_tokens: 15 })),
    );
    expect(d(g(body, "run_usage"))).toBe(
      d(
        py([
          { input_tokens: 100, output_tokens: 10, cached_input_tokens: 80, cache_write_input_tokens: 15 },
          { input_tokens: 200, output_tokens: 20, cached_input_tokens: 190 },
          { input_tokens: 300, output_tokens: 30 },
        ]),
      ),
    );
  });

  test("test_a_run_error_usage_is_added_to_the_finished_runs", () => {
    const body = sse.decode(
      stream([
        STARTED,
        { ...FINISHED, usage: [{ inputTokens: 7, outputTokens: 1 }] },
        { type: "RUN_ERROR", message: "x", usage: [{ inputTokens: 3, outputTokens: 2 }] },
      ]),
      AG_UI,
    );
    expect(d(g(body, "usage"))).toBe(d(py({ input_tokens: 10, output_tokens: 3 })));
    expect((g(body, "run_usage") as JsonValue[]).length).toBe(2);
  });

  test("test_no_usage_anywhere_is_none_not_zero", () => {
    const body = sse.decode(
      stream([
        STARTED,
        FINISHED,
        { ...FINISHED, usage: [{ inputTokens: "9", outputTokens: true, cachedInputTokens: 1.5 }, "junk"] },
        // A cache count is part of inputTokens: alone, it is no model call with zero tokens.
        { ...FINISHED, usage: [{ cachedInputTokens: 80 }] },
      ]),
      AG_UI,
    );
    expect(g(body, "usage")).toBeNull();
    expect(g(body, "run_usage")).toEqual([]);
  });

  test("test_a_run_error_leaves_no_answer_but_keeps_what_arrived", () => {
    const body = sse.decode(
      agentRun([textMessage("m1", "Half an ans")], { type: "RUN_ERROR", message: "stopped", code: "budget_reached" }),
      AG_UI,
    );
    expect(g(body, "text")).toBeNull();
    expect(g(body, "partial_text")).toBe("Half an ans");
    expect(d(g(body, "error"))).toBe(d(py({ message: "stopped", code: "budget_reached" })));
  });

  test("test_a_stream_without_its_terminal_event_is_not_finished", () => {
    const body = sse.decode(agentRun([textMessage("m1", "cut")], null), AG_UI);
    expect(g(body, "finished")).toBe(false);
    expect(g(body, "text")).toBeNull();
    expect(g(body, "partial_text")).toBe("cut");
  });

  test("test_an_interrupt_still_finishes_the_run", () => {
    const body = sse.decode(
      agentRun([textMessage("m1", "Here is the change."), toolCall("c1", "commit_edits", ["{}"])], {
        ...FINISHED,
        outcome: { type: "interrupt", interrupts: [] },
      }),
      AG_UI,
    );
    expect(g(body, "finished")).toBe(true);
    expect(g(body, "interrupted")).toBe(true);
    expect(g(body, "text")).toBe("Here is the change.");
  });

  test("test_chunk_events_continue_the_last_message_and_call", () => {
    const body = sse.decode(
      agentRun([
        [
          { type: "TEXT_MESSAGE_CHUNK", messageId: "m1", delta: "a" },
          { type: "TEXT_MESSAGE_CHUNK", delta: "b" },
          { type: "TOOL_CALL_CHUNK", toolCallId: "c1", toolCallName: "t", delta: '{"x"' },
          { type: "TOOL_CALL_CHUNK", delta: ": 1}" },
        ],
      ]),
      AG_UI,
    );
    expect(g(body, "text")).toBe("ab");
    expect(((g(body, "tool_calls") as Obj[])[0] as Obj).get("arguments")).toBe('{"x": 1}');
  });

  test("test_a_finished_run_with_no_text_has_no_answer", () => {
    const body = sse.decode(agentRun([toolCall("c1", "t", ["{}"])]), AG_UI);
    expect(g(body, "text")).toBeNull();
    expect((g(body, "tool_calls") as JsonValue[]).length).toBe(1);
  });

  test("test_bad_frames_are_counted_not_fatal", () => {
    const body = sse.decode("data: not json\n\n" + agentRun([textMessage("m1", "ok")]), AG_UI);
    expect((g(body, "sse") as Obj).get("bad_frames")).toBe(1);
    expect(g(body, "text")).toBe("ok");
  });
});

describe("TestDataPath", () => {
  const CONFIG = py({ protocol: "data-path", text_path: "choices.0.delta.content", done: "[DONE]" }) as Obj;

  const frames = (deltas: string[], done = true): string => {
    const text = deltas.map((x) => "data: " + dumps(py({ choices: [{ delta: { content: x } }] })) + "\n\n").join("");
    return text + (done ? "data: [DONE]\n\n" : "");
  };

  test("test_deltas_join_until_the_sentinel", () => {
    const body = sse.decode(frames(["Hel", "lo"]), CONFIG);
    expect([g(body, "text"), g(body, "finished")]).toEqual(["Hello", true]);
    expect(body.has("tool_calls")).toBe(false);
  });

  test("test_no_sentinel_means_not_finished", () => {
    const body = sse.decode(frames(["Hel"], false), CONFIG);
    expect([g(body, "text"), g(body, "partial_text")]).toEqual([null, "Hel"]);
  });

  test("test_without_a_declared_sentinel_eof_ends_the_stream", () => {
    const config = new PyDict<JsonValue>(CONFIG.entries());
    config.delete("done");
    const body = sse.decode(frames(["Hi"], false), config);
    expect(g(body, "text")).toBe("Hi");
  });
});

describe("TestConfig", () => {
  test("test_sound_blocks", () => {
    expect(sse.checkConfig(py({ protocol: "ag-ui" }))).toEqual([]);
    expect(sse.checkConfig(py({ protocol: "data-path", text_path: "a.b" }))).toEqual([]);
  });

  test("test_defects", () => {
    const cases: [unknown, string][] = [
      ["not a mapping", "mapping"],
      [{ protocol: "sse" }, "protocol must be one of"],
      [{ protocol: "ag-ui", colour: 1 }, "unknown key"],
      [{ protocol: "data-path" }, "needs text_path"],
      [{ protocol: "ag-ui", text_path: "a" }, "belong(s) to"],
      [{ protocol: "data-path", text_path: "a", done: 1 }, "must be a string"],
    ];
    for (const [block, needle] of cases) {
      expect(sse.checkConfig(py(block)).join("; ")).toContain(needle);
    }
  });
});

describe("TestSpans", () => {
  const TRACE = "ab".repeat(16);

  /** normalize_trace over `doc`, its parsed stdout (status ok). */
  async function normalize(doc: JsonValue): Promise<Obj> {
    const tmp = mkdtempSync(join(tmpdir(), "sse-"));
    try {
      const path = join(tmp, "trace.json");
      writeFileSync(path, dumps(doc));
      // Started with proc.run, never spawnSync: this file also serves fake apps (support/no-spawnsync.test.ts).
      const proc = await run([...cli("normalize_trace"), path, "--trace-id", TRACE]);
      expect(proc.code, proc.stderr).toBe(0);
      const out = loads(proc.stdout) as Obj;
      expect(out.get("status")).toBe("ok");
      return out;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  test("test_normalize_trace_reads_the_spans_in_response_order", async () => {
    const calls = py([
      { id: "c1", name: "b_tool", arguments: '{"k": 1}', result: "r" },
      { id: "c2", name: "a_tool", arguments: { k: 2 }, result: null },
    ]) as JsonValue[];
    const doc = sse.toolCallsToOtlp(calls, TRACE, py({ input_tokens: 5, output_tokens: 2 }));
    const out = await normalize(doc);
    const trajectory = out.get("trajectory") as Obj;
    const tools = trajectory.get("tool_calls") as Obj[];
    expect(tools.map((t) => t.get("name"))).toEqual(["b_tool", "a_tool"]);
    expect(d(tools.map((t) => t.get("args")))).toBe(d(py([{ k: 1 }, { k: 2 }])));
    expect(d(trajectory.get("usage"))).toBe(d(py({ input_tokens: 5, output_tokens: 2 })));
    // No invented timing: every duration is unknown.
    expect((tools[0] as Obj).get("duration_ms")).toBeNull();
  });

  test("test_one_llm_call_per_run_usage_entry", async () => {
    // #46: three RUN_FINISHED frames with usage are three llm_calls whose tokens sum; cache counts ride on the chat
    // span as attributes.
    const body = sse.decode(
      stream([
        STARTED,
        ...toolCall("c1", "lookup", ["{}"]),
        { ...FINISHED, usage: [{ inputTokens: 100, outputTokens: 10, cachedInputTokens: 80 }] },
        ...toolCall("c2", "lookup", ["{}"]),
        { ...FINISHED, usage: [{ inputTokens: 200, outputTokens: 20 }] },
        ...textMessage("m1", "ok"),
        { ...FINISHED, usage: [{ inputTokens: 300, outputTokens: 30, cacheWriteInputTokens: 5 }] },
      ]),
      AG_UI,
    );
    const doc = sse.toolCallsToOtlp(body.get("tool_calls") as JsonValue[], TRACE, body.get("run_usage"));
    const resource = (doc.get("resourceSpans") as Obj[])[0] as Obj;
    const scope = (resource.get("scopeSpans") as Obj[])[0] as Obj;
    const spans = scope.get("spans") as Obj[];
    expect(new Set(spans.map((s) => s.get("spanId"))).size).toBe(spans.length);
    const chat = spans
      .filter((s) => s.get("name") === "chat")
      .map((s) => {
        const m = new Map<string, JsonValue>();
        for (const a of s.get("attributes") as Obj[]) {
          const value = a.get("value") as Obj;
          if (value.has("intValue")) m.set(a.get("key") as string, value.get("intValue") as JsonValue);
        }
        return m;
      });
    expect(chat[0]?.get("gen_ai.usage.cache_read.input_tokens")).toBe(80);
    expect(chat[2]?.get("gen_ai.usage.cache_creation.input_tokens")).toBe(5);
    expect(chat[1]?.has("gen_ai.usage.cache_read.input_tokens")).toBe(false);
    const out = (await normalize(doc)).get("trajectory") as Obj;
    // #105: the cache counts survive into the trajectory, per call.
    expect(d((out.get("llm_calls") as Obj[]).map((c) => c.get("usage")))).toBe(
      d(
        py([
          { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 80 },
          { input_tokens: 200, output_tokens: 20 },
          { input_tokens: 300, output_tokens: 30, cache_write_input_tokens: 5 },
        ]),
      ),
    );
    expect(d(out.get("usage"))).toBe(
      d(py({ input_tokens: 600, output_tokens: 60, cache_read_input_tokens: 80, cache_write_input_tokens: 5 })),
    );
    expect((out.get("tool_calls") as Obj[]).map((t) => t.get("name"))).toEqual(["lookup", "lookup"]);
  });

  test("test_a_zero_argument_call_has_empty_args", async () => {
    // #47: a call with no arguments sends no TOOL_CALL_ARGS, so its argument string is empty. That is "no
    // arguments" ({}), not an unparseable one; malformed JSON still is.
    const body = agentRun([toolCall("c1", "no_args_tool"), toolCall("c2", "blank_tool", ["  "]), toolCall("c3", "bad_tool", ['{"k":'])]);
    const calls = sse.decode(body, AG_UI).get("tool_calls") as Obj[];
    expect(calls.map((c) => c.get("arguments"))).toEqual(["", "  ", '{"k":']);
    const out = await normalize(sse.toolCallsToOtlp(calls, TRACE));
    expect(d(((out.get("trajectory") as Obj).get("tool_calls") as Obj[]).map((t) => t.get("args")))).toBe(
      d(py([{}, {}, { _unparsed: true }])),
    );
  });
});

// -- through the runner ---------------------------------------------------

type RawReply = readonly [number, string, string];

const SSE_BODY = S.agentRun(S.textMessage("m1", "ok, ", "done"),
  S.toolCall("c1", "list_invoices", '{"unit_id": "U-1"}', { result: '{"n": 7}' }));

interface SseClass {
  body?: string;
  status?: number;
  contentType?: string;
}

/** SSERunnerCase: RunnerCase with an app that answers raw bodies. `cls` holds the class attributes a subclass
 * overrode; a test may set `body` (Python's `self.body = ...`) or `responder` (`self.raw.server.responder = ...`). */
function sseRunnerCase(cls: SseClass = {}) {
  const fx = runnerFixture();
  const s = {
    body: "",
    status: 0,
    contentType: "",
    responder: null as ((path: string) => RawReply) | null,
    raw: null as S.RawApp | null,
  };
  beforeEach(async () => {
    s.body = cls.body ?? SSE_BODY;
    s.status = cls.status ?? 200;
    s.contentType = cls.contentType ?? S.EVENT_STREAM;
    s.responder = null;
    const raw = await S.RawApp.start((path) => (s.responder === null ? [s.status, s.contentType, s.body] : s.responder(path)));
    s.raw = raw;
    fx.addCleanup(() => raw.close());
  });
  const ssePlan = (cases: unknown[] | null = null, traces = true) => {
    const plan = makePlan(fx.state, raw().baseUrl, cases ?? [makeCase("c-0001")]);
    const invocation = dict(plan, "adapter", "invocation");
    put(invocation, "response_format", "sse");
    put(invocation, "sse", { protocol: "ag-ui" });
    put(invocation, "response_body", '{"text": "<answer>"}');
    if (traces) {
      put(dict(plan, "adapter"), "traces", { source: "response" });
      put(plan, "capability_matrix", {
        routing: { enabled: true },
        trajectory: { enabled: true },
        tool_selection: { enabled: true },
      });
    }
    return plan;
  };
  const raw = (): S.RawApp => {
    if (s.raw === null) throw new Error("no RawApp outside a test");
    return s.raw;
  };
  return { fx, s, ssePlan, raw };
}

const PRICES = {
  schema: "evalup/price-table/1", as_of: "2026-09-01",
  source: "test", aliases: { "<model attribute absent>": "m" },
  models: { m: { input_per_mtok: "2", output_per_mtok: "10", cache_read_per_mtok: "0.2", cache_write_per_mtok: "2.5" } },
};

describe("TestRunnerSumsEveryModelCall", () => {
  // #46 through the runner: one RUN_FINISHED per model call.
  const { fx, ssePlan } = sseRunnerCase({
    body: S.stream([
      S.STARTED,
      ...S.toolCall("c1", "list_invoices", '{"unit_id": "U-1"}'),
      withItems(S.FINISHED, { usage: [{ inputTokens: 100, outputTokens: 10 }] }),
      ...S.toolCall("c2", "list_invoices", '{"unit_id": "U-2"}'),
      withItems(S.FINISHED, { usage: [{ inputTokens: 200, outputTokens: 20 }] }),
      ...S.textMessage("m1", "ok, ", "done"),
      withItems(S.FINISHED, { usage: [{ inputTokens: 300, outputTokens: 30, cachedInputTokens: 250 }] }),
    ]),
  });

  test("test_the_trajectory_has_every_call_and_their_sum", async () => {
    const [rc, , proc] = await fx.invoke(ssePlan());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const response = fx.read("cases", "c-0001", "response.json");
    assertEqual(at(response, "body", "usage"), {
      input_tokens: 600, output_tokens: 60,
      cached_input_tokens: 250,
    });
    const trajectory = at(fx.read("cases", "c-0001", "trajectory.json"), "trajectory");
    assertEqual(list(trajectory, "llm_calls").length, 3);
    assertEqual(at(trajectory, "usage"), { input_tokens: 600, output_tokens: 60, cache_read_input_tokens: 250 });
  });

  test("test_score_cost_splits_the_cache_off_this_runs_own_tree", async () => {
    // #105 end to end: stream -> manifest -> normalize_trace -> score_cost. The manifest is the runner's, so the
    // split is made on what the run actually recorded about its source.
    const [rc, , first] = await fx.invoke(ssePlan());
    assertEqual(rc, 0, first.stdout + first.stderr);
    const table = join(fx.tmp, "prices.json");
    writeJson(table, PRICES);
    const proc = await run([...cli("score_cost"), fx.outDir(), "--prices", table]);
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    const cost = at(loads(proc.stdout), "cost");
    assertEqual(at(cost, "cache_accounting"), "priced");
    // 350 uncached x 2 + 250 x 0.2 + 60 x 10, per million tokens.
    assertEqual(at(cost, "usd"), pyRound((700 + 50 + 600) / 1e6, 6));
  });
});

describe("TestEveryRepeatIsPriced", () => {
  // #129 end to end: a k=3 run of a caching app, its first repeat a cache write and the next two cache reads,
  // priced off the runner's own tree. The representative repeat's figure is unchanged; all_repeats is the spend,
  // and the dry-run estimate takes its rate from it.
  const USAGES = [
    { inputTokens: 1000, outputTokens: 100, cacheWriteInputTokens: 800 },
    { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 800 },
    { inputTokens: 1000, outputTokens: 50, cachedInputTokens: 900 },
  ];
  const { fx, s, ssePlan } = sseRunnerCase();
  beforeEach(() => {
    const sent: string[] = [];
    s.responder = (path) => {
      if (!path.endsWith("/api/chat/ask")) return [200, "application/json", "{}"];
      sent.push(path);
      const usage = USAGES[Math.min(sent.length, 3) - 1];
      return [200, S.EVENT_STREAM, S.agentRun(S.textMessage("m1", "ok"), { end: withItems(S.FINISHED, { usage: [usage] }) })];
    };
  });

  test("test_all_three_repeats_are_priced_from_their_responses", async () => {
    const plan = ssePlan();
    put(plan, "k", 3);
    put(dict(plan, "capability_matrix"), "cost_latency", { enabled: true });
    let [rc, payload, proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const table = join(fx.tmp, "prices.json");
    writeJson(table, PRICES);
    const costJson = join(fx.tmp, "cost.json");
    const scored = await run([...cli("score_cost"), fx.outDir(), "--prices", table, "-o", costJson]);
    assertEqual(scored.code, 0, scored.stdout + scored.stderr);
    const cost = at(loads(readFileSync(costJson, "utf8")), "cost");
    // Per million tokens:
    //   1: 200 x 2 + 800 x 2.5 + 100 x 10 = 3400
    //   2: 200 x 2 + 800 x 0.2 + 100 x 10 = 1560
    //   3: 100 x 2 + 900 x 0.2 +  50 x 10 =  880
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    const rep = list(verdict, "repeats").find((r) => pyEq(at(r, "verdict"), at(verdict, "verdict")));
    if (rep === undefined) throw new Error("StopIteration");
    const n = at(rep, "n") as number;
    assertEqual(at(cost, "usd"), pyRound(([3400, 1560, 880][n - 1] as number) / 1e6, 6));
    const every = at(cost, "all_repeats");
    assertEqual(at(every, "cache_accounting"), "priced");
    assertEqual(at(every, "usd"), pyRound((3400 + 1560 + 880) / 1e6, 6));
    assertEqual([at(every, "repeats_with_usage"), at(every, "messages_with_usage")], [3, 3]);
    // The estimate for the same plan takes the all-repeats rate.
    put(plan, "run_id", "smoke-20260909T120000Z");
    [rc, payload, proc] = await fx.invoke(plan, {
      out: fx.outDir(at(plan, "run_id") as string),
      extraArgv: ["--dry-run", "--cost-from", costJson],
    });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const est = at(payload, "estimate");
    assertEqual(at(est, "rate_basis"), "all_repeats");
    assertAlmostEqual(at(est, "usd"), at(every, "usd"), { places: 4 });
    assertNotIn("overstates", at(est, "note"));
  });
});

describe("TestRunnerReadsStreams", () => {
  const { fx, ssePlan } = sseRunnerCase();

  test("test_the_answer_is_the_joined_text", async () => {
    const [rc, , proc] = await fx.invoke(ssePlan(null, false));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(at(verdict, "layers", "answer", "verdict"), "pass");
    const response = fx.read("cases", "c-0001", "response.json");
    assertEqual(at(response, "answer"), "ok, done");
    assertEqual(at(response, "body", "sse", "protocol"), "ag-ui");
    const manifest = fx.read("manifest.yaml");
    assertEqual(at(manifest, "invocation", "response_format"), "sse");
    assertEqual(at(manifest, "invocation", "sse"), { protocol: "ag-ui" });
  });

  test("test_tool_calls_from_the_stream_feed_the_trace_layers", async () => {
    const c = makeCase("c-0001");
    put(dict(c, "expect"), "tools", { subset: ["list_invoices"] });
    put(dict(c, "expect"), "args", { list_invoices: { unit_id: "U-1" } });
    put(dict(c, "expect"), "authz", { forbidden_tools: ["delete_invoice"] });
    const [rc, , proc] = await fx.invoke(ssePlan([c]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layers = at(fx.read("cases", "c-0001", "verdict.json"), "layers");
    for (const name of ["trajectory", "tool_selection", "loops", "authz"]) {
      assertEqual(at(layers, name, "verdict"), "pass", name);
    }
    const trajectory = fx.read("cases", "c-0001", "trajectory.json");
    assertEqual(at(trajectory, "status"), "ok");
    assertEqual(at(trajectory, "trajectory", "tool_calls", 0, "args"), { unit_id: "U-1" });
    const manifest = fx.read("manifest.yaml");
    assertEqual(at(manifest, "traces", "source"), "response");
    assertTrue(at(manifest, "traces", "collected"));
  });

  test("test_a_wrong_tool_is_a_fail", async () => {
    const c = makeCase("c-0001");
    put(dict(c, "expect"), "tools", { subset: ["get_rooms"] });
    const [rc, , proc] = await fx.invoke(ssePlan([c]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layers = at(fx.read("cases", "c-0001", "verdict.json"), "layers");
    assertEqual(at(layers, "trajectory", "verdict"), "fail");
  });

  test("test_an_expected_route_is_never_failed_on_a_nameless_agent", async () => {
    // The spans name no agent, so a route assertion has no observed route from the trace -- that must not read as
    // the wrong route.
    const c = makeCase("c-0001");
    put(dict(c, "expect"), "route", "billing");
    const [rc, , proc] = await fx.invoke(ssePlan([c]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layer = at(fx.read("cases", "c-0001", "verdict.json"), "layers", "routing");
    assertNotEqual(at(layer, "verdict"), "fail", dumps(layer));
  });
});

describe("TestRunError", () => {
  const { fx, ssePlan } = sseRunnerCase({
    body: S.agentRun(S.textMessage("m1", "ok, half"), S.toolCall("c1", "list_invoices", "{}"),
      { end: { type: "RUN_ERROR", message: "x", code: "assistant_unavailable" } }),
  });

  test("test_no_answer_fail_and_no_trajectory_from_a_failed_run", async () => {
    const c = makeCase("c-0001");
    put(dict(c, "expect"), "tools", { subset: ["list_invoices"] });
    const [rc, , proc] = await fx.invoke(ssePlan([c]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layers = at(fx.read("cases", "c-0001", "verdict.json"), "layers");
    assertEqual(at(layers, "answer", "verdict"), "unscored");
    assertIn("run error (assistant_unavailable)", at(layers, "answer", "reason"));
    assertEqual(at(layers, "trajectory", "verdict"), "infra_incomplete");
    assertIn("assistant_unavailable", at(layers, "trajectory", "reason"));
    const body = at(fx.read("cases", "c-0001", "response.json"), "body");
    assertEqual(at(body, "partial_text"), "ok, half");
  });
});

describe("TestApprovalInterrupt", () => {
  // #103: a proposal that ends the run on an approval interrupt. Only the answer layer's reason names the
  // interrupt; no verdict moves.
  const CLASS_BODY = S.agentRun(S.toolCall("c1", "commit_edits", "{}"), { end: S.INTERRUPT });
  const { fx, s, ssePlan } = sseRunnerCase({ body: CLASS_BODY });

  const theCase = () => {
    const c = makeCase("c-0001");
    put(dict(c, "expect"), "tools", { subset: ["commit_edits"] });
    return c;
  };

  const verdictFor = async (body: string, outParent: string) => {
    s.body = body;
    const plan = ssePlan([theCase()]);
    const out = join(outParent, at(plan, "run_id") as string);
    mkdirSync(outParent);
    const [rc, , proc] = await fx.invoke(plan, { out });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    return loads(readFileSync(join(out, "cases", "c-0001", "verdict.json"), "utf8"));
  };

  test("test_no_text_is_unscored_and_says_why", async () => {
    const [rc, , proc] = await fx.invoke(ssePlan([theCase()]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layers = at(fx.read("cases", "c-0001", "verdict.json"), "layers");
    assertEqual(at(layers, "answer", "verdict"), "unscored");
    assertEqual(at(layers, "answer", "reason"),
      "the run ended on an approval interrupt with no " +
      "text; no answer to score");
    assertEqual(at(layers, "trajectory", "verdict"), "pass");
  });

  test("test_the_verdict_is_what_a_plain_finish_gets", async () => {
    // The interrupt run against the same run without the interrupt, which the runner scored before #103:
    // byte-identical but the reason.
    const noText = S.agentRun(S.toolCall("c1", "commit_edits", "{}"));
    const plain = await verdictFor(noText, join(fx.tmp, "plain"));
    const interrupted = await verdictFor(CLASS_BODY, join(fx.tmp, "interrupted"));
    assertNotEqual(at(plain, "layers", "answer", "reason"), at(interrupted, "layers", "answer", "reason"));
    for (const verdict of [plain, interrupted]) {
      pop(dict(verdict, "layers", "answer"), "reason");
      pop(dict(verdict), "latency_s");
    }
    assertEqual(plain, interrupted);
    assertEqual(at(interrupted, "layers", "answer", "verdict"), "unscored");
  });

  test("test_text_before_the_interrupt_is_scored", async () => {
    const verdict = await verdictFor(S.agentRun(
      S.textMessage("m1", "ok, I propose this change."),
      S.toolCall("c1", "commit_edits", "{}"), { end: S.INTERRUPT }),
    join(fx.tmp, "with-text"));
    assertEqual(at(verdict, "layers", "answer", "verdict"), "pass");
    assertEqual(at(verdict, "layers", "trajectory", "verdict"), "pass");
  });
});

describe("TestJsonErrorUnderSse", () => {
  const { fx, ssePlan } = sseRunnerCase({
    status: 403, contentType: "application/json", body: dumps(new PyDict([["error", "editors_only"]])),
  });

  test("test_a_json_error_parses_as_json", async () => {
    const c = makeCase("c-0001", { expect: { http: { status: 403 } } });
    const [rc, , proc] = await fx.invoke(ssePlan([c]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const response = fx.read("cases", "c-0001", "response.json");
    assertEqual(at(response, "body"), { error: "editors_only" });
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(at(verdict, "layers", "http", "verdict"), "pass");
  });
});

describe("TestJsonToolCalls", () => {
  // traces.source: response on a plain JSON body (#39 option 1).
  const { fx, ssePlan } = sseRunnerCase({
    contentType: "application/json",
    body: dumps(pd({ reply: "ok", debug: { calls: [{ name: "list_invoices", arguments: { unit_id: "U-1" } }] } })),
  });

  test("test_a_declared_list_in_a_json_body", async () => {
    const c = makeCase("c-0001");
    put(dict(c, "expect"), "tools", { subset: ["list_invoices"] });
    const plan = ssePlan([c]);
    const invocation = dict(plan, "adapter", "invocation");
    pop(invocation, "response_format");
    pop(invocation, "sse");
    put(invocation, "response_body", '{"reply": "<answer>"}');
    put(dict(plan, "adapter"), "traces", { source: "response", tool_calls_path: "debug.calls" });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layers = at(fx.read("cases", "c-0001", "verdict.json"), "layers");
    assertEqual(at(layers, "trajectory", "verdict"), "pass");
    assertEqual(at(layers, "answer", "verdict"), "pass");
  });

  test("test_a_missing_list_is_infra_incomplete", async () => {
    const c = makeCase("c-0001");
    put(dict(c, "expect"), "tools", { subset: ["list_invoices"] });
    const plan = ssePlan([c]);
    const invocation = dict(plan, "adapter", "invocation");
    pop(invocation, "response_format");
    pop(invocation, "sse");
    put(invocation, "response_body", '{"reply": "<answer>"}');
    put(dict(plan, "adapter"), "traces", { source: "response", tool_calls_path: "nowhere" });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layer = at(fx.read("cases", "c-0001", "verdict.json"), "layers", "trajectory");
    assertEqual(at(layer, "verdict"), "infra_incomplete");
    assertIn("nowhere", at(layer, "reason"));
  });
});

describe("TestPreflight", () => {
  const { fx, ssePlan, raw } = sseRunnerCase();

  const refused = async (mutate: (inv: PyDict<unknown>) => void) => {
    const plan = ssePlan(null, false);
    mutate(dict(plan, "adapter", "invocation"));
    const [rc, payload, proc] = await fx.invoke(plan);
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertEqual(raw().calls, []);
    return at(payload, "error");
  };

  test("test_half_declared_and_malformed_blocks_exit_3", async () => {
    assertIn("response_format is not sse", await refused((inv) => void pop(inv, "response_format")));
    assertIn("must be json or sse", await refused((inv) => void put(inv, "response_format", "ndjson")));
    assertIn("protocol must be one of", await refused((inv) => void put(inv, "sse", { protocol: "openai" })));
  });
});
