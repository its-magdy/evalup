// Python 3.11's json module for the TypeScript port (docs/ts-port-handoff.md §2, §3; stage 0b): `loads` and `dumps`
// byte-identical to CPython for everything the scripts read and write. Proven against CPython 3.11.11 by
// tests-ts/pyjson.test.ts (goldens from tests-ts/golden-gen/gen_pyjson.py) and a local live fuzz
// (tests-ts/golden-gen/fuzz_pyjson.py).
//
// The value model (shared with _pynum and _pystr):
//   null / boolean / string     None / bool / str
//   number                      int when integral, float otherwise (NaN and ±inf are floats)
//   bigint                      int past ±(2^53−1), as the parser gives it
//   PyFloat                     a float whose value is integral (`1.0`, `1e3`, `-0.0`): the parser's choice for
//                               such a lexeme, and the porter's (`float(x)`) for a computed one
//   JsonValue[]                 list (and tuple)
//   PyDict                      dict
//
// Key order: a PyDict, a Map subclass. A JSON object becomes a Map because a Map keeps every key in insertion
// order and keeps Python's rules for it: assigning an existing key keeps its place, deleting and re-adding moves
// it to the end, a duplicate key in the text keeps the first place and the last value. A plain object would put
// integer-like keys ("10", "2") first, and would let `__proto__` in a document reach the prototype; recording
// the order beside a plain object breaks silently the first time code assigns a key directly. With a Map the
// type checker stops `doc.key` and `Object.keys(doc)` is empty, so a slip shows at once. Read through `get`,
// `keys`, `values`, `items`, `has`, `set` below (or the Map methods); `dumps` also accepts a plain object literal,
// but throws on one with an integer-like key, whose order JavaScript has already lost.
//
// Inventory: what scripts/*.py use, and where (surveyed 2026-12-07 on the umbrella branch).
//   json.loads / json.load        _common _exec _history _sse build_review_viewer converse convert_suite gate
//                                 judge_run normalize_trace pin_baseline run_cases score_answer seal_record
//                                 sim_replay wait_run                                                 -> loads
//   json.loads(parse_constant=)   _common.loads_strict (refuses NaN/Infinity)                 -> parseConstant
//   JSONDecoder(parse_constant=).raw_decode(text, i)   judge_run (the judge's reply)              -> rawDecode
//   str(JSONDecodeError), the int digit limit's ValueError, RecursionError   _common _history run_cases
//                                 score_answer                       -> JSONDecodeError, PyRecursionError
//   json.dumps(x)                 compact default separators: _common candidate convert_suite detect_loops
//                                 gate judge_run normalize_trace run_cases score_* seal_record sim_replay
//                                 stats validate_cases wait_run write_artifact
//   indent=2                      33 calls (artifacts, every pretty report)
//   ensure_ascii=False            34 calls; ensure_ascii=True (the default) everywhere else
//   sort_keys=True                9 calls: build_review_viewer detect_loops prelook_fix run_cases run_history
//                                 score_execution _common
//   separators=(",", ":")         2 calls, with sort_keys and ensure_ascii=False: run_cases.canonical_json
//                                 (plan_sha256, case sha256) and _common._replay_digest
//   allow_nan=False               build_review_viewer, convert_suite
//   default=                      convert_suite (jsonable: dates -> isoformat), run_cases (str, repr)
//   json.dump(x, fh, ...)         sim_replay: the same text as dumps, no trailing newline. Every other file
//                                 write is dumps(...) + "\n" by the caller; nothing here adds a newline.

import {
  PyFloat,
  PyTypeError,
  PyValueError,
  float,
  floatRepr,
  intStr,
  isFloat,
  isInt,
  isNumber,
  toNumber,
} from "./_pynum.ts";

export { PyFloat, PyTypeError, PyValueError, float, isFloat, isInt, isNumber, toNumber };

export type JsonValue = null | boolean | number | bigint | string | PyFloat | JsonValue[] | PyDict;

/** A Python dict: a Map with Python's ordering rules (see the header). */
export class PyDict<V = JsonValue> extends Map<string, V> {}

// ---------------------------------------------------------------------------------------------------------------
// Dict helpers. Each takes a PyDict; `keys`/`items`/`values` also take a plain object without integer-like keys.

