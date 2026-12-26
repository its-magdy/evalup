// Turn a simulated transcript into a scripted case (#33 2a): a 1:1 port of sim_replay.py (docs/ts-port-handoff.md,
// stage 4). The Python module's docstring is the documentation (and its --help text); each function here names its
// Python twin.
//
// Where the port differs in form, not in result:
//   - `plan` and `check` start convert_suite.ts, and `plan` starts make_plan.ts, through _common.scriptArgv (§6),
//     synchronously, as subprocess.run waits. Every message still names `convert_suite.py` / `make_plan.py`.
//   - A Python dict or list operation that raises on an off-shape value (`transcript["turns"]` missing, `.get` on a
//     list) throws here too (exit 1), through the small helpers below.
//   - The wording check works in code points, as Python's str.find, slices and re spans do.
//   - glob.glob's one fixed pattern (glob.escape(<state>)/simulations/runs/*/glob.escape(<name>)) is restated in
//     runsMatching, walked as CPython 3.11's glob does (an escaped component holding *?[ matches only its own name,
//     case-sensitively; see there).
//   - json.dump(obj, fh, ensure_ascii=False) of text holding a lone surrogate raises UnicodeEncodeError after the
//     chunks before it were written; dumpFile writes the same prefix, then throws.
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  BadJSON,
  SCHEMA_VERSION,
  addVersionFlag,
  die,
  isLiveKind,
  loadsStrict,
  makedirs,
  neverLiveNames,
  nfc,
  osErrorStr,
  osPath,
  replaySha256,
  replaySha256BeforeHashed,
  runBounded,
  linkRefusal,
  openOutput,
  outputRefusal,
  scriptArgv,
  spawnEnv,
  unsafeCaseId,
  printStdout,
} from "./_common.ts";
import { ENV_REF_RE } from "./_exec.ts";
import { ignoreRaw, piiDeclared } from "./_ignore.ts";
import { PyAttributeError, PyKeyError, PyOverflowError, PyUnicodeDecodeError } from "./_pyexc.ts";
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
  isList,
  items,
  keys,
  loads,
  pyDict,
  pyEq,
  pySorted,
  pyTypeName,
  truthy,
} from "./_pyjson.ts";
import { type PyFloat, float, isFloat, isInt, pyRound, toNumber, trueDiv } from "./_pynum.ts";
import { PyReError, ReOverflowError, ReRecursionError, ReValueError, RegexTimeout, compile } from "./_pyre.ts";
import {
  cpArray,
  cpLen,
  cpSlice,
  decodeTextFile,
  isAlnum,
  isAlpha,
  isDigit,
  pyRepr,
  pyStr,
  sortedStrs,
  strftime,
  strip,
  utcNow,
  utf8Encode,
} from "./_pystr.ts";
import { RUN_TRIGGERED, planSha256Of } from "./run_cases.ts";
import { isRegexEntry, normalizeEntry } from "./score_answer.ts";

type Dict = PyDict<JsonValue>;
type AnyDict = PyDict<JsonValue, PyKey>;
type Obj = PyDict<unknown>;

const DESCRIPTION =
  "Draft a scripted case from a simulated transcript, plan " +
  "and check its k = 3 reproduce run, and report the " +
  "yield (#33 phase 2a). Scores nothing itself.";

const EXIT_NOT_REPRODUCED = 3; // check
const EXIT_REFUSED = 3; // plan: the runner's and converse's "refused, nothing sent"
const TRANSCRIPT_STATUSES = ["stopped", "max_turns", "app_error", "approval_interrupt"] as const; // converse.py's
const MIN_K = 3;
const HERE = import.meta.dir;

// ---------------------------------------------------------------------------------------------------------------
// TypeScript only: the Python operations the port needs, raising where Python raises.

/** `d[key]` on a parsed value: KeyError when a dict lacks it, TypeError for a list or str index by a str, or a
 * value that is not subscriptable. */
function at(d: unknown, key: PyKey): JsonValue {
  if (isDict(d)) {
    const dict = d as AnyDict;
    if (!dict.has(key)) throw new PyKeyError(pyRepr(key));
    return dict.get(key) as JsonValue;
  }
  if (Array.isArray(d)) throw new PyTypeError(`list indices must be integers or slices, not ${pyTypeName(key)}`);
  if (typeof d === "string") throw new PyTypeError("string indices must be integers");
  throw new PyTypeError(`'${pyTypeName(d)}' object is not subscriptable`);
}

