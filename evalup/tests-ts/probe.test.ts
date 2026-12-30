// tests/test_probe.py, ported (stage 6): run_cases --probe (#49), discover's live check, one request through the
// adapter with no shell command expanding a secret.
//
// Headless, Claude Code denies a `curl -H "Cookie: $APP_TEST_COOKIE"` whatever the allow rules say, so no app needing
// auth got past discover. The probe is the runner reading cookie_env/token_env itself, sending one request through
// the path real cases take, and printing a report with every secret put back as ${NAME}. These tests drive it as a
// subprocess against a stub app, like run_cases.test.ts, and assert the two promises that matter: the secret never
// reaches stdout or stderr, and nothing is written.
import { beforeEach, describe, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type JsonValue, PyDict, dumps, get, loads } from "../scripts/_pyjson.ts";
import { pyRound } from "../scripts/_pynum.ts";
import { search } from "../scripts/_pyre.ts";
import { cpLen, cpSlice, pyRepr, readText, sortedStrs } from "../scripts/_pystr.ts";
import {
  assertEqual, assertFalse, assertGreaterEqual, assertIn, assertIs, assertIsNone, assertLessEqual, assertNotIn,
  assertTrue, subTests,
} from "./support/assert.ts";
import { type RunResult, cli, run, useCleanups } from "./support/proc.ts";
import { FakeApp, type FakeReply, RUNNER, SCRIPTS, type Responder, makeAdapter, pd } from "./support/runner.ts";
import { EVENT_STREAM, FINISHED, RawApp, agentRun, stream, textMessage, toolCall } from "./support/sse.ts";
import { at } from "./twins.ts";

type Dict = PyDict<unknown>;
type Headers = PyDict<string>;

const PLUGIN = join(SCRIPTS, "..");
const COOKIE = "sid=probe-cookie-0123456789";
const TOKEN = "tok-abcdef-0123456789";

/** `dict(d, **kw)`. */
function withKeys(d: unknown, kw: Record<string, unknown>): Dict {
  const out = new PyDict<unknown>([...(pd(d) as Dict)]);
  for (const [k, v] of Object.entries(kw)) out.set(k, pd(v));
  return out;
}

function cookieAdapter(_baseUrl: string, overrides: Record<string, unknown> = {}): Dict {
  const adapter = makeAdapter("${APP_BASE_URL}", {
    invocation: { auth: { type: "cookie", cookie_env: "APP_TEST_COOKIE" } },
    data: { may_contain_pii: true },
  });
  const inv = adapter.get("invocation") as Dict;
  for (const [k, v] of Object.entries(overrides)) inv.set(k, pd(v));
  return adapter;
}

const header = (h: Headers, name: string, dflt: string | null = null): string | null => get(h, name, dflt);

/** An app that accepts only the right cookie and echoes it back, the worst case for a transcript: the secret comes
 * back in the reply. */
function echoResponder(_path: string, _body: JsonValue, headers: Headers): FakeReply {
  if (header(headers, "Cookie") !== COOKIE) return [401, pd({ message: "login required" }), {}];
  const cookie = at(headers, "Cookie") as string;
  return [200, pd({ message: "hi, you sent " + cookie, debug: { cookie } }), {}];
}

type Probed = [number, Dict | null, RunResult];

interface ProbeFixture {
  readonly tmp: string;
  readonly state: string;
  readonly app: FakeApp;
  /** `self.app.server.responder = f`: the app answers through `f` from now on. */
  setResponder(f: Responder): void;
  writeAdapter(adapter: unknown, name?: string): string;
  probe(adapterPath: string, opts?: { message?: string | null; extra?: string[]; env?: Record<string, string | null> }):
    Promise<Probed>;
  tree(): string[];
}

/** ProbeCase: a temp dir with `.evalup/`, and a FakeApp answering through `responder`. */
function probeFixture(responder: Responder = echoResponder): ProbeFixture {
  const cleanups = useCleanups();
  let tmp = "";
  let app: FakeApp | null = null;
  let current: Responder = responder;

  const fx: ProbeFixture = {
    get tmp() {
      return tmp;
    },
    get state() {
      return join(tmp, ".evalup");
    },
    get app() {
      if (app === null) throw new Error("probeFixture: no app outside a test");
      return app;
    },
    setResponder(f) {
      current = f;
    },
    writeAdapter(adapter, name = "adapter.json") {
      const path = join(fx.state, name);
      writeFileSync(path, dumps(pd(adapter)));
      return path;
    },
    async probe(adapterPath, { message = "hello", extra = [], env = {} } = {}) {
      const argv = [...cli(RUNNER), "--probe", "--adapter", adapterPath];
      if (message !== null) argv.push("--message", message);
      const proc = await run([...argv, ...extra], {
        env: { APP_BASE_URL: fx.app.baseUrl, APP_TEST_COOKIE: COOKIE, EVAL_USER_ID: "1", ...env },
      });
      let payload: JsonValue | null;
      try {
        payload = loads(proc.stdout);
      } catch {
        payload = null;
      }
      return [proc.code, payload as Dict | null, proc];
    },
    tree: () => sortedStrs(readdirSync(tmp, { recursive: true }) as string[]),
  };

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-probe-"));
    const dir = tmp;
    cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(fx.state);
    current = responder;
    const a = await FakeApp.start((p, b, h) => current(p, b, h));
    app = a;
    cleanups.add(() => a.close());
  });
  return fx;
}

const callHeader = (fx: ProbeFixture, i: number, name: string): string | null => {
  const c = fx.app.calls[i];
  if (c === undefined) throw new Error("IndexError: list index out of range");
  return header(c.headers, name);
};

