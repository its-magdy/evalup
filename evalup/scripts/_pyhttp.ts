// _pyhttp.ts -- what `urllib.request.urlopen` and `http.client` do for evalup, on node:net / node:tls.
//
// A shared module of the TypeScript port (stage 3, lane B), with no .py twin: run_cases.send_http and
// _jaeger.fetch call CPython 3.11's urllib, and this file is that urllib, ported from the 3.11.18 sources, in the
// parts evalup reaches. Bun's node:http is not used (decided 2026-12-10): its llhttp parser is strict where
// http.client is lenient, and twelve malformed replies changed the outcome kind (a Python 200 became an infra
// error), which changes scoring. So the response reader here is http.client's own, line for line.
//
// Sections, each in its Python module's order:
//   1. Exceptions: the classes urllib, http.client and socket raise, so callers can keep Python's except-chains.
//   2. urllib.parse: urlsplit, urlparse, urlunsplit, urlunparse, urljoin, quote, unquote and the _split* helpers.
//   3. The socket: socket.create_connection, SSLContext.wrap_socket and the buffered `makefile("rb")` reader,
//      with Python's timeouts (per operation on connect, the handshake and each read; one total deadline per
//      sendall). Python has nothing over them all, so a server that sends a byte now and then holds a call open
//      for ever: `CallLimits` (no Python twin, #305) adds one deadline and one size for the whole call.
//   4. http.client: the email.feedparser header rules (compat32), HTTPMessage, HTTPResponse (the reader),
//      HTTPConnection / HTTPSConnection (the request writer, and the CONNECT tunnel).
//   5. urllib.request: Request, the proxy environment, and the default opener's handlers (ProxyHandler,
//      HTTP(S)Handler, HTTPRedirectHandler with 3.11's rules but only within one origin, HTTPErrorProcessor,
//      HTTPDefaultErrorHandler, UnknownHandler), then urlopen.
//
// Every network function is async (Bun has no blocking socket); names, order and control flow are otherwise
// Python's. Allowed differences (docs/ts-port-handoff.md §4): the User-Agent is `evalup/<version>` (item 4), and
// library text inside a message (DNS, TLS, an errno this module has no strerror for) is Bun's (item 3). Not
// ported, and named where they would be: macOS / Windows system proxy settings (urllib reads them only when no
// *_proxy variable is set), FileHandler, FTPHandler and DataHandler (no evalup URL reaches them: run_cases
// allow-lists http(s), _jaeger refuses any other scheme, and a redirect stays on its request's scheme), IDNA
// encoding of a non-ASCII host name.
import dns from "node:dns";
import net from "node:net";
import { Duplex } from "node:stream";
import { constants as osConstants } from "node:os";
import tls from "node:tls";
import { HARNESS_VERSION, monotonic, osErrorStr } from "./_common.ts";
import { PyValueError } from "./_pyjson.ts";
import {
  BrokenPipeError,
  ConnectionAbortedError,
  ConnectionError,
  ConnectionRefusedError,
  ConnectionResetError,
  PyOSError,
  PyUnicodeError,
  TimeoutError,
} from "./_pyexc.ts";
import { PyOverflowError, pyIntFromStr } from "./_pynum.ts";
import { PyUnicodeEncodeError, isDigit, lower, pyRepr, split, strip, titleChar, utf8Decode, utf8Encode } from "./_pystr.ts";

const DARWIN = process.platform === "darwin";

// ---------------------------------------------------------------------------------------------------------------
// 1. Exceptions. `name` is Python's type(exc).__name__ and `message` is str(exc), so run_cases'
// f"{type(exc).__name__}: {exc}" reads the same. Python's multiple inheritance has two cases here, each with a
// helper: RemoteDisconnected is a ConnectionResetError AND a BadStatusLine (isHTTPException), and
// SSLCertVerificationError is an SSLError AND a ValueError (isValueError).

// The built-in ones (OSError, ConnectionError and its four subclasses, TimeoutError, UnicodeError) live in _pyexc.ts
// and are re-exported here, where they were first defined.
export {
  BrokenPipeError,
  ConnectionAbortedError,
  ConnectionError,
  ConnectionRefusedError,
  ConnectionResetError,
  PyOSError,
  PyUnicodeError,
  TimeoutError,
};
/** socket.gaierror: a failed getaddrinfo. */
export class GaiError extends PyOSError {
  override name = "gaierror";
}
export class SSLError extends PyOSError {
  override name = "SSLError";
}
/** Also a ValueError in Python: see isValueError. */
export class SSLCertVerificationError extends SSLError {
  override name = "SSLCertVerificationError";
}

/** urllib.error.URLError: an OSError whose `reason` is the wrapped exception or a string. */
export class URLError extends PyOSError {
  override name = "URLError";
  reason: unknown;
  constructor(reason: unknown) {
    super(`<urlopen error ${reason instanceof Error ? reason.message : String(reason)}>`);
    this.reason = reason;
  }
}

/** urllib.error.HTTPError: a URLError that is also the response (code, headers, read()). */
export class HTTPError extends URLError {
  override name = "HTTPError";
  code: number;
  msg: string;
  hdrs: HTTPMessage;
  fp: HTTPResponse | null;
  url: string;
  constructor(url: string, code: number, msg: string, hdrs: HTTPMessage, fp: HTTPResponse | null) {
    super(msg);
    this.message = `HTTP Error ${code}: ${msg}`;
    this.url = url;
    this.code = code;
    this.msg = msg;
    this.hdrs = hdrs;
    this.fp = fp;
  }
  get headers(): HTTPMessage {
    return this.hdrs;
  }
  getcode(): number {
    return this.code;
  }
  /** addinfourl delegates read() to its fp; with no fp, an empty BytesIO. */
  async read(amt: number | null = null): Promise<Buffer> {
    return this.fp === null ? Buffer.alloc(0) : this.fp.read(amt);
  }
  close(): void {
    this.fp?.close();
  }
}

export class HTTPException extends Error {
  override name = "HTTPException";
}
export class InvalidURL extends HTTPException {
  override name = "InvalidURL";
}
export class UnknownProtocol extends HTTPException {
  override name = "UnknownProtocol";
  version: string;
  constructor(version: string) {
    super(version);
    this.version = version;
  }
}
/** str() is its repr: `IncompleteRead(3 bytes read, 7 more expected)`. */
export class IncompleteRead extends HTTPException {
  override name = "IncompleteRead";
  partial: Buffer;
  expected: bigint | null;
  constructor(partial: Buffer, expected: bigint | number | null = null) {
    const e = expected === null ? "" : `, ${BigInt(expected)} more expected`;
    super(`IncompleteRead(${partial.length} bytes read${e})`);
    this.partial = partial;
    this.expected = expected === null ? null : BigInt(expected);
  }
}
export class BadStatusLine extends HTTPException {
  override name = "BadStatusLine";
  line: string;
  constructor(line: string) {
    const text = line ? line : pyRepr(line);
    super(text);
    this.line = text;
  }
}
const MAXLINE = 65536;
const MAXHEADERS = 100;
// 3.11.18: at most this many interim (1xx Continue) responses before the final one; a larger body is read in
// chunks from this size up (_safe_read), not allocated whole.
const MAXINTERIMRESPONSES = 100;
const MIN_READ_BUF_SIZE = 1n << 20n;
export class LineTooLong extends HTTPException {
  override name = "LineTooLong";
  constructor(lineType: string) {
    super(`got more than ${MAXLINE} bytes when reading ${lineType}`);
  }
}
/** A ConnectionResetError and a BadStatusLine: "" as its line, str() its own message. */
export class RemoteDisconnected extends ConnectionResetError {
  override name = "RemoteDisconnected";
  line = "''";
}

/** isinstance(e, http.client.HTTPException), RemoteDisconnected included. */
export function isHTTPException(e: unknown): boolean {
  return e instanceof HTTPException || e instanceof RemoteDisconnected;
}
/** isinstance(e, ValueError), SSLCertVerificationError included. */
export function isValueError(e: unknown): boolean {
  return e instanceof PyValueError || e instanceof SSLCertVerificationError;
}

// errno -> the OSError subclass Python raises for it (PEP 3151).
const OS_ERROR_CLASS: Record<string, new (message: string, errno: number | null) => PyOSError> = {
  EPIPE: BrokenPipeError,
  ESHUTDOWN: BrokenPipeError,
  ECONNABORTED: ConnectionAbortedError,
  ECONNREFUSED: ConnectionRefusedError,
  ECONNRESET: ConnectionResetError,
  ETIMEDOUT: TimeoutError,
};

/** A Node/Bun socket error as the OSError Python would raise for the same errno. */
function osError(err: unknown): PyOSError {
  if (err instanceof PyOSError) return err;
  const code = errCode(err);
  const cls = code === undefined ? undefined : OS_ERROR_CLASS[code];
  return new (cls ?? PyOSError)(osErrorStr(err), errnoOf(code));
}

function errnoOf(code: string | undefined): number | null {
  const errno = code === undefined ? undefined : (osConstants.errno as Record<string, number | undefined>)[code];
  return errno === undefined ? null : errno;
}

/** The UnicodeEncodeError str.encode(codec) raises at the first run of characters it cannot encode. */
function encodeError(codec: "ascii" | "latin-1", s: string): PyUnicodeEncodeError | null {
  const limit = codec === "ascii" ? 0x80 : 0x100;
  const cps = Array.from(s);
  const start = cps.findIndex((c) => (c.codePointAt(0) ?? 0) >= limit);
  if (start === -1) return null;
  let end = start;
  while (end < cps.length && (cps[end]?.codePointAt(0) ?? 0) >= limit) end++;
  const range = codec === "ascii" ? "range(128)" : "range(256)";
  if (end - start === 1) {
    const cp = cps[start]?.codePointAt(0) ?? 0;
    const esc =
      cp < 0x100
        ? `\\x${cp.toString(16).padStart(2, "0")}`
        : cp < 0x10000
          ? `\\u${cp.toString(16).padStart(4, "0")}`
          : `\\U${cp.toString(16).padStart(8, "0")}`;
    return new PyUnicodeEncodeError(
      `'${codec}' codec can't encode character '${esc}' in position ${start}: ordinal not in ${range}`,
    );
  }
  return new PyUnicodeEncodeError(
    `'${codec}' codec can't encode characters in position ${start}-${end - 1}: ordinal not in ${range}`,
  );
}

/** str.encode("ascii") / str.encode("latin-1"): one byte per code point, or UnicodeEncodeError. */
function encodeNarrow(s: string, codec: "ascii" | "latin-1"): Buffer {
  const err = encodeError(codec, s);
  if (err !== null) throw err;
  return Buffer.from(s, "latin1");
}

// ---------------------------------------------------------------------------------------------------------------
// 2. urllib.parse (3.11.18; unchanged since 3.11.14).

const USES_RELATIVE = new Set([
  "", "ftp", "http", "gopher", "nntp", "imap", "wais", "file", "https", "shttp", "mms", "prospero", "rtsp",
  "rtsps", "rtspu", "sftp", "svn", "svn+ssh", "ws", "wss",
]);
const USES_NETLOC = new Set([
  "", "ftp", "http", "gopher", "nntp", "telnet", "imap", "wais", "file", "mms", "https", "shttp", "snews",
  "prospero", "rtsp", "rtsps", "rtspu", "rsync", "svn", "svn+ssh", "sftp", "nfs", "git", "git+ssh", "ws", "wss",
]);
const USES_PARAMS = new Set([
  "", "ftp", "hdl", "prospero", "http", "imap", "https", "shttp", "rtsp", "rtsps", "rtspu", "sip", "sips", "mms",
  "sftp", "tel",
]);
const SCHEME_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+-.";
const WHATWG_C0_CONTROL_OR_SPACE =
  "\x00\x01\x02\x03\x04\x05\x06\x07\x08\t\n\x0b\x0c\r\x0e\x0f\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1a\x1b" +
  "\x1c\x1d\x1e\x1f ";
const UNSAFE_URL_BYTES_TO_REMOVE = ["\t", "\r", "\n"];

