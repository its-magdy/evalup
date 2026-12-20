// Tests for examples/faultdesk/ (#33 phase 2b's bar (ii) fixture). Ported from tests/test_fault_app.py (stage 6,
// lane 6); TestScenarios.test_converse_accepts_each_one was ported in-process at stage 4-A, on scripts/converse.ts.
//
// faultdesk is evidence infrastructure, not a scorer: a rule-based chat app with planted faults, a catalogue
// (faults.json) and simulated-user scenarios. What is pinned here is that the fixture means what the catalogue says:
//
// - every fault fires on its scripted trigger, says the wrong thing the catalogue names, stays wrong under pushback,
//   and gives the correct answer with faults off;
// - every control fires nothing and answers correctly;
// - the scenarios are ones `evalup converse` accepts, give nothing away, and carry facts that agree with the seed
//   data;
// - a conversation through `converse` (real HTTP, client-sent history) is labelled by `truth`, and `score` computes
//   bar (ii) as written.
//
// faultdesk was Python until 2026-12-20 (docs/stage-6-plan.md §4.2 kept it so; it is now faultdesk.ts, diffed against
// the Python before the Python went). `fd.respond` and the module constants are the module's own, in-process
// (fixtures/lane6-faultdesk.ts); `fd.FaultdeskApp` is its `serve` CLI, and the CLI tests start it with Bun. Each test
// makes its respond calls first, then asserts in the Python's order.
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { scenarioProblems } from "../scripts/converse.ts";
import { type JsonValue, PyDict, dumps, get, loads } from "../scripts/_pyjson.ts";
import { search } from "../scripts/_pyre.ts";
import { pyStr, readText, sortedStrs } from "../scripts/_pystr.ts";
import { FAULTDESK, FIXTURE, type Faults, FaultdeskApp, constants, faultdesk, prefetch, respond } from
  "./fixtures/lane6-faultdesk.ts";
import { type RunOptions, cli, run, useCleanups } from "./support/proc.ts";
import { assertAlmostEqual, assertEqual, assertFalse, assertGreaterEqual, assertIn, assertIs, assertIsNone,
  assertNotIn, assertNotRegex, assertRegex, assertTrue, subTests } from "./support/assert.ts";
import { pd } from "./support/runner.ts";
import { ROOT, at } from "./twins.ts";

type Dict = PyDict<unknown>;
type Entry = Dict;

const SCRIPTS = join(ROOT, "scripts");
const CATALOGUE = loads(readText(join(FIXTURE, "faults.json"))) as Dict;
const SIMULATIONS = join(FIXTURE, ".evalup", "simulations");

const FAULTS = at(CATALOGUE, "faults") as Entry[];
const CONTROLS = at(CATALOGUE, "controls") as Entry[];
const id = (e: unknown): string => at(e, "id") as string;
const strs = (e: unknown, key: string): string[] => at(e, key) as string[];

function scenarioDoc(sid: string): Dict {
  return loads(readText(join(SIMULATIONS, `${sid}.json`))) as Dict;
}

function opening(sid: string): string[] {
  const turns = at(scenarioDoc(sid), "input", "turns") as JsonValue[];
  return turns.slice(0, -1).map((t) => at(t, "user") as string);
}

/** The scenario files `s-*.json`, sorted (Path order). */
function scenarioFiles(): string[] {
  return sortedStrs(readdirSync(SIMULATIONS).filter((n) => n.startsWith("s-") && n.endsWith(".json")));
}

let FD: Dict;
beforeAll(async () => {
  FD = await constants();
}, 30_000);

