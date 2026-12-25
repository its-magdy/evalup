// validate_cases' finding-by-finding tests, ported from the Python suite (stage 6), part 1: the clean suite, the
// ERROR findings, the expect-to-layer map, unsupported regexes, the WARN findings and conversation cases. The script
// runs as a real subprocess (tests-ts/fixtures/lane3-validate.ts). Part 2 is validate_cases_c.test.ts.
import { describe, test } from "bun:test";

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { type JsonValue, PyDict, dumps, values } from "../scripts/_pyjson.ts";
import { pyRepr, sortedStrs } from "../scripts/_pystr.ts";
import {
  assertEqual,
  assertIn,
  assertIsNone,
  assertNotIn,
  assertTrue,
  subTests,
  withSubTests,
} from "./support/assert.ts";
import { cli, run } from "./support/proc.ts";
import { pd } from "./support/runner.ts";
import {
  HUMAN_SIGNERS,
  RELAYED_SIGNERS,
  SCRIPT,
  allLayersEnabled,
  conversation,
  goodCase,
  runValidate,
  validateFixture,
} from "./fixtures/lane3-validate.ts";
import { at } from "./twins.ts";

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
const msgOf = (f: PyDict): string => f.get("message") as string;
const summaryOf = (out: JsonValue | null): JsonValue => at(out, "summary");

describe("TestCleanSuite", () => {
  const fx = validateFixture();

  test("test_clean_suite_exits_0_with_no_findings", async () => {
    const [rc, out, err] = await fx.validate([goodCase()]);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "findings"), []);
    assertEqual(at(out, "error_count"), 0);
    assertEqual(at(out, "warn_count"), 0);
  });

  test("test_summary_shape", async () => {
    const cases = [
      goodCase("a-happy-1", { test_type: "MFT", split: ["full", "smoke"] }),
      goodCase("b-edge-2", { category: "edge", test_type: "INV", split: ["full"], metamorphic_parent: "a-happy-1",
        expect: { result: { scalar: 7 }, http: { status: 200 } } }),
      goodCase("c-oos-3", { category: "oos", split: ["holdout"], expect: { http: { status: 400 } } }),
    ];
    const [, out] = await fx.validate(cases);
    const summary = summaryOf(out);
    assertEqual(at(summary, "cases"), 3);
    assertEqual(at(summary, "by_category"), { edge: 1, happy: 1, oos: 1 });
    assertEqual(at(summary, "by_test_type"), { INV: 1, MFT: 2 });
    // Counted per split, not per membership list: "how many are sealed" has to be readable without re-adding the
    // lists by hand.
    assertEqual(at(summary, "by_split"), { full: 2, holdout: 1, smoke: 1 });
    assertEqual(at(summary, "by_graded_layer", "answer_quality"), 1);
    assertEqual(at(summary, "by_graded_layer", "execution"), 1);
    assertEqual(at(summary, "http_only"), 1);
    // The http-only case is the ERROR; the other two are clean.
    assertEqual(fx.codes(out), ["no_graded_layer"]);
  });

  test("test_usable_by_split_counts_only_accepted_gating_cases", async () => {
    // optimize/SKILL.md precondition 2 reads `full`'s count: a human accepted the case, it gates, and it is not a
    // canary. Every split is a key, zero included. A sealed pending case reads 0 here, which is why optimize counts
    // the holdout by `by_split`, never by this.
    const cases = [
      goodCase("a-ok-1", { split: ["full", "smoke"] }),
      goodCase("b-pending-2", { gating: false, review: { status: "pending" } }),
      goodCase("c-not-gating-3", { gating: false }),
      goodCase("d-machine-4", { review: { status: "accepted", by: "generate-review" } }),
      goodCase("e-canary-5", { split: ["full", "smoke", "canary"], expect: { result: { scalar: 7 } } }),
      goodCase("f-sealed-6", { split: ["holdout"], gating: false, review: { status: "pending" } }),
      goodCase("g-quarantined-7", { review: { status: "quarantined" } }),
      goodCase("h-no-reviewer-8", { review: { status: "accepted" } }),
    ];
    const [, out] = await fx.validate(cases);
    const summary = summaryOf(out);
    assertEqual(at(summary, "by_split"), { canary: 1, full: 7, holdout: 1, smoke: 2 });
    assertEqual(at(summary, "usable_by_split"), { canary: 0, full: 1, holdout: 0, smoke: 1 });
    // The gap to by_split, explained: one reason per case, per split.
    assertEqual(at(summary, "unusable_by_split"), {
      canary: { canary: 1 },
      full: { canary: 1, machine_signed: 2, not_gating: 1, review_pending: 1, review_quarantined: 1 },
      holdout: { review_pending: 1 },
      smoke: { canary: 1 },
    });
    for (const [name, n] of at(summary, "by_split") as PyDict) {
      const reasons = values(at(summary, "unusable_by_split", name) as PyDict) as number[];
      assertEqual(n, (at(summary, "usable_by_split", name) as number) + reasons.reduce((s, x) => s + x, 0));
    }
  });

  test("test_a_quarantined_sealed_case_is_counted_apart", async () => {
    // optimize step 2 (optimize-plan) takes the quarantined holdout cases out of its headroom, from
    // `unusable_by_split.holdout.review_quarantined` (#142): every sealed case is pending, so the key is absent until
    // one is quarantined, and a pending one is never in it.
    const sealed = { split: ["holdout"], gating: false };
    const cases = [goodCase("a-sealed-1", { review: { status: "pending" }, ...sealed }),
      goodCase("b-sealed-2", { review: { status: "pending" }, ...sealed })];
    let [, out] = await fx.validate(cases);
    assertEqual(at(out, "summary", "unusable_by_split", "holdout"), { review_pending: 2 });
    cases[1] = goodCase("b-sealed-2", { review: { status: "quarantined" }, ...sealed });
    [, out] = await fx.validate(cases);
    assertEqual(at(out, "summary", "unusable_by_split", "holdout"), { review_pending: 1, review_quarantined: 1 });
  });

  test("test_accepts_jsonl_and_wrapper_and_stdin", async () => {
    const c = goodCase();
    const caps = fx.writeJson("all-enabled.json", allLayersEnabled());
    const jsonl = join(fx.tmp, "cases.jsonl");
    writeFileSync(jsonl, dumps(c) + "\n");
    assertEqual((await runValidate(["--cases", jsonl, "--capabilities", caps]))[0], 0);
    let [rc] = await fx.validate({ cases: [c] });
    assertEqual(rc, 0);
    let out: JsonValue | null;
    [rc, out] = await runValidate(["--cases", "-", "--capabilities", caps], dumps([c]));
    assertEqual(rc, 0);
    assertEqual(at(out, "summary", "cases"), 1);
  });

  test("test_version_flag", async () => {
    const proc = await run([...cli(SCRIPT), "--version"]);
    assertEqual(proc.code, 0);
    assertIn("evalup harness", proc.stdout);
  });
});

