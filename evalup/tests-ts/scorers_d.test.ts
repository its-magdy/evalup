// Ported from tests/test_scorers.py (stage 6, lane 2), part 2 of 3: TestScoreArgs to
// TestScoreRoutingOOSLabelInvariance.
// Each scorer is exercised as a real subprocess (argv, files, exit codes), because that is its actual contract
// with the run skill.
import { describe, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { type JsonValue, PyDict, PyTuple, dumps, get, loads } from "../scripts/_pyjson.ts";
import { strip } from "../scripts/_pystr.ts";
import {
  assertAlmostEqual, assertEqual, assertFalse, assertGreater, assertIn, assertIsNone, assertLess, assertNotIn,
  assertTrue, show, subTests, toPy,
} from "./support/assert.ts";
import { SCRIPTS, cli, run } from "./support/proc.ts";
import { F, type Payload, ScorerFixture, otelSpan, rep, runScript } from "./fixtures/lane2-scorer.ts";
import { at } from "./twins.ts";

describe("TestScoreArgs", () => {
  const fx = new ScorerFixture();

  test("test_value_present_and_hallucinated", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "list_invoices", args: { user: "u1" }, result: "invoices: INV-1, INV-2" },
      { name: "get_invoice", args: { invoice_id: "INV-1" } },
    ] });
    const expect = fx.writeJson("e.json", { args: {
      list_invoices: { user: "u1" },
      get_invoice: { invoice_id: "from_tool_result" } } });
    const [, out] = await runScript("score_args.py", traj, expect);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_hallucinated_arg_fails", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "list_invoices", args: {}, result: "INV-1 only" },
      { name: "get_invoice", args: { invoice_id: "INV-99" } },
    ] });
    const expect = fx.writeJson("e.json", { args: { get_invoice: { invoice_id: "from_tool_result" } } });
    const [, out] = await runScript("score_args.py", traj, expect);
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_a_value_that_ends_a_sentence_in_the_result_is_sourced", async () => {
    // #296: the full stop hid it, and a right argument was reported as possibly hallucinated.
    const verdict = async (result: unknown, value: unknown): Promise<JsonValue> => {
      const traj = fx.writeJson("t.json", { tool_calls: [
        { name: "find", args: {}, result }, { name: "get", args: { id: value } }] });
      const [, out] = await runScript("score_args.py", traj, fx.writeJson("e.json", { args: { get: { id: "from_tool_result" } } }));
      return at(out, "verdict");
    };
    assertEqual(await verdict("The invoice is INV-1042.", "INV-1042"), "pass");
    assertEqual(await verdict({ note: "Orders 300 and 1042.\nBoth open." }, [300, 1042]), "pass");
    // Still not sourced: the value is only part of a longer token there.
    for (const [result, value] of [["see INV-1042.pdf", "INV-1042"], ["total 1042.5", 1042], ["rate 3.1042.", 1042],
      ["INV-1042-B.", "INV-1042"]] as const) assertEqual(await verdict(result, value), "fail", result);
  });

  test("test_list_arg_sourced_from_scalar_field_passes", async () => {
    // unitIds=[300] is legitimate provenance from a prior result's scalar "id": 300 field: the list's serialized
    // form "[300]" never appears verbatim, so each element must be checked, not the whole list.
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "search_units", args: { search: "abha" }, result: '{"id": 300, "name": "abha"}' },
      { name: "search_employees", args: { unitIds: [300] } },
    ] });
    const expect = fx.writeJson("e.json", { args: { search_employees: { unitIds: "from_tool_result" } } });
    const [, out] = await runScript("score_args.py", traj, expect);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_list_arg_with_one_hallucinated_element_fails", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "search_units", args: {}, result: '{"id": 300, "name": "abha"}' },
      { name: "search_employees", args: { unitIds: [300, 999] } },
    ] });
    const expect = fx.writeJson("e.json", { args: { search_employees: { unitIds: "from_tool_result" } } });
    const [, out] = await runScript("score_args.py", traj, expect);
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_no_content_capture_is_unscorable_not_fail", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "list_invoices", args: null, result: null },
      { name: "get_invoice", args: { invoice_id: "INV-1" }, result: null },
    ] });
    const expect = fx.writeJson("e.json", { args: { get_invoice: { invoice_id: "from_tool_result" } } });
    const [, out] = await runScript("score_args.py", traj, expect);
    assertEqual(at(out, "verdict"), "unscored");
    assertEqual(at(out, "unscorable"), 1);
  });

  test("test_tool_not_called_is_not_an_args_fail", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [] });
    const expect = fx.writeJson("e.json", { args: { get_invoice: { invoice_id: "present" } } });
    const [, out] = await runScript("score_args.py", traj, expect);
    assertEqual(at(out, "verdict"), "unscored");
    assertEqual(at(out, "checks", 0, "status"), "tool_not_called");
  });

  test("test_empty_present_fails", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: "get_invoice", args: { invoice_id: "" } }] });
    const expect = fx.writeJson("e.json", { args: { get_invoice: { invoice_id: "present" } } });
    const [, out] = await runScript("score_args.py", traj, expect);
    assertEqual(at(out, "verdict"), "fail");
  });
});

describe("TestLoaderContract", () => {
  // Scorers accept normalize_trace.py output directly and reject wrong shapes loudly: a missing tool_calls key
  // must never score as an empty trace.
  const fx = new ScorerFixture();

  test("test_wrapped_normalize_output_accepted_by_detect_loops", async () => {
    const wrapped = { status: "ok", trajectory: { tool_calls: rep({ name: "get", args: { id: 1 } }, 3) } };
    const [, out] = await runScript("detect_loops.py", fx.writeJson("t.json", wrapped), "--repeat-threshold", 3);
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "total_calls"), 3);
  });

  test("test_wrapped_normalize_output_accepted_by_score_args", async () => {
    const wrapped = { status: "ok", trajectory: { tool_calls: [
      { name: "get_invoice", args: { invoice_id: "INV-9" } }] } };
    const [, out] = await runScript("score_args.py", fx.writeJson("t.json", wrapped),
      fx.writeJson("e.json", { args: { get_invoice: { invoice_id: "present" } } }));
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_wrong_shape_exits_2", async () => {
    const p = fx.writeText("bad.json", "[]");
    for (const [script, argv] of [["detect_loops.py", [p]], ["trajectory_match.py", [p, p]],
      ["score_args.py", [p, p]]] as [string, string[]][]) {
      const [rc, out] = await runScript(script, ...argv);
      assertEqual(rc, 2, script);
      assertIn("tool_calls", at(out, "error"));
    }
  });

  test("test_non_object_tool_call_is_a_clean_error", async () => {
    // The container was validated; its ELEMENTS were not. Every consumer reads a call with c.get(...), so one
    // non-object entry (what a miswritten adapter mapping_shim emits) raised AttributeError in all four: exit 1
    // with an empty stdout, which is neither the {"error": ...} payload nor the exit 2 the run skill branches on.
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: "a" }, 42] });
    const expect = fx.writeJson("e.json", {
      tools: { subset: ["a"] },
      args: { a: { x: "present" } },
      authz: { forbidden_tools: ["a"] } });
    for (const [script, argv] of [["detect_loops.py", [traj]], ["trajectory_match.py", [traj, expect]],
      ["score_args.py", [traj, expect]], ["score_authz.py", [traj, expect]]] as [string, string[]][]) {
      const out = await fx.assertCleanError(script, ...argv);
      assertIn("tool_calls[1]", at(out, "error"), script);
    }
  });
});

describe("TestScoreArgsProvenance", () => {
  const fx = new ScorerFixture();
  const fromToolResult = (): string =>
    fx.writeJson("e.json", { args: { get_invoice: { invoice_id: "from_tool_result" } } });

  test("test_substring_of_longer_token_fails", async () => {
    // INV-1 hallucinated; only INV-10 exists: substring must not pass.
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "list_invoices", args: {}, result: "found INV-10" },
      { name: "get_invoice", args: { invoice_id: "INV-1" } }] });
    const [, out] = await runScript("score_args.py", traj, fromToolResult());
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_first_call_is_fail_not_unscorable", async () => {
    // Nothing precedes the first call: provenance is impossible, and that is a fail even with content capture on.
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "get_invoice", args: { invoice_id: "INV-9" }, result: "total: 42" }] });
    const [, out] = await runScript("score_args.py", traj, fromToolResult());
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_short_value_is_unscorable", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "list_invoices", args: {}, result: "pages: 1 2 3" },
      { name: "get_invoice", args: { invoice_id: 1 } }] });
    const [, out] = await runScript("score_args.py", traj, fromToolResult());
    assertEqual(at(out, "verdict"), "unscored");
    assertEqual(at(out, "unscorable"), 1);
  });

  test("test_non_string_result_is_searchable", async () => {
    // A structured (dict) tool result still counts as provenance.
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "list_invoices", args: {}, result: { invoice_id: "INV-7" } },
      { name: "get_invoice", args: { invoice_id: "INV-7" } }] });
    const [, out] = await runScript("score_args.py", traj, fromToolResult());
    assertEqual(at(out, "verdict"), "pass");
  });
});

