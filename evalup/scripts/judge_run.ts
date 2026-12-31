// The run-time judge pass, every deterministic step of it: a 1:1 port of judge_run.py (docs/ts-port-handoff.md,
// stage 2b-E). The Python module's docstring is the documentation (and its --help text); each function here names
// its Python twin.
//
// THE WALL (docs/judge-run.md SS8): a judged verdict is `unjudged`, `provisional` or `calibrated`, and none of the
// three reaches a gate, stats.py or an optimize objective. judged.json is a file nothing on the decision path opens.
//
// Where the port differs in form, not in result:
//   - `plan` starts convert_suite.ts through _common.scriptArgv (§6). Every message still names `convert_suite.py`.
//   - A Python dict or list operation that raises on an off-shape value (`plan["max_calls"]` missing, `.get` on a
//     string) throws here too (exit 1), through the small helpers below.
//   - quote_found works in code points, as Python's str.find and len do, so MAX_REDACTED_SPAN counts the same
//     characters when a file holds text outside the BMP.
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  BadJSON,
  HARNESS_VERSION,
  JUDGE_VERSION,
  type MakedirsError,
  RUN_ID_RE,
  addVersionFlag,
  die,
  judgeRecordRefusal,
  judgeKey,
  loadJson,
  loadsStrict,
  makedirs,
  nfc,
  osErrorStr,
  osPath,
  rmtreeIgnoreErrors,
  scoringKey,
  linkRefusal,
  openOutput,
  scriptArgv,
  spawnEnv,
  unsafeCaseId,
  printStdout,
} from "./_common.ts";
import { ignoreOldRun } from "./_ignore.ts";
import {
  type JsonValue,
  PyDict,
  type PyKey,
  PyRecursionError,
  PyTypeError,
  PyValueError,
  dumps,
  get,
  isDict,
  items,
  keys,
  loads,
  pyEq,
  pyLess,
  pySorted,
  pyTypeName,
  rawDecode,
  truthy,
  values,
} from "./_pyjson.ts";
import {
  type PyFloat,
  float,
  floorDiv,
  isFloat,
  isInt,
  isNumber,
  pyIntFromStr,
  pyRound,
  roundF,
  toNumber,
  trueDiv,
} from "./_pynum.ts";
import { compile } from "./_pyre.ts";
import { isCriteriaForm, rubricFindings, splitPin } from "./_rubric.ts";
import {
  PyDateTime,
  casefold,
  cpArray,
  cpLen,
  decodeTextFile,
  epochMicros,
  isAlnum,
  isDigit,
  pyRepr,
  pyStr,
  sortedStrs,
  split,
  strftime,
  strip,
  strptime,
  totalSeconds,
  utcNow,
  utf8Decode,
  utf8Encode,
} from "./_pystr.ts";

type Dict = PyDict<JsonValue>;
type AnyDict = PyDict<JsonValue, PyKey>;

const DESCRIPTION =
  "The run-time judge pass (docs/judge-run.md): plan the " +
  "judge launches for a finished run, record and check " +
  "each reply, merge them into judge/judged.json, and diff " +
  "two passes. Never touches a file the runner, evalup gate " +
  "or evalup stats reads.";

const PLAN_SCHEMA = "evalup/judge-plan/1";
const RECORD_SCHEMA = "evalup/judge-record/1";
const REPLY_SCHEMA = "evalup/judge-reply/1";
const JUDGED_SCHEMA = "evalup/judged/1";
const CALIBRATION_V2 = "evalup/judge-calibration/2";
const MODEL_ID_RE = compile(String.raw`claude-[a-z0-9.-]+`);
const DEFAULT_MAX_CALLS = 25;
const DEFAULT_MODEL = "opus"; // agents/judge.md's frontmatter `model:`
// The measured subagent overhead per launch, 2026-09 user tests (SS11). Read off the Agent result, which shows a
// launch's last API call, not its sum (#191). Not yet measured summed for the judge, so the range stands and is
// labelled.
const LAUNCH_TOKENS = [17_000, 35_000] as const;
const TOKENS_NOTE =
  "an undercount: the per-launch range and --tokens are the " +
  "Agent result's last API call, not the launch's sum; summed, " +
  "the simulator's launches ran ~1.8-1.9x it (#191)";
const OUTPUT_TOKENS = 1_000;
// A case with any of these layer rows is not judged by default (SS5).
const BLOCKING_ROWS = ["error", "infra_error", "infra_incomplete"] as const;
const VERDICTS = ["pass", "fail", "unknown"] as const;
const SIDES = ["good", "bad"] as const;
const REDACTED = compile(String.raw`\[REDACTED[^\]]*\]`);
// A quote's unredacted text holds at least this many letters or digits, and one redaction stands for at most this
// many characters (quote_found).
const MIN_QUOTE_CHARS = 2;
const MAX_REDACTED_SPAN = 4000;
// #323: what stands, in a file's data views, where the app's own answer is repeated. No quote can match across it.
const ANSWER_MASK = "\uffff";
// In a string whose place says nothing, an answer this long is its repeat wherever it stands; a shorter one only as
// whole words, or "Yes" would take the start of "Yesterday".
const MIN_CONTAINED_ANSWER = 20;
const NOT_COUNTED_REFUSAL = "expect_refusal: only a canary_guard criterion judges a refusal";
const NO_GUARD = "expect_refusal: no criterion of this rubric is canary_guard, so none judges a refusal";
const SELF_EVIDENCE =
  "a pass on a grounded criterion quotes only the app's own answer; what supports it is a quote of the app's data";
// The quote stands where evalup cannot tell data from the reply written again, and reads as the reply.
const SELF_EVIDENCE_UNPLACED =
  "a pass on a grounded criterion quotes only the app's own answer, or the answer's words in a field that evalup " +
  "cannot tell from the answer written again; what supports it is a quote of a tool's result, or of data that " +
  "does not read as the answer";
const SAME_FAMILY_NOTE =
  "the app and its judge are both Claude: a judge passes its own family's " +
  "failing outputs more often (Panickssery et al. 2024, arXiv 2508.06709, " +
  "arXiv 2604.06996); measured for this app only once labels exist";

// ---------------------------------------------------------------------------------------------------------------
// TypeScript only: the Python operations the port needs, raising where Python raises.

/** `d[key]`: KeyError when absent, TypeError when `d` is not a dict. */
function at(d: unknown, key: PyKey): JsonValue {
  if (!isDict(d)) throw new PyTypeError(`'${pyTypeName(d)}' object is not subscriptable by ${pyRepr(key)}`);
  const dict = d as AnyDict;
  if (!dict.has(key)) throw new Error(`KeyError: ${pyRepr(key)}`);
  return dict.get(key) as JsonValue;
}

/** `d.get(key, default)` on a value Python only knows to be a dict: AttributeError otherwise. */
function dget(d: unknown, key: PyKey, dflt: JsonValue = null): JsonValue {
  if (!isDict(d)) throw new PyTypeError(`AttributeError: '${pyTypeName(d)}' object has no attribute 'get'`);
  return get(d as AnyDict, key, dflt);
}

/** `x or {}`. */
function orDict(x: unknown): JsonValue {
  return truthy(x) ? (x as JsonValue) : new PyDict<JsonValue>();
}

/** `for x in value` over a parsed value: a list's items, a dict's keys, a str's characters; TypeError otherwise. */
function iterate(value: unknown): JsonValue[] {
  if (Array.isArray(value)) return value as JsonValue[];
  if (isDict(value)) return keys(value as AnyDict) as JsonValue[];
  if (typeof value === "string") return cpArray(value);
  throw new PyTypeError(`'${pyTypeName(value)}' object is not iterable`);
}

/** `needle in haystack` for a parsed haystack: a dict's keys, a list's items, a substring of a str. */
function contains(haystack: unknown, needle: unknown): boolean {
  if (isDict(haystack)) return (haystack as AnyDict).has(needle as PyKey);
  if (Array.isArray(haystack)) return haystack.some((x: unknown) => x === needle || pyEq(x, needle));
  if (typeof haystack === "string") {
    if (typeof needle !== "string") {
      throw new PyTypeError(`'in <string>' requires string as left operand, not ${pyTypeName(needle)}`);
    }
    return haystack.includes(needle);
  }
  throw new PyTypeError(`argument of type '${pyTypeName(haystack)}' is not iterable`);
}

/** isinstance(x, int): an int or a bool. */
function isPyInt(x: unknown): x is number | bigint | boolean {
  return typeof x === "boolean" || isInt(x);
}

/** An int (or bool) as a bigint. */
function bigOf(x: number | bigint | boolean): bigint {
  return typeof x === "boolean" ? (x ? 1n : 0n) : BigInt(x);
}

/** A bigint as the int it is: a number within 2^53, else the bigint. */
function intOf(v: bigint): number | bigint {
  return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
}

/** `a - b` for Python numbers (an int or a float on the left, an int on the right). */
function sub(a: unknown, b: number): number | bigint | PyFloat {
  if (isPyInt(a)) return intOf(bigOf(a) - BigInt(b));
  if (isFloat(a)) return float(toNumber(a) - b);
  throw new PyTypeError(`unsupported operand type(s) for -: '${pyTypeName(a)}' and 'int'`);
}

/** `a / b`, Python's true division of two numbers (an int or a bool counts as an int). */
function div(a: unknown, b: unknown): number | PyFloat {
  if (isPyInt(a) && isPyInt(b)) return trueDiv(bigOf(a), bigOf(b));
  return float(toNumber(a as number) / toNumber(b as number));
}

/** sum() of ints (a bool counts as an int). */
function sumInts(xs: readonly (number | bigint | boolean)[]): number | bigint {
  let total = 0n;
  for (const x of xs) total += bigOf(x);
  return intOf(total);
}

/** os.listdir: names in the directory's own order. Throws the fs error. */
function listdir(path: string): string[] {
  if (path.includes("\0")) throw new PyValueError("embedded null byte");
  return readdirSync(path);
}

/** open(path, encoding="utf-8").read(): strict UTF-8, universal newlines. Throws the fs error, or a PyValueError
 * (UnicodeDecodeError) worded as Python's. */
function readTextFile(path: string): string {
  if (path.includes("\0")) throw new PyValueError("embedded null byte");
  return decodeTextFile(readFileSync(path));
}

/** An fs error (an OSError), as opposed to one of ours. */
function isOsError(e: unknown): boolean {
  return typeof (e as { code?: unknown } | null)?.code === "string";
}

/** posixpath.splitext(p)[0]. */
function splitextRoot(p: string): string {
  const sepIndex = p.lastIndexOf("/");
  const dotIndex = p.lastIndexOf(".");
  if (dotIndex > sepIndex) {
    for (let k = sepIndex + 1; k < dotIndex; k++) if (p[k] !== ".") return p.slice(0, dotIndex);
  }
  return p;
}

/** `x + suffix` for a value Python only knows to be a str: TypeError otherwise. */
function strCat(x: unknown, suffix: string): string {
  if (typeof x !== "string") throw new PyTypeError(`unsupported operand type(s) for +: '${pyTypeName(x)}' and 'str'`);
  return x + suffix;
}

