// PyYAML 6.0.4's scanner, parser and composer checks, ported to find what yaml.load would raise on a text and
// where: _yaml11.ts runs it first, so every YAMLError it reports has PyYAML's class, message and marks. It builds
// no values: eemeli yaml (the vendored parser) still decides the document's structure and scalars, this only
// decides whether PyYAML refuses the text and with which error. A port of scanner.py, parser.py and
// composer.compose_node / get_single_node, function for function; values a check never reads are not kept.
import { strRepr } from "./_pystr.ts";

/** A PyYAML Mark: 0-based line and column, and the code-point index. */
export interface ScanMark {
  readonly line: number;
  readonly column: number;
  readonly pointer: number;
}

/** A MarkedYAMLError PyYAML would raise. */
export interface ScanFailure {
  readonly kind: "yaml";
  readonly pyClass: "ScannerError" | "ParserError" | "ComposerError";
  readonly context: string | null;
  readonly contextMark: ScanMark | null;
  readonly problem: string;
  readonly problemMark: ScanMark;
}

/** Another exception the scan raises (chr() of a code point past U+10FFFF in a `\U` escape). */
export interface ScanCrash {
  readonly kind: "crash";
  readonly pyClass: string;
  readonly message: string;
}

class Raise extends Error {
  readonly failure: ScanFailure | ScanCrash;
  constructor(failure: ScanFailure | ScanCrash) {
    super("pyyaml error");
    this.failure = failure;
  }
}

function fail(
  pyClass: ScanFailure["pyClass"],
  context: string | null,
  contextMark: ScanMark | null,
  problem: string,
  problemMark: ScanMark,
): Raise {
  return new Raise({ kind: "yaml", pyClass, context, contextMark, problem, problemMark });
}


const BREAKS = "\r\n\x85  ";
const BREAKS_Z = "\0\r\n\x85  ";
const BLANK_Z = "\0 \t\r\n\x85  ";
const SPACE_BREAKS_Z = "\0 \r\n\x85  ";

type TokenId =
  | "<directive>"
  | "<document start>"
  | "<document end>"
  | "<stream start>"
  | "<stream end>"
  | "<block sequence start>"
  | "<block mapping start>"
  | "<block end>"
  | "["
  | "{"
  | "]"
  | "}"
  | "?"
  | ":"
  | "-"
  | ","
  | "<alias>"
  | "<anchor>"
  | "<tag>"
  | "<scalar>";

interface Token {
  readonly id: TokenId;
  readonly start: ScanMark;
  readonly end: ScanMark;
  /** directive name, alias/anchor name, scalar plainness */
  readonly name?: string;
  readonly major?: number;
  readonly handle?: string | null;
  readonly suffix?: string;
  readonly prefix?: string;
  readonly plain?: boolean;
}

interface SimpleKey {
  readonly tokenNumber: number;
  readonly required: boolean;
  readonly index: number;
  readonly line: number;
  readonly mark: ScanMark;
  readonly column: number;
}

