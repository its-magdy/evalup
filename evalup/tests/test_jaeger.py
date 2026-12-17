#!/usr/bin/env python3
"""traces.source: jaeger (#39) -- the runner reads each case's trace from a
Jaeger query service, by the trace id the app's response declared.

A stub Jaeger serves api_v3's `GET /api/v3/traces/<id>` from what the stub
app "exported", and only after a delay, as a real exporter -> collector ->
Jaeger path does. The runner is driven as a real subprocess, as in
test_run_cases.py, whose fixtures this module borrows.

Run: python3 -m unittest discover -s tests -v   (from the plugin root)
"""
import contextlib
import json
import os
import pathlib
import socket
import subprocess
import sys
import threading
import time
import unittest

from _cli import cli  # noqa: E402

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from test_run_cases import (  # noqa: E402 - the shared fixtures
    SCRIPTS,
    FakeApp,
    RunnerCase,
    make_case,
    make_plan,
    otlp,
    span,
)

sys.path.insert(0, str(SCRIPTS))
import _jaeger  # noqa: E402

PREFIX = "/api/v3/traces/"


class StubJaeger:
    """Traces by id, visible `delay_s` after the app answered."""

    def __init__(self, delay_s=0.3):
        self.delay_s = delay_s
        self.traces = {}            # trace id -> (visible_at, resourceSpans)
        self.lock = threading.Lock()
        self.requests = 0
        self.server = FakeApp(self.respond)

    def export(self, trace_id, spans):
        with self.lock:
            self.traces[trace_id] = (time.time() + self.delay_s,
                                     otlp(spans)["resourceSpans"])

    def respond(self, path, body, headers):
        self.requests += 1
        if PREFIX not in path:      # a location may carry a path prefix
            return 404, {"error": {"httpCode": 404, "message": "no route"}}, {}
        trace_id = path.split(PREFIX, 1)[1]
        with self.lock:
            visible_at, spans = self.traces.get(trace_id, (None, None))
        if visible_at is None or time.time() < visible_at:
            return 404, {"error": {"httpCode": 404,
                                   "message": "No traces found"}}, {}
        return 200, {"result": {"resourceSpans": spans}}, {}

    @property
    def url(self):
        return self.server.base_url

    def close(self):
        self.server.close()


class JaegerCase(RunnerCase):
    TOOLS = ("list_invoices", "delete_invoice", "list_invoices")

    def setUp(self):
        type(self).jaeger = StubJaeger()
        type(self).sent = []
        super().setUp()
        self.addCleanup(self.jaeger.close)

    @classmethod
    def responder(cls, path, body, headers):
        trace_id = os.urandom(16).hex()
        spans = [span(trace_id, "aaaaaaaaaaaaaaa1", "invoke_agent", "units")]
        if path != "/health":
            tool = cls.TOOLS[len(cls.sent) % len(cls.TOOLS)]
            cls.sent.append((trace_id, tool))
            spans.append(span(trace_id, "aaaaaaaaaaaaaaa2", "execute_tool",
                              tool))
        cls.jaeger.export(trace_id, spans)
        return 200, {"message": "ok"}, {
            "traceparent": f"00-{trace_id}-00f067aa0ba902b7-01"}

    def jaeger_plan(self, k=1, location=None, max_wait_s=5):
        case = make_case("c-0001")
        case["expect"]["tools"] = {"subset": ["list_invoices"],
                                   "forbidden": ["delete_invoice"]}
        plan = make_plan(self.state, self.app.base_url, cases=[case], k=k)
        plan["adapter"]["traces"] = {
            "source": "jaeger", "convention": "gen_ai",
            "correlation": "traceparent-echo",
            "location": location or self.jaeger.url,
            "completeness": {"quiescence_ms": 300, "max_wait_s": max_wait_s}}
        plan["adapter"]["invocation"]["health_check"] = {
            "method": "POST", "path": "/health", "expect_status": [200]}
        plan["capability_matrix"]["trajectory"] = {"enabled": True}
        return plan