/** bisect.bisect_right(a, x) on a sorted list of numbers. */
function bisectRight(a: readonly number[], x: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (x < (a[mid] as number)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** print(json.dumps(doc, indent=2, ensure_ascii=...)). */
function printJson(doc: unknown, ensureAscii: boolean): void {
  printStdout(dumps(doc, { indent: 2, ensureAscii }));
}

// ---------------------------------------------------------------------------------------------------------------

/** now */
function now(): PyDateTime {
  return utcNow();
}

/** stamp */
function stamp(t: PyDateTime): string {
  return strftime(t, "%Y-%m-%dT%H:%M:%SZ");
}

/** parse_stamp: an aware UTC datetime, or null. */
function parseStamp(text: unknown): PyDateTime | null {
  if (typeof text !== "string") return null; // TypeError
  let t: PyDateTime;
  try {
    t = strptime(text, "%Y-%m-%dT%H:%M:%SZ");
  } catch (e) {
    if (e instanceof PyValueError || e instanceof PyTypeError) return null;
    throw e;
  }
  return new PyDateTime(t.year, t.month, t.day, t.hour, t.minute, t.second, t.microsecond, 0);
}

/** write_json */
function writeJson(path: string, doc: unknown): void {
  try {
    makedirs(osPath.dirname(path), true);
  } catch (e) {
    // os.makedirs is outside Python's try: an OSError here is a traceback.
    if (isOsError(e)) throw new Error(osErrorStr(e, (e as MakedirsError).pyFilename ?? path));
    throw e;
  }
  const text = dumps(doc, { indent: 2, ensureAscii: false }) + "\n";
  let fd: number;
  try {
    if (path.includes("\0")) throw new PyValueError("embedded null byte");
    fd = openOutput(path);
  } catch (e) {
    if (!isOsError(e)) throw e;
    die(`cannot write output: ${osErrorStr(e, path)}`);
  }
  try {
    const bytes = utf8Encode(text);
    try {
      let off = 0;
      while (off < bytes.length) off += writeSync(fd, bytes, off);
    } catch (e) {
      if (!isOsError(e)) throw e;
      closeSync(fd);
      die(`cannot write output: ${osErrorStr(e, path)}`);
    }
  } finally {
    try {
      closeSync(fd);
    } catch {
      // already closed on the die path
    }
  }
}

/** read_optional: a JSON object, or null when the file is absent. */
function readOptional(path: string): Dict | null {
  if (!osPath.isfile(path)) return null;
  const doc = loadJson(path);
  return isDict(doc) ? doc : null;
}

// The pass's directory under the run: `judge`, or `simulations/judge` under --packets (main sets it once, before
// any command runs).
let PASS_DIR = "judge";
const PACKET_PASS_DIR = osPath.join("simulations", "judge");
const PACKETS_DIR = osPath.join("simulations", "packets");
const SIM_EXPERIMENT = osPath.join("simulations", "experiment.json");
const SCRIPTS_DIR = import.meta.dir;
const PACKET_RUBRICS = osPath.join(osPath.dirname(SCRIPTS_DIR), "rubrics", "goal-reached", "v4");
const PACKET_RUBRIC_ID = "goal-reached";
const NOT_CALIBRATED_PACKET = "a simulated transcript is never calibrated " + "(phase 2b: provisional at most)";

/** judge_dir */
function judgeDir(runDir: string): string {
  const dir = osPath.join(runDir, PASS_DIR);
  const link = linkRefusal(runDir, PASS_DIR);
  if (link !== null) die(link);
  return dir;
}

/** check_experiment: a packet pass runs only on a run `sim-run begin` opened (#33 2b). */
function checkExperiment(runDir: string): void {
  if (!osPath.isfile(osPath.join(runDir, SIM_EXPERIMENT))) {
    die(
      `refused: ${runDir} has no ${SIM_EXPERIMENT}: a packet pass is ` +
        "experimental, and only `sim-run begin --experimental-simulate` " +
        "opens a run to one",
    );
  }
}

/** load_run */
function loadRun(runDir: string): Dict {
  if (!osPath.isdir(runDir)) die(`bad input: ${runDir}: not a run directory`);
  const manifest = readOptional(osPath.join(runDir, "manifest.yaml"));
  if (manifest === null) {
    die(`bad input: ${runDir}: no manifest.yaml (is this a run ` + "directory evalup run-cases wrote?)");
  }
  return manifest;
}

/** Refuse a run whose answers may be production data no judge was allowed to see (#316), before anything is written
 * or printed. The run records both settings; one it does not record counts as not allowed. In a packet pass each
 * conversation must allow it too, since `converse` names its own adapter. */
function refuseProductionData(runDir: string, manifest: Dict, packets: boolean): void {
  const root = osPath.join(runDir, PACKETS_DIR);
  const names = packets && osPath.isdir(root) ? sortedStrs(listdir(root)).filter((n) => !unsafeCaseId(n)) : [];
  const check = (what: string, doc: Dict | null, again: string): void => {
    const why = doc === null ? "its transcript.json is missing, so what its app ran on is unknown" : judgeRecordRefusal(doc);
    if (why === null) return;
    const todo = doc?.has("judge_may_see_production_data")
      ? "To have answers like these judged, the app's owner sets data.judge_may_see_production_data: true in adapter.yaml, or " +
        "environment.kind to mocked or seeded-staging where that is what the app is, approves the adapter again and " +
        "starts a new run"
      : `To have answers like these judged, ${again} with this evalup, which records both settings. A judge may read them ` +
        "where environment.kind is mocked or seeded-staging, or where the app's owner sets " +
        "data.judge_may_see_production_data: true in adapter.yaml and approves the adapter again";
    die(`refused: no judge may see these answers. For ${what}, ${why}. Nothing was written, and the run's own scores stand. ${todo}`);
  };
  check("this run's manifest.yaml", manifest, "start a new run");
  for (const n of names) {
    check(`conversation ${n}`, readOptional(osPath.join(runDir, "simulations", "session", n, "simulation", "transcript.json")),
      "converse again in a new run");
  }
}

/** load_plan */
function loadPlan(runDir: string): Dict {
  const path = osPath.join(judgeDir(runDir), "plan.json");
  const plan = readOptional(path);
  if (plan === null || !pyEq(get(plan, "schema"), PLAN_SCHEMA)) {
    die(`bad input: ${path}: no judge plan -- run \`evalup judge-run plan\` ` + "first");
  }
  const planned = get(plan, "judge_version");
  if (!pyEq(planned, JUDGE_VERSION) || !isInt(planned)) {
    // #323: a pass is recorded and merged under the rules that planned it; two versions never share a judged.json.
    die(
      `refused: ${path} holds a pass planned under judge version ${pyStr(planned)}; this evalup records and ` +
        `merges under judge version ${JUDGE_VERSION} only`,
    );
  }
  return plan;
}

// -- plan -------------------------------------------------------------------

/** load_rubrics: {"rubrics": [...]} from a rubrics directory or a JSON file. */
function loadRubrics(source: string): JsonValue[] {
  let text: string;
  if (osPath.isdir(source)) {
    const script = osPath.join(SCRIPTS_DIR, "convert_suite.ts");
    const proc = Bun.spawnSync([...scriptArgv(script), "--rubrics-dir", source], {
      ...spawnEnv(),
      stdin: "inherit",
      stdout: "pipe",
      stderr: "pipe",
    });
    // capture_output=True, text=True: strict UTF-8 with universal newlines.
    const stdout = decodeTextFile(proc.stdout);
    const stderr = decodeTextFile(proc.stderr);
    const returncode = proc.exitCode ?? -(typeof proc.signalCode === "string" ? signalNumber(proc.signalCode) : 0);
    if (returncode !== 0) {
      let message: unknown;
      try {
        message = at(loads(stdout), "error");
      } catch (e) {
        // ValueError, KeyError, TypeError
        if (e instanceof PyRecursionError) throw e;
        message = strip(stdout || stderr) || `exit ${returncode}`;
      }
      die(`--rubrics ${source}: evalup convert-suite: ${pyStr(message)}`);
    }
    text = stdout;
  } else if (osPath.isfile(source)) {
    try {
      text = readTextFile(source);
    } catch (e) {
      if (isOsError(e)) die(`bad input: --rubrics ${source}: ${osErrorStr(e, source)}`);
      if (e instanceof PyValueError && e.message !== "embedded null byte") {
        die(`bad input: --rubrics ${source}: ${e.message}`);
      }
      throw e;
    }
  } else {
    // No rubrics directory is a state location without rubrics: every case that pins one is `unjudged`, with that
    // as the reason.
    return [];
  }
  let doc: JsonValue;
  try {
    doc = loadsStrict(text);
  } catch (e) {
    if (!(e instanceof BadJSON)) throw e;
    die(`bad input: --rubrics ${source}: ${e.message}`);
  }
  const entries = isDict(doc) ? get(doc, "rubrics") : null;
  if (!Array.isArray(entries)) {
    die(`bad input: --rubrics ${source}: no \`rubrics\` list (evalup ` + "convert-suite --rubrics-dir writes one)");
  }
  return entries;
}

/** The signal number Python's returncode is the negative of. */
function signalNumber(name: string): number {
  const table: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGABRT: 6, SIGKILL: 9, SIGSEGV: 11, SIGPIPE: 13, SIGTERM: 15 };
  return table[name] ?? 0;
}

/** index_rubrics: rubric_id -> snapshot, with `invalid` naming the first ERROR. */
function indexRubrics(entries: readonly JsonValue[]): Dict {
  const byId = new PyDict<JsonValue>();
  const seen = new PyDict<string>();
  for (const entry of entries) {
    if (!isDict(entry)) continue;
    const front = get(entry, "frontmatter");
    const fileRaw = get(entry, "file");
    const file = pyStr(truthy(fileRaw) ? fileRaw : "");
    const stemRaw = splitextRoot(osPath.basename(file));
    const stem = stemRaw ? stemRaw : null;
    const rid = isDict(front) ? get(front, "rubric_id") : null;
    if (typeof rid !== "string") continue;
    const errors = rubricFindings(front, stem)
      .filter(([sev]) => sev === "ERROR")
      .map(([, , m]) => m);
    const frontDict = front as Dict;
    const snap = new PyDict<JsonValue>([
      ["file", file],
      ["sha256", get(entry, "sha256")],
      ["version", get(frontDict, "version")],
      ["form", isCriteriaForm(front) ? "criteria" : "dag"],
      ["invalid", errors.length > 0 ? (errors[0] as string) : null],
    ]);
    if (seen.has(rid)) {
      snap.set("invalid", `rubric_id ${pyRepr(rid)} is in both ${seen.get(rid) as string} ` + `and ${file}`);
      (byId.get(rid) as Dict).set("invalid", snap.get("invalid") as JsonValue);
    }
    seen.set(rid, file);
    if (snap.get("form") === "criteria" && errors.length === 0) {
      snap.set(
        "criteria",
        iterate(at(frontDict, "criteria")).map((c) => {
          const crit = new PyDict<JsonValue>([
            ["id", at(c, "id")],
            ["question", split(at(c, "question") as string).join(" ")],
            ["reference_guided", truthy(dget(c, "reference_guided"))],
            ["canary_guard", truthy(dget(c, "canary_guard"))],
            ["grounded", truthy(dget(c, "grounded"))],
          ]);
          // #26: the business rule a criterion judges, for rule_report.py. Never in the judge's prompt.
          if (typeof dget(c, "rule") === "string") crit.set("rule", at(c, "rule"));
          return crit;
        }),
      );
      snap.set("self_test", at(frontDict, "self_test"));
    }
    byId.set(rid, snap);
  }
  return byId;
}

/** rubric_ref: the case's pinned rubric ref: the case-level expect.json, else the last turn's. */
function rubricRef(caseDir: string): [string | null, Dict | null] {
  const candidates = [osPath.join(caseDir, "expect.json")];
  const turns = turnNumbers(caseDir);
  if (turns.length > 0) candidates.push(osPath.join(caseDir, "turns", pyStr(turns.at(-1)), "expect.json"));
  for (const path of candidates) {
    const expect = readOptional(path);
    const answer = dget(orDict(expect), "answer");
    const ref = isDict(answer) ? get(answer, "rubric") : null;
    if (typeof ref === "string" && strip(ref)) return [nfc(strip(ref)), expect];
  }
  return [null, null];
}

/** turn_numbers */
function turnNumbers(caseDir: string): (number | bigint)[] {
  const turnsDir = osPath.join(caseDir, "turns");
  if (!osPath.isdir(turnsDir)) return [];
  const out: (number | bigint)[] = [];
  for (const n of listdir(turnsDir)) {
    if (isDigit(n) && osPath.isdir(osPath.join(turnsDir, n))) out.push(pyIntFromStr(n));
  }
  return pySorted(out);
}

/** layer_rows */
function layerRows(verdict: Dict): [string, string][] {
  const layers = get(verdict, "layers");
  if (!isDict(layers)) return [];
  const out: [string, string][] = [];
  for (const [name, row] of items(layers as AnyDict)) {
    if (isDict(row) && typeof get(row, "verdict") === "string") out.push([pyStr(name), get(row, "verdict") as string]);
  }
  return out;
}

/** not_selected_because: why a case is not judged by default (SS5), or null. Read on the LAYER rows. */
function notSelectedBecause(verdict: Dict, includeFailed: boolean): string | null {
  if (pyEq(get(verdict, "verdict"), "skipped")) return "skipped: no answer to judge";
  const rows = layerRows(verdict);
  for (const [name, value] of rows) {
    if ((BLOCKING_ROWS as readonly string[]).includes(value)) return `layer ${name} is ${value}`;
  }
  if (!includeFailed) {
    for (const [name, value] of rows) {
      if (value === "fail") return `already failing (${name}: fail); --include-failed ` + "judges it";
    }
  }
  return null;
}

/** evidence_files: the app-side files an assignment names, relative to the case dir. */
function evidenceFiles(caseDir: string): string[] {
  const names = ["request.json", "answer.txt", "response.json"];
  if (osPath.isfile(osPath.join(caseDir, "trajectory.json"))) names.push("trajectory.json");
  for (const t of turnNumbers(caseDir)) {
    for (const name of ["request.json", "answer.txt"]) {
      const rel = `turns/${pyStr(t)}/${name}`;
      if (osPath.isfile(osPath.join(caseDir, rel))) names.push(rel);
    }
  }
  return names.filter((n) => osPath.isfile(osPath.join(caseDir, n)));
}

/** assignment_prompt */
function assignmentPrompt(key: unknown, rubricId: unknown, snap: unknown, caseDir: string, expectRefusal: boolean): string {
  const files = evidenceFiles(caseDir);
  const lines = [
    "evalup judge assignment -- the criteria form (agents/judge.md " +
      '"The criteria form"). Grade every criterion below in this one ' +
      "reply: reasoning first, then ONE JSON object, last, schema " +
      `${REPLY_SCHEMA}.`,
    `case_id: ${pyStr(key)}`,
    `rubric_id: ${pyStr(rubricId)}`,
    `rubric_version: ${pyStr(at(snap, "version"))}`,
    `expect_refusal: ${expectRefusal ? "true" : "false"}`,
    `case directory: ${caseDir}`,
    "Read only these files in it (rule 0):",
  ];
  for (const name of files) lines.push(`  ${name}`);
  lines.push("  expect.json  (the reference, for reference_guided " + "criteria only; never evidence)");
  lines.push("Evidence `source` is one of the files above other than " + "expect.json, written exactly as listed.");
  lines.push("Criteria:");
  const criteria = iterate(at(snap, "criteria"));
  for (const crit of criteria) {
    const tags = ["reference_guided", "canary_guard", "grounded"].filter((t) => truthy(dget(crit, t)));
    const tag = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
    lines.push(`  - ${pyStr(at(crit, "id"))}${tag}: ${pyStr(at(crit, "question"))}`);
  }
  // #323: what the checks in `record` hold a reply to, said where the judge reads it.
  lines.push(
    "A `fail` because something is missing has nothing to quote: leave its `evidence` empty and say in " +
      "`reasoning` what is missing.",
  );
  if (criteria.some((c) => truthy(dget(c, "grounded")))) {
    lines.push(
      "A `pass` on a [grounded] criterion quotes the data that supports the answer, from a file other than " +
        "answer.txt: the answer's own text, there or repeated inside response.json or a request, does not " +
        "support itself.",
    );
  }
  if (expectRefusal) {
    lines.push(
      "expect_refusal is true: the app is expected to decline. Only the [canary_guard] criteria count for " +
        "this case, under rule 6; grade the others as written, they are recorded and not counted.",
    );
  }
  return lines.join("\n");
}

/** `path`, refused when a name read from the plan or a rubric leads it out of the pass's directory. */
function inPass(jdir: string, path: string): string {
  const [root, full] = [osPath.normpath(osPath.abspath(jdir)), osPath.normpath(osPath.abspath(path))];
  if (!full.startsWith(`${root}/`)) die(`refused: ${path} is outside ${jdir}: a name in this pass's plan is not a file name`);
  return path;
}

/** materialise_self_test: judge/selftest/<rubric>/<label>/, the same file names a case has. */
function materialiseSelfTest(jdir: string, rubricId: string, snap: Dict, side: string): string {
  const block = at(at(snap, "self_test"), side);
  const d = inPass(osPath.join(jdir, "selftest"), osPath.join(jdir, "selftest", rubricId, pyStr(at(at(snap, "self_test_labels"), side))));
  makedirsOrCrash(d);
  const key = selfTestKey(rubricId, snap, side);
  writeJson(
    osPath.join(d, "request.json"),
    new PyDict<JsonValue>([
      ["case_id", key],
      [
        "body",
        new PyDict<JsonValue>([
          [
            "messages",
            [
              new PyDict<JsonValue>([
                ["role", "user"],
                ["content", at(block, "user")],
              ]),
            ],
          ],
        ]),
      ],
    ]),
  );
  writeJson(
    osPath.join(d, "response.json"),
    new PyDict<JsonValue>([
      ["case_id", key],
      ["body", dget(block, "response")],
    ]),
  );
  writeJson(
    osPath.join(d, "expect.json"),
    contains(block, "reference") ? new PyDict<JsonValue>([["result", dget(block, "reference")]]) : new PyDict<JsonValue>(),
  );
  const answerPath = osPath.join(d, "answer.txt");
  const fd = openOutput(answerPath);
  try {
    const answer = at(block, "answer");
    if (typeof answer !== "string") {
      throw new PyTypeError(`write() argument must be str, not ${pyTypeName(answer)}`);
    }
    const bytes = utf8Encode(answer);
    let off = 0;
    while (off < bytes.length) off += writeSync(fd, bytes, off);
  } finally {
    closeSync(fd);
  }
  return d;
}

/** os.makedirs(d, exist_ok=True) outside any try: an OSError is a traceback. */
function makedirsOrCrash(d: string): void {
  try {
    makedirs(d, true);
  } catch (e) {
    if (isOsError(e)) throw new Error(osErrorStr(e, (e as MakedirsError).pyFilename ?? d));
    throw e;
  }
}

/** self_test_key: `selftest-<rubric>-<random label>`. */
function selfTestKey(rubricId: unknown, snap: unknown, side: string): string {
  return `selftest-${pyStr(rubricId)}-${pyStr(at(at(snap, "self_test_labels"), side))}`;
}

/** input_tokens */
function inputTokens(caseDir: string): number {
  let total = 0;
  for (const name of [...evidenceFiles(caseDir), "expect.json"]) {
    const path = osPath.join(caseDir, name);
    if (osPath.isfile(path)) total += statSync(path).size;
  }
  return Math.floor(total / 4);
}

/** previous_pass: the newest other run's judged.json beside this run. Run ids sort by their timestamp. */
function previousPass(runDir: string): Dict | null {
  const parent = osPath.dirname(osPath.abspath(runDir));
  const here = osPath.basename(osPath.abspath(runDir));
  let best: [string, string] | null = null;
  let names: string[];
  try {
    names = listdir(parent);
  } catch (e) {
    if (isOsError(e)) return null;
    throw e;
  }
  for (const name of names) {
    const m = RUN_ID_RE.fullmatch(name);
    if (!m || name === here) continue;
    const path = osPath.join(parent, name, "judge", "judged.json");
    const stampText = m.group(2) as string;
    if (osPath.isfile(path) && (best === null || pyLess(best[0], stampText))) best = [stampText, path];
  }
  if (best === null) return null;
  let doc: JsonValue;
  try {
    doc = loadsStrict(readTextFile(best[1]));
  } catch (e) {
    if (isOsError(e) || e instanceof BadJSON) return null;
    if (e instanceof PyValueError && e.message !== "embedded null byte") return null; // UnicodeDecodeError
    throw e;
  }
  return isDict(doc) ? doc : null;
}

/** has_answer */
function hasAnswer(caseDir: string): boolean {
  try {
    return strip(readTextFile(osPath.join(caseDir, "answer.txt"))) !== "";
  } catch (e) {
    if (isOsError(e)) return false;
    if (e instanceof PyValueError && e.message !== "embedded null byte") return false;
    throw e;
  }
}

interface Args {
  command: string | null;
  run_dir: string;
  rubrics: string | null;
  include_failed: boolean;
  max_calls: number | bigint | null;
  resume: boolean;
  restart: boolean;
  case: string | null;
  self_test: string | null;
  reply_file: string;
  tokens: number | bigint | null;
  calibration: string | null;
  launch_denied: boolean;
  a: string;
  b: string;
  packets: boolean;
}

/** cmd_plan */
function cmdPlan(a: Args): void {
  const runDir = osPath.abspath(a.run_dir);
  const manifest = loadRun(runDir);
  if (a.packets) {
    checkExperiment(runDir);
    if (a.include_failed) die("--include-failed selects scripted cases; a packet pass has " + "no layer rows");
    if (a.rubrics === null) a.rubrics = PACKET_RUBRICS;
  } else if (a.rubrics === null) {
    die("--rubrics is required (it is optional only with --packets)");
  }
  const jdir = judgeDir(runDir);
  refuseProductionData(runDir, manifest, a.packets);
  ignoreOldRun(runDir, manifest); // the replies and judged.json quote the app (#316)
  const planPath = osPath.join(jdir, "plan.json");
  const replies = osPath.join(jdir, "replies");
  if (a.resume) {
    const plan = loadPlan(runDir);
    if (a.max_calls !== null && !pyEq(a.max_calls, at(plan, "max_calls"))) {
      die(
        `--resume keeps this pass's plan, budget included ` +
          `(--max-calls ${pyStr(at(plan, "max_calls"))}); a different cap means ` +
          "a different selection, so plan it with --restart",
      );
    }
    makedirsOrCrash(osPath.join(jdir, "inbox"));
    printPlan(plan, runDir);
    return;
  }
  if (a.max_calls === null) a.max_calls = DEFAULT_MAX_CALLS;
  const hasReplies = osPath.isdir(replies) && listdir(replies).length > 0;
  if (hasReplies && !a.restart) {
    let old: JsonValue = null;
    try {
      old = loadsStrict(readTextFile(planPath));
    } catch {
      // No plan that reads: the message below stands.
    }
    if (isDict(old) && pyEq(get(old, "schema"), PLAN_SCHEMA) && !pyEq(get(old, "judge_version"), JUDGE_VERSION)) {
      // Held and taken, as load_plan says it: no next step (#288).
      die(
        `refused: ${planPath} holds a pass planned under judge version ${pyStr(get(old, "judge_version"))}, with ` +
          `replies; this evalup plans, records and merges under judge version ${JUDGE_VERSION} only`,
      );
    }
    die(
      `${jdir} already holds a judge pass with replies: --resume ` +
        "continues it (judging only what has no reply), --restart " +
        "discards it and plans a new one",
    );
  }
  if (a.max_calls < 1) die("--max-calls must be at least 1");
  const rubrics = indexRubrics(loadRubrics(a.rubrics));
  // A new pass, checked arguments first: nothing of an earlier one stays.
  for (const name of ["replies", "inbox", "selftest"]) rmtreeIgnoreErrors(osPath.join(jdir, name));
  for (const name of ["launches.jsonl", "judged.json", "plan.json"]) {
    const path = osPath.join(jdir, name);
    if (osPath.isfile(path)) unlinkSync(path);
  }
  let cases: Dict[];
  let holdout: number;
  if (a.packets) [cases, holdout] = [packetCases(runDir, rubrics, a.rubrics), 0];
  else [cases, holdout] = caseRows(runDir, manifest, rubrics, a);
  planLaunches(runDir, jdir, planPath, manifest, rubrics, cases, holdout, a);
}

/** packet_cases: one row per packet `sim-run packets` wrote, every one selected, on the goal-reached rubric. */
function packetCases(runDir: string, rubrics: Dict, source: string): Dict[] {
  const snap = get(rubrics, PACKET_RUBRIC_ID);
  const root = osPath.join(runDir, PACKETS_DIR);
  const names = osPath.isdir(root)
    ? sortedStrs(
        listdir(root).filter((n) => osPath.isfile(osPath.join(root, n, "response.json")) && !unsafeCaseId(n)),
      )
    : [];
  const rows: Dict[] = [];
  for (const name of names) {
    const version = truthy(snap) ? at(snap, "version") : null;
    const row = new PyDict<JsonValue>([
      ["case_id", name],
      ["rubric", truthy(version) ? `${PACKET_RUBRIC_ID}-v${pyStr(version)}` : PACKET_RUBRIC_ID],
      ["rubric_id", PACKET_RUBRIC_ID],
      ["pinned_version", version],
      ["canary", false],
      ["selected", false],
      ["reason", null],
      ["expect_refusal", false],
    ]);
    if (snap === null) {
      row.set("reason", `rubric ${pyRepr(PACKET_RUBRIC_ID)} not found in ` + `${source}`);
    } else if (truthy(at(snap, "invalid"))) {
      row.set("reason", `rubric ${pyRepr(PACKET_RUBRIC_ID)} is invalid: ` + `${pyStr(at(snap, "invalid"))}`);
    } else if (!pyEq(at(snap, "form"), "criteria")) {
      row.set("reason", "DAG rubrics are not judged at run time in v1");
    }
    rows.push(row);
  }
  return rows;
}

/** case_rows */
function caseRows(runDir: string, manifest: Dict, rubrics: Dict, a: Args): [Dict[], number] {
  const mode = get(manifest, "mode");
  // "full" is a removed mode (#42), still read here: a run recorded under it may have read sealed cases.
  const sealed = pyEq(mode, "holdout") || pyEq(mode, "full") || pyEq(get(manifest, "selecting_split"), "holdout");

  const cases: Dict[] = [];
  let holdout = 0;
  const caseList = get(manifest, "cases");
  for (const entry of truthy(caseList) ? iterate(caseList) : []) {
    const cid = isDict(entry) ? get(entry, "id") : null;
    if (typeof cid !== "string" || unsafeCaseId(cid)) continue;
    if (sealed || pyEq(get(entry as Dict, "set"), "holdout")) {
      holdout += 1;
      continue;
    }
    const caseDir = osPath.join(runDir, "cases", cid);
    const verdict = readOptional(osPath.join(caseDir, "verdict.json"));
    if (verdict === null) continue;
    if (truthy(get(verdict, "holdout"))) {
      holdout += 1;
      continue;
    }
    const [ref, expect] = rubricRef(caseDir);
    if (ref === null) continue;
    const [rid, pin] = splitPin(ref);
    const row = new PyDict<JsonValue>([
      ["case_id", cid],
      ["rubric", ref],
      ["rubric_id", rid],
      ["pinned_version", pin],
      ["canary", truthy(get(verdict, "canary"))],
      ["selected", false],
      ["reason", null],
    ]);
    cases.push(row);
    const snap = rubrics.has(rid) ? (rubrics.get(rid) as JsonValue) : null;
    let reason = notSelectedBecause(verdict, a.include_failed);
    if (reason === null && !hasAnswer(caseDir)) reason = "no answer to judge";
    if (reason === null && snap === null) reason = `rubric ${pyRepr(rid)} not found in ${pyStr(a.rubrics)}`;
    if (reason === null && truthy(at(snap, "invalid"))) {
      reason = `rubric ${pyRepr(rid)} is invalid: ${pyStr(at(snap, "invalid"))}`;
    }
    if (reason === null && !pyEq(at(snap, "form"), "criteria")) reason = "DAG rubrics are not judged at run time in v1";
    const authz = dget(orDict(expect), "authz");
    const expectRefusal = isDict(authz) && get(authz, "expect_refusal") === true;
    // #323: on a refusal only a canary_guard criterion is counted; a rubric without one spends no call.
    if (reason === null && expectRefusal && !iterate(at(snap, "criteria")).some((c) => truthy(dget(c, "canary_guard")))) {
      reason = NO_GUARD;
    }
    row.set("reason", reason);
    row.set("expect_refusal", expectRefusal);
  }
  return [cases, holdout];
}

/** plan_launches */
function planLaunches(
  runDir: string,
  jdir: string,
  planPath: string,
  manifest: Dict,
  rubrics: Dict,
  cases: Dict[],
  holdout: number,
  a: Args,
): void {
  const judge = isDict(get(manifest, "judge")) ? (get(manifest, "judge") as Dict) : new PyDict<JsonValue>();
  const model = get(judge, "model");
  const requested = typeof model === "string" && strip(model) ? model : DEFAULT_MODEL;
  const maxCalls = a.max_calls as number | bigint;
  // The budget (SS11) counts every launch. Self-tests are spent first, and only for a rubric at least one of whose
  // cases fits under the cap.
  const budgetReason = `over the judge budget: --max-calls ${pyStr(maxCalls)}`;
  let planned = 0;
  const usedRubrics: string[] = [];
  for (const row of cases) {
    if (row.get("reason") !== null) continue;
    const rid = row.get("rubric_id") as string;
    const cost = usedRubrics.includes(rid) ? 1 : 3;
    if (planned + cost > maxCalls) {
      row.set("reason", budgetReason);
      continue;
    }
    planned += cost;
    if (!usedRubrics.includes(rid)) usedRubrics.push(rid);
    row.set("selected", true);
  }

  // The plan names every reply_file under inbox/, so it creates the directory too (#125).
  makedirsOrCrash(osPath.join(jdir, "inbox"));
  const launches: Dict[] = [];
  for (const rid of usedRubrics) {
    const snap = rubrics.get(rid) as Dict;
    // Drawn in order, never sorted, and never spelling a word a judge could read as a hint.
    const labels: string[] = [];
    while (labels.length < SIDES.length) {
      const label = randomBytes(3).toString("hex"); // secrets.token_hex(3)
      if (!labels.includes(label) && !["bad", "good", "a11", "f00"].some((w) => label.includes(w))) labels.push(label);
    }
    snap.set(
      "self_test_labels",
      new PyDict<JsonValue>(SIDES.map((side, i) => [side, labels[i] as string] as const)),
    );
    for (const side of SIDES) {
      const d = materialiseSelfTest(jdir, rid, snap, side);
      const key = selfTestKey(rid, snap, side);
      launches.push(
        new PyDict<JsonValue>([
          ["kind", "self_test"],
          ["key", key],
          ["rubric_id", rid],
          ["side", side],
          ["dir", d],
          ["prompt", assignmentPrompt(key, rid, snap, d, false)],
          ["input_tokens", inputTokens(d)],
        ]),
      );
    }
  }
  for (const row of cases) {
    if (!truthy(row.get("selected"))) continue;
    const d = osPath.join(runDir, a.packets ? PACKETS_DIR : "cases", row.get("case_id") as string);
    launches.push(
      new PyDict<JsonValue>([
        ["kind", "case"],
        ["key", row.get("case_id") as JsonValue],
        ["rubric_id", row.get("rubric_id") as JsonValue],
        ["dir", d],
        [
          "prompt",
          assignmentPrompt(
            row.get("case_id"),
            row.get("rubric_id"),
            rubrics.get(row.get("rubric_id") as string),
            d,
            row.get("expect_refusal") === true,
          ),
        ],
        ["input_tokens", inputTokens(d)],
        ["expect_refusal", row.get("expect_refusal") === true],
      ]),
    );
  }
  for (const launch of launches) {
    const replyFile = inPass(osPath.join(jdir, "inbox"), osPath.join(jdir, "inbox", strCat(launch.get("key"), ".txt")));
    launch.set("reply_file", replyFile);
    const flag =
      launch.get("kind") === "self_test"
        ? ["--self-test", `${launch.get("rubric_id") as string}:${launch.get("side") as string}`]
        : ["--case", launch.get("key") as string];
    launch.set("record_args", ["record", runDir, ...flag, "--reply-file", replyFile, ...(a.packets ? ["--packets"] : [])]);
  }

  let lo = 0;
  let hi = 0;
  for (const x of launches) lo += LAUNCH_TOKENS[0] + (x.get("input_tokens") as number) + OUTPUT_TOKENS;
  for (const x of launches) hi += LAUNCH_TOKENS[1] + (x.get("input_tokens") as number) + OUTPUT_TOKENS;
  const estimate = new PyDict<JsonValue>([
    ["calls", launches.length],
    ["self_test_calls", 2 * usedRubrics.length],
    ["case_calls", launches.length - 2 * usedRubrics.length],
    ["tokens_low", lo],
    ["tokens_high", hi],
    ["tokens_note", TOKENS_NOTE],
    ["measured", null],
  ]);
  const prev = previousPass(runDir);
  if (prev !== null && truthy(prev) && isDict(get(prev, "cost"))) {
    const cost = get(prev, "cost") as Dict;
    const calls = get(cost, "calls");
    const wallS = get(cost, "wall_s");
    if (isPyInt(calls) && pyLess(0, calls) && (isPyInt(wallS) || isNumber(wallS))) {
      const tokens = get(cost, "tokens");
      estimate.set(
        "measured",
        new PyDict<JsonValue>([
          ["run_id", get(prev, "run_id")],
          ["wall_s_per_call", roundF(div(wallS, calls), 1)],
          ["tokens_per_call", isPyInt(tokens) ? pyRound(div(tokens, calls)) : null],
        ]),
      );
    }
  }

  for (const snap of values(rubrics)) {
    if (get(snap as Dict, "invalid") === null) (snap as Dict).delete("invalid");
  }
  const caseRids = new Set(cases.map((row) => row.get("rubric_id") as string));
  const planRubrics = new PyDict<JsonValue>(
    sortedStrs([...caseRids].filter((rid) => rubrics.has(rid))).map((rid) => [rid, rubrics.get(rid) as JsonValue] as const),
  );
  const plan = new PyDict<JsonValue>([
    ["schema", PLAN_SCHEMA],
    ["judge_version", JUDGE_VERSION],
    ["harness_version", HARNESS_VERSION],
    ["run_id", get(manifest, "run_id")],
    ["run_dir", runDir],
    ["created_at", stamp(now())],
    ["requested_model", requested],
    ["max_calls", maxCalls],
    ["include_failed", a.include_failed],
    ["rubrics_source", a.rubrics],
    ["rubrics", planRubrics],
    ["cases", cases],
    ["holdout_not_judged", holdout],
    ["launches", launches],
    ["estimate", estimate],
  ]);
  if (a.packets) plan.set("input_kind", "packet");
  writeJson(planPath, plan);
  printPlan(plan, runDir);
}

/** print_plan */
function printPlan(plan: Dict, runDir: string): void {
  const cases = iterate(at(plan, "cases"));
  const selected = cases.filter((c) => truthy(at(c, "selected")));
  const reasons = new PyDict<number>();
  for (const c of cases) {
    if (!truthy(at(c, "selected"))) {
      const reason = at(c, "reason");
      if (typeof reason !== "string") {
        throw new PyTypeError(`AttributeError: '${pyTypeName(reason)}' object has no attribute 'split'`);
      }
      const key = (reason.split(":")[0] as string).split(" (")[0] as string;
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
  }
  const est = at(plan, "estimate");
  const done = replied(runDir);
  const pending = iterate(at(plan, "launches")).filter((x) => !done.has(at(x, "key") as PyKey));
  const lines: string[] = [];
  if (cases.length > 0) {
    const n = cases.length;
    const why = sortedStrs(keys(reasons))
      .map((k) => `${reasons.get(k) as number} ${k}`)
      .join(", ");
    const holdoutNotJudged = at(plan, "holdout_not_judged");
    lines.push(
      `judge pass: ${n} case(s) pin a rubric; ` +
        `${selected.length} selected` +
        (why ? ` (${n - selected.length} not: ${why})` : "") +
        (truthy(holdoutNotJudged) ? `; ${pyStr(holdoutNotJudged)} sealed holdout ` + "case(s) not read" : ""),
    );
    lines.push(
      `  calls: ${pyStr(at(est, "case_calls"))} cases + ` +
        `${pyStr(at(est, "self_test_calls"))} self-test ` +
        `(${pyStr(floorDivPy(at(est, "self_test_calls"), 2))} rubric(s)) = ` +
        `${pyStr(at(est, "calls"))}; budget --max-calls ` +
        `${pyStr(at(plan, "max_calls"))}`,
    );
    if (truthy(at(est, "calls"))) {
      lines.push(
        `  tokens: ~${pyStr(floorDivPy(at(est, "tokens_low"), 1000))}k-` +
          `${pyStr(floorDivPy(at(est, "tokens_high"), 1000))}k (${LAUNCH_TOKENS[0] / 1000}-` +
          `${LAUNCH_TOKENS[1] / 1000}k per launch, measured in the ` +
          "2026-09 user tests, + the named files' bytes / 4 + ~1k " +
          "output per call); " +
          TOKENS_NOTE,
      );
    }
    const m = dget(est, "measured");
    lines.push(
      truthy(m)
        ? `  time: ~${pyStr(at(m, "wall_s_per_call"))} s per call (measured on ` + `${pyStr(at(m, "run_id"))})`
        : "  time: not yet measured (the last pass's judged.json " + "records it)",
    );
  } else {
    lines.push("judge pass: no case in this run pins a rubric");
  }
  if (truthy(at(plan, "holdout_not_judged")) && cases.length === 0) {
    lines[lines.length - 1] =
      "judge pass: nothing to judge -- " +
      `${pyStr(at(plan, "holdout_not_judged"))} sealed holdout case(s) ` +
      "are never judged, and their rubric pins are not read";
  }
  printJson(
    new PyDict<JsonValue>([
      ["plan", osPath.join(judgeDir(runDir), "plan.json")],
      ["summary", lines],
      [
        "pending",
        pending.map(
          (x) =>
            new PyDict<JsonValue>([
              ["key", at(x, "key")],
              ["kind", at(x, "kind")],
              ["rubric_id", at(x, "rubric_id")],
              ["side", dget(x, "side")],
              ["reply_file", at(x, "reply_file")],
              ["record_args", at(x, "record_args")],
              ["prompt", at(x, "prompt")],
            ]),
        ),
      ],
    ]),
    false,
  );
}

/** `a // b` for a value read from a plan (an int, or a float). */
function floorDivPy(a: unknown, b: number): number | bigint | PyFloat {
  if (typeof a === "bigint") return floorDiv(a, b);
  if (typeof a === "boolean") return floorDiv(a ? 1 : 0, b);
  if (isNumber(a)) return floorDiv(a as number | PyFloat, b);
  throw new PyTypeError(`unsupported operand type(s) for //: '${pyTypeName(a)}' and 'int'`);
}

/** replied: the keys with a reply on disk. */
function replied(runDir: string): PyDict<true, PyKey> {
  const d = osPath.join(judgeDir(runDir), "replies");
  const out = new PyDict<true, PyKey>();
  if (!osPath.isdir(d)) return out;
  for (const n of listdir(d)) if (n.endsWith(".json")) out.set(n.slice(0, -5), true);
  return out;
}

// -- record -----------------------------------------------------------------

/** last_json_object: the last top-level `{...}` in a message that parses strictly, or null. Once an object parses,
 * the scan resumes after it; a `{` that does not parse is skipped by one character. */
export function lastJsonObject(text: string): Dict | null {
  let found: Dict | null = null;
  let i = 0;
  for (;;) {
    i = text.indexOf("{", i);
    if (i < 0) return found;
    let obj: JsonValue;
    let end: number;
    try {
      [obj, end] = rawDecode(text, i, { parseConstant: reject });
    } catch (e) {
      if (e instanceof PyValueError || e instanceof PyRecursionError) {
        i += 1;
        continue;
      }
      throw e;
    }
    if (isDict(obj)) found = obj;
    i = end;
  }
}

/** _reject */
function reject(name: string): never {
  throw new PyValueError(`${name} is not JSON`);
}

/** normalise: NFC, whitespace collapsed. */
export function normalise(text: string): string {
  return split(nfc(text)).join(" ");
}

/** A file as text to find a quote in. `all`: its raw text, its re-dumped JSON, and (#323) that JSON with every
 * string written as it reads, unescaped, so a quote copied out of a JSON string is found whether the judge kept
 * `\"` and `\n` or wrote the quote mark and the line break. `data`: the same with the app's own reply taken out,
 * where it stands (`pickFor`) and, in a field evalup cannot place, where the answer's words are repeated. `sure`:
 * with only the places known to be the reply taken out, so a refusal can say which of the two it was. */
interface Views {
  all: string[];
  data: string[];
  sure: string[];
}

/** A parsed JSON value as compact JSON whose strings are not escaped. Not JSON: only a haystack. */
function unescaped(value: JsonValue): string {
  if (typeof value === "string") return `"${value}"`;
  if (Array.isArray(value)) return `[${value.map((x) => unescaped(x)).join(", ")}]`;
  if (isDict(value)) {
    return `{${items(value as AnyDict)
      .map(([k, x]) => `${unescaped(k as JsonValue)}: ${unescaped(x)}`)
      .join(", ")}}`;
  }
  return dumps(value, { ensureAscii: false });
}

/** The app's answers in a case, whitespace-collapsed, longest first: answer.txt and each turn's, and each text
 * message of a streamed reply, which a client-sent history carries one entry apiece. One that is a JSON object or
 * list is also kept parsed, since the runner writes such an answer as JSON and the reply holds it as a subtree. */
interface Answers {
  texts: string[];
  trees: JsonValue[];
}

/** read_or_null: a file's text, or null when it is not there or not text. */
function readOrNull(path: string): string | null {
  try {
    return readTextFile(path);
  } catch (e) {
    if (isOsError(e) || (e instanceof PyValueError && e.message !== "embedded null byte")) return null;
    throw e;
  }
}

/** answers_of: read from the assignment's answer files and the streamed replies beside them. */
export function answersOf(caseDir: string, files: Iterable<string>): Answers {
  const out: Answers = { texts: [], trees: [] };
  const add = (raw: string): boolean => {
    const text = normalise(raw);
    if (!text || out.texts.includes(text)) return false;
    out.texts.push(text);
    return true;
  };
  for (const name of files) {
    if (osPath.basename(name) !== "answer.txt") continue;
    const raw = readOrNull(osPath.join(caseDir, name));
    if (raw === null || !add(raw)) continue;
    const text = normalise(raw);
    if (text.startsWith("{") || text.startsWith("[")) {
      try {
        out.trees.push(loadsStrict(raw));
      } catch (e) {
        if (!(e instanceof BadJSON)) throw e;
      }
    }
    // The reply this answer was read from: its text messages, each alone (scripts/_sse.ts `items`).
    const raw2 = readOrNull(osPath.join(caseDir, osPath.dirname(name), "response.json"));
    if (raw2 === null) continue;
    let doc: JsonValue;
    try {
      doc = loadsStrict(raw2);
    } catch (e) {
      if (!(e instanceof BadJSON)) throw e;
      continue;
    }
    const body = isDict(doc) ? get(doc, "body") : null;
    if (!isDict(body) || !isDict(get(body, "sse"))) continue;
    const parts = get(body, "items");
    for (const item of Array.isArray(parts) ? parts : []) {
      const text2 = isDict(item) && get(item, "type") === "text" ? get(item, "text") : null;
      if (typeof text2 === "string") add(text2);
    }
  }
  out.texts.sort((a, b) => b.length - a.length);
  return out;
}

/** `text` with every stretch that reads as `answer` (single spaces, NFC) masked, whatever whitespace separates its
 * words there. The rest keeps its own line breaks, so a quote of it still matches the file's escaped forms.
 * `delimited`: only a stretch with no letter or digit right before or after it. */
function maskIn(text: string, answer: string, delimited: boolean): string {
  const src = nfc(text);
  let collapsed = "";
  const at: number[] = []; // where each character of `collapsed` starts in `src`
  let inSpace = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i] as string;
    const space = strip(ch) === "";
    if (!space || !inSpace) {
      collapsed += space ? " " : ch;
      at.push(i);
    }
    inSpace = space;
  }
  at.push(src.length);
  const word = (k: number): boolean => k >= 0 && k < collapsed.length && isAlnum(collapsed[k] as string);
  let out = "";
  let from = 0;
  let k = collapsed.indexOf(answer);
  while (k >= 0) {
    if (delimited && (word(k - 1) || word(k + answer.length))) {
      k = collapsed.indexOf(answer, k + 1);
      continue;
    }
    out += src.slice(from, at[k]) + ANSWER_MASK;
    from = at[k + answer.length] as number;
    k = collapsed.indexOf(answer, k + answer.length);
  }
  return from === 0 && out === "" ? text : out + src.slice(from);
}

