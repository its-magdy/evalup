// The exact binomials under `evalup stats` and the paired block of `evalup score-cost` (#349).
//
// They used to turn the count into a float before scaling it down, which raised OverflowError from about 1,024 cases.
// The keep rule reads the posterior, so below that limit every value must stay what it was to the last bit:
// GOLDEN and SAMPLES were taken from the code before the change (commit b3e0167), bit pattern by bit pattern. Above
// it, the expected values are Python's: fractions.Fraction over math.comb, rounded to a float once.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type JsonValue, type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { medianDiffCi } from "../scripts/score_cost.ts";
import {
  type Keep, binomOneSidedP, keepDecision, mcnemarExactPTwoSided, posteriorProbImprovement, smallestKeeps,
} from "../scripts/stats.ts";
import { at, runCli } from "./twins.ts";

/** A float's bit pattern, so 0.1 + 0.2 is not 0.3 here. */
function bits(x: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  return view.getBigUint64(0).toString(16).padStart(16, "0");
}
const sha = (parts: readonly string[]): string => new Bun.CryptoHasher("sha256").update(parts.join("\n")).digest("hex").slice(0, 32);

/** Every (fixed, broken) with fixed + broken <= 120, and every tail of n <= 120. */
const small = (f: (k: number, n: number) => number): string => {
  const out: string[] = [];
  for (let n = 0; n <= 120; n++) for (let k = 0; k <= n; k++) out.push(bits(f(k, n)));
  return sha(out);
};
const THRESHOLDS = [0.95, 0.8, 0.99, 0.5, 0, 1];
const keepTable = (n: number, threshold: number, noise: number): string =>
  smallestKeeps(n, threshold, noise).map((k) => `${k.fixed}/${k.broken}/${k.net}`).join(" ");

/** Digests of the values the code before #349 gave. */
const GOLDEN: Record<string, [string, () => string]> = {
  "binom_one_sided_p": ["4a5176c9b0a8e14f8c4c10fc8c7a49be", () => small((k, n) => binomOneSidedP(k, n))],
  "posterior_prob_improvement": ["a96293865af1a3e3db9b09a4e6702920", () => small((k, n) => posteriorProbImprovement(k, n - k))],
  "mcnemar_exact_p_two_sided": ["eb7f221e7cafa3f069f2066f4b3cf00e", () => small((k, n) => mcnemarExactPTwoSided(k, n - k))],
  "median_diff_ci": ["3013a9228a89608530f21e6fdedb8b28", () => {
    const out: string[] = [];
    for (const alpha of [0.05, 0.01, 0.32, 0.999, 1e-12]) {
      for (let m = 1; m <= 120; m++) out.push(dumps(medianDiffCi(Array.from({ length: m }, (_, i) => BigInt(i + 1)), alpha)));
    }
    return sha(out);
  }],
  "smallest_keeps": ["8bcd34883de7916857cdea3c6bfa2f7c", () => {
    const out: string[] = [];
    for (const t of THRESHOLDS) for (let n = 1; n <= 30; n++) for (let z = 0; z <= n + 1; z++) out.push(keepTable(n, t, z));
    for (const t of THRESHOLDS) out.push(keepTable(90, t, 0), keepTable(90, t, 17));
    return sha(out);
  }],
};

