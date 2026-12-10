// HTTP cookies for the cookie conversation style: the part of CPython 3.11's `http.cookiejar` that run_cases and
// converse execute, ported function for function (docs/ts-port-handoff.md, stage 3, lane C).
//
// Shared module, not a CLI, and new: Python has no `_cookiejar.py`, it imports the standard library. Who uses what:
//
//   run_cases  `CookieJar()` with the default `DefaultCookiePolicy`; `jar.extract_cookies(_CookieResponse(values),
//              urllib.request.Request(url))`, where `_CookieResponse.info()` is an `email.message.Message` holding
//              one `Set-Cookie` per raw value; `jar.add_cookie_header(Request(url))`, then the probe's
//              `get_header("Cookie")`.
//   converse   `LWPCookieJar(path)`, `.save(ignore_discard=True, ignore_expires=True)`, `.load(...)` likewise,
//              `.filename`.
//
// So this file holds, besides the jar: `Request` (the part of `urllib.request.Request` the jar reads), `Message`
// (`email.message.Message` under the compat32 policy: `msg[name] = value` and `get_all`), and the `urllib.parse`
// functions they call (`urlsplit`, `quote`, `unquote`, `unwrap`, `_splittype`, `_splithost`, `_splittag`), with the
// `ipaddress` check `urlsplit` makes on a bracketed host. Only the default policy's settings are reachable, so
// `DefaultCookiePolicy` takes no arguments; its attributes keep their names and the branches that read them stay.
//
// Python's `time.time()` is `hooks.time()`, so a test fixes the clock (CPython's tests patch `time.time`; so does
// the side-by-side harness). It is also the clock `_str2time` reads for a two-digit year's century, through
// `time.localtime`: here the local year of `new Date()`, which follows TZ as Python does.
//
// Exceptions keep Python's class names (`ValueError`, `TypeError`, `OverflowError`, `AttributeError`, `KeyError`,
// `LoadError`). Where `http.cookiejar` swallows every exception (`make_cookies`, `_really_load`) it first calls
// `_warn_unhandled_exception`, which emits a `UserWarning` whose text holds a traceback; `hooks.warn` gets the
// exception instead, and by default writes `UserWarning: http.cookiejar bug!` and the exception's name and message
// to stderr, once per distinct text, as Python's default warning filter shows a repeated warning once. The stderr
// text is not Python's (it has no traceback).
import { compile, A as RE_ASCII, I as RE_I, DOTALL as RE_S, X as RE_X } from "./_pyre.ts";
import { writeStderr } from "./_common.ts";
import { PyOverflowError, PyTypeError, PyValueError, pyIntFromStr } from "./_pynum.ts";
import {
  cpLen,
  cpSlice,
  lower,
  lstrip,
  pyRepr,
  pyStr,
  readText,
  rstrip,
  sortedStrs,
  strip,
  upper,
  utf8Decode,
  utf8Encode,
} from "./_pystr.ts";
import { closeSync, openSync, writeSync } from "node:fs";

// ---------------------------------------------------------------------------------------------------------------
// Python's exceptions that the module raises and the numeric modules do not define.

export class PyAttributeError extends Error {
  override name = "AttributeError";
}
export class PyKeyError extends Error {
  override name = "KeyError";
}
/** http.cookiejar.LoadError, an OSError. */
export class LoadError extends Error {
  override name = "LoadError";
}
/** OSError with an errno, as utcfromtimestamp raises it when gmtime() fails. */
export class PyOSError extends Error {
  override name = "OSError";
}

// ---------------------------------------------------------------------------------------------------------------
// The clock and the warning, for tests to replace.

const shownWarnings = new Set<string>();

function defaultWarn(err: unknown): void {
  const what = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const text = `UserWarning: http.cookiejar bug!\n${what}\n`;
  if (shownWarnings.has(text)) return;
  shownWarnings.add(text);
  writeStderr(text);
}

export const hooks: { time: () => number; warn: (err: unknown) => void } = {
  /** time.time(): seconds since the epoch, a float. */
  time: () => Date.now() / 1000,
  /** What `_warn_unhandled_exception` reports, with the exception being handled. */
  warn: defaultWarn,
};

const debug = false;

function _debug(..._args: unknown[]): void {
  if (!debug) return;
}

const DEFAULT_HTTP_PORT = "80";
const MISSING_FILENAME_TEXT = "a filename was not supplied (nor was the CookieJar instance initialised with one)";

function _warn_unhandled_exception(err: unknown): void {
  hooks.warn(err);
}

// ---------------------------------------------------------------------------------------------------------------
// The small pieces of Python the module leans on.

function startswith(s: string, prefix: string): boolean {
  return s.startsWith(prefix);
}

function endswith(s: string, suffix: string): boolean {
  return s.endsWith(suffix);
}

/** str.isascii(). */
function isascii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

/** int(text) for a str: a bigint, ValueError as Python words it. */
function intOf(text: string): bigint {
  return BigInt(pyIntFromStr(text));
}

/** str.isdigit() for an ASCII str: every character 0-9, and at least one. */
function isDecimalAscii(s: string): boolean {
  if (!s) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x30 || c > 0x39) return false;
  }
  return true;
}

/** A cookie's version where Python compares it with an int: None there is a TypeError. */
function ver(cookie: Cookie): bigint {
  if (cookie.version === null) throw new PyTypeError("'>' not supported between instances of 'NoneType' and 'int'");
  return cookie.version;
}

/** int(text) succeeds. */
function isIntStr(text: string): boolean {
  try {
    pyIntFromStr(text);
    return true;
  } catch (e) {
    if (e instanceof PyValueError) return false;
    throw e;
  }
}

/** str.partition(sep). */
function partition(s: string, sep: string): [string, string, string] {
  const i = s.indexOf(sep);
  if (i < 0) return [s, "", ""];
  return [s.slice(0, i), sep, s.slice(i + sep.length)];
}

/** str.rpartition(sep). */
function rpartition(s: string, sep: string): [string, string, string] {
  const i = s.lastIndexOf(sep);
  if (i < 0) return ["", "", s];
  return [s.slice(0, i), sep, s.slice(i + sep.length)];
}

/** float(int) then int(): the int a float holds, as a JS number. OverflowError past the float range. */
function intFloat(x: number | bigint): number {
  if (typeof x === "bigint") {
    const f = Number(x);
    if (!Number.isFinite(f)) throw new PyOverflowError("int too large to convert to float");
    return f;
  }
  if (Number.isNaN(x)) throw new PyValueError("cannot convert float NaN to integer");
  if (!Number.isFinite(x)) throw new PyOverflowError("cannot convert float infinity to integer");
  return Math.trunc(x) + 0;
}

/** Python's truthiness for an attribute that is a bool, a str or None. */
function truthy(x: boolean | string | null | undefined): boolean {
  return x !== null && x !== undefined && x !== false && x !== "";
}

// ---------------------------------------------------------------------------------------------------------------
// Date/time conversion

const EPOCH_YEAR = 1970;
const MAXYEAR = 9999;

/** calendar.timegm. */
function timegm(tt: readonly number[]): number {
  const [year, month, day, hour, minute, second] = tt as [number, number, number, number, number, number];
  const days = Date.UTC(year, month - 1, 1) / 86400000 + day - 1;
  const hours = days * 24 + hour;
  const minutes = hours * 60 + minute;
  return minutes * 60 + second;
}

