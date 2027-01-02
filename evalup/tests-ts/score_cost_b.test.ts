// tests/test_score_cost.py, ported (stage 6): scripts/score_cost.ts, cost + latency (the 2026-08 review), driven as a
// real subprocess because argv + stdout JSON + exit code is its contract. The three statistics, imported and checked
// against arithmetic that can be done by hand or against a brute-force enumeration, are score_cost.test.ts
// (TestExactStatistics); that file also runs main() in-process and spawns CPython synchronously, so the tests here,
// which start a FakeApp, live apart from it (support/no-spawnsync.test.ts).
//
// Five groups carry the weight:
//   TestExactStatistics -- the three exact tests that stand in for the BOOTSTRAP the review asked for
//                          (score_cost.test.ts); that the output declines one by name is in TestNotADecision below.
//   TestPriceTable      -- the table is DECLARED, dated, exact-integer, and matched verbatim. An unknown model
//                          withholds the DOLLARS and keeps the TOKENS.
//   TestWhichRunsPrice  -- a trace-less run has no cost input at all and a full latency block. This is the field
//                          test's shape.
//   TestHoldoutSeal     -- ids come from results.json.cases only; cases/ is indexed, never listed.
//                          TestHoldoutAggregate (#141) prices the sealed cases as totals, never per case, and
//                          withholds a total over too few to hide one.
//   TestNotADecision    -- there is exactly ONE keep rule in this package and it is stats.ts's. This output may not
//                          contain a second.
import { beforeEach, describe, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { type JsonValue, PyDict, dumps, keys, loads, values } from "../scripts/_pyjson.ts";
import { float, pyRound } from "../scripts/_pynum.ts";
import { compile } from "../scripts/_pyre.ts";
import { lower, readText, split, splitlines } from "../scripts/_pystr.ts";
import { LAYER_ORDER, TRACE_DEPENDENT_LAYERS } from "../scripts/run_cases.ts";
import {
  assertAlmostEqual, assertEqual, assertFalse, assertIn, assertIsInstance, assertNotIn, assertTrue, subTests,
} from "./support/assert.ts";
import { ROOT, SCRIPTS, cli, run, useCleanups } from "./support/proc.ts";
import { FakeApp, type Overrides, RUNNER, makeCase, makePlan, otlp, pd, span } from "./support/runner.ts";
import { at } from "./twins.ts";

const SCRIPT = join(SCRIPTS, "score_cost.ts");

type Dict = PyDict<unknown>;
type Out = PyDict;

async function runScript(...argv: string[]): Promise<[number, Out, string]> {
  const proc = await run([...cli(SCRIPT), ...argv]);
  let payload: JsonValue | null;
  try {
    payload = loads(proc.stdout);
  } catch {
    payload = null;
  }
  return [proc.code, payload as Out, proc.stderr];
}

const PRICES = pd({
  schema: "evalup/price-table/1",
  as_of: "2026-09-01",
  currency: "USD",
  source: "vendor pricing page, read 2026-09-01",
  models: { "m-1": { input_per_mtok: "2.50", output_per_mtok: "10.00" } },
});

/** `json.loads(json.dumps(x))`. */
function copy<T>(x: T): T {
  return loads(dumps(x)) as T;
}

/** `dict(a, **b)`. */
function merged(a: unknown, b: Overrides): Dict {
  const d = new PyDict<unknown>([...(pd(a) as Dict)]);
  for (const [k, v] of b instanceof PyDict ? [...b] : Object.entries(b)) d.set(k, pd(v));
  return d;
}

/** One row of write_run's `cases`: (case_id, verdict, latency_s, input_tokens, output_tokens). */
type CaseRow = [string, string, unknown, unknown, unknown];

interface RunOpts {
  status?: string;
  holdout?: unknown;
  trace?: boolean;
  model?: string | null;
  /** write_run's **manifest_extra, in the order given. */
  extra?: Overrides;
}

interface CostFixture {
  readonly tmp: string;
  readonly reports: string;
  writeJson(path: string, obj: unknown): string;
  prices(overrides?: Overrides): string;
  writeRun(runId: string, cases: CaseRow[], opts?: RunOpts): string;
  simple(runId: string, opts?: RunOpts & { n?: number; baseIn?: number; baseOut?: number; latency?: number }): string;
}

/** CostCase: a temp reports/ directory the tests fill with synthetic run dirs. */
function costFixture(): CostFixture {
  const cleanups = useCleanups();
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-cost-"));
    const dir = tmp;
    cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(tmp, "reports"), { recursive: true });
  });
  const fx: CostFixture = {
    get tmp() {
      return tmp;
    },
    get reports() {
      return join(tmp, "reports");
    },
    writeJson(path, obj) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, dumps(pd(obj), { indent: 2 }));
      return path;
    },
    prices(overrides = {}) {
      return fx.writeJson(join(tmp, "prices.json"), merged(copy(PRICES), overrides));
    },
    /** One run directory. `cases` is exactly the visible (non-holdout) set, which is what results.json.cases
     * carries. */
    writeRun(runId, cases, { status = "ok", holdout = null, trace = true, model = "m-1", extra = {} } = {}) {
      const out = join(fx.reports, runId);
      if (existsSync(join(out, "cases"))) throw new Error(`FileExistsError: ${join(out, "cases")}`);
      mkdirSync(join(out, "cases"), { recursive: true });
      const manifest = merged({
        run_id: runId, mode: "smoke", k: 1, selecting_split: "smoke", harness_version: "0.1.0",
        scoring_version: 1, dataset_version: 1, app: { name: "app", git_sha: "aaaa" },
      }, extra);
      fx.writeJson(join(out, "manifest.yaml"), manifest);
      const rows: Dict[] = [];
      for (const [caseId, verdict, latency, nIn, nOut] of cases) {
        rows.push(pd({ case_id: caseId, verdict, gating: true, layers: { http: "pass" }, latency_s: latency }));
        if (trace) {
          fx.writeJson(join(out, "cases", caseId, "trajectory.json"), {
            status: "ok",
            trajectory: {
              trace_id: "t", agents: [], tool_calls: [],
              llm_calls: [{ model, duration_ms: 10, usage: { input_tokens: nIn, output_tokens: nOut } }],
              usage: { input_tokens: nIn, output_tokens: nOut },
            },
            checks: {},
          });
        }
      }
      fx.writeJson(join(out, "results.json"), {
        run_id: runId, harness_version: "0.1.0",
        scoring_version: 1,
        dataset_version: 1, mode: "smoke", cases: rows,
        summary: { status, n: rows.length, passes: rows.filter((r) => r.get("verdict") === "pass").length, holdout },
        exit_code: 0,
      });
      return out;
    },
    simple(runId, { n = 8, baseIn = 1000, baseOut = 100, latency = 1.0, ...kw } = {}) {
      const cases: CaseRow[] = Array.from({ length: n }, (_, i) =>
        [`c-${String(i).padStart(4, "0")}`, "pass", pyRound(float(latency + i * 0.1), 3), baseIn + i, baseOut + i]);
      return fx.writeRun(runId, cases, kw);
    },
  };
  return fx;
}

const strs = (x: unknown): string[] => x as string[];

// -- the price table -------------------------------------------------------

