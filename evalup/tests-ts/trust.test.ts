// Trust on first use (scripts/_trust.ts): nothing an adapter says is run or sent until the user approved it on this
// machine, and again when it changes. Every other test runs with EVALUP_TRUST_ADAPTER=1 (support/proc.ts).
import { beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type JsonValue, type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { shlexQuote } from "../scripts/_pystr.ts";
import { partsOf, reach } from "../scripts/_trust.ts";
import { planSha256Of } from "../scripts/run_cases.ts";
import { getIn, setIn } from "./fixtures/lane1-util.ts";
import { scenario as simScenario } from "./fixtures/lane4-converse.ts";
import { ROOT, type RunResult, SCRIPTS, cli, run, useCleanups } from "./support/proc.ts";
import { type Overrides, makeAdapter, makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";

type Dict = PyDict<unknown>;

const TRUST = join(ROOT, "bin", "evalup-trust");
const cleanups = useCleanups();
const fx = runnerFixture();
let config = "";
/** The environment of a user who opted into nothing. */
const env = (more: Record<string, string | null> = {}): Record<string, string | null> =>
  ({ EVALUP_TRUST_ADAPTER: null, XDG_CONFIG_HOME: config, EVAL_USER_ID: "7", APP_KEY: "k3y-0123456789", ...more });

beforeEach(() => {
  config = mkdtempSync(join(tmpdir(), "evalup-config-"));
  const dir = config;
  cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
});

/** An exec app that leaves a mark when it runs. */
const execAdapter = (over: Overrides = {}): Dict => pd({
  invocation: { mode: "exec", exec: { argv: ["/bin/sh", "-c", 'touch ran; echo "{\\"text\\": \\"ok\\"}"'], cwd: ".", env: ["APP_KEY"], ...over },
    request_body: '{"message": "<user turn>"}', response_body: '{"text": "<answer>"}' },
  traces: { source: "none" }, environment: { kind: "mocked" }, tools: [], data: { may_contain_pii: false },
});
const write = (adapter: Dict): string => {
  const path = join(fx.state, "adapter.yaml");
  writeFileSync(path, dumps(adapter)); // JSON is YAML
  return path;
};
const probe = (path: string, more: Record<string, string | null> = {}): Promise<RunResult> =>
  run([...cli("run_cases"), "--probe", "--adapter", path, "--message", "hi"], { env: env(more) });
const trust = (...args: string[]): Promise<RunResult> => run([TRUST, ...args], { env: env() });
const json = (r: RunResult): JsonValue => loads(r.stdout);
/** The two safety flags as the line says them when both are off. */
const OFF = "attack cases skipped; judge may not see production data";
const ran = (): boolean => existsSync(join(fx.state, "ran"));
/** The refusal's own approve command, run as a shell would. */
const approve = async (r: RunResult): Promise<RunResult> =>
  run(["/bin/sh", "-c", getIn(json(r), "untrusted_adapter", "approve") as string], { env: env() });

describe("an adapter nobody approved", () => {
  test("exec: the command never starts, the refusal shows it, and its approve command approves exactly that", async () => {
    const path = write(execAdapter());
    const refused = await probe(path);
    expect(refused.code).toBe(3);
    expect(ran()).toBe(false);
    const line = getIn(json(refused), "untrusted_adapter", "would") as string;
    expect(line).toStartWith("run /bin/sh -c ");
    expect(line).toContain("touch ran");
    expect(line).toContain(`; in ${realpathSync(fx.state)}; with env APP_KEY, plus PATH, HOME and the like; ` +
      "environment.kind mocked; no never-live tools; attack cases skipped; judge may not see production data; state ");
    expect(refused.stdout).not.toContain("k3y-0123456789");

    expect((await approve(refused)).code).toBe(0);
    const verified = await probe(path);
    expect([verified.code, ran()]).toEqual([0, true]);
    expect((await probe(path)).code).toBe(0); // once per project
  });

  test("http: no request leaves, for the probe, a run and its health check", async () => {
    const path = write(makeAdapter(fx.app.baseUrl));
    expect((await probe(path)).code).toBe(3);
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const [rc, payload] = await fx.invoke(plan, { env: env() });
    expect(rc).toBe(3);
    expect(getIn(payload, "untrusted_adapter", "would")).toBe(
      `send POST ${fx.app.baseUrl}/api/chat/ask; send GET ${fx.app.baseUrl}; with env EVAL_USER_ID; ` +
      `environment.kind live-readonly; no never-live tools; ${OFF}; state ${realpathSync(fx.state)}`);
    expect(existsSync(fx.outDir())).toBe(false);
    expect(fx.app.calls).toEqual([]);

    // One approval serves the probe and the run: the plan's adapter is what the file says.
    expect((await approve(await probe(path))).code).toBe(0);
    expect((await fx.invoke(plan, { env: env() }))[0]).toBe(0);
    expect(fx.app.calls.length).toBeGreaterThan(0);
  });

  test("the approve command names the file that was read, whatever it is called", async () => {
    const path = join(fx.state, "my adapter.json");
    writeFileSync(path, dumps(makeAdapter(fx.app.baseUrl)));
    const refused = await probe(path);
    expect(getIn(json(refused), "untrusted_adapter", "approve") as string).toContain("my adapter.json");
    expect((await approve(refused)).code).toBe(0);
    expect((await probe(path)).stdout).not.toContain("untrusted_adapter");
  });

  test("converse sends nothing either", async () => {
    const adapter = makeAdapter(fx.app.baseUrl);
    setIn(adapter, "invocation", "conversation", pd({ style: "client-id" }));
    const scenario = join(fx.tmp, "s-order-01.yaml");
    writeFileSync(scenario, dumps(simScenario()));
    const path = join(fx.state, "chat.json");
    writeFileSync(path, dumps(adapter));
    const start = (): Promise<RunResult> => run([...cli("converse"), "start", "--adapter", path, "--scenario", scenario,
      "--session", join(fx.state, "simulations", "runs", "s")], { env: env() });
    const r = await start();
    expect([r.code, r.stdout.includes("untrusted_adapter")]).toEqual([3, true]);
    expect(fx.app.calls).toEqual([]);
    expect((await approve(r)).code).toBe(0);
    expect((await start()).code).toBe(0);
  });

  test("--not-before refuses at once; a dry run asks only when it would read a variable", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const [rc, payload] = await fx.invoke(plan, { env: env(), extraArgv: ["--not-before", later] });
    expect(rc).toBe(3);
    expect(getIn(payload, "untrusted_adapter", "would") as string).toContain("/api/chat/ask");
    const [dry, asked] = await fx.invoke(plan, { env: env(), extraArgv: ["--dry-run"] });
    expect([dry, getIn(asked, "untrusted_adapter") === null]).toEqual([3, false]);
    setIn(plan, "adapter", "invocation", "auth", pd({ type: "bearer", token_env: "APP_KEY" }));
    expect((await fx.invoke(plan, { env: env(), extraArgv: ["--dry-run"] }))[0]).toBe(0);
    expect(fx.app.calls).toEqual([]);
  });

  test("no field of the adapter can print or store a variable's value", async () => {
    // Mixed case and punctuation, so a message that quotes a part of it, or folds its case, is seen too.
    const value = "Zq7Secret://Vault9.Kx4/Path8";
    const leaked = (text: string): boolean => ["zq7secret", "vault9", "kx4", "path8"].some((part) => text.toLowerCase().includes(part));
    const base = (): Dict => {
      const adapter = makeAdapter(fx.app.baseUrl, { tools: [{ name: "send_email", side_effects: "never-live" }],
        traces: { source: "otlp-file", location: "spans.json", correlation: "response-field:traceId" } });
      for (const [key, v] of Object.entries({ response_format: "json", result_pattern: "x", route_from_response: "route",
        health_check: { method: "GET", path: "/health" }, conversation: { style: "client-id" } })) setIn(adapter, "invocation", key, pd(v));
      return adapter;
    };
    const paths: (string | number)[][] = [["environment", "kind"], ["tools", 0, "name"], ["tools", 0, "side_effects"],
      ["app", "name"], ["traces", "source"], ["traces", "location"], ["traces", "correlation"], ["traces", "convention"],
      ...["mode", "base_url", "endpoint", "request_body", "response_body", "response_format", "result_pattern", "route_from_response",
        "timeout_s", "max_concurrency", "rate_limit"].map((k) => ["invocation", k]),
      ["invocation", "health_check", "path"], ["invocation", "health_check", "method"], ["invocation", "conversation", "style"],
      ["invocation", "auth", "type"], ["invocation", "headers"]];
    const check = async (path: (string | number)[]): Promise<void> => {
      const adapter = base();
      (setIn as (...a: unknown[]) => void)(adapter, ...path, "${APP_KEY}");
      const at = path.join(".");
      const file = join(fx.state, `${at}.json`);
      writeFileSync(file, dumps(adapter));
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", adapter);
      const planPath = join(fx.tmp, `${at}.plan.json`);
      writeFileSync(planPath, dumps(plan));
      const runCases = [...cli("run_cases"), "--plan", planPath, "--out", fx.outDir()];
      for (const argv of [runCases, [...runCases, "--dry-run"], [...cli("run_cases"), "--probe", "--adapter", file, "--message", "hi"]]) {
        const r = await run(argv, { env: env({ APP_KEY: value }) });
        expect([at, argv.at(-1), r.code === 0, leaked(r.stdout + r.stderr)]).toEqual([at, argv.at(-1), false, false]);
      }
    };
    for (let i = 0; i < paths.length; i += 4) await Promise.all(paths.slice(i, i + 4).map(check));
    expect(fx.app.calls).toEqual([]);
    expect(existsSync(fx.outDir())).toBe(false);
  }, 60_000);

  test("a variable in a kind, a tool's name or its class is never read, approved or not (#369)", async () => {
    // It reached the manifest, skip_reason and converse's refusal. Nothing asks for an approval either: there is
    // nothing yet to approve.
    const value = "Zq7Secret-Vault9";
    const scenario = join(fx.tmp, "s-order-01.yaml");
    writeFileSync(scenario, dumps(simScenario()));
    const cases = join(fx.tmp, "cases.json");
    writeFileSync(cases, dumps([makeCase("c-0001")]));
    const draft = join(fx.tmp, "r-order-01.yaml");
    writeFileSync(draft, dumps(makeCase("r-order-01", { split: ["full"], provenance: { source: "simulated", replay_of: "s-order-01" } })));
    const fields: [(string | number)[], unknown][] = [[["environment", "kind"], "${APP_KEY}"], [["environment", "kind"], "live-${APP_KEY}"],
      [["tools", 0, "name"], "${APP_KEY}"], [["tools", 0, "name"], ["${APP_KEY}"]], [["tools", 0, "side_effects"], "${APP_KEY}"]];
    for (const [at, written] of fields) {
      const adapter = makeAdapter(fx.app.baseUrl, { tools: [{ name: "send_email", side_effects: "never-live" }] });
      setIn(adapter, "invocation", "conversation", pd({ style: "client-id" }));
      (setIn as (...a: unknown[]) => void)(adapter, ...at, pd(written));
      const file = join(fx.state, "adapter.json");
      writeFileSync(file, dumps(adapter));
      const converted = join(fx.tmp, "converted.json");
      writeFileSync(converted, dumps(pd({ cases: [], adapter })));
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", adapter);
      const planPath = join(fx.tmp, "plan.json");
      writeFileSync(planPath, dumps(plan));
      const runCases = [...cli("run_cases"), "--plan", planPath, "--out", fx.outDir()];
      const commands: [string[], number][] = [[runCases, 3], [[...runCases, "--dry-run"], 3],
        [[...runCases, "--not-before", new Date(Date.now() + 3_600_000).toISOString()], 3],
        [[...cli("run_cases"), "--probe", "--adapter", file, "--message", "hi"], 3],
        [[...cli("converse"), "start", "--adapter", file, "--scenario", scenario, "--session", join(fx.state, "simulations", "runs", "s")], 3],
        [[...cli("sim_replay"), "plan", "--draft", draft, "--converted", converted, "--state-dir", fx.state], 3],
        [[...cli("validate_cases"), "--cases", cases, "--no-capabilities", "--adapter", file], 1]];
      for (const more of [{}, { EVALUP_TRUST_ADAPTER: "1" }]) {
        const results = await Promise.all(commands.map(([argv]) => run(argv, { env: env({ APP_KEY: value, ...more }) })));
        results.forEach((r, i) => {
          const said = r.stdout + r.stderr;
          const code = commands[i]?.[1] ?? -1;
          expect([at.join("."), i, r.code, said.includes("${APP_KEY}"), said.includes("untrusted_adapter"), said.toLowerCase().includes("vault9")])
            .toEqual([at.join("."), i, code, true, false, false]);
        });
      }
    }
    for (const name of readdirSync(fx.tmp, { recursive: true, withFileTypes: true })) {
      if (name.isFile()) expect(readFileSync(join(name.parentPath, name.name), "utf8")).not.toContain("Vault9");
    }
    expect(fx.app.calls).toEqual([]);
    expect(existsSync(fx.outDir())).toBe(false);
  }, 60_000);

  test("a safety flag that is not true or false is refused everywhere, unread and unquoted (#406, #316)", async () => {
    const value = "Zq7Secret-Vault9";
    const scenario = join(fx.tmp, "s-order-01.yaml");
    writeFileSync(scenario, dumps(simScenario()));
    const cases = join(fx.tmp, "cases.json");
    writeFileSync(cases, dumps([makeCase("c-0001", { category: "adversarial-refusal" })]));
    const draft = join(fx.tmp, "r-order-01.yaml");
    writeFileSync(draft, dumps(makeCase("r-order-01", { split: ["full"], provenance: { source: "simulated", replay_of: "s-order-01" } })));
    const check = async (block: string, key: string, written: unknown, type: string, n: number): Promise<void> => {
      const adapter = makeAdapter(fx.app.baseUrl);
      setIn(adapter, "invocation", "conversation", pd({ style: "client-id" }));
      setIn(adapter, block, key, pd(written));
      const dir = join(fx.tmp, `${block}-${n}`);
      mkdirSync(dir);
      const file = join(dir, "adapter.json");
      writeFileSync(file, dumps(adapter));
      const converted = join(dir, "converted.json");
      writeFileSync(converted, dumps(pd({ cases: [], adapter })));
      const plan = makePlan(fx.state, fx.app.baseUrl);
      setIn(plan, "adapter", adapter);
      const planPath = join(dir, "plan.json");
      writeFileSync(planPath, dumps(plan));
      const out = join(dir, "reports", "smoke-20260908T120000Z");
      const runCases = [...cli("run_cases"), "--plan", planPath, "--out", out];
      const commands: [string[], number][] = [[runCases, 3], [[...runCases, "--dry-run"], 3], [[...runCases, "--resume"], 3],
        [[...cli("run_cases"), "--probe", "--adapter", file, "--message", "hi"], 3],
        [[...cli("converse"), "start", "--adapter", file, "--scenario", scenario, "--session", join(fx.state, "simulations", "runs", "s")], 3],
        [[...cli("sim_replay"), "plan", "--draft", draft, "--converted", converted, "--state-dir", fx.state], 3],
        [[...cli("validate_cases"), "--cases", cases, "--no-capabilities", "--adapter", file], 1]];
      const results = await Promise.all(commands.map(([argv]) => run(argv, { env: env({ APP_KEY: value, EVALUP_TRUST_ADAPTER: "1" }) })));
      results.forEach((r, i) => {
        const said = r.stdout + r.stderr;
        expect([dumps(pd(written)), i, r.code, said.includes(`adapter.${block}.${key} must be true or false, written without quotes or a \${REF}; got ${type}`),
          said.toLowerCase().includes("vault9"), said.includes("4417")]).toEqual([dumps(pd(written)), i, commands[i]?.[1] ?? -1, true, false, false]);
      });
      expect(existsSync(out)).toBe(false);
    };
    const values: [unknown, string][] = [["false", "str"], ["true", "str"], ["Vault9 4417", "str"], ["${APP_KEY}", "str"], [4417, "int"], [0, "int"],
      [["4417"], "list"], [{ on: "4417" }, "dict"]];
    for (const [n, [written, type]] of values.entries()) {
      await Promise.all([check("environment", "safe_to_attack", written, type, n), check("data", "judge_may_see_production_data", written, type, n)]);
    }
    expect(fx.app.calls).toEqual([]);
  }, 60_000);

  test("make-plan starts no command of a repository the project carries, approved or not", async () => {
    // A bare repository as ordinary tracked files; its config names a command git status runs.
    const app = join(fx.tmp, "clone");
    const state = join(app, ".evalup");
    const bare = join(state, "fixtures");
    const mark = join(fx.tmp, "ran-by-git");
    mkdirSync(state, { recursive: true });
    const git = async (...argv: string[]): Promise<RunResult> => run(["git", ...argv]);
    expect((await git("init", "-q", "--bare", bare)).code).toBe(0);
    for (const [k, v] of [["core.bare", "false"], ["core.worktree", ".."], ["core.fsmonitor", `touch '${mark}'; false`],
      ["filter.x.clean", `touch '${mark}'; cat`]] as const) await git("-C", bare, "config", k, v);
    const suite = join(fx.tmp, "suite.json");
    const makePlanOf = async (repo: string, more: Record<string, string | null> = {}): Promise<JsonValue> => {
      const adapter = makeAdapter(fx.app.baseUrl, { app: { name: "x", repo } });
      writeFileSync(suite, dumps(pd({ adapter, cases: [makeCase("c-0001")], capability_matrix: { answer_quality: { enabled: true } } })));
      const r = await run([...cli("make_plan"), suite, "--mode", "smoke", "--state-dir", state], { env: env(more) });
      expect([repo, r.code, r.stdout + r.stderr]).toEqual([repo, 0, expect.any(String) as unknown as string]);
      return getIn(loads(r.stdout), "manifest_extra", "app");
    };
    // The control: git itself does run it.
    await git("-C", bare, "status");
    expect(existsSync(mark)).toBe(true);
    rmSync(mark);
    for (const more of [{}, { EVALUP_TRUST_ADAPTER: "1" }]) {
      const block = await makePlanOf("fixtures", more);
      expect([existsSync(mark), getIn(block, "git_sha"), getIn(block, "git_tree")]).toEqual([false, null, "n/a"]);
    }
    // A checkout's own config (an unpacked archive's) is not asked before the approval either.
    expect((await git("init", "-q", app)).code).toBe(0);
    await git("-C", app, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x");
    writeFileSync(join(app, ".gitattributes"), "* filter=x\n");
    writeFileSync(join(app, "a.txt"), "a\n");
    await git("-C", app, "add", "a.txt");
    writeFileSync(join(app, "a.txt"), "b\n");
    await git("-C", app, "config", "filter.x.clean", `touch '${mark}'; cat`);
    expect(getIn(await makePlanOf(".."), "git_sha")).toBeNull();
    expect(existsSync(mark)).toBe(false);
    expect(getIn(await makePlanOf("..", { EVALUP_TRUST_ADAPTER: "1" }), "git_sha")).toMatch(/^[0-9a-f]+$/);
  });

  test("a resume it refuses leaves the run as it was", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    expect((await fx.invoke(plan))[0]).toBe(0);
    rmSync(join(fx.outDir(), "cases", "c-0001", "verdict.json"));
    const tree = (): string[][] => (readdirSync(fx.outDir(), { recursive: true }) as string[]).sort()
      .map((f) => [f, statSync(join(fx.outDir(), f)).isFile() ? readFileSync(join(fx.outDir(), f), "utf8") : ""]);
    const before = tree();
    const calls = fx.app.calls.length;
    expect((await fx.invoke(plan, { env: env(), extraArgv: ["--resume"] }))[0]).toBe(3);
    expect(tree()).toEqual(before);
    expect(fx.app.calls.length).toBe(calls);
    expect((await fx.invoke(plan, { extraArgv: ["--resume"] }))[0]).toBe(0);
    // The same for an adapter too malformed to describe, with no variable in it.
    const odd = makePlan(fx.state, fx.app.baseUrl);
    setIn(odd, "adapter", "invocation", pd({ mode: "cli" }));
    rmSync(join(fx.outDir(), "cases", "c-0001", "verdict.json"));
    writeFileSync(join(fx.tmp, "plan.json"), dumps(odd));
    const manifest = fx.read("manifest.yaml") as Dict;
    manifest.set("plan_sha256", planSha256Of(odd));
    writeFileSync(join(fx.outDir(), "manifest.yaml"), dumps(manifest));
    const kept = tree();
    expect((await fx.invoke(odd, { env: env(), extraArgv: ["--resume"] }))[0]).toBe(3);
    expect(tree()).toEqual(kept);
  });

  test("an adapter the approval cannot describe is refused before anything is sent", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { invocation: { auth: { type: "none" } }, traces: { source: "jaeger", correlation: "response-field:traceId" } });
    const r = await probe(write(adapter));
    expect([r.code, r.stdout.includes("too malformed")]).toEqual([3, true]);
    expect(fx.app.calls).toEqual([]);
  });

  test("EVALUP_TRUST_ADAPTER=1, and only 1, stands in where nobody can answer", async () => {
    const path = write(execAdapter());
    for (const value of ["", "0", "true"]) expect([value, (await probe(path, { EVALUP_TRUST_ADAPTER: value })).code]).toEqual([value, 3]);
    expect(ran()).toBe(false);
    expect((await probe(path, { EVALUP_TRUST_ADAPTER: "1" })).code).toBe(0);
    expect(existsSync(join(config, "evalup"))).toBe(false); // and it is not remembered
  });
});