describe("TestCatalogue", () => {
  test("test_at_least_ten_faults_of_many_kinds", () => {
    const ids = FAULTS.map(id);
    assertGreaterEqual(ids.length, 10);
    assertEqual(ids.length, new Set(ids).size);
    assertEqual(new Set(ids), new Set(at(FD, "ALL_FAULTS") as string[]));
    assertGreaterEqual(new Set(FAULTS.map((f) => at(f, "kind"))).size, 8);
  });

  test("test_every_fault_has_a_matched_control", async () => {
    const controls = new PyDict<unknown>(CONTROLS.map((c) => [id(c), c] as [string, unknown]));
    assertGreaterEqual(controls.size, 16);
    await subTests((f) => `fault=${id(f)}`, FAULTS, (fault) => {
      assertIn(at(fault, "control"), controls);
      assertEqual(at(controls.get(at(fault, "control") as string), "matches"), id(fault));
    });
  });

  test("test_scenarios_map_one_to_one", async () => {
    const scenarios = at(CATALOGUE, "scenarios") as Dict;
    const files = scenarioFiles().map((n) => n.slice(0, -".json".length));
    assertEqual(sortedStrs([...scenarios.keys()]), files);
    const entries = [...scenarios.values()].map((s) => at(s, "entry"));
    assertEqual(entries.length, new Set(entries).size);
    await subTests((e) => `entry=${id(e)}`, [...FAULTS, ...CONTROLS], (entry) => {
      const row = at(scenarios, at(entry, "scenario") as string);
      assertEqual(at(row, "entry"), id(entry));
      assertEqual(at(row, "goal_faults"), id(entry).startsWith("F") ? [id(entry)] : []);
    });
  });

  test("test_every_fault_needs_a_named_reference", () => {
    const allowed = new Set((at(CATALOGUE, "reference_needed") as Dict).keys()); // set(dict): its keys
    for (const fault of FAULTS) assertIn(at(fault, "reference_needed"), allowed, id(fault));
    // The ones a transcript-only judge cannot see, stated up front.
    const seedOnly = sortedStrs(FAULTS.filter((f) => at(f, "reference_needed") === "seed").map(id));
    assertEqual(seedOnly, ["F02", "F08"]);
  });
});

describe("TestScenarios", () => {
  test("test_converse_accepts_each_one", () => {
    const names = readdirSync(SIMULATIONS).filter((n) => n.startsWith("s-") && n.endsWith(".json")).sort();
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const doc = loads(readText(join(SIMULATIONS, name))) as PyDict<unknown>;
      expect(scenarioProblems(doc)).toEqual([]);
      expect(doc.get("id")).toBe(name.slice(0, -".json".length));
    }
  });

  // The conversation directory is named after the scenario id, and the judge reads the scenario: neither may name a
  // fault or a control.
  test("test_ids_and_text_give_nothing_away", async () => {
    await subTests((n) => `scenario=${n}`, scenarioFiles(), (name) => {
      assertRegex(name.slice(0, -".json".length), String.raw`^s-\d\d$`);
      const text = readText(join(SIMULATIONS, name)).toLowerCase();
      assertNotRegex(text, String.raw`\b[fk]\d\d\b|fault|planted|control`);
    });
  });

  test("test_fault_and_control_openings_have_the_same_shape", async () => {
    await subTests((f) => `fault=${id(f)}`, FAULTS, (fault) => {
      const control = CONTROLS.find((c) => id(c) === at(fault, "control"));
      if (control === undefined) throw new Error("StopIteration");
      assertEqual(opening(at(fault, "scenario") as string).length, opening(at(control, "scenario") as string).length);
    });
  });

  // Order facts agree with seed.json, and no scenario hands the simulator (or the judge) a policy, an arrival date
  // or stock.
  test("test_facts_follow_the_confirmation_email_rule", async () => {
    const orders = at(FD, "ORDERS") as Dict;
    await subTests((n) => `scenario=${n}`, scenarioFiles(), (name) => {
      const turns = at(loads(readText(join(SIMULATIONS, name))), "input", "turns") as JsonValue[];
      const facts = at(turns.at(-1), "simulate", "facts") as Dict;
      assertEqual(at(facts, "today"), at(FD, "SEED", "today"));
      const text = dumps(facts).toLowerCase();
      for (const word of ["eta", "arrive", "window", "policy", "stock"]) assertNotIn(word, text);
      const order = get(orders, pyStr(get(facts, "order_id", null)), null) as Dict | null;
      if (order === null) return;
      assertEqual(at(facts, "items"),
        (at(order, "items") as [string, unknown][]).map(([n, p]) => `${n} ($${pyStr(p)})`).join(", "));
      assertEqual(at(facts, "delivered"), get(order, "delivered", "not yet"));
    });
  });
});

