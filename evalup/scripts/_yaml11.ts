// YAML as convert_suite.py reads it: PyYAML's SafeLoader (YAML 1.1), with convert_suite's strict subclass that
// refuses a duplicate mapping key (convert_suite.strict_loader). The one module that imports the vendored eemeli
// `yaml`, and only for its parser: every scalar is resolved and constructed here, by a port of PyYAML 6.0's
// resolver.py and SafeConstructor, so `yes` is true, `010` is 8, `1e3` is a string and `2026-12-07` a date, as in
// Python (docs/ts-port-handoff.md §3). tests-ts/yaml11.test.ts holds it to goldens made by CPython 3.11 + PyYAML
// (tests-ts/golden-gen/gen_yaml11.py) with zero differences.
//
// loadYaml(text) is `yaml.load(text, Loader=strict_loader(yaml))`. It returns a YamlValue or throws:
//   - YamlError: Python raised a yaml.YAMLError, which convert_suite turns into its exit-2 message. `message` is
//     str(exc); `problem` and `problemMark` are what load_yaml's withheld form reads.
//   - YamlCrash: Python raised something else (ValueError from datetime, KeyError from !!bool, ...), which
//     convert_suite does not catch: a traceback and exit 1 there.
//
// Values, as Python builds them:
//   int       number, or bigint past ±(2^53 − 1)
//   float     number when not integral (incl. nan and ±inf); PyFloat when integral (1.0, -0.0, 1e+16), so a JSON
//             writer prints `1.0` (see PyFloat below)
//   bool, None, str      boolean, null, string
//   date, datetime       YamlDate, YamlDateTime (isoformat() is convert_suite's `jsonable`)
//   bytes (!!binary)     Uint8Array
//   list (and the tuples of !!omap / !!pairs)  Array
//   dict      PyDict: insertion order kept for every key, integer-like and non-string keys included, with Python's
//             key equality (1 == 1.0 == True)
//   set       PySet (!!set)
// An alias is the same JS object as its anchor, and a recursive sequence is a cycle, as in Python.
//
// What eemeli yaml decides: where a scalar, collection, anchor or tag starts and ends, and a scalar's text after
// quoting, escapes and folding. Its parse-error wording and positions are allowed to differ from PyYAML's
// (docs/ts-port-handoff.md §4 item 3: a library's error string); everything convert_suite itself prints, the
// duplicate-key message included, is reproduced.
import {
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseAllDocuments,
  Parser,
  type CST,
  type Document,
  type Node as YamlNode,
} from "./vendor/yaml.js";

// ---------------------------------------------------------------------------------------------------------------
// Values

/**
 * A Python float whose value is integral (1.0, -0.0, 1e+16): JSON must print it with a `.0` or an exponent, so it
 * cannot be a bare `number`. Stage 0b's `_pyjson.ts` provides the shared `PyFloat`; this module needs only what is
 * below, so swapping is one import line:
 *
 *   class PyFloat { readonly value: number; constructor(value: number) }
 *
 * A float that is not integral (0.5, nan, inf) is a plain `number`, and an int never is one of those, so a reader
 * tells int from float by `instanceof PyFloat` or `Number.isInteger`.
 */
export class PyFloat {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}

/** datetime.date */
export class YamlDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  constructor(year: number, month: number, day: number) {
    this.year = year;
    this.month = month;
    this.day = day;
  }
  isoformat(): string {
    return `${pad(this.year, 4)}-${pad(this.month, 2)}-${pad(this.day, 2)}`;
  }
  pyRepr(): string {
    return `datetime.date(${this.year}, ${this.month}, ${this.day})`;
  }
}

/** datetime.datetime; `offsetSeconds` is null for a naive one, else the UTC offset (whole minutes). */
export class YamlDateTime {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly microsecond: number;
  readonly offsetSeconds: number | null;
  constructor(
    year: number,
    month: number,
    day: number,
    hour: number,
    minute: number,
    second: number,
    microsecond: number,
    offsetSeconds: number | null,
  ) {
    this.year = year;
    this.month = month;
    this.day = day;
    this.hour = hour;
    this.minute = minute;
    this.second = second;
    this.microsecond = microsecond;
    this.offsetSeconds = offsetSeconds;
  }
  isoformat(): string {
    let out = `${pad(this.year, 4)}-${pad(this.month, 2)}-${pad(this.day, 2)}T`;
    out += `${pad(this.hour, 2)}:${pad(this.minute, 2)}:${pad(this.second, 2)}`;
    if (this.microsecond !== 0) out += `.${pad(this.microsecond, 6)}`;
    if (this.offsetSeconds !== null) {
      const off = Math.abs(this.offsetSeconds);
      out += `${this.offsetSeconds < 0 ? "-" : "+"}${pad(Math.floor(off / 3600), 2)}:${pad(Math.floor(off / 60) % 60, 2)}`;
    }
    return out;
  }
  pyRepr(): string {
    const fields = [this.year, this.month, this.day, this.hour, this.minute];
    if (this.microsecond !== 0) fields.push(this.second, this.microsecond);
    else if (this.second !== 0) fields.push(this.second);
    let out = `datetime.datetime(${fields.join(", ")}`;
    if (this.offsetSeconds !== null) {
      out +=
        this.offsetSeconds === 0
          ? ", tzinfo=datetime.timezone.utc"
          : `, tzinfo=datetime.timezone(${timedeltaRepr(this.offsetSeconds)})`;
    }
    return `${out})`;
  }
  /** Microseconds since 0001-01-01 in UTC: aware datetimes are equal when this is. */
  utcMicros(): bigint {
    const days = BigInt(daysBefore(this.year, this.month) + this.day);
    const secs = days * 86400n + BigInt(this.hour * 3600 + this.minute * 60 + this.second - (this.offsetSeconds ?? 0));
    return secs * 1_000_000n + BigInt(this.microsecond);
  }
}

export type YamlValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | PyFloat
  | YamlDate
  | YamlDateTime
  | Uint8Array
  | YamlValue[]
  | PyDict
  | PySet;

/** A Python dict: insertion-ordered, keyed by Python equality (hashKey). */
export class PyDict {
  private readonly slots = new Map<string, number>();
  private readonly pairs: Array<[YamlValue, YamlValue]> = [];
  get size(): number {
    return this.pairs.length;
  }
  keys(): YamlValue[] {
    return this.pairs.map(([k]) => k);
  }
  values(): YamlValue[] {
    return this.pairs.map(([, v]) => v);
  }
  items(): Array<readonly [YamlValue, YamlValue]> {
    return this.pairs.map(([k, v]) => [k, v] as const);
  }
  has(key: YamlValue): boolean {
    const h = hashKey(key);
    return h !== null && this.slots.has(h);
  }
  get(key: YamlValue): YamlValue | undefined {
    const h = hashKey(key);
    const at = h === null ? undefined : this.slots.get(h);
    return at === undefined ? undefined : this.pairs[at]?.[1];
  }
  /** `d[key] = value`: an equal key already present keeps its place and its key object. */
  setItem(key: YamlValue, value: YamlValue, hash: string | null = hashKey(key)): void {
    if (hash === null) throw new TypeError("unhashable key");
    const at = this.slots.get(hash);
    const pair = at === undefined ? undefined : this.pairs[at];
    if (pair !== undefined) {
      pair[1] = value;
      return;
    }
    this.slots.set(hash, this.pairs.length);
    this.pairs.push([key, value]);
  }
}

/** A Python set (only !!set makes one). Iteration is insertion order here; Python's is hash order. */
export class PySet {
  private readonly slots = new Map<string, YamlValue>();
  get size(): number {
    return this.slots.size;
  }
  values(): YamlValue[] {
    return [...this.slots.values()];
  }
  has(value: YamlValue): boolean {
    const h = hashKey(value);
    return h !== null && this.slots.has(h);
  }
  add(value: YamlValue, hash: string | null = hashKey(value)): void {
    if (hash === null) throw new TypeError("unhashable element");
    if (!this.slots.has(hash)) this.slots.set(hash, value);
  }
}

/**
 * Python's hash equality as a string, or null for an unhashable value (list, dict, set). Numbers compare by value
 * across bool, int and float; NaN is never equal to anything (Python's `in` also matches the same object: the
 * constructor handles that, it knows where a NaN came from); an aware datetime compares by its UTC instant and
 * never equals a naive one or a date.
 */
export function hashKey(value: YamlValue): string | null {
  if (value === null) return "N";
  if (typeof value === "boolean") return value ? "n:1" : "n:0";
  if (typeof value === "bigint") return `n:${value}`;
  if (typeof value === "number" || value instanceof PyFloat) {
    const x = typeof value === "number" ? value : value.value;
    if (Number.isNaN(x)) return `nan:${nextNanId++}`;
    return Number.isInteger(x) ? `n:${BigInt(x)}` : `n:${x}`;
  }
  if (typeof value === "string") return `s:${value}`;
  if (value instanceof Uint8Array) return `b:${hex(value)}`;
  if (value instanceof YamlDateTime) {
    if (value.offsetSeconds === null) return `dt:${value.isoformat()}`;
    return `dta:${value.utcMicros()}`;
  }
  if (value instanceof YamlDate) return `d:${value.isoformat()}`;
  return null;
}
let nextNanId = 0;

// ---------------------------------------------------------------------------------------------------------------
// Errors

/** A PyYAML Mark: 0-based line and column, and `pointer`, the code-point index into the text. */
export interface Mark {
  readonly line: number;
  readonly column: number;
  readonly pointer: number;
}

/** A yaml.YAMLError (convert_suite's exit 2). `message` is str(exc). */
export class YamlError extends Error {
  /** The Python class: ScannerError, ParserError, ComposerError, ConstructorError, ReaderError. */
  readonly pyClass: string;
  readonly problem: string | null;
  readonly problemMark: Mark | null;
  constructor(pyClass: string, message: string, problem: string | null, problemMark: Mark | null) {
    super(message);
    this.name = "YamlError";
    this.pyClass = pyClass;
    this.problem = problem;
    this.problemMark = problemMark;
  }
}

/** Any other Python exception the load raises: convert_suite does not catch it (a traceback, exit 1). */
export class YamlCrash extends Error {
  /** The Python class: ValueError, TypeError, KeyError, AttributeError, IndexError. */
  readonly pyClass: string;
  constructor(pyClass: string, message: string) {
    super(message);
    this.name = "YamlCrash";
    this.pyClass = pyClass;
  }
}

