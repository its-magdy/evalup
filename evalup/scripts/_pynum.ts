// Python 3.11 number semantics for the TypeScript port (docs/ts-port-handoff.md §2, §3; stage 0b).
//
// Every float Python prints, rounds or formats goes through here, so a TS run writes the bytes a Python run
// writes. Proven against CPython 3.11.11 by tests-ts/pynum.test.ts (goldens from tests-ts/golden-gen/gen_pynum.py)
// and a local live fuzz (tests-ts/golden-gen/fuzz_pynum.py).
//
// The int/float split. JavaScript has one number type; Python has two, and they print differently (`1` vs `1.0`).
// The rule used across _pynum, _pyjson and _pystr:
//   - a `number` that is integral (Number.isInteger) is a Python int; any other `number` (fraction, NaN, ±inf) is
//     a Python float;
//   - a `bigint` is a Python int (what _pyjson gives for integers past ±(2^53−1));
//   - a `PyFloat` is a Python float whatever its value: `float(1)` prints `1.0`. A porter wraps every value that
//     is a float in Python and can be integral (`float(x)`), and unwraps with `toNumber` for arithmetic.
//   - `boolean` is Python's bool (an int subclass: `isInt` says no, arithmetic helpers accept it as 0/1).
//   - every helper whose Python result is a float (trueDiv, roundF and pyRound of a float, pySum with a float,
//     median of an even count, totalSeconds, pyPow, normalInvCdf, float // and %) returns PyFloatValue,
//     `number | PyFloat`: an integral or -0.0 result is a PyFloat, so it dumps as `2.0`, and the type checker
//     makes the caller say toNumber before doing arithmetic with it. asFloat(x) wraps a computed float the same
//     way. Test numbers with isNumber/isInt/isFloat, never `typeof x === "number"` (tests-ts/pycompat-lint).
//
// Inventory: what scripts/*.py use, and where (surveyed 2026-12-07 on the umbrella branch).
//   round(x, n), n = 1, 3, 4, 5, 6, 9 and a variable (_common.infra_rate)
//                                 _common _exec build_review_viewer cluster_failures judge_run normalize_trace
//                                 reduce_repeats run_cases run_history score_agreement score_cost score_routing
//                                 sim_replay stats trajectory_match wait_run                         -> pyRound
//   round(x) to an int            build_review_viewer judge_run run_cases score_cost                  -> pyRound
//   f-string specs `.0%` `.1%` `+.1%` (gate, stats, run_cases, score_agreement, score_cost, validate_cases),
//     `.2f` (run_cases, sim_run), `.3f` `.4f` (stats, run_cases, score_cost), `g` (run_cases, stats,
//     score_answer, score_authz), `.6g` (score_agreement), `016x` (_sse), `<16` (rule_report)       -> fmt
//   str(float) / repr(float) in f-strings and messages, everywhere                     -> floatRepr, pyStr (_pystr)
//   math.comb                     reduce_repeats score_agreement stats                                 -> comb
//   int / int true division of math.comb results, int * float (0.5 ** n)
//                                 reduce_repeats score_agreement stats                     -> trueDiv, intToFloat
//   math.isfinite / isnan / ceil / sqrt   build_review_viewer make_plan run_cases score_cost score_execution
//                                 stats: IEEE-identical in JS (Number.isFinite, Number.isNaN, Math.ceil,
//                                 Math.sqrt); nothing here
//   statistics.median             sim_run (of ints, then int())                                        -> median
//   statistics.NormalDist().inv_cdf   stats (z_sum)                                                   -> normalInvCdf
//   decimal.Decimal(str) * 10**6, to_integral_value   score_cost (price table)                -> decimalScaled
//   int(str) / float(str)         score_execution.as_number, run_cases (Retry-After, ~1505), _sse._at,
//                                 normalize_trace, converse and make_plan backoff lists, argparse type=int/float
//                                                                                  -> pyIntFromStr, pyFloatFromStr
//   // and % on ints             judge_run sim_run run_history score_cost run_cases converse    -> floorDiv, pyMod
//   sum() of floats               many: plain left-to-right addition (3.11; 3.12 compensates)         -> pySum
//   float ** int (p ** i)         score_agreement: the C library's pow() through bun:ffi, as CPython calls it
//                                 (JavaScript's `**` is several ulps off for large exponents)        -> pyPow

import { FFIType, dlopen } from "bun:ffi";

// ---------------------------------------------------------------------------------------------------------------
// Python's exception types, as far as a caller needs to tell them apart. `message` is Python's str(exc).

export class PyValueError extends Error {
  override name = "ValueError";
}
export class PyTypeError extends Error {
  override name = "TypeError";
}
export class PyOverflowError extends Error {
  override name = "OverflowError";
}
export class PyZeroDivisionError extends Error {
  override name = "ZeroDivisionError";
}
/** statistics.StatisticsError, a ValueError. */
export class StatisticsError extends PyValueError {
  override name = "StatisticsError";
}

// ---------------------------------------------------------------------------------------------------------------
// The float wrapper.

/** A Python float. Needed only where the value can be integral (`1.0`, `-0.0`), but legal for any float.
 *
 * It is an object: `typeof` says "object", `=== 1` is false, a Set or a Map key compares it by identity. Test with
 * isNumber/isFloat, take its value with toNumber, compare with pyEq. valueOf and toString are defined so that a
 * coercion the type checker did not stop still does the Python thing: `+x`, `x < 2` use the value, `${x}` prints
 * Python's str(float) ("1.0"). */
export class PyFloat {
  readonly value: number;
  readonly pyTypeName = "float";
  constructor(value: number) {
    this.value = value;
  }
  valueOf(): number {
    return this.value;
  }
  toString(): string {
    return floatRepr(this.value);
  }
}

/** A float result as the value model holds it: a PyFloat when integral or -0.0 (else it would print as an int),
 * the plain number otherwise. Every helper here that returns a Python float returns this, so the type checker
 * demands toNumber before arithmetic. */
export type PyFloatValue = number | PyFloat;

/** Wrap a computed float per the value model (see PyFloatValue). */
export function asFloat(x: number): PyFloatValue {
  return Number.isInteger(x) ? new PyFloat(x) : x;
}

/** Python's float(x) for a number the porter knows is a float in Python. */
export function float(x: number | bigint | PyFloat | boolean): PyFloat {
  if (x instanceof PyFloat) return x;
  if (typeof x === "bigint") return new PyFloat(bigToFloat(x));
  if (typeof x === "boolean") return new PyFloat(x ? 1 : 0);
  return new PyFloat(x);
}

/** The JS number for arithmetic. A bigint is converted as Python's float(int) is (correctly rounded). */
export function toNumber(x: number | bigint | PyFloat | boolean): number {
  if (x instanceof PyFloat) return x.value;
  if (typeof x === "bigint") return bigToFloat(x);
  if (typeof x === "boolean") return x ? 1 : 0;
  return x;
}

/** Python's isinstance(x, int) and not isinstance(x, bool). */
export function isInt(x: unknown): x is number | bigint {
  return typeof x === "bigint" || (typeof x === "number" && Number.isInteger(x));
}

/** Python's isinstance(x, float). */
export function isFloat(x: unknown): x is number | PyFloat {
  return x instanceof PyFloat || (typeof x === "number" && !Number.isInteger(x));
}

/** Python's isinstance(x, (int, float)) and not isinstance(x, bool). */
export function isNumber(x: unknown): x is number | bigint | PyFloat {
  return typeof x === "number" || typeof x === "bigint" || x instanceof PyFloat;
}

// ---------------------------------------------------------------------------------------------------------------
// Exact decimal expansion of a double, the base of every correctly rounded conversion below.

const view = new DataView(new ArrayBuffer(8));
const pow10Cache: bigint[] = [];
function pow10(n: number): bigint {
  if (n < 64) {
    let v = pow10Cache[n];
    if (v === undefined) {
      v = 10n ** BigInt(n);
      pow10Cache[n] = v;
    }
    return v;
  }
  return 10n ** BigInt(n);
}

/** |x| = digits / 10^scale exactly, for finite x. */
function exactDecimal(x: number): { neg: boolean; digits: bigint; scale: number } {
  view.setFloat64(0, x);
  const hi = view.getUint32(0);
  const lo = view.getUint32(4);
  const neg = hi >>> 31 === 1;
  const biased = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let exp: number;
  if (biased === 0) exp = -1074;
  else {
    mant |= 1n << 52n;
    exp = biased - 1075;
  }
  if (mant === 0n) return { neg, digits: 0n, scale: 0 };
  if (exp >= 0) return { neg, digits: mant << BigInt(exp), scale: 0 };
  return { neg, digits: mant * 5n ** BigInt(-exp), scale: -exp };
}

/** round(digits / 10^drop) to an integer, half to even. */
function divRoundHalfEven(digits: bigint, drop: number): bigint {
  if (drop <= 0) return digits * pow10(-drop);
  const div = pow10(drop);
  const q = digits / div;
  const r2 = (digits % div) * 2n;
  if (r2 > div || (r2 === div && (q & 1n) === 1n)) return q + 1n;
  return q;
}

/** |x| rounded half-even to `places` decimal places, as an integer count of 10^-places. */
function roundToPlaces(x: number, places: number): { neg: boolean; units: bigint } {
  const { neg, digits, scale } = exactDecimal(x);
  return { neg, units: divRoundHalfEven(digits, scale - places) };
}

/** |x| rounded half-even to `sig` significant digits: a digit string of length `sig` and the exponent of its
 * first digit. Zero gives all zeros and exponent 0. */
function roundToSignificant(x: number, sig: number): { neg: boolean; digits: string; exp10: number } {
  const { neg, digits, scale } = exactDecimal(x);
  if (digits === 0n) return { neg, digits: "0".repeat(sig), exp10: 0 };
  const len = digits.toString().length;
  let exp10 = len - 1 - scale;
  let q = divRoundHalfEven(digits, len - sig);
  let s = q.toString();
  if (s.length > sig) {
    q /= 10n;
    s = q.toString();
    exp10 += 1;
  }
  return { neg, digits: s, exp10 };
}

