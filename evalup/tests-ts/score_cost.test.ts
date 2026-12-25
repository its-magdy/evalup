// tests/test_score_cost.py's in-process tests, on scripts/score_cost.ts and scripts/stats.ts: TestExactStatistics
// (the three exact tests and the integer pricing), and the in-process halves of
// TestHoldoutAggregate.test_a_total_over_too_few_cases_is_withheld (score_cost.HOLDOUT_AGGREGATE_FLOOR) and
// TestNotADecision.test_the_output_carries_no_verdict_word_and_no_threshold (score_cost.FORBIDDEN_VERDICT_WORDS),
// which run main() in-process here on the same fixtures. The rest of tests/test_score_cost.py, which starts
// score_cost as a subprocess, is score_cost_b.test.ts (stage 6): it starts a FakeApp, and this file spawns CPython
// synchronously, so the two cannot share a file (support/no-spawnsync.test.ts).
//
// TestDecimalAgainstCPython is this port's own: the price parser (Decimal(str(raw)) * 10**6) against CPython's
// decimal module on a generated set of strings.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type JsonValue, PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { type PyFloat, comb, decimalScaled, toNumber } from "../scripts/_pynum.ts";
import {
  FORBIDDEN_VERDICT_WORDS,
  HOLDOUT_AGGREGATE_FLOOR,
  main,
  medianDiffCi,
  permutationTestExact,
  picoPerToken,
  signTestTwoSided,
} from "../scripts/score_cost.ts";
import { mcnemarExactPTwoSided } from "../scripts/stats.ts";
import { PYTHON, SCRIPTS, at, captureMain } from "./twins.ts";

const B = (xs: readonly number[]): bigint[] => xs.map((x) => BigInt(x));
const num = (x: JsonValue | undefined): number => toNumber(x as number | PyFloat);

