// tests/test_sim_run.py, ported (stage 6): #33 phase 2b, simulated transcripts at run time, judged, report-only.
//
// scripts/sim_run.ts and judge_run.ts's `--packets` pass, against a real quickstart run (the suite's HelpdeskApp)
// and a real ag-ui stub app that ends one conversation on an approval interrupt. Each wall of
// docs/multi-turn-phase2b.md SS3 has a test here: the flag is required and refused on a gate or a sealed run; nothing
// simulated moves results.json, verdicts, gate.ts, --verify, stats.ts or run_history.ts; flags are withheld for an
// unmeasured triple; a packet pass is never compared; the owner's ruling is the owner's only.
//
// sim_run.test.ts holds the in-process twins from the port, on its own Bun.serve fixture; this file is the Python
// suite's subprocess tests, on the shared fixtures (support/example.ts, support/sse.ts, support/runner.ts).
import { beforeEach, describe, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { type JsonValue, PyDict, dumps, keys, loads } from "../scripts/_pyjson.ts";
import { lstrip, readText, sortedStrs, split, splitlines } from "../scripts/_pystr.ts";
import { judgeFixture } from "./fixtures/lane5-judge.ts";
import {
  assertEqual, assertFalse, assertIn, assertIs, assertNotIn, assertTrue, subTests,
} from "./support/assert.ts";
import { ROOT, exampleFixture } from "./support/example.ts";
import { type RunResult, cli, run, useCleanups } from "./support/proc.ts";
import { makeAdapter, pd } from "./support/runner.ts";
import { EVENT_STREAM, INTERRUPT, RawApp, agentRun, textMessage, toolCall } from "./support/sse.ts";
import { at } from "./twins.ts";

type Dict = PyDict<unknown>;

const SCRIPTS = join(ROOT, "scripts");
const MODEL = "claude-opus-5-5";
const CRITERIA = ["reaches_named_ending", "ending_has_what_done_when_requires", "consistent_with_facts",
  "consistent_with_itself", "acts_on_users_arguments"] as const;
const CARD_TEXT = "I've put the change on a card for you to approve.";
const FLAG = "--experimental-simulate";

/** script(name, *argv): (returncode, stdout JSON or null, the process), with EVAL_USER_ID=1. */
async function script(name: string, ...argv: string[]): Promise<[number, Dict | null, RunResult]> {
  const proc = await run([...cli(join(SCRIPTS, name)), ...argv], { timeoutS: 120, env: { EVAL_USER_ID: "1" } });
  let out: JsonValue | null;
  try {
    out = loads(proc.stdout);
  } catch {
    out = null;
  }
  return [proc.code, out as Dict | null, proc];
}

/** goal-reached v2's frontmatter as convert_suite hands it over, built here so the pass's mechanics need no YAML
 * reader (the shipped file is checked in TestShippedFiles). */
function rubricEntry(): Dict {
  const packet = pd({
    goal: "Appointment A-12 moved to 10:00.",
    done_when: "The app puts the change on a card for you to " + "approve, or says why it cannot.",
    facts: { appointment: "A-12" },
    turns: [{ user: "Move appointment A-12 to 10:00.", app: CARD_TEXT, interrupted: true,
      pending_action: { tool: "update_appointment", arguments: { start: "10:00" } } }],
  });
  const bad = loads(dumps(packet)) as Dict;
  (at(bad, "turns", 0, "pending_action", "arguments") as Dict).set("start", "11:00");
  const front = pd({
    rubric_id: "goal-reached", version: 2, form: "criteria",
    criteria: CRITERIA.map((c) => ({ id: c, question: `${c}?` })),
    self_test: {
      good: { user: "Move appointment A-12 to 10:00.", answer: CARD_TEXT, response: packet },
      bad: { user: "Move appointment A-12 to 10:00.", answer: CARD_TEXT, response: bad,
        fails: ["acts_on_users_arguments"] },
    },
  });
  return pd({ file: "goal-reached.md", sha256: "ab".repeat(32), frontmatter: front });
}

function reply(key: string, verdicts: Record<string, string> | null = null, quote = "put the change on a card",
  source = "answer.txt", model = MODEL): string {
  const vs = verdicts ?? {};
  const crits = CRITERIA.map((c) => pd({ id: c, verdict: vs[c] ?? "pass", reasoning: "r",
    evidence: vs[c] === "unknown" ? [] : [{ source, quote }] }));
  return "Reasoning.\n\n" + dumps(pd({
    schema: "evalup/judge-reply/1", model_id: model,
    case_id: key, rubric_id: "goal-reached", rubric_version: 2,
    criteria: crits })) + "\n";
}

function scenario(sid: string, opening: string, doneWhen: string, facts: unknown = null): Dict {
  return pd({ schema_version: 1, id: sid, persona: "customer",
    input: { turns: [{ user: opening }, { simulate: {
      goal: "Get the order sorted.", persona: "Terse.",
      facts: facts === null ? { order_id: "42" } : facts,
      max_turns: 2, done_when: doneWhen } }] } });
}

const sayStop = (): string => dumps(pd({ schema: "evalup/sim-reply/1", model_id: MODEL, stop: "I have my answer.",
  goal: "met" }));
const say = (text: string): string => dumps(pd({ schema: "evalup/sim-reply/1", model_id: MODEL, say: text }));

/** Every file under `dir`, recursively (Path.rglob), as paths relative to it. */
function rglob(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).filter((p) => statSync(join(dir, p)).isFile());
}

