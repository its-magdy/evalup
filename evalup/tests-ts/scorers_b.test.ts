// TestNoOpKeepRate from tests/test_scorers.py, the in-process twin made in stage 2b-B: it imports stats (and
// run_cases) in-process. The rest of that Python file, deleted in stage 6 (lane 2), is in scorers.test.ts and
// scorers_c/_d/_e.test.ts.
//
// The three sampling tests (stage 3) also need run_cases.fold_repeats, and draw from tests-ts/pyrandom.ts,
// Python's random.Random(36), so each trial comes out as in the Python test (keep_rate's two values for
// n=20/flaky=0.2/k=1 and n=50/flaky=0.3/k=3 were compared: equal). test_correlated_flaky_cases_exceed_the_stated_
// bound is exact enumeration over stats alone.
import { describe, expect, test } from "bun:test";

import { DEFAULT_BAYES_THRESHOLD, PER_LOOK_FALSE_KEEP, keepDecision, keepIfLostBroken, noiseFloor, posteriorProbImprovement, type Verdicts } from "../scripts/stats.ts";
import { PyDict, type PyKey } from "../scripts/_pyjson.ts";
import { foldRepeats } from "../scripts/run_cases.ts";
import { PyRandom } from "./pyrandom.ts";

/** An exact fraction n/d over bigints, as Python's fractions.Fraction compares. */
interface Frac {
  n: bigint;
  d: bigint;
}
const gcd = (a: bigint, b: bigint): bigint => {
  a = a < 0n ? -a : a;
  while (b) [a, b] = [b, a % b];
  return a;
};
const frac = (n: bigint, d: bigint): Frac => {
  const g = gcd(n, d) || 1n;
  return { n: n / g, d: d / g };
};
const add = (x: Frac, y: Frac): Frac => frac(x.n * y.d + y.n * x.d, x.d * y.d);
const mulInt = (x: Frac, k: bigint): Frac => frac(x.n * k, x.d);
const divInt = (x: Frac, k: bigint): Frac => frac(x.n, x.d * k);
/** Fraction > float, exactly: every float here (0.03, 0.09) is a dyadic rational. */
const gtFloat = (x: Frac, f: number): boolean => Number(x.n) / Number(x.d) > f;

