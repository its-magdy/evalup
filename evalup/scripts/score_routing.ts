// Routing scorer for evalup: a 1:1 port of score_routing.py; each function here names its Python twin. The rows and the
// report are docs/runner-contract.md §5.2.
//
// A case that passes through `acceptable` or a clarification is no mismatch: it is left out of the matrix and of
// P/R/F1, counted under `accepted_alternates`, and `accuracy` still counts it as a pass. So `micro_f1` is not
// redundant: it is the matrix's own accuracy, which nothing else reports, and its gap to macro_f1 is the
// class-imbalance warning. Micro weighs every case alike and macro every route, so they part when a busy route
// carries the score over a failing one.
//
// Where the port differs in form, not in result:
//   - A route label is any hashable JSON value, as in Python (a str in practice): the confusion matrix and the
//     label sets are PyDicts keyed by it, so 1, 1.0 and True are one label, an unhashable label raises Python's
//     TypeError (exit 1), and a sort over labels of mixed types raises as sorted() does.
//   - Floats are computed as JavaScript numbers (the same IEEE arithmetic, left to right) and wrapped as Python
//     floats where they are output.
import { ArgumentParser } from "./_argparse.ts";
import { isMain, addVersionFlag, die, loadJsonl, nfc, requireList, printStdout } from "./_common.ts";
import {
  type JsonValue,
  PyDict,
  type PyKey,
  dumps,
  get,
  isList,
  isStr,
  pyDict,
  pyEq,
  pySorted,
  truthy,
} from "./_pyjson.ts";
import { type PyFloatValue, roundF, toNumber, trueDiv } from "./_pynum.ts";
import { pyRepr, sortedStrs } from "./_pystr.ts";

const ALIASES: [string, string][] = [
  ["route", "expected"],
  ["route_acceptable", "acceptable"],
];

/** f1 */
function f1(p: number, r: number): number {
  return p + r === 0 ? 0.0 : (2 * p * r) / (p + r);
}

/** label_universe: every route label the data actually carries, in NFC, across all three label-bearing fields. */
function labelUniverse(rows: PyDict<JsonValue>[]): Set<string> {
  const labels = new Set<string>();
  for (const r of rows) {
    for (const k of ["expected", "route", "observed"]) {
      const v = get(r, k);
      if (isStr(v)) labels.add(nfc(v));
    }
    for (const k of ["acceptable", "route_acceptable"]) {
      const v = get(r, k);
      if (isList(v)) for (const x of v) if (isStr(x)) labels.add(nfc(x));
    }
  }
  return labels;
}

/** require_oos_route_present: --oos-route must name a label the data contains, or it is an input error. */
function requireOosRoutePresent(rows: PyDict<JsonValue>[], oosRoute: string): void {
  const present = labelUniverse(rows);
  if (present.has(oosRoute)) return;
  die(
    `--oos-route ${pyRepr(oosRoute)} matches no label in the data (labels ` +
      `present: ${pyRepr(sortedStrs(present))}). It renames one of those to the ` +
      "__oos__ sentinel, so an unmatched name silently disables the OOS " +
      "leakage metric: check the spelling against the profile's " +
      "oos_handling route, or omit --oos-route entirely if this run has no " +
      "out-of-scope cases.",
  );
}

/** normalize_rows */
function normalizeRows(rows: PyDict<JsonValue>[], oosRoute: string | null): void {
  rows.forEach((r, index) => {
    const i = index + 1;
    for (const [alias, canon] of ALIASES) {
      if (r.has(alias) && !r.has(canon)) {
        const v = r.get(alias) as JsonValue;
        r.delete(alias);
        r.set(canon, v);
      }
    }
    if (get(r, "expected") === null) {
      die(`row ${i} (case_id ${pyRepr(get(r, "case_id"))}): 'expected' (or ` + "'route') must be present and non-null");
    }
    if (!r.has("observed")) {
      die(`row ${i} (case_id ${pyRepr(get(r, "case_id"))}): missing ` + "'observed' key (null is allowed: no route produced)");
    }
    // The bare-string slip: the rule lives in _common.require_list.
    if (get(r, "acceptable") !== null) {
      requireList(`row ${i} (case_id ${pyRepr(get(r, "case_id"))}): ` + "expect.route_acceptable", r.get("acceptable"), {
        item: "route name",
      });
    }
    // Route labels are text that crosses a boundary: NFC on all three.
    for (const k of ["expected", "observed"]) r.set(k, nfc(r.get(k) as JsonValue));
    const acceptable = get(r, "acceptable");
    if (isList(acceptable)) r.set("acceptable", acceptable.map((v) => nfc(v)));
    if (oosRoute) {
      for (const k of ["expected", "observed"]) {
        if (pyEq(r.get(k), oosRoute)) r.set(k, "__oos__");
      }
      // The acceptable set is label-bearing too; --oos-route only RENAMES labels, so it must be verdict-invariant.
      const acc = get(r, "acceptable");
      if (isList(acc)) r.set("acceptable", acc.map((v) => (pyEq(v, oosRoute) ? "__oos__" : v)));
    }
    if (r.get("observed") === null) r.set("observed", "__no_route__");
  });
}

