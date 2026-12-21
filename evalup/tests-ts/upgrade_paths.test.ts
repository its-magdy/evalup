// A state directory made at one scoring version, met by an evalup at the next (0.5.0 moved SCORING_VERSION to 2).
//
// The runner refuses a baseline and a resume of another scoring version. These tests pin the steps around it: the
// holdout decision, the seal record, every place that recommends --resume, and which side of a refused pair is said
// to be the old one. The last test walks one whole upgrade.
import { beforeEach, describe, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HARNESS_VERSION, SCORING_VERSION, THIS_EVALUP, cannotResume, scoredAt, scoringAge, scoringHint } from
  "../scripts/_common.ts";
import { type JsonValue, type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { readText } from "../scripts/_pystr.ts";
import { assertEqual, assertFalse, assertIn, assertNotIn, assertTrue, subTests } from "./support/assert.ts";
import { ROOT, type RunResult, SCRIPTS, cli, run, useCleanups } from "./support/proc.ts";
import { makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";
import { tempDir } from "./fixtures/lane6-util.ts";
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
  const decide = (files = ["holdout-a", "holdout-c", "holdout-a", "holdout-b"].map(stats)) =>
    tool("candidate", "gate", "--state-dir", state, "--app", app, "--id", "c1", "--", "--noise-floor", files[2] as string,
      files[3] as string, "--candidate-looks", 1, files[0] as string, files[1] as string);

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
        [`${stats("holdout-c")} (candidate): scoring_version ${OLD}`, "measure a new noise pair"]],
      ["a whole seal at the old version", () => {
        for (const [id, n] of [["holdout-a", 1], ["holdout-b", 1], ["holdout-c", 10]] as const) holdout(id, n, old);
        seal(old);
      }, [`${sealFile()}: scoring_version ${OLD}, this evalup's is ${NEW}`, "measure a new noise pair"]],
      ["a newer candidate", () => holdout("holdout-c", 10, { scoring_version: NEW + 1 }), ["update evalup, then try again"]],
      ["another dataset_version", () => holdout("holdout-c", 10, { dataset_version: 2 }),
        ["(candidate): dataset_version 2, the seal record's is 1", "evalup seal-record show reports"]],
      ["another k", () => holdout("holdout-b", 1, { k: 1 }), ["(noise run): k 1, the seal record's is 3"]],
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
    assertIn(`${loose} (candidate) has no readable manifest.yaml beside it`, errorOf(out));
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
      assertIn("measure a new noise pair on the unedited app", errorOf(out));
      [rc, out] = await tool("seal_record", command, reports("holdout-later"));
      assertEqual(rc, 2, command);
      assertIn("Update evalup, then record it", errorOf(out));
      assertEqual(readText(sealFile()), before);
    }
    // The old record: read, never written by a run of its own version; a new noise run starts a fresh one.
    seal({ scoring_version: OLD });
    const old = readText(sealFile());
    for (const command of ["candidate", "keep", "noise"]) {
      assertEqual((await tool("seal_record", command, reports("holdout-old")))[0], 2, command);
      assertEqual(readText(sealFile()), old);
    }
    let [rc, out] = await tool("seal_record", "show", reports());
    assertEqual([rc, at(out, "scoring_version_current"), at(out, "seal", "scoring_version")], [0, false, OLD]);
    [rc, out] = await tool("seal_record", "noise", reports("holdout-a"));
    assertEqual([rc, at(out, "seal", "noise_runs")], [0, ["holdout-a"]]);
    assertIn("replaced the record of another seal", at(out, "notes", 0));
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
  const before = (text: string, first: string, then: string): void => {
    assertIn(first, text);
    assertIn(then, text);
    assertTrue(text.indexOf(first) < text.indexOf(then), `${first} comes before ${then}`);
  };

  test("optimize checks both versions before it estimates, spends a look or edits", () => {
    const optimize = doc("skills", "optimize", "SKILL.md");
    const check = "**First, has evalup's scoring version changed?**";
    for (const later of ["**Estimate an iteration before its first app call**", "**Ground first, edit never-first**",
      "**Before the first edit of a seal, measure its noise pair", "**Then measure**: apply the edit"]) {
      before(optimize, check, later);
    }
    for (const text of ["`scoring_version_current`", "`reports/baseline.json`'s `scoring_version`", "the estimate takes 3H",
      "`/evalup:run --regression` without `--baseline-verdicts`, then `evalup pin-baseline reports/<run-id>`",
      "+ P for a re-pin after a scoring change"]) assertIn(text, optimize);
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