const isAsciiStr = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
};
const isAsciiAlpha = (ch: string): boolean => (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");

/** str.partition / str.rpartition. */
function partition(s: string, sep: string): [string, string, string] {
  const i = s.indexOf(sep);
  return i === -1 ? [s, "", ""] : [s.slice(0, i), sep, s.slice(i + sep.length)];
}
function rpartition(s: string, sep: string): [string, string, string] {
  const i = s.lastIndexOf(sep);
  return i === -1 ? ["", "", s] : [s.slice(0, i), sep, s.slice(i + sep.length)];
}

/** urlsplit's result, with the netloc mixin's properties. */
export class SplitResult {
  scheme: string;
  netloc: string;
  path: string;
  query: string;
  fragment: string;
  constructor(scheme: string, netloc: string, path: string, query: string, fragment: string) {
    [this.scheme, this.netloc, this.path, this.query, this.fragment] = [scheme, netloc, path, query, fragment];
  }
  get username(): string | null {
    return this.userinfo()[0];
  }
  get password(): string | null {
    return this.userinfo()[1];
  }
  private userinfo(): [string | null, string | null] {
    const [userinfo, haveInfo] = rpartition(this.netloc, "@");
    if (!haveInfo) return [null, null];
    const [username, havePassword, password] = partition(userinfo, ":");
    return [username, havePassword ? password : null];
  }
  private hostinfo(): [string, string | null] {
    const hostinfo = rpartition(this.netloc, "@")[2];
    const [, haveOpenBr, bracketed] = partition(hostinfo, "[");
    let hostname: string;
    let port: string;
    if (haveOpenBr) {
      let rest: string;
      [hostname, , rest] = partition(bracketed, "]");
      port = partition(rest, ":")[2];
    } else {
      [hostname, , port] = partition(hostinfo, ":");
    }
    return [hostname, port ? port : null];
  }
  get hostname(): string | null {
    const hostname = this.hostinfo()[0];
    if (!hostname) return null;
    const [host, percent, zone] = partition(hostname, "%");
    return lower(host) + percent + zone;
  }
  /** .port: an int, None, or ValueError. */
  get port(): number | null {
    const port = this.hostinfo()[1];
    if (port === null) return null;
    if (!(isDigit(port) && isAsciiStr(port))) {
      throw new PyValueError(`Port could not be cast to integer value as ${pyRepr(port)}`);
    }
    const value = Number(port);
    if (!(value >= 0 && value <= 65535)) throw new PyValueError("Port out of range 0-65535");
    return value;
  }
  tuple(): [string, string, string, string, string] {
    return [this.scheme, this.netloc, this.path, this.query, this.fragment];
  }
}

export class ParseResult {
  scheme: string;
  netloc: string;
  path: string;
  params: string;
  query: string;
  fragment: string;
  constructor(scheme: string, netloc: string, path: string, params: string, query: string, fragment: string) {
    [this.scheme, this.netloc, this.path, this.params, this.query, this.fragment] = [
      scheme, netloc, path, params, query, fragment,
    ];
  }
  tuple(): [string, string, string, string, string, string] {
    return [this.scheme, this.netloc, this.path, this.params, this.query, this.fragment];
  }
}

/** urlparse(url, scheme='', allow_fragments=True). */
export function urlparse(url: string, scheme = "", allowFragments = true): ParseResult {
  const s = urlsplit(url, scheme, allowFragments);
  let path = s.path;
  let params: string;
  if (USES_PARAMS.has(s.scheme) && path.includes(";")) [path, params] = splitparams(path);
  else params = "";
  return new ParseResult(s.scheme, s.netloc, path, params, s.query, s.fragment);
}

function splitparams(url: string): [string, string] {
  let i: number;
  if (url.includes("/")) {
    i = url.indexOf(";", url.lastIndexOf("/"));
    if (i < 0) return [url, ""];
  } else {
    i = url.indexOf(";");
  }
  return [url.slice(0, i), url.slice(i + 1)];
}

function splitnetloc(url: string, start = 0): [string, string] {
  let delim = url.length;
  for (const c of "/?#") {
    const wdelim = url.indexOf(c, start);
    if (wdelim >= 0) delim = Math.min(delim, wdelim);
  }
  return [url.slice(start, delim), url.slice(delim)];
}

function checknetloc(netloc: string): void {
  if (!netloc || isAsciiStr(netloc)) return;
  // Characters like U+2100 that expand to 'a/c' under NFKC (IDNA's normalization). ICU's tables here (§4.5).
  const n = netloc.replaceAll("@", "").replaceAll(":", "").replaceAll("#", "").replaceAll("?", "");
  const netloc2 = n.normalize("NFKC");
  if (n === netloc2) return;
  for (const c of "/?#@:") {
    if (netloc2.includes(c)) {
      throw new PyValueError(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
    }
  }
}

function checkBracketedNetloc(netloc: string): void {
  const hostnameAndPort = rpartition(netloc, "@")[2];
  const [beforeBracket, haveOpenBr, bracketed] = partition(hostnameAndPort, "[");
  let hostname: string;
  if (haveOpenBr) {
    if (beforeBracket) throw new PyValueError("Invalid IPv6 URL");
    let port: string;
    [hostname, , port] = partition(bracketed, "]");
    if (port && !port.startsWith(":")) throw new PyValueError("Invalid IPv6 URL");
  } else {
    hostname = partition(hostnameAndPort, ":")[0];
  }
  checkBracketedHost(hostname);
}

function checkBracketedHost(hostname: string): void {
  if (hostname.startsWith("v")) {
    // re.match(r"\Av[a-fA-F0-9]+\..+\Z", hostname)
    let i = 1;
    while (i < hostname.length && isHex(hostname[i] ?? "")) i++;
    const ok = i > 1 && hostname[i] === "." && i + 1 < hostname.length && !hostname.slice(i + 1).includes("\n");
    if (!ok) throw new PyValueError("IPvFuture address is invalid");
  } else {
    if (ipAddressVersion(hostname) === 4) throw new PyValueError("An IPv4 address cannot be in brackets");
  }
}

const isHex = (c: string): boolean => (c >= "0" && c <= "9") || (c >= "a" && c <= "f") || (c >= "A" && c <= "F");
const isAsciiDigits = (s: string): boolean => s.length > 0 && [...s].every((c) => c >= "0" && c <= "9");

/** ipaddress.ip_address(address)'s version, or its ValueError. */
function ipAddressVersion(address: string): 4 | 6 {
  if (isIPv4(address)) return 4;
  if (isIPv6(address)) return 6;
  throw new PyValueError(`${pyRepr(address)} does not appear to be an IPv4 or IPv6 address`);
}

function isIPv4(address: string): boolean {
  if (!address || address.includes("/")) return false;
  const octets = address.split(".");
  if (octets.length !== 4) return false;
  for (const octet of octets) {
    if (!isAsciiDigits(octet) || octet.length > 3) return false;
    if (octet !== "0" && octet[0] === "0") return false;
    if (Number(octet) > 255) return false;
  }
  return true;
}

function isIPv6(address: string): boolean {
  if (!address || address.includes("/")) return false;
  const [addr, sep, scopeId] = partition(address, "%");
  if (sep && (!scopeId || scopeId.includes("%"))) return false;
  if (!addr) return false;
  const parts = addr.split(":");
  if (parts.length < 3) return false;
  if ((parts[parts.length - 1] ?? "").includes(".")) {
    if (!isIPv4(parts.pop() ?? "")) return false;
    parts.push("0", "0");
  }
  if (parts.length > 9) return false;
  let skipIndex: number | null = null;
  for (let i = 1; i < parts.length - 1; i++) {
    if (!parts[i]) {
      if (skipIndex !== null) return false;
      skipIndex = i;
    }
  }
  let hi: number;
  let lo: number;
  if (skipIndex !== null) {
    hi = skipIndex;
    lo = parts.length - skipIndex - 1;
    if (!parts[0]) {
      hi -= 1;
      if (hi) return false;
    }
    if (!parts[parts.length - 1]) {
      lo -= 1;
      if (lo) return false;
    }
    if (8 - (hi + lo) < 1) return false;
  } else {
    if (parts.length !== 8 || !parts[0] || !parts[parts.length - 1]) return false;
    hi = parts.length;
    lo = 0;
  }
  const hextets = [...parts.slice(0, hi), ...(lo ? parts.slice(parts.length - lo) : [])];
  return hextets.every((h) => h.length > 0 && h.length <= 4 && [...h].every(isHex));
}

/** urlsplit(url, scheme='', allow_fragments=True). */
export function urlsplit(url: string, scheme = "", allowFragments = true): SplitResult {
  url = lstripChars(url, WHATWG_C0_CONTROL_OR_SPACE);
  scheme = strip(scheme, WHATWG_C0_CONTROL_OR_SPACE);
  for (const b of UNSAFE_URL_BYTES_TO_REMOVE) {
    url = url.replaceAll(b, "");
    scheme = scheme.replaceAll(b, "");
  }
  let netloc = "";
  let query = "";
  let fragment = "";
  const i = url.indexOf(":");
  if (i > 0 && isAsciiAlpha(url[0] ?? "")) {
    let all = true;
    for (const c of url.slice(0, i)) {
      if (!SCHEME_CHARS.includes(c)) {
        all = false;
        break;
      }
    }
    if (all) [scheme, url] = [url.slice(0, i).toLowerCase(), url.slice(i + 1)];
  }
  if (url.slice(0, 2) === "//") {
    [netloc, url] = splitnetloc(url, 2);
    if ((netloc.includes("[") && !netloc.includes("]")) || (netloc.includes("]") && !netloc.includes("["))) {
      throw new PyValueError("Invalid IPv6 URL");
    }
    if (netloc.includes("[") && netloc.includes("]")) checkBracketedNetloc(netloc);
  }
  if (allowFragments && url.includes("#")) [url, fragment] = splitOnce(url, "#");
  if (url.includes("?")) [url, query] = splitOnce(url, "?");
  checknetloc(netloc);
  return new SplitResult(scheme, netloc, url, query, fragment);
}

function lstripChars(s: string, chars: string): string {
  let i = 0;
  while (i < s.length && chars.includes(s[i] ?? "")) i++;
  return s.slice(i);
}
function splitOnce(s: string, sep: string): [string, string] {
  const i = s.indexOf(sep);
  return [s.slice(0, i), s.slice(i + sep.length)];
}

/** urlunparse(components). */
export function urlunparse(c: [string, string, string, string, string, string]): string {
  let [scheme, netloc, url, params, query, fragment] = c;
  if (params) url = `${url};${params}`;
  return urlunsplit([scheme, netloc, url, query, fragment]);
}

/** urlunsplit(components). */
export function urlunsplit(c: [string, string, string, string, string]): string {
  let [scheme, netloc, url, query, fragment] = c;
  if (netloc || (scheme && USES_NETLOC.has(scheme)) || url.slice(0, 2) === "//") {
    if (url && url.slice(0, 1) !== "/") url = "/" + url;
    url = "//" + (netloc || "") + url;
  }
  if (scheme) url = scheme + ":" + url;
  if (query) url = url + "?" + query;
  if (fragment) url = url + "#" + fragment;
  return url;
}

/** urljoin(base, url, allow_fragments=True). */
export function urljoin(base: string, url: string, allowFragments = true): string {
  if (!base) return url;
  if (!url) return base;
  const b = urlparse(base, "", allowFragments);
  const u = urlparse(url, b.scheme, allowFragments);
  const scheme = u.scheme;
  let { netloc, path, params, query } = u;
  const fragment = u.fragment;
  if (scheme !== b.scheme || !USES_RELATIVE.has(scheme)) return url;
  if (USES_NETLOC.has(scheme)) {
    if (netloc) return urlunparse([scheme, netloc, path, params, query, fragment]);
    netloc = b.netloc;
  }
  if (!path && !params) {
    path = b.path;
    params = b.params;
    if (!query) query = b.query;
    return urlunparse([scheme, netloc, path, params, query, fragment]);
  }
  const baseParts = b.path.split("/");
  if (baseParts[baseParts.length - 1] !== "") baseParts.pop();
  let segments: string[];
  if (path.slice(0, 1) === "/") {
    segments = path.split("/");
  } else {
    segments = [...baseParts, ...path.split("/")];
    // segments[1:-1] = filter(None, segments[1:-1])
    if (segments.length > 2) {
      segments = [segments[0] ?? "", ...segments.slice(1, -1).filter((s) => s), segments[segments.length - 1] ?? ""];
    }
  }
  const resolved: string[] = [];
  for (const seg of segments) {
    if (seg === "..") resolved.pop();
    else if (seg === ".") continue;
    else resolved.push(seg);
  }
  const last = segments[segments.length - 1];
  if (last === "." || last === "..") resolved.push("");
  return urlunparse([scheme, netloc, resolved.join("/") || "/", params, query, fragment]);
}

const HEXDIG = "0123456789ABCDEFabcdef";

/** unquote_to_bytes(string): "%xx" (two hex digits) is the byte; any other "%" stays. */
function unquoteToBytes(s: string): Buffer {
  if (!s) return Buffer.alloc(0);
  const bytes = Buffer.from(utf8Encode(s));
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0;
    const hex = String.fromCharCode(bytes[i + 1] ?? 0x20, bytes[i + 2] ?? 0x20);
    if (b === 0x25 && i + 2 < bytes.length && HEXDIG.includes(hex[0] ?? " ") && HEXDIG.includes(hex[1] ?? " ")) {
      out.push(parseInt(hex, 16));
      i += 2;
    } else {
      out.push(b);
    }
  }
  return Buffer.from(out);
}

/** unquote(string, encoding='utf-8', errors='replace'). */
export function unquote(s: string): string {
  if (!s.includes("%")) return s;
  // bits = _asciire.split(string): runs of ASCII are unquoted, the rest kept.
  let out = "";
  let i = 0;
  while (i < s.length) {
    let j = i;
    const ascii = s.charCodeAt(i) <= 0x7f;
    while (j < s.length && (s.charCodeAt(j) <= 0x7f) === ascii) j++;
    const run = s.slice(i, j);
    out += ascii ? utf8Decode(unquoteToBytes(run), "replace") : run;
    i = j;
  }
  return out;
}

const ALWAYS_SAFE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-~";
/** string.punctuation. */
export const PUNCTUATION = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";

/** quote(string, safe='/', encoding=None, errors=None): encoding "utf-8" or "iso-8859-1". */
export function quote(s: string, safe = "/", encoding: "utf-8" | "iso-8859-1" = "utf-8"): string {
  if (!s) return s;
  const bytes = encoding === "utf-8" ? Buffer.from(utf8Encode(s)) : encodeNarrow(s, "latin-1");
  const safeSet = new Set<number>();
  for (const c of ALWAYS_SAFE + safe) if (c.charCodeAt(0) < 128 && c.length === 1) safeSet.add(c.charCodeAt(0));
  let out = "";
  for (const b of bytes) {
    out += safeSet.has(b) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** unwrap('<URL:type://host/path>') -> 'type://host/path'. */
export function unwrap(url: string): string {
  url = strip(url);
  if (url.slice(0, 1) === "<" && url.slice(-1) === ">") url = strip(url.slice(1, -1));
  if (url.slice(0, 4) === "URL:") url = strip(url.slice(4));
  return url;
}

/** _splittype('type:opaquestring') -> ['type', 'opaquestring'], scheme lowered; [null, url] when none. */
export function splittype(url: string): [string | null, string] {
  // re.compile('([^/:]+):(.*)', re.DOTALL).match
  let i = 0;
  while (i < url.length && url[i] !== "/" && url[i] !== ":") i++;
  if (i > 0 && url[i] === ":") return [lower(url.slice(0, i)), url.slice(i + 1)];
  return [null, url];
}

/** _splithost('//host[:port]/path') -> ['host[:port]', '/path']. */
export function splithost(url: string): [string | null, string] {
  // re.compile('//([^/#?]*)(.*)', re.DOTALL).match
  if (url.slice(0, 2) !== "//") return [null, url];
  let i = 2;
  while (i < url.length && url[i] !== "/" && url[i] !== "#" && url[i] !== "?") i++;
  const hostPort = url.slice(2, i);
  let path = url.slice(i);
  if (path && path[0] !== "/") path = "/" + path;
  return [hostPort, path];
}

/** _splituser('user[:passwd]@host[:port]'). */
export function splituser(host: string): [string | null, string] {
  const [user, delim, rest] = rpartition(host, "@");
  return [delim ? user : null, rest];
}

/** _splitpasswd('user:passwd'). */
export function splitpasswd(user: string): [string, string | null] {
  const [u, delim, passwd] = partition(user, ":");
  return [u, delim ? passwd : null];
}

/** _splitport('host:port') -> ['host', 'port' | null]. */
export function splitport(host: string): [string, string | null] {
  // re.compile('(.*):([0-9]*)', re.DOTALL).fullmatch
  const i = host.lastIndexOf(":");
  if (i !== -1) {
    const port = host.slice(i + 1);
    if ([...port].every((c) => c >= "0" && c <= "9")) {
      if (port) return [host.slice(0, i), port];
      return [host.slice(0, i), null];
    }
  }
  return [host, null];
}

/** _splittag('/path#tag'). */
export function splittag(url: string): [string, string | null] {
  const [path, delim, tag] = rpartition(url, "#");
  return delim ? [path, tag] : [url, null];
}

// ---------------------------------------------------------------------------------------------------------------
// 3. The socket. One PySocket is one connected socket in blocking mode with Python's timeout: data is read as it
// arrives (node:net flows), kept in order with the end of stream or the error that followed it, and handed out
// as recv() would: buffered bytes first (macOS keeps received data readable after a reset, and so does this),
// then EOF or the error. A wait for data or for a write is the only time the socket holds the event loop open.

export type Timeout = number | null;

/** ssl.SSLContext as evalup builds one: the default (verify the chain and the host name) or insecure_tls. */
export interface SSLContext {
  checkHostname: boolean;
  verifyMode: "none" | "required";
  /** Set by HTTPSConnection on a context it creates itself (urllib's own default context). */
  alpn?: string[];
}

/** ssl.create_default_context(). */
export function createDefaultContext(): SSLContext {
  return { checkHostname: true, verifyMode: "required" };
}

/** run_cases.ssl_context(True): check_hostname False, CERT_NONE. */
export function insecureContext(): SSLContext {
  return { checkHostname: false, verifyMode: "none" };
}

/** What a whole urlopen may use, its name lookup, redirects and body included: `deadline` on the monotonic clock,
 * and `maxBytes` read from any one connection (headers and framing included). Null: no limit. */
export interface CallLimits {
  deadline: number | null;
  maxBytes: number | null;
}
const NO_LIMITS: CallLimits = { deadline: null, maxBytes: null };

/** The reply is past CallLimits.maxBytes. An OSError, so every caller that handles a failed read handles it. */
export class ResponseTooLarge extends PyOSError {
  override name = "ResponseTooLarge";
}

/** The milliseconds an operation begun at `started` may still wait: what is left of its own timeout or of the call's
 * deadline, whichever is less. Null: for ever. */
function msLeft(timeout: Timeout, started: number, limits: CallLimits): number | null {
  const now = monotonic();
  const own = timeout === null ? Infinity : timeout - (now - started);
  const all = limits.deadline === null ? Infinity : limits.deadline - now;
  const left = Math.min(own, all);
  return left === Infinity ? null : left * 1000;
}

class PySocket {
  /** Bytes read from the peer so far, taken or not. */
  private received = 0;
  private chunks: Buffer[] = [];
  private size = 0;
  private eof = false;
  private error: unknown = null;
  private wake: (() => void) | null = null;
  readonly secure: boolean;
  timeout: Timeout;
  readonly limits: CallLimits;
  sock: net.Socket;
  /** The TCP socket that holds the event loop: `sock` itself, or the one under a TLS relay. */
  private handle: net.Socket;

  constructor(sock: net.Socket, timeout: Timeout, secure: boolean, limits: CallLimits, handle: net.Socket = sock) {
    this.sock = sock;
    this.limits = limits;
    this.handle = handle;
    this.timeout = timeout;
    this.secure = secure;
    handle.unref();
    sock.on("data", (chunk: Buffer) => {
      this.chunks.push(chunk);
      this.size += chunk.length;
      this.received += chunk.length;
      this.notify();
    });
    sock.on("end", () => {
      this.eof = true;
      this.notify();
    });
    sock.on("error", (err: unknown) => {
      if (this.error === null) this.error = err;
      this.notify();
    });
    sock.on("close", () => {
      this.eof = true;
      this.notify();
    });
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  /** Wait for a change (data, EOF, error, a write callback) or the timeout; true when it timed out. */
  private async waitEvent(ms: number | null): Promise<boolean> {
    this.handle.ref();
    try {
      return await new Promise<boolean>((resolve) => {
        const timer = ms === null ? null : longTimeout(() => resolve(true), Math.max(0, ms));
        this.wake = () => {
          if (timer !== null) timer.clear();
          resolve(false);
        };
      });
    } finally {
      this.wake = null;
      this.handle.unref();
    }
  }

  /** The error a read or write meets now, as Python raises it; a TLS reset reads as EOF (see readError). */
  private readError(): unknown {
    return osError(this.error);
  }

  private checkSize(): void {
    const max = this.limits.maxBytes;
    if (max !== null && this.received > max) throw new ResponseTooLarge(`the reply is larger than ${max} bytes`);
  }

  /** One recv(): wait (with the timeout) for bytes beyond those buffered; false at EOF. Raises the socket's
   * error once the bytes that came before it are buffered. */
  async fill(): Promise<boolean> {
    this.checkSize();
    // sock_call_ex: one deadline per recv(), the remaining time kept across a wake that brings nothing new.
    const started = monotonic();
    const before = this.size;
    while (this.size === before) {
      if (this.error !== null) {
        // OpenSSL 3 reports a reset under TLS as an unexpected EOF, which ssl's suppress_ragged_eofs reads as
        // the end of the stream (measured: tls-rst-before is RemoteDisconnected, tls-rst-mid IncompleteRead).
        if (this.secure && errCode(this.error) === "ECONNRESET") return false;
        throw this.readError();
      }
      if (this.eof) return false;
      const left = msLeft(this.timeout, started, this.limits);
      if ((left !== null && left <= 0) || (await this.waitEvent(left))) {
        throw new TimeoutError(this.secure ? "The read operation timed out" : "timed out");
      }
    }
    this.checkSize();
    return true;
  }

  get buffered(): number {
    return this.size;
  }

  /** The peer's FIN was read (and no error came before it). */
  get sawEof(): boolean {
    return this.eof && this.error === null;
  }

  /** The socket's error (a reset), as Python would raise it, or null. */
  get failed(): PyOSError | null {
    return this.error === null ? null : osError(this.error);
  }

  /** Take `n` buffered bytes (n <= buffered). */
  take(n: number): Buffer {
    const all = this.chunks.length === 1 ? (this.chunks[0] as Buffer) : Buffer.concat(this.chunks, this.size);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.size = rest.length;
    return out;
  }

  /** Index of the first "\n" within the first `limit` buffered bytes, or -1. */
  indexOfNewline(limit: number): number {
    let offset = 0;
    for (const chunk of this.chunks) {
      const room = limit - offset;
      if (room <= 0) return -1;
      const i = chunk.subarray(0, room).indexOf(0x0a);
      if (i !== -1) return offset + i;
      offset += chunk.length;
    }
    return -1;
  }

  /** socket.sendall(data): every byte handed to the kernel, under one total deadline (3.5+; SSL's write too). */
  async sendall(data: Buffer): Promise<void> {
    if (this.error !== null) throw this.readError();
    if (this.sock.destroyed) throw new BrokenPipeError(osErrorStr({ code: "EPIPE" }), errnoOf("EPIPE"));
    const started = monotonic();
    const CHUNK = 65536;
    let offset = 0;
    let pending = 0;
    let drained = true;
    const onDrain = (): void => {
      drained = true;
      this.notify();
    };
    this.sock.on("drain", onDrain);
    try {
      while (offset < data.length || pending > 0) {
        while (offset < data.length && drained) {
          const piece = data.subarray(offset, offset + CHUNK);
          offset += piece.length;
          pending += 1;
          drained = this.sock.write(piece, (err?: Error | null) => {
            pending -= 1;
            if (err && this.error === null) this.error = err;
            this.notify();
          });
        }
        if (this.error !== null) throw this.readError();
        this.checkSize(); // a reply sent before the request is read
        // Done once every byte is written and Bun took the last write without backpressure, as the kernel
        // takes a sendall that fits its buffer: waiting a loop turn for the callback would open a gap between
        // the head and the body that Python does not have (a server reading the head alone then resets).
        if (offset >= data.length && (pending === 0 || drained)) break;
        const left = msLeft(this.timeout, started, this.limits);
        if (left !== null && left <= 0) {
          throw new TimeoutError(this.secure ? "The write operation timed out" : "timed out");
        }
        if (await this.waitEvent(left)) {
          if (this.error !== null) throw this.readError();
          if (offset >= data.length && pending === 0) break;
          throw new TimeoutError(this.secure ? "The write operation timed out" : "timed out");
        }
      }
    } finally {
      this.sock.off("drain", onDrain);
    }
  }

  close(): void {
    this.sock.destroy();
  }
}

function errCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** The gaierror getaddrinfo raises for a name it cannot resolve, or a port the C library refuses. */
function gaiError(err: unknown): GaiError {
  if (err === "port" || errCode(err) === "ENOTFOUND") {
    if (DARWIN) return new GaiError("[Errno 8] nodename nor servname provided, or not known", 8);
    if (err === "port") return new GaiError("[Errno -8] Servname not supported for ai_socktype", -8);
    return new GaiError("[Errno -2] Name or service not known", -2);
  }
  return new GaiError(err instanceof Error ? err.message : String(err));
}

/** host.encode("idna") as socket.getaddrinfo and gethostbyname do it, for an ASCII name (the codec's fast
 * path): every label but the last 1-63 characters, the last under 64 ("localhost." is fine). A non-ASCII name
 * goes through IDNA 2003's nameprep in Python (ß becomes ss), which is not ported: it is refused here by name,
 * a transport error, where Bun's resolver would apply its own (UTS 46) mapping. */
function idnaEncode(host: string): void {
  if (!host) return;
  if (!isAsciiStr(host)) {
    throw new PyOSError(`non-ASCII host name ${pyRepr(host)}: IDNA 2003 (nameprep) is not ported to TypeScript`);
  }
  const labels = host.split(".");
  const failed = (why: string): never => {
    throw new PyUnicodeError(`encoding with 'idna' codec failed (UnicodeError: ${why})`);
  };
  for (const label of labels.slice(0, -1)) if (!(label.length > 0 && label.length < 64)) failed("label empty or too long");
  if ((labels[labels.length - 1] ?? "").length >= 64) failed("label too long");
}

const LONG_MAX = (1n << 63n) - 1n;

/** socket.getaddrinfo(host, port, 0, SOCK_STREAM)'s addresses, in the system's order. The host is encoded
 * first, then the port is a C long (OverflowError past it); a long that is no port is the C library's error. */
async function getaddrinfo(host: string, port: number | bigint): Promise<{ address: string; family: number }[]> {
  idnaEncode(host);
  if (BigInt(port) > LONG_MAX || BigInt(port) < -LONG_MAX - 1n) {
    throw new PyOverflowError("Python int too large to convert to C long");
  }
  if (!(port >= 0 && port <= 65535)) throw gaiError("port");
  try {
    return await dns.promises.lookup(host, { all: true, order: "verbatim" } as dns.LookupAllOptions);
  } catch (err) {
    throw gaiError(err);
  }
}

// setTimeout fires after 1 ms past 2^31 - 1 ms (with a TimeoutOverflowWarning); Python's socket waits as long as it
// was asked (a timeout of 25 days is legal). A longer wait is re-armed in pieces, as _exec's timer does.
const MAX_TIMER_MS = 2 ** 31 - 1;

/** setTimeout(fn, ms) for any ms: re-armed in pieces of at most 2^31 - 1 ms. An infinite ms never fires. */
function longTimeout(fn: () => void, ms: number): { clear(): void } {
  let handle: ReturnType<typeof setTimeout> | undefined;
  let left = ms;
  const step = (): void => {
    if (left <= MAX_TIMER_MS) {
      handle = setTimeout(fn, Math.max(0, left));
      return;
    }
    left -= MAX_TIMER_MS;
    handle = setTimeout(step, MAX_TIMER_MS);
  };
  step();
  return { clear: () => clearTimeout(handle) };
}

/** `work`, or TimeoutError at the deadline. What was awaited is abandoned: a name lookup cannot be cancelled. */
async function byDeadline<T>(work: Promise<T>, limits: CallLimits): Promise<T> {
  const left = msLeft(null, 0, limits);
  if (left === null) return work;
  const late = Promise.withResolvers<never>();
  const timer = longTimeout(() => late.reject(new TimeoutError("timed out")), left);
  try {
    return await Promise.race([work, late.promise]);
  } finally {
    timer.clear();
  }
}

/** One connect() with the socket's timeout. `begun` gets the socket at once. */
function connectOne(address: string, family: number, port: number, timeout: Timeout,
  begun: (sock: net.Socket) => void = () => {}): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: address, port, family, allowHalfOpen: true, noDelay: true });
    begun(sock);
    const timer =
      timeout === null
        ? null
        : longTimeout(() => {
            sock.destroy();
            reject(new TimeoutError("timed out"));
          }, timeout * 1000);
    sock.once("close", () => timer?.clear());
    sock.once("connect", () => {
      if (timer !== null) timer.clear();
      sock.removeAllListeners("error");
      resolve(sock);
    });
    sock.once("error", (err) => {
      if (timer !== null) timer.clear();
      sock.destroy();
      reject(osError(err));
    });
  });
}