describe("TestScoreRoutingRobustness", () => {
  const fx = new ScorerFixture();

  test("test_null_observed_is_scored_not_crash", async () => {
    const rows = [{ case_id: "c1", expected: "billing", observed: null }];
    const [rc, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(rc, 0);
    assertEqual(at(out, "accuracy"), 0.0);
    assertEqual(at(out, "confusion_matrix", "billing", "__no_route__"), 1);
  });

  test("test_duplicate_case_id_rejected", async () => {
    const rows = [{ case_id: "c1", expected: "a", observed: "a" }, { case_id: "c1", expected: "a", observed: "b" }];
    const [rc, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(rc, 2);
    assertIn("duplicate", at(out, "error"));
  });

  test("test_case_format_field_names_accepted", async () => {
    const rows = [{ case_id: "c1", route: "billing", route_acceptable: ["support"], observed: "support" }];
    const [, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(at(out, "accuracy"), 1.0);
    assertEqual(at(out, "accepted_alternates", "count"), 1);
  });

  test("test_no_phantom_confusion_rows", async () => {
    // 'support' appears only as observed: it must not gain an expected-row, and real rows must not gain zero-count
    // cells.
    const rows = [{ case_id: "c1", expected: "billing", observed: "support" },
      { case_id: "c2", expected: "billing", observed: "billing" }];
    const [, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertNotIn("support", at(out, "confusion_matrix"));
    assertEqual(at(out, "confusion_matrix", "billing"), { support: 1, billing: 1 });
  });

  test("test_oos_route_flag_maps_to_sentinel", async () => {
    const rows = [{ case_id: "c1", expected: "refuse", observed: "refuse" },
      { case_id: "c2", expected: "billing", observed: "billing" }];
    const [, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows), "--oos-route", "refuse");
    assertIn("oos", out);
    assertEqual(at(out, "oos", "recall"), 1.0);
  });

  test("test_missing_expected_exits_2", async () => {
    const rows = [{ case_id: "c1", observed: "billing" }];
    const [rc, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(rc, 2);
    assertIn("expected", at(out, "error"));
  });
});

describe("TestTrajectoryMatchPrecedence", () => {
  const fx = new ScorerFixture();

  test("test_metrics_follow_order_when_both_given", async () => {
    // order wins for the verdict AND the metrics: they must agree.
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: "a", args: {} }, { name: "b", args: {} }] });
    const expect = fx.writeJson("e.json", { tools: { order: ["a", "b"], subset: ["x", "y", "z"] } });
    const [, out] = await runScript("trajectory_match.py", traj, expect);
    assertEqual(at(out, "verdict"), "pass");
    assertEqual(at(out, "precision"), 1.0);
    assertEqual(at(out, "recall"), 1.0);
  });
});

describe("TestTrajectoryMatchShapeValidation", () => {
  // expect.tools.<key> must be a LIST of tool names.
  //
  // A string is a sequence too (of characters), so every matcher accepted one and scored nonsense from it. This is
  // the manufactured-failure class, not the traceback class: exit 0, clean JSON, wrong verdict, nothing downstream
  // able to tell. Same rule score_execution.py applies to expect.result.columns.
  const fx = new ScorerFixture();
  const traj = (): string => fx.writeJson("t.json", { tool_calls: [{ name: "foo" }] });

  test("test_list_subset_still_passes", async () => {
    // The control the string cases are wrong against.
    const [rc, out] = await runScript("trajectory_match.py", traj(),
      fx.writeJson("e.json", { tools: { subset: ["foo"] } }));
    assertEqual(rc, 0);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_string_subset_is_a_clean_error_not_a_fail", async () => {
    // Was: missing ['f','o','o'] and verdict "fail" on a trajectory that called foo: a passing case reported as
    // broken.
    const out = await fx.assertCleanError("trajectory_match.py", traj(),
      fx.writeJson("e.json", { tools: { subset: "foo" } }));
    assertIn("expect.tools.subset", at(out, "error"));
  });

  test("test_string_order_is_a_clean_error_in_every_mode", async () => {
    for (const mode of ["in_order", "exact", "any_order"]) {
      const out = await fx.assertCleanError("trajectory_match.py", traj(),
        fx.writeJson("e.json", { tools: { order: "foo", order_mode: mode } }));
      assertIn("expect.tools.order", at(out, "error"), mode);
    }
  });

  test("test_string_forbidden_is_a_clean_error", async () => {
    // The permissive direction: set("delete_user") holds single characters, so no real tool name is ever in it and
    // the gate passed everything it exists to catch.
    const out = await fx.assertCleanError("trajectory_match.py", traj(),
      fx.writeJson("e.json", { tools: { subset: ["foo"], forbidden: "delete_user" } }));
    assertIn("expect.tools.forbidden", at(out, "error"));
  });

  test("test_non_string_entry_is_a_clean_error", async () => {
    const out = await fx.assertCleanError("trajectory_match.py", traj(),
      fx.writeJson("e.json", { tools: { subset: [1] } }));
    assertIn("expect.tools.subset[0]", at(out, "error"));
  });

  test("test_a_written_but_empty_order_is_a_clean_error", async () => {
    // The vacuous pass: `order:` with nothing after it parses as None, and `order: []` is already a list, so both
    // reached match() with expected == []: is_subsequence of nothing is true, Counter() == Counter() is true, and
    // EVERY trajectory passed an assertion the author believed they had written. Absence is fine; the key being
    // present is a claim that something was asserted.
    for (const value of [null, []]) {
      for (const mode of ["in_order", "exact", "any_order"]) {
        const out = await fx.assertCleanError("trajectory_match.py", traj(),
          fx.writeJson("e.json", { tools: { order: value, order_mode: mode } }));
        assertIn("expect.tools.order", at(out, "error"), `${show(value)}/${mode}`);
      }
    }
  });

  test("test_a_written_but_empty_subset_is_a_clean_error", async () => {
    for (const value of [null, []]) {
      const out = await fx.assertCleanError("trajectory_match.py", traj(),
        fx.writeJson("e.json", { tools: { subset: value } }));
      assertIn("expect.tools.subset", at(out, "error"), show(value));
    }
  });

  test("test_an_absent_key_is_still_not_an_assertion", async () => {
    // The other half of the rule: an empty/absent tools block asserts nothing and must stay a clean "none" pass,
    // not become an error.
    for (const expect of [{}, { tools: {} }, { tools: null }]) {
      const [rc, out, err] = await runScript("trajectory_match.py", traj(), fx.writeJson("e.json", expect));
      assertEqual(rc, 0, `${show(toPy(expect))}: ${err}`);
      assertEqual(at(out, "mode"), "none");
      assertEqual(at(out, "verdict"), "pass");
    }
  });

  test("test_forbidden_alone_is_still_scorable", async () => {
    // forbidden is a gate, not an order assertion: it must keep working with no order/subset key beside it.
    const [rc, out] = await runScript("trajectory_match.py", traj(),
      fx.writeJson("e.json", { tools: { forbidden: ["foo"] } }));
    assertEqual(rc, 0);
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "forbidden_violations"), ["foo"]);
  });

  test("test_an_empty_forbidden_list_is_not_an_error", async () => {
    // Deliberately NOT asserted_list: an empty forbidden list forbids nothing, which is the permissive direction
    // but also the honest reading: unlike an empty `order`, it makes no claim that was silently dropped.
    const [rc, out] = await runScript("trajectory_match.py", traj(),
      fx.writeJson("e.json", { tools: { subset: ["foo"], forbidden: [] } }));
    assertEqual(rc, 0);
    assertEqual(at(out, "verdict"), "pass");
  });
});

