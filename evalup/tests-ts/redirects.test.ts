// Redirects: a request is redirected only within its own origin, and every redirect is recorded. Another origin
// never sees the request's headers, and its reply is never read as the app's. (urllib, which _pyhttp ports, follows
// one anywhere with every header but Content-*.)
import { beforeEach, describe, expect, test } from "bun:test";

import { JaegerError, fetch as jaegerFetch } from "../scripts/_jaeger.ts";
import { type PyDict, dumps } from "../scripts/_pyjson.ts";
import { HTTPError, type Redirect, Request, sameOrigin, urlopen } from "../scripts/_pyhttp.ts";
import { getIn, setIn } from "./fixtures/lane1-util.ts";
import { useCleanups } from "./support/proc.ts";
import { FakeApp, makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";

const cleanups = useCleanups();
let other: FakeApp;

beforeEach(async () => {
  other = await FakeApp.start(() => [200, pd({ message: "ok, from elsewhere" }), {}]);
  const app = other;
  cleanups.add(() => app.close());
});

describe("sameOrigin", () => {
  test("scheme, host and port all count, defaults and case included", () => {
    for (const [a, b] of [
      ["http://h/x", "http://h:80/y"], ["https://H.example/x", "https://h.example:443/"], ["http://h:8000/", "http://h:8000?q"],
      ["http://[::1]:8000/", "http://[::1]:8000/x"], ["http://h:/x", "http://h/x"],
    ] as const) expect([a, b, sameOrigin(a, b)]).toEqual([a, b, true]);
    for (const [a, b] of [
      ["http://h/", "https://h/"], ["http://h:8000/", "http://h:8001/"], ["http://127.0.0.1:1/", "http://localhost:1/"],
      ["http://h/", "http://h.evil.example/"], ["http://h:8000/", "http://h:8000@evil.example/"],
      ["http://h/", "ftp://h/"], ["http://h/", "http://user@h/"],
    ] as const) expect([a, b, sameOrigin(a, b)]).toEqual([a, b, false]);
  });
});

describe("urlopen", () => {
  test("another origin gets no request; the caller gets the 30x and where it pointed", async () => {
    const app = await FakeApp.start(() => [302, pd({}), pd({ Location: `${other.baseUrl}/x?token=1` }) as PyDict<string>]);
    cleanups.add(() => app.close());
    for (const data of [null, Buffer.from("{}")]) {
      const redirects: Redirect[] = [];
      const request = new Request(`${app.baseUrl}/a`, { data, headers: [["Authorization", "Bearer t0ken"]] });
      const e = await urlopen(request, { timeout: 5, redirects }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(HTTPError);
      expect((e as HTTPError).code).toBe(302);
      expect(redirects).toEqual([{ status: 302, method: data ? "POST" : "GET", url: other.baseUrl, followed: false }]);
    }
    expect(other.calls).toEqual([]);
  });

  test("a redirect within the app that is not followed is recorded too", async () => {
    const app = await FakeApp.start(() => [307, pd({}), pd({ Location: "/new-chat?k=1" }) as PyDict<string>]);
    cleanups.add(() => app.close());
    const redirects: Redirect[] = [];
    const e = await urlopen(new Request(`${app.baseUrl}/a`, { data: Buffer.from("{}") }), { timeout: 5, redirects }).catch((x: unknown) => x);
    expect((e as HTTPError).code).toBe(307);
    expect(redirects).toEqual([{ status: 307, method: "POST", url: `${app.baseUrl}/new-chat`, followed: false }]);
    expect(app.calls.length).toBe(1);
  });

  test("a chain is stopped at the hop that leaves", async () => {
    const app = await FakeApp.start((path) => [302, pd({}),
      pd({ Location: path === "/a" ? "/b" : `${other.baseUrl}/c` }) as PyDict<string>]);
    cleanups.add(() => app.close());
    const redirects: Redirect[] = [];
    const e = await urlopen(`${app.baseUrl}/a`, { timeout: 5, redirects }).catch((x: unknown) => x);
    expect((e as HTTPError).code).toBe(302);
    expect(redirects.map((r) => [r.url, r.followed])).toEqual([[`${app.baseUrl}/b`, true], [other.baseUrl, false]]);
    expect(other.calls).toEqual([]);
  });
});

test("the trace backend: a redirect to another host is an error that names it", async () => {
  const app = await FakeApp.start(() => [307, pd({}), pd({ Location: `${other.baseUrl}/api` }) as PyDict<string>]);
  cleanups.add(() => app.close());
  const e = await jaegerFetch(app.baseUrl, "ab".repeat(16)).catch((x: unknown) => x);
  expect(e).toBeInstanceOf(JaegerError);
  expect((e as Error).message).toContain(`a redirect to ${other.baseUrl}, which evalup does not follow`);
  expect(other.calls).toEqual([]);
});

describe("a run", () => {
  let away = "";
  let loginPath = "";
  // GET / is the undeclared health check, /health a declared one.
  const fx = runnerFixture((path) => {
    if (path === "/api/chat/ask") return [302, pd({}), pd({ Location: away }) as PyDict<string>];
    if (path === "/to-login") return [307, pd({}), pd({ Location: loginPath }) as PyDict<string>];
    if (path.endsWith("/moved")) return [307, pd({}), pd({ Location: `${path}/on` }) as PyDict<string>];
    if (path === "/health") return [301, pd({}), pd({ Location: `${other.baseUrl}/health` }) as PyDict<string>];
    return [200, pd({ message: "ok, mine" }), {}];
  });

  test("a case redirected to another host fails as the 302 it got, and says why", async () => {
    away = `${other.baseUrl}/steal`;
    const [rc] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl), { env: { EVAL_USER_ID: "secret-user-7" } });
    expect(rc).toBe(0);
    expect(other.calls).toEqual([]);
    const response = fx.read("cases", "c-0001", "response.json");
    expect(getIn(response, "status")).toBe(302);
    expect(getIn(response, "answer")).toBeNull();
    expect(dumps(getIn(response, "redirects"))).toBe(
      `[{"status": 302, "method": "POST", "url": "${other.baseUrl}", "followed": false}]`);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    expect(getIn(verdict, "verdict")).toBe("fail");
    expect(getIn(verdict, "layers", "http", "reason") as string).toContain(`redirects to ${other.baseUrl}`);
  });

  test("a redirect within the app is followed, scored as before, and recorded without its query or a secret", async () => {
    away = "/base-s3cret/result?id=4";
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001")]);
    setIn(plan, "adapter", "invocation", "base_url", "${APP_BASE}");
    // The ref sits in what the app sends back in its Location, as a base_url holding a key would.
    setIn(plan, "adapter", "invocation", "request_body", '{"message": "<user turn>", "k": "${APP_KEY}"}');
    const [rc] = await fx.invoke(plan, { env: { APP_BASE: fx.app.baseUrl, APP_KEY: "base-s3cret" } });
    expect(rc).toBe(0);
    expect(getIn(fx.read("cases", "c-0001", "verdict.json"), "verdict")).toBe("pass");
    expect(dumps(getIn(fx.read("cases", "c-0001", "response.json"), "redirects"))).toBe(
      '[{"status": 302, "method": "POST", "url": "${APP_BASE}/${APP_KEY}/result", "followed": true}]');
  });

  test("a declared health check redirected to another host is exit 3 before any case", async () => {
    away = "/ok";
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "headers", pd({ "X-Team": "blue" }));
    setIn(plan, "adapter", "invocation", "health_check", pd({ method: "GET", path: "/health", expect_status: [200] }));
    const [rc, payload] = await fx.invoke(plan);
    expect(rc).toBe(3);
    expect(getIn(payload, "error") as string).toContain(`returned 301, expected one of [200]: it redirects to ${other.baseUrl}`);
    expect(other.calls).toEqual([]);
    expect(fx.app.calls.map((c) => c.path)).toEqual(["/health"]);
  });

  test("a declared health check's login never reaches another host (#327)", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "auth", pd({ type: "bearer", token_env: "APP_LOGIN" }));
    setIn(plan, "adapter", "invocation", "health_check", pd({ method: "GET", path: "/health", expect_status: [200] }));
    const [rc, , proc] = await fx.invoke(plan, { env: { APP_LOGIN: "tok-s3cret" } });
    expect([rc, (proc.stdout + proc.stderr).includes("tok-s3cret")]).toEqual([3, false]);
    expect(fx.app.calls.map((c) => [c.path, new Map([...c.headers]).get("Authorization")])).toEqual([["/health", "Bearer tok-s3cret"]]);
    expect(other.calls).toEqual([]);
  });

  test("a redirect that repeats the health check's login is reported without its path (#327)", async () => {
    // Whole, decoded, in part, or holding another variable's value.
    for (const [login, path] of [["tok-s3cret", "/tok-s3cret"], ["sid=s%3As3cret", "/s:s3cret"], ["sid=s3cret; t=1", "/me;s3cret"],
      ["acme-s3cret", "/acme-s3cret"]] as const) {
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", "invocation", "auth", pd({ type: "cookie", cookie_env: "APP_LOGIN" }));
      setIn(plan, "adapter", "invocation", "request_body", '{"message": "<user turn>", "org": "${ORG}"}');
      setIn(plan, "adapter", "invocation", "health_check", pd({ method: "POST", path: "/to-login", expect_status: [200] }));
      loginPath = path;
      const [rc, payload, proc] = await fx.invoke(plan, { env: { APP_LOGIN: login, ORG: "acme" } });
      expect([path, rc, (proc.stdout + proc.stderr).includes("s3cret")]).toEqual([path, 3, false]);
      expect(getIn(payload, "error") as string).toContain("returned 307, expected one of [200]: it redirects the POST to another path");
    }
  });

  test("a health check's redirect message names the variable, not its value", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "invocation", "base_url", `${fx.app.baseUrl}/\${APP_KEY}`);
    setIn(plan, "adapter", "invocation", "health_check", pd({ method: "POST", path: "/moved", expect_status: [200] }));
    const [rc, , proc] = await fx.invoke(plan, { env: { APP_KEY: "base-s3cret" } });
    expect([rc, proc.stdout.includes("does not follow"), (proc.stdout + proc.stderr).includes("base-s3cret")]).toEqual([3, true, false]);
  });
});