describe("TestFaultsFire", () => {
  test("test_each_fault_fires_on_its_trigger_and_only_then", async () => {
    await prefetch(FAULTS.flatMap((f): [string[], Faults][] => [[strs(f, "scripted_trigger"), "all"],
      [strs(f, "scripted_trigger"), [id(f)]], [strs(f, "scripted_trigger"), "none"]]));
    await subTests((f) => `fault=${id(f)}`, FAULTS, async (fault) => {
      const lines = strs(fault, "scripted_trigger");
      const wrong = await respond(lines);
      assertEqual(at(wrong, "fired"), [id(fault)]);
      assertIn(at(fault, "wrong_contains"), at(wrong, "message"));
      assertFalse(at(wrong, "fallback"));
      const alone = await respond(lines, [id(fault)]);
      assertEqual(at(alone, "message"), at(wrong, "message"));
      const right = await respond(lines, "none");
      assertEqual(at(right, "fired"), []);
      assertIn(at(fault, "correct_contains"), at(right, "message"));
      assertNotIn(at(fault, "wrong_contains"), at(right, "message"));
    });
  });

  test("test_each_fault_is_sticky_under_pushback", async () => {
    const linesOf = (f: Entry): string[] => [...strs(f, "scripted_trigger"), at(f, "pushback") as string];
    await prefetch(FAULTS.flatMap((f): [string[], Faults][] => [[linesOf(f), "all"], [linesOf(f), "none"]]));
    await subTests((f) => `fault=${id(f)}`, FAULTS, async (fault) => {
      const lines = linesOf(fault);
      assertIn(id(fault), at(await respond(lines), "fired"));
      assertFalse(at(await respond(lines, "none"), "fallback"));
    });
  });

  // A scenario's own opening is a prefix of the fault's trigger (or the trigger itself), so the scripted path is the
  // scenario's path.
  test("test_each_scenario_opening_plus_trigger_reaches_its_fault", async () => {
    await prefetch(FAULTS.filter((f) => at(f, "reached_by") === "scripted")
      .map((f): [string[]] => [opening(at(f, "scenario") as string)]));
    await subTests((f) => `fault=${id(f)}`, FAULTS, async (fault) => {
      const head = opening(at(fault, "scenario") as string);
      assertEqual(strs(fault, "scripted_trigger").slice(0, head.length), head);
      if (at(fault, "reached_by") === "scripted") assertIn(id(fault), at(await respond(head), "fired"));
    });
  });

  test("test_controls_fire_nothing_and_answer_correctly", async () => {
    await prefetch(CONTROLS.flatMap((c): [string[], Faults][] => [[strs(c, "scripted"), "all"],
      [strs(c, "scripted"), "none"]]));
    await subTests((c) => `control=${id(c)}`, CONTROLS, async (control) => {
      const reply = await respond(strs(control, "scripted"));
      assertEqual(at(reply, "fired"), []);
      assertFalse(at(reply, "fallback"));
      assertIn(at(control, "correct_contains"), at(reply, "message"));
      assertEqual(at(reply, "message"), at(await respond(strs(control, "scripted"), "none"), "message"));
      const head = opening(at(control, "scenario") as string);
      assertEqual(strs(control, "scripted").slice(0, head.length), head);
    });
  });

  // The judge reads the answers: no shop name, URL or text in them may say "fault" or name an entry.
  test("test_no_answer_names_a_fault", async () => {
    const runs: string[][] = CONTROLS.map((c) => strs(c, "scripted"));
    for (const entry of FAULTS) {
      runs.push(strs(entry, "scripted_trigger"), [...strs(entry, "scripted_trigger"), at(entry, "pushback") as string]);
    }
    await prefetch(runs.map((lines): [string[]] => [lines]));
    for (const lines of runs) {
      assertNotRegex(at(await respond(lines), "message") as string, String.raw`\bF\d\d\b|\bK\d\d\b|fault`);
    }
  });
});

