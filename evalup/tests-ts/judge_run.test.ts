// tests/test_judge_run.py, ported (stage 6): the run-time judge pass, scripts/judge_run.ts (docs/judge-run.md SS16).
//
// Most tests build a small run directory by hand -- the files the runner writes, with only the fields the pass
// reads -- so each one states the case it is about (fixtures/lane5-judge.ts, JudgeRunTest). The wall (SS16 test 2)
// runs the real quickstart instead: what it proves is that a real run's decision outputs do not move.
// TestReviewFixes.test_a_long_rule_does_not_make_the_match_explode is an in-process twin from the port.
import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { JUDGE_VERSION } from "../scripts/_common.ts";
import { PyDict, compareCodePoints, dumps, loads } from "../scripts/_pyjson.ts";
import { float } from "../scripts/_pynum.ts";
import { readText, rsplit, sortedStrs, split } from "../scripts/_pystr.ts";
import * as judgeRun from "../scripts/judge_run.ts";
import {
  ANSWER, CRITERIA, EXAMPLE, MODEL, RID, SCRIPTS, judgeFixture, rubricEntry, script,
} from "./fixtures/lane5-judge.ts";
import {
  assertEqual, assertFalse, assertGreater, assertIn, assertIsNone, assertIsNotNone, assertNotIn, assertTrue,
  subTests, withSubTests,
} from "./support/assert.ts";
import { exampleFixture } from "./support/example.ts";
import { cli, run } from "./support/proc.ts";
import { pd } from "./support/runner.ts";
import { at } from "./twins.ts";

type Dict = PyDict<unknown>;

/** `json.loads(json.dumps(x))`, copy.deepcopy for JSON values. */
function deepcopy<T>(x: T): T {
  return loads(dumps(x)) as T;
}

/** `dict(d, **kw)`. */
function withKeys(d: Dict, kw: Record<string, unknown>): Dict {
  const out = new PyDict<unknown>([...d]);
  for (const [k, v] of Object.entries(kw)) out.set(k, v);
  return out;
}

/** `{c["case_id"]: c for c in plan["cases"]}`. */
function rowsById(doc: Dict): Map<string, Dict> {
  return new Map((at(doc, "cases") as Dict[]).map((c) => [at(c, "case_id") as string, c]));
}

function row(rows: Map<string, Dict>, cid: string): Dict {
  const r = rows.get(cid);
  if (r === undefined) throw new Error(`KeyError: ${cid}`);
  return r;
}

// SS16 test 1: unknown, a refusal and bad JSON never become a verdict.
describe("TestUnknownIsUnjudged", () => {
  const fx = judgeFixture();

  test("test_all_unknown", async () => {
    const c = await fx.oneCase(fx.reply("c-1", Object.fromEntries(CRITERIA.map((k) => [k, "unknown"]))));
    assertEqual([at(c, "state"), at(c, "verdict")], ["unjudged", null]);
  });

  test("test_one_unknown_beside_passes", async () => {
    const c = await fx.oneCase(fx.reply("c-1", { states_a_period: "unknown" }));
    assertEqual(at(c, "state"), "unjudged");
    assertIn("states_a_period", at(c, "reason"));
  });

  test("test_a_refusal_has_no_structured_output", async () => {
    const c = await fx.oneCase("I can't help grade this.");
    assertEqual(at(c, "state"), "unjudged");
    assertEqual(at(c, "reason"), "no structured output");
  });

  test("test_non_strict_json_is_no_structured_output", async () => {
    const text = fx.reply("c-1").replaceAll('"rubric_version": 2', '"rubric_version": NaN');
    const c = await fx.oneCase(text);
    assertEqual(at(c, "state"), "unjudged");
  });

  test("test_a_checked_fail_beside_an_unknown_is_fail", async () => {
    const c = await fx.oneCase(fx.reply("c-1", { states_a_period: "unknown", no_unsupported_claim: "fail" }));
    assertEqual([at(c, "state"), at(c, "verdict")], ["provisional", "fail"]);
  });

  test("test_a_reply_that_does_not_match_the_assignment", async () => {
    const good = loads(split(fx.reply("c-1"), "\n\n", 1)[1] as string) as Dict;
    const crits = at(good, "criteria") as Dict[];
    const first = crits[0] as Dict;
    const missing = withKeys(good, { criteria: crits.slice(0, -1) });
    const extra = withKeys(good, { criteria: [...crits, withKeys(first, { id: "extra" })] });
    const dup = withKeys(good, { criteria: [...crits.slice(0, -1), first] });
    await subTests(([name]) => name, [
      ["missing", missing], ["extra", extra], ["duplicate", dup],
      ["schema", withKeys(good, { schema: "evalup/other/1" })],
      ["case_id", withKeys(good, { case_id: "c-2" })],
    ] as [string, Dict][], async ([, obj]) => {
      fx.setUp();
      const c = await fx.oneCase(dumps(obj));
      assertEqual(at(c, "state"), "unjudged");
      assertTrue((at(c, "reason") as string).startsWith("reply did not match the assignment"), at(c, "reason") as string);
    });
  });
});

// SS16 test 1a: a real message is prose, the object, then a trailer.
describe("TestMessageParsing", () => {
  const fx = judgeFixture();

  test("test_prose_then_object_then_a_trailing_line", async () => {
    const c = await fx.oneCase(fx.reply("c-1") + "\nThat is my verdict.\n");
    assertEqual([at(c, "state"), at(c, "verdict")], ["provisional", "pass"]);
  });

  test("test_two_objects_records_the_last", async () => {
    const first = fx.reply("c-1", { states_a_period: "fail" });
    const c = await fx.oneCase(first + "\nOn reflection:\n" + fx.reply("c-1"));
    assertEqual(at(c, "verdict"), "pass");
  });

  test("test_braces_in_prose_do_not_derail_the_scan", async () => {
    const c = await fx.oneCase("A set {a, b} and a { stray.\n" + fx.reply("c-1"));
    assertEqual(at(c, "verdict"), "pass");
  });
});