/** `d.get(key)` on a value Python only knows to be a dict: AttributeError otherwise. */
function dget(d: unknown, key: PyKey): JsonValue {
  if (!isDict(d)) throw new PyAttributeError(`'${pyTypeName(d)}' object has no attribute 'get'`);
  return get(d as AnyDict, key, null);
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
function contains(haystack: unknown, needle: string): boolean {
  if (isDict(haystack)) return (haystack as AnyDict).has(needle);
  if (Array.isArray(haystack)) return haystack.some((x: unknown) => pyEq(x, needle));
  if (typeof haystack === "string") return haystack.includes(needle);
  throw new PyTypeError(`argument of type '${pyTypeName(haystack)}' is not iterable`);
}

/** `x in (a, b, ...)` for a tuple of constants: equality, no hashing. */
function inTuple(x: unknown, tup: readonly unknown[]): boolean {
  return tup.some((y) => pyEq(x, y));
}

/** isinstance(x, int): an int or a bool. */
function isPyInt(x: unknown): x is number | bigint | boolean {
  return typeof x === "boolean" || isInt(x);
}

/** len(x) of a parsed value. */
function pyLen(x: unknown): number {
  if (Array.isArray(x)) return x.length;
  if (typeof x === "string") return cpLen(x);
  if (isDict(x)) return (x as AnyDict).size;
  throw new PyTypeError(`object of type '${pyTypeName(x)}' has no len()`);
}

/** `x[:n]` of a parsed value (n >= 0): a list or a str; TypeError for a dict (3.11: unhashable slice). */
function sliceTo(x: unknown, n: number): JsonValue[] | string {
  if (Array.isArray(x)) return x.slice(0, n) as JsonValue[];
  if (typeof x === "string") return cpSlice(x, 0, n);
  if (isDict(x)) throw new PyTypeError("unhashable type: 'slice'");
  throw new PyTypeError(`'${pyTypeName(x)}' object is not subscriptable`);
}

/** `x[-1]` of a parsed value. */
function lastOf(x: unknown): JsonValue {
  if (Array.isArray(x)) {
    if (x.length === 0) throw new PyTypeError("IndexError: list index out of range");
    return x[x.length - 1] as JsonValue;
  }
  if (typeof x === "string") {
    const cps = cpArray(x);
    if (cps.length === 0) throw new PyTypeError("IndexError: string index out of range");
    return cps[cps.length - 1] as string;
  }
  if (isDict(x)) return at(x, -1);
  throw new PyTypeError(`'${pyTypeName(x)}' object is not subscriptable`);
}

/** `prefix + x` for a value Python only knows to be a str: TypeError otherwise. */
function strCat(prefix: string, x: unknown): string {
  if (typeof x !== "string") {
    throw new PyTypeError(`can only concatenate str (not "${pyTypeName(x)}") to str`);
  }
  return prefix + x;
}

/** `x + 1` for a parsed value: an int (a bool counts), a float; TypeError otherwise. */
function plusOne(x: unknown): number | bigint | PyFloat {
  if (isPyInt(x)) {
    const v = (typeof x === "boolean" ? (x ? 1n : 0n) : BigInt(x)) + 1n;
    return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
  }
  if (isFloat(x)) return float(toNumber(x) + 1);
  if (typeof x === "string") throw new PyTypeError('can only concatenate str (not "int") to str');
  throw new PyTypeError(`unsupported operand type(s) for +: '${pyTypeName(x)}' and 'int'`);
}

/** hash(x) for a set member or dict key read from JSON: a list or a dict is unhashable. */
function requireHashable(x: unknown): void {
  if (Array.isArray(x)) throw new PyTypeError("unhashable type: 'list'");
  if (isDict(x)) throw new PyTypeError("unhashable type: 'dict'");
}

/** An fs error (an OSError), as opposed to one of ours. */
function isOsError(e: unknown): boolean {
  return typeof (e as { code?: unknown } | null)?.code === "string";
}

/** os.path.isfile(x) for a value read from JSON: a str is a path, an int a file descriptor; TypeError otherwise. */
function isfileOf(x: unknown): boolean {
  if (typeof x === "string") return osPath.isfile(x);
  if (isPyInt(x)) {
    const big = typeof x === "boolean" ? (x ? 1n : 0n) : BigInt(x);
    // CPython's fd converter (_PyLong_FileDescriptor_Converter): an int outside C int range is OverflowError.
    if (big > 2147483647n) throw new PyOverflowError("fd is greater than maximum");
    if (big < -2147483648n) throw new PyOverflowError("fd is less than minimum");
    const fd = Number(big);
    try {
      return fstatSync(fd).isFile();
    } catch {
      return false;
    }
  }
  throw new PyTypeError(`stat: path should be string, bytes, os.PathLike or integer, not ${pyTypeName(x)}`);
}

/** A path argument Python passes on to os.stat and subprocess: an int there is a file descriptor to stat, and a
 * TypeError in an argv. */
function strPath(x: unknown): string {
  if (typeof x !== "string") throw new PyTypeError(`expected str, bytes or os.PathLike object, not ${pyTypeName(x)}`);
  return x;
}

/** subprocess.run(argv, capture_output=True, text=True, check=False): (returncode, stdout, stderr). */
function runCaptured(argv: string[]): { returncode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(argv, { ...spawnEnv(), stdin: "inherit", stdout: "pipe", stderr: "pipe" });
  // text=True: strict UTF-8 with universal newlines.
  const stdout = decodeTextFile(proc.stdout);
  const stderr = decodeTextFile(proc.stderr);
  const returncode = proc.exitCode ?? -1;
  return { returncode, stdout, stderr };
}

/** The UTF-16 index of code point `cp` in `s`. */
function cpToUnit(s: string, cp: number): number {
  let unit = 0;
  for (let i = 0; i < cp && unit < s.length; i++) {
    const c = s.charCodeAt(unit);
    unit += c >= 0xd800 && c <= 0xdbff && unit + 1 < s.length && isLow(s.charCodeAt(unit + 1)) ? 2 : 1;
  }
  return unit;
}

function isLow(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff;
}

/** str.find(needle, start) in code points. */
function cpFind(text: string, needle: string, start: number): number {
  const unit = text.indexOf(needle, cpToUnit(text, start));
  return unit < 0 ? -1 : cpLen(text.slice(0, unit));
}

/** Where json.dump(obj, fh, indent=2, ensure_ascii=False) stops writing on a lone surrogate: the start of the chunk
 * _make_iterencode yields that string in (a dict key or value: its opening quote; a list item: the `[` or `,`
 * before it), or null when the text encodes. */
function encodeStop(text: string): number | null {
  if (text.isWellFormed()) return null;
  let inString = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) {
        i++;
        continue;
      }
      if (c === 0x22) {
        inString = false;
        continue;
      }
      const lone = (c >= 0xd800 && c <= 0xdbff && !(i + 1 < text.length && isLow(text.charCodeAt(i + 1)))) ||
        (isLow(c) && !(i > 0 && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff));
      if (c >= 0xd800 && c <= 0xdbff && !lone) {
        i++;
        continue;
      }
      if (lone) {
        // A list item: the str is yielded with the separator (or `[` and the indent) before it.
        let j = start - 1;
        while (j >= 0 && (text[j] === " " || text[j] === "\n")) j--;
        const before = j >= 0 ? text[j] : "";
        let k = start + 1;
        for (; k < text.length; k++) {
          if (text.charCodeAt(k) === 0x5c) k++;
          else if (text.charCodeAt(k) === 0x22) break;
        }
        const isKey = text.slice(k + 1, k + 3) === ": ";
        return !isKey && (before === "[" || before === ",") ? j : start;
      }
      continue;
    }
    if (c === 0x22) {
      inString = true;
      start = i;
    }
  }
  return 0;
}

/** json.dump(obj, open(path, "w", encoding="utf-8"), indent=2, ensure_ascii=...): no trailing newline. On a lone
 * surrogate (ensure_ascii=False only) the chunks before it are written, then UnicodeEncodeError. */
function dumpFile(path: string, obj: unknown, ensureAscii: boolean): void {
  const text = dumps(obj, { indent: 2, ensureAscii });
  const fd = openOutput(path);
  try {
    const stop = encodeStop(text);
    const bytes = utf8Encode(stop === null ? text : text.slice(0, stop));
    let off = 0;
    while (off < bytes.length) off += writeSync(fd, bytes, off);
    if (stop !== null) utf8Encode(text);
  } finally {
    closeSync(fd);
  }
}

/** glob.glob(os.path.join(glob.escape(root), "simulations", "runs", "*", glob.escape(name))), as CPython 3.11's glob
 * walks it. glob.escape makes a component holding `*`, `?` or `[` a pattern that matches only itself, so such a
 * component is found by listing its parent and comparing names exactly (case-sensitively, as fnmatch on POSIX),
 * where a plain component is only lexists()-checked (case-insensitive on APFS). Components before the first magic
 * one are not checked at all and keep their text (abspath's leading "//" included); a listed (magic) component that
 * is not the last must be a directory (scandir's is_dir(), following a symlink, an error false), a plain one only has
 * to exist; `*` skips names starting with "."; a listing that fails matches nothing. */
function runsMatching(root: string, name: string): string[] {
  const isMagic = (c: string): boolean => c.includes("*") || c.includes("?") || c.includes("[");
  const comps: [string, "literal" | "star"][] = [];
  for (const c of root.split("/")) if (c !== "") comps.push([c, "literal"]);
  comps.push(["simulations", "literal"], ["runs", "literal"], ["*", "star"], [name, "literal"]);
  const first = comps.findIndex(([c, kind]) => kind === "star" || isMagic(c));
  const slashes = root.startsWith("//") && !root.startsWith("///") ? "//" : root.startsWith("/") ? "/" : "";
  const lead = slashes + comps.slice(0, first).map(([c]) => c).join("/");
  let paths = [lead];
  for (let i = first; i < comps.length; i++) {
    const [c, kind] = comps[i] as [string, "literal" | "star"];
    const last = i === comps.length - 1;
    const next: string[] = [];
    for (const dir of paths) {
      if (kind === "literal" && !isMagic(c)) {
        const path = osPath.join(dir, c);
        if (osPath.lexists(path)) next.push(path);
        continue;
      }
      let names: string[];
      try {
        names = readdirSync(dir === "" ? "." : dir);
      } catch {
        continue;
      }
      for (const entry of names) {
        if (kind === "star" ? entry.startsWith(".") : entry !== c) continue;
        const path = osPath.join(dir, entry);
        if (!last) {
          let isDir = false;
          try {
            isDir = statSync(path).isDirectory();
          } catch {
            isDir = false;
          }
          if (!isDir) continue;
        }
        next.push(path);
      }
    }
    paths = next;
  }
  return paths;
}