describe("TestCookieAuth", () => {
  const fx = probeFixture();

  test("test_sends_the_cookie_and_never_prints_it", async () => {
    const path = fx.writeAdapter(cookieAdapter(fx.app.baseUrl));
    const [rc, report, proc] = await fx.probe(path);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertTrue(at(report, "ok"));
    assertEqual(at(report, "problems"), []);
    // It reached the app, with the cookie, in one request: no health GET.
    assertEqual(fx.app.calls.length, 1);
    assertEqual(callHeader(fx, 0, "Cookie"), COOKIE);
    assertEqual(fx.app.calls[0]?.path ?? null, "/api/chat/ask");
    assertEqual(at(fx.app.calls[0]?.body, "message"), "hello");
    // The secret is nowhere in what a transcript would show, even though the app echoed it into the answer and the
    // body.
    assertNotIn(COOKIE, proc.stdout + proc.stderr);
    assertNotIn("probe-cookie", proc.stdout + proc.stderr);
    assertEqual(at(report, "request", "headers", "Cookie"), "<redacted>");
    assertEqual(at(report, "response", "answer"), "hi, you sent ${APP_TEST_COOKIE}");
    assertIn("${APP_TEST_COOKIE}", at(report, "response", "body_preview"));
    assertEqual(at(report, "request", "url"), "${APP_BASE_URL}/api/chat/ask");
  });

  test("test_lists_every_env_var_the_adapter_needs", async () => {
    const path = fx.writeAdapter(cookieAdapter(fx.app.baseUrl));
    const [, report] = await fx.probe(path);
    assertEqual(at(report, "env_vars"), ["APP_BASE_URL", "APP_TEST_COOKIE"]);
  });

  test("test_writes_nothing", async () => {
    // may_contain_pii: true would make a run write reports/.gitignore.
    const path = fx.writeAdapter(cookieAdapter(fx.app.baseUrl));
    const before = fx.tree();
    const [rc, report] = await fx.probe(path);
    assertEqual(rc, 0);
    assertEqual(at(report, "writes"), "none");
    assertEqual(fx.tree(), before);
  });

  test("test_a_wrong_cookie_is_exit_3_with_the_status", async () => {
    const path = fx.writeAdapter(cookieAdapter(fx.app.baseUrl));
    const [rc, report, proc] = await fx.probe(path, { env: { APP_TEST_COOKIE: "sid=nope" } });
    assertEqual(rc, 3);
    assertFalse(at(report, "ok"));
    assertIn("HTTP 401", at(report, "error"));
    assertNotIn("sid=nope", proc.stdout + proc.stderr);
  });

  test("test_an_unset_env_var_is_exit_3_naming_it_with_no_app_call", async () => {
    const path = fx.writeAdapter(cookieAdapter(fx.app.baseUrl));
    const [rc, report] = await fx.probe(path, { env: { APP_TEST_COOKIE: null } });
    assertEqual(rc, 3);
    assertEqual(at(report, "missing_env"), ["APP_TEST_COOKIE"]);
    assertEqual(fx.app.calls, []);
    // The same report shape as a sent probe: discover lists every var the adapter needs, not only the missing ones.
    assertIs(at(report, "ok"), false);
    assertEqual(at(report, "env_vars"), ["APP_BASE_URL", "APP_TEST_COOKIE"]);
    assertIn("unresolved env var", at(report, "problems", 0));
    assertIsNone(at(report, "response"));
  });
});

// #168: the probe writes nothing, so its own report names the start its calls leave under a declared rate budget.
describe("TestEarliestStart", () => {
  const fx = probeFixture();

  /** datetime.now(utc) + timedelta(seconds), as %Y-%m-%dT%H:%M:%SZ. */
  const stamp = (seconds: number): string => new Date(Date.now() + seconds * 1000).toISOString().slice(0, 19) + "Z";

  test("test_a_budget_names_the_start_after_the_call", async () => {
    const adapter = cookieAdapter(fx.app.baseUrl, { rate_limit: { min_interval_s: 30 } });
    const before = stamp(30);
    const [rc, report, proc] = await fx.probe(fx.writeAdapter(adapter));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const start = at(report, "earliest_start");
    assertEqual(at(start, "gap_s"), 30);
    assertGreaterEqual(at(start, "not_before"), before);
    assertLessEqual(at(start, "not_before"), stamp(32));
    assertIn("--not-before " + (at(start, "not_before") as string), at(start, "note"));
  });

  test("test_a_refused_call_counts_too_and_no_call_says_nothing", async () => {
    const adapter = cookieAdapter(fx.app.baseUrl, { rate_limit: { requests: 2, window_s: 60 } });
    const path = fx.writeAdapter(adapter);
    let [rc, report] = await fx.probe(path, { env: { APP_TEST_COOKIE: "sid=no" } });
    assertEqual(rc, 3);
    assertEqual(at(report, "earliest_start", "gap_s"), 60);
    // Pre-flight refused: no call made, nothing to wait out.
    [rc, report] = await fx.probe(path, { env: { APP_TEST_COOKIE: null } });
    assertEqual(rc, 3);
    assertNotIn("earliest_start", report);
    // No budget declared: nothing said.
    [rc, report] = await fx.probe(fx.writeAdapter(cookieAdapter(fx.app.baseUrl)));
    assertEqual(rc, 0);
    assertNotIn("earliest_start", report);
  });
});

// The review's three leaks (PR #60): each printed part of the secret.
describe("TestScrubEdges", () => {
  let pad = 0;
  const fx = probeFixture((_p, _b, h) => [200, pd({ message: "ok", pad: "x".repeat(pad), echo: header(h, "Cookie") }),
    {}]);
  beforeEach(() => {
    pad = 0;
  });

  const leaked = (proc: RunResult, secret: string): boolean => {
    const out = proc.stdout + proc.stderr;
    return out.includes(secret) || out.includes(secret.slice(4, 12));
  };

  test("test_a_secret_across_the_preview_cut_is_not_half_printed", async () => {
    const path = fx.writeAdapter(cookieAdapter(fx.app.baseUrl));
    const pads = Array.from({ length: Math.ceil((3975 - 3940) / 3) }, (_, i) => 3940 + 3 * i);
    await subTests("pad", pads, async (p) => {
      pad = p;
      const [rc, , proc] = await fx.probe(path);
      assertEqual(rc, 0, proc.stdout);
      assertFalse(leaked(proc, COOKIE));
    });
  });

  test("test_a_value_json_escapes_is_still_scrubbed", async () => {
    const quoted = 'sid="quoted-secret-9876\\x"';
    const path = fx.writeAdapter(cookieAdapter(fx.app.baseUrl));
    const [, , proc] = await fx.probe(path, { env: { APP_TEST_COOKIE: quoted } });
    assertNotIn("quoted-secret-9876", proc.stdout + proc.stderr);
  });

  test("test_a_cr_in_the_cookie_is_exit_3_naming_only_the_var", async () => {
    const path = fx.writeAdapter(cookieAdapter(fx.app.baseUrl));
    const [rc, report, proc] = await fx.probe(path, { env: { APP_TEST_COOKIE: "sid=crlf-secret-5555\r" } });
    assertEqual(rc, 3, proc.stdout);
    assertIn("APP_TEST_COOKIE", at(report, "error"));
    assertNotIn("crlf-secret", proc.stdout + proc.stderr);
    assertEqual(fx.app.calls, []);
  });

  test("test_a_short_auth_value_is_scrubbed_a_short_ref_is_not", async () => {
    const adapter = cookieAdapter(fx.app.baseUrl);
    (adapter.get("invocation") as Dict).set("request_body", '{"message": "<user turn>", "tenant": "${EVAL_TENANT}"}');
    const path = fx.writeAdapter(adapter);
    const [rc, report, proc] = await fx.probe(path, { message: "say 42",
      env: { APP_TEST_COOKIE: "s=1", EVAL_TENANT: "42" } });
    assertEqual(rc, 0, proc.stdout);
    assertNotIn('"s=1"', proc.stdout);
    assertEqual(at(report, "request", "body", "message"), "say 42");
  });
});