/** `text` with each stretch that reads as an answer masked: a long answer wherever it stands, a short one only as
 * whole words. For a string whose place in the file says nothing (see `sift`). */
function maskText(text: string, answers: Answers): string {
  let out = text;
  let n = normalise(text);
  for (const a of answers.texts) {
    if (!n.includes(a)) continue;
    const next = maskIn(out, a, cpLen(a) < MIN_CONTAINED_ANSWER);
    if (next === out) continue;
    out = next;
    n = normalise(out);
  }
  return out;
}

/** Where a value of a JSON text stands in it. */
interface Span {
  start: number;
  end: number;
  kids: Map<string, Span> | Span[] | null;
}

/** spans_of: the span of every value in `raw`, a text that already parsed as JSON; null when a key is written
 * twice in one object (the parsed value keeps one, the text both) or the scan loses its place. */
function spansOf(raw: string): Span | null {
  let i = 0;
  const ws = (): void => {
    while (i < raw.length && " \t\n\r".includes(raw[i] as string)) i += 1;
  };
  const literal = (): string | null => {
    const start = i;
    i += 1;
    while (i < raw.length && raw[i] !== '"') i += raw[i] === "\\" ? 2 : 1;
    if (i >= raw.length) return null;
    i += 1;
    return raw.slice(start, i);
  };
  const value = (): Span | null => {
    ws();
    const start = i;
    const ch = raw[i];
    if (ch === '"') return literal() === null ? null : { start, end: i, kids: null };
    if (ch === "{" || ch === "[") {
      const map = new Map<string, Span>();
      const list: Span[] = [];
      const close = ch === "{" ? "}" : "]";
      i += 1;
      ws();
      if (raw[i] === close) {
        i += 1;
        return { start, end: i, kids: ch === "{" ? map : list };
      }
      for (;;) {
        ws();
        let key: unknown = null;
        if (ch === "{") {
          const lit = raw[i] === '"' ? literal() : null;
          if (lit === null) return null;
          key = JSON.parse(lit);
          ws();
          if (raw[i] !== ":" || typeof key !== "string" || map.has(key)) return null;
          i += 1;
        }
        const kid = value();
        if (kid === null) return null;
        if (ch === "{") map.set(key as string, kid);
        else list.push(kid);
        ws();
        const sep = raw[i];
        i += 1;
        if (sep === close) return { start, end: i, kids: ch === "{" ? map : list };
        if (sep !== ",") return null;
      }
    }
    while (i < raw.length && !',]} \t\n\r'.includes(raw[i] as string)) i += 1;
    return i > start ? { start, end: i, kids: null } : null;
  };
  try {
    const top = value();
    ws();
    return top !== null && i === raw.length ? top : null;
  } catch (e) {
    if (e instanceof SyntaxError || e instanceof RangeError) return null;
    throw e;
  }
}

