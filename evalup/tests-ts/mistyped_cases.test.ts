// A case field of the wrong type is a finding (validate_cases) or a refused plan (run_cases), never a stack trace, and
// a mistyped `split` is never read as an open case.
import { describe, test } from "bun:test";

import { isCanary, isSealed } from "../scripts/_keys.ts";
import { type PyDict, dumps } from "../scripts/_pyjson.ts";
import { gates } from "../scripts/validate_cases.ts";
import { assertEqual, assertIn, assertNotIn, withSubTests } from "./support/assert.ts";
import { pd } from "./support/runner.ts";
import { aRule, conversation, findingsOf, goodCase, validateFixture } from "./fixtures/lane3-validate.ts";
import { at } from "./twins.ts";

const withSplit = (split: unknown): PyDict => pd({ split }) as PyDict;

describe("TestMeantSplits", () => {
  test("test_what_could_have_been_meant_as_sealed_is_withheld", () => {
    for (const split of [["holdout"], ["full", "holdout"], "holdout", "Holdout", " holdout ", "full, holdout", "hold-out",
      "holdot", ["Holdout"], ["full", "holdot"], [["holdout"]], { holdout: true }, { holdout: null }, { split: "holdout" },
      true, false, 7, 0, 1.5, "", "x", {}, [null], [7], ["full", true], [[]]]) {
      assertEqual([split, isSealed(withSplit(split))], [split, true]);
    }
  });

  test("test_what_names_only_open_splits_is_not", () => {
    for (const split of [null, [], ["full"], ["full", "smoke", "canary"], "full", "smoke", "Full", "full, smoke", ["ful"],
      { full: true }, [["smoke"]], "canary"]) {
      assertEqual([split, isSealed(withSplit(split))], [split, false]);
    }
  });

  test("test_a_mistyped_canary_never_gates", () => {
    for (const split of [["canary"], "canary", "Canary", "smoke canary", { canary: true }, [["canary"]], ["full", "Canary"]]) {
      assertEqual([split, isCanary(withSplit(split)), gates(withSplit(split))], [split, true, false]);
    }
    for (const split of [["full"], "full", ["holdout"], null]) assertEqual(gates(withSplit(split)), true);
  });
});

describe("TestMistypedSplit", () => {
  const fx = validateFixture();
  const profile = pd({ schema_version: 1, business_rules: [aRule("read-only")] });

  test("test_it_is_bad_split_and_the_other_findings_are_still_there", async () => {
    await withSubTests(async (subTest) => {
      for (const split of [true, 7, 1.5, "holdout", "canary", { holdout: true }, [["holdout"]], [{ x: 1 }], [7]]) {
        await subTest(`split=${dumps(pd(split))}`, async () => {
          const flags = ["--profile", fx.writeJson("profile.json", profile), "--manifest", fx.writeJson("manifest.json",
            pd({ schema_version: 1, cases: 2, splits: { full: 1 }, coverage_grid: { by_unit: { billing: { total: 1 } } } }))];
          const [rc, out, err] = await fx.validate([goodCase("c-bad", { split, covers: ["read-only"] }),
            goodCase("c-other", { test_type: "NOPE", covers: ["read-only"] })], ...flags);
          assertEqual(err, "");
          assertEqual(rc, 1);
          const codes = findingsOf(out).filter((f) => f.get("severity") === "ERROR").map((f) => [f.get("case_id"), f.get("code")]);
          assertEqual(codes.slice(0, 2), [["c-bad", "bad_split"], ["c-other", "bad_test_type"]]);
        });
      }
    });
  });

  test("test_a_conversation_whose_split_is_text_canary_is_a_canary", async () => {
    const [, out] = await fx.validate([conversation("c-convo", null, { split: { canary: true } })]);
    assertIn("multi_turn_canary", fx.codes(out));
  });

  test("test_the_rule_report_counts_it_and_never_names_it", async () => {
    const argv = ["--profile", fx.writeJson("profile.json", profile)];
    for (const split of [["holdout"], "Holdout", true, 7, { holdout: true }]) {
      const [, out] = await fx.validate([goodCase("c-open", { covers: ["read-only"] }),
        goodCase("c-hidden", { split, covers: ["read-only", "no-such-rule"] })], ...argv);
      assertEqual(at(out, "summary", "traceability", "rules", "read-only", "cases"), ["c-open"]);
      assertEqual(at(out, "summary", "traceability", "rules", "read-only", "holdout_cases"), 1);
      const dangling = findingsOf(out).filter((f) => f.get("code") === "dangling_cover");
      assertEqual(dangling.map((f) => f.get("case_id")), [null]);
      assertNotIn("c-hidden", dumps(dangling));
    }
  });

  test("test_what_a_mistyped_element_holds_is_not_printed", async () => {
    const [, out] = await fx.validate([goodCase("c-bad", { split: [{ holdout: "private words" }] })]);
    assertNotIn("private words", dumps(findingsOf(out)));
  });
});
