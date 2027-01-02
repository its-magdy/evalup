// The fake-app core (stage 6, docs/stage-6-plan.md §2, 0.3): one HTTP server on node:net that answers as Python's
// http.server.BaseHTTPRequestHandler did, byte for byte, so a test ported from Python sees the same wire.
//
// What it keeps from BaseHTTPRequestHandler (CPython 3.11, the dev pin):
//   - the request line and headers as parse_request and http.client.parse_headers read them: iso-8859-1, at most
//     100 header lines, names exactly as sent, a folded line joined as email's compat32 policy joins it;
//   - `dict(self.headers)` for a repeated header (`headerDict`): one key per spelling, in first-seen order, each
//     holding the FIRST value sent under that name in any case;
//   - send_response's status line in the app's protocol version, with http.HTTPStatus's phrase, then `Server` and
//     `Date`, then the reply's own headers in order, then the blank line;
//   - HTTP/1.0 (close after one response: FakeApp, RawApp, StubApp) or HTTP/1.1 (keep-alive unless the request
//     says `Connection: close` or is HTTP/1.0: the quickstart's HelpdeskApp);
//   - send_error's answer to an unknown method (501) or a malformed request (400);
//   - a `null` status drops the connection without a byte, which a client reads as RemoteDisconnected;
//   - a handler that throws drops the connection, as socketserver's handle_error did after printing.
//
// Unlike a thread per request, a handler here is a function that may be async: a slow responder awaits Bun.sleep
// and never blocks the process. That is also why a test with an app up must start its CLI with proc.run, never
// spawnSync (support/no-spawnsync.test.ts).
//
// FakeApp (the Python suite's _fx_runner.py), StubApp (test_sent_history) and RawApp (_fx_sse.py) are the thin
// wrappers below; support/helpdesk.ts has HelpdeskApp. A lane builds its file-local apps (StubJaeger, OrderApp, LicenceApp,
// ...) on `HttpApp` the same way.
import net from "node:net";
import { type JsonValue, PyDict, dumps, loads } from "../../scripts/_pyjson.ts";
import { pyIntFromStr } from "../../scripts/_pynum.ts";
import { split } from "../../scripts/_pystr.ts";

/** One header line as sent: the name's spelling kept, the value as email's compat32 parser returns it. */
export type Header = [name: string, value: string];

/** http.client.HTTPMessage as a handler reads it. */
export class RequestHeaders {
  readonly list: readonly Header[];
  constructor(list: Header[]) {
    this.list = list;
  }

  /** `headers.get(name)`: the first value under `name` in any case, or null. */
  get(name: string): string | null {
    const lower = name.toLowerCase();
    for (const [k, v] of this.list) if (k.toLowerCase() === lower) return v;
    return null;
  }

  /** `headers.get_all(name)`: every value under `name`, in order. */
  getAll(name: string): string[] {
    const lower = name.toLowerCase();
    return this.list.filter(([k]) => k.toLowerCase() === lower).map(([, v]) => v);
  }

  /** `dict(self.headers)`: one key per spelling sent, in first-seen order, each the first value of its name. */
  toDict(): PyDict<string> {
    const d = new PyDict<string>();
    for (const [k] of this.list) if (!d.has(k)) d.set(k, this.get(k) ?? "");
    return d;
  }
}

export interface Request {
  method: string;
  /** The path as sent (a leading `//...` reduced to one `/`, as 3.11.4+ does). */
  path: string;
  /** The request's own version: `HTTP/1.1`, `HTTP/1.0`, or `HTTP/0.9` for a two-word request line. */
  version: string;
  headers: RequestHeaders;
  /** The Content-Length bytes that followed the headers; empty when there was no Content-Length. */
  body: Uint8Array;
}

export type Body = string | Uint8Array | AsyncIterable<string | Uint8Array>;

/** What send_response/send_header/end_headers/wfile.write produced. `status: null` drops the connection. No
 * header is added for the handler: FakeApp and the others add Content-Type and Content-Length themselves, as the
 * Python handlers did. A Body given as an async iterable is written chunk by chunk, each as soon as it comes. */
