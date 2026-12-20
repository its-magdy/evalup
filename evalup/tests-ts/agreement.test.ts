// tests/test_agreement.py, ported (stage 6): scripts/score_agreement.ts and the judged gate it feeds.
//
// The scorer is exercised as a real subprocess, because argv + stdout JSON + exit code is its actual contract with
// the calling skill. The gate is the point. Before this scorer, `judge.status: calibrated` was a word an LLM wrote
// into profile.yaml -- `profile-schema.md` said the flag was DERIVED and nothing derived it. So TestJudgedGate is not
// an add-on: it asserts that the flag alone no longer opens the judged layer, which is the half of the fix that
// lives in run_cases.ts (in-process, since stage 3).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { HARNESS_VERSION } from "../scripts/_common.ts";
import { type JsonValue, PyDict, dumps, keys, loads, pySorted } from "../scripts/_pyjson.ts";
import { readText } from "../scripts/_pystr.ts";
import * as run_cases from "../scripts/run_cases.ts";
import {
  assertEqual, assertFalse, assertGreater, assertIn, assertIsInstance, assertIsNone, assertLess, assertNotIn,
  assertTrue, assertAlmostEqual, subTests, withSubTests,
} from "./support/assert.ts";
import { cli, run, useCleanups } from "./support/proc.ts";
import { pd } from "./support/runner.ts";
import { SCRIPTS, at, jd } from "./twins.ts";

describe("TestJudgedGate", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-judged-gate-"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const NOT_GIVEN = Symbol("not given");

  const runner = (sidecar: PyDict | null = null, ledgerName = "judge/calibration.json", rubric = "billing_answer-v2",
    declared: string | null | typeof NOT_GIVEN = NOT_GIVEN): run_cases.Runner => {
    if (sidecar !== null) {
      const path = join(tmp, ledgerName);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, dumps(sidecar));
    }
    const paths = new PyDict<JsonValue>([
      ["scripts_dir", SCRIPTS], ["state_dir", tmp], ["holdout_ledger", "datasets/holdout-looks.jsonl"],
    ]);
    if (declared !== NOT_GIVEN) {
      if (declared !== null) paths.set("judge_calibration", declared);
    } else {
      paths.set("judge_calibration", ledgerName);
    }
    const plan = jd('{"plan_version": 1, "run_id": "r", "mode": "regression", "k": 1, "gate": "soft", ' +
      '"selecting_split": "regression", "paths": null, "cases": [{"id": "c1", "expect": {"answer": {"rubric": ""}}}], ' +
      '"execution": {}, "adapter": {}, "capability_matrix": {}, ' +
      '"manifest_extra": {"judge": {"model": null, "status": "calibrated"}}}');
    plan.set("paths", paths);
    (((((plan.get("cases") as JsonValue[])[0] as PyDict).get("expect") as PyDict).get("answer")) as PyDict)
      .set("rubric", rubric);
    return new run_cases.Runner(plan, join(tmp, "out"));
  };

  const goodSidecar = (overrides: Record<string, JsonValue> = {}): PyDict => {
    const sidecar = new PyDict<JsonValue>([
      ["schema", run_cases.JUDGE_CALIBRATION_SCHEMA], ["status", "calibrated"], ["rubrics_measured", ["billing_answer"]],
    ]);
    for (const [k, v] of Object.entries(overrides)) sidecar.set(k, v);
    return sidecar;
  };

  test("test_a_hand_set_flag_no_longer_opens_the_gate", () => {
    const reason = runner(null, undefined, undefined, null).unjudgedReason() as string;
    expect(reason).toContain("judge calibration not recorded");
    expect(reason).toContain("evalup score-agreement");
  });

  test("test_a_backed_flag_defers_to_the_skill", () => {
    expect(runner(goodSidecar()).unjudgedReason()).toBe("deferred to skill");
  });

  test("test_a_missing_sidecar_file_is_a_reason_not_an_exception", () => {
    expect(runner().unjudgedReason() as string).toContain("unreadable");
  });

  test("test_a_sidecar_that_says_uncalibrated_keeps_the_gate_shut", () => {
    expect(runner(goodSidecar({ status: "uncalibrated" })).unjudgedReason() as string)
      .toContain("judge not calibrated per");
  });

  test("test_a_v1_sidecar_still_serves_the_runner", () => {
    expect(runner(goodSidecar({ schema: "evalup/judge-calibration/1" })).unjudgedReason()).toBe("deferred to skill");
  });

  test("test_a_foreign_schema_is_refused", () => {
    expect(runner(goodSidecar({ schema: "something/else" })).unjudgedReason() as string).toContain("schema");
  });

  test("test_a_rubric_this_run_uses_but_nobody_measured_is_refused", () => {
    const reason = runner(goodSidecar(), undefined, "refund_policy-v1").unjudgedReason() as string;
    expect(reason).toContain("measured no rubric");
    expect(reason).toContain("refund_policy-v1");
  });

  test("test_the_version_pin_does_not_break_the_match", () => {
    for (const measured of [["billing_answer"], ["billing_answer-v2"]]) {
      expect(runner(goodSidecar({ rubrics_measured: measured })).unjudgedReason()).toBe("deferred to skill");
    }
  });

  test("test_smoke_mode_still_short_circuits_before_any_of_this", () => {
    const r = runner(goodSidecar());
    r.plan.set("mode", "smoke");
    r.judgeGate = null;
    expect(r.unjudgedReason()).toBe("mode: smoke");
  });

  test("test_an_uncalibrated_profile_is_unchanged", () => {
    const r = runner(goodSidecar());
    ((r.plan.get("manifest_extra") as PyDict).get("judge") as PyDict).set("status", "uncalibrated");
    expect(r.unjudgedReason()).toBe("judge not calibrated");
  });

  test("test_the_gate_is_computed_once_per_run", () => {
    const r = runner(goodSidecar());
    expect(r.unjudgedReason()).toBe("deferred to skill");
    unlinkSync(join(tmp, "judge", "calibration.json"));
    expect(r.unjudgedReason()).toBe("deferred to skill");
  });
});

