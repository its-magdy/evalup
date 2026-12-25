// A state directory made at one scoring version, met by an evalup at the next (0.5.0 moved SCORING_VERSION to 2, 0.6.0 to 3).
//
// The runner refuses a baseline and a resume of another scoring version. These tests pin the steps around it: the
// holdout decision, the seal record, every place that recommends --resume, and which side of a refused pair is said
// to be the old one. The last test walks one whole upgrade.
import { beforeEach, describe, test } from "bun:test";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from
  "node:fs";
import { join } from "node:path";
import { HARNESS_VERSION, SCORING_VERSION, THIS_EVALUP, cannotResume, scoredAt, scoringAge, scoringHint } from
  "../scripts/_common.ts";
import { LOCK_EX, flock, lockLibc } from "../scripts/_flock.ts";
import { type JsonValue, type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { float } from "../scripts/_pynum.ts";
import { pyRepr, readText } from "../scripts/_pystr.ts";
import { assertEqual, assertFalse, assertIn, assertNotIn, assertTrue, subTests } from "./support/assert.ts";
import { ROOT, type RunResult, SCRIPTS, cli, run, useCleanups } from "./support/proc.ts";
import { makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";
import { shlexSplit } from "./fixtures/lane1-util.ts";
import { tempDir } from "./fixtures/lane6-util.ts";
import { at } from "./twins.ts";

const EVALUP = join(ROOT, "bin", "evalup");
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

/** Both are in the text, in this order. */
function before(text: string, first: string, then: string): void {
  assertIn(first, text);
  assertIn(then, text);
  assertTrue(text.indexOf(first) < text.indexOf(then), `${first} comes before ${then}`);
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
    // A seal record already at this version has a champion run to pass; its whole pair takes no new one.
    assertIn("says scoring_version_current, pass the champion_run it names; otherwise measure", scoringHint(old, now, true));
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
    const spent = "Its holdout look stays spent, and a new holdout run spends another of the seal's 5, so start one only if the seal still lacks it (evalup seal-record show reports); with too few left " +
      "for a whole noise pair and a candidate, reseal first (/evalup:analyze --unseal).";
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
    assertIn("Update evalup to finish it, or start a new run id with this evalup.", at(out, "cannot_resume"));
    assertIn("not_before", out);
  });

  // What a manifest.yaml nobody can read holds, and the words that name it.
  const BROKEN: [string, string | null, string][] = [
    ["absent", null, "has no manifest.yaml"],
    ["empty", "", "Expecting value"],
    ["cut off", '{"run_id": "x"', "delimiter"],
    ["a list", "[]\n", "not a JSON object"],
    ["nested too deeply", "[".repeat(100_000), "nested too deeply to parse"],
  ];

  test("a cut-off run whose manifest cannot be read is not told to resume, by wait-run or the runner", async () => {
    const [holdout, training] = ["holdout-20260901T120000Z", "regression-20260901T120000Z"] as const;
    for (const id of [holdout, training]) cutOff(await made(id));
    await subTests(([label]) => label, BROKEN, async ([, text, says]) => {
      for (const id of [holdout, training]) {
        const path = reports(id, "manifest.yaml");
        if (text === null) rmSync(path, { force: true });
        else writeFileSync(path, text);
        const before = tree(fx.state);
        let [rc, out, proc] = await tool("wait_run", reports(id), "--timeout-s", 5);
        assertEqual(rc, 4, proc.stdout + proc.stderr);
        for (const key of ["resume", "plan_note", "holdout_look"]) assertNotIn(key, out);
        const why = at(out, "cannot_resume") as string;
        assertTrue(why.startsWith("this run "), why);
        assertIn(says, why);
        assertIn("so it cannot be resumed", why);
        assertIn("Start a new run id", why);
        assertEqual(why.includes("Its holdout look"), id === holdout, why);
        // The runner says the same thing, resumed or not.
        const rest = why.slice("this run ".length);
        let payload: JsonValue;
        [rc, payload, proc] = await fx.invoke(planOf(id), { extraArgv: ["--resume"] });
        assertEqual([rc, errorOf(payload)], [2, `--resume: ${id} ${rest}`], proc.stderr);
        [rc, payload, proc] = await fx.invoke(planOf(id));
        assertEqual([rc, errorOf(payload)], [2, `--out ${reports(id)} is not empty; the run there ${rest}`], proc.stderr);
        assertEqual(tree(fx.state), before);
      }
    });
    assertEqual(looks(), 1);
    // What it says to do works: a new run id, one more look for the holdout run.
    await made("regression-20260902T120000Z");
    await made("holdout-20260902T120000Z");
    assertEqual(looks(), 2);
  });

  test("a baseline whose manifest is nested too deeply is refused, not a crash", async () => {
    const baseline = await made("regression-20260901T120000Z");
    writeFileSync(join(baseline, "manifest.yaml"), "[".repeat(100_000));
    const [rc, out, proc] = await fx.invoke(planOf("regression-20260902T120000Z"),
      { extraArgv: ["--baseline-verdicts", join(baseline, "verdicts_for_stats.jsonl")] });
    assertEqual(rc, 2, proc.stderr);
    assertIn("--baseline-verdicts must sit beside its run's manifest.yaml", errorOf(out));
  });

  test("a whole upgrade: every old step refuses or guides, and the way it names works", async () => {
    // The state an older evalup left: a pinned baseline, a whole noise pair, one candidate look, one cut-off holdout run.
    writeFileSync(join(fx.tmp, "prompt.md"), "Be brief.\n");
    const oldPin = await made("regression-20260901T120000Z");
    const [noiseA, noiseB, oldCandidate, cut] = [
      await made("holdout-20260901T130000Z"), await made("holdout-20260901T140000Z"),
      await made("holdout-20260901T150000Z"), cutOff(await made("holdout-20260901T160000Z")),
    ] as [string, string, string, string];
    const ok = async (name: string, ...argv: (string | number)[]): Promise<JsonValue> => {
      const [rc, out, proc] = await tool(name, ...argv);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      return out;
    };
    const refused = async (says: string, name: string, ...argv: (string | number)[]): Promise<void> => {
      const [rc, out, proc] = await tool(name, ...argv);
      assertEqual(rc, 2, `${name} ${argv.join(" ")}: ${proc.stdout}${proc.stderr}`);
      assertIn(says, errorOf(out));
    };
    await ok("pin_baseline", oldPin, "--allow-ungated");
    for (const [command, runDir] of [["noise", noiseA], ["noise", noiseB], ["candidate", oldCandidate]] as const) {
      await ok("seal_record", command, runDir);
    }
    const oldRuns = [oldPin, noiseA, noiseB, oldCandidate, cut];
    for (const runDir of oldRuns) scoredAtVersion(runDir, OLD);
    edit(reports("baseline.json"), { scoring_version: OLD });
    edit(reports("holdout-seal.json"), { scoring_version: OLD });
    writeFileSync(join(fx.state, "datasets", "dataset.yaml"), "schema_version: 1\ndataset_version: 1\n");
    assertEqual(looks(), 4);
    const old = tree(fx.state);
    const stats = (runDir: string): string => join(runDir, "verdicts_for_stats.jsonl");
    const about = ["--state-dir", fx.state, "--app", fx.tmp, "--id"];
    const decide = (id: string, champion: string, candidate: string, a: string, b: string): (string | number)[] =>
      ["gate", ...about, id, stats(champion), stats(candidate), "--noise-floor", stats(a), stats(b), "--candidate-looks", 1];

    // What optimize checks first: both are old, and the record still opens.
    const show = await ok("seal_record", "show", reports());
    assertEqual([at(show, "scoring_version_current"), at(show, "pair_whole")], [false, true]);
    assertEqual(at(loads(readText(reports("baseline.json"))), "scoring_version"), OLD);
    // Old runs still verify, and gate against their own.
    await ok("run_cases", "--verify", oldPin);
    await ok("gate", oldPin);
    // The cut-off run: never resumed, by either road.
    const [rc4, waited] = await tool("wait_run", cut, "--timeout-s", 5);
    assertEqual(rc4, 4);
    assertIn("Its holdout look stays spent", at(waited, "cannot_resume"));
    const attempt = async (says: string, runId: string, ...extraArgv: string[]): Promise<void> => {
      const [rc, payload, proc] = await fx.invoke(planOf(runId), { extraArgv });
      assertEqual(rc, 2, proc.stdout + proc.stderr);
      assertIn(says, errorOf(payload));
    };
    await attempt("cannot be resumed", "holdout-20260901T160000Z", "--resume");
    // A diff against the old pin, and a candidate's look against the old champion, before any spend.
    await attempt("The baseline is the old one. ", "regression-20260902T120000Z", "--baseline-verdicts", stats(oldPin));
    await attempt("measure a new noise pair on the unedited app", "holdout-20260902T120000Z", "--baseline-verdicts",
      stats(noiseA));
    await refused("so no later run could be diffed against it", "pin_baseline", oldPin, "--allow-ungated");
    for (const [command, runDir] of [["noise", noiseA], ["candidate", oldCandidate], ["keep", oldCandidate]] as const) {
      await refused("Its look stays spent", "seal_record", command, runDir);
    }
    await refused("cannot be resumed", "seal_record", "noise", cut);
    assertEqual(tree(fx.state), old, "a refusal wrote something");
    await ok("candidate", "begin", ...about, "c1", "prompt.md");
    await refused(`this evalup's is ${NEW}`, "candidate", ...decide("c1", noiseA, oldCandidate, noiseA, noiseB));
    assertFalse(existsSync(join(fx.state, "candidates", "c1", "holdout-gate.json")));

    // The way on. Four of five looks are spent, so it is the reseal: a new dataset_version, and the archive.
    const oldLedger = readText(ledger());
    const oldRecord = readText(reports("holdout-seal.json"));
    writeFileSync(join(fx.state, "datasets", "dataset.yaml"), "schema_version: 1\ndataset_version: 2\n");
    await ok("seal_record", "archive", fx.state);
    assertEqual(readText(join(fx.state, "datasets", "holdout-looks-v1.jsonl")), oldLedger);
    assertEqual(readText(reports("holdout-seal-v1.json")), oldRecord);
    assertEqual(looks(), 0);
    // A new pin on the unchanged champion, then the new pair, a candidate and the decision.
    const newPin = await made("regression-20260903T120000Z", 2);
    const pinned = await ok("pin_baseline", newPin, "--allow-ungated");
    assertIn("regression-20260901T120000Z", dumps(pinned), "the pin it replaced is named");
    await made("regression-20260904T120000Z", 2, "--baseline-verdicts", stats(newPin));
    const [a, b] = [await made("holdout-20260903T130000Z", 2), await made("holdout-20260903T140000Z", 2)] as const;
    await ok("seal_record", "noise", a);
    await ok("seal_record", "noise", b);
    const c = await made("holdout-20260903T150000Z", 2, "--baseline-verdicts", stats(a));
    await ok("seal_record", "candidate", c);
    // One old run among the new ones is still refused; the new four decide.
    await refused(`(noise run): scoring_version ${OLD}`, "candidate", ...decide("c1", a, c, noiseA, b));
    await ok("candidate", ...decide("c1", a, c, a, b));
    assertIn("keep", loads(readText(join(fx.state, "candidates", "c1", "holdout-gate.json"))));
    assertEqual(looks(), 3);

    // Every file of every old run is what it was.
    const now = new Set(tree(fx.state));
    const names = oldRuns.map((runDir) => `reports/${runDir.split("/").at(-1) as string}/`);
    for (const line of old) if (names.some((name) => line.startsWith(name))) assertTrue(now.has(line), line);
  });
});