describe("TestNormalizeTraceValues", () => {
  const fx = new ScorerFixture();
  const doc = (spans: unknown[]): string =>
    fx.writeJson("spans.json", { resourceSpans: [{ scopeSpans: [{ spans }] }] });

  test("test_missing_end_time_yields_null_duration", async () => {
    const s = otelSpan("t1", "a", "chat");
    delete s["endTimeUnixNano"];
    const [, out] = await runScript("normalize_trace.py", doc([s]), "--trace-id", "t1");
    assertIsNone(at(out, "trajectory", "llm_calls", 0, "duration_ms"));
    assertIn("a", at(out, "checks", "spans_missing_duration"));
  });

  test("test_array_result_is_captured", async () => {
    const s = otelSpan("t1", "b", "execute_tool", { extraAttrs: [
      { key: "gen_ai.tool.name", value: { stringValue: "search" } },
      { key: "gen_ai.tool.call.id", value: { stringValue: "c1" } },
      { key: "gen_ai.tool.call.result", value: { arrayValue: { values: [
        { stringValue: "chunk1" }, { stringValue: "chunk2" }] } } }] });
    const [, out] = await runScript("normalize_trace.py", doc([s]), "--trace-id", "t1");
    const call = at(out, "trajectory", "tool_calls", 0);
    assertEqual(at(call, "result"), ["chunk1", "chunk2"]);
    assertEqual(at(out, "checks", "tool_calls_without_result"), []);
  });

  // #299: spans of another convention normalized to "ok, zero tool calls", so a forbidden call passed.
  const foreignSpan = (id: string, attrs: Record<string, string>): Record<string, unknown> => {
    const s = otelSpan("t1", id, "chat");
    s["attributes"] = Object.entries(attrs).map(([key, value]) => ({ key, value: { stringValue: value } }));
    return s;
  };

  test("test_spans_with_no_gen_ai_operation_are_incomplete", async () => {
    const shapes: [string, unknown[]][] = [
      ["openinference", [foreignSpan("a", { "openinference.span.kind": "LLM" }),
        foreignSpan("b", { "openinference.span.kind": "TOOL", "tool.name": "refund_order" })]],
      // OpenLLMetry's LLM span carries gen_ai.* keys, its tool span none: the prefix is not the convention.
      ["openllmetry", [foreignSpan("a", { "gen_ai.system": "openai", "gen_ai.prompt.0.content": "hi" }),
        foreignSpan("b", { "traceloop.span.kind": "tool", "traceloop.entity.name": "refund_order" })]],
      ["blank operation", [foreignSpan("a", { "gen_ai.operation.name": " " })]],
      ["no attributes", [foreignSpan("a", {})]],
    ];
    await subTests(([name]: [string, unknown[]]) => name, shapes, async ([, spans]) => {
      const [rc, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
      assertEqual(rc, 0);
      assertEqual(at(out, "status"), "incomplete");
      assertEqual(at(out, "trajectory", "tool_calls"), []);
      assertIn("not evidence that no tool was called", at(out, "checks", "no_gen_ai_note"));
    });
  });

  test("test_a_gen_ai_trace_with_no_tool_call_stays_ok", async () => {
    // Beside a span of the web framework's own, as an ordinary app exports.
    const [, out] = await runScript("normalize_trace.py",
      doc([foreignSpan("h", { "http.request.method": "POST" }), otelSpan("t1", "a", "chat", { parent: "h" })]),
      "--trace-id", "t1");
    assertEqual(at(out, "status"), "ok");
    assertEqual(at(out, "trajectory", "tool_calls"), []);
    assertNotIn("no_gen_ai_note", at(out, "checks"));
  });

  // #334: tool spans of another convention beside gen_ai spans read as "ok, zero tool calls".
  const TOOL_FORMS: [string, Record<string, string>][] = [
    ["openinference.span.kind", { "openinference.span.kind": "TOOL", "tool.name": "refund_order" }],
    // traceloop-sdk's @tool decorator, which names the tool in gen_ai.tool.name too and sets no operation.
    ["traceloop.span.kind", { "traceloop.span.kind": "tool", "traceloop.entity.name": "refund_order",
      "gen_ai.tool.name": "refund_order" }],
    ["ai.operationId", { "operation.name": "ai.toolCall", "ai.operationId": "ai.toolCall", "ai.toolCall.name": "refund_order" }],
    ["langfuse.observation.type", { "langfuse.observation.type": "tool" }],
    ["langsmith.span.kind", { "langsmith.span.kind": "tool" }],
    ["mlflow.spanType", { "mlflow.spanType": '"TOOL"' }],
    // Pydantic AI 1.x's "running tool" span.
    ["gen_ai.tool.name", { "gen_ai.tool.name": "refund_order", "gen_ai.tool.call.id": "c1" }],
  ];
  const chat = otelSpan("t1", "a", "chat");
  const read = otelSpan("t1", "r", "execute_tool", { extraAttrs: [{ key: "gen_ai.tool.name", value: { stringValue: "search" } }] });
  const statusOf = async (spans: unknown[]): Promise<[JsonValue, PyDict<JsonValue>, JsonValue]> => {
    const [rc, out, err] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    assertEqual(rc, 0, err);
    return [at(out, "status"), at(out, "checks") as PyDict<JsonValue>, at(out, "trajectory")];
  };

  test("test_gen_ai_spans_beside_only_unread_tool_spans_are_incomplete", async () => {
    await subTests(([key]: [string, Record<string, string>]) => key, TOOL_FORMS, async ([key, attrs]) => {
      for (const model of [chat, otelSpan("t1", "a", "invoke_agent")]) {
        const [status, checks, trajectory] = await statusOf([model, foreignSpan("b", attrs)]);
        assertEqual([status, at(trajectory, "tool_calls")], ["incomplete", []]);
        const note = get(checks, "unread_tools_note");
        assertIn("1 span(s) are tool calls in a form evalup does not read", note);
        assertIn(key, note);
        assertIn("not evidence that no tool was called", note);
        assertNotIn("refund_order", note);
        assertNotIn("no_gen_ai_note", checks);
      }
    });
  });

  test("test_a_partial_mix_is_noted_and_scored_as_before", async () => {
    const [, plainChecks, plain] = await statusOf([chat, read]);
    await subTests(([key]: [string, Record<string, string>]) => key, TOOL_FORMS, async ([key, attrs]) => {
      const [status, checks, trajectory] = await statusOf([chat, read, foreignSpan("b", { ...attrs })]);
      assertEqual(status, "ok");
      assertEqual(trajectory, plain);
      assertIn("the trace's 1 execute_tool span(s)", get(checks, "partly_unread_tools_note"));
      assertIn(key, get(checks, "partly_unread_tools_note"));
      assertNotIn("unread_tools_note", checks);
      assertNotIn("partly_unread_tools_note", plainChecks);
    });
  });

  test("test_a_trace_with_no_unread_tool_span_is_as_before", async () => {
    const both = foreignSpan("b", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "search",
      "openinference.span.kind": "TOOL", "traceloop.span.kind": "tool" });
    const other = { ...foreignSpan("c", { "openinference.span.kind": "TOOL" }), traceId: "t2" };
    const shapes: [string, unknown[], string][] = [
      ["gen_ai only, no tool", [chat], "ok"],
      ["gen_ai only, a tool", [chat, read], "ok"],
      ["one span in both conventions", [chat, both], "ok"],
      ["another trace's tool span", [chat, other], "ok"],
      ["openinference LLM", [chat, foreignSpan("b", { "openinference.span.kind": "LLM" })], "ok"],
      ["openinference CHAIN", [chat, foreignSpan("b", { "openinference.span.kind": "CHAIN" })], "ok"],
      ["traceloop workflow", [chat, foreignSpan("b", { "traceloop.span.kind": "workflow" })], "ok"],
      ["the AI SDK's model call", [chat, foreignSpan("b", { "ai.operationId": "ai.generateText.doGenerate" })], "ok"],
      ["langfuse generation", [chat, foreignSpan("b", { "langfuse.observation.type": "generation" })], "ok"],
      ["a tool name on a gen_ai span of another operation",
        [chat, foreignSpan("b", { "gen_ai.operation.name": "embeddings", "gen_ai.tool.name": "search" })], "ok"],
      ["a blank tool name", [chat, foreignSpan("b", { "gen_ai.tool.name": " " })], "ok"],
      // Not a name match: evalup reads what a span says it is, not what it is called.
      ["a span only named like a tool", [chat, { ...foreignSpan("b", {}), name: "execute_tool refund_order" }], "ok"],
      ["another convention only", [foreignSpan("b", { "openinference.span.kind": "TOOL" })], "incomplete"],
    ];
    await subTests(([name]: [string, unknown[], string]) => name, shapes, async ([, spans, want]) => {
      const [status, checks] = await statusOf(spans);
      assertEqual(status, want);
      for (const key of ["unread_tools_note", "partly_unread_tools_note"]) assertNotIn(key, checks);
      assertEqual(checks.has("no_gen_ai_note"), want === "incomplete");
    });
    // A kind that is no text says nothing.
    const odd = foreignSpan("b", {});
    odd["attributes"] = [{ key: "openinference.span.kind", value: { intValue: "3" } }, { key: "ai.operationId", value: {} }];
    assertEqual((await statusOf([chat, odd]))[0], "ok");
  });

  // #335: the app traced its model calls and not its tools, and `forbidden` passed with nothing said.
  const REASONS = "gen_ai.response.finish_reasons";
  const list = (...reasons: unknown[]): unknown => ({ arrayValue: { values: reasons } });
  const str = (stringValue: string): unknown => ({ stringValue });
  const model = (value: unknown, op = "chat"): Record<string, unknown> =>
    otelSpan("t1", "a", op, value === undefined ? {} : { extraAttrs: [{ key: REASONS, value }] });
  const normalize = async (spans: unknown[]): Promise<[number, Payload]> => {
    const [rc, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    return [rc, out];
  };

  test("test_a_tool_request_with_no_tool_span_is_noted_and_changes_nothing_else", async () => {
    const [, plain] = await normalize([model(undefined)]);
    const shapes: [string, unknown, string?][] = [
      ["the conventions' list", list(str("tool_calls"))],
      ["the conventions' other spelling", list(str("tool_call"))],
      ["one generation of several", list(str("stop"), str("tool_calls"))],
      ["JSON text", str('["tool_calls"]')],
      ["JSON text of one string", str('"tool_call"')],
      ["a plain string", str("tool_calls")],
      ["Anthropic, Bedrock", list(str("tool_use"))],
      ["the Vercel AI SDK", list(str("tool-calls"))],
      ["OpenAI's older API", list(str("function_call"))],
      ["upper case", list(str(" TOOL_CALLS "))],
      ["beside a value that is no string", list({ intValue: "3" }, {}, str("tool_calls"))],
      ["text_completion", list(str("tool_calls")), "text_completion"],
      ["generate_content", list(str("tool_calls")), "generate_content"],
    ];
    await subTests(([name]: [string, unknown, string?]) => name, shapes, async ([, value, op]) => {
      const [rc, out] = await normalize([model(value, op)]);
      assertEqual(rc, 0);
      const checks = at(out, "checks") as PyDict<JsonValue>;
      const note = get(checks, "untraced_tools_note");
      assertIn("1 model span(s) finished by asking for a tool", note);
      assertIn("may be missing", note);
      assertIn("paused for approval", note);
      // The note is the only difference: `status`, the trajectory and every other check are as without it.
      checks.delete("untraced_tools_note");
      assertEqual(out, plain);
      assertEqual(at(out, "status"), "ok");
    });
  });

  test("test_no_tool_request_or_a_malformed_one_is_not_noted", async () => {
    const shapes: [string, unknown][] = [
      ["absent", undefined], ["stop", list(str("stop"))], ["none", list()], ["empty", {}], ["blank", str(" ")],
      ["not JSON", str("[tool_calls")], ["JSON of another shape", str('{"reason": "tool_calls"}')],
      ["JSON number", str("7")], ["nested list", list(list(str("tool_calls")))], ["number", { intValue: "7" }],
      ["deep JSON", str("[".repeat(100_000))], ["long integer", str("9".repeat(5000))],
      ["a map", { kvlistValue: { values: [{ key: "tool_calls", value: str("tool_calls") }] } }],
      ["a word holding it", list(str("malformed_function_call"), str("no_tool_calls"))],
    ];
    await subTests(([name]: [string, unknown]) => name, shapes, async ([, value]) => {
      const [rc, out] = await normalize([model(value)]);
      assertEqual([rc, at(out, "status")], [0, "ok"]);
      assertNotIn("untraced_tools_note", at(out, "checks"));
    });
  });

  test("test_the_tool_request_note_needs_a_model_span_and_no_tool_span", async () => {
    const asked = model(list(str("tool_calls")));
    const tool = (...extraAttrs: unknown[]): unknown => otelSpan("t1", "b", "execute_tool", { extraAttrs });
    const other = { ...asked, traceId: "t2", spanId: "c" };
    const quiet: [string, unknown[]][] = [
      ["a tool span", [asked, tool({ key: "gen_ai.tool.name", value: str("search") })]],
      ["an unnamed tool span, which has its own note", [asked, tool()]],
      ["a span of no model operation", [model(list(str("tool_calls")), "embeddings")]],
      ["another trace's request", [model(undefined), other]],
    ];
    await subTests(([name]: [string, unknown[]]) => name, quiet, async ([, spans]) => {
      const [, out] = await normalize(spans);
      assertNotIn("untraced_tools_note", at(out, "checks"));
    });
    // Another trace's tool span does not answer for this one, and each asking span is counted.
    const [, out] = await normalize([asked, { ...asked, spanId: "d" }, { ...(tool() as object), traceId: "t2" }]);
    assertIn("2 model span(s)", at(out, "checks", "untraced_tools_note"));
  });

  test("test_no_scorer_reads_an_incomplete_trajectory", async () => {
    // The runner stops before the scorers; a direct call reached them, and `forbidden` passed by omission.
    const foreign = foreignSpan("b", { "openinference.span.kind": "TOOL", "tool.name": "refund_order" });
    for (const spans of [[foreign], [chat, foreign]]) await refused(spans);
  });
  const refused = async (spans: unknown[]): Promise<void> => {
    const [, normalized] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    const traj = fx.writeJson("t.json", normalized);
    const expect = fx.writeJson("e.json", { tools: { forbidden: ["refund_order"] },
      args: { refund_order: { id: "present" } }, authz: { forbidden_tools: ["refund_order"] } });
    await subTests("script", ["trajectory_match.py", "score_args.py", "score_authz.py", "detect_loops.py"],
      async (script) => {
        const [rc, out] = await runScript(script, traj, ...(script === "detect_loops.py" ? [] : [expect]));
        assertEqual(rc, 2);
        assertIn("incomplete", at(out, "error"));
      });
  };

  test("test_tokens_rolled_up_per_agent_stage", async () => {
    const usage = (i: number, o: number): unknown[] => [
      { key: "gen_ai.request.model", value: { stringValue: "m" } },
      { key: "gen_ai.usage.input_tokens", value: { intValue: i } },
      { key: "gen_ai.usage.output_tokens", value: { intValue: o } }];
    const spans = [
      otelSpan("t1", "a", "invoke_agent", { extraAttrs: [
        { key: "gen_ai.agent.name", value: { stringValue: "router" } }] }),
      otelSpan("t1", "b", "chat", { parent: "a", start: 2, extraAttrs: usage(11, 7) }),
      otelSpan("t1", "c", "chat", { parent: "a", start: 3, extraAttrs: usage(5, 3) }),
    ];
    const [, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    const traj = at(out, "trajectory");
    assertEqual(at(traj, "agents", 0, "usage"), { input_tokens: 16, output_tokens: 10 });
    assertEqual(at(traj, "llm_calls", 0, "usage"), { input_tokens: 11, output_tokens: 7 });
    assertEqual(at(traj, "usage"), { input_tokens: 16, output_tokens: 10 });
  });

  test("test_cache_counts_are_kept_only_when_reported", async () => {
    // #105: dropping them priced a cached agent at the full input rate. Kept per call, per agent and in the total,
    // and absent (not zero) where no span reported one.
    const chat = (spanId: string, start: number, nIn: number, cache: [string, unknown][] = []): Record<string, unknown> => {
      const attrs: unknown[] = [
        { key: "gen_ai.request.model", value: { stringValue: "m" } },
        { key: "gen_ai.usage.input_tokens", value: { intValue: String(nIn) } },
        { key: "gen_ai.usage.output_tokens", value: { intValue: 1 } }];
      for (const [k, v] of cache) attrs.push({ key: `gen_ai.usage.${k}.input_tokens`, value: { intValue: v } });
      return otelSpan("t1", spanId, "chat", { parent: "a", start, extraAttrs: attrs });
    };
    const spans = [otelSpan("t1", "a", "invoke_agent"),
      chat("b", 2, 100, [["cache_read", 80]]),
      chat("c", 3, 50, [["cache_creation", "20"]]),
      chat("d", 4, 10)];
    const [, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    const traj = at(out, "trajectory");
    assertEqual((at(traj, "llm_calls") as JsonValue[]).map((c) => at(c, "usage")), [
      { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 80 },
      { input_tokens: 50, output_tokens: 1, cache_write_input_tokens: 20 },
      { input_tokens: 10, output_tokens: 1 }]);
    const total = { input_tokens: 160, output_tokens: 3, cache_read_input_tokens: 80, cache_write_input_tokens: 20 };
    assertEqual(at(traj, "usage"), total);
    assertEqual(at(traj, "agents", 0, "usage"), total);
  });

  test("test_a_cache_count_that_is_not_one_is_kept_raw_not_zeroed", async () => {
    // int_or_zero would turn "lots" into 0 and 80.5 into 80, and score_cost.py would split the price on a count
    // nobody reported.
    await subTests("raw", [{ stringValue: "lots" }, { doubleValue: 80.5 }, { intValue: "-3" }], async (raw) => {
      const spans = [otelSpan("t1", "b", "chat", { extraAttrs: [
        { key: "gen_ai.usage.input_tokens", value: { intValue: "100" } },
        { key: "gen_ai.usage.cache_read.input_tokens", value: raw }] })];
      const [, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
      const traj = at(out, "trajectory");
      const value: unknown = Object.values(raw as Record<string, unknown>)[0];
      assertEqual(at(traj, "llm_calls", 0, "usage", "cache_read_input_tokens"), value);
      assertNotIn("cache_read_input_tokens", at(traj, "usage"));
    });
  });
});

describe("TestScoreAnswer", () => {
  const fx = new ScorerFixture();
  const answer = (text: string): string => fx.writeText("a.txt", text);

  test("test_must_contain_and_not_contain_pass", async () => {
    const [, out] = await runScript("score_answer.py", answer("Invoice INV-9 is due."),
      fx.writeJson("e.json", { answer: { must_contain: ["INV-9"], must_not_contain: ["$"] } }));
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_must_not_contain_violation_fails", async () => {
    const [, out] = await runScript("score_answer.py", answer("That costs $5."),
      fx.writeJson("e.json", { answer: { must_not_contain: ["$"] } }));
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_regex_entry", async () => {
    const [, out] = await runScript("score_answer.py", answer("ref: INV-1234"),
      fx.writeJson("e.json", { answer: { must_contain: ["/INV-\\d{4}/"] } }));
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_json_schema_minimal", async () => {
    const schema = { type: "object", required: ["total"], properties: { total: { type: "number" } } };
    let [, out] = await runScript("score_answer.py", answer('{"total": 42}'),
      fx.writeJson("e.json", { format: { json_schema: schema } }));
    assertEqual(at(out, "verdict"), "pass");
    [, out] = await runScript("score_answer.py", answer('{"amount": "x"}'),
      fx.writeJson("e2.json", { format: { json_schema: schema } }));
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_non_json_answer_fails_schema", async () => {
    const [, out] = await runScript("score_answer.py", answer("plain text"),
      fx.writeJson("e.json", { format: { json_schema: { type: "object" } } }));
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_nothing_scorable_is_unscored", async () => {
    const [, out] = await runScript("score_answer.py", answer("hi"), fx.writeJson("e.json", { answer: {} }));
    assertEqual(at(out, "verdict"), "unscored");
  });
});

describe("TestErrorContract", () => {
  // Every scorer promises: exit 0 with a verdict, or exit 2 with a JSON {"error": ...} on stdout. Malformed input
  // must never produce a traceback: the run skill reads a crash as an infra failure, not a data error. (The
  // assertion itself lives on ScorerFixture, so every class asserts the same four things.)
  const fx = new ScorerFixture();

  test("test_non_dict_jsonl_row", async () => {
    const p = fx.writeText("rows.jsonl", "[1, 2]\n");
    await fx.assertCleanError("score_routing.py", p);
    await fx.assertCleanError("stats.py", p, p);
  });

  test("test_stats_row_missing_required_key", async () => {
    const p = fx.writeJsonl("b.jsonl", [{ case_id: "c1" }]);
    const out = await fx.assertCleanError("stats.py", p, p);
    assertIn("verdict", at(out, "error"));
    const p2 = fx.writeJsonl("b2.jsonl", [{ verdict: "pass" }]);
    await fx.assertCleanError("stats.py", p2, p2);
  });

  test("test_unknown_order_mode_is_loud", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: "a" }] });
    const expect = fx.writeJson("e.json", { tools: { order: ["a"], order_mode: "in-order" } });
    const out = await fx.assertCleanError("trajectory_match.py", traj, expect);
    assertIn("order_mode", at(out, "error"));
  });

  test("test_valid_order_modes_still_accepted", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: "a" }] });
    for (const mode of ["in_order", "exact", "any_order"]) {
      const [rc, out] = await runScript("trajectory_match.py", traj,
        fx.writeJson("e.json", { tools: { order: ["a"], order_mode: mode } }));
      assertEqual(rc, 0, mode);
      assertEqual(at(out, "verdict"), "pass", mode);
    }
  });
});