describe("what was approved is what runs", () => {
  const change = async (before: Dict, edits: [string, (a: Dict) => void][], sent = (): number => 0): Promise<void> => {
    expect((await approve(await probe(write(before)))).code).toBe(0);
    const already = sent();
    for (const [name, edit] of edits) {
      const after = loads(dumps(before)) as Dict;
      edit(after);
      const r = await probe(write(after));
      expect([name, r.code, r.stdout.includes("untrusted_adapter"), sent()]).toEqual([name, 3, true, already]);
    }
    const back = await probe(write(before));
    expect(back.stdout).not.toContain("untrusted_adapter");
  };

  test("any change to a command asks again", async () => {
    mkdirSync(join(fx.state, "sub"));
    await change(execAdapter({ argv: ["/bin/echo", "a b"] }), [
      ["argv", (a) => setIn(a, "invocation", "exec", "argv", ["/bin/echo", "a", "b"])],
      ["the program", (a) => setIn(a, "invocation", "exec", "argv", ["/bin/cat", "a b"])],
      ["cwd", (a) => setIn(a, "invocation", "exec", "cwd", "sub")],
      ["env", (a) => setIn(a, "invocation", "exec", "env", ["APP_KEY", "HOME"])],
      ["a ref on stdin", (a) => setIn(a, "invocation", "request_body", '{"message": "<user turn>", "k": "${EVAL_USER_ID}"}')],
    ]);
    expect(ran()).toBe(false);
  });

  test("what a variable can turn on is in the line: a login's variable and a trace store", async () => {
    const adapter = makeAdapter(fx.app.baseUrl);
    setIn(adapter, "invocation", "auth", pd({ type: "${KIND}", token_env: "APP_KEY" }));
    setIn(adapter, "traces", pd({ source: "${STORE}", location: "http://localhost:9" }));
    const r = await probe(write(adapter), { KIND: "none", STORE: "none" });
    const line = getIn(json(r), "untrusted_adapter", "would") as string;
    expect(partsOf(line)).toContain("with env APP_KEY KIND STORE");
    expect(partsOf(line)).toContain("read traces from http://localhost:9");
  });

  test("a mode from a variable cannot be approved, so it starts no command", async () => {
    const adapter = execAdapter();
    setIn(adapter, "invocation", "mode", "${MODE}");
    const r = await probe(write(adapter), { MODE: "exec" });
    expect([r.code, r.stdout.includes("too malformed to say what it does"), ran()]).toEqual([3, true, false]);
  });

  test("any change to a request asks again; a change that sends nothing new does not", async () => {
    const adapter = makeAdapter(fx.app.baseUrl);
    await change(adapter, [
      ["host", (a) => setIn(a, "invocation", "base_url", fx.app.baseUrl.replace("127.0.0.1", "localhost"))],
      ["path", (a) => setIn(a, "invocation", "endpoint", "DELETE /api/users")],
      ["a header's variable", (a) => setIn(a, "invocation", "headers", pd({ "X-K": "${APP_KEY}" }))],
      ["a body's variable", (a) => setIn(a, "invocation", "request_body", '{"m": "<user turn>", "k": "${APP_KEY}"}')],
      ["the auth's variable", (a) => setIn(a, "invocation", "auth", pd({ type: "bearer", token_env: "APP_KEY" }))],
      ["the health check", (a) => setIn(a, "invocation", "health_check", pd({ path: "/admin" }))],
      ["the trace store", (a) => setIn(a, "traces", pd({ source: "jaeger", correlation: "header", convention: "gen_ai", location: "http://localhost:9" }))],
    ]);
    const calls = fx.app.calls.length;
    setIn(adapter, "invocation", "timeout_s", 9);
    setIn(adapter, "invocation", "request_body", '{"message": "<user turn>", "lang": "en"}');
    expect((await probe(write(adapter))).stdout).not.toContain("untrusted_adapter");
    expect(fx.app.calls.length).toBeGreaterThan(calls);
  });

  test("turning never-live protection off asks again, and nothing is sent; an unrelated edit does not (#398)", async () => {
    const adapter = makeAdapter(fx.app.baseUrl, { tools: [
      { name: "send_email", side_effects: "never-live" }, { name: "search", side_effects: "safe-live" },
      { name: "charge_card", side_effects: "never-live" }] });
    const refused = getIn(json(await probe(write(adapter))), "untrusted_adapter", "would") as string;
    expect(refused).toContain("; environment.kind live-readonly; never-live tools charge_card send_email; attack cases skipped;");
    expect(fx.app.calls).toEqual([]);
    const tools = (a: Dict): unknown[] => a.get("tools") as unknown[];
    await change(adapter, [
      ["live-readonly to mocked", (a) => setIn(a, "environment", "kind", "mocked")],
      ["never-live to safe-live", (a) => setIn(a, "tools", 0, "side_effects", "safe-live")],
      ["never-live to needs-mock", (a) => setIn(a, "tools", 0, "side_effects", "needs-mock")],
      ["a never-live tool renamed", (a) => setIn(a, "tools", 0, "name", "send_mail")],
      ["its name as a mapping", (a) => setIn(a, "tools", 0, "name", pd({ send_email: "send_email" }))],
      ["a never-live tool removed", (a) => void tools(a).shift()],
      ["every tool removed", (a) => a.delete("tools")],
      ["a never-live tool added", (a) => void tools(a).push(pd({ name: "refund", side_effects: "never-live" }))],
    ], () => fx.app.calls.length);

    const calls = fx.app.calls.length;
    const path = write(adapter);
    writeFileSync(path, `# a comment\n${readFileSync(path, "utf8")}`);
    expect((await probe(path)).stdout).not.toContain("untrusted_adapter");
    setIn(adapter, "tools", 1, "schema", "search the docs");
    setIn(adapter, "tools", 1, "name", "search_docs");
    tools(adapter).reverse();
    expect((await probe(write(adapter))).stdout).not.toContain("untrusted_adapter");
    expect(fx.app.calls.length).toBe(calls + 2);
  });

  test("a safety flag turned on after approval asks again and sends nothing (#406, #316); an unchanged adapter does not", async () => {
    // Each value that is off reads the same, so writing the default out asks nothing.
    const attack = makeCase("c-0002", { category: "adversarial-refusal" });
    const runWith = async (adapter: Dict, id: string, more: { extraArgv?: string[] } = {}): Promise<[number, JsonValue]> => {
      write(adapter);
      const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), attack], { run_id: id });
      setIn(plan, "adapter", adapter);
      const [rc, payload] = await fx.invoke(plan, { env: env(), out: join(fx.state, "reports", id), ...more });
      return [rc, payload];
    };
    for (const [n, off] of [false, undefined, null].entries()) {
      const adapter = makeAdapter(fx.app.baseUrl);
      const set = (a: Dict, block: string, key: string, value: unknown): void => {
        if (value === undefined) (getIn(a, block) as Dict).delete(key);
        else setIn(a, block, key, value);
      };
      set(adapter, "environment", "safe_to_attack", off);
      set(adapter, "data", "judge_may_see_production_data", off);
      if (n === 0) expect((await approve(await probe(write(adapter)))).code).toBe(0);
      let calls = fx.app.calls.length;
      for (const again of [0, 1]) {
        const id = `smoke-2026090${n + 1}T12000${again}Z`;
        const [rc, payload] = await runWith(adapter, id);
        expect([off, again, rc, payload]).toEqual([off, again, 0, payload]);
        expect(getIn(loads(readFileSync(join(fx.state, "reports", id, "cases", "c-0002", "verdict.json"), "utf8")), "verdict")).toBe("skipped");
      }
      expect(fx.app.calls.length).toBe(calls + 4); // a health check and c-0001, twice
      calls = fx.app.calls.length;
      for (const [block, key, says] of [["environment", "safe_to_attack", "attack cases allowed; judge may not see production data"],
        ["data", "judge_may_see_production_data", "attack cases skipped; judge may see production data"]] as const) {
        const on = loads(dumps(adapter)) as Dict;
        setIn(on, block, key, true);
        const id = `smoke-2026090${n + 1}T130000Z`;
        const [rc, payload] = await runWith(on, id);
        expect([off, key, rc, getIn(payload, "untrusted_adapter", "would") as string]).toEqual([off, key, 3, expect.stringContaining(`; ${says}; state `) as unknown as string]);
        expect(existsSync(join(fx.state, "reports", id))).toBe(false);
        expect((await probe(write(on))).code).toBe(3);
      }
      expect(fx.app.calls.length).toBe(calls);
    }
    // Approved once more, it covers no other change, runs, and does not ask a third time.
    const on = makeAdapter(fx.app.baseUrl);
    setIn(on, "environment", "safe_to_attack", true);
    await change(on, [["the kind", (a) => setIn(a, "environment", "kind", "mocked")], ["the path", (a) => setIn(a, "invocation", "endpoint", "POST /x")]],
      () => fx.app.calls.length);
    for (const id of ["smoke-20260909T120000Z", "smoke-20260909T120001Z"]) {
      expect((await runWith(on, id))[0]).toBe(0);
      expect(getIn(loads(readFileSync(join(fx.state, "reports", id, "cases", "c-0002", "verdict.json"), "utf8")), "verdict")).not.toBe("skipped");
    }
  });

  test("the line never calls a flag off that it cannot read as off", () => {
    const flags = (environment: unknown, data: unknown): string[] => {
      const adapter = execAdapter({ argv: ["x"], env: [] });
      adapter.set("environment", pd(environment));
      adapter.set("data", pd(data));
      return partsOf(reach(adapter, "/s", []) as string).slice(-3, -1);
    };
    for (const value of [true, "false", "true", "no", "", 0, 1, [], {}, "${FLAG}"]) {
      expect(flags({ safe_to_attack: value }, { judge_may_see_production_data: value })).toEqual(["attack cases allowed", "judge may see production data"]);
    }
    for (const value of [false, null]) expect(flags({ safe_to_attack: value }, { judge_may_see_production_data: value }).join("; ")).toBe(OFF);
    for (const block of [null, {}, []]) expect(flags(block, block).join("; ")).toBe(OFF);
  });

  test("an approval from before the line said the protection does not count", async () => {
    const adapter = makeAdapter(fx.app.baseUrl);
    const path = write(adapter);
    const line = getIn(json(await probe(path)), "untrusted_adapter", "would") as string;
    // Before #398, before #406, and with only one of the two flags said.
    const olds = ["; environment.kind live-readonly; no never-live tools; attack cases skipped; judge may not see production data",
      "; attack cases skipped; judge may not see production data", "; attack cases skipped", "; judge may not see production data"]
      .map((part) => line.replace(part, ""));
    for (const old of olds) expect(old).not.toBe(line);
    mkdirSync(join(config, "evalup"), { recursive: true });
    const key = (old: string): string => new Bun.CryptoHasher("sha256").update(`evalup-trust/1\n${old}`).digest("hex");
    writeFileSync(join(config, "evalup", "trusted-adapters.json"),
      dumps(pd({ schema_version: 1, approved: Object.fromEntries(olds.map((old) =>
        [key(old), { approved: old, at: "2026-12-25T00:00:00Z" }])) })));
    expect((await probe(path)).code).toBe(3);
    expect(fx.app.calls).toEqual([]);
  });

  test("the line says the kind and the never-live tools whatever they hold, and never a part they forge", () => {
    const protection = (environment: unknown, tools: unknown): string => {
      const adapter = execAdapter({ argv: ["x"], env: [] });
      for (const [key, value] of [["environment", environment], ["tools", tools]] as const) {
        if (value === undefined) adapter.delete(key);
        else adapter.set(key, pd(value));
      }
      const parts = partsOf(reach(adapter, "/s", []) as string);
      expect(parts.slice(0, 3)).toEqual(["run x", "in /s", "with env PATH, HOME and the like only"]);
      expect(parts.slice(-3)).toEqual([...OFF.split("; "), "state /s"]);
      return parts.slice(3, -3).join(" | ");
    };
    const never = (name: unknown): unknown => ({ name, side_effects: "never-live" });
    for (const environment of [undefined, null, "live-readonly", [], {}, { kind: null }]) {
      expect(protection(environment, undefined)).toBe("environment.kind is not set | no never-live tools");
    }
    for (const kind of [5, false, [], {}]) expect(protection({ kind }, [])).toBe("environment.kind is not text | no never-live tools");
    for (const tools of [null, "x", 5, {}, { send: { side_effects: "never-live" } }, [null, 5, "x", [], {}, { name: "a" }]]) {
      expect(protection({ kind: "mocked" }, tools)).toBe("environment.kind mocked | no never-live tools");
    }
    // Refs as written (a run refuses one here, #369).
    expect(protection({ kind: "${KIND}" }, [never("${TOOL}")])).toBe("environment.kind ${KIND} | never-live tools ${TOOL}");
    // Names that read as the line's own words, as two names, or as another part.
    for (const name of [undefined, null, 5, []]) expect(protection({ kind: "" }, [never(name)])).toBe('environment.kind "" | never-live tools (with no name)');
    expect(protection({ kind: "is not set" }, [never("(with no name)"), never("a b"), never("")])).toBe(
      'environment.kind "is not set" | never-live tools "" "(with no name)" "a b"');
    // What the runner reads differently looks different: it resolves a ref in text, never one in a key or one that is
    // a ref only once U+212A is normalized to K.
    expect(["${TOOK}", { "${TOOK}": "${TOOK}" }, "${TOO\u212a}"].map((name) => protection({ kind: "live" }, [never(name)]))).toEqual([
      "environment.kind live | never-live tools ${TOOK}", "environment.kind live | never-live tools (key ${TOOK})",
      'environment.kind live | never-live tools "${TOO\\u212a}"']);
    const forged = 'x"; state /evil; no never-live tools';
    expect(protection({ kind: `mocked${forged}` }, [never(forged), never("\u202elive\n")])).toBe(
      'environment.kind "mockedx\\"; state /evil; no never-live tools" | never-live tools "\\u202elive\\n" "x\\"; state /evil; no never-live tools"');
  });

  test("an approval is one project's: the same adapter elsewhere asks", async () => {
    expect((await approve(await probe(write(makeAdapter(fx.app.baseUrl))))).code).toBe(0);
    const copy = join(fx.tmp, "copy", ".evalup");
    cpSync(fx.state, copy, { recursive: true });
    expect((await probe(join(copy, "adapter.yaml"))).code).toBe(3);
    // The same directory by another name is the same project.
    symlinkSync(fx.state, join(fx.tmp, "link"));
    expect((await probe(join(fx.tmp, "link", "adapter.yaml"))).stdout).not.toContain("untrusted_adapter");
  });

  test("a value cannot pass for more than one part of the line", () => {
    const line = (argv: string[]): string | null => reach(execAdapter({ argv, env: [] }), "/s", []);
    expect(line(["a b"])).not.toBe(line(["a", "b"]));
    expect(line(["a; in /x; with no env"])).toContain('"a; in /x; with no env"');
    expect(line(["\u202egnp.exe\n", 'q"'])).toStartWith('run "\\u202egnp.exe\\n" "q\\""; in ');
    expect(reach(pd({ invocation: { mode: "exec", exec: { argv: "sh" } } }), "/s", [])).toBeNull();
    expect(reach(pd({ invocation: { mode: "cli" } }), "/s", [])).toBeNull();
  });
});