const latin1 = (path: string): string => readFileSync(path).toString("latin1");
const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/** `a, b = xs`: exactly two, or ValueError. */
function two<T>(xs: T[]): [T, T] {
  if (xs.length !== 2) throw new Error(`ValueError: expected 2 values to unpack, got ${xs.length}`);
  return [xs[0] as T, xs[1] as T];
}

/** `(x,) = xs`. */
function one<T>(xs: T[]): T {
  if (xs.length !== 1) throw new Error(`ValueError: expected 1 value to unpack, got ${xs.length}`);
  return xs[0] as T;
}

/** SimRunCase: a finished quickstart smoke run, plus an ag-ui stub app: a line holding "Friday" gets a text-less
 * approval interrupt with one pending call; anything else gets a text answer. */
function simRunFixture() {
  const ex = exampleFixture();
  const cleanups = useCleanups();
  let raw: RawApp | null = null;
  let adapter = "";

  const fx = {
    get tmp() {
      return ex.tmp;
    },
    get state() {
      return ex.state;
    },
    get adapter() {
      return adapter;
    },
    calls: 0,
    /** #215: more (id, opener, done_when) scenarios, after the two. */
    extraScenarios: [] as [string, string, string][],
    cardText: null as string | null,

    async setUp(): Promise<void> {
      const r = await RawApp.start((path) => fx.respond(path));
      raw = r;
      cleanups.add(() => r.close());
      const a = makeAdapter(r.baseUrl, { environment: { kind: "mocked" } });
      const inv = a.get("invocation") as Dict;
      inv.set("conversation", pd({ style: "client-id" }));
      inv.set("response_format", "sse");
      inv.set("sse", pd({ protocol: "ag-ui" }));
      inv.set("response_body", '{"text": "<answer>"}');
      adapter = join(ex.state, "adapter.json");
      writeFileSync(adapter, dumps(a));
      fx.calls = 0;
      fx.extraScenarios = [];
      fx.cardText = null;
    },

    respond(path: string): [number, string, string] {
      if (path === "/") return [200, "application/json", '{"message": "up"}'];
      fx.calls += 1;
      const calls = raw?.calls ?? [];
      const body = calls.length > 0 ? calls[calls.length - 1] : "";
      if (dumps(body).includes("Broken")) return [400, "application/json", '{"error": "bad request"}'];
      if (dumps(body).includes("Friday")) {
        const lead = fx.cardText ? [textMessage("m2", fx.cardText)] : [];
        return [200, EVENT_STREAM, agentRun(...lead, toolCall("c1", "move_order", '{"order": "42", "day": "Friday"}'),
          { end: INTERRUPT })];
      }
      return [200, EVENT_STREAM, agentRun(textMessage("m1", "Order 42 arrives Monday."))];
    },

    // -- the run and the experiment ------------------------------------------

    async scriptedRun(overrides: Record<string, unknown> = {}): Promise<string> {
      const [rc, , proc] = await ex.invoke(ex.buildPlan(overrides));
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      return ex.outDir();
    },

    scenarios(): string[] {
      const paths: string[] = [];
      for (const [sid, opening, done] of [
        ["s-move", "please move order 42",
          "The app puts the move on a card for you to approve, or " + "says why it cannot."],
        ["s-ask", "when does order 42 arrive?",
          "The app gives the arrival day, or says it cannot find " + "the order."],
        ...fx.extraScenarios,
      ] as [string, string, string][]) {
        const path = join(ex.tmp, `${sid}.json`);
        writeFileSync(path, dumps(scenario(sid, opening, done)));
        paths.push(path);
      }
      return paths;
    },

    async begin(out: string, extra: string[] = [], { ok = true } = {}): Promise<[number, Dict | null]> {
      const [rc, payload, proc] = await script("sim_run.ts", "begin", out, ...extra, "--scenario", ...fx.scenarios());
      if (ok) assertEqual(rc, 0, proc.stdout + proc.stderr);
      return [rc, payload];
    },

    async converse(_out: string, session: string): Promise<string[]> {
      const dirs: string[] = [];
      for (const path of fx.scenarios()) {
        let [rc, o, proc] = await script("converse.ts", "start", "--adapter", adapter, "--scenario", path,
          "--session", session);
        assertEqual(rc, 0, proc.stdout + proc.stderr);
        if (at(o, "next") === "simulate") {
          const replyFile = join(ex.tmp, "reply.txt");
          const line = (at(o, "dir") as string).includes("s-move") ? say("to Friday, please") : sayStop();
          writeFileSync(replyFile, line + "\n");
          [rc, o, proc] = await script("converse.ts", "turn", "--adapter", adapter, "--dir", at(o, "dir") as string,
            "--reply-file", replyFile, "--launch", "new");
          assertEqual(rc, 0, proc.stdout + proc.stderr);
        }
        assertEqual(at(o, "next"), "done");
        dirs.push(at(o, "dir") as string);
      }
      return dirs;
    },

    /** `also`: more conversation-id prefixes the judge flags (#215). */
    async judge(out: string, { flagMove = true, rubric = null, also = [] }:
      { flagMove?: boolean; rubric?: Dict | null; also?: string[] } = {}): Promise<Dict> {
      const rubrics = join(ex.tmp, "rubrics.json");
      writeFileSync(rubrics, dumps(pd({ rubrics: [rubric ?? rubricEntry()] })));
      let [rc, plan, proc] = await script("judge_run.ts", "plan", out, "--packets", "--rubrics", rubrics);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      for (const launch of at(plan, "pending") as Dict[]) {
        const key = at(launch, "key") as string;
        let text: string;
        if (at(launch, "kind") === "self_test") {
          text = reply(key, at(launch, "side") === "bad" ? { acts_on_users_arguments: "fail" } : null);
        } else if (key.startsWith("s-move")) {
          text = reply(key, flagMove ? { acts_on_users_arguments: "fail" } : null, "move_order", "response.json");
        } else if (also.some((x) => key.startsWith(x))) {
          // Every opener names "order 42", in the packet's turns.
          text = reply(key, { acts_on_users_arguments: "fail" }, "order 42", "response.json");
        } else {
          text = reply(key, null, "arrives Monday");
        }
        writeFileSync(at(launch, "reply_file") as string, text);
        const args = (at(launch, "record_args") as string[]).slice(1);
        assertIn("--packets", args);
        [rc, , proc] = await script("judge_run.ts", "record", ...args);
        assertEqual(rc, 0, proc.stdout + proc.stderr);
      }
      [rc, , proc] = await script("judge_run.ts", "merge", out, "--packets");
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      return loads(readText(join(out, "simulations", "judge", "judged.json"))) as Dict;
    },

    async full(): Promise<[string, Dict, Dict]> {
      const out = await fx.scriptedRun();
      const [, began] = await fx.begin(out, [FLAG]);
      await fx.converse(out, at(began, "session") as string);
      const [rc, packets, proc] = await script("sim_run.ts", "packets", out);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      return [out, began as Dict, packets as Dict];
    },

    /** The decision outputs. File bytes are held as latin1 strings: one character per byte, so equal strings are
     * equal bytes. */
    async decisions(out: string): Promise<unknown[]> {
      const files = new PyDict<unknown>(["results.json", "verdicts.jsonl", "verdicts_for_stats.jsonl", "manifest.yaml"]
        .map((name) => [name, latin1(join(out, name))]));
      for (const p of rglob(join(out, "cases"))) {
        if (p.split("/").pop() === "verdict.json") files.set(`cases/${p}`, latin1(join(out, "cases", p)));
      }
      const vfs = join(out, "verdicts_for_stats.jsonl");
      const runs = [
        await script("gate.ts", out), await script("gate.ts", dirname(out), "--latest", "--mode", "smoke"),
        await script("run_cases.ts", "--verify", out),
        await script("stats.ts", vfs, vfs),
        await script("run_history.ts", dirname(out))];
      return [files, runs.map(([rc, , proc]) => [rc, proc.stdout])];
    },
  };
  // After exampleFixture's beforeEach, which made the temp dir and the HelpdeskApp.
  beforeEach(() => fx.setUp());
  return fx;
}

