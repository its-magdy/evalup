// Make an optimize candidate's edit revertible, and save its decision (#143): a 1:1 port of candidate.py
// (docs/ts-port-handoff.md, stage 2b-B). The Python module's docstring is the documentation (begin, diff, revert,
// gate, and the path rules); each function here names its Python twin.
//
// Where the port differs in form, not in result:
//   - tempfile.mkstemp is written out as write_artifact.ts writes it (the same prefix rule, flags
//     O_EXCL|O_NOFOLLOW and mode 0600), and str(OSError) is _common.osErrorStr.
//   - `gate` starts stats.ts with _common.scriptArgv (the subprocess edge candidate → stats stays a subprocess),
//     and reads its output as `text=True, encoding="utf-8"` does: strict UTF-8, universal newlines.
//   - difflib.unified_diff is _difflib.unifiedDiff; bytes.decode("utf-8", "replace") and str.splitlines(True) are
//     _pystr's.
import { createHash, randomInt } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { constants as osConstants } from "node:os";

import { ArgumentParser, REMAINDER } from "./_argparse.ts";
import {
  isMain,
  BadJSON,
  type MakedirsError,
  SCHEMA_VERSION,
  addVersionFlag,
  die,
  homeDir,
  rootLink,
  userConfigDir,
  loadObject,
  loadText,
  loadsStrict,
  makedirs,
  osErrorStr,
  osPath,
  scriptArgv,
  spawnEnv,
  unsafeCaseId,
  writeStderr,
  printStdout,
  writeStdout,
} from "./_common.ts";
import { unifiedDiff } from "./_difflib.ts";
import { type JsonValue, type PyDict, PyValueError, dumps, get, isDict, isInt, pyDict } from "./_pyjson.ts";
import { compareCodePoints, decodeTextFile, pyRepr, splitlines, strftime, utcNow, utf8Decode, utf8Encode } from "./_pystr.ts";
import { requireOneSeal } from "./seal_record.ts";
import { argumentParser } from "./stats.ts";

export const RECORD = "before.json";
export const GATE = "holdout-gate.json";
/** optimize writes it beside the record once a candidate is kept or rejected. */
const OUTCOME = "outcome.md";
export const STATS = osPath.join(import.meta.dir, "stats.ts");