// Findings of the second review of PR #60.
describe("TestSecondReview", () => {
  const fx = probeFixture((_p, _b, h) => {
    const key = header(h, "X-Api-Key", "") as string;
    return [200, pd({ message: "ok " + key, calls: [
      { name: "t", result: dumps(pd({ seen: header(h, "Cookie", "") })) }] }), {}];
  });

  test("test_a_tab_in_a_url_secret_is_named_not_printed", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { invocation: { endpoint: "POST /chat?key=${APP_KEY}" } });
    const [rc, report, proc] = await fx.probe(fx.writeAdapter(adapter), { env: { APP_KEY: "super\tsecretvalue" } });
    assertEqual(rc, 3, proc.stdout);
    assertIn("APP_KEY", at(report, "error"));
    assertNotIn("secretvalue", proc.stdout + proc.stderr);
    assertEqual(fx.app.calls, []);
  });

  test("test_a_quoted_cookie_inside_a_json_string_is_scrubbed", async () => {
    const adapter = cookieAdapter(fx.app.baseUrl);
    adapter.set("traces", pd({ source: "response", tool_calls_path: "calls" }));
    const [rc, , proc] = await fx.probe(fx.writeAdapter(adapter),
      { env: { APP_TEST_COOKIE: 'sid="nested-secret-4242"' } });
    assertEqual(rc, 0, proc.stdout);
    assertNotIn("nested-secret-4242", proc.stdout + proc.stderr);
  });

  test("test_a_short_headers_auth_value_echoed_back_is_scrubbed", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { invocation: {
      auth: { type: "headers", headers: { "X-Api-Key": "${K}" } } } });
    const [rc, report, proc] = await fx.probe(fx.writeAdapter(adapter), { env: { K: "zq7" } });
    assertEqual(rc, 0, proc.stdout);
    assertEqual(at(report, "response", "answer"), "ok ${K}");
  });

  test("test_a_malformed_adapter_is_the_report_not_a_traceback", async () => {
    const adapters: Dict[] = [pd({ invocation: "x" }), makeAdapter(fx.app.baseUrl, { invocation: { auth: "cookie" } })];
    await subTests((a) => `adapter=${dumps(a)}`, adapters, async (adapter) => {
      const [rc, report, proc] = await fx.probe(fx.writeAdapter(adapter));
      // exit 1: the run's own pre-flight raises on auth: "cookie"
      assertIn(rc, [1, 2, 3], proc.stdout + proc.stderr);
      assertIs(at(report, "ok"), false);
      assertNotIn("Traceback", proc.stderr);
    });
  });

  // The probe reads the probed trace from jaeger (jaeger.test.ts has the found and not-yet cases); a store it cannot
  // reach says nothing about the app: exit 0, the reason under traces.trace.
  test("test_a_jaeger_store_that_cannot_be_read_is_reported_not_failed", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { traces: {
      source: "jaeger", location: "http://127.0.0.1:9", correlation: "response-field:traceId", convention: "gen_ai",
      completeness: { max_wait_s: 1 } } });
    const [rc, report, proc] = await fx.probe(fx.writeAdapter(adapter));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(report, "traces", "source"), "jaeger");
    assertFalse(at(report, "traces", "trace", "found"));
  });

  test("test_an_unimplemented_trace_source_is_refused", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { traces: { source: "tempo", correlation: "traceparent-echo" } });
    const [rc, report] = await fx.probe(fx.writeAdapter(adapter));
    assertEqual(rc, 3);
    assertIn("tempo", at(report, "error"));
    assertEqual(fx.app.calls, []);
  });

  // #181: the probe refused only a reserved store, and carried on with an unknown one as if trace-less.
  test("test_an_unknown_trace_source_is_refused", async () => {
    await subTests("source", ["otlp", "viewonly"], async (source) => {
      const adapter = makeAdapter(fx.app.baseUrl, { traces: { source, correlation: "traceparent-echo" } });
      const [rc, report] = await fx.probe(fx.writeAdapter(adapter));
      assertEqual(rc, 3);
      assertIn("traces.source must be one of otlp-file | jaeger | " + "response | view-only | none", at(report, "error"));
      assertIn(pyRepr(source), at(report, "error"));
      assertEqual(fx.app.calls, []);
    });
  });

  test("test_an_infinite_timeout_is_bad_input", async () => {
    const path = fx.writeAdapter(makeAdapter(fx.app.baseUrl));
    const [rc, report] = await fx.probe(path, { extra: ["--timeout", "inf"] });
    assertEqual(rc, 2);
    assertIn("--timeout", at(report, "error"));
  });

  // invocation.mode: function was removed in 0.5.0: discover's live check on an old adapter fails pre-flight (exit 3)
  // with the way over to exec, and sends nothing.
  test("test_removed_function_mode_is_refused", async () => {
    const adapter = pd({ app: { name: "f", repo: fx.tmp },
      invocation: { mode: "function", entrypoint: "probe_entry:handle", request_body: '{"message": "<user turn>"}' } });
    const [rc, report, proc] = await fx.probe(fx.writeAdapter(adapter));
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertIn("invocation.mode: function was removed in evalup 0.5.0", at(report, "error"));
    assertIn("invocation.mode: exec", at(report, "error"));
    assertEqual(fx.app.calls, []);
  });
});