class TestJaegerRun(JaegerCase):

    def test_each_repeat_is_read_from_jaeger_by_its_own_id(self):
        rc, _, proc = self.invoke(self.jaeger_plan(k=3))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertTrue(self.read("manifest.yaml")["traces"]["collected"])
        for n, (trace_id, tool) in enumerate(self.sent, start=1):
            with self.subTest(repeat=n):
                repeat = self.out_dir() / "cases" / "c-0001" / "repeats" / str(n)
                response = json.loads((repeat / "response.json").read_text())
                self.assertEqual(response["trace_id"], trace_id)
                trajectory = json.loads((repeat / "verdict.json").read_text())[
                    "layers"]["trajectory"]
                self.assertEqual(trajectory["detail"]["observed"], [tool])
        verdict = self.read("cases", "c-0001", "verdict.json")
        self.assertEqual([r["verdict"] for r in verdict["repeats"]],
                         ["pass", "fail", "pass"])

    def test_the_case_trace_holds_only_its_own_trace(self):
        rc, _, proc = self.invoke(self.jaeger_plan(k=1))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        trace = self.read("cases", "c-0001", "trace.json")
        ids = {s["traceId"] for rs in trace["resourceSpans"]
               for ss in rs["scopeSpans"] for s in ss["spans"]}
        self.assertEqual(ids, {self.sent[0][0]})
        self.assertEqual(self.read("cases", "c-0001", "trajectory.json")[
            "trajectory"]["tool_calls"][0]["name"], "list_invoices")

    def test_a_trace_that_never_arrives_is_infra_incomplete(self):
        def lose_case_traces(trace_id, spans):
            if any(s["name"] != "units" for s in spans):
                return              # the case's trace is never exported
            StubJaeger.export(self.jaeger, trace_id, spans)
        self.jaeger.export = lose_case_traces
        rc, _, proc = self.invoke(self.jaeger_plan(k=1, max_wait_s=1))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        layers = self.read("cases", "c-0001", "verdict.json")["layers"]
        self.assertEqual(layers["trajectory"]["verdict"], "infra_incomplete")
        self.assertIn("after max_wait_s", json.dumps(layers["trajectory"]))


class TestJaegerWait(JaegerCase):
    """The quiescence wait against a store that is not settled yet."""

    def test_a_span_that_lands_inside_the_window_restarts_it(self):
        """The root span is visible first, the tool span 0.4 s later, inside
        the 1 s window: the span count changed, so the window restarts and
        the trace is read whole. Quiet on first presence would miss it."""
        def export(trace_id, spans):
            StubJaeger.export(self.jaeger, trace_id, spans[:1])
            if len(spans) > 1:
                threading.Timer(0.4, StubJaeger.export,
                                (self.jaeger, trace_id, spans)).start()
        self.jaeger.export = export
        plan = self.jaeger_plan(k=1)
        plan["adapter"]["traces"]["completeness"]["quiescence_ms"] = 1000
        rc, _, proc = self.invoke(plan)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        trajectory = self.read("cases", "c-0001", "verdict.json")[
            "layers"]["trajectory"]
        self.assertEqual(trajectory["verdict"], "pass")
        self.assertEqual(trajectory["detail"]["observed"], ["list_invoices"])

    def test_a_query_error_mid_wait_does_not_end_or_restart_it(self):
        """One 500 among the polls is no observation: the trace still
        scores, from the reads either side of it."""
        respond = self.jaeger.respond
        state = {"n": 0}

        def flaky(path, body, headers):
            state["n"] += 1
            if state["n"] == 4:
                return 500, {"error": {"httpCode": 500}}, {}
            return respond(path, body, headers)
        self.jaeger.server.server.responder = flaky
        rc, _, proc = self.invoke(self.jaeger_plan(k=3))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        verdict = self.read("cases", "c-0001", "verdict.json")
        self.assertEqual([r["verdict"] for r in verdict["repeats"]],
                         ["pass", "fail", "pass"])


