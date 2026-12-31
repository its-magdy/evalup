// Write optimize's seal record, reports/holdout-seal.json (#143): a 1:1 port of seal_record.py
// (docs/ts-port-handoff.md, stage 2b-C). The Python module's docstring is the documentation (and its --help text);
// each function here names its Python twin.
//
// Where the port differs in form, not in result:
//   - die() exits at once, where Python's SystemExit runs the `finally` blocks on its way out; write_atomic
//     therefore closes and removes its temp file before it dies.
//   - tempfile.mkstemp is written out, as write_artifact.ts does: the same prefix, directory, flags (O_EXCL,
//     O_NOFOLLOW) and mode 0600.
//   - A version read from a file is an int of any size (_pyjson gives a bigint past 2^53 - 1); comparisons and
//     max() over them go through intLess/intMax, which order a number and a bigint as Python's ints.
import { createHash, randomInt } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fsyncSync,
  ftruncateSync,
  linkSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  BadJSON,
  NEW_PAIR,
  SCHEMA_VERSION,
  RESEAL_HINT,
  SCORING_VERSION,
  addVersionFlag,
  cannotResume,
  die,
  loadObject,
  loadText,
  ledgerRefusal,
  linkRefusal,
  loadsStrict,
  readManifest,
  runManifest,
  writeStderr,
  osErrorStr,
  osPath,
  printStdout,
  scoringAge,
} from "./_common.ts";
import { FlockError, LOCK_EX, flock, lockLibc } from "./_flock.ts";
import { LOOKS_PER_SEAL, type SealedCase, earnsFreshLooks, howToRenew, readLedger, sameSeal as sameSealedCases, sealLooks, sealOfRun,
  sealSha256, sealedCases, whyReused, withLedgerLock } from "./_seal.ts";
import { convert, suiteCases } from "./prelook_fix.ts";
import {
  type JsonValue,
  PyDict,
  type PyKey,
  PyTypeError,
  PyValueError,
  dumps,
  get,
  isDict,
  isInt,
  items,
  pyEq,
  pyTypeName,
  values,
} from "./_pyjson.ts";
import { pyIntFromStr } from "./_pynum.ts";
import { compile, escape as reEscape } from "./_pyre.ts";
import { casefold, compareCodePoints, pyRepr, pyStr, utf8Encode } from "./_pystr.ts";

export const NAME = "holdout-seal.json";
const VERDICTS = "verdicts_for_stats.jsonl";
const DEFAULT_LEDGER = osPath.join("datasets", "holdout-looks.jsonl");
const DATASET_YAML = osPath.join("datasets", "dataset.yaml");
const VERSIONS = ["dataset_version", "scoring_version", "k"] as const;

type Int = number | bigint;

/** is_int (named apart from _pyjson's isInt, which it calls). */
function isIntValue(value: unknown): value is Int {
  return isInt(value);
}

/** a < b over Python ints. */
function intLess(a: Int, b: Int): boolean {
  return a < b;
}

/** max() over Python ints: the first of the largest. */
function intMax(xs: readonly Int[]): Int {
  let best = xs[0] as Int;
  for (const x of xs.slice(1)) if (intLess(best, x)) best = x;
  return best;
}

/** str(OSError) with no filename, or with two (`'a' -> 'b'`, as os.link and os.replace word it). */
function osErrorText(e: unknown, filename: string | null, filename2: string | null = null): string {
  if (filename === null) {
    const marker = "\u0000";
    const withName = osErrorStr(e, marker);
    const suffix = `: ${pyRepr(marker)}`;
    return withName.endsWith(suffix) ? withName.slice(0, -suffix.length) : withName;
  }
  const text = osErrorStr(e, filename);
  return filename2 === null || !text.startsWith("[Errno ") ? text : `${text} -> ${pyRepr(filename2)}`;
}

/** {key: d.get(key) for key in VERSIONS}. */
function versionsOf(d: PyDict): PyDict {
  return new PyDict<JsonValue>(VERSIONS.map((key) => [key, get(d, key)]));
}

/** A finished holdout run, as the record meets it. */
interface Run {
  id: string;
  versions: PyDict;
  cases: SealedCase[];
  startedAt: JsonValue;
  reports: string;
}

/** Are `cases` the sealed cases `record`'s runs saw? A training edit bumps dataset_version and leaves them alone (#319),
 * so the version speaks only where one side does not list its cases. */
export function sameCases(record: PyDict, reports: string, cases: SealedCase[], dataset: JsonValue): boolean {
  const [own, theirs] = [get(record, "seal_sha256"), sealSha256(cases)];
  if (typeof own === "string" && theirs !== null) return own === theirs;
  const first = firstRun(record, reports);
  const saw = first === null ? [] : sealOfRun(first);
  return saw.length > 0 && cases.length > 0 ? sameSealedCases(saw, cases) : pyEq(get(record, "dataset_version"), dataset);
}

/** The manifest of the record's first noise run, or null. */
function firstRun(record: PyDict, reports: string): PyDict | null {
  const id = (get(record, "noise_runs") as JsonValue[])[0];
  return typeof id === "string" && safeRunId(id) ? runManifest(osPath.join(reports, id)) : null;
}

/** Is this a run of a later seal than `record`'s: other sealed cases, at a later dataset_version, or begun later at the same
 * one? Then the record's own pair is no use to it, and its own first noise run replaces the record. */
function ofNextSeal(record: PyDict, run: Run): boolean {
  const [was, is] = [get(record, "dataset_version") as Int, get(run.versions, "dataset_version")];
  if (sameCases(record, run.reports, run.cases, is) || !isIntValue(is)) return false;
  if (!pyEq(was, is)) return intLess(was, is);
  const first = firstRun(record, run.reports);
  const began = first === null ? null : get(first, "started_at");
  return typeof began === "string" && typeof run.startedAt === "string" && began < run.startedAt;
}

/** The candidate looks this seal had: the record's, and those of a record it replaced with no archive between, whose
 * looks stayed spent. */
function candidateLooks(record: PyDict): number {
  const earlier = get(record, "earlier_candidate_looks");
  return (isIntValue(earlier) ? Number(earlier) : 0) + (get(record, "candidate_runs") as JsonValue[]).length;
}

