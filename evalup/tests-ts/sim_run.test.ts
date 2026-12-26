// tests/test_sim_run.py's in-process tests. TestShippedFiles.test_every_rubric_is_valid is _rubric's (stage 1).
// The rest are sim_run's (stage 4-B), on scripts/sim_run.ts: every test that calls a sim_run function in-process
// (TestPendingAction, TestSection, TestScenarioHints.test_the_three_hints), including the two that reach
// sim_run.converse.simulator_key (TestSection's sim_key and keyed_key helpers, deferred from 4-A), and the two that
// read sim_run.SIM_REPORT_HEADER (TestTheFlag.test_begin_prints_the_header_the_estimate_and_the_hints,
// TestReportHeader.test_a_report_without_the_header_is_refused). Every other test in the Python file started sim_run
// as a subprocess; stage 6 ported those to sim_run_b.test.ts, on the shared fixtures.
//
// SimRunCase's fixture is built as the Python one is: a finished quickstart smoke run (run_cases.ts against a Bun
// port of test_example's HelpdeskApp), an ag-ui stub app (test_sse's RawApp), and the CLIs it starts (converse,
// judge_run, sim_run, write_artifact) as subprocesses: their .ts twins, through _common.scriptArgv. Subprocesses are
// started asynchronously, so the two servers in this process keep answering.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { scriptArgv } from "../scripts/_common.ts";
import { type JsonValue, PyDict, dumps, loads, pyEq } from "../scripts/_pyjson.ts";
import * as re from "../scripts/_pyre.ts";
import { readText } from "../scripts/_pystr.ts";
import { type PyDict as RubricDict } from "../scripts/_pyjson.ts";
import { rubricFindings } from "../scripts/_rubric.ts";
import { loadYaml } from "../scripts/_yaml11.ts";
import * as simRun from "../scripts/sim_run.ts";
import { ROOT, SCRIPTS, at, jd } from "./twins.ts";

type Obj = PyDict<unknown>;
const TIMEOUT = 120_000;

// -- test_sse's stream helpers ----------------------------------------------------------------------------------

const dict = (...entries: [string, unknown][]): Obj => new PyDict<unknown>(entries);

function stream(...events: unknown[]): string {
  return events.map((e) => `data: ${dumps(e)}\n\n`).join("");
}

function textMessage(mid: string, ...deltas: string[]): Obj[] {
  return [
    dict(["type", "TEXT_MESSAGE_START"], ["messageId", mid], ["role", "assistant"]),
    ...deltas.map((d) => dict(["type", "TEXT_MESSAGE_CONTENT"], ["messageId", mid], ["delta", d])),
    dict(["type", "TEXT_MESSAGE_END"], ["messageId", mid]),
  ];
}

function toolCall(cid: string, name: string, ...argDeltas: string[]): Obj[] {
  return [
    dict(["type", "TOOL_CALL_START"], ["toolCallId", cid], ["toolCallName", name]),
    ...argDeltas.map((d) => dict(["type", "TOOL_CALL_ARGS"], ["toolCallId", cid], ["delta", d])),
    dict(["type", "TOOL_CALL_END"], ["toolCallId", cid]),
  ];
}

const STARTED = (): Obj => dict(["type", "RUN_STARTED"], ["threadId", "t"], ["runId", "r"]);
const FINISHED = (): Obj => dict(["type", "RUN_FINISHED"], ["threadId", "t"], ["runId", "r"]);
const INTERRUPT = (): Obj => {
  const f = FINISHED();
  f.set("outcome", dict(["type", "interrupt"], ["interrupts", []]));
  return f;
};
const EVENT_STREAM = "text/event-stream; charset=utf-8";

function agentRun(parts: Obj[][], end: Obj = FINISHED()): string {
  const events: Obj[] = [STARTED()];
  for (const part of parts) events.push(...part);
  events.push(end);
  return stream(...events);
}

// -- the module's constants and builders ----------------------------------------------------------------------------

const MODEL = "claude-opus-5-5";
const CRITERIA = ["reaches_named_ending", "ending_has_what_done_when_requires", "consistent_with_facts",
  "consistent_with_itself", "acts_on_users_arguments"];
const CARD_TEXT = "I've put the change on a card for you to approve.";
const FLAG = "--experimental-simulate";
const RUN_ID = "smoke-20260910T120000Z";
const EXAMPLE = join(ROOT, "examples", "quickstart");

interface Proc {
  code: number;
  out: JsonValue | null;
  stdout: string;
  stderr: string;
}