describe("TestNoOpKeepRate", () => {
  const TRIALS = 3000;
  const GRID_N = [20, 50, 200];
  const GRID_FLAKY = [0.1, 0.3];
  const WORST_P = 0.5 ** (1 / 3);

  /** keep_rate: [per-look keep rate, any-look keep rate] of a no-op edit. */
  const keepRate = (o: { n: number; flaky: number; p: number; k: number; threshold: number; floor: boolean;
    looks?: number; seed?: number }): [number, number] => {
    const looks = o.looks ?? 1;
    const rng = new PyRandom(o.seed ?? 36);
    let perLook = 0;
    let anyLook = 0;
    for (let t = 0; t < TRIALS; t++) {
      const cases: (string | boolean)[] = [];
      for (let i = 0; i < o.n; i++) cases.push(rng.random() < o.flaky ? "flaky" : rng.random() < 0.6);
      const draw = (): Verdicts => {
        const out = new PyDict<boolean, PyKey>();
        cases.forEach((c, i) => {
          if (c === "flaky") {
            const vals: string[] = [];
            for (let r = 0; r < o.k; r++) vals.push(rng.random() < o.p ? "pass" : "fail");
            out.set(i, foldRepeats(vals) === "pass");
          } else {
            out.set(i, c as boolean);
          }
        });
        return out;
      };
      const champ = draw();
      const noise = o.floor ? noiseFloor(champ, draw(), [...champ.keys()])[0] : null;
      let kept = false;
      for (let l = 0; l < looks; l++) {
        const cand = draw();
        const ids = [...champ.keys()];
        const b01 = ids.filter((i) => !champ.get(i) && cand.get(i)).length;
        const b10 = ids.filter((i) => champ.get(i) && !cand.get(i)).length;
        const [keep] = keepDecision(posteriorProbImprovement(b01, b10), (b01 - b10) / o.n, o.threshold,
          o.floor ? b01 + b10 : null, noise);
        perLook += keep ? 1 : 0;
        kept = kept || keep;
      }
      anyLook += kept ? 1 : 0;
    }
    return [perLook / (TRIALS * looks), anyLook / TRIALS];
  };

  const grid = (): [number, number][] => GRID_N.flatMap((n) => GRID_FLAKY.map((f) => [n, f] as [number, number]));

  test("test_new_defaults_keep_a_no_op_at_most_5_percent_per_look", () => {
    const bar = DEFAULT_BAYES_THRESHOLD;
    expect(bar).toBe(0.95);
    const bound = PER_LOOK_FALSE_KEEP.true;
    for (const [n, flaky] of grid()) {
      const [rate, multi] = keepRate({ n, flaky, p: WORST_P, k: 3, threshold: bar, floor: true, looks: 3 });
      expect(rate).toBeLessThanOrEqual(0.05);
      expect(rate).toBeLessThanOrEqual(bound);
      expect(multi).toBeLessThanOrEqual(3 * bound);
    }
  }, 120_000);

  test("test_the_bar_alone_stays_under_its_stated_bound", () => {
    const bound = PER_LOOK_FALSE_KEEP.false;
    for (const [n, flaky] of grid()) {
      const [rate] = keepRate({ n, flaky, p: WORST_P, k: 3, threshold: 0.95, floor: false });
      expect(rate).toBeLessThanOrEqual(bound);
    }
  }, 120_000);

  test("the stated rates still bound a no-op whose runs lose cases (#300)", () => {
    // Every run, the champion's included, loses each case to a provider error 5% of the time. The attrition check can
    // only withdraw a keep, so its rate is at most the pairs' own, which is within the bound.
    let [allPaired, allChecked] = [0, 0];
    for (const [n, flaky] of grid()) {
      for (const floor of [true, false]) {
        const rng = new PyRandom(300);
        let paired = 0;
        let checked = 0;
        for (let t = 0; t < TRIALS; t++) {
          const cases = Array.from({ length: n }, () => (rng.random() < flaky ? 0.5 : rng.random() < 0.6 ? 1 : 0));
          const draw = (): Verdicts => {
            const out = new PyDict<boolean, PyKey>();
            cases.forEach((p, i) => {
              const pass = rng.random() < p;
              if (rng.random() >= 0.05) out.set(i, pass);
            });
            return out;
          };
          const [champ, other, cand] = [draw(), draw(), draw()];
          const common = [...champ.keys()].filter((i) => cand.has(i));
          const lost = [...champ.keys()].filter((i) => !cand.has(i) && champ.get(i));
          const b01 = common.filter((i) => !champ.get(i) && cand.get(i)).length;
          const b10 = common.filter((i) => champ.get(i) && !cand.get(i)).length;
          const uncovered = common.filter((i) => champ.get(i) !== cand.get(i) && !other.has(i)).length;
          const noise = floor ? noiseFloor(champ, other, common)[0] : null;
          const [keep] = keepDecision(posteriorProbImprovement(b01, b10), b01 - b10, DEFAULT_BAYES_THRESHOLD, b01 + b10,
            noise, uncovered);
          const [, still] = keepIfLostBroken(b01, b10, lost.length, DEFAULT_BAYES_THRESHOLD, noise,
            uncovered + lost.filter((i) => !other.has(i)).length);
          paired += keep ? 1 : 0;
          checked += keep && still ? 1 : 0;
        }
        expect(paired / TRIALS).toBeLessThanOrEqual(PER_LOOK_FALSE_KEEP[`${floor}`]);
        allPaired += paired;
        allChecked += checked;
      }
    }
    expect(allChecked).toBeLessThan(allPaired);
  }, 120_000);

  test("test_old_defaults_keep_a_no_op_often_enough_to_tell_apart", () => {
    const [rate, multi] = keepRate({ n: 20, flaky: 0.2, p: 0.5, k: 1, threshold: 0.8, floor: false, looks: 5 });
    expect(rate).toBeGreaterThanOrEqual(0.1);
    expect(multi).toBeGreaterThanOrEqual(0.25);
  }, 120_000);

  test("test_correlated_flaky_cases_exceed_the_stated_bound", () => {
    // The counter-example the bound's caveat names, by EXACT enumeration: 20 cases, 14 stable, 6 flaky that pass
    // or fail TOGETHER in a run, a fair coin per run. A keep needs the candidate to fix all six with A and B
    // agreeing: 1/8 per look, 7/32 across three.
    const stable = new Map<number, boolean>(Array.from({ length: 14 }, (_, i) => [i, i < 8] as [number, boolean]));
    const run = (flakyPass: boolean): Verdicts => {
      const out = new PyDict<boolean, PyKey>(stable);
      for (let j = 0; j < 6; j++) out.set(14 + j, flakyPass);
      return out;
    };
    const looks = 3;
    let perLook = frac(0n, 1n);
    let anyLook = frac(0n, 1n);
    const weight = frac(1n, 2n ** BigInt(2 + looks));
    // itertools.product((True, False), repeat=2 + looks), in its order.
    for (let mask = 0; mask < 2 ** (2 + looks); mask++) {
      const bits = Array.from({ length: 2 + looks }, (_, i) => ((mask >> (2 + looks - 1 - i)) & 1) === 0);
      const [a, b, ...cands] = bits as [boolean, boolean, ...boolean[]];
      const champ = run(a);
      const other = run(b);
      const noise = noiseFloor(champ, other, [...champ.keys()])[0];
      let keptAny = false;
      for (const c of cands) {
        const cand = run(c);
        const ids = [...champ.keys()];
        const b01 = ids.filter((i) => !champ.get(i) && cand.get(i)).length;
        const b10 = ids.filter((i) => champ.get(i) && !cand.get(i)).length;
        const [keep] = keepDecision(
          posteriorProbImprovement(b01, b10),
          (b01 - b10) / champ.size,
          DEFAULT_BAYES_THRESHOLD,
          b01 + b10,
          noise,
        );
        perLook = add(perLook, divInt(mulInt(weight, keep ? 1n : 0n), BigInt(looks)));
        keptAny = keptAny || keep;
      }
      anyLook = add(anyLook, mulInt(weight, keptAny ? 1n : 0n));
    }
    expect(perLook).toEqual(frac(1n, 8n));
    expect(anyLook).toEqual(frac(7n, 32n));
    expect(gtFloat(perLook, PER_LOOK_FALSE_KEEP.true)).toBe(true);
    expect(gtFloat(anyLook, looks * PER_LOOK_FALSE_KEEP.true)).toBe(true);
  });
});