/** Does `record` stand against a run of `versions`, one of another k or of an earlier seal? Only a later seal's run, or
 * any run at this scoring version beside an older one's record, starts a record of its own. */
function standsAgainst(record: PyDict, run: Run): boolean {
  return scoringAge(record) === "current" && !sameSeal(record, run) && !ofNextSeal(record, run);
}

/** What a refusal says beside a `record` that stands: what it holds and what it takes. Never a plan guessed from one
 * wrong run; `evalup optimize-plan` makes the plan, from these facts. */
function sealFacts(record: PyDict): string {
  const noise = get(record, "noise_runs") as JsonValue[];
  return `The seal record holds champion ${pyRepr(get(record, "champion_run"))}, noise runs ${pyStr(noise)} and candidate runs ` +
    `${pyStr(get(record, "candidate_runs"))}, and takes only finished runs of the same sealed cases, ` +
    `scoring_version ${pyStr(get(record, "scoring_version"))} and k = ` +
    `${pyStr(get(record, "k"))}: two noise runs, both of the unedited app, then each candidate's. ` +
    (pairWhole(record) ? "Its noise pair is whole. "
      : "Its noise pair is not whole: that comes first, with any edit reverted and the unedited app confirmed live. ") +
    "A new holdout run spends a look, so make only one this record still lacks (one that evalup wait-run can resume costs none)";
}

/** `body`, with an exclusive flock(2) on `reports` itself (no lock file) held from before the record is read until it is
 * written, so no other evalup's record is written over unseen. It waits: a holder is done in milliseconds. A directory
 * that is not there is the body's to refuse; Windows takes no lock. */
function withRecordLock<T>(reports: string, body: () => T): T {
  const libc = lockLibc("seal_record");
  if (libc === null || !osPath.isdir(reports)) return body();
  let fd: number | null = null;
  try {
    try {
      fd = openSync(reports, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
      flock(libc, fd, LOCK_EX);
    } catch (e) {
      if (e instanceof FlockError) die(`refused: cannot lock ${reports} (${e.strerror}); nothing was written`);
      if (typeof (e as { code?: unknown }).code === "string") die(`refused: cannot lock ${reports} (${osErrorStr(e, reports)}); nothing was written`);
      throw e;
    }
    return body();
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** holdout_run: (the run, the record) of a finished holdout run at this evalup's scoring version, or die saying why.
 * Every write to the record starts here, so a run of another scoring version never reaches it, and nothing is
 * written over a newer evalup's record. */
function holdoutRun(runDir: string, recordPath: string): [Run, PyDict | null] {
  if (!osPath.isdir(runDir)) die(`bad input: ${runDir}: not a directory`);
  const manifestPath = osPath.join(runDir, "manifest.yaml");
  const resultsPath = osPath.join(runDir, "results.json");
  for (const path of [manifestPath, resultsPath]) {
    if (!osPath.isfile(path)) {
      die(`not recorded: ${runDir} holds no ${osPath.basename(path)} ` + "-- a run directory is reports/<run-id>");
    }
  }
  const manifest = loadObject(manifestPath);
  const record = readRecord(recordPath);
  if (record !== null && scoringAge(record) === "newer") {
    die(`not recorded: ${recordPath} is at scoring_version ${pyStr(get(record, "scoring_version"))}, from a newer evalup ` +
      `than this one (${SCORING_VERSION}). Update evalup, then run this command again: it says what that seal still takes`);
  }
  const problems: string[] = [];
  const runId = get(manifest, "run_id");
  if (!pyEq(runId, osPath.basename(runDir))) {
    problems.push(`manifest run_id ${pyRepr(runId)} does not match the ` + "directory name");
  }
  if (get(manifest, "mode") !== "holdout") {
    problems.push(`mode is ${pyRepr(get(manifest, "mode"))}: the seal record ` + "names holdout runs only");
  }
  for (const key of VERSIONS) {
    if (!isIntValue(get(manifest, key))) {
      problems.push(`manifest ${key} is ${pyRepr(get(manifest, key))}, not ` + "an integer");
    }
  }
  const summary = get(loadObject(resultsPath), "summary");
  const status = isDict(summary) ? get(summary, "status") : null;
  const newer = scoringAge(manifest) === "newer";
  const stuck = status === "running" && !newer ? cannotResume(manifest) : null;
  if (status !== "ok") {
    problems.push(
      `results.json status is ${pyRepr(status)}, not 'ok'` +
        (stuck !== null
          ? `: the run ${stuck}` + (record !== null && scoringAge(record) === "current" ? ` ${sealFacts(record)}` : "")
          : status === "running" && !newer
            ? ": the run is still going or was cut off -- " +
              "resume it under the same id (no new look), then " +
              "record it"
            : ""),
    );
  }
  const scoring = get(manifest, "scoring_version");
  if (stuck === null && isIntValue(scoring) && !pyEq(scoring, SCORING_VERSION)) {
    problems.push(
      `the run is at scoring_version ${pyStr(scoring)} and this evalup scores at ${SCORING_VERSION}. ` +
        (newer
          ? "Update evalup, then run this command again: it says what the seal still takes"
          : "Its look stays spent. " + (record !== null && scoringAge(record) === "current"
            ? sealFacts(record) : RESEAL_HINT)),
    );
  }
  if (problems.length > 0) die("not recorded: " + problems.join(" | "));
  return [{ id: runId as string, versions: versionsOf(manifest), cases: sealOfRun(manifest), startedAt: get(manifest, "started_at"),
    reports: osPath.dirname(runDir) }, record];
}

/** read_record. */
export function readRecord(path: string): PyDict | null {
  if (!osPath.isfile(path)) return null;
  let doc: JsonValue;
  try {
    doc = loadsStrict(loadText(path) as string);
  } catch (e) {
    if (!(e instanceof BadJSON)) throw e;
    die(`bad input: ${path} is unreadable (${e.message}); move it aside, then ` + "record the noise runs again");
  }
  if (!isDict(doc) || !Array.isArray(get(doc, "noise_runs")) || !Array.isArray(get(doc, "candidate_runs"))) {
    die(`bad input: ${path} is not a seal record; move it aside, then ` + "record the noise runs again");
  }
  const odd = VERSIONS.find((key) => !isIntValue(get(doc, key)));
  if (odd !== undefined) {
    die(`bad input: ${path} is not a seal record (${odd} is ${pyRepr(get(doc, odd))}, not an integer); move it aside, then ` +
      "record this seal's runs again, the noise runs first (evalup seal-record; no new look)");
  }
  return doc;
}

const TEMP_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789_";

/** tempfile.mkstemp(prefix=prefix, dir=dir): [fd, path]. Throws the fs error, with the path it was opening. */
function mkstemp(prefix: string, dir: string): [number, string] {
  const flags =
    fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW; // Node opens every fd O_CLOEXEC itself
  let last: unknown = null;
  for (let attempt = 0; attempt < 10000; attempt++) {
    let name = "";
    for (let i = 0; i < 8; i++) name += TEMP_CHARS[randomInt(TEMP_CHARS.length)];
    const file = osPath.join(dir, prefix + name);
    try {
      return [openSync(file, flags, 0o600), file];
    } catch (e) {
      (e as { pyFilename?: string }).pyFilename = file;
      if ((e as { code?: unknown }).code === "EEXIST") {
        last = e;
        continue;
      }
      throw e;
    }
  }
  throw last;
}

/** write_atomic: replace `path` whole through a fresh mkstemp file (never an existing name, never a symlink), with
 * the mode a plain open would give it. `doc` is JSON, or bytes written as they are. With newName, an existing `path`
 * is refused instead of replaced (link never overwrites). */
function writeAtomic(path: string, doc: PyDict | Uint8Array, newName = false): void {
  let fd: number | null = null;
  let tmp: string | null = null;
  let failure: string | null = null;
  try {
    try {
      [fd, tmp] = mkstemp(".evalup-", osPath.dirname(path));
    } catch (e) {
      throw Object.assign(e as object, {
        pyText: osErrorText(e, (e as { pyFilename?: string }).pyFilename ?? osPath.dirname(path)),
      });
    }
    const bytes = doc instanceof Uint8Array ? doc : utf8Encode(dumps(doc, { indent: 2 }) + "\n");
    try {
      let off = 0;
      while (off < bytes.length) off += writeSync(fd, bytes, off);
      fsyncSync(fd);
      const owned = fd;
      fd = null;
      closeSync(owned);
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorText(e, null) });
    }
    const umask = process.umask();
    try {
      chmodSync(tmp, 0o666 & ~umask);
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorText(e, tmp) });
    }
    if (newName) {
      try {
        linkSync(tmp, path);
      } catch (e) {
        if ((e as { code?: unknown }).code === "EEXIST") {
          // Python's die() here is a SystemExit: the `except OSError` passes it, the `finally` still runs.
          throw Object.assign(e as object, { pyRefusal: `refused: ${path} already exists; it was not written` });
        }
        throw Object.assign(e as object, { pyText: osErrorText(e, tmp, path) });
      }
      try {
        unlinkSync(tmp);
      } catch (e) {
        throw Object.assign(e as object, { pyText: osErrorText(e, tmp) });
      }
    } else {
      try {
        renameSync(tmp, path);
      } catch (e) {
        throw Object.assign(e as object, { pyText: osErrorText(e, tmp, path) });
      }
    }
    tmp = null;
  } catch (e) {
    const { pyText, pyRefusal } = e as { pyText?: unknown; pyRefusal?: unknown };
    if (typeof pyRefusal === "string") failure = pyRefusal;
    else if (typeof pyText === "string") failure = `cannot write ${path}: ${pyText}`;
    else throw e;
  } finally {
    if (fd !== null) closeSync(fd);
    if (tmp !== null) {
      try {
        unlinkSync(tmp);
      } catch {
        // contextlib.suppress(OSError)
      }
    }
  }
  if (failure !== null) die(failure);
}

