// Python 3.11 string semantics for the TypeScript port (docs/ts-port-handoff.md §2, §3; stage 0b): code points,
// Python's whitespace and line-boundary sets, repr(), casefold, code-point sorting, and the few stdlib text
// functions the scripts call (shlex.quote, html.escape, difflib, datetime's ISO and strftime/strptime formats).
// Proven against CPython 3.11.11 by tests-ts/pystr.test.ts (goldens from tests-ts/golden-gen/gen_pystr.py) and a
// local live fuzz.
//
// Unicode tables. Where Python asks its own Unicode 14.0 tables (isprintable for repr, isalpha, isdigit, lower,
// upper, casefold), this module asks Bun's ICU through \p{…} and toLowerCase/toUpperCase, masked by
// PY_UNASSIGNED (below): a code point CPython 3.11 calls unassigned is treated as Python treats it, so a character
// Unicode added after 14.0 is escaped by repr and left alone by the case mappings. What remains of the drift is a
// property change to an already-assigned character (docs/ts-port-handoff.md §4 item 5); the goldens check every
// code point and list what is excluded.
//
// Inventory: what scripts/*.py use, and where (surveyed 2026-12-07 on the umbrella branch).
//   !r and repr() in messages: 289 `!r`, 12 repr()   everywhere                         -> pyRepr, pyStr
//   len() / slices / [::-1] on text                  everywhere                           -> cpLen, cpSlice, cpAt
//   .strip() (no argument)          25 scripts (_common converse judge_run run_cases validate_cases ...)  -> strip
//   .lstrip()                       prelook_fix                                                          -> lstrip
//   .rstrip("/"), ("\n"), (os.sep), ()   _jaeger run_cases prelook_fix wait_run                          -> rstrip
//   .split() / .split(None, 1)      build_review_viewer converse judge_run run_cases sim_run wait_run    -> split
//   .split(sep[, 1])                "," "-" "." ":" ";" "\n" "\n\n" os.sep: cluster_failures converse
//                                   make_plan run_cases _sse sim_run sim_replay prelook_fix judge_run    -> split
//   .rsplit(sep, 1)                 "-" "." "/": _common run_cases run_history validate_cases           -> rsplit
//   .splitlines() / (True)          _common _jaeger candidate converse convert_suite normalize_trace
//                                   prelook_fix score_cost seal_record validate_cases wait_run      -> splitlines
//   .lower() / .upper()             build_review_viewer converse run_cases score_agreement rule_report
//                                                                                                -> lower, upper
//   .casefold()                     converse judge_run score_execution seal_record validate_cases   -> casefold
//   .isdigit() / .isalnum() / .isalpha()   _sse judge_run normalize_trace rule_report run_cases sim_replay
//                                                                                     -> isDigit, isAlnum, isAlpha
//   sorted() of str                 everywhere                                                      -> sortedStrs
//   unicodedata.normalize("NFC")    _common converse (and judge_run via _common.nfc)                      -> nfc
//   shlex.quote                     _common run_cases                                               -> shlexQuote
//   html.escape(quote=True)         build_review_viewer                                             -> htmlEscape
//   difflib.SequenceMatcher(a=, b=, autojunk=False).get_opcodes()   build_review_viewer   -> SequenceMatcher
//   difflib.unified_diff(old, new, "a/x", "b/x")   candidate                                       -> unifiedDiff
//   difflib.get_close_matches(key, keys, n=1)      make_plan                                  -> getCloseMatches
//   datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ" | "%Y%m%dT%H%M%SZ" | "%Y-%m-%d")
//                                   candidate judge_run make_plan pin_baseline prelook_fix run_cases
//                                   score_agreement sim_replay wait_run                    -> utcNow, strftime
//   datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ")   judge_run run_cases                            -> strptime
//   datetime.fromisoformat(text)    run_cases (--not-before)                                    -> fromisoformat
//   date.fromisoformat / .isoformat()   score_cost (price table as_of)     -> dateFromisoformat, isoformat
//   date/datetime .isoformat()      convert_suite (jsonable, YAML dates)                              -> isoformat
//   timedelta arithmetic, .replace(microsecond=0), .total_seconds()   run_cases wait_run
//                                                      -> addMicros, addSeconds, replaceMicrosecond, totalSeconds
//   open(path, encoding="utf-8").read() / .write()   _common.load_text / write_output and every reader
//                                                                       -> readText, writeText, decodeTextFile
//   .encode("utf-8") on hash paths (canonical_json, _replay_digest, sha256 of text)              -> utf8Encode
//   .decode("utf-8", errors="replace")   _jaeger _exec build_review_viewer run_cases             -> utf8Decode
//   textwrap: not used.

import { readFileSync, writeFileSync } from "node:fs";

import { PyDict, PyTuple, compareCodePoints, items, pyTypeName, tuple } from "./_pyjson.ts";
import { PyIndexError, PyUnicodeDecodeError, PyUnicodeEncodeError } from "./_pyexc.ts";
import {
  PyFloat,
  type PyFloatValue,
  PyTypeError,
  PyValueError,
  floatRepr,
  intStr,
  trueDiv,
  isOtherDigit,
  pyCasefoldOf,
  pyIsSpaceCode,
  pyPrintableCp,
  pyUnassigned,
  strRepr,
  unicodeDigitValue,
} from "./_pynum.ts";

export { PyTuple, compareCodePoints, pyUnassigned, strRepr, tuple };

// Python's exceptions live in _pyexc.ts; re-exported here, where they were first defined.
export { PyIndexError, PyUnicodeDecodeError, PyUnicodeEncodeError };

// ---------------------------------------------------------------------------------------------------------------
// Generated tables.


// ---------------------------------------------------------------------------------------------------------------
// Code points.

/** list(s): the code points, a lone surrogate being one. */
export function cpArray(s: string): string[] {
  return Array.from(s);
}

/** len(s). */
export function cpLen(s: string): number {
  let n = s.length;
  for (let i = 0; i + 1 < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n--;
        i++;
      }
    }
  }
  return n;
}

function hasSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdfff) return true;
  }
  return false;
}

/** s[i], negative i counting from the end. */
export function cpAt(s: string, i: number): string {
  const cps = hasSurrogate(s) ? cpArray(s) : null;
  const n = cps === null ? s.length : cps.length;
  const k = i < 0 ? i + n : i;
  if (k < 0 || k >= n) throw new PyIndexError("string index out of range");
  return cps === null ? (s[k] ?? "") : (cps[k] ?? "");
}