/** The first of `addresses` to connect before the deadline. Each is tried once the one before it failed, or has had an
 * even share of the time left; one that is only slow is not given up. So an address that swallows the connection (a
 * dead IPv6 route) leaves the next its turn, as Python's own timeout for each did. The last address's error if none
 * connects, as in Python. */
function connectAny(addresses: { address: string; family: number }[], port: number, timeout: Timeout,
  limits: CallLimits): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const begun: net.Socket[] = [];
    const errors: unknown[] = [];
    let next = 0;
    let open = 0;
    let turn: { clear(): void } | null = null;
    let done = false;
    const start = (): void => {
      turn?.clear();
      const mine = next;
      const { address, family } = addresses[next++] as { address: string; family: number };
      const waiting = addresses.length - next;
      const left = Math.max(0, msLeft(null, 0, limits) ?? 0);
      if (waiting > 0) turn = longTimeout(start, left / (waiting + 1));
      open += 1;
      connectOne(address, family, port, Math.min(timeout ?? Infinity, left / 1000), (sock) => begun.push(sock)).then((sock) => {
        if (done) return;
        done = true;
        turn?.clear();
        for (const other of begun) if (other !== sock) other.destroy();
        resolve(sock);
      }, (err: unknown) => {
        open -= 1;
        errors[mine] = err;
        if (done) return;
        if (next < addresses.length) start();
        else if (open === 0) reject(errors.at(-1));
      });
    };
    start();
  });
}

