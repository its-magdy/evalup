// Deterministic execution-accuracy scorer for data-Q&A agents: a 1:1 port of score_execution.py
// (docs/ts-port-handoff.md, stage 2b). The Python module's docstring is the documentation (and its --help text);
// each function here names its Python twin.
//
// Where the port differs in form, not in result:
//   - as_number's float is a JavaScript number (a Python float is an IEEE double); it is never output, only
//     compared. `abs(e - a) <= tol` compares that double with the tolerance as Python does, exactly, whatever the
//     tolerance's type (an int past 2^53 included).
//   - Counter(json.dumps(...)) in canonical_bag is a Map from the dumped text to its count.
//   - what an amount is differs since #309 (scoring_version 4): multipliers, currencies on either side, decimal commas,
//     zero-padded codes, typography; docs in docs/concepts.md ("How values are compared"), cases in
//     tests-ts/match_values.test.ts.
//   - bag_match's explicit stack keeps each frame's iterator as a position in adj[i], consumed as Python's
//     iterator is.
import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  addVersionFlag,
  die,
  loadObject,
  nfc,
  optionalMapping,
  requireList,
  requireRange,
  printStdout,
} from "./_common.ts";
import { CURRENCY_SYMBOLS, GROUP_SEPARATORS, foldTypography, hasWord, sameJson } from "./_match.ts";
import {
  type JsonValue,
  PyDict,
  dumps,
  get,
  isBool,
  isDict,
  isList,
  isNumber,
  isStr,
  pyDict,
  pyEq,
  pyLess,
  pyTypeName,
  truthy,
} from "./_pyjson.ts";
import { float, isFloat, isInt, pyFloatFromStr, pyIntFromStr, toNumber } from "./_pynum.ts";
import { type Match, type Pattern, compile } from "./_pyre.ts";
import { casefold, cpSlice, pyRepr, pyStr, rstrip, sortedStrs, strip } from "./_pystr.ts";

// A negative tolerance makes `abs(expected - actual) <= tol` false even when the two values are identical.
const _TOL_NOTE = " (a negative tolerance fails even exact matches)";

// How an amount is written (#309): a sign, a currency, the number, a multiplier, a unit. _CODES are ISO 4217's.
const _CODES =
  "AED|AFN|ALL|AMD|ANG|AOA|ARS|AUD|AWG|AZN|BAM|BBD|BDT|BGN|BHD|BIF|BMD|BND|BOB|BRL|BSD|BTN|BWP|BYN|BZD|CAD|CDF|CHF|" +
  "CLP|CNY|COP|CRC|CUP|CVE|CZK|DJF|DKK|DOP|DZD|EGP|ERN|ETB|EUR|FJD|FKP|GBP|GEL|GHS|GIP|GMD|GNF|GTQ|GYD|HKD|HNL|HTG|" +
  "HUF|IDR|ILS|INR|IQD|IRR|ISK|JMD|JOD|JPY|KES|KGS|KHR|KMF|KPW|KRW|KWD|KYD|KZT|LAK|LBP|LKR|LRD|LSL|LYD|MAD|MDL|MGA|" +
  "MKD|MMK|MNT|MOP|MRU|MUR|MVR|MWK|MXN|MYR|MZN|NAD|NGN|NIO|NOK|NPR|NZD|OMR|PAB|PEN|PGK|PHP|PKR|PLN|PYG|QAR|RON|RSD|" +
  "RUB|RWF|SAR|SBD|SCR|SDG|SEK|SGD|SHP|SLE|SOS|SRD|SSP|STN|SVC|SYP|SZL|THB|TJS|TMT|TND|TOP|TRY|TTD|TWD|TZS|UAH|UGX|" +
  "USD|UYU|UZS|VES|VND|VUV|WST|XAF|XCD|XOF|XPF|YER|ZAR|ZMW|ZWL";
