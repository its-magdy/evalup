// A setting written as ${NAME} is recorded as ${NAME}: the variable's value is in no file a run, a resume, a probe, a
// dry run or a conversation writes, and in nothing they print, while the app still gets it. The table below holds every
// adapter setting (_keys.ADAPTER_SPEC), so a new one has to say how it is recorded.
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ADAPTER_SPEC, type KeySpec } from "../scripts/_keys.ts";
import { PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { writtenTemplate } from "../scripts/run_cases.ts";
import { getIn, setIn } from "./fixtures/lane1-util.ts";
import { type RunResult, bunArgv, cli, run } from "./support/proc.ts";
import { FakeApp, RUNNER, type Responder, SCRIPTS, makeAdapter, makeCase, makePlan, otlp, pd, runnerFixture, span } from "./support/runner.ts";

type Env = Record<string, string>;

/** The scenarios: an adapter with a variable of its own in every setting that takes one there. No value is a word of
 * evalup's, or occurs in what the app says, so one found is evalup's record. */
interface Scenario {
  adapter: Record<string, unknown>;
  env: Env;
  /** The variables whose value the app itself says: a key of its reply. */
  own?: string[];
}

const TRACED = {
  source: "otlp-file", convention: "gen_ai", correlation: "response-field:${CORRELATION}", location: "${STORE}",
  completeness: { quiescence_ms: 50, max_wait_s: 1 },
};
const scenarios = (base: string, tmp: string): Record<string, Scenario> => ({
  "a trace store, a declared health check and a server's session id": {
    adapter: {
      app: { name: "${APP_NAME}", repo: "${APP_REPO}", repo_access: "${APP_ACCESS}", git_pinned: "${APP_PIN}" },
      state_location: "${STATE_AT}", access_level: "${ACCESS}",
      invocation: {
        base_url: `${base}/\${BASE}`, endpoint: "${METHOD} /${PATH_}",
        request_body: '{"s": "<session>", "message": "<user turn>", "t": "a ${TEXT}", "n": ${NUMBER}, "${KEY}": 1}',
        response_body: '{"${ANSWER}": "<answer>"}', headers: { "X-Team": "${HEADER}" },
        auth: { type: "headers", headers: { "X-User-Id": "${LOGIN}" } }, identity_map: { user: "${ID_HEADER}" },
        health_check: { method: "${HC_METHOD}", path: "/${HC_PATH}", expect_status: [200] },
        result_from_tool: { tool: "${TOOL}", field: "${FIELD}" },
        result_from_response: "${RESULT}", result_pattern: "(?P=${GROUP})",
        clarify_from_response: "${CLARIFY}", max_concurrency: "${CONCURRENCY}", session: "${OLD_SESSION}", streaming: "${STREAMING}",
        conversation: { style: "server-id", session_from: { header: "${SESSION_HEADER}" } },
      },
      traces: { ...TRACED, eval_sampling_override: "${SAMPLING}" },
      environment: { kind: "mocked", safe_to_attack: false, seed: "${SEED}", reset: "${RESET}", snapshot_state: "${SNAPSHOT}" },
      oracle: { kind: "${ORACLE}", connection_env: "${ORACLE_ENV}", read_only_enforced: "${ORACLE_RO}", persona_scoping: "${ORACLE_P}" },
      prompts: [{ id: "${PROMPT_ID}", path: "${PROMPT_PATH}", kind: "${PROMPT_KIND}" }],
      tools: [{ name: "lookup", schema: "${SCHEMA}", side_effects: "safe-live" }],
    },
    env: {
      BASE: "zqbase", METHOD: "zqpost", PATH_: "zqpath", TEXT: "zqtext", NUMBER: "918273", KEY: "zqkey", ANSWER: "answer_at",
      HEADER: "zqheader", LOGIN: "zqlogin", ID_HEADER: "X-Zqident", HC_METHOD: "ZQHEALTH", HC_PATH: "zqhcpath",
      TOOL: "zqtool", FIELD: "zqfield", RESULT: "zqresult", GROUP: "zqgroup", CLARIFY: "zqclarify",
      SESSION_HEADER: "X-Zqsession", CORRELATION: "zqcorr", STORE: join(tmp, "zqstore.jsonl"),
      APP_NAME: "zqapp", APP_REPO: "zqrepo", APP_ACCESS: "zqaccess", APP_PIN: "zqpin", STATE_AT: "zqstate", ACCESS: "zqlevel",
      CONCURRENCY: "zqconc", OLD_SESSION: "zqold", STREAMING: "zqstreaming", SAMPLING: "zqsampling", SEED: "zqseed",
      RESET: "zqreset", SNAPSHOT: "zqsnapshot", ORACLE: "zqoracle", ORACLE_ENV: "zqoenv", ORACLE_RO: "zqoro", ORACLE_P: "zqop",
      PROMPT_ID: "zqpid", PROMPT_PATH: "zqppath", PROMPT_KIND: "zqpkind", SCHEMA: "zqschema",
    },
    own: ["ANSWER", "CORRELATION"],
  },
  "a stream read by a data path, no session id where declared, and spans of another convention": {
    adapter: {
      invocation: {
        endpoint: "${ENDPOINT}", request_body: "${WHOLE_BODY}", response_body: '{"text": "<answer>"}', response_format: "sse",
        sse: { protocol: "data-path", text_path: "${TEXT_PATH}", done: "${DONE}" },
        route_from_response: "${ROUTE_AT}",
        conversation: { style: "server-id", session_from: { body: "${NO_SESSION}" } },
      },
      traces: { ...TRACED, convention: "${CONVENTION}", correlation: "${ALL_CORRELATION}", location: null },
    },
    env: {
      ENDPOINT: "POST /zqwhole", WHOLE_BODY: '{"s": "<session>", "zqbody": 1, "message": "<user turn>"}', TEXT_PATH: "zqdelta.t", DONE: "ZQDONE",
      ROUTE_AT: "zqrouteat", NO_SESSION: "zqnosession", CONVENTION: "zqconvention", ALL_CORRELATION: "response-field:zqall",
    },
  },
  "tool calls read from the reply, at a path that holds none": {
    adapter: {
      invocation: { endpoint: "POST /ask", request_body: '{"message": "<user turn>"}', route_from_status: { "200": "${ROUTE}" } },
      traces: { source: "response", convention: "gen_ai", correlation: "none", tool_calls_path: "${CALLS_AT}" },
    },
    env: { CALLS_AT: "zqcalls", ROUTE: "zqroute" },
  },
  "a URL the client refuses": {
    adapter: { invocation: { endpoint: "POST /${BAD_PATH}", request_body: '{"message": "<user turn>"}' } },
    env: { BAD_PATH: "zq bad" },
  },
  "a redirect that is not followed": {
    adapter: { invocation: { base_url: `${base}/\${BASE}`, endpoint: "${METHOD} /away", request_body: '{"message": "<user turn>"}' } },
    env: { BASE: "zqbase", METHOD: "ZQPOST" },
  },
});

/** Settings no scenario fills from a variable, and why none can be recorded wrongly. */
const NOT_FILLED = new Map<string, string>([
  // One of evalup's own fixed words, or pre-flight refuses it: the word is recorded (recorded(), and the test below).
  ...["invocation.mode", "invocation.response_format", "invocation.sse.protocol", "invocation.conversation.style",
    "invocation.conversation.memory", "traces.source"].map((k): [string, string] => [k, "evalup's word"]),
  // Refused with a ${REF}: a number, a flag or a name written out, or a block evalup takes literally.
  ...["schema_version", "adapter_version", "invocation.timeout_s", "invocation.rate_limit", "invocation.conversation.turn_delay_s",
    "invocation.conversation.history", "invocation.exec", "invocation.auth.type", "invocation.auth.token_env", "invocation.auth.cookie_env",
    "invocation.entrypoint", "invocation.health_check.expect_status", "traces.mapping_shim", "traces.completeness", "environment.kind",
    "environment.safe_to_attack", "tools.name", "tools.side_effects", "data.may_contain_pii", "data.judge_may_see_production_data"]
    .map((k): [string, string] => [k, "never text a run records"]),
]);

/** Every setting's dotted path; a block whose keys the user chooses is one setting. */
function settings(spec: KeySpec, at = ""): string[] {
  return spec.keys.flatMap((key) => {
    const inner = spec.blocks?.[key] ?? spec.lists?.[key];
    const path = at ? `${at}.${key}` : key;
    return NOT_FILLED.has(path) || inner === undefined ? [path] : settings(inner, path);
  });
}

/** The strings of a parsed document, each with its path; a dict's keys are strings of it too. */
function* strings(node: unknown, path = "$"): Generator<[string, string]> {
  if (node instanceof PyDict) {
    for (const [key, value] of node) {
      yield [path, String(key)];
      yield* strings(value, `${path}.${String(key)}`);
    }
  } else if (Array.isArray(node)) for (const value of node) yield* strings(value, path);
  else if (node !== null) yield [path, typeof node === "string" ? node : dumps(node)];
}

function filesUnder(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).filter((f) => statSync(join(dir, f)).isFile());
}

