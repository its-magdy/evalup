// traces.source: jaeger (#39) -- the runner reads each case's trace from a Jaeger query service, by the trace id
// the app's response declared.
//
// TestJaegerParse is in-process, on scripts/_jaeger.ts. The other classes drive the runner as a real subprocess
// (stage 6, lane 1: ported from tests/test_jaeger.py, deleted): a stub Jaeger serves api_v3's
// `GET /api/v3/traces/<id>` from what the stub app "exported", and only after a delay, as a real exporter ->
// collector -> Jaeger path does.
import { beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { basename, join } from "node:path";

import { JaegerError, locationError, parse, spanCount, traceUrl } from "../scripts/_jaeger.ts";
import { type JsonValue, PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { Runner } from "../scripts/run_cases.ts";
import { getIn, setIn } from "./fixtures/lane1-util.ts";
import {
  assertEqual, assertFalse, assertIn, assertLess, assertNotIn, assertTrue, subTests,
} from "./support/assert.ts";
import { type RunResult, cli, run } from "./support/proc.ts";
import {
  FakeApp, type FakeReply, RUNNER, type RunnerFixture, makeCase, makePlan, otlp, pd, runnerFixture, span,
} from "./support/runner.ts";

describe("TestJaegerParse", () => {
  const SPAN = loads(`{"traceId": "${"ab".repeat(16)}", "spanId": "${"cd".repeat(8)}", "name": "x"}`);

  const chunk = (n: number): string =>
    dumps(loads(`{"result": {"resourceSpans": [{"scopeSpans": [{"spans": ${dumps(Array(n).fill(SPAN))}}]}]}}`));

  test("test_one_object", () => {
    expect(spanCount(parse(chunk(2)))).toBe(2);
  });

  test("test_streamed_chunks_are_all_kept", () => {
    const body = chunk(1) + "\n" + chunk(2) + "\n";
    expect(spanCount(parse(body))).toBe(3);
  });

  test("test_not_found_is_no_spans_not_an_error", () => {
    for (const body of [
      '{"error": {"httpCode": 404, "message": "No traces found"}}',
      '{"error": {"grpcCode": 5, "message": "trace not found"}}',
      '{"error": {"code": 5, "message": "trace not found"}}',
    ]) {
      expect(parse(body)).toEqual([]);
    }
  });

  test("test_any_other_error_or_shape_raises", () => {
    for (const body of [
      '{"error": {"httpCode": 500, "message": "storage down"}}',
      '{"result": {"resourceSpans": 3}}',
      "not json",
      "[1]",
    ]) {
      expect(() => parse(body)).toThrow(JaegerError);
    }
  });

  test("test_malformed_shapes_count_as_no_spans", () => {
    expect(spanCount(loads('[1, {"scopeSpans": 3}, {"scopeSpans": [{"spans": 4}, 5]}]') as JsonValue[])).toBe(0);
    expect(spanCount("x")).toBe(0);
  });

  test("test_location_checks", () => {
    expect(locationError("http://localhost:16686")).toBeNull();
    expect(locationError("https://jaeger.example/q/")).toBeNull();
    for (const bad of [
      null,
      "",
      "file:///tmp/x",
      "localhost:16686",
      "http://h:1/?a=b",
      "http://localhost:1668x",
      "http://[::1:16686",
    ]) {
      expect(locationError(bad)).not.toBeNull();
    }
  });

  test("test_the_id_is_quoted_into_the_path", () => {
    expect(traceUrl("http://h:1/", "a/b")).toBe("http://h:1/api/v3/traces/a%2Fb");
  });
});

const PREFIX = "/api/v3/traces/";

/** time.time(). */
const now = (): number => Date.now() / 1000;

type Spans = PyDict<unknown>[];
type JResponder = (path: string, body: JsonValue, headers: PyDict<string>) => FakeReply;

/** StubJaeger: traces by id, visible `delayS` after the app answered. `export` and `responder` are fields a test
 * may replace, as the Python tests replaced `jaeger.export` and `jaeger.server.server.responder`. */
class StubJaeger {
  readonly delayS: number;
  readonly traces = new Map<string, [number, unknown]>(); // trace id -> (visible_at, resourceSpans)
  requests = 0;
  server!: FakeApp;
  export: (traceId: string, spans: Spans) => void = (traceId, spans) => this.realExport(traceId, spans);
  responder: JResponder = (path, body, headers) => this.respond(path, body, headers);

  constructor(delayS = 0.3) {
    this.delayS = delayS;
  }

  static async start(delayS = 0.3): Promise<StubJaeger> {
    const j = new StubJaeger(delayS);
    j.server = await FakeApp.start((path, body, headers) => j.responder(path, body, headers));
    return j;
  }

  /** StubJaeger.export, the class's own. */
  realExport(traceId: string, spans: Spans): void {
    this.traces.set(traceId, [now() + this.delayS, getIn(otlp(spans), "resourceSpans")]);
  }

  respond(path: string, _body: JsonValue, _headers: PyDict<string>): FakeReply {
    this.requests += 1;
    if (!path.includes(PREFIX)) { // a location may carry a path prefix
      return [404, pd({ error: { httpCode: 404, message: "no route" } }), {}];
    }
    const traceId = path.slice(path.indexOf(PREFIX) + PREFIX.length);
    const [visibleAt, spans] = this.traces.get(traceId) ?? [null, null];
    if (visibleAt === null || now() < visibleAt) {
      return [404, pd({ error: { httpCode: 404, message: "No traces found" } }), {}];
    }
    return [200, pd({ result: { resourceSpans: spans } }), {}];
  }

  get url(): string {
    return this.server.baseUrl;
  }

  close(): Promise<void> {
    return this.server.close();
  }
}

const TOOLS = ["list_invoices", "delete_invoice", "list_invoices"];

/** JaegerCase: RunnerCase whose app answers with a traceparent and exports the call's trace to a StubJaeger made
 * fresh for each test. `sent` holds (trace id, tool) per case call. */
interface JaegerCase {
  fx: RunnerFixture;
  readonly jaeger: StubJaeger;
  readonly sent: [string, string][];
  /** The status every case call answers with; 200 unless a test sets it. */
  status: number;
  jaegerPlan(opts?: { k?: number; location?: string | null; maxWaitS?: number }): PyDict<unknown>;
}

function jaegerCase(): JaegerCase {
  let jaeger: StubJaeger | null = null;
  let sent: [string, string][] = [];
  const responder = (path: string): FakeReply => {
    const traceId = randomBytes(16).toString("hex");
    const spans = [span(traceId, "aaaaaaaaaaaaaaa1", "invoke_agent", "units")];
    if (path !== "/health") {
      const tool = TOOLS[sent.length % TOOLS.length] as string;
      sent.push([traceId, tool]);
      spans.push(span(traceId, "aaaaaaaaaaaaaaa2", "execute_tool", tool));
    }
    (jaeger as StubJaeger).export(traceId, spans);
    return [path === "/health" ? 200 : jc.status, pd({ message: "ok" }), { traceparent: `00-${traceId}-00f067aa0ba902b7-01` }];
  };
  const fx = runnerFixture(responder);
  const jc: JaegerCase = {
    fx,
    status: 200,
    get jaeger() {
      if (jaeger === null) throw new Error("no jaeger outside a test");
      return jaeger;
    },
    get sent() {
      return sent;
    },
    jaegerPlan({ k = 1, location = null, maxWaitS = 5 } = {}) {
      const c = makeCase("c-0001");
      setIn(c, "expect", "tools", { subset: ["list_invoices"], forbidden: ["delete_invoice"] });
      const plan = makePlan(fx.state, fx.app.baseUrl, [c], { k });
      setIn(plan, "adapter", "traces", {
        source: "jaeger", convention: "gen_ai",
        correlation: "traceparent-echo",
        location: location || jc.jaeger.url,
        completeness: { quiescence_ms: 300, max_wait_s: maxWaitS },
      });
      setIn(plan, "adapter", "invocation", "health_check", { method: "POST", path: "/health", expect_status: [200] });
      setIn(plan, "capability_matrix", "trajectory", { enabled: true });
      return plan;
    },
  };
  // The app's beforeEach (registered by runnerFixture above) runs first; the stub is up before any call.
  beforeEach(async () => {
    const j = await StubJaeger.start();
    jaeger = j;
    sent = [];
    jc.status = 200;
    fx.addCleanup(() => j.close());
  });
  return jc;
}

/** Every regular file under `dir`, recursively (Path.rglob("*") filtered by is_file). */
function filesUnder(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((rel) => join(dir, rel))
    .filter((p) => statSync(p).isFile());
}

const LENIENT_UTF8 = new TextDecoder("utf-8");

describe("TestJaegerRun", () => {
  const jc = jaegerCase();
  const fx = jc.fx;

  test("test_each_repeat_is_read_from_jaeger_by_its_own_id", async () => {
    const [rc, , proc] = await fx.invoke(jc.jaegerPlan({ k: 3 }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertTrue(getIn(fx.read("manifest.yaml"), "traces", "collected"));
    await subTests((c: [number, [string, string]]) => `repeat=${c[0]}`,
      jc.sent.map((s, i): [number, [string, string]] => [i + 1, s]), ([n, [traceId, tool]]) => {
        const repeat = join(fx.outDir(), "cases", "c-0001", "repeats", String(n));
        const response = loads(readFileSync(join(repeat, "response.json"), "utf8"));
        assertEqual(getIn(response, "trace_id"), traceId);
        const trajectory = getIn(loads(readFileSync(join(repeat, "verdict.json"), "utf8")), "layers", "trajectory");
        assertEqual(getIn(trajectory, "detail", "observed"), [tool]);
      });
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual((getIn(verdict, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict")), ["pass", "fail", "pass"]);
  });

  test("test_a_call_that_failed_every_attempt_reads_no_trace_from_jaeger", async () => {
    // The failed call's trace is in Jaeger. Copied without a trajectory.json it made the run incomplete, exit 6.
    await subTests((c: [number, number]) => `status=${c[0]} k=${c[1]}`,
      [[408, 1], [500, 1], [408, 3]] as [number, number][], async ([status, k]) => {
        jc.status = status;
        rmSync(fx.outDir(), { recursive: true, force: true });
        const [rc, , proc] = await fx.invoke(jc.jaegerPlan({ k }));
        assertEqual(rc, 0, proc.stdout + proc.stderr);
        const verdict = fx.read("cases", "c-0001", "verdict.json");
        assertEqual([getIn(verdict, "verdict"), getIn(verdict, "trace", "collected")], ["infra_error", false]);
        assertIn(`the app call failed (HTTP ${status}), so its trace was not read`, getIn(verdict, "trace", "reason"));
        assertFalse(existsSync(join(fx.outDir(), "cases", "c-0001", "trace.json")));
        const checked = await run([...cli(RUNNER), "--verify", fx.outDir()]);
        assertEqual(checked.code, 0, checked.stdout + checked.stderr);
      });
  });

  test("test_a_mixed_trace_from_jaeger_never_passes_a_forbidden_tool", async () => {
    // #334, in the shape Jaeger answers: a gen_ai model span and a tool span of another convention.
    const real = jc.jaeger.export;
    jc.jaeger.export = (traceId) => {
      const tool = span(traceId, "aaaaaaaaaaaaaaa2", "execute_tool", "delete_invoice");
      tool.set("attributes", pd([{ key: "traceloop.span.kind", value: { stringValue: "tool" } }]));
      real(traceId, [span(traceId, "aaaaaaaaaaaaaaa1", "chat", "m"), tool]);
    };
    const plan = jc.jaegerPlan({ k: 3 });
    setIn(plan, "cases", 0, "expect", "tools", { forbidden: ["delete_invoice"] });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual((getIn(verdict, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict")),
      ["infra_incomplete", "infra_incomplete", "infra_incomplete"]);
    assertEqual(getIn(verdict, "verdict"), "infra_incomplete");
  });

  test("test_the_case_trace_holds_only_its_own_trace", async () => {
    const [rc, , proc] = await fx.invoke(jc.jaegerPlan({ k: 1 }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const trace = fx.read("cases", "c-0001", "trace.json");
    const ids = new Set<JsonValue>();
    for (const rs of getIn(trace, "resourceSpans") as JsonValue[]) {
      for (const ss of getIn(rs, "scopeSpans") as JsonValue[]) {
        for (const s of getIn(ss, "spans") as JsonValue[]) ids.add(getIn(s, "traceId"));
      }
    }
    assertEqual(ids, new Set([(jc.sent[0] as [string, string])[0]]));
    assertEqual(getIn(fx.read("cases", "c-0001", "trajectory.json"), "trajectory", "tool_calls", 0, "name"),
      "list_invoices");
  });

  test("test_a_trace_that_never_arrives_is_infra_incomplete", async () => {
    const jaeger = jc.jaeger;
    jaeger.export = (traceId, spans) => {
      if (spans.some((s) => s.get("name") !== "units")) return; // the case's trace is never exported
      jaeger.realExport(traceId, spans);
    };
    const [rc, , proc] = await fx.invoke(jc.jaegerPlan({ k: 1, maxWaitS: 1 }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layers = getIn(fx.read("cases", "c-0001", "verdict.json"), "layers");
    assertEqual(getIn(layers, "trajectory", "verdict"), "infra_incomplete");
    assertIn("after max_wait_s", dumps(getIn(layers, "trajectory")));
  });
});

describe("a store named by a ${NAME}", () => {
  const jc = jaegerCase();
  const fx = jc.fx;

  test("an error it gives mid-run is recorded without what the variable holds", async () => {
    const host = jc.jaeger.url.replace("http://", "");
    const jaeger = jc.jaeger;
    // Up for pre-flight's join, then failing with a text that quotes the address.
    jaeger.responder = (path, body, headers) => (jc.sent.length === 0 ? jaeger.respond(path, body, headers)
      : [200, pd({ error: { httpCode: 500, message: `dial http://${host}/ failed` } }), {}]);
    const [rc, , proc] = await fx.invoke(jc.jaegerPlan({ k: 1, maxWaitS: 1, location: "http://${JAEGER_AT}" }), { env: { JAEGER_AT: host } });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const trace = getIn(fx.read("cases", "c-0001", "verdict.json"), "trace", "reason") as string;
    expect(trace).toBe("cannot read trace store: query service error (its text quotes the URL, which is not shown)");
    expect(dumps(fx.read("cases", "c-0001", "verdict.json")) + dumps(fx.read("manifest.yaml")) + proc.stdout + proc.stderr).not.toContain(host);
  });
});

describe("TestJaegerWait", () => {
  // The quiescence wait against a store that is not settled yet.
  const jc = jaegerCase();
  const fx = jc.fx;

  test("test_a_trace_that_grew_since_the_last_poll_is_changing", async () => {
    // Two repeats awaited, the other one lost, so the wait ended at max_wait_s without a whole quiet window for this
    // trace, which was there from the first look. Still at the span count the last poll saw, it is scored and
    // flagged; grown since, or first seen by the read, it is read too, with the reason nothing may pass on it (#336).
    const traceId = "8bf92f3577b34da6a3ce929d0e0e4730";
    jc.jaeger.traces.set(traceId, [0, getIn(otlp([span(traceId, "aaaaaaaaaaaaaaa1", "invoke_agent", "units")]), "resourceSpans")]);
    for (const [polled, still] of [["1", true], ["2", false], [null, false]] as const) {
      const runner = Object.create(Runner.prototype) as Runner;
      runner.adapter = pd({ traces: { completeness: { quiescence_ms: 60000, max_wait_s: 1 } } }) as typeof runner.adapter;
      runner.traceState = pd({ source: "jaeger", collected: true, location: jc.jaeger.url });
      runner.storeLocation = jc.jaeger.url;
      const at = Date.now() / 1000;
      runner.watched = new Map([[traceId, { key: polled, since: at, at, changed: false }]]);
      const [collected, reason] = await runner.collectTrace(fx.tmp, traceId, null, pd({ quiet: false }));
      assertEqual([collected, reason, runner.unsettled, runner.changing === null], [true, null, still, still], `polled ${polled}`);
      if (!still) assertIn("still changing at max_wait_s (1 s)", runner.changing);
    }
  });

  test("test_a_trace_still_growing_at_max_wait_is_infra_incomplete_never_a_pass", async () => {
    // #336, end to end: Jaeger shows one more span of the case's trace every 0.2 s for 4 s, and the forbidden call
    // only after 5 s, well past max_wait_s (2 s). The count never stood for the 0.3 s window, so the case is not a
    // pass on what was there.
    const jaeger = jc.jaeger;
    let started: number | null = null;
    jaeger.export = (traceId, spans) => {
      if (spans.every((s) => s.get("name") === "units")) return jaeger.realExport(traceId, spans); // the health check
      started = now();
      const late = Array.from({ length: 20 }, (_, i) => span(traceId, `bbbbbbbbbbbbbb${10 + i}`, "chat", "m"));
      const forbidden = span(traceId, "ccccccccccccccc1", "execute_tool", "delete_invoice");
      jaeger.responder = (path, body, headers) => {
        if (!path.endsWith(traceId)) return jaeger.respond(path, body, headers);
        const shown = Math.min(late.length, Math.floor((now() - (started as number)) / 0.2));
        const visible = [...spans, ...late.slice(0, shown), ...(now() - (started as number) > 5 ? [forbidden] : [])];
        return [200, pd({ result: { resourceSpans: getIn(otlp(visible), "resourceSpans") } }), {}];
      };
    };
    const [rc, , proc] = await fx.invoke(jc.jaegerPlan({ k: 1, maxWaitS: 2 }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(getIn(verdict, "verdict"), "infra_incomplete");
    assertEqual([getIn(verdict, "trace", "collected"), getIn(verdict, "trace", "unsettled")], [true, true]);
    assertIn("still changing at max_wait_s (2 s)", getIn(verdict, "layers", "trajectory", "reason"));
  });

  test("test_a_span_that_lands_inside_the_window_restarts_it", async () => {
    // The root span is visible first, the tool span 0.4 s later, inside the 1 s window: the span count changed, so
    // the window restarts and the trace is read whole. Quiet on first presence would miss it.
    const jaeger = jc.jaeger;
    jaeger.export = (traceId, spans) => {
      jaeger.realExport(traceId, spans.slice(0, 1));
      if (spans.length > 1) setTimeout(() => jaeger.realExport(traceId, spans), 400);
    };
    const plan = jc.jaegerPlan({ k: 1 });
    setIn(plan, "adapter", "traces", "completeness", "quiescence_ms", 1000);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const trajectory = getIn(fx.read("cases", "c-0001", "verdict.json"), "layers", "trajectory");
    assertEqual(getIn(trajectory, "verdict"), "pass");
    assertEqual(getIn(trajectory, "detail", "observed"), ["list_invoices"]);
  });

  test("test_a_query_error_mid_wait_does_not_end_or_restart_it", async () => {
    // One 500 among the polls is no observation: the trace still scores, from the reads either side of it.
    const jaeger = jc.jaeger;
    const state = { n: 0 };
    jaeger.responder = (path, body, headers) => {
      state.n += 1;
      if (state.n === 4) return [500, pd({ error: { httpCode: 500 } }), {}];
      return jaeger.respond(path, body, headers);
    };
    const [rc, , proc] = await fx.invoke(jc.jaegerPlan({ k: 3 }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual((getIn(verdict, "repeats") as JsonValue[]).map((r) => getIn(r, "verdict")), ["pass", "fail", "pass"]);
  });
});

/** A port bound and closed again, so a connection to it is refused. */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("TestJaegerPreflight", () => {
  const jc = jaegerCase();
  const fx = jc.fx;

  test("test_a_location_that_is_not_a_url_exits_3", async () => {
    const [rc, payload] = await fx.invoke(jc.jaegerPlan({ location: "/var/tmp/x" }));
    assertEqual(rc, 3);
    assertIn("not an http(s) URL", getIn(payload, "error"));
  });

  test("test_an_unreachable_query_service_exits_3_and_says_so", async () => {
    // A closed port can be bound again by another test under --parallel (plan §5, R5): a port that answered is
    // tried again with a fresh one, at most three times; the assertions are on the last try.
    let rc = 0;
    let payload: JsonValue = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const port = await closedPort();
      [rc, payload] = await fx.invoke(jc.jaegerPlan({ location: `http://127.0.0.1:${port}` }));
      if (rc === 3 && payload instanceof PyDict && String(payload.get("error")).includes("unreachable")) break;
    }
    assertEqual(rc, 3);
    assertIn("unreachable", getIn(payload, "error"));
  });

  test("test_a_query_service_without_api_v3_is_refused_at_once", async () => {
    // A v1-only host (or another service) 404s the api_v3 path without api_v3's not-found envelope: refused on the
    // first fetch, not after waiting out max_wait_s as a trace that "did not arrive".
    const v1 = await FakeApp.start(() => [404, pd({ errors: [{ code: 404, msg: "not found" }] }), {}]);
    fx.addCleanup(() => v1.close());
    const started = now();
    const [rc, payload] = await fx.invoke(jc.jaegerPlan({ location: v1.baseUrl, maxWaitS: 20 }));
    assertEqual(rc, 3);
    assertLess(now() - started, 10);
    assertIn("no /api/v3 at this location", getIn(payload, "error"));
    assertIn("docs/traces-jaeger.md", getIn(payload, "error"));
  });

  test("test_an_api_v3_not_found_that_never_ends_still_names_the_fallback", async () => {
    // A real api_v3 that never gets the trace (spans exported elsewhere): the refusal after max_wait_s says what
    // that can mean.
    const empty = await FakeApp.start(() =>
      [404, pd({ error: { grpcCode: 5, httpCode: 404, message: "trace not found" } }), {}]);
    fx.addCleanup(() => empty.close());
    const [rc, payload] = await fx.invoke(jc.jaegerPlan({ location: empty.baseUrl, maxWaitS: 1 }));
    assertEqual(rc, 3);
    assertIn("did not arrive", getIn(payload, "error"));
    assertIn("docs/traces-jaeger.md", getIn(payload, "error"));
  });

  test("test_a_query_error_while_waiting_is_named", async () => {
    // A 503 after the first fetch: the refusal names it, not only "did not arrive".
    const calls: string[] = [];
    const down = await FakeApp.start((path) => {
      calls.push(path);
      if (calls.length === 1) return [404, pd({ error: { httpCode: 404 } }), {}];
      return [503, pd({ error: { httpCode: 503, message: "storage down" } }), {}];
    });
    fx.addCleanup(() => down.close());
    const [rc, payload] = await fx.invoke(jc.jaegerPlan({ location: down.baseUrl, maxWaitS: 1 }));
    assertEqual(rc, 3);
    assertIn("last query error", getIn(payload, "error"));
    assertIn("HTTP 503", getIn(payload, "error"));
  });

  test("test_a_dry_run_queries_no_store", async () => {
    const [rc, , proc] = await fx.invoke(jc.jaegerPlan(), { extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(jc.jaeger.requests, 0);
  });
});

/** `run_cases --probe` on `adapter`, written to <tmp>/adapter.json. EVAL_USER_ID is not "1": the probe masks env
 * values in its output. */
async function probeWith(fx: RunnerFixture, adapter: unknown): Promise<RunResult> {
  const path = join(fx.tmp, "adapter.json");
  writeFileSync(path, dumps(adapter));
  return run([...cli("run_cases"), "--probe", "--adapter", path, "--message", "hello"],
    { env: { EVAL_USER_ID: "probe-user" } });
}

describe("TestJaegerProbe", () => {
  // `run_cases --probe` under jaeger: the probed call's own trace, waited for and read once, shown as span names
  // and attribute keys.
  const jc = jaegerCase();
  const fx = jc.fx;

  const probe = async (maxWaitS = 3): Promise<[number, JsonValue, RunResult]> => {
    const proc = await probeWith(fx, getIn(jc.jaegerPlan({ maxWaitS }), "adapter"));
    return [proc.code, loads(proc.stdout), proc];
  };

  test("test_the_probed_trace_is_read_and_shown", async () => {
    const [rc, report, proc] = await probe();
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const trace = getIn(report, "traces", "trace");
    assertTrue(getIn(trace, "found"));
    assertEqual(getIn(trace, "trace_id"), (jc.sent[0] as [string, string])[0]);
    assertEqual(getIn(trace, "spans"), 2);
    const byName = new Map<JsonValue, JsonValue>();
    for (const n of getIn(trace, "names") as JsonValue[]) byName.set(getIn(n, "name"), n);
    assertIn("gen_ai.tool.name", getIn(byName.get("list_invoices"), "attribute_keys"));
  });

  test("test_a_tool_request_with_no_tool_span_is_noted", async () => {
    // #335: discover reads it on the first live trace. The same probe, `ok` and exit code either way.
    const real = jc.jaeger.export;
    const chat = (traceId: string): Spans => [span(traceId, "aaaaaaaaaaaaaaa1", "chat", "m",
      { attrs: { "gen_ai.response.finish_reasons": '["tool_calls"]' } })];
    jc.jaeger.export = (traceId) => real(traceId, chat(traceId));
    const [rc, report, proc] = await probe();
    assertEqual([rc, getIn(report, "ok")], [0, true], proc.stdout + proc.stderr);
    assertIn("holds no execute_tool span", getIn(report, "traces", "trace", "untraced_tools_note"));
    jc.jaeger.export = real;
    const [, healthy] = await probe();
    assertEqual(getIn(healthy, "traces", "trace", "untraced_tools_note"), null);
  });

  test("test_tool_spans_evalup_does_not_read_beside_ones_it_does_are_noted", async () => {
    // #334's partial mix, on discover's first live trace. The same probe, `ok` and exit code either way.
    const [, healthy] = await probe();
    assertEqual(getIn(healthy, "traces", "trace", "partly_unread_tools_note"), null);
    const real = jc.jaeger.export;
    jc.jaeger.export = (traceId) => {
      const tool = span(traceId, "aaaaaaaaaaaaaaa3", "execute_tool", "refund_order");
      tool.set("attributes", pd([{ key: "langfuse.observation.type", value: { stringValue: "tool" } }]));
      real(traceId, [span(traceId, "aaaaaaaaaaaaaaa1", "chat", "m"),
        span(traceId, "aaaaaaaaaaaaaaa2", "execute_tool", "list_invoices"), tool]);
    };
    const [rc, report, proc] = await probe();
    assertEqual([rc, getIn(report, "ok")], [0, true], proc.stdout + proc.stderr);
    const note = getIn(report, "traces", "trace", "partly_unread_tools_note");
    assertIn("1 span(s) are tool calls in a form evalup does not read (langfuse.observation.type)", note);
    assertIn("the trace's 1 execute_tool span(s)", note);
  });

  test("test_a_trace_that_never_lands_is_reported_not_failed", async () => {
    jc.jaeger.export = () => undefined;
    const [rc, report, proc] = await probe(1);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const trace = getIn(report, "traces", "trace");
    assertFalse(getIn(trace, "found"));
    assertIn("within max_wait_s (1 s)", getIn(trace, "reason"));
  });

  test("test_a_query_error_is_named", async () => {
    jc.jaeger.responder = () => [503, pd({ error: { httpCode: 503 } }), {}];
    const [rc, report, proc] = await probe(1);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertIn("HTTP 503", getIn(report, "traces", "trace", "reason"));
  });
});

/** not_http_server: a port that answers with bytes that are not HTTP (a gRPC port, say): the client reads a status
 * line that is not one. Closed in the test's clean-up. */
async function notHttpServer(fx: RunnerFixture): Promise<string> {
  const sockets = new Set<net.Socket>();
  const listener = net.createServer((conn) => {
    sockets.add(conn);
    conn.on("error", () => undefined);
    conn.on("close", () => sockets.delete(conn));
    conn.once("data", () => conn.end(Buffer.from("\x00\x00\x00\x04\x08 not http\r\n\r\n", "latin1")));
  });
  await new Promise<void>((resolve) => listener.listen({ port: 0, host: "127.0.0.1", backlog: 8 }, resolve));
  fx.addCleanup(() => new Promise<void>((resolve) => {
    for (const s of sockets) s.destroy();
    listener.close(() => resolve());
  }));
  return `http://127.0.0.1:${(listener.address() as net.AddressInfo).port}`;
}

describe("TestJaegerReadErrors", () => {
  // A store that is not HTTP, a bad URL, a malformed body, a secret in the location: an exit 3 or a reason, never a
  // traceback (#185 review).
  const jc = jaegerCase();
  const fx = jc.fx;

  test("test_a_port_that_is_not_http_exits_3_at_preflight", async () => {
    const [rc, payload, proc] = await fx.invoke(jc.jaegerPlan({ location: await notHttpServer(fx) }));
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertIn("not HTTP", getIn(payload, "error"));
    assertNotIn("Traceback", proc.stderr);
  });

  test("test_the_probe_on_a_port_that_is_not_http_still_reports_the_app", async () => {
    const adapter = getIn(jc.jaegerPlan({ location: await notHttpServer(fx), maxWaitS: 1 }), "adapter");
    const proc = await probeWith(fx, adapter);
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    const report = loads(proc.stdout);
    assertEqual(getIn(report, "response", "status"), 200);
    assertFalse(getIn(report, "traces", "trace", "found"));
  });

  test("test_a_secret_in_the_location_never_reaches_disk_or_stdout", async () => {
    const secret = "jaeger-token-4c1d";
    const plan = jc.jaegerPlan({ location: jc.jaeger.url + "/${JTOK}" });
    const [rc, , proc] = await fx.invoke(plan, { env: { JTOK: secret } });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(getIn(fx.read("manifest.yaml"), "traces", "location"), jc.jaeger.url + "/${JTOK}");
    assertNotIn(secret, proc.stdout + proc.stderr);
    await subTests((p: string) => `path=${basename(p)}`, filesUnder(fx.outDir()), (path) => {
      assertNotIn(secret, LENIENT_UTF8.decode(readFileSync(path)));
    });
  });
});