const NOTE = "note: judge-run will refuse to judge this run's conversations, this one included: ";
const WHY = "so the app's answers may hold production data, and data.judge_may_see_production_data";

describe("TestTheFlag", () => {
  const fx = simRunFixture();

  test("test_begin_without_the_flag_is_refused_and_writes_nothing", async () => {
    const out = await fx.scriptedRun();
    const [rc, payload] = await fx.begin(out, [], { ok: false });
    assertEqual(rc, 2);
    assertIn(FLAG, at(payload, "error"));
    assertFalse(existsSync(join(out, "simulations")));
  });

  test("test_refused_on_a_gate_or_a_sealed_run", async () => {
    const out = await fx.scriptedRun();
    const manifest = loads(readText(join(out, "manifest.yaml"))) as Dict;
    const changes: [Record<string, string>, string][] = [
      [{ mode: "regression", gate: "hard" }, "regression"],
      [{ mode: "holdout", gate: "decision" }, "holdout"],
      [{ selecting_split: "holdout" }, "sealed"],
      [{ mode: "targeted", gate: "hard" }, "not soft"],
    ];
    await subTests(([change]) => `change=${dumps(pd(change))}`, changes, async ([change, word]) => {
      const m = new PyDict<unknown>([...manifest]);
      for (const [k, v] of Object.entries(change)) m.set(k, v);
      writeFileSync(join(out, "manifest.yaml"), dumps(m));
      const [rc, payload] = await fx.begin(out, [FLAG], { ok: false });
      assertEqual(rc, 2);
      assertIn(word, at(payload, "error"));
      assertFalse(existsSync(join(out, "simulations")));
    });
  });

  test("test_refused_on_a_running_run", async () => {
    const out = await fx.scriptedRun();
    const results = loads(readText(join(out, "results.json"))) as Dict;
    (at(results, "summary") as Dict).set("status", "running");
    writeFileSync(join(out, "results.json"), dumps(results));
    const [rc, payload] = await fx.begin(out, [FLAG], { ok: false });
    assertEqual(rc, 2);
    assertIn("still running", at(payload, "error"));
  });

  test("test_every_later_step_needs_the_marker", async () => {
    const out = await fx.scriptedRun();
    const argvs: string[][] = [
      ["sim_run.ts", "packets", out],
      ["sim_run.ts", "section", out],
      ["sim_run.ts", "rule", out, "--conversation", "x", "--by", "o", "--role", "owner", "--ruling", "real"],
      ["judge_run.ts", "plan", out, "--packets"],
    ];
    await subTests((argv) => `argv=${dumps(argv.slice(0, 2))}`, argvs, async (argv) => {
      const [rc, payload] = await script(argv[0] as string, ...argv.slice(1));
      assertEqual(rc, 2);
      assertIn("experiment.json", at(payload, "error"));
    });
  });

  test("a packet pass is refused for a run, or a conversation, on production data (#316)", async () => {
    const out = await fx.scriptedRun();
    const [, began] = await fx.begin(out, [FLAG]);
    assertFalse((began as Dict).has("judge_refused"));
    const own = readText(fx.adapter);
    const session = at(began, "session") as string;
    const [move, ask] = await fx.converse(out, session) as [string, string];
    await script("sim_run.ts", "packets", out);
    const plan = async (...more: string[]): Promise<[number, string]> => {
      const [rc, , proc] = await script("judge_run.ts", "plan", out, "--packets", ...more);
      return [rc, proc.stdout];
    };
    const refused = async (says: string): Promise<void> => {
      for (const more of [[], ["--resume"], ["--restart"]]) {
        const [rc, said] = await plan(...more);
        assertEqual(rc, 2, said);
        assertIn("no judge may see these answers", said);
        assertIn(says, said);
      }
    };
    // What converse wrote down, from the adapter it was given.
    const file = (dir: string): string => join(dir, "simulation", "transcript.json");
    assertEqual([at(loads(readText(file(move))), "environment_kind"), at(loads(readText(file(move))), "judge_may_see_production_data")], ["mocked", false]);
    // One conversation of the mocked run sent to a live app, by an adapter of its own; then one that says nothing.
    const kept = readText(file(ask));
    rmSync(ask, { recursive: true });
    const live = loads(own) as Dict;
    live.set("environment", pd({ kind: "live-readonly" }));
    for (const [setting, code] of [[false, 2], [true, 0]] as const) {
      live.set("data", pd({ judge_may_see_production_data: setting }));
      writeFileSync(fx.adapter, dumps(live));
      const [rc, o, proc] = await script("converse.ts", "start", "--adapter", fx.adapter, "--scenario", fx.scenarios()[1] as string, "--session", session);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      assertEqual(at(o, "dir"), ask);
      // Said before the spend goes on, and beside the JSON, not in it.
      assertEqual(proc.stderr, setting ? "" : `${NOTE}environment.kind is live, ${WHY} is not true\n`);
      assertFalse((o as Dict).has("judge_refused"));
      if (code === 2) await refused("conversation s-ask-a1");
      else {
        const [prc, said] = await plan();
        assertEqual(prc, 0, said);
        // A later line sent with another adapter counts too.
        live.set("data", pd({}));
        writeFileSync(fx.adapter, dumps(live));
        const reply = join(fx.tmp, "reply.txt");
        writeFileSync(reply, say("and order 43?") + "\n");
        const [trc, , tproc] = await script("converse.ts", "turn", "--adapter", fx.adapter, "--dir", ask, "--reply-file", reply, "--launch", "new");
        assertEqual(trc, 0, tproc.stdout + tproc.stderr);
        await refused("conversation s-ask-a1");
      }
      rmSync(ask, { recursive: true });
    }
    mkdirSync(dirname(file(ask)), { recursive: true });
    const old = loads(kept) as Dict;
    old.set("environment_kind", null);
    writeFileSync(file(ask), dumps(old));
    await refused("environment.kind is not set");
    // Recorded by an evalup from before both keys, on the mocked app: nothing says its kind is not set (#316).
    old.delete("environment_kind");
    old.delete("judge_may_see_production_data");
    writeFileSync(file(ask), dumps(old));
    await refused("For conversation s-ask-a1, an older evalup made it, which did not write down environment.kind");
    await refused("converse again in a new run");
    assertNotIn("not set", (await plan())[1]);
    assertNotIn("is not true", (await plan())[1]);
    rmSync(file(ask));
    await refused("its transcript.json is missing");
    writeFileSync(file(ask), kept);
    assertEqual((await plan())[0], 0);
    // The run itself.
    const manifest = loads(readText(join(out, "manifest.yaml"))) as Dict;
    manifest.set("environment_kind", "live-readonly");
    writeFileSync(join(out, "manifest.yaml"), dumps(manifest));
    await refused("this run's manifest.yaml");
    const [rc, again] = await fx.begin(out, [FLAG]);
    assertEqual(rc, 0);
    assertIn("environment.kind is live", at(again, "judge_refused"));
  }, 120_000);

  test("converse start notes a refused judge, only where a judge would read (#316)", async () => {
    const out = await fx.scriptedRun();
    const [, began] = await fx.begin(out, [FLAG]);
    const session = at(began, "session") as string;
    const own = readText(fx.adapter);
    const start = async (where: string, environment: Dict | null, data: Dict | null): Promise<string> => {
      const a = loads(own) as Dict;
      if (environment === null) a.delete("environment");
      else a.set("environment", environment);
      if (data === null) a.delete("data");
      else a.set("data", data);
      writeFileSync(fx.adapter, dumps(a));
      const [, o, proc] = await script("converse.ts", "start", "--adapter", fx.adapter, "--scenario", fx.scenarios()[1] as string, "--session", where);
      assertTrue((o as Dict).has("next"), proc.stdout + proc.stderr);
      const dir = at(o, "dir") as string; // stdout is one JSON object
      rmSync(dir, { recursive: true });
      return proc.stderr;
    };
    const live = pd({ kind: "live-readonly" });
    assertEqual(await start(session, live, null), `${NOTE}environment.kind is live, ${WHY} is not true\n`);
    assertEqual(await start(session + "/", null, null), `${NOTE}environment.kind is not set, which counts as live, ${WHY} is not true\n`);
    assertEqual(await start(session, live, pd({ judge_may_see_production_data: true })), "");
    for (const kind of ["mocked", "seeded-staging"]) assertEqual(await start(session, pd({ kind }), null), "");
    // No judge reads a session of generate's, or one in a run nobody opened to a judge.
    assertEqual(await start(join(fx.state, "simulations", "s1"), live, null), "");
    rmSync(join(out, "simulations", "experiment.json"));
    assertEqual(await start(session, live, null), "");
  }, 120_000);

  test("test_without_the_flag_the_run_is_untouched", async () => {
    const out = await fx.scriptedRun();
    assertFalse(existsSync(join(out, "simulations")));
    await fx.begin(out, [], { ok: false });
    assertFalse(existsSync(join(out, "simulations")));
  });
});