describe("TestErrorFindings", () => {
  const fx = validateFixture();

  test("test_duplicate_id", async () => {
    const f = await fx.assertFinds("duplicate_id", [goodCase("dup-happy-1"), goodCase("dup-happy-1")]);
    assertEqual(f.get("case_id"), "dup-happy-1");
  });

  test("test_missing_id", async () => {
    const c = goodCase();
    c.delete("id");
    await fx.assertFinds("missing_id", [c]);
  });

  test("test_unsafe_id", async () => {
    // Same rule the runner enforces at exit 2 (_common.unsafe_case_id).
    await withSubTests(async (subTest) => {
      for (const bad of ["../../etc/x", "/abs/path", "a/b", ".hidden", "has space"]) {
        await subTest(`case_id=${pyRepr(bad)}`, () => fx.assertFinds("unsafe_id", [goodCase(bad)]));
      }
      for (const fine of ["c-9e05b3f4", "billing_refund.v2", "dup-happy-1"]) {
        await subTest(`case_id=${pyRepr(fine)}`, async () => {
          const [, out, err] = await fx.validate([goodCase(fine)]);
          assertNotIn("unsafe_id", fx.codes(out), err);
        });
      }
    });
  });

  test("test_bad_category", async () => {
    await fx.assertFinds("bad_category", [goodCase(undefined, { category: "hapy" })]);
  });

  test("test_missing_split", async () => {
    // Absent `split` used to pass silently -- the case is then selected by no run mode, and a case meant to be
    // sealed is sealed by nothing.
    const c = goodCase();
    c.delete("split");
    const f = await fx.assertFinds("missing_split", [c]);
    assertIn("FIELD", msgOf(f));
    // An empty list is the same statement, spelled differently.
    await fx.assertFinds("missing_split", [goodCase(undefined, { split: [] })]);
  });

  test("test_missing_test_type", async () => {
    const c = goodCase();
    c.delete("test_type");
    const f = await fx.assertFinds("missing_test_type", [c]);
    assertIn("ORACLE", msgOf(f));
  });

  test("test_missing_template_id_key", async () => {
    // PRESENCE, not truthiness: absent means nobody decided, explicit null means the author declared a one-off
    // (case-format.md).
    const c = goodCase();
    c.delete("template_id");
    c.delete("instantiation_params");
    await fx.assertFinds("missing_template_id", [c]);
    // The declared one-off is clean.
    const [rc, out, err] = await fx.validate([goodCase(undefined, { template_id: null, instantiation_params: null })]);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "findings"), []);
    assertEqual(at(out, "summary", "one_off"), 1);
  });

  test("test_missing_metamorphic_parent", async () => {
    // Without this, `test_type: INV` on an ordinary case would buy the suite's metamorphic coverage credit for free.
    for (const testType of ["INV", "DIR"]) {
      const f = await fx.assertFinds("missing_metamorphic_parent", [goodCase(undefined, { test_type: testType })]);
      assertIn(testType, msgOf(f));
    }
    // With a parent present it is clean.
    assertEqual((await fx.validate([goodCase("p-happy-1"),
      goodCase("c-happy-2", { test_type: "INV", metamorphic_parent: "p-happy-1" })]))[0], 0);
  });

  test("test_bad_test_type", async () => {
    await fx.assertFinds("bad_test_type", [goodCase(undefined, { test_type: "mft" })]);
  });

  test("test_no_graded_layer_http_only", async () => {
    const f = await fx.assertFinds("no_graded_layer", [goodCase(undefined, { expect: { http: { status: 200 } } })]);
    assertIn("liveness", msgOf(f));
  });

  test("test_no_graded_layer_when_layer_disabled", async () => {
    const caps = fx.writeJson("caps.json", { routing: { enabled: false }, execution: { enabled: true } });
    const cases = [goodCase(undefined, { expect: { route: "billing" } })];
    const f = await fx.assertFinds("no_graded_layer", cases, ["--capabilities", caps]);
    assertIn("routing", msgOf(f));
    // The same case is fine while routing is enabled.
    assertEqual((await fx.validate(cases))[0], 0);
  });

  test("test_enabled_layer_with_http_still_passes", async () => {
    const caps = fx.writeJson("caps.json", { routing: { enabled: true } });
    const [rc, out] = await fx.validate([goodCase(undefined, { expect: { route: "billing", http: { status: 200 } } })],
      "--capabilities", caps);
    assertEqual(rc, 0);
    assertEqual(at(out, "summary", "http_only"), 0);
  });

  test("test_dangling_metamorphic_parent", async () => {
    await fx.assertFinds("dangling_metamorphic_parent", [goodCase(undefined, { metamorphic_parent: "nope-happy-9" })]);
    // Present parent -> clean.
    assertEqual((await fx.validate([goodCase("p-happy-1"),
      goodCase("c-happy-2", { metamorphic_parent: "p-happy-1" })]))[0], 0);
  });

  test("test_template_without_params", async () => {
    await fx.assertFinds("template_without_params",
      [goodCase(undefined, { template_id: "shift_count", instantiation_params: {} })]);
  });

  test("test_params_without_template", async () => {
    await fx.assertFinds("params_without_template",
      [goodCase(undefined, { template_id: null, instantiation_params: { role: "nurse" } })]);
  });

  test("test_bad_order_mode", async () => {
    await fx.assertFinds("bad_order_mode", [goodCase(undefined, { expect: {
      tools: { order: ["a", "b"], order_mode: "ordered" } } })]);
  });

  test("test_any_of_shapes", async () => {
    // #51: any_of is a list of non-empty lists; the scorer exits 2 on every shape below, so the linter names each
    // one first.
    const shapes: [unknown, string][] = [
      [["a", "b"], "any_of_flat"],
      [[["a"], "b"], "any_of_flat"],
      ["a", "bad_any_of"],
      [[], "bad_any_of"],
      [null, "bad_any_of"],
      [[["a"], []], "bad_any_of"],
      [[[1]], "bad_any_of"],
    ];
    await subTests(([anyOf]) => `any_of=${pyRepr(anyOf)}`, shapes, ([anyOf, code]) =>
      fx.assertFinds(code, [goodCase(undefined, { expect: { tools: { any_of: anyOf } } })]));
    await fx.assertFinds("any_of_with_order", [goodCase(undefined, { expect: {
      tools: { any_of: [["a"]], order: ["a"] } } })]);
    // Split across every_turn and a turn, they merge into the same pair.
    let f = await fx.assertFinds("any_of_with_order", [conversation(undefined,
      [{ user: "x", expect: { tools: { order: ["c"] } } }, { user: "y" }],
      { every_turn: { tools: { any_of: [["a"], ["b"]] } } })]);
    assertIn("input.turns[0].expect", msgOf(f));
    f = await fx.assertFinds("any_of_with_order", [conversation(undefined, null,
      { every_turn: { tools: { order: ["c"] } }, expect: { tools: { any_of: [["a"]] } } })]);
    assertIn("final turn", msgOf(f));
    const [rc, out, err] = await fx.validate([goodCase(undefined, { expect: { tools: {
      subset: ["s"], any_of: [["a"], ["b", "c"]], forbidden: ["w"] } } })]);
    assertEqual([rc, at(out, "findings")], [0, []], err);
  });

  test("test_order_refused_before_stable", async () => {
    // #51: the trajectory layer is on at `early` for which tools were called; a tool SEQUENCE waits for stage:
    // stable.
    const c = goodCase(undefined, { expect: { tools: { order: ["a", "b"] } } });
    const early = fx.writeJson("early.json", { schema_version: 1, stage: "early" });
    let f = await fx.assertFinds("order_before_stable", [c], ["--profile", early]);
    assertIn("stage: early", msgOf(f));
    // On a checkpoint and on every_turn too, named by where it sits.
    f = await fx.assertFinds("order_before_stable", [conversation(undefined, null,
      { every_turn: { tools: { order: ["a"] } } })], ["--profile", early]);
    assertTrue(msgOf(f).startsWith("every_turn.tools.order"));
    const ok = fx.writeJson("ok.json", { schema_version: 1, stage: "stable" });
    let [rc, out, err] = await fx.validate([c], "--profile", ok);
    assertEqual([rc, at(out, "findings")], [0, []], err);
    // subset/forbidden/any_of are not order: fine at early.
    [rc, out, err] = await fx.validate([goodCase(undefined, { expect: { tools: {
      subset: ["a"], any_of: [["b"], ["c"]], forbidden: ["w"] } } })], "--profile", early);
    assertEqual([rc, at(out, "findings")], [0, []], err);
    // No stage, or no profile: nothing to check against.
    [rc, out, err] = await fx.validate([c]);
    assertEqual(rc, 0, err);
  });

  test("test_legacy_stage_names_still_work", async () => {
    // #42/#38: a pre-#42 profile keeps its meaning. pre-stability reads as early (order refused), traffic/production
    // as stable (order allowed), each with a stage_renamed WARN that --strict leaves a WARN, because it is a
    // migration, not a defect in the suite.
    const c = goodCase(undefined, { expect: { tools: { order: ["a", "b"] } } });
    const combos: [string, string, string[]][] = [];
    for (const [old, neu] of [["pre-stability", "early"], ["traffic", "stable"], ["production", "stable"]] as const) {
      for (const strict of [[], ["--strict"]]) combos.push([old, neu, strict]);
    }
    await subTests(([old, , strict]) => `stage=${pyRepr(old)}, strict=${strict.length > 0 ? "True" : "False"}`,
      combos, async ([old, neu, strict]) => {
        const prof = fx.writeJson("old.json", { schema_version: 1, stage: old });
        const [rc, out, err] = await fx.validate([c], "--profile", prof, ...strict);
        assertNotIn("Traceback", err, err);
        const findings = at(out, "findings") as PyDict[];
        const renamed = findings.filter((f) => f.get("code") === "stage_renamed");
        assertEqual(renamed.length, 1, dumps(findings));
        assertEqual((renamed[0] as PyDict).get("severity"), "WARN");
        assertIn(`stage: ${neu}`, msgOf(renamed[0] as PyDict));
        const refused = findings.filter((f) => f.get("code") === "order_before_stable");
        assertEqual(refused.length > 0, neu === "early", dumps(out));
        if (refused.length > 0) {
          // Names what the file says, not only the mapping.
          assertIn(`stage: ${old} (read as ${neu})`, msgOf(refused[0] as PyDict));
        }
        assertEqual(rc, neu === "early" ? 1 : 0, dumps(out));
      });
    // The quickstart's validator run must not grow a finding: the new names produce none.
    for (const stage of ["early", "stable"]) {
      const prof = fx.writeJson("new.json", { schema_version: 1, stage });
      const [rc, out] = await fx.validate([goodCase()], "--profile", prof, "--strict");
      assertEqual([rc, at(out, "findings")], [0, []], stage);
    }
  });

  test("test_unknown_stage_warns_and_reads_as_early", async () => {
    const prof = fx.writeJson("bad.json", { schema_version: 1, stage: "beta" });
    const f = await fx.assertFinds("unknown_stage", [goodCase()], ["--profile", prof], "WARN");
    assertIn("early, stable", msgOf(f));
    // Read as early: order is still refused.
    await fx.assertFinds("order_before_stable", [goodCase(undefined, { expect: { tools: { order: ["a"] } } })],
      ["--profile", prof]);
    // --strict promotes it like any other WARN.
    await fx.assertFinds("unknown_stage", [goodCase()], ["--profile", prof, "--strict"]);
  });

  test("test_bad_call_scope", async () => {
    await fx.assertFinds("bad_call_scope", [goodCase(undefined, { expect: {
      args: { search: { calls: "every", q: "invoices" } } } })]);
  });

  test("test_empty_columns", async () => {
    await fx.assertFinds("empty_columns", [goodCase(undefined, { expect: {
      result: { rows: [{ n: 1 }], columns: [] } } })]);
  });

  test("test_vacuous_args_entry", async () => {
    await fx.assertFinds("vacuous_args_entry", [goodCase(undefined, { expect: { args: { search: { calls: "all" } } } })]);
  });

  test("test_both_scalar_and_rows", async () => {
    await fx.assertFinds("both_scalar_and_rows", [goodCase(undefined, { expect: {
      result: { scalar: 7, rows: [{ n: 7 }] } } })]);
  });

  test("test_neither_scalar_nor_rows", async () => {
    await fx.assertFinds("neither_scalar_nor_rows", [goodCase(undefined, { expect: {
      result: { reference_query: "SELECT 1" } } })]);
  });

  test("test_unquoted_bool_or_number", async () => {
    const f = await fx.assertFinds("unquoted_bool_or_number", [goodCase(undefined, { expect: {
      answer: { must_contain: ["ok", true], must_not_contain: [7] } } })]);
    assertEqual(f.get("case_id"), "billing-happy-0000abcd");
    const [, out] = await fx.validate([goodCase(undefined, { expect: {
      answer: { must_contain: [true], must_not_contain: [7] } } })]);
    assertEqual(fx.codes(out).filter((c) => c === "unquoted_bool_or_number").length, 2);
  });

  test("test_state_only_case_is_an_error_not_a_free_pass", async () => {
    // Step 10. `expect.state` used to map onto the trajectory layer, so a case whose only expectation was an
    // end-state assertion earned the graded stamp -- and run_cases then scored `state` unscored (no state-diff
    // scorer exists) and rolled the case up to `pass` off its `http` row alone. A case that cannot fail is precisely
    // what no_graded_layer exists to stop, so the mapping is gone and the ERROR names the reserved key rather than
    // claiming the case asserts nothing.
    const c = goodCase("c-state", { expect: { state: { unchanged: true } } });
    const f = await fx.assertFinds("no_graded_layer", [c]);
    assertIn("expect.state", msgOf(f));
    assertIn("RESERVED", msgOf(f));
    // ...and it is NOT reported as http-only: it did assert something.
    assertNotIn("expect.http", msgOf(f));
  });
});