/** [k, n, binom_one_sided_p(k, n), posterior_prob_improvement(k, n - k)] up to the last n that always worked. */
const SAMPLES: [number, number, string, string][] = [
  [0, 128, "3ff0000000000000", "37e0000000000000"],
  [42, 128, "3fefffc25ef64d0b", "3f0822743523c373"],
  [64, 128, "3fe1204d2abf6a52", "3fe0000000000000"],
  [75, 128, "3fa02157f4a9dfa8", "3fef29aecc7fdfa5"],
  [128, 128, "37f0000000000000", "3ff0000000000000"],
  [0, 257, "3ff0000000000000", "2fd0000000000000"],
  [85, 257, "3feffffff80a557d", "3e586b22b711c947"],
  [128, 257, "3fe196894aa637ad", "3fde6976b559c853"],
  [144, 257, "3f9f46acdb29d5d9", "3fef25472cd83fc5"],
  [257, 257, "2fe0000000000000", "3ff0000000000000"],
  [0, 400, "3ff0000000000000", "26e0000000000000"],
  [133, 400, "3fefffffffff5aa2", "3d9f62396ac60bfd"],
  [200, 400, "3fe0a34dfe40c80c", "3fe0000000000000"],
  [220, 400, "3f9a21f1b23d8f3b", "3fef4513babd42a3"],
  [400, 400, "26f0000000000000", "3ff0000000000000"],
  [0, 511, "3ff0000000000000", "1ff0000000000000"],
  [170, 511, "3fefffffffffffba", "3d0a9a4c9285be63"],
  [255, 511, "3fe120b95b98ad01", "3fdedf46a46752ff"],
  [278, 511, "3f9a5d8a33dabc1e", "3fef4106c902aaa3"],
  [511, 511, "2000000000000000", "3ff0000000000000"],
  [0, 700, "3ff0000000000000", "1420000000000000"],
  [233, 700, "3ff0000000000000", "3c10d0ca5e80c033"],
  [350, 700, "3fe07b7ad38e8b10", "3fe0000000000000"],
  [376, 700, "3f9b8ef0b52a4c96", "3fef3572b140feef"],
  [700, 700, "1430000000000000", "3ff0000000000000"],
  [0, 850, "3ff0000000000000", "0ac0000000000000"],
  [283, 850, "3ff0000000000000", "3b49a0888771a0c8"],
  [425, 850, "3fe070102a60eb3c", "3fe0000000000000"],
  [454, 850, "3f99dc5a69393be0", "3fef409defe9f09c"],
  [850, 850, "0ad0000000000000", "3ff0000000000000"],
  [0, 999, "3ff0000000000000", "0170000000000000"],
  [333, 999, "3ff0000000000000", "3a8a7f8da805352d"],
  [499, 999, "3fe0cea4b283beff", "3fdf315b4d7c4101"],
  [531, 999, "3f99798ecad77545", "3fef42642953e756"],
  [999, 999, "0180000000000000", "3ff0000000000000"],
  [0, 1000, "3ff0000000000000", "0160000000000000"],
  [333, 1000, "3ff0000000000000", "3a83d32faa4d7f05"],
  [500, 1000, "3fe067525941df80", "3fe0000000000000"],
  [532, 1000, "3f97b37ad5831532", "3fef4fba480d4c91"],
  [1000, 1000, "0170000000000000", "3ff0000000000000"],
  [0, 1021, "3ff0000000000000", "0010000000000000"],
  [340, 1021, "3ff0000000000000", "3a67e5a3904cee39"],
  [510, 1021, "3fe0cc6880024958", "3fdf33977ffdb6a8"],
  [542, 1021, "3f9ac50d6924b906", "3fef387e039e03d2"],
  [1021, 1021, "0020000000000000", "3ff0000000000000"],
  [0, 1022, "3ff0000000000000", "0008000000000000"],
  [340, 1022, "3ff0000000000000", "3a61df004acdf6a3"],
  [511, 1022, "3fe06634400124ac", "3fe0000000000000"],
  [543, 1022, "3f98f03f8c3f85cd", "3fef46476d661c5a"],
  [1022, 1022, "0010000000000000", "3ff0000000000000"],
  [0, 1023, "3ff0000000000000", ""],
  [341, 1023, "3ff0000000000000", ""],
  [511, 1023, "3fe0cc3565e248c5", ""],
  [543, 1023, "3f9ae3544e57cabc", ""],
  [1023, 1023, "0008000000000000", ""],
];

describe("TestBelowTheOldLimit", () => {
  for (const [name, [golden, values]] of Object.entries(GOLDEN)) {
    test(`test_${name}_is_unchanged_to_the_last_bit`, () => {
      expect(values()).toBe(golden);
    });
  }

  test("test_sampled_sizes_up_to_1023_are_unchanged_to_the_last_bit", () => {
    for (const [k, n, tail, posterior] of SAMPLES) {
      expect([k, n, bits(binomOneSidedP(k, n))]).toEqual([k, n, tail]);
      if (posterior) expect([k, n, bits(posteriorProbImprovement(k, n - k))]).toEqual([k, n, posterior]);
    }
  });

  test("test_smallest_keeps_is_the_first_split_keep_decision_keeps", () => {
    // The definition it replaced: for each number broken, try every number fixed.
    const brute = (n: number, threshold: number, noise: number): Keep[] => {
      const out: Keep[] = [];
      for (let b = 0; b <= n; b++) {
        for (let f = b + 1; f <= n - b; f++) {
          if (!keepDecision(posteriorProbImprovement(f, b), (f - b) / n, threshold, f + b, noise)[0]) continue;
          out.push({ fixed: f, broken: b, net: f - b });
          break;
        }
      }
      return out;
    };
    for (const t of THRESHOLDS) {
      for (const n of [1, 2, 5, 6, 13, 24, 57]) {
        for (const z of [0, 1, 4, 11, 24]) expect([t, n, z, smallestKeeps(n, t, z)]).toEqual([t, n, z, brute(n, t, z)]);
      }
    }
  });
});

