// Generate a self-contained static HTML trace/annotation viewer. The loading is a 1:1 port of build_review_viewer.py,
// and a function that names a Python twin follows it; what the page shows and saves has moved on since (#314, #315).
// The workflow and the annotation lines are in skills/analyze/references/annotation-ux.md.
//
// A record is evidence to show, not a schema to enforce: extra keys are ignored, a field of the wrong shape is dropped
// and named on the page. `cost_usd` and `stage_costs` are shown when a record holds them; run_cases writes neither, so
// a runner's own run shows no cost (`evalup score-cost` computes it for the run). A file with no record in it is a
// "nothing to review" page, since a fresh run can have none; a directory with none is an error, since there it means a
// wrong path or --glob (unless its cases are sealed).
//
// Where the port differs in form, not in result:
//   - pathlib is written out below (TypeScript only): the parts of PurePosixPath the script reads (str, name,
//     parent, a child, sorting) and Path.glob as CPython 3.11 selects (its _Selector classes, fnmatch.translate).
//     fnmatch's interior `*` is an atomic group, which _pyre refuses, so the translated pattern is matched by its
//     pieces: each one-character piece through _pyre, the `*`s by the atomic group's own rule (the earliest match
//     of the fixed run that follows, never revisited).
//   - CSS, JS, PAGE and EMPTY_PAGE are String.raw. A backtick, and every non-ASCII
//     character, is written as an interpolation (${"`"}, ${"—"}): Bun turns non-ASCII template text into a \u
//     escape, which String.raw keeps as six characters.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  addVersionFlag,
  die,
  loadJson,
  loadJsonl,
  osPath,
  outputRefusal,
  writeOutput,
  printStderr,
} from "./_common.ts";
import { ignorePage } from "./_ignore.ts";
import { SequenceMatcher } from "./_difflib.ts";
import {
  type JsonValue,
  PyDict,
  type PyKey,
  PyValueError,
  dumps,
  get,
  isDict,
  items,
  loads,
  pyEq,
  pyTypeName,
  truthy,
} from "./_pyjson.ts";
import { float, isFloat, isInt, isNumber, pyRound, toNumber } from "./_pynum.ts";
import { type Pattern, compile } from "./_pyre.ts";
import {
  cpArray,
  cpLen,
  cpSlice,
  compareCodePoints,
  htmlEscape,
  lower,
  pyRepr,
  pyStr,
  sortedStrs,
  split,
  strip,
  utf8Decode,
} from "./_pystr.ts";

type Dict = PyDict<JsonValue>;

const DESCRIPTION =
  "Build a self-contained static HTML trace/annotation " +
  "viewer from a run's case records and (optionally) an " +
  "existing JSONL annotations file. See " +
  "skills/analyze/references/annotation-ux.md.";

// Longer text is shown to here, with all of it one click away (textBlock).
const TRUNCATE_AT = 4000;

// ---------------------------------------------------------------------------------------------------------------
// TypeScript only: pathlib (PurePosixPath and Path.glob, CPython 3.11) and fnmatch.translate.

/** An OSError pathlib lets through: anything but ENOENT, ENOTDIR, EBADF, ELOOP (pathlib._ignore_error). */
function ignoredError(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EBADF" || code === "ELOOP";
}

/** PermissionError: EACCES or EPERM. */
function permissionError(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === "EACCES" || code === "EPERM";
}

/** A PurePosixPath: a root ("", "/" or "//") and its parts, "." and empty parts dropped. */
class PPath {
  readonly root: string;
  readonly parts: readonly string[];
  constructor(root: string, parts: readonly string[]) {
    this.root = root;
    this.parts = parts;
  }

  /** pathlib.Path(text). */
  static of(text: string): PPath {
    const [root, rel] = splitroot(text);
    return new PPath(root, rel.split("/").filter((x) => x !== "" && x !== "."));
  }

  /** str(path). */
  toString(): string {
    const body = this.parts.join("/");
    if (this.root) return this.root + body;
    return body || ".";
  }

  /** path.name. */
  get name(): string {
    return this.parts.length > 0 ? (this.parts.at(-1) as string) : "";
  }

  /** path.parent. */
  get parent(): PPath {
    return this.parts.length === 0 ? this : new PPath(this.root, this.parts.slice(0, -1));
  }

  /** path / name, for a name that is one component (_make_child_relpath). */
  child(name: string): PPath {
    return new PPath(this.root, [...this.parts, name]);
  }

  /** Path.exists(): os.stat, an ignored error (or a NUL) is false, any other OSError is raised. */
  exists(): boolean {
    return statOf(this.toString()) !== null;
  }

  /** Path.is_dir(). */
  isDir(): boolean {
    return statOf(this.toString())?.isDirectory() ?? false;
  }

  /** Path.is_file(). */
  isFile(): boolean {
    return statOf(this.toString())?.isFile() ?? false;
  }
}

/** os.stat for pathlib's predicates: null where pathlib answers false. */
function statOf(path: string): ReturnType<typeof statSync> | null {
  if (path.includes("\0")) return null;
  try {
    return statSync(path);
  } catch (e) {
    if (ignoredError(e)) return null;
    throw e;
  }
}

/** _PosixFlavour.splitroot. */
function splitroot(part: string): [string, string] {
  if (part.startsWith("/")) {
    let k = 0;
    while (k < part.length && part[k] === "/") k++;
    return [k === 2 ? "//" : "/", part.slice(k)];
  }
  return ["", part];
}

/** sorted() of paths: by their parts (the root first), each compared by code point. */
function comparePaths(a: PPath, b: PPath): number {
  const pa = a.root ? [a.root, ...a.parts] : [...a.parts];
  const pb = b.root ? [b.root, ...b.parts] : [...b.parts];
  const n = Math.min(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const c = compareCodePoints(pa[i] as string, pb[i] as string);
    if (c !== 0) return c;
  }
  return pa.length - pb.length;
}

/** A ValueError or NotImplementedError from Path.glob, worded as pathlib words it. */
class GlobError extends Error {}

const STAR = Symbol("STAR");
type Piece = { kind: "lit"; ch: string } | { kind: "any" } | { kind: "never" } | { kind: "class"; re: Pattern };

/** fnmatch.translate(pat) (CPython 3.11), kept as its pieces: STAR, or a regex that matches one character. */
function translate(pat: string): (Piece | typeof STAR)[] {
  const p = cpArray(pat);
  const res: (Piece | typeof STAR)[] = [];
  let i = 0;
  const n = p.length;
  while (i < n) {
    const c = p[i] as string;
    i = i + 1;
    if (c === "*") {
      // compress consecutive `*` into one
      if (res.length === 0 || res.at(-1) !== STAR) res.push(STAR);
    } else if (c === "?") {
      res.push({ kind: "any" });
    } else if (c === "[") {
      let j = i;
      if (j < n && p[j] === "!") j = j + 1;
      if (j < n && p[j] === "]") j = j + 1;
      while (j < n && p[j] !== "]") j = j + 1;
      if (j >= n) {
        res.push({ kind: "lit", ch: "[" });
      } else {
        let stuff = p.slice(i, j).join("");
        if (!stuff.includes("-")) {
          stuff = stuff.replaceAll("\\", "\\\\");
        } else {
          const chunks: string[] = [];
          let k = p[i] === "!" ? i + 2 : i + 1;
          for (;;) {
            k = findIn(p, "-", k, j);
            if (k < 0) break;
            chunks.push(p.slice(i, k).join(""));
            i = k + 1;
            k = k + 3;
          }
          const chunk = p.slice(i, j).join("");
          if (chunk) chunks.push(chunk);
          else chunks[chunks.length - 1] += "-";
          // Remove empty ranges -- invalid in RE.
          for (let m = chunks.length - 1; m > 0; m--) {
            const prev = cpArray(chunks[m - 1] as string);
            const next = cpArray(chunks[m] as string);
            if (compareCodePoints(prev.at(-1) as string, next[0] as string) > 0) {
              chunks[m - 1] = prev.slice(0, -1).join("") + next.slice(1).join("");
              chunks.splice(m, 1);
            }
          }
          // Escape backslashes and hyphens for set difference (--). Hyphens that create ranges shouldn't be escaped.
          stuff = chunks.map((s) => s.replaceAll("\\", "\\\\").replaceAll("-", "\\-")).join("-");
        }
        // Escape set operations (&&, ~~ and ||).
        stuff = cpArray(stuff)
          .map((ch) => (ch === "&" || ch === "~" || ch === "|" ? "\\" + ch : ch))
          .join("");
        i = j + 1;
        if (!stuff) {
          // Empty range: never match.
          res.push({ kind: "never" });
        } else if (stuff === "!") {
          // Negated empty range: match any character.
          res.push({ kind: "any" });
        } else {
          if (stuff[0] === "!") stuff = "^" + stuff.slice(1);
          else if (stuff[0] === "^" || stuff[0] === "[") stuff = "\\" + stuff;
          res.push({ kind: "class", re: compile(`(?s:[${stuff}])`) });
        }
      }
    } else {
      res.push({ kind: "lit", ch: c });
    }
  }
  return res;
}

/** str.find(sub, start, end) over code points, for a one-character `sub`. */
function findIn(p: readonly string[], sub: string, start: number, end: number): number {
  for (let k = Math.max(start, 0); k < Math.min(end, p.length); k++) if (p[k] === sub) return k;
  return -1;
}

function pieceMatches(piece: Piece, ch: string): boolean {
  switch (piece.kind) {
    case "lit":
      return piece.ch === ch;
    case "any":
      return true;
    case "never":
      return false;
    case "class":
      return piece.re.fullmatch(ch) !== null;
  }
}

/** `fixed` at code point `at` of `name`. */
function fixedAt(fixed: readonly Piece[], name: readonly string[], at: number): boolean {
  if (at + fixed.length > name.length) return false;
  for (let k = 0; k < fixed.length; k++) if (!pieceMatches(fixed[k] as Piece, name[at + k] as string)) return false;
  return true;
}

/** re.compile(fnmatch.translate(pat)).fullmatch, as a predicate. The translated regex is the fixed pieces at the
 * start, then `(?>.*?FIXED)` for each interior star, then `.*` or `.*FIXED` at the end, then `\Z`: every fixed piece
 * matches one character, so each atomic group takes the earliest place its run matches and keeps it. */
function compileFnmatch(pat: string): (name: string) => boolean {
  const inp = translate(pat);
  return (text: string): boolean => {
    const name = cpArray(text);
    let pos = 0;
    let i = 0;
    const n = inp.length;
    // Fixed pieces at the start?
    while (i < n && inp[i] !== STAR) {
      if (pos >= name.length || !pieceMatches(inp[i] as Piece, name[pos] as string)) return false;
      pos += 1;
      i += 1;
    }
    if (i === n) return pos === name.length;
    while (i < n) {
      i += 1; // the STAR
      if (i === n) return true; // ".*" to the end
      const fixed: Piece[] = [];
      while (i < n && inp[i] !== STAR) {
        fixed.push(inp[i] as Piece);
        i += 1;
      }
      if (i === n) {
        // ".*FIXED\Z": FIXED is the last len(FIXED) characters, after pos.
        const at = name.length - fixed.length;
        return at >= pos && fixedAt(fixed, name, at);
      }
      // "(?>.*?FIXED)": the earliest place FIXED matches.
      let at = pos;
      while (at + fixed.length <= name.length && !fixedAt(fixed, name, at)) at += 1;
      if (at + fixed.length > name.length) return false;
      pos = at + fixed.length;
    }
    return true;
  };
}

interface DirEntryLike {
  name: string;
  /** DirEntry.is_dir(follow_symlinks) */
  isDir: (followSymlinks: boolean) => boolean;
}

/** os.scandir(path), listed. Raises the fs error. */
function scandir(path: PPath): DirEntryLike[] {
  const where = path.toString();
  return readdirSync(where, { withFileTypes: true }).map((d) => ({
    name: d.name,
    isDir: (follow: boolean): boolean => {
      if (d.isDirectory()) return true;
      if (!follow || !d.isSymbolicLink()) return false;
      try {
        return statSync(osPath.join(where, d.name)).isDirectory();
      } catch (e) {
        if ((e as { code?: unknown }).code === "ENOENT") return false;
        throw e;
      }
    },
  }));
}

