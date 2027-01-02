// A short login value in what evalup records and prints: masked where it stands as the login, and no other text, host or
// key changed (scripts/_redact.ts).
import { describe, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { maskShort, maskUrl } from "../scripts/_redact.ts";
import { urlLoginNames } from "../scripts/run_cases.ts";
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
    if (path.startsWith("/echo")) return [200, pd({ message: `You said ${decodeURIComponent(path.split("=").at(-1) as string)}, sent when it was open.` }), {}];
    if (path.startsWith("/back")) { // the last parameter's value, or the path's own piece, in the redirect's path
      const [at, query = ""] = path.split("?") as [string, string?];
      const said = at.split("/")[2] ?? query.split("=").at(-1);
      return [307, pd({}), pd({ Location: at === "/back/alone" ? `/seen/${query.split("=").at(-1)}/x` : `/seen/account${said}/x` }) as PyDict<string>];
    }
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

  /** What a run, a probe and the opening of a conversation leave in files and print, with the calls they made. */
  const observe = async (name: string, invocation: Record<string, unknown>, env: Record<string, string>, app = fx.app): Promise<{ texts: string[]; paths: string[] }> => {
    const dir = join(fx.tmp, name.replaceAll(/\W/g, "-"));
    mkdirSync(dir);
    const adapter = makeAdapter(app.baseUrl, { schema_version: 1, invocation: { auth: { type: "none" }, conversation: { style: "client-id" }, ...invocation } });
    const [path, scenario] = [join(dir, "adapter.json"), join(dir, "s-order-01.yaml")];
    writeFileSync(path, dumps(adapter));
    writeFileSync(scenario, dumps(simScenario()));
    const plan = makePlan(fx.state, app.baseUrl);
    plan.set("adapter", adapter);
    const calls = app.calls.length;
    const [, , ran] = await fx.invoke(plan, { env, out: join(dir, RUN_ID) });
    const probed = await run([...cli("run_cases"), "--probe", "--adapter", path, "--message", "hi"], { env });
    const talked = await run([...cli("converse"), "start", "--adapter", path, "--scenario", scenario, "--session", join(dir, "session")], { env });
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
    return { texts: [...files, ...[ran, probed, talked].map((r) => r.stdout + r.stderr)], paths: app.calls.slice(calls).map((call) => call.path) };
  };

  test("a login that reads like one of evalup's words is masked wherever it is sent, also when it fills a word setting too", async () => {
    await subTests(([name]) => name, [["the URL alone", {}], ["the URL and the login's type", { auth: { type: "${LOGIN}", token_env: "TOKEN" } }]] as [string, Record<string, unknown>][],
      async ([name, login]) => {
        const { texts, paths } = await observe(name, { ...login, endpoint: "POST /go/u/${LOGIN}" }, { LOGIN: "bearer", TOKEN: "tok-s3cret" });
        assertEqual(paths.filter((path) => path === "/go/u/bearer").length, 3);
        assertEqual(texts.filter((text) => text.includes("/u/bearer")), []);
        assertEqual(texts.filter((text) => text.includes(`"url": "${fx.app.baseUrl}/u/\${LOGIN}"`)).length, 3);
      });
  });

  test("a short login in a URL's query is masked, and another short variable there is not", async () => {
    await subTests(([name]) => name, [
      ["three characters", "/back?token=${LOGIN}", "A7q", "/seen/account${LOGIN}/x"], ["one character", "/back?api_key=${LOGIN}", "q", "/seen/accountq/x"],
      ["one character alone", "/back/alone?key=${LOGIN}", "q", "/seen/${LOGIN}/x"], ["beside another", "/back?lang=de&password=${LOGIN}", "A7q", "/seen/account${LOGIN}/x"],
      ["a part of the value", "/back?token=staging/${LOGIN}", "A7q", "/seen/accountstaging/${LOGIN}/x"], ["a name from a variable", "/back?${PARAM}=${LOGIN}", "A7q", "/seen/account${LOGIN}/x"],
      ["a query's start from a variable", "/back?${PREFIX}${LOGIN}", "A7q", "/seen/account${LOGIN}/x"], ["a semicolon after the login", "/back?token=A7q;lang=${LOGIN}", "en", "/seen/accounten/x"], ["a semicolon, which is a part of the value", "/back?filter=status=open;key=${LOGIN}", "en", "/seen/accounten/x"],
      ["a path that reads like a parameter", "/back/key=${LOGIN}", "en", "/seen/accountkey=en/x"], ["a parameter that only looks like one", "/back?keyword=${LOGIN}", "en", "/seen/accounten/x"], ["a language", "/back?lang=${LOGIN}", "en", "/seen/accounten/x"], ["a path piece", "/back/${LOGIN}", "en", "/seen/accounten/x"],
    ] as [string, string, string, string][], async ([name, endpoint, value, want]) => {
      const { texts } = await observe(name, { endpoint: `POST ${endpoint}` }, { LOGIN: value, PARAM: "token", PREFIX: "tenant=demo&token=" });
      assertEqual(texts.filter((text) => text.includes(`"url": "${fx.app.baseUrl}${want}"`)).length, 3, name);
    });
  });

  test("what a message of evalup's quotes from the app is masked as the app's text, and evalup's own words are not", async () => {
    const event = (e: unknown): string => `data: ${JSON.stringify(e)}\n\n`;
    const body = event({ type: "RUN_STARTED", threadId: "t", runId: "r" }) + event({ type: "RUN_ERROR", message: "bad login 42dev en the" });
    const app = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket, data) => {
      socket.end(data.toString().startsWith("POST /sse") ? `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}` : "no HTTP for 42dev en the\r\n");
    } } });
    fx.addCleanup(() => app.stop(true));
    const [header, bearer] = [{ type: "headers", headers: { "X-Login": "${LOGIN}" } }, { type: "bearer", token_env: "LOGIN" }];
    await subTests(([name]) => name, [["a header login", header, "42", "${LOGIN}dev en the"], ["a bearer login", bearer, "dev", "42${LOGIN} en the"], ["a word of evalup's", header, "the", "42dev en ${LOGIN}"]] as const, async ([, auth, LOGIN, said]) => {
      for (const [endpoint, want] of [["/sse", `the stream reported a run error (bad login ${said})`], ["/raw", `no usable response: BadStatusLine: no HTTP for ${said}\r\n`]] as const) {
        const path = join(fx.tmp, "adapter.json");
        const sse = endpoint === "/sse" ? { response_format: "sse", sse: { protocol: "ag-ui" }, response_body: '{"text": "<answer>"}' } : {};
        writeFileSync(path, dumps(makeAdapter(`http://127.0.0.1:${app.port}`, { schema_version: 1, invocation: { auth, endpoint: `POST ${endpoint}`, ...sse } })));
        const report = loads((await run([...cli("run_cases"), "--probe", "--adapter", path, "--message", "hi"], { env: { LOGIN } })).stdout);
        assertEqual(getIn(report, "problems", 0), want);
        assertIn(`probe did not verify the adapter: ${want}`, getIn(report, "error"));
      }
    });
  });

  test("a login the app reads from a URL and says back decoded is masked, and an ordinary short text is not", async () => {
    await subTests(([name]) => name, [["long", "token", "ab%26cd", "${LOGIN}"], ["three characters", "token", "A%377", "${LOGIN}"], ["with a quote", "token", "a%22b%5Cc", "${LOGIN}"],
      ["long, no login's name", "q", "ab%26cd", "${LOGIN}"], ["decoded to two characters, no login's name", "lang", "%65%6E", "en"]] as const, async ([, parameter, value, want]) => {
      const path = join(fx.tmp, "adapter.json");
      writeFileSync(path, dumps(makeAdapter(fx.app.baseUrl, { schema_version: 1, invocation: { auth: { type: "none" }, endpoint: `POST /echo?${parameter}=\${LOGIN}` } })));
      const r = await run([...cli("run_cases"), "--probe", "--adapter", path, "--message", "hi"], { env: { LOGIN: value } });
      const said = `You said ${want}, sent when it was open.`;
      assertEqual([getIn(loads(r.stdout), "response", "answer"), getIn(loads(r.stdout), "response", "body_preview")], [said, dumps(pd({ message: said }))]);
    });
  });

  test("a short login in a URL's userinfo, which reaches no host, is in no file and no output", async () => {
    const { texts, paths } = await observe("userinfo", { base_url: fx.app.baseUrl.replace("//", "//me:${LOGIN}@") }, { LOGIN: "A7q" });
    assertEqual([paths, texts.filter((text) => text.includes("A7q"))], [[], []]);
  });

  test("which variables of a URL are a login: those in its userinfo or in a credential parameter's value, as the URL is sent", () => {
    // [base_url, endpoint, the health check's path, traces.location, the variables, which are a login]
    const c = (endpoint: string, env: Record<string, string>, want: string, more: { base?: string; health?: string; location?: string } = {}) => ({ endpoint, env, want, ...more });
    for (const { endpoint, env, want, base = "http://h", health, location } of [
      // userinfo
      c("POST /c", { U: "me", L: "A7q", P: "80", G: "en" }, "L,U", { base: "http://${U}:${L}@h:${P}/${G}" }), c("POST /c", { U: "me:q@h" }, "U", { base: "http://${U}" }),
      c("POST /c", { S: "://me:", L: "A7q" }, "L,S", { base: "http${S}${L}@h" }), c("POST /c/a@${G}", { G: "en" }, ""), c("POST /c?u=a@${G}", { G: "en" }, ""),
      c("POST /c", { L: "A7q", P: "80" }, "L", { location: "http://u:${L}@j:${P}" }),
      // names
      c("POST /c?a=1&apiKey=x${L}&lang=${G}", { L: "A7q", G: "en" }, "L"), c("POST /c&api%5Fkey=${L}", { L: "A7q" }, "L", { base: "http://h/?r=" }),
      c("POST /c?jwt=${L}&author=${G}&keyword=${G}", { L: "A7q", G: "en" }, "L"), c("POST /c?key${G}=${L}", { G: "en", L: "A7q" }, ""), c("POST /c?a=1&api_${K}=${L}", { K: "key", L: "A7q" }, "L"),
      c("POST /c", { L: "A7q", G: "en" }, "L", { health: "/h?lang=${G}&access_token=${L}" }), c("POST /c?token=${L}&x=1&client_secret=${M}&lang=${G}", { L: "A7q", M: "me", G: "en" }, "L,M"), c("POST /c?filter=status=open;key=${G}", { G: "en" }, ""), c("POST /c?token=${L};lang=${G}", { L: "A7q", G: "en" }, "L"), c("POST /c?token=a%3B${L}", { L: "A7q" }, "L"), c("POST /c?token=${L}", { L: "a;b" }, "L"), c("POST /c?tenant=demo;token=${G}", { G: "en" }, ""),
      // where the query starts and ends, and in which text
      c("POST /c/key=${G}#token=${G}", { G: "en" }, ""), c("POST /c?a=b?token=${G}", { G: "en" }, ""), c("POST /c#?token=${G}", { G: "en" }, ""),
      c("POST /dict/key=${G}", { B: "http://h/?route=/api", G: "en" }, "", { base: "${B}" }), c("POST /dict&key=${G}", { B: "http://h/?route=/api", G: "en" }, "G", { base: "${B}" }),
      c("POST /dict&key=${G}", { G: "en" }, "G", { base: "http://h/?route=/api" }), c("POST /dict&key=${G}", { B: "http://h/api", G: "en" }, "", { base: "${B}" }),
      c("POST /c${Q}token=${L}", { Q: "?", L: "A7q" }, "L"), c("POST /c${Q}token=${L}", { Q: "/", L: "A7q" }, ""), c("POST /c${Q}token=${L}", { Q: "#?", L: "A7q" }, ""),
      c("POST /c?${Q}${L}", { Q: "tenant=demo&token=", L: "A7q" }, "L"), c("POST /c?${Q}", { Q: "t=1&key=q" }, "Q"), c("POST /c?${Q}", { Q: "t=1&k=q" }, ""),
      c("POST /c", { B: "http://h/?key=q&r=" }, "B", { base: "${B}" }), c("POST${E}", { E: " /c?key=q" }, "E"),
      // values
      c("POST /c?token=staging/${L}", { L: "A7q" }, "L"), c("POST /c?token=${L}", { L: "a?b" }, "L"), c("POST /c?token=${L}", { L: "a=b" }, "L"), c("POST /c?token=${L}", { L: "%3D" }, "L"), c("POST /c?token=${L}", { L: "%26" }, "L"),
      c("POST /c?token%3D${L}", { L: "A7q" }, ""), c("POST /c?token=${L}", { L: "" }, ""), c("POST /c?token=${NOT_SET}", {}, ""), c("POST /c?token=&lang=${G}", { G: "en" }, ""),
      c("POST /c?lang=${G}&token=${G}", { G: "en" }, "G"), c("POST /c?token=${L}${L}", { L: "q" }, "L"), c("POST /c?é=${G}&token=😀${L}&lang=${M}", { G: "en", L: "A7q", M: "de" }, "L"),
    ]) {
      const adapter = loads(dumps(pd({ invocation: { base_url: base, endpoint, ...(health === undefined ? {} : { health_check: { path: health } }) }, traces: { location: location ?? null } }))) as Parameters<typeof urlLoginNames>[0];
      const before = Object.keys(env).map((name) => [name, process.env[name]] as const);
      Object.assign(process.env, env);
      try {
        assertEqual([base, endpoint, env, urlLoginNames(adapter).sort().join(",")], [base, endpoint, env, want]);
      } finally {
        for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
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