/** The shortest digits that round-trip, and the exponent of the first. JavaScript's Number::toString picks the
 * same digits as Python's repr (shortest, then closest, then even); the goldens hold that to every case tried. */
function shortestDigits(x: number): { digits: string; exp10: number } {
  const s = String(Math.abs(x));
  const eAt = s.indexOf("e");
  const mant = eAt < 0 ? s : s.slice(0, eAt);
  const e = eAt < 0 ? 0 : Number(s.slice(eAt + 1));
  const dot = mant.indexOf(".");
  const intPart = dot < 0 ? mant : mant.slice(0, dot);
  const fracPart = dot < 0 ? "" : mant.slice(dot + 1);
  let digits = intPart + fracPart;
  let exp10 = e + intPart.length - 1;
  let lead = 0;
  while (lead < digits.length - 1 && digits[lead] === "0") lead++;
  digits = digits.slice(lead);
  exp10 -= lead;
  let end = digits.length;
  while (end > 1 && digits[end - 1] === "0") end--;
  return { digits: digits.slice(0, end), exp10 };
}

function expSuffix(exp10: number, upper = false): string {
  const a = Math.abs(exp10);
  return (upper ? "E" : "e") + (exp10 < 0 ? "-" : "+") + (a < 10 ? "0" : "") + String(a);
}

// ---------------------------------------------------------------------------------------------------------------
// str() and repr() of numbers.

/** repr(float) and str(float). */
export function floatRepr(value: number | PyFloat): string {
  const x = value instanceof PyFloat ? value.value : value;
  if (Number.isNaN(x)) return "nan";
  if (x === Infinity) return "inf";
  if (x === -Infinity) return "-inf";
  const sign = x < 0 || Object.is(x, -0) ? "-" : "";
  if (x === 0) return sign + "0.0";
  const { digits, exp10 } = shortestDigits(x);
  const decpt = exp10 + 1;
  if (decpt > -4 && decpt <= 16) {
    if (decpt <= 0) return sign + "0." + "0".repeat(-decpt) + digits;
    if (decpt >= digits.length) return sign + digits + "0".repeat(decpt - digits.length) + ".0";
    return sign + digits.slice(0, decpt) + "." + digits.slice(decpt);
  }
  return sign + digits[0] + (digits.length > 1 ? "." + digits.slice(1) : "") + expSuffix(exp10);
}

/** str(int) for an int held as an integral number or a bigint. */
export function intStr(x: number | bigint): string {
  if (typeof x === "bigint") return x.toString();
  if (!Number.isInteger(x)) throw new PyTypeError(`intStr: ${String(x)} is not an int`);
  if (Number.isSafeInteger(x)) return String(x === 0 ? 0 : x);
  return BigInt(x).toString();
}

/** str() of a number under the int/float rule above. */
export function numStr(x: number | bigint | PyFloat | boolean): string {
  if (typeof x === "boolean") return x ? "True" : "False";
  if (x instanceof PyFloat) return floatRepr(x.value);
  if (typeof x === "bigint") return x.toString();
  return Number.isInteger(x) ? intStr(x) : floatRepr(x);
}

// ---------------------------------------------------------------------------------------------------------------
// round()

/** Python's round(). With `ndigits` omitted: an int. With it: the type follows the input, as in Python: a float
 * (a PyFloat, or a non-integral number) gives a PyFloatValue, an int (an integral number, a bigint) gives an int.
 * For a value that is a float in Python but an integral JS number here, use roundF. */
export function pyRound(x: number | bigint | PyFloat | boolean): number | bigint;
export function pyRound(x: bigint, ndigits: number): bigint;
export function pyRound(x: number | PyFloat | boolean, ndigits: number): number | PyFloat;
export function pyRound(x: number | bigint | PyFloat | boolean, ndigits?: number): number | bigint | PyFloat {
  if (ndigits !== undefined && (x instanceof PyFloat || (typeof x === "number" && !Number.isInteger(x)))) {
    return roundF(x, ndigits);
  }
  if (ndigits !== undefined && typeof x === "number") return Number(roundIntBig(BigInt(x), Math.min(ndigits, 0)));
  if (ndigits !== undefined && typeof x === "boolean") return x ? 1 : 0;
  return roundRaw(x, ndigits);
}

/** round(x, ndigits) for x a Python float, whatever its JS form: always a PyFloatValue. */
export function roundF(x: number | PyFloat, ndigits: number): PyFloatValue {
  return asFloat(roundRaw(x instanceof PyFloat ? x.value : x, ndigits) as number);
}

function roundRaw(x: number | bigint | PyFloat | boolean, ndigits?: number): number | bigint {
  if (typeof x === "boolean") x = x ? 1 : 0;
  if (typeof x === "bigint") return ndigits === undefined || ndigits >= 0 ? x : roundIntBig(x, ndigits);
  const v = x instanceof PyFloat ? x.value : x;
  if (ndigits === undefined) {
    if (Number.isNaN(v)) throw new PyValueError("cannot convert float NaN to integer");
    if (!Number.isFinite(v)) throw new PyOverflowError("cannot convert float infinity to integer");
    const f = Math.floor(v);
    const diff = v - f;
    let r = f;
    if (diff > 0.5 || (diff === 0.5 && f % 2 !== 0)) r = f + 1;
    return r === 0 ? 0 : r;
  }
  if (!Number.isFinite(v) || v === 0) return v;
  // CPython's float_round: NDIGITS_MAX = (int)((DBL_MANT_DIG - DBL_MIN_EXP) * 0.30103) = 323,
  // NDIGITS_MIN = -(int)((DBL_MAX_EXP + 1) * 0.30103) = -308.
  if (ndigits > 323) return v;
  if (ndigits < -308) return 0 * v;
  const { neg, units } = roundToPlaces(v, ndigits);
  const text = (neg ? "-" : "") + units.toString() + "e" + String(-ndigits);
  const out = Number(text);
  if (!Number.isFinite(out)) throw new PyOverflowError("rounded value too large to represent");
  return out;
}

function roundIntBig(x: bigint, ndigits: number): bigint {
  if (ndigits >= 0) return x;
  // int.__round__ with negative ndigits: half to even on the exact value.
  const div = pow10(-ndigits);
  const neg = x < 0n;
  const a = neg ? -x : x;
  let q = a / div;
  const r2 = (a % div) * 2n;
  if (r2 > div || (r2 === div && (q & 1n) === 1n)) q += 1n;
  const out = q * div;
  return neg ? -out : out;
}

// ---------------------------------------------------------------------------------------------------------------
// format(value, spec): the format-spec mini-language, for the specs scripts use and their near neighbours.

interface Spec {
  fill: string;
  align: string;
  sign: string;
  z: boolean;
  alt: boolean;
  zero: boolean;
  width: number;
  grouping: string;
  precision: number;
  type: string;
}

function parseSpec(spec: string): Spec {
  const cps = Array.from(spec);
  let i = 0;
  let fill = "";
  let align = "";
  const isAlign = (c: string | undefined): boolean => c === "<" || c === ">" || c === "^" || c === "=";
  if (cps.length >= 2 && isAlign(cps[1])) {
    fill = cps[0] ?? "";
    align = cps[1] ?? "";
    i = 2;
  } else if (isAlign(cps[0])) {
    align = cps[0] ?? "";
    i = 1;
  }
  let sign = "";
  if (cps[i] === "+" || cps[i] === "-" || cps[i] === " ") sign = cps[i++] ?? "";
  let z = false;
  if (cps[i] === "z") {
    z = true;
    i++;
  }
  let alt = false;
  if (cps[i] === "#") {
    alt = true;
    i++;
  }
  let zero = false;
  if (cps[i] === "0") {
    zero = true;
    i++;
  }
  let width = -1;
  let start = i;
  while (i < cps.length && (cps[i] ?? "") >= "0" && (cps[i] ?? "") <= "9") i++;
  if (i > start) width = Number(cps.slice(start, i).join(""));
  let grouping = "";
  if (cps[i] === "," || cps[i] === "_") grouping = cps[i++] ?? "";
  let precision = -1;
  if (cps[i] === ".") {
    i++;
    start = i;
    while (i < cps.length && (cps[i] ?? "") >= "0" && (cps[i] ?? "") <= "9") i++;
    if (i === start) throw new PyValueError("Format specifier missing precision");
    precision = Number(cps.slice(start, i).join(""));
  }
  let type = "";
  if (i < cps.length) type = cps[i++] ?? "";
  if (i < cps.length) throw new PyValueError("Invalid format specifier");
  if (zero && fill === "" && align === "") {
    fill = "0";
    align = "=";
  }
  if (fill === "") fill = " ";
  return { fill, align, sign, z, alt, zero, width, grouping, precision, type };
}

function group(intDigits: string, sep: string, every: number): string {
  if (sep === "") return intDigits;
  let out = "";
  for (let i = intDigits.length; i > 0; i -= every) {
    const piece = intDigits.slice(Math.max(0, i - every), i);
    out = out === "" ? piece : piece + sep + out;
  }
  return out;
}

function pad(sign: string, body: string, s: Spec, defaultAlign: string): string {
  const align = s.align || defaultAlign;
  const len = Array.from(sign + body).length;
  const n = s.width - len;
  if (n <= 0) return sign + body;
  const fill = s.fill.repeat(n);
  switch (align) {
    case "<":
      return sign + body + fill;
    case ">":
      return fill + sign + body;
    case "=":
      return sign + fill + body;
    default: {
      const left = s.fill.repeat(Math.floor(n / 2));
      const right = s.fill.repeat(n - Math.floor(n / 2));
      return left + sign + body + right;
    }
  }
}

function signOf(neg: boolean, s: Spec): string {
  if (neg) return "-";
  if (s.sign === "+") return "+";
  if (s.sign === " ") return " ";
  return "";
}

