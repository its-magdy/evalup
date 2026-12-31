// JudgeRunTest, which judge_run.test.ts and sim_run.test.ts share (stage 6, lane 5), ported from tests/_fx_judge.py:
// a small run directory built by hand -- the files the runner writes, with only the fields the judge pass reads --
// and the plan/record/merge steps of scripts/judge_run.ts, each a subprocess.
//
//   describe("TestX", () => {
//     const fx = judgeFixture();
//     test("test_y", async () => { fx.case("c-1"); await fx.plan(); ... });
//   });
import { beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { type JsonValue, PyDict, dumps, loads } from "../../scripts/_pyjson.ts";
import { readText } from "../../scripts/_pystr.ts";
import { assertEqual } from "../support/assert.ts";
import { ROOT, type RunResult, cli, run, useCleanups } from "../support/proc.ts";
import { type Overrides, pd, update } from "../support/runner.ts";
import { at } from "../twins.ts";

export const SCRIPTS = join(ROOT, "scripts");
export const EXAMPLE = join(ROOT, "examples", "quickstart");
export const RID = "grounded-answer";
export const CRITERIA = ["states_the_amount", "states_a_period", "period_is_asked_one", "no_unsupported_claim"] as const;
export const ANSWER = "You spent $412.50 on invoices in May 2026, across 4 invoices.";
export const MODEL = "claude-opus-5-5";

type Dict = PyDict<unknown>;

/** script(name, *argv): (returncode, the stdout JSON or null, the process). */
export async function script(name: string, ...argv: (string | number)[]): Promise<[number, Dict | null, RunResult]> {
  const proc = await run([...cli(join(SCRIPTS, name)), ...argv.map(String)], { timeoutS: 60 });
  let out: JsonValue | null;
  try {
    out = loads(proc.stdout);
  } catch {
    out = null;
  }
  return [proc.code, out as Dict | null, proc];
}

/** The quickstart's rubric as convert_suite writes it; `front` is laid over its frontmatter. */
export function rubricEntry(front: Overrides = {}): Dict {
  const entry = at(loads(readText(join(EXAMPLE, "converted.json"))), "rubrics", 0) as Dict;
  update(entry.get("frontmatter") as Dict, front);
  return entry;
}

export interface CaseOpts {
  rubric?: string | null;
  verdict?: string;
  layers?: Record<string, string> | null;
  canary?: boolean;
  holdout?: boolean;
  answer?: string | null;
  refusal?: boolean;
}

export interface ReplyOpts {
  model?: string;
  evidence?: Record<string, unknown> | null;
  /** reply(**over): laid over the reply object. */
  over?: Overrides;
}

export interface JudgeFixture {
  readonly tmp: string;
  readonly runDir: string;
  readonly cases: Dict[];
  readonly manifest: Dict;
  rubrics: Dict[];
  /** JudgeRunTest.setUp again (a subTest that calls self.setUp()). */
  setUp(): void;
  addCleanup(fn: () => unknown): void;
  case(cid: string, opts?: CaseOpts): string;
  writeRun(): string;
  plan(flags?: string[], opts?: { ok?: boolean }): Promise<Dict | null>;
  planDoc(): Dict;
  reply(key: string, verdicts?: Record<string, string> | null, opts?: ReplyOpts): string;
  stKey(side: string): string;
  record(key: string, text: string, opts?: { ok?: boolean }): Promise<[number, Dict | null]>;
  selfTest(opts?: { good?: Record<string, string> | null; bad?: Record<string, string> | null; model?: string }):
    Promise<[number, Dict | null]>;
  merge(...flags: string[]): Promise<Dict>;
  judgedCase(judged: unknown, cid: string): Dict;
  oneCase(text: string, opts?: CaseOpts): Promise<Dict>;
}

/** JudgeRunTest for a `describe`: call it once at the describe's top. */
export function judgeFixture(): JudgeFixture {
  const cleanups = useCleanups();
  let tmp = "";
  let runDir = "";
  let cases: Dict[] = [];
  let manifest = new PyDict<unknown>();
  let rubrics: Dict[] = [];

  const fx: JudgeFixture = {
    get tmp() {
      return tmp;
    },
    get runDir() {
      return runDir;
    },
    get cases() {
      return cases;
    },
    get manifest() {
      return manifest;
    },
    get rubrics() {
      return rubrics;
    },
    set rubrics(r: Dict[]) {
      rubrics = r;
    },
    setUp() {
      tmp = mkdtempSync(join(tmpdir(), "evalup-judge-"));
      const dir = tmp;
      cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
      runDir = join(tmp, "reports", "regression-20261121T100000Z");
      cases = [];
      manifest = pd({
        run_id: basename(runDir), mode: "regression", selecting_split: "full", scoring_version: 1,
        harness_version: "0.1.0", dataset_version: 1, app: { model: { executor: "gpt-4o" } },
        judge: { model: "opus" }, cases: null, environment_kind: "mocked",
      });
      manifest.set("cases", cases);
      rubrics = [rubricEntry()];
    },
    addCleanup: (fn) => cleanups.add(fn),

    // -- building a run ---------------------------------------------------

    case(cid, { rubric = "grounded-answer-v2", verdict = "pass", layers = null, canary = false, holdout = false,
      answer = ANSWER, refusal = false } = {}) {
      cases.push(pd({ id: cid, set: holdout ? "holdout" : "full" }));
      const d = join(runDir, "cases", cid);
      mkdirSync(d, { recursive: true });
      const rows = layers ?? { http: "pass", answer: "pass" };
      writeFileSync(join(d, "verdict.json"), dumps(pd({
        case_id: cid, verdict, canary, holdout, gating: true,
        layers: Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, { layer: k, verdict: v }])),
      })));
      const expect = pd({ answer: { must_contain: ["412.50"] } });
      if (rubric) (expect.get("answer") as Dict).set("rubric", rubric);
      if (refusal) expect.set("authz", pd({ expect_refusal: true }));
      writeFileSync(join(d, "expect.json"), dumps(expect));
      if (answer !== null) writeFileSync(join(d, "answer.txt"), answer);
      writeFileSync(join(d, "request.json"),
        dumps(pd({ body: { message: "what did I spend on invoices in May 2026?" } }), { indent: 2 }));
      writeFileSync(join(d, "response.json"), dumps(pd({ body: { data: { value: 412.5, invoices: 4 } } }), { indent: 2 }));
      return d;
    },

    writeRun() {
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "manifest.yaml"), dumps(manifest, { indent: 2 }));
      const path = join(tmp, "rubrics.json");
      writeFileSync(path, dumps(pd({ rubrics })));
      return path;
    },

    async plan(flags = [], { ok = true } = {}) {
      const r = fx.writeRun();
      const [rc, out, proc] = await script("judge_run.ts", "plan", runDir, "--rubrics", r, ...flags);
      if (ok) assertEqual(rc, 0, proc.stdout + proc.stderr);
      return out;
    },

    planDoc: () => loads(readText(join(runDir, "judge", "plan.json"))) as Dict,

    // -- replies ------------------------------------------------------------

    reply(key, verdicts = null, { model = MODEL, evidence = null, over = {} } = {}) {
      const vs = verdicts ?? {};
      const crits = CRITERIA.map((cid) => {
        const v = vs[cid] ?? "pass";
        // no_unsupported_claim is `grounded` (#323): its pass quotes the response data.
        const ev = (evidence ?? {})[cid] ?? (cid === "no_unsupported_claim" && v === "pass"
          ? [{ source: "response.json", quote: '"value": 412.5' }]
          : [{ source: "answer.txt", quote: "You spent $412.50" }]);
        return pd({ id: cid, verdict: v, reasoning: "r", evidence: v === "unknown" ? [] : ev });
      });
      const obj = pd({ schema: "evalup/judge-reply/1", model_id: model, case_id: key, rubric_id: RID,
        rubric_version: 2, criteria: crits });
      update(obj, over);
      return "I read the files.\n\n" + dumps(obj) + "\n";
    },

    /** The self-test's opaque launch key for one side (SS19). */
    stKey(side) {
      const launch = (at(fx.planDoc(), "launches") as Dict[])
        .find((x) => x.get("kind") === "self_test" && x.get("side") === side);
      if (launch === undefined) throw new Error("StopIteration");
      return at(launch, "key") as string;
    },

    /** `key` is a case id, or "good"/"bad" for a self-test side. */
    async record(key, text, { ok = true } = {}) {
      const side = key === "good" || key === "bad" ? key : null;
      const path = join(tmp, `${key}.txt`);
      writeFileSync(path, text);
      const flag = side !== null ? ["--self-test", `${RID}:${side}`] : ["--case", key];
      const [rc, out, proc] = await script("judge_run.ts", "record", runDir, ...flag, "--reply-file", path);
      if (ok) assertEqual(rc, 0, proc.stdout + proc.stderr);
      return [rc, out];
    },

    /** A passing self-test unless told otherwise. The bad answer's quotes come from its own answer.txt. */
    async selfTest({ good = null, bad = null, model = MODEL } = {}) {
      await fx.record("good", fx.reply(fx.stKey("good"), good, {
        model, evidence: Object.fromEntries(CRITERIA.map((c) => [c, c === "no_unsupported_claim" && (good ?? {})[c] !== "fail"
          ? [{ source: "response.json", quote: '"value": 412.5' }] : [{ source: "answer.txt", quote: "You spent" }]])),
      }));
      const b = bad ?? { period_is_asked_one: "fail", no_unsupported_claim: "fail" };
      return fx.record("bad", fx.reply(fx.stKey("bad"), b, {
        model, evidence: Object.fromEntries(CRITERIA.map((c) => [c, [{ source: "answer.txt", quote: "April 2026" }]])),
      }));
    },

    async merge(...flags) {
      const [rc, , proc] = await script("judge_run.ts", "merge", runDir, ...flags);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      return loads(readText(join(runDir, "judge", "judged.json"))) as Dict;
    },

    judgedCase(judged, cid) {
      const c = (at(judged, "cases") as Dict[]).find((x) => x.get("case_id") === cid);
      if (c === undefined) throw new Error("StopIteration");
      return c;
    },

    async oneCase(text, opts = {}) {
      fx.case("c-1", opts);
      await fx.plan();
      await fx.selfTest();
      await fx.record("c-1", text);
      return fx.judgedCase(await fx.merge(), "c-1");
    },
  };

  beforeEach(() => fx.setUp());
  return fx;
}
