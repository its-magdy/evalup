// Statistical gate for evalup comparisons: a 1:1 port of stats.py; each function here names its Python twin. Why a
// 0.95 bar, a noise floor, lost cases as broken and five looks is in skills/optimize/references/loop-discipline.md; why
// one exact rule at every n, and what a keep claims, in docs/concepts.md ("Statistical honesty").
//
//   - Keep: P(p > 0.5) for p ~ Beta(1 + fixed, 1 + broken), in closed form. --alpha moves only the reported sign test
//     and McNemar test (one binomial tail, read one-sided and two-sided) and the detectable effect, never the keep.
//   - The detectable effect and the "cases you need" advice are normal-approximation planning figures, and the only
//     ones.
//   - The noise pair must cover every case the candidate CHANGED, or the floor was not measured where it moved and
//     nothing keeps. Not every paired case: one infra drop on a case nobody changed would block every candidate.
//   - --holdout-power plans before any look, by searching with keepDecision itself. A net gain that keeps with none
//     broken need not keep with one: at 28 cases 4 fixed and 0 broken keep, 5 and 1 do not (#142).
//   - What it does not do: cases are taken as independent, though those of one `template_id` are not
//     (skills/generate/references/suite-sizing.md); there is one verdict per case and no per-layer gate, so a routing
//     loss a tool gain cancels is not seen; nothing corrects for repeated looks, whose cost --candidate-looks only
//     reports.
//
// Where the port differs in form, not in result:
//   - A Python float is a JS number inside the arithmetic and is wrapped (asFloat/float) only where it reaches the
//     output, so `1.0` prints as `1.0`.
//   - A binomial tail is divided by 2^n as exact ints, rounded once (binomTail). The Python converted the count to a
//     float first, so it raised OverflowError from about 1,024 changed cases (#349). Every result a command gave is the
//     same to the last bit. (Past n = 1074 its 0.5 ** n was 0, and so was any tail it did not raise on; the same run
//     always raised on another.)
//   - `float ** int` is _pynum.pyPow (the C library's pow, as CPython).
import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  addVersionFlag,
  die,
  loadJsonl,
  osPath,
  printStdout,
  requireRange,
  runManifest,
  SCORING_VERSION,
  scoredAt,
  scoringAge,
  scoringKey,
  writeStderr,
} from "./_common.ts";
import { type JsonValue, PyDict, type PyKey, dumps, get, isDict, pyDict, pyEq, pySorted, truthy } from "./_pyjson.ts";
import {
  type PyFloat,
  PyOverflowError,
  PyValueError,
  fmt,
  intStr,
  normalInvCdf,
  pyPow,
  roundF,
  toNumber,
  trueDiv,
} from "./_pynum.ts";
import { pyRepr, pyStr } from "./_pystr.ts";
import { nowSealed } from "./_unchanged.ts";

export const VERDICTS = ["pass", "fail"] as const;
// Enough ids to start debugging the mismatch by hand, not so many that a run with two disjoint datasets buries the
// statistics under a case list.
export const MAX_REPORTED_IDS = 20;
// Attrition above this fraction of either side is called out in the output; a case the candidate lost always is.
export const ATTRITION_WARN_FRACTION = 0.1;
// The holdout keep bar (issue #36); 0.8 remains an explicit flag for exploratory loops only.
export const DEFAULT_BAYES_THRESHOLD = 0.95;
// Per-look false-keep rate for an UNCHANGED app at DEFAULT_BAYES_THRESHOLD or stricter, keyed by whether the noise
// floor was applied. Simulated with this file's own functions: at 20,000 trials over 20 to 200 holdout cases, 10 to 30%
// of them flaky, the maxima were 2.4% with the floor and 4.9% without. In the 3,000-trial cells of
// tests-ts/scorers_b.test.ts (TestNoOpKeepRate) they were 2.9% and 5.3%, measured 2027-01-02, hence 3% and 6%; the
// test itself asserts bounds only, never these figures. Flaky cases are drawn independently, on the
// champion the noise pair measured: cases that flip together, or a champion kept since, can exceed both.
export const PER_LOOK_FALSE_KEEP = { true: 0.03, false: 0.06 } as const;

type Int = number | bigint;
/** A Python float argument: a JS number, or a PyFloat when integral. */
type Flt = number | PyFloat;

/** A verdicts file, keyed by case id (any hashable JSON scalar, compared as Python compares keys). */
export type Verdicts = PyDict<boolean, PyKey>;

/** load(path) */
export function load(path: string): Verdicts {
  const rows = loadJsonl(path, "case_id", ["case_id", "verdict"]);
  const out: Verdicts = new PyDict<boolean, PyKey>();
  for (const r of rows) {
    const verdict = r.get("verdict") as JsonValue;
    if (!VERDICTS.some((v) => pyEq(v, verdict))) {
      die(
        `${path}: case ${pyRepr(r.get("case_id"))} has verdict ${pyRepr(verdict)}; ` +
          "only 'pass'/'fail' are comparable. Infra verdicts " +
          "(infra_error/infra_incomplete) and 'unscored' must be " +
          "filtered out upstream — counting them as failures would " +
          "bias the gate toward revert.",
      );
    }
    out.set(r.get("case_id") as PyKey, verdict === "pass");
  }
  return out;
}

/** min(1.0, x) for a float x: Python's min keeps the first of two equal items. */
function min1(x: number): number {
  return x < 1.0 ? x : 1.0;
}