describe("TestExactStatistics", () => {
  test("test_the_permutation_null_matches_literal_enumeration", () => {
    for (const diffs of [
      [3, -1, 4, 1, -5],
      [2, 2, 2],
      [7, -7, 1, 1],
      [10, -3, -3, -3, 1, 9],
    ]) {
      const observed = diffs.reduce((s, x) => s + x, 0);
      const values = diffs.filter((d) => d).map((d) => Math.abs(d));
      let brute = 0;
      for (let mask = 0; mask < 2 ** values.length; mask++) {
        let s = 0;
        values.forEach((a, i) => (s += mask & (1 << i) ? -a : a));
        if (Math.abs(s) >= Math.abs(observed)) brute++;
      }
      const expected = brute / 2 ** values.length;
      const got = num(permutationTestExact(B(diffs)).get("p_two_sided"));
      expect(got).toBeCloseTo(expected, 12);
    }
  });

  test("test_the_permutation_test_weights_magnitude_and_the_sign_test_does_not", () => {
    const diffs = B([-1, -1, -1, 10, 10, 10, 10, 10]);
    const sign = signTestTwoSided(diffs);
    const perm = permutationTestExact(diffs);
    expect([sign.get("candidate_higher"), sign.get("candidate_lower")]).toEqual([5, 3]);
    expect(num(sign.get("p_two_sided"))).toBeGreaterThan(0.7);
    expect(num(perm.get("p_two_sided"))).toBeLessThan(0.07);
  });

  test("test_one_dominating_case_makes_the_permutation_test_powerless", () => {
    const diffs = B([-1, -1, -1, -1, -1, -1, -1, 300]);
    expect(diffs.reduce((s, x) => s + x, 0n)).toBe(293n);
    expect(num(permutationTestExact(diffs).get("p_two_sided"))).toBe(1.0);
    expect(num(signTestTwoSided(diffs).get("p_two_sided"))).toBeLessThan(0.08);
  });

  test("test_the_sign_test_is_the_same_tail_stats_py_computes", () => {
    const diffs = B([1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1]);
    const got = num(signTestTwoSided(diffs).get("p_two_sided"));
    expect(got).toBeCloseTo(mcnemarExactPTwoSided(9, 3), 12);
    let s = 0n;
    for (let i = 0; i < 4; i++) s += comb(12, i);
    expect(got).toBeCloseTo((2 * Number(s)) / 2 ** 12, 12);
  });

  test("test_zero_differences_are_dropped_from_the_sign_test_and_counted", () => {
    const block = signTestTwoSided(B([0, 0, 5, -5, 5]));
    expect([block.get("n_zero"), block.get("n_nonzero")]).toEqual([2, 3]);
  });

  // #312: the interval used to be one order statistic too narrow at each end while the coverage of the right pair was
  // reported beside it. So these read the RANKS off the returned interval (on the values 1..m a value is its rank)
  // and never take them from the coverage, or from score_cost's own k.
  const ranks = (block: PyDict<JsonValue>): [number, number] => [num(at(block, "interval", 0)), num(at(block, "interval", 1))];
  const oneTo = (m: number): bigint[] => B(Array.from({ length: m }, (_, i) => i + 1));

  test("test_the_median_interval_is_the_published_one", () => {
    // [m, lower rank, upper rank, how many of the 2^m above-or-below patterns miss the median]. The lower rank is one
    // more than the critical value in the standard two-sided 5% sign-test table (0 at m = 6, 1 at 9, 5 at 20, 7 at 25).
    for (const [m, lo, hi, misses] of [
      [6, 1, 6, 2],
      [7, 1, 7, 2],
      [8, 1, 8, 2],
      [9, 2, 8, 20],
      [10, 2, 9, 22],
      [11, 2, 10, 24],
      [12, 3, 10, 158],
      [15, 4, 12, 1152],
      [20, 6, 15, 43400],
      [25, 8, 18, 1452412],
    ] as const) {
      const block = medianDiffCi(oneTo(m), 0.05);
      expect([m, ...ranks(block)]).toEqual([m, lo, hi]);
      expect(num(block.get("coverage"))).toBeCloseTo(1 - misses / 2 ** m, 12);
    }
  });

  test("test_the_median_interval_delivers_the_coverage_it_claims", () => {
    // [d_(lo), d_(hi)] covers the median exactly when lo <= B <= hi - 1, B ~ Binomial(m, 0.5) the number below it.
    const covers = (m: number, lo: number, hi: number): number => {
      let hits = 0n;
      for (let i = lo; i < hi; i++) hits += comb(m, i);
      return Number(hits) / 2 ** m;
    };
    let attained = 0;
    for (const alpha of [0.01, 0.05, 0.1, 0.32, 0.5, 0.9]) {
      for (let m = 1; m <= 50; m++) {
        const block = medianDiffCi(oneTo(m), alpha);
        if (block.get("interval") === null) {
          // Only where not even the full range attains it.
          expect(block.get("coverage_unattainable")).toBe(true);
          expect(covers(m, 1, m)).toBeLessThan(1 - alpha);
          continue;
        }
        attained++;
        const [lo, hi] = ranks(block);
        expect(lo).toBeLessThan(hi);
        expect(lo + hi).toBe(m + 1);
        expect(num(block.get("coverage"))).toBeCloseTo(covers(m, lo, hi), 12);
        expect(covers(m, lo, hi)).toBeGreaterThanOrEqual(1 - alpha - 1e-12);
        // The narrowest such pair: one order statistic in from each end falls short.
        expect(covers(m, lo + 1, hi - 1)).toBeLessThan(1 - alpha);
      }
    }
    expect(attained).toBeGreaterThan(200);
  });

  test("test_the_median_interval_covers_the_median_in_simulation", () => {
    // A fixed-seed generator (mulberry32), so the draws, and the result, are the same on every run.
    let state = 312;
    const uniform = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    // Both have median 0: a long right tail (an exponential less ln 2, scaled), and one with 40% ties at 0.
    const skewed = (): bigint => BigInt(Math.round(1e9 * (-Math.log(1 - uniform()) - Math.LN2)));
    const tied = (): bigint => {
      const u = uniform();
      return u < 0.3 ? -1n : u < 0.7 ? 0n : 5n;
    };
    const trials = 1000;
    for (const m of [6, 7, 10, 20]) {
      const run = (draw: () => bigint): [number, number] => {
        let hits = 0;
        let claimed = 0;
        for (let t = 0; t < trials; t++) {
          const block = medianDiffCi(Array.from({ length: m }, draw), 0.05);
          const [lo, hi] = ranks(block);
          if (lo <= 0 && 0 <= hi) hits++;
          claimed = num(block.get("coverage"));
        }
        return [hits / trials, claimed];
      };
      const [seen, claimed] = run(skewed);
      // Five standard errors: under 0.032 here, where the too-narrow interval was 0.07 to 0.19 short.
      const tolerance = 5 * Math.sqrt((claimed * (1 - claimed)) / trials);
      expect(Math.abs(seen - claimed)).toBeLessThan(tolerance);
      const [seenTied, claimedTied] = run(tied);
      expect(seenTied).toBeGreaterThan(claimedTied - tolerance); // ties only add coverage (the skewed draw is what catches #312)
    }
  });

  test("test_the_median_interval_excludes_zero_exactly_when_the_sign_test_rejects", () => {
    for (let m = 6; m <= 30; m++) {
      for (let up = 0; up <= m; up++) {
        const diffs = B(Array.from({ length: m }, (_, i) => (i < up ? i + 1 : -(i + 1))));
        const [lo, hi] = ranks(medianDiffCi(diffs, 0.05));
        const rejects = num(signTestTwoSided(diffs).get("p_two_sided")) <= 0.05;
        expect([m, up, lo > 0 || hi < 0]).toEqual([m, up, rejects]);
      }
    }
  });

  test("test_the_median_interval_sorts_keeps_ties_and_holds_its_point", () => {
    const block = medianDiffCi(B([7, 0, -4, 0, 7, 0, 12, -4, 0, 7]), 0.05); // -4 -4 0 0 0 0 7 7 7 12
    expect([block.get("point"), ...ranks(block)].map((v) => num(v))).toEqual([0, -4, 7]);
    const odd = medianDiffCi(B([9, -2, 4, 1, 30, 6, 5]), 0.05); // -2 1 4 5 6 9 30
    expect([odd.get("point"), ...ranks(odd)].map((v) => num(v))).toEqual([5, -2, 30]);
    const flat = medianDiffCi(B([3, 3, 3, 3, 3, 3]), 0.05);
    expect([flat.get("point"), ...ranks(flat)].map((v) => num(v))).toEqual([3, 3, 3]);
  });

  test("test_below_six_pairs_no_interval_attains_the_coverage", () => {
    for (const m of [1, 2, 3, 4, 5]) {
      const block = medianDiffCi(B(Array.from({ length: m }, (_, i) => i)), 0.05);
      expect(block.get("interval")).toBeNull();
      expect(block.get("coverage_unattainable")).toBe(true);
      expect(block.get("reason")).toContain("statement about n");
      // What the full range does cover: 1 - 2^(1-m).
      expect(block.get("reason")).toContain(`with probability ${(1 - 2 / 2 ** m).toFixed(4)}`);
    }
    expect(medianDiffCi(B([1, 2, 3, 4, 5, 6]), 0.05).get("interval")).not.toBeNull();
  });

  test("test_the_exact_test_is_declined_past_the_cap_not_approximated", () => {
    const block = permutationTestExact(
      B(Array.from({ length: 40 }, (_, i) => 10 ** 6 + i)),
      500,
    );
    expect(block.get("tested")).toBe(false);
    expect(block.get("reason")).toContain("declines the test");
    expect(block.has("p_two_sided")).toBe(false);
  });

  test("test_the_cap_binds_on_spread_not_on_m", () => {
    const wide = permutationTestExact(
      B(Array.from({ length: 20 }, (_, i) => 2 ** i)),
      5000,
    );
    const narrow = permutationTestExact(B(Array.from({ length: 200 }, () => 400)), 5000);
    expect(wide.get("tested")).toBe(false);
    expect(narrow.get("tested")).toBe(true);
    expect(narrow.get("null_states")).toBe(201);
  });

  test("test_no_sampling_and_no_normal_approximation_anywhere", () => {
    // Python reads score_cost.py as an AST for an import of a random source or a call into the normal
    // distribution. The port's equivalent, on its code below the leading comment block: no random source, no
    // normal-distribution helper, no square root.
    const lines = readFileSync(join(SCRIPTS, "score_cost.ts"), "utf8").split("\n");
    const firstCode = lines.findIndex((line) => !line.startsWith("//"));
    const code = lines.slice(firstCode).join("\n");
    for (const banned of [
      "Math.random",
      "node:crypto",
      "randomInt",
      "getRandomValues",
      "normalInvCdf",
      "NormalDist",
      "inv_cdf",
      "sqrt",
      "erf",
      "gauss",
      "shuffle",
    ]) {
      expect(code).not.toMatch(new RegExp(`(?<![A-Za-z0-9_])${banned.replace(".", "[.]")}(?![A-Za-z0-9_])`));
    }
    expect(code).not.toMatch(/from "\.\/stats\.ts"[^\n]*(zSum|minDetectableEffect)/);
  });

  test("test_pricing_is_integer_arithmetic_so_a_no_change_pair_is_exactly_zero", () => {
    const rate = picoPerToken("input_per_mtok", "m", "2.50");
    expect(rate).toBe(2_500_000n);
    const perCase = [1013n, 7717n, 90011n].map((n) => n * rate);
    expect(perCase.map((a, i) => a - (perCase[i] as bigint)).reduce((s, x) => s + x, 0n)).toBe(0n);
  });
});

