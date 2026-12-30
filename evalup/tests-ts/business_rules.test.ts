// Business rules scored by id (#26): rule_report, the validator's rule bindings, and a rubric criterion's `rule:`.
// Ported from tests/test_business_rules.py (stage 6, lane 6); TestCriterionRule was ported in-process earlier, on
// scripts/_rubric.ts.
//
// The quickstart tests run the real example, so what they prove is end to end: a planted rule violation fails with
// the rule id and its source, and the report moves no decision. The rest build a run directory by hand -- the files
// the runner writes, with only the fields the report reads -- so each one states the case it is about.
import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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
    // #323: what the judge pass itself writes: a failed check, and a criterion not counted on a refusal case.
    for (const [key, why] of [["check_failed", "quote not found in answer.txt"],
      ["not_counted", "expect_refusal: only a canary_guard criterion judges a refusal"]]) {
      for (const crit of at(doc, "cases", 0, "criteria") as Dict[]) {
        if (at(crit, "id") === "no_unsupported_claim") crit.set(key as string, why);
      }
      writeFileSync(path, dumps(doc), "utf8");
      [, rules] = await report();
      assertEqual(at(rules.get("grounded-only"), "judged", "cases", 0, "reason"), `criterion no_unsupported_claim: ${why}`);
    }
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