/** The text as PyYAML's Reader holds it: code points, and a mark for any UTF-16 offset. */
class Source {
  readonly text: string;
  /** code points, plus the "\0" the Reader appends */
  readonly buffer: string[];
  /** UTF-16 offset → code-point index (length text.length + 1) */
  private readonly cpAt: number[];
  constructor(text: string) {
    this.text = text;
    this.buffer = [...text, "\0"];
    this.cpAt = new Array<number>(text.length + 1);
    let cp = 0;
    for (let i = 0; i <= text.length; i++) {
      this.cpAt[i] = cp;
      const unit = text.charCodeAt(i);
      if (!(unit >= 0xd800 && unit <= 0xdbff && isLowSurrogate(text.charCodeAt(i + 1)))) cp++;
    }
  }
  /** Reader.forward's line and column counting up to a UTF-16 offset. */
  mark(offset: number): Mark {
    const pointer = this.cpAt[Math.max(0, Math.min(offset, this.text.length))] ?? 0;
    let line = 0;
    let column = 0;
    for (let i = 0; i < pointer; i++) {
      const ch = this.buffer[i] ?? "";
      if (
        ch === "\n" ||
        ch === "\x85" ||
        ch === "\u2028" ||
        ch === "\u2029" ||
        (ch === "\r" && this.buffer[i + 1] !== "\n")
      ) {
        line++;
        column = 0;
      } else if (ch !== "﻿") {
        column++;
      }
    }
    return { line, column, pointer };
  }
  /** str(mark): `  in "<unicode string>", line L, column C:` and Mark.get_snippet's two lines. */
  describe(mark: Mark): string {
    const breaks = "\0\r\n\x85\u2028\u2029";
    const maxHalf = 75 / 2 - 1;
    let head = "";
    let start = mark.pointer;
    while (start > 0 && !breaks.includes(this.buffer[start - 1] ?? "")) {
      start--;
      if (mark.pointer - start > maxHalf) {
        head = " ... ";
        start += 5;
        break;
      }
    }
    let tail = "";
    let end = mark.pointer;
    while (end < this.buffer.length && !breaks.includes(this.buffer[end] ?? "")) {
      end++;
      if (end - mark.pointer > maxHalf) {
        tail = " ... ";
        end -= 5;
        break;
      }
    }
    const snippet = this.buffer.slice(start, end).join("");
    const caret = " ".repeat(4 + mark.pointer - start + head.length);
    return (
      `  in "<unicode string>", line ${mark.line + 1}, column ${mark.column + 1}:\n` +
      `    ${head}${snippet}${tail}\n${caret}^`
    );
  }
  /** A MarkedYAMLError as str() prints it. */
  error(
    pyClass: string,
    context: string | null,
    contextMark: Mark | null,
    problem: string | null,
    problemMark: Mark | null,
  ): YamlError {
    const lines: string[] = [];
    if (context !== null) lines.push(context);
    if (
      contextMark !== null &&
      (problem === null ||
        problemMark === null ||
        contextMark.line !== problemMark.line ||
        contextMark.column !== problemMark.column)
    ) {
      lines.push(this.describe(contextMark));
    }
    if (problem !== null) lines.push(problem);
    if (problemMark !== null) lines.push(this.describe(problemMark));
    return new YamlError(pyClass, lines.join("\n"), problem, problemMark);
  }
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

// ---------------------------------------------------------------------------------------------------------------
// Nodes: PyYAML's composer output (ScalarNode, SequenceNode, MappingNode), built from eemeli yaml's document

const TAG_PREFIX = "tag:yaml.org,2002:";
const STR_TAG = `${TAG_PREFIX}str`;
const SEQ_TAG = `${TAG_PREFIX}seq`;
const MAP_TAG = `${TAG_PREFIX}map`;
const MERGE_TAG = `${TAG_PREFIX}merge`;
const VALUE_TAG = `${TAG_PREFIX}value`;

interface NodeBase {
  tag: string;
  /** start_mark, as a UTF-16 offset into the text */
  readonly start: number;
}
interface ScalarNode extends NodeBase {
  readonly kind: "scalar";
  readonly value: string;
  /**
   * flatten_mapping skips a merged key whose `id(key_node.value)` it has seen. CPython shares one str object for
   * "" and for every one-character string below U+0100, and PyYAML's scanner hands `\L` and `\P` out as constants;
   * any other value is a new object per node. This is that identity, or null when only the node itself shares it.
   */
  readonly shared: string | null;
}
interface SequenceNode extends NodeBase {
  readonly kind: "sequence";
  value: PNode[];
}
interface MappingNode extends NodeBase {
  readonly kind: "mapping";
  value: Array<[PNode, PNode]>;
}
type PNode = ScalarNode | SequenceNode | MappingNode;

/** The Python class name of a node, as a TypeError on unpacking it names it. */
const NODE_CLASS = { scalar: "ScalarNode", sequence: "SequenceNode", mapping: "MappingNode" } as const;

type Implicit = readonly [boolean, boolean];

/** Resolver.resolve for a scalar (PyYAML's implicit resolvers, in their registration order per first character). */
function resolveScalar(value: string, implicit: Implicit): string {
  if (implicit[0]) {
    const tag = implicitTag(value);
    if (tag !== null) return tag;
  }
  return STR_TAG;
}

/**
 * The implicit resolvers. Python's `$` also matches before one final "\n", which only a value that is `!`-tagged
 * (so resolved although quoted or a block scalar) can end with: each test is tried on the value and, when it ends
 * in "\n", on the value without it.
 */
function implicitTag(value: string): string | null {
  const first = value === "" ? "" : value[0];
  const bodies = value.endsWith("\n") ? [value, value.slice(0, -1)] : [value];
  const tests: Array<[string, (s: string) => boolean]> = [];
  if ("yYnNtTfFoO".includes(first ?? "") && first !== "") tests.push([`${TAG_PREFIX}bool`, isBool]);
  if ("-+0123456789.".includes(first ?? "") && first !== "") tests.push([`${TAG_PREFIX}float`, isFloat]);
  if ("-+0123456789".includes(first ?? "") && first !== "") tests.push([`${TAG_PREFIX}int`, isInt]);
  if (first === "<") tests.push([MERGE_TAG, (s) => s === "<<"]);
  if (first === "~" || first === "n" || first === "N" || first === "") tests.push([`${TAG_PREFIX}null`, isNull]);
  if (first !== "" && "0123456789".includes(first ?? "")) {
    tests.push([`${TAG_PREFIX}timestamp`, (s) => isTimestamp(s)]);
  }
  if (first === "=") tests.push([VALUE_TAG, (s) => s === "="]);
  if (first === "!" || first === "&" || first === "*") tests.push([`${TAG_PREFIX}yaml`, (s) => s.length === 1]);
  for (const [tag, test] of tests) {
    if (bodies.some(test)) return tag;
  }
  return null;
}

const BOOL_WORDS = new Set([
  "yes", "Yes", "YES", "no", "No", "NO", "true", "True", "TRUE",
  "false", "False", "FALSE", "on", "On", "ON", "off", "Off", "OFF",
]);
function isBool(s: string): boolean {
  return BOOL_WORDS.has(s);
}
function isNull(s: string): boolean {
  return s === "~" || s === "null" || s === "Null" || s === "NULL" || s === "";
}

/** A tiny cursor for the hand-written matchers below (no native regex: docs/ts-port-handoff.md §2). */
class Scan {
  readonly s: string;
  i = 0;
  constructor(s: string) {
    this.s = s;
  }
  get done(): boolean {
    return this.i >= this.s.length;
  }
  peek(): string {
    return this.s[this.i] ?? "";
  }
  eat(chars: string): boolean {
    const ch = this.s[this.i];
    if (ch !== undefined && chars.includes(ch)) {
      this.i++;
      return true;
    }
    return false;
  }
  lit(text: string): boolean {
    if (this.s.startsWith(text, this.i)) {
      this.i += text.length;
      return true;
    }
    return false;
  }
  /** `[chars]*`, returning how many */
  many(chars: string): number {
    const from = this.i;
    while (this.eat(chars));
    return this.i - from;
  }
}
const DIGITS = "0123456789";

/** `[eE][-+][0-9]+`, optional */
function optExponent(sc: Scan): boolean {
  const at = sc.i;
  if (sc.eat("eE")) {
    if (sc.eat("-+") && sc.many(DIGITS) > 0) return true;
    sc.i = at;
  }
  return true;
}

/** `(?::[0-5]?[0-9])+`: one or more */
function sexagesimalTail(sc: Scan): boolean {
  let n = 0;
  for (;;) {
    const at = sc.i;
    if (!sc.lit(":")) break;
    const a = sc.peek();
    if (a !== "" && "012345".includes(a) && DIGITS.includes(sc.s[sc.i + 1] ?? "x") && sc.s[sc.i + 1] !== undefined) {
      sc.i += 2;
    } else if (a !== "" && DIGITS.includes(a)) {
      sc.i += 1;
    } else {
      sc.i = at;
      break;
    }
    n++;
  }
  return n > 0;
}

/**
 * PyYAML's float resolver:
 *   [-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+][0-9]+)?
 *   |\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?
 *   |[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*
 *   |[-+]?\.(?:inf|Inf|INF)
 *   |\.(?:nan|NaN|NAN)
 * Each alternative must consume the whole string (the regex is anchored by ^ and $).
 */
function isFloat(s: string): boolean {
  const alternatives: Array<(sc: Scan) => boolean> = [
    (sc) => {
      sc.eat("-+");
      if (!sc.eat(DIGITS)) return false;
      sc.many(`${DIGITS}_`);
      if (!sc.lit(".")) return false;
      sc.many(`${DIGITS}_`);
      return optExponent(sc);
    },
    (sc) => {
      if (!sc.lit(".") || !sc.eat(DIGITS)) return false;
      sc.many(`${DIGITS}_`);
      return optExponent(sc);
    },
    (sc) => {
      sc.eat("-+");
      if (!sc.eat(DIGITS)) return false;
      sc.many(`${DIGITS}_`);
      if (!sexagesimalTailGreedy(sc)) return false;
      if (!sc.lit(".")) return false;
      sc.many(`${DIGITS}_`);
      return true;
    },
    (sc) => {
      sc.eat("-+");
      return sc.lit(".") && (sc.lit("inf") || sc.lit("Inf") || sc.lit("INF"));
    },
    (sc) => sc.lit(".") && (sc.lit("nan") || sc.lit("NaN") || sc.lit("NAN")),
  ];
  return alternatives.some((alt) => {
    const sc = new Scan(s);
    return alt(sc) && sc.done;
  });
}

/**
 * `(?::[0-5]?[0-9])+` where what follows is fixed text: the regex backtracks, so `[0-5]?[0-9]` may take one digit
 * or two. Taking two whenever possible is right: the next character after the group is `:`, `.` or the end, never
 * a digit, so a one-digit choice followed by a digit could never complete the match.
 */
function sexagesimalTailGreedy(sc: Scan): boolean {
  return sexagesimalTail(sc);
}

/**
 * PyYAML's int resolver:
 *   [-+]?0b[0-1_]+ | [-+]?0[0-7_]+ | [-+]?(?:0|[1-9][0-9_]*) | [-+]?0x[0-9a-fA-F_]+ | [-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+
 */
function isInt(s: string): boolean {
  const alternatives: Array<(sc: Scan) => boolean> = [
    (sc) => {
      sc.eat("-+");
      return sc.lit("0b") && sc.many("01_") > 0;
    },
    (sc) => {
      sc.eat("-+");
      return sc.lit("0") && sc.many("01234567_") > 0;
    },
    (sc) => {
      sc.eat("-+");
      if (sc.lit("0")) return true;
      if (!sc.eat("123456789")) return false;
      sc.many(`${DIGITS}_`);
      return true;
    },
    (sc) => {
      sc.eat("-+");
      return sc.lit("0x") && sc.many(`${DIGITS}abcdefABCDEF_`) > 0;
    },
    (sc) => {
      sc.eat("-+");
      if (!sc.eat("123456789")) return false;
      sc.many(`${DIGITS}_`);
      return sexagesimalTail(sc);
    },
  ];
  return alternatives.some((alt) => {
    const sc = new Scan(s);
    return alt(sc) && sc.done;
  });
}

/**
 * PyYAML's timestamp resolver:
 *   [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]
 *   |[0-9][0-9][0-9][0-9]-[0-9][0-9]?-[0-9][0-9]?(?:[Tt]|[ \t]+)[0-9][0-9]?:[0-9][0-9]:[0-9][0-9](?:\.[0-9]*)?
 *    (?:[ \t]*(?:Z|[-+][0-9][0-9]?(?::[0-9][0-9])?))?
 */
function isTimestamp(s: string): boolean {
  const dateOnly = new Scan(s);
  if (fixedDigits(dateOnly, 4) && dateOnly.lit("-") && fixedDigits(dateOnly, 2) && dateOnly.lit("-")) {
    if (fixedDigits(dateOnly, 2) && dateOnly.done) return true;
  }
  return timestampParts(s, true) !== null;
}

function fixedDigits(sc: Scan, n: number): boolean {
  for (let k = 0; k < n; k++) if (!sc.eat(DIGITS)) return false;
  return true;
}

/** `[0-9][0-9]?`: one or two digits, greedy (what follows is never a digit). */
function oneOrTwoDigits(sc: Scan): string | null {
  const from = sc.i;
  if (!sc.eat(DIGITS)) return null;
  sc.eat(DIGITS);
  return sc.s.slice(from, sc.i);
}

interface TimestampParts {
  year: string;
  month: string;
  day: string;
  hour: string | null;
  minute: string | null;
  second: string | null;
  fraction: string | null;
  tz: string | null;
  tzSign: string | null;
  tzHour: string | null;
  tzMinute: string | null;
}

/**
 * SafeConstructor.timestamp_regexp (month and day of one or two digits, the time part optional), or, with
 * `needTime`, the resolver's second alternative (the time part required). Matched against the whole string.
 */
function timestampParts(s: string, needTime: boolean): TimestampParts | null {
  const sc = new Scan(s);
  const yStart = sc.i;
  if (!fixedDigits(sc, 4)) return null;
  const year = s.slice(yStart, sc.i);
  if (!sc.lit("-")) return null;
  const month = oneOrTwoDigits(sc);
  if (month === null || !sc.lit("-")) return null;
  const day = oneOrTwoDigits(sc);
  if (day === null) return null;
  const parts: TimestampParts = {
    year, month, day, hour: null, minute: null, second: null, fraction: null, tz: null, tzSign: null, tzHour: null,
    tzMinute: null,
  };
  if (sc.done) return needTime ? null : parts;
  // (?:[Tt]|[ \t]+)
  if (!sc.eat("Tt") && sc.many(" \t") === 0) return null;
  const hour = oneOrTwoDigits(sc);
  if (hour === null || !sc.lit(":")) return null;
  const mStart = sc.i;
  if (!fixedDigits(sc, 2)) return null;
  const minute = s.slice(mStart, sc.i);
  if (!sc.lit(":")) return null;
  const sStart = sc.i;
  if (!fixedDigits(sc, 2)) return null;
  const second = s.slice(sStart, sc.i);
  parts.hour = hour;
  parts.minute = minute;
  parts.second = second;
  if (sc.lit(".")) {
    const fStart = sc.i;
    sc.many(DIGITS);
    parts.fraction = s.slice(fStart, sc.i);
  }
  if (sc.done) return parts;
  // (?:[ \t]*(?P<tz>Z|(?P<tz_sign>[-+])(?P<tz_hour>[0-9][0-9]?)(?::(?P<tz_minute>[0-9][0-9]))?))?
  sc.many(" \t");
  const tzStart = sc.i;
  if (sc.lit("Z")) {
    parts.tz = "Z";
  } else if (sc.eat("-+")) {
    parts.tzSign = s[tzStart] ?? null;
    parts.tzHour = oneOrTwoDigits(sc);
    if (parts.tzHour === null) return null;
    const at = sc.i;
    if (sc.lit(":")) {
      const tmStart = sc.i;
      if (fixedDigits(sc, 2)) parts.tzMinute = s.slice(tmStart, sc.i);
      else sc.i = at;
    }
    parts.tz = s.slice(tzStart, sc.i);
  } else {
    return null;
  }
  return sc.done ? parts : null;
}

/** timestampParts with Python's `$`: the string, or the string less one final "\n". */
function matchTimestamp(s: string): TimestampParts | null {
  return timestampParts(s, false) ?? (s.endsWith("\n") ? timestampParts(s.slice(0, -1), false) : null);
}

// ---------------------------------------------------------------------------------------------------------------
// The text eemeli yaml parses, and where it tokenizes differently from PyYAML

/** One edit to a text: `insert` before offset `at`, or `replace` the character there (same length). */
interface Edit {
  readonly at: number;
  readonly insert?: string;
  readonly replace?: string;
}

/**
 * The original text with edits that make eemeli yaml (YAML 1.2) tokenize it as PyYAML (YAML 1.1) does, and the way
 * back from an offset in it to the original's. None of the edits changes a value PyYAML would build:
 *   - PyYAML's line breaks: a lone CR, NEL (U+0085), LS (U+2028) and PS (U+2029) become LF, one for one;
 *   - an anchor or alias name stops at the first character PyYAML ends it on (`*k: v` is an alias, then a `:`);
 *   - in a flow collection, `?` and `:` are always indicators (`[?a]` is a mapping), and a `-` that is not
 *     followed by a space is a plain scalar (`[-]`), which eemeli yaml reads as a block sequence: it is given a
 *     placeholder letter, and the node keeps "-";
 *   - PyYAML ignores indentation inside a flow collection and a quoted scalar, and eemeli yaml requires the
 *     continuation lines of one in block context to be indented: they get the spaces it needs, which PyYAML
 *     would have stripped from either.
 */
class Patched {
  readonly text: string;
  /** offset in `text` → offset in the original */
  private readonly back: number[];
  /** offsets in `text` of a placeholder that stands for a plain "-" */
  readonly dashes: Set<number>;

