// traces.source: jaeger -- one trace, by its id, from Jaeger's query service: a 1:1 port of _jaeger.py
// (docs/ts-port-handoff.md, stage 3).
//
// The runner never searches Jaeger: it asks for the trace whose id the app's response declared (adapter hard rule
// 1), so there is no time window, no service filter and nothing to pick between. The endpoint is api_v3's HTTP
// gateway, `GET <location>/api/v3/traces/<trace id>` (Jaeger v2, and v1 query services that serve api_v3 on the
// HTTP port), which answers OTLP/JSON `resourceSpans` under `result` -- the shape normalize_trace reads. GetTrace
// is a server-streaming call, so the gateway may send one `{"result": ...}` object per chunk, newline-delimited;
// every chunk's spans are kept.
//
// The v1 `/api/traces/<id>` path is not read: Jaeger calls it internal and its body is Jaeger's own span model,
// not OTLP. A host without api_v3 keeps the collector fan-out to `otlp-file` (docs/traces-jaeger.md SS1).
//
// No CLI (a shared module, like _sse). urllib is _pyhttp.ts; fetch is async, as every network call is in Bun.
import { BadJSON, loadsStrict } from "./_common.ts";
import {
  HTTPError,
  PyOSError,
  type Redirect,
  Request,
  isHTTPException,
  isValueError,
  quote,
  urlopen,
  urlsplit,
} from "./_pyhttp.ts";
import { type JsonValue, PyDict, get, isDict, isList, isStr, pyEq, truthy } from "./_pyjson.ts";
import { cpSlice, pyStr, rstrip, splitlines, strip, utf8Decode } from "./_pystr.ts";

export const TIMEOUT_S = 10;
// A trace is read whole on every poll; this bounds what one poll may cost.
export const MAX_BYTES = 64 * 1024 * 1024;

/** The query service could not be read (unreachable, an error status, a body that is not the api_v3 shape).
 * Never "no such trace". */
export class JaegerError extends Error {
  override name = "JaegerError";
}

/** Why `location` cannot be a Jaeger query base URL, or null. */
export function locationError(location: unknown): string | null {
  if (!isStr(location) || !strip(location)) return "is empty";
  let parts;
  try {
    parts = urlsplit(location);
    if (parts.port === 0) return "has port 0"; // .port raises on one that is no port
  } catch (e) {
    if (isValueError(e)) return "is not a valid URL";
    throw e;
  }
  if (!(parts.scheme === "http" || parts.scheme === "https") || !parts.netloc) {
    return "is not an http(s) URL (the query service, e.g. http://localhost:16686)";
  }
  if (parts.query || parts.fragment) return "carries a query or fragment";
  return null;
}

export function traceUrl(location: string, traceId: string): string {
  return `${rstrip(location, "/")}/api/v3/traces/${quote(traceId, "")}`;
}

/** api_v3's error envelope for "no such trace": HTTP 404, or gRPC NOT_FOUND (5) under `grpcCode` (Jaeger v2's
 * GRPCGatewayError) or `code`. */
export function notFound(error: unknown): boolean {
  if (!isDict(error)) return false;
  const e = error as PyDict;
  return pyEq(get(e, "httpCode"), 404) || [get(e, "grpcCode"), get(e, "code")].some((x) => pyEq(5, x));
}

/** The resourceSpans of an api_v3 GetTrace body; [] when Jaeger says the trace is not there (yet). Raises
 * JaegerError on anything else. */
export function parse(text: string): JsonValue[] {
  let docs: JsonValue[];
  try {
    docs = [loadsStrict(text)];
  } catch (e) {
    if (!(e instanceof BadJSON)) throw e;
    docs = [];
    for (const line of splitlines(text)) {
      if (strip(line)) {
        try {
          docs.push(loadsStrict(line));
        } catch (exc) {
          if (exc instanceof BadJSON) throw new JaegerError(`not api_v3 JSON: ${exc.message}`);
          throw exc;
        }
      }
    }
  }
  const spans: JsonValue[] = [];
  for (const doc of docs) {
    if (!isDict(doc)) throw new JaegerError("not api_v3 JSON: a chunk is not an object");
    const error = get(doc, "error");
    if (error !== null && error !== undefined) {
      if (notFound(error)) continue;
      throw new JaegerError(`query service error: ${cpSlice(pyStr(error), 0, 300)}`);
    }
    const result = get(doc, "result", doc);
    if (!isDict(result) || !isList(get(result, "resourceSpans", []))) {
      throw new JaegerError("not api_v3 JSON: no resourceSpans list");
    }
    const found = get(result, "resourceSpans");
    spans.push(...(truthy(found) ? (found as JsonValue[]) : []));
  }
  return spans;
}

/** resourceSpans for `traceId` ([] if Jaeger has none yet). */
export async function fetch(location: string, traceId: string, timeout: number = TIMEOUT_S): Promise<JsonValue[]> {
  const request = new Request(traceUrl(location, traceId), { headers: [["Accept", "application/json"]] });
  let raw: Buffer;
  const redirects: Redirect[] = [];
  try {
    const response = await urlopen(request, { timeout, redirects });
    try {
      raw = await response.read(MAX_BYTES + 1);
    } finally {
      response.close();
    }
  } catch (exc) {
    if (exc instanceof HTTPError) {
      if (exc.code === 404) {
        // Only api_v3's own not-found answer is "not there yet". Any other 404 (a host without api_v3, a
        // location on another service) fails now rather than reading as a slow trace.
        let doc: JsonValue | null;
        try {
          doc = loadsStrict(utf8Decode(await exc.read(MAX_BYTES), "replace"));
        } catch (e) {
          if (!(e instanceof BadJSON || e instanceof PyOSError || isHTTPException(e))) throw e;
          doc = null;
        }
        if (isDict(doc) && notFound(get(doc, "error"))) return [];
        throw new JaegerError(
          "HTTP 404 that is not api_v3's not-found answer: no " +
            "/api/v3 at this location (a Jaeger without api_v3, or not " +
            "the query service)",
        );
      }
      const last = redirects.at(-1);
      throw new JaegerError(
        `query service answered HTTP ${exc.code}` +
          (last === undefined || last.followed ? "" : `, a redirect to ${new URL(last.url).origin}, which evalup does not follow`),
      );
    }
    if (exc instanceof PyOSError || isValueError(exc) || isHTTPException(exc)) {
      // HTTPException: not HTTP at all (a gRPC port), or a reply cut short (IncompleteRead) -- a failed read,
      // never a crash.
      const e = exc as Error;
      throw new JaegerError(`query service unreachable or not HTTP: ${e.name}: ${e.message}`);
    }
    throw exc;
  }
  if (raw.length > MAX_BYTES) throw new JaegerError(`trace body over ${MAX_BYTES} bytes`);
  return parse(utf8Decode(raw, "replace"));
}

/** Spans in a resourceSpans list; any part that is not the OTLP shape counts as nothing (normalize_trace reports
 * what it cannot read). */
export function spanCount(resourceSpans: unknown): number {
  let total = 0;
  for (const resource of isList(resourceSpans) ? resourceSpans : []) {
    const scopes = isDict(resource) ? get(resource, "scopeSpans") : null;
    for (const scope of isList(scopes) ? scopes : []) {
      const spans = isDict(scope) ? get(scope, "spans") : null;
      if (isList(spans)) total += spans.length;
    }
  }
  return total;
}

/** The case's trace.json: one OTLP TracesData document. */
export function tracesData(resourceSpans: JsonValue[]): PyDict {
  return new PyDict([["resourceSpans", resourceSpans]]);
}