describe("ALoopAcrossInterruptedNoiseRuns", () => {
  let fixed = false;
  const fx = runnerFixture(() => [200, pd({ message: fixed ? "ok" : "no" }), {}]);
  const reports = (...parts: string[]): string => join(fx.state, "reports", ...parts);
  const looks = (): number => readText(join(fx.state, "datasets", "holdout-looks.jsonl")).split("\n").filter(Boolean).length;
  const stats = (id: string): string => reports(id, "verdicts_for_stats.jsonl");
  const cases = (prefix: string, split: string): Dict[] =>
    Array.from({ length: 8 }, (_, i) => makeCase(`${prefix}-${i}`, { split: [split] }));

  /** A run through bin/evalup, from the plan where make-plan leaves it, so wait-run can name it. */
  const evalup = async (...argv: string[]): Promise<[number, JsonValue]> => {
    const proc = await run([EVALUP, ...argv], { env: { EVAL_USER_ID: "1" }, timeoutS: 60 });
    return [proc.code, /^\s*\{/.test(proc.stdout) ? loads(proc.stdout) : proc.stdout + proc.stderr];
  };
  const ok = async (...argv: string[]): Promise<JsonValue> => {
    const [rc, out] = await evalup(...argv);
    assertEqual(rc, 0, `${argv.join(" ")}: ${dumps(out)}`);
    return out;
  };
  const made = async (id: string, ...argv: string[]): Promise<void> => {
    const sealed = id.startsWith("holdout");
    const plan = makePlan(fx.state, fx.app.baseUrl, cases(sealed ? "h" : "c", sealed ? "holdout" : "full"), {
      run_id: id, mode: sealed ? "holdout" : "regression", selecting_split: sealed ? "holdout" : "full" });
    mkdirSync(join(fx.state, "work"), { recursive: true });
    writeFileSync(join(fx.state, "work", "plan.json"), dumps(plan));
    await ok("run-cases", "--plan", join(fx.state, "work", "plan.json"), "--out", reports(id), ...argv);
  };
  /** Killed after its fifth case. */
  const cutOff = (id: string): void => {
    edit(reports(id, "results.json"), { status: "running" }, "summary");
    edit(reports(id, "results.json"), { exit_code: null });
    for (const n of [5, 6, 7]) rmSync(reports(id, "cases", `h-${n}`), { recursive: true });
  };
  /** Runs the `resume` wait-run prints, word for word. */
  const resume = async (id: string): Promise<void> => {
    const [rc, out] = await evalup("wait-run", reports(id), "--timeout-s", "5");
    assertEqual(rc, 4, dumps(out));
    const [name, ...argv] = shlexSplit(at(out, "resume") as string);
    assertEqual(name, "evalup");
    await ok(...argv);
  };

  test("three looks spent and a cut-off noise run, then four and another: both finish, and the fifth look keeps", async () => {
    fixed = false;
    writeFileSync(join(fx.tmp, "prompt.md"), "Be brief.\n");
    // An older evalup spent two looks, on a pair that is void now.
    for (const id of ["holdout-20260901T120000Z", "holdout-20260901T130000Z"]) {
      await made(id);
      await ok("seal-record", "noise", reports(id));
      for (const name of ["manifest.yaml", "results.json"]) edit(reports(id, name), { scoring_version: OLD });
    }
    edit(reports("holdout-seal.json"), { scoring_version: OLD });
    const [pin, a, b, c, trained] = ["regression-20260902T110000Z", "holdout-20260902T120000Z", "holdout-20260902T130000Z",
      "holdout-20260902T150000Z", "regression-20260902T140000Z"] as const;
    await made(pin);
    await ok("pin-baseline", reports(pin), "--allow-ungated");

    // Three spent, no noise run recorded, one that can finish.
    await made(a);
    cutOff(a);
    assertEqual(looks(), 3);
    await resume(a);
    assertEqual(looks(), 3);
    assertIn("replaced the record of another seal", at(await ok("seal-record", "noise", reports(a)), "notes", 0));
    // Four spent, one recorded, the second cut off.
    await made(b);
    cutOff(b);
    assertEqual(looks(), 4);
    await resume(b);
    assertEqual(looks(), 4);
    assertTrue(at(await ok("seal-record", "noise", reports(b)), "pair_whole"));

    // The candidate, on the fifth look: measured, decided, kept, pinned. Nothing about a version stops it.
    const about = ["--state-dir", fx.state, "--app", fx.tmp, "--id", "c1"];
    await ok("candidate", "begin", ...about, "prompt.md");
    writeFileSync(join(fx.tmp, "prompt.md"), "Say ok.\n");
    fixed = true;
    await ok("candidate", "diff", ...about);
    await made(trained, "--baseline-verdicts", stats(pin));
    await made(c, "--baseline-verdicts", stats(a));
    assertEqual(looks(), 5);
    assertEqual(at(await ok("seal-record", "candidate", reports(c)), "candidate_looks"), 1);
    const decision = await ok("candidate", "gate", ...about, stats(a), stats(c), "--noise-floor", stats(a), stats(b),
      "--candidate-looks", "1");
    assertEqual(at(decision, "keep"), true, dumps(decision));
    assertEqual(at(await ok("seal-record", "keep", reports(c)), "seal", "champion_run"), c);
    await ok("pin-baseline", reports(trained), "--allow-ungated");
  });
});

// Synthetic holdout runs: ten sealed cases, a candidate that fixes nine of them.
describe("OneSealAtOneVersion", () => {
  const cleanups = useCleanups();
  let app = "";
  let state = "";
  const reports = (...parts: string[]): string => join(state, "reports", ...parts);
  const stats = (id: string): string => reports(id, "verdicts_for_stats.jsonl");
  const sealFile = (): string => reports("holdout-seal.json");
  const saved = (): string => join(state, "candidates", "c1", "holdout-gate.json");

  const holdout = (id: string, passes: number, manifest: Record<string, unknown> = {}, status = "ok"): string => {
    mkdirSync(reports(id), { recursive: true });
    const versions = { dataset_version: 1, scoring_version: NEW, k: 3, ...manifest };
    writeFileSync(reports(id, "manifest.yaml"),
      dumps(pd({ run_id: id, mode: "holdout", selecting_split: "holdout", ...versions })));
    writeFileSync(reports(id, "results.json"), dumps(pd({ run_id: id, summary: { status } })));
    writeFileSync(stats(id), Array.from({ length: 10 }, (_, i) =>
      dumps(pd({ case_id: `h${i}`, verdict: i < passes ? "pass" : "fail" })) + "\n").join(""));
    return reports(id);
  };
  const seal = (kw: Record<string, unknown> = {}): void => writeFileSync(sealFile(), dumps(pd({ schema_version: 1,
    dataset_version: 1, scoring_version: NEW, k: 3, noise_runs: ["holdout-a", "holdout-b"], champion_run: "holdout-a",
    candidate_runs: ["holdout-c"], ...kw })));
  const decide = (files = ["holdout-a", "holdout-c", "holdout-a", "holdout-b"].map(stats), looks = 1) =>
    tool("candidate", "gate", "--state-dir", state, "--app", app, "--id", "c1", "--", "--noise-floor", files[2] as string,
      files[3] as string, "--candidate-looks", looks, files[0] as string, files[1] as string);

  beforeEach(async () => {
    app = tempDir(cleanups.add);
    state = join(app, ".evalup");
    mkdirSync(reports(), { recursive: true });
    writeFileSync(join(app, "prompt.md"), "Be brief.\n");
    const [rc, out] = await tool("candidate", "begin", "--state-dir", state, "--app", app, "--id", "c1", "prompt.md");
    assertEqual(rc, 0, String(out));
    for (const [id, passes] of [["holdout-a", 1], ["holdout-b", 1], ["holdout-c", 10]] as const) holdout(id, passes);
    seal();
  });

  test("the decision is refused when one run, or the record, is of another version", async () => {
    // The control: four runs of one seal keep.
    let [rc, out] = await decide();
    assertEqual([rc, at(out, "keep")], [0, true], String(out));
    assertTrue(existsSync(saved()));
    unlinkSync(saved());

    const old = { scoring_version: OLD };
    const cases: [string, () => void, string[]][] = [
      ["an old champion and noise pair", () => ["holdout-a", "holdout-b"].forEach((id) => holdout(id, 1, old)),
        [`${stats("holdout-a")} (champion): scoring_version ${OLD}, the seal record's is ${NEW}`,
          `${stats("holdout-b")} (noise run): scoring_version ${OLD}`, "measure a new noise pair on the unedited app"]],
      ["an old candidate", () => holdout("holdout-c", 10, old),
        [`${stats("holdout-c")} (candidate): scoring_version ${OLD}`, "this edit's own candidate run"]],
      ["a whole seal at the old version", () => {
        for (const [id, n] of [["holdout-a", 1], ["holdout-b", 1], ["holdout-c", 10]] as const) holdout(id, n, old);
        seal(old);
      }, [`${sealFile()}: scoring_version ${OLD}, this evalup's is ${NEW}`, "measure a new noise pair"]],
      ["a newer candidate", () => holdout("holdout-c", 10, { scoring_version: NEW + 1 }),
        [`(candidate): scoring_version ${NEW + 1}`, "this edit's own candidate run"]],
      ["a newer record", () => seal({ scoring_version: NEW + 1 }),
        ["The seal record is from a newer evalup than this one: update evalup, then try again."]],
      ["another dataset_version", () => holdout("holdout-c", 10, { dataset_version: 2 }),
        ["(candidate): dataset_version 2, the seal record's is 1", "A run of a later dataset_version belongs to a new seal, which starts with its own noise pair, of the unedited app"]],
      ["a candidate of the last dataset_version", () => {
        for (const [id, n] of [["holdout-a", 1], ["holdout-b", 1]] as const) holdout(id, n, { dataset_version: 2 });
        seal({ dataset_version: 2 });
      }, ["(candidate): dataset_version 1, the seal record's is 2", "takes only finished runs of dataset_version 2"]],
      ["another k", () => holdout("holdout-b", 1, { k: 1 }), ["(noise run): k 1, the seal record's is 3", "aside, then measure"]],
      ["a run directory with no manifest", () => unlinkSync(reports("holdout-c", "manifest.yaml")),
        [`${stats("holdout-c")} (candidate): the run has no manifest.yaml`, "this edit's own candidate run"]],
      ["no record", () => unlinkSync(sealFile()), ["holdout-seal.json does not exist", "evalup seal-record noise"]],
    ];
    await subTests(([label]) => label, cases, async ([, change, says]) => {
      for (const [id, passes] of [["holdout-a", 1], ["holdout-b", 1], ["holdout-c", 10]] as const) holdout(id, passes);
      seal();
      change();
      [rc, out] = await decide();
      assertEqual(rc, 2, dumps(out));
      for (const text of says) assertIn(text, errorOf(out));
      assertFalse(existsSync(saved()));
    });
  });

  test("a verdict file outside a run directory is refused, not guessed at", async () => {
    const loose = join(app, "loose.jsonl");
    writeFileSync(loose, readText(stats("holdout-c")));
    const [rc, out] = await decide([stats("holdout-a"), loose, stats("holdout-a"), stats("holdout-b")]);
    assertEqual(rc, 2);
    assertIn(`${loose} (candidate) has no manifest.yaml beside it`, errorOf(out));
    assertIn("pass reports/<run-id>/verdicts_for_stats.jsonl", errorOf(out));
    assertFalse(existsSync(saved()));
  });

  test("stats alone warns on stderr and changes nothing it prints", async () => {
    const [, same, quiet] = await tool("stats", stats("holdout-a"), stats("holdout-c"));
    assertEqual(quiet.stderr, "");
    holdout("holdout-a", 1, { scoring_version: OLD });
    const [rc, mixed, proc] = await tool("stats", stats("holdout-a"), stats("holdout-c"));
    assertEqual([rc, mixed], [0, same]);
    assertIn(`(${stats("holdout-a")}: scoring_version ${OLD}; ${stats("holdout-c")}: scoring_version ${NEW})`, proc.stderr);
    assertIn(`run every one not at scoring_version ${NEW} again with this evalup first`, proc.stderr);
    // Beside a newer run, this evalup's own is the older one: running it again here would change nothing.
    holdout("holdout-a", 1, { scoring_version: NEW + 1 });
    assertIn("update evalup, then run the older one again with it first",
      (await tool("stats", stats("holdout-a"), stats("holdout-c")))[2].stderr);
    // A file with no run around it is not judged.
    const loose = join(app, "loose.jsonl");
    writeFileSync(loose, readText(stats("holdout-c")));
    assertEqual((await tool("stats", stats("holdout-a"), loose))[2].stderr, "");
  });

  test("an old run never writes the seal record, and an old record is still read", async () => {
    holdout("holdout-old", 1, { scoring_version: OLD });
    holdout("holdout-later", 1, { scoring_version: NEW + 1 });
    const before = readText(sealFile());
    for (const command of ["noise", "candidate", "keep"]) {
      let [rc, out] = await tool("seal_record", command, reports("holdout-old"));
      assertEqual(rc, 2, command);
      assertIn(`the run is at scoring_version ${OLD} and this evalup scores at ${NEW}. Its look stays spent. `, errorOf(out));
      [rc, out] = await tool("seal_record", command, reports("holdout-later"));
      assertEqual(rc, 2, command);
      assertIn("Update evalup, then run this command again", errorOf(out));
      assertEqual(readText(sealFile()), before);
    }
    // The old record: read, never written by a run of its own version; a new noise run starts a fresh one.
    seal({ scoring_version: OLD });
    const old = readText(sealFile());
    for (const command of ["candidate", "keep", "noise"]) {
      const [rc, out] = await tool("seal_record", command, reports("holdout-old"));
      assertEqual(rc, 2, command);
      assertIn("measure a new noise pair on the unedited app", errorOf(out));
      assertEqual(readText(sealFile()), old);
    }
    let [rc, out] = await tool("seal_record", "show", reports());
    assertEqual([rc, at(out, "scoring_version_current"), at(out, "seal", "scoring_version")], [0, false, OLD]);
    [rc, out] = await tool("seal_record", "noise", reports("holdout-a"));
    assertEqual([rc, at(out, "seal", "noise_runs")], [0, ["holdout-a"]]);
    assertIn("replaced the record of another seal", at(out, "notes", 0));
  });

  test("a record from a newer evalup is never written, whatever run is recorded", async () => {
    const later = { scoring_version: NEW + 1 };
    holdout("holdout-old", 1, { scoring_version: OLD });
    holdout("holdout-later", 1, later);
    for (const [pair, runs] of [["whole", ["holdout-a", "holdout-b"]], ["half", ["holdout-a"]]] as const) {
      seal({ ...later, noise_runs: runs, candidate_runs: pair === "whole" ? ["holdout-c"] : [] });
      const before = tree(state);
      for (const command of ["noise", "candidate", "keep"]) {
        for (const id of ["holdout-b", "holdout-c", "holdout-old", "holdout-later"]) {
          const [rc, out] = await tool("seal_record", command, reports(id));
          assertEqual(rc, 2, `${pair} ${command} ${id}: ${dumps(out)}`);
          assertIn(`${sealFile()} is at scoring_version ${NEW + 1}, from a newer evalup than this one (${NEW})`, errorOf(out));
          assertIn("Update evalup, then run this command again: it says what that seal still takes", errorOf(out));
          assertNotIn("/evalup:analyze --unseal", errorOf(out));
          assertEqual(tree(state), before);
        }
      }
    }
    // It is still read.
    const [rc, out] = await tool("seal_record", "show", reports());
    assertEqual([rc, at(out, "scoring_version_current")], [0, false]);
  });

  test("beside a standing record, a run it cannot take is refused with what it takes, and that is then taken", async () => {
    // The standing seal: dataset_version 2, this scoring version, k = 5. The run: every other mix of the three.
    const now = { dataset_version: 2, scoring_version: NEW, k: 5 };
    for (const [id, passes] of [["holdout-a", 1], ["holdout-b", 1], ["holdout-c", 10], ["holdout-d", 10]] as const) {
      holdout(id, passes, now);
    }
    const states = ["whole", "half"].flatMap((pair) => ["ok", "running"].flatMap((status) => [OLD, NEW, NEW + 1].flatMap((runAt) =>
      [1, 2, 3].flatMap((dataset) => [3, 5].flatMap((k) => ["noise", "candidate", "keep"].map((command) =>
        ({ pair, status, runAt, dataset, k, command })))))))
      // Left out: the seal's own runs, and the next seal's (both are recorded or start a record).
      .filter((s) => s.runAt !== NEW || (s.dataset !== 3 && !(s.dataset === 2 && s.k === 5)));
    const standing = (pair: string): void => seal({ ...now, candidate_runs: pair === "whole" ? ["holdout-c"] : [],
      noise_runs: pair === "whole" ? ["holdout-a", "holdout-b"] : ["holdout-a"] });
    await subTests((s) => dumps(pd(s)), states, async ({ pair, status, runAt, dataset, k, command }) => {
      standing(pair);
      const was = readText(sealFile());
      const run = holdout("holdout-x", 1, { dataset_version: dataset, scoring_version: runAt, k }, status);
      const [rc, out] = await tool("seal_record", command, run);
      assertEqual([rc, readText(sealFile())], [2, was], dumps(out));
      if (runAt === NEW + 1) {
        assertIn("Update evalup, then run this command again", errorOf(out));
        assertNotIn("new run id", errorOf(out));
        return;
      }
      if (runAt === NEW && status === "running") {
        assertIn("not 'ok': the run is still going or was cut off", errorOf(out));
        return;
      }
      assertIn("takes only finished runs of dataset_version 2, scoring_version " + `${NEW} and k = 5: two noise runs, both of ` +
        "the unedited app, then each candidate's.", errorOf(out));
      assertIn(pair === "whole" ? "Its noise pair is whole." : "Its noise pair is not whole: that comes first, with any edit " +
        "reverted and the unedited app confirmed live.", errorOf(out));
      assertIn("make only one this record still lacks", errorOf(out));
      assertNotIn("measure a new noise pair", errorOf(out));
    });
    // What it says it takes, it takes, to a decision.
    standing("half");
    assertEqual((await tool("seal_record", "noise", reports("holdout-b")))[0], 0);
    assertEqual((await tool("seal_record", "candidate", reports("holdout-d")))[0], 0);
    const [rc, out] = await decide(["holdout-a", "holdout-d", "holdout-a", "holdout-b"].map(stats));
    assertEqual([rc, at(out, "keep")], [0, true], dumps(out));
    // The next seal's run starts its own record; a candidate of it waits for that pair, at its own k.
    const next = { dataset_version: 3, scoring_version: NEW, k: 3 };
    const [refused, why] = await tool("seal_record", "candidate", holdout("holdout-n3", 10, next));
    assertEqual(refused, 2);
    assertIn("this seal's noise pair comes first, two runs of the unedited app at k = 3", errorOf(why));
    for (const [id, passes, command] of [["holdout-n1", 1, "noise"], ["holdout-n2", 1, "noise"], ["holdout-n3", 10, "candidate"]] as const) {
      assertEqual((await tool("seal_record", command, holdout(id, passes, next)))[0], 0);
    }
    assertEqual((await decide(["holdout-n1", "holdout-n3", "holdout-n1", "holdout-n2"].map(stats)))[0], 0);
  }, 60_000);

  test("a refused decision beside a current record names its runs, and never another edit's as this one's", async () => {
    holdout("holdout-old", 1, { scoring_version: OLD });
    const [a, b, c, old] = ["holdout-a", "holdout-b", "holdout-c", "holdout-old"].map(stats) as
      [string, string, string, string];
    const cases: [string, string[]][] = [["champion", [old, c, a, b]], ["noise run", [a, c, a, old]], ["candidate", [a, old, a, b]]];
    await subTests(([what]) => what, cases, async ([what, files]) => {
      const [rc, out] = await decide(files);
      assertEqual(rc, 2, dumps(out));
      assertIn(`${old} (${what}): scoring_version ${OLD}, the seal record's is ${NEW}`, errorOf(out));
      assertIn("Pass this seal's champion, its two noise runs and this edit's own candidate run (another edit's decides nothing " +
        "about this one). The seal record holds champion 'holdout-a', noise runs ['holdout-a', 'holdout-b'] and candidate runs " +
        "['holdout-c']", errorOf(out));
      assertNotIn("measure a new noise pair", errorOf(out));
      assertFalse(existsSync(saved()));
    });
    // The way on: the runs the record names, or this edit's run, made and recorded.
    assertEqual((await decide())[0], 0);
    unlinkSync(saved());
    const [, recorded] = await tool("seal_record", "candidate", holdout("holdout-d", 10));
    assertEqual(at(recorded, "candidate_looks"), 2);
    assertEqual((await decide([a, stats("holdout-d"), a, b], 2))[0], 0);
    // A run of another report tree that shares a recorded id is the wrong file, not a reason to drop the record.
    const elsewhere = join(app, "elsewhere", "holdout-a");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, "manifest.yaml"), readText(join(reports("holdout-a"), "manifest.yaml")).replace('"k": 3', '"k": 5'));
    writeFileSync(join(elsewhere, "verdicts_for_stats.jsonl"), readText(a));
    const [, other] = await decide([join(elsewhere, "verdicts_for_stats.jsonl"), c, a, b]);
    assertIn("(champion): k 5, the seal record's is 3", errorOf(other));
    assertIn("Pass this seal's champion", errorOf(other));
    assertNotIn("aside", errorOf(other));
    // Without its noise pair the decision names its own command, not plain stats, which checks no seal.
    const [rc, out] = await tool("candidate", "gate", "--state-dir", state, "--app", app, "--id", "c1", "--", a, c);
    assertEqual(rc, 2);
    assertIn("`evalup candidate gate --state-dir <state> --app <app> --id <id> -- <champion> <candidate> --noise-floor", errorOf(out));
  });

  test("the record says which runs are compared and how many looks were taken (#319)", async () => {
    // Two champion runs that differ by as much as the candidate: no evidence, in either order.
    holdout("holdout-b", 7);
    holdout("holdout-c", 6);
    const [a, b, c] = ["holdout-a", "holdout-b", "holdout-c"].map(stats) as [string, string, string];
    const decisions: string[] = [];
    for (const files of [[a, c, a, b], [a, c, b, a]]) {
      const [rc, out] = await decide(files);
      assertEqual([rc, at(out, "keep")], [0, false], dumps(out));
      assertIn("two runs of the unchanged champion disagree on 6", at(out, "no_evidence"));
      decisions.push(dumps(at(out, "no_evidence")));
      unlinkSync(saved());
    }
    assertEqual(decisions[0], decisions[1]);

    for (const id of ["holdout-x", "holdout-y"]) holdout(id, 1);
    const [x, y] = [stats("holdout-x"), stats("holdout-y")];
    const copy = reports("holdout-c", "edited.jsonl");
    writeFileSync(copy, readText(c));
    const cases: [string, string[], number, string][] = [
      ["one noise run twice", [a, c, a, a], 1, "the noise pair is one run given twice ('holdout-a')"],
      ["a noise run of its own", [a, c, a, x], 1, "'holdout-x' is not one of its noise runs"],
      ["two of them", [a, c, x, y], 1, "'holdout-x' is not one of its noise runs | 'holdout-y' is not one"],
      ["another champion", [b, c, a, b], 1, "'holdout-b' is not its champion"],
      ["a candidate never recorded", [a, x, a, b], 1, "'holdout-x' is not one of its candidate runs"],
      ["a noise run as the candidate", [a, b, a, b], 1, "'holdout-b' is not one of its candidate runs"],
      ["another file of the right run", [a, copy, a, b], 1, "(candidate) is not a run's verdicts_for_stats.jsonl"],
      ["too many looks", [a, c, a, b], 2, "--candidate-looks 2, and the seal record names 1 candidate run(s)"],
    ];
    await subTests(([label]) => label, cases, async ([, files, looks, says]) => {
      const [rc, out] = await decide(files, looks);
      assertEqual(rc, 2, dumps(out));
      assertIn(says, errorOf(out));
      assertFalse(existsSync(saved()));
    });

    // The count is the record's, given or not.
    seal({ candidate_runs: ["holdout-x", "holdout-c"] });
    const [short, shortOut] = await decide([a, c, a, b], 1);
    assertEqual(short, 2, dumps(shortOut));
    const [rc, out] = await tool("candidate", "gate", "--state-dir", state, "--app", app, "--id", "c1", a, c, "--noise-floor", a, b);
    assertEqual(rc, 0, dumps(out));
    assertIn("2 candidate look(s) at this seal", at(out, "multi_look_explained"));
    // Kept: it is the champion now, and the next candidate is compared against it.
    seal({ champion_run: "holdout-c", candidate_runs: ["holdout-c", "holdout-x"] });
    assertIn("'holdout-c' is its champion already", errorOf((await decide([a, c, a, b], 2))[1]));
    assertEqual((await decide([c, x, a, b], 2))[0], 0);
    // A record edited to name one run twice has no pair.
    seal({ noise_runs: ["holdout-a", "holdout-a"] });
    assertIn("is one run named twice", errorOf((await decide([a, c, a, a]))[1]));
  }, 60_000);

  test("a write waits for the record's lock, then reads what the other evalup wrote", async () => {
    const libc = lockLibc("test");
    if (libc === null) return;
    const fd = openSync(reports(), "r");
    let running: ReturnType<typeof tool> | null = null;
    try {
      flock(libc, fd, LOCK_EX);
      let done = false;
      running = tool("seal_record", "noise", holdout("holdout-d", 1));
      void running.then(() => { done = true; });
      await Bun.sleep(1500);
      assertFalse(done, "it did not wait for the lock");
      seal({ scoring_version: NEW + 1 });
    } finally {
      closeSync(fd);
    }
    const now = readText(sealFile());
    const [rc, out] = await running;
    assertEqual(rc, 2, dumps(out));
    assertIn("from a newer evalup than this one", errorOf(out));
    assertEqual(readText(sealFile()), now);
  });

  test("a current record whose own noise run cannot be used is set aside, not left to refuse the new pair", async () => {
    holdout("holdout-b", 1, { scoring_version: OLD });
    let [rc, out] = await decide();
    assertEqual(rc, 2);
    assertIn(`holdout-seal.json aside, then measure a new noise pair on the unedited app`, errorOf(out));
    // As said.
    renameSync(sealFile(), sealFile() + ".aside");
    for (const [id, passes, command] of [["holdout-e", 1, "noise"], ["holdout-f", 1, "noise"], ["holdout-g", 10, "candidate"]] as const) {
      [rc, out] = await tool("seal_record", command, holdout(id, passes));
      assertEqual(rc, 0, dumps(out));
    }
    [rc, out] = await decide(["holdout-e", "holdout-g", "holdout-e", "holdout-f"].map(stats));
    assertEqual([rc, at(out, "keep")], [0, true], dumps(out));
  });

  test("a record's versions are integers, or it is no record", async () => {
    const broken: [string, unknown][] = [["scoring_version", float(NEW)], ["scoring_version", String(NEW)],
      ["scoring_version", true], ["scoring_version", null], ["dataset_version", float(1)], ["k", float(3)], ["k", null]];
    await subTests(([key, value]) => `${key}=${pyRepr(value)}`, broken, async ([key, value]) => {
      seal({ [key]: value });
      const before = tree(state);
      const says = `${sealFile()} is not a seal record (${key} is ${pyRepr(value)}, not an integer); move it aside`;
      for (const [command, id] of [["noise", "holdout-a"], ["candidate", "holdout-c"], ["keep", "holdout-c"], ["show", ""]] as const) {
        const [rc, out] = await tool("seal_record", command, id === "" ? reports() : reports(id));
        assertEqual(rc, 2, `${command}: ${dumps(out)}`);
        assertIn(says, errorOf(out));
      }
      const [rc, out] = await decide();
      assertEqual(rc, 2, dumps(out));
      assertIn(says, errorOf(out));
      assertEqual(tree(state), before);
    });
    // The way on, as said: aside, then the runs again, which spends no look.
    renameSync(sealFile(), sealFile() + ".aside");
    for (const [command, id] of [["noise", "holdout-a"], ["noise", "holdout-b"], ["candidate", "holdout-c"]] as const) {
      assertEqual((await tool("seal_record", command, reports(id)))[0], 0);
    }
    assertEqual((await decide())[0], 0);
  });

  test("a manifest nobody can parse is refused by the decision and passed over by stats", async () => {
    const texts = ["[".repeat(100_000), '{"a":'.repeat(100_000), "", "{", "[]", "\ufeff{}", `{"k": ${"9".repeat(5000)}}`];
    await subTests((text) => text.slice(0, 12), texts, async (text) => {
      for (const [id, passes] of [["holdout-a", 1], ["holdout-c", 10]] as const) holdout(id, passes);
      const [, plain] = await tool("stats", stats("holdout-a"), stats("holdout-c"));
      writeFileSync(reports("holdout-c", "manifest.yaml"), text);
      let [rc, out, proc] = await decide();
      assertEqual(rc, 2, proc.stderr);
      assertIn(`${stats("holdout-c")} (candidate): the run has a manifest.yaml that cannot be read`, errorOf(out));
      assertIn("this edit's own candidate run", errorOf(out));
      assertFalse(existsSync(saved()));
      [rc, out, proc] = await tool("stats", stats("holdout-a"), stats("holdout-c"));
      assertEqual([rc, out, proc.stderr], [0, plain, ""]);
    });
    // Bytes that are not UTF-8.
    writeFileSync(reports("holdout-c", "manifest.yaml"), Buffer.from([0xff, 0xfe]));
    assertIn("cannot be read", errorOf((await decide())[1]));
    assertEqual((await tool("stats", stats("holdout-a"), stats("holdout-c")))[0], 0);
  });

  test("a holdout run cut off under the old version is not told to resume", async () => {
    holdout("holdout-cut", 1, { scoring_version: OLD }, "running");
    let [rc, out] = await tool("seal_record", "noise", reports("holdout-cut"));
    assertEqual(rc, 2);
    assertIn(`'running', not 'ok': the run was started under different verdict rules (scoring_version ${OLD};`, errorOf(out));
    assertIn("cannot be resumed", errorOf(out));
    assertIn("Its holdout look stays spent", errorOf(out));
    assertNotIn("resume it under", errorOf(out));
    // At this version the advice is unchanged.
    holdout("holdout-cut", 1, {}, "running");
    [rc, out] = await tool("seal_record", "noise", reports("holdout-cut"));
    assertEqual(rc, 2);
    assertIn("resume it under the same id (no new look), then record it", errorOf(out));
  });
});

