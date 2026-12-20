// Report a finished run by business rule (#26): a 1:1 port of rule_report.py (docs/ts-port-handoff.md, stage
// 2b-D). The Python module's docstring is the documentation; each function here names its Python twin.
//
// rule_report.py imports profile_rules, rule_check and rule_status from validate_cases.py; this imports the same
// three from validate_cases.ts.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import { isMain, addVersionFlag, die, loadJson, osPath, unsafeCaseId, writeOutput, printStdout } from "./_common.ts";
import {
  type JsonValue,
  PyDict,
  type PyKey,
  PyTypeError,
  dumps,
  get,
  isBool,
  isDict,
  isFloat,
  isInt,
  items,
  pyDict,
  pyEq,
  pyTypeName,
  truthy,
  values,
} from "./_pyjson.ts";
import { pyIntFromStr } from "./_pynum.ts";
import { cpArray, cpLen, cpSlice, isDigit, pyRepr, pyStr, sortedStrs, strip, upper } from "./_pystr.ts";
import { splitPin } from "./_rubric.ts";
import { profileRules, ruleCheck, ruleStatus } from "./validate_cases.ts";

type Dict = PyDict<JsonValue>;

const RULES_SCHEMA = "evalup/rules/1";
const JUDGED_SCHEMA = "evalup/judged/1";
// How many cases a rule's report line names before "and N more".
const SHOWN = 5;

// -- Python operations the port needs ---------------------------------------------------------------------------

/** `for x in value`: a list's items, a dict's keys, a str's characters; TypeError otherwise. */
function pyIter(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value instanceof PyDict) return [...value.keys()];
  if (typeof value === "string") return cpArray(value);
  throw new PyTypeError(`'${pyTypeName(value)}' object is not iterable`);
}

/** `value or []`, iterated. */
function iterOrEmpty(value: unknown): unknown[] {
  return pyIter(truthy(value) ? value : []);
}

/** `x.items()` on a value Python only assumes is a dict: AttributeError otherwise. */
function dictItems(x: unknown): [PyKey, JsonValue][] {
  if (!isDict(x)) throw new PyTypeError(`AttributeError: '${pyTypeName(x)}' object has no attribute 'items'`);
  return items(x as PyDict<JsonValue, PyKey>);
}

/** dict(base, **extra): a new dict, base's keys first. */
function merged(base: Dict, extra: Dict): Dict {
  const out = new PyDict<JsonValue>(base.entries());
  for (const [k, v] of extra) out.set(k, v);
  return out;
}

/** f"{s:<16}". */
function ljust(s: string, width: number): string {
  const n = cpLen(s);
  return n >= width ? s : s + " ".repeat(width - n);
}

