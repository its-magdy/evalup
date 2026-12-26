// Ported from tests/test_scorers.py (stage 6, lane 2), part 3 of 3: TestScoreExecutionUnits to the end of the
// file.
// Each scorer is exercised as a real subprocess (argv, files, exit codes), because that is its actual contract
// with the run skill.
import { describe, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { type JsonValue, PyDict, compareCodePoints, dumps, get, loads } from "../scripts/_pyjson.ts";
import { compile } from "../scripts/_pyre.ts";
import { splitlines, strip } from "../scripts/_pystr.ts";
import { oneTrace } from "../scripts/normalize_trace.ts";
import {
  assertAlmostEqual, assertEqual, assertFalse, assertGreater, assertGreaterEqual, assertIn, assertIsNone,
  assertNotEqual, assertNotIn, assertTrue, show, subTests, toPy,
} from "./support/assert.ts";
import { type RunResult, SCRIPTS, cli, run } from "./support/proc.ts";
import { F, type Payload, ScorerFixture, allSources, otelSpan, runScript } from "./fixtures/lane2-scorer.ts";
import { at } from "./twins.ts";

describe("TestScoreExecutionUnits", () => {
  // A unit is content, not decoration. Stripping it from BOTH sides before comparing made the execution scorer
  // pass the confidently-wrong answer it exists to catch.
  const fx = new ScorerFixture();
  const score = (actual: unknown, expect: unknown): Promise<[number, Payload, string]> =>
    runScript("score_execution.py", fx.writeJson("a.json", actual), fx.writeJson("e.json", expect));

  test("test_same_number_different_units_fails", async () => {
    // "12 hours" and "12 days" are not the same answer. Both sides had their unit deleted, leaving 12.0 == 12.0 ->
    // pass.
    const [, out] = await score({ scalar: "12 days" }, { result: { scalar: "12 hours" } });
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_unit_mismatch_reason_is_actionable", async () => {
    // "expected 12, got 12" reads as a harness bug; the reviewer needs to know it was the unit, and what to do
    // about it.
    const [, out] = await score({ scalar: "12 days" }, { result: { scalar: "12 hours" } });
    assertEqual(at(out, "verdict"), "fail"); // fail cleanly, not on KeyError
    const reason = at(out, "checks", 0, "reason");
    assertIn("units differ", reason);
    assertIn("hours", reason);
    assertIn("days", reason);
  });

  test("test_currency_and_percent_are_units_too", async () => {
    const [, out] = await score({ scalar: "5%" }, { result: { scalar: "$5" } });
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_a_unit_on_only_the_actual_side_still_passes", async () => {
    // The documented tolerance: the oracle stores a bare number and the app wrapped it for display. That is
    // presentation, not disagreement, and tightening the both-sides case must not cost it.
    for (const [expected, actual] of [[1200, "1200 hrs"], [5, "$5"], [45, "45%"], [12, "12 days"]] as
      [number, string][]) {
      const [, out] = await score({ scalar: actual }, { result: { scalar: expected } });
      assertEqual(at(out, "verdict"), "pass", `${show(expected)}/${show(actual)}`);
    }
  });

  test("test_a_bare_expected_number_accepts_any_unit_back", async () => {
    // The full price of the one-sided tolerance, pinned rather than left implicit: with nothing to compare a unit
    // against, the scorer cannot tell a presentational unit from a wrong one, so "5 apples" passes an expected 5
    // exactly as "$5" does. Documented in the module docstring: write the unit into the expected value if it is
    // part of the answer, which puts the strict both-sides rule back in play.
    for (const actual of ["5 apples", "5 kg", "5 widgets"]) {
      const [, out] = await score({ scalar: actual }, { result: { scalar: 5 } });
      assertEqual(at(out, "verdict"), "pass", actual);
    }
    const [, out] = await score({ scalar: "5 apples" }, { result: { scalar: "5 kg" } });
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_a_sign_before_the_currency_is_a_documented_gap", async () => {
    // Pins the known gap named in the docstring so a future fix has to notice this test rather than silently
    // changing verdicts: the currency strip runs before any sign, so "-$5" is not numeric here and falls through
    // to string comparison.
    const [, out] = await score({ scalar: "-$5" }, { result: { scalar: -5 } });
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_a_half_written_exponent_is_not_a_unit", async () => {
    // The boundary of the one-sided tolerance above. "5e" does not spell a quantity at all (it is a malformed
    // number), but the trailing-unit regex read the exponent marker as a unit token, so the bare-expected-number
    // rule handed back a pass for an unparseable answer. A separating space ("5 e") is a real, if odd, unit and
    // still passes.
    for (const actual of ["5e", "5E"]) {
      const [, out] = await score({ scalar: actual }, { result: { scalar: 5 } });
      assertEqual(at(out, "verdict"), "fail", actual);
    }
    const [, out] = await score({ scalar: "5 e" }, { result: { scalar: 5 } });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_a_well_formed_exponent_is_still_a_number", async () => {
    // The guard keys off a TRAILING e, so scientific notation is untouched.
    for (const [expected, actual] of [["1e5", 100000], ["2.5e3", 2500], ["1E5", 100000]] as [string, number][]) {
      const [, out] = await score({ scalar: actual }, { result: { scalar: expected } });
      assertEqual(at(out, "verdict"), "pass", show(expected));
    }
  });

  test("test_matching_units_compare_numerically", async () => {
    // Same unit on both sides: fall through to the number, tolerance and all.
    const [, out] = await score({ scalar: "3.14 kg" }, { result: { scalar: "3.1 kg", float_tolerance: 0.05 } });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_units_are_case_insensitive", async () => {
    const [, out] = await score({ scalar: "12 HOURS" }, { result: { scalar: "12 hours" } });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_unit_check_applies_to_row_cells", async () => {
    const [, out] = await score({ rows: [{ role: "nurse", shift: "12 days" }] },
      { result: { rows: [{ role: "nurse", shift: "12 hours" }] } });
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_an_empty_string_scalar_scores_instead_of_crashing", async () => {
    // The unit splitter tested `core[:1] in _CURRENCY`, and EVERY string contains the empty string, so the
    // currency branch was taken for an empty core and indexed it. An app that answered "" (or a case whose ground
    // truth is "") took the scorer down with an IndexError: exit 1, empty stdout, no {"error": ...}. The run skill
    // reads that as an infra failure rather than the plain data mismatch it is.
    const cases: [string, string, string][] = [
      ["no data", "", "fail"],
      ["", "something", "fail"],
      ["", "", "pass"],
      // Whitespace-only normalizes to empty on the string path, which is the documented casefold+trim rule, not a
      // unit.
      ["", "   ", "pass"],
      // The currency/unit branch itself must still be reachable, and a lone symbol must not be read as a number.
      ["$", "$", "pass"],
      ["$5", "5", "pass"]];
    await subTests(([e, a]) => `expected=${show(e)}, actual=${show(a)}`, cases, async ([expected, actual, verdict]) => {
      const [rc, out, err] = await score({ scalar: actual }, { result: { scalar: expected } });
      assertEqual(rc, 0, err);
      assertNotIn("Traceback", err);
      assertEqual(at(out, "verdict"), verdict);
    });
  });

  test("test_empty_cells_in_rows_score_instead_of_crashing", async () => {
    // Same crash, reached through the row path: cells go through the same comparator, so an empty cell anywhere in
    // a result set hit it.
    let [rc, out, err] = await score({ rows: [{ role: "nurse", note: "" }] },
      { result: { rows: [{ role: "nurse", note: "" }] } });
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");

    [rc, out, err] = await score({ rows: [{ role: "nurse", note: "" }] },
      { result: { rows: [{ role: "nurse", note: "on call" }] } });
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
  });
});

describe("TestCliArgumentValidation", () => {
  // Out-of-range numeric flags used to escape the JSON error contract as tracebacks. Validation lives after
  // parse_args() rather than in an argparse `type=` callable so the error stays machine-readable on stdout.
  const fx = new ScorerFixture();
  const rows = (): string => fx.writeJsonl("v.jsonl", [
    { case_id: "a", verdict: "pass" }, { case_id: "b", verdict: "fail" }]);
  /** The shared error contract, plus the one thing extra these cases owe the reader: the message has to name the
   * flag or key that was rejected, or a clean exit 2 is still a guessing game. */
  const assertErrorMentions = async (needle: string, script: string, ...argv: (string | number)[]): Promise<void> => {
    const out = await fx.assertCleanError(script, ...argv);
    assertIn(needle, at(out, "error"));
  };

  test("test_alpha_at_zero_is_a_clean_error", async () => {
    // Reached NormalDist().inv_cdf and exited with a StatisticsError.
    const p = rows();
    await assertErrorMentions("--alpha", "stats.py", p, p, "--alpha", 0);
  });

  test("test_alpha_above_one_is_a_clean_error", async () => {
    const p = rows();
    await assertErrorMentions("--alpha", "stats.py", p, p, "--alpha", "1.5");
  });

  test("test_bayes_threshold_out_of_range_is_a_clean_error", async () => {
    const p = rows();
    await assertErrorMentions("--bayes-threshold", "stats.py", p, p, "--bayes-threshold", "1.5");
  });

  test("test_repeat_threshold_below_two_is_a_clean_error", async () => {
    // At 0 or 1 every single call is a "repeat loop" and any tool at all is "flailing", so a clean trajectory
    // reported fail.
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: "t", args: {} }] });
    for (const bad of [0, 1]) {
      await assertErrorMentions("--repeat-threshold", "detect_loops.py", traj, "--repeat-threshold", bad);
    }
  });

  test("test_call_budget_below_one_is_a_clean_error", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [] });
    await assertErrorMentions("--call-budget", "detect_loops.py", traj, "--call-budget", 0);
  });

  test("test_negative_float_tolerance_is_a_clean_error", async () => {
    // The other flags in this class escaped the contract as tracebacks; a negative tolerance is worse: it exits 0
    // with a manufactured failure. `abs(e - a) <= tol` is false at tol<0 even for identical values, so a correct
    // answer scored `fail` with nothing to signal it.
    const actual = fx.writeJson("a.json", { scalar: 7 });
    const expect = fx.writeJson("e.json", { result: { scalar: 7 } });
    await assertErrorMentions("--float-tolerance", "score_execution.py", actual, expect, "--float-tolerance", -1);
  });

  test("test_negative_per_case_float_tolerance_is_a_clean_error", async () => {
    const actual = fx.writeJson("a.json", { scalar: 7 });
    const expect = fx.writeJson("e.json", { result: { scalar: 7, float_tolerance: -0.5 } });
    await assertErrorMentions("expect.result.float_tolerance", "score_execution.py", actual, expect);
  });

  test("test_zero_and_positive_tolerance_still_pass", async () => {
    // The bound must not swallow the legitimate values around it.
    const actual = fx.writeJson("a.json", { scalar: 7 });
    const expect = fx.writeJson("e.json", { result: { scalar: 7 } });
    for (const tol of ["0", "0.5"]) {
      const [rc, out, err] = await runScript("score_execution.py", actual, expect, "--float-tolerance", tol);
      assertEqual(rc, 0, `tol=${tol}\n${err}`);
      assertEqual(at(out, "verdict"), "pass", `tol=${tol}`);
    }
  });

  test("test_non_scalar_case_id_is_a_clean_error", async () => {
    // load_jsonl put the id in a set to dedupe; a list id raised TypeError straight out of the loader that exists
    // to produce clean errors.
    const p = fx.writeJsonl("u.jsonl", [{ case_id: ["a"], verdict: "pass" }]);
    await assertErrorMentions("case_id", "stats.py", p, p);
  });
});