const SCORER = join(SCRIPTS, "score_agreement.ts");

type Row = PyDict<unknown>;
type Out = PyDict;

/** run_scorer(*argv): (returncode, the stdout JSON or null, stderr). */
async function runScorer(...argv: (string | number)[]): Promise<[number, Out, string]> {
  const proc = await run([...cli(SCORER), ...argv.map(String)]);
  let payload: JsonValue | null;
  try {
    payload = loads(proc.stdout);
  } catch {
    payload = null;
  }
  return [proc.code, payload as Out, proc.stderr];
}

/** A pass that clears every floor, built deterministically, not sampled. */
function calibratedRows({ rubric = "billing_answer", nFail = 60, nPass = 60, misses = 2, falseAlarms = 3 }:
  { rubric?: string; nFail?: number; nPass?: number; misses?: number; falseAlarms?: number } = {}): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < nFail; i++) {
    rows.push(pd({ case_id: `${rubric}-f${i}`, rubric_id: rubric, node_id: "correct_amount", label: "fail",
      judge_label: i < misses ? "pass" : "fail" }));
  }
  for (let i = 0; i < nPass; i++) {
    rows.push(pd({ case_id: `${rubric}-p${i}`, rubric_id: rubric, node_id: "correct_amount", label: "pass",
      judge_label: i < falseAlarms ? "fail" : "pass" }));
  }
  return rows;
}

/** `[{...} for i in range(n)]`. */
function rowsOf(n: number, f: (i: number) => Record<string, unknown>): Row[] {
  return Array.from({ length: n }, (_, i) => pd(f(i)));
}