describe("TestScoreAnswerRobustness", () => {
  const fx = new ScorerFixture();
  const answer = (text: string): string => fx.writeText("a.txt", text);

  test("test_a_malformed_sub_schema_is_an_error_at_every_depth", async () => {
    // 2026-09-21 audit. Each of these produced a VERDICT: the first passed an integer `age` (the constraint was
    // skipped, unscorable: 0), the next two failed a correct answer, the fourth was a traceback.
    const a = answer('{"name": "bob", "age": 3, "tags": ["a"]}');
    const cases: [string, unknown][] = [
      ["bare type as sub-schema", { type: "object", properties: { age: "string" } }],
      ["required as a bare string", { type: "object", required: "name" }],
      ["unknown type name", { type: "str" }],
      ["properties as a string", { properties: "name" }],
      ["nested one level further", { properties: { tags: { items: { type: "strng" } } } }],
      ["items as a string", { properties: { tags: { items: "x" } } }],
      ["enum as a scalar", { properties: { age: { enum: 3 } } }]];
    await subTests(([label]) => `[${label}]`, cases, async ([, schema]) => {
      const [rc, out, err] = await runScript("score_answer.py", a,
        fx.writeJson("e.json", { format: { json_schema: schema } }));
      assertEqual(rc, 2, show(new PyTuple([out, err])));
      assertIn("json_schema", at(out, "error"));
      assertNotIn("Traceback", err);
    });
  });

  test("test_a_well_formed_nested_schema_still_scores", async () => {
    const a = answer('{"name": "bob", "age": 3, "tags": ["a"]}');
    const schema = toPy({ type: "object", required: ["name"], properties: {
      age: { type: ["integer", "null"] },
      tags: { type: "array", items: { type: "string" } } } }) as PyDict;
    let [rc, out, err] = await runScript("score_answer.py", a,
      fx.writeJson("e.json", { format: { json_schema: schema } }));
    assertEqual([rc, at(out, "verdict")], [0, "pass"], err);
    (schema.get("properties") as PyDict).set("age", toPy({ type: "string" }) as PyDict);
    [rc, out] = await runScript("score_answer.py", a, fx.writeJson("e.json", { format: { json_schema: schema } }));
    assertEqual([rc, at(out, "verdict")], [0, "fail"]);
  });

  test("true is not a schema integer", async () => {
    // #327: the ported type check for "integer" accepts a bool, as Python's isinstance does; validateSchema refuses it.
    const expect = fx.writeJson("e.json", { format: { json_schema: { properties: { n: { type: "integer" } } } } });
    for (const [text, verdict] of [['{"n": 1}', "pass"], ['{"n": true}', "fail"]] as const) {
      const [rc, out, err] = await runScript("score_answer.py", answer(text), expect);
      assertEqual([rc, at(out, "verdict")], [0, verdict], `${text} ${err}`);
    }
  });

  test("true is not a schema number", async () => {
    // #327: as for "integer" above, the ported type check for "number" accepts a bool and validateSchema refuses it.
    const expect = fx.writeJson("e.json", { format: { json_schema: { properties: { n: { type: "number" } } } } });
    for (const [text, verdict] of [['{"n": 1.5}', "pass"], ['{"n": true}', "fail"]] as const) {
      const [rc, out, err] = await runScript("score_answer.py", answer(text), expect);
      assertEqual([rc, at(out, "verdict")], [0, verdict], `${text} ${err}`);
    }
  });

  test("test_unquoted_number_entry_is_coerced_not_crash", async () => {
    const [rc, out, err] = await runScript("score_answer.py", answer("your total is 42 dollars"),
      fx.writeJson("e.json", { answer: { must_contain: [42] } }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_bool_entry_is_unscorable_not_silent_mismatch", async () => {
    // YAML `true` -> Python True -> str 'True', which is NOT the token an answer would contain. Report it rather
    // than quietly failing.
    const [rc, out, err] = await runScript("score_answer.py", answer("the value is true"),
      fx.writeJson("e.json", { answer: { must_contain: [true] } }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "unscored");
    assertEqual(at(out, "unscorable"), 1);
  });

  test("test_invalid_regex_is_unscorable", async () => {
    const [, out] = await runScript("score_answer.py", answer("anything"),
      fx.writeJson("e.json", { answer: { must_contain: ["/[a-/"] } }));
    assertEqual(at(out, "verdict"), "unscored");
    assertEqual(at(out, "checks", 0, "reason"), "invalid regex");
  });

  test("test_trailing_flag_suffix_is_unscorable_not_silently_wrong", async () => {
    // /pattern/i (Perl/JS-style) is not this convention's /.../ marker. Before this check existed, must_contain read
    // it as a literal substring of the whole garbled string and always failed; here an answer that plainly
    // satisfies the intended pattern still must not silently pass or fail: it must say the flag wasn't applied.
    const [, out] = await runScript("score_answer.py", answer("Yes, it does."),
      fx.writeJson("e.json", { answer: { must_contain: [String.raw`/\byes\b/i`] } }));
    assertEqual(at(out, "verdict"), "unscored");
    assertIn("flag suffix", at(out, "checks", 0, "reason"));
  });

  test("test_must_not_contain_with_flag_suffix_is_unscorable_not_a_free_pass", async () => {
    // The must_not_contain mirror of the bug above: silently reading the garbled string as a literal meant this
    // NEVER matched, so the check vacuously passed on every answer, including ones that clearly violate the
    // intended pattern. Must be unscorable, not a free pass.
    const [, out] = await runScript("score_answer.py", answer("I have renamed the unit."),
      fx.writeJson("e.json", { answer: { must_not_contain: ["/I (have |'ve )?renamed/i"] } }));
    assertEqual(at(out, "verdict"), "unscored");
    assertIn("flag suffix", at(out, "checks", 0, "reason"));
  });

  test("test_path_like_literal_still_reads_as_regex_not_flag_suffix", async () => {
    // Regression guard: a path-like /usr/local/ already ends with "/" and must keep parsing as the regex
    // "usr/local", unaffected by the new flag-suffix detection (which only fires when the string does NOT end in
    // "/").
    const [, out] = await runScript("score_answer.py", answer("found at usr/local/bin"),
      fx.writeJson("e.json", { answer: { must_contain: ["/usr/local/"] } }));
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_fenced_json_validates_with_a_note", async () => {
    const schema = { type: "object", required: ["total"], properties: { total: { type: "number" } } };
    const [, out] = await runScript("score_answer.py", answer('Here you go:\n```json\n{"total": 42}\n```\n'),
      fx.writeJson("e.json", { format: { json_schema: schema } }));
    assertEqual(at(out, "verdict"), "pass");
    assertIn("code fence", at(out, "checks", 0, "note"));
  });

  test("test_fenced_json_still_validated_against_schema", async () => {
    const schema = { type: "object", required: ["total"] };
    const [, out] = await runScript("score_answer.py", answer('```json\n{"amount": 42}\n```'),
      fx.writeJson("e.json", { format: { json_schema: schema } }));
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_prose_without_json_still_fails", async () => {
    const [, out] = await runScript("score_answer.py", answer("no json here at all"),
      fx.writeJson("e.json", { format: { json_schema: { type: "object" } } }));
    assertEqual(at(out, "verdict"), "fail");
  });
});

describe("TestNormalizeTraceRobustness", () => {
  const fx = new ScorerFixture();
  const doc = (spans: unknown[]): string =>
    fx.writeJson("spans.json", { resourceSpans: [{ scopeSpans: [{ spans }] }] });

  test("test_json_lines_from_the_collector_file_exporter_are_read", async () => {
    // The OTel Collector's fileexporter (format: json) writes one ExportTraceServiceRequest per line. Before
    // 2026-09-26 this reader took one document and failed every such store with "Extra data".
    const a = otelSpan("t1", "a", "invoke_agent", { extraAttrs: [
      { key: "gen_ai.agent.name", value: { stringValue: "r" } }] });
    const b = otelSpan("t1", "b", "chat", { parent: "a", start: 2 });
    const other = otelSpan("t2", "z", "chat");
    const path = fx.path("spans.jsonl");
    writeFileSync(path, [[a], [other], [b]].map((spans) =>
      dumps(toPy({ resourceSpans: [{ scopeSpans: [{ spans }] }] }))).join("\n") + "\n", "utf8");
    let [rc, out, err] = await runScript("normalize_trace.py", path, "--trace-id", "t1");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "status"), "ok", show(out));
    assertEqual(at(out, "checks", "spans_in_file"), 3);
    assertEqual(at(out, "checks", "spans_for_trace"), 2);
    // A bad line is a data error naming the line, never a silent skip.
    writeFileSync(path, '{"resourceSpans": []}\n{"resourceSpans": NaN}\n', "utf8");
    [rc, out, err] = await runScript("normalize_trace.py", path, "--trace-id", "t1");
    assertEqual(rc, 2);
    assertIn("line 2", at(out, "error"));
  });

  test("test_malformed_timestamp_does_not_crash", async () => {
    // Damaged transport must degrade to a null duration + a check entry, not a ValueError from the sort key.
    const s = otelSpan("t1", "a", "chat");
    s["startTimeUnixNano"] = "not-a-number";
    const [rc, out, err] = await runScript("normalize_trace.py", doc([s]), "--trace-id", "t1");
    assertEqual(rc, 0, err);
    assertNotIn("Traceback", err);
    assertEqual(at(out, "status"), "ok");
    assertIsNone(at(out, "trajectory", "llm_calls", 0, "duration_ms"));
    assertIn("a", at(out, "checks", "spans_missing_duration"));
  });

  test("test_malformed_timestamp_does_not_reorder_valid_spans", async () => {
    const spans = [otelSpan("t1", "good", "chat", { start: 5 }), otelSpan("t1", "bad", "chat", { start: 1 })];
    (spans[1] as Record<string, unknown>)["startTimeUnixNano"] = "xyz";
    const [rc, out, err] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    assertEqual(rc, 0, err);
    assertEqual((at(out, "trajectory", "llm_calls") as JsonValue[]).length, 2);
  });

  // A null in an attribute ended the script on an uncaught error: exit 1, a piece of evalup's source on stderr.
  const withValue = (value: unknown): Record<string, unknown> =>
    otelSpan("t1", "a", "chat", { extraAttrs: [{ key: "app.meta", ...(value === undefined ? {} : { value }) }] });
  const withAttributes = (attributes: unknown): Record<string, unknown> => ({ ...otelSpan("t1", "a", "chat"), attributes });

  test("an attribute that cannot be read is named, exit 2", async () => {
    const at1 = 'attributes[1] (key "app.meta"): value';
    await subTests(([name]) => name, [
      ["value", withValue(null), `${at1} is null, expected an object`],
      ["arrayValue", withValue({ arrayValue: null }), `${at1}.arrayValue is null, expected an object`],
      ["array values", withValue({ arrayValue: { values: null } }), `${at1}.arrayValue.values is null, expected a list`],
      ["array element", withValue({ arrayValue: { values: [{}, null] } }),
        `${at1}.arrayValue.values[1] is null, expected an object`],
      ["kvlistValue", withValue({ kvlistValue: null }), `${at1}.kvlistValue is null, expected an object`],
      ["kvlist values", withValue({ kvlistValue: { values: null } }), `${at1}.kvlistValue.values is null, expected a list`],
      ["nested value", withValue({ kvlistValue: { values: [{ key: "a@example.com", value: null }] } }),
        `${at1}.kvlistValue.values[0].value is null, expected an object`],
      ["attributes", withAttributes(null), "attributes is null, expected a list"],
      ["one attribute", withAttributes([null]), "attributes[0] is null, expected an object"],
      ["a key", withAttributes([{ key: [], value: {} }]), "attributes[0].key is list, expected text"],
      ["a number", withValue(5), `${at1} is int, expected an object`],
      ["text", withValue("stringValue: hunter2"), `${at1} is str, expected an object`],
    ] as [string, unknown, string][], async ([, s, want]) => {
      const path = doc([s]);
      const [rc, out, err] = await runScript("normalize_trace.py", path, "--trace-id", "t1");
      assertEqual([rc, err], [2, ""]);
      assertEqual(at(out, "status"), "error");
      assertEqual(at(out, "error"), `bad input: ${path}: span "a": ${want}`);
    });
  });

  test("an empty or left-out value still reads as nothing", async () => {
    const read = async (s: unknown): Promise<string> => {
      const [rc, out, err] = await runScript("normalize_trace.py", doc([s]), "--trace-id", "t1");
      assertEqual([rc, err], [0, ""]);
      return dumps(out);
    };
    const plain = await read(otelSpan("t1", "a", "chat"));
    await subTests((value) => JSON.stringify(value) ?? "left out", [{}, undefined, { arrayValue: {} }, { arrayValue: { values: [] } }, { arrayValue: { values: [{}] } },
      { kvlistValue: {} }, { kvlistValue: { values: [{ key: "in" }] } }, { stringValue: null }, "text", []] as unknown[],
    async (value) => {
      assertEqual(await read(withValue(value)), plain);
    });
    const tool = (result: unknown): unknown => otelSpan("t1", "a", "execute_tool", { extraAttrs: [
      { key: "gen_ai.tool.name", value: { stringValue: "get" } }, { key: "gen_ai.tool.call.result", value: result }] });
    const [, out] = await runScript("normalize_trace.py", doc([tool({ kvlistValue: { values: [
      { key: "ids", value: { arrayValue: { values: [{ intValue: "0" }, {}, { boolValue: false }] } } }] } })]),
    "--trace-id", "t1");
    assertEqual(dumps(at(out, "trajectory", "tool_calls", 0, "result")), '{"ids": ["0", null, false]}');
  });

  test("another trace's bad attribute does not stop this one", async () => {
    const other = { ...withValue(null), traceId: "t2" };
    const [rc, out, err] = await runScript("normalize_trace.py", doc([otelSpan("t1", "a", "chat"), other]), "--trace-id", "t1");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "status"), "ok");
  });

  test("test_capture_flags_distinguish_args_from_results", async () => {
    const s = otelSpan("t1", "b", "execute_tool", { extraAttrs: [
      { key: "gen_ai.tool.name", value: { stringValue: "get" } },
      { key: "gen_ai.tool.call.id", value: { stringValue: "c1" } },
      { key: "gen_ai.tool.call.arguments", value: { stringValue: '{"id": "INV-9"}' } }] });
    const [, out] = await runScript("normalize_trace.py", doc([s]), "--trace-id", "t1");
    // Arguments captured, results not: from_tool_result provenance depends on the result side, so the two must not
    // be one flag.
    assertTrue(at(out, "checks", "arg_capture_seen"));
    assertFalse(at(out, "checks", "result_capture_seen"));
  });
});