/** The four verdict files of a holdout decision. */
export interface DecisionFiles {
  champion: string;
  candidate: string;
  noise: readonly [string, string];
}

/** Refuse the holdout decision unless every verdict file sits in a run directory whose versions are the seal
 * record's, that record is at this evalup's scoring version, and it names each run for the part it is given (#319).
 * Returns the record's look count: its candidate runs, this one included. */
export function requireOneSeal(reports: string, given: DecisionFiles): number {
  const files = [["champion", given.champion], ["candidate", given.candidate], ["noise run", given.noise[0]],
    ["noise run", given.noise[1]]] as const;
  const path = osPath.join(reports, NAME);
  const record = readRecord(path);
  if (record === null) {
    die(`refused: ${path} does not exist, so nothing says which seal these runs measured: record them with ` +
      "`evalup seal-record noise` and `evalup seal-record candidate` first. Nothing saved");
  }
  const age = scoringAge(record);
  const problems: string[] = [];
  if (age !== "current") {
    problems.push(`${path}: scoring_version ${pyRepr(get(record, "scoring_version"))}, this evalup's is ${SCORING_VERSION}`);
  }
  const wrong: string[] = [];
  const runs: string[] = [];
  for (const [what, file] of files) {
    const runDir = osPath.dirname(osPath.realpath(file));
    const [manifest, unread] = readManifest(runDir);
    // A run of another report tree can share a recorded run's id: only this one's is the run the record names.
    const run = osPath.dirname(runDir) === osPath.realpath(reports) ? osPath.basename(runDir) : runDir;
    runs.push(run);
    if (manifest === null) {
      // A loose file, or a run directory whose manifest is lost: only the second is a run the record can name.
      if (!osPath.lexists(osPath.join(runDir, "manifest.yaml")) && osPath.dirname(runDir) !== osPath.realpath(reports)) {
        die(`refused: ${file} (${what}) has no manifest.yaml beside it, so its versions are unknown: pass ` +
          "reports/<run-id>/verdicts_for_stats.jsonl. Nothing saved");
      }
      problems.push(`${file} (${what}): the run ${unread}`);
      wrong.push(run);
      continue;
    }
    const cases = sealOfRun(manifest);
    const same = isIntValue(get(manifest, "dataset_version")) && sameCases(record, reports, cases, get(manifest, "dataset_version"));
    const off = VERSIONS.filter((key) => key === "dataset_version" ? !same && cases.length === 0
      : !isIntValue(get(manifest, key)) || !pyEq(get(manifest, key), get(record, key)));
    for (const key of off) {
      problems.push(`${file} (${what}): ${key} ${pyRepr(get(manifest, key))}, the seal record's is ${pyRepr(get(record, key))}`);
    }
    if (!same && cases.length > 0) problems.push(`${file} (${what}): its sealed cases are not the seal record's`);
    if (off.length > 0 || !same) wrong.push(run);
  }
  if (problems.length === 0) {
    requireRecordedRuns(path, record, files, runs);
    return candidateLooks(record);
  }
  die(`refused: these are not runs of one seal, so nothing was decided or saved -- ${problems.join(" | ")}. ` +
    (age === "newer" ? "The seal record is from a newer evalup than this one: update evalup, then try again."
      : age === "older" ? RESEAL_HINT : currentSealAdvice(path, record, wrong)));
}

