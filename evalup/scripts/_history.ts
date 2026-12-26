// Client-sent history: the messages a real client would hold. A 1:1 port of _history.py (docs/ts-port-handoff.md,
// stage 1).
//
// Shared module, not a CLI. run_cases uses it when the adapter declares `invocation.conversation.history`
// (docs/client-history.md): an app whose CLIENT sends the whole conversation in every request. The runner keeps,
// per conversation attempt, the list a client would hold -- each user turn it sent, followed by the app's own reply
// to it, rebuilt from that reply's response -- and renders it into the request body at `<history>`.
//
// Nobody writes an assistant line: an assistant entry is the text the runner scored for that turn, byte for byte.
// A reply that cannot be rebuilt is never patched up; replyEntries() returns the reason instead.
//
// Each entry is rendered once, when it is built, in ONE pass over its template: text put in is never scanned for
// placeholders, so a reply containing `<uuid>` goes out as written.
//
// Python's (value, problems) and (entries, why) pairs are TypeScript arrays. repeated_ids reads the ids of one
// entry in key-path order; Python reads them from a set, whose order between two different ids first seen in the
// same entry follows the string hash (PYTHONHASHSEED), so only that order can differ.
import { randomUUID } from "node:crypto";

import {
  JSONDecodeError,
  type JsonValue,
  PyDict,
  type PyKey,
  PyTuple,
  PyTypeError,
  dumps,
  get,
  isDict,
  isInt,
  items,
  keys,
  loads,
  pyDict,
  pyEq,
  pySorted,
  pyTypeName,
  truthy,
} from "./_pyjson.ts";
import { compile, escape as reEscape, type Match } from "./_pyre.ts";
import { pyRepr, pyStr, strip } from "./_pystr.ts";

type Dict = PyDict<unknown, PyKey>;

export const HISTORY_MARKER = "<history>";
export const REQUEST_ID_MARKER = "<request id>";

export const KEYS = ["preset", "tools", "user", "assistant", "tool_calls_at", "tool_call", "tool_result"] as const;
export const TEMPLATE_KEYS = ["user", "assistant", "tool_call", "tool_result"] as const;
export const TOOL_KEYS = ["tool_calls_at", "tool_call", "tool_result"] as const;
export const TOOLS_MODES = ["text-only", "carried"] as const;
export const [TEXT_ONLY, CARRIED] = TOOLS_MODES;

export const ENTRY_MARKERS = ["<text>", "<message id>", "<call id>", "<tool name>", "<arguments>", "<result>"] as const;
const ENTRY_RE = compile(ENTRY_MARKERS.map((m) => reEscape(m)).join("|"));
const ENV_REF_RE = compile(String.raw`\$\{[A-Za-z_][A-Za-z0-9_]*\}`);

const TOOL_CALL =
  '{"id": "<call id>", "type": "function", "function": ' + '{"name": "<tool name>", "arguments": "<arguments>"}}';
// SS2's table. The manifest records the expanded form, so a run says what shape it sent whichever way the adapter
// spelled it.
export const PRESETS: PyDict<PyDict<string>> = pyDict({
  "ag-ui": pyDict({
    user: '{"id": "<message id>", "role": "user", "content": "<text>"}',
    assistant: '{"id": "<message id>", "role": "assistant", ' + '"content": "<text>"}',
    tool_calls_at: "toolCalls",
    tool_call: TOOL_CALL,
    tool_result: '{"id": "<message id>", "role": "tool", ' + '"toolCallId": "<call id>", "content": "<result>"}',
  }),
  openai: pyDict({
    user: '{"role": "user", "content": "<text>"}',
    assistant: '{"role": "assistant", "content": "<text>"}',
    tool_calls_at: "tool_calls",
    tool_call: TOOL_CALL,
    tool_result: '{"role": "tool", "tool_call_id": "<call id>", ' + '"content": "<result>"}',
  }),
});

/** _strings: every string in a parsed value, depth first. */
function strings(node: unknown): string[] {
  const out: string[] = [];
  const walk = (n: unknown): void => {
    if (isDict(n)) for (const value of (n as Dict).values()) walk(value);
    else if (Array.isArray(n)) for (const value of n as unknown[]) walk(value);
    else if (typeof n === "string") out.push(n);
  };
  walk(node);
  return out;
}

/** _mentions. */
function mentions(node: unknown, marker: string): boolean {
  return strings(node).some((s) => s.includes(marker));
}

/** marker_problems: `<history>` in the request body: exactly once, as a string value's whole text, and only beside
 * a declared `history` (SS2). */
