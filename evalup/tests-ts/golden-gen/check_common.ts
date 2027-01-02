// The check of gen_common.py's records (`git show cd11fdae:evalup/tests-ts/golden-gen/gen_common.py`) against
// scripts/_common.ts, _rubric.ts and _history.ts. Each record names a
// Python function and its arguments in the tagged encoding (see gen_common.py); the adapter below calls the
// TypeScript twin the way a ported caller would, re-wraps the arrays that stand for a Python tuple (only where the
// port documents it), and the result is encoded the same way and compared as text.
//
// die() exits the process, so while the records run, fs.writeSync and process.exit are replaced (bun:test's
// spyOn): what goes to fd 1 is captured, and exit throws ExitSignal. node:crypto's randomUUID is replaced by the
// same counter gen_common.py puts in place of uuid.uuid4.
import { spyOn } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import * as common from "../../scripts/_common.ts";
import * as history from "../../scripts/_history.ts";
import { PyDict, type PyKey, PyTuple, tuple } from "../../scripts/_pyjson.ts";
import { PyFloat, floatRepr, intStr, pyFloatFromStr, pyIntFromStr } from "../../scripts/_pynum.ts";
import { Pattern } from "../../scripts/_pyre.ts";
import { pyRepr } from "../../scripts/_pystr.ts";
import * as rubric from "../../scripts/_rubric.ts";

export type Tagged = [string, ...unknown[]];

export function decode(t: unknown): unknown {
  const [tag, x] = t as [string, unknown];
  switch (tag) {
    case "n":
      return null;
    case "b":
    case "s":
      return x;
    case "i":
      return pyIntFromStr(x as string);
    case "f":
      return pyFloatFromStr(x as string);
    case "l":
      return (x as unknown[]).map(decode);
    case "t":
      return new PyTuple((x as unknown[]).map(decode));
    case "d":
      return new PyDict<unknown, PyKey>((x as [unknown, unknown][]).map(([k, v]) => [decode(k) as PyKey, decode(v)]));
    default:
      throw new Error(`unknown tag ${tag}`);
  }
}

export function encode(v: unknown): unknown {
  if (v === null || v === undefined) return ["n"];
  if (typeof v === "boolean") return ["b", v];
  if (typeof v === "bigint") return ["i", v.toString()];
  if (typeof v === "number") return Number.isInteger(v) ? ["i", intStr(v)] : ["f", floatRepr(v)];
  if (v instanceof PyFloat) return ["f", floatRepr(v.value)];
  if (typeof v === "string") return ["s", v];
  if (Array.isArray(v)) return ["l", v.map(encode)];
  if (v instanceof PyTuple) return ["t", v.items.map(encode)];
  if (v instanceof PyDict || v instanceof Map) {
    return ["d", [...(v as Map<unknown, unknown>).entries()].map(([k, x]) => [encode(k), encode(x)])];
  }
  throw new Error(`cannot encode ${String(v)}`);
}

export class ExitSignal extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

let stdout = "";
let uuidCounter = 0;
const decoder = new TextDecoder();

/** Run `body` with fd 1, process.exit and randomUUID replaced; restore them afterwards. */
export function withCapture<R>(body: () => R): R {
  const real = fs.writeSync;
  const w = spyOn(fs, "writeSync").mockImplementation(((fd: number, data: string | Uint8Array, off?: number) => {
    if (fd !== 1) return (real as (...a: unknown[]) => number)(fd, data, off);
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data.subarray(off ?? 0);
    stdout += decoder.decode(bytes);
    return bytes.length;
  }) as never);
  const e = spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
    throw new ExitSignal(Number(code ?? 0));
  });
  const u = spyOn(crypto, "randomUUID").mockImplementation((() => {
    uuidCounter += 1;
    return `00000000-0000-4000-8000-${String(uuidCounter).padStart(12, "0")}`;
  }) as never);
  try {
    return body();
  } finally {
    w.mockRestore();
    e.mockRestore();
    u.mockRestore();
  }
}

/** What happened, in gen_common.py's `outcome` shape. */
function outcome(f: () => unknown): Record<string, unknown> {
  stdout = "";
  uuidCounter = 0;
  try {
    const value = f();
    const rec: Record<string, unknown> = { v: encode(value) };
    if (stdout) rec["stdout"] = stdout;
    return rec;
  } catch (e) {
    if (e instanceof ExitSignal) return { exit: e.code, stdout };
    if (e instanceof Error) return { exc: e.name, msg: e.message };
    return { exc: "non-Error", msg: String(e) };
  }
}

