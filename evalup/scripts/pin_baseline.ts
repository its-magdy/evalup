// Write reports/baseline.json from a finished run's manifest (#53): a 1:1 port of pin_baseline.py
// (docs/ts-port-handoff.md, stage 2b-C). The Python module's docstring is the documentation (and its --help text);
// each function here names its Python twin.
//
// Where the port differs in form, not in result:
//   - die() exits at once, where Python's SystemExit runs the `finally` blocks on its way out; write_atomic
//     therefore removes its temp file before it dies, as Python's `except` does.
import { closeSync, constants as fsConstants, renameSync, unlinkSync, writeSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  REPIN_HINT,
  SCHEMA_VERSION,
  SCORING_VERSION,
  addVersionFlag,
  die,
  loadObject,
  openOutput,
  osErrorStr,
  osPath,
  printStdout,
  rootLink,
} from "./_common.ts";
import { type JsonValue, PyDict, PyValueError, dumps, get, isDict, isInt, loads, pyEq, pyLess, truthy } from "./_pyjson.ts";
import { pyRepr, pyStr, readText, strftime, utcNow, utf8Encode } from "./_pystr.ts";
import { capped, evaluate, verifyReasons } from "./gate.ts";

/** is_int (named apart from _pyjson's isInt, which it calls). */
function isIntValue(value: unknown): boolean {
  return isInt(value);
}

/** read_manifest. */
function readManifest(runDir: string): PyDict {
  const path = osPath.join(runDir, "manifest.yaml");
  if (!osPath.isfile(path)) {
    die(`not pinned: ${runDir} holds no manifest.yaml -- a run directory ` + "is reports/<run-id>");
  }
  return loadObject(path);
}

/** refusals: every reason this run cannot be pinned, not just the first. */
export function refusals(runDir: string, manifest: PyDict, results: PyDict, allowUngated: boolean): string[] {
  const out: string[] = [];
  const summary = get(results, "summary");
  const status = isDict(summary) ? get(summary, "status") : null;
  if (status === "running") {
    out.push(
      "results.json says status 'running': the run is still in " +
        "progress or its runner was killed (evalup wait-run tells " +
        "which, and whether it can be resumed)",
    );
  } else if (status !== "ok") {
    out.push(`run status is ${pyRepr(status)}, not 'ok': not quotable, not a ` + "baseline");
  }
  const exitCode = get(results, "exit_code");
  const scorerErrors = isDict(summary) ? get(summary, "scorer_errors") : null;
  if (!inZeroOrNone(exitCode) || !inZeroOrNone(scorerErrors)) {
    out.push(
      `the runner exited ${pyRepr(exitCode)} with scorer_errors ` +
        `${pyRepr(scorerErrors)}: the artifacts are complete but the ` +
        "numbers are not (runner-contract SS11, exit 7)",
    );
  }
  out.push(...verifyReasons(runDir));
  const runId = get(manifest, "run_id");
  if (!pyEq(runId, osPath.basename(osPath.abspath(runDir)))) {
    out.push(
      `manifest run_id ${pyRepr(runId)} does not match the directory ` +
        "name, so the pointer would not resolve to this run",
    );
  }
  for (const key of ["dataset_version", "scoring_version", "k"]) {
    if (!isIntValue(get(manifest, key))) {
      out.push(
        `manifest ${key} is ${pyRepr(get(manifest, key))}, not an ` +
          "integer (a run older than the field, or a doctored " +
          "manifest): pin a fresh run",
      );
    }
  }
  const scoring = get(manifest, "scoring_version");
  if (isIntValue(scoring) && !pyEq(scoring, SCORING_VERSION)) {
    out.push(
      `the run is at scoring_version ${pyStr(scoring)} and this evalup scores at ${pyStr(SCORING_VERSION)}, so no ` +
        `later run could be diffed against it. ${REPIN_HINT}`,
    );
  }
  if (pyEq(get(manifest, "mode"), "holdout") || pyEq(get(manifest, "selecting_split"), "holdout")) {
    out.push(
      "a holdout run never becomes the baseline: it names a " + "regression run, which shares no case with the seal",
    );
  } else if (get(manifest, "mode") !== "regression") {
    out.push(
      `mode is ${pyRepr(get(manifest, "mode"))}: the baseline is a ` +
        "regression run (a subset pin hides every failure " +
        "outside it from later diffs)",
    );
  }
  const rows = get(results, "cases");
  const gating = Array.isArray(rows) ? rows.filter((r) => isDict(r) && truthy(get(r, "gating"))) : [];
  if (gating.length === 0 && !allowUngated) {
    out.push(
      "no case in this run gates (every label still pending): " +
        "accept labels and run `regression`, or pass " +
        "--allow-ungated if the user chose to pin unreviewed",
    );
  }
  return out;
}

