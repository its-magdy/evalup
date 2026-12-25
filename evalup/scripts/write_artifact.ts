// Write a Markdown artifact into the state location, from a draft or stdin: a 1:1 port of write_artifact.py
// (docs/ts-port-handoff.md, stage 2a). The Python module's docstring is the documentation (and its --help text);
// each function here names its Python twin.
//
// Where the port differs in form, not in result:
//   - die() exits at once, where Python's SystemExit runs the `finally` blocks on its way out; write_atomic
//     therefore cleans up its temp file before it dies.
//   - tempfile.mkstemp is written out: the same prefix, directory, flags (O_EXCL, O_NOFOLLOW) and mode 0600, so an
//     OS error names the same kind of path.
import { randomInt } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isatty } from "node:tty";

import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  type MakedirsError,
  SIM_EXPERIMENT,
  SIM_REPORT_HEADER,
  addVersionFlag,
  die,
  makedirs,
  noDotPart,
  rootLink,
  osErrorStr,
  osPath,
  printStdout,
  stateLike,
  unsafeCaseId,
} from "./_common.ts";
import { PyValueError, dumps, pyDict } from "./_pyjson.ts";
import { pyRepr, strip, utf8Decode, utf8Encode } from "./_pystr.ts";

// The Python's module docstring, which its --help printed whole (RawDescriptionHelpFormatter).
const DESCRIPTION = [
  "Write a Markdown artifact into the state location, from a draft or stdin.",
  "",
  "Why this exists (#106): when a skill runs inside a Claude Code subagent, the",
  "harness refuses the Write tool on `findings.md` and `report.md` (\"Subagents",
  "should return findings as text, not write report files\"). It goes by the",
  "file's name: a draft such as `drafts/findings.txt` and other `.md` files",
  "(rubrics) are allowed, and so is an Edit to a file that already exists. So",
  "creating or replacing one of those two goes through this script:",
  "",
  "  1. Write the full text to a draft, <draft> = `<state>/drafts/<name>.txt`.",
  "  2. Run this, as ONE command on one line (`reports/<run-id>/report.md` in",
  "     place of `findings.md` for a run's report):",
  "",
  "  evalup write-artifact --state-dir <state> findings.md --from <draft> --move",
  "",
  "Optimize writes a candidate's `candidates/<id>/reflection.md` and",
  "`candidates/<id>/outcome.md` the same way.",
  "",
  "Later changes to the file are Edits. If this call is denied too, put the",
  "file's full text in the final message, so the parent session can save it.",
  "",
  "The destination is relative to --state-dir (an absolute one is allowed) and",
  "must resolve, symlinks followed, to `findings.md`, a `.md` file under",
  "`reports/`, or one of a candidate's two files above, inside that directory:",
  "this writes prose artifacts only, never a run's or a candidate's records, a",
  "case file or a file outside the state. A candidate's file is named directly:",
  "no `..` and no symlink on the way to it. --state-dir must be a",
  "state location: it holds adapter.yaml, profile.yaml or drafts/, or is named",
  "`.evalup`, and is not your home directory or above it.",
  "Missing parent directories inside it are created. An",
  "existing file is replaced whole and atomically (never appended to); the",
  "output says `\"replaced\": true` when it was. Without --from the text is read",
  "from stdin. Empty text is refused, since a blank findings.md is never meant.",
  "--move deletes the draft once the artifact is written, and only a draft:",
  "a regular file (not a symlink) inside `<state>/drafts/`.",
  "",
  "A run's report.md beside `simulations/experiment.json` (the run used",
  "--experimental-simulate, #33 2b) must carry _common.SIM_REPORT_HEADER, the",
  "line `evalup sim-run section` prints, or nothing is written.",
  "",
  "Prints one JSON object on stdout: {\"wrote\", \"bytes\", \"replaced\", \"moved\"}.",
  "Exit 0 on success, 2 on bad input ({\"error\": ...} on stdout, like every",
  "script here).",
  "",
  "Usage:",
  "  evalup write-artifact --state-dir <state> <dest.md> [--from <draft>] [--move]",
].join("\n");

/** str(OSError) with no filename, or with two (`'a' -> 'b'`, as os.replace words it). */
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

