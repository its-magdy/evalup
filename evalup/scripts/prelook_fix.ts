// Apply a recorded pre-look fix to a sealed holdout, and list the seal (#99): a 1:1 port of prelook_fix.py; each
// function here names its Python twin. When a fix is allowed and what it records is in
// skills/generate/references/label-lifecycle.md, "A sealed holdout case, before its first look".
//
// --transformation is a JSON object, a file's path or the object itself:
//   {"statement": "<what is wrong and why, in words that name no holdout case>",
//    "op": "replace_item" | "remove_item" | "set" | "delete",
//    "path": "expect.<key>[.<key>...]" (or a list of keys), and the op's operands}
//   replace_item  {"from": X, "to": Y}   every item equal to X in the list at path becomes Y
//   remove_item   {"value": X}           every item equal to X leaves the list at path
//   set           {"from": X, "to": Y}   the value at path, when equal to X, becomes Y
//   delete        {"from": X}            the key at path, when its value equals X, goes
// A case matches when the op would change it, and every match is changed, in every split: nobody picks which sealed
// cases get it. The hash of a case is the one a run records: sha256 of its canonical JSON (manifest.yaml's
// cases[].sha256).
//
// Where the port differs in form, not in result:
//   - convert_suite.ts is started through _common.scriptArgv, at both of Python's sites.
//   - A Python dict or list operation that raises on an off-shape value (`.get` on a list, `x["k"]` missing, an
//     unhashable set member) throws the same exception here (exit 1), through the small helpers below.
//   - `exc.strerror` is the C library's wording, read from _common.osErrorStr.
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { constants as osConstants } from "node:os";

import { ArgumentParser } from "./_argparse.ts";
import { EWOULDBLOCK, FlockError, LOCK_EX, LOCK_NB, flock, lockLibc } from "./_flock.ts";
import {
  isMain,
  BadJSON,
  addVersionFlag,
  die,
  loadText,
  linkRefusal,
  loadsStrict,
  osErrorStr,
  osPath,
  scriptArgv,
  spawnEnv,
  printStderr,
  printStdout,
} from "./_common.ts";
import { PyAttributeError, PyKeyError } from "./_pyexc.ts";
import {
  type JsonValue,
  PyDict,
  type PyKey,
  PyTypeError,
  dumps,
  get,
  isDict,
  isInt,
  isStr,
  items,
  keys as dictKeys,
  pyDict,
  pyEq,
  pyTypeName,
  truthy,
} from "./_pyjson.ts";
import { type Match, compile, search } from "./_pyre.ts";
import {
  cpArray,
  cpLen,
  cpSlice,
  decodeTextFile,
  lstrip,
  pyRepr,
  rstrip,
  sortedStrs,
  split as strSplit,
  splitlines,
  strftime,
  strip,
  utcNow,
} from "./_pystr.ts";
import { isSealed } from "./_keys.ts";
import { splitPin } from "./_rubric.ts";
import { type SealedCase, sameSeal, sealOfRun, sealedCases } from "./_seal.ts";
import { SIGNALS_CAUGHT_AT_START, atomicWrite, deepcopy, sha256Of } from "./run_cases.ts";

type Dict = PyDict<JsonValue>;

const DEFAULT_LEDGER = "datasets/holdout-looks.jsonl";
const MANIFEST = osPath.join("datasets", "dataset.yaml");
const BUSY =
  "refused: another prelook-fix is applying to this dataset; nothing was written. Wait for it to finish, then run " +
  "this one again";
const OPERANDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["replace_item", ["from", "to"]],
  ["remove_item", ["value"]],
  ["set", ["from", "to"]],
  ["delete", ["from"]],
]);
const SEALED_TEMPLATE_PREFIX = "ho_";
const SEALED_RUBRIC_PREFIX = "ho-"; // a rubric id is [a-z0-9-] (_rubric.ts)

const SCRIPTS_DIR = import.meta.dir;

// -- small Python operations on parsed values ---------------------------------------------------------------------

/** `d.get(key, dflt)` where Python would raise AttributeError on a value that is not a dict. */
function dget(d: unknown, key: string, dflt: JsonValue = null): JsonValue {
  if (!isDict(d)) throw new PyAttributeError(`'${pyTypeName(d)}' object has no attribute 'get'`);
  return get(d as Dict, key, dflt);
}

/** `d[key]`: KeyError when absent, TypeError on a value that is not a dict. */
function at(d: unknown, key: string): JsonValue {
  if (!isDict(d)) throw new PyTypeError(`'${pyTypeName(d)}' object is not subscriptable`);
  if (!(d as Dict).has(key)) throw new PyKeyError(pyRepr(key));
  return (d as Dict).get(key) as JsonValue;
}

/** `x or {}`. */
function orDict(x: JsonValue): JsonValue {
  return truthy(x) ? x : new PyDict();
}

/** A Python set of parsed values (1, 1.0 and True one member; a list or dict is unhashable: TypeError). */
class PySet {
  private readonly inner = new PyDict<true, PyKey>();
  add(x: unknown): void {
    this.inner.set(x as PyKey, true);
  }
  has(x: unknown): boolean {
    return this.inner.has(x as PyKey);
  }
  *[Symbol.iterator](): IterableIterator<PyKey> {
    yield* this.inner.keys();
  }
}

/** `list(x)` for the iterables a parsed value can be: a list's items, a dict's keys, a str's characters. */
function pyList(x: JsonValue): JsonValue[] {
  if (Array.isArray(x)) return [...x];
  if (x instanceof PyDict) return dictKeys(x) as JsonValue[];
  if (isStr(x)) return cpArray(x);
  throw new PyTypeError(`'${pyTypeName(x)}' object is not iterable`);
}

