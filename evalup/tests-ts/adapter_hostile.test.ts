// validate-cases against the runner, over settings that hold a ${REF} and what a variable can hold: it never reports an
// adapter the runner takes. A report on a run that works is worse than silence, since the run refuses a bad value itself.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { tmpdir } from "node:os";

import { PyDict, loads } from "../scripts/_pyjson.ts";
import { type Dict, EXECUTION_DEFAULTS, Runner, validateAdapterBlock } from "../scripts/run_cases.ts";
import { adapterRefusal } from "../scripts/validate_cases.ts";

const VALUES = [
  "x", " ", "\t", "a b", "'", '"', "?", "#", "/", " /chat", "POST /", "http://h", "http://h/index.php?route=/api", "ttp://h", "://h", "http://h#", "h?a=",
  'a": "', '", "b', '", "b": "<user turn>", "c": "', '<user turn>", "<uuid>": "', "<user turn>", "<uuid>", '"<user turn>"', "{}", "1", "0", "30", "true", "http", "exec",
  "ht", "tp", "ex", "ec", "none", "No", "ne", "On", "headers", "bearer", "sse", "json", "ag-ui", "data-path", "client-id", "server-id", "cookie", "user",
  "jaeger", "response", "otlp-file", "traceparent-echo", "response-field:x", "gen_ai",
];
const HTTP = {
  mode: "http", base_url: "http://h", endpoint: "POST /c", auth: { type: "none" }, request_body: '{"id": "<uuid>", "s": "<session>", "message": "<user turn>"}',
  response_body: '{"message": "<answer>", "t": "<trace id>"}',
};
const EXEC = { mode: "exec", exec: { argv: ["/bin/sh", "-c", "cat"], cwd: "." }, request_body: '{"message": "<user turn>"}', response_body: '{"message": "<answer>"}' };
const STORE = { source: "jaeger", convention: "gen_ai", correlation: "traceparent-echo", location: "http://h" };
const HISTORY = { user: '{"content": "<text>"}', assistant: '{"content": "<text>"}' };

type Block = Record<string, unknown>;
const http = (over: Block, top: Block = {}): Block => ({ invocation: { ...HTTP, ...over }, ...top });
const exec = (over: Block, top: Block = {}): Block => ({ invocation: { ...EXEC, ...over }, ...top });

/** Each text a setting can hold beside one variable or two, in the adapter `of` makes. */
const each = (texts: string[], of: (text: string) => Block): Block[] => texts.map(of);
const around = (...literals: string[]): string[] =>
  ["${A}", "${A}${B}", ...literals.flatMap((text) => [`\${A}${text}`, `${text}\${A}`, `\${A}${text}\${B}`])];

