// run_history's tests, ported from the Python suite (stage 6). The longitudinal view (REVIEW SS4.9). The statistics
// are called in-process (TestExactNull, and the in-process halves of TestSeries, TestMetrics and
// TestOutputAndErrors); everything else drives the script as a real subprocess, because argv + stdout JSON + exit
// code is its contract.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { scoringComparison } from "../scripts/_common.ts";
import { JSONDecodeError, type JsonValue, PyDict, PyTuple, dumps, keys, loads, pyEq, pySorted } from "../scripts/_pyjson.ts";
import { type PyFloat, float, toNumber } from "../scripts/_pynum.ts";
import { lower, pyRepr, readText, sortedStrs } from "../scripts/_pystr.ts";
import {
  ArithmeticError,
  HARNESS_VERSION,
  inversionDistribution,
  mannKendallExact,
  number,
  polyDivideExact,
  runIdTime,
  seriesKey,
} from "../scripts/run_history.ts";
import { sealedIdHash } from "../scripts/_unchanged.ts";
import {
  assertEqual,
  assertGreater,
  assertIn,
  assertIsNone,
  assertNotIn,
  assertTrue,
} from "./support/assert.ts";
import { cli, run, useCleanups } from "./support/proc.ts";
import { FakeApp, makePlan, okResponder, pd, update } from "./support/runner.ts";
import { SCRIPTS, at, j, jd } from "./twins.ts";

const big = (xs: number[]): bigint[] => xs.map((x) => BigInt(x));
const num = (x: JsonValue | undefined): number => toNumber(x as number | PyFloat);

describe("TestExactNull", () => {
  test("test_the_null_for_distinct_values_is_the_mahonian_row", () => {
    // Permutations of 5 by inversion count. Textbook, checkable by hand.
    expect(inversionDistribution([1, 1, 1, 1, 1])).toEqual(big([1, 4, 9, 15, 20, 22, 20, 15, 9, 4, 1]));
  });

  test("test_the_null_sums_to_the_number_of_orderings", () => {
    for (const [sizes, total] of [
      [[1, 1, 1], 6],
      [[2, 1], 3],
      [[2, 2], 6],
      [[3, 1, 1], 20],
      [[1, 1, 1, 1, 1, 1], 720],
    ] as [number[], number][]) {
      expect(inversionDistribution(sizes).reduce((s, x) => s + x, 0n)).toBe(BigInt(total));
    }
  });

  test("test_ties_shrink_the_null_instead_of_being_corrected_for", () => {
    // aab/aba/baa -- three orderings, one each at 0, 1 and 2 inversions.
    expect(inversionDistribution([2, 1])).toEqual(big([1, 1, 1]));
  });

  test("test_the_division_is_asserted_exact_not_rounded", () => {
    expect(() => polyDivideExact(big([1, 0, 1]), big([1, 1]))).toThrow(ArithmeticError);
  });

  const drift = (values: number[], alpha = 0.05, maxRuns?: number): PyDict =>
    maxRuns === undefined ? mannKendallExact(values, alpha) : mannKendallExact(values, alpha, maxRuns);

  test("test_a_perfect_increase_gets_the_exact_two_over_n_factorial", () => {
    const block = drift([0.1, 0.2, 0.3, 0.4, 0.5]);
    expect(block.get("direction")).toBe("increasing");
    expect(block.get("discordant_pairs")).toBe(0);
    expect(block.get("s")).toBe(10);
    expect(num(block.get("p_increasing_one_sided"))).toBeCloseTo(1 / 120, 6);
    expect(num(block.get("p_two_sided"))).toBeCloseTo(2 / 120, 6);
    expect(block.get("flagged")).toBe(true);
  });

  test("test_the_test_is_symmetric_under_reversing_time", () => {
    const up = drift([0.1, 0.3, 0.35, 0.4, 0.9]);
    const down = drift([0.9, 0.4, 0.35, 0.3, 0.1]);
    expect(pyEq(up.get("p_two_sided"), down.get("p_two_sided"))).toBe(true);
    expect(up.get("direction")).toBe("increasing");
    expect(down.get("direction")).toBe("decreasing");
    expect(up.get("s")).toBe(-(down.get("s") as number));
  });

  test("test_the_erosion_review_4_9_describes_is_what_this_catches", () => {
    // Every pairwise diff is tiny, the sequence is monotone, and no pairwise gate would ever have said anything.
    const block = drift([0.9, 0.88, 0.86, 0.84, 0.82, 0.8]);
    expect(block.get("direction")).toBe("decreasing");
    expect(block.get("flagged")).toBe(true);
    expect(num(block.get("p_two_sided"))).toBeCloseTo(2 / 720, 6);
  });

  test("test_cox_stuart_could_not_have_flagged_that_series_at_all", () => {
    // At n=6 Cox-Stuart's smallest attainable two-sided p is 2*(1/2)**3 = 0.25.
    const coxStuartFloor = 2 * 0.5 ** 3;
    expect(coxStuartFloor).toBeGreaterThan(0.05);
    const block = drift([0.9, 0.88, 0.86, 0.84, 0.82, 0.8]);
    expect(num(block.get("p_floor"))).toBeLessThan(0.05);
    expect(num(block.get("p_floor"))).toBeLessThan(coxStuartFloor);
  });

  test("test_a_flat_series_is_not_tested_rather_than_scored_p_one", () => {
    const block = drift([0.5, 0.5, 0.5, 0.5]);
    expect(block.get("tested")).toBe(false);
    expect(block.get("reason")).toContain("same value");
  });

  test("test_two_runs_report_that_rejection_was_impossible", () => {
    const block = drift([0.9, 0.1]);
    expect(block.get("tested")).toBe(true);
    expect(pyEq(block.get("p_two_sided"), 1.0)).toBe(true);
    expect(pyEq(block.get("p_floor"), 1.0)).toBe(true);
    expect(block.get("underpowered")).toBe(true);
    expect(block.get("flagged")).toBe(false);
  });

  test("test_underpowered_marks_the_n_where_no_flag_is_reachable", () => {
    // n=4 distinct: floor is 2/24 = 0.083 > 0.05, so a perfectly monotone four-run slide CANNOT flag.
    const block = drift([0.4, 0.3, 0.2, 0.1]);
    expect(block.get("underpowered")).toBe(true);
    expect(block.get("flagged")).toBe(false);
    expect(num(block.get("p_floor"))).toBeCloseTo(2 / 24, 6);
    // And n=5 is where it becomes reachable.
    expect(drift([0.5, 0.4, 0.3, 0.2, 0.1]).get("underpowered")).toBe(false);
  });

  test("test_one_run_is_not_a_trend", () => {
    expect(drift([0.5]).get("tested")).toBe(false);
  });

  test("test_the_cap_refuses_rather_than_approximating", () => {
    const block = drift(
      Array.from({ length: 10 }, (_, i) => i / 100),
      0.05,
      5,
    );
    expect(block.get("tested")).toBe(false);
    expect(block.get("reason")).toContain("substitutes no approximation");
  });

  test("test_no_normal_approximation_appears_in_the_source", () => {
    // The house rule, mechanically, on the port: outside the leading comment block.
    const lines = readFileSync(join(SCRIPTS, "run_history.ts"), "utf8").split("\n");
    const firstCode = lines.findIndex((line) => !line.startsWith("//"));
    const code = lines.slice(firstCode).join("\n");
    for (const banned of ["NormalDist", "inv_cdf", "sqrt"]) expect(code).not.toContain(banned);
  });
});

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

  test("test_the_series_rule_is_the_pairwise_rule", () => {
    // One rule (_common.scoring_key): two records share a series key on the scoring axis exactly when
    // scoring_comparison calls them comparable -- including the pre-field fallbacks.
    const records = [
      '{"scoring_version": 1, "harness_version": "0.1.0"}',
      '{"scoring_version": 1, "harness_version": "0.2.0"}',
      '{"scoring_version": 2, "harness_version": "0.1.0"}',
      '{"harness_version": "0.1.0"}',
      '{"harness_version": "0.0.9"}',
      '{"harness_version": "0.0.8"}',
    ].map((t) => jd(t));
    for (const a of records) {
      for (const b of records) {
        const ka = seriesKey(a);
        const kb = seriesKey(b);
        const same =
          pyEq(ka.get("scoring_version"), kb.get("scoring_version")) &&
          pyEq(ka.get("harness_version"), kb.get("harness_version"));
        expect([a, b, scoringComparison(a, b)[0]]).toEqual([a, b, same]);
      }
    }
  });

  test("test_the_run_id_stamp_is_the_fallback_ordering", () => {
    expect(runIdTime("smoke-20260818T183920Z")).toBe("20260818T183920Z");
    expect(runIdTime("nonsense")).toBe("");
    // Lexicographic id order would put holdout-2026... before smoke-2025...; the stamp gets the time right.
    expect(runIdTime("smoke-20251201T000000Z") < runIdTime("full-20260101T000000Z")).toBe(true);
  });
});

