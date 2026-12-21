// Ported from tests/test_scorers.py (stage 6, lane 2), part 1 of 3: the scorers' golden-fixture and boundary tests
// from TestScoreRouting to TestNormalizeTrace. Parts 2-3 are scorers_d/_e.test.ts; TestTrajectoryAnyOf is in
// scorers.test.ts beside its golden check, and TestNoOpKeepRate in scorers_b.test.ts.
//
// Each scorer is exercised as a real subprocess (argv, files, exit codes), because that is its actual contract
// with the run skill.
import { beforeEach, describe, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { type JsonValue, PyDict, dumps } from "../scripts/_pyjson.ts";
import { floatRepr, pyRound } from "../scripts/_pynum.ts";
import { split } from "../scripts/_pystr.ts";
import {
  assertAlmostEqual, assertEqual, assertFalse, assertGreater, assertGreaterEqual, assertIn, assertIsNone, assertLess,
  assertLessEqual, assertNotIn, assertTrue, pyTruthy, show, subTests, withSubTests,
} from "./support/assert.ts";
import { SCRIPTS } from "./support/proc.ts";
import { ScorerFixture, otelSpan, pyIndex, rep, runScript } from "./fixtures/lane2-scorer.ts";
import { at } from "./twins.ts";

describe("TestScoreRouting", () => {
  const fx = new ScorerFixture();

  test("test_basic_accuracy_and_confusion", async () => {
    const rows = [
      { case_id: "c1", expected: "billing", observed: "billing" },
      { case_id: "c2", expected: "billing", observed: "support" },
      { case_id: "c3", expected: "support", observed: "support" },
    ];
    const [rc, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(rc, 0);
    assertAlmostEqual(at(out, "accuracy"), 2 / 3, { places: 3 });
    assertEqual(at(out, "confusion_matrix", "billing", "support"), 1);
  });

  test("test_expected_always_acceptable", async () => {
    // Incoherent label (acceptable omits expected) must not turn a correct route into a diagonal fail: accuracy and
    // F1 stay coherent.
    const rows = [{ case_id: "c1", expected: "billing", acceptable: ["support"], observed: "billing" }];
    const [, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(at(out, "accuracy"), 1.0);
    assertEqual(at(out, "per_target", "billing", "f1"), 1.0);
  });

  test("test_accepted_alternate_excluded_from_matrix", async () => {
    const rows = [{ case_id: "c1", expected: "billing", acceptable: ["billing", "support"], observed: "support" }];
    const [, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(at(out, "accuracy"), 1.0);
    assertEqual(at(out, "accepted_alternates", "count"), 1);
    assertEqual(at(out, "confusion_matrix"), {});
  });

  test("test_clarify_path", async () => {
    const rows = [{ case_id: "c1", expected: "billing", clarify_ok: true, observed: "__clarify__", clarified: true }];
    const [, out] = await runScript("score_routing.py", fx.writeJsonl("r.jsonl", rows));
    assertEqual(at(out, "accuracy"), 1.0);
  });

  test("test_empty_input_exits_2", async () => {
    const p = fx.writeText("empty.jsonl", "");
    const [rc] = await runScript("score_routing.py", p);
    assertEqual(rc, 2);
  });
});

describe("TestTrajectoryMatch", () => {
  const fx = new ScorerFixture();
  const traj = (...names: string[]): string =>
    fx.writeJson("t.json", { tool_calls: names.map((n) => ({ name: n, args: {} })) });

  test("test_subset_pass_with_extras", async () => {
    const [, out] = await runScript("trajectory_match.py", traj("list", "get", "extra"),
      fx.writeJson("e.json", { tools: { subset: ["list", "get"] } }));
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_subset_is_duplicate_aware", async () => {
    // Expecting two searches, observing one, must fail.
    const [, out] = await runScript("trajectory_match.py", traj("search"),
      fx.writeJson("e.json", { tools: { subset: ["search", "search"] } }));
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "detail", "missing"), ["search"]);
  });

  test("test_order_modes", async () => {
    const table: [string, string[], boolean][] = [
      ["in_order", ["a", "x", "b"], true],
      ["exact", ["a", "x", "b"], false],
      ["exact", ["a", "b"], true],
      ["any_order", ["b", "a"], true],
      ["any_order", ["b", "a", "a"], false],
    ];
    for (const [mode, names, expectedPass] of table) {
      const [, out] = await runScript("trajectory_match.py", traj(...names),
        fx.writeJson("e.json", { tools: { order: ["a", "b"], order_mode: mode } }));
      assertEqual(at(out, "verdict"), expectedPass ? "pass" : "fail", `mode=${mode} names=${dumps(names)}`);
    }
  });

  test("test_forbidden_overrides_pass", async () => {
    const [, out] = await runScript("trajectory_match.py", traj("get", "send_email"),
      fx.writeJson("e.json", { tools: { subset: ["get"], forbidden: ["send_email"] } }));
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "forbidden_violations"), ["send_email"]);
  });

  test("test_precision_none_when_nothing_observed", async () => {
    const [, out] = await runScript("trajectory_match.py", traj(),
      fx.writeJson("e.json", { tools: { subset: ["get"] } }));
    assertIsNone(at(out, "precision"));
    assertEqual(at(out, "recall"), 0.0);
  });

  test("test_malformed_input_exits_2", async () => {
    const bad = fx.writeText("bad.json", "{not json");
    const [rc] = await runScript("trajectory_match.py", bad, bad);
    assertEqual(rc, 2);
  });
});