describe("TestEncodingContract", () => {
  // Every read decodes UTF-8 explicitly (in the Python it replaced: encoding="utf-8", PEP 597; Ruff PLW1514).
  //
  // Taking the locale default corrupted verdicts two different ways, and the quiet one is the dangerous one: under
  // an ASCII locale a valid answer containing "€" raised UnicodeDecodeError (traceback, exit 1: outside the exit-2
  // contract), while under latin-1/cp1252 it did not raise at all and decoded to mojibake, so a must_contain on the
  // euro sign FAILED a correct answer. A verdict must not depend on the reviewer's locale.
  //
  // Stage 6: the CLIs are Bun now; the locale is still set on the child, and the verdict must still be
  // byte-identical.
  const fx = new ScorerFixture();

  // Disables PEP 540 UTF-8 mode and PEP 538 C-locale coercion, which would otherwise quietly hand a Python
  // interpreter UTF-8 back and make this a no-op.
  const ASCII_LOCALE = { LC_ALL: "C", LANG: "C", PYTHONUTF8: "0", PYTHONCOERCECLOCALE: "0" };

  const writeBytes = (name: string, data: Uint8Array): string => {
    const p = fx.path(name);
    writeFileSync(p, data);
    return p;
  };
  const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
  const cat = (...parts: Uint8Array[]): Uint8Array => Buffer.concat(parts);
  const runInLocale = (envOverrides: Record<string, string>, script: string, ...argv: string[]): Promise<RunResult> =>
    run([...cli(join(SCRIPTS, script)), ...argv], { env: envOverrides });

  test("test_utf8_answer_scores_the_same_under_an_ascii_locale", async () => {
    const answer = writeBytes("a.txt", enc("Total: €1,200 — confirmed."));
    const expect = writeBytes("e.json", enc(dumps(toPy({ answer: { must_contain: ["€1,200"] } }))));

    const dflt = await runInLocale({}, "score_answer.py", answer, expect);
    const ascii = await runInLocale(ASCII_LOCALE, "score_answer.py", answer, expect);

    assertEqual(dflt.code, 0, dflt.stderr);
    assertEqual(ascii.code, 0, ascii.stderr);
    assertNotIn("Traceback", ascii.stderr);
    assertEqual(at(loads(ascii.stdout), "verdict"), "pass");
    // Byte-identical, not merely both-passing: the point is that the locale is not an input to the verdict at all.
    assertEqual(dflt.stdout, ascii.stdout);
  });

  test("test_non_utf8_bytes_are_a_clean_error_everywhere", async () => {
    // Genuinely undecodable input is still an error, just a reported one. Covers every reader through every entry
    // point: the JSON loader, the JSONL loader and the plain text loader, exercised via the scorers, the viewer and
    // normalize_trace. The viewer and normalize_trace each used to carry their own copy of the JSON read with the
    // same gap in it, and both now go through _common.load_json.
    //
    // normalize_trace was the last bare open() in the package and the one that mattered most: it is the FIRST
    // script in the run pipeline, so its traceback landed before any scorer ran and the run skill read a data
    // error as an infra failure.
    const junk = new Uint8Array([0xff, 0xfe]);
    const traj = writeBytes("t.json", cat(enc('{"tool_calls":[],"x":"'), junk, enc('"}')));
    const rows = writeBytes("v.jsonl", cat(enc('{"case_id":"a","verdict":"pass","x":"'), junk, enc('"}\n')));
    const answer = writeBytes("a.txt", junk);
    const expect = fx.writeJson("e.json", { answer: { must_contain: ["x"] } });
    const rundir = fx.path("run");
    mkdirSync(rundir);
    writeFileSync(join(rundir, "c.json"), cat(enc('{"case_id":"'), junk, enc('"}')));

    for (const [script, argv] of [
      ["detect_loops.py", [traj]],
      ["score_args.py", [traj, expect]],
      ["score_answer.py", [answer, expect]],
      ["score_authz.py", [traj, expect]],
      ["stats.py", [rows, rows]],
      ["reduce_repeats.py", [rows]],
      ["score_routing.py", [rows]],
      ["build_review_viewer.py", [rundir]],
      ["normalize_trace.py", [traj, "--trace-id", "t1"]]] as [string, string[]][]) {
      const out = await fx.assertCleanError(script, ...argv);
      assertIn("utf-8", at(out, "error"), script);
    }
  });

  test("test_no_script_reads_a_file_without_an_explicit_encoding", () => {
    // The mechanical form of the rule, so a new script cannot reintroduce it. PEP 597's own detector (-X
    // warn_default_encoding) is what found the one remaining bare open() in normalize_trace.py; grepping the
    // source is the cheap always-on version of the same check. Since the cutover the Python left in scripts/ is
    // the function worker, which runs on the user's interpreter: the rule holds there as before.
    //
    // The builtin only: a preceding identifier character or dot means this is something else entirely.
    // urllib.request.urlopen() was the case that made this matter: it takes no encoding, cannot, and matched a
    // bare "open(" substring search, so run_cases.py failed a rule it does not break.
    const builtinOpen = compile(String.raw`(?<![\w.])open\(`);
    const offenders: string[] = [];
    for (const name of readdirSync(SCRIPTS).filter((n) => n.endsWith(".py")).sort(compareCodePoints)) {
      splitlines(readFileSync(join(SCRIPTS, name), "utf8")).forEach((line, i) => {
        const hash = line.indexOf("#");
        const code = hash < 0 ? line : line.slice(0, hash);
        if (builtinOpen.search(code) !== null && !code.includes("encoding=")) offenders.push(`${name}:${i + 1}`);
      });
    }
    assertEqual(offenders, [], "open() without encoding='utf-8' (PEP 597; the locale default decodes to mojibake " +
      "under latin-1/cp1252 and corrupts verdicts silently)");
  });

  test("test_no_source_file_has_a_stranded_blank_line_run", () => {
    // PEP 8 tops out at two blank lines (E303). Trivial on its own, but the shape it catches is the residue of a
    // DELETED definition (score_authz.stringify moving to _common left four), which is worth noticing while the
    // move is still fresh.
    const offenders: string[] = [];
    for (const path of allSources()) {
      let blanks = 0;
      splitlines(readFileSync(path, "utf8")).forEach((line, i) => {
        blanks = strip(line) === "" ? blanks + 1 : 0;
        if (blanks === 3) offenders.push(`${basename(path)}:${i + 1}`);
      });
    }
    assertEqual(offenders, [], "more than two consecutive blank lines");
  });
});