/** socket.create_connection((host, port), timeout): each address in turn; the last error if none connects. */
async function createConnection(host: string, port: number | bigint, timeout: Timeout, limits: CallLimits): Promise<PySocket> {
  let last: unknown = null;
  const addresses = await byDeadline(getaddrinfo(host, port), limits);
  if (limits.deadline !== null && addresses.length > 0) {
    return new PySocket(await connectAny(addresses, Number(port), timeout, limits), timeout, false, limits);
  }
  for (const { address, family } of addresses) {
    try {
      return new PySocket(await connectOne(address, family, Number(port), timeout), timeout, false, limits);
    } catch (err) {
      last = err;
    }
  }
  throw last ?? new PyOSError("getaddrinfo returns an empty list");
}

// OpenSSL's verify_result texts, as Python's SSLCertVerificationError words them (`… (_ssl.c:1016)`).
const VERIFY_TEXT: Record<string, string> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: "self-signed certificate",
  SELF_SIGNED_CERT_IN_CHAIN: "self-signed certificate in certificate chain",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "unable to get local issuer certificate",
  // BoringSSL names a leaf whose issuer is unknown so; OpenSSL 3 (Python) reports error 20 for it.
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "unable to get local issuer certificate",
  CERT_HAS_EXPIRED: "certificate has expired",
  CERT_NOT_YET_VALID: "certificate is not yet valid",
};

/** The exception ssl's handshake raises for a Bun TLS error. */
function sslError(err: unknown, host: string): PyOSError {
  const code = errCode(err) ?? "";
  if (code in VERIFY_TEXT) {
    return new SSLCertVerificationError(
      `[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: ${VERIFY_TEXT[code] as string} (_ssl.c:1016)`,
      1,
    );
  }
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    const what = net.isIP(host) ? "IP address mismatch" : "Hostname mismatch";
    return new SSLCertVerificationError(
      `[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: ${what}, certificate is not valid for ` +
        `'${host}'. (_ssl.c:1016)`,
      1,
    );
  }
  if (code in OS_ERROR_CLASS || code === "EPIPE") return osError(err);
  return new SSLError(err instanceof Error ? err.message : String(err));
}

const UNEXPECTED_EOF = "[SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred in violation of protocol (_ssl.c:1016)";
const RECORD_LAYER_FAILURE = "[SSL] record layer failure (_ssl.c:1016)";
const UNEXPECTED_MESSAGE = "[SSL: UNEXPECTED_MESSAGE] unexpected message (_ssl.c:1016)";

/** SSLZeroReturnError: a close_notify. An SSLError. */
export class SSLZeroReturnError extends SSLError {
  override name = "SSLZeroReturnError";
}

// How Python 3.11 (OpenSSL 3.5) names a fatal alert the server sends in the clear during the handshake,
// measured for every description 0-255 (.handoff/alertgold.py); any other is "[SSL] unknown error".
const FATAL_ALERT: Record<number, string> = {
  10: "[SSL: SSLV3_ALERT_UNEXPECTED_MESSAGE] ssl/tls alert unexpected message",
  20: "[SSL: SSLV3_ALERT_BAD_RECORD_MAC] ssl/tls alert bad record mac",
  21: "[SSL: TLSV1_ALERT_DECRYPTION_FAILED] tlsv1 alert decryption failed",
  22: "[SSL: TLSV1_ALERT_RECORD_OVERFLOW] tlsv1 alert record overflow",
  30: "[SSL: SSLV3_ALERT_DECOMPRESSION_FAILURE] ssl/tls alert decompression failure",
  40: "[SSL: SSLV3_ALERT_HANDSHAKE_FAILURE] ssl/tls alert handshake failure",
  41: "[SSL: SSLV3_ALERT_NO_CERTIFICATE] ssl/tls alert no certificate",
  42: "[SSL: SSLV3_ALERT_BAD_CERTIFICATE] ssl/tls alert bad certificate",
  43: "[SSL: SSLV3_ALERT_UNSUPPORTED_CERTIFICATE] ssl/tls alert unsupported certificate",
  44: "[SSL: SSLV3_ALERT_CERTIFICATE_REVOKED] ssl/tls alert certificate revoked",
  45: "[SSL: SSLV3_ALERT_CERTIFICATE_EXPIRED] ssl/tls alert certificate expired",
  46: "[SSL: SSLV3_ALERT_CERTIFICATE_UNKNOWN] ssl/tls alert certificate unknown",
  47: "[SSL: SSLV3_ALERT_ILLEGAL_PARAMETER] ssl/tls alert illegal parameter",
  48: "[SSL: TLSV1_ALERT_UNKNOWN_CA] tlsv1 alert unknown ca",
  49: "[SSL: TLSV1_ALERT_ACCESS_DENIED] tlsv1 alert access denied",
  50: "[SSL: TLSV1_ALERT_DECODE_ERROR] tlsv1 alert decode error",
  51: "[SSL: TLSV1_ALERT_DECRYPT_ERROR] tlsv1 alert decrypt error",
  60: "[SSL: TLSV1_ALERT_EXPORT_RESTRICTION] tlsv1 alert export restriction",
  70: "[SSL: TLSV1_ALERT_PROTOCOL_VERSION] tlsv1 alert protocol version",
  71: "[SSL: TLSV1_ALERT_INSUFFICIENT_SECURITY] tlsv1 alert insufficient security",
  80: "[SSL: TLSV1_ALERT_INTERNAL_ERROR] tlsv1 alert internal error",
  86: "[SSL: TLSV1_ALERT_INAPPROPRIATE_FALLBACK] tlsv1 alert inappropriate fallback",
  90: "[SSL: TLSV1_ALERT_USER_CANCELLED] tlsv1 alert user cancelled",
  100: "[SSL: TLSV1_ALERT_NO_RENEGOTIATION] tlsv1 alert no renegotiation",
  109: "[SSL: TLSV13_ALERT_MISSING_EXTENSION] tlsv13 alert missing extension",
  110: "[SSL: TLSV1_UNSUPPORTED_EXTENSION] tlsv1 unsupported extension",
  111: "[SSL: TLSV1_CERTIFICATE_UNOBTAINABLE] tlsv1 certificate unobtainable",
  112: "[SSL: TLSV1_UNRECOGNIZED_NAME] tlsv1 unrecognized name",
  113: "[SSL: TLSV1_BAD_CERTIFICATE_STATUS_RESPONSE] tlsv1 bad certificate status response",
  114: "[SSL: TLSV1_BAD_CERTIFICATE_HASH_VALUE] tlsv1 bad certificate hash value",
  115: "[SSL] tlsv1 alert unknown psk identity",
  116: "[SSL: TLSV13_ALERT_CERTIFICATE_REQUIRED] tlsv13 alert certificate required",
  120: "[SSL] tlsv1 alert no application protocol",
};

/** OpenSSL's record layer on the server's records while they are still in the clear (until a
 * ChangeCipherSpec, or an application-data record, after the first handshake record): the error the handshake
 * fails with, or null to go on. Measured against Python 3.11 (OpenSSL 3.5):
 *  - at a 5-byte header: a version whose major byte is not 3, or a length over 16384, is "record layer
 *    failure" (only the version is judged, so "HTTP" or `30 03 03 00 05` then a stall is a handshake timeout);
 *  - at a whole record: a type outside 20-23, or a ChangeCipherSpec or application data before any handshake
 *    record, is "unexpected message"; an alert whose length is not 2 is "invalid alert"; a fatal alert is
 *    named (FATAL_ALERT); a warning is ignored but for close_notify (SSLZeroReturnError) and
 *    no_renegotiation.
 * BoringSSL judges these differently, and over the relay reports none of them by name. */
class RecordLayer {
  private buf: Buffer = Buffer.alloc(0);
  private clear = true;
  private sawHandshake = false;

  feed(chunk: Buffer): SSLError | null {
    if (!this.clear) return null;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.clear && this.buf.length >= 5) {
      const type = this.buf[0] ?? 0;
      const length = ((this.buf[3] ?? 0) << 8) | (this.buf[4] ?? 0);
      // After the first handshake record, a ChangeCipherSpec or application-data header ends the clear text,
      // decided at the header and before the length check: an encrypted TLS 1.3 record may be 16384 + 17
      // bytes (a server without middlebox compatibility that packs EncryptedExtensions and a large
      // Certificate into one record; review of #234, N1).
      if (this.sawHandshake && this.buf[1] === 3 && (type === 20 || type === 23)) {
        this.clear = false;
        return null;
      }
      if (this.buf[1] !== 3 || length > 16384) return new SSLError(RECORD_LAYER_FAILURE, 1);
      if (this.buf.length < 5 + length) return null;
      const body = this.buf.subarray(5, 5 + length);
      this.buf = this.buf.subarray(5 + length);
      if (type < 20 || type > 23) return new SSLError(UNEXPECTED_MESSAGE, 1);
      if (type === 22) {
        this.sawHandshake = true;
      } else if (type === 20 || type === 23) {
        if (!this.sawHandshake) return new SSLError(UNEXPECTED_MESSAGE, 1);
        this.clear = false; // the server's records are encrypted from here on
      } else {
        if (length !== 2) return new SSLError("[SSL: INVALID_ALERT] invalid alert (_ssl.c:1016)", 1);
        const [level, desc] = [body[0] ?? 0, body[1] ?? 0];
        if (level === 2) return new SSLError(`${FATAL_ALERT[desc] ?? "[SSL] unknown error"} (_ssl.c:1016)`, 1);
        if (desc === 0) return new SSLZeroReturnError("TLS/SSL connection has been closed (EOF) (_ssl.c:1016)", 6);
        if (desc === 100) return new SSLError("[SSL: NO_RENEGOTIATION] no renegotiation (_ssl.c:1016)", 1);
      }
    }
    return null;
  }
}

// CPython 3.11's default cipher string (_ssl.c PY_SSL_DEFAULT_CIPHER_STRING), less "@SECLEVEL=2", which
// BoringSSL does not know; TLS 1.3's suites are not governed by it, in either.
const DEFAULT_CIPHERS = "ECDH+AESGCM:ECDH+CHACHA20:ECDH+AES:DHE+AES:!aNULL:!eNULL:!aDSS:!SHA1:!AESCCM";