describe("TestDetectLoops", () => {
  const fx = new ScorerFixture();
  const traj = (calls: unknown[]): string => fx.writeJson("t.json", { tool_calls: calls });

  test("test_identical_repeat_flags_at_threshold", async () => {
    // Boundary: exactly `threshold` identical calls must flag (>=).
    const calls = rep({ name: "get", args: { id: 1 } }, 2);
    const [, out] = await runScript("detect_loops.py", traj(calls), "--repeat-threshold", 2);
    assertEqual(at(out, "verdict"), "fail");
    assertIn("identical-repeat-loop", at(out, "findings"));
  });

  test("test_below_threshold_passes", async () => {
    const calls = [{ name: "get", args: { id: 1 } }];
    const [, out] = await runScript("detect_loops.py", traj(calls), "--repeat-threshold", 2);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_default_tolerates_one_retry_flags_two", async () => {
    // Default threshold 3: a single retry (2 identical calls) is normal; a third identical call is flailing.
    const oneRetry = rep({ name: "get", args: { id: 1 } }, 2);
    let [, out] = await runScript("detect_loops.py", traj(oneRetry));
    assertEqual(at(out, "verdict"), "pass");
    const twoRetries = rep({ name: "get", args: { id: 1 } }, 3);
    [, out] = await runScript("detect_loops.py", traj(twoRetries));
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_flailing_and_budget", async () => {
    const calls = Array.from({ length: 16 }, (_, i) => ({ name: "search", args: { q: i } }));
    const [, out] = await runScript("detect_loops.py", traj(calls));
    assertIn("possible-flailing", at(out, "findings"));
    assertIn("call-budget-exceeded", at(out, "findings"));
  });
});

describe("TestStats", () => {
  const fx = new ScorerFixture();
  const runs = (base: string[], cand: string[]): [string, string] => [
    fx.writeJsonl("b.jsonl", base.map((v, i) => ({ case_id: `c${i}`, verdict: v }))),
    fx.writeJsonl("c.jsonl", cand.map((v, i) => ({ case_id: `c${i}`, verdict: v }))),
  ];

  test("test_exact_posterior_small_n", async () => {
    // 10 cases: candidate fixes 3, breaks 1. Beta(4,2): P(p>0.5)=0.8125.
    const base = [...rep("fail", 3), ...rep("pass", 7)];
    const cand = [...rep("pass", 3), ...rep("fail", 1), ...rep("pass", 6)];
    const [b, c] = runs(base, cand);
    const [, out] = await runScript("stats.py", b, c);
    assertEqual(at(out, "fixed_by_candidate"), 3);
    assertEqual(at(out, "broken_by_candidate"), 1);
    assertAlmostEqual(at(out, "p_candidate_better"), 0.8125, { places: 3 });
    // 0.8125 clears the exploratory 0.8 bar, not the 0.95 default (#36).
    assertFalse(at(out, "keep"));
    assertEqual(at(out, "threshold"), 0.95);
    const [, loose] = await runScript("stats.py", b, c, "--bayes-threshold", "0.8");
    assertTrue(at(loose, "keep"));
    assertEqual(at(loose, "p_candidate_better"), at(out, "p_candidate_better"));
  });

  test("test_posterior_gate_rejects_weak_evidence", async () => {
    // b01=4, b10=2 -> exact posterior 0.773 < 0.8 -> no keep (the old mirrored-sampling method wrongly reported
    // ~0.86 here).
    const base = [...rep("fail", 4), ...rep("pass", 16)];
    const cand = [...rep("pass", 4), ...rep("fail", 2), ...rep("pass", 14)];
    const [b, c] = runs(base, cand);
    const [, out] = await runScript("stats.py", b, c);
    assertAlmostEqual(at(out, "p_candidate_better"), 0.773, { places: 3 });
    assertFalse(at(out, "keep"));
  });

  test("test_large_n_reports_sign_test_alongside_posterior", async () => {
    const base = [...rep("fail", 20), ...rep("pass", 80)];
    const cand = [...rep("pass", 20), ...rep("fail", 2), ...rep("pass", 78)];
    const [b, c] = runs(base, cand);
    const [, out] = await runScript("stats.py", b, c);
    assertTrue(at(out, "keep"));
    // One rule at all n, with the frequentist view reported alongside.
    assertGreaterEqual(at(out, "p_candidate_better"), 0.8);
    assertLess(at(out, "sign_test_p_one_sided"), 0.05);
    assertTrue(at(out, "sign_test_significant_at_alpha"));
  });

  test("test_keep_does_not_flip_across_the_n100_boundary", async () => {
    // Regression: identical discordant counts (b01=6, b10=1) must yield the same decision at n=99 and n=100. The
    // old split gated on a two-sided McNemar test at n>=100 and on the posterior below it, so adding ONE case
    // flipped keep=True -> keep=False on the same effect.
    const decisions = new PyDict<JsonValue, number>();
    for (const n of [99, 100]) {
      const base = [...rep("fail", 6), ...rep("pass", n - 6)];
      const cand = [...rep("pass", 6), ...rep("fail", 1), ...rep("pass", n - 7)];
      const [b, c] = runs(base, cand);
      const [, out] = await runScript("stats.py", b, c);
      assertEqual(at(out, "fixed_by_candidate"), 6, `n=${n}`);
      assertEqual(at(out, "broken_by_candidate"), 1, `n=${n}`);
      decisions.set(n, at(out, "keep"));
    }
    assertEqual(decisions.get(99), decisions.get(100),
      `keep flipped across the n=100 boundary: ${dumps(decisions)}`);
  });

  test("test_alpha_gates_the_reported_test_not_keep", async () => {
    // b01=6/b10=1: posterior 0.965 keeps, one-sided sign test p=0.0625 is not significant at 0.05. Both facts must
    // be visible, and the gate_note must explain which bar the keep came from.
    const base = [...rep("fail", 6), ...rep("pass", 44)];
    const cand = [...rep("pass", 6), ...rep("fail", 1), ...rep("pass", 43)];
    const [b, c] = runs(base, cand);
    const [, out] = await runScript("stats.py", b, c);
    assertTrue(at(out, "keep"));
    assertFalse(at(out, "sign_test_significant_at_alpha"));
    assertIn("gate_note", out);
    // Raising the posterior bar must be able to reverse it.
    const [, strict] = await runScript("stats.py", b, c, "--bayes-threshold", "0.99");
    assertFalse(at(strict, "keep"));
  });

  test("test_non_binary_verdict_is_rejected", async () => {
    // 'unscored'/infra rows must never be silently counted as failures.
    for (const bad of ["unscored", "infra_error", "PASS"]) {
      const rows = [{ case_id: "c1", verdict: bad }];
      const p = fx.writeJsonl("bad.jsonl", rows);
      const [rc, out] = await runScript("stats.py", p, p);
      assertEqual(rc, 2, bad);
      assertIn("pass", at(out, "error"));
    }
  });

  test("test_duplicate_case_id_rejected", async () => {
    const rows = [{ case_id: "c1", verdict: "pass" }, { case_id: "c1", verdict: "fail" }];
    const p = fx.writeJsonl("dup.jsonl", rows);
    const [rc, out] = await runScript("stats.py", p, p);
    assertEqual(rc, 2);
    assertIn("duplicate", at(out, "error"));
  });

  test("test_no_common_cases_exits_2", async () => {
    const b = fx.writeJsonl("b.jsonl", [{ case_id: "a", verdict: "pass" }]);
    const c = fx.writeJsonl("c.jsonl", [{ case_id: "z", verdict: "pass" }]);
    const [rc] = await runScript("stats.py", b, c);
    assertEqual(rc, 2);
  });
});