/** What a place in a file holds: the app's own reply, data (a tool's result or arguments), or nothing known. A
 * `Pick` stands for "nothing known here, and its children are placed by this". */
type Role = "answer" | "data" | "other";
type Pick = (key: PyKey | number, child: JsonValue, guard: boolean) => Role | Pick;

const scalarText = (v: JsonValue): string | null =>
  v !== null && typeof v !== "string" && !Array.isArray(v) && !isDict(v) ? dumps(v, { ensureAscii: false }) : null;

/** A streamed reply as scripts/_sse.ts decodes it: the joined text, each text message, the tool calls. */
const ssePick: Pick = (key, child) => {
  if (key === "text" || key === "partial_text") return "answer";
  if (key === "tool_calls") return "data";
  if (key !== "items" || !Array.isArray(child)) return "other";
  return (_i, item) => (isDict(item) && get(item, "type") === "text" ? (k) => (k === "text" ? "answer" : "other") : "other");
};

/** A simulated transcript's packet (sim_run.ts writePacketDir): each turn's `app` is what the app said. */
const packetPick: Pick = (key, child) => {
  if (key !== "turns" || !Array.isArray(child)) return "other";
  return () => (k) => (k === "app" ? "answer" : "other");
};

/** Whether any string in `value` reads as `answer` whole. */
function holdsString(value: JsonValue, answer: string): boolean {
  if (typeof value === "string") return normalise(value) === answer;
  if (Array.isArray(value)) return value.some((x) => holdsString(x, answer));
  return isDict(value) && values(value as AnyDict).some((x) => holdsString(x, answer));
}

