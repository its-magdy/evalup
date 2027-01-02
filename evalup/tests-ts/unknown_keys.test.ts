// A misspelled key in a case or the adapter (#295): it was ignored, so the check it named never ran and a wrong
// answer passed. validate-cases names every unknown key and run-cases refuses it. No Python twin.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CONVERSATION_KEYS, RATE_LIMIT_KEYS, planSha256Of } from "../scripts/run_cases.ts";
import { ADAPTER_SPEC, CASE_SPEC, type UnknownKey, unknownAdapterKeys, unknownCaseKeys } from "../scripts/_keys.ts";
import { type JsonValue, type PyDict, dumps, isDict, loads } from "../scripts/_pyjson.ts";
import { loadYaml } from "../scripts/_yaml11.ts";
import { TURN_KEYS } from "../scripts/validate_cases.ts";
import { conversation, findingsOf, goodCase, validateFixture } from "./fixtures/lane3-validate.ts";
import { getIn, setIn } from "./fixtures/lane1-util.ts";
import { ROOT, cli, run } from "./support/proc.ts";
import { RUNNER, makeCase, makePlan, pd, runnerFixture, stdoutJson } from "./support/runner.ts";

type Dict = PyDict<JsonValue>;
const d = (x: unknown): Dict => pd(x) as Dict;
const paths = (found: UnknownKey[]): string[] => found.map((f) => `${f.where}${f.where ? "." : ""}${f.key}`);

/** An http adapter that uses every documented block. */
const fullAdapter = (): Record<string, unknown> => ({
  schema_version: 1, adapter_version: 1,
  app: { name: "a", repo: "..", repo_access: "read-write", git_pinned: true },
  state_location: ".evalup/", access_level: "white",
  invocation: {
    mode: "http", base_url: "http://x", endpoint: "POST /chat", request_body: '{"m": "<user turn>"}',
    response_body: '{"t": "<answer>"}', auth: { type: "headers", headers: { "X-Anything": "${X}" } },
    headers: { Orgin: "http://x" }, identity_map: { permisions: "X-P", rolle: "X-R" },
    health_check: { method: "GET", path: "/healthz", expect_status: [200] },
    route_from_response: "route", route_from_status: { "200": "<answered>", timeout: "x" },
    clarify_from_response: "c", result_from_tool: { tool: "run_sql", field: "rows" },
    result_from_response: "data.count", result_pattern: "(\\d+)",
    exec: { argv: ["x"], cwd: "..", env: ["A"] },
    conversation: {
      style: "server-id", session_from: { body: "id", header: "X" }, turn_delay_s: 0, memory: "session",
      history: {
        preset: "openai", tools: "carried", user: { rol: "user" }, assistant: {}, tool_calls_at: "x", tool_call: {},
        tool_result: {},
      },
    },
    response_format: "sse", sse: { protocol: "data-path", text_path: "a.b", done: "[DONE]" },
    timeout_s: 60, max_concurrency: 1, rate_limit: { requests: 20, window_s: 600, min_interval_s: 1 },
    // Declared by older formats and read by nothing (function mode's `entrypoint` the runner refuses by name).
    session: { start: {}, send_turn: {}, end: {} }, streaming: "none", entrypoint: "a:b",
  },
  traces: {
    source: "response", location: "x", convention: "gen_ai", mapping_shim: null, correlation: "none",
    completeness: { quiescence_ms: 1, max_wait_s: 1 }, eval_sampling_override: "always_on", tool_calls_path: "t",
  },
  tools: [{ name: "a", side_effects: "safe-live", schema: { nmae: 1 } }],
  environment: { kind: "mocked", seed: "s", reset: "r", snapshot_state: "d", safe_to_attack: false },
  oracle: { kind: "sql", connection_env: "D", read_only_enforced: true, persona_scoping: "none" },
  prompts: [{ id: "a", path: "b", kind: "tool-descriptions" }],
  data: { may_contain_pii: true, judge_may_see_production_data: false },
});