describe("TestMetrics", () => {
  test("test_a_boolean_is_never_plotted_as_a_number", () => {
    expect(number(true)).toBeNull();
    expect(number(0)).toBe(0);
  });
});

describe("TestOutputAndErrors", () => {
  // Started with `run` (async), not spawnSync: this file starts a FakeApp (TestAgainstTheRealRunner), and
  // support/no-spawnsync.test.ts refuses a spawnSync beside one.
  test("test_it_answers_help_and_version_like_every_other_script", async () => {
    const start = async (flag: string): Promise<{ code: number; out: string }> => {
      const p = await run([process.execPath, join(SCRIPTS, "run_history.ts"), flag]);
      return { code: p.code, out: p.stdout + p.stderr };
    };
    for (const flag of ["--help", "--version"]) expect([flag, (await start(flag)).code]).toEqual([flag, 0]);
    expect((await start("--version")).out).toContain(HARNESS_VERSION);
  });
});

// The rest of the file starts run_history as a subprocess, because argv + stdout JSON + exit code is its contract.
// Three groups carry the weight: TestExactNull (above), TestSeries -- what counts as ONE series (SS5.6's three keys
// plus the two a series of N needs, and the one key it must NOT have: the app's git_sha is the independent variable)
// -- and TestHoldoutSeal: results.json carries holdout as an aggregate only, so no sealed case_id may appear anywhere
// in the output.
const SCRIPT = join(SCRIPTS, "run_history.py");

async function runScript(...argv: string[]): Promise<[number, JsonValue | null, string]> {
  const proc = await run([...cli(SCRIPT), ...argv]);
  let payload: JsonValue | null;
  try {
    payload = loads(proc.stdout);
  } catch (err) {
    if (!(err instanceof JSONDecodeError)) throw err;
    payload = null;
  }
  return [proc.code, payload, proc.stderr];
}

const DEFAULT_MATRIX = (): PyDict<unknown> =>
  pd({ routing: { enabled: true }, trajectory: { enabled: false, blocked_by: "no trace" } });

type Verdicts = [caseId: string, verdict: string][];

interface WriteRunOptions {
  cases?: Verdicts;
  /** null drops summary.status (a pre-runner run directory). */
  status?: string | null;
  started_at?: string | null;
  routing?: unknown;
  reliability?: unknown;
  holdout?: PyDict<unknown> | null;
  case_sha?: Record<string, string> | null;
  summary_extra?: Record<string, unknown> | null;
  /** **manifest_extra: laid over the manifest, in order (a null value is written as null). */
  manifest?: Record<string, unknown>;
}

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
const pad3 = (n: number): string => String(n).padStart(3, "0");
const pyStrOf = (x: unknown): string => dumps(x);