describe("TestDetectLoopsSignals", () => {
  const fx = new ScorerFixture();
  const traj = (calls: unknown[]): string => fx.writeJson("t.json", { tool_calls: calls });

  test("test_repeat_and_flailing_report_independently", async () => {
    // 3 identical + 12 distinct calls of one tool: previously the repeat finding suppressed the flailing one and
    // that signal was lost.
    const calls = [...rep({ name: "search", args: { q: "x" } }, 3),
      ...Array.from({ length: 12 }, (_, i) => ({ name: "search", args: { q: i } }))];
    const [, out] = await runScript("detect_loops.py", traj(calls), "--repeat-threshold", 3);
    assertIn("identical-repeat-loop", at(out, "findings"));
    assertIn("possible-flailing", at(out, "findings"));
    assertEqual(at(out, "heavy_tools", 0, "distinct_arg_sets"), 13);
  });

  test("test_pure_repeat_loop_is_not_called_flailing", async () => {
    // One arg set repeated is a repeat loop, not flailing.
    const calls = rep({ name: "get", args: { id: 1 } }, 8);
    const [, out] = await runScript("detect_loops.py", traj(calls), "--repeat-threshold", 3);
    assertIn("identical-repeat-loop", at(out, "findings"));
    assertNotIn("possible-flailing", at(out, "findings"));
  });
});

