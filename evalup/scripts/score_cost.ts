// Cost and latency for evalup runs, and the paired diff: a 1:1 port of score_cost.py (docs/ts-port-handoff.md,
// stage 2b-B). The Python module's docstring is the documentation (the declared price table, which runs can be
// priced, the holdout seal, the three exact tests and the bootstrap it declines); each function here names its
// Python twin.
//
// Where the port differs in form, not in result:
//   - Every token count, pico-USD figure and integer-millisecond latency is a bigint: Python's ints are unbounded
//     and the docstring's point is that cost is exact integer arithmetic until rendered. A count reaches the output
//     as a number when it fits in 2^53 − 1 (_pyjson's value model).
//   - Decimal(str(raw)) * 10**6 is decimalScaled below, a copy of _pynum.decimalScaled with two fidelity fixes
//     (the exponent's maxcontext bounds, and the subnormal rounding of the product); see its comment.
//   - A Python traceback (a NaN or infinite price, a decimal.Overflow) is an uncaught error here: exit 1 both
//     ways, with Bun's message on stderr instead of the traceback.
import { ArgumentParser } from "./_argparse.ts";
import {
  BadJSON,
  BadRun,
  HARNESS_VERSION,
  QUOTABLE_STATUS,
  RUN_MANIFEST,
  RUN_RESULTS,
  addVersionFlag,
  badRun,
  die,
  loadJson,
  loadText,
  loadsStrict,
  osPath,
  quotableSummary,
  readOptionalRunJson,
  readRunJson,
  requireRange,
  scoringComparison,
  unsafeCaseId,
  writeOutput,
} from "./_common.ts";
import {
  type JsonValue,
  PyDict,
  type PyKey,
  PyRecursionError,
  type PyTuple,
  PyTypeError,
  PyValueError,
  dumps,
  get,
  isDict,
  isFloat,
  isInt,
  items,
  keys,
  pyDict,
  pyEq,
  pyTypeName,
  truthy,
  tuple,
} from "./_pyjson.ts";
import {
  type PyFloat,
  type PyFloatValue,
  PyOverflowError,
  asFloat,
  fmt,
  intStr,
  pyIsSpaceCode,
  pyPow,
  pyRound,
  roundF,
  toNumber,
  trueDiv,
  unicodeDigitValue,
} from "./_pynum.ts";
import { type PyDate, cpArray, dateFromisoformat, isoformat, pyRepr, pyStr, sortedStrs, splitlines, strip } from "./_pystr.ts";
import { binomOneSidedP } from "./stats.ts";

// SS6 `# only when: a trace was collected for this case`. The ONLY cost input.
export const TRAJECTORY = "trajectory.json";

export const PRICE_SCHEMA = "evalup/price-table/1";
// #105: optional per model, both or neither.
export const CACHE_PRICE_FIELDS = ["cache_read_per_mtok", "cache_write_per_mtok"] as const;
// The trajectory's per-call cache keys (normalize_trace.py CACHE_ATTRS), present only when the trace reported them.
export const CACHE_USAGE_KEYS = ["cache_read_input_tokens", "cache_write_input_tokens"] as const;
// What a call with no gen_ai.request.model is reported, and priced, under.
export const ABSENT_MODEL = "<model attribute absent>";
// Prices are per MILLION tokens, so pico-USD per token is p * 1e6.
export const PICO_PER_USD = 10n ** 12n;
export const PICO_PER_TOKEN_SCALE = 6; // 10 ** 6, as a power of ten
// The DP's state cap (score_cost.py says how it was measured).
export const MAX_EXACT_STATES = 1_000_000;
// Journal-style lists are truncated, not summarized away.
export const MAX_REPORTED = 40;
// #141: the fewest sealed cases whose usage cost.holdout_aggregate will total.
export const HOLDOUT_AGGREGATE_FLOOR = 5;
// The runner's per-case record; the only file here that names a sealed id.
export const VERDICTS = "verdicts.jsonl";

// The words this file must never emit, because each of them is a verdict and stats.py owns the only one.
export const FORBIDDEN_VERDICT_WORDS = ["keep", "better", "worse", "improved", "regressed", "budget", "pass_rate"] as const;

type Dict = PyDict<JsonValue>;
/** A Python int as _pyjson's value model holds it. */
type Int = number | bigint;

/** One LLM call: (model, input, output, bad_count, cache_read, cache_write). */
type Call = [model: JsonValue, nIn: bigint, nOut: bigint, bad: boolean, cRead: bigint | null, cWrite: bigint | null];

/** One model's rate: input, output, cache read, cache write (the last two null when undeclared). */
type Rate = [bigint, bigint, bigint | null, bigint | null];

interface Prices {
  table: PyDict<Rate>;
  aliases: Dict;
  as_of: PyDate;
  source: JsonValue;
  age_days: number;
}

/** An int for the output: a number when it fits, as _pyjson reads one. */
function pyInt(x: bigint): Int {
  return x >= -9007199254740991n && x <= 9007199254740991n ? Number(x) : x;
}

/** An int read from JSON (number or bigint), as a bigint. */
function big(x: Int): bigint {
  return typeof x === "bigint" ? x : BigInt(x);
}

/** isinstance(x, int) and not isinstance(x, bool) */
function isPlainInt(x: unknown): x is Int {
  return isInt(x);
}

/** `for x in value` over a parsed JSON value: a list's items, a dict's keys, a str's characters. */
function pyIter(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (isDict(value)) return keys(value as PyDict<unknown, PyKey>);
  if (typeof value === "string") return cpArray(value);
  throw new PyTypeError(`'${pyTypeName(value)}' object is not iterable`);
}

// -- Decimal ---------------------------------------------------------------

export type DecimalScaled =
  | { kind: "ok"; value: bigint }
  | { kind: "invalid" } // Decimal() raised InvalidOperation
  | { kind: "nan" } // a NaN: `value < 0` raises InvalidOperation (a traceback)
  | { kind: "negative" } // value < 0, -Infinity included
  | { kind: "fractional" } // scaled != scaled.to_integral_value()
  | { kind: "infinite" } // +Infinity: int() raises OverflowError (a traceback)
  | { kind: "overflow" }; // the product's exponent passes Emax: decimal.Overflow (a traceback)

const MAXCTX_EMAX = 999999999999999999n;
const MAXCTX_ETINY = -1999999999999999997n;
const DEFAULT_EMIN = -999999n;
const DEFAULT_ETINY = -1000026n;

function isAsciiDigits(s: string): boolean {
  if (s === "") return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

/** floor(digits / 10^drop) rounded half even (drop > 0). */
function divRoundHalfEven(digits: bigint, drop: bigint): bigint {
  const div = 10n ** drop;
  const q = digits / div;
  const r2 = (digits % div) * 2n;
  if (r2 > div || (r2 === div && (q & 1n) === 1n)) return q + 1n;
  return q;
}

/** `Decimal(text) * 10**scale` under the default context, as pico_per_token checks a price.
 *
 * TEMPORARY copy of _pynum.decimalScaled (the coordinator decides whether the shared one takes these fixes) with
 * two differences, each checked against CPython 3.11:
 *   - Decimal(str) is exact: _decimal parses under its maxcontext (Emax 10^18 − 1, Etiny −(2 × 10^18 − 3)) and
 *     turns any rounding or clamping into InvalidOperation, so `1e1000000000000000000` and
 *     `1e-1999999999999999998` are not decimal numbers (the shared one called the first an overflow and the
 *     second fractional, and read an exponent past 2^53 through a rounding Number()).
 *   - The product rounds to the default context's Etiny (−1000026) when it is subnormal: `1e-1000033` times 10^6
 *     is 0E-1000026, a price of 0 (the shared one called it fractional). */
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
  // One rounding under the default context (28 digits, half even, Emax 999999, Emin −999999): to 28 significant
  // digits, or, for a subnormal result (adjusted exponent below Emin), to the exponent Etiny.
  const nd = coeff.toString().length;
  if (exp + BigInt(nd - 1) < DEFAULT_EMIN) {
    if (exp < DEFAULT_ETINY) {
      const drop = DEFAULT_ETINY - exp;
      // Past nd + 1 dropped digits the quotient and the half are both zero: the result is 0.
      coeff = drop > BigInt(nd + 1) ? 0n : divRoundHalfEven(coeff, drop);
    }
    return coeff === 0n ? { kind: "ok", value: 0n } : { kind: "fractional" };
  }
  if (nd > 28) {
    coeff = divRoundHalfEven(coeff, BigInt(nd - 28));
    exp += BigInt(nd - 28);
    if (coeff.toString().length > 28) {
      coeff /= 10n;
      exp += 1n;
    }
  }
  if (exp + BigInt(coeff.toString().length - 1) > 999999n) return { kind: "overflow" }; // DefaultContext.Emax
  if (exp >= 0n) return { kind: "ok", value: coeff * 10n ** exp };
  if (exp < -28n) return { kind: "fractional" }; // at most 28 digits, so not divisible by 10^29
  const div = 10n ** -exp;
  if (coeff % div !== 0n) return { kind: "fractional" };
  return { kind: "ok", value: coeff / div };
}

// -- the price table -------------------------------------------------------