/** HistoryCase: a temp reports/ directory the tests fill with synthetic run dirs. Synthetic rather than
 * runner-produced for everything except TestAgainstTheRealRunner, which drives run_cases end to end: a hundred real
 * runs would take an hour, and one real pair proves the field names. */
function historyFixture() {
  let dirs: string[] = [];
  const fx = {
    tmp: "",
    reports: "",
    /** setUp(), also called again inside a test for a fresh directory. */
    setUp(): void {
      fx.tmp = mkdtempSync(join(tmpdir(), "evalup-history-"));
      dirs.push(fx.tmp);
      fx.reports = join(fx.tmp, "reports");
      mkdirSync(fx.reports, { recursive: true });
    },
    /** One run directory: manifest.yaml + results.json, plus optionals. `cases` is [(case_id, verdict), ...] --
     * exactly what results.json carries, which is the non-holdout set. */
    writeRun(runId: string, o: WriteRunOptions = {}): string {
      const cases = o.cases ?? [];
      const status = o.status === undefined ? "ok" : o.status;
      const holdout = o.holdout ?? null;
      const out = join(fx.reports, runId);
      mkdirSync(join(out, "cases"), { recursive: true });
      const manifest = pd({
        run_id: runId,
        mode: "smoke",
        k: 1,
        selecting_split: "smoke",
        started_at: o.started_at || "2026-09-01T00:00:00Z",
        harness_version: "0.1.0",
        scoring_version: 1,
        dataset_version: 1,
        capability_matrix: DEFAULT_MATRIX(),
        app: { name: "app", git_sha: "aaaa", git_tree: "clean" },
        traces: { disabled_layers: ["trajectory"] },
        cases: cases.map(([cid]) => ({ id: cid, set: "smoke", sha256: (o.case_sha ?? {})[cid] ?? "sha-" + cid })),
      });
      update(manifest, o.manifest ?? {});
      const count = (v: string): number => cases.filter(([, x]) => x === v).length;
      const summary = pd({
        status,
        n: cases.length,
        attempted: cases.length,
        passes: count("pass"),
        failures: count("fail"),
        gating_failures: count("fail"),
        unscored: count("unscored"),
        skipped: 0,
        infra_errors: 0,
        infra_rate: float(0),
        crash_rate: float(0),
        scorer_errors: 0,
        unscorable_layers: ["trajectory"],
        unjudged: "mode: smoke",
        canaries: { n: 0, passed: 0 },
        holdout,
        missing_artifacts: [],
      });
      if (holdout !== null && holdout.size > 0) {
        // THE SEAL, as the runner writes it: summary.n and summary.passes INCLUDE holdout cases; results.json.cases
        // does not.
        summary.set("n", (summary.get("n") as number) + (holdout.get("n") as number));
        summary.set("passes", (summary.get("passes") as number) + (holdout.get("passes") as number));
        summary.set("failures", (summary.get("failures") as number) + ((holdout.get("failures") ?? 0) as number));
      }
      update(summary, o.summary_extra ?? {});
      if (status === null) summary.delete("status");
      const results = pd({
        run_id: runId,
        harness_version: "0.1.0",
        dataset_version: 1,
        mode: "smoke",
        cases: cases.map(([cid, v]) => ({ case_id: cid, verdict: v, gating: true, layers: { http: "pass" },
          latency_s: float(1) })),
        summary,
        exit_code: 0,
      });
      writeFileSync(join(out, "manifest.yaml"), dumps(manifest));
      writeFileSync(join(out, "results.json"), dumps(results));
      if (o.routing !== undefined && o.routing !== null) writeFileSync(join(out, "routing_report.json"), dumps(pd(o.routing)));
      if (o.reliability !== undefined && o.reliability !== null) {
        writeFileSync(join(out, "reliability.json"), dumps(pd(o.reliability)));
      }
      return out;
    },
    async history(argv: string[] = [], expect = 0): Promise<JsonValue> {
      const [rc, payload, err] = await runScript(fx.reports, ...argv);
      assertEqual(rc, expect, `rc=${rc}\n${err}\n${payload === null ? "None" : pyStrOf(payload)}`);
      return payload;
    },
    async onlySeries(argv: string[] = []): Promise<JsonValue> {
      const payload = await fx.history(argv);
      assertEqual(at(payload, "series_count"), 1, pyStrOf(at(payload, "series")));
      return at(payload, "series", 0);
    },
    /** One run per element; each element is the list of case verdicts. */
    ramp(verdictsPerRun: string[][], o: WriteRunOptions = {}): void {
      verdictsPerRun.forEach((verdicts, idx) => {
        const i = idx + 1;
        fx.writeRun(`smoke-2026090${i}T120000Z`, {
          ...o,
          cases: verdicts.map((v, jx) => [`c-${pad3(jx)}`, v]),
          started_at: `2026-09-0${i}T12:00:00Z`,
        });
      });
    },
  };
  beforeEach(() => fx.setUp());
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
  });
  return fx;
}

const fl = (x: number): PyFloat => float(x);
const warningsOf = (series: JsonValue): string[] => at(series, "warnings") as string[];

