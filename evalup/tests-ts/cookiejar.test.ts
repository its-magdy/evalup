// scripts/_cookiejar.ts: what an app's Set-Cookie headers do to the next request's Cookie header (RFC 6265).
import { describe, expect, test } from "bun:test";

import { CookieJar } from "../scripts/_cookiejar.ts";

const START = Date.UTC(2027, 0, 2) / 1000;
const APP = "http://localhost:3000/api/chat";

/** A jar on a clock that stands still, after a reply from `url`. */
function jarAfter(url: string, ...setCookies: string[]): CookieJar {
  const jar = new CookieJar(() => START);
  jar.absorb(url, setCookies);
  return jar;
}

/** The Cookie header for the next request to the same URL. */
function sent(url: string, ...setCookies: string[]): string | null {
  return jarAfter(url, ...setCookies).header(url);
}

describe("session cookies as common frameworks set them", () => {
  const COOKIES: [string, string, string][] = [
    ["Express", "connect.sid=s%3AabC-1.x%2Fy; Path=/; HttpOnly", "connect.sid=s%3AabC-1.x%2Fy"],
    ["Django", "sessionid=k3v; expires=Sat, 16 Jan 2027 00:00:00 GMT; HttpOnly; Max-Age=1209600; Path=/; SameSite=Lax", "sessionid=k3v"],
    ["Flask", "session=eyJhIjoxfQ.Zx.-_y; HttpOnly; Path=/", "session=eyJhIjoxfQ.Zx.-_y"],
    ["Rails", "_app_session=a%2Bb--c%3D%3D; path=/; HttpOnly; SameSite=Lax", "_app_session=a%2Bb--c%3D%3D"],
    ["Laravel", "laravel_session=eyJpdiI6Ij0%3D; expires=Sat, 02-Jan-2027 02:00:00 GMT; Max-Age=7200; path=/; httponly; samesite=lax", "laravel_session=eyJpdiI6Ij0%3D"],
    ["PHP", "PHPSESSID=r2t5uvjq435r4q7ib3vtdjq120; path=/", "PHPSESSID=r2t5uvjq435r4q7ib3vtdjq120"],
    ["Tomcat", "JSESSIONID=1A530637289A03B07199A44E8D531427; Path=/api; HttpOnly", "JSESSIONID=1A530637289A03B07199A44E8D531427"],
    ["ASP.NET Core", ".AspNetCore.Session=CfDJ8%2Bq; path=/; samesite=lax; httponly", ".AspNetCore.Session=CfDJ8%2Bq"],
    ["a quoted value, quotes and all", 'sid="a b"; Path=/', 'sid="a b"'],
  ];
  test.each(COOKIES)("%s", (_, header, cookie) => {
    expect(sent(APP, header)).toBe(cookie);
  });

  test("several in one reply all come back, in the order they were set", () => {
    expect(sent(APP, "sid=s1; Path=/", "theme=dark; Path=/", "csrf=t; Path=/")).toBe("sid=s1; theme=dark; csrf=t");
  });

  test("setting one again replaces its value and keeps its place", () => {
    const jar = jarAfter(APP, "sid=s1; Path=/", "theme=dark; Path=/");
    jar.absorb("http://localhost:3000/login", ["sid=s2; Path=/"]);
    expect(jar.header(APP)).toBe("sid=s2; theme=dark");
  });

  test.each([
    "theme=; Path=/; Max-Age=0",
    "theme=; Path=/; Max-Age=-1",
    "theme=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    "theme=deleted; expires=Thu, 01-Jan-1970 00:00:01 GMT; Max-Age=0; path=/",
    "theme=; Path=/; Expires=Mon, 01 Jan 0001 00:00:00 GMT",
  ])("%s deletes that cookie only", (header) => {
    const jar = jarAfter(APP, "sid=s1; Path=/", "theme=dark; Path=/");
    jar.absorb(APP, [header]);
    expect(jar.header(APP)).toBe("sid=s1");
  });
});

