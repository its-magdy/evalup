// gate, convert_suite and make_plan's tests, ported from the Python suite (stage 6): the steps that used to be the
// model's. Both exist because of the same finding (2026-09 audit): a mechanical step left to prose. The CI gate was
// a bash snippet needing jq and yq, so at the shell a red suite and a green one were both rc 0 with nothing printed;
// and the YAML -> JSON conversion was the model re-typing the suite on every run.
//
// TestMakePlan's first two tests call scripts/make_plan.ts in-process; everything else starts the CLIs as
// subprocesses.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

import { type JsonValue, PyDict, dumps, get, items, keys, loads, tuple } from "../scripts/_pyjson.ts";
import { float } from "../scripts/_pynum.ts";
import { pyRepr, pyStr, readText, sortedStrs, split, splitlines } from "../scripts/_pystr.ts";
import { SCORING_VERSION } from "../scripts/_common.ts";
import { answerUnchecked, asData, runnerDiagnostic } from "../scripts/gate.ts";
import { sealedIdHash } from "../scripts/_unchanged.ts";
import { RECORDED_EXTRA, gitState } from "../scripts/make_plan.ts";
import { contentSha256Of, sha256Of } from "../scripts/run_cases.ts";
import {
  assertEqual,
  assertFalse,
  assertIn,
  assertIs,
  assertIsNone,
  assertNotIn,
  assertTrue,
  subTests,
} from "./support/assert.ts";
import { ROOT, bunArgv, cli, run } from "./support/proc.ts";
import { pd, update } from "./support/runner.ts";
import { SCRIPTS, at } from "./twins.ts";

const HAS_GIT = Bun.which("git") !== null;
const QUICKSTART = join(ROOT, "examples", "quickstart");

/** The Python file's `run(script, *argv)`: (returncode, stdout, stderr), with its 60 s timeout. */
async function runScript(script: string, ...argv: string[]): Promise<[number, string, string]> {
  const proc = await run([...cli(join(SCRIPTS, script)), ...argv], { timeoutS: 60 });
  return [proc.code, proc.stdout, proc.stderr];
}

/** TempDirTest: a temp directory per test. */
function tempDir(): { readonly tmp: string } {
  const fx = { tmp: "" };
  beforeEach(() => {
    fx.tmp = mkdtempSync(join(tmpdir(), "evalup-gate-"));
  });
  afterEach(() => rmSync(fx.tmp, { recursive: true, force: true }));
  return fx;
}

/** `out.splitlines()[0]`, which raises on empty output. */
function firstLine(out: string): string {
  const first = splitlines(out)[0];
  if (first === undefined) throw new Error("list index out of range");
  return first;
}

const errorOf = (out: string): JsonValue => at(loads(out), "error");
const reasonsOf = (doc: JsonValue): string[] => at(doc, "reasons") as string[];

/** The demo's run directory, made once for a describe (setUpClass); its tree is removed afterwards. */
function demoRun(): { readonly runDir: string } {
  const fx = { runDir: "" };
  beforeAll(async () => {
    const proc = await run([...bunArgv(join(QUICKSTART, "demo.ts")), "--keep"], { timeoutS: 120 });
    if (proc.code !== 0) throw new Error(proc.stdout + proc.stderr);
    const line = splitlines(proc.stdout).find((ln) => ln.startsWith("run directory:"));
    if (line === undefined) throw new Error(`no run directory in ${proc.stdout}`);
    fx.runDir = line.slice(line.indexOf(":") + 1).trim();
  }, 120_000);
  afterAll(() => {
    if (fx.runDir !== "") rmSync(dirname(dirname(dirname(fx.runDir))), { recursive: true, force: true });
  });
  return fx;
}

