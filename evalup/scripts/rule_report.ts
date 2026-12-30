// Report a finished run by business rule (#26): a 1:1 port of rule_report.py (docs/ts-port-handoff.md, stage
// 2b-D). The Python module's docstring is the documentation; each function here names its Python twin.
//
// rule_report.py imports profile_rules, rule_check and rule_status from validate_cases.py; this imports the same
// three from validate_cases.ts.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import {
  isMain, addVersionFlag, closesGate, die, loadJson, osPath, unsafeCaseId, writeOutput, printStdout,
} from "./_common.ts";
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
import {
  cpArray, cpLen, cpSlice, isAlnum, isDigit, lower, pyRepr, pyStr, sortedStrs, strip, upper, utf8Encode,
} from "./_pystr.ts";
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

/** The run's own case: sha256 over canonical JSON, as the manifest records it (run_cases' sha256_of). */
function caseSha256(c: JsonValue): string {
  const text = dumps(c, { sortKeys: true, separators: [",", ":"], ensureAscii: false });
  return createHash("sha256").update(utf8Encode(text)).digest("hex");
}

/** case_covers (round 3, F-307): --cases' `covers` per case id, for the cases whose sha256 the run's manifest
 * records -- the run's own cases, not a suite edited since -- and how many matched an id but not its hash. */
function caseCovers(path: string, runDir: string): [Map<string, string[]>, number] {
  const doc = loadJson(path);
  const list = Array.isArray(doc) ? doc : isDict(doc) ? get(doc, "cases") : null;
  if (!Array.isArray(list)) {
    die(`${path}: --cases must hold the run's cases: a plan.json, a suite or a converted.json, got ` +
      pyTypeName(doc));
  }
  const manifestPath = osPath.join(runDir, "manifest.yaml");
  if (!osPath.isfile(manifestPath)) die(`${runDir}: no manifest.yaml, so --cases cannot be matched to the run's cases`);
  const want = new Map<string, JsonValue>();
  for (const c of iterOrEmpty(get(readObject(manifestPath, "manifest.yaml"), "cases"))) {
    const entry = isDict(c) ? (c as Dict) : null;
    if (entry !== null && typeof get(entry, "id") === "string") want.set(get(entry, "id") as string, get(entry, "sha256"));
  }
  const out = new Map<string, string[]>();
  let mismatched = 0;
  for (const c of list) {
    const id = isDict(c) ? get(c, "id") : null;
    if (typeof id !== "string" || !want.has(id) || out.has(id)) continue;
    if (!pyEq(caseSha256(c), want.get(id))) {
      mismatched += 1;
      continue;
    }
    const covers = get(c as Dict, "covers");
    out.set(id, (Array.isArray(covers) ? covers : []).filter((r): r is string => typeof r === "string" && !!strip(r))
      .map((r) => strip(r)));
  }
  return [out, mismatched];
}

/** A tool name as rule text and expect.tools are compared: lowercase, with `_`, `-` and spaces dropped, so
 * request_refund, RequestRefund and request-refund are one name. */
function normTool(name: string): string {
  return cpArray(lower(name)).filter((c) => !(c === "_" || c === "-" || !strip(c))).join("");
}

/** One trajectory layer row (a dict, or a repeat's bare verdict): its status, what failed, why it is unscored, and
 * the tools its failure detail names (detail.missing, an order mode's expected tools never observed, and
 * forbidden_violations), normalised. */