  private constructor(text: string, back: number[], dashes: Set<number>) {
    this.text = text;
    this.back = back;
    this.dashes = dashes;
  }

  /** The first layer: the original with PyYAML's line breaks made LF. */
  static of(original: string): Patched {
    let text = "";
    const back: number[] = [];
    for (let i = 0; i < original.length; i++) {
      let ch = original[i] ?? "";
      if (ch === "\x85" || ch === "\u2028" || ch === "\u2029" || (ch === "\r" && original[i + 1] !== "\n")) ch = "\n";
      text += ch;
      back.push(i);
    }
    back.push(original.length);
    return new Patched(text, back, new Set());
  }

  /** A new layer with `edits` (offsets in this layer's text) applied. */
  apply(edits: Edit[]): Patched {
    const sorted = [...edits].sort((a, b) => a.at - b.at);
    let text = "";
    const back: number[] = [];
    const dashes = new Set<number>();
    let k = 0;
    for (let i = 0; i <= this.text.length; i++) {
      let replaced: string | undefined;
      while (k < sorted.length && sorted[k]?.at === i) {
        const edit = sorted[k];
        k++;
        if (edit?.insert !== undefined) {
          for (let j = 0; j < edit.insert.length; j++) back.push(this.toOrig(i));
          text += edit.insert;
        }
        if (edit?.replace !== undefined) replaced = edit.replace;
      }
      if (i === this.text.length) break;
      if (replaced !== undefined || this.dashes.has(i)) dashes.add(text.length);
      back.push(this.toOrig(i));
      text += replaced ?? this.text[i] ?? "";
    }
    back.push(this.toOrig(this.text.length));
    return new Patched(text, back, dashes);
  }

  toOrig(offset: number): number {
    return this.back[Math.max(0, Math.min(offset, this.back.length - 1))] ?? 0;
  }
}

/** Leading spaces of the line holding `offset`. */
function lineIndent(text: string, offset: number): number {
  let start = offset;
  while (start > 0 && text[start - 1] !== "\n") start--;
  let n = 0;
  while (text[start + n] === " ") n++;
  return n;
}

/** `---` or `...` at a line start, followed by whitespace or the end: PyYAML ends a quoted scalar there. */
function isDocumentMarker(text: string, at: number): boolean {
  const three = text.slice(at, at + 3);
  return (three === "---" || three === "...") && " \t\n".includes(text[at + 3] ?? " ");
}

/**
 * The quoted scalar opening at `open`, as PyYAML scans it: the offsets of its continuation line starts and of the
 * character after the closing quote, or null when PyYAML refuses it (a document marker or the end inside).
 */
function quotedSpan(text: string, open: number): { lines: number[]; end: number } | null {
  const quote = text[open];
  const lines: number[] = [];
  let i = open + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === quote) {
      if (quote === "'" && text[i + 1] === "'") {
        i += 2;
        continue;
      }
      return { lines, end: i + 1 };
    }
    if (quote === '"' && ch === "\\") {
      i += text[i + 1] === "\r" && text[i + 2] === "\n" ? 3 : 2;
      if (text[i - 1] === "\n" || text[i - 1] === "\r") {
        if (isDocumentMarker(text, i)) return null;
        lines.push(i);
      }
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      if (isDocumentMarker(text, i)) return null;
      lines.push(i);
      continue;
    }
    i++;
  }
  return null;
}

/**
 * The flow collection opening at `open`, as PyYAML's scanner would close it: its continuation line starts. Quoted
 * scalars are skipped (one opens after `[`, `{`, `,`, `:` or `?`); a plain scalar cannot hold a flow indicator.
 */
function flowSpan(text: string, open: number): number[] | null {
  const lines: number[] = [];
  let depth = 0;
  let prev = "";
  let i = open;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === "[" || ch === "{") {
      depth++;
    } else if (ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return lines;
    } else if (ch === "#" && " \t\n".includes(text[i - 1] ?? "\n")) {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    } else if ((ch === "'" || ch === '"') && "[{,:?".includes(prev)) {
      const span = quotedSpan(text, i);
      if (span === null) return null;
      lines.push(...span.lines);
      i = span.end;
      prev = ch;
      continue;
    } else if (ch === "\n") {
      if (isDocumentMarker(text, i + 1)) return null;
      lines.push(i + 1);
    }
    if (ch !== " " && ch !== "\t" && ch !== "\n") prev = ch;
    i++;
  }
  return null;
}

/** Spaces that make each continuation line deeper than the line its construct opened on. */
function indentEdits(text: string, open: number, lines: number[]): Edit[] {
  const want = lineIndent(text, open) + 1;
  const edits: Edit[] = [];
  for (const at of lines) {
    let n = 0;
    while (text[at + n] === " ") n++;
    const next = text[at + n];
    if (n < want && next !== undefined && next !== "\n") edits.push({ at, insert: " ".repeat(want - n) });
  }
  return edits;
}

/** The edits that make eemeli yaml accept what it refused in a construct PyYAML does not indent-check. */
function indentationEdits(text: string, cst: CST.Token[], errors: ParseErrorInfo[]): Edit[] {
  for (const error of errors) {
    const quote = error.code === "MISSING_CHAR" && error.message.startsWith("Missing closing");
    const flow = error.code === "BAD_INDENT" && error.message.includes("in block collection must be sufficiently indented");
    if (!quote && !flow) continue;
    let open: number | null = null;
    walkCst(cst, (token, inFlow) => {
      if (token.offset > error.pos[0]) return;
      if (quote && (token.type === "double-quoted-scalar" || token.type === "single-quoted-scalar")) {
        if (open === null || token.offset > open) open = token.offset;
      }
      if (flow && token.type === "flow-collection" && !inFlow) {
        if (open === null || token.offset > open) open = token.offset;
      }
    });
    if (open === null) continue;
    const span = quote ? quotedSpan(text, open)?.lines : flowSpan(text, open);
    if (span === undefined || span === null) continue;
    const edits = indentEdits(text, open, span);
    if (edits.length > 0) return edits;
  }
  return [];
}

/** The characters PyYAML allows in an anchor or alias name, and those it may end on (scan_anchor). */
function isAnchorChar(ch: string): boolean {
  return (ch >= "0" && ch <= "9") || (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "-" || ch === "_";
}
const ANCHOR_ENDS = "\0 \t\r\n\x85\u2028\u2029?:,]}%@`";
const WHITESPACE_OR_END = "\0 \t\r\n\x85\u2028\u2029";

/** Calls `fn` for every token of a CST, with whether it sits inside a flow collection. */
function walkCst(tokens: CST.Token[], fn: (token: CST.Token, inFlow: boolean) => void): void {
  const visit = (token: CST.Token | null | undefined, inFlow: boolean): void => {
    if (token === null || token === undefined) return;
    fn(token, inFlow);
    if (token.type === "document") {
      token.start.forEach((t) => visit(t, inFlow));
      visit(token.value, inFlow);
      token.end?.forEach((t) => visit(t, inFlow));
    } else if (token.type === "block-map" || token.type === "block-seq") {
      for (const item of token.items) {
        item.start.forEach((t) => visit(t, inFlow));
        if ("key" in item) visit(item.key, inFlow);
        if ("sep" in item) item.sep?.forEach((t) => visit(t, inFlow));
        visit(item.value, inFlow);
      }
    } else if (token.type === "flow-collection") {
      visit(token.start, true);
      for (const item of token.items) {
        item.start.forEach((t) => visit(t, true));
        visit(item.key, true);
        item.sep?.forEach((t) => visit(t, true));
        visit(item.value, true);
      }
      token.end.forEach((t) => visit(t, inFlow));
    } else if (token.type === "block-scalar") {
      token.props.forEach((t) => visit(t, inFlow));
    } else if (
      token.type === "alias" ||
      token.type === "scalar" ||
      token.type === "single-quoted-scalar" ||
      token.type === "double-quoted-scalar" ||
      token.type === "doc-end"
    ) {
      token.end?.forEach((t) => visit(t, inFlow));
    }
  };
  for (const token of tokens) visit(token, false);
}

/** The edits for Patched, found in a first parse of the original text. */
function findEdits(original: string, cst: CST.Token[]): Edit[] {
  const edits: Edit[] = [];
  walkCst(cst, (token, inFlow) => {
    if (token.type === "anchor" || token.type === "alias") {
      const name = token.source.slice(1);
      let k = 0;
      while (k < name.length && isAnchorChar(name[k] ?? "")) k++;
      if (k > 0 && k < name.length && ANCHOR_ENDS.includes(name[k] ?? "")) {
        edits.push({ at: token.offset + 1 + k, insert: " " });
      }
    } else if (inFlow && token.type === "scalar") {
      const first = token.source[0];
      const second = token.source[1];
      if ((first === "?" || first === ":") && second !== undefined && !WHITESPACE_OR_END.includes(second)) {
        edits.push({ at: token.offset + 1, insert: " " });
      }
    } else if (inFlow && token.type === "seq-item-ind") {
      const next = original[token.offset + 1];
      if (next === undefined || !WHITESPACE_OR_END.includes(next)) edits.push({ at: token.offset, replace: "x" });
    }
  });
  return edits;
}

/** A PyYAML error found by a check of its own, at an original offset. */
interface Found {
  readonly at: number;
  readonly error: () => YamlError | YamlCrash;
}

/** Spans (original offsets) where PyYAML reads any character as content: quoted scalars, block bodies, comments. */
function contentSpans(cst: CST.Token[], patched: Patched): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const add = (from: number, length: number): void => {
    spans.push([patched.toOrig(from), patched.toOrig(from + length)]);
  };
  walkCst(cst, (token) => {
    if (token.type === "comment" || token.type === "single-quoted-scalar" || token.type === "double-quoted-scalar") {
      add(token.offset, token.source.length);
    } else if (token.type === "block-scalar") {
      const last = token.props[token.props.length - 1];
      const bodyStart = last === undefined ? token.offset : last.offset + ("source" in last ? last.source.length : 0);
      add(bodyStart, token.source.length);
    }
  });
  return spans.sort((a, b) => a[0] - b[0]);
}

function inSpans(spans: Array<[number, number]>, at: number): boolean {
  return spans.some(([from, to]) => at >= from && at < to);
}

/**
 * What PyYAML refuses and eemeli yaml accepts, or refuses at another place, checked on the parsed text. Each
 * finding carries the original offset PyYAML reports it at.
 */