/** P(X <= k) for X ~ Binomial(n, 0.5), k = 0, 1, …, n: each the exact count over 2^n, correctly rounded once. One
 * running sum, so reading up to k costs k steps. */
export function* binomTails(n: number): Generator<number, void> {
  const space = 1n << BigInt(n);
  let term = 1n; // comb(n, i)
  let total = 1n;
  for (let i = 0; ; i++) {
    yield toNumber(trueDiv(total, space));
    if (i >= n) return;
    term = (term * BigInt(n - i)) / BigInt(i + 1);
    total += term;
  }
}

/** P(X <= k) for X ~ Binomial(n, 0.5), 0 <= k <= n: the last of binomTails, with the one division it needs. */
function binomTail(n: number, k: number): number {
  let term = 1n; // comb(n, i)
  let total = 1n;
  for (let i = 0; i < k; i++) {
    term = (term * BigInt(n - i)) / BigInt(i + 1);
    total += term;
  }
  return toNumber(trueDiv(total, 1n << BigInt(n)));
}

/** binom_one_sided_p(k, n): exact one-sided sign-test p-value, P(X >= k) for X ~ Binomial(n, 0.5). A float. */
export function binomOneSidedP(k: number, n: number): number {
  if (n === 0) return 1.0;
  if (k > n) return 0.0;
  // P(X >= k) = P(X <= n-k): a fair coin is symmetric.
  return binomTail(n, n - k);
}

/** mcnemar_exact_p_two_sided(b01, b10): McNemar's exact test, two-sided. A float. */
export function mcnemarExactPTwoSided(b01: number, b10: number): number {
  const n = b01 + b10;
  const lo = Math.min(b01, b10);
  return min1(2 * binomOneSidedP(n - lo, n));
}

/** posterior_prob_improvement(b01, b10): exact P(p > 0.5) for p ~ Beta(1+b01, 1+b10). A float. */
export function posteriorProbImprovement(b01: number, b10: number): number {
  const a = 1 + b01;
  const b = 1 + b10;
  return binomTail(a + b - 1, b01);
}

/** z_sum(alpha, power): the one-sided z budget. */
export function zSum(alpha: Flt, power: Flt): number {
  return toNumber(normalInvCdf(1 - toNumber(alpha))) + toNumber(normalInvCdf(toNumber(power)));
}

/** min_detectable_effect(n, p_disc, alpha=0.05, power=0.8): the APPROXIMATE MDE (a planning figure). */
export function minDetectableEffect(n: number, pDisc: number, alpha: Flt = 0.05, power: Flt = 0.8): number {
  if (n === 0) return 1.0;
  const floor = 1.0 / n;
  pDisc = floor > pDisc ? floor : pDisc;
  return min1(zSum(alpha, power) * Math.sqrt(pDisc / n));
}

/** noise_floor(run_a, run_b, paired): (disagreements, cases_counted). */
export function noiseFloor(runA: Verdicts, runB: Verdicts, paired: readonly PyKey[]): [number, number] {
  const covered = paired.filter((c) => runA.has(c) && runB.has(c));
  return [covered.filter((c) => runA.get(c) !== runB.get(c)).length, covered.length];
}

/** keep_decision(prob, delta, threshold, changed=None, noise=None, uncovered_changed=0): (keep, reason or null). */
export function keepDecision(
  prob: number,
  delta: number,
  threshold: Flt,
  changed: number | null = null,
  noise: number | null = null,
  uncoveredChanged = 0,
): [boolean, string | null] {
  const keep = prob >= toNumber(threshold) && delta > 0;
  if (keep && noise !== null && uncoveredChanged) {
    return [
      false,
      `no evidence: the two champion runs do not cover ` +
        `${uncoveredChanged} of the ${pyStr(changed)} case(s) the candidate ` +
        "changed, so the noise floor was not measured where the " +
        "candidate moved; this is not kept, whatever the posterior says. " +
        "Re-run the champion noise pair only at a new seal; here, treat " +
        "it as no evidence",
    ];
  }
  if (keep && noise !== null && (changed as number) <= noise) {
    return [
      false,
      `no evidence: the candidate changed ${pyStr(changed)} case(s) ` +
        `(fixed + broken) and two runs of the unchanged champion ` +
        `disagree on ${noise}; a re-run alone moves that many, so this ` +
        "is not kept, whatever the posterior says",
    ];
  }
  return [keep, null];
}

/** The keep rule again, with the `lost` cases counted as broken: the posterior, and whether it keeps. For a keep on the
 * pairs only: one more change can lift a no-keep over the noise floor. `noise` is the pairs' own (a lost case adds one
 * change and at most one disagreement, so a cleared floor stays cleared); `uncovered` counts the lost cases too. */
export function keepIfLostBroken(
  fixed: number,
  broken: number,
  lost: number,
  threshold: Flt,
  noise: number | null = null,
  uncovered = 0,
): [number, boolean] {
  const all = broken + lost;
  const prob = posteriorProbImprovement(fixed, all);
  // keepDecision reads only the sign of delta.
  return [prob, keepDecision(prob, fixed - all, threshold, fixed + all, noise, uncovered)[0]];
}

/** The case ids the run holding `file` was asked to run, by the manifest.yaml beside it; null when there is none, or
 * it is not this file's (a scored case it does not list). */
