// The fixture of compare.test.ts and compare_b.test.ts (#317): real runs, made by run_cases against a scripted app on a
// local port, so every file compare reads is one the runner wrote and --verify passes on it. A case's tries are one
// letter each: P answers what the case asks for, F does not, I is a 500 (an infra verdict). R answers it and names another
// route, U holds no answer where the adapter reads it (a case that asks for an answer alone is then unscored).
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type JsonValue, type PyDict, dumps, loads } from "../../scripts/_pyjson.ts";
import { SCRIPTS, at } from "../twins.ts";
import { FakeApp, type FakeReply } from "./http.ts";
import { cli, run } from "./proc.ts";
import { RUNNER, makeAdapter, makeCase, makePlan, pd } from "./runner.ts";

export const BEFORE = "regression-20260901T120000Z";
export const AFTER = "regression-20260902T120000Z";
export const SMOKE = "smoke-20260902T130000Z";
export const LATER = "regression-20260903T120000Z";

type Dict = PyDict<unknown>;
export interface How {
  id?: string;
  k?: number;
  version?: unknown;
  /** manifest_extra, over dataset_version. */
  extra?: Record<string, unknown>;
  /** Over the plan. */
  plan?: Record<string, unknown>;
  /** Over the case of that id. */
  cases?: Record<string, Record<string, unknown>>;
  pii?: unknown;
  /** What the app says for P and F, by case; `<n>` is the try. */
  says?: Record<string, { P?: string; F?: string }>;
  invocation?: Record<string, unknown>;
}

const ask = (id: string): Record<string, unknown> => ({ input: { messages: [{ role: "user", content: `q ${id}` }] } });
/** A conversation of two turns; its tries are its second turn's. */
export const turns = (id: string): Record<string, unknown> => ({ input: { turns: [
  { user: `q ${id} one`, expect: { answer: { must_contain: ["ok"] } } }, { user: `q ${id} two` }] } });

interface Script {
  tries: Record<string, string>;
  says: NonNullable<How["says"]>;
  asked: Map<string, number>;
}

let tmp = "";
let app: FakeApp;
/** One per run, by the path its adapter calls, so runs can be made at the same time. */
const scripts = new Map<string, Script>();
const counter = { n: 0 };

/** The app and a temp directory for a test file: call it once at the top. */
export function compareRuns(): void {
  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-compare-"));
    app = await FakeApp.start((path, body): FakeReply => {
      const script = scripts.get(path);
      if (script === undefined) return [200, pd({ message: "up" }), {}];
      const [, id, turn] = String((body as Dict).get("message")).split(" ") as [string, string, string | undefined];
      const key = `${id} ${turn ?? ""}`;
      const n = script.asked.get(key) ?? 0;
      script.asked.set(key, n + 1);
      const letter = turn === "one" ? "P" : (script.tries[id] as string)[n] ?? "P";
      if (letter === "I") return [500, pd({ message: "boom" }), {}];
      const text = script.says[id]?.[letter as "P" | "F"] ?? (letter === "F" ? "sorry, try <n>" : "ok, try <n>");
      return [200, pd({ [letter === "U" ? "reply" : "message"]: text.replaceAll("<n>", String(n + 1)), domain: letter === "R" ? "other" : "billing" }), {}];
    });
  });
  afterAll(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });
}

/** A new state directory, for runs that must not see another test's. */
export const fresh = (): string => {
  const state = join(tmp, `s${++counter.n}`);
  mkdirSync(join(state, "reports"), { recursive: true });
  return state;
};

/** One real run: each case's tries, in the order given. */
export async function ran(state: string, tries: Record<string, string>, how: How = {}): Promise<string> {
  const id = how.id ?? BEFORE;
  const k = how.k ?? Math.max(...Object.values(tries).map((t) => t.length));
  const path = `/r${++counter.n}`;
  scripts.set(path, { tries, says: how.says ?? {}, asked: new Map() });
  const adapter = makeAdapter(app.baseUrl, { data: { may_contain_pii: how.pii === undefined ? false : how.pii },
    invocation: { endpoint: `POST ${path}`, ...how.invocation } });
  const plan = makePlan(state, app.baseUrl, Object.keys(tries).map((c) => makeCase(c, { ...ask(c), ...how.cases?.[c] })), {
    run_id: id, mode: id.split("-")[0], k, selecting_split: id.startsWith("smoke") ? "smoke" : "full", adapter,
    execution: { timeout_s: 5, max_attempts: 1, backoff_s: [], infra_rate_abort: 1, insecure_tls: false },
    manifest_extra: { dataset_version: how.version ?? 1, judge: { model: null, status: "uncalibrated" }, ...how.extra }, ...how.plan });
  const planPath = join(state, `plan-${id}.json`);
  writeFileSync(planPath, dumps(plan));
  const out = join(state, "reports", id);
  const proc = await run([...cli(RUNNER), "--plan", planPath, "--out", out], { env: { EVAL_USER_ID: "1" }, timeoutS: 120 });
  if (proc.code !== 0) throw new Error(`the run failed: ${proc.code} ${proc.stdout} ${proc.stderr}`);
  return out;
}

export interface Got {
  rc: number;
  text: string;
  out: string;
  doc: JsonValue;
  first: string;
}

/** compare, as text and as JSON: the same exit code, nothing on stderr. */
export async function compare(...argv: string[]): Promise<Got> {
  const call = (extra: string[]) => run([...cli(join(SCRIPTS, "compare")), ...extra, ...argv], { timeoutS: 120 });
  const [text, json] = await Promise.all([call([]), call(["--json"])]);
  expect([text.code, text.stderr, json.stderr]).toEqual([json.code, "", ""]);
  return { rc: text.code, text: text.stdout, out: json.stdout, doc: loads(json.stdout), first: text.stdout.split("\n")[0] as string };
}
export const ids = (doc: JsonValue, key: string): string[] => (at(doc, key) as JsonValue[]).map((x) => (typeof x === "string" ? x : at(x, "case_id") as string));
export const row = (doc: JsonValue, key: string, id: string): JsonValue => (at(doc, key) as JsonValue[]).find((x) => at(x, "case_id") === id) as JsonValue;

export async function gate(after: string, before: string): Promise<{ rc: number; doc: JsonValue }> {
  const proc = await run([...cli(join(SCRIPTS, "gate")), "--json", after, "--baseline", before], { timeoutS: 120 });
  return { rc: proc.code, doc: loads(proc.stdout) };
}
export async function stats(before: string, after: string): Promise<JsonValue> {
  const proc = await run([...cli(join(SCRIPTS, "stats")), ...[before, after].map((d) => join(d, "verdicts_for_stats.jsonl"))]);
  expect(proc.code).toBe(0);
  return loads(proc.stdout);
}
/** The case ids gate calls a regression, or worse than chance explains. */
export const gateBroken = (doc: JsonValue): string[] => ["regressions", "flaky_worse"].flatMap((key) =>
  (at(doc, "baseline", key) as string[]).map((text) => text.split(" ")[0] as string)).sort();