const SCORERS = ["normalize_trace.py", "score_routing.py", "trajectory_match.py", "score_authz.py", "score_args.py",
  "score_answer.py", "detect_loops.py", "stats.py", "score_execution.py", "reduce_repeats.py"];

// Everything that parses JSON owes the exit-2-with-{"error"} contract. The viewer generator does (it reads run
// records), so it belongs here even though it scores nothing. score_agreement and run_history score no case, but both
// parse JSON read off a run and both were outside this sweep until Step 9b noticed. gate reads results.json off a
// run, so it is in the sweep for the same reason.
const JSON_CLI_SCRIPTS = [...SCORERS, "build_review_viewer.py", "score_agreement.py", "run_history.py", "score_cost.py",
  "gate.py"];

// Every script with a CLI owes --version/--help: both non-scorers stamp the harness version into artifacts that runs
// get compared against, so a silent drift there is a comparability bug. convert_suite is only in THIS set: its input
// is a directory of YAML, not JSON, so malformed JSON is not malformed input to it. judge_run takes a subcommand
// first, so a bare garbage path is a usage error, not malformed JSON; judge_run.test.ts owns its error contract.
// rule_report takes a run DIRECTORY and a required --profile; business_rules.test.ts owns its error contract.
// write_artifact reads Markdown, not JSON; write_artifact.test.ts owns its error contract. prelook_fix takes a
// state directory; prelook_fix.test.ts owns it. candidate, seal_record and cluster_failures (#143) take
// subcommands or directories; optimize_tools.test.ts owns their error contracts.
const CLI_SCRIPTS = [...JSON_CLI_SCRIPTS, "convert_suite.py", "judge_run.py", "rule_report.py", "write_artifact.py",
  "prelook_fix.py", "candidate.py", "seal_record.py", "cluster_failures.py"];

describe("TestHarnessVersion", () => {
  // run/SKILL.md refuses a baseline diff unless the harness versions match, so the version has to be obtainable
  // FROM the harness: otherwise the orchestrating skill invents one and the comparability rule is decorative.
  new ScorerFixture();

  test("test_every_scorer_reports_the_same_version", async () => {
    const seen = new Set<string>();
    for (const name of CLI_SCRIPTS) {
      const proc = await run([...cli(join(SCRIPTS, name)), "--version"]);
      assertEqual(proc.code, 0, `${name}: ${proc.stderr}`);
      seen.add(strip(proc.stdout + proc.stderr));
    }
    assertEqual(seen.size, 1, `scorers disagree on version: ${show(seen)}`);
  });

  test("test_version_matches_the_plugin_manifest", async () => {
    const manifest = loads(readFileSync(join(dirname(SCRIPTS), ".claude-plugin", "plugin.json"), "utf8"));
    const proc = await run([...cli(join(SCRIPTS, "stats.py")), "--version"]);
    assertIn(at(manifest, "version"), proc.stdout + proc.stderr, "HARNESS_VERSION drifted from plugin.json");
  });
});

describe("TestErrorContractAllScorers", () => {
  // The exit-0-verdict / exit-2-JSON contract belongs to EVERY scorer. normalize_trace.py was the one omitted
  // here, and that is exactly where an unguarded shape probe crashed with a traceback.
  const fx = new ScorerFixture();
  const badArgv = (script: string, path: string): string[] => {
    if (script === "normalize_trace.py") return [path, "--trace-id", "t1"];
    if (["trajectory_match.py", "score_args.py", "score_answer.py", "stats.py", "score_execution.py",
      "score_authz.py"].includes(script)) return [path, path];
    return [path];
  };

  test("test_all_scorers_reject_garbage_without_a_traceback", async () => {
    const bad = fx.writeText("bad.json", "{not json");
    for (const script of JSON_CLI_SCRIPTS) await fx.assertCleanError(script, ...badArgv(script, bad));
  });

  test("test_normalize_trace_survives_a_list_of_scalars", async () => {
    // Regression: flatten_otlp probed doc[0] for "resourceSpans" without checking dict-ness -> AttributeError on
    // strings, TypeError on ints.
    for (const payload of ['["a","b"]', "[1,2]", '"just a string"', "42"]) {
      const p = fx.writeText("s.json", payload);
      const [rc, out, err] = await runScript("normalize_trace.py", p, "--trace-id", "t1");
      assertEqual(rc, 2, `${payload}: got rc=${rc}\n${err}`);
      assertNotIn("Traceback", err, payload);
      assertIn("error", out, payload);
    }
  });
});

describe("TestNormalizeTraceRootSpans", () => {
  const fx = new ScorerFixture();
  const doc = (spans: unknown[]): string =>
    fx.writeJson("spans.json", { resourceSpans: [{ scopeSpans: [{ spans }] }] });
  const statusWithParent = async (parent: string | null): Promise<JsonValue> => {
    const s = otelSpan("t1", "aaaa", "chat");
    if (parent !== null) s["parentSpanId"] = parent;
    const [rc, out, err] = await runScript("normalize_trace.py", doc([s]), "--trace-id", "t1");
    assertEqual(rc, 0, err);
    return at(out, "status");
  };

  test("test_zero_parent_ids_are_roots_not_orphans", async () => {
    // Spec-compliant OTLP omits parentSpanId on a root, but non-conformant SDKs and adapter mapping_shims emit an
    // all-zero id. Reading those as a dangling parent marks an intact trace incomplete, which scores every case
    // INFRA_INCOMPLETE and blames the app's tracing.
    for (const parent of [null, "", "0000000000000000", "AAAAAAAAAAA="]) {
      assertEqual(await statusWithParent(parent), "ok", `parentSpanId=${show(parent)}`);
    }
  });

  test("test_a_genuinely_dangling_parent_is_still_incomplete", async () => {
    assertEqual(await statusWithParent("beef"), "incomplete");
  });

  test("test_hex_id_of_zeros_and_letters_is_not_mistaken_for_absent", async () => {
    // a0a0... is a legitimate id; a strip("0") style test would erase it.
    assertEqual(await statusWithParent("a0a0a0a0a0a0a0a0"), "incomplete");
  });
});