// The Python's module docstring, which its --help printed whole (RawDescriptionHelpFormatter).
const DESCRIPTION = [
  "Make an optimize candidate's edit revertible, and save its decision (#143).",
  "",
  "optimize changes the user's own prompt files and then runs a suite, which",
  "takes long enough for the original text to be summarized out of the model's",
  "memory. So a revert is never a re-edit from memory. Before this script, it",
  "was `git status` / `git rev-parse` / `git checkout` / `git hash-object` in",
  "the shell, none of which optimize's `Bash(evalup *)` pre-approves. Here it",
  "is a few calls, and git is not needed at all:",
  "",
  "  evalup candidate begin --state-dir <state> --app <app> --id <id> <path>...",
  "      BEFORE the edit. Copies each surface file to",
  "      <state>/candidates/<id>/before/<path> and records its sha256 in",
  "      <state>/candidates/<id>/before.json. Refused when that record already",
  "      exists: a second `begin` after the edit would snapshot the edit as the",
  "      original. Refused when that folder already holds an outcome.md: the new",
  "      candidate would count as decided before its edit is made. Refused too",
  "      while another candidate's edit is still in one of those files with",
  "      nothing decided about it: a snapshot would record that unproven edit as",
  "      the original. Reverting it, or its outcome.md (written once it is kept or",
  "      rejected), settles it.",
  "  (the edit itself: the Edit tool, which asks -- editing a prompt is the",
  "   user's call, README §Permissions)",
  "  evalup candidate diff --state-dir <state> --app <app> --id <id>",
  "      AFTER the edit. Writes <state>/candidates/<id>/diff.patch (a unified",
  "      diff of each snapshot against the file now) and records each file's",
  "      post-edit sha256. Refused when nothing changed, and once the candidate",
  "      has its outcome.md, unless the files still hold the edit it diffed: a",
  "      new edit is a new candidate's, begun before that edit is made.",
  "  evalup candidate revert --state-dir <state> --app <app> --id <id>",
  "      Restores every file from its snapshot (a deleted one is recreated),",
  "      then checks its sha256 equals the recorded one, and names the files it",
  "      restored. After a `diff`, a file whose content is neither the snapshot",
  "      nor the diffed edit was changed by someone else since: refused,",
  "      nothing restored, unless --force (that change is then lost). Before",
  "      any `diff` the edit is not on record, so whatever the file holds is",
  "      taken as the candidate's, unless a later candidate that was decided",
  "      changed it: refused then too without --force. A file already at its",
  "      snapshot is left alone.",
  "  evalup candidate gate --state-dir <state> --app <app> --id <id> <stats args>",
  "      Runs `evalup stats` with the arguments given (the holdout decision:",
  "      they must include --noise-floor) and saves its JSON output, verbatim,",
  "      to <state>/candidates/<id>/holdout-gate.json, then prints it. Nothing",
  "      is saved when stats fails. Refused first unless the four files sit in",
  "      run directories whose dataset_version, scoring_version and k are the",
  "      seal record's (reports/holdout-seal.json), at this evalup's",
  "      scoring_version, and are the runs that record names: its champion, one",
  "      of its candidate runs and its two noise runs. --candidate-looks is that",
  "      record's count of candidate runs: another number is refused, and",
  "      without the flag the count is passed on.",
  "",
  "Restoring from the copy rather than `git checkout` means a surface file with",
  "uncommitted changes of the user's own is restored to exactly what it held,",
  "those changes included.",
  "",
  "Paths are relative to --app (absolute ones are allowed) and must resolve to",
  "regular files inside it and OUTSIDE the state location: a candidate edits",
  "the app's prompts, never a case file, a run's records or anything sealed. A",
  "file with a second hard link is refused too (it could be a state file under",
  "another name). A recorded path is re-checked on every call and refused once",
  "any part of it is a symlink, and so is a symlink anywhere under",
  "<state>/candidates/<id>/: a snapshot is read and written only where it was",
  "made. --id follows the case-id rule (a directory name). Each file is written",
  "to a fresh temp file and renamed over the old one, with its own mode kept.",
  "",
  "Prints one JSON object on stdout. Exit 0 on success, 2 on bad input or a",
  "refusal ({\"error\": ...} on stdout, like every script here).",
  "",
  "Usage:",
  "  evalup candidate begin  --state-dir <state> --app <app> --id <id> <path>...",
  "  evalup candidate diff   --state-dir <state> --app <app> --id <id>",
  "  evalup candidate revert --state-dir <state> --app <app> --id <id> [--force]",
  "  evalup candidate gate   --state-dir <state> --app <app> --id <id> <stats args>",
].join("\n");

type Dict = PyDict<JsonValue>;

/** inside(root, path): true when `path` is strictly below `root` (both already realpath'd). */
export function inside(root: string, path: string): boolean {
  return path !== root && osPath.commonpath([root, path]) === root;
}

/** no_symlink(path): no existing component of the absolute `path` is a symlink. */
export function noSymlink(path: string): boolean {
  return osPath.realpath(path) === osPath.normpath(path);
}

/** str(OSError): with no filename, one, or two (`'a' -> 'b'`, as os.replace words it). */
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

