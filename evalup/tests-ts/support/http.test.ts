// support/http.ts: the core's own behaviour. Byte parity with the Python fakes was support/parity.test.ts, deleted
// with them when stage 6 closed.
import { describe, expect, test } from "bun:test";
import net from "node:net";
import { PyDict, dumps } from "../../scripts/_pyjson.ts";
import { FakeApp, HttpApp, RawApp, RequestHeaders, StubApp, closeAllApps, headerPairs, parseHeaderLines } from "./http.ts";
import { BUN, run } from "./proc.ts";

/** Send `request` and read until the server closes, or until `until` is in the bytes read. */
function exchange(port: number, request: string, until?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = "";
    const sock = net.connect(port, "127.0.0.1", () => sock.write(request));
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`timed out with ${JSON.stringify(got)}`));
    }, 5000);
    sock.on("data", (c: Buffer) => {
      got += c.toString("latin1");
      if (until !== undefined && got.includes(until)) {
        clearTimeout(timer);
        sock.destroy();
        resolve(got);
      }
    });
    sock.on("error", reject);
    sock.on("close", () => {
      clearTimeout(timer);
      resolve(got);
    });
  });
}

const fetchIn = (url: string, init = "{}"): string[] =>
  [BUN, "-e", `fetch(${JSON.stringify(url)}, ${init}).then(async r => process.stdout.write(r.status + " " + await r.text()), e => process.stdout.write("ERR " + e.code))`];

describe("request headers", () => {
  test("dict(self.headers): one key per spelling, each the first value of its name", () => {
    const h = new RequestHeaders([["X-A", "1"], ["x-a", "2"], ["Host", "h"], ["X-A", "3"]]);
    expect([...h.toDict()]).toEqual([["X-A", "1"], ["x-a", "1"], ["Host", "h"]]);
    expect(h.get("X-a")).toBe("1");
    expect(h.getAll("x-A")).toEqual(["1", "2", "3"]);
    expect(h.get("missing")).toBeNull();
  });

  test("compat32's parse: left-stripped, folded lines appended raw, a line with no colon dropped", () => {
    expect(parseHeaderLines(["A:  v \r\n", "B: one\r\n", "  two\r\n", "\tthree\r\n", "junk\r\n", "C:\r\n"]))
      .toEqual([["A", "v "], ["B", "one\r\n  two\r\n\tthree"], ["C", ""]]);
  });

  test("a responder's headers: a PyDict, a plain object or pairs", () => {
    expect(headerPairs(new PyDict([["A", "1"]]))).toEqual([["A", "1"]]);
    expect(headerPairs({ B: "2" })).toEqual([["B", "2"]]);
    expect(headerPairs([["S", "1"], ["S", "2"]])).toEqual([["S", "1"], ["S", "2"]]);
    expect(headerPairs(null)).toEqual([]);
  });
});