/** inside: true when `path` is strictly below `root` (both already realpath'd). */
function inside(root: string, path: string): boolean {
  return path !== root && osPath.commonpath([root, path]) === root;
}

/** Whether `rel` is one of the two prose files optimize keeps in a candidate's directory. The rest of that directory is
 * what `candidate` reverts and decides from. */
function isCandidateProse(rel: string): boolean {
  const [top, id, name, ...deeper] = rel.split("/");
  return top === "candidates" && id !== undefined && unsafeCaseId(id) === null &&
    (name === "reflection.md" || name === "outcome.md") && deeper.length === 0;
}

/** `path` as the caller spelled it, relative to the state location `root`, no symlink below it followed. Links above it
 * do not count (macOS's /tmp is one), so the outermost parent that resolves to `root` is taken. */
function namedRel(root: string, path: string): string | null {
  const full = osPath.abspath(path);
  let rel: string | null = null;
  for (let at = osPath.dirname(full); ; at = osPath.dirname(at)) {
    if (osPath.realpath(at) === root) rel = osPath.relpath(full, at);
    if (at === osPath.dirname(at)) return rel;
  }
}

/** resolve_dest: the destination's real path, or die saying why it is refused. */
function resolveDest(stateDir: string, dest: string): string {
  if (!osPath.isdir(stateDir)) die(`bad input: --state-dir ${stateDir}: not a directory`);
  const linked = rootLink(stateDir);
  if (linked !== null) die(linked);
  const root = osPath.realpath(stateDir);
  if (!stateLike(root, "drafts")) {
    die(
      `refused: --state-dir ${stateDir} is not a state location: it holds no adapter.yaml, profile.yaml or drafts/, ` +
        "or it is your home directory or above it",
    );
  }
  const joined = osPath.isabs(dest) ? dest : osPath.join(root, dest);
  const real = osPath.realpath(joined);
  if (!inside(root, real)) {
    die(`refused: ${dest} resolves to ${real}, outside the state ` + `location ${root}`);
  }
  if (!real.endsWith(".md")) {
    die(`refused: ${dest} resolves to ${real}, not a .md file; this ` + "script writes Markdown artifacts only");
  }
  if (osPath.lexists(real) && !osPath.isfile(real)) die(`refused: ${real} exists and is not a regular file`);
  // The whole of what the skills write here. A state location can be a repository's root, where CLAUDE.md, AGENTS.md
  // and a skill's SKILL.md are Markdown too.
  const rel = osPath.relpath(real, root);
  const named = namedRel(root, joined);
  // An outcome.md says its candidate is decided, so a link must not turn a write to another file into one, or one
  // candidate's into another's.
  if (named?.startsWith("candidates/") || rel.startsWith("candidates/")) {
    if (named !== rel || dest.split("/").includes("..")) {
      die(`refused: ${dest} resolves to ${real}; name a candidate's file directly, with no .. and no symlink`);
    }
  }
  if (rel !== "findings.md" && !(rel.startsWith("reports/") && noDotPart(rel)) && !isCandidateProse(rel)) {
    die(
      `refused: ${dest} is not findings.md, under reports/, or a candidate's candidates/<id>/reflection.md or ` +
        "outcome.md, the only places in the state this writes",
    );
  }
  return real;
}

/** check_movable: --move deletes `src`, so it must be a draft inside `<state>/drafts/`. */
function checkMovable(stateDir: string, src: string): void {
  const drafts = osPath.join(osPath.realpath(stateDir), "drafts");
  const real = osPath.join(osPath.realpath(osPath.dirname(osPath.abspath(src))), osPath.basename(src));
  if (osPath.islink(real) || !osPath.isfile(real) || !inside(drafts, real)) {
    die(
      "refused: --move deletes only a draft, a regular file inside " +
        `${drafts}; ${src} is not one (nothing was written)`,
    );
  }
}

/** sys.stdin is None: fd 0 is not open. */
function stdinClosed(): boolean {
  try {
    fstatSync(0);
    return false;
  } catch {
    return true;
  }
}