/** SSLContext.wrap_socket(sock, server_hostname=host): the handshake under the socket's timeout.
 *
 * The TLS runs over a relay Duplex on the TCP socket, so this module sees the TCP socket's own events and the
 * server's bytes. That is how a peer that closes during the handshake is told apart, as OpenSSL tells it: Python
 * writes the ClientHello and reads at once, so a FIN already on its way reads as EOF (SSLEOFError, transport),
 * while a reset (the peer closed with the ClientHello unread) is ConnectionResetError. Bun's own TLS on the
 * socket reads only after the RST that answers the ClientHello has arrived too, and reports ECONNRESET for both
 * (measured on macOS: an HTTPS server that accepts and closes at once, and a CONNECT proxy that answers 200 and
 * closes). Over the relay Bun is no witness either: on a failed handshake it may emit secureConnect (always on
 * 1.4.2, on an alert on 1.4.3) with no cipher, or with one after a TLS 1.2 alert, and 1.4.2 never passes a
 * reset of the TCP socket on to the TLS socket. So the outcome is decided here: the server's records
 * (RecordLayer), the TCP socket's FIN and errors, and a secureConnect only when it names a cipher. */
async function wrapSocket(raw: PySocket, context: SSLContext, serverHostname: string): Promise<PySocket> {
  // One I/O turn first. This is a fit to measured timing, not a model of Python: Python builds its SSL object
  // before it writes the ClientHello, and a peer that closes on accept has closed by then, so Python reads EOF;
  // without the turn Bun's ClientHello beats the close and the close becomes a reset. Measured (the PR #234
  // re-review's sweep of accept-then-close delays): Python's boundary is ~50 us, Bun's with the turn ~100-300 us
  // idle, ~2 ms on a cold first request, and any delay while the event loop is busy; a server that closes inside
  // that difference reads as EOF here and as a reset in Python.
  await new Promise((resolve) => setImmediate(resolve));
  // SSLSocket._create's getpeername(): on a socket already reset (a CONNECT proxy that answered 200 and closed
  // with the request unread) macOS answers EINVAL, raised as it is; Linux answers ENOTCONN, and the recv(1)
  // that follows raises the reset.
  const reset = raw.failed;
  if (reset !== null) {
    raw.close();
    throw DARWIN ? new PyOSError(osErrorStr({ code: "EINVAL" }), errnoOf("EINVAL")) : reset;
  }
  const plain = raw.sock;
  // A FIN the tunnel's reader already took is a FIN before the handshake.
  let fin = raw.sawEof;
  let established = false;
  plain.removeAllListeners("data");
  plain.removeAllListeners("end");
  plain.removeAllListeners("error");
  plain.removeAllListeners("close");
  const relay = new Duplex({
    write(chunk: Buffer, _encoding, callback) {
      plain.write(chunk, callback);
    },
    final(callback) {
      plain.end();
      callback();
    },
    read() {
      plain.resume();
    },
    destroy(err, callback) {
      plain.destroy();
      callback(err);
    },
  });
  relay.on("error", () => {}); // reported through the TLS socket or `fail`, never as an unhandled event
  // The relay's cost is Bun's TLS reading a JS stream (measured on macOS: a 64 MiB TLS body ~80 ms against ~40 ms
  // on the socket itself, and about 4x for a stream of tiny records); a larger relay buffer did not change it.
  const records = new RecordLayer();
  let onPlain: ((err: unknown, socketLevel: boolean) => void) | null = null;
  plain.on("data", (chunk: Buffer) => {
    if (!established) {
      const bad = records.feed(chunk);
      if (bad !== null) onPlain?.(bad, false);
    }
    if (!relay.push(chunk)) plain.pause();
  });
  plain.on("end", () => {
    fin = true;
    relay.push(null);
  });
  plain.on("error", (err) => {
    if (!established) {
      onPlain?.(osError(err), true);
    } else if (errCode(err) === "ECONNRESET") {
      // Under TLS Python reads a reset as the end of the stream (PySocket.fill); ending the relay keeps the
      // bytes before it in order, where destroying it could overtake them (and 1.4.2 drops the error anyway).
      relay.push(null);
    } else {
      relay.destroy(err);
    }
  });
  if (fin) relay.push(null);
  return new Promise((resolve, reject) => {
    let done = false;
    // Python sends no SNI for an IP address, and Bun refuses an IP as servername.
    const sni = net.isIP(serverHostname) ? undefined : serverHostname;
    const options: tls.ConnectionOptions = {
      socket: relay,
      rejectUnauthorized: context.verifyMode !== "none",
      ciphers: DEFAULT_CIPHERS,
      ...(sni === undefined ? {} : { servername: sni }),
      ...(context.alpn ? { ALPNProtocols: context.alpn } : {}),
      checkServerIdentity: (_name: string, cert: tls.PeerCertificate) =>
        context.checkHostname ? tls.checkServerIdentity(serverHostname, cert) : undefined,
    };
    // Only a socket-level failure (a reset, a close with no TLS error) is the EOF the FIN stands for; a TLS
    // decision (a certificate that fails to verify, a reply that is not TLS) was made from bytes read before it,
    // and the FIN that follows is the peer closing after our alert.
    const fail = (err: unknown, socketLevel: boolean): void => {
      if (done) return;
      done = true;
      if (timer !== null) timer.clear();
      secure.destroy();
      plain.destroy();
      reject(fin && socketLevel ? new SSLError(UNEXPECTED_EOF, 8) : err);
    };
    onPlain = fail;
    const secure = tls.connect(options);
    plain.ref();
    const wait = msLeft(raw.timeout, monotonic(), raw.limits);
    const timer =
      wait === null
        ? null
        : longTimeout(() => fail(new TimeoutError("_ssl.c:999: The handshake operation timed out"), false), wait);
    secure.once("secureConnect", () => {
      // A secureConnect with no cipher is a handshake that failed: what follows (a FIN, an error, the close)
      // says how; the timer still runs.
      if (done || !secure.getCipher()?.name) return;
      done = true;
      established = true;
      if (timer !== null) timer.clear();
      secure.removeAllListeners("error");
      secure.removeAllListeners("close");
      plain.unref();
      resolve(new PySocket(secure, raw.timeout, true, raw.limits, plain));
    });
    secure.on("error", (err) => fail(sslError(err, serverHostname), (errCode(err) ?? "") in OS_ERROR_CLASS));
    secure.once("close", () => fail(new SSLError(UNEXPECTED_EOF, 8), true));
  });
}

const INT_MAX = 2n ** 31n - 1n;

/** sock.makefile("rb"): io.BufferedReader's readline(limit) and read(n) over recv(). */
class SocketFile {
  sock: PySocket;
  constructor(sock: PySocket) {
    this.sock = sock;
  }

  /** readline(limit): up to and including "\n", at most `limit` bytes; short at EOF. */
  async readline(limit: number): Promise<Buffer> {
    for (;;) {
      const i = this.sock.indexOfNewline(limit);
      if (i !== -1) return this.sock.take(i + 1);
      if (this.sock.buffered >= limit) return this.sock.take(limit);
      if (!(await this.sock.fill())) return this.sock.take(this.sock.buffered);
    }
  }

  /** read(n): n bytes, fewer only at EOF; read() or read(-1): everything to EOF. As io.BufferedReader.read:
   * n < -1 is ValueError (uncaught by urllib's callers: exit 1, §4.11), reached by a negative chunk size; and on
   * macOS a plain socket's recv() of more than INT_MAX bytes is OSError EINVAL (Linux reads on; TLS's
   * SSL_read_ex has no such limit), which 3.11.18's chunked _safe_read reaches only once more than 2 GiB of a
   * body has arrived. 3.11.14's _safe_read passed a declared size here whole, so a hostile Content-Length also
   * met MemoryError, "byte string is too large" and an OverflowError at 2**63; 3.11.18 cannot, and they are
   * gone. */
  async read(n: bigint | number | null = null): Promise<Buffer> {
    if (n !== null && BigInt(n) < -1n) throw new PyValueError("read length must be non-negative or -1");
    const want = n === null || BigInt(n) < 0n ? null : BigInt(n);
    if (DARWIN && !this.sock.secure && want !== null && want - BigInt(this.sock.buffered) > INT_MAX) {
      throw new PyOSError(osErrorStr({ code: "EINVAL" }), errnoOf("EINVAL"));
    }
    for (;;) {
      if (want !== null && BigInt(this.sock.buffered) >= want) return this.sock.take(Number(want));
      if (!(await this.sock.fill())) return this.sock.take(this.sock.buffered);
    }
  }

  close(): void {
    this.sock.close();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 4. http.client (3.11.18) and the header half of email.feedparser.

const HTTP_PORT = 80;
const HTTPS_PORT = 443;
const METHODS_EXPECTING_BODY = new Set(["PATCH", "POST", "PUT"]);

/** http.client.HTTPMessage: an email.message.Message under compat32. Headers in order, duplicates kept. */
export class HTTPMessage {
  headers: [string, string][] = [];

  /** Message.items(): every (name, value), in order. */
  items(): [string, string][] {
    return this.headers.map(([k, v]) => [k, v]);
  }
  keys(): string[] {
    return this.headers.map(([k]) => k);
  }
  /** Message.get(name): the first value under `name`, any case. */
  get(name: string, failobj: string | null = null): string | null {
    const want = lower(name);
    for (const [k, v] of this.headers) if (lower(k) === want) return v;
    return failobj;
  }
  /** Message.get_all(name): every value under `name`, any case, or null. */
  getAll(name: string): string[] | null {
    const want = lower(name);
    const out = this.headers.filter(([k]) => lower(k) === want).map(([, v]) => v);
    return out.length ? out : null;
  }
  /** `name in message`. */
  has(name: string): boolean {
    const want = lower(name);
    return this.headers.some(([k]) => lower(k) === want);
  }
  setRaw(name: string, value: string): void {
    this.headers.push([name, value]);
  }
}

/** email.feedparser's headerRE: `^(From |[\041-\071\073-\176]*:|[\t ])`. */
function isHeaderLine(line: string): boolean {
  if (line.startsWith("From ")) return true;
  if (line[0] === "\t" || line[0] === " ") return true;
  let j = 0;
  for (; j < line.length; j++) {
    const c = line.charCodeAt(j);
    if (!((c >= 0x21 && c <= 0x39) || (c >= 0x3b && c <= 0x7e))) break;
  }
  return line[j] === ":";
}

/** BufferedSubFile's lines: split on \r\n, \r or \n, ends kept; a last partial line too. */
function splitLinesKeepEnds(s: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\n") {
      lines.push(s.slice(start, i + 1));
      start = i + 1;
    } else if (c === "\r") {
      const end = s[i + 1] === "\n" ? i + 2 : i + 1;
      lines.push(s.slice(start, end));
      start = end;
      i = end - 1;
    }
  }
  if (start < s.length) lines.push(s.slice(start));
  return lines;
}

/** compat32's header_source_parse(sourcelines). */
function headerSourceParse(sourcelines: string[]): [string, string] {
  const first = sourcelines[0] ?? "";
  const i = first.indexOf(":");
  const name = first.slice(0, i);
  let value = first.slice(i + 1);
  let k = 0;
  while (k < value.length && (value[k] === " " || value[k] === "\t")) k++;
  value = value.slice(k) + sourcelines.slice(1).join("");
  let end = value.length;
  while (end > 0 && (value[end - 1] === "\r" || value[end - 1] === "\n")) end--;
  return [name, value.slice(0, end)];
}

/** email.parser.Parser(_class=HTTPMessage).parsestr(hstring), the header half: _parsegen's header loop and
 * FeedParser._parse_headers. A line that is not a header ends the headers (the rest is the body, unread). */
function parseHeaderString(hstring: string): HTTPMessage {
  const msg = new HTTPMessage();
  const lines: string[] = [];
  for (const line of splitLinesKeepEnds(hstring)) {
    if (!isHeaderLine(line)) break;
    lines.push(line);
  }
  let lastheader = "";
  let lastvalue: string[] = [];
  for (let lineno = 0; lineno < lines.length; lineno++) {
    const line = lines[lineno] ?? "";
    if (line[0] === " " || line[0] === "\t") {
      if (!lastheader) continue; // FirstHeaderLineIsContinuationDefect
      lastvalue.push(line);
      continue;
    }
    if (lastheader) {
      msg.setRaw(...headerSourceParse(lastvalue));
      [lastheader, lastvalue] = ["", []];
    }
    if (line.startsWith("From ")) {
      if (lineno === 0) continue; // the unix-from line
      if (lineno === lines.length - 1) return msg; // pushed back as the body's first line
      continue; // MisplacedEnvelopeHeaderDefect
    }
    const i = line.indexOf(":");
    if (i === 0) continue; // InvalidHeaderDefect("Missing header name.")
    lastheader = line.slice(0, i);
    lastvalue = [line];
  }
  if (lastheader) msg.setRaw(...headerSourceParse(lastvalue));
  return msg;
}

const isBlankLine = (line: Buffer): boolean =>
  line.length === 0 || (line.length === 1 && line[0] === 0x0a) || (line.length === 2 && line[0] === 0x0d && line[1] === 0x0a);

/** _read_headers(fp): header lines to the blank line, the 65536-byte line limit and the 100-line limit (the
 * blank line counts). */
async function readHeaders(fp: SocketFile): Promise<Buffer[]> {
  const headers: Buffer[] = [];
  for (;;) {
    const line = await fp.readline(MAXLINE + 1);
    if (line.length > MAXLINE) throw new LineTooLong("header line");
    headers.push(line);
    if (headers.length > MAXHEADERS) throw new HTTPException(`got more than ${MAXHEADERS} headers`);
    if (isBlankLine(line)) break;
  }
  return headers;
}

/** parse_headers(fp). */
async function parseHeaders(fp: SocketFile): Promise<HTTPMessage> {
  const headers = await readHeaders(fp);
  return parseHeaderString(Buffer.concat(headers).toString("latin1"));
}