function _timegm(tt: readonly number[]): number | null {
  const [year, month, mday, hour, min, sec] = tt as [number, number, number, number, number, number];
  if (
    year >= EPOCH_YEAR &&
    1 <= month &&
    month <= 12 &&
    1 <= mday &&
    mday <= 31 &&
    0 <= hour &&
    hour <= 24 &&
    0 <= min &&
    min <= 59 &&
    0 <= sec &&
    sec <= 61
  ) {
    return timegm(tt);
  }
  return null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LOWER = MONTHS.map((month) => month.toLowerCase());

/** datetime.datetime.utcfromtimestamp(t) for the t the jar passes (an int as a float): its fields, or Python's
 * error: OverflowError past time_t, OSError when gmtime() cannot hold the year, ValueError past year 9999. */
function utcfromtimestamp(t: number): [number, number, number, number, number, number] {
  if (!Number.isFinite(t) || t >= 9223372036854775808 || t < -9223372036854775808) {
    throw new PyOverflowError("timestamp out of range for platform time_t");
  }
  const secs = Math.floor(t);
  const days = Math.floor(secs / 86400);
  const rem = secs - days * 86400;
  // civil_from_days (H. Hinnant), exact in doubles for |days| < 2^53 / 146097.
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  if (y - 1900 > 2147483647 || y - 1900 < -2147483648) {
    throw new PyOSError("[Errno 84] Value too large to be stored in data type");
  }
  if (y < 1 || y > MAXYEAR) throw new PyValueError(`year ${y} is out of range`);
  return [y, m, d, Math.floor(rem / 3600), Math.floor((rem % 3600) / 60), rem % 60];
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

/** Return a string representing time in seconds since epoch, t, like "YYYY-MM-DD hh:mm:ssZ" (UTC). */
export function time2isoz(t: number | null = null): string {
  const [year, month, day, hour, minute, second] = utcfromtimestamp(t === null ? hooks.time() : t);
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)} ${pad(hour, 2)}:${pad(minute, 2)}:${pad(second, 2)}Z`;
}

const UTC_ZONES = new Set(["GMT", "UTC", "UT", "Z"]);

const TIMEZONE_RE = compile(String.raw`^([-+])?(\d\d?):?(\d\d)?$`, RE_ASCII);

function offset_from_tz_string(tz: string): number | null {
  let offset: number | null = null;
  if (UTC_ZONES.has(tz)) {
    offset = 0;
  } else {
    const m = TIMEZONE_RE.search(tz);
    if (m) {
      offset = 3600 * Number(intOf(m.group(2) ?? ""));
      if (m.group(3)) offset = offset + 60 * Number(intOf(m.group(3) ?? ""));
      if (m.group(1) === "-") offset = -offset;
    }
  }
  return offset;
}

function _str2time(
  day: string | null,
  mon: string | null,
  yrText: string | null,
  hr: string | null,
  min: string | null,
  sec: string | null,
  tz: string | null,
): number | null {
  const yrBig = intOf(yrText ?? "");
  if (yrBig > BigInt(MAXYEAR)) return null;
  let yr = Number(yrBig);

  // translate month name to number
  // month numbers start with 1 (January)
  let monN: number;
  const idx = MONTHS_LOWER.indexOf(lower(mon ?? ""));
  if (idx >= 0) {
    monN = idx + 1;
  } else {
    // maybe it's already a number
    let imon: bigint;
    try {
      imon = intOf(mon ?? "");
    } catch (e) {
      if (e instanceof PyValueError) return null;
      throw e;
    }
    if (1n <= imon && imon <= 12n) monN = Number(imon);
    else return null;
  }

  // make sure clock elements are defined
  const dayN = Number(intOf(day ?? ""));
  const hrN = hr === null ? 0 : Number(intOf(hr));
  const minN = min === null ? 0 : Number(intOf(min));
  const secN = sec === null ? 0 : Number(intOf(sec));

  if (yr < 1000) {
    // find "obvious" year
    const cur_yr = new Date(hooks.time() * 1000).getFullYear();
    let m = cur_yr % 100;
    const tmp = yr;
    yr = yr + cur_yr - m;
    m = m - tmp;
    if (Math.abs(m) > 50) {
      if (m > 0) yr = yr + 100;
      else yr = yr - 100;
    }
  }

  // convert UTC time tuple to seconds since epoch (not timezone-adjusted)
  let t = _timegm([yr, monN, dayN, hrN, minN, secN]);

  if (t !== null) {
    // adjust time using timezone string, to get absolute time since epoch
    if (tz === null) tz = "UTC";
    tz = upper(tz);
    const offset = offset_from_tz_string(tz);
    if (offset === null) return null;
    t = t - offset;
  }

  return t;
}

const STRICT_DATE_RE = compile(
  String.raw`^[SMTWF][a-z][a-z], (\d\d) ([JFMASOND][a-z][a-z]) ` + String.raw`(\d\d\d\d) (\d\d):(\d\d):(\d\d) GMT$`,
  RE_ASCII,
);
const WEEKDAY_RE = compile(String.raw`^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)[a-z]*,?\s*`, RE_I | RE_ASCII);
const LOOSE_HTTP_DATE_RE = compile(
  String.raw`^
    (\d\d?)            # day
       (?:\s+|[-\/])
    (\w+)              # month
        (?:\s+|[-\/])
    (\d+)              # year
    (?:
          (?:\s+|:)    # separator before clock
       (\d\d?):(\d\d)  # hour:min
       (?::(\d\d))?    # optional seconds
    )?                 # optional clock
       \s*
    (?:
       ([-+]?\d{2,4}|(?![APap][Mm]\b)[A-Za-z]+) # timezone
       \s*
    )?
    (?:
       \(\w+\)         # ASCII representation of timezone in parens.
       \s*
    )?$`,
  RE_X | RE_ASCII,
);

/** Returns time in seconds since epoch of time represented by a string, or null (http.cookiejar.http2time). */
export function http2time(text: string): number | null {
  // fast exit for strictly conforming string
  let m = STRICT_DATE_RE.search(text);
  if (m) {
    const g = m.groups() as string[];
    const monIdx = MONTHS_LOWER.indexOf(lower(g[1] ?? ""));
    if (monIdx < 0) throw new PyValueError(`${pyRepr(lower(g[1] ?? ""))} is not in list`);
    const mon = monIdx + 1;
    const tt = [
      Number(intOf(g[2] ?? "")),
      mon,
      Number(intOf(g[0] ?? "")),
      Number(intOf(g[3] ?? "")),
      Number(intOf(g[4] ?? "")),
      Number(intOf(g[5] ?? "")),
    ];
    return _timegm(tt);
  }

  // No, we need some messy parsing...

  // clean up
  text = lstrip(text);
  text = WEEKDAY_RE.sub("", text, 1); // Useless weekday

  // loose regexp parse
  m = LOOSE_HTTP_DATE_RE.search(text);
  if (m === null) return null; // bad format
  const [day, mon, yr, hr, min, sec, tz] = m.groups();

  return _str2time(day ?? null, mon ?? null, yr ?? null, hr ?? null, min ?? null, sec ?? null, tz ?? null);
}

const ISO_DATE_RE = compile(
  String.raw`^
    (\d{4})              # year
       [-\/]?
    (\d\d?)              # numerical month
       [-\/]?
    (\d\d?)              # day
   (?:
         (?:\s+|[-:Tt])  # separator before clock
      (\d\d?):?(\d\d)    # hour:min
      (?::?(\d\d(?:\.\d*)?))?  # optional seconds (and fractional)
   )?                    # optional clock
      \s*
   (?:
      ([-+]?\d\d?:?(:?\d\d)?
       |Z|z)             # timezone  (Z is "zero meridian", i.e. GMT)
      \s*
   )?$`,
  RE_X | RE_ASCII,
);

/** As for http2time, but parses the ISO 8601 formats (http.cookiejar.iso2time). */
export function iso2time(text: string): number | null {
  // clean up
  text = lstrip(text);

  // loose regexp parse
  const m = ISO_DATE_RE.search(text);
  if (m === null) return null; // bad format
  // XXX there's an extra bit of the timezone I'm ignoring here: is
  //   this the right thing to do?
  const [yr, mon, day, hr, min, sec, tz] = m.groups();

  return _str2time(day ?? null, mon ?? null, yr ?? null, hr ?? null, min ?? null, sec ?? null, tz ?? null);
}

// ---------------------------------------------------------------------------------------------------------------
// Header parsing

type Pair = [string, string | null];

/** Return unmatched part of a match: the string without the match's span (code points). */
function unmatched(match: { span(): [number, number]; string: string }): string {
  const [start, end] = match.span();
  return cpSlice(match.string, 0, start) + cpSlice(match.string, end);
}

const HEADER_TOKEN_RE = compile(String.raw`^\s*([^=\s;,]+)`);
const HEADER_QUOTED_VALUE_RE = compile(String.raw`^\s*=\s*\"([^\"\\]*(?:\\.[^\"\\]*)*)\"`);
const HEADER_VALUE_RE = compile(String.raw`^\s*=\s*([^\s;,]*)`);
const HEADER_ESCAPE_RE = compile(String.raw`\\(.)`);
const HEADER_JUNK_RE = compile(String.raw`^[=\s;]*`);

/** Parse header values into a list of lists containing key,value pairs (http.cookiejar.split_header_words). */
export function splitHeaderWords(header_values: readonly string[]): Pair[][] {
  const result: Pair[][] = [];
  for (let text of header_values) {
    const orig_text = text;
    let pairs: Pair[] = [];
    while (text) {
      let m = HEADER_TOKEN_RE.search(text);
      if (m) {
        text = unmatched(m);
        const name = m.group(1) ?? "";
        let value: string | null;
        m = HEADER_QUOTED_VALUE_RE.search(text);
        if (m) {
          // quoted value
          text = unmatched(m);
          value = m.group(1) ?? "";
          value = HEADER_ESCAPE_RE.sub(String.raw`\1`, value);
        } else {
          m = HEADER_VALUE_RE.search(text);
          if (m) {
            // unquoted value
            text = unmatched(m);
            value = m.group(1) ?? "";
            value = rstrip(value);
          } else {
            // no value, a lone token
            value = null;
          }
        }
        pairs.push([name, value]);
      } else if (startswith(lstrip(text), ",")) {
        // concatenated headers, as per RFC 2616 section 4.2
        text = cpSlice(lstrip(text), 1);
        if (pairs.length) result.push(pairs);
        pairs = [];
      } else {
        // skip junk
        const [non_junk, nr_junk_chars] = HEADER_JUNK_RE.subn("", text);
        if (!(nr_junk_chars > 0)) {
          throw new Error(`AssertionError: split_header_words bug: '${orig_text}', '${text}', ${pyRepr(pairs)}`);
        }
        text = non_junk;
      }
    }
    if (pairs.length) result.push(pairs);
  }
  return result;
}

const HEADER_JOIN_ESCAPE_RE = compile(String.raw`([\"\\])`);
const HEADER_WORD_RE = compile(String.raw`^\w+$`);

/** Do the inverse (almost) of the conversion done by split_header_words (http.cookiejar.join_header_words). */
export function joinHeaderWords(lists: readonly (readonly Pair[])[]): string {
  const headers: string[] = [];
  for (const pairs of lists) {
    const attr: string[] = [];
    for (let [k, v] of pairs) {
      if (v !== null) {
        if (!HEADER_WORD_RE.search(v)) {
          v = HEADER_JOIN_ESCAPE_RE.sub(String.raw`\\\1`, v); // escape " and \
          v = `"${v}"`;
        }
        k = `${k}=${v}`;
      }
      attr.push(k);
    }
    if (attr.length) headers.push(attr.join("; "));
  }
  return headers.join(", ");
}

function strip_quotes(text: string): string {
  if (startswith(text, '"')) text = text.slice(1);
  if (endswith(text, '"')) text = text.slice(0, -1);
  return text;
}

/** One parsed Netscape attribute: its value is a str, None, or (for expires) seconds or None. */
type NsValue = string | number | null;
type NsPair = [string, NsValue];

/** A header value as compat32's get_all returns it: a str, or a Header for a value holding surrogates. */
export class Header {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
}