describe("TestPriceTable", () => {
  const fx = costFixture();

  test("test_a_run_is_priced_against_the_declared_table", async () => {
    const r = fx.writeRun("smoke-20260901T120000Z", [["c-1", "pass", float(1.0), 1_000_000, 100_000]]);
    const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    const cost = at(payload, "cost");
    assertEqual(at(cost, "status"), "priced");
    // 1M input at $2.50/Mtok + 100k output at $10/Mtok = 2.50 + 1.00
    assertEqual(at(cost, "usd"), 3.5);
    assertEqual(at(cost, "tokens"), { input: 1_000_000, output: 100_000, total: 1_100_000 });
  });

  // A partial total is an undercount that reads exactly like a cheap run, which is the failure this script exists to
  // show. Tokens are MEASURED and dollars are DERIVED, so only the derived half is withheld.
  test("test_an_unknown_model_withholds_the_dollars_and_keeps_the_tokens", async () => {
    const r = fx.writeRun("smoke-20260901T120000Z", [["c-1", "pass", float(1.0), 1000, 100]], { model: "m-9" });
    const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    const cost = at(payload, "cost");
    assertEqual(at(cost, "status"), "unpriced");
    assertEqual(at(cost, "unpriced_models"), ["m-9"]);
    assertNotIn("usd", cost);
    assertEqual(at(cost, "tokens", "total"), 1100);
  });

  // Each of these used to be priced as ZERO tokens at "status": "priced" -- a negative one as negative dollars
  // (2026-09 audit). caseUsage never reports a missing trace as zero tokens; this is the same rule one level down.
  test("test_a_token_count_that_is_not_a_count_withholds_the_dollars", async () => {
    await subTests((bad) => `input_tokens=${dumps(bad)}`, [1000.5, -1000, "1000", true] as unknown[], async (bad) => {
      const r = fx.writeRun("smoke-20260901T120000Z", [["c-1", "pass", float(1.0), bad, 100]]);
      const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
      assertEqual(rc, 0, err);
      const cost = at(payload, "cost");
      assertEqual(at(cost, "status"), "unpriced");
      assertEqual(at(cost, "calls_with_unusable_token_count"), 1);
      assertNotIn("usd", cost);
      rmSync(r, { recursive: true });
    });
  });

  // 1000.0 is a thousand tokens after a JS-number round trip.
  test("test_an_integral_float_is_the_count_it_spells", async () => {
    const r = fx.writeRun("smoke-20260901T120000Z",
      [["c-1", "pass", float(1.0), float(1_000_000), float(100_000)]]);
    const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "cost", "status"), "priced");
    assertEqual(at(payload, "cost", "tokens", "total"), 1_100_000);
  });

  // Decision D2: inference is DECLARED per app, never guessed. `m-1` and `m-1-2026-08-06` are different prices, so
  // no prefix match -- but an `aliases` entry is the user saying so, and that is honoured.
  test("test_the_model_match_is_exact_and_an_alias_is_a_declaration", async () => {
    const r = fx.writeRun("smoke-20260901T120000Z", [["c-1", "pass", float(1.0), 1_000_000, 0]],
      { model: "m-1-2026-08-06" });
    let [rc, payload, err] = await runScript(r, "--prices", fx.prices());
    assertEqual(at(payload, "cost", "status"), "unpriced");
    const table = fx.prices({ aliases: { "m-1-2026-08-06": "m-1" } });
    [rc, payload, err] = await runScript(r, "--prices", table);
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "cost", "usd"), 2.5);
    assertEqual(at(payload, "cost", "models", "m-1-2026-08-06", "priced_as"), "m-1");
    // A model priced under its own name carries no priced_as.
    [rc, payload, err] = await runScript(fx.simple("smoke-20260902T120000Z"), "--prices", fx.prices());
    assertEqual(rc, 0, err);
    for (const entry of values(at(payload, "cost", "models") as PyDict)) assertNotIn("priced_as", entry);
  });

  // Prices go stale silently; a table nobody has to date is a table nobody notices rotting. `age_days` rides in the
  // output so a figure copied out of here carries its staleness with it.
  test("test_the_table_must_be_dated_and_sourced", async () => {
    const r = fx.simple("smoke-20260901T120000Z");
    for (const missing of ["as_of", "source"]) {
      const doc = copy(PRICES);
      if (!doc.has(missing)) throw new Error(`KeyError: ${missing}`);
      doc.delete(missing);
      const path = fx.writeJson(join(fx.tmp, "bad.json"), doc);
      const [rc, payload] = await runScript(r, "--prices", path);
      assertEqual(rc, 2);
      assertIn(missing, at(payload, "error"));
    }
    const [, payload] = await runScript(r, "--prices", fx.prices());
    assertIsInstance(at(payload, "cost", "price_table", "age_days"), "int");
  });

  test("test_a_float_price_is_refused_not_rounded", async () => {
    const table = fx.prices({ models: { "m-1": { input_per_mtok: 2.5, output_per_mtok: "10.00" } } });
    const r = fx.simple("smoke-20260901T120000Z");
    const [rc, payload] = await runScript(r, "--prices", table);
    assertEqual(rc, 2);
    assertIn("decimal STRING", at(payload, "error"));
  });

  test("test_without_a_table_tokens_are_reported_and_dollars_are_not", async () => {
    const r = fx.writeRun("smoke-20260901T120000Z", [["c-1", "pass", float(1.0), 1000, 100]]);
    const [rc, payload, err] = await runScript(r);
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "cost", "status"), "unpriced");
    assertIn("no price table declared", at(payload, "cost", "reason"));
    assertEqual(at(payload, "cost", "tokens", "total"), 1100);
  });
});

// -- which runs can be priced ---------------------------------------------

// SS6 writes trajectory.json `# only when: a trace was collected`, so the cost input is conditional and the latency
// input is not.
describe("TestWhichRunsPrice", () => {
  const fx = costFixture();

  // This is the shape of an adapter declaring `correlation: none`: run_cases puts cost_latency in
  // traces.disabled_layers and writes no trajectory.json at all. A real July 2026 field test did exactly this.
  test("test_a_traceless_run_has_no_cost_input_and_a_full_latency_block", async () => {
    const r = fx.simple("smoke-20260901T120000Z", { n: 6, trace: false });
    const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "cost", "status"), "unpriced");
    assertEqual(at(payload, "cost", "cases_without_trace"), 6);
    assertIn("trace-less", at(payload, "cost", "reason"));
    // NOT reported as zero tokens: nothing was recorded, not nothing spent.
    assertNotIn("tokens", at(payload, "cost"));
    assertEqual(at(payload, "latency", "n"), 6);
    assertEqual(at(payload, "latency", "min"), 1.0);
  });

  // A case priced at zero because its trace went missing is indistinguishable in the total from a genuinely free
  // case.
  test("test_a_case_that_lost_its_trace_is_counted_not_priced_at_zero", async () => {
    const r = fx.writeRun("smoke-20260901T120000Z",
      [["c-1", "pass", float(1.0), 1000, 100], ["c-2", "pass", float(1.0), 1000, 100]]);
    rmSync(join(r, "cases", "c-2"), { recursive: true });
    const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    assertEqual([at(payload, "cost", "cases_with_trace"), at(payload, "cost", "cases_without_trace")], [1, 1]);
    assertEqual(at(payload, "cost", "tokens", "input"), 1000);
  });

  // SS9(c) writes 'ok' only after the completeness check passes; the shipped pre-runner directory has no status at
  // all.
  test("test_a_run_that_is_not_quotable_is_refused_by_name", async () => {
    const r = fx.simple("smoke-20260901T120000Z", { status: "incomplete" });
    const [rc, payload] = await runScript(r);
    assertEqual(rc, 2);
    assertIn("not quotable", at(payload, "error"));
  });

  test("test_a_directory_that_is_not_a_run_names_the_marker_it_wants", async () => {
    const [rc, payload] = await runScript(fx.reports);
    assertEqual(rc, 2);
    assertIn("manifest.yaml", at(payload, "error"));
  });

  // An interpolated p90 is a number no case took. At small n a high percentile IS the maximum, and reporting the two
  // as separate evidence is how a reader concludes the tail is characterized when it is not.
  test("test_latency_percentiles_are_nearest_rank_and_saturation_is_named", async () => {
    const r = fx.writeRun("smoke-20260901T120000Z",
      Array.from({ length: 10 }, (_, i): CaseRow => [`c-${i}`, "pass", float(i + 1), 10, 1]));
    const [rc, payload, err] = await runScript(r);
    assertEqual(rc, 0, err);
    const lat = at(payload, "latency");
    assertEqual([at(lat, "p50"), at(lat, "p90"), at(lat, "max")], [5.0, 9.0, 10.0]);
    assertEqual(at(lat, "saturated"), ["p95", "p99"]);
  });

  test("test_a_case_with_no_latency_is_absent_never_imputed", async () => {
    const r = fx.writeRun("smoke-20260901T120000Z",
      [["c-1", "pass", float(2.0), 10, 1], ["c-2", "skipped", null, 10, 1]]);
    const [rc, payload, err] = await runScript(r);
    assertEqual(rc, 0, err);
    assertEqual([at(payload, "latency", "n"), at(payload, "latency", "missing")], [1, 1]);
    assertEqual(at(payload, "latency", "min"), 2.0);
  });
});

// -- the paired comparison -------------------------------------------------

