// OTel trace -> evalup trajectory normalizer: a 1:1 port of normalize_trace.py (docs/ts-port-handoff.md, stage 2b).
// The Python module's docstring is the documentation (and its --help text); each function here names its Python
// twin.
//
// Where the port differs in form, not in result:
//   - The input is any JSON an exporter or a converter emitted, and the Python probes it with `in`, `.get`, iteration and `int()`
//     the way Python defines them on every type: `"x" in v` is a key test on a dict, an element test on a list and a
//     substring test on a str; iterating a dict gives its keys and a str its characters; `int()` truncates a float.
//     The local helpers below (pyIn, pyGet, pyIter, pyIndex, pyInt) do the same, and raise where Python raises, so a
//     shape the Python crashes on (exit 1, a traceback) crashes here too (exit 1, Bun's uncaught-error report). The
//     traceback text is not reproduced. A span's attributes are the exception: one that cannot be read is named in
//     the script's own error, exit 2 (BadAttribute).
//   - A timestamp or token count past 2^53 is a bigint (OTLP's int64 nanoseconds are), compared and subtracted
//     exactly, as Python's int is.
//   - A set of span ids is a PyDict used as a set: 1, 1.0 and True are one key, and a list id raises Python's
//     "unhashable type" TypeError.
import { createHash } from "node:crypto";

import { ArgumentParser } from "./_argparse.ts";
import { isMain, BadJSON, addVersionFlag, loadText, loadsStrict, printStdout } from "./_common.ts";
import {
  JSONDecodeError,
  type JsonValue,
  PyDict,
  type PyKey,
  PyRecursionError,
  PyTypeError,
  PyValueError,
  dumps,
  isDict,
  isInt,
  isStr,
  loads,
  pyDict,
  pyEq,
  pySorted,
  pyTypeName,
  truthy,
} from "./_pyjson.ts";
import { type PyFloatValue, PyOverflowError, isFloat, pyIntFromStr, roundF, toNumber } from "./_pynum.ts";
import { cpArray, isDigit, pyRepr, splitlines, strip } from "./_pystr.ts";

type Dict = PyDict<JsonValue, PyKey>;
type Int = number | bigint;

// ---------------------------------------------------------------------------------------------------------------
// Python's operators on a value of any JSON type (see the header).

/** `key in v`. */
function pyIn(key: string, v: unknown): boolean {
  if (isDict(v)) return (v as Dict).has(key);
  if (Array.isArray(v)) return v.some((x) => pyEq(x, key));
  if (typeof v === "string") return v.includes(key);
  throw new PyTypeError(`argument of type '${pyTypeName(v)}' is not iterable`);
}

/** `v.get(key, dflt)`: an AttributeError on anything but a dict. */
function pyGet(v: unknown, key: PyKey, dflt: JsonValue = null): JsonValue {
  if (isDict(v)) {
    const d = v as Dict;
    return d.has(key) ? (d.get(key) as JsonValue) : dflt;
  }
  throw new PyTypeError(`'${pyTypeName(v)}' object has no attribute 'get'`);
}

/** `v[key]` with a str key. */
function pyIndex(v: unknown, key: string): JsonValue {
  if (isDict(v)) {
    const d = v as Dict;
    if (!d.has(key)) throw new Error(`KeyError: ${pyRepr(key)}`);
    return d.get(key) as JsonValue;
  }
  if (Array.isArray(v)) throw new PyTypeError("list indices must be integers or slices, not str");
  if (typeof v === "string") throw new PyTypeError("string indices must be integers");
  throw new PyTypeError(`'${pyTypeName(v)}' object is not subscriptable`);
}

/** `for x in v`. */
function pyIter(v: unknown): JsonValue[] {
  if (Array.isArray(v)) return v as JsonValue[];
  if (isDict(v)) return [...(v as Dict).keys()] as JsonValue[];
  if (typeof v === "string") return cpArray(v);
  throw new PyTypeError(`'${pyTypeName(v)}' object is not iterable`);
}

/** An int in the value model: a number when it fits in 2^53, else a bigint. */
function intOf(x: bigint): Int {
  return x >= -9007199254740991n && x <= 9007199254740991n ? Number(x) : x;
}