/** ScorerCase: a temp directory per test; `write` the rows as JSON lines, `score` runs the scorer on them. */
function scorerFixture(): { readonly tmp: string; write(rows: Row[], name?: string): string;
  score(rows: Row[], ...argv: (string | number)[]): Promise<[number, Out, string]> } {
  const cleanups = useCleanups();
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-agreement-"));
    const dir = tmp;
    cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
  });
  const fx = {
    get tmp() {
      return tmp;
    },
    write(rows: Row[], name = "annotations.jsonl"): string {
      const path = join(tmp, name);
      writeFileSync(path, rows.map((r) => dumps(r) + "\n").join(""));
      return path;
    },
    score(rows: Row[], ...argv: (string | number)[]): Promise<[number, Out, string]> {
      return runScorer(fx.write(rows), ...argv);
    },
  };
  return fx;
}

const strs = (x: unknown): string[] => x as string[];

describe("TestStatistics", () => {
  const fx = scorerFixture();

  test("test_a_clean_pass_is_calibrated_and_reports_no_accuracy", async () => {
    const [rc, out] = await fx.score(calibratedRows());
    assertEqual(rc, 0);
    assertEqual(at(out, "status"), "calibrated");
    const block = at(out, "rubrics", "billing_answer");
    assertEqual(at(block, "matrix"), { tp: 58, fn: 2, fp: 3, tn: 57 });
    assertEqual(at(block, "tpr"), 0.9667);
    assertEqual(at(block, "tnr"), 0.95);
    assertTrue(at(block, "calibrated"));
    assertEqual(at(block, "blocking"), []);
    // Raw accuracy is the trap the whole calibration doc is about; it must not appear as a number anywhere, only as
    // the prose saying why.
    assertIsInstance(at(out, "accuracy"), "str");
    assertEqual(at(out, "positive_class"), "fail");
  });

  // THE regression test for this scorer. Get the positive class backwards and an always-pass judge reads as
  // near-perfect -- exactly the 90%-pass-app trap rubric-format.md names.
  test("test_positive_is_fail_so_an_always_pass_judge_scores_tpr_zero", async () => {
    const rows = [
      ...rowsOf(12, (i) => ({ case_id: `f${i}`, label: "fail", judge_label: "pass" })),
      ...rowsOf(108, (i) => ({ case_id: `p${i}`, label: "pass", judge_label: "pass" })),
    ];
    const [rc, out] = await fx.score(rows);
    assertEqual(rc, 0);
    const block = at(out, "rubrics", "__unspecified__");
    assertEqual(at(block, "tpr"), 0.0);
    assertEqual(at(block, "tnr"), 1.0);
    assertEqual(at(out, "status"), "uncalibrated");
    assertTrue(strs(at(block, "blocking")).some((r) => r.includes("tpr 0.0")));
  });

  // 58/60 and 9/10 against R's binom.test, to 4dp.
  test("test_clopper_pearson_matches_the_textbook_exact_interval", async () => {
    let [, out] = await fx.score(calibratedRows());
    const block = at(out, "rubrics", "billing_answer");
    assertEqual(at(block, "tpr_ci_exact"), [0.8847, 0.9959]);
    const rows = [
      ...rowsOf(10, (i) => ({ case_id: `f${i}`, label: "fail", judge_label: i ? "fail" : "pass" })),
      ...rowsOf(10, (i) => ({ case_id: `p${i}`, label: "pass", judge_label: "pass" })),
    ];
    [, out] = await fx.score(rows);
    assertEqual(at(out, "rubrics", "__unspecified__", "tpr_ci_exact"), [0.555, 0.9975]);
  });

  test("test_a_perfect_column_gets_a_one_sided_interval_not_a_point", async () => {
    const rows = [
      ...rowsOf(20, (i) => ({ case_id: `f${i}`, label: "fail", judge_label: "fail" })),
      ...rowsOf(20, (i) => ({ case_id: `p${i}`, label: "pass", judge_label: "pass" })),
    ];
    const [, out] = await fx.score(rows);
    const block = at(out, "rubrics", "__unspecified__");
    assertEqual(at(block, "tpr"), 1.0);
    assertEqual(at(block, "tpr_ci_exact", 1), 1.0);
    assertLess(at(block, "tpr_ci_exact", 0), 1.0);
  });

  test("test_kappa_and_the_exact_chance_agreement_p", async () => {
    const rows = [
      ...rowsOf(10, (i) => ({ case_id: `f${i}`, label: "fail", judge_label: i < 8 ? "fail" : "pass" })),
      ...rowsOf(10, (i) => ({ case_id: `p${i}`, label: "pass", judge_label: i < 1 ? "fail" : "pass" })),
    ];
    const [, out] = await fx.score(rows);
    const block = at(out, "rubrics", "__unspecified__");
    assertEqual(at(block, "matrix"), { tp: 8, fn: 2, fp: 1, tn: 9 });
    assertEqual(at(block, "kappa"), 0.7);
    // Hypergeometric right tail: (C(10,8)C(10,1) + C(10,9)C(10,0))/C(20,9).
    assertAlmostEqual(at(block, "chance_agreement_p_exact"), 460 / 167960, { places: 7 });
  });

  // round(p, 6) printed 0.0 for a strongly-agreeing table -- an exact test reporting a literal zero probability.
  test("test_the_chance_agreement_p_keeps_significant_figures", async () => {
    const [, out] = await fx.score(calibratedRows());
    const p = at(out, "rubrics", "billing_answer", "chance_agreement_p_exact");
    assertGreater(p, 0.0);
    assertLess(p, 1e-20);
  });

  // Both raters put everything in one class: (po-pe)/(1-pe) is 0/0. Reporting 0.0 would call perfect agreement
  // chance-level; reporting 1.0 would open the gate on a rubric that never saw the other class.
  test("test_kappa_is_undefined_not_zero_on_a_degenerate_table", async () => {
    const rows = rowsOf(120, (i) => ({ case_id: `p${i}`, label: "pass", judge_label: "pass" }));
    const [, out] = await fx.score(rows);
    const block = at(out, "rubrics", "__unspecified__");
    assertIsNone(at(block, "kappa"));
    assertIsNone(at(block, "tpr"));
    assertFalse(at(block, "calibrated"));
    assertTrue(strs(at(block, "notes")).some((n) => n.includes("undefined")));
  });
});