const ADAPTERS: Block[] = [
  ...each(around("ht", " ht", "://h", "?flavour=blue", "/i.php?route=", "#fixed", "<uuid>", "ftp", "http://[::1]/"), (base_url) => http({ base_url })),
  ...each(around("POST", "/chat", " ", "POST chat", "<uuid>", "<user turn>"), (endpoint) => http({ endpoint })),
  ...each(around("t", "ec", "x-", " "), (mode) => http({ mode, timeout_s: 5 })), ...each(around("ht", "e", " "), (mode) => exec({ mode })),
  ...each(around("e"), (mode) => exec({ mode, headers: { "X-A": "1" } })), ...each(around("e"), (mode) => exec({ mode, exec: { ...EXEC.exec, argv: ["/bin/sh", "${A}"], more: 1 } })),
  ...each(around("e"), (mode) => exec({ mode, exec: { ...EXEC.exec, argv: ["/bin/sh", "<uuid>${B}"] } })), ...each(around("e"), (mode) => exec({ mode, exec: { ...EXEC.exec, argv: ["/bin/sh", "${B}"] } })),
  ...each(around("e"), (mode) => ({ invocation: { ...HTTP, ...EXEC, auth: null, mode, exec: { ...EXEC.exec, argv: ["/bin/sh", "${B}"] } } })),
  ...each(around("n", "E", "api-", "bear"), (type) => http({ auth: { type } })), ...each(around("n", "head"), (type) => http({ auth: { type, headers: { "X-U": "<uuid>" } } })),
  ...each(around("api-"), (type) => http({ auth: { type }, headers: { "X-K": "${A}" } })), ...each(around("K"), (name) => http({ auth: { type: "bearer", token_env: name } })),
  ...each(around("v", "<uuid>", '"'), (value) => http({ auth: { type: "headers", headers: { "X-U": value } } })), ...each(around("v", "<uuid>", "#"), (value) => http({ headers: { "X-U": value } })),
  ...each(["${A}"], (auth) => http({ auth })), ...each(around("X-", " ", "<uuid>"), (user) => http({ identity_map: { user }, headers: { "X-Z": "1" } })), ...each(["${A}"], (identity_map) => http({ identity_map })),
  ...each(around("GE", " ", "<uuid>"), (method) => http({ health_check: { method, path: "/h" } })), ...each(around("h", "/h", "?a", "<uuid>"), (path) => http({ health_check: { path } })),
  ...each(["${A}"], (health_check) => http({ health_check })), ...each(["${A}"], (v) => http({ health_check: { path: "/", expect_status: v } })), ...each(["${A}"], (v) => http({ health_check: { path: "/", expect_status: [200, v] } })),
  ...each(['{"m": ${A}}', '{"m": "${A}"}', '{"${A}<uuid>${B}": 1}', '{"<uuid>": "${A}", "m": "<user turn>"}', '{"m": "<user${A}turn>"}', '{"m": "<user_turn>", "t": "${A}"}', "${A}", '{"m": "${A}<user turn>${B}'],
    (request_body) => http({ request_body })),
  ...each(['{"${A}": "<answer>"}', '{"m": "<ans${A}wer>"}', '{"m": "${A}', '{"m": "x-${A}"}', "${A}"], (response_body) => http({ response_body })),
  ...each(['{"${A}": "<answer>", "t": "x<trace id>"}'], (response_body) => http({ response_body }, { traces: { ...STORE, correlation: "body" } })),
  ...each(around("s", "j"), (response_format) => http({ response_format, sse: { protocol: "ag-ui" } })), ...each(around("j"), (response_format) => http({ response_format })),
  ...each(around("ag", "path"), (protocol) => http({ response_format: "sse", sse: { protocol, text_path: "a" } })), ...each(around("a"), (protocol) => http({ response_format: "sse", sse: { protocol } })),
  ...each(around("a"), (text_path) => http({ response_format: "sse", sse: { protocol: "data-path", text_path, done: text_path } })), ...each(["${A}"], (sse) => http({ response_format: "sse", sse })),
  ...each(around("client", "id", "co"), (style) => http({ conversation: { style } })), ...each(around("s"), (style) => http({ conversation: { style, session_from: { body: "id" } } })),
  ...each(around("n"), (style) => http({ request_body: '{"messages": "<history>"}', conversation: { style, history: HISTORY } })), ...each(["${A}"], (conversation) => http({ conversation })),
  ...each(["${A}"], (v) => http({ conversation: { style: "client-id", turn_delay_s: v } })), ...each(around("us"), (memory) => http({ conversation: { style: "client-id", memory } })),
  ...each(around("i"), (body) => http({ conversation: { style: "server-id", session_from: { body } } })), ...each(["${A}"], (session_from) => http({ conversation: { style: "server-id", session_from } })),
  ...each(['{"content": "<text>${A}"}', "${A}"], (user) => http({ request_body: '{"messages": "<history>"}', conversation: { style: "none", history: { ...HISTORY, user } } })),
  ...each(['{"messages": "${A}"}', "${A}"], (request_body) => http({ request_body, conversation: { style: "none", history: HISTORY } })),
  ...each(around("a"), (path) => http({ route_from_response: path, clarify_from_response: path, result_from_response: path, result_pattern: path, result_from_tool: { tool: path }, route_from_status: { "200": path } })),
  ...each(["${A}"], (v) => http({ result_from_tool: v })), ...each(["${A}"], (v) => http({ route_from_status: v })),
  ...each(["${A}", "1${A}"], (timeout_s) => http({ timeout_s })), ...each(["${A}", "1${A}", "${A}0"], (max_concurrency) => http({ max_concurrency })), ...each(["${A}"], (v) => http({ rate_limit: { min_interval_s: v } })),
  ...each(around("jae", "none"), (source) => http({}, { traces: { ...STORE, source, completeness: { quiescence_ms: "5" } } })), ...each(around("no", "response-field:", "trace"), (correlation) => http({}, { traces: { ...STORE, correlation, location: "http://h/<uuid>" } })),
  ...each(around("gen"), (convention) => http({}, { traces: { ...STORE, convention, location: "ftp://h" } })), ...each(["${A}"], (v) => http({}, { traces: v })),
  ...each(around("ht", "://h", "http://h:16", "http://h?", "http://h#", "?a", "<uuid>"), (location) => http({}, { traces: { ...STORE, location } })),
  ...each(around("a"), (tool_calls_path) => http({}, { traces: { source: "response", tool_calls_path } })),
  ...each(["${A}", "t${A}"], (may_contain_pii) => http({}, { data: { may_contain_pii } })), ...each(["${A}"], (data) => http({}, { data })), ...each(["${A}"], (kind) => http({}, { environment: { kind } })),
];

const before = new Map(["A", "B", "K", "EVALUP_TRUST_ADAPTER"].map((name) => [name, process.env[name]]));
beforeAll(() => { [process.env["EVALUP_TRUST_ADAPTER"], process.env["K"]] = ["1", "k"]; });
afterAll(() => {
  for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
});

/** Does the runner's own offline check take it, with A and B as they are now? */
function runnerTakes(adapter: Dict): boolean {
  const plan = new PyDict<unknown>([["adapter", adapter], ["k", 1], ["execution", EXECUTION_DEFAULTS()], ["cases", []], ["paths", new PyDict([["state_dir", tmpdir()]])]]) as unknown as Dict;
  try {
    validateAdapterBlock(plan);
    new Runner(plan, "", false, true).prepare();
    return true;
  } catch {
    return false;
  }
}

test("no adapter is reported that the runner takes with some value", () => {
  const wrong: string[] = [];
  let [reported, taken] = [0, 0];
  for (const block of ADAPTERS) {
    const text = JSON.stringify({ schema_version: 1, environment: { kind: "mocked" }, tools: [], traces: { source: "none" }, ...block });
    const adapter = loads(text) as Dict;
    const why = adapterRefusal(adapter);
    if (why !== null) reported += 1;
    // A silence needs no proof, so only a report is tried with every pair.
    const pairs = why !== null && text.includes("${B}") ? VALUES.flatMap((a) => VALUES.map((b) => [a, b])) : VALUES.map((a) => [a, "x"]);
    const works = pairs.find(([a, b]) => {
      [process.env["A"], process.env["B"]] = [a, b];
      return runnerTakes(adapter);
    });
    if (works !== undefined) taken += 1;
    if (works !== undefined && why !== null) wrong.push(`${JSON.stringify(block)} with ${JSON.stringify(works)}: ${why}`);
  }
  expect(wrong).toEqual([]);
  // Neither side is silent throughout.
  expect(reported).toBeGreaterThan(25);
  expect(taken).toBeGreaterThan(80);
}, 120_000);
