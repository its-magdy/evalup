// The fake-app parity test (stage 6, docs/stage-6-plan.md §2, 0.3 and §5 R4): the same raw requests go to the
// Python FakeApp (tests/_fx_runner.py) and HelpdeskApp (tests/_fx_example.py), each in a Python child, and to the
// TS ones in support/http.ts and support/helpdesk.ts; the response bytes must be the same, but for the `Date` and
// `Server` lines. Temporary: lane Z deletes it with the Python fakes.
//
// Not compared: a status whose phrase CPython 3.13 renamed (413, 416, 422; the core keeps 3.11's; 414 is compared
// in 3.11's words), and the
// <style> block 3.13 added to send_error's page (normal() below takes it out).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import { join } from "node:path";
import { type JsonValue, type PyDict } from "../../scripts/_pyjson.ts";
import { float } from "../../scripts/_pynum.ts";
import { HelpdeskApp } from "./helpdesk.ts";
import { FakeApp, type FakeReply } from "./http.ts";
import { type Child, PYTHON, ROOT, start } from "./proc.ts";
import { pd } from "./runner.ts";

const TESTS = join(ROOT, "tests");

/** The responder both FakeApps run. Kept in step with PY_RESPONDER below. */
function responder(path: string, body: JsonValue, headers: PyDict<string>): FakeReply {
  if (path === "/drop") return [null, null, null];
  if (path.startsWith("/status/")) {
    const n = Number(path.slice("/status/".length));
    return [n, pd({ status: n, body }), {}];
  }
  if (path === "/headers") {
    return [200, pd({ headers, body }), { "Set-Cookie": "sid=1; Path=/", "X-Extra": "yes" }];
  }
  return [200, pd({ path, body, headers, floats: [float(1), 2.5, 0.1, float(-0)], text: "\u00e9 \u2713 \u2028",
    n: null, t: true, big: 12345678901234 }), {}];
}

const PY_RESPONDER = String.raw`
def responder(path, body, headers):
    if path == "/drop":
        return None, None, None
    if path.startswith("/status/"):
        n = int(path[len("/status/"):])
        return n, {"status": n, "body": body}, {}
    if path == "/headers":
        return 200, {"headers": headers, "body": body}, {"Set-Cookie": "sid=1; Path=/", "X-Extra": "yes"}
    return 200, {"path": path, "body": body, "headers": headers, "floats": [1.0, 2.5, 0.1, -0.0],
                 "text": "\u00e9 \u2713 \u2028", "n": None, "t": True, "big": 12345678901234}, {}
`;

/** A Python child serving one fake app; it prints the port, then waits to be killed. */
async function pythonApp(setup: string): Promise<{ child: Child; port: number }> {
  const code = `import sys, threading\nsys.path.insert(0, ${JSON.stringify(TESTS)})\n${setup}\n` +
    "print(app.server.server_address[1], flush=True)\nthreading.Event().wait()\n";
  const child = start([PYTHON, "-c", code], { cwd: ROOT });
  const line = await child.readline("stdout", 20);
  const port = Number(line.trim());
  if (!Number.isInteger(port) || port <= 0) {
    child.kill();
    throw new Error(`the Python app did not start: ${line} ${(await child.communicate()).stderr}`);
  }
  return { child, port };
}

/** Send `request`, read until the server closes the connection (or `ms` pass), return the bytes. */
function exchange(port: number, request: string | Uint8Array, ms = 5000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = net.connect(port, "127.0.0.1", () => sock.write(request));
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`no close within ${ms} ms; got ${JSON.stringify(Buffer.concat(chunks).toString("latin1"))}`));
    }, ms);
    sock.on("data", (c: Buffer) => chunks.push(c));
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    sock.on("close", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
  });
}

/** The response with its Date and Server lines taken out. A send_error page also loses the <style> block CPython
 * 3.13 added to it, and so its Content-Length: the core writes 3.11's page. */