describe("TestFloors", () => {
  const fx = scorerFixture();

  test("test_a_thin_sample_is_blocked_by_min_labeled", async () => {
    const [, out] = await fx.score(calibratedRows({ nFail: 15, nPass: 15, misses: 0, falseAlarms: 0 }));
    assertEqual(at(out, "status"), "uncalibrated");
    const blocking = strs(at(out, "rubrics", "billing_answer", "blocking"));
    assertTrue(blocking.some((b) => b.includes("labelled pairs 30 < 100")));
    assertTrue(blocking.some((b) => b.includes("~100-200")));
  });

  // min-per-class floors the DENOMINATOR: 100+ pairs is not enough if almost all of them are one class, which is the
  // default shape of agent traffic and the reason the docs say to oversample the failing class.
  test("test_a_perfect_tpr_over_nine_cases_is_still_blocked", async () => {
    const rows = calibratedRows({ nFail: 9, nPass: 111, misses: 0, falseAlarms: 0 });
    const [, out] = await fx.score(rows);
    const block = at(out, "rubrics", "billing_answer");
    assertEqual(at(block, "tpr"), 1.0);
    assertEqual(at(block, "labelled_pairs"), 120);
    assertFalse(at(block, "calibrated"));
    assertEqual(at(block, "blocking"),
      ["only 9 case(s) the human called FAIL, under 10 -- " +
        "TPR is the failure-catch rate and this is its " +
        "whole denominator"]);
  });

  // Not a hole being closed -- a limit being stated. The gate follows the number the docs set; the honest uncertainty
  // is reported beside it rather than smuggled into the decision as a stricter secret floor.
  test("test_nine_of_ten_does_clear_the_floor_and_the_exact_ci_says_so", async () => {
    const rows = calibratedRows({ nFail: 10, nPass: 110, misses: 1, falseAlarms: 0 });
    const [, out] = await fx.score(rows);
    const block = at(out, "rubrics", "billing_answer");
    assertEqual(at(block, "tpr"), 0.9);
    assertTrue(at(block, "calibrated"));
    assertEqual(at(block, "tpr_ci_exact", 0), 0.5550);
    assertTrue(strs(at(block, "notes")).some((n) => n.includes("lower bound is 0.555")));
  });

  test("test_floors_are_overridable_and_bounds_checked", async () => {
    const rows = calibratedRows({ nFail: 15, nPass: 15, misses: 0, falseAlarms: 0 });
    let [rc, out] = await fx.score(rows, "--min-labeled", 30);
    assertEqual(rc, 0);
    assertEqual(at(out, "status"), "calibrated");
    [rc, out] = await fx.score(rows, "--tpr-floor", 1.5);
    assertEqual(rc, 2);
    assertIn("--tpr-floor", at(out, "error"));
  });

  // #20: --tnr-floor, --kappa-floor and --min-per-class each block a table that clears the defaults, naming
  // themselves; --confidence widens the REPORTED interval and never changes the status.
  test("test_each_remaining_threshold_flag_moves_its_own_gate", async () => {
    const rows = calibratedRows(); // tnr 0.95, kappa 0.9167, 60 per class
    await withSubTests(async (subTest) => {
      for (const [flag, value, blocking] of [
        ["--tnr-floor", 0.96, ["tnr 0.95 < 0.96"]],
        ["--kappa-floor", 0.95, ["kappa 0.9167 < 0.95"]],
      ] as const) {
        await subTest(flag, async () => {
          const [rc, out] = await fx.score(rows, flag, value);
          assertEqual(rc, 0);
          assertEqual(at(out, "status"), "uncalibrated");
          assertEqual(at(out, "rubrics", "billing_answer", "blocking"), blocking);
        });
      }
      await subTest("--min-per-class", async () => {
        const [, out] = await fx.score(rows, "--min-per-class", 61);
        const blocking = strs(at(out, "rubrics", "billing_answer", "blocking"));
        assertEqual(at(out, "status"), "uncalibrated");
        assertTrue(blocking.every((b) => b.includes("under 61")));
        assertEqual(blocking.length, 2); // FAIL and PASS both short
      });
      await subTest("--confidence", async () => {
        let [rc, out] = await fx.score(rows, "--confidence", 0.99);
        const block = at(out, "rubrics", "billing_answer");
        assertEqual(at(out, "status"), "calibrated");
        assertEqual(at(block, "tpr_ci_exact"), [0.8545, 0.9983]);
        [rc, out] = await fx.score(rows, "--confidence", 1);
        assertEqual(rc, 2);
        assertIn("--confidence", at(out, "error"));
      });
    });
  });

  test("test_the_exact_lower_bound_is_reported_when_it_undercuts_the_floor", async () => {
    const [, out] = await fx.score(calibratedRows());
    const notes = strs(at(out, "rubrics", "billing_answer", "notes"));
    assertTrue(notes.some((n) => n.includes("lower bound is 0.8847")));
    // Reported, never gating.
    assertTrue(at(out, "rubrics", "billing_answer", "calibrated"));
  });
});