/** `x in container` for a dict (its keys) or a list (its items). */
function pyIn(x: JsonValue, container: JsonValue): boolean {
  if (container instanceof PyDict) return (container as PyDict<JsonValue, PyKey>).has(x as PyKey);
  if (Array.isArray(container)) return container.some((item) => pyEq(item, x));
  if (isStr(container)) {
    if (!isStr(x)) throw new PyTypeError(`'in <string>' requires string as left operand, not ${pyTypeName(x)}`);
    return container.includes(x);
  }
  throw new PyTypeError(`argument of type '${pyTypeName(container)}' is not iterable`);
}

/** `os.path.splitext(p)[0]` (posixpath). */
function splitextRoot(p: string): string {
  const sepIndex = p.lastIndexOf("/");
  const dotIndex = p.lastIndexOf(".");
  if (dotIndex > sepIndex) {
    for (let k = sepIndex + 1; k < dotIndex; k++) if (p[k] !== ".") return p.slice(0, dotIndex);
  }
  return p;
}

/** An fs error (an OSError), as opposed to one of ours. */
function isOsError(e: unknown): boolean {
  return typeof (e as { code?: unknown } | null)?.code === "string";
}

/** `exc.strerror or exc`: the C library's text for the errno, without `[Errno N] `. */
function strerrorOf(e: unknown): string {
  const text = osErrorStr(e);
  if (text.startsWith("[Errno ")) {
    const i = text.indexOf("] ");
    if (i >= 0) return text.slice(i + 2);
  }
  return text;
}

/** `old + 1` on a Python int. */
function plusOne(old: JsonValue): number | bigint {
  if (typeof old === "bigint") return old + 1n;
  const n = old as number;
  return Number.isSafeInteger(n + 1) ? n + 1 : BigInt(n) + 1n;
}

/** The returncode Python reports: the exit status, or minus the signal's number. */
function returncodeOf(proc: { exitCode: number | null; signalCode?: unknown }): number {
  if (proc.exitCode !== null) return proc.exitCode;
  const signals = osConstants.signals as Record<string, number | undefined>;
  return -(typeof proc.signalCode === "string" ? (signals[proc.signalCode] ?? 0) : 0);
}

/** subprocess.run([sys.executable, convert_suite, *args], capture_output=True, text=True, check=False). */
function runConvertSuite(args: readonly string[]): { returncode: number; stdout: string } {
  const script = osPath.join(SCRIPTS_DIR, "convert_suite.ts");
  const proc = Bun.spawnSync([...scriptArgv(script), ...args], {
    ...spawnEnv(),
    stdin: "inherit",
    stdout: "pipe",
    stderr: "pipe",
  });
  // text=True: strict UTF-8 with universal newlines, both streams decoded (a bad byte in either raises).
  const stdout = decodeTextFile(proc.stdout);
  decodeTextFile(proc.stderr);
  return { returncode: returncodeOf(proc), stdout };
}

// -- reading the suite, through convert_suite.ts only -------------------------------------------------------------

/** convert. */
export function convert(stateDir: string, ...flags: string[]): JsonValue {
  const proc = runConvertSuite([stateDir, ...flags]);
  if (proc.returncode !== 0) {
    // Withheld on purpose: a YAML error quotes the offending line, and that line can be a sealed case's.
    die(
      `evalup convert-suite refused ${stateDir} (exit ${proc.returncode}); ` +
        "its message is withheld because it can quote a sealed case " +
        "file or template. Fix the suite first: `evalup convert-suite` " +
        "on it (with --templates for a template) shows why -- read it " +
        "yourself; never paste it into a review of a sealed case",
    );
  }
  try {
    return loadsStrict(proc.stdout);
  } catch (e) {
    if (!(e instanceof BadJSON)) throw e;
    die("evalup convert-suite wrote no JSON");
  }
}

/** suite_cases. */
export function suiteCases(doc: JsonValue): Dict[] {
  const cases = pyList(orList(dget(doc, "cases")));
  const ids = cases.map((c) => (isDict(c) ? dget(c, "id") : null));
  if (!ids.every((i) => isStr(i)) || new Set(ids).size !== ids.length) {
    die("refused: a case has no id, or two share one; validate the suite " + "first (run/SKILL.md SS1)");
  }
  return cases as Dict[];
}

/** `x or []`. */
function orList(x: JsonValue): JsonValue {
  return truthy(x) ? x : [];
}

/** template_ids: [{template_id, sha256}] from convert_suite.ts --templates. */
export function templateIds(entries: JsonValue): Dict[] {
  return pyList(entries).map((e) => pyDict({ template_id: at(e, "template_id"), sha256: at(e, "sha256") }));
}

/** rubric_name: a pin or a rubric id as the seal compares it: stripped, `-vN` off. */
export function rubricName(ref: JsonValue): string | null {
  return isStr(ref) && strip(ref) ? splitPin(strip(ref))[0] : null;
}

/** rubric_pins: every rubric id a case pins: its `expect.answer.rubric`, and on a conversation its `every_turn` and
 * each checkpoint's (the runner and the judge read the overlaid expect of every turn). */
export function rubricPins(case_: Dict): Set<string> {
  const pin = (expect: JsonValue): string | null => {
    const answer = isDict(expect) ? dget(expect, "answer") : null;
    return isDict(answer) ? rubricName(dget(answer, "rubric")) : null;
  };
  const expects: JsonValue[] = [dget(case_, "expect"), dget(case_, "every_turn")];
  const turns = isDict(dget(case_, "input")) ? dget(orDict(dget(case_, "input")), "turns") : null;
  for (const turn of Array.isArray(turns) ? turns : []) {
    if (isDict(turn)) expects.push(dget(turn, "expect"));
  }
  const out = new Set<string>();
  for (const e of expects) {
    const name = pin(e);
    if (name !== null) out.add(name);
  }
  return out;
}

