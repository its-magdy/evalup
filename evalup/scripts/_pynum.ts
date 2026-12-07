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
//   // and % on ints             judge_run sim_run run_history score_cost run_cases converse    -> floorDiv, pyMod
//   sum() of floats               many: plain left-to-right addition (3.11; 3.12 compensates)         -> pySum
//   float ** int (p ** i)         score_agreement: JS `**` is used as is; the goldens check it bit for bit.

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

/** Python's float ** int: the correctly rounded power, which is what the C library's pow() returns for these
 * operands (JavaScript's `**` is off by several units in the last place for large exponents). */
export function pyPow(x: number | PyFloat, n: number): PyFloatValue {
  return asFloat(pyPowNum(toNumber(x), n));
}

function pyPowNum(x: number, n: number): number {
  if (!Number.isInteger(n)) throw new PyTypeError("pyPow: an int exponent is required");
  if (n === 0) return 1;
  if (!Number.isFinite(x) || x === 0) {
    if (x === 0 && n < 0) throw new PyZeroDivisionError("0.0 cannot be raised to a negative power");
    return x ** n;
  }
  const [m, e] = dyadic(x);
  const k = Math.abs(n);
  const mk = m ** BigInt(k);
  const ek = e * k;
  let out: number;
  if (n > 0) out = roundDyadic(mk, ek);
  else out = ek <= 0 ? trueDivNum(1n << BigInt(-ek), mk) : trueDivNum(1n, mk << BigInt(ek));
  if (!Number.isFinite(out)) throw new PyOverflowError("(34, 'Result too large')");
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
  r = Math.sqrt(-Math.log(r));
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
  let cp = ch.codePointAt(0) ?? 0;
  let count = 0;
  while (cp > 0 && ND.test(String.fromCodePoint(cp - 1))) {
    cp--;
    count++;
  }
  return count % 10;
}

/** `Decimal(text) * 10**scale`, checked as score_cost checks a price. `isSpace` is _pystr's isSpace (passed in
 * so this module imports nothing). */
export function decimalScaled(text: string, scale: number, isSpace: (ch: string) => boolean): DecimalScaled {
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
  if (neg && coeff !== 0n) return { kind: "negative" };
  if (coeff === 0n) return { kind: "ok", value: 0n };
  let exp = (expText === "" ? 0 : Number(expText)) - fracDigits.length + scale;
  // The multiplication rounds the coefficient to 28 significant digits, half even.
  const nd = coeff.toString().length;
  if (nd > 28) {
    coeff = divRoundHalfEven(coeff, nd - 28);
    exp += nd - 28;
    if (coeff.toString().length > 28) {
      coeff /= 10n;
      exp += 1;
    }
  }
  if (exp + coeff.toString().length - 1 > 999999) return { kind: "overflow" }; // DefaultContext.Emax
  if (exp >= 0) return { kind: "ok", value: coeff * pow10(exp) };
  if (exp < -28) return { kind: "fractional" }; // at most 28 digits, so not divisible by 10^29
  const div = pow10(-exp);
  if (coeff % div !== 0n) return { kind: "fractional" };
  return { kind: "ok", value: coeff / div };
}