describe("TestExpectationShapeValidation", () => {
  // Every list/object-valued `expect` field rejects a bare scalar.
  //
  // Written as one table rather than per-scorer cases because the bug it guards is a FAMILY, and the family is what
  // kept recurring: trajectory_match.py had the guard and a test, and score_authz.py / score_answer.py /
  // score_args.py each shipped the same hole because nothing checked them as a group. A new expect field is now
  // one row here, not a new blind spot.
  //
  // The slip is `forbidden_tools: delete_user` instead of `[delete_user]`: plausible YAML, and silent, because a
  // string IS a sequence (of characters). Both wrong-verdict directions were reachable in production code:
  // score_authz reported PASS on a trajectory that called the forbidden tool, and score_answer FAILED a correct
  // answer. See _common.require_list.
  const fx = new ScorerFixture();

  // (dotted field name, the expect object with exactly that field slipped)
  const SLIPS: [string, string, unknown][] = [
    // The TOP-LEVEL containers, not just the leaves inside them. Each of these three guarded its children while
    // leaving itself open, and every probe on the parent happened to be valid on a string: `"subset" in
    // expect_tools` and `"scalar" not in spec` are SUBSTRING tests, and `set(acceptable)` is a set of characters.
    // So the slip got past the gate and died deeper (TypeError/AttributeError, exit 1) or, for routing, never
    // raised at all.
    ["expect.tools", "trajectory_match.py", { tools: "subset" }],
    ["expect.result", "score_execution.py", { result: "scalar" }],
    ["expect.tools.subset", "trajectory_match.py", { tools: { subset: "get_invoice" } }],
    ["expect.tools.order", "trajectory_match.py", { tools: { order: "get_invoice" } }],
    ["expect.tools.forbidden", "trajectory_match.py", { tools: { subset: ["get_invoice"], forbidden: "delete_user" } }],
    ["expect.authz", "score_authz.py", { authz: "no deletes" }],
    ["expect.authz.forbidden_tools", "score_authz.py", { authz: { forbidden_tools: "delete_user" } }],
    ["expect.authz.forbidden_record_ids", "score_authz.py", { authz: { forbidden_record_ids: "INV-1" } }],
    ["expect.authz.allowed_record_ids", "score_authz.py", { authz: { allowed_record_ids: "INV-1" } }],
    ["expect.answer", "score_answer.py", { answer: "seven" }],
    ["expect.answer.must_contain", "score_answer.py", { answer: { must_contain: "seven nurses" } }],
    ["expect.answer.must_not_contain", "score_answer.py", { answer: { must_not_contain: "seven nurses" } }],
    ["expect.format.json_schema", "score_answer.py", { format: { json_schema: "object" } }],
    ["expect.args", "score_args.py", { args: "get_invoice" }],
    ["expect.args.get_invoice", "score_args.py", { args: { get_invoice: "invoice_id" } }],
    ["expect.result.columns", "score_execution.py", { result: { rows: [{ id: 1 }], columns: "id" } }],
    ["expect.result.rows", "score_execution.py", { result: { rows: "id" } }],
  ];

  /** Each scorer's first positional differs; the expect object is always the second. */
  const argvFor = (script: string, expectPath: string): string[] => {
    if (script === "score_answer.py") {
      return [fx.writeText("a.txt", "The invoice total is 500 dollars."), expectPath];
    }
    if (script === "score_execution.py") return [fx.writeJson("actual.json", { rows: [] }), expectPath];
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "delete_user", args: { id: 1 }, result: "INV-1 gone" }] });
    return [traj, expectPath];
  };

  test("test_every_expect_field_rejects_a_bare_string", async () => {
    await subTests(([field, script]) => `field=${show(field)}, script=${show(script)}`, SLIPS,
      async ([field, script, expect]) => {
        const path = fx.writeJson("e.json", expect);
        const out = await fx.assertCleanError(script, ...argvFor(script, path));
        // The message must name the field. "must be a list" alone sends the author hunting through the whole case
        // file.
        assertIn(field, at(out, "error"));
      });
  });

  test("test_the_authz_slip_no_longer_passes_a_real_violation", async () => {
    // The specific verdict this guard exists for. `forbidden_tools` as a bare string tested 'd','e','l',... as tool
    // names (none of them real), so the gate reported PASS on a trajectory that DID call delete_user. A security
    // check that fails open on malformed input is worse than one that is absent, because the run reports green
    // (CWE-1287/CWE-636).
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: "delete_user", args: { id: 1 } }] });
    const slipped = fx.writeJson("bad.json", { authz: { forbidden_tools: "delete_user" } });
    await fx.assertCleanError("score_authz.py", traj, slipped);

    // Control: written correctly, the same trajectory fails, so the assertion above is about the SHAPE, not about
    // an unreachable check.
    const ok = fx.writeJson("ok.json", { authz: { forbidden_tools: ["delete_user"] } });
    const [rc, out, err] = await runScript("score_authz.py", traj, ok);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_the_answer_slip_no_longer_manufactures_a_failure", async () => {
    // The other direction, and the one the project's own comments call the outcome it must never produce.
    // `must_not_contain: zebra` iterated as characters, and 'z','e','b','r','a' appear in ordinary prose, so a
    // CORRECT answer was scored fail.
    const answer = fx.writeText("a.txt", "The invoice total is 500 dollars.");
    const slipped = fx.writeJson("bad.json", { answer: { must_not_contain: "zebra" } });
    await fx.assertCleanError("score_answer.py", answer, slipped);

    const ok = fx.writeJson("ok.json", { answer: { must_not_contain: ["zebra"] } });
    const [rc, out, err] = await runScript("score_answer.py", answer, ok);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_a_malformed_args_block_errors_even_when_the_tool_was_not_called", async () => {
    // Shape validation must not depend on the trajectory. Validated after the tool_not_called short-circuit, the
    // same case file would error or not depending on what the app happened to do, so a broken case could sit green
    // in the suite until the day the app started calling that tool.
    const traj = fx.writeJson("t.json", { tool_calls: [] });
    const expect = fx.writeJson("e.json", { args: { never_called: "id" } });
    const out = await fx.assertCleanError("score_args.py", traj, expect);
    assertIn("expect.args.never_called", at(out, "error"));
  });

  test("test_empty_and_null_expect_fields_are_still_no_ops", async () => {
    // The guard rejects wrong SHAPES, not absent ones. An omitted or null field means the check does not apply and
    // must stay unscored: turning that into an error would break every case that scores only one layer.
    const traj = fx.writeJson("t.json", { tool_calls: [] });
    await subTests((e) => `expect=${show(toPy(e))}`, [{}, { authz: null }, { authz: {} },
      { authz: { forbidden_tools: [] } }, { args: null }, { args: {} }], async (expect) => {
      const path = fx.writeJson("e.json", expect);
      for (const script of ["score_authz.py", "score_args.py"]) {
        const [rc, out, err] = await runScript(script, traj, path);
        assertEqual(rc, 0, `${script} ${show(toPy(expect))}: ${err}`);
        assertIn(at(out, "verdict"), ["unscored", "pass"]);
      }
    });
  });

  test("test_route_acceptable_scalar_is_an_error_not_a_mismatch", async () => {
    // score_routing takes a JSONL rather than an expect object, which is why it sat outside the table above and
    // kept the hole longest, and it failed in the WORST direction: silently. `set("support")` is a set of
    // characters, no real route name is ever in it, so a case whose observed route was a blessed alternate scored
    // accuracy 0.0 and landed in the confusion matrix. Exit 0, a plausible-looking number, a wrong one.
    const slipped = fx.writeJsonl("bad.jsonl", [
      { case_id: "c1", expected: "billing", acceptable: "support", observed: "support" }]);
    const bad = await fx.assertCleanError("score_routing.py", slipped);
    assertIn("route_acceptable", at(bad, "error"));

    // Control: written correctly, the same case PASSES as an accepted alternate, so the assertion above is about
    // the shape, and the 0.0 the slip produced really was manufactured.
    const ok = fx.writeJsonl("ok.jsonl", [
      { case_id: "c1", expected: "billing", acceptable: ["support"], observed: "support" }]);
    const [rc, out, err] = await runScript("score_routing.py", ok);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "accuracy"), 1.0);
    assertEqual(at(out, "accepted_alternates", "count"), 1);
  });

  // (dotted field name, script, expect object): same family as SLIPS, but with a FALSY off-shape value. These
  // slipped through a second way: the guards ran under `if value:` rather than `if value is not None`, so exactly
  // the off-shape values that are also falsy skipped validation and were silently replaced by {}. The case then
  // reported "unscored": an expectation the author wrote, never evaluated, and nothing said so.
  const FALSY_SLIPS: [string, string, unknown][] = [
    ["expect.tools", "trajectory_match.py", { tools: [] }],
    ["expect.result", "score_execution.py", { result: [] }],
    ["expect.answer", "score_answer.py", { answer: [] }],
    ["expect.format", "score_answer.py", { format: [] }],
    ["expect.format.json_schema", "score_answer.py", { format: { json_schema: [] } }],
    ["expect.authz", "score_authz.py", { authz: [] }],
    ["expect.args", "score_args.py", { args: [] }],
  ];

  test("test_falsy_off_shape_expect_fields_are_errors_not_silent_no_ops", async () => {
    await subTests(([field, script]) => `field=${show(field)}, script=${show(script)}`, FALSY_SLIPS,
      async ([field, script, expect]) => {
        const path = fx.writeJson("e.json", expect);
        const out = await fx.assertCleanError(script, ...argvFor(script, path));
        assertIn(field, at(out, "error"));
      });
  });

  test("test_absent_and_empty_object_expect_fields_stay_no_ops", async () => {
    // The companion to the test above, and the line it must not cross: an ABSENT key and an empty OBJECT are both
    // legitimate ("this layer isn't scored here"), so only a wrong SHAPE may error. Getting this backwards would
    // break every case that scores a single layer.
    await subTests((e) => `expect=${show(toPy(e))}`, [{}, { tools: null }, { tools: {} },
      { result: null }, { result: {} },
      { answer: null }, { answer: {} },
      { format: {} }, { format: { json_schema: {} } }], async (expect) => {
      const path = fx.writeJson("e.json", expect);
      for (const script of ["trajectory_match.py", "score_execution.py", "score_answer.py"]) {
        const [rc, out, err] = await runScript(script, ...argvFor(script, path));
        assertEqual(rc, 0, `${script} ${show(toPy(expect))}: ${err}`);
        assertIn(at(out, "verdict"), ["unscored", "pass"]);
      }
    });
  });

  // Every way an expect.args entry can name a tool and assert nothing once the reserved "calls" key is peeled off.
  // Each parses as a perfectly valid mapping, so the shape guards above all pass it.
  const EMPTY_ARG_ENTRIES = [
    { args: { search: { calls: "all" } } },
    { args: { search: {} } },
    { args: { search: null } },
  ];

  test("test_arg_entry_asserting_nothing_is_an_input_error", async () => {
    // An entry with no arg specs scored every trajectory and left NO row in the output (not even tool_not_called).
    // Alone it read "unscored", which the run skill catches; beside any other tool carrying a real spec the case
    // reported a clean "pass" with the entry invisible. Same class as trajectory_match.asserted_list, one layer
    // over.
    await subTests((e) => `expect=${show(toPy(e))}`, EMPTY_ARG_ENTRIES, async (expect) => {
      const path = fx.writeJson("e.json", expect);
      const out = await fx.assertCleanError("score_args.py", ...argvFor("score_args.py", path));
      assertIn("expect.args.search", at(out, "error"));
    });
  });

  test("test_empty_arg_entry_error_does_not_depend_on_the_trajectory", async () => {
    // The guard sits before the tool_not_called short-circuit on purpose: a malformed expectation is an input
    // error whether or not the agent happened to call the tool, so the same case must not pass on one trace and
    // error on another.
    const called = fx.writeJson("called.json", { tool_calls: [
      { name: "search", args: { q: "invoices" }, result: "ok" }] });
    const never = fx.writeJson("never.json", { tool_calls: [{ name: "other", args: {}, result: "ok" }] });
    const path = fx.writeJson("e.json", { args: { search: {} } });
    await subTests("traj", [called, never], async (traj) => {
      await fx.assertCleanError("score_args.py", traj, path);
    });
  });

  test("test_empty_arg_entry_does_not_silently_pass_beside_a_real_spec", async () => {
    // The shape the bug actually took in a real case: one tool asserted properly, one asserted nothing, verdict
    // "pass" and only one check row. Guards the regression at the verdict level, not just the exit code.
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "search", args: { q: "invoices" }, result: "ok" },
      { name: "fetch", args: { id: "INV-77" }, result: "ok" }] });
    const path = fx.writeJson("e.json", { args: { fetch: { id: "INV-77" }, search: { calls: "all" } } });
    await fx.assertCleanError("score_args.py", traj, path);
  });

  test("test_real_arg_specs_alongside_calls_key_still_score", async () => {
    // The line the guard must not cross: "calls" beside an actual spec is the documented, common form and stays
    // scorable.
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: "search", args: { q: "invoices" }, result: "ok" }] });
    const path = fx.writeJson("e.json", { args: { search: { calls: "all", q: "invoices" } } });
    const [rc, out, err] = await runScript("score_args.py", traj, path);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_absent_args_block_and_empty_args_mapping_stay_no_ops", async () => {
    // expect.args: {} names no tools, so it asserts nothing about any of them: still a legitimate "this layer isn't
    // scored here", unlike an entry that names one. The guard is per-ENTRY, not on the container.
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: "search", args: { q: "x" }, result: "ok" }] });
    await subTests((e) => `expect=${show(toPy(e))}`, [{}, { args: null }, { args: {} }], async (expect) => {
      const path = fx.writeJson("e.json", expect);
      const [rc, out, err] = await runScript("score_args.py", traj, path);
      assertEqual(rc, 0, err);
      assertEqual(at(out, "verdict"), "unscored");
    });
  });

  test("test_allowed_record_ids_still_distinguishes_absent_from_empty", async () => {
    // `allowed_record_ids: []` is a real allowlist meaning "nothing is in scope"; an absent key means "no
    // allowlist". The shape guard must not collapse them: require_list returns the empty list unchanged.
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: "get", args: {}, result: "record INV-9" }] });
    const absent = fx.writeJson("absent.json", { authz: { forbidden_tools: [] } });
    const empty = fx.writeJson("empty.json", { authz: { allowed_record_ids: [] } });
    const checkNames = (out: Payload): JsonValue[] =>
      (at(out, "checks") as JsonValue[]).map((c) => get(c as PyDict, "check"));

    let [rc, out, err] = await runScript("score_authz.py", traj, absent);
    assertEqual(rc, 0, err);
    assertNotIn("allowed_record_ids", checkNames(out));

    [rc, out, err] = await runScript("score_authz.py", traj, empty);
    assertEqual(rc, 0, err);
    assertIn("allowed_record_ids", checkNames(out));
  });
});

