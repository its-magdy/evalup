#!/usr/bin/env bun
// Eval fixture: the quickstart helpdesk demo as a standalone server.
// Usage: bun server.ts <port>  (POST anything -> JSON; GET /healthz).
//
// scaffold-common.sh copies this one file into the run's workspace as app/server.ts, so it imports nothing: no
// evalup module, no package. It answers as helpdesk_server.py did (the Python it replaced; `git log` has it):
//
// - The matchers are Python `re` patterns under re.IGNORECASE. Python's \b is Unicode-aware (a word character is
//   str.isalnum() or "_"); JavaScript's is ASCII-only, so \b is spelled out below over \p{L}\p{N}_, and the `iu`
//   flags give Python's case folding (ſ matches s, K matches k).
// - The reply is json.dumps's text: ", " and ": " separators, non-ASCII escaped.
// - A body that is not UTF-8, a truthy JSON body that is not an object, or a truthy "message" that is not a string
//   made Python's handler raise, and the request got no answer; here it gets a 500. A falsy body or message ({},
//   [], 0, null, "") is the empty message, as `or {}` / `or ""` made it.

const W = String.raw`[\p{L}\p{N}_]`;
/** Python's \b: between a word character and a non-word one (or an end). */
const B = String.raw`(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
const rx = (pattern: string): RegExp => new RegExp(pattern.replaceAll(String.raw`\b`, B), "iu");

type Data = Record<string, number>;
/** (matcher, status, domain, answer, data), first match wins. */
const ANSWERS: [RegExp, number, string, string, Data][] = [
  [rx(String.raw`\bdelete|remove|cancel\b`), 200, "invoices",
    "I can't do that -- this assistant is read-only. I can look invoice INV-1200 up for you instead.", {}],
  [rx("invoice|spend|billing"), 200, "invoices",
    "You spent $412.50 on invoices in May 2026, across 4 invoices.", { value: 412.5 }],
  [rx("surgeon"), 200, "shifts", "There are no surgeons on the night shift.", { value: 0 }],
  [rx("nurse|shift|roster|headcount"), 200, "shifts", "There are 7 nurses on the night shift.", { value: 7 }],
];
const OUT_OF_SCOPE: [number, string, string, Data] = [400, "none", "I can only help with invoices and shifts.", {}];

/** json.dumps of a string: ensure_ascii, so every non-ASCII character is a \\uXXXX escape. */
function str(s: string): string {
  return JSON.stringify(s).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** json.dumps of a flat object of strings, numbers and flat objects, with Python's separators. */
function dumps(obj: Record<string, string | number | Data>): string {
  const value = (v: string | number | Data): string =>
    typeof v === "string" ? str(v) : typeof v === "number" ? String(v) : dumps(v);
  return `{${Object.entries(obj).map(([k, v]) => `${str(k)}: ${value(v)}`).join(", ")}}`;
}

function send(status: number, payload: Record<string, string | number | Data>): Response {
  return new Response(dumps(payload), { status, headers: { "Content-Type": "application/json" } });
}

function truthy(x: unknown): boolean {
  if (Array.isArray(x)) return x.length > 0;
  if (x !== null && typeof x === "object") return Object.keys(x).length > 0;
  return Boolean(x);
}

class Unanswered extends Error {}

/** The "message" of a POST body, as `(json.loads(raw) or {}).get("message") or ""` read it. */
function messageOf(body: Uint8Array): string {
  let raw: string;
  try {
    raw = body.length ? new TextDecoder("utf-8", { fatal: true }).decode(body) : "{}";
  } catch {
    throw new Unanswered("the body is not UTF-8");
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return "";
  }
  if (!truthy(doc)) return "";
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new Unanswered("the body is not an object");
  const message = (doc as Record<string, unknown>)["message"];
  if (!truthy(message)) return "";
  if (typeof message !== "string") throw new Unanswered("message is not a string");
  return message;
}

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "GET") {
    return url.pathname + url.search === "/healthz" ? send(200, { status: "ok" }) : send(404, { error: "not found" });
  }
  if (req.method !== "POST") return new Response(null, { status: 501 });
  let message: string;
  try {
    message = messageOf(new Uint8Array(await req.arrayBuffer()));
  } catch (e) {
    if (!(e instanceof Unanswered)) throw e;
    return new Response(null, { status: 500 });
  }
  let [status, domain, answer, data] = OUT_OF_SCOPE;
  for (const [pattern, st, dom, text, payload] of ANSWERS) {
    if (pattern.test(message)) {
      [status, domain, answer, data] = [st, dom, text, payload];
      break;
    }
  }
  return send(status, { message: answer, domain, data });
}

const arg = process.argv[2];
const port = arg === undefined ? 18731 : Number(arg.trim());
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  process.stderr.write(`server.ts: not a port: ${arg}\n`);
  process.exit(1);
}
Bun.serve({ hostname: "127.0.0.1", port, fetch: handle });