function plannedCases(file: string, scored: Verdicts): PyDict<true, PyKey> | null {
  const cases = get(runManifest(osPath.dirname(osPath.realpath(file))) ?? new PyDict<JsonValue>(), "cases");
  if (!Array.isArray(cases)) return null;
  const planned = new PyDict<true, PyKey>();
  for (const c of cases) {
    const id = isDict(c) ? get(c, "id") : null;
    if (typeof id === "string") planned.set(id, true);
  }
  return [...scored.keys()].every((id) => planned.has(id)) ? planned : null;
}

/** The ids of `missing` that the candidate's suite has sealed in the holdout since the baseline: counted, and never
 * named (#372). None in a holdout comparison, whose ids are the seal's own. */
function sealedSince(file: string, missing: readonly PyKey[]): Set<PyKey> {
  const manifest = runManifest(osPath.dirname(osPath.realpath(file)));
  if (manifest === null || [get(manifest, "mode"), get(manifest, "selecting_split")].includes("holdout")) return new Set();
  return nowSealed(manifest, missing.filter((id) => typeof id === "string"));
}

/** One smallest_keeps row. */
export interface Keep {
  fixed: number;
  broken: number;
  net: number;
}

function keepDict(k: Keep): PyDict<JsonValue> {
  return pyDict<JsonValue>({ fixed: k.fixed, broken: k.broken, net: k.net });
}

/** smallest_keeps(n, threshold, noise=0): for each number broken, the fewest fixed that keepDecision keeps.
 *
 * The Python tried every f from b+1 for every b. The posterior rises with f and falls with b, so the fewest f that
 * reaches the threshold never falls as b grows: f only moves forward, and so does the tail count under it. With
 * S = sum(comb(m, i) for i <= f) and m = f+b+1 (posteriorProbImprovement is S / 2^m), Pascal's rule gives
 * 2S + comb(m, f+1) for one more fixed and 2S - comb(m, f) for one more broken. */
export function smallestKeeps(n: number, threshold: Flt, noise = 0): Keep[] {
  const out: Keep[] = [];
  const bar = toNumber(threshold);
  let f = 0;
  let m = 1;
  let term = 1n; // comb(m, f)
  let total = 1n; // S
  for (let b = 0; 2 * b < n; b++) {
    if (b > 0) {
      total = 2n * total - term;
      term = (term * BigInt(m + 1)) / BigInt(m + 1 - f); // comb(m+1, f)
      m += 1;
    }
    while (f <= b || toNumber(trueDiv(total, 1n << BigInt(m))) < bar) {
      if (f >= n - b) return out; // a later b needs at least as many fixed and has less room
      const next = (term * BigInt(m - f)) / BigInt(f + 1); // comb(m, f+1)
      total = 2n * total + next;
      term += next; // comb(m+1, f+1)
      f += 1;
      m += 1;
    }
    // The noise floor refuses f + b <= noise whatever the posterior says.
    const fixed = Math.max(f, noise - b + 1);
    if (fixed <= n - b) out.push({ fixed, broken: b, net: fixed - b });
  }
  return out;
}

export const BY_BROKEN = 2;

/** by_broken(keeps) */
export function byBroken(keeps: readonly Keep[]): Keep[] {
  return keeps.filter((k) => k.broken <= BY_BROKEN);
}

/** fewest_fixed_clean(threshold, cap=10000) */
export function fewestFixedClean(threshold: Flt, cap = 10000): number | null {
  for (let f = 1; f < cap + 1; f++) {
    if (keepDecision(posteriorProbImprovement(f, 0), 1.0, threshold)[0]) return f;
  }
  return null;
}

/** by_broken_note(keeps) */
export function byBrokenNote(keeps: readonly Keep[]): string {
  const rows = byBroken(keeps);
  if (rows.length < 2) return "";
  return (
    "; the net alone does not decide a keep: " +
    rows.map((k) => `${k.fixed} fixed with ${k.broken} broken`).join(", ") +
    " (fewest_fixed_by_broken)"
  );
}

/** headroom_note(keeps, headroom) */
export function headroomNote(keeps: readonly Keep[], headroom: Flt): string | null {
  let least: number | null = null;
  for (const k of keeps) {
    const v = k.fixed + k.broken;
    if (least === null || v < least) least = v;
  }
  if (least === null || least <= toNumber(headroom)) return null;
  return (
    `Every keeping split changes at least ${least} case(s) (fixed + ` +
    `broken), more than the headroom of ${fmt(headroom, "g")}. The headroom ` +
    "counts only the target cluster's expected fixes, so a keep then " +
    "needs fixes outside the cluster, or breaks: a split fixing no more " +
    "than the headroom reaches that count only by breaking cases " +
    "(fewest_fixed_by_broken); `powered` speaks to the minimum " +
    "detectable effect alone"
  );
}

/** min(keeps, key=...) with Python's tie rule (the first of equal keys), or null for none. */
function minBy(keeps: readonly Keep[], key: (k: Keep) => [number, number]): Keep | null {
  let best: Keep | null = null;
  let bestKey: [number, number] | null = null;
  for (const k of keeps) {
    const kk = key(k);
    if (bestKey === null || kk[0] < bestKey[0] || (kk[0] === bestKey[0] && kk[1] < bestKey[1])) {
      best = k;
      bestKey = kk;
    }
  }
  return best;
}

/** math.ceil of a float: an exact int, a bigint past 2^53 (`--headroom 1e-300` reaches one), and Python's
 * errors on inf (`--headroom 1e-320` overflows the division) and nan. */