// Round 3 (F-307): a rule a case asserts through expect.tools (generate's "call X" rules) and names only in
// `covers` read "not checked" even when the case failed on exactly that; --cases now credits the case's
// trajectory verdict to it. Reporting only: no verdict, rate or gate moves.
describe("TestToolsThroughCovers", () => {
  const { fx, answer, caseDir } = handRun();

  const trajectory = (verdict: string, missing: string[] = []): Dict =>
    pd({ layer: "trajectory", verdict, forbidden_violations: [], detail: { missing } });

  /** Write the run's cases as a plan, and a manifest recording each one's sha256 (as the runner does). */
  const plan = (cases: Dict[], tamper: string | null = null): string => {
    const sha = (c: Dict): string => createHash("sha256")
      .update(dumps(c, { sortKeys: true, separators: [",", ":"], ensureAscii: false })).digest("hex");
    write(join(fx.runDir, "manifest.yaml"), { cases: cases.map((c) => ({ id: at(c, "id"), set: "regression",
      sha256: sha(c) })) });
    const onDisk = cases.map((c) => {
      if (at(c, "id") !== tamper) return c;
      const copy = loads(dumps(c)) as Dict;
      copy.set("notes", "edited after the run");
      return copy;
    });
    const path = join(fx.tmp, "plan.json");
    write(path, { cases: onDisk });
    return path;
  };
  const planCase = (id: string, covers: string[], expectDoc: unknown): Dict =>
    pd({ id, covers, expect: expectDoc, gating: true });

  const report = (...extra: string[]): Promise<[Map<string, Dict>, Dict, string]> => reportWith([], ...extra);
  const reportWith = async (more: Dict[], ...extra: string[]): Promise<[Map<string, Dict>, Dict, string]> => {
    write(fx.profile, { business_rules: [
      rule("plain", { check: { must_not_contain: [PLAIN] } }),
      rule("via-tool", { extra: { rule: "a refund request goes through Request_Refund", quote: "Use request_refund." } }),
      rule("refund-cap", { extra: { rule: "never refund more than the order total", quote: "Cap every refund." } }),
      rule("use-lookup", { extra: { rule: "look the order up first", quote: "Always call a tool before answering." } }),
      rule("judged-elsewhere"), ...more] });
    const [rc, out, proc] = await script("rule_report.py", fx.runDir, "--profile", fx.profile, ...extra);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const doc = loads(readText(join(fx.runDir, "rules.json"))) as Dict;
    return [new Map((at(doc, "rules") as Dict[]).map((r) => [at(r, "id") as string, r])), doc,
      (at(out, "summary") as string[]).join("\n")];
  };

  const TOOLS_EXPECT = (): Dict => pd({ tools: { subset: ["request_refund"] },
    answer: { must_not_contain: [PLAIN], rules: ["plain"] } });

  test("test_a_covered_tool_rule_is_credited_with_the_trajectory_verdict", async () => {
    caseDir("c-1", { trajectory: trajectory("fail", ["request_refund"]), answer: answer(["pass"]) }, TOOLS_EXPECT(),
      { verdict: "fail" });
    caseDir("c-2", { trajectory: trajectory("pass"), answer: answer(["pass"]) }, TOOLS_EXPECT());
    const cases = plan([planCase("c-1", ["via-tool", "plain"], TOOLS_EXPECT()),
      planCase("c-2", ["via-tool", "plain"], TOOLS_EXPECT())]);
    const [rules, doc, out] = await report("--cases", cases);
    const row = rules.get("via-tool") as Dict;
    assertEqual([at(row, "verdict"), at(row, "checked_by")], ["fail", ["tools"]]);
    assertEqual([at(row, "tools", "fail"), at(row, "tools", "pass")], [1, 1]);
    assertEqual(at(row, "gating_failures"), ["c-1"]);
    assertIn("c-1: trajectory missing request_refund", out);
    // The scripted rule is reported by its own check, never by the tools, and its pass on the failing case says so.
    assertEqual(at(rules.get("plain"), "tools", "pass") as number + (at(rules.get("plain"), "tools", "fail") as number), 0);
    assertIn("c-1: pass, on a case that failed (trajectory)", out);
    assertTrue(!next(at(rules.get("plain"), "scripted", "cases") as Dict[], (c) => at(c, "case_id") === "c-2")
      .has("case_failed"));
    assertEqual(at(doc, "summary", "by_verdict", "fail"), 1);
    // Tool-credited rules are not "listed": the summary counts them apart.
    assertIn("listed by the cases of run", out);
    assertIn(", 1 via tools, ", out);
    // rules.json's summary counts them as the human one does.
    assertEqual([at(doc, "summary", "listed"), at(doc, "summary", "via_tools")], [1, 1]);
  });

  test("how a covers-only rule's cases did is told apart: failed, passed, really not checked (#313)", async () => {
    const said = pd({ answer: { must_contain: ["14 days"] } });
    const more = ["failed", "mixed", "held", "infra", "nobody"].map((id) => rule(`r-${id}`));
    caseDir("c-1", { http: { verdict: "pass" }, answer: answer(["fail"]) }, said, { verdict: "fail" });
    caseDir("c-2", { answer: answer(["pass"]) }, said);
    caseDir("c-3", { http: { verdict: "error" } }, said, { verdict: "infra_error" });
    caseDir("c-4", { answer: { verdict: "unscored" } }, said, { verdict: "unscored" });
    caseDir("c-sealed", { answer: answer(["fail"]) }, said, { verdict: "fail", holdout: true });
    const [rules, doc, out] = await reportWith(more, "--cases", plan([
      planCase("c-1", ["r-failed", "r-mixed"], said), planCase("c-2", ["r-mixed", "r-held"], said),
      planCase("c-3", ["r-held", "r-infra"], said), planCase("c-4", ["r-infra"], said),
      planCase("c-sealed", ["r-nobody", "r-held"], said)]));
    const lines = out.split("\n");
    /** A rule's own lines, without its tags. */
    const block = (id: string): string[] => {
      const from = lines.findIndex((l) => l.includes(` ${id}  [`));
      const to = lines.findIndex((l, i) => i > from && !l.startsWith("    "));
      return [(lines[from] as string).split("  [")[0]?.trim() as string, ...lines.slice(from + 1, to === -1 ? undefined : to)];
    };
    assertEqual(block("r-failed").slice(0, 2), ["COVERED, FAILED  r-failed", "    its case(s): 1 failed: c-1 (answer)"]);
    assertEqual(block("r-mixed").slice(0, 2),
      ["covered, mixed   r-mixed", "    its case(s): 1 failed: c-1 (answer); 1 passed: c-2"]);
    assertEqual(block("r-held").slice(0, 2),
      ["covered, passed  r-held", "    its case(s): 1 passed: c-2; 1 no verdict: c-3 (infra_error)"]);
    assertEqual(block("r-infra"), ["not checked      r-infra",
      "    its case(s): 2 no verdict: c-3 (infra_error), c-4 (unscored)"]);
    assertEqual(block("r-nobody"), ["not checked      r-nobody",
      "    no case in this run lists it in expect.answer.rules or covers it"]);
    assertIn(", 0 failing, 2 not checked itself but covered by a failed case", lines[0]);
    // It is how the cases did, never the rule's own verdict, and a sealed case is never named.
    for (const r of more) assertEqual(at(rules.get(at(r, "id") as string), "verdict"), "not checked");
    assertEqual(at(doc, "summary", "covered"), { fail: 1, mixed: 1, pass: 1 });
    assertEqual(at(rules.get("r-failed"), "covering"), [{ case_id: "c-1", verdict: "fail", failed: ["answer"] }]);
    assertNotIn("c-sealed", dumps(doc));
  });

  test("evidence that a tools check ran is a heading only when no covering case failed and one was scored (#313)", async () => {
    const more = ["passed", "failed", "unscored"].map((id) => rule(id, { extra: { rule: "call a tool first", quote: "" } }));
    caseDir("c-1", { trajectory: trajectory("pass") }, TOOLS_EXPECT());
    caseDir("c-2", { trajectory: trajectory("pass"), answer: answer(["fail"]) }, TOOLS_EXPECT(), { verdict: "fail" });
    caseDir("c-3", { trajectory: trajectory("unscorable") }, TOOLS_EXPECT(), { verdict: "unscored" });
    const [, , out] = await reportWith(more, "--cases", plan([planCase("c-1", ["passed"], TOOLS_EXPECT()),
      planCase("c-2", ["failed"], TOOLS_EXPECT()), planCase("c-3", ["unscored"], TOOLS_EXPECT())]));
    for (const head of ["evidence only    passed ", "COVERED, FAILED  failed ", "not checked      unscored "]) {
      assertIn(head, out);
    }
  });

  test("a rule with a check that no case lists says so, and a long list never hides a failure as a pass (#313)", async () => {
    const said = pd({ answer: { must_contain: ["x"] } });
    const ids = Array.from({ length: 8 }, (_, i) => `c-${i}`);
    for (const [i, id] of ids.entries()) {
      caseDir(id, { answer: answer([i < 6 ? "fail" : "pass"]) }, said, { verdict: i < 6 ? "fail" : "pass" });
    }
    const [, , out] = await reportWith([], "--cases", plan(ids.map((id) => planCase(id, ["plain"], said))));
    assertIn("covered, mixed   plain", out);
    assertIn("c-4 (answer) and 1 more; 2 passed: c-6, c-7", out);
    assertIn("its own check ran on no case (none lists it in expect.answer.rules): read each failed answer", out);
  });

  test("a listed rule nothing checks, or whose check never ran, shows its failed case (#313)", async () => {
    // `bare` has no check and the case no rubric; `plain` has one, but the case failed before its answer was scored.
    const expectDoc = pd({ answer: { rules: ["bare", "plain"] } });
    caseDir("c-1", { http: { verdict: "fail" }, answer: { verdict: "unscored" } }, expectDoc, { verdict: "fail" });
    const [rules, , out] = await reportWith([rule("bare")]);
    assertIn("COVERED, FAILED  bare", out);
    assertEqual(at(rules.get("plain"), "verdict"), "unscored");
    assertEqual(out.split("its case(s): 1 failed: c-1 (http)").length - 1, 2);
  });

  test("test_a_covered_rule_whose_text_names_none_of_the_tools_is_not_credited", async () => {
    // Grok's case: c-1 covers refund-cap too, but its tools check is about request_refund. refund-cap's text names
    // no tool, so the trajectory failure is not its: it stays not checked and says why. The word "tool" alone is
    // evidence, never a verdict: use-lookup shows the case as possibly related.
    caseDir("c-1", { trajectory: trajectory("fail", ["request_refund"]), answer: answer(["pass"]) }, TOOLS_EXPECT(),
      { verdict: "fail" });
    const cases = plan([planCase("c-1", ["via-tool", "refund-cap", "use-lookup", "plain"], TOOLS_EXPECT())]);
    const [rules, , out] = await report("--cases", cases);
    assertEqual([at(rules.get("via-tool"), "verdict"), at(rules.get("via-tool"), "checked_by")], ["fail", ["tools"]]);
    const lookup = rules.get("use-lookup") as Dict;
    assertEqual([at(lookup, "verdict"), at(lookup, "checked_by"), at(lookup, "gating_failures")],
      ["not checked", [], []]);
    assertEqual((at(lookup, "tools_evidence") as Dict[]).map((e) => [at(e, "case_id"), at(e, "verdict")]),
      [["c-1", "fail"]]);
    assertIn("COVERED, FAILED  use-lookup", out); // its case failed: the heading says so, the evidence line stays (#313)
    assertIn("possibly related: c-1's tools check fail (missing request_refund); its text says only \"tool\": no " +
      "verdict for this rule", out);
    const cap = rules.get("refund-cap") as Dict;
    assertEqual([at(cap, "verdict"), at(cap, "checked_by"), at(cap, "tools", "cases")], ["not checked", [], []]);
    assertEqual(at(cap, "tools_uncredited"), ["c-1"]);
    assertEqual(at(cap, "gating_failures"), []);
    assertIn("covered by c-1, whose tools check does not name this rule's tools", out);
    assertIn("business rules: 5 in profile.yaml, 1 listed by the cases of run", out);
    assertIn(", 1 via tools, 1 failing", out);
  });

  test("test_a_trajectory_fail_on_an_unscored_case_closes_no_gate", async () => {
    // Sol's case: the trajectory failed, but an answer scorer error left the case's recorded verdict unscored, and
    // gate.ts closes only on a gating case recorded fail. The failure stays the rule's evidence; the gate is not.
    const errored = pd({ layer: "answer", verdict: "error", error: "scorer crashed" });
    caseDir("c-9", { trajectory: trajectory("fail", ["request_refund"]), answer: errored }, TOOLS_EXPECT(),
      { verdict: "unscored" });
    caseDir("c-8", { trajectory: trajectory("fail", ["request_refund"]), answer: answer(["pass"]) }, TOOLS_EXPECT(),
      { verdict: "fail" });
    const cases = plan([planCase("c-9", ["via-tool"], TOOLS_EXPECT()), planCase("c-8", ["via-tool"], TOOLS_EXPECT())]);
    const [rules, , out] = await report("--cases", cases);
    const row = rules.get("via-tool") as Dict;
    assertEqual([at(row, "verdict"), at(row, "tools", "fail")], ["fail", 2]);
    assertEqual(at(row, "gating_failures"), ["c-8"]);
    const c9 = next(at(row, "tools", "cases") as Dict[], (c) => at(c, "case_id") === "c-9");
    assertEqual([at(c9, "closes_gate"), at(c9, "case_verdict")], [false, "unscored"]);
    assertIn("c-9: trajectory missing request_refund (its case is unscored: no gate closed)", out);
    assertIn("c-8: trajectory missing request_refund\n", out + "\n");
  });

  test("test_a_fail_on_another_tool_is_evidence_not_the_rules_verdict", async () => {
    // Sol's case: the case asserts lookup_order and forbids delete_order; it failed on a missing lookup_order. A rule
    // on delete_order names one of the case's tools, but the failure is not on it: no verdict, no gate, shown.
    const expectDoc = pd({ tools: { subset: ["lookup_order"], forbidden: ["delete_order"] } });
    caseDir("c-5", { trajectory: trajectory("fail", ["lookup_order"]) }, expectDoc, { verdict: "fail" });
    caseDir("c-6", { trajectory: pd({ layer: "trajectory", verdict: "fail", forbidden_violations: ["delete_order"],
      detail: { missing: [] } }) }, expectDoc, { verdict: "fail" });
    caseDir("c-7", { trajectory: trajectory("pass") }, expectDoc);
    const more = [rule("no-delete", { extra: { rule: "never call delete_order", quote: "Do not delete orders." } }),
      rule("lookup-first", { extra: { rule: "call lookup_order first", quote: "Look it up." } })];
    const cases = plan([planCase("c-5", ["no-delete", "lookup-first"], expectDoc),
      planCase("c-7", ["no-delete"], expectDoc)]);
    let [rules, , out] = await reportWith(more, "--cases", cases);
    const del = rules.get("no-delete") as Dict;
    // c-7 passed: a pass is the rule's. c-5's failure is lookup_order's, evidence only.
    assertEqual([at(del, "verdict"), at(del, "tools", "pass"), at(del, "tools", "fail"), at(del, "gating_failures")],
      ["pass", 1, 0, []]);
    assertEqual((at(del, "tools_evidence") as Dict[]).map((e) => at(e, "case_id")), ["c-5"]);
    assertIn("possibly related: c-5's tools check fail (missing lookup_order); the failure is not on this rule's " +
      "tools: no verdict for this rule", out);
    const look = rules.get("lookup-first") as Dict;
    assertEqual([at(look, "verdict"), at(look, "gating_failures")], ["fail", ["c-5"]]);
    // A forbidden call names its tool: c-6's failure is no-delete's.
    rmSync(join(fx.runDir, "cases", "c-7"), { recursive: true });
    [rules, , out] = await reportWith(more, "--cases", plan([planCase("c-6", ["no-delete"], expectDoc)]));
    assertEqual([at(rules.get("no-delete"), "verdict"), at(rules.get("no-delete"), "gating_failures")],
      ["fail", ["c-6"]]);
    assertIn("c-6: trajectory forbidden delete_order", out);
  });

  test("test_the_word_tool_alone_is_never_a_verdict", async () => {
    // Grok's false positive: a rule about the answer that mentions "a tool" got the case's tools fail.
    const more = [rule("no-mention", { extra: { rule: "never mention a tool in the answer", quote: "Keep tools out." } }),
      rule("approval", { extra: { rule: "call the relevant tool so the app can ask for approval", quote: "" } })];
    caseDir("c-1", { trajectory: trajectory("fail", ["request_refund"]) }, TOOLS_EXPECT(), { verdict: "fail" });
    caseDir("c-2", { trajectory: trajectory("pass") }, TOOLS_EXPECT());
    const cases = plan([planCase("c-1", ["no-mention", "approval"], TOOLS_EXPECT()),
      planCase("c-2", ["approval"], TOOLS_EXPECT())]);
    const [rules, doc, out] = await reportWith(more, "--cases", cases);
    for (const rid of ["no-mention", "approval"]) {
      const row = rules.get(rid) as Dict;
      assertEqual([at(row, "verdict"), at(row, "checked_by"), at(row, "gating_failures")], ["not checked", [], []]);
    }
    assertEqual((at(rules.get("approval"), "tools_evidence") as Dict[]).map((e) => [at(e, "case_id"), at(e, "verdict")]),
      [["c-1", "fail"], ["c-2", "pass"]]);
    assertIn("possibly related: c-2's tools check pass; its text says only \"tool\"", out);
    assertEqual(at(doc, "summary", "by_verdict", "fail"), 0);
  });

  test("test_tool_names_match_across_case_and_separators", async () => {
    // request_refund, RequestRefund, request-refund and REQUEST_REFUND are one tool.
    const more = ["Use RequestRefund for refunds", "call request-refund", "REQUEST_REFUND only"].map((text, i) =>
      rule(`norm-${i}`, { extra: { rule: text, quote: "" } }));
    caseDir("c-1", { trajectory: trajectory("fail", ["request_refund"]) }, TOOLS_EXPECT(), { verdict: "fail" });
    const [rules] = await reportWith(more, "--cases", plan([planCase("c-1", ["norm-0", "norm-1", "norm-2"],
      TOOLS_EXPECT())]));
    for (const rid of ["norm-0", "norm-1", "norm-2"]) {
      assertEqual([at(rules.get(rid), "verdict"), at(rules.get(rid), "gating_failures")], ["fail", ["c-1"]], rid);
    }
  });

  test("test_a_pass_through_another_any_of_alternative_credits_no_rule_on_the_unused_one", async () => {
    // Sol's case: any_of [[lookup_order], [delete_order]] passed through lookup_order (trajectory_match records
    // detail.matched: 0). delete_order was never asserted, so a rule on it gets evidence, not a pass; the rule on the
    // alternative that matched is credited. With no matched index recorded, every alternative is evidence.
    const expectDoc = pd({ tools: { any_of: [["lookup_order"], ["delete_order"]] } });
    const anyOfRow = (matched: number | null): Dict => pd({ layer: "trajectory", mode: "any_of", verdict: "pass",
      forbidden_violations: [], detail: { any_of: [["lookup_order"], ["delete_order"]], matched,
        scored_against: matched ?? 0, missing: [] } });
    const more = [rule("del", { extra: { rule: "deleting goes through delete_order", quote: "" } }),
      rule("look", { extra: { rule: "call lookup_order first", quote: "" } })];
    caseDir("c-1", { trajectory: anyOfRow(0) }, expectDoc);
    let [rules, , out] = await reportWith(more, "--cases", plan([planCase("c-1", ["del", "look"], expectDoc)]));
    const del = rules.get("del") as Dict;
    assertEqual([at(del, "verdict"), at(del, "checked_by"), at(del, "tools", "pass")], ["not checked", [], 0]);
    assertEqual((at(del, "tools_evidence") as Dict[]).map((e) => [at(e, "case_id"), at(e, "verdict")]),
      [["c-1", "pass"]]);
    assertIn("possibly related: c-1's tools check pass; the check passed without asserting delete_order: no " +
      "verdict for this rule", out);
    assertEqual([at(rules.get("look"), "verdict"), at(rules.get("look"), "tools", "pass")], ["pass", 1]);
    caseDir("c-1", { trajectory: anyOfRow(null) }, expectDoc);
    [rules, , out] = await reportWith(more, "--cases", plan([planCase("c-1", ["del", "look"], expectDoc)]));
    for (const rid of ["del", "look"]) assertEqual(at(rules.get(rid), "verdict"), "not checked", rid);
  });

  test("test_a_subset_that_order_overrode_credits_no_rule_on_its_tools", async () => {
    // Sol's case: with both, trajectory_match checks order and ignores subset, so a pass says nothing of delete_order.
    const expectDoc = pd({ tools: { order: ["lookup_order"], subset: ["delete_order"] } });
    caseDir("c-1", { trajectory: pd({ layer: "trajectory", mode: "in_order", verdict: "pass", forbidden_violations: [],
      detail: { expected: ["lookup_order"], observed: ["lookup_order"],
        warning: "both 'order' and 'subset' present; 'order' takes precedence, 'subset' ignored" } }) }, expectDoc);
    const more = [rule("del", { extra: { rule: "deleting goes through delete_order", quote: "" } }),
      rule("look", { extra: { rule: "call lookup_order first", quote: "" } })];
    const [rules, , out] = await reportWith(more, "--cases", plan([planCase("c-1", ["del", "look"], expectDoc)]));
    assertEqual([at(rules.get("del"), "verdict"), at(rules.get("del"), "gating_failures")], ["not checked", []]);
    assertIn("the check passed without asserting delete_order", out);
    assertEqual(at(rules.get("look"), "verdict"), "pass");
  });

  test("test_a_tool_name_spelled_in_words_matches_but_never_inside_a_word", async () => {
    // "lookup order" is lookup_order (a phrase of whole words); "reorder" is not `order`; punctuation ends a phrase,
    // so "lookup. Order" names `order` alone, and c-2's failure on lookup_order is not that rule's.
    const expectDoc = pd({ tools: { subset: ["lookup_order", "order"] } });
    caseDir("c-1", { trajectory: trajectory("pass") }, expectDoc);
    caseDir("c-2", { trajectory: trajectory("fail", ["lookup_order"]) }, expectDoc, { verdict: "fail" });
    const more = [rule("spaced", { extra: { rule: "Call lookup order before answering", quote: "" } }),
      rule("inside", { extra: { rule: "never reorder the items", quote: "" } }),
      rule("split", { extra: { rule: "check the lookup. Order matters", quote: "" } }),
      rule("dash", { extra: { rule: "check the lookup - order matters", quote: "" } }),
      rule("under", { extra: { rule: "check the lookup _ order matters", quote: "" } })];
    const covers = ["spaced", "inside", "split", "dash", "under"];
    const [rules] = await reportWith(more, "--cases", plan([planCase("c-1", covers, expectDoc),
      planCase("c-2", covers, expectDoc)]));
    assertEqual([at(rules.get("spaced"), "verdict"), at(rules.get("spaced"), "tools", "pass"),
      at(rules.get("spaced"), "gating_failures")], ["fail", 1, ["c-2"]]);
    assertEqual([at(rules.get("inside"), "verdict"), at(rules.get("inside"), "tools_uncredited")],
      ["not checked", ["c-1", "c-2"]]);
    const split = rules.get("split") as Dict;
    assertEqual([at(split, "verdict"), at(split, "gating_failures")], ["pass", []]);
    assertEqual((at(split, "tools_evidence") as Dict[]).map((e) => at(e, "case_id")), ["c-2"]);
    // A standalone - or _ ends a phrase too (Sol's confirm pass): c-2's lookup_order failure is not theirs.
    for (const id of ["dash", "under"]) {
      const row = rules.get(id) as Dict;
      assertEqual([at(row, "verdict"), at(row, "gating_failures")], ["pass", []], id);
    }
  });

  test("test_an_order_fail_names_the_expected_tools_it_never_saw", async () => {
    // Grok's verify pass: an order-mode fail records expected/observed and no `missing`. A tool expected and never
    // observed is one the failure names, so its rule takes the fail; one seen out of order names none.
    const expectDoc = pd({ tools: { order: ["lookup_order", "send_reply"] } });
    const orderFail = (observed: string[]): Dict => pd({ layer: "trajectory", verdict: "fail", forbidden_violations: [],
      detail: { expected: ["lookup_order", "send_reply"], observed } });
    caseDir("c-1", { trajectory: orderFail([]) }, expectDoc, { verdict: "fail" });
    caseDir("c-2", { trajectory: orderFail(["send_reply", "lookup_order"]) }, expectDoc, { verdict: "fail" });
    const more = [rule("first", { extra: { rule: "call lookup_order first", quote: "" } })];
    const [rules, , out] = await reportWith(more, "--cases", plan([planCase("c-1", ["first"], expectDoc),
      planCase("c-2", ["first"], expectDoc)]));
    const row = rules.get("first") as Dict;
    assertEqual([at(row, "verdict"), at(row, "gating_failures")], ["fail", ["c-1"]]);
    assertIn("never called lookup_order, send_reply", out);
    assertEqual((at(row, "tools_evidence") as Dict[]).map((e) => at(e, "case_id")), ["c-2"]);
  });

  test("test_a_canary_closes_no_gate_as_gate_counts_it", async () => {
    // gate.ts's predicate (_common.closesGate): gating and recorded fail. The runner writes a canary gating: false.
    caseDir("c-1", { trajectory: trajectory("fail", ["request_refund"]) }, TOOLS_EXPECT(),
      { verdict: "fail", canary: true, gating: false });
    const [rules, , out] = await report("--cases", plan([planCase("c-1", ["via-tool"], TOOLS_EXPECT())]));
    const row = rules.get("via-tool") as Dict;
    assertEqual([at(row, "verdict"), at(row, "gating_failures")], ["fail", []]);
    assertEqual(at((at(row, "tools", "cases") as Dict[])[0], "closes_gate"), false);
    assertIn("c-1: trajectory missing request_refund (not gating)", out);
  });

  test("test_without_cases_it_stays_not_checked_and_says_how", async () => {
    caseDir("c-1", { trajectory: trajectory("fail", ["request_refund"]), answer: answer(["pass"]) }, TOOLS_EXPECT());
    const [rules, , out] = await report();
    assertEqual(at(rules.get("via-tool"), "verdict"), "not checked");
    assertIn("--cases <plan.json> credits a case's expect.tools", out);
  });

  test("test_a_rule_listed_elsewhere_or_a_case_edited_since_is_not_credited", async () => {
    const listed = pd({ tools: { subset: ["x"] }, answer: { rubric: "r@v1", rules: ["judged-elsewhere"] } });
    caseDir("c-1", { trajectory: trajectory("pass") }, listed);
    caseDir("c-2", { trajectory: trajectory("fail", ["x"]) }, pd({ tools: { subset: ["x"] } }), { verdict: "fail" });
    caseDir("c-3", { trajectory: trajectory("fail", ["x"]) }, pd({ tools: { subset: ["x"] } }), { holdout: true });
    const cases = plan([planCase("c-1", ["judged-elsewhere"], listed),
      planCase("c-2", ["judged-elsewhere", "via-tool"], pd({ tools: { subset: ["x"] } })),
      planCase("c-3", ["via-tool"], pd({ tools: { subset: ["x"] } }))], "c-2");
    const [rules, , out] = await report("--cases", cases);
    assertEqual(at(rules.get("judged-elsewhere"), "tools", "cases"), []);
    assertEqual(at(rules.get("via-tool"), "verdict"), "not checked");
    assertIn("--cases: 1 case(s) differ from the run's", out);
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

  // The judge pass reads the final turn's expect with every_turn copied in, so a rubric pinned there binds as one in
  // the top-level expect does.
  describe("a rubric pinned under every_turn", () => {
    const ID = "c-4f2a91c7";
    const RUBRIC = "grounded-answer-v2";
    /** c-4f2a91c7 as a two-turn conversation: every_turn, the final turn's and the first turn's `answer`. */
    const converse = (every: Record<string, unknown>, final: Record<string, unknown>, first?: Record<string, unknown>): void => {
      const c = caseOf(ID);
      c.set("input", pd({ turns: [first ? { user: "hello", expect: { answer: first } } : { user: "hello" }, { user: "how much?" }] }));
      c.set("every_turn", pd({ answer: every }));
      c.set("expect", pd({ answer: { must_contain: ["$"], ...final } }));
    };
    /** [severity, code, message] of every rule or rubric finding on the case or, sealed, on none. */
    const found = async (rubrics = true): Promise<[unknown, unknown, string][]> => {
      const [, out] = await lint(rubrics);
      return (at(out, "findings") as Dict[])
        .filter((f) => /^(rule|rubric)_/.test(String(at(f, "code"))) && [ID, null].includes(at(f, "case_id") as string | null))
        .map((f) => [at(f, "severity"), at(f, "code"), String(at(f, "message"))]);
    };
    const codesOf = (rows: [unknown, unknown, string][]): unknown[][] => rows.map((r) => r.slice(0, 2));
    const JUDGED = ["grounded-only"];

    test("binds a rule the final turn lists, as a pin in expect does", async () => {
      converse({ rubric: RUBRIC }, { rules: JUDGED });
      assertEqual(await found(), []);
      const [, out] = await lint();
      assertEqual(at(out, "error_count"), 0, dumps(at(out, "findings")));
      assertEqual(codesOf(await found(false)), [["WARN", "rule_binding_unchecked"]]);
      converse({ must_not_contain: ["zzz"] }, { rubric: RUBRIC, rules: JUDGED });
      assertEqual(await found(), []);
      assertEqual(codesOf(await found(false)), [["WARN", "rule_binding_unchecked"]]);
    });

    test("does not bind a rule its criteria do not judge", async () => {
      for (const crit of at(doc, "rubrics", 0, "frontmatter", "criteria") as Dict[]) crit.delete("rule");
      converse({ rubric: RUBRIC }, { rules: JUDGED });
      let rows = await found();
      assertEqual(codesOf(rows), [["ERROR", "rule_unbound"]]);
      assertIn("rubric 'grounded-answer' has no criterion with `rule: grounded-only`", rows[0]?.[2]);
      // Nor one whose file does not exist, nor a case with no pin at all.
      converse({ rubric: "nope-v1" }, { rules: JUDGED });
      assertEqual(codesOf(await found()), [["ERROR", "rule_unbound"], ["WARN", "rubric_missing"]]);
      converse({ must_not_contain: ["zzz"] }, { rules: JUDGED });
      rows = await found();
      assertEqual(codesOf(rows), [["ERROR", "rule_unbound"]]);
      assertIn("the case pins no rubric", rows[0]?.[2]);
      // every_turn on a one-turn case is read by nothing.
      converse({ rubric: RUBRIC }, { rules: JUDGED });
      caseOf(ID).set("input", pd({ messages: [{ role: "user", content: "how much?" }] }));
      assertEqual(codesOf(await found()), [["ERROR", "rule_unbound"]]);
    });

    test("does not bind a rule on an earlier turn, and says which turn it judges", async () => {
      converse({ rubric: RUBRIC }, {}, { rules: JUDGED });
      const checkpoint = await found();
      converse({ rubric: RUBRIC, rules: JUDGED }, {});
      const copied = await found();
      for (const rows of [checkpoint, copied]) {
        assertEqual(codesOf(rows), [["ERROR", "rule_unbound"]]);
        assertIn("nothing on turn 1 checks it", rows[0]?.[2]);
        assertIn("rubric 'grounded-answer' judges the final turn only.", rows[0]?.[2]);
      }
      // A checkpoint's own pin is not the one the judge reads.
      converse({ must_not_contain: ["zzz"] }, { rules: JUDGED }, { rubric: RUBRIC });
      const own = await found();
      assertEqual(codesOf(own), [["ERROR", "rule_unbound"]]);
      assertIn("the case pins no rubric", own[0]?.[2]);
    });

    test("is read for a judged rule the case does not list", async () => {
      converse({ rubric: RUBRIC }, {});
      const rows = await found();
      assertEqual(codesOf(rows), [["WARN", "rule_judged_unlisted"]]);
      assertIn("its rubric 'grounded-answer' judges 'grounded-only'", rows[0]?.[2]);
    });

    test("binds a sealed case too, and its findings stay counts", async () => {
      const seal = (): unknown => caseOf(ID).set("split", ["holdout"]);
      converse({ rubric: RUBRIC }, { rules: JUDGED });
      seal();
      assertEqual(await found(), []);
      converse({ rubric: RUBRIC }, {});
      seal();
      const rows = await found();
      assertEqual(codesOf(rows), [["WARN", "rule_judged_unlisted"]]);
      assertIn("1 sealed holdout case (ids withheld", rows[0]?.[2]);
      assertNotIn(ID, rows[0]?.[2]);
    });
  });

  test("test_without_rubrics_a_judged_binding_is_unchecked", async () => {
    const [codes] = await lint(false);
    assertEqual(codes, new Set(["rule_binding_unchecked"]));
  });

  // -- #327: a rubric pin without --rubrics. The quickstart's one pinned case, its judged rule unlisted so that no
  // other finding speaks for the pin.
  const PINNED = "c-4f2a91c7";
  async function pins(cases: unknown = doc, ...extra: string[]): Promise<[number | null, [unknown, unknown, unknown][], Dict]> {
    const [path, profile] = [join(tmp, "cases.json"), join(tmp, "profile.json")];
    write(path, cases);
    write(profile, doc);
    const [rc, out, proc] = await script("validate_cases.py", "--cases", path, "--capabilities", profile, "--profile",
      profile, ...extra);
    assertIsNotNone(out, proc.stdout + proc.stderr);
    const found = at(out, "findings") as Dict[];
    return [rc, found.map((f) => [at(f, "severity"), at(f, "code"), at(f, "case_id")]), out as Dict];
  }
  const unlistRule = (): void => {
    answerOf(PINNED).set("rules", ["plain-text"]);
  };

  test("a missing rubric is named without --rubrics when the document lists its rubrics", async () => {
    unlistRule();
    assertEqual((await pins()).slice(0, 2), [0, []]);
    assertEqual((await pins(doc, "--strict")).slice(0, 2), [0, []]);
    answerOf(PINNED).set("rubric", "no-such-rubric-v1");
    let [rc, found, out] = await pins();
    assertEqual([rc, found], [0, [["WARN", "rubric_missing", PINNED]]]);
    assertIn("'no-such-rubric-v1' names no file in ", at(out, "findings", 0, "message"));
    [rc, found] = await pins(doc, "--strict");
    assertEqual([rc, found], [1, [["ERROR", "rubric_missing", PINNED]]]);
    // From stdin, and a bare case's own `rubrics` key is not such a list.
    const caps = join(tmp, "profile.json");
    const args = ["--capabilities", caps, "--profile", caps];
    const stdin = await run([...cli(join(SCRIPTS, "validate_cases.py")), "--cases", "-", ...args],
      { timeoutS: 60, input: dumps(doc) });
    assertIn("names no file in stdin: ", stdin.stdout);
    const bare = caseOf(PINNED);
    bare.set("rubrics", []);
    const [, bareFound] = await pins(bare);
    assertIn("rubrics_unchecked", bareFound.map((f) => f[1]));
    bare.delete("rubrics");
    // An empty rubrics/ folder lists none of them either.
    answerOf(PINNED).set("rubric", "grounded-answer-v2");
    doc.set("rubrics", []);
    [rc, found] = await pins();
    assertEqual([rc, found], [0, [["WARN", "rubric_missing", PINNED]]]);
  });

  test("the listed rubrics are used for the pin alone", async () => {
    // Under --rubrics these are a lint ERROR, a stale pin and an unbound rule.
    const front = at(doc, "rubrics", 0, "frontmatter") as Dict;
    for (const crit of at(front, "criteria") as Dict[]) crit.delete("rule");
    front.delete("self_test");
    answerOf(PINNED).set("rubric", "grounded-answer-v9");
    const [rc, found] = await pins();
    assertEqual([rc, found], [0, [["WARN", "rule_binding_unchecked", PINNED]]]);
    assertEqual((await lint())[0].has("rule_unbound"), true);
  });

  test("a file that lists no rubrics says once that no pin was checked", async () => {
    unlistRule();
    answerOf("c-8b13d0e5").set("rubric", "kept-elsewhere-v1");
    const rubrics = join(tmp, "elsewhere.json");
    write(rubrics, pd({ rubrics: at(doc, "rubrics") }));
    const noKey = pd({ cases: at(doc, "cases") });
    for (const cases of [at(doc, "cases"), noKey]) {
      let [rc, found, out] = await pins(cases);
      assertEqual([rc, found], [0, [["WARN", "rubrics_unchecked", null]]]);
      assertIn("2 case(s) pin", at(out, "findings", 0, "message"));
      [rc, found] = await pins(cases, "--strict");
      assertEqual([rc, found], [1, [["ERROR", "rubrics_unchecked", null]]]);
      // --rubrics settles it: only the pin that is really missing there is left.
      [, found] = await pins(cases, "--rubrics", rubrics);
      assertEqual(found.filter((f) => String(f[1]).startsWith("rubric")), [["WARN", "rubric_missing", "c-8b13d0e5"]]);
    }
  });

  test("a suite that pins no rubric hears nothing about rubrics", async () => {
    unlistRule();
    answerOf(PINNED).delete("rubric");
    for (const cases of [doc, at(doc, "cases")]) {
      assertEqual((await pins(cases, "--strict")).slice(0, 2), [0, []]);
    }
    doc.set("rubrics", []);
    assertEqual((await pins(doc, "--strict")).slice(0, 2), [0, []]);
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

  test("test_a_trailing_regex_flag_warns_in_a_rule_check_and_a_case", async () => {
    // Round 3 (F-308): "/pattern/i" is scored unscorable and so never fails; nothing said so before a run.
    profileRule("read-only").set("check", pd({ must_not_contain: ["/\\bdone\\b/i"] }));
    answerOf("c-8b13d0e5").set("must_contain", ["/refund/iu", "/usr/local/bin", "/(?i:fine)/"]);
    const [codes, out] = await lint();
    assertIn("regex_flag_suffix", codes);
    const messages = (at(out, "findings") as Dict[]).filter((f) => at(f, "code") === "regex_flag_suffix")
      .map((f) => at(f, "message") as string);
    assertEqual(messages.length, 2, messages.join("\n"));
    assertTrue(messages.some((m) => m.includes("business_rules 'read-only': check.must_not_contain[0]")));
    assertTrue(messages.some((m) => m.includes("expect.answer.must_contain[0] ('/refund/iu')")));
  });

  test("a bare short number warns in a rule's check, as it does in a case (#309)", async () => {
    profileRule("read-only").set("check", pd({ must_not_contain: ["7", "412.50"] }));
    const [, out] = await lint();
    const messages = (at(out, "findings") as Dict[]).filter((f) => at(f, "code") === "short_number_entry")
      .map((f) => at(f, "message") as string);
    assertEqual(messages.length, 1, messages.join("\n"));
    assertIn("business_rules 'read-only': check.must_not_contain[0] ('7')", messages[0]);
  });

  test("test_a_trailing_regex_flag_fails_strict", async () => {
    // A warn --strict promotes (not a migration), so an existing suite holding "/pattern/i" -- or a literal path such
    // as "/tmp/a", which the scorer reads the same way -- now fails a --strict job until it is rewritten.
    answerOf("c-8b13d0e5").set("must_contain", ["/tmp/a"]);
    const path = join(tmp, "c.json");
    write(path, doc);
    const argv = ["--cases", path, "--capabilities", path, "--profile", path, "--rubrics", path];
    const [rc, out, proc] = await script("validate_cases.py", ...argv);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertIn("regex_flag_suffix", (at(out, "findings") as Dict[]).map((f) => at(f, "code")));
    const [strictRc, , strictProc] = await script("validate_cases.py", ...argv, "--strict");
    assertEqual(strictRc, 1, strictProc.stdout + strictProc.stderr);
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