// -- in-process main() on the Python tests' fixtures ------------------------

const PRICES = {
  schema: "evalup/price-table/1",
  as_of: "2026-09-01",
  currency: "USD",
  source: "vendor pricing page, read 2026-09-01",
  models: { "m-1": { input_per_mtok: "2.50", output_per_mtok: "10.00" } },
};

class CostCase {
  readonly tmp = mkdtempSync(join(tmpdir(), "evalup-cost-"));
  readonly reports = join(this.tmp, "reports");
  constructor() {
    mkdirSync(this.reports, { recursive: true });
  }
  cleanup(): void {
    rmSync(this.tmp, { recursive: true, force: true });
  }
  writeJson(path: string, obj: unknown): string {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(obj, null, 2));
    return path;
  }
  prices(): string {
    return this.writeJson(join(this.tmp, "prices.json"), PRICES);
  }
  writeRun(
    runId: string,
    cases: [string, string, number, number, number][],
    opts: { holdout?: unknown; k?: number; mode?: string; selecting_split?: string } = {},
  ): string {
    const out = join(this.reports, runId);
    mkdirSync(join(out, "cases"), { recursive: true });
    const manifest = {
      run_id: runId,
      mode: opts.mode ?? "smoke",
      k: opts.k ?? 1,
      selecting_split: opts.selecting_split ?? "smoke",
      harness_version: "0.1.0",
      scoring_version: 1,
      dataset_version: 1,
      app: { name: "app", git_sha: "aaaa" },
    };
    this.writeJson(join(out, "manifest.yaml"), manifest);
    const rows = [];
    for (const [caseId, verdict, latency, nIn, nOut] of cases) {
      rows.push({ case_id: caseId, verdict, gating: true, layers: { http: "pass" }, latency_s: latency });
      this.writeJson(join(out, "cases", caseId, "trajectory.json"), {
        status: "ok",
        trajectory: {
          trace_id: "t",
          agents: [],
          tool_calls: [],
          llm_calls: [{ model: "m-1", duration_ms: 10, usage: { input_tokens: nIn, output_tokens: nOut } }],
          usage: { input_tokens: nIn, output_tokens: nOut },
        },
        checks: {},
      });
    }
    this.writeJson(join(out, "results.json"), {
      run_id: runId,
      harness_version: "0.1.0",
      scoring_version: 1,
      dataset_version: 1,
      mode: "smoke",
      cases: rows,
      summary: {
        status: "ok",
        n: rows.length,
        passes: rows.filter((r) => r.verdict === "pass").length,
        holdout: opts.holdout ?? null,
      },
      exit_code: 0,
    });
    return out;
  }
  sealedRun(sealed: [string, number | null, number | null][]): string {
    const n = sealed.length;
    const out = this.writeRun("holdout-20260901T120000Z", [], {
      mode: "holdout",
      selecting_split: "holdout",
      holdout: { n, passes: n, failures: 0, gating_failures: 0, looks_recorded: 1 },
    });
    const rows = [];
    for (const [caseId, nIn, nOut] of sealed) {
      rows.push({
        case_id: caseId,
        verdict: "pass",
        set: "holdout",
        canary: false,
        gating: true,
        layers: {},
        multi_turn: false,
        turns_sent: 1,
        failed_turn: null,
      });
      const c = join(out, "cases", caseId);
      this.writeJson(join(c, "verdict.json"), { case_id: caseId, verdict: "pass", holdout: true, k: 1 });
      if (nIn !== null) {
        this.writeJson(join(c, "trajectory.json"), {
          status: "ok",
          trajectory: { llm_calls: [{ model: "m-1", usage: { input_tokens: nIn, output_tokens: nOut } }] },
        });
      }
    }
    writeFileSync(join(out, "verdicts.jsonl"), rows.map((r) => JSON.stringify(r) + "\n").join(""));
    return out;
  }
}