const TMP = mkdtempSync(join(tmpdir(), "evalup-binomials-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

function verdicts(name: string, n: number, pass: (i: number) => boolean): string {
  const path = join(TMP, `${name}.jsonl`);
  writeFileSync(path, Array.from({ length: n }, (_, i) => `{"case_id": "c${i}", "verdict": "${pass(i) ? "pass" : "fail"}"}\n`).join(""));
  return path;
}

/** A finished run of `latencies.length` cases, one latency each, in milliseconds. */
function costRun(runId: string, latencies: readonly number[]): string {
  const dir = join(TMP, runId);
  mkdirSync(join(dir, "cases"), { recursive: true });
  const common = { run_id: runId, mode: "smoke", harness_version: "0.6.0", scoring_version: 3, dataset_version: 1 };
  writeFileSync(join(dir, "manifest.yaml"),
    JSON.stringify({ ...common, k: 1, selecting_split: "smoke", app: { name: "app", git_sha: "aaaa" } }));
  writeFileSync(join(dir, "results.json"), JSON.stringify({
    ...common,
    cases: latencies.map((ms, i) => ({ case_id: `c${i}`, verdict: "pass", gating: true, layers: { http: "pass" }, latency_s: ms / 1000 })),
    summary: { status: "ok", n: latencies.length, passes: latencies.length, holdout: null },
    exit_code: 0,
  }));
  return dir;
}

const json = (r: { code: number; stdout: string; stderr: string }): PyDict => {
  expect([r.code, r.stderr]).toEqual([0, ""]);
  return loads(r.stdout) as PyDict;
};

describe("TestAboveTheOldLimit", () => {
  // [fixed, broken, p_candidate_better, sign_test_p_one_sided, mcnemar_exact_p_two_sided], beside 7 unchanged cases.
  for (const [fixed, broken, posterior, sign, mcnemar] of [
    [540, 484, "0.96", "0.04281", "0.08561"],
    [545, 479, "0.98", "0.02109", "0.04218"],
    [580, 520, "0.965", "0.0376", "0.07521"],
    [520, 580, "0.035", "0.96708", "0.07521"],
    [2560, 2440, "0.955", "0.04619", "0.09238"],
    [2440, 2560, "0.045", "0.95648", "0.09238"],
    [2559, 2441, "0.952", "0.04899", "0.09799"],
  ] as const) {
    test(`test_stats_compares_${fixed + broken}_changed_cases_${fixed}_fixed`, () => {
      const n = fixed + broken + 7;
      const out = json(runCli("stats", [
        verdicts(`base-${n}`, n, (i) => i >= fixed),
        verdicts(`cand-${n}`, n, (i) => i < fixed || i >= fixed + broken),
      ]));
      expect([out.get("fixed_by_candidate"), out.get("broken_by_candidate")]).toEqual([fixed, broken]);
      expect(dumps([out.get("p_candidate_better"), out.get("sign_test_p_one_sided"), out.get("mcnemar_exact_p_two_sided")] as JsonValue))
        .toBe(`[${posterior}, ${sign}, ${mcnemar}]`);
      expect(out.get("keep")).toBe(Number(posterior) >= 0.95);
    });
  }

  // [paired cases, how many got faster, sign test p, lower rank of the 95% interval, its coverage]. Case i's latency
  // moves by i+1 ms, down for the first `faster` cases and up for the rest, so the sorted differences are known.
  // 1,024 pairs still worked before (1,026 did not): its row is a check of the values, through the command.
  for (const [m, faster, p, rank, coverage] of [
    [1024, 500, "0.4723124457890171", 481, "0.9510711635475109"],
    [1026, 480, "0.04237852531640285", 482, "0.9508500865626464"],
    [1100, 520, "0.07520553360263939", 518, "0.9500329480537483"],
    [5000, 2400, "0.004883649737517518", 2431, "0.9506841418958282"],
  ] as const) {
    test(`test_score_cost_pairs_${m}_cases`, () => {
      const delta = (i: number): number => (i < faster ? -(i + 1) : i + 1);
      const base = costRun(`smoke-base-${m}`, Array.from({ length: m }, () => 10000));
      const cand = costRun(`smoke-cand-${m}`, Array.from({ length: m }, (_, i) => 10000 + delta(i)));
      const latency = at(json(runCli("score_cost", [cand, "--baseline", base, "--max-exact-states", "50"])), "paired", "latency");
      expect(at(latency, "n_paired")).toBe(m);
      expect(dumps(at(latency, "sign_test", "p_two_sided"))).toBe(p);
      const sorted = Array.from({ length: m }, (_, i) => delta(i)).sort((a, b) => a - b);
      expect(dumps(at(latency, "median_delta_ci", "interval")))
        .toBe(dumps([(sorted[rank - 1] as number) / 1000, (sorted[m - rank] as number) / 1000]));
      expect(dumps(at(latency, "median_delta_ci", "coverage"))).toBe(coverage);
      // What it says when it declines the third test has to hold here, of all places.
      expect(at(latency, "permutation_test", "reason")).toContain("which are exact at every n");
    });
  }

  test("test_the_planning_mode_reaches_a_holdout_of_5000", () => {
    // It walks the same posterior over every split of the holdout.
    const out = json(runCli("stats", ["--holdout-power", "5000", "--headroom", "300", "--noise-disagreements", "4000"]));
    // By hand: with the noise pair at 4,000, a keep changes 4,001 cases or more.
    expect(dumps(out.get("fewest_fixed_to_keep") as JsonValue)).toBe('{"fixed": 2053, "broken": 1948, "net": 105}');
  });

  test("test_a_tail_too_small_for_the_old_scale_is_not_zero", () => {
    // 0.5 ** 1100 is 0.0 as a float; P(X >= 1000) for n = 1100 is not.
    expect(bits(binomOneSidedP(1000, 1100))).toBe("192033fd28177102");
  });
});