/** Refuse unless `runs`, the runs of `files` in order, are the ones `record` names for those parts: its champion, one of
 * its candidate runs, and its two noise runs in either order. */
function requireRecordedRuns(path: string, record: PyDict, files: readonly (readonly [string, string])[],
  runs: readonly string[]): void {
  const [champion, candidate, noiseA, noiseB] = runs as [string, string, string, string];
  const pair = get(record, "noise_runs") as JsonValue[];
  if (pair.length === 2 && pyEq(pair[0], pair[1])) {
    die(`refused: the noise pair in ${path} is one run named twice (${pyRepr(pair[0])}), so nothing says how far two runs ` +
      `of the unedited app differ. Nothing decided or saved: move ${path} aside, then ${NEW_PAIR}`);
  }
  const problems = files.filter(([, file]) => osPath.basename(osPath.realpath(file)) !== VERDICTS)
    .map(([what, file]) => `${file} (${what}) is not a run's ${VERDICTS}`);
  if (!pyEq(champion, get(record, "champion_run"))) problems.push(`${pyRepr(champion)} is not its champion`);
  if (!inList(candidate, get(record, "candidate_runs"))) {
    problems.push(`${pyRepr(candidate)} is not one of its candidate runs (\`evalup seal-record candidate\` records a finished one)`);
  } else if (pyEq(candidate, get(record, "champion_run"))) {
    problems.push(`${pyRepr(candidate)} is its champion already: that candidate was kept`);
  }
  if (noiseA === noiseB) problems.push(`the noise pair is one run given twice (${pyRepr(noiseA)})`);
  for (const run of new Set([noiseA, noiseB])) {
    if (!inList(run, pair)) problems.push(`${pyRepr(run)} is not one of its noise runs`);
  }
  if (problems.length === 0) return;
  die(`refused: ${path} says which runs this decision compares, and these are not they, so nothing was decided or saved ` +
    `-- ${problems.join(" | ")}. ${PASS_ITS_RUNS}. ${sealFacts(record)}`);
}

const PASS_ITS_RUNS = "Pass this seal's champion, its two noise runs and this edit's own candidate run (another edit's " +
  "decides nothing about this one)";

/** What to pass instead of the `wrong` runs' files, when `record` is at this evalup's scoring version: its own runs, so
 * a new pair (which seal-record would refuse) is never the answer unless one of its own is bad. */
function currentSealAdvice(path: string, record: PyDict, wrong: readonly string[]): string {
  const own = [get(record, "champion_run"), ...(get(record, "noise_runs") as JsonValue[])];
  if (wrong.some((run) => inList(run, own))) {
    return `The seal record names a run that cannot be used: move ${path} aside, then ${NEW_PAIR}`;
  }
  return `${PASS_ITS_RUNS}. ${sealFacts(record)}. A run of other sealed cases belongs to another seal, which starts ` +
    "with its own noise pair, of the unedited app, at its candidate's k.";
}

/** same_seal. */
function sameSeal(doc: PyDict, run: Run): boolean {
  return (["scoring_version", "k"] as const).every((key) => pyEq(get(doc, key), get(run.versions, key))) &&
    sameCases(doc, run.reports, run.cases, get(run.versions, "dataset_version"));
}

/** What sets a run apart from the record, in words. */
function apart(doc: PyDict, run: Run): string {
  const versions = pyEq(run.versions, versionsOf(doc)) ? []
    : [`this run's ${pyStr(run.versions)} differ from the record's ${pyStr(versionsOf(doc))}`];
  return [...versions, ...(sameCases(doc, run.reports, run.cases, get(run.versions, "dataset_version")) ? []
    : ["its sealed cases are not the record's"])].join(", and ");
}

/** pair_whole. */
function pairWhole(doc: PyDict): boolean {
  const runs = get(doc, "noise_runs");
  return (Array.isArray(runs) ? runs : []).length === 2;
}

/** `x in xs` for a list read from JSON. */
function inList(x: unknown, xs: JsonValue): boolean {
  return (xs as JsonValue[]).some((y) => pyEq(y, x));
}

/** require_this_seal. */
function requireThisSeal(doc: PyDict | null, path: string, run: Run, what: string): asserts doc is PyDict {
  const { versions } = run;
  if (doc === null) {
    die(`not recorded: ${path} does not exist -- record the noise pair (\`evalup seal-record noise\`), two runs of the ` +
      `unedited app at k = ${pyStr(get(versions, "k"))}, before a ${what}`);
  }
  if (!sameSeal(doc, run)) {
    die(
      `not recorded: ${apart(doc, run)}: ` + (standsAgainst(doc, run) ? sealFacts(doc)
        : `it is another seal's record, so this seal's noise pair comes first, two runs of the unedited app at k = ${
          pyStr(get(versions, "k"))}`),
    );
  }
  if (!pairWhole(doc)) {
    die(
      `not recorded: the record holds ${(get(doc, "noise_runs") as JsonValue[]).length} noise ` +
        "run(s), not 2 -- finish the pair, on the unedited app, first",
    );
  }
}

type Outcome = [PyDict, string[], boolean];