/** Path.glob(pattern), listed (pathlib's _make_selector and its selectors). Raises GlobError. */
function pathGlob(self: PPath, pattern: string): PPath[] {
  if (!pattern) throw new GlobError(`Unacceptable pattern: ${pyRepr(pattern)}`);
  const [root, rel] = splitroot(pattern);
  if (root) throw new GlobError("Non-relative patterns are unsupported");
  const parts = rel.split("/").filter((x) => x !== "" && x !== ".");
  if (pattern.endsWith("/")) parts.push("");
  // A pattern of only "." parts leaves none, and _make_selector reads pattern_parts[0]: an IndexError, which
  // _load_dir does not catch (a traceback, exit 1).
  if (parts.length === 0) throw new Error("IndexError: tuple index out of range");
  // An empty first part (`./`, `.//`) is a _TerminatingSelector, which in 3.11 has no select_from: an
  // AttributeError, a traceback, exit 1.
  if (parts[0] === "") throw new Error("AttributeError: '_TerminatingSelector' object has no attribute 'select_from'");
  // _make_selector builds every selector before any is used, so a bad part is refused first.
  const matchers: ((name: string) => boolean)[] = [];
  for (const pat of parts) {
    if (!pat) break;
    if (pat !== "**" && pat.includes("**")) {
      throw new GlobError("Invalid pattern: '**' can only be an entire path component");
    }
    matchers.push(isWildcardPattern(pat) && pat !== "**" ? compileFnmatch(pat) : () => false);
  }
  const out: PPath[] = [];
  if (!self.isDir()) return out;
  selectFrom(parts, matchers, 0, self, out);
  return out;
}

/** _is_wildcard_pattern */
function isWildcardPattern(pat: string): boolean {
  return pat.includes("*") || pat.includes("?") || pat.includes("[");
}

/** The selector for parts[i] on `parent`: each path it yields is pushed onto `out`. */
function selectFrom(
  parts: readonly string[],
  matchers: readonly ((name: string) => boolean)[],
  i: number,
  parent: PPath,
  out: PPath[],
): void {
  // _TerminatingSelector
  if (i >= parts.length || !parts[i]) {
    out.push(parent);
    return;
  }
  const pat = parts[i];
  const dironly = i + 1 < parts.length;
  if (pat === "**") {
    // _RecursiveWildcardSelector
    const yielded = new Set<string>();
    iterateDirectories(parent, (start) => {
      const found: PPath[] = [];
      selectFrom(parts, matchers, i + 1, start, found);
      for (const p of found) {
        const key = p.toString();
        if (!yielded.has(key)) {
          out.push(p);
          yielded.add(key);
        }
      }
    });
    return;
  }
  if (isWildcardPattern(pat)) {
    // _WildcardSelector
    const match = matchers[i] as (name: string) => boolean;
    let entries: DirEntryLike[];
    try {
      entries = scandir(parent);
    } catch (e) {
      if (permissionError(e)) return;
      throw e;
    }
    for (const entry of entries) {
      if (dironly) {
        try {
          if (!entry.isDir(true)) continue;
        } catch (e) {
          if (permissionError(e)) return;
          if (!ignoredError(e)) throw e;
          continue;
        }
      }
      if (match(entry.name)) selectFrom(parts, matchers, i + 1, parent.child(entry.name), out);
    }
    return;
  }
  // _PreciseSelector
  try {
    const path = parent.child(pat);
    if (dironly ? path.isDir() : path.exists()) selectFrom(parts, matchers, i + 1, path, out);
  } catch (e) {
    if (permissionError(e)) return;
    throw e;
  }
}

/** _RecursiveWildcardSelector._iterate_directories, calling `visit` for each directory in turn. A PermissionError
 * ends the walk below the directory that raised it. */