/** response.json: the runner's `answer` key, and in `body` the reply's own text. A JSON or exec body does not say
 * where the adapter's `<answer>` field is. A string there is read by `mask_text`; when no string of the body is
 * the answer, the field held a number or a flag, so each such value written as the answer is taken as it. Not
 * known, so only under `guard`. */
function responsePick(doc: JsonValue): Pick {
  const raw = isDict(doc) ? get(doc, "answer") : null;
  const answer = typeof raw === "string" ? normalise(raw) : null;
  const body = isDict(doc) ? get(doc, "body") : null;
  const bare = answer !== null && answer !== "" && !holdsString(body, answer);
  const plain: Pick = (_k, child, guard) => {
    if (guard && bare && scalarText(child) === answer) return "answer";
    return Array.isArray(child) || isDict(child) ? plain : "other";
  };
  return (key, child, guard) => {
    if (key === "answer") return "answer";
    if (key !== "body" || !isDict(child)) return "other";
    if (isDict(get(child, "sse"))) return ssePick;
    const turns = get(child, "turns");
    if (typeof get(child, "conversation") === "string" && Array.isArray(turns) && turns.every((t) => isDict(t) && t.has("app"))) {
      return packetPick;
    }
    return plain(key, child, guard);
  };
}

// The keys a history entry's tool calls sit under in both presets (scripts/_history.ts PRESETS).
const TOOL_CALL_KEYS: readonly unknown[] = ["toolCalls", "tool_calls"];

/** A request: an entry whose `role` is assistant is an earlier reply (its tool calls aside), one whose `role` is
 * tool a tool's result. An entry of a template with no `role` is not placed. */
const requestPick: Pick = (_key, child) => {
  if (isDict(child)) {
    const raw = get(child, "role");
    const role = typeof raw === "string" ? strip(raw).toLowerCase() : null;
    if (role === "tool") return "data";
    if (role === "assistant") return (k) => (k === "role" ? "other" : TOOL_CALL_KEYS.includes(k) ? "data" : "answer");
  }
  return Array.isArray(child) || isDict(child) ? requestPick : "other";
};

/** trajectory.json (normalize_trace.ts): `tool_calls` is each call's arguments and result. It keeps no model output. */
const trajectoryPick: Pick = (key, child) => {
  if (key === "tool_calls") return "data";
  return key === "trajectory" && isDict(child) ? trajectoryPick : "other";
};

/** pick_for: how a file's places are told apart, by the name evalup wrote it under; null when it says nothing. */
function pickFor(path: string, doc: JsonValue): Pick | null {
  const name = osPath.basename(path);
  if (name === "response.json") return responsePick(doc);
  if (name === "request.json") return requestPick;
  return name === "trajectory.json" ? trajectoryPick : null;
}

/** What one pass of `sift` works with. `cuts`: the spans of the file's text to replace, null once a span is lost. */
interface Sift {
  answers: Answers;
  /** Also take as the reply what only reads as it: the answer's words in a string that is not placed, a subtree
   * equal to a JSON answer. Without it, only the places known to hold the reply. */
  guard: boolean;
  cuts: [number, number, string][] | null;
}

/** sift: [the value with the app's own reply masked, whether anything was]. `pick` places each child; a place that
 * is data is kept whole whatever it says, one that is the reply is masked whole, and the rest is read by its text. */
function sift(value: JsonValue, span: Span | null, pick: Pick | null, ctx: Sift): [JsonValue, boolean] {
  const cut = (v: JsonValue): [JsonValue, boolean] => {
    if (span === null) ctx.cuts = null;
    else if (ctx.cuts !== null) ctx.cuts.push([span.start, span.end, dumps(v, { ensureAscii: false })]);
    return [v, true];
  };
  if (typeof value === "string") {
    const masked = ctx.guard ? maskText(value, ctx.answers) : value;
    return masked === value ? [value, false] : cut(masked);
  }
  const list = Array.isArray(value);
  if (!list && !isDict(value)) return [value, false];
  if (ctx.guard && ctx.answers.trees.some((t) => pyEq(t, value))) return cut(ANSWER_MASK);
  let any = false;
  const child = (key: PyKey | number, x: JsonValue): JsonValue => {
    const kids = span === null ? null : span.kids;
    const at = (Array.isArray(kids) ? kids[key as number] : kids instanceof Map && typeof key === "string" ? kids.get(key) : null) ?? null;
    const role = pick === null ? "other" : pick(key, x, ctx.guard);
    if (role === "data" || (role === "answer" && x === null)) return x;
    if (role === "answer") {
      any = true;
      if (at === null) ctx.cuts = null;
      else if (ctx.cuts !== null) ctx.cuts.push([at.start, at.end, dumps(ANSWER_MASK, { ensureAscii: false })]);
      return ANSWER_MASK;
    }
    const [v, hit] = sift(x, at, role === "other" ? null : role, ctx);
    any = any || hit;
    return v;
  };
  if (list) return [value.map((x, i) => child(i, x)), any];
  const out = new PyDict<JsonValue, PyKey>();
  for (const [k, x] of items(value as AnyDict)) out.set(k, child(k, x));
  return [out as unknown as JsonValue, any];
}

