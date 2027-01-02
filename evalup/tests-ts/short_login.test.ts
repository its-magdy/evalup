// A short login value in what evalup records and prints: masked where it stands as the login, and no other text, host or
// key changed (scripts/_redact.ts).
import { describe, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { maskShort, maskUrl } from "../scripts/_redact.ts";
import { assertEqual, assertIn, assertNotIn, subTests } from "./support/assert.ts";
import { getIn, setIn } from "./fixtures/lane1-util.ts";
import { scenario as simScenario } from "./fixtures/lane4-converse.ts";
import { cli, run } from "./support/proc.ts";
import { RUN_ID, makeAdapter, makePlan, pd, runnerFixture } from "./support/runner.ts";

const A: [string, string][] = [["a", "L"]];

test("a URL keeps its scheme, host and port, and loses the value elsewhere", () => {
  const cases: [string, string, string][] = [
    ["a", "http://a.example:8080/a/chat", "http://a.example:8080/${L}/chat"],
    ["1", "http://127.0.0.1:1/v1/1", "http://127.0.0.1:1/v1/${L}"],
    ["a", "http://u:a@a.example/x", "http://u:${L}@a.example/x"],
    ["a", "http://h/x?user=a&all=alpha#a", "http://h/x?user=${L}&all=alpha#${L}"],
    ["a", "http://h/%61/x", "http://h/${L}/x"],
    ["a b", "http://h/a%20b/x", "http://h/${L}/x"],
    ["a/b", "http://h/a%2Fb/a/b", "http://h/${L}/${L}"],
    ["L", "http://h/${L}/L", "http://h/${L}/${L}"],
    ["a", "http://h/cart/data", "http://h/cart/data"],
  ];
  for (const [value, url, want] of cases) assertEqual([value, maskUrl(url, [[value, "L"]])], [value, want]);
});

test("evalup's own text keeps its words; the app's loses the value wherever it stands alone", () => {
  const own: [string, string][] = [
    ["a", "${L}"], ["the reply is not a mapping", "the reply is not a mapping"], ["Invalid header value b'a'", "Invalid header value b'${L}'"],
    ['{"token": "a"}', '{"token": "${L}"}'], ["X-Api-Key: a", "X-Api-Key: ${L}"], ["Authorization: Bearer a", "Authorization: Bearer ${L}"],
    ["the stream reported a run error (a)", "the stream reported a run error (${L})"],
    ["it redirects to http://a.example/a, which a run does not follow", "it redirects to http://a.example/${L}, which a run does not follow"],
  ];
  for (const [text, want] of own) assertEqual(maskShort(text, A), want);
  assertEqual(maskShort("your login is a, at http://a.example/cart", A, true), "your login is ${L}, at http://a.example/cart");
});

test("in the app's text a short number is masked as a value and kept in a dotted number", () => {
  const cases: [string, string, string][] = [
    ["1", "the token is 1.", "the token is ${L}."], ["1", "1. Your token", "${L}. Your token"], ["1", '{"host": "127.0.0.1:8765", "id": 1}', '{"host": "127.0.0.1:8765", "id": ${L}}'],
    ["1", "v1.1.1, (1), 1, x-1, =1", "v1.1.1, (${L}), ${L}, x-${L}, =${L}"], ["1", "1.2.3.4 and 1...", "1.2.3.4 and ${L}..."],
    ["127", "at 127.0.0.1 as 127", "at 127.0.0.1 as ${L}"], ["0.1", "127.0.0.1 or 0.1.", "127.0.0.1 or ${L}."],
    ["1a", "127.0.0.1a", "127.0.0.${L}"], ["1", "http://127.0.0.1/1.", "http://127.0.0.1/${L}."],
  ];
  for (const [value, text, want] of cases) assertEqual(maskShort(text, [[value, "L"]], true), want);
});

test("in the app's text two characters or more are masked wherever they occur, and a URL's host and a dotted number stay", () => {
  const cases: [string, string, string][] = [
    ["zx", '{"said": "accountzx, zxy"}', '{"said": "account${L}, ${L}y"}'], ["zx", "http://zx.example:8080/accountzx?u=azx", "http://zx.example:8080/account${L}?u=a${L}"],
    ["12", "a12 at 10.12.0.1 and v12.5", "a${L} at 10.12.0.1 and v12.5"], ["a b", "http://h/xa%20b", "http://h/x${L}"], ["zx", "say ${zx} zx", "say ${zx} ${L}"],
    ["a", "a cat", "${L} cat"],
  ];
  for (const [value, text, want] of cases) assertEqual(maskShort(text, [[value, "L"]], true), want);
  assertEqual(maskShort("it redirects to http://h/that, at once", [["at", "L"]]), "it redirects to http://h/that, at once");
});

describe("a short login value", () => {
  const fx = runnerFixture((path) => {
    if (path.startsWith("/go")) return [307, pd({}), pd({ Location: path.slice("/go".length) }) as PyDict<string>];
    if (path.startsWith("/out")) return [307, pd({}), pd({ Location: "http://127.0.0.1:9/a" }) as PyDict<string>];
    return [200, pd({ message: "hello", who: "a", said: "login a", state: "late", id: "accountzx" }), {}];
  });
  const logins: [string, Record<string, unknown>][] = [
    ["a login header", { auth: { type: "headers", headers: { "X-User": "${LOGIN}" } } }], ["a bearer token", { auth: { type: "bearer", token_env: "LOGIN" } }],
    ["a cookie", { auth: { type: "cookie", cookie_env: "LOGIN" } }], ["a static header", { auth: { type: "none" }, headers: { "X-Key": "${LOGIN}" } }],
  ];

  test("a recorded redirect holds it in no form and is otherwise as the app sent it", async () => {
    const base = fx.app.baseUrl;
    await subTests(([name]) => name, logins, async ([name, login]) => {
      for (const [endpoint, value, want] of [["/go/u/a/chat", "a", `${base}/u/\${LOGIN}/chat`], ["/go/u/%61/chat", "a", `${base}/u/\${LOGIN}/chat`],
        ["/go/u/x%20y/chat", "x y", `${base}/u/\${LOGIN}/chat`], ["/go/u/accountzx/chat", "zx", `${base}/u/account\${LOGIN}/chat`], ["/out", "1", "http://127.0.0.1:9"], ["/go/u/abcd/chat", "abcd", `${base}/u/\${LOGIN}/chat`]] as const) {
        const plan = makePlan(fx.state, base);
        plan.set("adapter", makeAdapter(base, { invocation: { ...login, endpoint: `POST ${endpoint}` } }));
        const out = join(fx.tmp, `${name}${endpoint}`.replaceAll(/\W/g, "-"), RUN_ID);
        const [rc, , proc] = await fx.invoke(plan, { env: { LOGIN: value }, out });
        assertEqual(rc, 0, proc.stdout + proc.stderr);
        const response = loads(readFileSync(join(out, "cases", "c-0001", "response.json"), "utf8"));
        assertEqual([value, getIn(response, "redirects", 0, "url")], [value, want]);
      }
    });
  });

  test("a login that reads like one of evalup's words is masked wherever it is sent, also when it fills a word setting too", async () => {
    const base = fx.app.baseUrl;
    await subTests(([name]) => name, [["the URL alone", { auth: { type: "none" } }], ["the URL and the login's type", { auth: { type: "${LOGIN}", token_env: "TOKEN" } }]] as [string, Record<string, unknown>][],
      async ([name, login]) => {
        const dir = join(fx.tmp, name.replaceAll(/\W/g, "-"));
        mkdirSync(dir);
        const adapter = makeAdapter(base, { schema_version: 1, invocation: { ...login, endpoint: "POST /go/u/${LOGIN}", conversation: { style: "client-id" } } });
        const [path, scenario] = [join(dir, "adapter.json"), join(dir, "s-order-01.yaml")];
        writeFileSync(path, dumps(adapter));
        writeFileSync(scenario, dumps(simScenario()));
        const plan = makePlan(fx.state, base);
        plan.set("adapter", adapter);
        const env = { LOGIN: "bearer", TOKEN: "tok-s3cret" };
        const calls = fx.app.calls.length;
        const [, , ran] = await fx.invoke(plan, { env, out: join(dir, RUN_ID) });
        const probed = await run([...cli("run_cases"), "--probe", "--adapter", path, "--message", "hi"], { env });
        const talked = await run([...cli("converse"), "start", "--adapter", path, "--scenario", scenario, "--session", join(dir, "session")], { env });
        assertEqual(fx.app.calls.slice(calls).filter((call) => call.path === "/go/u/bearer").length, 3);
        const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
        const all = [...files, ...[ran, probed, talked].map((r) => r.stdout + r.stderr)];
        assertEqual(all.filter((text) => text.includes("/u/bearer")), []);
        assertEqual(all.filter((text) => text.includes(`"url": "${base}/u/\${LOGIN}"`)).length, 3);
      });
  });

  test("a health check's redirect message does not show it", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    plan.set("adapter", makeAdapter(fx.app.baseUrl, { invocation: { auth: { type: "none" }, headers: { "X-Key": "${LOGIN}" },
      health_check: { method: "POST", path: "/go/u/a", expect_status: [200] } } }));
    const [rc, payload] = await fx.invoke(plan, { env: { LOGIN: "a" } });
    assertEqual(rc, 3);
    assertIn(`it redirects the POST to ${fx.app.baseUrl}/u/\${LOGIN}, which evalup does not follow`, getIn(payload, "error"));
  });

  test("two characters inside a word of the app's are masked, and evalup's own text is not", async () => {
    const path = join(fx.tmp, "adapter.json");
    const adapter = makeAdapter(fx.app.baseUrl, { invocation: { auth: { type: "bearer", token_env: "LOGIN" } } });
    setIn(adapter, "schema_version", 1);
    writeFileSync(path, dumps(adapter));
    const probe = async (LOGIN: string): Promise<unknown> =>
      loads((await run([...cli("run_cases"), "--probe", "--adapter", path, "--message", "hi"], { env: { LOGIN } })).stdout);
    const [zx, at, plain] = await Promise.all([probe("zx"), probe("at"), probe("no-such-text")]);
    assertIn('"id": "account${LOGIN}"', getIn(zx, "response", "body_preview"));
    assertIn('"st${LOGIN}e": "l${LOGIN}e"', getIn(at, "response", "body_preview"));
    const own = (report: unknown): string => dumps([...(report as Map<string, unknown>)].filter(([key]) => !["request", "response"].includes(key)));
    assertEqual([own(zx), own(at)], [own(plain), own(plain)]);
    assertEqual(getIn(at, "request", "url"), `${fx.app.baseUrl}/api/chat/ask`);
  });

  test("a probe's report keeps its own keys and text, and masks it in the app's reply", async () => {
    await subTests(([name]) => name, logins, async ([, login]) => {
      const path = join(fx.tmp, "adapter.json");
      const adapter = makeAdapter(fx.app.baseUrl, { invocation: login });
      setIn(adapter, "schema_version", 1);
      writeFileSync(path, dumps(adapter));
      const argv = [...cli("run_cases"), "--probe", "--adapter", path, "--message", "hi"];
      const [short, long] = await Promise.all(["a", "no-such-text"].map((LOGIN) => run(argv, { env: { LOGIN } })));
      const [got, plain] = [loads((short as { stdout: string }).stdout), loads((long as { stdout: string }).stdout)];
      const own = (report: unknown): string => dumps([...(report as Map<string, unknown>)].filter(([key]) => !["request", "response"].includes(key)));
      assertEqual(own(got), own(plain));
      assertEqual(getIn(got, "request", "url"), `${fx.app.baseUrl}/api/chat/ask`);
      const body = getIn(got, "response", "body_preview");
      assertIn('"who": "${LOGIN}", "said": "login ${LOGIN}", "state": "late", "id": "accountzx"', body);
      assertNotIn('"a"', body);
    });
  });
});