/** cmd_noise. */
function cmdNoise(record: PyDict | null, path: string, run: Run): Outcome {
  const { id: runId, versions } = run;
  let doc = record;
  let earlier = 0;
  const notes: string[] = [];
  if (doc !== null && standsAgainst(doc, run)) {
    die(`not recorded: ${apart(doc, run)}, and it is not a ` +
      `later seal's. ${sealFacts(doc)}. To drop that seal, move ${path} aside first`);
  }
  if (doc !== null && !sameSeal(doc, run)) {
    earlier = candidateLooks(doc);
    notes.push(
      `replaced the record of another seal ` +
        `(${pyStr(versionsOf(doc))}, noise runs ` +
        `${pyStr(get(doc, "noise_runs"))})`,
    );
    doc = null;
  }
  if (doc === null) {
    doc = new PyDict<JsonValue>([["schema_version", SCHEMA_VERSION]]);
    for (const [key, value] of items(versions)) doc.set(key, value);
    const seal = sealSha256(run.cases);
    if (seal !== null) doc.set("seal_sha256", seal);
    doc.set("noise_runs", [runId]);
    doc.set("champion_run", runId);
    doc.set("candidate_runs", []);
    if (earlier > 0) doc.set("earlier_candidate_looks", earlier);
  } else if (inList(runId, get(doc, "noise_runs"))) {
    notes.push(`${runId} is already a noise run: nothing changed`);
    return [doc, notes, false];
  } else if (inList(runId, get(doc, "candidate_runs"))) {
    die(`not recorded: ${runId} is a candidate run of this seal, not a ` + "noise run");
  } else if (pairWhole(doc)) {
    die(`not recorded: the pair is whole (${pyStr(get(doc, "noise_runs"))}); a seal ` + "has one noise pair");
  } else {
    (get(doc, "noise_runs") as JsonValue[]).push(runId);
  }
  return [doc, notes, true];
}

/** cmd_candidate. */
function cmdCandidate(doc: PyDict | null, path: string, run: Run): Outcome {
  const runId = run.id;
  requireThisSeal(doc, path, run, "candidate run");
  if (inList(runId, get(doc, "noise_runs"))) die(`not recorded: ${runId} is a noise run of this seal`);
  if (inList(runId, get(doc, "candidate_runs"))) {
    return [doc, [`${runId} is already a candidate run: nothing ` + "changed"], false];
  }
  (get(doc, "candidate_runs") as JsonValue[]).push(runId);
  return [doc, [], true];
}

/** cmd_keep. */
function cmdKeep(doc: PyDict | null, path: string, run: Run): Outcome {
  const runId = run.id;
  requireThisSeal(doc, path, run, "keep");
  if (!inList(runId, get(doc, "candidate_runs"))) {
    die(
      `not recorded: ${runId} is not a candidate run of this seal ` + "(`evalup seal-record candidate` it first)",
    );
  }
  if (pyEq(get(doc, "champion_run"), runId)) {
    return [doc, [`${runId} is already the champion: nothing changed`], false];
  }
  doc.set("champion_run", runId);
  return [
    doc,
    ["the noise pair measured the previous champion: later " + "looks of this seal are outside multi_look_false_keep_bound"],
    true,
  ];
}

/** cmd_show. */
function cmdShow(reports: string): PyDict<unknown> {
  if (!osPath.isdir(reports)) die(`bad input: ${reports}: not a directory`);
  const path = osPath.join(reports, NAME);
  const doc = readRecord(path);
  if (doc === null) {
    return new PyDict<unknown>([
      ["record", path],
      ["exists", false],
      ["pair_whole", false],
    ]);
  }
  const named: JsonValue[] = [
    ...(get(doc, "noise_runs") as JsonValue[]),
    ...(get(doc, "candidate_runs") as JsonValue[]),
    get(doc, "champion_run"),
  ];
  // A set: Python's equality dedupes (1, 1.0 and True are one), and a list or a dict is unhashable.
  const set = new PyDict<true, PyKey>();
  for (const r of named) {
    if (typeof r !== "string" || !osPath.isdir(osPath.join(reports, r))) {
      if (Array.isArray(r) || isDict(r)) throw new PyTypeError(`unhashable type: '${pyTypeName(r)}'`);
      if (!set.has(r)) set.set(r, true);
    }
  }
  const missing = [...set.keys()].sort((x, y) => compareCodePoints(pyStr(x), pyStr(y)));
  return new PyDict<unknown>([
    ["record", path],
    ["exists", true],
    ["seal", doc],
    ["pair_whole", pairWhole(doc)],
    ["candidate_looks", candidateLooks(doc)],
    ["missing_run_dirs", missing],
    ["scoring_version_current", pyEq(get(doc, "scoring_version"), SCORING_VERSION)],
  ]);
}

/** read_bytes. */
function readBytes(path: string): Uint8Array {
  try {
    if (path.includes("\0")) throw new PyValueError("embedded null byte");
    return readFileSync(path);
  } catch (e) {
    if (e instanceof PyValueError) throw e;
    die(`cannot read ${path}: ${osErrorStr(e, path)}`);
  }
}

/** bytes == bytes. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.compare(a, b) === 0;
}

const DATASET_VERSION_RE = compile(String.raw`(?m)^dataset_version:[ \t]*(\d+)[ \t]*(?:#.*)?$`);

/** current_dataset_version. */
function currentDatasetVersion(stateDir: string): Int {
  const path = osPath.join(stateDir, DATASET_YAML);
  if (!osPath.isfile(path)) {
    die(`refused: ${path} does not exist, so dataset_version is 1: a ` + "grown seal bumps it first. Nothing written");
  }
  const found = DATASET_VERSION_RE.findall(loadText(path) as string) as string[];
  if (found.length !== 1) {
    die(
      `refused: ${path} does not hold one plain \`dataset_version: ` + "<int>` line; set it so, then re-run. Nothing written",
    );
  }
  return pyIntFromStr(found[0] as string);
}

/** safe_run_id: a run id names one directory under reports/: never `.`, `..` or a path. */
function safeRunId(runId: string): boolean {
  return !["", ".", ".."].includes(runId) && !runId.includes("/") && osPath.normpath(runId) === runId;
}

/** old_versions: ({source: dataset_version} the old seal's witnesses give, [the ledger's run ids no manifest gives a
 * version for]). */
function oldVersions(reports: string, runIds: string[], record: PyDict | null): [PyDict<Int>, string[]] {
  const seen = new PyDict<Int>();
  const unknown: string[] = [];
  for (const runId of runIds) {
    const path = osPath.join(reports, runId, "manifest.yaml");
    let version: JsonValue = null;
    if (safeRunId(runId) && osPath.isfile(path)) {
      try {
        const doc = loadsStrict(loadText(path) as string);
        version = isDict(doc) ? get(doc, "dataset_version") : null;
      } catch (e) {
        if (!(e instanceof BadJSON)) throw e;
        version = null;
      }
    }
    if (isIntValue(version)) seen.set(`reports/${runId}/manifest.yaml`, version);
    else unknown.push(runId);
  }
  if (record !== null && isIntValue(get(record, "dataset_version"))) {
    seen.set(`reports/${NAME}`, get(record, "dataset_version") as Int);
  }
  return [seen, unknown];
}