/** read_bytes(path): bytes, not text: a prompt file is restored byte for byte. */
export function readBytes(path: string): Uint8Array {
  if (path.includes("\0")) throw new PyValueError("embedded null byte");
  try {
    return readFileSync(path);
  } catch (e) {
    die(`cannot read ${path}: ${osErrorText(e, path)}`);
  }
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** sha256_file(path) */
export function sha256File(path: string): string {
  return sha256(readBytes(path));
}

/** now() */
export function now(): string {
  return strftime(utcNow(), "%Y-%m-%dT%H:%M:%SZ");
}

/** candidate_dir(state_dir, cid) */
export function candidateDir(stateDir: string, cid: string): string {
  if (!osPath.isdir(stateDir)) die(`bad input: --state-dir ${stateDir}: not a directory`);
  const linked = rootLink(stateDir);
  if (linked !== null) die(linked);
  const why = unsafeCaseId(cid);
  if (why) die(`bad input: --id ${pyRepr(cid)} ` + why.replaceAll("cases/<id>/", "candidates/<id>/"));
  const cdir = osPath.join(osPath.realpath(stateDir), "candidates", cid);
  if (!noSymlink(cdir)) {
    die(`refused: ${cdir} is or passes through a symlink; a candidate's ` + "files stay inside the state location");
  }
  return cdir;
}

/** snapshot_path(cdir, rel): <cdir>/before/<rel>, refused when any part of it is a symlink. */
export function snapshotPath(cdir: string, rel: string): string {
  const copy = osPath.normpath(osPath.join(cdir, "before", rel));
  if (!inside(cdir, copy) || !noSymlink(copy)) {
    die(`refused: the snapshot path ${copy} is or passes through a ` + "symlink, or leaves the candidate's directory");
  }
  return copy;
}

/** Why no candidate may write `rel` under `appRoot`, or null: a repository's own files run commands, and a home
 * directory (or one above it) is not an app. */
function placeRefusal(appRoot: string, rel: string): string | null {
  const home = osPath.realpath(homeDir());
  if (appRoot === home || inside(appRoot, home)) {
    return `refused: --app ${appRoot} is your home directory or above it; name the app's own directory`;
  }
  if (rel.split("/").some((part) => part.toLowerCase() === ".git")) return `refused: ${rel} is inside a .git directory`;
  return null;
}

/** surface_paths(app, state_dir, paths): [app_root, [(relative path, real path) per surface file]], or die. */
export function surfacePaths(app: string, stateDir: string, paths: readonly string[]): [string, [string, string][]] {
  if (!osPath.isdir(app)) die(`bad input: --app ${app}: not a directory`);
  const appRoot = osPath.realpath(app);
  const stateRoot = osPath.realpath(stateDir);
  const out: [string, string][] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    const real = osPath.realpath(osPath.isabs(p) ? p : osPath.join(appRoot, p));
    if (!inside(appRoot, real)) die(`refused: ${p} resolves to ${real}, outside the app ${appRoot}`);
    if (real === stateRoot || inside(stateRoot, real)) {
      die(
        `refused: ${p} resolves to ${real}, inside the state location ` +
          `${stateRoot}: a candidate edits the app's prompts, never ` +
          "evalup's own files (cases, runs, the seal)",
      );
    }
    if (!osPath.isfile(real)) die(`refused: ${real} is not a regular file`);
    if (statSync(real).nlink > 1) {
      die(`refused: ${real} has more than one hard link, so it may be ` + "another file under a second name (a state file among them)");
    }
    const rel = osPath.relpath(real, appRoot);
    const why = placeRefusal(appRoot, rel);
    if (why !== null) die(why);
    if (seen.has(rel)) continue;
    seen.add(rel);
    out.push([rel, real]);
  }
  if (out.length === 0) die("bad input: name at least one surface file");
  return [appRoot, out];
}

/** load_record(cdir, app) */
export function loadRecord(cdir: string, app: string): Dict {
  const path = osPath.join(cdir, RECORD);
  if (osPath.islink(path) || !osPath.isfile(path)) {
    die(`refused: ${path} does not exist -- run \`evalup candidate begin\` ` + "before the edit");
  }
  const doc = loadObject(path);
  const files = get(doc, "files");
  if (!Array.isArray(files) || typeof get(doc, "app") !== "string" || !files.every((e) => isDict(e))) {
    die(`bad input: ${path} is not a candidate record`);
  }
  if (!osPath.isfile(madeHere(cdir, readBytes(path)))) {
    die(`refused: ${path} was not written by evalup on this machine, or it was changed since, so its snapshots are not ` +
      "trusted (one begun by a release before 0.6.0 reads the same). Nothing written: compare the files under " +
      `${osPath.join(cdir, "before")} with the app's and restore by hand, or with git`);
  }
  if (osPath.realpath(app) !== doc.get("app")) {
    die(`refused: --app ${app} is not the app this candidate was begun ` + `on (${doc.get("app") as string})`);
  }
  return doc;
}

/** default_mode() */
export function defaultMode(): number {
  return 0o666 & ~process.umask();
}

const TEMP_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789_";