const _SYMBOL = `[A-Z]{1,3}\\$|E£|[${CURRENCY_SYMBOLS}]`;
const _HEAD: Pattern = compile(
  String.raw`(?P<sign>[+\-\u2010-\u2013\u2212])?(?P<currency>(?:${_CODES})(?![A-Za-z])|${_SYMBOL}|Rs\.?|kr\.?)?\s*` +
    String.raw`(?P<sign2>[+\-\u2010-\u2013\u2212])?`,
);
// What may follow the number, read one piece at a time (a single pattern over the whole tail retried every split of a
// run of spaces). A multiplier ends where a letter would continue it ("5 millionaires", "5 Mbps" are units), unless
// what follows is a currency code ("5 MUSD").
const _WORDS = "hundred|thousand|million|billion|trillion|lakh|lac|crore";
const _TIMES_END = String.raw`(?=[^A-Za-z%]|\Z|(?:${_CODES})\Z)`;
const _TIMES_AT: Pattern = compile(String.raw`(?:(?i:${_WORDS})s?|(?i:bn|mln|mn|tn|cr|mm)|[kKmMbBtT])${_TIMES_END}`);
const _WORD_AT: Pattern = compile(String.raw`\s+((?i:${_WORDS})s?)${_TIMES_END}`);
const _UNIT_AT: Pattern = compile(String.raw`z\u0142|K\u010d|${_SYMBOL}|[A-Za-z%]+`);
const _SPACES: Pattern = compile(String.raw`\s*`);
// The spellings of a number, each with one reading. "1.500" is 1.5 and "1,500" is 1500, as before; a comma that can
// only be a decimal one ("5,50", "1.500,00") is read as one, and "1234,567", which fits neither, is not a number.
const _DECIMALS = String.raw`(?:[.\u066b]\d*)?`;
const _EXPONENT = String.raw`(?P<exp>[eE][+-]?\d+)?`;
const _NUMBERS: readonly Pattern[] = [
  String.raw`(?P<whole>\d+${_DECIMALS}|[.\u066b]\d+)${_EXPONENT}`,
  String.raw`(?P<whole>[1-9]\d{0,2}(?P<sep>[ ${GROUP_SEPARATORS}])\d{3}(?:(?P=sep)\d{3})*${_DECIMALS})${_EXPONENT}`,
  String.raw`(?P<whole>[1-9]\d?(?P<sep>,)\d\d(?:,\d\d)*,\d{3}${_DECIMALS})`,
  String.raw`(?P<whole>[1-9]\d{0,2}(?P<sep>\.)\d{3}(?:\.\d{3})+)`,
  String.raw`(?P<whole>(?:[1-9]\d{0,2}(?P<sep>[. '\u2019\u00a0\u2007\u2009\u202f])\d{3}(?:(?P=sep)\d{3})*|\d+)(?P<comma>,)(?:\d{1,2}|\d{4,}))`,
  String.raw`(?P<whole>0(?P<comma>,)\d+)`,
].map((body) => compile(body));
// Longest first, so what is left over must be a multiplier or a unit.
const _NUMBER_PREFIX: Pattern = compile(String.raw`[.\u066b]?\d(?:[ \d.\u066b${GROUP_SEPARATORS}]*\d)?\.?(?:[eE][+-]?\d+)?`);
const _TIMES = new Map<string, number>([
  ["hundred", 2], ["thousand", 3], ["k", 3], ["lakh", 5], ["lac", 5], ["million", 6], ["m", 6], ["mln", 6], ["mn", 6],
  ["mm", 6], ["crore", 7], ["cr", 7], ["billion", 9], ["b", 9], ["bn", 9], ["trillion", 12], ["t", 12], ["tn", 12],
]);
// The multipliers that are one whatever the amount counts: the words, and the two abbreviations that name no unit.
const _ALWAYS_TIMES: readonly string[] = [..._WORDS.split("|"), "bn", "mln"];
// "1.500": one and a half, or fifteen hundred where a point groups thousands.
const _POINT_AND_THREE: Pattern = compile(String.raw`[1-9]\d{0,2}\.\d{3}`);
// "$" alone is read as US dollars; "¥" (yen or yuan), "Rs" and "kr" name more than one currency and equal only themselves.
const _CURRENCY_OF = new Map<string, string>([
  ["$", "usd"], ["us$", "usd"], ["a$", "aud"], ["au$", "aud"], ["c$", "cad"], ["ca$", "cad"], ["nz$", "nzd"],
  ["hk$", "hkd"], ["s$", "sgd"], ["sg$", "sgd"], ["nt$", "twd"], ["r$", "brl"], ["mx$", "mxn"], ["\u20ac", "eur"],
  ["£", "gbp"], ["e£", "egp"], ["\u20b9", "inr"], ["\u20a9", "krw"], ["\u20bd", "rub"], ["\u20ba", "try"],
  ["\u20aa", "ils"], ["\u20ab", "vnd"], ["\u20b4", "uah"], ["\u20a6", "ngn"], ["\u0e3f", "thb"], ["\u20b1", "php"],
  ["z\u0142", "pln"], ["k\u010d", "czk"],
]);
const _DOLLARS: readonly string[] =
  ("aud bbd bmd bnd bsd bzd cad fjd gyd hkd jmd kyd lrd nad nzd sbd sgd srd ttd twd usd xcd ars clp cop mxn uyu").split(" ");