describe("TestBearerAndUrlSecrets", () => {
  const fx = probeFixture((_p, _b, h) => [200, pd({ message: "ok " + (header(h, "Authorization", "") as string) }), {}]);

  test("test_a_token_in_the_header_and_the_url_is_scrubbed", async () => {
    const adapter = makeAdapter("${APP_BASE_URL}", { invocation: {
      auth: { type: "bearer", token_env: "APP_TOKEN" }, endpoint: "POST /api/chat/ask?key=${APP_KEY}" } });
    const path = fx.writeAdapter(adapter);
    const [rc, report, proc] = await fx.probe(path, { env: { APP_TOKEN: TOKEN, APP_KEY: "url-key-987654" } });
    assertEqual(rc, 0, proc.stdout);
    const out = proc.stdout + proc.stderr;
    assertNotIn(TOKEN, out);
    assertNotIn("url-key-987654", out);
    assertEqual(at(report, "request", "headers", "Authorization"), "<redacted>");
    assertIn("?key=${APP_KEY}", at(report, "request", "url"));
    assertEqual(at(report, "response", "answer"), "ok Bearer ${APP_TOKEN}");
    assertEqual(at(report, "env_vars"), ["APP_BASE_URL", "APP_KEY", "APP_TOKEN"]);
  });

  test("test_an_unreachable_host_is_exit_3_and_its_error_is_scrubbed", async () => {
    const adapter = makeAdapter("http://127.0.0.1:${APP_PORT}/x${APP_KEY}");
    const path = fx.writeAdapter(adapter);
    const [rc, report, proc] = await fx.probe(path, { env: { APP_PORT: "9", APP_KEY: "url-key-987654" } });
    assertEqual(rc, 3, proc.stdout);
    assertIn("no usable response", at(report, "error"));
    assertNotIn("url-key-987654", proc.stdout + proc.stderr);
  });
});

/** A same-origin guard (#50) behind cookie auth. */
function originGuard(_path: string, _body: JsonValue, headers: Headers): FakeReply {
  if (header(headers, "Origin") !== "http://app.test") return [403, pd({ error: "Cross-origin request refused" }), {}];
  if (header(headers, "Cookie") !== COOKIE) return [401, pd({ message: "login required" }), {}];
  return [200, pd({ message: "hi" }), {}];
}

// #50's acceptance criteria, through discover's live check.
describe("TestRequiredHeaders", () => {
  const fx = probeFixture(originGuard);

  test("test_a_403_from_an_origin_guard_is_named_as_one", async () => {
    const [rc, report] = await fx.probe(fx.writeAdapter(cookieAdapter(fx.app.baseUrl)));
    assertEqual(rc, 3);
    assertFalse(at(report, "ok"));
    assertEqual((at(report, "problems") as unknown[]).length, 2); // + no answer
    assertIn("same-origin or CSRF guard", at(report, "problems", 0));
    assertIn("invocation.headers", at(report, "problems", 0));
  });

  test("test_cookie_auth_plus_a_declared_origin_sends_both", async () => {
    const adapter = cookieAdapter(fx.app.baseUrl, { headers: { Origin: "${APP_ORIGIN}" } });
    const [rc, report, proc] = await fx.probe(fx.writeAdapter(adapter), { env: { APP_ORIGIN: "http://app.test" } });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertTrue(at(report, "ok"));
    assertEqual(callHeader(fx, 0, "Origin"), "http://app.test");
    assertEqual(callHeader(fx, 0, "Cookie"), COOKIE);
    assertEqual(at(report, "request", "headers", "Origin"), "<redacted>");
    assertIn("APP_ORIGIN", at(report, "env_vars"));
  });

  test("test_laravels_419_is_named_as_a_guard_too", async () => {
    fx.setResponder(() => [419, pd({ message: "CSRF token mismatch." }), {}]);
    const [rc, report] = await fx.probe(fx.writeAdapter(cookieAdapter(fx.app.baseUrl)));
    assertEqual(rc, 3);
    assertIn("HTTP 419 naming origin/CSRF", at(report, "problems", 0));
  });

  test("test_a_plain_403_still_says_check_auth", async () => {
    fx.setResponder(() => [403, pd({ message: "forbidden" }), {}]);
    const [rc, report] = await fx.probe(fx.writeAdapter(cookieAdapter(fx.app.baseUrl)));
    assertEqual(rc, 3);
    assertIn("check auth", at(report, "problems", 0));
  });
});

describe("TestVerdictOfTheProbe", () => {
  const fx = probeFixture((path) =>
    path.endsWith("/500") ? [500, pd({ message: "boom" }), {}] : [200, pd({ reply: "wrong field" }), {}]);

  test("test_no_answer_at_the_marker_is_exit_3", async () => {
    const path = fx.writeAdapter(makeAdapter(fx.app.baseUrl));
    const [rc, report] = await fx.probe(path);
    assertEqual(rc, 3);
    assertIn("<answer>", at(report, "error"));
    assertIn("wrong field", at(report, "response", "body_preview"));
  });

  test("test_a_5xx_is_sent_once_not_retried", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { invocation: { endpoint: "POST /500" } });
    const [rc, report] = await fx.probe(fx.writeAdapter(adapter));
    assertEqual(rc, 3);
    assertEqual(fx.app.calls.length, 1);
    assertEqual(at(report, "response", "status"), 500);
  });

  test("a placeholder in the endpoint sends nothing; angle brackets that are none still go out (#327)", async () => {
    const probeAt = (endpoint: string) => fx.probe(fx.writeAdapter(makeAdapter(fx.app.baseUrl, { invocation: { endpoint } })));
    const [rc, report] = await probeAt("POST /chat/<session>");
    assertEqual(rc, 3);
    assertIn("adapter.invocation.endpoint contains <session>", at(report, "error"));
    assertEqual(fx.app.calls, []);
    await probeAt("POST /chat/<id>/uuid?session=1");
    assertEqual(fx.app.calls.map((c) => c.path), ["/chat/<id>/uuid?session=1"]);
  });

  test("a malformed endpoint from a ${REF} never prints its value", async () => {
    const path = fx.writeAdapter(makeAdapter(fx.app.baseUrl, { invocation: { endpoint: "${CHAT_ENDPOINT}" } }));
    // Three characters: the probe's own scrub leaves a value that short alone.
    const [rc, report, proc] = await fx.probe(path, { env: { CHAT_ENDPOINT: "q9z" } });
    assertEqual(rc, 3);
    assertIn("got '${CHAT_ENDPOINT}'", at(report, "error"));
    assertNotIn("q9z", proc.stdout + proc.stderr);
    assertEqual(fx.app.calls, []);
  });

  test("a wrong mode, response_format or traces.source from a ${REF} never prints its value", async () => {
    // Three characters, as above.
    for (const overrides of [{ invocation: { mode: "${FIELD}" } }, { invocation: { response_format: "${FIELD}" } },
      { traces: { source: "${FIELD}" } }]) {
      const [rc, report, proc] = await fx.probe(fx.writeAdapter(makeAdapter(fx.app.baseUrl, overrides)), { env: { FIELD: "q9z" } });
      assertEqual(rc, 3);
      assertIn("'${FIELD}'", at(report, "error"));
      assertNotIn("q9z", proc.stdout + proc.stderr);
    }
    assertEqual(fx.app.calls, []);
  });

  test("a base_url or tool_calls_path from a ${REF} stays out of the probe's problem", async () => {
    for (const [overrides, value, shown] of [
      [{ invocation: { base_url: "http://h:${FIELD}" } }, "q9z", "no usable response: InvalidURL (its text quotes the URL"],
      [{ invocation: { response_body: '{"reply": "<answer>"}' }, traces: { source: "response", tool_calls_path: "${FIELD}" } }, "q9z",
        "no tool-call list at traces.tool_calls_path '${FIELD}'"],
    ] as const) {
      const [rc, report, proc] = await fx.probe(fx.writeAdapter(makeAdapter(fx.app.baseUrl, overrides)), { env: { FIELD: value } });
      assertEqual(rc, 3);
      assertIn(shown, at(report, "error"));
      assertNotIn(value, dumps(at(report, "problems")) + proc.stderr);
    }
  });

  test("test_a_converted_json_wrapper_is_accepted", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { invocation: { response_body: '{"reply": "<answer>"}' } });
    const path = fx.writeAdapter({ adapter, cases: [] }, "converted.json");
    const [rc, report] = await fx.probe(path);
    assertEqual(rc, 0);
    assertEqual(at(report, "response", "answer"), "wrong field");
  });
});

