// evalup's regex engine: Python `re` for str patterns, in TypeScript, with a wall clock inside the match loop.
//
// Why it exists (docs/ts-port-handoff.md §1.1, §3): a native RegExp gives a silent wrong "no match" on a runaway
// pattern, cannot be interrupted, and differs from Python on `$`, `\Z`, `\w \d \s \b`, captures in loops and
// unset backreferences. Every user pattern, and every pattern of evalup's own, is compiled and matched here.
//
// How it is built. It is a port, not a design: the parser follows CPython 3.11's Lib/re/_parser.py statement for
// statement (same errors, same positions), the compiler follows Lib/re/_compiler.py (same opcodes, same charset
// and case-insensitive rules, same search prefix), and the matcher follows Modules/_sre/sre_lib.h (same explicit
// context stack, same mark save/restore points, same repeat contexts). That is deliberate: sre's capture and
// backtracking quirks are part of what a pattern means, and only the same structure reproduces them. The oracle
// is CPython 3.11 (tests-ts/golden-gen/gen_pyre_fuzz.py); the Unicode tables are read from it
// (_pyre_tables.ts). This file is a derived work of those three sources, which are Secret Labs' Regular
// Expression Engine: Copyright (c) 1997-2001 by Secret Labs AB, redistributed under CNRI's Python 1.6 licence,
// with later changes Copyright (c) Python Software Foundation under the PSF License Version 2. Both licences,
// the SRE notice and the summary of changes are in LICENSE-PSF.txt.
//
// All positions are code points, as in Python: `start()`, `end()`, `span()` and every slice count U+1F600 as one.
//
// --- The `re` surface evalup's scripts use (inventory of scripts/*.py, 2026-12-07) ---
//   module functions  re.compile (42 sites), re.search (9), re.sub (4), re.escape (4), re.match (1),
//                     re.finditer (1), re.findall (1)
//   Pattern methods   .search .match .fullmatch .finditer .findall .sub; attribute .pattern
//   repl in sub       a str with no backslash; a str with \1 \2 group references; a callable (m) -> str
//   Match methods     .group(0) .group(n) .groups() .start() .end() .span()
//   flags             re.I / re.IGNORECASE, re.DOTALL as arguments; (?m) inline; (?i:...) named in messages
//   errors            `except re.error` at five user-pattern sites, three of them printing str(exc);
//                     sim_replay also catches OverflowError, ValueError and RecursionError from re
//   syntax            classes and ranges, \d \s \w \W \S \b, greedy and lazy repeats, {m,n}, groups, (?:...),
//                     lookahead (?= (?!, lookbehind (?<= (?<!, alternation, ^ $ under (?m)
//   not used by evalup's own patterns, but reachable from a user pattern, so built and fuzzed all the same:
//                     named groups, backreferences, conditionals, split, subn, groupdict, lastindex, lastgroup,
//                     expand, flags a s x, scoped flags, \A \Z, octal / \x / \u / \U escapes
//   user-pattern entry points: score_answer `/pattern/` (re.search), score_authz --id-pattern (finditer),
//                     run_cases invocation.result_pattern (re.search, group(1) or group(0)), sim_replay
//                     (re.finditer, spans), validate_cases (re.search with re.IGNORECASE), _common.found_in.
//                     The slash form is tested inline in three scripts (`entry[1:-1]`); none parses flags after
//                     the closing slash (score_answer refuses `/x/i`), so there is no parseUserRegex here.
//
// --- Refused; each throws PyReUnsupportedError, a PyReError (refusedConstruct names it) ---
//   `\N{NAME}`: needs the Unicode name table. validate_cases rejects a case entry using it and the runner refuses
//       the plan (docs/python-differences.md). Possessive quantifiers `*+ ++ ?+ {m,n}+` and atomic groups `(?>...)`
//       are built, as 3.11 has them (stage 5-C; refused before it, and a must_not_contain check using one read
//       "invalid regex" where Python failed the case).
//   Not refused, because CPython already refuses them and the message is CPython's: a global flag not at the
//       start (3.11's error; 3.9 warned), inline `(?L)`, variable-width lookbehind. `flags=LOCALE` is a
//       ReValueError, as in Python.
//   Case folding: nothing is refused. The fold tables are CPython's own (`_sre.unicode_tolower`, the C
//       uppercase mapping, `re._casefix`), and the golden file checks every cased code point against CPython.
//
// --- Not reproducible, so not compared ---
//   RecursionError depends on the caller's stack depth in CPython (496 nested groups at top level on 3.11.14).
//       Here nesting deeper than MAX_NESTING throws ReRecursionError.
//   A DeprecationWarning or FutureWarning (a non-ASCII group number, "possible nested set") has no counterpart.
//   re.DEBUG is accepted and prints nothing. `pos` and `endpos` arguments are not implemented (no caller).
//   bytes patterns are not implemented (no caller).
//
// --- The clock, and what a porter does with it ---
//   A regex call is unbounded by default, as in Python: evalup's own patterns run to the end.
//   A user pattern is bounded where `_common.run_bounded` bounds it today (score_answer, score_authz's
//       id_tokens, run_cases' result_pattern, sim_replay's spans, validate_cases' occurs): wrap the same lambda in
//       `runBounded(fn)`. It is SIGALRM's wall clock around the whole of `fn` (REGEX_TIMEOUT_S), so the time in a
//       `sub` callable or between `finditer` matches counts, exactly as under the signal. Synchronous only.
//   The matcher reads the clock every CLOCK_CHECK_STEPS steps (opcodes, characters consumed by a
//       single-character repeat, search positions) and throws RegexTimeout; it never returns a wrong answer.
//   `{ timeout: seconds }` on one call is a second, narrower bound: the engine's own time for that call.
//   Python-side exceptions are separate classes so a port can keep each `except` clause as it is: `re.error` is
//       PyReError (PyReUnsupportedError is one); ValueError, IndexError, OverflowError, RecursionError and
//       TypeError are ReValueError, ReIndexError, ReOverflowError, ReRecursionError and ReTypeError, and are NOT
//       PyReError, exactly as they are not `re.error`.
//
// --- Speed (Bun 1.4.3, Apple silicon, 2026-12-07) ---
//   100 KB of prose: a literal 0.2 ms; `\bword\b` 2 ms; `(?i)foo|bar`, found_in's lookaround shape, the record-id
//       pattern and the quickstart's `(?m)` list pattern 4 to 5 ms each. 1 MB: 9 to 62 ms.
//   Slower than CPython, and known: 2 to 6 times on texts of 10 MB and more, where building the code-point
//       array for each call (4 bytes per character) dominates. Only a subject of at most 65,536 UTF-16 units is
//       kept between calls.

import {
  ALPHA_SET,
  DIGIT_SET,
  EXTRA_CASES,
  LOWER_MAP,
  PRINTABLE_SET,
  SPACE_SET,
  UPPER_MAP,
  WORD_SET,
  XID_CONTINUE_SET,
  XID_START_SET,
} from "./_pyre_tables.ts";

export { CPYTHON_VERSION, UNICODE_VERSION } from "./_pyre_tables.ts";

// ---------------------------------------------------------------------------------------------------------------
// Flags (the values of Python's re.RegexFlag)

export const TEMPLATE = 1;
export const T = 1;
export const IGNORECASE = 2;
export const I = 2;
export const LOCALE = 4;
export const L = 4;
export const MULTILINE = 8;
export const M = 8;
export const DOTALL = 16;
export const S = 16;
export const UNICODE = 32;
export const U = 32;
export const VERBOSE = 64;
export const X = 64;
export const DEBUG = 128;
export const ASCII = 256;
export const A = 256;

const TYPE_FLAGS = ASCII | LOCALE | UNICODE;
const GLOBAL_FLAGS = DEBUG | TEMPLATE;

/** _common.REGEX_TIMEOUT_S: runBounded's default wall-clock bound, in seconds. Not a default for a bare call. */
export const REGEX_TIMEOUT_S = 2.0;
/** The clock is read once per this many matcher steps. */
export const CLOCK_CHECK_STEPS = 4096;
/** Group nesting past this throws ReRecursionError (CPython 3.11.14 raises RecursionError at 496 at top level). */
export const MAX_NESTING = 480;

const MAXREPEAT = 4294967295;
const MAXCODE = 4294967295;
const MAXGROUPS = 1073741823;
const MAXWIDTH = 2 ** 64;
const INT_MAX_STR_DIGITS = 4300;

// ---------------------------------------------------------------------------------------------------------------
// Errors

function pySliceIndex(index: number, length: number): number {
  if (index < 0) return Math.max(0, index + length);
  return Math.min(index, length);
}

/** Python's `re.error`. `message` is `str(exc)`: the message, " at position N", and line and column when the
 *  pattern has a newline. */
export class PyReError extends Error {
  readonly msg: string;
  readonly pattern: string | null;
  readonly pos: number | null;
  readonly lineno: number | null;
  readonly colno: number | null;

  constructor(msg: string, pattern: string | null = null, pos: number | null = null) {
    let text = msg;
    let lineno: number | null = null;
    let colno: number | null = null;
    if (pattern !== null && pos !== null) {
      text = `${msg} at position ${pos}`;
      const chars = Array.from(pattern);
      const stop = pySliceIndex(pos, chars.length);
      let count = 0;
      let last = -1;
      for (let i = 0; i < stop; i++) {
        if (chars[i] === "\n") {
          count += 1;
          last = i;
        }
      }
      lineno = count + 1;
      colno = pos - last;
      if (pattern.includes("\n")) text = `${text} (line ${lineno}, column ${colno})`;
    }
    super(text);
    this.name = "PyReError";
    this.msg = msg;
    this.pattern = pattern;
    this.pos = pos;
    this.lineno = lineno;
    this.colno = colno;
  }
}

/** A construct Python accepts and this engine refuses by name. A PyReError, so a caller that reports an invalid
 *  regex reports this the same way. */
export class PyReUnsupportedError extends PyReError {
  readonly construct: string;

  constructor(construct: string, pattern: string, pos: number) {
    super(`not supported by evalup's regex engine: ${construct}`, pattern, pos);
    this.name = "PyReUnsupportedError";
    this.construct = construct;
  }
}

/** The step clock ran out: Python's `_common.RegexTimeout`. Never a result. */
export class RegexTimeout extends Error {
  constructor(seconds: number) {
    super(`regex did not finish within ${seconds}s`);
    this.name = "RegexTimeout";
  }
}

/** Where Python's `re` raises ValueError (not re.error): `flags=re.LOCALE` on a str pattern, ASCII with UNICODE,
 *  flags given with a compiled pattern, a repeat count of more than 4300 digits. */
export class ReValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReValueError";
  }
}

/** Where Python's `re` raises IndexError: `m.group(9)` with no such group, `\g<name>` naming no group. */
export class ReIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReIndexError";
  }
}

/** Where Python's `re` raises OverflowError: a repeat count of 4294967295 or more. */
export class ReOverflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReOverflowError";
  }
}

/** Where Python's `re` raises TypeError: a `sub` callable that returns something other than a str. */
export class ReTypeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReTypeError";
  }
}

/** type(x).__name__ for the JavaScript values a callable can hand back by mistake. */
function pyTypeName(value: unknown): string {
  switch (typeof value) {
    case "number":
      return Number.isInteger(value) ? "int" : "float";
    case "bigint":
      return "int";
    case "boolean":
      return "bool";
    case "function":
      return "function";
    case "symbol":
      return "symbol";
    case "object":
      if (value === null) return "NoneType";
      if (Array.isArray(value)) return "list";
      if (value instanceof Uint8Array) return "bytes";
      return "dict";
    case "string":
      return "str";
    case "undefined":
      return "NoneType";
  }
}

/** Where Python's `re` raises SystemError: a match whose capture group's start is past its end, which CPython 3.11
 *  reaches on a possessive repeat or atomic group whose body is a branch holding a group (re.match('(?:(a)|b)*+',
 *  'aabb'): a failed alternative's start mark is kept). Not re.error, so no `except re.error` catches it. */
export class ReSystemError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReSystemError";
  }
}

/** Stands for Python's RecursionError on a deeply nested pattern (see MAX_NESTING). */
export class ReRecursionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReRecursionError";
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Character tables (decoded from _pyre_tables.ts on first use)

class CodePointSet {
  private readonly source: string;
  private ranges: Int32Array | null = null; // [start, end) pairs
  private bmp: Uint8Array | null = null;

  constructor(source: string) {
    this.source = source;
  }

  private load(): Int32Array {
    if (this.ranges !== null) return this.ranges;
    const parts = this.source.split(" ");
    const ranges = new Int32Array(parts.length * 2);
    const bmp = new Uint8Array(8192);
    let end = 0;
    let n = 0;
    for (const part of parts) {
      const comma = part.indexOf(",");
      const start = end + parseInt(part.slice(0, comma), 36);
      end = start + parseInt(part.slice(comma + 1), 36);
      ranges[n++] = start;
      ranges[n++] = end;
      const stop = Math.min(end, 0x10000);
      for (let c = start; c < stop; c++) bmp[c >> 3] = (bmp[c >> 3] as number) | (1 << (c & 7));
    }
    this.ranges = ranges;
    this.bmp = bmp;
    return ranges;
  }

  has(ch: number): boolean {
    let bmp = this.bmp;
    if (bmp === null) {
      this.load();
      bmp = this.bmp as unknown as Uint8Array;
    }
    if (ch < 0x10000) return ((bmp[ch >> 3] as number) & (1 << (ch & 7))) !== 0;
    const ranges = this.load();
    let lo = 0;
    let hi = ranges.length >> 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((ranges[2 * mid + 1] as number) <= ch) lo = mid + 1;
      else hi = mid;
    }
    return lo < ranges.length >> 1 && (ranges[2 * lo] as number) <= ch;
  }
}

const WORD = new CodePointSet(WORD_SET);
const DIGIT = new CodePointSet(DIGIT_SET);
const SPACE = new CodePointSet(SPACE_SET);
const ALPHA = new CodePointSet(ALPHA_SET);
const PRINTABLE = new CodePointSet(PRINTABLE_SET);
const XID_START = new CodePointSet(XID_START_SET);
const XID_CONTINUE = new CodePointSet(XID_CONTINUE_SET);

class CaseMap {
  private readonly source: string;
  private pages: (Int32Array | undefined)[] | null = null;

  constructor(source: string) {
    this.source = source;
  }

  private load(): (Int32Array | undefined)[] {
    const pages: (Int32Array | undefined)[] = [];
    let last = 0;
    for (const part of this.source.split(" ")) {
      const fields = part.split(",");
      const start = last + parseInt(fields[0] as string, 36);
      const count = parseInt(fields[1] as string, 36);
      const step = parseInt(fields[2] as string, 36);
      const delta = parseInt(fields[3] as string, 36);
      for (let k = 0; k < count; k++) {
        const c = start + k * step;
        let page = pages[c >> 8];
        if (page === undefined) {
          page = new Int32Array(256);
          pages[c >> 8] = page;
        }
        page[c & 255] = delta;
      }
      last = start + (count - 1) * step;
    }
    this.pages = pages;
    return pages;
  }

  map(ch: number): number {
    const pages = this.pages ?? this.load();
    const page = pages[ch >> 8];
    return page === undefined ? ch : ch + (page[ch & 255] as number);
  }
}

const LOWER = new CaseMap(LOWER_MAP);
const UPPER = new CaseMap(UPPER_MAP);

/** Py_UNICODE_TOLOWER: the simple lowercase mapping `_sre` uses. */
function lowerUnicode(ch: number): number {
  if (ch < 128) return ch >= 65 && ch <= 90 ? ch + 32 : ch;
  return LOWER.map(ch);
}

function upperUnicode(ch: number): number {
  if (ch < 128) return ch >= 97 && ch <= 122 ? ch - 32 : ch;
  return UPPER.map(ch);
}

function lowerAscii(ch: number): number {
  return ch >= 65 && ch <= 90 ? ch + 32 : ch;
}

function iscasedUnicode(ch: number): boolean {
  return ch !== lowerUnicode(ch) || ch !== upperUnicode(ch);
}

function iscasedAscii(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
}

let extraCases: Map<number, readonly number[]> | null = null;

function fixesOf(lo: number): readonly number[] | undefined {
  if (extraCases === null) {
    extraCases = new Map();
    for (const row of EXTRA_CASES) extraCases.set(row[0] as number, row.slice(1));
  }
  return extraCases.get(lo);
}

function isAsciiWord(ch: number): boolean {
  return (ch >= 97 && ch <= 122) || (ch >= 65 && ch <= 90) || (ch >= 48 && ch <= 57) || ch === 95;
}

function isUniWord(ch: number): boolean {
  if (ch < 128) return isAsciiWord(ch);
  return WORD.has(ch);
}

function isAsciiSpace(ch: number): boolean {
  return ch === 32 || (ch >= 9 && ch <= 13);
}

// ---------------------------------------------------------------------------------------------------------------
// The few str methods the parser's messages and checks need, as Python defines them

function cpOf(ch: string): number {
  return ch.codePointAt(0) as number;
}

function hex(n: number, width: number): string {
  return n.toString(16).padStart(width, "0");
}

/** repr() of a str. */
function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of text) {
    const c = cpOf(ch);
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (c < 0x20 || c === 0x7f) out += `\\x${hex(c, 2)}`;
    else if (c < 0x7f) out += ch;
    else if (PRINTABLE.has(c)) out += ch;
    else if (c < 0x100) out += `\\x${hex(c, 2)}`;
    else if (c < 0x10000) out += `\\u${hex(c, 4)}`;
    else out += `\\U${hex(c, 8)}`;
  }
  return out + quote;
}