/** x in (0, None): Python's `in` compares with ==, so False and 0.0 are 0 too. */
function inZeroOrNone(x: unknown): boolean {
  return x === null || pyEq(x, 0);
}

/** notes_for. `previous` is null (no pointer), UNREADABLE, or the previous pointer's object. */
export function notesFor(manifest: PyDict, results: PyDict, previous: PyDict | null, allowUngated: boolean): string[] {
  const notes: string[] = [];
  const [reasons] = evaluate(results, 0.05);
  if (reasons.length > 0) {
    notes.push(
      "the gate is CLOSED on this run (" +
        reasons.join("; ") +
        "): pinned as the baseline anyway -- a diff measures " +
        "change, so later runs are compared against a red run",
    );
  }
  const k = get(manifest, "k");
  if (pyEq(k, 1)) {
    notes.push(
      "k=1: every later diff against this baseline needs " +
        "--k 1 (the runner refuses a k mismatch); re-pin at the " +
        "mode's default k to diff at it",
    );
  } else if (isIntValue(k)) {
    notes.push(`later diffs against this baseline need k=${pyStr(k)}`);
  }
  const rows = get(results, "cases");
  // F-315 (round 3): a diff pairs the cases that passed or failed in BOTH runs (stats.ts load; the runner's
  // verdicts_for_stats.jsonl holds no other verdict), so fixing one of these reads as "no observed difference".
  const unpaired = (Array.isArray(rows) ? rows : []).filter(
    (r): r is PyDict => isDict(r) && !["pass", "fail"].includes(get(r, "verdict") as string),
  );
  if (unpaired.length > 0) {
    notes.push(
      `${unpaired.length} case(s) have no pass or fail verdict in this run: ` +
        capped(unpaired.map((r) => `${pyStr(get(r, "case_id"))} (${pyStr(get(r, "verdict"))})`)).join("; ") +
        " -- a later diff compares only cases that passed or failed in both " +
        "runs, so it cannot show these improve; re-pin once a run scores them",
    );
  }
  if (allowUngated && !(Array.isArray(rows) ? rows : []).some((r) => isDict(r) && truthy(get(r, "gating")))) {
    notes.push("--allow-ungated: no case in this run gates, so this " + "baseline rests on unreviewed labels");
  }
  if (previous === UNREADABLE) {
    notes.push("the previous baseline.json was unreadable and is " + "replaced");
  } else if (previous !== null && truthy(previous)) {
    const was: [JsonValue, JsonValue] = [get(previous, "run_id"), get(previous, "dataset_version")];
    if (pyEq(was[0], get(manifest, "run_id"))) {
      notes.push("this run was already the baseline; the pointer is " + "rewritten from its manifest");
    } else {
      notes.push(`replaces baseline ${pyRepr(was[0])} (dataset_version ` + `${pyRepr(was[1])})`);
    }
    if (isIntValue(was[1]) && pyLess(get(manifest, "dataset_version"), was[1])) {
      notes.push(
        `this run's dataset_version ` +
          `${pyStr(get(manifest, "dataset_version"))} is OLDER than ` +
          `the replaced pointer's ${pyStr(was[1])}`,
      );
    }
  }
  return notes;
}

export const UNREADABLE: PyDict = new PyDict([["unreadable", true]]);

/** str(OSError) with two filenames, as os.replace words it: `[Errno N] msg: 'a' -> 'b'`. */
function osErrorText2(e: unknown, filename: string, filename2: string): string {
  const text = osErrorStr(e, filename);
  return text.startsWith("[Errno ") ? `${text} -> ${pyRepr(filename2)}` : text;
}

/** str(OSError) with no filename: `[Errno N] msg`. */
function osErrorNoName(e: unknown): string {
  const marker = "\u0000";
  const withName = osErrorStr(e, marker);
  const suffix = `: ${pyRepr(marker)}`;
  return withName.endsWith(suffix) ? withName.slice(0, -suffix.length) : withName;
}

