// pin_baseline's tests, ported from the Python suite (stage 6): reports/baseline.json is written by a script, never
// by hand (#53). A live session pinned three times in forty minutes by copying manifest fields into a hand-written
// file; one wrong key breaks every later diff silently. TestPinNotes calls scripts/pin_baseline.ts in-process;
// TestPinBaseline starts it as a subprocess.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { type JsonValue, type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { readText, sortedStrs, splitlines } from "../scripts/_pystr.ts";
import { notesFor } from "../scripts/pin_baseline.ts";
import { assertEqual, assertFalse, assertIn, assertIsNone, assertNotIn, assertTrue } from "./support/assert.ts";
import { ROOT, SCRIPTS, bunArgv, cli, run } from "./support/proc.ts";
import { pd } from "./support/runner.ts";
import { at, jd } from "./twins.ts";

describe("TestPinNotes", () => {
  // The notes, without a run on disk: a red run pins, and says so.
  const RESULTS = jd(
    '{"exit_code": 0, "cases": [{"case_id": "c-1", "gating": true, "verdict": "fail", "layers": {"answer": "fail"}}],' +
      ' "summary": {"status": "ok", "n": 1, "passes": 0, "failures": 1, "gating_failures": 1}}',
  );

  test("test_a_closed_gate_is_named", () => {
    const notes = notesFor(
      jd('{"run_id": "regression-20261120T000000Z", "k": 3, "mode": "regression", "dataset_version": 4}'),
      RESULTS,
      null,
      false,
    );
    expect(notes.some((n) => n.includes("gate is CLOSED") && n.includes("c-1"))).toBe(true);
    expect(notes).toContain("later diffs against this baseline need k=3");
    expect(notes.some((n) => n.includes("--k 1"))).toBe(false);
  });

  test("test_an_older_dataset_than_the_replaced_pointer_is_named", () => {
    const notes = notesFor(
      jd('{"run_id": "regression-20261120T000000Z", "k": 3, "mode": "regression", "dataset_version": 2}'),
      RESULTS,
      jd('{"run_id": "regression-20261121T000000Z", "dataset_version": 3}'),
      false,
    );
    expect(notes.some((n) => n.includes("OLDER"))).toBe(true);
  });

  // F-315 (round 3): a case with no pass/fail verdict in the pinned run is in no later diff, so fixing it reads as
  // "no observed difference".
  const MANIFEST = jd('{"run_id": "regression-20261120T000000Z", "k": 3, "mode": "regression", "dataset_version": 4}');
  const unpaired = (verdicts: string[]): string[] =>
    notesFor(MANIFEST, pd({
      exit_code: 0,
      cases: verdicts.map((verdict, i) => ({ case_id: `c-${i + 1}`, gating: true, verdict, layers: {} })),
      summary: { status: "ok", n: verdicts.length, passes: 1, failures: 0, gating_failures: 0 },
    }) as PyDict, null, false).filter((n) => n.includes("no pass or fail verdict"));

  test("test_cases_with_no_verdict_are_named", () => {
    expect(unpaired(["pass", "infra_error", "fail", "infra_incomplete", "unscored", "skipped"])).toEqual([
      "4 case(s) have no pass or fail verdict in this run: c-2 (infra_error); c-4 (infra_incomplete); " +
        "c-5 (unscored); c-6 (skipped) -- a later diff compares only cases that passed or failed in both runs, so " +
        "it cannot show these improve; re-pin once a run scores them",
    ]);
  });

  test("test_no_note_when_every_case_passed_or_failed", () => {
    expect(unpaired(["pass", "fail", "pass"])).toEqual([]);
  });

  test("test_a_long_list_of_cases_with_no_verdict_is_capped", () => {
    const [note] = unpaired(["pass", ...Array.from({ length: 7 }, () => "infra_error")]);
    expect(note).toContain("7 case(s) have no pass or fail verdict in this run: c-2 (infra_error); ");
    expect(note).toContain("; c-6 (infra_error); and 2 more -- a later diff");
    expect(note).not.toContain("c-7");
  });
});

// TestPinBaseline: pin_baseline started as a subprocess, on a copy of the quickstart demo's run relabelled
// `regression`.
const QUICKSTART = join(ROOT, "examples", "quickstart");

async function pin(...argv: string[]): Promise<[number, string, string]> {
  const proc = await run([...cli(join(SCRIPTS, "pin_baseline.py")), ...argv], { timeoutS: 120 });
  return [proc.code, proc.stdout, proc.stderr];
}