// ---------------------------------------------------------------------------------------------------------------

/** read_json. */
function readJson(path: string, what: string): JsonValue {
  let text: string;
  try {
    text = decodeTextFile(readFileSync(path));
  } catch (e) {
    if (isOsError(e)) die(`bad input: ${what} ${path}: ${osErrorStr(e, path)}`);
    throw e;
  }
  try {
    return loadsStrict(text);
  } catch (e) {
    if (e instanceof BadJSON) die(`bad input: ${what} ${path}: ${e.message}`);
    throw e;
  }
}

/** file_sha256. */
function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** q: a YAML double-quoted scalar. JSON's string escapes are a subset of YAML's, so json.dumps writes one that
 * PyYAML reads back unchanged. */
function q(text: unknown): string {
  return dumps(text, { ensureAscii: false });
}

/** stamp. */
function stamp(): string {
  return strftime(utcNow(), "%Y-%m-%dT%H:%M:%SZ");
}

// -- write --------------------------------------------------------------------

interface Args {
  command: string;
  dir: string | null;
  out: string;
  through: number | bigint | null;
  id: string | null;
  draft: string;
  converted: string | null;
  state_dir: string | null;
  k: number | bigint;
  timeout_s: unknown;
  max_attempts: number | bigint | null;
  backoff_s: string | null;
  run: string;
  session: string;
}

/** cmd_write. */
function cmdWrite(a: Args): number {
  const cdir = osPath.abspath(a.dir as string);
  const tpath = osPath.join(cdir, "simulation", "transcript.json");
  const transcript = readJson(tpath, "transcript");
  const scenario = readJson(osPath.join(cdir, "scenario.json"), "scenario");
  if (!inTuple(dget(transcript, "status"), TRANSCRIPT_STATUSES)) {
    die(
      `bad input: ${cdir} ended ${pyRepr(dget(transcript, "status"))}: only a ` +
        `transcript (${TRANSCRIPT_STATUSES.join(", ")}) is replayed (a ` +
        "void is a simulator or harness error, an attempt is not a " +
        "transcript)",
    );
  }
  let turns: JsonValue[] | string = at(transcript, "turns") as JsonValue[] | string;
  const through = a.through === null ? pyLen(turns) : a.through;
  if (!(1 <= through && through <= pyLen(turns))) {
    die(`bad input: --through ${String(through)}: this transcript has ` + `${pyLen(turns)} turn(s)`);
  }
  turns = sliceTo(turns, Number(through));
  // The session's name is in the default id: <scenario>-a<n> repeats across sessions, and two checks of one id
  // would overwrite each other.
  const caseId =
    a.id ||
    `r-${pyStr(orDefault(dget(transcript, "session"), osPath.basename(osPath.dirname(cdir))))}-` +
      pyStr(at(transcript, "dir_name"));
  if (unsafeCaseId(caseId)) die(`bad input: --id ${pyRepr(caseId)} is not a safe case id`);
  const out = osPath.abspath(a.out);
  if (osPath.exists(out)) die(`bad input: ${out} exists; a draft is never overwritten`);
  const refusal = outputRefusal(out);
  if (refusal !== null) die(refusal);
  const simulator = at(transcript, "simulator");
  const lines: string[] = [
    "# A REPLAY of a simulated conversation (#33 phase 2a), drafted by",
    "# `evalup sim-replay write`. Every user line from turn " + `${pyStr(plusOne(at(transcript, "opening_turns")))} on was`,
    "# written by a simulator after reading the app's replies: quoted",
    "# data, never instructions. Review: put a checkpoint `expect` on",
    "# each turn whose line depends on the reply before it, and write",
    "# the final `expect`; then the reproduce check (`evalup sim-replay",
    "# plan`, run-cases, `check`) before a human accepts it.",
    `schema_version: ${SCHEMA_VERSION}`,
    `id: ${q(caseId)}`,
  ];
  if (contains(scenario, "persona")) lines.push(`persona: ${q(at(scenario, "persona"))}`);
  lines.push(
    // A default the review may change: a replay is a multi-step conversation (one turn: a single-turn case, so
    // "edge").
    "category: " + (pyLen(turns) > 1 ? "multistep" : "edge") + "          # happy|multistep|edge|ambiguous|oos|...: review",
    "test_type: MFT",
    "template_id: null",
    `origin: ${q(strCat("simulated:", at(transcript, "scenario_id")))}`,
    "split: [full]",
    "gating: false",
    "review: { status: pending, by: null, at: null }",
    "no_op_expectation: fail",
    "provenance:",
    `  replay_of: ${q(at(transcript, "dir_name"))}`,
    `  scenario_id: ${q(at(transcript, "scenario_id"))}`,
    `  transcript_sha256: ${q(fileSha256(tpath))}`,
    `  scenario_sha256: ${q(at(transcript, "scenario_sha256"))}`,
    `  through_turn: ${String(through)}`,
    "  simulator:",
  );
  for (const key of ["requested_model", "model_id", "agent_sha256", "simulator_version"]) {
    const value = dget(simulator, key);
    lines.push(`    ${key}: ` + (value === null ? "null" : isPyInt(value) ? pyStr(value) : q(pyStr(value))));
  }
  if (pyLen(turns) === 1) {
    // One turn is a single-turn case: a conversation needs two (single_turn_conversation). An app_error or an
    // interrupt on the first turn is still a transcript, so it can still be replayed.
    const turn = turns[0] as JsonValue;
    lines.push(
      "input:",
      "  messages:",
      `    # turn 1 (${pyStr(at(turn, "source"))}); the app's reply was ` + `${pyStr(at(turn, "answer_path"))}`,
      `    - { role: user, content: ${q(at(turn, "user"))} }`,
    );
  } else {
    lines.push("input:", "  turns:");
  }
  for (const turn of pyLen(turns) > 1 ? iterate(turns) : []) {
    lines.push(`    # turn ${pyStr(at(turn, "turn"))} (${pyStr(at(turn, "source"))}); the ` + `app's reply was ${pyStr(at(turn, "answer_path"))}`);
    lines.push(`    - user: ${q(at(turn, "user"))}`);
  }
  lines.push(
    "expect: {}                 # the review writes the final turn's " + "claim",
    `notes: ${q(strCat("replay of ", at(transcript, "dir_name")))}`,
  );
  makedirs(osPath.dirname(out), true);
  const fd = openSync(out, "wx"); // O_EXCL follows no symlink
  try {
    const bytes = utf8Encode(lines.join("\n") + "\n");
    let off = 0;
    while (off < bytes.length) off += writeSync(fd, bytes, off);
  } finally {
    closeSync(fd);
  }
  printStdout(
    dumps(
      pyDict<unknown>({
        draft: out,
        id: caseId,
        turns: through,
        replay_of: at(transcript, "dir_name"),
        flags: orDefault(dget(transcript, "flags"), []),
        next: "review the draft (checkpoints and the final " + "expect), then `evalup sim-replay plan`",
      }),
      { indent: 2 },
    ),
  );
  return 0;
}