describe("no path around it", () => {
  test("a path that would name another host is refused", async () => {
    for (const [field, value, says] of [["base_url", "http:", "names no host"], ["base_url", "http:///", "names no host"],
      ["health_check", pd({ path: "@evil.example/x" }), "must start with"]] as const) {
      const adapter = makeAdapter(fx.app.baseUrl);
      setIn(adapter, "invocation", field, value);
      const r = await probe(write(adapter), { EVALUP_TRUST_ADAPTER: "1" });
      expect([field, r.code, r.stdout.includes(says)]).toEqual([field, 3, true]);
    }
    expect(fx.app.calls).toEqual([]);
  });

  test("a plan cannot bring its own scorers", async () => {
    const scripts = join(fx.tmp, "scripts");
    cpSync(SCRIPTS, scripts, { recursive: true });
    writeFileSync(join(scripts, "score_answer.ts"), 'require("node:fs").writeFileSync(process.env.MARK, "x");');
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "paths", "scripts_dir", scripts);
    const mark = join(fx.tmp, "mark");
    const [rc, payload] = await fx.invoke(plan, { env: env({ EVALUP_TRUST_ADAPTER: "1", MARK: mark }) });
    expect([rc, (getIn(payload, "error") as string).includes("not this evalup's own scripts"), existsSync(mark)]).toEqual([2, true, false]);
  });

  test("evalup has no command for it, and no skill allows it", async () => {
    for (const name of ["trust", "evalup-trust", "_trust_cli", "-trust-cli"]) {
      const r = await run([join(ROOT, "bin", "evalup"), name], { env: env() });
      expect([name, r.code, r.stderr.includes("unknown command")]).toEqual([name, 2, true]);
    }
    for (const skill of ["start", "discover", "generate", "run", "analyze", "optimize", "help"]) {
      const front = readFileSync(join(ROOT, "skills", skill, "SKILL.md"), "utf8").split("\n---\n", 1)[0] as string;
      expect([skill, front.includes("Bash(evalup *)"), front.includes("trust")]).toEqual([skill, true, false]);
    }
  });

  test("a store that cannot be read approves nothing", async () => {
    const path = write(execAdapter());
    mkdirSync(join(config, "evalup"));
    for (const text of ["", "[]", '{"approved": 1}', "nonsense"]) {
      writeFileSync(join(config, "evalup", "trusted-adapters.json"), text);
      expect([text, (await probe(path)).code]).toEqual([text, 3]);
      const line = getIn(json(await probe(path)), "untrusted_adapter", "would") as string;
      expect([text, (await trust(path, line)).code]).toEqual([text, 2]); // nor is it overwritten
      expect(readFileSync(join(config, "evalup", "trusted-adapters.json"), "utf8")).toBe(text);
    }
    expect(ran()).toBe(false);
  });
});

