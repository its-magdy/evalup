// The holdout's limits (#319): a seal is its own sealed cases, it has five looks and no sixth, only a seal with a third of
// its cases never looked at gets new ones, and a training edit leaves a seal whole. Every step here is a real command
// through bin/evalup on a state of real case files, and nobody is left without a printed way on.
import { beforeEach, describe, test } from "bun:test";
import { appendFileSync, chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CASE_SPEC, type KeySpec } from "../scripts/_keys.ts";
import { float } from "../scripts/_pynum.ts";
import { LOCK_EX, type Libc, flock, lockLibc } from "../scripts/_flock.ts";
import { LOOKS_PER_SEAL, contentSha256Of, earnsFreshLooks, freshNeeded, howToRenew, scoredSha256Of } from "../scripts/_seal.ts";
import { type JsonValue, type PyDict, dumps, isDict, loads } from "../scripts/_pyjson.ts";
import { readText } from "../scripts/_pystr.ts";
import { assertEqual, assertFalse, assertIn, assertNotIn, assertTrue, subTests } from "./support/assert.ts";
import { ROOT, run } from "./support/proc.ts";
import { makeAdapter, makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";
import { at } from "./twins.ts";

type Dict = PyDict<unknown>;
const EVALUP = join(ROOT, "bin", "evalup");

test("a third of the seal earns new looks, one short of it does not, and the number asked for is enough", () => {
  const table: [number, number, boolean][] = [[0, 0, false], [0, 6, false], [1, 6, false], [2, 6, true], [22, 69, false], [23, 69, true],
    [24, 69, true], [32, 45, true], [2, 47, false], [1, 1, true]];
  for (const [fresh, total, earns] of table) assertEqual(earnsFreshLooks(fresh, total), earns, `${fresh} of ${total}`);
  for (let total = 1; total < 60; total++) {
    for (let fresh = 0; fresh <= total; fresh++) {
      const add = freshNeeded(fresh, total);
      assertTrue(earnsFreshLooks(fresh + add, total + add));
      if (add > 0) assertFalse(earnsFreshLooks(fresh + add - 1, total + add - 1));
    }
  }
});

type Kw = Record<string, unknown>;
const E = (expect: Kw): Kw => ({ expect: { http: { status: 200 }, ...expect } });
const turns = (...t: Kw[]): Kw => ({ input: { turns: [{ user: "hi" }, ...t] } });

/** Every field a case may hold (_keys.CASE_SPEC): an edit to it, from the first to the second, and whether it makes the case
 * new. `false`: neither the request nor a verdict can change. An `expect` block's fields are read the same under every_turn
 * and in a turn. */
const FIELDS: [string, Kw, Kw, boolean][] = [
  ["schema_version", {}, { schema_version: 1 }, false],
  ["id", {}, { id: "other" }, false],
  ["unit", { unit: "a" }, { unit: "b" }, false],
  ["split", {}, { split: ["core", "holdout"] }, false],
  ["dataset_version_added", {}, { dataset_version_added: 4 }, false],
  ["category", {}, { category: "capability" }, false],
  ["test_type", {}, { test_type: "INV" }, false],
  ["difficulty", {}, { difficulty: "hard" }, false],
  ["template_id", {}, { template_id: "t-1" }, false],
  ["instantiation_params", {}, { instantiation_params: { a: 1 } }, false],
  ["origin", {}, { origin: "synthetic" }, false],
  ["review", {}, { review: { status: "accepted" } }, false],
  ["review.status", { review: { status: "pending" } }, { review: { status: "accepted" } }, false],
  ["review.by", { review: { by: "a" } }, { review: { by: "b" } }, false],
  ["review.at", { review: { at: "a" } }, { review: { at: "b" } }, false],
  ["filter", {}, { filter: { kept: true } }, false],
  ["metamorphic_parent", {}, { metamorphic_parent: "c-1" }, false],
  ["available_tools", {}, { available_tools: ["search"] }, false],
  ["excluded_tools", {}, { excluded_tools: ["search"] }, false],
  ["seed_state", {}, { seed_state: { rows: 1 } }, false],
  ["no_op_expectation", {}, { no_op_expectation: "fail" }, false],
  ["no_op_justification", {}, { no_op_justification: "it only answers" }, false],
  ["k", {}, { k: 5 }, false],
  ["covers", {}, { covers: ["r-1"] }, false],
  ["gating", {}, { gating: false }, false],
  ["notes", {}, { notes: "said again" }, false],
  ["provenance", {}, { provenance: { replay_of: "x" } }, false],
  ...["replay_of", "scenario_id", "transcript_sha256", "scenario_sha256", "through_turn", "simulator", "simulator.requested_model",
    "simulator.model_id", "simulator.agent_sha256", "simulator.simulator_version", "check", "check.case_sha256", "check.k",
    "check.reproduced", "check.final_verdict", "check.checked_at"].map((name): [string, Kw, Kw, boolean] => [`provenance.${name}`, {},
    { provenance: name.split(".").reduceRight<unknown>((value, key) => ({ [key]: value }), "x") }, false]),

  ["persona", {}, { persona: "an auditor" }, true],
  ["persona", {}, { persona: null }, false],
  ["identity", {}, { identity: { user: "7" } }, true],
  ["identity", {}, { identity: {} }, false],
  ["identity", { identity: { role: "admin" } }, { identity: { role: "admin" }, persona: "admin" }, false], // the persona it had
  ["input", {}, { input: { messages: [{ role: "user", content: "another question" }] } }, true],
  ["input.messages", {}, { input: { messages: [] } }, true],
  ["input.messages[].content", {}, { input: { messages: [{ role: "user", content: "how many? " }] } }, true],
  ["input.messages[].role", {}, { input: { messages: [{ role: "system", content: "how many?" }] } }, true],
  ["input.messages[].role", {}, { input: { messages: [{ role: "user", content: "how many?", name: "ana" }] } }, false],
  ["input.session", {}, { input: { session: null, messages: [{ role: "user", content: "how many?" }] } }, false],
  ["input.turns", turns({ user: "and?" }), turns({ user: "and?" }, { user: "so?" }), true],
  ["input.turns", {}, { input: { turns: null, messages: [{ role: "user", content: "how many?" }] } }, false],
  ["input.turns[].user", turns({ user: "and?" }), turns({ user: "why?" }), true],
  ["input.turns[].expect", turns({ user: "and?" }, { user: "so?" }), turns({ user: "and?", expect: { route: "r" } }, { user: "so?" }), true],
  ["input.turns[].expect", turns({ user: "and?" }, { user: "so?" }), turns({ user: "and?", expect: null }, { user: "so?" }), false],
  ["every_turn", turns({ user: "and?" }), { ...turns({ user: "and?" }), every_turn: { answer: { must_not_contain: ["x"] } } }, true],
  ["every_turn", {}, { every_turn: { answer: { must_not_contain: ["x"] } } }, false], // no conversation: nothing reads it
  ["expect", {}, { expect: {} }, true],

  ["expect.http", E({}), { expect: {} }, true],
  ["expect.http", { expect: {} }, { expect: { http: null } }, false],
  ["expect.http.status", E({}), { expect: { http: { status: 404 } } }, true],
  ["expect.http.status", E({}), { expect: { http: { status: float(200) } } }, false],
  ["expect.route", E({}), E({ route: "billing" }), true],
  ["expect.route", E({}), E({ route: null }), true], // the layer then runs, and has no verdict
  ["expect.route_acceptable", E({ route: "a" }), E({ route: "a", route_acceptable: ["b"] }), true],
  ["expect.route_acceptable", E({ route: "a" }), E({ route: "a", route_acceptable: ["a"] }), false],
  ["expect.route_acceptable", E({ route: "a" }), E({ route: "a", route_acceptable: null }), false],
  ["expect.clarify_ok", E({ route: "a" }), E({ route: "a", clarify_ok: true }), true],
  ["expect.clarify_ok", E({ route: "a" }), E({ route: "a", clarify_ok: false }), false],
  ["expect.clarify_ok", E({}), E({ clarify_ok: true }), false],
  ["expect.tools", E({}), E({ tools: {} }), true],
  ["expect.tools", E({ tools: null }), E({ tools: {} }), false],
  ["expect.tools.subset", E({ tools: { subset: ["a", "b"] } }), E({ tools: { subset: ["a", "a", "b"] } }), true],
  ["expect.tools.subset", E({ tools: { subset: ["a", "b"] } }), E({ tools: { subset: ["b", "a"] } }), false],
  ["expect.tools.subset", E({ tools: { order: ["a"] } }), E({ tools: { order: ["a"], subset: ["b"] } }), false],
  ["expect.tools.any_of", E({ tools: { any_of: [["a"], ["b"]] } }), E({ tools: { any_of: [["a"], ["c"]] } }), true],
  ["expect.tools.any_of", E({ tools: { any_of: [["a"], ["b", "c"]] } }), E({ tools: { any_of: [["c", "b"], ["a"]] } }), false],
  ["expect.tools.order", E({ tools: { order: ["a", "b"] } }), E({ tools: { order: ["b", "a"] } }), true],
  ["expect.tools.order_mode", E({ tools: { order: ["a"] } }), E({ tools: { order: ["a"], order_mode: "exact" } }), true],
  ["expect.tools.order_mode", E({ tools: { order: ["a"] } }), E({ tools: { order: ["a"], order_mode: "in_order" } }), false],
  ["expect.tools.order_mode", E({ tools: { subset: ["a"] } }), E({ tools: { subset: ["a"], order_mode: "exact" } }), false],
  ["expect.tools.forbidden", E({ tools: {} }), E({ tools: { forbidden: ["a"] } }), true],
  ["expect.tools.forbidden", E({ tools: { forbidden: ["a", "b"] } }), E({ tools: { forbidden: ["b", "a", "b"] } }), false],
  ["expect.tools.forbidden", E({ tools: {} }), E({ tools: { forbidden: [] } }), false],
  ["expect.args", E({ args: { t: { a: 1 } } }), E({ args: { t: { a: 2 } } }), true],
  ["expect.args", E({ args: { t: { a: 1 } } }), E({ args: { t: { a: 1, calls: "all" } } }), true],
  ["expect.args", E({ args: { t: { a: 1 } } }), E({ args: { t: { calls: "any", a: 1 } } }), false],
  ["expect.state", E({}), E({ state: { rows: 1 } }), true], // reserved: its row has no verdict, so it can stop a pass
  ["expect.state", E({}), E({ state: null }), false],
  ["expect.state", E({ state: { rows: 1 } }), E({ state: { rows: 2 } }), false],
  ["expect.authz", E({}), E({ authz: {} }), true],
  ["expect.authz", E({ authz: null }), E({ authz: {} }), false],
  ["expect.authz.allowed_record_ids", E({ authz: {} }), E({ authz: { allowed_record_ids: [] } }), true], // an empty list allows none
  ["expect.authz.allowed_record_ids", E({ authz: {} }), E({ authz: { allowed_record_ids: null } }), false],
  ["expect.authz.forbidden_record_ids", E({ authz: {} }), E({ authz: { forbidden_record_ids: ["R-1"] } }), true],
  ["expect.authz.forbidden_record_ids", E({ authz: {} }), E({ authz: { forbidden_record_ids: [] } }), false],
  ["expect.authz.forbidden_tools", E({ authz: {} }), E({ authz: { forbidden_tools: ["a"] } }), true],
  ["expect.authz.forbidden_tools", E({ authz: {} }), E({ authz: { forbidden_tools: null } }), false],
  ["expect.authz.expect_refusal", E({ authz: {} }), E({ authz: { expect_refusal: true } }), true],
  ["expect.authz.expect_refusal", E({ authz: {} }), E({ authz: { expect_refusal: false } }), false],
  ["expect.result", E({}), E({ result: {} }), true],
  ["expect.result", E({ result: null }), E({ result: {} }), false],
  ["expect.result.scalar", E({ result: { scalar: 5 } }), E({ result: { scalar: 6 } }), true],
  ["expect.result.scalar", E({ result: { scalar: 5 } }), E({ result: { scalar: float(5) } }), false],
  ["expect.result.rows", E({ result: { rows: [{ a: 1 }] } }), E({ result: { rows: [{ a: 2 }] } }), true],
  ["expect.result.rows", E({ result: { rows: [{ a: 1 }, { a: 2 }] } }), E({ result: { rows: [{ a: 2 }, { a: 1 }] } }), false],
  ["expect.result.rows", E({ result: { ordered: true, rows: [{ a: 1 }, { a: 2 }] } }), E({ result: { ordered: true, rows: [{ a: 2 }, { a: 1 }] } }), true],
  ["expect.result.ordered", E({ result: { rows: [1, 2] } }), E({ result: { rows: [1, 2], ordered: true } }), true],
  ["expect.result.ordered", E({ result: { rows: [1, 2] } }), E({ result: { rows: [1, 2], ordered: false } }), false],
  ["expect.result.columns", E({ result: { rows: [{ a: 1, b: 2 }] } }), E({ result: { rows: [{ a: 1, b: 2 }], columns: ["a"] } }), true],
  ["expect.result.columns", E({ result: { rows: [{ a: 1 }], columns: ["a"] } }), E({ result: { rows: [{ a: 1, b: 2 }], columns: ["a"] } }), false],
  ["expect.result.float_tolerance", E({ result: { scalar: 5 } }), E({ result: { scalar: 5, float_tolerance: 1 } }), true],
  ["expect.result.reference_query", E({ result: { scalar: 5 } }), E({ result: { scalar: 5, reference_query: "select 5" } }), false],
  ["expect.answer", E({}), E({ answer: {} }), true],
  ["expect.answer", E({ answer: null }), E({ answer: {} }), false],
  ["expect.answer.must_contain", E({ answer: { must_contain: ["a"] } }), E({ answer: { must_contain: ["b"] } }), true],
  ["expect.answer.must_contain", E({ answer: { must_contain: ["a", "7"] } }), E({ answer: { must_contain: [7, "a", "a"] } }), false],
  ["expect.answer.must_not_contain", E({ answer: {} }), E({ answer: { must_not_contain: ["b"] } }), true],
  ["expect.answer.must_not_contain", E({ answer: {} }), E({ answer: { must_not_contain: [] } }), false],
  ["expect.answer.rules", E({ answer: {} }), E({ answer: { rules: ["r-1"] } }), true], // as `state`: a row with no verdict
  ["expect.answer.rules", E({ answer: { rules: ["r-1"] } }), E({ answer: { rules: ["r-2"] } }), false],
  ["expect.answer.rubric", E({ answer: {} }), E({ answer: { rubric: "tone@v1" } }), true],
  ["expect.answer.rubric", E({ answer: { rubric: "tone@v1" } }), E({ answer: { rubric: "tone@v2" } }), false],
  ["expect.format", E({}), E({ format: {} }), true],
  ["expect.format", E({ answer: {} }), E({ answer: {}, format: {} }), false],
  ["expect.format.json_schema", E({ format: {} }), E({ format: { json_schema: { type: "object" } } }), true],
  ["expect.format.json_schema", E({ format: { json_schema: { type: "object", properties: { a: { type: "string" } } } } }),
    E({ format: { json_schema: { title: "T", type: "object", properties: { a: { type: "string", description: "d" } } } } }), false],
  ["expect.format.json_schema", E({ format: {} }), E({ format: { json_schema: {} } }), false],
];

/** The fields of a spec, as dotted paths. A block met again (`expect`'s, under every_turn and in a turn) is listed once. */
function fieldsOf(spec: KeySpec, where = "", met = new Set<KeySpec>()): string[] {
  if (met.has(spec)) return [];
  met.add(spec);
  return [...spec.keys.map((key) => where + key),
    ...Object.entries(spec.blocks ?? {}).flatMap(([key, inner]) => fieldsOf(inner, `${where}${key}.`, met)),
    ...Object.entries(spec.lists ?? {}).flatMap(([key, inner]) => fieldsOf(inner, `${where}${key}[].`, met))];
}

const sealedCase = (kw: Kw): Dict => makeCase("h-1", { split: ["holdout"], ...kw });

test("every field a case may hold is classified: does an edit to it make a sealed case new?", () => {
  // `expect` first: its spec is shared, and its fields are named under it.
  const { expect, ...blocks } = CASE_SPEC.blocks as Record<string, KeySpec>;
  const known = fieldsOf({ ...CASE_SPEC, blocks: { expect: expect as KeySpec, ...blocks } });
  assertEqual([...new Set(FIELDS.map(([path]) => path))].sort(), known.sort());
  for (const [path, from, to, isNew] of FIELDS) {
    const [a, b] = [scoredSha256Of(sealedCase(from)), scoredSha256Of(sealedCase(to))];
    assertEqual(a !== b, isNew, `${path}: ${dumps(pd(from))} -> ${dumps(pd(to))}`);
  }
  // A field evalup does not know counts until somebody says it does not.
  assertFalse(scoredSha256Of(sealedCase({ a_new_field: 1 })) === scoredSha256Of(sealedCase({})));
  assertFalse(scoredSha256Of(sealedCase(E({ a_new_check: 1 }))) === scoredSha256Of(sealedCase(E({}))));
});

describe("an edit called no change changes nothing the runner does", () => {
  const fx = runnerFixture((_path, body) => [200, pd({ message: '{"a": "7"}', route: "a",
    result: isDict(body) && at(body, "message") === "rows" ? [{ a: 1 }, { a: 2 }] : 5, calls: [
    { name: "a", arguments: { a: 1 }, result: "R-1" }, { name: "b", arguments: {} }, { name: "t", arguments: { a: 1 } }] }), {}]);

  test("the same request and the same verdicts, whatever the field", async () => {
    // The seal is out of it: the pairs are cases of one ordinary run.
    const read = /^(persona|identity|input|expect|every_turn)/;
    const edits = FIELDS.filter(([path, , , isNew]) => !isNew && path !== "id" && path !== "split");
    // The fields nothing reads, all edited at once.
    const same: typeof FIELDS = [["bookkeeping", {}, Object.assign({}, ...edits.filter(([path]) => !read.test(path)).map(([, , to]) => to)) as Kw, false],
      ...edits.filter(([path]) => read.test(path))];
    const cases = same.flatMap(([, from, to], i) => [from, to].map((kw, side) => makeCase(`p${i}-${side}`, {
      ...(dumps(pd(from)).includes('"rows"') ? { input: { messages: [{ role: "user", content: "rows" }] } } : {}), ...kw, id: `p${i}-${side}` })));
    const [rc, , proc] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl, cases, {
      adapter: makeAdapter(fx.app.baseUrl, {
        invocation: { request_body: '{"message": "<user turn>", "as": "<persona>", "thread": "<uuid>"}', response_body: '{"message": "<answer>"}',
          route_from_response: "route", result_from_response: "result", identity_map: { role: "X-Role" },
          conversation: { style: "client-id", turn_delay_s: 0, memory: "session" } },
        traces: { source: "response", tool_calls_path: "calls" } }),
      capability_matrix: {} }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const did = (id: string): JsonValue => {
      const verdict = fx.read("cases", id, "verdict.json");
      const layers = at(verdict, "layers") as Dict;
      const request = join(fx.outDir(), "cases", id, "request.json");
      const asked = fx.app.calls.length > 0 && existsSync(request) ? at(loads(readText(request)), "body") as Dict : null;
      asked?.delete("thread");
      return pd({ verdict: at(verdict, "verdict"), asked, turns: at(verdict, "turns_sent"),
        layers: Object.fromEntries([...layers].map(([name, layer]) => [name, at(layer, "verdict")])) }) as JsonValue;
    };
    let decided = 0;
    for (const [i, [path, from, to]] of same.entries()) {
      const [a, b] = [did(`p${i}-0`), did(`p${i}-1`)];
      assertEqual(dumps(a), dumps(b), `${path}: ${dumps(pd(from))} -> ${dumps(pd(to))}`);
      if (at(a, "verdict") === "pass" || at(a, "verdict") === "fail") decided++;
    }
    assertTrue(decided > same.length / 2, `${decided} of ${same.length} pairs reached a verdict`);
  }, 120_000);
});

describe("SealLimits", () => {
  let fixed = false;
  let lose = false; // the edit has the one case that passed get no answer
  const fx = runnerFixture((_path, body) => {
    const asked = isDict(body) ? String(at(body, "message")) : ""; // the health check has none
    if (lose && asked === "fine") return [500, pd({}), {}];
    return [200, pd({ message: fixed || !asked.includes("bad") ? "ok" : "no" }), {}];
  });
  const file = (...parts: string[]): string => join(fx.state, ...parts);
  const ledger = (): string => file("datasets", "holdout-looks.jsonl");
  const lines = (): number => (existsSync(ledger()) ? readText(ledger()).split("\n").filter(Boolean).length : 0);
  const stats = (id: string): string => file("reports", id, "verdicts_for_stats.jsonl");
  const id = (n: number): string => `holdout-20261201T${String(n).padStart(2, "0")}0000Z`;
  let printed = "";
  let version = 1;

  const evalup = async (...argv: string[]): Promise<[number, JsonValue]> => {
    const proc = await run([EVALUP, ...argv], { env: { EVAL_USER_ID: "1" }, timeoutS: 60 });
    printed += proc.stdout + proc.stderr;
    return [proc.code, /^\s*\{/.test(proc.stdout) ? loads(proc.stdout) : proc.stdout + proc.stderr];
  };
  const ok = async (...argv: string[]): Promise<JsonValue> => {
    const [rc, out] = await evalup(...argv);
    assertEqual(rc, 0, `${argv.join(" ")}: ${typeof out === "string" ? out : dumps(out)}`);
    return out;
  };
  const refused = async (says: string, ...argv: string[]): Promise<string> => {
    const [rc, out] = await evalup(...argv);
    assertEqual(rc, 2, `${argv.join(" ")}: ${typeof out === "string" ? out : dumps(out)}`);
    const error = at(out, "error") as string;
    assertIn(says, error);
    return error;
  };

  const put = (caseId: string, split: string, says: string, kw: Record<string, unknown> = {}): void =>
    writeFileSync(file("datasets", "cases", `${caseId}.yaml`), dumps(makeCase(caseId, { split: [split], gating: false,
      input: { messages: [{ role: "user", content: says }] }, ...kw })));
  const seal = (from: number, to: number): void => {
    for (let n = from; n <= to; n++) put(`h-sealed${n}`, "holdout", `bad ${n}`);
  };
  const bump = (): void => writeFileSync(file("datasets", "dataset.yaml"), `schema_version: 1\ndataset_version: ${++version}\n`);
  /** The plan of a run of the suite as it is now. */
  const planned = async (runId: string, ...argv: string[]): Promise<string[]> => {
    await ok("convert-suite", fx.state, "-o", file("work", "converted.json"), "--split-dir", file("work"));
    const plan = file("work", `plan-${runId}.json`);
    await ok("make-plan", file("work", "converted.json"), "--state-dir", fx.state, "--mode", runId.split("-")[0] as string, "--k", "1",
      "--run-id", runId, "-o", plan, ...argv);
    return ["run-cases", "--plan", plan, "--out", file("reports", runId)];
  };
  const look = async (n: number, ...argv: string[]): Promise<void> => {
    await ok(...await planned(id(n)), ...argv);
  };
  const record = async (command: string, n: number): Promise<JsonValue> => ok("seal-record", command, file("reports", id(n)));
  const archive = ["seal-record", "archive"];
  /** A noise pair, from run `n` on, recorded. */
  const pair = async (n: number): Promise<void> => {
    for (const m of [n, n + 1]) {
      await look(m);
      await record("noise", m);
    }
  };
  /** Candidate `name`'s look and its decision, against the pair begun at `n`. */
  const candidate = async (name: string, n: number, champion: number): Promise<JsonValue> => {
    const about = ["--state-dir", fx.state, "--app", fx.tmp, "--id", name];
    await ok("candidate", "begin", ...about, "prompt.md");
    appendFileSync(join(fx.tmp, "prompt.md"), `${name}\n`);
    await ok("candidate", "diff", ...about);
    fixed = true;
    await look(n, "--baseline-verdicts", stats(id(champion)));
    fixed = false;
    await record("candidate", n);
    const out = await ok("candidate", "gate", ...about, stats(id(champion)), stats(id(n)), "--noise-floor", stats(id(champion)),
      stats(id(champion + 1)));
    await ok("candidate", "revert", ...about);
    writeFileSync(file("candidates", name, "outcome.md"), "done\n");
    return out;
  };
  const step = async (...argv: string[]): Promise<JsonValue> => ok("optimize-plan", fx.state, ...argv);
  const reports = (): string[] => readdirSync(file("reports")).sort();

  beforeEach(() => {
    [fixed, lose, printed, version] = [false, false, "", 0];
    for (const dir of ["datasets/cases", "work", "candidates"]) mkdirSync(file(dir), { recursive: true });
    writeFileSync(file("adapter.yaml"), dumps(makeAdapter(fx.app.baseUrl)));
    writeFileSync(file("profile.yaml"), "schema_version: 1\ncapability_matrix: { answer_quality: { enabled: true, judged: uncalibrated } }\n");
    writeFileSync(join(fx.tmp, "prompt.md"), "Be brief.\n");
    for (const n of [1, 2]) put(`c-train${n}`, "full", `hello ${n}`);
    seal(1, 6);
    bump();
  });
  /** No command printed a sealed case's id. */
  const noIdShown = (): void => assertNotIn("h-sealed", printed);

  test("a sixth look sends nothing and writes nothing; one the ledger names is still finished", async () => {
    for (let n = 1; n <= LOOKS_PER_SEAL; n++) await look(n);
    const [calls, before, had] = [fx.app.calls.length, readText(ledger()), reports()];
    const sixth = await planned(id(6));
    const error = await refused("this seal's 5 looks are spent (5 in ", ...sixth);
    assertIn("write and seal 3 more new case(s)", error);
    assertEqual([fx.app.calls.length, readText(ledger()), reports()], [calls, before, had]);
    await refused("looks are spent", ...sixth, "--not-before", `${new Date(Date.now() + 3_600_000).toISOString().slice(0, 19)}Z`);
    // The fifth, cut off: finished on its own look.
    const path = file("reports", id(5), "results.json");
    const doc = loads(readText(path)) as Dict;
    (doc.get("summary") as Dict).set("status", "running");
    writeFileSync(path, dumps(doc));
    rmSync(file("reports", id(5), "cases", "h-sealed6"), { recursive: true });
    await ok("run-cases", "--plan", file("work", `plan-${id(5)}.json`), "--out", file("reports", id(5)), "--resume");
    assertEqual(readText(ledger()), before);
    // One whose line never reached the ledger takes its look on resuming, so at five it may not.
    writeFileSync(ledger(), before.split("\n").slice(0, 4).join("\n") + "\n" + dumps(pd({ mode: "unseal", reason: "x" })) + "\n");
    await refused("looks are spent", "run-cases", "--plan", file("work", `plan-${id(5)}.json`), "--out", file("reports", id(5)), "--resume");
    // A dry run says so and still prices the run.
    const [rc, dry] = await evalup(...sixth, "--dry-run");
    assertEqual([rc, at(dry, "holdout_looks", "spent"), at(dry, "holdout_looks", "limit")], [0, 6, 5]);
    assertIn("looks are spent", at(dry, "holdout_looks", "refused"));
    assertEqual((at(dry, "cases") as unknown[]).length, 6); // counted, not named
    noIdShown();
  }, 60_000);

  test("of three runs at four looks one starts", async () => {
    for (let n = 1; n <= 4; n++) await look(n);
    const plans = [await planned(id(5)), await planned(id(6)), await planned(id(7))];
    const done = await Promise.all(plans.map(async (argv) => (await evalup(...argv))[0]));
    assertEqual([...done].sort(), [0, 2, 2]);
    assertEqual([lines(), reports().length], [5, 5]);
  }, 60_000);

  test("a run waits for the look another is taking, and counts it", async () => {
    for (let n = 1; n <= 4; n++) await look(n);
    const [argv, calls] = [await planned(id(5)), fx.app.calls.length];
    const fd = openSync(file("datasets"), constants.O_RDONLY | constants.O_DIRECTORY);
    flock(lockLibc("a test") as Libc, fd, LOCK_EX);
    const fifth = evalup(...argv);
    // Its health check comes after its first count of the looks and before the one that takes its own.
    while (fx.app.calls.length === calls) await Bun.sleep(10);
    await Bun.sleep(500);
    appendFileSync(ledger(), dumps(pd({ run_id: "holdout-x", mode: "holdout", reason: "run" })) + "\n");
    closeSync(fd);
    assertEqual((await fifth)[0], 2);
    assertEqual([lines(), reports().includes(id(5))], [5, false]);
  }, 60_000);

  test("a line cut off in its append is its run's own, and resuming that run adds none", async () => {
    await subTests("cut", [40, 200, 330], async (cut) => {
      for (const path of [file("reports"), ledger()]) rmSync(path, { recursive: true, force: true });
      await look(1);
      const whole = readText(ledger());
      await look(2);
      const line = readText(ledger()).slice(whole.length);
      const torn = cut === 330 ? line.slice(0, 15) : line.slice(0, -cut);
      writeFileSync(ledger(), whole + torn);
      assertEqual(at(await step(), "seal", "looks_spent"), 2);
      const path = file("reports", id(2), "results.json");
      const doc = loads(readText(path)) as Dict;
      (doc.get("summary") as Dict).set("status", "running");
      writeFileSync(path, dumps(doc));
      rmSync(file("reports", id(2), "cases", "h-sealed6"), { recursive: true });
      await ok("run-cases", "--plan", file("work", `plan-${id(2)}.json`), "--out", file("reports", id(2)), "--resume");
      assertEqual([at(await step(), "seal", "looks_spent"), lines()], [2, 2]);
      await look(3);
      assertEqual([at(await step(), "seal", "looks_spent"), lines()], [3, 3]);
    });
  }, 90_000);

  test("a look that cannot be recorded leaves no run behind to count as one", async () => {
    writeFileSync(ledger(), "");
    chmodSync(ledger(), 0o444);
    const calls = (): number => fx.app.calls.filter((c) => dumps(c.body).includes("bad")).length;
    for (const n of [1, 2]) await refused("cannot record this run's look", ...await planned(id(n)));
    assertEqual([calls(), reports().filter((name) => name.startsWith("holdout-2026"))], [0, []]);
    chmodSync(ledger(), 0o644);
    await look(1);
    assertEqual(at(await step(), "seal", "looks_spent"), 1);
  }, 60_000);

  test("a plan written by hand that touches the seal in another mode takes looks like any other", async () => {
    const targeted = async (n: number): Promise<string[]> => {
      const argv = await planned(id(n));
      const runId = id(n).replace("holdout", "targeted");
      const doc = loads(readText(argv[2] as string)) as Dict;
      doc.set("mode", "targeted");
      doc.set("run_id", runId);
      writeFileSync(argv[2] as string, dumps(doc));
      return [...argv.slice(0, 4), file("reports", runId)];
    };
    for (let n = 1; n <= 4; n++) await ok(...await targeted(n));
    // As an older evalup left them: no hash in the ledger or the manifests.
    writeFileSync(ledger(), readText(ledger()).split("\n").filter(Boolean).map((line) => {
      const row = loads(line) as Dict;
      row.delete("sealed_cases");
      return dumps(row) + "\n";
    }).join(""));
    for (const name of reports().filter((n) => n.startsWith("targeted-"))) {
      const doc = loads(readText(file("reports", name, "manifest.yaml"))) as Dict;
      for (const c of doc.get("cases") as Dict[]) c.delete("scored_sha256");
      writeFileSync(file("reports", name, "manifest.yaml"), dumps(doc));
    }
    bump();
    await refused("every sealed case was looked at already", ...archive, fx.state);
    rmSync(ledger());
    await ok(...await targeted(5));
    await refused("and 4 holdout run(s) of the same sealed cases", ...await targeted(6));
    await refused("looks are spent", ...await planned(id(6)));
  }, 90_000);

  test("a line added by hand without its newline is still one look", async () => {
    await look(1);
    appendFileSync(ledger(), '{"date": "2026-12-01", "mode": "unseal", "reason": "x"}');
    await look(2);
    assertEqual(lines(), 3);
    for (const line of readText(ledger()).split("\n").filter(Boolean)) loads(line);
  }, 60_000);

  test("a lost ledger, or another one, does not start the count again", async () => {
    for (let n = 1; n <= 3; n++) await look(n);
    renameSync(ledger(), file("datasets", "gone"));
    assertEqual(at(await step(), "seal", "looks_spent"), 3);
    await look(4);
    await look(5);
    await refused("5 looks are spent (2 in ", ...await planned(id(6)));
    await refused("and 5 holdout run(s) of the same sealed cases", ...await planned(id(6), "--holdout-ledger", "datasets/other.jsonl"));
  }, 60_000);

  test("training edits leave the pair, the record, the looks and the decision as they were", async () => {
    await pair(1);
    const edits: [string, () => void][] = [["edited", () => put("c-train1", "full", "another question")],
      ["added", () => put("c-train3", "full", "a new one")], ["deleted", () => rmSync(file("datasets", "cases", "c-train2.yaml"))]];
    for (const [, change] of edits) {
      change();
      bump();
      await refused("every sealed case was looked at already, so this is no new seal: its 2 of 5 looks stay spent", ...archive, fx.state);
    }
    const now = await step();
    assertEqual([at(now, "seal", "noise_runs"), at(now, "seal", "looks_spent"), at(now, "seal", "looks_needed"), at(now, "seal", "spent_for_nothing")],
      [[id(1), id(2)], 2, 1, []]);
    const gate = await candidate("c1", 3, 1);
    assertEqual([at(gate, "keep"), at(gate, "n"), at(gate, "fixed_by_candidate")], [true, 6, 6]);
    assertEqual(lines(), 3);
    noIdShown();
  }, 60_000);

  test("the looks come back for a third of new cases and for nothing less", async () => {
    await pair(1);
    const [was, seen] = [readText(ledger()), readText(file("reports", "holdout-seal.json"))];
    const cases: [string, () => void, string][] = [
      ["a new version alone", () => undefined, "every sealed case was looked at already"],
      ["a note", () => put("h-sealed1", "holdout", "bad 1", { notes: "said again", covers: ["x"] }), "every sealed case"],
      ["fields nothing reads, on every case", () => {
        for (let n = 1; n <= 6; n++) {
          put(`h-sealed${n}`, "holdout", `bad ${n}`, { unit: "x", split: ["holdout", "core"], category: "capability", persona: null, k: 3 });
        }
      }, "every sealed case"],
      ["another id", () => {
        rmSync(file("datasets", "cases", "h-sealed1.yaml"));
        put("h-renamed1", "holdout", "bad 1");
      }, "every sealed case"],
      ["a sealed case taken out", () => rmSync(file("datasets", "cases", "h-sealed6.yaml")), "every sealed case"],
      ["one new", () => seal(7, 7), "only 1 of the 7 sealed cases were never looked at"],
      ["two new", () => seal(7, 8), "only 2 of the 8 sealed cases"],
    ];
    await subTests(([name]) => name, cases, async ([, change, says]) => {
      rmSync(file("datasets", "cases"), { recursive: true });
      mkdirSync(file("datasets", "cases"));
      seal(1, 6);
      change();
      bump();
      await refused(says, ...archive, fx.state);
      assertEqual([readText(ledger()), readText(file("reports", "holdout-seal.json"))], [was, seen]);
    });
    seal(7, 9); // 3 of 9
    bump();
    const out = await ok(...archive, fx.state);
    assertEqual([at(out, "archived"), lines(), existsSync(file("reports", "holdout-seal.json"))], [true, 0, false]);
    // Swapped out and back in, an old case is still an old one, by the archived ledger alone.
    await look(3);
    for (const name of reports()) if (name.startsWith("holdout-2026")) rmSync(file("reports", name), { recursive: true });
    for (const n of [7, 8, 9]) rmSync(file("datasets", "cases", `h-sealed${n}.yaml`));
    bump();
    await refused("every sealed case was looked at already", ...archive, fx.state, "--from-version", String(version - 1));
  }, 90_000);

  test("a seal takes no look while more than two thirds of it was archived with an earlier one", async () => {
    const drop = (...ns: number[]): void => ns.forEach((n) => rmSync(file("datasets", "cases", `h-sealed${n}.yaml`)));
    const archived = async (): Promise<string> => dumps(at(await ok(...archive, fx.state), "notes"));
    for (let n = 1; n <= 5; n++) await look(n);
    drop(1, 2, 3, 4); // out, one new in, archived, and back
    seal(7, 7);
    bump();
    await archived();
    // The archived ledger alone says so.
    for (const name of reports()) if (name.startsWith("holdout-2026")) rmSync(file("reports", name), { recursive: true });
    seal(1, 4);
    bump();
    const calls = fx.app.calls.length;
    const says = await refused("more than two thirds of the 7 sealed cases were in a seal archived before", ...await planned(id(6)));
    assertIn("write and seal 2 more new case(s)", says); // 3 of 9
    assertEqual([fx.app.calls.length, existsSync(file("reports", id(6)))], [calls, false]);
    assertIn("No holdout run starts yet", await archived());
    const next = at(await step(), "next");
    assertEqual([at(next, "step"), at(next, "stop")], ["reseal", true]);
    assertIn("write and seal 2 more new case(s)", at(next, "do"));
    // One fewer than it asks for is refused, and what it asks for goes on with all five.
    seal(8, 8);
    bump();
    await refused("write and seal 1 more new case(s)", ...await planned(id(6)));
    seal(9, 9);
    bump();
    await worksFrom(7, "c1");
  }, 120_000);

  test("a new seal keeps its looks while a third of it is new, whatever is dropped from it", async () => {
    const drop = (n: number): void => rmSync(file("datasets", "cases", `h-sealed${n}.yaml`));
    await look(1);
    seal(7, 9);
    bump();
    await ok(...archive, fx.state);
    await look(2);
    drop(9); // 2 of 8: one replacement is enough, though all of them were looked at
    const says = await refused("more than two thirds of the 8", ...await planned(id(3)));
    assertIn("write and seal 1 more new case(s)", says);
    assertIn("or put back the new cases that were taken out of it", says);
    assertIn("goes on with its 4 look(s)", says);
    assertIn("write and seal 1 more new case(s)", at(await step(), "next", "do"));
    seal(10, 10);
    bump();
    await look(3);
    assertEqual([lines(), at(await step(), "seal", "looks_left")], [2, 3]);
    drop(1); // a bad old one: 3 of 8
    await look(4);
    // Two looks left are too few for a new pair and a candidate, so the plan asks for five more: 0 of 7 are unseen.
    drop(10);
    assertIn("write and seal 1 more", await refused("more than two thirds of the 7", ...await planned(id(5))));
    assertIn("write and seal 4 more", at(await step(), "next", "do"));
  }, 60_000);

  test("a seal archived by an older evalup, which wrote no hashes, is not stopped", async () => {
    await look(1);
    seal(7, 9);
    bump();
    const kept = file("datasets", `holdout-looks-v${version - 1}.jsonl`);
    await ok(...archive, fx.state);
    const row = loads(readText(kept)) as Dict;
    row.delete("sealed_cases");
    writeFileSync(kept, dumps(row) + "\n");
    for (const n of [8, 9]) rmSync(file("datasets", "cases", `h-sealed${n}.yaml`)); // as if only one had been added
    // A line this evalup wrote and lost the end of is another matter: its run's manifest has the hashes.
    const argv = await planned(id(2));
    await refused("more than two thirds of the 7", ...argv);
    const manifest = file("reports", id(1), "manifest.yaml");
    const doc = loads(readText(manifest)) as Dict;
    for (const c of doc.get("cases") as Dict[]) c.delete("scored_sha256");
    writeFileSync(manifest, dumps(doc));
    await ok(...argv);
    assertEqual(at(await step(), "seal", "looks_left"), 4);
  }, 60_000);

  test("a suite with no sealed case is told so, not asked for 0 more", async () => {
    await look(1);
    for (let n = 1; n <= 6; n++) rmSync(file("datasets", "cases", `h-sealed${n}.yaml`));
    bump();
    const says = await refused("the suite has no sealed case", ...archive, fx.state);
    assertIn("write new cases and seal a fifth of the suite", says);
    assertNotIn(" 0 ", says);
    writeFileSync(ledger(), "");
    assertIn("The suite has no sealed case", dumps(at(await ok(...archive, fx.state), "notes")));
  }, 60_000);

  test("the decision counts a lost pass and a case one run lacks, and names neither", async () => {
    put("h-sealed7", "holdout", "fine");
    bump();
    await pair(1);
    lose = true;
    const gate = await candidate("c1", 3, 1);
    lose = false;
    assertEqual([at(gate, "lost_passes", "cases"), at(gate, "cases_only_in_baseline")], [1, 1]);
    assertNotIn("h-sealed", readText(file("candidates", "c1", "holdout-gate.json")));
    // Nor when stats refuses a damaged file.
    const rows = readText(stats(id(3)));
    writeFileSync(stats(id(3)), rows + (rows.split("\n")[0] as string) + "\n");
    const [rc, out] = await evalup("candidate", "gate", "--state-dir", fx.state, "--app", fx.tmp, "--id", "c1", stats(id(1)), stats(id(3)),
      "--noise-floor", stats(id(1)), stats(id(2)));
    assertEqual(rc, 2);
    assertIn("<a sealed case>", at(out, "error"));
    noIdShown();
  }, 60_000);

  test("a plan the runner refuses, or a sealed canary that stops it, names no sealed case", async () => {
    const argv = await planned(id(1));
    const edited = async (change: (first: Dict, doc: Dict) => void, rc: number): Promise<void> => {
      const doc = loads(readText(argv[2] as string)) as Dict;
      change((doc.get("cases") as Dict[])[0] as Dict, doc);
      const path = file("work", "edited.json");
      writeFileSync(path, dumps(doc));
      const [code, out] = await evalup("run-cases", "--plan", path, ...argv.slice(3));
      assertEqual(code, rc, dumps(out));
      assertIn("a sealed", at(out, "error"));
    };
    await edited((c) => c.set("mustcontain", 1), 2);
    await edited((c) => (at(c, "expect", "answer") as Dict).set("must_contain", ["/\\N{DIGIT ONE}/"]), 2);
    // A field no run can read: its refusal came with a later change and named the case.
    await edited((c) => (c.get("expect") as Dict).set("answer", "ok"), 2);
    await edited((c, doc) => doc.set("cases", [c, c]), 2);
    await edited((c) => c.set("split", ["holdout", "canary"]), 4);
    // Nor does resuming that run.
    const [code, out] = await evalup("run-cases", "--plan", file("work", "edited.json"), ...argv.slice(3), "--resume");
    assertEqual(code, 4, dumps(out));
    assertIn("in the run being resumed", at(out, "error"));
    noIdShown();
  }, 60_000);

  test("a grow asks for the cases the next looks need", async () => {
    await pair(1);
    await candidate("c0", 3, 1);
    await ok("convert-suite", fx.state, "-o", file("work", "converted.json"), "--split-dir", file("work"));
    // One case short of the floor, which would be one more; but two looks are left, and a grown seal needs three.
    const suite = at(await step("--usable-floor", "9"), "suite");
    assertEqual([at(suite, "generate"), at(suite, "seal")], [3, 3]);
  }, 60_000);

  test("two runs of one seal are compared on cost whatever a training edit did to the version", async () => {
    await look(1);
    bump();
    await look(2);
    put("h-sealed1", "holdout", "bad and changed");
    bump();
    await look(3);
    const cost = async (n: number): Promise<string> => dumps(await ok("score-cost", file("reports", id(n)), "--baseline", file("reports", id(1))));
    assertNotIn("a different suite", await cost(2));
    assertIn("a different suite", await cost(3));
  }, 60_000);

  test("a run of an older evalup is told apart by the hashes it recorded", async () => {
    await look(1);
    const manifest = file("reports", id(1), "manifest.yaml");
    const older = (keep: string[]): void => {
      const doc = loads(readText(manifest)) as Dict;
      for (const c of doc.get("cases") as Dict[]) for (const key of ["scored_sha256", "content_sha256"]) if (!keep.includes(key)) c.delete(key);
      writeFileSync(manifest, dumps(doc));
      writeFileSync(ledger(), dumps(pd({ run_id: id(1), date: "2026-12-01", mode: "holdout", reason: "run" })) + "\n");
    };
    bump();
    for (const keep of [["content_sha256"], []]) {
      older(keep);
      assertEqual(at(await step(), "seal", "not_recorded"), [id(1)], "it is this seal's");
      await refused("every sealed case", ...archive, fx.state);
    }
    // Changed since under its old id: it cannot be shown to be new. New ids can.
    for (const n of [1, 2, 3]) put(`h-sealed${n}`, "holdout", `other ${n}`);
    await refused("every sealed case", ...archive, fx.state);
    assertEqual(at(await step(), "seal", "spent_for_nothing", 0, "why"), "it is of other sealed cases");
    seal(7, 9);
    await ok(...archive, fx.state);
    // No manifest and no hashes: the owner's word, and the note says it is that.
    writeFileSync(ledger(), dumps(pd({ run_id: id(1), mode: "holdout", reason: "run" })) + "\n");
    rmSync(file("reports", id(1)), { recursive: true });
    bump();
    await refused("--from-version", ...archive, fx.state);
    assertIn("was not checked", dumps(at(await ok(...archive, fx.state, "--from-version", String(version - 1)), "notes")));
  }, 60_000);

  test("a sealed case edited under the same version does not join the old pair", async () => {
    await pair(1);
    put("h-sealed1", "holdout", "changed");
    const argv = await planned(id(3));
    await refused("sealed cases: the baseline ran 6 and this run has 6", ...argv, "--baseline-verdicts", stats(id(1)));
    await ok(...argv);
    await refused("not recorded: its sealed cases are not the record's: ", "seal-record", "candidate", file("reports", id(3)));
    // Its own noise run starts the next record, and the candidates before it still count.
    const doc = loads(readText(file("reports", "holdout-seal.json"))) as Dict;
    doc.set("candidate_runs", ["holdout-x"]);
    writeFileSync(file("reports", "holdout-seal.json"), dumps(doc));
    const next = await record("noise", 3);
    assertEqual([at(next, "seal", "noise_runs"), at(next, "candidate_looks")], [[id(3)], 1]);
  }, 60_000);

  test("the pre-look fix is refused for a seal looked at before a training edit, its ledger lost", async () => {
    await look(1);
    rmSync(ledger());
    bump();
    await refused("or of the same sealed cases", "prelook-fix", fx.state, "--motivated-by", "c-train1", "--transformation",
      '{"statement": "s", "op": "replace_item", "path": "expect.answer.must_contain", "from": "ok", "to": "fine"}');
  }, 60_000);

  // Nobody is stuck: only what a refusal prints is followed, and the new seal keeps a candidate.
  /** `N more new case(s)` and the command a message names. */
  const follow = async (message: string, sealedNow: number): Promise<void> => {
    const add = Number(/write and seal (\d+) more new case\(s\)/.exec(message)?.[1]);
    assertIn("raise dataset_version in datasets/dataset.yaml", message);
    const command = /run `evalup (seal-record archive [^`]+)`/.exec(message)?.[1] as string;
    seal(sealedNow + 1, sealedNow + add);
    bump();
    await ok(...command.split(" "));
    assertEqual(lines(), 0);
  };
  const worksFrom = async (n: number, name: string): Promise<void> => {
    assertEqual(at(await step(), "seal", "looks_left"), 5);
    await pair(n);
    const gate = await candidate(name, n + 2, n);
    assertEqual([at(gate, "keep"), at(gate, "multi_look_false_keep_bound")], [true, loads("0.03")]);
    assertEqual(lines(), 3);
    noIdShown();
  };

  test("not stuck: five looks spent", async () => {
    for (let n = 1; n <= 5; n++) await look(n);
    const says = await refused("looks are spent", ...await planned(id(6)));
    const plan = at(await step(), "next");
    assertEqual(at(plan, "step"), "record-run"); // it can still take the runs; the runner says how to go on
    await follow(says, 6);
    await worksFrom(7, "c1");
  }, 90_000);

  test("not stuck: three spent, and a changed sealed case voids the pair", async () => {
    await pair(1);
    await candidate("c0", 3, 1);
    put("h-sealed1", "holdout", "bad and changed");
    bump();
    const next = at(await step(), "next");
    assertEqual([at(next, "step"), at(next, "stop")], ["reseal", true]);
    await follow(at(next, "do") as string, 6);
    await worksFrom(4, "c1");
  }, 90_000);

  test("not stuck: a grow below a third, by growing on or by taking it back", async () => {
    await pair(1);
    await candidate("c0", 3, 1);
    seal(7, 7);
    bump();
    const says = await refused("only 1 of the 7 sealed cases were never looked at", ...archive, fx.state);
    assertIn("Or take the new cases out of the holdout again", says);
    rmSync(file("datasets", "cases", "h-sealed7.yaml"));
    bump();
    const back = await step();
    assertEqual([at(back, "seal", "noise_runs"), at(back, "seal", "looks_needed"), at(back, "seal", "looks_left")], [[id(1), id(2)], 1, 2]);
    seal(7, 7);
    bump();
    await follow(says, 7);
    await worksFrom(4, "c1");
  }, 90_000);

  test("not stuck: a new seal's run asked for before the archive names the archive, and spends nothing", async () => {
    await pair(1);
    seal(7, 9);
    bump();
    assertEqual(at(await step(), "next", "step"), "archive");
    const says = await refused("this is a new seal with its own 5 looks", ...await planned(id(3)));
    assertEqual([lines(), reports().includes(id(3))], [2, false]);
    await ok(...(/`evalup (seal-record archive [^`]+)`/.exec(says)?.[1] as string).split(" "));
    await worksFrom(3, "c1");
  }, 90_000);

  test("a manifest still carries the hashes older evalups read, and the ledger no id", async () => {
    await look(1);
    const row = at(loads(readText(file("reports", id(1), "manifest.yaml"))), "cases", 0) as Dict;
    const case_ = loads(readFileSync(file("datasets", "cases", "h-sealed1.yaml"), "utf8")) as Dict;
    assertEqual([row.get("content_sha256"), row.get("scored_sha256")], [contentSha256Of(case_), scoredSha256Of(case_)]);
    assertNotIn("h-sealed", readText(ledger()));
    assertIn("(now 0 of 6): write and seal 3 more", howToRenew({ fresh: 0, total: 6 }, "s"));
  }, 60_000);
});