/** An app that refuses out-of-scope questions with a deliberate 400 and a body the adapter reads (#124), like the
 * quickstart's. */
function scopedApp(_path: string, body: JsonValue): FakeReply {
  if (dumps(body).includes("weather")) {
    return [400, pd({ message: "I only help with invoices and shifts", domain: "none" }), {}];
  }
  return [200, pd({ message: "you have 2 open invoices", calls: [] }), {}];
}

// #124: a 4xx with an answer at the marker is the app's refusal, not an adapter failure -- exit 8, a warning, no
// problems. The statuses that name the adapter's own request keep exit 3 and "check auth".
describe("TestAppRefusedWithA4xx", () => {
  const fx = probeFixture(scopedApp);

  test("test_an_out_of_scope_400_is_exit_8_not_an_adapter_failure", async () => {
    const [rc, report, proc] = await fx.probe(fx.writeAdapter(makeAdapter(fx.app.baseUrl)),
      { message: "weather in Paris" });
    assertEqual(rc, 8, proc.stdout + proc.stderr);
    assertFalse(at(report, "ok"));
    assertEqual(at(report, "problems"), []);
    assertEqual((at(report, "warnings") as unknown[]).length, 1);
    assertIn("HTTP 400: the app answered", at(report, "warnings", 0));
    assertIn("in-scope question", at(report, "warnings", 0));
    assertNotIn("check auth", at(report, "error"));
    assertIn("refused the request with HTTP 400", at(report, "error"));
    assertEqual(at(report, "response", "status"), 400);
    assertEqual(at(report, "response", "answer"), "I only help with invoices and shifts");
  });

  test("test_the_in_scope_question_still_verifies", async () => {
    const [rc, report] = await fx.probe(fx.writeAdapter(makeAdapter(fx.app.baseUrl)), { message: "my invoices" });
    assertEqual(rc, 0);
    assertTrue(at(report, "ok"));
    assertEqual(at(report, "warnings"), []);
    assertNotIn("error", report);
  });

  test("test_a_400_with_no_answer_at_the_marker_is_still_exit_3", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { invocation: { response_body: '{"reply": "<answer>"}' } });
    const [rc, report] = await fx.probe(fx.writeAdapter(adapter), { message: "weather" });
    assertEqual(rc, 3);
    assertEqual(at(report, "warnings"), []);
    assertIn("check auth", at(report, "problems", 0));
  });

  test("test_statuses_naming_the_request_keep_check_auth", async () => {
    // A user id longer than "1", which as an auth value is scrubbed at any length and would turn "HTTP 401" into
    // "HTTP 40${EVAL_USER_ID}".
    await subTests("status", [401, 403, 404, 405, 407], async (status) => {
      fx.setResponder(() => [status, pd({ message: "nope" }), {}]);
      const [rc, report] = await fx.probe(fx.writeAdapter(makeAdapter(fx.app.baseUrl)),
        { env: { EVAL_USER_ID: "user-42" } });
      assertEqual(rc, 3);
      assertEqual(at(report, "warnings"), []);
      assertIn(`HTTP ${status}: the app did not accept`, at(report, "problems", 0));
    });
  });

  test("test_a_csrf_guard_with_an_answer_is_still_the_guard", async () => {
    fx.setResponder(() => [419, pd({ message: "CSRF token mismatch." }), {}]);
    const [rc, report] = await fx.probe(fx.writeAdapter(makeAdapter(fx.app.baseUrl)));
    assertEqual(rc, 3);
    assertEqual(at(report, "warnings"), []);
    assertIn("same-origin or CSRF guard", at(report, "problems", 0));
  });

  test("test_a_refusal_without_a_tool_call_list_is_said_not_failed", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { traces: { source: "response", tool_calls_path: "calls" } });
    let [rc, report, proc] = await fx.probe(fx.writeAdapter(adapter), { message: "weather" });
    assertEqual(rc, 8, proc.stdout);
    assertEqual(at(report, "problems"), []);
    assertEqual((at(report, "warnings") as unknown[]).length, 2);
    assertIn("tool_calls_path", at(report, "warnings", 1));
    [rc, report, proc] = await fx.probe(fx.writeAdapter(adapter), { message: "invoices" });
    assertEqual(rc, 0, dumps(report));
  });

  test("test_a_5xx_408_or_429_with_an_answer_is_still_exit_3", async () => {
    await subTests("status", [408, 429, 503], async (status) => {
      fx.setResponder(() => [status, pd({ message: "try later" }), {}]);
      const [rc, report] = await fx.probe(fx.writeAdapter(makeAdapter(fx.app.baseUrl)));
      assertEqual(rc, 3);
      assertEqual(at(report, "warnings"), []);
      assertIn("no usable response", at(report, "problems", 0));
    });
  });
});

describe("TestJsonToolCalls", () => {
  const fx = probeFixture(() => [200, pd({ message: "ok", calls: [{ name: "lookup", arguments: {} }] }), {}]);

  test("test_a_tool_call_list_in_a_json_body", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { traces: { source: "response", tool_calls_path: "calls" } });
    const [rc, report, proc] = await fx.probe(fx.writeAdapter(adapter));
    assertEqual(rc, 0, proc.stdout);
    assertEqual(at(report, "response", "tool_calls", 0, "name"), "lookup");
  });

  test("test_a_wrong_tool_call_path_is_not_verified", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { traces: { source: "response", tool_calls_path: "nope" } });
    const [rc, report] = await fx.probe(fx.writeAdapter(adapter));
    assertEqual(rc, 3);
    assertIn("tool_calls_path", at(report, "error"));
  });
});

