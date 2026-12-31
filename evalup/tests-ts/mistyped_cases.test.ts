// A case field of the wrong type is a finding (validate_cases) or a refused plan (run_cases), never a stack trace, and
// a mistyped `split` is never read as an open case.
import { describe, test } from "bun:test";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isCanary, isSealed } from "../scripts/_keys.ts";
import { type PyDict, dumps } from "../scripts/_pyjson.ts";
import { sealListing } from "../scripts/prelook_fix.ts";
import { gates } from "../scripts/validate_cases.ts";
import { delIn, setIn } from "./fixtures/lane1-util.ts";
import { assertEqual, assertIn, assertNotIn, withSubTests } from "./support/assert.ts";
import { cli, run } from "./support/proc.ts";
import { makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";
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

  test("test_a_piece_that_joins_two_names_means_both", () => {
    for (const split of ["full-holdout", ["full_holdout"], ["smoke.holdout"], "holdoutfull", ["full", ""], ["smoke", " "]]) {
      assertEqual([split, isSealed(withSplit(split))], [split, true]);
    }
    for (const split of ["smoke-canary", ["full_canary"], "canary.full"]) {
      assertEqual([split, isCanary(withSplit(split)), gates(withSplit(split))], [split, true, false]);
    }
    for (const split of ["full-smoke", ["full_smoke"]]) assertEqual([split, isSealed(withSplit(split))], [split, false]);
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

// [what to break, the value, how the messages name it]. Each one ended a dry run, or the case in a real run, in an
// exception after the calls were paid for.
const UNREADABLE: [string[], unknown[], string][] = [
  [["input"], ["hi", ["hi"], 7, true], "input must be a mapping"],
  [["input", "messages"], [7, true, 1.5], "input.messages must be a list of messages"],
  [["identity"], ["admin", ["admin"], 7], "identity must be a mapping"],
  [["expect"], ["ok", ["ok"], 7, true], "expect must be a mapping"],
  [["expect", "answer"], ["ok", ["ok"], 7], "expect.answer must be"],
  [["expect", "http"], [200, "200", [200]], "expect.http must be a mapping"],
];

describe("TestAFieldNoRunCanRead", () => {
  const suite = validateFixture();
  const fx = runnerFixture();

  test("test_the_validator_reports_it_and_goes_on", async () => {
    await withSubTests(async (subTest) => {
      for (const [path, values, named] of UNREADABLE) {
        for (const value of values) {
          await subTest(`${path.join(".")}=${dumps(pd(value))}`, async () => {
            const bad = goodCase("c-bad");
            setIn(bad, ...path, pd(value));
            const [rc, out, err] = await suite.validate([bad, goodCase("c-other", { test_type: "NOPE" })]);
            assertEqual([rc, err], [1, ""]);
            const found = findingsOf(out).filter((f) => ["bad_case_shape", "bad_expect_shape"].includes(f.get("code") as string));
            assertEqual(found.map((f) => [f.get("case_id"), f.get("severity")]), [["c-bad", "ERROR"]]);
            assertIn(named, found[0]?.get("message"));
            assertIn("bad_test_type", suite.codes(out));
            assertNotIn("not_one_user_message", suite.codes(out));
          });
        }
      }
    });
  });

  test("test_the_runner_refuses_the_plan_before_anything_is_sent", async () => {
    await withSubTests(async (subTest) => {
      for (const [path, values, named] of UNREADABLE) {
        for (const value of values) {
          for (const flags of [["--dry-run"], []]) {
            await subTest(`${path.join(".")}=${dumps(pd(value))} ${flags.join("")}`, async () => {
              const bad = makeCase("c-bad");
              setIn(bad, ...path, pd(value));
              const [rc, payload, proc] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl, [makeCase("c-ok"), bad]),
                { extraArgv: flags, env: { EVALUP_TRUST_ADAPTER: "1" } });
              assertEqual([rc, proc.stderr], [2, ""], proc.stdout);
              assertIn(`cases[1] (c-bad) ${named}`, at(payload, "error"));
              assertEqual(fx.app.calls.length, 0);
            });
          }
        }
      }
    });
  });

  test("test_a_turn_is_named", async () => {
    const convo = conversation("c-convo", [{ user: "one", expect: { answer: "ok" } }, { user: "two" }],
      { split: ["full", "smoke"], expect: { http: 200 } });
    const [rc, payload] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl, [convo]), { extraArgv: ["--dry-run"] });
    assertEqual(rc, 2);
    assertIn("(c-convo) turn 1's expect.answer must be a mapping, got str", at(payload, "error"));
    const [, out] = await suite.validate([convo]);
    assertIn("turn 2's expect.http must be a mapping", dumps(findingsOf(out)));
  });

  test("test_what_ran_before_still_runs", async () => {
    // An empty value reads as absent, and a mistyped field nothing trips on is left to the validator.
    for (const [path, value] of [[["identity"], ""], [["identity"], []], [["expect", "http"], false], [["expect", "http"], {}],
      [["input", "messages"], "hi"], [["input"], []], [["persona"], 7], [["tags"], null]] as [string[], unknown][]) {
      const c = makeCase("c-0001");
      setIn(c, ...path, pd(value));
      if (value === null) delIn(c, ...path);
      const [rc, , proc] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl, [c]), { extraArgv: ["--dry-run"],
        env: { EVALUP_TRUST_ADAPTER: "1" } });
      assertEqual([path, value, rc], [path, value, 0], proc.stdout + proc.stderr);
    }
  });
});