/** `sum(xs)` over ints. */
function intSum(xs: Iterable<number>): number {
  let s = 0;
  for (const x of xs) s += x;
  return s;
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description: "Score routing results (JSONL: case_id, expected, " + "observed, [acceptable], [clarify_ok], [clarified]).",
  });
  addVersionFlag(ap);
  ap.addArgument("results", { help: "per-case routing results JSONL" });
  ap.addArgument("--oos-route", {
    help: "the app's OOS/refusal route name; mapped to the " + "__oos__ label so OOS metrics are reported",
  });
  const a = ap.parseArgs(argv);
  const oosRouteArg = (a["oos_route"] as string | null) ?? null;
  // case_id is required, not merely unique.
  const rows = loadJsonl(a["results"] as string, "case_id", ["case_id"]);
  if (rows.length === 0) die("no rows");
  // Before normalize_rows: the check reads the labels as the data spells them.
  if (oosRouteArg) requireOosRoutePresent(rows, nfc(oosRouteArg));
  normalizeRows(rows, oosRouteArg ? nfc(oosRouteArg) : oosRouteArg);

  const confusion = new PyDict<PyDict<number, PyKey>, PyKey>();
  let passes = 0;
  let acceptedAlternates = 0;
  const matrixRows: PyDict<JsonValue>[] = [];
  for (const r of rows) {
    const expected = r.get("expected") as PyKey;
    const observed = r.get("observed") as PyKey;
    // expected is always acceptable.
    const acceptable = new PyDict<true, PyKey>();
    const acc = get(r, "acceptable");
    for (const v of (truthy(acc) ? acc : []) as JsonValue[]) acceptable.set(v as PyKey, true);
    acceptable.set(expected, true);
    const ok = acceptable.has(observed) || (truthy(get(r, "clarify_ok")) && truthy(get(r, "clarified")));
    passes += ok ? 1 : 0;
    if (ok && !pyEq(observed, expected)) {
      // Passed via the acceptable set or the clarify path: not a mismatch.
      acceptedAlternates += 1;
      continue;
    }
    matrixRows.push(r);
    let row = confusion.get(expected);
    if (row === undefined) {
      row = new PyDict<number, PyKey>();
      confusion.set(expected, row);
    }
    row.set(observed, (row.has(observed) ? (row.get(observed) as number) : 0) + 1);
  }

  const labelSet = new PyDict<true, PyKey>();
  for (const r of matrixRows) labelSet.set(r.get("expected") as PyKey, true);
  for (const r of matrixRows) if (!labelSet.has(r.get("observed") as PyKey)) labelSet.set(r.get("observed") as PyKey, true);
  const labels = pySorted([...labelSet.keys()]);
  const perTarget = new PyDict<PyDict<JsonValue>, PyKey>();
  let tpTotal = 0;
  let fpTotal = 0;
  let fnTotal = 0;
  const emptyRow = new PyDict<number, PyKey>();
  for (const lab of labels) {
    const row = confusion.get(lab) ?? emptyRow;
    const tp = row.get(lab) ?? 0;
    const fn = intSum([...row].filter(([k]) => !pyEq(k, lab)).map(([, v]) => v));
    const fp = intSum(labels.filter((other) => !pyEq(other, lab)).map((other) => (confusion.get(other) ?? emptyRow).get(lab) ?? 0));
    tpTotal += tp;
    fpTotal += fp;
    fnTotal += fn;
    const p = tp + fp ? toNumber(trueDiv(tp, tp + fp)) : 0.0;
    const rec = tp + fn ? toNumber(trueDiv(tp, tp + fn)) : 0.0;
    perTarget.set(
      lab,
      pyDict<JsonValue>({
        precision: roundF(p, 4),
        recall: roundF(rec, 4),
        f1: roundF(f1(p, rec), 4),
        support: tp + fn,
      }),
    );
  }

  // Macro averages run over labels with SUPPORT only. A label that was only predicted (__no_route__, a made-up route)
  // has no expected case, so its F1 of 0 is no measurement: averaged in, it would drag macro_f1 down and set off the
  // gap warning below. It stays visible under spurious_labels.
  const supported = [...perTarget].filter(([, d]) => truthy(d.get("support")));
  const supportedLabels = new PyDict<true, PyKey>();
  for (const [lab] of supported) supportedLabels.set(lab, true);
  const spurious = pySorted([...perTarget.keys()].filter((lab) => !supportedLabels.has(lab)));
  let macroF1: number;
  if (supported.length > 0) {
    let s = 0;
    for (const [, d] of supported) s += toNumber(d.get("f1") as PyFloatValue);
    macroF1 = s / supported.length;
  } else {
    macroF1 = 0.0;
  }
  const microP = tpTotal + fpTotal ? toNumber(trueDiv(tpTotal, tpTotal + fpTotal)) : 0;
  const microR = tpTotal + fnTotal ? toNumber(trueDiv(tpTotal, tpTotal + fnTotal)) : 0;

  const confusionOut = new PyDict<JsonValue, PyKey>();
  for (const [k, v] of confusion) confusionOut.set(k, v as unknown as JsonValue);
  const out = pyDict<JsonValue>({
    layer: "routing",
    n: rows.length,
    accuracy: roundF(trueDiv(passes, rows.length), 4),
    macro_f1: roundF(macroF1, 4),
    micro_f1: roundF(f1(microP, microR), 4),
    per_target: perTarget as unknown as JsonValue,
    spurious_labels: pyDict<JsonValue>({
      labels: spurious as JsonValue[],
      note:
        "prediction-only labels (no expected case has this " +
        "target): __no_route__ or a route name the app produced " +
        "that no case asks for. Their per_target rows are " +
        "reported above but excluded from macro_f1, which is " +
        "averaged over labels with support > 0 only.",
    }),
    confusion_matrix: confusionOut as unknown as JsonValue,
    accepted_alternates: pyDict<JsonValue>({
      count: acceptedAlternates,
      note:
        "cases that passed via the acceptable set or the clarify " +
        "path (observed != expected); excluded from the confusion " +
        "matrix and P/R/F1 — they are not mismatches. Accuracy " +
        "counts them as passes.",
    }),
  });
  // Emitted whenever --oos-route was passed, measurable or not.
  if (oosRouteArg) {
    const oosExpected = rows.filter((r) => pyEq(r.get("expected"), "__oos__")).length;
    const oos = perTarget.get("__oos__");
    if (oos !== undefined) {
      // Report COVERAGE beside the rate.
      const support = oos.get("support") as number;
      const excluded = oosExpected - support;
      out.set(
        "oos",
        pyDict<JsonValue>({
          precision: oos.get("precision") as JsonValue,
          recall: oos.get("recall") as JsonValue,
          support,
          oos_cases: oosExpected,
          excluded_accepted_alternates: excluded,
          note:
            "recall<1.0 means out-of-scope queries leaked into " +
            "route targets" +
            (!excluded
              ? ""
              : ` — measured over ${support} of ` +
                `${oosExpected} OOS case(s); ${excluded} passed via the ` +
                "acceptable set or the clarify path and are not measured " +
                "here (see accepted_alternates)"),
        }),
      );
    } else {
      out.set(
        "oos",
        pyDict<JsonValue>({
          precision: null,
          recall: null,
          support: 0,
          note:
            "not measurable: no out-of-scope case reached the " +
            `confusion matrix (${oosExpected} OOS case(s) in this ` +
            "run" +
            (oosExpected ? ", all passed via the acceptable set or the " + "clarify path" : "") +
            "). " +
            "This is not evidence of zero OOS leakage.",
        }),
      );
    }
  }
  if (Math.abs(toNumber(out.get("macro_f1") as PyFloatValue) - toNumber(out.get("micro_f1") as PyFloatValue)) > 0.1) {
    out.set(
      "warning",
      "macro_f1 vs micro_f1 gap >0.1: micro_f1 is the confusion " +
        "matrix's accuracy (every case weighted equally) while macro_f1 " +
        "weights every route target equally, so the gap means the score " +
        "is carried by high-support targets while minority route targets " +
        "underperform — check per_target",
    );
  }
  printStdout(dumps(out, { indent: 2 }));
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