/** Ad-hoc parser for Netscape protocol cookie-attributes (http.cookiejar.parse_ns_headers). */
export function parseNsHeaders(ns_headers: readonly (string | Header)[]): NsPair[][] {
  const known_attrs = [
    "expires",
    "domain",
    "path",
    "secure",
    // RFC 2109 attrs (may turn up in Netscape cookies, too)
    "version",
    "port",
    "max-age",
  ];

  const result: NsPair[][] = [];
  for (const ns_header of ns_headers) {
    const pairs: NsPair[] = [];
    let version_set = false;

    if (ns_header instanceof Header) throw new PyAttributeError("'Header' object has no attribute 'split'");
    // XXX: The following does not strictly adhere to RFCs in that empty
    // names and values are legal (the former will only appear once and will
    // be overwritten if multiple occurrences are present). This is
    // mostly to deal with backwards compatibility.
    const params = ns_header.split(";");
    for (let ii = 0; ii < params.length; ii++) {
      const param = strip(params[ii] ?? "");

      const [keyText, sep, valText] = partition(param, "=");
      let key = strip(keyText);

      if (!key) {
        if (ii === 0) break;
        else continue;
      }

      // allow for a distinction between present and empty and missing
      // altogether
      let val: NsValue = sep ? strip(valText) : null;

      if (ii !== 0) {
        const lc = lower(key);
        if (known_attrs.includes(lc)) key = lc;

        if (key === "version") {
          // This is an RFC 2109 cookie.
          if (val !== null) val = strip_quotes(val);
          version_set = true;
        } else if (key === "expires") {
          // convert expires date to seconds since epoch
          if (val !== null) val = http2time(strip_quotes(val)); // None if invalid
        }
      }
      pairs.push([key, val]);
    }

    if (pairs.length) {
      if (!version_set) pairs.push(["version", "0"]);
      result.push(pairs);
    }
  }

  return result;
}

const IPV4_RE = compile(String.raw`\.\d+$`, RE_ASCII);

/** Return True if text is a host domain name. */
export function isHDN(text: string): boolean {
  // XXX
  // This may well be wrong.  Which RFC is HDN defined in, if any (for
  //  the purposes of RFC 2965)?
  // For the current implementation, what about IPv6?  Remember to look
  //  at other uses of IPV4_RE also, if change this.
  if (IPV4_RE.search(text)) return false;
  if (text === "") return false;
  if (startswith(text, ".") || endswith(text, ".")) return false;
  return true;
}

/** Return True if domain A domain-matches domain B, according to RFC 2965. */
export function domainMatch(A: string, B: string): boolean {
  // Note that, if A or B are IP addresses, the only relevant part of the
  // definition of the domain-match algorithm is the direct string-compare.
  A = lower(A);
  B = lower(B);
  if (A === B) return true;
  if (!isHDN(A)) return false;
  const i = A.lastIndexOf(B);
  if (i === -1 || i === 0) {
    // A does not have form NB, or N is the empty string
    return false;
  }
  if (!startswith(B, ".")) return false;
  if (!isHDN(B.slice(1))) return false;
  return true;
}

/** Return True if text is a sort-of-like a host domain name. For accepting/blocking domains. */
function liberal_is_HDN(text: string): boolean {
  if (IPV4_RE.search(text)) return false;
  return true;
}

/** For blocking/accepting domains. A and B may be host domain names or IP addresses. */
function user_domain_match(A: string, B: string): boolean {
  A = lower(A);
  B = lower(B);
  if (!(liberal_is_HDN(A) && liberal_is_HDN(B))) {
    if (A === B) {
      // equal IP addresses
      return true;
    }
    return false;
  }
  const initial_dot = startswith(B, ".");
  if (initial_dot && endswith(A, B)) return true;
  if (!initial_dot && A === B) return true;
  return false;
}

const cut_port_re = compile(String.raw`:\d+$`, RE_ASCII);

/** Return request-host, as defined by RFC 2965, lowercased. */
export function requestHost(request: Request): string {
  const url = request.getFullUrl();
  let host = urlparseNetloc(url);
  if (host === "") host = request.getHeader("Host", "") ?? "";

  // remove port, if present
  host = cut_port_re.sub("", host, 1);
  return lower(host);
}

/** Return a tuple (request-host, effective request-host name), both lowercased. */
export function effRequestHost(request: Request): [string, string] {
  const req_host = requestHost(request);
  let erhn = req_host;
  if (req_host.indexOf(".") === -1 && !IPV4_RE.search(req_host)) erhn = req_host + ".local";
  return [req_host, erhn];
}

/** Path component of request-URI, as defined by RFC 2965. */
export function requestPath(request: Request): string {
  const url = request.getFullUrl();
  const parts = urlsplit(url);
  let path = escapePath(parts.path);
  if (!startswith(path, "/")) {
    // fix bad RFC 2396 absoluteURI
    path = "/" + path;
  }
  return path;
}

export function requestPort(request: Request): string | null {
  const host = request.host;
  if (host === null) throw new PyAttributeError("'NoneType' object has no attribute 'find'");
  const i = host.indexOf(":");
  let port: string;
  if (i >= 0) {
    port = host.slice(i + 1);
    if (!isIntStr(port)) {
      _debug("nonnumeric port: '%s'", port);
      return null;
    }
  } else {
    port = DEFAULT_HTTP_PORT;
  }
  return port;
}

// Characters in addition to A-Z, a-z, 0-9, '_', '.', and '-' that don't
// need to be escaped to form a valid HTTP URL (RFCs 2396 and 1738).
const HTTP_PATH_SAFE = "%/;:@&=+$,!~*'()";
const ESCAPED_CHAR_RE = compile(String.raw`%([0-9a-fA-F][0-9a-fA-F])`);

function uppercase_escaped_char(match: { group(n: number): string | null }): string {
  return `%${upper(match.group(1) ?? "")}`;
}

/** Escape any invalid characters in HTTP URL, and uppercase all escapes. */
export function escapePath(path: string): string {
  // There's no knowing what character encoding was used to create URLs
  // containing %-escapes, but since we have to pick one to escape invalid
  // path characters, we pick UTF-8, as recommended in the HTML 4.0
  // specification.
  path = quote(path, HTTP_PATH_SAFE);
  path = ESCAPED_CHAR_RE.sub(uppercase_escaped_char, path);
  return path;
}

/** Return reach of host h, as defined by RFC 2965, section 1. */
export function reach(h: string): string {
  let i = h.indexOf(".");
  if (i >= 0) {
    // a = h[:i]  # this line is only here to show what a is
    const b = h.slice(i + 1);
    i = b.indexOf(".");
    if (isHDN(h) && (i >= 0 || b === "local")) return "." + b;
  }
  return h;
}

/** RFC 2965, section 3.3.6: an unverifiable transaction to a third-party host. */
export function isThirdParty(request: Request): boolean {
  const req_host = requestHost(request);
  if (!domainMatch(req_host, reach(request.originReqHost))) return true;
  else return false;
}

// ---------------------------------------------------------------------------------------------------------------
// Cookie

/** An attribute that Python holds as a bool, or as the str a header gave it. */
export type Flag = boolean | string;

/** HTTP Cookie: both Netscape and RFC 2965 cookies, a plain holder of attributes (http.cookiejar.Cookie). */
export class Cookie {
  version: bigint | null;
  name: string;
  value: string | null;
  port: string | null;
  port_specified: Flag;
  domain: string;
  domain_specified: Flag;
  domain_initial_dot: Flag;
  path: string | null;
  path_specified: Flag;
  secure: Flag;
  /** An int, held as the float Python's int(float(expires)) is. */
  expires: number | null;
  discard: Flag;
  comment: string | null;
  comment_url: string | null;
  rfc2109: boolean;
  _rest: Map<string, string | null>;

  constructor(
    version: string | bigint | null,
    name: string,
    value: string | null,
    port: string | null,
    port_specified: Flag,
    domain: string | null,
    domain_specified: Flag,
    domain_initial_dot: Flag,
    path: string | null,
    path_specified: Flag,
    secure: Flag,
    expires: number | bigint | null,
    discard: Flag,
    comment: string | null,
    comment_url: string | null,
    rest: Map<string, string | null>,
    rfc2109 = false,
  ) {
    let v: bigint | null = null;
    if (version !== null) v = typeof version === "bigint" ? version : intOf(version);
    let e: number | null = null;
    if (expires !== null) e = intFloat(expires);
    if (port === null && port_specified === true) {
      throw new PyValueError("if port is None, port_specified must be false");
    }

    this.version = v;
    this.name = name;
    this.value = value;
    this.port = port;
    this.port_specified = port_specified;
    // normalise case, as per RFC 2965 section 3.3.3
    if (domain === null) throw new PyAttributeError("'NoneType' object has no attribute 'lower'");
    this.domain = lower(domain);
    this.domain_specified = domain_specified;
    // Sigh.  We need to know whether the domain given in the
    // cookie-attribute had an initial dot, in order to follow RFC 2965
    // (as clarified in draft errata).  Needed for the returned $Domain
    // value.
    this.domain_initial_dot = domain_initial_dot;
    this.path = path;
    this.path_specified = path_specified;
    this.secure = secure;
    this.expires = e;
    this.discard = discard;
    this.comment = comment;
    this.comment_url = comment_url;
    this.rfc2109 = rfc2109;

    this._rest = new Map(rest);
  }

  has_nonstandard_attr(name: string): boolean {
    return this._rest.has(name);
  }

  get_nonstandard_attr(name: string, defaultValue: string | null = null): string | null {
    return this._rest.has(name) ? (this._rest.get(name) ?? null) : defaultValue;
  }

  set_nonstandard_attr(name: string, value: string | null): void {
    this._rest.set(name, value);
  }