function formatInt(v: bigint, s: Spec): string {
  if (s.precision >= 0) throw new PyValueError("Precision not allowed in integer format specifier");
  if (s.z) throw new PyValueError("Negative zero coercion (z) not allowed in integer format specifier");
  const neg = v < 0n;
  const a = neg ? -v : v;
  let body: string;
  let prefix = "";
  switch (s.type) {
    case "":
    case "d":
    case "n":
      body = group(a.toString(), s.grouping, 3);
      break;
    case "x":
      body = group(a.toString(16), s.grouping === "_" ? "_" : "", 4);
      if (s.alt) prefix = "0x";
      break;
    case "X":
      body = group(a.toString(16).toUpperCase(), s.grouping === "_" ? "_" : "", 4);
      if (s.alt) prefix = "0X";
      break;
    case "o":
      body = group(a.toString(8), s.grouping === "_" ? "_" : "", 4);
      if (s.alt) prefix = "0o";
      break;
    case "b":
      body = group(a.toString(2), s.grouping === "_" ? "_" : "", 4);
      if (s.alt) prefix = "0b";
      break;
    default:
      throw new PyValueError(`Unknown format code '${s.type}' for object of type 'int'`);
  }
  if (s.align === "=" && s.fill === "0" && s.grouping !== "") {
    throw new PyValueError("fmt: zero padding with grouping is not supported");
  }
  return pad(signOf(neg, s) + prefix, body, s, ">");
}

const FLOAT_TYPES = ["", "e", "E", "f", "F", "g", "G", "%", "n"];

function formatFloat(v: number, s: Spec): string {
  let type = s.type;
  if (!FLOAT_TYPES.includes(type)) throw new PyValueError(`Unknown format code '${type}' for object of type 'float'`);
  if (type === "n") type = "g";
  const upper = type === "F" || type === "E" || type === "G";
  if (type === "%") v = v * 100;
  if (Number.isNaN(v) || !Number.isFinite(v)) {
    const neg = v === -Infinity;
    let word = Number.isNaN(v) ? "nan" : "inf";
    if (upper) word = word.toUpperCase();
    if (type === "%") word += "%";
    return pad(signOf(neg, s), word, s, ">");
  }
  let neg = v < 0 || Object.is(v, -0);
  let body: string;
  if (type === "") {
    if (s.precision >= 0) throw new PyValueError("fmt: a float with precision and no type is not supported");
    body = floatRepr(Math.abs(v));
    if (s.grouping !== "") body = groupFixed(body, s.grouping);
  } else if (type === "f" || type === "F" || type === "%") {
    const p = s.precision < 0 ? 6 : s.precision;
    const r = roundToPlaces(v, p);
    let digits = r.units.toString();
    if (p > 0) {
      digits = digits.padStart(p + 1, "0");
      body = group(digits.slice(0, -p), s.grouping, 3) + "." + digits.slice(-p);
    } else body = group(digits, s.grouping, 3) + (s.alt ? "." : "");
    if (s.z && r.units === 0n) neg = false;
    if (type === "%") body += "%";
  } else if (type === "e" || type === "E") {
    const p = s.precision < 0 ? 6 : s.precision;
    const r = roundToSignificant(v, p + 1);
    body = (r.digits[0] ?? "0") + (p > 0 || s.alt ? "." : "") + r.digits.slice(1) + expSuffix(r.exp10, upper);
    if (s.z && allZeros(r.digits)) neg = false;
  } else if (type === "g" || type === "G") {
    let p = s.precision < 0 ? 6 : s.precision;
    if (p === 0) p = 1;
    const r = roundToSignificant(v, p);
    let digits = r.digits;
    const zero = allZeros(digits);
    if (s.z && zero) neg = false;
    if (!s.alt) {
      let end = digits.length;
      while (end > 1 && digits[end - 1] === "0") end--;
      digits = digits.slice(0, end);
    }
    const exp10 = zero ? 0 : r.exp10;
    const decpt = exp10 + 1;
    if (decpt > -4 && decpt <= p) {
      if (decpt <= 0) body = "0." + "0".repeat(-decpt) + digits;
      else if (decpt >= digits.length) {
        body = group(digits + "0".repeat(decpt - digits.length), s.grouping, 3) + (s.alt ? "." : "");
      } else body = group(digits.slice(0, decpt), s.grouping, 3) + "." + digits.slice(decpt);
    } else {
      body = (digits[0] ?? "0") + (digits.length > 1 || s.alt ? "." + digits.slice(1) : "") + expSuffix(exp10, upper);
    }
  } else {
    type = s.type;
    throw new PyValueError(`Unknown format code '${type}' for object of type 'float'`);
  }
  if (s.align === "=" && s.fill === "0" && s.grouping !== "") {
    throw new PyValueError("fmt: zero padding with grouping is not supported");
  }
  return pad(signOf(neg, s), body, s, ">");
}

function groupFixed(body: string, sep: string): string {
  let i = 0;
  while (i < body.length && body.charCodeAt(i) >= 48 && body.charCodeAt(i) <= 57) i++;
  return group(body.slice(0, i), sep, 3) + body.slice(i);
}

function allZeros(digits: string): boolean {
  for (let i = 0; i < digits.length; i++) if (digits[i] !== "0") return false;
  return true;
}

function formatStr(v: string, s: Spec): string {
  if (s.type !== "" && s.type !== "s") throw new PyValueError(`Unknown format code '${s.type}' for object of type 'str'`);
  if (s.sign !== "") throw new PyValueError("Sign not allowed in string format specifier");
  if (s.align === "=") throw new PyValueError("'=' alignment not allowed in string format specifier");
  let body = v;
  if (s.precision >= 0) body = Array.from(v).slice(0, s.precision).join("");
  return pad("", body, s, "<");
}

/** Python's format(value, spec) and f"{value:spec}". */
export function fmt(value: number | bigint | PyFloat | boolean | string, spec: string): string {
  const s = parseSpec(spec);
  if (typeof value === "string") return formatStr(value, s);
  if (typeof value === "boolean") {
    if (spec === "") return value ? "True" : "False";
    value = value ? 1 : 0;
  }
  if (typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value))) {
    const big = typeof value === "bigint" ? value : BigInt(value);
    if (!FLOAT_TYPES.includes(s.type) || s.type === "" || s.type === "n") return formatInt(big, s);
    return formatFloat(typeof value === "bigint" ? bigToFloat(value) : value, s);
  }
  const v = value instanceof PyFloat ? value.value : value;
  return formatFloat(v, s);
}

// ---------------------------------------------------------------------------------------------------------------
// Integer arithmetic Python does exactly.

/** Python's float(int): correctly rounded, OverflowError past the float range. */
export function intToFloat(x: bigint): PyFloatValue {
  return asFloat(bigToFloat(x));
}

function bigToFloat(x: bigint): number {
  const v = Number(x);
  if (!Number.isFinite(v)) throw new PyOverflowError("int too large to convert to float");
  return v;
}

function bitLength(x: bigint): number {
  return x === 0n ? 0 : x.toString(2).length;
}

/** Python's int / int: the correctly rounded quotient, a float. */
export function trueDiv(a: number | bigint, b: number | bigint): PyFloatValue {
  return asFloat(trueDivNum(a, b));
}

function trueDivNum(a: number | bigint, b: number | bigint): number {
  const ab = typeof a === "bigint" ? a : BigInt(a);
  const bb = typeof b === "bigint" ? b : BigInt(b);
  if (bb === 0n) throw new PyZeroDivisionError("division by zero");
  if (ab === 0n) return (ab < 0n) !== (bb < 0n) ? -0 : 0;
  const neg = (ab < 0n) !== (bb < 0n);
  const n = ab < 0n ? -ab : ab;
  const d = bb < 0n ? -bb : bb;
  const LIMIT = 1n << 53n;
  if (n <= LIMIT && d <= LIMIT) {
    const q = Number(n) / Number(d);
    return neg ? -q : q;
  }
  const e = bitLength(n) - bitLength(d);
  let out: number;
  if (e >= -1021) {
    // The quotient is >= 2^(e-1) >= 2^-1022: normal. Take 55-56 quotient bits plus a sticky bit and let Number()
    // round once to 53, then scale by a power of two (exact while normal).
    const s = 55 - e;
    let q: bigint;
    let rem: bigint;
    if (s >= 0) {
      const num = n << BigInt(s);
      q = num / d;
      rem = num % d;
    } else {
      const den = d << BigInt(-s);
      q = n / den;
      rem = n % den;
    }
    const withSticky = (q << 1n) | (rem === 0n ? 0n : 1n);
    out = scale2(Number(withSticky), -s - 1);
    if (!Number.isFinite(out)) throw new PyOverflowError("integer division result too large for a float");
  } else {
    // Below 2^-1021: the unit in the last place is 2^-1074 (subnormal, or the lowest binade), so count in those
    // units and round half-even by hand; r < 2^53 is exact.
    const num = n << 1075n;
    const q2 = num / d;
    const sticky = num % d !== 0n;
    let r = q2 >> 1n;
    if ((q2 & 1n) === 1n && (sticky || (r & 1n) === 1n)) r += 1n;
    out = Number(r) * Number.MIN_VALUE;
  }
  return neg ? -out : out;
}

function scale2(x: number, k: number): number {
  // x * 2^k without an intermediate overflow or underflow of the power itself.
  while (k > 1000) {
    x *= 2 ** 1000;
    k -= 1000;
  }
  while (k < -1000) {
    x *= 2 ** -1000;
    k += 1000;
  }
  return x * 2 ** k;
}

function asBig(x: number | bigint, what: string): bigint {
  if (typeof x === "bigint") return x;
  if (!Number.isInteger(x)) throw new PyTypeError(`${what}: an int is required`);
  return BigInt(x);
}

type Num = number | bigint | PyFloat;