/** s[start:stop:step], with Python's clamping and negative indices. `null` is an omitted bound. */
export function cpSlice(s: string, start: number | null = null, stop: number | null = null, step = 1): string {
  if (step === 0) throw new PyValueError("slice step cannot be zero");
  const fast = !hasSurrogate(s);
  const cps = fast ? null : cpArray(s);
  const length = fast ? s.length : (cps?.length ?? 0);
  const adjust = (v: number | null, dflt: number): number => {
    if (v === null) return dflt;
    if (v < 0) {
      v += length;
      if (v < 0) v = step < 0 ? -1 : 0;
    } else if (v >= length) v = step < 0 ? length - 1 : length;
    return v;
  };
  const a = adjust(start, step < 0 ? length - 1 : 0);
  const b = adjust(stop, step < 0 ? -1 : length);
  if (step === 1) {
    if (b <= a) return "";
    return fast ? s.slice(a, b) : (cps ?? []).slice(a, b).join("");
  }
  const at = (i: number): string => (fast ? (s[i] ?? "") : (cps?.[i] ?? ""));
  let out = "";
  if (step > 0) for (let i = a; i < b; i += step) out += at(i);
  else for (let i = a; i > b; i += step) out += at(i);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Whitespace and lines: str.isspace() and str.splitlines() in CPython 3.11 (fixed sets, all in the BMP).

const isSpaceCode = pyIsSpaceCode;

function isLineBreak(c: number): boolean {
  return (c >= 0x0a && c <= 0x0d) || (c >= 0x1c && c <= 0x1e) || c === 0x85 || c === 0x2028 || c === 0x2029;
}

/** A single character's str.isspace(). */
export function isSpace(ch: string): boolean {
  return ch.length === 1 && isSpaceCode(ch.charCodeAt(0));
}

function stripWith(s: string, chars: string | null | undefined, left: boolean, right: boolean): string {
  if (chars === null || chars === undefined) {
    let i = 0;
    let j = s.length;
    if (left) while (i < j && isSpaceCode(s.charCodeAt(i))) i++;
    if (right) while (j > i && isSpaceCode(s.charCodeAt(j - 1))) j--;
    return s.slice(i, j);
  }
  const set = new Set(cpArray(chars));
  const cps = cpArray(s);
  let i = 0;
  let j = cps.length;
  if (left) while (i < j && set.has(cps[i] ?? "")) i++;
  if (right) while (j > i && set.has(cps[j - 1] ?? "")) j--;
  return cps.slice(i, j).join("");
}

/** str.strip([chars]). */
export function strip(s: string, chars?: string | null): string {
  return stripWith(s, chars, true, true);
}

/** str.lstrip([chars]). */
export function lstrip(s: string, chars?: string | null): string {
  return stripWith(s, chars, true, false);
}

/** str.rstrip([chars]). */
export function rstrip(s: string, chars?: string | null): string {
  return stripWith(s, chars, false, true);
}

/** str.split(sep=None, maxsplit=-1). */
export function split(s: string, sep: string | null = null, maxsplit = -1): string[] {
  let maxcount = maxsplit < 0 ? Number.MAX_SAFE_INTEGER : maxsplit;
  const out: string[] = [];
  if (sep === null) {
    const n = s.length;
    let i = 0;
    while (maxcount-- > 0) {
      while (i < n && isSpaceCode(s.charCodeAt(i))) i++;
      if (i === n) break;
      const j = i;
      i++;
      while (i < n && !isSpaceCode(s.charCodeAt(i))) i++;
      out.push(s.slice(j, i));
    }
    if (i < n) {
      while (i < n && isSpaceCode(s.charCodeAt(i))) i++;
      if (i !== n) out.push(s.slice(i));
    }
    return out;
  }
  if (sep === "") throw new PyValueError("empty separator");
  let i = 0;
  while (maxcount-- > 0) {
    const k = s.indexOf(sep, i);
    if (k < 0) break;
    out.push(s.slice(i, k));
    i = k + sep.length;
  }
  out.push(s.slice(i));
  return out;
}

/** str.rsplit(sep=None, maxsplit=-1). */
export function rsplit(s: string, sep: string | null = null, maxsplit = -1): string[] {
  let maxcount = maxsplit < 0 ? Number.MAX_SAFE_INTEGER : maxsplit;
  const out: string[] = [];
  if (sep === null) {
    let i = s.length - 1;
    while (maxcount-- > 0) {
      while (i >= 0 && isSpaceCode(s.charCodeAt(i))) i--;
      if (i < 0) break;
      const j = i;
      i--;
      while (i >= 0 && !isSpaceCode(s.charCodeAt(i))) i--;
      out.push(s.slice(i + 1, j + 1));
    }
    if (i >= 0) {
      while (i >= 0 && isSpaceCode(s.charCodeAt(i))) i--;
      if (i >= 0) out.push(s.slice(0, i + 1));
    }
    return out.reverse();
  }
  if (sep === "") throw new PyValueError("empty separator");
  let j = s.length;
  while (maxcount-- > 0) {
    if (j - sep.length < 0) break;
    const k = s.lastIndexOf(sep, j - sep.length);
    if (k < 0) break;
    out.push(s.slice(k + sep.length, j));
    j = k;
  }
  out.push(s.slice(0, j));
  return out.reverse();
}

/** str.splitlines(keepends=False). */
export function splitlines(s: string, keepends = false): string[] {
  const out: string[] = [];
  const n = s.length;
  let i = 0;
  while (i < n) {
    const j = i;
    while (i < n && !isLineBreak(s.charCodeAt(i))) i++;
    let eol = i;
    if (i < n) {
      if (s.charCodeAt(i) === 0x0d && i + 1 < n && s.charCodeAt(i + 1) === 0x0a) i += 2;
      else i++;
      if (keepends) eol = i;
    }
    out.push(s.slice(j, eol));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Case and character classes.

function hasUnassigned(s: string): boolean {
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x0378 && pyUnassigned(cp)) return true;
  }
  return false;
}

/** A character whose case CPython 3.11 leaves alone though ICU maps it: one Python does not know, or one whose
 * ICU mapping is to a character Python does not know (a case pair Unicode completed later: ƛ -> U+A7DC). */
function frozen(ch: string, f: (part: string) => string): boolean {
  return hasUnassigned(ch) || hasUnassigned(f(ch));
}

function mapCase(s: string, f: (part: string) => string): string {
  let ascii = true;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii) return f(s);
  // A frozen character keeps its case; the parts between are mapped as wholes (final sigma looks at context).
  let out = "";
  let part = "";
  for (const ch of s) {
    if ((ch.codePointAt(0) ?? 0) >= 0x80 && frozen(ch, f)) {
      out += f(part) + ch;
      part = "";
    } else part += ch;
  }
  return out + f(part);
}

/** str.lower(). */
export function lower(s: string): string {
  return mapCase(s, (x) => x.toLowerCase());
}

/** str.upper(). */
export function upper(s: string): string {
  return mapCase(s, (x) => x.toUpperCase());
}

/** The code points whose title case is not their upper case, in CPython 3.11's Unicode 14 tables (135), each with
 * its title case: `ß` is `Ss`, `ﬁ` `Fi`, `ǆ` `ǅ`. JavaScript has no title case. */
const TITLE_NOT_UPPER: ReadonlyMap<number, string> = new Map<number, string>([
  [0xDF, "Ss"], [0x1C4, "\u01c5"], [0x1C5, "\u01c5"], [0x1C6, "\u01c5"], [0x1C7, "\u01c8"], [0x1C8, "\u01c8"], [0x1C9, "\u01c8"], [0x1CA, "\u01cb"], [0x1CB, "\u01cb"], [0x1CC, "\u01cb"], [0x1F1, "\u01f2"], [0x1F2, "\u01f2"], [0x1F3, "\u01f2"], [0x587, "\u0535\u0582"], [0x10D0, "\u10d0"], [0x10D1, "\u10d1"], [0x10D2, "\u10d2"], [0x10D3, "\u10d3"], [0x10D4, "\u10d4"], [0x10D5, "\u10d5"], [0x10D6, "\u10d6"], [0x10D7, "\u10d7"], [0x10D8, "\u10d8"], [0x10D9, "\u10d9"], [0x10DA, "\u10da"], [0x10DB, "\u10db"], [0x10DC, "\u10dc"], [0x10DD, "\u10dd"], [0x10DE, "\u10de"], [0x10DF, "\u10df"], [0x10E0, "\u10e0"], [0x10E1, "\u10e1"], [0x10E2, "\u10e2"], [0x10E3, "\u10e3"], [0x10E4, "\u10e4"], [0x10E5, "\u10e5"], [0x10E6, "\u10e6"], [0x10E7, "\u10e7"], [0x10E8, "\u10e8"], [0x10E9, "\u10e9"], [0x10EA, "\u10ea"], [0x10EB, "\u10eb"], [0x10EC, "\u10ec"], [0x10ED, "\u10ed"], [0x10EE, "\u10ee"], [0x10EF, "\u10ef"], [0x10F0, "\u10f0"], [0x10F1, "\u10f1"], [0x10F2, "\u10f2"], [0x10F3, "\u10f3"], [0x10F4, "\u10f4"], [0x10F5, "\u10f5"], [0x10F6, "\u10f6"], [0x10F7, "\u10f7"], [0x10F8, "\u10f8"], [0x10F9, "\u10f9"], [0x10FA, "\u10fa"], [0x10FD, "\u10fd"], [0x10FE, "\u10fe"], [0x10FF, "\u10ff"], [0x1F80, "\u1f88"], [0x1F81, "\u1f89"], [0x1F82, "\u1f8a"], [0x1F83, "\u1f8b"], [0x1F84, "\u1f8c"], [0x1F85, "\u1f8d"], [0x1F86, "\u1f8e"], [0x1F87, "\u1f8f"], [0x1F88, "\u1f88"], [0x1F89, "\u1f89"], [0x1F8A, "\u1f8a"], [0x1F8B, "\u1f8b"], [0x1F8C, "\u1f8c"], [0x1F8D, "\u1f8d"], [0x1F8E, "\u1f8e"], [0x1F8F, "\u1f8f"], [0x1F90, "\u1f98"], [0x1F91, "\u1f99"], [0x1F92, "\u1f9a"], [0x1F93, "\u1f9b"], [0x1F94, "\u1f9c"], [0x1F95, "\u1f9d"], [0x1F96, "\u1f9e"], [0x1F97, "\u1f9f"], [0x1F98, "\u1f98"], [0x1F99, "\u1f99"], [0x1F9A, "\u1f9a"], [0x1F9B, "\u1f9b"], [0x1F9C, "\u1f9c"], [0x1F9D, "\u1f9d"], [0x1F9E, "\u1f9e"], [0x1F9F, "\u1f9f"], [0x1FA0, "\u1fa8"], [0x1FA1, "\u1fa9"], [0x1FA2, "\u1faa"], [0x1FA3, "\u1fab"], [0x1FA4, "\u1fac"], [0x1FA5, "\u1fad"], [0x1FA6, "\u1fae"], [0x1FA7, "\u1faf"], [0x1FA8, "\u1fa8"], [0x1FA9, "\u1fa9"], [0x1FAA, "\u1faa"], [0x1FAB, "\u1fab"], [0x1FAC, "\u1fac"], [0x1FAD, "\u1fad"], [0x1FAE, "\u1fae"], [0x1FAF, "\u1faf"], [0x1FB2, "\u1fba\u0345"], [0x1FB3, "\u1fbc"], [0x1FB4, "\u0386\u0345"], [0x1FB7, "\u0391\u0342\u0345"], [0x1FBC, "\u1fbc"], [0x1FC2, "\u1fca\u0345"], [0x1FC3, "\u1fcc"], [0x1FC4, "\u0389\u0345"], [0x1FC7, "\u0397\u0342\u0345"], [0x1FCC, "\u1fcc"], [0x1FF2, "\u1ffa\u0345"], [0x1FF3, "\u1ffc"], [0x1FF4, "\u038f\u0345"], [0x1FF7, "\u03a9\u0342\u0345"], [0x1FFC, "\u1ffc"], [0xFB00, "Ff"], [0xFB01, "Fi"], [0xFB02, "Fl"], [0xFB03, "Ffi"], [0xFB04, "Ffl"], [0xFB05, "St"], [0xFB06, "St"], [0xFB13, "\u0544\u0576"], [0xFB14, "\u0544\u0565"], [0xFB15, "\u0544\u056b"], [0xFB16, "\u054e\u0576"], [0xFB17, "\u0544\u056d"],
]);