function normal(bytes: Buffer): string {
  // Date and Server only in a head (the lane 0 review: a body line of that shape must still be compared).
  // 414's phrase is the one 3.13 renamed that a parity case sends: both sides are compared in 3.11's words.
  let text = bytes.toString("latin1").replaceAll("414 URI Too Long", "414 Request-URI Too Long")
    .replaceAll("Message: URI Too Long.", "Message: Request-URI Too Long.").replace(/(^|\r\n)((?:[^\r\n]+\r\n)*?)\r\n/g, (head: string) =>
    head.replace(/(^|\r\n)(Date|Server): [^\r\n]*(?=\r\n)/g, ""));
  if (text.includes("<title>Error response</title>")) {
    text = text.replace(/ {8}<style type="text\/css">\n[^]*? {8}<\/style>\n/, "")
      .replace(/^Content-Length: \d+\r\n/m, "Content-Length: <n>\r\n");
  }
  return text;
}

const post = (path: string, body: string, extra = "", version = "HTTP/1.1"): string => {
  const b = Buffer.from(body, "utf8");
  return `POST ${path} ${version}\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n${extra}` +
    `Content-Length: ${b.length}\r\n\r\n${body}`;
};

describe("FakeApp parity with tests/_fx_runner.py", () => {
  let py: { child: Child; port: number };
  let ts: FakeApp;
  beforeAll(async () => {
    py = await pythonApp(`${PY_RESPONDER}\nfrom _fx_runner import FakeApp\napp = FakeApp(responder)`);
    ts = await FakeApp.start(responder);
  });
  afterAll(async () => {
    py.child.kill();
    await ts.close();
  });

  const same = async (request: string | Uint8Array): Promise<string> => {
    const [a, b] = await Promise.all([exchange(py.port, request), exchange(ts.http.port, request)]);
    expect(normal(b)).toBe(normal(a));
    return normal(b);
  };

  const cases: [string, string | Uint8Array][] = [
    ["a JSON POST", post("/api/chat/ask", '{"sessionId": "s-1", "message": "how many?", "n": [1, 2.0]}')],
    ["a GET with no body", "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: */*\r\n\r\n"],
    ["a body that is not JSON", post("/x", "{not json")],
    ["a body that is not UTF-8", Buffer.concat([Buffer.from("POST /x HTTP/1.1\r\nContent-Length: 2\r\n\r\n"),
      Buffer.from([0xff, 0xfe])])],
    ["a JSON body that is a list", post("/x", "[1, 2, 3]")],
    ["a repeated header in two spellings", post("/headers", "{}", "X-Dup: one\r\nx-dup: two\r\nX-DUP: three\r\n")],
    ["a folded header", post("/headers", "{}", "X-Fold: first\r\n  second\r\n\tthird\r\n")],
    ["a header with no space and a trailing one", post("/headers", "{}", "X-Tight:v\r\nX-Trail: v \r\n")],
    ["the responder's own headers", post("/headers", '{"a": 1}')],
    ["status 404", post("/status/404", '{"q": "?"}')],
    ["status 429", post("/status/429", "{}")],
    ["status 500", post("/status/500", "{}")],
    ["status 503", post("/status/503", "{}")],
    ["a query string", "GET /p?a=1&b=%20 HTTP/1.1\r\nHost: x\r\n\r\n"],
    ["a path with a double slash", "GET //twice/over HTTP/1.1\r\nHost: x\r\n\r\n"],
    ["an HTTP/1.0 request", post("/x", '{"v": 1}', "", "HTTP/1.0")],
    ["keep-alive asked of an HTTP/1.0 app", post("/x", "{}", "Connection: keep-alive\r\n")],
    ["a dropped connection", post("/drop", "{}")],
    ["an HTTP/0.9 request (no version: no status line, no headers)", "GET /p\r\n\r\n"],
    ["an unknown version", "GET / HTTP/x.1\r\n\r\n"],
    ["a request line of four words", "GET / HTTP/1.1 extra\r\n\r\n"],
    // The lane 0 review: 414, the header cap at its edge, an over-long header line.
    ["a request line over 65536 bytes (414)", `GET /${"a".repeat(65540)} HTTP/1.1\r\n\r\n`],
    ["99 headers", `GET / HTTP/1.1\r\n${Array.from({ length: 99 }, (_, i) => `X-H${i}: v\r\n`).join("")}\r\n`],
    ["100 headers (431)", `GET / HTTP/1.1\r\n${Array.from({ length: 100 }, (_, i) => `X-H${i}: v\r\n`).join("")}\r\n`],
    ["101 headers (431)", `GET / HTTP/1.1\r\n${Array.from({ length: 101 }, (_, i) => `X-H${i}: v\r\n`).join("")}\r\n`],
    ["a header line over 65536 bytes (431)", `GET / HTTP/1.1\r\nX-Long: ${"b".repeat(65540)}\r\n\r\n`],
  ];
  for (const [name, request] of cases) {
    test(name, async () => {
      await same(request);
    });
  }

  test("a dropped connection sends nothing", async () => {
    expect(await same(post("/drop", "{}"))).toBe("");
  });

  test("an unknown method: 501, its page as 3.11 writes it", async () => {
    const text = await same("PUT /x HTTP/1.1\r\nContent-Length: 0\r\n\r\n");
    expect(text).toStartWith("HTTP/1.0 501 Unsupported method ('PUT')\r\n");
  });
});