function iterateDirectories(parent: PPath, visit: (start: PPath) => void): void {
  visit(parent);
  let entries: DirEntryLike[];
  try {
    entries = scandir(parent);
  } catch (e) {
    if (permissionError(e)) return;
    throw e;
  }
  for (const entry of entries) {
    let entryIsDir = false;
    try {
      entryIsDir = entry.isDir(false);
    } catch (e) {
      if (permissionError(e)) return;
      if (!ignoredError(e)) throw e;
    }
    if (entryIsDir) iterateDirectories(parent.child(entry.name), visit);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// loading

// A record is recognized by carrying at least one field this viewer actually renders (identity fields here, the
// rendered fields from RECORD_SHAPE below).
const RECORD_KEYS = ["case_id", "trace_id", "verdict", "prompt_surface"] as const;

/** is_record */
function isRecord(doc: unknown): doc is Dict {
  return isDict(doc) && [...RECORD_KEYS, ...RECORD_SHAPE.keys()].some((k) => (doc as Dict).has(k));
}

const RUN_DIR_GLOB = "cases/*/verdict.json";

/** load_records: [records, source_note, name]. `name` is the run path's, for the page's title. */
export function loadRecords(runPath: string, pattern: string | null = null): [Dict[], string, string] {
  const p = PPath.of(runPath);
  if (!p.exists()) die(`bad input: ${runPath}: no such file or directory`);
  if (pattern === null) {
    const isRunDir = p.child("manifest.yaml").isFile() && p.child("cases").isDir();
    pattern = isRunDir ? RUN_DIR_GLOB : "*.json";
  }
  const seal = new Seal();
  // A path that names a case nobody may see is not repeated, on the page or on stderr.
  const hidden = seal.holds(runPath);
  const shown = hidden ? "a case left off the page" : runPath;
  const [records, note] = p.isDir() ? loadDir(p, shown, pattern, seal) : loadFile(p, shown, seal);
  return [records, note + seal.report(), hidden ? shown : p.name];
}

// ---------------------------------------------------------------------------------------------------------------
// TypeScript only: THE HOLDOUT SEAL (annotation-ux.md). A sealed case's material is never put on a review page. Only
// cases/<id>/verdict.json says `holdout`; the turns, repeats and other files below it do not, so a file is judged by
// the case directory it is in, before it is read, whatever pattern or link led to it.

type Hidden = "sealed" | "unknown";

// As many as an operating system follows, and more.
const MAX_LINKS = 64;

class Seal {
  // Left off so far: a case's directory (or id, for a record in no run) and why, so each case counts once.
  private readonly left = new Map<string, Hidden>();
  private readonly states = new Map<string, Hidden | null>();
  private readonly manifests = new Map<string, Dict | null>();
  private readonly links = new Map<string, string | null>();
  private last: [string, string[]] = ["", []];
  private readonly ids = new Map<string, Map<string, [string, Hidden]>>();

  /** Whether `path` is, or is in, the directory of a case that may not be shown. Counts the case. */
  holds(path: string): boolean {
    let held = false;
    for (const dir of this.lineage(path)) {
      const state = this.stateOf(dir);
      if (state === null) continue;
      this.leave(osPath.realpath(dir), state);
      held = true;
    }
    return held;
  }

  /** The records of the file at `path` that may be shown. The file is in no hidden case (`holds`), but a run's own
   * files (verdicts.jsonl, routing_report.json, manifest.yaml) name its sealed cases too. */
  filter(path: string, records: Dict[]): Dict[] {
    const dirs = this.lineage(path);
    const inCaseOf = new Set(dirs.filter((d) => this.isCaseDir(d)).map((d) => osPath.dirname(osPath.dirname(d))));
    const named = dirs.filter((d) => !inCaseOf.has(d) && this.manifest(d) !== null).map((d) => this.hiddenIds(d));
    return records.filter((rec) => {
      const own = [get(rec, "case_id"), get(rec, "id")].find((x) => typeof x === "string");
      const ids = typeof own === "string" ? [own] : strings(rec);
      const hits = named.flatMap((m) => ids.map((id) => m.get(id)).filter((hit) => hit !== undefined));
      if (hits.length === 0 && get(rec, "holdout") === true && rec.has("case_id")) {
        hits.push([`id:${pyStr(rec.get("case_id"))}`, "sealed"]);
      }
      for (const [key, state] of hits) this.leave(key, state);
      return hits.length === 0;
    });
  }

  /** `path` and every directory above it, by the names it was given and by each link on the way to where it leads: a
   * link to a link into a case passes the case only between the two. */
  private lineage(path: string): string[] {
    if (path === this.last[0]) return this.last[1];
    const out = new Set<string>();
    let rest = (osPath.isabs(path) ? path : osPath.join(process.cwd(), path)).split("/");
    for (let hops = 0; hops <= MAX_LINKS; hops++) {
      // Up to the first link, whose names are kept; `..` before it is the parent, with no link to follow.
      const done: string[] = [];
      let to: string | null = null;
      let at = 0;
      for (; at < rest.length && to === null; at++) {
        const part = rest[at] as string;
        if (part === "..") done.pop();
        else if (part && part !== ".") {
          done.push(part);
          to = this.linkTo("/" + done.join("/"));
        }
      }
      const left = rest.slice(at);
      // A `..` still to come that climbs above the link leads elsewhere: those names are not where the path goes.
      const names = [...done];
      let inside = true;
      for (const x of left) {
        if (x === "..") names.pop();
        else if (x && x !== ".") names.push(x);
        inside &&= names.length >= done.length;
      }
      if (inside) {
        for (let n = names.length; n > 0; n--) out.add("/" + names.slice(0, n).join("/"));
      }
      if (to === null) break;
      rest = [...(osPath.isabs(to) ? [] : done.slice(0, -1)), ...to.split("/"), ...left];
    }
    this.last = [path, [...out]];
    return this.last[1];
  }

  /** What the link at `path` holds, or null when it is not one. */
  private linkTo(path: string): string | null {
    let to = this.links.get(path);
    if (to === undefined) {
      try {
        to = readlinkSync(path);
      } catch {
        to = null;
      }
      this.links.set(path, to);
    }
    return to;
  }

  /** What was left off, for the page's source note; said on stderr too. Counted, never named. */
  report(): string {
    const count = (state: Hidden): number => [...this.left.values()].filter((x) => x === state).length;
    const [sealed, unknown] = [count("sealed"), count("unknown")];
    let note = "";
    if (sealed > 0) {
      note += ` (${sealed} sealed holdout case(s) not shown)`;
      printStderr(`note: ${sealed} holdout case(s) left off the page -- the holdout is aggregate-only`);
    }
    if (unknown > 0) {
      note += ` (${unknown} case(s) with no readable verdict.json not shown)`;
      printStderr(`note: ${unknown} case(s) left off the page -- no readable verdict.json says whether they are sealed`);
    }
    return note;
  }

  get any(): boolean {
    return this.left.size > 0;
  }

  private leave(key: string, state: Hidden): void {
    if (this.left.get(key) !== "sealed") this.left.set(key, state);
  }

  /** Why the case whose directory is `dir` is hidden, or null: it is not, or `dir` is no case's. */
  private stateOf(dir: string): Hidden | null {
    let state = this.states.get(dir);
    if (state === undefined) {
      const verdict = readObject(dir, "verdict.json");
      if (this.isCaseDir(dir)) state = verdict === null ? "unknown" : truthy(get(verdict, "holdout")) ? "sealed" : null;
      // A case directory copied out of its run still says so itself.
      else {
        const isCase = verdict?.has("case_id") || osPath.isfile(osPath.join(dir, "request.json"));
        state = isCase && verdict !== null && get(verdict, "holdout") === true ? "sealed" : null;
      }
      this.states.set(dir, state);
    }
    return state;
  }

  /** <run>/cases/<id>/ */
  private isCaseDir(dir: string): boolean {
    const cases = osPath.dirname(dir);
    return osPath.basename(cases) === "cases" && this.manifest(osPath.dirname(cases)) !== null && osPath.isdir(dir);
  }

  /** A run directory's manifest.yaml, or null when `dir` is not one: the runner writes a JSON object with a `run_id`,
   * so another tool's file of that name does not make a run. */
  private manifest(dir: string): Dict | null {
    let doc = this.manifests.get(dir);
    if (doc === undefined) {
      doc = readObject(dir, "manifest.yaml");
      if (!doc?.has("run_id")) doc = null;
      this.manifests.set(dir, doc);
    }
    return doc;
  }

  /** The ids of a run's hidden cases, each with its key in `left`. */
  private hiddenIds(run: string): Map<string, [string, Hidden]> {
    let out = this.ids.get(run);
    if (out !== undefined) return out;
    out = new Map();
    const cases = osPath.join(run, "cases");
    // Every case a holdout run selects is sealed, also before it has a directory or once cases/ is gone.
    for (const row of asDicts(get(this.manifest(run) as Dict, "cases"))) {
      const id = get(row, "id");
      if (typeof id === "string" && pyEq(get(row, "set"), "holdout")) {
        out.set(id, [osPath.join(osPath.realpath(cases), id), "sealed"]);
      }
    }
    let names: string[] = [];
    try {
      names = readdirSync(cases);
    } catch {
      // no cases/ to ask
    }
    for (const id of names) {
      const dir = osPath.join(cases, id);
      if (!osPath.isdir(dir)) continue;
      const state = this.stateOf(dir);
      if (state === null) out.delete(id);
      else out.set(id, [osPath.realpath(dir), state]);
    }
    this.ids.set(run, out);
    return out;
  }
}

/** The JSON object in dir/name, or null when there is none to read, for any reason. */
function readObject(dir: string, name: string): Dict | null {
  try {
    const doc = sibling(PPath.of(dir), name, true);
    return isDict(doc) ? doc : null;
  } catch {
    return null;
  }
}

/** Every string in `value`, keys included. */
function strings(value: JsonValue): string[] {
  const out: string[] = [];
  const todo: unknown[] = [value];
  while (todo.length > 0) {
    const x = todo.pop();
    if (typeof x === "string") out.push(x);
    else if (Array.isArray(x)) for (const y of x) todo.push(y);
    else if (isDict(x)) for (const [k, y] of items(x as Dict)) todo.push(k, y);
  }
  return out;
}

/** _sibling: a per-case artifact next to verdict.json, or null. */
function sibling(caseDir: PPath, name: string, json = name.endsWith(".json")): JsonValue {
  const path = caseDir.child(name).toString();
  let text: string;
  try {
    if (path.includes("\0")) throw new PyValueError("embedded null byte");
    text = utf8Decode(readFileSync(path), "replace");
  } catch (e) {
    if (e instanceof PyValueError) throw e;
    return null;
  }
  // read_text: universal newlines.
  if (text.includes("\r")) text = text.split("\r\n").join("\n").split("\r").join("\n");
  if (!json) return text;
  try {
    return loads(text);
  } catch (e) {
    if (e instanceof PyValueError) return null;
    throw e;
  }
}

/** from_case_dir: a run_cases.ts verdict.json, joined with its siblings into the record shape this page renders.
 * The verdict's own keys win. A turn of a conversation is such a directory too (docs/multi-turn.md SS7), so a
 * multi-turn case carries `conversation_turns`, each turn joined the same way. */
export function fromCaseDir(verdict: Dict, caseDir: PPath): Dict {
  const rec: Dict = new PyDict(verdict.entries());
  const layers = asDict(get(verdict, "layers"));
  rec.set("layer_detail", layers);
  rec.set(
    "layers",
    new PyDict(
      items(layers).map(([name, body]) => [name, isDict(body) ? get(asDict(body), "verdict", body) : body] as const),
    ),
  );
  const request = asDict(sibling(caseDir, "request.json"));
  if (get(request, "body") !== null) setdefault(rec, "request", request.get("body") as JsonValue);
  const expect = asDict(sibling(caseDir, "expect.json"));
  if (truthy(expect)) setdefault(rec, "expect", expect);
  const row = asDict(get(asDict(get(layers, "routing")), "row"));
  if (truthy(row)) {
    setdefault(rec, "route", new PyDict<JsonValue>([["expected", get(row, "expected")], ["actual", get(row, "observed")]]));
  }
  const answer = sibling(caseDir, "answer.txt");
  if (answer !== null) setdefault(rec, "answer", new PyDict<JsonValue>([["actual", answer]]));
  const actual = sibling(caseDir, "actual.json");
  if (get(expect, "result") !== null || actual !== null) {
    setdefault(rec, "result", new PyDict<JsonValue>([["expected", get(expect, "result")], ["actual", actual]]));
  }
  let trajectory = asDict(sibling(caseDir, "trajectory.json"));
  const inner = asDict(get(trajectory, "trajectory"));
  trajectory = truthy(inner) ? inner : trajectory;
  if (Array.isArray(get(trajectory, "tool_calls"))) setdefault(rec, "tool_calls", trajectory.get("tool_calls") as JsonValue);
  const latency = get(verdict, "latency_s");
  if (isNumber(latency)) setdefault(rec, "latency_ms", timesThousandRounded(latency));
  if (get(verdict, "multi_turn") === true) rec.set("conversation_turns", conversationTurns(caseDir.child("turns")));
  return rec;
}

/** TypeScript only: each turns/<t>/ in order, as fromCaseDir reads a case. */
function conversationTurns(dir: PPath): Dict[] {
  let names: string[];
  try {
    names = readdirSync(dir.toString());
  } catch {
    return []; // absent or unreadable, as a sibling file may be; the page says how many turns are missing
  }
  return names
    .filter((name) => String(Number(name)) === name && Number.isInteger(Number(name)) && Number(name) > 0)
    .sort((a, b) => Number(a) - Number(b))
    .map((name) => dir.child(name))
    .filter((turn) => turn.isDir())
    .map((turn) => {
      const rec = fromCaseDir(asDict(sibling(turn, "verdict.json")), turn);
      setdefault(rec, "turn", Number(turn.name));
      return rec;
    });
}

/** dict.setdefault(key, value), its result unused. */
function setdefault(d: Dict, key: string, value: JsonValue): void {
  if (!d.has(key)) d.set(key, value);
}

/** round(latency * 1000): an int times 1000 is exact; a float is multiplied as a float, then rounded half-even. */
function timesThousandRounded(latency: number | bigint | ReturnType<typeof float>): number | bigint {
  if (isInt(latency)) {
    const v = BigInt(latency) * 1000n;
    return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
  }
  return pyRound(float(toNumber(latency) * 1000));
}

/** _load_dir */
function loadDir(p: PPath, runPath: string, pattern: string, seal: Seal): [Dict[], string] {
  let files: PPath[];
  try {
    files = pathGlob(p, pattern).sort(comparePaths);
  } catch (e) {
    if (!(e instanceof GlobError)) throw e;
    const fix = !pattern
      ? "omit --glob for the default flat scan, or name a pattern"
      : `the pattern is relative to ${runPath} ` + `(e.g. 'cases/*/verdict.json'), not an absolute path`;
    die(`bad input: --glob ${pyRepr(pattern)}: ${e.message} — ${fix}`);
  }
  if (files.length === 0) {
    die(
      `bad input: ${runPath}: no files match ${pyRepr(pattern)} in this ` +
        `directory — check the path, or pass --glob if the run keeps ` +
        `records one level down (e.g. --glob 'cases/*/verdict.json')`,
    );
  }
  const records: Dict[] = [];
  const skipped: string[] = [];
  for (const f of files) {
    if (seal.holds(f.toString())) continue; // unread: an error would name the case
    let doc = loadJson(f.toString(), null, false);
    if (isDict(doc)) {
      doc = [doc];
    } else if (!Array.isArray(doc)) {
      die(`bad input: ${f.toString()}: expected a JSON object or array of ` + `objects, got ${pyTypeName(doc)}`);
    }
    const found = doc.filter((d) => isRecord(d)) as Dict[];
    if (found.length === 0) skipped.push(f.name);
    const kept = seal.filter(f.toString(), found);
    const isCase = f.name === "verdict.json" && f.parent.child("request.json").isFile();
    records.push(...(isCase ? kept.map((d) => fromCaseDir(d, f.parent)) : kept));
  }
  const skippedNames = sortedStrs(skipped).slice(0, 4).join(", ");
  if (skipped.length > 0 && records.length === 0 && !seal.any) {
    die(
      `bad input: ${runPath}: ${files.length} file(s) matched ` +
        `${pyRepr(pattern)} but none is a case record ` +
        `(${skippedNames}) — if this is a run root, ` +
        `the records are usually one level down: ` +
        `--glob 'cases/*/verdict.json'`,
    );
  }
  let note = `${files.length} file(s) under ${runPath}`;
  if (skipped.length > 0) {
    note += ` (${skipped.length} non-record file(s) skipped)`;
    printStderr(
      `note: skipped ${skipped.length} file(s) matching ${pyRepr(pattern)} ` +
        `that carry no case-record field: ${skippedNames}`,
    );
  }
  return [records, note];
}

/** _load_file */
function loadFile(p: PPath, runPath: string, seal: Seal): [Dict[], string] {
  if (seal.any) return [[], runPath]; // the file is a hidden case's
  const doc = loadJson(p.toString(), null, false);
  const shown = (records: Dict[]): [Dict[], string] => [seal.filter(p.toString(), records), runPath];
  if (Array.isArray(doc)) return shown(asDicts(doc));
  if (isDict(doc)) {
    for (const key of ["cases", "results", "traces", "records"]) {
      if (Array.isArray(get(doc, key))) return shown(asDicts(get(doc, key)));
    }
    // A single bare record is also accepted (a one-case run).
    return shown([doc]);
  }
  die(`bad input: ${runPath}: expected a JSON array or object, got ` + `${pyTypeName(doc)}`);
}

// ---------------------------------------------------------------------------------------------------------------
// rendering helpers

/** esc: html.escape(str(x), quote=True). */
function esc(x: unknown): string {
  return htmlEscape(pyStr(x));
}

/** as_dict: a record field that should be an object, or {} when it isn't. */
export function asDict(value: unknown): Dict {
  return isDict(value) ? (value as Dict) : new PyDict<JsonValue>();
}

/** as_dicts: the list-of-objects sibling of as_dict; non-object entries are dropped. */
export function asDicts(value: unknown): Dict[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v) => isDict(v)) as Dict[];
}

// The shape every rendered field is coerced to. "changed" answers `coerce(value) != value` for that coercer: a
// non-object for as_dict, and for as_dicts a non-list or a list holding a non-object.
const RECORD_SHAPE = new Map<string, (value: unknown) => boolean>([
  ["route", (v) => !isDict(v)],
  ["answer", (v) => !isDict(v)],
  ["result", (v) => !isDict(v)],
  ["layers", (v) => !isDict(v)],
  ["tool_calls", (v) => !Array.isArray(v) || v.some((x) => !isDict(x))],
  ["stage_costs", (v) => !Array.isArray(v) || v.some((x) => !isDict(x))],
]);

/** offshape_fields: fields present on the record but not in the shape this viewer renders. */
function offshapeFields(rec: Dict): string[] {
  const out: string[] = [];
  for (const [f, changed] of RECORD_SHAPE) {
    if (get(rec, f) !== null && changed(rec.get(f))) out.push(f);
  }
  return sortedStrs(out);
}

/** as_text: strings as-is, everything else as canonical indented JSON. */
function asText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  return dumps(value, { indent: 2, sortKeys: true });
}

/** TypeScript only: text in a <pre>, read in its own direction. Long text is cut, and a click shows all of it. */
function textBlock(text: string): string {
  const n = cpLen(text);
  if (n <= TRUNCATE_AT) return `<pre dir="auto">${esc(text)}</pre>`;
  return (
    `<div class="long"><pre dir="auto">${esc(cpSlice(text, null, TRUNCATE_AT))}…</pre>` +
    `<details><summary>Show all ${n} characters</summary><pre dir="auto">${esc(text)}</pre></details></div>`
  );
}

/** TypeScript only: a labelled block that opens on a click. */
function folded(label: string, text: string): string {
  return `<details class="fold"><summary>${esc(label)}</summary>${textBlock(text)}</details>`;
}

// Where chat apps put what the user said, the first match wins. A guess, so the request itself is always on the page.
// `prompt` comes late: beside a `question` it is usually the app's own.
const MESSAGE_KEYS = ["messages", "message", "user_message", "userMessage", "question", "input", "variables", "query",
  "prompt", "text", "content", "parts", "body", "data", "payload"] as const;

/** TypeScript only: the user's (last) message in a request body, or null when it holds none this knows. */
export function userMessage(request: unknown, depth = 0): string | null {
  if (typeof request === "string") return strip(request) ? request : null;
  if (depth > 4) return null;
  if (Array.isArray(request)) {
    const entries = asDicts(request);
    const said = entries.filter((m) => pyEq(get(m, "role"), "user"));
    if (said.length > 0) return userMessage(get(said.at(-1) as Dict, "content") ?? get(said.at(-1) as Dict, "parts"), depth + 1);
    if (entries.some((m) => m.has("role"))) return null;
    const texts = entries.map((m) => get(m, "text")).filter((t) => typeof t === "string");
    return texts.length > 0 ? texts.join("\n") : null;
  }
  if (!isDict(request)) return null;
  for (const key of MESSAGE_KEYS) {
    const found = userMessage(get(request as Dict, key), depth + 1);
    if (found !== null) return found;
  }
  return null;
}