function runMain(argv: string[]): { code: number; payload: PyDict } {
  const { code, stdout } = captureMain(() => main(argv));
  return { code, payload: loads(stdout) as PyDict };
}

describe("TestHoldoutAggregate", () => {
  test("test_a_total_over_too_few_cases_is_withheld", () => {
    const five = Array.from({ length: 5 }, (_, i) => [`sealed-${i}`, 1000 * (i + 1), 100] as [string, number, number]);
    for (const sealed of [
      [["sealed-only", 123457, 89]],
      five.slice(0, 4),
      [...five.slice(0, 4), ["sealed-untraced", null, null]],
    ] as [string, number | null, number | null][][]) {
      const c = new CostCase();
      try {
        const { code, payload } = runMain([c.sealedRun(sealed), "--prices", c.prices()]);
        expect(code).toBe(0);
        const agg = at(payload, "cost", "holdout_aggregate") as PyDict;
        expect(agg.get("status")).toBe("withheld");
        expect(new Set(agg.keys())).toEqual(new Set(["n", "floor", "status", "reason", "cases_with_usage", "note"]));
        expect(agg.get("floor")).toBe(HOLDOUT_AGGREGATE_FLOOR);
        const blob = dumps(payload);
        for (const [caseId] of sealed) expect(blob).not.toContain(caseId);
        expect(blob).not.toContain("123457");
      } finally {
        c.cleanup();
      }
    }
  });
});