describe("TestSeries", () => {
  // What counts as ONE series -- SS5.6's rules extended from a pair to N.
  const fx = historyFixture();

  async function twoRunsDifferingBy(second: Record<string, unknown> = {}): Promise<JsonValue> {
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]], started_at: "2026-09-01T12:00:00Z" });
    fx.writeRun("smoke-20260902T120000Z", { cases: [["c-1", "pass"]], started_at: "2026-09-02T12:00:00Z",
      manifest: second });
    return fx.history();
  }

  test("test_two_runs_of_the_same_shape_are_one_series", async () => {
    const payload = await twoRunsDifferingBy();
    assertEqual(at(payload, "series_count"), 1);
    assertEqual(at(payload, "series", 0, "n_runs"), 2);
  });

  test("test_a_different_k_is_a_different_series", async () => {
    // SS5.6/D7 verbatim: pass^k over different k are different quantities.
    assertEqual(at(await twoRunsDifferingBy({ k: 3 }), "series_count"), 2);
  });

  test("test_a_different_dataset_or_scoring_version_splits_the_series", async () => {
    for (const [key, value] of [["dataset_version", 2], ["scoring_version", 2]] as const) {
      fx.setUp();
      assertEqual(at(await twoRunsDifferingBy({ [key]: value }), "series_count"), 2, key);
    }
  });

  test("test_a_plugin_release_alone_keeps_one_series", async () => {
    // #38: harness_version is the plugin version, provenance only.
    assertEqual(at(await twoRunsDifferingBy({ harness_version: "0.2.0" }), "series_count"), 1);
  });

  test("test_runs_older_than_scoring_version_key_on_harness_version", async () => {
    // One rule with the pairwise checks (_common.scoring_key): a run written before the field existed takes the
    // scoring version its release implies. 0.1.0 = scoring 1, so it joins the scoring-1 series the runner would diff
    // it against; a pre-field run at a release with no known scoring version stays on its own line.
    for (const [name, day, harness] of [["smoke-20260901T120000Z", "01", "0.1.0"],
      ["smoke-20260902T120000Z", "02", "0.0.9"]] as const) {
      fx.writeRun(name, { cases: [["c-1", "pass"]], started_at: `2026-09-${day}T12:00:00Z`,
        manifest: { scoring_version: null, harness_version: harness } });
    }
    fx.writeRun("smoke-20260903T120000Z", { cases: [["c-1", "pass"]], started_at: "2026-09-03T12:00:00Z" });
    const out = await fx.history();
    assertEqual(at(out, "series_count"), 2);
    const sizes = pySorted((at(out, "series") as JsonValue[]).map((s) => at(s, "n_runs")));
    assertEqual(sizes, [1, 2]);
  });

  test("test_a_series_holding_a_pre_field_run_says_so", async () => {
    // #38: a legacy run joins the scoring-1 series on an INFERRED version; the series names it rather than joining
    // it silently.
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]], started_at: "2026-09-01T12:00:00Z",
      manifest: { scoring_version: null, harness_version: "0.1.0" } });
    fx.writeRun("smoke-20260902T120000Z", { cases: [["c-1", "pass"]], started_at: "2026-09-02T12:00:00Z" });
    const out = await fx.history();
    assertEqual(at(out, "series_count"), 1);
    const warnings = warningsOf(at(out, "series", 0)).join(" ");
    assertIn("predate scoring_version", warnings);
    assertIn("smoke-20260901T120000Z", warnings);
    assertNotIn("smoke-20260902T120000Z", warnings);
  });

  test("test_a_different_selecting_split_splits_the_series", async () => {
    // The key SS5.6's PAIR rule does not have. stats.py survives a split mismatch by intersecting case ids and
    // warning about attrition; a mean has nothing to intersect, so a 4-case smoke rate and a 200-case full rate
    // would land on one line.
    const payload = await twoRunsDifferingBy({ selecting_split: "full", mode: "regression" });
    assertEqual(at(payload, "series_count"), 2);
  });

  test("test_disabling_a_layer_splits_the_series", async () => {
    // Since Step 10 a case whose real layers all come back unscored rolls up `unscored` instead of riding `http` to
    // a pass, so the same app scores differently with trajectory off.
    const payload = await twoRunsDifferingBy({ capability_matrix: {
      routing: { enabled: false }, trajectory: { enabled: false, blocked_by: "no trace" } } });
    assertEqual(at(payload, "series_count"), 2);
  });

  test("test_rewording_blocked_by_does_not_split_the_series", async () => {
    const payload = await twoRunsDifferingBy({ capability_matrix: {
      routing: { enabled: true }, trajectory: { enabled: false, blocked_by: "different prose" } } });
    assertEqual(at(payload, "series_count"), 1);
  });

  test("test_the_app_sha_is_the_independent_variable_and_never_a_key", async () => {
    const payload = await twoRunsDifferingBy({ app: { name: "app", git_sha: "bbbb", git_tree: "clean" } });
    assertEqual(at(payload, "series_count"), 1,
      "keying on the app sha would give every series one point and no trend could ever be shown");
    const shas = (at(payload, "series", 0, "runs") as JsonValue[]).map((r) => at(r, "app_git_sha"));
    assertEqual(shas, ["aaaa", "bbbb"]);
  });

  test("test_an_unchanged_app_sha_is_said_out_loud", async () => {
    const payload = await twoRunsDifferingBy();
    assertTrue(warningsOf(at(payload, "series", 0)).some((w) => w.includes("same app git_sha")));
  });

  test("test_a_dirty_tree_is_flagged_because_the_sha_does_not_identify_it", async () => {
    const payload = await twoRunsDifferingBy({ app: { name: "app", git_sha: "aaaa", git_tree: "dirty" } });
    assertTrue(warningsOf(at(payload, "series", 0)).some((w) => w.includes("DIRTY")));
  });

  test("test_varying_run_time_degradation_warns_but_does_not_split", async () => {
    // An OUTCOME, not a declared capability. Splitting on it would hide exactly the degradation the reader needs to
    // see.
    const payload = await twoRunsDifferingBy({ traces: { disabled_layers: ["trajectory", "tool_selection"] } });
    assertEqual(at(payload, "series_count"), 1);
    assertTrue(warningsOf(at(payload, "series", 0)).some((w) => w.includes("disabled at run time varies")));
  });

  test("test_runs_are_ordered_by_started_at_not_by_directory_listing", async () => {
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]], started_at: "2026-09-09T12:00:00Z" });
    fx.writeRun("smoke-20260902T120000Z", { cases: [["c-1", "fail"]], started_at: "2026-09-02T12:00:00Z" });
    const series = await fx.onlySeries();
    assertEqual((at(series, "runs") as JsonValue[]).map((r) => at(r, "run_id")),
      ["smoke-20260902T120000Z", "smoke-20260901T120000Z"]);
  });
});