type DictLike<V> = PyDict<V> | Map<string, V> | Record<string, V>;

function plainEntries<V>(obj: Record<string, V>): [string, V][] {
  const out: [string, V][] = [];
  // Object.keys is safe here only because no key is integer-like (checked): then it is insertion order.
  for (const k of Object.keys(obj)) {
    if (isArrayIndex(k)) {
      throw new PyTypeError(
        `a plain object with the integer-like key "${k}" has lost its insertion order; build a PyDict`,
      );
    }
    out.push([k, obj[k] as V]);
  }
  return out;
}

function entriesOf<V>(d: DictLike<V>): [string, V][] {
  if (d instanceof Map) return [...d.entries()];
  return plainEntries(d);
}

/** dict.keys(), in insertion order. */
export function keys<V>(d: DictLike<V>): string[] {
  return entriesOf(d).map(([k]) => k);
}

/** dict.values(), in insertion order. */
export function values<V>(d: DictLike<V>): V[] {
  return entriesOf(d).map(([, v]) => v);
}

/** dict.items(), in insertion order. */
export function items<V>(d: DictLike<V>): [string, V][] {
  return entriesOf(d);
}

/** dict.get(key, default): `dflt` (None unless given) when the key is absent. */
export function get<V, D = null>(d: PyDict<V> | Map<string, V>, key: string, dflt?: D): V | D {
  if (d.has(key)) return d.get(key) as V;
  return (dflt === undefined ? null : dflt) as D;
}

/** `key in dict`. */
export function has<V>(d: PyDict<V> | Map<string, V>, key: string): boolean {
  return d.has(key);
}

/** dict[key] = value: an existing key keeps its place. */
export function set<V>(d: PyDict<V> | Map<string, V>, key: string, value: V): void {
  d.set(key, value);
}

/** A PyDict from a plain object literal (no integer-like keys) or from [key, value] pairs. */
export function pyDict<V = JsonValue>(src: Record<string, V> | Iterable<readonly [string, V]>): PyDict<V> {
  const d = new PyDict<V>();
  if (Symbol.iterator in src) {
    for (const [k, v] of src) d.set(k, v);
    return d;
  }
  for (const [k, v] of plainEntries(src)) d.set(k, v);
  return d;
}

/** isinstance(x, dict) for a parsed value. */
export function isDict(x: unknown): x is PyDict {
  return x instanceof PyDict;
}

/** isinstance(x, list) for a parsed value. */
export function isList(x: unknown): x is JsonValue[] {
  return Array.isArray(x);
}

/** isinstance(x, str). */
export function isStr(x: unknown): x is string {
  return typeof x === "string";
}

/** isinstance(x, bool). */
export function isBool(x: unknown): x is boolean {
  return typeof x === "boolean";
}

function isArrayIndex(k: string): boolean {
  // What JavaScript orders first in a plain object: a canonical array index, 0 .. 2^32 − 2.
  if (k.length === 0 || k.length > 10) return false;
  if (k === "0") return true;
  const c0 = k.charCodeAt(0);
  if (c0 < 49 || c0 > 57) return false;
  for (let i = 1; i < k.length; i++) {
    const c = k.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return Number(k) <= 4294967294;
}

// ---------------------------------------------------------------------------------------------------------------
// Python's == on JSON values.

function numEq(a: number | bigint | PyFloat | boolean, b: number | bigint | PyFloat | boolean): boolean {
  const x = typeof a === "boolean" ? (a ? 1 : 0) : a instanceof PyFloat ? a.value : a;
  const y = typeof b === "boolean" ? (b ? 1 : 0) : b instanceof PyFloat ? b.value : b;
  if (typeof x === "bigint" && typeof y === "bigint") return x === y;
  if (typeof x === "number" && typeof y === "number") return x === y;
  // int vs float compares exactly, as Python does.
  const big = typeof x === "bigint" ? x : (y as bigint);
  const num = typeof x === "number" ? x : (y as number);
  return Number.isInteger(num) && BigInt(num) === big;
}

function isNumLike(x: unknown): x is number | bigint | PyFloat | boolean {
  return typeof x === "number" || typeof x === "bigint" || typeof x === "boolean" || x instanceof PyFloat;
}

/** Python's `a == b` for JSON values: 1 == 1.0 == True, dicts ignore order, lists compare items by identity
 * first (so a NaN parsed from JSON, one shared object in Python, equals itself inside a list but not alone). */
export function pyEq(a: unknown, b: unknown): boolean {
  if (isNumLike(a) && isNumLike(b)) return numEq(a, b);
  if (typeof a === "string" || typeof b === "string") return a === b;
  if (a === null || b === null) return a === b;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const x: unknown = a[i];
      const y: unknown = b[i];
      if (!(sameIdentity(x, y) || pyEq(x, y))) return false;
    }
    return true;
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [k, x] of a as Map<unknown, unknown>) {
      if (!(b as Map<unknown, unknown>).has(k)) return false;
      const y = (b as Map<unknown, unknown>).get(k);
      if (!(sameIdentity(x, y) || pyEq(x, y))) return false;
    }
    return true;
  }
  return false;
}

