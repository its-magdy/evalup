// scripts/_cookiejar.ts against CPython 3.11's http.cookiejar. No Python test calls the jar on its own (the cookie
// tests in test_multi_turn and test_converse run run_cases and converse as subprocesses), so these are not twins:
// every expected value below was printed by CPython 3.11.14 running the same calls (3.11.18 for the negative Version), with time.time() fixed. The
// side-by-side harness (stage 3-C) compares far more cases; these pin the paths run_cases and converse take.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CookieJar,
  LWPCookieJar,
  LoadError,
  Message,
  Request,
  hooks,
  http2time,
  iso2time,
  joinHeaderWords,
  parseNsHeaders,
  reach,
  splitHeaderWords,
  time2isoz,
} from "../scripts/_cookiejar.ts";

/** run_cases._CookieResponse. */
class CookieResponse {
  readonly message = new Message();
  constructor(setCookies: string[]) {
    for (const value of setCookies) this.message.setItem("Set-Cookie", value);
  }
  info(): Message {
    return this.message;
  }
}

let now = 1765400000.5;
let warnings: unknown[] = [];
const realTime = hooks.time;
const realWarn = hooks.warn;

beforeEach(() => {
  now = 1765400000.5;
  warnings = [];
  hooks.time = () => now;
  hooks.warn = (e) => {
    warnings.push(e);
  };
});

afterEach(() => {
  hooks.time = realTime;
  hooks.warn = realWarn;
});

function absorb(jar: CookieJar, url: string, setCookies: string[]): void {
  jar.extractCookies(new CookieResponse(setCookies), new Request(url));
}

function header(jar: CookieJar, url: string): string | null {
  const probe = new Request(url);
  jar.addCookieHeader(probe);
  return probe.getHeader("Cookie");
}

describe("CookieJar as run_cases uses it", () => {
  test("two Set-Cookie headers both come back, in the order set", () => {
    const jar = new CookieJar();
    const u = "http://127.0.0.1:8123/chat";
    absorb(jar, u, ["sid=s1; Path=/", "theme=dark; Path=/"]);
    expect(header(jar, u)).toBe("sid=s1; theme=dark");
  });

  test("Max-Age=0 deletes the cookie", () => {
    const jar = new CookieJar();
    const u = "http://127.0.0.1:8123/chat";
    absorb(jar, u, ["sid=s1; Path=/", "theme=dark; Path=/"]);
    absorb(jar, u, ["theme=; Max-Age=0; Path=/"]);
    expect(header(jar, u)).toBe("sid=s1");
  });

  test("localhost is localhost.local; longest path first; Secure only over https; Domain=localhost never returns", () => {
    const jar = new CookieJar();
    const u = "http://localhost:3000/api/chat";
    absorb(jar, u, ["a=1", "b=2; Path=/api/chat", "c=3; Secure; Path=/", "d=4; Domain=localhost"]);
    expect(header(jar, u)).toBe("b=2; a=1");
    expect([...jar].map((c) => [c.domain, c.path, c.name])).toEqual([
      ["localhost.local", "/api", "a"],
      ["localhost.local", "/api/chat", "b"],
      ["localhost.local", "/", "c"],
      [".localhost", "/api", "d"],
    ]);
    expect(header(jar, "https://localhost:3000/api/chat/x")).toBe("b=2; a=1; c=3");
  });

  test("a Max-Age with no value drops every cookie of the response, with a warning", () => {
    const jar = new CookieJar();
    absorb(jar, "http://localhost:3000/api/chat", ["a=1", "b=2; Max-Age"]);
    expect(jar.length).toBe(0);
    expect(warnings.length).toBe(1);
    expect((warnings[0] as Error).name).toBe("TypeError");
  });

  test("Expires and Max-Age set the expiry; an expired cookie is not sent and is cleared", () => {
    const jar = new CookieJar();
    const u = "http://localhost:3000/api/chat";
    absorb(jar, u, ["e=1; Expires=Wed, 09 Feb 2094 22:23:32 GMT", "f=2; Max-Age=60"]);
    expect(header(jar, u)).toBe("e=1; f=2");
    expect([...jar].map((c) => c.expires)).toEqual([3916592612, 1765400060]);
    now += 61;
    expect(header(jar, u)).toBe("e=1");
    expect(jar.length).toBe(1);
  });
});

describe("LWPCookieJar as converse uses it", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cookiejar-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("save writes Python's file, 0600, and load gives the same header", () => {
    const p = join(dir, "c.lwp");
    const u = "http://localhost:3000/api/chat";
    const jar = new LWPCookieJar(p);
    absorb(jar, u, [
      'sid="q\\"x"; Path=/; HttpOnly; Expires=Wed, 09 Feb 2094 22:23:32 GMT',
      "t=café; Port=3000; Version=1",
    ]);
    jar.save(null, true, true);
    expect(readFileSync(p, "utf8")).toBe(
      "#LWP-Cookies-2.0\n" +
        'Set-Cookie3: sid="\\"q\\\\\\"x\\""; path="/"; domain="localhost.local"; path_spec; ' +
        'expires="2094-02-09 22:23:32Z"; HttpOnly=None; version=0\n' +
        'Set-Cookie3: t=café; path="/api/"; domain="localhost.local"; port=3000; port_spec; discard; ' +
        "version=0\n",
    );
    expect(statSync(p).mode & 0o777).toBe(0o600);
    const again = new LWPCookieJar(p);
    again.load(null, true, true);
    expect(header(again, u)).toBe('t=café; sid="q\\"x"');
  });

  test("an expiry past year 9999 makes save raise, leaving the magic line", () => {
    const p = join(dir, "c.lwp");
    const jar = new LWPCookieJar(p);
    absorb(jar, "http://localhost:3000/api/chat", ["z=1; Max-Age=999999999999"]);
    expect(() => jar.save(null, true, true)).toThrow("year 33714 is out of range");
    expect(readFileSync(p, "utf8")).toBe("#LWP-Cookies-2.0\n");
  });

  test("a line with no domain is a LoadError naming the file and the line", () => {
    const p = join(dir, "c.lwp");
    writeFileSync(p, '#LWP-Cookies-2.0\nSet-Cookie3: a=b; path="/"; version=0\n');
    const jar = new LWPCookieJar(p);
    expect(() => jar.load(null, true, true)).toThrow(LoadError);
    expect(() => jar.load(null, true, true)).toThrow(
      `invalid Set-Cookie3 format file '${p}': 'a=b; path="/"; version=0'`,
    );
  });
});