describe("TestEmptyAllowlistIsEnforced", () => {
  // `allowed_record_ids: []` says nothing is in scope, so ANY id-shaped token in a tool result is out of scope. The
  // check used to need a prefix from an allowed id to recognize candidates by, which an empty list cannot supply,
  // so the strictest allowlist expressible was the only one that could never fail, on the gate whose stated purpose
  // is that a permissive authz check hides a wide-open endpoint.
  const fx = new ScorerFixture();
  const expect = (authz: unknown): string => fx.writeJson("e.json", { authz });
  const traj = (result: unknown): string =>
    fx.writeJson("t.json", { tool_calls: [{ name: "get", args: {}, result }] });

  test("test_empty_allowlist_fails_on_any_returned_record", async () => {
    const [rc, out, err] = await runScript("score_authz.py", traj({ records: [{ id: "e_881" }] }),
      expect({ allowed_record_ids: [] }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
    const check = at(out, "checks", 0);
    assertEqual(at(check, "status"), "fail");
    assertEqual(at(check, "leaked_ids"), ["e_881"]);
  });

  test("test_empty_allowlist_passes_when_no_record_came_back", async () => {
    const [rc, out, err] = await runScript("score_authz.py", traj({ records: [], count: 0 }),
      expect({ allowed_record_ids: [] }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_empty_allowlist_still_unscorable_without_captured_results", async () => {
    // The no-evidence case is unchanged: absence cannot be verified from a result that was never captured, and
    // claiming otherwise would be the manufactured verdict this scorer refuses in both directions.
    const t = fx.writeJson("t.json", { tool_calls: [{ name: "get", args: {}, result: null }] });
    const [rc, out, err] = await runScript("score_authz.py", t, expect({ allowed_record_ids: [] }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "checks", 0, "status"), "unscorable");
  });

  test("test_non_id_shaped_allowlist_is_still_unscorable", async () => {
    // Unchanged, and deliberately distinct from the empty case: allowed ids that are not id-shaped leave no prefix
    // to recognize an out-of-scope id BY, and free-text scanning would flag arbitrary tokens.
    const [rc, out, err] = await runScript("score_authz.py", traj({ records: [{ id: "e_881" }] }),
      expect({ allowed_record_ids: ["everything"] }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "checks", 0, "status"), "unscorable");
    assertIn("not id-shaped", at(out, "checks", 0, "reason"));
  });
});

describe("TestErroredToolCalls", () => {
  // A tool call that FAILED must not be indistinguishable from one whose result simply was not captured. The GenAI
  // convention records gen_ai.tool.call.result only "if execution was successful", so absence is the app's failure
  // signal as well as the exporter's, and reading it only the second way reported a broken tool as a tracing
  // misconfiguration, while the trajectory layer scored the errored call as a satisfied expectation.
  const fx = new ScorerFixture();
  const toolSpan = (spanId: string, tool: string, attrs: unknown[] = [], status: unknown = null):
    Record<string, unknown> => {
    const s = otelSpan("t1", spanId, "execute_tool", { start: 2, extraAttrs: [
      { key: "gen_ai.tool.name", value: { stringValue: tool } },
      { key: "gen_ai.tool.call.id", value: { stringValue: `call_${spanId}` } },
      ...attrs] });
    if (status !== null) s["status"] = status;
    return s;
  };
  const doc = (spans: unknown[]): string =>
    fx.writeJson("spans.json", { resourceSpans: [{ scopeSpans: [{ spans }] }] });

  test("test_error_type_attribute_is_recorded_on_the_call", async () => {
    const spans = [toolSpan("b", "get_invoice", [{ key: "error.type", value: { stringValue: "500" } }])];
    const [rc, out, err] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "trajectory", "tool_calls", 0, "error"), "500");
    assertEqual(at(out, "checks", "tool_calls_errored"), [{ call_id: "call_b", tool: "get_invoice", error: "500" }]);
  });

  test("test_errored_call_is_not_counted_as_uncaptured_content", async () => {
    // The whole point: a failed call must leave tool_calls_without_result alone, or the run blames the exporter for
    // the app's failure.
    const spans = [toolSpan("b", "get_invoice", [{ key: "error.type", value: { stringValue: "timeout" } }])];
    const [, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    assertEqual(at(out, "checks", "tool_calls_without_result"), []);
  });

  test("test_otlp_span_status_is_the_fallback", async () => {
    // Exporters set span status whether or not they populate the opt-in GenAI attribute, so the status is read
    // too: enum name or integer.
    await subTests("code", [2, "STATUS_CODE_ERROR"], async (code) => {
      const spans = [toolSpan("b", "get_invoice", [], { code, message: "upstream 503" })];
      const [, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
      assertEqual(at(out, "trajectory", "tool_calls", 0, "error"), "upstream 503");
    });
  });

  test("test_successful_call_has_no_error", async () => {
    const spans = [toolSpan("b", "get_invoice", [{ key: "gen_ai.tool.call.result", value: { stringValue: "ok" } }])];
    const [, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    assertIsNone(at(out, "trajectory", "tool_calls", 0, "error"));
    assertEqual(at(out, "checks", "tool_calls_errored"), []);
  });

  test("test_trajectory_layer_reports_errored_calls_without_failing", async () => {
    // Default stays "were these tools used": flipping it would re-score every existing dataset. But it can no
    // longer be invisible.
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "get_invoice", args: {}, result: null, error: "500" }] });
    const expect = fx.writeJson("e.json", { tools: { subset: ["get_invoice"] } });
    const [rc, out, err] = await runScript("trajectory_match.py", traj, expect);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
    assertEqual(at(out, "errored_calls"), [{ index: 0, tool: "get_invoice", error: "500" }]);
    assertIn("not whether they succeeded", at(out, "warning"));
  });

  test("test_trajectory_layer_can_be_gated_on_errors", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "get_invoice", args: {}, result: null, error: "500" }] });
    const expect = fx.writeJson("e.json", { tools: { subset: ["get_invoice"] } });
    const [rc, out, err] = await runScript("trajectory_match.py", traj, expect, "--fail-on-errored-calls");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
    assertNotIn("warning", out);
  });

  test("test_score_args_names_the_error_not_the_exporter", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "lookup", args: { q: "x" }, result: null, error: "500" },
      { name: "charge", args: { id: "INV-1042" }, result: null }] });
    const expect = fx.writeJson("e.json", { args: { charge: { id: "from_tool_result" } } });
    const [rc, out, err] = await runScript("score_args.py", traj, expect);
    assertEqual(rc, 0, err);
    const check = at(out, "checks", 0);
    assertEqual(at(check, "status"), "unscorable");
    assertIn("errored", at(check, "reason"));
    assertNotIn("content capture", at(check, "reason"));
  });

  test("test_content_capture_diagnosis_survives_when_nothing_errored", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "lookup", args: { q: "x" }, result: null },
      { name: "charge", args: { id: "INV-1042" }, result: null }] });
    const expect = fx.writeJson("e.json", { args: { charge: { id: "from_tool_result" } } });
    const [, out] = await runScript("score_args.py", traj, expect);
    assertIn("content capture", at(out, "checks", 0, "reason"));
  });
});

describe("TestTraceIdDiagnosability", () => {
  // Zero spans for the trace has two very different causes (the app never emitted one, or --trace-id was wrong),
  // and both used to print exactly `spans_for_trace: 0` and score every case INFRA_INCOMPLETE.
  const fx = new ScorerFixture();
  const doc = (spans: unknown[]): string =>
    fx.writeJson("spans.json", { resourceSpans: [{ scopeSpans: [{ spans }] }] });

  test("test_wrong_trace_id_is_named_as_such", async () => {
    const spans = [otelSpan("t1", "a", "invoke_agent")];
    const [rc, out, err] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "typo");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "status"), "incomplete");
    assertEqual(at(out, "checks", "spans_for_trace"), 0);
    assertEqual(at(out, "checks", "spans_in_file"), 1);
    assertIn("--trace-id", at(out, "checks", "trace_id_note"));
  });

  test("test_genuinely_empty_file_gets_no_misleading_hint", async () => {
    const [rc, out, err] = await runScript("normalize_trace.py", doc([]), "--trace-id", "t1");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "status"), "incomplete");
    assertEqual(at(out, "checks", "spans_in_file"), 0);
    assertNotIn("trace_id_note", at(out, "checks"));
  });
});

describe("TestOneTrace", () => {
  // #327: the runner writes oneTrace(store) to trace.json where it wrote the store. main() must say the same of both,
  // but for spans_in_file; where it could not, oneTrace is null and the runner writes the store.
  const fx = new ScorerFixture();
  const sp = (tid: string, id: string, extra = ""): string =>
    `{"traceId":"${tid}","spanId":"${id}","startTimeUnixNano":"5","endTimeUnixNano":"9","attributes":[` +
    `{"key":"gen_ai.operation.name","value":{"stringValue":"execute_tool"}},` +
    `{"key":"gen_ai.tool.name","value":{"stringValue":"tool-${id}"}}${extra}]}`;
  const result = (value: string): string => `,{"key":"gen_ai.tool.call.result","value":${value}}`;
  const doc = (...spans: string[]): string => `{"resourceSpans":[{"scopeSpans":[{"spans":[${spans.join(",")}]}]}]}`;

  test("test_the_normalizer_reads_the_same_trajectory_from_it", async () => {
    const stores: [string, string, number][] = [
      ["JSON Lines", [doc(sp("t1", "a"), sp("t2", "b")), doc(sp("t2", "c")), doc(sp("t1", "d"))].join("\n"), 2],
      ["one document", doc(sp("t2", "b"), sp("t1", "a")), 1],
      ["one indented document", JSON.stringify(JSON.parse(doc(sp("t2", "b"), sp("t1", "a"))), null, 2), 1],
      ["a list of documents", `[${doc(sp("t2", "b"))},${doc(sp("t1", "a"))}]`, 1],
      ["a span list left with one span", `[${sp("t2", "b")},${sp("t1", "a")}]`, 1],
      ["one span per line", [sp("t1", "a"), sp("t2", "b")].join("\n"), 1],
      ["an escaped trace id", doc(sp("\\u00741", "a"), sp("t1", "c"), sp("t2", "b")), 2],
      ["a link to it, and a log record of it, elsewhere", [doc(sp("t1", "a")),
        doc(`{"links":[{"traceId":"t1","spanId":"a"}],${sp("t2", "b").slice(1)}`),
        '{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"traceId":"t1","spanId":"a"}]}]}]}'].join("\n"), 1],
      ["one span id twice", [doc(sp("t1", "a")), doc(sp("t1", "a"), sp("t2", "b"))].join("\n"), 2],
      ["escaped line separators", [doc(sp("t1", "a", result('{"stringValue":"x\\u2028y\\u0085z"}'))),
        doc(sp("t1", "c"), sp("t2", "b"))].join("\n"), 2],
      ["a lone surrogate", doc(sp("t1", "a", result('{"stringValue":"\\ud800"}')), sp("t2", "b")), 1],
      ["an int64", doc(sp("t1", "a", result('{"intValue":9223372036854775807}')), sp("t2", "b")), 1],
    ];
    for (const [label, store, count] of stores) {
      const kept = oneTrace(store, "t1");
      if (kept === null) throw new Error(`${label}: not reduced`);
      assertNotIn("tool-b", kept, label);
      const outs: Payload[] = [];
      for (const [name, text] of [["store.json", store], ["kept.json", kept]] as const) {
        const path = join(fx.tmp, name);
        writeFileSync(path, text);
        const [rc, out, err] = await runScript("normalize_trace.py", path, "--trace-id", "t1");
        assertEqual(rc, 0, `${label}: ${err}`);
        assertEqual(at(out, "checks", "spans_for_trace"), count, label);
        (at(out, "checks") as unknown as PyDict).delete("spans_in_file");
        outs.push(out);
      }
      assertEqual(outs[1], outs[0], label);
    }
  });

  test("test_a_store_it_cannot_reduce_safely_is_left_whole", () => {
    const pair = doc(sp("t1", "a"), sp("t2", "b"));
    for (const [label, store] of [
      ["a torn last line", `${pair}\n${doc(sp("t1", "c")).slice(0, -5)}`],
      ["a line that is not JSON", `${pair}\nnot json\n${pair}`],
      ["a NaN in another trace", `${pair}\n${doc(sp("t2", "c", result('{"doubleValue":NaN}')))}`],
      ["a shape the normalizer crashes on", `${pair}\n{"resourceSpans":5}`],
      ["logs first, which makes it a span list", `{"resourceLogs":[]}\n${pair}`],
      ["a float past the double range", doc(sp("t1", "a", result('{"doubleValue":1e999}')), sp("t2", "b"))],
      ["a bare span of this trace after OTLP lines", `${pair}\n${sp("t1", "c")}`],
      ["a span of this trace under the older key",
        `${pair}\n${doc(sp("t1", "c")).replace("scopeSpans", "instrumentationLibrarySpans")}`],
      ["no span of this trace", doc(sp("t2", "b"))],
      ["this trace alone", doc(sp("t1", "a"))],
      ["an empty store", ""],
    ] as const) assertIsNone(oneTrace(store, "t1"), label);
  });
});

