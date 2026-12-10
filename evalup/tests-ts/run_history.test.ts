// tests/test_run_history.py's in-process tests, on scripts/run_history.ts and scripts/_common.ts: TestExactNull
// (the exact null's arithmetic), the in-process halves of TestSeries, TestMetrics' number() check, and
// TestOutputAndErrors' --help/--version check (which reads run_history.HARNESS_VERSION). The rest of the file
// starts run_history as a subprocess and runs against run_history.ts through the oracle (docs/ts-port-handoff.md
// §7).
//
// test_a_malformed_version_field_excludes_that_run_only: its first half runs the script (oracle), its second half
// calls _common.scoring_comparison in-process and is here.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { scoringComparison } from "../scripts/_common.ts";
import { type JsonValue, type PyDict, type PyFloat, pyEq } from "../scripts/_pyjson.ts";
import { toNumber } from "../scripts/_pynum.ts";
import {
  ArithmeticError,
  HARNESS_VERSION,
  inversionDistribution,
  mannKendallExact,
  number,
  polyDivideExact,
  runIdTime,
  seriesKey,
} from "../scripts/run_history.ts";
import { SCRIPTS, j, jd } from "./twins.ts";

const big = (xs: number[]): bigint[] => xs.map((x) => BigInt(x));
const num = (x: JsonValue | undefined): number => toNumber(x as number | PyFloat);

describe("TestExactNull", () => {
  test("test_the_null_for_distinct_values_is_the_mahonian_row", () => {
    // Permutations of 5 by inversion count. Textbook, checkable by hand.
    expect(inversionDistribution([1, 1, 1, 1, 1])).toEqual(big([1, 4, 9, 15, 20, 22, 20, 15, 9, 4, 1]));
  });

  test("test_the_null_sums_to_the_number_of_orderings", () => {
    for (const [sizes, total] of [
      [[1, 1, 1], 6],
      [[2, 1], 3],
      [[2, 2], 6],
      [[3, 1, 1], 20],
      [[1, 1, 1, 1, 1, 1], 720],
    ] as [number[], number][]) {
      expect(inversionDistribution(sizes).reduce((s, x) => s + x, 0n)).toBe(BigInt(total));
    }
  });

  test("test_ties_shrink_the_null_instead_of_being_corrected_for", () => {
    // aab/aba/baa -- three orderings, one each at 0, 1 and 2 inversions.
    expect(inversionDistribution([2, 1])).toEqual(big([1, 1, 1]));
  });

  test("test_the_division_is_asserted_exact_not_rounded", () => {
    expect(() => polyDivideExact(big([1, 0, 1]), big([1, 1]))).toThrow(ArithmeticError);
  });

  const drift = (values: number[], alpha = 0.05, maxRuns?: number): PyDict =>
    maxRuns === undefined ? mannKendallExact(values, alpha) : mannKendallExact(values, alpha, maxRuns);

  test("test_a_perfect_increase_gets_the_exact_two_over_n_factorial", () => {
    const block = drift([0.1, 0.2, 0.3, 0.4, 0.5]);
    expect(block.get("direction")).toBe("increasing");
    expect(block.get("discordant_pairs")).toBe(0);
    expect(block.get("s")).toBe(10);
    expect(num(block.get("p_increasing_one_sided"))).toBeCloseTo(1 / 120, 6);
    expect(num(block.get("p_two_sided"))).toBeCloseTo(2 / 120, 6);
    expect(block.get("flagged")).toBe(true);
  });

  test("test_the_test_is_symmetric_under_reversing_time", () => {
    const up = drift([0.1, 0.3, 0.35, 0.4, 0.9]);
    const down = drift([0.9, 0.4, 0.35, 0.3, 0.1]);
    expect(pyEq(up.get("p_two_sided"), down.get("p_two_sided"))).toBe(true);
    expect(up.get("direction")).toBe("increasing");
    expect(down.get("direction")).toBe("decreasing");
    expect(up.get("s")).toBe(-(down.get("s") as number));
  });

  test("test_the_erosion_review_4_9_describes_is_what_this_catches", () => {
    // Every pairwise diff is tiny, the sequence is monotone, and no pairwise gate would ever have said anything.
    const block = drift([0.9, 0.88, 0.86, 0.84, 0.82, 0.8]);
    expect(block.get("direction")).toBe("decreasing");
    expect(block.get("flagged")).toBe(true);
    expect(num(block.get("p_two_sided"))).toBeCloseTo(2 / 720, 6);
  });

  test("test_cox_stuart_could_not_have_flagged_that_series_at_all", () => {
    // At n=6 Cox-Stuart's smallest attainable two-sided p is 2*(1/2)**3 = 0.25.
    const coxStuartFloor = 2 * 0.5 ** 3;
    expect(coxStuartFloor).toBeGreaterThan(0.05);
    const block = drift([0.9, 0.88, 0.86, 0.84, 0.82, 0.8]);
    expect(num(block.get("p_floor"))).toBeLessThan(0.05);
    expect(num(block.get("p_floor"))).toBeLessThan(coxStuartFloor);
  });

  test("test_a_flat_series_is_not_tested_rather_than_scored_p_one", () => {
    const block = drift([0.5, 0.5, 0.5, 0.5]);
    expect(block.get("tested")).toBe(false);
    expect(block.get("reason")).toContain("same value");
  });

  test("test_two_runs_report_that_rejection_was_impossible", () => {
    const block = drift([0.9, 0.1]);
    expect(block.get("tested")).toBe(true);
    expect(pyEq(block.get("p_two_sided"), 1.0)).toBe(true);
    expect(pyEq(block.get("p_floor"), 1.0)).toBe(true);
    expect(block.get("underpowered")).toBe(true);
    expect(block.get("flagged")).toBe(false);
  });

  test("test_underpowered_marks_the_n_where_no_flag_is_reachable", () => {
    // n=4 distinct: floor is 2/24 = 0.083 > 0.05, so a perfectly monotone four-run slide CANNOT flag.
    const block = drift([0.4, 0.3, 0.2, 0.1]);
    expect(block.get("underpowered")).toBe(true);
    expect(block.get("flagged")).toBe(false);
    expect(num(block.get("p_floor"))).toBeCloseTo(2 / 24, 6);
    // And n=5 is where it becomes reachable.
    expect(drift([0.5, 0.4, 0.3, 0.2, 0.1]).get("underpowered")).toBe(false);
  });

  test("test_one_run_is_not_a_trend", () => {
    expect(drift([0.5]).get("tested")).toBe(false);
  });

  test("test_the_cap_refuses_rather_than_approximating", () => {
    const block = drift(
      Array.from({ length: 10 }, (_, i) => i / 100),
      0.05,
      5,
    );
    expect(block.get("tested")).toBe(false);
    expect(block.get("reason")).toContain("substitutes no approximation");
  });

  test("test_no_normal_approximation_appears_in_the_source", () => {
    // The house rule, mechanically, on the port: outside the leading comment block.
    const lines = readFileSync(join(SCRIPTS, "run_history.ts"), "utf8").split("\n");
    const firstCode = lines.findIndex((line) => !line.startsWith("//"));
    const code = lines.slice(firstCode).join("\n");
    for (const banned of ["NormalDist", "inv_cdf", "sqrt"]) expect(code).not.toContain(banned);
  });
});