describe("TestStatsNoiseFloor", () => {
  // Issue #36: two holdout runs of the unchanged champion measure what a re-run alone moves; a candidate that
  // changed no more cases than that is 'no evidence', never a keep. Deterministic: a count, not a judgment.
  const fx = new ScorerFixture();
  const write = (name: string, verdicts: string[]): string =>
    fx.writeJsonl(name, verdicts.map((v, i) => ({ case_id: `c${String(i).padStart(2, "0")}`, verdict: v })));
  let base = "";
  let cand = "";
  beforeEach(() => {
    // 20 cases; the candidate fixes 5, breaks 0: P = 1 - 2^-6 = 0.984.
    base = write("b.jsonl", [...rep("fail", 5), ...rep("pass", 15)]);
    cand = write("c.jsonl", rep("pass", 20));
  });

  test("test_without_the_floor_it_keeps", async () => {
    const [rc, out, err] = await runScript("stats.py", base, cand);
    assertEqual(rc, 0, err);
    assertTrue(at(out, "keep"));
    assertNotIn("noise_floor", out);
  });

  test("test_a_noisy_champion_turns_the_keep_into_no_evidence", async () => {
    // The champion's two runs disagree on 5 cases: as many as changed.
    const a = write("a.jsonl", [...rep("fail", 5), ...rep("pass", 15)]);
    const b = write("a2.jsonl", [...rep("pass", 5), ...rep("pass", 15)]);
    const [rc, out, err] = await runScript("stats.py", base, cand, "--noise-floor", a, b);
    assertEqual(rc, 0, err);
    assertFalse(at(out, "keep"));
    assertIn("no evidence", at(out, "no_evidence"));
    assertEqual(at(out, "noise_floor", "champion_disagreements"), 5);
    assertEqual(at(out, "noise_floor", "candidate_changed"), 5);
    // The posterior is reported unchanged; only the decision moved.
    assertAlmostEqual(at(out, "p_candidate_better"), 0.984, { places: 3 });
  });

  test("test_a_quiet_champion_leaves_the_keep_alone", async () => {
    const a = write("a.jsonl", [...rep("fail", 5), ...rep("pass", 15)]);
    const b = write("a2.jsonl", [...rep("pass", 1), ...rep("fail", 4), ...rep("pass", 15)]);
    const [rc, out, err] = await runScript("stats.py", base, cand, "--noise-floor", a, b);
    assertEqual(rc, 0, err);
    assertTrue(at(out, "keep"));
    assertNotIn("no_evidence", out);
    assertIn("champion", at(out, "decision_rule"));
  });

  test("test_the_floor_never_creates_a_keep", async () => {
    // A posterior below the bar stays a no-keep with a silent champion.
    const base2 = write("b2.jsonl", [...rep("fail", 2), ...rep("pass", 18)]);
    const cand2 = write("c2.jsonl", rep("pass", 20));
    const [rc, out, err] = await runScript("stats.py", base2, cand2, "--noise-floor", base2, base2);
    assertEqual(rc, 0, err);
    assertFalse(at(out, "keep"));
    assertNotIn("no_evidence", out);
  });

  test("test_partial_coverage_holding_every_change_is_reported", async () => {
    // The noise runs cover c00-c09, which hold all five changed cases: both counts are taken on that set, and the
    // floor applies.
    const a = write("a.jsonl", rep("pass", 10));
    const [rc, out, err] = await runScript("stats.py", base, cand, "--noise-floor", a, a);
    assertEqual(rc, 0, err);
    assertTrue(at(out, "keep"));
    assertEqual(at(out, "noise_floor", "cases_counted"), 10);
    assertTrue(at(out, "noise_floor", "applied"));
    assertIn("every case the candidate changed", at(out, "noise_floor", "coverage_warning"));
  });

  test("test_a_changed_case_the_noise_runs_miss_is_no_evidence", async () => {
    // The noise runs miss c00-c02, three of the five cases the candidate fixed. Their disagreement count (0) would
    // let the keep through; the floor was not measured where the candidate moved, so it must not.
    const a = fx.writeJsonl("a.jsonl",
      Array.from({ length: 17 }, (_, j) => ({ case_id: `c${String(j + 3).padStart(2, "0")}`, verdict: "pass" })));
    const [rc, out, err] = await runScript("stats.py", base, cand, "--noise-floor", a, a, "--candidate-looks", 1);
    assertEqual(rc, 0, err);
    assertFalse(at(out, "keep"));
    assertIn("do not cover 3 of the 5", at(out, "no_evidence"));
    assertFalse(at(out, "noise_floor", "applied"));
    assertEqual(at(out, "noise_floor", "changed_cases_not_in_champion_runs"), 3);
    // No bound is printed as if the floor applied.
    assertEqual(at(out, "multi_look_false_keep_bound"), 0.06);
    assertIn("without the noise floor", at(out, "multi_look_explained"));
  });

  test("test_disjoint_noise_runs_are_a_clean_error", async () => {
    const other = fx.writeJsonl("o.jsonl", [{ case_id: "zz", verdict: "pass" }]);
    const out = await fx.assertCleanError("stats.py", base, cand, "--noise-floor", other, other);
    assertIn("noise-floor", at(out, "error"));
  });

  test("test_candidate_looks_prints_a_union_bound", async () => {
    const a = write("a.jsonl", [...rep("fail", 5), ...rep("pass", 15)]);
    let [rc, out, err] = await runScript("stats.py", base, cand, "--noise-floor", a, a, "--candidate-looks", 3);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "multi_look_false_keep_bound"), 0.09);
    assertIn("union bound", at(out, "multi_look_explained"));
    // The bound is a model's; its assumptions travel with the number.
    for (const phrase of ["independent cases", "12.5%", "after a keep"]) {
      assertIn(phrase, at(out, "multi_look_assumptions"));
    }
    let loose;
    [rc, loose, err] = await runScript("stats.py", base, cand, "--bayes-threshold", "0.8", "--candidate-looks", 3);
    assertEqual(rc, 0, err);
    assertIsNone(at(loose, "multi_look_false_keep_bound"));
    assertIn("not bounded", at(loose, "multi_look_explained"));
    await fx.assertCleanError("stats.py", base, cand, "--candidate-looks", 0);
    void out;
  });
});