describe("TestGate", () => {
  const fx = tempDir();

  function writeRun(runId = "regression-20260901T120000Z", exitCode = 0, summary: Record<string, unknown> = {}): string {
    const base = pd({
      status: "ok", n: 6, attempted: 6, passes: 6, failures: 0, gating_failures: 0, unscored: 0, skipped: 0,
      infra_errors: 0, infra_rate: float(0), crash_rate: float(0), scorer_errors: 0,
      unscorable_layers: ["trajectory"], unjudged: "mode: smoke", canaries: { n: 2, passed: 2 }, holdout: null,
      missing_artifacts: [],
    });
    update(base, summary);
    const out = join(fx.tmp, "reports", runId);
    mkdirSync(out, { recursive: true }); // subtests rewrite one run
    writeFileSync(join(out, "results.json"), dumps(pd({
      run_id: runId, mode: split(runId, "-")[0], cases: [], summary: base, exit_code: exitCode,
    })));
    return out;
  }

  // writeRun() fabricates a results.json with no run directory around it, so these tests gate it with --no-verify;
  // TestGateVerifiesTheRunDirectory below covers the default.
  test("test_a_green_run_is_0_and_says_what_it_could_not_see", async () => {
    const [rc, out, err] = await runScript("gate.py", "--no-verify", writeRun());
    assertEqual(rc, 0, out + err);
    assertIn("PASS", out);
    assertIn("NOT scored this run: trajectory", out);
  });

  test("test_non_gating_failures_are_named_on_the_verdict_line", async () => {
    // F-024 (field test 2026-09-25): "PASS" over 2 of 4 failing, because none gated, was read as green. Still 0 --
    // nothing gating failed -- but the first line says what it did not count.
    let [rc, out] = await runScript("gate.py", "--no-verify", writeRun(undefined, 0,
      { n: 4, passes: 2, failures: 2, gating_failures: 0 }));
    assertEqual(rc, 0);
    // #313: and it does not lead with PASS, which a first session's reader stops at.
    assertEqual(split(firstLine(out), ": ", 1)[1],
      "NOT GATING YET: 2 of 4 scored case(s) failed, none of them a gating case, so the gate is open");
    assertNotIn("PASS", out);
    [rc, out] = await runScript("gate.py", "--no-verify", writeRun());
    assertEqual(split(firstLine(out), ": ", 1)[1], "PASS");
  });

  /** A run whose results.json has these case rows, and a verdict.json per case where `verdicts` gives one. */
  function rowsRun(rows: Record<string, unknown>[], summary: Record<string, unknown>, runId?: string,
    verdicts: Record<string, Record<string, unknown>> = {}): string {
    const path = writeRun(runId, 0, summary);
    const results = loads(readText(join(path, "results.json"))) as PyDict;
    results.set("cases", pd(rows) as JsonValue[]);
    writeFileSync(join(path, "results.json"), dumps(results));
    for (const [caseId, verdict] of Object.entries(verdicts)) {
      mkdirSync(join(path, "cases", caseId), { recursive: true });
      writeFileSync(join(path, "cases", caseId, "verdict.json"), dumps(pd(verdict)));
    }
    return path;
  }
  const failRow = (caseId: string, gating = false): Record<string, unknown> =>
    ({ case_id: caseId, verdict: "fail", gating, layers: { http: "pass", answer: "fail" } });

  test("failures that do not gate yet are named under the headline, and the decision is the same (#313)", async () => {
    const path = rowsRun([failRow("c-1"), failRow("c-2"), { case_id: "c-3", verdict: "pass", gating: false, layers: {} }],
      { n: 5, passes: 1, failures: 2, skipped: 2 });
    const [rc, out] = await runScript("gate.py", "--no-verify", path);
    assertEqual(rc, 0, out);
    const lines = out.split("\n");
    assertIn("NOT GATING YET: 2 of 3 scored case(s) failed", lines[0]);
    assertIn("(3 of 5 case(s) scored pass or fail; 2 skipped, never sent to the app)", lines[0]);
    assertEqual(lines[2], "  failed, not gating: c-1 (answer); c-2 (answer)");
    const [jrc, json] = await runScript("gate.py", "--json", "--no-verify", path);
    assertEqual(tuple(jrc, at(loads(json), "gate"), at(loads(json), "gating_failures")), tuple(0, "open", 0));
  });

  test("a gate closed by something else than a failing case still names the failures (#313)", async () => {
    const [rc, out] = await runScript("gate.py", "--no-verify", rowsRun([failRow("c-1")],
      { n: 3, passes: 1, failures: 1, infra_errors: 1, infra_rate: 0.3333 }));
    assertEqual(rc, 1, out);
    assertIn(": FAIL (1 failure(s) on non-gating cases, not counted)", firstLine(out));
    assertIn("  failed, not gating: c-1 (answer)\n", out);
  });

  test("a suite that does gate is not told it is not gating yet (#313)", async () => {
    const [rc, out] = await runScript("gate.py", "--no-verify", rowsRun(
      [failRow("c-1"), { case_id: "c-2", verdict: "pass", gating: true, layers: { answer: "pass" } }],
      { n: 2, passes: 1, failures: 1 }));
    assertEqual(rc, 0, out);
    assertIn(": OPEN: 1 of 2 scored case(s) failed, none of them a gating case, so the gate is open", firstLine(out));
    assertIn("  failed, not gating: c-1 (answer)\n", out);
  });

  test("a canary, a sealed case and an id that is no directory name are never listed as failing (#313)", async () => {
    const path = rowsRun([failRow("c-1"), failRow("c-canary"), failRow("c-sealed"), failRow("../x")],
      { n: 4, passes: 2, failures: 2 }, undefined, { "c-canary": { canary: true }, "c-sealed": { holdout: true } });
    let [, out] = await runScript("gate.py", "--no-verify", path);
    assertIn("  failed, not gating: c-1 (answer)\n", out);
    // A run holding sealed cases names no case, whatever its rows say, and keeps #145's headline.
    for (const [runId, extra] of [["holdout-20260901T120000Z", {}],
      ["regression-20260902T120000Z", { holdout: { n: 1, passes: 0, failures: 1, gating_failures: 0 } }]] as const) {
      [, out] = await runScript("gate.py", "--no-verify",
        rowsRun([failRow("c-1")], { n: 2, passes: 1, failures: 1, ...extra }, runId));
      assertNotIn("c-1", out);
      assertIn("PASS (1 failure(s) on non-gating cases, not counted) -- a holdout look", out);
    }
  });

  test("a long list of failures is cut and says so (#313)", async () => {
    const rows = Array.from({ length: 23 }, (_, i) => failRow(`c-${i}`));
    const [, out] = await runScript("gate.py", "--no-verify", rowsRun(rows, { n: 23, passes: 0, failures: 23 }));
    assertIn("c-19 (answer); and 3 more\n", out);
    assertNotIn("c-20 ", out);
  });

  test("the verdict line says how many cases were scored when some were not (#297)", async () => {
    const line = async (summary: Record<string, unknown>, runId?: string): Promise<[number, string]> => {
      const [rc, out] = await runScript("gate.py", "--no-verify", writeRun(runId, 0, summary));
      return [rc, split(firstLine(out), ": ", 1)[1] as string];
    };
    // The issue's run: 1 pass, 19 unscored. No floor by default, so it still opens; the line says what it rests on.
    assertEqual(await line({ n: 20, passes: 1, unscored: 19 }), [0, "PASS (1 of 20 case(s) scored pass or fail)"]);
    assertEqual(await line({ n: 12, passes: 5, unscored: 1, skipped: 5, infra_errors: 1 }),
      [0, "PASS (5 of 12 case(s) scored pass or fail; 5 skipped, never sent to the app)"]);
    assertEqual(await line({ n: 20, passes: 0, failures: 1, gating_failures: 1, unscored: 19 }),
      [1, "FAIL (1 of 20 case(s) scored pass or fail)"]);
    assertEqual(await line({ n: 6, passes: 6 }), [0, "PASS"]);
    assertEqual(await line({ n: 3, passes: 1, unscored: 2, holdout: { n: 3, passes: 1, failures: 0, gating_failures: 0 } },
      "holdout-20260901T120000Z"), [0, "PASS (1 of 3 case(s) scored pass or fail) -- a holdout look: this gate does not " +
      "decide it; `evalup stats` (the keep rule) does"]);
  });

  test("--min-scored-share is over the gating cases, and only when asked (#297)", async () => {
    const row = (caseId: string, verdict: string, gating = true): Record<string, unknown> =>
      ({ case_id: caseId, verdict, gating, layers: {} });
    const gate = async (path: string, ...extra: string[]): Promise<[number, JsonValue]> => {
      const [rc, out] = await runScript("gate.py", "--no-verify", "--json", path, ...extra);
      return [rc, loads(out)];
    };
    // Four gating cases: scored, unscored, skipped, infra. Two non-gating ones, both scored, do not raise the share.
    const path = rowsRun([row("a", "pass"), row("b", "unscored"), row("c", "skipped"), row("d", "infra_error"),
      row("e", "pass", false), row("f", "pass", false)],
    { n: 6, passes: 3, unscored: 1, skipped: 1, infra_errors: 1 });
    let [rc, doc] = await gate(path);
    assertEqual(tuple(rc, at(doc, "scored_share"), at(doc, "min_scored_share")), tuple(0, float(0.25), null));
    [rc, doc] = await gate(path, "--min-scored-share", "0.25");
    assertEqual(rc, 0, dumps(doc));
    [rc, doc] = await gate(path, "--min-scored-share", "0.5");
    assertEqual(rc, 1);
    assertEqual(reasonsOf(doc), ["scored share 25.0% (1/4 gating case(s) got a pass or fail) is below the " +
      "--min-scored-share floor 50.0%"]);
    const [, text] = await runScript("gate.py", "--no-verify", path, "--min-scored-share", "0.2");
    assertIn("  scored share 25.0% (1/4 gating case(s)), floor 20.0%\n", text);
    // The issue's run passes a 95% pass-rate floor, and no scored-share floor.
    const thin = writeRun(undefined, 0, { n: 20, passes: 1, unscored: 19 });
    assertEqual((await gate(thin, "--min-pass-rate", "0.95"))[0], 0);
    [rc, doc] = await gate(thin, "--min-scored-share", "0.5"); // no gating row: every case
    assertEqual(rc, 1);
    assertIn("scored share 5.0% (1/20 case(s) got", at(doc, "reasons", 0));
    // A sealed run has no row for a sealed case, so it is over every case too, whatever its rows say.
    [rc, doc] = await gate(rowsRun([row("a", "pass")], { n: 4, passes: 1, unscored: 3,
      holdout: { n: 3, passes: 0, failures: 0, gating_failures: 0 } }), "--min-scored-share", "0.5");
    assertEqual(tuple(rc, at(doc, "scored_share")), tuple(1, float(0.25)));
    for (const bad of ["1.5", "-0.1", "nan"]) {
      const [code, out] = await runScript("gate.py", "--no-verify", thin, `--min-scored-share=${bad}`);
      assertEqual(code, 2, out);
      assertIn("--min-scored-share must be between 0 and 1", errorOf(out));
    }
  });

  test("test_a_red_run_is_1", async () => {
    // The whole point: run_cases exits 0 on this, by design.
    const [rc, out] = await runScript("gate.py", "--no-verify", writeRun(undefined, 0,
      { passes: 0, failures: 6, gating_failures: 6 }));
    assertEqual(rc, 1);
    assertIn("6 gating failure(s)", out);
  });

  test("test_every_closing_reason_is_listed_not_the_first", async () => {
    const [rc, out] = await runScript("gate.py", "--json", "--no-verify", writeRun(undefined, 7, {
      status: "incomplete", gating_failures: 1, infra_rate: 0.5, missing_artifacts: ["verdicts.jsonl"],
      holdout: { n: 2, passes: 1, gating_failures: 1 },
    }));
    assertEqual(rc, 1);
    const payload = loads(out);
    assertEqual(at(payload, "gate"), "closed");
    assertEqual(reasonsOf(payload).length, 5);
    assertEqual(at(payload, "gating_failures"), 1);
  });

  test("test_a_sealed_gating_failure_is_counted_once", async () => {
    // SS10: holdout cases are inside summary.gating_failures, and summary.holdout is their aggregate. The gate added
    // the two, so one sealed failure read "1 fail (2 gating)" with two reasons.
    const [rc, out] = await runScript("gate.py", "--no-verify", writeRun(undefined, 0, {
      passes: 1, failures: 1, gating_failures: 1, holdout: { n: 2, passes: 1, failures: 1, gating_failures: 1 },
    }));
    assertEqual(rc, 1);
    assertIn("1 fail (1 gating)", out);
    assertIn("1 gating failure(s) (1 of them in the sealed holdout", out);
    assertEqual(out.split("gating failure(s)").length - 1, 1);
  });

  test("test_a_holdout_count_above_its_total_closes", async () => {
    const [rc, out] = await runScript("gate.py", "--json", "--no-verify", writeRun(undefined, 0, {
      passes: 1, failures: 0, gating_failures: 0, holdout: { n: 1, passes: 0, failures: 1, gating_failures: 1 },
    }));
    assertEqual(rc, 1);
    assertIn("exceeds summary.gating_failures", reasonsOf(loads(out)).join(" "));
  });

  test("test_a_holdout_look_says_the_gate_does_not_decide_it", async () => {
    // #145: "PASS" with "3 fail (0 gating)" beside stats' keep: false. Exit code and verdict unchanged; the first
    // line says whose call the look is.
    let [rc, out] = await runScript("gate.py", "--no-verify", writeRun("holdout-20260901T120000Z", 0, {
      n: 3, passes: 0, failures: 3, gating_failures: 0, canaries: null,
      holdout: { n: 3, passes: 0, failures: 3, gating_failures: 0 },
    }));
    assertEqual(rc, 0, out);
    const first = firstLine(out);
    assertTrue(first.startsWith("holdout-20260901T120000Z: PASS (3 failure(s)"), first);
    assertIn("this gate does not decide it", first);
    assertIn("evalup stats", first);
    [rc, out] = await runScript("gate.py", "--json", "--no-verify", writeRun("holdout-20260901T120000Z", 0, {
      canaries: null, holdout: { n: 6, passes: 6, failures: 0, gating_failures: 0 },
    }));
    assertEqual(tuple(rc, at(loads(out), "gate")), tuple(0, "open"));
    // Not on a closed gate, and never on a run outside the seal.
    [rc, out] = await runScript("gate.py", "--no-verify", writeRun(undefined, 0, {
      passes: 1, failures: 1, gating_failures: 1, holdout: { n: 2, passes: 1, failures: 1, gating_failures: 1 },
    }));
    assertEqual(rc, 1);
    assertNotIn("does not decide it", out);
    [rc, out] = await runScript("gate.py", "--no-verify", writeRun());
    assertNotIn("holdout look", out);
  });

  test("test_zero_failures_from_an_aborted_run_is_not_a_pass", async () => {
    const [rc] = await runScript("gate.py", "--no-verify", writeRun(undefined, 5, { status: "aborted_infra" }));
    assertEqual(rc, 1);
  });

  test("test_unverified_counts_make_no_claim_about_a_canary", async () => {
    // A canary short of a pass does not close the gate: with no verdict it is provider noise or a disabled layer,
    // not drift. But "NOT VERIFIED" is a claim that it did not FAIL, and that rests on --verify having refused `ok`
    // beside a failed canary -- so under --no-verify, and on an aborted run, the counts stand alone. (The verified
    // half is run_cases' TestCanariesAndRepeats: it needs a real run.)
    let [rc, out] = await runScript("gate.py", "--no-verify", writeRun(undefined, 0, { canaries: { n: 2, passed: 1 } }));
    assertEqual(rc, 0, out);
    assertIn("canaries 1/2 pass", out);
    assertNotIn("NOT VERIFIED", out);
    [rc, out] = await runScript("gate.py", "--no-verify", writeRun(undefined, 4, {
      status: "aborted_canary", canaries: { n: 1, passed: 0 },
    }));
    assertEqual(rc, 1);
    assertIn("canaries 0/1 pass", out);
    assertNotIn("NOT VERIFIED", out);
  });

  test("test_require_canaries_is_the_strict_form", async () => {
    // No verified canary, no pass -- opt-in, because a suite may legitimately have none and a holdout run never does.
    const cases: [string, unknown, number][] = [
      ["all passed", { n: 2, passed: 2 }, 0],
      ["one without a verdict", { n: 2, passed: 1 }, 1],
      ["none in the run", { n: 0, passed: 0 }, 1],
      ["no block at all", null, 1],
      ["a count that is not one", { n: "2", passed: "2" }, 1],
      ["a flag that is not one", { n: true, passed: true }, 1],
      ["negative counts", { n: -1, passed: -1 }, 1],
      ["more passed than ran", { n: 1, passed: 2 }, 1],
    ];
    await subTests(([label]) => `[${label}]`, cases, async ([, canaries, want]) => {
      const path = writeRun(undefined, 0, { canaries });
      let [rc, out, err] = await runScript("gate.py", "--no-verify", path);
      assertEqual(rc, 0, out);
      assertNotIn("Traceback", err);
      [rc, out, err] = await runScript("gate.py", "--no-verify", "--require-canaries", path);
      assertEqual(rc, want, out);
      assertNotIn("Traceback", err);
      if (want) assertIn("gate closed: harness not verified", out);
    });
    // --json says whether the strict form was applied: an open gate reads differently with and without it.
    const [, out] = await runScript("gate.py", "--no-verify", "--json", "--require-canaries", writeRun());
    assertIs(at(loads(out), "require_canaries"), true);
  });

  test("test_the_infra_threshold_is_a_flag", async () => {
    const path = writeRun(undefined, 0, { infra_rate: 0.2 });
    assertEqual((await runScript("gate.py", "--no-verify", path))[0], 1);
    assertEqual((await runScript("gate.py", "--no-verify", path, "--max-infra-rate", "0.25"))[0], 0);
  });

  test("test_latest_is_by_the_run_ids_timestamp_never_mtime", async () => {
    writeRun("regression-20260902T120000Z", 0, { gating_failures: 3 });
    const older = writeRun("regression-20260901T120000Z");
    writeRun("smoke-20260903T120000Z");
    // Touch the OLDER run last: an mtime pick would choose it and pass.
    const now = new Date();
    utimesSync(join(older, "results.json"), now, now);
    const reports = join(fx.tmp, "reports");
    let [rc, out] = await runScript("gate.py", "--no-verify", reports, "--latest", "--mode", "regression");
    assertEqual(rc, 1);
    assertIn("regression-20260902T120000Z", out);
    [rc, out] = await runScript("gate.py", "--no-verify", reports, "--latest");
    assertIn("smoke-20260903T120000Z", out);
  });

  test("test_mode_with_a_run_directory_checks_the_runs_mode", async () => {
    // F-133: a matching --mode is a check that passes, not a refusal.
    const path = writeRun();
    let [rc, out, err] = await runScript("gate.py", "--no-verify", path, "--mode", "regression");
    assertEqual(rc, 0, out + err);
    [rc, out] = await runScript("gate.py", "--no-verify", path, "--mode", "smoke");
    assertEqual(rc, 2);
    assertIn("'regression' run", errorOf(out));
  });

  test("test_bad_input_is_the_shared_error_contract", async () => {
    const argvs = [[fx.tmp], [fx.tmp, "--latest"], [writeRun(), "--mode", "smoke"],
      [writeRun("smoke-20260901T120000Z"), "--max-infra-rate", "7"]];
    await subTests((argv) => `argv=${pyRepr(argv.slice(1))}`, argvs, async (argv) => {
      const [rc, out, err] = await runScript("gate.py", ...argv);
      assertEqual(rc, 2, out + err);
      assertIn("error", loads(out));
      assertNotIn("Traceback", err);
    });
  });

  test("test_nothing_measured_is_not_a_pass", async () => {
    // 2026-09-21 audit: a suite of multi-turn cases is skipped whole, by design, and gated green forever.
    // skipped/unscored are never a failure -- which is why only they cannot be a pass either.
    const cases: [string, Record<string, unknown>][] = [
      ["all skipped", { passes: 0, skipped: 6 }],
      ["all unscored", { passes: 0, unscored: 6 }],
      ["no cases", { n: 0, passes: 0 }],
    ];
    await subTests(([label]) => `[${label}]`, cases, async ([, summary]) => {
      const [rc, out] = await runScript("gate.py", "--no-verify", writeRun(undefined, 0, summary));
      assertEqual(rc, 1, out);
      assertIn("nothing was measured", out);
    });
  });

  test("test_a_count_that_is_not_an_int_closes_the_gate", async () => {
    // `"gating_failures": "10"` used to read as 0: ten failures, PASS.
    await subTests((v) => `value=${pyRepr(v)}`, ["10", float(10), null, true, -1] as unknown[], async (value) => {
      const [rc, out] = await runScript("gate.py", "--no-verify", writeRun(undefined, 0,
        { passes: 0, failures: 10, gating_failures: value }));
      assertEqual(rc, 1, out);
      assertIn("summary.gating_failures", out);
    });
  });

  test("test_a_two_key_results_json_is_not_a_pass", async () => {
    const outDir = join(fx.tmp, "reports", "regression-20260901T120000Z");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "results.json"), dumps(pd({ run_id: basename(outDir), summary: { status: "ok" } })));
    assertEqual((await runScript("gate.py", "--no-verify", outDir))[0], 1);
  });

  test("test_a_closed_gate_names_the_failing_cases", async () => {
    const path = writeRun(undefined, 0, { passes: 5, failures: 1, gating_failures: 1 });
    const results = loads(readText(join(path, "results.json"))) as PyDict;
    results.set("cases", pd([
      { case_id: "c-aaaaaaaa", verdict: "pass", gating: true, layers: { answer: "pass" } },
      { case_id: "c-bbbbbbbb", verdict: "fail", gating: true, layers: { routing: "pass", answer: "fail" } },
      { case_id: "c-cccccccc", verdict: "fail", gating: false, layers: { answer: "fail" } },
    ]) as JsonValue[]);
    writeFileSync(join(path, "results.json"), dumps(results));
    const [rc, out] = await runScript("gate.py", "--no-verify", path);
    assertEqual(rc, 1);
    assertIn("c-bbbbbbbb (answer)", out);
    assertNotIn("c-cccccccc", out);
  });

  test("test_no_verify_says_so", async () => {
    const [, out] = await runScript("gate.py", "--no-verify", writeRun());
    assertIn("artifacts NOT verified", out);
  });

  // Round 3 (F-306): an app's own exception under exec is infra, and the gate printed only the rate. It now shows
  // each infra case's recorded error, as data -- display only: the verdict, the rate and --json's keys stay.
  // pii: the manifest's data_may_contain_pii (runner contract SS10); "none" writes no manifest at all.
  function infraRun(responses: [string, unknown][], mode = "regression", pii: boolean | null | "none" = false,
    runId = `${mode}-20260901T120000Z`): string {
    const path = writeRun(runId, 0,
      { n: 6, passes: 6 - responses.length, infra_errors: responses.length, infra_rate: float(responses.length / 6) });
    const results = loads(readText(join(path, "results.json"))) as PyDict;
    results.set("cases", pd(responses.map(([caseId]) =>
      ({ case_id: caseId, verdict: "infra_incomplete", gating: false, layers: {}, failed_turn: null }))) as JsonValue[]);
    writeFileSync(join(path, "results.json"), dumps(results));
    for (const [caseId, response] of responses) {
      mkdirSync(join(path, "cases", caseId), { recursive: true });
      if (response !== undefined) writeFileSync(join(path, "cases", caseId, "response.json"), dumps(pd(response)));
    }
    rmSync(join(path, "manifest.yaml"), { force: true });
    if (pii !== "none") {
      writeFileSync(join(path, "manifest.yaml"), dumps(pd({ schema_version: 1, run_id: runId, data_may_contain_pii: pii })));
    }
    return path;
  }

  test("test_an_infra_case_shows_its_recorded_error_as_data", async () => {
    const long = "GraphRecursionError: Recursion limit of 40 reached\nwithout \u001b[31mhitting\u202e a stop " +
      "condition. " + "x".repeat(300);
    const path = infraRun([
      ["c-11111111", { status: 200, body: { error: long }, error: null }],
      ["c-22222222", { status: 503, body: { error: { message: "upstream down" } }, error: "HTTP 503" }],
      ["c-33333333", { status: null, body: null, error: "connection: RuntimeError: app blew up" }],
      ["c-44444444", { status: 200, body: { text: null }, error: null }],
    ]);
    const [rc, out] = await runScript("gate.py", "--no-verify", path);
    assertEqual(rc, 1);
    const lines = splitlines(out).filter((ln) => ln.startsWith("  infra: "));
    assertEqual(lines.length, 4, out);
    const first = lines[0] as string;
    assertTrue(first.startsWith("  infra: c-11111111 \u2014 app error: GraphRecursionError: Recursion limit of 40 " +
      "reached without [31mhitting a stop condition."), first);
    assertTrue(first.endsWith("\u2026"));
    assertEqual([...("c-11111111 \u2014 ")].length + 160, [...first.slice("  infra: ".length)].length);
    for (const ln of lines) for (const c of ln) assertTrue(c >= " " && c !== "\u007f" && c !== "\u202e", pyRepr(ln));
    assertEqual(lines[1], "  infra: c-22222222 \u2014 error: HTTP 503; app error: upstream down");
    assertEqual(lines[2], "  infra: c-33333333 \u2014 error: connection: RuntimeError: app blew up");
    assertEqual(lines[3], "  infra: and 1 more case(s)");
    // --json keeps its keys.
    const [, json] = await runScript("gate.py", "--no-verify", "--json", path);
    assertFalse(json.includes("GraphRecursionError"));
  });

  test("test_an_infra_case_with_no_error_text_says_so", async () => {
    const path = infraRun([["c-55555555", { status: 200, body: { text: null }, error: null }], ["c-66666666", undefined]]);
    const [, out] = await runScript("gate.py", "--no-verify", path);
    assertIn("  infra: c-55555555 \u2014 no error text in response.json", out);
    assertIn("  infra: c-66666666 \u2014 no readable response.json", out);
  });

  test("test_a_sealed_runs_infra_cases_stay_closed", async () => {
    const path = infraRun([["c-77777777", { status: 200, body: { error: "secret-ish" }, error: null }]], "holdout");
    const [, out] = await runScript("gate.py", "--no-verify", path);
    assertNotIn("infra: ", out);
    assertNotIn("secret-ish", out);
  });

  test("test_a_pii_runs_infra_error_text_stays_out_of_the_log", async () => {
    // The manifest's data_may_contain_pii is the one switch: text only on an explicit false, so a CI log gets no case
    // text from a PII run, an old run that does not record it, or a run with no readable manifest -- only what the
    // runner itself recorded (the status, the exit code, a crash), and once, unless declared true, how to see more.
    const response = { status: 502, body: { error: "jane@example.com not found" }, error: "HTTP 502" };
    const crash = { status: null, body: null, crashed: true,
      error: "the command exited 3: stderr: ValueError: jane@example.com\n" };
    const timeout = { status: null, body: null, error: "timed out after 30s: jane@example.com", crashed: false };
    for (const pii of [true, null, "none", "old"] as const) {
      const path = infraRun([["c-88888888", response], ["c-88888889", crash], ["c-8888888a", timeout]],
        "regression", pii === "old" ? false : pii);
      if (pii === "old") {
        // An old run's manifest: no key at all.
        writeFileSync(join(path, "manifest.yaml"), dumps(pd({ schema_version: 1, run_id: "x" })));
      }
      const [, out] = await runScript("gate.py", "--no-verify", path);
      const withheld = "; app error text withheld (data.may_contain_pii is not false)";
      assertIn(`  infra: c-88888888 \u2014 HTTP 502${withheld}`, out);
      assertIn(`  infra: c-88888889 \u2014 the command exited 3, crashed${withheld}`, out);
      assertIn(`  infra: c-8888888a \u2014 timed out after 30s${withheld}`, out);
      assertNotIn("jane@example.com", out);
      assertNotIn("ValueError", out);
      const hints = splitlines(out).filter((ln) => ln.includes("set data.may_contain_pii: false in adapter.yaml"));
      assertEqual(hints, pii === true ? [] : ["  infra: set data.may_contain_pii: false in adapter.yaml to see the " +
        "app's error text"], out);
    }
  });

  test("test_a_withheld_infra_case_with_only_app_text_shows_the_runner_facts_alone", async () => {
    // An error the runner cannot split from app text (a connection error quoting the app) is never echoed: the status
    // field and the crash flag are all that is shown.
    const path = infraRun([["c-12121212", { status: null, body: null, error: "connection: KeyError: 'jane'",
      crashed: true }], ["c-13131313", { status: 200, body: { error: "jane" }, error: null }],
      ["c-14141414", undefined]], "regression", null);
    const [, out] = await runScript("gate.py", "--no-verify", path);
    assertIn("  infra: c-12121212 \u2014 crashed; app error text withheld", out);
    assertIn("  infra: c-13131313 \u2014 HTTP 200; app error text withheld", out);
    assertIn("  infra: c-14141414 \u2014 no readable response.json; app error text withheld", out);
    assertNotIn("jane", out);
    assertNotIn("KeyError", out);
  });

  test("a withheld infra case keeps evalup's own failed read, and none of the app's text", () => {
    // F-314 (round 3): with the app's text withheld, "the command exited 120, crashed" alone would blame the app.
    const note = "; evalup failed to read its stdout ([Errno 5] Input/output error), so this may not be its own failure";
    const of = (error: string): string => runnerDiagnostic(pd({ status: null, body: null, error, crashed: false }) as PyDict);
    assertEqual(of(`the command exited 120${note}; stderr: jane`), `the command exited 120${note}`);
    assertEqual(of(`timed out after 30s; killed its process group${note}; stderr: jane`),
      `timed out after 30s; killed its process group${note}`);
    assertEqual(of("timed out after 30s; killed its process group; stderr: jane"), "timed out after 30s");
    assertEqual(of(`the command exited 1; stderr: jane${note}`), "the command exited 1");
    // An app's own text that imitates the sentence and holds parentheses is not taken for it.
    assertEqual(of("the command exited 1; evalup failed to read its stdout (x) jane (y), so this may not be its own failure"),
      "the command exited 1");
    // The gate prints the sentence whole, `crashed` included, inside its 160 characters.
    assertTrue([...`the command exited 120${note}, crashed`].length < 160);
  });

  test("test_a_run_outside_reports_shows_text_only_on_its_own_explicit_false", async () => {
    // A custom --out, an archived copy or a symlink: the flag travels with the run, not with a sibling .gitignore.
    const response = { status: 200, body: { error: "app blew up" }, error: null };
    for (const [pii, shown] of [[false, true], [true, false]] as const) {
      const src = infraRun([["c-99999999", response]], "regression", pii);
      const elsewhere = join(fx.tmp, `archive-${String(pii)}`, "my-run");
      mkdirSync(dirname(elsewhere), { recursive: true });
      cpSync(src, elsewhere, { recursive: true });
      const link = join(fx.tmp, `link-${String(pii)}`);
      symlinkSync(elsewhere, link);
      for (const path of [elsewhere, link]) {
        const [, out] = await runScript("gate.py", "--no-verify", path);
        if (shown) assertIn("  infra: c-99999999 \u2014 app error: app blew up", out);
        else assertNotIn("app blew up", out);
      }
    }
  });

  test("test_printed_app_text_cannot_issue_a_ci_workflow_command", async () => {
    // GitHub Actions parses `::command::` at a line's start and the legacy `##[command]` anywhere in a line.
    assertEqual(asData("##[error]x"), "# #[error]x");
    assertEqual(asData("::warning::x"), ": :warning: :x");
    assertEqual(asData("a ::add-mask::secret :::"), "a : :add-mask: :secret : : :");
    const path = infraRun([["c-12121212", { status: 200, body: { error: "\n::add-mask::x ##[error]boom" }, error: null }]]);
    const [, out] = await runScript("gate.py", "--no-verify", path);
    assertIn("  infra: c-12121212 \u2014 app error: : :add-mask: :x # #[error]boom", out);
    for (const ln of splitlines(out)) {
      assertNotIn("##[", ln);
      assertFalse(ln.trimStart().startsWith("::"), ln);
      assertNotIn("::", ln);
    }
  });
});