/** One character's title case, as str.title() and str.capitalize() give a first letter. */
export function titleChar(ch: string): string {
  return TITLE_NOT_UPPER.get(ch.codePointAt(0) ?? 0) ?? upper(ch);
}

/** str.casefold(): full case folding, per character (no final-sigma context, unlike lower()). */
export function casefold(s: string): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    const fold = pyCasefoldOf(cp);
    if (fold !== undefined) out += fold;
    else if (cp < 0x80) out += cp >= 0x41 && cp <= 0x5a ? String.fromCharCode(cp + 32) : ch;
    else out += frozen(ch, (x) => x.toLowerCase()) ? ch : ch.toLowerCase();
  }
  return out;
}

const LETTER = /^\p{L}/u;
const NUMBER = /^\p{N}/u;

function everyCp(s: string, pred: (ch: string, cp: number) => boolean): boolean {
  if (s === "") return false;
  for (const ch of s) if (!pred(ch, ch.codePointAt(0) ?? 0)) return false;
  return true;
}

/** str.isalpha(). */
export function isAlpha(s: string): boolean {
  return everyCp(s, (ch, cp) => (cp < 0x80 ? (cp | 0x20) >= 0x61 && (cp | 0x20) <= 0x7a : LETTER.test(ch) && !pyUnassigned(cp)));
}

/** str.isdecimal(). */
export function isDecimal(s: string): boolean {
  return everyCp(s, (ch, cp) => (cp < 0x80 ? cp >= 0x30 && cp <= 0x39 : unicodeDigitValue(ch) !== undefined && !pyUnassigned(cp)));
}

/** str.isdigit(): decimal digits and the other digits (superscripts, circled digits, ...). */
export function isDigit(s: string): boolean {
  return everyCp(
    s,
    (ch, cp) => (cp < 0x80 ? cp >= 0x30 && cp <= 0x39 : (unicodeDigitValue(ch) !== undefined && !pyUnassigned(cp)) || isOtherDigit(cp)),
  );
}

/** str.isalnum(): every character alpha, decimal, digit or numeric, which is Unicode L or N. */
export function isAlnum(s: string): boolean {
  return everyCp(s, (ch, cp) => {
    if (cp < 0x80) return (cp >= 0x30 && cp <= 0x39) || ((cp | 0x20) >= 0x61 && (cp | 0x20) <= 0x7a);
    return (LETTER.test(ch) || NUMBER.test(ch)) && !pyUnassigned(cp);
  });
}

/** str.isspace(). */
export function isSpaceStr(s: string): boolean {
  if (s === "") return false;
  for (let i = 0; i < s.length; i++) if (!isSpaceCode(s.charCodeAt(i))) return false;
  return true;
}


/** str.isprintable() (true for ""). */
export function isPrintable(s: string): boolean {
  for (const ch of s) if (!pyPrintableCp(ch, ch.codePointAt(0) ?? 0)) return false;
  return true;
}

/** unicodedata.normalize("NFC", s) as CPython 3.11 computes it (Unicode 14.0). ICU's tables are newer, and a
 * character assigned after 14.0 can carry a combining class or a canonical composition there (measured on Bun
 * 1.4.3, ICU 78.1, Unicode 17: 76 such code points; unmasked, 130 single code points normalize differently). To
 * CPython such a code point is unassigned: combining class 0, no decomposition, no composition -- a starter
 * nothing composes with, so normalization never crosses it. So the text is normalized by ICU in the runs between
 * those code points, and the code points are kept as they are. tests-ts/common.test.ts checks this against
 * CPython for every code point. */
export function nfc(s: string): string {
  let out = "";
  let from = 0;
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i) as number;
    const width = cp > 0xffff ? 2 : 1;
    if (cp >= 0x0378 && pyUnassigned(cp)) {
      out += s.slice(from, i).normalize("NFC") + s.slice(i, i + width);
      from = i + width;
    }
    i += width;
  }
  return from === 0 ? s.normalize("NFC") : out + s.slice(from).normalize("NFC");
}

/** `needle in hay` by code point: a match that starts or ends inside a surrogate pair of `hay` is not one (a lone
 * surrogate in `needle` would otherwise match half of an astral character; `.includes` compares UTF-16 units). */
export function contains(hay: string, needle: string): boolean {
  const splits = (i: number): boolean => {
    if (i <= 0 || i >= hay.length) return false;
    const hi = hay.charCodeAt(i - 1);
    const lo = hay.charCodeAt(i);
    return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff;
  };
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    if (!splits(at) && !splits(at + needle.length)) return true;
  }
  return false;
}

/** sorted(strs): code-point order, stable. */
export function sortedStrs(xs: Iterable<string>): string[] {
  return [...xs].sort(compareCodePoints);
}

// ---------------------------------------------------------------------------------------------------------------
// repr() and str().


function isPlainObject(o: unknown): o is Record<string, unknown> {
  if (typeof o !== "object" || o === null) return false;
  const proto: unknown = Object.getPrototypeOf(o);
  return proto === Object.prototype || proto === null;
}

/** repr(x) for the values the scripts put in messages: str, int, float, bool, None, list, tuple, dict. */
export function pyRepr(x: unknown): string {
  if (typeof x === "string") return strRepr(x);
  if (x === null) return "None";
  if (x === true) return "True";
  if (x === false) return "False";
  if (typeof x === "bigint") return x.toString();
  if (typeof x === "number") return Number.isInteger(x) ? intStr(x) : floatRepr(x);
  if (x instanceof PyFloat) return floatRepr(x.value);
  if (Array.isArray(x)) return "[" + x.map(pyRepr).join(", ") + "]";
  if (x instanceof PyTuple) {
    return "(" + x.items.map(pyRepr).join(", ") + (x.items.length === 1 ? "," : "") + ")";
  }
  if (x instanceof PyDate && !(x instanceof PyDateTime)) return `datetime.date(${x.year}, ${x.month}, ${x.day})`;
  if (x instanceof PyDateTime) return dateTimeRepr(x);
  if (x instanceof Uint8Array) return bytesRepr(x);
  if (x instanceof PyDict || x instanceof Map) {
    const parts: string[] = [];
    for (const [k, v] of x as Map<unknown, unknown>) parts.push(pyRepr(k) + ": " + pyRepr(v));
    return "{" + parts.join(", ") + "}";
  }
  if (isPlainObject(x)) {
    // _pyjson's items() refuses an object JavaScript has reordered (an integer-like key).
    return "{" + items(x).map(([k, v]) => strRepr(k) + ": " + pyRepr(v)).join(", ") + "}";
  }
  throw new PyTypeError(`pyRepr: no Python repr for a ${pyTypeName(x)}`);
}

/** repr(datetime): trailing zero second and microsecond left out, the tzinfo a fixed-offset timezone. */
function dateTimeRepr(x: PyDateTime): string {
  const fields = [x.year, x.month, x.day, x.hour, x.minute];
  if (x.microsecond !== 0) fields.push(x.second, x.microsecond);
  else if (x.second !== 0) fields.push(x.second);
  let tz = "";
  if (x.utcoffset !== null) {
    tz = x.utcoffset === 0 ? ", tzinfo=datetime.timezone.utc" : `, tzinfo=datetime.timezone(${timedeltaRepr(x.utcoffset)})`;
  }
  return `datetime.datetime(${fields.join(", ")}${tz})`;
}