describe("TestUnknownAndAggregation", () => {
  const fx = scorerFixture();

  test("test_unknown_judge_verdicts_are_excluded_and_flagged", async () => {
    const rows = [
      ...calibratedRows(),
      ...rowsOf(30, (i) => ({ case_id: `u${i}`, rubric_id: "billing_answer", label: "fail", judge_label: "unknown" })),
    ];
    const [, out] = await fx.score(rows);
    const block = at(out, "rubrics", "billing_answer");
    assertEqual(at(block, "judge_unknown"), 30);
    assertEqual(at(block, "labelled_pairs"), 120);
    assertEqual(at(block, "matrix", "fn"), 2); // unknown != fail
    assertTrue(strs(at(block, "notes")).some((n) => n.includes("'unknown'")));
  });

  // profile-schema.md's rule, asserted rather than restated.
  test("test_one_uncalibrated_rubric_holds_the_whole_harness", async () => {
    const rows = [
      ...calibratedRows({ rubric: "billing_answer" }),
      ...calibratedRows({ rubric: "refund_policy", nFail: 12, nPass: 12, misses: 0, falseAlarms: 0 }),
    ];
    const [, out] = await fx.score(rows);
    assertTrue(at(out, "rubrics", "billing_answer", "calibrated"));
    assertFalse(at(out, "rubrics", "refund_policy", "calibrated"));
    assertEqual(at(out, "status"), "uncalibrated");
    assertEqual(at(out, "rubrics_measured"), ["billing_answer", "refund_policy"]);
    assertTrue(strs(at(out, "unlock")).some((u) => u.startsWith("refund_policy:")));
  });
});