/** word_diff_html: inline word-level diff, rendered as <del>/<ins> spans. */
function wordDiffHtml(expectedText: string, actualText: string): string {
  const expWords = split(expectedText);
  const actWords = split(actualText);
  const sm = new SequenceMatcher(expWords, actWords, false);
  const out: string[] = [];
  for (const [tag, i1, i2, j1, j2] of sm.getOpcodes()) {
    if (tag === "equal") {
      out.push(esc(expWords.slice(i1, i2).join(" ")));
    } else if (tag === "delete") {
      out.push(`<del>${esc(expWords.slice(i1, i2).join(" "))}</del>`);
    } else if (tag === "insert") {
      out.push(`<ins>${esc(actWords.slice(j1, j2).join(" "))}</ins>`);
    } else if (tag === "replace") {
      out.push(`<del>${esc(expWords.slice(i1, i2).join(" "))}</del>`);
      out.push(`<ins>${esc(actWords.slice(j1, j2).join(" "))}</ins>`);
    }
  }
  return out.join(" ");
}

const VERDICT_CLASS = new Map<string, string>([
  ["pass", "v-pass"],
  ["fail", "v-fail"],
  ["unscored", "v-unscored"],
  ["unjudged", "v-unscored"],
  ["infra_error", "v-infra"],
  ["infra_incomplete", "v-infra"],
]);

// What each verdict means, for a reader who has not read the runner's contract: a badge's tooltip.
const VERDICT_MEANS = new Map<string, string>([
  ["pass", "the check passed"],
  ["fail", "the check failed"],
  ["unscored", "evalup reached no verdict here"],
  ["unscorable", "could not be checked: the data it needs was not recorded"],
  ["unjudged", "waits for a judge or a person; decides nothing yet"],
  ["skipped", "the case was not sent to the app"],
  ["infra_error", "the app or the network failed, so there is no answer to judge"],
  ["infra_incomplete", "the recording is incomplete, so nothing was judged"],
]);

/** badge */
function badge(text: unknown, cls: string | null = null): string {
  const klass = cls || (VERDICT_CLASS.get(lower(pyStr(text))) ?? "v-unscored");
  const means = VERDICT_MEANS.get(lower(pyStr(text)));
  return `<span class="badge ${klass}"${means ? ` title="${esc(means)}"` : ""}>${esc(text)}</span>`;
}

/** TypeScript only: a badge per layer that says something, and one line for those the case has no check for. */
function layerBadges(rec: Dict): string {
  const what = rec.has("turn") ? "turn" : "case";
  const layers = items(asDict(get(rec, "layers")));
  const silent = layers.filter(([, v]) => pyEq(v, "n/a")).map(([name]) => pyStr(name));
  const badges = layers.filter(([, v]) => !pyEq(v, "n/a")).map(([name, v]) => `${esc(name)}: ${badge(v)}`);
  return (
    badges.join(" ") +
    (silent.length > 0
      ? `<div class="note">Not checked in this ${what} (${silent.length}): ${esc(silent.join(", "))}. ` +
        `The ${what} has no check for these, so its verdict says nothing about them.</div>`
      : "")
  );
}

/** render_span_tree */
function renderSpanTree(rec: Dict): string {
  const parts = ['<div class="span-tree">'];
  const route = asDict(get(rec, "route"));
  const toolCalls = asDicts(get(rec, "tool_calls"));
  if (truthy(route)) {
    const exp = get(route, "expected");
    const act = get(route, "actual");
    // Three states: a missing observation is NOT a match.
    let cls: string;
    let actText: string;
    if (act === null) {
      [cls, actText] = ["unknown", "n/a"];
    } else if (exp !== null && !pyEq(exp, act)) {
      [cls, actText] = ["mismatch", esc(act)];
    } else {
      [cls, actText] = ["match", esc(act)];
    }
    parts.push(
      `<div class="span span-route">` +
        `<div class="span-label">Router decision</div>` +
        `expected <b>${esc(exp)}</b> &rarr; actual ` +
        `<b class="${cls}">${actText}</b></div>`,
    );
  }

  for (const tc of toolCalls) {
    const name = get(tc, "name", "?");
    const dur = get(tc, "duration_ms");
    const durTxt = dur !== null ? `${pyStr(dur)} ms` : "duration n/a";
    const argsHtml = textBlock(orText(asText(get(tc, "args")), "(none)"));
    // An errored call has no result BY SPEC.
    const err = get(tc, "error");
    const resultHtml = textBlock(
      orText(
        asText(get(tc, "result")),
        truthy(err) ? `(call errored: ${pyStr(err)}; no result recorded)` : "(no result captured)",
      ),
    );
    const errHtml = truthy(err) ? `<span class="tool-error">errored: ${esc(err)}</span>` : "";
    parts.push(
      `<div class="span span-tool${truthy(err) ? " span-error" : ""}">` +
        `<div class="span-label">Tool call: <code>${esc(name)}</code> ` +
        `<span class="dur">${esc(durTxt)}</span> ${errHtml}</div>` +
        `<div class="tool-block"><span class="tool-block-label">args` +
        `</span>${argsHtml}</div>` +
        `<div class="tool-block"><span class="tool-block-label">result` +
        `</span>${resultHtml}</div></div>`,
    );
  }

  const answer = asDict(get(rec, "answer"));
  const actualAnswer = get(answer, "actual");
  if (actualAnswer !== null) {
    parts.push(
      `<div class="span span-answer">` +
        `<div class="span-label">${rec.has("turn") ? "Answer" : "Final answer"}</div>` +
        `${textBlock(asText(actualAnswer) ?? "")}</div>`,
    );
  } else if (!truthy(route) && toolCalls.length === 0) {
    parts.push(
      '<p class="empty">No trajectory data on this record — ' +
        "answer-only case, or traces unavailable " +
        "(trace-less mode).</p>",
    );
  }
  parts.push("</div>");
  return parts.join("\n");
}

/** `text or fallback` for an as_text result. */
function orText(text: string | null, fallback: string): string {
  return text ? text : fallback;
}

/** render_diff_section: what the case expects against what came back: the result's diff, then the answer's, then the
 * checks on the answer's text (`must_contain` and the like), which are what most cases have instead of a full
 * expected answer. */
function renderDiffSection(rec: Dict): string {
  const parts: string[] = [];
  for (const [key, label] of [
    ["result", "Result (execution accuracy)"],
    ["answer", "Answer"],
  ] as const) {
    const block = asDict(get(rec, key));
    const expText = asText(get(block, "expected"));
    const actText = asText(get(block, "actual"));
    if (expText === null && (actText === null || key === "answer")) continue;
    if (expText === null) {
      parts.push(`<p class="note">No expected ${lower(label)} recorded — nothing to diff. Actual:</p>${textBlock(actText || "")}`);
    } else if (actText === null) {
      parts.push(
        `<p class="note">No actual ${lower(label)} extracted ` +
          `(unscorable, not a mismatch). Expected:</p>${textBlock(expText)}`,
      );
    } else {
      const long = [expText, actText].some((t) => cpLen(t) > TRUNCATE_AT);
      const diff = wordDiffHtml(cpSlice(expText, null, TRUNCATE_AT), cpSlice(actText, null, TRUNCATE_AT));
      parts.push(
        `<div class="worddiff" dir="auto"><b>${esc(label)}:</b><br>${diff}</div>` +
          (long
            ? `<p class="note">The first ${TRUNCATE_AT} characters of each side are compared here.</p>` +
              folded("All of the expected text", expText) + folded("All of the actual text", actText)
            : ""),
      );
    }
  }
  const checks = renderAnswerChecks(rec);
  if (checks) parts.push(checks);
  if (parts.length === 0) {
    parts.push(
      get(asDict(get(rec, "answer")), "actual") !== null
        ? '<p class="note">This case names no expected answer and no check on the answer\'s text.</p>'
        : '<p class="empty">Nothing to diff on this record (no <code>result</code> or <code>answer</code> ' +
            "expected/actual pair present).</p>",
    );
  }
  const expect = asDict(get(rec, "expect"));
  if (truthy(expect)) parts.push(folded("Everything this case expects", asText(expect) ?? ""));
  return parts.join("\n");
}

const CHECK_WORDS = new Map<string, string>([
  ["must_contain", "must contain"],
  ["must_not_contain", "must not contain"],
  ["json_schema", "must be JSON of this shape"],
]);

/** TypeScript only: the case's checks on the answer's text, each with its outcome: the scorer's own rows, or, when it
 * did not run, the entries the case lists. */
function renderAnswerChecks(rec: Dict): string {
  let checks = asDicts(get(asDict(get(asDict(get(rec, "layer_detail")), "answer")), "checks"));
  if (checks.length === 0) {
    const expected = asDict(get(asDict(get(rec, "expect")), "answer"));
    checks = ["must_contain", "must_not_contain"].flatMap((kind) => {
      const entries = get(expected, kind);
      return (Array.isArray(entries) ? entries : []).map(
        (entry) => new PyDict<JsonValue>([["check", kind], ["entry", entry], ["status", "unscored"]]),
      );
    });
  }
  if (checks.length === 0) return "";
  const rows = checks.map((c) => {
    const kind = pyStr(get(c, "check", "?"));
    const reason = get(c, "reason");
    return (
      `<tr><td>${esc(CHECK_WORDS.get(kind) ?? kind)}</td><td dir="auto">${esc(asText(get(c, "entry")) ?? "")}</td>` +
      `<td>${badge(get(c, "status"))}</td><td dir="auto">${esc(truthy(reason) ? reason : "")}</td></tr>`
    );
  });
  return (
    `<p>The answer ${CHECK_INTRO}</p><table class="cost-table"><thead><tr><th>Check</th><th>Text or /pattern/</th>` +
    `<th>Outcome</th><th>Why</th></tr></thead><tbody>${rows.join("")}</tbody></table>`
  );
}

const CHECK_INTRO = "is checked for these, not compared with one expected text:";

/** render_request: the user's message, then the request that carried it. */
function renderRequest(rec: Dict): string {
  const request = get(rec, "request");
  if (request === null) return "";
  const said = userMessage(request);
  const sent = asText(request) || "";
  if (said === null) return `<section><h3>Request sent</h3>${textBlock(sent)}</section>`;
  return `<section><h3>User message</h3>${textBlock(said)}${said === sent ? "" : folded("Request sent", sent)}</section>`;
}

/** TypeScript only: every turn of a conversation, each as a case of its own. */
function renderConversation(rec: Dict, turns: Dict[]): string {
  const failed = get(rec, "failed_turn");
  const why = get(rec, "stop_reason");
  const total = Math.max(turnsSent(rec), turns.length);
  const reason = truthy(why) ? why : truthy(failed) ? `turn ${pyStr(failed)}` : null; // the reason names its turn
  const stopped = reason === null ? "" : `<div class="callout" dir="auto">The conversation stopped at ${esc(reason)}</div>`;
  const blocks = turns.map((turn, i) => {
    const n = get(turn, "turn", i + 1);
    return (
      `<section class="turn"><h3>Turn ${esc(n)} of ${total} ${badge(get(turn, "verdict", "unscored"))}</h3>` +
      `<div class="badges">${layerBadges(turn)}</div>${renderRequest(turn)}${renderFailedChecks(turn)}` +
      `<h4>What the app did</h4>${renderSpanTree(turn)}` +
      `<h4>Expected vs actual</h4>${renderDiffSection(turn)}</section>`
    );
  });
  return stopped + blocks.join("\n");
}

function turnsSent(rec: Dict): number {
  const sent = get(rec, "turns_sent");
  return get(rec, "multi_turn") === true && isInt(sent) ? toNumber(sent) : 0;
}

/** render_failed_checks: why a layer failed, in the scorer's own words. */
function renderFailedChecks(rec: Dict): string {
  const rows: string[] = [];
  for (const [name, rawBody] of items(asDict(get(rec, "layer_detail")))) {
    const body = asDict(rawBody);
    const v = get(body, "verdict");
    if (v === null || pyEq(v, "pass") || pyEq(v, "n/a")) continue;
    let checks: Dict[] = asDicts(get(body, "checks")).filter((c) => {
      const s = get(c, "status");
      return !(pyEq(s, "pass") || s === null);
    });
    if (checks.length === 0 && truthy(get(body, "reason"))) {
      checks = [
        new PyDict<JsonValue>([
          ["status", get(body, "verdict")],
          ["reason", get(body, "reason")],
        ]),
      ];
    }
    for (const check of checks) {
      const what = ["check", "entry", "tool"]
        .filter((k) => get(check, k) !== null)
        .map((k) => asText(check.get(k)) as string)
        .join(" ");
      const reason = get(check, "reason");
      rows.push(
        `<tr><td>${esc(name)}</td>` +
          `<td>${badge(get(check, "status"))}</td>` +
          `<td dir="auto">${esc(what)}</td>` +
          `<td dir="auto">${esc(truthy(reason) ? reason : "")}</td></tr>`,
      );
    }
  }
  if (rows.length === 0) return "";
  return (
    "<section><h3>Checks that did not pass</h3>" +
    '<table class="cost-table"><thead><tr><th>Layer</th><th>Status' +
    "</th><th>Check</th><th>Reason</th></tr></thead><tbody>" +
    rows.join("") +
    "</tbody></table></section>"
  );
}