describe("a header that cannot be read", () => {
  test("a Max-Age with no value is ignored, and every cookie of the reply is kept", () => {
    expect(sent(APP, "sid=1; Path=/; Max-Age", "theme=dark; Path=/")).toBe("sid=1; theme=dark");
  });

  test.each(["Expires=Wed, 09 Foo 2030 10:00:00 GMT", "Expires=Wed, 31 Feb 2030 10:00:00 GMT",
    "Expires=Fri, 01 Jan 1600 00:00:00 GMT", "Expires=0", "Expires",
    "Max-Age=", "Max-Age=soon", 'Max-Age="0"', "Domain", "Domain=", "Priority=High", "=", ""])(
    "the attribute `%s` is ignored: a session cookie", (attribute) => {
      const jar = jarAfter(APP, `sid=1; Path=/; ${attribute}`, "theme=dark; Path=/");
      expect(jar.header(APP)).toBe("sid=1; theme=dark");
      expect(jar.saved()[0]).toMatchObject({ expires: null, hostOnly: true });
    });

  test("one with no name, no `=` or a control character sets nothing; the others are kept", () => {
    expect(sent(APP, "", "bare; Path=/", "=v; Path=/", "a=1\u0000; Path=/", "a=1\r\nX-Evil: 1", "sid=1; Path=/")).toBe("sid=1");
  });

  test("one folded over two lines is read as one", () => {
    expect(sent(APP, "sid=1;\r\n Path=/")).toBe("sid=1");
  });
});

describe("expiry", () => {
  const expires = (attributes: string): number | null | undefined => jarAfter(APP, `a=1; ${attributes}`).saved()[0]?.expires;

  test("Max-Age wins over Expires, in either order", () => {
    expect(expires("Max-Age=60; Expires=Thu, 01 Jan 1970 00:00:00 GMT")).toBe(START + 60);
    expect(expires("Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=60")).toBe(START + 60);
    expect(sent(APP, "a=1; Expires=Wed, 09 Feb 2094 22:23:32 GMT; Max-Age=0")).toBeNull();
  });

  test.each(["Wed, 09 Feb 2094 22:23:32 GMT", "Wednesday, 09-Feb-2094 22:23:32 GMT", "Tue Feb  9 22:23:32 2094",
    '"Wed, 09 Feb 2094 22:23:32 GMT"'])("the date %s", (date) => {
    expect(expires(`Expires=${date}`)).toBe(Date.UTC(2094, 1, 9, 22, 23, 32) / 1000);
  });

  test("a two-digit year is 1970 to 2069", () => {
    expect(expires("Expires=Mon, 01-Jan-69 00:00:00 GMT")).toBe(Date.UTC(2069, 0, 1) / 1000);
    expect(sent(APP, "a=1; Expires=Thu, 01-Jan-70 00:00:01 GMT")).toBeNull();
  });

  test.each(["300000000000", "9".repeat(400)])("a huge Max-Age is a cookie that stays, through a save too", (age) => {
    const jar = jarAfter(APP, `a=1; Max-Age=${age}`);
    const again = CookieJar.restore(JSON.parse(JSON.stringify(jar.saved())), () => START + 1e9);
    expect(again?.header(APP)).toBe("a=1");
  });

  test("a cookie is not sent, or saved, from the second it expires", () => {
    let now = START;
    const jar = new CookieJar(() => now);
    jar.absorb(APP, ["a=1; Max-Age=60", "b=2"]);
    now += 59;
    expect(jar.header(APP)).toBe("a=1; b=2");
    now += 1;
    expect(jar.saved().map((c) => c.name)).toEqual(["b"]);
    expect(jar.header(APP)).toBe("b=2");
  });
});

