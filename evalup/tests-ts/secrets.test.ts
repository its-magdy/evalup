// Literal credentials in adapter.yaml (scripts/_secrets.ts): refused by field before anything is copied or sent, the
// value never repeated, and ordinary values left alone. Every key below is made up.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dumps } from "../scripts/_pyjson.ts";
import { literalSecrets } from "../scripts/_secrets.ts";
import { loadYaml } from "../scripts/_yaml11.ts";
import { setIn } from "./fixtures/lane1-util.ts";
import { ROOT, cli, run, useCleanups } from "./support/proc.ts";
import { makeAdapter, makePlan, pd, runnerFixture } from "./support/runner.ts";

const KEY = "sk-live-" + "a1b2c3d4e5f6a7b8c9d0"; // split, so a scanner does not take it for a real one
const HEX = "9f86d081884c7d659a2feaa0c55ad015";

/** The problems of an adapter whose `invocation` is `inv` laid over a plain http one. */
const problems = (inv: Record<string, unknown>, top: Record<string, unknown> = {}): string[] =>
  literalSecrets(pd({ invocation: { mode: "http", base_url: "http://localhost:8000", ...inv }, ...top }));

describe("literalSecrets", () => {
  test.each([
    ["auth.headers", { auth: { type: "headers", headers: { "X-Api-Key": HEX } } }, "auth.headers.X-Api-Key"],
    ["a stray token beside token_env", { auth: { type: "bearer", token_env: "APP_TOKEN", token: HEX } }, "auth.token"],
    ["the value where its variable's name goes", { auth: { type: "bearer", token_env: KEY } }, "auth.token_env"],
    ["a value with no known shape that could be a name", { auth: { type: "bearer", token_env: "a94a8fe5ccb19ba61c4c0873d391e987" } }, "auth.token_env"],
    ["the same in exec.env, after a prefix", { exec: { argv: ["x"], cwd: ".", env: ["live_Zk3mQ9xT2bL7vR4nW8cY"] } }, "exec.env[0]"],
    ["the same, shaped like a name", { auth: { type: "cookie", cookie_env: "ghp_" + HEX } }, "auth.cookie_env"],
    ["headers", { headers: { "X-CSRF-Token": HEX } }, "headers.X-CSRF-Token"],
    ["an ordinary header, by the value's shape", { headers: { "X-Team": KEY } }, "headers.X-Team"],
    ["request_body, by name", { request_body: `{"api_key": "${HEX}", "m": "<user turn>"}` }, "request_body.api_key"],
    ["request_body, nested", { request_body: `{"a": [{"clientSecret": "hunter2"}]}` }, "request_body.a[0].clientSecret"],
    ["request_body, by shape", { request_body: `{"note": "use ${KEY}"}` }, "request_body.note"],
    ["request_body that is not JSON", { request_body: `{"note": ${KEY}` }, "request_body"],
    ["userinfo in base_url", { base_url: `https://svc:${HEX}@api.example.com` }, "base_url"],
    ["exec.env holding name=value", { exec: { argv: ["x"], cwd: ".", env: [`API_KEY=${HEX}`] } }, "exec.env[0]"],
    ["exec.argv, one argument", { exec: { argv: ["x", `--api-key=${HEX}`], cwd: "." } }, "exec.argv[1]"],
    ["exec.argv, two arguments", { exec: { argv: ["x", "--password", "hunter2"], cwd: "." } }, "exec.argv[2]"],
  ] as [string, Record<string, unknown>, string][])("refuses %s", (_name, inv, where) => {
    const found = problems(inv);
    expect(found.length).toBe(1);
    expect(found[0]).toStartWith(`adapter.invocation.${where} `);
    for (const value of [HEX, KEY, "hunter2", "a94a8fe5", "Zk3mQ9x"]) expect(found[0]).not.toContain(value);
  });

  test("a key anywhere else in the file is found by its shape", () => {
    for (const value of [KEY, "ghp_" + HEX, "AKIA" + "ABCDEFGHIJKLMNOP", `Bearer ${HEX}`, "Basic dXNlcjpwYXNzd29yZA==",
      "-----BEGIN RSA PRIVATE KEY-----", `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.${HEX}`]) {
      expect([value, problems({}, { app: { name: "a", notes: [value] } })]).toEqual(
        [value, [expect.stringContaining("adapter.app.notes[0] ") as unknown as string]]);
    }
  });

  test("ordinary values raise nothing", () => {
    const clean: Record<string, unknown>[] = [
      { auth: { type: "headers", headers: { "X-Api-Key": "${APP_KEY}", "X-User-Id": "7", "X-User-Permissions": "read,write" } } },
      { auth: { type: "bearer", token_env: "APP_TOKEN" } },
      { auth: { type: "cookie", cookie_env: "app_cookie_2" } },
      ...["APP_TOKEN_V2", "MYAPPLICATIONSERVICETOKEN2", "OAUTH2_CLIENT_S3_KEY_2026", "internalServiceAccountToken1", "x509CertificatePassword", "K8S_E2E_TOKEN"]
        .map((name) => ({ auth: { type: "bearer", token_env: name } })),
      { headers: { Origin: "http://localhost:3000", "X-Client": "sk-learn-ranker-v2", Authorization2: "Bearer ${T}" } },
      { base_url: "${APP_BASE_URL}" }, { base_url: "http://${U}:${P}@localhost:8000" },
      { request_body: '{"max_tokens": "100000", "tokenizer": "cl100k_base", "token_type": "bearer", "session_key": "<session>",'
        + ' "api_key": "${APP_KEY}", "token": "<uuid>", "password": "", "secret": null, "key": "greeting-1", "token": "demo",'
        + ' "monkey": "capuchin", "prompt": "Explain basic authentication and bearer tokens", "sessionId": "<uuid>",'
        + ' "tokens": {"token": "invoice-2"}, "secret": "a long secret phrase 1", "jwt": "required-always-on",'
        + ' "secret_santa": "enabled", "password_hint": "first-pet", "model": "gpt-4o-mini-2024-07-18"}' },
      { exec: { argv: ["node", "shim.js", "--max-tokens", "100000", "--model=claude-haiku-5-5", "--token-env", "APP_KEY"],
        cwd: "..", env: ["APP_KEY"] } },
      { route_from_status: { "403": "denied" }, result_pattern: "there are (\\d+)" },
    ];
    for (const inv of clean) expect([dumps(pd(inv)), problems(inv)]).toEqual([dumps(pd(inv)), []]);
  });

  test("a generic name counts when its value looks random, and a large body is read quickly", () => {
    expect(problems({ request_body: `{"token": "${HEX}"}` }).length).toBe(1);
    for (const text of ["lorem ipsum, ", "sk-", "sk-aaaa1-", "https://a:b "]) {
      const body = dumps(pd({ m: text.repeat(Math.ceil(262_144 / text.length)) }));
      const started = performance.now();
      expect(problems({ request_body: body })).toEqual([]);
      expect(performance.now() - started).toBeLessThan(20_000); // about 0.5 s of work, on a loaded machine too
    }
  }, 60_000);

  test("no adapter this repository ships is refused", () => {
    const files = (readdirSync(ROOT, { recursive: true }) as string[]).filter((f) => f.endsWith("adapter.yaml"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect([f, literalSecrets(loadYaml(readFileSync(join(ROOT, f), "utf8")))]).toEqual([f, []]);
  });
});

describe("the commands", () => {
  const cleanups = useCleanups();
  const fx = runnerFixture();
  const leaky = () => makeAdapter(fx.app.baseUrl, {
    invocation: { request_body: `{"api_key": "${KEY}", "message": "<user turn>"}`, auth: { type: "bearer", token_env: "T", token: HEX } },
  });
  const quiet = (r: { stdout: string; stderr: string }): void => {
    for (const value of [KEY, HEX]) expect(r.stdout + r.stderr).not.toContain(value);
  };

  test("--probe sends nothing and never prints the value, from JSON or YAML", async () => {
    for (const [name, code] of [["adapter.json", 3], ["adapter.yaml", 2]] as const) {
      const path = join(fx.state, name);
      writeFileSync(path, dumps(leaky())); // JSON is YAML
      const r = await run([...cli("run_cases"), "--probe", "--adapter", path, "--message", "hi"], { env: { T: "tok-1234" } });
      expect([name, r.code]).toEqual([name, code]);
      expect(r.stdout).toContain("request_body.api_key looks like a credential");
      expect(r.stdout).toContain("auth.token looks like a credential");
      quiet(r);
    }
    expect(fx.app.calls).toEqual([]);
  });

  test("a plain secret under a misspelled or misplaced auth is refused by the probe and convert-suite", async () => {
    const plain = "hunter2Zq9plainsecretvalue";
    const wrong: [Record<string, unknown>, Record<string, unknown>][] = [
      [{ auht: { type: "bearer", token: plain } }, {}], [{ auth: { type: "bearer", token_env: "T", tokn: plain } }, {}],
      [{ headres: { Authorization: plain } }, {}], [{}, { oracle: { password: plain } }], [{ conversation: { style: "client-id", token: plain } }, {}],
      [{ auht: { token: [plain] } }, {}], [{}, { invocaton: { auth: { type: "bearer", token: plain } } }], [{}, { auth: { type: "bearer", token: plain } }],
    ];
    for (const [i, [invocation, top]] of wrong.entries()) {
      const dir = mkdtempSync(join(tmpdir(), "evalup-secrets-"));
      cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
      mkdirSync(join(dir, "datasets"));
      writeFileSync(join(dir, "adapter.yaml"), dumps(makeAdapter(fx.app.baseUrl, { invocation, ...top })));
      writeFileSync(join(dir, "profile.yaml"), "schema_version: 1\ncapability_matrix: {}\n");
      writeFileSync(join(dir, "datasets", "a.yaml"), "id: c-1\n");
      const p = await run([...cli("run_cases"), "--probe", "--adapter", join(dir, "adapter.yaml"), "--message", "hi"], { env: { T: "tok-1234" } });
      const c = await run([...cli("convert_suite"), dir, "-o", join(dir, "work", "converted.json")]);
      for (const r of [p, c]) {
        expect([i, r.code, r.stdout.includes("looks like a credential"), (r.stdout + r.stderr).includes(plain)]).toEqual([i, 2, true, false]);
      }
      expect(existsSync(join(dir, "work"))).toBe(false);
    }
    // A YAML error quotes no line of the file, and a version that is a credential is not echoed.
    const file = join(fx.tmp, "adapter.yaml");
    for (const text of [`auth:\n  token: "${plain}\n`, `auth: {token: ${plain}\nx: 1`, `token: *${plain}\n`, `token: !!int ${plain}\n`]) {
      writeFileSync(file, text);
      const r = await run([...cli("run_cases"), "--probe", "--adapter", file, "--message", "hi"]);
      expect([text, r.code, r.stdout.includes("YAML"), (r.stdout + r.stderr).includes(plain)]).toEqual([text, 2, true, false]);
    }
    writeFileSync(join(fx.tmp, "a.json"), dumps(makeAdapter(fx.app.baseUrl, { schema_version: KEY })));
    writeFileSync(join(fx.tmp, "s.json"), dumps(pd([{ id: "c-1" }])));
    const validate = (): Promise<{ stdout: string; stderr: string }> =>
      run([...cli("validate_cases"), "--cases", join(fx.tmp, "s.json"), "--no-capabilities", "--adapter", join(fx.tmp, "a.json")]);
    quiet(await validate());
    writeFileSync(join(fx.tmp, "a.json"), dumps(makeAdapter(fx.app.baseUrl, { invocation: { rate_limit: { [plain]: 1 } } })));
    const keyed = await validate();
    expect([keyed.stdout.includes("rate_limit.<redacted> is not a key"), (keyed.stdout + keyed.stderr).includes(plain)]).toEqual([true, false]);
    // A key evalup does not know is still no reason to stop the probe (#295).
    expect(problems({ auht: { type: "bearer", token_env: "APP_TOKEN", note: "internal-only" }, owner: "team-payments" })).toEqual([]);
    expect(problems({ owner: { authors: "team-payments-eu-2026" }, notes: { primary_key: "customer-order-2026", keyboard: "layout-en-us-10593" } })).toEqual([]);
    expect(fx.app.calls).toEqual([]);
  }, 60_000);

  test("a run stops at pre-flight, exit 3", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", leaky());
    const [rc, , proc] = await fx.invoke(plan, { env: { T: "tok-1234" } });
    expect(rc).toBe(3);
    quiet(proc);
    expect(fx.app.calls).toEqual([]);
    expect(existsSync(fx.outDir())).toBe(false);
  });

  test("a credential is not quoted where a key or a tool's name would be", async () => {
    const keyed = makeAdapter(fx.app.baseUrl, { environment: { kind: "live-readonly", [KEY]: "x" } });
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", keyed);
    const [rc, , proc] = await fx.invoke(plan);
    expect(rc).toBe(3);
    expect(proc.stdout).toContain("has a key that looks like a credential");
    quiet(proc);
    writeFileSync(join(fx.tmp, "adapter.json"), dumps(keyed));
    writeFileSync(join(fx.tmp, "suite.json"), dumps(pd([{ id: "c-1" }])));
    const v = await run([...cli("validate_cases"), "--cases", join(fx.tmp, "suite.json"), "--no-capabilities", "--adapter", join(fx.tmp, "adapter.json")]);
    expect(v.stdout).toContain("unknown_key");
    quiet(v);
    // rate_limit's own check quotes what it refuses, so it comes after this one.
    // A secret with no known shape is only kept out of the message (exit 2).
    for (const [limit, want] of [[{ [KEY]: 1 }, 3], [{ min_interval_s: KEY }, 3], [{ [HEX]: 1 }, 2], [{ requests: HEX, window_s: 600 }, 2],
      [{ window_s: HEX, requests: 1 }, 2]] as [Record<string, unknown>, number][]) {
      setIn(plan, "adapter", makeAdapter(fx.app.baseUrl, { invocation: { rate_limit: limit } }));
      const [code, , refused] = await fx.invoke(plan);
      expect(code).toBe(want);
      quiet(refused);
    }
    expect(fx.app.calls).toEqual([]);
  });

  test("convert-suite copies nothing, and validate-cases reports it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evalup-secrets-"));
    cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "datasets"));
    writeFileSync(join(dir, "adapter.yaml"), dumps(leaky()));
    writeFileSync(join(dir, "profile.yaml"), "schema_version: 1\ncapability_matrix: {}\n");
    writeFileSync(join(dir, "datasets", "a.yaml"), "id: c-1\n");
    const c = await run([...cli("convert_suite"), dir, "-o", join(dir, "work", "converted.json"), "--split-dir", join(dir, "work")]);
    expect(c.code).toBe(2);
    quiet(c);
    expect(existsSync(join(dir, "work"))).toBe(false);
    writeFileSync(join(dir, "adapter.json"), dumps(leaky()));
    writeFileSync(join(dir, "suite.json"), dumps(pd([{ id: "c-1" }])));
    const v = await run([...cli("validate_cases"), "--cases", join(dir, "suite.json"), "--no-capabilities", "--adapter", join(dir, "adapter.json")]);
    expect(v.code).toBe(1);
    expect(v.stdout).toContain("literal_secret");
    quiet(v);
  });
});