/** tempfile.mkstemp(prefix=prefix, dir=dir): [fd, path]. Throws the fs error, with the path it was opening. */
function mkstemp(prefix: string, dir: string): [number, string] {
  const flags = fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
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

/** write_bytes_atomic(path, data, mode=None, context=""): replace `path` whole through a fresh temp file, with
 * `mode` or the umask's default. */
export function writeBytesAtomic(path: string, data: Uint8Array, mode: number | null = null, context = ""): void {
  const parent = osPath.dirname(path);
  let fd: number | null = null;
  let tmp: string | null = null;
  let failure: string | null = null;
  try {
    try {
      makedirs(parent, true);
    } catch (e) {
      if (e instanceof PyValueError) throw e;
      throw Object.assign(e as object, { pyText: osErrorText(e, (e as MakedirsError).pyFilename ?? parent) });
    }
    try {
      [fd, tmp] = mkstemp(".candidate-", parent);
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorText(e, (e as { pyFilename?: string }).pyFilename ?? parent) });
    }
    try {
      let off = 0;
      while (off < data.length) off += writeSync(fd, data, off);
      const owned = fd;
      fd = null;
      closeSync(owned);
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorText(e, null) });
    }
    try {
      chmodSync(tmp, mode === null ? defaultMode() : mode);
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorText(e, tmp) });
    }
    try {
      renameSync(tmp, path);
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorText(e, tmp, path) });
    }
    tmp = null;
  } catch (e) {
    const pyText = (e as { pyText?: unknown }).pyText;
    if (typeof pyText !== "string") throw e;
    failure = `cannot write ${path}: ${pyText}${context}`;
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

/** Where this machine notes that it wrote `record` for `cdir`: in the user's own configuration, by its hash. The
 * record lies in the project, so a project can bring one, with snapshots, and a revert would write what it says. */
function madeHere(cdir: string, record: Uint8Array): string {
  return osPath.join(userConfigDir(), "candidates", sha256(utf8Encode(`${cdir}\n${sha256(record)}`)));
}

/** write_record(cdir, doc) */
export function writeRecord(cdir: string, doc: Dict, context = ""): void {
  const bytes = utf8Encode(dumps(doc, { indent: 2 }) + "\n");
  writeBytesAtomic(madeHere(cdir, bytes), new Uint8Array(), 0o600, context);
  writeBytesAtomic(osPath.join(cdir, RECORD), bytes, null, context);
}

interface OtherCandidate {
  id: string;
  /** It has an outcome.md: kept or rejected. */
  decided: boolean;
  reverted: boolean;
  began: string;
  /** Its recorded files by real path. */
  files: Map<string, Dict>;
}

/** Every candidate under `dir` but `cid`, as its record has it. Read as data only: a record from another machine counts,
 * since the edit it tells of came with it, and its paths are only compared. With `decidedOnly` no other is read, so a
 * broken record never stops a revert. */
function otherCandidates(dir: string, cid: string, appRoot: string, decidedOnly = false): OtherCandidate[] {
  const stateRoot = osPath.dirname(dir);
  const out: OtherCandidate[] = [];
  for (const id of osPath.isdir(dir) ? readdirSync(dir).sort(compareCodePoints) : []) {
    const path = osPath.join(dir, id, RECORD);
    if (id === cid || !osPath.isfile(path)) continue;
    const decided = osPath.isfile(osPath.join(dir, id, OUTCOME));
    if (decidedOnly && !decided) continue;
    let doc: JsonValue = null;
    try {
      doc = loadsStrict(loadText(path) as string);
    } catch (e) {
      if (!(e instanceof BadJSON)) throw e;
    }
    const entries = isDict(doc) ? get(doc, "files") : null;
    if (!isDict(doc) || !Array.isArray(entries)) {
      if (decided) continue;
      die(`refused: ${path} is not a candidate record, so nothing says whether that candidate's edit is still in the app. ` +
        `Nothing written: restore that file, or write ${OUTCOME} beside it once its edit is kept or undone`);
    }
    // A copy of a project keeps its app somewhere else: the recorded one is gone, or this state is not inside it but
    // inside the app given.
    const app = get(doc, "app");
    let root = typeof app === "string" && osPath.isabs(app) && osPath.isdir(app) ? osPath.realpath(app) : appRoot;
    if (inside(appRoot, stateRoot) && !inside(root, stateRoot)) root = appRoot;
    const files = new Map<string, Dict>();
    for (const entry of entries) {
      const rel = isDict(entry) ? get(entry, "path") : null;
      if (typeof rel === "string") files.set(osPath.normpath(osPath.join(root, rel)), entry as Dict);
    }
    const began = get(doc, "began_at");
    out.push({ id, decided, reverted: get(doc, "reverted_at") !== null, began: typeof began === "string" ? began : "", files });
  }
  return out.sort((x, y) => compareCodePoints(y.began, x.began) || compareCodePoints(y.id, x.id));
}

/** The candidates, newest first, whose undecided edit may be what `real` holds now (its sha256 is `sha`). */
function openOn(others: readonly OtherCandidate[], real: string, sha: string): string[] {
  return others.filter((c) => {
    const entry = c.files.get(real);
    if (entry === undefined || c.decided || get(entry, "sha256") === sha) return false;
    if (get(entry, "after_sha256") === sha) return true;
    // Begun and never edited, or reverted by hand: a later candidate, decided since, found the same original there.
    const passed = others.some((later) => later.decided && later.began >= c.began &&
      later.files.has(real) && get(later.files.get(real) as Dict, "sha256") === get(entry, "sha256"));
    return !c.reverted && !passed;
  }).map((c) => c.id);
}

/** target_of(doc, entry, state_dir): the live path of a recorded file. */
export function targetOf(doc: Dict, entry: Dict, stateDir: string): string {
  const appRoot = osPath.realpath(doc.get("app") as string);
  const rel = get(entry, "path");
  if (typeof rel !== "string" || osPath.isabs(rel)) {
    die(`bad input: candidate record names ${pyRepr(rel)}, not a relative path`);
  }
  const path = osPath.normpath(osPath.join(appRoot, rel));
  const stateRoot = osPath.realpath(stateDir);
  const why = placeRefusal(appRoot, osPath.relpath(path, appRoot));
  if (why !== null) die(why);
  if (!inside(appRoot, path) || path === stateRoot || inside(stateRoot, path)) {
    die(`refused: recorded path ${rel} resolves to ${path}, outside the ` + "app or inside the state location");
  }
  if (!noSymlink(path)) {
    die(`refused: ${path} is or passes through a symlink now, which ` + "begin did not record; nothing restored");
  }
  return path;
}

/** checked_snapshot(cdir, entry): the snapshot's bytes, refused unless they hash to the record. */
export function checkedSnapshot(cdir: string, entry: Dict): Uint8Array {
  const copy = snapshotPath(cdir, entry.get("path") as string);
  if (!osPath.isfile(copy)) die(`refused: the snapshot ${copy} is missing; nothing restored`);
  const data = readBytes(copy);
  if (sha256(data) !== get(entry, "sha256")) {
    die(`refused: the snapshot ${copy} does not match its recorded ` + "sha256; nothing restored");
  }
  return data;
}

interface Args {
  state_dir: string;
  id: string;
  app: string;
  paths: string[] | undefined;
  force: boolean | undefined;
  stats_args: string[] | undefined;
}

/** cmd_begin(a) */
export function cmdBegin(a: Args): number {
  const cdir = candidateDir(a.state_dir, a.id);
  if (osPath.lexists(osPath.join(cdir, RECORD))) {
    die(
      `refused: ${osPath.join(cdir, RECORD)} already exists: this ` +
        "candidate's originals are recorded, and a second snapshot would " +
        "record the edit as the original. Use a new --id",
    );
  }
  // openOn would take this candidate for decided from the start, so the next begin would record its unproven edit.
  if (osPath.lexists(osPath.join(cdir, OUTCOME))) {
    die(`refused: ${osPath.join(cdir, OUTCOME)} already exists, so candidate ${pyRepr(a.id)} would count as decided before ` +
      "its edit is made, and the next candidate could record that unproven edit as the original. Nothing written. Use a new --id");
  }
  const [appRoot, files] = surfacePaths(a.app, a.state_dir, a.paths ?? []);
  const surfaces = files.map(([rel, real]) => ({ rel, real, data: readBytes(real) }));
  const others = otherCandidates(osPath.dirname(cdir), a.id, appRoot);
  for (const { rel, real, data } of surfaces) {
    const open = openOn(others, real, sha256(data));
    if (open.length === 0) continue;
    die(`refused: nothing was decided about candidate ${open.map((id) => pyRepr(id)).join(", ")}, and ${rel} is not the ` +
      "original recorded for it, so a snapshot now would record an unproven edit as the original. Nothing written. If that " +
      "edit is still in the file, finish that candidate, or undo it with `evalup candidate revert` and its --id (it restores " +
      `the whole file as it was before that candidate${open.length > 1 ? "; undo them in the order named, newest first" : ""}). ` +
      `If it was kept, or is gone already, write ${osPath.join(osPath.dirname(cdir), "<its id>", OUTCOME)} saying so, then ` +
      "begin again");
  }
  const entries: Dict[] = [];
  for (const { rel, real, data } of surfaces) {
    const mode = statSync(real).mode & 0o777;
    writeBytesAtomic(snapshotPath(cdir, rel), data);
    entries.push(pyDict<JsonValue>({ path: rel, sha256: sha256(data), mode }));
  }
  const doc = pyDict<JsonValue>({ schema_version: SCHEMA_VERSION, id: a.id, app: appRoot, began_at: now(), files: entries });
  writeRecord(cdir, doc);
  printStdout(
    dumps(
      pyDict<JsonValue>({
        candidate: a.id,
        record: osPath.join(cdir, RECORD),
        snapshotted: entries.map((e) => e.get("path") as JsonValue),
      }),
      { indent: 2 },
    ),
  );
  return 0;
}

/** cmd_diff(a) */
export function cmdDiff(a: Args): number {
  const cdir = candidateDir(a.state_dir, a.id);
  const doc = loadRecord(cdir, a.app);
  const chunks: string[] = [];
  const changed: string[] = [];
  let sameEdit = get(doc, "diffed_at") !== null && get(doc, "reverted_at") === null;
  for (const entry of doc.get("files") as Dict[]) {
    const real = targetOf(doc, entry, a.state_dir);
    const before = checkedSnapshot(cdir, entry);
    if (!osPath.isfile(real)) die(`refused: ${real} no longer exists`);
    const after = readBytes(real);
    sameEdit &&= get(entry, "after_sha256") === sha256(after);
    entry.set("after_sha256", sha256(after));
    if (entry.get("after_sha256") === get(entry, "sha256")) continue;
    const path = entry.get("path") as string;
    changed.push(path);
    const old = splitlines(utf8Decode(before, "replace"), true);
    const neu = splitlines(utf8Decode(after, "replace"), true);
    for (const line of unifiedDiff(old, neu, "a/" + path, "b/" + path)) {
      chunks.push(line.endsWith("\n") ? line : line + "\n\\ No newline at end of file\n");
    }
  }
  if (changed.length === 0) {
    die("refused: no surface file differs from its snapshot -- apply the " + "edit first (nothing written)");
  }
  // openOn takes a decided candidate's edit for settled, so one made since must not go on its record.
  if (!sameEdit && osPath.isfile(osPath.join(cdir, OUTCOME))) {
    die(`refused: ${osPath.join(cdir, OUTCOME)} exists, so candidate ${pyRepr(a.id)} is decided, and the app's files hold a ` +
      "change its record does not have as the decided one. Nothing written. If it is another candidate's edit, give that --id. " +
      `If it is a new edit, take it out by hand (reverting ${pyRepr(a.id)} can undo more than that), run \`evalup candidate ` +
      "begin` with a new --id, then make it again: a candidate begun over it would record it as the original");
  }
  const patch = osPath.join(cdir, "diff.patch");
  writeBytesAtomic(patch, utf8Encode(chunks.join("")));
  // When the edit went in: a second diff of the same edit does not move it, so a run made since is still that edit's.
  if (!sameEdit) doc.set("diffed_at", now());
  doc.delete("reverted_at");
  writeRecord(cdir, doc);
  printStdout(dumps(pyDict<JsonValue>({ candidate: a.id, diff: patch, changed }), { indent: 2 }));
  return 0;
}

/** cmd_revert(a) */
export function cmdRevert(a: Args): number {
  const cdir = candidateDir(a.state_dir, a.id);
  const doc = loadRecord(cdir, a.app);
  const plan: [Dict, string, Uint8Array][] = [];
  const others = a.force ? [] : otherCandidates(osPath.dirname(cdir), a.id, doc.get("app") as string, true);
  for (const entry of doc.get("files") as Dict[]) {
    const real = targetOf(doc, entry, a.state_dir);
    const data = checkedSnapshot(cdir, entry);
    if (osPath.lexists(real) && !osPath.isfile(real)) {
      die(`refused: ${real} is no longer a regular file; nothing ` + "restored");
    }
    const current = osPath.isfile(real) ? sha256File(real) : null;
    if (current === get(entry, "sha256")) continue;
    const after = get(entry, "after_sha256");
    if (current !== null && after !== null && current !== after && !a.force) {
      die(
        `refused: ${real} changed since the candidate's edit was ` +
          "diffed (it is neither the snapshot nor the diffed edit), " +
          "so someone else edited it; nothing restored. --force " +
          "restores the snapshot anyway, losing that change",
      );
    }
    // Never diffed, so nothing says the edit in the file is this candidate's: a later one's kept edit is not.
    const later = current === null || after !== null ? undefined : others.find((c) => c.decided &&
      c.began >= String(get(doc, "began_at")) && c.files.has(real) && get(c.files.get(real) as Dict, "sha256") !== current);
    if (later !== undefined) {
      die(`refused: candidate ${pyRepr(later.id)} was begun on ${real} after this one and decided, and this one's edit was ` +
        `never diffed, so the file may hold ${pyRepr(later.id)}'s edit; nothing restored. If this candidate's edit is not in ` +
        `the file, write ${osPath.join(cdir, OUTCOME)} saying so instead. --force restores the snapshot anyway, losing what ` +
        "the file holds now");
    }
    plan.push([entry, real, data]);
  }
  const restored: string[] = [];
  for (const [entry, real, data] of plan) {
    let mode = get(entry, "mode");
    if (!isInt(mode) || !(0 <= mode && mode <= 0o777)) mode = null;
    writeBytesAtomic(
      real,
      data,
      mode === null ? null : Number(mode),
      restored.length > 0 ? ` (already restored and verified: ${pyRepr(restored)})` : " (nothing restored)",
    );
    if (sha256File(real) !== get(entry, "sha256")) {
      die(
        `restored ${real}, but its sha256 does not match the ` +
          `snapshot's: check it by hand (restored before it: ` +
          `${pyRepr(restored)})`,
      );
    }
    restored.push(entry.get("path") as string);
  }
  // When the edit came out: a second revert, with nothing to restore, does not move it.
  if (restored.length > 0 || get(doc, "reverted_at") === null) doc.set("reverted_at", now());
  writeRecord(cdir, doc, ` (every file holds its original; restored: ${pyRepr(restored)})`);
  printStdout(
    dumps(
      pyDict<JsonValue>({
        candidate: a.id,
        restored,
        already_original: (doc.get("files") as Dict[])
          .map((e) => e.get("path") as JsonValue)
          .filter((p) => !restored.some((r) => r === p)),
        verified: true,
      }),
      { indent: 2 },
    ),
  );
  return 0;
}

/** cmd_gate(a) */
export function cmdGate(a: Args): number {
  const cdir = candidateDir(a.state_dir, a.id);
  loadRecord(cdir, a.app);
  let args = [...(a.stats_args ?? [])];
  if (args.length > 0 && args[0] === "--") args = args.slice(1);
  // stats' own parser, so a file is what stats takes it for whatever the order.
  const parsed = argumentParser("evalup stats").parseArgs(args);
  const [champion, candidate] = [parsed["baseline"] as string | null, parsed["candidate"] as string | null];
  const noise = parsed["noise_floor"] as string[] | null;
  if (noise === null || champion === null || candidate === null) {
    die(
      "refused: the holdout decision is `evalup candidate gate --state-dir <state> --app <app> --id <id> -- <champion> " +
        "<candidate> --noise-floor <noise-a> <noise-b> " +
        `[--candidate-looks <N>]\`; these arguments have no ${noise === null ? "--noise-floor" : "candidate file"}`,
    );
  }
  const looks = requireOneSeal(osPath.join(osPath.realpath(a.state_dir), "reports"),
    { champion, candidate, noise: noise as [string, string] });
  const said = parsed["candidate_looks"] as number | bigint | null;
  if (said === null) args.unshift("--candidate-looks", String(looks));
  else if (Number(said) !== looks) {
    die(`refused: --candidate-looks ${said}, and the seal record names ${looks} candidate run(s), this one included: pass ` +
      `${looks}, or leave the flag out. Nothing decided or saved`);
  }
  const proc = Bun.spawnSync([...scriptArgv(STATS), ...args], {
    ...spawnEnv(),
    stdin: "inherit",
    stdout: "pipe",
    stderr: "pipe",
  });
  // text=True, encoding="utf-8": strict, universal newlines.
  const stdout = decodeTextFile(proc.stdout);
  const stderr = decodeTextFile(proc.stderr);
  const signal = proc.signalCode;
  const returncode = proc.exitCode ?? -(typeof signal === "string" ? signalNumber(signal) : (signal ?? 0));
  if (returncode !== 0) {
    writeStdout(withoutIds(stdout, [champion, candidate, ...noise]));
    writeStderr(stderr);
    return returncode;
  }
  let doc: JsonValue;
  try {
    doc = loadsStrict(stdout);
  } catch (e) {
    if (!(e instanceof BadJSON)) throw e;
    die(`stats printed no JSON object (${e.message}); nothing saved`);
  }
  if (!isDict(doc)) die("stats printed no JSON object; nothing saved");
  // Every case here is sealed: the counts stay, and no id leaves (#319).
  for (const key of ["cases_only_in_baseline_ids", "cases_only_in_candidate_ids"]) doc.delete(key);
  const lost = get(doc, "lost_passes");
  if (isDict(lost)) lost.delete("case_ids");
  const text = dumps(doc, { indent: 2 }) + "\n";
  writeBytesAtomic(osPath.join(cdir, GATE), utf8Encode(text));
  writeStdout(text);
  return 0;
}

/** What stats refused, with no sealed id: it names a case it cannot read. */
function withoutIds(text: string, files: readonly string[]): string {
  const ids = new Set<string>();
  for (const path of files) {
    for (const line of osPath.isfile(path) ? splitlines(loadText(path) as string) : []) {
      try {
        const row = loadsStrict(line);
        const id = isDict(row) ? get(row, "case_id") : null;
        if (typeof id === "string" && id) ids.add(id);
      } catch (e) {
        if (!(e instanceof BadJSON)) throw e;
      }
    }
  }
  return [...ids].sort((a, b) => b.length - a.length).reduce((said, id) => said.replaceAll(id, "<a sealed case>"), text);
}

/** A signal's number, for Python's negative returncode of a child killed by one. */
function signalNumber(name: string): number {
  return (osConstants.signals as Record<string, number | undefined>)[name] ?? 0;
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({ description: DESCRIPTION });
  addVersionFlag(ap);
  const sub = ap.addSubparsers({ dest: "command", required: true });
  for (const [name, helptext] of [
    ["begin", "snapshot the surface files, before " + "the edit"],
    ["diff", "write diff.patch, after the edit"],
    ["revert", "restore the snapshot and verify it"],
    ["gate", "run the holdout decision and save it " + "as holdout-gate.json"],
  ] as const) {
    const p = sub.addParser(name, { help: helptext });
    p.addArgument("--state-dir", { required: true, help: "the state location, e.g. <app>/.evalup" });
    p.addArgument("--id", { required: true, help: "the candidate id: <state>/candidates/<id>/" });
    p.addArgument("--app", { required: true, help: "the app's root" });
    if (name === "begin") p.addArgument("paths", { nargs: "+", metavar: "path", help: "a surface file, relative to --app" });
    if (name === "revert") {
      p.addArgument("--force", { action: "store_true", help: "restore even a file someone else changed " + "since the edit" });
    }
    if (name === "gate") p.addArgument("stats_args", { nargs: REMAINDER, help: "the arguments for `evalup stats`" });
  }
  const ns = ap.parseArgs(argv);
  const a: Args = {
    state_dir: ns["state_dir"] as string,
    id: ns["id"] as string,
    app: ns["app"] as string,
    paths: ns["paths"] as string[] | undefined,
    force: ns["force"] as boolean | undefined,
    stats_args: ns["stats_args"] as string[] | undefined,
  };
  const command = ns["command"] as string;
  if (command === "begin") return cmdBegin(a);
  if (command === "diff") return cmdDiff(a);
  if (command === "revert") return cmdRevert(a);
  return cmdGate(a);
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