  isExpired(now: number | null = null): boolean {
    if (now === null) now = hooks.time();
    if (this.expires !== null && this.expires <= now) return true;
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Policy

/** Implements the standard rules for accepting and returning cookies (http.cookiejar.DefaultCookiePolicy), with
 * the constructor's defaults: the only settings the callers use. */
export class DefaultCookiePolicy {
  static readonly DomainStrictNoDots = 1;
  static readonly DomainStrictNonDomain = 2;
  static readonly DomainRFC2965Match = 4;

  static readonly DomainLiberal = 0;
  static readonly DomainStrict = 1 | 2;

  readonly netscape = true;
  readonly rfc2965 = false;
  readonly rfc2109_as_netscape: boolean | null = null;
  readonly hide_cookie2 = false;
  readonly strict_domain = false;
  readonly strict_rfc2965_unverifiable = true;
  readonly strict_ns_unverifiable = false;
  readonly strict_ns_domain: number = DefaultCookiePolicy.DomainLiberal;
  readonly strict_ns_set_initial_dollar = false;
  readonly strict_ns_set_path = false;
  readonly secure_protocols: readonly string[] = ["https", "wss"];
  private readonly _blocked_domains: readonly string[] = [];
  private readonly _allowed_domains: readonly string[] | null = null;
  _now = 0;

  isBlocked(domain: string): boolean {
    for (const blocked_domain of this._blocked_domains) {
      if (user_domain_match(domain, blocked_domain)) return true;
    }
    return false;
  }

  isNotAllowed(domain: string): boolean {
    if (this._allowed_domains === null) return false;
    for (const allowed_domain of this._allowed_domains) {
      if (user_domain_match(domain, allowed_domain)) return false;
    }
    return true;
  }

  /** If it returns false, the cookie is refused. */
  setOk(cookie: Cookie, request: Request): boolean {
    _debug(" - checking cookie %s=%s", cookie.name, cookie.value);

    for (const fn of [
      this.set_ok_version,
      this.set_ok_verifiability,
      this.set_ok_name,
      this.set_ok_path,
      this.set_ok_domain,
      this.set_ok_port,
    ]) {
      if (!fn.call(this, cookie, request)) return false;
    }

    return true;
  }

  set_ok_version(cookie: Cookie, _request: Request): boolean {
    if (cookie.version === null) {
      // Version is always set to 0 by parse_ns_headers if it's a Netscape
      // cookie, so this must be an invalid RFC 2965 cookie.
      _debug("   Set-Cookie2 without version attribute (%s=%s)", cookie.name, cookie.value);
      return false;
    }
    if (cookie.version > 0n && !this.rfc2965) {
      _debug("   RFC 2965 cookies are switched off");
      return false;
    } else if (cookie.version === 0n && !this.netscape) {
      _debug("   Netscape cookies are switched off");
      return false;
    }
    return true;
  }

  set_ok_verifiability(cookie: Cookie, request: Request): boolean {
    if (request.unverifiable && isThirdParty(request)) {
      const version = ver(cookie);
      if (version > 0n && this.strict_rfc2965_unverifiable) {
        _debug("   third-party RFC 2965 cookie during unverifiable transaction");
        return false;
      } else if (version === 0n && this.strict_ns_unverifiable) {
        _debug("   third-party Netscape cookie during unverifiable transaction");
        return false;
      }
    }
    return true;
  }

  set_ok_name(cookie: Cookie, _request: Request): boolean {
    // Try and stop servers setting V0 cookies designed to hack other
    // servers that know both V0 and V1 protocols.
    if (cookie.version === 0n && this.strict_ns_set_initial_dollar && startswith(cookie.name, "$")) {
      _debug("   illegal name (starts with '$'): '%s'", cookie.name);
      return false;
    }
    return true;
  }

  set_ok_path(cookie: Cookie, request: Request): boolean {
    if (truthy(cookie.path_specified)) {
      const req_path = requestPath(request);
      const version = ver(cookie);
      if (
        (version > 0n || (version === 0n && this.strict_ns_set_path)) &&
        !this.pathReturnOk(cookie.path ?? "", request)
      ) {
        _debug("   path attribute %s is not a prefix of request path %s", cookie.path, req_path);
        return false;
      }
    }
    return true;
  }

  set_ok_domain(cookie: Cookie, request: Request): boolean {
    if (this.isBlocked(cookie.domain)) {
      _debug("   domain %s is in user block-list", cookie.domain);
      return false;
    }
    if (this.isNotAllowed(cookie.domain)) {
      _debug("   domain %s is not in user allow-list", cookie.domain);
      return false;
    }
    if (truthy(cookie.domain_specified)) {
      const [req_host, erhn] = effRequestHost(request);
      const domain = cookie.domain;
      const version = ver(cookie);
      if (this.strict_domain && domain.split(".").length - 1 >= 2) {
        // XXX This should probably be compared with the Konqueror
        // (kcookiejar.cpp) and Mozilla implementations, but it's a
        // losing battle.
        const i = domain.lastIndexOf(".");
        const j = i <= 0 ? -1 : domain.lastIndexOf(".", i - 1);
        if (j === 0) {
          // domain like .foo.bar
          const tld = domain.slice(i + 1);
          const sld = domain.slice(j + 1, i);
          if (
            [
              "co",
              "ac",
              "com",
              "edu",
              "org",
              "net",
              "gov",
              "mil",
              "int",
              "aero",
              "biz",
              "cat",
              "coop",
              "info",
              "jobs",
              "mobi",
              "museum",
              "name",
              "pro",
              "travel",
              "eu",
            ].includes(lower(sld)) &&
            cpLen(tld) === 2
          ) {
            // domain like .co.uk
            _debug("   country-code second level domain %s", domain);
            return false;
          }
        }
      }
      let undotted_domain: string;
      if (startswith(domain, ".")) undotted_domain = domain.slice(1);
      else undotted_domain = domain;
      const embedded_dots = undotted_domain.indexOf(".") >= 0;
      if (!embedded_dots && !endswith(erhn, ".local")) {
        _debug("   non-local domain %s contains no embedded dot", domain);
        return false;
      }
      if (version === 0n) {
        if (
          !(endswith(erhn, domain) || endswith(erhn, `${undotted_domain}.local`)) &&
          !startswith(erhn, ".") &&
          !endswith("." + erhn, domain)
        ) {
          _debug("   effective request-host %s (even with added initial dot) does not end with %s", erhn, domain);
          return false;
        }
      }
      if (version > 0n || this.strict_ns_domain & DefaultCookiePolicy.DomainRFC2965Match) {
        if (!domainMatch(erhn, domain)) {
          _debug("   effective request-host %s does not domain-match %s", erhn, domain);
          return false;
        }
      }
      if (version > 0n || this.strict_ns_domain & DefaultCookiePolicy.DomainStrictNoDots) {
        const n = cpLen(domain);
        const host_prefix = n === 0 ? "" : cpSlice(req_host, 0, -n);
        if (host_prefix.indexOf(".") >= 0 && !IPV4_RE.search(req_host)) {
          _debug("   host prefix %s for domain %s contains a dot", host_prefix, domain);
          return false;
        }
      }
    }
    return true;
  }

  set_ok_port(cookie: Cookie, request: Request): boolean {
    if (truthy(cookie.port_specified)) {
      let req_port = requestPort(request);
      if (req_port === null) req_port = "80";
      let found = false;
      for (const p of (cookie.port ?? "").split(",")) {
        if (!isIntStr(p)) {
          _debug("   bad port %s (not numeric)", p);
          return false;
        }
        if (p === req_port) {
          found = true;
          break;
        }
      }
      if (!found) {
        _debug("   request port (%s) not found in %s", req_port, cookie.port);
        return false;
      }
    }
    return true;
  }

  /** If it returns false, the cookie is not returned to the server. */
  returnOk(cookie: Cookie, request: Request): boolean {
    // Path has already been checked by .path_return_ok(), and domain
    // blocking done by .domain_return_ok().
    _debug(" - checking cookie %s=%s", cookie.name, cookie.value);

    for (const fn of [
      this.return_ok_version,
      this.return_ok_verifiability,
      this.return_ok_secure,
      this.return_ok_expires,
      this.return_ok_port,
      this.return_ok_domain,
    ]) {
      if (!fn.call(this, cookie, request)) return false;
    }
    return true;
  }

  return_ok_version(cookie: Cookie, _request: Request): boolean {
    const version = ver(cookie);
    if (version > 0n && !this.rfc2965) {
      _debug("   RFC 2965 cookies are switched off");
      return false;
    } else if (version === 0n && !this.netscape) {
      _debug("   Netscape cookies are switched off");
      return false;
    }
    return true;
  }

  return_ok_verifiability(cookie: Cookie, request: Request): boolean {
    if (request.unverifiable && isThirdParty(request)) {
      const version = ver(cookie);
      if (version > 0n && this.strict_rfc2965_unverifiable) {
        _debug("   third-party RFC 2965 cookie during unverifiable transaction");
        return false;
      } else if (version === 0n && this.strict_ns_unverifiable) {
        _debug("   third-party Netscape cookie during unverifiable transaction");
        return false;
      }
    }
    return true;
  }

  return_ok_secure(cookie: Cookie, request: Request): boolean {
    if (truthy(cookie.secure) && !this.secure_protocols.includes(request.type)) {
      _debug("   secure cookie with non-secure request");
      return false;
    }
    return true;
  }

  return_ok_expires(cookie: Cookie, _request: Request): boolean {
    if (cookie.isExpired(this._now)) {
      _debug("   cookie expired");
      return false;
    }
    return true;
  }

  return_ok_port(cookie: Cookie, request: Request): boolean {
    if (cookie.port) {
      let req_port = requestPort(request);
      if (req_port === null) req_port = "80";
      let found = false;
      for (const p of cookie.port.split(",")) {
        if (p === req_port) {
          found = true;
          break;
        }
      }
      if (!found) {
        _debug("   request port %s does not match cookie port %s", req_port, cookie.port);
        return false;
      }
    }
    return true;
  }

  return_ok_domain(cookie: Cookie, request: Request): boolean {
    const [req_host, erhn] = effRequestHost(request);
    const domain = cookie.domain;
    const version = ver(cookie);

    let dotdomain: string;
    if (domain && !startswith(domain, ".")) dotdomain = "." + domain;
    else dotdomain = domain;

    // strict check of non-domain cookies: Mozilla does this, MSIE5 doesn't
    if (
      version === 0n &&
      this.strict_ns_domain & DefaultCookiePolicy.DomainStrictNonDomain &&
      !truthy(cookie.domain_specified) &&
      domain !== erhn
    ) {
      _debug("   cookie with unspecified domain does not string-compare equal to request domain");
      return false;
    }

    if (version > 0n && !domainMatch(erhn, domain)) {
      _debug("   effective request-host name %s does not domain-match RFC 2965 cookie domain %s", erhn, domain);
      return false;
    }
    if (version === 0n && !endswith("." + erhn, dotdomain)) {
      _debug("   request-host %s does not match Netscape cookie domain %s", req_host, domain);
      return false;
    }
    return true;
  }

  domainReturnOk(domain: string, request: Request): boolean {
    // Liberal check of.  This is here as an optimization to avoid
    // having to load lots of MSIE cookie files unless necessary.
    let [req_host, erhn] = effRequestHost(request);
    if (!startswith(req_host, ".")) req_host = "." + req_host;
    if (!startswith(erhn, ".")) erhn = "." + erhn;
    let dotdomain: string;
    if (domain && !startswith(domain, ".")) dotdomain = "." + domain;
    else dotdomain = domain;
    if (!(endswith(req_host, dotdomain) || endswith(erhn, dotdomain))) return false;

    if (this.isBlocked(domain)) {
      _debug("   domain %s is in user block-list", domain);
      return false;
    }
    if (this.isNotAllowed(domain)) {
      _debug("   domain %s is not in user allow-list", domain);
      return false;
    }

    return true;
  }

  pathReturnOk(path: string, request: Request): boolean {
    _debug("- checking cookie path=%s", path);
    const req_path = requestPath(request);
    const pathlen = cpLen(path);
    if (req_path === path) return true;
    else if (startswith(req_path, path) && (endswith(path, "/") || cpSlice(req_path, pathlen, pathlen + 1) === "/")) {
      return true;
    }

    _debug("  %s does not path-match %s", req_path, path);
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The jar

/** Iterates over the nested mapping, depth-first (http.cookiejar.deepvalues), over a snapshot of each level. */
function* deepvalues(mapping: Map<string, Map<string, Map<string, Cookie>>>): Generator<Cookie> {
  for (const byPath of [...mapping.values()]) {
    for (const byName of [...byPath.values()]) {
      for (const cookie of [...byName.values()]) yield cookie;
    }
  }
}

/** standard.get(key, Absent): undefined is Absent. */
type Standard = Map<string, string | number | bigint | boolean | null>;
type CookieTuple = [string, string | null, Standard, Map<string, string | null>];

const NON_WORD_RE = compile(String.raw`\W`);
const QUOTE_RE = compile(String.raw`([\"\\])`);
const MAGIC_RE = compile(String.raw`^\#LWP-Cookies-(\d+\.\d+)`, RE_ASCII);
const PORT_SPACE_RE = compile(String.raw`\s+`);

/** What extract_cookies reads off a response: `info()`, a Message of its headers. */
export interface ResponseLike {
  info(): Message;
}

/** Collection of HTTP cookies (http.cookiejar.CookieJar), under the default policy. */
export class CookieJar {
  _policy: DefaultCookiePolicy;
  _cookies: Map<string, Map<string, Map<string, Cookie>>>;
  _now = 0;

  constructor() {
    this._policy = new DefaultCookiePolicy();
    this._cookies = new Map();
  }

  private _cookies_for_domain(domain: string, request: Request): Cookie[] {
    const cookies: Cookie[] = [];
    if (!this._policy.domainReturnOk(domain, request)) return [];
    _debug("Checking %s for cookies to return", domain);
    const cookies_by_path = this._cookies.get(domain) ?? new Map<string, Map<string, Cookie>>();
    for (const [path, cookies_by_name] of cookies_by_path) {
      if (!this._policy.pathReturnOk(path, request)) continue;
      for (const cookie of cookies_by_name.values()) {
        if (!this._policy.returnOk(cookie, request)) {
          _debug("   not returning cookie");
          continue;
        }
        _debug("   it's a match");
        cookies.push(cookie);
      }
    }
    return cookies;
  }

  /** Return a list of cookies to be returned to server. */
  private _cookies_for_request(request: Request): Cookie[] {
    const cookies: Cookie[] = [];
    for (const domain of this._cookies.keys()) cookies.push(...this._cookies_for_domain(domain, request));
    return cookies;
  }

  /** Return a list of cookie-attributes to be returned to server, like ['foo="bar"; $Path="/"', ...]. */
  private _cookie_attrs(cookies: Cookie[]): string[] {
    // add cookies in order of most specific (ie. longest) path first
    cookies.sort((a, b) => cpLen(b.path ?? "") - cpLen(a.path ?? ""));

    let version_set = false;

    const attrs: string[] = [];
    for (const cookie of cookies) {
      // set version of Cookie header
      const version = ver(cookie);
      if (!version_set) {
        version_set = true;
        if (version > 0n) attrs.push(`$Version=${version}`);
      }

      // quote cookie value if necessary
      // (not for Netscape protocol, which already has any quotes
      //  intact, due to the poorly-specified Netscape Cookie: syntax)
      let value: string | null;
      if (cookie.value !== null && NON_WORD_RE.search(cookie.value) && version > 0n) {
        value = QUOTE_RE.sub(String.raw`\\\1`, cookie.value);
      } else {
        value = cookie.value;
      }

      // add cookie-attributes to be returned in Cookie header
      if (cookie.value === null) attrs.push(cookie.name);
      else attrs.push(`${cookie.name}=${value}`);
      if (version > 0n) {
        if (truthy(cookie.path_specified)) attrs.push(`$Path="${cookie.path}"`);
        if (startswith(cookie.domain, ".")) {
          let domain = cookie.domain;
          if (!truthy(cookie.domain_initial_dot) && startswith(domain, ".")) domain = domain.slice(1);
          attrs.push(`$Domain="${domain}"`);
        }
        if (cookie.port !== null) {
          let p = "$Port";
          if (truthy(cookie.port_specified)) p = p + `="${cookie.port}"`;
          attrs.push(p);
        }
      }
    }

    return attrs;
  }

  /** Add correct Cookie: header to request (urllib.request.Request object). */
  addCookieHeader(request: Request): void {
    _debug("add_cookie_header");
    this._policy._now = this._now = Math.floor(hooks.time());

    const cookies = this._cookies_for_request(request);

    const attrs = this._cookie_attrs(cookies);
    if (attrs.length) {
      if (!request.hasHeader("Cookie")) request.addUnredirectedHeader("Cookie", attrs.join("; "));
    }

    // if necessary, advertise that we know RFC 2965
    if (this._policy.rfc2965 && !this._policy.hide_cookie2 && !request.hasHeader("Cookie2")) {
      for (const cookie of cookies) {
        if (cookie.version !== 1n) {
          request.addUnredirectedHeader("Cookie2", '$Version="1"');
          break;
        }
      }
    }

    this.clearExpiredCookies();
  }

  /** Return list of tuples containing normalised cookie information. */
  private _normalized_cookie_tuples(attrs_set: readonly (readonly NsPair[])[]): CookieTuple[] {
    const cookie_tuples: CookieTuple[] = [];

    const boolean_attrs = ["discard", "secure"];
    const value_attrs = ["version", "expires", "max-age", "domain", "path", "port", "comment", "commenturl"];

    for (const cookie_attrs of attrs_set) {
      const [name, value] = cookie_attrs[0] as [string, string | null];

      // Note: expiry time is normalised to seconds since epoch.  V0
      // cookies should have the Expires cookie-attribute, and V1 cookies
      // should have Max-Age, but since V1 includes RFC 2109 cookies (and
      // since V0 cookies may be a mish-mash of Netscape and RFC 2109), we
      // accept either (but prefer Max-Age).
      let max_age_set = false;

      let bad_cookie = false;

      const standard: Standard = new Map();
      const rest = new Map<string, string | null>();
      for (const [k0, v0] of cookie_attrs.slice(1)) {
        let k = k0;
        let v: string | number | bigint | boolean | null = v0;
        const lc = lower(k);
        // don't lose case distinction for unknown fields
        if (value_attrs.includes(lc) || boolean_attrs.includes(lc)) k = lc;
        if (boolean_attrs.includes(k) && v === null) {
          // boolean cookie-attribute is present, but has no value
          // (like "discard", rather than "port=80")
          v = true;
        }
        if (standard.has(k)) {
          // only first value is significant
          continue;
        }
        if (k === "domain") {
          if (v === null) {
            _debug("   missing value for domain attribute");
            bad_cookie = true;
            break;
          }
          // RFC 2965 section 3.3.3
          v = lower(v as string);
        }
        if (k === "expires") {
          if (max_age_set) {
            // Prefer max-age to expires (like Mozilla)
            continue;
          }
          if (v === null) {
            _debug("   missing or invalid value for expires attribute: treating as session cookie");
            continue;
          }
        }
        if (k === "max-age") {
          max_age_set = true;
          if (v === null) {
            throw new PyTypeError("int() argument must be a string, a bytes-like object or a real number, not 'NoneType'");
          }
          let age: bigint;
          try {
            age = intOf(v as string);
          } catch (e) {
            if (!(e instanceof PyValueError)) throw e;
            _debug("   missing or invalid (non-numeric) value for max-age attribute");
            bad_cookie = true;
            break;
          }
          // convert RFC 2965 Max-Age to seconds since epoch
          // XXX Strictly you're supposed to follow RFC 2616
          //   age-calculation rules.  Remember that zero Max-Age
          //   is a request to discard (old and new) cookie, though.
          k = "expires";
          v = BigInt(this._now) + age;
        }
        if (value_attrs.includes(k) || boolean_attrs.includes(k)) {
          if (v === null && !["port", "comment", "commenturl"].includes(k)) {
            _debug("   missing value for %s attribute", k);
            bad_cookie = true;
            break;
          }
          standard.set(k, v);
        } else {
          rest.set(k, v as string | null);
        }
      }

      if (bad_cookie) continue;

      cookie_tuples.push([name, value, standard, rest]);
    }

    return cookie_tuples;
  }

  private _cookie_from_cookie_tuple(tup: CookieTuple, request: Request): Cookie | null {
    // standard is dict of standard cookie-attributes, rest is dict of the
    // rest of them
    const [name, value, standard, rest] = tup;

    let domain = standard.get("domain") as string | undefined;
    let path = standard.get("path") as string | undefined;
    let port = standard.get("port") as string | null | undefined;
    let expires = standard.get("expires") as number | bigint | undefined;

    // set the easy defaults
    let version: bigint | null = null;
    const versionText = standard.has("version") ? (standard.get("version") as string | null) : null;
    if (versionText !== null) {
      try {
        version = intOf(versionText);
      } catch (e) {
        if (e instanceof PyValueError) return null; // invalid version, ignore cookie
        throw e;
      }
    }
    const secure = (standard.has("secure") ? standard.get("secure") : false) as Flag;
    // (discard is also set if expires is Absent)
    let discard = (standard.has("discard") ? standard.get("discard") : false) as Flag;
    const comment = (standard.has("comment") ? standard.get("comment") : null) as string | null;
    const comment_url = (standard.has("commenturl") ? standard.get("commenturl") : null) as string | null;

    // set default path
    let path_specified: boolean;
    if (path !== undefined && path !== "") {
      path_specified = true;
      path = escapePath(path);
    } else {
      path_specified = false;
      path = requestPath(request);
      const i = path.lastIndexOf("/");
      if (i !== -1) {
        if (version === 0n) {
          // Netscape spec parts company from reality here
          path = path.slice(0, i);
        } else {
          path = path.slice(0, i + 1);
        }
      }
      if (path.length === 0) path = "/";
    }

    // set default domain
    const domain_specified = domain !== undefined;
    // but first we have to remember whether it starts with a dot
    let domain_initial_dot = false;
    if (domain_specified) domain_initial_dot = startswith(domain as string, ".");
    if (domain === undefined) {
      const [, erhn] = effRequestHost(request);
      domain = erhn;
    } else if (!startswith(domain, ".")) {
      domain = "." + domain;
    }

    // set default port
    let port_specified = false;
    if (port !== undefined) {
      if (port === null) {
        // Port attr present, but has no value: default to request port.
        // Cookie should then only be sent back on that port.
        port = requestPort(request);
      } else {
        port_specified = true;
        port = PORT_SPACE_RE.sub("", port);
      }
    } else {
      // No port attr present.  Cookie can be sent back on any port.
      port = null;
    }

    // set default expires and discard
    if (expires === undefined) {
      expires = undefined;
      discard = true;
    } else if (expires <= this._now) {
      // Expiry date in past is request to delete cookie.  This can't be
      // in DefaultCookiePolicy, because can't delete cookies there.
      try {
        this.clear(domain, path, name);
      } catch (e) {
        if (!(e instanceof PyKeyError)) throw e;
      }
      _debug("Expiring cookie, domain='%s', path='%s', name='%s'", domain, path, name);
      return null;
    }

    return new Cookie(
      version,
      name,
      value,
      port,
      port_specified,
      domain,
      domain_specified,
      domain_initial_dot,
      path,
      path_specified,
      secure,
      expires ?? null,
      discard,
      comment,
      comment_url,
      rest,
    );
  }

  private _cookies_from_attrs_set(attrs_set: readonly (readonly NsPair[])[], request: Request): Cookie[] {
    const cookie_tuples = this._normalized_cookie_tuples(attrs_set);

    const cookies: Cookie[] = [];
    for (const tup of cookie_tuples) {
      const cookie = this._cookie_from_cookie_tuple(tup, request);
      if (cookie) cookies.push(cookie);
    }
    return cookies;
  }

  private _process_rfc2109_cookies(cookies: Cookie[]): void {
    let rfc2109_as_ns = this._policy.rfc2109_as_netscape;
    if (rfc2109_as_ns === null) rfc2109_as_ns = !this._policy.rfc2965;
    for (const cookie of cookies) {
      if (cookie.version === 1n) {
        cookie.rfc2109 = true;
        if (rfc2109_as_ns) {
          // treat 2109 cookies as Netscape cookies rather than
          // as RFC2965 cookies
          cookie.version = 0n;
        }
      }
    }
  }

  /** Return sequence of Cookie objects extracted from response object. */
  makeCookies(response: ResponseLike, request: Request): Cookie[] {
    // get cookie-attributes for RFC 2965 and Netscape protocols
    const headers = response.info();
    const rfc2965_hdrs = headers.getAll("Set-Cookie2", []) ?? [];
    const ns_hdrs = headers.getAll("Set-Cookie", []) ?? [];
    this._policy._now = this._now = Math.floor(hooks.time());

    const rfc2965 = this._policy.rfc2965;
    const netscape = this._policy.netscape;

    if (
      (!rfc2965_hdrs.length && !ns_hdrs.length) ||
      (!ns_hdrs.length && !rfc2965) ||
      (!rfc2965_hdrs.length && !netscape) ||
      (!netscape && !rfc2965)
    ) {
      return []; // no relevant cookie headers: quick exit
    }

    let cookies: Cookie[];
    try {
      cookies = this._cookies_from_attrs_set(
        splitHeaderWords(
          rfc2965_hdrs.map((h) => {
            if (h instanceof Header) throw new PyTypeError("expected string or bytes-like object, got 'Header'");
            return h;
          }),
        ),
        request,
      );
    } catch (e) {
      _warn_unhandled_exception(e);
      cookies = [];
    }

    if (ns_hdrs.length && netscape) {
      let ns_cookies: Cookie[];
      try {
        // RFC 2109 and Netscape cookies
        ns_cookies = this._cookies_from_attrs_set(parseNsHeaders(ns_hdrs), request);
      } catch (e) {
        _warn_unhandled_exception(e);
        ns_cookies = [];
      }
      this._process_rfc2109_cookies(ns_cookies);

      // Look for Netscape cookies (from Set-Cookie headers) that match
      // corresponding RFC 2965 cookies (from Set-Cookie2 headers).
      // For each match, keep the RFC 2965 cookie and ignore the Netscape
      // cookie (RFC 2965 section 9.1).  Actually, RFC 2109 cookies are
      // bundled in with the Netscape cookies for this purpose, which is
      // reasonable behaviour.
      if (rfc2965) {
        const lookup = new Set<string>();
        const keyOf = (c: Cookie): string => `${c.domain}\0${c.path}\0${c.name}`;
        for (const cookie of cookies) lookup.add(keyOf(cookie));
        ns_cookies = ns_cookies.filter((ns_cookie) => !lookup.has(keyOf(ns_cookie)));
      }

      if (ns_cookies.length) cookies.push(...ns_cookies);
    }

    return cookies;
  }

  /** Set a cookie, without checking whether or not it should be set. */
  setCookie(cookie: Cookie): void {
    const c = this._cookies;
    if (!c.has(cookie.domain)) c.set(cookie.domain, new Map());
    const c2 = c.get(cookie.domain) as Map<string, Map<string, Cookie>>;
    const path = cookie.path as string;
    if (!c2.has(path)) c2.set(path, new Map());
    const c3 = c2.get(path) as Map<string, Cookie>;
    c3.set(cookie.name, cookie);
  }

  /** Extract cookies from response, where allowable given the request. */
  extractCookies(response: ResponseLike, request: Request): void {
    for (const cookie of this.makeCookies(response, request)) {
      if (this._policy.setOk(cookie, request)) {
        _debug(" setting cookie: %s", cookie);
        this.setCookie(cookie);
      }
    }
  }

  /** Clear some cookies: all, a domain's, a domain and path's, or one by name. KeyError if none matches. */
  clear(domain: string | null = null, path: string | null = null, name: string | null = null): void {
    if (name !== null) {
      if (domain === null || path === null) {
        throw new PyValueError("domain and path must be given to remove a cookie by name");
      }
      const byPath = this._cookies.get(domain);
      if (byPath === undefined) throw new PyKeyError(pyRepr(domain));
      const byName = byPath.get(path);
      if (byName === undefined) throw new PyKeyError(pyRepr(path));
      if (!byName.delete(name)) throw new PyKeyError(pyRepr(name));
    } else if (path !== null) {
      if (domain === null) throw new PyValueError("domain must be given to remove cookies by path");
      const byPath = this._cookies.get(domain);
      if (byPath === undefined) throw new PyKeyError(pyRepr(domain));
      if (!byPath.delete(path)) throw new PyKeyError(pyRepr(path));
    } else if (domain !== null) {
      if (!this._cookies.delete(domain)) throw new PyKeyError(pyRepr(domain));
    } else {
      this._cookies = new Map();
    }
  }

  /** Discard all expired cookies. */
  clearExpiredCookies(): void {
    const now = hooks.time();
    for (const cookie of this) {
      if (cookie.isExpired(now)) this.clear(cookie.domain, cookie.path, cookie.name);
    }
  }

  [Symbol.iterator](): Generator<Cookie> {
    return deepvalues(this._cookies);
  }

  /** len(jar). */
  get length(): number {
    let i = 0;
    for (const _cookie of this) i = i + 1;
    return i;
  }
}

/** A CookieJar that can be loaded from and saved to a file (http.cookiejar.FileCookieJar). */
export class FileCookieJar extends CookieJar {
  filename: string | null;
  delayload: boolean;

  constructor(filename: string | null = null, delayload = false) {
    super();
    this.filename = filename;
    this.delayload = delayload;
  }

  /** Load cookies from a file. */
  load(filename: string | null = null, ignore_discard = false, ignore_expires = false): void {
    if (filename === null) {
      if (this.filename !== null) filename = this.filename;
      else throw new PyValueError(MISSING_FILENAME_TEXT);
    }

    this._really_load(readText(filename), filename, ignore_discard, ignore_expires);
  }

  protected _really_load(_text: string, _filename: string, _ignore_discard: boolean, _ignore_expires: boolean): void {
    throw new Error("NotImplementedError");
  }
}

/** Return string representation of Cookie in the LWP cookie file format. */
export function lwpCookieStr(cookie: Cookie): string {
  const h: Pair[] = [
    [cookie.name, cookie.value],
    ["path", cookie.path],
    ["domain", cookie.domain],
  ];
  if (cookie.port !== null) h.push(["port", cookie.port]);
  if (truthy(cookie.path_specified)) h.push(["path_spec", null]);
  if (truthy(cookie.port_specified)) h.push(["port_spec", null]);
  if (truthy(cookie.domain_initial_dot)) h.push(["domain_dot", null]);
  if (truthy(cookie.secure)) h.push(["secure", null]);
  if (cookie.expires) h.push(["expires", time2isoz(cookie.expires)]);
  if (truthy(cookie.discard)) h.push(["discard", null]);
  if (cookie.comment) h.push(["comment", cookie.comment]);
  if (cookie.comment_url) h.push(["commenturl", cookie.comment_url]);

  const keys = sortedStrs(cookie._rest.keys());
  for (const k of keys) h.push([k, pyStr(cookie._rest.get(k) ?? null)]);

  h.push(["version", cookie.version === null ? "None" : cookie.version.toString()]);

  return joinHeaderWords([h]);
}

/** A file reading as Python's readline() does after universal newlines: lines with their "\n". */
function readlines(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (;;) {
    const i = text.indexOf("\n", start);
    if (i < 0) break;
    out.push(text.slice(start, i + 1));
    start = i + 1;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** The LWPCookieJar saves a sequence of "Set-Cookie3" lines (http.cookiejar.LWPCookieJar). */
export class LWPCookieJar extends FileCookieJar {
  /** Return cookies as a string of "\n"-separated "Set-Cookie3" headers. */
  asLwpStr(ignore_discard = true, ignore_expires = true): string {
    const now = hooks.time();
    const r: string[] = [];
    for (const cookie of this) {
      if (!ignore_discard && truthy(cookie.discard)) continue;
      if (!ignore_expires && cookie.isExpired(now)) continue;
      r.push(`Set-Cookie3: ${lwpCookieStr(cookie)}`);
    }
    return [...r, ""].join("\n");
  }

  save(filename: string | null = null, ignore_discard = false, ignore_expires = false): void {
    if (filename === null) {
      if (this.filename !== null) filename = this.filename;
      else throw new PyValueError(MISSING_FILENAME_TEXT);
    }

    // os.open(filename, O_CREAT | O_WRONLY | O_TRUNC, 0o600), then a text file whose writes are buffered: an
    // error building or encoding the body leaves the magic line alone in the file, as Python's close() flushes it.
    const fd = openSync(filename, "w", 0o600);
    try {
      // There really isn't an LWP Cookies 2.0 format, but this indicates
      // that there is extra information in here (domain_dot and
      // port_spec) while still being compatible with libwww-perl, I hope.
      const magic = utf8Encode("#LWP-Cookies-2.0\n");
      let body: Uint8Array;
      try {
        body = utf8Encode(this.asLwpStr(ignore_discard, ignore_expires));
      } catch (e) {
        writeAll(fd, magic);
        throw e;
      }
      const all = new Uint8Array(magic.length + body.length);
      all.set(magic, 0);
      all.set(body, magic.length);
      writeAll(fd, all);
    } finally {
      closeSync(fd);
    }
  }

  protected override _really_load(text: string, filename: string, ignore_discard: boolean, ignore_expires: boolean): void {
    const lines = readlines(text);
    let index = 0;
    const readline = (): string => lines[index++] ?? "";
    const magic = readline();
    if (!MAGIC_RE.search(magic)) {
      const msg = `${pyRepr(filename)} does not look like a Set-Cookie3 (LWP) format file`;
      throw new LoadError(msg);
    }

    const now = hooks.time();

    const header = "Set-Cookie3:";
    const boolean_attrs = ["port_spec", "path_spec", "domain_dot", "secure", "discard"];
    const value_attrs = ["version", "port", "path", "domain", "expires", "comment", "commenturl"];

    let line = "";
    try {
      for (;;) {
        line = readline();
        if (line === "") break;
        if (!startswith(line, header)) continue;
        line = strip(line.slice(header.length));

        for (const data of splitHeaderWords([line])) {
          const [name, value] = data[0] as Pair;
          const standard = new Map<string, Flag | string | null>();
          const rest = new Map<string, string | null>();
          for (const k of boolean_attrs) standard.set(k, false);
          for (const [k0, v0] of data.slice(1)) {
            let k = k0;
            let v: Flag | null = v0;
            const lc = lower(k);
            // don't lose case distinction for unknown fields
            if (value_attrs.includes(lc) || boolean_attrs.includes(lc)) k = lc;
            if (boolean_attrs.includes(k)) {
              if (v === null) v = true;
              standard.set(k, v);
            } else if (value_attrs.includes(k)) {
              standard.set(k, v);
            } else {
              rest.set(k, v);
            }
          }

          const h = (key: string): Flag | string | null => (standard.has(key) ? (standard.get(key) ?? null) : null);
          const expiresText = h("expires") as string | null;
          let discard = h("discard") as Flag;
          let expires: number | null = null;
          if (expiresText !== null) expires = iso2time(expiresText);
          if (expires === null) discard = true;
          const domain = h("domain") as string | null;
          if (domain === null) throw new PyAttributeError("'NoneType' object has no attribute 'startswith'");
          const domain_specified = startswith(domain, ".");
          const c = new Cookie(
            h("version") as string | null,
            name,
            value,
            h("port") as string | null,
            h("port_spec") as Flag,
            domain,
            domain_specified,
            h("domain_dot") as Flag,
            h("path") as string | null,
            h("path_spec") as Flag,
            h("secure") as Flag,
            expires,
            discard,
            h("comment") as string | null,
            h("commenturl") as string | null,
            rest,
          );
          if (!ignore_discard && truthy(c.discard)) continue;
          if (!ignore_expires && c.isExpired(now)) continue;
          this.setCookie(c);
        }
      }
    } catch (e) {
      _warn_unhandled_exception(e);
      throw new LoadError(`invalid Set-Cookie3 format file ${pyRepr(filename)}: ${pyRepr(line)}`);
    }
  }
}

function writeAll(fd: number, bytes: Uint8Array): void {
  let off = 0;
  while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
}

// ---------------------------------------------------------------------------------------------------------------
// email.message.Message under compat32: the part `_CookieResponse` uses.

/** str has surrogates: Python's `s.encode()` would fail. */
function hasSurrogates(s: string): boolean {
  return !s.isWellFormed();
}

/** email.message.Message (compat32): `msg[name] = value` appends; get_all returns every value of a name. */
export class Message {
  private readonly _headers: [string, string][] = [];

  /** msg[name] = val: appends, never replaces (compat32 has no header_max_count). */
  setItem(name: string, val: string): void {
    this._headers.push([name, val]);
  }

  /** Every value of the named field in order, or failobj when there is none. A value holding surrogates comes
   * back as a Header, as compat32's header_fetch_parse returns one. */
  getAll<F>(name: string, failobj: F): (string | Header)[] | F {
    const values: (string | Header)[] = [];
    name = lower(name);
    for (const [k, v] of this._headers) {
      if (lower(k) === name) values.push(hasSurrogates(v) ? new Header(v) : v);
    }
    if (!values.length) return failobj;
    return values;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// urllib.request.Request: the part the jar reads.

/** str.capitalize() for an ASCII header name. */
function capitalize(s: string): string {
  return upper(cpSlice(s, 0, 1)) + lower(cpSlice(s, 1));
}

/** urllib.request.Request(url): its URL parts, its headers, and the origin request host. */
export class Request {
  _full_url = "";
  fragment: string | null = null;
  type = "";
  host: string | null = null;
  selector = "";
  readonly headers = new Map<string, string>();
  readonly unredirected_hdrs = new Map<string, string>();
  readonly originReqHost: string;
  readonly unverifiable: boolean;

  constructor(url: string, originReqHost: string | null = null, unverifiable = false) {
    this.fullUrl = url;
    if (originReqHost === null) originReqHost = requestHost(this);
    this.originReqHost = originReqHost;
    this.unverifiable = unverifiable;
  }

  get fullUrl(): string {
    if (this.fragment) return `${this._full_url}#${this.fragment}`;
    return this._full_url;
  }

  set fullUrl(url: string) {
    // unwrap('<URL:type://host/path>') --> 'type://host/path'
    this._full_url = unwrap(url);
    [this._full_url, this.fragment] = _splittag(this._full_url);
    this._parse();
  }

  private _parse(): void {
    const [type, rest] = _splittype(this._full_url);
    if (type === null) throw new PyValueError(`unknown url type: ${pyRepr(this.fullUrl)}`);
    this.type = type;
    [this.host, this.selector] = _splithost(rest);
    if (this.host) this.host = unquote(this.host);
  }

  getFullUrl(): string {
    return this.fullUrl;
  }

  addHeader(key: string, val: string): void {
    this.headers.set(capitalize(key), val);
  }

  addUnredirectedHeader(key: string, val: string): void {
    this.unredirected_hdrs.set(capitalize(key), val);
  }

  hasHeader(header_name: string): boolean {
    return this.headers.has(header_name) || this.unredirected_hdrs.has(header_name);
  }

  getHeader(header_name: string, defaultValue: string | null = null): string | null {
    if (this.headers.has(header_name)) return this.headers.get(header_name) ?? null;
    if (this.unredirected_hdrs.has(header_name)) return this.unredirected_hdrs.get(header_name) ?? null;
    return defaultValue;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// urllib.parse: the parts Request and the jar call.

/** Transform a string like '<URL:scheme://host/path>' into 'scheme://host/path'. */
export function unwrap(url: string): string {
  url = strip(url);
  if (url.slice(0, 1) === "<" && url.slice(-1) === ">") url = strip(url.slice(1, -1));
  if (url.slice(0, 4) === "URL:") url = strip(url.slice(4));
  return url;
}

const _typeprog = compile("([^/:]+):(.*)", RE_S);

function _splittype(url: string): [string | null, string] {
  const match = _typeprog.match(url);
  if (match) {
    const [scheme, data] = match.groups() as [string, string];
    return [lower(scheme), data];
  }
  return [null, url];
}

const _hostprog = compile("//([^/#?]*)(.*)", RE_S);

function _splithost(url: string): [string | null, string] {
  const match = _hostprog.match(url);
  if (match) {
    const host_port = match.group(1) ?? "";
    let path = match.group(2) ?? "";
    if (path && path[0] !== "/") path = "/" + path;
    return [host_port, path];
  }
  return [null, url];
}

function _splittag(url: string): [string, string | null] {
  const [path, delim, tag] = rpartition(url, "#");
  if (delim) return [path, tag];
  return [url, null];
}

const _ALWAYS_SAFE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-~";

/** urllib.parse.quote(string, safe): UTF-8 (strict: a lone surrogate raises), then %XX for each unsafe byte. */
export function quote(string: string, safe = "/"): string {
  if (!string) return string;
  const bytes = utf8Encode(string);
  let keep = _ALWAYS_SAFE;
  for (const ch of safe) if (ch.charCodeAt(0) < 128) keep += ch;
  let out = "";
  for (const b of bytes) {
    const ch = String.fromCharCode(b);
    out += b < 128 && keep.includes(ch) ? ch : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

const HEXDIG = "0123456789ABCDEFabcdef";

/** urllib.parse.unquote_to_bytes for a str. */
function unquote_to_bytes(string: string): Uint8Array {
  if (!string) return new Uint8Array(0);
  const bytes = utf8Encode(string);
  const out: number[] = [];
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i] as number;
    if (b === 0x25 && i + 2 < bytes.length) {
      const h1 = String.fromCharCode(bytes[i + 1] as number);
      const h2 = String.fromCharCode(bytes[i + 2] as number);
      if (HEXDIG.includes(h1) && HEXDIG.includes(h2)) {
        out.push(parseInt(h1 + h2, 16));
        i += 3;
        continue;
      }
    }
    out.push(b);
    i += 1;
  }
  return Uint8Array.from(out);
}

const _asciire = compile("([\x00-\x7f]+)");

/** urllib.parse.unquote(string): %XX escapes decoded as UTF-8, an invalid sequence replaced. */
export function unquote(string: string): string {
  if (string.indexOf("%") < 0) return string;
  const bits = _asciire.split(string);
  const res: string[] = [bits[0] ?? ""];
  for (let i = 1; i < bits.length; i += 2) {
    res.push(utf8Decode(unquote_to_bytes(bits[i] ?? ""), "replace"));
    res.push(bits[i + 1] ?? "");
  }
  return res.join("");
}

const scheme_chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+-.";
const _WHATWG_C0_CONTROL_OR_SPACE = Array.from({ length: 0x21 }, (_, i) => String.fromCharCode(i)).join("");
const _UNSAFE_URL_BYTES_TO_REMOVE = ["\t", "\r", "\n"];

function _splitnetloc(url: string, start = 0): [string, string] {
  let delim = url.length; // position of end of domain part of url, default is end
  for (const c of "/?#") {
    // look for delimiters; the order is NOT important
    const wdelim = url.indexOf(c, start); // find first of this delim
    if (wdelim >= 0) delim = Math.min(delim, wdelim); // use earliest delim position
  }
  return [url.slice(start, delim), url.slice(delim)]; // return (domain, rest)
}

function _checknetloc(netloc: string): void {
  if (!netloc || isascii(netloc)) return;
  // looking for characters like \u2100 that expand to 'a/c'
  // IDNA uses NFKC equivalence, so normalize for this check
  let n = netloc.split("@").join(""); // ignore characters already included
  n = n.split(":").join(""); // but not the surrounding text
  n = n.split("#").join("");
  n = n.split("?").join("");
  const netloc2 = n.normalize("NFKC");
  if (n === netloc2) return;
  for (const c of "/?#@:") {
    if (netloc2.includes(c)) {
      throw new PyValueError(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
    }
  }
}

function _check_bracketed_netloc(netloc: string): void {
  // Note that this function must mirror the splitting
  // done in NetlocResultMixins._hostinfo().
  const hostname_and_port = rpartition(netloc, "@")[2];
  const [before_bracket, have_open_br, bracketed] = partition(hostname_and_port, "[");
  let hostname: string;
  if (have_open_br) {
    // No data is allowed before a bracket.
    if (before_bracket) throw new PyValueError("Invalid IPv6 URL");
    let port: string;
    [hostname, , port] = partition(bracketed, "]");
    // No data is allowed after the bracket but before the port delimiter.
    if (port && !startswith(port, ":")) throw new PyValueError("Invalid IPv6 URL");
  } else {
    hostname = partition(hostname_and_port, ":")[0];
  }
  _check_bracketed_host(hostname);
}

const IPVFUTURE_RE = compile(String.raw`\Av[a-fA-F0-9]+\..+\Z`);

function _check_bracketed_host(hostname: string): void {
  if (startswith(hostname, "v")) {
    if (!IPVFUTURE_RE.match(hostname)) throw new PyValueError("IPvFuture address is invalid");
  } else {
    const kind = ipAddressKind(hostname); // Throws Value Error if not IPv6 or IPv4
    if (kind === 4) throw new PyValueError("An IPv4 address cannot be in brackets");
  }
}

/** ipaddress.IPv4Address(text) parses. */
function isIPv4(ip_str: string): boolean {
  if (ip_str.includes("/")) return false;
  if (!ip_str) return false;
  const octets = ip_str.split(".");
  if (octets.length !== 4) return false;
  for (const octet of octets) {
    if (!octet) return false;
    if (!isascii(octet) || !isDecimalAscii(octet)) return false;
    if (octet.length > 3) return false;
    if (octet !== "0" && octet[0] === "0") return false;
    if (Number(octet) > 255) return false;
  }
  return true;
}

/** ipaddress.IPv6Address(text) parses. */
function isIPv6(addr_str: string): boolean {
  if (addr_str.includes("/")) return false;
  const [addr, sep, scope_id] = partition(addr_str, "%");
  if (sep && (!scope_id || scope_id.includes("%"))) return false;
  const ip_str = addr;
  if (!ip_str) return false;
  const parts = ip_str.split(":");
  if (parts.length < 3) return false;
  if ((parts[parts.length - 1] ?? "").includes(".")) {
    if (!isIPv4(parts.pop() ?? "")) return false;
    parts.push("0", "0");
  }
  if (parts.length > 9) return false;
  let skip_index: number | null = null;
  for (let i = 1; i < parts.length - 1; i++) {
    if (!parts[i]) {
      if (skip_index !== null) return false;
      skip_index = i;
    }
  }
  let parts_hi: number;
  let parts_lo: number;
  if (skip_index !== null) {
    parts_hi = skip_index;
    parts_lo = parts.length - skip_index - 1;
    if (!parts[0]) {
      parts_hi -= 1;
      if (parts_hi) return false;
    }
    if (!parts[parts.length - 1]) {
      parts_lo -= 1;
      if (parts_lo) return false;
    }
    if (8 - (parts_hi + parts_lo) < 1) return false;
  } else {
    if (parts.length !== 8) return false;
    if (!parts[0]) return false;
    if (!parts[parts.length - 1]) return false;
    parts_hi = parts.length;
    parts_lo = 0;
  }
  const hextet = (s: string): boolean => s.length >= 1 && s.length <= 4 && [...s].every((c) => HEXDIG.includes(c));
  for (let i = 0; i < parts_hi; i++) if (!hextet(parts[i] ?? "")) return false;
  for (let i = parts.length - parts_lo; i < parts.length; i++) if (!hextet(parts[i] ?? "")) return false;
  return true;
}

/** ipaddress.ip_address(text): 4 or 6, ValueError as Python words it. */
function ipAddressKind(address: string): 4 | 6 {
  if (isIPv4(address)) return 4;
  if (isIPv6(address)) return 6;
  throw new PyValueError(`${pyRepr(address)} does not appear to be an IPv4 or IPv6 address`);
}

/** urllib.parse.urlsplit(url): scheme, netloc, path, query, fragment. */
export function urlsplit(url: string): { scheme: string; netloc: string; path: string; query: string; fragment: string } {
  // Only lstrip url as some applications rely on preserving trailing space.
  url = lstrip(url, _WHATWG_C0_CONTROL_OR_SPACE);
  let scheme = "";

  for (const b of _UNSAFE_URL_BYTES_TO_REMOVE) url = url.split(b).join("");

  let netloc = "";
  let query = "";
  let fragment = "";
  const i = url.indexOf(":");
  const first = url.charCodeAt(0);
  if (i > 0 && ((first >= 0x41 && first <= 0x5a) || (first >= 0x61 && first <= 0x7a))) {
    let ok = true;
    for (const c of url.slice(0, i)) {
      if (!scheme_chars.includes(c)) {
        ok = false;
        break;
      }
    }
    if (ok) {
      scheme = url.slice(0, i).toLowerCase();
      url = url.slice(i + 1);
    }
  }
  if (url.slice(0, 2) === "//") {
    [netloc, url] = _splitnetloc(url, 2);
    if ((netloc.includes("[") && !netloc.includes("]")) || (netloc.includes("]") && !netloc.includes("["))) {
      throw new PyValueError("Invalid IPv6 URL");
    }
    if (netloc.includes("[") && netloc.includes("]")) _check_bracketed_netloc(netloc);
  }
  if (url.includes("#")) {
    const [before, , after] = partition(url, "#");
    url = before;
    fragment = after;
  }
  if (url.includes("?")) {
    const [before, , after] = partition(url, "?");
    url = before;
    query = after;
  }
  _checknetloc(netloc);
  return { scheme, netloc, path: url, query, fragment };
}

/** urllib.parse.urlparse(url)[1]: the netloc, which urlparse takes from urlsplit unchanged. */
function urlparseNetloc(url: string): string {
  return urlsplit(url).netloc;
}