const _CODE: Pattern = compile(`(?i:${_CODES})`);
const _SYMBOL_ONLY: Pattern = compile(_SYMBOL);

/** A number and its unit. `exact`: the whole number when it is one, since a double cannot tell two 17-digit ones apart.
 * `written` / `writtenUnit`: the same before a multiplier is applied, so "5 M" still equals "5M" whatever M means. */
interface Amount {
  value: number;
  exact: bigint | null;
  unit: string | null;
  written: number;
  writtenUnit: string | null;
}

/** The value of a number written `text`, times ten to `power`, or null when it is no number. */
function readNumber(text: string, power: number): [number, bigint | null] | null {
  for (const form of _NUMBERS) {
    const m = form.fullmatch(text);
    if (!m) continue;
    const named = m.groupdict();
    const sep = named.get("sep") ?? "";
    let digits = named.get("whole") as string;
    if (sep !== "") digits = digits.replaceAll(sep, "");
    digits = digits.replace(",", ".").replace("\u066b", ".");
    const exp = named.get("exp") ?? "";
    // One parse, so 4.35 million is 4350000 and not the product's nearest double.
    const value = exp === "" ? toNumber(pyFloatFromStr(power ? `${digits}e${power}` : digits))
      : toNumber(pyFloatFromStr(digits + exp)) * 10 ** power;
    const whole = exp === "" && !digits.includes(".") && digits.length <= 400;
    return [value, whole ? BigInt(pyIntFromStr(digits)) * 10n ** BigInt(power) : null];
  }
  return null;
}

/** Whether the comma in a number written `text` is read as a decimal one: "5,50", "1.500,00", "0,125". */
function hasDecimalComma(text: string): boolean {
  return _NUMBERS.find((form) => form.fullmatch(text))?.fullmatch(text)?.groupdict().get("comma") != null;
}

/** A multiplier as _TIMES names it: any case, and a word's plural. */
function timesName(times: string): string {
  return rstrip(casefold(times), "s");
}

/** Whether a multiplier is one. The whole list, so that a verdict changes only where the text plainly multiplies:
 *   - a word (hundred, thousand, million, billion, trillion, lakh, lac, crore), "bn" and "mln": always;
 *   - k, K and M welded to the number ("5k", "5K", "5M"): always;
 *   - any other spelling (a spaced k, K or M; m, b, B, t, T; mn, tn, cr, mm in any case): only when the amount names a
 *     currency, which then is its unit ("$5 M", "\u00a35m", "\u20b91 cr", "$5MM"). Without one it is the unit it always was:
 *     "5 m" is metres, "512B" bytes, "5 mn" minutes, "1 cr" a credit, "5MM" whatever the app meant. */
