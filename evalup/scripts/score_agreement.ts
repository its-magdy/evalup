// Judge/human agreement scorer for evalup, the calibration gate: a 1:1 port of score_agreement.py; each function here
// names its Python twin. The input lines are in skills/analyze/references/annotation-ux.md ("Storage format") and
// label.md beside it ("Record"), the workflow and the floors in docs/rubric-calibration.md ("Calibration workflow").
//
// POSITIVE is `fail`: TPR is the share of human fails the judge caught, of those it gave a verdict on. Backwards, an
// always-pass judge would look good.
//
// The log is append-only, and the last line in FILE ORDER wins for one case and node, never the latest `ts`: the
// viewer does the same, and the numbers must match the page the reviewer read.
//
// Where an approximation may live: nowhere. A floor is compared with the point estimate. Beside TPR and TNR stand their
// exact Clopper-Pearson intervals, which gate nothing; a note says when the lower bound is under the floor. Kappa has
// no exact interval at small n, so none is given: Fisher's exact one-sided p tests only that kappa is above 0, never
// that it reaches the floor. --min-per-class is 10 because below it a 0.90 floor means "perfect" (at 5 cases, 5 of
// 5).
//
// The sidecar attests only to the rubrics in its input: run_cases refuses the judged gate when a case pins another.
//
// Where the port differs in form, not in result: a Python float is a JS number inside the arithmetic and is
// wrapped (asFloat, roundF) where it reaches the output; `int * float` converts the int first, correctly rounded,
// and `float ** int` is _pynum.pyPow (the C library's pow, as CPython).
import { ArgumentParser } from "./_argparse.ts";
import { isMain, HARNESS_VERSION, addVersionFlag, die, loadJsonl, nfc, requireRange, writeOutput, printStdout } from "./_common.ts";
import { type JsonValue, PyDict, type PyTuple, dumps, get, isInt, pyDict, pyEq, pyTypeName, tuple } from "./_pyjson.ts";
import {
  type PyFloat,
  type PyFloatValue,
  asFloat,
  comb,
  fmt,
  pyFloatFromStr,
  pyPow,
  roundF,
  toNumber,
  trueDiv,
} from "./_pynum.ts";
import { lower, pyRepr, pyStr, sortedStrs, strftime, strip, utcNow } from "./_pystr.ts";

export const HUMAN_LABELS = ["pass", "fail"] as const;
export const JUDGE_LABELS = ["pass", "fail", "unknown"] as const;
// The group a file that names no rubric is scored as.
export const UNGROUPED = "__unspecified__";
export const SIDECAR_SCHEMA = "evalup/judge-calibration/2";
// Above this share of `unknown` judge verdicts the criterion itself is the finding.
export const UNKNOWN_WARN_RATE = 0.1;
// Bisection depth for the Clopper-Pearson bounds.
export const CP_ITERATIONS = 60;

type Int = number | bigint;
type Flt = number | PyFloat;
type Dict = PyDict<JsonValue>;

/** `float(int) * f`, as Python multiplies an int by a float (OverflowError past the float range). */
function intTimes(n: bigint, f: number): number {
  return toNumber(n) * f;
}

/** binom_tail_ge(k, n, p): exact P(X >= k) for X ~ Binomial(n, p). A float. */
export function binomTailGe(k: number, n: number, p: number): number {
  if (k <= 0) return 1.0;
  if (k > n) return 0.0;
  let total = 0;
  for (let i = k; i < n + 1; i++) {
    total += intTimes(comb(n, i), toNumber(pyPow(p, i))) * toNumber(pyPow(1 - p, n - i));
  }
  return total;
}

/** binom_tail_le(k, n, p): exact P(X <= k) for X ~ Binomial(n, p). A float. */
export function binomTailLe(k: number, n: number, p: number): number {
  if (k >= n) return 1.0;
  if (k < 0) return 0.0;
  let total = 0;
  for (let i = 0; i < k + 1; i++) {
    total += intTimes(comb(n, i), toNumber(pyPow(p, i))) * toNumber(pyPow(1 - p, n - i));
  }
  return total;
}