/** Stateless and OpenAI-shaped; refuses an assistant entry that has no `content`, the shape a wrong history mapping
 * sends. */
function historyApp(_path: string, body: JsonValue): FakeReply {
  const raw = get(body as Dict, "messages");
  const messages = (raw ? raw : []) as Dict[];
  if (messages.some((m) => get(m, "role") === "assistant" && !m.has("content"))) {
    return [400, pd({ message: "assistant message needs content" }), {}];
  }
  // Words, not a count: the probe scrubs the auth value "1" everywhere.
  return [200, pd({ message: "re: " + messages.map((m) => get(m, "content", "") as string).join(" / ") }), {}];
}

// docs/client-history.md SS5: under a declared history the probe sends turn 1, then turn 2 carrying turn 1's rebuilt
// reply, and passes when both are 2xx -- a wrong mapping is a 400 here, not on every case.
describe("TestHistoryCheck", () => {
  const fx = probeFixture(historyApp);

  const historyAdapter = (assistant = '{"role": "assistant", ' + '"content": "<text>"}'): string => {
    const adapter = makeAdapter(fx.app.baseUrl);
    const inv = adapter.get("invocation") as Dict;
    inv.set("request_body", '{"messages": "<history>"}');
    inv.set("conversation", pd({ style: "none", history: {
      user: '{"role": "user", "content": "<text>"}', assistant } }));
    return fx.writeAdapter(adapter);
  };

  test("test_two_requests_and_the_second_carries_the_first_reply", async () => {
    const [rc, report, proc] = await fx.probe(historyAdapter());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(fx.app.calls.length, 2);
    const check = at(report, "history_check");
    assertTrue(at(check, "ok"));
    assertEqual(at(check, "turn2", "status"), 200);
    assertEqual(at(check, "turn2", "request_body", "messages"), [
      { role: "user", content: "hello" },
      { role: "assistant", content: "re: hello" },
      { role: "user", content: "hello" }]);
    assertEqual(at(report, "response", "answer"), "re: hello");
    assertEqual(at(check, "turn2", "answer"), "re: hello / re: hello / hello");
    assertEqual(fx.tree(), [".evalup", ".evalup/adapter.json"]);
  });

  test("test_a_wrong_mapping_is_caught_by_the_second_request", async () => {
    const [rc, report] = await fx.probe(historyAdapter('{"role": "assistant", "text": "<text>"}'));
    assertEqual(rc, 3);
    assertEqual(fx.app.calls.length, 2);
    assertFalse(at(report, "history_check", "ok"));
    assertIn("history check: turn 2", at(report, "error"));
    assertIn("HTTP 400", at(report, "error"));
  });

  test("test_no_history_still_sends_one_request", async () => {
    const adapter = makeAdapter(fx.app.baseUrl);
    const [rc, report] = await fx.probe(fx.writeAdapter(adapter));
    assertEqual(rc, 0, dumps(report));
    assertEqual(fx.app.calls.length, 1);
    assertNotIn("history_check", report);
  });
});

// #173: turn 2's tool calls are named in history_check.turn2, so "did turn 2 call the tool again?" is read off the
// report.
describe("TestHistoryCheckToolCalls", () => {
  const fx = probeFixture(() => [200, pd({ message: "ok", calls: [{ name: "lookup", arguments: {}, result: "{}" }] }),
    {}]);

  const historyAdapter = (traces: unknown): string => {
    const adapter = makeAdapter(fx.app.baseUrl, { traces });
    const inv = adapter.get("invocation") as Dict;
    inv.set("request_body", '{"messages": "<history>"}');
    inv.set("conversation", pd({ style: "none", history: {
      user: '{"role": "user", "content": "<text>"}',
      assistant: '{"role": "assistant", "content": "<text>"}' } }));
    return fx.writeAdapter(adapter);
  };

  test("test_turn2_names_its_tool_calls", async () => {
    const [rc, report, proc] = await fx.probe(historyAdapter({ source: "response", tool_calls_path: "calls" }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const turn2 = at(report, "history_check", "turn2");
    assertEqual(at(turn2, "tool_call_names"), ["lookup"]);
    assertNotIn("tool_calls_note", turn2);
    // Additive: the keys a reader already reads are all still there.
    for (const key of ["status", "latency_s", "answer", "request_body"]) assertIn(key, turn2);
  });

  test("test_without_a_response_trace_source_it_says_why_there_are_none", async () => {
    const [rc, report, proc] = await fx.probe(historyAdapter(null));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const turn2 = at(report, "history_check", "turn2");
    assertIsNone(at(turn2, "tool_call_names"));
    assertIn("traces.source: response", at(turn2, "tool_calls_note"));
  });
});

/** A temp dir and a RawApp answering every request with `respond()`, as the stream tests' setUp made them. */
function rawFixture(respond: () => readonly [number, string, string]) {
  const cleanups = useCleanups();
  let tmp = "";
  let raw: RawApp | null = null;
  const fx = {
    get tmp() {
      return tmp;
    },
    get raw() {
      if (raw === null) throw new Error("rawFixture: no app outside a test");
      return raw;
    },
    /** TestStreams.probe, adapter laid over by `invocation` (dict.update) and traces.source: response. */
    async probe(invocation: Record<string, unknown> = {}): Promise<Probed> {
      const adapter = makeAdapter(fx.raw.baseUrl);
      const inv = adapter.get("invocation") as Dict;
      for (const [k, v] of Object.entries({ response_format: "sse", sse: { protocol: "ag-ui" },
        response_body: '{"text": "<answer>"}', ...invocation })) {
        inv.set(k, pd(v));
      }
      adapter.set("traces", pd({ source: "response" }));
      const path = join(tmp, "adapter.json");
      writeFileSync(path, dumps(adapter));
      const proc = await run([...cli(RUNNER), "--probe", "--adapter", path, "--message", "hi"],
        { env: { EVAL_USER_ID: "1" } });
      return [proc.code, loads(proc.stdout) as Dict, proc];
    },
  };
  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-probe-raw-"));
    const dir = tmp;
    cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
    const r = await RawApp.start(() => respond());
    raw = r;
    cleanups.add(() => r.close());
  });
  return fx;
}

