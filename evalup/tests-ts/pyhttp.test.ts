// scripts/_pyhttp.ts against canned replies on a loopback server. Each expectation is what CPython 3.11.14's
// urllib.request.urlopen + http.client give for the same bytes (measured side by side in stage 3, lane B: the
// 132-case harness and a 20,000-URL urllib.parse corpus); these pin the leniencies a strict parser would lose.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";

import { PyValueError } from "../scripts/_pyjson.ts";
import {
  BadStatusLine,
  ConnectionRefusedError,
  HTTPError,
  HTTPException,
  IncompleteRead,
  InvalidURL,
  RemoteDisconnected,
  Request,
  SSLError,
  TimeoutError,
  URLError,
  UnknownProtocol,
  getproxiesEnvironment,
  insecureContext,
  isHTTPException,
  proxyBypassEnvironment,
  quote,
  unquote,
  urljoin,
  urlopen,
  urlsplit,
} from "../scripts/_pyhttp.ts";

const REPLIES: Record<string, Buffer | "stall" | "close"> = {
  "/ok": Buffer.from("HTTP/1.1 200 OK\r\nX-Dup: one\r\nx-dup: two\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\nContent-Length: 2\r\n\r\n{}"),
  "/folded": Buffer.from("HTTP/1.1 200 OK\r\nX-First:  leading \t\r\n\tcontinued \t\r\nContent-Length: 2\r\n\r\n{}"),
  "/bad-name": Buffer.from("HTTP/1.1 200 OK\r\nBad Name: bad\r\nX-After: yes\r\nContent-Length: 2\r\n\r\n{}"),
  "/short-cl": Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc"),
  "/short-chunked": Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nabcde\r\n"),
  "/chunk-odd-crlf": Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}XX0\r\n\r\n"),
  "/chunk-trailer-eof": Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\nX-T: y\r\n"),
  "/status-099": Buffer.from("HTTP/1.1 099 Low\r\nContent-Length: 0\r\n\r\n"),
  "/version9": Buffer.from("HTTP/9.9 200 OK\r\nContent-Length: 2\r\n\r\n{}"),
  "/leading-crlf": Buffer.from("\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"),
  "/headers100": Buffer.from(
    "HTTP/1.1 200 OK\r\n" + Array.from({ length: 99 }, (_, i) => `X-${i}: v\r\n`).join("") + "Content-Length: 0\r\n\r\n",
  ),
  "/headers99": Buffer.from(
    "HTTP/1.1 200 OK\r\n" + Array.from({ length: 98 }, (_, i) => `X-${i}: v\r\n`).join("") + "Content-Length: 0\r\n\r\n",
  ),
  "/204-with-body": Buffer.from("HTTP/1.1 204 No Content\r\nContent-Length: 2\r\n\r\n{}"),
  "/lf-only": Buffer.from("HTTP/1.1 200 OK\nContent-Length: 2\nX-A: b\n\n{}"),
  "/invalid-length": Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: nope\r\n\r\n{}"),
  "/cut-headers": Buffer.from("HTTP/1.1 200 OK\r\nX-One: yes\r\n"),
  "/100-continue": Buffer.from("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"),
  "/302": Buffer.from("HTTP/1.1 302 Found\r\nLocation: /echo-method\r\nContent-Length: 0\r\n\r\n"),
  "/307": Buffer.from("HTTP/1.1 307 Temporary Redirect\r\nLocation: /ok\r\nContent-Length: 0\r\n\r\n"),
  "/404": Buffer.from("HTTP/1.1 404 Not Found\r\nContent-Length: 4\r\n\r\nnope"),
  "/chunk-minus-5": Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n-5\r\nabc"),
  "/cl-2-63": Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 9223372036854775808\r\n\r\nabc"),
  "/cl-2-32": Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 4294967296\r\n\r\nabc"),
  "/interim-99": Buffer.from("HTTP/1.1 100 Continue\r\n\r\n".repeat(99) + "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"),
  "/interim-100": Buffer.from("HTTP/1.1 100 Continue\r\n\r\n".repeat(100) + "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"),
  "/trailers-100": Buffer.from(
    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n" + "X-T: v\r\n".repeat(100) + "\r\n",
  ),
  "/trailers-101": Buffer.from(
    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n" + "X-T: v\r\n".repeat(101) + "\r\n",
  ),
  "/stall": "stall",
  "/close": "close",
};

let server: net.Server;
let base = "";