type RubricEntry = [entry: Dict, names: Set<string>];

/** rubric_ids: [(entry, names)] from convert_suite.ts's `rubrics`: `entry` is {rubric_id, sha256} (the frontmatter
 * rubric_id, else the file name), `names` every form a pin could match (both, normalized). */
export function rubricIds(entries: JsonValue): RubricEntry[] {
  const out: RubricEntry[] = [];
  for (const e of pyList(orList(entries))) {
    const front = dget(e, "frontmatter");
    let rid = isDict(front) ? dget(front, "rubric_id") : null;
    const file = at(e, "file");
    if (!isStr(file)) throw new PyTypeError(`expected str, bytes or os.PathLike object, not ${pyTypeName(file)}`);
    const stem = splitextRoot(osPath.basename(file));
    const names = new Set<string>();
    for (const n of [rubricName(rid), rubricName(stem)]) if (n !== null) names.add(n);
    if (!isStr(rid) || !strip(rid)) rid = stem;
    out.push([pyDict({ rubric_id: rid, sha256: at(e, "sha256") }), names]);
  }
  return out;
}

function intersects(a: Set<string>, b: Set<string>): boolean {
  for (const x of a) if (b.has(x)) return true;
  return false;
}

/** A case's template_id; null for a list or a mapping, which names no template. */
function templateOf(case_: Dict): JsonValue {
  const id = dget(case_, "template_id");
  return Array.isArray(id) || isDict(id) ? null : id;
}

/** seal_listing: what the seal covers, by id and hash: never a field's value.
 *
 * A rubric is sealed like a template (#145) when only sealed cases pin it, or when its id is `ho-` + an opaque token
 * (a rubric id takes no `_`) and no training case pins it. A rubric a training case pins is never sealed -- the
 * training review reads it anyway -- and is named under mixed_rubrics when a sealed case pins it too or its id is
 * `ho-`. */
export function sealListing(cases: Dict[], templates: JsonValue, rubrics: JsonValue = null): Dict {
  const sealed = sortedStrs(cases.filter((c) => isSealed(c)).map((c) => at(c, "id") as string));
  const byId = new PyDict<Dict>();
  for (const c of cases) byId.set(at(c, "id") as string, c);
  const sealedTids = new PySet();
  for (const i of sealed) sealedTids.add(templateOf(byId.get(i) as Dict));
  const trainingTids = new PySet();
  for (const c of cases) if (!isSealed(c)) trainingTids.add(templateOf(c));
  const sealedRids = new Set<string>();
  for (const i of sealed) for (const r of rubricPins(byId.get(i) as Dict)) sealedRids.add(r);
  const trainingRids = new Set<string>();
  for (const c of cases) if (!isSealed(c)) for (const r of rubricPins(c)) trainingRids.add(r);
  const sealedTemplates = templateIds(templates).filter((t) => {
    const tid = at(t, "template_id");
    return startswith(tid, SEALED_TEMPLATE_PREFIX) || sealedTids.has(tid);
  });
  const rubricRows: [Dict, Set<string>, boolean][] = rubricIds(rubrics).map(([entry, names]) => [
    entry,
    names,
    [...names].some((n) => n.startsWith(SEALED_RUBRIC_PREFIX)),
  ]);
  const listed = new PySet();
  for (const e of pyList(templates)) listed.add(at(e, "template_id"));
  const missing: string[] = [];
  for (const t of sealedTids) if (isStr(t) && strip(t) && !listed.has(t)) missing.push(t);
  return pyDict({
    sealed_cases: sealed.map((i) => pyDict({ id: i, sha256: sha256Of(byId.get(i)) })),
    sealed_templates: sealedTemplates,
    // A template that realizes a sealed case and a training one: the training case's review shows what the sealed
    // one was built from.
    mixed_templates: sortedStrs(
      sealedTemplates.filter((t) => trainingTids.has(at(t, "template_id"))).map((t) => at(t, "template_id") as string),
    ),
    // A sealed case's template that no listed file holds (#133): the file sits outside the seal, or is gone. A
    // one-off's null is none.
    missing_templates: sortedStrs(missing),
    sealed_rubrics: rubricRows
      .filter(([, names, opaque]) => (opaque || intersects(names, sealedRids)) && !intersects(names, trainingRids))
      .map(([entry]) => entry),
    mixed_rubrics: sortedStrs(
      rubricRows
        .filter(([, names, opaque]) => (opaque || intersects(names, sealedRids)) && intersects(names, trainingRids))
        .map(([entry]) => at(entry, "rubric_id") as string),
    ),
  });
}

/** `x.startswith(prefix)` where Python would raise AttributeError on a value that is not a str. */
function startswith(x: JsonValue, prefix: string): boolean {
  if (!isStr(x)) throw new PyAttributeError(`'${pyTypeName(x)}' object has no attribute 'startswith'`);
  return x.startsWith(prefix);
}

/** ledger_lines: (paths, looks) over the default ledger and any --holdout-ledger: an override can only add a file to
 * read, never hide the default one. */
export function ledgerLines(stateDir: string, ledgers: readonly string[]): [string[], number] {
  const paths: string[] = [];
  let looks = 0;
  for (const ledger of ledgers) {
    const path = osPath.isabs(ledger) ? ledger : osPath.join(stateDir, ledger);
    if (!path.endsWith(".jsonl")) die(`--holdout-ledger must be a .jsonl file (got ${pyRepr(ledger)})`);
    if (paths.includes(path)) continue;
    paths.push(path);
    if (osPath.exists(path)) {
      // Every non-blank line is a look, malformed or not: the runner counts lines the same way, and a line nobody
      // can parse is still a look.
      looks += splitlines(loadText(path) as string).filter((line) => strip(line)).length;
    }
  }
  return [paths, looks];
}