/** int(bytes_line, 16) for a chunk size: ASCII whitespace stripped, a sign, an optional 0x, digits with single
 * underscores between them. ValueError otherwise. */
function intHex(line: Buffer): bigint {
  let s = line.toString("latin1");
  const ws = " \t\n\r\x0b\x0c";
  let a = 0;
  let b = s.length;
  while (a < b && ws.includes(s[a] ?? "")) a++;
  while (b > a && ws.includes(s[b - 1] ?? "")) b--;
  s = s.slice(a, b);
  const bad = (): never => {
    throw new PyValueError(`invalid literal for int() with base 16: ${pyRepr(line)}`);
  };
  let neg = false;
  if (s[0] === "+" || s[0] === "-") {
    neg = s[0] === "-";
    s = s.slice(1);
  }
  let underscoreOk = false;
  if (s[0] === "0" && (s[1] === "x" || s[1] === "X")) {
    s = s.slice(2);
    underscoreOk = true;
  }
  if (!s) bad();
  let digits = "";
  let prevUnderscore = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? "";
    if (c === "_") {
      if (prevUnderscore || (i === 0 && !underscoreOk) || i === s.length - 1) bad();
      prevUnderscore = true;
      continue;
    }
    if (!isHex(c)) bad();
    prevUnderscore = false;
    digits += c;
  }
  if (!digits) bad();
  const value = BigInt("0x" + digits);
  return neg ? -value : value;
}

/** http.client.HTTPResponse: the reader. */
export class HTTPResponse {
  fp: SocketFile | null;
  private method: string | null;
  headers: HTTPMessage | null = null;
  version: number | null = null;
  status = 0;
  reason = "";
  /** urllib's do_open replaces .msg with the reason. */
  msg = "";
  url = "";
  chunked = false;
  chunkLeft: bigint | null = null;
  length: bigint | null = null;

  constructor(sock: PySocket, method: string | null = null) {
    this.fp = new SocketFile(sock);
    this.method = method;
  }

  get code(): number {
    return this.status;
  }
  getcode(): number {
    return this.status;
  }
  info(): HTTPMessage {
    return this.headers as HTTPMessage;
  }

  /** _read_status(): [version, status, reason]. */
  async readStatus(): Promise<[string, number, string]> {
    const raw = await (this.fp as SocketFile).readline(MAXLINE + 1);
    const line = raw.toString("latin1");
    if (raw.length > MAXLINE) throw new LineTooLong("status line");
    if (!line) throw new RemoteDisconnected("Remote end closed connection without response");
    let version: string;
    let status: string;
    let reason: string;
    const parts = split(line, null, 2);
    if (parts.length >= 3) [version, status, reason] = parts as [string, string, string];
    else if (parts.length === 2) [version, status, reason] = [parts[0] as string, parts[1] as string, ""];
    else [version, status, reason] = ["", "", ""];
    if (!version.startsWith("HTTP/")) {
      this.closeConn();
      throw new BadStatusLine(line);
    }
    let code: number | bigint;
    try {
      code = pyIntFromStr(status);
    } catch (e) {
      if (e instanceof PyValueError) throw new BadStatusLine(line);
      throw e;
    }
    if (code < 100 || code > 999) throw new BadStatusLine(line);
    return [version, Number(code), reason];
  }

  /** begin(): the status line (1xx Continue skipped), the version, the headers, how the body ends. */
  async begin(): Promise<void> {
    if (this.headers !== null) return;
    let version: string;
    let status: number;
    let reason: string;
    let interim = 0;
    for (;;) {
      if (interim++ === MAXINTERIMRESPONSES) {
        throw new HTTPException(`got more than ${MAXINTERIMRESPONSES} interim responses`);
      }
      [version, status, reason] = await this.readStatus();
      if (status !== 100) break;
      await readHeaders(this.fp as SocketFile);
    }
    this.status = status;
    this.reason = strip(reason);
    if (version === "HTTP/1.0" || version === "HTTP/0.9") this.version = 10;
    else if (version.startsWith("HTTP/1.")) this.version = 11;
    else throw new UnknownProtocol(version);

    this.headers = await parseHeaders(this.fp as SocketFile);

    const trEnc = this.headers.get("transfer-encoding");
    if (trEnc && lower(trEnc) === "chunked") {
      this.chunked = true;
      this.chunkLeft = null;
    } else {
      this.chunked = false;
    }
    // will_close (_check_close) is not kept: urllib sends Connection: close and closes the socket itself.

    this.length = null;
    const length = this.headers.get("content-length");
    if (length && !this.chunked) {
      try {
        this.length = BigInt(pyIntFromStr(length));
      } catch (e) {
        if (!(e instanceof PyValueError)) throw e;
        this.length = null;
      }
      if (this.length !== null && this.length < 0n) this.length = null;
    } else {
      this.length = null;
    }
    if (status === 204 || status === 304 || (status >= 100 && status < 200) || this.method === "HEAD") {
      this.length = 0n;
    }
    const max = this.fp?.sock.limits.maxBytes ?? null;
    if (max !== null && this.length !== null && this.length > max) {
      throw new ResponseTooLarge(`the reply declares ${this.length} bytes, more than ${max}`);
    }
  }

  private closeConn(): void {
    const fp = this.fp;
    this.fp = null;
    fp?.close();
  }

  close(): void {
    if (this.fp) this.closeConn();
  }

  isclosed(): boolean {
    return this.fp === null;
  }

  /** read(amt=None): the body, or up to `amt` bytes of it. read(amt) returns a Content-Length body cut short
   * by EOF as it is; read() raises IncompleteRead. */
  async read(amt: number | null = null): Promise<Buffer> {
    try {
      return await this.readInner(amt);
    } catch (e) {
      this.close();
      throw e;
    }
  }

  private async readInner(amt: number | null): Promise<Buffer> {
    if (this.fp === null) return Buffer.alloc(0);
    if (this.method === "HEAD") {
      this.closeConn();
      return Buffer.alloc(0);
    }
    if (this.chunked) return this.readChunked(amt);
    if (amt !== null) {
      let want = BigInt(amt);
      if (this.length !== null && want > this.length) want = this.length;
      const s = await this.fp.read(want);
      if (!s.length && want) this.closeConn();
      else if (this.length !== null) {
        this.length -= BigInt(s.length);
        if (!this.length) this.closeConn();
      }
      return s;
    }
    let s: Buffer;
    if (this.length === null) {
      s = await this.fp.read();
    } else {
      try {
        s = await this.safeRead(this.length);
      } catch (e) {
        if (e instanceof IncompleteRead) this.closeConn();
        throw e;
      }
      this.length = 0n;
    }
    this.closeConn();
    return s;
  }

  private async readNextChunkSize(): Promise<bigint> {
    let line = await (this.fp as SocketFile).readline(MAXLINE + 1);
    if (line.length > MAXLINE) throw new LineTooLong("chunk size");
    const i = line.indexOf(0x3b); // b";"
    if (i >= 0) line = line.subarray(0, i);
    try {
      return intHex(line);
    } catch (e) {
      this.closeConn();
      throw e;
    }
  }

  private async readAndDiscardTrailer(): Promise<void> {
    let trailersRead = 0;
    for (;;) {
      const line = await (this.fp as SocketFile).readline(MAXLINE + 1);
      if (line.length > MAXLINE) throw new LineTooLong("trailer line");
      if (!line.length) break;
      if (isBlankLine(line)) break;
      // 3.11.18: trailers bounded as response headers are
      trailersRead += 1;
      if (trailersRead > MAXHEADERS) throw new HTTPException(`got more than ${MAXHEADERS} trailers`);
    }
  }

  private async getChunkLeft(): Promise<bigint | null> {
    let chunkLeft = this.chunkLeft;
    if (!chunkLeft) {
      if (chunkLeft !== null) await this.safeRead(2n); // the CRLF after a chunk, unchecked
      try {
        chunkLeft = await this.readNextChunkSize();
      } catch (e) {
        if (e instanceof PyValueError) throw new IncompleteRead(Buffer.alloc(0));
        throw e;
      }
      if (chunkLeft === 0n) {
        await this.readAndDiscardTrailer();
        this.closeConn();
        chunkLeft = null;
      }
      this.chunkLeft = chunkLeft;
    }
    return chunkLeft;
  }

  private async readChunked(amt: number | null): Promise<Buffer> {
    const value: Buffer[] = [];
    let left = amt === null ? null : BigInt(amt);
    try {
      for (;;) {
        const chunkLeft = await this.getChunkLeft();
        if (chunkLeft === null) break;
        if (left !== null && left <= chunkLeft) {
          value.push(await this.safeRead(left));
          this.chunkLeft = chunkLeft - left;
          break;
        }
        value.push(await this.safeRead(chunkLeft));
        if (left !== null) left -= chunkLeft;
        this.chunkLeft = 0n;
      }
      return Buffer.concat(value);
    } catch (e) {
      if (e instanceof IncompleteRead) throw new IncompleteRead(Buffer.concat(value));
      throw e;
    }
  }

  /** _safe_read(amt) as 3.11.18 has it: exactly `amt` bytes, read 1 MiB first and then in steps that at most
   * double what is read, or IncompleteRead(data, amt - len(data)); a declared size is never allocated whole. A
   * chunk size of -1 reads to EOF (fp.read(-1)); any other negative one is fp.read's ValueError, uncaught
   * (SocketFile.read). */
  private async safeRead(amt: bigint): Promise<Buffer> {
    const fp = this.fp as SocketFile;
    let cursize = amt < MIN_READ_BUF_SIZE ? amt : MIN_READ_BUF_SIZE;
    const first = await fp.read(cursize);
    if (BigInt(first.length) >= amt) return first;
    if (BigInt(first.length) < cursize) throw new IncompleteRead(first, amt - BigInt(first.length));
    const data = [first];
    let told = BigInt(first.length);
    for (;;) {
      // a geometric increase in read size (never more than doubling the data read so far per step)
      const rest = amt - cursize;
      const delta = cursize < rest ? cursize : rest;
      const piece = await fp.read(delta);
      data.push(piece);
      told += BigInt(piece.length);
      if (told >= amt) return Buffer.concat(data);
      cursize += delta;
      if (told < cursize) throw new IncompleteRead(Buffer.concat(data), amt - told);
    }
  }
}

/** _is_legal_header_name: rb'[^:\s][^:\r\n]*' fullmatch. */
function isLegalHeaderName(name: Buffer): boolean {
  if (!name.length) return false;
  const first = name[0] ?? 0;
  if (first === 0x3a || [0x20, 0x09, 0x0a, 0x0d, 0x0b, 0x0c].includes(first)) return false;
  for (const b of name.subarray(1)) if (b === 0x3a || b === 0x0d || b === 0x0a) return false;
  return true;
}

/** _is_illegal_header_value: rb'\n(?![ \t])|\r(?![ \t\n])' search. */
function isIllegalHeaderValue(value: Buffer): boolean {
  for (let i = 0; i < value.length; i++) {
    const next = value[i + 1];
    if (value[i] === 0x0a && next !== 0x20 && next !== 0x09) return true;
    if (value[i] === 0x0d && next !== 0x20 && next !== 0x09 && next !== 0x0a) return true;
  }
  return false;
}

/** The first character of `s` in [\x00-\x20\x7f] (with \x20 only when `space`), or null. */
function firstDisallowed(s: string, upTo: number): string | null {
  for (const c of s) {
    const code = c.charCodeAt(0);
    if (code <= upTo || code === 0x7f) return c;
  }
  return null;
}

/** http.client.HTTPConnection: the request writer. */
export class HTTPConnection {
  host: string;
  port: number | bigint;
  timeout: Timeout;
  limits: CallLimits;
  sock: PySocket | null = null;
  protected buffer: Buffer[] = [];
  protected method: string | null = null;
  protected tunnelHost: string | null = null;
  protected tunnelPort: number | bigint | null = null;
  protected tunnelHeaders: [string, string][] = [];
  protected defaultPort = HTTP_PORT;
  private state: "Idle" | "Request-started" | "Request-sent" = "Idle";

  constructor(host: string, timeout: Timeout, limits: CallLimits, defaultPort = HTTP_PORT) {
    this.timeout = timeout;
    this.limits = limits;
    this.defaultPort = defaultPort;
    [this.host, this.port] = this.getHostport(host, null);
    this.validateHost(this.host);
  }

  setTunnel(host: string, headers: [string, string][] = []): void {
    [this.tunnelHost, this.tunnelPort] = this.getHostport(host, null);
    this.tunnelHeaders = headers;
  }

  /** _get_hostport(host, port). Python's int() takes " 80", "+80", "8_0", and any size: a port no socket can use
   * goes on to getaddrinfo, which refuses it (gaierror), or past a C long raises OverflowError. */
  protected getHostport(host: string, port: number | bigint | null): [string, number | bigint] {
    if (port === null) {
      const i = host.lastIndexOf(":");
      const j = host.lastIndexOf("]");
      if (i > j) {
        try {
          port = pyIntFromStr(host.slice(i + 1));
        } catch (e) {
          if (!(e instanceof PyValueError)) throw e;
          if (host.slice(i + 1) === "") port = this.defaultPort;
          else throw new InvalidURL(`nonnumeric port: '${host.slice(i + 1)}'`);
        }
        host = host.slice(0, i);
      } else {
        port = this.defaultPort;
      }
    }
    if (host && host[0] === "[" && host[host.length - 1] === "]") host = host.slice(1, -1);
    return [host, port];
  }