describe("SkillsAtAnUpgrade", () => {
  const doc = (...parts: string[]): string => readText(join(ROOT, ...parts)).replaceAll(/\s+/g, " ");

  test("optimize checks both versions before it estimates, spends a look or edits", () => {
    const optimize = doc("skills", "optimize", "SKILL.md");
    const check = "**First, has evalup's scoring version changed?**";
    for (const later of ["**Estimate an iteration before its first app call**", "**Ground first, edit never-first**",
      "**Before the first edit of a seal, measure its noise pair", "**Then measure**: apply the edit"]) {
      before(optimize, check, later);
    }
    for (const text of ["`scoring_version_current`", "`reports/baseline.json`'s `scoring_version`", "a seal's first iteration again (M = 0)"]) {
      assertIn(text, optimize);
    }
    // A cut-off run is asked about before the looks are counted, both before the estimate; the re-pin is paid for
    // only once that is approved, and gives step 1 its clusters.
    const flow = ["evalup wait-run reports/<run-id> --timeout-s 5", "copy that plan to `<state>/work/plan-<run-id>.json` now", "Fewer left (5 − the ledger's lines", "then \"Proceed?\"",
      "once the estimate is approved, before step 1", "`/evalup:run --regression` without `--baseline-verdicts`, then " +
      "`evalup pin-baseline reports/<run-id>`", "1. **Ground first, edit never-first**"];
    flow.slice(1).forEach((then, i) => before(optimize, flow[i] as string, then));
    assertEqual(optimize.split("evalup pin-baseline").length - 1, 2, "the re-pin and step 5's keep");
    before(doc("skills", "analyze", "SKILL.md"), "bump `dataset_version`. Then `evalup seal-record archive <state-dir>`", "The count is");
    before(optimize, "First record any finished noise run of this seal", "Fewer left (5 − the ledger's lines");
    before(optimize, "this k for every holdout run below", "(at the estimate's k)");
    assertIn("`/evalup:run --holdout --k <the seal record's> --baseline-verdicts", optimize);
    before(doc("skills", "analyze", "SKILL.md"), "Require a reseal after 5 recorded looks, or sooner",
      "when a scoring change (or a run that cannot be resumed) leaves too few for a noise pair and a candidate");
  });

  test("optimize's looks and its estimate, computed from the formulas and numbers the text gives", () => {
    const optimize = doc("skills", "optimize", "SKILL.md");
    const only = (pattern: RegExp): string[] => {
      const all = [...optimize.matchAll(pattern)];
      assertEqual(all.length, 1, String(pattern));
      return (all[0] as RegExpMatchArray).slice(1);
    };
    const [whole] = only(/`looks = (\d+) − M − I`/g).map(Number) as [number];
    const [makes] = only(/`messages = R \+ \((\d+) − M\)H`/g).map(Number) as [number];
    const [cap] = only(/Fewer left \((\d+) − the ledger's lines/g).map(Number) as [number];
    const looksNeeded = (m: number, i: number): number => whole - m - i;
    // The runs behind the formulas, one by one: noise runs until there are two, a resumed one costing messages and no
    // look, then the candidate.
    for (const m of [0, 1, 2]) {
      for (let i = 0; i <= 2 - m; i++) {
        const runs = [...Array<string>(i).fill("resumed"), ...Array<string>(2 - m - i).fill("noise"), "candidate"];
        assertEqual(looksNeeded(m, i), runs.filter((run) => run !== "resumed").length, `M=${m} I=${i}`);
        assertEqual(makes - m, runs.length, `M=${m} I=${i}`);
      }
    }
    // The text's own cases: what is needed, what is left, and which of them asks for a reseal.
    const cases = [...optimize.matchAll(/(\d) spent, M = (\d), I = (\d): (\d) needed, (\d) left(, reseal)?/g)];
    assertEqual(cases.map((c) => c.slice(1, 4).join()), ["3,0,1", "4,1,1", "3,0,0"]);
    for (const [text, spent, m, i, needed, left, reseal] of cases as unknown as string[][]) {
      assertEqual(looksNeeded(Number(m), Number(i)), Number(needed), text);
      assertEqual(cap - Number(spent), Number(left), text);
      assertEqual(Number(left) < Number(needed), reseal !== undefined, text);
    }
    // The estimate's: a first iteration, and what a keep adds. One pin run after a scoring change is one more P.
    const [r, h, first, worst, p] = only(new RegExp("R = (\\d+), H = (\\d+), so (\\d+) messages on the first iteration " +
      "\\((\\d+) worst case\\), and P = (\\d+) more for a keep, step 4's run being `--single-turn`", "g")).map(Number) as
      [number, number, number, number, number];
    const messages = (m: number, kept: boolean, plain: boolean, repin: boolean): number =>
      r + (makes - m) * h + (kept && !plain ? p : 0) + (repin ? p : 0);
    assertEqual(messages(0, false, false, false), first);
    assertEqual(first * 3, worst); // max_attempts 3, the default
    assertEqual(p, r); // every case in the example is single-turn
    assertEqual([messages(0, true, false, false), messages(0, true, true, false)], [first + p, first]);
    assertEqual([messages(1, false, false, false), messages(2, false, false, true)], [r + 2 * h, r + h + p]);
    // Step 5 pins step 4's run on the same condition the estimate leaves P out.
    assertIn("+ P when the candidate is kept, unless step 4's run is the plain one step 5 pins", optimize);
    assertIn("It is step 4's run when that was a plain `/evalup:run --regression` of this edit (no `--targeted`, no " +
      "`--single-turn`); otherwise run one now", optimize);
  });

  test("no skill resumes a cut-off run without asking wait-run", () => {
    for (const name of ["optimize", "run", "start"]) {
      before(doc("skills", name, "SKILL.md"), "evalup wait-run", "`cannot_resume`");
    }
    assertNotIn("`--resume` it under that id", doc("skills", "optimize", "SKILL.md"));
    // The warning that scoring 2 made unreachable is no longer described.
    assertNotIn("with a stderr line saying so", doc("docs", "runner-contract.md"));
  });
});
