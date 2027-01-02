// Server-sent event (SSE) answers, decoded into a JSON-shaped body: a 1:1 port of _sse.py; each function here names
// its Python twin. The result replaces the stream's text as the response body, so nothing downstream knows it was a
// stream. The two protocols and the decoded body are docs/runner-contract.md §4 item 2b.
//
// Usage is summed over every RUN_FINISHED and RUN_ERROR, never the last one's alone (#46). In AG-UI each run reports
// its own calls only (a subagent's run under parentRunId and a resumed run too), so the sum counts nothing twice.
// Text that came before a stream ended in an error or stopped short is `partial_text`, and `text` is null: `answer` is
// then `unscored`, since a dropped stream is not a wrong answer.
//
// Where the port differs in form, not in result:
//   - The stream's values are any JSON: a messageId or toolCallId is a dict key in Python, so the maps keyed by one
//     are PyDicts (1, 1.0 and True are one id; a list or dict id raises Python's "unhashable type" TypeError).
//   - Token counts are Python ints: a count past 2^53 is a bigint, and sums are exact (intAdd).
//   - A frame nested past the JSON depth limit is a bad frame, as one with an over-long integer is; Python's _loads
//     caught only ValueError, so it raised RecursionError out of decode() and ended the run (#306).
import {
  JSONDecodeError,
  type JsonValue,
  PyDict,
  type PyKey,
  PyRecursionError,
  PyTypeError,
  PyValueError,
  dumps,
  isBool,
  isDict,
  isInt,
  isList,
  isStr,
  loads,
  pyDict,
  pySorted,
  pyTypeName,
  tuple,
  truthy,
} from "./_pyjson.ts";
import { PyAttributeError, PyKeyError } from "./_pyexc.ts";
import { pyIntFromStr } from "./_pynum.ts";
import { isDigit, lower, pyRepr, pyStr, strip } from "./_pystr.ts";

type Dict = PyDict<JsonValue, PyKey>;
type Obj = PyDict<JsonValue>;
type Int = number | bigint;

export const PROTOCOLS = ["ag-ui", "data-path"] as const;
export const SSE_KEYS = ["protocol", "text_path", "done"] as const;

const TEXT = ["TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_CHUNK"];

// ---------------------------------------------------------------------------------------------------------------
// Python's operators where the value can be of any JSON type.

/** `d.get(key, dflt)` on a value known to be a dict. */
function dget(d: Dict | Obj | Map<unknown, unknown>, key: PyKey, dflt: JsonValue = null): JsonValue {
  const m = d as unknown as Map<PyKey, JsonValue>;
  return m.has(key) ? (m.get(key) as JsonValue) : dflt;
}

/** `v.get(key)`: an AttributeError on anything but a dict. */
function pyGet(v: unknown, key: string): JsonValue {
  if (isDict(v)) return dget(v, key);
  throw new PyAttributeError(`'${pyTypeName(v)}' object has no attribute 'get'`);
}

/** `sep.join(xs)`: a TypeError on an item that is not a str. */
function strJoin(sep: string, xs: readonly unknown[]): string {
  xs.forEach((x, i) => {
    if (typeof x !== "string") throw new PyTypeError(`sequence item ${i}: expected str instance, ${pyTypeName(x)} found`);
  });
  return xs.join(sep);
}

/** A bigint back to a number when it fits, as _pyjson's value model has it. */
function norm(x: bigint): Int {
  return x >= BigInt(Number.MIN_SAFE_INTEGER) && x <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(x) : x;
}

/** Python's int + int. */
function intAdd(a: Int, b: Int): Int {
  if (typeof a === "bigint" || typeof b === "bigint") return norm(BigInt(a) + BigInt(b));
  const s = a + b;
  return Number.isSafeInteger(s) ? s : norm(BigInt(a) + BigInt(b));
}

/** f"{n:016x}" for a non-negative int. */
function hex16(n: number): string {
  return n.toString(16).padStart(16, "0");
}

// ---------------------------------------------------------------------------------------------------------------