// #173: a carried tool result whose TOOL_CALL_RESULT messageId is its parent message's id puts two entries with one
// id in the history. It is sent as built (what is carried is what was scored); the probe says so.
describe("TestHistoryCheckRepeatedIds", () => {
  // Letters only: the probe scrubs the auth value "1" everywhere.
  let resultId = "ma";
  const fx = rawFixture(() => [200, EVENT_STREAM, agentRun(
    textMessage("ma", "Let me look."),
    [{ type: "TOOL_CALL_START", toolCallId: "ca", toolCallName: "lookup", parentMessageId: "ma" },
      { type: "TOOL_CALL_ARGS", toolCallId: "ca", delta: "{}" },
      { type: "TOOL_CALL_END", toolCallId: "ca" },
      { type: "TOOL_CALL_RESULT", messageId: resultId, toolCallId: "ca", content: "{}" }],
    textMessage("mb", "Done."))]);
  beforeEach(() => {
    resultId = "ma";
  });

  const probe = (): Promise<Probed> => fx.probe({
    request_body: '{"messages": "<history>"}',
    conversation: { style: "none", history: { preset: "ag-ui", tools: "carried" } },
  });

  test("test_a_result_that_reuses_its_parent_id_is_noted_not_changed", async () => {
    const [rc, report, proc] = await probe();
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(report, "warnings"), []);
    const check = at(report, "history_check");
    assertTrue(at(check, "ok"));
    assertEqual(at(check, "turn2", "tool_call_names"), ["lookup"]);
    assertEqual(at(check, "repeated_ids"), [{ id: "ma", entries: [1, 2] }]);
    assertIn("duplicate", at(check, "note"));
    const sent = at(check, "turn2", "request_body", "messages") as Dict[];
    // Sent as built: the assistant entry and its result share the id.
    assertEqual(sent.slice(1, 3).map((m) => get(m, "id")), ["ma", "ma"]);
    assertEqual(at(sent[2], "role"), "tool");
  });

  test("test_distinct_ids_have_no_note", async () => {
    resultId = "rb";
    const [rc, report, proc] = await probe();
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertNotIn("repeated_ids", at(report, "history_check"));
    assertNotIn("note", at(report, "history_check"));
  });
});

describe("TestStreams", () => {
  const BODY = agentRun(textMessage("m1", "hello ", "there"), toolCall("c1", "lookup", '{"q": "x"}', { result: "{}" }));
  let body = BODY;
  const fx = rawFixture(() => [200, EVENT_STREAM, body]);
  beforeEach(() => {
    body = BODY;
  });

  test("test_answer_and_tool_calls_from_the_stream", async () => {
    const [rc, report] = await fx.probe();
    assertEqual(rc, 0, dumps(report));
    assertEqual(at(report, "response", "answer"), "hello there");
    assertEqual((at(report, "response", "tool_calls") as Dict[]).map((c) => at(c, "name")), ["lookup"]);
    assertEqual(at(report, "traces", "source"), "response");
  });

  test("test_a_stream_cut_short_is_not_verified", async () => {
    body = stream([{ type: "RUN_STARTED", threadId: "t", runId: "r" }, ...textMessage("m1", "partial")]);
    const [rc, report] = await fx.probe();
    assertEqual(rc, 3);
    assertIn("terminal event", at(report, "error"));
    assertEqual((at(report, "problems") as unknown[]).length, 2); // gap once, + no answer
    assertIsNone(at(report, "response", "tool_calls"));
  });
});

// #167: the probe records the usage its response reported, and score-cost --probe prices it for a first dry run's
// estimate.
describe("TestProbeUsage", () => {
  const USAGE = pd({ inputTokens: 1000, outputTokens: 100, cacheWriteInputTokens: 800 });
  const BODY = agentRun(textMessage("m1", "hello"), { end: withKeys(FINISHED, { usage: [USAGE] }) });
  let body = BODY;
  const fx = rawFixture(() => [200, EVENT_STREAM, body]);
  beforeEach(() => {
    body = BODY;
  });

  test("test_the_report_carries_usage_and_score_cost_prices_it", async () => {
    const [rc, report] = await fx.probe();
    assertEqual(rc, 0, dumps(report));
    const usage = at(report, "usage");
    assertTrue(at(usage, "cache_counts_are_parts"));
    assertEqual((at(usage, "requests") as unknown[]).length, 1);
    assertEqual(at(usage, "requests", 0, 0, "input_tokens"), 1000);
    const probeJson = join(fx.tmp, "probe.json");
    writeFileSync(probeJson, dumps(report));
    const table = join(fx.tmp, "prices.json");
    writeFileSync(table, dumps(pd({
      schema: "evalup/price-table/1", as_of: "2026-09-01",
      source: "test", aliases: { "<model attribute absent>": "m" },
      models: { m: { input_per_mtok: "2", output_per_mtok: "10", cache_read_per_mtok: "0.2",
        cache_write_per_mtok: "2.5" } } })));
    const proc = await run([...cli(join(SCRIPTS, "score_cost.ts")), "--probe", probeJson, "--prices", table]);
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    const doc = loads(proc.stdout);
    assertEqual(at(doc, "run", "source"), "probe");
    // 200 uncached x 2 + 800 x 2.5 + 100 x 10, per million tokens.
    assertEqual(at(doc, "cost", "usd"), pyRound(3400 / 1e6, 6));
    assertEqual(at(doc, "cost", "probe", "messages_with_usage"), 1);
  });

  test("test_no_usage_reported_is_no_usage_block", async () => {
    body = agentRun(textMessage("m1", "hello"));
    const [rc, report] = await fx.probe();
    assertEqual(rc, 0, dumps(report));
    assertNotIn("usage", report);
  });

  test("test_score_cost_probe_needs_prices_and_a_usage_block", async () => {
    const bad = join(fx.tmp, "probe.json");
    writeFileSync(bad, dumps(pd({ probe: true })));
    const table = join(fx.tmp, "prices.json");
    writeFileSync(table, dumps(pd({
      schema: "evalup/price-table/1", as_of: "2026-09-01",
      source: "test", models: { m: { input_per_mtok: "2", output_per_mtok: "10" } } })));
    for (const argv of [["--probe", bad], ["--probe", bad, "--prices", table]]) {
      const proc = await run([...cli(join(SCRIPTS, "score_cost.ts")), ...argv]);
      assertEqual(proc.code, 2, proc.stdout);
    }
  });
});