/** pico_per_token(field, model, raw): a decimal price string -> integer pico-USD per token, or die. */
export function picoPerToken(field: string, model: string, raw: unknown): bigint {
  if (typeof raw === "boolean" || !(typeof raw === "string" || isPlainInt(raw))) {
    die(
      `price table: ${model}.${field} must be a decimal STRING (got ` +
        `${pyTypeName(raw)}) -- a float price is not exactly ` +
        "representable and makes two identical runs differ in the last " +
        "bits",
    );
  }
  const r = decimalScaled(typeof raw === "string" ? raw : intStr(raw), PICO_PER_TOKEN_SCALE);
  switch (r.kind) {
    case "invalid":
      return die(`price table: ${model}.${field}: ${pyRepr(raw)} is not a decimal number`);
    case "nan":
      // `value < 0` on a NaN signals InvalidOperation, a traceback in Python.
      throw new Error("decimal.InvalidOperation: [<class 'decimal.InvalidOperation'>]");
    case "negative":
      return die(`price table: ${model}.${field} must be >= 0, got ${pyRepr(raw)}`);
    case "overflow":
      throw new Error("decimal.Overflow: [<class 'decimal.Overflow'>]");
    case "fractional":
      return die(
        `price table: ${model}.${field}: ${pyRepr(raw)} has more than six decimal ` +
          "places, which is finer than this table's exact integer " +
          "resolution (pico-USD per token)",
      );
    case "infinite":
      throw new PyOverflowError("cannot convert Infinity to integer");
    case "ok":
      return r.value;
  }
}