function ceil(x: number): number | bigint {
  if (Number.isNaN(x)) throw new PyValueError("cannot convert float NaN to integer");
  if (!Number.isFinite(x)) throw new PyOverflowError("cannot convert float infinity to integer");
  const c = Math.ceil(x);
  if (c === 0) return 0;
  return Number.isSafeInteger(c) ? c : BigInt(c);
}

/** no_holdout_power(rate, alpha, threshold) */
export function noHoldoutPower(rate: Flt, alpha: Flt, threshold: Flt): PyDict<JsonValue> {
  const r = toNumber(rate);
  const f0 = fewestFixedClean(threshold);
  let needed: number | bigint | null = null;
  if (r > 0 && f0 !== null) {
    const x = ceil(f0 / r);
    const y = ceil(toNumber(pyPow(zSum(alpha, 0.8), 2)) / r);
    needed = y > x ? y : x;
  }
  const keeps = needed ? smallestKeeps(Number(needed), threshold) : [];
  const fewest = minBy(keeps, (k) => [k.fixed, k.broken]);
  const net = minBy(keeps, (k) => [k.net, k.broken]);
  let verdict = "NO HOLDOUT: no case is sealed, so no look can keep anything";
  if (needed) {
    verdict +=
      `; at this cluster's rate (${fmt(rate, ".0%")} of the gating training ` +
      `cases) a holdout of ~${needed} case(s) would hold the fewest ` +
      `fixed to keep (${pyStr(f0)}) and bring the minimum detectable effect ` +
      `down to the expected ${fmt(rate, ".0%")} (fewest_fixed_to_keep and ` +
      `smallest_net_to_keep are at that size)`;
    verdict += byBrokenNote(keeps);
  }
  return pyDict<JsonValue>({
    mode: "holdout_power",
    holdout_cases: 0,
    headroom: 0,
    cluster_rate: rate,
    noise_disagreements: 0,
    threshold,
    expected_effect: roundF(rate, 3),
    min_detectable_effect: null,
    fewest_fixed_to_keep: fewest === null ? null : keepDict(fewest),
    smallest_net_to_keep: net === null ? null : keepDict(net),
    fewest_fixed_by_broken: byBroken(keeps).map(keepDict),
    can_keep: false,
    powered: false,
    holdout_cases_needed: needed,
    headroom_note: null,
    explained:
      verdict +
      ". Planning estimate: the MDE is a normal approximation and " +
      "the rate an estimate from the training split; the keep rule is " +
      "the exact one.",
  });
}

/** holdout_power(n, headroom, noise, alpha, threshold) */
export function holdoutPower(n: number, headroom: Flt, noise: Int, alpha: Flt, threshold: Flt): PyDict<JsonValue> {
  const h = toNumber(headroom);
  const keeps = smallestKeeps(n, threshold, toNumber(noise));
  const fewest = minBy(keeps, (k) => [k.fixed, k.broken]);
  const net = minBy(keeps, (k) => [k.net, k.broken]);
  const pDisc = min1(h / n);
  const mde = minDetectableEffect(n, pDisc, alpha);
  const canKeep = fewest !== null && h >= fewest.fixed;
  const powered = canKeep && pDisc >= mde;
  let needed: number | bigint | null = null;
  if (h > 0 && fewest !== null) {
    // A holdout of m cases holds headroom * m / n cluster cases; it needs that to reach the fewest fixed, and
    // m >= z^2 / p_disc for the MDE (the `advice` formula below with delta = p_disc).
    const xs = [ceil(toNumber(fewest.fixed * n) / h), ceil(toNumber(pyPow(zSum(alpha, 0.8), 2)) / pDisc), n];
    needed = xs.reduce<number | bigint>((m, x) => (x > m ? x : m), xs[0] as number | bigint);
  }
  let verdict: string;
  if (!canKeep) {
    const least = fewest ? String(fewest.fixed) : `more than ${n}`;
    verdict =
      `CANNOT KEEP: a candidate needs at least ${least} fixed holdout ` +
      `case(s) to keep (fewest_fixed_to_keep), and this cluster's ` +
      `plausible headroom is ${fmt(headroom, "g")} of ${n}`;
  } else if (!powered) {
    verdict =
      `UNDERPOWERED: a keep is possible, but the expected effect ` +
      `${fmt(pDisc, ".0%")} is below the ~${fmt(mde, ".0%")} minimum detectable effect ` +
      `at n=${n}, so a real gain will usually not keep`;
  } else {
    verdict = `powered: the expected effect ${fmt(pDisc, ".0%")} is at or ` + `above the ~${fmt(mde, ".0%")} minimum detectable effect`;
  }
  const note = canKeep ? headroomNote(keeps, headroom) : null;
  return pyDict<JsonValue>({
    mode: "holdout_power",
    holdout_cases: n,
    headroom,
    noise_disagreements: noise,
    threshold,
    expected_effect: roundF(pDisc, 3),
    min_detectable_effect: roundF(mde, 3),
    fewest_fixed_to_keep: fewest === null ? null : keepDict(fewest),
    smallest_net_to_keep: net === null ? null : keepDict(net),
    fewest_fixed_by_broken: byBroken(keeps).map(keepDict),
    can_keep: canKeep,
    powered,
    holdout_cases_needed: needed,
    headroom_note: note,
    explained:
      verdict +
      (needed && !powered ? `; a holdout of ~${needed} case(s) would clear both` : "") +
      byBrokenNote(keeps) +
      (note ? `. ${note}` : "") +
      ". Planning estimate: the MDE is a normal approximation and " +
      "the headroom an estimate; the keep rule is the exact one.",
  });
}