/** write_atomic: run_cases.atomic_write's pattern, a plain file write, the pid in the temp name, and the temp file
 * removed when the rename fails. */
function writeAtomic(path: string, doc: PyDict): void {
  const tmp = `${path}.tmp.${process.pid}`;
  let failure: string | null = null;
  try {
    let fd: number;
    try {
      fd = openOutput(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL);
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorStr(e, tmp) });
    }
    try {
      const bytes = utf8Encode(dumps(doc, { indent: 2 }) + "\n");
      let off = 0;
      while (off < bytes.length) off += writeSync(fd, bytes, off);
    } catch (e) {
      if (e instanceof PyValueError) throw e;
      // A failed write on a file object names no file.
      throw Object.assign(e as object, { pyText: osErrorNoName(e) });
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(tmp, path);
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorText2(e, tmp, path) });
    }
  } catch (e) {
    const pyText = (e as { pyText?: unknown }).pyText;
    if (typeof pyText !== "string") throw e;
    try {
      unlinkSync(tmp);
    } catch {
      // contextlib.suppress(OSError)
    }
    failure = `cannot write ${path}: ${pyText}`;
  }
  if (failure !== null) die(failure);
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Pin a finished run as reports/baseline.json, copying the " +
      "pointer's fields from its manifest. Refuses a run that is " +
      "running, incomplete, scorer-errored, not regression or " +
      "ungated (exit 2); says when the gate is closed or k=1.",
  });
  addVersionFlag(ap);
  ap.addArgument("run_dir", { help: "the run to pin, reports/<run-id>" });
  ap.addArgument("--allow-ungated", {
    action: "store_true",
    help: "pin even though no case in the run gates (the " + "user chose to pin unreviewed labels)",
  });
  const a = ap.parseArgs(argv);
  const allowUngated = a["allow_ungated"] as boolean;

  const runDir = osPath.abspath(a["run_dir"] as string);
  if (!osPath.isdir(runDir)) die(`bad input: ${runDir}: not a directory`);
  const linked = rootLink(runDir) ?? rootLink(osPath.dirname(runDir));
  if (linked !== null) die(linked);
  const manifest = readManifest(runDir);
  const resultsPath = osPath.join(runDir, "results.json");
  if (!osPath.isfile(resultsPath)) {
    die(
      `not pinned: ${runDir} holds no results.json -- the run has not ` +
        "started writing it, or this is not a run directory",
    );
  }
  const results = loadObject(resultsPath);
  const problems = refusals(runDir, manifest, results, allowUngated);
  if (problems.length > 0) die("not pinned: " + problems.join(" | "));

  // Always beside the run: start/SKILL.md resolves the pointer as reports/<run_id>, so a pointer written anywhere
  // else names nothing.
  const reports = osPath.dirname(runDir);
  const pointer = osPath.join(reports, "baseline.json");
  if (osPath.islink(pointer)) die(`refused: ${pointer} is a symlink, so the pointer would be written somewhere else`);
  let previous: PyDict | null = null;
  if (osPath.isfile(pointer)) {
    let loaded: JsonValue = null;
    try {
      loaded = loads(readText(pointer));
    } catch (e) {
      // (OSError, ValueError): a read error, bad UTF-8 or bad JSON. A RecursionError is not caught, as in Python.
      if (!(e instanceof PyValueError) && typeof (e as { code?: unknown }).code !== "string") throw e;
      loaded = null;
    }
    previous = isDict(loaded) ? loaded : UNREADABLE;
  }
  const doc = new PyDict<JsonValue>([
    ["schema_version", SCHEMA_VERSION],
    ["run_id", get(manifest, "run_id")],
    ["dataset_version", get(manifest, "dataset_version")],
    ["scoring_version", get(manifest, "scoring_version")],
    ["k", get(manifest, "k")],
    ["mode", get(manifest, "mode")],
    ["pinned_at", strftime(utcNow(), "%Y-%m-%dT%H:%M:%SZ")],
  ]);
  const notes = notesFor(manifest, results, previous, allowUngated);
  writeAtomic(pointer, doc);
  const out = new PyDict<unknown>([
    ["pinned", get(doc, "run_id")],
    ["baseline", pointer],
    ["pointer", doc],
    ["replaced", previous !== null && truthy(previous) && previous !== UNREADABLE ? get(previous, "run_id") : null],
    ["notes", notes],
  ]);
  printStdout(dumps(out, { indent: 2, ensureAscii: false }));
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