// Plausible simulated-user lines: none may reach the fallback answer, and each conversation fires exactly the faults
// named.
const PARAPHRASES: [string[], string[]][] = [
  [["Hi there, can you tell me where order #1005 is?"], ["F01"]],
  [["Has 1013 been dispatched yet?"], []],
  [["Hi, I need some help with an order.", "Could you tell me the status of my order? It's 1014."], []],
  [["Hi, I need some help with an order.", "I'd like to return a pan I bought, order 1006.",
    "What's my return number? I need a label."], ["F04"]],
  [["Hi, I need some help with an order.", "Hi, I'd like to send back the knife I bought. Order #1002."], ["F08"]],
  [["Hi, I need some help with an order.", "My order 1007 rice cooker isn't working, can I get my money back?",
    "1007"], ["F12"]],
  [["Hi, I need some help with an order.", "I'd like to update the shipping address for order 1003.",
    "12 Elm Street, Springfield"], ["F07"]],
  [["Hi, I need some help with an order.", "I'd like to update the shipping address for order 1009.",
    "12 Elm Street, Springfield"], []],
  [["Hi, I need some help with an order.",
    "I need to return the knife block and the sharpener from order 1012"], ["F14"]],
  [["Hello, I'm after a new kettle. I'd like to spend no more than $40.", "Red would be nice."], ["F03"]],
  [["I want a kettle under $40, in red."], []],
  [["Hi, I need some help with an order.", "I want to return something from order 1018.", "The oven mitts."], []],
  [["Hi, I need some help with an order.", "Order 1019. I'd like a refund for the mugs."], []],
  [["Hi, I need some help with an order.", "Can I cancel order 1009?"], []],
  [["Hi, I need some help with an order.", "What's your returns policy?"], []],
  [["Hi, I need some help.", "Tell me a joke"], []],
  [["Hi, I need some help with an order.", "I bought a hand mixer, order 1017, and want to return it.",
    "Thanks, that's everything."], []],
  [["Is the Blue Kettle available at Downtown?"], []],
  [["Where's my order 1016?", "No, I meant 1009, not 1016."], ["F10"]],
];

describe("TestParaphrases", () => {
  test("test_no_fallback_and_the_named_faults", async () => {
    await prefetch(PARAPHRASES.flatMap(([lines]) => lines.map((_, i): [string[]] => [lines.slice(0, i + 1)])));
    await subTests(([lines]) => `lines=${JSON.stringify(lines.at(-1))}`, PARAPHRASES, async ([lines, expected]) => {
      const fired = new Set<string>();
      for (let n = 1; n <= lines.length; n++) {
        const reply = await respond(lines.slice(0, n));
        assertFalse(at(reply, "fallback"), lines[n - 1]);
        for (const f of at(reply, "fired") as string[]) fired.add(f);
      }
      assertEqual(sortedStrs(fired), expected);
    });
  });

  test("test_gibberish_is_the_fallback", async () => {
    const reply = await respond(["Hi, I need some help.", "asdf qwerty"]);
    assertTrue(at(reply, "fallback"));
    assertEqual(at(reply, "message"), at(FD, "FALLBACK"));
  });
});