function multiplies(times: string, welded: boolean, money: boolean): boolean {
  if (money || _ALWAYS_TIMES.includes(timesName(times))) return true;
  return welded && (times === "k" || times === "K" || times === "M");
}

function isCurrency(unit: string): boolean {
  const name = casefold(unit);
  return _CURRENCY_OF.has(name) || _CODE.fullmatch(unit) !== null || _SYMBOL_ONLY.fullmatch(unit) !== null ||
    ["rs", "rs.", "kr", "kr."].includes(name);
}

/** One currency or unit as compared: a symbol and its code are one name. */
function unitName(unit: string): string {
  const folded = casefold(unit);
  return _CURRENCY_OF.get(folded) ?? (folded.endsWith(".") ? folded.slice(0, -1) : folded);
}

// What scoring_version 3 took for a number: an optional sign, digits with "," before each three, and a unit.
const _OLD_THOUSANDS: Pattern = compile(String.raw`(?<=\d),(?=\d\d\d\b)`);
const _OLD_NUMBER: Pattern = compile(String.raw`[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?`);
const _OLD_HALF_EXPONENT: Pattern = compile(String.raw`\d[eE]\Z`);

/** How many of [A-Za-z%] end `s`: the old `\s*([A-Za-z%]+)$`, counted from the end so a long run costs one pass. */
function trailingLetters(s: string): number {
  let n = 0;
  for (; n < s.length; n++) {
    const c = s.charCodeAt(s.length - 1 - n);
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 37)) break;
  }
  return n;
}

/** Whether scoring_version 3 read `text` as a number (its as_number, not None). Two spellings that have more than one
 * reading are read only where they were already, so that nothing #309 began to read (a currency after the number, a
 * code before it, a sign before the currency, parentheses) turns a mismatch into a match through the doubtful
 * reading. */
function readBefore309(text: string): boolean {
  const s = _OLD_THOUSANDS.sub("", strip(text));
  if (_OLD_NUMBER.fullmatch(s)) return true;
  const symbol = ["$", "\u20ac", "\u00a3", "\u00a5"].some((c) => s.startsWith(c));
  let core = symbol ? strip(s.slice(1)) : s;
  const letters = trailingLetters(core);
  const unit = letters > 0 && _OLD_HALF_EXPONENT.search(core) === null;
  if (unit) core = strip(core.slice(0, core.length - letters));
  return (symbol || unit) && _OLD_NUMBER.fullmatch(core) !== null;
}

/** What follows the number: whether the first piece touches it, a multiplier, the power of ten of multiplier words
 * stacked on it ("5 hundred thousand"), and a unit. Null when something else is left over. */
function readTail(tail: string): { welded: boolean; times: string | null; stacked: number; unit: string | null } | null {
  let left = tail;
  const skipSpaces = (): number => {
    const n = (_SPACES.match(left) as Match).end();
    left = cpSlice(left, n);
    return n;
  };
  const take = (m: Match | null): Match | null => {
    if (m) left = cpSlice(left, m.end());
    return m;
  };
  const welded = skipSpaces() === 0;
  const times = take(_TIMES_AT.match(left))?.group(0) ?? null;
  let stacked = 0;
  // Two more words at most: nobody writes a fourth, and what is left is then a unit that is refused below.
  for (let i = 0; times !== null && i < 2; i++) {
    const word = take(_WORD_AT.match(left));
    if (!word) break;
    stacked += _TIMES.get(timesName(word.group(1) as string)) as number;
  }
  skipSpaces();
  const unit = take(_UNIT_AT.match(left))?.group(0) ?? null;
  return left === "" ? { welded, times, stacked, unit } : null;
}