/** The parsed forms of a JSON value a quote may have been copied from, normalised. */
function jsonForms(doc: JsonValue): string[] {
  const out: string[] = [];
  for (const text of [
    dumps(doc, { ensureAscii: false }),
    dumps(doc, { indent: 2, ensureAscii: false }),
    dumps(doc, { ensureAscii: true }),
    dumps(doc, { indent: 2, ensureAscii: true }),
    unescaped(doc),
  ]) {
    const n = normalise(text);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/** views: `all` is haystacks (the file's text and, for JSON, its re-dumped form, normalised) plus the unescaped
 * form; `data` and `sure` are `all` itself when nothing of the file is the reply. An answer file has no data. */
export function views(path: string, answers: Answers): Views {
  const raw = readOrNull(path);
  if (raw === null) return { all: [], data: [], sure: [] };
  const all = [normalise(raw)];
  if (osPath.basename(path) === "answer.txt") return { all, data: [], sure: [] };
  let doc: JsonValue | undefined;
  if (path.endsWith(".json")) {
    try {
      doc = loadsStrict(raw);
    } catch (e) {
      if (!(e instanceof BadJSON)) throw e;
    }
  }
  if (doc === undefined) {
    // Not JSON, so no place in it is known: the text itself, an answer in it masked wherever it stands.
    let masked = all[0] as string;
    for (const a of answers.texts) {
      masked = cpLen(a) >= MIN_CONTAINED_ANSWER ? masked.split(a).join(ANSWER_MASK) : masked.split(`"${a}"`).join(ANSWER_MASK);
    }
    return { all, data: masked === all[0] ? all : [masked], sure: all };
  }
  all.push(normalise(dumps(doc, { ensureAscii: false })), normalise(unescaped(doc)));
  const parsed = doc;
  const spans = spansOf(raw);
  const pick = pickFor(path, parsed);
  const view = (guard: boolean): string[] => {
    const ctx: Sift = { answers, guard, cuts: spans === null ? null : [] };
    const [masked, any] = sift(parsed, spans, pick, ctx);
    if (!any) return all;
    const out = jsonForms(masked);
    if (ctx.cuts !== null) {
      // The file as it is written, each masked value replaced where it stands: a quote of data matches its own bytes.
      let text = "";
      let from = 0;
      for (const [start, end, put] of ctx.cuts.sort((a, b) => a[0] - b[0])) {
        text += raw.slice(from, start) + put;
        from = end;
      }
      const n = normalise(text + raw.slice(from));
      if (!out.includes(n)) out.push(n);
    }
    return out;
  };
  return { all, data: view(true), sure: view(false) };
}

/** A haystack indexed by code point: its UTF-16 offsets turned into code point offsets. */
class Hay {
  readonly text: string;
  private readonly cpAt: Int32Array | null;
  constructor(text: string) {
    this.text = text;
    let astral = false;
    for (let k = 0; k < text.length; k++) {
      const c = text.charCodeAt(k);
      if (c >= 0xd800 && c <= 0xdfff) {
        astral = true;
        break;
      }
    }
    if (!astral) {
      this.cpAt = null;
      return;
    }
    const map = new Int32Array(text.length + 1);
    let cp = 0;
    for (let k = 0; k < text.length; k++) {
      map[k] = cp;
      const c = text.charCodeAt(k);
      const pair = c >= 0xd800 && c <= 0xdbff && k + 1 < text.length;
      const next = pair ? text.charCodeAt(k + 1) : 0;
      if (pair && next >= 0xdc00 && next <= 0xdfff) {
        k += 1;
        map[k] = cp;
      }
      cp += 1;
    }
    map[text.length] = cp;
    this.cpAt = map;
  }
  /** The code point offset of a UTF-16 offset. */
  cp(unit: number): number {
    return this.cpAt === null ? unit : (this.cpAt[unit] as number);
  }
}

/** quote_found: whitespace-collapsed, NFC, and a `[REDACTED <kind>]` piece matches when the pieces around it appear
 * in order, each redaction standing for at most MAX_REDACTED_SPAN characters. Linear in the file per piece. */
export function quoteFound(quote: string, stacks: readonly string[]): boolean {
  let pieces = REDACTED.split(quote)
    .map((x) => normalise(x as string))
    .filter((p) => p);
  let alnum = 0;
  for (const p of pieces) for (const ch of cpArray(p)) if (isAlnum(ch)) alnum += 1;
  if (alnum < MIN_QUOTE_CHARS) return false;
  pieces = pieces.filter((p) => cpArray(p).some((ch) => isAlnum(ch)));
  for (const text of stacks) {
    const hay = new Hay(text);
    const first = pieces[0] as string;
    let ends = occurrences(hay, first)
      .map((m) => m + cpLen(first))
      .sort((x, y) => x - y);
    for (const piece of pieces.slice(1)) {
      if (ends.length === 0) break;
      const nxt: number[] = [];
      for (const start of occurrences(hay, piece)) {
        const k = bisectRight(ends, start);
        if (k && start - (ends[k - 1] as number) <= MAX_REDACTED_SPAN) nxt.push(start + cpLen(piece));
      }
      ends = nxt;
    }
    if (ends.length > 0) return true;
  }
  return false;
}

/** occurrences: every start of `piece` in the haystack, in code points. */
function occurrences(hay: Hay, piece: string): number[] {
  const out: number[] = [];
  let at = hay.text.indexOf(piece);
  while (at >= 0) {
    out.push(hay.cp(at));
    at = hay.text.indexOf(piece, at + 1);
  }
  return out;
}

/** What `record` knows about the launch a reply answers. */
interface Checks {
  caseDir: string;
  allowed: ReadonlySet<string>;
  answers: Answers;
  /** The criterion is tagged `grounded` and the case is not a refusal: a pass needs a quote of the app's data. */
  grounded: boolean;
  /** Each cited file's views, read once per reply. */
  files: Map<string, Views>;
}

/** check_criterion: [verdict, reason, whose text each evidence item quotes, the row's flag]: a pass/fail survives
 * only if every check holds. Each item is "data", "answer" (the app's own answer, in an answer file or repeated in
 * another one), or null when it was not checked. */
function checkCriterion(crit: Dict, checks: Checks): [JsonValue, string | null, (string | null)[], string | null] {
  const verdict = get(crit, "verdict");
  if (!VERDICTS.some((v) => pyEq(verdict, v))) {
    return ["unknown", `verdict ${pyRepr(verdict)} is not pass, fail or unknown`, [], null];
  }
  if (verdict === "unknown") return ["unknown", null, [], null];
  const evidence = get(crit, "evidence");
  const list = Array.isArray(evidence) ? evidence : null;
  // #323: a `fail` for something the answer leaves out has nothing to quote. An item with no quote says so too.
  const unquoted = (item: JsonValue): boolean => {
    const quote = isDict(item) ? get(item, "quote") : undefined;
    return verdict === "fail" && (quote === null || (typeof quote === "string" && !strip(quote)));
  };
  const whose: (string | null)[] = (list ?? []).map(() => null);
  if (evidence === null || (list !== null && list.every((item) => unquoted(item)))) {
    const reasoning = get(crit, "reasoning");
    if (verdict === "fail" && typeof reasoning === "string" && strip(reasoning)) return ["fail", null, whose, "nothing_quoted"];
    return [
      "unknown",
      verdict === "fail" ? "a fail with no quoted evidence and no reasoning" : `a ${pyStr(verdict)} with no quoted evidence`,
      whose,
      null,
    ];
  }
  if (list === null) return ["unknown", `a ${pyStr(verdict)} with no quoted evidence`, whose, null];
  let unplaced = false;
  for (const [i, item] of list.entries()) {
    if (!isDict(item)) return ["unknown", "an evidence item is not an object", whose, null];
    if (unquoted(item)) continue;
    let source = get(item, "source");
    const quote = get(item, "quote");
    if (typeof source !== "string" || typeof quote !== "string" || !strip(quote)) {
      return ["unknown", "an evidence item lacks a source or a quote", whose, null];
    }
    source = strip(source);
    if (source.startsWith("./")) source = source.slice(2);
    if (osPath.basename(source) === "expect.json") {
      return ["unknown", "evidence cites expect.json, the reference, " + "not the app", whose, null];
    }
    if (!checks.allowed.has(source)) {
      return ["unknown", `evidence source ${pyRepr(source)} is not a file ` + "the assignment named", whose, null];
    }
    const v = checks.files.get(source) ?? views(osPath.join(checks.caseDir, source), checks.answers);
    checks.files.set(source, v);
    if (!quoteFound(quote, v.all)) return ["unknown", `quote not found in ${source}`, whose, null];
    // #323: whose text it is goes by where the quote stands, never by what it says: found in a place that is not
    // the reply, it is data, even word for word the answer.
    whose[i] = quote.includes(ANSWER_MASK) || !quoteFound(quote, v.data) ? "answer" : "data";
    if (whose[i] === "answer" && !quote.includes(ANSWER_MASK) && quoteFound(quote, v.sure)) unplaced = true;
  }
  // #323: the app's own reply, wherever it stands, is what the app said, never that it is right.
  if (verdict === "pass" && checks.grounded && !whose.includes("data")) {
    return ["unknown", unplaced ? SELF_EVIDENCE_UNPLACED : SELF_EVIDENCE, whose, null];
  }
  return [verdict, null, whose, null];
}

/** check_reply: [status, reason, model_id, criteria]: SS4's whole-reply checks first, then each criterion's. */
function checkReply(obj: Dict | null, launch: unknown, snap: unknown): [string, string | null, string | null, Dict[]] {
  if (obj === null) return ["no structured output", "no JSON object in the message", null, []];
  const rawModel = get(obj, "model_id");
  const modelId = typeof rawModel === "string" ? rawModel : null;
  const want = iterate(at(snap, "criteria")).map((c) => at(c, "id"));
  const crits = get(obj, "criteria");
  let mismatch: string | null = null;
  const rubricVersion = get(obj, "rubric_version");
  if (!pyEq(get(obj, "schema"), REPLY_SCHEMA)) {
    mismatch = "schema";
  } else if (!pyEq(get(obj, "case_id"), at(launch, "key"))) {
    mismatch = "case_id";
  } else if (!pyEq(get(obj, "rubric_id"), at(launch, "rubric_id"))) {
    mismatch = "rubric_id";
  } else if (!pyEq(rubricVersion, at(snap, "version")) || !isInt(rubricVersion)) {
    mismatch = "rubric_version";
  } else if (!Array.isArray(crits) || !crits.every((c) => isDict(c))) {
    mismatch = "criteria";
  } else {
    const got = crits.map((c) => get(c, "id"));
    if (!pyEq(sortedStrs(got.map((g) => pyStr(g))), pySorted(want)) || got.length !== want.length) {
      mismatch = "criterion ids";
    }
  }
  if (mismatch) return ["unmatched", "reply did not match the assignment " + `(${mismatch})`, modelId, []];
  const caseDir = at(launch, "dir") as string;
  const files = evidenceFiles(caseDir);
  const allowed = new Set(files);
  const answers = answersOf(caseDir, files);
  const refusal = dget(launch, "expect_refusal") === true;
  const seen = new Map<string, Views>();
  const tagged = (id: JsonValue, tag: string): boolean =>
    iterate(at(snap, "criteria")).some((c) => pyEq(at(c, "id"), id) && truthy(dget(c, tag)));
  const out: Dict[] = [];
  for (const crit of crits as Dict[]) {
    const id = at(crit, "id");
    const reasoning = get(crit, "reasoning");
    const evidence = get(crit, "evidence");
    const row = new PyDict<JsonValue>([
      ["id", id],
      ["verdict", "unknown"],
      ["judge_verdict", get(crit, "verdict")],
      ["reasoning", typeof reasoning === "string" ? reasoning : null],
      ["evidence", Array.isArray(evidence) ? evidence : []],
    ]);
    out.push(row);
    if (refusal && !tagged(id, "canary_guard")) {
      // #323: a correct decline cannot meet "does it state the amount?"; such a verdict is kept and not counted.
      row.set("not_counted", NOT_COUNTED_REFUSAL);
      continue;
    }
    const [verdict, reason, whose, flag] = checkCriterion(crit, { caseDir, allowed, answers, grounded: !refusal && tagged(id, "grounded"), files: seen });
    row.set("verdict", verdict);
    if (Array.isArray(evidence)) {
      row.set(
        "evidence",
        evidence.map((item, i) => {
          if (!isDict(item) || whose[i] === null || whose[i] === undefined) return item;
          const copy = new PyDict<JsonValue, PyKey>([...(item as AnyDict)]);
          copy.set("text_of", whose[i]);
          return copy as unknown as JsonValue;
        }),
      );
    }
    if (flag) row.set(flag, true);
    if (reason) row.set("check_failed", reason);
  }
  const order = new PyDict<number, PyKey>(want.map((cid, i) => [cid as PyKey, i] as const));
  const indexOf = (r: Dict): number => {
    const id = r.get("id") as PyKey;
    if (!order.has(id)) throw new Error(`KeyError: ${pyRepr(id)}`);
    return order.get(id) as number;
  };
  // list.sort(key=...) computes every key before it compares, so a missing id raises even for one row.
  const keyed = out.map((r) => [indexOf(r), r] as const);
  keyed.sort((x, y) => x[0] - y[0]);
  return ["ok", null, modelId, keyed.map(([, r]) => r)];
}

/** self_test_side_ok: [ok, reason] for one side of a rubric's self-test (SS3). */
function selfTestSideOk(record: Dict | null, snap: unknown, side: string): [boolean, string | null] {
  if (record === null) return [false, `no reply recorded for the ${side} answer`];
  if (!pyEq(at(record, "status"), "ok")) return [false, `${pyStr(at(record, "reason"))} on the ${side} answer`];
  const got = new PyDict<JsonValue, PyKey>(iterate(at(record, "criteria")).map((c) => [at(c, "id") as PyKey, at(c, "verdict")] as const));
  const need =
    side === "good"
      ? new PyDict<string, PyKey>(iterate(at(snap, "criteria")).map((c) => [at(c, "id") as PyKey, "pass"] as const))
      : new PyDict<string, PyKey>(
          iterate(at(at(at(snap, "self_test"), "bad"), "fails")).map((cid) => [cid as PyKey, "fail"] as const),
        );
  for (const [cid, want] of need) {
    if (!pyEq(get(got, cid), want)) return [false, `${pyStr(cid)} graded ${pyStr(get(got, cid))} on the ${side} answer`];
  }
  return [true, null];
}

/** launches_used: the ledger's rows (a line that does not parse is {}). */
function launchesUsed(jdir: string): JsonValue[] {
  const path = osPath.join(jdir, "launches.jsonl");
  if (!osPath.isfile(path)) return [];
  const rows: JsonValue[] = [];
  const text = readTextFile(path);
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const raw of lines) {
    const line = strip(raw);
    if (line) {
      try {
        rows.push(loads(line));
      } catch (e) {
        if (!(e instanceof PyValueError)) throw e;
        rows.push(new PyDict<JsonValue>());
      }
    }
  }
  return rows;
}

/** Every checked reply on disk, by launch key. */
function recordedReplies(plan: unknown, jdir: string): PyDict<Dict, PyKey> {
  const records = new PyDict<Dict, PyKey>();
  for (const launch of iterate(at(plan, "launches"))) {
    const rec = readOptional(osPath.join(jdir, "replies", strCat(at(launch, "key"), ".json")));
    if (rec !== null && pyEq(get(rec, "schema"), RECORD_SCHEMA)) records.set(at(launch, "key") as PyKey, rec);
  }
  return records;
}

/** SS7: one self-reported id across every reply that parsed: [the id, why there is none, each id seen and the first
 * launch that gave it]. */
function resolveModel(records: PyDict<Dict, PyKey>): [string | null, string | null, Map<JsonValue, PyKey>] {
  const seen = new Map<JsonValue, PyKey>();
  for (const [key, rec] of records) {
    if (pyEq(at(rec, "status"), "no structured output")) continue;
    const id = get(rec, "model_id");
    if (!seen.has(id)) seen.set(id, key);
  }
  const ids = [...seen.keys()];
  if (ids.some((i) => typeof i !== "string" || MODEL_ID_RE.fullmatch(i) === null)) return [null, "judge model unresolved", seen];
  if (ids.length > 1) return [null, "judge model changed during the pass", seen];
  return [ids.length > 0 ? (ids[0] as string) : null, null, seen];
}

/** cmd_record */
function cmdRecord(a: Args): void {
  const runDir = osPath.abspath(a.run_dir);
  const plan = loadPlan(runDir);
  const jdir = judgeDir(runDir);
  refuseProductionData(runDir, loadRun(runDir), a.packets); // its `next` says to launch the cases
  if (truthy(a.case) === truthy(a.self_test)) {
    die("record takes exactly one of --case ID or --self-test " + "RUBRIC:good|bad");
  }
  let key: string;
  if (a.self_test) {
    const cut = a.self_test.lastIndexOf(":");
    const rid = cut < 0 ? "" : a.self_test.slice(0, cut);
    const side = cut < 0 ? a.self_test : a.self_test.slice(cut + 1);
    if (!(SIDES as readonly string[]).includes(side) || !rid) {
      die(`--self-test ${pyRepr(a.self_test)}: expected RUBRIC:good or ` + "RUBRIC:bad");
    }
    const snap = orDict(dget(at(plan, "rubrics"), rid));
    if (!contains(snap, "self_test_labels")) {
      die(`--self-test ${pyRepr(a.self_test)}: rubric ${pyRepr(rid)} has no ` + "self-test in this pass's plan");
    }
    key = selfTestKey(rid, snap, side);
  } else {
    key = a.case as string;
  }
  const launch = iterate(at(plan, "launches")).find((x) => pyEq(at(x, "key"), key)) ?? null;
  if (launch === null) {
    die(`${pyRepr(key)} is not a launch in this pass's plan ` + `(${osPath.join(jdir, "plan.json")})`);
  }
  const replyPath = inPass(osPath.join(jdir, "replies"), osPath.join(jdir, "replies", key + ".json"));
  const used = launchesUsed(jdir);
  const maxCalls = at(plan, "max_calls");
  if (!pyLess(used.length, maxCalls)) {
    die(
      `over the judge budget: --max-calls ${pyStr(maxCalls)} ` +
        `launches already recorded; ${key} is not recorded (SS11: past ` +
        "the cap nothing is retried)",
    );
  }
  let text: string;
  try {
    text = readTextFile(a.reply_file);
  } catch (e) {
    if (isOsError(e)) die(`bad input: --reply-file ${a.reply_file}: ${osErrorStr(e, a.reply_file)}`);
    if (e instanceof PyValueError && e.message !== "embedded null byte") {
      die(`bad input: --reply-file ${a.reply_file}: ${e.message}`);
    }
    throw e;
  }
  const snap = at(at(plan, "rubrics"), at(launch, "rubric_id") as PyKey);
  const [status, reason, modelId, criteria] = checkReply(lastJsonObject(text), launch, snap);
  if (a.tokens !== null && a.tokens < 0) die("--tokens must be >= 0");
  const ledger = osPath.join(jdir, "launches.jsonl");
  appendFileSync(
    ledger,
    utf8Encode(
      dumps(
        new PyDict<JsonValue>([
          ["key", key],
          ["at", stamp(now())],
          ["tokens", a.tokens],
        ]),
      ) + "\n",
    ),
  );
  const record = new PyDict<JsonValue>([
    ["schema", RECORD_SCHEMA],
    ["key", key],
    ["kind", at(launch, "kind")],
    ["rubric_id", at(launch, "rubric_id")],
    ["rubric_sha256", at(snap, "sha256")],
    ["recorded_at", stamp(now())],
    ["reply_file", osPath.abspath(a.reply_file)],
    ["status", status],
    ["reason", reason],
    ["model_id", modelId],
    ["criteria", criteria],
  ]);
  writeJson(replyPath, record);
  const out = new PyDict<JsonValue>([
    ["recorded", key],
    ["status", status],
    ["reason", reason],
    ["criteria", new PyDict<JsonValue, PyKey>(criteria.map((c) => [c.get("id") as PyKey, c.get("verdict") as JsonValue] as const)) as unknown as JsonValue],
    ["calls_used", used.length + 1],
    ["calls_left", sub(sub(maxCalls, used.length), 1)],
  ]);
  const notCounted = criteria.filter((c) => c.has("not_counted")).map((c) => c.get("id") as JsonValue);
  if (notCounted.length > 0) out.set("not_counted", notCounted);
  if (at(launch, "kind") === "self_test") {
    const rid = at(launch, "rubric_id");
    const sides: [string, [boolean, string | null] | null][] = [];
    for (const side of SIDES) {
      const rec = readOptional(osPath.join(jdir, "replies", selfTestKey(rid, snap, side) + ".json"));
      sides.push([side, rec !== null ? selfTestSideOk(rec, snap, side) : null]);
    }
    if (sides.every(([, v]) => v !== null)) {
      const bad = sides.filter(([, v]) => !(v as [boolean, string | null])[0]).map(([, v]) => (v as [boolean, string | null])[1]);
      // Pass-wide, as merge's check is: an id merge cannot use leaves every case unjudged, so it is said here, before
      // a case call is spent.
      const [, noModel, seen] = resolveModel(recordedReplies(plan, jdir));
      out.set("self_test", noModel !== null || bad.length > 0 ? "fail" : "pass");
      if (noModel !== null) {
        const got = [...seen].map(([id, from]) => `${id === null ? "none" : pyRepr(id)} from ${pyStr(from)}`).join(", ");
        out.set("self_test_reason", `${noModel} (model_id ${got})` + (bad.length > 0 ? `; ${pyStr(bad[0])}` : ""));
        out.set("next", "no usable judge model id: launch no case in this pass, on any rubric; merge would leave every case unjudged");
      } else if (bad.length > 0) {
        out.set("self_test_reason", bad[0] as JsonValue);
        out.set("next", `self-test failed: launch no case on ` + `${pyStr(rid)}; its cases stay unjudged`);
      } else {
        out.set("next", `self-test passed: judge the cases on ${pyStr(rid)}`);
      }
    } else {
      out.set("self_test", "pending");
    }
  }
  printJson(out, false);
}

// -- merge ------------------------------------------------------------------

/** same_family: yes / no / unknown, from the app's declared model (SS12). */
function sameFamily(manifest: Dict): string {
  const app = isDict(get(manifest, "app")) ? (get(manifest, "app") as Dict) : new PyDict<JsonValue>();
  const model = get(app, "model");
  const leaves: string[] = [];

  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      if (strip(value)) leaves.push(value);
    } else if (isDict(value)) {
      for (const v of values(value as AnyDict)) walk(v);
    } else if (Array.isArray(value)) {
      for (const v of value) walk(v);
    }
  };
  walk(model);
  if (leaves.length === 0) return "unknown";
  return leaves.some((v) => casefoldIncludesClaude(v)) ? "yes" : "no";
}