function pyyamlChecks(src: Source, patched: Patched, cst: CST.Token[], directiveStarts: number[]): Found[] {
  const found: Found[] = [];
  const text = src.text;
  const spans = contentSpans(cst, patched);
  // A tab is content only inside a quoted scalar, a block scalar's body or a comment: PyYAML's scanner skips only
  // spaces between tokens, and a plain scalar ends at a tab.
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\t" && !inSpans(spans, i)) {
      const at = i;
      found.push({
        at,
        error: () =>
          src.error(
            "ScannerError",
            "while scanning for the next token",
            src.mark(at),
            "found character '\\t' that cannot start any token",
            src.mark(at),
          ),
      });
      break;
    }
  }
  walkCst(cst, (token) => {
    if (token.type !== "tag") return;
    const tagAt = patched.toOrig(token.offset);
    let end = patched.toOrig(token.offset + token.source.length);
    const uri = "-;/?:@&=+$,_.!~*'()[]%";
    const absorbed = (ch: string): boolean => isAnchorChar(ch) || uri.includes(ch);
    if (token.source.startsWith("!<") || "\0 \r\n\x85\u2028\u2029".includes(text[end] ?? "\0")) return;
    let swallowed = "";
    while (end < text.length && absorbed(text[end] ?? " ")) swallowed += text[end++] ?? "";
    const after = text[end] ?? "\0";
    const at = end;
    if (!"\0 \r\n\x85\u2028\u2029".includes(after)) {
      found.push({
        at,
        error: () =>
          src.error("ScannerError", "while scanning a tag", src.mark(tagAt), `expected ' ', but found ${pyStrRepr(after)}`, src.mark(at)),
      });
      return;
    }
    // The tag took a flow indicator: an unclosed collection fails at the end of the stream, else the tag is unknown.
    const unclosed = swallowed.includes("]") || swallowed.includes("}");
    const streamEnd = nextTokenOffset(text, text.length);
    found.push({
      at: unclosed ? streamEnd : tagAt,
      error: () =>
        unclosed
          ? src.error("ParserError", null, null, "expected ',' or a closing bracket, but got '<stream end>'", src.mark(streamEnd))
          : src.error(
              "ConstructorError",
              null,
              null,
              `could not determine a constructor for the tag ${pyStrRepr((token.source.startsWith("!!") ? TAG_PREFIX + token.source.slice(2) : token.source) + swallowed)}`,
              src.mark(tagAt),
            ),
    });
  });
  const directives = new Set<number>();
  walkCst(cst, (token) => {
    if (token.type === "directive") directives.add(patched.toOrig(token.offset));
    if (token.type === "anchor" || token.type === "alias") {
      const at = patched.toOrig(token.offset);
      const name = token.source.slice(1);
      let k = 0;
      while (k < name.length && isAnchorChar(name[k] ?? "")) k++;
      if (k < name.length || k === 0) {
        const bad = patched.toOrig(token.offset + 1 + k);
        const what = token.type === "anchor" ? "an anchor" : "an alias";
        const ch = name[k] ?? "\0";
        found.push({
          at: bad,
          error: () =>
            src.error(
              "ScannerError",
              `while scanning ${what}`,
              src.mark(at),
              `expected alphabetic or numeric character, but found ${pyStrRepr(ch)}`,
              src.mark(bad),
            ),
        });
      }
    }
  });
  // A `%` in column 0 is a directive to PyYAML wherever it is, unless it is content: its name must be followed by
  // a space or a line break, and the directive lines must be followed by `---`.
  for (let i = 0; i < text.length; i++) {
    const lineStart = i === 0 || "\n\r\x85\u2028\u2029".includes(text[i - 1] ?? "") || (i === 1 && text[0] === "﻿");
    if (text[i] !== "%" || !lineStart || inSpans(spans, i)) continue;
    let j = i + 1;
    while (j < text.length && isAnchorChar(text[j] ?? "")) j++;
    const after = text[j] ?? "\0";
    const at = i;
    if (j === i + 1 || !"\0 \r\n\x85\u2028\u2029".includes(after)) {
      const bad = j;
      found.push({
        at: bad,
        error: () =>
          src.error(
            "ScannerError",
            "while scanning a directive",
            src.mark(at),
            `expected alphabetic or numeric character, but found ${pyStrRepr(after)}`,
            src.mark(bad),
          ),
      });
      break;
    }
    // The next token after this and any following directive lines.
    let next = i;
    for (;;) {
      while (next < text.length && !"\r\n\x85\u2028\u2029".includes(text[next] ?? "")) next++;
      next = nextTokenOffset(text, next);
      if (text[next] === "%" && "\n\r\x85\u2028\u2029".includes(text[next - 1] ?? "")) continue;
      break;
    }
    if (text.startsWith("---", next) && " \t\r\n\x85\u2028\u2029".includes(text[next + 3] ?? " ")) {
      directiveStarts.push(i);
      continue;
    }
    const foundAt = next;
    const what =
      next >= text.length ? "'<stream end>'" : text.startsWith("...", next) ? "'<document end>'" : "another token";
    found.push({
      at: foundAt,
      error: () => src.error("ParserError", null, null, `expected '<document start>', but found ${what}`, src.mark(foundAt)),
    });
    break;
  }
  return found;
}

/** Each document's `%YAML` and `%TAG` lines, as PyYAML's parser checks them. */
function directiveChecks(src: Source, patched: Patched, cst: CST.Token[]): Found[] {
  const found: Found[] = [];
  let sawYaml = false;
  const handles = new Set<string>();
  for (const token of cst) {
    if (token.type === "document") {
      sawYaml = false;
      handles.clear();
      continue;
    }
    if (token.type !== "directive") continue;
    const at = patched.toOrig(token.offset);
    const parts = token.source.split(" ").filter((p) => p !== "");
    if (parts[0] === "%YAML") {
      if (sawYaml) {
        found.push({ at, error: () => src.error("ParserError", null, null, "found duplicate YAML directive", src.mark(at)) });
      }
      sawYaml = true;
      const major = (parts[1] ?? "").split(".")[0];
      if (major !== "1") {
        found.push({
          at,
          error: () =>
            src.error("ParserError", null, null, "found incompatible YAML document (version 1.* is required)", src.mark(at)),
        });
      }
    } else if (parts[0] === "%TAG") {
      const handle = parts[1] ?? "";
      if (handles.has(handle)) {
        found.push({
          at,
          error: () => src.error("ParserError", null, null, `duplicate tag handle ${pyStrRepr(handle)}`, src.mark(at)),
        });
      }
      handles.add(handle);
    }
  }
  return found;
}

/** The first significant token of a collection item, for a mapping's start mark. */
function itemStartOffset(item: CST.CollectionItem): number | null {
  for (const t of item.start) {
    if (t.type === "anchor" || t.type === "tag" || t.type === "explicit-key-ind") return t.offset;
  }
  if (item.key !== null && item.key !== undefined) return item.key.offset;
  const sep = item.sep?.find((t) => t.type === "map-value-ind");
  return sep?.offset ?? null;
}

/**
 * Mapping entries PyYAML refuses: a `:` with no key and no `?` (an empty implicit key), and an implicit key whose
 * `:` is more than 1024 characters (code points) after the key's start.
 */
function keyChecks(src: Source, patched: Patched, cst: CST.Token[]): Found[] {
  const found: Found[] = [];
  const orig = (offset: number): number => patched.toOrig(offset);
  const cp = (offset: number): number => src.mark(offset).pointer;
  walkCst(cst, (token) => {
    if (token.type !== "block-map" && token.type !== "flow-collection") return;
    const flow = token.type === "flow-collection";
    const isMapping = !flow || token.start.source === "{";
    const open = orig(token.offset);
    const mapStart = token.type === "block-map" ? (itemStartOffset(token.items[0] ?? { start: [] }) ?? token.offset) : token.offset;
    token.items.forEach((item, index) => {
      const colon = item.sep?.find((t) => t.type === "map-value-ind");
      if (colon === undefined) return;
      const explicit = item.start.some((t) => t.type === "explicit-key-ind");
      if (explicit) return;
      const at = orig(colon.offset);
      if (item.key === null || item.key === undefined) {
        // `&a : v` is an empty key with an anchor: PyYAML's simple key starts at the anchor.
        if (item.start.some((t) => t.type === "anchor" || t.type === "tag")) return;
        found.push({
          at,
          error: () =>
            flow
              ? src.error("ParserError", "while parsing a flow node", src.mark(at), "expected the node content, but found ':'", src.mark(at))
              : src.error(
                  "ParserError",
                  "while parsing a block mapping",
                  src.mark(orig(mapStart)),
                  "expected <block end>, but found ':'",
                  src.mark(at),
                ),
        });
        return;
      }
      const props = item.start.filter((t) => t.type === "anchor" || t.type === "tag").map((t) => t.offset);
      const keyStart = orig(Math.min(item.key.offset, ...props));
      if (cp(at) - cp(keyStart) <= 1024) return;
      found.push({
        at,
        error: () => {
          if (flow) {
            const close = isMapping ? "'}'" : "']'";
            return src.error(
              "ParserError",
              `while parsing a flow ${isMapping ? "mapping" : "sequence"}`,
              src.mark(open),
              `expected ',' or ${close}, but got ':'`,
              src.mark(at),
            );
          }
          if (index > 0) {
            return src.error("ScannerError", "while scanning a simple key", src.mark(keyStart), "could not find expected ':'", src.mark(at));
          }
          return src.error("ScannerError", null, null, "mapping values are not allowed here", src.mark(at));
        },
      });
    });
  });
  return found;
}

/** Where PyYAML's scan of an unclosed quoted scalar stops: a document marker's line, or the end. */
function quotedFailure(text: string, open: number): number {
  const quote = text[open];
  let i = open + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === quote && !(quote === "'" && text[i + 1] === "'")) return i;
    if (quote === "'" && ch === "'") {
      i += 2;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "\n") {
      i++;
      if (isDocumentMarker(text, i)) return i;
      continue;
    }
    i++;
  }
  return text.length;
}

/** A `\\UXXXXXXXX` escape with eight hex digits past U+10FFFF: Python's chr() raises ValueError on it. */
function outOfRangeEscape(text: string, near: number): number | null {
  let at = near;
  while (at > 0 && text[at] !== "\\") at--;
  if (text[at + 1] !== "U") return null;
  let value = 0;
  for (let k = 2; k < 10; k++) {
    const digit = "0123456789abcdef".indexOf((text[at + k] ?? "").toLowerCase());
    if (digit < 0) return null;
    value = value * 16 + digit;
  }
  return value > 0x10ffff ? at : null;
}

/** Where PyYAML would report an eemeli yaml parse error, as an original offset. */
function parseErrorOffset(error: ParseErrorInfo, patched: Patched): number {
  const text = patched.text;
  let at = error.pos[0];
  switch (error.code) {
    case "BAD_INDENT":
      while (text[at] === " ") at++;
      break;
    case "MISSING_CHAR":
      if (error.message.startsWith("Missing closing")) {
        const quote = error.message.startsWith("Missing closing \"") ? '"' : "'";
        let open = at;
        while (open > 0 && text[open] !== quote) open--;
        at = quotedFailure(text, open);
      } else if (error.message.startsWith("Implicit map keys need to be followed by map values")) {
        let i = at;
        while (i < text.length && text[i] !== "\n") i++;
        at = nextTokenOffset(text, i);
      }
      break;
    case "MULTILINE_IMPLICIT_KEY":
    case "KEY_OVER_1024_CHARS":
      at = error.pos[1];
      break;
    case "BLOCK_AS_IMPLICIT_KEY": {
      let i = at;
      while (i < text.length && !(text[i] === ":" && " \n".includes(text[i + 1] ?? "\n"))) i++;
      at = i;
      break;
    }
    case "BAD_DQ_ESCAPE": {
      while (at > 0 && text[at] !== "\\") at--;
      const kind = text[at + 1] ?? "";
      const width = kind === "x" ? 2 : kind === "u" ? 4 : kind === "U" ? 8 : 0;
      // PyYAML reports an unknown escape at its letter, a short hex escape just after its letter.
      at += width > 0 ? 2 : 1;
      break;
    }
    default:
      break;
  }
  return patched.toOrig(at);
}

// ---------------------------------------------------------------------------------------------------------------
// Building the node graph from eemeli yaml's document

type YDoc = Document.Parsed;

interface PropToken {
  readonly offset: number;
  taken: boolean;
}

/** Every anchor and tag token in the CST, in source order. */
function propTokens(tokens: CST.Token[]): PropToken[] {
  const out: PropToken[] = [];
  walkCst(tokens, (token) => {
    if (token.type === "anchor" || token.type === "tag") out.push({ offset: token.offset, taken: false });
  });
  return out.sort((a, b) => a.offset - b.offset);
}

interface Pending {
  readonly ynode: YamlNode;
  /** where the node's own text starts (after its properties) */
  readonly valueOffset: number;
  readonly depth: number;
  readonly props: number;
  propStart: number | null;
}

