// Business rules scored by id (#26): rule_report, the validator's rule bindings, and a rubric criterion's `rule:`.
// Ported from tests/test_business_rules.py (stage 6, lane 6); TestCriterionRule was ported in-process earlier, on
// scripts/_rubric.ts.
//
// The quickstart tests run the real example, so what they prove is end to end: a planted rule violation fails with
// the rule id and its source, and the report moves no decision. The rest build a run directory by hand -- the files
// the runner writes, with only the fields the report reads -- so each one states the case it is about.
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import { type JsonValue, PyDict, dumps, loads, pyDict, pyEq } from "../scripts/_pyjson.ts";
import { readText } from "../scripts/_pystr.ts";
import { criterionRules, rubricFindings } from "../scripts/_rubric.ts";
import { bytesText, tempDir } from "./fixtures/lane6-util.ts";
import { exampleFixture } from "./support/example.ts";
import { ROOT, type RunResult, cli, run, useCleanups } from "./support/proc.ts";
import { assertEqual, assertGreater, assertIn, assertIsNone, assertIsNotNone, assertNotIn, assertTrue, subTests } from
  "./support/assert.ts";
import { pd, stdoutJson } from "./support/runner.ts";
import { at } from "./twins.ts";

type Dict = PyDict<unknown>;

const SCRIPTS = join(ROOT, "scripts");
const EXAMPLE = join(ROOT, "examples", "quickstart");
const CONVERTED = join(EXAMPLE, "converted.json");

const PLAIN = "/(?m)^[ \\t]*([-*+\\u2022]|\\d+[.)]|#+)[ \\t]|\\*\\*/";

/** (returncode, stdout JSON or null, the process) of scripts/<name>. */
async function script(name: string, ...argv: (string | number)[]): Promise<[number, JsonValue | null, RunResult]> {
  const proc = await run([...cli(join(SCRIPTS, name)), ...argv.map(String)], { timeoutS: 60 });
  return [proc.code, stdoutJson(proc.stdout), proc];
}

function converted(): Dict {
  return loads(readText(CONVERTED)) as Dict;
}

function write(path: string, doc: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, dumps(pd(doc)), "utf8");
}

function rule(rid: string, opts: { status?: string; check?: unknown; extra?: Record<string, unknown> } = {}): Dict {
  const status = opts.status ?? "confirmed";
  const out = pd({ id: rid, rule: `the ${rid} rule`, quote: `${rid} quote`, source: "prompts/main.md:3",
    date: "2026-11-21", status, confirmed_by: status === "confirmed" ? "app-owner" : null });
  if (opts.check !== undefined && opts.check !== null) out.set("check", pd(opts.check));
  for (const [k, v] of Object.entries(opts.extra ?? {})) out.set(k, pd(v));
  return out;
}

/** `next(x for x in xs if pred(x))`. */
function next<T>(xs: Iterable<T>, pred: (x: T) => boolean): T {
  for (const x of xs) if (pred(x)) return x;
  throw new Error("StopIteration");
}

/** Path.rglob(name) under `dir`. */
function rglob(dir: string, name: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...rglob(p, name));
    else if (entry === name) out.push(p);
  }
  return out;
}

// -- the real quickstart --------------------------------------------------

