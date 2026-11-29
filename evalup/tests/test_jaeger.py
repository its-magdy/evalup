#!/usr/bin/env python3
"""traces.source: jaeger (#39) -- the runner reads each case's trace from a
Jaeger query service, by the trace id the app's response declared.

A stub Jaeger serves api_v3's `GET /api/v3/traces/<id>` from what the stub
app "exported", and only after a delay, as a real exporter -> collector ->
Jaeger path does. The runner is driven as a real subprocess, as in
test_run_cases.py, whose fixtures this module borrows.

Run: python3 -m unittest discover -s tests -v   (from the plugin root)
"""
import json
import os
import pathlib
import socket
import sys
import threading
import time
import unittest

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
        if not path.startswith(PREFIX):
            return 404, {"error": {"httpCode": 404, "message": "no route"}}, {}
        trace_id = path[len(PREFIX):]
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

    def test_a_query_service_without_api_v3_is_named_in_the_refusal(self):
        """A v1-only host (or the OTLP port) 404s every api_v3 path, which
        reads as "not there yet": the exit 3 says what else it can be."""
        def v1_only(path, body, headers):
            return 404, {"errors": [{"code": 404, "msg": "not found"}]}, {}
        v1 = FakeApp(v1_only)
        self.addCleanup(v1.close)
        rc, payload, _ = self.invoke(
            self.jaeger_plan(location=v1.base_url, max_wait_s=1))
        self.assertEqual(rc, 3)
        self.assertIn("without api_v3", payload["error"])
        self.assertIn("docs/traces-jaeger.md", payload["error"])

    def test_a_dry_run_queries_no_store(self):
        rc, _, proc = self.invoke(self.jaeger_plan(), extra_argv=["--dry-run"])
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.jaeger.requests, 0)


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
                     '{"error": {"code": 5, "message": "trace not found"}}'):
            with self.subTest(body=body):
                self.assertEqual(_jaeger.parse(body), [])

    def test_any_other_error_or_shape_raises(self):
        for body in ('{"error": {"httpCode": 500, "message": "storage down"}}',
                     '{"result": {"resourceSpans": 3}}', "not json", "[1]"):
            with self.subTest(body=body), \
                    self.assertRaises(_jaeger.JaegerError):
                _jaeger.parse(body)

    def test_location_checks(self):
        self.assertIsNone(_jaeger.location_error("http://localhost:16686"))
        self.assertIsNone(_jaeger.location_error("https://jaeger.example/q/"))
        for bad in (None, "", "file:///tmp/x", "localhost:16686",
                    "http://h:1/?a=b"):
            with self.subTest(location=bad):
                self.assertIsNotNone(_jaeger.location_error(bad))

    def test_the_id_is_quoted_into_the_path(self):
        self.assertEqual(_jaeger.trace_url("http://h:1/", "a/b"),
                         "http://h:1/api/v3/traces/a%2Fb")


if __name__ == "__main__":
    unittest.main()