describe("TestSeries", () => {
  test("test_a_malformed_version_field_excludes_that_run_only", () => {
    // The shared rule: never comparable, not even to itself; never a crash, whatever the shape.
    const good = jd('{"scoring_version": 1, "harness_version": "0.1.0"}');
    for (const text of [
      '{"harness_version": []}',
      '{"harness_version": null}',
      '{"scoring_version": true}',
      '{"scoring_version": 1.0}',
      '{"scoring_version": [1]}',
      "[]",
      '"x"',
    ]) {
      const bad = j(text);
      for (const [a, b] of [
        [bad, bad],
        [bad, good],
        [good, bad],
      ]) {
        const [comparable, mismatch, warning] = scoringComparison(a, b);
        expect(comparable).toBe(false);
        expect(mismatch).toContain("malformed version field");
        expect(warning).toBeTruthy();
      }
    }
  });

  test("test_the_series_rule_is_the_pairwise_rule", () => {
    // One rule (_common.scoring_key): two records share a series key on the scoring axis exactly when
    // scoring_comparison calls them comparable -- including the pre-field fallbacks.
    const records = [
      '{"scoring_version": 1, "harness_version": "0.1.0"}',
      '{"scoring_version": 1, "harness_version": "0.2.0"}',
      '{"scoring_version": 2, "harness_version": "0.1.0"}',
      '{"harness_version": "0.1.0"}',
      '{"harness_version": "0.0.9"}',
      '{"harness_version": "0.0.8"}',
    ].map((t) => jd(t));
    for (const a of records) {
      for (const b of records) {
        const ka = seriesKey(a);
        const kb = seriesKey(b);
        const same =
          pyEq(ka.get("scoring_version"), kb.get("scoring_version")) &&
          pyEq(ka.get("harness_version"), kb.get("harness_version"));
        expect([a, b, scoringComparison(a, b)[0]]).toEqual([a, b, same]);
      }
    }
  });

  test("test_the_run_id_stamp_is_the_fallback_ordering", () => {
    expect(runIdTime("smoke-20260818T183920Z")).toBe("20260818T183920Z");
    expect(runIdTime("nonsense")).toBe("");
    // Lexicographic id order would put holdout-2026... before smoke-2025...; the stamp gets the time right.
    expect(runIdTime("smoke-20251201T000000Z") < runIdTime("full-20260101T000000Z")).toBe(true);
  });
});

describe("TestMetrics", () => {
  test("test_a_boolean_is_never_plotted_as_a_number", () => {
    expect(number(true)).toBeNull();
    expect(number(0)).toBe(0);
  });
});

describe("TestOutputAndErrors", () => {
  test("test_it_answers_help_and_version_like_every_other_script", () => {
    const run = (flag: string): { code: number; out: string } => {
      const p = Bun.spawnSync([process.execPath, join(SCRIPTS, "run_history.ts"), flag], { stdout: "pipe", stderr: "pipe" });
      return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
    };
    for (const flag of ["--help", "--version"]) expect([flag, run(flag).code]).toEqual([flag, 0]);
    expect(run("--version").out).toContain(HARNESS_VERSION);
  });
});
