// #305: timeout_s is one deadline over a whole HTTP call (the name lookup, connect, TLS, headers, body and every
// redirect), and one reply is read up to RESPONSE_CAP_BYTES. Before, it bounded each socket read, so a server that
// sent a byte now and then held a call open for ever.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import dns from "node:dns";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";

import { monotonic } from "../scripts/_common.ts";
import { RESPONSE_CAP_BYTES, type TransportError, sendHttp } from "../scripts/run_cases.ts";
import { PyDict, dumps } from "../scripts/_pyjson.ts";
import { type CallLimits, ConnectionRefusedError, Request, ResponseTooLarge, TimeoutError, type URLError, insecureContext, urlopen } from "../scripts/_pyhttp.ts";
import { type Dict, at, dict, put } from "./fixtures/lane4-util.ts";
import { cli, run, useCleanups } from "./support/proc.ts";
import { RUNNER, makeAdapter, makeCase, makePlan, runnerFixture } from "./support/runner.ts";

const cleanups = useCleanups();

/** One connection as the server saw it. */
interface Seen {
  path: string;
  message: string;
  openedAt: number;
  closedAt: number | null;
}

type Say = (write: (text: string | Buffer) => void, end: (text?: string) => void, every: (ms: number, f: (n: number) => void) => void) => void;

const HEAD = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n";
const json = (body: string): string => `${HEAD}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;

/** A server that answers what `say` picks for [path, message]; `seen` has every connection it read a request on. */
async function serve(say: (path: string, message: string) => Say, tlsOptions: tls.TlsOptions | null = null) {
  const seen: Seen[] = [];
  const onConn = (conn: net.Socket): void => {
    let data = "";
    let asked = false;
    const timers: ReturnType<typeof setInterval>[] = [];
    conn.on("error", () => {});
    conn.on("data", (chunk: Buffer) => {
      data += chunk.toString();
      const end = data.indexOf("\r\n\r\n");
      if (asked || end < 0 || data.length < end + 4 + Number(/content-length: (\d+)/i.exec(data)?.[1] ?? "0")) return;
      asked = true;
      const path = data.split(" ")[1] as string;
      const message = /"message": ?"([^"]*)"/.exec(data)?.[1] ?? "";
      const row: Seen = { path, message, openedAt: monotonic(), closedAt: null };
      seen.push(row);
      conn.on("close", () => {
        row.closedAt = monotonic();
        timers.forEach(clearInterval);
      });
      say(path, message)((t) => void conn.write(t), (t) => void (t === undefined ? conn.end() : conn.end(t)), (ms, f) => {
        let n = 0;
        f(n++);
        timers.push(setInterval(() => f(n++), ms));
      });
    });
  };
  const server = tlsOptions === null ? net.createServer(onConn) : tls.createServer(tlsOptions, onConn);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.add(() => server.close());
  const port = (server.address() as net.AddressInfo).port;
  return { seen, port, url: `${tlsOptions === null ? "http" : "https"}://127.0.0.1:${port}` };
}

/** A byte of `text` every 50 ms. */
const drip = (text: string): Say => (write, _end, every) => every(50, (n) => n < text.length && write(text[n] as string));
const ping: Say = (write, _end, every) => {
  write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n");
  every(50, () => write(": ping\n\n"));
};

/** What urlopen and the read of its body raise under `limits`, and how long that took. */
async function call(url: string, limits: Partial<CallLimits> & { within?: number }, timeout = 5): Promise<[unknown, number]> {
  const started = monotonic();
  const all = { deadline: limits.within === undefined ? null : started + limits.within, maxBytes: limits.maxBytes ?? null };
  try {
    const r = await urlopen(new Request(url), { timeout, context: insecureContext(), limits: all });
    return [(await r.read()).length, monotonic() - started];
  } catch (e) {
    return [e, monotonic() - started];
  }
}

/** Every connection the server read a request on is closed, soon after the call ended. */
async function allClosed(seen: Seen[]): Promise<boolean> {
  for (let i = 0; i < 100 && seen.some((s) => s.closedAt === null); i++) await Bun.sleep(10);
  return seen.every((s) => s.closedAt !== null);
}