class TestJaegerPreflight(JaegerCase):

    def test_a_location_that_is_not_a_url_exits_3(self):
        rc, payload, _ = self.invoke(self.jaeger_plan(location="/var/tmp/x"))
        self.assertEqual(rc, 3)
        self.assertIn("not an http(s) URL", payload["error"])

    def test_an_unreachable_query_service_exits_3_and_says_so(self):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        rc, payload, _ = self.invoke(
            self.jaeger_plan(location=f"http://127.0.0.1:{port}"))
        self.assertEqual(rc, 3)
        self.assertIn("unreachable", payload["error"])

    def test_a_query_service_without_api_v3_is_refused_at_once(self):
        """A v1-only host (or another service) 404s the api_v3 path without
        api_v3's not-found envelope: refused on the first fetch, not after
        waiting out max_wait_s as a trace that "did not arrive"."""
        def v1_only(path, body, headers):
            return 404, {"errors": [{"code": 404, "msg": "not found"}]}, {}
        v1 = FakeApp(v1_only)
        self.addCleanup(v1.close)
        started = time.time()
        rc, payload, _ = self.invoke(
            self.jaeger_plan(location=v1.base_url, max_wait_s=20))
        self.assertEqual(rc, 3)
        self.assertLess(time.time() - started, 10)
        self.assertIn("no /api/v3 at this location", payload["error"])
        self.assertIn("docs/traces-jaeger.md", payload["error"])

    def test_an_api_v3_not_found_that_never_ends_still_names_the_fallback(self):
        """A real api_v3 that never gets the trace (spans exported
        elsewhere): the refusal after max_wait_s says what that can mean."""
        def never(path, body, headers):
            return 404, {"error": {"grpcCode": 5, "httpCode": 404,
                                   "message": "trace not found"}}, {}
        empty = FakeApp(never)
        self.addCleanup(empty.close)
        rc, payload, _ = self.invoke(
            self.jaeger_plan(location=empty.base_url, max_wait_s=1))
        self.assertEqual(rc, 3)
        self.assertIn("did not arrive", payload["error"])
        self.assertIn("docs/traces-jaeger.md", payload["error"])

    def test_a_query_error_while_waiting_is_named(self):
        """A 503 after the first fetch: the refusal names it, not only "did
        not arrive"."""
        calls = []

        def flaky(path, body, headers):
            calls.append(path)
            if len(calls) == 1:
                return 404, {"error": {"httpCode": 404}}, {}
            return 503, {"error": {"httpCode": 503,
                                   "message": "storage down"}}, {}
        down = FakeApp(flaky)
        self.addCleanup(down.close)
        rc, payload, _ = self.invoke(
            self.jaeger_plan(location=down.base_url, max_wait_s=1))
        self.assertEqual(rc, 3)
        self.assertIn("last query error", payload["error"])
        self.assertIn("HTTP 503", payload["error"])

    def test_a_dry_run_queries_no_store(self):
        rc, _, proc = self.invoke(self.jaeger_plan(), extra_argv=["--dry-run"])
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.jaeger.requests, 0)


class TestJaegerProbe(JaegerCase):
    """`run_cases.py --probe` under jaeger: the probed call's own trace,
    waited for and read once, shown as span names and attribute keys."""

    def probe(self, max_wait_s=3):
        adapter = self.jaeger_plan(max_wait_s=max_wait_s)["adapter"]
        path = self.tmp / "adapter.json"
        path.write_text(json.dumps(adapter), encoding="utf-8")
        proc = subprocess.run(
            [*cli(SCRIPTS / "run_cases.py"), "--probe",
             "--adapter", str(path), "--message", "hello"],
            # Not "1": the probe masks env values in its output.
            env=dict(os.environ, EVAL_USER_ID="probe-user"),
            capture_output=True, text=True, check=False)
        return proc.returncode, json.loads(proc.stdout), proc

    def test_the_probed_trace_is_read_and_shown(self):
        rc, report, proc = self.probe()
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        trace = report["traces"]["trace"]
        self.assertTrue(trace["found"])
        self.assertEqual(trace["trace_id"], self.sent[0][0])
        self.assertEqual(trace["spans"], 2)
        by_name = {n["name"]: n for n in trace["names"]}
        self.assertIn("gen_ai.tool.name", by_name["list_invoices"][
            "attribute_keys"])

    def test_a_trace_that_never_lands_is_reported_not_failed(self):
        self.jaeger.export = lambda trace_id, spans: None
        rc, report, proc = self.probe(max_wait_s=1)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        trace = report["traces"]["trace"]
        self.assertFalse(trace["found"])
        self.assertIn("within max_wait_s (1 s)", trace["reason"])

    def test_a_query_error_is_named(self):
        self.jaeger.server.server.responder = lambda path, body, headers: (
            503, {"error": {"httpCode": 503}}, {})
        rc, report, proc = self.probe(max_wait_s=1)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertIn("HTTP 503", report["traces"]["trace"]["reason"])


def not_http_server(test):
    """A port that answers with bytes that are not HTTP (a gRPC port, say):
    http.client raises BadStatusLine, which is not an OSError."""
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(8)
    test.addCleanup(listener.close)

    def serve():
        while True:
            try:
                conn, _ = listener.accept()
            except OSError:
                return
            with conn, contextlib.suppress(OSError):
                conn.recv(65536)
                conn.sendall(b"\x00\x00\x00\x04\x08 not http\r\n\r\n")
    threading.Thread(target=serve, daemon=True).start()
    return f"http://127.0.0.1:{listener.getsockname()[1]}"