// F-316 (round 3): "7 pass, 0 unscored" read as the quality of the answers when most passes rested on a tool check.
// One line, display only, printed only above 0. Case directories are written in the shape of the runner's
// verdict.json; exec.test.ts has the end-to-end twin.
describe("TestAnswerUnchecked", () => {
  const fx = tempDir();
  const RUN_ID = "regression-20260901T120000Z";
  const GAP = "the run ended on an approval interrupt with no text; no answer to score";
  const PASSED = { layer: "answer", verdict: "pass", checks: [{ check: "must_contain", status: "pass" }] };
  const RUBRIC = { layer: "answer", verdict: "unscored", checks: [], unscorable: 0 };
  const INTERRUPT = { layer: "answer", verdict: "unscored", reason: GAP };
  const OFF = { layer: "answer", verdict: "unscorable", blocked_by: "--layer routing" };
  const NONE = { layer: "answer", verdict: "n/a" };
  const UNSCORED = "with an answer or rubric expectation left unscored";
  const OTHER = "checked only another way (tools, route, result or HTTP status)";

  type Answer = Record<string, unknown>;
  interface Case {
    id: string;
    answers: Answer[]; // one per repeat
    verdict?: string;
    canary?: boolean;
    gating?: boolean;
    layers?: Record<string, unknown>; // instead of `answers`: one repeat's layers, as written
  }

  /** A finished run holding `cases`, k = the most repeats any has. `noDir`: these have no case directory. */
  function writeRun(cases: Case[], opts: { mode?: string; noDir?: string[]; canaries?: number } = {}): string {
    const runId = RUN_ID.replace("regression", opts.mode ?? "regression");
    const out = join(fx.tmp, "reports", runId);
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    const layersOf = (c: Case, a: Answer | undefined): Record<string, unknown> =>
      c.layers ?? { http: { layer: "http", verdict: "pass" }, trajectory: { layer: "trajectory", verdict: "pass" }, answer: a };
    const flat = (layers: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(Object.entries(layers).map(([k, v]) => [k, (v as { verdict: string }).verdict]));
    const k = Math.max(...cases.map((c) => c.answers.length));
    for (const c of cases) {
      if (opts.noDir?.includes(c.id)) continue;
      mkdirSync(join(out, "cases", c.id), { recursive: true });
      const verdict = c.verdict ?? "pass";
      writeFileSync(join(out, "cases", c.id, "verdict.json"), dumps(pd({
        case_id: c.id, canary: c.canary === true, gating: c.canary !== true && c.gating !== false, verdict,
        layers: layersOf(c, c.answers[0]),
        repeats: k > 1 ? c.answers.map((a, i) => ({ n: i + 1, verdict, layers: layersOf(c, a) })) : null,
      })));
    }
    const graded = cases.filter((c) => c.canary !== true);
    const count = (v: string): number => graded.filter((c) => (c.verdict ?? "pass") === v).length;
    const canaries = opts.canaries ?? cases.length - graded.length;
    writeFileSync(join(out, "results.json"), dumps(pd({
      run_id: runId, mode: opts.mode ?? "regression", exit_code: 0,
      cases: cases.map((c) => ({ case_id: c.id, verdict: c.verdict ?? "pass",
        gating: c.canary !== true && c.gating !== false, layers: flat(layersOf(c, c.answers[0])) })),
      summary: { status: "ok", n: graded.length, passes: count("pass"), failures: count("fail"), gating_failures: 0,
        unscored: count("unscored"), infra_rate: float(0), canaries: { n: canaries, passed: canaries } },
    })));
    return out;
  }

  const lineOf = (path: string): string | null =>
    answerUnchecked(path, loads(readText(join(path, "results.json"))) as PyDict);

  test("nothing is printed when every pass had an answer check scored", async () => {
    const path = writeRun([{ id: "c-1", answers: [PASSED] }, { id: "c-2", answers: [RUBRIC], verdict: "unscored" }]);
    assertIsNone(lineOf(path));
    const [, out] = await runScript("gate.py", "--no-verify", path);
    assertNotIn("answer check", out);
    assertIsNone(lineOf(writeRun([{ id: "c-1", answers: [PASSED, PASSED, PASSED] }])));
  });

  test("one line, in text only: the exit code, the counts and --json stay", async () => {
    const path = writeRun([{ id: "c-1", answers: [PASSED] }, { id: "c-2", answers: [RUBRIC] },
      { id: "c-3", answers: [INTERRUPT] }, { id: "c-4", answers: [OFF] }, { id: "c-5", answers: [NONE] }]);
    const [rc, out] = await runScript("gate.py", "--no-verify", path);
    assertEqual(rc, 0, out);
    assertEqual(splitlines(out).slice(0, 3), [
      `${RUN_ID}: PASS`,
      "  5 cases: 5 pass, 0 fail (0 gating), 0 unscored, 0 skipped",
      "  4 of 5 passing case(s) had no answer check scored (canaries not counted): 3 " +
        `${UNSCORED}; 1 ${OTHER}`,
    ]);
    const [, json] = await runScript("gate.py", "--no-verify", "--json", path);
    assertNotIn("answer check", json);
  });

  test("a case that expects no answer is named apart, with no cause", () => {
    assertEqual(lineOf(writeRun([{ id: "c-1", answers: [NONE] }, { id: "c-2", answers: [PASSED] }])),
      `1 of 2 passing case(s) had no answer check scored (canaries not counted): 1 ${OTHER}`);
  });

  test("a failing, unscored or infra case is not a pass, so not counted", () => {
    assertIsNone(lineOf(writeRun(["fail", "unscored", "infra_error", "infra_incomplete", "skipped"].map((verdict, i) =>
      ({ id: `c-${i}`, answers: [RUBRIC], verdict })))));
  });

  test("a canary is left out, as it is of the pass count; an ungated case is not", () => {
    assertIsNone(lineOf(writeRun([{ id: "c-1", answers: [RUBRIC], canary: true }, { id: "c-2", answers: [PASSED] }])));
    assertIn("1 of 1 passing case(s)", lineOf(writeRun([{ id: "c-1", answers: [RUBRIC], canary: true },
      { id: "c-2", answers: [RUBRIC], gating: false }])));
  });

  test("k > 1: any repeat counts the case once, and a partial one is said", () => {
    // results.json's row is the first repeat's, whose answer passed: only verdict.json shows the other two.
    const line = lineOf(writeRun([{ id: "c-1", answers: [PASSED, INTERRUPT, INTERRUPT] },
      { id: "c-2", answers: [RUBRIC, RUBRIC, RUBRIC] }, { id: "c-3", answers: [PASSED, PASSED, PASSED] }]));
    assertEqual(line, "2 of 3 passing case(s) had no answer check scored, 1 of them only in some repeats (canaries " +
      `not counted): 2 ${UNSCORED}`);
  });

  test("a conversation counts only when no turn's answer was scored", () => {
    const turns = (a: Answer, b: Answer): Record<string, unknown> =>
      ({ "t1.http": { verdict: "pass" }, "t1.answer": a, "t2.answer": b, "t2.trajectory": { verdict: "pass" } });
    assertIsNone(lineOf(writeRun([{ id: "c-1", answers: [NONE], layers: turns(PASSED, INTERRUPT) }])));
    assertIn(`1 ${UNSCORED}`, lineOf(writeRun([{ id: "c-1", answers: [NONE], layers: turns(NONE, INTERRUPT) }])));
    assertIn(`1 ${OTHER}`, lineOf(writeRun([{ id: "c-1", answers: [NONE], layers: turns(NONE, NONE) }])));
  });

  test("without the case directories the count is a floor, and a row that may be a canary's is left out", () => {
    const cases: Case[] = [{ id: "c-1", answers: [RUBRIC] }, { id: "c-2", answers: [RUBRIC], gating: false }];
    const noDir = ["c-1", "c-2"];
    assertTrue(lineOf(writeRun(cases, { noDir, canaries: 1 }))?.startsWith("at least 1 of 2 passing case(s)"));
    assertTrue(lineOf(writeRun(cases, { noDir }))?.startsWith("at least 2 of 2 passing case(s)"));
    // A verdict.json that is not JSON reads as none: this line never ends the gate.
    const path = writeRun(cases);
    writeFileSync(join(path, "cases", "c-1", "verdict.json"), "{not json");
    assertTrue(lineOf(path)?.startsWith("at least 2 of 2 passing case(s)"));
  });

  test("no line means none: a pass that may be a canary's, with no verdict.json, is said when it is all there is", () => {
    const noDir = ["c-1", "c-2"];
    const line = lineOf(writeRun([{ id: "c-1", answers: [RUBRIC], gating: false }, { id: "c-2", answers: [PASSED] }],
      { noDir, canaries: 1 }));
    assertEqual(line, "cannot tell whether 2 passing case(s) had an answer check scored: no readable verdict.json " +
      "(canaries may be among them)");
    // results.json's row is the first repeat's: with no verdict.json the other two may be unchecked.
    assertTrue(lineOf(writeRun([{ id: "c-1", answers: [PASSED, INTERRUPT, INTERRUPT] }], { noDir }))
      ?.startsWith("cannot tell whether 1 passing case(s)"));
  });

  test("a sealed run's case directories stay closed", () => {
    assertIsNone(lineOf(writeRun([{ id: "c-1", answers: [RUBRIC] }], { mode: "holdout" })));
  });
});

describe("TestBaselineGate", () => {
  // #40: `--baseline` gates on regressions, not on every pass^k failure. The seeded fixture is a k = 3 baseline
  // holding one case of each standing: `steady` passed 3/3 (reliable), `flaky` passed 2/3, `broken` passed 0/3.
  const fx = tempDir();
  const BASELINE = "regression-20260901T120000Z";
  const CURRENT = "regression-20260902T120000Z";
  type Seed = [caseId: string, repeats: string[]][];
  const rep = (v: string, n: number): string[] => Array<string>(n).fill(v);
  const SEEDED: Seed = [["steady", rep("pass", 3)], ["flaky", ["pass", "fail", "pass"]], ["broken", rep("fail", 3)]];

  /** `dict(SEEDED, **changes)`: a key already there keeps its place, a new one is appended. */
  function seededWith(changes: Seed): Seed {
    const out: Seed = SEEDED.map(([c, r]) => [c, r]);
    for (const [c, r] of changes) {
      const i = out.findIndex(([x]) => x === c);
      if (i >= 0) out[i] = [c, r];
      else out.push([c, r]);
    }
    return out;
  }

  /** A fabricated run directory: results.json plus, at k > 1, each case's verdict.json with its repeats. `verdicts`
   * maps a case id to a list of repeat verdicts -- "pass", "infra_error", "fail" (on `answer`) or "fail:<layer>" --
   * and the case verdict is their pass^k fold. `extra` is laid over results.json; its `summary` over the summary. */
  function writeRun(runId: string, verdicts: [unknown, string[]][], k = 3, extra: Record<string, unknown> = {}): string {
    const out = join(fx.tmp, "reports", runId);
    mkdirSync(out, { recursive: true });
    const rows: PyDict<unknown>[] = [];
    const plain = (value: string): string => (split(value, ":", 1)[0] as string);
    const layersOf = (value: string): PyDict<unknown> => {
      const layer = value.includes(":") ? (split(value, ":", 1)[1] as string) : "answer";
      const d = pd({ answer: "pass", routing: "pass", http: "pass" });
      if (plain(value) === "fail") d.set(layer, "fail");
      if (plain(value) === "unscored") {
        // "unscored:<layer>,…": those rows read `unscorable`, as a switched-off layer's do.
        const off = value.includes(":") ? split(layer, ",") : [];
        for (const name of ["answer", "routing"]) d.set(name, off.includes(name) ? "unscorable" : "unscored");
      }
      return d;
    };
    for (const [caseId, repeats] of verdicts) {
      const folded = repeats.map(plain);
      const verdict = folded.includes("fail") ? "fail" : folded.every((v) => v === "pass") ? "pass"
        : folded.find((v) => v === "infra_error") ?? folded.find((v) => v !== "pass") as string;
      const chosen = repeats.find((v) => plain(v) === verdict) ?? "pass";
      rows.push(pd({ case_id: caseId, verdict, gating: true, layers: layersOf(chosen) }));
      const caseDir = join(out, "cases", String(caseId));
      mkdirSync(caseDir, { recursive: true });
      writeFileSync(join(caseDir, "verdict.json"), dumps(pd({
        case_id: caseId, verdict, k,
        repeats: k > 1
          ? repeats.map((v, i) => ({
            n: i + 1, verdict: plain(v),
            layers: new PyDict<unknown>(items(layersOf(v)).map(([name, value]) => [name, pd({ verdict: value })])),
          }))
          : null,
      })));
    }
    const passes = rows.filter((r) => r.get("verdict") === "pass").length;
    const failures = rows.filter((r) => r.get("verdict") === "fail").length;
    const summary = pd({
      status: "ok", n: rows.length, attempted: rows.length, passes, failures, gating_failures: failures,
      unscored: rows.filter((r) => r.get("verdict") === "unscored").length,
      skipped: rows.filter((r) => r.get("verdict") === "skipped").length,
      infra_errors: 0, infra_rate: float(0), crash_rate: float(0), scorer_errors: 0,
      unscorable_layers: [], unjudged: null, canaries: null, holdout: null, missing_artifacts: [],
    });
    const { summary: summaryExtra, ...rest } = extra;
    update(summary, (summaryExtra ?? {}) as Record<string, unknown>);
    const doc = pd({
      run_id: runId, mode: split(runId, "-")[0], scoring_version: SCORING_VERSION, harness_version: "0.1.0", dataset_version: 1,
      cases: rows, summary, exit_code: 0,
    });
    update(doc, rest);
    writeFileSync(join(out, "results.json"), dumps(doc));
    return out;
  }

  async function gate(current: string, baselines: string[] = [], extra: string[] = []):
    Promise<[number, JsonValue, string]> {
    const argv = ["--no-verify", "--json", current, ...extra];
    for (const baseline of baselines) argv.push("--baseline", baseline);
    const [rc, out, err] = await runScript("gate.py", ...argv);
    return [rc, out.startsWith("{") ? loads(out) : out, err];
  }

  const seeded = (): string => writeRun(BASELINE, SEEDED);
  const show = (x: JsonValue): string => (typeof x === "string" ? x : dumps(x));

  test("test_green_on_the_seeded_flaky_fixture_when_nothing_regressed", async () => {
    const baseline = seeded();
    // The flaky case fails this time and the broken one still fails: the default rule closes on both, the relative
    // rule on neither.
    const current = writeRun(CURRENT, [["steady", rep("pass", 3)], ["flaky", ["pass", "pass", "fail"]],
      ["broken", rep("fail", 3)]]);
    assertEqual((await gate(current))[0], 1);
    const [rc, payload, err] = await gate(current, [baseline]);
    assertEqual(rc, 0, `${show(payload)} ${err}`);
    assertEqual(at(payload, "gate"), "open");
    assertEqual(at(payload, "gating_failures"), 2);
    const facts = at(payload, "baseline");
    assertEqual(at(facts, "runs"), [BASELINE]);
    assertEqual(at(facts, "regressions"), []);
    assertEqual((at(facts, "flaky_excused") as JsonValue[]).length, 1);
    assertIn("flaky (answer) [2/3 baseline trials passed]", at(facts, "flaky_excused", 0));
    assertIn("broken", at(facts, "failing_excused", 0));
    // Excused is not hidden: the text verdict line says it.
    const [, out] = await runScript("gate.py", "--no-verify", current, "--baseline", baseline);
    assertIn("PASS (2 gating failure(s) excused by the baseline", firstLine(out));
    assertIn("flaky in the baseline, not gating: flaky", out);
  });

  test("test_red_on_a_real_regression", async () => {
    const baseline = seeded();
    const current = writeRun(CURRENT, [["steady", ["pass", "fail", "pass"]], ["flaky", rep("pass", 3)],
      ["broken", rep("fail", 3)]]);
    const [rc, payload] = await gate(current, [baseline]);
    assertEqual(rc, 1);
    assertEqual(reasonsOf(payload).length, 1);
    assertIn("1 regression(s)", at(payload, "reasons", 0));
    assertIn("steady (answer) [3/3 baseline trials passed]", at(payload, "reasons", 0));
  });

  test("a case that passed every baseline trial and has no verdict now closes, by name (#297)", async () => {
    const baseline = seeded();
    // steady loses its verdict; flaky and broken do too, and were never reliable.
    const current = writeRun(CURRENT, [["steady", ["pass", "unscored", "pass"]], ["flaky", rep("unscored", 3)],
      ["broken", rep("unscored", 3)], ["new", rep("unscored", 3)], ["ok", rep("pass", 3)]]);
    assertEqual((await gate(current))[0], 0); // what the default rule sees
    let [rc, payload] = await gate(current, [baseline]);
    assertEqual(rc, 1, show(payload));
    assertEqual(reasonsOf(payload), ["1 gating case(s) passed every baseline trial and got no pass or fail in this run: " +
      "steady (no verdict on answer, routing) [3/3 baseline trials passed]"]);
    assertEqual(at(payload, "baseline", "lost_verdicts_excused"), []);
    const [, out] = await runScript("gate.py", "--no-verify", current, "--baseline", baseline);
    assertIn("0 regression(s), 1 lost verdict(s), ", out);
    // Not a gating case: nothing it does closes the gate.
    const doc = loads(readText(join(current, "results.json"))) as PyDict;
    (at(doc, "cases", 0) as PyDict).set("gating", false);
    writeFileSync(join(current, "results.json"), dumps(doc));
    [rc, payload] = await gate(current, [baseline]);
    assertEqual(rc, 0, show(payload));
  });

  test("no verdict closes nothing when the case was not run, is infra or was switched off (#297)", async () => {
    const cases: [string, Seed, string | null, string[]?][] = [
      ["not selected", [["ok", rep("pass", 3)]], null],
      ["skipped", [["steady", rep("skipped", 3)], ["ok", rep("pass", 3)]], "steady (skipped)"],
      ["infra", [["steady", ["pass", "infra_error", "pass"]], ["ok", rep("pass", 3)]], "steady (infra_error)"],
      ["every layer it passed is off", [["steady", rep("unscored:answer,routing", 3)], ["ok", rep("pass", 3)]],
        "steady (switched off in this run: answer, routing)", ["answer_quality", "routing"]],
    ];
    const baseline = seeded();
    await subTests(([label]) => `[${label}]`, cases, async ([, seed, listed, off]) => {
      const current = writeRun(CURRENT, seed, 3, { summary: { unscorable_layers: off ?? [] } });
      const [rc, payload] = await gate(current, [baseline]);
      assertEqual(rc, 0, show(payload));
      assertEqual(at(payload, "baseline", "lost_verdicts"), []);
      const want = listed === null ? [] : [`${listed} [3/3 baseline trials passed]`];
      assertEqual(at(payload, "baseline", "lost_verdicts_excused"), want);
      const [, out] = await runScript("gate.py", "--no-verify", current, "--baseline", baseline);
      if (listed === null) assertNotIn("no pass or fail now", out);
      else assertIn(`  passed in the baseline, no pass or fail now, not gating: ${want[0]}`, out);
    });
    // One layer off, and the one still on lost its verdict: that is the loss.
    let [rc, payload] = await gate(writeRun(CURRENT, [["steady", rep("unscored:answer", 3)], ["ok", rep("pass", 3)]], 3,
      { summary: { unscorable_layers: ["answer_quality"] } }), [baseline]);
    assertEqual(rc, 1, show(payload));
    assertIn("steady (no verdict on routing)", at(payload, "reasons", 0));
    // `unscorable` on the case alone (a trace id the app reused) is no choice of the run's: a loss.
    [rc, payload] = await gate(writeRun(CURRENT, [["steady", rep("unscored:answer,routing", 3)], ["ok", rep("pass", 3)]]),
      [baseline]);
    assertEqual(rc, 1, show(payload));
    assertIn("steady (no verdict on answer, routing)", at(payload, "reasons", 0));
  });

  test("a case the baseline itself left unscored in some repeat is excused; an infra repeat there is not (#297)", async () => {
    const baseline = writeRun(BASELINE, [["shaky", ["pass", "unscored", "pass"]], ["dark", ["pass", "infra_error", "pass"]]]);
    const current = writeRun(CURRENT, [["shaky", rep("unscored", 3)], ["dark", rep("unscored", 3)], ["ok", rep("pass", 3)]]);
    const [rc, payload] = await gate(current, [baseline]);
    assertEqual(rc, 1, show(payload));
    assertEqual((at(payload, "baseline", "lost_verdicts") as string[]).map((t) => t.split(" ")[0]), ["dark"]);
    assertEqual(at(payload, "baseline", "lost_verdicts_excused"),
      ["shaky (unscored in some baseline repeat too) [2/2 baseline trials passed]"]);
  });

  test("a conversation that lost its final turn's verdict closes (#297)", async () => {
    const baseline = writeRun(BASELINE, [["talk", ["pass"]]], 1);
    const current = writeRun(CURRENT, [["talk", ["unscored"]], ["ok", ["pass"]]], 1);
    for (const [path, layers] of [[baseline, { "t1.http": "pass", "t1.answer": "pass", "t2.answer": "pass" }],
      [current, { "t1.http": "pass", "t1.answer": "pass" }]] as const) {
      const doc = loads(readText(join(path, "results.json"))) as PyDict;
      (at(doc, "cases", 0) as PyDict).set("layers", pd(layers) as JsonValue);
      writeFileSync(join(path, "results.json"), dumps(doc));
    }
    const [rc, payload] = await gate(current, [baseline]);
    assertEqual(rc, 1, show(payload));
    assertIn("talk (no verdict on t2.answer) [1/1", at(payload, "reasons", 0));
    assertEqual(at(payload, "baseline", "min_trials"), 1);
  });

  test("a case that rests on a switched-off layer is excused, conversations and trace-less runs included (#297)", async () => {
    type Layers = Record<string, string>;
    /** One k = 1 run of case `c` with these layers, beside a passing one, and these layers off for the run. */
    const one = (runId: string, verdict: string, layers: Layers, off: string[] = []): string => {
      const path = writeRun(runId, [["c", [verdict]], ["ok", ["pass"]]], 1, { summary: { unscorable_layers: off } });
      const doc = loads(readText(join(path, "results.json"))) as PyDict;
      (at(doc, "cases", 0) as PyDict).set("layers", pd(layers) as JsonValue);
      writeFileSync(join(path, "results.json"), dumps(doc));
      return path;
    };
    const talk = { "t1.http": "pass", "t1.answer": "pass", "t2.http": "pass", "t2.routing": "pass" };
    const TRACELESS = ["cost_latency", "loops", "tool_selection", "trajectory"];
    // [label, baseline layers, layers now, off now, the excuse or null for a closed gate]
    const cases: [string, Layers, Layers, string[], string | null][] = [
      ["a conversation whose final turn is graded by the layer off", talk, { ...talk, "t2.routing": "unscorable" },
        ["routing"], "t2.routing"],
      ["the final turn's own layer is on", { ...talk, "t2.answer": "pass" },
        { ...talk, "t2.routing": "unscorable", "t2.answer": "unscored" }, ["routing"], null],
      ["authz on a trace-less run", { http: "pass", authz: "pass" }, { http: "pass", authz: "unscored" }, TRACELESS, "authz"],
      ["a route read from the trace", { routing: "pass" }, { routing: "unscored" }, TRACELESS, "routing"],
      ["authz with a trace", { http: "pass", authz: "pass" }, { http: "pass", authz: "unscored" }, [], null],
      ["an answer on a trace-less run", { answer: "pass" }, { answer: "unscored" }, TRACELESS, null],
      ["a final turn never reached on a trace-less run", talk, { "t1.http": "pass", "t1.answer": "unscored" }, TRACELESS, null],
    ];
    await subTests(([label]) => `[${label}]`, cases, async ([, before, now, off, excuse]) => {
      const [rc, payload] = await gate(one(CURRENT, "unscored", now, off), [one(BASELINE, "pass", before)]);
      assertEqual(rc, excuse === null ? 1 : 0, show(payload));
      assertEqual(at(payload, "baseline", "lost_verdicts_excused"),
        excuse === null ? [] : [`c (switched off in this run: ${excuse}) [1/1 baseline trials passed]`]);
    });
  });

  test("test_a_failing_case_the_baseline_never_saw_closes", async () => {
    // No evidence it is flaky is not evidence that it is: fail closed.
    const baseline = seeded();
    const current = writeRun(CURRENT, seededWith([["steady", rep("pass", 3)], ["fresh", rep("fail", 3)]]));
    const [rc, payload] = await gate(current, [baseline]);
    assertEqual(rc, 1);
    assertEqual((at(payload, "baseline", "no_baseline_verdict") as JsonValue[]).length, 1);
    assertIn("fresh (answer) [0/0", at(payload, "reasons", 0));
  });

  test("test_trials_add_up_across_k1_baselines", async () => {
    // Two k = 1 runs that disagree make a case flaky; one alone made it look reliable, and the output says how thin
    // that is.
    const one = writeRun("regression-20260901T120000Z", [["c", ["pass"]]], 1);
    const two = writeRun("regression-20260901T130000Z", [["c", ["fail"]]], 1);
    const current = writeRun(CURRENT, [["c", ["fail"]]], 1);
    let [rc, payload] = await gate(current, [one]);
    assertEqual(rc, 1);
    assertEqual(at(payload, "baseline", "min_trials"), 1);
    const [, out] = await runScript("gate.py", "--no-verify", current, "--baseline", one);
    assertIn("baseline rests on 1 trial(s)", out);
    [rc, payload] = await gate(current, [one, two]);
    assertEqual(rc, 0, show(payload));
    assertEqual((at(payload, "baseline", "flaky_excused") as JsonValue[]).length, 1);
  });

  test("test_a_flaky_case_failing_a_new_layer_closes", async () => {
    // Flaky on `answer` in the baseline excuses `answer`, not `authz`. The new layer may fail on a repeat other than
    // the row's.
    const baseline = seeded();
    const current = writeRun(CURRENT, seededWith([["flaky", ["fail", "pass", "fail:authz"]]]));
    const [rc, payload] = await gate(current, [baseline]);
    assertEqual(rc, 1, show(payload));
    assertEqual(reasonsOf(payload).length, 1);
    assertIn("never failed authz there", at(payload, "reasons", 0));
    assertEqual((at(payload, "baseline", "flaky_excused") as JsonValue[]).length, 0);
  });

  test("test_k3_baselines_add_up_and_infra_repeats_are_no_trial", async () => {
    const one = seeded();
    const two = writeRun("regression-20260901T130000Z", [["steady", ["pass", "fail", "pass"]],
      ["flaky", rep("pass", 3)], ["broken", rep("fail", 3)], ["dark", rep("infra_error", 3)]]);
    // One pass in three now: 5/6 then 0/3 would be a flaky case failing more than chance explains (#307).
    let current = writeRun(CURRENT, [["steady", ["fail", "pass", "fail"]], ["flaky", ["fail", "fail", "pass"]],
      ["broken", rep("fail", 3)]]);
    let [rc, payload] = await gate(current, [one, two]);
    assertEqual(rc, 0, show(payload)); // steady: 5/6 is flaky
    assertIn("steady (answer) [5/6", (at(payload, "baseline", "flaky_excused") as string[]).join(" "));
    // A case whose every baseline repeat was infra has no trial: closes.
    current = writeRun(CURRENT, seededWith([["flaky", rep("pass", 3)], ["dark", rep("fail", 3)]]));
    [rc, payload] = await gate(current, [two]);
    assertEqual(rc, 1);
    assertIn("dark (answer) [0/0", reasonsOf(payload).join(" "));
  });

  test("test_a_malformed_case_id_is_unknown_not_a_crash", async () => {
    const baseline = seeded();
    const current = writeRun(CURRENT, SEEDED);
    const doc = loads(readText(join(current, "results.json"))) as PyDict;
    (at(doc, "cases", 1) as PyDict).set("case_id", ["flaky"]);
    writeFileSync(join(current, "results.json"), dumps(doc));
    const [rc, payload, err] = await gate(current, [baseline]);
    assertEqual(rc, 1, err);
    assertEqual((at(payload, "baseline", "no_baseline_verdict") as JsonValue[]).length, 1);
  });

  test("test_every_other_closing_rule_still_applies", async () => {
    const baseline = seeded();
    const current = writeRun(CURRENT, SEEDED, 3, { summary: { infra_rate: 0.5 } });
    const [rc, payload] = await gate(current, [baseline]);
    assertEqual(rc, 1);
    assertEqual(reasonsOf(payload).length, 1);
    assertIn("infra rate", at(payload, "reasons", 0));
  });

  /** #303: a case as a plan holds it, from JSON text so that its key order is the text's. */
  const caseOf = (text: string): PyDict => loads(text) as PyDict;
  const CASE = '{"id": "a", "input": {"messages": [{"role": "user", "content": "hi"}]}, ' +
    '"expect": {"answer": {"must_contain": ["9"]}}, "review": {"status": "accepted"}, "notes": "n"}';
  const edited = (from: string, to: string): PyDict => {
    assertIn(from, CASE);
    return caseOf(CASE.replace(from, to));
  };

  /** Write the manifest.yaml the runner does; `old` leaves `content_sha256` out, as a 0.6.0 run does. */
  function writeManifest(runDir: string, cases: [string, PyDict][], old = false): string {
    writeFileSync(join(runDir, "manifest.yaml"), dumps(pd({
      cases: cases.map(([id, c]) => pd({ id, set: "full", sha256: sha256Of(c), ...(old ? {} : { content_sha256: contentSha256Of(c) }) })),
    })));
    return runDir;
  }
  const CHANGE_KEYS = ["changed_cases", "maybe_changed_cases", "new_cases", "unchecked_cases", "unchecked_runs"];
  /** The run's change lists that are not empty. */
  const changesIn = (payload: JsonValue): Record<string, JsonValue> => Object.fromEntries(
    CHANGE_KEYS.map((key) => [key, at(payload, "baseline", key)] as const).filter(([, v]) => (v as JsonValue[]).length > 0));

  test("the content hash leaves out a case's own notes and review, and nothing else (#303)", () => {
    const same = contentSha256Of(caseOf(CASE));
    assertEqual(contentSha256Of(edited('"notes": "n"', '"notes": "reworded"')), same);
    assertEqual(contentSha256Of(edited(', "notes": "n"', "")), same);
    assertEqual(contentSha256Of(edited('"accepted"', '"accepted", "by": "sam"')), same);
    assertEqual(contentSha256Of(new PyDict([...caseOf(CASE).entries()].reverse())), same);
    for (const [from, to] of [['["9"]', '["9", "8"]'], ['"hi"', '"hello"'], ['"id": "a"', '"id": "a", "gating": true'],
      ['["9"]', '["9"], "notes": "x"']] as const) {
      assertFalse(contentSha256Of(edited(from, to)) === same, to);
    }
  });

  test("a weakened case that passes is listed, and the gate stays open (#303)", async () => {
    const baseline = writeManifest(seeded(), [["steady", caseOf(CASE)], ["flaky", caseOf(CASE)], ["broken", caseOf(CASE)]]);
    // Reordered cases, a reordered case and an edited note say nothing; the weakened one is named.
    const current = writeManifest(writeRun(CURRENT, seededWith([["broken", rep("pass", 3)]])), [
      ["broken", edited('["9"]', '["9", "sorry"]')],
      ["flaky", edited('"notes": "n"', '"notes": "m"')],
      ["steady", new PyDict([...caseOf(CASE).entries()].reverse())],
    ]);
    const [rc, payload] = await gate(current, [baseline]);
    assertEqual(rc, 0, show(payload));
    assertEqual(changesIn(payload), { changed_cases: ["broken (pass)"] });
    const [, out] = await runScript("gate.py", "--no-verify", current, "--baseline", baseline);
    assertIn("(1 case(s) changed since the baseline)", firstLine(out));
    assertIn("  1 case(s) changed since the baseline while dataset_version did not (listed, not gating)", out);
    assertIn("bump it and re-pin: broken (pass)", out);
  });

  test("an unedited suite says nothing about changes, and a changed case that regressed still closes (#303)", async () => {
    const all = SEEDED.map(([id]): [string, PyDict] => [id, caseOf(CASE)]);
    const baseline = writeManifest(seeded(), all);
    const current = writeManifest(writeRun(CURRENT, SEEDED), all);
    const [, out] = await runScript("gate.py", "--no-verify", current, "--baseline", baseline);
    assertNotIn("changed", out);
    assertNotIn("not in the baseline", out);
    writeRun(CURRENT, seededWith([["steady", rep("fail", 3)]]));
    writeManifest(current, all.map(([id, c]) => [id, id === "steady" ? edited('["9"]', '["9", "8"]') : c]));
    const [rc, payload] = await gate(current, [baseline]);
    assertEqual(rc, 1);
    assertEqual(changesIn(payload), { changed_cases: ["steady (fail)"] });
  });

  test("an added case is new and a removed one unmentioned; neither is changed (#303)", async () => {
    const baseline = writeManifest(seeded(), SEEDED.map(([id]) => [id, caseOf(CASE)]));
    const current = writeManifest(writeRun(CURRENT, [["steady", rep("pass", 3)], ["added", rep("pass", 3)]]),
      [["steady", caseOf(CASE)], ["added", caseOf(CASE)]]);
    const [rc, payload] = await gate(current, [baseline]);
    assertEqual(rc, 0, show(payload));
    assertEqual(changesIn(payload), { new_cases: ["added (pass)"] });
    const [, out] = await runScript("gate.py", "--no-verify", current, "--baseline", baseline);
    assertIn("  1 case(s) not in the baseline (new, or not selected there): added (pass)", out);
    assertNotIn("changed", out);
  });

  test("a baseline from before the content hash still gates, and says what it cannot tell (#303)", async () => {
    const baseline = writeManifest(seeded(), SEEDED.map(([id]) => [id, caseOf(CASE)]), true);
    const current = writeManifest(writeRun(CURRENT, SEEDED), [["steady", edited('"notes": "n"', '"notes": "m"')],
      ["flaky", caseOf(CASE)], ["broken", caseOf(CASE)]]);
    const [rc, payload] = await gate(current, [baseline]);
    assertEqual(rc, 0, show(payload));
    assertEqual(changesIn(payload), { maybe_changed_cases: ["steady (pass)"] });
    const [, out] = await runScript("gate.py", "--no-verify", current, "--baseline", baseline);
    assertIn("(1 case(s) may have changed since the baseline)", firstLine(out));
    assertIn("cannot tell an edited note from an edited expectation", out);
  });

  test("with no case hash to read the gate says it could not check, and decides as before (#303)", async () => {
    const baseline = seeded();
    const current = writeManifest(writeRun(CURRENT, SEEDED), SEEDED.map(([id]) => [id, caseOf(CASE)]));
    for (const manifest of [null, "not json", "[]", '{"cases": 5}', '{"cases": [5, {"id": 5}, {"id": "steady"}]}']) {
      if (manifest !== null) writeFileSync(join(baseline, "manifest.yaml"), manifest);
      const [rc, payload] = await gate(current, [baseline]);
      assertEqual(rc, 0, show(payload));
      assertEqual(at(payload, "baseline", "unchecked_runs"), [BASELINE]);
      assertEqual((at(payload, "baseline", "unchecked_cases") as JsonValue[]).length, 3);
      const [, out] = await runScript("gate.py", "--no-verify", current, "--baseline", baseline);
      assertIn("(3 case(s) not checked for changes since the baseline)", firstLine(out));
      assertIn("cannot tell whether 3 case(s) changed since the baseline: no case hash in the manifest.yaml of " + BASELINE, out);
    }
  });

  test("with several baselines a case is changed when it differs from any that has it (#303)", async () => {
    const one = writeManifest(writeRun(BASELINE, [["steady", ["pass"]]], 1), [["steady", caseOf(CASE)]]);
    const two = writeManifest(writeRun("regression-20260901T130000Z", [["steady", ["pass"]], ["late", ["pass"]]], 1),
      [["steady", edited('["9"]', '["8"]')], ["late", caseOf(CASE)]]);
    const current = writeManifest(writeRun(CURRENT, [["steady", ["pass"]], ["late", ["pass"]]], 1),
      [["steady", edited('["9"]', '["8"]')], ["late", caseOf(CASE)]]);
    for (const order of [[one, two], [two, one]]) {
      const [, payload] = await gate(current, order);
      assertEqual(changesIn(payload), { changed_cases: ["steady (pass)"] });
    }
  });

  test("test_rows_that_disagree_with_the_count_close", async () => {
    const baseline = seeded();
    const current = writeRun(CURRENT, SEEDED, 3, { summary: { gating_failures: 5 } });
    const [rc, payload] = await gate(current, [baseline]);
    assertEqual(rc, 1);
    assertIn("summary.gating_failures says 5", reasonsOf(payload).join(" "));
  });

  test("test_the_baseline_json_pointer_resolves_to_its_run", async () => {
    seeded();
    const pointer = join(fx.tmp, "reports", "baseline.json");
    writeFileSync(pointer, dumps(pd({ run_id: BASELINE })));
    const current = writeRun(CURRENT, SEEDED);
    const [rc, payload] = await gate(current, [pointer]);
    assertEqual(rc, 0, show(payload));
    assertEqual(at(payload, "baseline", "runs"), [BASELINE]);
  });

  test("test_the_absolute_floor", async () => {
    const current = writeRun(CURRENT, SEEDED); // 1/3 pass
    const baseline = seeded();
    let [rc, payload] = await gate(current, [baseline], ["--min-pass-rate", "0.5"]);
    assertEqual(rc, 1);
    assertIn("below the --min-pass-rate floor 50.0%", at(payload, "reasons", 0));
    [rc, payload] = await gate(current, [baseline], ["--min-pass-rate", "0.3"]);
    assertEqual(rc, 0, show(payload));
    assertEqual((await runScript("gate.py", "--no-verify", current, "--min-pass-rate", "1.5"))[0], 2);
    // Without --baseline too: the floor is in either mode.
    const green = writeRun("regression-20260903T120000Z", [["a", ["pass"]], ["b", ["pass"]]], 1);
    assertEqual((await gate(green, [], ["--min-pass-rate", "1"]))[0], 0);
    [rc, payload] = await gate(green, [], ["--min-pass-rate", "1", "--max-infra-rate", "0"]);
    assertEqual(rc, 0, show(payload));
  });

  test("test_a_baseline_that_cannot_be_one_is_bad_input", async () => {
    const current = writeRun(CURRENT, SEEDED);
    const cases: [string, Record<string, unknown>][] = [
      ["not ok", { summary: { status: "incomplete" } }],
      ["scoring version", { scoring_version: 99 }],
      ["an older scoring version", { scoring_version: 1 }],
      ["dataset version", { dataset_version: 2 }],
      ["sealed", { summary: { holdout: { n: 1, passes: 1, failures: 0, gating_failures: 0 } } }],
    ];
    await subTests(([label]) => `[${label}]`, cases, async ([, extra]) => {
      const baseline = writeRun(BASELINE, SEEDED, 3, extra);
      const [rc, out] = await gate(current, [baseline]);
      assertEqual(rc, 2, show(out));
      assertIn("--baseline", at(out, "error"));
      if ("scoring_version" in extra) {
        const old = extra["scoring_version"] === 1;
        assertIn(`is not comparable to this run -- scoring_version: baseline ${pyStr(extra["scoring_version"])}, this ` +
          `run ${SCORING_VERSION}. ` + (old
          ? "The baseline is the old one. Runs of two scoring versions never compare: run `regression` again with " +
            "this evalup, without a baseline, then pin it (evalup pin-baseline reports/<run-id>)."
          : "Runs of two scoring versions never compare: the baseline is from a newer evalup than this one, so " +
            "update evalup, then try again."), at(out, "error"));
      }
    });
    assertEqual((await gate(current, [current]))[0], 2);
    // An older run by itself still reads and gates.
    const old = writeRun("regression-20260904T120000Z", [["a", ["pass"]]], 1, { scoring_version: 1 });
    assertEqual((await gate(old))[0], 0);
    const pointer = join(fx.tmp, "reports", "baseline.json");
    writeFileSync(pointer, dumps(pd({ run_id: "../elsewhere" })));
    assertEqual((await gate(current, [pointer]))[0], 2);
    const missing = join(fx.tmp, "nowhere");
    assertEqual((await gate(current, [missing]))[0], 2);
  });

  test("test_a_sealed_run_cannot_be_gated_relatively", async () => {
    const baseline = seeded();
    const current = writeRun(CURRENT, SEEDED, 3, { summary: {
      holdout: { n: 1, passes: 0, failures: 1, gating_failures: 1 } } });
    const [rc, out] = await gate(current, [baseline]);
    assertEqual(rc, 2);
    assertIn("sealed holdout", at(out, "error"));
  });

  test("test_the_baseline_directory_is_verified", async () => {
    // Without --no-verify a fabricated baseline is refused before the gate reads a trial from it.
    const baseline = seeded();
    const current = writeRun(CURRENT, SEEDED);
    const [rc, out] = await runScript("gate.py", current, "--baseline", baseline);
    assertEqual(rc, 2, out);
    assertIn("fails evalup run-cases --verify", out);
  });
});

describe("TestGateVerifiesTheRunDirectory", () => {
  // results.json is the file under audit, so its own `missing_artifacts: []` is not evidence. The gate recounts from
  // cases/<id>/verdict.json by calling run_cases --verify (2026-09-21 audit: --verify caught a doctored run and gate
  // said PASS over the same directory). One demo run serves the describe (it is a whole quickstart run); the test
  // that doctors it works on a copy.
  const demo = demoRun();
  const fx = tempDir();

  test("test_a_real_run_gates_green_with_verification_on", async () => {
    const [rc, out, err] = await runScript("gate.py", demo.runDir);
    assertEqual(rc, 0, out + err);
    assertNotIn("NOT verified", out);
  });

  test("test_a_verdict_that_disagrees_with_results_json_closes_the_gate", async () => {
    const runDir = join(fx.tmp, basename(demo.runDir));
    cpSync(demo.runDir, runDir, { recursive: true });
    const firstCase = readdirSync(join(runDir, "cases"))[0];
    if (firstCase === undefined) throw new Error("StopIteration: no case directory");
    const verdictPath = join(runDir, "cases", firstCase, "verdict.json");
    const verdict = loads(readText(verdictPath)) as PyDict;
    verdict.set("verdict", "fail");
    writeFileSync(verdictPath, dumps(verdict));
    const [rc, out] = await runScript("gate.py", runDir);
    assertEqual(rc, 1, out);
    assertIn("fails evalup run-cases --verify", out);
  });

  test("test_a_fabricated_results_json_does_not_verify", async () => {
    const outDir = join(fx.tmp, "reports", "regression-20260901T120000Z");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "results.json"), dumps(pd({
      run_id: basename(outDir), mode: "regression", cases: [], exit_code: 0,
      summary: { status: "ok", n: 6, passes: 6, failures: 0, gating_failures: 0, missing_artifacts: [] },
    })));
    assertEqual((await runScript("gate.py", outDir))[0], 1);
  });
});