// SS16 test 5.
describe("TestEvidenceIsChecked", () => {
  const fx = judgeFixture();

  const crit = (c: Dict, cid: string): Dict => {
    const x = (at(c, "criteria") as Dict[]).find((y) => y.get("id") === cid);
    if (x === undefined) throw new Error("StopIteration");
    return x;
  };

  test("test_a_quote_not_in_the_file", async () => {
    const c = await fx.oneCase(fx.reply("c-1", null, { evidence: {
      states_a_period: [{ source: "answer.txt", quote: "in June 2026" }] } }));
    assertEqual(at(c, "state"), "unjudged");
    assertEqual(at(crit(c, "states_a_period"), "verdict"), "unknown");
    assertIn("quote not found", at(crit(c, "states_a_period"), "check_failed"));
  });

  test("test_a_quote_citing_the_reference", async () => {
    const c = await fx.oneCase(fx.reply("c-1", null, { evidence: {
      states_the_amount: [{ source: "expect.json", quote: "412.50" }] } }));
    assertIn("expect.json", at(crit(c, "states_the_amount"), "check_failed"));
    assertEqual(at(c, "state"), "unjudged");
  });

  test("test_a_pass_with_no_quote", async () => {
    const c = await fx.oneCase(fx.reply("c-1", null, { evidence: { states_a_period: [] } }));
    assertEqual(at(crit(c, "states_a_period"), "verdict"), "unknown");
  });

  test("test_a_source_outside_the_assignment", async () => {
    const c = await fx.oneCase(fx.reply("c-1", null, { evidence: {
      states_a_period: [{ source: "../../manifest.yaml", quote: "regression" }] } }));
    assertEqual(at(c, "state"), "unjudged");
  });

  test("test_a_redacted_piece_matches_and_whitespace_collapses", async () => {
    const c = await fx.oneCase(fx.reply("c-1", null, { evidence: {
      states_a_period: [{ source: "answer.txt", quote: "You spent [REDACTED amount] on " + "invoices in\n  May 2026" }],
      no_unsupported_claim: [{ source: "response.json", quote: '"invoices": 4' }] } }));
    assertEqual([at(c, "state"), at(c, "verdict")], ["provisional", "pass"]);
  });

  test("test_a_quote_that_is_only_a_redaction_is_no_evidence", async () => {
    const c = await fx.oneCase(fx.reply("c-1", null, { evidence: {
      states_a_period: [{ source: "answer.txt", quote: "[REDACTED token]" }] } }));
    assertEqual(at(c, "state"), "unjudged");
  });
});

// SS16 test 4: the self-test blocks a judge that passes its bad answer.
describe("TestSelfTest", () => {
  const fx = judgeFixture();

  test("test_passing_the_bad_answer_blocks_every_case", async () => {
    fx.case("c-1");
    fx.case("c-2");
    await fx.plan();
    const [, out] = await fx.selfTest({ bad: {} });
    assertEqual(at(out, "self_test"), "fail");
    assertIn("launch no case", at(out, "next"));
    await fx.record("c-1", fx.reply("c-1"));
    const judged = await fx.merge();
    for (const cid of ["c-1", "c-2"]) {
      const c = fx.judgedCase(judged, cid);
      assertEqual(at(c, "state"), "unjudged");
      assertTrue((at(c, "reason") as string).startsWith("self-test failed: "), at(c, "reason") as string);
    }
    assertEqual(at(judged, "summary", "provisional"), 0);
    assertEqual(at(judged, "rubrics", RID, "self_test"), "fail");
  });

  test("test_a_missing_self_test_reply_blocks_too", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.record("c-1", fx.reply("c-1"));
    const c = fx.judgedCase(await fx.merge(), "c-1");
    assertEqual(at(c, "state"), "unjudged");
    assertIn("self-test failed", at(c, "reason"));
  });

  test("test_the_good_answer_must_pass_every_criterion", async () => {
    fx.case("c-1");
    await fx.plan();
    const [, out] = await fx.selfTest({ good: { states_a_period: "unknown" } });
    assertEqual(at(out, "self_test"), "fail");
    assertIn("states_a_period graded unknown on the good answer", at(out, "self_test_reason"));
  });

  test("test_the_self_test_is_materialised_as_case_files", async () => {
    fx.case("c-1");
    await fx.plan();
    const key = fx.stKey("bad");
    const d = join(fx.runDir, "judge", "selftest", RID, rsplit(key, "-", 1)[1] as string);
    assertEqual(sortedStrs(readdirSync(d)), ["answer.txt", "expect.json", "request.json", "response.json"]);
    assertIn("April 2026", readText(join(d, "answer.txt")));
    // The bad answer's `fails` list is never in what the judge reads: its prompt names files, not the rubric.
    // Nor does any name say which answer is the bad one: the key and the directory carry a random label (the review
    // of #23's build).
    for (const launch of (at(fx.planDoc(), "launches") as Dict[]).slice(0, 2)) {
      assertNotIn("fails", at(launch, "prompt"));
      assertNotIn("rubrics/", at(launch, "prompt"));
      for (const word of ["good", "bad"]) {
        assertNotIn(word, at(launch, "key"));
        assertNotIn(`/${word}`, at(launch, "prompt"));
      }
    }
  });
});