interface ToolsAttempt { status: string; what: string | null; reason: string | null; names: Set<string> }
function toolsAttempt(layer: JsonValue): ToolsAttempt {
  const verdict = isDict(layer) ? get(layer, "verdict") : layer;
  const names = new Set<string>();
  if (pyEq(verdict, "pass")) return { status: "pass", what: null, reason: null, names };
  if (!pyEq(verdict, "fail")) {
    return { status: "unscored", what: null, reason: `trajectory layer ${pyStr(verdict ?? "absent")}`, names };
  }
  const bits: string[] = [];
  const detail = isDict(layer) ? get(layer, "detail") : null;
  const missing = isDict(detail) ? get(detail, "missing") : null;
  if (Array.isArray(missing) && missing.length > 0) {
    bits.push(`missing ${missing.map((m) => pyStr(m)).join(", ")}`);
    for (const m of missing) if (typeof m === "string") names.add(normTool(m));
  }
  // An order-mode failure (exact, any_order, in_order) records expected/observed and no `missing`: a tool it expected
  // and never saw is one the failure names. One seen out of order names none -- which rule broke is not recorded.
  const expected = isDict(detail) ? get(detail, "expected") : null;
  const observed = isDict(detail) ? get(detail, "observed") : null;
  if (!Array.isArray(missing) && Array.isArray(expected) && Array.isArray(observed)) {
    const seen = new Set(observed.filter((o): o is string => typeof o === "string").map(normTool));
    const absent = expected.filter((e): e is string => typeof e === "string" && !seen.has(normTool(e)));
    if (absent.length > 0) {
      bits.push(`never called ${absent.map((m) => pyStr(m)).join(", ")}`);
      for (const m of absent) names.add(normTool(m));
    }
  }
  const forbidden = isDict(layer) ? get(layer, "forbidden_violations") : null;
  if (Array.isArray(forbidden) && forbidden.length > 0) {
    bits.push(`forbidden ${forbidden.map((f) => (typeof f === "string" ? f : dumps(f, { ensureAscii: false }))).join(", ")}`);
    for (const f of forbidden) if (typeof f === "string") names.add(normTool(f));
  }
  return { status: "fail", what: bits.join("; ") || "trajectory fail", reason: null, names };
}

/** case_attempts: a case's (or a turn's) trajectory row per repeat. */
function caseAttempts(verdict: Dict, prefix: string): ToolsAttempt[] {
  return attemptsOf(verdict).map((layers) => toolsAttempt(get(layers, prefix + "trajectory")));
}

/** tools_summary: a case's trajectory verdict over its repeats; `counted` picks the failing repeats that count. */
function toolsSummary(attempts: ToolsAttempt[], counted: (a: ToolsAttempt) => boolean = () => true): Dict {
  const fails = attempts.filter((a) => a.status === "fail" && counted(a));
  if (fails.length > 0) {
    const failed: string[] = [];
    for (const a of fails) if (a.what && !failed.includes(a.what)) failed.push(a.what);
    const result = pyDict<JsonValue>({ verdict: "fail", failed: failed.join("; ") });
    if (attempts.length > 1) result.set("failed_repeats", `${fails.length}/${attempts.length}`);
    return result;
  }
  if (attempts.length > 0 && attempts.every((a) => a.status === "pass")) return pyDict<JsonValue>({ verdict: "pass" });
  const reasons: string[] = [];
  for (const a of attempts) if (a.reason && !reasons.includes(a.reason)) reasons.push(a.reason);
  return pyDict<JsonValue>({ verdict: "unscored", reason: reasons.join("; ") || "not scored" });
}

/** checked_tools: the tools (normalised) one trajectory row's check asserted, as trajectory_match reads
 * expect.tools: forbidden always; with any_of, subset and the alternative the row records as `detail.matched` (none
 * when it records none); else order, which takes precedence over a subset it then ignores; else subset. */
function checkedTools(tools: JsonValue, layer: JsonValue): Set<string> {
  const out = new Set<string>();
  const add = (list: JsonValue): void => {
    if (Array.isArray(list)) for (const t of list) if (typeof t === "string" && normTool(t)) out.add(normTool(t));
  };
  if (!isDict(tools)) return out;
  add(get(tools, "forbidden") ?? null);
  const anyOf = get(tools, "any_of") ?? null;
  if (anyOf !== null) {
    add(get(tools, "subset") ?? null);
    const detail = isDict(layer) ? get(layer, "detail") : null;
    const matched = isDict(detail) ? get(detail, "matched") : null;
    if (Array.isArray(anyOf) && isInt(matched) && !isBool(matched)) add(anyOf[Number(matched)] ?? null);
  } else if ((get(tools, "order") ?? null) !== null) {
    add(get(tools, "order") ?? null);
  } else {
    add(get(tools, "subset") ?? null);
  }
  return out;
}

/** tools_result: a case's trajectory verdict as it bears on one rule that names `ruleTools` (normalised). A pass is
 * the rule's only when every repeat's check asserted each of those tools: a pass through another any_of alternative,
 * or with a subset that order overrode, never checked them. Unscored is the rule's; a fail only when the failure
 * names one of the rule's own tools -- a case that asserts lookup and forbids delete, failing on a missing lookup,
 * says nothing about a rule on delete. Otherwise it is evidence: `evidence: true`, no verdict for the rule and no
 * gate. */