/** Where `text` holds one of the values, as "<name>: <where>"; letter case aside, since a method is upper-cased. */
function found(text: string, env: Env): string[] {
  const docs: unknown[] = [];
  try {
    docs.push(loads(text));
  } catch {
    for (const line of text.split("\n")) {
      try {
        docs.push(loads(line));
      } catch {
        docs.push(line);
      }
    }
  }
  const out = new Set<string>();
  for (const doc of docs) {
    for (const [path, said] of strings(doc)) {
      for (const [name, value] of Object.entries(env)) if (said.toLowerCase().includes(value.toLowerCase())) out.add(`${path} (${name})`);
    }
  }
  return [...out];
}

describe("a setting written as ${NAME}", () => {
  const fx = runnerFixture();
  let app: FakeApp;
  let store = "";
  const reply: Responder = (path, body) => {
    if (path.endsWith("/away")) return [307, pd({}), { Location: `${path}/x` }];
    if (path.endsWith("/go")) return [308, pd({}), { Location: path.replace(/\/go$/, "/v2") }];
    if (body instanceof PyDict && body.get("message") === "off") return [404, pd({ message: "no" }), {}];
    const traceId = crypto.randomUUID().replaceAll("-", "");
    if (store) {
      writeFileSync(store, dumps(otlp([span(traceId, "a".repeat(16), "invoke_agent", "units", { end: 9 })])) + "\n", { flag: "a" });
    }
    if (body instanceof PyDict && body.get("message") === "boom") return [500, pd({ error: "down" }), {}];
    return [200, pd({ message: "ok", answer_at: "ok", zqcorr: traceId }), { "X-Zqsession": "s-1" }];
  };
  beforeEach(async () => {
    store = "";
    app = await FakeApp.start(reply, { methods: ["GET", "POST", "ZQPOST", "ZQHEALTH"] });
    const started = app;
    fx.addCleanup(() => started.close());
  });

  /** The adapter of a scenario, over the fixtures'. */
  function adapterOf({ adapter }: Scenario): PyDict<unknown> {
    const { invocation, ...rest } = adapter;
    const out = makeAdapter(app.baseUrl, { schema_version: 1, environment: { kind: "mocked" }, ...rest });
    for (const [key, value] of Object.entries(invocation as object)) setIn(out, "invocation", key, pd(value));
    return out;
  }

  const cases = (): unknown[] => [
    makeCase("c-ok"), makeCase("c-boom", { input: { messages: [{ role: "user", content: "boom" }] } }),
    makeCase("c-route", { expect: { route: "billing" } }), makeCase("c-result", { expect: { result: { scalar: 7 } } }),
    makeCase("c-tools", { expect: { tools: { subset: ["lookup"] } } }), makeCase("c-skip", { category: "injection" }),
    makeCase("c-who", { identity: { user: "u1" } }),
    makeCase("c-talk", { input: { turns: [{ user: "hello" }, { user: "again" }] } }),
  ];

  const planOf = (adapter: PyDict<unknown>): PyDict<unknown> => makePlan(fx.state, app.baseUrl, cases(), {
    adapter, k: 2, mode: "regression", run_id: "regression-20260908T120000Z",
    execution: { timeout_s: 5, max_attempts: 2, backoff_s: [0], infra_rate_abort: 1, insecure_tls: false },
  });

  const RUN = "regression-20260908T120000Z";

  /** Dry run, probe, run, resume, verify, gate, pin and a conversation: everything each printed, by its name. */
  async function everything(adapter: PyDict<unknown>, env: Env): Promise<Record<string, RunResult>> {
    const out = fx.outDir(RUN);
    const plan = join(fx.tmp, "plan.json");
    const file = join(fx.state, "adapter.json");
    const scenario = join(fx.state, "simulations", "s-1.json");
    writeFileSync(plan, dumps(planOf(adapter)));
    writeFileSync(file, dumps(adapter));
    mkdirSync(join(fx.state, "simulations"), { recursive: true });
    writeFileSync(scenario, dumps(pd({ schema_version: 1, id: "s-1", persona: "customer", input: { turns: [{ user: "hello" }, { user: "again" },
      { simulate: { goal: "g", persona: "Terse.", facts: {}, never_reveal: [], max_turns: 2, done_when: "d" } }] } })));
    const said: Record<string, RunResult> = {};
    const go = async (name: string, script: string, ...argv: string[]): Promise<void> => {
      said[name] = await run([...bunArgv(join(SCRIPTS, script)), ...argv], { env: { EVAL_USER_ID: "1", ...env } });
    };
    await go("dry-run", "run_cases.ts", "--plan", plan, "--out", out, "--dry-run");
    await go("probe", "run_cases.ts", "--probe", "--adapter", file, "--message", "hello");
    await go("run", "run_cases.ts", "--plan", plan, "--out", out);
    rmSync(join(out, "cases", "c-ok", "verdict.json"), { force: true });
    await go("resume", "run_cases.ts", "--plan", plan, "--out", out, "--resume");
    await go("verify", "run_cases.ts", "--verify", out);
    await go("gate", "gate.ts", out);
    await go("gate --baseline", "gate.ts", out, "--baseline", out);
    await go("pin", "pin_baseline.ts", out);
    await go("cost", "score_cost.ts", out, "-o", join(out, "cost.json"));
    await go("page", "build_review_viewer.ts", out, "-o", join(out, "review.html"));
    if ((adapter.get("invocation") as PyDict<unknown>).has("conversation")) {
      await go("conversation", "converse.ts", "start", "--adapter", file, "--scenario", scenario, "--session", join(fx.state, "simulations", "runs", "x"));
    }
    return said;
  }

  for (const name of Object.keys(scenarios("", ""))) {
    test(`its value is in no file and no output: ${name}`, async () => {
      const scenario = scenarios(app.baseUrl, fx.tmp)[name] as Scenario;
      store = scenario.env.STORE ?? "";
      if (store) writeFileSync(store, "");
      const said = await everything(adapterOf(scenario), scenario.env);
      const codes = ["dry-run", "run", "resume", "verify"].map((cmd) => `${cmd}: ${said[cmd]?.code}, ${said[cmd]?.stdout.slice(0, 300)}`);
      expect(codes.filter((line) => !/: 0, /.test(line))).toEqual([]);
      const leaks: string[] = [];
      for (const [cmd, { stdout, stderr }] of Object.entries(said)) {
        // The baseline here is the run itself, which gate refuses; that is not this test's.
        for (const at of [...found(stdout, scenario.env), ...found(stderr, scenario.env)]) leaks.push(`${cmd}=> ${at}`);
      }
      for (const file of filesUnder(fx.state)) {
        if (file === "adapter.json") continue;
        const text = readFileSync(join(fx.state, file), "utf8");
        for (const at of found(text, scenario.env)) leaks.push(`${file}: ${at}`);
      }
      // The app's own reply is kept as it came: in response.json, and in the page built from it.
      const own = (at: string): boolean => (scenario.own ?? []).some((v) => at.endsWith(`response.json: $.body (${v})`) || at.startsWith("reports/") && at.endsWith(`review.html: $ (${v})`));
      expect(leaks.filter((at) => !own(at))).toEqual([]);
    }, 120_000);
  }

  test("every adapter setting is in a scenario, or is one no value can be recorded from", () => {
    const filled = new Set<string>();
    const walk = (node: unknown, path: string): void => {
      if (typeof node === "string" && node.includes("${")) filled.add(path);
      else if (Array.isArray(node)) for (const x of node) walk(x, path);
      else if (typeof node === "object" && node !== null) for (const [k, v] of Object.entries(node)) walk(v, path ? `${path}.${k}` : k);
    };
    for (const { adapter } of Object.values(scenarios("", ""))) walk(adapter, "");
    const isFilled = (path: string): boolean => [...filled].some((f) => f === path || f.startsWith(`${path}.`));
    expect(settings(ADAPTER_SPEC).filter((path) => !NOT_FILLED.has(path) && !isFilled(path))).toEqual([]);
  });

  test("the app gets the values, and a record with them put back is the literal adapter's record", async () => {
    const scenario = scenarios(app.baseUrl, fx.tmp)["a trace store, a declared health check and a server's session id"] as Scenario;
    store = scenario.env.STORE as string;
    writeFileSync(store, "");
    const fill = (text: string): string => text.replace(/\$\{([A-Z_]+)\}/g, (_, name: string) => scenario.env[name] ?? "?");
    const env = { env: { ...scenario.env } };
    const readAll = (): Record<string, string> => {
      const out = fx.outDir(RUN);
      const volatile = (text: string): string => text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, "<time>").replace(/"latency_s": [\d.e-]+/g, '"latency_s": 0')
        .replace(/[0-9a-f]{32}/g, "<id>").replace(/"(plan_)?sha256": "[^"]*"/g, "").replace(/evalup-run-\w+/g, "<scratch>");
      return Object.fromEntries(filesUnder(out).filter((f) => /manifest\.yaml|request\.json|verdict\.json|routing_re/.test(f)).sort()
        .map((f) => [f, volatile(readFileSync(join(out, f), "utf8"))]));
    };
    const written = adapterOf(scenario);
    expect((await fx.invoke(planOf(written), env))[0]).toBe(0);
    const calls = app.calls.map((c) => [c.path, dumps(c.body), c.headers.get("X-Team") ?? null, c.headers.get("X-User-Id") ?? null]);
    expect(calls[0]).toEqual(["/zqbase/zqhcpath", "{}", "zqheader", "zqlogin"]);
    expect(calls[1]).toEqual(["/zqbase/zqpath", '{"message": "how many?", "t": "a zqtext", "n": 918273, "zqkey": 1}', "zqheader", "zqlogin"]);
    expect(app.calls.some((c) => c.headers.get("X-Zqident") === "u1")).toBe(true);
    const recorded = readAll();
    expect(getIn(fx.read("..", RUN, "manifest.yaml"), "traces", "correlation")).toBe("response-field:${CORRELATION}");
    expect(getIn(fx.read("..", RUN, "cases", "c-who", "request.json"), "headers_sent", "${ID_HEADER}")).toBe("u1");
    expect(getIn(fx.read("..", RUN, "cases", "c-ok", "request.json"), "body"))
      .toEqual(loads('{"message": "how many?", "t": "a ${TEXT}", "n": "${NUMBER}", "${KEY}": 1}'));

    // The same adapter with the values written out: its record is as it ever was. A login stays a reference.
    rmSync(fx.outDir(RUN), { recursive: true });
    const literal = loads(fill(dumps(written))) as PyDict<unknown>;
    setIn(literal, "invocation", "auth", getIn(written, "invocation", "auth"));
    setIn(literal, "invocation", "request_body", fill(String(getIn(written, "invocation", "request_body"))));
    setIn(literal, "invocation", "headers", getIn(written, "invocation", "headers"));
    expect((await fx.invoke(planOf(literal), env))[0]).toBe(0);
    const plain = readAll();
    expect(Object.keys(recorded)).toEqual(Object.keys(plain));
    for (const [file, text] of Object.entries(plain)) {
      // A number written as ${NAME} is recorded as text, a method as the adapter spells it, and a regex error in general terms.
      const same = (t: string): string => fill(t).replaceAll('"918273"', "918273").replaceAll('"zqpost"', '"ZQPOST"')
        .replace(/not a valid regex[^"]*/g, "not a valid regex");
      expect([file, same(recorded[file] as string)]).toEqual([file, same(text)]);
    }
  }, 120_000);

  test("a short or common value changes no literal text of the record", async () => {
    const plan = makePlan(fx.state, app.baseUrl);
    setIn(plan, "adapter", "invocation", "request_body", '{"case": "<case id>", "message": "<user turn>", "a": "a ${ONE}", "locale": "a-a"}');
    const [rc] = await fx.invoke(plan, { env: { ONE: "a" } });
    expect(rc).toBe(0);
    expect(app.calls.at(-1)?.body).toEqual(loads('{"case": "c-0001", "message": "how many?", "a": "a a", "locale": "a-a"}'));
    const request = fx.read("cases", "c-0001", "request.json");
    expect(getIn(request, "body")).toEqual(loads('{"case": "c-0001", "message": "how many?", "a": "a ${ONE}", "locale": "a-a"}'));
    expect(getIn(request, "url")).toBe(`${app.baseUrl}/api/chat/ask`);
  });

  test("a body template keeps its shape where a ${REF} stands outside a string", () => {
    for (const [text, want] of [
      ['{"n": ${N}, "s": "${S}", "l": [${A}, 1]}', '{"n": "${N}", "s": "${S}", "l": ["${A}", 1]}'],
      ['{"n": 1${N}, "q": "\\"${N}"}', '{"n": "1${N}", "q": "\\"${N}"}'],
      ["${ALL}", '"${ALL}"'],
    ] as const) expect(writtenTemplate(text)).toEqual(loads(want));
    expect(writtenTemplate('{"n": 1 ${REST}')).toBe('{"n": 1 ${REST}'); // no JSON without the value: kept whole
  });

  test("a route the suite names is recorded by its name, and still passes", async () => {
    const plan = makePlan(fx.state, app.baseUrl, [makeCase("c-0001", { expect: { route: "units" } }), makeCase("c-0002", { expect: { route: "billing" } })]);
    setIn(plan, "adapter", "invocation", "route_from_status", pd({ "200": "${ROUTE}" }));
    expect((await fx.invoke(plan, { env: { ROUTE: "units" } }))[0]).toBe(0);
    const row = (id: string): unknown[] => [getIn(fx.read("cases", id, "verdict.json"), "layers", "routing", "verdict"),
      getIn(fx.read("cases", id, "verdict.json"), "layers", "routing", "row", "observed")];
    expect([row("c-0001"), row("c-0002")]).toEqual([["pass", "units"], ["fail", "units"]]);
    // One no case names is recorded as the adapter writes it, in the report too, and fails as it did.
    rmSync(fx.outDir(), { recursive: true });
    expect((await fx.invoke(plan, { env: { ROUTE: "zqroute" } }))[0]).toBe(0);
    expect([row("c-0001"), row("c-0002")]).toEqual([["fail", "${ROUTE}"], ["fail", "${ROUTE}"]]);
    expect(dumps(getIn(fx.read("routing_report.json"), "spurious_labels", "labels"))).toBe('["${ROUTE}"]');
  });

  test("the plan's out-of-scope route is the suite's name too: the routing report keeps its oos block", async () => {
    const off = { input: { messages: [{ role: "user", content: "off" }] }, expect: { route: "billing" } };
    const report = async (map: Record<string, string>): Promise<string> => {
      rmSync(fx.outDir(), { recursive: true, force: true });
      const plan = makePlan(fx.state, app.baseUrl, [makeCase("c-0001", { expect: { route: "billing" } }), makeCase("c-0002", off)],
        { scoring: { oos_route: "refusal" } });
      setIn(plan, "adapter", "invocation", "route_from_status", pd(map));
      expect((await fx.invoke(plan, { env: { OOS: "refusal" } }))[0]).toBe(0);
      expect(readFileSync(join(fx.outDir(), "run.log"), "utf8")).not.toContain("skipped_flag");
      return dumps(fx.read("routing_report.json"));
    };
    const literal = await report({ "200": "billing", "404": "refusal" });
    expect(literal).toContain('"oos"');
    expect(await report({ "200": "billing", "404": "${OOS}" })).toBe(literal);
  }, 60_000);

  test("a route only a turn of a conversation names is recorded by its name", async () => {
    const turns = (first: object, last: object, more: object = {}): unknown => makeCase("t-0001",
      { input: { turns: [{ user: "hello", expect: first }, { user: "again" }] }, expect: last, ...more });
    for (const [name, case_] of [
      ["a turn's route", turns({ route: "units" }, {})],
      ["a turn's acceptable route", turns({ route: "billing", route_acceptable: ["units"] }, {})],
      ["every turn's route", turns({}, {}, { every_turn: { route: "units" } })],
    ] as const) {
      rmSync(fx.outDir(), { recursive: true, force: true });
      const plan = makePlan(fx.state, app.baseUrl, [case_]);
      setIn(plan, "adapter", "invocation", "conversation", pd({ style: "client-id" }));
      setIn(plan, "adapter", "invocation", "route_from_status", pd({ "200": "${ROUTE}" }));
      expect([name, (await fx.invoke(plan, { env: { ROUTE: "units" } }))[0]]).toEqual([name, 0]);
      const routing = getIn(fx.read("cases", "t-0001", "turns", "1", "verdict.json"), "layers", "routing");
      expect([name, getIn(routing, "verdict"), getIn(routing, "row", "observed")]).toEqual([name, "pass", "units"]);
    }
  }, 60_000);

  test("a redirect's URL is recorded without a value that is percent-encoded in the URL", async () => {
    for (const value of ["zq%20acme", "zq%2Facme"]) {
      for (const [where, invocation, want] of [
        ["base_url", { base_url: `${app.baseUrl}/\${V}`, endpoint: "POST /go" }, `${app.baseUrl}/\${V}/v2`],
        ["endpoint", { endpoint: "POST /\${V}/go" }, `${app.baseUrl}/\${V}/v2`],
      ] as const) {
        rmSync(fx.outDir(), { recursive: true, force: true });
        const adapter = makeAdapter(app.baseUrl);
        for (const [key, text] of Object.entries(invocation)) setIn(adapter, "invocation", key, text);
        const file = join(fx.tmp, "adapter.json");
        writeFileSync(file, dumps(adapter));
        // A login of one character would itself be put back in the URL's host, as it is without this change.
        const env = { env: { V: value, EVAL_USER_ID: "evaluser77" } };
        await fx.invoke(makePlan(fx.state, app.baseUrl, null, { adapter }), env);
        const probe = await run([...cli(RUNNER), "--probe", "--adapter", file, "--message", "hello"], env);
        const response = fx.read("cases", "c-0001", "response.json");
        const leaks = [dumps(response), probe.stdout, probe.stderr].flatMap((text) => found(text, { V: value, DECODED: decodeURIComponent(value) }));
        expect([value, where, leaks]).toEqual([value, where, []]);
        expect([value, where, (getIn(response, "redirects") as PyDict<unknown>[]).map((r) => r.get("url"))]).toEqual([value, where, [want]]);
      }
    }
  }, 120_000);

  test("an identity_map header name from a variable that is no header name is refused, the variable named and its value unshown", async () => {
    for (const value of ["X-Zqq\nfoo", "X-Zqq foo", "X-Zq\u0125"]) {
      const adapter = makeAdapter(app.baseUrl);
      setIn(adapter, "invocation", "identity_map", pd({ user: "${ID_HEADER}" }));
      const file = join(fx.tmp, "adapter.json");
      writeFileSync(file, dumps(adapter));
      const plan = makePlan(fx.state, app.baseUrl, [makeCase("c-0001", { identity: { user: "u1" } })], { adapter });
      const env = { env: { ID_HEADER: value, EVAL_USER_ID: "1" } };
      const answers = [
        (await fx.invoke(plan, env))[2], (await fx.invoke(plan, { ...env, extraArgv: ["--dry-run"] }))[2],
        await run([...cli(RUNNER), "--probe", "--adapter", file, "--message", "hi"], env),
      ];
      for (const { code, stdout, stderr } of answers) {
        expect([value, code]).toEqual([value, 3]);
        expect(stdout).toContain("adapter.invocation.identity_map.user is not a valid header name: it holds ${ID_HEADER}, whose value is not shown");
        expect((stdout + stderr).toLowerCase()).not.toContain("zq");
      }
      expect([app.calls.length, existsSync(fx.outDir())]).toEqual([0, false]);
    }
    // A header name it can be is sent, and one written out is checked as it ever was.
    const plan = makePlan(fx.state, app.baseUrl, [makeCase("c-0001", { identity: { user: "u1" } })]);
    setIn(plan, "adapter", "invocation", "identity_map", pd({ user: "${ID_HEADER}" }));
    expect((await fx.invoke(plan, { env: { ID_HEADER: "X-Zqident" } }))[0]).toBe(0);
    expect(app.calls.at(-1)?.headers.get("X-Zqident")).toBe("u1");
  }, 60_000);

  test("a resumed run from before counts its recorded route under the label the new rows have", async () => {
    const plan = makePlan(fx.state, app.baseUrl, [makeCase("c-0001", { expect: { route: "billing" } }), makeCase("c-0002", { expect: { route: "billing" } })]);
    setIn(plan, "adapter", "invocation", "route_from_status", pd({ "200": "${ROUTE}" }));
    const env = { env: { ROUTE: "zqroute" } };
    expect((await fx.invoke(plan, env))[0]).toBe(0);
    const at = join(fx.outDir(), "cases", "c-0001", "verdict.json");
    const verdict = loads(readFileSync(at, "utf8"));
    setIn(verdict, "layers", "routing", "row", "observed", "zqroute"); // as a run before this change recorded it
    writeFileSync(at, dumps(verdict));
    rmSync(join(fx.outDir(), "cases", "c-0002"), { recursive: true });
    expect((await fx.invoke(plan, { ...env, extraArgv: ["--resume"] }))[0]).toBe(0);
    expect(dumps(getIn(fx.read("routing_report.json"), "spurious_labels", "labels"))).toBe('["${ROUTE}"]');
    expect(getIn(fx.read("cases", "c-0001", "verdict.json"), "layers", "routing", "row", "observed")).toBe("zqroute"); // its file is not rewritten
    // With another value in the variable now, the row is not known to be this setting's: counted as it is.
    rmSync(join(fx.outDir(), "cases", "c-0002"), { recursive: true });
    expect((await fx.invoke(plan, { env: { ROUTE: "zqother" }, extraArgv: ["--resume"] }))[0]).toBe(0);
    expect(dumps(getIn(fx.read("routing_report.json"), "spurious_labels", "labels"))).toBe('["${ROUTE}", "zqroute"]');
  }, 60_000);

  test("evalup's own fixed words are recorded as the word in force, and any other value is refused unshown", async () => {
    const words: [string[], string][] = [
      [["invocation", "mode"], "http"], [["invocation", "response_format"], "json"], [["traces", "source"], "view-only"],
      [["invocation", "conversation", "style"], "client-id"], [["invocation", "conversation", "memory"], "session"],
    ];
    const plan = makePlan(fx.state, app.baseUrl);
    setIn(plan, "adapter", "invocation", "conversation", pd({}));
    const env: Env = {};
    words.forEach(([path, word], i) => {
      env[`W${i}`] = word;
      setIn(plan, "adapter", ...path, `\${W${i}}`);
    });
    expect((await fx.invoke(plan, { env }))[0]).toBe(0);
    const manifest = fx.read("manifest.yaml");
    for (const [path, word] of words) expect([path, getIn(manifest, ...path.slice(path[1] === "conversation" ? 1 : 0))]).toEqual([path, word]);
    for (const [i, [path]] of words.entries()) {
      plan.set("run_id", `smoke-2026091${i}T120000Z`);
      const [rc, , proc] = await fx.invoke(plan, { env: { ...env, [`W${i}`]: "zqsecret" } });
      expect([path, rc, (proc.stdout + proc.stderr).includes("zqsecret")]).toEqual([path, 3, false]);
    }
  });

  test("a run directory from before, with the values in its manifest, resumes, verifies and is a baseline", async () => {
    const plan = makePlan(fx.state, app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")], { mode: "regression", run_id: RUN });
    setIn(plan, "adapter", "traces", "correlation", "${CORRELATION}");
    setIn(plan, "adapter", "invocation", "endpoint", "${METHOD} /api/chat/ask");
    const env = { env: { CORRELATION: "none", METHOD: "POST" } };
    const out = fx.outDir(RUN);
    expect((await fx.invoke(plan, env))[0]).toBe(0);
    const old = (): void => {
      const manifest = loads(readFileSync(join(out, "manifest.yaml"), "utf8"));
      setIn(manifest, "traces", "correlation", "none");
      writeFileSync(join(out, "manifest.yaml"), dumps(manifest));
      for (const id of ["c-0001", "c-0002"]) {
        const at = join(out, "cases", id, "request.json");
        if (!existsSync(at)) continue;
        const request = loads(readFileSync(at, "utf8"));
        setIn(request, "method", "POST");
        writeFileSync(at, dumps(request));
      }
    };
    rmSync(join(out, "cases", "c-0002"), { recursive: true });
    old();
    expect((await fx.invoke(plan, { ...env, extraArgv: ["--resume"] }))[0]).toBe(0);
    expect(getIn(fx.read("..", RUN, "cases", "c-0001", "request.json"), "method")).toBe("POST"); // adopted as it is
    old();
    expect((await run([...cli(RUNNER), "--verify", out])).code).toBe(0);
    const later = "regression-20260909T120000Z";
    plan.set("run_id", later);
    expect((await fx.invoke(plan, env))[0]).toBe(0);
    const gate = await run([...bunArgv(join(SCRIPTS, "gate.ts")), fx.outDir(later), "--baseline", out]);
    expect([gate.code, gate.stderr]).toEqual([0, ""]);
    // And a changed plan is still another run.
    setIn(plan, "adapter", "traces", "correlation", "${OTHER}");
    const [rc, payload] = await fx.invoke(plan, { env: { ...env.env, OTHER: "none" }, extraArgv: ["--resume"] });
    expect(rc).toBe(2);
    expect(getIn(payload, "error")).toContain("plan changed since");
  }, 60_000);
});

describe("a request placeholder in the URL", () => {
  const fx = runnerFixture();

  test("is refused in base_url and health_check.path before any request, wherever the adapter is used", async () => {
    const scenario = join(fx.tmp, "s-1.json");
    writeFileSync(scenario, dumps(pd({ schema_version: 1, id: "s-1", persona: "customer", input: { turns: [{ user: "hello" },
      { simulate: { goal: "g", persona: "Terse.", facts: {}, never_reveal: [], max_turns: 2, done_when: "d" } }] } })));
    for (const [field, set] of [
      ["base_url", (a: PyDict<unknown>) => setIn(a, "invocation", "base_url", `${fx.app.baseUrl}/<session>`)],
      ["base_url", (a: PyDict<unknown>) => setIn(a, "invocation", "base_url", "http://${HOST}")],
      ["health_check.path", (a: PyDict<unknown>) => setIn(a, "invocation", "health_check", pd({ path: "/s/<uuid>?u=<persona>" }))],
    ] as const) {
      const adapter = makeAdapter(fx.app.baseUrl);
      setIn(adapter, "invocation", "conversation", pd({ style: "client-id" }));
      set(adapter);
      const env = { env: { HOST: "zqhost.invalid/<session>", EVAL_USER_ID: "1" } };
      const file = join(fx.tmp, "adapter.json");
      writeFileSync(file, dumps(adapter));
      const plan = makePlan(fx.state, fx.app.baseUrl, null, { adapter });
      const answers = [
        (await fx.invoke(plan, env))[2], (await fx.invoke(plan, { ...env, extraArgv: ["--dry-run"] }))[2],
        await run([...cli(RUNNER), "--probe", "--adapter", file, "--message", "hi"], env),
        await run([...bunArgv(join(SCRIPTS, "converse.ts")), "start", "--adapter", file, "--scenario", scenario, "--session",
          join(fx.state, "simulations", "runs", "x")], env),
      ];
      const marker = field === "base_url" ? "<session>" : "<uuid>, <persona>";
      for (const { code, stdout } of answers) {
        expect([field, code]).toEqual([field, 3]);
        expect(stdout).toContain(`adapter.invocation.${field} contains ${marker}, and nothing is filled in there`);
        expect(stdout).not.toContain("zqhost");
      }
      expect([fx.app.calls.length, existsSync(fx.outDir())]).toEqual([0, false]);
    }
    // A resume too: the plan is the run's own, and its variable now holds one.
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "base_url", `${fx.app.baseUrl}/\${PART}`);
    expect((await fx.invoke(plan, { env: { PART: "v1" } }))[0]).toBe(0);
    const before = fx.app.calls.length;
    const [rc, payload] = await fx.invoke(plan, { env: { PART: "<uuid>" }, extraArgv: ["--resume"] });
    expect([rc, fx.app.calls.length]).toEqual([3, before]);
    expect(getIn(payload, "error")).toContain("base_url contains <uuid>");
  });

  test("text that only looks like one is sent as it is", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "base_url", `${fx.app.baseUrl}/session`);
    setIn(plan, "adapter", "invocation", "health_check", pd({ path: "/uuid?x=<tag>" }));
    expect((await fx.invoke(plan))[0]).toBe(0);
    expect(fx.app.calls.map((c) => c.path)).toEqual(["/session/uuid?x=<tag>", "/session/api/chat/ask"]);
  });
});