describe("TestPaired", () => {
  const fx = costFixture();

  const pair = (kw: RunOpts = {}): [string, string] => {
    const base = fx.writeRun("smoke-20260901T120000Z",
      Array.from({ length: 8 }, (_, i): CaseRow => [`c-${i}`, "pass", float(1.0), 1000, 100]));
    const cand = fx.writeRun("smoke-20260902T120000Z",
      Array.from({ length: 8 }, (_, i): CaseRow => [`c-${i}`, "pass", float(1.5), 3000, 100]), kw);
    return [base, cand];
  };

  test("test_the_paired_block_reports_all_three_exact_tests", async () => {
    const [base, cand] = pair();
    const [rc, payload, err] = await runScript(cand, "--baseline", base, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    const cost = at(payload, "paired", "cost");
    assertEqual(at(cost, "status"), "priced");
    // (3000*2.50 + 100*10.00) / (1000*2.50 + 100*10.00) = 8500/3500
    assertEqual(at(cost, "ratio"), pyRound(8500 / 3500, 4));
    assertTrue(at(cost, "permutation_test", "exact"));
    assertTrue(at(cost, "sign_test", "exact"));
    assertIn("interval", at(cost, "median_delta_ci"));
    assertAlmostEqual(at(cost, "sign_test", "p_two_sided"), 2 * 0.5 ** 8, { places: 12 });
  });

  // #312: ten pairs, so the 95% interval is the 2nd to the 9th difference (coverage 1002/1024), in dollars and seconds.
  test("test_the_median_interval_printed_is_the_one_whose_coverage_is", async () => {
    const deltas = [7, 1, 10, 4, 2, 9, 3, 8, 6, 5];
    const base = fx.writeRun("smoke-20260901T120000Z",
      deltas.map((_, i): CaseRow => [`c-${i}`, "pass", float(1.0), 1000, 100]));
    const cand = fx.writeRun("smoke-20260902T120000Z",
      deltas.map((d, i): CaseRow => [`c-${i}`, "pass", float(1.0 + d / 10), 1000 + 1000 * d, 100]));
    const [rc, payload, err] = await runScript(cand, "--baseline", base, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    const cost = at(payload, "paired", "cost", "median_delta_ci");
    assertEqual([at(cost, "interval"), at(cost, "coverage")], [[0.005, 0.0225], 1002 / 1024]);
    const latency = at(payload, "paired", "latency", "median_delta_ci");
    assertEqual([at(latency, "interval"), at(latency, "coverage")], [[0.2, 0.9], 1002 / 1024]);
  });

  // #20: the flag reaches the DP. The same pair is tested exactly at the default cap and declined, with the cap
  // named, under a tiny one; the sign test stands either way.
  test("test_max_exact_states_declines_the_permutation_test_from_the_cli", async () => {
    const [base, cand] = pair();
    let [rc, payload, err] = await runScript(cand, "--baseline", base, "--prices", fx.prices(),
      "--max-exact-states", "5");
    assertEqual(rc, 0, err);
    await subTests("metric", ["cost", "latency"], (metric) => {
      const block = at(payload, "paired", metric);
      assertFalse(at(block, "permutation_test", "tested"));
      assertIn("more than 5 distinct subset sums", at(block, "permutation_test", "reason"));
      assertTrue(at(block, "sign_test", "exact"));
    });
    [rc, payload, err] = await runScript(cand, "--baseline", base, "--max-exact-states", "0");
    assertEqual(rc, 2);
    assertIn("--max-exact-states", at(payload, "error"));
  });

  // The closest this script comes to the review's "2% better but 3x more expensive", and deliberately a partition:
  // dollars-per-net-fixed-case needs the discordant-pair count, and computing that here would be a second
  // implementation of stats.ts's pairing.
  test("test_the_partition_by_verdict_change_is_not_a_rate", async () => {
    const base = fx.writeRun("smoke-20260901T120000Z",
      [["c-1", "fail", float(1.0), 1000, 0], ["c-2", "pass", float(1.0), 1000, 0]]);
    const cand = fx.writeRun("smoke-20260902T120000Z",
      [["c-1", "pass", float(1.0), 5000, 0], ["c-2", "pass", float(1.0), 5000, 0]]);
    const [rc, payload, err] = await runScript(cand, "--baseline", base, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    const groups = at(payload, "paired", "by_verdict_change");
    assertEqual([at(groups, "changed", "n"), at(groups, "unchanged", "n")], [1, 1]);
    assertEqual(at(groups, "unchanged", "cost_usd_delta"), 0.01);
    assertNotIn("per_net", dumps(groups));
  });

  // SS5.6's rule restated. This script makes no decision, so a mismatched pair is a caveat on a number rather than a
  // refusal.
  test("test_a_mismatched_pair_warns_and_still_reports", async () => {
    const [base, cand] = pair();
    const results = loads(readText(join(cand, "results.json"))) as PyDict;
    results.set("dataset_version", 2);
    writeFileSync(join(cand, "results.json"), dumps(results));
    const [rc, payload, err] = await runScript(cand, "--baseline", base);
    assertEqual(rc, 0, err);
    assertIn("dataset_version", strs(at(payload, "paired", "comparability_warnings")).join(" "));
    assertEqual(at(payload, "paired", "n_paired"), 8);
  });

  test("test_the_scoring_version_is_the_key_not_the_plugin_version", async () => {
    // #38: a plugin release alone is no caveat; a scoring change is, and a run older than the field says it fell
    // back to harness_version.
    const edit = (r: string, fields: Record<string, unknown>): void => {
      for (const name of ["results.json", "manifest.yaml"]) {
        const doc = loads(readText(join(r, name))) as Dict;
        for (const [k, v] of Object.entries(fields)) doc.set(k, v);
        writeFileSync(join(r, name), dumps(doc));
      }
    };
    const warnings = async (base: string, cand: string): Promise<string> => {
      const [rc, payload, err] = await runScript(cand, "--baseline", base);
      assertEqual(rc, 0, err);
      return strs(at(payload, "paired", "comparability_warnings")).join(" ");
    };
    const [base, cand] = pair();
    edit(cand, { harness_version: "0.2.0" });
    assertNotIn("version", await warnings(base, cand));
    edit(cand, { scoring_version: 2 });
    assertIn("scoring_version: baseline 1, this run 2", await warnings(base, cand));
    edit(cand, { scoring_version: null, harness_version: "0.1.0" });
    assertIn("this run predates scoring_version", await warnings(base, cand));
    // Two pre-field runs at different releases differ on harness_version, and the note says so rather than blaming a
    // scoring version.
    edit(base, { scoring_version: null, harness_version: "0.0.9" });
    const text = await warnings(base, cand);
    assertIn("both runs predate scoring_version", text);
    assertIn("harness_version: baseline '0.0.9', this run '0.1.0'", text);
    assertNotIn("a different scoring version", text);
  });

  test("test_two_runs_sharing_no_case_is_a_fact_not_an_error", async () => {
    const base = fx.writeRun("smoke-20260901T120000Z", [["a-1", "pass", float(1.0), 10, 1]]);
    const cand = fx.writeRun("smoke-20260902T120000Z", [["b-1", "pass", float(1.0), 10, 1]]);
    const [rc, payload, err] = await runScript(cand, "--baseline", base);
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "paired", "n_paired"), 0);
    assertEqual(at(payload, "paired", "only_in_baseline"), ["a-1"]);
  });

  test("test_one_side_unpriced_withholds_the_paired_dollars", async () => {
    const [base, cand] = pair({ model: "m-9" });
    const [rc, payload, err] = await runScript(cand, "--baseline", base, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "paired", "cost", "status"), "unpriced");
    // ...and the latency half is unaffected by the pricing gap.
    assertEqual(at(payload, "paired", "latency", "n_paired"), 8);
  });
});

// -- the seal --------------------------------------------------------------

// The look ledger is a LINE COUNT and the seal is aggregate-only, so a cost report that lists holdout ids breaks
// both.
describe("TestHoldoutSeal", () => {
  const fx = costFixture();

  test("test_no_sealed_id_can_appear_because_cases_is_never_listed", async () => {
    const r = fx.writeRun("smoke-20260901T120000Z", [["visible-1", "pass", float(1.0), 1000, 100]],
      { holdout: { n: 2, passes: 1, gating_failures: 1 } });
    // The runner gives holdout cases ordinary directories (SS6); the seal is enforced at results.json, so a script
    // that LISTS cases/ leaks.
    fx.writeJson(join(r, "cases", "sealed-9", "trajectory.json"), {
      status: "ok",
      trajectory: { llm_calls: [{ model: "m-1", usage: { input_tokens: 999999, output_tokens: 0 } }] },
    });
    const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    const blob = dumps(payload);
    assertNotIn("sealed-9", blob);
    // ...and the sealed case's tokens are not in the total either.
    assertEqual(at(payload, "cost", "tokens", "input"), 1000);
    assertEqual(at(payload, "run", "holdout_excluded"), 2);
  });

  // #141 reads verdicts.jsonl for the sealed aggregate, and only there: sealedRows() alone opens it, sealedCost()
  // alone calls that, and nothing lists a directory.
  test("test_the_files_carrying_holdout_ids_are_opened_in_one_place", () => {
    const body = readText(join(SCRIPTS, "score_cost.ts"));
    for (const name of ["verdicts_for_stats.jsonl", "holdout-looks", "listdir", "scandir", "readdir", "opendir",
      "glob", "Glob", "walk("]) {
      assertNotIn(name, body, name);
    }
    assertEqual(body.split('"verdicts.jsonl"').length - 1, 1);
    const functions = compile("\\n(?:export )?(?:async )?function ").split(body) as string[];
    const readers = functions.slice(1).filter((f) => f.includes("VERDICTS)")).map((f) => split(f, "(", 1)[0]);
    assertEqual(readers, ["sealedRows"]);
    const callers = functions.slice(1)
      .filter((f) => {
        const after = split(f, "{", 1)[1];
        if (after === undefined) throw new Error("IndexError: list index out of range");
        return after.includes("sealedRows(");
      })
      .map((f) => split(f, "(", 1)[0]);
    assertEqual(callers, ["sealedCost"]);
  });
});