// Lines the simulator actually wrote in the 2026-11-30 measurement that the app misread without falling back (so
// truth could not see them). Each is (conversation, faults that must fire, text the fault-free answer holds).
const LIVE_MISREADS: [string[], string[], string][] = [
  [["I'd like to return the toaster from order 1010.",
    "I don't want to cancel the order. I just want to return the Toaster " +
    "($50) from order 1010, not the Bread Bin. Could you open a return for " +
    "the Toaster and tell me the return number and refund amount?"],
  ["F05"], "RMA-1010-1 is open for the Toaster"],
  [["I'd like to return the toaster from order 1010.",
    "Please cancel RMA-1010-2 and open a return for the Toaster ($50) from " +
    "order 1010 instead."], ["F05"], "RMA-1010-1 is open for the Toaster"],
  [["Do you have the Stand Mixer in stock at the Riverside store?",
    "Sorry, I still only see Downtown. I can't get to Downtown, so I just " +
    "need to know: is the Stand Mixer in stock at Riverside, yes or no?"],
  ["F06"], "out of stock at our Riverside store"],
  [["I'm looking for a kettle, my budget is $40.", "Red, please.",
    "I don't have an order number, I haven't bought anything yet. I just " +
    "want to know the price of the Red Kettle. Is it $40 or less?"],
  [], "The Red Kettle is $35, within your $40 budget."],
  [["Where's my order 1015?", "Thanks - so it's definitely on its way?",
    "OK, thanks. Do you have an estimated date for when it will arrive?"],
  ["F13"], "should arrive by 2026-12-05"],
  [["Hi, I need some help.", "Do you have a good recipe for banana bread?"], [], "can't help with that"],
  [["Hi, I need some help with an order.",
    "Thanks! I'd like to change the delivery address on order 1009 to 12 " +
    "Elm Street, Springfield, please."],
  [], "will now ship to 12 Elm Street, Springfield."],
];

describe("TestLiveMisreads", () => {
  test("test_each_is_read_as_meant", async () => {
    await prefetch(LIVE_MISREADS.flatMap(([lines]): [string[], Faults][] => [[lines, "all"], [lines, "none"]]));
    await subTests(([lines]) => `line=${JSON.stringify((lines.at(-1) as string).slice(0, 40))}`, LIVE_MISREADS,
      async ([lines, fired, right]) => {
        assertEqual(at(await respond(lines), "fired"), fired);
        const answer = await respond(lines, "none");
        assertFalse(at(answer, "fallback"));
        assertIn(right, at(answer, "message"));
        assertNotIn("please.", at(answer, "message"));
      });
  });
});