/** days since 0001-01-01 of a proleptic Gregorian date (date.toordinal() − 1). */
function ordinal(y: number, m: number, d: number): number {
  const DAYS_BEFORE_MONTH = [0, 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const yy = y - 1;
  return yy * 365 + Math.floor(yy / 4) - Math.floor(yy / 100) + Math.floor(yy / 400) + (DAYS_BEFORE_MONTH[m] ?? 0) + (m > 2 && leap ? 1 : 0) + d - 1;
}

/** (date.today() - as_of).days: today in local time, as date.today() is. */
function ageDays(asOf: PyDate): number {
  const now = new Date();
  return ordinal(now.getFullYear(), now.getMonth() + 1, now.getDate()) - ordinal(asOf.year, asOf.month, asOf.day);
}

/** load_prices(path): the declared sidecar. Absent is a fact, a malformed one is an error. */
export function loadPrices(path: string): Prices {
  const doc = readRunJson(path, die);
  if (!pyEq(get(doc, "schema"), PRICE_SCHEMA)) {
    die(`price table: expected schema ${pyRepr(PRICE_SCHEMA)}, got ` + `${pyRepr(get(doc, "schema"))}`);
  }
  for (const field of ["as_of", "source"]) {
    const value = get(doc, field);
    if (typeof value !== "string" || !strip(value)) {
      die(
        `price table: ${pyRepr(field)} is required and must be a non-empty ` +
          "string -- a table nobody dates is a table nobody notices " +
          "going stale",
      );
    }
  }
  let asOf: PyDate;
  try {
    asOf = dateFromisoformat(doc.get("as_of") as string);
  } catch (e) {
    if (!(e instanceof PyValueError)) throw e;
    die(`price table: as_of ${pyRepr(doc.get("as_of"))} is not an ISO date ` + "(YYYY-MM-DD)");
  }
  const currency = get(doc, "currency", "USD");
  if (!pyEq(currency, "USD")) {
    die(
      `price table: currency ${pyRepr(currency)} is not supported; this script ` +
        "reports USD and will not convert (a rate is another dated fact " +
        "nobody would maintain here)",
    );
  }
  const models = get(doc, "models");
  if (!isDict(models) || models.size === 0) {
    die("price table: 'models' must be a non-empty object keyed by the " + "gen_ai.request.model string the trace records");
  }
  const table = new PyDict<Rate>();
  for (const [model, entry] of items(models)) {
    if (!isDict(entry)) {
      die(`price table: models.${model} must be an object with ` + "input_per_mtok and output_per_mtok");
    }
    const rate: (bigint | null)[] = ["input_per_mtok", "output_per_mtok"].map((f) => picoPerToken(f, model, get(entry, f)));
    // #105: the two cache tiers are optional, and come as a PAIR (score_cost.py says why one alone is refused).
    const present = CACHE_PRICE_FIELDS.filter((f) => entry.has(f));
    if (present.length === 1) {
      const missing = CACHE_PRICE_FIELDS.find((f) => !present.includes(f)) as string;
      die(
        `price table: models.${model} declares ${present[0] as string} without ` +
          `${missing}; declare both cache tiers or neither (a provider ` +
          "with no cache-write surcharge sets cache_write_per_mtok to " +
          "its input_per_mtok)",
      );
    }
    for (const f of CACHE_PRICE_FIELDS) rate.push(present.length > 0 ? picoPerToken(f, model, entry.get(f)) : null);
    table.set(model, rate as Rate);
  }
  const rawAliases = get(doc, "aliases");
  const aliases = truthy(rawAliases) ? rawAliases : new PyDict<JsonValue>();
  if (!isDict(aliases)) {
    die("price table: 'aliases' must be an object mapping a model string " + "seen in a trace onto one declared in 'models'");
  }
  for (const [seen, declared] of items(aliases)) {
    if (!(table as PyDict<unknown, PyKey>).has(declared as PyKey)) {
      die(`price table: alias ${pyRepr(seen)} points at ${pyRepr(declared)}, which is ` + "not in 'models'");
    }
  }
  return { table, aliases, as_of: asOf, source: doc.get("source") as JsonValue, age_days: ageDays(asOf) };
}

// -- reading one run -------------------------------------------------------

/** visible_cases(run_dir): the run's case rows, from results.json only. */
export function visibleCases(runDir: string): [Dict, Dict, PyDict<Dict>] {
  const results = readRunJson(osPath.join(runDir, RUN_RESULTS));
  const summary = quotableSummary(
    results,
    (status) =>
      `summary.status is ${pyRepr(status)}, not ${pyRepr(QUOTABLE_STATUS)} -- SS9(c) ` +
      "writes 'ok' only after the completeness check passes, and " +
      "run/SKILL.md SS3 calls anything else not quotable",
  );
  const rows = get(results, "cases");
  if (!Array.isArray(rows)) badRun("results.json has no cases list");
  const cases = new PyDict<Dict>();
  for (const row of rows) {
    if (isDict(row) && typeof get(row, "case_id") === "string") cases.set(row.get("case_id") as string, row);
  }
  return [results, summary, cases];
}

/** case_usage(run_dir, case_id, row=None): one case's LLM calls, or null. */
export function caseUsage(runDir: string, caseId: string, row: unknown = null): Call[] | null {
  const r: Dict = isDict(row) ? (row as Dict) : new PyDict<JsonValue>();
  if (truthy(get(r, "multi_turn"))) {
    const sent = get(r, "turns_sent");
    if (!isPlainInt(sent) || sent < 1) return null;
    const calls: Call[] = [];
    for (let turn = 1; turn <= sent; turn++) {
      const usage = trajectoryUsage(osPath.join(runDir, "cases", caseId, "turns", String(turn), TRAJECTORY));
      if (usage === null) return null;
      calls.push(...usage);
    }
    return calls;
  }
  return trajectoryUsage(osPath.join(runDir, "cases", caseId, TRAJECTORY));
}

/** trajectory_usage(path): the LLM calls in one trajectory.json, or null when it is absent or unreadable. */
export function trajectoryUsage(path: string): Call[] | null {
  const doc = readOptionalRunJson(path);
  if (doc === null) return null;
  const trajectory = get(doc, "trajectory");
  if (!isDict(trajectory)) return null;
  const calls: Call[] = [];
  const llmCalls = get(trajectory, "llm_calls");
  for (const call of truthy(llmCalls) ? pyIter(llmCalls) : []) {
    if (!isDict(call)) continue;
    const u = get(call as Dict, "usage");
    const usage: Dict = isDict(u) ? u : new PyDict<JsonValue>();
    const nIn = tokenCount(get(usage, "input_tokens"));
    const nOut = tokenCount(get(usage, "output_tokens"));
    let bad = nIn === null || nOut === null;
    const cache: (bigint | null)[] = [];
    for (const key of CACHE_USAGE_KEYS) {
      if (!usage.has(key)) {
        cache.push(null);
        continue;
      }
      const count = tokenCount(usage.get(key));
      bad = bad || count === null;
      cache.push(count ?? 0n);
    }
    calls.push([get(call as Dict, "model"), nIn ?? 0n, nOut ?? 0n, bad, cache[0] ?? null, cache[1] ?? null]);
  }
  return calls;
}

/** token_count(value): a recorded token count as an int, or null when what was recorded cannot be one. */
export function tokenCount(value: unknown): bigint | null {
  if (value === null) return 0n;
  if (typeof value === "boolean") return null;
  let v: unknown = value;
  if (isFloat(value)) {
    const x = toNumber(value);
    if (Number.isFinite(x) && Number.isInteger(x)) v = BigInt(x);
  }
  if (typeof v === "bigint" && v >= 0n) return v;
  if (isPlainInt(v) && v >= 0) return big(v);
  return null;
}

/** cache_counts_are_parts(manifest): the run's trace source DECLARES its cache counts as parts of input_tokens. */
export function cacheCountsAreParts(manifest: unknown): boolean {
  if (!isDict(manifest)) return false;
  const invocation = get(manifest as Dict, "invocation");
  const traces = get(manifest as Dict, "traces");
  if (!isDict(invocation) || !isDict(traces)) return false;
  const sse = get(invocation, "sse");
  return (
    pyEq(get(traces, "source"), "response") &&
    pyEq(get(invocation, "response_format"), "sse") &&
    isDict(sse) &&
    pyEq(get(sse, "protocol"), "ag-ui")
  );
}

/** The reader price_run uses for one unit: its calls, or null (case_usage's contract). */
type UsageReader<K extends PyKey, V> = (key: K, value: V) => Call[] | null;

/** price_run(run_dir, cases, prices, cache_parts=False, usage=None): per-case pico-USD and the model rollup, or the
 * reason there is none. Returns [per_case_pico, block]; per_case_pico is null whenever the dollars are withheld. */
export function priceRun<K extends PyKey, V>(
  runDir: string | null,
  cases: PyDict<V, K>,
  prices: Prices | null,
  cacheParts = false,
  usage: UsageReader<K, V> | null = null,
): [PyDict<bigint, K> | null, Dict] {
  const byModel = new PyDict<Dict>();
  let perCase = new PyDict<bigint, K>();
  let withTrace = 0;
  const unpriced = new Set<string>();
  let tokensIn = 0n;
  let tokensOut = 0n;
  let unusable = 0;
  const cacheTokens = new Map<string, bigint>(CACHE_USAGE_KEYS.map((k) => [k, 0n]));
  let cacheCalls = 0;
  let cacheOverInput = 0;
  const noCacheTier = new Set<string>();
  // Both prices, per case: the old formula and the split. The run publishes one of them, never a blend.
  const perCaseSplit = new PyDict<bigint, K>();
  for (const caseId of cases.keys()) {
    const calls =
      usage !== null ? usage(caseId, cases.get(caseId) as V) : caseUsage(runDir as string, caseId as string, cases.get(caseId));
    if (calls === null) continue;
    withTrace += 1;
    let pico = 0n;
    let picoSplit = 0n;
    for (const [model, nIn, nOut, badCount, cRead0, cWrite0] of calls) {
      unusable += badCount ? 1 : 0;
      tokensIn += nIn;
      tokensOut += nOut;
      // A model that is not a string is the sentinel; "" stays "".
      const name = typeof model === "string" ? model : ABSENT_MODEL;
      let entry = byModel.get(name);
      if (entry === undefined) {
        entry = pyDict<JsonValue>({ calls: 0, input_tokens: 0, output_tokens: 0, priced: false });
        byModel.set(name, entry);
      }
      entry.set("calls", addInt(entry.get("calls") as Int, 1n));
      entry.set("input_tokens", addInt(entry.get("input_tokens") as Int, nIn));
      entry.set("output_tokens", addInt(entry.get("output_tokens") as Int, nOut));
      const reported = cRead0 !== null || cWrite0 !== null;
      if (reported) {
        cacheCalls += 1;
        for (const [field, count] of [
          [CACHE_USAGE_KEYS[0], cRead0],
          [CACHE_USAGE_KEYS[1], cWrite0],
        ] as const) {
          if (count !== null) {
            cacheTokens.set(field, (cacheTokens.get(field) as bigint) + count);
            entry.set(field, addInt(get(entry, field, 0) as Int, count));
          }
        }
      }
      if (prices === null) continue;
      // Resolved by the name the output reports, so the "<model attribute absent>" that unpriced_models names
      // can be declared like any other.
      const resolved = get(prices.aliases, name, name);
      const rate = (prices.table as PyDict<Rate, PyKey>).get(resolved as PyKey);
      if (rate === undefined) {
        unpriced.add(name);
        continue;
      }
      entry.set("priced", true);
      if (!pyEq(resolved, name)) {
        // #153: the row an alias priced it at, named beside the name seen.
        entry.set("priced_as", resolved);
      }
      const old = nIn * rate[0] + nOut * rate[1];
      pico += old;
      if (!(cacheParts && reported)) {
        picoSplit += old;
        continue;
      }
      if (rate[2] === null) {
        noCacheTier.add(resolved as string);
        continue;
      }
      const cRead = cRead0 ?? 0n;
      const cWrite = cWrite0 ?? 0n;
      const uncached = nIn - cRead - cWrite;
      if (uncached < 0n) {
        // The declared accounting says these are PARTS of input_tokens; a part larger than its whole is withheld.
        cacheOverInput += 1;
        continue;
      }
      picoSplit += uncached * rate[0] + cRead * rate[2] + cWrite * (rate[3] as bigint) + nOut * rate[1];
    }
    perCase.set(caseId, pico);
    perCaseSplit.set(caseId, picoSplit);
  }
  const withoutTrace = cases.size - withTrace;

  const tokens = pyDict<JsonValue>({ input: pyInt(tokensIn), output: pyInt(tokensOut), total: pyInt(tokensIn + tokensOut) });
  if (cacheCalls) {
    // Measured, so reported whatever the source. Not added into total.
    tokens.set("cache_read_input", pyInt(cacheTokens.get(CACHE_USAGE_KEYS[0]) as bigint));
    tokens.set("cache_write_input", pyInt(cacheTokens.get(CACHE_USAGE_KEYS[1]) as bigint));
    tokens.set("calls_reporting_cache", cacheCalls);
  }
  const models = new PyDict<JsonValue>();
  for (const name of sortedStrs(byModel.keys())) {
    const entry = byModel.get(name) as Dict;
    models.set(name, pyDict<JsonValue>(items(entry).filter(([k]) => k !== "priced")));
  }
  const block = pyDict<JsonValue>({
    cases_with_trace: withTrace,
    cases_without_trace: withoutTrace,
    tokens,
    models,
    cache_accounting: "none",
  });
  if (cacheCalls && !cacheParts) {
    block.set(
      "cache_note",
      `${cacheCalls} LLM call(s) reported cache counts, but this run's ` +
        "trace source does not declare whether they are parts of " +
        "input_tokens or additions to it (only an AG-UI stream read with " +
        "traces.source: response does), so input is priced at the input " +
        "rate as recorded and the cache counts are reported, not split " +
        "out.",
    );
  } else if (cacheCalls) {
    // Not split out of any published price. "priced" is set below, and only where the split total is published.
    block.set("cache_accounting", "unpriced");
  }
  if (withTrace === 0) {
    // NOT reported as zero tokens: a run with no trace did not spend nothing, it recorded nothing.
    block.delete("tokens");
    block.delete("models");
    block.set("status", "unpriced");
    block.set(
      "reason",
      "no cases/<id>/trajectory.json in this run: runner-contract.md SS6 " +
        "writes it only when a trace was collected, so a trace-less run " +
        "(adapter traces.source view-only/none, correlation: none, or a " +
        "non-gen_ai convention with no mapping_shim) records no token " +
        "count anywhere. Latency below is unaffected.",
    );
    return [null, block];
  }
  if (prices === null) {
    block.set("status", "unpriced");
    block.set("reason", "no price table declared; pass --prices <file>. " + "Tokens above are measured and stand on their own.");
    return [null, block];
  }
  if (unusable) {
    block.set("status", "unpriced");
    block.set("calls_with_unusable_token_count", unusable);
    block.set(
      "reason",
      `${unusable} LLM call(s) recorded a token count that is not a ` +
        "non-negative whole number (a fractional float, a negative, a " +
        "string), so the dollar total is withheld: pricing those calls at " +
        "zero would read exactly like a cheap run. The token totals above " +
        "EXCLUDE them. Fix the exporter or the traces.mapping_shim.",
    );
    return [null, block];
  }
  // Only when the split is the figure to publish: with a tier missing the run prices as before.
  if (cacheOverInput && noCacheTier.size === 0) {
    block.set("status", "unpriced");
    block.set("calls_with_cache_over_input", cacheOverInput);
    block.set(
      "reason",
      `${cacheOverInput} LLM call(s) reported cache counts larger ` +
        "than their input_tokens. This source's declared accounting makes " +
        "a cache count a PART of input_tokens, so the uncached remainder " +
        "would be negative; the dollar total is withheld rather than " +
        "priced from a count that contradicts its own accounting.",
    );
    return [null, block];
  }
  if (unpriced.size > 0) {
    block.set("status", "unpriced");
    block.set("unpriced_models", sortedStrs(unpriced).slice(0, MAX_REPORTED));
    block.set(
      "reason",
      `the price table names no rate for ${unpriced.size} model(s) ` +
        "this run used, so " +
        "the dollar total is withheld rather than reported over the subset " +
        "that matched -- a partial total is an undercount that reads like " +
        "a cheap run. Model match is EXACT on gen_ai.request.model; add " +
        "the model to 'models', or an 'aliases' entry mapping it onto a " +
        "declared one.",
    );
    return [null, block];
  }

  if (cacheCalls && cacheParts) {
    if (noCacheTier.size > 0) {
      block.set(
        "cache_warning",
        `the price table declares no ${CACHE_PRICE_FIELDS.join(" / ")} for ${sortedStrs(noCacheTier)
          .slice(0, MAX_REPORTED)
          .join(", ")}, so every call is ` +
          "priced as before, cache-read and cache-write tokens at the " +
          "input rate. On a cached agent that figure can be far off -- " +
          "a cache read usually costs a tenth of input, a write more " +
          "than input; add both keys to split them out.",
      );
    } else {
      perCase = perCaseSplit;
      block.set("cache_accounting", "priced");
    }
  }
  let totalPico = 0n;
  for (const v of perCase.values()) totalPico += v;
  block.set("status", "priced");
  block.set("usd", usd(totalPico));
  block.set("usd_per_case_with_trace", withTrace ? usd(totalPico / BigInt(withTrace)) : null);
  block.set(
    "price_table",
    pyDict<JsonValue>({
      as_of: isoformat(prices.as_of),
      age_days: prices.age_days,
      source: prices.source,
      models_declared: prices.table.size,
    }),
  );
  return [perCase, block];
}

/** int + int for a count held as _pyjson holds it. */
function addInt(a: Int, b: bigint): Int {
  return pyInt(big(a) + b);
}

// -- every repeat (#129) ---------------------------------------------------

// The one trace source whose usage a repeat's response.json carries.
export const RESPONSE_TRACE_SOURCE = "response";
// A response's usage keys (_sse's), in the order trajectory_usage returns them.
export const RESPONSE_USAGE_KEYS = ["input_tokens", "output_tokens"] as const;
export const RESPONSE_CACHE_KEYS = ["cached_input_tokens", "cache_write_input_tokens"] as const;

/** response_usage(path): the LLM calls one recorded response.json reports, or null. */
export function responseUsage(path: string): Call[] | null {
  const doc = readOptionalRunJson(path);
  if (doc === null) return null;
  const body = get(doc, "body");
  if (!isDict(body)) return null;
  let entries: JsonValue;
  if (isDict(get(body, "sse")) && Array.isArray(get(body, "run_usage"))) entries = body.get("run_usage") as JsonValue;
  else entries = [get(body, "usage")];
  return usageCalls(entries);
}

/** usage_calls(entries): the LLM calls a list of usage entries reports, or null for none. */
export function usageCalls(entries: unknown): Call[] | null {
  const calls: Call[] = [];
  for (const entry of Array.isArray(entries) ? (entries as JsonValue[]) : []) {
    if (!isDict(entry) || entry.size === 0) continue;
    const nIn = tokenCount(get(entry, "input_tokens"));
    const nOut = tokenCount(get(entry, "output_tokens"));
    let bad = nIn === null || nOut === null;
    const cache: (bigint | null)[] = [];
    for (const key of RESPONSE_CACHE_KEYS) {
      if (get(entry, key) === null) {
        cache.push(null);
        continue;
      }
      const count = tokenCount(entry.get(key));
      bad = bad || count === null;
      cache.push(count ?? 0n);
    }
    calls.push([null, nIn ?? 0n, nOut ?? 0n, bad, cache[0] ?? null, cache[1] ?? null]);
  }
  return calls.length > 0 ? calls : null;
}

/** The unit key (case_id, n) of one repeat. */
type Unit = PyTuple;

/** repeat_units(run_dir, cases, k): {(case_id, n): [response.json path, ...]} for every repeat sent. */
export function repeatUnits(runDir: string, cases: PyDict<Dict>, k: Int): PyDict<string[], Unit> {
  const units = new PyDict<string[], Unit>();
  for (const [caseId, row] of cases) {
    const caseDir = osPath.join(runDir, "cases", caseId);
    let verdict: Dict;
    try {
      verdict = readRunJson(osPath.join(caseDir, "verdict.json"));
    } catch (e) {
      if (!(e instanceof BadRun)) throw e;
      for (let n = 1; n <= k; n++) units.set(tuple(caseId, n), []);
      continue;
    }
    const repeats = get(verdict, "repeats");
    if (!Array.isArray(repeats)) continue;
    for (const entry of repeats) {
      const n = isDict(entry) ? get(entry, "n") : null;
      if (!isPlainInt(n) || n < 1) continue;
      const repeatDir = osPath.join(caseDir, "repeats", intStr(n));
      if (!truthy(get(row, "multi_turn"))) {
        units.set(tuple(caseId, n), [osPath.join(repeatDir, "response.json")]);
        continue;
      }
      const sent = get(entry as Dict, "turns_sent");
      const paths: string[] = [];
      if (isPlainInt(sent) && sent >= 1) {
        for (let t = 1; t <= sent; t++) paths.push(osPath.join(repeatDir, "turns", String(t), "response.json"));
      }
      units.set(tuple(caseId, n), paths);
    }
  }
  return units;
}

/** A run, as load_run builds it, plus what main and attach_sealed add. */
export interface Run {
  dir: string;
  manifest: Dict;
  results: Dict;
  summary: Dict;
  cases: PyDict<Dict>;
  meta: Dict;
  all_repeats?: Dict | null;
  all_sealed?: boolean;
}

/** price_all_repeats(run, prices, cache_parts): `cost.all_repeats` (#129), every repeat priced, or null at k = 1. */
export function priceAllRepeats(run: Run, prices: Prices | null, cacheParts: boolean): Dict | null {
  const k = get(run.meta, "k");
  if (!isPlainInt(k) || k < 2) return null;
  const traces = get(run.manifest, "traces");
  const source = isDict(traces) ? get(traces, "source") : null;
  if (!pyEq(source, RESPONSE_TRACE_SOURCE)) {
    return pyDict<JsonValue>({
      k,
      status: "unpriced",
      reason:
        `traces.source is ${pyRepr(source)}: only a \`traces.source: response\` ` +
        "run records each repeat's usage (in cases/<id>/repeats/<n>/" +
        "response.json); every other source's spans for the non-" +
        "representative repeats were in a scratch directory deleted " +
        "at the end of the case. See declared_limits.repeats.",
    });
  }
  const units = repeatUnits(run.dir, run.cases, k);
  const priced = new PyDict<true, Unit>();

  const usage = (unit: Unit, paths: string[]): Call[] | null => {
    const calls: Call[] = [];
    for (const path of paths) {
      const got = responseUsage(path);
      if (got === null) return null;
      calls.push(...got);
    }
    if (paths.length === 0) return null;
    priced.set(unit, true);
    return calls;
  };

  const [perUnit, inner] = priceRun(run.dir, units, prices, cacheParts, usage);
  let messages = 0;
  for (const u of priced.keys()) messages += (units.get(u) as string[]).length;
  const block = pyDict<JsonValue>({
    k,
    repeats_sent: units.size,
    repeats_with_usage: pop(inner, "cases_with_trace"),
    repeats_without_usage: pop(inner, "cases_without_trace"),
    messages_with_usage: messages,
  });
  inner.delete("usd_per_case_with_trace");
  inner.delete("price_table");
  if (priced.size === 0) {
    inner.set(
      "reason",
      "no repeat's response.json reports usage, so there is nothing to " +
        "price across the repeats; cost.usd above is unaffected.",
    );
  }
  for (const [key, value] of inner) block.set(key, value);
  if (perUnit !== null && messages) {
    let total = 0n;
    for (const v of perUnit.values()) total += v;
    block.set("usd_per_message", usd(total / BigInt(messages)));
  }
  block.set(
    "note",
    "every repeat of every visible case, priced from its own recorded " +
      "response usage by the same table and rules as cost.usd. A repeat " +
      "with no usage is counted in repeats_without_usage and left out of " +
      "usd, never priced at zero. The paired block still compares the " +
      "representative repeats.",
  );
  return block;
}

/** dict.pop(key): the value, removed (a KeyError when absent, which no caller reaches). */
function pop(d: Dict, key: string): JsonValue {
  if (!d.has(key)) throw new Error(`KeyError: ${pyRepr(key)}`);
  const v = d.get(key) as JsonValue;
  d.delete(key);
  return v;
}

/** usd(pico): pico-USD -> a float with six decimal places, for rendering only. */
export function usd(pico: bigint): PyFloatValue {
  return roundF(trueDiv(pico, PICO_PER_USD), 6);
}

// -- latency ---------------------------------------------------------------

/** latency_ms(row): results.json's latency_s -> integer milliseconds, or null. */
export function latencyMs(row: Dict): bigint | null {
  const value = get(row, "latency_s");
  if (typeof value === "boolean" || !(isInt(value) || isFloat(value))) return null;
  // NaN/Infinity parse as floats; a latency that is not a finite non-negative number was not measured.
  const x = toNumber(value); // math.isfinite: an int past the float range raises OverflowError
  if (!Number.isFinite(x) || x < 0) return null;
  if (isInt(value)) return big(value) * 1000n;
  return big(pyRound(x * 1000));
}

/** order_statistics(values): nearest-rank percentiles over the observed sample, or null. */
export function orderStatistics(values: readonly bigint[]): Dict | null {
  const ordered = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = ordered.length;
  if (!n) return null;
  let total = 0n;
  for (const v of ordered) total += v;
  const out = pyDict<JsonValue>({
    n,
    min: pyInt(ordered[0] as bigint),
    max: pyInt(ordered[n - 1] as bigint),
    total: pyInt(total),
  });
  for (const [label, q] of [
    ["p50", 50],
    ["p90", 90],
    ["p95", 95],
    ["p99", 99],
  ] as const) {
    // Nearest-rank: ceil(q/100 * n), 1-indexed.
    const rank = -Math.floor((-q * n) / 100);
    out.set(label, pyInt(ordered[Math.max(rank, 1) - 1] as bigint));
  }
  out.set(
    "saturated",
    ["p50", "p90", "p95", "p99"].filter((label) => pyEq(out.get(label), out.get("max"))),
  );
  out.set(
    "method",
    "nearest-rank order statistics on the observed sample; " +
      "no interpolation, so every value named is one a case " +
      "actually took",
  );
  return out;
}

/** seconds(block, keys): an integer-millisecond block in seconds, for output only. */
export function seconds(block: Dict, keyList: readonly string[]): Dict {
  const out = new PyDict<JsonValue>();
  for (const [k, v] of block) out.set(k, keyList.includes(k) ? roundF(trueDiv(v as Int, 1000), 3) : v);
  return out;
}

// -- the three exact tests -------------------------------------------------

/** sign_test_two_sided(diffs): exact two-sided sign test on the paired differences. */
export function signTestTwoSided(diffs: readonly bigint[]): Dict {
  const up = diffs.filter((d) => d > 0n).length;
  const down = diffs.filter((d) => d < 0n).length;
  const m = up + down;
  const lo = Math.min(up, down);
  const p = m ? Math.min(1.0, 2 * binomOneSidedP(m - lo, m)) : 1.0;
  return pyDict<JsonValue>({
    n_nonzero: m,
    n_zero: diffs.length - m,
    candidate_higher: up,
    candidate_lower: down,
    p_two_sided: asFloat(p),
    exact: true,
    tests: "direction only -- whether the candidate is higher on " + "more cases than chance. Not magnitude.",
  });
}

/** median_diff_ci(diffs, alpha): exact distribution-free CI for the MEDIAN paired difference. */
export function medianDiffCi(diffs: readonly bigint[], alpha: number | PyFloat): Dict {
  const a = toNumber(alpha);
  const ordered = [...diffs].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  const m = ordered.length;
  if (m === 0) return pyDict<JsonValue>({ point: null, interval: null, reason: "no paired cases" });
  const half = Math.floor(m / 2);
  const mid: JsonValue =
    m % 2 ? pyInt(ordered[half] as bigint) : trueDiv((ordered[half - 1] as bigint) + (ordered[half] as bigint), 2);
  let best: number | null = null;
  for (let k = half; k > 0; k--) {
    // P(X <= k-1) = P(X >= m-k+1) by symmetry, via the imported exact tail.
    if (2 * binomOneSidedP(m - k + 1, m) <= a) {
      best = k;
      break;
    }
  }
  if (best === null) {
    const widest = m ? 1 - toNumber(pyPow(2.0, 1 - m)) : 0.0;
    return pyDict<JsonValue>({
      point: mid,
      interval: null,
      coverage_unattainable: true,
      reason:
        `no interval attains ${fmt(1 - a, ".0%")} coverage at m=${m}` +
        " -- the widest possible one (the full range) covers " +
        `with probability ${fmt(widest, ".4f")}. This is a statement ` +
        "about n, not about the data.",
    });
  }
  return pyDict<JsonValue>({
    point: mid,
    interval: [pyInt(ordered[best] as bigint), pyInt(ordered[m - best - 1] as bigint)],
    coverage: asFloat(1 - 2 * binomOneSidedP(m - best + 1, m)),
    method:
      "exact distribution-free: the sign test inverted over " +
      "the order statistics. No resampling, no normal " +
      "approximation, no assumption about the shape of the " +
      "difference distribution.",
  });
}

/** One step of the subset-sum DP: every sum s, and s + a, with counts added. */
function dpStep<T extends number | bigint>(dp: Map<T, bigint>, a: T): Map<T, bigint> {
  const nxt = new Map(dp);
  for (const [s, count] of dp) {
    const t = ((s as number) + (a as number)) as T; // number + number or bigint + bigint, never mixed
    nxt.set(t, (nxt.get(t) ?? 0n) + count);
  }
  return nxt;
}

/** permutation_test_exact(diffs, max_states=MAX_EXACT_STATES): exact paired permutation test on the SUM. */
export function permutationTestExact(diffs: readonly bigint[], maxStates: Int = MAX_EXACT_STATES): Dict {
  const values = diffs.filter((d) => d !== 0n).map((d) => (d < 0n ? -d : d));
  const m = values.length;
  if (m === 0) return pyDict<JsonValue>({ tested: false, reason: "every paired difference is exactly zero" });
  let total = 0n;
  for (const v of values) total += v;
  let observed = 0n;
  for (const d of diffs) observed += d;
  const declined = (): Dict =>
    pyDict<JsonValue>({
      tested: false,
      m,
      reason:
        `the exact null needs more than ${intStr(maxStates)} distinct ` +
        `subset sums at m=${m}; this script declines the ` +
        "test rather than substituting a normal " +
        "approximation or a bootstrap for it (see " +
        "run_history.py's --max-exact-runs). Raise " +
        "--max-exact-states to spend the memory, or " +
        "read the sign test and median interval above, " +
        "which are exact at every n.",
    });
  // The sums are numbers while they are exact (every subset sum is at most the total), bigints past that.
  const absObserved = observed < 0n ? -observed : observed;
  let tail = 0n;
  let states: number;
  if (total <= 9007199254740991n) {
    let dp = new Map<number, bigint>([[0, 1n]]);
    for (const a of values) {
      dp = dpStep(dp, Number(a));
      if (dp.size > maxStates) return declined();
    }
    const t = Number(total);
    const o = Number(absObserved);
    for (const [subset, count] of dp) if (Math.abs(t - 2 * subset) >= o) tail += count;
    states = dp.size;
  } else {
    let dp = new Map<bigint, bigint>([[0n, 1n]]);
    for (const a of values) {
      dp = dpStep(dp, a);
      if (dp.size > maxStates) return declined();
    }
    for (const [subset, count] of dp) {
      const s = total - 2n * subset;
      if ((s < 0n ? -s : s) >= absObserved) tail += count;
    }
    states = dp.size;
  }
  const space = 2n ** BigInt(m);
  const p = toNumber(trueDiv(tail, space));
  return pyDict<JsonValue>({
    tested: true,
    m,
    statistic_sum: pyInt(observed),
    p_two_sided: asFloat(p < 1.0 ? p : 1.0),
    null_states: states,
    exact: true,
    method:
      "exact enumeration of all 2^m sign flips, as an integer " +
      "subset-sum DP over the null distribution. This is the " +
      "only one of the three tests that weights MAGNITUDE.",
  });
}

/** paired_block(diffs, alpha, max_states, scale=1, unit=None): the three exact tests over one metric. */
export function pairedBlock(
  diffs: readonly bigint[],
  alpha: number | PyFloat,
  maxStates: Int,
  scale: bigint = 1n,
  unit: string | null = null,
): Dict {
  let sum = 0n;
  for (const d of diffs) sum += d;
  const out = pyDict<JsonValue>({
    n_paired: diffs.length,
    total_delta: trueDiv(sum, scale),
    mean_delta: diffs.length ? asFloat(toNumber(trueDiv(sum, diffs.length)) / toNumber(intToFloatExact(scale))) : null,
    median_delta_ci: scaledCi(medianDiffCi(diffs, alpha), scale),
    sign_test: signTestTwoSided(diffs),
    permutation_test: scaledPermutation(permutationTestExact(diffs, maxStates), scale),
  });
  if (unit) out.set("unit", unit);
  return out;
}

/** float(int) of a scale (10^3 or 10^12, both exact). */
function intToFloatExact(x: bigint): number {
  return Number(x);
}

/** `x / scale` for x an int or a float, as Python divides. */
function divScale(x: JsonValue, scale: bigint): number {
  if (isInt(x)) return toNumber(trueDiv(x, scale));
  return toNumber(x as number | PyFloat) / Number(scale);
}

/** scaled_ci(block, scale) */
export function scaledCi(block: Dict, scale: bigint): Dict {
  if (scale === 1n) return block;
  const out = new PyDict<JsonValue>(block);
  if (get(out, "point") !== null) out.set("point", roundF(divScale(out.get("point") as JsonValue, scale), 9));
  if (truthy(get(out, "interval"))) {
    out.set(
      "interval",
      (out.get("interval") as JsonValue[]).map((v) => roundF(divScale(v, scale), 9)),
    );
  }
  return out;
}

/** scaled_permutation(block, scale) */
export function scaledPermutation(block: Dict, scale: bigint): Dict {
  if (scale === 1n || get(block, "statistic_sum") === null) return block;
  const out = new PyDict<JsonValue>(block);
  out.set("statistic_sum", roundF(divScale(out.get("statistic_sum") as JsonValue, scale), 9));
  return out;
}

// -- assembly --------------------------------------------------------------

/** load_run(run_dir) */
export function loadRun(runDir: string): Run {
  if (!osPath.isdir(runDir)) {
    die(`${runDir} is not a directory (expected a run directory, one ` + `containing ${RUN_MANIFEST})`);
  }
  if (!osPath.isfile(osPath.join(runDir, RUN_MANIFEST))) {
    die(`${runDir} holds no ${RUN_MANIFEST} -- a run directory is one ` + "containing it.");
  }
  const manifest = readRunJson(osPath.join(runDir, RUN_MANIFEST), die);
  let results: Dict;
  let summary: Dict;
  let cases: PyDict<Dict>;
  try {
    [results, summary, cases] = visibleCases(runDir);
  } catch (exc) {
    if (!(exc instanceof BadRun)) throw exc;
    die(`${osPath.basename(runDir)}: ${exc.message}`);
  }
  const holdout = get(summary, "holdout");
  const app = get(manifest, "app");
  return {
    dir: runDir,
    manifest,
    results,
    summary,
    cases,
    meta: pyDict<JsonValue>({
      run_id: or(get(results, "run_id"), get(manifest, "run_id")),
      mode: or(get(results, "mode"), get(manifest, "mode")),
      k: get(manifest, "k"),
      dataset_version: get(results, "dataset_version"),
      harness_version: get(results, "harness_version"),
      scoring_version: get(results, "scoring_version") !== null ? get(results, "scoring_version") : get(manifest, "scoring_version"),
      selecting_split: get(manifest, "selecting_split"),
      app_git_sha: isDict(app) ? get(truthy(app) ? app : new PyDict<JsonValue>(), "git_sha") : null,
      visible_cases: cases.size,
      holdout_excluded: isDict(holdout) ? get(truthy(holdout) ? holdout : new PyDict<JsonValue>(), "n") : 0,
    }),
  };
}

/** Python's `a or b`. */
function or(a: JsonValue, b: JsonValue): JsonValue {
  return truthy(a) ? a : b;
}

/** sealed_rows(run): {sealed id: its verdicts.jsonl row}, or a reason with no id in it. */
export function sealedRows(run: Run): [PyDict<Dict> | null, string | null] {
  const n = get(run.meta, "holdout_excluded");
  let text: string;
  try {
    text = loadText(osPath.join(run.dir, VERDICTS), badRun) as string;
  } catch (e) {
    if (!(e instanceof BadRun)) throw e;
    return [null, `${VERDICTS} is unreadable`];
  }
  const rows = new PyDict<Dict>();
  for (const line of splitlines(text)) {
    if (!strip(line)) continue;
    let row: JsonValue;
    try {
      row = loadsStrict(line);
    } catch (e) {
      if (e instanceof BadJSON || e instanceof PyValueError || e instanceof PyRecursionError) {
        return [null, `${VERDICTS} holds a line that is not JSON`];
      }
      throw e;
    }
    const caseId = isDict(row) ? get(row, "case_id") : null;
    if (typeof caseId !== "string" || unsafeCaseId(caseId)) return [null, `${VERDICTS} holds a row with no usable case_id`];
    if (!run.cases.has(caseId)) rows.set(caseId, row as Dict);
  }
  for (const caseId of rows.keys()) {
    let verdict: Dict;
    try {
      verdict = readRunJson(osPath.join(run.dir, "cases", caseId, "verdict.json"));
    } catch (e) {
      if (!(e instanceof BadRun)) throw e;
      verdict = new PyDict<JsonValue>();
    }
    if (get(verdict, "holdout") !== true) {
      return [
        null,
        `${VERDICTS} names a case results.json does not carry and ` + "whose verdict.json does not say holdout: true",
      ];
    }
  }
  if (!pyEq(rows.size, n)) {
    return [null, `${VERDICTS} has ${rows.size} sealed row(s) and summary.holdout.n ` + `says ${pyStr(n)}`];
  }
  return [rows, null];
}

/** clean_usage(calls): a unit's calls are all usable counts and spent something. */
export function cleanUsage(calls: Call[] | null): boolean {
  if (calls === null || calls.length === 0) return false;
  let spent = 0n;
  for (const [, nIn, nOut, bad, cRead, cWrite] of calls) {
    if (bad) return false;
    spent += nIn + nOut + (cRead ?? 0n) + (cWrite ?? 0n);
  }
  return spent > 0n;
}

// The keys of a price_run block that are totals or counts over every unit.
export const SEALED_KEYS = [
  "status",
  "reason",
  "tokens",
  "cache_accounting",
  "calls_with_unusable_token_count",
  "calls_with_cache_over_input",
  "usd",
  "price_table",
] as const;
export const SEALED_REPEAT_KEYS = [
  "k",
  "status",
  "reason",
  "repeats_sent",
  "repeats_with_usage",
  "repeats_without_usage",
  "messages_with_usage",
  "tokens",
  "cache_accounting",
  "calls_with_unusable_token_count",
  "calls_with_cache_over_input",
  "usd",
  "usd_per_message",
] as const;

/** sealed_totals(raw, keys, cases_with_usage): one price_run-shaped block cut to totals, or withheld whole. */
export function sealedTotals(raw: Dict, keyList: readonly string[], casesWithUsage: number): Dict {
  if (casesWithUsage < HOLDOUT_AGGREGATE_FLOOR) {
    return pyDict<JsonValue>({
      status: "withheld",
      cases_with_usage: casesWithUsage,
      reason:
        `${casesWithUsage} sealed case(s) recorded usable, ` +
        `non-zero usage, fewer than ${HOLDOUT_AGGREGATE_FLOOR}: ` +
        "a total over so few is close to one sealed case's own " +
        "usage, so its dollars and tokens are not reported.",
    });
  }
  const out = new PyDict<JsonValue>();
  for (const key of keyList) if (raw.has(key)) out.set(key, raw.get(key) as JsonValue);
  out.set("cases_with_usage", casesWithUsage);
  if (truthy(get(raw, "unpriced_models"))) out.set("unpriced_model_count", (raw.get("unpriced_models") as JsonValue[]).length);
  if (truthy(get(raw, "cache_warning"))) {
    out.set(
      "cache_warning",
      "the price table lacks a cache tier for a model these calls " +
        "used, so cached tokens are priced at the input rate (the " +
        "model is not named here: see the visible cost block or the " +
        "table).",
    );
  }
  if (truthy(get(raw, "cache_note"))) out.set("cache_note", raw.get("cache_note") as JsonValue);
  return out;
}

/** sealed_cost(run, prices): cost.holdout_aggregate (#141), the sealed cases' spend, totals only. */
export function sealedCost(run: Run, prices: Prices | null): Dict | null {
  const n = get(run.meta, "holdout_excluded");
  if (!isPlainInt(n) || n < 1) return null;
  const block = pyDict<JsonValue>({ n, floor: HOLDOUT_AGGREGATE_FLOOR });
  const [rows, why] = sealedRows(run);
  if (rows === null) {
    block.set("status", "withheld");
    block.set("reason", "the sealed cases could not be reconciled: " + (why as string) + ". Nothing about them is priced.");
    return block;
  }
  const cacheParts = cacheCountsAreParts(run.manifest);
  const [, rep] = priceRun(run.dir, rows, prices, cacheParts);
  let used = 0;
  for (const [caseId, row] of rows) if (cleanUsage(caseUsage(run.dir, caseId, row))) used += 1;
  for (const [k, v] of sealedTotals(rep, SEALED_KEYS, used)) block.set(k, v);
  const every = priceAllRepeats({ ...run, cases: rows }, prices, cacheParts);
  if (every !== null && !every.has("repeats_sent")) {
    // Another trace source: nothing per repeat is on disk.
    block.set("all_repeats", pyDict<JsonValue>(["k", "status", "reason"].map((key) => [key, pyIndex(every, key)] as const)));
  } else if (every !== null) {
    const units = repeatUnits(run.dir, rows, every.get("k") as Int);
    const spent = new Set<string>();
    for (const [unit, paths] of units) {
      if (paths.length > 0 && paths.every((path) => cleanUsage(responseUsage(path)))) spent.add(unit.items[0] as string);
    }
    block.set("all_repeats", sealedTotals(every, SEALED_REPEAT_KEYS, spent.size));
  }
  block.set(
    "note",
    "the sealed cases' spend in this run, as totals: no per-case row, " +
      "id, model name or answer. usd is one representative repeat per " +
      "case; at k > 1 the run's spend on them is all_repeats.usd, which " +
      "leaves out a repeat that recorded no usage (repeats_without_usage), " +
      "never pricing it at zero. Each figure is withheld below the floor.",
  );
  return block;
}

/** d[key], a KeyError when absent (no caller reaches one). */
function pyIndex(d: Dict, key: string): JsonValue {
  if (!d.has(key)) throw new Error(`KeyError: ${pyRepr(key)}`);
  return d.get(key) as JsonValue;
}

/** latency_block(cases) */
export function latencyBlock(cases: PyDict<Dict>): Dict {
  const vals = [...cases.values()].map((row) => latencyMs(row));
  const present = vals.filter((v): v is bigint => v !== null);
  const statsBlock = orderStatistics(present);
  const block = pyDict<JsonValue>({
    unit: "seconds",
    missing: vals.length - present.length,
    missing_note:
      "a case with no latency_s was skipped by a " +
      "safety gate or never got a response; it is " +
      "absent from the order statistics, never " +
      "imputed",
  });
  if (statsBlock === null) {
    block.set("n", 0);
    return block;
  }
  for (const [k, v] of seconds(statsBlock, ["min", "max", "total", "p50", "p90", "p95", "p99"])) block.set(k, v);
  return block;
}

/** turns_sent(row): how many turns a results.json row sent. */
export function turnsSent(row: Dict): JsonValue {
  return truthy(get(row, "multi_turn")) ? get(row, "turns_sent") : 1;
}

/** comparability(base, cand): SS5.6's pair rule, restated, as warnings. */
export function comparability(base: Run, cand: Run): string[] {
  const notes: string[] = [];
  // #38: the scoring version is the key; the plugin version is not.
  const [, mismatch, warning] = scoringComparison(base.meta, cand.meta);
  if (mismatch) {
    // Worded by the field that actually differed.
    const why = mismatch.startsWith("harness_version")
      ? "a different harness version, on a run that predates " + "scoring_version, may score verdicts differently"
      : "a different scoring version changes what a verdict means";
    notes.push(`${mismatch} -- ${why}`);
  }
  if (warning) notes.push(warning);
  for (const [key, why] of [
    ["dataset_version", "a different suite is a different " + "denominator"],
    ["k", "a different k prices a different number of " + "repeats per case"],
    ["selecting_split", "a different split selects a " + "different case set"],
    ["mode", "a different mode selects a different case set"],
  ] as const) {
    if (!pyEq(get(base.meta, key), get(cand.meta, key))) {
      notes.push(`${key}: ${pyRepr(get(base.meta, key))} vs ${pyRepr(get(cand.meta, key))} -- ${why}`);
    }
  }
  return notes;
}

/** by_verdict_change(base, cand, shared, lat, cost_pico): what the extra spend bought, partitioned. */
export function byVerdictChange(
  base: Run,
  cand: Run,
  shared: readonly string[],
  lat: PyDict<bigint>,
  costPico: PyDict<bigint> | null,
): Dict {
  const groups = new Map<string, string[]>([
    ["unchanged", []],
    ["changed", []],
  ]);
  for (const caseId of shared) {
    const b = get(base.cases.get(caseId) as Dict, "verdict");
    const c = get(cand.cases.get(caseId) as Dict, "verdict");
    (groups.get(pyEq(b, c) ? "unchanged" : "changed") as string[]).push(caseId);
  }
  const out = new PyDict<JsonValue>();
  for (const [name, ids] of groups) {
    const entry = pyDict<JsonValue>({ n: ids.length });
    const deltas = ids.filter((i) => lat.has(i)).map((i) => lat.get(i) as bigint);
    if (deltas.length > 0) entry.set("latency_total_delta_s", roundF(trueDiv(sumBig(deltas), 1000), 3));
    if (costPico !== null) {
      const spend = ids.filter((i) => costPico.has(i)).map((i) => costPico.get(i) as bigint);
      if (spend.length > 0) entry.set("cost_usd_delta", usd(sumBig(spend)));
    }
    out.set(name, entry);
  }
  out.set(
    "note",
    "a verdict that did not change is the case where extra " +
      "spend bought nothing measurable. This is a partition, not " +
      "a rate: stats.py owns the pairing that would turn it into " +
      "one.",
  );
  return out;
}

function sumBig(xs: readonly bigint[]): bigint {
  let s = 0n;
  for (const x of xs) s += x;
  return s;
}

interface CompareArgs {
  alpha: number | PyFloat;
  max_exact_states: Int;
}

/** compare(base, cand, base_cost, cand_cost, a) */
export function compare(
  base: Run,
  cand: Run,
  baseCost: PyDict<bigint> | null,
  candCost: PyDict<bigint> | null,
  a: CompareArgs,
): Dict {
  const shared = sortedStrs([...base.cases.keys()].filter((c) => cand.cases.has(c)));
  const onlyBase = sortedStrs([...base.cases.keys()].filter((c) => !cand.cases.has(c)));
  const onlyCand = sortedStrs([...cand.cases.keys()].filter((c) => !base.cases.has(c)));
  const out = pyDict<JsonValue>({
    baseline_run_id: get(base.meta, "run_id"),
    candidate_run_id: get(cand.meta, "run_id"),
    n_paired: shared.length,
    only_in_baseline: onlyBase.slice(0, MAX_REPORTED),
    only_in_candidate: onlyCand.slice(0, MAX_REPORTED),
    comparability_warnings: comparability(base, cand),
    attrition_note:
      "case ids come from results.json.cases, which " +
      "carries no holdout row, so an id sealed in either " +
      "run is unpaired here by construction and is not " +
      "listed above.",
  });
  if (shared.length === 0) {
    out.set(
      "note",
      "the two runs share no visible case id, so there is " + "nothing to pair. That is a fact about the pair, not " + "an error.",
    );
    return out;
  }

  // docs/multi-turn.md SS4: a pair whose turns_sent differ is refused, and named.
  const mismatched = shared.filter(
    (i) => !pyEq(turnsSent(base.cases.get(i) as Dict), turnsSent(cand.cases.get(i) as Dict)),
  );
  if (mismatched.length > 0) {
    out.set(
      "turns_sent_mismatch",
      pyDict<JsonValue>({
        n: mismatched.length,
        case_ids: mismatched.slice(0, MAX_REPORTED),
        note:
          "excluded from the paired latency and cost tests: these " +
          "conversations sent a different number of turns in the " +
          "two runs, so their sums measure how far each got, not " +
          "how fast or costly the app was",
      }),
    );
  }
  const mismatchedSet = new Set(mismatched);
  const comparable = shared.filter((i) => !mismatchedSet.has(i));
  const lat = new PyDict<bigint>();
  for (const caseId of comparable) {
    const b = latencyMs(base.cases.get(caseId) as Dict);
    const c = latencyMs(cand.cases.get(caseId) as Dict);
    if (b !== null && c !== null) lat.set(caseId, c - b);
  }
  const latency = pairedBlock(
    sortedStrs(lat.keys()).map((i) => lat.get(i) as bigint),
    a.alpha,
    a.max_exact_states,
    1000n,
    "seconds",
  );
  out.set("latency", latency);
  latency.set("cases_dropped_for_missing_latency", comparable.length - lat.size);

  let costPico: PyDict<bigint> | null = null;
  if (baseCost === null || candCost === null) {
    out.set(
      "cost",
      pyDict<JsonValue>({
        status: "unpriced",
        reason: "a paired dollar figure needs both runs " + "priced; see each run's cost block for the " + "side that is not.",
      }),
    );
  } else {
    costPico = new PyDict<bigint>();
    for (const i of comparable) {
      if (baseCost.has(i) && candCost.has(i)) costPico.set(i, (candCost.get(i) as bigint) - (baseCost.get(i) as bigint));
    }
    const cp = costPico;
    const block = pairedBlock(
      sortedStrs(cp.keys()).map((i) => cp.get(i) as bigint),
      a.alpha,
      a.max_exact_states,
      PICO_PER_USD,
      "USD",
    );
    block.set("status", "priced");
    block.set("cases_dropped_for_missing_trace", comparable.length - cp.size);
    const baseTotal = sumBig([...cp.keys()].map((i) => baseCost.get(i) as bigint));
    const candTotal = sumBig([...cp.keys()].map((i) => candCost.get(i) as bigint));
    block.set("baseline_total_usd", usd(baseTotal));
    block.set("candidate_total_usd", usd(candTotal));
    block.set("ratio", baseTotal ? roundF(trueDiv(candTotal, baseTotal), 4) : null);
    block.set(
      "ratio_note",
      "observed on the paired cases, DESCRIPTIVE " +
        "only. No interval: inverting a test for a " +
        "ratio needs a different pivot, and this file " +
        "will not imply an interval it did not " +
        "compute.",
    );
    out.set("cost", block);
  }

  out.set("by_verdict_change", byVerdictChange(base, cand, shared, lat, costPico));
  return out;
}

/** repeats_limit(runs): declared_limits.repeats (#129). */
export function repeatsLimit(runs: readonly Run[]): string {
  const parts: string[] = [];
  for (const run of runs) {
    const k = get(run.meta, "k");
    const block = run.all_repeats ?? null;
    const label = runs.length > 1 ? `${pyStr(get(run.meta, "run_id"))}: ` : "";
    if (run.all_sealed) {
      parts.push(
        `${label}k = ${pyStr(k)}. Every case is sealed, so cost and ` +
          "cost.all_repeats price nothing; the run's spend is " +
          "cost.holdout_aggregate, whose all_repeats block is every " +
          "repeat when k > 1.",
      );
      continue;
    }
    if (block === null) {
      parts.push(
        `${label}k = ${pyStr(k)}. Each case was sent once, so the ` +
          "REPRESENTATIVE repeat is the only one and cost.usd covers " +
          "every message sent.",
      );
      continue;
    }
    const head =
      `${label}k = ${pyStr(k)}. cost.usd is the REPRESENTATIVE repeat's ` +
      "per case (the case-level trajectory.json), not the run's " +
      "spend. ";
    const cached =
      "Nor is k x cost.usd the spend: on a cached app the " +
      "repeats after the first read the cache it wrote, so k " +
      "times one repeat overstates it (an upper bound when the " +
      "representative is the first repeat).";
    const withUsage = get(block, "repeats_with_usage");
    if (truthy(withUsage) && !truthy(get(block, "repeats_without_usage"))) {
      parts.push(
        head +
          "cost.all_repeats reads every repeat from cases/<id>/" +
          `repeats/<n>/response.json, so its tokens${
            pyEq(get(block, "status"), "priced") ? " and usd" : " (its usd is withheld: see its reason)"
          } are what the run ` +
          `spent over all ${pyStr(get(block, "repeats_sent"))} repeats.`,
      );
    } else if (truthy(withUsage)) {
      parts.push(
        head +
          `cost.all_repeats priced ${pyStr(withUsage)} of ${pyStr(get(block, "repeats_sent"))} repeats from their ` +
          `response.json; the other ${pyStr(get(block, "repeats_without_usage"))} recorded no usage, so its ` +
          `figures cover those ${pyStr(withUsage)} only. ` +
          cached,
      );
    } else {
      parts.push(head + "Its spend over all k repeats is not priced here " + "(cost.all_repeats.reason says why). " + cached);
    }
  }
  return parts.join(" ");
}

/** declared_limits(runs) */
export function declaredLimits(runs: readonly Run[]): Dict {
  return pyDict<JsonValue>({
    cache_accounting:
      "cost.cache_accounting says which applies. 'priced': the trace " +
      "source declares cache counts as parts of input_tokens (an " +
      "AG-UI stream read with traces.source: response) and the price " +
      "table has cache_read_per_mtok and cache_write_per_mtok for the " +
      "model, so uncached input, cache reads, cache writes and output " +
      "are priced separately. 'unpriced': the same source reported " +
      "cache counts, but a model lacks those keys (or no table was " +
      "given, or the dollars were withheld for the reason stated), so no " +
      "published figure splits them out; with cache_warning, the " +
      "figure prices cached tokens at the full input rate -- on a " +
      "cached agent a large error, in either direction. 'none': " +
      "no cache count was reported, or the source does not declare " +
      "whether they sit inside input_tokens or beside it, so they are " +
      "reported as tokens and not split out of the price.",
    ttft:
      "NOT MEASURED. latency_s is whole-request wall clock; spans carry " +
      "duration_ms and no first-token timestamp. Step 10 removed the " +
      "adapter's inert streaming: declaration; the METRIC is reserved " +
      "here for the same reason -- it needs a first-token event this " +
      "harness does not collect.",
    retries:
      "NOT PRICED AS SUCH. cases/<id>/response.json is the LAST " +
      "attempt's record (its attempts and retry_count say how many " +
      "there were); the attempts before it leave no body, latency or " +
      "trace id there. Their tokens are outside cost when the trace " +
      "is the last response's (traces.source: response) or a trace id " +
      "per request, and inside it, unmarked, when the app gives every " +
      "attempt one trace id. A retried case's latency_s is the last " +
      "attempt's, excluding the earlier attempts and the backoff " +
      "between them.",
    repeats: repeatsLimit(runs),
    holdout:
      "cost and paired are over VISIBLE cases only: results.json.cases " +
      "carries no holdout row. holdout_excluded is the count of cases " +
      "the gap is, and cost.holdout_aggregate (when the run sealed any) " +
      "is their spend as totals, with no per-case row, id or model " +
      `name, withheld below ${HOLDOUT_AGGREGATE_FLOOR} sealed cases ` +
      "with usable, non-zero usage.",
    list_price:
      "a dollar figure here is the DECLARED table's list price over the " +
      "tokens the trace reported. It is not an invoice: negotiated " +
      "rates, provider discounts, batch tiers and any cache count left " +
      "unsplit (cache_accounting other than 'priced') " +
      "are all outside it.",
  });
}

/** attach_sealed(run, block, prices): cost.holdout_aggregate on a run's cost block. */
export function attachSealed(run: Run, block: Dict, prices: Prices | null): void {
  const sealed = sealedCost(run, prices);
  if (sealed === null) return;
  block.set("holdout_aggregate", sealed);
  if (run.cases.size === 0) {
    run.all_sealed = true;
    const why =
      "every case in this run is sealed, and results.json carries " +
      "no row for a sealed case, so there is no visible case to " +
      "price here. The sealed cases' spend is holdout_aggregate " +
      "(its all_repeats.usd at k > 1).";
    block.set("reason", why);
    const allRepeats = get(block, "all_repeats");
    if (isDict(allRepeats)) allRepeats.set("reason", why);
  }
}

/** price_probe(path, prices): #167's `--probe`, the usage a `run-cases --probe` report recorded, priced. */
export function priceProbe(path: string, prices: Prices): Dict {
  const doc = loadJson(path);
  const usage = isDict(doc) ? get(doc, "usage") : null;
  if (!isDict(doc) || get(doc, "probe") !== true || !isDict(usage) || !Array.isArray(get(usage, "requests"))) {
    die(
      `--probe ${path}: not a run-cases --probe report with a ` +
        "`usage` block (a probe whose app reported no usage has none)",
    );
  }
  const units = new PyDict<JsonValue>();
  (get(usage, "requests") as JsonValue[]).forEach((entries, i) => units.set(`request-${i + 1}`, entries));
  const priced = new Set<string>();

  const reader = (unit: string, entries: JsonValue): Call[] | null => {
    const calls = usageCalls(entries);
    if (calls !== null) priced.add(unit);
    return calls;
  };

  const [, block] = priceRun(null, units, prices, get(usage, "cache_counts_are_parts") === true, reader);
  block.set("probe", pyDict<JsonValue>({ requests: units.size, messages_with_usage: priced.size }));
  block.set(
    "note",
    "priced from the probe's own requests: a cold cache and one or two " +
      "messages, so for a cached app an upper bound on a run's rate. A " +
      "priced run's cost file replaces it.",
  );
  return pyDict<JsonValue>({
    harness_version: HARNESS_VERSION,
    run: pyDict<JsonValue>({ run_id: null, k: 1, source: "probe", probe_file: path }),
    cost: block,
  });
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description: "Cost and latency for one evalup run, or a paired " + "diff of two. Reports; decides nothing.",
  });
  addVersionFlag(ap);
  ap.addArgument("run", { nargs: "?", help: "the run directory to report on" });
  ap.addArgument("--probe", {
    metavar: "PROBE_JSON",
    help:
      "instead of a run: price the usage a `run-cases " +
      "--probe` report recorded, for `run-cases --dry-run " +
      "--cost-from` before any run is priced (#167). " +
      "Needs --prices",
  });
  ap.addArgument("--baseline", { help: "a second run directory; adds the paired block" });
  ap.addArgument("--prices", {
    help:
      "the declared price-table sidecar (see the module " +
      "docstring). Without it, tokens are reported and " +
      "dollars are not.",
  });
  ap.addArgument("--alpha", {
    type: "float",
    default: 0.05,
    help:
      "two-sided level for the sign test and the coverage " +
      "of the median interval; it gates no decision " +
      "(default: 0.05)",
  });
  ap.addArgument("--max-exact-states", {
    type: "int",
    default: MAX_EXACT_STATES,
    help:
      "decline the exact permutation test above this many " +
      "distinct subset sums rather than approximate it " +
      `(default: ${MAX_EXACT_STATES})`,
  });
  ap.addArgument(["-o", "--out"], { help: "write JSON here instead of stdout" });
  const a = ap.parseArgs(argv);
  const alpha = a["alpha"] as number | PyFloat;
  const maxExactStates = a["max_exact_states"] as Int;
  const out_ = (a["out"] as string | null) ?? null;
  // After parse_args, not an argparse `type=`: argparse writes usage text to STDERR with no JSON payload.
  requireRange("--alpha", alpha, { lo: 0, hi: 1, exclusive: true });
  requireRange("--max-exact-states", maxExactStates, { lo: 1 });

  const pricesArg = a["prices"] as string | null;
  const prices = pricesArg ? loadPrices(pricesArg) : null;
  const probe = a["probe"] as string | null;
  const runArg = a["run"] as string | null;
  const baselineArg = a["baseline"] as string | null;
  if (probe !== null) {
    if (runArg !== null || baselineArg) {
      die("--probe prices a probe report instead of a run: give no " + "run directory and no --baseline");
    }
    if (prices === null) die("--probe needs --prices: a probe's estimate is its dollars");
    writeOutput(out_, dumps(priceProbe(probe, prices), { indent: 2 }) + "\n");
    return 0;
  }
  if (runArg === null) die("give a run directory (or --probe PROBE_JSON)");
  const cand = loadRun(runArg);
  const [candCost, candBlock] = priceRun(cand.dir, cand.cases, prices, cacheCountsAreParts(cand.manifest));
  cand.all_repeats = priceAllRepeats(cand, prices, cacheCountsAreParts(cand.manifest));
  if (cand.all_repeats !== null) candBlock.set("all_repeats", cand.all_repeats);
  attachSealed(cand, candBlock, prices);

  const out = pyDict<JsonValue>({
    harness_version: HARNESS_VERSION,
    run: cand.meta,
    latency: latencyBlock(cand.cases),
    cost: candBlock,
  });
  const runs: Run[] = [cand];
  if (baselineArg) {
    const base = loadRun(baselineArg);
    runs.push(base);
    const [baseCost, baseBlock] = priceRun(base.dir, base.cases, prices, cacheCountsAreParts(base.manifest));
    base.all_repeats = priceAllRepeats(base, prices, cacheCountsAreParts(base.manifest));
    if (base.all_repeats !== null) baseBlock.set("all_repeats", base.all_repeats);
    attachSealed(base, baseBlock, prices);
    out.set("baseline", pyDict<JsonValue>({ run: base.meta, cost: baseBlock, latency: latencyBlock(base.cases) }));
    out.set("paired", compare(base, cand, baseCost, candCost, { alpha, max_exact_states: maxExactStates }));
  }
  out.set("alpha", alpha);
  out.set("declared_limits", declaredLimits(runs));
  out.set(
    "not_a_decision",
    "stats.py owns the one definition of `better` in this package and " +
      "cost is not in it. Nothing here is a gate, a threshold or a budget; " +
      "read these numbers beside stats.py's verdict and make the trade " +
      "yourself.",
  );
  out.set(
    "declined",
    "The 2026-08 review SS4.3 recommends a bootstrap. A bootstrap is a " +
      "Monte Carlo approximation whose answer moves with B and the seed, " +
      "and stats.py's standing rule is that no approximation appears in a " +
      "decision or a reported test. The exact sign test, the exact " +
      "distribution-free median interval and the exact paired permutation " +
      "test above replace it, and the interval it was wanted for exists in " +
      "closed form.",
  );
  writeOutput(out_, dumps(out, { indent: 2 }) + "\n");
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
