// Reliability reducer for repeated runs of the SAME case: a 1:1 port of reduce_repeats.py; each function here names its
// Python twin.
//
// For a case with c passes in n repeats, exactly and with no sampling, then averaged over the cases:
//   pass@k = 1 - C(n-c, k) / C(n, k)   it succeeds at least once in k tries (the unbiased Codex/HumanEval estimator)
//   pass^k = C(c, k) / C(n, k)         it succeeds on all k tries (tau-bench): the reliability number
// Both are always reported, since their gap is the flakiness signal and a single run hides it. k defaults to the
// smallest repeat count present, so no case is dropped.
import { ArgumentParser } from "./_argparse.ts";
import { isMain, addVersionFlag, die, loadJsonl, requireRange, printStdout } from "./_common.ts";
import { type JsonValue, PyDict, type PyKey, dumps, pyDict, pyEq, pySorted } from "./_pyjson.ts";
import { type PyFloatValue, comb, intStr, roundF, toNumber, trueDiv } from "./_pynum.ts";
import { pyRepr } from "./_pystr.ts";

export const VERDICTS = ["pass", "fail"] as const;

type Int = number | bigint;

/** comb0(n, k): math.comb, but 0 outside its domain rather than a ValueError. */
export function comb0(n: Int, k: Int): bigint {
  if (k < 0 || k > n) return 0n;
  return comb(n, k);
}

/** load_groups(path): repeat rows grouped by case_id; a duplicate case_id is the point here. */
export function loadGroups(path: string): PyDict<boolean[], PyKey> {
  const rows = loadJsonl(path, null, ["case_id", "verdict"]);
  const groups = new PyDict<boolean[], PyKey>();
  for (const r of rows) {
    const verdict = r.get("verdict") as JsonValue;
    if (!VERDICTS.some((v) => pyEq(v, verdict))) {
      die(
        `${path}: case ${pyRepr(r.get("case_id"))} has verdict ${pyRepr(verdict)}; ` +
          "only 'pass'/'fail' are comparable. Infra verdicts " +
          "(infra_error/infra_incomplete) and 'unscored' must be " +
          "filtered out upstream - counting them as failures would " +
          "bias the reliability estimate.",
      );
    }
    const cid = r.get("case_id") as PyKey;
    const g = groups.get(cid);
    if (g === undefined) groups.set(cid, [verdict === "pass"]);
    else g.push(verdict === "pass");
  }
  return groups;
}

/** pass_at_k(n, c, k): the unbiased pass@k estimator. A float. */
export function passAtK(n: Int, c: Int, k: Int): number {
  return 1.0 - toNumber(trueDiv(comb0(BigInt(n) - BigInt(c), k), comb(n, k)));
}

/** pass_hat_k(n, c, k): pass^k, the probability all k drawn samples are successes. A float. */
export function passHatK(n: Int, c: Int, k: Int): PyFloatValue {
  return trueDiv(comb0(c, k), comb(n, k));
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "pass^k / pass@k reliability reducer over repeated " +
      "verdicts of the SAME case (JSONL rows: case_id, " +
      "verdict; multiple rows per case_id = repeats/epochs). " +
      "Reports the pass@k - pass^k gap as a flakiness signal.",
  });
  addVersionFlag(ap);
  ap.addArgument("repeats", { help: "repeated-verdicts JSONL" });
  ap.addArgument("--k", {
    type: "int",
    default: null,
    help:
      "repeats to draw per case (default: the smallest " +
      "repeat count present across cases, so every case " +
      "contributes)",
  });
  const a = ap.parseArgs(argv);
  const repeats = a["repeats"] as string;
  const kArg = a["k"] as Int | null;

  const groups = loadGroups(repeats);
  if (groups.size === 0) die("no rows - nothing to reduce");

  const ns = new PyDict<number, PyKey>();
  for (const [cid, v] of groups) ns.set(cid, v.length);
  const k: Int = kArg !== null ? kArg : Math.min(...ns.values());
  requireRange("--k", k, { lo: 1 });
  const short = new PyDict<number, PyKey>();
  for (const [cid, n] of ns) if (n < k) short.set(cid, n);
  if (short.size > 0) {
    const worst = pySorted([...short.keys()])[0] as PyKey;
    die(
      `--k=${intStr(k)} exceeds the repeat count for ${short.size} case(s), ` +
        `e.g. ${pyRepr(worst)} has only ${short.get(worst) as number} - lower --k or add more ` +
        "repeats for those cases",
    );
  }

  const perCase: PyDict<JsonValue>[] = [];
  for (const cid of pySorted([...groups.keys()])) {
    const n = ns.get(cid) as number;
    const c = (groups.get(cid) as boolean[]).filter((x) => x).length;
    perCase.push(
      pyDict<JsonValue>({
        case_id: cid as JsonValue,
        n,
        c,
        pass_at_k: roundF(passAtK(n, c, k), 4),
        pass_hat_k: roundF(passHatK(n, c, k), 4),
      }),
    );
  }

  let sumAt = 0;
  let sumHat = 0;
  for (const r of perCase) sumAt += toNumber(r.get("pass_at_k") as PyFloatValue);
  for (const r of perCase) sumHat += toNumber(r.get("pass_hat_k") as PyFloatValue);
  const meanPassAtK = sumAt / perCase.length;
  const meanPassHatK = sumHat / perCase.length;
  const gap = meanPassAtK - meanPassHatK;

  const out = pyDict<JsonValue>({
    k,
    n_cases: perCase.length,
    repeats_per_case: ns as unknown as JsonValue,
    pass_at_k: roundF(meanPassAtK, 4),
    pass_hat_k: roundF(meanPassHatK, 4),
    flakiness_gap: roundF(gap, 4),
    flakiness_note:
      "pass@k ('succeeds at least once in k tries') minus pass^k " +
      "('succeeds on ALL k tries'): a large gap means the agent CAN " +
      "succeed but is inconsistent across repeats (flaky); a gap " +
      "near 0 means it is consistently right or consistently wrong, " +
      "not flaky - and a low pass^k with a low gap means the failure " +
      "is a real bug, not noise.",
    per_case: perCase,
  });
  printStdout(dumps(out, { indent: 2 }));
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