/** holdout_runs: run ids under reports/ that touched the seal at this dataset_version, or saw exactly `sealed` at another
 * one (a training edit bumps it and leaves the seal as it was, #319).
 *
 * A second witness beside the ledger: a holdout run's manifest records the dataset_version, and a reseal bumps it,
 * so a holdout run at the current version is a look at this seal even if a ledger was lost or moved. A manifest that
 * cannot be read is counted, not skipped. */
export function holdoutRuns(stateDir: string, datasetVersion: JsonValue, sealed: readonly SealedCase[]): string[] {
  const reports = osPath.join(stateDir, "reports");
  const found: string[] = [];
  if (!osPath.isdir(reports)) return found;
  for (const name of sortedStrs(readdirSync(reports))) {
    const path = osPath.join(reports, name, "manifest.yaml");
    if (!osPath.isfile(path)) continue;
    let manifest: JsonValue;
    try {
      manifest = loadsStrict(loadText(path) as string);
    } catch (e) {
      if (!(e instanceof BadJSON)) throw e;
      found.push(name);
      continue;
    }
    const looked =
      isDict(manifest) && (pyEq(dget(manifest, "mode"), "holdout") || pyEq(dget(manifest, "selecting_split"), "holdout"));
    if (!isDict(manifest)) {
      found.push(name);
      continue;
    }
    const version = dget(manifest, "dataset_version");
    if (looked && (pyEq(version, datasetVersion) || version === null || sameSeal(sealOfRun(manifest), sealed))) {
      found.push(name);
    }
  }
  return found;
}

// -- the transformation -------------------------------------------------------------------------------------------

/** load_transformation. */
export function loadTransformation(source: string): [Dict, string[]] {
  const text = lstrip(source).startsWith("{") ? source : (loadText(source) as string);
  let spec: JsonValue = null;
  try {
    spec = loadsStrict(text);
  } catch (e) {
    if (!(e instanceof BadJSON)) throw e;
    die(`bad input: --transformation: ${e.message}`);
  }
  if (!isDict(spec)) die("bad input: --transformation must be a JSON object");
  const s: Dict = spec;
  const op = dget(s, "op");
  // `op not in OPERANDS`: a dict lookup, so a list or dict op is unhashable (TypeError).
  if (Array.isArray(op) || isDict(op)) throw new PyTypeError(`unhashable type: '${pyTypeName(op)}'`);
  if (!isStr(op) || !OPERANDS.has(op)) {
    die(`bad input: --transformation op ${pyRepr(op)} is not one of ` + [...OPERANDS.keys()].join(", "));
  }
  const operands = OPERANDS.get(op) as readonly string[];
  const allowed = new Set<string>(["statement", "op", "path", ...operands]);
  const extra = sortedStrs(dictKeys(s).filter((k) => !allowed.has(k)));
  if (extra.length > 0) die(`bad input: --transformation: ${op} takes no ${extra.join(", ")}`);
  const missing = operands.filter((k) => !s.has(k));
  if (missing.length > 0) die(`bad input: --transformation: ${op} needs ${missing.join(", ")}`);
  const statement = dget(s, "statement");
  if (!isStr(statement) || !strip(statement)) {
    die("bad input: --transformation needs a `statement`: what is wrong " + "and why, stated without holdout content");
  }
  const path = dget(s, "path");
  const keys = isStr(path) ? strSplit(path, ".") : path;
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every((k) => isStr(k) && k)) {
    die("bad input: --transformation path must be a dotted string or a " + "list of keys");
  }
  const ks = keys as string[];
  if (ks[0] !== "expect" || ks.length < 2) {
    die(
      `refused: path ${pyRepr(path)} is outside expect.*: a pre-look fix ` +
        "changes a sealed case's checks, never its input or anything " +
        "else",
    );
  }
  if ((op === "replace_item" || op === "set") && pyEq(at(s, "from"), at(s, "to"))) {
    die("bad input: --transformation: `from` and `to` are equal");
  }
  return [s, ks];
}

/** parent_of. */
export function parentOf(case_: JsonValue, keys: readonly string[]): Dict | null {
  let node: JsonValue = case_;
  for (const key of keys.slice(0, -1)) node = isDict(node) ? dget(node, key) : null;
  return isDict(node) ? node : null;
}

/** apply: a transformed deep copy of `case` (equal to it when the op does not match). */
export function apply(spec: Dict, keys: readonly string[], case_: Dict): Dict {
  const out = deepcopy(case_);
  const parent = parentOf(out, keys);
  const key = keys[keys.length - 1] as string;
  if (parent === null || !parent.has(key)) return out;
  const op = at(spec, "op");
  const value = parent.get(key) as JsonValue;
  if (op === "replace_item" && Array.isArray(value)) {
    parent.set(
      key,
      value.map((item) => (pyEq(item, at(spec, "from")) ? at(spec, "to") : item)),
    );
  } else if (op === "remove_item" && Array.isArray(value)) {
    parent.set(
      key,
      value.filter((item) => !pyEq(item, at(spec, "value"))),
    );
  } else if (op === "set" && pyEq(value, at(spec, "from"))) {
    parent.set(key, at(spec, "to"));
  } else if (op === "delete" && pyEq(value, at(spec, "from"))) {
    parent.delete(key);
  }
  return out;
}

/** shows_fixed_form: the motivating case shows the fixed form AND the shape the fix acts on: a non-empty list where an
 * item was replaced or removed, the key itself where a value was set, the enclosing mapping where a key was deleted.
 * That is as far as a post-state can go; that the training case was edited by hand in its review is the approver's
 * word, recorded. */