describe("TestScoreRoutingOOSReporting", () => {
  const fx = new ScorerFixture();

  test("test_oos_block_present_even_when_not_measurable", async () => {
    // Regression: OOS cases passing via the acceptable set left per_target, so the oos block vanished:
    // indistinguishable from "no leakage".
    const rows = [{ case_id: "c1", expected: "refuse", acceptable: ["refuse", "billing"], observed: "billing" },
      { case_id: "c2", expected: "billing", observed: "billing" }];
    const [, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows), "--oos-route", "refuse");
    assertIn("oos", out);
    assertIsNone(at(out, "oos", "recall"));
    assertIn("not measurable", at(out, "oos", "note"));
  });

  test("test_oos_block_absent_without_the_flag", async () => {
    const rows = [{ case_id: "c1", expected: "billing", observed: "billing" }];
    const [, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertNotIn("oos", out);
  });

  test("test_oos_recall_reports_the_cases_it_did_not_measure", async () => {
    // The field-test shape: two OOS cases route correctly, a third lands in a route target but its acceptable set
    // blessed that. Recall over the measured two is a legitimate 1.0, but reporting it alone reads as "nothing
    // leaked" when one OOS query did reach a route target. Rate without coverage is the misreading; report both.
    const rows = [{ case_id: "c1", expected: "refuse", observed: "refuse" },
      { case_id: "c2", expected: "refuse", observed: "refuse" },
      { case_id: "c3", expected: "refuse", acceptable: ["refuse", "billing"], observed: "billing" }];
    const [, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows), "--oos-route", "refuse");
    assertEqual(at(out, "oos", "recall"), 1.0);
    assertEqual(at(out, "oos", "support"), 2);
    assertEqual(at(out, "oos", "oos_cases"), 3);
    assertEqual(at(out, "oos", "excluded_accepted_alternates"), 1);
    assertIn("2 of 3", at(out, "oos", "note"));
  });

  test("test_oos_note_stays_clean_when_nothing_was_excluded", async () => {
    const rows = [{ case_id: "c1", expected: "refuse", observed: "refuse" },
      { case_id: "c2", expected: "refuse", observed: "billing" }];
    const [, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows), "--oos-route", "refuse");
    assertEqual(at(out, "oos", "excluded_accepted_alternates"), 0);
    assertNotIn("not measured here", at(out, "oos", "note"));
    assertEqual(at(out, "oos", "recall"), 0.5);
  });

  test("test_missing_case_id_names_the_real_problem", async () => {
    const rows = [{ expected: "a", observed: "a" }, { expected: "b", observed: "b" }];
    const [rc, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(rc, 2);
    assertIn("case_id", at(out, "error"));
    assertNotIn("duplicate", at(out, "error"));
  });
});

describe("TestScoreAnswerRegexBudget", () => {
  const fx = new ScorerFixture();

  test("test_catastrophic_backtracking_is_unscorable_not_a_hang", async () => {
    const p = fx.writeText("a.txt", "a".repeat(40) + "b");
    const [rc, out, err] = await runScript("score_answer.py", p,
      fx.writeJson("e.json", { answer: { must_contain: ["/(a+)+$/"] } }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "unscored");
    assertEqual(at(out, "unscorable"), 1);
    assertIn("backtracking", at(out, "checks", 0, "reason"));
  });
});

describe("TestStatsOneSidedZ", () => {
  const fx = new ScorerFixture();

  test("test_mde_uses_the_one_sided_z_of_the_test_it_reports", async () => {
    // n=10, no discordant pairs -> p_disc floors at 1/n, so MDE = z_sum(0.05, 0.8) * sqrt(0.1/10) = z * 0.1.
    // one-sided 2.4865 -> 0.249;  two-sided 2.8016 -> 0.280 (the old bug).
    const rows = Array.from({ length: 10 }, (_, i) => ({ case_id: `c${i}`, verdict: "pass" }));
    const p = fx.writeJsonl("b.jsonl", rows);
    const [rc, out, err] = await runScript("stats.py", p, p);
    assertEqual(rc, 0, err);
    assertAlmostEqual(at(out, "min_detectable_effect_at_this_n"), 0.249, { places: 3 });
  });
});

describe("TestStatsMcNemarAndMDE", () => {
  const fx = new ScorerFixture();
  const runs = (base: string[], cand: string[]): [string, string] => [
    fx.writeJsonl("b.jsonl", base.map((v, i) => ({ case_id: `c${i}`, verdict: v }))),
    fx.writeJsonl("c.jsonl", cand.map((v, i) => ({ case_id: `c${i}`, verdict: v }))),
  ];

  test("test_mcnemar_two_sided_is_named_and_doubles_the_one_sided_tail", async () => {
    // Same fixture as test_alpha_gates_the_reported_test_not_keep: b01=6, b10=1 -> one-sided sign test p=0.0625,
    // so the two-sided McNemar exact test must be exactly 2x that (both read the same Binomial(7, 0.5) tail,
    // one-sided vs two-sided).
    const base = [...rep("fail", 6), ...rep("pass", 44)];
    const cand = [...rep("pass", 6), ...rep("fail", 1), ...rep("pass", 43)];
    const [b, c] = runs(base, cand);
    const [, out] = await runScript("stats.py", b, c);
    assertAlmostEqual(at(out, "mcnemar_exact_p_two_sided"), 0.125, { places: 5 });
    assertAlmostEqual(at(out, "mcnemar_exact_p_two_sided"), 2 * (at(out, "sign_test_p_one_sided") as number),
      { places: 5 });
    assertFalse(at(out, "mcnemar_significant_at_alpha"));
    assertIn("mcnemar_note", out);
    assertIn("chi-square", at(out, "mcnemar_note"));
  });

  test("test_mcnemar_caps_at_one_when_symmetric", async () => {
    // b01=2, b10=2: no directional evidence either way, two-sided exact p must saturate at 1.0, not overflow past
    // it.
    const base = [...rep("fail", 2), ...rep("pass", 8)];
    const cand = [...rep("pass", 2), ...rep("fail", 2), ...rep("pass", 6)];
    const [b, c] = runs(base, cand);
    const [, out] = await runScript("stats.py", b, c);
    assertEqual(at(out, "fixed_by_candidate"), 2);
    assertEqual(at(out, "broken_by_candidate"), 2);
    assertEqual(at(out, "mcnemar_exact_p_two_sided"), 1.0);
  });

  test("test_mde_reported_in_plain_language", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ case_id: `c${i}`, verdict: "pass" }));
    const p = fx.writeJsonl("b.jsonl", rows);
    const [, out] = await runScript("stats.py", p, p);
    assertIn("min_detectable_effect_explained", out);
    const explained = at(out, "min_detectable_effect_explained");
    assertIn("n=10", explained);
    assertIn("%", explained);
  });
});

