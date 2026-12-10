// tests/test_sse.py's in-process tests, on scripts/_sse.ts: TestFrames, TestAgUi, TestDataPath, TestConfig and
// TestSpans, same names and count. TestSpans starts normalize_trace as a subprocess, as the Python does; here that is
// normalize_trace.ts through scriptArgv. The rest of the file (the SSERunnerCase classes) starts run_cases and stays
// Python until run_cases is ported.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as sse from "../scripts/_sse.ts";
import { scriptArgv } from "../scripts/_common.ts";
import { type JsonValue, PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { rstrip } from "../scripts/_pystr.ts";
import { SCRIPTS } from "./twins.ts";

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
  function normalize(doc: JsonValue): Obj {
    const tmp = mkdtempSync(join(tmpdir(), "sse-"));
    try {
      const path = join(tmp, "trace.json");
      writeFileSync(path, dumps(doc));
      const proc = Bun.spawnSync([...scriptArgv(join(SCRIPTS, "normalize_trace.ts")), path, "--trace-id", TRACE], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      const out = loads(proc.stdout.toString()) as Obj;
      expect(out.get("status")).toBe("ok");
      return out;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  test("test_normalize_trace_reads_the_spans_in_response_order", () => {
    const calls = py([
      { id: "c1", name: "b_tool", arguments: '{"k": 1}', result: "r" },
      { id: "c2", name: "a_tool", arguments: { k: 2 }, result: null },
    ]) as JsonValue[];
    const doc = sse.toolCallsToOtlp(calls, TRACE, py({ input_tokens: 5, output_tokens: 2 }));
    const out = normalize(doc);
    const trajectory = out.get("trajectory") as Obj;
    const tools = trajectory.get("tool_calls") as Obj[];
    expect(tools.map((t) => t.get("name"))).toEqual(["b_tool", "a_tool"]);
    expect(d(tools.map((t) => t.get("args")))).toBe(d(py([{ k: 1 }, { k: 2 }])));
    expect(d(trajectory.get("usage"))).toBe(d(py({ input_tokens: 5, output_tokens: 2 })));
    // No invented timing: every duration is unknown.
    expect((tools[0] as Obj).get("duration_ms")).toBeNull();
  });

  test("test_one_llm_call_per_run_usage_entry", () => {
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
    const out = normalize(doc).get("trajectory") as Obj;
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

  test("test_a_zero_argument_call_has_empty_args", () => {
    // #47: a call with no arguments sends no TOOL_CALL_ARGS, so its argument string is empty. That is "no
    // arguments" ({}), not an unparseable one; malformed JSON still is.
    const body = agentRun([toolCall("c1", "no_args_tool"), toolCall("c2", "blank_tool", ["  "]), toolCall("c3", "bad_tool", ['{"k":'])]);
    const calls = sse.decode(body, AG_UI).get("tool_calls") as Obj[];
    expect(calls.map((c) => c.get("arguments"))).toEqual(["", "  ", '{"k":']);
    const out = normalize(sse.toolCallsToOtlp(calls, TRACE));
    expect(d(((out.get("trajectory") as Obj).get("tool_calls") as Obj[]).map((t) => t.get("args")))).toBe(
      d(py([{}, {}, { _unparsed: true }])),
    );
  });
});