/** repr(bytes). */
function bytesRepr(bytes: Uint8Array): string {
  const quote = bytes.includes(0x27) && !bytes.includes(0x22) ? '"' : "'";
  let out = `b${quote}`;
  for (const b of bytes) {
    const ch = String.fromCharCode(b);
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (b === 0x09) out += "\\t";
    else if (b === 0x0a) out += "\\n";
    else if (b === 0x0d) out += "\\r";
    else if (b < 0x20 || b >= 0x7f) out += `\\x${b.toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return out + quote;
}

/** str(x): a str as it is, a date or datetime as str() gives it (isoformat, with a space in a datetime), anything
 * else as repr (which is str for every other type above). */
export function pyStr(x: unknown): string {
  if (typeof x === "string") return x;
  if (x instanceof PyDateTime) return isoformat(x, " ");
  if (x instanceof PyDate) return isoformat(x);
  return pyRepr(x);
}

// ---------------------------------------------------------------------------------------------------------------
// shlex.quote, html.escape.

function shellSafe(c: number): boolean {
  // [\w@%+=:,./-] with re.ASCII
  return (
    (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f || c === 0x40 ||
    c === 0x25 || c === 0x2b || c === 0x3d || c === 0x3a || c === 0x2c || c === 0x2e || c === 0x2f || c === 0x2d
  );
}

/** shlex.quote(s). */
export function shlexQuote(s: string): string {
  if (s === "") return "''";
  let safe = true;
  for (let i = 0; i < s.length; i++) {
    if (!shellSafe(s.charCodeAt(i))) {
      safe = false;
      break;
    }
  }
  if (safe) return s;
  return "'" + s.split("'").join("'\"'\"'") + "'";
}

/** html.escape(s, quote). */
export function htmlEscape(s: string, quote = true): string {
  let out = s.split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;");
  if (quote) out = out.split('"').join("&quot;").split("'").join("&#x27;");
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// datetime: the proleptic Gregorian calendar, a naive or fixed-offset datetime, and the formats the scripts use.

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DAYS_BEFORE_MONTH = [0, 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];

function isLeap(y: number): boolean {
  return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
}

function daysInMonth(y: number, m: number): number {
  return m === 2 && isLeap(y) ? 29 : (DAYS_IN_MONTH[m] ?? 0);
}

function daysBeforeYear(y: number): number {
  const z = y - 1;
  return z * 365 + Math.floor(z / 4) - Math.floor(z / 100) + Math.floor(z / 400);
}

/** datetime's toordinal(): 0001-01-01 is day 1. */
function ymdToOrd(y: number, m: number, d: number): number {
  return daysBeforeYear(y) + (DAYS_BEFORE_MONTH[m] ?? 0) + (m > 2 && isLeap(y) ? 1 : 0) + d;
}

/** fromordinal(), CPython's ord_to_ymd. */
function ordToYmd(n: number): [number, number, number] {
  n -= 1;
  const n400 = Math.floor(n / 146097);
  n -= n400 * 146097;
  const n100 = Math.floor(n / 36524);
  n -= n100 * 36524;
  const n4 = Math.floor(n / 1461);
  n -= n4 * 1461;
  const n1 = Math.floor(n / 365);
  n -= n1 * 365;
  let year = n400 * 400 + 1 + n100 * 100 + n4 * 4 + n1;
  if (n1 === 4 || n100 === 4) return [year - 1, 12, 31];
  const leap = n1 === 3 && (n4 !== 24 || n100 === 3);
  let month = (n + 50) >> 5;
  let preceding = (DAYS_BEFORE_MONTH[month] ?? 0) + (month > 2 && leap ? 1 : 0);
  if (preceding > n) {
    month -= 1;
    preceding -= (DAYS_IN_MONTH[month] ?? 0) + (month === 2 && leap ? 1 : 0);
  }
  year += 0;
  return [year, month, n - preceding + 1];
}

const EPOCH_ORD = 719163; // date(1970, 1, 1).toordinal()
const DAY_US = 86400000000n;

function checkDate(year: number, month: number, day: number): void {
  if (year < 1 || year > 9999) throw new PyValueError(`year ${year} is out of range`);
  if (month < 1 || month > 12) throw new PyValueError("month must be in 1..12");
  if (day < 1 || day > daysInMonth(year, month)) throw new PyValueError("day is out of range for month");
}

function checkTime(hour: number, minute: number, second: number, microsecond: number): void {
  if (hour < 0 || hour > 23) throw new PyValueError("hour must be in 0..23");
  if (minute < 0 || minute > 59) throw new PyValueError("minute must be in 0..59");
  if (second < 0 || second > 59) throw new PyValueError("second must be in 0..59");
  if (microsecond < 0 || microsecond > 999999) throw new PyValueError("microsecond must be in 0..999999");
}

/** repr(timedelta(microseconds=us)). */
export function timedeltaRepr(us: number): string {
  const dayUs = 86400000000;
  const days = Math.floor(us / dayUs);
  let rest = us - days * dayUs;
  const micro = rest % 1000000;
  rest = (rest - micro) / 1000000;
  const parts: string[] = [];
  if (days !== 0) parts.push(`days=${days}`);
  if (rest !== 0) parts.push(`seconds=${rest}`);
  if (micro !== 0) parts.push(`microseconds=${micro}`);
  return `datetime.timedelta(${parts.length === 0 ? "0" : parts.join(", ")})`;
}

function checkOffset(us: number): void {
  if (us <= -86400000000 || us >= 86400000000) {
    throw new PyValueError(
      "offset must be a timedelta strictly between -timedelta(hours=24) and timedelta(hours=24), " +
        `not ${timedeltaRepr(us)}.`,
    );
  }
}

/** datetime.date. */
export class PyDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly pyTypeName = "date";
  constructor(year: number, month: number, day: number) {
    checkDate(year, month, day);
    this.year = year;
    this.month = month;
    this.day = day;
  }
  /** A dict key: equal dates are one key, and a date is never equal to a datetime. */
  pyHashKey(): string {
    return `date(${isoformat(this)})`;
  }
}

/** datetime.datetime, naive (`utcoffset` null) or with a fixed offset in microseconds east of UTC. */
export class PyDateTime {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly microsecond: number;
  readonly utcoffset: number | null;
  constructor(
    year: number,
    month: number,
    day: number,
    hour = 0,
    minute = 0,
    second = 0,
    microsecond = 0,
    utcoffset: number | null = null,
  ) {
    checkDate(year, month, day);
    checkTime(hour, minute, second, microsecond);
    if (utcoffset !== null) checkOffset(utcoffset);
    this.year = year;
    this.month = month;
    this.day = day;
    this.hour = hour;
    this.minute = minute;
    this.second = second;
    this.microsecond = microsecond;
    this.utcoffset = utcoffset;
  }
  readonly pyTypeName = "datetime";
  /** A dict key: aware datetimes are equal when their UTC instants are, and never equal a naive one. */
  pyHashKey(): string {
    return this.utcoffset === null ? `datetime(${isoformat(this)})` : `datetime@${epochMicros(this)}`;
  }
}

/** Microseconds since 1970-01-01T00:00:00 of the wall time (naive), or of the UTC instant (aware). */
export function epochMicros(dt: PyDateTime): bigint {
  const days = BigInt(ymdToOrd(dt.year, dt.month, dt.day) - EPOCH_ORD);
  const us = BigInt(((dt.hour * 60 + dt.minute) * 60 + dt.second) * 1000000 + dt.microsecond);
  return days * DAY_US + us - BigInt(dt.utcoffset ?? 0);
}

/** The datetime `us` microseconds after the epoch, at `utcoffset` (null: naive). */
export function fromEpochMicros(us: bigint, utcoffset: number | null = 0): PyDateTime {
  const local = us + BigInt(utcoffset ?? 0);
  let days = local / DAY_US;
  let rest = local % DAY_US;
  if (rest < 0n) {
    rest += DAY_US;
    days -= 1n;
  }
  const ord = Number(days) + EPOCH_ORD;
  if (ord < 1 || ord > 3652059) throw new PyValueError("date value out of range");
  const [y, m, d] = ordToYmd(ord);
  const r = Number(rest);
  const micro = r % 1000000;
  const secs = (r - micro) / 1000000;
  return new PyDateTime(y, m, d, Math.floor(secs / 3600), Math.floor(secs / 60) % 60, secs % 60, micro, utcoffset);
}

/** datetime.now(timezone.utc), to the millisecond JavaScript's clock gives. */
export function utcNow(): PyDateTime {
  return fromEpochMicros(BigInt(Date.now()) * 1000n, 0);
}

/** dt + timedelta(microseconds=us). */
export function addMicros(dt: PyDateTime, us: bigint | number): PyDateTime {
  const offset = dt.utcoffset;
  const wall = epochMicros(dt) + BigInt(offset ?? 0) + BigInt(us);
  return fromEpochMicros(wall - BigInt(offset ?? 0), offset);
}

/** dt + timedelta(seconds=s), s rounded to whole microseconds half to even. */
export function addSeconds(dt: PyDateTime, s: number): PyDateTime {
  const whole = Math.trunc(s);
  const frac = s - whole;
  const fracUs = frac * 1e6;
  const f = Math.floor(fracUs);
  const d = fracUs - f;
  const us = d > 0.5 || (d === 0.5 && f % 2 !== 0) ? f + 1 : f;
  return addMicros(dt, BigInt(whole) * 1000000n + BigInt(us));
}

/** dt.replace(microsecond=0). */
export function replaceMicrosecond(dt: PyDateTime, microsecond = 0): PyDateTime {
  return new PyDateTime(dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second, microsecond, dt.utcoffset);
}

/** (a - b).total_seconds(). Both naive or both aware, as Python requires. */
export function totalSeconds(a: PyDateTime, b: PyDateTime): PyFloatValue {
  if ((a.utcoffset === null) !== (b.utcoffset === null)) {
    throw new PyTypeError("can't subtract offset-naive and offset-aware datetimes");
  }
  return trueDiv(epochMicros(a) - epochMicros(b), 1000000n);
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

/** dt.strftime(fmt) for %Y %m %d %H %M %S %%. %Y is four digits (glibc writes year 5 as "5", macOS as "0005";
 * no script reaches a year before 1000). */
export function strftime(dt: PyDateTime | PyDate, fmt: string): string {
  const time = dt instanceof PyDateTime ? dt : null;
  let out = "";
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i];
    if (c !== "%") {
      out += c;
      continue;
    }
    const d = fmt[++i] ?? "";
    switch (d) {
      case "Y":
        out += pad(dt.year, 4);
        break;
      case "m":
        out += pad(dt.month, 2);
        break;
      case "d":
        out += pad(dt.day, 2);
        break;
      case "H":
        out += pad(time?.hour ?? 0, 2);
        break;
      case "M":
        out += pad(time?.minute ?? 0, 2);
        break;
      case "S":
        out += pad(time?.second ?? 0, 2);
        break;
      case "%":
        out += "%";
        break;
      default:
        throw new PyValueError(`strftime: directive %${d} is not supported`);
    }
  }
  return out;
}

function formatOffset(off: number): string {
  let sign = "+";
  if (off < 0) {
    sign = "-";
    off = -off;
  }
  const us = off % 1000000;
  const total = (off - us) / 1000000;
  const hh = Math.floor(total / 3600);
  const mm = Math.floor(total / 60) % 60;
  const ss = total % 60;
  let out = `${sign}${pad(hh, 2)}:${pad(mm, 2)}`;
  if (ss !== 0 || us !== 0) {
    out += `:${pad(ss, 2)}`;
    if (us !== 0) out += `.${pad(us, 6)}`;
  }
  return out;
}

/** date.isoformat() / datetime.isoformat(). */
export function isoformat(dt: PyDateTime | PyDate, sep = "T"): string {
  const date = `${pad(dt.year, 4)}-${pad(dt.month, 2)}-${pad(dt.day, 2)}`;
  if (!(dt instanceof PyDateTime)) return date;
  let out = `${date}${sep}${pad(dt.hour, 2)}:${pad(dt.minute, 2)}:${pad(dt.second, 2)}`;
  if (dt.microsecond !== 0) out += `.${pad(dt.microsecond, 6)}`;
  if (dt.utcoffset !== null) out += formatOffset(dt.utcoffset);
  return out;
}

// strptime: _strptime's regex for each directive, matched with backtracking, IGNORECASE, Unicode \d.
type CharTest = (ch: string) => boolean;
const anyDigit: CharTest = (ch) => unicodeDigitValue(ch) !== undefined && !pyUnassigned(ch.codePointAt(0) ?? 0);
const oneOf = (chars: string): CharTest => (ch) => chars.includes(ch);
const DIRECTIVES: Record<string, CharTest[][]> = {
  d: [[oneOf("3"), oneOf("01")], [oneOf("12"), anyDigit], [oneOf("0"), oneOf("123456789")], [oneOf("123456789")], [oneOf(" "), oneOf("123456789")]],
  H: [[oneOf("2"), oneOf("0123")], [oneOf("01"), anyDigit], [anyDigit]],
  M: [[oneOf("012345"), anyDigit], [anyDigit]],
  S: [[oneOf("6"), oneOf("01")], [oneOf("012345"), anyDigit], [anyDigit]],
  m: [[oneOf("1"), oneOf("012")], [oneOf("0"), oneOf("123456789")], [oneOf("123456789")]],
  Y: [[anyDigit, anyDigit, anyDigit, anyDigit]],
};

type Token = { kind: "lit"; ch: string } | { kind: "space" } | { kind: "dir"; name: string };

function literalMatches(want: string, ch: string): boolean {
  if (want === ch) return true;
  const w = want.toLowerCase();
  if (w >= "a" && w <= "z" && w === ch.toLowerCase() && ch.length === 1 && ch.charCodeAt(0) < 0x80) return true;
  // re.IGNORECASE folds these two non-ASCII characters onto ASCII letters.
  return (w === "k" && ch === "K") || (w === "s" && ch === "ſ");
}

function digitsValue(chars: string[]): number {
  let v = 0;
  for (const ch of chars) v = v * 10 + (unicodeDigitValue(ch) ?? 0);
  return v;
}

/** datetime.strptime(text, fmt) for formats of %Y %m %d %H %M %S and literal characters: a naive datetime. */
export function strptime(text: string, fmt: string): PyDateTime {
  const tokens: Token[] = [];
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i] ?? "";
    if (c === "%") {
      const d = fmt[++i] ?? "";
      if (d === "%") tokens.push({ kind: "lit", ch: "%" });
      else if (d in DIRECTIVES) tokens.push({ kind: "dir", name: d });
      else throw new PyValueError(`strptime: directive %${d} is not supported`);
    } else if (isSpaceCode(c.charCodeAt(0))) {
      while (i + 1 < fmt.length && isSpaceCode(fmt.charCodeAt(i + 1))) i++;
      tokens.push({ kind: "space" });
    } else tokens.push({ kind: "lit", ch: c });
  }
  const chars = cpArray(text);
  const groups: Record<string, string[]> = {};
  const match = (t: number, pos: number): number => {
    const tok = tokens[t];
    if (tok === undefined) return pos;
    if (tok.kind === "lit") {
      return pos < chars.length && literalMatches(tok.ch, chars[pos] ?? "") ? match(t + 1, pos + 1) : -1;
    }
    if (tok.kind === "space") {
      let end = pos;
      while (end < chars.length && isSpace(chars[end] ?? "")) end++;
      // \s+ is greedy: try the longest run first.
      for (let e = end; e > pos; e--) {
        const r = match(t + 1, e);
        if (r >= 0) return r;
      }
      return -1;
    }
    for (const alt of DIRECTIVES[tok.name] ?? []) {
      if (pos + alt.length > chars.length) continue;
      let ok = true;
      for (let k = 0; k < alt.length; k++) {
        if (!(alt[k] ?? anyDigit)(chars[pos + k] ?? "")) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const r = match(t + 1, pos + alt.length);
      if (r >= 0) {
        groups[tok.name] = chars.slice(pos, pos + alt.length);
        return r;
      }
    }
    return -1;
  };
  const end = match(0, 0);
  if (end < 0) throw new PyValueError(`time data ${strRepr(text)} does not match format ${strRepr(fmt)}`);
  if (end !== chars.length) throw new PyValueError(`unconverted data remains: ${chars.slice(end).join("")}`);
  const value = (k: string, dflt: number): number => {
    const g = groups[k];
    return g === undefined ? dflt : digitsValue(g.filter((ch) => ch !== " "));
  };
  return new PyDateTime(value("Y", 1900), value("m", 1), value("d", 1), value("H", 0), value("M", 0), value("S", 0));
}

// ISO 8601 parsing lives below, after difflib (fromisoformat, dateFromisoformat).

// ---------------------------------------------------------------------------------------------------------------
// difflib: SequenceMatcher (no isjunk), unified_diff, get_close_matches; a port of CPython 3.11's difflib.py.

export type Opcode = [tag: "replace" | "delete" | "insert" | "equal", i1: number, i2: number, j1: number, j2: number];
type Match = [number, number, number];

/** difflib.SequenceMatcher(None, a, b, autojunk). Elements compare with ===; a str is given as cpArray(str). */
export class SequenceMatcher {
  a: readonly string[] = [];
  b: readonly string[] = [];
  readonly autojunk: boolean;
  private b2j = new Map<string, number[]>();
  private matchingBlocks: Match[] | null = null;
  private opcodes: Opcode[] | null = null;
  private fullbcount: Map<string, number> | null = null;

  constructor(a: readonly string[] = [], b: readonly string[] = [], autojunk = true) {
    this.autojunk = autojunk;
    this.setSeq1(a);
    this.setSeq2(b);
  }

  setSeq1(a: readonly string[]): void {
    if (a === this.a) return;
    this.a = a;
    this.matchingBlocks = null;
    this.opcodes = null;
  }

  setSeq2(b: readonly string[]): void {
    if (b === this.b) return;
    this.b = b;
    this.matchingBlocks = null;
    this.opcodes = null;
    this.fullbcount = null;
    this.chainB();
  }

  private chainB(): void {
    const b = this.b;
    const b2j = new Map<string, number[]>();
    b.forEach((elt, i) => {
      let idx = b2j.get(elt);
      if (idx === undefined) {
        idx = [];
        b2j.set(elt, idx);
      }
      idx.push(i);
    });
    const popular = new Set<string>();
    const n = b.length;
    if (this.autojunk && n >= 200) {
      const ntest = Math.floor(n / 100) + 1;
      for (const [elt, idxs] of b2j) if (idxs.length > ntest) popular.add(elt);
      for (const elt of popular) b2j.delete(elt);
    }
    this.b2j = b2j;
  }

  findLongestMatch(alo = 0, ahi?: number, blo = 0, bhi?: number): Match {
    const a = this.a;
    const b = this.b;
    const b2j = this.b2j;
    const hiA = ahi ?? a.length;
    const hiB = bhi ?? b.length;
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map<number, number>();
    const nothing: number[] = [];
    for (let i = alo; i < hiA; i++) {
      const newj2len = new Map<number, number>();
      for (const j of b2j.get(a[i] ?? "") ?? nothing) {
        if (j < blo) continue;
        if (j >= hiB) break;
        const k = (j2len.get(j - 1) ?? 0) + 1;
        newj2len.set(j, k);
        if (k > bestsize) {
          besti = i - k + 1;
          bestj = j - k + 1;
          bestsize = k;
        }
      }
      j2len = newj2len;
    }
    // No isjunk, so bjunk is empty: only the two "not junk" extensions can move the match.
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      besti -= 1;
      bestj -= 1;
      bestsize += 1;
    }
    while (besti + bestsize < hiA && bestj + bestsize < hiB && a[besti + bestsize] === b[bestj + bestsize]) {
      bestsize += 1;
    }
    return [besti, bestj, bestsize];
  }

  getMatchingBlocks(): Match[] {
    if (this.matchingBlocks !== null) return this.matchingBlocks;
    const la = this.a.length;
    const lb = this.b.length;
    const queue: [number, number, number, number][] = [[0, la, 0, lb]];
    const blocks: Match[] = [];
    while (queue.length > 0) {
      const [alo, ahi, blo, bhi] = queue.pop() ?? [0, 0, 0, 0];
      const x = this.findLongestMatch(alo, ahi, blo, bhi);
      const [i, j, k] = x;
      if (k) {
        blocks.push(x);
        if (alo < i && blo < j) queue.push([alo, i, blo, j]);
        if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
      }
    }
    blocks.sort((p, q) => p[0] - q[0] || p[1] - q[1] || p[2] - q[2]);
    let i1 = 0;
    let j1 = 0;
    let k1 = 0;
    const nonAdjacent: Match[] = [];
    for (const [i2, j2, k2] of blocks) {
      if (i1 + k1 === i2 && j1 + k1 === j2) k1 += k2;
      else {
        if (k1) nonAdjacent.push([i1, j1, k1]);
        i1 = i2;
        j1 = j2;
        k1 = k2;
      }
    }
    if (k1) nonAdjacent.push([i1, j1, k1]);
    nonAdjacent.push([la, lb, 0]);
    this.matchingBlocks = nonAdjacent;
    return nonAdjacent;
  }

  getOpcodes(): Opcode[] {
    if (this.opcodes !== null) return this.opcodes;
    let i = 0;
    let j = 0;
    const answer: Opcode[] = [];
    for (const [ai, bj, size] of this.getMatchingBlocks()) {
      let tag: Opcode[0] | "" = "";
      if (i < ai && j < bj) tag = "replace";
      else if (i < ai) tag = "delete";
      else if (j < bj) tag = "insert";
      if (tag) answer.push([tag, i, ai, j, bj]);
      i = ai + size;
      j = bj + size;
      if (size) answer.push(["equal", ai, i, bj, j]);
    }
    this.opcodes = answer;
    return answer;
  }

  getGroupedOpcodes(n = 3): Opcode[][] {
    let codes: Opcode[] = this.getOpcodes().map((c) => [...c] as Opcode);
    if (codes.length === 0) codes = [["equal", 0, 1, 0, 1]];
    const first = codes[0];
    if (first !== undefined && first[0] === "equal") {
      const [tag, i1, i2, j1, j2] = first;
      codes[0] = [tag, Math.max(i1, i2 - n), i2, Math.max(j1, j2 - n), j2];
    }
    const last = codes[codes.length - 1];
    if (last !== undefined && last[0] === "equal") {
      const [tag, i1, i2, j1, j2] = last;
      codes[codes.length - 1] = [tag, i1, Math.min(i2, i1 + n), j1, Math.min(j2, j1 + n)];
    }
    const nn = n + n;
    const groups: Opcode[][] = [];
    let group: Opcode[] = [];
    for (const code of codes) {
      let [tag, i1, i2, j1, j2] = code;
      if (tag === "equal" && i2 - i1 > nn) {
        group.push([tag, i1, Math.min(i2, i1 + n), j1, Math.min(j2, j1 + n)]);
        groups.push(group);
        group = [];
        i1 = Math.max(i1, i2 - n);
        j1 = Math.max(j1, j2 - n);
      }
      group.push([tag, i1, i2, j1, j2]);
    }
    if (group.length > 0 && !(group.length === 1 && group[0]?.[0] === "equal")) groups.push(group);
    return groups;
  }

  ratio(): number {
    let matches = 0;
    for (const m of this.getMatchingBlocks()) matches += m[2];
    return calculateRatio(matches, this.a.length + this.b.length);
  }

  quickRatio(): number {
    if (this.fullbcount === null) {
      const full = new Map<string, number>();
      for (const elt of this.b) full.set(elt, (full.get(elt) ?? 0) + 1);
      this.fullbcount = full;
    }
    const fullbcount = this.fullbcount;
    const avail = new Map<string, number>();
    let matches = 0;
    for (const elt of this.a) {
      const numb = avail.has(elt) ? (avail.get(elt) ?? 0) : (fullbcount.get(elt) ?? 0);
      avail.set(elt, numb - 1);
      if (numb > 0) matches += 1;
    }
    return calculateRatio(matches, this.a.length + this.b.length);
  }

  realQuickRatio(): number {
    const la = this.a.length;
    const lb = this.b.length;
    return calculateRatio(Math.min(la, lb), la + lb);
  }
}

function calculateRatio(matches: number, length: number): number {
  return length ? (2.0 * matches) / length : 1.0;
}

function formatRangeUnified(start: number, stop: number): string {
  let beginning = start + 1;
  const length = stop - start;
  if (length === 1) return `${beginning}`;
  if (!length) beginning -= 1;
  return `${beginning},${length}`;
}

/** list(difflib.unified_diff(a, b, fromfile, tofile, fromfiledate, tofiledate, n, lineterm)). */
export function unifiedDiff(
  a: readonly string[],
  b: readonly string[],
  fromfile = "",
  tofile = "",
  fromfiledate = "",
  tofiledate = "",
  n = 3,
  lineterm = "\n",
): string[] {
  const out: string[] = [];
  let started = false;
  for (const group of new SequenceMatcher(a, b).getGroupedOpcodes(n)) {
    if (!started) {
      started = true;
      const fromdate = fromfiledate ? `\t${fromfiledate}` : "";
      const todate = tofiledate ? `\t${tofiledate}` : "";
      out.push(`--- ${fromfile}${fromdate}${lineterm}`);
      out.push(`+++ ${tofile}${todate}${lineterm}`);
    }
    const first = group[0];
    const last = group[group.length - 1];
    if (first === undefined || last === undefined) continue;
    out.push(`@@ -${formatRangeUnified(first[1], last[2])} +${formatRangeUnified(first[3], last[4])} @@${lineterm}`);
    for (const [tag, i1, i2, j1, j2] of group) {
      if (tag === "equal") {
        for (const line of a.slice(i1, i2)) out.push(" " + line);
        continue;
      }
      if (tag === "replace" || tag === "delete") for (const line of a.slice(i1, i2)) out.push("-" + line);
      if (tag === "replace" || tag === "insert") for (const line of b.slice(j1, j2)) out.push("+" + line);
    }
  }
  return out;
}

/** difflib.get_close_matches(word, possibilities, n, cutoff). */
export function getCloseMatches(word: string, possibilities: Iterable<string>, n = 3, cutoff = 0.6): string[] {
  if (!(n > 0)) throw new PyValueError(`n must be > 0: ${pyRepr(n)}`);
  if (!(cutoff >= 0.0 && cutoff <= 1.0)) throw new PyValueError(`cutoff must be in [0.0, 1.0]: ${pyRepr(cutoff)}`);
  const result: [number, string][] = [];
  const s = new SequenceMatcher();
  s.setSeq2(cpArray(word));
  for (const x of possibilities) {
    s.setSeq1(cpArray(x));
    if (s.realQuickRatio() >= cutoff && s.quickRatio() >= cutoff && s.ratio() >= cutoff) result.push([s.ratio(), x]);
  }
  // heapq.nlargest(n, result): the largest (score, x) tuples, largest first.
  result.sort((p, q) => (p[0] !== q[0] ? q[0] - p[0] : compareCodePoints(q[1], p[1])));
  return result.slice(0, n).map(([, x]) => x);
}

// ---------------------------------------------------------------------------------------------------------------
// datetime.fromisoformat / date.fromisoformat (CPython 3.11's C implementation).

// The C code works on the string's UTF-8 bytes, NUL-terminated, and reads past an end it was given until a
// non-digit stops it; so does this port (a read past the buffer is the terminating 0).

class Bytes {
  readonly b: Uint8Array;
  constructor(b: Uint8Array) {
    this.b = b;
  }
  at(i: number): number {
    return i >= 0 && i < this.b.length ? (this.b[i] ?? 0) : 0;
  }
}

function isDigitByte(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

/** parse_digits: [value, next position], or null on a non-digit. */
function parseDigits(s: Bytes, p: number, n: number, start = 0): [number, number] | null {
  let v = start;
  for (let i = 0; i < n; i++) {
    const t = s.at(p++) - 0x30;
    if (t < 0 || t > 9) return null;
    v = v * 10 + t;
  }
  return [v, p];
}

// The ISO-week path runs the C calendar code on a year 0 too (its assert is compiled out), with C's truncating
// division and remainder, and reports what comes out of it. These are those functions with C arithmetic.
const cdiv = (a: number, b: number): number => Math.trunc(a / b);
const crem = (a: number, b: number): number => a - cdiv(a, b) * b;

function cYmdToOrd(y: number, m: number, d: number): number {
  const z = y - 1;
  const before = z * 365 + cdiv(z, 4) - cdiv(z, 100) + cdiv(z, 400);
  return before + (DAYS_BEFORE_MONTH[m] ?? 0) + (m > 2 && isLeap(y) ? 1 : 0) + d;
}

function weekday(y: number, m: number, d: number): number {
  return crem(cYmdToOrd(y, m, d) + 6, 7);
}

function isoWeek1Monday(year: number): number {
  const firstDay = cYmdToOrd(year, 1, 1);
  const firstWeekday = crem(firstDay + 6, 7);
  let week1Monday = firstDay - firstWeekday;
  if (firstWeekday > 3) week1Monday += 7;
  return week1Monday;
}

/** CPython's ord_to_ymd with C arithmetic. Past its domain (ordinal < 1) the month can leave 1..12, which
 * new_datetime then reports; a table read out of bounds there counts as 0. */
function cOrdToYmd(ordinal: number): [number, number, number] {
  ordinal -= 1;
  const n400 = cdiv(ordinal, 146097);
  let n = crem(ordinal, 146097);
  let year = n400 * 400 + 1;
  const n100 = cdiv(n, 36524);
  n = crem(n, 36524);
  const n4 = cdiv(n, 1461);
  n = crem(n, 1461);
  const n1 = cdiv(n, 365);
  n = crem(n, 365);
  year += n100 * 100 + n4 * 4 + n1;
  if (n1 === 4 || n100 === 4) return [year - 1, 12, 31];
  const leap = n1 === 3 && (n4 !== 24 || n100 === 3);
  let month = (n + 50) >> 5;
  let preceding = (DAYS_BEFORE_MONTH[month] ?? 0) + (month > 2 && leap ? 1 : 0);
  if (preceding > n) {
    month -= 1;
    preceding -= month >= 1 && month <= 12 ? daysInMonth(year, month) : 0;
  }
  return [year, month, n - preceding + 1];
}

/** parse_isoformat_date: [rv, year, month, day]. */
function parseIsoDate(s: Bytes, base: number, len: number): [number, number, number, number] {
  let p = base;
  const y = parseDigits(s, p, 4);
  if (y === null) return [-1, 0, 0, 0];
  let year = y[0];
  p = y[1];
  const usesSeparator = s.at(p) === 0x2d;
  if (usesSeparator) p++;
  if (s.at(p) === 0x57) {
    p++;
    const w = parseDigits(s, p, 2);
    if (w === null) return [-3, 0, 0, 0];
    const isoWeek = w[0];
    p = w[1];
    let isoDay: number;
    if (p - base < len) {
      if (usesSeparator && s.at(p++) !== 0x2d) return [-2, 0, 0, 0];
      const d = parseDigits(s, p, 1);
      if (d === null) return [-4, 0, 0, 0];
      isoDay = d[0];
    } else isoDay = 1;
    if (isoWeek <= 0 || isoWeek >= 53) {
      let outOfRange = true;
      if (isoWeek === 53) {
        const first = weekday(year, 1, 1);
        if (first === 3 || (first === 2 && isLeap(year))) outOfRange = false;
      }
      if (outOfRange) return [-5, 0, 0, 0];
    }
    if (isoDay <= 0 || isoDay >= 8) return [-6, 0, 0, 0];
    const [yy, mm, dd] = cOrdToYmd(isoWeek1Monday(year) + (isoWeek - 1) * 7 + isoDay - 1);
    return [0, yy, mm, dd];
  }
  const m = parseDigits(s, p, 2);
  if (m === null) return [-1, 0, 0, 0];
  p = m[1];
  if (usesSeparator && s.at(p++) !== 0x2d) return [-2, 0, 0, 0];
  const d = parseDigits(s, p, 2);
  if (d === null) return [-1, 0, 0, 0];
  year += 0;
  return [0, year, m[0], d[0]];
}

/** parse_hh_mm_ss_ff: [rv, hour, minute, second, microsecond]. */
function parseHhMmSsFf(s: Bytes, start: number, end: number): [number, number, number, number, number] {
  const vals = [0, 0, 0];
  let us = 0;
  let p = start;
  let hasSeparator = true;
  let broke = false;
  for (let i = 0; i < 3; i++) {
    const r = parseDigits(s, p, 2);
    if (r === null) return [-3, 0, 0, 0, 0];
    vals[i] = r[0];
    p = r[1];
    const c = s.at(p++);
    if (i === 0) hasSeparator = c === 0x3a;
    if (p >= end) return [c !== 0 ? 1 : 0, vals[0] ?? 0, vals[1] ?? 0, vals[2] ?? 0, 0];
    else if (hasSeparator && c === 0x3a) continue;
    else if (c === 0x2e || c === 0x2c) {
      broke = true;
      break;
    } else if (!hasSeparator) --p;
    else return [-4, 0, 0, 0, 0];
  }
  void broke;
  const lenRemains = end - p;
  const toParse = lenRemains >= 6 ? 6 : lenRemains;
  const f = parseDigits(s, p, toParse);
  if (f === null) return [-3, 0, 0, 0, 0];
  us = f[0];
  p = f[1];
  const correction = [100000, 10000, 1000, 100, 10];
  // toParse 0 indexes correction[-1] in C, which multiplies a 0: the result is 0 either way.
  if (toParse < 6) us *= toParse >= 1 ? (correction[toParse - 1] ?? 1) : 0;
  while (isDigitByte(s.at(p))) ++p;
  return [s.at(p) !== 0 ? 1 : 0, vals[0] ?? 0, vals[1] ?? 0, vals[2] ?? 0, us];
}

/** parse_isoformat_time: [rv, hour, minute, second, us, tzoffset seconds, tz microseconds]. */
function parseIsoTime(s: Bytes, start: number, len: number): number[] {
  const end = start + len;
  let tz = start;
  do {
    const c = s.at(tz);
    if (c === 0x5a || c === 0x2b || c === 0x2d) break;
  } while (++tz < end);
  const t = parseHhMmSsFf(s, start, tz);
  const [rv0, hour, minute, second, us] = t;
  if (rv0 < 0) return [rv0];
  if (tz === end) return rv0 === 1 ? [-5] : [0, hour, minute, second, us, 0, 0];
  if (s.at(tz) === 0x5a) return s.at(tz + 1) !== 0 ? [-5] : [1, hour, minute, second, us, 0, 0];
  const sign = s.at(tz) === 0x2d ? -1 : 1;
  const z = parseHhMmSsFf(s, tz + 1, end);
  const off = sign * (z[1] * 3600 + z[2] * 60 + z[3]);
  return z[0] !== 0 ? [-5] : [1, hour, minute, second, us, off, sign * z[4]];
}

function findSeparator(s: Bytes, len: number): number {
  if (len === 7) return 7;
  if (s.at(4) === 0x2d) {
    if (s.at(5) === 0x57) {
      if (len < 8) return -1;
      if (len > 8 && s.at(8) === 0x2d) {
        if (len === 9) return -1;
        if (len > 10 && isDigitByte(s.at(10))) return 8;
        return 10;
      }
      return 8;
    }
    return 10;
  }
  if (s.at(4) === 0x57) {
    let idx = 7;
    for (; idx < len; ++idx) if (!isDigitByte(s.at(idx))) break;
    if (idx < 9) return idx;
    return idx % 2 === 0 ? 7 : 8;
  }
  return 8;
}

const utf8 = new TextEncoder();

/** UTF-8 bytes, or null where Python's encoder would refuse (a lone surrogate). */
function utf8Strict(text: string): Uint8Array | null {
  return text.isWellFormed() ? utf8.encode(text) : null;
}

function invalid(text: string): PyValueError {
  return new PyValueError(`Invalid isoformat string: ${strRepr(text)}`);
}

/** datetime.fromisoformat(text), CPython 3.11's C implementation. */
export function fromisoformat(text: string): PyDateTime {
  // _sanitize_isoformat_str: too short is invalid; a surrogate at a separator position becomes 'T'.
  const cps = cpArray(text);
  if (cps.length < 7) throw invalid(text);
  let clean = text;
  for (const pos of [7, 8, 10]) {
    if (pos > cps.length) break;
    const cp = (cps[pos] ?? "").codePointAt(0) ?? 0;
    if (cp >= 0xd800 && cp <= 0xdfff) {
      clean = [...cps.slice(0, pos), "T", ...cps.slice(pos + 1)].join("");
      break;
    }
  }
  const bytes = utf8Strict(clean);
  if (bytes === null) throw invalid(text);
  const s = new Bytes(bytes);
  let len = bytes.length;
  const sepLoc = findSeparator(s, len);
  let [rv, year, month, day] = parseIsoDate(s, 0, sepLoc < 0 ? Number.MAX_SAFE_INTEGER : sepLoc);
  let hour = 0;
  let minute = 0;
  let second = 0;
  let us = 0;
  let tzoffset = 0;
  let tzusec = 0;
  if (!rv && len > sepLoc) {
    let p = sepLoc;
    const c = s.at(p);
    if ((c & 0x80) === 0) p += 1;
    else if ((c & 0xf0) === 0xe0) p += 3;
    else if ((c & 0xf0) === 0xf0) p += 4;
    else p += 2;
    len -= p;
    const t = parseIsoTime(s, p, len);
    rv = t[0] ?? -3;
    if (rv >= 0) [, hour = 0, minute = 0, second = 0, us = 0, tzoffset = 0, tzusec = 0] = t;
  }
  if (rv < 0) throw invalid(text);
  let offset: number | null = null;
  if (rv === 1) offset = tzoffset === 0 ? 0 : tzoffset * 1000000 + tzusec;
  // tzinfo_from_isoformat_results runs before new_datetime, so a bad offset is reported before a bad date.
  if (offset !== null) checkOffset(offset);
  return new PyDateTime(year, month, day, hour, minute, second, us, offset);
}

/** date.fromisoformat(text), CPython 3.11's C implementation. */
export function dateFromisoformat(text: string): PyDate {
  const bytes = utf8Strict(text);
  if (bytes === null) throw invalid(text);
  const len = bytes.length;
  const [rv, year, month, day] =
    len === 7 || len === 8 || len === 10 ? parseIsoDate(new Bytes(bytes), 0, len) : [-1, 0, 0, 0];
  if (rv < 0) throw invalid(text);
  return new PyDate(year, month, day);
}

// ---------------------------------------------------------------------------------------------------------------
// UTF-8 as Python's codec does it: strict by default, a BOM kept as U+FEFF (TextDecoder and Bun.file().text()
// drop it, and json.loads then raises "Unexpected UTF-8 BOM" in Python and not in JavaScript), a lone surrogate
// refused on encode (TextEncoder writes U+FFFD, so "\ud800" and "�" would hash alike).

const isCont = (b: number | undefined): boolean => b !== undefined && b >= 0x80 && b <= 0xbf;

/** The first error CPython's UTF-8 decoder (stringlib utf8_decode) reports: [start, end, reason], or null. */
function firstUtf8Error(b: Uint8Array): [number, number, string] | null {
  const end = b.length;
  let s = 0;
  while (s < end) {
    const ch = b[s] ?? 0;
    if (ch < 0x80) {
      s++;
      continue;
    }
    const left = end - s;
    const c2 = b[s + 1];
    const c3 = b[s + 2];
    const c4 = b[s + 3];
    let code: number; // 0 incomplete, 1 invalid start, 2..4 invalid continuation at s+1..s+3, -1 fine
    let len = 0;
    if (ch < 0xc2) code = 1;
    else if (ch < 0xe0) {
      if (left < 2) code = 0;
      else if (!isCont(c2)) code = 2;
      else [code, len] = [-1, 2];
    } else if (ch < 0xf0) {
      const bad2 = !isCont(c2) || ((c2 ?? 0) < 0xa0 ? ch === 0xe0 : ch === 0xed);
      if (left < 3) code = left < 2 ? 0 : bad2 ? 2 : 0;
      else if (bad2) code = 2;
      else if (!isCont(c3)) code = 3;
      else [code, len] = [-1, 3];
    } else if (ch < 0xf5) {
      const bad2 = !isCont(c2) || ((c2 ?? 0) < 0x90 ? ch === 0xf0 : ch === 0xf4);
      if (left < 4) {
        if (left < 2) code = 0;
        else if (bad2) code = 2;
        else if (left === 3 && !isCont(c3)) code = 3;
        else code = 0;
      } else if (bad2) code = 2;
      else if (!isCont(c3)) code = 3;
      else if (!isCont(c4)) code = 4;
      else [code, len] = [-1, 4];
    } else code = 1;
    if (code === -1) {
      s += len;
      continue;
    }
    if (code === 0) return [s, end, "unexpected end of data"];
    if (code === 1) return [s, s + 1, "invalid start byte"];
    return [s, s + code - 1, "invalid continuation byte"];
  }
  return null;
}

const looseDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** bytes.decode("utf-8", errors): "strict" raises UnicodeDecodeError worded as Python's; "replace" puts one
 * U+FFFD for each invalid sequence, as Python does. A leading BOM is kept, as Python keeps it. */
export function utf8Decode(bytes: Uint8Array, errors: "strict" | "replace" = "strict"): string {
  if (errors === "strict") {
    const err = firstUtf8Error(bytes);
    if (err !== null) {
      const [start, end, reason] = err;
      const where =
        end - start === 1
          ? `byte 0x${(bytes[start] ?? 0).toString(16).padStart(2, "0")} in position ${start}`
          : `bytes in position ${start}-${end - 1}`;
      throw new PyUnicodeDecodeError(`'utf-8' codec can't decode ${where}: ${reason}`);
    }
  }
  return looseDecoder.decode(bytes);
}