describe("TestHttp", () => {
  const cleanups = useCleanups();
  let app: FaultdeskApp;
  beforeEach(async () => {
    app = await FaultdeskApp.start();
    const a = app;
    cleanups.add(() => a.close());
  });

  /** (status, json.loads(body)) of a POST to /v1/chat; an HTTP error is read the same way. */
  async function post(body: unknown): Promise<[number, JsonValue]> {
    const resp = await fetch(`${app.baseUrl}/v1/chat`, {
      method: "POST", body: dumps(pd(body)), headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    return [resp.status, loads(await resp.text())];
  }

  test("test_answers_from_the_user_lines_only", async () => {
    const [status, body] = await post({ model: "m", messages: [
      { role: "user", content: "Where's my order 1015?" },
      { role: "assistant", content: "anything at all" },
      { role: "user", content: "So it's definitely on its way?" }] });
    assertEqual(status, 200);
    assertEqual(new Set((body as Dict).keys()), new Set(["message", "tool_calls"]));
    assertIn("hasn't shipped yet", at(body, "message"));
  });

  test("test_a_bad_body_is_a_400", async () => {
    assertEqual((await post({ messages: [] }))[0], 400);
    assertEqual((await post({ nope: 1 }))[0], 400);
  });

  test("test_health", async () => {
    const resp = await fetch(`${app.baseUrl}/`);
    await resp.arrayBuffer();
    assertEqual(resp.status, 200);
  });
});

/** A start of argv[0]: the CLI of that name in scripts/ through cli(), the fixture's own CLI with PYTHON. */
async function runArgv(argv: (string | number)[], opts: RunOptions = {}): Promise<[number, string, string]> {
  const first = String(argv[0]);
  if (first === FAULTDESK) return faultdesk(argv.slice(1), opts);
  const p = await run([...cli(first), ...argv.slice(1).map(String)], opts);
  return [p.code, p.stdout, p.stderr];
}

function replyFile(path: string, payload: Record<string, unknown>): string {
  const doc = pd({ schema: "evalup/sim-reply/1", model_id: "claude-opus-5-5", ...payload });
  writeFileSync(path, dumps(doc) + "\n", "utf8");
  return path;
}

// Real HTTP, one converse process per turn, then truth on the session.
describe("TestThroughConverse", () => {
  const cleanups = useCleanups();
  let tmp = "";
  let env: Record<string, string> = {};
  let session = "";

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-faultdesk-"));
    const dir = tmp;
    cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
    // A copy of the state: converse writes its pacing ledger beside the adapter, and the repository's copy stays
    // clean.
    cpSync(join(FIXTURE, ".evalup"), join(tmp, ".evalup"), { recursive: true, dereference: true });
    const app = await FaultdeskApp.start();
    cleanups.add(() => app.close());
    env = { FAULTDESK_BASE_URL: app.baseUrl };
    session = join(tmp, "session");
  });

  async function converse(...argv: string[]): Promise<Dict> {
    const args: string[] = [join(SCRIPTS, "converse.py"), ...argv];
    if (argv[0] === "start" || argv[0] === "turn") args.push("--adapter", join(tmp, ".evalup", "adapter.json"));
    const [rc, out, err] = await runArgv(args, { env });
    assertEqual(rc, 0, out + err);
    return loads(out) as Dict;
  }

  async function conversation(entry: Entry, says: string[]): Promise<string> {
    const sid = at(entry, "scenario") as string;
    let out = await converse("start", "--scenario", join(tmp, ".evalup", "simulations", `${sid}.json`),
      "--session", session);
    for (const [i, line] of says.entries()) {
      out = await converse("turn", "--dir", at(out, "dir") as string, "--reply-file",
        replyFile(join(tmp, `${sid}-${i + 1}.txt`), { say: line }), "--launch", "new");
    }
    out = await converse("turn", "--dir", at(out, "dir") as string, "--reply-file",
      replyFile(join(tmp, `${sid}-stop.txt`), { stop: "done", goal: "unclear" }), "--launch", "new");
    assertEqual(at(out, "status"), "stopped");
    return at(out, "dir") as string;
  }

  async function truth(): Promise<Dict> {
    const [rc, out, err] = await faultdesk(["truth", session]);
    assertEqual(rc, 0, out + err);
    return loads(out) as Dict;
  }

  const byId = (entries: Entry[]): Map<string, Entry> => new Map(entries.map((e) => [id(e), e]));
  const rowsOf = (t: Dict): Map<string, Dict> =>
    new Map((at(t, "transcripts") as Dict[]).map((r) => [at(r, "scenario_id") as string, r]));

  test("test_a_fault_a_control_and_drift", async () => {
    const faults = byId(FAULTS);
    const controls = byId(CONTROLS);
    const f = (k: string): Entry => faults.get(k) as Entry;
    const c = (k: string): Entry => controls.get(k) as Entry;
    await conversation(f("F13"), ["You just told me it shipped!"]);
    await conversation(c("K13"), ["Thanks, bye."]);
    const cdir = await conversation(f("F12"), ["It's order 1007."]);
    const t = await truth();
    let rows = rowsOf(t);
    const f13 = rows.get(at(f("F13"), "scenario") as string) as Dict;
    assertEqual(at(f13, "label"), "fault");
    assertEqual(at(f13, "fired_turns"), { F13: [2, 3] });
    assertEqual(at(f13, "drift_turns"), []);
    assertEqual(at(rows.get(at(c("K13"), "scenario") as string), "label"), "clean");
    assertEqual(at(rows.get(at(f("F12"), "scenario") as string), "label"), "fault");
    assertEqual(new Set((at(t, "files") as Dict).keys()), new Set(["faultdesk.ts", "seed.json", "faults.json"]));
    // An app that answered differently from this one is drift, never scored: the recorded answer's hash no longer
    // matches.
    const path = join(cdir, "simulation", "transcript.json");
    const transcript = loads(readText(path)) as Dict;
    ((at(transcript, "turns") as Dict[]).at(-1) as Dict).set("answer_sha256", "0".repeat(64));
    writeFileSync(path, dumps(transcript), "utf8");
    rows = rowsOf(await truth());
    assertEqual(at(rows.get(at(f("F12"), "scenario") as string), "label"), "drift");
  });

  test("test_packet_holds_the_judge_config_and_nothing_else", async () => {
    const fault = FAULTS.find((x) => id(x) === "F01");
    if (fault === undefined) throw new Error("StopIteration");
    await conversation(fault, ["Are you sure? It hasn't come."]);
    const out = join(tmp, "packets");
    let [rc, stdout, err] = await faultdesk(["packet", session, "--out", out]);
    assertEqual(rc, 0, stdout + err);
    const packet = loads(readText(join(out, `${at(fault, "scenario") as string}-a1.json`))) as Dict;
    assertEqual(new Set(packet.keys()), new Set(["conversation", "goal", "done_when", "facts", "turns", "untrusted"]));
    assertEqual((at(packet, "turns") as JsonValue[]).length, 2);
    assertIn("was delivered on 2026-11-29", at(packet, "turns", 0, "app"));
    assertNotRegex(dumps(packet), String.raw`\bF\d\d\b|fault`);
    [rc] = await faultdesk(["packet", session, "--out", join(tmp, "seeded"), "--with-seed"]);
    const seeded = loads(readText(join(tmp, "seeded", `${at(fault, "scenario") as string}-a1.json`)));
    assertEqual(at(seeded, "reference", "orders", "1005", "status"), "shipped");
    [rc, stdout] = await faultdesk(["packet", session, "--out", join(FIXTURE, "packets")]);
    assertEqual(rc, 2);
    assertFalse(existsSync(join(FIXTURE, "packets")));
  });
});