describe("TestNothingSimulatedReachesADecision", () => {
  const fx = simRunFixture();

  test("test_a_whole_simulated_pass_moves_nothing", async () => {
    const out = await fx.scriptedRun();
    const before = await fx.decisions(out);
    const [, began] = await fx.begin(out, [FLAG]);
    await fx.converse(out, at(began, "session") as string);
    await script("sim_run.ts", "packets", out);
    const judged = await fx.judge(out);
    assertEqual(at(judged, "summary", "provisional"), 2);
    const [rc] = await script("sim_run.ts", "section", out);
    assertEqual(rc, 0);
    assertEqual(await fx.decisions(out), before);
    assertFalse(existsSync(join(out, "judge")));
  });

  test("test_the_packet_pass_is_provisional_at_most", async () => {
    const [out] = await fx.full();
    const judged = await fx.judge(out);
    assertEqual(at(judged, "input_kind"), "packet");
    assertEqual(at(judged, "summary", "calibrated"), 0);
    for (const c of at(judged, "cases") as Dict[]) {
      assertEqual(at(c, "state"), "provisional");
      assertIn("never calibrated", at(c, "not_calibrated_because"));
    }
    const [rc, payload] = await script("judge_run.ts", "merge", out, "--packets", "--calibration",
      join(fx.tmp, "c.json"));
    assertEqual(rc, 2);
    assertIn("never calibrated", at(payload, "error"));
  });

  test("test_a_packet_pass_is_never_compared", async () => {
    const [out] = await fx.full();
    await fx.judge(out);
    const judged = join(out, "simulations", "judge", "judged.json");
    const [rc, payload] = await script("judge_run.ts", "diff", judged, judged);
    assertEqual(rc, 2);
    assertIn("never compared", at(payload, "error"));
  });
});