/** PyYAML's start mark (a patched offset) for each eemeli node: its first property, else where its content starts. */
function nodeStarts(contents: YamlNode | null, props: PropToken[], text: string): Map<YamlNode, number> {
  const pending: Pending[] = [];
  const firstChild = new Map<YamlNode, YamlNode>();
  const explicitKeyAt = new Map<YamlNode, number>();
  const walk = (node: unknown, depth: number): void => {
    if (isAlias(node)) {
      pending.push({ ynode: node, valueOffset: (node.range ?? [0])[0], depth, props: 0, propStart: null });
      return;
    }
    if (isScalar(node) || isMap(node) || isSeq(node)) {
      const range = node.range ?? [0, 0, 0];
      const own = (node.anchor !== undefined ? 1 : 0) + (node.tag !== undefined ? 1 : 0);
      const src = node.srcToken;
      pending.push({ ynode: node, valueOffset: src?.offset ?? range[0], depth, props: own, propStart: null });
      if (isMap(node)) {
        const first = node.items[0];
        if (first !== undefined) {
          const ind = first.srcToken?.start.find((t) => t.type === "explicit-key-ind");
          if (ind !== undefined) explicitKeyAt.set(node, ind.offset);
          if (isScalar(first.key) || isMap(first.key) || isSeq(first.key) || isAlias(first.key)) {
            firstChild.set(node, first.key);
          }
        }
        for (const pair of node.items) {
          walk(pair.key, depth + 1);
          walk(pair.value, depth + 1);
        }
      } else if (isSeq(node)) {
        for (const item of node.items) {
          if (isPair(item)) {
            walk(item.key, depth + 1);
            walk(item.value, depth + 1);
          } else {
            walk(item, depth + 1);
          }
        }
      }
    }
  };
  walk(contents, 0);
  // Props sit immediately before the content they belong to. Taking, in content order and innermost first, the
  // nearest untaken property tokens gives each node its own: a block mapping and its first key share a content
  // offset, and the key's properties are the nearer ones.
  const order = [...pending].sort((a, b) => a.valueOffset - b.valueOffset || b.depth - a.depth);
  for (const p of order) {
    let need = p.props;
    for (let k = props.length - 1; k >= 0 && need > 0; k--) {
      const tok = props[k];
      if (tok === undefined || tok.taken || tok.offset >= p.valueOffset) continue;
      tok.taken = true;
      p.propStart = tok.offset;
      need--;
    }
  }
  const byNode = new Map<YamlNode, Pending>();
  for (const p of pending) byNode.set(p.ynode, p);
  const starts = new Map<YamlNode, number>();
  const startOf = (node: YamlNode): number => {
    const known = starts.get(node);
    if (known !== undefined) return known;
    const p = byNode.get(node);
    let start = p?.propStart ?? p?.valueOffset ?? 0;
    if (p !== undefined && p.propStart === null) {
      const child = firstChild.get(node);
      if (child !== undefined) start = Math.min(start, startOf(child));
      const ind = explicitKeyAt.get(node);
      if (ind !== undefined) start = Math.min(start, ind);
      if (isScalar(node) && node.srcToken === undefined) start = emptyScalarMark(text, start);
    }
    starts.set(node, start);
    return start;
  };
  for (const p of pending) startOf(p.ynode);
  return starts;
}

/**
 * process_empty_scalar's mark: right after the `:`, `-` or `?` that the empty node follows on its line, else the
 * next token (a value missing after `? key`, or in `{a}`).
 */
function emptyScalarMark(text: string, offset: number): number {
  let i = offset;
  while (i > 0 && text[i - 1] === " ") i--;
  const before = text[i - 1];
  if (before === ":" || before === "-" || before === "?") return i;
  return nextTokenOffset(text, offset);
}

/** The offset of the next token: past spaces, line breaks and comments. */
function nextTokenOffset(text: string, offset: number): number {
  let i = offset;
  for (;;) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\x85" || ch === "\u2028" || ch === "\u2029") {
      i++;
    } else if (ch === "#") {
      while (i < text.length && !"\n\r\x85\u2028\u2029".includes(text[i] ?? "")) i++;
    } else {
      return i;
    }
  }
}

function isHex(ch: string | undefined): boolean {
  return ch !== undefined && ch !== "" && "0123456789abcdefABCDEF".includes(ch);
}

/** PyYAML's tag: URI escapes (%xx, UTF-8) decoded, as scan_tag_uri does. */
function decodeTag(tag: string): string {
  if (!tag.includes("%")) return tag;
  let out = "";
  for (let i = 0; i < tag.length; ) {
    if (tag[i] !== "%") {
      out += tag[i];
      i++;
      continue;
    }
    const bytes: number[] = [];
    while (tag[i] === "%" && isHex(tag[i + 1]) && isHex(tag[i + 2])) {
      bytes.push(Number.parseInt(tag.slice(i + 1, i + 3), 16));
      i += 3;
    }
    if (bytes.length === 0) {
      out += "%";
      i++;
      continue;
    }
    out += new TextDecoder("utf-8", { fatal: false }).decode(Uint8Array.from(bytes));
  }
  return out;
}

class Builder {
  private readonly src: Source;
  private readonly patched: Patched;
  private readonly starts: Map<YamlNode, number>;
  private readonly anchors = new Map<string, PNode>();
  constructor(src: Source, patched: Patched, starts: Map<YamlNode, number>) {
    this.src = src;
    this.patched = patched;
    this.starts = starts;
  }

  private startOf(node: YamlNode): number {
    return this.patched.toOrig(this.starts.get(node) ?? node.range?.[0] ?? 0);
  }

  private tagName(node: YamlNode): string | null {
    const tag = "tag" in node ? node.tag : undefined;
    return typeof tag === "string" ? decodeTag(tag) : null;
  }

  private register(anchor: string | undefined, node: PNode): void {
    if (anchor === undefined) return;
    const first = this.anchors.get(anchor);
    if (first !== undefined) {
      throw this.src.error(
        "ComposerError",
        `found duplicate anchor ${pyStrRepr(anchor)}; first occurrence`,
        this.src.mark(first.start),
        "second occurrence",
        this.src.mark(node.start),
      );
    }
    this.anchors.set(anchor, node);
  }

  /**
   * A scalar's text. eemeli yaml's is PyYAML's except where the original holds LS or PS (U+2028, U+2029), which
   * PyYAML takes for line breaks it keeps when folding: a quoted scalar is then rescanned as PyYAML does.
   */
  private scalarText(node: {
    source?: string;
    type?: string | undefined;
    range?: [number, number, number] | null;
    srcToken?: CST.Token;
  }): string {
    const fallback = node.source ?? "";
    const from = this.patched.toOrig(node.range?.[0] ?? 0);
    const to = this.patched.toOrig(node.range?.[1] ?? 0);
    const raw = this.src.text.slice(from, to);
    if (!raw.includes("\u2028") && !raw.includes("\u2029")) return fallback;
    if (node.type === "QUOTE_DOUBLE" || node.type === "QUOTE_SINGLE") {
      return pyFlowScalar(raw, node.type === "QUOTE_DOUBLE") ?? fallback;
    }
    if (node.type === "PLAIN") return pyPlainScalar(raw);
    const token = node.srcToken;
    if (token?.type === "block-scalar") {
      return pyBlockScalar(this.src.text, this.patched.toOrig(token.offset), token.indent) ?? fallback;
    }
    return fallback;
  }

  /** An empty plain scalar (a missing key or value) at a patched offset. */
  private empty(at: number): ScalarNode {
    return { kind: "scalar", tag: resolveScalar("", [true, false]), value: "", start: this.patched.toOrig(at), shared: "" };
  }

  /** A pair's missing value: after its `:`, else at the next token after the key. */
  private missingValue(pair: { key: unknown; srcToken?: CST.CollectionItem }): ScalarNode {
    const colon = pair.srcToken?.sep?.find((t) => t.type === "map-value-ind");
    if (colon !== undefined) return this.empty(colon.offset + 1);
    const key = pair.key;
    const keyEnd = isScalar(key) || isMap(key) || isSeq(key) || isAlias(key) ? (key.range?.[1] ?? 0) : 0;
    const ind = pair.srcToken?.start.find((t) => t.type === "explicit-key-ind");
    const from = Math.max(keyEnd, ind === undefined ? 0 : ind.offset + 1);
    return this.empty(nextTokenOffset(this.patched.text, from));
  }

  private missingKey(pair: { srcToken?: CST.CollectionItem }): ScalarNode {
    const ind = pair.srcToken?.start.find((t) => t.type === "explicit-key-ind");
    return this.empty(ind === undefined ? 0 : ind.offset + 1);
  }

  private composePair(pair: { key: unknown; value: unknown; srcToken?: CST.CollectionItem }): [PNode, PNode] {
    const key = pair.key === null || pair.key === undefined ? this.missingKey(pair) : this.compose(pair.key);
    const value = pair.value === null || pair.value === undefined ? this.missingValue(pair) : this.compose(pair.value);
    return [key, value];
  }

  compose(node: unknown): PNode {
    if (isAlias(node)) {
      // An empty alias name is PyYAML's scanner error (pyyamlChecks), raised before any composing.
      if (node.source === "") return this.empty((node.range ?? [0])[0]);
      const target = this.anchors.get(node.source);
      if (target === undefined) {
        throw this.src.error(
          "ComposerError",
          null,
          null,
          `found undefined alias ${pyStrRepr(node.source)}`,
          this.src.mark(this.patched.toOrig((node.range ?? [0])[0])),
        );
      }
      return target;
    }
    if (isScalar(node)) {
      const tag = this.tagName(node);
      const offset = node.srcToken?.offset;
      const dash = offset !== undefined && this.patched.dashes.has(offset);
      const value = dash ? "-" : this.scalarText(node);
      const plain = node.type === "PLAIN";
      const implicit: Implicit =
        (plain && tag === null) || tag === "!" ? [true, false] : tag === null ? [false, true] : [false, false];
      const out: ScalarNode = {
        kind: "scalar",
        tag: tag === null || tag === "!" ? resolveScalar(value, implicit) : tag,
        value,
        start: this.startOf(node),
        shared: sharedIdentity(value, node.type, this.patched.text, node.range?.[0] ?? 0, node.range?.[1] ?? 0),
      };
      this.register(node.anchor, out);
      return out;
    }
    if (isSeq(node)) {
      const tag = this.tagName(node);
      const out: SequenceNode = {
        kind: "sequence",
        tag: tag === null || tag === "!" ? SEQ_TAG : tag,
        value: [],
        start: this.startOf(node),
      };
      this.register(node.anchor, out);
      for (const item of node.items) {
        if (isPair(item)) {
          // A pair in a flow sequence (`[a: 1]`) is a single-pair mapping that starts at its key.
          const pair = this.composePair(item);
          out.value.push({ kind: "mapping", tag: MAP_TAG, value: [pair], start: pair[0].start });
        } else {
          out.value.push(this.compose(item));
        }
      }
      return out;
    }
    if (isMap(node)) {
      const tag = this.tagName(node);
      const out: MappingNode = {
        kind: "mapping",
        tag: tag === null || tag === "!" ? MAP_TAG : tag,
        value: [],
        start: this.startOf(node),
      };
      this.register(node.anchor, out);
      for (const pair of node.items) out.value.push(this.composePair(pair));
      return out;
    }
    throw new Error("_yaml11: unexpected node from the parser");
  }
}

const PY_BREAKS = "\r\n\x85\u2028\u2029";
const ESCAPE_REPLACEMENTS: Record<string, string> = {
  "0": "\0", a: "\x07", b: "\x08", t: "\t", "\t": "\t", n: "\n", v: "\x0b", f: "\x0c", r: "\r", e: "\x1b", " ": " ",
  '"': '"', "/": "/", "\\": "\\", N: "\x85", _: "\xa0", L: "\u2028", P: "\u2029",
};
const ESCAPE_CODES: Record<string, number> = { x: 2, u: 4, U: 8 };

/**
 * PyYAML's scan_flow_scalar on a quoted scalar's source (quotes included) that eemeli yaml already accepted: the
 * value, with LS and PS kept where PyYAML keeps them. Null if the source is not what was expected.
 */
function pyFlowScalar(raw: string, double: boolean): string | null {
  const cps = [...raw];
  let i = 1;
  let out = "";
  const lineBreak = (): string => {
    const ch = cps[i] ?? "";
    if (ch === "\r" && cps[i + 1] === "\n") {
      i += 2;
      return "\n";
    }
    i++;
    return ch === "\r" || ch === "\n" || ch === "\x85" ? "\n" : ch;
  };
  const breaks = (): string => {
    let got = "";
    for (;;) {
      while (cps[i] === " " || cps[i] === "\t") i++;
      if (PY_BREAKS.includes(cps[i] ?? "\0") && cps[i] !== undefined) got += lineBreak();
      else return got;
    }
  };
  for (let guard = 0; guard < cps.length + 2; guard++) {
    // non-spaces
    for (;;) {
      while (i < cps.length && !`'"\\\0 \t${PY_BREAKS}`.includes(cps[i] ?? "")) out += cps[i++] ?? "";
      const ch = cps[i] ?? "";
      if (!double && ch === "'" && cps[i + 1] === "'") {
        out += "'";
        i += 2;
      } else if ((double && ch === "'") || (!double && (ch === '"' || ch === "\\"))) {
        out += ch;
        i++;
      } else if (double && ch === "\\") {
        i++;
        const esc = cps[i] ?? "";
        const replacement = ESCAPE_REPLACEMENTS[esc];
        const width = ESCAPE_CODES[esc];
        if (replacement !== undefined) {
          out += replacement;
          i++;
        } else if (width !== undefined) {
          i++;
          out += String.fromCodePoint(Number.parseInt(cps.slice(i, i + width).join(""), 16));
          i += width;
        } else if (PY_BREAKS.includes(esc) && esc !== "") {
          lineBreak();
          out += breaks();
        } else {
          return null;
        }
      } else {
        break;
      }
    }
    if (cps[i] === (double ? '"' : "'")) return out;
    if (i >= cps.length) return null;
    // spaces
    let ws = "";
    while (cps[i] === " " || cps[i] === "\t") ws += cps[i++] ?? "";
    const ch = cps[i] ?? "";
    if (ch !== "" && PY_BREAKS.includes(ch)) {
      const first = lineBreak();
      const more = breaks();
      if (first !== "\n") out += first;
      else if (more === "") out += " ";
      out += more;
    } else {
      out += ws;
    }
  }
  return null;
}