describe("HelpdeskApp parity with tests/_fx_example.py (HTTP/1.1)", () => {
  let py: { child: Child; port: number };
  let ts: HelpdeskApp;
  beforeAll(async () => {
    py = await pythonApp("from _fx_example import HelpdeskApp\napp = HelpdeskApp()");
    ts = await HelpdeskApp.start();
  });
  afterAll(async () => {
    py.child.kill();
    await ts.close();
  });

  const same = async (request: string | Uint8Array): Promise<void> => {
    const [a, b] = await Promise.all([exchange(py.port, request), exchange(ts.http.port, request)]);
    expect(normal(b)).toBe(normal(a));
  };
  const close = "Connection: close\r\n";

  test("each answer, and the out-of-scope 400", async () => {
    for (const m of ["what did I spend on invoices?", "how many surgeons on nights?", "nurses on the night shift?",
      "please DELETE invoice 4", "what's the weather?", ""]) {
      await same(post("/api/chat/ask", JSON.stringify({ message: m }), close));
    }
  });

  test("the health check and a 404", async () => {
    await same(`GET /healthz HTTP/1.1\r\n${close}\r\n`);
    await same(`GET /nope HTTP/1.1\r\n${close}\r\n`);
  });

  test("bad JSON, an empty body and a JSON null are a message of ''", async () => {
    await same(post("/api/chat/ask", "{oops", close));
    await same(`POST /api/chat/ask HTTP/1.1\r\n${close}\r\n`);
    await same(post("/api/chat/ask", "null", close));
  });

  test("keep-alive: two requests on one connection, the second closing it", async () => {
    await same(post("/api/chat/ask", '{"message": "invoice"}') + post("/api/chat/ask", '{"message": "nurse"}', close));
  });

  test("an HTTP/1.0 request is answered in 1.1 and closed", async () => {
    await same(post("/api/chat/ask", '{"message": "shift"}', "", "HTTP/1.0"));
  });

  test("a JSON body that is truthy but not a dict drops the connection", async () => {
    await same(post("/api/chat/ask", "[1]", close));
  });

  // The lane 0 review: an HTTP/1.1 app answers Expect: 100-continue before it reads the body.
  test("Expect: 100-continue gets its 100 before the answer", async () => {
    await same(post("/api/chat/ask", '{"message": "invoice"}', "Expect: 100-continue\r\n" + close));
  });
});