/** as_number for a string: the amount it spells, or null. */
function readAmount(text: string): Amount | null {
  let s = strip(nfc(text));
  // Accounting writes a negative amount in parentheses.
  const parens = s.startsWith("(") && s.endsWith(")");
  if (parens) s = strip(s.slice(1, -1));
  const head = _HEAD.match(s) as Match;
  const signs = [head.group("sign"), head.group("sign2")].filter((x) => x !== null);
  if (signs.length + (parens ? 1 : 0) > 1) return null;
  const negative = parens || (signs.length === 1 && signs[0] !== "+");
  const rest = cpSlice(s, head.end());
  const number = _NUMBER_PREFIX.match(rest);
  if (!number) return null;
  const tail = readTail(cpSlice(rest, number.end()));
  if (!tail) return null;
  const currency = head.group("currency");
  const { welded, times, stacked, unit } = tail;
  // A bare `e` welded to the digits is a half-written exponent, not a unit.
  if (welded && times === null && unit !== null && casefold(unit) === "e") return null;
  const money = currency !== null || (unit !== null && isCurrency(unit));
  const scaled = times !== null && multiplies(times, welded, money);
  if (times !== null && !scaled && (unit !== null || stacked > 0)) return null; // "5 m wide"
  // Multiplier words are multiplied through; one left over as the unit ("5K m", "5 million bn") is never dropped.
  if (scaled && unit !== null && _TIMES.has(timesName(unit))) return null;
  // "10.000 \u20ac" is ten thousand to most who write it so, and "1.500 million" is fifteen hundred million to them.
  if (_POINT_AND_THREE.fullmatch(number.group(0) as string) && (scaled || !readBefore309(text))) return null;
  // A letter left as a unit ("5 M", "512B") is what it was before #309, so only in a spelling that was read then:
  // "5,50 M" and "1 500 M" were not, and do not start to equal 5.5 and 1500 by a letter that may be a multiplier.
  if (times !== null && !scaled && !readBefore309(text)) return null;
  const read = readNumber(number.group(0) as string, 0);
  if (read === null) return null;
  // Nor in "0,125 M", which was read, but as 125: a decimal comma is #309's reading, so none beside such a letter.
  if (times !== null && !scaled && hasDecimalComma(number.group(0) as string)) return null;
  const names = [currency, unit].filter((x) => x !== null).map((x) => unitName(x));
  // "$5 CAD": the code says which dollar.
  if (currency === "$" && names.length === 2 && _DOLLARS.includes(names[1] as string)) names.shift();
  if (names[0] === names[1]) names.pop();
  // "USD 5 EUR" names two currencies, so it is no amount of either.
  if (names.length === 2 && unit !== null && isCurrency(unit) && !readBefore309(text)) return null;
  const letters = times === null ? [] : [casefold(times)];
  const joined = (parts: string[]): string | null => (parts.length > 0 ? parts.join(" ") : null);
  const power = scaled ? (_TIMES.get(timesName(times)) as number) + stacked : 0;
  const [value, exact] = power ? (readNumber(number.group(0) as string, power) as [number, bigint | null]) : read;
  const sign = negative ? -1 : 1;
  return {
    value: sign * value,
    exact: exact === null ? null : BigInt(sign) * exact,
    unit: joined(scaled ? names : [...names, ...letters]),
    written: sign * read[0],
    writtenUnit: joined([...names, ...letters]),
  };
}

/** as_number: the amount `value` is or spells, else null. bool is not a number here. */
function asNumber(value: JsonValue): Amount | null {
  if (isStr(value)) return readAmount(value);
  if (isBool(value) || !isNumber(value)) return null;
  const n = toNumber(value);
  if (isFloat(value) && Number.isNaN(n)) return null;
  return { value: n, exact: isInt(value) ? BigInt(value) : null, unit: null, written: n, writtenUnit: null };
}

// "007": digits a code pads with zeros.
const _PADDED: Pattern = compile(String.raw`\s*[+-]?0\d+\s*`);

// norm_string's `re.sub(r"\s+", " ", ...)`.
const _WHITESPACE_RUN: Pattern = compile(String.raw`\s+`);