export function markerProblems(bodyTemplate: unknown, declared: unknown): string[] {
  const all = strings(bodyTemplate);
  const whole = all.filter((s) => s === HISTORY_MARKER).length;
  const inside = all.filter((s) => s.includes(HISTORY_MARKER) && s !== HISTORY_MARKER).length;
  const where = "adapter.invocation.request_body";
  if (!truthy(declared)) {
    if (whole || inside) {
      return [
        `${where} carries ${HISTORY_MARKER} but the adapter ` +
          "declares no invocation.conversation.history, so there " +
          "is no history to put there",
      ];
    }
    return [];
  }
  const problems: string[] = [];
  if (inside) {
    problems.push(
      `${where}: ${HISTORY_MARKER} must be a string value's ` +
        'whole text ("messages": "<history>"), never ' +
        "inside a longer string: the array is a typed value",
    );
  }
  if (whole > 1) {
    problems.push(`${where} carries ${HISTORY_MARKER} ${whole} times; ` + "the array goes in exactly one place");
  }
  if (!whole && !inside) {
    problems.push(
      `${where} has no ${HISTORY_MARKER} placeholder, so ` +
        "the history conversation.history declares would " +
        "never be sent",
    );
  }
  return problems;
}

/** _template: one message template, parsed, or null with a problem recorded. */
function template(block: Dict, key: string, where: string, problems: string[]): Dict | null {
  const raw = get(block, key);
  if (typeof raw !== "string" || !strip(raw)) {
    problems.push(`${where}.${key} must be a JSON object template, as a ` + "string");
    return null;
  }
  let value: JsonValue;
  try {
    value = loads(raw);
  } catch (exc) {
    if (!(exc instanceof JSONDecodeError)) throw exc;
    problems.push(`${where}.${key} is not valid JSON: ${exc.message}`);
    return null;
  }
  if (!isDict(value)) {
    problems.push(`${where}.${key} must be a JSON object, got ` + `${pyTypeName(value)}`);
    return null;
  }
  return value;
}

/** `x in seq` for a tuple of strings: Python's ==. */
function inTuple(seq: readonly string[], x: unknown): boolean {
  return seq.some((s) => pyEq(s, x));
}

/** check_config: [config, problems] for `invocation.conversation.history`. config is null when there are
 * problems. */
export function checkConfig(block: unknown, rawBlock: unknown, sse: unknown, jsonToolSource: unknown): [Dict | null, string[]] {
  const where = "adapter.invocation.conversation.history";
  if (!isDict(block)) {
    return [null, [`${where} must be a mapping (preset: ag-ui | openai, ` + "or the user/assistant templates)"]];
  }
  const b = block as Dict;
  const problems: string[] = [];
  const unknown = pySorted(keys(b).filter((k) => !inTuple(KEYS, k)));
  if (unknown.length > 0) problems.push(`unknown key(s) in ${where}: ${joinStr(", ", unknown)}`);
  const tools = b.has("tools") ? b.get("tools") : TEXT_ONLY;
  if (!inTuple(TOOLS_MODES, tools)) {
    problems.push(`${where}.tools must be one of ` + `${TOOLS_MODES.join("|")}, got ${pyRepr(isDict(rawBlock) ? get(rawBlock as Dict, "tools", tools) : tools)}`);
  }
  if (strings(rawBlock).some((s) => ENV_REF_RE.search(s))) {
    problems.push(
      `${where} holds a \${REF}: the history carries case ` +
        "and app text only, and a resolved value would be " +
        "recorded in every request.json",
    );
  }
  const preset = get(b, "preset");
  const given = [...TEMPLATE_KEYS, "tool_calls_at"].filter((k) => b.has(k));
  if (preset !== null && given.length > 0) {
    problems.push(`${where}: preset is declared beside template(s) ` + `${given.join(", ")}; declare one or the other`);
    return [null, problems];
  }
  let source: Dict;
  if (preset !== null) {
    // `preset not in PRESETS`: an unhashable preset raises TypeError, as in Python.
    if (!PRESETS.has(preset as string)) {
      problems.push(`${where}.preset must be one of ` + `${keys(PRESETS).join("|")}, got ${pyRepr(isDict(rawBlock) ? get(rawBlock as Dict, "preset", preset) : preset)}`);
      return [null, problems];
    }
    source = PRESETS.get(preset as string) as unknown as Dict;
  } else if (given.length === 0) {
    problems.push(`${where} needs a preset (ag-ui | openai) or the ` + "user and assistant templates");
    return [null, problems];
  } else {
    source = b;
  }
  const config: Dict = pyDict<unknown>({ preset, tools });
  for (const key of ["user", "assistant"]) {
    const value = template(source, key, where, problems);
    if (value !== null && !mentions(value, "<text>")) {
      problems.push(`${where}.${key} has no <text> placeholder, so ` + "the message would carry no text");
    }
    config.set(key, value);
  }
  const haveTools = TOOL_KEYS.every((k) => source.has(k));
  if (haveTools) {
    const at = get(source, "tool_calls_at");
    if (typeof at !== "string" || !strip(at)) {
      problems.push(`${where}.tool_calls_at must name the key on an ` + "assistant entry that holds its calls");
    }
    config.set("tool_calls_at", at);
    config.set("tool_call", template(source, "tool_call", where, problems));
    config.set("tool_result", template(source, "tool_result", where, problems));
  } else if (preset === null && TOOL_KEYS.some((k) => source.has(k))) {
    problems.push(
      `${where}: tool_calls_at, tool_call and tool_result ` +
        `go together (got ${TOOL_KEYS.filter((k) => source.has(k)).join(", ")})`,
    );
  }
  if (pyEq(tools, CARRIED)) {
    if (!haveTools) {
      problems.push(
        `${where}.tools: carried needs the tool_calls_at, ` +
          "tool_call and tool_result templates (a preset " +
          "supplies them)",
      );
    }
    const protocol = get((truthy(sse) ? sse : new PyDict()) as Dict, "protocol");
    if (pyEq(protocol, "data-path")) {
      problems.push(
        `${where}.tools: carried needs a tool source, ` +
          "and a data-path stream carries no tool calls; " +
          "it is text-only only",
      );
    } else if (protocol === null && !truthy(jsonToolSource)) {
      problems.push(
        `${where}.tools: carried needs a tool source: an ` +
          "ag-ui stream, or a JSON body read through " +
          "traces.tool_calls_path (traces.source: " +
          "response)",
      );
    }
  }
  return [problems.length > 0 ? null : config, problems];
}

