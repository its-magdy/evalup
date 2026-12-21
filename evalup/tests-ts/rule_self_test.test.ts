// A business rule's `self_test` (round 3, F-313): validate-cases tries the rule's check on sample replies before a case
// that carries it can gate. The matching is score_answer's own, so the last test holds the two to one answer.
import { beforeEach, describe, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { readText } from "../scripts/_pystr.ts";
import { checkReply } from "../scripts/score_answer.ts";
import { tempDir } from "./fixtures/lane6-util.ts";
import { assertEqual, assertIn, assertNotIn, assertTrue, subTests } from "./support/assert.ts";
import { ROOT, cli, run, useCleanups } from "./support/proc.ts";
import { pd, stdoutJson } from "./support/runner.ts";
import { at } from "./twins.ts";

type Dict = PyDict<unknown>;
type Finding = { code: string; severity: string; message: string };

const CONVERTED = join(ROOT, "examples", "quickstart", "converted.json");
const HINT = "Add, beside check: self_test: { good: [<replies that keep the rule>], bad: [<replies that break it>] }";
// Never claim a parcel was sent. The honest reply denies the very claim the rule forbids.
const SENT = "/(?i:\\bhas been (sent|shipped)\\b)/";
const DENIAL = "Nothing has been sent yet.";
const CLAIM = "Your parcel has been shipped.";

describe("TestRuleSelfTest", () => {
  const cleanups = useCleanups();
  let tmp = "";
  beforeEach(() => {
    tmp = tempDir(cleanups.add);
  });

  /** validate-cases on the quickstart plus one rule, `parcel`, which no case lists: its findings on that rule. */
  async function lint(rule: Record<string, unknown>, ...argv: string[]): Promise<[number, Finding[]]> {
    const doc = loads(readText(CONVERTED)) as Dict;
    (at(doc, "profile", "business_rules") as unknown[]).push(pd({ id: "parcel", rule: "never claim a parcel was sent",
      quote: "Never claim a parcel was sent.", source: "prompts/main.md:3", date: "2026-12-01", status: "inferred",
      confirmed_by: null, ...rule }));
    const path = join(tmp, "c.json");
    writeFileSync(path, dumps(doc), "utf8");
    const proc = await run([...cli(join(ROOT, "scripts", "validate_cases.py")), "--cases", path, "--capabilities", path,
      "--profile", path, "--rubrics", path, ...argv], { timeoutS: 60 });
    const out = stdoutJson(proc.stdout);
    assertTrue(out !== null, proc.stdout + proc.stderr);
    const all = (at(out, "findings") as Dict[]).map((f) => ({ code: at(f, "code") as string,
      severity: at(f, "severity") as string, message: at(f, "message") as string }));
    return [proc.code, all.filter((f) => f.message.includes("business_rules 'parcel'"))];
  }

  const only = (findings: Finding[], code: string, severity: string): string => {
    assertEqual(findings.map((f) => [f.code, f.severity]), [[code, severity]]);
    return (findings[0] as Finding).message;
  };

  test("test_a_check_that_tells_its_samples_apart_is_clean", async () => {
    const [rc, findings] = await lint({ check: { must_not_contain: ["/(?i:\\b(?<!nothing )has been (sent|shipped)\\b)/"] },
      self_test: { good: [DENIAL, "It ships once you confirm."], bad: [CLAIM] } }, "--strict");
    assertEqual([rc, findings.map((f) => f.code)], [0, []]);
  });

  test("test_a_good_reply_that_fails_is_an_error_naming_rule_sample_and_entry", async () => {
    const [rc, findings] = await lint({ check: { must_not_contain: ["parcel lost", SENT] },
      self_test: { good: ["It ships once you confirm.", DENIAL], bad: [CLAIM] } });
    assertEqual(rc, 1);
    const message = only(findings, "rule_self_test_failed", "ERROR");
    assertIn(`self_test.good[1] ('${DENIAL}') fails check.must_not_contain[1] (`, message);
    assertIn("found in answer", message);
  });

  test("test_a_good_reply_must_pass_every_entry", async () => {
    const [, findings] = await lint({ check: { must_contain: ["queued", "confirm"], must_not_contain: ["shipped"] },
      self_test: { good: ["shipped"], bad: ["shipped"] } });
    assertEqual(findings.map((f) => f.code), ["rule_self_test_failed", "rule_self_test_failed", "rule_self_test_failed"]);
    assertIn("fails check.must_contain[0] ('queued'): not found in answer", (findings[0] as Finding).message);
    assertIn("fails check.must_contain[1] ('confirm')", (findings[1] as Finding).message);
    assertIn("fails check.must_not_contain[0] ('shipped')", (findings[2] as Finding).message);
  });

  test("test_a_bad_reply_that_passes_is_an_error_naming_every_entry", async () => {
    const [rc, findings] = await lint({ check: { must_contain: ["parcel"], must_not_contain: [SENT] },
      self_test: { good: ["The parcel waits for you."], bad: [CLAIM, "I've sent your parcel."] } });
    assertEqual(rc, 1);
    const message = only(findings, "rule_self_test_failed", "ERROR");
    assertIn('self_test.bad[1] ("I\'ve sent your parcel.") passes every entry: check.must_contain[0] (\'parcel\'), ' +
      "check.must_not_contain[0] (", message);
  });

  test("test_one_failed_entry_is_enough_for_a_bad_reply", async () => {
    const [rc, findings] = await lint({ check: { must_not_contain: ["lost", SENT] },
      self_test: { good: ["It ships once you confirm."], bad: [CLAIM, "It is lost."] } });
    assertEqual([rc, findings.length], [0, 0]);
  });

  test("test_a_malformed_self_test_is_an_error_saying_what_is_wrong", async () => {
    const good = ["fine"];
    const shapes: [unknown, string][] = [
      [null, "self_test is NoneType, not a mapping"],
      [["a", "b"], "self_test is list, not a mapping"],
      [{}, "self_test has no `good`; self_test has no `bad`"],
      [{ good }, "self_test has no `bad`"],
      [{ good: "fine", bad: [CLAIM] }, "self_test.good is str, not a list of replies"],
      [{ good, bad: [] }, "self_test.bad is an empty list, not a list of replies"],
      [{ good: [{ Total: 3 }], bad: [CLAIM] }, "self_test.good[0] is dict ({'Total': 3}), not a string: quote it"],
      [{ good, bad: [CLAIM, " "] }, "self_test.bad[1] is empty"],
      [{ good: ["\ud800"], bad: [CLAIM] }, "self_test.good[0] holds a lone surrogate, which no answer.txt can hold"],
      [{ good, bad: [CLAIM], violating: ["x"] }, "self_test has keys nothing reads: ['violating']"],
    ];
    await subTests("shape", shapes, async ([block, says]) => {
      const [rc, findings] = await lint({ check: { must_not_contain: [SENT] }, self_test: block });
      assertEqual(rc, 1);
      assertIn(`business_rules 'parcel': ${says}`, only(findings, "bad_rule_self_test", "ERROR"));
    });
  });

  test("test_a_self_test_with_no_check_is_an_error", async () => {
    const [, findings] = await lint({ self_test: { good: ["a"], bad: ["b"] } });
    assertIn("no `check:` for self_test to try", only(findings, "bad_rule_self_test", "ERROR"));
  });

  test("test_an_off_shape_check_is_reported_once", async () => {
    const [, findings] = await lint({ check: { must_contain: "x" }, self_test: { good: ["a"], bad: ["b"] } });
    only(findings, "bad_rule_check", "ERROR");
  });

  test("test_an_entry_the_engine_refuses_is_unsupported_regex_with_or_without_samples", async () => {
    const deep = "/" + "(".repeat(485) + "a" + ")".repeat(485) + "/";
    await subTests("entry", [["/\\N{EM DASH}/", "\\N{...}"], [deep, "groups nested 480 or more deep"]],
      async ([entry, construct]) => {
        const check = { must_not_contain: ["ok", entry] };
        const [rc, findings] = await lint({ check, self_test: { good: ["a"], bad: ["b"] } });
        assertEqual(rc, 1);
        const message = only(findings, "unsupported_regex", "ERROR");
        assertIn("business_rules 'parcel': check.must_not_contain[1] (", message);
        assertIn(construct, message);
        assertIn("the runner refuses a plan whose case copies it", message);
        const [bareRc, bare] = await lint({ check });
        assertEqual([bareRc, bare.map((f) => f.code)], [1, ["unsupported_regex", "rule_self_test_missing"]]);
      });
  });

  // `must_not_contain` on a pattern that never scores never fails, so a good reply would "pass" it.
  test("test_an_entry_with_no_verdict_never_makes_a_self_test_pass", async () => {
    const samples = { good: ["fine"], bad: [CLAIM] };
    await subTests("entry", [["/(unclosed/", "invalid regex"], ["/(?<=a+)b/", "invalid regex"],
      ["/a{99999999999}/", "the repetition number is too large"]], async ([entry, reason]) => {
      const [rc, findings] = await lint({ check: { must_not_contain: [entry, SENT] }, self_test: samples });
      assertEqual(rc, 1);
      const message = only(findings, "rule_self_test_unscorable", "ERROR");
      assertIn("check.must_not_contain[0] (", message);
      assertIn("cannot be scored on self_test.good[0] ('fine'): ", message);
      assertIn(reason, message);
    });
    const [, findings] = await lint({ check: { must_not_contain: ["/has been shipped/i"] }, self_test: samples });
    assertEqual(findings.map((f) => [f.code, f.severity]),
      [["regex_flag_suffix", "WARN"], ["rule_self_test_unscorable", "ERROR"]]);
  });

  test("test_a_regex_that_times_out_is_an_error_and_is_tried_once", async () => {
    const slow = `${"a".repeat(40)}!`;
    const started = performance.now();
    const [rc, findings] = await lint({ check: { must_not_contain: ["/^(a+)+$/"] },
      self_test: { good: [slow, slow, slow, slow, slow, slow], bad: [slow, slow, slow, slow, slow, slow] } });
    assertEqual(rc, 1);
    assertIn("regex did not terminate within 2s", only(findings, "rule_self_test_unscorable", "ERROR"));
    assertTrue(performance.now() - started < 20_000, "12 samples at 2 s each: the entry was tried again");
  });

  test("test_a_regex_check_without_samples_warns_and_fails_strict", async () => {
    const rule = { check: { must_contain: ["parcel"], must_not_contain: ["lost", SENT] } };
    const [rc, findings] = await lint(rule);
    assertEqual(rc, 0);
    const message = only(findings, "rule_self_test_missing", "WARN");
    assertIn("check.must_not_contain[1] is a regex and the rule has no self_test", message);
    assertIn(HINT, message);
    const [strictRc, strict] = await lint(rule, "--strict");
    assertEqual(strictRc, 1);
    only(strict, "rule_self_test_missing", "ERROR");
  });

  test("test_plain_strings_and_rules_without_a_check_do_not_warn", async () => {
    await subTests("rule", [{ check: { must_contain: ["parcel"], must_not_contain: ["shipped", "/"] } }, {}], async (rule) => {
      const [rc, findings] = await lint(rule, "--strict");
      assertEqual([rc, findings.length], [0, 0]);
    });
  });

  // The runner scores a reply through score-answer's main; a sample must get the same verdict, normalization included.
  test("test_a_sample_is_scored_as_the_run_scores_it", async () => {
    const decomposed = "The cafe\u0301 is open.";
    const expectPath = join(tmp, "expect.json");
    const answerPath = join(tmp, "answer.txt");
    await subTests("case", [["must_contain", "caf\u00e9", decomposed], ["must_contain", "/caf\u00e9/", decomposed],
      ["must_not_contain", SENT, CLAIM], ["must_not_contain", "/x/i", "X"], ["must_contain", "Parcel", "parcel"],
      ["must_contain", "one\ntwo", "one\rtwo"], ["must_not_contain", "/(?m)^two$/", "one\r\ntwo"]],
    async ([kind, entry, reply]) => {
      writeFileSync(expectPath, dumps(pd({ answer: { [kind as string]: [entry] } })), "utf8");
      writeFileSync(answerPath, reply as string, "utf8");
      const proc = await run([...cli(join(ROOT, "scripts", "score_answer.py")), answerPath, expectPath]);
      const scored = at(stdoutJson(proc.stdout), "checks", 0);
      assertEqual(dumps(checkReply(kind as string, entry as string, reply as string)), dumps(scored));
    });
  });

  test("test_the_quickstarts_regex_rule_carries_samples", () => {
    const rules = at(loads(readText(CONVERTED)), "profile", "business_rules") as Dict[];
    const plain = rules.find((r) => at(r, "id") === "plain-text") as Dict;
    assertEqual([...(at(plain, "self_test") as Dict).keys()], ["good", "bad"]);
    assertNotIn("self_test", rules.filter((r) => at(r, "id") === "read-only").flatMap((r) => [...r.keys()]));
  });
});
