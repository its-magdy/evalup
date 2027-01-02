// `evalup run` (#317, #321): a run in one command. A skill made these calls one by one, and each one re-read the whole
// session: convert-suite, validate-cases, make-plan, run-cases, gate --show-cases, rule-report, and a search of
// results.json.
//
// It is a chain and nothing more. Each step is the existing CLI, started as its own process (_common.scriptArgv), so
// every check, refusal and verdict is that CLI's. What this file adds is when to stop, which lines of a step are worth
// printing, and one block of numbers read from the finished run.
//
// It never approves an adapter, never sets EVALUP_TRUST_ADAPTER, never spends a holdout look and never pins a baseline.
//
// Exit codes. Every non-zero code of run-cases is this command's, with the runner's own JSON error printed by the runner
// itself. Beside them: 1 is also an error validate-cases found (nothing was run), and a step that broke; 9 is the cost
// stop, before any app call; 10 is a finished run whose gate is closed. 128 + N is a runner killed by signal N.
import { constants as osConstants } from "node:os";
import { closeSync, constants as fsConstants, openSync, readdirSync, rmSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import { escaped, show, word } from "./_case_digest.ts";
import {
  FULL_MODE_REMOVED, RUN_ID_RE, addVersionFlag, die, isMain, loadObject, loadText, osPath, outputRefusal, printStdout, scriptArgv,
  spawnEnv, unsafeCaseId, writeOutput,
} from "./_common.ts";
import { MODES, failingIds, select } from "./make_plan.ts";
import { type JsonValue, PyDict, dumps, get, isDict, isInt, items, loads, pyDict, truthy } from "./_pyjson.ts";
import { isNumber } from "./_pynum.ts";
import { addSeconds, compareCodePoints, decodeTextFile, pyRepr, pyStr, strftime, strip, utcNow } from "./_pystr.ts";
import { machineSigned } from "./validate_cases.ts";

export const EXIT_COST_STOP = 9;
export const EXIT_GATE_CLOSED = 10;
/** The most cases a smoke run may have and still start without a yes (run/SKILL.md §2). */
export const SMOKE_FREE_CASES = 15;

type Dict = PyDict<JsonValue>;

const dict = (x: unknown): Dict => (isDict(x) ? (x as Dict) : new PyDict<JsonValue>());
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
const say = (text: string): void => printStdout(text);

/** A step's own text on one line: a raw control character would let a file's text start a line of its own. */
function oneLine(text: string): string {
  let out = "";
  for (const c of text) out += (c.codePointAt(0) as number) < 0x20 ? dumps(c).slice(1, -1) : c;
  return escaped(out);
}

/** A case id as it is, or quoted when it is not one a run accepts. */
const idText = (id: unknown): string => (typeof id === "string" && unsafeCaseId(id) === null ? id : show(id, 60));

// -- the steps ----------------------------------------------------------------------------------------------------------

interface Step {
  code: number;
  out: string;
  err: string;
}

/** One CLI, to its end. `quiet` keeps its stderr for the caller; otherwise it goes straight through. */
function step(script: string, args: readonly string[], quiet = false): Step {
  const proc = Bun.spawnSync([...scriptArgv(osPath.join(import.meta.dir, script)), ...args],
    { ...spawnEnv(), stdin: "ignore", stdout: "pipe", stderr: quiet ? "pipe" : "inherit" });
  const signal = proc.signalCode as keyof typeof osConstants.signals | undefined;
  return {
    code: proc.exitCode ?? 128 + (signal === undefined ? 0 : osConstants.signals[signal]),
    out: decodeTextFile(proc.stdout), err: quiet ? decodeTextFile(proc.stderr as Uint8Array) : "",
  };
}

/** The JSON object a step printed, or null. */
function printed(out: string): Dict | null {
  try {
    const doc = loads(out);
    return isDict(doc) ? doc : null;
  } catch {
    return null;
  }
}

/** A step that refused or broke: its own words, and its exit code. */
function refused(done: Step): number {
  for (const text of [done.err, done.out]) if (strip(text)) say(text.trimEnd());
  return done.code;
}

/** The runner, in the foreground. It writes to this command's own stdout and stderr, so its JSON error arrives unchanged
 * and nothing it says is lost if this process dies first. A signal to this process goes on to the runner: one that
 * stops the command stops the calls too, and the run stays as `evalup wait-run` expects it. */
async function runner(args: readonly string[]): Promise<[number, string | null]> {
  const child = Bun.spawn([...scriptArgv(osPath.join(import.meta.dir, "run_cases.ts")), ...args],
    { ...spawnEnv(), stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  const forward = (signal: NodeJS.Signals): void => {
    // A terminal sends its Ctrl-C to both processes.
    if (signal !== "SIGINT" || !process.stdin.isTTY) child.kill(signal);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, forward);
  await child.exited;
  for (const signal of signals) process.removeListener(signal, forward);
  const by = child.signalCode as keyof typeof osConstants.signals | null;
  return by === null ? [child.exitCode as number, null] : [128 + osConstants.signals[by], by];
}

// -- validation -----------------------------------------------------------------------------------------------------------

/** validate-cases' findings as text: every error with every wording; each warning code once, with its first wording, its
 * count and its cases. Of a sealed case only the code and a count: a message can quote its text. */
function findingLines(findings: readonly Dict[], sealed: ReadonlySet<string>, full: string): string[] {
  const groups = new Map<string, Dict[]>();
  for (const f of findings) {
    const key = `${pyStr(get(f, "severity"))} ${pyStr(get(f, "code"))}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  const out: string[] = [];
  for (const [key, group] of groups) {
    const wordings = new Map<string, Dict[]>();
    const hidden = new Set<string>();
    for (const f of group) {
      const id = get(f, "case_id");
      if (typeof id === "string" && sealed.has(id)) hidden.add(id);
      else {
        const text = unnamed(pyStr(get(f, "message")), sealed);
        wordings.set(text, [...(wordings.get(text) ?? []), f]);
      }
    }
    if (hidden.size > 0) out.push(`  ${key} (${plural(hidden.size, "sealed case")}, not named)`);
    const where = (found: readonly Dict[]): string => {
      const ids = [...new Set(found.map((f) => get(f, "case_id")).filter((id) => id !== null))];
      const times = ids.length === found.length ? "" : `${found.length}x`;
      return [times, ids.map(idText).join(", ")].filter(Boolean).join("; ");
    };
    const all = [...wordings];
    if (all.length === 0) continue;
    if (key.startsWith("ERROR")) {
      for (const [text, found] of all) out.push(`  ${key} (${where(found)}): ${oneLine(text)}`);
      continue;
    }
    const [first] = all[0] as [string, Dict[]];
    const more = all.length - 1;
    out.push(`  ${key} (${where(all.flatMap(([, found]) => found))}): ${oneLine(first)}` +
      (more > 0 ? ` [${plural(more, "other wording")} in ${full}]` : ""));
  }
  return out;
}

/** A message of an unsealed case or of the suite can name a sealed one (a parent, a twin). */
function unnamed(text: string, sealed: ReadonlySet<string>): string {
  let out = text;
  for (const id of sealed) if (id !== "") out = out.split(id).join("<sealed case>");
  return out;
}

/** convert-suite, then validate-cases over what it wrote. null: go on; else the exit code. */
function validate(stateDir: string, work: string): number | null {
  const at = (name: string): string => osPath.join(work, name);
  const converted = step("convert_suite.ts", [stateDir, "-o", at("converted.json"), "--split-dir", work]);
  if (converted.code !== 0) return refused(converted);
  const args = ["--cases", at("suite.json"), "--capabilities", at("capabilities.json"), "--adapter", at("adapter.json"),
    "--profile", at("profile.json")];
  for (const name of ["manifest", "rubrics"]) if (osPath.isfile(at(`${name}.json`))) args.push(`--${name}`, at(`${name}.json`));
  const checked = step("validate_cases.ts", args);
  const doc = printed(checked.out);
  const findings = get(doc ?? new PyDict<JsonValue>(), "findings");
  if (doc === null || !Array.isArray(findings) || checked.code > 1) return refused(checked) || 1;
  const summary = dict(get(doc, "summary"));
  const cases = list(loads(loadText(at("suite.json")) ?? "[]")).map(dict);
  // By its id, and by what validate-cases calls a case that has no usable one.
  const sealed = new Set(cases.flatMap((c, i) => (holdsHoldout(get(c, "split")) ? [get(c, "id"), `<no id: cases[${i}]>`] : []))
    .filter((id): id is string => typeof id === "string"));
  // Every wording, for the reader of a shortened warning; a sealed case's is in validate-cases' own output only.
  const full = at("validation.json");
  const shown = findings.map(dict).filter((f) => !sealed.has(get(f, "case_id") as string))
    .map((f) => new PyDict<JsonValue>([...f.entries()].map(([k, v]): [string, JsonValue] => [k, typeof v === "string" ? unnamed(v, sealed) : v])));
  writeOutput(full, dumps(pyDict<JsonValue>({ findings: shown }), { indent: 2, ensureAscii: false }) + "\n");
  const errors = Number(get(doc, "error_count"));
  say(`Validated ${plural(cases.length, "case")}: ${plural(errors, "error")}, ${plural(Number(get(doc, "warn_count")), "warning")}`);
  for (const line of findingLines(findings.map(dict), sealed, full)) say(line);
  const fixes = list(get(summary, "label_fixes_open")).map(dict);
  if (fixes.length > 0) {
    const open = fixes.filter((f) => !sealed.has(get(f, "case") as string));
    const hidden = fixes.length - open.length;
    say(`  label fixes awaiting the owner: ${[...open.map((f) => `${idText(get(f, "case"))} (${oneLine(pyStr(get(f, "status")))})`),
      ...(hidden > 0 ? [`${hidden} on sealed cases, not named`] : [])].join(", ")}`);
  }
  const gaps = list(get(dict(get(summary, "traceability")), "gaps"));
  if (gaps.length > 0) say(`  not covered: ${gaps.map((g) => oneLine(pyStr(g))).join("; ")}`);
  if (checked.code === 0) return null;
  say("NOTHING WAS RUN: fix every ERROR in the YAML, in one round, then run this again. Never edit work/*.json.");
  return checked.code;
}

function holdsHoldout(split: unknown): boolean {
  return typeof split === "string" ? split.includes("holdout") : list(split).includes("holdout");
}

// -- the plan's inputs ------------------------------------------------------------------------------------------------------

/** --filter-failing: the newest finished run that scored a case of this tag and can be compared (make-plan's own rule:
 * same dataset_version and scoring version), or null. */
function lastRunOfTag(stateDir: string, converted: Dict, tag: string, split: string, version: number | bigint | null): string | null {
  const manifest = dict(get(converted, "manifest"));
  const declared = manifest.has("dataset_version") ? get(manifest, "dataset_version") : get(manifest, "version");
  const wanted = version ?? (isInt(declared) ? declared : 1);
  const tagged = new Set(select(list(get(converted, "cases")).map(dict), split, tag).map((c) => get(c, "id")));
  const reports = osPath.join(stateDir, "reports");
  const names = (osPath.isdir(reports) ? readdirSync(reports) : []).map((name) => [name, RUN_ID_RE.fullmatch(name)] as const)
    .filter(([, m]) => m !== null && m.group(1) !== "holdout").map(([name, m]) => [name, (m as { group(n: number): string | null }).group(2) as string] as const)
    .sort((a, b) => compareCodePoints(b[1], a[1]) || compareCodePoints(b[0], a[0]));
  for (const [name] of names) {
    const dir = osPath.join(reports, name);
    if (!["results.json", "manifest.yaml", "verdicts.jsonl"].every((f) => osPath.isfile(osPath.join(dir, f)))) continue;
    const results = printed(loadText(osPath.join(dir, "results.json"), () => undefined) ?? "");
    if (results === null || get(dict(get(results, "summary")), "status") === "running") continue;
    const scored = list(get(results, "cases")).map(dict)
      .some((r) => tagged.has(get(r, "case_id")) && ["pass", "fail"].includes(get(r, "verdict") as string));
    if (scored && failingIds(dir, wanted) !== null) return dir;
  }
  return null;
}

/** This run's id and a plan file of its own, `work/plan-<run-id>.json`: one shared plan.json could be another run's by
 * the time this one reports (or is resumed: wait-run looks for that name). The file is made here, so that two runs
 * started in one second take two ids. */
function ownPlan(work: string, mode: string, given: string | null): [string, string] {
  const at = (id: string): string => osPath.join(work, `plan-${id}.json`);
  // An id of another shape is make-plan's to refuse, and names no file.
  if (given !== null) {
    if (!RUN_ID_RE.fullmatch(given)) return [given, osPath.join(work, "plan.json")];
    // A cut-off run is resumed from this file: a second run under its id would replace or remove it.
    const taken = [at(given), osPath.join(osPath.dirname(work), "reports", given)].find((path) => osPath.lexists(path));
    if (taken !== undefined) die(`--run-id ${given} is taken: ${taken} exists. Resume that run (evalup wait-run prints how), or use another id`);
    return [given, at(given)];
  }
  for (let s = 0; ; s++) {
    const id = `${mode}-${strftime(addSeconds(utcNow(), s), "%Y%m%dT%H%M%SZ")}`;
    const refusal = outputRefusal(at(id));
    if (refusal !== null) die(refusal);
    try {
      closeSync(openSync(at(id), fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o666));
      return [id, at(id)];
    } catch (e) {
      if ((e as { code?: unknown }).code !== "EEXIST" || s >= 60) throw e;
    }
  }
}

interface Baseline {
  id: string;
  verdicts: string;
  k: string | null;
}

/** reports/baseline.json's run, as run-modes.md says to pass it: its verdicts_for_stats.jsonl, and its k. */
function pinned(stateDir: string): Baseline | null {
  const reports = osPath.join(stateDir, "reports");
  const pointer = osPath.join(reports, "baseline.json");
  if (!osPath.isfile(pointer)) return null;
  const doc = loadObject(pointer);
  const id = get(doc, "run_id");
  const without = "--no-baseline runs without a comparison; then pin afresh";
  if (typeof id !== "string" || !RUN_ID_RE.fullmatch(id) || id.startsWith("holdout-")) {
    die(`bad input: ${pointer}: run_id ${pyRepr(id)} names no run that can be a baseline. ${without}`);
  }
  const verdicts = osPath.join(reports, id, "verdicts_for_stats.jsonl");
  if (!osPath.isfile(verdicts)) die(`bad input: the pinned baseline run ${id} is gone (no ${verdicts}). ${without}`);
  const k = get(doc, "k");
  return { id, verdicts, k: isInt(k) ? String(k) : null };
}

// -- the estimate -------------------------------------------------------------------------------------------------------------

/** The runner's dry run as one line, and what else it says that the user has to hear before the run. */
function estimateLines(report: Dict, whole: boolean): string[] {
  const n = (key: string): string => pyStr(get(report, key));
  const estimate = dict(get(report, "estimate"));
  const floors = [`wait floor ${n("wait_floor_s")} s`];
  if (report.has("pace_floor_s")) floors.push(`pace floor ${n("pace_floor_s")} s (${n("pace_max_s")} s with every retry)`);
  const usd = get(estimate, "usd");
  const out = [`Estimate: ${n("app_calls_planned")} app calls (${n("app_calls_max")} with every retry); ${floors.join(", ")}, ` +
    "plus the app's own latency" + (usd === null ? "" : `; $${pyStr(usd)}, at most $${pyStr(get(estimate, "usd_max"))}`)];
  if (report.has("earliest_start")) out.push(`  earliest safe start (--not-before): ${oneLine(dumps(get(report, "earliest_start"), { ensureAscii: false }))}`);
  if (report.has("resume_expected")) out.push(`  a resume will be needed: ${oneLine(dumps(get(report, "resume_expected"), { ensureAscii: false }))}`);
  if (!whole) return out;
  const models = list(get(estimate, "models"));
  if (models.length > 0) out.push(`  models: ${models.map((m) => word(m)).join(", ")}`);
  if (truthy(get(estimate, "note"))) out.push(`  ${oneLine(pyStr(get(estimate, "note")))}`);
  const skips = new Map<string, number>();
  for (const c of list(get(report, "cases")).map(dict)) {
    const why = get(c, "skip_reason");
    if (why !== null) skips.set(pyStr(why), (skips.get(pyStr(why)) ?? 0) + 1);
  }
  for (const [why, count] of skips) out.push(`  ${plural(count, "case")} will be skipped: ${oneLine(why)}`);
  if (report.has("unresolved_login")) out.push(`  not set: ${oneLine(dumps(get(report, "unresolved_login"), { ensureAscii: false }))}`);
  return out;
}

// -- the numbers of a finished run ----------------------------------------------------------------------------------------------

/** A run's JSON object, or null when the run wrote none. */
function readRun(runDir: string, ...name: string[]): Dict | null {
  const path = osPath.join(runDir, ...name);
  return osPath.isfile(path) ? printed(loadText(path, () => undefined) ?? "") : null;
}

/** A case's `expect`, and each turn's. */
function expects(case_: Dict): Dict[] {
  return [get(case_, "expect"), ...list(get(dict(get(case_, "input")), "turns")).map((t) => get(dict(t), "expect"))].filter(isDict) as Dict[];
}

const answerOf = (expect: Dict): Dict => dict(get(expect, "answer"));

/** Does a case of the run list or cover a rule or a risk? */
function namesRule(cases: readonly Dict[]): boolean {
  return cases.some((c) => list(get(c, "covers")).length > 0 || expects(c).some((e) => list(get(answerOf(e), "rules")).length > 0));
}

/** `{cases, case_ids}` of the summary, or null: the ids, and the sealed ones as a count. */
function flagged(summary: Dict, key: string): string | null {
  const row = get(summary, key);
  if (!isDict(row)) return null;
  const ids = list(get(row, "case_ids"));
  const hidden = Number(get(row, "cases")) - ids.length;
  return [...ids.map(idText), ...(hidden > 0 ? [plural(hidden, "sealed case")] : [])].join(", ");
}

function routingLines(report: Dict): string[] {
  if (!report.has("accuracy")) return truthy(get(report, "reason")) ? [`Routing: ${show(get(report, "reason"))}`] : [];
  const wrong: string[] = [];
  for (const [expected, row] of items(dict(get(report, "confusion_matrix")))) {
    for (const [got, n] of items(dict(row))) if (got !== expected) wrong.push(`${word(expected)} -> ${word(got)} ${pyStr(n)}`);
  }
  const spurious = list(get(dict(get(report, "spurious_labels")), "labels"));
  return [`Routing: accuracy ${pyStr(get(report, "accuracy"))}, macro-F1 ${pyStr(get(report, "macro_f1"))} (n=${pyStr(get(report, "n"))})` +
    `; confused (expected -> got): ${wrong.join(", ") || "none"}` +
    (spurious.length > 0 ? `; spurious labels: ${spurious.map((s) => word(s)).join(", ")}` : "")];
}

function reliabilityLines(report: Dict): string[] {
  if (!report.has("pass_at_k")) return truthy(get(report, "reason")) ? [`Reliability: ${show(get(report, "reason"))}`] : [];
  const k = pyStr(get(report, "k"));
  const excluded = list(get(report, "excluded_cases"));
  return [`Reliability: pass@${k} ${pyStr(get(report, "pass_at_k"))}, pass^${k} ${pyStr(get(report, "pass_hat_k"))}, gap ` +
    `${pyStr(get(report, "flakiness_gap"))} over ${plural(Number(get(report, "n_cases")), "case")}` +
    (excluded.length > 0 ? `; excluded (not all repeats scored): ${excluded.map((e) => (isDict(e) ? idText(get(e as Dict, "case_id")) : idText(e))).join(", ")}` : "")];
}

function comparisonLines(report: Dict): string[] {
  const out: string[] = [];
  for (const key of ["case_attrition_warning", "coverage_warning", "comparability_warning"]) {
    if (truthy(get(report, key))) out.push(`  ${oneLine(pyStr(get(report, key)))}`);
  }
  const mde = get(report, "min_detectable_effect_at_this_n");
  if (report.has("delta")) {
    out.push(`  pass rate ${pyStr(get(report, "baseline_pass_rate"))} -> ${pyStr(get(report, "candidate_pass_rate"))} (delta ` +
      `${pyStr(get(report, "delta"))}); fixed ${pyStr(get(report, "fixed_by_candidate"))}, broken ` +
      `${pyStr(get(report, "broken_by_candidate"))}; n=${pyStr(get(report, "n"))} can only detect ` +
      `~${isNumber(mde) ? `${Math.round(Number(pyStr(mde)) * 100)}pp` : pyStr(mde)}; P(better) ${pyStr(get(report, "p_candidate_better"))}`);
    if (truthy(get(report, "advice"))) out.push(`  ${oneLine(pyStr(get(report, "advice")))}`);
  } else if (truthy(get(report, "reason"))) out.push(`  not compared: ${oneLine(pyStr(get(report, "reason")))}`);
  const across = get(report, "across_versions");
  if (isDict(across)) {
    const a = across;
    const rows = (key: string): string => list(get(a, key)).map((r) => (isDict(r)
      ? `${idText(get(r as Dict, "case_id"))} (${get(r as Dict, "verdict") === null ? "no verdict" : word(get(r as Dict, "verdict"))})` : idText(r))).join(", ");
    out.push(`  another dataset_version: only the ${pyStr(get(a, "unchanged"))} unchanged case(s) are compared`);
    for (const [key, name] of [["changed", "changed (one that passes may have been weakened: read the edit)"], ["new", "new"],
      ["unchanged_no_baseline_verdict", "unchanged, but not scored in the baseline"], ["not_in_this_run", "not in this run"]] as const) {
      if (list(get(a, key)).length > 0) out.push(`    ${name}: ${rows(key)}`);
    }
    const sealed = get(a, "now_sealed");
    if (truthy(sealed)) out.push(`    now sealed: ${Array.isArray(sealed) ? sealed.length : pyStr(sealed)}`);
  }
  return out;
}

/** pass / (pass + fail) per layer over the run's cases, canaries apart. */
function layerLine(results: Dict, canaries: ReadonlySet<unknown>): string | null {
  const counts = new Map<string, [number, number]>();
  for (const row of list(get(results, "cases")).map(dict)) {
    if (canaries.has(get(row, "case_id"))) continue;
    for (const [name, verdict] of items(dict(get(row, "layers")))) {
      if (verdict !== "pass" && verdict !== "fail") continue;
      const [pass, all] = counts.get(name) ?? [0, 0];
      counts.set(name, [pass + (verdict === "pass" ? 1 : 0), all + 1]);
    }
  }
  return counts.size === 0 ? null
    : `Passed of scored, by layer: ${[...counts].map(([name, [pass, all]]) => `${word(name)} ${pass}/${all}`).join(", ")}`;
}

interface Facts {
  mode: string;
  stateDir: string;
  runDir: string;
  cases: readonly Dict[];
  baseline: string | null;
  /** Part of the suite was left out (--layer, --single-turn): no baseline. */
  partial: boolean;
  closed: boolean;
}

/** What the report needs and the digest does not say; an empty field is left out. */
function reportLines(f: Facts): string[] {
  const results = readRun(f.runDir, "results.json") ?? new PyDict<JsonValue>();
  const summary = dict(get(results, "summary"));
  const out: string[] = [];
  const canaries = new Set(f.cases.filter((c) => list(get(c, "split")).includes("canary")).map((c) => get(c, "id")));
  const layers = layerLine(results, canaries);
  if (layers !== null) out.push(layers);
  const routing = readRun(f.runDir, "routing_report.json");
  if (routing !== null) out.push(...routingLines(routing));
  const reliability = readRun(f.runDir, "reliability.json");
  if (reliability !== null) out.push(...reliabilityLines(reliability));
  const comparison = readRun(f.runDir, "comparison.json");
  if (comparison !== null) {
    out.push(`Against ${f.baseline === null ? "the baseline" : `baseline ${f.baseline}`}:`, ...comparisonLines(comparison));
  }
  const byStatus = f.cases.filter((c) => {
    const id = get(c, "id");
    const verdict = typeof id === "string" && unsafeCaseId(id) === null ? readRun(f.runDir, "cases", id, "verdict.json") : null;
    return items(dict(get(verdict ?? new PyDict<JsonValue>(), "layers"))).some(([, row]) => get(dict(row), "observed_from") === "status");
  }).length;
  if (byStatus > 0) out.push(`Routing was read from the HTTP status on ${plural(byStatus, "case")}: answered or refused, not which route.`);
  for (const [key, text] of [["untraced_tools", "A tool call may be missing (the model asked for a tool and no span shows it)"],
    ["partly_unread_tools", "A tool call may be missing (tool spans in a form evalup does not read)"],
    ["loops_report_only", "Repeated or many tool calls, found and not failed"]] as const) {
    const ids = flagged(summary, key);
    if (ids !== null) out.push(`${text}: ${ids}`);
  }
  const judged = f.cases.filter((c) => expects(c).some((e) => truthy(get(answerOf(e), "rubric")))).length;
  if (judged > 0) out.push(`Not judged yet: ${plural(judged, "case")} pin${judged === 1 ? "s" : ""} a rubric.`);
  const accepted = f.cases.filter((c) => {
    const review = dict(get(c, "review"));
    return get(review, "status") === "accepted" && !machineSigned(get(review, "by"));
  }).length;
  out.push(`Labels: ${accepted} of ${f.cases.length} accepted by a human.` + (accepted > 0 ? ""
    : " A failure may be the label's error, and no case can close a gate yet. Not pinned: labels unreviewed; a `regression` run after the review pins the baseline."));
  const gates = list(get(results, "cases")).some((r) => truthy(get(dict(r), "gating")));
  if (f.mode === "regression" && accepted > 0 && !f.partial) {
    const has = osPath.isfile(osPath.join(f.stateDir, "reports", "baseline.json"));
    const pin = `evalup pin-baseline ${f.runDir}`;
    if (!gates) out.push("Not for pinning: no case of this run gates.");
    else if (f.closed) out.push(`${has ? "" : "No baseline yet. "}This run is red: pin it only if the user chooses a red baseline, and say so: ${pin}`);
    else out.push(`${has ? "This run may replace the baseline (after a dataset_version bump, or if the user chooses)" : "No baseline yet: pin this run"}: ${pin}`);
  }
  return out;
}

// -- main ---------------------------------------------------------------------------------------------------------------------

/** make-plan's flags that take a value, and its switches: handed on as given. */
const PLAN_VALUES = ["k", "tag", "split", "failing-in", "cases-from", "layer", "oos-route", "max-turns", "manifest-extra", "timeout-s",
  "max-attempts", "backoff-s", "run-id", "dataset-version", "judge-calibration"] as const;
const PLAN_SWITCHES = ["single-turn", "insecure-tls"] as const;
const INTEGERS: ReadonlySet<string> = new Set(["k", "max-turns", "max-attempts", "dataset-version"]);

const HOLDOUT = "--mode holdout is not run by this command: each holdout run spends one of the seal's 5 looks, and only " +
  "/evalup:optimize decides when. It uses evalup optimize-plan, make-plan --mode holdout and run-cases; a release check is " +
  "--mode regression";

export async function main(argv: string[]): Promise<number> {
  const ap = new ArgumentParser({
    description:
      "Convert, validate, plan, run and gate a suite in one command, and print what a report needs. Exit 0: the run " +
      "finished and its gate is open. 1: the suite has an error and nothing was run, or a step broke. 2: bad input. 3-7: " +
      `the runner's own code. ${EXIT_COST_STOP}: stopped on the cost, before any app call; pass --yes once the user agreed. ` +
      `${EXIT_GATE_CLOSED}: the run finished and its gate is CLOSED. 128 + N: the runner was killed by signal N.`,
  });
  addVersionFlag(ap);
  ap.addArgument("state_dir", { help: "the state location (e.g. <app>/.evalup)" });
  ap.addArgument("--mode", { default: "regression", help: "smoke | regression | targeted (default: regression). holdout is refused" });
  ap.addArgument("--yes", {
    action: "store_true",
    help: `start a run that is not a smoke run of ${SMOKE_FREE_CASES} cases or fewer. Only after the user saw the estimate and ` +
      "agreed, under a budget they approved, or headless",
  });
  ap.addArgument("--cost-from", { metavar: "COST_JSON", help: "a priced run's evalup score-cost output: the estimate is in dollars too" });
  ap.addArgument("--not-before", { metavar: "ISO_TIME", help: "start no earlier than this (run-cases --not-before)" });
  ap.addArgument("--baseline-verdicts", {
    metavar: "PATH",
    help: "compare with this run's verdicts_for_stats.jsonl. Default, under regression: the run reports/baseline.json names, " +
      "at its k; none under --layer or another --k",
  });
  ap.addArgument("--no-baseline", { action: "store_true", help: "compare with nothing, whatever reports/baseline.json names" });
  ap.addArgument("--filter-failing", {
    action: "store_true",
    help: "targeted: only the cases that failed in the last comparable run of --tag; every tagged case when there is none",
  });
  for (const name of PLAN_VALUES) {
    ap.addArgument(`--${name}`, { ...(INTEGERS.has(name) ? { type: "int" as const } : {}), help: `evalup make-plan's --${name}` });
  }
  for (const name of PLAN_SWITCHES) ap.addArgument(`--${name}`, { action: "store_true", help: `evalup make-plan's --${name}` });
  const a = ap.parseArgs(argv);
  const text = (name: string): string | null => {
    const value = a[name.replaceAll("-", "_")] ?? null;
    return value === null ? null : String(value);
  };
  const on = (name: string): boolean => a[name.replaceAll("-", "_")] === true;

  const mode = text("mode") as string;
  if (mode === "holdout") die(HOLDOUT);
  if (mode === "full") die(FULL_MODE_REMOVED);
  if (!MODES.has(mode)) die(`--mode must be one of ${[...MODES.keys()].filter((m) => m !== "holdout").join(", ")}, got ${pyRepr(mode)}`);
  const tag = text("tag");
  if (on("filter-failing") && (mode !== "targeted" || tag === null)) die("--filter-failing needs --mode targeted and --tag");
  if (on("filter-failing") && text("failing-in") !== null) die("--filter-failing finds the run itself: drop it or --failing-in");
  if (on("no-baseline") && text("baseline-verdicts") !== null) die("--no-baseline and --baseline-verdicts exclude each other");
  const stateDir = text("state_dir") as string;
  const work = osPath.join(stateDir, "work");
  const given = text("baseline-verdicts");
  const notes: string[] = [];
  let pin = mode === "regression" && given === null && !on("no-baseline") ? pinned(stateDir) : null;
  // A comparison nobody asked for by name must be a fair one. Cases this run leaves out (--single-turn) are no loss to
  // stats; a layer left out turns a failure into a pass, and another k makes other verdicts.
  const [layer, k] = [text("layer"), text("k")];
  const apart = layer !== null ? `--layer ${layer} scores less than it did` : pin?.k != null && k !== null && k !== pin.k
    ? `it ran at k = ${pin.k}, this run at k = ${k}` : null;
  if (pin !== null && apart !== null) {
    notes.push(`not compared with the pinned baseline ${pin.id}: ${apart}`);
    pin = null;
  }

  const invalid = validate(stateDir, work);
  if (invalid !== null) return invalid;

  const converted = osPath.join(work, "converted.json");
  const [runId, planPath] = ownPlan(work, mode, text("run-id"));
  const planArgs = [converted, "--mode", mode, "--state-dir", stateDir, "-o", planPath];
  for (const name of PLAN_VALUES) {
    const value = name === "run-id" ? runId : text(name) ?? (name === "k" ? pin?.k ?? null : null);
    if (value !== null) planArgs.push(`--${name}=${value}`);
  }
  for (const name of PLAN_SWITCHES) if (on(name)) planArgs.push(`--${name}`);
  if (on("filter-failing")) {
    const last = lastRunOfTag(stateDir, loadObject(converted), tag as string, text("split") ?? "full",
      (a["dataset_version"] as number | bigint | null) ?? null);
    if (last === null) notes.push(`no comparable prior run for tag ${pyRepr(tag)}: running every tagged case`);
    else {
      notes.push(`--filter-failing: the cases that failed in ${osPath.basename(last)}`);
      planArgs.push(`--failing-in=${last}`);
    }
  }
  const planned = step("make_plan.ts", planArgs, true);
  const made = printed(planned.out);
  if (planned.code !== 0 || made === null) {
    rmSync(planPath, { force: true });
    return refused(planned) || 1;
  }
  const plan = loadObject(planPath);
  notes.push(...list(get(made, "notes")).map((n) => pyStr(n)));
  const runDir = pyStr(get(made, "out"));
  // A plan no run started from is of no use to anyone.
  process.on("exit", () => {
    if (!osPath.lexists(runDir)) rmSync(planPath, { force: true });
  });
  const count = Number(get(made, "cases"));
  const runArgs = ["--plan", planPath, "--out", runDir];
  const verdicts = given ?? pin?.verdicts ?? null;
  if (verdicts !== null) runArgs.push("--baseline-verdicts", verdicts);
  const notBefore = text("not-before");
  if (notBefore !== null) runArgs.push(`--not-before=${notBefore}`);

  say(`Plan: ${mode}, ${plural(count, "case")}, k = ${pyStr(get(made, "k"))}` + (pin === null ? "" : `, against baseline ${pin.id}`));
  for (const note of notes) say(`  ${oneLine(note)}`);
  const go = on("yes") || (mode === "smoke" && count <= SMOKE_FREE_CASES);
  const costFrom = text("cost-from");
  const dry = step("run_cases.ts", [...runArgs, "--dry-run", ...(costFrom === null ? [] : [`--cost-from=${costFrom}`])], true);
  const estimate = printed(dry.out);
  // A refusal that the run itself would meet is left to it: it is the one that asks for the adapter's approval first.
  if ((dry.code !== 0 || estimate === null) && (!go || costFrom !== null)) return refused(dry) || 1;
  if (dry.code === 0 && estimate !== null) for (const line of estimateLines(estimate, !go)) say(line);
  if (!go) {
    say(`STOPPED BEFORE ANY APP CALL (exit ${EXIT_COST_STOP}): give the user this estimate and ask. Once they agree, run the same ` +
      "command with --yes (also under a budget they approved, or headless).");
    return EXIT_COST_STOP;
  }

  // Before the first app call: what a cut-off run is found by.
  say(`Run ${runId} --out ${runDir} (cut off: evalup wait-run on that path)`);
  const [code, killed] = await runner(runArgs);
  if (killed !== null) {
    say(`The runner was killed (${killed}): nothing of this run is a result. evalup wait-run ${runDir} prints how to resume it.`);
    return code;
  }
  if (code !== 0) return code;

  const gate = step("gate.ts", [runDir, "--show-cases"]);
  say("");
  say(gate.out.trimEnd());
  if (gate.code > 1) {
    say(`The run finished, and evalup gate could not read it (exit ${gate.code}): quote no number.`);
    return 1;
  }
  const cases = list(get(plan, "cases")).map(dict);
  const profile = osPath.join(work, "profile.json");
  say("");
  if (namesRule(cases) && list(get(loadObject(profile), "business_rules")).length > 0) {
    const rules = step("rule_report.ts", [runDir, "--profile", profile, "--cases", planPath]);
    const lines = list(get(printed(rules.out) ?? new PyDict<JsonValue>(), "summary"));
    if (rules.code === 0 && lines.length > 0) for (const line of lines) say(oneLine(pyStr(line)));
    else say(`business rules: not reported (evalup rule-report, exit ${rules.code}): ${oneLine(strip(rules.out))}`);
  }
  for (const line of reportLines({ mode, stateDir, runDir, cases, baseline: pin?.id ?? null, partial: text("layer") !== null || on("single-turn"),
    closed: gate.code !== 0 })) say(line);
  const soft = get(plan, "gate") === "soft" ? " It is a soft gate: feedback on an edit, not a merge decision." : "";
  const summary = dict(get(readRun(runDir, "results.json") ?? new PyDict<JsonValue>(), "summary"));
  const failures = Number(get(summary, "failures") ?? 0);
  const scored = Number(get(summary, "passes") ?? 0) + failures;
  const open = scored === 0 ? ", and no case was scored: no result" : failures > 0 ? `, which is not a pass: ${plural(failures, "case")} failed` : "";
  say(gate.code === 0 ? `GATE OPEN (exit 0)${open}` : `GATE CLOSED (exit ${EXIT_GATE_CLOSED}): see \`gate closed:\` above.${soft}`);
  return gate.code === 0 ? 0 : EXIT_GATE_CLOSED;
}

if (isMain(import.meta)) process.exit(await main(process.argv.slice(2)));