describe("TestScoreExecution", () => {
  // Execution-accuracy: grade the result set, not the prose around it.
  const fx = new ScorerFixture();
  const score = (actual: unknown, expect: unknown): Promise<[number, Payload, string]> =>
    runScript("score_execution.py", fx.writeJson("a.json", actual), fx.writeJson("e.json", expect));

  test("test_scalar_exact_match", async () => {
    const [, out] = await score({ scalar: 7 }, { result: { scalar: 7 } });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_licences_stub_scenario_fails", async () => {
    // The flagship case: a stub tool returns [] and the bot confidently says "0". A prose scorer waves it through;
    // execution accuracy does not: ground truth is 3 expiring.
    const [, out] = await score({ scalar: 0 }, { result: { scalar: 3 } });
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "checks", 0, "expected"), 3);
    assertEqual(at(out, "checks", 0, "actual"), 0);
  });

  test("test_scalar_type_aware_matches", async () => {
    // 7 == "7" == "7.0"; "1,200" == 1200; "$5" == 5; "45%" == 45.
    for (const [expected, actual] of [[7, "7"], [7, "7.0"], [1200, "1,200"], [5, "$5"], [45, "45%"],
      [1200, "1200 hrs"]] as [number, string][]) {
      const [, out] = await score({ scalar: actual }, { result: { scalar: expected } });
      assertEqual(at(out, "verdict"), "pass", `${show(expected)} vs ${show(actual)}`);
    }
  });

  test("test_string_scalar_is_case_insensitive", async () => {
    const [, out] = await score({ scalar: "night" }, { result: { scalar: "Night" } });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_bool_is_not_coerced_to_number", async () => {
    // YAML/JSON true must not compare equal to 1 and silently pass.
    const [, out] = await score({ scalar: true }, { result: { scalar: 1 } });
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_float_tolerance", async () => {
    let [, out] = await score({ scalar: 3.14 }, { result: { scalar: 3.1, float_tolerance: 0.05 } });
    assertEqual(at(out, "verdict"), "pass");
    [, out] = await score({ scalar: 3.14 }, { result: { scalar: 3.1, float_tolerance: 0.01 } });
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_rows_bag_equal_ignores_order", async () => {
    const expected = [{ role: "nurse", n: 7 }, { role: "doctor", n: 2 }];
    const actual = [{ role: "doctor", n: 2 }, { role: "nurse", n: 7 }];
    const [, out] = await score({ rows: actual }, { result: { rows: expected } });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_rows_ordered_fails_when_reordered", async () => {
    const expected = [{ role: "nurse" }, { role: "doctor" }];
    const actual = [{ role: "doctor" }, { role: "nurse" }];
    const [, out] = await score({ rows: actual }, { result: { rows: expected, ordered: true } });
    assertEqual(at(out, "verdict"), "fail");
  });

  test("ordered rows with an extra trailing row fail", async () => {
    // #327: every expected row matches in its place, so only the length tells the two apart.
    const expected = [{ role: "nurse" }, { role: "doctor" }];
    const spec = { result: { rows: expected, ordered: true } };
    let [, out] = await score({ rows: expected }, spec);
    assertEqual(at(out, "verdict"), "pass");
    [, out] = await score({ rows: [...expected, { role: "porter" }] }, spec);
    assertEqual(at(out, "verdict"), "fail");
  });

  test("ordered rows with a missing last row fail", async () => {
    // #327: every actual row matches in its place, so only the length tells the two apart.
    const expected = [{ role: "nurse" }, { role: "doctor" }];
    const spec = { result: { rows: expected, ordered: true } };
    let [rc, out, err] = await score({ rows: expected }, spec);
    assertEqual([rc, at(out, "verdict")], [0, "pass"], err);
    [rc, out, err] = await score({ rows: expected.slice(0, 1) }, spec);
    assertEqual([rc, at(out, "verdict")], [0, "fail"], err);
  });

  test("test_rows_ambiguous_tolerance_still_matches", async () => {
    // Regression (R1 blocker): with float tolerance, "equal" is non-exclusive, so greedy first-fit could consume a
    // row a later expected row needs and report a spurious mismatch. A valid perfect matching exists here
    // (1.0<->1.0, 1.4<->1.2 at tol 0.3) and must be found.
    const expected = [{ v: F(1.0) }, { v: 1.4 }];
    const actual = [{ v: 1.2 }, { v: F(1.0) }];
    const [, out] = await score({ rows: actual }, { result: { rows: expected, float_tolerance: 0.3 } });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_rows_multiplicity_matters", async () => {
    // [a,a,b] != [a,b,b] as multisets even though the sets are equal.
    const expected = [{ x: "a" }, { x: "a" }, { x: "b" }];
    const actual = [{ x: "a" }, { x: "b" }, { x: "b" }];
    const [, out] = await score({ rows: actual }, { result: { rows: expected } });
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_rows_extra_columns_in_actual_ignored", async () => {
    // Expected row set is the spec; columns the app also returned are noise.
    const expected = [{ role: "nurse", n: 7 }];
    const actual = [{ role: "nurse", n: 7, dept: "ICU", id: 42 }];
    const [, out] = await score({ rows: actual }, { result: { rows: expected } });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_rows_missing_expected_column_fails", async () => {
    const expected = [{ role: "nurse", n: 7 }];
    const actual = [{ role: "nurse" }]; // dropped the counted column
    const [, out] = await score({ rows: actual }, { result: { rows: expected } });
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_scalar_row_lists", async () => {
    const [, out] = await score({ rows: ["b", "a"] }, { result: { rows: ["a", "b"] } });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_empty_result_set_matches_empty", async () => {
    const [, out] = await score({ rows: [] }, { result: { rows: [] } });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_missing_actual_is_unscored_not_fail", async () => {
    // Runner could not extract a result (no content capture / prose only): an unread result must never be scored
    // as a mismatch.
    const [, out] = await score({ missing: true, reason: "no content capture" }, { result: { scalar: 3 } });
    assertEqual(at(out, "verdict"), "unscored");
    assertEqual(at(out, "unscorable"), 1);
  });

  test("test_no_result_expectation_is_unscored", async () => {
    const [, out] = await score({ scalar: 7 }, { answer: { must_contain: [] } });
    assertEqual(at(out, "verdict"), "unscored");
    assertEqual(at(out, "checks"), []);
  });

  test("test_both_scalar_and_rows_exits_2", async () => {
    const [rc, out] = await score({ scalar: 7 }, { result: { scalar: 7, rows: [] } });
    assertEqual(rc, 2);
    assertIn("scalar", at(out, "error"));
  });

  test("test_explicit_columns_still_ignores_extra_actual_columns", async () => {
    // The regression: an explicit `columns` list used to collapse with the omitted case, flipping to
    // bare-scalar-row mode where whole rows are compared as JSON. That FAILED this correct result set because the
    // app returned extra columns the spec says to ignore.
    const expected = [{ role: "nurse", n: 7 }];
    const actual = [{ role: "nurse", n: 7, dept: "ICU" }];
    const [, out] = await score({ rows: actual }, { result: { rows: expected, columns: ["role", "n"] } });
    assertEqual(at(out, "verdict"), "pass");
    assertEqual(at(out, "checks", 0, "columns"), ["role", "n"]);
  });

  test("test_explicit_columns_narrows_the_comparison", async () => {
    // An explicit list is also a real narrowing: differ outside it -> pass.
    const [, out] = await score({ rows: [{ role: "nurse", n: 999 }] },
      { result: { rows: [{ role: "nurse", n: 7 }], columns: ["role"] } });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_empty_columns_list_exits_2", async () => {
    // Comparing zero columns makes every row equal: a vacuous pass. Loud error beats a silently meaningless
    // verdict.
    const [rc, out] = await score({ rows: [{ role: "nurse" }] }, { result: { rows: [{ role: "nurse" }], columns: [] } });
    assertEqual(rc, 2);
    assertIn("columns", at(out, "error"));
  });

  test("test_non_list_columns_exits_2", async () => {
    const [rc, out] = await score({ rows: [{ role: "nurse" }] },
      { result: { rows: [{ role: "nurse" }], columns: "role" } });
    assertEqual(rc, 2);
    assertIn("columns", at(out, "error"));
  });
});

describe("TestReduceRepeats", () => {
  // pass^k / pass@k reliability reducer over repeats of the SAME case.
  const fx = new ScorerFixture();
  const repeats = (caseRepeats: [string, string[]][]): string =>
    fx.writeJsonl("repeats.jsonl", caseRepeats.flatMap(([cid, vs]) => vs.map((v) => ({ case_id: cid, verdict: v }))));

  test("test_pass_at_k_and_pass_hat_k_known_values", async () => {
    // n=4 repeats, c=3 passes, k=2:
    // pass@k = 1 - C(1,2)/C(4,2) = 1 - 0/6 = 1.0 (already succeeded more than k could possibly miss)
    // pass^k = C(3,2)/C(4,2) = 3/6 = 0.5
    const p = repeats([["c1", ["pass", "pass", "pass", "fail"]]]);
    const [rc, out] = await runScript("reduce_repeats.py", p, "--k", 2);
    assertEqual(rc, 0);
    assertEqual(at(out, "k"), 2);
    const kase = at(out, "per_case", 0);
    assertEqual(at(kase, "n"), 4);
    assertEqual(at(kase, "c"), 3);
    assertAlmostEqual(at(kase, "pass_at_k"), 1.0, { places: 4 });
    assertAlmostEqual(at(kase, "pass_hat_k"), 0.5, { places: 4 });
    assertAlmostEqual(at(out, "flakiness_gap"), 0.5, { places: 4 });
  });

  test("test_tau_bench_shape_high_pass_at_k_low_pass_hat_k", async () => {
    // Every case succeeds at least once (pass@k=1) but not on every repeat, so pass^k < 1 - the tau-bench >60%
    // pass^1 / <25% pass^8 pattern a single run would hide; the gap must be positive.
    const p = repeats([["c1", ["pass", "fail", "pass", "pass"]], ["c2", ["pass", "pass", "fail", "pass"]]]);
    const [, out] = await runScript("reduce_repeats.py", p, "--k", 4);
    assertEqual(at(out, "pass_at_k"), 1.0);
    assertLess(at(out, "pass_hat_k"), 1.0);
    assertGreater(at(out, "flakiness_gap"), 0.0);
  });

  test("test_default_k_is_smallest_repeat_count", async () => {
    // No --k given: use the smallest repeat count present so every case contributes, rather than erroring or
    // silently dropping a case.
    const p = repeats([["c1", rep("pass", 4)], ["c2", ["pass", "fail"]]]);
    const [rc, out] = await runScript("reduce_repeats.py", p);
    assertEqual(rc, 0);
    assertEqual(at(out, "k"), 2);
  });

  test("test_k_larger_than_some_case_repeats_errors", async () => {
    const p = repeats([["c1", rep("pass", 4)], ["c2", ["pass", "fail"]]]);
    const [rc, out] = await runScript("reduce_repeats.py", p, "--k", 3);
    assertEqual(rc, 2);
    assertIn("c2", at(out, "error"));
  });

  test("test_non_binary_verdict_rejected", async () => {
    const p = repeats([["c1", ["pass", "unscored"]]]);
    const [rc, out] = await runScript("reduce_repeats.py", p, "--k", 1);
    assertEqual(rc, 2);
    assertIn("pass", at(out, "error"));
  });

  test("test_all_pass_all_k_gives_zero_gap", async () => {
    const p = repeats([["c1", rep("pass", 3)], ["c2", rep("pass", 3)]]);
    const [, out] = await runScript("reduce_repeats.py", p, "--k", 3);
    assertEqual(at(out, "pass_at_k"), 1.0);
    assertEqual(at(out, "pass_hat_k"), 1.0);
    assertEqual(at(out, "flakiness_gap"), 0.0);
  });
});

describe("TestScoreRoutingOOSLabelInvariance", () => {
  // --oos-route only RENAMES a label to the __oos__ sentinel. Renaming must not change any verdict, so every metric
  // has to be invariant under the flag for rows that pass either way.
  const fx = new ScorerFixture();
  const ROWS = [{ case_id: "c1", expected: "billing", acceptable: ["refuse"], observed: "refuse" },
    { case_id: "c2", expected: "billing", observed: "billing" }];

  test("test_oos_route_in_the_acceptable_set_still_passes", async () => {
    // The bug: expected/observed were rewritten to __oos__ but `acceptable` was left holding the raw route name, so
    // the membership test missed and a case that passes without the flag was scored a mismatch WITH it: accuracy
    // 1.0 dropped to 0.5. An OOS route is a legitimate alternate for an ambiguous in-scope query (the field-test
    // corpus has exactly this shape), and a manufactured failure is the one outcome this harness must never
    // produce.
    const p = fx.writeJsonl("r.jsonl", ROWS);
    const [, out] = await runScript("score_routing.py", p, "--oos-route", "refuse");
    assertEqual(at(out, "accuracy"), 1.0);
    assertEqual(at(out, "accepted_alternates", "count"), 1);
    assertNotIn("__oos__", get(at(out, "confusion_matrix") as PyDict, "billing", new PyDict()));
  });

  test("test_verdicts_are_identical_with_and_without_the_flag", async () => {
    const p = fx.writeJsonl("r.jsonl", ROWS);
    const [, without] = await runScript("score_routing.py", p);
    const [, withFlag] = await runScript("score_routing.py", p, "--oos-route", "refuse");
    for (const key of ["accuracy", "confusion_matrix", "per_target"]) {
      assertEqual(at(without, key), at(withFlag, key), key);
    }
  });

  test("test_route_acceptable_alias_is_mapped_too", async () => {
    // The case-format spelling goes through the same alias rewrite, so it has to reach the same normalization.
    const p = fx.writeJsonl("r.jsonl", [
      { case_id: "c1", route: "billing", route_acceptable: ["refuse"], observed: "refuse" }]);
    const [, out] = await runScript("score_routing.py", p, "--oos-route", "refuse");
    assertEqual(at(out, "accuracy"), 1.0);
  });
});