describe("urlopen's deadline", () => {
  test("ends a reply that never stops coming, wherever it is, and closes the connection", async () => {
    const places: [string, Say][] = [
      ["the status line and headers", drip(json("{}") + "x".repeat(1000))],
      ["a body with a length", (write, _e, every) => { write(`${HEAD}Content-Length: 9999\r\n\r\n`); every(50, () => write("x")); }],
      ["a body to EOF", ping],
      ["a chunked body", (write, _e, every) => { write(`${HEAD}Transfer-Encoding: chunked\r\n\r\n`); every(50, () => write("1\r\nx\r\n")); }],
      ["interim replies", (write, _e, every) => every(50, () => write("HTTP/1.1 100 Continue\r\n\r\n"))],
      ["nothing at all", () => {}],
    ];
    const rows = await Promise.all(places.map(async ([name, say]) => {
      const app = await serve(() => say);
      const [e, took] = await call(app.url, { within: 0.5 });
      return [name, e instanceof TimeoutError, took >= 0.49 && took < 3, await allClosed(app.seen)];
    }));
    expect(rows).toEqual(places.map(([name]) => [name, true, true, true]));
  });

  test("without one, the timeout is still each read's own (the trace backend's)", async () => {
    const slow = await serve(() => (write, end) => {
      write(HEAD);
      setTimeout(() => write("Content-Length: 2\r\n\r\n"), 300);
      setTimeout(() => end("{}"), 600);
    });
    const [length, took] = await call(slow.url, {}, 0.5);
    expect([length, took > 0.55]).toEqual([2, true]);
  });

  test("is one for a chain of redirects, and no hop is asked after it", async () => {
    const app = await serve((path) => (_write, end) => {
      setTimeout(() => end(`HTTP/1.1 302 Found\r\nLocation: /${Number(path.slice(1)) + 1}\r\nContent-Length: 0\r\n\r\n`), 200);
    });
    const [e, took] = await call(`${app.url}/1`, { within: 0.5 });
    expect([e instanceof TimeoutError, took < 3]).toEqual([true, true]);
    await Bun.sleep(300);
    expect(app.seen.map((s) => s.path)).toEqual(["/1", "/2", "/3"]);
    expect(await allClosed(app.seen)).toBe(true);
  });

  test("over TLS: in the handshake and in the body, and the TCP connection is closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evalup-tls-"));
    cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
    const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
    const made = await run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=localhost"]);
    expect(made.code).toBe(0);
    const app = await serve(() => ping, { key: readFileSync(key), cert: readFileSync(cert) });
    const [e, took] = await call(app.url, { within: 1 });
    expect([e instanceof TimeoutError, (e as Error).message, took < 4]).toEqual([true, "The read operation timed out", true]);
    expect([app.seen.length, await allClosed(app.seen)]).toEqual([1, true]);

    let closed = 0;
    const mute = net.createServer((c) => c.on("error", () => {}).on("data", () => {}).on("close", () => (closed += 1)));
    await new Promise<void>((resolve) => mute.listen(0, "127.0.0.1", resolve));
    cleanups.add(() => mute.close());
    const [stalled, waited] = await call(`https://127.0.0.1:${(mute.address() as net.AddressInfo).port}`, { within: 0.4 });
    expect([(stalled as URLError).reason instanceof TimeoutError, waited < 3]).toEqual([true, true]);
    for (let i = 0; i < 100 && closed === 0; i++) await Bun.sleep(10);
    expect(closed).toBe(1);
  });

  describe("and name lookup", () => {
    let lookup: { mockRestore: () => void } | null = null;
    afterEach(() => lookup?.mockRestore());
    const resolveTo = (f: () => Promise<{ address: string; family: number }[]>): void => {
      lookup = spyOn(dns.promises, "lookup").mockImplementation(f as never);
    };

    test("covers a lookup that never answers", async () => {
      resolveTo(() => new Promise(() => {}));
      const [e, took] = await call("http://app.test/", { within: 0.4 });
      expect([(e as URLError).reason instanceof TimeoutError, took >= 0.39 && took < 3]).toEqual([true, true]);
    });

    test("leaves the second address its turn when the first swallows the connection", async () => {
      const app = await serve(() => (_w, end) => end(json("{}")));
      // 192.0.2.1 is TEST-NET-1: no host has it. A network that refuses it at once passes too.
      resolveTo(() => Promise.resolve([{ address: "192.0.2.1", family: 4 }, { address: "127.0.0.1", family: 4 }]));
      const [length, took] = await call(`http://app.test:${app.port}/`, { within: 2 }, 2);
      expect([length, took < 1.9]).toEqual([2, true]);
    });

    test("reports the last address's error when none connects, a refusal after a first that never answered", async () => {
      const gone = net.createServer();
      await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
      const port = (gone.address() as net.AddressInfo).port;
      await new Promise<void>((resolve) => gone.close(() => resolve()));
      const hosts = ["192.0.2.1", "127.0.0.1"];
      resolveTo(() => Promise.resolve(hosts.map((address) => ({ address, family: 4 }))));
      const real = net.connect;
      const connect = spyOn(net, "connect").mockImplementation(((o: net.TcpNetConnectOpts) =>
        o.host === "192.0.2.1" ? new net.Socket() : real(o)) as never);
      try {
        const [e] = await call(`http://app.test:${port}/`, { within: 0.6 }, 0.6);
        expect((e as URLError).reason).toBeInstanceOf(ConnectionRefusedError);
      } finally {
        connect.mockRestore();
      }
    });

    test("does not give up a first address that is only slow", async () => {
      const app = await serve(() => (_w, end) => end(json("{}")));
      resolveTo(() => Promise.resolve([{ address: "192.0.2.1", family: 4 }, { address: "192.0.2.2", family: 4 }]));
      // The first connects after 0.9 s of 1.5, past its share; the second never does.
      const real = net.connect;
      const made: net.Socket[] = [];
      const connect = spyOn(net, "connect").mockImplementation(((o: net.TcpNetConnectOpts) => {
        const sock = new net.Socket({ allowHalfOpen: true });
        made.push(sock);
        if (o.host === "192.0.2.1") setTimeout(() => sock.connect(app.port, "127.0.0.1"), 900);
        return sock;
      }) as never);
      try {
        const [length, took] = await call("http://app.test/", { within: 1.5 }, 1.5);
        expect([length, took >= 0.85, made.length, made[1]?.destroyed]).toEqual([2, true, 2, true]);
      } finally {
        connect.mockRestore();
      }
      expect(net.connect).toBe(real);
    });
  });
});