describe("TestNotADecision", () => {
  test("test_the_output_carries_no_verdict_word_and_no_threshold", () => {
    const c = new CostCase();
    try {
      const base = c.writeRun("smoke-20260901T120000Z", [["c-1", "pass", 1.0, 1000, 100]]);
      const cand = c.writeRun("smoke-20260902T120000Z", [["c-1", "pass", 9.0, 90000, 100]]);
      const { code, payload } = runMain([cand, "--baseline", base, "--prices", c.prices()]);
      expect(code).toBe(0);
      const keys = new Set<string>();
      const walk = (node: unknown): void => {
        if (node instanceof PyDict) {
          for (const [k, v] of node as PyDict<JsonValue>) {
            keys.add(k);
            walk(v);
          }
        } else if (Array.isArray(node)) {
          for (const v of node) walk(v);
        }
      };
      walk(payload);
      for (const word of FORBIDDEN_VERDICT_WORDS) expect(keys.has(word)).toBe(false);
      expect(payload.get("not_a_decision")).toContain("evalup stats");
    } finally {
      c.cleanup();
    }
  });
});

// -- the price parser against CPython ---------------------------------------

/** A deterministic generator (xorshift32), so a failure names a reproducible string. */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

const PIECES = [
  "0", "1", "2", "5", "9", "00", "12", "250", "1000000", "3.125", ".", ".5", "5.", "e", "E", "e-", "e+", "-", "+",
  "_", "__", " ", "\t", "　", "\u0085", "\u001c", " ", "​", "﻿", "٣", "١٢", "５", "\u{1D7D9}",
  "²", "Ⅻ", "x", ",", "inf", "Infinity", "nan", "NaN", "sNaN", "e6", "e-6", "e-7", "e999999", "e-999999",
  "e-1000026", "e-1000033", "e-1000032", "e999999999999999999", "e1000000000000000000",
  "e-1999999999999999997", "e-1999999999999999998", "e-1999999999999999990", "e99999999999999999999",
  "0000000000000000000000000000001", "9999999999999999999999999999", "99999999999999999999999999999",
  "0.0000025", "0.000001", "0.0000001", "1e-6", "2.5e-6", "-0", "0e0",
];