/** `int(v)`. */
function pyInt(v: unknown): Int {
  if (typeof v === "string") return pyIntFromStr(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  if (isInt(v)) return v;
  if (isFloat(v)) {
    const x = toNumber(v);
    if (Number.isNaN(x)) throw new PyValueError("cannot convert float NaN to integer");
    if (!Number.isFinite(x)) throw new PyOverflowError("cannot convert float infinity to integer");
    return intOf(BigInt(Math.trunc(x)));
  }
  throw new PyTypeError(
    `int() argument must be a string, a bytes-like object or a real number, not '${pyTypeName(v)}'`,
  );
}

/** Python's int + int. */
function intAdd(a: Int, b: Int): Int {
  return intOf(BigInt(a) + BigInt(b));
}

// ---------------------------------------------------------------------------------------------------------------

/** An attribute of a shape this script cannot read. The message names the span and the attribute, never its value: a
 * map in it is the app's data down to its keys, so an entry there is named by its index. */
class BadAttribute extends Error {}

/** Where a value sits, for BadAttribute's message: built only when there is one to report. */
type Where = () => string;

function badAttribute(where: Where, got: unknown, expected: string): never {
  throw new BadAttribute(`${where()} is ${got === null ? "null" : pyTypeName(got)}, expected ${expected}`);
}

const SCALAR_VALUES: readonly string[] = ["stringValue", "intValue", "doubleValue", "boolValue", "bytesValue"];
const VALUE_KINDS: readonly string[] = [...SCALAR_VALUES, "arrayValue", "kvlistValue"];

/** any_value: OTLP AnyValue -> native value. 0 and false are real values; an unrecognized or empty AnyValue ->
 * None. */
function anyValue(v: unknown, where: Where): JsonValue {
  if (!isDict(v)) {
    // Text or a list that names no kind of value reads as unrecognized, as it always has.
    if ((isStr(v) || Array.isArray(v)) && !VALUE_KINDS.some((t) => pyIn(t, v))) return null;
    return badAttribute(where, v, "an object");
  }
  for (const t of SCALAR_VALUES) {
    if (pyIn(t, v)) return pyIndex(v, t);
  }
  if (pyIn("arrayValue", v)) {
    const at: Where = () => `${where()}.arrayValue`;
    return listedValues(pyIndex(v, "arrayValue"), at).map((x, i) => anyValue(x, () => `${at()}.values[${i}]`));
  }
  if (pyIn("kvlistValue", v)) {
    const at: Where = () => `${where()}.kvlistValue`;
    return keyValues(listedValues(pyIndex(v, "kvlistValue"), at), () => `${at()}.values`, false) as unknown as JsonValue;
  }
  return null;
}

/** The `values` of an arrayValue or a kvlistValue; none when it leaves them out. */
function listedValues(v: JsonValue, where: Where): JsonValue[] {
  if (!isDict(v)) return badAttribute(where, v, "an object");
  return listOf(pyGet(v, "values", []), () => `${where()}.values`);
}

/** pyIter, naming a value that cannot be iterated. */
function listOf(v: JsonValue, where: Where): JsonValue[] {
  return isDict(v) || isStr(v) || Array.isArray(v) ? pyIter(v) : badAttribute(where, v, "a list");
}

/** OTLP KeyValues -> a dict. `nameKeys`: a message may quote their keys. */
function keyValues(kvs: readonly JsonValue[], where: Where, nameKeys: boolean): Dict {
  const out: Dict = new PyDict<JsonValue, PyKey>();
  kvs.forEach((kv, i) => {
    if (!isDict(kv)) badAttribute(() => `${where()}[${i}]`, kv, "an object");
    const key = pyGet(kv, "key");
    if (isDict(key) || Array.isArray(key)) badAttribute(() => `${where()}[${i}].key`, key, "text");
    out.set(key, anyValue(pyGet(kv, "value", new PyDict()), () =>
      `${where()}[${i}]${nameKeys ? ` (key ${dumps(key)}): ` : "."}value`));
  });
  return out;
}

/** attr_dict */
function attrDict(span: Dict): Dict {
  const where: Where = () => `span ${dumps(pyGet(span, "spanId"))}: attributes`;
  return keyValues(listOf(pyGet(span, "attributes", []), where), where, true);
}

/** nano: OTLP encodes int64 timestamps as JSON strings. Anything unparseable is None. */
function nano(value: JsonValue): Int | null {
  if (value === null) return null;
  try {
    return pyInt(value);
  } catch (e) {
    if (e instanceof PyTypeError || e instanceof PyValueError) return null;
    throw e;
  }
}

/** start_key: spans with an unusable start time sort first. */
function startKey(span: Dict): Int {
  const value = nano(pyGet(span, "startTimeUnixNano"));
  return value !== null ? value : 0;
}

/** duration_ms: None when either timestamp is missing, unparseable, or the pair is inconsistent. */
function durationMs(span: Dict): PyFloatValue | null {
  const start = nano(pyGet(span, "startTimeUnixNano"));
  const end = nano(pyGet(span, "endTimeUnixNano"));
  if (start === null || end === null) return null;
  const dur = toNumber(BigInt(end) - BigInt(start)) / 1e6;
  return dur >= 0 ? roundF(dur, 1) : null;
}

/** flatten_otlp: accept OTLP TracesData, a list of TracesData (JSONL pre-parsed), or a raw span list. */
function flattenOtlp(doc: JsonValue): Dict[] {
  if (Array.isArray(doc) && doc.length > 0 && isDict(doc[0]) && !(doc[0] as Dict).has("resourceSpans")) {
    return doc.filter((s) => isDict(s)) as Dict[];
  }
  const docs = Array.isArray(doc) ? doc : [doc];
  const spans: Dict[] = [];
  for (const d of docs) {
    if (!isDict(d)) continue;
    for (const rs of pyIter(pyGet(d, "resourceSpans", []))) {
      if (!isDict(rs)) continue;
      for (const ss of pyIter(pyGet(rs, "scopeSpans", []))) {
        if (!isDict(ss)) continue;
        for (const s of pyIter(pyGet(ss, "spans", []))) if (isDict(s)) spans.push(s);
      }
    }
  }
  return spans;
}

/** has_parent: True when the span declares a real parent. */
function hasParent(span: Dict): boolean {
  const parent = pyGet(span, "parentSpanId");
  if (!isStr(parent) || !strip(parent)) return false;
  const chars = new Set(cpArray(strip(parent)));
  // Character-set tests, not a strip().
  if ([...chars].every((c) => c === "0")) return false; // all-zero hex
  if ([...chars].every((c) => c === "A" || c === "=")) return false; // all-zero bytes, base64
  return true;
}

/** span_error: the error a span ended with, or None. */
function spanError(span: Dict, at: Dict): JsonValue {
  const errorType = pyGet(at, "error.type");
  if (isStr(errorType) && strip(errorType)) return errorType;
  const status = pyGet(span, "status");
  if (isDict(status)) {
    const code = pyGet(status, "code");
    if ([2, "2", "STATUS_CODE_ERROR"].some((x) => pyEq(code, x))) {
      const message = pyGet(status, "message");
      return isStr(message) && strip(message) ? message : "STATUS_CODE_ERROR";
    }
  }
  return null;
}

/** int_or_zero */
function intOrZero(v: JsonValue): Int {
  try {
    return pyInt(truthy(v) ? v : 0);
  } catch (e) {
    if (e instanceof PyTypeError || e instanceof PyValueError) return 0;
    throw e;
  }
}

// gen_ai span attribute -> the trajectory's usage key. Recorded only when the span carried the attribute.
const CACHE_ATTRS: readonly (readonly [string, string])[] = [
  ["gen_ai.usage.cache_read.input_tokens", "cache_read_input_tokens"],
  ["gen_ai.usage.cache_creation.input_tokens", "cache_write_input_tokens"],
];

/** cache_count: a cache count as an int, or the raw value when it is not a whole non-negative number. */
function cacheCount(value: JsonValue): JsonValue {
  if (isStr(value) && isDigit(strip(value)) && strip(value) !== "") return pyInt(value);
  return value;
}

/** add_usage: add one call's usage into a total, a cache key only when the call reported it. */
function addUsage(total: PyDict<JsonValue>, callUsage: PyDict<JsonValue>): void {
  for (const [k, v] of callUsage) {
    if (isInt(v)) {
      const prior = total.has(k) ? (total.get(k) as Int) : 0;
      total.set(k, intAdd(prior, v));
    }
  }
}

// The gen_ai operations read as model calls.
const MODEL_OPS: readonly string[] = ["chat", "text_completion", "generate_content"];

// How a finish reason says the model asked for a tool, lower-cased and with `-` as `_`. `tool_calls` and `tool_call`
// are the OpenTelemetry gen_ai conventions' own; the attribute also takes a provider's raw value: `tool_use`
// (Anthropic, Bedrock), `tool-calls` (the Vercel AI SDK), `function_call` (OpenAI's older API).
const TOOL_FINISH_REASONS: readonly string[] = ["tool_call", "tool_calls", "tool_use", "function_call"];

/** Whether a `gen_ai.response.finish_reasons` value says the model asked for a tool. The conventions make it a list of
 * strings; exporters also write that list as JSON text, or one reason as a plain string. Any other shape says nothing. */
function asksForTool(value: JsonValue): boolean {
  let reasons: JsonValue = value;
  if (isStr(value)) {
    try {
      reasons = loads(value);
    } catch (e) {
      if (!(e instanceof PyValueError || e instanceof PyRecursionError)) throw e;
    }
    if (!Array.isArray(reasons)) reasons = [isStr(reasons) ? reasons : value];
  }
  return Array.isArray(reasons) && reasons.some((r) =>
    isStr(r) && TOOL_FINISH_REASONS.includes(strip(r).toLowerCase().replaceAll("-", "_")));
}

/** untraced_tools_note (#335): a model span asked for a tool and no execute_tool span is in the trace, or null. A
 * warning only: the trace of a run paused for approval is the same, so it is never a verdict or an `incomplete`. */
function untracedToolsNote(spans: readonly Dict[]): string | null {
  let asked = 0;
  for (const s of spans) {
    const at = attrDict(s);
    const op = pyGet(at, "gen_ai.operation.name");
    if (pyEq(op, "execute_tool")) return null;
    if (MODEL_OPS.some((x) => pyEq(op, x)) && asksForTool(pyGet(at, "gen_ai.response.finish_reasons"))) asked += 1;
  }
  if (asked === 0) return null;
  return `${asked} model span(s) finished by asking for a tool (gen_ai.response.finish_reasons), but the trace holds no ` +
    "execute_tool span, so a tool call may be missing from tool_calls and a forbidden one would go unseen. A run " +
    "paused for approval, or a handoff or structured reply made as a tool call, looks the same. If the app did run a " +
    "tool, emit an execute_tool span with gen_ai.tool.name per tool call";
}

/** untracedToolsNote over one trace's OTLP document, for the runner's probe. A shape that cannot be read is null. */
export function untracedToolsNoteOf(doc: JsonValue): string | null {
  try {
    return untracedToolsNote(flattenOtlp(doc));
  } catch {
    return null;
  }
}

// How a span says it is a tool call without being an execute_tool span (#334): the attribute and its value, from each
// convention's own documentation. The value is compared in lower case, with or without the quotes MLflow's exporter adds.
const TOOL_MARKERS: readonly (readonly [string, string])[] = [
  ["openinference.span.kind", "tool"], // OpenInference
  ["traceloop.span.kind", "tool"], // OpenLLMetry; its @tool decorator, beside chat spans of the gen_ai convention
  ["ai.operationId", "ai.toolcall"], // the Vercel AI SDK's legacy spans
  ["langfuse.observation.type", "tool"], // Langfuse
  ["langsmith.span.kind", "tool"], // LangSmith
  ["mlflow.spanType", "tool"], // MLflow
];

/** The attribute that marks `at`'s span as a tool call evalup does not read, or null. */
function unreadToolMarker(at: Dict): string | null {
  if (pyEq(pyGet(at, "gen_ai.operation.name"), "execute_tool")) return null;
  for (const [key, want] of TOOL_MARKERS) {
    const value = pyGet(at, key);
    if (isStr(value) && [want, `"${want}"`].includes(strip(value).toLowerCase())) return key;
  }
  // A tool name with no operation is one too: Pydantic AI 1.x writes that beside its gen_ai chat spans.
  const [op, name] = [pyGet(at, "gen_ai.operation.name"), pyGet(at, "gen_ai.tool.name")];
  if (!(isStr(op) && strip(op)) && isStr(name) && strip(name)) return "gen_ai.tool.name with no gen_ai.operation.name";
  return null;
}

/** The #334 note over one trace's spans, as [its key in `checks`, the text], or null: `markers` are the spans'
 * unreadToolMarker()s and `read` is how many execute_tool calls were read. With none read the empty list is not "called
 * nothing". With some, an app that exports each call twice looks the same as one that hides some, so that is a note. */
function unreadToolsNote(markers: readonly string[], read: number): [string, string] | null {
  if (markers.length === 0) return null;
  const found = `${markers.length} span(s) are tool calls in a form evalup does not read ` +
    `(${[...new Set(markers)].join(", ")})`;
  const fix = "Emit an execute_tool span with gen_ai.tool.name per tool call";
  if (read === 0) {
    return ["unread_tools_note", `${found}, and none is an execute_tool span -- the empty tool_calls list is not ` +
      `evidence that no tool was called. ${fix}`];
  }
  return ["partly_unread_tools_note", `${found}. If they are not the same calls as the trace's ${read} ` +
    `execute_tool span(s), a call is missing from tool_calls and a forbidden one would go unseen. ${fix}`];
}

const markersOf = (spans: readonly Dict[]): string[] =>
  spans.map((s) => unreadToolMarker(attrDict(s))).filter((m) => m !== null);

/** checks.partly_unread_tools_note over one trace's OTLP document, for the runner's probe: tool spans evalup does not
 * read beside execute_tool spans. A shape that cannot be read is null. */
export function partlyUnreadToolsNoteOf(doc: JsonValue): string | null {
  try {
    const spans = flattenOtlp(doc);
    const read = spans.filter((s) => pyEq(pyGet(attrDict(s), "gen_ai.operation.name"), "execute_tool")).length;
    return read > 0 ? (unreadToolsNote(markersOf(spans), read)?.[1] ?? null) : null;
  } catch {
    return null;
  }
}

type Fail = (message: string) => never;

/** load_spans_file: one JSON document, or JSON Lines -- one document per line. */
function loadSpansFile(path: string, fail: Fail): JsonValue {
  return parseSpans(loadText(path, fail) as string, path, fail);
}

function parseSpans(text: string, path: string, fail: Fail): JsonValue {
  try {
    return loadsStrict(text);
  } catch (whole) {
    if (!(whole instanceof BadJSON || whole instanceof PyValueError || whole instanceof PyRecursionError)) throw whole;
    const lines = splitlines(text).filter((ln) => strip(ln));
    if (lines.length < 2) fail(`bad input: ${path}: ${whole.message}`);
    const docs: JsonValue[] = [];
    lines.forEach((line, i) => {
      try {
        docs.push(loadsStrict(line));
      } catch (e) {
        if (!(e instanceof BadJSON || e instanceof PyValueError || e instanceof PyRecursionError)) throw e;
        fail(
          `bad input: ${path}: not one JSON document (${whole.message}) ` + `and not JSON Lines: line ${i + 1}: ${e.message}`,
        );
      }
    });
    return docs;
  }
}

/** The part of a span store that main() reads for one trace, for the runner's per-case copy (#327): one OTLP document
 * holding that trace's spans in the store's order, each under its own resource and scope. Null means copy the store
 * as it is: nothing in it can be left out, or leaving something out could change what main() says of it or lose a
 * span. That is a store with a line or a shape it cannot read (#299), with no span of this trace, or with one where
 * main() does not look. */
export function oneTrace(store: string, traceId: string): string | null {
  try {
    const raw = parseSpans(store, "store", (message) => {
      throw new BadJSON(message);
    });
    const all = flattenOtlp(raw);
    const mine = new Set(all.filter((s) => pyEq(pyGet(s, "traceId"), traceId)));
    if (mine.size === 0 || mine.size === all.length) return null;
    // A span of this trace where flattenOtlp does not look (a bare span after OTLP lines, the older
    // instrumentationLibrarySpans) is evidence main() ignores. A span link or a log record has no start time.
    const strays = (v: JsonValue): boolean => Array.isArray(v) ? v.some(strays)
      : isDict(v) && !mine.has(v) && ((v.has("startTimeUnixNano") && pyEq(pyGet(v, "traceId"), traceId)) ||
        [...(v as Dict).values()].some(strays));
    if (strays(raw)) return null;
    const keep = (v: JsonValue): JsonValue[] => pyIter(v).filter((s) => mine.has(s as unknown as Dict));
    let doc: JsonValue = keep(raw); // a raw span list
    if (doc.length === 0) {
      const resources: JsonValue[] = [];
      for (const d of Array.isArray(raw) ? raw : [raw]) {
        if (!isDict(d)) continue;
        for (const rs of pyIter(pyGet(d, "resourceSpans", []))) {
          if (!isDict(rs)) continue;
          const scopes: JsonValue[] = [];
          for (const ss of pyIter(pyGet(rs, "scopeSpans", []))) {
            if (!isDict(ss)) continue;
            const spans = keep(pyGet(ss, "spans", []));
            if (spans.length > 0) scopes.push(pyDict<JsonValue>([...ss.entries(), ["spans", spans]]));
          }
          if (scopes.length > 0) resources.push(pyDict<JsonValue>([...rs.entries(), ["scopeSpans", scopes]]));
        }
      }
      doc = pyDict<JsonValue>({ resourceSpans: resources });
    }
    // A float past the double range (1e999) and a lone surrogate are readable as the store spells them, not as
    // dumps would by default.
    const text = dumps(doc, { indent: 2, ensureAscii: false, allowNan: false });
    const written = text.isWellFormed() ? text : dumps(doc, { indent: 2, allowNan: false });
    return flattenOtlp(loadsStrict(written)).length === mine.size ? written + "\n" : null;
  } catch {
    return null;
  }
}

/** What an otlp-file store holds of one trace, as a key the runner's wait compares between polls (#336): how many
 * spans of its own and what they say. Null while it has none: a span link or a log record that names the id is not
 * the trace. Only the lines naming the id are parsed, so other traffic in the store neither costs nor changes the
 * key; a store that is not one document per line is parsed whole. Text naming the id that cannot be parsed (a line
 * still being written, a store that is not JSON) may be the trace: it counts as there, by its length, so its growth
 * shows and main() is the one to say it cannot be read (#299). Where this finds a span main() does not read, main()
 * says so. */
export function ownSpansKey(store: string, traceId: string): string | null {
  if (!traceId) return null;
  const own = (doc: JsonValue): Dict[] => {
    const spans = isDict(doc) && !doc.has("resourceSpans") ? [doc] : flattenOtlp(doc);
    return spans.filter((s) => pyEq(pyGet(s, "traceId"), traceId));
  };
  const parsed = (text: string): JsonValue | undefined => {
    try {
      return loadsStrict(text);
    } catch {
      return undefined;
    }
  };
  let spans: Dict[] = [];
  let unread = 0;
  for (const line of splitlines(store)) {
    if (!line.includes(traceId)) continue;
    const doc = parsed(line);
    if (doc === undefined) unread += line.length;
    else spans.push(...own(doc));
  }
  if (unread > 0) {
    const whole = parsed(store);
    if (whole !== undefined) {
      spans = own(whole);
      unread = 0;
    }
  }
  if (spans.length === 0 && unread === 0) return null;
  const hash = createHash("sha256");
  for (const s of spans) {
    try {
      hash.update(dumps(s));
    } catch {
      hash.update("?"); // a value dumps refuses: the span still counts
    }
  }
  return `${spans.length}:${unread}:${hash.digest("hex")}`;
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Normalize OTel gen_ai.* spans (OTLP JSON) into an " +
      "evalup trajectory, with transport-integrity checks. " +
      "A trace with no span in that convention, or with tool spans only in another, is reported incomplete.",
  });
  addVersionFlag(ap);
  ap.addArgument("spans_file", {
    help:
      "OTLP TracesData JSON, a list of them, a raw span " +
      "list, or JSON Lines (one TracesData per line, as " +
      "the collector's file exporter writes)",
  });
  ap.addArgument("--trace-id", {
    required: true,
    help: "the trace to extract; spans from other traces are " + "ignored",
  });
  const a = ap.parseArgs(argv);
  const spansFile = a["spans_file"] as string;
  const traceId = a["trace_id"] as string;

  /** This script's error shape: {"status": "error", "error": ...}, exit 2. */
  const fail: Fail = (message: string): never => {
    printStdout(dumps(pyDict<JsonValue>({ status: "error", error: message })));
    process.exit(2);
  };

  const raw = loadSpansFile(spansFile, fail);

  const badInput = (detail: string): never =>
    fail(`${spansFile}: expected OTLP TracesData, a list of them, or a ` + `span list; ${detail}`);

  // A shape this script cannot read is a DATA error, reported loudly.
  if (!(isDict(raw) || Array.isArray(raw))) badInput(`got ${pyTypeName(raw)}`);
  if (Array.isArray(raw) && raw.length > 0 && !raw.some((d) => isDict(d))) {
    badInput("got a list containing no JSON objects");
  }

  const allSpans = flattenOtlp(raw);
  let spans = allSpans.filter((s) => pyEq(pyGet(s, "traceId"), traceId));

  const spanIds = new PyDict<true, PyKey>();
  for (const s of spans) spanIds.set(pyGet(s, "spanId") as PyKey, true);
  const orphans: JsonValue[] = [];
  for (const s of spans) {
    if (hasParent(s) && !spanIds.has(pyIndex(s, "parentSpanId") as PyKey)) orphans.push(pyGet(s, "spanId"));
  }

  spans = pySorted(spans, startKey);
  const byId = new PyDict<Dict, PyKey>();
  for (const s of spans) byId.set(pyGet(s, "spanId") as PyKey, s);

  // Every span's attributes are read here first, so one that cannot be read ends the script here.
  const readAttributes = (span: Dict): Dict => {
    try {
      return attrDict(span);
    } catch (e) {
      if (e instanceof BadAttribute) return fail(`bad input: ${spansFile}: ${e.message}`);
      throw e;
    }
  };

  // First pass: agent stages, so LLM-call tokens can roll up to them.
  const agents: JsonValue[] = [];
  const agentEntryById = new PyDict<PyDict<JsonValue>, PyKey>();
  for (const s of spans) {
    const at = readAttributes(s);
    if (pyEq(pyGet(at, "gen_ai.operation.name"), "invoke_agent")) {
      const entry = pyDict<JsonValue>({
        name: pyGet(at, "gen_ai.agent.name"),
        duration_ms: durationMs(s),
        usage: pyDict<JsonValue>({ input_tokens: 0, output_tokens: 0 }),
      });
      agents.push(entry);
      agentEntryById.set(pyGet(s, "spanId") as PyKey, entry);
    }
  }

  const llmCalls: JsonValue[] = [];
  const toolCalls: PyDict<JsonValue>[] = [];
  const usage = pyDict<JsonValue>({ input_tokens: 0, output_tokens: 0 });
  for (const s of spans) {
    const at = attrDict(s);
    const op = pyGet(at, "gen_ai.operation.name");
    if (pyEq(op, "execute_tool")) {
      let argsRaw = pyGet(at, "gen_ai.tool.call.arguments");
      // An empty argument string is a call with no arguments. Only malformed JSON is _unparsed.
      if (isStr(argsRaw) && !strip(argsRaw)) argsRaw = "{}";
      let args: JsonValue;
      try {
        args = isStr(argsRaw) ? loads(argsRaw) : argsRaw;
      } catch (e) {
        if (!(e instanceof JSONDecodeError)) throw e;
        args = pyDict<JsonValue>({ _unparsed: true });
      }
      toolCalls.push(
        pyDict<JsonValue>({
          name: pyGet(at, "gen_ai.tool.name"),
          call_id: pyGet(at, "gen_ai.tool.call.id"),
          args,
          result: pyGet(at, "gen_ai.tool.call.result"),
          error: spanError(s, at),
          duration_ms: durationMs(s),
        }),
      );
    } else if (MODEL_OPS.some((x) => pyEq(op, x))) {
      const callUsage = pyDict<JsonValue>({
        input_tokens: intOrZero(pyGet(at, "gen_ai.usage.input_tokens")),
        output_tokens: intOrZero(pyGet(at, "gen_ai.usage.output_tokens")),
      });
      for (const [attr, key] of CACHE_ATTRS) {
        if (pyGet(at, attr) !== null) callUsage.set(key, cacheCount(pyGet(at, attr)));
      }
      llmCalls.push(
        pyDict<JsonValue>({
          model: pyGet(at, "gen_ai.request.model"),
          duration_ms: durationMs(s),
          usage: callUsage,
        }),
      );
      addUsage(usage, callUsage);
      // Attribute to the nearest ancestor agent stage.
      let parent = pyGet(s, "parentSpanId");
      const hops = new PyDict<true, PyKey>();
      while (truthy(parent) && byId.has(parent as PyKey) && !hops.has(parent as PyKey)) {
        hops.set(parent as PyKey, true);
        if (agentEntryById.has(parent as PyKey)) {
          addUsage(
            (agentEntryById.get(parent as PyKey) as PyDict<JsonValue>).get("usage") as PyDict<JsonValue>,
            callUsage,
          );
          break;
        }
        parent = pyGet(byId.get(parent as PyKey), "parentSpanId");
      }
    }
  }

  // An errored call is NOT an uncaptured one.
  const errored: JsonValue[] = toolCalls
    .filter((t) => t.get("error") !== null)
    .map((t) =>
      pyDict<JsonValue>({ call_id: t.get("call_id") as JsonValue, tool: t.get("name") as JsonValue, error: t.get("error") as JsonValue }),
    );
  // Identified positionally when the exporter set no gen_ai.tool.call.id.
  const missingResults: JsonValue[] = [];
  toolCalls.forEach((t, i) => {
    if (t.get("result") === null && t.get("error") === null) {
      const callId = t.get("call_id") as JsonValue;
      missingResults.push(truthy(callId) ? callId : `index:${i}`);
    }
  });
  const checks = pyDict<JsonValue>({
    spans_for_trace: spans.length,
    spans_in_file: allSpans.length,
    orphaned_parents: orphans,
    tool_calls_errored: errored,
    tool_calls_without_result: missingResults,
    arg_capture_seen: toolCalls.some((t) => {
      const args = t.get("args");
      return !(pyEq(args, null) || pyEq(args, new PyDict()));
    }),
    result_capture_seen: toolCalls.some((t) => t.get("result") !== null),
    spans_missing_duration: spans.filter((s) => durationMs(s) === null).map((s) => pyGet(s, "spanId")),
  });
  if (spans.length === 0 && allSpans.length > 0) {
    const otherIds = new PyDict<true, PyKey>();
    for (const s of allSpans) otherIds.set(pyGet(s, "traceId") as PyKey, true);
    checks.set(
      "trace_id_note",
      `no span carries trace_id ${pyRepr(traceId)}, but the file holds ` +
        `${allSpans.length} span(s) across ` +
        `${otherIds.size} other trace id(s) ` +
        "— check --trace-id (a mistyped or wrong-run id looks exactly " +
        "like an empty trace here)",
    );
  }
  // An execute_tool span with no gen_ai.tool.name is a tool call the scorers cannot name.
  const unnamed: number[] = [];
  toolCalls.forEach((call, i) => {
    const name = call.get("name");
    if (!isStr(name) || !strip(name)) unnamed.push(i);
  });
  if (unnamed.length > 0) {
    checks.set("unnamed_tool_spans", unnamed.length);
    checks.set(
      "unnamed_tool_note",
      `${unnamed.length} execute_tool span(s) carry no gen_ai.tool.name, ` +
        "so the tool they called cannot be checked against any expected " +
        "or forbidden tool -- the instrumentation records the tool name " +
        "under another attribute",
    );
  }
  // Spans with no gen_ai operation among them say nothing about tool calls: an empty list is not "called nothing".
  // The operation name is the test, not a gen_ai.* prefix: it is all the loops above read, and OpenLLMetry's spans
  // carry other gen_ai.* keys beside tool spans of their own convention.
  const unread = spans.length > 0 && !spans.some((s) => {
    const op = pyGet(attrDict(s), "gen_ai.operation.name");
    return isStr(op) && strip(op) !== "";
  });
  if (unread) {
    checks.set(
      "no_gen_ai_note",
      `none of the trace's ${spans.length} span(s) carries gen_ai.operation.name, so none is in the gen_ai ` +
        "convention and any tool call in them cannot be read -- the empty tool_calls list is not evidence that no " +
        "tool was called. Emit gen_ai spans: execute_tool with gen_ai.tool.name per tool call, and invoke_agent " +
        "per request, so one that calls no model or tool still reads as such",
    );
  }
  // Tool spans of another convention beside gen_ai spans (#334): incomplete with no execute_tool span, a note with one.
  const unreadNote = unread ? null : unreadToolsNote(markersOf(spans), toolCalls.length);
  const toolsUnread = unreadNote?.[0] === "unread_tools_note";
  if (unreadNote !== null) checks.set(unreadNote[0], unreadNote[1]);
  const untraced = untracedToolsNote(spans);
  if (untraced !== null) checks.set("untraced_tools_note", untraced);
  const incomplete = spans.length === 0 || orphans.length > 0 || unnamed.length > 0 || unread || toolsUnread;

  printStdout(
    dumps(
      pyDict<JsonValue>({
        status: incomplete ? "incomplete" : "ok",
        trajectory: pyDict<JsonValue>({
          trace_id: traceId,
          agents,
          llm_calls: llmCalls,
          tool_calls: toolCalls,
          usage,
        }),
        checks,
      }),
      { indent: 2 },
    ),
  );
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