describe("3.11.18 refuses a negative Version", () => {
  // Printed by CPython 3.11.18 (python:3.11-slim) for the same calls (.handoff/negver/probe.py in stage 3-D);
  // 3.11.14 kept a and e, sent n, and named '>' in the TypeError.
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cookiejar-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a Set-Cookie with Version=-1 is ignored; -0 is 0", () => {
    const jar = new CookieJar();
    const u = "http://app.example.com/api/chat";
    absorb(jar, u, ["a=1; Version=-1", "b=2", "c=3; Version=0", "d=4; version=-0", "e=5; Version=-1; Domain=.example.com"]);
    expect([...jar].map((c) => c.name).sort()).toEqual(["b", "c", "d"]);
    expect(header(jar, u)).toBe("b=2; c=3; d=4");
  });

  test("a loaded cookie with a negative version is kept but never sent; none at all is return_ok's TypeError", () => {
    const p = join(dir, "c.lwp");
    const u = "http://app.example.com/api/chat";
    writeFileSync(
      p,
      '#LWP-Cookies-2.0\nSet-Cookie3: n=1; path="/"; domain=app.example.com; path_spec; discard; version=-2\n' +
        'Set-Cookie3: m=2; path="/"; domain=app.example.com; path_spec; discard; version=0\n',
    );
    let jar = new LWPCookieJar(p);
    jar.load(null, true, true);
    expect([...jar].map((c) => c.name).sort()).toEqual(["m", "n"]);
    expect(header(jar, u)).toBe("m=2");
    writeFileSync(p, '#LWP-Cookies-2.0\nSet-Cookie3: v=1; path="/"; domain=app.example.com; path_spec; discard\n');
    jar = new LWPCookieJar(p);
    jar.load(null, true, true);
    expect(() => header(jar, u)).toThrow("'<' not supported between instances of 'NoneType' and 'int'");
  });
});

describe("the module's functions", () => {
  test("http2time", () => {
    now = 1750000000; // mid-2025 in every time zone: the two-digit year's century
    expect(http2time("Wed, 09 Feb 1994 22:23:32 GMT")).toBe(760832612);
    expect(http2time("Tuesday, 08-Feb-94 14:15:29 GMT")).toBe(760716929);
    expect(http2time("08-Feb-1994 14:15:29 GMT")).toBe(760716929);
    expect(http2time("09 Feb 1994 22:23:32 +0100")).toBe(760829012);
    expect(http2time("1-Jan-49")).toBe(2493072000);
    expect(http2time("garbage")).toBeNull();
    expect(http2time("Wed, 31 Feb 2030 10:00:00 GMT")).toBe(1898762400);
  });

  test("iso2time", () => {
    expect(iso2time("1994-02-03 14:15:29 -0100")).toBe(760288529);
    expect(iso2time("19940203T141529Z")).toBe(760284929);
    expect(iso2time("1994-02-03")).toBe(760233600);
  });

  test("parse_ns_headers", () => {
    expect(
      parseNsHeaders([
        'foo=bar; path=/; Domain=.Example.com; expires="Wed, 09 Feb 1994 22:23:32 GMT"; secure',
        'a; version="1"; max-age=5',
      ]),
    ).toEqual([
      [
        ["foo", "bar"],
        ["path", "/"],
        ["domain", ".Example.com"],
        ["expires", 760832612],
        ["secure", null],
        ["version", "0"],
      ],
      [
        ["a", null],
        ["version", "1"],
        ["max-age", "5"],
      ],
    ]);
  });

  test("split_header_words and join_header_words (the docstrings' examples)", () => {
    expect(
      splitHeaderWords([
        'foo="bar"; port="80,81"; discard, bar=baz',
        'text/html; charset="iso-8859-1"',
        String.raw`Basic realm="\"foo\bar\""`,
      ]),
    ).toEqual([
      [
        ["foo", "bar"],
        ["port", "80,81"],
        ["discard", null],
      ],
      [["bar", "baz"]],
      [
        ["text/html", null],
        ["charset", "iso-8859-1"],
      ],
      [
        ["Basic", null],
        ["realm", '"foobar"'],
      ],
    ]);
    expect(
      joinHeaderWords([
        [
          ["text/plain", null],
          ["charset", "iso-8859-1"],
        ],
      ]),
    ).toBe('text/plain; charset="iso-8859-1"');
    expect(joinHeaderWords([[["text/plain", null]], [["charset", "iso-8859-1"]]])).toBe(
      'text/plain, charset="iso-8859-1"',
    );
  });

  test("time2isoz and reach", () => {
    expect(time2isoz(1765400000)).toBe("2025-12-10 20:53:20Z");
    expect([reach("www.acme.com"), reach("acme.com"), reach("acme.local")]).toEqual([".acme.com", "acme.com", ".local"]);
  });
});