/** Both operands ints (integral numbers or bigints, not PyFloat)? Then Python's int arithmetic applies. */
function intOperands(a: Num, b: Num): boolean {
  const isI = (x: Num): boolean => typeof x === "bigint" || (typeof x === "number" && Number.isInteger(x));
  return isI(a) && isI(b);
}

/** Python's //. Two ints floor exactly (a bigint in, a bigint out); a PyFloat or a non-integral number on either
 * side makes it float //. */
export function floorDiv(a: bigint, b: bigint | number): bigint;
export function floorDiv(a: number, b: bigint): bigint;
export function floorDiv(a: number | PyFloat, b: number | PyFloat): number | PyFloat;
export function floorDiv(a: Num, b: Num): number | bigint | PyFloat {
  if (intOperands(a, b)) {
    const x = asBig(a as number | bigint, "floorDiv");
    const y = asBig(b as number | bigint, "floorDiv");
    if (y === 0n) throw new PyZeroDivisionError("integer division or modulo by zero");
    const q = bigFloorDiv(x, y);
    return typeof a === "bigint" || typeof b === "bigint" ? q : Number(q);
  }
  const wx = toNumber(b);
  if (wx === 0) throw new PyZeroDivisionError("float floor division by zero");
  return asFloat(floatDivmod(toNumber(a), wx)[0]);
}

/** Python's %: the result takes the divisor's sign. Int and float as for floorDiv. */
export function pyMod(a: bigint, b: bigint | number): bigint;
export function pyMod(a: number, b: bigint): bigint;
export function pyMod(a: number | PyFloat, b: number | PyFloat): number | PyFloat;
export function pyMod(a: Num, b: Num): number | bigint | PyFloat {
  if (intOperands(a, b)) {
    const x = asBig(a as number | bigint, "pyMod");
    const y = asBig(b as number | bigint, "pyMod");
    if (y === 0n) throw new PyZeroDivisionError("integer division or modulo by zero");
    const r = x - bigFloorDiv(x, y) * y;
    return typeof a === "bigint" || typeof b === "bigint" ? r : Number(r);
  }
  const wx = toNumber(b);
  if (wx === 0) throw new PyZeroDivisionError("float modulo");
  return asFloat(floatDivmod(toNumber(a), wx)[1]);
}

function bigFloorDiv(x: bigint, y: bigint): bigint {
  const q = x / y;
  return (x % y !== 0n) && ((x < 0n) !== (y < 0n)) ? q - 1n : q;
}

function floatDivmod(vx: number, wx: number): [number, number] {
  // CPython's _float_div_mod (Objects/floatobject.c); wx is not zero.
  let mod = vx % wx;
  let div = (vx - mod) / wx;
  if (mod !== 0) {
    if ((wx < 0) !== (mod < 0)) {
      mod += wx;
      div -= 1.0;
    }
  } else {
    mod = wx < 0 ? -0 : 0;
  }
  let floordiv: number;
  if (div !== 0) {
    floordiv = Math.floor(div);
    if (div - floordiv > 0.5) floordiv += 1.0;
  } else {
    floordiv = (vx / wx < 0 || Object.is(vx / wx, -0)) ? -0 : 0;
  }
  return [floordiv, mod];
}

/** math.comb(n, k), exact. */
export function comb(n: number | bigint, k: number | bigint): bigint {
  const nb = asBig(n, "comb");
  let kb = asBig(k, "comb");
  if (nb < 0n) throw new PyValueError("n must be a non-negative integer");
  if (kb < 0n) throw new PyValueError("k must be a non-negative integer");
  if (kb > nb) return 0n;
  if (kb > nb - kb) kb = nb - kb;
  let out = 1n;
  for (let i = 1n; i <= kb; i++) out = (out * (nb - kb + i)) / i;
  return out;
}

/** sum(): plain left-to-right addition from int 0, as Python 3.11 adds floats. An int when every item is one,
 * else a float. */
export function pySum(xs: Iterable<number | PyFloat>): PyFloatValue {
  let total = 0;
  let anyFloat = false;
  for (const x of xs) {
    if (x instanceof PyFloat || !Number.isInteger(x)) anyFloat = true;
    total += toNumber(x);
  }
  return anyFloat ? asFloat(total) : total;
}

/** statistics.median. An odd count returns the middle item as it is (an int stays an int); an even count averages
 * the two middle items with a true division, a float. */
export function median(xs: readonly (number | PyFloat)[]): PyFloatValue {
  const data = [...xs].sort((a, b) => toNumber(a) - toNumber(b));
  const n = data.length;
  if (n === 0) throw new StatisticsError("no median for empty data");
  const i = Math.floor(n / 2);
  if (n % 2 === 1) return data[i] ?? NaN;
  return asFloat((toNumber(data[i - 1] ?? NaN) + toNumber(data[i] ?? NaN)) / 2);
}

/** m * 2^e, exactly, for finite x (m a signed integer). */
function dyadic(x: number): [bigint, number] {
  const { neg, digits, scale } = exactBinary(x);
  return [neg ? -digits : digits, scale];
}

function exactBinary(x: number): { neg: boolean; digits: bigint; scale: number } {
  view.setFloat64(0, x);
  const hi = view.getUint32(0);
  const lo = view.getUint32(4);
  const neg = hi >>> 31 === 1;
  const biased = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let exp: number;
  if (biased === 0) exp = -1074;
  else {
    mant |= 1n << 52n;
    exp = biased - 1075;
  }
  return { neg, digits: mant, scale: exp };
}

/** The double nearest m * 2^e (ties to even), for an integer m. Overflow gives ±Infinity. */
function roundDyadic(m: bigint, e: number): number {
  if (m === 0n) return 0;
  if (e >= 0) {
    // Number(bigint) rounds once, correctly; past the range it is Infinity.
    if (e > 2000) return m < 0n ? -Infinity : Infinity;
    return Number(m << BigInt(e));
  }
  try {
    return trueDivNum(m, 1n << BigInt(-e));
  } catch {
    return m < 0n ? -Infinity : Infinity;
  }
}

/** fma(a, b, c): a * b + c rounded once, as a fused multiply-add instruction gives it. */
export function fma(a: number, b: number, c: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) return a * b + c;
  const [ma, ea] = dyadic(a);
  const [mb, eb] = dyadic(b);
  const [mc, ec] = dyadic(c);
  const mp = ma * mb;
  const ep = ea + eb;
  if (mp === 0n) return a * b + c;
  if (mc === 0n) return roundDyadic(mp, ep);
  const e = Math.min(ep, ec);
  const sum = (mp << BigInt(ep - e)) + (mc << BigInt(ec - e));
  if (sum === 0n) return 0;
  return roundDyadic(sum, e);
}

// The platform's C math library, as CPython calls it: pow() for float ** int and log() for inv_cdf. CPython's
// answer is whatever that library returns (macOS's pow is one ulp from correctly rounded in about 1 case in 1,000;
// glibc's differs elsewhere), so the port calls the same library through bun:ffi. Loaded on first use. Where it
// cannot be loaded, pow falls back to the correctly rounded power and log to Math.log; libmSource() says which.
interface Libm {
  pow: (x: number, y: number) => number;
  log: (x: number) => number;
}

let libm: Libm | null | undefined;
let libmPath = "";

function loadLibm(): Libm | null {
  if (libm !== undefined) return libm;
  const candidates =
    process.platform === "darwin" ? ["/usr/lib/libSystem.B.dylib", "libSystem.B.dylib"] : ["libm.so.6", "libm.so"];
  for (const path of candidates) {
    try {
      const h = dlopen(path, {
        pow: { args: [FFIType.f64, FFIType.f64], returns: FFIType.f64 },
        log: { args: [FFIType.f64], returns: FFIType.f64 },
      });
      libm = { pow: h.symbols.pow, log: h.symbols.log };
      libmPath = path;
      return libm;
    } catch {
      // try the next name
    }
  }
  libm = null;
  return null;
}

/** Which pow()/log() the port uses: the library path, or "fallback" (correctly rounded pow, Math.log). */
export function libmSource(): string {
  return loadLibm() === null ? "fallback" : libmPath;
}

function libLog(x: number): number {
  const m = loadLibm();
  return m === null ? Math.log(x) : m.log(x);
}

/** Python's float ** int: CPython's float_pow, which calls the C library's pow(). */
export function pyPow(x: number | PyFloat, n: number): PyFloatValue {
  return asFloat(pyPowNum(toNumber(x), n));
}

function pyPowNum(x: number, n: number): number {
  if (!Number.isInteger(n)) throw new PyTypeError("pyPow: an int exponent is required");
  if (n === 0) return 1;
  if (x === 0 && n < 0) throw new PyZeroDivisionError("0.0 cannot be raised to a negative power");
  const m = loadLibm();
  const out = m === null || !Number.isFinite(x) || x === 0 ? powCorrectlyRounded(x, n) : m.pow(x, n);
  // float_pow: errno ERANGE on overflow is an OverflowError; an underflow is not an error.
  if (!Number.isFinite(out) && Number.isFinite(x)) throw new PyOverflowError("(34, 'Result too large')");
  return out;
}

/** x ** n rounded once, exactly; the fallback where the C library cannot be loaded. */
export function powCorrectlyRounded(x: number, n: number): number {
  if (n === 0) return 1;
  if (!Number.isFinite(x) || x === 0) return x ** n;
  const [m, e] = dyadic(x);
  const k = Math.abs(n);
  const mk = m ** BigInt(k);
  const ek = e * k;
  let out: number;
  if (n > 0) out = roundDyadic(mk, ek);
  else out = ek <= 0 ? trueDivNum(1n << BigInt(-ek), mk) : trueDivNum(1n, mk << BigInt(ek));
  return out;
}

/** Fuse `a * b + c` into one rounding, as clang (-ffp-contract=on) compiles CPython's C on arm64; GCC on x86-64
 * without FMA does not. CPython's NormalDist.inv_cdf therefore differs in the last place between the two. */
const FUSED_DEFAULT = process.arch === "arm64";