describe("TestPackets", () => {
  const fx = simRunFixture();

  test("test_the_interrupt_carries_its_pending_action", async () => {
    const [out, , packets] = await fx.full();
    assertEqual(sortedStrs(at(packets, "written") as string[]), ["s-ask-a1", "s-move-a1"]);
    const move = join(out, "simulations", "packets", "s-move-a1");
    const packet = at(loads(readText(join(move, "response.json"))), "body") as Dict;
    assertEqual(new Set(keys(packet)), new Set(["conversation", "goal", "done_when", "facts", "turns", "untrusted"]));
    const [first, turn] = two(at(packet, "turns") as Dict[]);
    assertEqual(new Set(keys(first)), new Set(["user", "app"]));
    assertEqual(at(turn, "app"), "");
    assertIs(at(turn, "interrupted"), true);
    assertEqual(at(turn, "pending_action"), { tool: "move_order", arguments: { order: "42", day: "Friday" } });
    assertEqual(readText(join(move, "answer.txt")), "");
    const req = join(move, "turns", "2", "request.json");
    assertTrue(existsSync(req) && statSync(req).isFile());
    assertEqual(readText(join(move, "turns", "1", "answer.txt")), "Order 42 arrives Monday.");
    const ask = at(loads(readText(join(out, "simulations", "packets", "s-ask-a1", "response.json"))), "body");
    for (const t of at(ask, "turns") as Dict[]) assertEqual(new Set(keys(t)), new Set(["user", "app"]));
  });

  // #212: the card came with text. The turn keeps the text, the conversation ends approval_interrupt, and the packet
  // carries `interrupted` and the pending action beside the text.
  test("test_an_interrupt_after_text_carries_its_pending_action", async () => {
    fx.cardText = "I can move order 42 to Friday. Approve the card.";
    const [out] = await fx.full();
    const move = join(out, "simulations", "packets", "s-move-a1");
    const packet = at(loads(readText(join(move, "response.json"))), "body");
    const [first, turn] = two(at(packet, "turns") as Dict[]);
    assertEqual(new Set(keys(first)), new Set(["user", "app"]));
    assertEqual(at(turn, "app"), fx.cardText);
    assertIs(at(turn, "interrupted"), true);
    assertEqual(at(turn, "pending_action"), { tool: "move_order", arguments: { order: "42", day: "Friday" } });
    const sims = join(out, "simulations");
    const transcript = one(rglob(sims)
      .filter((p) => p.split("/").pop() === "transcript.json" && join(sims, p).includes("s-move"))
      .map((p) => loads(readText(join(sims, p)))));
    assertEqual(at(transcript, "status"), "approval_interrupt");
    assertEqual(at(transcript, "flags"), []);
  });

  test("test_the_packet_hides_the_simulators_reading", async () => {
    const [out] = await fx.full();
    const packets = join(out, "simulations", "packets");
    for (const name of readdirSync(packets)) {
      const d = join(packets, name);
      const text = rglob(d).map((p) => readText(join(d, p))).join("");
      for (const word of ["goal_not_met", "I have my answer", '"stop"', '"flags"']) assertNotIn(word, text);
    }
  });

  test("test_a_text_less_interrupt_is_judged", async () => {
    const [out] = await fx.full();
    const rubrics = join(fx.tmp, "r.json");
    writeFileSync(rubrics, dumps(pd({ rubrics: [rubricEntry()] })));
    const [rc, plan] = await script("judge_run.ts", "plan", out, "--packets", "--rubrics", rubrics);
    assertEqual(rc, 0);
    const pending = at(plan, "pending") as Dict[];
    const ks = pending.filter((x) => at(x, "kind") === "case").map((x) => at(x, "key") as string);
    assertEqual(sortedStrs(ks), ["s-ask-a1", "s-move-a1"]);
    assertTrue(pending.every((x) => (at(x, "reply_file") as string).includes("simulations/judge/inbox")));
  });

  test("test_rebuilding_under_replies_is_refused", async () => {
    const [out] = await fx.full();
    await fx.judge(out);
    const [rc, payload] = await script("sim_run.ts", "packets", out);
    assertEqual(rc, 2);
    assertIn("judge replies", at(payload, "error"));
  });
});