export interface Reply {
  status: number | null;
  reason?: string;
  headers?: Header[];
  body?: Body;
}

export type Handler = (req: Request) => Reply | Promise<Reply>;

export interface AppOptions {
  /** The handler's protocol_version: "HTTP/1.0" (BaseHTTPRequestHandler's default) or "HTTP/1.1". */
  protocol?: "HTTP/1.0" | "HTTP/1.1";
  /** The methods with a `do_<METHOD>`; any other is answered 501. Default GET and POST. */
  methods?: readonly string[];
  host?: string;
  /** 0 (the default) binds a free port. */
  port?: number;
  /** BaseHTTPRequestHandler.version_string(). */
  serverVersion?: string;
}

/** http.HTTPStatus's phrases as CPython 3.11 has them (3.13 renamed 413, 414, 416 and 422). */
export const HTTP_PHRASES: ReadonlyMap<number, string> = new Map([
  [100, "Continue"], [101, "Switching Protocols"], [102, "Processing"], [103, "Early Hints"], [200, "OK"],
  [201, "Created"], [202, "Accepted"], [203, "Non-Authoritative Information"], [204, "No Content"],
  [205, "Reset Content"], [206, "Partial Content"], [207, "Multi-Status"], [208, "Already Reported"],
  [226, "IM Used"], [300, "Multiple Choices"], [301, "Moved Permanently"], [302, "Found"], [303, "See Other"],
  [304, "Not Modified"], [305, "Use Proxy"], [307, "Temporary Redirect"], [308, "Permanent Redirect"],
  [400, "Bad Request"], [401, "Unauthorized"], [402, "Payment Required"], [403, "Forbidden"], [404, "Not Found"],
  [405, "Method Not Allowed"], [406, "Not Acceptable"], [407, "Proxy Authentication Required"],
  [408, "Request Timeout"], [409, "Conflict"], [410, "Gone"], [411, "Length Required"],
  [412, "Precondition Failed"], [413, "Request Entity Too Large"], [414, "Request-URI Too Long"],
  [415, "Unsupported Media Type"], [416, "Requested Range Not Satisfiable"], [417, "Expectation Failed"],
  [418, "I'm a Teapot"], [421, "Misdirected Request"], [422, "Unprocessable Entity"], [423, "Locked"],
  [424, "Failed Dependency"], [425, "Too Early"], [426, "Upgrade Required"], [428, "Precondition Required"],
  [429, "Too Many Requests"], [431, "Request Header Fields Too Large"],
  [451, "Unavailable For Legal Reasons"], [500, "Internal Server Error"], [501, "Not Implemented"],
  [502, "Bad Gateway"], [503, "Service Unavailable"], [504, "Gateway Timeout"],
  [505, "HTTP Version Not Supported"], [506, "Variant Also Negotiates"], [507, "Insufficient Storage"],
  [508, "Loop Detected"], [510, "Not Extended"], [511, "Network Authentication Required"],
]);

/** The long messages send_error puts in its page, for the codes this core sends itself. */
const EXPLAIN: ReadonlyMap<number, string> = new Map([
  [400, "Bad request syntax or unsupported method"],
  [414, "URI is too long"],
  [431, "The server is unwilling to process the request because its header fields are too large"],
  [501, "Server does not support this operation"],
  [505, "Cannot fulfill request"],
]);

/** html.escape(s, quote=False), as http.server's send_error calls it. */
const escapeText = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
/** http.server.DEFAULT_ERROR_MESSAGE as CPython 3.11 has it (3.13 added a <style> block). */
const ERROR_PAGE = (code: number, message: string, explain: string): string =>
  '<!DOCTYPE HTML>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n' +
  "        <title>Error response</title>\n    </head>\n    <body>\n        <h1>Error response</h1>\n" +
  `        <p>Error code: ${code}</p>\n        <p>Message: ${message}.</p>\n` +
  `        <p>Error code explanation: ${code} - ${explain}.</p>\n    </body>\n</html>\n`;