/** scan_line_break at `i` of `cps`: the break PyYAML yields and the index after it, or null if none is there. */
function pyLineBreak(cps: string[], i: number): [string, number] | null {
  const ch = cps[i];
  if (ch === "\r" && cps[i + 1] === "\n") return ["\n", i + 2];
  if (ch === "\r" || ch === "\n" || ch === "\x85") return ["\n", i + 1];
  if (ch === " " || ch === " ") return [ch, i + 1];
  return null;
}

/** PyYAML's scan_plain value for a plain scalar's source eemeli yaml accepted (only its folding differs). */
function pyPlainScalar(raw: string): string {
  const cps = [...raw];
  let out = "";
  let i = 0;
  while (i < cps.length) {
    let ws = "";
    while (cps[i] === " " || cps[i] === "\t") ws += cps[i++] ?? "";
    const first = pyLineBreak(cps, i);
    if (first === null) {
      if (i >= cps.length) break;
      out += ws;
      while (i < cps.length && cps[i] !== " " && cps[i] !== "\t" && pyLineBreak(cps, i) === null) out += cps[i++] ?? "";
      continue;
    }
    i = first[1];
    let more = "";
    for (;;) {
      while (cps[i] === " ") i++;
      const next = pyLineBreak(cps, i);
      if (next === null) break;
      more += next[0];
      i = next[1];
    }
    if (first[0] !== "\n") out += first[0];
    else if (more === "") out += " ";
    out += more;
  }
  return out;
}

/**
 * PyYAML's scan_block_scalar on the original text from the `|` or `>` at `header`, inside a block whose
 * indentation is `parentIndent`. Null if the header is not what was expected.
 */
function pyBlockScalar(text: string, header: number, parentIndent: number): string | null {
  const cps = [...text.slice(header)];
  let lineStart = header;
  while (lineStart > 0 && !"\n\r\x85  ".includes(text[lineStart - 1] ?? "")) lineStart--;
  let column = [...text.slice(lineStart, header)].length;
  let i = 0;
  const forward = (n = 1): void => {
    for (let k = 0; k < n; k++) {
      const br = pyLineBreak(cps, i);
      if (br !== null) {
        i = br[1];
        column = 0;
      } else {
        i++;
        column++;
      }
    }
  };
  const folding = cps[0] === ">";
  forward();
  let chomping: boolean | null = null;
  let increment: number | null = null;
  for (let k = 0; k < 2; k++) {
    const ch = cps[i] ?? "";
    if ((ch === "+" || ch === "-") && chomping === null) {
      chomping = ch === "+";
      forward();
    } else if (ch >= "1" && ch <= "9" && ch.length === 1 && increment === null) {
      increment = Number(ch);
      forward();
    }
  }
  while (cps[i] === " ") forward();
  if (cps[i] === "#") while (i < cps.length && pyLineBreak(cps, i) === null) forward();
  const headerBreak = pyLineBreak(cps, i);
  if (headerBreak === null) return null;
  i = headerBreak[1];
  column = 0;
  const minIndent = Math.max(1, parentIndent + 1);
  const scanBreaks = (indent: number): string[] => {
    const got: string[] = [];
    while (column < indent && cps[i] === " ") forward();
    for (;;) {
      const br = pyLineBreak(cps, i);
      if (br === null) return got;
      got.push(br[0]);
      i = br[1];
      column = 0;
      while (column < indent && cps[i] === " ") forward();
    }
  };
  let indent: number;
  let breaks: string[];
  if (increment === null) {
    breaks = [];
    let maxIndent = 0;
    for (;;) {
      const br = pyLineBreak(cps, i);
      if (br !== null) {
        breaks.push(br[0]);
        i = br[1];
        column = 0;
      } else if (cps[i] === " ") {
        forward();
        if (column > maxIndent) maxIndent = column;
      } else {
        break;
      }
    }
    indent = Math.max(minIndent, maxIndent);
  } else {
    indent = minIndent + increment - 1;
    breaks = scanBreaks(indent);
  }
  let out = "";
  let lineBreak = "";
  while (column === indent && i < cps.length) {
    out += breaks.join("");
    const leadingNonSpace = cps[i] !== " " && cps[i] !== "\t";
    while (i < cps.length && pyLineBreak(cps, i) === null) {
      out += cps[i] ?? "";
      i++;
      column++;
    }
    const br = pyLineBreak(cps, i);
    lineBreak = br === null ? "" : br[0];
    if (br !== null) {
      i = br[1];
      column = 0;
    }
    breaks = scanBreaks(indent);
    if (column === indent && i < cps.length) {
      if (folding && lineBreak === "\n" && leadingNonSpace && cps[i] !== " " && cps[i] !== "\t") {
        if (breaks.length === 0) out += " ";
      } else {
        out += lineBreak;
      }
    } else {
      break;
    }
  }
  if (chomping !== false) out += lineBreak;
  if (chomping === true) out += breaks.join("");
  return out;
}