beforeAll(async () => {
  server = net.createServer((conn) => {
    let data = Buffer.alloc(0);
    conn.on("data", (chunk: Buffer) => {
      data = Buffer.concat([data, chunk]);
      const end = data.indexOf("\r\n\r\n");
      if (end === -1) return;
      const head = data.subarray(0, end).toString("latin1");
      const [method, path] = head.split(" ") as [string, string];
      const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? "0");
      if (data.length < end + 4 + length) return;
      if (/transfer-encoding: chunked/i.test(head) && method === "POST" && !data.subarray(end).includes("0\r\n\r\n")) return;
      conn.removeAllListeners("data");
      if (path === "/echo") {
        const body = JSON.stringify(data.toString("latin1"));
        conn.end(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
        return;
      }
      if (path === "/echo-method") {
        const body = `{"method": "${method}"}`;
        conn.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
        return;
      }
      const reply = REPLIES[path];
      if (reply === "stall") return;
      if (reply === "close" || reply === undefined) conn.end();
      else conn.end(reply);
    });
    conn.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

const get = async (path: string, opts: { timeout?: number; data?: Buffer } = {}) =>
  urlopen(new Request(base + path, { data: opts.data ?? null }), { timeout: opts.timeout ?? 2 });

/** The error urlopen + read() raise, or null. */
async function failure(path: string, timeout = 2): Promise<unknown> {
  try {
    const r = await get(path, { timeout });
    await r.read();
    return null;
  } catch (e) {
    return e;
  }
}

describe("the reader keeps http.client's leniencies", () => {
  test("headers in order, duplicates kept, every Set-Cookie", async () => {
    const r = await get("/ok");
    expect(r.getcode()).toBe(200);
    expect(r.info().items()).toEqual([
      ["X-Dup", "one"],
      ["x-dup", "two"],
      ["Set-Cookie", "a=1"],
      ["Set-Cookie", "b=2"],
      ["Content-Length", "2"],
    ]);
    expect(r.info().get("X-DUP")).toBe("one");
    expect(r.info().getAll("set-cookie")).toEqual(["a=1", "b=2"]);
    expect((await r.read()).toString()).toBe("{}");
  });

  test("an obs-fold continuation is kept in the value, CRLF and tab included", async () => {
    const r = await get("/folded");
    expect(r.info().get("X-First")).toBe("leading \t\r\n\tcontinued \t");
  });

  test("a header name with a space ends the headers (email.feedparser), and the reply is still a 200", async () => {
    const r = await get("/bad-name");
    expect(r.info().items()).toEqual([]);
    expect((await r.read()).toString()).toBe("{}");
  });

  test("a chunk's CRLF is discarded unchecked; EOF in the trailer ends the body", async () => {
    expect((await (await get("/chunk-odd-crlf")).read()).toString()).toBe("{}");
    expect((await (await get("/chunk-trailer-eof")).read()).toString()).toBe("{}");
  });

  test("bare LF lines, EOF inside the headers, a non-numeric Content-Length (read to EOF)", async () => {
    expect((await get("/lf-only")).info().items()).toEqual([
      ["Content-Length", "2"],
      ["X-A", "b"],
    ]);
    const cut = await get("/cut-headers");
    expect(cut.info().items()).toEqual([["X-One", "yes"]]);
    expect((await (await get("/invalid-length")).read()).toString()).toBe("{}");
  });

  test("100 Continue is skipped; 204 has no body whatever its Content-Length says", async () => {
    expect((await (await get("/100-continue")).read()).toString()).toBe("{}");
    const r = await get("/204-with-body");
    expect(r.getcode()).toBe(204);
    expect((await r.read()).length).toBe(0);
  });

  test("99 header lines and the blank line pass; 100 and the blank line (101 > 100) is HTTPException", async () => {
    expect((await get("/headers99")).getcode()).toBe(200);
    const e = await failure("/headers100");
    expect(e).toBeInstanceOf(HTTPException);
    expect((e as Error).message).toBe("got more than 100 headers");
  });
});

describe("the errors are Python's, worded as Python words them", () => {
  test("a Content-Length body cut by EOF: IncompleteRead on read(), the bytes on read(amt)", async () => {
    const e = await failure("/short-cl");
    expect(e).toBeInstanceOf(IncompleteRead);
    expect((e as Error).message).toBe("IncompleteRead(3 bytes read, 7 more expected)");
    expect((await (await get("/short-cl")).read(100)).toString()).toBe("abc");
    expect(((await failure("/short-chunked")) as Error).message).toBe("IncompleteRead(5 bytes read)");
  });

  test("status lines: BadStatusLine, UnknownProtocol, RemoteDisconnected", async () => {
    const low = await failure("/status-099");
    expect(low).toBeInstanceOf(BadStatusLine);
    expect((low as Error).message).toBe("HTTP/1.1 099 Low\r\n");
    expect(await failure("/leading-crlf")).toBeInstanceOf(BadStatusLine);
    expect(((await failure("/version9")) as Error).message).toBe("HTTP/9.9");
    expect(await failure("/version9")).toBeInstanceOf(UnknownProtocol);
    const gone = await failure("/close");
    expect(gone).toBeInstanceOf(RemoteDisconnected);
    expect(isHTTPException(gone)).toBe(true);
    expect((gone as Error).message).toBe("Remote end closed connection without response");
  });

  test("hostile sizes: a negative chunk is BufferedReader.read's ValueError; a huge declared size is IncompleteRead (3.11.18)", async () => {
    const minus = await failure("/chunk-minus-5");
    expect(minus).toBeInstanceOf(PyValueError);
    expect((minus as Error).message).toBe("read length must be non-negative or -1");
    expect(((await failure("/cl-2-63")) as Error).message).toBe(
      "IncompleteRead(3 bytes read, 9223372036854775805 more expected)",
    );
    expect(((await failure("/cl-2-32")) as Error).message).toBe("IncompleteRead(3 bytes read, 4294967293 more expected)");
  });

  test("3.11.18's bounds: 100 interim responses, 100 trailer lines", async () => {
    expect((await (await get("/interim-99")).read()).toString()).toBe("{}");
    expect(((await failure("/interim-100")) as Error).message).toBe("got more than 100 interim responses");
    expect((await (await get("/trailers-100")).read()).toString()).toBe("{}");
    const trailers = await failure("/trailers-101");
    expect(trailers).toBeInstanceOf(HTTPException);
    expect((trailers as Error).message).toBe("got more than 100 trailers");
  });

  test("a read that waits past the timeout is socket.timeout, unwrapped", async () => {
    const e = await failure("/stall", 0.3);
    expect(e).toBeInstanceOf(TimeoutError);
    expect((e as Error).message).toBe("timed out");
  });

  test("a refused connect is URLError around ConnectionRefusedError", async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const e = await urlopen(new Request(`http://127.0.0.1:${port}/x`), { timeout: 2 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(URLError);
    expect((e as URLError).reason).toBeInstanceOf(ConnectionRefusedError);
    expect(((e as URLError).reason as Error).message).toMatch(/^\[Errno \d+\] Connection refused$/);
  });

  test("host names and ports getaddrinfo refuses: idna's UnicodeError, a C long's OverflowError, non-ASCII by name", async () => {
    const err = async (url: string): Promise<Error> => (await urlopen(new Request(url), { timeout: 2 }).catch((x: unknown) => x)) as Error;
    const empty = await err("http://a..b/x");
    expect(empty.name).toBe("UnicodeError");
    expect(empty.message).toBe("encoding with 'idna' codec failed (UnicodeError: label empty or too long)");
    expect((await err(`http://${"a".repeat(64)}/x`)).message).toBe(
      "encoding with 'idna' codec failed (UnicodeError: label too long)",
    );
    const port = await err("http://127.0.0.1:9223372036854775808/x");
    expect(port.name).toBe("OverflowError");
    expect(port.message).toBe("Python int too large to convert to C long");
    const idn = await err("http://straße.localhost/x");
    expect(idn).toBeInstanceOf(URLError);
    expect(((idn as URLError).reason as Error).message).toBe(
      "non-ASCII host name 'straße.localhost': IDNA 2003 (nameprep) is not ported to TypeScript",
    );
  });

  test("a control character in the path is InvalidURL, before any connection", async () => {
    const e = await failure("/ok\x01");
    expect(e).toBeInstanceOf(InvalidURL);
    expect((e as Error).message).toBe("URL can't contain control characters. '/ok\\x01' (found at least '\\x01')");
  });
});

describe("TLS", () => {
  /** A TCP server that answers the ClientHello with `reply`, then holds the connection open for `holdMs`. */
  async function rawTls(reply: Buffer, holdMs: number): Promise<[net.Server, number]> {
    const srv = net.createServer((conn) => {
      conn.once("data", () => {
        conn.write(reply);
        setTimeout(() => conn.destroy(), holdMs);
      });
      conn.on("error", () => {});
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    return [srv, (srv.address() as net.AddressInfo).port];
  }

  test("a fatal alert in the clear is named as OpenSSL names it; a partial header that stalls times out", async () => {
    const cases: [Buffer, string][] = [
      [Buffer.from("15030300020228", "hex"), "[SSL: SSLV3_ALERT_HANDSHAKE_FAILURE] ssl/tls alert handshake failure (_ssl.c:1016)"],
      [Buffer.from("15030300020270", "hex"), "[SSL: TLSV1_UNRECOGNIZED_NAME] tlsv1 unrecognized name (_ssl.c:1016)"],
      [Buffer.from("160303ffff", "hex"), "[SSL] record layer failure (_ssl.c:1016)"],
      [Buffer.from("HTTP/"), "[SSL] record layer failure (_ssl.c:1016)"],
      [Buffer.from("30030300050000000000", "hex"), "[SSL: UNEXPECTED_MESSAGE] unexpected message (_ssl.c:1016)"],
      [Buffer.from("HTTP"), "_ssl.c:999: The handshake operation timed out"],
    ];
    for (const [reply, message] of cases) {
      const [srv, port] = await rawTls(reply, 1500);
      try {
        const e = (await urlopen(new Request(`https://127.0.0.1:${port}/x`), { timeout: 0.5, context: insecureContext() }).catch(
          (x: unknown) => x,
        )) as URLError;
        expect((e.reason as Error).message).toBe(message);
      } finally {
        srv.close();
      }
    }
  });

  test("a server that accepts and closes at once is SSLError (EOF during the handshake), not a reset", async () => {
    const closer = net.createServer((conn) => conn.end());
    await new Promise<void>((resolve) => closer.listen(0, "127.0.0.1", resolve));
    const port = (closer.address() as net.AddressInfo).port;
    try {
      const e = await urlopen(new Request(`https://127.0.0.1:${port}/x`), { timeout: 2, context: insecureContext() }).catch(
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(URLError);
      expect((e as URLError).reason).toBeInstanceOf(SSLError);
      expect(((e as URLError).reason as Error).message).toBe(
        "[SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred in violation of protocol (_ssl.c:1016)",
      );
    } finally {
      closer.close();
    }
  });
});

describe("urllib's handlers", () => {
  test("a 4xx is HTTPError carrying the response", async () => {
    const e = (await failure("/404")) as HTTPError;
    expect(e).toBeInstanceOf(HTTPError);
    expect(e.code).toBe(404);
    expect(e.message).toBe("HTTP Error 404: Not Found");
    expect((await e.read()).toString()).toBe("nope");
  });

  test("302 after a POST is followed as a GET; 307 after a POST is returned", async () => {
    const r = await get("/302", { data: Buffer.from("{}") });
    expect((await r.read()).toString()).toBe('{"method": "GET"}');
    const e = (await failure("/307")) as HTTPError | null;
    expect(e).toBeNull(); // a GET follows 307
    const post = await get("/307", { data: Buffer.from("{}") }).catch((x: unknown) => x);
    expect((post as HTTPError).code).toBe(307);
  });

  test("a Transfer-Encoding header from the caller makes urllib frame the body (encode_chunked)", async () => {
    const req = new Request(base + "/echo", {
      data: Buffer.from('{"q": "hi"}'),
      headers: [["Transfer-Encoding", "chunked"]],
    });
    const echoed = JSON.parse((await (await urlopen(req, { timeout: 2 })).read()).toString()) as string;
    expect(echoed.endsWith('Transfer-Encoding: chunked\r\nConnection: close\r\n\r\nB\r\n{"q": "hi"}\r\n0\r\n\r\n')).toBe(true);
    expect(echoed).not.toContain("Content-Length");
  });

  test("the proxy environment: lower case wins, no_proxy suffixes and *", () => {
    const proxies = getproxiesEnvironment({ HTTP_PROXY: "http://upper:1", http_proxy: "http://lower:2", no_proxy: ".example.com" });
    expect(proxies.get("http")).toBe("http://lower:2");
    expect(proxyBypassEnvironment("api.example.com:443", proxies)).toBe(true);
    expect(proxyBypassEnvironment("example.org", proxies)).toBe(false);
    expect(proxyBypassEnvironment("x", new Map([["no", "*"]]))).toBe(true);
    expect(getproxiesEnvironment({ HTTP_PROXY: "http://p:1", REQUEST_METHOD: "GET" }).has("http")).toBe(false);
  });

  test("urllib.parse: urlsplit's port check, urljoin, quote, unquote", () => {
    expect(() => urlsplit("http://h:99999/").port).toThrow("Port out of range 0-65535");
    expect(() => urlsplit("http://[::1:80/")).toThrow("Invalid IPv6 URL");
    expect(urljoin("http://h/a/b/c", "../d?x#y")).toBe("http://h/a/d?x#y");
    expect(quote("a b/é", "")).toBe("a%20b%2F%C3%A9");
    expect(unquote("a%20b%e9%zz")).toBe("a b�%zz");
  });
});

describe("a timeout past setTimeout's range", () => {
  test("a 25-day timeout waits for a slow reply instead of firing after 1 ms", async () => {
    // Bun fires a timer longer than 2^31 - 1 ms after 1 ms; Python's socket waits the whole timeout.
    const slow = net.createServer((conn) => {
      conn.once("data", () => {
        setTimeout(() => conn.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"), 300);
      });
      conn.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
    try {
      const port = (slow.address() as net.AddressInfo).port;
      for (const timeout of [2_200_000, 1e9]) {
        const response = await urlopen(new Request(`http://127.0.0.1:${port}/`), { timeout });
        expect(response.getcode()).toBe(200);
        expect((await response.read()).toString()).toBe("ok");
        response.close();
      }
    } finally {
      slow.close();
    }
  });
});