/** _bisect(fn, target, lo=0.0, hi=1.0, increasing=True): solve fn(p) == target on [lo, hi] by bisection. */
function bisect(fn: (p: number) => number, target: number, lo = 0.0, hi = 1.0, increasing = true): number {
  for (let i = 0; i < CP_ITERATIONS; i++) {
    const mid = (lo + hi) / 2;
    if (fn(mid) < target === increasing) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** clopper_pearson(k, n, confidence): exact two-sided binomial CI for k of n, or null if n = 0. */
export function clopperPearson(k: number, n: number, confidence: Flt): [PyFloatValue, PyFloatValue] | null {
  if (n === 0) return null;
  const alpha = 1 - toNumber(confidence);
  const lo = k === 0 ? 0.0 : bisect((p) => binomTailGe(k, n, p), alpha / 2, 0.0, 1.0, true);
  const hi = k === n ? 1.0 : bisect((p) => binomTailLe(k, n, p), alpha / 2, 0.0, 1.0, false);
  return [roundF(lo, 4), roundF(hi, 4)];
}

/** fisher_exact_one_sided(tp, fn_, fp, tn): one-sided (right-tail) Fisher exact p for the 2x2 table, or null. */
export function fisherExactOneSided(tp: number, fn_: number, fp: number, tn: number): PyFloatValue | null {
  const n = tp + fn_ + fp + tn;
  if (n === 0) return null;
  const rowFail = tp + fn_;
  const rowPass = fp + tn;
  const colFail = tp + fp;
  const denom = comb(n, colFail);
  if (denom === 0n) return null;
  let total = 0n;
  for (let x = tp; x < Math.min(rowFail, colFail) + 1; x++) {
    const rest = colFail - x;
    if (rest >= 0 && rest <= rowPass) total += comb(rowFail, x) * comb(rowPass, rest);
  }
  // Six SIGNIFICANT figures, not six decimal places: this p runs to 1e-25, which six places would print as 0.0.
  return pyFloatFromStr(fmt(trueDiv(total, denom), ".6g"));
}

/** cohens_kappa(tp, fn_, fp, tn): Cohen's kappa for the 2x2 table, or [null, reason] when it is undefined. */
export function cohensKappa(tp: number, fn_: number, fp: number, tn: number): [PyFloatValue | null, string | null] {
  const n = tp + fn_ + fp + tn;
  if (n === 0) return [null, "no labelled pairs"];
  const d = (x: number): number => toNumber(trueDiv(x, n));
  const po = d(tp + tn);
  const pe = d(tp + fn_) * d(tp + fp) + d(fp + tn) * d(fn_ + tn);
  if (pe >= 1.0) {
    return [null, "undefined: expected agreement is 1 (every case fell in " + "one class for both raters)"];
  }
  return [roundF((po - pe) / (1 - pe), 4), null];
}

/** identity(row, lineno, path): annotation-ux.md's join rule, case_id first, trace_id as the fallback. */
export function identity(row: Dict, lineno: number, path: string): string {
  for (const key of ["case_id", "trace_id"]) {
    const value = get(row, key);
    if (typeof value === "string" && strip(value)) return nfc(value);
  }
  die(
    `${path}:${lineno}: needs a case_id or a trace_id to identify the ` +
      "annotated record (annotation-ux.md §'Storage format')",
  );
}

/** label_of(row, field, allowed, lineno, path) */
export function labelOf(row: Dict, field: string, allowed: readonly string[], lineno: number, path: string): string {
  let value = get(row, field);
  if (typeof value !== "string") {
    die(`${path}:${lineno}: ${pyRepr(field)} must be a string, got ` + `${pyTypeName(value)}`);
  }
  // NFC before comparing, like every other string check in this package.
  value = lower(strip(nfc(value)));
  if (!allowed.includes(value)) {
    die(
      `${path}:${lineno}: ${field}=${pyRepr(value)} is not one of ` +
        `${pyRepr([...allowed])}. A human label is binary by construction ` +
        "(annotation-ux.md: one-keystroke pass/fail); the judge may also " +
        "answer 'unknown' (agents/judge.md rule 2).",
    );
  }
  return value;
}

/** optional_id(row, field) */
export function optionalId(row: Dict, field: string): string | null {
  const value = get(row, field);
  return typeof value === "string" && strip(value) ? strip(nfc(value)) : null;
}

/** optional_version(row, lineno, path) */
export function optionalVersion(row: Dict, lineno: number, path: string): Int | null {
  const value = get(row, "rubric_version");
  if (value === null) return null;
  if (typeof value === "boolean" || !isInt(value) || value < 1) {
    die(`${path}:${lineno}: rubric_version=${pyRepr(value)} must be an integer ` + ">= 1 (the rubric file's `version`)");
  }
  return value;
}

/** optional_model(row, lineno, path) */
export function optionalModel(row: Dict, lineno: number, path: string): string | null {
  const value = get(row, "judge_model_id");
  if (value === null) return null;
  if (typeof value !== "string" || !strip(value)) {
    die(`${path}:${lineno}: judge_model_id=${pyRepr(value)} must be a non-empty ` + "string (judged.json's resolved_model_id)");
  }
  return strip(nfc(value));
}

/** #323: the judge version a row's `judge_label` was given under: judged.json's `judge_version`. A row that carries
 * a rubric version and a model id and no judge version was labelled before the field existed, under version 1. */
export function optionalJudgeVersion(row: Dict, lineno: number, path: string): Int | null {
  const value = get(row, "judge_version");
  if (value === null) return null;
  if (typeof value === "boolean" || !isInt(value) || value < 1) {
    die(`${path}:${lineno}: judge_version=${pyRepr(value)} must be an integer ` + ">= 1 (judged.json's judge_version)");
  }
  return value;
}

/** group_name(rubric_id, version, model): a judge version other than 1 is named, so version 1's names stay. */
export function groupName(rubricId: string, version: Int | null, model: string | null, judgeVersion: Int | null = null): string {
  if (version === null && model === null) return rubricId;
  const judge = judgeVersion === null || pyEq(judgeVersion, 1) ? "" : ` (judge v${pyStr(judgeVersion)})`;
  return `${rubricId} v${pyStr(version)} on ${pyStr(model)}${judge}`;
}

/** One paired row. */
export interface Pair {
  rubric_id: string;
  rubric_version: Int | null;
  judge_model_id: string | null;
  judge_version: Int | null;
  node_id: string | null;
  id: string;
  human: string;
  judge: string;
}

/** load_pairs(path): annotation JSONL -> [paired rows, unpaired count]. */
export function loadPairs(path: string): [Pair[], number] {
  const rows = loadJsonl(path, null, ["label"]);
  const latest = new PyDict<[number, Dict], PyTuple>();
  rows.forEach((row, index) => {
    const lineno = index + 1;
    const rubricVersion = optionalVersion(row, lineno, path);
    const stated = optionalJudgeVersion(row, lineno, path);
    const key = tuple(
      optionalId(row, "rubric_id"),
      optionalId(row, "node_id"),
      identity(row, lineno, path),
      rubricVersion,
      optionalModel(row, lineno, path),
      // #323: a label is of one judge version's verdict; one made before the field existed is version 1's.
      stated === null && rubricVersion !== null ? 1 : stated,
    );
    // Dedupe over EVERY line, paired or not, before filtering for judge_label, so a later plain re-annotation drops an
    // earlier calibration pair instead of being invisible to it.
    if ((key.items[3] === null) !== (key.items[4] === null)) {
      die(
        `${path}:${lineno}: rubric_version and judge_model_id come ` +
          "together (both copied from judged.json) or not at all -- " +
          "a row with one of them backs no group",
      );
    }
    if (stated !== null && key.items[3] === null) {
      die(
        `${path}:${lineno}: judge_version comes with rubric_version and ` +
          "judge_model_id (all three copied from judged.json) -- alone it backs no group",
      );
    }
    const base = key.items.slice(0, 3);
    if (key.items[3] === null && key.items[4] === null) {
      for (const old of [...latest.keys()].filter((k) => pyEq(k.items.slice(0, 3), base))) latest.delete(old);
    } else {
      latest.delete(tuple(...base, null, null, null));
    }
    latest.delete(key);
    latest.set(key, [lineno, row]);
  });
  const paired: Pair[] = [];
  let unpaired = 0;
  for (const [key, [lineno, row]] of latest) {
    const [rubricId, nodeId, ident, version, model, judgeVersion] = key.items as [
      string | null, string | null, string, Int | null, string | null, Int | null,
    ];
    if (!row.has("judge_label")) {
      unpaired += 1;
      continue;
    }
    paired.push({
      rubric_id: rubricId || UNGROUPED,
      rubric_version: version,
      judge_model_id: model,
      judge_version: judgeVersion,
      node_id: nodeId,
      id: ident,
      human: labelOf(row, "label", HUMAN_LABELS, lineno, path),
      judge: labelOf(row, "judge_label", JUDGE_LABELS, lineno, path),
    });
  }
  return [paired, unpaired];
}

/** The thresholds score_group reads off the parsed arguments. */
export interface Opts {
  tpr_floor: Flt;
  tnr_floor: Flt;
  kappa_floor: Flt;
  min_labeled: Int;
  min_per_class: Int;
  confidence: Flt;
}

/** The 2x2 of rows the judge resolved: POSITIVE = fail. */
function matrixOf(resolved: readonly Pair[]): [number, number, number, number] {
  return [
    resolved.filter((r) => r.human === "fail" && r.judge === "fail").length,
    resolved.filter((r) => r.human === "fail" && r.judge === "pass").length,
    resolved.filter((r) => r.human === "pass" && r.judge === "fail").length,
    resolved.filter((r) => r.human === "pass" && r.judge === "pass").length,
  ];
}

/** score_group(rows, opts): one rubric's 2x2, its statistics, and whether it clears every floor. #323: the size
 * floor counts cases, not criterion labels (20 cases on 5 criteria are 20, not 100), and with more than one
 * criterion each must clear the TPR and TNR floors on its own labels, with at least one case of each class. */
export function scoreGroup(rows: readonly Pair[], opts: Opts): Dict {
  const resolved = rows.filter((r) => r.judge !== "unknown");
  const unknown = rows.length - resolved.length;
  const [tp, fn_, fp, tn] = matrixOf(resolved);
  const nFail = tp + fn_;
  const nPass = fp + tn;
  const n = resolved.length;
  const cases = new Set(resolved.map((r) => r.id)).size;

  const tpr = nFail ? roundF(trueDiv(tp, nFail), 4) : null;
  const tnr = nPass ? roundF(trueDiv(tn, nPass), 4) : null;
  const [kappa, kappaNote] = cohensKappa(tp, fn_, fp, tn);
  const tprFloor = toNumber(opts.tpr_floor);
  const tnrFloor = toNumber(opts.tnr_floor);

  const reasons: string[] = [];
  if (cases < opts.min_labeled) {
    reasons.push(
      `labelled cases ${cases} < ${pyStr(opts.min_labeled)} (rubric-format.md's ` +
        "validation pass is ~100-200, stratified)" +
        (n !== cases ? `; the ${n} labelled pairs are criterion labels on those ${cases} cases` : ""),
    );
  }
  if (nFail < opts.min_per_class) {
    reasons.push(
      `only ${nFail} case(s) the human called FAIL, under ` +
        `${pyStr(opts.min_per_class)} -- TPR is the failure-catch rate and this ` +
        "is its whole denominator",
    );
  }
  if (nPass < opts.min_per_class) {
    reasons.push(
      `only ${nPass} case(s) the human called PASS, under ` +
        `${pyStr(opts.min_per_class)} -- TNR has no denominator to speak of`,
    );
  }
  if (tpr === null || toNumber(tpr) < tprFloor) reasons.push(`tpr ${pyStr(tpr)} < ${pyStr(opts.tpr_floor)}`);
  if (tnr === null || toNumber(tnr) < tnrFloor) reasons.push(`tnr ${pyStr(tnr)} < ${pyStr(opts.tnr_floor)}`);
  if (kappa === null || toNumber(kappa) < toNumber(opts.kappa_floor)) {
    reasons.push(`kappa ${kappa !== null ? pyStr(kappa) : pyStr(kappaNote)} ` + `< ${pyStr(opts.kappa_floor)}`);
  }

  const nodes: (string | null)[] = [];
  for (const r of rows) if (!nodes.includes(r.node_id)) nodes.push(r.node_id);
  const criteria = new PyDict<JsonValue>();
  if (nodes.length > 1) {
    for (const node of nodes) {
      const name = node ?? "(no node_id)";
      const own = rows.filter((r) => r.node_id === node);
      const [ctp, cfn, cfp, ctn] = matrixOf(own.filter((r) => r.judge !== "unknown"));
      const ctpr = ctp + cfn ? roundF(trueDiv(ctp, ctp + cfn), 4) : null;
      const ctnr = cfp + ctn ? roundF(trueDiv(ctn, cfp + ctn), 4) : null;
      const fails = own.filter((r) => r.human === "fail").length;
      const unsaid = fails - (ctp + cfn); // failures the judge gave no verdict on
      if (ctpr === null) {
        reasons.push(`criterion ${name}: no case the human called FAIL where the judge gave a verdict, so its tpr is unmeasured`);
      } else if (toNumber(ctpr) < tprFloor) {
        reasons.push(`criterion ${name}: tpr ${pyStr(ctpr)} < ${pyStr(opts.tpr_floor)} (it caught ${ctp} of ${ctp + cfn} failures)`);
      } else if (unsaid > 0 && toNumber(trueDiv(ctp, fails)) < tprFloor) {
        // The table leaves an `unknown` out, as everywhere in this file; a failure it was given on was still not caught.
        reasons.push(
          `criterion ${name}: it caught ${ctp} of the ${fails} cases the human called FAIL, under ${pyStr(opts.tpr_floor)}: ` +
            `the judge gave no verdict on ${unsaid} of them, which its tpr ${pyStr(ctpr)} leaves out`,
        );
      }
      if (ctnr === null) {
        reasons.push(`criterion ${name}: no case the human called PASS where the judge gave a verdict, so its tnr is unmeasured`);
      } else if (toNumber(ctnr) < tnrFloor) {
        reasons.push(`criterion ${name}: tnr ${pyStr(ctnr)} < ${pyStr(opts.tnr_floor)} (it passed ${ctn} of ${cfp + ctn} passes)`);
      }
      criteria.set(
        name,
        pyDict<JsonValue>({
          labelled_pairs: ctp + cfn + cfp + ctn,
          human_fail: fails,
          human_pass: own.filter((r) => r.human === "pass").length,
          matrix: pyDict<JsonValue>({ tp: ctp, fn: cfn, fp: cfp, tn: ctn }),
          judge_unknown: own.length - (ctp + cfn + cfp + ctn),
          judge_unknown_on_fail: unsaid,
          tpr: ctpr,
          tnr: ctnr,
        }),
      );
    }
  }

  const notes: string[] = [];
  if (kappaNote) notes.push("kappa " + kappaNote);
  if (unknown && rows.length > 0 && toNumber(trueDiv(unknown, rows.length)) > UNKNOWN_WARN_RATE) {
    notes.push(
      `${unknown} of ${rows.length} judge verdicts are 'unknown' and are ` +
        "excluded from the table (counting one as pass or fail would " +
        "manufacture agreement it never expressed). Above " +
        `${fmt(UNKNOWN_WARN_RATE, ".0%")} the criterion's ambiguity is the finding, ` +
        "not the numbers below it -- see analyze/references/label.md, step 2 of each case.",
    );
  }
  const tprCi = clopperPearson(tp, nFail, opts.confidence);
  const tnrCi = clopperPearson(tn, nPass, opts.confidence);
  for (const [name, value, floor, ci] of [
    ["tpr", tpr, opts.tpr_floor, tprCi],
    ["tnr", tnr, opts.tnr_floor, tnrCi],
  ] as const) {
    if (value !== null && ci && toNumber(value) >= toNumber(floor) && toNumber(ci[0]) < toNumber(floor)) {
      notes.push(
        `${name} ${pyStr(value)} clears ${pyStr(floor)} but its exact ` +
          `${fmt(opts.confidence, ".0%")} lower bound is ${pyStr(ci[0])} -- the estimate ` +
          "is thin at this n. Reported, not gated (see the module " +
          "docstring on where approximations may live).",
      );
    }
  }

  const out = pyDict<JsonValue>({
    labelled_pairs: n,
    labelled_cases: cases,
    matrix: pyDict<JsonValue>({ tp, fn: fn_, fp, tn }),
    human_fail: nFail,
    human_pass: nPass,
    judge_unknown: unknown,
    unknown_rate: rows.length > 0 ? roundF(trueDiv(unknown, rows.length), 4) : asFloat(0.0),
    tpr,
    tnr,
    kappa,
    tpr_ci_exact: tprCi,
    tnr_ci_exact: tnrCi,
    chance_agreement_p_exact: fisherExactOneSided(tp, fn_, fp, tn),
    calibrated: reasons.length === 0,
    blocking: reasons,
    notes,
  });
  if (criteria.size > 0) out.set("criteria", criteria);
  // The criteria these labels are on, for `judge-run merge`: it knows the rubric's, and one that is not here was
  // never measured. Labels that name no criterion are one unit and name none.
  out.set("criteria_labelled", sortedStrs(nodes.filter((x): x is string => x !== null)));
  return out;
}

/** sidecar(out, opts): the artifact run_cases.ts reads (plan paths.judge_calibration). */
export function sidecar(out: Dict): Dict {
  const rubrics = out.get("rubrics") as PyDict<Dict>;
  const groups = out.get("groups") as PyDict<Dict>;
  const short = new PyDict<JsonValue>();
  for (const [name, block] of rubrics) {
    short.set(
      name,
      pyDict<JsonValue>({
        calibrated: block.get("calibrated") as JsonValue,
        labelled_pairs: block.get("labelled_pairs") as JsonValue,
        labelled_cases: block.get("labelled_cases") as JsonValue,
        tpr: block.get("tpr") as JsonValue,
        tnr: block.get("tnr") as JsonValue,
        kappa: block.get("kappa") as JsonValue,
        blocking: block.get("blocking") as JsonValue,
      }),
    );
  }
  const groupList: Dict[] = [];
  for (const [name, block] of rubrics) {
    const g = new PyDict<JsonValue>(groups.get(name) as Dict);
    for (const k of ["calibrated", "labelled_pairs", "labelled_cases", "tpr", "tnr", "kappa", "blocking", "criteria_labelled"]) g.set(k, block.get(k) as JsonValue);
    groupList.push(g);
  }
  return pyDict<JsonValue>({
    schema: SIDECAR_SCHEMA,
    harness_version: HARNESS_VERSION,
    generated_at: strftime(utcNow(), "%Y-%m-%dT%H:%M:%SZ"),
    status: out.get("status") as JsonValue,
    thresholds: out.get("thresholds") as JsonValue,
    rubrics_measured: out.get("rubrics_measured") as JsonValue,
    rubrics: short,
    groups: groupList,
    note:
      "Attests only to the rubrics in this file's annotations. It " +
      "cannot know which rubrics are ACTIVE; evalup run-cases refuses " +
      "the judged gate when a case in the run references a rubric " +
      "absent from rubrics_measured.",
  });
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Judge/human agreement from an annotation JSONL: TPR " +
      "(failure-catch rate), TNR and Cohen's kappa per rubric, " +
      "and the derived judge.status. Never raw accuracy.",
  });
  addVersionFlag(ap);
  ap.addArgument("annotations", { help: "annotation JSONL (annotation-ux.md " + "§'Storage format'), with judge_label" });
  ap.addArgument("--tpr-floor", { type: "float", default: 0.9 });
  ap.addArgument("--tnr-floor", { type: "float", default: 0.9 });
  ap.addArgument("--kappa-floor", { type: "float", default: 0.6 });
  ap.addArgument("--min-labeled", { type: "int", default: 100, help: "labelled cases required per rubric (default: 100)" });
  ap.addArgument("--min-per-class", {
    type: "int",
    default: 10,
    help: "human PASS and human FAIL cases each required, so " + "TPR and TNR both have a denominator (default: 10)",
  });
  ap.addArgument("--confidence", {
    type: "float",
    default: 0.95,
    help: "level for the REPORTED exact Clopper-Pearson " + "intervals; does not gate (default: 0.95)",
  });
  ap.addArgument("--write", {
    metavar: "PATH",
    help: "also write the .json calibration sidecar the runner " + "reads (plan paths.judge_calibration)",
  });
  const a = ap.parseArgs(argv);
  const opts: Opts = {
    tpr_floor: a["tpr_floor"] as Flt,
    tnr_floor: a["tnr_floor"] as Flt,
    kappa_floor: a["kappa_floor"] as Flt,
    min_labeled: a["min_labeled"] as Int,
    min_per_class: a["min_per_class"] as Int,
    confidence: a["confidence"] as Flt,
  };
  const write = a["write"] as string | null;
  const annotations = a["annotations"] as string;
  // After parse_args, not via an argparse `type=` callable: argparse writes usage text to STDERR with no JSON
  // payload (see _common.require_range).
  for (const [flag, value] of [
    ["--tpr-floor", opts.tpr_floor],
    ["--tnr-floor", opts.tnr_floor],
    ["--kappa-floor", opts.kappa_floor],
  ] as const) {
    requireRange(flag, value, { lo: 0, hi: 1, note: " (it is a rate)" });
  }
  requireRange("--confidence", opts.confidence, { lo: 0, hi: 1, exclusive: true });
  requireRange("--min-labeled", opts.min_labeled, { lo: 1 });
  requireRange("--min-per-class", opts.min_per_class, { lo: 1 });
  if (write && !write.endsWith(".json")) {
    die(
      `--write must name a .json file (got ${pyRepr(write)}): this package ` +
        "is stdlib-only and cannot safely write the YAML that holds " +
        "profile.yaml's judge block -- the sidecar exists for that reason",
    );
  }

  const [paired, unpaired] = loadPairs(annotations);
  if (paired.length === 0) {
    die(
      `${annotations}: no annotation carries a 'judge_label', so there ` +
        `is nothing to compare (${unpaired} human-only annotation(s) ` +
        "read). A viewer export holds the human side only; the judge's " +
        "verdict is in a run's judge/judged.json, never in the " +
        "runner's judged layer, so the labelling flow must record both " +
        "sides on one line -- see this script's docstring and " +
        "annotation-ux.md.",
    );
  }

  const groups = new Map<string, Pair[]>();
  const keys = new PyDict<Dict>();
  for (const row of paired) {
    const name = groupName(row.rubric_id, row.rubric_version, row.judge_model_id, row.judge_version);
    const g = groups.get(name);
    if (g === undefined) groups.set(name, [row]);
    else g.push(row);
    keys.set(
      name,
      pyDict<JsonValue>({
        rubric_id: row.rubric_id,
        rubric_version: row.rubric_version,
        judge_model_id: row.judge_model_id,
        judge_version: row.judge_version,
      }),
    );
  }
  const rubrics = new PyDict<Dict>();
  for (const name of sortedStrs(groups.keys())) rubrics.set(name, scoreGroup(groups.get(name) as Pair[], opts));
  // skills/analyze/references/label.md: `calibrated` only when EVERY active rubric is individually calibrated.
  const status = [...rubrics.values()].every((b) => b.get("calibrated") === true) ? "calibrated" : "uncalibrated";

  let labelled = 0;
  for (const b of rubrics.values()) labelled += b.get("labelled_pairs") as number;
  const out = pyDict<JsonValue>({
    status,
    // Bare rubric ids, what run_cases.ts's calibration check matches.
    rubrics_measured: sortedStrs(new Set([...rubrics.keys()].map((n) => (keys.get(n) as Dict).get("rubric_id") as string))),
    labelled_pairs: labelled,
    unpaired_annotations: unpaired,
    thresholds: pyDict<JsonValue>({
      tpr: opts.tpr_floor,
      tnr: opts.tnr_floor,
      kappa: opts.kappa_floor,
      min_labeled: opts.min_labeled,
      min_per_class: opts.min_per_class,
    }),
    rubrics,
    groups: keys,
    positive_class: "fail",
    accuracy: "not reported by design -- an always-pass judge scores " + "0.90 on a 90%-pass app while catching no failures at all",
  });
  if (status === "uncalibrated") {
    const unlock: string[] = [];
    for (const [name, block] of rubrics) for (const reason of block.get("blocking") as string[]) unlock.push(`${name}: ${reason}`);
    out.set("unlock", sortedStrs(unlock));
  }
  if (write) {
    writeOutput(write, dumps(sidecar(out), { indent: 2 }) + "\n");
    out.set("written", write);
  }
  out.delete("groups");
  printStdout(dumps(out, { indent: 2 }));
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