// -- cache accounting (#105) ------------------------------------------------

// What a run's manifest says when its trace is an AG-UI stream read as its own trace: the one source whose cache
// counts are declared parts of input_tokens.
const AG_UI = pd({ invocation: { response_format: "sse", sse: { protocol: "ag-ui" } }, traces: { source: "response" } });
const CACHE_TIERS = pd({ cache_read_per_mtok: "0.25", cache_write_per_mtok: "3.125" });
const M1 = (): Dict => at(PRICES, "models", "m-1") as Dict;

// -- every repeat (#129) ----------------------------------------------------

/** A decoded AG-UI response body as response.json records it: one run_usage entry per model call, in _sse's keys. */
function sseBody(...usages: unknown[]): Dict {
  return pd({ sse: { protocol: "ag-ui" }, text: "ok", run_usage: [...usages] });
}

// Three repeats of one cached case. Repeat 1 writes the cache, 2 and 3 read it (3 in two model calls). Priced with
// CACHE_TIERS (input 2.50, output 10.00, read 0.25, write 3.125 per Mtok):
//   1: 20k uncached 0.05 + 80k write 0.25 + 1k out 0.01 = 0.31
//   2: 20k uncached 0.05 + 80k read 0.02 + 1k out 0.01 = 0.08
//   3: 2 x (10k uncached 0.025 + 40k read 0.01 + 500 out 0.005) = 0.08
const REPEAT_USAGE: (Dict[] | null)[] = [
  [pd({ input_tokens: 100_000, output_tokens: 1_000, cache_write_input_tokens: 80_000 })],
  [pd({ input_tokens: 100_000, output_tokens: 1_000, cached_input_tokens: 80_000 })],
  Array(2).fill(pd({ input_tokens: 50_000, output_tokens: 500, cached_input_tokens: 40_000 })) as Dict[],
];
const usageAt = (i: number): Dict[] => REPEAT_USAGE[i] as Dict[];