const latin1 = (s: string): Buffer => Buffer.from(s, "latin1");

/** Python's `%r` of a str, for send_error's messages (ASCII request lines only need the quote choice). */
function reprStr(s: string): string {
  if (s.includes("'") && !s.includes('"')) return `"${s}"`;
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** A buffered reader over one socket: what `self.rfile` was. */
class SocketReader {
  private buf = Buffer.alloc(0);
  private ended = false;
  private wake: (() => void) | null = null;
  constructor(sock: net.Socket) {
    sock.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.notify();
    });
    const end = (): void => {
      this.ended = true;
      this.notify();
    };
    sock.on("end", end);
    sock.on("close", end);
    sock.on("error", end);
  }

  private notify(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  private more(): Promise<void> {
    return new Promise((resolve) => (this.wake = resolve));
  }

  /** rfile.readline(limit): up to and including b"\n", at most `limit` bytes; b"" at the end. */
  async readline(limit: number): Promise<Buffer> {
    for (;;) {
      const nl = this.buf.indexOf(0x0a);
      if (nl >= 0 && nl < limit) return this.take(nl + 1);
      if (this.buf.length >= limit) return this.take(limit);
      if (this.ended) return this.take(this.buf.length);
      await this.more();
    }
  }

  /** rfile.read(n): n bytes, or fewer at the end. */
  async read(n: number): Promise<Buffer> {
    while (this.buf.length < n && !this.ended) await this.more();
    return this.take(Math.min(n, this.buf.length));
  }

  private take(n: number): Buffer {
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return Buffer.from(out);
  }
}

class BadRequest extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** Python's `version_number >= (1, 1)` on a parsed `HTTP/x.y`; throws BadRequest the way parse_request does. */
function parseVersion(version: string): [number, number] {
  const bad = (): never => {
    throw new BadRequest(400, `Bad request version (${reprStr(version)})`);
  };
  if (!version.startsWith("HTTP/")) bad();
  const parts = version.slice(5).split(".");
  if (parts.length !== 2) bad();
  for (const p of parts) if (!/^[0-9]+$/.test(p) || p.length > 10) bad();
  return [Number(parts[0]), Number(parts[1])];
}

/** A fake app's server. `await new HttpApp(handler, opts).start()`; `close()` in the test's clean-up. */
export class HttpApp {
  readonly protocol: "HTTP/1.0" | "HTTP/1.1";
  private readonly handler: Handler;
  private readonly methods: ReadonlySet<string>;
  private readonly host: string;
  private readonly wantPort: number;
  private readonly serverVersion: string;
  private readonly server: net.Server;
  private readonly sockets = new Set<net.Socket>();
  /** Errors a handler threw (each dropped its connection). */
  readonly errors: unknown[] = [];

  constructor(handler: Handler, opts: AppOptions = {}) {
    this.handler = handler;
    this.protocol = opts.protocol ?? "HTTP/1.0";
    this.methods = new Set(opts.methods ?? ["GET", "POST"]);
    this.host = opts.host ?? "127.0.0.1";
    this.wantPort = opts.port ?? 0;
    this.serverVersion = opts.serverVersion ?? "BaseHTTP/0.6 Python/3.11";
    this.server = net.createServer((sock) => void this.serve(sock));
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.wantPort, this.host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    liveApps.add(this);
    return this;
  }

  get port(): number {
    const a = this.server.address();
    if (a === null || typeof a === "string") throw new Error("the app is not listening");
    return a.port;
  }

  /** `http://127.0.0.1:<port>`, as the Python fakes' base_url. */
  get baseUrl(): string {
    return `http://${this.host}:${this.port}`;
  }