/** `set(a) & set(b)`, `set(a) - set(b)` over dict keys: a's keys, filtered (sorted afterwards, so order is moot). */
function keysWhere(a: Verdicts, b: Verdicts, inB: boolean): PyKey[] {
  return [...a.keys()].filter((c) => b.has(c) === inB);
}

/** One warning on stderr when the verdict files are of runs scored at different versions, by the manifest.yaml beside
 * each. A file with none (stats reads any JSONL) is not judged, and stdout and the decision do not change. */
function warnMixedScoring(files: readonly string[]): void {
  const seen = new PyDict<string, PyKey>();
  let newer = false;
  for (const file of files) {
    const manifest = runManifest(osPath.dirname(osPath.realpath(file)));
    if (manifest === null) continue;
    const [key] = scoringKey(manifest);
    newer = newer || scoringAge(manifest) === "newer";
    if (!seen.has(key)) seen.set(key, `${file}: ${scoredAt(manifest)}`);
  }
  if (seen.size < 2) return;
  writeStderr(`warning: these runs were scored under different verdict rules (${[...seen.values()].join("; ")}), so a ` +
    `changed verdict may be evalup's doing, not the app's: ${newer ? "update evalup, then run the older one again with it"
      : `run every one not at scoring_version ${SCORING_VERSION} again with this evalup`} first\n`);
}

/** stats' arguments. candidate.ts reads the decision call's files through it, so the two never disagree. */
export function argumentParser(prog?: string): ArgumentParser {
  const ap = new ArgumentParser({
    ...(prog === undefined ? {} : { prog }),
    description:
      "Paired statistical gate for two evalup runs over " +
      "the same cases (JSONL rows: case_id, verdict). Keeps " +
      "on an exact Beta posterior at all n; reports an exact " +
      "one-sided sign test alongside.",
  });
  addVersionFlag(ap);
  ap.addArgument("baseline", { nargs: "?", help: "baseline verdicts JSONL" });
  ap.addArgument("candidate", { nargs: "?", help: "candidate verdicts JSONL" });
  ap.addArgument("--alpha", {
    type: "float",
    default: 0.05,
    help:
      "significance level for the REPORTED sign test, " +
      "the REPORTED McNemar exact test, and the " +
      "minimum-detectable-effect calc; does not gate " +
      "keep (default: 0.05)",
  });
  ap.addArgument("--bayes-threshold", {
    type: "float",
    default: DEFAULT_BAYES_THRESHOLD,
    help:
      "posterior P(candidate better) required to keep " +
      `(default: ${DEFAULT_BAYES_THRESHOLD}, the holdout ` +
      "bar). 0.8 is for exploratory loops only: at 0.8 " +
      "an unchanged app with flaky cases is kept 6-20% " +
      "of the time per look",
  });
  ap.addArgument("--noise-floor", {
    nargs: 2,
    metavar: ["CHAMPION_A", "CHAMPION_B"],
    help:
      "two verdicts JSONL files from holdout runs of the " +
      "SAME unchanged champion; when the candidate " +
      "changed no more cases than they disagree on, keep " +
      "is forced false ('no evidence')",
  });
  ap.addArgument("--candidate-looks", {
    type: "int",
    metavar: "N",
    help:
      "candidate comparisons made against this holdout " +
      "seal, this one included; prints a multi-look " +
      "false-keep bound",
  });
  ap.addArgument("--holdout-power", {
    type: "int",
    metavar: "H",
    help:
      "planning mode, no verdict files: for a sealed " +
      "holdout of H cases, print the minimum detectable " +
      "effect and the smallest fixed/broken split that " +
      "could keep (evalup optimize-plan asks it, optimize step 2)",
  });
  ap.addArgument("--headroom", {
    type: "float",
    metavar: "C",
    help:
      "with --holdout-power: holdout cases a candidate " +
      "fixing its whole cluster could turn to pass " +
      "(an estimate; may be fractional)",
  });
  ap.addArgument("--noise-disagreements", {
    type: "int",
    default: 0,
    metavar: "D",
    help:
      "with --holdout-power: the noise pair's " +
      "disagreements once measured (default: 0, before " +
      "the pair)",
  });
  ap.addArgument("--cluster-rate", {
    type: "float",
    metavar: "R",
    help:
      "with --holdout-power 0: the cluster's failing " +
      "share of the gating, non-canary training cases " +
      "(0-1), for a holdout that does not exist yet",
  });
  return ap;
}