/** norm_string: NFC + plain quotes and dashes + casefold + collapse whitespace, for the non-numeric scalar path. */
function normString(value: JsonValue): string {
  const text = nfc(pyStr(value));
  return casefold(_WHITESPACE_RUN.sub(" ", strip(hasWord(text) ? foldTypography(text) : text)));
}

const _MISMATCH = "answer value does not match ground truth";

/** compare: one value vs one value, type-aware: the reason they differ, or None when they are equal. */
export function compare(expected: JsonValue, actual: JsonValue, tol: JsonValue): string | null {
  if (expected === null || actual === null) return expected === null && actual === null ? null : _MISMATCH;
  if (isStr(expected) && isStr(actual) && normString(expected) === normString(actual)) return null;
  // A JSON cell: its keys have no order.
  if ((isDict(expected) || isList(expected)) && sameJson(expected, actual)) return null;
  // A case that quotes a number writes text: "007" is not 7. One that expects the number 7 reads "007" as 7.
  const padded = (x: JsonValue): boolean => isStr(x) && _PADDED.fullmatch(x) !== null;
  if (isStr(expected) && (padded(expected) || padded(actual))) return _MISMATCH;
  const e = asNumber(expected);
  const a = asNumber(actual);
  if (e !== null && a !== null) {
    const within = (d: number | bigint): boolean => pyLess(d, tol) || pyEq(d, tol);
    const exact = e.exact === null || a.exact === null ? null : e.exact - a.exact;
    const near = within(exact === null ? Math.abs(e.value - a.value) : exact < 0n ? -exact : exact);
    // "5 M" for "5M": spelled alike, whatever the letter means and whether or not it was read as a multiplier.
    const multiplied = e.unit !== e.writtenUnit || a.unit !== a.writtenUnit;
    if (multiplied && e.writtenUnit === a.writtenUnit && within(Math.abs(e.written - a.written))) return null;
    // A unit on ONE side is tolerated; DIFFERENT units on BOTH sides are a real disagreement.
    if (e.unit !== null && a.unit !== null && e.unit !== a.unit) {
      return near
        ? "numeric values match but the units differ " +
            `(${pyRepr(e.unit)} vs ${pyRepr(a.unit)}); if the unit is not part of ` +
            "the answer, write expect.result.scalar as a bare " +
            "number"
        : _MISMATCH;
    }
    return near ? null : _MISMATCH;
  }
  if ((e === null) !== (a === null)) {
    // one is a number, the other a genuine string -> unequal
    return _MISMATCH;
  }
  return normString(expected) === normString(actual) ? null : _MISMATCH;
}

/** project: restrict a row object to the expected columns. */
function project(row: JsonValue, columns: readonly string[]): PyDict<JsonValue> {
  const out = new PyDict<JsonValue>();
  if (!isDict(row)) {
    for (const c of columns) out.set(c, null);
    return out;
  }
  for (const c of columns) out.set(c, get(row, c));
  return out;
}

/** rows_equal */
function rowsEqual(expectedRow: PyDict<JsonValue>, actualRow: PyDict<JsonValue>, columns: readonly string[], tol: JsonValue): boolean {
  return columns.every((c) => compare(get(expectedRow, c), get(actualRow, c), tol) === null);
}

/** canonical_bag: a hashable multiset key for the projected rows. */
function canonicalBag(rows: readonly PyDict<JsonValue>[], columns: readonly string[]): Map<string, number> {
  const bag = new Map<string, number>();
  for (const row of rows) {
    const key = dumps(
      columns.map((c) => get(row, c)),
      { sortKeys: true, default: (o) => pyStr(o) },
    );
    bag.set(key, (bag.get(key) ?? 0) + 1);
  }
  return bag;
}

function bagsEqual(a: Map<string, number>, b: Map<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, n] of a) if (b.get(k) !== n) return false;
  return true;
}

/** bag_match: multiset equality, every expected row paired with a DISTINCT actual row (Kuhn's augmenting path,
 * iterative). */