function toolsResult(verdict: Dict, prefix: string, ruleTools: Set<string>, tools: JsonValue): Dict {
  const attempts = caseAttempts(verdict, prefix);
  const own = (a: ToolsAttempt): boolean => [...a.names].some((name) => ruleTools.has(name));
  if (attempts.some((a) => a.status === "fail" && own(a))) return toolsSummary(attempts, own);
  const all = toolsSummary(attempts);
  if (all.get("verdict") === "fail") all.set("evidence", true);
  if (all.get("verdict") === "pass") {
    const rows = attemptsOf(verdict).map((layers) => get(layers, prefix + "trajectory"));
    const unchecked = [...ruleTools].filter((t) => rows.some((row) => !checkedTools(tools, row).has(t)));
    if (unchecked.length > 0) {
      all.set("evidence", true);
      all.set("unchecked", expectedTools(tools).filter((t) => unchecked.includes(normTool(t))));
    }
  }
  return all;
}

/** The tool names an expect.tools block asserts: its subset, any_of, order and forbidden entries. */
function expectedTools(tools: JsonValue): string[] {
  const out: string[] = [];
  const walk = (node: JsonValue): void => {
    if (Array.isArray(node)) for (const item of node) walk(item);
    else if (typeof node === "string" && strip(node) && !out.includes(strip(node))) out.push(strip(node));
  };
  if (isDict(tools)) for (const key of ["subset", "any_of", "order", "forbidden"]) walk(get(tools, key) ?? null);
  else walk(tools);
  return out;
}

/** The longest run of words a rule's text may spell a tool name in ("look the order up" is not one). */
const MAX_NAME_WORDS = 4;

/** The words of a rule's own text (its `rule` and `quote`), runs of letters, digits, `_` and `-`, normalised as tool
 * names are; and its phrases: every run of 1 to MAX_NAME_WORDS words that only spaces separate, joined and normalised
 * the same way, so "lookup order" names lookup_order. Whole words only: "reorder" never names `order`. */
function ruleWords(rule: Dict): [Set<string>, Set<string>] {
  const words = new Set<string>();
  const phrases = new Set<string>();
  for (const key of ["rule", "quote"]) {
    const text = get(rule, key);
    if (typeof text !== "string") continue;
    let run: string[] = [];
    let word = "";
    const endWord = (): void => {
      const w = normTool(word);
      const raw = word;
      word = "";
      if (!w) {
        if (raw) run = [];  // a standalone - or _ ("lookup - order") ends a phrase, as punctuation does
        return;
      }
      words.add(w);
      run.push(w);
      for (let i = Math.max(0, run.length - MAX_NAME_WORDS); i < run.length; i++) phrases.add(run.slice(i).join(""));
    };
    for (const c of [...cpArray(text), "."]) {
      if (c === "_" || c === "-" || isAlnum(c)) word += c;
      else {
        endWord();
        if (strip(c)) run = [];  // punctuation ends a phrase; a space only a word
      }
    }
  }
  return [words, phrases];
}

/** tools_named: the case's tools (normalised) the rule's own text names -- the one sign a case's tools check is about
 * that rule, and not about another rule the case also covers -- and whether it says only "tool(s)". */
function toolsNamed(rule: Dict, tools: string[]): [Set<string>, boolean] {
  const [words, phrases] = ruleWords(rule);
  const named = new Set(tools.map(normTool).filter((t) => t && phrases.has(t)));
  return [named, named.size === 0 && (words.has("tool") || words.has("tools"))];
}