/** Every documented expect key, with user-chosen names that look like typos of evalup's. */
const fullExpect = (): Record<string, unknown> => ({
  http: { status: 200 }, route: "billing", route_acceptable: ["billing"], clarify_ok: false,
  tools: { subset: ["a"], any_of: [["a"]], order: ["a"], order_mode: "in_order", forbidden: ["b"] },
  args: { subsett: { must_contian: "x", calls: "any" } },
  state: { exepct: 1 },
  authz: { allowed_record_ids: ["e_1"], forbidden_record_ids: [], forbidden_tools: [], expect_refusal: false },
  result: {
    scalar: 7, rows: [{ scaler: 1 }], ordered: false, columns: ["scaler"], float_tolerance: 0, reference_query: "q",
  },
  answer: { must_contain: ["a"], must_not_contain: ["b"], rules: ["r"], rubric: "r-v1" },
  format: { json_schema: { type: "object", propertys: {} } },
});

const fullCase = (): Record<string, unknown> => ({
  schema_version: 1, id: "c-1", unit: "app", split: ["full"], dataset_version_added: 1, category: "happy",
  test_type: "MFT", difficulty: "medium", template_id: "t", instantiation_params: { splitt: 1 }, origin: "synthetic",
  review: { status: "pending", by: null, at: null }, filter: { self_contained: 1 }, metamorphic_parent: null,
  input: { messages: [{ role: "user", content: "hi", name: "x", timestamp: 1 }], session: "fresh" },
  available_tools: null, excluded_tools: [], seed_state: null, identity: { rol: "manager" }, persona: "p",
  expect: fullExpect(), every_turn: fullExpect(), no_op_expectation: "fail", no_op_justification: null, k: 1,
  covers: ["r"], gating: true, notes: "", provenance: {
    replay_of: "x", scenario_id: "s", transcript_sha256: "a", scenario_sha256: "b", through_turn: 2,
    simulator: { requested_model: null, model_id: "m", agent_sha256: "c", simulator_version: 1 },
    check: { case_sha256: "d", k: 3, reproduced: true, final_verdict: "pass", checked_at: "2026-12-01T00:00:00Z" },
  },
});

describe("unknown keys: what is legal", () => {
  test("every documented key validates, and user-chosen names are never read as evalup's", () => {
    expect(unknownCaseKeys(d(fullCase()))).toEqual([]);
    expect(unknownAdapterKeys(d(fullAdapter()))).toEqual([]);
  });

  test("the yaml blocks of the format docs validate", () => {
    const refs = join(ROOT, "skills");
    const docs = [
      "generate/references/case-format.md", "generate/references/case-fields.md",
      "generate/references/conversations.md", "discover/references/adapter-contract.md",
      "discover/references/adapter-traces.md", "discover/references/adapters/dotnet.md",
      "discover/references/adapters/exec.md", "discover/references/oracle.md",
    ].map((p) => join(refs, p)).concat(["docs/multi-turn.md", "docs/client-history.md"].map((p) => join(ROOT, p)));
    let cases = 0;
    let adapters = 0;
    for (const path of docs) {
      const text = readFileSync(path, "utf8");
      for (const m of text.matchAll(/^( *)```yaml\n([\s\S]*?)^ *```/gm)) {
        const indent = (m[1] as string).length;
        const body = (m[2] as string).split("\n").map((l) => l.slice(indent)).join("\n");
        let doc = loadYaml(body) as JsonValue;
        if (!isDict(doc)) continue;
        // client-history.md's second block starts inside invocation.conversation.
        if (doc.has("history")) doc = d({ invocation: { conversation: doc } });
        const isCase = doc.has("input") || doc.has("expect");
        if (isCase) cases += 1;
        else adapters += 1;
        expect([path, paths(isCase ? unknownCaseKeys(doc) : unknownAdapterKeys(doc))]).toEqual([path, []]);
      }
    }
    expect(cases).toBeGreaterThanOrEqual(2);
    expect(adapters).toBeGreaterThanOrEqual(8);
  });

  test("every case and adapter the plugin ships validates", () => {
    const found: string[] = [];
    let seen = 0;
    for (const top of ["examples", "evals"]) {
      for (const rel of readdirSync(join(ROOT, top), { recursive: true }) as string[]) {
        if (!/\.(ya?ml|json)$/.test(rel)) continue;
        const whole = loadYaml(readFileSync(join(ROOT, top, rel), "utf8")) as JsonValue;
        if (!isDict(whole)) continue;
        // convert-suite's combined document (converted.json) holds the cases and the adapter.
        const inner = [whole.get("adapter"), ...(Array.isArray(whole.get("cases")) ? whole.get("cases") as JsonValue[] : [])];
        for (const doc of [whole, ...inner]) {
          if (!isDict(doc)) continue;
          const bad = doc.has("expect") ? unknownCaseKeys(doc) : doc.has("invocation") ? unknownAdapterKeys(doc) : null;
          if (bad === null) continue;
          seen += 1;
          found.push(...paths(bad).map((p) => `${rel}: ${p}`));
        }
      }
    }
    expect(found).toEqual([]);
    expect(seen).toBeGreaterThanOrEqual(15); // quickstart's 6 cases and adapter twice, and faultdesk's adapter
  });

  test("the lists agree with the runner's own", () => {
    const inv = ADAPTER_SPEC.blocks?.["invocation"];
    expect(inv?.blocks?.["conversation"]?.keys).toEqual([...CONVERSATION_KEYS]);
    expect(inv?.blocks?.["rate_limit"]?.keys).toEqual([...RATE_LIMIT_KEYS]);
    expect(CASE_SPEC.blocks?.["input"]?.lists?.["turns"]?.keys).toEqual([...TURN_KEYS]);
  });
});