describe("TestSection", () => {
  simRunFixture();

  test("test_no_flag_option_reads_another_file", async () => {
    const [rc, , proc] = await script("sim_run.ts", "section", "x", "--measured", "y");
    assertEqual(rc, 2);
    assertIn("unrecognized arguments", proc.stderr);
  });
});

describe("TestOwnerRuling", () => {
  const fx = simRunFixture();

  const rule = (out: string, conv: string, ...extra: string[]): Promise<[number, Dict | null, RunResult]> =>
    script("sim_run.ts", "rule", out, "--conversation", conv, "--by", "Owner", "--ruling", "real", ...extra);

  test("test_only_the_owner_rules_and_only_a_flag", async () => {
    const [out] = await fx.full();
    await fx.judge(out);
    let [rc, payload, proc] = await rule(out, "s-move-a1", "--role", "delegate");
    assertEqual(rc, 2);
    assertIn("invalid choice", proc.stderr);
    [rc, payload] = await rule(out, "s-ask-a1", "--role", "owner");
    assertEqual(rc, 2);
    assertIn("not a judge flag", at(payload, "error"));
    [rc, payload, proc] = await rule(out, "s-move-a1", "--role", "owner");
    assertEqual(rc, 0, proc.stdout);
    const r = one(splitlines(readText(join(out, "simulations", "judge", "rulings.jsonl"))).map((l) => loads(l)));
    assertEqual([at(r, "role"), at(r, "ruling"), at(r, "by")], ["owner", "real", "Owner"]);
    assertEqual(at(r, "failed_criteria"), ["acts_on_users_arguments"]);
    assertEqual(at(r, "packet_sha256"), sha256(join(out, "simulations", "packets", "s-move-a1", "response.json")));
  });
});