describe("TestRunSelection", () => {
  // Only summary.status == "ok" counts, and every exclusion is named.
  const fx = historyFixture();

  test("test_an_incomplete_run_is_excluded_with_its_reason", async () => {
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]], status: "incomplete" });
    const payload = await fx.history();
    assertEqual(at(payload, "runs_used"), 0);
    assertEqual(at(payload, "runs_found"), 1);
    const reason = at(payload, "excluded_runs", 0, "reason");
    assertIn("not quotable", reason);
  });

  test("test_a_pre_runner_run_directory_has_no_status_and_is_excluded", async () => {
    // The shipped field-test run is exactly this shape.
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]], status: null });
    const payload = await fx.history();
    assertEqual(at(payload, "runs_used"), 0);
    assertIn("before evalup run-cases existed", at(payload, "excluded_runs", 0, "reason"));
  });

  test("test_all_runs_excluded_is_a_report_not_an_error", async () => {
    // build_review_viewer's distinction: a path that matches nothing is an error; a real thing that is empty is a
    // fact to render.
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]], status: "running" });
    const payload = await fx.history();
    assertIn("note", payload);
    assertEqual(at(payload, "series"), []);
  });

  test("test_one_corrupt_run_does_not_sink_the_others", async () => {
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]], started_at: "2026-09-01T12:00:00Z" });
    const bad = fx.writeRun("smoke-20260902T120000Z", { cases: [["c-1", "pass"]],
      started_at: "2026-09-02T12:00:00Z" });
    writeFileSync(join(bad, "results.json"), "{not json");
    const payload = await fx.history();
    assertEqual(at(payload, "runs_used"), 1);
    assertEqual((at(payload, "excluded_runs") as JsonValue[]).length, 1);
  });

  test("test_a_directory_with_no_manifest_is_excluded_not_crashed_on", async () => {
    mkdirSync(join(fx.reports, "candidates"));
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]] });
    const payload = await fx.history();
    assertEqual(at(payload, "runs_used"), 1);
    assertEqual(at(payload, "excluded_runs", 0, "run"), "candidates");
  });

  test("test_baseline_json_and_gitignore_are_not_mistaken_for_runs", async () => {
    writeFileSync(join(fx.reports, "baseline.json"), '{"run_id": "x"}');
    writeFileSync(join(fx.reports, ".gitignore"), "*/cases/");
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]] });
    const payload = await fx.history();
    assertEqual(at(payload, "runs_found"), 1);
  });

  test("test_naming_a_reports_dir_and_a_run_inside_it_does_not_double_count", async () => {
    const runDir = fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]] });
    const [rc, payload, err] = await runScript(fx.reports, runDir);
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "runs_found"), 1);
  });

  test("test_a_reports_dir_with_no_run_directories_is_an_error", async () => {
    const [rc, payload] = await runScript(fx.reports);
    assertEqual(rc, 2);
    assertIn("no run directory", at(payload, "error"));
  });
});

describe("TestMetrics", () => {
  const fx = historyFixture();

  test("test_pass_rate_is_read_off_the_summary", async () => {
    fx.ramp([["pass", "pass", "fail", "fail"], ["pass", "fail", "fail", "fail"]]);
    const series = await fx.onlySeries();
    assertEqual(at(series, "metrics", "pass_rate", "values"), [0.5, 0.25]);
    assertEqual(at(series, "metrics", "pass_rate", "change"), -0.25);
    assertEqual(at(series, "metrics", "gating_failure_rate", "values"), [0.5, 0.75]);
  });

  test("test_a_metric_missing_from_one_run_is_not_plotted_ragged", async () => {
    // routing_report.json is SS6 `# only when: any case is routing-scorable`. A line with holes would silently run
    // the drift test over a different subset of runs than the reader is looking at.
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]], started_at: "2026-09-01T12:00:00Z",
      routing: { accuracy: fl(0.9), macro_f1: fl(0.8) } });
    fx.writeRun("smoke-20260902T120000Z", { cases: [["c-1", "pass"]], started_at: "2026-09-02T12:00:00Z" });
    const series = await fx.onlySeries();
    assertNotIn("routing_accuracy", at(series, "metrics"));
    assertIn("only when", at(series, "metrics_not_one_series", "routing_accuracy"));
  });

  test("test_routing_and_reliability_are_plotted_when_every_run_has_them", async () => {
    for (const [idx, [acc, gap]] of ([[0.9, 0.1], [0.8, 0.2]] as const).entries()) {
      const i = idx + 1;
      fx.writeRun(`smoke-2026090${i}T120000Z`, { cases: [["c-1", "pass"]], started_at: `2026-09-0${i}T12:00:00Z`,
        manifest: { k: 3 },
        routing: { accuracy: fl(acc), macro_f1: fl(acc) },
        reliability: { pass_hat_k: fl(acc), flakiness_gap: fl(gap) } });
    }
    const series = await fx.onlySeries();
    assertEqual(at(series, "metrics", "routing_accuracy", "values"), [0.9, 0.8]);
    assertEqual(at(series, "metrics", "flakiness_gap", "values"), [0.1, 0.2]);
  });

  test("test_there_is_no_flakiness_ledger_only_reliability_json", async () => {
    // REVIEW SS4.9's premise names an artifact that does not exist. The signal is reliability.json, written only
    // when k > 1 -- and k is a series key, so a series has it on every point or on none.
    const hits = await run(["grep", "-rIl", "flakiness_ledger", SCRIPTS, join(SCRIPTS, "..", "docs"),
      join(SCRIPTS, "..", "skills")]);
    assertEqual(hits.stdout.trim(), "");
  });

  test("test_cost_and_latency_are_left_to_the_script_that_owns_them", async () => {
    // latency_s IS on disk per case in results.json and is deliberately not aggregated here; cost needs a price
    // table, which is DATED, so it is not a series metric even in principle. Step 9c gave both an owner
    // (score_cost) and this string now names it rather than pointing at a step nobody can look up.
    fx.ramp([["pass"], ["fail"]]);
    const payload = await fx.history();
    const names = new Set([...keys(at(payload, "series", 0, "metrics") as PyDict),
      ...keys(at(payload, "series", 0, "metrics_not_one_series") as PyDict)]);
    assertEqual([...names].filter((n) => n.includes("latency") || n.includes("cost")), []);
    // Declared, not silently omitted: the reader is told where the line is.
    assertIn("latency_s", at(payload, "not_measured"));
    assertIn("cost_usd", at(payload, "not_measured"));
    assertIn("evalup score-cost", at(payload, "not_measured"));
  });

  test("test_it_states_no_second_definition_of_better", async () => {
    // stats.py owns the keep rule. A drift flag describes a sequence.
    fx.ramp([["pass"], ["fail"], ["fail"]]);
    const blob = lower(dumps(await fx.history()));
    for (const banned of ['"keep"', "improved", "regressed", "worsened"]) assertNotIn(banned, blob);
  });

  test("test_a_flagged_drift_is_listed_at_series_level", async () => {
    const rep = (v: string, n: number): string[] => Array<string>(n).fill(v);
    fx.ramp([
      [...rep("pass", 9), ...rep("fail", 1)],
      [...rep("pass", 8), ...rep("fail", 2)],
      [...rep("pass", 7), ...rep("fail", 3)],
      [...rep("pass", 6), ...rep("fail", 4)],
      [...rep("pass", 5), ...rep("fail", 5)],
    ]);
    const series = await fx.onlySeries();
    assertIn("pass_rate", at(series, "drift_flagged"));
    assertEqual(at(series, "metrics", "pass_rate", "drift", "direction"), "decreasing");
    assertGreater(at(series, "metrics_tested"), 1);
  });
});