/** manifest_view: the expanded form the manifest records. */
export function manifestView(config: Dict): Dict {
  const out: Dict = new PyDict();
  for (const [key, value] of items(config)) if (key !== "turn_beside") out.set(key, value);
  return out;
}

/** render: one pass over a message template. A string that IS a placeholder becomes the typed value; one that
 * CONTAINS placeholders gets each replaced once, left to right, so inserted text is never scanned. */
export function render(node: unknown, values: Dict): unknown {
  if (isDict(node)) {
    const out: Dict = new PyDict();
    for (const [key, value] of items(node as Dict)) out.set(key, render(value, values));
    return out;
  }
  if (Array.isArray(node)) return (node as unknown[]).map((value) => render(value, values));
  if (typeof node !== "string") return node;
  if (values.has(node)) return values.get(node);

  const put = (match: Match): string => {
    const text = match.group();
    if (!values.has(text)) return text;
    const value = values.get(text);
    if (value === null) return "";
    return typeof value === "string" ? value : dumps(value, { ensureAscii: false });
  };
  return ENTRY_RE.sub(put, node);
}

/** _id. */
function idOf(value: unknown): string {
  return typeof value === "string" && value ? value : randomUUID();
}

/** user_entry: turn n's user entry, with a fresh <message id> (SS3.1 step 1). */
export function userEntry(config: Dict, text: string): unknown {
  return render(
    get(config, "user"),
    pyDict<unknown>([
      ["<text>", text],
      ["<message id>", randomUUID()],
    ]),
  );
}

/** history_value: what `<history>` holds for this request: the earlier entries, plus the current user entry unless
 * the body carries <user turn> beside it. */
export function historyValue(config: Dict, history: Iterable<unknown>, entry: unknown): unknown[] {
  return truthy(get(config, "turn_beside")) ? [...history] : [...history, entry];
}

/** _assistant. */
function assistant(config: Dict, text: string, messageId: unknown, calls: Dict[]): unknown {
  const entry = render(
    get(config, "assistant"),
    pyDict<unknown>([
      ["<text>", text],
      ["<message id>", idOf(messageId)],
    ]),
  );
  if (calls.length > 0) {
    (entry as Dict).set(
      get(config, "tool_calls_at") as PyKey,
      calls.map((call) =>
        render(
          get(config, "tool_call"),
          pyDict<unknown>([
            ["<call id>", get(call, "id")],
            ["<tool name>", get(call, "name")],
            ["<arguments>", get(call, "arguments")],
          ]),
        ),
      ),
    );
  }
  return entry;
}