export function main(argv: string[]): number {
  const a = argumentParser().parseArgs(argv);
  const alpha = a["alpha"] as Flt;
  const bayesThreshold = a["bayes_threshold"] as Flt;
  const baseline = a["baseline"] as string | null;
  const candidate = a["candidate"] as string | null;
  const noiseFloorArg = a["noise_floor"] as string[] | null;
  const candidateLooks = a["candidate_looks"] as Int | null;
  const holdoutPowerArg = a["holdout_power"] as Int | null;
  const headroom = a["headroom"] as Flt | null;
  const noiseDisagreements = a["noise_disagreements"] as Int;
  const clusterRate = a["cluster_rate"] as Flt | null;
  // Out of range, --alpha reached NormalDist().inv_cdf and exited with a StatisticsError traceback (see
  // _common.require_range for why this is not an argparse `type=` callable).
  requireRange("--alpha", alpha, { lo: 0, hi: 1, exclusive: true });
  requireRange("--bayes-threshold", bayesThreshold, { lo: 0, hi: 1, note: " (it is a probability)" });

  if (holdoutPowerArg !== null) {
    if (truthy(baseline) || truthy(noiseFloorArg) || candidateLooks !== null) {
      die("--holdout-power is a planning mode: it takes no verdict " + "files, --noise-floor or --candidate-looks");
    }
    if (holdoutPowerArg < 0) die(`--holdout-power must be >= 0 (got ${intStr(holdoutPowerArg)})`);
    if (Number(holdoutPowerArg) === 0) {
      if (headroom !== null || truthy(noiseDisagreements)) {
        die(
          "--holdout-power 0 has no sealed case, so no headroom " +
            "and no noise pair: pass --cluster-rate R (the " +
            "cluster's failing share of the gating training cases)",
        );
      }
      if (clusterRate === null) die("--holdout-power 0 needs --cluster-rate R (optimize " + "step 2: evalup optimize-plan computes it)");
      requireRange("--cluster-rate", clusterRate, { lo: 0, hi: 1, note: " (it is a share of cases)" });
      printStdout(dumps(noHoldoutPower(clusterRate, alpha, bayesThreshold), { indent: 2 }));
      return 0;
    }
    if (clusterRate !== null) {
      die("--cluster-rate belongs to --holdout-power 0; with a holdout " + "of H cases pass --headroom H x R");
    }
    if (headroom === null) die("--holdout-power needs --headroom C (optimize step 2: " + "evalup optimize-plan estimates it)");
    requireRange("--headroom", headroom, { lo: 0, hi: holdoutPowerArg, note: " (it is a count of holdout cases)" });
    if (noiseDisagreements < 0) die("--noise-disagreements must be >= 0 (got " + `${intStr(noiseDisagreements)})`);
    printStdout(
      dumps(holdoutPower(Number(holdoutPowerArg), headroom, noiseDisagreements, alpha, bayesThreshold), { indent: 2 }),
    );
    return 0;
  }
  if (headroom !== null || truthy(noiseDisagreements) || clusterRate !== null) {
    die("--headroom, --noise-disagreements and --cluster-rate belong to " + "--holdout-power");
  }
  if (!truthy(candidate)) {
    die("two verdict files are required (baseline, candidate), or " + "--holdout-power H for the planning mode");
  }

  if (candidateLooks !== null && candidateLooks < 1) {
    die(`--candidate-looks must be >= 1 (got ${intStr(candidateLooks)}): it ` + "counts this comparison too");
  }

  const base = load(baseline as string);
  const cand = load(candidate as string);
  warnMixedScoring([baseline as string, candidate as string, ...(noiseFloorArg ?? [])]);
  const common = pySorted(keysWhere(base, cand, true));
  if (common.length === 0) die("no common case ids - runs not comparable (check dataset_version)");
  // Attrition is REPORTED, never silently absorbed: the cases a pairing drops are no random sample, since one the
  // candidate crashed on is filtered upstream as infra, which grades it on the cases it survived.
  const baseOnly = pySorted(keysWhere(base, cand, false));
  const candOnly = pySorted(keysWhere(cand, base, false));
  const sealed = sealedSince(candidate as string, baseOnly);
  const named = (ids: readonly PyKey[]): JsonValue[] => ids.filter((id) => !sealed.has(id)).slice(0, MAX_REPORTED_IDS) as JsonValue[];
  // What the candidate LOST: the baseline scored it, the candidate's run did not. Both holdout runs are of one sealed
  // set, so there (--noise-floor) every missing case is lost. Elsewhere a run may select fewer cases on purpose (a
  // targeted or --single-turn training run): what its manifest never listed is not a loss.
  const planned = truthy(noiseFloorArg) ? null : plannedCases(candidate as string, cand);
  const lost = baseOnly.filter((c) => planned === null || planned.has(c));
  // Of those, only a case the baseline passed can be one the candidate broke.
  const lostPasses = lost.filter((c) => base.get(c));

  const b01 = common.filter((c) => !base.get(c) && cand.get(c)).length; // candidate fixed
  const b10 = common.filter((c) => base.get(c) && !cand.get(c)).length; // candidate broke
  const n = common.length;
  const baseRate = toNumber(trueDiv(common.filter((c) => base.get(c)).length, n));
  const candRate = toNumber(trueDiv(common.filter((c) => cand.get(c)).length, n));
  const delta = candRate - baseRate;
  const pDisc = toNumber(trueDiv(b01 + b10, n));
  const mde = minDetectableEffect(n, pDisc, alpha);

  const out = pyDict<JsonValue>({
    n,
    baseline_pass_rate: roundF(baseRate, 4),
    candidate_pass_rate: roundF(candRate, 4),
    delta: roundF(delta, 4),
    fixed_by_candidate: b01,
    broken_by_candidate: b10,
    cases_only_in_baseline: baseOnly.length,
    cases_only_in_candidate: candOnly.length,
    cases_only_in_baseline_ids: named(baseOnly),
    cases_only_in_candidate_ids: candOnly.slice(0, MAX_REPORTED_IDS) as JsonValue[],
    min_detectable_effect_at_this_n: roundF(mde, 3),
    min_detectable_effect_explained:
      `at n=${n} (alpha=${pyStr(alpha)}, 80% power) — a normal-approximation ` +
      "planning estimate, not an exact bound like the tests below; " +
      "only a true pass-rate " +
      `swing of about ${fmt(mde, ".0%")} or larger is reliably distinguishable ` +
      "from noise here; an observed delta smaller than that may be " +
      "real but this dataset is too small to tell it apart from " +
      "chance - treat a sub-MDE 'keep' as not proven, not as no " +
      "effect.",
  });

  if (sealed.size > 0) out.set("cases_only_in_baseline_now_sealed", sealed.size);

  const baseDrop = toNumber(trueDiv(baseOnly.length, base.size));
  const candDrop = toNumber(trueDiv(candOnly.length, cand.size));
  if (lost.length > 0 || (candDrop > baseDrop ? candDrop : baseDrop) > ATTRITION_WARN_FRACTION) {
    out.set(
      "case_attrition_warning",
      `SELECTION BIAS RISK: ${baseOnly.length} of ${base.size} baseline ` +
        `case(s) (${fmt(baseDrop, ".0%")}) and ${candOnly.length} of ${cand.size} ` +
        `candidate case(s) (${fmt(candDrop, ".0%")}) are missing from the other ` +
        `run, so this comparison covers only ${n} paired case(s). The ` +
        "dropped cases are not a random sample: a case the candidate " +
        "crashed or timed out on is filtered upstream as an infra " +
        "verdict and disappears from the gate entirely, which grades the " +
        "candidate on the subset it survived and biases the result toward " +
        "keep. Reconcile the two case sets (check dataset_version and the " +
        "upstream infra filter) before trusting this decision.",
    );
  }

  const prob = posteriorProbImprovement(b01, b10);
  const signP = binomOneSidedP(b01, b01 + b10);
  const mcnemarP = mcnemarExactPTwoSided(b01, b10);
  let changed: number | null = null;
  let noise: number | null = null;
  let covered = 0;
  let uncovered: PyKey[] = [];
  let uncoveredLost = 0;
  if (truthy(noiseFloorArg)) {
    const nf = noiseFloorArg as string[];
    const runA = load(nf[0] as string);
    const runB = load(nf[1] as string);
    [noise, covered] = noiseFloor(runA, runB, common);
    if (!covered) {
      die(
        "--noise-floor: the two champion runs share no case id with " +
          "the paired baseline/candidate cases - they are not runs of " +
          "this holdout",
      );
    }
    changed = b01 + b10;
    uncovered = common.filter((c) => base.get(c) !== cand.get(c) && !(runA.has(c) && runB.has(c)));
    uncoveredLost = lostPasses.filter((c) => !(runA.has(c) && runB.has(c))).length;
  }
  let [keep, noEvidence] = keepDecision(prob, delta, bayesThreshold, changed, noise, uncovered.length);
  let vetoed = false;
  if (lostPasses.length > 0) {
    // The edit may have broken these (a 5xx is an infra verdict, so the pairs cannot show it): a keep must hold even if
    // it broke them all. It is only ever withdrawn here, so the per-look false-keep rates stay upper bounds.
    const [probLost, keepLost] = keepIfLostBroken(b01, b10, lostPasses.length, bayesThreshold, noise,
      uncovered.length + uncoveredLost);
    vetoed = keep && !keepLost;
    if (vetoed) {
      keep = false;
      const [, clearsBar] = keepIfLostBroken(b01, b10, lostPasses.length, bayesThreshold);
      noEvidence = `no evidence: ${lostPasses.length} case(s) the baseline passed have no pass or fail in the candidate ` +
        "run, and the edit may have broken them. Counted as broken, " +
        (clearsBar ? `${uncoveredLost} of them are not in both champion runs, so the noise floor was not measured there`
          : `P(candidate better) goes from ${fmt(prob, ".3f")} to ${fmt(probLost, ".3f")}, which does not meet the keep rule`) +
        "; so this is not kept, whatever the paired cases say";
    }
    out.set("lost_passes", pyDict<JsonValue>({
      cases: lostPasses.length,
      case_ids: named(lostPasses),
      p_candidate_better_if_broken: roundF(probLost, 3),
      keep_withdrawn: vetoed,
    }));
  }
  const floorApplied = truthy(noiseFloorArg) && uncovered.length === 0;
  let rule = `P(candidate better) >= ${pyStr(bayesThreshold)} and delta > 0`;
  if (truthy(noiseFloorArg)) {
    rule +=
      " and every changed case is in both champion runs and " +
      "cases changed (fixed + broken) > the champion's run-to-run " +
      "disagreements";
  }
  if (lostPasses.length > 0) rule += "; and all of it again with the lost_passes cases counted as broken";
  out.set("method", "bayes-beta exact posterior (all n)");
  out.set("decision_rule", rule);
  out.set("p_candidate_better", roundF(prob, 3));
  out.set("threshold", bayesThreshold);
  out.set("sign_test_p_one_sided", roundF(signP, 5));
  out.set("sign_test_significant_at_alpha", signP < toNumber(alpha));
  out.set("mcnemar_exact_p_two_sided", roundF(mcnemarP, 5));
  out.set("mcnemar_significant_at_alpha", mcnemarP < toNumber(alpha));
  out.set(
    "mcnemar_note",
    "exact binomial McNemar test on the discordant pairs " +
      `(b01=${b01}, b10=${b10}), not the chi-square approximation - ` +
      "exact and reportable even though the discordant count is " +
      `${b01 + b10 < 25 ? "below" : "at or above"} the 25-pair ` +
      "threshold where that approximation would otherwise be " +
      "unreliable.",
  );
  out.set("keep", keep);
  if (truthy(noiseFloorArg)) {
    const block = pyDict<JsonValue>({
      champion_disagreements: noise,
      cases_counted: covered,
      candidate_changed: changed,
      changed_cases_not_in_champion_runs: uncovered.length,
      applied: floorApplied,
    });
    out.set("noise_floor", block);
    if (uncovered.length > 0) {
      block.set(
        "coverage_warning",
        `the champion runs miss ${uncovered.length} of the ${pyStr(changed)} ` +
          "case(s) the candidate changed: the floor does not apply, so " +
          "no keep",
      );
    } else if (covered < n) {
      block.set(
        "coverage_warning",
        `the champion runs cover ${covered} of the ${n} paired ` +
          "case(s), including every case the candidate changed; both " +
          "counts are taken on those",
      );
    }
  }
  if (noEvidence) out.set("no_evidence", noEvidence);
  if (candidateLooks !== null) {
    if (toNumber(bayesThreshold) >= DEFAULT_BAYES_THRESHOLD) {
      const perLook = floorApplied ? PER_LOOK_FALSE_KEEP.true : PER_LOOK_FALSE_KEEP.false;
      const bound = min1(toNumber(candidateLooks) * perLook);
      out.set("multi_look_false_keep_bound", roundF(bound, 4));
      out.set(
        "multi_look_explained",
        `${intStr(candidateLooks)} candidate look(s) at this seal x a ` +
          `simulated per-look false-keep rate of at most ${fmt(perLook, ".0%")} ` +
          `(${floorApplied ? "with" : "without"} the noise floor): ` +
          `an unchanged app is kept by at least one of these looks at ` +
          `most ${fmt(bound, ".0%")} of the time (union bound), under the ` +
          "simulation's assumptions (multi_look_assumptions).",
      );
      out.set(
        "multi_look_assumptions",
        "independent cases: flaky cases that fail together exceed " +
          "the bound (6 of 20 cases flipping at once: 12.5% per look, " +
          "21.9% over three); and the champion the noise pair " +
          "measured: after a keep, the floor describes the previous " +
          "app, so later looks are not covered. It is this seal's bound " +
          "alone: looks at earlier seals add to it.",
      );
    } else {
      out.set("multi_look_false_keep_bound", null);
      out.set(
        "multi_look_explained",
        `not bounded: the per-look rate was simulated at ` +
          `--bayes-threshold ${DEFAULT_BAYES_THRESHOLD} or stricter; at ` +
          `${pyStr(bayesThreshold)} an unchanged app with flaky cases can be ` +
          "kept on 6-20% of looks.",
      );
    }
  }
  if (truthy(get(out, "keep")) && !truthy(get(out, "sign_test_significant_at_alpha"))) {
    out.set(
      "gate_note",
      `kept on the posterior bar (P=${fmt(prob, ".3f")} >= ${pyStr(bayesThreshold)}) ` +
        `while the one-sided sign test is not significant at ` +
        `alpha=${pyStr(alpha)} (p=${fmt(signP, ".4f")}). The posterior is the ` +
        "permissive bar; say 'posterior probability >= " +
        `${pyStr(bayesThreshold)}', never 'statistically significant'.`,
    );
  }

  // The gate's own MDE text ends "treat a sub-MDE 'keep' as not proven, not as no effect" — and this tells the
  // caller which runs those are. The other two guards miss this shape: gate_note needs a sign test that is not
  // significant (5 fixed, 0 broken is), and `advice` needs a no-keep. Emitted BESIDE keep, never instead of it.
  if (truthy(get(out, "keep")) && Math.abs(delta) < mde) {
    out.set(
      "sub_mde_keep",
      `KEPT BUT NOT PROVEN: the observed delta ${fmt(delta, "+.1%")} is smaller ` +
        `than the ~${fmt(mde, ".0%")} minimum detectable effect at n=${n}, so this ` +
        "dataset cannot distinguish it from noise. The posterior bar it " +
        "was kept on is a real signal about DIRECTION " +
        `(P(candidate better)=${fmt(prob, ".3f")}), not proof of SIZE: do not ` +
        "quote the delta as a measured improvement, and grow the dataset " +
        "(evalup:generate) before treating it as one.",
    );
  }

  // Not for a keep the lost cases withdrew: a bigger dataset is not what it lacks.
  if (Math.abs(delta) < mde && !truthy(get(out, "keep")) && !vetoed) {
    if (delta === 0) {
      out.set(
        "advice",
        `no observed difference; at n=${n} only effects of ~${fmt(mde, ".0%")} ` +
          "or larger are detectable - grow the dataset " +
          "(evalup:generate) rather than re-rolling candidates",
      );
    } else {
      const floor = 1.0 / n;
      const need = ceil(
        (toNumber(pyPow(zSum(alpha, 0.8), 2)) * (floor > pDisc ? floor : pDisc)) / toNumber(pyPow(Math.abs(delta), 2)),
      );
      out.set(
        "advice",
        `observed delta ${fmt(delta, "+.1%")} is below the ~${fmt(mde, ".0%")} ` +
          `detectable at n=${n}; to detect ~${fmt(Math.abs(delta), ".1%")} reliably ` +
          `you need ~${need} cases - grow the dataset ` +
          "(evalup:generate) rather than re-rolling candidates",
      );
    }
  }
  printStdout(dumps(out, { indent: 2 }));
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
