#!/usr/bin/env bun
// Eval fixture: the quickstart helpdesk demo as a standalone server.
// Usage: bun server.ts <port>  (POST anything -> JSON; GET /healthz).
//
// scaffold-common.sh copies this one file into the run's workspace as app/server.ts, so it imports no evalup module
// and no package, only node:http (Bun's), whose socket can be closed unanswered as Python's was. It answers as helpdesk_server.py did (the Python it replaced; `git log` has it):
//
// - The matchers are Python `re` patterns under re.IGNORECASE. Python's \b is Unicode-aware (a word character is
//   str.isalnum() or "_"); JavaScript's is ASCII-only, so \b is spelled out below over \p{L}\p{N}_ (the same set
//   for every code point Python's Unicode tables know). The `iu` flags give most of Python's case folding (ſ
//   matches s); Python also matches i with İ and ı, which simple case folding does not, so i is spelled out.
// - The body is read as Python read it: strict UTF-8 with no BOM stripped (a BOM fails the parse, so the message is
//   empty), and JSON with Python's NaN, Infinity and -Infinity (each a truthy non-string, so as a message or as the
//   whole body it is the crash below). The reply is json.dumps's text: ", " and ": " separators, non-ASCII escaped.
// - A body that is not UTF-8, a truthy JSON body that is not an object, or a truthy "message" that is not a string
//   made Python's handler raise, and the request got no answer; here too the socket is closed with nothing
//   written. A falsy body or message ({}, [], 0, null, "") is the empty message, as `or {}` / `or ""` made it.
// - GET compares the request target as sent, so /healthz? and /a/../healthz are 404s as they were. A method other
//   than GET and POST is a 501 with no body, where Python sent its HTML error page.
// - The port is read as Python's int() reads it: surrounding whitespace, a sign, underscores between digits, any
//   script's decimal digits; anything else, or a port outside 0-65535, exits 1.

import { type IncomingMessage, type ServerResponse, createServer } from "node:http";

const W = String.raw`[\p{L}\p{N}_]`;
/** Python's \b: between a word character and a non-word one (or an end). */
const B = String.raw`(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
const rx = (pattern: string): RegExp =>
  new RegExp(pattern.replaceAll("i", "[iIİı]").replaceAll(String.raw`\b`, B), "iu");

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

function send(res: ServerResponse, status: number, payload: Record<string, string | number | Data>): void {
  const body = Buffer.from(dumps(payload), "utf8");
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": String(body.length) });
  res.end(body);
}

function truthy(x: unknown): boolean {
  if (Array.isArray(x)) return x.length > 0;
  if (x !== null && typeof x === "object") return Object.keys(x).length > 0;
  return Boolean(x);
}

class Unanswered extends Error {}

/** Python's json also reads NaN, Infinity and -Infinity. Outside strings, each such token becomes `1 `: like it, a
 * truthy non-string, and the space keeps a token glued to what follows ("NaN1") as invalid as Python found it. */
function pythonConstants(raw: string): string {
  return raw.replace(/"(?:[^"\\]|\\.)*"|(?<![-\w.])(?:-Infinity|Infinity|NaN)/g, (m) => (m.startsWith('"') ? m : "1 "));
}

/** The "message" of a POST body, as `(json.loads(raw) or {}).get("message") or ""` read it. */
function messageOf(body: Uint8Array): string {
  let raw: string;
  try {
    raw = body.length ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body) : "{}";
  } catch {
    throw new Unanswered("the body is not UTF-8");
  }
  let doc: unknown;
  try {
    doc = JSON.parse(pythonConstants(raw));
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

/** One request. A body Python's handler raised on gets no answer at all: the socket is closed with nothing written,
 * as http.server closed it (a client reads "empty reply", not an HTTP status). */
function handle(req: IncomingMessage, res: ServerResponse, body: Uint8Array): void {
  if (req.method === "GET") {
    // The target as sent (Python's self.path); http.server (3.11.4 and later) folds a leading run of slashes into
    // one, so //healthz is the health check.
    let target = req.url ?? "";
    if (target.startsWith("//")) target = "/" + target.replace(/^\/+/, "");
    send(res, target === "/healthz" ? 200 : 404, target === "/healthz" ? { status: "ok" } : { error: "not found" });
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(501, { "Content-Length": "0" });
    res.end();
    return;
  }
  let message: string;
  try {
    message = messageOf(body);
  } catch (e) {
    if (!(e instanceof Unanswered)) throw e;
    req.socket.destroy();
    return;
  }
  let [status, domain, answer, data] = OUT_OF_SCOPE;
  for (const [pattern, st, dom, text, payload] of ANSWERS) {
    if (pattern.test(message)) {
      [status, domain, answer, data] = [st, dom, text, payload];
      break;
    }
  }
  send(res, status, { message: answer, domain, data });
}

/** int(text), as Python reads a base-10 int: surrounding whitespace, a sign, digits of any script with single
 * underscores between them. NaN when Python would raise ValueError. */
function pyInt(text: string): number {
  const t = text.trim();
  if (!/^[+-]?\p{Nd}+(?:_\p{Nd}+)*$/u.test(t)) return Number.NaN;
  let n = 0;
  for (const ch of t.replace(/^[+-]/, "").replaceAll("_", "")) {
    // A digit's value: its distance from the zero that starts its run of decimal digits (every run starts at 0).
    let cp = ch.codePointAt(0) as number;
    const at = cp;
    while (/\p{Nd}/u.test(String.fromCodePoint(cp - 1))) cp -= 1;
    n = n * 10 + ((at - cp) % 10);
  }
  return t.startsWith("-") ? -n : n;
}

const arg = process.argv[2];
const port = arg === undefined ? 18731 : pyInt(arg);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  process.stderr.write(`server.ts: not a port: ${arg}\n`);
  process.exit(1);
}
createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => handle(req, res, Buffer.concat(chunks)));
}).listen(port, "127.0.0.1");