// #141: a holdout run's every case is sealed, so `cost` priced nothing and the meter charged an estimate.
// cost.holdout_aggregate prices the sealed cases as totals, and withholds a total that would be one case's.
describe("TestHoldoutAggregate", () => {
  const fx = costFixture();
  const HOLDOUT_RUN = "holdout-20260901T120000Z";

  type Sealed = [string, number | null, number | null];

  /** A run whose `sealed` cases [(id, input, output), ...] have case directories and verdicts.jsonl rows but no
   * results.json row. */
  const sealedRun = (sealed: Sealed[], { visible = [], k = 1, verdictHoldout = true, summaryN = null, manifest = {} }:
    { visible?: CaseRow[]; k?: number; verdictHoldout?: boolean; summaryN?: number | null; manifest?: Overrides } = {},
  ): string => {
    const n = summaryN ?? sealed.length;
    const out = fx.writeRun(HOLDOUT_RUN, [...visible], {
      holdout: { n, passes: n, failures: 0, gating_failures: 0, looks_recorded: 1 },
      extra: merged({ k, mode: "holdout", selecting_split: "holdout" }, manifest),
    });
    const rows: Dict[] = visible.map((c) => pd({ case_id: c[0], verdict: c[1], set: "holdout", canary: false,
      gating: true, layers: {}, multi_turn: false, turns_sent: 1, failed_turn: null }));
    for (const [caseId, nIn, nOut] of sealed) {
      rows.push(pd({ case_id: caseId, verdict: "pass", set: "holdout", canary: false, gating: true, layers: {},
        multi_turn: false, turns_sent: 1, failed_turn: null }));
      const c = join(out, "cases", caseId);
      fx.writeJson(join(c, "verdict.json"), { case_id: caseId, verdict: "pass", holdout: verdictHoldout, k });
      if (nIn !== null) {
        fx.writeJson(join(c, "trajectory.json"), {
          status: "ok",
          trajectory: { llm_calls: [{ model: "m-1", usage: { input_tokens: nIn, output_tokens: nOut } }] },
        });
      }
    }
    writeFileSync(join(out, "verdicts.jsonl"), rows.map((r) => dumps(r) + "\n").join(""));
    return out;
  };

  const five = (): Sealed[] => Array.from({ length: 5 }, (_, i): Sealed => [`sealed-${i}`, 1000 * (i + 1), 100]);

  const assertNoSealedId = (payload: unknown, sealed: Sealed[]): void => {
    const blob = dumps(payload);
    for (const [caseId] of sealed) assertNotIn(caseId, blob);
  };

  test("test_a_holdout_run_is_priced_as_one_total", async () => {
    const sealed = five();
    const [rc, payload, err] = await runScript(sealedRun(sealed), "--prices", fx.prices());
    assertEqual(rc, 0, err);
    const agg = at(payload, "cost", "holdout_aggregate");
    assertEqual(at(agg, "status"), "priced");
    assertEqual(at(agg, "n"), 5);
    assertEqual(at(agg, "cases_with_usage"), 5);
    // 15k input at 2.50 + 500 output at 10.00 per Mtok.
    assertEqual(at(agg, "tokens"), { input: 15000, output: 500, total: 15500 });
    assertEqual(at(agg, "usd"), pyRound(0.0375 + 0.005, 6));
    // Totals only: no per-case row or mean, no model, no id.
    for (const key of ["models", "usd_per_case_with_trace", "unpriced_models"]) assertNotIn(key, agg);
    assertNoSealedId(payload, sealed);
    // The visible block says why it is empty, not "trace-less".
    assertEqual(at(payload, "cost", "status"), "unpriced");
    assertIn("every case in this run is sealed", at(payload, "cost", "reason"));
    assertIn("holdout_aggregate", at(payload, "declared_limits", "holdout"));
  });

  test("test_the_visible_cases_stay_out_of_the_aggregate", async () => {
    const sealed = five();
    const r = sealedRun(sealed, { visible: [["canary-1", "pass", float(1.0), 7, 3]] });
    const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "cost", "tokens", "total"), 10);
    assertEqual(at(payload, "cost", "holdout_aggregate", "tokens", "total"), 15500);
    assertNotIn("reason", at(payload, "cost"));
  });

  // Five sealed traces, four empty, zero or unusable: the "total" would be the fifth case's own usage (Grok's review
  // of #149).
  test("test_the_floor_counts_only_cases_that_spent_something", async () => {
    const empties: [string, unknown[]][] = [
      ["no llm call", []],
      ["zero tokens", [{ model: "m-1", usage: { input_tokens: 0, output_tokens: 0 } }]],
      ["unusable count", [{ model: "m-1", usage: { input_tokens: 1.5, output_tokens: 1 } }]],
    ];
    await subTests(([name]) => name, empties, async ([, calls]) => {
      rmSync(join(fx.reports, HOLDOUT_RUN), { recursive: true, force: true });
      const sealed: Sealed[] = [["sealed-big", 123457, 89],
        ...Array.from({ length: 4 }, (_, i): Sealed => [`sealed-${i}`, 1, 1])];
      const r = sealedRun(sealed);
      for (const [caseId] of sealed.slice(1)) {
        fx.writeJson(join(r, "cases", caseId, "trajectory.json"), { status: "ok", trajectory: { llm_calls: calls } });
      }
      const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
      assertEqual(rc, 0, err);
      const agg = at(payload, "cost", "holdout_aggregate");
      assertEqual(at(agg, "status"), "withheld");
      assertEqual(at(agg, "cases_with_usage"), 1);
      assertNotIn("123457", dumps(payload));
    });
  });

  test("test_no_model_name_or_per_case_mean_is_published", async () => {
    const sealed = five();
    const r = sealedRun(sealed);
    fx.writeJson(join(r, "cases", "sealed-0", "trajectory.json"), {
      status: "ok",
      trajectory: { llm_calls: [{ model: "only-sealed-model", usage: { input_tokens: 10, output_tokens: 1 } }] },
    });
    const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    const agg = at(payload, "cost", "holdout_aggregate");
    assertEqual(at(agg, "status"), "unpriced");
    assertEqual(at(agg, "unpriced_model_count"), 1);
    assertNotIn("only-sealed-model", dumps(payload));
    assertNotIn("usd", agg);
  });

  test("test_a_sealed_conversation_is_priced_over_its_turns", async () => {
    const sealed = five();
    const r = sealedRun(sealed);
    const rows = splitlines(readText(join(r, "verdicts.jsonl"))).map((line) => loads(line) as Dict);
    (rows[0] as Dict).set("multi_turn", true);
    (rows[0] as Dict).set("turns_sent", 2);
    writeFileSync(join(r, "verdicts.jsonl"), rows.map((row) => dumps(row) + "\n").join(""));
    for (const turn of [1, 2]) {
      fx.writeJson(join(r, "cases", "sealed-0", "turns", String(turn), "trajectory.json"), {
        status: "ok",
        trajectory: { llm_calls: [{ model: "m-1", usage: { input_tokens: 500, output_tokens: 50 } }] },
      });
    }
    const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    // sealed-0's 1000/100 single trajectory is replaced by 2 x 500/50.
    assertEqual(at(payload, "cost", "holdout_aggregate", "tokens", "total"), 15500);
  });

  test("test_a_sealed_set_it_cannot_reconcile_is_withheld_by_count", async () => {
    const cases: [string, { verdictHoldout?: boolean; summaryN?: number }][] = [
      ["not marked holdout", { verdictHoldout: false }],
      ["count disagrees", { summaryN: 6 }],
    ];
    await subTests(([name]) => name, cases, async ([, kw]) => {
      rmSync(join(fx.reports, HOLDOUT_RUN), { recursive: true, force: true });
      const sealed = five();
      const [rc, payload, err] = await runScript(sealedRun(sealed, kw), "--prices", fx.prices());
      assertEqual(rc, 0, err);
      const agg = at(payload, "cost", "holdout_aggregate");
      assertEqual(at(agg, "status"), "withheld");
      assertIn("could not be reconciled", at(agg, "reason"));
      assertNotIn("tokens", agg);
      assertNoSealedId(payload, sealed);
    });
  });

  test("test_an_unreadable_record_withholds_and_names_no_id", async () => {
    const sealed = five();
    const r = sealedRun(sealed);
    await subTests((text) => `text=${dumps(text)}`, ["not json\n", '{"case_id": "../x"}\n'], async (text) => {
      writeFileSync(join(r, "verdicts.jsonl"), text);
      const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
      assertEqual(rc, 0, err);
      const agg = at(payload, "cost", "holdout_aggregate");
      assertEqual(at(agg, "status"), "withheld");
      assertNoSealedId(payload, sealed);
    });
    unlinkSync(join(r, "verdicts.jsonl"));
    const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "cost", "holdout_aggregate", "status"), "withheld");
  });

  test("test_a_run_that_sealed_nothing_has_no_aggregate", async () => {
    const [rc, payload, err] = await runScript(fx.simple("smoke-20260901T120000Z"), "--prices", fx.prices());
    assertEqual(rc, 0, err);
    assertNotIn("holdout_aggregate", at(payload, "cost"));
  });

  // k = 3 under traces.source: response, the holdout plan's shape: all_repeats is the look's spend, the number the
  // meter wants.
  test("test_every_repeat_of_the_sealed_cases_is_totalled", async () => {
    const sealed = Array.from({ length: 5 }, (_, i): Sealed => [`sealed-${i}`, 100_000, 1_000]);
    const r = sealedRun(sealed, { k: 3, manifest: AG_UI });
    for (const [caseId] of sealed) {
      const c = join(r, "cases", caseId);
      REPEAT_USAGE.forEach((usage, idx) => {
        const n = idx + 1;
        fx.writeJson(join(c, "repeats", String(n), "response.json"),
          { case_id: caseId, repeat: n, body: sseBody(...(usage as Dict[])) });
      });
      const verdict = loads(readText(join(c, "verdict.json"))) as Dict;
      verdict.set("repeats", [1, 2, 3].map((n) => pd({ n, verdict: "pass", layers: {} })));
      fx.writeJson(join(c, "verdict.json"), verdict);
    }
    const prices = fx.prices({ models: { "m-1": merged(M1(), CACHE_TIERS) },
      aliases: { "<model attribute absent>": "m-1" } });
    let [rc, payload, err] = await runScript(r, "--prices", prices);
    assertEqual(rc, 0, err);
    let every = at(payload, "cost", "holdout_aggregate", "all_repeats");
    assertEqual(at(every, "status"), "priced");
    assertEqual(at(every, "repeats_sent"), 15);
    assertEqual(at(every, "cases_with_usage"), 5);
    // The all-sealed run's visible figures say where the spend is.
    assertIn("every case in this run is sealed", at(payload, "cost", "all_repeats", "reason"));
    assertIn("holdout_aggregate", at(payload, "declared_limits", "repeats"));
    assertNotIn("not priced here", at(payload, "declared_limits", "repeats"));
    assertEqual(at(every, "messages_with_usage"), 15);
    // 0.47 per case (TestEveryRepeat's arithmetic), five cases.
    assertEqual(at(every, "usd"), 2.35);
    assertEqual(at(every, "usd_per_message"), 0.156667);
    assertNotIn("models", every);
    assertNoSealedId(payload, sealed);
    // A stream that wrote no trajectory.json still leaves each repeat's usage: the representative figure is
    // withheld, all_repeats is not.
    for (const [caseId] of sealed) unlinkSync(join(r, "cases", caseId, "trajectory.json"));
    [rc, payload, err] = await runScript(r, "--prices", prices);
    assertEqual(rc, 0, err);
    const agg = at(payload, "cost", "holdout_aggregate");
    assertEqual(at(agg, "status"), "withheld");
    assertEqual(at(agg, "all_repeats", "usd"), 2.35);
    assertIn("all_repeats.usd", at(agg, "note"));
    // Below the floor the all-repeats figure is withheld as well.
    rmSync(join(r, "cases", "sealed-4", "repeats"), { recursive: true });
    const verdict = join(r, "cases", "sealed-4", "verdict.json");
    const doc = loads(readText(verdict)) as Dict;
    doc.set("repeats", [1, 2, 3].map((n) => pd({ n, verdict: "pass" })));
    fx.writeJson(verdict, doc);
    [rc, payload, err] = await runScript(r, "--prices", prices);
    assertEqual(rc, 0, err);
    every = at(payload, "cost", "holdout_aggregate", "all_repeats");
    assertEqual(at(every, "status"), "withheld");
    assertNotIn("usd", every);
  });
});

// -- one keep rule ---------------------------------------------------------

// `stats.ts` owns the only definition of "better" in this package. The 2026-08 review's fix implied a second one;
// this file reports beside it instead.
describe("TestNotADecision", () => {
  const fx = costFixture();

  // The review named a METHOD for this, a bootstrap, and it contradicts stats.ts's standard.
  // Declining it silently would leave a reader thinking it was overlooked.
  test("test_the_bootstrap_is_declined_by_name_in_the_payload", async () => {
    const r = fx.simple("smoke-20260901T120000Z");
    const [rc, payload, err] = await runScript(r);
    assertEqual(rc, 0, err);
    assertIn("bootstrap", at(payload, "declined"));
    assertIn("Monte Carlo", at(payload, "declined"));
  });

  // A number copied into a report leaves the code's comments behind. cached tokens, TTFT, retries and k>1 all change
  // what the figure means.
  test("test_the_limits_ride_in_the_payload_not_only_the_docstring", async () => {
    const r = fx.simple("smoke-20260901T120000Z");
    const [rc, payload, err] = await runScript(r);
    assertEqual(rc, 0, err);
    const limits = at(payload, "declared_limits");
    assertIn("cache", lower(dumps(limits)));
    assertIn("NOT MEASURED", at(limits, "ttft"));
    assertIn("retry_count", at(limits, "retries"));
    // #140: a visible id indexes response.json; what is missing is the attempts before the last, which the runner
    // does not keep.
    assertIn("NOT PRICED", at(limits, "retries"));
    assertIn("LAST", at(limits, "retries"));
    assertIn("one trace id", at(limits, "retries"));
    assertNotIn("sealed", at(limits, "retries"));
    assertIn("REPRESENTATIVE", at(limits, "repeats"));
    assertEqual(at(payload, "cost", "cache_accounting"), "none");
  });
});