export function showsFixedForm(spec: Dict, keys: readonly string[], case_: Dict): boolean {
  const parent = parentOf(case_, keys);
  if (parent === null) return false;
  const key = keys[keys.length - 1] as string;
  const op = at(spec, "op");
  const present = parent.has(key);
  const value = get(parent, key);
  if (op === "replace_item") {
    return Array.isArray(value) && pyIn(at(spec, "to"), value) && !pyIn(at(spec, "from"), value);
  }
  if (op === "remove_item") {
    return Array.isArray(value) && value.length > 0 && !pyIn(at(spec, "value"), value);
  }
  if (op === "set") return present && pyEq(value, at(spec, "to"));
  return !present && parent.size > 0;
}

/** check_motivation. */
export function checkMotivation(cases: Dict[], caseId: string, spec: Dict, keys: readonly string[]): void {
  const case_ = cases.find((c) => pyEq(dget(c, "id"), caseId)) ?? null;
  if (case_ === null) die(`refused: --motivated-by ${pyRepr(caseId)} is not a case in the suite`);
  if (isSealed(case_)) { // a mistyped `split` too: its case is never read as a training one
    die(`refused: --motivated-by ${pyRepr(caseId)} is sealed; the fix must ` + "come from a training case");
  }
  const review = dget(case_, "review");
  if (!(isDict(review) && pyEq(dget(review, "status"), "accepted"))) {
    die(
      `refused: --motivated-by ${pyRepr(caseId)} is not accepted: the fix ` +
        "must already be on a case a human reviewed",
    );
  }
  if (!pyEq(apply(spec, keys, case_), case_) || !showsFixedForm(spec, keys, case_)) {
    die(
      `refused: ${pyRepr(caseId)} does not already carry this fix: apply ` +
        "it to the training case by hand in its review, then re-run",
    );
  }
}

// -- writing ------------------------------------------------------------------------------------------------------

const VERSION_LINE = compile(String.raw`(?m)^dataset_version:[ \t]*(\d+)([ \t]*(#.*)?)$`);
const PRELOOK_HEAD = compile(String.raw`(?m)^prelook_fixes:[ \t]*(\[\])?[ \t]*$`);

/** bump_manifest_text: dataset.yaml with dataset_version + 1 and `entries` appended under `prelook_fixes:`, edited
 * as text (no YAML writer here). Anything this cannot place with certainty is a refusal; convert_suite.ts re-reads
 * the result either way. */
export function bumpManifestText(text: string, oldVersion: JsonValue, entries: readonly Dict[]): string {
  const next = plusOne(oldVersion);
  const found = VERSION_LINE.findall(text);
  if (found.length === 1) {
    text = VERSION_LINE.sub((m: Match) => `dataset_version: ${next}${m.group(2) ?? ""}`, text);
  } else if (found.length === 0 && !search(String.raw`(?m)^(dataset_)?version:`, text)) {
    text = `dataset_version: ${next}\n` + text;
  } else {
    die(
      "refused: datasets/dataset.yaml's dataset_version is not one " +
        "plain `dataset_version: <int>` line; set it so, then re-run",
    );
  }
  const itemsText = entries.map((e) => "  - " + dumps(e, { ensureAscii: false, sortKeys: true }) + "\n").join("");
  if (!text.endsWith("\n")) text += "\n";
  const heads = [...PRELOOK_HEAD.finditer(text)];
  if (heads.length === 0) return text + "prelook_fixes:\n" + itemsText;
  if (heads.length > 1) die("refused: datasets/dataset.yaml has two prelook_fixes keys");
  const match = heads[0] as Match;
  const after = cpSlice(text, match.end() + 1);
  // The block runs to the next line that starts at column 0 with a key.
  const stop = search(String.raw`(?m)^(?=[^\s#-])`, after);
  let block = stop ? cpSlice(after, 0, stop.start()) : after;
  const rest = stop ? cpSlice(after, stop.start()) : "";
  if (match.group(1) && strip(block)) {
    die("refused: datasets/dataset.yaml's prelook_fixes is not a list " + "this script wrote");
  }
  block = strip(block) ? rstrip(block, "\n") + "\n" : "";
  return cpSlice(text, 0, match.start()) + "prelook_fixes:\n" + block + itemsText + rest;
}

const EXPECT_BLOCK = compile(String.raw`(?m)^expect:[^\n]*\n(?:(?:[ \t]+[^\n]*|[ \t]*)\n)*`);

/** case_file_text: the case file with only its top-level `expect:` block replaced (as one JSON flow mapping, which
 * is YAML), so a diff of a sealed file shows the check that changed and never its input. None when that block cannot
 * be found exactly once: the fix is then refused, never a whole-file rewrite. */
export function caseFileText(text: string, fixed: Dict): string | null {
  const blocks = [...EXPECT_BLOCK.finditer(text.endsWith("\n") ? text : text + "\n")];
  if (blocks.length !== 1) return null;
  text = text.endsWith("\n") ? text : text + "\n";
  const m = blocks[0] as Match;
  const line = "expect: " + dumps(at(fixed, "expect"), { ensureAscii: false }) + "\n";
  // Blank lines the block swallowed at its end stay where they were.
  const whole = m.group();
  const tail = cpSlice(whole, cpLen(rstrip(whole, "\n")) + 1);
  return cpSlice(text, 0, m.start()) + line + tail + cpSlice(text, m.end());
}

/** Hold SIGINT, SIGTERM and SIGHUP (those not ignored at start) until the returned release is called. With no
 * listener Bun ends the process at a signal, between two writes, with no exception to restore on (#246). A held one
 * is dropped: this script is synchronous, so a listener never runs before it exits. */