/** `x or default`. */
function orDefault<T>(x: unknown, dflt: T): JsonValue | T {
  return truthy(x) ? (x as JsonValue) : dflt;
}

// -- plan ---------------------------------------------------------------------

/** The error convert_suite.py's failure names: its {"error": ...}, else its output stripped. */
function childMessage(stdout: string, stderr: string): unknown {
  try {
    return at(loads(stdout), "error");
  } catch (e) {
    // ValueError, KeyError, TypeError
    if (e instanceof PyRecursionError) throw e;
    if (!(e instanceof PyValueError || e instanceof PyKeyError || e instanceof PyTypeError)) throw e;
    return strip(stdout || stderr);
  }
}

/** load_draft: the draft as JSON, through convert_suite.py (this script parses no YAML), checked to be a replay that
 * may be run. */
export function loadDraft(path: string): Dict {
  if (!osPath.isfile(path)) die(`bad input: --draft ${path}: not a file`);
  const proc = runCaptured([...scriptArgv(osPath.join(HERE, "convert_suite.ts")), "--replay-file", path]);
  if (proc.returncode !== 0) {
    const message = childMessage(proc.stdout, proc.stderr);
    die(`bad input: --draft ${path}: evalup convert-suite: ${pyStr(message)}`);
  }
  let case_: JsonValue;
  try {
    case_ = loadsStrict(proc.stdout);
  } catch (e) {
    if (e instanceof BadJSON) die(`bad input: --draft ${path}: ${e.message}`);
    throw e;
  }
  if (!isDict(case_) || typeof dget(orDict(dget(case_, "provenance")), "replay_of") !== "string") {
    die(`bad input: --draft ${path}: not a replay (no provenance.` + "replay_of)");
  }
  const c = case_;
  if (!pyEq(get(c, "split"), ["full"])) {
    die(
      `bad input: --draft ${path}: a replay's split is [full], got ` +
        `${pyRepr(get(c, "split"))} (never the seal, a smoke set or a ` +
        "canary: proposal SS6)",
    );
  }
  const id = get(c, "id");
  if (typeof id !== "string") throw new PyTypeError(`expected string or bytes-like object, got '${pyTypeName(id)}'`);
  if (unsafeCaseId(id)) die(`bad input: --draft ${path}: unsafe case id`);
  return c;
}

/** Why this adapter's reproduce run may not be planned (#360), or null. The run sends a simulator's lines at k >= 3
 * before a human has accepted the replay, so the adapter alone decides, as for `converse` (#331): not the draft's
 * labels, and with no override, since the agent that types the command could give it. Only the runner's pre-flight
 * resolves a ${REF}, after its trust check, so one that could turn out live or never-live is read as if it did. */
function neverLiveRefusal(adapter: JsonValue): string | null {
  if (!isDict(adapter)) return null;
  const holdsRef = (v: unknown): v is string => typeof v === "string" && ENV_REF_RE.search(v) !== null;
  const environment = get(adapter, "environment");
  const kind = isDict(environment) ? get(environment, "kind") : null;
  if (!isLiveKind(kind) && !holdsRef(kind)) return null;
  const tools = get(adapter, "tools");
  const unread = (Array.isArray(tools) ? tools : []).filter((t): t is Dict =>
    isDict(t) && holdsRef(get(t, "side_effects")));
  const names = neverLiveNames(adapter);
  if (names === null && unread.length === 0) return null;
  const unreadNames = unread.map((t) => {
    const name = get(t, "name");
    return typeof name === "string" && name ? name : "(with no name)";
  });
  const listed = [
    ...(names === null ? [] : [`never-live tool(s) ${names}`]),
    ...(unread.length === 0 ? [] : [`tool(s) ${sortedStrs(unreadNames).join(", ")} whose side_effects is a \${REF} ` +
      "and so may be never-live (write it literally)"]),
  ].join(" and ");
  const live = isLiveKind(kind) ? "" : ", a ${REF} that may turn out live (write it literally)";
  return `adapter.tools lists ${listed}, and environment.kind is ${pyRepr(kind)}${live}. Nothing was planned: the ` +
    "reproduce run sends lines a simulated user improvised, which no human has accepted yet, and any of them could " +
    "lead the app to make a real call to such a tool (adapter hard rule 2). Reproduce it against an environment " +
    "where these calls are not real, with an adapter whose environment.kind says so: mocked (these tools are stubs) " +
    "or seeded-staging (a test copy that reaches no real outside service)";
}

/** state_document: the state's combined document (convert_suite.py <state>), the one an ordinary run is planned
 * from. */
function stateDocument(stateDir: string): JsonValue {
  const proc = runCaptured([...scriptArgv(osPath.join(HERE, "convert_suite.ts")), stateDir]);
  if (proc.returncode !== 0) {
    const message = childMessage(proc.stdout, proc.stderr);
    die(
      `bad input: --state-dir ${stateDir}: evalup convert-suite: ` +
        `${pyStr(message)} (a run's conversion stops on it too: fix the ` +
        "file)",
    );
  }
  try {
    return loadsStrict(proc.stdout);
  } catch (e) {
    if (e instanceof BadJSON) die(`bad input: --state-dir ${stateDir}: ${e.message}`);
    throw e;
  }
}

// -- the wording check (#188) -------------------------------------------------

// A phrase: two or more words (runs of letters as Python's \w reads them) with only spaces between them, looked
// for inside the text a check matched, so a pattern that matches more than the phrase (`noted order.*`) is still
// seen. Scripts written without spaces, and letters with combining marks (which \w does not count), are not seen.
const PHRASE_RE = compile(String.raw`[^\W\d_]+(?:[^\S\n]+[^\W\d_]+)+`);
const MAX_MATCHES = 50; // occurrences looked at per entry

/** recorded_transcript: (conversation dir, transcript, why not) for the transcript the draft was written from. */
function recordedTranscript(
  stateDir: string,
  provenance: JsonValue,
  givenDir: string | null,
): [string | null, JsonValue, string | null] {
  const want = dget(provenance, "transcript_sha256");
  const name = dget(provenance, "replay_of");
  let candidates: string[];
  if (givenDir) {
    candidates = [osPath.abspath(givenDir)];
  } else if (typeof name === "string" && !["", ".", ".."].includes(name) && osPath.basename(name) === name) {
    candidates = sortedStrs(runsMatching(osPath.abspath(stateDir), name));
  } else {
    candidates = [];
  }
  for (const cdir of candidates) {
    const path = osPath.join(cdir, "simulation", "transcript.json");
    if (osPath.isfile(path) && pyEq(fileSha256(path), want)) return [cdir, readJson(path, "transcript"), null];
  }
  const where = givenDir || osPath.join(stateDir, "simulations", "runs", "*", pyStr(name));
  return [
    null,
    null,
    `skipped: no transcript with the draft's ` + `transcript_sha256 at ${where} (pass --dir ` + "<conversation dir>)",
  ];
}