type Args = unknown[];
type Kw = Record<string, unknown>;
type Adapter = (args: Args, kw: Kw) => unknown;

const has = (kw: Kw, k: string): boolean => Object.prototype.hasOwnProperty.call(kw, k);
const pick = (args: Args, kw: Kw, i: number, k: string, dflt: unknown): unknown =>
  args.length > i ? args[i] : has(kw, k) ? kw[k] : dflt;
/** An options object with only the keys given. */
function opts(kw: Kw, names: Record<string, string>): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const [py, ts] of Object.entries(names)) if (has(kw, py)) o[ts] = kw[py];
  return o;
}
const asTuple = (xs: readonly unknown[]): PyTuple => new PyTuple(xs);
type D = PyDict<unknown, PyKey>;
type JD = PyDict;

const COMMON: Record<string, Adapter> = {
  secret_forms: (a) => common.secretForms(a[0] as string),
  malformed_version: (a) => common.malformedVersion(a[0]),
  scoring_key: (a) => asTuple(common.scoringKey(a[0])),
  scoring_comparison: (a) => asTuple(common.scoringComparison(a[0], a[1])),
  judge_key: (a) => common.judgeKey(a[0] as D),
  require_range: (a, kw) =>
    common.requireRange(a[0] as string, a[1], {
      lo: pick(a, kw, 2, "lo", null),
      hi: pick(a, kw, 3, "hi", null),
      exclusive: pick(a, kw, 4, "exclusive", false) as boolean,
      note: pick(a, kw, 5, "note", "") as string,
    }),
  require_list: (a, kw) =>
    common.requireList(a[0] as string, a[1], opts(kw, { item: "item", plural: "plural", of_strings: "ofStrings" })),
  optional_list: (a, kw) =>
    common.optionalList(a[0] as string, a[1], opts(kw, { item: "item", plural: "plural", of_strings: "ofStrings" })),
  require_mapping: (a) => common.requireMapping(a[0] as string, a[1]),
  optional_mapping: (a) => common.optionalMapping(a[0] as string, a[1]),
  nfc: (a) => common.nfc(a[0]),
  stringify: (a) => common.stringify(a[0]),
  found_in: (a) => common.foundIn(a[0] as string, a[1] as string[]),
  infra_rate: (a) => common.infraRate(...(a as [number, number, number, number?])),
  resume_gap_s: (a) => common.resumeGapS(a[0]),
  resume_command: (a, kw) =>
    common.resumeCommand(
      a[0] as string,
      pick(a, kw, 1, "plan", null) as string | null,
      pick(a, kw, 2, "baseline", null) as string | null,
      pick(a, kw, 3, "not_before", null) as string | null,
    ),
  overlay_expect: (a) => asTuple(common.overlayExpect(a[0], a[1])),
  conversation_turns: (a) => common.conversationTurns(a[0] as JD)?.map((t) => asTuple(t)) ?? null,
  replay_sha256: (a) => common.replaySha256(a[0] as JD),
  replay_sha256_before_hashed: (a) => common.replaySha256BeforeHashed(a[0] as JD),
  unsafe_case_id: (a) => common.unsafeCaseId(a[0] as string),
  loads_strict: (a) => common.loadsStrict(a[0] as string),
  die: (a) => common.die(a[0]),
  bad_run: (a) => common.badRun(a[0]),
};

const RUBRIC: Record<string, Adapter> = {
  split_pin: (a) => asTuple(rubric.splitPin(a[0] as string)),
  is_criteria_form: (a) => rubric.isCriteriaForm(a[0]),
  criterion_rules: (a) => rubric.criterionRules(a[0]),
  rubric_findings: (a) => rubric.rubricFindings(a[0], (a[1] ?? null) as string | null).map((f) => asTuple(f)),
};

const HISTORY: Record<string, Adapter> = {
  marker_problems: (a) => history.markerProblems(a[0], a[1]),
  check_config: (a) => asTuple(history.checkConfig(a[0], a[1], a[2], a[3])),
  manifest_view: (a) => history.manifestView(a[0] as D),
  render: (a) => history.render(a[0], a[1] as D),
  user_entry: (a) => history.userEntry(a[0] as D, a[1] as string),
  history_value: (a) => history.historyValue(a[0] as D, a[1] as unknown[], a[2]),
  reply_entries: (a) => {
    const jc = a[5] === undefined || a[5] === null ? null : ((a[5] as PyTuple).items as history.JsonCalls);
    return asTuple(history.replyEntries(a[0] as D, a[1], a[2], a[3], a[4], jc));
  },
  repeated_ids: (a) => history.repeatedIds(a[0] as D, a[1] as unknown[]),
};