export function holdSignals(): () => void {
  const held = (): void => undefined;
  for (const name of SIGNALS_CAUGHT_AT_START) process.on(name, held);
  return () => {
    for (const name of SIGNALS_CAUGHT_AT_START) process.off(name, held);
  };
}

/** A file as it was before the write: its bytes and its permission bits (null: there was none). */
export type SavedFile = { bytes: Uint8Array; mode: number } | null;

/** The file at `full` as it is now. */
function saveFile(full: string): SavedFile {
  if (!osPath.exists(full)) return null;
  return { bytes: readFileSync(full), mode: statSync(full).mode & 0o7777 };
}

/** Put `full` back byte for byte with its mode (#246: re-serialised text lost CRLF, and the umask set the mode),
 * through a temporary file and a rename, as atomic_write. The mode is set after the write: a write by a non-root
 * user clears the setuid bit, so a chmod before it lost 04644 (the #252 verify). A short write is written on until
 * every byte is down or the write fails (the #252 final review: under a file-size limit one unchecked write put back
 * 1024 of 4300 bytes and said "restored"); a failed put-back removes its temporary file and leaves `full` as it was. */
function putBack(full: string, saved: { bytes: Uint8Array; mode: number }): void {
  const tmp = `${full}.tmp.${process.pid}`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    try {
      let off = 0;
      while (off < saved.bytes.length) off += writeSync(fd, saved.bytes, off, saved.bytes.length - off);
      fchmodSync(fd, saved.mode);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, full);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // already gone, or as unwritable as the write that failed; the caller reports `full`
    }
    throw e;
  }
}

/** write_all: write every (path, text); return each file as it was (null = new file). Anything that goes wrong in the
 * window restores what was written before it (#246): an OSError exits 2, anything else is raised again after the
 * restore. A sealed case must never be left changed without its record. Signals are held meanwhile. */
export function writeAll(stateDir: string, writes: Iterable<readonly [string, string]>): Map<string, SavedFile> {
  const saved = new Map<string, SavedFile>();
  const release = holdSignals();
  let current: string | null = null;
  try {
    for (const [path, text] of writes) {
      current = path;
      const full = osPath.join(stateDir, path);
      const old = saveFile(full);
      atomicWrite(full, text);
      saved.set(full, old);
      current = null;
    }
  } catch (e) {
    if (current !== null) {
      const withTmp = `${osPath.join(stateDir, current)}.tmp.${process.pid}`;
      try {
        if (osPath.exists(withTmp)) unlinkSync(withTmp);
      } catch (e2) {
        if (!isOsError(e2)) throw e2;
      }
    }
    const problems = restore(saved);
    const restored =
      problems.length === 0
        ? "every file was restored"
        : "COULD NOT RESTORE " + problems.join(", ") + " -- restore them from git before anything else";
    if (current === null || !isOsError(e)) {
      printStderr(`prelook_fix: the write was interrupted; ${restored}`);
      throw e;
    }
    die(`refused: cannot write ${current} (${strerrorOf(e)}); ${restored}`);
  } finally {
    release();
  }
  return saved;
}

/** restore: put back every saved file, bytes and mode; the paths that could not be restored. Signals are held
 * meanwhile. */
export function restore(saved: Map<string, SavedFile>): string[] {
  const problems: string[] = [];
  const release = holdSignals();
  try {
    for (const [full, old] of saved) {
      try {
        if (old === null) {
          if (osPath.exists(full)) unlinkSync(full);
        } else {
          putBack(full, old);
        }
      } catch (e) {
        if (!isOsError(e)) throw e;
        problems.push(full);
      }
    }
  } finally {
    release();
  }
  return problems;
}

/** One --apply at a time per dataset (#253): two at once interleaved, and the first one's restore put back the
 * dataset.yaml it had saved before the second ran, leaving the second's sealed case changed without its record. An
 * exclusive flock(2) on the datasets/ directory itself (no lock file is left in the app's tree, and a read-only
 * datasets/ still locks), LOCK_NB: held elsewhere is a refusal, exit 2, before the suite is read or anything is
 * written. The fd is returned for main to close; null on Windows, where Python's fcntl takes no lock either. */
export function lockDataset(stateDir: string): number | null {
  const libc = lockLibc("prelook_fix");
  if (libc === null) return null;
  const dir = osPath.join(stateDir, "datasets");
  let fd: number;
  try {
    // O_DIRECTORY: a datasets/ that is not a directory (a FIFO would block the open) is ENOTDIR, refused.
    fd = openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  } catch (e) {
    if (isOsError(e)) die(`refused: cannot lock ${dir} (${strerrorOf(e)}); nothing was written`);
    throw e;
  }
  try {
    flock(libc, fd, LOCK_EX | LOCK_NB);
  } catch (e) {
    closeSync(fd);
    if (e instanceof FlockError && e.errno === EWOULDBLOCK) die(BUSY);
    if (e instanceof FlockError) die(`refused: cannot lock ${dir} (${e.strerror}); nothing was written`);
    throw e;
  }
  return fd;
}

/** A dict without its `expect` key (a comprehension over items(), in order). */
function withoutExpect(d: Dict): Dict {
  return new PyDict(items(d).filter(([k]) => k !== "expect"));
}

/** print(json.dumps(obj, indent=2[, ensure_ascii=False])). */
function printJson(obj: unknown, ensureAscii: boolean): void {
  printStdout(dumps(obj, { indent: 2, ensureAscii }));
}

const DESCRIPTION =
  "Apply a recorded pre-look fix to a sealed holdout " +
  "(expect.* only, before its first look), or --list the " +
  "seal by id and hash. Prints ids and hashes, never case " +
  "text.";