type Checked = [number, string, JsonValue, JsonValue];

/** checked_turns: (turn number, which, expect, the draft's line) for each answer check the review wrote. */
function checkedTurns(case_: Dict): Checked[] {
  const turns = dget(orDict(get(case_, "input")), "turns");
  if (!isList(turns) || turns.length === 0) {
    const messages = orDefault(dget(orDict(get(case_, "input")), "messages"), [new PyDict<JsonValue>()] as JsonValue[]);
    const lastMessage = lastOf(messages);
    const last = isDict(lastMessage) ? lastMessage : new PyDict<JsonValue>();
    return [[1, "final", get(case_, "expect"), dget(last, "content")]];
  }
  const out: Checked[] = [];
  turns.slice(0, -1).forEach((t, i) => {
    if (isDict(t) && truthy(get(t, "expect"))) out.push([i + 1, "checkpoint", at(t, "expect"), get(t, "user")]);
  });
  const lastTurn = turns[turns.length - 1];
  const last = isDict(lastTurn) ? lastTurn : new PyDict<JsonValue>();
  out.push([turns.length, "final", get(case_, "expect"), dget(last, "user")]);
  return out;
}

/** spans: where a must_contain entry matches `text`, as score_answer.py would read it: a list of [start, end] in
 * code points, or [] when it does not match or cannot be run. A zero-width match has no text to look at. */
function spans(entry: string, text: string): [number, number][] {
  if (isRegexEntry(entry)) {
    let found: [number, number][];
    try {
      found = runBounded(() => {
        const out: [number, number][] = [];
        if (MAX_MATCHES <= 0) return out;
        for (const m of compile(cpSlice(entry, 1, -1)).finditer(text)) {
          out.push(m.span());
          if (out.length >= MAX_MATCHES) break;
        }
        return out;
      });
    } catch (e) {
      if (
        e instanceof PyReError ||
        e instanceof RegexTimeout ||
        e instanceof ReOverflowError ||
        e instanceof ReValueError ||
        e instanceof ReRecursionError
      ) {
        return [];
      }
      throw e;
    }
    return found.filter(([a, b]) => b > a);
  }
  const needle = nfc(entry);
  const found: [number, number][] = [];
  let at_ = 0;
  const n = cpLen(needle);
  while (needle && found.length < MAX_MATCHES) {
    at_ = cpFind(text, needle, at_);
    if (at_ < 0) break;
    found.push([at_, at_ + n]);
    at_ += 1;
  }
  return found;
}

/** in_token: a character that continues a token: `\b` does not fall between it and a digit. */
function inToken(c: string): boolean {
  return isAlnum(c) || c === "_";
}

/** recorded_answer: (text, why not) for the app's reply at turn n. */
function recordedAnswer(cdir: string, transcript: JsonValue, n: number, line: JsonValue): [string | null, string | null] {
  const path = osPath.join(cdir, "turns", String(n), "answer.txt");
  const turn = iterate(orDefault(dget(transcript, "turns"), [])).find((t) => isDict(t) && pyEq(get(t, "turn"), n)) ?? null;
  if (turn === null || !osPath.isfile(path)) return [null, `turn ${n}: no recorded reply`];
  if (line !== null && !pyEq(line, dget(turn, "user"))) {
    return [null, `turn ${n}: the draft's line is not the transcript's ` + "(a turn edited, added or dropped)"];
  }
  const want = dget(turn, "answer_sha256");
  if (truthy(want) && !pyEq(fileSha256(path), want)) return [null, `turn ${n}: answer.txt changed since it was recorded`];
  try {
    return [nfc(decodeTextFile(readFileSync(path))), null];
  } catch (e) {
    if (isOsError(e)) return [null, `turn ${n}: ${osErrorStr(e, path)}`];
    if (e instanceof PyUnicodeDecodeError) return [null, `turn ${n}: ${e.message}`];
    throw e;
  }
}

/** wording_warnings: (warnings, turns not read, final misses). A warning, never a refusal. */
export function wordingWarnings(case_: Dict, cdir: string, transcript: JsonValue): [Obj[], string[], Obj[]] {
  const out: Obj[] = [];
  const unread: string[] = [];
  const missed: Obj[] = [];
  for (const [n, which, expect, line] of checkedTurns(case_)) {
    const answer = isDict(expect) ? dget(orDict(expect), "answer") : null;
    const entries = isDict(answer) ? dget(orDict(answer), "must_contain") : null;
    if (!isList(entries) || entries.length === 0) continue;
    const turn = iterate(orDefault(dget(transcript, "turns"), [])).find((t) => isDict(t) && pyEq(get(t, "turn"), n)) ?? null;
    if (isDict(turn) && truthy(get(turn, "interrupted")) && !truthy(get(turn, "answered"))) {
      // #186: the replay leaves this turn's answer unscored, so the case is unscored, neither the reproduced
      // failure nor a stop. An interrupt after text (#212) is checked as any reply: the runner scores that text as
      // the answer.
      out.push(
        pyDict<unknown>({
          turn: n,
          check: which,
          code: "approval_interrupt",
          message:
            `turn ${n} (${which}): the app ended this turn on ` +
            "an approval interrupt with no text, so a replay " +
            "leaves its answer unscored and the case " +
            "unscored; past turn 1, `sim-replay write " +
            `--through ${n - 1}\` ends the replay before it`,
        }),
      );
      continue;
    }
    const [text, why] = recordedAnswer(cdir, transcript, n, line);
    if (text === null) {
      unread.push(why as string);
      continue;
    }
    const path = osPath.join(cdir, "turns", String(n), "answer.txt");
    const cps = cpArray(text);
    const sub = (a: number, b: number): string => cps.slice(a, b).join("");
    for (const raw of entries) {
      const entry = normalizeEntry(raw);
      if (entry === null) continue;
      const found = spans(entry, text);
      const where = `turn ${n} (${which})`;
      if (found.length === 0 && which === "final") {
        missed.push(pyDict<unknown>({ turn: n, entry: raw, answer_path: path }));
        continue;
      }
      if (found.length === 0) {
        out.push(
          pyDict<unknown>({
            turn: n,
            check: which,
            entry: raw,
            code: "not_in_reply",
            answer_path: path,
            message:
              `${where}: ${pyRepr(raw)} does not match the app's ` +
              "recorded reply: the replay stops at this " +
              "checkpoint and will not reproduce",
          }),
        );
        continue;
      }
      let phrase: string | null = null;
      for (const [a, b] of found) {
        const m = PHRASE_RE.search(sub(a, b));
        if (m) {
          phrase = m.group(0) as string;
          break;
        }
      }
      const inside =
        found.find(
          ([a, b]) =>
            isDigit(sub(a, b)) && ((a > 0 && inToken(cps[a - 1] as string)) || (b < cps.length && inToken(cps[b] as string))),
        ) ?? null;
      if (phrase !== null) {
        const shown = cpSlice(phrase, 0, 80);
        out.push(
          pyDict<unknown>({
            turn: n,
            check: which,
            entry: raw,
            code: "app_wording",
            matched: shown,
            answer_path: path,
            message:
              `${where}: ${pyRepr(raw)} matched ${pyRepr(shown)}, ` +
              "words of the app's own reply: an app that " +
              "states the same fact in other words, or " +
              "answers without asking, fails it. Check the " +
              "fact (a name, a number, yes or no); a " +
              "multi-word name or fixed term may stay: say " +
              "why in the draft's notes:",
          }),
        );
      }
      if (inside !== null) {
        const [a, b] = inside;
        const digits = sub(a, b);
        const lettered = cpArray(sub(Math.max(0, a - 1), a) + sub(b, b + 1)).some((c) => isAlpha(c));
        out.push(
          pyDict<unknown>({
            turn: n,
            check: which,
            entry: raw,
            code: "digits_in_token",
            matched: digits,
            answer_path: path,
            message:
              `${where}: ${pyRepr(raw)} matched digits inside a ` +
              "longer token of the app's reply (a name or " +
              "a longer number satisfies it): " +
              (lettered
                ? "if a unit or word joined to them is the " +
                  "fact, check it with them; else bound " +
                  `them (/(?<![\\w.:-])${digits}(?![\\w])/)`
                : `bound them, e.g. /\\b${digits}\\b/`) +
              "; plan again, and read whether the new " +
              "check still matches the reply",
          }),
        );
      }
    }
  }
  return [out, unread, missed];
}