/** statistics.NormalDist(mu, sigma).inv_cdf(p): Wichura's AS241, as CPython 3.11's C accelerator
 * (_statistics._normal_dist_inv_cdf) computes it. `fused` follows the platform's CPython build (see above). */
export function normalInvCdf(p: number, mu = 0.0, sigma = 1.0, fused = FUSED_DEFAULT): PyFloatValue {
  return asFloat(invCdf(p, mu, sigma, fused));
}

function invCdf(p: number, mu: number, sigma: number, fused: boolean): number {
  if (p <= 0.0 || p >= 1.0) throw new StatisticsError("p must be in the range 0.0 < p < 1.0");
  if (sigma <= 0.0) throw new StatisticsError("cdf() not defined when sigma at or below zero");
  const f = fused ? fma : (a: number, b: number, c: number): number => a * b + c;
  const poly = (cs: readonly number[], r: number): number => {
    let acc = cs[0] ?? 0;
    for (let i = 1; i < cs.length; i++) acc = f(acc, r, cs[i] ?? 0);
    return acc;
  };
  const q = p - 0.5;
  let num: number;
  let den: number;
  if (Math.abs(q) <= 0.425) {
    const r = f(-q, q, 0.180625);
    num = poly(A_NUM, r) * q;
    den = poly(A_DEN, r);
    const x = num / den;
    return f(x, sigma, mu);
  }
  let r = q <= 0.0 ? p : 1.0 - p;
  r = Math.sqrt(-libLog(r));
  if (r <= 5.0) {
    r = r - 1.6;
    num = poly(B_NUM, r);
    den = poly(B_DEN, r);
  } else {
    r = r - 5.0;
    num = poly(C_NUM, r);
    den = poly(C_DEN, r);
  }
  let x = num / den;
  if (q < 0.0) x = -x;
  return f(x, sigma, mu);
}

// The coefficients, highest power first, as written in CPython's statistics.py / _statisticsmodule.c.
const A_NUM = [
  2.5090809287301226727e+3, 3.3430575583588128105e+4, 6.7265770927008700853e+4, 4.5921953931549871457e+4,
  1.3731693765509461125e+4, 1.9715909503065514427e+3, 1.3314166789178437745e+2, 3.3871328727963666080e+0,
];
const A_DEN = [
  5.2264952788528545610e+3, 2.8729085735721942674e+4, 3.9307895800092710610e+4, 2.1213794301586595867e+4,
  5.3941960214247511077e+3, 6.8718700749205790830e+2, 4.2313330701600911252e+1, 1.0,
];
const B_NUM = [
  7.7454501427834140764e-4, 2.2723844989269184583e-2, 2.4178072517745061177e-1, 1.2704582524523683826e+0,
  3.6478483247632045960e+0, 5.7694972214606914055e+0, 4.6303378461565452959e+0, 1.4234371107496835773e+0,
];
const B_DEN = [
  1.0507500716444168432e-9, 5.4759380849953449460e-4, 1.5198666563616457197e-2, 1.4810397642748007459e-1,
  6.8976733498510000455e-1, 1.6763848301838038494e+0, 2.0531916266377588219e+0, 1.0,
];
const C_NUM = [
  2.0103343992922881327e-7, 2.7115555687434875782e-5, 1.2426609473880784386e-3, 2.6532189526576123093e-2,
  2.9656057182850489123e-1, 1.7848265399172913358e+0, 5.4637849111641143699e+0, 6.6579046435011037772e+0,
];
const C_DEN = [
  2.0442631033899397856e-15, 1.4215117583164458887e-7, 1.8463183175100546818e-5, 7.8686913114561325910e-4,
  1.4875361290850614853e-2, 1.3692988092273580531e-1, 5.9983220655588793769e-1, 1.0,
];

// ---------------------------------------------------------------------------------------------------------------
// decimal.Decimal, for score_cost's price table only: Decimal(text) * 10**scale under the default context
// (28 digits, half even), then "is it integral", then int().

export type DecimalScaled =
  | { kind: "ok"; value: bigint }
  | { kind: "invalid" } // Decimal() raised InvalidOperation
  | { kind: "nan" } // a NaN: Python's `value < 0` raises InvalidOperation (a traceback today)
  | { kind: "negative" } // value < 0, -Infinity included
  | { kind: "fractional" } // scaled != scaled.to_integral_value()
  | { kind: "infinite" } // +Infinity: Python's int() raises OverflowError (a traceback today)
  | { kind: "overflow" }; // the product's exponent passes Emax: decimal.Overflow (a traceback today)