  /** _tunnel(): CONNECT through the proxy, HTTP/1.0, no Host header (3.11). */
  protected async tunnel(): Promise<void> {
    const host = this.tunnelHost as string;
    // 3.11.18: the tunnel host and headers are checked as a request's are (ValueError, uncaught by urllib)
    const bad = firstDisallowed(host, 0x20);
    if (bad !== null) throw new PyValueError(`Tunnel host can't contain control characters ${pyRepr(host)}`);
    const wrapped = host.includes(":") && host[0] !== "[" ? `[${host}]` : host;
    const lines = [
      Buffer.from(`CONNECT ${encodeNarrow(wrapped, "ascii").toString("latin1")}:${this.tunnelPort} HTTP/1.0\r\n`),
    ];
    for (const [header, value] of this.tunnelHeaders) {
      const headerBytes = encodeNarrow(header, "latin-1");
      const valueBytes = encodeNarrow(value, "latin-1");
      if (!isLegalHeaderName(headerBytes)) throw new PyValueError(`Invalid header name ${pyRepr(headerBytes)}`);
      if (isIllegalHeaderValue(valueBytes)) throw new PyValueError(`Invalid header value ${pyRepr(valueBytes)}`);
      lines.push(Buffer.concat([headerBytes, Buffer.from(": "), valueBytes, Buffer.from("\r\n")]));
    }
    lines.push(Buffer.from("\r\n"));
    await this.send(Buffer.concat(lines));
    const response = new HTTPResponse(this.sock as PySocket, this.method);
    const [, code, message] = await response.readStatus();
    if (code !== 200) {
      this.close();
      throw new PyOSError(`Tunnel connection failed: ${code} ${strip(message)}`);
    }
    for (;;) {
      const line = await (response.fp as SocketFile).readline(MAXLINE + 1);
      if (line.length > MAXLINE) throw new LineTooLong("header line");
      if (!line.length) break;
      if (isBlankLine(line)) break;
    }
  }

  async connect(): Promise<void> {
    // Not ported: Python's setsockopt(TCP_NODELAY) right after connect raises EINVAL (transport) on macOS when
    // the connection was reset in between (a full accept queue), a race in Python itself (the harness's
    // backlog-full case is connection in most runs on both sides); here noDelay is a connect option.
    this.sock = await createConnection(this.host, this.port, this.timeout, this.limits);
    if (this.tunnelHost) await this.tunnel();
  }

  close(): void {
    this.state = "Idle";
    const sock = this.sock;
    if (sock) {
      this.sock = null;
      sock.close();
    }
  }

  async send(data: Buffer): Promise<void> {
    if (this.sock === null) await this.connect();
    await (this.sock as PySocket).sendall(data);
  }

  private output(s: Buffer): void {
    this.buffer.push(s);
  }

  private async sendOutput(messageBody: Buffer | null, encodeChunked = false): Promise<void> {
    this.buffer.push(Buffer.alloc(0), Buffer.alloc(0));
    const parts: Buffer[] = [];
    this.buffer.forEach((b, i) => {
      if (i) parts.push(Buffer.from("\r\n"));
      parts.push(b);
    });
    const msg = Buffer.concat(parts);
    this.buffer = [];
    // Python sends the head and then the body with two back-to-back sendall()s. Here they go in ONE write: Bun
    // flushes a second write a loop turn later, and that gap lets a server that reads the head with one recv()
    // and closes reset the connection, which drops the tail of its reply (measured on macOS: an 8 MiB reply
    // stalls, a read-to-EOF reply resets). A zero-length body is skipped, as Python skips it.
    const out: Buffer[] = [msg];
    if (messageBody !== null) {
      if (messageBody.length) {
        // chunked encoding (HTTP/1.1): `<size in hex>\r\n<chunk>\r\n`, the body being one chunk
        if (encodeChunked) out.push(Buffer.from(`${messageBody.length.toString(16).toUpperCase()}\r\n`));
        out.push(messageBody);
        if (encodeChunked) out.push(Buffer.from("\r\n"));
      }
      if (encodeChunked) out.push(Buffer.from("0\r\n\r\n")); // end chunked transfer
    }
    await this.send(out.length === 1 ? msg : Buffer.concat(out));
  }

  /** putrequest(method, url, skip_host, skip_accept_encoding). urllib always sends Host itself (skip_host). */
  putrequest(method: string, url: string, skipHost = false, skipAcceptEncoding = false): void {
    if (this.state !== "Idle") throw new HTTPException(this.state);
    this.state = "Request-started";
    this.validateMethod(method);
    this.method = method;
    url = url || "/";
    this.validatePath(url);
    const request = `${method} ${url} HTTP/1.1`;
    this.output(encodeNarrow(request, "ascii"));
    if (!skipHost) {
      // Only urllib calls this module's putrequest, and it always passes its own Host header.
      throw new Error("_pyhttp: putrequest without skip_host is not ported");
    }
    if (!skipAcceptEncoding) this.putheader("Accept-Encoding", "identity");
  }

  /** _contains_disallowed_method_pchar_re: [\x00-\x1f] (DEL is allowed in a method). */
  private validateMethod(method: string): void {
    const c = [...method].find((ch) => ch.charCodeAt(0) <= 0x1f) ?? null;
    if (c !== null) {
      throw new PyValueError(`method can't contain control characters. ${pyRepr(method)} (found at least ${pyRepr(c)})`);
    }
  }

  private validatePath(url: string): void {
    const c = firstDisallowed(url, 0x20);
    if (c !== null) {
      throw new InvalidURL(`URL can't contain control characters. ${pyRepr(url)} (found at least ${pyRepr(c)})`);
    }
  }

  private validateHost(host: string): void {
    const c = firstDisallowed(host, 0x20);
    if (c !== null) {
      throw new InvalidURL(`URL can't contain control characters. ${pyRepr(host)} (found at least ${pyRepr(c)})`);
    }
  }

  putheader(header: string, value: string): void {
    if (this.state !== "Request-started") throw new HTTPException("CannotSendHeader");
    const name = encodeNarrow(header, "ascii");
    if (!isLegalHeaderName(name)) throw new PyValueError(`Invalid header name ${pyRepr(name)}`);
    const v = encodeNarrow(value, "latin-1");
    if (isIllegalHeaderValue(v)) throw new PyValueError(`Invalid header value ${pyRepr(v)}`);
    this.output(Buffer.concat([name, Buffer.from(": "), v]));
  }

  async endheaders(messageBody: Buffer | null, encodeChunked = false): Promise<void> {
    if (this.state !== "Request-started") throw new HTTPException("CannotSendHeader");
    this.state = "Request-sent";
    await this.sendOutput(messageBody, encodeChunked);
  }

  /** request(method, url, body, headers, encode_chunked): `headers` in order. */
  async request(
    method: string,
    url: string,
    body: Buffer | null,
    headers: [string, string][],
    encodeChunked = false,
  ): Promise<void> {
    const names = new Set(headers.map(([k]) => lower(k)));
    this.putrequest(method, url, names.has("host"), names.has("accept-encoding"));
    if (!names.has("content-length")) {
      if (!names.has("transfer-encoding")) {
        encodeChunked = false;
        // _get_content_length: a bytes body's length; None with no body, except 0 for PATCH/POST/PUT. (A body
        // of unknown length, which would get Transfer-Encoding: chunked here, is never a bytes body.)
        const contentLength =
          body === null ? (METHODS_EXPECTING_BODY.has(method.toUpperCase()) ? 0 : null) : body.length;
        if (contentLength !== null) this.putheader("Content-Length", String(contentLength));
      }
    } else {
      encodeChunked = false;
    }
    for (const [hdr, value] of headers) this.putheader(hdr, value);
    await this.endheaders(body, encodeChunked);
  }

  async getresponse(): Promise<HTTPResponse> {
    if (this.state !== "Request-sent") throw new HTTPException(`ResponseNotReady: ${this.state}`);
    const response = new HTTPResponse(this.sock as PySocket, this.method);
    try {
      try {
        await response.begin();
      } catch (e) {
        if (e instanceof ConnectionError) this.close();
        throw e;
      }
      this.state = "Idle";
      return response;
    } catch (e) {
      response.close();
      throw e;
    }
  }
}

/** http.client.HTTPSConnection. */
export class HTTPSConnection extends HTTPConnection {
  private context: SSLContext;

  constructor(host: string, timeout: Timeout, limits: CallLimits, context: SSLContext | null) {
    super(host, timeout, limits, HTTPS_PORT);
    // With no context, http.client makes the default one and asks for ALPN http/1.1.
    this.context = context ?? { ...createDefaultContext(), alpn: ["http/1.1"] };
  }

