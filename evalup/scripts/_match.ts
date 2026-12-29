// How the scorers compare text, numbers in text, and JSON values (#309). No Python twin. The rules are documented for
// users in docs/concepts.md ("How values are compared").
import { nfc } from "./_common.ts";
import { type JsonValue, isBool, isDict, isList, isStr, pyEq } from "./_pyjson.ts";
import { type Match, type Pattern, compile } from "./_pyre.ts";
import { cpArray, isAlnum } from "./_pystr.ts";

// Every key and value is one UTF-16 unit, so folding moves no offset.
const FOLDS = new Map<string, string>();
for (const c of "\u2018\u2019\u201a\u201b\u02bc") FOLDS.set(c, "'");
for (const c of "\u201c\u201d\u201e\u201f") FOLDS.set(c, '"');
for (const c of "\u2010\u2011\u2012\u2013\u2014\u2015\u2212") FOLDS.set(c, "-");
for (const c of "\u00a0\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f\u205f") FOLDS.set(c, " ");

/** Curly quotes, dashes and special spaces as the plain characters they stand for. */
export function foldTypography(s: string): string {
  let out = "";
  for (const c of s) out += FOLDS.get(c) ?? c;
  return out;
}

/** Text with no letter or digit asks for the character itself: an entry "\u2014" is about em dashes, not hyphens. */
export function hasWord(s: string): boolean {
  return cpArray(s).some((c) => isAlnum(c));
}

/** ISO 4217's currency codes, as a regex alternation. */
export const CURRENCY_CODES =
  "AED|AFN|ALL|AMD|ANG|AOA|ARS|AUD|AWG|AZN|BAM|BBD|BDT|BGN|BHD|BIF|BMD|BND|BOB|BRL|BSD|BTN|BWP|BYN|BZD|CAD|CDF|CHF|" +
  "CLP|CNY|COP|CRC|CUP|CVE|CZK|DJF|DKK|DOP|DZD|EGP|ERN|ETB|EUR|FJD|FKP|GBP|GEL|GHS|GIP|GMD|GNF|GTQ|GYD|HKD|HNL|HTG|" +
  "HUF|IDR|ILS|INR|IQD|IRR|ISK|JMD|JOD|JPY|KES|KGS|KHR|KMF|KPW|KRW|KWD|KYD|KZT|LAK|LBP|LKR|LRD|LSL|LYD|MAD|MDL|MGA|" +
  "MKD|MMK|MNT|MOP|MRU|MUR|MVR|MWK|MXN|MYR|MZN|NAD|NGN|NIO|NOK|NPR|NZD|OMR|PAB|PEN|PGK|PHP|PKR|PLN|PYG|QAR|RON|RSD|" +
  "RUB|RWF|SAR|SBD|SCR|SDG|SEK|SGD|SHP|SLE|SOS|SRD|SSP|STN|SVC|SYP|SZL|THB|TJS|TMT|TND|TOP|TRY|TTD|TWD|TZS|UAH|UGX|" +
  "USD|UYU|UZS|VES|VND|VUV|WST|XAF|XCD|XOF|XPF|YER|ZAR|ZMW|ZWL";
/** The body of a character class: one currency symbol. */
export const CURRENCY_SYMBOLS = "$£¥\u20a0-\u20c0";
/** What may group thousands besides "." : a comma, an apostrophe, or a space that does not break a line. */
export const GROUP_SEPARATORS = ",\u066c'\u2019\u00a0\u2007\u2009\u202f";

// The numbers of a text, most specific spelling first. A dotted chain (a date, a version, an IP address) is not one
// number, and its parts are read one by one.
const NUMBER: Pattern = compile(
  String.raw`(?P<dotted>[1-9]\d{0,2}(?:(?:\.\d{3}){2,}|(?:\.\d{3})+,\d{1,2})(?![.,]?\d))` +
    String.raw`|(?P<chain>\d+(?:\.\d+){2,})` +
    String.raw`|(?:₹|Rs\.?|INR)\s?(?P<indian>[1-9]\d?(?:,\d\d)+,\d{3}(?!\d)(?:\.\d+)?)` +
    String.raw`|(?P<grouped>[1-9]\d{0,2}(?P<sep>[${GROUP_SEPARATORS}])\d{3}(?:(?P=sep)\d{3})*(?!\d)(?:[.\u066b]\d+)?)` +
    String.raw`|[${CURRENCY_SYMBOLS}]\s?(?P<after>\d+,\d{1,2}(?![.,]?\d))` +
    String.raw`|(?P<before>\d+,\d{1,2}(?=\s?[${CURRENCY_SYMBOLS}]))` +
    String.raw`|(?P<plain>\d+(?:[.\u066b]\d+)?|(?<![\w.])\.\d+)`,
);
const DIGITS: Pattern = compile(String.raw`\d+`);
const ZEROS: Pattern = compile("[0\u0660]*");
const END_ZEROS: Pattern = compile("[0\u0660]*\\Z");
const NEGATIVE_ENTRY: Pattern = compile(String.raw`-[${CURRENCY_SYMBOLS}]?\.?\d`);