/** _results. */
function results(config: Dict, calls: Dict[], messageIds: Dict): unknown[] {
  return calls.map((call) =>
    render(
      get(config, "tool_result"),
      pyDict<unknown>([
        ["<call id>", get(call, "id")],
        ["<result>", get(call, "result")],
        ["<tool name>", get(call, "name")],
        ["<message id>", idOf(get(messageIds, get(call, "id") as PyKey))],
      ]),
    ),
  );
}

/** _call_id: a call's id as a string: a non-empty string, or an int. null when it has neither. */
function callId(call: unknown): string | null {
  const cid = isDict(call) ? get(call as Dict, "id") : null;
  if (typeof cid === "string" && cid) return cid;
  if (isInt(cid)) return pyStr(cid);
  return null;
}

/** _uncarriable. */
function uncarriable(call: unknown): string | null {
  if (callId(call) === null) return "a tool call in the reply carried no id";
  const c = call as Dict;
  if (get(c, "result") === null) {
    return (
      `tool call ${pyRepr(get(c, "name"))} has no result: a pending ` +
      "approval or a client-side tool, which only resuming the run " +
      "could answer (docs/client-history.md SS6)"
    );
  }
  return null;
}

/** dict(call, id=_call_id(call)). */
function withId(call: Dict): Dict {
  const out: Dict = new PyDict(call.entries());
  out.set("id", callId(call));
  return out;
}

/** "sep".join(xs), with Python's TypeError for an item that is not a str. */
function joinStr(sep: string, xs: unknown[]): string {
  xs.forEach((x, i) => {
    if (typeof x !== "string") {
      throw new PyTypeError(`sequence item ${i}: expected str instance, ${pyTypeName(x)} found`);
    }
  });
  return (xs as string[]).join(sep);
}

export type JsonCalls = [calls: unknown[] | null, why: string | null];

/** reply_entries(config, body, answer, gap, protocol, json_calls=None): the reply rebuilt into history entries:
 * [entries, null], or [null, why it cannot be carried]. SS3.2-SS3.4. */
export function replyEntries(
  config: Dict,
  body: unknown,
  answer: unknown,
  gap: unknown,
  protocol: unknown,
  jsonCalls: JsonCalls | null = null,
): [unknown[] | null, unknown] {
  if (typeof answer !== "string" || !answer) {
    if (truthy(gap)) return [null, gap];
    return [null, "no finished text at the response template's <answer> " + "field"];
  }
  const carried = pyEq(get(config, "tools"), CARRIED);
  if (pyEq(protocol, "ag-ui")) return agUiEntries(config, body, answer, carried);
  if (protocol === null && carried) {
    const [calls, why] = jsonCalls ?? [null, "no tool-call list was read"];
    if (calls === null) return [null, why];
    for (const call of calls) {
      const reason = uncarriable(call);
      if (reason) return [null, reason];
    }
    const withIds = calls.map((call) => withId(call as Dict));
    const entries: unknown[] = [];
    if (withIds.length > 0) {
      // A JSON body gives no order between its calls and its text: the calls came first, on one entry with
      // <text> "".
      entries.push(assistant(config, "", null, withIds));
      entries.push(...results(config, withIds, new PyDict()));
    }
    entries.push(assistant(config, answer, null, []));
    return [entries, null];
  }
  return [[assistant(config, answer, null, [])], null];
}

interface Group {
  id: unknown;
  text: string;
  calls: Dict[];
}