/** archived_versions: the <N> of every <stem>-v<N>.jsonl in `directory`, whatever its case. */
function archivedVersions(directory: string, stem: string): Int[] {
  const pattern = compile(reEscape(casefold(stem)) + String.raw`-v(\d+)\.jsonl`);
  const out: Int[] = [];
  for (const name of readdirSync(directory)) {
    const m = pattern.fullmatch(casefold(name));
    if (m) out.push(pyIntFromStr(m.group(1) as string));
  }
  return out.sort((a, b) => (intLess(a, b) ? -1 : intLess(b, a) ? 1 : 0));
}

/** copy_verified: write `data` to the new name `path` and read it back. Returns true when it wrote. */
function copyVerified(path: string, data: Uint8Array, what: string): boolean {
  if (osPath.lexists(path)) {
    if (!osPath.islink(path) && osPath.isfile(path) && sameBytes(readBytes(path), data)) return false;
    die(
      `refused: ${path} already exists and is not this ${what}: this ` +
        "seal was archived already, or the name is taken. Nothing " +
        "written",
    );
  }
  writeAtomic(path, data, true);
  if (!sameBytes(readBytes(path), data)) {
    unlinkSync(path);
    die(`refused: ${path} did not read back as the ${what}; removed it. ` + "Nothing else written");
  }
  return true;
}