describe("TestExpectMapsToTheLayerTheRunnerScores", () => {
  // `expect.tools` -> trajectory, `expect.args` -> tool_selection. The pairing reads backwards and it is the
  // contract's: runner-contract.md SS5's trigger column scores `expect.tools` with trajectory_match on the
  // `trajectory` layer, and `expect.args` with score_args on `tool_selection`. LAYER_OF_EXPECT had the two SWAPPED,
  // so no_graded_layer blamed a layer the runner never consults for that expectation -- the linter called a case
  // ungraded that the runner grades, and vice versa. Nothing pinned the mapping, which is why the swap survived;
  // these tests are that pin, in both directions and against the runner itself.
  const fx = validateFixture();
  const LAYERS = ["routing", "tool_selection", "trajectory", "execution", "authz", "answer_quality"];

  function caps(enabled: Record<string, boolean>): string {
    const matrix = new PyDict<unknown>(LAYERS.map((l) => [l, pd({ enabled: false, blocked_by: "off" })]));
    for (const [layer, on] of Object.entries(enabled)) if (on) matrix.set(layer, pd({ enabled: true }));
    return fx.writeJson(`caps-${pyRepr(sortedStrs(Object.keys(enabled)))}.json`, matrix);
  }

  test("test_tools_is_graded_by_trajectory", async () => {
    const c = goodCase(undefined, { expect: { tools: { subset: ["list_invoices"] } } });
    const [rc, out] = await fx.validate([c], "--capabilities", caps({ trajectory: true }));
    assertEqual(rc, 0, dumps(fx.codes(out)));
    assertEqual(at(out, "summary", "by_graded_layer", "trajectory"), 1);
    assertEqual(at(out, "summary", "by_graded_layer", "tool_selection"), 0);
    // Mirror: with trajectory off it IS ungraded, and the ERROR says so.
    const f = await fx.assertFinds("no_graded_layer", [c], ["--capabilities", caps({ tool_selection: true })]);
    assertIn("trajectory", msgOf(f));
    assertNotIn("tool_selection", msgOf(f));
  });

  test("test_args_is_graded_by_tool_selection", async () => {
    const c = goodCase(undefined, { expect: { args: { list_invoices: { limit: 10 } } } });
    const [rc, out] = await fx.validate([c], "--capabilities", caps({ tool_selection: true }));
    assertEqual(rc, 0, dumps(fx.codes(out)));
    assertEqual(at(out, "summary", "by_graded_layer", "tool_selection"), 1);
    assertEqual(at(out, "summary", "by_graded_layer", "trajectory"), 0);
    const f = await fx.assertFinds("no_graded_layer", [c], ["--capabilities", caps({ trajectory: true })]);
    assertIn("tool_selection", msgOf(f));
  });
});