/** The layers a case failed, when its own verdict is fail: a rule's pass on it says little. */
function caseFailedLayers(verdict: Dict): string[] {
  if (!pyEq(get(verdict, "verdict"), "fail")) return [];
  const layers = get(verdict, "layers");
  if (!isDict(layers)) return [];
  return sortedStrs(items(layers).filter(([, row]) => pyEq(isDict(row) ? get(row, "verdict") : row, "fail"))
    .map(([name]) => String(name)));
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
    // #323: the judge pass writes why a verdict did not stand as `not_counted` (a refusal case) or `check_failed`.
    const reason = crit === null ? null : (["not_counted", "check_failed", "reason"].map((k) => get(crit, k)).find((v) => truthy(v)) ?? null);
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
  // A case's expect.tools, credited through its covers (--cases) to a rule with no check it does not list.
  row.set("tools", pyDict<JsonValue>({ pass: 0, fail: 0, unscored: 0, cases: [] }));
  // Cases that cover it and assert expect.tools, whose tools its text does not name (nor "tool"): not credited.
  row.set("tools_uncredited", []);
  // Cases whose tools check may bear on it, but gives it no verdict: its text says only "tool(s)", or the case
  // failed on a tool the rule does not name. Shown, never counted, never a gate.
  row.set("tools_evidence", []);
  // Every case that covers it (--cases) or lists it, with the case's own verdict: how a rule with no verdict of its
  // own did (#313). Never the rule's verdict, never a gate.
  row.set("covering", []);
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
  const t = row.get("tools") as Dict;
  const j = row.get("judged") as Dict;
  const h = row.get("holdout") as Dict;
  const sumValues = (d: JsonValue): number => values(d as Dict).reduce((acc: number, v) => acc + (v as number), 0);
  const checkedBy = (
    [
      ["scripted", n(s, "pass") + n(s, "fail") + n(s, "unscored")],
      ["tools", n(t, "pass") + n(t, "fail") + n(t, "unscored")],
      ["judged", sumValues(j.get("provisional") as Dict) + sumValues(j.get("calibrated") as Dict) + n(j, "unjudged")],
    ] as [string, number][]
  )
    .filter(([, count]) => count)
    .map(([kind]) => kind);
  if (n(h, "checked") && !checkedBy.includes("scripted")) checkedBy.unshift("scripted");
  row.set("checked_by", checkedBy);
  // `verdict` is the SCRIPTED verdict (with the tools one): the one that is also in a case's verdict.
  if (n(s, "fail") || n(h, "fail") || n(t, "fail")) row.set("verdict", "fail");
  else if (n(s, "pass") || n(t, "pass")) row.set("verdict", "pass");
  else if (checkedBy.includes("scripted") || checkedBy.includes("tools")) row.set("verdict", "unscored");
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

/** The covering cases that reached `verdict`. */
function covering(r: Dict, verdict: string): Dict[] {
  return (r.get("covering") as Dict[]).filter((c) => pyEq(c.get("verdict"), verdict));
}

/** How the cases of a rule with no verdict of its own did: "fail" or "pass" (all that were scored), "mixed", or null
 * (no case, or none that reached a verdict): only that is really not checked. */
function coveredAs(r: Dict): "fail" | "mixed" | "pass" | null {
  if (r.get("verdict") !== "not checked") return null;
  const [failed, passed] = [covering(r, "fail").length > 0, covering(r, "pass").length > 0];
  if (failed) return passed ? "mixed" : "fail";
  return passed ? "pass" : null;
}

const COVERED_HEAD = { fail: "COVERED, FAILED", mixed: "covered, mixed", pass: "covered, passed" } as const;

/** "2 failed: c-1 (answer), c-4 (http); 1 passed: c-2; 1 no verdict: c-3 (infra_error)", each list cut at SHOWN. */
function coveringLine(r: Dict): string {
  const id = (c: Dict): string => pyStr(c.get("case_id"));
  const part = (what: string, named: string[]): string[] => named.length === 0 ? []
    : [`${named.length} ${what}: ${named.slice(0, SHOWN).join(", ")}` +
      (named.length > SHOWN ? ` and ${named.length - SHOWN} more` : "")];
  const none = (r.get("covering") as Dict[]).filter((c) => !pyEq(c.get("verdict"), "fail") && !pyEq(c.get("verdict"), "pass"));
  return [
    ...part("failed", covering(r, "fail").map((c) => `${id(c)} (${(c.get("failed") as string[]).join(", ")})`)),
    ...part("passed", covering(r, "pass").map(id)),
    ...part("no verdict", none.map((c) => `${id(c)} (${pyStr(c.get("verdict"))})`)),
  ].join("; ");
}

/** What a failing entry did to the gate: nothing to say when it closed it, else why not. */
function gateNote(entry: Dict): string {
  if (entry.get("closes_gate") === true) return "";
  return entry.has("case_verdict") ? ` (its case is ${pyStr(entry.get("case_verdict"))}: no gate closed)` : " (not gating)";
}

/** case_label. */
function caseLabel(entry: Dict): string {
  const bits = [pyStr(entry.get("case_id"))];
  if (truthy(get(entry, "failed_repeats"))) bits.push(`failed ${pyStr(entry.get("failed_repeats"))} repeats`);
  return bits.join(" ");
}

/** A rule checked only through its cases' tools (--cases), not listed by any case. */
function viaToolsOnly(r: Dict): boolean {
  const by = r.get("checked_by") as string[];
  return by.length > 0 && by.every((kind) => kind === "tools");
}

/** summary_lines. */
function summaryLines(rows: Dict[], runId: JsonValue, withCovers: boolean): string[] {
  const verdictOf = (r: Dict): string => r.get("verdict") as string;
  const checked = rows.filter((r) => verdictOf(r) !== "not checked");
  const viaTools = checked.filter(viaToolsOnly);
  const failing = rows.filter((r) => verdictOf(r) === "fail");
  const coveredFailed = rows.filter((r) => coveredAs(r) === "fail" || coveredAs(r) === "mixed");
  const lines = [
    `business rules: ${rows.length} in profile.yaml, ${checked.length - viaTools.length} ` +
      `listed by the cases of run ${pyStr(runId)}` + (viaTools.length > 0 ? `, ${viaTools.length} via tools` : "") +
      `, ${failing.length} failing` +
      (coveredFailed.length > 0 ? `, ${coveredFailed.length} not checked itself but covered by a failed case` : ""),
  ];
  for (const r of rows) {
    const tags = [r.get("status") as string, ...(r.get("checked_by") as string[])];
    let head = verdictOf(r) === "fail" ? upper(verdictOf(r)) : verdictOf(r);
    const covered = coveredAs(r);
    const evidenceRows = r.get("tools_evidence") as Dict[];
    if (covered === "fail" || covered === "mixed") head = COVERED_HEAD[covered];
    else if (head === "not checked" && evidenceRows.some((e) => ["pass", "fail"].includes(e.get("verdict") as string))) {
      head = "evidence only";
    } else if (covered !== null) head = COVERED_HEAD[covered];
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
      const gate = gateNote(entry);
      lines.push(`      ${caseLabel(entry)}: ${what}${gate}`);
    }
    const extra = n(s, "fail") - SHOWN;
    if (extra > 0) lines.push(`      and ${extra} more`);
    for (const entry of (s.get("cases") as Dict[]).filter((c) => truthy(get(c, "case_failed"))).slice(0, SHOWN)) {
      lines.push(`      ${caseLabel(entry)}: pass, on a case that failed ` +
        `(${(entry.get("case_failed") as string[]).join(", ")}): it says little there`);
    }
    const t = r.get("tools") as Dict;
    if (n(t, "pass") + n(t, "fail") + n(t, "unscored")) {
      lines.push(`    tools (expect.tools, via covers): ${n(t, "fail")} fail, ${n(t, "pass")} pass, ` +
        `${n(t, "unscored")} unscored`);
    }
    for (const entry of (t.get("cases") as Dict[]).filter((c) => c.get("verdict") === "fail").slice(0, SHOWN)) {
      const gate = gateNote(entry);
      lines.push(`      ${caseLabel(entry)}: trajectory ${pyStr(entry.get("failed"))}${gate}`);
    }
    const evidence = r.get("tools_evidence") as Dict[];
    for (const entry of evidence.slice(0, SHOWN)) {
      const detail = entry.get("failed") ?? entry.get("reason") ?? null;
      lines.push(`    possibly related: ${pyStr(entry.get("case_id"))}'s tools check ${pyStr(entry.get("verdict"))}` +
        (detail !== null ? ` (${pyStr(detail)})` : "") + `; ${pyStr(entry.get("why"))}: no verdict for this rule`);
    }
    if (evidence.length > SHOWN) lines.push(`    and ${evidence.length - SHOWN} more possibly related`);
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
    const noVerdict = ["not checked", "unscored"].includes(verdictOf(r)) ||
      (verdictOf(r) === "judged" && r.get("judged_verdict") === null);
    if (noVerdict && (covering(r, "fail").length > 0 || (verdictOf(r) === "not checked" && truthy(r.get("covering"))))) {
      lines.push(`    its case(s): ${coveringLine(r)}`);
    }
    if (covered !== null) {
      lines.push(`    ${r.get("check") === null ? "nothing checked this rule itself"
        : "its own check ran on no case (none lists it in expect.answer.rules)"}: ` + (covered === "pass"
        ? "it held only as far as its case(s) check it"
        : "read each failed answer against it; the case may have failed on something else"));
    }
    if (verdictOf(r) === "not checked") {
      if (!truthy(r.get("covering"))) {
        lines.push("    no case in this run lists it in " + "expect.answer.rules" +
          (withCovers ? " or covers it" : " (--cases <plan.json> credits a case's expect.tools through its covers, and " +
            "shows how each case that covers it did)"));
      }
      const uncredited = r.get("tools_uncredited") as string[];
      if (uncredited.length > 0) {
        lines.push(`    covered by ${uncredited.slice(0, SHOWN).join(", ")}${uncredited.length > SHOWN ? " and more" : ""}` +
          ", whose tools check does not name this rule's tools (its rule or quote names none of them, nor \"tool\")");
      }
    }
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
  ap.addArgument("--cases", {
    help: "the run's cases (its plan.json, or the suite or converted.json it was planned from): a rule with no " +
      "check that a case covers without listing it in expect.answer.rules is credited with that case's " +
      "trajectory verdict when the case asserts expect.tools and a run of 1-4 words of the rule's own text (rule or " +
      "quote) spells one of those tools (compared lowercase, _ - and spaces dropped; punctuation, or a standalone _ " +
      "or -, ends a run): a pass only when every repeat's check asserted each tool the rule names, a fail only " +
      "when the failure names one of the rule's tools, else the case is shown as possibly related evidence, as it is for a " +
      "rule that says only \"tool\" (never a verdict or a gate); a rule naming nothing has no verdict and says " +
      "so. Either way the report shows how each case that covers a rule did (covered, failed; mixed; passed), and " +
      "\"not checked\" is left for a rule no scored case covers. Only cases whose sha256 the run's manifest records",
  });
  ap.addArgument(["-o", "--out"], { help: "where to write (default <run-dir>/rules.json)" });
  const a = ap.parseArgs(argv);
  const runDir = a["run_dir"] as string;
  const profilePath = a["profile"] as string;
  const judgedFlag = (a["judged"] as string | null) ?? null;
  const outFlag = (a["out"] as string | null) ?? null;
  const casesFlag = (a["cases"] as string | null) ?? null;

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
  const [coversById, mismatched] = casesFlag ? caseCovers(casesFlag, runDir) : [null, 0];

  const rowsById = new PyDict<Dict>(items(rules).map(([rid, rule]): [string, Dict] => [rid, newRow(rid, rule)]));
  const unknown = new Set<string>();
  const listedAnywhere = new Set<string>();
  const credits: [string, Dict][] = [];
  for (const [caseId, caseDir] of caseDirs(runDir)) {
    const verdict = readObject(osPath.join(caseDir, "verdict.json"), "verdict.json");
    const holdout = get(verdict, "holdout") === true;
    const gating = truthy(get(verdict, "gating"));
    // gate.ts's own rule (_common.closesGate): gating and RECORDED fail; a canary is written gating: false.
    const closes = closesGate(verdict);
    for (const [prefix, expect, deciding] of expectsOf(caseDir, verdict)) {
      for (const rid of listedRules(expect)) {
        listedAnywhere.add(rid);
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
            const caseFailed = resVerdict === "pass" ? caseFailedLayers(verdict) : [];
            if (caseFailed.length > 0) res.set("case_failed", caseFailed);
            res.set("closes_gate", closes && resVerdict === "fail");
            if (gating && !closes && resVerdict === "fail") res.set("case_verdict", get(verdict, "verdict"));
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
    if (!holdout) {
      const listed = expectsOf(caseDir, verdict).flatMap(([, expect]) => listedRules(expect));
      for (const rid of new Set([...listed, ...(coversById?.get(caseId) ?? [])])) {
        const v = get(verdict, "verdict");
        (rowsById.get(rid)?.get("covering") as Dict[] | undefined)?.push(
          pyDict<JsonValue>({ case_id: caseId, verdict: v, failed: caseFailedLayers(verdict) }));
      }
    }
    // A rule the case covers and asserts through expect.tools: the case's trajectory verdict, already written,
    // attributed to it (never a new score). Holdout cases are left out.
    const covers = coversById?.get(caseId) ?? [];
    if (holdout || covers.length === 0) continue;
    for (const [prefix, expect] of expectsOf(caseDir, verdict)) {
      if (!truthy(get(expect, "tools"))) continue;
      const tools = expectedTools(get(expect, "tools"));
      for (const rid of covers) {
        const rule = get(rules, rid) ?? null;
        if (!isDict(rule)) continue;
        const [named, wordOnly] = toolsNamed(rule, tools);
        if (named.size === 0 && !wordOnly) {
          credits.push([rid, pyDict<JsonValue>({ case_id: caseId, uncredited: true })]);
          continue;
        }
        const res = merged(pyDict<JsonValue>({ case_id: caseId }),
          wordOnly ? toolsSummary(caseAttempts(verdict, prefix)) : toolsResult(verdict, prefix, named, get(expect, "tools")));
        if (prefix) res.set("turn", pyIntFromStr(cpSlice(prefix, 1, -1)));
        if (wordOnly) res.set("evidence", true);
        if (res.get("evidence") === true) {
          res.set("why", wordOnly ? "its text says only \"tool\""
            : res.get("verdict") === "pass" ? `the check passed without asserting ${(res.get("unchecked") as string[]).join(", ")}`
            : "the failure is not on this rule's tools");
          credits.push([rid, res]);
          continue;
        }
        res.set("closes_gate", closes && res.get("verdict") === "fail");
        if (gating && !closes && res.get("verdict") === "fail") res.set("case_verdict", get(verdict, "verdict"));
        res.set("canary", get(verdict, "canary") === true);
        credits.push([rid, res]);
      }
    }
  }
  // Only for a rule with no check that no case of the run lists in expect.answer.rules: one an answer check or a
  // judged criterion covers is reported by those, never by which tools ran beside them.
  for (const [rid, res] of credits) {
    const row = rowsById.get(rid) ?? null;
    if (row === null || listedAnywhere.has(rid) || row.get("check") !== null) continue;
    if (res.get("evidence") === true) {
      (row.get("tools_evidence") as Dict[]).push(res);
      continue;
    }
    if (res.get("uncredited") === true) {
      // Covered, but the case's tools check is not about this rule: it stays not checked, and says why.
      const seen = row.get("tools_uncredited") as string[];
      const caseId = res.get("case_id") as string;
      if (!seen.includes(caseId)) seen.push(caseId);
      continue;
    }
    const tools = row.get("tools") as Dict;
    inc(tools, res.get("verdict") as string);
    (tools.get("cases") as Dict[]).push(res);
    const failures = row.get("gating_failures") as string[];
    const caseId = res.get("case_id") as string;
    if (res.get("closes_gate") === true && !failures.includes(caseId)) failures.push(caseId);
  }

  const rows = [...rowsById.values()].map((r) => finish(r));
  const lines = summaryLines(rows, get(results, "run_id"), coversById !== null);
  if (mismatched > 0) {
    lines.push(`  --cases: ${mismatched} case(s) differ from the run's (sha256 in manifest.yaml); their covers were ` +
      "not used");
  }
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
      // As the human summary counts them: a rule credited only through its cases' tools is via_tools, not listed.
      listed: count((r) => r.get("verdict") !== "not checked" && !viaToolsOnly(r)),
      via_tools: count((r) => r.get("verdict") !== "not checked" && viaToolsOnly(r)),
      by_verdict: new PyDict<JsonValue>(
        ["fail", "pass", "unscored", "judged", "not checked"].map((v): [string, JsonValue] => [
          v,
          count((r) => r.get("verdict") === v),
        ]),
      ),
      // Of the "not checked" ones, those whose scored covering cases all failed, went both ways, or all passed.
      covered: pyDict<JsonValue>({
        fail: count((r) => coveredAs(r) === "fail"),
        mixed: count((r) => coveredAs(r) === "mixed"),
        pass: count((r) => coveredAs(r) === "pass"),
      }),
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
  writeOutput(out, dumps(doc, { indent: 2, ensureAscii: false }) + "\n", null, Boolean(outFlag));
  printStdout(dumps(pyDict<JsonValue>({ rules_json: out, summary: lines }), { indent: 2, ensureAscii: false }));
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