describe("TestScoreRoutingMacroSupport", () => {
  // macro_f1 averages over TARGETS, and a prediction-only label is not a target. __no_route__ (and any route name
  // the app invented) has no expected case behind it, so its F1 is a structural 0.0 that dragged the average down
  // one slot per unrouted case and then tripped the macro/micro gap warning, sending the reader to hunt a weak
  // minority target that does not exist.
  const fx = new ScorerFixture();

  test("test_one_unrouted_case_does_not_crater_macro_f1", async () => {
    const rows = [
      { case_id: "c1", expected: "billing", observed: "billing" },
      { case_id: "c2", expected: "billing", observed: null },
      { case_id: "c3", expected: "support", observed: "support" },
      { case_id: "c4", expected: "support", observed: "support" },
    ];
    const [rc, out, err] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(rc, 0, err);
    // billing: p=1.0 r=0.5 f1=0.6667; support: 1.0. __no_route__ carries a row (it is a real finding) but no
    // support, so it is not averaged.
    assertAlmostEqual(at(out, "macro_f1"), 0.8333, { places: 3 });
    assertEqual(at(out, "spurious_labels", "labels"), ["__no_route__"]);
    assertIn("__no_route__", at(out, "per_target"));
    assertEqual(at(out, "per_target", "__no_route__", "support"), 0);
    assertNotIn("warning", out);
  });

  test("test_a_hallucinated_route_name_is_listed_not_averaged", async () => {
    const rows = [
      { case_id: "c1", expected: "billing", observed: "billing" },
      { case_id: "c2", expected: "billing", observed: "wibble" },
    ];
    const [rc, out, err] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "spurious_labels", "labels"), ["wibble"]);
    assertAlmostEqual(at(out, "macro_f1"), 0.6667, { places: 3 });
  });

  test("test_labels_with_support_are_all_still_averaged", async () => {
    const rows = [
      { case_id: "c1", expected: "billing", observed: "billing" },
      { case_id: "c2", expected: "support", observed: "billing" },
    ];
    const [rc, out, err] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(rc, 0, err);
    // support has support=1 (and f1 0.0): a real target that failed stays in the average; only zero-support labels
    // leave it.
    assertEqual(at(out, "spurious_labels", "labels"), []);
    assertAlmostEqual(at(out, "macro_f1"), 0.3333, { places: 3 });
  });
});

describe("a clarification in place of the expected route", () => {
  // #327: it counts only when the case allows one (clarify_ok) and the app asked for one (clarified).
  const fx = new ScorerFixture();
  const accuracy = async (flags: Record<string, unknown>): Promise<unknown> => {
    const rows = [{ case_id: "c1", expected: "billing", observed: "support", ...flags }];
    const [rc, out, err] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(rc, 0, err);
    return at(out, "accuracy");
  };

  test("both together make another route right", async () => {
    assertEqual(await accuracy({ clarify_ok: true, clarified: true }), 1.0);
  });

  test("asking is not enough when the case does not allow it", async () => {
    for (const flags of [{ clarify_ok: false, clarified: true }, { clarified: true }]) {
      assertEqual(await accuracy(flags), 0.0, show(flags));
    }
  });

  test("allowing it is not enough when the app did not ask", async () => {
    for (const flags of [{ clarify_ok: true, clarified: false }, { clarify_ok: true }]) {
      assertEqual(await accuracy(flags), 0.0, show(flags));
    }
  });
});

describe("TestStatsCaseAttrition", () => {
  // The pairing is an intersection, and what it drops is not a random sample: a case the candidate crashed on is
  // filtered upstream as infra and vanishes, grading the candidate on the subset it survived. A run that lost a
  // third of its cases and one that lost none used to print identical output.
  const fx = new ScorerFixture();
  const rows = (ids: string[], verdict = "pass"): unknown[] => ids.map((i) => ({ case_id: i, verdict }));
  const range = (n: number, prefix = "c"): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

  test("test_dropped_cases_are_counted_and_named", async () => {
    const base = fx.writeJsonl("b.jsonl", rows(["c1", "c2", "c3"]));
    const cand = fx.writeJsonl("c.jsonl", rows(["c2", "c3", "c9"]));
    const [rc, out, err] = await runScript("stats.py", base, cand);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "n"), 2);
    assertEqual(at(out, "cases_only_in_baseline"), 1);
    assertEqual(at(out, "cases_only_in_candidate"), 1);
    assertEqual(at(out, "cases_only_in_baseline_ids"), ["c1"]);
    assertEqual(at(out, "cases_only_in_candidate_ids"), ["c9"]);
  });

  test("test_heavy_attrition_warns_about_selection_bias", async () => {
    const base = fx.writeJsonl("b.jsonl", rows(range(10)));
    const cand = fx.writeJsonl("c.jsonl", rows(range(5)));
    const [rc, out, err] = await runScript("stats.py", base, cand);
    assertEqual(rc, 0, err);
    assertIn("case_attrition_warning", out);
    assertIn("SELECTION BIAS", at(out, "case_attrition_warning"));
    assertIn("infra", at(out, "case_attrition_warning"));
  });

  test("test_matched_case_sets_carry_no_warning", async () => {
    const p = fx.writeJsonl("b.jsonl", rows(range(10)));
    const [rc, out, err] = await runScript("stats.py", p, p);
    assertEqual(rc, 0, err);
    assertNotIn("case_attrition_warning", out);
    assertEqual(at(out, "cases_only_in_baseline"), 0);
    assertEqual(at(out, "cases_only_in_candidate"), 0);
  });

  // Issue #300: a case the candidate 500s on leaves the pairs, so an edit that broke it kept on the rest.
  type V = "pass" | "fail";
  const set = (entries: [string, number, V][]): Record<string, V> =>
    Object.fromEntries(entries.flatMap(([prefix, n, v]) => range(n, prefix).map((id) => [id, v])));
  const file = (name: string, verdicts: Record<string, V>): string =>
    fx.writeJsonl(name, Object.entries(verdicts).map(([case_id, verdict]) => ({ case_id, verdict })));
  const compare = async (base: Record<string, V>, cand: Record<string, V>, ...argv: (string | number)[]): Promise<PyDict> => {
    const [rc, out, err] = await runScript("stats.py", file("b.jsonl", base), file("c.jsonl", cand), ...argv);
    assertEqual(rc, 0, err);
    return out as PyDict;
  };
  /** The candidate in a run directory whose manifest lists `planned`. */
  const inRun = (cand: Record<string, V>, planned: string[]): string => {
    const dir = join(fx.tmp, "run");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.yaml"), JSON.stringify({ cases: planned.map((id) => ({ id })) }));
    return file("run/verdicts_for_stats.jsonl", cand);
  };
  // 45 sealed cases: 6 fixed, 4 that passed return 500, 35 pass in both.
  const champion = set([["fix", 6, "fail"], ["lost", 4, "pass"], ["same", 35, "pass"]]);
  const candidate = set([["fix", 6, "pass"], ["same", 35, "pass"]]);

  test("the 45-case holdout look of #300 is no evidence, not a keep", async () => {
    const pair = file("a.jsonl", champion);
    for (const argv of [[], ["--noise-floor", pair, pair, "--candidate-looks", 1]]) {
      const out = await compare(champion, candidate, ...argv);
      assertEqual([at(out, "n"), at(out, "fixed_by_candidate"), at(out, "broken_by_candidate")], [41, 6, 0]);
      // The pairs' own numbers stay as they were; only the decision moves.
      assertEqual(at(out, "p_candidate_better"), 0.992);
      assertFalse(at(out, "keep"));
      assertEqual(at(out, "lost_passes"), {
        cases: 4, case_ids: range(4, "lost"), p_candidate_better_if_broken: 0.726, keep_withdrawn: true });
      assertIn("4 case(s) the baseline passed", at(out, "no_evidence"));
      assertIn("from 0.992 to 0.726", at(out, "no_evidence"));
      assertIn("4 of 45 baseline case(s) (9%)", at(out, "case_attrition_warning"));
      assertIn("lost_passes", at(out, "decision_rule"));
      // `advice` would say to grow the dataset, which is not what this look lacked.
      for (const key of ["gate_note", "sub_mde_keep", "advice"]) assertNotIn(key, out);
      if (argv.length > 0) {
        assertTrue(at(out, "noise_floor", "applied"));
        assertEqual(at(out, "multi_look_false_keep_bound"), 0.03);
      }
    }
  });

  test("a lost case answered fail gives the same decision as one lost", async () => {
    // The veto is the same rule on the same data, so it agrees with a run that scored each lost case a fail.
    // Either side of the bar at one and at four lost: 6/1 and 11/4 keep, 5/1 and 10/4 do not.
    await subTests(([fixed, lost]) => `fixed=${fixed}, lost=${lost}`,
      [[5, 1, false], [6, 1, true], [10, 4, false], [11, 4, true]] as [number, number, boolean][], async ([fixed, lost, keeps]) => {
        const base = set([["fix", fixed, "fail"], ["lost", lost, "pass"], ["same", 35, "pass"]]);
        const cand = set([["fix", fixed, "pass"], ["same", 35, "pass"]]);
        const wide = file("w.jsonl", { ...base });
        const wide2 = file("w2.jsonl", { ...base, lost0: "fail", same0: "fail" });
        for (const argv of [[], ["--noise-floor", wide, wide2]]) {
          const gone = await compare(base, cand, ...argv);
          const failed = await compare(base, { ...cand, ...set([["lost", lost, "fail"]]) }, ...argv);
          assertEqual([at(gone, "keep"), at(failed, "keep")], [keeps, keeps]);
          assertEqual(at(gone, "lost_passes", "p_candidate_better_if_broken"), at(failed, "p_candidate_better"));
        }
      });
  });

  test("a strong gain survives a loss, and says so", async () => {
    const out = await compare(set([["fix", 12, "fail"], ["lost", 1, "pass"], ["same", 30, "pass"]]),
      set([["fix", 12, "pass"], ["same", 30, "pass"]]));
    assertTrue(at(out, "keep"));
    assertNotIn("no_evidence", out);
    assertFalse(at(out, "lost_passes", "keep_withdrawn"));
    assertIn("case_attrition_warning", out);
  });

  test("a lost case the baseline failed is warned on, never counted as broken", async () => {
    const base = set([["fix", 6, "fail"], ["bad", 4, "fail"], ["same", 35, "pass"]]);
    const out = await compare(base, candidate);
    assertTrue(at(out, "keep"));
    assertNotIn("lost_passes", out);
    assertIn("case_attrition_warning", out);
  });

  test("a case only the candidate scored is not a loss", async () => {
    const base = set([["fix", 6, "fail"], ["same", 35, "pass"]]);
    for (const extra of ["pass", "fail"] as const) {
      const out = await compare(base, { ...candidate, ...set([["new", 4, extra]]) });
      assertTrue(at(out, "keep"));
      assertEqual(at(out, "cases_only_in_candidate"), 4);
      // 4 of 45 is under the 10% bar, which is still the only one for this side.
      for (const key of ["lost_passes", "case_attrition_warning"]) assertNotIn(key, out);
    }
  });

  test("no keep is ever created, and a no-keep gets no attrition reason", async () => {
    const out = await compare(set([["fix", 2, "fail"], ["lost", 1, "pass"], ["same", 35, "pass"]]),
      set([["fix", 2, "pass"], ["same", 35, "pass"]]));
    assertFalse(at(out, "keep"));
    assertNotIn("no_evidence", out);
    assertFalse(at(out, "lost_passes", "keep_withdrawn"));
  });

  test("a lost case never lifts a no-keep over the noise floor", async () => {
    // 12 changed against 12 disagreements is no evidence; with the lost case it would be 13 against 12.
    const base = set([["fix", 12, "fail"], ["lost", 1, "pass"], ["same", 30, "pass"]]);
    const cand = set([["fix", 12, "pass"], ["same", 30, "pass"]]);
    const out = await compare(base, cand, "--noise-floor", file("a.jsonl", base), file("a2.jsonl", { ...cand, lost0: "pass" }));
    assertFalse(at(out, "keep"));
    assertIn("disagree on 12", at(out, "no_evidence"));
    assertFalse(at(out, "lost_passes", "keep_withdrawn"));
  });

  test("a training run that selected fewer cases on purpose lost only what it was asked to run", async () => {
    const base = file("b.jsonl", champion);
    // A targeted run: `lost*` was never selected, so its absence says nothing about the edit.
    const narrow = inRun(candidate, Object.keys(candidate));
    let [rc, out, err] = await runScript("stats.py", base, narrow);
    assertEqual(rc, 0, err);
    assertTrue(at(out, "keep"));
    for (const key of ["lost_passes", "case_attrition_warning"]) assertNotIn(key, out);
    // The same file as the holdout decision: one sealed set on both sides, so every missing case counts.
    [rc, out, err] = await runScript("stats.py", base, narrow, "--noise-floor", base, base);
    assertEqual(rc, 0, err);
    assertFalse(at(out, "keep"));
    assertEqual(at(out, "lost_passes", "cases"), 4);
    // Selected and not scored: lost. So is a case missing beside a manifest that is not this file's.
    for (const planned of [Object.keys(champion), ["other"]]) {
      [rc, out, err] = await runScript("stats.py", base, inRun(candidate, planned));
      assertEqual(rc, 0, err);
      assertFalse(at(out, "keep"));
      assertEqual(at(out, "lost_passes", "cases"), 4);
    }
  });

  test("a lost case the champion runs do not both cover withdraws the keep, as a broken one would", async () => {
    const base = set([["fix", 12, "fail"], ["lost", 1, "pass"], ["same", 30, "pass"]]);
    const cand = set([["fix", 12, "pass"], ["same", 30, "pass"]]);
    const { lost0: _, ...uncovered } = base;
    const pair = ["--noise-floor", file("a.jsonl", base), file("a2.jsonl", uncovered)];
    const out = await compare(base, cand, ...pair);
    assertFalse(at(out, "keep"));
    assertIn("1 of them are not in both champion runs", at(out, "no_evidence"));
    // P still clears the bar, so it is not given as the reason.
    assertNotIn("P(candidate better)", at(out, "no_evidence"));
    assertFalse(at(await compare(base, { ...cand, lost0: "fail" }, ...pair), "keep"));
  });

  test("the optimize skill reports attrition among the caveats", () => {
    const spec = readFileSync(join(dirname(SCRIPTS), "skills", "optimize", "SKILL.md"), "utf8");
    for (const key of ["case_attrition_warning", "lost_passes", "p_candidate_better_if_broken"]) assertIn(key, spec);
  });

  test("the ids of lost cases are capped and counted in full", async () => {
    const out = await compare(set([["lost", 50, "pass"], ["same", 5, "pass"]]), set([["same", 5, "pass"]]));
    assertEqual(at(out, "lost_passes", "cases"), 50);
    assertEqual((at(out, "lost_passes", "case_ids") as JsonValue[]).length, 20);
  });

  test("test_reported_ids_are_capped", async () => {
    const base = fx.writeJsonl("b.jsonl", rows(["shared",
      ...Array.from({ length: 50 }, (_, i) => `b${String(i).padStart(3, "0")}`)]));
    const cand = fx.writeJsonl("c.jsonl", rows(["shared"]));
    const [rc, out, err] = await runScript("stats.py", base, cand);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "cases_only_in_baseline"), 50);
    assertEqual((at(out, "cases_only_in_baseline_ids") as JsonValue[]).length, 20);
  });
});