const MODULES: Record<string, { mod: Record<string, unknown>; fns: Record<string, Adapter> }> = {
  common: { mod: common, fns: COMMON },
  rubric: { mod: rubric, fns: RUBRIC },
  history: { mod: history, fns: HISTORY },
};

/** The TypeScript export a Python name maps to: UPPER_SNAKE and ClassNames as they are, else camelCase. */
export function tsName(py: string): string {
  if (/^[A-Z]/.test(py)) return py;
  return py.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
}

/** Python tuples held as TypeScript arrays (`as const` constants). */
const TUPLE_CONSTANTS = new Set([
  "ORDER_MODES",
  "CALL_SCOPES",
  "ATTACK_CATEGORIES",
  "QUERYABLE_TRACE_SOURCES",
  "REPLAY_HASHED",
  "CRITERION_KEYS",
  "SELF_TEST_KEYS",
  "KEYS",
  "TEMPLATE_KEYS",
  "TOOL_KEYS",
  "TOOLS_MODES",
  "ENTRY_MARKERS",
]);

const show = (x: unknown): string => {
  const s = JSON.stringify(x);
  return s.length > 600 ? s.slice(0, 600) + "…" : s;
};

// The golden was recorded from 0.3.0's Python, whose messages named the scripts `x.py`; they now name the
// command a user types (`evalup x-y`, docs/python-differences.md item 22). Only _common's two such messages differ.
const RENAMED_IN_MESSAGES = /\b(normalize_trace|make_plan)\.py\b/g;
// Python's unnamed-call message also sent the reader to the adapter's mapping_shim, which nothing ran (#299).
const SHIM_IN_MESSAGE = / or the adapter's mapping_shim/g;

function compare(label: string, want: unknown, got: unknown): string[] {
  const a = JSON.stringify(want).replace(RENAMED_IN_MESSAGES, (_m, n: string) => `evalup ${n.replace("_", "-")}`)
    .replace(SHIM_IN_MESSAGE, "");
  const b = JSON.stringify(got);
  return a === b ? [] : [`${label}\n    python: ${show(want)}\n    ts:     ${show(got)}`];
}

/** Check one record of a call or a constant. */
export function checkRecord(rec: Record<string, unknown>): string[] {
  const t = rec["t"];
  if (t === "public") {
    const { mod } = MODULES[rec["mod"] as string] as { mod: Record<string, unknown> };
    const missing = (rec["names"] as string[]).filter((n) => !(tsName(n) in mod));
    return missing.length ? [`${String(rec["mod"])}: no export for ${missing.join(", ")}`] : [];
  }
  if (t === "const") {
    const { mod } = MODULES[rec["mod"] as string] as { mod: Record<string, unknown> };
    const name = rec["name"] as string;
    let value = mod[tsName(name)];
    if (value instanceof Pattern) value = value.pattern;
    if (TUPLE_CONSTANTS.has(name)) value = asTuple(value as unknown[]);
    // The plugin's version moves with each release (0.3.0 when the golden was recorded); the golden holds its type.
    if (name === "HARNESS_VERSION") return typeof value === "string" ? [] : [`const ${name}: not a string`];
    // Python scored at 1; 0.5.0 moved the port to 2 (an exec app's exit-0 error is infra), 0.6.0 to 3 (#299, #302, #304), and
    // the release after it to 4 (#296, #334, #310, #309).
    if (name === "SCORING_VERSION") return value === 4 ? [] : [`const ${name}: not 4`];
    // Python judged at 1; #323 moved the judge's rules to 2 and added a criterion's `grounded` key.
    if (name === "JUDGE_VERSION") return value === 2 ? [] : [`const ${name}: not 2`];
    if (name === "CRITERION_KEYS") {
      const keys = (mod[tsName(name)] as readonly string[]).filter((k) => k !== "grounded");
      return compare(`const ${name}`, rec["value"], encode(asTuple(keys)));
    }
    // Python's hint named the regression + holdout pair; a release check is now the regression run alone (#301).
    if (name === "FULL_MODE_REMOVED") {
      const hint = String(value);
      return hint.startsWith("mode 'full' was removed") && !hint.includes("holdout") ? [] : [`const ${name}: ${hint}`];
    }
    return compare(`const ${name}`, rec["value"], encode(value));
  }
  if (t === "call") {
    const { fns } = MODULES[rec["mod"] as string] as { fns: Record<string, Adapter> };
    const fn = rec["fn"] as string;
    const adapter = fns[fn];
    if (adapter === undefined) return [`no adapter for ${fn}`];
    const args = (rec["args"] as unknown[]).map(decode);
    const kw: Kw = {};
    for (const [k, v] of Object.entries(rec["kw"] as Record<string, unknown>)) kw[k] = decode(v);
    const got = outcome(() => adapter(args, kw));
    // Python missed a needle that a full stop ends, so a leaked record id passed (#296).
    if (fn === "found_in" && show(rec["args"]) === '[["s","INV-1"],["l",[["s","see INV-1."]]]]') {
      return JSON.stringify(got) === '{"v":["b",true]}' ? [] : [`${fn}: "see INV-1." must hold INV-1`];
    }
    return compare(`${fn}(${show(rec["args"])}, ${show(rec["kw"])})`, rec["out"], got);
  }
  return [`unknown record ${String(t)}`];
}