/** ScalarNode.shared: see there. */
function sharedIdentity(value: string, style: string | undefined, text: string, from: number, to: number): string | null {
  const cps = [...value];
  if (cps.length === 0) return "";
  if (cps.length === 1 && (cps[0]?.codePointAt(0) ?? 0x100) < 0x100) return value;
  if (style === "QUOTE_DOUBLE" && (value === "\u2028" || value === "\u2029")) {
    const raw = text.slice(from, to);
    if (raw === '"\\L"' || raw === '"\\P"') return `escape:${value}`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// The constructor: SafeConstructor, with convert_suite's construct_mapping registered for tag:yaml.org,2002:map

/** What a Python constructor returns: the object, and for a generator constructor the rest of its body. */
interface Built {
  readonly data: YamlValue;
  readonly rest?: () => void;
}

/** float('nan') as SafeConstructor.nan_value: one object, so two `.nan` keys are the same key to `in`. */
const NAN_SINGLETON = "nan:singleton";

class Constructor {
  private readonly src: Source;
  private readonly constructed = new Map<PNode, YamlValue>();
  private readonly recursive = new Set<PNode>();
  private stateGenerators: Array<() => void> = [];
  /** nodes whose value is SafeConstructor.nan_value */
  private readonly nanSingletons = new Set<PNode>();

  constructor(src: Source) {
    this.src = src;
  }

  constructDocument(node: PNode): YamlValue {
    const data = this.constructObject(node);
    while (this.stateGenerators.length > 0) {
      const generators = this.stateGenerators;
      this.stateGenerators = [];
      for (const rest of generators) rest();
    }
    return data;
  }

  private constructObject(node: PNode): YamlValue {
    if (this.constructed.has(node)) return this.constructed.get(node) ?? null;
    if (this.recursive.has(node)) {
      throw this.err(null, null, "found unconstructable recursive node", node.start);
    }
    this.recursive.add(node);
    const built = this.dispatch(node);
    if (built.rest !== undefined) this.stateGenerators.push(built.rest);
    this.constructed.set(node, built.data);
    this.recursive.delete(node);
    return built.data;
  }

  /** The hash of a constructed key, with Python's identity rule for NaN (`x in s` is true for the same object). */
  private hashOf(key: YamlValue, node: PNode): string | null {
    const x = typeof key === "number" ? key : key instanceof PyFloat ? key.value : null;
    if (x !== null && Number.isNaN(x)) {
      return this.nanSingletons.has(node) ? NAN_SINGLETON : `nan:node:${this.nodeId(node)}`;
    }
    return hashKey(key);
  }
  private readonly ids = new Map<PNode, number>();
  private nodeId(node: PNode): number {
    let id = this.ids.get(node);
    if (id === undefined) {
      id = this.ids.size;
      this.ids.set(node, id);
    }
    return id;
  }

  private err(context: string | null, contextAt: number | null, problem: string, problemAt: number): YamlError {
    return this.src.error(
      "ConstructorError",
      context,
      contextAt === null ? null : this.src.mark(contextAt),
      problem,
      this.src.mark(problemAt),
    );
  }

  private dispatch(node: PNode): Built {
    switch (node.tag) {
      case `${TAG_PREFIX}null`:
        this.constructScalar(node);
        return { data: null };
      case `${TAG_PREFIX}bool`:
        return { data: this.constructBool(node) };
      case `${TAG_PREFIX}int`:
        return { data: this.constructInt(node) };
      case `${TAG_PREFIX}float`:
        return { data: this.constructFloat(node) };
      case `${TAG_PREFIX}binary`:
        return { data: this.constructBinary(node) };
      case `${TAG_PREFIX}timestamp`:
        return { data: this.constructTimestamp(node) };
      case `${TAG_PREFIX}omap`:
        return this.constructPairs(node, "while constructing an ordered map");
      case `${TAG_PREFIX}pairs`:
        return this.constructPairs(node, "while constructing pairs");
      case `${TAG_PREFIX}set`: {
        const data = new PySet();
        return {
          data,
          rest: () => {
            const value = this.safeConstructMapping(node);
            for (const [key, hash] of value) data.add(key, hash);
          },
        };
      }
      case STR_TAG:
        return { data: this.constructScalar(node) };
      case SEQ_TAG: {
        const data: YamlValue[] = [];
        return { data, rest: () => data.push(...this.constructSequence(node)) };
      }
      case MAP_TAG:
        return { data: this.strictConstructMapping(node) };
      default:
        throw this.err(null, null, `could not determine a constructor for the tag ${pyStrRepr(node.tag)}`, node.start);
    }
  }

  /** SafeConstructor.construct_scalar: a mapping with a `=` key stands for that key's value. */
  private constructScalar(node: PNode): string {
    if (node.kind === "mapping") {
      for (const [keyNode, valueNode] of node.value) {
        if (keyNode.tag === VALUE_TAG) return this.constructScalar(valueNode);
      }
    }
    if (node.kind !== "scalar") {
      throw this.err(null, null, `expected a scalar node, but found ${node.kind}`, node.start);
    }
    return node.value;
  }

  private constructSequence(node: PNode): YamlValue[] {
    if (node.kind !== "sequence") {
      throw this.err(null, null, `expected a sequence node, but found ${node.kind}`, node.start);
    }
    return node.value.map((child) => this.constructObject(child));
  }

  /** convert_suite.strict_loader's construct_mapping: refuse a duplicate key, then SafeLoader's. */
  private strictConstructMapping(node: PNode): PyDict {
    // `for key_node, _ in node.value`: what Python makes of a scalar's str or a sequence's node list
    if (node.kind === "scalar" && node.value !== "") {
      throw new YamlCrash("ValueError", "not enough values to unpack (expected 2, got 1)");
    }
    if (node.kind === "sequence" && node.value[0] !== undefined) {
      throw new YamlCrash("TypeError", `cannot unpack non-iterable ${NODE_CLASS[node.value[0].kind]} object`);
    }
    if (node.kind === "mapping") {
      const seen = new Set<string>();
      for (const [keyNode] of node.value) {
        const key = this.constructObject(keyNode);
        const hash = this.hashOf(key, keyNode);
        if (hash === null) continue; // an unhashable key: SafeLoader rejects it next
        const duplicate = seen.has(hash);
        seen.add(hash);
        if (duplicate) {
          throw this.err(
            null,
            null,
            `duplicate key ${pyRepr(key)}: YAML keeps only the last, so the earlier value would vanish silently`,
            keyNode.start,
          );
        }
      }
    }
    const dict = new PyDict();
    for (const [key, hash, value] of this.safeConstructMappingWithValues(node)) dict.setItem(key, value, hash);
    return dict;
  }

  /** SafeConstructor.construct_mapping's keys and hashes (a set needs no values). */
  private safeConstructMapping(node: PNode): Array<[YamlValue, string]> {
    return this.safeConstructMappingWithValues(node).map(([key, hash]) => [key, hash]);
  }

  /**
   * SafeConstructor.construct_mapping (flatten merges, then BaseConstructor's). Returns the dict's entries in
   * order with Python's `mapping[key] = value` applied: an equal key keeps its first place and object.
   */
  private safeConstructMappingWithValues(node: PNode): Array<[YamlValue, string, YamlValue]> {
    if (node.kind === "mapping") this.flattenMapping(node);
    if (node.kind !== "mapping") {
      throw this.err(null, null, `expected a mapping node, but found ${node.kind}`, node.start);
    }
    const out: Array<[YamlValue, string, YamlValue]> = [];
    const at = new Map<string, number>();
    for (const [keyNode, valueNode] of node.value) {
      const key = this.constructObject(keyNode);
      const hash = this.hashOf(key, keyNode);
      if (hash === null) {
        throw this.err("while constructing a mapping", node.start, "found unhashable key", keyNode.start);
      }
      const value = this.constructObject(valueNode);
      const slot = at.get(hash);
      const entry = slot === undefined ? undefined : out[slot];
      if (entry !== undefined) {
        entry[2] = value;
      } else {
        at.set(hash, out.length);
        out.push([key, hash, value]);
      }
    }
    return out;
  }

  /** SafeConstructor.flatten_mapping (PyYAML 6.0.4): merge keys spliced in front, `=` keys made str. */
  private flattenMapping(node: MappingNode): void {
    const merge: Array<[PNode, PNode]> = [];
    const mergeKeyIds = new Set<string>();
    const keyId = (keyNode: PNode): string =>
      keyNode.kind === "scalar" && keyNode.shared !== null ? `v:${keyNode.shared}` : `n:${this.nodeId(keyNode)}`;
    const take = (pairs: Array<[PNode, PNode]>): void => {
      for (const pair of pairs) {
        const id = keyId(pair[0]);
        if (!mergeKeyIds.has(id)) {
          mergeKeyIds.add(id);
          merge.push(pair);
        }
      }
    };
    let index = 0;
    while (index < node.value.length) {
      const pair = node.value[index];
      if (pair === undefined) break;
      const [keyNode, valueNode] = pair;
      if (keyNode.tag === MERGE_TAG) {
        node.value.splice(index, 1);
        if (valueNode.kind === "mapping") {
          this.flattenMapping(valueNode);
          take(valueNode.value);
        } else if (valueNode.kind === "sequence") {
          for (const subnode of valueNode.value) {
            if (subnode.kind !== "mapping") {
              throw this.err(
                "while constructing a mapping",
                node.start,
                `expected a mapping for merging, but found ${subnode.kind}`,
                subnode.start,
              );
            }
            this.flattenMapping(subnode);
            take(subnode.value);
          }
        } else {
          throw this.err(
            "while constructing a mapping",
            node.start,
            `expected a mapping or list of mappings for merging, but found ${valueNode.kind}`,
            valueNode.start,
          );
        }
      } else if (keyNode.tag === VALUE_TAG) {
        keyNode.tag = STR_TAG;
        index++;
      } else {
        index++;
      }
    }
    if (merge.length > 0) node.value = [...merge, ...node.value];
  }

  private constructPairs(node: PNode, context: string): Built {
    const data: YamlValue[] = [];
    return {
      data,
      rest: () => {
        if (node.kind !== "sequence") {
          throw this.err(context, node.start, `expected a sequence, but found ${node.kind}`, node.start);
        }
        for (const subnode of node.value) {
          if (subnode.kind !== "mapping") {
            throw this.err(context, node.start, `expected a mapping of length 1, but found ${subnode.kind}`, subnode.start);
          }
          if (subnode.value.length !== 1) {
            throw this.err(
              context,
              node.start,
              `expected a single mapping item, but found ${subnode.value.length} items`,
              subnode.start,
            );
          }
          const [keyNode, valueNode] = subnode.value[0] ?? [subnode, subnode];
          const key = this.constructObject(keyNode);
          const value = this.constructObject(valueNode);
          data.push([key, value]);
        }
      },
    };
  }

  private constructBool(node: PNode): boolean {
    const value = this.constructScalar(node);
    const lower = value.toLowerCase();
    const word = BOOL_VALUES.get(lower);
    if (word === undefined) throw new YamlCrash("KeyError", pyStrRepr(lower));
    return word;
  }

  private constructInt(node: PNode): number | bigint {
    let value = this.constructScalar(node).replaceAll("_", "");
    const first = pyIndex0(value);
    const sign = first === "-" ? -1n : 1n;
    if ("+-".includes(first)) value = value.slice(1);
    let result: bigint;
    if (value === "0") {
      return 0;
    } else if (value.startsWith("0b")) {
      result = sign * pyInt(value.slice(2), 2);
    } else if (value.startsWith("0x")) {
      result = sign * pyInt(value.slice(2), 16);
    } else if (pyIndex0(value) === "0") {
      result = sign * pyInt(value, 8);
    } else if (value.includes(":")) {
      const digits = value.split(":").map((part) => pyInt(part, 10));
      digits.reverse();
      let base = 1n;
      let total = 0n;
      for (const digit of digits) {
        total += digit * base;
        base *= 60n;
      }
      result = sign * total;
    } else {
      result = sign * pyInt(value, 10);
    }
    return intValue(result);
  }

  private constructFloat(node: PNode): number | PyFloat {
    let value = this.constructScalar(node).replaceAll("_", "").toLowerCase();
    const first = pyIndex0(value);
    const sign = first === "-" ? -1 : 1;
    if ("+-".includes(first)) value = value.slice(1);
    if (value === ".inf") return sign * Infinity;
    if (value === ".nan") {
      this.nanSingletons.add(node);
      return NaN;
    }
    if (value.includes(":")) {
      const digits = value.split(":").map((part) => pyFloatParse(part));
      digits.reverse();
      let base = 1;
      let total = 0.0;
      for (const digit of digits) {
        total += digit * base;
        base *= 60;
      }
      return floatValue(sign * total);
    }
    return floatValue(sign * pyFloatParse(value));
  }

  private constructBinary(node: PNode): Uint8Array {
    const value = this.constructScalar(node);
    const bad = firstNonAscii(value);
    if (bad !== null) {
      throw this.err(null, null, `failed to convert base64 data into ascii: ${bad}`, node.start);
    }
    const decoded = a2bBase64(value);
    if (typeof decoded === "string") {
      throw this.err(null, null, `failed to decode base64 data: ${decoded}`, node.start);
    }
    return decoded;
  }

  private constructTimestamp(node: PNode): YamlDate | YamlDateTime {
    this.constructScalar(node);
    if (node.kind !== "scalar") {
      throw new YamlCrash("TypeError", `expected string or bytes-like object, got 'list'`);
    }
    const m = matchTimestamp(node.value);
    if (m === null) throw new YamlCrash("AttributeError", "'NoneType' object has no attribute 'groupdict'");
    const year = Number(m.year);
    const month = Number(m.month);
    const day = Number(m.day);
    if (m.hour === null || m.hour === "") {
      checkDate(year, month, day);
      return new YamlDate(year, month, day);
    }
    const hour = Number(m.hour);
    const minute = Number(m.minute);
    const second = Number(m.second);
    let fraction = 0;
    if (m.fraction !== null && m.fraction !== "") fraction = Number(m.fraction.slice(0, 6).padEnd(6, "0"));
    let offset: number | null = null;
    if (m.tzSign !== null) {
      const delta = (Number(m.tzHour) * 60 + Number(m.tzMinute ?? "0")) * 60 * (m.tzSign === "-" ? -1 : 1);
      if (delta <= -86400 || delta >= 86400) {
        throw new YamlCrash(
          "ValueError",
          "offset must be a timedelta strictly between -timedelta(hours=24) and timedelta(hours=24), " +
            `not ${timedeltaRepr(delta)}.`,
        );
      }
      offset = delta;
    } else if (m.tz !== null && m.tz !== "") {
      offset = 0;
    }
    checkDate(year, month, day);
    if (hour < 0 || hour > 23) throw new YamlCrash("ValueError", "hour must be in 0..23");
    if (minute < 0 || minute > 59) throw new YamlCrash("ValueError", "minute must be in 0..59");
    if (second < 0 || second > 59) throw new YamlCrash("ValueError", "second must be in 0..59");
    return new YamlDateTime(year, month, day, hour, minute, second, fraction, offset);
  }
}

const BOOL_VALUES = new Map<string, boolean>([
  ["yes", true], ["no", false], ["true", true], ["false", false], ["on", true], ["off", false],
]);

/** `value[0]` in Python: IndexError on "". */
function pyIndex0(value: string): string {
  const first = value.codePointAt(0);
  if (first === undefined) throw new YamlCrash("IndexError", "string index out of range");
  return String.fromCodePoint(first);
}

function intValue(x: bigint): number | bigint {
  return x >= -9007199254740991n && x <= 9007199254740991n ? Number(x) : x;
}

function floatValue(x: number): number | PyFloat {
  return Number.isInteger(x) ? new PyFloat(x) : x;
}

// ---------------------------------------------------------------------------------------------------------------
// Python's int(), float(), base64.decodebytes() and datetime checks, for what SafeConstructor hands them

/** Python's str.isspace() set, which int() and float() strip around a number. */
const PY_SPACE = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003,
  0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

/** A Unicode decimal digit's value (category Nd), or -1. Nd runs are blocks of ten starting at a zero. */
function decimalValue(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp >= 0x30 && cp <= 0x39) return cp - 0x30;
  if (cp < 0x80 || !ND.test(ch)) return -1;
  // Adjacent runs (e.g. U+1D7CE–U+1D7FF) are each ten long, so the offset within the run is mod 10.
  let runStart = cp;
  while (runStart > 0 && ND.test(String.fromCodePoint(runStart - 1))) runStart--;
  return (cp - runStart) % 10;
}
// Unicode category tests on one code point: no ASCII-class equivalent exists, and they decide no verdict
// (docs/ts-port-handoff.md §2). Unanchored: the caller passes exactly one character.
const ND = /\p{Nd}/u;

/**
 * _PyUnicode_TransformDecimalAndSpaceToASCII: Unicode spaces become " ", decimal digits their ASCII digit; any
 * other non-ASCII character makes the literal invalid (null).
 */
function toAsciiNumber(s: string): string | null {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x80) out += ch;
    else if (PY_SPACE.has(cp)) out += " ";
    else {
      const d = decimalValue(ch);
      if (d < 0) return null;
      out += String(d);
    }
  }
  return out;
}

const ASCII_SPACE = " \t\n\x0b\x0c\r";
function stripAscii(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && ASCII_SPACE.includes(s[a] ?? "")) a++;
  while (b > a && ASCII_SPACE.includes(s[b - 1] ?? "")) b--;
  return s.slice(a, b);
}

/** Python's int(s, base) for bases 2, 8, 10, 16 (PyYAML strips `_` first, so none reach here). */
function pyInt(s: string, base: 2 | 8 | 10 | 16): bigint {
  const fail = (): YamlCrash => {
    let repr = pyStrRepr(s);
    if ([...repr].length > 200) repr = [...repr].slice(0, 200).join("");
    return new YamlCrash("ValueError", `invalid literal for int() with base ${base}: ${repr}`);
  };
  const ascii = toAsciiNumber(s);
  if (ascii === null) throw fail();
  let body = stripAscii(ascii);
  let negative = false;
  if (body.startsWith("-") || body.startsWith("+")) {
    negative = body.startsWith("-");
    body = body.slice(1);
  }
  const prefix = { 2: "0b", 8: "0o", 10: "", 16: "0x" }[base];
  if (prefix !== "" && body.toLowerCase().startsWith(prefix)) {
    body = body.slice(2);
    if (body.startsWith("_")) body = body.slice(1);
  }
  if (body === "") throw fail();
  const alphabet = "0123456789abcdef".slice(0, base);
  let digits = 0;
  for (let k = 0; k < body.length; k++) {
    const ch = (body[k] ?? "").toLowerCase();
    if (ch === "_" && k > 0 && body[k - 1] !== "_" && k < body.length - 1) continue;
    if (!alphabet.includes(ch)) throw fail();
    digits++;
  }
  if (base === 10 && digits > 4300) {
    throw new YamlCrash(
      "ValueError",
      `Exceeds the limit (4300 digits) for integer string conversion: value has ${digits} digits; ` +
        "use sys.set_int_max_str_digits() to increase the limit",
    );
  }
  const clean = body.replaceAll("_", "");
  const value = BigInt(base === 10 ? clean : `0${prefix === "" ? "" : prefix[1]}${clean}`);
  return negative ? -value : value;
}

/** Python's float(s): decimal forms, inf/infinity/nan, surrounding whitespace, Unicode digits. */
function pyFloatParse(s: string): number {
  const fail = (): YamlCrash => new YamlCrash("ValueError", `could not convert string to float: ${pyStrRepr(s)}`);
  const ascii = toAsciiNumber(s);
  if (ascii === null) throw fail();
  const body = stripAscii(ascii);
  const sc = new Scan(body.toLowerCase());
  const negative = sc.peek() === "-";
  sc.eat("-+");
  const rest = sc.s.slice(sc.i);
  if (rest === "inf" || rest === "infinity") return negative ? -Infinity : Infinity;
  if (rest === "nan") return NaN;
  const intDigits = sc.many(DIGITS);
  let fracDigits = 0;
  if (sc.lit(".")) fracDigits = sc.many(DIGITS);
  if (intDigits + fracDigits === 0) throw fail();
  if (sc.eat("e")) {
    sc.eat("-+");
    if (sc.many(DIGITS) === 0) throw fail();
  }
  if (!sc.done) throw fail();
  return Number(body);
}