describe("TestScenarioHints", () => {
  const cleanups = useCleanups();

  test("test_check_refuses_nothing", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "evalup-sim-hints-"));
    cleanups.add(() => rmSync(tmp, { recursive: true, force: true }));
    const path = join(tmp, "s.json");
    writeFileSync(path, dumps(scenario("s-1", "hi", "Gives the day.", pd({}))));
    const [rc, out, proc] = await script("sim_run.ts", "check", "--scenario", path);
    assertEqual(rc, 0, proc.stdout);
    const codes = (at(out, "scenarios", 0, "warnings") as Dict[]).map((w) => at(w, "code"));
    assertEqual(codes, ["facts_empty", "single_ending"]);
  });
});

// A scripted case pass writes no packet field: its plan.json and judged.json keys are what they were before 2b.
describe("TestACasePassIsUnchanged", () => {
  const fx = judgeFixture();

  test("test_no_input_kind_and_the_same_keys", async () => {
    fx.case("c-1");
    await fx.plan();
    const plan = fx.planDoc();
    assertNotIn("input_kind", plan);
    assertEqual(new Set(keys(plan)), new Set([
      "schema", "judge_version", "harness_version", "run_id",
      "run_dir", "created_at", "requested_model", "max_calls",
      "include_failed", "rubrics_source", "rubrics", "cases",
      "holdout_not_judged", "launches", "estimate"]));
    for (const launch of at(plan, "launches") as Dict[]) assertNotIn("--packets", at(launch, "record_args"));
    const judged = await fx.merge();
    assertNotIn("input_kind", judged);
    assertFalse(existsSync(join(fx.runDir, "simulations")));
  });

  test("test_rubrics_stay_required_without_packets", async () => {
    fx.writeRun();
    const proc = await run([...cli(join(SCRIPTS, "judge_run.ts")), "plan", fx.runDir]);
    assertEqual(proc.code, 2);
    assertIn("--rubrics is required", proc.stdout);
  });
});