function isAsciiDigits(s: string): boolean {
  if (s === "") return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

const ND = /^\p{Nd}/u;

/** The value of a Unicode decimal digit (category Nd), or undefined. */
export function unicodeDigitValue(ch: string): number | undefined {
  // Nd characters come in runs of ten from a zero (Unicode stability policy), so the value is the distance from
  // the start of the run of consecutive Nd code points, mod 10.
  if (!ND.test(ch)) return undefined;
  if (pyUnassigned(ch.codePointAt(0) ?? 0)) return undefined; // a digit Unicode added after CPython 3.11's 14.0
  let cp = ch.codePointAt(0) ?? 0;
  let count = 0;
  while (cp > 0 && ND.test(String.fromCodePoint(cp - 1))) {
    cp--;
    count++;
  }
  return count % 10;
}

// _decimal's maxcontext, under which Decimal(str) parses exactly (any rounding or clamping is InvalidOperation), and
// the default context's Emin and Etiny, under which `* 10**scale` rounds.
const MAXCTX_EMAX = 999999999999999999n;
const MAXCTX_ETINY = -1999999999999999997n;
const DEFAULT_EMIN = -999999n;
const DEFAULT_ETINY = -1000026n;

/** `Decimal(text) * 10**scale`, checked as score_cost checks a price.
 *
 * Decimal(str) is exact: an exponent outside the maxcontext's range is InvalidOperation (`1e1000000000000000000`,
 * `1e-1999999999999999998`), and the exponent is read as a bigint. The product rounds once under the default
 * context: to 28 digits, or, when subnormal, to Etiny, so `1e-1000033` times 10^6 is 0E-1000026, a price of 0. */
export function decimalScaled(text: string, scale: number): DecimalScaled {
  const isSpace = (ch: string): boolean => ch.length === 1 && pyIsSpaceCode(ch.charCodeAt(0));
  // _decimal's numeric_as_ascii: strip Python whitespace, drop every underscore, map Unicode decimal digits to
  // ASCII; any other non-ASCII character makes the string invalid.
  const cps = Array.from(text);
  let lo = 0;
  let hi = cps.length;
  while (lo < hi && isSpace(cps[lo] ?? "")) lo++;
  while (hi > lo && isSpace(cps[hi - 1] ?? "")) hi--;
  let ascii = "";
  for (const ch of cps.slice(lo, hi)) {
    if (ch === "_") continue;
    if ((ch.codePointAt(0) ?? 0) < 128) {
      ascii += ch;
      continue;
    }
    const d = unicodeDigitValue(ch);
    if (d === undefined) return { kind: "invalid" };
    ascii += String(d);
  }
  // libmpdec's syntax: [sign] (digits [. [digits]] | . digits) [(e|E) [sign] digits], or Inf, Infinity,
  // NaN[digits], sNaN[digits], case-insensitive.
  let i = 0;
  let neg = false;
  if (ascii[0] === "+" || ascii[0] === "-") {
    neg = ascii[0] === "-";
    i = 1;
  }
  const rest = ascii.slice(i).toLowerCase();
  if (rest === "inf" || rest === "infinity") return neg ? { kind: "negative" } : { kind: "infinite" };
  for (const word of ["nan", "snan"]) {
    if (rest.startsWith(word)) {
      const payload = rest.slice(word.length);
      if (payload === "" || isAsciiDigits(payload)) return { kind: "nan" };
    }
  }
  let mantissa = rest;
  let expText = "";
  const eAt = rest.indexOf("e");
  if (eAt >= 0) {
    mantissa = rest.slice(0, eAt);
    expText = rest.slice(eAt + 1);
    const body = expText[0] === "+" || expText[0] === "-" ? expText.slice(1) : expText;
    if (!isAsciiDigits(body)) return { kind: "invalid" };
  }
  const dot = mantissa.indexOf(".");
  const intDigits = dot < 0 ? mantissa : mantissa.slice(0, dot);
  const fracDigits = dot < 0 ? "" : mantissa.slice(dot + 1);
  if (intDigits === "" && fracDigits === "") return { kind: "invalid" };
  if ((intDigits !== "" && !isAsciiDigits(intDigits)) || (fracDigits !== "" && !isAsciiDigits(fracDigits))) {
    return { kind: "invalid" };
  }
  let coeff = BigInt(intDigits + fracDigits);
  let exp = (expText === "" ? 0n : BigInt(expText)) - BigInt(fracDigits.length);
  const ndExact = coeff === 0n ? 1 : coeff.toString().length;
  if (exp < MAXCTX_ETINY || exp + BigInt(ndExact - 1) > MAXCTX_EMAX) return { kind: "invalid" };
  if (neg && coeff !== 0n) return { kind: "negative" };
  if (coeff === 0n) return { kind: "ok", value: 0n };
  exp += BigInt(scale);
  const nd = coeff.toString().length;
  if (exp + BigInt(nd - 1) < DEFAULT_EMIN) {
    if (exp < DEFAULT_ETINY) {
      const drop = DEFAULT_ETINY - exp;
      // Past nd + 1 dropped digits the quotient and the half are both zero: the result is 0.
      coeff = drop > BigInt(nd + 1) ? 0n : divRoundHalfEven(coeff, Number(drop));
    }
    return coeff === 0n ? { kind: "ok", value: 0n } : { kind: "fractional" };
  }
  // The multiplication rounds the coefficient to 28 significant digits, half even.
  if (nd > 28) {
    coeff = divRoundHalfEven(coeff, nd - 28);
    exp += BigInt(nd - 28);
    if (coeff.toString().length > 28) {
      coeff /= 10n;
      exp += 1n;
    }
  }
  if (exp + BigInt(coeff.toString().length - 1) > 999999n) return { kind: "overflow" }; // DefaultContext.Emax
  if (exp >= 0n) return { kind: "ok", value: coeff * pow10(Number(exp)) };
  if (exp < -28n) return { kind: "fractional" }; // at most 28 digits, so not divisible by 10^29
  const div = pow10(Number(-exp));
  if (coeff % div !== 0n) return { kind: "fractional" };
  return { kind: "ok", value: coeff / div };
}

// ---------------------------------------------------------------------------------------------------------------
// CPython 3.11's Unicode tables where ICU's differ, and the str helpers number parsing needs.

// BEGIN GENERATED by gen_pystr_tables.py
// CPython 3.11.11, Unicode 14.0.0. Regenerate; do not edit.
const PY_UNASSIGNED =
  "378-379,380-383,38b,38d,3a2,530,557-558,58b-58c,590,5c8-5cf,5eb-5ee,5f5-5ff,70e,74b-74c,7b2-7bf," +
  "7fb-7fc,82e-82f,83f,85c-85d,85f,86b-86f,88f,892-897,984,98d-98e,991-992,9a9,9b1,9b3-9b5,9ba-9bb," +
  "9c5-9c6,9c9-9ca,9cf-9d6,9d8-9db,9de,9e4-9e5,9ff-a00,a04,a0b-a0e,a11-a12,a29,a31,a34,a37,a3a-a3b,a3d," +
  "a43-a46,a49-a4a,a4e-a50,a52-a58,a5d,a5f-a65,a77-a80,a84,a8e,a92,aa9,ab1,ab4,aba-abb,ac6,aca,ace-acf," +
  "ad1-adf,ae4-ae5,af2-af8,b00,b04,b0d-b0e,b11-b12,b29,b31,b34,b3a-b3b,b45-b46,b49-b4a,b4e-b54,b58-b5b," +
  "b5e,b64-b65,b78-b81,b84,b8b-b8d,b91,b96-b98,b9b,b9d,ba0-ba2,ba5-ba7,bab-bad,bba-bbd,bc3-bc5,bc9," +
  "bce-bcf,bd1-bd6,bd8-be5,bfb-bff,c0d,c11,c29,c3a-c3b,c45,c49,c4e-c54,c57,c5b-c5c,c5e-c5f,c64-c65," +
  "c70-c76,c8d,c91,ca9,cb4,cba-cbb,cc5,cc9,cce-cd4,cd7-cdc,cdf,ce4-ce5,cf0,cf3-cff,d0d,d11,d45,d49," +
  "d50-d53,d64-d65,d80,d84,d97-d99,db2,dbc,dbe-dbf,dc7-dc9,dcb-dce,dd5,dd7,de0-de5,df0-df1,df5-e00," +
  "e3b-e3e,e5c-e80,e83,e85,e8b,ea4,ea6,ebe-ebf,ec5,ec7,ece-ecf,eda-edb,ee0-eff,f48,f6d-f70,f98,fbd,fcd," +
  "fdb-fff,10c6,10c8-10cc,10ce-10cf,1249,124e-124f,1257,1259,125e-125f,1289,128e-128f,12b1,12b6-12b7," +
  "12bf,12c1,12c6-12c7,12d7,1311,1316-1317,135b-135c,137d-137f,139a-139f,13f6-13f7,13fe-13ff,169d-169f," +
  "16f9-16ff,1716-171e,1737-173f,1754-175f,176d,1771,1774-177f,17de-17df,17ea-17ef,17fa-17ff,181a-181f," +
  "1879-187f,18ab-18af,18f6-18ff,191f,192c-192f,193c-193f,1941-1943,196e-196f,1975-197f,19ac-19af," +
  "19ca-19cf,19db-19dd,1a1c-1a1d,1a5f,1a7d-1a7e,1a8a-1a8f,1a9a-1a9f,1aae-1aaf,1acf-1aff,1b4d-1b4f,1b7f," +
  "1bf4-1bfb,1c38-1c3a,1c4a-1c4c,1c89-1c8f,1cbb-1cbc,1cc8-1ccf,1cfb-1cff,1f16-1f17,1f1e-1f1f,1f46-1f47," +
  "1f4e-1f4f,1f58,1f5a,1f5c,1f5e,1f7e-1f7f,1fb5,1fc5,1fd4-1fd5,1fdc,1ff0-1ff1,1ff5,1fff,2065,2072-2073," +
  "208f,209d-209f,20c1-20cf,20f1-20ff,218c-218f,2427-243f,244b-245f,2b74-2b75,2b96,2cf4-2cf8,2d26," +
  "2d28-2d2c,2d2e-2d2f,2d68-2d6e,2d71-2d7e,2d97-2d9f,2da7,2daf,2db7,2dbf,2dc7,2dcf,2dd7,2ddf,2e5e-2e7f," +
  "2e9a,2ef4-2eff,2fd6-2fef,2ffc-2fff,3040,3097-3098,3100-3104,3130,318f,31e4-31ef,321f,a48d-a48f," +
  "a4c7-a4cf,a62c-a63f,a6f8-a6ff,a7cb-a7cf,a7d2,a7d4,a7da-a7f1,a82d-a82f,a83a-a83f,a878-a87f,a8c6-a8cd," +
  "a8da-a8df,a954-a95e,a97d-a97f,a9ce,a9da-a9dd,a9ff,aa37-aa3f,aa4e-aa4f,aa5a-aa5b,aac3-aada,aaf7-ab00," +
  "ab07-ab08,ab0f-ab10,ab17-ab1f,ab27,ab2f,ab6c-ab6f,abee-abef,abfa-abff,d7a4-d7af,d7c7-d7ca,d7fc-d7ff," +
  "fa6e-fa6f,fada-faff,fb07-fb12,fb18-fb1c,fb37,fb3d,fb3f,fb42,fb45,fbc3-fbd2,fd90-fd91,fdc8-fdce," +
  "fdd0-fdef,fe1a-fe1f,fe53,fe67,fe6c-fe6f,fe75,fefd-fefe,ff00,ffbf-ffc1,ffc8-ffc9,ffd0-ffd1,ffd8-ffd9," +
  "ffdd-ffdf,ffe7,ffef-fff8,fffe-ffff,1000c,10027,1003b,1003e,1004e-1004f,1005e-1007f,100fb-100ff," +
  "10103-10106,10134-10136,1018f,1019d-1019f,101a1-101cf,101fe-1027f,1029d-1029f,102d1-102df," +
  "102fc-102ff,10324-1032c,1034b-1034f,1037b-1037f,1039e,103c4-103c7,103d6-103ff,1049e-1049f," +
  "104aa-104af,104d4-104d7,104fc-104ff,10528-1052f,10564-1056e,1057b,1058b,10593,10596,105a2,105b2," +
  "105ba,105bd-105ff,10737-1073f,10756-1075f,10768-1077f,10786,107b1,107bb-107ff,10806-10807,10809," +
  "10836,10839-1083b,1083d-1083e,10856,1089f-108a6,108b0-108df,108f3,108f6-108fa,1091c-1091e," +
  "1093a-1093e,10940-1097f,109b8-109bb,109d0-109d1,10a04,10a07-10a0b,10a14,10a18,10a36-10a37," +
  "10a3b-10a3e,10a49-10a4f,10a59-10a5f,10aa0-10abf,10ae7-10aea,10af7-10aff,10b36-10b38,10b56-10b57," +
  "10b73-10b77,10b92-10b98,10b9d-10ba8,10bb0-10bff,10c49-10c7f,10cb3-10cbf,10cf3-10cf9,10d28-10d2f," +
  "10d3a-10e5f,10e7f,10eaa,10eae-10eaf,10eb2-10eff,10f28-10f2f,10f5a-10f6f,10f8a-10faf,10fcc-10fdf," +
  "10ff7-10fff,1104e-11051,11076-1107e,110c3-110cc,110ce-110cf,110e9-110ef,110fa-110ff,11135," +
  "11148-1114f,11177-1117f,111e0,111f5-111ff,11212,1123f-1127f,11287,11289,1128e,1129e,112aa-112af," +
  "112eb-112ef,112fa-112ff,11304,1130d-1130e,11311-11312,11329,11331,11334,1133a,11345-11346," +
  "11349-1134a,1134e-1134f,11351-11356,11358-1135c,11364-11365,1136d-1136f,11375-113ff,1145c," +
  "11462-1147f,114c8-114cf,114da-1157f,115b6-115b7,115de-115ff,11645-1164f,1165a-1165f,1166d-1167f," +
  "116ba-116bf,116ca-116ff,1171b-1171c,1172c-1172f,11747-117ff,1183c-1189f,118f3-118fe,11907-11908," +
  "1190a-1190b,11914,11917,11936,11939-1193a,11947-1194f,1195a-1199f,119a8-119a9,119d8-119d9," +
  "119e5-119ff,11a48-11a4f,11aa3-11aaf,11af9-11bff,11c09,11c37,11c46-11c4f,11c6d-11c6f,11c90-11c91," +
  "11ca8,11cb7-11cff,11d07,11d0a,11d37-11d39,11d3b,11d3e,11d48-11d4f,11d5a-11d5f,11d66,11d69,11d8f," +
  "11d92,11d99-11d9f,11daa-11edf,11ef9-11faf,11fb1-11fbf,11ff2-11ffe,1239a-123ff,1246f,12475-1247f," +
  "12544-12f8f,12ff3-12fff,1342f,13439-143ff,14647-167ff,16a39-16a3f,16a5f,16a6a-16a6d,16abf," +
  "16aca-16acf,16aee-16aef,16af6-16aff,16b46-16b4f,16b5a,16b62,16b78-16b7c,16b90-16e3f,16e9b-16eff," +
  "16f4b-16f4e,16f88-16f8e,16fa0-16fdf,16fe5-16fef,16ff2-16fff,187f8-187ff,18cd6-18cff,18d09-1afef," +
  "1aff4,1affc,1afff,1b123-1b14f,1b153-1b163,1b168-1b16f,1b2fc-1bbff,1bc6b-1bc6f,1bc7d-1bc7f," +
  "1bc89-1bc8f,1bc9a-1bc9b,1bca4-1ceff,1cf2e-1cf2f,1cf47-1cf4f,1cfc4-1cfff,1d0f6-1d0ff,1d127-1d128," +
  "1d1eb-1d1ff,1d246-1d2df,1d2f4-1d2ff,1d357-1d35f,1d379-1d3ff,1d455,1d49d,1d4a0-1d4a1,1d4a3-1d4a4," +
  "1d4a7-1d4a8,1d4ad,1d4ba,1d4bc,1d4c4,1d506,1d50b-1d50c,1d515,1d51d,1d53a,1d53f,1d545,1d547-1d549," +
  "1d551,1d6a6-1d6a7,1d7cc-1d7cd,1da8c-1da9a,1daa0,1dab0-1deff,1df1f-1dfff,1e007,1e019-1e01a,1e022," +
  "1e025,1e02b-1e0ff,1e12d-1e12f,1e13e-1e13f,1e14a-1e14d,1e150-1e28f,1e2af-1e2bf,1e2fa-1e2fe," +
  "1e300-1e7df,1e7e7,1e7ec,1e7ef,1e7ff,1e8c5-1e8c6,1e8d7-1e8ff,1e94c-1e94f,1e95a-1e95d,1e960-1ec70," +
  "1ecb5-1ed00,1ed3e-1edff,1ee04,1ee20,1ee23,1ee25-1ee26,1ee28,1ee33,1ee38,1ee3a,1ee3c-1ee41," +
  "1ee43-1ee46,1ee48,1ee4a,1ee4c,1ee50,1ee53,1ee55-1ee56,1ee58,1ee5a,1ee5c,1ee5e,1ee60,1ee63," +
  "1ee65-1ee66,1ee6b,1ee73,1ee78,1ee7d,1ee7f,1ee8a,1ee9c-1eea0,1eea4,1eeaa,1eebc-1eeef,1eef2-1efff," +
  "1f02c-1f02f,1f094-1f09f,1f0af-1f0b0,1f0c0,1f0d0,1f0f6-1f0ff,1f1ae-1f1e5,1f203-1f20f,1f23c-1f23f," +
  "1f249-1f24f,1f252-1f25f,1f266-1f2ff,1f6d8-1f6dc,1f6ed-1f6ef,1f6fd-1f6ff,1f774-1f77f,1f7d9-1f7df," +
  "1f7ec-1f7ef,1f7f1-1f7ff,1f80c-1f80f,1f848-1f84f,1f85a-1f85f,1f888-1f88f,1f8ae-1f8af,1f8b2-1f8ff," +
  "1fa54-1fa5f,1fa6e-1fa6f,1fa75-1fa77,1fa7d-1fa7f,1fa87-1fa8f,1faad-1faaf,1fabb-1fabf,1fac6-1facf," +
  "1fada-1fadf,1fae8-1faef,1faf7-1faff,1fb93,1fbcb-1fbef,1fbfa-1ffff,2a6e0-2a6ff,2b739-2b73f," +
  "2b81e-2b81f,2cea2-2ceaf,2ebe1-2f7ff,2fa1e-2ffff,3134b-e0000,e0002-e001f,e0080-e00ff,e01f0-effff," +
  "ffffe-fffff,10fffe-10ffff";
const CASEFOLD =
  "b5:3bc,df:73.73,149:2bc.6e,17f:73,1f0:6a.30c,345:3b9,390:3b9.308.301,3b0:3c5.308.301,3c2:3c3,3d0:3b2," +
  "3d1:3b8,3d5:3c6,3d6:3c0,3f0:3ba,3f1:3c1,3f5:3b5,587:565.582,13a0:13a0,13a1:13a1,13a2:13a2,13a3:13a3," +
  "13a4:13a4,13a5:13a5,13a6:13a6,13a7:13a7,13a8:13a8,13a9:13a9,13aa:13aa,13ab:13ab,13ac:13ac,13ad:13ad," +
  "13ae:13ae,13af:13af,13b0:13b0,13b1:13b1,13b2:13b2,13b3:13b3,13b4:13b4,13b5:13b5,13b6:13b6,13b7:13b7," +
  "13b8:13b8,13b9:13b9,13ba:13ba,13bb:13bb,13bc:13bc,13bd:13bd,13be:13be,13bf:13bf,13c0:13c0,13c1:13c1," +
  "13c2:13c2,13c3:13c3,13c4:13c4,13c5:13c5,13c6:13c6,13c7:13c7,13c8:13c8,13c9:13c9,13ca:13ca,13cb:13cb," +
  "13cc:13cc,13cd:13cd,13ce:13ce,13cf:13cf,13d0:13d0,13d1:13d1,13d2:13d2,13d3:13d3,13d4:13d4,13d5:13d5," +
  "13d6:13d6,13d7:13d7,13d8:13d8,13d9:13d9,13da:13da,13db:13db,13dc:13dc,13dd:13dd,13de:13de,13df:13df," +
  "13e0:13e0,13e1:13e1,13e2:13e2,13e3:13e3,13e4:13e4,13e5:13e5,13e6:13e6,13e7:13e7,13e8:13e8,13e9:13e9," +
  "13ea:13ea,13eb:13eb,13ec:13ec,13ed:13ed,13ee:13ee,13ef:13ef,13f0:13f0,13f1:13f1,13f2:13f2,13f3:13f3," +
  "13f4:13f4,13f5:13f5,13f8:13f0,13f9:13f1,13fa:13f2,13fb:13f3,13fc:13f4,13fd:13f5,1c80:432,1c81:434," +
  "1c82:43e,1c83:441,1c84:442,1c85:442,1c86:44a,1c87:463,1c88:a64b,1e96:68.331,1e97:74.308,1e98:77.30a," +
  "1e99:79.30a,1e9a:61.2be,1e9b:1e61,1e9e:73.73,1f50:3c5.313,1f52:3c5.313.300,1f54:3c5.313.301," +
  "1f56:3c5.313.342,1f80:1f00.3b9,1f81:1f01.3b9,1f82:1f02.3b9,1f83:1f03.3b9,1f84:1f04.3b9,1f85:1f05.3b9," +
  "1f86:1f06.3b9,1f87:1f07.3b9,1f88:1f00.3b9,1f89:1f01.3b9,1f8a:1f02.3b9,1f8b:1f03.3b9,1f8c:1f04.3b9," +
  "1f8d:1f05.3b9,1f8e:1f06.3b9,1f8f:1f07.3b9,1f90:1f20.3b9,1f91:1f21.3b9,1f92:1f22.3b9,1f93:1f23.3b9," +
  "1f94:1f24.3b9,1f95:1f25.3b9,1f96:1f26.3b9,1f97:1f27.3b9,1f98:1f20.3b9,1f99:1f21.3b9,1f9a:1f22.3b9," +
  "1f9b:1f23.3b9,1f9c:1f24.3b9,1f9d:1f25.3b9,1f9e:1f26.3b9,1f9f:1f27.3b9,1fa0:1f60.3b9,1fa1:1f61.3b9," +
  "1fa2:1f62.3b9,1fa3:1f63.3b9,1fa4:1f64.3b9,1fa5:1f65.3b9,1fa6:1f66.3b9,1fa7:1f67.3b9,1fa8:1f60.3b9," +
  "1fa9:1f61.3b9,1faa:1f62.3b9,1fab:1f63.3b9,1fac:1f64.3b9,1fad:1f65.3b9,1fae:1f66.3b9,1faf:1f67.3b9," +
  "1fb2:1f70.3b9,1fb3:3b1.3b9,1fb4:3ac.3b9,1fb6:3b1.342,1fb7:3b1.342.3b9,1fbc:3b1.3b9,1fbe:3b9," +
  "1fc2:1f74.3b9,1fc3:3b7.3b9,1fc4:3ae.3b9,1fc6:3b7.342,1fc7:3b7.342.3b9,1fcc:3b7.3b9,1fd2:3b9.308.300," +
  "1fd3:3b9.308.301,1fd6:3b9.342,1fd7:3b9.308.342,1fe2:3c5.308.300,1fe3:3c5.308.301,1fe4:3c1.313," +
  "1fe6:3c5.342,1fe7:3c5.308.342,1ff2:1f7c.3b9,1ff3:3c9.3b9,1ff4:3ce.3b9,1ff6:3c9.342,1ff7:3c9.342.3b9," +
  "1ffc:3c9.3b9,ab70:13a0,ab71:13a1,ab72:13a2,ab73:13a3,ab74:13a4,ab75:13a5,ab76:13a6,ab77:13a7," +
  "ab78:13a8,ab79:13a9,ab7a:13aa,ab7b:13ab,ab7c:13ac,ab7d:13ad,ab7e:13ae,ab7f:13af,ab80:13b0,ab81:13b1," +
  "ab82:13b2,ab83:13b3,ab84:13b4,ab85:13b5,ab86:13b6,ab87:13b7,ab88:13b8,ab89:13b9,ab8a:13ba,ab8b:13bb," +
  "ab8c:13bc,ab8d:13bd,ab8e:13be,ab8f:13bf,ab90:13c0,ab91:13c1,ab92:13c2,ab93:13c3,ab94:13c4,ab95:13c5," +
  "ab96:13c6,ab97:13c7,ab98:13c8,ab99:13c9,ab9a:13ca,ab9b:13cb,ab9c:13cc,ab9d:13cd,ab9e:13ce,ab9f:13cf," +
  "aba0:13d0,aba1:13d1,aba2:13d2,aba3:13d3,aba4:13d4,aba5:13d5,aba6:13d6,aba7:13d7,aba8:13d8,aba9:13d9," +
  "abaa:13da,abab:13db,abac:13dc,abad:13dd,abae:13de,abaf:13df,abb0:13e0,abb1:13e1,abb2:13e2,abb3:13e3," +
  "abb4:13e4,abb5:13e5,abb6:13e6,abb7:13e7,abb8:13e8,abb9:13e9,abba:13ea,abbb:13eb,abbc:13ec,abbd:13ed," +
  "abbe:13ee,abbf:13ef,fb00:66.66,fb01:66.69,fb02:66.6c,fb03:66.66.69,fb04:66.66.6c,fb05:73.74," +
  "fb06:73.74,fb13:574.576,fb14:574.565,fb15:574.56b,fb16:57e.576,fb17:574.56d";
const DIGITS =
  "b2-b3,b9,1369-1371,19da,2070,2074-2079,2080-2089,2460-2468,2474-247c,2488-2490,24ea,24f5-24fd,24ff," +
  "2776-277e,2780-2788,278a-2792,10a40-10a43,10e60-10e68,11052-1105a,1f100-1f10a";
// END GENERATED

function parseRanges(text: string): Uint32Array {
  const out: number[] = [];
  for (const piece of text.split(",")) {
    const dash = piece.indexOf("-");
    const a = parseInt(dash < 0 ? piece : piece.slice(0, dash), 16);
    const b = dash < 0 ? a : parseInt(piece.slice(dash + 1), 16);
    out.push(a, b);
  }
  return Uint32Array.from(out);
}

function inRanges(table: Uint32Array, cp: number): boolean {
  let lo = 0;
  let hi = table.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const a = table[2 * mid] ?? 0;
    const b = table[2 * mid + 1] ?? 0;
    if (cp < a) hi = mid - 1;
    else if (cp > b) lo = mid + 1;
    else return true;
  }
  return false;
}