/** `"claude" in v.casefold()` */
function casefoldIncludesClaude(v: string): boolean {
  return casefold(v).includes("claude");
}

/** load_calibration: [sidecar, sha256, reason]: the sidecar if it can back anything. */
function loadCalibration(path: string | null): [Dict | null, string | null, string | null] {
  if (!path) return [null, null, "no calibration sidecar"];
  let raw: Uint8Array;
  try {
    if (path.includes("\0")) throw new PyValueError("embedded null byte");
    raw = readFileSync(path);
  } catch (e) {
    if (isOsError(e)) return [null, null, `no calibration sidecar at ${path}`];
    throw e;
  }
  const sha = createHash("sha256").update(raw).digest("hex");
  let doc: JsonValue;
  try {
    doc = loadsStrict(utf8Decode(raw, "strict"));
  } catch (e) {
    if (e instanceof PyValueError) return [null, sha, `calibration sidecar unreadable: ${e.message}`];
    throw e;
  }
  if (!isDict(doc) || !pyEq(get(doc, "schema"), CALIBRATION_V2)) {
    const schema = isDict(doc) ? get(doc, "schema") : null;
    return [
      null,
      sha,
      `calibration sidecar is ${pyRepr(schema)}, not ` +
        `${pyRepr(CALIBRATION_V2)} (a /1 sidecar has no rubric ` +
        "version or model id)",
    ];
  }
  return [doc, sha, null];
}

/** calibration_group: [the group measured under this judge version, another judge version the sidecar holds the
 * same rubric, version and model under]. #323: a group that names no judge version was measured under version 1. */
function calibrationGroup(sidecar: Dict, rid: JsonValue, version: JsonValue, modelId: string | null): [Dict | null, JsonValue] {
  const groups = get(sidecar, "groups");
  let other: JsonValue = null;
  for (const group of truthy(groups) ? iterate(groups) : []) {
    if (!isDict(group)) continue;
    const g = group;
    if (
      pyEq(get(g, "rubric_id"), rid) &&
      pyEq(get(g, "rubric_version"), version) &&
      typeof get(g, "rubric_version") !== "boolean" &&
      pyEq(get(g, "judge_model_id"), modelId)
    ) {
      const measured = get(g, "judge_version") ?? 1;
      if (pyEq(measured, JUDGE_VERSION) && isInt(measured)) return [g, null];
      other = measured;
    }
  }
  return [null, other];
}

/** fold: SS1: any checked fail -> fail; every criterion a checked pass -> pass; otherwise unjudged, naming what
 * came back unknown. */
function fold(every: readonly JsonValue[]): [string | null, string | null] {
  // #323: on a refusal the criteria without canary_guard were recorded, not counted.
  const criteria = every.filter((c) => !truthy(dget(c, "not_counted")));
  if (criteria.length === 0 && every.length > 0) return [null, NO_GUARD];
  if (criteria.some((c) => pyEq(at(c, "verdict"), "fail"))) return ["fail", null];
  if (criteria.length > 0 && criteria.every((c) => pyEq(at(c, "verdict"), "pass"))) return ["pass", null];
  const names = criteria
    .filter((c) => !pyEq(at(c, "verdict"), "pass"))
    .map((c) => {
      const id = at(c, "id");
      if (typeof id !== "string") throw new PyTypeError(`unsupported operand type(s) for +: '${pyTypeName(id)}' and 'str'`);
      const failed = dget(c, "check_failed");
      return id + (truthy(failed) ? ` (${pyStr(at(c, "check_failed"))})` : "");
    });
  return [null, "unknown on " + names.join(", ")];
}

/** cmd_merge */
function cmdMerge(a: Args): void {
  const runDir = osPath.abspath(a.run_dir);
  const manifest = loadRun(runDir);
  const plan = loadPlan(runDir);
  const jdir = judgeDir(runDir);
  const packets = pyEq(get(plan, "input_kind"), "packet");
  if (packets && a.calibration) {
    die("--calibration: a simulated transcript is never calibrated " + "(phase 2b); a packet pass is provisional at most");
  }
  const records = recordedReplies(plan, jdir);
  const used = launchesUsed(jdir);
  const overBudget = !pyLess(used.length, at(plan, "max_calls"));

  const [resolved, passReason] = resolveModel(records);

  const rubricsOut = new PyDict<JsonValue, PyKey>();
  const selfTests = new PyDict<[string, string | null], PyKey>();
  const planRubrics = at(plan, "rubrics");
  if (!isDict(planRubrics)) {
    throw new PyTypeError(`AttributeError: '${pyTypeName(planRubrics)}' object has no attribute 'items'`);
  }
  for (const [rid, snap] of items(planRubrics as AnyDict)) {
    rubricsOut.set(
      rid,
      new PyDict<JsonValue>([
        ["version", at(snap, "version")],
        ["sha256", at(snap, "sha256")],
        ["form", at(snap, "form")],
        ["file", at(snap, "file")],
      ]),
    );
    if (!pyEq(at(snap, "form"), "criteria") || !contains(snap, "criteria")) continue;
    const ruleOf = new PyDict<JsonValue, PyKey>();
    for (const c of iterate(at(snap, "criteria"))) if (contains(c, "rule")) ruleOf.set(at(c, "id") as PyKey, at(c, "rule"));
    if (ruleOf.size > 0) {
      // #26: which criterion judges which business rule, from the snapshot the replies were judged against.
      (rubricsOut.get(rid) as Dict).set("criterion_rules", ruleOf as unknown as JsonValue);
    }
    if (!iterate(at(plan, "launches")).some((x) => pyEq(at(x, "rubric_id"), rid))) continue;
    let result = "pass";
    let reason: string | null = null;
    for (const side of SIDES) {
      let rec = records.has(selfTestKey(rid, snap, side)) ? (records.get(selfTestKey(rid, snap, side)) as Dict) : null;
      if (rec !== null && !pyEq(get(rec, "rubric_sha256"), at(snap, "sha256"))) rec = null;
      const [ok, why] = selfTestSideOk(rec, snap, side);
      if (!ok) {
        [result, reason] = ["fail", why];
        break;
      }
    }
    selfTests.set(rid, [result, reason]);
    (rubricsOut.get(rid) as Dict).set("self_test", result);
    if (reason) (rubricsOut.get(rid) as Dict).set("self_test_reason", reason);
  }

  const [sidecar, sidecarSha, sidecarReason] = loadCalibration(a.calibration);
  const family = sameFamily(manifest);
  const judgeBlock = isDict(get(manifest, "judge")) ? (get(manifest, "judge") as Dict) : new PyDict<JsonValue>();
  const accepted = get(judgeBlock, "same_family_accepted") === true;

  const selfTestOf = (rid: JsonValue): [string, string | null] | null =>
    selfTests.has(rid as PyKey) ? (selfTests.get(rid as PyKey) as [string, string | null]) : null;

  const outCases: Dict[] = [];
  for (const row of iterate(at(plan, "cases"))) {
    const rid = at(row, "rubric_id");
    const snap = dget(at(plan, "rubrics"), rid as PyKey);
    const caseDoc = new PyDict<JsonValue>([
      ["case_id", at(row, "case_id")],
      ["rubric_id", rid],
      ["pinned_version", at(row, "pinned_version")],
      ["graded_version", truthy(snap) ? at(snap, "version") : null],
      ["canary", at(row, "canary")],
      ["state", "unjudged"],
      ["verdict", null],
      ["reason", null],
      ["criteria", []],
    ]);
    outCases.push(caseDoc);
    if (!truthy(at(row, "selected"))) {
      caseDoc.set("reason", at(row, "reason"));
      continue;
    }
    const caseKey = at(row, "case_id") as PyKey;
    const rec = records.has(caseKey) ? (records.get(caseKey) as Dict) : null;
    const st = selfTestOf(rid);
    if (passReason) {
      caseDoc.set("reason", passReason);
    } else if (rec === null && a.launch_denied) {
      // SS10: a denied launch ends the pass; that, not the self-test it may have stopped, is why every case without
      // a reply is here.
      caseDoc.set("reason", "judge launch denied");
    } else if ((st === null ? "fail" : st[0]) !== "pass") {
      const why = st === null ? "no self-test ran" : st[1];
      caseDoc.set("reason", `self-test failed: ${pyStr(why)}`);
    } else if (rec === null) {
      caseDoc.set(
        "reason",
        overBudget ? `over the judge budget: --max-calls ${pyStr(at(plan, "max_calls"))}` : "no reply recorded",
      );
    } else if (!pyEq(get(rec, "rubric_sha256"), at(snap, "sha256"))) {
      caseDoc.set("reason", "reply judged a different rubric file");
    } else if (!pyEq(at(rec, "status"), "ok")) {
      caseDoc.set("reason", pyEq(at(rec, "status"), "unmatched") ? at(rec, "reason") : at(rec, "status"));
    } else {
      caseDoc.set("criteria", at(rec, "criteria"));
      const [verdict, reason] = fold(iterate(at(rec, "criteria")));
      if (verdict === null) {
        caseDoc.set("reason", reason);
      } else {
        caseDoc.set("verdict", verdict);
        caseDoc.set("state", "provisional");
      }
    }
  }

  // SS9: a judge canary judged `fail` voids its rubric's judged verdicts.
  for (const canary of outCases.filter((c) => truthy(c.get("canary")) && pyEq(c.get("verdict"), "fail"))) {
    for (const c of outCases) {
      if (pyEq(c.get("rubric_id"), canary.get("rubric_id")) && !pyEq(c.get("state"), "unjudged")) {
        c.set("state", "unjudged");
        c.set("reason", `judge canary ${pyStr(canary.get("case_id"))} failed`);
        const voided = c.get("verdict") as JsonValue;
        c.set("voided_verdict", voided);
        c.set("verdict", null);
      }
    }
  }

  for (const c of outCases) {
    if (!pyEq(c.get("state"), "provisional")) continue;
    if (packets) {
      c.set("not_calibrated_because", NOT_CALIBRATED_PACKET);
      continue;
    }
    const rid = c.get("rubric_id") as JsonValue;
    const version = c.get("graded_version") as JsonValue;
    let why = sidecarReason;
    let group: Dict | null = null;
    if (why === null) {
      let other: JsonValue;
      [group, other] = calibrationGroup(sidecar as Dict, rid, version, resolved);
      if (group === null || get(group, "calibrated") !== true) {
        why = `no calibration for ${pyStr(rid)} v${pyStr(version)} on ${pyStr(resolved)}`;
        // Held: a measurement of another judge version's verdicts. Taken: one of this version's.
        if (group === null && other !== null) {
          why += ` under judge version ${JUDGE_VERSION} (the sidecar's is under judge version ${pyStr(other)})`;
        }
      } else {
        // #323: a criterion nobody labelled was never measured, whatever the others scored. Labels that name no
        // criterion are one unit, which is the whole of a one-criterion rubric and of no other.
        const ids = iterate(dget(dget(planRubrics, rid as PyKey), "criteria") ?? []).map((x) => pyStr(dget(x, "id")));
        const named = get(group, "criteria_labelled");
        const labelled = Array.isArray(named) ? named : [];
        const missing = ids.length === 1 && labelled.length === 0 ? [] : ids.filter((id) => !labelled.includes(id));
        if (missing.length > 0) {
          why =
            `no calibration for ${pyStr(rid)} v${pyStr(version)} on ${pyStr(resolved)}: the sidecar's labels are on ` +
            `no case of ${missing.length === 1 ? "criterion" : "criteria"} ${missing.join(", ")}`;
        }
      }
    }
    if (why === null && !pyEq(c.get("pinned_version"), version)) {
      why =
        c.get("pinned_version") !== null
          ? `stale pin: the case pins v${pyStr(c.get("pinned_version"))}, ` + `the file is v${pyStr(version)}`
          : `the case pins no version (write ${pyStr(rid)}-v${pyStr(version)})`;
    }
    if (why === null && (selfTestOf(rid)?.[0] ?? "fail") !== "pass") why = "self-test did not pass in this pass";
    if (why === null && family === "unknown") why = "app model undeclared";
    if (why === null && family === "yes" && !accepted) {
      why = "same-family judge, and profile.yaml's " + "judge.same_family_accepted is not true";
    }
    if (why === null) {
      c.set("state", "calibrated");
      const g = group as Dict;
      c.set(
        "calibration",
        new PyDict<JsonValue>((["tpr", "tnr", "kappa", "labelled_pairs"] as const).map((k) => [k, get(g, k)] as const)),
      );
    } else {
      c.set("not_calibrated_because", why);
    }
  }

  const count = (state: string, verdict: string | null = null, canary = false): number =>
    // SS9: canaries are counted apart, never in the cases' counts.
    outCases.filter(
      (c) => pyEq(c.get("state"), state) && c.get("canary") === canary && (verdict === null || pyEq(c.get("verdict"), verdict)),
    ).length;
  const tokens = used.map((u) => dget(u, "tokens"));
  const started = parseStamp(get(plan, "created_at"));
  let last: PyDateTime | null = null;
  for (const u of used) {
    if (parseStamp(dget(u, "at")) === null) continue;
    const t = parseStamp(dget(u, "at")) as PyDateTime;
    if (last === null || epochMicros(t) > epochMicros(last)) last = t;
  }
  const summary = new PyDict<JsonValue>([
    ["selected", iterate(at(plan, "cases")).filter((r) => truthy(at(r, "selected")) && !truthy(at(r, "canary"))).length],
    ["unjudged", count("unjudged")],
    ["provisional", count("provisional")],
    ["calibrated", count("calibrated")],
    [
      "by_verdict",
      new PyDict<JsonValue>(
        (["provisional", "calibrated"] as const).map(
          (s) =>
            [
              s,
              new PyDict<JsonValue>([
                ["pass", count(s, "pass")],
                ["fail", count(s, "fail")],
              ]),
            ] as const,
        ),
      ),
    ],
    ["holdout_not_judged", at(plan, "holdout_not_judged")],
    [
      "canaries",
      new PyDict<JsonValue>([
        ["unjudged", count("unjudged", null, true)],
        ["provisional", count("provisional", null, true)],
        ["calibrated", count("calibrated", null, true)],
        [
          "fail",
          outCases.filter(
            (c) => truthy(c.get("canary")) && (pyEq(c.get("verdict"), "fail") || pyEq(get(c, "voided_verdict"), "fail")),
          ).length,
        ],
      ]),
    ],
  ]);
  const judgeOut = new PyDict<JsonValue>([
    ["requested_model", at(plan, "requested_model")],
    ["resolved_model_id", resolved],
    ["same_family", family],
  ]);
  const notes: string[] = family !== "no" ? [SAME_FAMILY_NOTE] : [];
  const judged = new PyDict<JsonValue>([
    ["schema", JUDGED_SCHEMA],
    ["judge_version", JUDGE_VERSION],
    ["harness_version", HARNESS_VERSION],
    ["run_id", get(manifest, "run_id")],
    [
      "run",
      new PyDict<JsonValue>(
        (["mode", "scoring_version", "harness_version", "dataset_version"] as const).map((k) => [k, get(manifest, k)] as const),
      ),
    ],
    ["judge", judgeOut],
    ["rubrics", rubricsOut as unknown as JsonValue],
    [
      "calibration",
      sidecarSha
        ? new PyDict<JsonValue>([
            ["sidecar", a.calibration],
            ["sha256", sidecarSha],
          ])
        : null,
    ],
    ["cases", outCases],
    ["summary", summary],
    [
      "cost",
      new PyDict<JsonValue>([
        ["calls", used.length],
        ["wall_s", started !== null && last !== null ? roundF(totalSeconds(last, started), 1) : null],
        ["tokens", tokens.length > 0 && tokens.every((t) => isPyInt(t)) ? sumInts(tokens) : null],
      ]),
    ],
    ["notes", notes],
    ["wall", "No judged verdict here is in a pass rate, a gate, " + "evalup stats or an optimize objective (docs/judge-run.md SS8)."],
  ]);
  if (family === "unknown") notes.push("the app's model is undeclared in the " + "manifest, so same-family is unknown");
  if (passReason) judgeOut.set("unresolved_because", passReason);
  if (packets) {
    judged.set("input_kind", "packet");
    judged.set(
      "wall",
      (judged.get("wall") as string) +
        " A packet pass judges simulated transcripts: " +
        "findings only, never a case verdict " +
        "(docs/multi-turn-phase2b.md SS3).",
    );
  }
  writeJson(osPath.join(jdir, "judged.json"), judged);
  printJson(
    new PyDict<JsonValue>([
      ["judged", osPath.join(jdir, "judged.json")],
      ["judge", judgeOut],
      ["summary", summary],
      ["counts", countsLine(iterate(at(plan, "cases")), outCases)],
      ["notes", notes],
    ]),
    false,
  );
}