/** read_text: the text verbatim, as utf-8 with newlines untouched. */
function readText(src: string | null): string {
  const name = src !== null ? src : "stdin";
  // Python dies here from inside its try; SystemExit passes the except clauses, so this is the same.
  if (src === null && (stdinClosed() || isatty(0))) die("bad input: no --from and no text on stdin");
  let bytes: Uint8Array;
  try {
    if (src !== null) {
      if (src.includes("\0")) throw new PyValueError("embedded null byte");
      bytes = readFileSync(src);
    } else {
      bytes = readFileSync(0);
    }
  } catch (e) {
    if (e instanceof PyValueError) throw e;
    die(`bad input: ${osErrorText(e, src)}`);
  }
  try {
    return utf8Decode(bytes, "strict");
  } catch (e) {
    if (!(e instanceof PyValueError)) throw e;
    die(`bad input: ${name}: not valid utf-8 text: ${e.message}`);
  }
}

/** check_sim_header: a run's report.md beside `simulations/experiment.json` must carry SIM_REPORT_HEADER. */
function checkSimHeader(real: string, text: string): void {
  if (osPath.basename(real) !== "report.md") return;
  const marker = osPath.join(osPath.dirname(real), SIM_EXPERIMENT);
  if (osPath.isfile(marker) && !text.includes(SIM_REPORT_HEADER)) {
    die(
      "refused: this run used --experimental-simulate " +
        `(${marker}), so its report.md must carry the header line ` +
        "`evalup sim-run section` prints, word for word: " +
        `${pyRepr(SIM_REPORT_HEADER)} (nothing was written)`,
    );
  }
}

/** existing_mode: the mode to write `path` with: its own when it exists, else what a plain open would give it
 * under the current umask. */
function existingMode(path: string): number {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    const umask = process.umask();
    return 0o666 & ~umask;
  }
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

/** write_atomic: replace `path` whole, so a reader sees the old file or the new one. */
function writeAtomic(path: string, text: string): void {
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
      [fd, tmp] = mkstemp(".write-artifact-", parent);
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorText(e, (e as { pyFilename?: string }).pyFilename ?? parent) });
    }
    const bytes = utf8Encode(text);
    try {
      let off = 0;
      while (off < bytes.length) off += writeSync(fd, bytes, off);
      const owned = fd;
      fd = null;
      closeSync(owned);
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorText(e, null) });
    }
    // mkstemp makes the file 0600; give it the mode a plain open would.
    try {
      chmodSync(tmp, existingMode(path));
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
    failure = `cannot write output: ${pyText}`;
  } finally {
    if (fd !== null) closeSync(fd);
    if (tmp !== null && osPath.exists(tmp)) unlinkSync(tmp);
  }
  if (failure !== null) die(failure);
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({ description: DESCRIPTION });
  ap.addArgument("dest", {
    help: "the artifact, relative to --state-dir, " + "e.g. findings.md, reports/<run-id>/report.md or candidates/<id>/outcome.md",
  });
  ap.addArgument("--state-dir", { required: true, help: "the state location, e.g. <app>/.evalup" });
  ap.addArgument("--from", { dest: "src", metavar: "FILE", help: "read the text from FILE (default: stdin)" });
  ap.addArgument("--move", { action: "store_true", help: "delete the --from file after a successful write" });
  addVersionFlag(ap);
  const a = ap.parseArgs(argv);
  const src = (a["src"] as string | null) ?? null;
  const stateDir = a["state_dir"] as string;
  const move = a["move"] as boolean;
  if (move && src === null) die("bad input: --move needs --from");
  const real = resolveDest(stateDir, a["dest"] as string);
  if (move) checkMovable(stateDir, src as string);
  if (src !== null && osPath.exists(src) && osPath.realpath(src) === real) {
    die("bad input: --from and the destination are the same file: " + `${real}`);
  }
  const text = readText(src);
  if (!strip(text)) die("bad input: the text is empty; nothing was written");
  checkSimHeader(real, text);
  const replaced = osPath.isfile(real);
  writeAtomic(real, text);
  let moved = false;
  if (move) {
    try {
      unlinkSync(src as string);
      moved = true;
    } catch (e) {
      die(`wrote ${real}, but cannot delete --from: ${osErrorText(e, src)}`);
    }
  }
  printStdout(dumps(pyDict({ wrote: real, bytes: utf8Encode(text).length, replaced, moved })));
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