export function main(argv: string[]): number {
  const ap: ArgumentParser = new ArgumentParser({ description: DESCRIPTION });
  addVersionFlag(ap);
  ap.addArgument("state_dir", { help: "the state location, e.g. <app>/.evalup" });
  ap.addArgument("--list", {
    action: "store_true",
    help: "list the sealed cases, templates and rubrics by id and " + "sha256, and the ledger's line count; change nothing",
  });
  ap.addArgument("--transformation", {
    metavar: "FILE|JSON",
    help: "the fix: a JSON object (see the module docstring)",
  });
  ap.addArgument("--motivated-by", {
    metavar: "CASE_ID",
    help: "the accepted training case that already carries " + "the fix",
  });
  ap.addArgument("--apply", { action: "store_true", help: "write the fix (default: a dry run)" });
  ap.addArgument("--approved-by", {
    metavar: "NAME",
    help: "the human who approved the fix (required with " + "--apply)",
  });
  ap.addArgument("--holdout-ledger", {
    default: DEFAULT_LEDGER,
    help: "the run plan's paths.holdout_ledger, relative to " + `state_dir; read in addition to ${DEFAULT_LEDGER}`,
  });
  const a = ap.parseArgs(argv);
  const stateDir = a["state_dir"] as string;
  const list = a["list"] as boolean;
  const transformation = (a["transformation"] as string | null) ?? null;
  const motivatedBy = (a["motivated_by"] as string | null) ?? null;
  const doApply = a["apply"] as boolean;
  const approvedBy = (a["approved_by"] as string | null) ?? null;
  const holdoutLedger = a["holdout_ledger"] as string;

  if (!osPath.isdir(stateDir)) die(`bad input: ${stateDir}: not a directory`);
  const link = linkRefusal(stateDir, "datasets");
  if (link !== null) die(link);
  const ledgers = [DEFAULT_LEDGER, holdoutLedger];
  const [ledgerPaths, looks] = ledgerLines(stateDir, ledgers);
  if (list) {
    if (transformation || doApply) {
      ap.error("--list changes nothing: it takes no --transformation " + "or --apply");
    }
    const doc = convert(stateDir);
    const cases = suiteCases(doc);
    const templates = at(convert(stateDir, "--templates"), "templates");
    const listing = sealListing(cases, templates, dget(doc, "rubrics"));
    const version = dget(orDict(dget(doc, "manifest")), "dataset_version", 1);
    const out = pyDict<unknown>({ ledger_lines: looks, holdout_runs: holdoutRuns(stateDir, version, sealedCases(cases)) });
    for (const [k, v] of items(listing)) out.set(k, v);
    const missingTemplates = listing.get("missing_templates") as JsonValue[];
    if (missingTemplates.length > 0) {
      out.set(
        "error",
        `${missingTemplates.length} sealed case ` +
          "template(s) have no listed template file (see " +
          "missing_templates): wherever that file is, its oracle and " +
          "tuples are outside the seal. Move it to " +
          "datasets/templates/<template_id>.yaml without opening it",
      );
    }
    printJson(out, true);
    if (out.has("error")) return 2;
    return 0;
  }
  if (!transformation || !motivatedBy) {
    ap.error("--transformation and --motivated-by are required (or " + "--list)");
  }
  if (doApply && !strip(approvedBy ?? "")) {
    ap.error("--apply needs --approved-by: the human who approved the fix");
  }
  // Both reach dataset.yaml's record, written last: text UTF-8 cannot encode is refused before the first write.
  if (!motivatedBy.isWellFormed()) ap.error("--motivated-by is not valid text (a lone surrogate)");
  if (doApply && !(approvedBy as string).isWellFormed()) ap.error("--approved-by is not valid text (a lone surrogate)");
  const [spec, keys] = loadTransformation(transformation);
  // #253: an apply holds the dataset's lock from before it reads the suite until its re-read or restore is over (the
  // process's exit lets go of it on any path main does not return by: die, a raise, a signal). A dry run writes
  // nothing and takes none.
  const lock = doApply ? lockDataset(stateDir) : null;
  try {
    // The ledger is read again under the lock, so everything the apply decides on is read while it is held.
    const [lockedPaths, lockedLooks] = doApply ? ledgerLines(stateDir, ledgers) : [ledgerPaths, looks];
    return fixSuite(stateDir, spec, keys, motivatedBy, doApply, approvedBy, lockedPaths, lockedLooks);
  } finally {
    if (lock !== null) closeSync(lock);
  }
}