/** render_cost_table */
function renderCostTable(rec: Dict): string {
  const stages = asDicts(get(rec, "stage_costs"));
  if (stages.length > 0) {
    const rows = stages
      .map(
        (s) =>
          `<tr><td>${esc(get(s, "stage", "?"))}</td>` +
          `<td>${esc(get(s, "latency_ms", "?"))} ms</td>` +
          `<td>$${esc(get(s, "cost_usd", "?"))}</td></tr>`,
      )
      .join("");
    return (
      `<table class="cost-table"><thead><tr><th>Stage</th>` +
      `<th>Latency</th><th>Cost</th></tr></thead>` +
      `<tbody>${rows}</tbody></table>`
    );
  }
  const lat = get(rec, "latency_ms");
  const cost = get(rec, "cost_usd");
  if (lat === null && cost === null) return '<p class="empty">No latency/cost recorded on this record.' + "</p>";
  return (
    `<p>Total latency: <b>${lat !== null ? esc(lat) : "n/a"} ` +
    `ms</b> &middot; cost: <b>${cost !== null ? `$${esc(cost)}` : "not recorded"}</b></p>`
  );
}

/** `a or b or c` over record fields. */
function firstTruthy(...xs: unknown[]): unknown {
  for (const x of xs.slice(0, -1)) if (truthy(x)) return x;
  return xs.at(-1);
}

/** The sections of a case with one user message. */
function renderSingle(rec: Dict): string {
  return `${renderRequest(rec)}
  ${renderFailedChecks(rec)}
  <section>
    <h3>What the app did</h3>
    ${renderSpanTree(rec)}
  </section>
  <section>
    <h3>Expected vs actual</h3>
    ${renderDiffSection(rec)}
  </section>`;
}

/** render_record */
function renderRecord(rec: Dict, idx: number): string {
  const caseId = firstTruthy(get(rec, "case_id"), get(rec, "trace_id"), `case-${idx}`);
  // A record with neither id gets a positional one -- flagged, since a synthesized id won't correlate back.
  const synth = !truthy(firstTruthy(get(rec, "case_id"), get(rec, "trace_id")))
    ? ' <span class="synth" title="id synthesized from position; ' +
      'this record carried no case_id or trace_id">(synthesized id)</span>'
    : "";
  const verdict = get(rec, "verdict", "unscored");
  const turns = asDicts(get(rec, "conversation_turns"));
  const surface = firstTruthy(get(rec, "prompt_surface"), get(rec, "surface"));
  const surfaceHtml = truthy(surface) ? `<div class="callout">Part of the prompt or code involved: ` + `<b>${esc(surface)}</b></div>` : "";
  const offshape = offshapeFields(rec);
  const offshapeHtml =
    offshape.length > 0
      ? `<div class="callout">Ignored off-shape field(s): ` +
        `<b>${esc(offshape.join(", "))}</b> — not the object/array ` +
        `shape this viewer renders. As recorded:` +
        `${offshape.map((f) => folded(f, asText(get(rec, f)) ?? "")).join("")}</div>`
      : "";

  return `
<article class="detail">
  <header>
    <h2><bdi>${esc(caseId)}</bdi>${synth}</h2>
    <div class="badges">${badge(verdict)} ${turns.length > 0 ? "" : layerBadges(rec)}</div>
  </header>
  ${surfaceHtml}
  ${offshapeHtml}
  ${turnsSent(rec) > turns.length
    ? `<p class="note">${turnsSent(rec)} turn(s) were sent, ${turns.length} can be read.</p>`
    : ""}
  ${turns.length > 0 ? renderConversation(rec, turns) : renderSingle(rec)}
  <section>
    <h3>Time and cost</h3>
    ${renderCostTable(rec)}
  </section>
</article>`;
}

// ---------------------------------------------------------------------------------------------------------------
// page assembly

const CSS = String.raw`
:root { color-scheme: light dark; --pass:#1a7f37; --fail:#c22; --unscored:#8a6d00;
  --infra:#666; }
* { box-sizing: border-box; }
body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,
  Arial,sans-serif; color:#1a1a1a; background:#fff; }
@media (prefers-color-scheme: dark) {
  body { color:#e6e6e6; background:#14161a; }
  aside, .toolbar, .detail pre, .tool-block pre { background:#1c1f25 !important;
    border-color:#3a3f47 !important; }
  .row:hover { background:#22262d !important; }
  .row.selected { background:#28344a !important; }
  input, textarea, select { background:#1c1f25; color:#e6e6e6; border-color:#444; }
}
.layout { display:flex; height:calc(100vh - 2.6em); }
aside { width:300px; flex:0 0 300px; border-right:1px solid #8885; background:#f7f7f8;
  display:flex; flex-direction:column; overflow:hidden; }
.toolbar { padding:.6em .7em; border-bottom:1px solid #8885; }
.toolbar select { width:100%; padding:.3em; }
.trace-list { overflow-y:auto; flex:1; }
.row { padding:.5em .7em; border-bottom:1px solid #8882; cursor:pointer; font-size:.9em; }
.row:hover { background:#eee; }
.row.selected { background:#dbe7ff; }
.row .rid { font-family:ui-monospace,monospace; font-size:.85em; opacity:.8; }
.dot { display:inline-block; width:.6em; height:.6em; border-radius:50%; margin-right:.35em; }
.dot.done { background:#1a7f37; } .dot.pending { background:transparent; border:1px solid #8888; }
main { flex:1; overflow-y:auto; padding:1.2em 1.6em; }
.badge { display:inline-block; padding:.1em .55em; border-radius:1em; font-size:.78em;
  font-weight:600; color:#fff; margin-right:.3em; }
.v-pass { background:var(--pass); } .v-fail { background:var(--fail); }
.v-unscored { background:var(--unscored); } .v-infra { background:var(--infra); }
.detail header { display:flex; align-items:center; gap:.8em; flex-wrap:wrap; }
.long:has(> details[open]) > pre { display:none; }
summary { cursor:pointer; font-size:.85em; }
.fold { margin:.4em 0; }
.turn { border-top:2px solid #8885; margin-top:1.2em; }
.row .msg { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; opacity:.85; margin-top:.15em; }
.help { font-size:.8em; padding:.4em .7em; border-top:1px solid #8885; max-height:40%; overflow-y:auto; flex-shrink:0; }
.help dt { font-weight:600; margin-top:.4em; } .help dd { margin:0; }
.detail h2 { margin:.2em 0; font-family:ui-monospace,monospace; font-size:1.05em; }
.callout { background:#fff3cd; border:1px solid #e6c15c; padding:.5em .8em;
  border-radius:.4em; margin:.6em 0; }
@media (prefers-color-scheme: dark) { .callout { background:#3a3316; border-color:#7a6a2a; } }
.span-tree .span { border-left:3px solid #8886; margin:.5em 0; padding:.35em .8em; }
.span-route { border-color:#5b8dee; } .span-tool { border-color:#c98a2b; }
.span-answer { border-color:#1a7f37; }
.span-tool.span-error { border-color:var(--fail); }
.tool-error { color:var(--fail); font-weight:600; font-size:.85em; }
.span-label { font-weight:600; font-size:.85em; opacity:.85; margin-bottom:.2em; }
.tool-block { margin-top:.3em; } .tool-block-label { font-size:.75em; opacity:.7; }
pre { background:#8882; padding:.6em .8em; border-radius:.4em; overflow-x:auto;
  white-space:pre-wrap; word-break:break-word; margin:.2em 0; }
.match { color:var(--pass); } .mismatch { color:var(--fail); }
.worddiff { line-height:1.7; }
.worddiff del { background:#ffd6d6; text-decoration:line-through; color:#900; }
.worddiff ins { background:#d7f5d7; text-decoration:none; color:#063; }
@media (prefers-color-scheme: dark) {
  .worddiff del { background:#4a1f1f; color:#ff9d9d; }
  .worddiff ins { background:#1f3a24; color:#9de6a3; }
}
.cost-table { border-collapse:collapse; } .cost-table td, .cost-table th
  { border:1px solid #8886; padding:.3em .6em; }
.empty, .note { opacity:.75; font-style:italic; }
.annobar { position:sticky; bottom:0; background:#f0f2f5; border-top:1px solid #8885;
  padding:.7em 1em; margin-top:1.5em; }
@media (prefers-color-scheme: dark) { .annobar { background:#1a1d22; } }
.annobar .row1 { display:flex; gap:.6em; align-items:center; flex-wrap:wrap; }
.annobar button { padding:.4em .9em; border-radius:.4em; border:1px solid #8886;
  cursor:pointer; font-weight:600; }
button.pass-btn { background:#e5f5ea; } button.fail-btn { background:#fde8e8; }
@media (prefers-color-scheme: dark) {
  button.pass-btn { background:#173a22; color:#e6e6e6; }
  button.fail-btn { background:#3a1717; color:#e6e6e6; }
}
.annobar input[type=text], .annobar textarea { width:100%; padding:.4em; margin-top:.4em;
  border-radius:.3em; border:1px solid #8886; font-family:inherit; }
.annobar textarea { min-height:3em; resize:vertical; }
.taxonomy { border-top:1px solid #8885; padding:.6em .7em; font-size:.85em; max-height:30%;
  overflow-y:auto; }
.taxonomy h4 { margin:.2em 0 .4em; }
.taxonomy .cat-row { display:flex; justify-content:space-between; padding:.1em 0; }
.hotkeys { font-size:.78em; opacity:.75; padding:.3em .7em; border-top:1px solid #8885; }
.export { margin-top:1em; }
.export textarea { width:100%; height:6em; font-family:ui-monospace,monospace; font-size:.8em; }
.topbar { display:flex; justify-content:space-between; align-items:baseline;
  padding:.5em 1em; border-bottom:1px solid #8885; }
.topbar h1 { font-size:1.1em; margin:0; }
.stat { font-size:.85em; opacity:.8; }
.draft-mark { font-size:.75em; border:1px solid #c98a2b; border-radius:.3em; padding:0 .3em; }
#save-state { color:var(--fail); font-weight:600; font-size:.85em; }
#unmatched { font-size:.8em; padding:0 .7em; max-height:30%; overflow-y:auto; }
`;