describe("TestPrelookFix", () => {
  test("test_a_mistyped_split_is_not_a_training_case_and_a_mistyped_template_is_no_crash", () => {
    const [open, hidden] = [goodCase("c-open", { template_id: ["t"] }), goodCase("c-hidden", { split: { holdout: true } })] as [PyDict, PyDict];
    const listing = sealListing([open, hidden], []);
    assertIn("c-hidden", dumps(listing));
    assertNotIn("c-open", dumps(listing));
  });
});

describe("TestMakePlan", () => {
  const fx = validateFixture();

  test("test_a_mistyped_case_elsewhere_in_the_suite_does_not_stop_it_and_is_not_planned", async () => {
    for (const [field, value] of [["split", 7], ["split", true], ["split", "smoke"], ["expect", "ok"], ["expect", [7]]] as [string, unknown][]) {
      const doc = fx.writeJson("converted.json", { adapter: makePlan(fx.tmp, "http://127.0.0.1:1").get("adapter"),
        capability_matrix: { answer_quality: { enabled: true } }, scoring: {}, profile: {}, manifest: { dataset_version: 1 },
        cases: [makeCase("c-ok", { expect: { route: "r" } }), makeCase("c-bad", { unit: "other", [field]: value })] });
      for (const [tag, code] of [["r", 0], ["no-such-tag", 2]] as [string, number][]) {
        const proc = await run([...cli("make_plan.ts"), doc, "--state-dir", fx.tmp, "--mode", "targeted", "--tag", tag]);
        assertEqual([field, value, proc.code], [field, value, code], proc.stdout + proc.stderr);
        assertNotIn("c-bad", proc.stdout);
      }
    }
  });
});