function isIdentifier(name: string): boolean {
  let first = true;
  for (const ch of name) {
    const c = cpOf(ch);
    if (first ? !XID_START.has(c) : !XID_CONTINUE.has(c)) return false;
    first = false;
  }
  return !first;
}

function isAlpha(text: string): boolean {
  let any = false;
  for (const ch of text) {
    if (!ALPHA.has(cpOf(ch))) return false;
    any = true;
  }
  return any;
}

function intTooLong(digits: number): ReValueError {
  return new ReValueError(
    `Exceeds the limit (${INT_MAX_STR_DIGITS} digits) for integer string conversion: value has ${digits} digits; ` +
      "use sys.set_int_max_str_digits() to increase the limit",
  );
}

/** int(text) for a str, base 10: whitespace stripped, a sign, Unicode decimal digits, single underscores between
 *  digits. `null` is ValueError. */
function pyInt(text: string): bigint | null {
  const chars: string[] = [];
  for (const ch of text) {
    const c = cpOf(ch);
    // CPython maps a non-ASCII space to " " and leaves ASCII alone, then strips C whitespace: so U+00A0 and
    // U+0085 are stripped, and U+001C to U+001F (which str.isspace() accepts) are not
    if (c < 128) chars.push(ch);
    else if (SPACE.has(c)) chars.push(" ");
    else if (DIGIT.has(c)) {
      // decimal digits come in runs of ten, 0 to 9 (asserted by the table generator)
      chars.push(String((c - runStart(c)) % 10));
    } else return null;
  }
  let lo = 0;
  let hi = chars.length;
  while (lo < hi && WHITESPACE.includes(chars[lo] as string)) lo += 1;
  while (hi > lo && WHITESPACE.includes(chars[hi - 1] as string)) hi -= 1;
  let negative = false;
  if (lo < hi && (chars[lo] === "+" || chars[lo] === "-")) {
    negative = chars[lo] === "-";
    lo += 1;
  }
  if (lo >= hi) return null;
  let digits = "";
  let prevUnderscore = true; // a leading underscore is invalid
  for (let i = lo; i < hi; i++) {
    const ch = chars[i] as string;
    if (ch === "_") {
      if (prevUnderscore) return null;
      prevUnderscore = true;
    } else if (ch >= "0" && ch <= "9") {
      digits += ch;
      prevUnderscore = false;
    } else return null;
  }
  if (prevUnderscore) return null;
  if (digits.length > INT_MAX_STR_DIGITS) throw intTooLong(digits.length);
  const value = BigInt(digits);
  return negative ? -value : value;
}

/** The first code point of the run of ten decimal digits `c` is in. */
function runStart(c: number): number {
  let start = c;
  while (DIGIT.has(start - 1)) start -= 1;
  // adjacent runs (none in Unicode 14, but cheap to honour): step in tens from the contiguous block's start
  return start + Math.floor((c - start) / 10) * 10;
}

// ---------------------------------------------------------------------------------------------------------------
// Parser: Lib/re/_parser.py

const AT_BEGINNING = 0;
const AT_BEGINNING_LINE = 1;
const AT_BEGINNING_STRING = 2;
const AT_BOUNDARY = 3;
const AT_NON_BOUNDARY = 4;
const AT_END = 5;
const AT_END_LINE = 6;
const AT_END_STRING = 7;
const AT_UNI_BOUNDARY = 8;
const AT_UNI_NON_BOUNDARY = 9;

const CATEGORY_DIGIT = 0;
const CATEGORY_NOT_DIGIT = 1;
const CATEGORY_SPACE = 2;
const CATEGORY_NOT_SPACE = 3;
const CATEGORY_WORD = 4;
const CATEGORY_NOT_WORD = 5;
const CATEGORY_UNI_OFFSET = 6; // CH_UNICODE: each of the six above, plus this

type SetItem =
  | { readonly k: "negate" }
  | { readonly k: "literal"; readonly c: number }
  | { readonly k: "range"; readonly lo: number; readonly hi: number }
  | { readonly k: "category"; readonly cat: number };

type Node =
  | { readonly op: "literal"; readonly c: number }
  | { readonly op: "not_literal"; readonly c: number }
  | { readonly op: "any" }
  | { readonly op: "in"; readonly set: SetItem[] }
  | { readonly op: "at"; readonly at: number }
  | { readonly op: "branch"; readonly items: SubPattern[] }
  | {
      readonly op: "subpattern";
      readonly group: number | null;
      readonly addFlags: number;
      readonly delFlags: number;
      readonly p: SubPattern;
    }
  | {
      readonly op: "max_repeat" | "min_repeat" | "possessive_repeat";
      readonly min: number;
      readonly max: number;
      readonly p: SubPattern;
    }
  | { readonly op: "atomic_group"; readonly p: SubPattern }
  | { readonly op: "groupref"; readonly group: number }
  | {
      readonly op: "groupref_exists";
      readonly group: number;
      readonly yes: SubPattern;
      readonly no: SubPattern | null;
    }
  | { readonly op: "assert" | "assert_not"; readonly dir: number; readonly p: SubPattern };

type Width = readonly [number, number];

class ParseState {
  flags = 0;
  readonly groupdict = new Map<string, number>();
  readonly groupwidths: (Width | null)[] = [null]; // group 0
  lookbehindgroups: number | null = null;
  readonly grouprefpos = new Map<number, number>();

  get groups(): number {
    return this.groupwidths.length;
  }

  /** Returns the new group's number, or the message of the `error` Python raises. */
  opengroup(name: string | null): number | string {
    const gid = this.groups;
    this.groupwidths.push(null);
    if (name !== null) {
      const ogid = this.groupdict.get(name);
      if (ogid !== undefined) {
        return `redefinition of group name ${pyRepr(name)} as group ${gid}; was group ${ogid}`;
      }
      this.groupdict.set(name, gid);
    }
    return gid;
  }

  closegroup(gid: number, p: SubPattern): void {
    this.groupwidths[gid] = p.getwidth();
  }

  checkgroup(gid: number): boolean {
    return gid < this.groups && this.groupwidths[gid] !== null;
  }

  checklookbehindgroup(gid: number, source: Tokenizer): void {
    if (this.lookbehindgroups !== null) {
      if (!this.checkgroup(gid)) throw source.error("cannot refer to an open group");
      if (gid >= this.lookbehindgroups) {
        throw source.error("cannot refer to group defined in the same lookbehind subpattern");
      }
    }
  }
}

class SubPattern {
  readonly state: ParseState;
  data: Node[];
  width: Width | null = null;

  constructor(state: ParseState, data: Node[] = []) {
    this.state = state;
    this.data = data;
  }

  getwidth(): Width {
    if (this.width !== null) return this.width;
    let lo = 0;
    let hi = 0;
    for (const node of this.data) {
      switch (node.op) {
        case "branch": {
          let i = MAXWIDTH;
          let j = 0;
          for (const item of node.items) {
            const [l, h] = item.getwidth();
            i = Math.min(i, l);
            j = Math.max(j, h);
          }
          lo += i;
          hi += j;
          break;
        }
        case "atomic_group":
        case "subpattern": {
          const [i, j] = node.p.getwidth();
          lo += i;
          hi += j;
          break;
        }
        case "max_repeat":
        case "min_repeat":
        case "possessive_repeat": {
          const [i, j] = node.p.getwidth();
          lo += i * node.min;
          if (node.max === MAXREPEAT && j) hi = MAXWIDTH;
          else hi += j * node.max;
          break;
        }
        case "any":
        case "in":
        case "literal":
        case "not_literal":
          lo += 1;
          hi += 1;
          break;
        case "groupref": {
          const [i, j] = this.state.groupwidths[node.group] as Width;
          lo += i;
          hi += j;
          break;
        }
        case "groupref_exists": {
          let [i, j] = node.yes.getwidth();
          if (node.no !== null) {
            const [l, h] = node.no.getwidth();
            i = Math.min(i, l);
            j = Math.max(j, h);
          } else i = 0;
          lo += i;
          hi += j;
          break;
        }
        case "at":
        case "assert":
        case "assert_not":
          break;
      }
    }
    this.width = [Math.min(lo, MAXWIDTH), Math.min(hi, MAXWIDTH)];
    return this.width;
  }
}

class Tokenizer {
  readonly string: string;
  readonly chars: string[];
  index = 0;
  next: string | null = null;
  private nextLen = 0;

  constructor(text: string) {
    this.string = text;
    this.chars = Array.from(text);
    this.advance();
  }

  private advance(): void {
    let index = this.index;
    let char = this.chars[index];
    if (char === undefined) {
      this.next = null;
      this.nextLen = 0;
      return;
    }
    this.nextLen = 1;
    if (char === "\\") {
      index += 1;
      const more = this.chars[index];
      if (more === undefined) {
        throw new PyReError("bad escape (end of pattern)", this.string, this.chars.length - 1);
      }
      char += more;
      this.nextLen = 2;
    }
    this.index = index + 1;
    this.next = char;
  }

  match(char: string): boolean {
    if (char === this.next) {
      this.advance();
      return true;
    }
    return false;
  }

  get(): string | null {
    const current = this.next;
    this.advance();
    return current;
  }

  getwhile(n: number, charset: string): string {
    let result = "";
    for (let i = 0; i < n; i++) {
      const c = this.next;
      if (c === null || c.length !== 1 || !charset.includes(c)) break;
      result += c;
      this.advance();
    }
    return result;
  }

  getuntil(terminator: string, name: string): string {
    let result = "";
    let length = 0;
    for (;;) {
      const c = this.next;
      const cLen = this.nextLen;
      this.advance();
      if (c === null) {
        if (!result) throw this.error(`missing ${name}`);
        throw this.error(`missing ${terminator}, unterminated name`, length);
      }
      if (c === terminator) {
        if (!result) throw this.error(`missing ${name}`, 1);
        break;
      }
      result += c;
      length += cLen;
    }
    return result;
  }

  tell(): number {
    return this.index - this.nextLen;
  }

  seek(index: number): void {
    this.index = index;
    this.advance();
  }

  error(msg: string, offset = 0): PyReError {
    return new PyReError(msg, this.string, this.tell() - offset);
  }

  unsupported(construct: string, offset = 0): PyReUnsupportedError {
    return new PyReUnsupportedError(construct, this.string, this.tell() - offset);
  }

  checkgroupname(name: string, offset: number): void {
    if (!isIdentifier(name)) {
      throw this.error(`bad character in group name ${pyRepr(name)}`, cpLen(name) + offset);
    }
  }
}

function cpLen(text: string): number {
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}

const DIGITS = "0123456789";
const OCTDIGITS = "01234567";
const HEXDIGITS = "0123456789abcdefABCDEF";
const ASCIILETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const WHITESPACE = " \t\n\r\v\f";
const SPECIAL_CHARS = ".\\[{()*+?^$|";
const REPEAT_CHARS = "*+?{";

/** `token in "abc"` for a token of one character (an escape token is two and is never in one of these). */
function oneOf(token: string | null, chars: string): boolean {
  return token !== null && token.length <= 2 && cpLen(token) === 1 && chars.includes(token);
}

const ESCAPES = new Map<string, number>([
  ["\\a", 7],
  ["\\b", 8],
  ["\\f", 12],
  ["\\n", 10],
  ["\\r", 13],
  ["\\t", 9],
  ["\\v", 11],
  ["\\\\", 92],
]);

function categoryNode(escape: string): Node | null {
  switch (escape) {
    case "\\A":
      return { op: "at", at: AT_BEGINNING_STRING };
    case "\\b":
      return { op: "at", at: AT_BOUNDARY };
    case "\\B":
      return { op: "at", at: AT_NON_BOUNDARY };
    case "\\d":
      return { op: "in", set: [{ k: "category", cat: CATEGORY_DIGIT }] };
    case "\\D":
      return { op: "in", set: [{ k: "category", cat: CATEGORY_NOT_DIGIT }] };
    case "\\s":
      return { op: "in", set: [{ k: "category", cat: CATEGORY_SPACE }] };
    case "\\S":
      return { op: "in", set: [{ k: "category", cat: CATEGORY_NOT_SPACE }] };
    case "\\w":
      return { op: "in", set: [{ k: "category", cat: CATEGORY_WORD }] };
    case "\\W":
      return { op: "in", set: [{ k: "category", cat: CATEGORY_NOT_WORD }] };
    case "\\Z":
      return { op: "at", at: AT_END_STRING };
    default:
      return null;
  }
}

const FLAGS = new Map<string, number>([
  ["i", IGNORECASE],
  ["L", LOCALE],
  ["m", MULTILINE],
  ["s", DOTALL],
  ["x", VERBOSE],
  ["a", ASCII],
  ["t", TEMPLATE],
  ["u", UNICODE],
]);

/** The shared tail of _class_escape and _escape: \x \u \U \N. Returns the code point, or null when `c` is none of
 *  them. `escape` is the two-character token. */
function hexEscape(source: Tokenizer, escape: string, c: string): number | null {
  if (c === "x") {
    const full = escape + source.getwhile(2, HEXDIGITS);
    if (full.length !== 4) throw source.error(`incomplete escape ${full}`, full.length);
    return parseInt(full.slice(2), 16);
  }
  if (c === "u") {
    const full = escape + source.getwhile(4, HEXDIGITS);
    if (full.length !== 6) throw source.error(`incomplete escape ${full}`, full.length);
    return parseInt(full.slice(2), 16);
  }
  if (c === "U") {
    const full = escape + source.getwhile(8, HEXDIGITS);
    if (full.length !== 10) throw source.error(`incomplete escape ${full}`, full.length);
    const value = parseInt(full.slice(2), 16);
    // chr(c) raises ValueError past U+10FFFF, which the parser turns into "bad escape"
    if (value > 0x10ffff) throw source.error(`bad escape ${full}`, full.length);
    return value;
  }
  if (c === "N") {
    throw source.unsupported("named character escape \\N{...}", 2);
  }
  return null;
}

function classEscape(source: Tokenizer, escape: string): SetItem {
  const simple = ESCAPES.get(escape);
  if (simple !== undefined) return { k: "literal", c: simple };
  const category = categoryNode(escape);
  if (category !== null && category.op === "in") return category.set[0] as SetItem;
  const c = Array.from(escape)[1] as string;
  const viaHex = hexEscape(source, escape, c);
  if (viaHex !== null) return { k: "literal", c: viaHex };
  if (OCTDIGITS.includes(c)) {
    const full = escape + source.getwhile(2, OCTDIGITS);
    const value = parseInt(full.slice(1), 8);
    if (value > 0o377) {
      throw source.error(`octal escape value ${full} outside of range 0-0o377`, full.length);
    }
    return { k: "literal", c: value };
  }
  if (DIGITS.includes(c)) throw source.error(`bad escape ${escape}`, 2);
  if (ASCIILETTERS.includes(c)) throw source.error(`bad escape ${escape}`, 2);
  return { k: "literal", c: cpOf(c) };
}

function parseEscape(source: Tokenizer, escape: string, state: ParseState): Node {
  const category = categoryNode(escape);
  if (category !== null) return category;
  const simple = ESCAPES.get(escape);
  if (simple !== undefined) return { op: "literal", c: simple };
  const c = Array.from(escape)[1] as string;
  const viaHex = hexEscape(source, escape, c);
  if (viaHex !== null) return { op: "literal", c: viaHex };
  if (c === "0") {
    const full = escape + source.getwhile(2, OCTDIGITS);
    return { op: "literal", c: parseInt(full.slice(1), 8) };
  }
  if (DIGITS.includes(c)) {
    // octal escape *or* decimal group reference (sigh)
    let full = escape;
    if (oneOf(source.next, DIGITS)) {
      full += source.get() as string;
      if (
        OCTDIGITS.includes(full[1] as string) &&
        OCTDIGITS.includes(full[2] as string) &&
        oneOf(source.next, OCTDIGITS)
      ) {
        full += source.get() as string;
        const value = parseInt(full.slice(1), 8);
        if (value > 0o377) {
          throw source.error(`octal escape value ${full} outside of range 0-0o377`, full.length);
        }
        return { op: "literal", c: value };
      }
    }
    // not an octal escape, so this is a group reference
    const group = parseInt(full.slice(1), 10);
    if (group < state.groups) {
      if (!state.checkgroup(group)) throw source.error("cannot refer to an open group", full.length);
      state.checklookbehindgroup(group, source);
      return { op: "groupref", group };
    }
    throw source.error(`invalid group reference ${group}`, full.length - 1);
  }
  if (ASCIILETTERS.includes(c)) throw source.error(`bad escape ${escape}`, 2);
  return { op: "literal", c: cpOf(c) };
}

function setItemKey(item: SetItem): string {
  switch (item.k) {
    case "negate":
      return "n";
    case "literal":
      return `l${item.c}`;
    case "range":
      return `r${item.lo}-${item.hi}`;
    case "category":
      return `c${item.cat}`;
  }
}