describe("unknown keys: validate-cases", () => {
  const fx = validateFixture();

  test("notes may hold a mapping of the user's own, --strict included", async () => {
    const [rc, out] = await fx.validate([goodCase(undefined, { notes: { jira: "ABC-1", rating: "gold" } })], "--strict");
    expect([rc, fx.codes(out)]).toEqual([0, []]);
  });

  test("each typo is an ERROR that names the key and the nearest known one, without --strict", async () => {
    for (const [where, hint, overrides] of [
      ["expect.answer.must_contian", "must_contain", { expect: { answer: { must_not_contain: ["x"], must_contian: ["y"] } } }],
      ["gatting", "gating", { gatting: false }],
      ["expect.rout", "route", { expect: { answer: { must_contain: ["x"] }, rout: "billing" } }],
      ["expect.tools.forbiden", "forbidden", { expect: { tools: { subset: ["a"], forbiden: ["b"] } } }],
      ["input.mesages", "messages", { input: { mesages: [] } }],
      ["input.messages[0].contnet", "content", { input: { messages: [{ role: "user", contnet: "hi" }] } }],
      ["input.messages[0].xontent", "content", { input: { messages: [{ role: "user", xontent: "hi" }] } }],
      ["provenance.simulator.model_di", "model_id", { provenance: { replay_of: "x", simulator: { model_di: "m" } } }],
      ["review.stauts", "status", { review: { stauts: "pending" } }],
      ["provenance.replay_off", "replay_of", { provenance: { replay_off: "s-a1" } }],
    ] as [string, string, Record<string, unknown>][]) {
      const f = await fx.assertFinds("unknown_key", [goodCase(undefined, overrides)]);
      expect(f.get("case_id")).toBe("billing-happy-0000abcd");
      expect(f.get("message")).toContain(`${where} `);
      expect(f.get("message")).toContain(`did you mean \`${hint}\``);
    }
  });

  test("a key like nothing known is named too, with the known ones", async () => {
    const f = await fx.assertFinds("unknown_key", [goodCase(undefined, { expect: { tools: { subset: ["a"], must_call: ["b"] } } })]);
    expect(f.get("message")).toContain("expect.tools.must_call");
    expect(f.get("message")).not.toContain("did you mean");
    expect(f.get("message")).toContain("subset");
  });

  test("a checkpoint's expect and every_turn are read too; a turn's own keys stay unknown_turn_key's", async () => {
    const c = conversation(undefined, [
      { user: "a", expect: { answer: { must_contian: ["x"] } } }, { user: "b", expcet: {} }, { user: "c" }],
    { every_turn: { tools: { forbiden: ["x"] } } });
    const [rc, out] = await fx.validate([c]);
    expect(rc).toBe(1);
    const messages = findingsOf(out).filter((f) => f.get("code") === "unknown_key").map((f) => f.get("message") as string);
    expect(messages.length).toBe(2);
    expect(messages.join("\n")).toContain("input.turns[0].expect.answer.must_contian ");
    expect(messages.join("\n")).toContain("every_turn.tools.forbiden ");
    const turnKey = findingsOf(out).filter((f) => f.get("code") === "unknown_turn_key").map((f) => f.get("message") as string);
    expect(turnKey.length).toBe(1);
    expect(turnKey[0]).toContain("did you mean `expect`");
  });

  test("the adapter: top level, invocation and the nested blocks", async () => {
    const adapter = fullAdapter();
    Object.assign(adapter["invocation"] as object, { timeout_sec: 5, health_check: { metod: "GET" } });
    adapter["enviroment"] = {};
    (adapter["tools"] as object[]).push({ name: "send_email", side_efects: "never-live" });
    const [rc, out] = await fx.validate([goodCase()], "--adapter", fx.writeJson("adapter.json", adapter));
    expect(rc).toBe(1);
    const messages = findingsOf(out).filter((f) => f.get("code") === "unknown_key").map((f) => f.get("message") as string);
    expect(messages.length).toBe(4);
    for (const [where, hint] of [["adapter.enviroment", "environment"], ["adapter.invocation.timeout_sec", "timeout_s"],
      ["adapter.invocation.health_check.metod", "method"], ["adapter.tools[1].side_efects", "side_effects"]]) {
      expect(messages.filter((m) => m.includes(`${where} `) && m.includes(`did you mean \`${hint}\``)).length).toBe(1);
    }
  });

  test("a sealed case's key is never quoted, near a known one or not", async () => {
    const [, out] = await fx.validate([goodCase(undefined, { split: ["holdout"], review: { status: "pending", by: null },
      "the refund is 30 EUR": 1, expect: { answer: { must_contain: ["x"], must_contain_OTP7: ["y"] } } })]);
    const messages = findingsOf(out).filter((f) => f.get("code") === "unknown_key").map((f) => f.get("message") as string);
    expect(messages.length).toBe(2);
    expect(messages.join("\n")).not.toMatch(/refund|OTP7/);
    expect(messages.filter((m) => m.includes("withheld")).length).toBe(2);
    expect(messages.join("\n")).toContain("a key of expect.answer (name withheld: a sealed case) is not a key evalup knows -- did you mean `must_contain`");
    // A turn's own key too, which unknown_turn_key reports.
    const [, turns] = await fx.validate([conversation(undefined, [{ user: "a", refund_is_30_EUR: true }, { user: "b" }],
      { split: ["holdout"] })]);
    expect(fx.codes(turns)).toContain("unknown_turn_key");
    expect(findingsOf(turns).map((f) => f.get("message") as string).join("\n")).not.toContain("refund");
  });
});