function sameIdentity(x: unknown, y: unknown): boolean {
  if (typeof x === "number" && typeof y === "number") return Number.isNaN(x) && Number.isNaN(y);
  return typeof x === "object" && x !== null && x === y;
}

// ---------------------------------------------------------------------------------------------------------------
// Errors.

/** json.JSONDecodeError. `message` is str(exc); `pos`, `lineno`, `colno` count code points, as Python does. */
export class JSONDecodeError extends PyValueError {
  override name = "JSONDecodeError";
  readonly msg: string;
  readonly doc: string;
  readonly pos: number;
  readonly lineno: number;
  readonly colno: number;
  constructor(msg: string, doc: string, unitPos: number) {
    const pos = codePointIndex(doc, unitPos);
    let lineno = 1;
    let lastNl = -1;
    for (let i = 0; i < unitPos; i++) {
      if (doc.charCodeAt(i) === 10) {
        lineno++;
        lastNl = i;
      }
    }
    const colno = lastNl < 0 ? pos + 1 : pos - codePointIndex(doc, lastNl);
    super(`${msg}: line ${lineno} column ${colno} (char ${pos})`);
    this.msg = msg;
    this.doc = doc;
    this.pos = pos;
    this.lineno = lineno;
    this.colno = colno;
  }
}

/** RecursionError from nesting past the limit (see `maxDepth`). */
export class PyRecursionError extends Error {
  override name = "RecursionError";
}