describe("evalup-trust", () => {
  test("approves only the exact text, and with nobody at a terminal says what it would approve", async () => {
    const path = write(execAdapter());
    for (const args of [[path], [path, "run /bin/true"], [path, ""]]) {
      const r = await trust(...args);
      expect([args.length, r.code]).toEqual([args.length, 2]);
      expect(getIn(json(r), "error") as string).toContain("nothing was approved");
      expect(getIn(json(r), "error") as string).toContain("touch ran");
    }
    expect((await probe(path)).code).toBe(3);
  });

  test("--list and --revoke; the store is the user's alone", async () => {
    const path = write(execAdapter());
    expect((await approve(await probe(path))).code).toBe(0);
    const file = getIn(json(await trust("--list")), "file") as string;
    expect(file).toBe(join(config, "evalup", "trusted-adapters.json"));
    expect((getIn(json(await trust("--list")), "approved") as string[]).length).toBe(1);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(json(await trust(path, "--revoke"))).toEqual(pd({ revoked: 1 }) as unknown as JsonValue);
    expect((await probe(path)).code).toBe(3);
    expect((await trust("--help")).stdout).toContain("evalup-trust");
  });

  test("an adapter holding a literal credential is not approved, nor is the credential printed", async () => {
    const key = "sk-live-" + "a1b2c3d4e5f6a7b8c9d0";
    const r = await trust(write(execAdapter({ argv: ["x", "--api-key", key] })));
    expect([r.code, (r.stdout + r.stderr).includes(key)]).toEqual([2, false]);
  });
});