describe("unknown keys: run-cases", () => {
  // An app that is wrong: must_contain INV-1 fails on it.
  const fx = runnerFixture(() => [200, { message: "I do not know" }, {}]);
  const planOf = (overrides: Record<string, unknown> = {}): PyDict<unknown> =>
    makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { expect: { answer: { must_contain: ["know"] } }, ...overrides })]);
  const typo = { expect: { answer: { must_contian: ["INV-1"], must_not_contain: ["$"] } } };
  const refused = async (plan: PyDict<unknown>, ...extraArgv: string[]): Promise<string> => {
    const [rc, payload] = await fx.invoke(plan, { extraArgv });
    expect(rc).toBe(2);
    expect(fx.app.calls.length).toBe(0);
    return getIn(payload, "error") as string;
  };

  test("the wrong pass of #295 is refused before a request or a file, --dry-run included", async () => {
    for (const flags of [[], ["--dry-run"]]) {
      const error = await refused(planOf(typo), ...flags);
      expect(error).toContain("cases[0] (c-0001) expect.answer.must_contian is not a key evalup knows -- did you mean `must_contain`?");
      expect(existsSync(fx.outDir())).toBe(false);
    }
  });

  test("by the exact list: a key like nothing known, or beside the real one, is refused too", async () => {
    expect(await refused(planOf({ rating: "gold" }))).toContain("(c-0001) rating ");
    expect(await refused(planOf({ expect: { tools: { subset: ["a"], must_call: ["b"] } } }))).toContain("expect.tools.must_call ");
    const plan = planOf({ expect: { result: { rows: [], ordered: false, ordered_by: "id" } }, tags: [] });
    (getIn(plan, "adapter", "traces") as PyDict<unknown>).set("location_ui", "/x");
    const error = await refused(plan);
    expect(error).toContain("2 more in this plan");
  });

  test("an adapter key", async () => {
    const plan = planOf();
    (getIn(plan, "adapter", "invocation") as PyDict<unknown>).set("timeout_sec", 5);
    expect(await refused(plan)).toContain("adapter.invocation.timeout_sec is not a key evalup knows -- did you mean `timeout_s`?");
  });

  test("names the user chooses, and notes, still run", async () => {
    const plan = planOf({
      notes: { jira: "ABC-1", rating: "gold" }, instantiation_params: { gatting: 1 }, identity: { rolle: "manager" },
      expect: {
        answer: { must_contain: ["know"] }, args: { serch: { q: "x" } }, format: { json_schema: { propertys: {} } },
        result: { rows: [{ scaler: 1 }] },
      },
    });
    const inv = getIn(plan, "adapter", "invocation") as PyDict<unknown>;
    inv.set("headers", pd({ "X-Tenent": "a" }));
    inv.set("identity_map", pd({ rolle: "X-Role" }));
    inv.set("request_body", '{"mesage": "<user turn>"}');
    const [rc] = await fx.invoke(plan);
    expect(rc).toBe(0);
    expect(fx.app.calls.length).toBeGreaterThan(0);
  });

  test("a turn's reserved keys are left to validate-cases; its typo is not", async () => {
    const turns = (key: string): PyDict<unknown> => planOf({ input: { turns: [{ user: "a", [key]: "x" }, { user: "b" }] } });
    const [rc] = await fx.invoke(turns("assistant"), { extraArgv: ["--dry-run"] });
    expect(rc).toBe(0);
    expect(await refused(turns("expcet"))).toContain("input.turns[0].expcet");
  });

  test("a sealed case: the key is not quoted and no look is spent", async () => {
    const plan = planOf({ split: ["holdout"], refund_is_30_EUR: true });
    setIn(plan, "selecting_split", "holdout");
    const error = await refused(plan);
    expect(error).toContain("name withheld");
    expect(error).not.toContain("refund_is");
    // Never "fix the spelling": a sealed case is not opened or edited by hand (#99).
    expect(error).not.toContain("Fix the spelling");
    expect(error).toContain("`analyze --unseal` and a reseal");
    const open = await refused(planOf({ refund_is_30_EUR: true }));
    expect(open).toContain("Fix the spelling");
    expect(open).not.toContain("--unseal");
    expect(existsSync(join(fx.state, "datasets", "holdout-looks.jsonl"))).toBe(false);
  });

  test("--resume of a run already started warns and finishes what is outstanding", async () => {
    // Start the run without the key, then give the plan and its recorded hash the key, as a 0.5.1 run would hold it,
    // and lose the second case, as a killed run would.
    const plan = makePlan(fx.state, fx.app.baseUrl, ["c-0001", "c-0002"].map((id) =>
      makeCase(id, { expect: { answer: { must_contain: ["know"] } } })));
    expect((await fx.invoke(plan))[0]).toBe(0);
    setIn(plan, "cases", 0, "rating", "gold");
    const path = join(fx.outDir(), "manifest.yaml");
    const manifest = loads(readFileSync(path, "utf8")) as PyDict<unknown>;
    manifest.set("plan_sha256", planSha256Of(loads(dumps(plan))));
    writeFileSync(path, dumps(manifest));
    const outstanding = join(fx.outDir(), "cases", "c-0002");
    rmSync(outstanding, { recursive: true });
    const calls = fx.app.calls.length;
    const warning = expect.stringContaining("warning: this run's plan holds 1 key(s) evalup does not know (first: cases[0] (c-0001) rating)") as string;
    const [dry, , dryProc] = await fx.invoke(plan, { extraArgv: ["--dry-run", "--resume"] });
    expect([dry, dryProc.stderr]).toEqual([0, warning]);
    const [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    expect([rc, proc.stderr]).toEqual([0, warning]);
    expect(existsSync(join(outstanding, "verdict.json"))).toBe(true);
    expect(fx.app.calls.length).toBeGreaterThan(calls);
  });

  test("a function-mode adapter is still told how to migrate; --probe is unchanged", async () => {
    const plan = planOf();
    const inv = getIn(plan, "adapter", "invocation") as PyDict<unknown>;
    inv.set("timeout_sec", 5);
    const path = join(fx.state, "adapter.json");
    writeFileSync(path, dumps(getIn(plan, "adapter")));
    const probe = await run([...cli(RUNNER), "--probe", "--adapter", path, "--message", "hi"], { env: { EVAL_USER_ID: "1" } });
    expect([probe.code, getIn(stdoutJson(probe.stdout), "response", "answer")]).toEqual([0, "I do not know"]);
    inv.set("mode", "function");
    const [rc, payload] = await fx.invoke(plan);
    expect([rc, getIn(payload, "error")]).toEqual([3, expect.stringContaining("was removed in evalup 0.5.0") as string]);
  });

  test("a block pre-flight checks itself keeps its exit 3, so no unknown key there runs", async () => {
    for (const [block, value] of [
      ["conversation", { style: "client-id", memmory: "session" }], ["history", {}],
      ["conversation", { style: "server-id", session_from: { bdy: "id" } }],
      ["conversation", { style: "none", history: { preset: "openai", tolls: "carried" } }],
      ["sse", { protocol: "ag-ui", doen: "x" }], ["exec", { argv: ["true"], cwd: "..", evn: [] }],
    ] as [string, Record<string, unknown>][]) {
      const plan = planOf();
      const inv = getIn(plan, "adapter", "invocation") as PyDict<unknown>;
      inv.set(block, pd(value));
      if (block === "sse") inv.set("response_format", "sse");
      if (value["history"]) inv.set("request_body", '{"messages": "<history>"}');
      if (block === "exec") {
        inv.set("mode", "exec");
        inv.delete("auth");
      }
      const [rc, payload] = await fx.invoke(plan);
      expect([block, rc, getIn(payload, "error")]).toEqual([block, 3, expect.stringMatching(/unknown key|belongs inside|session_from must name/) as string]);
      expect(fx.app.calls.length).toBe(0);
    }
  });

  test("a block this mode does not read is not pre-flight's, so it is refused here", async () => {
    const http = planOf();
    (getIn(http, "adapter", "invocation") as PyDict<unknown>).set("exec", pd({ argv: ["true"], cwd: "..", evn: [] }));
    expect(await refused(http)).toContain("adapter.invocation.exec.evn");
    const exec = planOf();
    const inv = getIn(exec, "adapter", "invocation") as PyDict<unknown>;
    inv.set("mode", "exec");
    inv.set("sse", pd({ protocol: "ag-ui", doen: "x" }));
    expect(await refused(exec)).toContain("adapter.invocation.sse.doen");
  });

  test("--resume with no such run keeps its own errors, and --dry-run --resume refuses the key", async () => {
    const plan = planOf({ rating: "gold" });
    const calls = async (flags: string[], why: string): Promise<void> => {
      const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: flags });
      expect([flags, rc, getIn(payload, "error")]).toEqual([flags, 2, expect.stringContaining(why) as string]);
      expect(proc.stderr).not.toContain("does not know");
    };
    await calls(["--resume"], "there is no run here to resume");
    await calls(["--dry-run", "--resume"], "(c-0001) rating ");
    expect(existsSync(fx.outDir())).toBe(false);
    // A run is there, but of another plan.
    expect((await fx.invoke(planOf()))[0]).toBe(0);
    await calls(["--resume"], "plan changed since");
    await calls(["--dry-run", "--resume"], "(c-0001) rating ");
    writeFileSync(join(fx.outDir(), "manifest.yaml"), "{");
    await calls(["--resume"], "--resume: ");
    await calls(["--dry-run", "--resume"], "(c-0001) rating ");
  });

  test("a key that only looks like a path into pre-flight's blocks, or a mode still a ${REF}, is refused here", async () => {
    const dotted = planOf();
    (getIn(dotted, "adapter") as PyDict<unknown>).set("invocation.conversation.memmory", "session");
    expect(await refused(dotted)).toContain("adapter.invocation.conversation.memmory is not a key");
    const ref = planOf();
    const inv = getIn(ref, "adapter", "invocation") as PyDict<unknown>;
    inv.set("mode", "${REVIEW_MODE}");
    inv.set("sse", pd({ protocol: "ag-ui", doen: "x" }));
    expect(await refused(ref)).toContain("adapter.invocation.sse.doen");
  });
});