describe("TestDenominators", () => {
  const fx = historyFixture();

  test("test_pass_rate_divides_by_the_scored_cases_only", async () => {
    // F-135 (user test round 2): a smoke run of 3 pass, 1 fail and 1 skipped printed pass_rate 0.6 -- passes over
    // summary.n, which counts the skipped case. SS7: skipped and infra never enter a pass/fail denominator, so the
    // rate is 3 / (3 + 1).
    fx.writeRun("smoke-20260901T120000Z", {
      cases: [["c-1", "pass"], ["c-2", "pass"], ["c-3", "pass"], ["c-4", "fail"], ["c-5", "skipped"]],
      summary_extra: { skipped: 1 } });
    const metrics = at(await fx.onlySeries(), "metrics");
    assertEqual(at(metrics, "pass_rate", "values"), [0.75]);
    assertEqual(at(metrics, "cases_scored", "values"), [4]);
    assertEqual(at(metrics, "gating_failure_rate", "values"), [0.25]);
    assertEqual(at(metrics, "skipped_rate", "values"), [0.2]);
  });

  test("test_a_run_with_nothing_scored_says_so", async () => {
    // 0 / 0 is not "not recorded": the run recorded passes and failures, and there were none. The series cannot
    // carry the rate, and the reason must say why rather than send the reader to SS6.
    fx.ramp([["pass", "fail"], ["unscored", "unscored"], ["pass", "pass"]]);
    const series = await fx.onlySeries();
    assertNotIn("pass_rate", at(series, "metrics"));
    const reason = at(series, "metrics_not_one_series", "pass_rate");
    assertIn("no case was scored", reason);
    assertNotIn("SS6", reason);
  });

  test("test_infra_rate_is_recomputed_from_the_counts", async () => {
    // The runner's infra_rate denominator changed (F-161) inside one harness version; a series mixing old and new
    // runs must not show the definition change as drift. The counts every run carries give one definition:
    // infra_errors / (n - skipped).
    fx.writeRun("smoke-20260901T120000Z", {
      cases: [["c-1", "pass"], ["c-2", "pass"], ["c-3", "fail"], ["c-4", "infra_error"]],
      summary_extra: { infra_errors: 1, infra_rate: fl(0.1667) } });
    const metrics = at(await fx.onlySeries(), "metrics");
    assertEqual(at(metrics, "infra_rate", "values"), [0.25]);
  });
});