describe("TestStatsHoldoutPower", () => {
  // Issue #110: before the noise pair spends two looks, say whether the sealed holdout can keep anything on this
  // cluster. The counts must be the real gate's: each split it names keeps through the two-file CLI, and one fewer
  // fixed case does not.
  const fx = new ScorerFixture();

  const power = async (...argv: (string | number)[]): Promise<PyDict> => {
    const [rc, out, err] = await runScript("stats.py", "--holdout-power", ...argv);
    assertEqual(rc, 0, err);
    return out as PyDict;
  };

  const w = (name: string, vs: string[]): string =>
    fx.writeJsonl(name, vs.map((v, i) => ({ case_id: `c${String(i).padStart(3, "0")}`, verdict: v })));

  /** Two-file stats.py on n cases with this split and a noise pair disagreeing on `noise` cases (all of them, so
   * every change is covered). */
  const gate = async (n: number, fixed: number, broken: number, noise: number): Promise<JsonValue> => {
    let base = [...rep("fail", fixed), ...rep("pass", broken)];
    const pad: string[] = [];
    for (let i = 0; i < Math.floor((n - base.length) / 2) + 1; i++) pad.push("pass", "fail");
    base = [...base, ...pad].slice(0, n);
    const cand = [...rep("pass", fixed), ...rep("fail", broken), ...base.slice(fixed + broken)];
    const flip: Record<string, string> = { pass: "fail", fail: "pass" };
    const noiseB = base.map((v, i) => (i < noise ? flip[v] as string : v));
    const [rc, out, err] = await runScript("stats.py", w("b.jsonl", base), w("c.jsonl", cand), "--noise-floor",
      w("a.jsonl", base), w("n.jsonl", noiseB));
    assertEqual(rc, 0, err);
    return at(out, "keep");
  };

  test("test_the_live_reproof_holdout_could_not_keep", async () => {
    // 13 sealed cases; the cluster failed 14 of 46 training cases, so ~3.96 holdout cases. 3 fixed / 0 broken is
    // P = 0.938: 4 are needed.
    const out = await power(13, "--headroom", floatRepr((13 * 14) / 46));
    assertEqual(at(out, "fewest_fixed_to_keep"), { fixed: 4, broken: 0, net: 4 });
    assertEqual(at(out, "smallest_net_to_keep", "net"), 4);
    assertFalse(at(out, "can_keep"));
    assertFalse(at(out, "powered"));
    assertEqual(at(out, "min_detectable_effect"), 0.38);
    assertEqual(at(out, "holdout_cases_needed"), 21);
    assertIn("CANNOT KEEP", at(out, "explained"));
  });

  test("test_powered_when_headroom_clears_the_mde", async () => {
    const out = await power(50, "--headroom", 20);
    assertTrue(at(out, "can_keep"));
    assertTrue(at(out, "powered"));
    assertEqual(at(out, "holdout_cases_needed"), 50);
  });

  test("test_a_keep_beyond_the_headroom_is_noted_not_unpowered", async () => {
    // Issue #159 (#27's v7 seal): D = 9, so every keep changes >= 10 cases, above the 8.8 of headroom, while the
    // MDE says powered. The note says what each covers; no flag or number moves.
    const out = await power(45, "--headroom", "8.8", "--noise-disagreements", 9);
    assertTrue(at(out, "can_keep"));
    assertTrue(at(out, "powered"));
    assertEqual(at(out, "fewest_fixed_by_broken"), [
      { fixed: 10, broken: 0, net: 10 },
      { fixed: 9, broken: 1, net: 8 },
      { fixed: 8, broken: 2, net: 6 }]);
    const note = at(out, "headroom_note");
    assertIn("at least 10 case(s)", note);
    assertIn("only the target cluster's expected fixes", note);
    assertIn("fixes outside the cluster, or breaks", note);
    assertIn("`powered` speaks to the minimum detectable effect alone", note);
    assertIn(note, at(out, "explained"));
    // The numbers are those of the run without the note's condition.
    for (const [k, v] of await power(45, "--headroom", 10, "--noise-disagreements", 9)) {
      if (!["headroom", "expected_effect", "min_detectable_effect", "headroom_note", "explained"].includes(k)) {
        assertEqual(at(out, k), v, k);
      }
    }
  });

  test("test_no_note_when_a_keep_fits_the_headroom", async () => {
    // Exactly the fewest changed count: not above it, so no note.
    const argvs: (string | number)[][] = [
      [45, "--headroom", 10, "--noise-disagreements", 9],
      [50, "--headroom", 20], [13, "--headroom", "3.96"],
      [0, "--cluster-rate", "0.3"]];
    for (const argv of argvs) {
      const out = await power(...argv);
      assertIsNone(at(out, "headroom_note"), dumps(argv));
      assertNotIn("outside the cluster", at(out, "explained"));
    }
  });

  test("test_named_splits_are_the_gates_own", async () => {
    await withSubTests(async (subTest) => {
      for (const [n, noise] of [[13, 0], [20, 3], [20, 10]] as [number, number][]) {
        const out = await power(n, "--headroom", n, "--noise-disagreements", noise);
        for (const key of ["fewest_fixed_to_keep", "smallest_net_to_keep"]) {
          const split = at(out, key);
          await subTest(`n=${n}, noise=${noise}, key=${show(key)}`, async () => {
            assertTrue(await gate(n, at(split, "fixed") as number, at(split, "broken") as number, noise));
            assertFalse(await gate(n, (at(split, "fixed") as number) - 1, at(split, "broken") as number, noise));
          });
        }
      }
    });
  });

  test("test_the_27_run3_look_was_never_a_keep", async () => {
    // Issue #142: H = 28, C = 5.6, D = 2. Only 4/0 was printed, read as "net 4 keeps"; the look came back 5 fixed /
    // 1 broken against a champion of 21/28, P = 0.938, keep false. b = 1 needs 6 fixed.
    const out = await power(28, "--headroom", "5.6", "--noise-disagreements", 2);
    assertEqual(at(out, "fewest_fixed_by_broken"), [
      { fixed: 4, broken: 0, net: 4 },
      { fixed: 6, broken: 1, net: 5 },
      { fixed: 8, broken: 2, net: 6 }]);
    assertIn("the net alone does not decide", at(out, "explained"));
    assertIn("6 fixed with 1 broken", at(out, "explained"));
    assertTrue(at(out, "can_keep"));
    assertFalse(at(out, "powered"));
    assertEqual(at(out, "holdout_cases_needed"), 31);
    // The look itself, through the two-file gate: champion 21/28 pass, candidate 25/28 (5 fixed, 1 broken), noise
    // pair 21 vs 19 (D = 2).
    const champ = [...rep("pass", 21), ...rep("fail", 7)];
    const cand = [...champ];
    for (let i = 21; i < 26; i++) cand[i] = "pass";
    cand[0] = "fail";
    const noiseB = [...champ];
    noiseB[1] = noiseB[2] = "fail";
    assertEqual(cand.filter((v) => v === "pass").length, 25);

    const [rc, g, err] = await runScript("stats.py", w("b.jsonl", champ), w("c.jsonl", cand), "--noise-floor",
      w("a.jsonl", champ), w("n.jsonl", noiseB));
    assertEqual(rc, 0, err);
    assertEqual([at(g, "fixed_by_candidate"), at(g, "broken_by_candidate")], [5, 1]);
    assertEqual(pyRound(at(g, "p_candidate_better") as number, 3), 0.938);
    assertFalse(at(g, "keep"));
    // Each printed row is a keep at its broken count; one fewer is not.
    await subTests("row", at(out, "fewest_fixed_by_broken") as JsonValue[], async (row) => {
      assertTrue(await gate(28, at(row, "fixed") as number, at(row, "broken") as number, 2));
      assertFalse(await gate(28, (at(row, "fixed") as number) - 1, at(row, "broken") as number, 2));
    });
  });

  test("test_the_noise_floor_reaches_the_n_needed_when_it_binds", async () => {
    // Issue #142 said D never moved holdout_cases_needed; it does, through fewest_fixed_to_keep (breaks allowed),
    // once the floor lifts that count past what the MDE term already needs. At D = 2 the posterior's 4 fixed
    // already clears it, so it stays 31.
    const needed = async (d: number): Promise<JsonValue> =>
      at(await power(28, "--headroom", "5.6", "--noise-disagreements", d), "holdout_cases_needed");
    assertEqual(await needed(0), 31);
    assertEqual(await needed(2), 31);
    // 7 fixed + 1 broken clears D = 7 (P = 0.98): ceil(7 x 28 / 5.6).
    assertEqual(await needed(7), 35);
  });

  test("test_a_noise_floor_can_make_breaks_lower_the_net", async () => {
    // 10 disagreements: 0 broken needs 11 fixed, 3 broken needs only 9.
    const out = await power(20, "--headroom", 20, "--noise-disagreements", 10);
    assertEqual(at(out, "smallest_net_to_keep"), { fixed: 9, broken: 3, net: 6 });
    assertEqual(at(out, "fewest_fixed_to_keep", "fixed"), 9);
  });

  test("test_no_holdout_states_the_n_needed", async () => {
    // Issue #130: the #27 re-run had 9 usable cases, no holdout, and a cluster failing 2 of them.
    // `--holdout-power 0` exited 2 there.
    const out = await power(0, "--cluster-rate", floatRepr(2 / 9));
    assertEqual(at(out, "holdout_cases"), 0);
    assertFalse(at(out, "can_keep"));
    assertFalse(at(out, "powered"));
    assertIsNone(at(out, "min_detectable_effect"));
    assertEqual(at(out, "holdout_cases_needed"), 28);
    assertEqual(at(out, "fewest_fixed_to_keep"), { fixed: 4, broken: 0, net: 4 });
    assertEqual((at(out, "fewest_fixed_by_broken") as JsonValue[]).map((r) => at(r, "broken")), [0, 1, 2]);
    assertIn("NO HOLDOUT", at(out, "explained"));
    // The re-run's own figure, 2 of 12 rows (canaries counted), was 38.
    assertEqual(at(await power(0, "--cluster-rate", floatRepr(2 / 12)), "holdout_cases_needed"), 38);
  });

  test("test_the_n_needed_is_one_the_holdout_form_keeps_at", async () => {
    // The figure must be one the H >= 1 form calls keepable and powered, the same one it gives at that rate from a
    // smaller holdout, and the smallest such holdout.
    await withSubTests(async (subTest) => {
      for (const [num, den] of [[1, 2], [2, 9], [1, 6], [3, 46], [1, 20], [1, 1]] as [number, number][]) {
        const rate = num / den;
        const needed = at(await power(0, "--cluster-rate", floatRepr(rate)), "holdout_cases_needed") as number;
        await subTest(`rate=${floatRepr(rate)}`, async () => {
          const atN = await power(needed, "--headroom", floatRepr((needed * num) / den));
          assertTrue(at(atN, "can_keep"));
          assertTrue(at(atN, "powered"));
          const small = await power(4, "--headroom", floatRepr((4 * num) / den));
          assertEqual(at(small, "holdout_cases_needed"), needed);
          if (rate === 1) {
            // min_detectable_effect caps at 1, so at a rate of 1 any holdout reads as powered: not the smallest
            // there.
            return;
          }
          const less = await power(needed - 1, "--headroom", floatRepr(((needed - 1) * num) / den));
          assertFalse(pyTruthy(at(less, "can_keep")) && pyTruthy(at(less, "powered")));
        });
      }
    });
  });

  test("test_no_holdout_with_no_cluster_needs_nothing", async () => {
    const out = await power(0, "--cluster-rate", 0);
    assertIsNone(at(out, "holdout_cases_needed"));
    assertFalse(at(out, "can_keep"));
  });

  test("test_the_two_forms_do_not_mix", async () => {
    const b = fx.writeJsonl("b.jsonl", [{ case_id: "a", verdict: "pass" }]);
    await fx.assertCleanError("stats.py", "--holdout-power", 13);
    await fx.assertCleanError("stats.py", "--holdout-power", 13, "--headroom", 14);
    await fx.assertCleanError("stats.py", "--holdout-power", 0, "--headroom", 0);
    await fx.assertCleanError("stats.py", "--holdout-power", 0);
    await fx.assertCleanError("stats.py", "--holdout-power", -1, "--cluster-rate", "0.2");
    await fx.assertCleanError("stats.py", "--holdout-power", 0, "--cluster-rate", "1.5");
    await fx.assertCleanError("stats.py", "--holdout-power", 0, "--cluster-rate", "0.2", "--noise-disagreements", 2);
    await fx.assertCleanError("stats.py", "--holdout-power", 13, "--headroom", 2, "--cluster-rate", "0.2");
    await fx.assertCleanError("stats.py", b, b, "--cluster-rate", "0.2");
    await fx.assertCleanError("stats.py", "--holdout-power", 13, "--headroom", 2, b, b);
    await fx.assertCleanError("stats.py", b, b, "--headroom", 2);
    await fx.assertCleanError("stats.py", b);
  });
});