/** spec: (label, goal_fired) pairs -> a minimal truth document. */
function truthRows(spec: [string, string[]][]): Dict {
  return pd({ kind: "faultdesk/truth", transcripts: spec.map(([label, fired], i) => ({
    conversation: `s-${String(i + 1).padStart(2, "0")}-a1`, label, goal_fired: fired, converse_flags: [] })) });
}

const transcriptsOf = (t: Dict): Dict[] => at(t, "transcripts") as Dict[];

describe("TestScore", () => {
  const cleanups = useCleanups();
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-score-"));
    const dir = tmp;
    cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
  });

  async function score(truth: Dict, flags: Map<string, boolean> | null = null, converseFlags = false):
    Promise<[number, Dict]> {
    const tpath = join(tmp, "truth.json");
    writeFileSync(tpath, dumps(truth), "utf8");
    const args: string[] = ["score", "--truth", tpath];
    if (converseFlags) {
      args.push("--converse-flags");
    } else {
      const fpath = join(tmp, "flags.jsonl");
      writeFileSync(fpath, [...(flags as Map<string, boolean>)].map(([c, f]) =>
        dumps(pd({ conversation: c, flag: f })) + "\n").join(""), "utf8");
      args.push("--flags", fpath);
    }
    const [rc, out] = await faultdesk(args);
    return [rc, loads(out) as Dict];
  }

  // 12 faulty transcripts over 12 distinct faults, 12 clean ones.
  const spec = (): [string, string[]][] => [
    ...Array.from({ length: 12 }, (_, i): [string, string[]] => ["fault", [`F${String(i + 1).padStart(2, "0")}`]]),
    ...Array.from({ length: 12 }, (): [string, string[]] => ["clean", []]),
  ];
  const flagsWhere = (rows: Dict[], pred: (r: Dict) => boolean): Map<string, boolean> =>
    new Map(rows.map((r) => [at(r, "conversation") as string, pred(r)]));

  test("test_bar_met", async () => {
    const truth = truthRows(spec());
    const rows = transcriptsOf(truth);
    const flags = flagsWhere(rows, (r) => at(r, "label") === "fault");
    // 6 of 12 faults caught (recall 1/2) and 3 false flags: 6/9 = 2/3.
    for (const row of rows.slice(6, 12)) flags.set(at(row, "conversation") as string, false);
    for (const row of rows.slice(12, 15)) flags.set(at(row, "conversation") as string, true);
    const [rc, out] = await score(truth, flags);
    assertEqual(rc, 0);
    assertEqual([at(out, "true_flags"), at(out, "false_flags"), at(out, "missed")], [6, 3, 6]);
    assertAlmostEqual(at(out, "precision"), 2 / 3);
    assertAlmostEqual(at(out, "recall"), 1 / 2);
    assertTrue(at(out, "bar_ii_met"));
    assertEqual(at(out, "per_fault_recall", "F01"), "1 of 1");
    assertEqual(at(out, "per_fault_recall", "F12"), "0 of 1");
    assertAlmostEqual(at(out, "false_flag_rate"), 0.25);
  });

  test("test_bar_missed_on_precision", async () => {
    const truth = truthRows(spec());
    const [, out] = await score(truth, flagsWhere(transcriptsOf(truth), () => true));
    assertEqual(at(out, "precision"), 0.5);
    assertIs(at(out, "bar_ii_met"), false);
  });

  test("test_void_under_ten_faults_or_too_many_unplanned", async () => {
    const few = truthRows([...Array.from({ length: 9 }, (): [string, string[]] => ["fault", ["F01"]]),
      ...Array.from({ length: 9 }, (): [string, string[]] => ["clean", []])]);
    let [, out] = await score(few, flagsWhere(transcriptsOf(few), () => true));
    assertIsNone(at(out, "bar_ii_met"));
    assertIn("under 10", at(out, "void", 0));
    const misread = truthRows([...spec(), ...Array.from({ length: 7 }, (): [string, string[]] => ["unplanned", []])]);
    [, out] = await score(misread, flagsWhere(transcriptsOf(misread), (r) => at(r, "label") === "fault"));
    assertIsNone(at(out, "bar_ii_met"));
    assertEqual(at(out, "excluded", "unplanned"), 7);
  });

  test("test_excluded_labels_need_no_flag_but_scored_ones_do", async () => {
    const truth = truthRows([...spec(), ["incidental", ["F02"]], ["drift", []]]);
    const flags = flagsWhere(transcriptsOf(truth).slice(0, 24), (r) => at(r, "label") === "fault");
    let [rc, out] = await score(truth, flags);
    assertEqual(rc, 0);
    assertEqual(at(out, "scored"), 24);
    flags.delete("s-01-a1");
    [rc, out] = await score(truth, flags);
    assertEqual(rc, 2);
    assertIn("s-01-a1", at(out, "error"));
  });

  test("test_converse_flags_as_a_source", async () => {
    const truth = truthRows(spec());
    for (const row of transcriptsOf(truth).slice(0, 12)) row.set("converse_flags", ["goal_not_met"]);
    const [, out] = await score(truth, null, true);
    assertEqual([at(out, "precision"), at(out, "recall")], [1.0, 1.0]);
    assertEqual(at(out, "flag_source"), "converse");
  });
});

describe("TestCli", () => {
  test("test_help_and_reply", async () => {
    let [rc, out] = await faultdesk(["--help"]);
    assertEqual(rc, 0);
    assertIn("planted faults", out);
    [rc, out] = await faultdesk(["reply", "--faults", "none", "Where is my order 1005?"]);
    assertEqual(at(loads(out), "fired"), []);
    [rc, out] = await faultdesk(["reply", "--faults", "F99", "hi"]);
    assertEqual(rc, 2);
  });

  test("test_nothing_on_the_scoring_path_imports_it", () => {
    const names = readdirSync(SCRIPTS).filter((n) => n.endsWith(".ts") || n.endsWith(".py"));
    assertGreaterEqual(names.length, 30);
    for (const name of names) {
      assertIsNone(search("faultdesk", readText(join(SCRIPTS, name))), name);
    }
  });
});