  /** server.shutdown() + server_close(): stop listening. Open connections are cut too, so a slow handler left
   * running cannot outlive the test (plan §5, R8). */
  async close(): Promise<void> {
    liveApps.delete(this);
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    if (!this.server.listening) return;
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async serve(sock: net.Socket): Promise<void> {
    this.sockets.add(sock);
    sock.on("close", () => this.sockets.delete(sock));
    sock.on("error", () => undefined);
    const rfile = new SocketReader(sock);
    try {
      let close = true;
      do close = await this.handleOne(sock, rfile);
      while (!close && !sock.destroyed);
    } catch (err) {
      this.errors.push(err);
    }
    // socketserver's shutdown_request: shutdown(SHUT_WR), then close.
    if (!sock.destroyed) sock.end(() => sock.destroy());
  }

  private write(sock: net.Socket, data: Uint8Array): Promise<void> {
    if (sock.destroyed || data.length === 0) return Promise.resolve();
    return new Promise((resolve) => sock.write(data, () => resolve()));
  }

  private head(status: number, reason: string | undefined): string {
    return `${this.protocol} ${status} ${reason ?? HTTP_PHRASES.get(status) ?? ""}\r\n` +
      `Server: ${this.serverVersion}\r\nDate: ${new Date().toUTCString()}\r\n`;
  }

  /** One handle_one_request(). Resolves to close_connection. */
  private async handleOne(sock: net.Socket, rfile: SocketReader): Promise<boolean> {
    const raw = await rfile.readline(65537);
    if (raw.length === 0) return true;
    let close = true;
    let version = "HTTP/0.9";
    let method = "";
    const sendError = async (code: number, message: string, explain?: string): Promise<boolean> => {
      const page = Buffer.from(ERROR_PAGE(code, escapeText(message),
        escapeText(explain ?? EXPLAIN.get(code) ?? "???")), "utf8");
      const head = version === "HTTP/0.9" ? "" : this.head(code, message) + "Connection: close\r\n" +
        `Content-Type: text/html;charset=utf-8\r\nContent-Length: ${page.length}\r\n\r\n`;
      await this.write(sock, latin1(head));
      if (method !== "HEAD") await this.write(sock, page);
      return true;
    };
    if (raw.length > 65536) {
      // handle_one_request sets request_version = '' first, so the 414 has its status line and headers.
      version = "";
      return sendError(414, "Request-URI Too Long");
    }
    const line = raw.toString("latin1").replace(/[\r\n]+$/, "");
    const words = split(line);
    if (words.length === 0) return true;
    try {
      if (words.length >= 3) {
        const v = words[words.length - 1] ?? "";
        const [major, minor] = parseVersion(v);
        if ((major > 1 || (major === 1 && minor >= 1)) && this.protocol >= "HTTP/1.1") close = false;
        if (major >= 2) throw new BadRequest(505, `Invalid HTTP version (${v.slice(5)})`);
        version = v;
      }
      if (words.length < 2 || words.length > 3) throw new BadRequest(400, `Bad request syntax (${reprStr(line)})`);
      const command = words[0] ?? "";
      if (words.length === 2) {
        close = true;
        if (command !== "GET") throw new BadRequest(400, `Bad HTTP/0.9 request type (${reprStr(command)})`);
      }
      method = command;
    } catch (err) {
      if (err instanceof BadRequest) return sendError(err.code, err.message);
      throw err;
    }
    let path = words[1] ?? "";
    if (path.startsWith("//")) path = "/" + path.replace(/^\/+/, "");
    // http.client._read_headers: the blank line counts toward the 100, and parse_request passes str(err) as explain.
    const lines: string[] = [];
    for (;;) {
      const h = await rfile.readline(65537);
      if (h.length > 65536) return sendError(431, "Line too long", "got more than 65536 bytes when reading header line");
      const text = h.toString("latin1");
      const blank = text === "\r\n" || text === "\n" || text === "";
      if (lines.length + 1 > 100) return sendError(431, "Too many headers", "got more than 100 headers");
      if (blank) break;
      lines.push(text);
    }
    const headers = new RequestHeaders(parseHeaderLines(lines));
    const conntype = (headers.get("Connection") ?? "").toLowerCase();
    if (conntype === "close") close = true;
    else if (conntype === "keep-alive" && this.protocol >= "HTTP/1.1") close = false;
    // handle_expect_100: send_response_only(100) and end_headers(), before the method is looked up.
    const expectHdr = (headers.get("Expect") ?? "").toLowerCase();
    if (expectHdr === "100-continue" && this.protocol >= "HTTP/1.1" && version >= "HTTP/1.1") {
      await this.write(sock, latin1(`${this.protocol} 100 Continue\r\n\r\n`));
    }
    if (!this.methods.has(method)) {
      await sendError(501, `Unsupported method (${reprStr(method)})`);
      return true;
    }
    // Every handler of the suite read Content-Length bytes and nothing else.
    // `int(self.headers.get("Content-Length") or 0)`: a value int() refuses throws, which drops the connection.
    const cl = headers.get("Content-Length");
    const length = cl === null || cl === "" ? 0 : Number(pyIntFromStr(cl));
    const body = length > 0 ? await rfile.read(length) : new Uint8Array(0);
    const reply = await this.handler({ method, path, version, headers, body });
    if (reply.status === null) return true;
    let head = version === "HTTP/0.9" ? "" : this.head(reply.status, reply.reason);
    for (const [k, v] of reply.headers ?? []) {
      if (version !== "HTTP/0.9") head += `${k}: ${v}\r\n`;
      if (k.toLowerCase() === "connection") {
        if (v.toLowerCase() === "close") close = true;
        else if (v.toLowerCase() === "keep-alive") close = false;
      }
    }
    if (version !== "HTTP/0.9") head += "\r\n";
    await this.write(sock, latin1(head));
    const b = reply.body;
    if (typeof b === "string") await this.write(sock, Buffer.from(b, "utf8"));
    else if (b instanceof Uint8Array) await this.write(sock, b);
    else if (b !== undefined) {
      for await (const chunk of b) {
        await this.write(sock, typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      }
    }
    return close;
  }
}

/** email's compat32 header parse: `Name: value`, the value left-stripped of spaces and tabs, a continuation line
 * (one starting with a space or a tab) appended raw, and the trailing line break removed. A line with no colon is
 * a defect email drops. */
export function parseHeaderLines(lines: string[]): Header[] {
  const out: Header[] = [];
  let cur: [string, string] | null = null;
  const flush = (): void => {
    if (cur !== null) out.push([cur[0], cur[1].replace(/[\r\n]+$/, "")]);
    cur = null;
  };
  for (const line of lines) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && cur !== null) {
      cur[1] += line;
      continue;
    }
    flush();
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    cur = [line.slice(0, colon), line.slice(colon + 1).replace(/^[ \t]+/, "")];
  }
  flush();
  return out;
}