describe("TestOptimizeReadsWhatExists", () => {
  // optimize/SKILL.md names files and keys that something must write: #112 was a step reading an `analyze
  // --cluster` output nothing wrote, and #110's check is only as good as the keys it names. Pin each one to its
  // writer, and the holdout share (#98) to the formula generate states.
  new ScorerFixture();
  const PLUGIN = dirname(SCRIPTS);
  const text = (rel: string): string => readFileSync(join(PLUGIN, rel), "utf8");
  const ceil = Math.ceil;
  /** The text with each run of whitespace as one space, so a phrase matches across a line wrap. */
  const flat = (rel: string): string => split(text(rel)).join(" ");

  test("test_power_keys_optimize_names_are_printed", async () => {
    const skill = text("skills/optimize/SKILL.md");
    assertIn("evalup stats --holdout-power", skill);
    const [rc, out, err] = await runScript("stats.py", "--holdout-power", 13, "--headroom", 4);
    assertEqual(rc, 0, err);
    await subTests("key", ["min_detectable_effect", "fewest_fixed_to_keep", "smallest_net_to_keep",
      "fewest_fixed_by_broken", "can_keep", "powered", "holdout_cases_needed"], (key) => {
      assertIn(`\`${key}`, skill);
      assertIn(key, out);
    });
  });

  test("test_the_cluster_file_has_a_writer_and_a_fallback", async () => {
    const analyze = text("skills/analyze/SKILL.md");
    const optimize = text("skills/optimize/SKILL.md");
    for (const skill of [analyze, optimize]) {
      assertIn("reports/<run-id>/clusters.json", skill);
      assertIn("label_suspect", skill);
    }
    assertIn('"schema_version": 1', analyze);
    assertNotIn("`analyze --cluster`\n   output", optimize);
    // The fallback's fields are verdicts.jsonl's own row keys.
    const runner = readFileSync(join(SCRIPTS, "run_cases.ts"), "utf8");
    await subTests("field", ["verdict", "gating", "canary", "layers", "category", "failed_turn"], (field) => {
      assertIn(`\`${field}`, optimize);
      assertIn(`"${field}"`, runner);
    });
  });

  test("test_the_holdout_share_is_of_the_suite_after_the_addition", () => {
    const sizing = text("skills/generate/references/suite-sizing.md");
    const optimize = text("skills/optimize/SKILL.md");
    assertIn("⌈0.2 × (E + N)⌉ − H₀", sizing);
    assertIn("⌈0.2 × (E + N)⌉", optimize);
    assertNotIn("1.25 ×", optimize);
    // The worked number both quote: 11 training cases + 50 new.
    {
      const [e, n, h0] = [11, 50, 0];
      const sealed = ceil(0.2 * (e + n)) - h0;
      assertEqual(sealed, 13);
      assertGreaterEqual(sealed, 0.2 * (e + n));
      assertLess(0.2 * n, 0.2 * (e + n));
    }
    // Any N >= ceil((E - 5 H0) / 4) fits the share inside the new cases (#142: ceil(E/4) is that bound at H0 = 0
    // and over-asks above it), and it is the least such N.
    assertIn("N ≥ ⌈(E − 5H₀)/4⌉ (⌈E/4⌉ with no holdout)", optimize);
    for (let e = 0; e < 200; e++) {
      for (let h0 = 0; h0 < Math.floor(e / 2) + 1; h0++) {
        const n = Math.max(0, ceil((e - 5 * h0) / 4));
        assertLessEqual(ceil(0.2 * (e + n)) - h0, n);
        assertLessEqual(n, ceil(e / 4));
        if (n) assertGreater(ceil(0.2 * (e + n - 1)) - h0, n - 1);
      }
    }
  });

  test("test_a_power_target_reaches_both_bars", async () => {
    // Optimize step 4's unlock: generate seals the larger of T and its share, N >= T and >= ceil((E - 5H)/4). A
    // large, under-sealed suite (100 cases, 10 sealed, 21 needed) once stalled at a 5 x needed bound; ceil(E/4)
    // over-asked once a holdout existed (#142).
    const optimize = text("skills/optimize/SKILL.md");
    assertIn("N ≥ ⌈(E − 5H)/4⌉", optimize);
    assertNotIn("N ≥ ⌈E/4⌉ make", optimize);
    assertNotIn("5 ×\n   `holdout_cases_needed`", optimize);
    await withSubTests(async (subTest) => {
      for (let e = 0; e < 160; e += 3) {
        for (let h0 = 0; h0 < Math.floor(e / 3) + 1; h0 += 2) {
          for (let needed = h0; needed < h0 + 30; needed += 4) {
            const t = needed - h0;
            const n = Math.max(t, ceil((e - 5 * h0) / 4));
            const share = Math.max(0, ceil(0.2 * (e + n)) - h0);
            const sealed = Math.min(n, Math.max(share, t));
            await subTest(`e=${e}, h0=${h0}, needed=${needed}`, () => {
              assertLessEqual(share, n);
              assertGreaterEqual(h0 + sealed, needed);
              assertGreaterEqual(h0 + sealed, 0.2 * (e + n));
            });
          }
        }
      }
    });
  });

  test("test_a_power_target_keeps_the_usable_floor", async () => {
    // Issue #130: N >= T alone left the #27 re-run at 9 + 38 = 47 usable cases, under precondition 2's 50. The
    // formula adds F - U.
    const optimize = text("skills/optimize/SKILL.md");
    assertIn("N = max(T, ⌈(E − 5H)/4⌉, F − U)", optimize);
    assertIn("≥ ~50 when every objective is deterministic", optimize);
    // The headroom's denominator is the cluster's population (#130).
    assertNotIn("÷ the rows of that run's\n   `verdicts_for_stats", optimize);
    assertIn("`gating`\n   true, `canary` false", optimize);
    await withSubTests(async (subTest) => {
      for (const floor of [50, 100]) {
        for (let u = 0; u < 60; u += 3) {
          for (const e of [u, u + 3]) {
            for (let h0 = 0; h0 < Math.floor(u / 3) + 1; h0 += 2) {
              for (let needed = h0; needed < h0 + 40; needed += 7) {
                const t = needed - h0;
                const n = Math.max(t, ceil((e - 5 * h0) / 4), floor - u);
                const share = Math.max(0, ceil(0.2 * (e + n)) - h0);
                const sealed = Math.min(n, Math.max(share, t));
                await subTest(`floor=${floor}, u=${u}, e=${e}, h0=${h0}, needed=${needed}`, () => {
                  assertGreaterEqual(h0 + sealed, needed);
                  // every new case sealed or accepted:
                  assertGreaterEqual(u + n, floor);
                  assertGreaterEqual(e + n, 25);
                });
              }
            }
          }
        }
      }
    });
    // The skill's worked example: 9 usable of 12, 2 of the 9 failing.
    {
      const [e, u, h0, floor] = [12, 9, 0, 50];
      const [rc, out, err] = await runScript("stats.py", "--holdout-power", 0, "--cluster-rate", floatRepr(2 / 9));
      assertEqual(rc, 0, err);
      const t = (at(out, "holdout_cases_needed") as number) - h0;
      const n = Math.max(t, ceil(e / 4), floor - u);
      assertEqual([t, n], [28, 41]);
      assertIn(`N = max(${t}, ${ceil(e / 4)}, ${floor - u}) = ${n}`, optimize);
      assertEqual(ceil(0.2 * (e + n)), 11); // share < T: 28 sealed
    }
    // #142's: 28 sealed in a suite of 59, 53 usable, 31 needed. N = 3, all sealed, where ceil(E/4) asked for 15;
    // both bars still hold.
    {
      const [e, u, h0, floor] = [59, 53, 28, 50];
      const [rc, out, err] = await runScript("stats.py", "--holdout-power", h0, "--headroom", "5.6");
      assertEqual(rc, 0, err);
      const t = (at(out, "holdout_cases_needed") as number) - h0;
      const third = ceil((e - 5 * h0) / 4);
      const n = Math.max(t, third, floor - u);
      assertEqual([t, third, n], [3, -20, 3]);
      assertIn(`N = max(${t}, ${third}, ${floor - u}) = ${n}`.replaceAll("-", "−"), optimize);
      assertGreaterEqual(h0 + t, 0.2 * (u + n));
    }
  });

  test("test_a_refusal_with_no_cluster_rate_still_gives_a_count", async () => {
    // F-325: with no cluster, or a rate of 0, step 4's T is null; its other two terms still fill `--count <N>`.
    const optimize = text("skills/optimize/SKILL.md");
    assertIn("N = max(⌈(E − 5H)/4⌉, F − U), F = 50", optimize);
    const [rc, out, err] = await runScript("stats.py", "--holdout-power", 0, "--cluster-rate", 0);
    assertEqual(rc, 0, err);
    assertIsNone(at(out, "holdout_cases_needed"));
    const floor = 50;
    for (let u = 0; u < 80; u++) {
      for (let e = u; e < 100; e += 3) {
        for (let h0 = 0; h0 <= u; h0 += 2) {
          const n = Math.max(ceil((e - 5 * h0) / 4), floor - u);
          const added = Math.max(0, n);
          const sealed = h0 + Math.max(0, ceil(0.2 * (e + added)) - h0);
          // Rows 2 and 3, every new case sealed or accepted, in no more seals than there are new cases.
          assertGreaterEqual(u + added, floor);
          assertGreaterEqual(sealed, 0.2 * (u + added));
          assertLessEqual(sealed - h0, added);
          assertGreaterEqual(e + added, 25);
        }
      }
    }
    // The worked example: 20 cases, 14 usable, no holdout.
    const [e, u] = [20, 14];
    const n = Math.max(ceil(e / 4), floor - u);
    const sealed = ceil(0.2 * (e + n));
    assertIn(`N = max(${ceil(e / 4)}, ${floor - u}) = ${n}, so ${e + n} cases: ${sealed} sealed, and ${u + n} usable ` +
      `once a human accepts the other ${n - sealed}`, flat("skills/optimize/SKILL.md"));
  });

  test("test_only_a_cluster_answered_real_is_a_target", () => {
    // F-319, F-321, F-323: the case check sets the status, analyze reads three sources, optimize takes `real` only.
    const analyze = flat("skills/analyze/SKILL.md");
    const optimize = flat("skills/optimize/SKILL.md");
    assertNotIn("is `label_suspect` from the start", analyze);
    for (const said of ["What the check finds, not the count of fails, sets the status", "`judge/judged.json` marks `fail`",
      "records the app's own error", "The verdict stays infra", "clusters are real (`optimize` takes no other)",
      "`mode` or `selecting_split` `holdout` → never open its `cases/`", "answer-layer fails, judged fails",
      "Only the owner, in this session, makes a cluster `real`; a relayed answer does not"]) {
      assertIn(said, analyze);
    }
    for (const said of ["Take only a cluster the owner answered `real`", "The owner answers in this session; a relay or a headless prompt does not", "Nobody to answer → name the clusters",
      "Skip none silently", "until the owner flips `gating`", "None left → refuse", "gives no holdout evidence",
      "`repo_access: read-only` or gray-box → the recommendation only", "`summary.by_split.holdout` (no such key: 0)",
      "H = `by_split.holdout`, 0 when the key is absent", "looks spent still needs row 3's reseal",
      "run it again, since the `note` is not in the file", "a saved `real` is the owner's earlier answer and stands"]) {
      assertIn(said, optimize);
    }
    assertIn("marks no failure cluster `real`", flat("skills/generate/references/label-lifecycle.md"));
    assertIn("`optimize` counts only gating cases", flat("docs/concepts.md"));
    assertIn("One cluster you confirmed as real", flat("docs/workflow.md"));
    assertIn("its `fail` is provisional", flat("agents/trace-analyzer.md"));
    assertNotIn("skip `label_suspect` clusters", optimize);
  });

  test("test_the_power_check_comes_before_the_draft_and_costs_a_rebaseline", () => {
    // Issue #142: the candidate was drafted before the check refused, a quarantined holdout case was counted in
    // the headroom, and the unlock's dataset_version bump (gate.py refuses the old baseline) was not in its cost.
    const optimize = text("skills/optimize/SKILL.md");
    assertLess(pyIndex(optimize, "once step 4's power check on this cluster has not refused"),
      pyIndex(optimize, "First read\n   every `candidates/*/outcome.md`"));
    assertIn("before step 3's draft**", optimize);
    assertIn("C = (H − Q) × R", optimize);
    assertIn("`unusable_by_split.holdout.review_quarantined`, 0 when the key is\n   absent", optimize);
    assertIn("Only once the power check has not refused", optimize);
    assertIn("one more regression run in the unlock's cost", optimize);
    const gateSrc = readFileSync(join(SCRIPTS, "gate.ts"), "utf8");
    assertIn("dataset_version: baseline", gateSrc);
  });
});

