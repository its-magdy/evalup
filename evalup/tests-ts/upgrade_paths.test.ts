// A state directory made at one scoring version, met by an evalup at the next (0.5.0 moved SCORING_VERSION to 2).
//
// The runner refuses a baseline and a resume of another scoring version. These tests pin the steps around it: the
// holdout decision, the seal record, every place that recommends --resume, and which side of a refused pair is said
// to be the old one. The last test walks one whole upgrade.
import { describe, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HARNESS_VERSION, SCORING_VERSION, THIS_EVALUP, cannotResume, scoredAt, scoringAge, scoringHint } from
  "../scripts/_common.ts";
import { type JsonValue, type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { readText } from "../scripts/_pystr.ts";
import { assertEqual, assertIn, assertNotIn, assertTrue } from "./support/assert.ts";
import { type RunResult, SCRIPTS, cli, run } from "./support/proc.ts";
import { makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";
import { at } from "./twins.ts";

const OLD = SCORING_VERSION - 1;
const NEW = SCORING_VERSION;

type Dict = PyDict<unknown>;

/** Run a CLI: [exit code, its stdout as JSON (or as text), the process]. */
async function tool(name: string, ...argv: (string | number)[]): Promise<[number, JsonValue, RunResult]> {
  const proc = await run([...cli(join(SCRIPTS, `${name}.ts`)), ...argv.map(String)], { timeoutS: 60 });
  return [proc.code, /^\s*\{/.test(proc.stdout) ? loads(proc.stdout) : proc.stdout, proc];
}

/** Change a JSON file in place. */
function edit(path: string, kw: Record<string, unknown>, ...inside: string[]): void {
  const doc = loads(readText(path)) as Dict;
  let target = doc;
  for (const key of inside) target = target.get(key) as Dict;
  for (const [k, v] of Object.entries(kw)) target.set(k, pd(v));
  writeFileSync(path, dumps(doc));
}

/** Every file under `dir` with its sha256, so "nothing was overwritten" is one comparison. */
function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => statSync(join(dir, name)).isFile())
    .sort()
    .map((name) => `${name} ${createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")}`);
}

const errorOf = (out: JsonValue): string => at(out, "error") as string;

describe("ScoringSides", () => {
  test("a record's side of this evalup's scoring version, and what it was scored at", () => {
    const table: [Record<string, unknown>, string, string][] = [
      [{ scoring_version: NEW }, "current", `scoring_version ${NEW}`],
      [{ scoring_version: OLD, harness_version: "0.4.1" }, "older", `scoring_version ${OLD}`],
      [{ scoring_version: NEW + 1 }, "newer", `scoring_version ${NEW + 1}`],
      [{ harness_version: "0.1.0" }, "older", "scoring_version 1 (inferred from harness_version '0.1.0')"],
      [{ harness_version: "0.0.9" }, "older", "harness_version '0.0.9', whose scoring version is unknown"],
      [{ scoring_version: "2" }, "older", "no readable scoring version: scoring_version is '2', not an integer"],
    ];
    for (const [record, age, words] of table) {
      assertEqual(scoringAge(pd(record)), age, dumps(pd(record)));
      assertEqual(scoredAt(pd(record)), words);
      assertEqual(cannotResume(pd(record)) === null, age === "current", dumps(pd(record)));
    }
    assertEqual([at(THIS_EVALUP, "scoring_version"), at(THIS_EVALUP, "harness_version")], [NEW, HARNESS_VERSION]);
  });

  test("the hint names the side that is old", () => {
    const [old, now, later] = [OLD, NEW, NEW + 1].map((v) => pd({ scoring_version: v }));
    assertIn("The baseline is the old one. ", scoringHint(old, now));
    assertIn("evalup pin-baseline", scoringHint(old, now));
    assertIn("the run being gated is the old one: run it again with this evalup", scoringHint(now, old));
    assertNotIn("pin-baseline", scoringHint(now, old));
    assertIn("the baseline is from a newer evalup than this one, so update evalup", scoringHint(later, now));
    assertIn("the run being gated is from a newer evalup", scoringHint(old, later));
    // Neither is this evalup's: both runs are made again, and no side is called the old one.
    const unknown = pd({ harness_version: "0.0.9" });
    assertTrue(scoringHint(unknown, old).startsWith("Runs of two scoring versions never compare: run `regression`"));
    assertIn("measure a new noise pair", scoringHint(old, now, true));
    assertIn("3 of the seal's 5 looks", scoringHint(old, now, true));
    assertIn("update evalup", scoringHint(later, now, true));
  });
});

describe("OldStateNewEvalup", () => {
  const fx = runnerFixture();
  const reports = (...parts: string[]): string => join(fx.state, "reports", ...parts);
  const ledger = (): string => join(fx.state, "datasets", "holdout-looks.jsonl");
  const looks = (): number => readText(ledger()).split("\n").filter(Boolean).length;

  const TRAINING = [makeCase("c-0001", { split: ["full"] }), makeCase("c-0002", { split: ["full"] })];
  const SEALED = [makeCase("h-0001", { split: ["holdout"] }), makeCase("h-0002", { split: ["holdout"] })];

  const planOf = (runId: string, datasetVersion = 1): Dict => {
    const mode = runId.split("-")[0] as string;
    return makePlan(fx.state, fx.app.baseUrl, mode === "holdout" ? SEALED : TRAINING, {
      run_id: runId, mode, selecting_split: mode === "holdout" ? "holdout" : "full",
      manifest_extra: { dataset_version: datasetVersion, judge: { model: null, status: "uncalibrated" } },
    });
  };

  /** A finished run, made by the runner. */
  const made = async (runId: string, datasetVersion = 1, ...extraArgv: string[]): Promise<string> => {
    const [rc, , proc] = await fx.invoke(planOf(runId, datasetVersion), { extraArgv });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    return reports(runId);
  };

  /** What an older evalup would have written there. */
  const scoredAtVersion = (runDir: string, version: number): string => {
    for (const name of ["manifest.yaml", "results.json"]) {
      edit(join(runDir, name), { scoring_version: version, harness_version: version === NEW ? HARNESS_VERSION : "0.4.1" });
    }
    return runDir;
  };

  /** Killed: results.json still says `running`. */
  const cutOff = (runDir: string): string => {
    edit(join(runDir, "results.json"), { status: "running" }, "summary");
    edit(join(runDir, "results.json"), { exit_code: null });
    return runDir;
  };

  test("gate says which side of a refused pair is old", async () => {
    const baseline = await made("regression-20260901T120000Z");
    const current = await made("regression-20260902T120000Z");
    const gate = async (): Promise<string> => {
      const [rc, out, proc] = await tool("gate", current, "--baseline", baseline, "--json");
      assertEqual(rc, 2, proc.stdout + proc.stderr);
      return errorOf(out);
    };
    scoredAtVersion(baseline, OLD);
    let error = await gate();
    assertIn(`scoring_version: baseline ${OLD}, this run ${NEW}. The baseline is the old one.`, error);
    assertIn("evalup pin-baseline reports/<run-id>", error);

    scoredAtVersion(baseline, NEW);
    scoredAtVersion(current, OLD);
    error = await gate();
    assertIn(`scoring_version: baseline ${NEW}, this run ${OLD}. `, error);
    assertIn("the run being gated is the old one: run it again with this evalup (a new run id), or pass a baseline of " +
      "its own scoring version.", error);
    assertNotIn("pin-baseline", error);

    // The advice holds: a baseline of the old run's own version is taken.
    scoredAtVersion(baseline, OLD);
    assertEqual((await tool("gate", current, "--baseline", baseline, "--json"))[0], 0);
  });

  test("a baseline from a newer evalup is not told to re-pin", async () => {
    const baseline = scoredAtVersion(await made("regression-20260901T120000Z"), NEW + 1);
    const [rc, out] = await fx.invoke(planOf("regression-20260902T120000Z"),
      { extraArgv: ["--baseline-verdicts", join(baseline, "verdicts_for_stats.jsonl")] });
    assertEqual(rc, 2);
    assertIn("the baseline is from a newer evalup than this one, so update evalup, then try again.", errorOf(out));
    assertNotIn("pin-baseline", errorOf(out));
  });

  test("nothing recommends resuming a run of another scoring version", async () => {
    const holdout = "holdout-20260901T120000Z";
    const training = "regression-20260901T120000Z";
    for (const id of [holdout, training]) scoredAtVersion(cutOff(await made(id)), OLD);
    const before = tree(fx.state);
    const spent = "Its holdout look stays spent, and a new holdout run spends another of the seal's 5 (optimize needs 3: " +
      "a new noise pair and a candidate); with too few left, reseal first (/evalup:analyze --unseal).";
    for (const id of [holdout, training]) {
      const why = `was started under different verdict rules (scoring_version ${OLD}; this evalup scores at ` +
        `scoring_version ${NEW}), so it cannot be resumed: one run never mixes two. Start a new run id with this evalup.` +
        (id === holdout ? ` ${spent}` : "");
      // wait-run, which every skill asks when a run was cut off.
      let [rc, out, proc] = await tool("wait_run", reports(id), "--timeout-s", 5);
      assertEqual(rc, 4, proc.stdout + proc.stderr);
      assertEqual(at(out, "cannot_resume"), `this run ${why}`);
      for (const key of ["resume", "plan_note", "holdout_look"]) assertNotIn(key, out);
      // The runner, resumed or not.
      let payload: JsonValue;
      [rc, payload] = await fx.invoke(planOf(id), { extraArgv: ["--resume"] });
      assertEqual([rc, errorOf(payload)], [2, `--resume: ${id} ${why}`]);
      [rc, payload] = await fx.invoke(planOf(id));
      assertEqual([rc, errorOf(payload)], [2, `--out ${reports(id)} is not empty; the run there ${why}`]);
      // pin-baseline leaves the question to wait-run.
      [rc, out, proc] = await tool("pin_baseline", reports(id));
      assertEqual(rc, 2, proc.stdout);
      assertNotIn("--resume", errorOf(out));
    }
    assertEqual(tree(fx.state), before);
    assertEqual(looks(), 1);
  });

  test("a killed run of a newer evalup says to update, and a rate-limited one still names its wait", async () => {
    const runDir = scoredAtVersion(cutOff(await made("regression-20260901T120000Z")), NEW + 1);
    edit(join(runDir, "manifest.yaml"), { invocation: { mode: "http", rate_limit: { min_interval_s: 60 } } });
    const [rc, out] = await tool("wait_run", runDir, "--timeout-s", 5);
    assertEqual(rc, 4);
    assertIn("Start a new run id with this evalup, or update evalup to finish it.", at(out, "cannot_resume"));
    assertIn("not_before", out);
  });
});