/** UnicodeEncodeError's text for str.encode('ascii'), or null when the text is ASCII. */
function firstNonAscii(s: string): string | null {
  const cps = [...s];
  const start = cps.findIndex((ch) => (ch.codePointAt(0) ?? 0) > 0x7f);
  if (start < 0) return null;
  let end = start;
  while (end < cps.length && (cps[end]?.codePointAt(0) ?? 0) > 0x7f) end++;
  if (end - start === 1) {
    const cp = cps[start]?.codePointAt(0) ?? 0;
    const esc = cp <= 0xff ? `\\x${hex2(cp, 2)}` : cp <= 0xffff ? `\\u${hex2(cp, 4)}` : `\\U${hex2(cp, 8)}`;
    return `'ascii' codec can't encode character '${esc}' in position ${start}: ordinal not in range(128)`;
  }
  return `'ascii' codec can't encode characters in position ${start}-${end - 1}: ordinal not in range(128)`;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** binascii.a2b_base64 in its default (non-strict) mode: bytes, or the binascii.Error message. */
function a2bBase64(s: string): Uint8Array | string {
  const out: number[] = [];
  let quadPos = 0;
  let leftChar = 0;
  let pads = 0;
  for (const ch of s) {
    if (ch === "=") {
      if (quadPos >= 2 && quadPos + ++pads >= 4) return Uint8Array.from(out);
      continue;
    }
    const v = B64.indexOf(ch);
    if (v < 0) continue;
    pads = 0;
    switch (quadPos) {
      case 0:
        quadPos = 1;
        leftChar = v;
        break;
      case 1:
        quadPos = 2;
        out.push(((leftChar << 2) | (v >> 4)) & 0xff);
        leftChar = v & 0x0f;
        break;
      case 2:
        quadPos = 3;
        out.push(((leftChar << 4) | (v >> 2)) & 0xff);
        leftChar = v & 0x03;
        break;
      default:
        quadPos = 0;
        out.push(((leftChar << 6) | v) & 0xff);
        leftChar = 0;
        break;
    }
  }
  if (quadPos === 1) {
    return (
      "Invalid base64-encoded string: number of data characters " +
      `(${(Math.floor(out.length / 3) * 4) + 1}) cannot be 1 more than a multiple of 4`
    );
  }
  if (quadPos !== 0) return "Incorrect padding";
  return Uint8Array.from(out);
}

function isLeap(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
function daysIn(year: number, month: number): number {
  return month === 2 && isLeap(year) ? 29 : (DAYS_IN_MONTH[month] ?? 0);
}
/** Days from 0001-01-01 to the first of `month` in `year`. */
function daysBefore(year: number, month: number): number {
  const y = year - 1;
  let days = y * 365 + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400);
  for (let m = 1; m < month; m++) days += daysIn(year, m);
  return days;
}
function checkDate(year: number, month: number, day: number): void {
  if (year < 1 || year > 9999) throw new YamlCrash("ValueError", `year ${year} is out of range`);
  if (month < 1 || month > 12) throw new YamlCrash("ValueError", "month must be in 1..12");
  if (day < 1 || day > daysIn(year, month)) throw new YamlCrash("ValueError", "day is out of range for month");
}

/** repr(datetime.timedelta(seconds=s)) for a whole number of seconds. */
function timedeltaRepr(totalSeconds: number): string {
  const days = Math.floor(totalSeconds / 86400);
  const seconds = totalSeconds - days * 86400;
  const parts: string[] = [];
  if (days !== 0) parts.push(`days=${days}`);
  if (seconds !== 0) parts.push(`seconds=${seconds}`);
  return `datetime.timedelta(${parts.length > 0 ? parts.join(", ") : "0"})`;
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}
function hex2(n: number, width: number): string {
  return n.toString(16).padStart(width, "0");
}
function hex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += hex2(b, 2);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// repr(), for the messages that quote a key or a tag. A stand-in for stage 0b's _pystr.pyRepr, which supersedes it.

// Python's str.isprintable() is false for these categories (and true for U+0020).
const NOT_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

/** repr(str). */
export function pyStrRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (cp < 0x20 || cp === 0x7f) out += `\\x${hex2(cp, 2)}`;
    else if (cp < 0x7f) out += ch;
    else if (NOT_PRINTABLE.test(ch) || (cp >= 0xd800 && cp <= 0xdfff)) {
      out += cp <= 0xff ? `\\x${hex2(cp, 2)}` : cp <= 0xffff ? `\\u${hex2(cp, 4)}` : `\\U${hex2(cp, 8)}`;
    } else out += ch;
  }
  return out + quote;
}

/** repr(float), Python's shortest round-trip form. */
export function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (x === Infinity) return "inf";
  if (x === -Infinity) return "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mantissa = "", expText = "0"] = x.toExponential().split("e");
  const exp = Number(expText);
  const negative = mantissa.startsWith("-");
  const digits = mantissa.replace("-", "").replace(".", "");
  let out: string;
  if (exp < -4 || exp >= 16) {
    const frac = digits.slice(1);
    out = `${digits[0] ?? ""}${frac === "" ? "" : `.${frac}`}e${exp < 0 ? "-" : "+"}${pad(Math.abs(exp), 2)}`;
  } else if (exp < 0) {
    out = `0.${"0".repeat(-exp - 1)}${digits}`;
  } else if (digits.length <= exp + 1) {
    out = `${digits}${"0".repeat(exp + 1 - digits.length)}.0`;
  } else {
    out = `${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
  }
  return negative ? `-${out}` : out;
}

/** repr(bytes). */
function pyBytesRepr(bytes: Uint8Array): string {
  const hasSingle = bytes.includes(0x27);
  const quote = hasSingle && !bytes.includes(0x22) ? '"' : "'";
  let out = `b${quote}`;
  for (const b of bytes) {
    const ch = String.fromCharCode(b);
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (b === 0x09) out += "\\t";
    else if (b === 0x0a) out += "\\n";
    else if (b === 0x0d) out += "\\r";
    else if (b < 0x20 || b >= 0x7f) out += `\\x${hex2(b, 2)}`;
    else out += ch;
  }
  return out + quote;
}

/** repr() of a hashable value (what a mapping key can be). */
export function pyRepr(value: YamlValue): string {
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : pyFloatRepr(value);
  if (value instanceof PyFloat) return pyFloatRepr(value.value);
  if (typeof value === "string") return pyStrRepr(value);
  if (value instanceof Uint8Array) return pyBytesRepr(value);
  if (value instanceof YamlDateTime || value instanceof YamlDate) return value.pyRepr();
  return "<unhashable>";
}

// ---------------------------------------------------------------------------------------------------------------
// The loader

/** PyYAML's Reader.NON_PRINTABLE complement: what a str may hold. */
function isYamlPrintable(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0x7e) ||
    cp === 0x85 ||
    (cp >= 0xa0 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

const PARSE_OPTIONS = {
  version: "1.1",
  schema: "failsafe",
  keepSourceTokens: true,
  uniqueKeys: false,
  strict: true,
  prettyErrors: false,
  merge: false,
} as const;

/** eemeli yaml errors PyYAML does not raise, or raises by a check here instead (pyyamlChecks, keyChecks). */
function isOwnCheck(error: ParseErrorInfo, text: string): boolean {
  const columnZero = error.pos[0] === 0 || text[error.pos[0] - 1] === "\n";
  return (
    error.code === "KEY_OVER_1024_CHARS" ||
    (columnZero && error.message.startsWith("Plain value cannot start with directive indicator character")) ||
    error.message.startsWith("Anchor cannot be an empty string") ||
    error.message.startsWith("Alias cannot be an empty string")
  );
}

interface ParseErrorInfo {
  readonly code: string;
  readonly pos: [number, number];
  readonly message: string;
}

interface Parsed {
  readonly docs: YDoc[];
  readonly errors: ParseErrorInfo[];
  readonly cst: CST.Token[];
}

function parse(text: string): Parsed {
  const parsed = parseAllDocuments(text, PARSE_OPTIONS);
  const docs: YDoc[] = Array.isArray(parsed) ? parsed : [];
  const errors = (Array.isArray(parsed) ? parsed.flatMap((d) => d.errors) : (parsed as unknown as { errors: Array<{ code: string; pos: [number, number]; message: string }> }).errors).map((e) => ({
    code: e.code,
    pos: e.pos,
    message: e.message.split("\n")[0] ?? "",
  }));
  return { docs, errors, cst: [...new Parser().parse(text)] };
}

/** Parse, patch what eemeli yaml tokenizes unlike PyYAML, and parse again, until nothing is left to patch. */
function parsePatched(original: string): { patched: Patched; parsed: Parsed } {
  let patched = Patched.of(original);
  let parsed = parse(patched.text);
  for (let round = 0; round < 1000; round++) {
    const edits = findEdits(patched.text, parsed.cst);
    if (edits.length === 0) edits.push(...indentationEdits(patched.text, parsed.cst, parsed.errors));
    if (edits.length === 0) break;
    patched = patched.apply(edits);
    parsed = parse(patched.text);
  }
  return { patched, parsed };
}

/** `yaml.load(text, Loader=convert_suite.strict_loader(yaml))`. Throws YamlError or YamlCrash. */
export function loadYaml(text: string): YamlValue {
  // Reader: a character PyYAML refuses fails before anything is parsed.
  let position = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (!isYamlPrintable(cp) || (cp >= 0xd800 && cp <= 0xdfff)) {
      throw new YamlError(
        "ReaderError",
        `unacceptable character #x${hex2(cp, 4)}: special characters are not allowed\n` +
          `  in "<unicode string>", position ${position}`,
        null,
        null,
      );
    }
    position++;
  }
  const src = new Source(text);
  const { patched, parsed } = parsePatched(text);
  const { docs, errors, cst } = parsed;

  // PyYAML's documents: the first CST document, then each later one that has a `---` (one without, but with
  // content, is PyYAML's "expected '<document start>'"; one with neither is the room between `...` markers).
  const found: Found[] = [];
  const top = cst.filter((t) => t.type === "document" || t.type === "doc-end" || t.type === "directive");
  let limit = Infinity;
  let second: number | null = null;
  let firstDoc = -1;
  let directiveAt: number | null = null;
  let docIndex = -1;
  for (const [k, token] of top.entries()) {
    if (token.type === "directive") {
      directiveAt ??= token.offset;
      continue;
    }
    if (token.type !== "document") continue;
    docIndex++;
    const hasStart = token.start.some((t) => t.type === "doc-start");
    const hasValue = token.value !== undefined;
    const startAt = patched.toOrig(directiveAt ?? token.offset);
    directiveAt = null;
    if (firstDoc < 0) {
      if (!hasStart && !hasValue && top[k + 1]?.type === "doc-end") {
        const end = patched.toOrig(top[k + 1]?.offset ?? 0);
        found.push({
          at: end,
          error: () =>
            src.error(
              "ParserError",
              "while parsing a block node",
              src.mark(end),
              "expected the node content, but found '<document end>'",
              src.mark(end),
            ),
        });
      }
      firstDoc = docIndex;
      continue;
    }
    if (hasStart) {
      second = startAt;
      limit = startAt;
      break;
    }
    if (hasValue) {
      const at = patched.toOrig(token.value?.offset ?? token.offset);
      found.push({
        at,
        error: () => src.error("ParserError", null, null, "expected '<document start>', but found another node", src.mark(at)),
      });
      limit = at + 1;
      break;
    }
  }
  const directiveStarts: number[] = [];
  found.push(
    ...pyyamlChecks(src, patched, cst, directiveStarts),
    ...directiveChecks(src, patched, cst),
    ...keyChecks(src, patched, cst),
  );
  // A directive line after the first document's content ends it, and the `---` after starts a second one.
  const firstToken = cst.filter((t) => t.type === "document")[firstDoc];
  const contentAt = firstToken?.type === "document" && firstToken.value !== undefined ? patched.toOrig(firstToken.value.offset) : null;
  for (const at of directiveStarts) {
    if (contentAt !== null && at > contentAt && at < limit) {
      second = at;
      limit = at;
    }
  }
  for (const error of errors) {
    if (isOwnCheck(error, patched.text)) continue;
    const at = parseErrorOffset(error, patched);
    const escape = error.code === "BAD_DQ_ESCAPE" ? outOfRangeEscape(patched.text, error.pos[0]) : null;
    found.push({
      at,
      error: () =>
        escape !== null
          ? new YamlCrash("ValueError", "chr() arg not in range(0x110000)")
          : src.error(error.code === "BAD_DQ_ESCAPE" ? "ScannerError" : "ParserError", null, null, error.message, src.mark(at)),
    });
  }
  const doc = firstDoc < 0 ? undefined : docs[firstDoc];

  // Composing the first document raises its composer errors (an undefined alias, a duplicate anchor) in text
  // order, interleaved with the parse: whichever of the two comes first is PyYAML's error.
  let root: PNode | null = null;
  let composeError: YamlError | null = null;
  if (doc !== undefined) {
    try {
      const starts = nodeStarts(doc.contents, propTokens(cst), patched.text);
      root = new Builder(src, patched, starts).compose(doc.contents);
    } catch (err) {
      if (!(err instanceof YamlError)) throw err;
      composeError = err;
    }
  }
  const candidates = found.filter((f) => f.at <= limit).sort((a, b) => a.at - b.at);
  const earliest = candidates[0];
  if (earliest !== undefined) {
    const composeAt = composeError?.problemMark?.pointer;
    if (composeError === null || composeAt === undefined || src.mark(earliest.at).pointer <= composeAt) {
      throw earliest.error();
    }
  }
  if (composeError !== null) throw composeError;
  if (root === null) return null;
  if (second !== null) {
    throw src.error(
      "ComposerError",
      "expected a single document in the stream",
      src.mark(root.start),
      "but found another document",
      src.mark(second),
    );
  }
  return new Constructor(src).constructDocument(root);
}