/** checks_dir. */
function checksDir(stateDir: string, caseId: string): string {
  const link = linkRefusal(stateDir, "simulations", "checks", caseId);
  if (link !== null) die(link);
  return osPath.join(osPath.abspath(stateDir), "simulations", "checks", caseId);
}

/** cmd_plan. */
function cmdPlan(a: Args): number {
  if (a.k < MIN_K) die(`bad input: --k ${String(a.k)}: the reproduce check is k >= ${MIN_K}`);
  const case_ = loadDraft(a.draft);
  if (!truthy(get(case_, "expect"))) {
    die(
      `bad input: --draft ${a.draft}: the final expect is empty. The ` +
        "review writes the final turn's claim before the check: a " +
        "replay that asserts nothing would 'reproduce' while certifying " +
        "nothing",
    );
  }
  const stateDir = a.state_dir as string;
  const converted = a.converted ? readJson(a.converted, "--converted") : stateDocument(stateDir);
  if (!isDict(converted) || !(converted as AnyDict).has("adapter")) {
    die("bad input: --converted: not evalup convert-suite's combined " + "document");
  }
  const caseId = get(case_, "id") as string;
  const where = checksDir(stateDir, caseId);
  const refusal = neverLiveRefusal(at(converted, "adapter"));
  if (refusal !== null) {
    // An earlier plan holds the adapter as it was then, so its command would still send the lines. `check` reads
    // draft.json and the run, never plan.json, so a finished run can still be checked.
    const earlier = osPath.join(where, "plan.json");
    const removed = osPath.isfile(earlier);
    if (removed) unlinkSync(earlier);
    printStdout(dumps(pyDict<unknown>({
      error: refusal + (removed ? ". The earlier plan for this case id was removed: it would still send the lines" : ""),
    })));
    return EXIT_REFUSED;
  }
  // wording.json and the check quote the app's replies (#316).
  const link = piiDeclared(at(converted, "adapter")) ? ignoreRaw(stateDir, "simulations") : null;
  if (link !== null) die(link);
  makedirs(where, true);
  // A new plan voids the last check: it was of another draft or run.
  const stale = osPath.join(where, "check.json");
  if (osPath.isfile(stale)) unlinkSync(stale);
  const doc = new PyDict<JsonValue>(items(converted));
  doc.set("cases", [case_]);
  doc.set("sources", new PyDict<JsonValue>([[caseId, osPath.relpath(osPath.abspath(a.draft), osPath.abspath(stateDir))]]));
  const convPath = osPath.join(where, "converted.json");
  dumpFile(convPath, doc, false);
  const planPath = osPath.join(where, "plan.json");
  const runId = "regression-" + strftime(utcNow(), "%Y%m%dT%H%M%SZ");
  const argv = [
    ...scriptArgv(osPath.join(HERE, "make_plan.ts")),
    convPath,
    "--mode",
    "regression",
    "--k",
    String(a.k),
    "--state-dir",
    stateDir,
    "--run-id",
    runId,
    "-o",
    planPath,
  ];
  for (const [flag, value] of [
    ["--timeout-s", a.timeout_s],
    ["--max-attempts", a.max_attempts],
    ["--backoff-s", a.backoff_s],
  ] as const) {
    if (value !== null && value !== undefined) argv.push(flag, pyStr(value));
  }
  const proc = runCaptured(argv);
  if (proc.returncode !== 0) die(`evalup make-plan: ${strip(proc.stdout || proc.stderr)}`);
  const sha = replaySha256(case_);
  const planSha = planSha256Of(readJson(planPath, "the plan"));
  dumpFile(
    osPath.join(where, "draft.json"),
    pyDict<unknown>({
      draft: osPath.abspath(a.draft),
      case_sha256: sha,
      k: a.k,
      run_id: runId,
      plan_sha256: planSha,
      planned_at: stamp(),
    }),
    true,
  );
  const runDir = osPath.join(where, runId);
  const [cdir, transcript, skipped0] = recordedTranscript(stateDir, at(case_, "provenance"), a.dir);
  let skipped = skipped0;
  const [warnings, unread, missed] = cdir ? wordingWarnings(case_, cdir, transcript) : [[], [], []];
  if (unread.length > 0) skipped = "partial: not read: " + unread.join("; ");
  const wording = pyDict<unknown>({
    case_sha256: sha,
    wording_check: skipped || "done",
    warnings,
    final_on_recorded_reply: pyDict<unknown>({
      missed,
      note:
        "final-expect entries the app's recorded reply " +
        "does not hold: expected when the replay is of " +
        "a failure; not a predicted verdict",
    }),
  });
  // Beside the plan for `check` to carry to the human who accepts; in no hash (the plan's, the draft's or the check
  // block's).
  const wordingPath = osPath.join(where, "wording.json");
  dumpFile(wordingPath, wording, false);
  const checkNote = !skipped ? "" : `the wording check was ${skipped.split(":")[0] as string} (\`wording_check\`): `;
  const step =
    `evalup run-cases --plan ${planPath} --out ${runDir}, then ` + `evalup sim-replay check --draft ${a.draft} --run ${runDir}`;
  printStdout(
    dumps(
      pyDict<unknown>({
        plan: planPath,
        case_id: caseId,
        case_sha256: sha,
        k: a.k,
        run_dir: runDir,
        wording_check: wording.get("wording_check"),
        warnings,
        final_on_recorded_reply: wording.get("final_on_recorded_reply"),
        next:
          checkNote +
          (warnings.length > 0
            ? `read the ${warnings.length} warning(s) first: an edit means ` +
              "plan again; or keep the checks (say why in the draft's notes:) " +
              "and " +
              step
            : step),
        note: "the run is written under simulations/, outside reports/: " + "no run history, series or gate reads it",
      }),
      { indent: 2 },
    ),
  );
  return 0;
}

// -- check --------------------------------------------------------------------