// --- file records -----------------------------------------------------------------------------------------------

function populate(dir: string, files: Record<string, string>): void {
  for (const [name, b64] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(name)), { recursive: true });
    writeFileSync(join(dir, name), Buffer.from(b64, "base64"));
  }
}

const FILE_FNS: Record<string, (path: unknown, kw: Kw) => unknown> = {
  load_text: (p) => common.loadText(p as string),
  load_json: (p, kw) => common.loadJson(p as string, null, has(kw, "strict") ? (kw["strict"] as boolean) : true),
  load_object: (p) => common.loadObject(p as string),
  read_run_json: (p, kw) =>
    kw["on_error"] === "die" ? common.readRunJson(p as string, common.die) : common.readRunJson(p as string),
  read_optional_run_json: (p) => common.readOptionalRunJson(p as string),
  load_trajectory: (p) => common.loadTrajectory(p as string),
  load_jsonl: (p, kw) =>
    common.loadJsonl(
      p as string,
      has(kw, "unique_key") ? (kw["unique_key"] as string) : null,
      has(kw, "required_keys") ? (kw["required_keys"] as string[]) : [],
    ),
  quotable_summary: (p) => common.quotableSummary(common.readRunJson(p as string), (s) => `status ${pyRepr(s)}`),
  write_output: (p, kw) => common.writeOutput(p as string | null, kw["text"] as string),
};

/** Check every "file" record; each runs with the working directory in a fresh copy of the "files" record. */
export function checkFileRecords(records: Record<string, unknown>[]): string[] {
  const filesRec = records.find((r) => r["t"] === "files");
  if (filesRec === undefined) return ["no files record"];
  const files = filesRec["files"] as Record<string, string>;
  const root = mkdtempSync(join(tmpdir(), "evalup-common-"));
  const shared = join(root, "shared");
  populate(shared, files);
  const cwd = process.cwd();
  const bad: string[] = [];
  let n = 0;
  try {
    for (const rec of records) {
      if (rec["t"] !== "file") continue;
      const fn = rec["fn"] as string;
      // A write gets a fresh directory; a read cannot change the shared one.
      let dir = shared;
      if (fn === "write_output") {
        dir = join(root, `w${n++}`);
        populate(dir, files);
      }
      process.chdir(dir);
      const kw: Kw = {};
      for (const [k, v] of Object.entries(rec["kw"] as Record<string, unknown>)) kw[k] = decode(v);
      const path = decode(rec["path"]);
      const adapter = FILE_FNS[fn];
      if (adapter === undefined) {
        bad.push(`no adapter for ${fn}`);
        continue;
      }
      const got = outcome(() => adapter(path, kw));
      bad.push(...compare(`${fn}(${show(rec["path"])}, ${show(rec["kw"])})`, rec["out"], got));
      const after: Record<string, string> = {};
      for (const name of ["out.txt", "sub/out.txt"]) {
        try {
          after[name] = readFileSync(join(dir, name)).toString("base64");
        } catch {
          // absent
        }
      }
      bad.push(...compare(`${fn}(${show(rec["path"])}) files after`, rec["after"], after));
    }
  } finally {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
  return bad;
}

export { tuple };