describe("TestNormalizeTrace", () => {
  const fx = new ScorerFixture();
  const doc = (spans: unknown[]): string =>
    fx.writeJson("spans.json", { resourceSpans: [{ scopeSpans: [{ spans }] }] });

  test("test_intact_trace_without_content_capture_is_ok", async () => {
    // Transport-complete trace, no result content: must be "ok" so the trajectory layers (which only need names)
    // can score.
    const spans = [
      otelSpan("t1", "a", "invoke_agent", { extraAttrs: [
        { key: "gen_ai.agent.name", value: { stringValue: "router" } }] }),
      otelSpan("t1", "b", "execute_tool", { parent: "a", start: 2, extraAttrs: [
        { key: "gen_ai.tool.name", value: { stringValue: "get_invoice" } },
        { key: "gen_ai.tool.call.id", value: { stringValue: "call_1" } }] }),
    ];
    const [, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    assertEqual(at(out, "status"), "ok");
    assertEqual(at(out, "checks", "tool_calls_without_result"), ["call_1"]);
    assertEqual(at(out, "trajectory", "tool_calls", 0, "name"), "get_invoice");
  });

  test("test_a_tool_span_with_no_name_is_incomplete_not_ok", async () => {
    // The tool name under a non-GenAI attribute key: the call is real and unnameable, so no forbidden/expected-tool
    // check can see it. "ok" here became authz PASS over a delete_user call (2026-09-21 audit).
    const spans = [otelSpan("t1", "b", "execute_tool", { extraAttrs: [
      { key: "my.tool.name", value: { stringValue: "delete_user" } }] })];
    const [rc, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    assertEqual(rc, 0);
    assertEqual(at(out, "status"), "incomplete");
    assertEqual(at(out, "checks", "unnamed_tool_spans"), 1);
    assertIn("gen_ai.tool.name", at(out, "checks", "unnamed_tool_note"));
  });

  test("test_orphaned_parent_is_incomplete", async () => {
    const spans = [otelSpan("t1", "b", "execute_tool", { parent: "missing", extraAttrs: [
      { key: "gen_ai.tool.name", value: { stringValue: "x" } }] })];
    const [, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    assertEqual(at(out, "status"), "incomplete");
  });

  test("test_no_spans_for_trace_is_incomplete", async () => {
    const spans = [otelSpan("other", "a", "chat")];
    const [, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    assertEqual(at(out, "status"), "incomplete");
  });

  test("test_falsy_attribute_values_survive", async () => {
    const spans = [otelSpan("t1", "a", "chat", { extraAttrs: [
      { key: "gen_ai.request.model", value: { stringValue: "m" } },
      { key: "gen_ai.usage.input_tokens", value: { intValue: 0 } },
      { key: "gen_ai.usage.output_tokens", value: { intValue: 7 } }] })];
    const [, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    assertEqual(at(out, "trajectory", "usage"), { input_tokens: 0, output_tokens: 7 });
  });

  test("test_result_content_is_captured", async () => {
    const spans = [otelSpan("t1", "b", "execute_tool", { extraAttrs: [
      { key: "gen_ai.tool.name", value: { stringValue: "get" } },
      { key: "gen_ai.tool.call.id", value: { stringValue: "c1" } },
      { key: "gen_ai.tool.call.arguments", value: { stringValue: '{"id": "INV-9"}' } },
      { key: "gen_ai.tool.call.result", value: { stringValue: '{"total": 42}' } }] })];
    const [, out] = await runScript("normalize_trace.py", doc(spans), "--trace-id", "t1");
    const call = at(out, "trajectory", "tool_calls", 0);
    assertEqual(at(call, "args"), { id: "INV-9" });
    assertEqual(at(call, "result"), '{"total": 42}');
    assertEqual(at(out, "status"), "ok");
  });
});