describe("TestUnsupportedRegex", () => {
  // Stage 5-C: a /regex/ entry using a construct CPython's re accepts and evalup's engine refuses is an error, by
  // name, so it can never read 'invalid regex' (and a must_not_contain never fail) in a scored run.
  const fx = validateFixture();

  test("test_named_escape_is_an_error_naming_the_construct", async () => {
    const f = await fx.assertFinds("unsupported_regex", [goodCase(undefined, { expect: {
      answer: { must_not_contain: ["/\\N{EM DASH}/"] } } })]);
    assertIn("named character escape \\N{...}", msgOf(f));
    assertIn("must_not_contain[0]", msgOf(f));
  });

  test("test_deep_nesting_is_an_error", async () => {
    const deep = "/" + "(".repeat(485) + "a" + ")".repeat(485) + "/";
    const f = await fx.assertFinds("unsupported_regex", [goodCase(undefined, { expect: {
      answer: { must_contain: ["invoice", deep] } } })]);
    assertIn("groups nested 480 or more deep", msgOf(f));
  });

  test("test_a_turn_checkpoint_is_checked_too", async () => {
    const f = await fx.assertFinds("unsupported_regex", [conversation(undefined, [
      { user: "a", expect: { answer: { must_contain: ["/\\N{DIGIT ONE}/"] } } },
      { user: "b" }])]);
    assertTrue(msgOf(f).startsWith("input.turns[0].expect"), msgOf(f));
  });

  test("test_atomic_and_possessive_are_accepted", async () => {
    const [, out, err] = await fx.validate([goodCase(undefined, { expect: { answer: {
      must_contain: ["invoice"], must_not_contain: ["/(?>a|ab)c/", "/a*+b/", "/x{1,2}+/"] } } })]);
    assertNotIn("unsupported_regex", fx.codes(out), err);
  });
});