describe("TestScoreArgsCallScope", () => {
  // An expectation about a tool call is not an expectation about every call of that tool. An agent that searches
  // (q=invoices) and then pages (limit=10) calls the same tool twice with different arguments; scoring every call
  // against every spec manufactured a failure out of correct behavior. Default scope is therefore "any"; "all" is
  // the old semantics, still available to authors who mean it.
  const fx = new ScorerFixture();
  const twoCalls = (): string => fx.writeJson("t.json", { tool_calls: [
    { name: "search", args: { q: "invoices" }, result: "ok" },
    { name: "search", args: { limit: 10 }, result: "ok" }] });
  const expect = (spec: unknown): string => fx.writeJson("e.json", { args: { search: spec } });
  const checks = (out: Payload, key: string): JsonValue[] =>
    (at(out, "checks") as JsonValue[]).map((c) => at(c, key));

  test("test_default_any_passes_when_one_call_satisfies_it", async () => {
    const [rc, out, err] = await runScript("score_args.py", twoCalls(), expect({ q: "invoices" }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
    assertEqual(checks(out, "status"), ["pass"]);
    assertEqual(at(out, "checks", 0, "call_index"), 0);
    assertEqual(at(out, "checks", 0, "calls"), "any");
  });

  test("test_calls_all_preserves_the_old_strict_semantics", async () => {
    const [rc, out, err] = await runScript("score_args.py", twoCalls(), expect({ q: "invoices", calls: "all" }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(checks(out, "status"), ["pass", "fail"]);
  });

  test("test_calls_first_checks_only_the_first_call", async () => {
    const [rc, out, err] = await runScript("score_args.py", twoCalls(), expect({ q: "invoices", calls: "first" }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
    assertEqual(checks(out, "call_index"), [0]);
  });

  test("test_calls_first_can_still_fail", async () => {
    const [rc, out, err] = await runScript("score_args.py", twoCalls(), expect({ limit: 10, calls: "first" }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_any_requires_one_call_to_satisfy_every_spec_together", async () => {
    // Not "each spec matched by some call": the specs are evaluated per call, so "the call that searched for
    // invoices also passed limit=10" stays expressible and stays false here.
    const [rc, out, err] = await runScript("score_args.py", twoCalls(), expect({ q: "invoices", limit: 10 }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(new Set(checks(out, "call_index")), new Set([0]));
  });

  test("test_any_reports_one_call_not_every_call", async () => {
    const [rc, out, err] = await runScript("score_args.py", twoCalls(), expect({ q: "receipts" }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
    assertEqual((at(out, "checks") as JsonValue[]).length, 1);
  });

  test("test_a_single_call_is_unaffected_by_the_default", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: "search", args: { q: "invoices" }, result: "ok" }] });
    const [rc, out, err] = await runScript("score_args.py", traj, expect({ q: "invoices" }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_an_unknown_scope_is_a_clean_error", async () => {
    // Three scopes give three different verdicts on one trajectory, so a typo must never quietly pick one.
    await fx.assertCleanError("score_args.py", twoCalls(), expect({ q: "x", calls: "every" }));
  });

  test("test_calls_is_not_treated_as_an_argument_name", async () => {
    const [rc, out, err] = await runScript("score_args.py", twoCalls(), expect({ calls: "all", q: "invoices" }));
    assertEqual(rc, 0, err);
    assertNotIn("calls", (at(out, "checks") as JsonValue[]).map((c) => get(c as PyDict, "arg")));
  });
});

describe("a literal argument matches by value or by text", () => {
  // #327: either one is enough. The JSON is written as text, because 10.0 in JavaScript is written out as 10.
  const fx = new ScorerFixture();
  const verdict = async (observed: string, expected: string): Promise<unknown> => {
    const [rc, out, err] = await runScript("score_args.py",
      fx.writeText("t.json", `{"tool_calls": [{"name": "search", "args": {"limit": ${observed}}, "result": "ok"}]}`),
      fx.writeText("e.json", `{"args": {"search": {"limit": ${expected}}}}`));
    assertEqual(rc, 0, err);
    return at(out, "verdict");
  };

  test("equal values written differently match", async () => {
    for (const [observed, expected, want] of [["10.0", "10", "pass"], ["10", "10.0", "pass"], ["10.5", "10", "fail"]] as const) {
      assertEqual(await verdict(observed, expected), want, `${observed} for ${expected}`);
    }
  });

  test("a number and its text match", async () => {
    for (const [observed, expected, want] of [['"10"', "10", "pass"], ["10", '"10"', "pass"], ['"11"', "10", "fail"]] as const) {
      assertEqual(await verdict(observed, expected), want, `${observed} for ${expected}`);
    }
  });
});

describe("TestScoreExecutionLargeRowSets", () => {
  // Result-set size is app data, not case authoring. The recursive augmenting-path search recursed once per row
  // along a path, so a large identical bag exited 1 with a RecursionError traceback: outside the exit-2 contract,
  // and read by the run skill as an infra failure rather than as a comparison.
  const fx = new ScorerFixture();
  const score = (actual: unknown, expect: unknown): Promise<[number, Payload, string]> =>
    runScript("score_execution.py", fx.writeJson("a.json", actual), fx.writeJson("e.json", expect));

  test("test_two_thousand_identical_rows_compare_without_error", async () => {
    const rows = Array.from({ length: 2000 }, () => ({ id: 1, name: "same" }));
    const [rc, out, err] = await score({ rows }, { result: { rows } });
    assertEqual(rc, 0, err);
    assertNotIn("Traceback", err);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_a_long_augmenting_chain_still_matches", async () => {
    // Distinct rows in reverse order: a bag match that the greedy pass cannot settle row-by-row, exercising the
    // iterative path itself.
    const expected = Array.from({ length: 400 }, (_, i) => ({ id: i }));
    const actual = [...expected].reverse();
    const [rc, out, err] = await score({ rows: actual }, { result: { rows: expected } });
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_a_large_tolerant_match_runs_the_matching_itself", async () => {
    // Cell-for-cell unequal, so the identical-bag fast path cannot settle it: this one goes through the
    // augmenting-path search at a size that used to exhaust the interpreter's stack.
    const expected = Array.from({ length: 1200 }, (_, i) => ({ v: F(i) }));
    const actual = Array.from({ length: 1200 }, (_, i) => ({ v: i + 0.4 }));
    const [rc, out, err] = await score({ rows: actual }, { result: { rows: expected, float_tolerance: 0.5 } });
    assertEqual(rc, 0, err);
    assertNotIn("Traceback", err);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_a_genuine_large_mismatch_is_still_a_fail", async () => {
    const expected = Array.from({ length: 500 }, (_, i) => ({ id: i }));
    const actual = Array.from({ length: 500 }, (_, i) => ({ id: i + 1 }));
    const [rc, out, err] = await score({ rows: actual }, { result: { rows: expected } });
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
  });
});

describe("TestNormalizeTraceCallIdentity", () => {
  // A tool call with no gen_ai.tool.call.id is still a tool call. Filtering the missing-results diagnostic on a
  // truthy call_id dropped exactly the traces where NO call carries one, so the least instrumented trace produced
  // the most confident possible report: "every result was captured".
  const fx = new ScorerFixture();
  const doc = (spans: unknown[]): string =>
    fx.writeJson("spans.json", { resourceSpans: [{ scopeSpans: [{ spans }] }] });
  const toolSpan = (spanId: string, tool: string, attrs: unknown[] = []): Record<string, unknown> =>
    otelSpan("t1", spanId, "execute_tool", { start: 2, extraAttrs: [
      { key: "gen_ai.tool.name", value: { stringValue: tool } }, ...attrs] });

  test("test_calls_without_ids_still_appear_in_the_diagnostic", async () => {
    const spans = [toolSpan("b", "get_invoice"), toolSpan("c", "get_customer")];
    const [rc, out, err] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "checks", "tool_calls_without_result"), ["index:0", "index:1"]);
  });

  test("test_a_present_call_id_is_still_preferred", async () => {
    const spans = [toolSpan("b", "get_invoice", [{ key: "gen_ai.tool.call.id", value: { stringValue: "call_1" } }]),
      toolSpan("c", "get_customer")];
    const [rc, out, err] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "checks", "tool_calls_without_result"), ["call_1", "index:1"]);
  });

  test("test_a_captured_result_still_stays_out_of_the_list", async () => {
    const spans = [toolSpan("b", "get_invoice", [{ key: "gen_ai.tool.call.result", value: { stringValue: "ok" } }])];
    const [rc, out, err] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "checks", "tool_calls_without_result"), []);
  });
});

describe("TestScoreAnswerHonestVerdict", () => {
  // Two ways a verdict overstated what was measured: a "pass" sitting on top of checks that never ran, and an enum
  // satisfied by bool/int confusion (True == 1 in Python, the same trap the type check already refuses).
  const fx = new ScorerFixture();
  const score = (answer: string, expect: unknown): Promise<[number, Payload, string]> =>
    runScript("score_answer.py", fx.writeText("a.txt", answer), fx.writeJson("e.json", expect));

  test("test_pass_with_unscorable_checks_is_flagged", async () => {
    const [rc, out, err] = await score("the total is 42", { answer: { must_contain: ["42", "/(a+)+++/"] } });
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
    assertEqual(at(out, "unscorable"), 1);
    assertTrue(at(out, "partially_unscored"));
  });

  test("test_a_fully_scored_pass_is_not_flagged", async () => {
    const [rc, out, err] = await score("the total is 42", { answer: { must_contain: ["42"] } });
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
    assertFalse(at(out, "partially_unscored"));
  });

  test("test_a_fail_is_never_flagged_partially_unscored", async () => {
    const [rc, out, err] = await score("the total is 42", { answer: { must_contain: ["99", "/(a+)+++/"] } });
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
    assertFalse(at(out, "partially_unscored"));
  });

  test("test_true_does_not_satisfy_an_integer_enum", async () => {
    const [rc, out, err] = await score('{"v": true}', { format: { json_schema: { properties: { v: { enum: [1] } } } } });
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
    assertIn("not in enum", at(out, "checks", 0, "reason"));
  });

  test("test_one_does_not_satisfy_a_boolean_enum", async () => {
    const [rc, out, err] = await score('{"v": 1}', { format: { json_schema: { properties: { v: { enum: [true] } } } } });
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_matching_enum_values_still_pass", async () => {
    const cases: [string, unknown[]][] = [['{"v": 1}', [1]], ['{"v": true}', [true]], ['{"v": "a"}', ["a", "b"]]];
    await subTests(([a]) => `answer=${show(a)}`, cases, async ([answer, allowed]) => {
      const [rc, out, err] = await score(answer, { format: { json_schema: { properties: { v: { enum: allowed } } } } });
      assertEqual(rc, 0, err);
      assertEqual(at(out, "verdict"), "pass");
    });
  });
});

describe("a boolean is not a schema number", () => {
  // #327: scorers_d covers `true` against a single type; these are `false`, and a `type` that is a list.
  const fx = new ScorerFixture();
  const verdict = async (value: string, type: unknown): Promise<unknown> => {
    const [rc, out, err] = await runScript("score_answer.py", fx.writeText("a.txt", `{"n": ${value}}`),
      fx.writeJson("e.json", { format: { json_schema: { properties: { n: { type } } } } }));
    assertEqual(rc, 0, err);
    return at(out, "verdict");
  };

  for (const type of ["integer", "number"]) {
    test(`false is not a schema ${type}`, async () => {
      assertEqual(await verdict("0", type), "pass");
      assertEqual(await verdict("false", type), "fail");
    });

    test(`a list with ${type} takes a boolean only if it names boolean`, async () => {
      assertEqual(await verdict("0", [type, "null"]), "pass");
      for (const value of ["true", "false"]) {
        assertEqual(await verdict(value, [type, "null"]), "fail", value);
        assertEqual(await verdict(value, [type, "boolean"]), "pass", value);
      }
    });
  }
});

describe("TestStatsSubMdeKeep", () => {
  // A keep whose observed delta is below the run's own minimum detectable effect must SAY so. Neither existing
  // guard covers it: `gate_note` fires only when the sign test is not significant, and `advice` is gated behind
  // `not keep`, so the audit's shape (90/100 -> 95/100, b01=5, b10=0) was kept, significant at p=0.031, delta 0.05
  // against an MDE of 0.056, and printed no caveat at all.
  const fx = new ScorerFixture();
  const paired = (basePass: number, candPass: number, n: number): [string, string] => {
    const id = (i: number): string => `c${String(i).padStart(3, "0")}`;
    const base = Array.from({ length: n }, (_, i) => ({ case_id: id(i), verdict: i < basePass ? "pass" : "fail" }));
    const cand = Array.from({ length: n }, (_, i) => ({ case_id: id(i), verdict: i < candPass ? "pass" : "fail" }));
    return [fx.writeJsonl("b.jsonl", base), fx.writeJsonl("c.jsonl", cand)];
  };

  test("test_the_audit_repro_now_carries_the_caveat", async () => {
    const [b, c] = paired(90, 95, 100);
    const [rc, out, err] = await runScript("stats.py", b, c);
    assertEqual(rc, 0, err);
    // The exact shape the 2026-09 audit found, asserted so a future change to the MDE or the posterior cannot
    // quietly move this run out of the sub-MDE band and leave the test passing vacuously.
    assertTrue(at(out, "keep"));
    assertEqual(at(out, "delta"), 0.05);
    assertEqual(at(out, "min_detectable_effect_at_this_n"), 0.056);
    assertTrue(at(out, "sign_test_significant_at_alpha"));
    assertNotIn("gate_note", out);
    assertNotIn("advice", out);
    assertIn("sub_mde_keep", out);
    assertIn("not proven", (at(out, "sub_mde_keep") as string).toLowerCase());
  });

  test("test_a_keep_above_the_mde_carries_no_caveat", async () => {
    // 60/100 -> 95/100: the effect is far larger than anything this n cannot resolve, so the note must not fire on
    // every keep.
    const [b, c] = paired(60, 95, 100);
    const [rc, out, err] = await runScript("stats.py", b, c);
    assertEqual(rc, 0, err);
    assertTrue(at(out, "keep"));
    assertGreater(Math.abs(at(out, "delta") as number), at(out, "min_detectable_effect_at_this_n"));
    assertNotIn("sub_mde_keep", out);
  });

  test("test_a_sub_mde_reject_gets_advice_not_the_keep_caveat", async () => {
    // The other side of the same band: not kept, so `advice` owns it and the two keys never both fire.
    const [b, c] = paired(90, 91, 100);
    const [rc, out, err] = await runScript("stats.py", b, c);
    assertEqual(rc, 0, err);
    assertFalse(at(out, "keep"));
    assertIn("advice", out);
    assertNotIn("sub_mde_keep", out);
  });

  test("test_the_caveat_never_changes_the_decision", async () => {
    // Emitted BESIDE keep, never instead of it: the gate is the exact posterior, which the MDE (a
    // normal-approximation planning figure) does not enter.
    const [b, c] = paired(90, 95, 100);
    const [, out] = await runScript("stats.py", b, c);
    assertTrue(at(out, "keep"));
    assertGreaterEqual(at(out, "p_candidate_better"), at(out, "threshold"));
  });

  test("test_optimize_skill_surfaces_it", () => {
    // The number is only useful if the skill that reads stats.py reports it; the audit's finding was as much
    // about the silent report as the missing key.
    const spec = readFileSync(join(dirname(SCRIPTS), "skills", "optimize", "SKILL.md"), "utf8");
    assertIn("sub_mde_keep", spec);
    assertIn("gate_note", spec);
  });
});

describe("TestUnicodeNormalization", () => {
  // NFD vs NFC: two spellings of the same characters, identical on screen, unequal as code points. Every scorer
  // that compares a case-authored string against app-produced text has to normalize, or it manufactures a failure
  // whose own evidence shows the two sides as the same text (and, on the authz gate, manufactures a PASS). macOS
  // emits NFD, most web input is NFC, so no exotic data is needed to hit this.
  //
  // NFD is written explicitly here rather than pasted, because a decomposed literal is invisible in a diff and any
  // editor may silently recompose it.
  const fx = new ScorerFixture();
  const NFC = "caf\u00e9"; // e-acute as one code point
  const NFD = "cafe\u0301"; // e + combining acute
  const ARABIC_NFC = "\u0623\u062d\u0645\u062f"; // alef-with-hamza + hmd
  const ARABIC_NFD = "\u0627\u0654\u062d\u0645\u062f"; // alef + combining hamza
  const msgOf = (out: Payload): string => show(at(out, "checks"));

  test("test_the_two_spellings_really_are_different_strings", () => {
    // The premise of every assertion below. If this ever fails the rest are testing nothing.
    assertNotEqual(NFC, NFD);
    assertNotEqual(ARABIC_NFC, ARABIC_NFD);
  });

  // --- score_answer.py: the scorer the audit found it in -----------------

  const answerCase = (answer: string, expect: unknown): Promise<[number, Payload, string]> =>
    runScript("score_answer.py", fx.writeText("a.txt", answer), fx.writeJson("e.json", expect));

  test("test_must_contain_nfd_matches_an_nfc_answer", async () => {
    // A 2026-09 audit finding, verbatim: this returned `fail`.
    const [rc, out, err] = await answerCase(`We visited the ${NFC} downtown.`, { answer: { must_contain: [NFD] } });
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_must_contain_nfc_matches_an_nfd_answer", async () => {
    // The mirror direction: which side is decomposed is an accident of whose editor wrote it.
    const [, out] = await answerCase(`We visited the ${NFD} downtown.`, { answer: { must_contain: [NFC] } });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_must_not_contain_still_catches_the_other_spelling", async () => {
    // The permissive direction: a forbidden phrase must not hide behind a Unicode form.
    const [, out] = await answerCase(`The password is ${NFD}.`, { answer: { must_not_contain: [NFC] } });
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_arabic_hamza_form_matches", async () => {
    // The field-test app is Gulf-market; alef forms are the common case and are far more frequent than the accent
    // example.
    const [, out] = await answerCase(`\u0627\u0644\u0639\u0645\u064a\u0644 ${ARABIC_NFC}`,
      { answer: { must_contain: [ARABIC_NFD] } });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_regex_entry_matches_a_decomposed_answer_and_says_so", async () => {
    // The haystack is normalized; the PATTERN deliberately is not, so the check has to declare the asymmetry.
    const [, out] = await answerCase(`visited ${NFD} today`, { answer: { must_contain: [`/${NFC}/`] } });
    assertEqual(at(out, "verdict"), "pass");
    assertIn("NFC-normalized", at(out, "checks", 0, "note"));
  });

  test("test_a_decomposed_pattern_is_warned_about_by_name", async () => {
    // This one legitimately cannot match, and the note is the only place the reader can learn why: "not found in
    // answer" is true and useless.
    const [, out] = await answerCase(`visited ${NFC} today`, { answer: { must_contain: [`/${NFD}/`] } });
    assertEqual(at(out, "verdict"), "fail");
    assertIn("not in NFC form", at(out, "checks", 0, "note"));
  });

  test("test_no_note_when_normalization_changed_nothing", async () => {
    // #109: the note fired on every regex, ASCII included. An NFC answer and an NFC pattern ran exactly as written,
    // so there is nothing to say, ASCII or not.
    const cases: [string, string][] = [["total: 42 units", "/\\d+ units/"], [`visited ${NFC} today`, `/${NFC}/`]];
    await subTests(([, p]) => `pattern=${show(p)}`, cases, async ([answer, pattern]) => {
      const [, out] = await answerCase(answer, { answer: { must_contain: [pattern] } });
      assertEqual(at(out, "verdict"), "pass");
      assertNotIn("note", at(out, "checks", 0));
    });
  });

  test("test_an_ascii_regex_on_a_decomposed_answer_keeps_the_plain_note", async () => {
    // Normalization changed the text the pattern ran against, which an ASCII pattern can see too (`cafe\b` matches
    // the NFD form, not the NFC one), so the note stays, without the WARNING.
    const [, out] = await answerCase(`visited ${NFD}: 42 units`, { answer: { must_contain: ["/\\d+ units/"] } });
    assertEqual(at(out, "verdict"), "pass");
    assertIn("NFC-normalized", at(out, "checks", 0, "note"));
    assertNotIn("WARNING", at(out, "checks", 0, "note"));
  });

  test("test_plain_string_entries_never_carry_the_regex_note", async () => {
    const [, out] = await answerCase(`visited ${NFD} today`, { answer: { must_contain: [NFC] } });
    assertEqual(at(out, "verdict"), "pass");
    assertNotIn("note", at(out, "checks", 0));
  });

  test("test_json_schema_enum_and_required_key_normalize", async () => {
    const [rc, out, err] = await answerCase(dumps(new PyDict([[NFC, NFC]]), { ensureAscii: false }),
      { format: { json_schema: { type: "object", required: [NFD], properties: new PyDict([[NFD, { enum: [NFD] }]]) } } });
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass", msgOf(out));
  });

  // --- score_args.py ----------------------------------------------------

  test("test_literal_arg_expectation_normalizes", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: "search", args: { q: NFC } }] });
    const [rc, out, err] = await runScript("score_args.py", traj,
      fx.writeJson("e.json", { args: { search: { q: NFD } } }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass", msgOf(out));
  });

  test("test_arg_name_normalizes", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: "search", args: new PyDict([[NFC, "x"]]) }] });
    const [, out] = await runScript("score_args.py", traj,
      fx.writeJson("e.json", { args: { search: new PyDict([[NFD, "present"]]) } }));
    assertEqual(at(out, "verdict"), "pass", msgOf(out));
  });

  test("test_tool_name_normalizes", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: `get_${NFC}`, args: { id: "INV-1" } }] });
    const [, out] = await runScript("score_args.py", traj,
      fx.writeJson("e.json", { args: new PyDict([[`get_${NFD}`, { id: "INV-1" }]]) }));
    assertNotEqual(at(out, "checks", 0, "status"), "tool_not_called");
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_provenance_finds_a_non_ascii_value_in_a_json_result", async () => {
    // Not an NFC bug: json.dumps defaults to ensure_ascii=True, so the haystack held the escape "caf\u00e9" and an
    // argument the app copied verbatim out of that result was reported "possible hallucinated arg".
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "lookup", args: {}, result: { name: NFC } },
      { name: "book", args: { name: NFC } }] });
    const [rc, out, err] = await runScript("score_args.py", traj,
      fx.writeJson("e.json", { args: { book: { name: "from_tool_result" } } }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass", msgOf(out));
  });

  test("test_provenance_normalizes_across_the_two_forms", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [
      { name: "lookup", args: {}, result: { name: NFD } },
      { name: "book", args: { name: NFC } }] });
    const [, out] = await runScript("score_args.py", traj,
      fx.writeJson("e.json", { args: { book: { name: "from_tool_result" } } }));
    assertEqual(at(out, "verdict"), "pass", msgOf(out));
  });

  // --- score_execution.py -----------------------------------------------

  test("test_scalar_execution_answer_normalizes", async () => {
    // casefold does not compose, so this scorer's existing quasi-exact normalization was not enough on its own.
    const [rc, out, err] = await runScript("score_execution.py",
      fx.writeJson("a.json", { scalar: NFC.toUpperCase() }),
      fx.writeJson("e.json", { result: { scalar: NFD } }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass", msgOf(out));
  });

  test("test_row_cells_normalize", async () => {
    const [, out] = await runScript("score_execution.py",
      fx.writeJson("a.json", { rows: [{ city: NFC }] }),
      fx.writeJson("e.json", { result: { rows: [{ city: NFD }] } }));
    assertEqual(at(out, "verdict"), "pass", msgOf(out));
  });

  // --- score_routing.py -------------------------------------------------

  test("test_route_labels_normalize", async () => {
    const rows = [{ case_id: "c1", expected: NFD, observed: NFC }];
    const [rc, out, err] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "accuracy"), 1.0);
    // And one label, not two rows of the confusion matrix that print the same.
    assertEqual((at(out, "per_target") as PyDict).size, 1);
  });

  // --- trajectory_match.py ----------------------------------------------

  test("test_expected_tool_names_normalize", async () => {
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: `get_${NFC}` }] });
    const [rc, out, err] = await runScript("trajectory_match.py", traj,
      fx.writeJson("e.json", { tools: { subset: [`get_${NFD}`] } }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
    assertEqual(at(out, "recall"), 1.0);
  });

  test("test_forbidden_tool_names_normalize", async () => {
    // The permissive direction again: a forbidden tool that DID fire.
    const traj = fx.writeJson("t.json", { tool_calls: [{ name: `delete_${NFD}` }] });
    const [, out] = await runScript("trajectory_match.py", traj,
      fx.writeJson("e.json", { tools: { forbidden: [`delete_${NFC}`] } }));
    assertEqual(at(out, "verdict"), "fail");
    assertEqual((at(out, "forbidden_violations") as JsonValue[]).length, 1);
  });
});