describe("TestMakePlan", () => {
  // The plan was the last artifact a model assembled by hand: in the first live session (2026-09-21) about half of
  // 75 tool calls were ad-hoc scripts and failed runner starts on plan.json. Runs off the committed converted.json,
  // so it needs no PyYAML.
  let tmp = "";
  let state = "";
  const CONVERTED = join(QUICKSTART, "converted.json");
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-make-plan-"));
    state = join(tmp, ".evalup");
    mkdirSync(state);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  test("test_every_recorded_extra_key_is_one_the_runner_reads", () => {
    // RECORDED_EXTRA is make_plan's copy of the runner's manifest builder: a key the runner stops reading must
    // leave the list.
    const source = readFileSync(join(SCRIPTS, "run_cases.ts"), "utf8");
    for (const key of RECORDED_EXTRA) expect([key, source.includes(`aget(extra, "${key}")`)]).toEqual([key, true]);
  });

  // git starts through `run` (async), not spawnSync: this file imports support/runner.ts, which reaches
  // support/http.ts, and support/no-spawnsync.test.ts refuses a spawnSync there.
  test.skipIf(!HAS_GIT)("test_git_tree_ignores_evalups_own_state", async () => {
    // #101: the manifest's git_tree leaves `.evalup/` out of the dirty check, as discover's edit gate does.
    const repo = join(tmp, "app");
    mkdirSync(join(repo, "src"), { recursive: true });
    const git = async (...argv: string[]): Promise<void> => {
      const p = await run(["git", "-C", repo, ...argv]);
      if (p.code !== 0) throw new Error(p.stderr);
    };
    await git("init", "-q");
    writeFileSync(join(repo, "src", "app.py"), "x = 1\n");
    await git("add", ".");
    await git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
    const evalupState = join(repo, ".evalup");
    mkdirSync(join(evalupState, "reports"), { recursive: true });
    writeFileSync(join(evalupState, "profile.yaml"), "x: 1\n");
    // The adapter's repo may be a subdirectory: the check still spans the whole checkout, as before.
    for (const where of [repo, join(repo, "src")]) {
      expect([where, gitState(where, evalupState)[1]]).toEqual([where, "clean"]);
      // Without the state dir it is the old, whole-tree check.
      expect([where, gitState(where)[1]]).toEqual([where, "dirty"]);
    }
    writeFileSync(join(repo, "src", "app.py"), "x = 2\n");
    for (const where of [repo, join(repo, "src")]) {
      expect([where, gitState(where, evalupState)[1]]).toEqual([where, "dirty"]);
    }
    // A state dir outside the checkout excludes nothing.
    const outside = join(tmp, "elsewhere");
    mkdirSync(outside);
    expect(gitState(repo, outside)[1]).toBe("dirty");
  });

  async function plan(argv: string[], converted: string | null = null): Promise<[number, JsonValue]> {
    const [rc, out, err] = await runScript("make_plan.py", converted ?? CONVERTED, "--state-dir", state, ...argv);
    assertNotIn("Traceback", err);
    return [rc, loads(out)];
  }

  function withCases(mutate: (cases: PyDict[]) => void): string {
    const doc = loads(readText(CONVERTED)) as PyDict;
    doc.delete("//");
    mutate(doc.get("cases") as PyDict[]);
    const path = join(tmp, "converted.json");
    writeFileSync(path, dumps(doc));
    return path;
  }

  async function dryRun(p: JsonValue): Promise<{ code: number; stdout: string; stderr: string }> {
    const planPath = join(tmp, "plan.json");
    writeFileSync(planPath, dumps(p));
    return run([...cli(join(SCRIPTS, "run_cases.py")), "--plan", planPath, "--out",
      join(state, "reports", at(p, "run_id") as string), "--dry-run"],
    { timeoutS: 60, env: { HELPDESK_BASE_URL: "http://127.0.0.1:9" } });
  }

  const SMOKE = ["--mode", "smoke", "--oos-route", "none"];

  test("test_the_smoke_plan_is_one_the_runner_accepts", async () => {
    const [rc, p] = await plan(SMOKE);
    assertEqual(rc, 0);
    assertEqual(tuple(at(p, "mode"), at(p, "k"), at(p, "gate"), at(p, "selecting_split")),
      tuple("smoke", 1, "soft", "smoke"));
    assertEqual((at(p, "cases") as JsonValue[]).length, 6);
    assertEqual(at(p, "paths", "scripts_dir"), SCRIPTS);
    assertIsNone(at(p, "paths", "holdout_ledger"));
    // A secret must not reach the plan file: refs stay as written.
    assertEqual(at(p, "adapter", "invocation", "base_url"), "${HELPDESK_BASE_URL}");
    const proc = await dryRun(p);
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
  });

  test("test_insecure_tls_is_a_flag_not_a_hand_edit", async () => {
    // The field test (2026-09-24) hit a self-signed dev host, saw exit 3 CERTIFICATE_VERIFY_FAILED, and hand-edited
    // plan.json twice because the flag did not exist. Absent -> no execution block at all, so the runner's defaults
    // (insecure_tls false) apply untouched.
    let [rc, p] = await plan(SMOKE);
    assertEqual(rc, 0);
    assertNotIn("execution", p);
    [rc, p] = await plan([...SMOKE, "--insecure-tls"]);
    assertEqual(rc, 0);
    assertEqual(at(p, "execution"), { insecure_tls: true });
    [rc, p] = await plan([...SMOKE, "--insecure-tls", "--timeout-s", "150"]);
    assertEqual(at(p, "execution"), { timeout_s: float(150), insecure_tls: true });
    // The runner accepts the plan and reports the field back on --dry-run.
    const proc = await dryRun(p);
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    assertIs(at(loads(proc.stdout), "execution", "insecure_tls"), true);
  });

  test("a --timeout-s that is not finite and > 0 is refused, with no plan written (#327)", async () => {
    const out = join(tmp, "timeout-plan.json");
    // `=`, because argparse reads a separate `-inf` as an option name.
    const refused: [string, string][] = [
      ["0", "0.0"], ["-0", "-0.0"], ["-1", "-1.0"], ["nan", "nan"], ["inf", "inf"], ["-inf", "-inf"],
    ];
    await subTests(([value]) => value, refused, async ([value, shown]) => {
      const [rc, p] = await plan([...SMOKE, `--timeout-s=${value}`, "-o", out]);
      assertEqual(rc, 2);
      assertEqual(p, { error: `--timeout-s must be > 0, got ${shown}` });
      assertFalse(existsSync(out));
    });
    await subTests((value) => value, ["0.5", "150"], async (value) => {
      const [rc, p] = await plan([...SMOKE, "--timeout-s", value]);
      assertEqual(rc, 0);
      assertEqual(at(p, "execution"), { timeout_s: float(Number(value)) });
    });
  });

  test("test_max_turns_is_written_only_for_a_conversation", async () => {
    // docs/multi-turn.md SS3: the plan carries the conversation cap it runs under, and a single-turn plan is
    // unchanged by the feature.
    let [rc, p] = await plan(SMOKE);
    assertNotIn("execution", p);
    const converted = withCases((cases) => {
      for (const c of cases) {
        if ((c.get("split") as string[]).includes("smoke")) {
          c.set("input", pd({ turns: [{ user: "a" }, { user: "b" }] }) as JsonValue);
          break;
        }
      }
    });
    [rc, p] = await plan(SMOKE, converted);
    assertEqual(rc, 0);
    assertEqual(at(p, "execution"), { max_turns: 12 });
    [rc, p] = await plan([...SMOKE, "--max-turns", "6"], converted);
    assertEqual(at(p, "execution"), { max_turns: 6 });
    [rc] = await plan([...SMOKE, "--max-turns", "1"], converted);
    assertEqual(rc, 2);
  });

  test("test_single_turn_leaves_conversations_out", async () => {
    // docs/multi-turn.md SS8: optimize's inner loop runs single-turn cases unless told otherwise; the holdout gate
    // always runs them.
    const converted = withCases((cases) => {
      for (const c of cases) {
        if ((c.get("split") as string[]).includes("full")) {
          c.set("input", pd({ turns: [{ user: "a" }, { user: "b" }] }) as JsonValue);
          break;
        }
      }
    });
    let [rc, everything] = await plan(["--mode", "regression", "--oos-route", "none"], converted);
    assertEqual(rc, 0);
    let p: JsonValue;
    [rc, p] = await plan(["--mode", "regression", "--oos-route", "none", "--single-turn"], converted);
    assertEqual(rc, 0);
    assertEqual((at(p, "cases") as JsonValue[]).length, (at(everything, "cases") as JsonValue[]).length - 1);
    assertFalse((at(p, "cases") as PyDict[]).some((c) => {
      const input = get(c, "input");
      return input instanceof PyDict && input.has("turns");
    }));
    const execution = get(p as PyDict, "execution");
    assertNotIn("max_turns", execution instanceof PyDict && execution.size > 0 ? execution : {});
    let refused: JsonValue;
    [rc, refused] = await plan(["--mode", "holdout", "--oos-route", "none", "--single-turn"], converted);
    assertEqual(rc, 2);
    assertIn("always runs conversations", at(refused, "error"));
    void everything;
  });

  test("test_retry_schedule_is_a_flag_not_a_hand_edit", async () => {
    // F-027 (field test 2026-09-25): a throttled provider behind an app that already retries wanted fewer, longer
    // waits, and the only way was to edit plan.json. The runner wants max_attempts-1 waits, so each flag implies the
    // other and both together must agree.
    let [rc, p] = await plan([...SMOKE, "--max-attempts", "2", "--backoff-s", "30"]);
    assertEqual(rc, 0);
    assertEqual(at(p, "execution"), { max_attempts: 2, backoff_s: [30] });
    [rc, p] = await plan([...SMOKE, "--backoff-s", "5,30.5"]);
    assertEqual(at(p, "execution"), { max_attempts: 3, backoff_s: [5, 30.5] });
    [rc, p] = await plan([...SMOKE, "--max-attempts", "4"]);
    assertEqual(at(p, "execution"), { max_attempts: 4, backoff_s: [1, 4, 16] });
    // #327: the schedule stops growing at 5 minutes; a wait the user gave is kept, however long.
    [rc, p] = await plan([...SMOKE, "--max-attempts", "9"]);
    assertEqual(at(p, "execution"), { max_attempts: 9, backoff_s: [1, 4, 16, 64, 256, 300, 300, 300] });
    [rc, p] = await plan([...SMOKE, "--max-attempts", "3", "--backoff-s", "5,900"]);
    assertEqual(at(p, "execution"), { max_attempts: 3, backoff_s: [5, 900] });
    [rc, p] = await plan([...SMOKE, "--max-attempts", "1"]);
    assertEqual(at(p, "execution"), { max_attempts: 1, backoff_s: [] });
    const proc = await dryRun(p);
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    const cases: [string[], string][] = [
      [["--max-attempts", "3", "--backoff-s", "5"], "exactly"],
      [["--max-attempts", "0"], ">= 1"],
      [["--backoff-s", "5,x"], "seconds"],
      [["--backoff-s", "-1"], ">= 0"],
      [["--backoff-s", "nan"], "finite"],
      [["--backoff-s", "5,inf"], "finite"],
    ];
    await subTests(([argv]) => `argv=${pyRepr(tuple(...argv))}`, cases, async ([argv, fragment]) => {
      const [code, err] = await plan([...SMOKE, ...argv]);
      assertEqual(code, 2);
      assertIn(fragment, at(err, "error"));
    });
  });

  test("the plan lists its sealed cases by the hash of their id, and only make-plan does (#372)", async () => {
    let [, p] = await plan(SMOKE);
    assertNotIn("sealed_case_id_sha256", at(p, "manifest_extra")); // no holdout in the suite
    const converted = withCases((cases) => {
      cases.push(new PyDict([...(cases[0] as PyDict).entries(), ["id", "c-sealed"], ["split", ["holdout"]]]));
    });
    const extra = join(tmp, "sealed-extra.json");
    writeFileSync(extra, dumps(pd({ sealed_case_id_sha256: ["mine"] })));
    [, p] = await plan([...SMOKE, "--manifest-extra", extra], converted);
    assertEqual(at(p, "manifest_extra", "sealed_case_id_sha256"), [sealedIdHash("c-sealed")]);
    assertNotIn("c-sealed", dumps(p));
  });

  test("test_manifest_extra_merges_under_the_computed_provenance", async () => {
    // F-032 (field test 2026-09-25): `app: {model: ...}` -- the shape the runner contract SS2 shows -- replaced the
    // whole computed `app` block, and the pinned baseline recorded no git SHA.
    const extra = join(tmp, "extra.json");
    writeFileSync(extra, dumps(pd({ app: { model: { classifier: "m1" }, git_sha: "deadbeef" }, dataset_version: 99,
      prompt_hash: "abc" })));
    let [rc, p] = await plan([...SMOKE, "--manifest-extra", extra]);
    assertEqual(rc, 0);
    const app = at(p, "manifest_extra", "app");
    assertEqual(at(app, "model"), { classifier: "m1" });
    assertEqual(tuple(at(app, "name"), at(app, "repo"), at(app, "git_tree")), tuple("helpdesk-demo", "..", "n/a"));
    // The computed provenance wins over a caller value, both levels.
    assertIsNone(at(app, "git_sha"));
    assertEqual(at(p, "manifest_extra", "dataset_version"), 1);
    assertEqual(at(p, "manifest_extra", "prompt_hash"), "abc");
    const outPath = join(tmp, "plan.json");
    let summary: JsonValue;
    [rc, summary] = await plan([...SMOKE, "--manifest-extra", extra, "-o", outPath]);
    assertEqual(rc, 0);
    assertTrue((at(summary, "notes") as string[]).some((n) => n.includes("app.git_sha")));
    assertTrue((at(summary, "notes") as string[]).some((n) => n.includes("dataset_version")));
    // A scalar where the computed block is an object cannot merge.
    writeFileSync(extra, dumps(pd({ app: 3 })));
    let err: JsonValue;
    [rc, err] = await plan([...SMOKE, "--manifest-extra", extra]);
    assertEqual(rc, 2);
    assertIn("'app' must be an object", at(err, "error"));
    void p;
  });

  test("test_the_profile_app_model_reaches_the_manifest", async () => {
    // #104: judge_run's same-family check reads manifest app.model, which only a hand-written --manifest-extra
    // filled, though discover had already recorded the model. profile app_model now carries it; --manifest-extra
    // still overrides it.
    const withModel = (model: unknown): string => {
      const doc = loads(readText(CONVERTED)) as PyDict;
      doc.delete("//");
      if (!doc.has("profile")) doc.set("profile", new PyDict());
      (doc.get("profile") as PyDict).set("app_model", pd(model) as JsonValue);
      const path = join(tmp, "converted-model.json");
      writeFileSync(path, dumps(doc));
      return path;
    };
    let [rc, p] = await plan(SMOKE);
    assertEqual(rc, 0);
    assertNotIn("model", at(p, "manifest_extra", "app"));
    await subTests((m) => `model=${pyRepr(pd(m))}`,
      ["claude-sonnet-5-5", { router: "gpt-x-mini", agent: "claude-sonnet-5-5" }] as unknown[], async (model) => {
        const [code, planned] = await plan(SMOKE, withModel(model));
        assertEqual(code, 0);
        const app = at(planned, "manifest_extra", "app");
        assertEqual(at(app, "model"), model);
        assertEqual(at(app, "name"), "helpdesk-demo");
      });
    const extra = join(tmp, "extra.json");
    writeFileSync(extra, dumps(pd({ app: { model: "gpt-y" } })));
    [rc, p] = await plan([...SMOKE, "--manifest-extra", extra], withModel("claude-sonnet-5-5"));
    assertEqual(at(p, "manifest_extra", "app", "model"), "gpt-y");
    // A malformed value is left out and said, never passed on.
    const outPath = join(tmp, "plan.json");
    let summary: JsonValue;
    [rc, summary] = await plan([...SMOKE, "-o", outPath], withModel(["claude"]));
    assertEqual(rc, 0);
    assertTrue((at(summary, "notes") as string[]).some((n) => n.includes("app_model")));
    p = loads(readText(outPath));
    assertNotIn("model", at(p, "manifest_extra", "app"));
  });

  test("test_manifest_extra_warns_on_a_key_the_runner_drops", async () => {
    // #111: the runner records seven manifest_extra keys; anything else vanished silently, and a run's manifest
    // ended with a null prompt hash. Each is now named on stderr and in notes, with a hint.
    const extra = join(tmp, "extra.json");
    writeFileSync(extra, dumps(pd({
      prompt_snapshot_hash: { sys: "ab12" }, app_model: "m", app: { modle: "claude-x" }, environment_kind: "live",
      temperature: 0, prompt_snapshot_hashes: { sys: "ab12" },
    })));
    const outPath = join(tmp, "plan.json");
    const [rc, out, err] = await runScript("make_plan.py", CONVERTED, "--state-dir", state, "--mode", "smoke",
      "--oos-route", "none", "--manifest-extra", extra, "-o", outPath);
    assertEqual(rc, 0, out + err);
    const notes = at(loads(out), "notes") as string[];
    assertTrue(notes.some((n) => n.includes("app.modle") && n.includes("did you mean app.model")), dumps(notes));
    assertIn("app.modle", err);
    const flagged = notes.filter((n) => n.includes("not a key evalup run-cases records"));
    assertEqual(flagged.length, 3, dumps(notes));
    const joined = flagged.join("\n");
    assertIn("did you mean 'prompt_snapshot_hashes'", joined);
    assertIn("app.model", joined);
    assertIn("environment.kind", joined);
    assertNotIn("'temperature'", joined);
    for (const note of flagged) assertIn(note, err);
  });

  test("test_dash_o_prints_the_command_to_run_next", async () => {
    const outPath = join(tmp, "plan.json");
    const [rc, summary] = await plan(["--mode", "regression", "-o", outPath]);
    assertEqual(rc, 0);
    assertEqual(tuple(at(summary, "k"), at(summary, "gate")), tuple(3, "hard"));
    const evalup = join(ROOT, "bin", "evalup");
    assertTrue((at(summary, "run") as string).startsWith(`"${evalup}" run-cases --plan "`), at(summary, "run") as string);
    assertTrue((at(summary, "out") as string).endsWith(at(summary, "run_id") as string));
    assertEqual(at(loads(readText(outPath)), "run_id"), at(summary, "run_id"));
  });

  test("test_targeted_selects_on_unit_or_route_never_on_id", async () => {
    let [rc, p] = await plan(["--mode", "targeted", "--tag", "shifts"]);
    assertEqual(rc, 0);
    assertTrue(at(p, "cases"));
    for (const c of at(p, "cases") as PyDict[]) {
      assertIn("shifts", tuple(get(c, "unit"), get(c.get("expect") as PyDict, "route")));
    }
    [rc, p] = await plan(["--mode", "targeted"]);
    assertEqual(rc, 2);
    assertIn("--tag", at(p, "error"));
  });

  test("a targeted plan names the canaries it leaves out", async () => {
    // F-161: --tag dropped the canaries with `notes: []`. A note only: the plan's bytes are the same but for its id.
    const converted = withCases((cases) => {
      for (const c of cases.slice(0, 2)) c.set("split", ["smoke", "full", "canary"]); // both of unit `shifts`
    });
    const cases = at(loads(readText(converted)), "cases") as PyDict[];
    const [a, b] = cases.map((c) => get(c, "id") as string);
    const planPath = join(tmp, "plan.json");
    const make = async (...argv: string[]): Promise<[string[], string]> => {
      const [rc, out, err] = await runScript("make_plan.py", converted, "--state-dir", state, ...argv, "-o", planPath);
      assertEqual(rc, 0, out + err);
      assertNotIn("leaves out", readText(planPath));
      return [at(loads(out), "notes") as string[], err];
    };
    let [notes, err] = await make("--mode", "targeted", "--tag", "invoices");
    assertEqual(notes, ["this targeted selection (split 'full', tag 'invoices') leaves out 2 of the suite's 2 canary " +
      `case(s): ${a}, ${b}; no canary checks the harness on this run`]);
    assertIn(notes[0], err);
    // Selected with the tag, or a mode that selects by split alone: nothing to say.
    for (const argv of [["--mode", "targeted", "--tag", "shifts"], ["--mode", "smoke"], ["--mode", "regression"]]) {
      [notes, err] = await make(...argv);
      assertEqual(tuple(notes, err), tuple([], ""));
    }
    // --failing-in drops the canary that passed.
    const prior = join(state, "reports", "regression-20260901T120000Z");
    mkdirSync(prior, { recursive: true });
    const version = at(loads(readText(planPath)), "manifest_extra", "dataset_version");
    writeFileSync(join(prior, "manifest.yaml"), dumps(pd({ dataset_version: version, scoring_version: SCORING_VERSION })));
    writeFileSync(join(prior, "verdicts.jsonl"), dumps(pd({ case_id: a, verdict: "fail" })) + "\n" +
      dumps(pd({ case_id: b, verdict: "pass" })) + "\n");
    [notes] = await make("--mode", "targeted", "--tag", "shifts", "--failing-in", prior);
    assertEqual(notes, ["this targeted selection (split 'full', tag 'shifts', --failing-in) leaves out 1 of the " +
      `suite's 2 canary case(s): ${b}; 1 selected`]);
    // The plan's bytes do not know of the canaries left out: the same suite without the tag gives the same plan.
    const runId = ["--run-id", "targeted-20260901T120000Z"];
    await make("--mode", "targeted", "--tag", "invoices", ...runId);
    const tagged = readText(planPath);
    const plain = withCases((all) => {
      for (const c of all.slice(0, 2)) c.set("split", ["smoke", "full"]);
    });
    const [rc, out] = await runScript("make_plan.py", plain, "--state-dir", state, "--mode", "targeted", "--tag",
      "invoices", ...runId, "-o", planPath);
    assertEqual([rc, at(loads(out), "notes")], [0, []]);
    assertEqual(readText(planPath), tagged);
    // A case tagged both canary and holdout is sealed: its id is not named.
    const sealedToo = withCases((all) => {
      (all[0] as PyDict).set("split", ["full", "canary", "holdout"]);
    });
    const [, sealedOut, sealedErr] = await runScript("make_plan.py", sealedToo, "--state-dir", state, "--mode", "targeted",
      "--tag", "invoices", ...runId, "-o", planPath);
    assertNotIn(a, sealedOut + sealedErr);
  });

  test("test_holdout_gets_the_ledger_and_regression_does_not", async () => {
    const converted = withCases((cases) => {
      (cases[0] as PyDict).set("split", ["holdout"]);
    });
    let [rc, p] = await plan(["--mode", "holdout"], converted);
    assertEqual(rc, 0);
    assertEqual((at(p, "cases") as JsonValue[]).length, 1);
    assertEqual(at(p, "gate"), "decision");
    assertEqual(at(p, "paths", "holdout_ledger"), "datasets/holdout-looks.jsonl");
    [rc, p] = await plan(["--mode", "regression"], converted);
    assertEqual((at(p, "cases") as JsonValue[]).length, 5); // the sealed one is out
    assertIsNone(at(p, "paths", "holdout_ledger"));
    // --holdout-ledger overrides the default path (#20).
    [rc, p] = await plan(["--mode", "holdout", "--holdout-ledger", "elsewhere/looks.jsonl"], converted);
    assertEqual(rc, 0);
    assertEqual(at(p, "paths", "holdout_ledger"), "elsewhere/looks.jsonl");
  });

  test("test_run_id_is_taken_as_given_and_its_shape_is_checked", async () => {
    // #20: --run-id names the run directory; a malformed one would break run_history's timestamp ordering, so it is
    // refused.
    let [rc, p] = await plan(["--mode", "smoke", "--run-id", "smoke-20261119T120000Z"]);
    assertEqual(rc, 0);
    assertEqual(at(p, "run_id"), "smoke-20261119T120000Z");
    let payload: JsonValue;
    [rc, payload] = await plan(["--mode", "smoke", "--run-id", "my-run"]);
    assertEqual(rc, 2);
    assertIn("--run-id must match", at(payload, "error"));
    // #173: kept strict, and the error says why.
    for (const reader of ["evalup run-cases", "evalup gate --latest", "evalup judge-run"]) assertIn(reader, at(payload, "error"));
    void p;
  });

  test("test_judge_calibration_defaults_to_the_sidecar_when_it_exists", async () => {
    // #20: the judged gate's sidecar path (runner-contract SS5.4).
    let [rc, p] = await plan(["--mode", "regression"]);
    assertIsNone(at(p, "paths", "judge_calibration"));
    mkdirSync(join(state, "judge"));
    writeFileSync(join(state, "judge", "calibration.json"), "{}");
    [rc, p] = await plan(["--mode", "regression"]);
    assertEqual(at(p, "paths", "judge_calibration"), "judge/calibration.json");
    [rc, p] = await plan(["--mode", "regression", "--judge-calibration", "judge/other.json"]);
    assertEqual(rc, 0);
    assertEqual(at(p, "paths", "judge_calibration"), "judge/other.json");
  });

  test("test_dataset_version_overrides_the_manifest", async () => {
    // #20: the version the run is labelled with, which baselines and --failing-in compare against.
    let [rc, p] = await plan(["--mode", "smoke"]);
    assertEqual(at(p, "manifest_extra", "dataset_version"), 1);
    [rc, p] = await plan(["--mode", "smoke", "--dataset-version", "7"]);
    assertEqual(rc, 0);
    assertEqual(at(p, "manifest_extra", "dataset_version"), 7);
  });

  test("test_layer_disables_the_others_with_a_reason", async () => {
    const [rc, p] = await plan(["--mode", "smoke", "--layer", "routing"]);
    assertEqual(rc, 0);
    for (const [name, body] of items(at(p, "capability_matrix") as PyDict)) {
      if (name !== "routing") assertEqual(body, { enabled: false, blocked_by: "--layer routing" });
    }
  });

  test("test_layer_takes_the_runners_name_for_a_matrix_key", async () => {
    // A report row reads `answer`; the profile spells its capability `answer_quality`. `--layer answer` used to die
    // on the difference.
    await subTests((s) => `[${s}]`, ["answer", "rules", "judged", "answer_quality"], async (spelling) => {
      const [rc, p] = await plan(["--mode", "smoke", "--layer", spelling]);
      assertEqual(rc, 0, dumps(p));
      const matrix = at(p, "capability_matrix") as PyDict;
      assertIs(at(matrix, "answer_quality", "enabled"), true);
      for (const [name, body] of items(matrix)) {
        if (name !== "answer_quality") assertEqual(body, { enabled: false, blocked_by: `--layer ${spelling}` });
      }
    });
  });

  test("test_layer_names_the_canary_it_leaves_unscored", async () => {
    // A canary that asserts only a layer --layer just disabled rolls up `unscored`, and gate then reports the
    // harness as not verified. It is a fact about the plan, so the plan step says it.
    const oneCanary = (cases: PyDict[]): void => {
      const c = cases[0] as PyDict;
      c.set("split", ["smoke", "full", "canary"]);
      c.set("expect", pd({ http: { status: 200 }, answer: { must_contain: ["x"] } }) as JsonValue);
    };
    const converted = withCases(oneCanary);
    const canaryId = at(loads(readText(converted)), "cases", 0, "id") as string;
    const planPath = join(tmp, "plan.json");
    let [rc, out, err] = await runScript("make_plan.py", converted, "--state-dir", state, "--mode", "smoke",
      "--layer", "routing", "-o", planPath);
    assertEqual(rc, 0, out + err);
    const notes = at(loads(out), "notes") as string[];
    assertEqual(notes.length, 1, dumps(notes));
    assertIn(`leaves canary ${canaryId} with no enabled layer`, notes[0]);
    assertIn(notes[0], err);
    // Kept: the canary's own layer is the one that stays on.
    [rc, out, err] = await runScript("make_plan.py", converted, "--state-dir", state, "--mode", "smoke",
      "--layer", "answer", "-o", planPath);
    assertEqual(tuple(rc, at(loads(out), "notes"), err), tuple(0, [], ""));

    // "Asserts" is the linter's notion: an empty `answer: {}` asserts nothing, so this canary rests on routing alone.
    const emptyAnswer = (cases: PyDict[]): void => {
      oneCanary(cases);
      (cases[0] as PyDict).set("expect", pd({ route: "billing", answer: {} }) as JsonValue);
    };
    [rc, out, err] = await runScript("make_plan.py", withCases(emptyAnswer), "--state-dir", state, "--mode", "smoke",
      "--layer", "answer", "-o", planPath);
    assertEqual(rc, 0, out + err);
    assertEqual((at(loads(out), "notes") as JsonValue[]).length, 1, out);
  });

  test("test_what_it_refuses", async () => {
    const noSmoke = (cases: PyDict[]): void => {
      for (const c of cases) c.set("split", ["full"]);
    };
    const cases: [string, string[], string, string | null][] = [
      ["full is removed", ["--mode", "full"], "evalup make-plan --mode regression (", null],
      ["unknown mode", ["--mode", "nightly"], "--mode", null],
      ["k under smoke", ["--mode", "smoke", "--k", "3"], "--k", null],
      ["unknown layer", ["--mode", "smoke", "--layer", "vibes"], "capability matrix", null],
      ["a row no matrix key switches", ["--mode", "smoke", "--layer", "http"], "not a capability", null],
      ["the other one", ["--mode", "smoke", "--layer", "loops"], "whenever a trace is collected", null],
      ["tag outside targeted", ["--mode", "smoke", "--tag", "x"], "targeted", null],
      ["nothing selected", ["--mode", "smoke"], "no case selected", withCases(noSmoke)],
      ["not a converted document", ["--mode", "smoke"], "cases", join(QUICKSTART, "plan.template.json")],
    ];
    await subTests(([label]) => `[${label}]`, cases, async ([, argv, needle, converted]) => {
      const [rc, payload] = await plan(argv, converted);
      assertEqual(rc, 2, dumps(payload));
      assertIn(needle, at(payload, "error"));
    });
  });
});