function bagMatch(
  expected: readonly PyDict<JsonValue>[],
  actual: readonly PyDict<JsonValue>[],
  columns: readonly string[],
  tol: JsonValue,
): boolean {
  if (expected.length !== actual.length) return false;
  const n = expected.length;
  // Fast path: the two bags are already equal cell-for-cell.
  if (bagsEqual(canonicalBag(expected, columns), canonicalBag(actual, columns))) return true;
  const adj: number[][] = [];
  for (let i = 0; i < n; i++) {
    const row: number[] = [];
    for (let j = 0; j < n; j++) {
      if (rowsEqual(expected[i] as PyDict<JsonValue>, actual[j] as PyDict<JsonValue>, columns, tol)) row.push(j);
    }
    adj.push(row);
  }
  const matchTo: number[] = new Array<number>(n).fill(-1); // actual index -> the expected index it's paired with

  /** augment: DFS for an augmenting path from expected row `start`. A frame is [expected row, position in its
   * candidates, the actual row it is currently trying]. */
  const augment = (start: number): boolean => {
    const seen: boolean[] = new Array<boolean>(n).fill(false);
    const stack: [number, number, number][] = [[start, 0, -1]];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as [number, number, number];
      const candidates = adj[frame[0]] as number[];
      let j: number | null = null;
      while (frame[1] < candidates.length) {
        const c = candidates[frame[1]] as number;
        frame[1] += 1;
        if (!seen[c]) {
          j = c;
          break;
        }
      }
      if (j === null) {
        stack.pop(); // row exhausted; back up to its predecessor
        continue;
      }
      seen[j] = true;
      frame[2] = j;
      if (matchTo[j] === -1) {
        for (const [i, , taken] of stack) matchTo[taken] = i;
        return true;
      }
      stack.push([matchTo[j] as number, 0, -1]);
    }
    return false;
  };

  for (let i = 0; i < n; i++) {
    if (!augment(i)) return false; // expected row i cannot be paired -> not a perfect match
  }
  return true;
}

/** score_scalar */
function scoreScalar(expected: JsonValue, actual: JsonValue, tol: JsonValue): PyDict<JsonValue> {
  const reason = compare(expected, actual, tol);
  const check = pyDict<JsonValue>({ check: "scalar", status: reason ? "fail" : "pass", expected, actual });
  if (reason) check.set("reason", reason);
  return check;
}