/** QuickstartRules (an ExampleCase) for a `describe`. */
function quickstartRules() {
  const fx = exampleFixture();

  async function report(...extra: string[]): Promise<[Dict, Map<string, Dict>, Dict]> {
    const [rc, out, proc] = await script("rule_report.py", fx.outDir(), "--profile", CONVERTED, ...extra);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const doc = loads(readText(join(fx.outDir(), "rules.json"))) as Dict;
    return [out as Dict, new Map((at(doc, "rules") as Dict[]).map((r) => [at(r, "id") as string, r])), doc];
  }

  async function runExample(): Promise<void> {
    const [rc, , proc] = await fx.invoke(fx.buildPlan());
    assertIn(rc, [0, 1], proc.stdout + proc.stderr);
  }

  /** The quickstart's fixture replies through plan, record, merge. */
  async function judge(): Promise<void> {
    const out = fx.outDir();
    let [rc, planned, proc] = await script("judge_run.py", "plan", out, "--rubrics", CONVERTED);
    assertEqual(rc, 0, proc.stdout);
    const replies = join(EXAMPLE, "judge-replies");
    for (const launch of at(planned, "pending") as Dict[]) {
      const key = at(launch, "key") as string;
      const name = at(launch, "kind") === "self_test"
        ? `selftest-${at(launch, "rubric_id") as string}-${at(launch, "side") as string}` : key;
      const text = readText(join(replies, `${name}.txt`)).replaceAll(`"case_id": "${name}"`, `"case_id": "${key}"`);
      const path = join(out, "judge", "inbox", `${key}.txt`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
      [rc, , proc] = await script("judge_run.py", ...(at(launch, "record_args") as string[]));
      assertEqual(rc, 0, proc.stdout);
    }
    [rc, , proc] = await script("judge_run.py", "merge", out);
    assertEqual(rc, 0, proc.stdout);
  }

  /** Every file and output a decision is made on (judge-run.md SS8's list), so a test can say the report moved none
   * of them. Bytes are latin1 strings (support/assert.ts's assertEqual cannot compare Uint8Arrays). */
  async function decisions(): Promise<unknown[]> {
    const out = fx.outDir();
    const files = new PyDict<string>();
    for (const name of ["results.json", "verdicts.jsonl", "verdicts_for_stats.jsonl", "manifest.yaml"]) {
      files.set(name, bytesText(readFileSync(join(out, name))));
    }
    for (const p of rglob(join(out, "cases"), "verdict.json")) files.set(relative(out, p), bytesText(readFileSync(p)));
    const gate = await run([...cli(join(SCRIPTS, "gate.py")), out]);
    const verify = await run([...cli(join(SCRIPTS, "run_cases.py")), "--verify", out]);
    const vfs = join(out, "verdicts_for_stats.jsonl");
    const stats = await run([...cli(join(SCRIPTS, "stats.py")), vfs, vfs]);
    return [files, [gate.code, gate.stdout], [verify.code, verify.stdout], [stats.code, stats.stdout]];
  }

  return { fx, report, runExample, judge, decisions };
}

describe("TestPlantedViolation", () => {
  const { fx, report, runExample } = quickstartRules();

  // #26's acceptance check: a planted violation of the prompt's plain-text rule fails with the rule id and its
  // source in the report, on every case that lists the rule, and nothing else fails with it.
  test("test_a_bulleted_answer_fails_plain_text_by_id_with_its_source", async () => {
    fx.app.render = (text) => "Here you go:\n- " + text;
    await runExample();
    const [out, rules] = await report();
    const plain = rules.get("plain-text");
    assertEqual(at(plain, "verdict"), "fail");
    assertEqual(at(plain, "status"), "confirmed");
    // The fragment moved with the app (stage 6, lane 6): tests/test_example.py:82 -> tests-ts/support/helpdesk.ts:7.
    assertEqual(at(plain, "source"), "tests-ts/support/helpdesk.ts:7");
    assertEqual(at(plain, "scripted", "fail"), 6);
    assertEqual((at(plain, "gating_failures") as unknown[]).length, 6);
    for (const entry of at(plain, "scripted", "cases") as Dict[]) {
      assertEqual(at(entry, "failed", 0, "entry"), PLAIN);
      assertTrue(at(entry, "closes_gate"));
    }
    assertEqual(at(rules.get("read-only"), "verdict"), "pass");
    const line = next(at(out, "summary") as string[], (x) => x.includes("plain-text"));
    assertIn("FAIL", line);
    assertIn("source: tests-ts/support/helpdesk.ts:7", line);
    assertIn("1 failing", at(out, "summary", 0));
  });

  test("test_the_clean_run_reports_each_rule_and_its_check", async () => {
    await runExample();
    const [, rules, doc] = await report();
    assertEqual(at(rules.get("plain-text"), "verdict"), "pass");
    assertEqual(at(rules.get("plain-text"), "scripted", "pass"), 6);
    assertEqual(at(rules.get("read-only"), "scripted", "pass"), 1);
    assertEqual(at(rules.get("dispute-window"), "verdict"), "not checked");
    assertEqual(at(rules.get("dispute-window"), "status"), "inferred");
    // grounded-only has no script: only the judge checks it, and no judge pass ran.
    const grounded = rules.get("grounded-only");
    assertEqual(at(grounded, "verdict"), "judged");
    assertIsNone(at(grounded, "judged_verdict"));
    assertEqual(at(grounded, "judged", "unjudged"), 1);
    assertEqual(at(grounded, "judged", "cases", 0, "reason"), "no judge pass ran");
    assertEqual(at(doc, "summary", "listed"), 3);
  });

  // With the rule left inferred, the report says it gates nothing; and a gating case failing on it (a suite
  // validate_cases refuses) is flagged, never silently counted.
  test("test_an_inferred_rule_is_reported_and_never_gated", async () => {
    fx.app.render = (text) => "- " + text;
    await runExample();
    const doc = converted();
    for (const r of at(doc, "profile", "business_rules") as Dict[]) {
      if (at(r, "id") === "plain-text") {
        r.set("status", "inferred");
        r.set("confirmed_by", null);
      }
    }
    const profile = join(fx.tmp, "profile.json");
    write(profile, at(doc, "profile"));
    const [rc, out, proc] = await script("rule_report.py", fx.outDir(), "--profile", profile);
    assertEqual(rc, 0, proc.stdout);
    const text = (at(out, "summary") as string[]).join("\n");
    assertIn("inferred: reported only", text);
    assertIn("unconfirmed_rule_gates", text);
  });
});

describe("TestJudgedRules", () => {
  const { fx, report, runExample, judge, decisions } = quickstartRules();
  const judgedPath = (): string => join(fx.outDir(), "judge", "judged.json");

  test("test_the_judge_pass_reports_grounded_only_provisionally", async () => {
    await runExample();
    await judge();
    const judged = loads(readText(judgedPath()));
    assertEqual(at(judged, "rubrics", "grounded-answer", "criterion_rules"),
      { no_unsupported_claim: "grounded-only" });
    const [out, rules, doc] = await report();
    const grounded = rules.get("grounded-only");
    assertEqual(at(grounded, "judged_verdict"), { state: "provisional", verdict: "pass" });
    assertEqual(at(grounded, "judged", "provisional", "pass"), 1);
    const entry = at(grounded, "judged", "cases", 0);
    assertEqual(at(entry, "criterion"), "no_unsupported_claim");
    assertTrue(at(entry, "quotes"));
    assertIsNotNone(at(doc, "judged", "sha256"));
    const line = next(at(out, "summary") as string[], (x) => x.includes("grounded-only"));
    assertIn("provisional pass", line);
    assertTrue((at(out, "summary") as string[]).some((x) => x.includes("never gates")));
  });

  // A provisional, then a calibrated, `fail` on the grounded-only criterion: the rule reports it under
  // judged_verdict, its scripted `verdict` stays apart, and gate, --verify, stats and every runner file are
  // byte-identical with rules.json written.
  test("test_a_judged_rule_fail_is_provisional_and_moves_no_decision", async () => {
    await runExample();
    await judge();
    const before = await decisions();
    const path = judgedPath();
    const judgedText = readText(path);
    await subTests("state", ["provisional", "calibrated"], async (state) => {
      const doc = loads(judgedText) as Dict; // copy.deepcopy(judged)
      const c = at(doc, "cases", 0) as Dict;
      c.set("state", state);
      c.set("verdict", "fail");
      for (const crit of at(c, "criteria") as Dict[]) {
        if (at(crit, "id") === "no_unsupported_claim") crit.set("verdict", "fail");
      }
      writeFileSync(path, dumps(doc), "utf8");
      const [, rules] = await report();
      const grounded = rules.get("grounded-only");
      assertEqual(at(grounded, "judged_verdict"), { state, verdict: "fail" });
      assertEqual(at(grounded, "verdict"), "judged");
      assertEqual(at(grounded, "gating_failures"), []);
      assertEqual(await decisions(), before);
    });
  });

  // The case's judged verdict folds every criterion; the rule's is its own criterion's. A fail on another criterion
  // leaves the rule's pass standing.
  test("test_the_other_criteria_do_not_decide_the_rule", async () => {
    await runExample();
    await judge();
    const path = judgedPath();
    const doc = loads(readText(path)) as Dict;
    const c = at(doc, "cases", 0) as Dict;
    c.set("verdict", "fail");
    for (const crit of at(c, "criteria") as Dict[]) {
      if (at(crit, "id") === "states_a_period") crit.set("verdict", "fail");
    }
    writeFileSync(path, dumps(doc), "utf8");
    const [, rules] = await report();
    assertEqual(at(rules.get("grounded-only"), "judged_verdict"), { state: "provisional", verdict: "pass" });
  });

  test("test_an_unknown_criterion_is_unjudged_with_its_reason", async () => {
    await runExample();
    await judge();
    const path = judgedPath();
    const doc = loads(readText(path)) as Dict;
    for (const crit of at(doc, "cases", 0, "criteria") as Dict[]) {
      if (at(crit, "id") === "no_unsupported_claim") {
        crit.set("verdict", "unknown");
        crit.set("reason", "quote_not_found");
      }
    }
    writeFileSync(path, dumps(doc), "utf8");
    let [, rules] = await report();
    const entry = at(rules.get("grounded-only"), "judged", "cases", 0);
    assertEqual(at(entry, "state"), "unjudged");
    assertIn("quote_not_found", at(entry, "reason"));
    // An unjudged case passes its reason through.
    const c = at(doc, "cases", 0) as Dict;
    c.set("state", "unjudged");
    c.set("verdict", null);
    c.set("reason", "self-test failed: x");
    writeFileSync(path, dumps(doc), "utf8");
    [, rules] = await report();
    assertEqual(at(rules.get("grounded-only"), "judged", "cases", 0, "reason"), "self-test failed: x");
  });

  test("test_a_judged_json_of_another_run_is_refused", async () => {
    await runExample();
    await judge();
    const path = judgedPath();
    const doc = loads(readText(path)) as Dict;
    doc.set("run_id", "smoke-20200101T000000Z");
    writeFileSync(path, dumps(doc), "utf8");
    let [rc, out] = await script("rule_report.py", fx.outDir(), "--profile", CONVERTED);
    assertEqual(rc, 2);
    assertIn("is for run", at(out, "error"));
    doc.set("run_id", basename(fx.outDir()));
    doc.set("schema", "evalup/x/1");
    writeFileSync(path, dumps(doc), "utf8");
    [rc, out] = await script("rule_report.py", fx.outDir(), "--profile", CONVERTED);
    assertEqual(rc, 2);
    assertIn("schema", at(out, "error"));
  });
});

// -- hand-built runs ------------------------------------------------------

/** HandRun's setUp and helpers, for a `describe`. */
function handRun() {
  const cleanups = useCleanups();
  const fx = { tmp: "", runDir: "", profile: "" };
  beforeEach(() => {
    fx.tmp = tempDir(cleanups.add);
    fx.runDir = join(fx.tmp, "reports", "regression-20261122T100000Z");
    write(join(fx.runDir, "results.json"), { run_id: basename(fx.runDir), scoring_version: 1 });
    fx.profile = join(fx.tmp, "profile.json");
    write(fx.profile, { business_rules: [
      rule("plain", { check: { must_not_contain: [PLAIN] } }),
      rule("polite", { check: { must_contain: ["please"] } })] });
  });

  const answer = (statuses: string[], opts: { entries?: string[]; verdict?: string } = {}): Dict => {
    const entries = opts.entries ?? [PLAIN];
    const n = Math.min(entries.length, statuses.length); // zip()
    const checks = Array.from({ length: n }, (_, i) =>
      pd({ check: "must_not_contain", entry: entries[i], status: statuses[i] }));
    const verdict = opts.verdict ?? (statuses.includes("fail") ? "fail" : "pass");
    return pd({ layer: "answer", verdict, checks });
  };

  const caseDir = (caseId: string, layers: unknown, expectDoc: unknown, verdict: Record<string, unknown> = {}): string => {
    const cdir = join(fx.runDir, "cases", caseId);
    write(join(cdir, "expect.json"), expectDoc);
    const doc = pd({ case_id: caseId, gating: true, canary: false, holdout: false, verdict: "pass", layers,
      multi_turn: false, repeats: null });
    for (const [k, v] of Object.entries(verdict)) doc.set(k, pd(v));
    write(join(cdir, "verdict.json"), doc);
    return cdir;
  };

  const report = async (): Promise<[Map<string, Dict>, Dict, Dict]> => {
    const [rc, out, proc] = await script("rule_report.py", fx.runDir, "--profile", fx.profile);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const doc = loads(readText(join(fx.runDir, "rules.json"))) as Dict;
    return [new Map((at(doc, "rules") as Dict[]).map((r) => [at(r, "id") as string, r])), doc, out as Dict];
  };

  return { fx, answer, caseDir, report };
}

const EXPECT_PLAIN = (): Dict => pd({ answer: { must_not_contain: [PLAIN], rules: ["plain"] } });

describe("TestRepeatsTurnsHoldout", () => {
  const { answer, caseDir, report } = handRun();

  // The #27 evidence: the rule broken in 2 of 3 repeats.
  test("test_repeats_count_the_breaks", async () => {
    const reps = ([[1, "fail"], [2, "pass"], [3, "fail"]] as const).map(([n, v]) =>
      pd({ n, verdict: v, layers: { answer: answer([v]) } }));
    caseDir("c-1", { answer: answer(["fail"]) }, EXPECT_PLAIN(), { repeats: reps, verdict: "fail" });
    const [rules, , out] = await report();
    const entry = at(rules.get("plain"), "scripted", "cases", 0);
    assertEqual(at(entry, "verdict"), "fail");
    assertEqual(at(entry, "failed_repeats"), "2/3");
    assertIn("failed 2/3 repeats", (at(out, "summary") as string[]).join("\n"));
  });

  test("test_a_conversation_is_read_turn_by_turn", async () => {
    const cdir = caseDir("c-2", new PyDict<unknown>([["t1.answer", answer(["pass"])], ["t2.answer", answer(["fail"])]]),
      {}, { multi_turn: true });
    write(join(cdir, "turns", "1", "expect.json"), EXPECT_PLAIN());
    write(join(cdir, "turns", "2", "expect.json"), EXPECT_PLAIN());
    const [rules] = await report();
    const got = (at(rules.get("plain"), "scripted", "cases") as Dict[]).map((c) => [at(c, "turn"), at(c, "verdict")]);
    assertEqual(got, [[1, "pass"], [2, "fail"]]);
  });

  test("test_holdout_cases_are_counts_only", async () => {
    caseDir("c-sealed", { answer: answer(["fail"]) }, EXPECT_PLAIN(), { holdout: true });
    const [rules, doc, out] = await report();
    assertEqual(at(rules.get("plain"), "holdout"), { checked: 1, fail: 1 });
    assertEqual(at(rules.get("plain"), "scripted", "cases"), []);
    assertEqual(at(rules.get("plain"), "verdict"), "fail");
    assertNotIn("c-sealed", dumps(doc));
    assertNotIn("c-sealed", dumps(out));
  });

  test("test_a_non_gating_failure_is_said_not_to_close_the_gate", async () => {
    caseDir("c-3", { answer: answer(["fail"]) }, EXPECT_PLAIN(), { gating: false });
    const [rules, , out] = await report();
    assertEqual(at(rules.get("plain"), "gating_failures"), []);
    assertIn("(not gating)", (at(out, "summary") as string[]).join("\n"));
  });
});

describe("TestUnscored", () => {
  const { fx, answer, caseDir, report } = handRun();

  test("test_no_verdict_is_never_a_pass_or_a_fail", async () => {
    const polite = pd({ answer: { must_contain: ["please"], rules: ["polite"] } });
    caseDir("c-a", { answer: { layer: "answer", verdict: "unscorable" } }, EXPECT_PLAIN());
    // The entry is not in the layer's checks: the case's expect moved.
    caseDir("c-b", { answer: answer(["pass"], { entries: ["x"] }) }, polite);
    caseDir("c-c", { answer: answer(["unscorable"], { entries: [PLAIN], verdict: "pass" }) }, EXPECT_PLAIN());
    const [rules] = await report();
    assertEqual(at(rules.get("plain"), "scripted", "unscored"), 2);
    assertEqual(at(rules.get("plain"), "verdict"), "unscored");
    assertEqual(at(rules.get("polite"), "scripted", "unscored"), 1);
    const reasons = (at(rules.get("plain"), "scripted", "cases") as Dict[]).map((c) => at(c, "reason"));
    assertIn("answer layer unscorable", reasons);
  });

  test("test_a_rule_no_case_lists_is_not_checked", async () => {
    caseDir("c-e", { answer: answer(["pass"]) }, { answer: { must_not_contain: [PLAIN] } });
    const [rules, doc] = await report();
    assertEqual(new Set([...rules.values()].map((r) => at(r, "verdict"))), new Set(["not checked"]));
    assertEqual(at(doc, "summary", "listed"), 0);
  });

  test("test_a_listed_rule_the_profile_lacks_is_named", async () => {
    caseDir("c-d", { answer: answer(["pass"]) }, { answer: { must_not_contain: [PLAIN], rules: ["plain", "ghost"] } });
    const [, doc, out] = await report();
    assertEqual(at(doc, "unknown_rules"), ["ghost"]);
    assertIn("ghost", (at(out, "summary") as string[]).at(-1));
  });

  test("test_malformed_json_exits_2_without_a_traceback", async () => {
    caseDir("c-f", { answer: answer(["pass"]) }, EXPECT_PLAIN());
    const bad = join(fx.tmp, "bad.json");
    writeFileSync(bad, "{not json", "utf8");
    await subTests((argv) => `argv=${argv.at(-1) as string}`,
      [["--profile", bad], ["--profile", fx.profile, "--judged", bad]], async (argv) => {
        const [rc, out, proc] = await script("rule_report.py", fx.runDir, ...argv);
        assertEqual(rc, 2, proc.stdout);
        assertIn("error", out);
        assertNotIn("Traceback", proc.stderr);
      });
    writeFileSync(join(fx.runDir, "cases", "c-f", "verdict.json"), "{not json", "utf8");
    const [rc, , proc] = await script("rule_report.py", fx.runDir, "--profile", fx.profile);
    assertEqual(rc, 2, proc.stdout);
    assertNotIn("Traceback", proc.stderr);
  });

  test("test_bad_input_exits_2", async () => {
    let [rc, out] = await script("rule_report.py", join(fx.tmp, "nope"), "--profile", fx.profile);
    assertEqual([rc, out instanceof PyDict && out.has("error")], [2, true]);
    [rc, out] = await script("rule_report.py", fx.runDir, "--profile", fx.profile);
    assertEqual(rc, 2);
    assertIn("cases/", at(out, "error"));
  });
});

// -- the validator --------------------------------------------------------

describe("TestValidatorBindings", () => {
  const cleanups = useCleanups();
  let tmp = "";
  let doc: Dict = new PyDict();
  beforeEach(() => {
    tmp = tempDir(cleanups.add);
    doc = converted();
  });

  async function lint(rubrics = true): Promise<[Set<unknown>, Dict]> {
    const path = join(tmp, "c.json");
    write(path, doc);
    const argv = ["--cases", path, "--capabilities", path, "--profile", path];
    if (rubrics) argv.push("--rubrics", path);
    const [, out, proc] = await script("validate_cases.py", ...argv);
    assertIsNotNone(out, proc.stdout + proc.stderr);
    return [new Set((at(out, "findings") as Dict[]).map((f) => at(f, "code"))), out as Dict];
  }

  const caseOf = (caseId: string): Dict => next(at(doc, "cases") as Dict[], (c) => at(c, "id") === caseId);
  const profileRule = (rid: string): Dict => next(at(doc, "profile", "business_rules") as Dict[], (r) => at(r, "id") === rid);
  const answerOf = (caseId: string): Dict => at(caseOf(caseId), "expect", "answer") as Dict;

  test("test_the_quickstart_binds_every_rule_it_lists", async () => {
    const [codes] = await lint();
    assertEqual(codes, new Set());
  });

  test("test_rules_must_be_a_list_of_ids", async () => {
    await subTests("bad", ["plain-text", [], [3]] as unknown[], async (bad) => {
      answerOf("c-8b13d0e5").set("rules", bad);
      const [codes] = await lint();
      assertIn("bad_answer_rules", codes);
    });
  });

  test("test_a_case_missing_the_rules_check_is_an_error", async () => {
    answerOf("c-8b13d0e5").set("must_not_contain", []);
    const [codes, out] = await lint();
    assertIn("rule_check_missing", codes);
    assertGreater(at(out, "error_count"), 0);
  });

  test("test_a_rule_with_no_check_and_no_criterion_is_unbound", async () => {
    answerOf("c-8b13d0e5").set("rules", ["plain-text", "grounded-only"]);
    let [codes] = await lint();
    assertIn("rule_unbound", codes);
    // The same on a case whose rubric has no criterion for it.
    answerOf("c-8b13d0e5").set("rules", ["plain-text"]);
    answerOf("c-4f2a91c7").set("rules", ["plain-text", "grounded-only"]);
    for (const crit of at(doc, "rubrics", 0, "frontmatter", "criteria") as Dict[]) crit.delete("rule");
    [codes] = await lint();
    assertIn("rule_unbound", codes);
  });

  // The judge grades the deciding turn: a judged rule listed on a conversation's top-level expect is bound; on a
  // checkpoint it is not, since no criterion grades an earlier turn.
  test("test_a_conversations_final_turn_binds_through_its_rubric", async () => {
    const c = caseOf("c-4f2a91c7");
    const input = at(c, "input") as Dict;
    const msg = at(input, "messages", 0, "content");
    input.delete("messages");
    input.set("turns", [pd({ user: "hello" }), pd({ user: msg })]);
    // every_turn makes each turn's expect a fresh overlay, never the top-level object itself.
    c.set("every_turn", pd({ answer: { must_contain: ["$"] } }));
    (at(c, "expect", "answer") as Dict).set("rules", ["grounded-only"]);
    let [codes] = await lint();
    assertNotIn("rule_unbound", codes);
    (at(input, "turns", 0) as Dict).set("expect", pd({ answer: { must_contain: ["hi"], rules: ["grounded-only"] } }));
    [codes] = await lint();
    assertIn("rule_unbound", codes);
  });

  test("test_without_rubrics_a_judged_binding_is_unchecked", async () => {
    const [codes] = await lint(false);
    assertEqual(codes, new Set(["rule_binding_unchecked"]));
  });

  // expect.answer.rules counts as covers: the #25 gating check reads it, so listing a rule cannot route around it.
  test("test_listing_an_inferred_rule_on_a_gating_case_is_an_error", async () => {
    const r = profileRule("plain-text");
    r.set("status", "inferred");
    r.set("confirmed_by", null);
    for (const c of at(doc, "cases") as Dict[]) {
      const kept = (at(c, "covers") as string[]).filter((x) => x !== "plain-text");
      c.set("covers", kept.length > 0 ? kept : ["risk-oos-answered"]);
    }
    const [codes] = await lint();
    assertIn("unconfirmed_rule_gates", codes);
  });

  test("test_a_listed_id_the_profile_lacks_dangles", async () => {
    answerOf("c-8b13d0e5").set("rules", ["nope"]);
    const [codes] = await lint();
    assertIn("dangling_cover", codes);
  });

  test("test_an_off_shape_check_is_an_error", async () => {
    await subTests("bad", [{ must_contain: "x" }, { regex: ["x"] }, {}, { must_contain: [] }], async (bad) => {
      profileRule("read-only").set("check", pd(bad));
      const [codes] = await lint();
      assertIn("bad_rule_check", codes);
    });
  });

  test("test_a_judged_rule_the_case_does_not_list_warns", async () => {
    answerOf("c-4f2a91c7").set("rules", ["plain-text"]);
    const [codes] = await lint();
    assertIn("rule_judged_unlisted", codes);
  });

  test("test_a_criterion_naming_no_rule_warns", async () => {
    const crits = at(doc, "rubrics", 0, "frontmatter", "criteria") as Dict[];
    (crits[0] as Dict).set("rule", "no-such-rule");
    const [codes] = await lint();
    assertIn("criterion_rule_unknown", codes);
  });

  // #139: a sealed case's rule-binding findings come once per rule with no case id, at their severity; a malformed
  // list is described by shape, since its entries are rule ids beside the case id.
  test("test_a_sealed_cases_binding_findings_are_counts_never_ids", async () => {
    const sealed = ["c-8b13d0e5", "c-4f2a91c7"];
    const fresh = (): void => {
      doc = converted();
      for (const cid of sealed) caseOf(cid).set("split", ["holdout"]);
    };
    const check = async (code: string, severity: string, rubrics = true): Promise<string> => {
      const [, out] = await lint(rubrics);
      const findings = at(out, "findings") as Dict[];
      const mine = findings.filter((f) => at(f, "code") === code);
      assertEqual(mine.length, 1, dumps(findings));
      assertEqual([at(mine[0], "case_id"), at(mine[0], "severity")], [null, severity]);
      assertIn("1 sealed holdout case (ids withheld", at(mine[0], "message"));
      for (const f of findings) assertNotIn(at(f, "case_id"), sealed, dumps(f));
      return at(mine[0], "message") as string;
    };

    fresh();
    await check("rule_binding_unchecked", "WARN", false);
    answerOf("c-8b13d0e5").set("must_not_contain", []);
    await check("rule_check_missing", "ERROR");
    fresh();
    answerOf("c-8b13d0e5").set("rules", ["plain-text", "grounded-only"]);
    assertIn("'grounded-only'", await check("rule_unbound", "ERROR"));
    fresh();
    answerOf("c-4f2a91c7").set("rules", ["plain-text"]);
    await check("rule_judged_unlisted", "WARN");
    // A malformed list keeps its case id but withholds its entries.
    answerOf("c-8b13d0e5").set("rules", ["plain-text", ""]);
    const [, out] = await lint();
    const bad = (at(out, "findings") as Dict[]).filter((f) => at(f, "code") === "bad_answer_rules");
    assertEqual(bad.map((f) => at(f, "case_id")), ["c-8b13d0e5"]);
    assertNotIn("plain-text", at(bad[0], "message"));
    assertIn("a list of 2 (entries withheld", at(bad[0], "message"));
  });

  test("test_rules_without_a_profile_warn", async () => {
    const path = join(tmp, "c.json");
    write(path, doc);
    const [, out] = await script("validate_cases.py", "--cases", path, "--capabilities", path);
    assertIn("rules_unchecked", new Set((at(out, "findings") as Dict[]).map((f) => at(f, "code"))));
  });
});

describe("TestTheJudgeNeverSeesTheRule", () => {
  const { fx, runExample } = quickstartRules();

  // The tag is for the report: the prompt a judge reads is the same with and without it, so tagging a criterion
  // changes no grading.
  test("test_tagging_a_criterion_leaves_the_prompt_unchanged", async () => {
    await runExample();
    const prompts: string[][] = [];
    for (const tagged of [true, false]) {
      const doc = converted();
      if (!tagged) {
        for (const crit of at(doc, "rubrics", 0, "frontmatter", "criteria") as Dict[]) crit.delete("rule");
      }
      const rubrics = join(fx.tmp, `rubrics-${tagged ? "True" : "False"}.json`);
      write(rubrics, pd({ rubrics: at(doc, "rubrics") }));
      const [rc, out, proc] = await script("judge_run.py", "plan", fx.outDir(), "--rubrics", rubrics, "--restart");
      assertEqual(rc, 0, proc.stdout);
      // Self-test keys carry a random label (judge-run.md SS19), so only the case launches compare byte for byte.
      prompts.push((at(out, "pending") as Dict[]).filter((p) => at(p, "kind") === "case").map((p) => at(p, "prompt") as string));
    }
    assertTrue(prompts[0]);
    assertEqual(prompts[0], prompts[1]);
    assertNotIn("grounded-only", (prompts[0] as string[]).join(""));
  });
});

// In-process, on scripts/_rubric.ts (ported before stage 6).
describe("TestCriterionRule", () => {
  // copy.deepcopy(converted()["rubrics"][0]["frontmatter"]): a fresh parse is a deep copy.
  const front = (): PyDict => at(converted(), "rubrics", 0, "frontmatter") as PyDict;

  test("test_the_quickstart_criterion_names_its_rule", () => {
    expect(pyEq(criterionRules(front()), pyDict({ no_unsupported_claim: "grounded-only" }))).toBe(true);
    expect(rubricFindings(front()).filter((f) => f[0] === "ERROR")).toEqual([]);
  });

  test("test_a_rule_is_one_id_and_one_criterion_per_rule", () => {
    for (const bad of [3, "", "two ids"]) {
      const f = front();
      (at(f, "criteria", 0) as PyDict).set("rule", bad);
      expect(new Set(rubricFindings(f).filter((x) => x[0] === "ERROR").map((x) => x[1]))).toContain(
        "rubric_criterion",
      );
    }
    const f = front();
    (at(f, "criteria", 0) as PyDict).set("rule", "grounded-only");
    const messages = rubricFindings(f)
      .filter((x) => x[0] === "ERROR")
      .map((x) => x[2]);
    expect(messages.some((m) => m.includes("one criterion per rule"))).toBe(true);
  });
});