/** empty_in_place: empty the ledger's own inode, after checking it still holds `data`. */
function emptyInPlace(ledger: string, data: Uint8Array): boolean {
  const fd = openSync(ledger, fsConstants.O_RDWR);
  try {
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(65536);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    if (!sameBytes(Buffer.concat(chunks), data)) return false;
    ftruncateSync(fd, 0);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return true;
}

/** The suite's sealed cases as they are now. Their text is read and never shown. */
function sealedNow(stateDir: string): SealedCase[] {
  return sealedCases(suiteCases(convert(stateDir)));
}

/** move_record: copy an older seal's record to holdout-seal-v<its version>.json, verified, then remove it. */
function moveRecord(reports: string, recordPath: string, record: PyDict): string {
  const target = osPath.join(reports, `holdout-seal-v${pyStr(get(record, "dataset_version"))}.json`);
  copyVerified(target, readBytes(recordPath), "seal record");
  unlinkSync(recordPath);
  return target;
}

/** cmd_archive. */
function cmdArchive(stateDir: string, ledgerArg: string, fromVersion: Int | null): PyDict<unknown> {
  if (!osPath.isdir(stateDir)) die(`bad input: ${stateDir}: not a directory`);
  const ledger = osPath.isabs(ledgerArg) ? ledgerArg : osPath.join(stateDir, ledgerArg);
  if (!ledger.endsWith(".jsonl")) {
    die(`bad input: --holdout-ledger must be a .jsonl file (got ` + `${pyRepr(ledgerArg)})`);
  }
  if (osPath.islink(ledger)) {
    die(
      `refused: ${ledger} is a symlink; the runner appends to its ` +
        "target. Archive that file by its own path. Nothing written",
    );
  }
  const refusal = ledgerRefusal(stateDir, ledger) ?? linkRefusal(stateDir, "reports", NAME);
  if (refusal !== null) die(refusal.startsWith("refused: ") ? refusal : `refused: ${refusal}`);
  const data = osPath.isfile(ledger) ? readBytes(ledger) : new Uint8Array();
  const looks = readLedger(ledger).lines;
  const reports = osPath.join(stateDir, "reports");
  const recordPath = osPath.join(reports, NAME);
  const record = osPath.isdir(reports) ? readRecord(recordPath) : null;
  if (!looks) {
    const out = new PyDict<unknown>([
      ["archived", false],
      ["ledger", ledger],
      ["looks", 0],
      ["seal_record", null],
      ["notes", []],
    ]);
    const cases = sealedNow(stateDir);
    const seal = sealLooks(stateDir, ledger, cases);
    const { unlisted } = seal;
    (get(out, "notes") as string[]).push("the ledger has no line: nothing to archive. " + (seal.total === 0
      ? `The suite has no sealed case. ${howToRenew(seal, stateDir)}`
      : seal.reused ? `No holdout run starts yet: ${whyReused(seal, stateDir)}`
      : "This seal " + (unlisted.length > 0
      ? `has ${Math.max(0, LOOKS_PER_SEAL - unlisted.length)} of its ${LOOKS_PER_SEAL} looks: reports/ holds ${unlisted.length} holdout ` +
        "run(s) of the same sealed cases that no ledger line names"
      : `starts with all ${LOOKS_PER_SEAL} looks`)));
    if (record !== null) {
      if (!sameCases(record, reports, cases, currentDatasetVersion(stateDir))) {
        const moved = moveRecord(reports, recordPath, record);
        out.set("seal_record", moved);
        (get(out, "notes") as string[]).push(
          `moved an older seal's record to ${moved} ` + "(an archive cut off before its last step?)",
        );
      }
    }
    return out;
  }
  const current = currentDatasetVersion(stateDir);
  const [seen, unknown] = oldVersions(reports, [...readLedger(ledger).runs.keys()], record);
  if (unknown.length > 0 && fromVersion === null) {
    die(
      `refused: no readable manifest gives the dataset_version of ` +
        `the ledger's run(s) ${pyStr(unknown)}: one may be this seal's look. ` +
        "Restore reports/<run-id>, or pass --from-version <N> if you " +
        "know they are the old seal's. Nothing written",
    );
  }
  let old: Int;
  if (fromVersion !== null) {
    if (seen.size > 0 && !pyEq(intMax(values(seen)), fromVersion)) {
      die(
        `refused: --from-version ${fromVersion} is not the old ` +
          `seal's version these record: ${pyStr(seen)}. Nothing written`,
      );
    }
    old = fromVersion;
  } else if (seen.size > 0) {
    old = intMax(values(seen));
  } else {
    die(
      "refused: no manifest of the ledger's runs and no seal record " +
        "names the old seal's dataset_version; pass --from-version <N> " +
        "(the dataset_version before the grow). Nothing written",
    );
  }
  const cases = sealedNow(stateDir);
  const seal = sealLooks(stateDir, ledger, cases);
  if (!earnsFreshLooks(seal.fresh, seal.total)) {
    if (seal.total === 0) {
      die(`refused: the suite has no sealed case, so there is no new seal to give looks to. Nothing was moved: the ledger keeps its ` +
        `${seal.spent} look(s). ${howToRenew(seal, stateDir)}`);
    }
    die(`refused: ${seal.fresh === 0 ? "every sealed case was looked at already"
      : `only ${seal.fresh} of the ${seal.total} sealed cases were never looked at`}, so this is no new seal: its ${seal.spent} of ` +
      `${LOOKS_PER_SEAL} looks stay spent, and nothing was moved. An edit to training cases, or a new dataset_version alone, needs ` +
      `no archive: the seal and its record go on. ${howToRenew(seal, stateDir)}` + (seal.fresh > 0
        ? ". Or take the new cases out of the holdout again, and the old seal goes on with the looks it has left" : ""));
  }
  const stem = ledger.slice(0, -".jsonl".length);
  const archived = archivedVersions(osPath.dirname(ledger), osPath.basename(stem));
  const archive = `${stem}-v${old}.jsonl`;
  const resumed = osPath.isfile(archive) && !osPath.islink(archive) && sameBytes(readBytes(archive), data);
  const above = archived.filter((v) => !(resumed && pyEq(v, old)));
  if (!intLess(intMax([old, ...above]), current)) {
    die(
      `refused: datasets/dataset.yaml's dataset_version is ${current}, ` +
        `not above the old seal's ${old} and every archived version ` +
        `${pyStr(archived)}: bump it with the grow first (a new seal is a new ` +
        "dataset_version). Nothing written",
    );
  }
  const stale = record !== null && !sameCases(record, reports, cases, current);
  if (record !== null && stale) {
    const target = osPath.join(reports, `holdout-seal-v${pyStr(get(record, "dataset_version"))}.json`);
    if (osPath.lexists(target) && !sameBytes(readBytes(target), readBytes(recordPath))) {
      die(`refused: ${target} already exists and is not this seal ` + "record. Nothing written");
    }
  }

  const digest = createHash("sha256").update(data).digest("hex");
  const wrote = copyVerified(archive, data, "ledger");
  if (!emptyInPlace(ledger, data)) {
    if (wrote) unlinkSync(archive);
    die(
      "refused: the ledger changed while archiving (a holdout run " +
        "appended?); the ledger is unchanged" +
        (wrote ? "; removed the archive" : "") +
        ". Re-run once no run is going",
    );
  }
  const notes = [
    `the ledger's ${looks} look(s) of dataset_version ${old} are in ` +
      `${archive}; the ledger is empty, so this seal (dataset_version ` +
      `${current}, ${seal.fresh} of its ${seal.total} cases never looked at) starts with all ${LOOKS_PER_SEAL} looks`,
  ];
  if (seal.unknown.length > 0) {
    notes.push(`nothing records the sealed cases of ${pyStr(seal.unknown)}, so whether this seal repeats them was not checked`);
  }
  if (looks > readLedger(archive).runs.size) {
    notes.push("a line that names no run (an unseal) does not say which cases were read: none of those may still be sealed");
  }
  if (!wrote) {
    notes.push(`${archive} already held these bytes: an earlier ` + "archive was cut off, and this one finished it");
  }
  const out = new PyDict<unknown>([
    ["archived", true],
    ["ledger", ledger],
    ["archive", archive],
    ["looks", looks],
    ["sha256", digest],
    ["from_version", old],
    ["dataset_version", current],
    ["seal_record", null],
  ]);
  if (record !== null && stale) {
    const moved = moveRecord(reports, recordPath, record);
    out.set("seal_record", moved);
    notes.push(
      `the old seal's record is ${moved}: ` +
        "`evalup seal-record show` now finds none, so this " +
        "seal's noise pair comes first",
    );
  } else if (record !== null) {
    notes.push(
      `${recordPath} is this seal's own: left in place`,
    );
  }
  out.set("notes", notes);
  return out;
}

// The Python's module docstring, which its --help printed whole (RawDescriptionHelpFormatter).
const DESCRIPTION = [
  "Write optimize's seal record, reports/holdout-seal.json (#143).",
  "",
  "The record names the runs one seal's holdout gate compares: the noise pair",
  "(two runs of the unedited champion, measured once per seal), the current",
  "champion's holdout run and every candidate's (optimize/SKILL.md step 5).",
  "Written by hand, a live session appended to it with ad-hoc Python; a wrong",
  "id or a version copied from memory makes a later session reuse a pair that",
  "measured another seal, or spend two more looks on one it already has. So",
  "every write here copies the versions from the run's own manifest.yaml:",
  "",
  "  evalup seal-record noise reports/<run-id>",
  "      After each noise run. The first makes a fresh record: noise_runs",
  "      [<run-id>], champion_run <run-id>, candidate_runs [], and",
  "      dataset_version / scoring_version / k from the manifest. A record for",
  "      an earlier seal (other sealed cases, or an older scoring_version) is",
  "      replaced, and the output names it (earlier_candidate_looks keeps its",
  "      candidates' count when no archive came between); a run of an earlier",
  "      seal, or of this one at another k, is refused. The second appends to",
  "      noise_runs. A third is refused. A seal is its own sealed cases, as they",
  "      are scored: an edit to a training case, or a dataset_version bump",
  "      alone, leaves the record as good as it was (#319).",
  "  evalup seal-record candidate reports/<run-id>",
  "      After a candidate's holdout run. Refused before the pair is whole.",
  "      Appends to candidate_runs and prints `candidate_looks` (that list's",
  "      length, plus earlier_candidate_looks): evalup stats --candidate-looks.",
  "  evalup seal-record keep reports/<run-id>",
  "      After a keep: champion_run becomes that candidate run.",
  "  evalup seal-record show reports",
  "      Prints the record, whether its pair is whole, which named runs have no",
  "      directory, and whether its scoring_version is this harness's. It does",
  "      not say whether the sealed cases changed since: evalup optimize-plan does.",
  "  evalup seal-record archive <state-dir> [--holdout-ledger <path>]",
  "                             [--from-version <N>]",
  "      After a grow or a reseal made a new seal (#157): at least a third of the",
  "      sealed cases were never looked at, by the ledger, an archived one or a",
  "      holdout run under reports/. Fewer: refused, and the looks stay spent",
  "      (#319). A seal that drops back below that third takes no look either: the",
  "      runner checks it against the archived ledgers at every look. It needs",
  "      `dataset_version` bumped in datasets/dataset.yaml (read as text: one",
  "      plain `dataset_version: <int>` line). Copies the look ledger",
  "      (datasets/holdout-looks.jsonl) byte for byte to",
  "      holdout-looks-v<old>.jsonl beside it and reads the copy back; copies",
  "      reports/holdout-seal.json, an older seal's record, to",
  "      holdout-seal-v<its dataset_version>.json the same way; only then",
  "      empties the ledger in place (the same file, so a runner appending to",
  "      it still appends to the ledger) and removes the old record. The new",
  "      seal starts with all 5 looks, and `show` finds no record, so its noise",
  "      pair is measured. <old> is the highest dataset_version the manifests",
  "      of the ledger's runs and the seal record give; --from-version names",
  "      it when none does, and must equal it when one does. A ledger run with",
  "      no readable manifest is refused without --from-version: it may be the",
  "      new seal's look. It is --unseal's archive step without the unseal",
  "      line, and it shows no case. A ledger with no line is nothing to",
  "      archive: exit 0 (an older seal's record left behind is still moved).",
  "      An archive cut off midway is finished by running it again: an",
  "      archive file holding exactly the ledger's bytes is kept.",
  "      Refused, nothing written: an archive name already taken by other",
  "      bytes, a current dataset_version not above <old> and every archived",
  "      version, a symlinked ledger, or a ledger that changed while it ran.",
  "",
  "Each write refuses (exit 2, nothing written) a run that is not a finished",
  "holdout run: no manifest.yaml, a run_id that does not match its directory,",
  "a mode that is not `holdout`, a results.json status other than \"ok\" (a run",
  "cut off at `running` is resumed under its id first), non-integer versions, a",
  "scoring_version that is not this evalup's, a record from a newer evalup",
  "(`show` and `archive` still read one, and an older one), a record whose",
  "versions are not integers, or a candidate whose versions differ from the",
  "record's. A run",
  "already in the record is a",
  "no-op that says so. The record always sits at the run's parent directory's",
  "holdout-seal.json, i.e. reports/holdout-seal.json.",
  "",
  "It reads a holdout run's manifest.yaml and results.json summary only,",
  "never a verdict or anything else under cases/; `archive` also converts the",
  "suite, to hash its sealed cases. It prints counts, never a sealed case's",
  "id or text, so a pre-approved call cannot show sealed content.",
  "",
  "Prints one JSON object on stdout. Exit 0 on success, 2 on bad input or a",
  "refusal ({\"error\": ...} on stdout, like every script here).",
  "",
  "Usage:",
  "  evalup seal-record {noise,candidate,keep} <reports/<run-id>>",
  "  evalup seal-record show <reports>",
  "  evalup seal-record archive <state-dir> [--holdout-ledger <path>]",
  "                 [--from-version <N>]",
].join("\n");

export function main(argv: string[]): number {
  const ap = new ArgumentParser({ description: DESCRIPTION });
  addVersionFlag(ap);
  ap.addArgument("command", { choices: ["noise", "candidate", "keep", "show", "archive"] });
  ap.addArgument("target", { help: "reports/<run-id> (show: reports; " + "archive: the state dir)" });
  ap.addArgument("--holdout-ledger", {
    default: DEFAULT_LEDGER,
    help: "archive: the run plan's paths.holdout_ledger, " + `relative to the state dir (default ${DEFAULT_LEDGER})`,
  });
  ap.addArgument("--from-version", {
    type: "int",
    metavar: "N",
    help: "archive: the dataset_version before the grow, when " + "no manifest of the ledger's runs names it",
  });
  const a = ap.parseArgs(argv);
  const command = a["command"] as string;
  const holdoutLedger = a["holdout_ledger"] as string;
  const fromVersion = (a["from_version"] as Int | null) ?? null;
  const target = osPath.abspath(a["target"] as string);
  if (command !== "archive" && (fromVersion !== null || holdoutLedger !== DEFAULT_LEDGER)) {
    ap.error("--holdout-ledger and --from-version are archive's only");
  }
  if (command === "archive") {
    const reports = osPath.join(target, "reports");
    const ledger = osPath.isabs(holdoutLedger) ? holdoutLedger : osPath.join(target, holdoutLedger);
    const archive = (): PyDict<unknown> => cmdArchive(target, holdoutLedger, fromVersion);
    // One lock when the ledger sits in reports/ itself: a second on the same directory would wait for the first.
    const archived = withRecordLock(reports, () => !osPath.isdir(osPath.dirname(ledger)) ||
      osPath.realpath(osPath.dirname(ledger)) === osPath.realpath(reports) ? archive() : withLedgerLock(ledger, archive, writeStderr));
    printStdout(dumps(archived, { indent: 2 }));
    return 0;
  }
  if (command === "show") {
    printStdout(dumps(cmdShow(target), { indent: 2 }));
    return 0;
  }
  const path = osPath.join(osPath.dirname(target), NAME);
  const cmd = command === "noise" ? cmdNoise : command === "candidate" ? cmdCandidate : cmdKeep;
  const [doc, notes, changed] = withRecordLock(osPath.dirname(target), () => {
    // The record is read once: the one checked is the one changed.
    const [run, record] = holdoutRun(target, path);
    const outcome = cmd(record, path, run);
    if (outcome[2]) writeAtomic(path, outcome[0]);
    return outcome;
  });
  printStdout(
    dumps(
      new PyDict<unknown>([
        ["record", path],
        ["seal", doc],
        ["changed", changed],
        ["pair_whole", pairWhole(doc)],
        ["candidate_looks", candidateLooks(doc)],
        ["notes", notes],
      ]),
      { indent: 2 },
    ),
  );
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