// #337: a suite that skipped validate-cases is still not run with a case whose split is bad_split.
describe("TestAMistypedSplitIsNotPlannedOrRun", () => {
  const suite = validateFixture();
  const fx = runnerFixture();
  const MISTYPED = [["full", "smoke", "Holdout"], ["full", "smoke", "Canary"], ["full", "smoke", ""], ["smoke", "full", 7]];
  const said = (proc: { stdout: string; stderr: string }): string => proc.stdout + proc.stderr;
  const unnamed = (text: string): void => ["c-secret", "Holdout", "Canary"].forEach((word) => assertNotIn(word, text));

  test("test_make_plan_refuses_a_chosen_one_with_a_count_and_writes_no_plan", async () => {
    for (const split of MISTYPED) {
      const doc = suite.writeJson("converted.json", { adapter: makePlan(suite.tmp, "http://127.0.0.1:1").get("adapter"),
        capability_matrix: { answer_quality: { enabled: true } }, scoring: {}, profile: {}, manifest: { dataset_version: 1 },
        cases: [makeCase("c-ok"), makeCase("c-secret", { split })] });
      const out = join(suite.tmp, "plan.json");
      const proc = await run([...cli("make_plan.ts"), doc, "--state-dir", suite.tmp, "--mode", "regression", "-o", out]);
      assertEqual([split, proc.code, existsSync(out)], [split, 2, false], said(proc));
      assertIn("1 of the 2 case(s) chosen for the 'full' split have a split that is not a list of", said(proc));
      unnamed(said(proc));
    }
  });

  const ids = (...lines: string[]): string => {
    const path = join(suite.tmp, "ids.txt");
    writeFileSync(path, lines.join("\n") + "\n");
    return path;
  };
  const planned = async (cases: unknown[], ...argv: string[]): Promise<[number, boolean, string]> => {
    const doc = suite.writeJson("converted.json", { adapter: makePlan(suite.tmp, "http://127.0.0.1:1").get("adapter"),
      capability_matrix: { answer_quality: { enabled: true } }, scoring: {}, profile: {}, manifest: { dataset_version: 1 }, cases });
    const out = join(suite.tmp, "plan.json");
    rmSync(out, { force: true });
    const proc = await run([...cli("make_plan.ts"), doc, "--state-dir", suite.tmp, "-o", out, ...argv]);
    return [proc.code, existsSync(out), said(proc)];
  };

  test("test_make_plan_looks_only_at_the_cases_a_cases_from_list_leaves_in_the_plan", async () => {
    for (const split of MISTYPED) {
      const cases = [makeCase("c-ok"), makeCase("c-also"), makeCase("c-secret", { split })];
      const without = ids("c-ok");
      const [rc, wrote, text] = await planned(cases, "--mode", "targeted", "--cases-from", without);
      assertEqual([split, rc, wrote], [split, 0, true], text);
      unnamed(text);
      const listed = ids("c-ok", "c-secret");
      const [rc2, wrote2, text2] = await planned(cases, "--mode", "targeted", "--cases-from", listed);
      assertEqual([split, rc2, wrote2], [split, 2, false], text2);
      assertIn("1 of the 2 case(s) chosen for the 'full' split have a split that is not a list of", text2);
      unnamed(text2);
    }
  });

  test("test_make_plan_does_not_refuse_for_one_in_a_split_the_mode_does_not_choose", async () => {
    for (const [mode, split] of [["regression", ["smoke", "Holdout"]], ["smoke", ["full", "Canary"]], ["regression", ["holdout", "Canary"]]] as [string, string[]][]) {
      const [rc, wrote, text] = await planned([makeCase("c-ok"), makeCase("c-secret", { split })], "--mode", mode);
      assertEqual([mode, split, rc, wrote], [mode, split, 0, true], text);
      unnamed(text);
    }
  });

  test("test_make_plan_in_holdout_mode_refuses_a_holdout_case_with_a_mistyped_canary", async () => {
    const [rc, wrote, text] = await planned([makeCase("c-ok", { split: ["holdout"] }), makeCase("c-secret", { split: ["holdout", "Canary"] })],
      "--mode", "holdout");
    assertEqual([rc, wrote], [2, false], text);
    assertIn("1 of the 2 case(s) chosen for the 'holdout' split have a split that is not a list of", text);
    unnamed(text);
  });

  test("test_run_cases_refuses_it_by_index_before_anything_is_written_or_sent_and_on_a_resume", async () => {
    for (const split of MISTYPED) {
      const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-ok"), makeCase("c-secret", { split })]);
      for (const flags of [["--dry-run"], [], ["--resume"]]) {
        const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: flags, env: { EVALUP_TRUST_ADAPTER: "1" } });
        assertEqual([split, flags, rc], [split, flags, 2], said(proc));
        assertIn("cases[1] has a split that is not a list of full, smoke, holdout, canary", at(payload, "error"));
        unnamed(said(proc));
      }
      assertEqual([fx.app.calls.length, readdirSync(fx.state), readdirSync(join(fx.state, "reports"))], [0, ["reports"], []]);
    }
  });

  test("test_a_list_of_legal_names_is_planned_and_run_as_before", async () => {
    for (const split of [["smoke", "full"], ["smoke", "full", "canary"], ["full", "smoke", "holdout"]]) {
      const [rc, , proc] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { split })]),
        { extraArgv: ["--dry-run"], env: { EVALUP_TRUST_ADAPTER: "1" } });
      assertEqual([split, rc], [split, 0], said(proc));
    }
  });
});