describe("urlopen's size limit", () => {
  test("is not met by a reply of exactly that many bytes, and is by one more, however it is framed", async () => {
    const body = "x".repeat(200_000);
    const framed: [string, string][] = [
      ["a length", `${HEAD}Content-Length: ${body.length}\r\n\r\n${body}`],
      ["to EOF", `${HEAD}\r\n${body}`],
      ["chunked", `${HEAD}Transfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`],
      ["headers", `${HEAD}${`X-Pad: ${"y".repeat(60_000)}\r\n`.repeat(4)}Content-Length: 2\r\n\r\n{}`],
    ];
    for (const [name, reply] of framed) {
      const app = await serve(() => (_w, end) => end(reply));
      const [read] = await call(app.url, { maxBytes: reply.length });
      expect([name, read]).toEqual([name, name === "headers" ? 2 : body.length]);
      const [e] = await call(app.url, { maxBytes: reply.length - 1 });
      expect([name, e instanceof ResponseTooLarge, await allClosed(app.seen)]).toEqual([name, true, true]);
    }
  });

  test("is met while the request is still being sent", async () => {
    // Floods its reply and never reads: a body this large cannot all be handed over.
    const flood = net.createServer((conn) => {
      conn.on("error", () => {});
      conn.pause();
      conn.write(`${HEAD}\r\n`);
      for (let i = 0; i < 64; i++) conn.write(Buffer.alloc(1 << 18, "x"));
    });
    await new Promise<void>((resolve) => flood.listen(0, "127.0.0.1", resolve));
    cleanups.add(() => flood.close());
    const started = monotonic();
    const e = await urlopen(
      new Request(`http://127.0.0.1:${(flood.address() as net.AddressInfo).port}/`, { data: Buffer.alloc(40 << 20, "y") }),
      { timeout: 5, limits: { deadline: started + 5, maxBytes: 1 << 20 } }).catch((x: unknown) => x);
    expect([(e as URLError).reason instanceof ResponseTooLarge, monotonic() - started < 4]).toEqual([true, true]);
  });

  test("a declared length past it is refused before the body is read", async () => {
    const app = await serve(() => (write) => write(`${HEAD}Content-Length: 5000000\r\n\r\n`));
    const [e, took] = await call(app.url, { maxBytes: 1000 });
    expect([(e as Error).message, took < 2]).toEqual(["the reply declares 5000000 bytes, more than 1000", true]);
    expect(await allClosed(app.seen)).toBe(true);
  });
});

describe("send_http", () => {
  const send = (url: string, timeout: number): Promise<TransportError> =>
    sendHttp(url, "POST", new PyDict(), new PyDict([["message", "hi"]]), timeout, false).then(
      (r) => { throw new Error(`answered: ${dumps(r)}`); }, (e: unknown) => e as TransportError);

  test("says how far the call had got, as a timeout, and an error status's body is under the deadline too", async () => {
    for (const [say, why] of [
      [(() => {}) as Say, "the app had not answered in that time"],
      [ping, "the app had not finished its reply. timeout_s covers the whole call, so a slow stream needs a larger one"],
      [((write, _e, every) => { write("HTTP/1.1 400 Bad\r\n\r\n"); every(50, () => write("x")); }) as Say,
        "the app had not finished its reply. timeout_s covers the whole call, so a slow stream needs a larger one"],
    ] as const) {
      const app = await serve(() => say);
      const e = await send(app.url, 0.4);
      expect([e.name, e.kind, e.message]).toEqual(["TransportError", "timeout", `timed out after 0.4s: ${why}`]);
      expect(await allClosed(app.seen)).toBe(true);
    }
  });

  test("a reply past 64 MiB is a failed call, not a crash, and names the limit", async () => {
    expect(RESPONSE_CAP_BYTES).toBe(67_108_864);
    const declared = await serve(() => (write) => write(`${HEAD}Content-Length: 600000000\r\n\r\n`));
    const e = await send(declared.url, 5);
    expect([e.kind, e.message]).toEqual(["transport", "the reply declares 600000000 bytes, more than 67108864 (64 MiB), the most evalup reads of one reply"]);
    const mib = Buffer.alloc(1 << 20, "x");
    const endless = await serve(() => (write, _end, every) => {
      write(`${HEAD}\r\n`);
      every(1, () => { for (let i = 0; i < 8; i++) write(mib); });
    });
    const past = await send(endless.url, 20);
    expect([past.kind, past.message]).toEqual(["transport", "the reply is larger than 67108864 bytes (64 MiB), the most evalup reads of one reply"]);
    expect(await allClosed(endless.seen)).toBe(true);
  });
});