const liveApps = new Set<HttpApp>();

/** Close every app still listening (support/proc.ts's useCleanups does not know about apps: the fixtures close
 * their own; this is the safety net a `describe` may add to its afterEach). */
export async function closeAllApps(): Promise<void> {
  await Promise.all([...liveApps].map((a) => a.close()));
}

/** A responder's headers: a Python dict (a PyDict or a plain object) or a list of pairs for a repeated name (the
 * MultiHeaders of test_multi_turn). */
export type HeadersLike = PyDict<string> | Record<string, string> | Header[] | null | undefined;

export function headerPairs(h: HeadersLike): Header[] {
  if (h === null || h === undefined) return [];
  if (Array.isArray(h)) return h;
  if (h instanceof PyDict) return [...h].map(([k, v]) => [k, v]);
  return Object.entries(h);
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/** A FakeApp call, as the Python list held it. */
export interface Call {
  path: string;
  body: JsonValue;
  headers: PyDict<string>;
}

/** (status, payload, headers): status null drops the connection. */
export type FakeReply = readonly [status: number | null, payload?: unknown, headers?: HeadersLike];
export type Responder = (path: string, body: JsonValue, headers: PyDict<string>) => FakeReply | Promise<FakeReply>;

/** tests/_fx_runner.py's FakeApp: HTTP/1.0, a JSON body parsed (a body that is not JSON, or not UTF-8, reads as
 * `{}`), the payload written with json.dumps's separators, Content-Type before the responder's headers and
 * Content-Length after them. Every request is recorded in `calls` before the responder runs. */
export class FakeApp {
  readonly calls: Call[] = [];
  readonly http: HttpApp;

  private constructor(responder: Responder, opts: AppOptions) {
    this.http = new HttpApp(async (req) => {
      let body: JsonValue = new PyDict();
      if (req.body.length > 0) {
        try {
          body = loads(STRICT_UTF8.decode(req.body));
        } catch {
          body = new PyDict();
        }
      }
      const headers = req.headers.toDict();
      this.calls.push({ path: req.path, body, headers });
      const [status, payload, extra] = await responder(req.path, body, headers);
      if (status === null) return { status: null };
      const data = Buffer.from(dumps(payload ?? null), "utf8");
      return {
        status,
        headers: [["Content-Type", "application/json"], ...headerPairs(extra),
          ["Content-Length", String(data.length)]],
        body: data,
      };
    }, opts);
  }

  static async start(responder: Responder, opts: AppOptions = {}): Promise<FakeApp> {
    const app = new FakeApp(responder, opts);
    await app.http.start();
    return app;
  }

  get baseUrl(): string {
    return this.http.baseUrl;
  }

  close(): Promise<void> {
    return this.http.close();
  }
}

/** tests/_fx_sse.py's RawApp: the responder gets the path and returns (status, content type, text); `calls` holds
 * each request's parsed JSON body ({} when empty). A body that is not JSON makes the handler throw, which drops the
 * connection, as the Python handler's exception did. */
export class RawApp {
  readonly calls: JsonValue[] = [];
  readonly http: HttpApp;

  private constructor(responder: (path: string) => readonly [number, string, string] | Promise<readonly [number, string, string]>,
    opts: AppOptions) {
    this.http = new HttpApp(async (req) => {
      this.calls.push(req.body.length > 0 ? loads(STRICT_UTF8.decode(req.body)) : new PyDict());
      const [status, contentType, text] = await responder(req.path);
      const data = Buffer.from(text, "utf8");
      return { status, headers: [["Content-Type", contentType], ["Content-Length", String(data.length)]], body: data };
    }, opts);
  }

  static async start(responder: (path: string) => readonly [number, string, string] | Promise<readonly [number, string, string]>,
    opts: AppOptions = {}): Promise<RawApp> {
    const app = new RawApp(responder, opts);
    await app.http.start();
    return app;
  }

  get baseUrl(): string {
    return this.http.baseUrl;
  }

  close(): Promise<void> {
    return this.http.close();
  }
}

/** test_sent_history's StubApp: the responder gets (path, body) and returns (status, content type, payload); a
 * payload that is not a string is written with json.dumps. `calls` leaves out the health check's `/`. */
export class StubApp {
  readonly allCalls: { path: string; body: JsonValue }[] = [];
  readonly http: HttpApp;

  private constructor(responder: (path: string, body: JsonValue) =>
    readonly [number, string, unknown] | Promise<readonly [number, string, unknown]>, opts: AppOptions) {
    this.http = new HttpApp(async (req) => {
      const body: JsonValue = req.body.length > 0 ? loads(STRICT_UTF8.decode(req.body)) : new PyDict();
      this.allCalls.push({ path: req.path, body });
      const [status, contentType, payload] = await responder(req.path, body);
      const data = Buffer.from(typeof payload === "string" ? payload : dumps(payload), "utf8");
      return { status, headers: [["Content-Type", contentType], ["Content-Length", String(data.length)]], body: data };
    }, opts);
  }

  static async start(responder: (path: string, body: JsonValue) =>
    readonly [number, string, unknown] | Promise<readonly [number, string, unknown]>, opts: AppOptions = {}): Promise<StubApp> {
    const app = new StubApp(responder, opts);
    await app.http.start();
    return app;
  }

  get calls(): { path: string; body: JsonValue }[] {
    return this.allCalls.filter((c) => c.path !== "/");
  }

  get baseUrl(): string {
    return this.http.baseUrl;
  }

  close(): Promise<void> {
    return this.http.close();
  }
}