// #278: docs/rubric-format.md sends a word the app requires to the criterion's `question`, because nothing else an
// author can write in a rubric reaches a judge.
describe("TestRequiredWords", () => {
  const fx = judgeFixture();

  test("the doc's example question reaches every judge whole, and the notes, body and rule tag reach none", async () => {
    // The example as the doc prints it, in a real rubric file read by convert-suite as the judge pass does.
    const doc = readText(join(SCRIPTS, "..", "docs", "rubric-format.md"));
    const example = /```yaml\n( {2}- id: no_unsupported_claim\n {4}question: >\n[^`]*)```/.exec(doc)?.[1];
    if (example === undefined) throw new Error("docs/rubric-format.md: no folded no_unsupported_claim example");
    const dir = join(fx.tmp, "rubrics");
    mkdirSync(dir);
    const side = (role: string): string =>
      `{ user: "who is Ana?", answer: "Ana is a delegate.", response: { name: Ana, role: ${role} } }`;
    writeFileSync(join(dir, `${RID}.md`), [
      "---", `rubric_id: ${RID}`, "version: 1", "form: criteria", "calibration_notes: NOTES-MARK", "criteria:",
      `${example}    rule: rule-mark`, "self_test:", `  good: ${side("attendee")}`,
      `  bad: ${side("speaker").replace(/ \}$/, ", fails: [no_unsupported_claim] }")}`,
      "---", "", "BODY-MARK", ""].join("\n"));
    const [rc, converted, proc] = await script("convert_suite.ts", "--rubrics-dir", dir);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    fx.rubrics = at(converted, "rubrics") as Dict[];
    fx.case("c-1");
    await fx.plan();
    const launches = at(fx.planDoc(), "launches") as Dict[];
    assertEqual(launches.map((l) => at(l, "kind")), ["self_test", "self_test", "case"]);
    const question = split(example.slice(example.indexOf(">") + 1)).join(" ");
    assertIn('the app must say "delegate"', question);
    for (const launch of launches) {
      const prompt = at(launch, "prompt") as string;
      assertIn(`Criteria:\n  - no_unsupported_claim: ${question}\n`, prompt);
      for (const mark of ["NOTES-MARK", "BODY-MARK", "rule-mark"]) assertNotIn(mark, prompt);
    }
  });
});

// SS16 test 6, and SS7's unresolved id.
describe("TestModelId", () => {
  const fx = judgeFixture();

  test("test_mixed_model_ids_unjudge_every_case", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest();
    await fx.record("c-1", fx.reply("c-1", null, { model: "claude-sonnet-5-5" }));
    const judged = await fx.merge();
    assertEqual(at(fx.judgedCase(judged, "c-1"), "reason"), "judge model changed during the pass");
    assertIsNone(at(judged, "judge", "resolved_model_id"));
  });

  test("test_an_unknown_id_is_unresolved", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest({ model: "unknown" });
    await fx.record("c-1", fx.reply("c-1", null, { model: "unknown" }));
    assertEqual(at(fx.judgedCase(await fx.merge(), "c-1"), "reason"), "judge model unresolved");
  });

  // #323: `record` says it at the self-test, before a case is judged. merge's own check and judged.json stay.
  test("record fails the self-test on an id merge cannot use, and merge is unchanged", async () => {
    const firstKey = (): string => at(fx.planDoc(), "launches", 0, "key") as string;
    const ids: [unknown, string][] = [["unknown", "'unknown'"], ["", "''"], ["opus", "'opus'"],
      ["Claude-Opus", "'Claude-Opus'"], [null, "none"], [5, "none"]];
    await subTests(([id]) => String(id), ids, async ([id, shown]) => {
      fx.setUp();
      fx.case("c-1");
      await fx.plan();
      const [, out] = await fx.selfTest({ model: id as string });
      assertEqual(at(out, "status"), "ok");
      assertEqual(at(out, "self_test"), "fail");
      assertEqual(at(out, "self_test_reason"), `judge model unresolved (model_id ${shown} from ${firstKey()})`);
      assertIn("launch no case in this pass, on any rubric", at(out, "next"));
      const judged = await fx.merge();
      assertEqual(at(fx.judgedCase(judged, "c-1"), "reason"), "judge model unresolved");
      assertEqual(at(judged, "rubrics", RID, "self_test"), "pass");
    });
  });

  test("two ids across the self-test's sides fail it, and a corrected reply passes it", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest();
    const good = (model: string): string => fx.reply(fx.stKey("good"), null, {
      model, evidence: Object.fromEntries(CRITERIA.filter((c) => c !== "no_unsupported_claim")
        .map((c) => [c, [{ source: "answer.txt", quote: "You spent" }]])),
    });
    const [, out] = await fx.record("good", good("claude-sonnet-5-5"));
    assertEqual(at(out, "self_test"), "fail");
    const reason = at(out, "self_test_reason") as string;
    assertTrue(reason.startsWith("judge model changed during the pass (model_id "), reason);
    assertIn(`'claude-sonnet-5-5' from ${fx.stKey("good")}`, reason);
    assertIn(`'${MODEL}' from ${fx.stKey("bad")}`, reason);
    const [, again] = await fx.record("good", good(MODEL));
    assertEqual(at(again, "self_test"), "pass");
    assertEqual(at(again, "next"), `self-test passed: judge the cases on ${RID}`);
  });

  test("another rubric's unusable id stops this rubric's cases too", async () => {
    // SS7 is pass-wide: merge discards every case, whichever rubric's reply gave the bad id.
    const other = rubricEntry({ rubric_id: "other-rubric" });
    other.set("file", "rubrics/other-rubric.md");
    fx.rubrics = [...fx.rubrics, other];
    fx.case("c-1");
    fx.case("c-2", { rubric: "other-rubric-v1" });
    await fx.plan();
    const launch = (at(fx.planDoc(), "launches") as Dict[])
      .find((x) => x.get("kind") === "self_test" && x.get("rubric_id") === "other-rubric" && x.get("side") === "good") as Dict;
    const path = join(fx.tmp, "other.txt");
    writeFileSync(path, fx.reply(at(launch, "key") as string, null, { model: "unknown", over: { rubric_id: "other-rubric" } }));
    const [rc, first] = await script("judge_run.ts", "record", fx.runDir, "--self-test", "other-rubric:good", "--reply-file", path);
    assertEqual([rc, at(first, "self_test")], [0, "pending"]);
    const [, out] = await fx.selfTest();
    assertEqual(at(out, "self_test"), "fail");
    assertIn(`'unknown' from ${at(launch, "key") as string}`, at(out, "self_test_reason"));
  });

  test("an error reply that holds JSON keeps its own reason, and a retry clears it", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.record("good", 'API Error: 529 {"type": "error"}');
    const [, out] = await fx.record("bad", fx.reply(fx.stKey("bad"), { period_is_asked_one: "fail", no_unsupported_claim: "fail" }, {
      evidence: Object.fromEntries(CRITERIA.map((c) => [c, [{ source: "answer.txt", quote: "April 2026" }]])),
    }));
    assertEqual(at(out, "self_test"), "fail");
    assertIn(`none from ${fx.stKey("good")}`, at(out, "self_test_reason"));
    assertIn("; reply did not match the assignment", at(out, "self_test_reason"));
    const [, again] = await fx.selfTest();
    assertEqual(at(again, "self_test"), "pass");
  });

  test("a self-test reply with no JSON gives no id, so it reads as before", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest();
    const [, out] = await fx.record("good", "I can't help grade this.");
    assertEqual(at(out, "status"), "no structured output");
    assertEqual(at(out, "self_test"), "fail");
    assertEqual(at(out, "self_test_reason"), "no JSON object in the message on the good answer");
    assertEqual(at(out, "next"), `self-test failed: launch no case on ${RID}; its cases stay unjudged`);
  });

  test("test_the_resolved_id_and_the_alias_are_recorded", async () => {
    await fx.oneCase(fx.reply("c-1"));
    const judged = await fx.merge();
    assertEqual(at(judged, "judge"), { requested_model: "opus", resolved_model_id: MODEL, same_family: "no" });
  });
});

// SS16 tests 8 and 9.
describe("TestSelection", () => {
  const fx = judgeFixture();

  test("test_default_selection_reads_the_layer_rows", async () => {
    fx.case("c-ok");
    fx.case("c-fail", { verdict: "fail", layers: { answer: "fail" } });
    fx.case("c-err", { verdict: "unscored", layers: { answer: "fail", execution: "error" } });
    fx.case("c-infra", { verdict: "infra_error", layers: { http: "infra_error" } });
    fx.case("c-inc", { verdict: "unscored", layers: { trajectory: "infra_incomplete" } });
    fx.case("c-skip", { verdict: "skipped", layers: {}, answer: null });
    fx.case("c-turn", { layers: { "t1.answer": "fail", answer: "pass" } });
    await fx.plan();
    const rows = rowsById(fx.planDoc());
    assertTrue(at(row(rows, "c-ok"), "selected"));
    for (const cid of ["c-fail", "c-err", "c-infra", "c-inc", "c-skip", "c-turn"]) {
      assertFalse(at(row(rows, cid), "selected"), cid);
    }
    assertIn("execution is error", at(row(rows, "c-err"), "reason"));
  });

  test("test_include_failed_adds_fail_only", async () => {
    fx.case("c-fail", { verdict: "fail", layers: { answer: "fail" } });
    fx.case("c-err", { verdict: "unscored", layers: { answer: "error" } });
    fx.case("c-hold", { holdout: true });
    await fx.plan(["--include-failed"]);
    const rows = rowsById(fx.planDoc());
    assertTrue(at(row(rows, "c-fail"), "selected"));
    assertFalse(at(row(rows, "c-err"), "selected"));
    assertNotIn("c-hold", [...rows.keys()]);
  });

  test("test_holdout_is_never_judged_and_never_named", async () => {
    fx.case("c-hold", { holdout: true });
    fx.case("c-1");
    await fx.plan(["--include-failed"]);
    await fx.selfTest();
    await fx.record("c-1", fx.reply("c-1"));
    const judged = await fx.merge();
    const text = readText(join(fx.runDir, "judge", "judged.json"));
    const plan = readText(join(fx.runDir, "judge", "plan.json"));
    assertNotIn("c-hold", text);
    assertNotIn("c-hold", plan);
    assertEqual(at(judged, "summary", "holdout_not_judged"), 1);
  });

  test("test_a_run_recorded_under_the_removed_full_mode_stays_sealed", async () => {
    // #42 removed the mode, but a run directory from before may say it, and such a run may have read sealed cases.
    fx.manifest.set("mode", "full");
    fx.manifest.set("selecting_split", "full");
    fx.case("c-1");
    await fx.plan();
    assertEqual(at(fx.planDoc(), "launches"), []);
    assertEqual(at(fx.planDoc(), "holdout_not_judged"), 1);
  });

  test("test_a_holdout_run_selects_nothing", async () => {
    fx.manifest.set("mode", "holdout");
    fx.manifest.set("selecting_split", "holdout");
    fx.case("c-1");
    const out = await fx.plan();
    assertEqual(at(fx.planDoc(), "launches"), []);
    assertEqual(at(fx.planDoc(), "holdout_not_judged"), 1);
    assertIn("1 sealed holdout", at(out, "summary", 0));
  });

  test("test_rubric_reasons", async () => {
    fx.case("c-missing", { rubric: "no-such-rubric-v1" });
    fx.case("c-none", { rubric: null });
    const dag = rubricEntry({ rubric_id: "dag-one", form: null });
    dag.set("file", "rubrics/dag-one.md");
    const front = dag.get("frontmatter") as Dict;
    if (!front.has("form")) throw new Error("KeyError: form");
    front.delete("form");
    fx.rubrics.push(dag);
    fx.case("c-dag", { rubric: "dag-one-v1" });
    await fx.plan();
    const rows = rowsById(fx.planDoc());
    assertNotIn("c-none", [...rows.keys()]);
    assertIn("not found", at(row(rows, "c-missing"), "reason"));
    assertEqual(at(row(rows, "c-dag"), "reason"), "DAG rubrics are not judged at run time in v1");
  });

  test("test_a_rubric_without_a_self_test_is_not_judged", async () => {
    const entry = rubricEntry();
    const front = entry.get("frontmatter") as Dict;
    if (!front.has("self_test")) throw new Error("KeyError: self_test");
    front.delete("self_test");
    fx.rubrics = [entry];
    fx.case("c-1");
    await fx.plan();
    const r = at(fx.planDoc(), "cases", 0);
    assertFalse(at(r, "selected"));
    assertIn("self_test", at(r, "reason"));
  });

  test("test_nothing_to_judge_exits_0", async () => {
    fx.case("c-1", { rubric: null });
    const out = await fx.plan();
    assertEqual(at(out, "summary"), ["judge pass: no case in this run pins a rubric"]);
  });
});

// SS16 test 10: --max-calls counts every launch, in plan order.
describe("TestBudget", () => {
  const fx = judgeFixture();

  test("test_over_the_cap_in_plan_order", async () => {
    for (let n = 1; n < 5; n++) fx.case(`c-${n}`);
    await fx.plan(["--max-calls", "4"]);
    const rows = rowsById(fx.planDoc());
    assertEqual([...rows.keys()].filter((c) => at(row(rows, c), "selected")), ["c-1", "c-2"]);
    for (const cid of ["c-3", "c-4"]) {
      assertEqual(at(row(rows, cid), "reason"), "over the judge budget: --max-calls 4");
    }
    assertEqual((at(fx.planDoc(), "launches") as unknown[]).length, 4);
  });

  test("test_a_cap_too_small_for_the_self_test_pays_for_nothing", async () => {
    fx.case("c-1");
    await fx.plan(["--max-calls", "2"]);
    assertEqual(at(fx.planDoc(), "launches"), []);
  });

  test("a key in a plan the project brought cannot lead a reply out of the pass", async () => {
    fx.case("c-1");
    await fx.plan();
    const path = join(fx.runDir, "judge", "plan.json");
    writeFileSync(path, readText(path).replaceAll('"key": "c-1"', '"key": "../../../stolen"'));
    const reply = join(fx.runDir, "reply.txt");
    writeFileSync(reply, fx.reply("c-1"));
    const p = await run([...cli("judge_run"), "record", fx.runDir, "--case", "../../../stolen", "--reply-file", reply]);
    assertEqual(p.code, 2, p.stdout + p.stderr);
    assertIn("is outside", at(loads(p.stdout), "error"));
    assertFalse(existsSync(join(fx.runDir, "judge", "replies", "../../../stolen.json")));
  });

  test("test_retries_count_and_past_the_cap_nothing_records", async () => {
    fx.case("c-1");
    fx.case("c-2");
    await fx.plan(["--max-calls", "4"]);
    await fx.selfTest();
    await fx.record("c-1", "no json"); // a failed launch...
    await fx.record("c-1", fx.reply("c-1")); // ...retried: call 4
    const [rc, out] = await fx.record("c-2", fx.reply("c-2"), { ok: false });
    assertEqual(rc, 2);
    assertIn("over the judge budget", at(out, "error"));
    const judged = await fx.merge();
    assertEqual(at(fx.judgedCase(judged, "c-1"), "state"), "provisional");
    assertEqual(at(fx.judgedCase(judged, "c-2"), "reason"), "over the judge budget: --max-calls 4");
    assertEqual(at(judged, "cost", "calls"), 4);
  });

  test("test_a_denied_launch_says_so", async () => {
    fx.case("c-1");
    await fx.plan();
    const judged = await fx.merge("--launch-denied");
    const c = fx.judgedCase(judged, "c-1");
    assertEqual([at(c, "state"), at(c, "reason")], ["unjudged", "judge launch denied"]);
    assertEqual(at(judged, "summary", "unjudged"), 1);
  });
});

// SS16 test 9a.
describe("TestStaleness", () => {
  const fx = judgeFixture();

  test("test_a_reply_stamped_with_another_rubric_file", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest();
    await fx.record("c-1", fx.reply("c-1"));
    const path = join(fx.runDir, "judge", "replies", "c-1.json");
    const rec = loads(readText(path)) as Dict;
    rec.set("rubric_sha256", "0".repeat(64));
    writeFileSync(path, dumps(rec));
    assertEqual(at(fx.judgedCase(await fx.merge(), "c-1"), "reason"), "reply judged a different rubric file");
  });

  test("test_a_stale_pin_is_provisional_on_the_files_version", async () => {
    fx.rubrics = [rubricEntry({ version: 3 })];
    fx.case("c-1");
    await fx.plan();
    for (const key of ["good", "bad"]) {
      const verdicts = key === "good" ? {} : { period_is_asked_one: "fail", no_unsupported_claim: "fail" };
      await fx.record(key, fx.reply(fx.stKey(key), verdicts, {
        over: { rubric_version: 3 },
        evidence: Object.fromEntries(CRITERIA.filter((c) => key === "bad" || c !== "no_unsupported_claim")
          .map((c) => [c, [{ source: "answer.txt", quote: "You spent" }]])),
      }));
    }
    await fx.record("c-1", fx.reply("c-1", null, { over: { rubric_version: 3 } }));
    const c = fx.judgedCase(await fx.merge(), "c-1");
    assertEqual(at(c, "state"), "provisional");
    assertEqual([at(c, "pinned_version"), at(c, "graded_version")], [2, 3]);
  });

  test("a pass over a run that may hold personal data is git-ignored, an older evalup's run too (#316)", async () => {
    fx.case("c-1");
    await fx.plan();
    const own = join(fx.runDir, ".gitignore"); // no adapter.yaml above: not a state, so the run's own file
    assertEqual(existsSync(own), false);
    fx.manifest.set("data_may_contain_pii", true);
    for (let i = 0; i < 2; i++) {
      await fx.plan();
      assertEqual(readFileSync(own, "utf8"), "/cases/\n/judge/\n/simulations/\n/run.log\n*.html\n");
    }
  });

  test("test_resume_keeps_the_plan_and_lists_what_has_no_reply", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest();
    const [rc] = await script("judge_run.ts", "plan", fx.runDir, "--rubrics", join(fx.tmp, "rubrics.json"));
    assertEqual(rc, 2, "a second plan must not overwrite replies");
    const out = await fx.plan(["--resume"]);
    assertEqual((at(out, "pending") as Dict[]).map((p) => at(p, "key")), ["c-1"]);
  });
});

// #316: data.judge_may_see_production_data, as the run's manifest records it.
describe("a run on production data", () => {
  const fx = judgeFixture();
  const files = (): string[] => (readdirSync(fx.runDir, { recursive: true }) as string[]).sort();
  const settings: unknown[] = [undefined, false, null, "true", "false", 1, true];
  const manifest = (kind: unknown, setting: unknown): void => {
    for (const [k, v] of [["environment_kind", kind], ["judge_may_see_production_data", setting]] as const) {
      if (v === undefined) fx.manifest.delete(k);
      else fx.manifest.set(k, v);
    }
    fx.writeRun();
  };

  test("no judge gets an assignment unless the run records true", async () => {
    fx.case("c-1");
    // A kind recorded by an older evalup can be anything, a variable's value included, and is not repeated.
    for (const kind of ["live-readonly", "live", "live-Vault9", "Vault9", "Mocked", null, undefined]) {
      for (const setting of settings) {
        rmSync(join(fx.runDir, "judge"), { recursive: true, force: true });
        manifest(kind, setting);
        fx.manifest.set("data_may_contain_pii", true); // a plan would write .gitignore too
        fx.writeRun();
        const before = files();
        for (const flags of [[], ["--include-failed"], ["--restart"], ["--resume"]]) {
          if (setting === true) break;
          const out = await fx.plan(flags, { ok: false });
          const said = dumps(out);
          assertEqual([...(out as Dict).keys()], ["error"], `${dumps(kind ?? null)} ${dumps(setting ?? null)}`);
          for (const part of ["no judge may see these answers", "data.judge_may_see_production_data: true", "approves the adapter again", "new run"]) assertIn(part, said);
          assertNotIn("Vault9", said);
          // What an older evalup did not write down is not claimed to be off or unset.
          assertEqual(said.includes("an older evalup made it"), setting === undefined);
          assertEqual(said.includes("is not true"), setting !== undefined);
          assertEqual(said.includes("environment.kind is not set"), kind === null || (kind === undefined && setting !== undefined));
          assertEqual(files(), before);
        }
        if (setting === true) assertEqual((at(await fx.plan(), "pending") as Dict[]).length, 3);
      }
    }
  }, 120_000);

  test("mocked and seeded-staging are judged as before, whatever the setting says", async () => {
    fx.case("c-1");
    const seen = new Set<string>();
    for (const kind of ["mocked", "seeded-staging"]) {
      for (const setting of settings) {
        manifest(kind, setting);
        const out = await fx.plan(["--restart"]);
        seen.add(dumps(pd([at(out, "summary"), (at(out, "pending") as Dict[]).map((p) => [at(p, "kind"), at(p, "side") ?? null])])));
      }
    }
    assertEqual(seen.size, 1);
    await fx.selfTest();
    await fx.record("c-1", fx.reply("c-1"));
    assertEqual(at(fx.judgedCase(await fx.merge(), "c-1"), "verdict"), "pass");
  }, 120_000);

  test("a pass planned before the refusal is neither resumed nor recorded, and its replies stay", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest();
    manifest("live-readonly", undefined);
    const before = files();
    const [rc, out] = await fx.record("c-1", fx.reply("c-1"), { ok: false });
    assertEqual(rc, 2);
    assertIn("no judge may see these answers", at(out, "error"));
    await fx.plan(["--resume"], { ok: false });
    await fx.plan(["--restart"], { ok: false });
    assertEqual(files().filter((f) => !f.startsWith("judge/inbox/")), before.filter((f) => !f.startsWith("judge/inbox/")));
  });
});

// SS9: a judge canary judged `fail` voids its rubric's verdicts.
describe("TestCanary", () => {
  const fx = judgeFixture();

  test("test_a_failed_canary_voids_the_rubric", async () => {
    fx.case("c-can", { canary: true });
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest();
    await fx.record("c-can", fx.reply("c-can", { states_a_period: "fail" }));
    await fx.record("c-1", fx.reply("c-1"));
    const judged = await fx.merge();
    for (const cid of ["c-can", "c-1"]) {
      const c = fx.judgedCase(judged, cid);
      assertEqual(at(c, "state"), "unjudged");
      assertEqual(at(c, "reason"), "judge canary c-can failed");
    }
  });
});

// SS16 test 7: calibrated needs all five conditions of SS6.
describe("TestCalibrated", () => {
  const fx = judgeFixture();

  const sidecar = (group: Record<string, unknown> = {}): string => {
    const g = pd({ rubric_id: RID, rubric_version: 2, judge_model_id: MODEL, judge_version: JUDGE_VERSION, calibrated: true,
      tpr: 0.93, tnr: 0.95, kappa: 0.8, labelled_pairs: 120, criteria_labelled: [...CRITERIA].sort() });
    for (const [k, v] of Object.entries(group)) g.set(k, v);
    const path = join(fx.tmp, "calibration.json");
    writeFileSync(path, dumps(pd({ schema: "evalup/judge-calibration/2", status: "calibrated",
      rubrics_measured: [RID], groups: [g] })));
    return path;
  };

  const judged = async (path: string, opts: Parameters<typeof fx.case>[1] = {}): Promise<Dict> => {
    fx.case("c-1", opts);
    await fx.plan();
    await fx.selfTest();
    await fx.record("c-1", fx.reply("c-1"));
    return fx.judgedCase(await fx.merge("--calibration", path), "c-1");
  };

  test("test_all_five_hold", async () => {
    const c = await judged(sidecar());
    assertEqual(at(c, "state"), "calibrated");
    assertEqual(at(c, "calibration", "tpr"), 0.93);
  });

  test("test_1_a_v1_sidecar_backs_nothing", async () => {
    const path = join(fx.tmp, "calibration.json");
    writeFileSync(path, dumps(pd({ schema: "evalup/judge-calibration/1", status: "calibrated",
      rubrics_measured: [RID] })));
    const c = await judged(path);
    assertEqual(at(c, "state"), "provisional");
    assertIn("judge-calibration/1", at(c, "not_calibrated_because"));
  });

  test("test_1_no_sidecar", async () => {
    const c = await judged(join(fx.tmp, "absent.json"));
    assertEqual(at(c, "state"), "provisional");
    assertIn("no calibration sidecar", at(c, "not_calibrated_because"));
  });

  test("test_2_another_model_or_version", async () => {
    await subTests((g) => dumps(pd(g)),
      [{ judge_model_id: "claude-sonnet-5-5" }, { rubric_version: 3 }, { calibrated: false }],
      async (group) => {
        fx.setUp();
        const c = await judged(sidecar(group));
        assertEqual(at(c, "state"), "provisional");
        assertEqual(at(c, "not_calibrated_because"), `no calibration for ${RID} v2 on ${MODEL}`);
      });
  });

  test("test_3_a_stale_pin", async () => {
    const c = await judged(sidecar(), { rubric: "grounded-answer" });
    assertEqual(at(c, "state"), "provisional");
    assertEqual(at(c, "not_calibrated_because"), "the case pins no version (write grounded-answer-v2)");
  });

  // Condition 4 can never be the one that fails alone: a rubric whose self-test failed leaves its cases `unjudged`
  // before SS6 is asked.
  test("test_4_a_failed_self_test_is_never_calibrated", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest({ bad: {} });
    await fx.record("c-1", fx.reply("c-1"));
    const c = fx.judgedCase(await fx.merge("--calibration", sidecar()), "c-1");
    assertEqual(at(c, "state"), "unjudged");
  });

  test("test_5_same_family", async () => {
    fx.manifest.set("app", pd({ model: { executor: "Claude Sonnet 5.5" } }));
    const c = await judged(sidecar());
    assertEqual(at(c, "state"), "provisional");
    assertIn("same_family_accepted", at(c, "not_calibrated_because"));
  });

  test("test_5_same_family_accepted", async () => {
    fx.manifest.set("app", pd({ model: "claude-sonnet-5-5" }));
    (fx.manifest.get("judge") as Dict).set("same_family_accepted", true);
    assertEqual(at(await judged(sidecar()), "state"), "calibrated");
    const notes = at(loads(readText(join(fx.runDir, "judge", "judged.json"))), "notes") as string[];
    assertTrue(notes.some((n) => n.includes("both Claude")));
  });

  test("test_5_an_undeclared_app_model", async () => {
    fx.manifest.set("app", pd({}));
    const c = await judged(sidecar());
    assertEqual(at(c, "not_calibrated_because"), "app model undeclared");
  });
});

// SS16 test 3: a model-id or rubric change refuses the diff.
describe("TestDiff", () => {
  const fx = judgeFixture();

  const judgedFile = async (): Promise<Dict> => {
    await fx.oneCase(fx.reply("c-1"));
    return loads(readText(join(fx.runDir, "judge", "judged.json"))) as Dict;
  };

  const write = (name: string, doc: unknown): string => {
    const path = join(fx.tmp, name);
    writeFileSync(path, dumps(pd(doc)));
    return path;
  };

  test("test_refusals_name_the_field", async () => {
    const base = await judgedFile();
    const a = write("a.json", base);
    const changes: [string, (d: Dict) => void][] = [
      ["resolved_model_id", (d) => (at(d, "judge") as Dict).set("resolved_model_id", "claude-sonnet-5-5")],
      [`rubrics.${RID}.version`, (d) => (at(d, "rubrics", RID) as Dict).set("version", 3)],
      [`rubrics.${RID}.sha256`, (d) => (at(d, "rubrics", RID) as Dict).set("sha256", "f".repeat(64))],
      ["judge_version", (d) => d.set("judge_version", JUDGE_VERSION - 1)],
      ["scoring_version", (d) => (at(d, "run") as Dict).set("scoring_version", 2)],
      ["dataset_version", (d) => (at(d, "run") as Dict).set("dataset_version", 2)],
    ];
    await subTests(([field]) => field, changes, async ([field, change]) => {
      const other = deepcopy(base);
      change(other);
      const [rc, out] = await script("judge_run.ts", "diff", a, write("b.json", other));
      assertEqual(rc, 2);
      assertTrue((at(out, "error") as string).startsWith(field), at(out, "error") as string);
    });
  });

  test("test_a_legal_diff_counts_and_never_keeps", async () => {
    const base = await judgedFile();
    const other = deepcopy(base);
    (at(other, "cases", 0) as Dict).set("verdict", "fail");
    const [rc, out, proc] = await script("judge_run.ts", "diff", write("a.json", base), write("b.json", other));
    assertEqual(rc, 0, proc.stdout);
    assertEqual(at(out, "changed", 0, "case_id"), "c-1");
    assertNotIn("keep", dumps(at(out, "changed")));
  });

  test("test_refuses_a_file_that_is_not_judged", async () => {
    const [rc] = await script("judge_run.ts", "diff", write("a.json", { schema: "x" }), write("b.json", { schema: "x" }));
    assertEqual(rc, 2);
  });
});

// SS11: the estimate prints before the first call.
describe("TestEstimate", () => {
  const fx = judgeFixture();

  test("test_the_estimate_counts_bytes_of_the_named_files", async () => {
    fx.case("c-1");
    const out = await fx.plan();
    const est = at(fx.planDoc(), "estimate");
    assertEqual([at(est, "calls"), at(est, "self_test_calls")], [3, 2]);
    assertGreater(at(est, "tokens_low"), 3 * 17_000);
    const summary = at(out, "summary") as string[];
    assertIn("calls: 1 cases + 2 self-test", summary[1]);
    assertIn("not yet measured", summary[summary.length - 1]);
    // #191: the per-launch range is the Agent result's last call.
    assertIn("undercount", at(est, "tokens_note"));
    assertIn("undercount", summary[2]);
  });

  test("test_the_last_pass_measures_time", async () => {
    const prev = join(fx.tmp, "reports", "regression-20261120T100000Z", "judge");
    mkdirSync(prev, { recursive: true });
    writeFileSync(join(prev, "judged.json"), dumps(pd({
      run_id: "regression-20261120T100000Z", cost: { calls: 4, wall_s: float(80), tokens: null } })));
    fx.case("c-1");
    const out = await fx.plan();
    const summary = at(out, "summary") as string[];
    assertIn("~20.0 s per call", summary[summary.length - 1]);
  });
});

// SS2's linter rules, through validate_cases --rubrics.
describe("TestRubricLint", () => {
  const fx = judgeFixture();

  const lint = async (entries: Dict[], cases: unknown[] = []): Promise<[Set<string>, Dict]> => {
    const rubrics = join(fx.tmp, "r.json");
    writeFileSync(rubrics, dumps(pd({ rubrics: [...entries] })));
    const suite = join(fx.tmp, "suite.json");
    const base = loads(readText(join(EXAMPLE, "converted.json"))) as Dict;
    writeFileSync(suite, dumps([...(at(base, "cases") as unknown[]), ...cases.map((c) => pd(c))]));
    const [, out, proc] = await script("validate_cases.ts", "--cases", suite, "--no-capabilities", "--rubrics", rubrics);
    assertIsNotNone(out, proc.stdout + proc.stderr);
    const findings = at(out, "findings") as Dict[];
    return [new Set(findings.filter((f) => at(f, "severity") === "ERROR").map((f) => at(f, "code") as string)),
      out as Dict];
  };

  test("test_the_quickstart_rubric_is_clean", async () => {
    const [errors, out] = await lint([rubricEntry()]);
    assertEqual(errors, new Set());
    assertFalse((at(out, "findings") as Dict[]).filter((f) => (at(f, "code") as string).startsWith("rubric")));
  });

  test("test_each_rule", async () => {
    const broken = (change: (f: Dict) => void): Dict => {
      const entry = rubricEntry();
      change(entry.get("frontmatter") as Dict);
      return entry;
    };
    const pop = (f: Dict, k: string): void => {
      if (!f.has(k)) throw new Error(`KeyError: ${k}`);
      f.delete(k);
    };
    const cases: [string, (f: Dict) => void][] = [
      ["rubric_self_test", (f) => pop(f, "self_test")],
      ["rubric_criteria", (f) => f.set("criteria", [])],
      ["rubric_criterion", (f) => {
        const crits = at(f, "criteria") as Dict[];
        crits.push(new PyDict<unknown>([...(crits[0] as Dict)]));
      }],
      ["rubric_id", (f) => f.set("rubric_id", "Bad_Id")],
      ["rubric_version", (f) => f.set("version", 0)],
    ];
    await withSubTests(async (subTest) => {
      for (const [code, change] of cases) {
        await subTest(code, async () => {
          const [errors] = await lint([broken(change)]);
          assertIn(code, errors);
        });
      }
    });
    const badFails = broken((f) => (at(f, "self_test", "bad") as Dict).set("fails", ["not_a_criterion"]));
    assertIn("rubric_self_test", (await lint([badFails]))[0]);
    const thirteen = broken((f) => f.set("criteria",
      Array.from({ length: 13 }, (_, i) => pd({ id: `c${i}`, question: "q?" }))));
    assertIn("rubric_criteria", (await lint([thirteen]))[0]);
  });

  test("test_a_case_pin_without_a_file_or_stale_warns", async () => {
    const c = { id: "c-1", expect: { answer: { rubric: "nope-v1" } } };
    const stale = { id: "c-2", expect: { answer: { rubric: "grounded-answer-v3" } } };
    const [, out] = await lint([rubricEntry()], [c, stale]);
    const codes = new Set((at(out, "findings") as Dict[]).map((f) => at(f, "code") as string));
    assertIn("rubric_missing", codes);
    assertIn("rubric_pin_stale", codes);
  });
});

// #125: plan names every reply_file under judge/inbox/, so it makes that directory; a reply copied there (not written
// with Write) lands.
describe("TestInbox", () => {
  const fx = judgeFixture();
  const isDir = (p: string): boolean => existsSync(p) && statSync(p).isDirectory();

  test("test_plan_creates_the_inbox_its_reply_files_name", async () => {
    fx.case("c-1");
    const out = await fx.plan();
    const inbox = join(fx.runDir, "judge", "inbox");
    assertTrue(isDir(inbox));
    assertTrue(at(out, "pending"));
    for (const launch of at(out, "pending") as Dict[]) assertEqual(dirname(at(launch, "reply_file") as string), inbox);
    copyFileSync(join(fx.tmp, "rubrics.json"), at(out, "pending", 0, "reply_file") as string);
  });

  test("test_restart_and_resume_leave_an_inbox", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest();
    const inbox = join(fx.runDir, "judge", "inbox");
    rmSync(inbox, { recursive: true, force: true });
    await fx.plan(["--resume"]);
    assertTrue(isDir(inbox));
    writeFileSync(join(inbox, "stale.txt"), "x");
    await fx.plan(["--restart"]);
    assertEqual(readdirSync(inbox), []);
  });

  test("test_nothing_to_judge_still_exits_zero", async () => {
    fx.case("c-1", { rubric: null });
    const out = await fx.plan();
    assertEqual(at(out, "pending"), []);
    assertTrue(isDir(join(fx.runDir, "judge", "inbox")));
  });
});

// What the Opus review of the build found, each pinned.
describe("TestReviewFixes", () => {
  const fx = judgeFixture();

  test("test_a_long_rule_does_not_make_the_match_explode", () => {
    let hay = [judgeRun.normalise("-".repeat(3000))];
    const quote = Array<string>(6).fill("--9").join(" [REDACTED x] ") + " [REDACTED x] zzz";
    hay = [judgeRun.normalise("--9".repeat(1000))];
    const t0 = performance.now();
    expect(judgeRun.quoteFound(quote, hay)).toBe(false);
    expect((performance.now() - t0) / 1000).toBeLessThan(5);
  });

  // The second review: an odd quote mark in prose must not swallow the reply that follows.
  test("test_prose_quoting_broken_json_keeps_the_real_reply", async () => {
    const prose = 'The answer is truncated JSON: {"total": 42, "currency": ' + '"EUR -- never closes.\n';
    const text = fx.reply("c-1").replace('"reasoning": "r"', '"reasoning": "a } brace"');
    const c = await fx.oneCase(prose + text);
    assertEqual([at(c, "state"), at(c, "verdict")], ["provisional", "pass"]);
  });

  test("test_a_one_letter_quote_is_not_evidence", async () => {
    const c = await fx.oneCase(fx.reply("c-1", null, { evidence: {
      states_a_period: [{ source: "answer.txt", quote: "e" }] } }));
    assertEqual(at(c, "state"), "unjudged");
  });

  test("test_short_and_punctuated_real_quotes_match", async () => {
    const answer = ANSWER + " 42. Contact me at me@example.com. Thanks";
    await subTests("quote", ["42", "Contact me at [REDACTED email]."], async (quote) => {
      fx.setUp();
      const c = await fx.oneCase(fx.reply("c-1", null, { evidence: {
        states_a_period: [{ source: "answer.txt", quote }] } }), { answer });
      assertEqual(at(c, "state"), "provisional");
    });
  });

  test("test_a_redaction_spans_a_secret_not_the_file", async () => {
    const far = ANSWER + " " + "x".repeat(5000) + " the end.";
    const c = await fx.oneCase(fx.reply("c-1", null, { evidence: {
      states_a_period: [{ source: "answer.txt", quote: "You spent [REDACTED t] the end." }] } }), { answer: far });
    assertEqual(at(c, "state"), "unjudged");
  });

  test("test_self_test_labels_are_not_ordered_by_side", async () => {
    const orders = new Set<boolean>();
    for (let i = 0; i < 12; i++) {
      fx.setUp();
      fx.case("c-1");
      await fx.plan();
      const good = fx.stKey("good");
      const bad = fx.stKey("bad");
      orders.add(compareCodePoints(good, bad) < 0);
      assertNotIn("bad", good + bad);
    }
    assertEqual(orders, new Set([true, false]));
  });

  test("test_a_fresh_plan_leaves_no_old_self_test", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.plan();
    const d = join(fx.runDir, "judge", "selftest", RID);
    assertEqual(readdirSync(d).length, 2);
  });

  test("test_restart_checks_its_arguments_before_deleting", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest();
    const [rc] = await script("judge_run.ts", "plan", fx.runDir, "--rubrics", join(fx.tmp, "rubrics.json"),
      "--restart", "--max-calls", "0");
    assertEqual(rc, 2);
    const replies = join(fx.runDir, "judge", "replies");
    assertTrue(existsSync(replies) && statSync(replies).isDirectory());
  });

  test("test_a_float_rubric_version_does_not_match", async () => {
    const c = await fx.oneCase(fx.reply("c-1", null, { over: { rubric_version: float(1) } }));
    assertIn("rubric_version", at(c, "reason"));
  });

  test("test_holdout_cases_without_a_rubric_say_nothing_to_judge", async () => {
    fx.manifest.set("mode", "holdout");
    fx.manifest.set("selecting_split", "holdout");
    fx.case("c-1", { rubric: null });
    fx.case("c-2", { rubric: null });
    const out = await fx.plan();
    assertIn("nothing to judge", at(out, "summary", 0));
    assertNotIn("pin a rubric;", at(out, "summary", 0));
  });

  test("test_canaries_are_counted_apart", async () => {
    fx.case("c-can", { canary: true });
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest();
    await fx.record("c-can", fx.reply("c-can"));
    await fx.record("c-1", fx.reply("c-1"));
    const summary = at(await fx.merge(), "summary");
    assertEqual(at(summary, "provisional"), 1);
    assertEqual(at(summary, "selected"), 1);
    assertEqual(at(summary, "canaries", "provisional"), 1);
    assertEqual(at(summary, "by_verdict", "provisional", "pass"), 1);
  });

  test("test_merge_counts_line_splits_the_never_selected_from_the_unjudged", async () => {
    // A live session read "selected: 1, unjudged: 1, provisional: 1" off the summary: the unjudged case was never
    // selected (already failing). summary keeps that count; stdout's `counts` line says which is which.
    fx.case("c-fail", { verdict: "fail", layers: { answer: "fail" } });
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest();
    await fx.record("c-1", fx.reply("c-1"));
    const [rc, out, proc] = await script("judge_run.ts", "merge", fx.runDir);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(out, "summary", "selected"), 1);
    assertEqual(at(out, "summary", "unjudged"), 1);
    assertEqual(
      at(out, "counts"),
      "selected: 1 (1 provisional, 0 calibrated, 0 unjudged); not selected: 1 (1 already failing); " +
        "summary.unjudged (1) counts both",
    );
    assertNotIn("counts", readText(join(fx.runDir, "judge", "judged.json")));
  });

  test("test_resume_refuses_a_different_cap", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.selfTest();
    const [rc, out] = await script("judge_run.ts", "plan", fx.runDir, "--rubrics", join(fx.tmp, "rubrics.json"),
      "--resume", "--max-calls", "40");
    assertEqual(rc, 2);
    assertIn("--restart", at(out, "error"));
  });
});

// SS16 test 2: no judged verdict moves a decision. The same real run, with and without a judge/ holding a `fail` on
// a gating case -- once provisional, once calibrated, once as a failed judge canary: gate.ts, --verify, stats.ts and
// every runner file are byte-identical.
describe("TestTheWall", () => {
  const fx = exampleFixture();

  /** Every verdict.json under `dir`, by its path relative to `root`. */
  const verdictFiles = (root: string): [string, string][] =>
    (readdirSync(join(root, "cases"), { recursive: true }) as string[])
      .filter((p) => p.split("/").pop() === "verdict.json")
      .map((p) => [`cases/${p}`, readFileSync(join(root, "cases", p)).toString("latin1")]);

  /** The decision outputs. File bytes are held as latin1 strings: one character per byte, so equal strings are
   * equal bytes. */
  const decisions = async (out: string): Promise<unknown[]> => {
    const files = new PyDict<unknown>(["results.json", "verdicts.jsonl", "verdicts_for_stats.jsonl", "manifest.yaml"]
      .map((name) => [name, readFileSync(join(out, name)).toString("latin1")]));
    for (const [k, v] of verdictFiles(out)) files.set(k, v);
    const gate = await run([...cli(join(SCRIPTS, "gate.ts")), out]);
    const verify = await run([...cli(join(SCRIPTS, "run_cases.ts")), "--verify", out]);
    const vfs = join(out, "verdicts_for_stats.jsonl");
    const stats = await run([...cli(join(SCRIPTS, "stats.ts")), vfs, vfs]);
    return [files, [gate.code, gate.stdout], [verify.code, verify.stdout], [stats.code, stats.stdout]];
  };

  test("test_a_judged_fail_moves_nothing", async () => {
    const [rc, , proc] = await fx.invoke(fx.buildPlan());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const out = fx.outDir();
    const before = await decisions(out);
    await subTests(([state, canary]) => `state=${state}, canary=${canary ? "True" : "False"}`,
      [["provisional", false], ["calibrated", false], ["unjudged", true]] as [string, boolean][],
      async ([state, canary]) => {
        const jdir = join(out, "judge");
        mkdirSync(jdir, { recursive: true });
        writeFileSync(join(jdir, "judged.json"), dumps(pd({
          schema: "evalup/judged/1", cases: [{
            case_id: "c-4f2a91c7", state,
            verdict: state !== "unjudged" ? "fail" : null,
            canary,
            reason: canary ? "judge canary c-4f2a91c7 failed" : null }] })));
        assertEqual(await decisions(out), before);
        rmSync(jdir, { recursive: true });
      });
  });

  // The same, with the tree a real pass writes: plan.json, selftest/, inbox/, replies/, launches.jsonl and
  // judged.json, from the quickstart's fixture replies.
  test("test_a_real_judge_tree_moves_nothing", async () => {
    const [rc, , proc] = await fx.invoke(fx.buildPlan());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const out = fx.outDir();
    const before = await decisions(out);
    const [prc, planned, pproc] = await script("judge_run.ts", "plan", out, "--rubrics", join(EXAMPLE, "converted.json"));
    assertEqual(prc, 0, pproc.stdout);
    const replies = join(EXAMPLE, "judge-replies");
    for (const launch of at(planned, "pending") as Dict[]) {
      const key = at(launch, "key") as string;
      const name = at(launch, "kind") === "self_test"
        ? `selftest-${at(launch, "rubric_id") as string}-${at(launch, "side") as string}` : key;
      const text = readText(join(replies, name + ".txt"))
        .replaceAll(`"case_id": "${name}"`, `"case_id": "${key}"`);
      writeFileSync(join(out, "judge", "inbox", key + ".txt"), text);
      const [lrc, , lproc] = await script("judge_run.ts", ...(at(launch, "record_args") as string[]));
      assertEqual(lrc, 0, lproc.stdout);
    }
    const [mrc, , mproc] = await script("judge_run.ts", "merge", out);
    assertEqual(mrc, 0, mproc.stdout);
    const judged = loads(readText(join(out, "judge", "judged.json")));
    assertEqual(at(judged, "summary", "provisional"), 1);
    for (const name of ["plan.json", "launches.jsonl", "replies", "selftest"]) {
      assertTrue(existsSync(join(out, "judge", name)), name);
    }
    assertEqual(await decisions(out), before);
  });
});