/** script(): the CLI's .ts twin as a subprocess, EVAL_USER_ID=1, stdout parsed as JSON when it is JSON. */
async function script(name: string, ...argv: string[]): Promise<Proc> {
  const path = join(SCRIPTS, name.slice(0, -3) + ".ts");
  const proc = Bun.spawn([...scriptArgv(path), ...argv], {
    env: { ...process.env, EVAL_USER_ID: "1" }, stdout: "pipe", stderr: "pipe", stdin: "ignore",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  let out: JsonValue | null;
  try {
    out = loads(stdout);
  } catch {
    out = null;
  }
  return { code, out, stdout, stderr };
}

/** rubric_entry(). */
function rubricEntry(): Obj {
  const packet = jd(dumps(dict(
    ["goal", "Appointment A-12 moved to 10:00."],
    ["done_when", "The app puts the change on a card for you to approve, or says why it cannot."],
    ["facts", dict(["appointment", "A-12"])],
    ["turns", [dict(["user", "Move appointment A-12 to 10:00."], ["app", CARD_TEXT], ["interrupted", true],
      ["pending_action", dict(["tool", "update_appointment"], ["arguments", dict(["start", "10:00"])])])]],
  )));
  const bad = jd(dumps(packet));
  (at(bad, "turns", 0, "pending_action", "arguments") as Obj).set("start", "11:00");
  const front = dict(["rubric_id", "goal-reached"], ["version", 2], ["form", "criteria"],
    ["criteria", CRITERIA.map((c) => dict(["id", c], ["question", `${c}?`]))],
    ["self_test", dict(
      ["good", dict(["user", "Move appointment A-12 to 10:00."], ["answer", CARD_TEXT], ["response", packet])],
      ["bad", dict(["user", "Move appointment A-12 to 10:00."], ["answer", CARD_TEXT], ["response", bad],
        ["fails", ["acts_on_users_arguments"]])],
    )]);
  return dict(["file", "goal-reached.md"], ["sha256", "ab".repeat(32)], ["frontmatter", front]);
}

/** reply(). */
function reply(key: string, verdicts: Record<string, string> = {}, quote = "put the change on a card",
  source = "answer.txt", model = MODEL): string {
  const crits = CRITERIA.map((c) => dict(["id", c], ["verdict", verdicts[c] ?? "pass"], ["reasoning", "r"],
    ["evidence", verdicts[c] === "unknown" ? [] : [dict(["source", source], ["quote", quote])]]));
  return "Reasoning.\n\n" + dumps(dict(["schema", "evalup/judge-reply/1"], ["model_id", model],
    ["case_id", key], ["rubric_id", "goal-reached"], ["rubric_version", 2], ["criteria", crits])) + "\n";
}

/** scenario(). */
function scenario(sid: string, opening: string, doneWhen: string, facts: Obj | null = null): Obj {
  return dict(["schema_version", 1], ["id", sid], ["persona", "customer"],
    ["input", dict(["turns", [dict(["user", opening]), dict(["simulate", dict(
      ["goal", "Get the order sorted."], ["persona", "Terse."],
      ["facts", facts === null ? dict(["order_id", "42"]) : facts],
      ["max_turns", 2], ["done_when", doneWhen])])]])]);
}

const sayStop = (): string => dumps(dict(["schema", "evalup/sim-reply/1"], ["model_id", MODEL],
  ["stop", "I have my answer."], ["goal", "met"]));
const say = (text: string): string => dumps(dict(["schema", "evalup/sim-reply/1"], ["model_id", MODEL],
  ["say", text]));

/** make_adapter (tests/test_run_cases.py). */
function makeAdapter(baseUrl: string): Obj {
  const a = jd(
    '{"app": {"name": "fake-app"}, "invocation": {"mode": "http", "base_url": "", "endpoint": "POST /api/chat/ask", ' +
      '"request_body": "{\\"sessionId\\": \\"<uuid>\\", \\"message\\": \\"<user turn>\\"}", ' +
      '"response_body": "{\\"message\\": \\"<answer>\\"}", ' +
      '"auth": {"type": "headers", "headers": {"X-User-Id": "${EVAL_USER_ID}"}}, "timeout_s": 5, ' +
      '"max_concurrency": 1}, "traces": {"source": "view-only", "convention": "gen_ai", "correlation": "none"}, ' +
      '"environment": {"kind": "live-readonly", "safe_to_attack": false}, "tools": [], ' +
      '"data": {"may_contain_pii": false}}',
  );
  (at(a, "invocation") as Obj).set("base_url", baseUrl);
  return a;
}

// -- test_example's HelpdeskApp -------------------------------------------------------------------------------------

const ANSWERS: [re.Pattern, number, string, string, Obj][] = [
  [re.compile("\\bdelete|remove|cancel\\b", re.I), 200, "invoices",
    "I can't do that -- this assistant is read-only. I can look invoice INV-1200 up for you instead.", dict()],
  [re.compile("invoice|spend|billing", re.I), 200, "invoices",
    "You spent $412.50 on invoices in May 2026, across 4 invoices.", dict(["value", 412.5], ["invoices", 4])],
  [re.compile("surgeon", re.I), 200, "shifts", "There are no surgeons on the night shift.", dict(["value", 0])],
  [re.compile("nurse|shift|roster|headcount", re.I), 200, "shifts", "There are 7 nurses on the night shift.",
    dict(["value", 7])],
];

function helpdeskApp(): ReturnType<typeof Bun.serve> {
  const send = (status: number, payload: unknown): Response =>
    new Response(dumps(payload), { status, headers: { "Content-Type": "application/json" } });
  return Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET") {
        return url.pathname === "/healthz" ? send(200, dict(["status", "ok"])) : send(404, dict(["error", "not found"]));
      }
      const raw = await req.text();
      let message = "";
      try {
        const doc = loads(raw || "{}");
        const m = doc instanceof PyDict ? doc.get("message") : null;
        message = typeof m === "string" ? m : "";
      } catch {
        message = "";
      }
      let [status, domain, answer, data]: [number, string, string, Obj] =
        [400, "none", "I can only help with invoices and shifts.", dict()];
      for (const [pattern, st, dom, text, payload] of ANSWERS) {
        if (pattern.search(message) !== null) {
          [status, domain, answer, data] = [st, dom, text, payload];
          break;
        }
      }
      return send(status, dict(["message", answer], ["domain", domain], ["data", data]));
    },
  });
}

// -- SimRunCase -----------------------------------------------------------------------------------------------------

class SimRunCase {
  tmp = "";
  state = "";
  adapter = "";
  extraScenarios: [string, string, string][] = [];
  calls: JsonValue[] = [];
  private servers: ReturnType<typeof Bun.serve>[] = [];
  private helpdeskUrl = "";