const JS = String.raw`
(function () {
  var raw = JSON.parse(document.getElementById('trace-data').textContent);
  var initialAnnotations = JSON.parse(
      document.getElementById('annotation-data').textContent);
  var records = raw.records;

  // Latest-wins map (trace_id -> annotation) for badges/taxonomy; what gets
  // exported is every line, in order (rebuild), so re-reviewing a trace never
  // loses the earlier note.
  // Null-prototype because every key here is authored data ${"—"} a trace_id, a
  // case_id, a reviewer-typed category. On a plain {} those inherit
  // Object.prototype, so ${"`"}latest['constructor']${"`"} is truthy on an EMPTY map: the
  // trace renders a done dot, drops out of the "unannotated" filter, and the
  // reviewer never sees it ${"—"} the same silently-skipped-work failure the
  // case_id join below exists to fix, reached by a different door. Object.keys
  // is unaffected; only ${"`"}x.hasOwnProperty(k)${"`"} breaks, hence the .call form.
  var latest = Object.create(null);

  // Resolve a loaded annotation onto THIS page's records before keying it.
  // Keyed by trace_id alone it would break: a record whose trace_id collided
  // is suffixed to "abc#3", and that suffix is the record's position under
  // whatever --glob built the page ${"—"} so an annotation exported from an
  // earlier page would stop matching the moment the record order shifts (one
  // case added ahead of it is enough) and read as unannotated: no dot, back
  // into the "unannotated only" filter, out of the taxonomy counts.
  // annotation-ux.md names the rule on the write side ("case_id is never
  // suffixed ${"—"} join on those, not on the #N id"), and the load path joins the
  // same way. case_id is only usable as a key where it is unique on this
  // page, and old lines may predate it, hence the fallback to trace_id rather
  // than a straight re-key.
  var byCase = Object.create(null);
  records.forEach(function (r) {
    byCase[r.case_id] =
        Object.prototype.hasOwnProperty.call(byCase, r.case_id) ? null : r;
  });
  function annotationKey(a) {
    var r = a.case_id ? byCase[a.case_id] : null;
    return r ? r.trace_id : a.trace_id;
  }

  var filterMode = 'all';
  var cur = 0;        // where the reviewer is in the list
  var shown = null;   // the record in the pane, which every shortcut acts on

  var listEl = document.getElementById('trace-list');
  var mainEl = document.getElementById('main');
  var filterEl = document.getElementById('filter');
  var taxEl = document.getElementById('taxonomy-body');
  var statEl = document.getElementById('stats');
  var reviewerEl = document.getElementById('reviewer');
  var exportEl = document.getElementById('export-text');
  var saveStateEl = document.getElementById('save-state');
  var unmatchedEl = document.getElementById('unmatched');

  // ---- Saved work: this run's labels and notes, in localStorage ----
  //
  // In Chrome every page opened from file:// shares one localStorage, so what
  // is read back is as untrusted as the records: its shape is checked here,
  // and its text reaches the page only escaped or as a control's value. It
  // holds what the reviewer wrote and the case's id, never the app's text.
  //
  // A saved item belongs to a record_key, a hash of the evidence the reviewer
  // read. When a rebuilt page shows another answer for the same case, the old
  // label is shown apart (earlier, renderEarlier), never applied to an answer
  // the reviewer did not see.
  var STORE = 'evalup_review:v1:' + raw.run_key;
  var byKey = Object.create(null);
  var order = Object.create(null);
  records.forEach(function (r, i) { byKey[r.record_key] = r; order[r.record_key] = i; });

  function str(v) { return typeof v === 'string' ? v : ''; }
  function cleanStore(s) {
    var out = { v: 1, labels: [], drafts: Object.create(null) };
    if (!s || typeof s !== 'object') return out;
    (Array.isArray(s.labels) ? s.labels : []).forEach(function (l) {
      if (!l || (l.label !== 'pass' && l.label !== 'fail') || !str(l.key)) return;
      out.labels.push({ key: l.key, case_id: str(l.case_id), label: l.label,
        category: str(l.category), critique: str(l.critique),
        reviewer: str(l.reviewer), ts: str(l.ts), exported: l.exported === true });
    });
    var drafts = s.drafts && typeof s.drafts === 'object' ? s.drafts : {};
    Object.keys(drafts).forEach(function (k) {
      var d = drafts[k];
      if (!d || typeof d !== 'object') return;
      out.drafts[k] = { case_id: str(d.case_id), category: str(d.category),
        critique: str(d.critique) };
    });
    return out;
  }

  var storageOk = true;
  var lastRead = cleanStore(null);
  function readStore() {
    var saved;
    try { saved = localStorage.getItem(STORE); }
    catch (e) { storageOk = false; return cleanStore(lastRead); }
    try { lastRead = cleanStore(JSON.parse(saved || 'null')); }
    catch (e) { lastRead = cleanStore(null); }
    return cleanStore(lastRead);
  }
  // session is what is saved, plus the changes the browser refused to save.
  // Read again before each change, so two tabs on one run do not overwrite
  // each other, and a refused change is tried again with the next one. A
  // change may run more than once, each time on a fresh copy.
  var refused = [];
  var session;
  function load() {
    session = readStore();
    refused.forEach(function (change) { change(session); });
  }
  load();
  function update(change) {
    refused.push(change);
    load();
    try {
      localStorage.setItem(STORE, JSON.stringify(session));
      storageOk = true;
      lastRead = cleanStore(session);
      refused = [];
    } catch (e) { storageOk = false; }
  }

  // A label that was exported, appended to the annotations file and loaded
  // back with -a is in both places: same case, same moment. The file's line is
  // the one that counts, since it may have been edited there.
  function moment(caseId, ts) { return JSON.stringify([String(caseId), ts]); }
  var inFile = Object.create(null);
  initialAnnotations.forEach(function (a) {
    if (a.ts) inFile[moment(a.case_id || a.trace_id, a.ts)] = true;
  });
  var fileLines = initialAnnotations.map(function (a) { return JSON.stringify(a); });

  // The saved labels that belong on this page, oldest first.
  function pageLabels() {
    return session.labels.filter(function (l) {
      return byKey[l.key] && !inFile[moment(l.case_id, l.ts)];
    });
  }
  function unexported() {
    return pageLabels().filter(function (l) { return !l.exported; });
  }

  // Saved work that belongs to no record on this page: labels and notes whose
  // case now shows another answer, or is gone. With a record, that case's only
  // (a case_id two records share names neither), and none once the case has a
  // label for the answer it shows: they stay saved, so an undo of that label
  // brings them back.
  function earlier(r) {
    if (r && (byCase[r.case_id] !== r ||
        session.labels.some(function (l) { return l.key === r.record_key; }))) return [];
    function mine(x) { return !r || x.case_id === String(r.case_id); }
    var out = session.labels.filter(function (l) {
      return !byKey[l.key] && !inFile[moment(l.case_id, l.ts)] && mine(l);
    });
    Object.keys(session.drafts).forEach(function (k) {
      if (!byKey[k] && mine(session.drafts[k])) out.push(session.drafts[k]);
    });
    return out;
  }
  function dropEarlier(s, r) {
    var gone = earlier(r);
    s.labels = s.labels.filter(function (l) { return gone.indexOf(l) === -1; });
    Object.keys(s.drafts).forEach(function (k) {
      if (gone.indexOf(s.drafts[k]) !== -1) delete s.drafts[k];
    });
  }
  // A note waiting for a label: typed here, or written on an earlier answer.
  function draftOf(r) {
    if (session.drafts[r.record_key]) return session.drafts[r.record_key];
    var last = latest[r.trace_id] ? null : earlier(r).pop();
    return last && (last.critique || last.category) ? last : null;
  }
  // Whether that is more than the current label holds, or than nothing: an
  // emptied box is remembered, but is a note only against a label's.
  function hasNote(r) {
    var d = draftOf(r);
    var e = latest[r.trace_id] || {};
    return !!d && (d.critique !== (e.critique || '') || d.category !== (e.category || ''));
  }

  // One line of the export. The ids are the record's own, so a restored label
  // carries the trace_id this page shows.
  function exportEntry(l) {
    var r = byKey[l.key];
    var entry = { trace_id: r.trace_id, case_id: r.case_id, label: l.label,
      category: l.category, critique: l.critique, reviewer: l.reviewer,
      ts: l.ts };
    // A disambiguated id is this VIEWER's ("abc#3", suffixed because two
    // records shared "abc"), and the export is appended to the user's tracked
    // annotations JSONL ${"—"} so without this the suffix leaks upstream as an id
    // that exists in no dataset, and the "#3" is not even stable, since it is
    // the record's position under whatever --glob produced this page. Carry
    // the real id alongside it so the annotation stays traceable to the run;
    // case_id is never suffixed and remains the reliable join key.
    if (r.duplicate_trace_id) { entry.duplicate_trace_id = r.duplicate_trace_id; }
    return entry;
  }

  // latest and the export box: the loaded file's lines, then the saved labels.
  function rebuild() {
    latest = Object.create(null);
    initialAnnotations.forEach(function (a) { latest[annotationKey(a)] = a; });
    exportEl.value = fileLines.concat(pageLabels().map(function (l) {
      var entry = exportEntry(l);
      latest[entry.trace_id] = entry;
      return JSON.stringify(entry);
    })).join('\n');
    invalidateVisible();
  }

  try { reviewerEl.value = localStorage.getItem('evalup_reviewer') || ''; }
  catch (e) { storageOk = false; }
  reviewerEl.addEventListener('change', function () {
    try { localStorage.setItem('evalup_reviewer', reviewerEl.value); } catch (e) { /* said by renderStats */ }
  });

  // Memoized: without it one annotation keystroke re-runs this filter three
  // times over every record (save -> render -> renderList), each pass
  // allocating a fresh array, on the hottest interaction in the tool. The only
  // inputs are filterMode and latest, so the cache is dropped exactly where
  // those change.
  var visCache = null;
  function invalidateVisible() { visCache = null; }
  function visible() {
    if (visCache) return visCache;
    visCache = records.filter(function (r) {
      if (filterMode === 'all') return true;
      if (filterMode === 'unannotated') return !latest[r.trace_id];
      if (filterMode === 'fail') return r.verdict === 'fail';
      if (filterMode === 'pass') return r.verdict === 'pass';
      return true;
    });
    return visCache;
  }

  function renderList() {
    var vis = visible();
    var top = listEl.scrollTop;  // emptying the list scrolls it back to 0
    var picked = null;
    listEl.innerHTML = '';
    vis.forEach(function (r) {
      var done = !!latest[r.trace_id];
      var div = document.createElement('div');
      div.className = 'row' + (r === shown ? ' selected' : '');
      div.innerHTML = '<span class="dot ' + (done ? 'done' : 'pending') +
          '"></span><bdi><b>' + escapeHtml(r.case_id) + '</b></bdi> ' +
          '<span class="badge ' + verdictClass(r.verdict) + '">' +
          escapeHtml(r.verdict || 'unscored') + '</span>' +
          (!hasNote(r) ? '' : '<span class="draft-mark">' +
            (done ? 'note changed' : 'note, no label') + '</span>') +
          (r.user_message ? '<div class="msg" dir="auto">' + escapeHtml(r.user_message) + '</div>' : '') +
          (r.turn_count ? '<span class="rid">' + r.turn_count + ' turns</span> ' : '') +
          // Without a trace id the page uses the case id for it: once is enough.
          (String(r.trace_id) === String(r.case_id) ? '' :
            '<span class="rid">trace ' + escapeHtml(r.trace_id) + '</span>');
      div.addEventListener('click', function () { show(r); });
      listEl.appendChild(div);
      if (r === shown) picked = div;
    });
    listEl.scrollTop = top;
    if (picked) {
      // By hand: scrollIntoView would scroll the whole page too.
      var box = listEl.getBoundingClientRect();
      var row = picked.getBoundingClientRect();
      if (row.top < box.top) listEl.scrollTop -= box.top - row.top;
      else if (row.bottom > box.bottom) listEl.scrollTop += row.bottom - box.bottom;
    }
    renderStats();
  }

  function renderStats() {
    var waiting = unexported().length;
    var drafts = records.filter(function (r) { return hasNote(r); }).length;
    statEl.textContent = visible().length + ' / ' + records.length + ' cases shown, ' +
        Object.keys(latest).length + ' labelled' +
        (waiting ? ', ' + waiting + ' not exported' : '') +
        (drafts ? ', ' + drafts + ' with a note not recorded (not in the export)' : '') +
        (storageOk && (waiting || drafts) ? '; kept in this browser only' : '');
    saveStateEl.textContent = storageOk ? '' :
        'This browser is not saving your work. Export before you close or reload.';
  }

  function earlierHtml(x) {
    return (x.label ? '<b>' + escapeHtml(x.label) + '</b>' : 'no label') +
        (x.category ? ' [<bdi>' + escapeHtml(x.category) + '</bdi>]' : '') +
        (x.critique ? ': <bdi>' + escapeHtml(x.critique) + '</bdi>' : '');
  }
  // On the case's own page, its earlier labels; in the sidebar, those of cases
  // this page does not show, so that no note is out of sight.
  function renderEarlier(r) {
    var mine = earlier(r);
    return !mine.length ? '' :
        '<div class="callout">You reviewed an earlier answer of this case. That ' +
        'label is not used or exported for the answer below: label it again, or ' +
        '<button id="btn-discard">discard the earlier one</button>' +
        mine.map(function (x) { return '<br>' + earlierHtml(x); }).join('') + '</div>';
  }
  function renderUnmatched() {
    var gone = earlier().filter(function (x) { return !byCase[x.case_id]; });
    unmatchedEl.innerHTML = !gone.length ? '' :
        '<details><summary>' + gone.length + ' saved for cases not on this page</summary>' +
        gone.map(function (x) {
          return '<p><bdi>' + escapeHtml(x.case_id || '?') + '</bdi> ' + earlierHtml(x) + '</p>';
        }).join('') + '</details>';
  }

  function renderTaxonomy() {
    // Keyed by free text the reviewer typed, the least trustworthy key in the
    // file: on a plain {} a category of "toString" makes (counts[c] || 0) + 1
    // concatenate onto a native function and sort into the table as a string.
    var counts = Object.create(null);
    Object.keys(latest).forEach(function (tid) {
      var c = (latest[tid].category || '').trim();
      if (!c) return;
      counts[c] = (counts[c] || 0) + 1;
    });
    var cats = Object.keys(counts).sort(function (a, b) {
      return counts[b] - counts[a];
    });
    taxEl.innerHTML = cats.length ? '' :
        '<span class="empty">No categories yet: write notes first, and name ' +
        'categories once the same problem repeats.</span>';
    cats.forEach(function (c) {
      var row = document.createElement('div');
      row.className = 'cat-row';
      row.innerHTML = '<bdi>' + escapeHtml(c) + '</bdi><b>' + counts[c] + '</b>';
      taxEl.appendChild(row);
    });
    var dl = document.getElementById('category-options');
    dl.innerHTML = cats.map(function (c) {
      return '<option value="' + escapeHtml(c) + '">';
    }).join('');
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
               "'": '&#39;' }[c];
    });
  }

  // Verdict is untrusted (not schema-enforced), so its class fragment must come
  // from a fixed whitelist, never string-concatenated raw into an attribute.
  var VERDICT_CLASS = { pass: 'v-pass', fail: 'v-fail', unscored: 'v-unscored',
                        infra_error: 'v-unscored', infra_incomplete: 'v-unscored' };
  function verdictClass(v) { return VERDICT_CLASS[v] || 'v-unscored'; }

  // The list can change under the pane: a label from another tab, or an undo,
  // can take the shown case out of the filter. So the pane keeps its record,
  // and only the reviewer's own move changes it.
  function show(r) {
    if (r !== shown) mainEl.scrollTop = 0;  // a new case starts at its top
    shown = r;
    relist();
    renderTaxonomy();
    renderUnmatched();
    if (!r) {
      mainEl.innerHTML = '<p class="empty">No cases match this filter.</p>' +
          undoButton();
      wireUndo();
      return;
    }
    mainEl.innerHTML = '<div id="earlier"></div>' + r.detail_html + buildAnnobar();
    wireAnnobar(r);
    renderState(r);
  }
  // The saved work changed, not the case: everything but the case itself, so
  // that what the reviewer opened, scrolled to or is typing in stays.
  function refresh() {
    if (!shown) { render(); return; }
    relist();
    renderTaxonomy();
    renderUnmatched();
    renderState(shown);
  }
  function renderState(r) {
    fillBoxes(r);
    var existing = latest[r.trace_id];
    document.getElementById('label-state').innerHTML = (!existing ? '' :
        '<span class="stat">current label: <b>' + escapeHtml(existing.label) +
        '</b> by <bdi>' + escapeHtml(existing.reviewer || '?') + '</bdi></span>') + undoButton();
    wireUndo();
    document.getElementById('earlier').innerHTML = renderEarlier(r);
    var discard = document.getElementById('btn-discard');
    if (discard) discard.addEventListener('click', function () {
      update(function (s) { dropEarlier(s, r); });
      refresh();
    });
    renderDraftNote(r);
  }
  function fillBoxes(r) {
    var noted = draftOf(r) || latest[r.trace_id] || {};
    ['critique', 'category'].forEach(function (id) {
      var box = document.getElementById(id);
      var text = noted[id] || '';
      if (box.value !== text) box.value = text;  // writing it moves the caret
    });
  }
  function relist() {
    // Its place, or, when it is not in the list, the place it would have.
    if (shown) cur = visible().filter(function (r) { return order[r.record_key] < order[shown.record_key]; }).length;
    renderList();
  }
  // The case at the reviewer's place in the list.
  function render() {
    var vis = visible();
    cur = Math.max(0, Math.min(cur, vis.length - 1));
    show(vis[cur] || null);
  }

  function buildAnnobar() {
    return '' +
      '<div class="annobar">' +
      '  <div class="row1">' +
      '    <button class="pass-btn" id="btn-pass" title="hotkey: p">Pass (p)</button>' +
      '    <button class="fail-btn" id="btn-fail" title="hotkey: f">Fail (f)</button>' +
      '    <input type="text" id="category" dir="auto" list="category-options" placeholder="category (optional; leave blank at first)" style="max-width:260px">' +
      '    <span id="label-state"></span>' +
      '  </div>' +
      '  <textarea id="critique" dir="auto" placeholder="Your note: why it passes or fails, what was wrong ${"—"} press c to write"></textarea>' +
      '  <div class="stat" id="draft-note"></div>' +
      '</div>';
  }

  function wireAnnobar(r) {
    document.getElementById('btn-pass').addEventListener('click', function () { save(r, 'pass'); });
    document.getElementById('btn-fail').addEventListener('click', function () { save(r, 'fail'); });
    ['critique', 'category'].forEach(function (id) {
      document.getElementById(id).addEventListener('input', function () { keepDraft(r); });
    });
  }

  function renderDraftNote(r) {
    document.getElementById('draft-note').textContent = !hasNote(r) ? '' :
        'Not recorded yet: press Pass or Fail to label this case with your note.';
  }

  // Every keystroke is kept as this record's draft, until a label records it
  // or the text is back to what the current label holds.
  function keepDraft(r) {
    var critique = document.getElementById('critique').value;
    var category = document.getElementById('category').value;
    var existing = latest[r.trace_id] || earlier(r).pop() || {};
    var same = critique === (existing.critique || '') && category === (existing.category || '');
    var had = hasNote(r);
    update(function (s) {
      if (same) delete s.drafts[r.record_key];
      else s.drafts[r.record_key] = { case_id: String(r.case_id), category: category, critique: critique };
    });
    if (had !== hasNote(r)) { renderList(); renderDraftNote(r); }
    else { renderStats(); }
  }

  function save(r, label) {
    var critique = document.getElementById('critique').value;
    var category = document.getElementById('category').value;
    var reviewer = reviewerEl.value;
    var ts = new Date().toISOString();
    update(function (s) {
      s.labels.push({ key: r.record_key, case_id: String(r.case_id), label: label,
        category: category, critique: critique, reviewer: reviewer, ts: ts,
        exported: false });
      // Another text there was typed in another tab: still waiting for a label.
      var d = s.drafts[r.record_key];
      if (d && d.critique === critique && d.category === category) delete s.drafts[r.record_key];
    });
    rebuild();
    var at = visible().indexOf(r);
    if (at !== -1) cur = at;
    // Under a filter that this annotation just excluded the record FROM
    // ("unannotated only"), the list has already shifted: cur now points at the
    // next trace, so advancing again steps over it. That would walk every
    // other trace on the way down and pick up the missed ones in reverse off
    // the end-of-list clamp (A,C,E,G,H,F,D,B for eight traces) ${"—"} nothing is
    // lost, but a time-boxed session ends up with a strided sample instead of
    // a prefix, which is a poor base for error analysis. Only advance when the
    // record is still there.
    if (at === -1) { render(); } else { goNext(); }
  }

  // Undo takes back the newest label that is not exported yet, again and again,
  // also after a reload. An exported one may already be in the annotations file,
  // where taking it back here would change nothing: label the case again, and
  // the later line wins. The note comes back as the case's draft, above a note
  // already waiting there, so that neither is lost.
  function undoTarget() { return unexported().pop() || null; }
  function undo() {
    var l = undoTarget();
    if (!l) return;
    update(function (s) {
      for (var i = s.labels.length - 1; i >= 0; i--) {
        var x = s.labels[i];
        if (labelId(x) === labelId(l)) { s.labels.splice(i, 1); break; }
      }
      var d = s.drafts[l.key] || { category: '', critique: '' };
      var both = { case_id: l.case_id, category: d.category || l.category,
        critique: joinNotes(l, d) };
      if (both.critique || both.category) s.drafts[l.key] = both;
      else delete s.drafts[l.key];
    });
    rebuild();
    show(byKey[l.key]);
  }
  function joinNotes(old, now) {
    var before = old.critique;
    if (old.category && now.category && old.category !== now.category) {
      before = '[' + old.category + '] ' + before;
    }
    // One text that was added to or cut short is one note, not two.
    if (now.critique.indexOf(before) === 0 || now.critique.split('\n').indexOf(before) !== -1) return now.critique;
    if (before.indexOf(now.critique) === 0) return before;
    return before + '\n' + now.critique;
  }
  function undoButton() {
    var l = undoTarget();
    return !l ? '' : ' <button id="btn-undo" title="hotkey: u">Undo ' + l.label + ' on ' +
        escapeHtml(l.case_id) + ' (u)</button>';
  }
  function wireUndo() {
    var b = document.getElementById('btn-undo');
    if (b) b.addEventListener('click', undo);
  }

  function goNext(onlyUnannotated) {
    var vis = visible();
    if (!vis.length) return;
    // When the shown case has left the list, the next one is already at cur.
    var step = vis[cur] === shown ? 1 : 0;
    if (onlyUnannotated) {
      for (var k = step; k < vis.length + step; k++) {
        var idx = (cur + k) % vis.length;
        if (!latest[vis[idx].trace_id]) { cur = idx; render(); return; }
      }
      return;
    }
    cur += step;
    render();
  }
  function goPrev() {
    cur -= 1;
    render();
  }

  // The filter gives up focus only when the mouse chose it: hotkeys are off
  // inside a control, and a keyboard user may still be stepping through it.
  var filterByMouse = false;
  filterEl.addEventListener('pointerdown', function () { filterByMouse = true; });
  filterEl.addEventListener('keydown', function () { filterByMouse = false; });
  filterEl.addEventListener('change', function () {
    filterMode = filterEl.value; invalidateVisible(); cur = 0; render();
    if (filterByMouse) filterEl.blur();
  });

  function labelId(l) { return JSON.stringify([l.key, l.ts, l.label]); }
  // Marks exactly the labels the box held, so one saved by another tab in the
  // meantime still counts as not exported.
  function markExported(labels) {
    var sent = Object.create(null);
    labels.forEach(function (l) { sent[labelId(l)] = true; });
    update(function (s) {
      s.labels.forEach(function (l) { if (sent[labelId(l)]) l.exported = true; });
    });
    refresh();
  }
  document.getElementById('copy-btn').addEventListener('click', function () {
    var labels = pageLabels();
    function fallback() {
      exportEl.select();  // takes the focus, where hotkeys are off
      var copied = document.execCommand('copy');
      exportEl.blur();
      if (copied) markExported(labels);
      else saveStateEl.textContent = 'The browser refused the copy. Use Download instead.';
    }
    if (!navigator.clipboard) { fallback(); return; }
    navigator.clipboard.writeText(exportEl.value).then(function () { markExported(labels); }, fallback);
  });
  document.getElementById('download-btn').addEventListener('click', function () {
    var labels = pageLabels();
    var blob = new Blob([exportEl.value + '\n'], { type: 'application/x-jsonlines' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'annotations.jsonl';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    markExported(labels);
  });

  document.getElementById('clear-btn').addEventListener('click', function () {
    var waiting = unexported().length;
    var notes = Object.keys(session.drafts).length;
    if (!window.confirm((waiting ? waiting + ' label(s) are NOT exported and will be lost.\n' : '') +
        'Delete the ' + session.labels.length + ' label(s) and ' + notes +
        ' unlabelled note(s) this browser keeps for this run? This cannot be undone.')) return;
    // Only what the question counted: refused now and tried again later, it
    // must not take work another tab saved in between.
    var gone = Object.create(null);
    session.labels.forEach(function (l) { gone[labelId(l)] = true; });
    var keys = Object.keys(session.drafts);
    update(function (s) {
      s.labels = s.labels.filter(function (l) { return !gone[labelId(l)]; });
      keys.forEach(function (k) { delete s.drafts[k]; });
    });
    if (storageOk && !session.labels.length && !Object.keys(session.drafts).length) {
      localStorage.removeItem(STORE);
    }
    rebuild();
    refresh();
  });

  window.addEventListener('beforeunload', function (e) {
    var unsaved = !storageOk && Object.keys(session.drafts).length > 0;
    if (!unexported().length && !unsaved) return;
    e.preventDefault();
    e.returnValue = '';  // older browsers ask only when this is set
  });

  // Another tab on the same run changed the saved work. Every keystroke here is
  // already saved, so the boxes can take the shared text: typing over text this
  // tab never showed would lose it.
  window.addEventListener('storage', function (e) {
    if (e.key !== STORE && e.key !== null) return;
    load();
    rebuild();
    refresh();
  });

  document.addEventListener('keydown', function (e) {
    // Cmd+F is the browser's find, not a "fail"; Alt types characters.
    if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    var tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'button') {
      if (e.key === 'Escape') e.target.blur();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') e.preventDefault();  // or the page scrolls too
    if (e.key === 'j' || e.key === 'ArrowDown') { goNext(); }
    else if (e.key === 'k' || e.key === 'ArrowUp') { goPrev(); }
    else if (e.key === 'n') { goNext(true); }
    else if (e.key === 'p' || e.key === 'f') {
      // A held key repeats: one press, one label.
      if (shown && !e.repeat) save(shown, e.key === 'p' ? 'pass' : 'fail');
    }
    else if (e.key === 'u') { if (!e.repeat) undo(); }
    else if (e.key === 'c' || e.key === '/') {
      var el = document.getElementById('critique');
      if (el) { el.focus(); e.preventDefault(); }
    }
    else if (e.key === 't') {
      var el2 = document.getElementById('category');
      if (el2) { el2.focus(); e.preventDefault(); }
    }
  });
  // A clicked button keeps the focus, where hotkeys are off; give it back.
  document.addEventListener('click', function (e) {
    var tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'button' && e.detail > 0) e.target.blur();
  });

  rebuild();
  render();
})();
`;