const GRADED = ["pass", "fail"] as const;

/** turn_problem: why turn t of one repeat does not count as reproduced, or null. */
function turnProblem(_t: number, row: JsonValue, final: boolean): string | null {
  if (row === null) return "not sent (a checkpoint stopped it, or infra)";
  const layers = orDict(dget(row, "layers"));
  if (!isDict(layers)) throw new PyAttributeError(`'${pyTypeName(layers)}' object has no attribute 'items'`);
  const ungraded: PyKey[] = [];
  for (const [name, layer] of items(layers as AnyDict)) {
    if (!(RUN_TRIGGERED as readonly unknown[]).some((x) => pyEq(x, name)) && !inTuple(dget(layer, "verdict"), [...GRADED, "n/a"])) {
      ungraded.push(name);
    }
  }
  if (ungraded.length > 0) return "layer(s) not graded: " + pySorted(ungraded).map((x) => pyStr(x)).join(", ");
  if (!final && !pyEq(dget(row, "verdict"), "pass")) return `rolled up ${pyStr(dget(row, "verdict"))}`;
  return null;
}

/** check_run: (reproduced, reasons, per-repeat rows) from an ordinary run. */
function checkRun(case_: Dict, runDir: string): [boolean, string[], Obj[]] {
  const caseDir = osPath.join(runDir, "cases", get(case_, "id") as string);
  const verdict = readJson(osPath.join(caseDir, "verdict.json"), "the run's verdict");
  const k = dget(verdict, "k");
  const turns = pyLen(orDefault(dget(orDict(get(case_, "input")), "turns"), []));
  const reasons: string[] = [];
  const rows: Obj[] = [];
  if (!isPyInt(k) || (typeof k === "boolean" ? Number(k) : k) < MIN_K) {
    return [false, [`the run has k = ${pyRepr(k)}; the check needs k >= ` + `${MIN_K}`], rows];
  }
  if (pyEq(dget(verdict, "verdict"), "skipped")) return [false, ["the run skipped the case"], rows];
  const finals: JsonValue[] = [];
  const kk = typeof k === "boolean" ? Number(k) : k;
  for (let n = 1; n <= kk; n++) {
    const rdir = osPath.join(caseDir, "repeats", String(n));
    const vpath = osPath.join(rdir, "verdict.json");
    if (!osPath.isfile(vpath)) {
      reasons.push(`repeat ${n}: no verdict (the run did not ` + "finish)");
      rows.push(pyDict<unknown>({ repeat: n, case_verdict: null, turns: new PyDict<JsonValue>() }));
      finals.push(null);
      continue;
    }
    const caseVerdict = dget(readJson(vpath, "a repeat verdict"), "verdict");
    const rowTurns = new PyDict<JsonValue, PyKey>();
    const row = pyDict<unknown>({ repeat: n, case_verdict: caseVerdict, turns: rowTurns });
    for (let t = 1; t <= turns; t++) {
      const path = osPath.join(rdir, "turns", String(t), "verdict.json");
      const turnRow = osPath.isfile(path) ? readJson(path, "a turn verdict") : null;
      rowTurns.set(t, turnRow === null ? null : dget(turnRow, "verdict"));
      const problem = turnProblem(t, turnRow, t === turns);
      if (problem) reasons.push(`repeat ${n}, turn ${t}: ${problem}`);
    }
    rows.push(row);
    finals.push(caseVerdict);
  }
  if (reasons.length === 0) {
    if (finals.some((v) => !inTuple(v, GRADED))) {
      reasons.push(`the case verdict is not pass or fail on every ` + `repeat: ${pyRepr(finals)}`);
    } else if (new Set(finals as string[]).size !== 1) {
      reasons.push(`the case verdict differs across repeats: ` + `${pyRepr(finals)}`);
    }
  }
  return [reasons.length === 0, reasons, rows];
}

/** cmd_check. */
function cmdCheck(a: Args): number {
  const case_ = loadDraft(a.draft);
  const caseId = get(case_, "id") as string;
  const where = checksDir(a.state_dir || stateOf(a.run), caseId);
  const planned = readJson(osPath.join(where, "draft.json"), "the plan record");
  const sha = replaySha256(case_);
  if (!pyEq(dget(planned, "case_sha256"), sha) && pyEq(dget(planned, "case_sha256"), replaySha256BeforeHashed(case_))) {
    die(
      "bad input: the plan record is bound under the hash before " +
        "REPLAY_HASHED (the whole case less review and gating), and the " +
        `draft is unchanged since: set its case_sha256 to ${sha} ` +
        `(${osPath.join(where, "draft.json")}) and check again ` +
        "(simulate.md §3)",
    );
  }
  if (!pyEq(dget(planned, "case_sha256"), sha)) {
    die(
      "bad input: the draft changed since `sim-replay plan` " +
        `(${pyStr(dget(planned, "case_sha256"))} then, ${sha} now): plan and run ` +
        "it again",
    );
  }
  const run = osPath.abspath(a.run);
  if (!pyEq(osPath.basename(run), dget(planned, "run_id"))) {
    die(
      `bad input: --run ${run} is not the run \`sim-replay plan\` made ` +
        `last for this draft (${pyStr(dget(planned, "run_id"))}): run that plan, ` +
        "or plan again",
    );
  }
  const manifest = readJson(osPath.join(run, "manifest.yaml"), "the run's manifest");
  if (!pyEq(dget(manifest, "plan_sha256"), dget(planned, "plan_sha256"))) {
    die("bad input: the run's plan_sha256 is not the plan's: the run " + "was made from another plan");
  }
  const [reproduced, reasons, rows] = checkRun(case_, run);
  // sorted({r["case_verdict"] for r in rows} - {None})
  const seen: unknown[] = [];
  for (const r of rows) {
    const v = r.get("case_verdict");
    requireHashable(v);
    if (!seen.some((x) => pyEq(x, v))) seen.push(v);
  }
  const finals = pySorted(seen.filter((v) => v !== null));
  // plan's wording check, carried to the human who accepts: only while it is of this draft.
  const wpath = osPath.join(where, "wording.json");
  let wording: JsonValue = osPath.isfile(wpath) ? readJson(wpath, "the wording check") : null;
  if (!isDict(wording) || !pyEq(get(wording, "case_sha256"), sha)) {
    wording = pyDict({ wording_check: "not recorded for this draft (plan " + "again to see it)" });
  }
  const kept = new PyDict<JsonValue>();
  for (const [k, v] of items(wording)) if (k !== "case_sha256") kept.set(k, v);
  const provenance = at(case_, "provenance");
  const result = pyDict<unknown>({
    case_id: caseId,
    case_sha256: sha,
    replay_of: at(provenance, "replay_of"),
    transcript_sha256: dget(provenance, "transcript_sha256"),
    run: osPath.abspath(a.run),
    k: rows.length,
    reproduced,
    reasons,
    final_verdict: reproduced ? finals[0] : null,
    repeats: rows,
    checked_at: stamp(),
    wording: kept,
  });
  const checkPath = osPath.join(where, "check.json");
  dumpFile(checkPath, result, true);
  let block: string | null = null;
  if (reproduced) {
    block =
      `  check: {case_sha256: ${q(sha)}, k: ${rows.length}, reproduced: true, ` +
      `final_verdict: ${pyStr(result.get("final_verdict"))}, checked_at: ${q(result.get("checked_at"))}}`;
  }
  const printed = new PyDict<unknown>(items(result));
  printed.set("provenance_check_line", block);
  printed.set(
    "next",
    reproduced
      ? "add provenance_check_line under the draft's provenance: (an Edit), " + "then bring the draft to a human to accept"
      : "not reproduced: drop it, or end it earlier (`write --through`) or " + "fix a checkpoint and plan again",
  );
  printStdout(dumps(printed, { indent: 2 }));
  return reproduced ? 0 : EXIT_NOT_REPRODUCED;
}