describe("TestInputContract", () => {
  const fx = scorerFixture();

  // The viewer writes the human side only, and cannot do better: no artifact in this harness holds a judge verdict.
  test("test_a_viewer_only_export_scores_nothing_and_says_why", async () => {
    const rows = rowsOf(20, (i) => ({ trace_id: `t${i}`, case_id: `c${i}`, label: "fail",
      category: "hallucinated-count", critique: "...", reviewer: "priya", ts: "2026-08-02T14:03:00Z" }));
    const [rc, out] = await fx.score(rows);
    assertEqual(rc, 2);
    assertIn("judge_label", at(out, "error"));
    assertIn("20 human-only annotation(s)", at(out, "error"));
  });

  test("test_open_coding_and_calibration_lines_coexist_in_one_file", async () => {
    const rows = [...calibratedRows(), ...rowsOf(7, (i) => ({ case_id: `open${i}`, label: "fail", critique: "..." }))];
    const [rc, out] = await fx.score(rows);
    assertEqual(rc, 0);
    assertEqual(at(out, "unpaired_annotations"), 7);
    assertEqual(at(out, "labelled_pairs"), 120);
  });

  test("test_a_re_review_appends_and_the_latest_line_wins", async () => {
    const rows = calibratedRows();
    // Same case, re-reviewed: the judge was right after all.
    rows.push(pd({ case_id: "billing_answer-f0", rubric_id: "billing_answer", node_id: "correct_amount",
      label: "pass", judge_label: "pass" }));
    const [, out] = await fx.score(rows);
    const block = at(out, "rubrics", "billing_answer");
    assertEqual(at(block, "labelled_pairs"), 120); // not 121
    assertEqual(at(block, "matrix"), { tp: 58, fn: 1, fp: 3, tn: 58 });
  });

  test("test_a_later_unpaired_re_annotation_drops_the_earlier_pairing", async () => {
    const rows = calibratedRows();
    rows.push(pd({ case_id: "billing_answer-f0", rubric_id: "billing_answer", node_id: "correct_amount",
      label: "fail", critique: "looked again" }));
    const [, out] = await fx.score(rows);
    assertEqual(at(out, "labelled_pairs"), 119);
    assertEqual(at(out, "unpaired_annotations"), 1);
  });

  // The judge runs ONE node per call, so node_id is part of identity.
  test("test_the_same_case_under_two_nodes_is_two_pairs", async () => {
    const rows = [
      pd({ case_id: "c1", rubric_id: "r", node_id: "a", label: "fail", judge_label: "fail" }),
      pd({ case_id: "c1", rubric_id: "r", node_id: "b", label: "pass", judge_label: "pass" }),
    ];
    const [, out] = await fx.score(rows);
    assertEqual(at(out, "labelled_pairs"), 2);
  });

  // Step 3 found NFC missing in six scorers; a seventh would split one rubric into two groups over an invisible
  // difference.
  test("test_labels_are_compared_in_nfc", async () => {
    const rows = [
      ...calibratedRows({ rubric: "caf\u00e9_rubric" }), // NFC
      pd({ case_id: "nfd-1", rubric_id: "cafe\u0301_rubric", label: "fail", judge_label: "fail" }), // NFD, same name
    ];
    const [, out] = await fx.score(rows);
    assertEqual(at(out, "rubrics_measured"), ["caf\u00e9_rubric"]);
    assertEqual(at(out, "labelled_pairs"), 121);
  });

  test("test_trace_id_is_the_fallback_identity_when_case_id_is_absent", async () => {
    const rows = [
      pd({ trace_id: "4bf92f", label: "fail", judge_label: "fail" }),
      pd({ trace_id: "4bf92f", label: "pass", judge_label: "pass" }),
    ];
    const [, out] = await fx.score(rows);
    assertEqual(at(out, "labelled_pairs"), 1);
  });

  test("test_an_unidentifiable_line_is_an_error", async () => {
    const [rc, out] = await fx.score([pd({ label: "fail", judge_label: "fail" })]);
    assertEqual(rc, 2);
    assertIn("case_id or a trace_id", at(out, "error"));
  });

  test("test_a_non_binary_human_label_is_an_error", async () => {
    const [rc, out] = await fx.score([pd({ case_id: "c1", label: "unknown", judge_label: "fail" })]);
    assertEqual(rc, 2);
    assertIn("label='unknown'", at(out, "error"));
  });

  test("test_a_missing_label_is_an_error", async () => {
    const [rc, out] = await fx.score([pd({ case_id: "c1", judge_label: "fail" })]);
    assertEqual(rc, 2);
    assertIn("'label'", at(out, "error"));
  });

  test("test_the_error_contract_is_json_on_stdout_exit_2", async () => {
    const [rc, out, err] = await runScorer(join(fx.tmp, "nope.jsonl"));
    assertEqual(rc, 2);
    assertIn("error", out);
    assertEqual(err, "");
  });
});