describe("HttpApp", () => {
  test("HTTP/1.0: the status line, Server and Date, the reply's headers in order, then close", async () => {
    const app = await new HttpApp(() => ({ status: 201, headers: [["B", "2"], ["A", "1"], ["Content-Length", "1"]], body: "x" })).start();
    try {
      const got = await exchange(app.port, "GET / HTTP/1.1\r\n\r\n");
      expect(got).toMatch(/^HTTP\/1\.0 201 Created\r\nServer: BaseHTTP\/0\.6 Python\/3\.11\r\nDate: \w{3}, \d\d \w{3} \d{4} \d\d:\d\d:\d\d GMT\r\nB: 2\r\nA: 1\r\nContent-Length: 1\r\n\r\nx$/);
    } finally {
      await app.close();
    }
  });

  test("HTTP/1.1 keeps the connection until asked to close", async () => {
    let n = 0;
    const app = await new HttpApp(() => ({ status: 200, headers: [["Content-Length", "1"]], body: String(++n) }),
      { protocol: "HTTP/1.1" }).start();
    try {
      const two = "GET / HTTP/1.1\r\n\r\nGET / HTTP/1.1\r\nConnection: close\r\n\r\n";
      const got = await exchange(app.port, two);
      expect(got.match(/HTTP\/1\.1 200 OK/g)?.length).toBe(2);
      expect(got.endsWith("2")).toBe(true);
      // An open connection stays open: read one answer and stop.
      const one = await exchange(app.port, "GET / HTTP/1.1\r\n\r\n", "\r\n\r\n3");
      expect(one).toEndWith("3");
    } finally {
      await app.close();
    }
  });

  test("a slow handler does not hold up another request", async () => {
    // By order, not the clock (Sol's review of #255): /slow is inside its handler and held there until /fast has
    // been answered, so /fast can only finish if the server serves it while /slow is in flight. Each exchange is an
    // outcome that never rejects, observed from its start, so a broken server fails an assertion here rather than
    // leaving a rejection outside the test's own awaits.
    type Outcome = { ok: true; got: string } | { ok: false; err: unknown };
    const outcome = (p: Promise<string>): Promise<Outcome> =>
      p.then((got) => ({ ok: true as const, got }), (err: unknown) => ({ ok: false as const, err }));
    let entered: () => void = () => undefined;
    const slowIn = new Promise<void>((r) => (entered = r));
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    const app = await new HttpApp(async (req) => {
      if (req.path === "/slow") {
        entered();
        await held;
      }
      return { status: 200, headers: [["Content-Length", "2"]], body: "ok" };
    }).start();
    const pending: Promise<Outcome>[] = [];
    try {
      let slowSettled = false;
      const slow = outcome(exchange(app.port, "GET /slow HTTP/1.0\r\n\r\n"));
      pending.push(slow);
      void slow.then(() => (slowSettled = true));
      // /slow must reach its handler, not finish (or fail) before it does.
      const first = await Promise.race([slowIn.then(() => "entered"), slow.then(() => "settled")]);
      expect(first).toBe("entered");
      const fastP = outcome(exchange(app.port, "GET /fast HTTP/1.0\r\n\r\n"));
      pending.push(fastP);
      const fast = await fastP;
      expect(fast.ok && fast.got.endsWith("ok")).toBe(true);
      expect(slowSettled).toBe(false);
      release();
      const slowGot = await slow;
      expect(slowGot.ok && slowGot.got.endsWith("ok")).toBe(true);
    } finally {
      release();
      await Promise.all(pending);
      await app.close();
    }
  });

  test("an async-iterable body is written chunk by chunk", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const app = await new HttpApp(() => ({
      status: 200,
      body: (async function* () {
        yield "first;";
        await gate;
        yield "second";
      })(),
    })).start();
    try {
      const first = await exchange(app.port, "GET / HTTP/1.0\r\n\r\n", "first;");
      expect(first).toEndWith("\r\n\r\nfirst;");
      release();
      expect(await exchange(app.port, "GET / HTTP/1.0\r\n\r\n")).toEndWith("first;second");
    } finally {
      await app.close();
    }
  });

  test("a null status and a handler that throws both drop the connection without a byte", async () => {
    const app = await new HttpApp((req) => {
      if (req.path === "/throw") throw new Error("boom");
      return { status: null };
    }).start();
    try {
      expect(await exchange(app.port, "GET /drop HTTP/1.0\r\n\r\n")).toBe("");
      expect(await exchange(app.port, "GET /throw HTTP/1.0\r\n\r\n")).toBe("");
      expect(app.errors.length).toBe(1);
      // A client sees the connection end before any status line (RemoteDisconnected in Python).
      const p = await run(fetchIn(`${app.baseUrl}/drop`));
      expect(p.stdout).toStartWith("ERR ");
    } finally {
      await app.close();
    }
  });

  test("the body is the Content-Length bytes", async () => {
    const seen: string[] = [];
    const app = await new HttpApp((req) => {
      seen.push(Buffer.from(req.body).toString("utf8"));
      return { status: 204 };
    }).start();
    try {
      await exchange(app.port, "POST / HTTP/1.0\r\nContent-Length: 3\r\n\r\nabcdef");
      await exchange(app.port, "POST / HTTP/1.0\r\n\r\nignored");
      await exchange(app.port, "POST / HTTP/1.0\r\nContent-Length: nope\r\n\r\n");
      expect(seen).toEqual(["abc", ""]);
    } finally {
      await app.close();
    }
  });

  test("close() cuts an open connection and frees the port", async () => {
    const app = await new HttpApp(async () => {
      await Bun.sleep(10_000);
      return { status: 200 };
    }).start();
    const hung = exchange(app.port, "GET / HTTP/1.0\r\n\r\n");
    await Bun.sleep(100);
    await app.close();
    expect(await hung).toBe("");
  });

  test("closeAllApps closes what a test left open", async () => {
    const app = await new HttpApp(() => ({ status: 200 })).start();
    const port = app.port;
    await closeAllApps();
    const refused = await new Promise<boolean>((resolve) => {
      const s = net.connect(port, "127.0.0.1");
      s.on("connect", () => {
        s.destroy();
        resolve(false);
      });
      s.on("error", () => resolve(true));
    });
    expect(refused).toBe(true);
  });
});

describe("the wrappers", () => {
  test("FakeApp records each call before answering, and writes json.dumps's separators", async () => {
    const app = await FakeApp.start((path, body) => [200, new PyDict<unknown>([["path", path], ["got", body]]),
      { "X-Seen": "1" }]);
    try {
      const p = await run(fetchIn(`${app.baseUrl}/api`, '{method: "POST", body: \'{"a": [1, 2.0]}\', headers: {"X-User-Id": "7"}}'));
      expect(p.stdout).toBe('200 {"path": "/api", "got": {"a": [1, 2.0]}}');
      expect(app.calls.length).toBe(1);
      expect(app.calls[0]?.path).toBe("/api");
      expect(dumps(app.calls[0]?.body)).toBe('{"a": [1, 2.0]}');
      expect(app.calls[0]?.headers.get("X-User-Id") ?? app.calls[0]?.headers.get("x-user-id")).toBe("7");
    } finally {
      await app.close();
    }
  });

  test("RawApp: the responder's content type and text; calls are the parsed bodies", async () => {
    const app = await RawApp.start((path) => [200, "text/event-stream; charset=utf-8", `data: ${path}\n\n`]);
    try {
      const p = await run(fetchIn(app.baseUrl + "/s", '{method: "POST", body: \'{"q": 1}\'}'));
      expect(p.stdout).toBe("200 data: /s\n\n");
      expect(dumps(app.calls)).toBe('[{"q": 1}]');
    } finally {
      await app.close();
    }
  });

  test("StubApp: a payload that is not a str is json.dumps'd; calls leave out the health check", async () => {
    const app = await StubApp.start((path) => [200, "application/json", path === "/" ? "up" : new PyDict([["k", "v"]])]);
    try {
      expect((await run(fetchIn(app.baseUrl + "/"))).stdout).toBe("200 up");
      expect((await run(fetchIn(app.baseUrl + "/chat", '{method: "POST", body: "[1]"}'))).stdout).toBe('200 {"k": "v"}');
      expect(app.calls.map((c) => c.path)).toEqual(["/chat"]);
      expect(app.allCalls.length).toBe(2);
    } finally {
      await app.close();
    }
  });
});