function uniq(items: SetItem[]): SetItem[] {
  const seen = new Set<string>();
  const out: SetItem[] = [];
  for (const item of items) {
    const key = setItemKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

/** Python's `==` on two (op, av) tuples: by value where av holds no SubPattern, by identity where it does. */
function nodeEq(a: Node, b: Node): boolean {
  if (a === b) return true;
  if (a.op !== b.op) return false;
  switch (a.op) {
    case "literal":
    case "not_literal":
      return a.c === (b as typeof a).c;
    case "any":
      return true;
    case "at":
      return a.at === (b as typeof a).at;
    case "groupref":
      return a.group === (b as typeof a).group;
    case "in": {
      const other = (b as typeof a).set;
      if (a.set.length !== other.length) return false;
      for (let i = 0; i < a.set.length; i++) {
        if (setItemKey(a.set[i] as SetItem) !== setItemKey(other[i] as SetItem)) return false;
      }
      return true;
    }
    case "branch":
    case "subpattern":
    case "max_repeat":
    case "min_repeat":
    case "possessive_repeat":
    case "atomic_group":
    case "groupref_exists":
    case "assert":
    case "assert_not":
      return false;
  }
}

function parseSub(source: Tokenizer, state: ParseState, verboseIn: boolean, nested: number): SubPattern {
  // parse an alternation: a|b|c
  if (nested > 2 * MAX_NESTING) throw new ReRecursionError("maximum recursion depth exceeded");
  let verbose = verboseIn;
  const items: SubPattern[] = [];
  for (;;) {
    items.push(parse(source, state, verbose, nested + 1, nested === 0 && items.length === 0));
    if (!source.match("|")) break;
    if (nested === 0) verbose = (state.flags & VERBOSE) !== 0;
  }
  if (items.length === 1) return items[0] as SubPattern;

  const subpattern = new SubPattern(state);

  // check if all items share a common prefix
  for (;;) {
    let prefix: Node | null = null;
    let all = true;
    for (const item of items) {
      const head = item.data[0];
      if (head === undefined) {
        all = false;
        break;
      }
      if (prefix === null) prefix = head;
      else if (!nodeEq(head, prefix)) {
        all = false;
        break;
      }
    }
    if (!all || prefix === null) break;
    // all subitems start with a common "prefix". move it out of the branch
    for (const item of items) item.data.shift();
    subpattern.data.push(prefix);
  }

  // check if the branch can be replaced by a character set
  const set: SetItem[] = [];
  let asSet = true;
  for (const item of items) {
    const only = item.data[0];
    if (item.data.length !== 1 || only === undefined) {
      asSet = false;
      break;
    }
    if (only.op === "literal") set.push({ k: "literal", c: only.c });
    else if (only.op === "in" && (only.set[0] as SetItem).k !== "negate") set.push(...only.set);
    else {
      asSet = false;
      break;
    }
  }
  if (asSet) {
    subpattern.data.push({ op: "in", set: uniq(set) });
    return subpattern;
  }
  subpattern.data.push({ op: "branch", items });
  return subpattern;
}

function parseRepeatCount(digits: string): number {
  if (digits.length > INT_MAX_STR_DIGITS) throw intTooLong(digits.length);
  const value = BigInt(digits);
  if (value >= BigInt(MAXREPEAT)) throw new ReOverflowError("the repetition number is too large");
  return Number(value);
}

function parse(source: Tokenizer, state: ParseState, verboseIn: boolean, nested: number, first = false): SubPattern {
  // parse a simple pattern
  // `nested` counts Python frames: a group is two (_parse_sub, _parse), a conditional's branch is one. Checked
  // here as well as in parseSub, because a conditional recurses into parse directly.
  if (nested > 2 * MAX_NESTING) throw new ReRecursionError("maximum recursion depth exceeded");
  let verbose = verboseIn;
  const subpattern = new SubPattern(state);
  const data = subpattern.data;

  for (;;) {
    const current = source.next;
    if (current === null) break; // end of pattern
    if (current === "|" || current === ")") break; // end of subpattern
    source.get();

    if (verbose) {
      // skip whitespace and comments
      if (oneOf(current, WHITESPACE)) continue;
      if (current === "#") {
        for (;;) {
          const skipped = source.get();
          if (skipped === null || skipped === "\n") break;
        }
        continue;
      }
    }

    if (current[0] === "\\") {
      data.push(parseEscape(source, current, state));
    } else if (!SPECIAL_CHARS.includes(current)) {
      data.push({ op: "literal", c: cpOf(current) });
    } else if (current === "[") {
      const here = source.tell() - 1;
      // character set
      let set: SetItem[] = [];
      const negate = source.match("^");
      // check remaining characters
      for (;;) {
        const item = source.get();
        if (item === null) throw source.error("unterminated character set", source.tell() - here);
        let code1: SetItem;
        if (item === "]" && set.length > 0) break;
        else if (item[0] === "\\") code1 = classEscape(source, item);
        else code1 = { k: "literal", c: cpOf(item) };
        if (source.match("-")) {
          // potential range
          const that = source.get();
          if (that === null) throw source.error("unterminated character set", source.tell() - here);
          if (that === "]") {
            set.push(code1);
            set.push({ k: "literal", c: 45 });
            break;
          }
          let code2: SetItem;
          if (that[0] === "\\") code2 = classEscape(source, that);
          else code2 = { k: "literal", c: cpOf(that) };
          if (code1.k !== "literal" || code2.k !== "literal") {
            throw source.error(`bad character range ${item}-${that}`, cpLen(item) + 1 + cpLen(that));
          }
          const lo = code1.c;
          const hi = code2.c;
          if (hi < lo) {
            throw source.error(`bad character range ${item}-${that}`, cpLen(item) + 1 + cpLen(that));
          }
          set.push({ k: "range", lo, hi });
        } else {
          set.push(code1);
        }
      }

      set = uniq(set);
      const only = set[0] as SetItem;
      if (set.length === 1 && only.k === "literal") {
        // optimization
        if (negate) data.push({ op: "not_literal", c: only.c });
        else data.push({ op: "literal", c: only.c });
      } else {
        if (negate) set.unshift({ k: "negate" });
        // charmap optimization can't be added here because global flags still are not known
        data.push({ op: "in", set });
      }
    } else if (REPEAT_CHARS.includes(current)) {
      // repeat previous item
      const here = source.tell();
      let min: number;
      let max: number;
      if (current === "?") {
        min = 0;
        max = 1;
      } else if (current === "*") {
        min = 0;
        max = MAXREPEAT;
      } else if (current === "+") {
        min = 1;
        max = MAXREPEAT;
      } else {
        if (source.next === "}") {
          data.push({ op: "literal", c: cpOf(current) });
          continue;
        }
        min = 0;
        max = MAXREPEAT;
        let lo = "";
        let hi = "";
        while (oneOf(source.next, DIGITS)) lo += source.get() as string;
        if (source.match(",")) {
          while (oneOf(source.next, DIGITS)) hi += source.get() as string;
        } else {
          hi = lo;
        }
        if (!source.match("}")) {
          data.push({ op: "literal", c: cpOf(current) });
          source.seek(here);
          continue;
        }
        if (lo) min = parseRepeatCount(lo);
        if (hi) {
          max = parseRepeatCount(hi);
          if (max < min) throw source.error("min repeat greater than max repeat", source.tell() - here);
        }
      }
      // figure out which item to repeat
      const last = data[data.length - 1];
      if (last === undefined || last.op === "at") {
        throw source.error("nothing to repeat", source.tell() - here + 1);
      }
      if (last.op === "max_repeat" || last.op === "min_repeat" || last.op === "possessive_repeat") {
        throw source.error("multiple repeat", source.tell() - here + 1);
      }
      let item: SubPattern;
      if (last.op === "subpattern" && last.group === null && !last.addFlags && !last.delFlags) item = last.p;
      else item = new SubPattern(state, [last]);
      if (source.match("?")) {
        // Non-Greedy Match
        data[data.length - 1] = { op: "min_repeat", min, max, p: item };
      } else if (source.match("+")) {
        // Possessive Match (Always Greedy)
        data[data.length - 1] = { op: "possessive_repeat", min, max, p: item };
      } else {
        // Greedy Match
        data[data.length - 1] = { op: "max_repeat", min, max, p: item };
      }
    } else if (current === ".") {
      data.push({ op: "any" });
    } else if (current === "(") {
      const start = source.tell() - 1;
      let capture = true;
      let atomic = false;
      let name: string | null = null;
      let addFlags = 0;
      let delFlags = 0;
      if (source.match("?")) {
        // options
        let char = source.get();
        if (char === null) throw source.error("unexpected end of pattern");
        if (char === "P") {
          // python extensions
          if (source.match("<")) {
            // named group: skip forward to end of name
            name = source.getuntil(">", "group name");
            source.checkgroupname(name, 1);
          } else if (source.match("=")) {
            // named backreference
            const refName = source.getuntil(")", "group name");
            source.checkgroupname(refName, 1);
            const gid = state.groupdict.get(refName);
            if (gid === undefined) {
              throw source.error(`unknown group name ${pyRepr(refName)}`, cpLen(refName) + 1);
            }
            if (!state.checkgroup(gid)) {
              throw source.error("cannot refer to an open group", cpLen(refName) + 1);
            }
            state.checklookbehindgroup(gid, source);
            data.push({ op: "groupref", group: gid });
            continue;
          } else {
            const bad = source.get();
            if (bad === null) throw source.error("unexpected end of pattern");
            throw source.error(`unknown extension ?P${bad}`, cpLen(bad) + 2);
          }
        } else if (char === ":") {
          // non-capturing group
          capture = false;
        } else if (char === "#") {
          // comment
          for (;;) {
            if (source.next === null) {
              throw source.error("missing ), unterminated comment", source.tell() - start);
            }
            if (source.get() === ")") break;
          }
          continue;
        } else if (char === "=" || char === "!" || char === "<") {
          // lookahead assertions
          let dir = 1;
          let lookbehindgroups: number | null = null;
          if (char === "<") {
            char = source.get();
            if (char === null) throw source.error("unexpected end of pattern");
            if (char !== "=" && char !== "!") {
              throw source.error(`unknown extension ?<${char}`, cpLen(char) + 2);
            }
            dir = -1; // lookbehind
            lookbehindgroups = state.lookbehindgroups;
            if (lookbehindgroups === null) state.lookbehindgroups = state.groups;
          }
          const p = parseSub(source, state, verbose, nested + 1);
          if (dir < 0) {
            if (lookbehindgroups === null) state.lookbehindgroups = null;
          }
          if (!source.match(")")) {
            throw source.error("missing ), unterminated subpattern", source.tell() - start);
          }
          if (char === "=") data.push({ op: "assert", dir, p });
          else data.push({ op: "assert_not", dir, p });
          continue;
        } else if (char === "(") {
          // conditional backreference group
          const condname = source.getuntil(")", "group name");
          let condgroup: number;
          if (isIdentifier(condname)) {
            source.checkgroupname(condname, 1);
            const found = state.groupdict.get(condname);
            if (found === undefined) {
              throw source.error(`unknown group name ${pyRepr(condname)}`, cpLen(condname) + 1);
            }
            condgroup = found;
          } else {
            let parsed: bigint | null;
            try {
              parsed = pyInt(condname);
            } catch (exc) {
              // int() past 4300 digits is a ValueError too, and lands in the same except clause
              if (!(exc instanceof ReValueError)) throw exc;
              parsed = null;
            }
            if (parsed === null || parsed < 0n) {
              throw source.error(`bad character in group name ${pyRepr(condname)}`, cpLen(condname) + 1);
            }
            if (parsed === 0n) throw source.error("bad group number", cpLen(condname) + 1);
            if (parsed >= BigInt(MAXGROUPS)) {
              throw source.error(`invalid group reference ${parsed}`, cpLen(condname) + 1);
            }
            condgroup = Number(parsed);
            if (!state.grouprefpos.has(condgroup)) {
              state.grouprefpos.set(condgroup, source.tell() - cpLen(condname) - 1);
            }
          }
          state.checklookbehindgroup(condgroup, source);
          const itemYes = parse(source, state, verbose, nested + 1);
          let itemNo: SubPattern | null = null;
          if (source.match("|")) {
            itemNo = parse(source, state, verbose, nested + 1);
            if (source.next === "|") {
              throw source.error("conditional backref with more than two branches");
            }
          }
          if (!source.match(")")) {
            throw source.error("missing ), unterminated subpattern", source.tell() - start);
          }
          data.push({ op: "groupref_exists", group: condgroup, yes: itemYes, no: itemNo });
          continue;
        } else if (char === ">") {
          // non-capturing, atomic group
          capture = false;
          atomic = true;
        } else if (FLAGS.has(char) || char === "-") {
          // flags
          const flags = parseFlags(source, state, char);
          if (flags === null) {
            // global flags
            if (!first || data.length > 0) {
              throw source.error("global flags not at the start of the expression", source.tell() - start);
            }
            verbose = (state.flags & VERBOSE) !== 0;
            continue;
          }
          addFlags = flags[0];
          delFlags = flags[1];
          capture = false;
        } else {
          throw source.error(`unknown extension ?${char}`, cpLen(char) + 1);
        }
      }

      // parse group contents
      let group: number | null = null;
      if (capture) {
        const opened = state.opengroup(name);
        if (typeof opened === "string") throw source.error(opened, cpLen(name ?? "") + 1);
        group = opened;
      }
      const subVerbose = (verbose || (addFlags & VERBOSE) !== 0) && !(delFlags & VERBOSE);
      const p = parseSub(source, state, subVerbose, nested + 1);
      if (!source.match(")")) {
        throw source.error("missing ), unterminated subpattern", source.tell() - start);
      }
      if (group !== null) state.closegroup(group, p);
      if (atomic) data.push({ op: "atomic_group", p });
      else data.push({ op: "subpattern", group, addFlags, delFlags, p });
    } else if (current === "^") {
      data.push({ op: "at", at: AT_BEGINNING });
    } else if (current === "$") {
      data.push({ op: "at", at: AT_END });
    } else {
      throw new Error(`unsupported special character ${pyRepr(current)}`);
    }
  }

  // unpack non-capturing groups
  for (let i = data.length - 1; i >= 0; i--) {
    const node = data[i] as Node;
    if (node.op === "subpattern" && node.group === null && !node.addFlags && !node.delFlags) {
      data.splice(i, 1, ...node.p.data);
    }
  }
  return subpattern;
}

function parseFlags(source: Tokenizer, state: ParseState, first: string): [number, number] | null {
  let char: string | null = first;
  let addFlags = 0;
  let delFlags = 0;
  if (char !== "-") {
    for (;;) {
      const flag = FLAGS.get(char) as number;
      if (char === "L") throw source.error("bad inline flags: cannot use 'L' flag with a str pattern");
      addFlags |= flag;
      if (flag & TYPE_FLAGS && (addFlags & TYPE_FLAGS) !== flag) {
        throw source.error("bad inline flags: flags 'a', 'u' and 'L' are incompatible");
      }
      char = source.get();
      if (char === null) throw source.error("missing -, : or )");
      if (char === ")" || char === "-" || char === ":") break;
      if (!FLAGS.has(char)) {
        throw source.error(isAlpha(char) ? "unknown flag" : "missing -, : or )", cpLen(char));
      }
    }
  }
  if (char === ")") {
    state.flags |= addFlags;
    return null;
  }
  if (addFlags & GLOBAL_FLAGS) throw source.error("bad inline flags: cannot turn on global flag", 1);
  if (char === "-") {
    char = source.get();
    if (char === null) throw source.error("missing flag");
    if (!FLAGS.has(char)) {
      throw source.error(isAlpha(char) ? "unknown flag" : "missing flag", cpLen(char));
    }
    for (;;) {
      const flag = FLAGS.get(char) as number;
      if (flag & TYPE_FLAGS) {
        throw source.error("bad inline flags: cannot turn off flags 'a', 'u' and 'L'");
      }
      delFlags |= flag;
      char = source.get();
      if (char === null) throw source.error("missing :");
      if (char === ":") break;
      if (!FLAGS.has(char)) {
        throw source.error(isAlpha(char) ? "unknown flag" : "missing :", cpLen(char));
      }
    }
  }
  if (delFlags & GLOBAL_FLAGS) throw source.error("bad inline flags: cannot turn off global flag", 1);
  if (addFlags & delFlags) throw source.error("bad inline flags: flag turned on and off", 1);
  return [addFlags, delFlags];
}

function fixFlags(flags: number): number {
  if (flags & LOCALE) throw new ReValueError("cannot use LOCALE flag with a str pattern");
  if (!(flags & ASCII)) return flags | UNICODE;
  if (flags & UNICODE) throw new ReValueError("ASCII and UNICODE flags are incompatible");
  return flags;
}

function parsePattern(text: string, flags: number): SubPattern {
  const source = new Tokenizer(text);
  const state = new ParseState();
  state.flags = flags;
  const p = parseSub(source, state, (flags & VERBOSE) !== 0, 0);
  state.flags = fixFlags(state.flags);
  if (source.next !== null) throw source.error("unbalanced parenthesis");
  for (const [g, pos] of state.grouprefpos) {
    if (g >= state.groups) throw new PyReError(`invalid group reference ${g}`, text, pos);
  }
  return p;
}

// ---------------------------------------------------------------------------------------------------------------
// Compiler: Lib/re/_compiler.py. The opcode stream has sre's layout, except that a character set is one index
// into Program.sets (<IN> <skip=2> <set>) and the INFO block is fields of Program.

const OP_FAILURE = 0; // must be 0: a branch list ends on a zero skip
const OP_SUCCESS = 1;
const OP_ANY = 2;
const OP_ANY_ALL = 3;
const OP_ASSERT = 4;
const OP_ASSERT_NOT = 5;
const OP_AT = 6;
const OP_BRANCH = 7;
const OP_GROUPREF = 8;
const OP_GROUPREF_EXISTS = 9;
const OP_IN = 10;
const OP_JUMP = 11;
const OP_LITERAL = 12;
const OP_MARK = 13;
const OP_MAX_UNTIL = 14;
const OP_MIN_UNTIL = 15;
const OP_NOT_LITERAL = 16;
const OP_REPEAT = 17;
const OP_REPEAT_ONE = 18;
const OP_MIN_REPEAT_ONE = 19;
const OP_GROUPREF_IGNORE = 20;
const OP_IN_IGNORE = 21;
const OP_LITERAL_IGNORE = 22;
const OP_NOT_LITERAL_IGNORE = 23;
const OP_GROUPREF_UNI_IGNORE = 24;
const OP_IN_UNI_IGNORE = 25;
const OP_LITERAL_UNI_IGNORE = 26;
const OP_NOT_LITERAL_UNI_IGNORE = 27;
const OP_ATOMIC_GROUP = 28;
const OP_POSSESSIVE_REPEAT = 29;
const OP_POSSESSIVE_REPEAT_ONE = 30;

const TAIL_LITERAL = 0;
const TAIL_RANGE = 1;
const TAIL_RANGE_UNI_IGNORE = 2;
const TAIL_CATEGORY = 3;

/** A compiled character set: what sre's CHARSET / BIGCHARSET bitmap and the items after it decide together. */
interface Charset {
  readonly negate: boolean;
  /** One bit per BMP code point, or null when no BMP code point is in the set by literal or range. */
  readonly bits: Uint8Array | null;
  /** Triples (kind, a, b): literals and ranges past the BMP, RANGE_UNI_IGNORE, categories. */
  readonly tail: readonly number[];
}

function category(cat: number, ch: number): boolean {
  switch (cat) {
    case CATEGORY_DIGIT:
      return ch >= 48 && ch <= 57;
    case CATEGORY_NOT_DIGIT:
      return !(ch >= 48 && ch <= 57);
    case CATEGORY_SPACE:
      return isAsciiSpace(ch);
    case CATEGORY_NOT_SPACE:
      return !isAsciiSpace(ch);
    case CATEGORY_WORD:
      return isAsciiWord(ch);
    case CATEGORY_NOT_WORD:
      return !isAsciiWord(ch);
    case CATEGORY_DIGIT + CATEGORY_UNI_OFFSET:
      return ch < 128 ? ch >= 48 && ch <= 57 : DIGIT.has(ch);
    case CATEGORY_NOT_DIGIT + CATEGORY_UNI_OFFSET:
      return !(ch < 128 ? ch >= 48 && ch <= 57 : DIGIT.has(ch));
    case CATEGORY_SPACE + CATEGORY_UNI_OFFSET:
      return SPACE.has(ch);
    case CATEGORY_NOT_SPACE + CATEGORY_UNI_OFFSET:
      return !SPACE.has(ch);
    case CATEGORY_WORD + CATEGORY_UNI_OFFSET:
      return isUniWord(ch);
    case CATEGORY_NOT_WORD + CATEGORY_UNI_OFFSET:
      return !isUniWord(ch);
    default:
      return false;
  }
}

/** SRE(charset). `ch` is already lowercased by the caller for the IGNORE opcodes. */
function inCharset(set: Charset, ch: number): boolean {
  const bits = set.bits;
  if (bits !== null && ch < 0x10000 && ((bits[ch >> 3] as number) & (1 << (ch & 7))) !== 0) return !set.negate;
  const tail = set.tail;
  for (let i = 0; i < tail.length; i += 3) {
    const a = tail[i + 1] as number;
    switch (tail[i] as number) {
      case TAIL_LITERAL:
        if (ch === a) return !set.negate;
        break;
      case TAIL_RANGE:
        if (a <= ch && ch <= (tail[i + 2] as number)) return !set.negate;
        break;
      case TAIL_RANGE_UNI_IGNORE: {
        const b = tail[i + 2] as number;
        if (a <= ch && ch <= b) return !set.negate;
        const uch = upperUnicode(ch);
        if (a <= uch && uch <= b) return !set.negate;
        break;
      }
      default:
        if (category(a, ch)) return !set.negate;
    }
  }
  return set.negate;
}

const FIXUP_NONE = 0;
const FIXUP_ASCII = 1;
const FIXUP_UNICODE = 2;

/** _optimize_charset followed by _compile_charset: the set, and whether it holds a cased character. */
function buildCharset(items: readonly SetItem[], flags: number, fixup: number): [Charset, boolean] {
  let bits: Uint8Array | null = null;
  const tail: number[] = [];
  let negate = false;
  let hascased = false;
  const set = (c: number): void => {
    if (bits === null) bits = new Uint8Array(8192);
    bits[c >> 3] = (bits[c >> 3] as number) | (1 << (c & 7));
  };
  const iscased = fixup === FIXUP_UNICODE ? iscasedUnicode : iscasedAscii;
  const tolower = fixup === FIXUP_UNICODE ? lowerUnicode : lowerAscii;
  for (const item of items) {
    switch (item.k) {
      case "negate":
        negate = true;
        break;
      case "category":
        tail.push(TAIL_CATEGORY, flags & UNICODE ? item.cat + CATEGORY_UNI_OFFSET : item.cat, 0);
        break;
      case "literal":
        if (fixup !== FIXUP_NONE) {
          const lo = tolower(item.c);
          if (lo >= 0x10000) {
            // a non-BMP literal is kept as written, and the set becomes case-insensitive
            hascased = true;
            tail.push(TAIL_LITERAL, item.c, 0);
          } else {
            set(lo);
            if (fixup === FIXUP_UNICODE) {
              const fixes = fixesOf(lo);
              if (fixes !== undefined) for (const k of fixes) set(k);
            }
            if (!hascased && iscased(item.c)) hascased = true;
          }
        } else if (item.c < 0x10000) set(item.c);
        else tail.push(TAIL_LITERAL, item.c, 0);
        break;
      case "range":
        if (fixup !== FIXUP_NONE) {
          let overflow = false;
          for (let i = item.lo; i <= item.hi; i++) {
            const lo = tolower(i);
            if (lo >= 0x10000) {
              overflow = true;
              break;
            }
            set(lo);
            if (fixup === FIXUP_UNICODE) {
              const fixes = fixesOf(lo);
              if (fixes !== undefined) for (const k of fixes) set(k);
            }
          }
          if (overflow) {
            // all BMP characters in the range are already done; the range itself goes to the tail
            hascased = true;
            tail.push(TAIL_RANGE_UNI_IGNORE, item.lo, item.hi);
          } else if (!hascased) {
            for (let i = item.lo; i <= item.hi; i++) {
              if (iscased(i)) {
                hascased = true;
                break;
              }
            }
          }
        } else {
          const stop = Math.min(item.hi, 0xffff);
          for (let i = item.lo; i <= stop; i++) set(i);
          if (item.hi >= 0x10000) tail.push(TAIL_RANGE, item.lo, item.hi);
        }
        break;
    }
  }
  return [{ negate, bits, tail }, hascased];
}

interface Program {
  readonly code: Uint32Array;
  readonly sets: readonly Charset[];
  // the INFO block
  readonly infoMin: number;
  readonly prefix: readonly number[] | null;
  readonly prefixSkip: number;
  readonly overlap: readonly number[];
  readonly infoLiteral: boolean;
  readonly infoCharset: Charset | null;
}

function combineFlags(flags: number, addFlags: number, delFlags: number): number {
  let out = flags;
  if (addFlags & TYPE_FLAGS) out &= ~TYPE_FLAGS;
  return (out | addFlags) & ~delFlags;
}

function isSimple(p: SubPattern): boolean {
  // check if this subpattern is a "simple" operator
  if (p.data.length !== 1) return false;
  const node = p.data[0] as Node;
  if (node.op === "subpattern") return node.group === null && isSimple(node.p);
  return node.op === "literal" || node.op === "not_literal" || node.op === "any" || node.op === "in";
}

function fixupOf(flags: number): number {
  if (!(flags & IGNORECASE)) return FIXUP_NONE;
  return flags & UNICODE ? FIXUP_UNICODE : FIXUP_ASCII;
}

function compileNodes(code: number[], sets: Charset[], pattern: readonly Node[], flags: number): void {
  const fixup = fixupOf(flags);
  for (const node of pattern) {
    switch (node.op) {
      case "literal":
      case "not_literal": {
        const base = node.op === "literal" ? OP_LITERAL : OP_NOT_LITERAL;
        if (fixup === FIXUP_NONE) {
          code.push(base, node.c);
        } else if (fixup === FIXUP_ASCII) {
          if (!iscasedAscii(node.c)) code.push(base, node.c);
          else code.push(base === OP_LITERAL ? OP_LITERAL_IGNORE : OP_NOT_LITERAL_IGNORE, lowerAscii(node.c));
        } else if (!iscasedUnicode(node.c)) {
          code.push(base, node.c);
        } else {
          const lo = lowerUnicode(node.c);
          const fixes = fixesOf(lo);
          if (fixes === undefined) {
            code.push(base === OP_LITERAL ? OP_LITERAL_UNI_IGNORE : OP_NOT_LITERAL_UNI_IGNORE, lo);
          } else {
            const tail: number[] = [TAIL_LITERAL, lo, 0];
            for (const k of fixes) tail.push(TAIL_LITERAL, k, 0);
            sets.push({ negate: base === OP_NOT_LITERAL, bits: null, tail });
            code.push(OP_IN_UNI_IGNORE, 2, sets.length - 1);
          }
        }
        break;
      }
      case "in": {
        const [charset, hascased] = buildCharset(node.set, flags, fixup);
        sets.push(charset);
        if (!hascased) code.push(OP_IN, 2, sets.length - 1);
        else if (fixup === FIXUP_ASCII) code.push(OP_IN_IGNORE, 2, sets.length - 1);
        else code.push(OP_IN_UNI_IGNORE, 2, sets.length - 1);
        break;
      }
      case "any":
        code.push(flags & DOTALL ? OP_ANY_ALL : OP_ANY);
        break;
      case "max_repeat":
      case "min_repeat":
      case "possessive_repeat": {
        if (flags & TEMPLATE) {
          throw new PyReError(`internal: unsupported template operator ${node.op.toUpperCase()}`);
        }
        // _REPEATING_CODES: (the repeat, its UNTIL, the single-character form)
        const [repeat, until, one] =
          node.op === "max_repeat"
            ? [OP_REPEAT, OP_MAX_UNTIL, OP_REPEAT_ONE]
            : node.op === "min_repeat"
              ? [OP_REPEAT, OP_MIN_UNTIL, OP_MIN_REPEAT_ONE]
              : [OP_POSSESSIVE_REPEAT, OP_SUCCESS, OP_POSSESSIVE_REPEAT_ONE];
        if (isSimple(node.p)) {
          code.push(one);
          const skip = code.length;
          code.push(0, node.min, node.max);
          compileNodes(code, sets, node.p.data, flags);
          code.push(OP_SUCCESS);
          code[skip] = code.length - skip;
        } else {
          code.push(repeat);
          const skip = code.length;
          code.push(0, node.min, node.max);
          compileNodes(code, sets, node.p.data, flags);
          code[skip] = code.length - skip;
          code.push(until);
        }
        break;
      }
      case "atomic_group": {
        // <ATOMIC_GROUP> <skip> pattern <SUCCESS> tail: the SUCCESS tells the repeats inside to stop eating and
        // pop their stack if they reach it
        code.push(OP_ATOMIC_GROUP);
        const skip = code.length;
        code.push(0);
        compileNodes(code, sets, node.p.data, flags);
        code.push(OP_SUCCESS);
        code[skip] = code.length - skip;
        break;
      }
      case "subpattern": {
        if (node.group) code.push(OP_MARK, (node.group - 1) * 2);
        compileNodes(code, sets, node.p.data, combineFlags(flags, node.addFlags, node.delFlags));
        if (node.group) code.push(OP_MARK, (node.group - 1) * 2 + 1);
        break;
      }
      case "assert":
      case "assert_not": {
        code.push(node.op === "assert" ? OP_ASSERT : OP_ASSERT_NOT);
        const skip = code.length;
        code.push(0);
        if (node.dir >= 0) {
          code.push(0); // look ahead
        } else {
          const [lo, hi] = node.p.getwidth();
          if (lo > MAXCODE) throw new PyReError("looks too much behind");
          if (lo !== hi) throw new PyReError("look-behind requires fixed-width pattern");
          code.push(lo); // look behind
        }
        compileNodes(code, sets, node.p.data, flags);
        code.push(OP_SUCCESS);
        code[skip] = code.length - skip;
        break;
      }
      case "at": {
        let at = node.at;
        if (flags & MULTILINE) {
          if (at === AT_BEGINNING) at = AT_BEGINNING_LINE;
          else if (at === AT_END) at = AT_END_LINE;
        }
        if (flags & UNICODE) {
          if (at === AT_BOUNDARY) at = AT_UNI_BOUNDARY;
          else if (at === AT_NON_BOUNDARY) at = AT_UNI_NON_BOUNDARY;
        }
        code.push(OP_AT, at);
        break;
      }
      case "branch": {
        code.push(OP_BRANCH);
        const tails: number[] = [];
        for (const item of node.items) {
          const skip = code.length;
          code.push(0);
          compileNodes(code, sets, item.data, flags);
          code.push(OP_JUMP);
          tails.push(code.length);
          code.push(0);
          code[skip] = code.length - skip;
        }
        code.push(OP_FAILURE); // end of branch
        for (const tail of tails) code[tail] = code.length - tail;
        break;
      }
      case "groupref":
        if (fixup === FIXUP_NONE) code.push(OP_GROUPREF, node.group - 1);
        else if (fixup === FIXUP_ASCII) code.push(OP_GROUPREF_IGNORE, node.group - 1);
        else code.push(OP_GROUPREF_UNI_IGNORE, node.group - 1);
        break;
      case "groupref_exists": {
        code.push(OP_GROUPREF_EXISTS, node.group - 1);
        const skipyes = code.length;
        code.push(0);
        compileNodes(code, sets, node.yes.data, flags);
        if (node.no !== null && node.no.data.length > 0) {
          code.push(OP_JUMP);
          const skipno = code.length;
          code.push(0);
          code[skipyes] = code.length - skipyes + 1;
          compileNodes(code, sets, node.no.data, flags);
          code[skipno] = code.length - skipno;
        } else {
          code[skipyes] = code.length - skipyes + 1;
        }
        break;
      }
    }
  }
}

function generateOverlapTable(prefix: readonly number[]): number[] {
  const table = new Array<number>(prefix.length).fill(0);
  for (let i = 1; i < prefix.length; i++) {
    let idx = table[i - 1] as number;
    let found = true;
    while (prefix[i] !== prefix[idx]) {
      if (idx === 0) {
        table[i] = 0;
        found = false;
        break;
      }
      idx = table[idx - 1] as number;
    }
    if (found) table[i] = idx + 1;
  }
  return table;
}

function iscasedFor(flags: number): ((ch: number) => boolean) | null {
  if (!(flags & IGNORECASE)) return null;
  return flags & UNICODE ? iscasedUnicode : iscasedAscii;
}

/** _get_literal_prefix: [prefix, prefix_skip, got_all]. */
function getLiteralPrefix(pattern: SubPattern, flags: number): [number[], number | null, boolean] {
  const prefix: number[] = [];
  let prefixSkip: number | null = null;
  const iscased = iscasedFor(flags);
  for (const node of pattern.data) {
    if (node.op === "literal") {
      if (iscased !== null && iscased(node.c)) return [prefix, prefixSkip, false];
      prefix.push(node.c);
    } else if (node.op === "subpattern") {
      const flags1 = combineFlags(flags, node.addFlags, node.delFlags);
      const [prefix1, prefixSkip1, gotAll] = getLiteralPrefix(node.p, flags1);
      if (prefixSkip === null) {
        if (node.group !== null) prefixSkip = prefix.length;
        else if (prefixSkip1 !== null) prefixSkip = prefix.length + prefixSkip1;
      }
      prefix.push(...prefix1);
      if (!gotAll) return [prefix, prefixSkip, false];
    } else {
      return [prefix, prefixSkip, false];
    }
  }
  return [prefix, prefixSkip, true];
}

/** _get_charset_prefix. */
function getCharsetPrefix(patternIn: SubPattern, flagsIn: number): SetItem[] | null {
  let pattern = patternIn;
  let flags = flagsIn;
  let node: Node;
  for (;;) {
    const head = pattern.data[0];
    if (head === undefined) return null;
    node = head;
    if (node.op !== "subpattern") break;
    flags = combineFlags(flags, node.addFlags, node.delFlags);
    pattern = node.p;
  }
  const iscased = iscasedFor(flags);
  if (node.op === "literal") {
    if (iscased !== null && iscased(node.c)) return null;
    return [{ k: "literal", c: node.c }];
  }
  if (node.op === "branch") {
    const charset: SetItem[] = [];
    for (const p of node.items) {
      const head = p.data[0];
      if (head === undefined) return null;
      if (head.op === "literal" && !(iscased !== null && iscased(head.c))) charset.push({ k: "literal", c: head.c });
      else return null;
    }
    return charset;
  }
  if (node.op === "in") {
    if (iscased !== null) {
      for (const item of node.set) {
        if (item.k === "literal") {
          if (iscased(item.c)) return null;
        } else if (item.k === "range") {
          if (item.hi > 0xffff) return null;
          for (let i = item.lo; i <= item.hi; i++) if (iscased(i)) return null;
        }
      }
    }
    return node.set;
  }
  return null;
}

function compileProgram(p: SubPattern, flags: number): Program {
  const code: number[] = [];
  const sets: Charset[] = [];
  // _compile_info
  const lo = p.getwidth()[0];
  let prefix: number[] = [];
  let prefixSkip: number | null = 0;
  let gotAll = false;
  let charset: SetItem[] | null = null;
  if (lo !== 0) {
    [prefix, prefixSkip, gotAll] = getLiteralPrefix(p, flags);
    if (prefix.length === 0) charset = getCharsetPrefix(p, flags);
  }
  const infoLiteral = prefix.length > 0 && prefixSkip === null && gotAll;
  let infoCharset: Charset | null = null;
  if (prefix.length === 0 && charset !== null && charset.length > 0) {
    // compiled with the pattern's flags, not the flags in force where the set is written, as in _compile_info
    infoCharset = buildCharset(charset, flags, FIXUP_NONE)[0];
  }
  compileNodes(code, sets, p.data, flags);
  code.push(OP_SUCCESS);
  return {
    code: Uint32Array.from(code),
    sets,
    infoMin: Math.min(lo, MAXCODE),
    prefix: prefix.length > 0 ? prefix : null,
    prefixSkip: prefixSkip ?? prefix.length,
    overlap: generateOverlapTable(prefix),
    infoLiteral,
    infoCharset,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Subjects: a str as code points

class Subject {
  readonly text: string;
  readonly cps: Int32Array;
  readonly length: number;
  private readonly bmpOnly: boolean;
  private offsets: Int32Array | null = null;

  constructor(text: string) {
    this.text = text;
    const n = text.length;
    const out = new Int32Array(n);
    let j = 0;
    for (let i = 0; i < n; i++) {
      const c = text.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < n) {
        const d = text.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          out[j++] = ((c - 0xd800) << 10) + (d - 0xdc00) + 0x10000;
          i += 1;
          continue;
        }
      }
      out[j++] = c;
    }
    this.bmpOnly = j === n;
    this.cps = this.bmpOnly ? out : out.subarray(0, j);
    this.length = j;
  }

  /** text[i:j] for 0 <= i <= j <= length, in code points. */
  slice(i: number, j: number): string {
    if (this.bmpOnly) return this.text.slice(i, j);
    let offsets = this.offsets;
    if (offsets === null) {
      offsets = new Int32Array(this.length + 1);
      let at = 0;
      for (let k = 0; k < this.length; k++) {
        offsets[k] = at;
        at += (this.cps[k] as number) >= 0x10000 ? 2 : 1;
      }
      offsets[this.length] = at;
      this.offsets = offsets;
    }
    return this.text.slice(offsets[i], offsets[j]);
  }
}

// The last subject is kept, because callers run several patterns over one text (found_in, a scorer's entries).
// Only a small one: a kept megabyte would pin the text and four bytes per character for the life of the process.
const SUBJECT_CACHE_MAX = 1 << 16;
let lastSubject: Subject | null = null;

function subjectOf(text: string): Subject {
  if (lastSubject !== null && lastSubject.text === text) return lastSubject;
  const subject = new Subject(text);
  lastSubject = text.length <= SUBJECT_CACHE_MAX ? subject : null;
  return subject;
}

// ---------------------------------------------------------------------------------------------------------------
// The clock

let ambientDeadline: number | null = null;
let ambientSeconds = REGEX_TIMEOUT_S;

function checkSeconds(seconds: number, what: string): void {
  // NaN would compare false against every clock reading and silently disable the bound
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError(`${what} must be a finite number of seconds, 0 or more; got ${String(seconds)}`);
  }
}

/** `_common.run_bounded`: run `fn` with one wall-clock deadline for everything inside it, as SIGALRM gives
 *  Python. The clock starts here and does not stop: time spent in `fn`'s own code, in a `sub` callable or between
 *  two `finditer` matches counts, and the next regex call or match after the deadline throws RegexTimeout. A call's
 *  own `timeout` still applies when it is sooner; a nested runBounded cannot extend the outer one.
 *
 *  Synchronous only. The deadline is set for the duration of the call to `fn` and cleared when it returns, so an
 *  async `fn` escapes it at its first `await`: everything after that runs unbounded. A `finditer` iterator created
 *  inside keeps the deadline it was created under, wherever it is consumed.
 *
 *  This is the only bound there is by default: a regex call outside runBounded runs to the end, as an evalup
 *  pattern does in Python. Wrap each user-pattern site (score_answer, score_authz, run_cases, sim_replay,
 *  validate_cases), as `_common.run_bounded` wraps them today. */
export function runBounded<R>(fn: () => R, seconds: number = REGEX_TIMEOUT_S): R {
  checkSeconds(seconds, "runBounded's bound");
  const previous = ambientDeadline;
  const previousSeconds = ambientSeconds;
  const mine = performance.now() + seconds * 1000;
  if (previous === null || mine < previous) {
    ambientDeadline = mine;
    ambientSeconds = seconds;
  }
  try {
    return fn();
  } finally {
    ambientDeadline = previous;
    ambientSeconds = previousSeconds;
  }
}

/** Per-call options. `timeout` is a bound in seconds on the time this call spends matching; `null`, the default,
 *  is no bound of its own (an enclosing runBounded still applies). Unlike runBounded it counts the engine's time
 *  only: for `finditer` the time between two matches, and for `sub` the time in the callable, is not counted. A
 *  value that is not a finite number of 0 or more is a RangeError. */
export interface CallOptions {
  readonly timeout?: number | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Matcher: Modules/_sre/sre_lib.h

interface Repeat {
  count: number;
  readonly pattern: number;
  readonly prev: Repeat | null;
  lastPtr: number;
}

class State {
  readonly program: Program;
  readonly subject: Subject;
  readonly text: Int32Array;
  readonly end: number;
  start = 0;
  ptr = 0;
  readonly marks: Int32Array;
  lastmark = -1;
  lastindex = -1;
  repeat: Repeat | null = null;
  matchAll = false;
  mustAdvance = false;
  steps = 0;
  nextCheck = CLOCK_CHECK_STEPS;
  /** The sooner of the call's own deadline and runBounded's; Infinity when there is neither. */
  deadline = Infinity;
  seconds = Infinity;
  private own = Infinity; // moves forward by the time spent outside the engine
  private readonly ownSeconds: number;
  private readonly shared: number; // runBounded's: wall clock, never moves
  private readonly sharedSeconds: number;
  private leftAt = 0;

  constructor(program: Program, groups: number, subject: Subject, options: CallOptions | undefined) {
    this.program = program;
    this.subject = subject;
    this.text = subject.cps;
    this.end = subject.length;
    this.marks = new Int32Array(groups * 2);
    const timeout = options?.timeout ?? null;
    if (timeout !== null) {
      checkSeconds(timeout, "timeout");
      this.own = performance.now() + timeout * 1000;
    }
    this.ownSeconds = timeout ?? Infinity;
    this.shared = ambientDeadline ?? Infinity;
    this.sharedSeconds = ambientSeconds;
    this.pick();
    // SIGALRM would have fired between two short calls; a call that starts past the shared deadline says so
    if (this.shared !== Infinity && performance.now() > this.shared) throw new RegexTimeout(this.sharedSeconds);
  }

  private pick(): void {
    if (this.shared < this.own) {
      this.deadline = this.shared;
      this.seconds = this.sharedSeconds;
    } else {
      this.deadline = this.own;
      this.seconds = this.ownSeconds;
    }
  }

  /** Control is about to leave the engine for the caller's code (a finditer consumer, a sub callable). */
  leave(): void {
    if (this.own !== Infinity) this.leftAt = performance.now();
  }

  /** Back from the caller's code: the call's own bound did not run meanwhile; runBounded's did, and is checked. */
  enter(): void {
    if (this.own !== Infinity) {
      this.own += performance.now() - this.leftAt;
      this.pick();
    }
    if (this.shared !== Infinity && performance.now() > this.shared) throw new RegexTimeout(this.sharedSeconds);
  }

  /** state_reset */
  reset(): void {
    this.lastmark = -1;
    this.lastindex = -1;
    this.repeat = null;
  }

  checkClock(): void {
    if (performance.now() > this.deadline) throw new RegexTimeout(this.seconds);
    this.nextCheck = this.steps + CLOCK_CHECK_STEPS;
  }
}

/** SRE(at) */
function at(st: State, ptr: number, code: number): boolean {
  const text = st.text;
  const end = st.end;
  switch (code) {
    case AT_BEGINNING:
    case AT_BEGINNING_STRING:
      return ptr === 0;
    case AT_BEGINNING_LINE:
      return ptr === 0 || text[ptr - 1] === 10;
    case AT_END:
      return (end - ptr === 1 && text[ptr] === 10) || ptr === end;
    case AT_END_LINE:
      return ptr === end || text[ptr] === 10;
    case AT_END_STRING:
      return ptr === end;
    case AT_BOUNDARY:
    case AT_NON_BOUNDARY: {
      if (end === 0) return false;
      const that = ptr > 0 ? isAsciiWord(text[ptr - 1] as number) : false;
      const here = ptr < end ? isAsciiWord(text[ptr] as number) : false;
      return code === AT_BOUNDARY ? here !== that : here === that;
    }
    case AT_UNI_BOUNDARY:
    case AT_UNI_NON_BOUNDARY: {
      if (end === 0) return false;
      const that = ptr > 0 ? isUniWord(text[ptr - 1] as number) : false;
      const here = ptr < end ? isUniWord(text[ptr] as number) : false;
      return code === AT_UNI_BOUNDARY ? here !== that : here === that;
    }
    default:
      return false;
  }
}

/** SRE(count): how many times the one-character item at `pattern` matches from st.ptr, at most `maxcount`. */
function count(st: State, pattern: number, maxcount: number): number {
  const code = st.program.code;
  const text = st.text;
  const start = st.ptr;
  let ptr = start;
  let end = st.end;
  if (maxcount < end - ptr && maxcount !== MAXREPEAT) end = ptr + maxcount;
  const arg = code[pattern + 1] as number;
  switch (code[pattern] as number) {
    case OP_IN: {
      const set = st.program.sets[code[pattern + 2] as number] as Charset;
      while (ptr < end && inCharset(set, text[ptr] as number)) ptr++;
      break;
    }
    case OP_ANY:
      while (ptr < end && text[ptr] !== 10) ptr++;
      break;
    case OP_ANY_ALL:
      ptr = end;
      break;
    case OP_LITERAL:
      while (ptr < end && text[ptr] === arg) ptr++;
      break;
    case OP_LITERAL_IGNORE:
      while (ptr < end && lowerAscii(text[ptr] as number) === arg) ptr++;
      break;
    case OP_LITERAL_UNI_IGNORE:
      while (ptr < end && lowerUnicode(text[ptr] as number) === arg) ptr++;
      break;
    case OP_NOT_LITERAL:
      while (ptr < end && text[ptr] !== arg) ptr++;
      break;
    case OP_NOT_LITERAL_IGNORE:
      while (ptr < end && lowerAscii(text[ptr] as number) !== arg) ptr++;
      break;
    case OP_NOT_LITERAL_UNI_IGNORE:
      while (ptr < end && lowerUnicode(text[ptr] as number) !== arg) ptr++;
      break;
    case OP_IN_IGNORE: {
      const set = st.program.sets[code[pattern + 2] as number] as Charset;
      while (ptr < end && inCharset(set, lowerAscii(text[ptr] as number))) ptr++;
      break;
    }
    case OP_IN_UNI_IGNORE: {
      const set = st.program.sets[code[pattern + 2] as number] as Charset;
      while (ptr < end && inCharset(set, lowerUnicode(text[ptr] as number))) ptr++;
      break;
    }
    default:
      throw new Error(`_pyre internal error: opcode ${code[pattern]} in a single-character repeat`);
  }
  const n = ptr - start;
  st.steps += n;
  if (st.steps >= st.nextCheck) st.checkClock();
  return n;
}

// The context stack (sre's SRE(match_context) records) and the data stack (saved marks and last_ptr values).
// Module-level and reused: sreMatch never calls out, so it is never re-entered.
let ctxCap = 256;
let cPattern: Int32Array = new Int32Array(ctxCap);
let cPtr: Int32Array = new Int32Array(ctxCap);
let cCount = new Float64Array(ctxCap);
let cLastmark: Int32Array = new Int32Array(ctxCap);
let cLastindex: Int32Array = new Int32Array(ctxCap);
let cChr: Int32Array = new Int32Array(ctxCap);
let cJump: Uint8Array = new Uint8Array(ctxCap);
let cTop: Uint8Array = new Uint8Array(ctxCap);
let cRep: (Repeat | null)[] = [];
let dataCap = 1024;
let dstack = new Int32Array(dataCap);

const STACK_KEEP = 1 << 16;

function growCtx(): void {
  const cap = ctxCap * 2;
  const grow32 = (old: Int32Array): Int32Array => {
    const next = new Int32Array(cap);
    next.set(old);
    return next;
  };
  const grow8 = (old: Uint8Array): Uint8Array => {
    const next = new Uint8Array(cap);
    next.set(old);
    return next;
  };
  cPattern = grow32(cPattern);
  cPtr = grow32(cPtr);
  const counts = new Float64Array(cap);
  counts.set(cCount);
  cCount = counts;
  cLastmark = grow32(cLastmark);
  cLastindex = grow32(cLastindex);
  cChr = grow32(cChr);
  cJump = grow8(cJump);
  cTop = grow8(cTop);
  ctxCap = cap;
}

function growData(need: number): void {
  let cap = dataCap * 2;
  while (cap < need) cap *= 2;
  const next = new Int32Array(cap);
  next.set(dstack);
  dstack = next;
  dataCap = cap;
}

/** Give back the memory of a deep match, so one pathological call does not pin it for the process. */
function trimStacks(): void {
  if (ctxCap > STACK_KEEP) {
    ctxCap = 256;
    cPattern = new Int32Array(ctxCap);
    cPtr = new Int32Array(ctxCap);
    cCount = new Float64Array(ctxCap);
    cLastmark = new Int32Array(ctxCap);
    cLastindex = new Int32Array(ctxCap);
    cChr = new Int32Array(ctxCap);
    cJump = new Uint8Array(ctxCap);
    cTop = new Uint8Array(ctxCap);
  }
  cRep = [];
  if (dataCap > STACK_KEEP) {
    dataCap = 1024;
    dstack = new Int32Array(dataCap);
  }
}

function markPush(marks: Int32Array, lastmark: number, dtop: number): number {
  if (lastmark < 0) return dtop;
  const n = lastmark + 1;
  if (dtop + n > dataCap) growData(dtop + n);
  for (let i = 0; i < n; i++) dstack[dtop + i] = marks[i] as number;
  return dtop + n;
}

function markRestore(marks: Int32Array, lastmark: number, dtop: number): void {
  const n = lastmark + 1;
  const base = dtop - n;
  for (let i = 0; i < n; i++) marks[i] = dstack[base + i] as number;
}

const JUMP_NONE = 0;
const JUMP_MAX_UNTIL_1 = 1;
const JUMP_MAX_UNTIL_2 = 2;
const JUMP_MAX_UNTIL_3 = 3;
const JUMP_MIN_UNTIL_1 = 4;
const JUMP_MIN_UNTIL_2 = 5;
const JUMP_MIN_UNTIL_3 = 6;
const JUMP_REPEAT = 7;
const JUMP_REPEAT_ONE_1 = 8;
const JUMP_REPEAT_ONE_2 = 9;
const JUMP_MIN_REPEAT_ONE = 10;
const JUMP_BRANCH = 11;
const JUMP_ASSERT = 12;
const JUMP_ASSERT_NOT = 13;
const JUMP_POSS_REPEAT_1 = 14;
const JUMP_POSS_REPEAT_2 = 15;
const JUMP_ATOMIC_GROUP = 16;

// Where the main loop goes next. sre_lib.h does this with goto; the labels are the same places.
const L_ENTER = 0; // `entrance:` after a DO_JUMP
const L_DISPATCH = 1;
const L_EXIT = 2; // `exit:` with `ret` set
const L_BRANCH = 3; // the alternatives loop of BRANCH
const L_REPEAT_ONE_1 = 4; // REPEAT_ONE, tail starts with a literal
const L_REPEAT_ONE_2 = 5; // REPEAT_ONE, general case
const L_MIN_REPEAT_ONE = 6;
const L_MAX_UNTIL_MORE = 7; // MAX_UNTIL once the minimum is met
const L_MAX_UNTIL_TAIL = 8;
const L_POSS_REPEAT_MIN = 9; // POSSESSIVE_REPEAT, the required matches
const L_POSS_REPEAT_MORE = 10; // POSSESSIVE_REPEAT, the matches after them; `ptr` is the last one's start
const L_POSS_REPEAT_TAIL = 11;

/** SRE(match): does the program match from st.ptr? On success st.ptr is the end of the match. */
function sreMatch(st: State, startPattern: number, toplevel: boolean): boolean {
  const program = st.program;
  const code = program.code;
  const sets = program.sets;
  const text = st.text;
  const end = st.end;
  const marks = st.marks;
  const deadline = st.deadline;
  let ctx = 0;
  let dtop = 0;
  cJump[0] = JUMP_NONE;
  cTop[0] = toplevel ? 1 : 0;
  let pattern = startPattern;
  let ptr = st.ptr;
  let ret = false;
  let steps = st.steps;
  let nextCheck = st.nextCheck;
  let label = L_DISPATCH;

  for (;;) {
    if (label === L_ENTER) {
      ptr = st.ptr;
      label = L_DISPATCH;
    }
    if (label === L_DISPATCH) {
      dispatch: for (;;) {
        if (++steps >= nextCheck) {
          if (performance.now() > deadline) throw new RegexTimeout(st.seconds);
          nextCheck = steps + CLOCK_CHECK_STEPS;
        }
        switch (code[pattern++] as number) {
          case OP_MARK: {
            // <MARK> <gid>
            const i = code[pattern] as number;
            if (i & 1) st.lastindex = (i >> 1) + 1;
            if (i > st.lastmark) {
              // lastmark is the highest valid index in marks; if it rises by more than one, the marks in
              // between were not met and are cleared
              let j = st.lastmark + 1;
              while (j < i) marks[j++] = -1;
              st.lastmark = i;
            }
            marks[i] = ptr;
            pattern++;
            continue dispatch;
          }
          case OP_LITERAL:
            if (ptr >= end || text[ptr] !== code[pattern]) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            pattern++;
            ptr++;
            continue dispatch;
          case OP_NOT_LITERAL:
            if (ptr >= end || text[ptr] === code[pattern]) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            pattern++;
            ptr++;
            continue dispatch;
          case OP_SUCCESS:
            // end of pattern
            if (cTop[ctx] === 1 && ((st.matchAll && ptr !== end) || (st.mustAdvance && ptr === st.start))) {
              ret = false;
            } else {
              st.ptr = ptr;
              ret = true;
            }
            label = L_EXIT;
            break dispatch;
          case OP_AT:
            if (!at(st, ptr, code[pattern] as number)) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            pattern++;
            continue dispatch;
          case OP_ANY:
            if (ptr >= end || text[ptr] === 10) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            ptr++;
            continue dispatch;
          case OP_ANY_ALL:
            if (ptr >= end) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            ptr++;
            continue dispatch;
          case OP_IN:
            // <IN> <skip> <set>
            if (ptr >= end || !inCharset(sets[code[pattern + 1] as number] as Charset, text[ptr] as number)) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            pattern += code[pattern] as number;
            ptr++;
            continue dispatch;
          case OP_LITERAL_IGNORE:
            if (ptr >= end || lowerAscii(text[ptr] as number) !== code[pattern]) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            pattern++;
            ptr++;
            continue dispatch;
          case OP_LITERAL_UNI_IGNORE:
            if (ptr >= end || lowerUnicode(text[ptr] as number) !== code[pattern]) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            pattern++;
            ptr++;
            continue dispatch;
          case OP_NOT_LITERAL_IGNORE:
            if (ptr >= end || lowerAscii(text[ptr] as number) === code[pattern]) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            pattern++;
            ptr++;
            continue dispatch;
          case OP_NOT_LITERAL_UNI_IGNORE:
            if (ptr >= end || lowerUnicode(text[ptr] as number) === code[pattern]) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            pattern++;
            ptr++;
            continue dispatch;
          case OP_IN_IGNORE:
            if (
              ptr >= end ||
              !inCharset(sets[code[pattern + 1] as number] as Charset, lowerAscii(text[ptr] as number))
            ) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            pattern += code[pattern] as number;
            ptr++;
            continue dispatch;
          case OP_IN_UNI_IGNORE:
            if (
              ptr >= end ||
              !inCharset(sets[code[pattern + 1] as number] as Charset, lowerUnicode(text[ptr] as number))
            ) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            pattern += code[pattern] as number;
            ptr++;
            continue dispatch;
          case OP_JUMP:
            // <JUMP> <offset>
            pattern += code[pattern] as number;
            continue dispatch;
          case OP_BRANCH:
            // <BRANCH> <0=skip> code <JUMP> ... <NULL>
            cLastmark[ctx] = st.lastmark;
            cLastindex[ctx] = st.lastindex;
            if (st.repeat !== null) dtop = markPush(marks, st.lastmark, dtop);
            label = L_BRANCH;
            break dispatch;
          case OP_REPEAT_ONE: {
            // match repeated sequence (maximizing regexp). the repeated item is exactly one character wide
            // <REPEAT_ONE> <skip> <1=min> <2=max> item <SUCCESS> tail
            const min = code[pattern + 1] as number;
            if (min > end - ptr) {
              ret = false; // cannot match
              label = L_EXIT;
              break dispatch;
            }
            st.ptr = ptr;
            st.steps = steps;
            st.nextCheck = nextCheck;
            const n = count(st, pattern + 3, code[pattern + 2] as number);
            steps = st.steps;
            nextCheck = st.nextCheck;
            cCount[ctx] = n;
            ptr += n;
            // count is the number of matches, ptr the tail of the target. check the rest of the pattern,
            // and backtrack if it does not match
            if (n < min) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            const tail = pattern + (code[pattern] as number);
            if (
              code[tail] === OP_SUCCESS &&
              ptr === end &&
              !(cTop[ctx] === 1 && st.mustAdvance && ptr === st.start)
            ) {
              // tail is empty. we're finished
              st.ptr = ptr;
              ret = true;
              label = L_EXIT;
              break dispatch;
            }
            cLastmark[ctx] = st.lastmark;
            cLastindex[ctx] = st.lastindex;
            if (st.repeat !== null) dtop = markPush(marks, st.lastmark, dtop);
            if (code[tail] === OP_LITERAL) {
              // tail starts with a literal. skip positions where the rest of the pattern cannot match
              cChr[ctx] = code[tail + 1] as number;
              label = L_REPEAT_ONE_1;
            } else {
              label = L_REPEAT_ONE_2;
            }
            break dispatch;
          }
          case OP_MIN_REPEAT_ONE: {
            // match repeated sequence (minimizing regexp). the repeated item is exactly one character wide
            // <MIN_REPEAT_ONE> <skip> <1=min> <2=max> item <SUCCESS> tail
            const min = code[pattern + 1] as number;
            if (min > end - ptr) {
              ret = false; // cannot match
              label = L_EXIT;
              break dispatch;
            }
            st.ptr = ptr;
            if (min === 0) {
              cCount[ctx] = 0;
            } else {
              // count using pattern min as the maximum
              st.steps = steps;
              st.nextCheck = nextCheck;
              const n = count(st, pattern + 3, min);
              steps = st.steps;
              nextCheck = st.nextCheck;
              if (n < min) {
                // didn't match minimum number of times
                ret = false;
                label = L_EXIT;
                break dispatch;
              }
              // advance past minimum matches of repeat
              cCount[ctx] = n;
              ptr += n;
            }
            if (
              code[pattern + (code[pattern] as number)] === OP_SUCCESS &&
              !(cTop[ctx] === 1 && ((st.matchAll && ptr !== end) || (st.mustAdvance && ptr === st.start)))
            ) {
              // tail is empty. we're finished
              st.ptr = ptr;
              ret = true;
              label = L_EXIT;
              break dispatch;
            }
            // general case
            cLastmark[ctx] = st.lastmark;
            cLastindex[ctx] = st.lastindex;
            if (st.repeat !== null) dtop = markPush(marks, st.lastmark, dtop);
            label = L_MIN_REPEAT_ONE;
            break dispatch;
          }
          case OP_REPEAT: {
            // create repeat context. all the hard work is done by the UNTIL operator (MAX_UNTIL, MIN_UNTIL)
            // <REPEAT> <skip> <1=min> <2=max> item <UNTIL> tail
            const rep: Repeat = { count: -1, pattern, prev: st.repeat, lastPtr: -1 };
            cRep[ctx] = rep;
            st.repeat = rep;
            st.ptr = ptr;
            // DO_JUMP(JUMP_REPEAT, pattern + pattern[0])
            cPattern[ctx] = pattern;
            cPtr[ctx] = ptr;
            if (++ctx >= ctxCap) growCtx();
            cJump[ctx] = JUMP_REPEAT;
            cTop[ctx] = cTop[ctx - 1] as number;
            pattern += code[pattern] as number;
            label = L_ENTER;
            break dispatch;
          }
          case OP_MAX_UNTIL: {
            // maximizing repeat
            // <REPEAT> <skip> <1=min> <2=max> item <MAX_UNTIL> tail
            const rep = st.repeat;
            if (rep === null) throw new Error("_pyre internal error: MAX_UNTIL without a repeat context");
            cRep[ctx] = rep;
            st.ptr = ptr;
            const n = rep.count + 1;
            cCount[ctx] = n;
            if (n < (code[rep.pattern + 1] as number)) {
              // not enough matches
              rep.count = n;
              // DO_JUMP(JUMP_MAX_UNTIL_1, rep.pattern + 3)
              cPattern[ctx] = pattern;
              cPtr[ctx] = ptr;
              if (++ctx >= ctxCap) growCtx();
              cJump[ctx] = JUMP_MAX_UNTIL_1;
              cTop[ctx] = cTop[ctx - 1] as number;
              pattern = rep.pattern + 3;
              label = L_ENTER;
              break dispatch;
            }
            label = L_MAX_UNTIL_MORE;
            break dispatch;
          }
          case OP_MIN_UNTIL: {
            // minimizing repeat
            // <REPEAT> <skip> <1=min> <2=max> item <MIN_UNTIL> tail
            const rep = st.repeat;
            if (rep === null) throw new Error("_pyre internal error: MIN_UNTIL without a repeat context");
            cRep[ctx] = rep;
            st.ptr = ptr;
            const n = rep.count + 1;
            cCount[ctx] = n;
            if (n < (code[rep.pattern + 1] as number)) {
              // not enough matches
              rep.count = n;
              // DO_JUMP(JUMP_MIN_UNTIL_1, rep.pattern + 3)
              cPattern[ctx] = pattern;
              cPtr[ctx] = ptr;
              if (++ctx >= ctxCap) growCtx();
              cJump[ctx] = JUMP_MIN_UNTIL_1;
              cTop[ctx] = cTop[ctx - 1] as number;
              pattern = rep.pattern + 3;
              label = L_ENTER;
              break dispatch;
            }
            // see if the tail matches
            st.repeat = rep.prev;
            cLastmark[ctx] = st.lastmark;
            cLastindex[ctx] = st.lastindex;
            if (st.repeat !== null) dtop = markPush(marks, st.lastmark, dtop);
            // DO_JUMP(JUMP_MIN_UNTIL_2, pattern)
            cPattern[ctx] = pattern;
            cPtr[ctx] = ptr;
            if (++ctx >= ctxCap) growCtx();
            cJump[ctx] = JUMP_MIN_UNTIL_2;
            cTop[ctx] = cTop[ctx - 1] as number;
            label = L_ENTER;
            break dispatch;
          }
          case OP_GROUPREF:
          case OP_GROUPREF_IGNORE:
          case OP_GROUPREF_UNI_IGNORE: {
            // match backreference
            const op = code[pattern - 1];
            const groupref = (code[pattern] as number) * 2;
            let ok = groupref < st.lastmark;
            if (ok) {
              let p = marks[groupref] as number;
              const e = marks[groupref + 1] as number;
              if (p < 0 || e < 0 || e < p) ok = false;
              else {
                steps += e - p;
                while (p < e) {
                  if (ptr >= end) {
                    ok = false;
                    break;
                  }
                  const a = text[ptr] as number;
                  const b = text[p] as number;
                  if (
                    op === OP_GROUPREF
                      ? a !== b
                      : op === OP_GROUPREF_IGNORE
                        ? lowerAscii(a) !== lowerAscii(b)
                        : lowerUnicode(a) !== lowerUnicode(b)
                  ) {
                    ok = false;
                    break;
                  }
                  p++;
                  ptr++;
                }
              }
            }
            if (!ok) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            pattern++;
            continue dispatch;
          }
          case OP_GROUPREF_EXISTS: {
            // <GROUPREF_EXISTS> <group> <skip> codeyes <JUMP> codeno ...
            const groupref = (code[pattern] as number) * 2;
            let set = groupref < st.lastmark;
            if (set) {
              const p = marks[groupref] as number;
              const e = marks[groupref + 1] as number;
              if (p < 0 || e < 0 || e < p) set = false;
            }
            if (set) pattern += 2;
            else pattern += code[pattern + 1] as number;
            continue dispatch;
          }
          case OP_ASSERT: {
            // assert subpattern
            // <ASSERT> <skip> <back> <pattern>
            const back = code[pattern + 1] as number;
            if (ptr < back) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            st.ptr = ptr - back;
            // DO_JUMP0(JUMP_ASSERT, pattern + 2)
            cPattern[ctx] = pattern;
            cPtr[ctx] = ptr;
            if (++ctx >= ctxCap) growCtx();
            cJump[ctx] = JUMP_ASSERT;
            cTop[ctx] = 0;
            pattern += 2;
            label = L_ENTER;
            break dispatch;
          }
          case OP_ASSERT_NOT: {
            // assert not subpattern
            // <ASSERT_NOT> <skip> <back> <pattern>
            const back = code[pattern + 1] as number;
            if (ptr >= back) {
              st.ptr = ptr - back;
              cLastmark[ctx] = st.lastmark;
              cLastindex[ctx] = st.lastindex;
              if (st.repeat !== null) dtop = markPush(marks, st.lastmark, dtop);
              // DO_JUMP0(JUMP_ASSERT_NOT, pattern + 2)
              cPattern[ctx] = pattern;
              cPtr[ctx] = ptr;
              if (++ctx >= ctxCap) growCtx();
              cJump[ctx] = JUMP_ASSERT_NOT;
              cTop[ctx] = 0;
              pattern += 2;
              label = L_ENTER;
              break dispatch;
            }
            pattern += code[pattern] as number;
            continue dispatch;
          }
          case OP_ATOMIC_GROUP:
            // atomic group sub pattern
            // <ATOMIC_GROUP> <skip> pattern <SUCCESS> tail
            st.ptr = ptr;
            // DO_JUMP0(JUMP_ATOMIC_GROUP, pattern + 1): the group runs in a new context and ends at its SUCCESS;
            // returning from it drops every backtracking point inside
            cPattern[ctx] = pattern;
            cPtr[ctx] = ptr;
            if (++ctx >= ctxCap) growCtx();
            cJump[ctx] = JUMP_ATOMIC_GROUP;
            cTop[ctx] = 0;
            pattern += 1;
            label = L_ENTER;
            break dispatch;
          case OP_POSSESSIVE_REPEAT:
            // create possessive repeat contexts
            // <POSSESSIVE_REPEAT> <skip> <1=min> <2=max> pattern <SUCCESS> tail
            st.ptr = ptr;
            cCount[ctx] = 0;
            label = L_POSS_REPEAT_MIN;
            break dispatch;
          case OP_POSSESSIVE_REPEAT_ONE: {
            // match repeated sequence (maximizing regexp) without backtracking. the repeated item is exactly one
            // character wide
            // <POSSESSIVE_REPEAT_ONE> <skip> <1=min> <2=max> item <SUCCESS> tail
            const min = code[pattern + 1] as number;
            if (min > end - ptr) {
              ret = false; // cannot match
              label = L_EXIT;
              break dispatch;
            }
            st.ptr = ptr;
            st.steps = steps;
            st.nextCheck = nextCheck;
            const n = count(st, pattern + 3, code[pattern + 2] as number);
            steps = st.steps;
            nextCheck = st.nextCheck;
            ptr += n;
            // not enough repetitions
            if (n < min) {
              ret = false;
              label = L_EXIT;
              break dispatch;
            }
            pattern += code[pattern] as number;
            if (
              code[pattern] === OP_SUCCESS &&
              ptr === end &&
              !(cTop[ctx] === 1 && st.mustAdvance && ptr === st.start)
            ) {
              // tail is empty. we're finished
              st.ptr = ptr;
              ret = true;
              label = L_EXIT;
              break dispatch;
            }
            continue dispatch;
          }
          case OP_FAILURE:
            // immediate failure
            ret = false;
            label = L_EXIT;
            break dispatch;
          default:
            throw new Error(`_pyre internal error: illegal opcode ${code[pattern - 1]}`);
        }
      }
    }

    switch (label) {
      case L_ENTER:
        break;
      case L_BRANCH: {
        let jumped = false;
        for (; code[pattern] !== 0; pattern += code[pattern] as number) {
          steps++;
          const first = code[pattern + 1];
          if (first === OP_LITERAL && (ptr >= end || text[ptr] !== code[pattern + 2])) continue;
          if (
            first === OP_IN &&
            (ptr >= end || !inCharset(sets[code[pattern + 3] as number] as Charset, text[ptr] as number))
          ) {
            continue;
          }
          st.ptr = ptr;
          // DO_JUMP(JUMP_BRANCH, pattern + 1)
          cPattern[ctx] = pattern;
          cPtr[ctx] = ptr;
          if (++ctx >= ctxCap) growCtx();
          cJump[ctx] = JUMP_BRANCH;
          cTop[ctx] = cTop[ctx - 1] as number;
          pattern += 1;
          label = L_ENTER;
          jumped = true;
          break;
        }
        if (!jumped) {
          if (st.repeat !== null && (cLastmark[ctx] as number) >= 0) dtop -= (cLastmark[ctx] as number) + 1;
          ret = false;
          label = L_EXIT;
        }
        break;
      }
      case L_REPEAT_ONE_1: {
        const min = code[pattern + 1] as number;
        const chr = cChr[ctx] as number;
        let n = cCount[ctx] as number;
        const before = n;
        while (n >= min && (ptr >= end || text[ptr] !== chr)) {
          ptr--;
          n--;
        }
        steps += before - n;
        cCount[ctx] = n;
        if (n < min) {
          if (st.repeat !== null && (cLastmark[ctx] as number) >= 0) dtop -= (cLastmark[ctx] as number) + 1;
          ret = false;
          label = L_EXIT;
          break;
        }
        st.ptr = ptr;
        // DO_JUMP(JUMP_REPEAT_ONE_1, pattern + pattern[0])
        cPattern[ctx] = pattern;
        cPtr[ctx] = ptr;
        if (++ctx >= ctxCap) growCtx();
        cJump[ctx] = JUMP_REPEAT_ONE_1;
        cTop[ctx] = cTop[ctx - 1] as number;
        pattern += code[pattern] as number;
        label = L_ENTER;
        break;
      }
      case L_REPEAT_ONE_2: {
        if ((cCount[ctx] as number) < (code[pattern + 1] as number)) {
          if (st.repeat !== null && (cLastmark[ctx] as number) >= 0) dtop -= (cLastmark[ctx] as number) + 1;
          ret = false;
          label = L_EXIT;
          break;
        }
        st.ptr = ptr;
        // DO_JUMP(JUMP_REPEAT_ONE_2, pattern + pattern[0])
        cPattern[ctx] = pattern;
        cPtr[ctx] = ptr;
        if (++ctx >= ctxCap) growCtx();
        cJump[ctx] = JUMP_REPEAT_ONE_2;
        cTop[ctx] = cTop[ctx - 1] as number;
        pattern += code[pattern] as number;
        label = L_ENTER;
        break;
      }
      case L_MIN_REPEAT_ONE: {
        const max = code[pattern + 2] as number;
        if (!(max === MAXREPEAT || (cCount[ctx] as number) <= max)) {
          if (st.repeat !== null && (cLastmark[ctx] as number) >= 0) dtop -= (cLastmark[ctx] as number) + 1;
          ret = false;
          label = L_EXIT;
          break;
        }
        st.ptr = ptr;
        // DO_JUMP(JUMP_MIN_REPEAT_ONE, pattern + pattern[0])
        cPattern[ctx] = pattern;
        cPtr[ctx] = ptr;
        if (++ctx >= ctxCap) growCtx();
        cJump[ctx] = JUMP_MIN_REPEAT_ONE;
        cTop[ctx] = cTop[ctx - 1] as number;
        pattern += code[pattern] as number;
        label = L_ENTER;
        break;
      }
      case L_MAX_UNTIL_MORE: {
        const rep = cRep[ctx] as Repeat;
        const n = cCount[ctx] as number;
        const max = code[rep.pattern + 2] as number;
        if ((n < max || max === MAXREPEAT) && st.ptr !== rep.lastPtr) {
          // we may have enough matches, but if we can match another item, do so
          rep.count = n;
          cLastmark[ctx] = st.lastmark;
          cLastindex[ctx] = st.lastindex;
          dtop = markPush(marks, st.lastmark, dtop);
          // zero-width match protection
          if (dtop + 1 > dataCap) growData(dtop + 1);
          dstack[dtop++] = rep.lastPtr;
          rep.lastPtr = st.ptr;
          // DO_JUMP(JUMP_MAX_UNTIL_2, rep.pattern + 3)
          cPattern[ctx] = pattern;
          cPtr[ctx] = ptr;
          if (++ctx >= ctxCap) growCtx();
          cJump[ctx] = JUMP_MAX_UNTIL_2;
          cTop[ctx] = cTop[ctx - 1] as number;
          pattern = rep.pattern + 3;
          label = L_ENTER;
          break;
        }
        label = L_MAX_UNTIL_TAIL;
        break;
      }
      case L_MAX_UNTIL_TAIL: {
        // cannot match more repeated items here. make sure the tail matches
        const rep = cRep[ctx] as Repeat;
        st.repeat = rep.prev;
        // DO_JUMP(JUMP_MAX_UNTIL_3, pattern)
        cPattern[ctx] = pattern;
        cPtr[ctx] = ptr;
        if (++ctx >= ctxCap) growCtx();
        cJump[ctx] = JUMP_MAX_UNTIL_3;
        cTop[ctx] = cTop[ctx - 1] as number;
        label = L_ENTER;
        break;
      }
      case L_POSS_REPEAT_MIN: {
        if ((cCount[ctx] as number) < (code[pattern + 1] as number)) {
          // not enough matches. DO_JUMP0(JUMP_POSS_REPEAT_1, pattern + 3)
          cPattern[ctx] = pattern;
          cPtr[ctx] = ptr;
          if (++ctx >= ctxCap) growCtx();
          cJump[ctx] = JUMP_POSS_REPEAT_1;
          cTop[ctx] = 0;
          pattern += 3;
          label = L_ENTER;
          break;
        }
        // no last match yet, so the loop below is entered
        ptr = -1;
        label = L_POSS_REPEAT_MORE;
        break;
      }
      case L_POSS_REPEAT_MORE: {
        const n = cCount[ctx] as number;
        const max = code[pattern + 2] as number;
        if ((n < max || max === MAXREPEAT) && st.ptr !== ptr) {
          // save the marks; zero-width match protection: `ptr` is where this match starts, and a match that
          // ends there ends the loop
          cLastmark[ctx] = st.lastmark;
          cLastindex[ctx] = st.lastindex;
          dtop = markPush(marks, st.lastmark, dtop);
          ptr = st.ptr;
          // DO_JUMP0(JUMP_POSS_REPEAT_2, pattern + 3)
          cPattern[ctx] = pattern;
          cPtr[ctx] = ptr;
          if (++ctx >= ctxCap) growCtx();
          cJump[ctx] = JUMP_POSS_REPEAT_2;
          cTop[ctx] = 0;
          pattern += 3;
          label = L_ENTER;
          break;
        }
        label = L_POSS_REPEAT_TAIL;
        break;
      }
      case L_POSS_REPEAT_TAIL:
        // evaluate the tail: past the pattern and its SUCCESS
        pattern += (code[pattern] as number) + 1;
        ptr = st.ptr;
        label = L_DISPATCH;
        break;
      case L_EXIT: {
        if (ctx === 0) {
          st.steps = steps;
          st.nextCheck = nextCheck;
          return ret;
        }
        const jump = cJump[ctx] as number;
        ctx--;
        pattern = cPattern[ctx] as number;
        ptr = cPtr[ctx] as number;
        const lastmark = cLastmark[ctx] as number;
        switch (jump) {
          case JUMP_BRANCH:
            if (ret) {
              if (st.repeat !== null && lastmark >= 0) dtop -= lastmark + 1;
              break; // RETURN_SUCCESS
            }
            if (st.repeat !== null && lastmark >= 0) markRestore(marks, lastmark, dtop);
            st.lastmark = lastmark;
            st.lastindex = cLastindex[ctx] as number;
            pattern += code[pattern] as number;
            label = L_BRANCH;
            break;
          case JUMP_REPEAT_ONE_1:
          case JUMP_REPEAT_ONE_2:
            if (ret) {
              if (st.repeat !== null && lastmark >= 0) dtop -= lastmark + 1;
              break;
            }
            if (st.repeat !== null && lastmark >= 0) markRestore(marks, lastmark, dtop);
            st.lastmark = lastmark;
            st.lastindex = cLastindex[ctx] as number;
            ptr--;
            cCount[ctx] = (cCount[ctx] as number) - 1;
            label = jump === JUMP_REPEAT_ONE_1 ? L_REPEAT_ONE_1 : L_REPEAT_ONE_2;
            break;
          case JUMP_MIN_REPEAT_ONE: {
            if (ret) {
              if (st.repeat !== null && lastmark >= 0) dtop -= lastmark + 1;
              break;
            }
            if (st.repeat !== null && lastmark >= 0) markRestore(marks, lastmark, dtop);
            st.lastmark = lastmark;
            st.lastindex = cLastindex[ctx] as number;
            st.ptr = ptr;
            st.steps = steps;
            st.nextCheck = nextCheck;
            const n = count(st, pattern + 3, 1);
            steps = st.steps + 1;
            nextCheck = st.nextCheck;
            if (n === 0) {
              if (st.repeat !== null && lastmark >= 0) dtop -= lastmark + 1;
              ret = false;
              break;
            }
            ptr++;
            cCount[ctx] = (cCount[ctx] as number) + 1;
            label = L_MIN_REPEAT_ONE;
            break;
          }
          case JUMP_REPEAT:
            st.repeat = (cRep[ctx] as Repeat).prev;
            break; // ret as it is
          case JUMP_MAX_UNTIL_1:
          case JUMP_MIN_UNTIL_1:
            if (ret) break;
            (cRep[ctx] as Repeat).count = (cCount[ctx] as number) - 1;
            st.ptr = ptr;
            break; // RETURN_FAILURE
          case JUMP_MAX_UNTIL_2: {
            const rep = cRep[ctx] as Repeat;
            rep.lastPtr = dstack[--dtop] as number;
            if (ret) {
              if (lastmark >= 0) dtop -= lastmark + 1;
              break;
            }
            if (lastmark >= 0) {
              markRestore(marks, lastmark, dtop);
              dtop -= lastmark + 1;
            }
            st.lastmark = lastmark;
            st.lastindex = cLastindex[ctx] as number;
            rep.count = (cCount[ctx] as number) - 1;
            st.ptr = ptr;
            label = L_MAX_UNTIL_TAIL;
            break;
          }
          case JUMP_MAX_UNTIL_3:
            st.repeat = cRep[ctx] as Repeat; // restore repeat before return
            if (ret) break;
            st.ptr = ptr;
            break;
          case JUMP_MIN_UNTIL_2: {
            const rep = cRep[ctx] as Repeat;
            const repeatOfTail = st.repeat;
            st.repeat = rep; // restore repeat before return
            if (ret) {
              if (repeatOfTail !== null && lastmark >= 0) dtop -= lastmark + 1;
              break;
            }
            if (repeatOfTail !== null && lastmark >= 0) {
              markRestore(marks, lastmark, dtop);
              dtop -= lastmark + 1;
            }
            st.lastmark = lastmark;
            st.lastindex = cLastindex[ctx] as number;
            st.ptr = ptr;
            const n = cCount[ctx] as number;
            const max = code[rep.pattern + 2] as number;
            if ((n >= max && max !== MAXREPEAT) || st.ptr === rep.lastPtr) break; // RETURN_FAILURE
            rep.count = n;
            // zero-width match protection
            if (dtop + 1 > dataCap) growData(dtop + 1);
            dstack[dtop++] = rep.lastPtr;
            rep.lastPtr = st.ptr;
            // DO_JUMP(JUMP_MIN_UNTIL_3, rep.pattern + 3)
            cPattern[ctx] = pattern;
            cPtr[ctx] = ptr;
            if (++ctx >= ctxCap) growCtx();
            cJump[ctx] = JUMP_MIN_UNTIL_3;
            cTop[ctx] = cTop[ctx - 1] as number;
            pattern = rep.pattern + 3;
            label = L_ENTER;
            break;
          }
          case JUMP_MIN_UNTIL_3: {
            const rep = cRep[ctx] as Repeat;
            rep.lastPtr = dstack[--dtop] as number;
            if (ret) break;
            rep.count = (cCount[ctx] as number) - 1;
            st.ptr = ptr;
            break;
          }
          case JUMP_ATOMIC_GROUP:
            if (!ret) {
              st.ptr = ptr;
              break; // RETURN_FAILURE
            }
            // evaluate the tail
            pattern += code[pattern] as number;
            ptr = st.ptr;
            label = L_DISPATCH;
            break;
          case JUMP_POSS_REPEAT_1:
            if (!ret) {
              st.ptr = ptr;
              break; // RETURN_FAILURE
            }
            cCount[ctx] = (cCount[ctx] as number) + 1;
            label = L_POSS_REPEAT_MIN;
            break;
          case JUMP_POSS_REPEAT_2:
            if (ret) {
              // drop the saved marks and keep the new ones
              if (lastmark >= 0) dtop -= lastmark + 1;
              cCount[ctx] = (cCount[ctx] as number) + 1;
              label = L_POSS_REPEAT_MORE;
              break;
            }
            // the last match failed: restore the marks and the position before it, and stop
            if (lastmark >= 0) {
              markRestore(marks, lastmark, dtop);
              dtop -= lastmark + 1;
            }
            st.lastmark = lastmark;
            st.lastindex = cLastindex[ctx] as number;
            st.ptr = ptr;
            ret = false;
            label = L_POSS_REPEAT_TAIL;
            break;
          case JUMP_ASSERT:
            if (!ret) break; // RETURN_ON_FAILURE
            pattern += code[pattern] as number;
            label = L_DISPATCH;
            break;
          case JUMP_ASSERT_NOT:
            if (ret) {
              if (st.repeat !== null && lastmark >= 0) dtop -= lastmark + 1;
              ret = false;
              break;
            }
            if (st.repeat !== null && lastmark >= 0) {
              markRestore(marks, lastmark, dtop);
              dtop -= lastmark + 1;
            }
            st.lastmark = lastmark;
            st.lastindex = cLastindex[ctx] as number;
            pattern += code[pattern] as number;
            label = L_DISPATCH;
            break;
          default:
            throw new Error(`_pyre internal error: jump ${jump}`);
        }
        break;
      }
      default:
        throw new Error(`_pyre internal error: label ${label}`);
    }
  }
}

/** sre_match(): SRE(match) from the INFO block, at top level. */
function matchAtStart(st: State): boolean {
  const min = st.program.infoMin;
  if (min && st.end - st.ptr < min) return false;
  return sreMatch(st, 0, true);
}

/** SRE(search): the first match starting at or after st.start. On success st.start and st.ptr bound it. */
function sreSearch(st: State): boolean {
  const program = st.program;
  const text = st.text;
  let ptr = st.start;
  let end = st.end;
  if (ptr > end) return false;
  const min = program.infoMin;
  if (min && end - ptr < min) return false;
  if (min > 1) {
    // adjust end point (but make sure we leave at least one character in there, so literal search will work)
    end -= min - 1;
    if (end <= ptr) end = ptr;
  }
  const prefix = program.prefix;
  const prefixSkip = program.prefixSkip;

  if (prefix !== null && prefix.length === 1) {
    // pattern starts with a literal character
    const c = prefix[0] as number;
    end = st.end;
    st.mustAdvance = false;
    while (ptr < end) {
      const from = ptr;
      while (text[ptr] !== c) {
        if (++ptr >= end) {
          st.steps += ptr - from;
          if (st.steps >= st.nextCheck) st.checkClock();
          return false;
        }
      }
      // every candidate is a step, found or not: a one-character pattern over a long run of that character
      // never reaches the matcher, and must still meet the clock
      st.steps += ptr - from + 1;
      if (st.steps >= st.nextCheck) st.checkClock();
      st.start = ptr;
      st.ptr = ptr + prefixSkip;
      if (program.infoLiteral) return true; // we got all of it
      if (sreMatch(st, 2 * prefixSkip, false)) return true;
      ++ptr;
      st.lastmark = -1;
      st.lastindex = -1;
    }
    return false;
  }

  if (prefix !== null) {
    // pattern starts with a known prefix. use the overlap table to skip forward as fast as we possibly can
    const prefixLen = prefix.length;
    const overlap = program.overlap;
    let i = 0;
    end = st.end;
    if (prefixLen > end - ptr) return false;
    const c = prefix[0] as number;
    while (ptr < end) {
      const from = ptr;
      while (text[ptr++] !== c) {
        if (ptr >= end) {
          st.steps += ptr - from;
          if (st.steps >= st.nextCheck) st.checkClock();
          return false;
        }
      }
      st.steps += ptr - from;
      if (st.steps >= st.nextCheck) st.checkClock();
      if (ptr >= end) return false;
      i = 1;
      st.mustAdvance = false;
      do {
        st.steps += 1;
        if (st.steps >= st.nextCheck) st.checkClock();
        if (text[ptr] === prefix[i]) {
          if (++i !== prefixLen) {
            if (++ptr >= end) return false;
            continue;
          }
          // found a potential match
          st.start = ptr - (prefixLen - 1);
          st.ptr = ptr - (prefixLen - prefixSkip - 1);
          if (program.infoLiteral) return true; // we got all of it
          if (sreMatch(st, 2 * prefixSkip, false)) return true;
          // close but no cigar -- try again
          if (++ptr >= end) return false;
          st.lastmark = -1;
          st.lastindex = -1;
        }
        i = overlap[i - 1] as number;
      } while (i !== 0);
    }
    return false;
  }

  const charset = program.infoCharset;
  if (charset !== null) {
    // pattern starts with a character from a known set
    end = st.end;
    st.mustAdvance = false;
    for (;;) {
      const from = ptr;
      while (ptr < end && !inCharset(charset, text[ptr] as number)) ptr++;
      st.steps += ptr - from + 1;
      if (st.steps >= st.nextCheck) st.checkClock();
      if (ptr >= end) return false;
      st.start = ptr;
      st.ptr = ptr;
      if (sreMatch(st, 0, false)) return true;
      ptr++;
      st.lastmark = -1;
      st.lastindex = -1;
    }
  }

  // general case
  st.start = ptr;
  st.ptr = ptr;
  let status = sreMatch(st, 0, true);
  st.mustAdvance = false;
  const code = program.code;
  if (!status && code[0] === OP_AT && (code[1] === AT_BEGINNING || code[1] === AT_BEGINNING_STRING)) {
    st.start = end;
    st.ptr = end;
    return false;
  }
  while (!status && ptr < end) {
    ptr++;
    st.lastmark = -1;
    st.lastindex = -1;
    st.start = ptr;
    st.ptr = ptr;
    status = sreMatch(st, 0, false);
  }
  return status;
}

// ---------------------------------------------------------------------------------------------------------------
// The public objects: Modules/_sre/sre.c and Lib/re/__init__.py

export type GroupKey = number | string;

/** Python's `re.Match`. A group that did not take part is `null` (Python's None). */
export class Match {
  readonly re: Pattern;
  readonly string: string;
  readonly pos: number;
  readonly endpos: number;
  /** The last matched group's number, or null. */
  readonly lastindex: number | null;
  private readonly subject: Subject;
  private readonly regs: Int32Array;

  /** @internal */
  constructor(pattern: Pattern, st: State) {
    this.re = pattern;
    this.subject = st.subject;
    this.string = st.subject.text;
    this.pos = 0;
    this.endpos = st.end;
    const groups = pattern.groups;
    const regs = new Int32Array(2 * (groups + 1));
    regs[0] = st.start;
    regs[1] = st.ptr;
    const marks = st.marks;
    for (let i = 0, j = 0; i < groups; i++, j += 2) {
      const a = marks[j] as number;
      const b = marks[j + 1] as number;
      if (j + 1 <= st.lastmark && a >= 0 && b >= 0) {
        if (a > b) {
          throw new ReSystemError("The span of capturing group is wrong, please report a bug for the re module.");
        }
        regs[j + 2] = a;
        regs[j + 3] = b;
      } else {
        regs[j + 2] = -1;
        regs[j + 3] = -1;
      }
    }
    this.regs = regs;
    this.lastindex = st.lastindex >= 0 ? st.lastindex : null;
  }

  /** The last matched group's name, or null. */
  get lastgroup(): string | null {
    if (this.lastindex === null) return null;
    return this.re.indexgroup[this.lastindex] ?? null;
  }

  private index(group: GroupKey): number {
    let i = -1;
    if (typeof group === "number") {
      if (Number.isInteger(group)) i = group;
    } else {
      i = this.re.groupindex.get(group) ?? -1;
    }
    if (i < 0 || i > this.re.groups) throw new ReIndexError("no such group");
    return i;
  }

  private slice(i: number): string | null {
    const a = this.regs[2 * i] as number;
    if (a < 0) return null;
    return this.subject.slice(a, this.regs[2 * i + 1] as number);
  }

  /** `m.group()`, `m.group(g)`, `m.group(g1, g2, ...)`. */
  group(): string;
  group(group: GroupKey): string | null;
  group(group: GroupKey, ...more: GroupKey[]): (string | null)[];
  group(...groups: GroupKey[]): string | null | (string | null)[] {
    if (groups.length === 0) return this.slice(0);
    if (groups.length === 1) return this.slice(this.index(groups[0] as GroupKey));
    return groups.map((g) => this.slice(this.index(g)));
  }

  groups(): (string | null)[];
  groups<D>(defaultValue: D): (string | D)[];
  groups(defaultValue: unknown = null): unknown[] {
    const out: unknown[] = [];
    for (let i = 1; i <= this.re.groups; i++) out.push(this.slice(i) ?? defaultValue);
    return out;
  }

  /** Named groups in definition order. A Map, so a group named `__proto__` or `constructor` is just a key. */
  groupdict(): Map<string, string | null>;
  groupdict<D>(defaultValue: D): Map<string, string | D>;
  groupdict(defaultValue: unknown = null): Map<string, unknown> {
    const out = new Map<string, unknown>();
    for (const [name, i] of this.re.groupindex) out.set(name, this.slice(i) ?? defaultValue);
    return out;
  }

  /** -1 for a group that did not take part. */
  start(group: GroupKey = 0): number {
    return this.regs[2 * this.index(group)] as number;
  }

  end(group: GroupKey = 0): number {
    return this.regs[2 * this.index(group) + 1] as number;
  }

  span(group: GroupKey = 0): [number, number] {
    const i = this.index(group);
    return [this.regs[2 * i] as number, this.regs[2 * i + 1] as number];
  }

  /** `m.expand(template)`: the template's backslash escapes and group references filled in from this match. */
  expand(template: string): string {
    return expandTemplate(parseTemplate(template, this.re), this);
  }
}

export type Replacement = string | ((match: Match) => string);

type Template = readonly [groups: readonly (readonly [number, number])[], literals: (string | null)[]];

/** Lib/re/_parser.py parse_template (3.11). */
function parseTemplate(source: string, pattern: Pattern): Template {
  const s = new Tokenizer(source);
  const groups: [number, number][] = [];
  const literals: (string | null)[] = [];
  let literal: string[] = [];
  const addgroup = (index: number, pos: number): void => {
    if (index > pattern.groups) throw s.error(`invalid group reference ${index}`, pos);
    if (literal.length > 0) {
      literals.push(literal.join(""));
      literal = [];
    }
    groups.push([literals.length, index]);
    literals.push(null);
  };
  for (;;) {
    let current = s.get();
    if (current === null) break; // end of replacement string
    if (current[0] === "\\") {
      // group
      const c = Array.from(current)[1] as string;
      if (c === "g") {
        if (!s.match("<")) throw s.error("missing <");
        const name = s.getuntil(">", "group name");
        let index: number;
        if (isIdentifier(name)) {
          s.checkgroupname(name, 1);
          const found = pattern.groupindex.get(name);
          if (found === undefined) throw new ReIndexError(`unknown group name ${pyRepr(name)}`);
          index = found;
        } else {
          let parsed: bigint | null;
          try {
            parsed = pyInt(name);
          } catch (exc) {
            if (!(exc instanceof ReValueError)) throw exc;
            parsed = null;
          }
          if (parsed === null || parsed < 0n) {
            throw s.error(`bad character in group name ${pyRepr(name)}`, cpLen(name) + 1);
          }
          if (parsed >= BigInt(MAXGROUPS)) {
            throw s.error(`invalid group reference ${parsed}`, cpLen(name) + 1);
          }
          index = Number(parsed);
        }
        addgroup(index, cpLen(name) + 1);
      } else if (c === "0") {
        if (oneOf(s.next, OCTDIGITS)) {
          current += s.get() as string;
          if (oneOf(s.next, OCTDIGITS)) current += s.get() as string;
        }
        literal.push(String.fromCodePoint(parseInt(current.slice(1), 8) & 0xff));
      } else if (DIGITS.includes(c)) {
        let isoctal = false;
        if (oneOf(s.next, DIGITS)) {
          current += s.get() as string;
          if (OCTDIGITS.includes(c) && OCTDIGITS.includes(current[2] as string) && oneOf(s.next, OCTDIGITS)) {
            current += s.get() as string;
            isoctal = true;
            const value = parseInt(current.slice(1), 8);
            if (value > 0o377) {
              throw s.error(`octal escape value ${current} outside of range 0-0o377`, current.length);
            }
            literal.push(String.fromCodePoint(value));
          }
        }
        if (!isoctal) addgroup(parseInt(current.slice(1), 10), current.length - 1);
      } else {
        const simple = ESCAPES.get(current);
        if (simple !== undefined) {
          literal.push(String.fromCodePoint(simple));
        } else {
          if (ASCIILETTERS.includes(c)) throw s.error(`bad escape ${current}`, 2);
          literal.push(current);
        }
      }
    } else {
      literal.push(current);
    }
  }
  if (literal.length > 0) literals.push(literal.join(""));
  return [groups, literals];
}

function expandTemplate(template: Template, match: Match): string {
  const [groups, literals] = template;
  const out = literals.slice();
  for (const [index, group] of groups) out[index] = match.group(group) ?? "";
  return out.join("");
}

/** Python's `re.Pattern` for a str pattern. */
export class Pattern {
  readonly pattern: string;
  /** The flags as Python reports them: the argument, the inline flags, and UNICODE unless ASCII. */
  readonly flags: number;
  /** The number of capturing groups. */
  readonly groups: number;
  /** Group name to number, in definition order. */
  readonly groupindex: ReadonlyMap<string, number>;
  /** @internal Group number to name. */
  readonly indexgroup: readonly (string | null)[];
  private readonly program: Program;

  /** @internal Use `compile`. */
  constructor(pattern: string, flags: number) {
    const p = parsePattern(pattern, flags);
    const finalFlags = p.state.flags | flags;
    this.program = compileProgram(p, finalFlags);
    this.pattern = pattern;
    this.flags = finalFlags;
    this.groups = p.state.groups - 1;
    this.groupindex = p.state.groupdict;
    const indexgroup = new Array<string | null>(p.state.groups).fill(null);
    for (const [name, i] of p.state.groupdict) indexgroup[i] = name;
    this.indexgroup = indexgroup;
  }

  private state(text: string, options: CallOptions | undefined): State {
    return new State(this.program, this.groups, subjectOf(text), options);
  }

  /** The first match anywhere in `text`, or null. */
  search(text: string, options?: CallOptions): Match | null {
    const st = this.state(text, options);
    try {
      return sreSearch(st) ? new Match(this, st) : null;
    } finally {
      trimStacks();
    }
  }

  /** A match at the start of `text`, or null. */
  match(text: string, options?: CallOptions): Match | null {
    const st = this.state(text, options);
    try {
      return matchAtStart(st) ? new Match(this, st) : null;
    } finally {
      trimStacks();
    }
  }

  /** A match of the whole of `text`, or null. */
  fullmatch(text: string, options?: CallOptions): Match | null {
    const st = this.state(text, options);
    st.matchAll = true;
    try {
      return matchAtStart(st) ? new Match(this, st) : null;
    } finally {
      trimStacks();
    }
  }

/** Every non-overlapping match, lazily, left to right. A `timeout` covers the matching of the whole iteration
   *  and not the consumer's time between matches; inside runBounded the consumer's time counts too. */
  finditer(text: string, options?: CallOptions): IterableIterator<Match> {
    const st = this.state(text, options);
    st.leave();
    return this.scan(st);
  }

  private *scan(st: State): IterableIterator<Match> {
    // _sre.SRE_Scanner.search
    for (;;) {
      st.enter();
      st.reset();
      st.ptr = st.start;
      let found: boolean;
      try {
        found = sreSearch(st);
      } finally {
        trimStacks();
      }
      if (!found) return;
      const match = new Match(this, st);
      st.mustAdvance = st.ptr === st.start;
      st.start = st.ptr;
      st.leave();
      yield match;
    }
  }

  /** With no group: the matches. With one: that group ("" when unset). With more: an array per match. */
  findall(text: string, options?: CallOptions): (string | string[])[] {
    const st = this.state(text, options);
    const subject = st.subject;
    const out: (string | string[])[] = [];
    try {
      while (st.start <= st.end) {
        st.reset();
        st.ptr = st.start;
        if (!sreSearch(st)) break;
        if (this.groups === 0) out.push(subject.slice(st.start, st.ptr));
        else if (this.groups === 1) out.push(stateSlice(st, 1) ?? "");
        else {
          const item: string[] = [];
          for (let i = 1; i <= this.groups; i++) item.push(stateSlice(st, i) ?? "");
          out.push(item);
        }
        st.mustAdvance = st.ptr === st.start;
        st.start = st.ptr;
      }
    } finally {
      trimStacks();
    }
    return out;
  }

  /** `maxsplit` 0 is no limit. A capturing group's text is in the result, `null` where it did not take part. */
  split(text: string, maxsplit = 0, options?: CallOptions): (string | null)[] {
    const st = this.state(text, options);
    const subject = st.subject;
    const out: (string | null)[] = [];
    let n = 0;
    let last = st.start;
    try {
      while (!maxsplit || n < maxsplit) {
        st.reset();
        st.ptr = st.start;
        if (!sreSearch(st)) break;
        // get segment before this match
        out.push(subject.slice(last, st.start));
        // add groups (if any)
        for (let i = 1; i <= this.groups; i++) out.push(stateSlice(st, i));
        n += 1;
        st.mustAdvance = st.ptr === st.start;
        st.start = st.ptr;
        last = st.ptr;
      }
    } finally {
      trimStacks();
    }
    // get segment following last match (even if empty)
    out.push(subject.slice(last, st.end));
    return out;
  }

  /** `count` 0 is every match. */
  sub(repl: Replacement, text: string, count = 0, options?: CallOptions): string {
    return this.subx(repl, text, count, options)[0];
  }

  subn(repl: Replacement, text: string, count = 0, options?: CallOptions): [string, number] {
    return this.subx(repl, text, count, options);
  }

  private subx(repl: Replacement, text: string, limit: number, options: CallOptions | undefined): [string, number] {
    let filter: Replacement = repl;
    if (typeof repl === "string" && repl.includes("\\")) {
      // not a literal; hand it over to the template compiler (re._subx)
      const template = parseTemplate(repl, this);
      const only = template[1][0];
      if (template[0].length === 0 && template[1].length === 1 && only !== null && only !== undefined) {
        filter = only; // literal replacement
      } else {
        filter = (match: Match): string => expandTemplate(template, match);
      }
    }
    const st = this.state(text, options);
    const subject = st.subject;
    const out: unknown[] = [];
    let n = 0;
    let i = 0;
    while (!limit || n < limit) {
      st.reset();
      st.ptr = st.start;
      let found: boolean;
      try {
        found = sreSearch(st);
      } finally {
        trimStacks();
      }
      if (!found) break;
      const b = st.start;
      const e = st.ptr;
      if (i < b) out.push(subject.slice(i, b)); // get segment before this match
      if (typeof filter === "string") out.push(filter);
      else {
        // pass match object through filter
        const match = new Match(this, st);
        st.leave();
        const item: unknown = filter(match);
        st.enter();
        // Python drops None; undefined is the nearest thing a JavaScript callable returns by accident
        if (item !== null && item !== undefined) out.push(item);
      }
      i = e;
      n += 1;
      st.mustAdvance = st.ptr === st.start;
      st.start = st.ptr;
    }
    // get segment following last match
    if (i < st.end) out.push(subject.slice(i, st.end));
    // str.join's check, at the end as in Python: every callable has run by the time a bad item is reported
    for (let k = 0; k < out.length; k++) {
      const item = out[k];
      if (typeof item !== "string") {
        throw new ReTypeError(`sequence item ${k}: expected str instance, ${pyTypeName(item)} found`);
      }
    }
    return [out.join(""), n];
  }
}

/** state_getslice with empty=0. */
function stateSlice(st: State, group: number): string | null {
  const index = (group - 1) * 2;
  const a = st.marks[index] as number;
  const b = st.marks[index + 1] as number;
  if (index >= st.lastmark || a < 0 || b < 0) return null;
  if (a > b) throw new ReSystemError("The span of capturing group is wrong, please report a bug for the re module.");
  return st.subject.slice(a, b);
}

// ---------------------------------------------------------------------------------------------------------------
// Module functions

const MAXCACHE = 512;
const cache = new Map<string, Pattern>();

/** What CPython 3.11's `re` compiles and this engine refuses, by name, or null (the pattern compiles here, or
 *  is invalid for CPython too). Two things: `\N{NAME}` (PyReUnsupportedError's construct) and group nesting past
 *  MAX_NESTING (CPython's own limit depends on its stack, about 490 in a scorer). validate_cases reports a case
 *  entry that uses one, and the runner refuses the plan, so a check never reads "invalid regex" where Python
 *  scored it (docs/python-differences.md). */
export function refusedConstruct(pattern: string, flags = 0): string | null {
  try {
    compile(pattern, flags);
  } catch (exc) {
    if (exc instanceof PyReUnsupportedError) return exc.construct;
    if (exc instanceof ReRecursionError) return `groups nested more than ${MAX_NESTING} deep`;
  }
  return null;
}

/** `re.compile`. Throws PyReError (Python's re.error) on an invalid pattern, with CPython's message and
 *  position. */
export function compile(pattern: string | Pattern, flags = 0): Pattern {
  if (pattern instanceof Pattern) {
    if (flags) throw new ReValueError("cannot process flags argument with a compiled pattern");
    return pattern;
  }
  const key = `${flags}:${pattern}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const compiled = new Pattern(pattern, flags);
  if (cache.size >= MAXCACHE) {
    // drop the oldest item
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, compiled);
  return compiled;
}

/** `re.purge`. */
export function purge(): void {
  cache.clear();
}

export function search(pattern: string | Pattern, text: string, flags = 0, options?: CallOptions): Match | null {
  return compile(pattern, flags).search(text, options);
}

export function match(pattern: string | Pattern, text: string, flags = 0, options?: CallOptions): Match | null {
  return compile(pattern, flags).match(text, options);
}

export function fullmatch(pattern: string | Pattern, text: string, flags = 0, options?: CallOptions): Match | null {
  return compile(pattern, flags).fullmatch(text, options);
}

export function finditer(
  pattern: string | Pattern,
  text: string,
  flags = 0,
  options?: CallOptions,
): IterableIterator<Match> {
  return compile(pattern, flags).finditer(text, options);
}

export function findall(
  pattern: string | Pattern,
  text: string,
  flags = 0,
  options?: CallOptions,
): (string | string[])[] {
  return compile(pattern, flags).findall(text, options);
}

export function split(
  pattern: string | Pattern,
  text: string,
  maxsplit = 0,
  flags = 0,
  options?: CallOptions,
): (string | null)[] {
  return compile(pattern, flags).split(text, maxsplit, options);
}

export function sub(
  pattern: string | Pattern,
  repl: Replacement,
  text: string,
  count = 0,
  flags = 0,
  options?: CallOptions,
): string {
  return compile(pattern, flags).sub(repl, text, count, options);
}

export function subn(
  pattern: string | Pattern,
  repl: Replacement,
  text: string,
  count = 0,
  flags = 0,
  options?: CallOptions,
): [string, number] {
  return compile(pattern, flags).subn(repl, text, count, options);
}

const ESCAPE_CHARS = "()[]{}?*+-|^$\\.&~# \t\n\r\v\f";

/** `re.escape` (3.7+): a backslash before each of `()[]{}?*+-|^$\.&~#` and ASCII whitespace. */
export function escape(text: string): string {
  let out = "";
  for (const ch of text) out += ESCAPE_CHARS.includes(ch) ? `\\${ch}` : ch;
  return out;
}