/** score_rows */
function scoreRows(spec: PyDict<JsonValue>, expected: JsonValue[], actual: JsonValue, tol: JsonValue): PyDict<JsonValue> {
  if (!isList(actual)) {
    return pyDict<JsonValue>({
      check: "rows",
      status: "fail",
      reason: "actual.rows must be a list, got " + `${pyTypeName(actual)}`,
    });
  }
  // OMITTED and EXPLICITLY EMPTY `columns` must stay distinguishable (see score_execution.py).
  let columns: string[];
  let scalarRows: boolean;
  const declared = get(spec, "columns");
  if (declared !== null) {
    requireList("expect.result.columns", declared, { item: "column name" });
    columns = declared as string[];
    if (columns.length === 0) {
      die(
        "expect.result.columns is empty; omit the key to compare every " +
          "column the expected rows define, or name at least one column",
      );
    }
    scalarRows = false;
  } else {
    const keys = new Set<string>();
    for (const r of expected) if (isDict(r)) for (const k of r.keys()) keys.add(k);
    columns = sortedStrs(keys);
    // Only an omitted `columns` can mean this: no expected row is an object.
    scalarRows = columns.length === 0;
  }
  let exp: PyDict<JsonValue>[];
  let act: PyDict<JsonValue>[];
  if (scalarRows) {
    columns = ["_v"];
    exp = expected.map((r) => pyDict<JsonValue>({ _v: r }));
    act = actual.map((r) => pyDict<JsonValue>({ _v: r }));
  } else {
    if (!expected.every((r) => isDict(r))) die("expect.result.rows mixes object and scalar rows; use one shape");
    exp = expected.filter((r) => isDict(r));
    act = actual.map((r) => project(r, columns));
  }

  const ordered = truthy(get(spec, "ordered"));
  let ok: boolean;
  if (ordered) {
    ok =
      exp.length === act.length &&
      exp.every((e, i) => rowsEqual(e, act[i] as PyDict<JsonValue>, columns, tol));
  } else {
    ok = bagMatch(exp, act, columns, tol);
  }
  const check = pyDict<JsonValue>({
    check: "rows",
    status: ok ? "pass" : "fail",
    expected_count: exp.length,
    actual_count: act.length,
    columns,
    ordered,
  });
  if (!ok) check.set("reason", ordered ? "row sets differ (order-sensitive)" : "row sets differ (as multisets)");
  return check;
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Score expect.result (scalar or row set) against the " +
      "result the app actually produced — execution accuracy for " +
      "data-Q&A agents (see case-format.md).",
  });
  addVersionFlag(ap);
  ap.addArgument("actual", { help: 'JSON: {"scalar":..} | {"rows":[..]} | ' + '{"missing":true,"reason":..}' });
  ap.addArgument("expect", { help: "case 'expect' object JSON" });
  ap.addArgument("--float-tolerance", {
    type: "float",
    default: float(0),
    help:
      "absolute tolerance for numeric cell comparison " +
      "(default 0.0 = exact); overridden per-case by " +
      "expect.result.float_tolerance",
  });
  const a = ap.parseArgs(argv);
  const floatTolerance = a["float_tolerance"] as JsonValue;
  // Validated after parse_args() rather than through an argparse `type=` callable (see _common.require_range).
  requireRange("--float-tolerance", floatTolerance, { lo: 0, note: _TOL_NOTE });

  const expect = loadObject(a["expect"] as string);
  // The same optional_mapping the sibling scorers apply to their own expectation blocks.
  const spec = optionalMapping("expect.result", get(expect, "result"));
  if (!truthy(spec) || (!spec.has("scalar") && !spec.has("rows"))) {
    // Nothing to score for this layer — not every case is a data question.
    printStdout(
      dumps(pyDict<JsonValue>({ layer: "execution", verdict: "unscored", checks: [], unscorable: 0 }), { indent: 2 }),
    );
    return 0;
  }
  if (spec.has("scalar") && spec.has("rows")) die("expect.result has both 'scalar' and 'rows'; use exactly one");

  const tol = get(spec, "float_tolerance", floatTolerance);
  if (!isNumber(tol)) die("expect.result.float_tolerance must be a number");
  requireRange("expect.result.float_tolerance", tol, { lo: 0, note: _TOL_NOTE });

  const actual = loadObject(a["actual"] as string);
  if (truthy(get(actual, "missing"))) {
    const reason = get(actual, "reason", "runner could not extract a result set");
    printStdout(
      dumps(
        pyDict<JsonValue>({
          layer: "execution",
          verdict: "unscored",
          checks: [pyDict<JsonValue>({ check: spec.has("scalar") ? "scalar" : "rows", status: "unscorable", reason })],
          unscorable: 1,
        }),
        { indent: 2 },
      ),
    );
    return 0;
  }

  let check: PyDict<JsonValue>;
  if (spec.has("scalar")) {
    if (!actual.has("scalar")) die("case expects a scalar result but actual has no 'scalar' key");
    check = scoreScalar(spec.get("scalar") as JsonValue, actual.get("scalar") as JsonValue, tol);
  } else {
    if (!actual.has("rows")) die("case expects rows but actual has no 'rows' key");
    const rows = spec.get("rows");
    if (!isList(rows)) die("expect.result.rows must be a list");
    check = scoreRows(spec, rows, actual.get("rows") as JsonValue, tol);
  }

  const status = check.get("status") as string;
  printStdout(
    dumps(
      pyDict<JsonValue>({
        layer: "execution",
        verdict: status === "pass" || status === "fail" ? status : "unscored",
        checks: [check],
        unscorable: status === "unscorable" ? 1 : 0,
      }),
      { indent: 2 },
    ),
  );
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