const UNASSIGNED = parseRanges(PY_UNASSIGNED);
const DIGIT_RANGES = parseRanges(DIGITS);
const FOLDS = new Map<number, string>();
for (const entry of CASEFOLD.split(",")) {
  const [cp, to] = entry.split(":");
  FOLDS.set(parseInt(cp ?? "0", 16), String.fromCodePoint(...(to ?? "").split(".").map((h) => parseInt(h, 16))));
}

/** CPython 3.11 calls this code point unassigned (category Cn). */
export function pyUnassigned(cp: number): boolean {
  return inRanges(UNASSIGNED, cp);
}

/** str.casefold() of the code point where it differs from str.lower(), per CPython 3.11; else undefined. */
export function pyCasefoldOf(cp: number): string | undefined {
  return FOLDS.get(cp);
}

/** str.isdigit() and not str.isdecimal() (superscripts, circled digits, ...), per CPython 3.11. */
export function isOtherDigit(cp: number): boolean {
  return inRanges(DIGIT_RANGES, cp);
}

/** Py_UNICODE_ISSPACE: str.isspace() of one UTF-16 unit (every Python space is in the BMP). */
export function pyIsSpaceCode(c: number): boolean {
  if (c <= 0x20) return c === 0x20 || (c >= 0x09 && c <= 0x0d) || (c >= 0x1c && c <= 0x1f);
  if (c < 0x85) return false;
  return (
    c === 0x85 || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 ||
    c === 0x202f || c === 0x205f || c === 0x3000
  );
}