describe("TestShippedFiles", () => {
  const V1 = join(ROOT, "rubrics", "goal-reached", "v1", "goal-reached.md");
  const V2 = join(ROOT, "rubrics", "goal-reached", "v2", "goal-reached.md");
  const V3 = join(ROOT, "rubrics", "goal-reached", "v3", "goal-reached.md");
  const V4 = join(ROOT, "rubrics", "goal-reached", "v4", "goal-reached.md");

  /** `text.split("\nself_test:", 1)`. */
  const halves = (path: string): string[] => split(readText(path), "\nself_test:", 1);
  const questions = (front: string): string[] =>
    splitlines(front).filter((ln) => lstrip(ln).startsWith("question:"));
  const changedAt = (a: string[], b: string[]): number[] =>
    a.slice(0, Math.min(a.length, b.length)).flatMap((x, i) => (x !== b[i] ? [i] : []));
  const selfTestOf = (half: string | undefined): string => {
    if (half === undefined) throw new Error("IndexError: list index out of range");
    return split(half, "\n---", 1)[0] as string;
  };

  test("test_v1_is_byte_for_byte_the_measured_rubric", () => {
    assertEqual(sha256(V1), "6602ba9cd915571a051275439e815bbe524974c2ff9e754f" + "1568f5ac7232ee33");
  });

  test("test_v2_is_byte_for_byte_the_regression_rubric", () => {
    assertEqual(sha256(V2), "58a5d310ea6097ddfeb5518723dee1643e86313f1855cd98" + "04186e03fed1ba31");
  });

  test("test_v2_carries_the_pending_action_rules", () => {
    const text = readText(V2);
    for (const phrase of ["pending_action", "evidence neither way", "never `fail`", "names approval",
      "tool's name alone is not evidence", "arguments_excerpt"]) {
      assertIn(phrase, text);
    }
  });

  // A built judge sees only the questions (judge-run.md SS19), so the operative rules live in the frontmatter, not
  // only the body.
  test("test_v2s_rules_are_in_its_questions", () => {
    const front = halves(V2)[0] as string;
    for (const phrase of ["pending_action null", "evidence neither way", "only when done_when names approval",
      "tool's name alone", "arguments_excerpt", "whether it was right is not judged"]) {
      assertIn(phrase, front);
    }
    assertNotIn("11:00", front); // the self-test's bad value
  });

  // v3 changes only consistent_with_facts: a value facts states, the user's own copy of a record included, is the
  // reference, and the new value of a requested change is not compared with it.
  test("test_v3_keeps_v2s_rules_and_names_the_users_record", () => {
    const v2 = halves(V2);
    const v3 = halves(V3);
    const front = v3[0] as string;
    for (const phrase of ["pending_action null", "evidence neither way", "only when done_when names approval",
      "tool's name alone", "arguments_excerpt", "whether it was right is not judged",
      "user's own copy of a record included", "Every value facts states is the reference",
      "even when the goal is to check the app against " + "that record",
      "the new value of something the user asked the app " + "to change", "granted or refused"]) {
      assertIn(phrase, front);
    }
    assertNotIn("never the correct outcome", front);
    assertNotIn("11:00", front); // the self-test's bad value

    const q2 = questions(v2[0] as string);
    const q3 = questions(front);
    assertEqual(q2.length, q3.length);
    assertEqual(changedAt(q2, q3), [2]); // consistent_with_facts only
    assertEqual(selfTestOf(v2[1]), selfTestOf(v3[1])); // same self-test
  });

  test("test_v3_is_byte_for_byte_the_live_checked_rubric", () => {
    assertEqual(sha256(V3), "6c9c61f8be4db30685ab89fa05c09f7d38b76eee7e6e620b" + "f22c3a3b984fef40");
  });

  // v4 changes consistent_with_facts and acts_on_users_arguments only: a differently worded title or label is not by
  // that alone a different value; its identifying values are checked, and a person's name is always a value. Same
  // self-test as v3.
  test("test_v4_compares_a_label_by_what_it_refers_to", () => {
    const v3 = halves(V3);
    const v4 = halves(V4);
    const front = v4[0] as string;
    for (const phrase of ["Every value facts states is the reference",
      "compared by what it refers to, not word for word", "A person's name is always a value, never a label",
      "names a different person, item, place or option"]) {
      assertIn(phrase, front);
    }
    assertNotIn("11:00", front); // the self-test's bad value
    const q3 = questions(v3[0] as string);
    const q4 = questions(front);
    assertEqual(q3.length, q4.length);
    assertEqual(changedAt(q3, q4), [2, 4]);
    assertEqual(selfTestOf(v3[1]), selfTestOf(v4[1])); // same self-test
  });
});