/** frames: the `data` payload of each event in an SSE body, in order. */
export function frames(text: string): string[] {
  const out: string[] = [];
  let data: string[] | null = null;
  for (const line of text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n")) {
    if (line === "") {
      if (data !== null) out.push(data.join("\n"));
      data = null;
      continue;
    }
    if (line.startsWith(":")) continue;
    const cut = line.indexOf(":");
    const field = cut < 0 ? line : line.slice(0, cut);
    let value = cut < 0 ? "" : line.slice(cut + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data = [...(data ?? []), value];
  }
  if (data !== null) {
    // A last event the server never terminated with a blank line. A browser drops it; it is kept here because the
    // run's verdict comes from the terminal EVENT (RUN_FINISHED / done), not from framing.
    out.push(data.join("\n"));
  }
  return out;
}

/** check_config: problems with an `invocation.sse` block, as strings; [] when sound. */
export function checkConfig(sse: unknown, quote: (protocol: unknown) => string = pyRepr): string[] {
  if (!isDict(sse)) return ["invocation.sse must be a mapping with a `protocol`"];
  const block = sse as Dict;
  const problems: string[] = [];
  const known = new PyDict<null, PyKey>(SSE_KEYS.map((k) => [k, null] as const));
  const unknown = pySorted([...block.keys()].filter((k) => !known.has(k)));
  if (unknown.length > 0) problems.push("unknown key(s) in invocation.sse: " + strJoin(", ", unknown));
  const protocol = dget(block, "protocol");
  if (!(typeof protocol === "string" && (PROTOCOLS as readonly string[]).includes(protocol))) {
    problems.push(`invocation.sse.protocol must be one of ${PROTOCOLS.join("|")} (got: ${quote(protocol)})`);
  }
  if (protocol === "data-path") {
    const path = dget(block, "text_path");
    if (!(isStr(path) && strip(path))) {
      problems.push(
        "invocation.sse.protocol: data-path needs text_path, the dotted path of the text delta in each frame",
      );
    }
    const done = dget(block, "done");
    if (done !== null && !isStr(done)) problems.push("invocation.sse.done must be a string");
  } else if (protocol === "ag-ui") {
    const extra = ["text_path", "done"].filter((k) => block.has(k));
    if (extra.length > 0) {
      problems.push(`invocation.sse: ${extra.join(", ")} belong(s) to protocol data-path, not ag-ui`);
    }
  }
  return problems;
}

/** decode: the stream as a body: {text, tool_calls?, error, finished, ...}. */
export function decode(text: string, sse: Dict): Obj {
  const payloads = frames(text);
  if (dget(sse, "protocol") === "ag-ui") return agUi(payloads);
  if (!sse.has("text_path")) throw new PyKeyError(pyRepr("text_path"));
  return dataPath(payloads, sse.get("text_path") as JsonValue, dget(sse, "done"));
}

/** _loads: a frame's JSON, or None when it is not JSON, or is JSON evalup cannot hold (_reply.ts). A lone surrogate
 * stays: the next delta may hold its other half. sendHttp replaces what is left once the deltas are joined. */
function loadsFrame(payload: string): JsonValue | undefined {
  try {
    return loads(payload);
  } catch (e) {
    if (e instanceof JSONDecodeError || e instanceof PyValueError || e instanceof PyRecursionError) return undefined;
    throw e;
  }
}

/** _at: the value at a dotted path, or None. */
function at(node: JsonValue, path: JsonValue): JsonValue {
  if (!isStr(path)) throw new PyAttributeError(`'${pyTypeName(path)}' object has no attribute 'split'`);
  for (const key of path.split(".")) {
    if (isDict(node) && (node as Dict).has(key)) {
      node = (node as Dict).get(key) as JsonValue;
    } else if (isList(node) && isDigit(key) && pyIntFromStr(key) < node.length) {
      node = node[Number(pyIntFromStr(key))] as JsonValue;
    } else {
      return null;
    }
  }
  return node;
}

function dataPath(payloads: string[], textPath: JsonValue, done: JsonValue): Obj {
  const parts: string[] = [];
  let bad = 0;
  let finished = done === null;
  for (const payload of payloads) {
    if (done !== null && strip(payload) === done) {
      finished = true;
      break;
    }
    const frame = loadsFrame(payload);
    if (frame === undefined || frame === null) {
      bad += 1;
      continue;
    }
    const delta = at(frame, textPath);
    if (isStr(delta)) parts.push(delta);
  }
  const joined = parts.join("");
  // No sentinel declared: EOF is the only end there is, so the stream is finished when it closed -- the same rule a
  // JSON body gets.
  return pyDict<JsonValue>({
    text: finished && parts.length > 0 ? joined : null,
    partial_text: finished ? null : joined,
    error: null,
    finished,
    sse: pyDict<JsonValue>({ protocol: "data-path", frames: payloads.length, bad_frames: bad }),
  });
}

interface Call {
  id: JsonValue;
  name: JsonValue;
  arguments: string[];
  result: JsonValue;
}

function agUi(payloads: string[]): Obj {
  const messages = new PyDict<string[], PyKey>();
  const order: JsonValue[] = [];
  const calls = new PyDict<Call, PyKey>();
  const callOrder: JsonValue[] = [];
  let error: Obj | null = null;
  let finished = false;
  let interrupted = false;
  const runUsage: Obj[] = [];
  const types = new PyDict<JsonValue>();
  let bad = 0;
  let lastMessage: JsonValue = null;
  let lastCall: JsonValue = null;
  // Stream order, for a client-sent history (docs/client-history.md SS3.3): each text message where it first
  // appeared, each tool call where it started (with its parentMessageId), each tool result where it arrived.
  // Additive: `text` and `tool_calls` are built as before.
  const items: Obj[] = [];
  const seenItems = new PyDict<null, PyKey>();
  // The messages declared as the user's own, open now (#310): an app that echoes the question into its stream has not
  // answered with it. Per message and not per id: an id used again by a START or after an END is a new message, and
  // one with no role is the assistant's, the protocol's default. Only `user` is left out; any other role is said by the
  // app. No text of a message left out reaches `text`, `partial_text` or `items`; `sse.user_messages` counts them.
  const userOpen = new PyDict<null, PyKey>();
  let userMessages = 0;
  /** Whether this event's message is the user's, by the role the event declares or, with none, the one it has. */
  // An id that is a list or an object is no key, and no message is tracked under one: the event is read as it was.
  const isKey = (mid: JsonValue): boolean => !isList(mid) && !isDict(mid);
  const isUsers = (event: Dict, mid: JsonValue): boolean => {
    if (!isKey(mid)) return false;
    const role = dget(event, "role");
    const was = userOpen.has(mid as PyKey);
    if (!isStr(role)) return was;
    const now = lower(strip(role)) === "user";
    if (now && !was) {
      userOpen.set(mid as PyKey, null);
      userMessages += 1;
    } else if (!now) userOpen.delete(mid as PyKey);
    return now;
  };

  const item = (kind: string, key: JsonValue, extra: [string, JsonValue][] = []): void => {
    const k = tuple(kind, key);
    if (!seenItems.has(k)) {
      seenItems.set(k, null);
      items.push(new PyDict<JsonValue>([["type", kind], ["id", key], ...extra]));
    }
  };
  for (const payload of payloads) {
    const parsed = loadsFrame(payload);
    if (parsed === undefined || !isDict(parsed) || !isStr(dget(parsed, "type"))) {
      bad += 1;
      continue;
    }
    const event = parsed as Dict;
    const kind = event.get("type") as string;
    types.set(kind, intAdd(dget(types, kind, 0) as Int, 1));
    if (kind === "TEXT_MESSAGE_START") {
      lastMessage = dget(event, "messageId");
      if (isKey(lastMessage)) userOpen.delete(lastMessage as PyKey);
      if (isUsers(event, lastMessage)) continue;
      if (!messages.has(lastMessage as PyKey)) {
        messages.set(lastMessage as PyKey, []);
        order.push(lastMessage);
      }
      item("text", lastMessage);
    } else if (TEXT.includes(kind)) {
      // A CHUNK may omit its messageId: it continues the last message.
      const mid = dget(event, "messageId", lastMessage);
      if (isUsers(event, mid)) {
        lastMessage = mid;
        continue;
      }
      if (!messages.has(mid as PyKey)) {
        messages.set(mid as PyKey, []);
        order.push(mid);
      }
      item("text", mid);
      lastMessage = mid;
      const delta = dget(event, "delta");
      if (isStr(delta)) (messages.get(mid as PyKey) as string[]).push(delta);
    } else if (kind === "TEXT_MESSAGE_END") {
      const mid = dget(event, "messageId", lastMessage);
      if (isKey(mid)) userOpen.delete(mid as PyKey);
    } else if (kind === "TOOL_CALL_START" || kind === "TOOL_CALL_CHUNK") {
      const cid = dget(event, "toolCallId", lastCall);
      if (!calls.has(cid as PyKey)) {
        calls.set(cid as PyKey, { id: cid, name: null, arguments: [], result: null });
        callOrder.push(cid);
        const parent = dget(event, "parentMessageId");
        item("tool_call", cid, [["parent_message_id", isStr(parent) ? parent : null]]);
      }
      lastCall = cid;
      const call = calls.get(cid as PyKey) as Call;
      const name = dget(event, "toolCallName");
      if (isStr(name)) call.name = name;
      const delta = dget(event, "delta");
      if (kind === "TOOL_CALL_CHUNK" && isStr(delta)) call.arguments.push(delta);
    } else if (kind === "TOOL_CALL_ARGS") {
      const call = calls.get(dget(event, "toolCallId") as PyKey);
      const delta = dget(event, "delta");
      if (call !== undefined && isStr(delta)) call.arguments.push(delta);
    } else if (kind === "TOOL_CALL_RESULT") {
      const call = calls.get(dget(event, "toolCallId") as PyKey);
      const content = dget(event, "content");
      if (call !== undefined) {
        call.result = isStr(content) ? content : dumps(content, { ensureAscii: false });
        const mid = dget(event, "messageId");
        item("tool_result", call.id, [["message_id", isStr(mid) ? mid : null]]);
      }
    } else if (kind === "RUN_FINISHED") {
      finished = true;
      const outcome = dget(event, "outcome");
      interrupted = isDict(outcome) && dget(outcome, "type") === "interrupt";
      addUsage(runUsage, event);
    } else if (kind === "RUN_ERROR") {
      error = pyDict<JsonValue>({ message: dget(event, "message"), code: dget(event, "code") });
      addUsage(runUsage, event);
    }
  }
  const pieces = order.map((mid) => (messages.get(mid as PyKey) as string[]).join(""));
  const joined = pieces.filter((piece) => piece).join("\n\n");
  const complete = finished && error === null;
  for (const entry of items) {
    if (entry.get("type") === "text") {
      entry.set("text", (messages.get(entry.get("id") as PyKey) as string[]).join(""));
    }
  }
  const toolCalls: Obj[] = [];
  for (const cid of callOrder) {
    const call = calls.get(cid as PyKey) as Call;
    toolCalls.push(
      new PyDict<JsonValue>([
        ["id", call.id],
        ["name", call.name],
        ["arguments", call.arguments.join("")],
        ["result", call.result],
      ]),
    );
  }
  return pyDict<JsonValue>({
    text: complete && pieces.length > 0 ? joined : null,
    partial_text: complete ? null : joined,
    tool_calls: toolCalls as JsonValue[],
    items: items as JsonValue[],
    error,
    finished,
    interrupted,
    usage: sumUsage(runUsage),
    run_usage: runUsage as JsonValue[],
    sse: pyDict<JsonValue>({ protocol: "ag-ui", frames: payloads.length, bad_frames: bad, types,
      ...(userMessages > 0 ? { user_messages: userMessages } : {}) }),
  });
}

// AG-UI TokenUsage field -> body key. In the protocol's accounting the two cache counts are PARTS of inputTokens,
// never additions to it, so they are carried beside input_tokens and never added into it.
const USAGE_FIELDS: readonly (readonly [string, string])[] = [
  ["inputTokens", "input_tokens"],
  ["outputTokens", "output_tokens"],
];
const CACHE_FIELDS: readonly (readonly [string, string])[] = [
  ["cachedInputTokens", "cached_input_tokens"],
  ["cacheWriteInputTokens", "cache_write_input_tokens"],
];

/** _usage: AG-UI usage is a list (one entry per model); summed, or None. */
function usageOf(entries: JsonValue): Obj | null {
  if (!isList(entries)) return null;
  const total = pyDict<JsonValue>({ input_tokens: 0, output_tokens: 0 });
  let seen = false;
  for (const entry of entries) {
    if (!isDict(entry)) continue;
    for (const field of [...USAGE_FIELDS, ...CACHE_FIELDS]) {
      const [src, dst] = field;
      const value = dget(entry, src);
      if (isInt(value)) {
        total.set(dst, intAdd(dget(total, dst, 0) as Int, value));
        seen = seen || USAGE_FIELDS.includes(field);
      }
    }
  }
  return seen ? total : null;
}

/** _add_usage: append a terminal event's usage, when it reported any, to the list. */
function addUsage(runUsage: Obj[], event: Dict): void {
  const usage = usageOf(dget(event, "usage"));
  if (usage !== null) runUsage.push(usage);
}

/** _sum_usage: the response's usage: every terminal event's, summed; None if none. */
function sumUsage(runUsage: Obj[]): Obj | null {
  if (runUsage.length === 0) return null;
  const total = new PyDict<JsonValue>();
  for (const usage of runUsage) {
    for (const [key, value] of usage.entries()) {
      total.set(key, intAdd(dget(total, key, 0) as Int, value as Int));
    }
  }
  return total;
}

/** tool_calls_to_otlp: OTLP/JSON gen_ai spans for a response's tool calls. */
export function toolCallsToOtlp(
  calls: readonly unknown[],
  traceId: JsonValue,
  usage: unknown = null,
): Obj {
  const root = hex16(1);

  const attrs = (values: [string, unknown][]): JsonValue[] => {
    const out: JsonValue[] = [];
    for (const [key, value] of values) {
      if (value === null) continue;
      // isinstance(value, int): a bool is an int to Python.
      const kind = isInt(value) || isBool(value) ? "intValue" : "stringValue";
      out.push(
        pyDict<JsonValue>({
          key,
          value: new PyDict<JsonValue>([[kind, kind === "intValue" ? (value as JsonValue) : pyStr(value)]]),
        }),
      );
    }
    return out;
  };

  const spans: JsonValue[] = [
    pyDict<JsonValue>({
      traceId,
      spanId: root,
      name: "invoke_agent",
      attributes: attrs([
        ["gen_ai.operation.name", "invoke_agent"],
      ]),
    }),
  ];
  const usages = isList(usage) ? usage : [usage];
  let index = 0;
  for (const callUsage of usages.filter((u) => isDict(u) && truthy(u))) {
    // Chat span ids sit far above the tool spans' (index + 16), so any number of either stays unique.
    const u = callUsage as Dict;
    spans.push(
      pyDict<JsonValue>({
        traceId,
        spanId: hex16(2 ** 32 + index),
        parentSpanId: root,
        name: "chat",
        attributes: attrs([
          ["gen_ai.operation.name", "chat"],
          ["gen_ai.usage.input_tokens", dget(u, "input_tokens")],
          ["gen_ai.usage.output_tokens", dget(u, "output_tokens")],
          ["gen_ai.usage.cache_read.input_tokens", dget(u, "cached_input_tokens")],
          ["gen_ai.usage.cache_creation.input_tokens", dget(u, "cache_write_input_tokens")],
        ]),
      }),
    );
    index += 1;
  }
  index = 0;
  for (const call of calls) {
    let args = pyGet(call, "arguments");
    if (args !== null && !isStr(args)) args = dumps(args, { ensureAscii: false });
    spans.push(
      pyDict<JsonValue>({
        traceId,
        spanId: hex16(index + 16),
        parentSpanId: root,
        name: `execute_tool ${pyStr(pyGet(call, "name"))}`,
        attributes: attrs([
          ["gen_ai.operation.name", "execute_tool"],
          ["gen_ai.tool.name", pyGet(call, "name")],
          ["gen_ai.tool.call.id", pyGet(call, "id")],
          ["gen_ai.tool.call.arguments", args],
          ["gen_ai.tool.call.result", pyGet(call, "result")],
        ]),
      }),
    );
    index += 1;
  }
  return pyDict<JsonValue>({
    resourceSpans: [
      pyDict<JsonValue>({
        resource: pyDict<JsonValue>({ attributes: [] }),
        scopeSpans: [pyDict<JsonValue>({ scope: pyDict<JsonValue>({ name: "evalup.response" }), spans })],
      }),
    ],
  });
}