function isWordChar(ch: string): boolean {
  return (ch >= "0" && ch <= "9") || (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "-" || ch === "_";
}
const URI_EXTRA = "-;/?:@&=+$,_.!~*'()[]%";
const HEX = "0123456789ABCDEFabcdef";

class Scanner {
  private readonly buffer: string[];
  private pointer = 0;
  private line = 0;
  private column = 0;
  private done = false;
  private flowLevel = 0;
  private readonly tokens: Token[] = [];
  private tokensTaken = 0;
  private indent = -1;
  private readonly indents: number[] = [];
  private allowSimpleKey = true;
  private readonly possibleSimpleKeys = new Map<number, SimpleKey>();

  constructor(buffer: string[]) {
    this.buffer = buffer;
    const mark = this.mark();
    this.tokens.push({ id: "<stream start>", start: mark, end: mark });
  }

  // Reader
  private peek(index = 0): string {
    return this.buffer[this.pointer + index] ?? "\0";
  }
  private prefix(length: number): string {
    return this.buffer.slice(this.pointer, this.pointer + length).join("");
  }
  private forward(length = 1): void {
    for (let k = 0; k < length; k++) {
      const ch = this.buffer[this.pointer] ?? "\0";
      this.pointer++;
      if (ch === "\n" || ch === "\x85" || ch === " " || ch === " " || (ch === "\r" && this.buffer[this.pointer] !== "\n")) {
        this.line++;
        this.column = 0;
      } else if (ch !== "﻿") {
        this.column++;
      }
    }
  }
  private mark(): ScanMark {
    return { line: this.line, column: this.column, pointer: this.pointer };
  }

  // Public
  checkToken(...ids: TokenId[]): boolean {
    while (this.needMoreTokens()) this.fetchMoreTokens();
    const first = this.tokens[0];
    if (first === undefined) return false;
    return ids.length === 0 || ids.includes(first.id);
  }
  peekToken(): Token {
    while (this.needMoreTokens()) this.fetchMoreTokens();
    const first = this.tokens[0];
    if (first === undefined) throw new Error("no token");
    return first;
  }
  getToken(): Token {
    while (this.needMoreTokens()) this.fetchMoreTokens();
    const first = this.tokens.shift();
    if (first === undefined) throw new Error("no token");
    this.tokensTaken++;
    return first;
  }

  private needMoreTokens(): boolean {
    if (this.done) return false;
    if (this.tokens.length === 0) return true;
    this.stalePossibleSimpleKeys();
    return this.nextPossibleSimpleKey() === this.tokensTaken;
  }

  private fetchMoreTokens(): void {
    this.scanToNextToken();
    this.stalePossibleSimpleKeys();
    this.unwindIndent(this.column);
    const ch = this.peek();
    if (ch === "\0") return this.fetchStreamEnd();
    if (ch === "%" && this.column === 0) return this.fetchDirective();
    if (ch === "-" && this.checkDocumentIndicator("---")) return this.fetchDocumentIndicator("<document start>");
    if (ch === "." && this.checkDocumentIndicator("...")) return this.fetchDocumentIndicator("<document end>");
    if (ch === "[") return this.fetchFlowCollectionStart("[");
    if (ch === "{") return this.fetchFlowCollectionStart("{");
    if (ch === "]") return this.fetchFlowCollectionEnd("]");
    if (ch === "}") return this.fetchFlowCollectionEnd("}");
    if (ch === ",") return this.fetchFlowEntry();
    if (ch === "-" && BLANK_Z.includes(this.peek(1))) return this.fetchBlockEntry();
    if (ch === "?" && (this.flowLevel > 0 || BLANK_Z.includes(this.peek(1)))) return this.fetchKey();
    if (ch === ":" && (this.flowLevel > 0 || BLANK_Z.includes(this.peek(1)))) return this.fetchValue();
    if (ch === "*") return this.fetchAnchor("<alias>");
    if (ch === "&") return this.fetchAnchor("<anchor>");
    if (ch === "!") return this.fetchTag();
    if (ch === "|" && this.flowLevel === 0) return this.fetchBlockScalar(false);
    if (ch === ">" && this.flowLevel === 0) return this.fetchBlockScalar(true);
    if (ch === "'") return this.fetchFlowScalar(false);
    if (ch === '"') return this.fetchFlowScalar(true);
    if (this.checkPlain()) return this.fetchPlain();
    throw fail("ScannerError", "while scanning for the next token", null, `found character ${strRepr(ch)} that cannot start any token`, this.mark());
  }

  private nextPossibleSimpleKey(): number | null {
    let min: number | null = null;
    for (const key of this.possibleSimpleKeys.values()) if (min === null || key.tokenNumber < min) min = key.tokenNumber;
    return min;
  }

  private stalePossibleSimpleKeys(): void {
    for (const [level, key] of [...this.possibleSimpleKeys]) {
      if (key.line !== this.line || this.pointer - key.index > 1024) {
        if (key.required) throw fail("ScannerError", "while scanning a simple key", key.mark, "could not find expected ':'", this.mark());
        this.possibleSimpleKeys.delete(level);
      }
    }
  }

  private savePossibleSimpleKey(): void {
    const required = this.flowLevel === 0 && this.indent === this.column;
    if (this.allowSimpleKey) {
      this.removePossibleSimpleKey();
      this.possibleSimpleKeys.set(this.flowLevel, {
        tokenNumber: this.tokensTaken + this.tokens.length,
        required,
        index: this.pointer,
        line: this.line,
        column: this.column,
        mark: this.mark(),
      });
    }
  }

  private removePossibleSimpleKey(): void {
    const key = this.possibleSimpleKeys.get(this.flowLevel);
    if (key !== undefined) {
      if (key.required) throw fail("ScannerError", "while scanning a simple key", key.mark, "could not find expected ':'", this.mark());
      this.possibleSimpleKeys.delete(this.flowLevel);
    }
  }

  private unwindIndent(column: number): void {
    if (this.flowLevel > 0) return;
    while (this.indent > column) {
      const mark = this.mark();
      this.indent = this.indents.pop() ?? -1;
      this.tokens.push({ id: "<block end>", start: mark, end: mark });
    }
  }

  private addIndent(column: number): boolean {
    if (this.indent < column) {
      this.indents.push(this.indent);
      this.indent = column;
      return true;
    }
    return false;
  }

  private fetchStreamEnd(): void {
    this.unwindIndent(-1);
    this.removePossibleSimpleKey();
    this.allowSimpleKey = false;
    this.possibleSimpleKeys.clear();
    const mark = this.mark();
    this.tokens.push({ id: "<stream end>", start: mark, end: mark });
    this.done = true;
  }

  private fetchDirective(): void {
    this.unwindIndent(-1);
    this.removePossibleSimpleKey();
    this.allowSimpleKey = false;
    this.tokens.push(this.scanDirective());
  }

  private checkDocumentIndicator(text: string): boolean {
    return this.column === 0 && this.prefix(3) === text && BLANK_Z.includes(this.peek(3));
  }

  private fetchDocumentIndicator(id: "<document start>" | "<document end>"): void {
    this.unwindIndent(-1);
    this.removePossibleSimpleKey();
    this.allowSimpleKey = false;
    const start = this.mark();
    this.forward(3);
    this.tokens.push({ id, start, end: this.mark() });
  }

  private fetchFlowCollectionStart(id: "[" | "{"): void {
    this.savePossibleSimpleKey();
    this.flowLevel++;
    this.allowSimpleKey = true;
    const start = this.mark();
    this.forward();
    this.tokens.push({ id, start, end: this.mark() });
  }

  private fetchFlowCollectionEnd(id: "]" | "}"): void {
    this.removePossibleSimpleKey();
    this.flowLevel--;
    this.allowSimpleKey = false;
    const start = this.mark();
    this.forward();
    this.tokens.push({ id, start, end: this.mark() });
  }

  private fetchFlowEntry(): void {
    this.allowSimpleKey = true;
    this.removePossibleSimpleKey();
    const start = this.mark();
    this.forward();
    this.tokens.push({ id: ",", start, end: this.mark() });
  }

  private fetchBlockEntry(): void {
    if (this.flowLevel === 0) {
      if (!this.allowSimpleKey) throw fail("ScannerError", null, null, "sequence entries are not allowed here", this.mark());
      if (this.addIndent(this.column)) {
        const mark = this.mark();
        this.tokens.push({ id: "<block sequence start>", start: mark, end: mark });
      }
    }
    this.allowSimpleKey = true;
    this.removePossibleSimpleKey();
    const start = this.mark();
    this.forward();
    this.tokens.push({ id: "-", start, end: this.mark() });
  }

  private fetchKey(): void {
    if (this.flowLevel === 0) {
      if (!this.allowSimpleKey) throw fail("ScannerError", null, null, "mapping keys are not allowed here", this.mark());
      if (this.addIndent(this.column)) {
        const mark = this.mark();
        this.tokens.push({ id: "<block mapping start>", start: mark, end: mark });
      }
    }
    this.allowSimpleKey = this.flowLevel === 0;
    this.removePossibleSimpleKey();
    const start = this.mark();
    this.forward();
    this.tokens.push({ id: "?", start, end: this.mark() });
  }

  private fetchValue(): void {
    const key = this.possibleSimpleKeys.get(this.flowLevel);
    if (key !== undefined) {
      this.possibleSimpleKeys.delete(this.flowLevel);
      this.tokens.splice(key.tokenNumber - this.tokensTaken, 0, { id: "?", start: key.mark, end: key.mark });
      if (this.flowLevel === 0 && this.addIndent(key.column)) {
        this.tokens.splice(key.tokenNumber - this.tokensTaken, 0, {
          id: "<block mapping start>",
          start: key.mark,
          end: key.mark,
        });
      }
      this.allowSimpleKey = false;
    } else {
      if (this.flowLevel === 0 && !this.allowSimpleKey) {
        throw fail("ScannerError", null, null, "mapping values are not allowed here", this.mark());
      }
      if (this.flowLevel === 0 && this.addIndent(this.column)) {
        const mark = this.mark();
        this.tokens.push({ id: "<block mapping start>", start: mark, end: mark });
      }
      this.allowSimpleKey = this.flowLevel === 0;
      this.removePossibleSimpleKey();
    }
    const start = this.mark();
    this.forward();
    this.tokens.push({ id: ":", start, end: this.mark() });
  }

  private fetchAnchor(id: "<alias>" | "<anchor>"): void {
    this.savePossibleSimpleKey();
    this.allowSimpleKey = false;
    this.tokens.push(this.scanAnchor(id));
  }

  private fetchTag(): void {
    this.savePossibleSimpleKey();
    this.allowSimpleKey = false;
    this.tokens.push(this.scanTag());
  }

  private fetchBlockScalar(folded: boolean): void {
    this.allowSimpleKey = true;
    this.removePossibleSimpleKey();
    this.tokens.push(this.scanBlockScalar(folded));
  }

  private fetchFlowScalar(double: boolean): void {
    this.savePossibleSimpleKey();
    this.allowSimpleKey = false;
    this.tokens.push(this.scanFlowScalar(double));
  }

  private fetchPlain(): void {
    this.savePossibleSimpleKey();
    this.allowSimpleKey = false;
    this.tokens.push(this.scanPlain());
  }

  private checkPlain(): boolean {
    const ch = this.peek();
    return (
      !"\0 \t\r\n\x85  -?:,[]{}#&*!|>'\"%@`".includes(ch) ||
      (!BLANK_Z.includes(this.peek(1)) && (ch === "-" || (this.flowLevel === 0 && (ch === "?" || ch === ":"))))
    );
  }

  private scanToNextToken(): void {
    if (this.pointer === 0 && this.peek() === "﻿") this.forward();
    for (;;) {
      while (this.peek() === " ") this.forward();
      if (this.peek() === "#") while (!BREAKS_Z.includes(this.peek())) this.forward();
      if (this.scanLineBreak() !== "") {
        if (this.flowLevel === 0) this.allowSimpleKey = true;
      } else {
        return;
      }
    }
  }

  private scanDirective(): Token {
    const start = this.mark();
    this.forward();
    const name = this.scanDirectiveName(start);
    let end: ScanMark;
    let major: number | undefined;
    let handle: string | undefined;
    if (name === "YAML") {
      major = this.scanYamlDirectiveValue(start);
      end = this.mark();
    } else if (name === "TAG") {
      handle = this.scanTagDirectiveValue(start);
      end = this.mark();
    } else {
      end = this.mark();
      while (!BREAKS_Z.includes(this.peek())) this.forward();
    }
    this.scanDirectiveIgnoredLine(start);
    return { id: "<directive>", start, end, name, ...(major === undefined ? {} : { major }), ...(handle === undefined ? {} : { handle }) };
  }

  private scanDirectiveName(start: ScanMark): string {
    let length = 0;
    while (isWordChar(this.peek(length))) length++;
    if (length === 0) {
      throw fail("ScannerError", "while scanning a directive", start, `expected alphabetic or numeric character, but found ${strRepr(this.peek())}`, this.mark());
    }
    const value = this.prefix(length);
    this.forward(length);
    if (!SPACE_BREAKS_Z.includes(this.peek())) {
      throw fail("ScannerError", "while scanning a directive", start, `expected alphabetic or numeric character, but found ${strRepr(this.peek())}`, this.mark());
    }
    return value;
  }

  private scanYamlDirectiveValue(start: ScanMark): number {
    while (this.peek() === " ") this.forward();
    const major = this.scanYamlDirectiveNumber(start);
    if (this.peek() !== ".") {
      throw fail("ScannerError", "while scanning a directive", start, `expected a digit or '.', but found ${strRepr(this.peek())}`, this.mark());
    }
    this.forward();
    this.scanYamlDirectiveNumber(start);
    if (!SPACE_BREAKS_Z.includes(this.peek())) {
      throw fail("ScannerError", "while scanning a directive", start, `expected a digit or ' ', but found ${strRepr(this.peek())}`, this.mark());
    }
    return major;
  }

  private scanYamlDirectiveNumber(start: ScanMark): number {
    const ch = this.peek();
    if (!(ch >= "0" && ch <= "9")) {
      throw fail("ScannerError", "while scanning a directive", start, `expected a digit, but found ${strRepr(ch)}`, this.mark());
    }
    let length = 0;
    while (this.peek(length) >= "0" && this.peek(length) <= "9") length++;
    const value = Number(this.prefix(length));
    this.forward(length);
    return value;
  }

  private scanTagDirectiveValue(start: ScanMark): string {
    while (this.peek() === " ") this.forward();
    const handle = this.scanTagHandle("directive", start);
    if (this.peek() !== " ") {
      throw fail("ScannerError", "while scanning a directive", start, `expected ' ', but found ${strRepr(this.peek())}`, this.mark());
    }
    while (this.peek() === " ") this.forward();
    this.scanTagUri("directive", start);
    if (!SPACE_BREAKS_Z.includes(this.peek())) {
      throw fail("ScannerError", "while scanning a directive", start, `expected ' ', but found ${strRepr(this.peek())}`, this.mark());
    }
    return handle;
  }

  private scanDirectiveIgnoredLine(start: ScanMark): void {
    while (this.peek() === " ") this.forward();
    if (this.peek() === "#") while (!BREAKS_Z.includes(this.peek())) this.forward();
    if (!BREAKS_Z.includes(this.peek())) {
      throw fail("ScannerError", "while scanning a directive", start, `expected a comment or a line break, but found ${strRepr(this.peek())}`, this.mark());
    }
    this.scanLineBreak();
  }

  private scanAnchor(id: "<alias>" | "<anchor>"): Token {
    const start = this.mark();
    const what = id === "<alias>" ? "alias" : "anchor";
    this.forward();
    let length = 0;
    while (isWordChar(this.peek(length))) length++;
    if (length === 0) {
      throw fail("ScannerError", `while scanning an ${what}`, start, `expected alphabetic or numeric character, but found ${strRepr(this.peek())}`, this.mark());
    }
    const name = this.prefix(length);
    this.forward(length);
    if (!"\0 \t\r\n\x85  ?:,]}%@`".includes(this.peek())) {
      throw fail("ScannerError", `while scanning an ${what}`, start, `expected alphabetic or numeric character, but found ${strRepr(this.peek())}`, this.mark());
    }
    return { id, start, end: this.mark(), name };
  }

  private scanTag(): Token {
    const start = this.mark();
    let ch = this.peek(1);
    let handle: string | null;
    let suffix: string;
    if (ch === "<") {
      handle = null;
      this.forward(2);
      suffix = this.scanTagUri("tag", start);
      if (this.peek() !== ">") {
        throw fail("ScannerError", "while parsing a tag", start, `expected '>', but found ${strRepr(this.peek())}`, this.mark());
      }
      this.forward();
    } else if (BLANK_Z.includes(ch)) {
      handle = null;
      suffix = "!";
      this.forward();
    } else {
      let length = 1;
      let useHandle = false;
      while (!SPACE_BREAKS_Z.includes(ch)) {
        if (ch === "!") {
          useHandle = true;
          break;
        }
        length++;
        ch = this.peek(length);
      }
      if (useHandle) {
        handle = this.scanTagHandle("tag", start);
      } else {
        handle = "!";
        this.forward();
      }
      suffix = this.scanTagUri("tag", start);
    }
    if (!SPACE_BREAKS_Z.includes(this.peek())) {
      throw fail("ScannerError", "while scanning a tag", start, `expected ' ', but found ${strRepr(this.peek())}`, this.mark());
    }
    return { id: "<tag>", start, end: this.mark(), handle, suffix };
  }

  private scanBlockScalar(folded: boolean): Token {
    void folded;
    const start = this.mark();
    this.forward();
    const increment = this.scanBlockScalarIndicators(start);
    this.scanBlockScalarIgnoredLine(start);
    let minIndent = this.indent + 1;
    if (minIndent < 1) minIndent = 1;
    let indent: number;
    let end: ScanMark;
    if (increment === null) {
      let maxIndent = 0;
      end = this.mark();
      while (" \r\n\x85  ".includes(this.peek()) && this.peek() !== "\0") {
        if (this.peek() !== " ") {
          this.scanLineBreak();
          end = this.mark();
        } else {
          this.forward();
          if (this.column > maxIndent) maxIndent = this.column;
        }
      }
      indent = Math.max(minIndent, maxIndent);
    } else {
      indent = minIndent + increment - 1;
      end = this.scanBlockScalarBreaks(indent);
    }
    while (this.column === indent && this.peek() !== "\0") {
      while (!BREAKS_Z.includes(this.peek())) this.forward();
      this.scanLineBreak();
      end = this.scanBlockScalarBreaks(indent);
      if (!(this.column === indent && this.peek() !== "\0")) break;
    }
    return { id: "<scalar>", start, end, plain: false };
  }

  private scanBlockScalarIndicators(start: ScanMark): number | null {
    let increment: number | null = null;
    let ch = this.peek();
    const zero = (): Raise =>
      fail("ScannerError", "while scanning a block scalar", start, "expected indentation indicator in the range 1-9, but found 0", this.mark());
    if (ch === "+" || ch === "-") {
      this.forward();
      ch = this.peek();
      if (ch >= "0" && ch <= "9" && ch.length === 1) {
        increment = Number(ch);
        if (increment === 0) throw zero();
        this.forward();
      }
    } else if (ch >= "0" && ch <= "9" && ch.length === 1) {
      increment = Number(ch);
      if (increment === 0) throw zero();
      this.forward();
      ch = this.peek();
      if (ch === "+" || ch === "-") this.forward();
    }
    if (!SPACE_BREAKS_Z.includes(this.peek())) {
      throw fail("ScannerError", "while scanning a block scalar", start, `expected chomping or indentation indicators, but found ${strRepr(this.peek())}`, this.mark());
    }
    return increment;
  }

  private scanBlockScalarIgnoredLine(start: ScanMark): void {
    while (this.peek() === " ") this.forward();
    if (this.peek() === "#") while (!BREAKS_Z.includes(this.peek())) this.forward();
    if (!BREAKS_Z.includes(this.peek())) {
      throw fail("ScannerError", "while scanning a block scalar", start, `expected a comment or a line break, but found ${strRepr(this.peek())}`, this.mark());
    }
    this.scanLineBreak();
  }

  private scanBlockScalarBreaks(indent: number): ScanMark {
    let end = this.mark();
    while (this.column < indent && this.peek() === " ") this.forward();
    while (BREAKS.includes(this.peek()) && this.peek() !== "\0") {
      this.scanLineBreak();
      end = this.mark();
      while (this.column < indent && this.peek() === " ") this.forward();
    }
    return end;
  }

  private scanFlowScalar(double: boolean): Token {
    const start = this.mark();
    const quote = this.peek();
    this.forward();
    this.scanFlowScalarNonSpaces(double, start);
    while (this.peek() !== quote) {
      this.scanFlowScalarSpaces(start);
      this.scanFlowScalarNonSpaces(double, start);
    }
    this.forward();
    return { id: "<scalar>", start, end: this.mark(), plain: false };
  }

  private scanFlowScalarNonSpaces(double: boolean, start: ScanMark): void {
    for (;;) {
      while (!"'\"\\\0 \t\r\n\x85  ".includes(this.peek())) this.forward();
      const ch = this.peek();
      if (!double && ch === "'" && this.peek(1) === "'") {
        this.forward(2);
      } else if ((double && ch === "'") || (!double && (ch === '"' || ch === "\\"))) {
        this.forward();
      } else if (double && ch === "\\") {
        this.forward();
        const esc = this.peek();
        const width = esc === "x" ? 2 : esc === "u" ? 4 : esc === "U" ? 8 : 0;
        if ("0abt\tnvfre \"\\/N_LP".includes(esc) && esc !== "\0") {
          this.forward();
        } else if (width > 0) {
          this.forward();
          for (let k = 0; k < width; k++) {
            if (!HEX.includes(this.peek(k)) || this.peek(k) === "") {
              throw fail(
                "ScannerError",
                "while scanning a double-quoted scalar",
                start,
                `expected escape sequence of ${width} hexadecimal numbers, but found ${strRepr(this.peek(k))}`,
                this.mark(),
              );
            }
          }
          const code = Number.parseInt(this.prefix(width), 16);
          if (code > 0x10ffff) throw new Raise({ kind: "crash", pyClass: "ValueError", message: "chr() arg not in range(0x110000)" });
          this.forward(width);
        } else if (BREAKS.includes(esc) && esc !== "\0") {
          this.scanLineBreak();
          this.scanFlowScalarBreaks(start);
        } else {
          throw fail("ScannerError", "while scanning a double-quoted scalar", start, `found unknown escape character ${strRepr(esc)}`, this.mark());
        }
      } else {
        return;
      }
    }
  }

  private scanFlowScalarSpaces(start: ScanMark): void {
    while (this.peek() === " " || this.peek() === "\t") this.forward();
    const ch = this.peek();
    if (ch === "\0") throw fail("ScannerError", "while scanning a quoted scalar", start, "found unexpected end of stream", this.mark());
    if (BREAKS.includes(ch)) {
      this.scanLineBreak();
      this.scanFlowScalarBreaks(start);
    }
  }

  private scanFlowScalarBreaks(start: ScanMark): void {
    for (;;) {
      const prefix = this.prefix(3);
      if ((prefix === "---" || prefix === "...") && BLANK_Z.includes(this.peek(3))) {
        throw fail("ScannerError", "while scanning a quoted scalar", start, "found unexpected document separator", this.mark());
      }
      while (this.peek() === " " || this.peek() === "\t") this.forward();
      if (BREAKS.includes(this.peek()) && this.peek() !== "\0") this.scanLineBreak();
      else return;
    }
  }

  private scanPlain(): Token {
    const start = this.mark();
    let end = start;
    const indent = this.indent + 1;
    let spaces = false;
    void spaces;
    for (;;) {
      let length = 0;
      if (this.peek() === "#") break;
      for (;;) {
        const ch = this.peek(length);
        if (
          BLANK_Z.includes(ch) ||
          (ch === ":" && (BLANK_Z + (this.flowLevel > 0 ? ",[]{}" : "")).includes(this.peek(length + 1))) ||
          (this.flowLevel > 0 && ",?[]{}".includes(ch))
        ) {
          break;
        }
        length++;
      }
      if (length === 0) break;
      this.allowSimpleKey = false;
      this.forward(length);
      end = this.mark();
      const more = this.scanPlainSpaces();
      if (!more || this.peek() === "#" || (this.flowLevel === 0 && this.column < indent)) break;
    }
    return { id: "<scalar>", start, end, plain: true };
  }

  /** scan_plain_spaces: whether it returned any chunk (a falsy return ends the scalar). */
  private scanPlainSpaces(): boolean {
    let length = 0;
    while (this.peek(length) === " ") length++;
    this.forward(length);
    const ch = this.peek();
    if (BREAKS.includes(ch) && ch !== "\0") {
      this.scanLineBreak();
      this.allowSimpleKey = true;
      const marker = (): boolean => {
        const prefix = this.prefix(3);
        return (prefix === "---" || prefix === "...") && BLANK_Z.includes(this.peek(3));
      };
      if (marker()) return false;
      while (" \r\n\x85  ".includes(this.peek()) && this.peek() !== "\0") {
        if (this.peek() === " ") {
          this.forward();
        } else {
          this.scanLineBreak();
          if (marker()) return false;
        }
      }
      return true; // a line break always gives a chunk (' ' or the breaks)
    }
    return length > 0;
  }

  private scanTagHandle(name: string, start: ScanMark): string {
    let ch = this.peek();
    if (ch !== "!") throw fail("ScannerError", `while scanning a ${name}`, start, `expected '!', but found ${strRepr(ch)}`, this.mark());
    let length = 1;
    ch = this.peek(length);
    if (ch !== " ") {
      while (isWordChar(ch)) {
        length++;
        ch = this.peek(length);
      }
      if (ch !== "!") {
        this.forward(length);
        throw fail("ScannerError", `while scanning a ${name}`, start, `expected '!', but found ${strRepr(ch)}`, this.mark());
      }
      length++;
    }
    const value = this.prefix(length);
    this.forward(length);
    return value;
  }

  private scanTagUri(name: string, start: ScanMark): string {
    let out = "";
    let length = 0;
    let ch = this.peek(length);
    let any = false;
    while ((ch >= "0" && ch <= "9") || (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (URI_EXTRA.includes(ch) && ch !== "")) {
      if (ch === "%") {
        out += this.prefix(length);
        this.forward(length);
        length = 0;
        out += this.scanUriEscapes(name, start);
        any = true;
      } else {
        length++;
      }
      ch = this.peek(length);
    }
    if (length > 0) {
      out += this.prefix(length);
      this.forward(length);
      any = true;
    }
    if (!any) throw fail("ScannerError", `while parsing a ${name}`, start, `expected URI, but found ${strRepr(ch)}`, this.mark());
    return out;
  }

  private scanUriEscapes(name: string, start: ScanMark): string {
    const codes: number[] = [];
    const mark = this.mark();
    while (this.peek() === "%") {
      this.forward();
      for (let k = 0; k < 2; k++) {
        if (!HEX.includes(this.peek(k)) || this.peek(k) === "") {
          throw fail(
            "ScannerError",
            `while scanning a ${name}`,
            start,
            `expected URI escape sequence of 2 hexadecimal numbers, but found ${strRepr(this.peek(k))}`,
            this.mark(),
          );
        }
      }
      codes.push(Number.parseInt(this.prefix(2), 16));
      this.forward(2);
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(codes));
    } catch {
      throw fail("ScannerError", `while scanning a ${name}`, start, "'utf-8' codec can't decode the escaped bytes", mark);
    }
  }

  private scanLineBreak(): string {
    const ch = this.peek();
    if (ch === "\r" || ch === "\n" || ch === "\x85") {
      if (this.prefix(2) === "\r\n") this.forward(2);
      else this.forward();
      return "\n";
    }
    if (ch === " " || ch === " ") {
      this.forward();
      return ch;
    }
    return "";
  }
}

// ---------------------------------------------------------------------------------------------------------------
// parser.py

type EventKind =
  | "StreamStart"
  | "StreamEnd"
  | "DocumentStart"
  | "DocumentEnd"
  | "Alias"
  | "Scalar"
  | "SequenceStart"
  | "SequenceEnd"
  | "MappingStart"
  | "MappingEnd";

interface Event {
  readonly kind: EventKind;
  readonly start: ScanMark;
  readonly anchor?: string | null;
}

class Parser {
  private readonly scanner: Scanner;
  private current: Event | null = null;
  private state: (() => Event) | null;
  private readonly states: Array<() => Event> = [];
  private readonly marks: ScanMark[] = [];
  private tagHandles = new Set<string>(["!", "!!"]);

  constructor(scanner: Scanner) {
    this.scanner = scanner;
    this.state = () => this.parseStreamStart();
  }

  checkEvent(...kinds: EventKind[]): boolean {
    if (this.current === null && this.state !== null) this.current = this.state();
    return this.current !== null && (kinds.length === 0 || kinds.includes(this.current.kind));
  }
  peekEvent(): Event {
    if (this.current === null && this.state !== null) this.current = this.state();
    if (this.current === null) throw new Error("no event");
    return this.current;
  }
  getEvent(): Event {
    const event = this.peekEvent();
    this.current = null;
    return event;
  }

  private pop(): () => Event {
    const state = this.states.pop();
    if (state === undefined) throw new Error("parser state stack empty");
    return state;
  }

  private parseStreamStart(): Event {
    const token = this.scanner.getToken();
    this.state = () => this.parseImplicitDocumentStart();
    return { kind: "StreamStart", start: token.start };
  }

  private parseImplicitDocumentStart(): Event {
    if (!this.scanner.checkToken("<directive>", "<document start>", "<stream end>")) {
      this.tagHandles = new Set(["!", "!!"]);
      const token = this.scanner.peekToken();
      this.states.push(() => this.parseDocumentEnd());
      this.state = () => this.parseNode(true, false);
      return { kind: "DocumentStart", start: token.start };
    }
    return this.parseDocumentStart();
  }

  private parseDocumentStart(): Event {
    while (this.scanner.checkToken("<document end>")) this.scanner.getToken();
    if (!this.scanner.checkToken("<stream end>")) {
      const start = this.scanner.peekToken().start;
      this.processDirectives();
      if (!this.scanner.checkToken("<document start>")) {
        const token = this.scanner.peekToken();
        throw fail("ParserError", null, null, `expected '<document start>', but found '${token.id}'`, token.start);
      }
      this.scanner.getToken();
      this.states.push(() => this.parseDocumentEnd());
      this.state = () => this.parseDocumentContent();
      return { kind: "DocumentStart", start };
    }
    const token = this.scanner.getToken();
    this.state = null;
    return { kind: "StreamEnd", start: token.start };
  }

  private parseDocumentEnd(): Event {
    const token = this.scanner.peekToken();
    if (this.scanner.checkToken("<document end>")) this.scanner.getToken();
    this.state = () => this.parseDocumentStart();
    return { kind: "DocumentEnd", start: token.start };
  }

  private parseDocumentContent(): Event {
    if (this.scanner.checkToken("<directive>", "<document start>", "<document end>", "<stream end>")) {
      const event = this.emptyScalar(this.scanner.peekToken().start);
      this.state = this.pop();
      return event;
    }
    return this.parseNode(true, false);
  }

  private processDirectives(): void {
    let yamlVersion = false;
    const handles = new Set<string>();
    while (this.scanner.checkToken("<directive>")) {
      const token = this.scanner.getToken();
      if (token.name === "YAML") {
        if (yamlVersion) throw fail("ParserError", null, null, "found duplicate YAML directive", token.start);
        if (token.major !== 1) {
          throw fail("ParserError", null, null, "found incompatible YAML document (version 1.* is required)", token.start);
        }
        yamlVersion = true;
      } else if (token.name === "TAG") {
        const handle = token.handle ?? "";
        if (handles.has(handle)) throw fail("ParserError", null, null, `duplicate tag handle ${strRepr(handle)}`, token.start);
        handles.add(handle);
      }
    }
    this.tagHandles = new Set([...handles, "!", "!!"]);
  }

  private emptyScalar(mark: ScanMark): Event {
    return { kind: "Scalar", start: mark, anchor: null };
  }

  private parseNode(block: boolean, indentlessSequence: boolean): Event {
    if (this.scanner.checkToken("<alias>")) {
      const token = this.scanner.getToken();
      this.state = this.pop();
      return { kind: "Alias", start: token.start, anchor: token.name ?? "" };
    }
    let anchor: string | null = null;
    let hasTag = false;
    let start: ScanMark | null = null;
    let tagMark: ScanMark | null = null;
    let handle: string | null = null;
    if (this.scanner.checkToken("<anchor>")) {
      const token = this.scanner.getToken();
      start = token.start;
      anchor = token.name ?? "";
      if (this.scanner.checkToken("<tag>")) {
        const tag = this.scanner.getToken();
        tagMark = tag.start;
        hasTag = true;
        handle = tag.handle ?? null;
      }
    } else if (this.scanner.checkToken("<tag>")) {
      const tag = this.scanner.getToken();
      start = tagMark = tag.start;
      hasTag = true;
      handle = tag.handle ?? null;
      if (this.scanner.checkToken("<anchor>")) anchor = this.scanner.getToken().name ?? "";
    }
    if (hasTag && handle !== null && !this.tagHandles.has(handle)) {
      throw fail("ParserError", "while parsing a node", start, `found undefined tag handle ${strRepr(handle)}`, tagMark ?? this.scanner.peekToken().start);
    }
    start ??= this.scanner.peekToken().start;
    if (indentlessSequence && this.scanner.checkToken("-")) {
      this.state = () => this.parseIndentlessSequenceEntry();
      return { kind: "SequenceStart", start, anchor };
    }
    if (this.scanner.checkToken("<scalar>")) {
      this.scanner.getToken();
      this.state = this.pop();
      return { kind: "Scalar", start, anchor };
    }
    if (this.scanner.checkToken("[")) {
      this.state = () => this.parseFlowSequenceFirstEntry();
      return { kind: "SequenceStart", start, anchor };
    }
    if (this.scanner.checkToken("{")) {
      this.state = () => this.parseFlowMappingFirstKey();
      return { kind: "MappingStart", start, anchor };
    }
    if (block && this.scanner.checkToken("<block sequence start>")) {
      this.state = () => this.parseBlockSequenceFirstEntry();
      return { kind: "SequenceStart", start, anchor };
    }
    if (block && this.scanner.checkToken("<block mapping start>")) {
      this.state = () => this.parseBlockMappingFirstKey();
      return { kind: "MappingStart", start, anchor };
    }
    if (anchor !== null || hasTag) {
      this.state = this.pop();
      return { kind: "Scalar", start, anchor };
    }
    const token = this.scanner.peekToken();
    throw fail("ParserError", `while parsing a ${block ? "block" : "flow"} node`, start, `expected the node content, but found '${token.id}'`, token.start);
  }

  private parseBlockSequenceFirstEntry(): Event {
    this.marks.push(this.scanner.getToken().start);
    return this.parseBlockSequenceEntry();
  }

  private parseBlockSequenceEntry(): Event {
    if (this.scanner.checkToken("-")) {
      const token = this.scanner.getToken();
      if (!this.scanner.checkToken("-", "<block end>")) {
        this.states.push(() => this.parseBlockSequenceEntry());
        return this.parseNode(true, false);
      }
      this.state = () => this.parseBlockSequenceEntry();
      return this.emptyScalar(token.end);
    }
    if (!this.scanner.checkToken("<block end>")) {
      const token = this.scanner.peekToken();
      throw fail("ParserError", "while parsing a block collection", this.marks[this.marks.length - 1] ?? null, `expected <block end>, but found '${token.id}'`, token.start);
    }
    const token = this.scanner.getToken();
    this.state = this.pop();
    this.marks.pop();
    return { kind: "SequenceEnd", start: token.start };
  }

  private parseIndentlessSequenceEntry(): Event {
    if (this.scanner.checkToken("-")) {
      const token = this.scanner.getToken();
      if (!this.scanner.checkToken("-", "?", ":", "<block end>")) {
        this.states.push(() => this.parseIndentlessSequenceEntry());
        return this.parseNode(true, false);
      }
      this.state = () => this.parseIndentlessSequenceEntry();
      return this.emptyScalar(token.end);
    }
    const token = this.scanner.peekToken();
    this.state = this.pop();
    return { kind: "SequenceEnd", start: token.start };
  }

  private parseBlockMappingFirstKey(): Event {
    this.marks.push(this.scanner.getToken().start);
    return this.parseBlockMappingKey();
  }

  private parseBlockMappingKey(): Event {
    if (this.scanner.checkToken("?")) {
      const token = this.scanner.getToken();
      if (!this.scanner.checkToken("?", ":", "<block end>")) {
        this.states.push(() => this.parseBlockMappingValue());
        return this.parseNode(true, true);
      }
      this.state = () => this.parseBlockMappingValue();
      return this.emptyScalar(token.end);
    }
    if (!this.scanner.checkToken("<block end>")) {
      const token = this.scanner.peekToken();
      throw fail("ParserError", "while parsing a block mapping", this.marks[this.marks.length - 1] ?? null, `expected <block end>, but found '${token.id}'`, token.start);
    }
    const token = this.scanner.getToken();
    this.state = this.pop();
    this.marks.pop();
    return { kind: "MappingEnd", start: token.start };
  }

  private parseBlockMappingValue(): Event {
    if (this.scanner.checkToken(":")) {
      const token = this.scanner.getToken();
      if (!this.scanner.checkToken("?", ":", "<block end>")) {
        this.states.push(() => this.parseBlockMappingKey());
        return this.parseNode(true, true);
      }
      this.state = () => this.parseBlockMappingKey();
      return this.emptyScalar(token.end);
    }
    this.state = () => this.parseBlockMappingKey();
    return this.emptyScalar(this.scanner.peekToken().start);
  }

  private parseFlowSequenceFirstEntry(): Event {
    this.marks.push(this.scanner.getToken().start);
    return this.parseFlowSequenceEntry(true);
  }

  private parseFlowSequenceEntry(first = false): Event {
    if (!this.scanner.checkToken("]")) {
      if (!first) {
        if (this.scanner.checkToken(",")) {
          this.scanner.getToken();
        } else {
          const token = this.scanner.peekToken();
          throw fail("ParserError", "while parsing a flow sequence", this.marks[this.marks.length - 1] ?? null, `expected ',' or ']', but got '${token.id}'`, token.start);
        }
      }
      if (this.scanner.checkToken("?")) {
        const token = this.scanner.peekToken();
        this.state = () => this.parseFlowSequenceEntryMappingKey();
        return { kind: "MappingStart", start: token.start, anchor: null };
      }
      if (!this.scanner.checkToken("]")) {
        this.states.push(() => this.parseFlowSequenceEntry());
        return this.parseNode(false, false);
      }
    }
    const token = this.scanner.getToken();
    this.state = this.pop();
    this.marks.pop();
    return { kind: "SequenceEnd", start: token.start };
  }

  private parseFlowSequenceEntryMappingKey(): Event {
    const token = this.scanner.getToken();
    if (!this.scanner.checkToken(":", ",", "]")) {
      this.states.push(() => this.parseFlowSequenceEntryMappingValue());
      return this.parseNode(false, false);
    }
    this.state = () => this.parseFlowSequenceEntryMappingValue();
    return this.emptyScalar(token.end);
  }

  private parseFlowSequenceEntryMappingValue(): Event {
    if (this.scanner.checkToken(":")) {
      const token = this.scanner.getToken();
      if (!this.scanner.checkToken(",", "]")) {
        this.states.push(() => this.parseFlowSequenceEntryMappingEnd());
        return this.parseNode(false, false);
      }
      this.state = () => this.parseFlowSequenceEntryMappingEnd();
      return this.emptyScalar(token.end);
    }
    this.state = () => this.parseFlowSequenceEntryMappingEnd();
    return this.emptyScalar(this.scanner.peekToken().start);
  }

  private parseFlowSequenceEntryMappingEnd(): Event {
    this.state = () => this.parseFlowSequenceEntry();
    return { kind: "MappingEnd", start: this.scanner.peekToken().start };
  }

  private parseFlowMappingFirstKey(): Event {
    this.marks.push(this.scanner.getToken().start);
    return this.parseFlowMappingKey(true);
  }

  private parseFlowMappingKey(first = false): Event {
    if (!this.scanner.checkToken("}")) {
      if (!first) {
        if (this.scanner.checkToken(",")) {
          this.scanner.getToken();
        } else {
          const token = this.scanner.peekToken();
          throw fail("ParserError", "while parsing a flow mapping", this.marks[this.marks.length - 1] ?? null, `expected ',' or '}', but got '${token.id}'`, token.start);
        }
      }
      if (this.scanner.checkToken("?")) {
        const token = this.scanner.getToken();
        if (!this.scanner.checkToken(":", ",", "}")) {
          this.states.push(() => this.parseFlowMappingValue());
          return this.parseNode(false, false);
        }
        this.state = () => this.parseFlowMappingValue();
        return this.emptyScalar(token.end);
      }
      if (!this.scanner.checkToken("}")) {
        this.states.push(() => this.parseFlowMappingEmptyValue());
        return this.parseNode(false, false);
      }
    }
    const token = this.scanner.getToken();
    this.state = this.pop();
    this.marks.pop();
    return { kind: "MappingEnd", start: token.start };
  }

  private parseFlowMappingValue(): Event {
    if (this.scanner.checkToken(":")) {
      const token = this.scanner.getToken();
      if (!this.scanner.checkToken(",", "}")) {
        this.states.push(() => this.parseFlowMappingKey());
        return this.parseNode(false, false);
      }
      this.state = () => this.parseFlowMappingKey();
      return this.emptyScalar(token.end);
    }
    this.state = () => this.parseFlowMappingKey();
    return this.emptyScalar(this.scanner.peekToken().start);
  }

  private parseFlowMappingEmptyValue(): Event {
    this.state = () => this.parseFlowMappingKey();
    return this.emptyScalar(this.scanner.peekToken().start);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// composer.py's checks: an undefined alias, a duplicate anchor, a second document

/**
 * What `yaml.load(text)` raises before construction, or null when PyYAML composes the text: `buffer` is the text as
 * code points with the "\0" PyYAML's reader appends.
 */
export function pyyamlComposeError(buffer: string[]): ScanFailure | ScanCrash | null {
  const parser = new Parser(new Scanner(buffer));
  const anchors = new Map<string, ScanMark>();
  const composeNode = (): void => {
    if (parser.checkEvent("Alias")) {
      const event = parser.getEvent();
      const name = event.anchor ?? "";
      if (!anchors.has(name)) {
        throw fail("ComposerError", null, null, `found undefined alias ${strRepr(name)}`, event.start);
      }
      return;
    }
    const event = parser.peekEvent();
    const anchor = event.anchor ?? null;
    if (anchor !== null) {
      const first = anchors.get(anchor);
      if (first !== undefined) {
        throw fail("ComposerError", `found duplicate anchor ${strRepr(anchor)}; first occurrence`, first, "second occurrence", event.start);
      }
    }
    parser.getEvent();
    if (anchor !== null) anchors.set(anchor, event.start);
    if (event.kind === "SequenceStart") {
      while (!parser.checkEvent("SequenceEnd")) composeNode();
      parser.getEvent();
    } else if (event.kind === "MappingStart") {
      while (!parser.checkEvent("MappingEnd")) {
        composeNode();
        composeNode();
      }
      parser.getEvent();
    }
  };
  try {
    parser.getEvent(); // StreamStart
    if (!parser.checkEvent("StreamEnd")) {
      parser.getEvent(); // DocumentStart
      const root = parser.peekEvent().start;
      composeNode();
      parser.getEvent(); // DocumentEnd
      if (!parser.checkEvent("StreamEnd")) {
        const event = parser.getEvent();
        throw fail("ComposerError", "expected a single document in the stream", root, "but found another document", event.start);
      }
    }
    return null;
  } catch (err) {
    if (err instanceof Raise) return err.failure;
    throw err;
  }
}
