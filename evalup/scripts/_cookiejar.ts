// The cookies of one conversation (`conversation.style: cookie`), by RFC 6265: run_cases and converse give it each
// reply's Set-Cookie headers and ask it for the next request's Cookie header. Comments cite the RFC's sections.
//
// Nothing here logs or throws on what an app sends: a cookie value is a credential, and a header that cannot be read
// costs that header alone. Every conversation has its own jar and it only ever talks to the adapter's host, so there
// is no list of public suffixes such as co.uk: a cookie set for one would still go back to that host only.
import { isIPv4 } from "node:net";

/** What is kept of a cookie, and what converse saves of it between turns. */
export interface Cookie {
  name: string;
  value: string;
  domain: string;
  /** No Domain attribute: sent back to this very host, not to its subdomains. */
  hostOnly: boolean;
  path: string;
  secure: boolean;
  /** Seconds since the epoch; null for a session cookie, which lasts as long as the conversation. */
  expires: number | null;
}

/** What no header may hold: a control character (a line break would start another header), or more than a byte. */
const UNSAFE = /[^\t\x20-\x7e\x80-\xff]/;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Spaces and tabs off both ends (the RFC's WSP). */
function trim(s: string): string {
  let [start, end] = [0, s.length];
  while (start < end && (s[start] === " " || s[start] === "\t")) start++;
  while (end > start && (s[end - 1] === " " || s[end - 1] === "\t")) end--;
  return s.slice(start, end);
}

/** The digits `s` starts with. */
function digits(s: string): string {
  let n = 0;
  while (n < s.length && s.charAt(n) >= "0" && s.charAt(n) <= "9") n++;
  return s.slice(0, n);
}

/** The scheme, host and path of a request to `url`; the path as it is sent, not normalised. */
function target(url: string): { https: boolean; host: string; path: string } {
  const [address = ""] = url.trim().split(/[?#]/);
  const start = address.indexOf("://") + 3;
  const slash = address.indexOf("/", start);
  const authority = address.slice(start, slash < 0 ? address.length : slash);
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  const port = host.indexOf(":", host.indexOf("]") + 1); // [::1]:3000
  return {
    https: address.slice(0, start).toLowerCase() === "https://",
    host: (port < 0 ? host : host.slice(0, port)).toLowerCase(),
    path: slash < 0 ? "/" : address.slice(slash),
  };
}

/** §5.1.3: the same host, or a subdomain of it. An address has no subdomains. */
function domainMatches(host: string, domain: string): boolean {
  if (host === domain) return true;
  return !host.startsWith("[") && !isIPv4(host) && host.endsWith(`.${domain}`);
}

/** §5.1.4. */
function pathMatches(path: string, cookiePath: string): boolean {
  return path === cookiePath ||
    (path.startsWith(cookiePath) && (cookiePath.endsWith("/") || path[cookiePath.length] === "/"));
}

/** §5.1.4's default-path: the request's directory. */
function defaultPath(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

/** §5.1.1: seconds since the epoch, or null when it is no date. Every form servers write passes (`09 Feb 2094`,
 * `09-Feb-94`, `Feb 9 22:23:32 2094`), and the zone is always UTC whatever the text says. */
function parseDate(text: string): number | null {
  let time: number[] | null = null;
  let [day, month, year] = [-1, -1, -1];
  for (const token of text.split(/[\t\x20-\x2f\x3b-\x40\x5b-\x60\x7b-\x7e]+/)) {
    const [hour = "", minute = "", second = ""] = token.split(":");
    const clock = [hour, minute, digits(second)];
    const number = digits(token);
    const named = MONTHS.indexOf(token.slice(0, 3).toLowerCase());
    if (time === null && clock.every((n) => n !== "" && n.length <= 2 && digits(n) === n)) time = clock.map(Number);
    else if (day < 0 && (number.length === 1 || number.length === 2)) day = Number(number);
    else if (month < 0 && named >= 0) month = named;
    else if (year < 0 && number.length >= 2 && number.length <= 4) year = Number(number);
  }
  if (time === null || day < 0 || month < 0 || year < 0) return null;
  if (year < 70) year += 2000;
  else if (year < 100) year += 1900;
  const [hour, minute, second] = time as [number, number, number];
  if (year < 1601 || hour > 23 || minute > 59 || second > 59) return null;
  const at = new Date(Date.UTC(year, month, day, hour, minute, second));
  return at.getUTCDate() === day ? at.getTime() / 1000 : null; // 31 Feb is no date
}

/** §5.2 and §5.3 for one header: the cookie it sets, or null when it sets none for this URL. An attribute that is
 * unknown or cannot be read is ignored, and the last of two counts. */
function parseSetCookie(header: string, url: string, now: number): Cookie | null {
  const line = header.replace(/\r?\n[ \t]+/g, " "); // a header folded over two lines is one line
  if (UNSAFE.test(line)) return null;
  const [pair = "", ...attributes] = line.split(";");
  const eq = pair.indexOf("=");
  const name = trim(pair.slice(0, Math.max(eq, 0)));
  if (name === "") return null;

  const { host, path } = target(url);
  const cookie: Cookie = {
    name, value: trim(pair.slice(eq + 1)), domain: host, hostOnly: true, path: defaultPath(path), secure: false,
    expires: null,
  };
  let maxAge: number | null = null;
  let domain = "";
  for (const attribute of attributes) {
    const at = attribute.indexOf("=");
    const value = at < 0 ? "" : trim(attribute.slice(at + 1));
    switch (trim(at < 0 ? attribute : attribute.slice(0, at)).toLowerCase()) {
      case "expires":
        cookie.expires = parseDate(value) ?? cookie.expires;
        break;
      case "max-age": {
        const number = value.startsWith("-") ? value.slice(1) : value;
        if (number !== "" && digits(number) === number) maxAge = Number(value);
        break;
      }
      case "domain":
        domain = (value.startsWith(".") ? value.slice(1) : value).toLowerCase() || domain;
        break;
      case "path":
        cookie.path = value.startsWith("/") ? value : defaultPath(path);
        break;
      case "secure":
        cookie.secure = true;
        break;
    }
  }
  // Over Expires, whichever came first. Number.MAX_SAFE_INTEGER: 300 million years is never.
  if (maxAge !== null) cookie.expires = maxAge <= 0 ? 0 : Math.min(now + maxAge, Number.MAX_SAFE_INTEGER);

  if (domain === "" || (domain === host && !domain.includes("."))) return cookie; // Domain=localhost, on localhost
  // A bare top-level name would be every site under it; any other name must be this host's.
  if (!domain.includes(".") || !domainMatches(host, domain)) return null;
  return { ...cookie, domain, hostOnly: false };
}

/** `x` as a cookie a jar would have saved, or null: the file may have been edited or cut. */
function savedCookie(x: unknown): Cookie | null {
  if (typeof x !== "object" || x === null) return null;
  const { name, value, domain, hostOnly, path, secure, expires } = x as Record<string, unknown>;
  const text = (s: unknown): s is string => typeof s === "string" && !UNSAFE.test(s) && !s.includes(";");
  if (!text(name) || name === "" || name.includes("=") || !text(value)) return null;
  if (!text(domain) || !text(path) || !path.startsWith("/")) return null;
  if (typeof hostOnly !== "boolean" || typeof secure !== "boolean") return null;
  if (expires !== null && !Number.isFinite(expires)) return null;
  return { name, value, domain, hostOnly, path, secure, expires: expires as number | null };
}

export class CookieJar {
  /** By name, domain and path, in the order they were created: setting one again keeps its place (§5.3). Host-only
   * and Domain cookies of one name are two, as in browsers (RFC 6265bis): apps set the first and clear the second. */
  private readonly cookies = new Map<string, Cookie>();

  private readonly now: () => number;

  /** `now` is the clock in seconds, for a test to fix. */
  constructor(now: () => number = () => Date.now() / 1000) {
    this.now = now;
  }

  private put(cookie: Cookie): void {
    this.cookies.set([cookie.name, cookie.domain, cookie.hostOnly, cookie.path].join("\n"), cookie);
  }

  private dropExpired(): void {
    for (const [key, { expires }] of this.cookies) {
      if (expires !== null && expires <= this.now()) this.cookies.delete(key);
    }
  }

  /** Take what a reply from `url` set: one string per Set-Cookie header. One that is already expired deletes. */
  absorb(url: string, setCookies: readonly string[]): void {
    for (const header of setCookies) {
      const cookie = parseSetCookie(header, url, Math.floor(this.now()));
      if (cookie !== null) this.put(cookie);
      this.dropExpired();
    }
  }

  /** The Cookie header for a request to `url`, longer paths first (§5.4), or null when no cookie goes there. */
  header(url: string): string | null {
    this.dropExpired();
    const { https, host, path } = target(url);
    const sent = [...this.cookies.values()].filter((c) =>
      (c.hostOnly ? host === c.domain : domainMatches(host, c.domain)) && pathMatches(path, c.path) &&
      (https || !c.secure));
    sent.sort((a, b) => b.path.length - a.path.length);
    return sent.length > 0 ? sent.map((c) => `${c.name}=${c.value}`).join("; ") : null;
  }

  /** Its cookies, for converse's state file. */
  saved(): Cookie[] {
    this.dropExpired();
    return [...this.cookies.values()];
  }

  /** The jar saved() described, or null when `saved` is not that. */
  static restore(saved: unknown, now?: () => number): CookieJar | null {
    if (!Array.isArray(saved)) return null;
    const jar = new CookieJar(now);
    for (const x of saved) {
      const cookie = savedCookie(x);
      if (cookie === null) return null;
      jar.put(cookie);
    }
    return jar;
  }
}