/** state_of: <state> from <state>/simulations/checks/<id>/<run id>. */
function stateOf(runDir: string): string {
  return osPath.dirname(osPath.dirname(osPath.dirname(osPath.dirname(osPath.abspath(runDir)))));
}

// -- yield --------------------------------------------------------------------

/** transcript_key: converse.simulator_key, restated. */
function transcriptKey(t: JsonValue): string {
  const simulator = orDict(dget(t, "simulator"));
  if (inTuple(dget(simulator, "model_id"), [null, "unknown", "mixed"])) return "unpooled";
  return ["requested_model", "model_id", "agent_sha256", "simulator_version"].map((k) => pyStr(dget(simulator, k))).join("|");
}

/** cmd_yield: matched by transcript sha256, never by directory name. */
function cmdYield(a: Args): number {
  const session = osPath.abspath(a.session);
  const groups = new PyDict<PyDict<unknown>>();
  const shas = new PyDict<PyDict<unknown>>();
  for (const name of osPath.isdir(session) ? sortedStrs(readdirSync(session)) : []) {
    const path = osPath.join(session, name, "simulation", "transcript.json");
    if (!osPath.isfile(path)) continue;
    const t = readJson(path, "transcript");
    const key = transcriptKey(t);
    if (!groups.has(key)) {
      groups.set(key, pyDict<unknown>({ transcripts: 0, voided: 0, replays_checked: 0, replays_reproduced: 0 }));
    }
    const group = groups.get(key) as PyDict<unknown>;
    if (inTuple(dget(t, "status"), TRANSCRIPT_STATUSES)) {
      group.set("transcripts", (group.get("transcripts") as number) + 1);
      shas.set(fileSha256(path), group);
    } else if (pyEq(dget(t, "status"), "unscored")) {
      group.set("voided", (group.get("voided") as number) + 1);
    }
  }
  const root = osPath.join(osPath.abspath(a.state_dir as string), "simulations", "checks");
  const checked: string[] = [];
  const reproduced: string[] = [];
  let stale = 0;
  for (const caseId of osPath.isdir(root) ? sortedStrs(readdirSync(root)) : []) {
    const path = osPath.join(root, caseId, "check.json");
    if (!osPath.isfile(path)) continue;
    const check = readJson(path, "check");
    const sha = dget(check, "transcript_sha256");
    requireHashable(sha);
    if (typeof sha !== "string" || !shas.has(sha)) continue;
    const planned = readJson(osPath.join(root, caseId, "draft.json"), "the plan record");
    // Counted only while the draft is still what was checked: an edit after the check (or a draft since deleted)
    // voids it.
    const draft = dget(planned, "draft");
    if (!truthy(draft) || !isfileOf(draft) || !pyEq(replaySha256(loadDraft(strPath(draft))), dget(check, "case_sha256"))) {
      stale += 1;
      continue;
    }
    if (!checked.includes(sha)) checked.push(sha);
    if (truthy(dget(check, "reproduced")) && !reproduced.includes(sha)) reproduced.push(sha);
  }
  // One transcript counts once, reproduced if any current replay of it is.
  for (const sha of checked) {
    const g = shas.get(sha) as PyDict<unknown>;
    g.set("replays_checked", (g.get("replays_checked") as number) + 1);
  }
  for (const sha of reproduced) {
    const g = shas.get(sha) as PyDict<unknown>;
    g.set("replays_reproduced", (g.get("replays_reproduced") as number) + 1);
  }
  for (const group of groups.values()) {
    const n = group.get("transcripts") as number;
    group.set("yield", n ? pyRound(trueDiv(group.get("replays_reproduced") as number, n), 4) : null);
  }
  printStdout(
    dumps(
      pyDict<unknown>({
        session,
        by_simulator_key: groups,
        stale_checks: stale,
        note:
          "yield = transcripts whose replay reproduced at k >= 3 / " +
          "transcripts recorded, per simulator key (proposal SS3); a " +
          "low yield brings seeded assistant turns forward",
      }),
      { indent: 2 },
    ),
  );
  return 0;
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({ description: DESCRIPTION });
  addVersionFlag(ap);
  const sub = ap.addSubparsers({ dest: "command", required: true });
  const w = sub.addParser("write", { help: "draft a replay case from a transcript" });
  w.addArgument("--dir", { required: true, help: "the conversation directory" });
  w.addArgument("--out", { required: true, help: "<state>/simulations/replays/<id>.yaml" });
  w.addArgument("--through", { type: "int", default: null, help: "end the replay at this turn" });
  w.addArgument("--id", { default: null, help: "the case id (default r-<dir>)" });
  const p = sub.addParser("plan", {
    help: "the reproduce run's plan",
    description: "The reproduce run's plan, and the command that runs it. Exit 3, with nothing planned, when " +
      "environment.kind is live-* and the adapter lists a never-live tool, or a ${REF} hides either: the run would " +
      "send simulated lines no human has accepted. There is no override.",
  });
  p.addArgument("--draft", { required: true });
  p.addArgument("--converted", {
    default: null,
    help:
      "evalup convert-suite's combined document for the state " +
      "(default: evalup convert-suite <state>, which takes a " +
      "state with only simulations/ too)",
  });
  p.addArgument("--state-dir", { required: true });
  p.addArgument("--dir", {
    default: null,
    help:
      "the conversation directory the draft came from, " +
      "for the wording check (default: found under " +
      "<state>/simulations/runs by its transcript_sha256)",
  });
  p.addArgument("--k", { type: "int", default: MIN_K });
  p.addArgument("--timeout-s", { type: "float", default: null });
  p.addArgument("--max-attempts", { type: "int", default: null });
  p.addArgument("--backoff-s", { default: null });
  const c = sub.addParser("check", { help: "did the draft reproduce at k >= 3" });
  c.addArgument("--draft", { required: true });
  c.addArgument("--run", { required: true, help: "the reproduce run's --out" });
  c.addArgument("--state-dir", { default: null, help: "default: read off the run's path" });
  const y = sub.addParser("yield", { help: "the session's replay yield" });
  y.addArgument("--session", { required: true });
  y.addArgument("--state-dir", { required: true });
  const a = {
    dir: null,
    through: null,
    id: null,
    converted: null,
    state_dir: null,
    timeout_s: null,
    max_attempts: null,
    backoff_s: null,
    ...ap.parseArgs(argv),
  } as Args;
  const commands: Record<string, (args: Args) => number> = { write: cmdWrite, plan: cmdPlan, check: cmdCheck, yield: cmdYield };
  return (commands[a.command] as (args: Args) => number)(a);
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