function codePointIndex(s: string, unitIndex: number): number {
  let n = unitIndex;
  for (let i = 1; i < unitIndex; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xdc00 && c <= 0xdfff) {
      const p = s.charCodeAt(i - 1);
      if (p >= 0xd800 && p <= 0xdbff) n--;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------------------------------------------
// The parser: CPython's Modules/_json.c scanner (scan_once_unicode, scanstring_unicode, _match_number_unicode,
// _parse_object_unicode, _parse_array_unicode), step for step, on UTF-16 units. Every syntax character is ASCII,
// so each test the C code makes on a code point gives the same answer on the unit; positions are turned into
// code points only for an error message.

export type ParseConstant = (name: "NaN" | "Infinity" | "-Infinity") => JsonValue;

export interface LoadsOptions {
  /** json.loads(parse_constant=): called for NaN, Infinity, -Infinity; may throw to refuse them. */
  parseConstant?: ParseConstant;
  /** Nesting at which RecursionError is raised. Python's limit is its recursion limit (1000) less the frames
   * already on the stack when json.loads is called, so it varies by call site: 995 containers parse at module
   * level, 992 from a script's main() -> load_json -> loads_strict. Default 992. */
  maxDepth?: number;
}

const INT_MAX_STR_DIGITS = 4300;
const MAX_SAFE = 9007199254740991;

class StopIteration {
  readonly idx: number;
  constructor(idx: number) {
    this.idx = idx;
  }
}

function defaultConstant(name: "NaN" | "Infinity" | "-Infinity"): JsonValue {
  return name === "NaN" ? NaN : name === "Infinity" ? Infinity : -Infinity;
}

function isWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function hexValue(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
}

class Scanner {
  readonly s: string;
  readonly len: number;
  readonly parseConstant: ParseConstant;
  readonly maxDepth: number;
  depth = 0;

  constructor(s: string, opts: LoadsOptions) {
    this.s = s;
    this.len = s.length;
    this.parseConstant = opts.parseConstant ?? defaultConstant;
    this.maxDepth = opts.maxDepth ?? 992;
  }

  err(msg: string, pos: number): JSONDecodeError {
    return new JSONDecodeError(msg, this.s, pos);
  }

  scanString(endIn: number): [string, number] {
    const s = this.s;
    const len = this.len;
    const begin = endIn - 1;
    let end = endIn;
    let out = "";
    for (;;) {
      let next = end;
      let c = 0;
      for (; next < len; next++) {
        c = s.charCodeAt(next);
        if (c === 34 || c === 92) break;
        if (c <= 0x1f) throw this.err("Invalid control character at", next);
      }
      if (next >= len) throw this.err("Unterminated string starting at", begin);
      if (next !== end) out += s.slice(end, next);
      next++;
      if (c === 34) {
        end = next;
        break;
      }
      if (next === len) throw this.err("Unterminated string starting at", begin);
      c = s.charCodeAt(next);
      if (c !== 117) {
        end = next + 1;
        switch (c) {
          case 34:
            out += '"';
            break;
          case 92:
            out += "\\";
            break;
          case 47:
            out += "/";
            break;
          case 98:
            out += "\b";
            break;
          case 102:
            out += "\f";
            break;
          case 110:
            out += "\n";
            break;
          case 114:
            out += "\r";
            break;
          case 116:
            out += "\t";
            break;
          default:
            throw this.err("Invalid \\escape", end - 2);
        }
      } else {
        c = 0;
        next++;
        end = next + 4;
        if (end >= len) throw this.err("Invalid \\uXXXX escape", next - 1);
        for (; next < end; next++) {
          const d = hexValue(s.charCodeAt(next));
          if (d < 0) throw this.err("Invalid \\uXXXX escape", end - 5);
          c = (c << 4) | d;
        }
        if (c >= 0xd800 && c <= 0xdbff && end + 6 < len && s.charCodeAt(next++) === 92 && s.charCodeAt(next++) === 117) {
          let c2 = 0;
          end += 6;
          for (; next < end; next++) {
            const d = hexValue(s.charCodeAt(next));
            if (d < 0) throw this.err("Invalid \\uXXXX escape", end - 5);
            c2 = (c2 << 4) | d;
          }
          if (c2 >= 0xdc00 && c2 <= 0xdfff) {
            out += String.fromCharCode(c, c2);
            continue;
          }
          end -= 6;
        }
        out += String.fromCharCode(c);
      }
    }
    return [out, end];
  }

  scanOnce(idx: number): [JsonValue, number] {
    const s = this.s;
    const len = this.len;
    if (idx >= len) throw new StopIteration(idx);
    switch (s.charCodeAt(idx)) {
      case 34:
        return this.scanString(idx + 1);
      case 123:
        return this.nested(idx, "object");
      case 91:
        return this.nested(idx, "array");
      case 110:
        if (idx + 3 < len && s.startsWith("ull", idx + 1)) return [null, idx + 4];
        break;
      case 116:
        if (idx + 3 < len && s.startsWith("rue", idx + 1)) return [true, idx + 4];
        break;
      case 102:
        if (idx + 4 < len && s.startsWith("alse", idx + 1)) return [false, idx + 5];
        break;
      case 78:
        if (idx + 2 < len && s.startsWith("aN", idx + 1)) return [this.parseConstant("NaN"), idx + 3];
        break;
      case 73:
        if (idx + 7 < len && s.startsWith("nfinity", idx + 1)) return [this.parseConstant("Infinity"), idx + 8];
        break;
      case 45:
        if (idx + 8 < len && s.startsWith("Infinity", idx + 1)) return [this.parseConstant("-Infinity"), idx + 9];
        break;
      default:
        break;
    }
    return this.matchNumber(idx);
  }

  nested(idx: number, kind: "object" | "array"): [JsonValue, number] {
    if (this.depth >= this.maxDepth) {
      throw new PyRecursionError(`maximum recursion depth exceeded while decoding a JSON ${kind} from a unicode string`);
    }
    this.depth++;
    try {
      return kind === "object" ? this.parseObject(idx + 1) : this.parseArray(idx + 1);
    } finally {
      this.depth--;
    }
  }

  matchNumber(start: number): [JsonValue, number] {
    const s = this.s;
    const endIdx = this.len - 1;
    let idx = start;
    let isFloatLexeme = false;
    if (s.charCodeAt(idx) === 45) {
      idx++;
      if (idx > endIdx) throw new StopIteration(start);
    }
    const c = s.charCodeAt(idx);
    if (c >= 49 && c <= 57) {
      idx++;
      while (idx <= endIdx && isDigit(s.charCodeAt(idx))) idx++;
    } else if (c === 48) {
      idx++;
    } else {
      throw new StopIteration(start);
    }
    if (idx < endIdx && s.charCodeAt(idx) === 46 && isDigit(s.charCodeAt(idx + 1))) {
      isFloatLexeme = true;
      idx += 2;
      while (idx <= endIdx && isDigit(s.charCodeAt(idx))) idx++;
    }
    if (idx < endIdx && (s.charCodeAt(idx) === 101 || s.charCodeAt(idx) === 69)) {
      const eStart = idx;
      idx++;
      if (idx < endIdx && (s.charCodeAt(idx) === 45 || s.charCodeAt(idx) === 43)) idx++;
      while (idx <= endIdx && isDigit(s.charCodeAt(idx))) idx++;
      if (isDigit(s.charCodeAt(idx - 1))) isFloatLexeme = true;
      else idx = eStart;
    }
    const lexeme = s.slice(start, idx);
    if (isFloatLexeme) {
      const v = Number(lexeme);
      return [Number.isInteger(v) ? new PyFloat(v) : v, idx];
    }
    const digits = lexeme.charCodeAt(0) === 45 ? lexeme.length - 1 : lexeme.length;
    if (digits > INT_MAX_STR_DIGITS) {
      throw new PyValueError(
        `Exceeds the limit (${INT_MAX_STR_DIGITS} digits) for integer string conversion: value has ${digits} ` +
          "digits; use sys.set_int_max_str_digits() to increase the limit",
      );
    }
    if (digits <= 15) {
      const v = Number(lexeme);
      return [v === 0 ? 0 : v, idx];
    }
    const big = BigInt(lexeme);
    if (big >= -BigInt(MAX_SAFE) && big <= BigInt(MAX_SAFE)) return [Number(big), idx];
    return [big, idx];
  }

  skipWs(idx: number): number {
    while (idx < this.len && isWs(this.s.charCodeAt(idx))) idx++;
    return idx;
  }

  parseObject(start: number): [JsonValue, number] {
    const s = this.s;
    const endIdx = this.len - 1;
    const out = new PyDict();
    let idx = this.skipWs(start);
    if (idx > endIdx || s.charCodeAt(idx) !== 125) {
      for (;;) {
        if (idx > endIdx || s.charCodeAt(idx) !== 34) {
          throw this.err("Expecting property name enclosed in double quotes", idx);
        }
        const [key, afterKey] = this.scanString(idx + 1);
        idx = this.skipWs(afterKey);
        if (idx > endIdx || s.charCodeAt(idx) !== 58) throw this.err("Expecting ':' delimiter", idx);
        idx = this.skipWs(idx + 1);
        const [val, afterVal] = this.scanOnce(idx);
        out.set(key, val);
        idx = this.skipWs(afterVal);
        if (idx <= endIdx && s.charCodeAt(idx) === 125) break;
        if (idx > endIdx || s.charCodeAt(idx) !== 44) throw this.err("Expecting ',' delimiter", idx);
        idx = this.skipWs(idx + 1);
      }
    }
    return [out, idx + 1];
  }

  parseArray(start: number): [JsonValue, number] {
    const s = this.s;
    const endIdx = this.len - 1;
    const out: JsonValue[] = [];
    let idx = this.skipWs(start);
    if (idx > endIdx || s.charCodeAt(idx) !== 93) {
      for (;;) {
        const [val, afterVal] = this.scanOnce(idx);
        out.push(val);
        idx = this.skipWs(afterVal);
        if (idx <= endIdx && s.charCodeAt(idx) === 93) break;
        if (idx > endIdx || s.charCodeAt(idx) !== 44) throw this.err("Expecting ',' delimiter", idx);
        idx = this.skipWs(idx + 1);
      }
    }
    return [out, idx + 1];
  }
}

/** JSONDecoder(parse_constant=...).raw_decode(text, idx). Indices are UTF-16 units (what String.indexOf gives),
 * not Python's code points; the error message still counts code points. */
export function rawDecode(text: string, idx = 0, opts: LoadsOptions = {}): [JsonValue, number] {
  const sc = new Scanner(text, opts);
  try {
    return sc.scanOnce(idx);
  } catch (e) {
    if (e instanceof StopIteration) throw new JSONDecodeError("Expecting value", text, e.idx);
    throw e;
  }
}

/** json.loads(text). Raises JSONDecodeError, PyValueError (the int digit limit), PyRecursionError, or whatever
 * `parseConstant` throws. */
export function loads(text: string, opts: LoadsOptions = {}): JsonValue {
  if (text.charCodeAt(0) === 0xfeff) {
    throw new JSONDecodeError("Unexpected UTF-8 BOM (decode using utf-8-sig)", text, 0);
  }
  const sc = new Scanner(text, opts);
  let obj: JsonValue;
  let end: number;
  try {
    [obj, end] = sc.scanOnce(sc.skipWs(0));
  } catch (e) {
    if (e instanceof StopIteration) throw new JSONDecodeError("Expecting value", text, e.idx);
    throw e;
  }
  end = sc.skipWs(end);
  if (end !== text.length) throw new JSONDecodeError("Extra data", text, end);
  return obj;
}

// ---------------------------------------------------------------------------------------------------------------
// The writer: json.dumps (c_make_encoder, and _make_iterencode for indent; their output is the same).

export interface DumpsOptions {
  /** json.dumps(indent=N). */
  indent?: number | null;
  sortKeys?: boolean;
  /** (item_separator, key_separator). Default (", ", ": "), or (",", ": ") with an indent. */
  separators?: readonly [string, string];
  /** Default true, as Python's. */
  ensureAscii?: boolean;
  /** Default true, as Python's. */
  allowNan?: boolean;
  /** json.dumps(default=): called for a value with no JSON form; its result is encoded in its place. */
  default?: (o: unknown) => unknown;
}

const NEEDS_ESCAPE_ASCII = /[^\x20-\x21\x23-\x5b\x5d-\x7e]/;
const NEEDS_ESCAPE_UNICODE = /[\x00-\x1f\x22\x5c]/;

function escapeUnit(c: number): string {
  switch (c) {
    case 34:
      return '\\"';
    case 92:
      return "\\\\";
    case 10:
      return "\\n";
    case 13:
      return "\\r";
    case 9:
      return "\\t";
    case 8:
      return "\\b";
    case 12:
      return "\\f";
    default:
      return "\\u" + c.toString(16).padStart(4, "0");
  }
}

/** The JSON string literal for `s`, as json.dumps writes it. */
export function encodeString(s: string, ensureAscii = true): string {
  if (!(ensureAscii ? NEEDS_ESCAPE_ASCII : NEEDS_ESCAPE_UNICODE).test(s)) return '"' + s + '"';
  let out = '"';
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const plain = ensureAscii ? c >= 0x20 && c <= 0x7e && c !== 34 && c !== 92 : c >= 0x20 && c !== 34 && c !== 92;
    if (plain) continue;
    if (i > from) out += s.slice(from, i);
    out += escapeUnit(c);
    from = i + 1;
  }
  if (from < s.length) out += s.slice(from);
  return out + '"';
}

function encodeFloat(v: number, allowNan: boolean, pyEncoder: boolean): string {
  if (Number.isFinite(v)) return floatRepr(v);
  // The C encoder (indent=None) and the pure-Python one (_make_iterencode, used with an indent) word this apart.
  if (!allowNan) {
    throw new PyValueError("Out of range float values are not JSON compliant" + (pyEncoder ? ": " + floatRepr(v) : ""));
  }
  return Number.isNaN(v) ? "NaN" : v > 0 ? "Infinity" : "-Infinity";
}

function encodeInt(v: number | bigint): string {
  const text = intStr(v);
  const digits = text.charCodeAt(0) === 45 ? text.length - 1 : text.length;
  if (digits > INT_MAX_STR_DIGITS) {
    throw new PyValueError(
      `Exceeds the limit (${INT_MAX_STR_DIGITS} digits) for integer string conversion; use ` +
        "sys.set_int_max_str_digits() to increase the limit",
    );
  }
  return text;
}

function typeName(o: unknown): string {
  if (o === undefined) return "undefined";
  if (typeof o === "object" && o !== null) {
    const ctor = (o as { constructor?: { name?: unknown } }).constructor;
    if (ctor !== undefined && typeof ctor.name === "string") return ctor.name;
    return "object";
  }
  return typeof o;
}

function isPlainObject(o: unknown): o is Record<string, unknown> {
  if (typeof o !== "object" || o === null) return false;
  const proto: unknown = Object.getPrototypeOf(o);
  return proto === Object.prototype || proto === null;
}

type KeyKind = { rank: 0; v: number | bigint } | { rank: 1; v: string };

function sortKey(k: unknown): KeyKind {
  if (typeof k === "string") return { rank: 1, v: k };
  if (typeof k === "boolean") return { rank: 0, v: k ? 1 : 0 };
  if (typeof k === "number" || typeof k === "bigint") return { rank: 0, v: k };
  if (k instanceof PyFloat) return { rank: 0, v: k.value };
  throw new PyTypeError(`'<' not supported between instances of '${typeName(k)}' and 'str'`);
}

/** Python's `<` on dict keys, for sort_keys: str by code point, numbers by value, anything else TypeError. */
function compareKeys(a: unknown, b: unknown): number {
  const x = sortKey(a);
  const y = sortKey(b);
  if (x.rank === 1 && y.rank === 1) return compareCodePoints(x.v, y.v);
  if (x.rank === 0 && y.rank === 0) {
    const p = x.v;
    const q = y.v;
    if (typeof p === "bigint" || typeof q === "bigint") {
      // Exact comparison of an int with a float, as Python does.
      if (typeof p === "number" && !Number.isInteger(p)) return p < Number(q) ? -1 : 1;
      if (typeof q === "number" && !Number.isInteger(q)) return Number(p) < q ? -1 : 1;
      const bp = BigInt(p);
      const bq = BigInt(q);
      return bp < bq ? -1 : bp > bq ? 1 : 0;
    }
    return p < q ? -1 : p > q ? 1 : 0;
  }
  const left = x.rank === 1 ? "str" : "int";
  const right = y.rank === 1 ? "str" : "int";
  throw new PyTypeError(`'<' not supported between instances of '${left}' and '${right}'`);
}

/** Code-point order of two strings (Python's str <), not UTF-16 order. */
export function compareCodePoints(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let k = 0;
  while (k < n && a.charCodeAt(k) === b.charCodeAt(k)) k++;
  if (k === n) return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
  // The first differing unit may be the second half of a pair whose first half both share: start one back then,
  // and compare whole code points (a lone surrogate is its own code point, as in Python).
  let i = k > 0 && (a.charCodeAt(k - 1) & 0xfc00) === 0xd800 ? k - 1 : k;
  let j = i;
  while (i < a.length && j < b.length) {
    const x = a.codePointAt(i) ?? 0;
    const y = b.codePointAt(j) ?? 0;
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  return i < a.length ? 1 : j < b.length ? -1 : 0;
}

class Encoder {
  readonly indent: number | null;
  readonly itemSep: string;
  readonly keySep: string;
  readonly sortKeys: boolean;
  readonly ensureAscii: boolean;
  readonly allowNan: boolean;
  readonly dflt: ((o: unknown) => unknown) | undefined;
  readonly markers = new Set<object>();
  readonly parts: string[] = [];

  constructor(opts: DumpsOptions) {
    this.indent = opts.indent ?? null;
    const seps = opts.separators ?? (this.indent === null ? [", ", ": "] : [",", ": "]);
    this.itemSep = seps[0];
    this.keySep = seps[1];
    this.sortKeys = opts.sortKeys ?? false;
    this.ensureAscii = opts.ensureAscii ?? true;
    this.allowNan = opts.allowNan ?? true;
    this.dflt = opts.default;
  }

  keyString(k: unknown): string {
    if (typeof k === "string") return k;
    if (k instanceof PyFloat) return encodeFloat(k.value, this.allowNan, this.indent !== null);
    if (typeof k === "number") return Number.isInteger(k) ? encodeInt(k) : encodeFloat(k, this.allowNan, this.indent !== null);
    if (k === true) return "true";
    if (k === false) return "false";
    if (k === null) return "null";
    if (typeof k === "bigint") return encodeInt(k);
    throw new PyTypeError(`keys must be str, int, float, bool or None, not ${typeName(k)}`);
  }

  enter(o: object): void {
    if (this.markers.has(o)) throw new PyValueError("Circular reference detected");
    this.markers.add(o);
  }

  encode(o: unknown, level: number): void {
    const p = this.parts;
    if (o === null) p.push("null");
    else if (o === true) p.push("true");
    else if (o === false) p.push("false");
    else if (typeof o === "string") p.push(encodeString(o, this.ensureAscii));
    else if (typeof o === "number") p.push(Number.isInteger(o) ? encodeInt(o) : encodeFloat(o, this.allowNan, this.indent !== null));
    else if (typeof o === "bigint") p.push(encodeInt(o));
    else if (o instanceof PyFloat) p.push(encodeFloat(o.value, this.allowNan, this.indent !== null));
    else if (Array.isArray(o)) this.encodeList(o as unknown[], level);
    else if (o instanceof Map) this.encodeDict(o as Map<unknown, unknown>, [...(o as Map<unknown, unknown>).entries()], level);
    else if (isPlainObject(o)) this.encodeDict(o, plainEntries(o), level);
    else {
      if (this.dflt === undefined) throw new PyTypeError(`Object of type ${typeName(o)} is not JSON serializable`);
      const isObj = typeof o === "object" && o !== null;
      if (isObj) this.enter(o);
      this.encode(this.dflt(o), level);
      if (isObj) this.markers.delete(o);
    }
  }

  newline(level: number): string {
    return "\n" + " ".repeat((this.indent ?? 0) * level);
  }

  encodeList(o: unknown[], level: number): void {
    const p = this.parts;
    if (o.length === 0) {
      p.push("[]");
      return;
    }
    this.enter(o);
    p.push("[");
    let sep = this.itemSep;
    if (this.indent !== null) {
      level++;
      const nl = this.newline(level);
      sep = this.itemSep + nl;
      p.push(nl);
    }
    for (let i = 0; i < o.length; i++) {
      if (i > 0) p.push(sep);
      this.encode(o[i], level);
    }
    if (this.indent !== null) p.push(this.newline(level - 1));
    p.push("]");
    this.markers.delete(o);
  }

  encodeDict(o: object, entries: [unknown, unknown][], level: number): void {
    const p = this.parts;
    if (entries.length === 0) {
      p.push("{}");
      return;
    }
    this.enter(o);
    p.push("{");
    let sep = this.itemSep;
    if (this.indent !== null) {
      level++;
      const nl = this.newline(level);
      sep = this.itemSep + nl;
      p.push(nl);
    }
    if (this.sortKeys) entries = [...entries].sort((a, b) => compareKeys(a[0], b[0]));
    let first = true;
    for (const [k, v] of entries) {
      const key = this.keyString(k);
      if (!first) p.push(sep);
      first = false;
      p.push(encodeString(key, this.ensureAscii), this.keySep);
      this.encode(v, level);
    }
    if (this.indent !== null) p.push(this.newline(level - 1));
    p.push("}");
    this.markers.delete(o);
  }
}

/** json.dumps(obj, ...). */
export function dumps(obj: unknown, opts: DumpsOptions = {}): string {
  const enc = new Encoder(opts);
  enc.encode(obj, 0);
  return enc.parts.join("");
}

/** json.dump(obj, fh, ...): the same text as dumps, and no newline after it. */
export const dump = dumps;