/** str.encode("utf-8"): a lone surrogate raises UnicodeEncodeError worded as Python's (a run of them is one
 * error, positions in code points). */
export function utf8Encode(s: string): Uint8Array {
  if (!s.isWellFormed()) {
    const cps = cpArray(s);
    const isSur = (ch: string | undefined): boolean => {
      const cp = ch?.codePointAt(0) ?? 0;
      return cp >= 0xd800 && cp <= 0xdfff;
    };
    const start = cps.findIndex((ch) => isSur(ch));
    let end = start + 1;
    while (end < cps.length && isSur(cps[end])) end++;
    const what =
      end - start === 1
        ? `character '\\u${((cps[start] ?? "").codePointAt(0) ?? 0).toString(16)}' in position ${start}`
        : `characters in position ${start}-${end - 1}`;
    throw new PyUnicodeEncodeError(`'utf-8' codec can't encode ${what}: surrogates not allowed`);
  }
  return new TextEncoder().encode(s);
}

/** Python's universal newlines: "\r\n" and a lone "\r" become "\n". */
export function universalNewlines(text: string): string {
  return text.indexOf("\r") < 0 ? text : text.split("\r\n").join("\n").split("\r").join("\n");
}

/** What open(path, encoding="utf-8").read() gives for these bytes: strict UTF-8, BOM kept, and universal
 * newlines ("\r\n" and a lone "\r" become "\n"). */
export function decodeTextFile(bytes: Uint8Array): string {
  return universalNewlines(utf8Decode(bytes, "strict"));
}

/** open(path, encoding="utf-8").read(). OS errors are Node's (an allowed divergence: their wording). */
export function readText(path: string): string {
  return decodeTextFile(readFileSync(path));
}

/** open(path, "w", encoding="utf-8").write(text), no newline translation (POSIX). */
export function writeText(path: string, text: string): void {
  writeFileSync(path, utf8Encode(text));
}