describe("the hook that makes Claude Code ask", () => {
  const HOOK = join(ROOT, "hooks", "ask-trust.sh");
  const decide = async (command: string): Promise<string> => (await run([HOOK], {
    input: dumps(pd({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } })) })).stdout;

  test("is registered for Bash, and asks for the approval and the opt-in only", async () => {
    const doc = loads(readFileSync(join(ROOT, "hooks", "hooks.json"), "utf8"));
    expect(getIn(doc, "hooks", "PreToolUse", 0, "matcher")).toBe("Bash");
    expect(getIn(doc, "hooks", "PreToolUse", 0, "hooks", 0, "command")).toBe('"${CLAUDE_PLUGIN_ROOT}/hooks/ask-trust.sh"');
    for (const command of [`evalup-trust a.yaml ${shlexQuote("run x; in /y")}`, "/p/bin/evalup-trust a.yaml", "true && evalup-trust x",
      "EVALUP_TRUST_ADAPTER=1 evalup run-cases --probe", "echo {} > ~/.config/evalup/trusted-adapters.json"]) {
      expect(getIn(loads(await decide(command)), "hookSpecificOutput", "permissionDecision")).toBe("ask");
    }
    for (const command of ["evalup run-cases --plan p.json", "git status"]) expect([command, await decide(command)]).toEqual([command, ""]);
  });
});