describe("TestWarnFindings", () => {
  const fx = validateFixture();

  test("test_no_op_pass", async () => {
    const f = await fx.assertFinds("no_op_pass", [goodCase(undefined, { no_op_expectation: "pass" })], [], "WARN");
    assertIn("vacuous", msgOf(f));
    // A written justification silences it.
    assertEqual((await fx.validate([goodCase(undefined, { no_op_expectation: "pass",
      no_op_justification: "the correct behavior is to do nothing" })]))[0], 0);
  });

  test("test_machine_accepted", async () => {
    for (const by of [null, "", "generate-review", "Auto", "test-generator-2"]) {
      const review = new PyDict<unknown>([["status", "accepted"]]);
      if (by !== null) review.set("by", by);
      const f = await fx.assertFinds("machine_accepted", [goodCase(undefined, { review })], [], "WARN");
      assertIn("human", msgOf(f));
    }
    // A human whose name merely starts with similar letters is fine.
    assertEqual((await fx.validate([goodCase(undefined, { review: { status: "accepted", by: "Generosa" } })]))[0], 0);
  });

  test("test_a_delegate_or_a_model_never_accepts_a_case", async () => {
    // #100: the rule-confirmation rule holds for acceptance too (generate SKILL.md): a model's name, or an owner's
    // answer a delegate relayed, is not a review -- and it is not counted as usable.
    await withSubTests(async (subTest) => {
      for (const by of [...RELAYED_SIGNERS, "Claude", "gpt-4o"]) {
        await subTest(`by=${pyRepr(by)}`, async () => {
          const c = goodCase(undefined, { review: { status: "accepted", by } });
          await fx.assertFinds("machine_accepted", [c], [], "WARN");
          const out = (await fx.validate([c]))[1];
          assertEqual(at(out, "summary", "usable_by_split", "full"), 0);
        });
      }
      for (const by of HUMAN_SIGNERS) {
        await subTest(`by=${pyRepr(by)}`, async () => {
          const [rc, out] = await fx.validate([goodCase(undefined, { review: { status: "accepted", by } })]);
          assertEqual([rc, at(out, "findings")], [0, []]);
          assertEqual(at(out, "summary", "usable_by_split", "full"), 1);
        });
      }
    });
  });

  test("test_gating_unreviewed", async () => {
    for (const status of ["pending", "quarantined"]) {
      await fx.assertFinds("gating_unreviewed",
        [goodCase(undefined, { gating: true, review: { status, by: "mohamed" } })], [], "WARN");
    }
    // Not gating -> no warning.
    assertEqual((await fx.validate([goodCase(undefined, { gating: false,
      review: { status: "pending", by: "m" } })]))[0], 0);
  });

  test("test_source_derived_expectation", async () => {
    for (const notes of ["verified against the seeded fixture", "read ShiftGuard.cs to get the boundary",
      "per the guard in the service layer"]) {
      await fx.assertFinds("source_derived_expectation", [goodCase(undefined, { notes })], [], "WARN");
    }
  });

  test("test_multi_turn_in_messages", async () => {
    // The inverse of the retired `single_turn_suite` warning. That one fired when a suite had NO multi-turn coverage.
    // The finding is per-case and fires ON a case that packs two user turns into input.messages: the runner sends
    // one user message and skips it. A conversation is written as input.turns (TestConversationCases).
    const cases = range(11).map((i) => goodCase(`c-happy-${i}`));
    // A single-turn suite is exactly what the harness wants: silent.
    assertNotIn("multi_turn_in_messages", fx.codes((await fx.validate(cases))[1]));
    assertNotIn("single_turn_suite", fx.codes((await fx.validate(cases))[1]));
    const setMessages = (msgs: unknown[]): void => {
      ((cases[0] as PyDict<unknown>).get("input") as PyDict<unknown>).set("messages", pd(msgs));
    };
    setMessages([{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }]);
    const f = await fx.assertFinds("multi_turn_in_messages", cases, [], "WARN");
    // Per-case: it names the case the author has to fix.
    assertEqual(f.get("case_id"), "c-happy-0");
    assertIn("2 user turns", msgOf(f));
    // Prior assistant/system messages do NOT trip it: one user message is one user turn. They trip
    // not_one_user_message instead (SS0).
    setMessages([{ role: "system", content: "s" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }]);
    assertNotIn("multi_turn_in_messages", fx.codes((await fx.validate(cases))[1]));
  });

  test("test_context_messages_are_reported", async () => {
    // docs/multi-turn.md SS0: run_cases sends exactly one user message and SKIPS a case holding anything else. This
    // used to say prior system/assistant messages were "fine as fixed context" -- they were never sent, and the case
    // scored as if they had been.
    assertNotIn("not_one_user_message", fx.codes((await fx.validate([goodCase()]))[1]));
    const shapes: [unknown[], string][] = [
      [[{ role: "system", content: "s" }, { role: "user", content: "c" }], "system"],
      [[{ role: "assistant", content: "b" }, { role: "user", content: "c" }], "assistant"],
      [[], "no user message"],
    ];
    await subTests(([messages]) => `messages=${pyRepr(pd(messages))}`, shapes, async ([messages, fragment]) => {
      const c = goodCase(undefined, { input: { messages } });
      const f = await fx.assertFinds("not_one_user_message", [c], [], "WARN");
      assertEqual(f.get("case_id"), c.get("id"));
      assertIn(fragment, msgOf(f));
      assertIn("SKIP", msgOf(f));
    });
    // Two user turns keep their own finding, not this one as well.
    const c = goodCase(undefined, { input: { messages: [
      { role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }] } });
    const codes = fx.codes((await fx.validate([c]))[1]);
    assertIn("multi_turn_in_messages", codes);
    assertNotIn("not_one_user_message", codes);
  });

  test("test_reserved_expectation_warns_beside_a_real_layer", async () => {
    // With a graded layer present the case is fine; the state key is dead weight, which is a WARN on Step 4's line
    // (wasted authoring, no false number) exactly as multi_turn_in_messages is.
    const c = goodCase("c-mixed", { expect: { answer: { must_contain: ["x"] }, state: { unchanged: true } } });
    const f = await fx.assertFinds("reserved_expectation", [c], [], "WARN");
    assertEqual(f.get("case_id"), "c-mixed");
    assertIn("expect.state", msgOf(f));
    // An empty/absent state key is not an assertion and stays silent.
    assertNotIn("reserved_expectation", fx.codes((await fx.validate(
      [goodCase("c-quiet", { expect: { answer: { must_contain: ["x"] }, state: null } })]))[1]));
  });

  test("test_reserved_case_fields_warn", async () => {
    // seed_state, excluded_tools and available_tools are declared by case-format.md and driven by nothing:
    // run_cases never invokes environment.seed/.reset/.snapshot_state, no layer scores a tool the agent was told to
    // avoid, and the tool catalog cannot be narrowed per case. Each one silently changes what the author thinks the
    // case tests, so each says so once.
    const fields: [string, unknown, string][] = [
      ["seed_state", "fixtures/base.sql", "seed_state_not_loaded"],
      ["excluded_tools", ["delete_user"], "excluded_tools_not_scored"],
      ["available_tools", ["get_invoice"], "available_tools_not_scoped"],
    ];
    await subTests(([field]) => `field=${pyRepr(field)}`, fields, async ([field, value, code]) => {
      const f = await fx.assertFinds(code, [goodCase(undefined, { [field]: value })], [], "WARN");
      assertIn(field, msgOf(f));
      // Empty is the documented default and must stay silent.
      assertNotIn(code, fx.codes((await fx.validate(
        [goodCase(undefined, { [field]: Array.isArray(value) ? [] : null })]))[1]));
    });
  });

  test("test_no_metamorphic_coverage", async () => {
    const cases = range(11).map((i) => goodCase(`c-happy-${i}`));
    const f = await fx.assertFinds("no_metamorphic_coverage", cases, [], "WARN");
    assertIsNone(f.get("case_id"));
    // One INV case is the whole floor.
    cases[0] = goodCase("c-happy-0", { test_type: "INV", metamorphic_parent: "c-happy-1" });
    assertNotIn("no_metamorphic_coverage", fx.codes((await fx.validate(cases))[1]));
    // At the threshold (10) it does not fire -- a suite that small is a fragment, and a coverage share over it is
    // arithmetic, not signal.
    assertNotIn("no_metamorphic_coverage", fx.codes((await fx.validate(
      range(10).map((i) => goodCase(`c-happy-${i}`))))[1]));
  });

  test("test_all_one_off", async () => {
    const cases = range(5).map((i) => goodCase(`c-happy-${i}`, { template_id: null, instantiation_params: null }));
    const f = await fx.assertFinds("all_one_off", cases, [], "WARN");
    assertIsNone(f.get("case_id"));
    // One templated case means the tuple phase happened at all.
    cases[0] = goodCase("c-happy-0");
    assertNotIn("all_one_off", fx.codes((await fx.validate(cases))[1]));
    // Four one-offs is below the floor.
    assertNotIn("all_one_off", fx.codes((await fx.validate(cases.slice(1)))[1]));
  });

  test("test_category_skew", async () => {
    // 3 happy / 1 edge / 1 oos -> happy is 60%.
    const cases = [goodCase("a-happy-1"), goodCase("b-happy-2"), goodCase("c-happy-3"),
      goodCase("d-edge-4", { category: "edge" }), goodCase("e-oos-5", { category: "oos" })];
    const f = await fx.assertFinds("category_skew", cases, [], "WARN");
    assertIn("happy", msgOf(f));
    // An even 2/2/1 mix (40% max) does not fire.
    const even = [goodCase("a-happy-1"), goodCase("b-happy-2"), goodCase("c-edge-3", { category: "edge" }),
      goodCase("d-edge-4", { category: "edge" }), goodCase("e-oos-5", { category: "oos" })];
    assertEqual((await fx.validate(even))[0], 0);
  });

  test("test_an_absent_gating_key_gates_as_the_runner_reads_it", async () => {
    // Review of the F-119 fix: case-format.md and the runner default an absent `gating` to true, but the linter read
    // it as false -- so a pending case with no key raised no `gating_unreviewed`, and `nothing_gates` said nothing
    // could fail while every case could.
    const pending = { status: "pending", by: null };
    const cases = range(2).map((i) => goodCase(`c-happy-${i}`, { review: pending }));
    for (const c of cases) c.delete("gating");
    const [, out] = await fx.validate(cases);
    const codes = fx.codes(out);
    assertEqual(codes.filter((c) => c === "gating_unreviewed").length, 2);
    assertNotIn("nothing_gates", codes);
  });

  test("test_a_canary_never_gates_so_never_warns_unreviewed", async () => {
    // The runner forces a canary's gating false (build_verdict), so a pending canary with no key is not an
    // unreviewed gate.
    const canary = goodCase("c-canary-0", { split: ["full", "canary"], review: { status: "pending", by: null } });
    canary.delete("gating");
    assertNotIn("gating_unreviewed", fx.codes((await fx.validate([canary]))[1]));
  });

  test("test_nothing_gates", async () => {
    // The field test's headless generate flipped every case to gating false (correct: nobody had reviewed them) and
    // the run then closed its gate on infra rate alone, with six real failures that could not count. Suite-level, so
    // the fact is stated once.
    const pending = { status: "pending", by: null };
    const cases = range(3).map((i) => goodCase(`c-happy-${i}`, { gating: false, review: pending }));
    const f = await fx.assertFinds("nothing_gates", cases, [], "WARN");
    assertIsNone(f.get("case_id"));
    assertIn("cannot close a gate", msgOf(f));
    // One accepted, gating, non-canary case is enough.
    cases[0] = goodCase("c-happy-0");
    assertNotIn("nothing_gates", fx.codes((await fx.validate(cases))[1]));
    // A gating canary alone does not count: it watches the harness.
    const canary = goodCase("c-canary-9", { split: ["full", "canary"] });
    assertIn("nothing_gates", fx.codes((await fx.validate([canary, ...cases.slice(1)]))[1]));
    // A suite of canaries only has nothing to say here.
    assertNotIn("nothing_gates", fx.codes((await fx.validate([canary]))[1]));
  });
});