const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title}</title>
<style>{css}</style>
</head>
<body>
<div class="topbar">
  <h1>{title}</h1>
  <span id="save-state" role="alert"></span>
  <span class="stat" id="stats"></span>
</div>
<div class="layout">
  <aside>
    <div class="toolbar">
      <select id="filter">
        <option value="all">All cases</option>
        <option value="unannotated">Not labelled yet</option>
        <option value="fail">Verdict: fail</option>
        <option value="pass">Verdict: pass</option>
      </select>
    </div>
    <div class="trace-list" id="trace-list"></div>
    <div id="unmatched"></div>
    <div class="taxonomy">
      <h4>Failure categories</h4>
      <div id="taxonomy-body"></div>
    </div>
    <details class="help">
      <summary>What the words mean</summary>
      <p>Read a case, write a note on what is wrong, then press Pass or Fail:
      your own judgement of the answer, whatever evalup's verdict says. Name
      categories only once the same problem repeats.</p>
      <dl>
        <dt>pass, fail</dt><dd>evalup's verdict on the checks the case has.</dd>
        <dt>unscored, unscorable, unjudged</dt><dd>No verdict: nothing decided
        it, the data was not recorded, or it waits for a judge.</dd>
        <dt>infra_error, infra_incomplete, skipped</dt><dd>The app did not
        answer, the recording is incomplete, or the case was not sent. Not a
        fault in the answer.</dd>
        <dt>http, answer, execution</dt><dd>The status code, the text of the
        reply, and the data it returned.</dd>
        <dt>routing, trajectory, tool_selection, loops</dt><dd>Which part of
        the app took the message, the tools it called, their arguments, and
        repeated calls.</dd>
        <dt>authz, rules, judged</dt><dd>Access to others' data, your business
        rules, and a model's or person's grade.</dd>
        <dt>Open coding, axial coding, taxonomy</dt><dd>The method's names, in
        annotation-ux.md: writing notes, grouping them into categories, and
        the list of categories.</dd>
      </dl>
    </details>
    <div class="hotkeys">
      j/k or &darr;/&uarr; next/prev &middot; n next not labelled &middot;
      p pass &middot; f fail &middot; u undo &middot; c note &middot; t category<br>
      reviewer: <input type="text" id="reviewer" dir="auto" placeholder="your name"
        style="width:8em">
    </div>
  </aside>
  <main id="main"></main>