describe("TestHoldoutSeal", () => {
  // results.json carries holdout as an AGGREGATE ONLY, so a history view built on it can name no sealed case. Trap 4.
  const fx = historyFixture();

  test("test_a_holdout_run_contributes_counts_and_no_ids", async () => {
    fx.writeRun("holdout-20260901T120000Z", { cases: [["visible-1", "pass"], ["visible-2", "fail"]],
      holdout: pd({ n: 4, passes: 3, failures: 1, gating_failures: 1, looks_recorded: 2 }) });
    const payload = await fx.history();
    const series = at(payload, "series", 0);
    assertEqual(at(series, "metrics", "holdout_pass_rate", "values"), [0.75]);
    // summary.n includes holdout; results.json.cases does not, so the journal's denominator is reported beside the
    // headline rate.
    assertEqual(at(series, "metrics", "pass_rate", "values"), [0.666667 /* round(4 / 6, 6) */]);
    assertEqual(at(series, "metrics", "visible_pass_rate", "values"), [0.5]);
    assertEqual((at(series, "case_journal", "cases") as JsonValue[]).map((r) => at(r, "case_id")), []);
    assertEqual(at(series, "case_journal", "cases_ever_seen"), 2);
  });

  test("test_an_older_holdout_run_names_the_missing_field", async () => {
    // A run from before summary.holdout.failures cannot give a scored holdout denominator; the reason says which
    // field is missing.
    fx.writeRun("holdout-20260901T120000Z", { cases: [["visible-1", "pass"]],
      holdout: pd({ n: 2, passes: 1, gating_failures: 1, looks_recorded: 1 }), started_at: "2026-09-01T12:00:00Z" });
    fx.writeRun("holdout-20260902T120000Z", { cases: [["visible-1", "pass"]],
      holdout: pd({ n: 2, passes: 1, failures: 1, gating_failures: 1, looks_recorded: 2 }),
      started_at: "2026-09-02T12:00:00Z" });
    const series = at(await fx.history(), "series", 0);
    const reason = at(series, "metrics_not_one_series", "holdout_pass_rate");
    assertIn("summary.holdout has no `failures`", reason);
  });

  test("test_the_ledger_and_the_holdout_verdicts_file_are_never_read", () => {
    const body = readText(join(SCRIPTS, "run_history.ts"));
    // verdicts.jsonl is the run's durable per-case record and it DOES carry holdout ids; results.json is the
    // shareable one and does not.
    assertNotIn("verdicts.jsonl", body);
    assertNotIn("holdout-looks", body);
  });
});

describe("TestCaseJournal", () => {
  const fx = historyFixture();

  test("test_a_case_that_breaks_mid_series_gets_one_transition", async () => {
    for (const [idx, verdict] of ["pass", "pass", "pass", "fail"].entries()) {
      const i = idx + 1;
      fx.writeRun(`smoke-2026090${i}T120000Z`, { cases: [["c-1", verdict], ["c-2", "pass"]],
        started_at: `2026-09-0${i}T12:00:00Z`, manifest: { app: { name: "app", git_sha: `sha${i}`, git_tree: "clean" } } });
    }
    const journal = at(await fx.onlySeries(), "case_journal");
    const rows = new PyDict<JsonValue>();
    for (const r of at(journal, "cases") as JsonValue[]) rows.set(at(r, "case_id") as string, r);
    assertEqual(keys(rows), ["c-1"], "a stable case is not news");
    assertEqual(at(rows, "c-1", "verdicts"), ["pass", "pass", "pass", "fail"]);
    assertEqual(at(rows, "c-1", "transitions"),
      [{ from: "pass", to: "fail", at: "smoke-20260904T120000Z", app_git_sha: "sha4" }]);
    assertEqual(at(journal, "cases_with_a_transition"), 1);
  });

  test("test_all_cases_includes_the_stable_ones", async () => {
    fx.ramp([["pass", "pass"], ["pass", "fail"]]);
    const journal = at(await fx.onlySeries(["--all-cases"]), "case_journal");
    assertEqual((at(journal, "cases") as JsonValue[]).length, 2);
  });

  test("test_an_absent_case_is_absent_and_never_imputed_as_a_failure", async () => {
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"], ["c-2", "pass"]],
      started_at: "2026-09-01T12:00:00Z" });
    fx.writeRun("smoke-20260902T120000Z", { cases: [["c-1", "pass"]], started_at: "2026-09-02T12:00:00Z" });
    const series = await fx.onlySeries();
    const row = at(series, "case_journal", "cases", 0);
    assertEqual(at(row, "case_id"), "c-2");
    assertEqual(at(row, "verdicts"), ["pass"]);
    assertEqual(at(row, "absent_in"), ["smoke-20260902T120000Z"]);
    assertEqual(at(row, "transitions"), []);
    assertEqual(at(series, "metrics", "pass_rate", "values"), [1.0, 1.0]);
  });

  test("a case the newest run's suite has sealed is counted and not named in the older runs (#372)", async () => {
    const sealed = { sealed_case_id_sha256: [sealedIdHash("c-2")] };
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"], ["c-2", "pass"]], started_at: "2026-09-01T12:00:00Z" });
    fx.writeRun("smoke-20260902T120000Z", { cases: [["c-1", "pass"]], started_at: "2026-09-02T12:00:00Z", manifest: sealed });
    let journal = at(await fx.onlySeries(), "case_journal");
    assertEqual([at(journal, "cases_ever_seen"), at(journal, "cases_now_sealed"), at(journal, "cases")], [2, 1, []]);
    // Taken out of the holdout again, it is a case like any other.
    fx.writeRun("smoke-20260903T120000Z", { cases: [["c-1", "pass"], ["c-2", "pass"]], started_at: "2026-09-03T12:00:00Z" });
    journal = at(await fx.onlySeries(), "case_journal");
    assertEqual(at(journal, "cases", 0, "case_id"), "c-2");
    assertNotIn("cases_now_sealed", journal);
  });

  test("test_churn_past_the_ten_percent_bar_restates_the_attrition_warning", async () => {
    fx.writeRun("smoke-20260901T120000Z", { cases: range(10).map((i) => [`c-${i}`, "pass"]),
      started_at: "2026-09-01T12:00:00Z" });
    fx.writeRun("smoke-20260902T120000Z", { cases: range(8).map((i) => [`c-${i}`, "pass"]),
      started_at: "2026-09-02T12:00:00Z" });
    const journal = at(await fx.onlySeries(), "case_journal");
    assertIn("SELECTION BIAS RISK", at(journal, "case_attrition_warning"));
    assertEqual(at(journal, "cases_in_every_run"), 8);
  });

  test("test_an_edited_case_under_the_same_id_is_caught_by_its_sha256", async () => {
    // The signal the PAIRWISE diff never had: SS5.6 checks dataset_version, so a case edited without bumping it
    // compares cleanly while the two verdicts answer different questions.
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]], started_at: "2026-09-01T12:00:00Z",
      case_sha: { "c-1": "aaa" } });
    fx.writeRun("smoke-20260902T120000Z", { cases: [["c-1", "fail"]], started_at: "2026-09-02T12:00:00Z",
      case_sha: { "c-1": "bbb" } });
    const journal = at(await fx.onlySeries(), "case_journal");
    assertEqual(at(journal, "cases", 0, "content_changed_at"), ["smoke-20260902T120000Z"]);
    assertIn("Bump dataset_version", at(journal, "content_changed_warning"));
  });

  test("test_an_unchanged_case_raises_no_content_warning", async () => {
    fx.ramp([["pass"], ["fail"]]);
    assertNotIn("content_changed_warning", at(await fx.onlySeries(), "case_journal"));
  });

  test("test_the_journal_truncates_loudly", async () => {
    fx.writeRun("smoke-20260901T120000Z", { cases: range(10).map((i) => [`c-${pad3(i)}`, "pass"]),
      started_at: "2026-09-01T12:00:00Z" });
    fx.writeRun("smoke-20260902T120000Z", { cases: range(10).map((i) => [`c-${pad3(i)}`, "fail"]),
      started_at: "2026-09-02T12:00:00Z" });
    const journal = at(await fx.onlySeries(["--max-cases", "3"]), "case_journal");
    assertEqual((at(journal, "cases") as JsonValue[]).length, 3);
    assertIn("3 of 10", at(journal, "truncated"));
  });
});