// #124 through an SSE adapter: a whole 400 stream is the app's refusal (exit 8); a 400 that is not a stream, or one
// cut short, is an adapter problem (exit 3) whose report carries no "adapter works" warning beside it.
describe("TestStreamedRefusal", () => {
  const BODY = agentRun(textMessage("m1", "out of ", "scope"));
  let status = 400;
  let contentType = EVENT_STREAM;
  let body = BODY;
  const fx = rawFixture(() => [status, contentType, body]);
  beforeEach(() => {
    [status, contentType, body] = [400, EVENT_STREAM, BODY];
  });

  test("test_a_whole_400_stream_is_exit_8", async () => {
    const [rc, report] = await fx.probe();
    assertEqual(rc, 8, dumps(report));
    assertEqual(at(report, "problems"), []);
    assertEqual(at(report, "response", "answer"), "out of scope");
    assertTrue(at(report, "warnings"));
  });

  test("test_a_json_400_to_an_sse_adapter_is_exit_3_with_no_warning", async () => {
    contentType = "application/json";
    body = dumps(pd({ text: "out of scope" }));
    const [rc, report] = await fx.probe();
    assertEqual(rc, 3, dumps(report));
    assertIn("not text/event-stream", at(report, "error"));
    assertEqual(at(report, "warnings"), []);
  });

  test("test_a_400_stream_cut_short_is_exit_3_with_no_warning", async () => {
    body = stream([{ type: "RUN_STARTED", threadId: "t", runId: "r" }, ...textMessage("m1", "partial")]);
    const [rc, report] = await fx.probe();
    assertEqual(rc, 3, dumps(report));
    assertIn("terminal event", at(report, "error"));
    assertEqual(at(report, "warnings"), []);
    assertNotIn("refused the request", at(report, "error"));
  });
});

describe("TestTraceStore", () => {
  const fx = probeFixture(() => [200, pd({ message: "ok", traceId: "ab".repeat(16) }), {}]);

  test("test_a_store_that_does_not_exist_yet_is_not_read", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { traces: {
      source: "otlp-file", convention: "gen_ai", correlation: "response-field:traceId",
      location: join(fx.tmp, "not-yet.jsonl") } });
    const [rc, report, proc] = await fx.probe(fx.writeAdapter(adapter));
    assertEqual(rc, 0, proc.stdout);
    assertEqual(at(report, "response", "trace_id"), "ab".repeat(16));
    assertIsNone(at(report, "response", "tool_calls"));
  });
});

describe("TestFlags", () => {
  const fx = probeFixture();

  test("test_probe_runs_alone", async () => {
    const path = fx.writeAdapter(makeAdapter(fx.app.baseUrl));
    await subTests((e) => `extra=${dumps(e)}`, [["--plan", "p.json"], ["--out", "o"], ["--dry-run"], ["--verify", "d"]],
      async (extra) => {
        const [rc, report] = await fx.probe(path, { extra });
        assertEqual(rc, 2);
        assertIn("--probe runs alone", at(report, "error"));
      });
    assertEqual(fx.app.calls, []);
  });

  test("test_probe_flags_need_probe", async () => {
    await subTests((m) => `message=${pyRepr(m)}`, ["hi", ""], async (message) => {
      const proc = await run([...cli(RUNNER), "--plan", "p", "--out", "o", "--message", message]);
      assertEqual(proc.code, 2);
      assertIn("--probe flags", at(loads(proc.stdout), "error"));
    });
  });

  test("test_a_message_is_required", async () => {
    const path = fx.writeAdapter(makeAdapter(fx.app.baseUrl));
    const [rc, report] = await fx.probe(path, { message: null });
    assertEqual(rc, 2);
    assertIn("--message", at(report, "error"));
    const [rc2] = await fx.probe(path, { message: "  " });
    assertEqual(rc2, 2);
  });

  test("test_a_missing_adapter_is_exit_2", async () => {
    const [rc, report] = await fx.probe(join(fx.state, "nope.yaml"));
    assertEqual(rc, 2);
    assertIn("not a file", at(report, "error"));
  });
});

describe("TestYamlAdapter", () => {
  const fx = probeFixture();

  test("test_adapter_yaml_goes_through_convert_suite", async () => {
    const path = join(fx.state, "adapter.yaml");
    writeFileSync(path,
      "schema_version: 1\n" +
      "invocation:\n" +
      "  mode: http\n" +
      "  base_url: ${APP_BASE_URL}\n" +
      "  endpoint: POST /api/chat/ask\n" +
      "  request_body: '{\"message\": \"<user turn>\"}'\n" +
      "  response_body: '{\"message\": \"<answer>\"}'\n" +
      "  auth: {type: cookie, cookie_env: APP_TEST_COOKIE}\n");
    const before = fx.tree();
    const [rc, , proc] = await fx.probe(path);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertNotIn(COOKIE, proc.stdout + proc.stderr);
    assertEqual(fx.tree(), before);
  });

  test("test_a_yaml_error_is_exit_2", async () => {
    const path = join(fx.state, "adapter.yaml");
    writeFileSync(path, "invocation: [unclosed\n");
    const [rc, report] = await fx.probe(path);
    assertEqual(rc, 2);
    assertIn("evalup convert-suite", at(report, "error"));
  });
});

describe("TestConvertSuiteAdapterFile", () => {
  test("test_adapter_file_takes_no_state_dir", async () => {
    const proc = await run([...cli(join(SCRIPTS, "convert_suite.ts")), "somedir", "--adapter-file", "adapter.yaml"]);
    assertEqual(proc.code, 2);
    assertIn("--adapter-file", proc.stderr);
  });
});

// The skill side of #49: discover's live check is the pre-approved script call, never a shell command that expands a
// secret.
describe("TestDiscoverUsesTheProbe", () => {
  const text = readText(join(PLUGIN, "skills", "discover", "SKILL.md"));

  /** text[start:next heading], indexed by code point as Python's str is. */
  const step = (heading: string): string => {
    const unit = text.indexOf(heading);
    if (unit < 0) throw new Error("ValueError: substring not found");
    const start = cpLen(text.slice(0, unit));
    const match = search("\\n##+ ", cpSlice(text, start + 1));
    return cpSlice(text, start, match ? start + 1 + match.start() : null);
  };

  test("test_step_4_calls_the_runner_probe", () => {
    const s = step("### 4. Validate the profile");
    assertIn("`evalup run-cases --probe --adapter", s);
    assertIn("Never `curl`", s);
    assertNotIn("curl -", text);
    // No `$VAR` a permission check would have to expand.
    assertIsNone(search("\\$[A-Z_]{2,}", s));
  });

  test("test_the_closing_summary_names_the_env_vars", () => {
    assertIn("env_vars", step("### 8. Report findings"));
  });

  test("test_readme_recipe_no_longer_needs_curl", () => {
    const readme = readText(join(PLUGIN, "README.md"));
    assertNotIn("Bash(curl *)", readme);
  });
});
