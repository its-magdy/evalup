// tests/test_run_history.py's in-process assertions on _common (TestSeries), on scripts/_common.ts.
//
// test_a_malformed_version_field_excludes_that_run_only: its second half calls _common.scoring_comparison
// in-process and is here. Its first half runs run_history.py and stays in Python until run_history is ported
// (stage 2a), as does test_the_series_rule_is_the_pairwise_rule, which calls run_history.series_key.
import { describe, expect, test } from "bun:test";

import { scoringComparison } from "../scripts/_common.ts";
import { j, jd } from "./twins.ts";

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
});