/** The rest of main for a fix (dry run or --apply), under the dataset's lock when applying. */
function fixSuite(
  stateDir: string,
  spec: Dict,
  keys: string[],
  motivatedBy: string,
  doApply: boolean,
  approvedBy: string | null,
  ledgerPaths: string[],
  looks: number,
): number {
  if (looks) {
    die(
      `refused: the holdout ledger (${ledgerPaths.join(", ")}) has ` +
        `${looks} line(s): this seal has been looked at (a noise-pair ` +
        "run counts), so a pre-look fix is no longer possible. The path " +
        "is `analyze --unseal` and a reseal",
    );
  }

  const doc = convert(stateDir);
  const cases = suiteCases(doc);
  const sources = orDict(dget(doc, "sources"));
  const manifest = orDict(dget(doc, "manifest"));
  const oldVersion = dget(manifest, "dataset_version", 1);
  if (!isInt(oldVersion)) die("refused: datasets/dataset.yaml's dataset_version is not an int");
  const runs = holdoutRuns(stateDir, oldVersion, sealedCases(cases));
  if (runs.length > 0) {
    die(
      `refused: reports/ holds ${runs.length} holdout run(s) at ` +
        `dataset_version ${pyRepr(oldVersion)} or of the same sealed cases (${runs.join(", ")}): this seal ` +
        "has been looked at even though the ledger is empty. The path " +
        "is `analyze --unseal` and a reseal",
    );
  }
  checkMotivation(cases, motivatedBy, spec, keys);
  const date = strftime(utcNow(), "%Y-%m-%d");

  const changed: [Dict, Dict][] = [];
  for (const case_ of cases) {
    const fixed = apply(spec, keys, case_);
    if (pyEq(fixed, case_)) continue;
    // By construction only expect.* moved; checked anyway, since this is the promise the whole path rests on.
    if (!pyEq(withoutExpect(fixed), withoutExpect(case_))) {
      die(`internal: the fix touched ${pyRepr(dget(case_, "id"))} outside expect`);
    }
    if (!pyIn(dget(case_, "id"), sources)) die(`refused: case ${pyRepr(dget(case_, "id"))} has no source file`);
    changed.push([case_, fixed]);
  }
  const listing = sealListing(cases, at(convert(stateDir, "--templates"), "templates"), dget(doc, "rubrics"));
  const rows = changed.map(([c, f]) =>
    pyDict<unknown>({ id: at(c, "id"), sealed: isSealed(c), old_sha256: sha256Of(c), new_sha256: sha256Of(f) }),
  );
  const out = pyDict<unknown>({
    applied: false,
    ledger_lines: 0,
    transformation: spec,
    motivated_by: motivatedBy,
    changed: rows,
    sealed_changed: rows.filter((r) => r.get("sealed") === true).length,
    sealed_templates: listing.get("sealed_templates"),
    mixed_templates: listing.get("mixed_templates"),
    sealed_rubrics: listing.get("sealed_rubrics"),
    mixed_rubrics: listing.get("mixed_rubrics"),
    dataset_version: pyDict<unknown>({ from: oldVersion, to: rows.length > 0 ? plusOne(oldVersion) : oldVersion }),
  });
  if (rows.length === 0) {
    out.set("note", "no case matches: nothing to change");
    printJson(out, false);
    return 0;
  }
  if (!doApply) {
    out.set("note", "dry run: pass --apply --approved-by <name> to write");
    printJson(out, false);
    return 0;
  }

  const approver = strip(approvedBy as string);
  const entries = rows.map((r) =>
    pyDict({
      case_id: r.get("id") as JsonValue,
      old_sha256: r.get("old_sha256") as JsonValue,
      new_sha256: r.get("new_sha256") as JsonValue,
      date,
      approved_by: approver,
      transformation: spec,
      motivated_by: motivatedBy,
      dataset_version: plusOne(oldVersion),
    }),
  );
  const manifestFull = osPath.join(stateDir, MANIFEST);
  const manifestText = osPath.exists(manifestFull) ? (loadText(manifestFull) as string) : "schema_version: 1\n";
  const writes: [string, string][] = [];
  for (const [c, f] of changed) {
    const source = at(sources, at(c, "id") as string);
    if (!isStr(source)) throw new PyTypeError(`expected str, bytes or os.PathLike object, not ${pyTypeName(source)}`);
    const text = caseFileText(loadText(osPath.join(stateDir, source)) as string, f);
    if (text === null) {
      die(
        `refused: case ${pyRepr(at(c, "id"))}'s file has no single top-level ` +
          "`expect:` block to replace; nothing was written",
      );
    }
    writes.push([source, text]);
  }
  writes.push([MANIFEST, bumpManifestText(manifestText, oldVersion, entries)]);
  const expected = new PyDict<JsonValue, PyKey>();
  for (const c of cases) expected.set(at(c, "id") as string, sha256Of(c));
  for (const r of rows) expected.set(r.get("id") as string, r.get("new_sha256") as string);
  const prior = orList(dget(manifest, "prelook_fixes"));
  for (const [path, text] of writes) {
    if (!text.isWellFormed()) {
      die(`refused: the text for ${path} has a lone surrogate UTF-8 cannot encode; nothing was written`);
    }
  }
  // Signals stay held from the first write through the re-read and any restore (the #252 final review: a SIGTERM
  // between writeAll's return and the re-read left a sealed case changed with an unreadable record), and anything the
  // re-read raises restores first.
  const releaseAll = holdSignals();
  try {
    const saved = writeAll(stateDir, writes);
    let problem: string | null = null;
    try {
      const proc = runConvertSuite([stateDir]);
      if (proc.returncode !== 0) {
        problem = "evalup convert-suite refused the rewritten files";
      } else {
        const after = loadsStrict(proc.stdout);
        const got = new PyDict<JsonValue, PyKey>();
        for (const c of pyList(at(after, "cases"))) got.set(dget(c, "id") as PyKey, sha256Of(c));
        const meta = orDict(dget(after, "manifest"));
        if (!pyEq(got, expected)) {
          problem = "a re-read case hash differs from the computed one";
        } else if (!pyEq(dget(meta, "dataset_version"), plusOne(oldVersion))) {
          problem = "dataset.yaml's dataset_version did not re-read";
        } else if (!pyEq(dget(meta, "prelook_fixes"), [...pyList(prior), ...entries])) {
          problem = "dataset.yaml's prelook_fixes did not re-read";
        }
      }
    } catch (e) {
      const failed = restore(saved);
      printStderr(
        "prelook_fix: the re-read failed; " +
          (failed.length === 0 ? "every file was restored" : "COULD NOT RESTORE " + failed.join(", ")),
      );
      throw e;
    }
    if (problem) {
      const failed = restore(saved);
      die(
        `refused: ${problem}; ` +
          (failed.length === 0 ? "every file was restored" : "COULD NOT RESTORE " + failed.join(", ")),
      );
    }
  } finally {
    releaseAll();
  }
  out.set("applied", true);
  out.set("approved_by", approver);
  out.set("date", date);
  out.set("next", "convert and validate (run/SKILL.md SS1), then re-pin: " + "the baseline is on the old dataset_version");
  printJson(out, false);
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