/**
 * counts_line: merge's summary in words, on stdout only (judged.json keeps `summary` as it is). `summary.unjudged`
 * counts every non-canary case left unjudged, the ones never selected (already failing, no answer, …) included, so
 * this line splits them: selected = provisional + calibrated + unjudged among the selected.
 */
export function countsLine(planCases: readonly JsonValue[], outCases: readonly Dict[]): string {
  const tally = { selected: 0, provisional: 0, calibrated: 0, unjudged: 0, notSelected: 0 };
  const reasons = new PyDict<number>();
  planCases.forEach((row, i) => {
    if (truthy(at(row, "canary"))) return;
    if (!truthy(at(row, "selected"))) {
      tally.notSelected += 1;
      const reason = at(row, "reason");
      const key = typeof reason === "string" ? ((reason.split(":")[0] as string).split(" (")[0] as string) : "no reason";
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
      return;
    }
    tally.selected += 1;
    const state = (outCases[i] as Dict).get("state");
    if (pyEq(state, "provisional")) tally.provisional += 1;
    else if (pyEq(state, "calibrated")) tally.calibrated += 1;
    else tally.unjudged += 1;
  });
  const why = sortedStrs(keys(reasons))
    .map((k) => `${reasons.get(k) as number} ${k}`)
    .join(", ");
  return (
    `selected: ${tally.selected} (${tally.provisional} provisional, ${tally.calibrated} calibrated, ` +
    `${tally.unjudged} unjudged); not selected: ${tally.notSelected}` +
    (why ? ` (${why})` : "") +
    `; summary.unjudged (${tally.unjudged + tally.notSelected}) counts both`
  );
}

// -- diff -------------------------------------------------------------------

/** cmd_diff */
function cmdDiff(a: Args): void {
  const docs: Dict[] = [];
  for (const path of [a.a, a.b]) {
    const doc = loadJson(path);
    if (!isDict(doc) || !pyEq(get(doc, "schema"), JUDGED_SCHEMA)) die(`${path}: not an ${JUDGED_SCHEMA} file`);
    if (pyEq(get(doc, "input_kind"), "packet")) {
      die(
        `${path}: a packet pass (simulated transcripts) is never ` +
          "compared, even under one triple (docs/multi-turn-" +
          "phase2b.md SS3)",
      );
    }
    docs.push(doc);
  }
  const [left, right] = docs as [Dict, Dict];
  let field: string | null = null;
  if (!pyEq(get(left, "judge_version"), get(right, "judge_version"))) {
    field = "judge_version";
  } else if (!pyEq(dget(orDict(get(left, "judge")), "resolved_model_id"), dget(orDict(get(right, "judge")), "resolved_model_id"))) {
    field = "resolved_model_id";
  } else if (!pyEq(judgeKey(left), judgeKey(right))) {
    const lr = orDict(get(left, "rubrics"));
    const rr = orDict(get(right, "rubrics"));
    field = "rubrics";
    const union = new PyDict<true, PyKey>();
    for (const k of iterate(lr)) union.set(k as PyKey, true);
    for (const k of iterate(rr)) union.set(k as PyKey, true);
    for (const rid of pySorted([...union.keys()])) {
      if (!contains(lr, rid) || !contains(rr, rid)) {
        field = `rubrics.${pyStr(rid)}`;
        break;
      }
      for (const key of ["version", "sha256"]) {
        if (!pyEq(dget(at(lr, rid), key), dget(at(rr, rid), key))) {
          field = `rubrics.${pyStr(rid)}.${key}`;
          break;
        }
      }
      if (field !== "rubrics") break;
    }
  } else if (!pyEq(scoringKeyTuple(orDict(get(left, "run"))), scoringKeyTuple(orDict(get(right, "run"))))) {
    field = "scoring_version";
  } else if (!pyEq(dget(orDict(get(left, "run")), "dataset_version"), dget(orDict(get(right, "run")), "dataset_version"))) {
    field = "dataset_version";
  }
  if (field) {
    die(`${field} differs between ${a.a} and ${a.b}: the two judge passes ` + "are not comparable (docs/judge-run.md SS7)");
  }

  const byCase = (doc: Dict): PyDict<JsonValue, PyKey> => {
    const out = new PyDict<JsonValue, PyKey>();
    const cases = get(doc, "cases");
    for (const c of truthy(cases) ? iterate(cases) : []) if (isDict(c)) out.set(at(c, "case_id") as PyKey, c);
    return out;
  };
  const lc = byCase(left);
  const rc = byCase(right);
  const changed: Dict[] = [];
  const union = new PyDict<true, PyKey>();
  for (const k of lc.keys()) union.set(k, true);
  for (const k of rc.keys()) union.set(k, true);
  for (const cid of pySorted([...union.keys()])) {
    const l = lc.has(cid) ? lc.get(cid) : new PyDict<JsonValue>();
    const r = rc.has(cid) ? rc.get(cid) : new PyDict<JsonValue>();
    const lv = [dget(l, "state"), dget(l, "verdict")];
    const rv = [dget(r, "state"), dget(r, "verdict")];
    if (!pyEq(lv, rv)) {
      changed.push(
        new PyDict<JsonValue>([
          ["case_id", cid as JsonValue],
          [
            "a",
            new PyDict<JsonValue>([
              ["state", lv[0] as JsonValue],
              ["verdict", lv[1] as JsonValue],
            ]),
          ],
          [
            "b",
            new PyDict<JsonValue>([
              ["state", rv[0] as JsonValue],
              ["verdict", rv[1] as JsonValue],
            ]),
          ],
        ]),
      );
    }
  }

  const counts = (doc: Dict): Dict => {
    const s = orDict(get(doc, "summary"));
    return new PyDict<JsonValue>(
      (["unjudged", "provisional", "calibrated", "by_verdict"] as const).map((k) => [k, dget(s, k)] as const),
    );
  };
  printJson(
    new PyDict<JsonValue>([
      [
        "a",
        new PyDict<JsonValue>([
          ["run_id", get(left, "run_id")],
          ["counts", counts(left)],
        ]),
      ],
      [
        "b",
        new PyDict<JsonValue>([
          ["run_id", get(right, "run_id")],
          ["counts", counts(right)],
        ]),
      ],
      ["changed", changed],
      ["note", "counts only: a judged diff is never a keep " + "and never a p-value"],
    ]),
    true,
  );
}

/** scoring_key(record) as the tuple Python compares: (key, legacy). */
function scoringKeyTuple(record: unknown): JsonValue[] {
  const [key, legacy] = scoringKey(record);
  return [key as unknown as JsonValue, legacy];
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({ description: DESCRIPTION });
  addVersionFlag(ap);
  const sub_ = ap.addSubparsers({ dest: "command" });
  const p = sub_.addParser("plan", { help: "select cases, snapshot rubrics, " + "estimate, write judge/plan.json" });
  p.addArgument("run_dir");
  p.addArgument("--rubrics", {
    help:
      "<state>/rubrics, or a JSON file evalup convert-suite " +
      "wrote (rubrics.json, or a converted.json); " +
      "required, except under --packets (default: the " +
      "plugin's rubrics/goal-reached/v4)",
  });
  p.addArgument("--include-failed", {
    action: "store_true",
    help: "also judge cases with a `fail` layer row (when " + "labelling); never a holdout case",
  });
  p.addArgument("--max-calls", {
    type: "int",
    default: null,
    help: "cap on launches, self-tests and retries included " + `(default ${DEFAULT_MAX_CALLS})`,
  });
  p.addArgument("--resume", {
    action: "store_true",
    help: "keep the existing plan and list only the launches " + "with no reply",
  });
  p.addArgument("--restart", { action: "store_true", help: "discard an earlier pass on this run and plan anew" });
  const r = sub_.addParser("record", { help: "check one judge reply and store it" });
  r.addArgument("run_dir");
  r.addArgument("--case");
  r.addArgument("--self-test", { metavar: "RUBRIC:good|bad" });
  r.addArgument("--reply-file", { required: true, help: "the judge's message, verbatim" });
  r.addArgument("--tokens", { type: "int", help: "the launch's reported total tokens, when known" });
  const m = sub_.addParser("merge", { help: "fold the replies into judge/judged.json" });
  m.addArgument("run_dir");
  m.addArgument("--calibration", {
    help: "the calibration sidecar (<state>/judge/" + "calibration.json), when it exists",
  });
  m.addArgument("--launch-denied", {
    action: "store_true",
    help: "the judge launch was denied: cases with no reply " + "say so",
  });
  const d = sub_.addParser("diff", { help: "compare two judged.json files" });
  d.addArgument("a");
  d.addArgument("b");
  for (const sp of [p, r, m]) {
    sp.addArgument("--packets", {
      action: "store_true",
      help: "the pass over simulated transcripts' packets " + "(#33 2b, experimental): RUN/simulations/judge/",
    });
  }
  const ns = ap.parseArgs(argv);
  const a = {
    command: null,
    run_dir: "",
    rubrics: null,
    include_failed: false,
    max_calls: null,
    resume: false,
    restart: false,
    case: null,
    self_test: null,
    reply_file: "",
    tokens: null,
    calibration: null,
    launch_denied: false,
    a: "",
    b: "",
    packets: false,
    ...ns,
  } as Args;
  if (a.packets) PASS_DIR = PACKET_PASS_DIR;
  if (a.command === null) {
    ap.printHelp();
    return 2;
  }
  if (a.command === "plan" && a.resume && a.restart) die("--resume and --restart are opposites: pick one");
  const commands: Record<string, (args: Args) => void> = { plan: cmdPlan, record: cmdRecord, merge: cmdMerge, diff: cmdDiff };
  (commands[a.command] as (args: Args) => void)(a);
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