/** One number of a text: where it starts and ends, its first character past any leading zeros, and the first place it
 * can be cut without changing its value (its end, or before decimals that are all zeros). */
interface NumberSpan {
  from: number;
  to: number;
  lead: number;
  cut: number;
}

function numberSpan(from: number, number: string, point: number): NumberSpan {
  const to = from + number.length;
  let cut = to;
  if (point >= 0) {
    cut = from + (END_ZEROS.search(number) as Match).start();
    if (cut === from + point + 1) cut -= 1; // "5.00": the point goes too
  }
  return { from, to, lead: from + (ZEROS.match(number) as Match).end(), cut };
}

/** The numbers of `text`, in UTF-16 offsets. */
function numberSpans(text: string): NumberSpan[] {
  // One unit per half of an astral character, so _pyre's code point offsets are UTF-16 offsets.
  let flat = "";
  for (let i = 0; i < text.length; i++) {
    const u = text.charCodeAt(i);
    flat += u >= 0xd800 && u <= 0xdfff ? "\ufffd" : (text[i] as string);
  }
  const out: NumberSpan[] = [];
  for (const m of NUMBER.finditer(flat)) {
    const chain = m.group("chain");
    if (chain !== null) {
      for (const d of DIGITS.finditer(chain)) out.push(numberSpan(m.start() + d.start(), d.group(0) as string, -1));
      continue;
    }
    const name = (["dotted", "indian", "grouped", "after", "before", "plain"] as const).find((g) => m.group(g) !== null) as string;
    const number = m.group(name) as string;
    const comma = name === "dotted" || name === "after" || name === "before";
    const point = comma ? number.indexOf(",") : Math.max(number.indexOf("."), number.indexOf("\u066b"));
    out.push(numberSpan(m.start(name), number, point));
  }
  return out;
}

/** Whether the match text[start:end] cuts no number down to another value. Zeros that change nothing may be left
 * outside: 5 is in "5.00" and in "05". Only digits and their separators make a longer number: what follows one (the K
 * of "4K TV", the T of "$5 T-shirt", "million") is not read here, so "5" is in "5 million" as it always was. Multipliers
 * are the amount check's (score_execution.ts), which sees the whole value and not a sentence. */
function keepsNumbers(text: string, start: number, end: number, negative: boolean, numbers: readonly NumberSpan[]): boolean {
  if (negative && start > 0 && isAlnum(text[start - 1] as string)) return false; // the "-5" of "3-5"
  for (const { from, to, lead, cut } of numbers) {
    if (to <= start) continue;
    if (from >= end) break;
    if (start > lead || end < cut) return false;
  }
  return true;
}

/** Where a plain (not /regex/) entry is in `text`, as [start, end] in UTF-16 units; both in NFC. `whole`: a match that
 * is only part of a longer number does not count. */
export function plainSpans(entry: string, text: string, whole: boolean, max = Infinity): [number, number][] {
  const words = hasWord(entry);
  const needle = words ? foldTypography(entry) : entry;
  const hay = words ? foldTypography(text) : text;
  const out: [number, number][] = [];
  if (needle === "") return out;
  const splitsPair = (i: number): boolean => i > 0 && i < hay.length && hay.codePointAt(i - 1) as number > 0xffff;
  const numeric = whole && DIGITS.search(needle) !== null;
  const negative = NEGATIVE_ENTRY.match(needle) !== null;
  let numbers: NumberSpan[] | null = null;
  let first = 0; // the first number that can still touch a match
  for (let at = hay.indexOf(needle); at >= 0 && out.length < max; at = hay.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    if (splitsPair(at) || splitsPair(end)) continue;
    if (numeric) {
      numbers ??= numberSpans(text);
      while (first < numbers.length && (numbers[first] as NumberSpan).to <= at) first += 1;
      const near: NumberSpan[] = [];
      for (let i = first; i < numbers.length && (numbers[i] as NumberSpan).from < end; i++) near.push(numbers[i] as NumberSpan);
      if (!keepsNumbers(text, at, end, negative, near)) continue;
    }
    out.push([at, end]);
  }
  return out;
}

/** The same JSON value: a mapping in any key order, 1500 and 1500.0, strings in NFC. A boolean is never a number. */
export function sameJson(a: JsonValue, b: JsonValue): boolean {
  if (isBool(a) || isBool(b)) return a === b;
  if (isStr(a) && isStr(b)) return nfc(a) === nfc(b);
  if (isList(a) && isList(b)) return a.length === b.length && a.every((x, i) => sameJson(x, b[i] as JsonValue));
  if (isDict(a) && isDict(b)) {
    if (a.size !== b.size) return false;
    const other = new Map<string, JsonValue>([...b].map(([k, v]) => [nfc(k), v]));
    return [...a].every(([k, v]) => other.has(nfc(k)) && sameJson(v, other.get(nfc(k)) as JsonValue));
  }
  return pyEq(a, b);
}