describe("TestPinBaseline", () => {
  let demoRun = "";
  let tmp = "";
  let reports = "";
  let runDir = "";
  let pointer = "";

  beforeAll(async () => {
    const proc = await run([...bunArgv(join(QUICKSTART, "demo.ts")), "--keep"], { timeoutS: 120 });
    if (proc.code !== 0) throw new Error(proc.stdout + proc.stderr);
    const line = splitlines(proc.stdout).find((ln) => ln.startsWith("run directory:"));
    if (line === undefined) throw new Error(`no run directory in ${proc.stdout}`);
    demoRun = line.slice(line.indexOf(":") + 1).trim();
  }, 120_000);

  afterAll(() => {
    // cls.demo_run.parents[2], ignore_errors
    if (demoRun !== "") rmSync(dirname(dirname(dirname(demoRun))), { recursive: true, force: true });
  });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-pin-"));
    reports = join(tmp, "reports");
    mkdirSync(reports);
    // The demo is a smoke run; the same tree relabelled `regression` at k=1 is a legal regression pin (an app whose
    // rate limit cannot take k=3) and still passes --verify.
    const runId = basename(demoRun).replace("smoke-", "regression-");
    runDir = join(reports, runId);
    cpSync(demoRun, runDir, { recursive: true });
    for (const name of ["manifest.yaml", "results.json"]) {
      edit(name, (d) => {
        d.set("run_id", runId);
        d.set("mode", "regression");
      });
    }
    pointer = join(reports, "baseline.json");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function edit(name: string, change: (d: PyDict) => void): void {
    const path = join(runDir, name);
    const doc = loads(readText(path)) as PyDict;
    change(doc);
    writeFileSync(path, dumps(doc));
  }

  const notesOf = (out: string): string => (at(loads(out), "notes") as string[]).join(" ");
  const errorOf = (out: string): JsonValue => at(loads(out), "error");

  test("test_pins_from_the_manifest_and_names_k", async () => {
    const [rc, out, err] = await pin(runDir);
    assertEqual(rc, 0, out + err);
    const manifest = loads(readText(join(runDir, "manifest.yaml")));
    const doc = loads(readText(pointer));
    for (const key of ["run_id", "dataset_version", "scoring_version", "k", "mode"]) {
      assertEqual(at(doc, key), at(manifest, key), key);
    }
    assertEqual(at(doc, "schema_version"), 1);
    const notes = notesOf(out);
    assertIn("--k 1", notes);
    assertNotIn("no pass or fail verdict", notes);
    // The umask's mode, not mkstemp's 0600, and no temp file left over.
    const umask = process.umask();
    assertEqual(statSync(pointer).mode & 0o777, 0o666 & ~umask);
    assertEqual(sortedStrs(readdirSync(reports)), ["baseline.json", basename(runDir)]);
  });

  test("a linked reports/, run or pointer is refused, and the temp file is never a planted link", async () => {
    const mine = join(tmp, "mine.json");
    writeFileSync(mine, "mine");
    symlinkSync(mine, pointer);
    assertEqual((await pin(runDir))[0], 2);
    unlinkSync(pointer);
    const linked = join(tmp, "linked");
    symlinkSync(reports, linked);
    const [rc, out] = await pin(join(linked, basename(runDir)));
    assertEqual(rc, 2);
    assertIn("is a symlink", errorOf(out));
    assertEqual(readText(mine), "mine");
    assertFalse(existsSync(pointer));
  });

  test("test_a_smoke_run_is_refused", async () => {
    edit("manifest.yaml", (m) => m.set("mode", "smoke"));
    const [rc, out] = await pin(runDir);
    assertEqual(rc, 2, out);
    assertIn("mode is 'smoke'", errorOf(out));
  });

  test("test_a_scorer_errored_run_is_refused", async () => {
    edit("results.json", (results) => {
      results.set("exit_code", 7);
      (results.get("summary") as PyDict).set("scorer_errors", 1);
    });
    const [rc, out] = await pin(runDir);
    assertEqual(rc, 2, out);
    assertIn("exit 7", errorOf(out));
    assertFalse(existsSync(pointer));
  });

  test("test_a_run_id_that_is_not_the_directory_is_refused", async () => {
    edit("manifest.yaml", (m) => m.set("run_id", "regression-20260101T000000Z"));
    const [rc, out] = await pin(runDir);
    assertEqual(rc, 2, out);
    assertIn("does not match the directory", errorOf(out));
  });

  test("test_a_non_integer_k_is_refused", async () => {
    edit("manifest.yaml", (m) => m.set("k", "3"));
    const [rc, out] = await pin(runDir);
    assertEqual(rc, 2, out);
    assertIn("manifest k is '3'", errorOf(out));
  });

  test("test_a_run_of_another_scoring_version_is_refused_and_told_how_to_re_pin", async () => {
    edit("manifest.yaml", (m) => m.set("scoring_version", 1));
    const [rc, out] = await pin(runDir);
    assertEqual(rc, 2, out);
    assertEqual(errorOf(out), "not pinned: the run is at scoring_version 1 and this evalup scores at 3, so no later run " +
      "could be diffed against it. Runs of two scoring versions never compare: run `regression` again with this evalup, " +
      "without a baseline, then pin it (evalup pin-baseline reports/<run-id>).");
    assertFalse(existsSync(pointer));
  });

  test("test_dot_from_inside_the_run_directory", async () => {
    const proc = await run([...cli(join(SCRIPTS, "pin_baseline.py")), "."], { timeoutS: 120, cwd: runDir });
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    assertTrue(existsSync(pointer));
  });

  test("test_re_pinning_the_same_run_and_an_unreadable_pointer", async () => {
    writeFileSync(pointer, "{not json");
    let [rc, out, err] = await pin(runDir);
    assertEqual(rc, 0, out + err);
    const report = loads(out);
    assertIsNone(at(report, "replaced"));
    assertIn("unreadable", (at(report, "notes") as string[]).join(" "));
    [rc, out] = await pin(runDir);
    assertEqual(rc, 0, out);
    assertIn("already the baseline", notesOf(out));
  });

  test("test_a_running_run_is_refused_and_nothing_is_written", async () => {
    edit("results.json", (r) => (r.get("summary") as PyDict).set("status", "running"));
    const [rc, out] = await pin(runDir);
    assertEqual(rc, 2, out);
    assertIn("'running'", errorOf(out));
    assertFalse(existsSync(pointer));
  });

  test("test_a_missing_artifact_is_refused", async () => {
    unlinkSync(join(runDir, "verdicts.jsonl"));
    const [rc, out] = await pin(runDir);
    assertEqual(rc, 2, out);
    assertIn("--verify", errorOf(out));
    assertFalse(existsSync(pointer));
  });

  test("test_no_results_json_is_refused", async () => {
    unlinkSync(join(runDir, "results.json"));
    const [rc, out] = await pin(runDir);
    assertEqual(rc, 2, out);
    assertFalse(existsSync(pointer));
  });

  test("test_a_holdout_run_is_refused", async () => {
    edit("manifest.yaml", (m) => {
      m.set("mode", "holdout");
      m.set("selecting_split", "holdout");
    });
    const [rc, out] = await pin(runDir);
    assertEqual(rc, 2, out);
    assertIn("holdout run never becomes", errorOf(out));
  });

  test("test_an_ungated_run_needs_the_override", async () => {
    edit("results.json", (results) => {
      for (const row of results.get("cases") as PyDict[]) row.set("gating", false);
    });
    let [rc, out, err] = await pin(runDir);
    assertEqual(rc, 2, out);
    assertIn("no case in this run gates", errorOf(out));
    [rc, out, err] = await pin(runDir, "--allow-ungated");
    assertEqual(rc, 0, out + err);
    assertIn("unreviewed labels", notesOf(out));
  });

  test("test_a_previous_pointer_is_named_when_replaced", async () => {
    writeFileSync(pointer, dumps(pd({
      schema_version: 1, run_id: "regression-20260101T000000Z", dataset_version: 1, scoring_version: 1,
    })));
    const [rc, out, err] = await pin(runDir);
    assertEqual(rc, 0, out + err);
    const report = loads(out);
    assertEqual(at(report, "replaced"), "regression-20260101T000000Z");
    assertIn("replaces baseline", (at(report, "notes") as string[]).join(" "));
    assertEqual(at(loads(readText(pointer)), "run_id"), basename(runDir));
  });

  test("test_not_a_run_directory", async () => {
    const [rc, out] = await pin(tmp);
    assertEqual(rc, 2, out);
    assertIn("manifest.yaml", errorOf(out));
  });
});