describe("a run", () => {
  const fx = runnerFixture();
  const app = (): ReturnType<typeof serve> => serve((path, message) => path === "/" || message === "fine"
    ? (_w, end) => end(json('{"message": "ok"}')) : message === "ping" ? ping : drip(json(`{"message": "ok ${"x".repeat(500)}"}`)));
  const planOf = (url: string, texts: string[], timeout: number): Dict => {
    const plan = makePlan(fx.state, url, texts.map((content, i) => put(makeCase(`c-${i + 1}`), "input", { messages: [{ role: "user", content }] })));
    put(dict(plan, "execution"), "timeout_s", timeout);
    put(dict(plan, "execution"), "infra_rate_abort", 1);
    return plan;
  };

  test("an endless stream is retried, then infra_error as any timeout is, and the next case runs", async () => {
    const stub = await app();
    const started = monotonic();
    const [rc, , proc] = await fx.invoke(planOf(stub.url, ["ping", "drip", "fine"], 0.5));
    expect([rc, proc.stdout, monotonic() - started < 15]).toEqual([0, "", true]);
    expect(fx.jsonl("verdicts.jsonl").map((r) => at(r, "verdict"))).toEqual(["infra_error", "infra_error", "pass"]);
    expect(stub.seen.map((s) => s.message)).toEqual(["", "ping", "ping", "drip", "drip", "fine"]);
    expect(await allClosed(stub.seen)).toBe(true);
    const response = fx.read("cases", "c-1", "response.json");
    expect([at(response, "attempts"), at(response, "crashed"), at(response, "status")]).toEqual([2, false, null]);
    expect(at(response, "error")).toStartWith("timed out after 0.5s: the app had not finished its reply.");
    const gate = await run([...cli("gate"), fx.outDir()]);
    expect(gate.stdout).toContain("infra: c-1 \u2014 error: timed out after 0.5s: ");
  });

  test("the probe and the health check end at it too", async () => {
    const stub = await app();
    const path = join(fx.tmp, "adapter.json");
    writeFileSync(path, dumps(makeAdapter(stub.url)));
    const probe = await run([...cli(RUNNER), "--probe", "--adapter", path, "--message", "ping", "--timeout", "0.5"], { env: { EVAL_USER_ID: "1" } });
    expect([probe.code, probe.stdout.includes("no usable response: timed out after 0.5s: the app had not finished its reply.")]).toEqual([3, true]);
    const slow = await serve(() => ping);
    const [rc, payload] = await fx.invoke(planOf(slow.url, ["fine"], 0.5));
    expect([rc, at(payload, "error")]).toEqual([3, `health check GET ${slow.url} failed: timed out after 0.5s: the app had not ` +
      "finished its reply. timeout_s covers the whole call, so a slow stream needs a larger one"]);
  });

  test("an app that is down is asked about, at the health check and by the probe (#313)", async () => {
    const hint = /\[Errno \d+\] Connection refused: nothing is listening there\. Is the app running, and is invocation\.base_url its address\?/;
    const gone = net.createServer();
    await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(gone.address() as net.AddressInfo).port}`;
    await new Promise<void>((resolve) => gone.close(() => resolve()));
    const [rc, payload] = await fx.invoke(planOf(url, ["fine"], 5));
    expect(rc).toBe(3);
    expect(at(payload, "error")).toMatch(hint);
    const path = join(fx.tmp, "adapter.json");
    writeFileSync(path, dumps(makeAdapter(url)));
    const probe = await run([...cli(RUNNER), "--probe", "--adapter", path, "--message", "fine"], { env: { EVAL_USER_ID: "user-77" } });
    expect(probe.code).toBe(3);
    expect(probe.stdout).toMatch(hint);
  });
});