  override async connect(): Promise<void> {
    await super.connect();
    const serverHostname = this.tunnelHost ? this.tunnelHost : this.host;
    this.sock = await wrapSocket(this.sock as PySocket, this.context, serverHostname);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 5. urllib.request (3.11.18; its changes since 3.11.14 are in the auth password managers and DataHandler,
// neither on this path).

/** str.capitalize(): the first character title-cased (not upper-cased: `ß` is `Ss`), the rest lower-cased. */
export function capitalize(s: string): string {
  const cps = Array.from(s);
  if (!cps.length) return s;
  return titleChar(cps[0] as string) + lower(cps.slice(1).join(""));
}

/** str.title() for a header name: a letter after a cased letter is lowered, any other letter title-cased. */
export function title(s: string): string {
  let out = "";
  let prevCased = false;
  for (const c of s) {
    const cased = c.toLowerCase() !== c.toUpperCase();
    out += cased ? (prevCased ? c.toLowerCase() : titleChar(c)) : c;
    prevCased = cased;
  }
  return out;
}

/** request_host(request): the URL's host, lowered, without a :port. */
function requestHost(request: Request): string {
  let host = urlparse(request.fullUrl).netloc;
  if (host === "") host = request.getHeader("Host", "") ?? "";
  // _cut_port_re = re.compile(r":\d+$", re.ASCII)
  const i = host.lastIndexOf(":");
  if (i !== -1 && isAsciiDigits(host.slice(i + 1))) host = host.slice(0, i);
  return lower(host);
}

/** urllib.request.Request. Header names are stored capitalize()d, as add_header does. */
export class Request {
  private fullUrl_ = "";
  fragment: string | null = null;
  type: string | null = null;
  host: string | null = null;
  selector = "";
  headers = new Map<string, string>();
  unredirectedHdrs = new Map<string, string>();
  private data_: Buffer | null = null;
  tunnelHost: string | null = null;
  originReqHost: string;
  unverifiable: boolean;
  method: string | null = null;
  timeout: Timeout = null;
  redirectDict: Map<string, number> | null = null;

  constructor(
    url: string,
    opts: {
      data?: Buffer | null;
      headers?: Iterable<[string, string]>;
      originReqHost?: string | null;
      unverifiable?: boolean;
      method?: string | null;
    } = {},
  ) {
    this.fullUrl = url;
    this.data = opts.data ?? null;
    for (const [key, value] of opts.headers ?? []) this.addHeader(key, value);
    this.originReqHost = opts.originReqHost ?? requestHost(this);
    this.unverifiable = opts.unverifiable ?? false;
    if (opts.method) this.method = opts.method;
  }

  get fullUrl(): string {
    return this.fragment ? `${this.fullUrl_}#${this.fragment}` : this.fullUrl_;
  }
  set fullUrl(url: string) {
    this.fullUrl_ = unwrap(url);
    [this.fullUrl_, this.fragment] = splittag(this.fullUrl_);
    this.parse();
  }

  get data(): Buffer | null {
    return this.data_;
  }
  set data(data: Buffer | null) {
    const same = data === null || this.data_ === null ? data === this.data_ : data.equals(this.data_);
    if (!same) {
      this.data_ = data;
      if (this.hasHeader("Content-length")) this.removeHeader("Content-length");
    }
  }

  private parse(): void {
    let rest: string;
    [this.type, rest] = splittype(this.fullUrl_);
    if (this.type === null) throw new PyValueError(`unknown url type: ${pyRepr(this.fullUrl)}`);
    [this.host, this.selector] = splithost(rest);
    if (this.host) this.host = unquote(this.host);
  }

  getMethod(): string {
    return this.method ?? (this.data !== null ? "POST" : "GET");
  }
  getFullUrl(): string {
    return this.fullUrl;
  }
  setProxy(host: string, type: string): void {
    if (this.type === "https" && !this.tunnelHost) {
      this.tunnelHost = this.host;
    } else {
      this.type = type;
      this.selector = this.fullUrl;
    }
    this.host = host;
  }
  hasProxy(): boolean {
    return this.selector === this.fullUrl;
  }
  addHeader(key: string, val: string): void {
    this.headers.set(capitalize(key), val);
  }
  addUnredirectedHeader(key: string, val: string): void {
    this.unredirectedHdrs.set(capitalize(key), val);
  }
  hasHeader(name: string): boolean {
    return this.headers.has(name) || this.unredirectedHdrs.has(name);
  }
  getHeader(name: string, fallback: string | null = null): string | null {
    return this.headers.get(name) ?? this.unredirectedHdrs.get(name) ?? fallback;
  }
  removeHeader(name: string): void {
    this.headers.delete(name);
    this.unredirectedHdrs.delete(name);
  }
  headerItems(): [string, string][] {
    const hdrs = new Map(this.unredirectedHdrs);
    for (const [k, v] of this.headers) hdrs.set(k, v);
    return [...hdrs];
  }
}

/** getproxies_environment(): <scheme>_proxy variables, lower case winning; HTTP_PROXY dropped under CGI. */
export function getproxiesEnvironment(env: Record<string, string | undefined> = process.env): Map<string, string> {
  const proxies = new Map<string, string>();
  const entries = Object.entries(env);
  for (const [n, value] of entries) {
    const name = lower(n);
    if (value && name.slice(-6) === "_proxy") proxies.set(name.slice(0, -6), value);
  }
  if ("REQUEST_METHOD" in env) proxies.delete("http");
  for (const [n, value] of entries) {
    if (n.slice(-6) === "_proxy") {
      const name = lower(n);
      if (value) proxies.set(name.slice(0, -6), value);
      else proxies.delete(name.slice(0, -6));
    }
  }
  return proxies;
}

/** proxy_bypass_environment(host, proxies): no_proxy's suffixes, or "*". */
export function proxyBypassEnvironment(host: string, proxies: Map<string, string>): boolean {
  const noProxy = proxies.get("no");
  if (noProxy === undefined) return false;
  if (noProxy === "*") return true;
  host = lower(host);
  const hostonly = splitport(host)[0];
  for (let name of noProxy.split(",")) {
    name = strip(name);
    if (name) {
      name = lower(lstripChars(name, "."));
      if (hostonly === name || host === name) return true;
      name = "." + name;
      if (hostonly.endsWith(name) || host.endsWith(name)) return true;
    }
  }
  return false;
}

/** _parse_proxy(proxy): [scheme, user, password, hostport]. */
function parseProxy(proxy: string): [string | null, string | null, string | null, string] {
  let [scheme, rScheme] = splittype(proxy);
  let authority: string;
  if (!rScheme.startsWith("/")) {
    scheme = null;
    authority = proxy;
  } else {
    if (!rScheme.startsWith("//")) throw new PyValueError(`proxy URL with no authority: ${pyRepr(proxy)}`);
    let end: number;
    if (rScheme.includes("@")) end = rScheme.indexOf("/", rScheme.indexOf("@"));
    else end = rScheme.indexOf("/", 2);
    authority = end === -1 ? rScheme.slice(2) : rScheme.slice(2, end);
  }
  const [userinfo, hostport] = splituser(authority);
  let user: string | null = null;
  let password: string | null = null;
  if (userinfo !== null) [user, password] = splitpasswd(userinfo);
  return [scheme, user, password, hostport];
}

/** The default opener's state for one urlopen: its HTTPS context and the proxies ProxyHandler read. */
interface Opener {
  context: SSLContext | null;
  proxies: Map<string, string>;
  redirects: Redirect[];
  limits: CallLimits;
}

/** One redirect a request met: what was asked, and where the reply pointed. */
export interface Redirect {
  status: number;
  method: string;
  /** Where it points: the URL without its query when followed, scheme://host[:port] when not. */
  url: string;
  followed: boolean;
}

/** [scheme, host, port] a request for `url` goes to, read by Request itself, so what is compared is what is dialled. */
function originOf(url: string): [string, string, number | null] {
  const req = new Request(url);
  const [host, port] = splitport(lower(req.host ?? ""));
  const scheme = req.type as string;
  return [scheme, host, port ? Number(port) : scheme === "https" ? 443 : scheme === "http" ? 80 : null];
}

/** Do both URLs name one origin: the same scheme, host and port? */
export function sameOrigin(a: string, b: string): boolean {
  const [x, y] = [originOf(a), originOf(b)];
  return x.every((part, i) => part === y[i]);
}

/** ProxyHandler.proxy_open(req, proxy, type): null to let the next handler open it. */
async function proxyOpen(opener: Opener, req: Request, proxy: string): Promise<HTTPResponse | null> {
  const origType = req.type as string;
  let [proxyType, user, password, hostport] = parseProxy(proxy);
  if (proxyType === null) proxyType = origType;
  // proxy_bypass(host): the environment's no_proxy whenever a *_proxy variable is set (always, here).
  if (req.host && proxyBypassEnvironment(req.host, getproxiesEnvironment())) return null;
  if (user && password) {
    const userPass = `${unquote(user)}:${unquote(password)}`;
    req.addHeader("Proxy-authorization", "Basic " + Buffer.from(utf8Encode(userPass)).toString("base64"));
  }
  hostport = unquote(hostport);
  req.setProxy(hostport, proxyType);
  if (origType === proxyType || origType === "https") return null;
  return open(opener, req, req.timeout);
}

/** AbstractHTTPHandler.do_request_(request). */
function doRequest(request: Request): Request {
  const host = request.host;
  if (!host) throw new URLError("no host given");
  if (request.data !== null) {
    if (!request.hasHeader("Content-type")) {
      request.addUnredirectedHeader("Content-type", "application/x-www-form-urlencoded");
    }
    if (!request.hasHeader("Content-length") && !request.hasHeader("Transfer-encoding")) {
      request.addUnredirectedHeader("Content-length", String(request.data.length));
    }
  }
  let selHost = host;
  if (request.hasProxy()) {
    const sel = splittype(request.selector)[1];
    selHost = splithost(sel)[0] as string;
  }
  if (!request.hasHeader("Host")) request.addUnredirectedHeader("Host", selHost);
  // OpenerDirector.addheaders: the User-Agent (docs/ts-port-handoff.md §4 item 4).
  for (const [name, value] of [["User-agent", `evalup/${HARNESS_VERSION}`]] as const) {
    if (!request.hasHeader(capitalize(name))) request.addUnredirectedHeader(capitalize(name), value);
  }
  return request;
}

/** AbstractHTTPHandler.do_open(http_class, req). */
async function doOpen(opener: Opener, secure: boolean, req: Request): Promise<HTTPResponse> {
  const host = req.host;
  if (!host) throw new URLError("no host given");
  const h = secure
    ? new HTTPSConnection(host, req.timeout, opener.limits, opener.context)
    : new HTTPConnection(host, req.timeout, opener.limits);
  const merged = new Map(req.unredirectedHdrs);
  for (const [k, v] of req.headers) if (!merged.has(k)) merged.set(k, v);
  merged.set("Connection", "close");
  const headers = new Map<string, string>();
  for (const [name, val] of merged) headers.set(title(name), val);
  if (req.tunnelHost) {
    const tunnelHeaders: [string, string][] = [];
    const proxyAuth = "Proxy-Authorization";
    if (headers.has(proxyAuth)) {
      tunnelHeaders.push([proxyAuth, headers.get(proxyAuth) as string]);
      headers.delete(proxyAuth);
    }
    h.setTunnel(req.tunnelHost, tunnelHeaders);
  }
  let r: HTTPResponse;
  try {
    try {
      await h.request(req.getMethod(), req.selector, req.data, [...headers], req.hasHeader("Transfer-encoding"));
    } catch (err) {
      if (err instanceof PyOSError) throw new URLError(err);
      throw err;
    }
    r = await h.getresponse();
  } catch (e) {
    h.close();
    throw e;
  }
  r.url = req.getFullUrl();
  r.msg = r.reason;
  return r;
}

/** HTTPRedirectHandler.redirect_request: the GET to follow, or HTTPError (3.11: 308 followed, HEAD -> GET). */
function redirectRequest(
  req: Request,
  fp: HTTPResponse,
  code: number,
  msg: string,
  headers: HTTPMessage,
  newurl: string,
): Request {
  const m = req.getMethod();
  const follow =
    ([301, 302, 303, 307, 308].includes(code) && (m === "GET" || m === "HEAD")) ||
    ([301, 302, 303].includes(code) && m === "POST");
  if (!follow) throw new HTTPError(req.fullUrl, code, msg, headers, fp);
  newurl = newurl.replaceAll(" ", "%20");
  const newheaders: [string, string][] = [];
  for (const [k, v] of req.headers) {
    if (lower(k) !== "content-length" && lower(k) !== "content-type") newheaders.push([k, v]);
  }
  return new Request(newurl, { headers: newheaders, originReqHost: req.originReqHost, unverifiable: true });
}

const MAX_REPEATS = 4;
const MAX_REDIRECTIONS = 10;
const INF_MSG =
  "The HTTP server returned a redirect error that would lead to an infinite loop.\n" +
  "The last 30x error message was:\n";

/** HTTPRedirectHandler.http_error_302 (and 301, 303, 307, 308): the redirected response, or null. Unlike urllib, a
 * redirect to another origin is never followed: every header of the request, credentials included, would go with
 * it, and its reply would be read as the app's. It is the HTTPError of its own 30x instead. */
async function httpError302(
  opener: Opener,
  req: Request,
  fp: HTTPResponse,
  code: number,
  msg: string,
  headers: HTTPMessage,
): Promise<HTTPResponse | null> {
  let newurl: string;
  if (headers.has("location")) newurl = headers.get("location") as string;
  else if (headers.has("uri")) newurl = headers.get("uri") as string;
  else return null;
  const urlparts = urlparse(newurl);
  if (!["http", "https", "ftp", ""].includes(urlparts.scheme)) {
    throw new HTTPError(newurl, code, `${msg} - Redirection to url '${newurl}' is not allowed`, headers, fp);
  }
  const parts = urlparts.tuple();
  if (!urlparts.path && urlparts.netloc) parts[2] = "/";
  newurl = urlunparse(parts);
  newurl = quote(newurl, PUNCTUATION, "iso-8859-1");
  newurl = urljoin(req.fullUrl, newurl);
  if (!sameOrigin(req.fullUrl, newurl)) {
    const url = newurl.slice(0, newurl.indexOf(":")) + "://" + splituser(new Request(newurl).host ?? "")[1];
    opener.redirects.push({ status: code, method: req.getMethod(), url, followed: false });
    throw new HTTPError(req.fullUrl, code, msg, headers, fp);
  }
  // Where it points, without the query, which can hold what the app keeps private.
  const url = urlunsplit([...urlsplit(newurl).tuple().slice(0, 3), "", ""] as [string, string, string, string, string]);
  const met: Redirect = { status: code, method: req.getMethod(), url, followed: false };
  opener.redirects.push(met);
  const next = redirectRequest(req, fp, code, msg, headers, newurl);
  let visited: Map<string, number>;
  if (req.redirectDict !== null) {
    visited = next.redirectDict = req.redirectDict;
    if ((visited.get(newurl) ?? 0) >= MAX_REPEATS || visited.size >= MAX_REDIRECTIONS) {
      throw new HTTPError(req.fullUrl, code, INF_MSG + msg, headers, fp);
    }
  } else {
    visited = next.redirectDict = req.redirectDict = new Map<string, number>();
  }
  visited.set(newurl, (visited.get(newurl) ?? 0) + 1);
  met.followed = true;
  await fp.read();
  fp.close();
  return open(opener, next, req.timeout);
}

/** HTTPErrorProcessor.http_response, then OpenerDirector.error's chain: the redirect handler for a 30x, else
 * HTTPDefaultErrorHandler's HTTPError. */
async function httpResponse(opener: Opener, request: Request, response: HTTPResponse): Promise<HTTPResponse> {
  const [code, msg, hdrs] = [response.code, response.msg, response.info()];
  if (!(code >= 200 && code < 300)) {
    if ([301, 302, 303, 307, 308].includes(code)) {
      const result = await httpError302(opener, request, response, code, msg, hdrs);
      if (result) return result;
    }
    throw new HTTPError(request.fullUrl, code, msg, hdrs, response);
  }
  return response;
}

/** OpenerDirector._open's chains: ProxyHandler (order 100) for a proxied type, then the type's handler, then
 * UnknownHandler. */
async function openChain(opener: Opener, req: Request): Promise<HTTPResponse> {
  const protocol = req.type as string;
  const proxy = opener.proxies.get(protocol);
  if (proxy !== undefined) {
    const result = await proxyOpen(opener, req, proxy);
    if (result) return result;
  }
  if (protocol === "http") return doOpen(opener, false, req);
  if (protocol === "https") return doOpen(opener, true, req);
  // FileHandler, FTPHandler and DataHandler are not ported (see the header); UnknownHandler for the rest.
  throw new URLError(`unknown url type: ${protocol}`);
}

/** OpenerDirector.open(req, timeout). */
async function open(opener: Opener, req: Request, timeout: Timeout): Promise<HTTPResponse> {
  req.timeout = timeout;
  const protocol = req.type;
  if (protocol === "http" || protocol === "https") req = doRequest(req);
  let response = await openChain(opener, req);
  if (protocol === "http" || protocol === "https") response = await httpResponse(opener, req, response);
  return response;
}

/** urllib.request.urlopen(url, data=None, timeout, context=None). An HTTPError is a reply (a status); any
 * other failure is raised as Python raises it. The response's body is read with `await response.read()`. A redirect
 * is followed only within the request's origin; each one met is appended to `redirects`. `timeout` bounds each socket
 * operation, as Python's does; `limits` bounds the call, the reading of the response's body included. */
export async function urlopen(
  url: string | Request,
  opts: { data?: Buffer | null; timeout?: Timeout; context?: SSLContext | null; redirects?: Redirect[];
    limits?: CallLimits } = {},
): Promise<HTTPResponse> {
  const opener: Opener = {
    context: opts.context ?? null, proxies: getproxiesEnvironment(), redirects: opts.redirects ?? [],
    limits: opts.limits ?? NO_LIMITS,
  };
  let req: Request;
  if (typeof url === "string") {
    req = new Request(url, { data: opts.data ?? null });
  } else {
    req = url;
    if (opts.data !== undefined && opts.data !== null) req.data = opts.data;
  }
  return open(opener, req, opts.timeout ?? null);
}