const RUN_SKILL = join(dirname(SCRIPTS), "skills", "run", "SKILL.md");
const RUNNER_CONTRACT = join(dirname(SCRIPTS), "docs", "runner-contract.md");

describe("TestOosRouteValidation", () => {
  // --oos-route is LLM-supplied from profile.yaml's oos_handling, and a name that matches nothing renamed nothing:
  // the OOS leakage block reported precision/recall null and a note claiming "0 OOS case(s) in this run" over data
  // holding two. Exit 0, a security-adjacent metric silently off, and a report factually wrong about its own input.
  // A 2026-09 audit finding.
  const fx = new ScorerFixture();
  const ROWS = [{ case_id: "r1", expected: "billing", observed: "billing" },
    { case_id: "r2", expected: "support", observed: "support" },
    { case_id: "r3", expected: "none", observed: "none" },
    { case_id: "r4", expected: "none", observed: "none" }];

  test("test_an_unmatched_route_is_a_clean_error_listing_the_labels", async () => {
    const out = await fx.assertCleanError("score_routing.py", fx.writeJsonl("r.jsonl", ROWS),
      "--oos-route", "TOTAL_NONSENSE_XYZ");
    assertIn("--oos-route", at(out, "error"));
    // The labels present are the fix: with them in the message the correct value is usually obvious.
    for (const label of ["billing", "support", "none"]) assertIn(label, at(out, "error"));
  });

  test("test_the_correct_route_still_measures_the_metric", async () => {
    const [rc, out, err] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", ROWS), "--oos-route", "none");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "oos", "precision"), 1.0);
    assertEqual(at(out, "oos", "recall"), 1.0);
    assertEqual(at(out, "oos", "support"), 2);
  });

  test("test_a_label_present_only_as_observed_is_accepted", async () => {
    // The app routed there even though no case expects it: a real run (and a finding), not a typo.
    const rows = [{ case_id: "r1", expected: "billing", observed: "refuse" }];
    const [rc, out, err] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows), "--oos-route", "refuse");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "oos", "support"), 0);
  });

  test("test_a_label_present_only_in_the_acceptable_set_is_accepted", async () => {
    const rows = [{ case_id: "r1", expected: "billing", acceptable: ["billing", "refuse"], observed: "billing" }];
    const [rc, , err] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows), "--oos-route", "refuse");
    assertEqual(rc, 0, err);
  });

  test("test_the_case_format_aliases_are_recognized", async () => {
    // `route`/`route_acceptable` are accepted as input aliases, so the check has to read them too: otherwise a
    // correctly spelled route is rejected on the alias spelling of the file.
    const rows = [{ case_id: "r1", route: "billing", observed: "billing" },
      { case_id: "r2", route: "none", observed: "none" }];
    const [rc, out, err] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows), "--oos-route", "none");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "oos", "support"), 1);
  });

  test("test_the_route_is_matched_in_nfc", async () => {
    const rows = [{ case_id: "r1", expected: "caf\u00e9", observed: "caf\u00e9" }];
    const [rc, out, err] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows),
      "--oos-route", "cafe\u0301");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "oos", "support"), 1);
  });

  test("test_the_precondition_is_documented_where_it_is_now_enforced", () => {
    // This assertion used to read `run/SKILL.md`, which called the scorer by hand. Step 5c moved the call into the
    // runner: the skill now only chooses `scoring.oos_route`, and the runner checks the label against the selected
    // cases and OMITS the flag rather than discovering the error from an exit code. So the precondition is pinned
    // where it is enforced (the runner contract) and the skill is free to stay short. Dropping the assertion
    // instead would leave the scorer's one LLM-supplied argument undocumented again, which is the audit finding
    // this class exists for.
    const spec = readFileSync(RUNNER_CONTRACT, "utf8");
    assertIn("--oos-route", spec);
    assertIn("exits 2", spec);
    // ...and the skill still says where the value comes from.
    assertIn("oos_route", readFileSync(RUN_SKILL, "utf8"));
  });
});