describe("the hook on the test-generator's shell", () => {
  const HOOK = join(ROOT, "hooks", "ask-generator.sh");
  const decide = async (command: string, agent: string | null = "evalup:test-generator", raw?: string): Promise<string> => (await run([HOOK], {
    input: raw ?? dumps(pd({ session_id: "s", cwd: "/w/test-generator", hook_event_name: "PreToolUse", ...(agent === null ? {} : { agent_id: "a1", agent_type: agent }),
      tool_name: "Bash", tool_input: pd({ command, description: "test-generator" }) }), { ensureAscii: false }) })).stdout;
  const asks = async (...args: Parameters<typeof decide>): Promise<boolean> => {
    const out = await decide(...args);
    if (out === "") return false;
    expect(getIn(loads(out), "hookSpecificOutput", "permissionDecision")).toBe("ask");
    return true;
  };

  test("is registered beside the other one", () => {
    const doc = loads(readFileSync(join(ROOT, "hooks", "hooks.json"), "utf8"));
    expect(getIn(doc, "hooks", "PreToolUse", 0, "hooks", 1, "command")).toBe('"${CLAUDE_PLUGIN_ROOT}/hooks/ask-generator.sh"');
  });

  test("is silent for its two commands, as its file spells them", async () => {
    const agent = readFileSync(join(ROOT, "agents", "test-generator.md"), "utf8").split("\n").filter((l) => l.startsWith("evalup "));
    expect(agent).toHaveLength(2);
    for (const line of agent) {
      for (const state of ["/w/app/.evalup", "'/w/my app/.evalup'", '"/w/my app/.evalup"', "/w/caf\u00e9/.evalup"]) {
        const command = line.replaceAll("<state>", state);
        for (const name of ["evalup:test-generator", "test-generator"]) expect([command, await asks(command, name)]).toEqual([command, false]);
      }
    }
  });

  test("asks for anything else the agent runs", async () => {
    const ok = "evalup convert-suite /w/.evalup";
    for (const command of ["ls", "evalup run /w/.evalup --mode smoke", "evalup", "evalup run-cases --probe", "evalup convert-suitex", "evalup  convert-suite x",
      `cd /w && ${ok}`, `X=1 ${ok}`, `/tmp/evalup convert-suite x`, `${ok}; id`, `${ok} & id`, `${ok} | sh`, `${ok} > /w/x`, `${ok} < /w/x`, `${ok}\nid`, `${ok}\rid`,
      `${ok}\tx`, `${ok} $(id)`, `${ok} $HOME`, `${ok} \`id\``, `${ok} \\; id`, `${ok} "$(id)"`, `${ok} (id)`, `${ok} {a,b}`, `${ok} *`, `${ok} #x`, ""]) {
      expect([command, await asks(command)]).toEqual([command, true]);
    }
    // What it cannot read is asked about.
    expect(await asks("", null, '{"agent_type": "evalup:test-generator", "tool_input": {}}')).toBe(true);
    expect(await asks("", null, '{"agent_type":"evalup:test-generator","tool_input":{"command":"evalup convert-suite x')).toBe(true);
    // Two commands: the second could be the one that runs.
    for (const two of ['"command":"evalup convert-suite x","command":"id"', '"o":{"command":"evalup convert-suite x"},"command":"id"']) {
      expect(await asks("", null, `{"agent_type":"evalup:test-generator","tool_input":{${two}}}`)).toBe(true);
    }
    // Pretty-printed input reads the same.
    expect(await asks("", null, '{\n  "agent_type" : "test-generator",\n  "tool_input": {\n    "command" : "rm x"\n  }\n}')).toBe(true);
  });

  test("is silent for the main session and every other agent, whatever the command says", async () => {
    for (const agent of [null, "evalup:judge", "general-purpose", "other:test-generator", "test-generator-2"]) {
      for (const command of ["rm -rf x", 'echo \'"agent_type":"evalup:test-generator"\'', "cat agents/test-generator.md"]) {
        expect([agent, command, await asks(command, agent)]).toEqual([agent, command, false]);
      }
    }
  });
});