describe("TestConvertSuiteSelfCheck", () => {
  // #11: /evalup:start and the README's install check run --self-check. convert_suite reads YAML with its own reader
  // (scripts/_yaml11.ts), so since 0.4.0 the answer needs no PyYAML and never starts uv: it says ok and names the Bun
  // it runs on (docs/python-differences.md).
  const fx = tempDir();

  async function selfCheck(path: string, extraEnv: Record<string, string> = {}): Promise<[number, string, string]> {
    const proc = await run([...cli("convert_suite"), "--self-check"],
      { timeoutS: 60, env: { PATH: path, ...extraEnv } });
    return [proc.code, proc.stdout, proc.stderr];
  }

  /** A `uv` on PATH that logs its argv: the Python's fallback started it to fetch PyYAML. */
  function fakeUv(): [string, string] {
    const binDir = join(fx.tmp, "bin");
    mkdirSync(binDir, { recursive: true });
    const log = join(fx.tmp, "uv.log");
    const uv = join(binDir, "uv");
    writeFileSync(uv, `#!/bin/sh\necho "$@" >> "${log}"\nexit 1\n`);
    chmodSync(uv, 0o755);
    return [binDir, log];
  }

  function isExecutable(path: string): boolean {
    try {
      accessSync(path, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  function assertAnswer([rc, out, err]: [number, string, string]): void {
    assertEqual(rc, 0, out + err);
    const doc = loads(out) as PyDict;
    assertEqual(keys(doc), ["ok", "pyyaml", "python"]);
    assertEqual(tuple(at(doc, "ok"), at(doc, "pyyaml")), tuple(true, "_yaml11"));
    assertTrue(isAbsolute(at(doc, "python") as string), dumps(doc));
    assertTrue(isExecutable(at(doc, "python") as string), dumps(doc));
    assertEqual(err, "");
  }

  test("test_it_says_ok_and_names_the_bun_it_runs_on", async () => {
    assertAnswer(await selfCheck(join(fx.tmp, "no-bin")));
  });

  test("test_it_never_starts_uv", async () => {
    const envs: Record<string, string>[] = [{}, { EVALUP_NO_UV: "1" }, { EVALUP_PYYAML_VIA_UV: "1" }];
    await subTests((e) => `env=${pyRepr(pd(e))}`, envs, async (extra) => {
      const [path, log] = fakeUv();
      assertAnswer(await selfCheck(path, extra));
      assertFalse(existsSync(log));
    });
  });

  test("test_no_state_dir_and_no_self_check_is_a_usage_error", async () => {
    const [rc, , err] = await runScript("convert_suite.py");
    assertEqual(rc, 2);
    assertIn("--self-check", err);
  });
});

describe("TestConvertSuite", () => {
  const fx = tempDir();

  function state(): string {
    const s = join(fx.tmp, "state");
    cpSync(join(QUICKSTART, ".evalup"), s, { recursive: true, errorOnExist: true, force: false });
    return s;
  }

  const SPLIT_ARGS = (split: string): string[] => [
    "--cases", join(split, "suite.json"), "--capabilities", join(split, "capabilities.json"),
  ];

  test("test_it_reproduces_the_committed_conversion_exactly", async () => {
    // converted.json was maintained by a README one-liner; this script is that step, owned. Same cases, same order,
    // same adapter, same matrix.
    const [rc, out, err] = await runScript("convert_suite.py", state());
    assertEqual(rc, 0, err);
    const neu = loads(out);
    const committed = loads(readText(join(QUICKSTART, "converted.json")));
    for (const key of ["adapter", "capability_matrix", "profile", "cases", "rubrics"]) {
      assertEqual(at(neu, key), at(committed, key), key);
    }
    assertEqual(sortedStrs(keys(at(neu, "sources") as PyDict)),
      (at(committed, "cases") as JsonValue[]).map((c) => at(c, "id")));
  });

  test("test_the_split_dir_feeds_the_linter_clean", async () => {
    const split = join(fx.tmp, "split");
    let [rc, out, err] = await runScript("convert_suite.py", state(), "-o", join(fx.tmp, "c.json"),
      "--split-dir", split);
    assertEqual(rc, 0, err);
    [rc, out, err] = await runScript("validate_cases.py", "--strict", ...SPLIT_ARGS(split),
      "--adapter", join(split, "adapter.json"), "--profile", join(split, "profile.json"),
      "--rubrics", join(split, "rubrics.json"));
    assertEqual(rc, 0, out + err);
    // Zero findings includes #38's schema_version on every state file.
    assertEqual(at(loads(out), "findings"), []);
  });

  test("test_rubrics_convert_with_their_sha256_and_lint_clean", async () => {
    // docs/judge-run.md SS2/SS5: rubric frontmatter goes through this script, the one with a YAML parser, for the
    // linter and the pass.
    const s = state();
    const split = join(fx.tmp, "split");
    let [rc, out, err] = await runScript("convert_suite.py", s, "-o", join(fx.tmp, "c.json"), "--split-dir", split);
    assertEqual(rc, 0, err);
    const rubrics = loads(readText(join(split, "rubrics.json")));
    const entry = at(rubrics, "rubrics", 0);
    const raw = readFileSync(join(s, "rubrics", "grounded-answer.md"));
    assertEqual(at(entry, "file"), "rubrics/grounded-answer.md");
    assertEqual(at(entry, "sha256"), createHash("sha256").update(raw).digest("hex"));
    assertEqual(at(entry, "frontmatter", "form"), "criteria");
    [rc, out, err] = await runScript("convert_suite.py", "--rubrics-dir", join(s, "rubrics"));
    assertEqual(tuple(rc, loads(out)), tuple(0, rubrics), err);
    [rc, out, err] = await runScript("validate_cases.py", "--strict", ...SPLIT_ARGS(split),
      "--profile", join(split, "profile.json"), "--rubrics", join(split, "rubrics.json"));
    assertEqual(rc, 0, out + err);
    assertEqual(at(loads(out), "findings"), []);
  });

  test("test_a_rubric_without_frontmatter_is_exit_2", async () => {
    const s = state();
    writeFileSync(join(s, "rubrics", "broken.md"), "no frontmatter\n");
    const [rc, out] = await runScript("convert_suite.py", "--rubrics-dir", join(s, "rubrics"));
    assertEqual(rc, 2);
    assertIn("no frontmatter", errorOf(out));
  });

  test("test_no_rubrics_folder_adds_no_key", async () => {
    const s = state();
    rmSync(join(s, "rubrics"), { recursive: true });
    const [rc, out, err] = await runScript("convert_suite.py", s, "--split-dir", join(fx.tmp, "split"));
    assertEqual(rc, 0, err);
    assertNotIn("rubrics", loads(out));
    assertFalse(existsSync(join(fx.tmp, "split", "rubrics.json")));
  });

  test("test_a_state_with_no_case_file_is_refused", async () => {
    const s = state();
    rmSync(join(s, "datasets"), { recursive: true });
    const [rc, out] = await runScript("convert_suite.py", s);
    assertEqual(rc, 2);
    assertIn("no case files", errorOf(out));
  });

  test("test_a_state_with_only_simulations_converts_with_no_cases", async () => {
    // #192: a first session that only simulated has no datasets/; sim_replay plan reads this document. Its empty
    // suite still runs nothing: make_plan selects no case.
    const s = state();
    rmSync(join(s, "datasets"), { recursive: true });
    mkdirSync(join(s, "simulations"));
    let [rc, out, err] = await runScript("convert_suite.py", s, "--split-dir", join(fx.tmp, "split"));
    assertEqual(rc, 0, out + err);
    assertIn("only simulations/", err);
    assertIn("generate writes them", err);
    const doc = loads(out);
    assertEqual(tuple(at(doc, "cases"), at(doc, "sources"), at(doc, "manifest")), tuple([], {}, null));
    const full = loads((await runScript("convert_suite.py", join(QUICKSTART, ".evalup")))[1]);
    for (const key of ["adapter", "capability_matrix", "scoring", "profile"]) {
      assertEqual(at(doc, key), at(full, key), key);
    }
    assertEqual(loads(readText(join(fx.tmp, "split", "suite.json"))), []);
    const path = join(fx.tmp, "c.json");
    writeFileSync(path, out);
    [rc, out, err] = await runScript("make_plan.py", path, "--mode", "smoke", "--state-dir", s,
      "-o", join(fx.tmp, "plan.json"));
    assertEqual(rc, 2, out + err);
    assertIn("no case selected", out + err);
  });

  test("test_templates_alone_beside_simulations_are_no_cases", async () => {
    const s = state();
    rmSync(join(s, "datasets"), { recursive: true });
    mkdirSync(join(s, "datasets", "templates"), { recursive: true });
    writeFileSync(join(s, "datasets", "templates", "t-1.yaml"), "id: t-1\n");
    let [rc, out, err] = await runScript("convert_suite.py", s);
    assertEqual(rc, 2);
    mkdirSync(join(s, "simulations"));
    [rc, out, err] = await runScript("convert_suite.py", s);
    assertEqual(tuple(rc, at(loads(out), "cases")), tuple(0, []), err);
  });

  test("test_judge_run_plan_reads_a_rubrics_directory", async () => {
    const s = state();
    const runDir = join(fx.tmp, "reports", "smoke-20261121T100000Z");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "manifest.yaml"), dumps(pd({ run_id: basename(runDir), mode: "smoke", cases: [], environment_kind: "mocked" })));
    const [rc, out, err] = await runScript("judge_run.py", "plan", runDir, "--rubrics", join(s, "rubrics"));
    assertEqual(rc, 0, out + err);
  });

  test("test_output_parent_is_created_like_split_dir", async () => {
    // F-161 (user test round 2): `-o <dir>/converted.json` exited 2 on a missing <dir> while `--split-dir` creates
    // its own.
    const out = join(fx.tmp, "new", "deeper", "converted.json");
    const [rc, , err] = await runScript("convert_suite.py", state(), "-o", out);
    assertEqual(rc, 0, err);
    assertTrue(existsSync(out) && statSync(out).isFile());
  });

  test("test_env_refs_are_left_unresolved", async () => {
    const s = state();
    const adapter = join(s, "adapter.yaml");
    writeFileSync(adapter, readText(adapter) + '\nnote: "${CONVERT_SUITE_SECRET}"\n');
    const [rc, out, err] = await runScript("convert_suite.py", s);
    assertEqual(rc, 0, err);
    assertEqual(at(loads(out), "adapter", "note"), "${CONVERT_SUITE_SECRET}");
  });

  test("test_a_duplicate_key_is_an_error_not_the_last_value", async () => {
    const s = state();
    writeFileSync(join(s, "datasets", "dup.yaml"), "id: c-aaaa0001\nsplit: [full]\nid: c-aaaa0002\n");
    const [rc, out, err] = await runScript("convert_suite.py", s);
    assertEqual(rc, 2, err);
    const error = errorOf(out);
    assertIn("dup.yaml: a duplicate key at line 3", error);
    assertNotIn("c-aaaa000", error);
  });

  test("test_a_case_files_parse_error_withholds_its_text", async () => {
    // A case can be sealed, and the parser quotes the line: the error names the file and the place only (as
    // --templates does).
    const s = state();
    writeFileSync(join(s, "datasets", "broken.yaml"), 'id: c-aaaa0001\nnotes: "SEALED-MARKER\n');
    let [rc, out] = await runScript("convert_suite.py", s);
    assertEqual(rc, 2);
    const error = errorOf(out);
    assertIn("broken.yaml: not valid YAML at line", error);
    assertNotIn("SEALED-MARKER", error);
    writeFileSync(join(s, "adapter.yaml"), 'a: "ADAPTER-TEXT\n');
    [rc, out] = await runScript("convert_suite.py", s);
    // The adapter's is said without the line, which could hold a secret.
    assertIn("adapter.yaml: not valid YAML at line", errorOf(out));
    assertNotIn("ADAPTER-TEXT", errorOf(out));
  });

  test("test_one_id_in_two_files_is_an_error", async () => {
    const s = state();
    const first = sortedStrs(readdirSync(join(s, "datasets")).filter((n) => n.startsWith("c-") && n.endsWith(".yaml")))[0];
    if (first === undefined) throw new Error("list index out of range");
    mkdirSync(join(s, "datasets", "nested"));
    copyFileSync(join(s, "datasets", first), join(s, "datasets", "nested", "copy.yaml"));
    const [rc, out] = await runScript("convert_suite.py", s);
    assertEqual(rc, 2);
    assertIn("is in both", errorOf(out));
  });

  test("test_the_manifest_and_templates_are_not_cases", async () => {
    const s = state();
    writeFileSync(join(s, "datasets", "dataset.yaml"), "dataset_version: 3\nas_of: 2026-09-01\n");
    mkdirSync(join(s, "datasets", "templates"));
    writeFileSync(join(s, "datasets", "templates", "t.yaml"), "dimensions: [a]\n");
    const [rc, out, err] = await runScript("convert_suite.py", s);
    assertEqual(rc, 0, err);
    const doc = loads(out);
    assertEqual((at(doc, "cases") as JsonValue[]).length, 6);
    // A YAML date is written as the ISO string the file spelled.
    assertEqual(at(doc, "manifest"), { dataset_version: 3, as_of: "2026-09-01" });
  });

  // -- #310: unquoted text in expect.args that YAML 1.1 reads as another value

  const REWRITTEN = "warning: unquoted text in a case's expected `args`";

  /** Convert the quickstart with one more case, `body` under its expect.args.find; its args, and stderr. */
  const convertArgs = async (body: string): Promise<[JsonValue, string]> => {
    const s = state();
    writeFileSync(join(s, "datasets", "args.yaml"), `id: c-0args\nexpect:\n  args:\n    find:\n${body}`);
    const [rc, out, err] = await runScript("convert_suite.py", s);
    assertEqual(rc, 0, out + err);
    const case_ = (at(loads(out), "cases") as JsonValue[]).find((c) => at(c, "id") === "c-0args") as JsonValue;
    return [at(case_, "expect", "args", "find"), err];
  };

  test("test_an_unquoted_value_yaml_changes_in_args_is_warned_about", async () => {
    const cases: [string, JsonValue, string][] = [
      ["02134", 1116, "base 8"], ["-010", -8, "base 8"], ["007.5", 7.5, "base 8"],
      ["NO", false, "true or false"], ["yes", true, "true or false"], ["Off", false, "true or false"],
      ["12:30", 750, "base 60"], ["0x1F", 31, "0x or 0b"], ["1_000", 1000, "the _"],
      ["+15551234", 15551234, "the +"],
      ["2026-09-01T10:00:00Z", "2026-09-01T10:00:00+00:00", "date with a time"],
      ["2026-09-01 10:00:00", "2026-09-01T10:00:00", "date with a time"],
    ];
    const [args, err] = await convertArgs(cases.map(([text], i) => `      v${i}: ${text}\n`).join(""));
    assertIn(REWRITTEN, err);
    const lines = splitlines(err);
    cases.forEach(([text, value, how], i) => {
      assertEqual(at(args, `v${i}`), value, text);
      const place = new RegExp(`args\\.yaml:${5 + i}:${i < 10 ? 11 : 12}\\b`);
      assertEqual(lines.filter((ln) => ln.includes(how) && place.test(ln)).length, 1, `${text}\n${err}`);
      // A case can be sealed: its text is never quoted.
      if (text.length > 3) assertNotIn(text, err);
    });
  });

  test("test_quoted_text_and_ordinary_values_in_args_are_not_warned_about", async () => {
    const [args, err] = await convertArgs([
      `a: "02134"`, "b: 'NO'", "c: 7", "d: -3", "e: 0", "f: 0.5", "g: 1.10", "h: 1.5e+3", "i: true", "j: FALSE",
      "k: null", "l: ~", "m: 2026-09-01", "n: 2026-09-01T10:00:00", "o: from_tool_result", "p: 089", "q: 1e3",
      "r: !!int 010", "s: |\n        02134", "t: [1, 'on', {u: north}]", "w: Norway", "x: 4111111111111111111",
    ].map((line) => `      ${line}\n`).join(""));
    assertEqual(err, "");
    assertEqual(tuple(at(args, "a"), at(args, "b"), at(args, "m"), at(args, "p"), at(args, "q"), at(args, "r")),
      tuple("02134", "NO", "2026-09-01", "089", "1e3", 8));
  });

  test("test_nested_args_names_and_every_turn_are_checked_and_the_rest_of_the_case_is_not", async () => {
    const s = state();
    writeFileSync(join(s, "datasets", "deep.yaml"), [
      "id: c-0deep", // 1
      "zip: 02134",
      "base: &base { zip: 02134 }", // 3: an alias in args leads here
      "input:",
      "  turns:",
      "    - user: a",
      "      expect: { args: { find: { zip: 02135 } }, result: { scalar: 010 } }", // 7
      "every_turn: { args: { find: { list: [a, { deep: NO }] } } }", // 8
      "expect:",
      "  args:",
      "    find: { zip: '02134', on: x, from: *base, again: [&one off, *one] }", // 11
      "",
    ].join("\n"));
    const [rc, out, err] = await runScript("convert_suite.py", s);
    assertEqual(rc, 0, out + err);
    const places = (err.match(/deep\.yaml:\d+:\d+/g) ?? []).map((p) => p.slice("deep.yaml:".length));
    assertEqual(sortedStrs(places), sortedStrs(["3:20", "7:38", "8:49", "11:27", "11:55"]));
  });

  test("test_the_warning_changes_no_output_and_long_lists_are_cut", async () => {
    const s = state();
    const file = join(s, "datasets", "args.yaml");
    const body = (zip: string): string => `id: c-0args\nexpect:\n  args:\n    find:\n` +
      Array.from({ length: 23 }, (_, i) => `      z${i}: ${zip}\n`).join("");
    writeFileSync(file, body("02134"));
    const [, warned, err] = await runScript("convert_suite.py", s);
    assertIn("args.yaml:24:12 and 3 more", err);
    writeFileSync(file, body("1116"));
    const [, plain, quiet] = await runScript("convert_suite.py", s);
    assertEqual(quiet, "");
    assertEqual(warned, plain);
  });

  // -- #327: ids that differ by letter case, what the walk reads, and what a failure leaves behind

  const caseText = (id: string): string => `id: ${id}\nsplit: [full]\n`;
  const idsOf = (out: string): JsonValue[] => (at(loads(out), "cases") as JsonValue[]).map((c) => at(c, "id"));

  test("test_ids_that_differ_only_by_letter_case_are_refused", async () => {
    const s = state();
    writeFileSync(join(s, "datasets", "one.yaml"), caseText("c-Refund-1"));
    writeFileSync(join(s, "datasets", "two.yaml"), caseText("c-refund-2"));
    let [rc, out, err] = await runScript("convert_suite.py", s);
    assertEqual(rc, 0, out + err);
    assertEqual(err, "");
    writeFileSync(join(s, "datasets", "two.yaml"), caseText("c-refund-1"));
    [rc, out, err] = await runScript("convert_suite.py", s);
    assertEqual(rc, 2, out + err);
    const error = errorOf(out);
    for (const part of ["'c-Refund-1' (datasets/one.yaml)", "'c-refund-1' (datasets/two.yaml)", "letter case"]) {
      assertIn(part, error);
    }
  });

  test("test_upper_case_suffixes_are_read_and_the_manifest_stays_no_case", async () => {
    const s = state();
    writeFileSync(join(s, "datasets", "one.YAML"), caseText("c-upper-1"));
    writeFileSync(join(s, "datasets", "two.Yml"), caseText("c-upper-2"));
    rmSync(join(s, "datasets", "dataset.yaml"), { force: true });
    writeFileSync(join(s, "datasets", "dataset.YAML"), "dataset_version: 3\n");
    const [rc, out, err] = await runScript("convert_suite.py", s);
    assertEqual(rc, 0, out + err);
    assertEqual(idsOf(out).length, 8);
    assertIn("c-upper-1", idsOf(out));
    assertIn("c-upper-2", idsOf(out));
    // Where letter case counts, the misnamed manifest is said, not dropped in silence.
    if (at(loads(out), "manifest") === null) assertIn("name it dataset.yaml", err);
  });

  test("test_hidden_files_and_folders_are_not_read_and_are_named", async () => {
    const s = state();
    writeFileSync(join(s, "datasets", "._one.yaml"), "\0 not yaml");
    writeFileSync(join(s, "datasets", ".DS_Store"), "x");
    mkdirSync(join(s, "datasets", ".trash"));
    writeFileSync(join(s, "datasets", ".trash", "old.yaml"), caseText("c-old"));
    writeFileSync(join(s, "rubrics", "._grounded-answer.md"), "x");
    const [rc, out, err] = await runScript("convert_suite.py", s);
    assertEqual(rc, 0, out + err);
    assertEqual(idsOf(out).length, 6);
    assertEqual((at(loads(out), "rubrics") as JsonValue[]).length, 1);
    for (const name of ["._one.yaml", ".trash", "._grounded-answer.md"]) assertIn(name, err);
    assertNotIn(".DS_Store", err);
  });

  test("test_a_linked_folder_is_read_once_and_a_loop_ends", async () => {
    const s = state();
    const datasets = join(s, "datasets");
    const shared = join(fx.tmp, "shared");
    mkdirSync(join(shared, "deep", "templates"), { recursive: true });
    writeFileSync(join(shared, "deep", "one.yaml"), caseText("c-shared-1"));
    writeFileSync(join(shared, "deep", "templates", "t.yaml"), "dimensions: [a]\n");
    mkdirSync(join(datasets, "real"));
    writeFileSync(join(datasets, "real", "two.yaml"), caseText("c-real-2"));
    mkdirSync(join(datasets, "templates"));
    writeFileSync(join(datasets, "templates", "t.yaml"), "dimensions: [a]\n");
    mkdirSync(join(s, "templates"));
    writeFileSync(join(s, "templates", "u.yaml"), "dimensions: [a]\n");
    symlinkSync(shared, join(datasets, "a-shared"));
    symlinkSync(shared, join(datasets, "b-shared-again"));
    symlinkSync("real", join(datasets, "a-alias"));
    symlinkSync("templates", join(datasets, "a-templates"));
    symlinkSync("../templates", join(datasets, "b-templates"));
    symlinkSync(".", join(datasets, "loop"));
    symlinkSync("..", join(datasets, "up"));
    symlinkSync(shared, join(shared, "deep", "back"));
    symlinkSync("nowhere", join(datasets, "gone"));
    // A child first, then the folder that holds it: the child is still read once.
    mkdirSync(join(fx.tmp, "outer", "sub"), { recursive: true });
    writeFileSync(join(fx.tmp, "outer", "sub", "three.yaml"), caseText("c-sub-3"));
    symlinkSync(join(fx.tmp, "outer", "sub"), join(datasets, "m-sub"));
    symlinkSync(join(fx.tmp, "outer"), join(datasets, "n-outer"));
    const [rc, out, err] = await runScript("convert_suite.py", s);
    assertEqual(rc, 0, out + err);
    assertEqual(idsOf(out).length, 9);
    assertEqual(at(loads(out), "sources", "c-shared-1"), "datasets/a-shared/deep/one.yaml");
    assertEqual(at(loads(out), "sources", "c-real-2"), "datasets/real/two.yaml");
    for (const name of ["datasets/loop", "datasets/up", "deep/back", "datasets/gone"]) assertIn(name, err);
  });

  test("test_a_linked_templates_folder_is_listed_and_holds_no_case", async () => {
    const s = state();
    const shared = join(fx.tmp, "shared");
    mkdirSync(shared);
    writeFileSync(join(shared, "t-9.yaml"), "dimensions: [a]\n");
    symlinkSync(shared, join(s, "datasets", "templates"));
    let [rc, out, err] = await runScript("convert_suite.py", s);
    assertEqual(tuple(rc, idsOf(out).length, err), tuple(0, 6, ""));
    [rc, out, err] = await runScript("convert_suite.py", s, "--templates");
    assertEqual(rc, 0, out + err);
    assertEqual((at(loads(out), "templates") as JsonValue[]).map((t) => at(t, "template_id")), ["t-9"]);
  });

  test("test_a_failed_conversion_leaves_no_earlier_suite_to_validate", async () => {
    const s = state();
    const c = join(fx.tmp, "c.json");
    const split = join(fx.tmp, "split");
    const convert = (): Promise<[number, string, string]> =>
      runScript("convert_suite.py", s, "-o", c, "--split-dir", split);
    const adapter = readText(join(s, "adapter.yaml"));
    const profile = readText(join(s, "profile.yaml"));
    const broken: [string, () => void][] = [
      ["a case", () => writeFileSync(join(s, "datasets", "bad.yaml"), "id: [\n")],
      ["the adapter", () => writeFileSync(join(s, "adapter.yaml"), "a: [\n")],
      // Only profile.json carries this key, so it failed after the other files were written.
      ["a value with no JSON form", () => writeFileSync(join(s, "profile.yaml"), profile + "\nx_extra: .nan\n")],
      ["the state folder is gone", () => rmSync(s, { recursive: true })],
    ];
    for (const [label, breakIt] of broken) {
      let [rc, out, err] = await convert();
      assertEqual(tuple(rc, err), tuple(0, ""), label);
      const first = readText(c);
      // A good re-run writes the same again.
      assertEqual((await convert())[0], 0, label);
      assertEqual(readText(c), first, label);
      writeFileSync(join(split, "plan.json"), "{}\n");
      breakIt();
      [rc, out, err] = await convert();
      assertEqual(rc, 2, label + out + err);
      assertIn("was deleted", err, label);
      assertEqual(tuple(existsSync(c), readdirSync(split)), tuple(false, ["plan.json"]), label);
      [rc] = await runScript("validate_cases.py", ...SPLIT_ARGS(split));
      assertEqual(rc, 2, label);
      if (!existsSync(s)) continue;
      rmSync(join(s, "datasets", "bad.yaml"), { force: true });
      writeFileSync(join(s, "adapter.yaml"), adapter);
      writeFileSync(join(s, "profile.yaml"), profile);
    }
  });

  test("test_a_good_conversion_leaves_no_file_whose_source_is_gone", async () => {
    const s = state();
    const c = join(fx.tmp, "c.json");
    const split = join(fx.tmp, "split");
    const convert = (): Promise<[number, string, string]> =>
      runScript("convert_suite.py", s, "-o", c, "--split-dir", split);
    const validate = (): Promise<[number, string, string]> =>
      runScript("validate_cases.py", ...SPLIT_ARGS(split), "--rubrics", join(split, "rubrics.json"));
    const manifest = join(s, "datasets", "dataset.yaml");
    writeFileSync(manifest, "schema_version: 1\ndataset_version: 3\nshare: 1.0\nmade: 2026-01-02\nname: \"é\"\n");
    const both = ["manifest.json", "rubrics.json"];
    const left = (): string[] => both.filter((name) => existsSync(join(split, name)));

    // With the sources there, a re-run keeps and rewrites both, and says nothing.
    for (let i = 0; i < 2; i++) {
      const [rc, out, err] = await convert();
      assertEqual(tuple(rc, err, left()), tuple(0, "", both), out);
    }
    assertEqual((await validate())[0], 0);

    // One source gone takes its own file only.
    rmSync(manifest);
    let [rc, out, err] = await convert();
    assertEqual(tuple(rc, left()), tuple(0, ["rubrics.json"]), out + err);
    assertIn("note: deleted " + join(split, "manifest.json"), err);
    assertNotIn("rubrics.json", err);

    rmSync(join(s, "rubrics"), { recursive: true });
    [rc, out, err] = await convert();
    assertEqual(tuple(rc, left()), tuple(0, []), out + err);
    assertIn("note: deleted " + join(split, "rubrics.json"), err);
    assertEqual((await validate())[0], 2);
    [rc, out, err] = await convert();
    assertEqual(tuple(rc, err), tuple(0, ""), out);
  });

  test("test_a_good_conversion_never_deletes_a_file_it_cannot_tell_is_its_own", async () => {
    const s = state();
    const c = join(fx.tmp, "c.json");
    const split = join(fx.tmp, "split");
    const rubrics = join(split, "rubrics.json");
    const convert = (...output: string[]): Promise<[number, string, string]> =>
      runScript("convert_suite.py", s, ...output, "--split-dir", split);
    const stays = async (label: string, path: string, output = ["-o", c]): Promise<void> => {
      const before = readText(path);
      const [rc, out, err] = await convert(...output);
      assertEqual(tuple(rc, readText(path)), tuple(0, before), label + out + err);
      assertIn("warning: " + path, err, label);
      assertNotIn("deleted", err, label);
    };
    assertEqual((await convert("-o", c))[0], 0);
    const kept = join(fx.tmp, "elsewhere");
    cpSync(join(s, "rubrics"), kept, { recursive: true });
    rmSync(join(s, "rubrics"), { recursive: true });

    // No earlier document to tell by.
    await stays("no -o", rubrics, []);
    await stays("another -o", rubrics, ["-o", join(fx.tmp, "other.json")]);
    // The earlier document is there, but the file was edited since.
    writeFileSync(rubrics, readText(rubrics) + "\n");
    await stays("edited", rubrics);
    // The route validate-cases names for rubrics kept elsewhere.
    assertEqual((await runScript("convert_suite.py", "--rubrics-dir", kept, "-o", rubrics))[0], 0);
    await stays("--rubrics-dir", rubrics);
    writeFileSync(join(split, "manifest.json"), '{"dataset_version": 9}\n');
    await stays("a manifest of the user's", join(split, "manifest.json"));

    // The document itself, under one of the names, is no leftover.
    rmSync(join(split, "manifest.json"));
    rmSync(rubrics);
    for (let i = 0; i < 2; i++) {
      const [rc, out, err] = await convert("-o", rubrics);
      assertEqual(tuple(rc, err), tuple(0, ""), out);
      assertTrue((loads(readText(rubrics)) as PyDict).has("cases"));
    }
  });

  test("test_an_earlier_document_that_cannot_be_written_back_fails_no_conversion", async () => {
    const s = state();
    const c = join(fx.tmp, "c.json");
    const split = join(fx.tmp, "split");
    const manifest = join(s, "datasets", "dataset.yaml");
    writeFileSync(manifest, "schema_version: 1\ndataset_version: 3\n");
    const args = [s, "-o", c, "--split-dir", split];
    assertEqual((await runScript("convert_suite.py", ...args))[0], 0);
    rmSync(manifest);
    const text = readText(c);
    assertIn('"dataset_version": 3', text);
    writeFileSync(c, text.replace('"dataset_version": 3', '"dataset_version": 1e999'));
    const [rc, out, err] = await runScript("convert_suite.py", ...args);
    assertEqual(rc, 0, out + err);
    assertIn("warning: " + join(split, "manifest.json"), err);
    assertTrue(existsSync(c) && existsSync(join(split, "manifest.json")));
  });

  test("test_moved_rubrics_converted_alone_are_deleted_once_and_the_note_says_how_to_write_them_again", async () => {
    // Known limit: `--rubrics-dir` on the same rubrics, moved, writes the very text the conversion did.
    const s = state();
    const split = join(fx.tmp, "split");
    const rubrics = join(split, "rubrics.json");
    const convert = (): Promise<[number, string, string]> =>
      runScript("convert_suite.py", s, "-o", join(fx.tmp, "c.json"), "--split-dir", split);
    const moved = join(fx.tmp, "k", "rubrics");
    const alone = (): Promise<[number, string, string]> =>
      runScript("convert_suite.py", "--rubrics-dir", moved, "-o", rubrics);
    assertEqual((await convert())[0], 0);
    cpSync(join(s, "rubrics"), moved, { recursive: true });
    rmSync(join(s, "rubrics"), { recursive: true });
    assertEqual((await alone())[0], 0);
    const text = readText(rubrics);
    let [rc, out, err] = await convert();
    assertEqual(tuple(rc, existsSync(rubrics)), tuple(0, false), out + err);
    assertIn("note: deleted " + rubrics, err);
    assertIn("--rubrics-dir DIR -o " + rubrics, err);

    assertEqual((await alone())[0], 0);
    [rc, out, err] = await convert();
    assertEqual(tuple(rc, readText(rubrics)), tuple(0, text), out + err);
    assertIn("warning: " + rubrics, err);
    assertIn("keep it", err);
  });

  test("test_a_good_conversion_deletes_no_linked_file", async () => {
    const s = state();
    const c = join(fx.tmp, "c.json");
    const split = join(fx.tmp, "split");
    const args = [s, "-o", c, "--split-dir", split];
    assertEqual((await runScript("convert_suite.py", ...args))[0], 0);
    rmSync(join(s, "rubrics"), { recursive: true });
    const link = join(split, "rubrics.json");
    const real = join(fx.tmp, "real.json");
    cpSync(link, real);
    rmSync(link);
    symlinkSync(real, link);
    const [rc, out, err] = await runScript("convert_suite.py", ...args);
    assertEqual(rc, 0, out + err);
    assertIn("warning: " + link, err);
    assertTrue(existsSync(link) && existsSync(real));
  });

  test("test_a_linked_templates_folder_beside_its_target_is_listed_once", async () => {
    const s = state();
    mkdirSync(join(s, "templates"));
    writeFileSync(join(s, "templates", "u.yaml"), "dimensions: [a]\n");
    symlinkSync("../templates", join(s, "datasets", "templates"));
    const [rc, out, err] = await runScript("convert_suite.py", s, "--templates");
    assertEqual(rc, 0, out + err);
    assertEqual((at(loads(out), "templates") as JsonValue[]).map((t) => at(t, "file")), ["templates/u.yaml"]);
  });

  test("test_a_failed_conversion_never_waits_on_a_pipe_or_judges_stdout", async () => {
    const s = state();
    writeFileSync(join(s, "datasets", "bad.yaml"), "id: [\n");
    const pipe = join(fx.tmp, "pipe.json");
    assertEqual((await run(["mkfifo", pipe])).code, 0);
    await subTests((p) => p, [pipe, "/dev/stdout"], async (path) => {
      const [rc, out, err] = await runScript("convert_suite.py", s, "-o", path);
      assertEqual(tuple(rc, err), tuple(2, ""), out);
      assertIn("bad.yaml", errorOf(out));
      assertTrue(existsSync(path));
    });
  });

  test("test_a_failed_conversion_never_deletes_a_file_that_is_not_its_own", async () => {
    const s = state();
    writeFileSync(join(s, "datasets", "bad.yaml"), "id: [\n");
    const mine = join(fx.tmp, "mine");
    mkdirSync(mine);
    // Every name it would write, none of it a conversion: the capabilities are not the profile's.
    const files: Record<string, string> = {
      "c.json": '{"cases": []}\n',
      "suite.json": '[{"id": "x"}]\n',
      "capabilities.json": '{"a": 1}\n',
      "adapter.json": "{}\n",
      "profile.json": '{"name": "me"}\n',
      "manifest.json": '{"name": "my-site"}\n',
      "rubrics.json": "not json",
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(mine, name), text);
    let [rc, out, err] = await runScript("convert_suite.py", s, "-o", join(mine, "c.json"), "--split-dir", mine);
    assertEqual(rc, 2, out + err);
    assertNotIn("was deleted", err);
    for (const [name, text] of Object.entries(files)) {
      assertEqual(readText(join(mine, name)), text, name);
      assertIn(name, err);
    }
    // A link is never written through, so what it names is not deleted either.
    rmSync(join(s, "datasets", "bad.yaml"));
    const real = join(fx.tmp, "real.json");
    assertEqual((await runScript("convert_suite.py", s, "-o", real))[0], 0);
    const link = join(fx.tmp, "link.json");
    symlinkSync(real, link);
    [rc, out, err] = await runScript("convert_suite.py", s, "-o", link);
    assertEqual(rc, 2, out + err);
    assertTrue(existsSync(real) && existsSync(link));
  });

  test("test_bad_input_is_the_shared_error_contract", async () => {
    const empty = join(fx.tmp, "empty");
    mkdirSync(empty);
    const broken = state();
    writeFileSync(join(broken, "adapter.yaml"), "a: [unclosed\n");
    await subTests((p) => `path=${pyRepr(basename(p))}`, [join(fx.tmp, "missing"), empty, broken], async (path) => {
      const [rc, out, err] = await runScript("convert_suite.py", path);
      assertEqual(rc, 2, out + err);
      assertIn("error", loads(out));
      assertNotIn("Traceback", err);
    });
  });
});