describe("TestDecimalAgainstCPython", () => {
  test("decimalScaled is Decimal(text) * 10**6 as pico_per_token reads it, on generated strings", () => {
    const r = rng(20261209);
    // A product near 10^999999 is a million-digit int: a few by hand, not in the random mix.
    const texts: string[] = [...PIECES, "1e999993", "9.999999999999999999999999999e999992", "1e999992", "1e3994"];
    for (let i = 0; i < 6000; i++) {
      const n = 1 + Math.floor(r() * 5);
      let s = "";
      for (let j = 0; j < n; j++) s += PIECES[Math.floor(r() * PIECES.length)] as string;
      texts.push(s);
    }
    // CPython's verdict for each, in pico_per_token's order of checks: the constructor, `value < 0` (a NaN
    // raises), the multiplication (decimal.Overflow), int() of an infinity, the integral check.
    const script = String.raw`
import decimal, json, sys
sys.set_int_max_str_digits(0)
out = []
for text in json.loads(sys.stdin.read()):
    try:
        v = decimal.Decimal(text)
    except decimal.InvalidOperation:
        out.append("invalid"); continue
    if v.is_nan():
        out.append("nan"); continue
    if v < 0:
        out.append("negative"); continue
    try:
        sc = v * 10 ** 6
    except decimal.Overflow:
        out.append("overflow"); continue
    if sc.is_infinite():
        out.append("infinite"); continue
    if sc != sc.to_integral_value():
        out.append("fractional"); continue
    if sc != 0 and sc.adjusted() >= 4000:
        out.append(f"ok {sc.adjusted() + 1} digits"); continue
    out.append("ok " + str(int(sc)))
print(json.dumps(out))
`;
    const p = Bun.spawnSync([PYTHON, "-I", "-c", script], {
      stdin: new TextEncoder().encode(JSON.stringify(texts)),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(p.stderr.toString()).toBe("");
    const want = JSON.parse(p.stdout.toString()) as string[];
    expect(want.length).toBe(texts.length);
    const differ: string[] = [];
    texts.forEach((text, i) => {
      const got = decimalScaled(text, 6);
      let g: string = got.kind;
      if (got.kind === "ok") {
        const digits = got.value.toString();
        g = digits.length > 4000 ? `ok ${digits.length} digits` : `ok ${digits}`;
      }
      if (g !== want[i]) differ.push(`${JSON.stringify(text)}: CPython ${want[i]}, port ${g}`);
    });
    expect(differ).toEqual([]);
    // The generated set reaches every outcome.
    expect(new Set(want.map((w) => w.split(" ")[0]))).toEqual(
      new Set(["invalid", "nan", "negative", "overflow", "infinite", "fractional", "ok"]),
    );
  });
});