describe("TestOutputAndErrors", () => {
  const fx = historyFixture();

  test("test_it_writes_nothing_into_the_run_directories_it_reads", async () => {
    // SS6: the runner's tree is the complete list of files under --out, and a test machine-diffs its `# only when:`
    // markers against REQUIRED_IF. History is a property of reports/, not of any one run.
    const runDir = fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]] });
    const before = sortedStrs(readdirSync(runDir));
    await fx.history();
    assertEqual(sortedStrs(readdirSync(runDir)), before);
  });

  test("test_dash_o_writes_the_same_json_it_would_have_printed", async () => {
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]] });
    const target = join(fx.tmp, "reports", "history.json");
    const [rc, payload, err] = await runScript(fx.reports, "-o", target);
    assertEqual(rc, 0, err);
    assertIsNone(payload, "stdout must be empty when -o is given");
    assertEqual(at(loads(readText(target)), "runs_used"), 1);
  });

  test("test_the_error_contract_is_json_on_stdout_exit_2", async () => {
    const [rc, payload, err] = await runScript(join(fx.tmp, "nope"));
    assertEqual(rc, 2);
    assertIn("error", payload);
    assertNotIn("Traceback", err);
  });

  test("test_a_run_directory_of_garbage_is_a_clean_error", async () => {
    const bad = join(fx.reports, "smoke-20260901T120000Z");
    mkdirSync(bad);
    writeFileSync(join(bad, "manifest.yaml"), "{not json");
    const [rc, payload, err] = await runScript(fx.reports);
    assertEqual(rc, 0, err);
    assertNotIn("Traceback", err);
    assertEqual(at(payload, "runs_used"), 0);
  });

  test("test_flags_are_bounds_checked_through_the_shared_contract", async () => {
    fx.writeRun("smoke-20260901T120000Z", { cases: [["c-1", "pass"]] });
    for (const argv of [["--alpha", "0"], ["--alpha", "1.5"], ["--max-cases", "0"], ["--max-exact-runs", "1"]]) {
      const [rc, payload, err] = await runScript(fx.reports, ...argv);
      const label = pyRepr(new PyTuple(argv));
      assertEqual(rc, 2, label);
      assertIn("error", payload ?? {}, label);
      assertNotIn("Traceback", err, label);
    }
  });
});

describe("TestAgainstTheRealRunner", () => {
  // The field-by-field claim, checked against run_cases rather than against this file's own fixtures. "All the data
  // is already on disk" has been the wrong sentence once before (Step 9a's recon). The synthetic fixtures above would
  // keep passing if the runner renamed `summary.status` tomorrow, so one test drives the real runner twice and reads
  // the result.
  const cleanups = useCleanups();

  test("test_two_real_runs_form_one_series_with_a_pass_rate", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "evalup-history-"));
    cleanups.add(() => rmSync(tmp, { recursive: true, force: true }));
    const state = join(tmp, ".evalup");
    const reports = join(state, "reports");
    mkdirSync(reports, { recursive: true });
    const app = await FakeApp.start(okResponder);
    cleanups.add(() => app.close());

    for (const runId of ["smoke-20260901T120000Z", "smoke-20260902T120000Z"]) {
      const plan = makePlan(state, app.baseUrl, null, { run_id: runId });
      const planPath = join(tmp, "plan.json");
      writeFileSync(planPath, dumps(plan));
      const proc = await run([...cli(join(SCRIPTS, "run_cases.py")), "--plan", planPath, "--out", join(reports, runId)],
        { env: { EVAL_USER_ID: "1" } });
      assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    }

    const [rc, payload, err] = await runScript(reports);
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "runs_used"), 2, pyStrOf(payload));
    assertEqual(at(payload, "series_count"), 1, pyStrOf(at(payload, "series")));
    const series = at(payload, "series", 0);
    assertEqual(at(series, "metrics", "pass_rate", "values"), [1.0, 1.0]);
    // Every comparability key came off a real manifest, not a fixture.
    assertEqual(at(series, "key", "k"), 1);
    assertEqual(at(series, "key", "selecting_split"), "smoke");
    assertEqual(at(series, "key", "dataset_version"), 1);
    assertEqual(at(series, "key", "capabilities"), "answer_quality+routing");
    assertEqual(at(series, "case_journal", "cases_ever_seen"), 1);
  });
});
