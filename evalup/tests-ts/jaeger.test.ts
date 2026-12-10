// tests/test_jaeger.py's in-process tests, on scripts/_jaeger.ts: TestJaegerParse, the seven tests that import
// _jaeger and call it directly. Every other class there drives run_cases as a subprocess (TestJaegerRun, Wait,
// Preflight, Probe, ReadErrors) and moves with run_cases' stage-3 commits through the oracle.
import { describe, expect, test } from "bun:test";

import { JaegerError, locationError, parse, spanCount, traceUrl } from "../scripts/_jaeger.ts";
import { type JsonValue, dumps, loads } from "../scripts/_pyjson.ts";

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
