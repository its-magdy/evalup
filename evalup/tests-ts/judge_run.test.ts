// tests/test_judge_run.py's in-process tests, on scripts/judge_run.ts. The rest of the file starts judge_run as a
// subprocess and runs against judge_run.ts through the oracle (docs/ts-port-handoff.md §7).
import { describe, expect, test } from "bun:test";

import * as judgeRun from "../scripts/judge_run.ts";

describe("TestReviewFixes", () => {
  test("test_a_long_rule_does_not_make_the_match_explode", () => {
    let hay = [judgeRun.normalise("-".repeat(3000))];
    const quote = Array<string>(6).fill("--9").join(" [REDACTED x] ") + " [REDACTED x] zzz";
    hay = [judgeRun.normalise("--9".repeat(1000))];
    const t0 = performance.now();
    expect(judgeRun.quoteFound(quote, hay)).toBe(false);
    expect((performance.now() - t0) / 1000).toBeLessThan(5);
  });
});