describe("TestSidecar", () => {
  const fx = scorerFixture();

  test("test_write_emits_the_schema_the_runner_checks", async () => {
    const path = join(fx.tmp, "calibration.json");
    const [rc, out] = await fx.score(calibratedRows(), "--write", path);
    assertEqual(rc, 0);
    assertEqual(at(out, "written"), path);
    const sidecar = loads(readText(path));
    assertEqual(at(sidecar, "schema"), run_cases.JUDGE_CALIBRATION_SCHEMA);
    assertEqual(at(sidecar, "status"), "calibrated");
    assertEqual(at(sidecar, "rubrics_measured"), ["billing_answer"]);
    assertEqual(at(sidecar, "harness_version"), HARNESS_VERSION);
  });

  // Exit 0 either way: 'uncalibrated' is a measurement, not a failure -- and the runner needs the file to say so.
  test("test_an_uncalibrated_pass_still_writes_its_sidecar", async () => {
    const path = join(fx.tmp, "calibration.json");
    const [rc] = await fx.score(calibratedRows({ nFail: 12, nPass: 12, misses: 0, falseAlarms: 0 }), "--write", path);
    assertEqual(rc, 0);
    assertEqual(at(loads(readText(path)), "status"), "uncalibrated");
  });

  test("test_the_sidecar_must_be_json_not_yaml", async () => {
    const [rc, out] = await fx.score(calibratedRows(), "--write", join(fx.tmp, "profile.yaml"));
    assertEqual(rc, 2);
    assertIn("stdlib-only", at(out, "error"));
  });
});