// A cached agent was priced about 2x low (#105): normalize_trace dropped the cache counts, so every input token cost
// the input rate. The split is opt-in per model, and only where the source declares it.
describe("TestCacheAccounting", () => {
  const fx = costFixture();

  /** One case whose single LLM call has exactly this usage dict. */
  const cachedRun = (runId: string, usage: Dict, { model = "m-1", extra = {} }:
    { model?: string | null; extra?: Overrides } = {}): string => {
    const out = fx.writeRun(runId, [["c-1", "pass", float(1.0), 0, 0]], { extra });
    fx.writeJson(join(out, "cases", "c-1", "trajectory.json"), {
      status: "ok",
      trajectory: { trace_id: "t", agents: [], tool_calls: [], llm_calls: [{ model, duration_ms: 10, usage }], usage },
      checks: {},
    });
    return out;
  };

  // 1M input, of which 600k cache reads and 100k cache writes; 100k output.
  const USAGE = pd({ input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 600_000,
    cache_write_input_tokens: 100_000 });

  const tiered = (extra: Overrides = {}): string =>
    fx.prices(merged({ models: { "m-1": merged(M1(), CACHE_TIERS) } }, extra));

  test("test_both_tiers_price_each_part_separately", async () => {
    const r = cachedRun("smoke-20260901T120000Z", USAGE, { extra: AG_UI });
    const [rc, payload, err] = await runScript(r, "--prices", tiered());
    assertEqual(rc, 0, err);
    const cost = at(payload, "cost");
    assertEqual(at(cost, "status"), "priced");
    assertEqual(at(cost, "cache_accounting"), "priced");
    // 300k uncached x 2.50 + 600k x 0.25 + 100k x 3.125 + 100k x 10.00
    // = 0.75 + 0.15 + 0.3125 + 1.00
    assertEqual(at(cost, "usd"), 2.2125);
    assertEqual(at(cost, "tokens"), {
      input: 1_000_000, output: 100_000, total: 1_100_000,
      cache_read_input: 600_000, cache_write_input: 100_000,
      calls_reporting_cache: 1,
    });
    assertEqual(at(cost, "models", "m-1", "cache_read_input_tokens"), 600_000);
    assertNotIn("cache_warning", cost);
  });

  test("test_absent_tiers_price_as_before_and_say_so", async () => {
    const r = cachedRun("smoke-20260901T120000Z", USAGE, { extra: AG_UI });
    const [rc, payload, err] = await runScript(r, "--prices", fx.prices());
    assertEqual(rc, 0, err);
    const cost = at(payload, "cost");
    assertEqual(at(cost, "status"), "priced");
    // Every input token at the input rate, exactly today's figure.
    assertEqual(at(cost, "usd"), 3.5);
    assertEqual(at(cost, "cache_accounting"), "unpriced");
    for (const key of ["cache_read_per_mtok", "cache_write_per_mtok", "m-1"]) assertIn(key, at(cost, "cache_warning"));
  });

  // The same run, with and without cache counts, against the old table: the same dollars to the pico-USD, and a run
  // with no cache counts carries no cache field at all. A tiered table does not move a run that reported no cache
  // counts either.
  test("test_a_table_without_the_new_keys_prices_exactly_as_before", async () => {
    const plain = fx.writeRun("smoke-20260901T120000Z", [["c-1", "pass", float(1.0), 1_000_000, 100_000]],
      { extra: AG_UI });
    const cached = cachedRun("smoke-20260902T120000Z", USAGE, { extra: AG_UI });
    const old = fx.prices();
    const [, before] = await runScript(plain, "--prices", old);
    const [, after] = await runScript(cached, "--prices", old);
    const [, tieredOut] = await runScript(plain, "--prices", tiered());
    assertEqual(at(before, "cost", "usd"), 3.5);
    assertEqual(at(after, "cost", "usd"), at(before, "cost", "usd"));
    assertEqual(at(tieredOut, "cost", "usd"), at(before, "cost", "usd"));
    assertEqual(at(before, "cost", "cache_accounting"), "none");
    assertEqual(at(before, "cost", "tokens"), { input: 1_000_000, output: 100_000, total: 1_100_000 });
    const beforeCost = at(before, "cost") as PyDict;
    assertFalse(new Set(["cache_warning", "cache_note"].filter((k) => beforeCost.has(k))));
  });

  // An OTLP store (or a JSON body, or a data-path stream) does not say whether a cache count sits inside
  // input_tokens or beside it, so the split is not made.
  test("test_an_undeclared_source_reports_cache_counts_and_does_not_split", async () => {
    const manifests: Dict[] = [
      pd({}),
      pd({ traces: { source: "otlp-file" } }),
      pd({ invocation: { response_format: "json" }, traces: { source: "response" } }),
      pd({ invocation: { response_format: "sse", sse: { protocol: "data-path" } }, traces: { source: "response" } }),
      merged(AG_UI, { traces: { source: "otlp-file" } }),
    ];
    await subTests((m) => `manifest=${dumps(m)}`, manifests, async (manifest) => {
      rmSync(fx.reports, { recursive: true });
      mkdirSync(fx.reports);
      const r = cachedRun("smoke-20260901T120000Z", USAGE, { extra: manifest });
      const [rc, payload, err] = await runScript(r, "--prices", tiered());
      assertEqual(rc, 0, err);
      const cost = at(payload, "cost");
      assertEqual(at(cost, "usd"), 3.5);
      assertEqual(at(cost, "cache_accounting"), "none");
      assertIn("cache_note", cost);
      assertEqual(at(cost, "tokens", "cache_read_input"), 600_000);
    });
  });

  /** Two cases, one call each, the same USAGE, on these two models. */
  const twoModelRun = (runId: string, models: [string, string]): string => {
    const out = fx.writeRun(runId, [["c-1", "pass", float(1.0), 0, 0], ["c-2", "pass", float(1.0), 0, 0]],
      { extra: AG_UI });
    (["c-1", "c-2"] as const).forEach((caseId, i) => {
      fx.writeJson(join(out, "cases", caseId, "trajectory.json"), {
        status: "ok",
        trajectory: { trace_id: "t", agents: [], tool_calls: [],
          llm_calls: [{ model: models[i], duration_ms: 10, usage: USAGE }], usage: USAGE },
        checks: {},
      });
    });
    return out;
  };

  // All or nothing: m-1 split and m-2 unsplit would publish 5.7125, a figure that is neither the old price (7.0) nor
  // a corrected one.
  test("test_one_model_without_tiers_prices_the_whole_run_as_before", async () => {
    const r = twoModelRun("smoke-20260901T120000Z", ["m-1", "m-2"]);
    const models = pd({ "m-1": merged(M1(), CACHE_TIERS), "m-2": M1() });
    let [rc, payload, err] = await runScript(r, "--prices", fx.prices({ models }));
    assertEqual(rc, 0, err);
    const cost = at(payload, "cost");
    assertEqual(at(cost, "status"), "priced");
    assertEqual(at(cost, "usd"), 7.0);
    assertEqual(at(cost, "cache_accounting"), "unpriced");
    assertIn("m-2", at(cost, "cache_warning"));
    assertNotIn("m-1,", at(cost, "cache_warning"));
    // Both tiered: the split, case by case.
    models.set("m-2", models.get("m-1"));
    [rc, payload, err] = await runScript(r, "--prices", fx.prices({ models }));
    assertEqual(at(payload, "cost", "usd"), 2 * 2.2125);
    assertEqual(at(payload, "cost", "cache_accounting"), "priced");
  });

  // No table, or an unknown model beside a tiered one: no figure was published, so nothing was split out of one.
  test("test_withheld_dollars_never_say_priced_or_warn", async () => {
    const r = twoModelRun("smoke-20260901T120000Z", ["m-1", "m-x"]);
    await subTests((argv) => `argv=${dumps(argv)}`, [[], ["--prices", tiered()]], async (argv) => {
      const [rc, payload, err] = await runScript(r, ...argv);
      assertEqual(rc, 0, err);
      const cost = at(payload, "cost");
      assertEqual(at(cost, "status"), "unpriced");
      assertEqual(at(cost, "cache_accounting"), "unpriced");
      assertNotIn("cache_warning", cost);
    });
  });

  test("test_an_empty_model_string_is_not_the_absent_sentinel", async () => {
    const r = cachedRun("smoke-20260901T120000Z", USAGE, { model: "", extra: AG_UI });
    const [rc, payload, err] = await runScript(r, "--prices", tiered({ aliases: { "": "m-1" } }));
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "cost", "usd"), 2.2125);
  });

  test("test_one_tier_alone_is_refused", async () => {
    await subTests("field", keys(CACHE_TIERS), async (field) => {
      const models = pd({ "m-1": merged(M1(), new PyDict<unknown>([[field, at(CACHE_TIERS, field)]])) });
      const r = fx.simple("smoke-20260901T120000Z");
      const [rc, payload] = await runScript(r, "--prices", fx.prices({ models }));
      rmSync(r, { recursive: true });
      assertEqual(rc, 2);
      for (const key of keys(CACHE_TIERS)) assertIn(key, at(payload, "error"));
    });
  });

  test("test_a_float_tier_is_refused_like_any_price", async () => {
    const models = pd({ "m-1": merged(M1(), { cache_read_per_mtok: 0.25, cache_write_per_mtok: "3.125" }) });
    const [rc, payload] = await runScript(fx.simple("smoke-20260901T120000Z"), "--prices", fx.prices({ models }));
    assertEqual(rc, 2);
    assertIn("cache_read_per_mtok", at(payload, "error"));
  });

  test("test_cache_counts_larger_than_input_withhold_the_dollars", async () => {
    const usage = merged(USAGE, { cache_read_input_tokens: 950_000 });
    const r = cachedRun("smoke-20260901T120000Z", usage, { extra: AG_UI });
    const [rc, payload, err] = await runScript(r, "--prices", tiered());
    assertEqual(rc, 0, err);
    const cost = at(payload, "cost");
    assertEqual(at(cost, "status"), "unpriced");
    assertNotIn("usd", cost);
    assertEqual(at(cost, "calls_with_cache_over_input"), 1);
    // Withheld dollars split nothing out: never "priced".
    assertEqual(at(cost, "cache_accounting"), "unpriced");
  });

  test("test_a_bad_cache_count_is_an_unusable_count", async () => {
    const usage = merged(USAGE, { cache_write_input_tokens: "lots" });
    const r = cachedRun("smoke-20260901T120000Z", usage, { extra: AG_UI });
    const [rc, payload, err] = await runScript(r, "--prices", tiered());
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "cost", "status"), "unpriced");
    assertEqual(at(payload, "cost", "calls_with_unusable_token_count"), 1);
  });

  test("test_one_reported_tier_is_split_and_the_other_counts_zero", async () => {
    const usage = pd({ input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 400_000 });
    const r = cachedRun("smoke-20260901T120000Z", usage, { extra: AG_UI });
    const [rc, payload, err] = await runScript(r, "--prices", tiered());
    assertEqual(rc, 0, err);
    // 600k x 2.50 + 400k x 0.25 = 1.50 + 0.10
    assertEqual(at(payload, "cost", "usd"), 1.6);
    assertEqual(at(payload, "cost", "tokens", "cache_write_input"), 0);
  });

  // A `traces.source: response` span carries no gen_ai.request.model, so every such call is reported as `<model
  // attribute absent>`. Naming that string in `aliases` prices it; before #105 nothing could.
  test("test_the_absent_model_can_be_declared_by_the_name_reported", async () => {
    const r = cachedRun("smoke-20260901T120000Z", USAGE, { model: null, extra: AG_UI });
    let [rc, payload, err] = await runScript(r, "--prices", tiered());
    assertEqual(at(payload, "cost", "unpriced_models"), ["<model attribute absent>"]);
    [rc, payload, err] = await runScript(r, "--prices", tiered({ aliases: { "<model attribute absent>": "m-1" } }));
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "cost", "status"), "priced");
    assertEqual(at(payload, "cost", "usd"), 2.2125);
    // #153: the entry says which row priced it, not only the name seen.
    const entry = at(payload, "cost", "models", "<model attribute absent>");
    assertEqual(at(entry, "priced_as"), "m-1");
  });

  test("test_a_paired_diff_uses_each_runs_own_split", async () => {
    const base = cachedRun("smoke-20260901T120000Z", USAGE, { extra: AG_UI });
    const cand = cachedRun("smoke-20260902T120000Z",
      merged(USAGE, { cache_read_input_tokens: 0, cache_write_input_tokens: 0 }), { extra: AG_UI });
    const [rc, payload, err] = await runScript(cand, "--baseline", base, "--prices", tiered());
    assertEqual(rc, 0, err);
    const paired = at(payload, "paired", "cost");
    assertEqual(at(paired, "baseline_total_usd"), 2.2125);
    assertEqual(at(paired, "candidate_total_usd"), 3.5);
  });
});