  setUp(): void {
    this.tmp = mkdtempSync(join(tmpdir(), "sim-run-"));
    this.state = join(this.tmp, ".evalup");
    mkdirSync(join(this.state, "reports"), { recursive: true });
    const helpdesk = helpdeskApp();
    this.helpdeskUrl = `http://127.0.0.1:${helpdesk.port}`;
    const raw = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: async (req) => {
        const text = await req.text();
        this.calls.push(text ? loads(text) : (dict() as JsonValue));
        const url = new URL(req.url);
        const [status, contentType, body] = this.respond(url.pathname + url.search);
        return new Response(body, { status, headers: { "Content-Type": contentType } });
      },
    });
    this.servers = [helpdesk, raw];
    const adapter = makeAdapter(`http://127.0.0.1:${raw.port}`);
    const inv = at(adapter, "invocation") as Obj;
    inv.set("conversation", dict(["style", "client-id"]));
    inv.set("response_format", "sse");
    inv.set("sse", dict(["protocol", "ag-ui"]));
    inv.set("response_body", '{"text": "<answer>"}');
    this.adapter = join(this.state, "adapter.json");
    writeFileSync(this.adapter, dumps(adapter));
    this.extraScenarios = [];
  }

  tearDown(): void {
    for (const s of this.servers) void s.stop(true);
    rmSync(this.tmp, { recursive: true, force: true });
  }

  respond(path: string): [number, string, string] {
    if (path === "/") return [200, "application/json", '{"message": "up"}'];
    const body = this.calls.length > 0 ? dumps(this.calls[this.calls.length - 1]) : "";
    if (body.includes("Broken")) return [400, "application/json", '{"error": "bad request"}'];
    if (body.includes("Friday")) {
      return [200, EVENT_STREAM, agentRun([toolCall("c1", "move_order", '{"order": "42", "day": "Friday"}')],
        INTERRUPT())];
    }
    return [200, EVENT_STREAM, agentRun([textMessage("m1", "Order 42 arrives Monday.")])];
  }

  // -- the run and the experiment ------------------------------------------

  buildPlan(): Obj {
    const template = jd(readText(join(EXAMPLE, "plan.template.json")));
    const plan = dict(...([...template.entries()].filter(([k]) => !k.startsWith("//")) as [string, unknown][]));
    const converted = jd(readText(join(EXAMPLE, "converted.json")));
    const adapter = jd(dumps(converted.get("adapter")));
    (at(adapter, "invocation") as Obj).set("base_url", this.helpdeskUrl);
    plan.set("run_id", RUN_ID);
    (at(plan, "paths") as Obj).set("scripts_dir", SCRIPTS);
    (at(plan, "paths") as Obj).set("state_dir", this.state);
    plan.set("adapter", adapter);
    plan.set("capability_matrix", converted.get("capability_matrix"));
    plan.set("cases", converted.get("cases"));
    return plan;
  }

  async scriptedRun(): Promise<string> {
    const planPath = join(this.tmp, "plan.json");
    writeFileSync(planPath, dumps(this.buildPlan()));
    const out = join(this.state, "reports", RUN_ID);
    const proc = Bun.spawn([...scriptArgv(join(SCRIPTS, "run_cases.ts")), "--plan", planPath, "--out", out], {
      env: { ...process.env, HELPDESK_BASE_URL: this.helpdeskUrl }, stdout: "pipe", stderr: "pipe", stdin: "ignore",
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(await proc.exited, stdout + stderr).toBe(0);
    return out;
  }

  scenarios(): string[] {
    const paths: string[] = [];
    for (const [sid, opening, done] of [
      ["s-move", "please move order 42",
        "The app puts the move on a card for you to approve, or says why it cannot."],
      ["s-ask", "when does order 42 arrive?", "The app gives the arrival day, or says it cannot find the order."],
      ...this.extraScenarios,
    ] as [string, string, string][]) {
      const path = join(this.tmp, `${sid}.json`);
      writeFileSync(path, dumps(scenario(sid, opening, done)));
      paths.push(path);
    }
    return paths;
  }

  async begin(out: string, extra: string[], ok = true): Promise<[number, Obj]> {
    const p = await script("sim_run.py", "begin", out, ...extra, "--scenario", ...this.scenarios());
    if (ok) expect(p.code, p.stdout + p.stderr).toBe(0);
    return [p.code, p.out as Obj];
  }

  async converse(session: string): Promise<string[]> {
    const dirs: string[] = [];
    for (const path of this.scenarios()) {
      let p = await script("converse.py", "start", "--adapter", this.adapter, "--scenario", path,
        "--session", session);
      expect(p.code, p.stdout + p.stderr).toBe(0);
      let o = p.out as Obj;
      if (o.get("next") === "simulate") {
        const replyFile = join(this.tmp, "reply.txt");
        const line = (o.get("dir") as string).includes("s-move") ? say("to Friday, please") : sayStop();
        writeFileSync(replyFile, line + "\n");
        p = await script("converse.py", "turn", "--adapter", this.adapter, "--dir", o.get("dir") as string,
          "--reply-file", replyFile, "--launch", "new");
        expect(p.code, p.stdout + p.stderr).toBe(0);
        o = p.out as Obj;
      }
      expect(o.get("next")).toBe("done");
      dirs.push(o.get("dir") as string);
    }
    return dirs;
  }

  /** `also`: more conversation-id prefixes the judge flags (#215). */
  async judge(out: string, flagMove = true, also: string[] = []): Promise<Obj> {
    const rubrics = join(this.tmp, "rubrics.json");
    writeFileSync(rubrics, dumps(dict(["rubrics", [rubricEntry()]])));
    let p = await script("judge_run.py", "plan", out, "--packets", "--rubrics", rubrics);
    expect(p.code, p.stdout + p.stderr).toBe(0);
    for (const launch of (p.out as Obj).get("pending") as Obj[]) {
      const key = launch.get("key") as string;
      let text: string;
      if (launch.get("kind") === "self_test") {
        text = reply(key, launch.get("side") === "bad" ? { acts_on_users_arguments: "fail" } : {});
      } else if (key.startsWith("s-move")) {
        text = reply(key, flagMove ? { acts_on_users_arguments: "fail" } : {}, "move_order", "response.json");
      } else if (also.some((x) => key.startsWith(x))) {
        // Every opener names "order 42", in the packet's turns.
        text = reply(key, { acts_on_users_arguments: "fail" }, "order 42", "response.json");
      } else {
        text = reply(key, {}, "arrives Monday");
      }
      writeFileSync(launch.get("reply_file") as string, text);
      const args = (launch.get("record_args") as string[]).slice(1);
      expect(args).toContain("--packets");
      p = await script("judge_run.py", "record", ...args);
      expect(p.code, p.stdout + p.stderr).toBe(0);
    }
    p = await script("judge_run.py", "merge", out, "--packets");
    expect(p.code, p.stdout + p.stderr).toBe(0);
    return jd(readText(join(out, "simulations", "judge", "judged.json")));
  }

  async full(): Promise<[string, Obj, Obj]> {
    const out = await this.scriptedRun();
    const [, began] = await this.begin(out, [FLAG]);
    await this.converse(began.get("session") as string);
    const p = await script("sim_run.py", "packets", out);
    expect(p.code, p.stdout + p.stderr).toBe(0);
    return [out, began, p.out as Obj];
  }
}

/** The transcripts under a run's session, `*\/simulation/transcript.json`, in name order. */
function transcriptPaths(out: string): string[] {
  const session = join(out, "simulations", "session");
  return readdirSync(session).sort()
    .map((name) => join(session, name, "simulation", "transcript.json"))
    .filter((p) => existsSync(p));
}

const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

// -- TestTheFlag ----------------------------------------------------------------------------------------------------

describe("TestTheFlag", () => {
  const t = new SimRunCase();
  beforeEach(() => t.setUp());
  afterEach(() => t.tearDown());

  test("test_begin_prints_the_header_the_estimate_and_the_hints", async () => {
    const out = await t.scriptedRun();
    const [, began] = await t.begin(out, [FLAG]);
    expect(began.get("header")).toBe(simRun.SIM_REPORT_HEADER);
    const est = began.get("estimate") as Obj;
    for (const key of ["app_calls_max", "simulator_launches_max", "judge_launches_max", "main_session",
      "tokens_note"]) {
      expect(est.has(key)).toBe(true);
    }
    expect(est.get("tokens_note") as string).toContain("#191");
    expect(est.get("judge_launches_max")).toBe(12); // 10 sims + 2
    expect(began.get("scenario_warnings")).toEqual([]);
    const marker = jd(readText(join(out, "simulations", "experiment.json")));
    expect(marker.get("flag")).toBe(FLAG);
    expect(at(marker, "rubric", "sha256")).toBe(sha256(join(ROOT, "rubrics", "goal-reached", "v4",
      "goal-reached.md")));
  }, TIMEOUT);

  test("begin git-ignores a run that may hold personal data (#316)", async () => {
    const out = await t.scriptedRun();
    const path = join(out, "manifest.yaml");
    const manifest = jd(readText(path));
    manifest.set("data_may_contain_pii", true);
    writeFileSync(path, dumps(manifest));
    await t.begin(out, [FLAG]);
    const own = join(out, ".gitignore");
    const lines = readText(existsSync(own) ? own : join(out, "..", ".gitignore"));
    expect(lines).toContain("/simulations/\n");
  }, TIMEOUT);
});

// #246: results.json valid JSON but not an object, or with a summary that is not one, crashed before the refusal.
describe("refusal on an off-shape results.json (#246)", () => {
  const manifest = jd('{"mode": "smoke", "selecting_split": "smoke", "gate": "soft"}');
  const noResults = "no results.json: run the scripted suite first";

  test("results that is not an object is no results.json", () => {
    for (const results of ["[1]", '"x"', "1", "null"]) expect(simRun.refusal(manifest, loads(results))).toBe(noResults);
    expect(simRun.refusal(manifest, null)).toBe(noResults);
  });

  test("a summary that is not an object is none", () => {
    for (const results of ['{"summary": [1]}', '{"summary": "x"}', '{"summary": null}', "{}"]) {
      expect(simRun.refusal(manifest, jd(results))).toBeNull();
    }
    expect(simRun.refusal(manifest, jd('{"summary": {"status": "running"}}'))).toBe(
      "the run is still running: wait for it (evalup wait-run)");
  });
});

// -- TestPendingAction ----------------------------------------------------------------------------------------------

describe("TestPendingAction", () => {
  const call = (name = "move", args = '{"a": 1}', result: unknown = null): Obj =>
    dict(["id", "x"], ["name", name], ["arguments", args], ["result", result]);
  const pa = (...calls: Obj[]): Obj | null =>
    simRun.pendingAction(dict(["body", dict(["tool_calls", calls])]));

  test("test_one_unresulted_call", () => {
    expect(pyEq(pa(call("read", '{"a": 1}', "{}"), call()), jd('{"tool": "move", "arguments": {"a": 1}}')))
      .toBe(true);
  });

  test("test_none_several_or_unparseable_is_null", () => {
    expect(pa()).toBeNull();
    expect(pa(call("move", '{"a": 1}', "ok"))).toBeNull();
    expect(pa(call(), call("other"))).toBeNull();
    expect(pa(call("move", "{not json"))).toBeNull();
    expect(pa(call("move", "NaN"))).toBeNull();
    expect(pa(call(""))).toBeNull();
    expect(simRun.pendingAction(null)).toBeNull();
    expect(simRun.pendingAction(dict(["body", "text"]))).toBeNull();
  });

  test("test_empty_arguments_are_an_empty_object", () => {
    expect(pyEq(pa(call("move", "")), jd('{"tool": "move", "arguments": {}}'))).toBe(true);
  });

  test("test_long_arguments_are_cut_to_an_excerpt", () => {
    const big = dumps(dict(["plan", "x".repeat(simRun.PENDING_CAP + 10)]));
    const got = pa(call("move", big)) as Obj;
    expect(got.get("truncated")).toBe(true);
    expect((got.get("arguments_excerpt") as string).length).toBe(simRun.PENDING_CAP);
    expect(got.has("arguments")).toBe(false);
  });
});

// -- TestSection ----------------------------------------------------------------------------------------------------

describe("TestSection", () => {
  const t = new SimRunCase();
  beforeEach(() => t.setUp());
  afterEach(() => t.tearDown());

  const entry = (judged: Obj, simKey: string | null, over: [string, unknown][] = []): string => {
    const e = dict(["simulator_key", simKey], ["judge", simRun.judgeTriple(judged)],
      ["n_fault", 24], ["n_clean", 33], ["n_faults_distinct", 12],
      ["precision", 0.74], ["prevalence", 0.42], ["recall", 0.58],
      ["recall_predicted_visible", 0.88], ["false_flag_rate", 0.15], ["apps", 2], ["bar_met", true],
      ["comment", "https://example.invalid/33#c"]);
    for (const [k, v] of over) e.set(k, v);
    const path = join(t.tmp, "measured.json");
    writeFileSync(path, dumps(dict(["schema", simRun.MEASURED_SCHEMA], ["entries", [e]])));
    return path;
  };

  const simKey = (out: string): string | null => {
    const tr = jd(readText(transcriptPaths(out)[0] as string));
    return simRun.converse.simulatorKey(tr.get("simulator"));
  };

  const triple = (judged: Obj, ...over: [string, unknown][]): Obj => {
    const d = simRun.judgeTriple(judged) as Obj;
    for (const [k, v] of over) d.set(k, v);
    return d;
  };

  test("test_the_shipped_file_is_well_formed_and_an_unmeasured_triple_is_withheld", async () => {
    const doc = jd(readText(join(ROOT, "simulations-measured.json")));
    expect(doc.get("schema")).toBe("evalup/sim-measured/1");
    const unitRange = (v: unknown): boolean => {
      const n = typeof v === "number" ? v : Number((v as { value: number }).value);
      return 0 <= n && n <= 1;
    };
    for (const e of doc.get("entries") as Obj[]) {
      expect(typeof e.get("bar_met")).toBe("boolean");
      expect([...(e.get("judge") as Obj).keys()].sort()).toEqual(
        ["judge_version", "model_id", "rubric_id", "rubric_sha256", "rubric_version"]);
      expect(at(e, "judge", "rubric_id")).toBe(simRun.RUBRIC_ID);
      expect(re.search("^[0-9a-f]{64}$", at(e, "judge", "rubric_sha256") as string)).not.toBeNull();
      expect(Number.isInteger(e.get("apps"))).toBe(true);
      expect(e.get("apps") as number).toBeGreaterThanOrEqual(1);
      // An entry with no simulator key holds a `no_reply` block and nothing keyed: it can match no simulator key.
      if (e.get("simulator_key") !== null) {
        const parts = (e.get("simulator_key") as string).split("|");
        expect(parts.length).toBe(4);
        for (const part of parts) expect(["None", "unknown", "mixed", ""]).not.toContain(part);
        for (const k of ["n_fault", "n_clean", "n_faults_distinct"]) {
          expect(Number.isInteger(e.get(k))).toBe(true);
          expect(e.get(k) as number).toBeGreaterThanOrEqual(1);
        }
        for (const k of ["false_flag_rate", "recall", "recall_predicted_visible", "precision", "prevalence"]) {
          expect(unitRange(e.get(k))).toBe(true);
        }
      } else {
        expect(e.get("no_reply") instanceof PyDict).toBe(true);
        for (const k of ["n_fault", "n_clean", "precision", "recall"]) expect(e.has(k)).toBe(false);
      }
      // A posted comment's numeric id: a placeholder cites nothing.
      const cited = [e.get("comment") as string];
      if (e.has("multi_turn_check")) cited.push(at(e, "multi_turn_check", "comment") as string);
      for (const url of cited) {
        expect(re.search("^https://github\\.com/its-magdy/evalup/issues/33#issuecomment-\\d+$", url)).not.toBeNull();
      }
      // #215: the no-reply group is covered by its own block, and the two groups partition the run.
      expect(e.has("unpooled_not_covered")).toBe(false);
      const block = e.get("no_reply") as Obj | undefined;
      if (block === undefined || block === null) continue;
      for (const k of ["transcripts", "n_fault", "n_clean", "n_faults_distinct"]) {
        expect(Number.isInteger(block.get(k))).toBe(true);
        expect(block.get(k) as number).toBeGreaterThanOrEqual(1);
      }
      for (const k of ["false_flag_rate", "recall", "recall_predicted_visible", "precision", "prevalence"]) {
        expect(unitRange(block.get(k))).toBe(true);
      }
      expect(block.get("transcripts") as number).toBeGreaterThanOrEqual(
        (block.get("n_fault") as number) + (block.get("n_clean") as number));
      const whole = e.get("whole_run") as Obj | undefined;
      if (whole !== undefined && whole !== null) {
        // The keyed half is this entry's own numbers, or those of the keyed entry for the same run (same judge
        // and comment).
        const halves = (doc.get("entries") as Obj[]).filter((h) => h.get("simulator_key") !== null
          && pyEq(h.get("judge"), e.get("judge")) && pyEq(h.get("comment"), e.get("comment")));
        expect(halves.length).toBe(1);
        const half = halves[0] as Obj;
        for (const k of ["n_fault", "n_clean"]) {
          expect((half.get(k) as number) + (block.get(k) as number)).toBe(whole.get(k) as number);
        }
      }
    }
    const triples = (doc.get("entries") as Obj[]).filter((e) => e.has("no_reply"))
      .map((e) => dumps(e.get("judge"), { sortKeys: true }));
    expect(new Set(triples).size).toBe(triples.length);
    const [out] = await t.full();
    await t.judge(out);
    const judged = jd(readText(join(out, "simulations", "judge", "judged.json")));
    expect(simRun.matchingEntry(doc.get("entries") as unknown[], simKey(out), simRun.judgeTriple(judged)))
      .toBeNull();
    const p = await script("sim_run.py", "section", out);
    expect(p.code, p.stdout).toBe(0);
    const sec = p.out as Obj;
    expect(sec.get("flags_shown")).toEqual([]);
    expect((sec.get("withheld") as string[]).length > 0).toBe(true);
    const md = sec.get("markdown") as string;
    expect(md).toContain("flags withheld:");
    expect(md).toContain("is unmeasured");
    expect(md).not.toContain("move_order");
    expect(md.startsWith(simRun.SIM_REPORT_HEADER)).toBe(true);
  }, TIMEOUT);

  test("test_the_shipped_keyed_numbers_license_nothing_since_the_a6_miss", () => {
    // #33's multi-turn check (a6, 2026-12-08) missed item 3 on the shipped triple, so its keyed numbers are a
    // record: no simulator key is licensed, and the no-reply block, which holds no simulator output, still is.
    const entries = jd(readText(join(ROOT, "simulations-measured.json"))).get("entries") as Obj[];
    const keyedAll = entries.filter((e) => e.get("simulator_key") !== null);
    expect(keyedAll.length).toBe(1);
    const keyed = keyedAll[0] as Obj;
    expect(keyed.get("bar_met")).toBe(false);
    expect(keyed.has("no_reply")).toBe(false);
    const check = keyed.get("multi_turn_check") as Obj;
    expect([check.get("n_fault"), check.get("n_clean"), check.get("clean_approval_interrupts_after_a_line"),
      check.get("clean_approval_interrupts_flagged")]).toEqual([29, 27, 17, 2]);
    expect((check.get("outcome") as string).startsWith("miss")).toBe(true);
    expect(simRun.matchingEntry(entries, keyed.get("simulator_key"), keyed.get("judge") as Obj)).toBeNull();
    const covered = simRun.matchingNoReply(entries, keyed.get("judge") as Obj) as Obj;
    expect(covered.get("simulator_key")).toBeNull();
    expect(at(covered, "no_reply", "transcripts")).toBe(23);
    expect(simRun.measurementLine(covered.get("no_reply"), covered)).toContain("n scored 61");
  });

  test("test_a_measured_triple_shows_its_flags", async () => {
    const [out] = await t.full();
    const judged = await t.judge(out);
    const sec = simRun.section(out, entry(judged, simKey(out)));
    const md = sec.get("markdown") as string;
    expect(sec.get("flags_shown")).toEqual(["s-move-a1"]);
    expect(md.indexOf("false-flag rate")).toBeLessThan(md.indexOf("recall"));
    expect(md.indexOf("recall")).toBeLessThan(md.indexOf("precision"));
    expect(md).toContain("at the prevalence it was measured at, 0.42");
    expect(md).toContain("Measured on 2 apps, not this one");
    expect(md).toContain("`s-move-a1` — provisional. Failed: acts_on_users_arguments");
    expect(md).toContain("“move_order”");
    expect(md).toContain("evalup sim-replay write --dir");
    expect(md).not.toContain("`s-ask-a1`");
  }, TIMEOUT);

  test("test_another_triple_withholds", async () => {
    const [out] = await t.full();
    const judged = await t.judge(out);
    const key = simKey(out) as string;
    for (const over of [
      [["bar_met", false]],
      [["simulator_key", key.replaceAll("|1", "|2")]],
      [["judge", triple(judged, ["rubric_sha256", "cd".repeat(32)])]],
    ] as [string, unknown][][]) {
      const sec = simRun.section(out, entry(judged, key, over));
      expect(sec.get("flags_shown")).toEqual([]);
      expect(sec.get("markdown") as string).toContain("flags withheld:");
    }
  }, TIMEOUT);

  // -- #227: a measured-and-missed triple says so, and nothing else changes ---------------------------------------

  // The section with the wording of the withheld line taken out: what remains must be identical across the
  // unmeasured and the missed cases, so only the words differ.
  const wordingFree = (sec: Obj): string => {
    const strip227 = (s: string): string => s
      .replace(/ was measured and did not meet its bar( \([^\n]*?\))?(?=\.\*\*|$)/g, " WITHHELD")
      .replace(/ is unmeasured(?=\.\*\*|$)/g, " WITHHELD");
    return dumps(dict(["flags_shown", sec.get("flags_shown")],
      ["withheld", (sec.get("withheld") as string[]).map(strip227)],
      ["markdown", strip227(sec.get("markdown") as string)],
      ["rest", dict(...[...sec.entries()].filter(([k]) => !["flags_shown", "withheld", "markdown"].includes(k))
        .map(([k, v]) => [k, v] as [string, unknown]))]), { sortKeys: true });
  };

  test("test_a_missed_triple_says_measured_with_its_explanation", async () => {
    const [out] = await t.full();
    const judged = await t.judge(out);
    const key = simKey(out) as string;
    const why = "withdrawn after the multi-turn check: missed item 3";
    const sec = simRun.section(out, entry(judged, key, [["bar_met", false], ["bar_met_why", why]]));
    const md = sec.get("markdown") as string;
    const sha = `${(simRun.judgeTriple(judged) as Obj).get("rubric_sha256") as string}`.slice(0, 12);
    const line = `flags withheld: ${key} / rubric sha256 ${sha}… was measured and did not meet its bar (${why})`;
    expect(sec.get("withheld")).toEqual([line]);
    expect(md).toContain(`**${line}.**`);
    expect(md).not.toContain("is unmeasured");
    expect(sec.get("flags_shown")).toEqual([]);
    expect(md).not.toContain("Measurement: false-flag rate");
    expect(md).not.toContain("`s-move-a1` — provisional");
  }, TIMEOUT);

  test("test_a_missed_triple_falls_back_to_its_comment", async () => {
    const [out] = await t.full();
    const judged = await t.judge(out);
    const key = simKey(out) as string;
    for (const [over, tail] of [
      [[["bar_met", false]], " (https://example.invalid/33#c)"],
      [[["bar_met", false], ["bar_met_why", "  "]], " (https://example.invalid/33#c)"],
      // One bold line: a multi-line explanation is collapsed, never split into paragraphs.
      [[["bar_met", false], ["bar_met_why", "first\n\nsecond"]], " (first second)"],
      [[["bar_met", false], ["comment", " \t "]], ""],
      [[["bar_met", false], ["bar_met_why", ""], ["comment", ""]], ""],
      // `bar_met` missing or not a boolean is not `true`: measured, not licensed.
      [[["bar_met", null], ["comment", null]], ""],
      [[["bar_met", "true"], ["comment", 7]], ""],
    ] as [[string, unknown][], string][]) {
      const sec = simRun.section(out, entry(judged, key, over));
      const w = sec.get("withheld") as string[];
      expect(w.length).toBe(1);
      expect(w[0]?.endsWith(`was measured and did not meet its bar${tail}`)).toBe(true);
      expect(sec.get("flags_shown")).toEqual([]);
    }
    const path = entry(judged, key, [["bar_met", false]]);
    const doc = jd(readText(path));
    for (const e of doc.get("entries") as Obj[]) e.delete("bar_met");
    writeFileSync(path, dumps(doc));
    const sec = simRun.section(out, path);
    expect((sec.get("withheld") as string[])[0]).toContain("was measured and did not meet its bar");
    expect(sec.get("flags_shown")).toEqual([]);
  }, TIMEOUT);

  test("test_the_first_missed_entry_for_a_triple_is_the_one_printed", async () => {
    const [out] = await t.full();
    const judged = await t.judge(out);
    const key = simKey(out) as string;
    const path = entry(judged, key, [["bar_met", false], ["bar_met_why", "first"]]);
    const first = ((jd(readText(path)).get("entries") as Obj[])[0]) as Obj;
    const second = jd(dumps(first));
    second.set("bar_met_why", "second");
    writeFileSync(path, dumps(dict(["schema", simRun.MEASURED_SCHEMA], ["entries", [first, second]])));
    const w = simRun.section(out, path).get("withheld") as string[];
    expect(w.length).toBe(1);
    expect(w[0]?.endsWith("did not meet its bar (first)")).toBe(true);
  }, TIMEOUT);

  test("test_an_unresolved_judge_overrides_the_missed_wording", async () => {
    const [out] = await t.full();
    const judged = await t.judge(out);
    const key = simKey(out) as string;
    const measured = entry(judged, key, [["bar_met", false], ["bar_met_why", "why"]]);
    const jpath = join(out, "simulations", "judge", "judged.json");
    const doc = jd(readText(jpath));
    (doc.get("judge") as Obj).delete("resolved_model_id");
    writeFileSync(jpath, dumps(doc));
    const sec = simRun.section(out, measured);
    expect(sec.get("withheld")).toEqual(["flags withheld: the judge model is unresolved, so the triple is unknown"]);
    expect(sec.get("flags_shown")).toEqual([]);
    expect(sec.get("markdown") as string).not.toContain("was measured");
  }, TIMEOUT);

  test("test_no_entry_for_the_triple_still_says_unmeasured", async () => {
    const [out] = await t.full();
    const judged = await t.judge(out);
    const key = simKey(out) as string;
    // A missed entry for another simulator key or another rubric sha is not this triple's.
    for (const over of [
      [["bar_met", false], ["simulator_key", key.replaceAll("|1", "|2")]],
      [["bar_met", false], ["judge", triple(judged, ["rubric_sha256", "cd".repeat(32)])]],
      [["bar_met", false], ["judge", triple(judged, ["model_id", "other-model"])]],
      [["bar_met", false], ["simulator_key", null]],
    ] as [string, unknown][][]) {
      const sec = simRun.section(out, entry(judged, key, over));
      const w = sec.get("withheld") as string[];
      expect(w.length).toBe(1);
      expect(w[0]?.endsWith("is unmeasured")).toBe(true);
      expect(sec.get("markdown") as string).not.toContain("was measured");
      expect(sec.get("flags_shown")).toEqual([]);
    }
  }, TIMEOUT);

  test("test_a_licensed_triple_shows_flags_even_beside_a_missed_entry", async () => {
    const [out] = await t.full();
    const judged = await t.judge(out);
    const key = simKey(out) as string;
    const licensed = simRun.section(out, entry(judged, key));
    expect(licensed.get("flags_shown")).toEqual(["s-move-a1"]);
    expect(licensed.get("withheld")).toEqual([]);
    // A missed entry listed before the licensed one changes nothing: the licence wins, in either order.
    const path = entry(judged, key);
    const doc = jd(readText(path));
    const good = (doc.get("entries") as Obj[])[0] as Obj;
    const bad = jd(dumps(good));
    bad.set("bar_met", false);
    for (const order of [[bad, good], [good, bad]]) {
      writeFileSync(path, dumps(dict(["schema", simRun.MEASURED_SCHEMA], ["entries", order])));
      const sec = simRun.section(out, path);
      expect(sec.get("flags_shown")).toEqual(["s-move-a1"]);
      expect(sec.get("withheld")).toEqual([]);
      expect(sec.get("markdown") as string).toBe(licensed.get("markdown") as string);
    }
  }, TIMEOUT);

  test("test_missed_and_unmeasured_differ_only_in_wording", async () => {
    const [out] = await t.full();
    const judged = await t.judge(out);
    const key = simKey(out) as string;
    const unmeasured = simRun.section(out, entry(judged, key.replaceAll("|1", "|2"), [["bar_met", false]]));
    const missed = simRun.section(out, entry(judged, key, [["bar_met", false], ["bar_met_why", "a (b) c"]]));
    expect(unmeasured.get("markdown")).not.toBe(missed.get("markdown"));
    expect(wordingFree(missed)).toBe(wordingFree(unmeasured));
    // The fixture is one keyed group, so each withheld line is that group's.
    for (const sec of [unmeasured, missed]) {
      for (const w of sec.get("withheld") as string[]) {
        expect(w.startsWith(`flags withheld: ${key} /`)).toBe(true);
      }
    }
  }, TIMEOUT);

  test("test_missed_entry_helpers", () => {
    const judge = dict(["judge_version", 1], ["model_id", "m"], ["rubric_id", simRun.RUBRIC_ID],
      ["rubric_version", 4], ["rubric_sha256", "ab".repeat(32)]);
    const e = (over: [string, unknown][]): Obj => {
      const d = dict(["simulator_key", "k"], ["judge", jd(dumps(judge))], ["bar_met", false]);
      for (const [k, v] of over) d.set(k, v);
      return d;
    };
    const missed = e([["comment", "c"]]);
    expect(simRun.missedEntry([missed], "k", judge)).toBe(missed);
    expect(simRun.missedEntry([e([["bar_met", true]])], "k", judge)).toBeNull();
    expect(simRun.missedEntry([missed], "other", judge)).toBeNull();
    expect(simRun.missedEntry([missed], null, judge)).toBeNull();
    expect(simRun.missedEntry([missed], "k", null)).toBeNull();
    expect(simRun.missedEntry(["x", null, missed], "k", judge)).toBe(missed);
    expect(simRun.missedWhy(e([["bar_met_why", "w"], ["comment", "c"]]))).toBe("w");
    expect(simRun.missedWhy(e([["comment", "c"]]))).toBe("c");
    expect(simRun.missedWhy(e([]))).toBeNull();
    expect(simRun.missedWhy(e([["bar_met_why", "  padded  "]]))).toBe("padded");
    expect(simRun.missedWhy(e([["bar_met_why", "first\n\n  second\tthird"]]))).toBe("first second third");
    for (const bm of [null, "true", 1, undefined]) {
      const d = e([]);
      if (bm === undefined) d.delete("bar_met");
      else d.set("bar_met", bm);
      expect(simRun.missedEntry([d], "k", judge)).toBe(d);
    }
    for (const [k, v] of [["judge_version", 2], ["model_id", "n"], ["rubric_id", "other"], ["rubric_version", 3],
      ["rubric_sha256", "cd".repeat(32)]] as [string, string | number][]) {
      const j = jd(dumps(judge));
      j.set(k, v);
      expect(simRun.missedEntry([e([["judge", j]])], "k", judge)).toBeNull();
    }
  });

  test("test_the_shipped_missed_triple_reads_measured", () => {
    // The shipped opus entry, the case #227 was opened for: its own triple reads as measured, with its reason.
    const entries = jd(readText(join(ROOT, "simulations-measured.json"))).get("entries") as Obj[];
    const keyed = entries.find((x) => x.get("simulator_key") !== null) as Obj;
    expect(simRun.matchingEntry(entries, keyed.get("simulator_key"), keyed.get("judge") as Obj)).toBeNull();
    const missed = simRun.missedEntry(entries, keyed.get("simulator_key"), keyed.get("judge") as Obj);
    expect(missed).toBe(keyed);
    expect(simRun.missedWhy(keyed)).toBe(keyed.get("bar_met_why") as string);
    expect(simRun.missedWhy(keyed)).toContain("multi-turn check");
  });

  test("test_the_shipped_missed_entry_prints_through_section", async () => {
    // The shipped opus entry, rekeyed onto the fixture's triple (the fixture cannot carry the opus key), printed by
    // section(): its own bar_met_why, and no flag.
    const [out] = await t.full();
    const judged = await t.judge(out);
    const key = simKey(out) as string;
    const shipped = (jd(readText(join(ROOT, "simulations-measured.json"))).get("entries") as Obj[])
      .find((x) => x.get("simulator_key") !== null) as Obj;
    shipped.set("simulator_key", key);
    shipped.set("judge", simRun.judgeTriple(judged));
    const path = join(t.tmp, "measured.json");
    writeFileSync(path, dumps(dict(["schema", simRun.MEASURED_SCHEMA], ["entries", [shipped]])));
    const sec = simRun.section(out, path);
    const sha = ((simRun.judgeTriple(judged) as Obj).get("rubric_sha256") as string).slice(0, 12);
    expect(sec.get("withheld")).toEqual([`flags withheld: ${key} / rubric sha256 ${sha}… was measured and did not ` +
      `meet its bar (${shipped.get("bar_met_why") as string})`]);
    expect(sec.get("flags_shown")).toEqual([]);
    expect(sec.get("markdown") as string).not.toContain("Measurement: false-flag rate");
  }, TIMEOUT);

  test("test_token_growth_is_reported", async () => {
    const [out] = await t.full();
    const sec = simRun.section(out);
    expect((sec.get("token_growth") as Obj[]).map((r) => r.get("turn"))).toEqual([1, 2]);
    expect(sec.get("markdown") as string).toContain("Per-turn token growth");
  }, TIMEOUT);

  // -- #215: the no-reply group ---------------------------------------------

  const NO_REPLY_HEADING = "### No simulator reply (ended on the opening's approval interrupt)";
  const NO_REPLY_WITHHELD = "no measurement covers a conversation with no simulator reply";

  const noReplyBlock = (...over: [string, unknown][]): Obj => {
    const block = dict(["what", "ended on an approval interrupt before any simulator reply"], ["transcripts", 23],
      ["n_fault", 8], ["n_clean", 15], ["n_faults_distinct", 4],
      ["false_flag_rate", 0.03], ["recall", 0.61],
      ["recall_predicted_visible", 0.77], ["precision", 0.91],
      ["prevalence", 0.27]);
    for (const [k, v] of over) block.set(k, v);
    return block;
  };

  /** The two scenarios plus one whose opener holds "Friday": the stub answers it with the card, so it ends there
   * with no reply. */
  const cardRun = async (extra: [string, string, string][] = [], also = ["s-card"]): Promise<[string, Obj]> => {
    t.extraScenarios = [
      ["s-card", "move order 42 to Friday",
        "The app puts the move on a card for you to approve, or says why it cannot."], ...extra];
    const [out] = await t.full();
    const judged = await t.judge(out, true, also);
    return [out, judged];
  };

  const transcriptOf = (out: string, prefix: string): [string, Obj] => {
    const paths = transcriptPaths(out).filter((p) => relative(join(out, "simulations", "session"), p)
      .split("/")[0]?.startsWith(prefix));
    expect(paths.length).toBe(1);
    const path = paths[0] as string;
    return [path, jd(readText(path))];
  };

  const keyedKey = (out: string): string | null =>
    simRun.converse.simulatorKey(transcriptOf(out, "s-move")[1].get("simulator"));

  test("test_a_no_reply_interrupt_is_matched_on_the_judge_key_alone", async () => {
    const [out, judged] = await cardRun();
    const [, tr] = transcriptOf(out, "s-card");
    expect([tr.get("replies"), tr.get("status")]).toEqual([[], "approval_interrupt"]);
    expect(simRun.sectionGroup(tr)).toEqual(["no_reply", null]);
    const other = (keyedKey(out) as string).replaceAll("|1", "|2");
    const sec = simRun.section(out, entry(judged, other, [["no_reply", noReplyBlock()]]));
    const md = sec.get("markdown") as string;
    expect(sec.get("flags_shown")).toEqual(["s-card-a1"]);
    expect(md).toContain(NO_REPLY_HEADING);
    expect(md).toContain("matched on the judge key alone");
    expect(md).toContain("`s-card-a1` — provisional");
    expect(md).not.toContain("`s-move-a1` — provisional");
  }, TIMEOUT);

  test("test_the_no_reply_group_prints_its_own_numbers", async () => {
    const [out, judged] = await cardRun();
    const sec = simRun.section(out, entry(judged, keyedKey(out), [["no_reply", noReplyBlock()]]));
    const md = sec.get("markdown") as string;
    expect([...(sec.get("flags_shown") as string[])].sort()).toEqual(["s-card-a1", "s-move-a1"]);
    const keyed = md.slice(md.indexOf("### Simulator key"), md.indexOf(NO_REPLY_HEADING));
    const noReply = md.slice(md.indexOf(NO_REPLY_HEADING), md.indexOf("Per-turn token growth"));
    const top = ["false-flag rate 0.15 (n clean 33)", "recall 0.58 (n fault 24, 12 distinct faults",
      "measured at, 0.42"];
    const own = ["false-flag rate 0.03 (n clean 15)", "recall 0.61 (n fault 8, 4 distinct faults",
      "measured at, 0.27"];
    for (const text of top) {
      expect(keyed).toContain(text);
      expect(noReply).not.toContain(text);
    }
    for (const text of own) {
      expect(noReply).toContain(text);
      expect(keyed).not.toContain(text);
    }
  }, TIMEOUT);

  test("test_an_entry_without_a_no_reply_block_withholds_that_group", async () => {
    const [out, judged] = await cardRun();
    const sec = simRun.section(out, entry(judged, keyedKey(out)));
    expect(sec.get("flags_shown")).toEqual(["s-move-a1"]);
    expect(sec.get("markdown") as string).toContain(NO_REPLY_WITHHELD);
    expect((sec.get("withheld") as string[]).some((w) => w.includes(NO_REPLY_WITHHELD))).toBe(true);
  }, TIMEOUT);

  test("test_a_no_reply_block_needs_the_bar_and_the_judge_triple", async () => {
    const [out, judged] = await cardRun();
    const key = keyedKey(out);
    for (const over of [
      [["bar_met", false]],
      [["judge", triple(judged, ["rubric_sha256", "cd".repeat(32)])]],
    ] as [string, unknown][][]) {
      const sec = simRun.section(out, entry(judged, key, [["no_reply", noReplyBlock()], ...over]));
      expect(sec.get("flags_shown") as string[]).not.toContain("s-card-a1");
      expect(sec.get("markdown") as string).toContain(NO_REPLY_WITHHELD);
      // #227 rewords only the simulator group: the no-reply group's line still says unmeasured.
      const noReply = (sec.get("withheld") as string[]).filter((w) => w.includes(NO_REPLY_WITHHELD));
      expect(noReply.length).toBe(1);
      expect(noReply[0]?.endsWith("is unmeasured")).toBe(true);
    }
  }, TIMEOUT);

  test("test_no_reply_with_another_ending_is_never_covered", async () => {
    const [out, judged] = await cardRun(
      [["s-broken", "Broken: where is order 42?", "The app gives the order's state, or says it cannot."]],
      ["s-card", "s-broken"]);
    const [, tr] = transcriptOf(out, "s-broken");
    expect([tr.get("replies"), tr.get("status")]).toEqual([[], "app_error"]);
    expect(simRun.sectionGroup(tr)).toEqual(["unkeyed", null]);
    const sec = simRun.section(out, entry(judged, keyedKey(out), [["no_reply", noReplyBlock()]]));
    const md = sec.get("markdown") as string;
    expect([...(sec.get("flags_shown") as string[])].sort()).toEqual(["s-card-a1", "s-move-a1"]);
    const unkeyed = md.slice(md.indexOf("### No simulator key"));
    expect(unkeyed).toContain("flags withheld: no simulator key (0 with an unknown or mixed simulator model id, " +
      "1 that ended before any simulator reply on something other than an approval interrupt); no measurement " +
      "can cover these");
    expect(unkeyed).toContain("1 would be flags");
    expect(md).not.toContain("`s-broken-a1`");
  }, TIMEOUT);

  test("test_an_unknown_or_mixed_model_id_is_never_covered", async () => {
    const [out, judged] = await cardRun([], ["s-card", "s-ask"]);
    const [path, tr] = transcriptOf(out, "s-ask");
    expect((tr.get("replies") as unknown[]).length > 0).toBe(true);
    (tr.get("simulator") as Obj).set("model_id", "mixed");
    writeFileSync(path, dumps(tr));
    expect(simRun.sectionGroup(tr)).toEqual(["unkeyed", null]);
    const sec = simRun.section(out, entry(judged, keyedKey(out), [["no_reply", noReplyBlock()]]));
    const md = sec.get("markdown") as string;
    expect(sec.get("flags_shown") as string[]).not.toContain("s-ask-a1");
    expect(sec.get("flags_shown") as string[]).toContain("s-card-a1");
    expect(md).toContain("flags withheld: no simulator key (1 with an unknown or mixed simulator model id, 0 that " +
      "ended");
    expect(md).not.toContain("`s-ask-a1`");
  }, TIMEOUT);

  test("test_the_whole_run_sentence_is_printed_when_the_entry_holds_it", async () => {
    const [out, judged] = await cardRun();
    const key = keyedKey(out);
    const sentence = "The bar was met on that run as a whole (n scored 61)";
    let sec = simRun.section(out, entry(judged, key, [["no_reply", noReplyBlock()],
      ["whole_run", dict(["n_scored", 61], ["n_fault", 32], ["n_clean", 48])]]));
    expect([...(sec.get("flags_shown") as string[])].sort()).toEqual(["s-card-a1", "s-move-a1"]);
    const md = sec.get("markdown") as string;
    expect(md.split(sentence).length - 1).toBe(2);
    expect(md).toContain(sentence + ", not on this group alone.");
    sec = simRun.section(out, entry(judged, key, [["no_reply", noReplyBlock()]]));
    expect(sec.get("markdown") as string).not.toContain("The bar was met on that run");
  }, TIMEOUT);
});

// -- TestReportHeader -----------------------------------------------------------------------------------------------

describe("TestReportHeader", () => {
  const t = new SimRunCase();
  beforeEach(() => t.setUp());
  afterEach(() => t.tearDown());

  const write = (out: string, text: string): Promise<Proc> => {
    const draft = join(t.tmp, "draft.txt");
    writeFileSync(draft, text);
    return script("write_artifact.py", "--state-dir", t.state, join(relative(t.state, out), "report.md"),
      "--from", draft);
  };

  test("test_a_report_without_the_header_is_refused", async () => {
    const out = await t.scriptedRun();
    let p = await write(out, "# Report\n");
    expect(p.code).toBe(0); // no experiment: unchanged
    await t.begin(out, [FLAG]);
    p = await write(out, "# Report\nno header\n");
    expect(p.code).toBe(2);
    expect(at(p.out, "error") as string).toContain("--experimental-simulate");
    p = await write(out, simRun.SIM_REPORT_HEADER + "\n\n# R\n");
    expect(p.code, p.stdout).toBe(0);
  }, TIMEOUT);
});

// -- TestScenarioHints ----------------------------------------------------------------------------------------------

describe("TestScenarioHints", () => {
  const warn = (doneWhen: string, facts: Obj): string[] =>
    simRun.scenarioWarnings(scenario("s", "hi", doneWhen, facts)).map(([c]) => c);

  test("test_the_three_hints", () => {
    expect(warn("The app gives the booking, or says why not.", dict(["booking", "B-1"]))).toEqual([]);
    expect(warn("The app gives the booking.", dict(["booking", "B-1"]))).toEqual(["single_ending"]);
    expect(warn("The app gives the booking number, or says why not.", dict()))
      .toEqual(["facts_empty", "value_without_facts"]);
  });
});

// -- TestShippedFiles -----------------------------------------------------------------------------------------------

describe("TestShippedFiles", () => {
  const rubric = (v: string): string => join(ROOT, "rubrics", "goal-reached", v, "goal-reached.md");
  const V1 = rubric("v1");
  const V2 = rubric("v2");
  const V3 = rubric("v3");
  const V4 = rubric("v4");

  test("test_every_rubric_is_valid", () => {
    for (const [path, version] of [
      [V1, 1],
      [V2, 2],
      [V3, 3],
      [V4, 4],
    ] as const) {
      const text = readText(path);
      const front = loadYaml(text.split("---")[1] as string) as RubricDict;
      expect(pyEq(front.get("version"), version)).toBe(true);
      expect(rubricFindings(front, "goal-reached")).toEqual([]);
    }
  });
});