</div>
<div class="export">
  <div style="padding:0 1em">
    <b>Export labels</b> ${"—"} copy or download, and put the text in your
    annotations file (this page does not write to disk itself; see
    annotation-ux.md). Until then your labels and notes are only in this browser.
    <button id="copy-btn">Copy</button>
    <button id="download-btn">Download .jsonl</button>
    <button id="clear-btn">Clear saved work for this run</button>
    <textarea id="export-text" readonly></textarea>
  </div>
</div>
<datalist id="category-options"></datalist>
<script type="application/json" id="trace-data">{trace_data}</script>
<script type="application/json" id="annotation-data">{annotation_data}</script>
<script>{js}</script>
</body>
</html>
`;

const EMPTY_PAGE = String.raw`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>{title}</title>
<style>body{{font-family:-apple-system,sans-serif;max-width:640px;
margin:4em auto;text-align:center;color:#555}}</style></head>
<body>
<h1>Nothing to review</h1>
<p>{source} contained zero case records. That is a valid outcome (e.g. a
fresh run before any case executed) ${"—"} this is not an error. Re-run
evalup build-review-viewer once the run has produced cases.</p>
</body></html>
`;

/** str.format for PAGE and EMPTY_PAGE: `{name}` from `values`, `{{` and `}}` as single braces. */
function format(template: string, values: Record<string, string>): string {
  let out = "";
  let i = 0;
  while (i < template.length) {
    const ch = template[i] as string;
    if (ch === "{" && template[i + 1] === "{") {
      out += "{";
      i += 2;
    } else if (ch === "}" && template[i + 1] === "}") {
      out += "}";
      i += 2;
    } else if (ch === "{") {
      const end = template.indexOf("}", i);
      out += values[template.slice(i + 1, end)] as string;
      i = end + 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/** _no_script_break: "<", ">" and "&" as JSON string escapes, so nothing steers the HTML tokenizer out of the
 * embedded JSON <script> block (Django's _json_script_escapes). One pass. */
function noScriptBreak(s: string): string {
  let out = "";
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const rep = c === 0x3c ? "\\u003C" : c === 0x3e ? "\\u003E" : c === 0x26 ? "\\u0026" : null;
    if (rep !== null) {
      out += s.slice(last, i) + rep;
      last = i + 1;
    }
  }
  return out + s.slice(last);
}

/** _finite: the same tree with every non-finite float spelled as a string. */
function finite(node: unknown): unknown {
  if (isFloat(node) && !Number.isFinite(toNumber(node))) return pyStr(node);
  if (isDict(node)) return new PyDict(items(node as PyDict<unknown, PyKey>).map(([k, v]) => [k, finite(v)] as const));
  if (Array.isArray(node)) return node.map((v: unknown) => finite(v));
  return node;
}

/** TypeScript only: what the page's saved labels are filed under. A run's id and plan hash, which a --resume and a
 * moved directory keep; for any other input, its resolved path and glob. Hashed, so the page names no local path. */
export function runKey(runPath: string, pattern: string | null): string {
  let of: JsonValue[] = ["path", osPath.realpath(runPath), pattern];
  const manifest = PPath.of(runPath).child("manifest.yaml");
  if (manifest.isFile()) {
    const doc = asDict(sibling(manifest.parent, "manifest.yaml", true));
    const id = [get(doc, "run_id"), get(doc, "plan_sha256")] as JsonValue[];
    if (id.every((x) => truthy(x))) of = ["run", ...id];
  }
  return digest(of);
}

/** Did the run `runPath` is, or is in, record `data_may_contain_pii: true`? */
function holdsPii(runPath: string): boolean {
  for (let dir = osPath.abspath(runPath); dir !== "/"; dir = osPath.dirname(dir)) {
    if (osPath.isfile(osPath.join(dir, "manifest.yaml"))) {
      return get(asDict(sibling(PPath.of(dir), "manifest.yaml", true)), "data_may_contain_pii") === true;
    }
  }
  return false;
}

function digest(value: JsonValue): string {
  return createHash("sha256").update(dumps(value, { sortKeys: true })).digest("hex").slice(0, 32);
}

// What the reviewer reads, and so what a saved label is about. Not the verdict: a re-scored answer is the same answer.
const EVIDENCE = ["case_id", "request", "route", "answer", "result", "tool_calls"] as const;

function evidence(r: Dict): JsonValue[] {
  return [...EVIDENCE.map((f) => get(r, f)), asDicts(get(r, "conversation_turns")).map(evidence)];
}

/** build_page. `key` is the run's (runKey). */
export function buildPage(records: Dict[], annotations: Dict[], title: string, source: string, key: string): string {
  if (records.length === 0) return format(EMPTY_PAGE, { title: esc(title), source: esc(source) });
  // trace_id is the viewer's primary key: two records sharing one are disambiguated, and flagged in the page.
  const taken = new PyDict<true, PyKey>();
  const seen = new Map<string, number>();
  records.forEach((r, i) => {
    const hash = digest([key, ...evidence(r)]);
    const n = (seen.get(hash) ?? 0) + 1;
    seen.set(hash, n);
    r.set("record_key", n === 1 ? hash : `${hash}-${n}`);
    // For the list, which shows one line of it.
    const turns = asDicts(get(r, "conversation_turns"));
    r.set("turn_count", turns.length);
    const said = userMessage(get(turns[0] ?? r, "request"));
    r.set("user_message", said === null ? null : cpSlice(said, null, 300));
    // Render BEFORE backfilling the ids, so a synthesized id is still flagged.
    r.set("detail_html", renderRecord(r, i));
    // Not setdefault: an explicit "trace_id": null must be backfilled too.
    if (!truthy(get(r, "case_id"))) r.set("case_id", firstTruthy(get(r, "trace_id"), `case-${i}`) as JsonValue);
    if (!truthy(get(r, "trace_id"))) r.set("trace_id", r.get("case_id") as JsonValue);
    if (taken.has(r.get("trace_id") as PyKey)) {
      const original = r.get("trace_id") as JsonValue;
      r.set("trace_id", `${pyStr(original)}#${i}`);
      r.set("duplicate_trace_id", original);
      // Appended rather than rendered inside render_record: the id is not known to be a duplicate until the ids
      // before it have been seen.
      r.set(
        "detail_html",
        (r.get("detail_html") as string) +
          `<div class="callout">Duplicate id <b>${esc(original)}</b> — ` +
          `another record in this run carries it too. Annotations are ` +
          `keyed per record, so this one was disambiguated to ` +
          `<b>${esc(r.get("trace_id"))}</b>; that suffix is this viewer's, ` +
          `not the dataset's.</div>`,
      );
    }
    taken.set(r.get("trace_id") as PyKey, true);
  });
  const traceData = noScriptBreak(dumps(finite(new PyDict<JsonValue>([["run_key", key], ["records", records]])), { allowNan: false }));
  const annotationData = noScriptBreak(dumps(finite(annotations), { allowNan: false }));
  return format(PAGE, {
    title: esc(title),
    css: CSS,
    js: JS,
    trace_data: traceData,
    annotation_data: annotationData,
  });
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({ description: DESCRIPTION });
  addVersionFlag(ap);
  ap.addArgument("run_path", {
    help: "a run directory of *.json case records, or a " + "single JSON file (array, {cases:[...]}, or one " + "record)",
  });
  ap.addArgument(["-a", "--annotations"], {
    default: null,
    help: "existing annotations JSONL " + "(trace_id/label/category/critique/reviewer/ts); " + "omit to start with none",
  });
  ap.addArgument(["-o", "--output"], { default: null, help: "destination .html path (default: print to stdout)" });
  ap.addArgument("--title", { default: null, help: "page title (default: derived from run_path)" });
  ap.addArgument("--glob", {
    default: null,
    dest: "glob_pattern",
    help:
      "when run_path is a directory, which files hold case " +
      "records. Default: 'cases/*/verdict.json' for a " +
      "evalup run-cases run directory (one holding " +
      "manifest.yaml and cases/), otherwise a flat " +
      "'*.json' scan",
  });
  const a = ap.parseArgs(argv);
  const runPath = a["run_path"] as string;

  const [records, source, name] = loadRecords(runPath, (a["glob_pattern"] as string | null) ?? null);
  let annotations: Dict[] = [];
  const annotationsPath = (a["annotations"] as string | null) ?? null;
  if (annotationsPath) annotations = loadJsonl(annotationsPath, null, ["trace_id"]);

  const titleArg = (a["title"] as string | null) ?? null;
  const title = titleArg ? titleArg : `Review — ${name}`;
  const page = buildPage(records, annotations, title, source,
    runKey(runPath, (a["glob_pattern"] as string | null) ?? null));

  const output = (a["output"] as string | null) ?? null;
  // The page holds the run's raw answers (#316).
  if (output && !output.startsWith("/dev/") && holdsPii(runPath) && outputRefusal(output) === null) {
    const refusal = ignorePage(output);
    if (refusal !== null) die(refusal);
  }
  writeOutput(output, page);
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));