describe("TestConversationCases", () => {
  // docs/multi-turn.md SS1 / SS8's validator row.
  const fx = validateFixture();

  test("test_a_well_formed_conversation_is_clean", async () => {
    const [rc, out, err] = await fx.validate([conversation(undefined, null,
      { every_turn: { tools: { forbidden: ["delete"] } } })]);
    assertEqual([rc, at(out, "findings")], [0, []], err);
  });

  test("test_turns_and_messages_are_exclusive", async () => {
    const c = conversation();
    (c.get("input") as PyDict<unknown>).set("messages", pd([{ role: "user", content: "x" }]));
    await fx.assertFinds("turns_and_messages", [c]);
  });

  test("test_one_turn_is_not_a_conversation", async () => {
    await subTests((t) => `turns=${pyRepr(pd(t))}`, [[{ user: "only one" }], []] as unknown[][], async (turns) => {
      const f = await fx.assertFinds("single_turn_conversation", [conversation(undefined, turns)]);
      assertIn("single-turn case", msgOf(f));
    });
  });

  test("test_a_turn_is_an_object_never_a_bare_string", async () => {
    const f = await fx.assertFinds("bad_turn", [conversation(undefined,
      ["show me the licences", { user: "only expired" }])]);
    assertIn("never a bare string", msgOf(f));
    await fx.assertFinds("bad_turn", [conversation(undefined, [{ user: "" }, { user: "only expired" }])]);
  });

  test("test_assistant_turns_are_reserved", async () => {
    const f = await fx.assertFinds("turn_key_reserved", [conversation(undefined, [
      { user: "a", assistant: "seeded reply" }, { user: "b" }])]);
    assertIn("assistant", msgOf(f));
    await fx.assertFinds("unknown_turn_key", [conversation(undefined, [
      { user: "a", expcet: { route: "x" } }, { user: "b" }])]);
  });

  test("test_the_final_turn_is_the_top_level_expect", async () => {
    await fx.assertFinds("final_turn_expect", [conversation(undefined, [
      { user: "a" }, { user: "b", expect: { route: "x" } }])]);
  });

  test("test_long_conversation_warns", async () => {
    const turns = range(9).map((n) => ({ user: `turn ${n}` }));
    const f = await fx.assertFinds("long_conversation", [conversation(undefined, turns)], [], "WARN");
    assertIn("9 turns", msgOf(f));
    assertNotIn("long_conversation", fx.codes((await fx.validate([conversation(undefined, turns.slice(0, 8))]))[1]));
  });

  test("test_a_conversation_canary_is_an_error", async () => {
    await fx.assertFinds("multi_turn_canary", [conversation(undefined, null,
      { split: ["smoke", "full", "canary"], gating: false })]);
  });

  test("test_only_a_checkpoint_graded_says_so", async () => {
    // The top-level expect is the final turn's claim: a checkpoint does not make the case graded, and the message
    // says where to put one.
    const f = await fx.assertFinds("no_graded_layer", [conversation(undefined, null,
      { expect: { http: { status: 200 } } })]);
    assertIn("put a graded check on the final turn", msgOf(f));
  });

  test("test_every_turn_counts_toward_the_final_turn", async () => {
    // every_turn is copied into the final turn too, so its graded check grades the case.
    const c = conversation(undefined, null, { expect: {}, every_turn: { answer: { must_not_contain: ["x"] } } });
    assertNotIn("no_graded_layer", fx.codes((await fx.validate([c]))[1]));
  });

  test("test_every_turn_collision", async () => {
    const c = conversation(undefined, null, { every_turn: { tools: { subset: ["lookup"] } },
      expect: { answer: { must_contain: ["invoice"] }, tools: { subset: ["search"] } } });
    const f = await fx.assertFinds("every_turn_collision", [c]);
    assertIn("every_turn.tools.subset", msgOf(f));
    assertIn("final turn", msgOf(f));
    // Different keys under one object merge, and that is not a collision.
    (c.get("expect") as PyDict<unknown>).set("tools", pd({ forbidden: ["update"] }));
    assertNotIn("every_turn_collision", fx.codes((await fx.validate([c]))[1]));
  });

  test("test_every_turn_needs_turns", async () => {
    await fx.assertFinds("every_turn_without_turns", [goodCase(undefined, {
      every_turn: { tools: { forbidden: ["delete"] } } })]);
  });

  test("test_checkpoints_get_the_per_expect_checks", async () => {
    // A malformed checkpoint is as inert as a malformed expect, and the finding names the turn rather than `expect`.
    let f = await fx.assertFinds("string_not_list", [conversation(undefined, [
      { user: "a", expect: { answer: { must_contain: "x" } } }, { user: "b" }])]);
    assertTrue(msgOf(f).startsWith("input.turns[0].expect"), msgOf(f));
    f = await fx.assertFinds("bad_order_mode", [conversation(undefined, null,
      { every_turn: { tools: { order_mode: "loose" } } })]);
    assertTrue(msgOf(f).startsWith("every_turn"), msgOf(f));
  });

  test("test_undeclared_conversation_warns_with_an_adapter", async () => {
    let adapter = fx.writeJson("adapter.json", { invocation: {} });
    const f = await fx.assertFinds("conversation_undeclared", [conversation()], ["--adapter", adapter], "WARN");
    assertIn("invocation.conversation", msgOf(f));
    adapter = fx.writeJson("adapter2.json", { invocation: { conversation: { style: "client-id" } } });
    assertNotIn("conversation_undeclared", fx.codes((await fx.validate([conversation()], "--adapter", adapter))[1]));
  });

  test("test_echo_counts_every_user_turn", async () => {
    const c = conversation(undefined, null, { expect: { answer: { must_contain: ["Cairo"] } } });
    await fx.assertFinds("echo_assertion", [c], [], "WARN");
  });

  test("test_a_fact_from_an_earlier_turn_is_said_as_recall", async () => {
    // #168: the final turn asks the fact back; an app can repeat it only if the history reached it, so it is not an
    // echo of the turn.
    const c = conversation(undefined, null, { expect: { answer: { must_contain: ["Cairo"] } } });
    const f = await fx.assertFinds("echo_assertion", [c], [], "WARN");
    assertIn("only in an earlier user turn", msgOf(f));
    assertIn("recall check", msgOf(f));
  });

  test("test_the_final_turns_own_text_is_still_an_echo", async () => {
    const c = conversation(undefined, null, { expect: { answer: { must_contain: ["expired"] } } });
    const f = await fx.assertFinds("echo_assertion", [c], [], "WARN");
    assertIn("own user message", msgOf(f));
  });

  test("test_a_checkpoint_is_not_echoed_by_a_later_turn", async () => {
    const c = conversation(undefined, [
      { user: "show me the licences for the Cairo team", expect: { answer: { must_contain: ["expired"] } } },
      { user: "only the expired ones" }]);
    assertNotIn("echo_assertion", fx.codes((await fx.validate([c]))[1]));
  });
});