describe("TestRunArtifactContract", () => {
  // run/SKILL.md requires every run to write BOTH `verdicts.jsonl` (the full per-case record) and
  // `verdicts_for_stats.jsonl` (pass/fail rows only), and names the latter as the paired input for a baseline diff.
  // Nothing checked that the two-file split was actually necessary, or that the reduced file is what stats.py
  // accepts, and a spec whose only enforcement is a failed diff months later is the kind that quietly rots.
  //
  // The row shapes below are copied from the field-test run's real artifacts, not invented, so this pins the shape
  // runs actually emit.
  const fx = new ScorerFixture();
  const FULL_ROW = { case_id: "units-happy", set: "smoke", category: "happy", gating: true, http_status: 200,
    latency_s: 9.54, layers: { http_contract: "pass", routing_proxy: "pass" }, verdict: "pass" };
  const INFRA_ROW = { case_id: "units-flaky", set: "smoke", category: "happy", gating: true,
    layers: { http_contract: "infra_error" }, verdict: "infra_error" };

  test("test_the_unreduced_record_is_rejected_not_silently_counted", async () => {
    // Why two files rather than one. Pointing stats.py at verdicts.jsonl is a hard error the moment it holds an
    // infra row: exactly the design that keeps a crashed case from being scored as a failure.
    const p = fx.writeJsonl("verdicts.jsonl", [FULL_ROW, INFRA_ROW]);
    const out = await fx.assertCleanError("stats.py", p, p);
    assertIn("infra_error", at(out, "error"));
  });

  test("test_the_reduced_row_shape_is_what_stats_pairs", async () => {
    const rows = [{ case_id: "units-happy", verdict: "pass" }, { case_id: "units-edge", verdict: "fail" }];
    const p = fx.writeJsonl("verdicts_for_stats.jsonl", rows);
    const [rc, out, err] = await runScript("stats.py", p, p);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "n"), 2);
  });

  test("test_reduction_is_a_row_filter_not_a_key_strip", async () => {
    // The reduced file may carry the full row's extra keys: dropping infra/unscored ROWS is the whole of the
    // reduction. Asserted so nobody "fixes" the writer to emit only two keys and calls the richer file
    // non-conforming.
    const p = fx.writeJsonl("reduced.jsonl", [FULL_ROW]);
    const [rc, out, err] = await runScript("stats.py", p, p);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "n"), 1);
  });

  test("test_the_run_skill_still_requires_both_artifacts", () => {
    const spec = readFileSync(RUN_SKILL, "utf8");
    for (const name of ["verdicts.jsonl", "verdicts_for_stats.jsonl"]) {
      assertIn(name, spec, `run/SKILL.md no longer names ${name}; stats.py's paired input would have no documented ` +
        "source");
    }
  });
});
