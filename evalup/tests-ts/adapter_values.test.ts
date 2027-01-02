// An adapter value no run can use as it is written (scripts/_adapter.ts): refused before anything is sent, by every
// command that sends, and reported by validate-cases, which runs the same check. And what must stay allowed.
import { describe, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { planSha256Of } from "../scripts/run_cases.ts";
import { assertEqual, assertIn, assertNotIn, subTests } from "./support/assert.ts";
import { getIn, setIn } from "./fixtures/lane1-util.ts";
import { cli, run } from "./support/proc.ts";
import { RUN_ID, makeAdapter, makePlan, pd, runnerFixture } from "./support/runner.ts";

type Dict = PyDict<unknown>;
const fx = runnerFixture();
const SECRET = "tok-s3cret";

/** An adapter of the stub app with `invocation` laid over it; a null value removes a key. */
function adapterOf(invocation: Record<string, unknown>, top: Record<string, unknown> = {}): Dict {
  const adapter = makeAdapter(fx.app.baseUrl, { schema_version: 1, environment: { kind: "mocked" }, invocation: { auth: { type: "none" }, ...invocation }, ...top });
  const block = adapter.get("invocation") as Dict;
  for (const [key, value] of [...block]) if (value === null) block.delete(key);
  return adapter;
}
const exec = (argv: string[], more: Record<string, unknown> = {}): Record<string, unknown> => ({
  mode: "exec", exec: { argv, cwd: "." }, auth: null, base_url: null, endpoint: null, request_body: '{"message": "<user turn>"}', ...more,
});

async function runAll(adapter: Dict, env: Record<string, string> = {}): Promise<Map<string, [number, string]>> {
  const plan = makePlan(fx.state, fx.app.baseUrl);
  plan.set("adapter", adapter);
  setIn(plan, "execution", "timeout_s", null);
  const [path, cases, scenario] = ["adapter.json", "cases.json", "scenario.json"].map((name) => join(fx.tmp, name)) as [string, string, string];
  writeFileSync(path, dumps(adapter));
  writeFileSync(cases, dumps(plan.get("cases")));
  writeFileSync(scenario, dumps(pd({ schema_version: 1, id: "s-1", persona: "customer", input: { turns: [
    { user: "hi" }, { simulate: { goal: "Find out.", persona: "Terse.", facts: {}, never_reveal: [], max_turns: 2, done_when: "done" } }] } })));
  const ask = async (...argv: string[]): Promise<[number, string]> => {
    const r = await run(argv, { env });
    return [r.code, r.stdout + r.stderr];
  };
  const runCases = async (name: string, ...extraArgv: string[]): Promise<[number, string]> => {
    const [rc, , proc] = await fx.invoke(plan, { extraArgv, env, out: join(fx.tmp, name, RUN_ID) });
    return [rc, proc.stdout + proc.stderr];
  };
  // Without the run's variables: a validator does not have them.
  const validate = async (): Promise<[number, string]> => {
    const v = await run([...cli("validate_cases"), "--cases", cases, "--no-capabilities", "--adapter", path]);
    const refused = (getIn(loads(v.stdout), "findings") as Dict[]).filter((f) => ["adapter_refused", "unknown_value"].includes(f.get("code") as string));
    return [refused.length, refused.map((f) => f.get("message") as string).join("\n")];
  };
  const results = await Promise.all([runCases("run"), runCases("dry-run", "--dry-run"),
    ask(...cli("run_cases"), "--probe", "--adapter", path, "--message", "hi"),
    ask(...cli("converse"), "start", "--scenario", scenario, "--session", join(fx.tmp, "session"), "--adapter", path), validate()]);
  return new Map(["run", "dry-run", "probe", "converse", "validate"].map((name, i) => [name, results[i] as [number, string]]));
}

const PLACEHOLDER = (field: string, marker: string): string => `${field} contains ${marker}, and nothing is filled in there`;
const HISTORY = { user: '{"role": "user", "content": "<text>"}', assistant: '{"role": "assistant", "content": "<text>"}' };
const withHistory = (over: Record<string, unknown>): Record<string, unknown> => ({
  request_body: '{"id": "<uuid>", "messages": "<history>"}', conversation: { style: "client-id", history: { ...HISTORY, ...over } },
});
const STORE = { source: "jaeger", convention: "gen_ai", correlation: "traceparent-echo", location: "http://127.0.0.1:9" };

/** [name, the adapter, what the refusal says]. */
const REFUSED: [string, () => Dict, string][] = [
  ["a header", () => adapterOf({ headers: { "X-Request": "<uuid>" } }), PLACEHOLDER("headers.X-Request", "<uuid>")],
  ["a part of a header", () => adapterOf({ headers: { "X-Request": "chat-<session>-1" } }), PLACEHOLDER("headers.X-Request", "<session>")],
  ["a header beside a ${REF}", () => adapterOf({ headers: { "X-Request": "${TENANT}-<uuid>" } }), PLACEHOLDER("headers.X-Request", "<uuid>")],
  ["a login header", () => adapterOf({ auth: { type: "headers", headers: { "X-User": "<user turn>" } } }), PLACEHOLDER("auth.headers.X-User", "<user turn>")],
  ["a login header's name", () => adapterOf({ auth: { type: "headers", headers: { "X-<uuid>": "v" } } }), PLACEHOLDER("auth.headers.X-<uuid>", "<uuid>")],
  ["an identity header's name", () => adapterOf({ identity_map: { user: "X-<persona>" } }), PLACEHOLDER("identity_map.user", "<persona>")],
  ["the health check's method", () => adapterOf({ health_check: { method: "<session>", path: "/me" } }), PLACEHOLDER("health_check.method", "<session>")],
  ["the health check's path", () => adapterOf({ health_check: { path: "/me/<uuid>" } }), PLACEHOLDER("health_check.path", "<uuid>")],
  ["the endpoint's method", () => adapterOf({ endpoint: "<uuid> /chat" }), PLACEHOLDER("endpoint's method", "<uuid>")],
  ["the endpoint's path beside a ${REF}", () => adapterOf({ endpoint: "POST /${TENANT}/<session>" }), PLACEHOLDER("endpoint", "<session>")],
  ["the base URL beside a ${REF}", () => adapterOf({ base_url: "${BASE}/<case id>" }), PLACEHOLDER("base_url", "<case id>")],
  ["a key of the body", () => adapterOf({ request_body: '{"message": "<user turn>", "a": [{"<uuid>": 1}]}' }), PLACEHOLDER("request_body has a key that", "<uuid>")],
  ["a command's argument", () => adapterOf(exec(["/usr/bin/true", "--id=<request id>"])), PLACEHOLDER("exec.argv[1]", "<request id>")],
  ["a command's header argument", () => adapterOf(exec(["/usr/bin/true", "-H", "X-Session: <session>"])), PLACEHOLDER("exec.argv[2]", "<session>")],
  ["a command's prompt argument", () => adapterOf(exec(["/usr/bin/true", "-p", "Answer this: <user turn>"])), PLACEHOLDER("exec.argv[2]", "<user turn>")],
  ["an argument after an inline script", () => adapterOf(exec(["/bin/sh", "-c", "cat", "sh", "id <uuid>"])), PLACEHOLDER("exec.argv[4]", "<uuid>")],
  ["a script file's own -c", () => adapterOf(exec(["/bin/sh", "x.sh", "-c", "id <uuid>"])), PLACEHOLDER("exec.argv[3]", "<uuid>")],
  ["a variable in an argument, the mode from another", () => adapterOf(exec(["/bin/sh", "-c", "cat", "sh", "${TENANT}"], { mode: "${EXEC}" })), ".argv holds a ${REF}"],
  ["a variable in the directory, the mode from another", () => adapterOf(exec(["/usr/bin/true"], { mode: "${EXEC}", exec: { argv: ["/usr/bin/true"], cwd: "${TENANT}" } })), ".cwd holds a ${REF}"],
  ["a header that the login sets too, its type from a variable", () => adapterOf({ auth: { type: "${HEADERS}", headers: { "X-User": "a" } }, headers: { "x-user": "b" } }), "x-user is not allowed here"],
  ["a quoted trace wait, the store from a variable", () => adapterOf({}, { traces: { ...STORE, source: "${JAEGER}", completeness: { quiescence_ms: "5" } } }), "quiescence_ms must be a number"],
  ["a history entry", () => adapterOf(withHistory({ user: '{"id": "<uuid>", "content": "<text>"}' })), PLACEHOLDER("history.user", "<uuid>")],
  ["another entry's placeholder in a history entry", () => adapterOf(withHistory({ user: '{"id": "<call id>", "content": "<text>"}' })), PLACEHOLDER("history.user", "<call id>")],
  ["a key of a history entry", () => adapterOf(withHistory({ user: '{"<message id>": 1, "content": "<text>"}' })), PLACEHOLDER("history.user has a key that", "<message id>")],
  ["an escaped placeholder in a history entry", () => adapterOf(withHistory({ user: '{"id": "<\\u0075uid>", "content": "<text>"}' })), PLACEHOLDER("history.user", "<uuid>")],
  ["an escaped placeholder in a history entry's key", () => adapterOf(withHistory({ user: '{"<\\u0075uid>": "1", "content": "<text>"}' })), PLACEHOLDER("history.user has a key that", "<uuid>")],
  ["an escaped placeholder in a key of the body", () => adapterOf({ request_body: '{"message": "<user turn>", "<\\u0075uid>": 1}' }), PLACEHOLDER("request_body has a key that", "<uuid>")],
  ["the trace store's URL", () => adapterOf({}, { traces: { ...STORE, location: "http://127.0.0.1:9/<uuid>" } }), PLACEHOLDER("traces.location", "<uuid>")],

  ["a body that is the same for every case", () => adapterOf({ request_body: '{"message": "<user_turn>"}' }), "request_body holds none of <user turn>"],
  ["an unknown login type", () => adapterOf({ auth: { type: "Bearer", token_env: "TOKEN" } }), "auth.type must be one of bearer, headers, cookie, none"],
  ["a login with no type", () => adapterOf({ auth: { token_env: "TOKEN" } }), "auth.type must be one of"],
  ["a login that is text", () => adapterOf({ auth: "bearer" }), "auth must be a mapping"],
  ["login headers left out", () => adapterOf({ auth: { type: "headers" } }), "auth.headers must be a mapping"],
  ["a login header with no value", () => adapterOf({ auth: { type: "headers", headers: { "X-User": null } } }), "auth.headers.X-User must be text"],
  ["an identity map that is text", () => adapterOf({ identity_map: "X-User" }), "identity_map must be a mapping"],
  ["a health check that is text", () => adapterOf({ health_check: "/me" }), "health_check must be a mapping"],
  ["a health check method with a path", () => adapterOf({ health_check: { method: "GET /me" } }), "health_check.method must be one HTTP method"],
  ["a quoted status", () => adapterOf({ health_check: { path: "/me", expect_status: ["200"] } }), "expect_status must be a list of numbers"],
  ["a status that is no list", () => adapterOf({ health_check: { path: "/me", expect_status: 200 } }), "expect_status must be a list of numbers"],
  ["a base URL with a query", () => adapterOf({ base_url: "http://127.0.0.1:9/?tenant=1" }), "base_url holds a query or a fragment"],
  ["a quoted max_concurrency", () => adapterOf({ max_concurrency: "4" }), "max_concurrency is '4'"],
  ["a max_concurrency above 1 from a ${REF}", () => adapterOf({ max_concurrency: "${MANY}" }), "max_concurrency is '${MANY}' after its environment variables"],
  ["a base URL whose query would take the path", () => adapterOf({ base_url: "http://127.0.0.1:9/?a=&tenant=1" }), "base_url holds a query or a fragment"],
  ["an unknown login type beside a login it drops", () => adapterOf({ auth: { type: "api-key", token_env: "TOKEN" }, headers: { "X-Tenant": "1" } }), "auth.type must be one of"],
  ["a bearer login with no variable", () => adapterOf({ auth: { type: "bearer" } }), "auth.token_env is required for auth.type: bearer"],
  ["a command with a login that is text", () => adapterOf(exec(["/usr/bin/true"], { auth: "none" })), "auth must be a mapping"],
  ["a route path that is a list", () => adapterOf({ route_from_response: ["route"] }), "route_from_response must be a dotted path"],
  ["a route that is no text", () => adapterOf({ route_from_status: { "200": 5 } }), "route_from_status must be a mapping of status: route"],
  ["a result tool that is text", () => adapterOf({ result_from_tool: "sql" }), "result_from_tool must be a mapping"],
  ["a result pattern that is a number", () => adapterOf({ result_pattern: 5 }), "result_pattern must be a regex"],
  ["a trace id inside a longer text", () => adapterOf({ response_body: '{"message": "<answer>", "t": "x-<trace id>"}' }, { traces: { ...STORE, correlation: "body" } }), "marks <trace id> inside a longer text"],
  ["an unknown correlation", () => adapterOf({}, { traces: { ...STORE, correlation: "traceparent_echo" } }), "traces.correlation must be traceparent-echo"],
  ["an unknown trace source", () => adapterOf({}, { traces: { ...STORE, source: "jaegr" } }), "traces.source must be one of"],
  ["a quoted may_contain_pii", () => adapterOf({}, { data: { may_contain_pii: "false" } }), "data.may_contain_pii must be true or false"],
  ["a may_contain_pii of No in quotes", () => adapterOf({}, { data: { may_contain_pii: " No" } }), "data.may_contain_pii must be true or false"],
  ["a may_contain_pii of false from a ${REF}", () => adapterOf({}, { data: { may_contain_pii: "${NO}" } }), "data.may_contain_pii must be true or"],
  // Refused by the runner before; the validator said nothing.
  ["a timeout with a unit", () => adapterOf({ timeout_s: "30s" }), "timeout_s must be a plain number of seconds above 0, such as 30, got '30s'"],
  ["a quoted timeout", () => adapterOf({ timeout_s: "30" }), "got '30'"],
  ["a negative timeout", () => adapterOf({ timeout_s: -5 }), "got -5"],
  ["a timeout from a ${REF}", () => adapterOf({ timeout_s: "${SECONDS}" }), "got '${SECONDS}' after its environment variables"],
  ["a timeout past a socket's", () => adapterOf({ timeout_s: 9_223_372_037 }), "must be at most 9223372036 seconds"],
  ["an unknown mode", () => adapterOf({ mode: "htpp" }), "invocation.mode: http and exec only"],
  ["no endpoint", () => adapterOf({ endpoint: null }), "endpoint is required"],
  ["a body that is no JSON", () => adapterOf({ request_body: "{<user turn>" }), "request_body is not valid JSON"],
  ["a rate limit of text", () => adapterOf({ rate_limit: { min_interval_s: "1" } }), "min_interval_s must be a number"],
];

/** What turns on a variable's value, which the run knows and the validator does not. */
const VALUE_ONLY = ["a max_concurrency above 1 from a ${REF}", "a may_contain_pii of false from a ${REF}",
  "a header that the login sets too, its type from a variable", "a quoted trace wait, the store from a variable"];

describe("an adapter value no run can use is refused before anything is sent", () => {
  const env = { TENANT: SECRET, BASE: "http://127.0.0.1:9", TOKEN: SECRET, SECONDS: "31", MANY: "4", NO: "false", EXEC: "exec", HEADERS: "headers", JAEGER: "jaeger" };
  for (const [name, adapter, says] of REFUSED) {
    test(name, async () => {
      const results = await runAll(adapter(), env);
      for (const [command, [rc, text]] of results) {
        if (command === "validate" && VALUE_ONLY.includes(name)) assertEqual([rc, text], [0, ""]);
        else assertIn(says, text, command);
        assertNotIn(SECRET, text, command);
        assertEqual([command, rc], [command, command === "validate" ? VALUE_ONLY.includes(name) ? 0 : 1 : /max_concurrency|min_interval_s/.test(says) ? 2 : 3]);
      }
      assertEqual(fx.app.calls, []);
      assertEqual([existsSync(join(fx.tmp, "run")), existsSync(join(fx.tmp, "session"))], [false, false]);
      const files = readdirSync(fx.tmp, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
      assertEqual(files.filter((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8").includes(SECRET)).map((entry) => entry.name), []);
    });
  }

  test("a run an older version started with one is not resumed", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    assertEqual((await fx.invoke(plan))[0], 0);
    setIn(plan, "adapter", "invocation", "headers", pd({ "X-Request": "<session>" }));
    const path = join(fx.outDir(), "manifest.yaml");
    const manifest = loads(readFileSync(path, "utf8")) as Dict;
    manifest.set("plan_sha256", planSha256Of(loads(dumps(plan))));
    writeFileSync(path, dumps(manifest));
    rmSync(join(fx.outDir(), "cases", "c-0001", "verdict.json")); // as an interrupted run leaves a case
    const tree = (): [string, string][] => readdirSync(fx.outDir(), { recursive: true, withFileTypes: true })
      .map((entry): [string, string] => [join(entry.parentPath, entry.name), entry.isFile() ? readFileSync(join(entry.parentPath, entry.name), "base64") : ""])
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const [before, calls] = [tree(), fx.app.calls.length];
    const [rc, payload] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual([rc, fx.app.calls.length], [3, calls]);
    assertEqual(tree(), before);
    assertIn(PLACEHOLDER("headers.X-Request", "<session>"), getIn(payload, "error"));
  });

  test("a placeholder a variable brings is refused by the run and unknown to the validator", async () => {
    await subTests(([name]) => name, [
      ["a header", { headers: { "X-Request": "${VALUE}" } }, "headers.X-Request contains <session>"],
      ["a bearer token", { auth: { type: "bearer", token_env: "VALUE" } }, "invocation.auth's bearer variable contains <session>"],
      ["the health check's method", { health_check: { method: "${VALUE}", path: "/me" } }, "health_check.method contains <session>"],
    ] as [string, Record<string, unknown>, string][], async ([, invocation, says]) => {
      const results = await runAll(adapterOf(invocation), { VALUE: `${SECRET}<session>` });
      for (const [command, [rc, text]] of results) {
        assertNotIn(SECRET, text, command);
        if (command === "validate") assertEqual([rc, text], [0, ""]);
        else assertIn(says, text, command);
      }
      assertEqual(fx.app.calls, []);
    });
  });
});

describe("a ${REF} in one setting does not hide another from validate-cases", () => {
  // [name, the adapter, what validate-cases says; "" when it turns on the variable]
  const CASES: [string, () => Dict, string][] = [
    ["a timeout beside the mode", () => adapterOf({ mode: "${M}", timeout_s: "30s" }), "timeout_s must be a plain number"],
    ["a command's timeout beside the mode", () => adapterOf(exec(["/usr/bin/true"], { mode: "${M}", timeout_s: "30" })), "got '30'"],
    ["a header beside the mode", () => adapterOf({ mode: "${M}", headers: { "X-R": "<uuid>" } }), PLACEHOLDER("headers.X-R", "<uuid>")],
    ["a history beside the mode", () => adapterOf({ mode: "${M}", ...withHistory({ user: '{"id": "<uuid>", "content": "<text>"}' }) }), PLACEHOLDER("history.user", "<uuid>")],
    ["a delay beside the conversation's style", () => adapterOf({ conversation: { style: "${M}", turn_delay_s: "1" } }), "turn_delay_s must be a number"],
    ["a timeout beside the login's type", () => adapterOf({ auth: { type: "${M}", token_env: "T" }, timeout_s: -5 }), "got -5"],
    ["a mode with text beside the variable", () => adapterOf({ mode: "x-${M}" }), ""],
    ["a trace store's URL beside part of the correlation", () => adapterOf({}, { traces: { ...STORE, location: "http://h/<uuid>", correlation: "response-field:${M}" } }), ""],
    ["a query whose start the variable holds", () => adapterOf({ base_url: "${M}?flavour=blue" }), ""],
    ["a key of the body the variable can close", () => adapterOf({ request_body: '{"${M}<uuid>${N}": 1}' }), ""],
    ["a header no command gets, in an adapter only a command fits", () => adapterOf(exec(["/usr/bin/true"], { mode: "${M}", headers: { "X-A": "1" } })), "headers needs invocation.mode: http"],
    ["an identity header from a variable, beside static headers of any name", () => adapterOf({ identity_map: { user: "${M}" }, headers: { "X-Evalup-Stand-In-0": "a", x: "b", xx: "c" } }), ""],
    ["an endpoint with no method in its text", () => adapterOf({ endpoint: "/chat${M}" }), ""],
    ["a placeholder beside the rest of an endpoint", () => adapterOf({ endpoint: "POST${M}/<uuid>" }), PLACEHOLDER("endpoint", "<uuid>")],
    ["another scheme in a base URL", () => adapterOf({ base_url: "ftp${M}" }), ""],
    ["a space before the rest of a base URL", () => adapterOf({ base_url: " ht${M}" }), ""],
    ["a space in a header's name and in the health check's method", () => adapterOf({ identity_map: { user: " ${M}" }, health_check: { method: " ${M}", path: " ${M}" } }), ""],
    ["an endpoint's path, its space included", () => adapterOf({ endpoint: "POST${M}" }), ""],
    ["an endpoint's method and space", () => adapterOf({ endpoint: "${M}/chat" }), ""],
    ["an endpoint's space", () => adapterOf({ endpoint: "POST${M}/chat" }), ""],
    ["an endpoint in two variables", () => adapterOf({ endpoint: "${M}${N}" }), ""],
    ["the rest of a URL's scheme", () => adapterOf({ base_url: "ht${M}" }), ""],
    ["the scheme's s", () => adapterOf({ base_url: "http${M}://h" }), ""],
    ["the end of a base URL's query", () => adapterOf({ base_url: "http://h/i.php?route=${M}" }), ""],
    ["a trace store's port and the rest of its scheme", () => adapterOf({}, { traces: { ...STORE, location: "htt${M}://h:${P}" } }), ""],
    ["the end of a trace store's port", () => adapterOf({}, { traces: { ...STORE, location: "http://h:16${P}" } }), ""],
    ["the middle of a login type in capitals", () => adapterOf({ auth: { type: "n${M}E" } }), ""],
    ["a fragment after an IPv6 address", () => adapterOf({ base_url: "http://[::1]/${M}#fixed" }), "base_url holds a query or a fragment"],
    ["an IPv6 address in a variable's URL", () => adapterOf({ base_url: "http://[${M}]:80/x" }), ""],
    ["a path with no slash", () => adapterOf({ endpoint: "POST chat${M}" }), ""],
    ["the rest of a login type", () => adapterOf({ auth: { type: "No${M}" } }), ""],
    ["an escaped trace id", () => adapterOf({ response_body: '{"message": "<answer>", "t": "<trace\\u0020id>"}' }, { traces: { ...STORE, correlation: "body" } }), ""],
    ["a mode with nothing wrong beside it", () => adapterOf({ mode: "${M}" }), ""],
    ["a command's mode with nothing wrong beside it", () => adapterOf(exec(["/usr/bin/true"], { mode: "${M}" })), ""],
    ["a trace store's URL beside its source", () => adapterOf({}, { traces: { ...STORE, source: "${M}", location: "http://h/<uuid>" } }), ""],
    ["a login header beside the login's type", () => adapterOf({ auth: { type: "${M}", headers: { "X-User": "<uuid>" } } }), ""],
    ["a login's variable beside its type", () => adapterOf({ auth: { type: "${M}", token_env: "T" } }), ""],
  ];
  for (const [name, adapter, says] of CASES) {
    test(name, async () => {
      const [path, cases] = ["adapter.json", "cases.json"].map((file) => join(fx.tmp, file)) as [string, string];
      writeFileSync(path, dumps(adapter()));
      writeFileSync(cases, dumps(makePlan(fx.state, fx.app.baseUrl).get("cases")));
      const { stdout } = await run([...cli("validate_cases"), "--cases", cases, "--no-capabilities", "--adapter", path]);
      const refused = (getIn(loads(stdout), "findings") as Dict[]).filter((f) => f.get("code") === "adapter_refused").map((f) => f.get("message") as string);
      if (says === "") assertEqual(refused, []);
      else assertIn(says, refused.join("\n"));
    });
  }
});

describe("what stays allowed", () => {
  const sent = async (adapter: Dict, env: Record<string, string> = {}): Promise<Dict> => {
    const results = await runAll(adapter, env);
    for (const command of ["run", "dry-run", "probe", "validate"]) assertEqual([command, ...(results.get(command) as [number, string])].slice(0, 2), [command, 0], results.get(command)?.[1]);
    return pd(fx.app.calls.find((call) => call.path.includes("chat"))) as Dict;
  };

  test("a request_body placeholder is filled in, and angle brackets that are none go out as written", async () => {
    const call = await sent(adapterOf({ request_body: '{"message": "<user turn>", "id": "x-<case id>", "html": "<b>"}',
      headers: { Link: "<https://x>; rel=next", "X-Mark": "<b>" } }));
    // The probe and the run ask at the same time.
    assertIn(getIn(call, "body", "id"), ["x-c-0001", "x-probe"]);
    assertEqual(getIn(call, "body", "html"), "<b>");
    const headers = new Map([...(call.get("headers") as Dict)].map(([k, v]) => [String(k).toLowerCase(), v]));
    assertEqual([headers.get("link"), headers.get("x-mark")], ["<https://x>; rel=next", "<b>"]);
  });

  test("a ${NAME} in the URL, the method, a header, the login, the body and the health check still works", async () => {
    const call = await sent(adapterOf({
      base_url: "${BASE}", endpoint: "${VERB} ${CHAT_PATH}", headers: { "X-Tenant": "${TENANT}" }, auth: { type: "${KIND}", headers: { "X-User": "${USER_ID}", "X-Num": 42 } },
      health_check: { method: "${CHECK}", path: "${CHECK_PATH}", expect_status: [200] }, identity_map: { user: "${ID_NAME}" }, response_format: "${FORMAT}",
      request_body: '{"m": ${BODY}}', response_body: '{"${AT}": "<answer>"}', conversation: { style: "${STYLE}", memory: "${MEMORY}" },
    }), { BASE: fx.app.baseUrl, VERB: "POST", CHAT_PATH: "/api/chat/ask", TENANT: "t-1", KIND: "headers", USER_ID: "u-1", CHECK: "GET", CHECK_PATH: "/me", ID_NAME: "X-Id",
      FORMAT: "json", BODY: '"<user turn>", "id": "<uuid>"', AT: "message", STYLE: "client-id", MEMORY: "session" });
    const headers = new Map([...(call.get("headers") as Dict)].map(([k, v]) => [String(k).toLowerCase(), v]));
    assertEqual([headers.get("x-tenant"), headers.get("x-user"), headers.get("x-num")], ["t-1", "u-1", "42"]);
  });

  const env = { KEY: SECRET, ONE: "1", YES: "true", HTTP: "http", EXEC: "exec" };
  for (const [name, adapter] of [
    ["a quoted max_concurrency of 1", () => adapterOf({ max_concurrency: "1" })],
    ["a max_concurrency of 1.0", () => adapterOf({ max_concurrency: loads("1.0") })],
    ["an empty max_concurrency", () => adapterOf({ max_concurrency: "" })],
    ["a max_concurrency of 1 from a ${REF}", () => adapterOf({ max_concurrency: "${ONE}" })],
    ["a login type left blank", () => adapterOf({ auth: pd({ type: null }) })],
    ["a login type of None", () => adapterOf({ auth: { type: "None" } })],
    ["an unknown login type, the login in a header", () => adapterOf({ auth: { type: "api-key" }, headers: { "X-Api-Key": "${KEY}" } })],
    ["an unknown login type, the login in the body", () => adapterOf({ auth: { type: "body" }, request_body: '{"message": "<user turn>", "key": "${KEY}"}' })],
    ["an unknown login type, the login in the URL", () => adapterOf({ auth: { type: "query" }, endpoint: "POST /api/chat/ask?key=${KEY}" })],
    ["no login headers, the case's identity in one", () => adapterOf({ auth: { type: "headers" }, identity_map: { user: "X-User" } })],
    ["a login header that is true, and one with a bracket in its name", () => adapterOf({ auth: { type: "headers", headers: { "X-On": true, "X(User)": "v" } } })],
    ["a base URL that takes the path in its query", () => adapterOf({ base_url: `${fx.app.baseUrl}/index.php?route=` })],
    ["a health check that is true", () => adapterOf({ health_check: true })],
    ["a status of 200.0", () => adapterOf({ health_check: { path: "/me", expect_status: loads("[200.0]") } })],
    ["a quoted status beside one that is met", () => adapterOf({ health_check: { path: "/me", expect_status: [200, "204"] } })],
    ["a status with no route", () => adapterOf({ route_from_status: { "200": "answer", "500": null } })],
    ["an embedded trace id nothing reads", () => adapterOf({ response_body: '{"message": "<answer>", "t": "x-<trace id>"}' })],
    ["a mode of http from a ${REF}", () => adapterOf({ mode: "${HTTP}" })],
    ["a mode of exec from a ${REF}", () => adapterOf(exec(["/bin/sh", "-c", "cat >/dev/null; echo '{\"message\": \"x\"}'"], { mode: "${EXEC}" }))],
    ["an escaped placeholder in the body", () => adapterOf({ request_body: '{"message": "<user\\u0020turn>"}' })],
    ["read paths that are numbers", () => adapterOf({ route_from_response: 1.5, clarify_from_response: 1.5, result_from_response: 2.5 })],
    ["a Perl script after -E", () => adapterOf(exec(["/usr/bin/perl", "-E", 'my $x = <STDIN>; say q({"message": "a <session> b"})']))],
    ["a command's argument in angle brackets", () => adapterOf(exec(["/bin/sh", "-c", "cat >/dev/null; printf '{\"message\": \"%s\"}' \"$1\"", "sh", "<b>"]))],
    ["a script behind env and an option with a value", () => adapterOf(exec(["/usr/bin/env", "A=1", "bash", "-o", "pipefail", "-ec", "cat >/dev/null; echo '{\"message\": \"<session> x\"}'"]))],
    ["a JavaScript script that holds a placeholder's text", () => adapterOf(exec([process.execPath, "-e", 'console.log(JSON.stringify({ message: "a <user turn> b".replace("<user turn>", "x") }))']))],
    ["a command whose script holds a placeholder's text", () => adapterOf(exec(["/bin/sh", "-c", "cat >/dev/null; echo '{\"message\": \"<session> x\"}'"]))],
  ] as [string, () => Dict][]) {
    test(name, async () => {
      const results = await runAll(adapter(), env);
      for (const command of ["run", "dry-run", "probe", "validate"]) assertEqual([command, results.get(command)?.[0]], [command, 0], results.get(command)?.[1]);
    });
  }

  test("a may_contain_pii that is any text but a false one is true to the manifest and to git", async () => {
    await subTests((v) => String(v), ["true", "yes", "${YES}", "unknown", loads("1.0")], async (value) => {
      for (const dir of [join(fx.tmp, "run"), join(fx.state, "reports")]) rmSync(dir, { recursive: true, force: true });
      const results = await runAll(adapterOf({}, { data: { may_contain_pii: value } }), env);
      assertEqual(["run", "validate"].map((command) => results.get(command)?.[0]), [0, 0], results.get("run")?.[1]);
      const manifest = loads(readFileSync(join(fx.tmp, "run", RUN_ID, "manifest.yaml"), "utf8"));
      assertEqual(getIn(manifest, "data_may_contain_pii"), true);
      assertIn("*/cases/", readFileSync(join(fx.state, "reports", ".gitignore"), "utf8"));
    });
  });

  test("a timeout that is unset, 0 or empty still means 60 to both", async () => {
    await subTests((v) => String(v), [null, 0, "", 30], async (value) => {
      rmSync(join(fx.tmp, "run"), { recursive: true, force: true });
      await sent(adapterOf({ timeout_s: value }));
      const manifest = loads(readFileSync(join(fx.tmp, "run", RUN_ID, "manifest.yaml"), "utf8"));
      assertEqual(Number(getIn(manifest, "invocation", "timeout_s")), value === 30 ? 30 : 60);
    });
  });
});