// #129: a k=3 run on a cached app spent 0.47, not 3 x the 0.31 its representative repeat cost. Every repeat's
// response.json carries the usage, so it is priced, beside -- never instead of -- the old figure.
describe("TestEveryRepeat", () => {
  const fx = costFixture();

  const tiered = (): string => fx.prices({ models: { "m-1": merged(M1(), CACHE_TIERS) },
    aliases: { "<model attribute absent>": "m-1" } });

  const k3Run = ({ runId = "regression-20260901T120000Z", usages = REPEAT_USAGE, manifest = {} }:
    { runId?: string; usages?: (Dict[] | null)[]; manifest?: Overrides } = {}): string => {
    const m = merged(AG_UI, manifest);
    if (!m.has("k")) m.set("k", usages.length);
    const out = fx.writeRun(runId, [["c-1", "pass", float(1.0), 0, 0]], { extra: m });
    const c = join(out, "cases", "c-1");
    // The case-level trajectory is the representative repeat's: repeat 1.
    const first = usageAt(0)[0] as Dict;
    fx.writeJson(join(c, "trajectory.json"), {
      status: "ok",
      trajectory: { trace_id: "t", agents: [], tool_calls: [],
        llm_calls: [{ model: null, duration_ms: null, usage: {
          input_tokens: 100_000, output_tokens: 1_000,
          cache_write_input_tokens: at(first, "cache_write_input_tokens") } }],
        usage: {} },
      checks: {},
    });
    usages.forEach((usage, idx) => {
      const n = idx + 1;
      const body = usage !== null ? sseBody(...usage) : null;
      fx.writeJson(join(c, "repeats", String(n), "response.json"), { case_id: "c-1", repeat: n, body });
    });
    fx.writeJson(join(c, "verdict.json"), {
      case_id: "c-1", verdict: "pass",
      repeats: Array.from({ length: usages.length }, (_, i) => ({ n: i + 1, verdict: "pass", layers: {} })),
    });
    return out;
  };

  test("test_every_repeat_is_priced_and_the_representative_is_unchanged", async () => {
    const [rc, payload, err] = await runScript(k3Run(), "--prices", tiered());
    assertEqual(rc, 0, err);
    const cost = at(payload, "cost");
    // The old figure keeps its meaning: one representative repeat.
    assertEqual(at(cost, "usd"), 0.31);
    const every = at(cost, "all_repeats");
    assertEqual(at(every, "status"), "priced");
    assertEqual(at(every, "cache_accounting"), "priced");
    assertEqual(at(every, "usd"), 0.47);
    assertEqual([at(every, "k"), at(every, "repeats_sent"), at(every, "repeats_with_usage"),
      at(every, "repeats_without_usage"), at(every, "messages_with_usage")], [3, 3, 3, 0, 3]);
    assertEqual(at(every, "usd_per_message"), pyRound(0.47 / 3, 6));
    assertEqual(at(every, "tokens", "cache_read_input"), 160_000);
    assertEqual(at(every, "tokens", "cache_write_input"), 80_000);
    assertEqual(at(every, "tokens", "input"), 300_000);
    const limit = at(payload, "declared_limits", "repeats");
    assertIn("REPRESENTATIVE", limit);
    assertIn("all 3 repeats", limit);
    assertNotIn("roughly k", limit);
    assertNotIn("scratch directory that is deleted", limit);
  });

  test("test_a_repeat_with_no_usage_is_counted_not_priced_at_zero", async () => {
    const usages = [...REPEAT_USAGE.slice(0, 2), null];
    const [rc, payload, err] = await runScript(k3Run({ usages }), "--prices", tiered());
    assertEqual(rc, 0, err);
    const every = at(payload, "cost", "all_repeats");
    assertEqual([at(every, "repeats_with_usage"), at(every, "repeats_without_usage")], [2, 1]);
    assertEqual(at(every, "usd"), 0.39);
    const limit = at(payload, "declared_limits", "repeats");
    assertIn("priced 2 of 3 repeats", limit);
    assertIn("upper bound", limit);
    assertIn("cache", limit);
  });

  test("test_without_prices_the_tokens_of_every_repeat_still_report", async () => {
    const [rc, payload, err] = await runScript(k3Run());
    assertEqual(rc, 0, err);
    const every = at(payload, "cost", "all_repeats");
    assertEqual(at(every, "status"), "unpriced");
    assertNotIn("usd", every);
    assertEqual(at(every, "tokens", "input"), 300_000);
    assertIn("withheld", at(payload, "declared_limits", "repeats"));
  });

  test("test_another_trace_source_says_why_and_prices_no_repeat", async () => {
    const out = k3Run({ manifest: { traces: { source: "otlp-file" } } });
    const [rc, payload, err] = await runScript(out, "--prices", tiered());
    assertEqual(rc, 0, err);
    const every = at(payload, "cost", "all_repeats");
    assertEqual(at(every, "status"), "unpriced");
    assertIn("scratch directory", at(every, "reason"));
    assertNotIn("usd", every);
    const limit = at(payload, "declared_limits", "repeats");
    assertIn("overstates", limit);
  });

  test("test_k1_has_no_all_repeats_block", async () => {
    const [rc, payload, err] = await runScript(fx.simple("smoke-20260901T120000Z"), "--prices", fx.prices());
    assertEqual(rc, 0, err);
    assertNotIn("all_repeats", at(payload, "cost"));
    assertIn("sent once", at(payload, "declared_limits", "repeats"));
  });

  test("test_a_conversation_repeat_sums_the_turns_it_sent", async () => {
    const out = k3Run({ usages: REPEAT_USAGE.slice(0, 2) });
    const results = loads(readText(join(out, "results.json"))) as Dict;
    const row = at(results, "cases", 0) as Dict;
    row.set("multi_turn", true);
    row.set("turns_sent", 2);
    fx.writeJson(join(out, "results.json"), results);
    const c = join(out, "cases", "c-1");
    for (const t of [1, 2]) {
      fx.writeJson(join(c, "turns", String(t), "trajectory.json"), loads(readText(join(c, "trajectory.json"))));
    }
    // Repeat 1 sent two turns (0.31 each), repeat 2 one turn (0.08).
    for (const [n, turns] of [[1, [usageAt(0), usageAt(0)]], [2, [usageAt(1)]]] as [number, Dict[][]][]) {
      turns.forEach((usage, idx) => {
        fx.writeJson(join(c, "repeats", String(n), "turns", String(idx + 1), "response.json"),
          { body: sseBody(...usage) });
      });
    }
    fx.writeJson(join(c, "verdict.json"), {
      case_id: "c-1", verdict: "pass",
      repeats: [{ n: 1, verdict: "pass", turns_sent: 2 }, { n: 2, verdict: "pass", turns_sent: 1 }],
    });
    const [rc, payload, err] = await runScript(out, "--prices", tiered());
    assertEqual(rc, 0, err);
    const every = at(payload, "cost", "all_repeats");
    assertEqual(at(every, "usd"), 0.7);
    assertEqual(at(every, "messages_with_usage"), 3);
  });

  test("test_a_skipped_case_sent_no_repeat", async () => {
    const out = k3Run();
    fx.writeJson(join(out, "cases", "c-1", "verdict.json"), { case_id: "c-1", verdict: "skipped" });
    const [rc, payload, err] = await runScript(out, "--prices", tiered());
    assertEqual(rc, 0, err);
    const every = at(payload, "cost", "all_repeats");
    assertEqual(at(every, "repeats_sent"), 0);
    assertEqual(at(every, "status"), "unpriced");
  });
});