const NOT_PRINTABLE = /^[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

/** One code point's str.isprintable(), per CPython 3.11. */
export function pyPrintableCp(ch: string, cp: number): boolean {
  if (cp < 0x7f) return cp >= 0x20;
  if (cp < 0xa1) return false;
  return !NOT_PRINTABLE.test(ch) && !pyUnassigned(cp);
}

function hex(n: number, width: number): string {
  return n.toString(16).padStart(width, "0");
}

/** repr(str): CPython's unicode_repr. */
export function strRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === quote || ch === "\\") out += "\\" + ch;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (cp < 0x20 || cp === 0x7f) out += "\\x" + hex(cp, 2);
    else if (cp < 0x7f) out += ch;
    else if (pyPrintableCp(ch, cp)) out += ch;
    else if (cp <= 0xff) out += "\\x" + hex(cp, 2);
    else if (cp <= 0xffff) out += "\\u" + hex(cp, 4);
    else out += "\\U" + hex(cp, 8);
  }
  return out + quote;
}

// ---------------------------------------------------------------------------------------------------------------
// int(str) and float(str): CPython 3.11's PyLong_FromUnicodeObject and PyFloat_FromString.

/** _PyUnicode_TransformDecimalAndSpaceToASCII: below U+007F a character is kept; a Python space becomes ' ', a
 * decimal digit its ASCII digit; anything else becomes '?' and ends the string. */
function transformDecimalAndSpace(s: string): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 127) out += ch;
    else if (cp <= 0xffff && pyIsSpaceCode(cp)) out += " ";
    else {
      const d = unicodeDigitValue(ch);
      if (d === undefined) return out + "?";
      out += String(d);
    }
  }
  return out;
}

/** Py_ISSPACE: the ASCII whitespace of C's isspace(). */
function asciiSpace(c: string | undefined): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\x0b" || c === "\x0c" || c === "\r";
}

function asciiDigit(c: string | undefined): boolean {
  return c !== undefined && c >= "0" && c <= "9";
}

/** repr() truncated as %.200R truncates it: to 200 code points. */
function repr200(s: string): string {
  return Array.from(strRepr(s)).slice(0, 200).join("");
}

/** int(text) for a str, base 10: number, or bigint past ±(2^53−1). ValueError worded as CPython words it. */
export function pyIntFromStr(text: string): number | bigint {
  const fail = (): PyValueError => new PyValueError(`invalid literal for int() with base 10: ${repr200(text)}`);
  // The C code reads a NUL-terminated buffer: a NUL ends it, and the rest is unconsumed.
  const buf = transformDecimalAndSpace(text);
  const n = buf.length;
  let i = 0;
  while (i < n && asciiSpace(buf[i])) i++;
  let neg = false;
  if (buf[i] === "+") i++;
  else if (buf[i] === "-") {
    neg = true;
    i++;
  }
  if (buf[i] === "_") throw fail();
  let digits = "";
  let prev = "";
  while (i < n && (asciiDigit(buf[i]) || buf[i] === "_")) {
    const c = buf[i] ?? "";
    if (c === "_" && prev === "_") throw fail();
    if (c !== "_") digits += c;
    prev = c;
    i++;
  }
  if (prev === "_" || digits === "") throw fail();
  if (digits.length > 4300) {
    // The digit count is checked before the rest of the string is.
    throw new PyValueError(
      `Exceeds the limit (4300 digits) for integer string conversion: value has ${digits.length} digits; use ` +
        "sys.set_int_max_str_digits() to increase the limit",
    );
  }
  while (i < n && asciiSpace(buf[i])) i++;
  if (i !== n) throw fail();
  const big = BigInt(digits);
  const v = neg ? -big : big;
  return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v;
}

/** The longest prefix _PyOS_ascii_strtod parses: [sign] (inf | infinity | nan | digits [. digits] | . digits)
 * [e [sign] digits]; 0 when none. */
function strtodPrefix(s: string): number {
  let i = 0;
  if (s[i] === "+" || s[i] === "-") i++;
  const rest = s.slice(i).toLowerCase();
  if (rest.startsWith("infinity")) return i + 8;
  if (rest.startsWith("inf") || rest.startsWith("nan")) return i + 3;
  let mant = 0;
  while (asciiDigit(s[i])) {
    i++;
    mant++;
  }
  if (s[i] === ".") {
    let j = i + 1;
    while (asciiDigit(s[j])) {
      j++;
      mant++;
    }
    if (mant === 0) return 0;
    i = j;
  }
  if (mant === 0) return 0;
  if (s[i] === "e" || s[i] === "E") {
    let j = i + 1;
    if (s[j] === "+" || s[j] === "-") j++;
    if (asciiDigit(s[j])) {
      while (asciiDigit(s[j])) j++;
      i = j;
    }
  }
  return i;
}

/** float(text) for a str: a PyFloatValue. ValueError worded as CPython words it. */
export function pyFloatFromStr(text: string): PyFloatValue {
  const fail = (): PyValueError => new PyValueError(`could not convert string to float: ${strRepr(text)}`);
  let buf = transformDecimalAndSpace(text);
  const nul = buf.indexOf("\0");
  // _Py_string_to_number_with_underscores: an underscore only between two digits; a NUL is an error.
  if (buf.slice(0, nul < 0 ? buf.length : nul).includes("_")) {
    if (nul >= 0) throw fail();
    let out = "";
    let prev = "";
    for (const c of buf) {
      if (c === "_") {
        if (!asciiDigit(prev)) throw fail();
      } else {
        out += c;
        if (prev === "_" && !asciiDigit(c)) throw fail();
      }
      prev = c;
    }
    if (prev === "_") throw fail();
    buf = out;
  }
  // float_from_string_inner: strip ASCII spaces (leaving at least one character at the end), then strtod.
  let lo = 0;
  let hi = buf.length;
  while (lo < hi && asciiSpace(buf[lo])) lo++;
  while (lo < hi - 1 && asciiSpace(buf[hi - 1])) hi--;
  const body = buf.slice(lo, hi);
  const cstr = body.indexOf("\0") < 0 ? body : body.slice(0, body.indexOf("\0"));
  const end = strtodPrefix(cstr);
  if (end === 0 || end !== body.length) throw fail();
  const lexeme = cstr.slice(0, end);
  const word = (lexeme[0] === "+" || lexeme[0] === "-" ? lexeme.slice(1) : lexeme).toLowerCase();
  const sign = lexeme.startsWith("-") ? -1 : 1;
  if (word === "inf" || word === "infinity") return sign * Infinity;
  if (word === "nan") return NaN;
  return asFloat(Number(lexeme));
}