class TestJaegerReadErrors(JaegerCase):
    """A store that is not HTTP, a bad URL, a malformed body, a secret in
    the location: an exit 3 or a reason, never a traceback (#185 review)."""

    def test_a_port_that_is_not_http_exits_3_at_preflight(self):
        rc, payload, proc = self.invoke(
            self.jaeger_plan(location=not_http_server(self)))
        self.assertEqual(rc, 3, proc.stdout + proc.stderr)
        self.assertIn("not HTTP", payload["error"])
        self.assertNotIn("Traceback", proc.stderr)

    def test_the_probe_on_a_port_that_is_not_http_still_reports_the_app(self):
        adapter = self.jaeger_plan(location=not_http_server(self),
                                   max_wait_s=1)["adapter"]
        path = self.tmp / "adapter.json"
        path.write_text(json.dumps(adapter), encoding="utf-8")
        proc = subprocess.run(
            [*cli(SCRIPTS / "run_cases.py"), "--probe",
             "--adapter", str(path), "--message", "hello"],
            env=dict(os.environ, EVAL_USER_ID="probe-user"),
            capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        report = json.loads(proc.stdout)
        self.assertEqual(report["response"]["status"], 200)
        self.assertFalse(report["traces"]["trace"]["found"])

    def test_a_secret_in_the_location_never_reaches_disk_or_stdout(self):
        secret = "jaeger-token-4c1d"
        plan = self.jaeger_plan(location=self.jaeger.url + "/${JTOK}")
        rc, _, proc = self.invoke(plan, env={"JTOK": secret})
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.read("manifest.yaml")["traces"]["location"],
                         self.jaeger.url + "/${JTOK}")
        self.assertNotIn(secret, proc.stdout + proc.stderr)
        for path in self.out_dir().rglob("*"):
            if path.is_file():
                with self.subTest(path=path.name):
                    self.assertNotIn(secret, path.read_text(errors="replace"))


class TestJaegerParse(unittest.TestCase):
    """api_v3's GetTrace body, as the grpc-gateway sends it."""

    SPAN = {"traceId": "ab" * 16, "spanId": "cd" * 8, "name": "x"}

    def chunk(self, n):
        return json.dumps({"result": {"resourceSpans": [
            {"scopeSpans": [{"spans": [self.SPAN] * n}]}]}})

    def test_one_object(self):
        self.assertEqual(_jaeger.span_count(_jaeger.parse(self.chunk(2))), 2)

    def test_streamed_chunks_are_all_kept(self):
        body = self.chunk(1) + "\n" + self.chunk(2) + "\n"
        self.assertEqual(_jaeger.span_count(_jaeger.parse(body)), 3)

    def test_not_found_is_no_spans_not_an_error(self):
        for body in ('{"error": {"httpCode": 404, "message": "No traces found"}}',
                     '{"error": {"grpcCode": 5, "message": "trace not found"}}',
                     '{"error": {"code": 5, "message": "trace not found"}}'):
            with self.subTest(body=body):
                self.assertEqual(_jaeger.parse(body), [])

    def test_any_other_error_or_shape_raises(self):
        for body in ('{"error": {"httpCode": 500, "message": "storage down"}}',
                     '{"result": {"resourceSpans": 3}}', "not json", "[1]"):
            with self.subTest(body=body), \
                    self.assertRaises(_jaeger.JaegerError):
                _jaeger.parse(body)

    def test_malformed_shapes_count_as_no_spans(self):
        self.assertEqual(_jaeger.span_count(
            [1, {"scopeSpans": 3}, {"scopeSpans": [{"spans": 4}, 5]}]), 0)
        self.assertEqual(_jaeger.span_count("x"), 0)

    def test_location_checks(self):
        self.assertIsNone(_jaeger.location_error("http://localhost:16686"))
        self.assertIsNone(_jaeger.location_error("https://jaeger.example/q/"))
        for bad in (None, "", "file:///tmp/x", "localhost:16686",
                    "http://h:1/?a=b", "http://localhost:1668x",
                    "http://[::1:16686"):
            with self.subTest(location=bad):
                self.assertIsNotNone(_jaeger.location_error(bad))

    def test_the_id_is_quoted_into_the_path(self):
        self.assertEqual(_jaeger.trace_url("http://h:1/", "a/b"),
                         "http://h:1/api/v3/traces/a%2Fb")


if __name__ == "__main__":
    unittest.main()