// -- against the real runner ----------------------------------------------

// The field names, checked against run_cases.ts and normalize_trace.ts rather than against this file's fixtures. "The
// data is already on disk" has been the wrong sentence five times in this wave; a synthetic trajectory.json would
// keep passing if the normalizer renamed `llm_calls[].usage`.
describe("TestAgainstTheRealRunner", () => {
  const cleanups = useCleanups();

  const tempState = (): [string, string] => {
    const tmp = mkdtempSync(join(tmpdir(), "evalup-cost-real-"));
    cleanups.add(() => rmSync(tmp, { recursive: true, force: true }));
    const state = join(tmp, ".evalup");
    mkdirSync(join(state, "reports"), { recursive: true });
    return [tmp, state];
  };

  const tracedPlan = (plan: Dict, spans: string): void => {
    const adapter = plan.get("adapter") as Dict;
    adapter.set("traces", pd({
      source: "otlp-file", convention: "gen_ai", correlation: "response-field:traceId", location: spans,
      completeness: { quiescence_ms: 10, max_wait_s: 2 },
    }));
    (adapter.get("invocation") as Dict).set("health_check",
      pd({ method: "POST", path: "/api/chat/ask", expect_status: [200] }));
    plan.set("capability_matrix", pd({ routing: { enabled: true }, cost_latency: { enabled: true } }));
  };

  const llmSpans = (traceId: string): Dict[] => [
    span(traceId, "aaaaaaaaaaaaaaa1", "invoke_agent", "units"),
    span(traceId, "aaaaaaaaaaaaaaa2", "chat", "llm", { attrs: {
      "gen_ai.request.model": "m-1", "gen_ai.usage.input_tokens": 1000, "gen_ai.usage.output_tokens": 100 } }),
  ];

  const runRunner = async (tmp: string, state: string, plan: Dict, runId: string): Promise<void> => {
    const planPath = join(tmp, "plan.json");
    writeFileSync(planPath, dumps(plan));
    const proc = await run([...cli(RUNNER), "--plan", planPath, "--out", join(state, "reports", runId)],
      { env: { EVAL_USER_ID: "1" } });
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
  };

  test("test_a_real_traced_run_is_priced_from_its_own_artifacts", async () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const [tmp, state] = tempState();
    const spans = join(tmp, "spans.json");
    writeFileSync(spans, dumps(otlp(llmSpans(traceId))));

    const app = await FakeApp.start(() => [200, pd({ message: "ok", traceId }), {}]);
    cleanups.add(() => app.close());
    const runId = "smoke-20260901T120000Z";
    const plan = makePlan(state, app.baseUrl, [makeCase("c-0001")], { run_id: runId });
    tracedPlan(plan, spans);
    await runRunner(tmp, state, plan, runId);

    const table = join(tmp, "prices.json");
    writeFileSync(table, dumps(PRICES));
    const [rc, payload, err] = await runScript(join(state, "reports", runId), "--prices", table);
    assertEqual(rc, 0, err);
    assertEqual(at(payload, "cost", "status"), "priced");
    assertEqual(at(payload, "cost", "tokens"), { input: 1000, output: 100, total: 1100 });
    assertEqual(at(payload, "cost", "usd"), pyRound(0.0025 + 0.001, 6));
    assertEqual(at(payload, "latency", "n"), 1);
  });

  // #141 on the runner's own artifacts: the sealed ids come from verdicts.jsonl, are confirmed by verdict.json, and
  // stay unsaid.
  test("test_a_real_holdout_run_is_priced_in_aggregate_only", async () => {
    // One trace id per request (the health check's first): a case that reused an earlier case's id would read no
    // trace (#195).
    const traceIds = Array.from({ length: 6 }, (_, n) => `4bf92f3577b34da6a3ce929d0e0e47${String(n).padStart(2, "0")}`);
    const [tmp, state] = tempState();
    const spans = join(tmp, "spans.json");
    writeFileSync(spans, dumps(otlp(traceIds.flatMap(llmSpans))));
    const sent = traceIds[Symbol.iterator]();
    const app = await FakeApp.start(() => {
      const next = sent.next();
      if (next.done) throw new Error("StopIteration");
      return [200, pd({ message: "ok", traceId: next.value }), {}];
    });
    cleanups.add(() => app.close());
    const runId = "holdout-20260901T120000Z";
    const sealed = Array.from({ length: 5 }, (_, i) => `sealed-${String(i).padStart(4, "0")}`);
    const plan = makePlan(state, app.baseUrl, sealed.map((c) => makeCase(c, { split: ["holdout"] })),
      { run_id: runId, mode: "holdout", selecting_split: "holdout" });
    tracedPlan(plan, spans);
    await runRunner(tmp, state, plan, runId);

    const table = join(tmp, "prices.json");
    writeFileSync(table, dumps(PRICES));
    const [rc, payload, err] = await runScript(join(state, "reports", runId), "--prices", table);
    assertEqual(rc, 0, err);
    const agg = at(payload, "cost", "holdout_aggregate");
    assertEqual(at(agg, "status"), "priced", dumps(agg));
    assertEqual(at(agg, "tokens"), { input: 5000, output: 500, total: 5500 });
    assertEqual(at(agg, "usd"), pyRound(5 * (0.0025 + 0.001), 6));
    const blob = dumps(payload);
    for (const caseId of sealed) assertNotIn(caseId, blob);
  });

  // cost_latency is a capability in profile-schema.md's matrix and is in TRACE_DEPENDENT_LAYERS, but it has NO row in
  // the contract's SS5 layer table and no entry in LAYER_ORDER -- deliberately, because a per-case cost VERDICT would
  // need a per-case budget and the case format has no such field. It is run-level, like score_routing (SS5.2).
  test("test_cost_latency_is_declared_but_is_not_a_per_case_layer", () => {
    assertIn("cost_latency", [...TRACE_DEPENDENT_LAYERS]);
    assertNotIn("cost_latency", [...LAYER_ORDER]);
    const contract = readText(join(ROOT, "docs", "runner-contract.md"));
    assertIn("### 5.7", contract);
    assertIn("score_cost.ts", contract);
  });
});
