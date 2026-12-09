// tests/test_scorers.py's in-process tests of lane B's modules (stage 2b-B): TestNoOpKeepRate, which imports
// stats (and run_cases) in-process. Lane A's twins of the same Python file, for its own modules, live in
// tests-ts/scorers.test.ts; this file is kept apart so the two lanes do not collide.
//
// Deferred to stage 3 (they also need run_cases.fold_repeats, and draw from Python's random.Random(36), whose
// Mersenne Twister stream the twin would have to reproduce for the same trial outcomes):
//   test_new_defaults_keep_a_no_op_at_most_5_percent_per_look
//   test_the_bar_alone_stays_under_its_stated_bound
//   test_old_defaults_keep_a_no_op_often_enough_to_tell_apart
// test_correlated_flaky_cases_exceed_the_stated_bound is exact enumeration over stats alone, and is here.
import { describe, expect, test } from "bun:test";

import { DEFAULT_BAYES_THRESHOLD, PER_LOOK_FALSE_KEEP, keepDecision, noiseFloor, posteriorProbImprovement, type Verdicts } from "../scripts/stats.ts";
import { PyDict, type PyKey } from "../scripts/_pyjson.ts";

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