/** sha256_of. */
function sha256Of(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** read_object. */
function readObject(path: string, what: string): Dict {
  const doc = loadJson(path);
  if (!isDict(doc)) die(`${path}: ${what} must be a JSON object, got ${pyTypeName(doc)}`);
  return doc;
}

/** read_optional. */
function readOptional(path: string): Dict | null {
  if (!osPath.isfile(path)) return null;
  const doc = loadJson(path);
  return isDict(doc) ? (doc) : null;
}

/** load_profile. */
function loadProfile(path: string): Dict {
  let doc = readObject(path, "the profile");
  if (doc.has("cases") && isDict(get(doc, "profile"))) {
    // convert_suite.py's combined document, as validate_cases.py reads it.
    doc = doc.get("profile") as Dict;
  }
  return doc;
}

/** case_dirs. */
function caseDirs(runDir: string): [string, string][] {
  const root = osPath.join(runDir, "cases");
  if (!osPath.isdir(root)) die(`${runDir}: no cases/ directory; is this a run directory?`);
  const out: [string, string][] = [];
  for (const name of sortedStrs(readdirSync(root))) {
    const path = osPath.join(root, name);
    if (osPath.isfile(osPath.join(path, "verdict.json")) && unsafeCaseId(name) === null) out.push([name, path]);
  }
  return out;
}

/** turn_numbers. */
function turnNumbers(caseDir: string): (number | bigint)[] {
  const root = osPath.join(caseDir, "turns");
  if (!osPath.isdir(root)) return [];
  const nums = readdirSync(root)
    .filter((n) => isDigit(n))
    .map((n) => pyIntFromStr(n));
  return nums.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** listed_rules. */
function listedRules(expect: JsonValue): string[] {
  const answer = isDict(expect) ? get(expect, "answer") : null;
  const rules = isDict(answer) ? get(answer, "rules") : null;
  const out: string[] = [];
  for (const rid of Array.isArray(rules) ? rules : []) {
    if (typeof rid === "string" && strip(rid) && !out.includes(strip(rid))) out.push(strip(rid));
  }
  return out;
}

/** expects_of: [[layer prefix, expect, is the deciding expect]]. */
function expectsOf(caseDir: string, verdict: Dict): [string, Dict, boolean][] {
  if (truthy(get(verdict, "multi_turn"))) {
    const turns = turnNumbers(caseDir);
    const out: [string, Dict, boolean][] = [];
    for (const n of turns) {
      const path = osPath.join(caseDir, "turns", String(n), "expect.json");
      const read = readOptional(path);
      const expect = read !== null && truthy(read) ? read : new PyDict<JsonValue>();
      out.push([`t${String(n)}.`, expect, n === turns.at(-1)]);
    }
    return out;
  }
  const read = readOptional(osPath.join(caseDir, "expect.json"));
  const expect = read !== null && truthy(read) ? read : new PyDict<JsonValue>();
  return [["", expect, true]];
}

/** attempts_of: every repeat's layer rows (k > 1), else the case's own. */
function attemptsOf(verdict: Dict): Dict[] {
  const repeats = get(verdict, "repeats");
  if (Array.isArray(repeats) && repeats.length > 0) {
    return repeats
      .filter((r) => isDict(r))
      .map((r) => {
        const layers = get(r, "layers");
        return isDict(layers) ? (layers) : new PyDict<JsonValue>();
      });
  }
  const layers = get(verdict, "layers");
  return [isDict(layers) ? (layers) : new PyDict<JsonValue>()];
}

/** scripted_attempt: [status, failed entries, reason] for one rule check on one answer layer row. */
function scriptedAttempt(layer: JsonValue, check: Dict): [string, Dict[], string | null] {
  if (!isDict(layer)) return ["unscored", [], "no answer row"];
  const row0 = layer;
  if (!(pyEq(get(row0, "verdict"), "pass") || pyEq(get(row0, "verdict"), "fail"))) {
    return ["unscored", [], `answer layer ${pyStr(get(row0, "verdict"))}`];
  }
  const rows = iterOrEmpty(get(row0, "checks")).filter((c) => isDict(c)) as Dict[];
  const failed: Dict[] = [];
  const unscored: string[] = [];
  for (const [kind, entries] of items(check)) {
    for (const entry of entries as JsonValue[]) {
      const row = rows.find((c) => pyEq(get(c, "check"), kind) && pyEq(get(c, "entry"), entry)) ?? null;
      if (row === null) {
        unscored.push(`${kind} ${pyRepr(entry)} not in the answer checks`);
      } else if (pyEq(get(row, "status"), "fail")) {
        failed.push(pyDict<JsonValue>({ check: kind, entry, reason: get(row, "reason") }));
      } else if (!pyEq(get(row, "status"), "pass")) {
        unscored.push(`${kind} ${pyRepr(entry)} ${pyStr(get(row, "status"))}`);
      }
    }
  }
  if (failed.length > 0) return ["fail", failed, null];
  if (unscored.length > 0) return ["unscored", [], unscored.join("; ")];
  return ["pass", [], null];
}

/** scripted_result: one case's scripted result for one rule, over every repeat. */
function scriptedResult(verdict: Dict, prefix: string, check: Dict): Dict {
  const statuses: string[] = [];
  const failed: Dict[] = [];
  const reasons: string[] = [];
  for (const layers of attemptsOf(verdict)) {
    const [status, bad, reason] = scriptedAttempt(get(layers, prefix + "answer"), check);
    statuses.push(status);
    for (const item of bad) if (!failed.some((f) => pyEq(f, item))) failed.push(item);
    if (reason && !reasons.includes(reason)) reasons.push(reason);
  }
  if (statuses.includes("fail")) {
    const result = pyDict<JsonValue>({ verdict: "fail", failed });
    if (statuses.length > 1) {
      result.set("failed_repeats", `${statuses.filter((s) => s === "fail").length}/${statuses.length}`);
    }
    return result;
  }
  if (statuses.length > 0 && statuses.every((s) => s === "pass")) return pyDict<JsonValue>({ verdict: "pass" });
  return pyDict<JsonValue>({ verdict: "unscored", reason: reasons.join("; ") || "not scored" });
}

/** judged_index: case_id -> judged.json case row, and rubric_id -> {criterion: rule}. */
function judgedIndex(judged: Dict | null): [PyDict<JsonValue, PyKey>, PyDict<JsonValue, PyKey>] {
  if (judged === null) return [new PyDict<JsonValue, PyKey>(), new PyDict<JsonValue, PyKey>()];
  const cases = new PyDict<JsonValue, PyKey>();
  for (const c of iterOrEmpty(get(judged, "cases"))) {
    if (isDict(c)) cases.set(get(c as Dict, "case_id") as PyKey, c as Dict);
  }
  const rubricsRaw = get(judged, "rubrics");
  const rubrics = isDict(rubricsRaw) ? (rubricsRaw) : new PyDict<JsonValue>();
  const rules = new PyDict<JsonValue, PyKey>();
  for (const [rid, snap] of items(rubrics)) {
    if (!isDict(snap)) continue;
    const cr = get(snap, "criterion_rules");
    rules.set(rid, truthy(cr) ? cr : new PyDict<JsonValue>());
  }
  return [cases, rules];
}

/** judged_result: one case's judged result for one rule, or null when the case's rubric has no criterion for it. */
function judgedResult(
  rid: string,
  expect: Dict,
  caseId: string,
  cases: PyDict<JsonValue, PyKey>,
  criterionRules: PyDict<JsonValue, PyKey>,
  judged: Dict | null,
  scripted: boolean,
): Dict | null {
  const answerRaw = get(expect, "answer");
  const answer = isDict(answerRaw) ? (answerRaw) : new PyDict<JsonValue>();
  const ref = get(answer, "rubric");
  if (typeof ref !== "string" || !strip(ref)) return null;
  const rubricId = splitPin(strip(ref))[0];
  if (judged === null) {
    if (scripted) return null;
    return pyDict<JsonValue>({ state: "unjudged", verdict: null, reason: "no judge pass ran" });
  }
  const crits = get(criterionRules, rubricId, new PyDict<JsonValue>());
  const hit = dictItems(crits).find(([, r]) => pyEq(r, rid));
  const critId = hit === undefined ? null : (hit[0] as JsonValue);
  if (critId === null) return null;
  const row = get(cases, caseId);
  if (row === null) {
    return pyDict<JsonValue>({ state: "unjudged", verdict: null, criterion: critId, reason: "not in judged.json" });
  }
  const out = pyDict<JsonValue>({ criterion: critId, rubric_id: rubricId });
  const r = row as Dict;
  const state = get(r, "state");
  if (!(pyEq(state, "provisional") || pyEq(state, "calibrated"))) {
    const reason = get(r, "reason");
    return merged(out, pyDict<JsonValue>({ state: "unjudged", verdict: null, reason: truthy(reason) ? reason : "unjudged" }));
  }
  const crit =
    (iterOrEmpty(get(r, "criteria")).find((c) => isDict(c) && pyEq(get(c as Dict, "id"), critId)) as Dict | undefined) ??
    null;
  if (crit === null || !(pyEq(get(crit, "verdict"), "pass") || pyEq(get(crit, "verdict"), "fail"))) {
    const reason = crit === null ? null : get(crit, "reason");
    const why = truthy(reason) ? reason : "the judge said unknown";
    return merged(
      out,
      pyDict<JsonValue>({ state: "unjudged", verdict: null, reason: `criterion ${pyStr(critId)}: ${pyStr(why)}` }),
    );
  }
  const quotes = iterOrEmpty(get(crit, "evidence"))
    .filter((e) => isDict(e) && typeof get(e as Dict, "quote") === "string")
    .map((e) => get(e as Dict, "quote"));
  return merged(out, pyDict<JsonValue>({ state: r.get("state") as JsonValue, verdict: crit.get("verdict") as JsonValue, quotes }));
}

/** new_row. */
function newRow(rid: string, rule: Dict): Dict {
  const row = pyDict<JsonValue>({ id: rid, status: ruleStatus(rule) });
  for (const key of ["rule", "quote", "source", "date", "contradiction"]) {
    const v = get(rule, key);
    if ((typeof v === "string" || isInt(v) || isFloat(v)) && !isBool(v)) row.set(key, pyStr(v));
  }
  row.set("check", ruleCheck(rule));
  row.set("scripted", pyDict<JsonValue>({ pass: 0, fail: 0, unscored: 0, cases: [] }));
  row.set(
    "judged",
    pyDict<JsonValue>({
      provisional: pyDict<JsonValue>({ pass: 0, fail: 0 }),
      calibrated: pyDict<JsonValue>({ pass: 0, fail: 0 }),
      unjudged: 0,
      cases: [],
    }),
  );
  row.set("holdout", pyDict<JsonValue>({ checked: 0, fail: 0 }));
  row.set("gating_failures", []);
  return row;
}

/** An int field of one of new_row's own dicts. */
function n(d: JsonValue, key: string): number {
  return (d as Dict).get(key) as number;
}

/** d[key] += by, on one of new_row's own dicts. */
function inc(d: JsonValue, key: string, by = 1): void {
  (d as Dict).set(key, n(d, key) + by);
}

/** finish. */
function finish(row: Dict): Dict {
  const s = row.get("scripted") as Dict;
  const j = row.get("judged") as Dict;
  const h = row.get("holdout") as Dict;
  const sumValues = (d: JsonValue): number => values(d as Dict).reduce((acc: number, v) => acc + (v as number), 0);
  const checkedBy = (
    [
      ["scripted", n(s, "pass") + n(s, "fail") + n(s, "unscored")],
      ["judged", sumValues(j.get("provisional") as Dict) + sumValues(j.get("calibrated") as Dict) + n(j, "unjudged")],
    ] as [string, number][]
  )
    .filter(([, count]) => count)
    .map(([kind]) => kind);
  if (n(h, "checked") && !checkedBy.includes("scripted")) checkedBy.unshift("scripted");
  row.set("checked_by", checkedBy);
  // `verdict` is the SCRIPTED verdict: the one that is also in a case's verdict.
  if (n(s, "fail") || n(h, "fail")) row.set("verdict", "fail");
  else if (n(s, "pass")) row.set("verdict", "pass");
  else if (checkedBy.includes("scripted")) row.set("verdict", "unscored");
  else if (checkedBy.length > 0) row.set("verdict", "judged");
  else row.set("verdict", "not checked");
  // The judged verdict is apart, always: provisional/calibrated, never in `verdict`, never a gate.
  let jv: Dict | null = null;
  for (const state of ["calibrated", "provisional"]) {
    if (n(j.get(state) as Dict, "fail")) {
      jv = pyDict<JsonValue>({ state, verdict: "fail" });
      break;
    }
  }
  if (jv === null) {
    for (const state of ["calibrated", "provisional"]) {
      if (n(j.get(state) as Dict, "pass")) {
        jv = pyDict<JsonValue>({ state, verdict: "pass" });
        break;
      }
    }
  }
  row.set("judged_verdict", jv);
  return row;
}

/** case_label. */
function caseLabel(entry: Dict): string {
  const bits = [pyStr(entry.get("case_id"))];
  if (truthy(get(entry, "failed_repeats"))) bits.push(`failed ${pyStr(entry.get("failed_repeats"))} repeats`);
  return bits.join(" ");
}

/** summary_lines. */
function summaryLines(rows: Dict[], runId: JsonValue): string[] {
  const verdictOf = (r: Dict): string => r.get("verdict") as string;
  const checked = rows.filter((r) => verdictOf(r) !== "not checked");
  const failing = rows.filter((r) => verdictOf(r) === "fail");
  const lines = [
    `business rules: ${rows.length} in profile.yaml, ${checked.length} ` +
      `listed by the cases of run ${pyStr(runId)}, ${failing.length} failing`,
  ];
  for (const r of rows) {
    const tags = [r.get("status") as string, ...(r.get("checked_by") as string[])];
    let head = verdictOf(r) === "fail" ? upper(verdictOf(r)) : verdictOf(r);
    if (verdictOf(r) === "judged") {
      const jv = r.get("judged_verdict") as Dict | null;
      head = jv ? `${pyStr(jv.get("state"))} ${pyStr(jv.get("verdict"))}` : "unjudged";
    }
    const source = truthy(get(r, "source")) ? `  source: ${pyStr(r.get("source"))}` : "";
    lines.push(`  ${ljust(head, 16)} ${pyStr(r.get("id"))}  [${tags.join(", ")}]${source}`);
    if (verdictOf(r) === "fail" && truthy(get(r, "quote"))) {
      lines.push(`    quote: ${dumps(r.get("quote"), { ensureAscii: false })}`);
    }
    const s = r.get("scripted") as Dict;
    if (n(s, "pass") + n(s, "fail") + n(s, "unscored")) {
      lines.push(`    scripted: ${n(s, "fail")} fail, ${n(s, "pass")} pass, ` + `${n(s, "unscored")} unscored`);
    }
    for (const entry of (s.get("cases") as Dict[]).filter((c) => c.get("verdict") === "fail").slice(0, SHOWN)) {
      const what = (entry.get("failed") as Dict[])
        .map((f) => `${pyStr(f.get("check"))} '${pyStr(f.get("entry"))}' ${pyStr(f.get("reason"))}`)
        .join("; ");
      const gate = entry.get("closes_gate") === true ? "" : " (not gating)";
      lines.push(`      ${caseLabel(entry)}: ${what}${gate}`);
    }
    const extra = n(s, "fail") - SHOWN;
    if (extra > 0) lines.push(`      and ${extra} more`);
    const h = r.get("holdout") as Dict;
    if (n(h, "checked")) {
      lines.push(`    sealed holdout: ${n(h, "fail")} of ${n(h, "checked")} ` + "case(s) fail (counts only)");
    }
    for (const entry of (r.get("judged") as Dict).get("cases") as Dict[]) {
      if (entry.get("state") === "unjudged") {
        lines.push(`    judged: ${pyStr(entry.get("case_id"))} unjudged ` + `(${pyStr(entry.get("reason"))})`);
      } else {
        const quotes = get(entry, "quotes");
        const quote = truthy(quotes) ? "  " + dumps((quotes as JsonValue[])[0], { ensureAscii: false }) : "";
        lines.push(
          `    judged: ${pyStr(entry.get("case_id"))} ` +
            `${upper(entry.get("state") as string)} ${pyStr(entry.get("verdict"))} ` +
            `(${pyStr(entry.get("criterion"))}; never gates)${quote}`,
        );
      }
    }
    if (r.get("status") === "inferred" && verdictOf(r) !== "not checked") {
      lines.push("    inferred: reported only; it gates nothing until " + "a human confirms it");
    }
    if (r.get("status") === "inferred" && (r.get("gating_failures") as string[]).length > 0) {
      lines.push(
        "    WARNING: a gating case failed on this inferred " +
          "rule; evalup validate-cases --profile refuses that " +
          "suite (unconfirmed_rule_gates)",
      );
    }
    if (verdictOf(r) === "not checked") lines.push("    no case in this run lists it in " + "expect.answer.rules");
  }
  return lines;
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Report a finished run by business rule: which " +
      "profile.yaml rules its cases checked (expect.answer." +
      "rules), by script or by the judge, and which passed or " +
      "failed. Scores nothing; gates nothing.",
  });
  addVersionFlag(ap);
  ap.addArgument("run_dir", { help: "reports/<run-id>" });
  ap.addArgument("--profile", {
    required: true,
    help: "JSON profile (evalup convert-suite --split-dir writes " + "profile.json; a converted.json works too)",
  });
  ap.addArgument("--judged", {
    help: "the judge pass's judged.json (default: " + "<run-dir>/judge/judged.json when present)",
  });
  ap.addArgument(["-o", "--out"], { help: "where to write (default <run-dir>/rules.json)" });
  const a = ap.parseArgs(argv);
  const runDir = a["run_dir"] as string;
  const profilePath = a["profile"] as string;
  const judgedFlag = (a["judged"] as string | null) ?? null;
  const outFlag = (a["out"] as string | null) ?? null;

  if (!osPath.isdir(runDir)) die(`${runDir}: not a directory`);
  const results = readObject(osPath.join(runDir, "results.json"), "results.json");
  const profile = loadProfile(profilePath);
  const rules = profileRules(profile);
  const judgedPath = judgedFlag || osPath.join(runDir, "judge", "judged.json");
  let judged: Dict | null = null;
  if (judgedFlag || osPath.isfile(judgedPath)) {
    judged = readObject(judgedPath, "judged.json");
    if (!pyEq(get(judged, "schema"), JUDGED_SCHEMA)) {
      die(`${judgedPath}: schema ${pyRepr(get(judged, "schema"))} is not ` + `${pyRepr(JUDGED_SCHEMA)}`);
    }
    if (!pyEq(get(judged, "run_id"), get(results, "run_id"))) {
      die(
        `${judgedPath}: judged.json is for run ` +
          `${pyRepr(get(judged, "run_id"))}, this run is ` +
          `${pyRepr(get(results, "run_id"))}`,
      );
    }
  }
  const [jcases, jrules] = judgedIndex(judged);

  const rowsById = new PyDict<Dict>(items(rules).map(([rid, rule]): [string, Dict] => [rid, newRow(rid, rule)]));
  const unknown = new Set<string>();
  for (const [caseId, caseDir] of caseDirs(runDir)) {
    const verdict = readObject(osPath.join(caseDir, "verdict.json"), "verdict.json");
    const holdout = get(verdict, "holdout") === true;
    const gating = get(verdict, "gating") === true && !truthy(get(verdict, "canary"));
    for (const [prefix, expect, deciding] of expectsOf(caseDir, verdict)) {
      for (const rid of listedRules(expect)) {
        const row = rowsById.get(rid) ?? null;
        if (row === null) {
          unknown.add(rid);
          continue;
        }
        const check = row.get("check") as Dict | null;
        if (check !== null) {
          let res = scriptedResult(verdict, prefix, check);
          const resVerdict = res.get("verdict") as string;
          if (holdout) {
            inc(row.get("holdout") as Dict, "checked");
            inc(row.get("holdout") as Dict, "fail", resVerdict === "fail" ? 1 : 0);
          } else {
            const scripted = row.get("scripted") as Dict;
            inc(scripted, resVerdict);
            res = merged(pyDict<JsonValue>({ case_id: caseId }), res);
            if (prefix) res.set("turn", pyIntFromStr(cpSlice(prefix, 1, -1)));
            res.set("closes_gate", gating && resVerdict === "fail");
            res.set("canary", get(verdict, "canary") === true);
            (scripted.get("cases") as Dict[]).push(res);
            const failures = row.get("gating_failures") as string[];
            if (res.get("closes_gate") === true && !failures.includes(caseId)) failures.push(caseId);
          }
        }
        if (holdout || !deciding) continue;
        const res = judgedResult(rid, expect, caseId, jcases, jrules, judged, check !== null);
        if (res === null) continue;
        const j = row.get("judged") as Dict;
        if (res.get("state") === "unjudged") inc(j, "unjudged");
        else inc(j.get(res.get("state") as string) as Dict, res.get("verdict") as string);
        (j.get("cases") as Dict[]).push(merged(pyDict<JsonValue>({ case_id: caseId }), res));
      }
    }
  }

  const rows = [...rowsById.values()].map((r) => finish(r));
  const lines = summaryLines(rows, get(results, "run_id"));
  if (unknown.size > 0) {
    lines.push(
      "  cases list rules profile.yaml does not have: " +
        sortedStrs(unknown).join(", ") +
        " (evalup validate-cases --profile: dangling_cover)",
    );
  }
  const count = (pred: (r: Dict) => boolean): number => rows.filter(pred).length;
  const doc = pyDict<JsonValue>({
    schema: RULES_SCHEMA,
    run_id: get(results, "run_id"),
    scoring_version: get(results, "scoring_version"),
    profile: pyDict<JsonValue>({ file: profilePath, sha256: sha256Of(profilePath) }),
    judged: judged !== null ? pyDict<JsonValue>({ file: judgedPath, sha256: sha256Of(judgedPath) }) : null,
    rules: rows,
    unknown_rules: sortedStrs(unknown),
    summary: pyDict<JsonValue>({
      rules: rows.length,
      listed: count((r) => r.get("verdict") !== "not checked"),
      by_verdict: new PyDict<JsonValue>(
        ["fail", "pass", "unscored", "judged", "not checked"].map((v): [string, JsonValue] => [
          v,
          count((r) => r.get("verdict") === v),
        ]),
      ),
      judged: new PyDict<JsonValue>(
        ["provisional", "calibrated"].map((state): [string, JsonValue] => [
          state,
          new PyDict<JsonValue>(
            ["pass", "fail"].map((v): [string, JsonValue] => [
              v,
              rows.reduce((acc, r) => acc + n((r.get("judged") as Dict).get(state) as Dict, v), 0),
            ]),
          ),
        ]),
      ),
    }),
    lines,
  });
  const out = outFlag || osPath.join(runDir, "rules.json");
  writeOutput(out, dumps(doc, { indent: 2, ensureAscii: false }) + "\n");
  printStdout(dumps(pyDict<JsonValue>({ rules_json: out, summary: lines }), { indent: 2, ensureAscii: false }));
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