// docs/judge-run.md SS6: rubric_version and judge_model_id join the dedupe key and the group key.
describe("TestSidecarV2", () => {
  const fx = scorerFixture();

  const tagged = (model: string, version: unknown = 1, kw: Parameters<typeof calibratedRows>[0] = {}): Row[] => {
    const rows = calibratedRows(kw);
    for (const row of rows) {
      row.set("rubric_version", version);
      row.set("judge_model_id", model);
    }
    return rows;
  };

  test("test_two_models_are_two_groups_and_neither_replaces_the_other", async () => {
    const path = join(fx.tmp, "calibration.json");
    const rows = [...tagged("claude-opus-5-5"), ...tagged("claude-sonnet-5-5", 1, { misses: 30 })];
    const [rc, out] = await fx.score(rows, "--write", path);
    assertEqual(rc, 0);
    const sidecar = loads(readText(path));
    assertEqual(at(sidecar, "schema"), "evalup/judge-calibration/2");
    assertEqual(at(sidecar, "rubrics_measured"), ["billing_answer"]);
    const groups = new Map((at(sidecar, "groups") as PyDict[]).map((g) => [at(g, "judge_model_id"), g]));
    const group = (m: string): PyDict => {
      const g = groups.get(m);
      if (g === undefined) throw new Error(`KeyError: ${m}`);
      return g;
    };
    assertEqual(at(group("claude-opus-5-5"), "labelled_pairs"), 120);
    assertTrue(at(group("claude-opus-5-5"), "calibrated"));
    assertFalse(at(group("claude-sonnet-5-5"), "calibrated"));
    assertEqual(at(group("claude-opus-5-5"), "rubric_version"), 1);
    assertEqual(pySorted(keys(at(out, "rubrics") as PyDict)),
      ["billing_answer v1 on claude-opus-5-5",
        "billing_answer v1 on claude-sonnet-5-5"]);
    assertNotIn("groups", out);
  });

  test("test_rows_without_the_fields_read_as_before", async () => {
    const [rc, out] = await fx.score(calibratedRows());
    assertEqual(rc, 0);
    assertEqual(pySorted(keys(at(out, "rubrics") as PyDict)), ["billing_answer"]);
    assertEqual(at(out, "rubrics", "billing_answer", "labelled_pairs"), 120);
  });

  // As before /2: a later line on the same (rubric, node, case) with no version or model drops the earlier pairing
  // from the numbers.
  test("test_a_plain_redo_still_supersedes_a_versioned_pair", async () => {
    const rows = tagged("claude-opus-5-5");
    const first = rows[0] as Row;
    const redo = new PyDict<unknown>((["case_id", "rubric_id", "node_id"] as const).map((k) => [k, at(first, k)]));
    redo.set("label", "fail");
    const [rc, out] = await fx.score([...rows, redo]);
    assertEqual(rc, 0);
    assertEqual(at(out, "unpaired_annotations"), 1);
    assertEqual(at(out, "rubrics", "billing_answer v1 on claude-opus-5-5", "labelled_pairs"), 119);
  });

  test("test_a_half_versioned_row_is_exit_2", async () => {
    const rows = calibratedRows();
    (rows[0] as Row).set("rubric_version", 1);
    const [rc, out] = await fx.score(rows);
    assertEqual(rc, 2);
    assertIn("come together", at(out, "error"));
  });

  test("test_a_bad_version_or_model_is_exit_2", async () => {
    await subTests(([field, value]) => `field=${field}, value=${JSON.stringify(value)}`,
      [["rubric_version", "1"], ["rubric_version", true], ["judge_model_id", ""]] as [string, unknown][],
      async ([field, value]) => {
        const rows = calibratedRows();
        (rows[0] as Row).set(field, value);
        const [rc, out] = await fx.score(rows);
        assertEqual(rc, 2);
        assertIn(field, at(out, "error"));
      });
  });
});