/** _ag_ui_entries. */
function agUiEntries(config: Dict, body: unknown, answer: string, carried: boolean): [unknown[] | null, unknown] {
  const itemsRaw = isDict(body) ? get(body as Dict, "items") : null;
  if (!Array.isArray(itemsRaw)) return [null, "the decoded stream has no items list"];
  const entriesIn = itemsRaw as Dict[];
  const texts = entriesIn.filter((i) => pyEq(get(i, "type"), "text") && truthy(get(i, "text")));
  if (joinStr("\n\n", texts.map((i) => get(i, "text"))) !== answer) {
    return [
      null,
      "the stream's text messages do not join to the scored " +
        "answer (response_body's <answer> is not the decoded " +
        "`text`), so carrying them would send what was not " +
        "scored",
    ];
  }
  if (!carried) return [texts.map((i) => assistant(config, get(i, "text") as string, get(i, "id"), [])), null];
  const calls = new PyDict<Dict, PyKey>();
  const toolCalls = get(body as Dict, "tool_calls");
  for (const c of truthy(toolCalls) && Array.isArray(toolCalls) ? (toolCalls as unknown[]) : []) {
    if (isDict(c)) calls.set(get(c as Dict, "id") as PyKey, c as Dict);
  }
  const resultIds = new PyDict<unknown, PyKey>();
  for (const i of entriesIn) {
    if (pyEq(get(i, "type"), "tool_result")) resultIds.set(get(i, "id") as PyKey, get(i, "message_id"));
  }
  const groups: Group[] = [];
  const byId = new PyDict<Group, PyKey>();
  let current: Group | null = null;

  const openGroup = (messageId: unknown, text: string): Group => {
    const group: Group = { id: messageId, text, calls: [] };
    groups.push(group);
    if (typeof messageId === "string") byId.set(messageId, group);
    return group;
  };

  for (const item of entriesIn) {
    const kind = get(item, "type");
    if (pyEq(kind, "text")) {
      if (!truthy(get(item, "text"))) continue;
      const named = byId.get(get(item, "id") as PyKey) ?? null;
      if (named !== null && !named.text && groups.length > 0 && groups[groups.length - 1] === named) {
        // A call named this message before its text arrived, and nothing came between: the text fills that entry.
        named.text = get(item, "text") as string;
        current = named;
      } else {
        current = openGroup(get(item, "id"), get(item, "text") as string);
      }
    } else if (pyEq(kind, "tool_call")) {
      const found = calls.get(get(item, "id") as PyKey) ?? null;
      const why = uncarriable(found);
      if (why) return [null, why];
      const call = withId(found as Dict);
      const parent = get(item, "parent_message_id");
      let group: Group;
      if (byId.has(parent as PyKey)) {
        group = byId.get(parent as PyKey) as Group;
      } else if (parent !== null) {
        group = current = openGroup(parent, "");
      } else if (current !== null) {
        group = current;
      } else {
        group = current = openGroup(null, "");
      }
      group.calls.push(call);
    } else if (pyEq(kind, "tool_result")) {
      current = null;
    }
  }
  if (
    groups
      .filter((g) => g.text)
      .map((g) => g.text)
      .join("\n\n") !== answer
  ) {
    // The guard above read the items; this one reads what is carried.
    return [
      null,
      "the rebuilt history's assistant texts do not join to " +
        "the scored answer in the stream's order, so carrying " +
        "them would send what was not scored",
    ];
  }
  const entries: unknown[] = [];
  for (const group of groups) {
    entries.push(assistant(config, group.text, group.id, group.calls));
    entries.push(...results(config, group.calls, resultIds));
  }
  return [entries, null];
}

/** _id_paths: the key paths in a parsed message template whose value is the whole string `<message id>`. */
function idPaths(node: unknown, path: readonly unknown[] = []): PyTuple[] {
  const out: PyTuple[] = [];
  if (isDict(node)) {
    for (const [key, value] of items(node as Dict)) out.push(...idPaths(value, [...path, key]));
  } else if (node === "<message id>") {
    out.push(new PyTuple(path));
  }
  return out;
}

/** _at. */
function at(entry: unknown, path: PyTuple): unknown {
  let node = entry;
  for (const key of path.items) {
    if (!isDict(node) || !(node as Dict).has(key as PyKey)) return null;
    node = (node as Dict).get(key as PyKey);
  }
  return node;
}

/** repeated_ids (#173): ids that two or more entries of a history share, read at the paths where the templates put
 * `<message id>`: [{id, entries: [i, ...]}] with 0-based positions, in first-seen order. */
export function repeatedIds(config: Dict, entries: readonly unknown[]): PyDict<JsonValue>[] {
  const pathSet = new PyDict<PyTuple, PyKey>();
  for (const key of ["user", "assistant", "tool_result"]) {
    for (const p of idPaths(get(config, key))) pathSet.set(p, p);
  }
  const paths = pySorted([...pathSet.values()]);
  const seen = new PyDict<number[], PyKey>();
  entries.forEach((entry, index) => {
    // {_at(entry, p) for p in paths}: a set, here in path order (see the header).
    const ids = new PyDict<unknown, PyKey>();
    for (const p of paths) {
      const value = at(entry, p);
      ids.set(value as PyKey, value);
    }
    for (const value of ids.keys()) {
      if (typeof value === "string" && value) {
        const where = seen.get(value);
        if (where === undefined) seen.set(value, [index]);
        else where.push(index);
      }
    }
  });
  const out: PyDict<JsonValue>[] = [];
  for (const [value, where] of items(seen)) {
    if (where.length > 1) out.push(pyDict<JsonValue>([["id", value as string], ["entries", where]]));
  }
  return out;
}