describe("where a cookie goes", () => {
  test.each(["http://localhost:3000/", "http://127.0.0.1:8123/", "http://[::1]:3000/", "http://intranet/"])(
    "%s, with no Domain or its own", (url) => {
      const host = new URL(url).hostname;
      expect(sent(url, "a=1", `b=2; Domain=${host}`)).toBe("a=1; b=2");
    });

  test("the port and the letter case of the host do not matter", () => {
    expect(jarAfter("http://App.Example.com:8080/", "a=1").header("http://app.example.com/")).toBe("a=1");
  });

  test("without Domain the host only, with it the subdomains too", () => {
    const jar = jarAfter("http://example.com/", "a=1", "b=2; Domain=example.com", "c=3; Domain=.Example.COM");
    expect(jar.header("http://example.com/")).toBe("a=1; b=2; c=3");
    expect(jar.header("http://www.example.com/")).toBe("b=2; c=3");
    expect(jar.header("http://badexample.com/")).toBeNull();
  });

  test("a parent's Domain is taken; another site's, a subdomain's and a bare top-level name are refused", () => {
    expect(sent("http://app.example.com/", "a=1; Domain=example.com")).toBe("a=1");
    for (const domain of ["other.com", "x.app.example.com", "ample.com", "com", ".com"]) {
      expect(sent("http://app.example.com/", `a=1; Domain=${domain}`, "b=2")).toBe("b=2");
    }
    expect(sent("http://app.localhost/", "a=1; Domain=localhost")).toBeNull();
    expect(sent("http://10.0.0.1/", "a=1; Domain=0.0.1")).toBeNull(); // an address has no parent
  });

  test("Path: its own directory when none is given, whole segments, longer paths first", () => {
    const jar = jarAfter("http://h.example/api/chat?x=/y/z", "none=1", "root=2; Path=/", "deep=3; Path=/api/chat", "bad=4; Path=api");
    expect(jar.header("http://h.example/api/chat/7")).toBe("deep=3; none=1; bad=4; root=2");
    expect(jar.header("http://h.example/api")).toBe("none=1; bad=4; root=2");
    expect(jar.header("http://h.example/apiary")).toBe("root=2");
    expect(jar.header("http://h.example")).toBe("root=2");
  });

  test("clearing the Domain cookie of a name leaves the host's own, and the other way round", () => {
    const url = "https://app.example.com/";
    expect(sent(url, "sid=new; Path=/", "sid=; Path=/; Domain=app.example.com; Max-Age=0")).toBe("sid=new");
    expect(sent(url, "sid=d; Domain=example.com", "sid=h", "sid=; Max-Age=0")).toBe("sid=d");
  });

  test("a cookie set and deleted in one reply is gone; deleted and set, it is there", () => {
    expect(sent(APP, "sid=1", "sid=; Max-Age=0")).toBeNull();
    expect(sent(APP, "sid=; Max-Age=0", "sid=1")).toBe("sid=1");
  });

  test("the same name on two paths is two cookies", () => {
    expect(sent(APP, "a=root; Path=/", "a=api; Path=/api")).toBe("a=api; a=root");
  });

  test("Secure goes over https only", () => {
    const jar = jarAfter("https://h.example/", "sid=1; Secure; Path=/", "b=2");
    expect(jar.header("https://h.example/x")).toBe("sid=1; b=2");
    expect(jar.header("http://h.example/x")).toBe("b=2");
  });
});

describe("the saved jar", () => {
  const ROW = { name: "a", value: "1", domain: "localhost", hostOnly: true, path: "/", secure: false, expires: null };

  test("comes back the same: order, scope and expiry", () => {
    const url = "https://app.example.com/api/chat";
    const jar = jarAfter(url, 'sid="q\\"x"; Path=/; Max-Age=60', "t=caf\u00e9; Domain=example.com", "s=3; Secure");
    const saved = JSON.parse(JSON.stringify(jar.saved())) as unknown;
    const again = CookieJar.restore(saved, () => START);
    expect(again?.saved()).toEqual(jar.saved());
    expect(again?.header(url)).toBe('t=caf\u00e9; s=3; sid="q\\"x"');
    expect(CookieJar.restore([])?.saved()).toEqual([]);
  });

  test("one saved() did not write is refused whole", () => {
    expect(CookieJar.restore([ROW])?.saved()).toEqual([ROW]);
    for (const bad of [null, "a", {}, [null], [[]], [{}], [ROW, { ...ROW, value: 1 }],
      ...[{ name: "" }, { name: "a; b" }, { name: "a=b" }, { value: "1; b=2" }, { value: "1\r\nX-Evil: 1" }, { value: "\u20ac" },
        { domain: null }, { hostOnly: "yes" }, { path: "api" }, { secure: 1 }, { expires: "never" }, { expires: NaN }]
        .map((change) => [{ ...ROW, ...change }])]) {
      expect(CookieJar.restore(bad)).toBeNull();
    }
  });
});
