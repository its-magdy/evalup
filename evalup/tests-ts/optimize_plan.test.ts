// optimize_plan (#318): the looks, the power check, the suite's size and an iteration's cost, printed by a script. The
// skill gave them as formulas in which H was both the sealed cases and a holdout run's app calls, and R both a run's
// app calls and a cluster's failure rate.
import { beforeEach, describe, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SCORING_VERSION } from "../scripts/_common.ts";
import { type JsonValue, type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { planSha256Of } from "../scripts/run_cases.ts";
import { assertEqual, assertIn, assertNotIn, assertTrue, subTests } from "./support/assert.ts";
import { SCRIPTS, cli, run } from "./support/proc.ts";
import { makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";
import { at } from "./twins.ts";

type Dict = PyDict<unknown>;
const RUN = "regression-20261225T100000Z";

describe("optimize-plan", () => {
  const fx = runnerFixture();
  let holdoutCases = 12;

  const put = (rel: string, doc: unknown): string => {
    const path = join(fx.state, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, typeof doc === "string" ? doc : dumps(pd(doc)));
    return path;
  };
  const jsonl = (rows: unknown[]): string => rows.map((r) => dumps(pd(r)) + "\n").join("");
  const plan = async (...argv: (string | number)[]): Promise<[number, JsonValue]> => {
    const proc = await run([...cli(join(SCRIPTS, "optimize_plan.ts")), fx.state, ...argv.map(String)],
      { env: { EVAL_USER_ID: "1" } });
    assertTrue(proc.stdout !== "", proc.stderr);
    return [proc.code, loads(proc.stdout)];
  };
  const ok = async (...argv: (string | number)[]): Promise<JsonValue> => {
    const [rc, out] = await plan(...argv);
    assertEqual(rc, 0, dumps(out));
    return out;
  };

  /** A suite of `training` accepted cases and `sealed` holdout ones. */
  const suite = (training: number, sealed: number, quarantined = 0): void => {
    holdoutCases = sealed;
    put("work/suite.json", [
      ...Array.from({ length: training }, (_, i) => makeCase(`t-${i}`, { split: ["full"],
        review: { status: "accepted", by: "ana" } })),
      ...Array.from({ length: sealed }, (_, i) => makeCase(`h-${i}`, { split: ["holdout"],
        review: { status: i < quarantined ? "quarantined" : "pending" } })),
    ]);
  };
  /** The regression run: `failing` of `scored` in cluster c1. */
  const regression = (failing: number, scored: number, status = "real"): string => {
    const dir = `reports/${RUN}`;
    put(`${dir}/manifest.yaml`, { run_id: RUN, mode: "regression", selecting_split: "full", scoring_version: SCORING_VERSION,
      dataset_version: 1, k: 3 });
    put(`${dir}/results.json`, { summary: { status: "ok" } });
    const row = (id: string, verdict: string, kw = {}): unknown => ({ case_id: id, verdict, gating: true, canary: false,
      set: "full", ...kw });
    put(`${dir}/verdicts.jsonl`, jsonl([
      ...Array.from({ length: scored }, (_, i) => row(`t-${i}`, i < failing ? "fail" : "pass")),
      // None of these is in the rate: a canary, a case that does not gate, one that reached no verdict.
      row("canary", "fail", { canary: true }), row("soft", "fail", { gating: false }), row("down", "infra_error")]));
    put(`${dir}/clusters.json`, { schema_version: 1, run_id: RUN, source: "cluster-failures", population: scored,
      clusters: [{ id: "c1", status, case_ids: [...Array.from({ length: failing }, (_, i) => `t-${i}`), "soft", "down"] }] });
    return join(fx.state, dir);
  };
  /** A holdout run, named by the ledger; `flips` cases read the other way. */
  const holdout = (id: string, status = "ok", kw: Record<string, unknown> = {}, flips = 0): void => {
    const p = makePlan(fx.state, fx.app.baseUrl, [], { run_id: id });
    put(`work/plan-${id}.json`, p);
    put(`reports/${id}/manifest.yaml`, { run_id: id, mode: "holdout", scoring_version: SCORING_VERSION, dataset_version: 1,
      k: 3, plan_sha256: planSha256Of(p), ...kw });
    put(`reports/${id}/results.json`, { summary: { status } });
    put(`reports/${id}/verdicts_for_stats.jsonl`, jsonl(Array.from({ length: holdoutCases }, (_, i) =>
      ({ case_id: `h-${i}`, verdict: i < flips ? "pass" : "fail" }))));
  };
  const ledger = (...ids: string[]): void => {
    put("datasets/holdout-looks.jsonl", jsonl(ids.map((run_id, i) => ({ run_id, mode: "holdout",
      date: `2026-12-25T1${i}:00:00Z` }))));
  };
  const record = (noise: string[], candidates: string[] = [], kw: Record<string, unknown> = {}): void => {
    put("reports/holdout-seal.json", { schema_version: 1, dataset_version: 1, scoring_version: SCORING_VERSION, k: 3,
      noise_runs: noise, champion_run: noise[0], candidate_runs: candidates, ...kw });
  };
  /** The three plans of an iteration over `suite`'s cases at k = 3. */
  const plans = (training: number, sealed: number, kw: Record<string, unknown> = {}): string[] => {
    const one = (name: string, mode: string, split: string, n: number): string => put(`work/${name}.json`,
      makePlan(fx.state, fx.app.baseUrl, Array.from({ length: n }, (_, i) => makeCase(`${split[0]}-${i}`, { split: [split] })),
        { run_id: `${mode}-20261225T1200${String(name.length).padStart(2, "0")}Z`, mode, k: 3, gate: mode === "holdout" ? "decision" : "hard",
          selecting_split: split, execution: { timeout_s: 5, max_attempts: 3, backoff_s: [0, 0], infra_rate_abort: 0.25,
            insecure_tls: false }, ...kw }));
    return ["--training-plan", one("plan-train", "regression", "full", training),
      "--holdout-plan", one("plan-holdout", "holdout", "holdout", sealed),
      "--pin-plan", one("plan-pin", "regression", "full", training)];
  };
  const tree = (): string[] => (readdirSync(fx.state, { recursive: true, encoding: "utf8" })).filter((f) =>
    statSync(join(fx.state, f)).isFile()).sort().map((f) =>
    `${f} ${createHash("sha256").update(readFileSync(join(fx.state, f))).digest("hex")}`);

  beforeEach(() => {
    holdoutCases = 12;
  });

  test("12 sealed cases at k = 3 are 12 to the power check and 36 to the cost, and refuse before the estimate", async () => {
    suite(48, 12);
    const run_dir = regression(8, 40);
    const before = tree();
    const out = await ok("--run", run_dir, "--cluster", "c1", ...plans(48, 12));
    assertEqual(at(out, "cluster", "cluster_rate"), 0.2); // the canary, the soft and the infra case are not in it
    assertEqual([at(out, "power", "holdout_cases"), at(out, "power", "can_keep")], [12, false]);
    assertEqual(at(out, "iteration", "runs", 1, "app_calls"), 36);
    assertEqual([at(out, "next", "step"), at(out, "next", "stop"), at(out, "next", "looks"), at(out, "next", "app_calls")],
      ["grow-suite", true, 0, 0]);
    assertEqual([at(out, "suite", "generate"), at(out, "suite", "seal")], [19, 19]);
    assertIn("--count 19, asking it to seal all of them", at(out, "next", "do"));
    // What the letter's other meaning gave: 36 "cases" can keep.
    const stats = await run([...cli(join(SCRIPTS, "stats.ts")), "--holdout-power", "36", "--headroom", "7.2"]);
    assertEqual(at(loads(stats.stdout), "can_keep"), true);
    // Nothing but the plans this test wrote is new, and no case was sent.
    assertEqual(tree().filter((f) => !f.startsWith("work/plan-")), before);
    assertEqual(fx.app.calls.length, 0);
  });

  test("the estimate is asked about only once the power check has passed", async () => {
    suite(40, 20);
    const args = ["--run", regression(20, 40), "--cluster", "c1"];
    assertEqual(at(await ok(), "next", "step"), "pick-cluster");
    const first = await ok(...args);
    assertEqual([at(first, "power", "can_keep"), at(first, "next", "step"), at(first, "next", "stop")], [true, "build-plans", false]);
    const out = await ok(...args, ...plans(40, 20), "--latency-s", 2);
    // 120 + (2 noise + 1 candidate) x 60, and 120 more for the pin run; three attempts per call at worst.
    assertEqual([at(out, "iteration", "total", "app_calls"), at(out, "iteration", "total", "app_calls_max")], [300, 900]);
    assertEqual([at(out, "iteration", "total_if_kept", "app_calls"), at(out, "iteration", "total", "usd")], [420, null]);
    assertEqual([at(out, "next", "step"), at(out, "next", "looks"), at(out, "next", "app_calls")], ["ask-proceed", 3, 300]);
    assertTrue(Number(at(out, "iteration", "total", "seconds")) >= 600);
  });

  test("looks: each noise run held, or that can still finish, is one fewer", async () => {
    suite(40, 20);
    const seal = async (): Promise<unknown[]> => {
      const out = await ok();
      return [at(out, "seal", "looks_needed"), at(out, "seal", "looks_left"), at(out, "next", "step")];
    };
    assertEqual(await seal(), [3, 5, "pick-cluster"]);
    for (const id of ["holdout-n1", "holdout-n2", "holdout-n3"]) holdout(id, "aborted");
    // 3 spent, nothing to show for them.
    ledger("holdout-n1", "holdout-n2", "holdout-n3");
    assertEqual(await seal(), [3, 2, "reseal"]);
    // One of them was cut off and can finish: 2 needed, 2 left.
    holdout("holdout-n3", "running");
    assertEqual(await seal(), [2, 2, "pick-cluster"]);
    const out = await ok();
    assertEqual(at(out, "seal", "can_finish", 0, "run_id"), "holdout-n3");
    assertIn("--resume", at(out, "seal", "can_finish", 0, "resume"));
    // Its plan is gone: its look is spent, and the output says what to look for.
    rmSync(join(fx.state, "work", "plan-holdout-n3.json"));
    assertEqual(await seal(), [3, 2, "reseal"]);
    // 4 spent, one held, one that can finish: 1 needed, 1 left.
    for (const id of ["holdout-n3", "holdout-n4"]) holdout(id, "running");
    holdout("holdout-n4");
    record(["holdout-n4"]);
    ledger("holdout-n1", "holdout-n2", "holdout-n3", "holdout-n4");
    assertEqual(await seal(), [1, 1, "pick-cluster"]);
    // The pair whole, 5 spent: no look for a candidate.
    holdout("holdout-n3");
    record(["holdout-n4", "holdout-n3"]);
    ledger("holdout-n1", "holdout-n2", "holdout-n3", "holdout-n4", "holdout-n5");
    assertEqual(await seal(), [1, 0, "reseal"]);
  });

  test("a finished run the record lacks is recorded first, and a run of another seal never counts", async () => {
    suite(40, 20);
    holdout("holdout-a");
    ledger("holdout-a");
    let out = await ok();
    assertEqual(at(out, "next", "step"), "record-run");
    assertIn("evalup seal-record noise reports/holdout-a", at(out, "next", "do"));
    assertIn("Only if it ran the unedited app", at(out, "next", "do"));
    for (const [kw, why] of [[{ dataset_version: 2 }, "another dataset_version"], [{ scoring_version: SCORING_VERSION - 1 },
      "cannot be resumed"]] as [Record<string, unknown>, string][]) {
      holdout("holdout-a", "running", kw);
      out = await ok();
      assertIn(why, at(out, "seal", "spent_for_nothing", 0, "why"));
      assertEqual(at(out, "seal", "looks_needed"), 3);
    }
  });

  test("a seal record of an older scoring version, or another seal's, holds no pair", async () => {
    suite(40, 20);
    for (const id of ["holdout-a", "holdout-b"]) holdout(id, "ok", { scoring_version: SCORING_VERSION - 1 });
    ledger("holdout-a", "holdout-b");
    record(["holdout-a", "holdout-b"], [], { scoring_version: SCORING_VERSION - 1 });
    let out = await ok();
    assertEqual([at(out, "seal", "looks_needed"), at(out, "seal", "looks_left")], [3, 3]);
    assertIn("are void", at(out, "warnings", 0));
    record(["holdout-a", "holdout-b"], [], { scoring_version: SCORING_VERSION + 1 });
    out = await ok();
    assertEqual([at(out, "next", "step"), at(out, "next", "stop")], ["update-evalup", true]);
    put("datasets/dataset.yaml", "dataset_version: 2\n");
    record(["holdout-a", "holdout-b"]);
    out = await ok();
    assertIn("another seal's", at(out, "warnings", 0));
    assertEqual(at(out, "seal", "looks_needed"), 3);
  });

  test("a cut-off candidate is settled before anything runs, and one that passed is not reverted", async () => {
    suite(40, 20);
    put("candidates/x1/before.json", { id: "x1", files: [] });
    let out = await ok("--run", regression(20, 40), "--cluster", "c1");
    assertEqual([at(out, "next", "step"), at(out, "next", "stop")], ["settle-candidate", true]);
    assertIn("evalup candidate revert", at(out, "next", "do"));
    put("candidates/x1/holdout-gate.json", { keep: true });
    out = await ok();
    assertIn("Never revert it as unproven", at(out, "next", "do"));
    put("candidates/x1/outcome.md", "kept\n");
    assertEqual(at(await ok(), "next", "step"), "pick-cluster");
  });

  test("an older baseline is pinned again, at its own cost, before a cluster is asked for", async () => {
    suite(40, 20);
    put("reports/baseline.json", { run_id: "regression-old", scoring_version: SCORING_VERSION - 1 });
    const out = await ok();
    assertEqual([at(out, "next", "step"), at(out, "next", "app_calls")], ["repin-baseline", null]);
    const pin = await ok(...plans(40, 20).slice(4));
    assertEqual([at(pin, "next", "step"), at(pin, "next", "app_calls"), at(pin, "next", "looks")], ["repin-baseline", 120, 0]);
    // Too few looks for the iteration: that run is not paid for either.
    ledger("a", "b", "c");
    assertEqual(at(await ok(), "next", "step"), "reseal");
  });

  test("before a candidate's look the noise pair counts, and no edit is measured as the unedited app", async () => {
    suite(40, 20);
    const args = ["--run", regression(12, 40), "--cluster", "c1", "--candidate", "x1", ...plans(40, 20).slice(2, 4)];
    // Its edit went in after the third look.
    put("candidates/x1/before.json", { id: "x1", files: [], diffed_at: "2026-12-25T13:30:00Z" });
    holdout("holdout-a");
    ledger("holdout-a");
    record(["holdout-a"]);
    let out = await ok(...args);
    assertEqual([at(out, "next", "step"), at(out, "next", "stop")], ["finish-noise-pair", true]);
    holdout("holdout-b", "ok", {}, 1);
    ledger("holdout-a", "holdout-b");
    record(["holdout-a", "holdout-b"]);
    out = await ok(...args);
    assertEqual(at(out, "power", "noise_disagreements"), 1);
    assertEqual([at(out, "next", "step"), at(out, "next", "looks"), at(out, "next", "app_calls")], ["candidate-look", 1, 60]);
    // The pair disagrees on more cases than the cluster could turn: no look.
    holdout("holdout-b", "ok", {}, 9);
    out = await ok(...args);
    assertEqual([at(out, "power", "can_keep"), at(out, "next", "step"), at(out, "next", "stop")], [false, "grow-suite", true]);
    assertIn("do not spend the look", at(out, "next", "do"));
    // Cut off, its own run finishes on the look it already has.
    holdout("holdout-b", "ok", {}, 1);
    holdout("holdout-c", "running");
    ledger("1", "2", "holdout-a", "holdout-b", "holdout-c");
    out = await ok(...args);
    assertEqual([at(out, "next", "step"), at(out, "seal", "looks_left"), at(out, "seal", "looks_needed")], ["resume-run", 0, 0]);
  });

  test("a run is taken for the candidate whose edit it measured, and is gated, not repeated", async () => {
    suite(40, 20);
    const args = (id: string): string[] => ["--run", regression(12, 40), "--cluster", "c1", "--candidate", id,
      ...plans(40, 20).slice(2, 4)];
    for (const id of ["holdout-a", "holdout-b"]) holdout(id);
    holdout("holdout-x1", "running");
    ledger("holdout-a", "holdout-b", "holdout-x1"); // at 10:00, 11:00 and 12:00
    record(["holdout-a", "holdout-b"]);
    const x1 = { id: "x1", files: [], diffed_at: "2026-12-25T11:30:00Z" };
    put("candidates/x1/before.json", x1);
    assertEqual(at(await ok(...args("x1")), "next", "step"), "resume-run");
    // x1 is reverted and x2's edit is in: x1's run is never finished on it.
    put("candidates/x1/before.json", { ...x1, reverted_at: "2026-12-25T13:00:00Z" });
    put("candidates/x1/outcome.md", "reverted\n");
    put("candidates/x2/before.json", { id: "x2", files: [], diffed_at: "2026-12-25T14:00:00Z" });
    let out = await ok(...args("x2"));
    assertEqual([at(out, "next", "step"), at(out, "seal", "looks_needed")], ["candidate-look", 1]);
    assertIn("candidate 'x1''s", at(out, "seal", "spent_for_nothing", 0, "why"));
    ledger("holdout-a", "holdout-b", "holdout-x1", "4", "5");
    assertEqual(at(await ok(...args("x2")), "next", "step"), "reseal");
    // x1 finished and was recorded, on the last look: what is left is its decision, then what the gate said.
    rmSync(join(fx.state, "candidates"), { recursive: true });
    put("candidates/x1/before.json", x1);
    holdout("holdout-x1");
    assertIn("seal-record candidate reports/holdout-x1", at(await ok(...args("x1")), "next", "do"));
    record(["holdout-a", "holdout-b"], ["holdout-x1"]);
    out = await ok(...args("x1"));
    assertEqual([at(out, "next", "step"), at(out, "next", "looks"), at(out, "next", "stop")], ["gate-candidate", 0, false]);
    for (const [keep, said] of [[true, "ask before anything is recorded or pinned"], [false, "revert the edit"]] as [boolean, string][]) {
      put("candidates/x1/holdout-gate.json", { keep });
      out = await ok(...args("x1"));
      assertEqual(at(out, "next", "step"), "finish-candidate");
      assertIn(said, at(out, "next", "do"));
    }
  });

  test("the owner is asked about a passed candidate until its keep is recorded, and never after (#319)", async () => {
    suite(40, 20);
    const x1 = { id: "x1", files: [], diffed_at: "2026-12-25T11:30:00Z" };
    for (const id of ["holdout-a", "holdout-b", "holdout-x1"]) holdout(id);
    ledger("holdout-a", "holdout-b", "holdout-x1");
    record(["holdout-a", "holdout-b"], ["holdout-x1"]);
    put("candidates/x1/before.json", x1);
    put("candidates/x1/holdout-gate.json", { keep: true });
    // A new session finds it cut off; the same words when it is named.
    const said = async (step: string, ...args: string[]): Promise<string> => {
      const out = await ok(...args);
      assertEqual(at(out, "next", "step"), step);
      return at(out, "next", "do") as string;
    };
    const both = async (): Promise<string[]> => [await said("settle-candidate"), await said("finish-candidate", "--candidate", "x1")];
    for (const text of await both()) {
      assertIn("ask before anything is recorded or pinned", text);
      assertIn("Never revert it as unproven", text);
    }
    // They said yes and the session was cut off before the pin.
    record(["holdout-a", "holdout-b"], ["holdout-x1"], { champion_run: "holdout-x1" });
    for (const text of await both()) {
      assertIn("do not ask the owner again: finish its pin", text);
      assertNotIn("Never revert", text);
    }
    // Nor after the record stops being this seal's: another scoring version, a run deleted, the dataset bumped.
    const kept = { champion_run: "holdout-x1" };
    record(["holdout-a", "holdout-b"], ["holdout-x1"], { ...kept, scoring_version: SCORING_VERSION - 1 });
    assertIn("do not ask the owner again", await said("settle-candidate"));
    record(["holdout-gone", "holdout-b"], ["holdout-x1"], kept);
    assertIn("do not ask the owner again", await said("settle-candidate"));
    record(["holdout-a", "holdout-b"], ["holdout-x1"], kept);
    put("datasets/dataset.yaml", "dataset_version: 2\n");
    for (const text of await both()) assertIn("do not ask the owner again", text);
    put("datasets/dataset.yaml", "dataset_version: 1\n");
    // They said no and it was cut off after the revert: never told to keep, and the next candidate may begin.
    record(["holdout-a", "holdout-b"], ["holdout-x1"]);
    put("candidates/x1/before.json", { ...x1, reverted_at: "2026-12-25T13:00:00Z" });
    assertIn("was reverted since: write its outcome.md", await said("finish-candidate", "--candidate", "x1"));
    const next = await ok();
    assertEqual(at(next, "next", "step"), "pick-cluster");
    assertIn("candidate 'x1': its holdout gate said keep, and its edit was reverted since", at(next, "warnings", 0));
    // An earlier kept candidate's record does not answer for a later one.
    put("candidates/x1/before.json", x1);
    put("candidates/x1/outcome.md", "kept\n");
    put("candidates/x2/before.json", { id: "x2", files: [], diffed_at: "2026-12-25T12:30:00Z" });
    put("candidates/x2/holdout-gate.json", { keep: true });
    holdout("holdout-x2");
    ledger("holdout-a", "holdout-b", "holdout-x1", "holdout-x2");
    record(["holdout-a", "holdout-b"], ["holdout-x1", "holdout-x2"], { champion_run: "holdout-x1" });
    assertIn("ask before anything is recorded or pinned", await said("settle-candidate"));
  });

  test("the pair takes no more cut-off runs than it lacks, and none made on an edited app", async () => {
    suite(40, 20);
    holdout("holdout-a");
    for (const id of ["holdout-b", "holdout-c"]) holdout(id, "running");
    ledger("holdout-a", "holdout-b", "holdout-c");
    record(["holdout-a"]);
    let out = await ok();
    assertEqual([at(out, "seal", "can_finish", 0, "run_id"), at(out, "seal", "spent_for_nothing", 0, "run_id"),
      at(out, "seal", "looks_needed")], ["holdout-b", "holdout-c", 1]);
    // The pair made whole: the third is nobody's, and never recorded as a candidate's.
    for (const id of ["holdout-b", "holdout-c"]) holdout(id);
    record(["holdout-a", "holdout-b"]);
    out = await ok();
    assertEqual([at(out, "next", "step"), at(out, "seal", "not_recorded")], ["pick-cluster", []]);
    record(["holdout-a"]);
    put("candidates/x1/before.json", { id: "x1", files: [], diffed_at: "2026-12-25T10:30:00Z",
      reverted_at: "2026-12-25T14:00:00Z" });
    out = await ok();
    // The record cannot prove what was in the app, so the run is offered with the doubt said, and the caller settles it.
    assertEqual(at(out, "next", "step"), "record-run");
    assertIn("may have run with candidate 'x1''s edit", at(out, "warnings", 0));
    out = await ok("--ignore-run", "holdout-b", "--ignore-run", "holdout-c");
    assertEqual([at(out, "next", "step"), at(out, "seal", "looks_needed"), at(out, "seal", "looks_left")], ["pick-cluster", 2, 2]);
    // Two cut off on the edit and one after it: the clean one is finished first.
    rmSync(join(fx.state, "reports/holdout-seal.json"));
    for (const id of ["holdout-a", "holdout-b", "holdout-c"]) holdout(id, "running");
    put("candidates/x1/before.json", { id: "x1", files: [], diffed_at: "2026-12-25T09:30:00Z",
      reverted_at: "2026-12-25T11:30:00Z" });
    out = await ok();
    assertEqual([at(out, "seal", "can_finish", 0, "run_id"), at(out, "seal", "can_finish", 1, "run_id")], ["holdout-c", "holdout-a"]);
    // A run already recorded, or never made, cannot be ignored in silence.
    record(["holdout-a"]);
    for (const id of ["holdout-a", "nope"]) assertEqual((await plan("--ignore-run", id))[0], 2);
    // Another seal's broken run stops nothing.
    put("datasets/dataset.yaml", "dataset_version: 2\n");
    put("reports/holdout-b/results.json", "{");
    await ok();
  });

  test("no look is spent on an edit that is not in the app, by the real candidate records", async () => {
    suite(40, 20);
    const args = ["--run", regression(12, 40), "--cluster", "c1", "--candidate", "x1", ...plans(40, 20).slice(2, 4)];
    const prompt = join(fx.tmp, "p.md");
    writeFileSync(prompt, "before\n");
    const candidate = async (...argv: string[]): Promise<void> => {
      const proc = await run([...cli(join(SCRIPTS, "candidate.ts")), argv[0] as string, "--state-dir", fx.state, "--app",
        fx.tmp, "--id", "x1", ...argv.slice(1)]);
      assertEqual(proc.code, 0, proc.stdout);
    };
    const step = async (): Promise<unknown> => at(await ok(...args), "next", "step");
    const stamped = (key: string): unknown => at(loads(readFileSync(join(fx.state, "candidates/x1/before.json"), "utf8")), key);
    for (const id of ["holdout-a", "holdout-b"]) holdout(id);
    ledger("holdout-a", "holdout-b");
    record(["holdout-a", "holdout-b"]);
    await candidate("begin", "p.md");
    assertEqual(await step(), "apply-edit");
    writeFileSync(prompt, "after\n");
    await candidate("diff");
    assertEqual(await step(), "candidate-look");
    // Measured and recorded: diffing the same edit again does not make it a new one.
    const diffed = stamped("diffed_at");
    holdout("holdout-x1");
    put("datasets/holdout-looks.jsonl", jsonl([{ run_id: "holdout-a" }, { run_id: "holdout-b" }, { run_id: "holdout-x1", date: diffed }]));
    record(["holdout-a", "holdout-b"], ["holdout-x1"]);
    await Bun.sleep(1100); // the record's times are whole seconds
    await candidate("diff");
    assertEqual([stamped("diffed_at"), await step()], [diffed, "gate-candidate"]);
    record(["holdout-a", "holdout-b"]);
    ledger("holdout-a", "holdout-b");
    await candidate("revert");
    assertEqual(await step(), "apply-edit");
    // A second revert restores nothing, so it does not move the time the edit came out.
    const reverted = stamped("reverted_at");
    await Bun.sleep(1100);
    await candidate("revert");
    assertEqual(stamped("reverted_at"), reverted);
  });

  test("a decided candidate's broken record stops nothing; an undecided one's does", async () => {
    suite(40, 20);
    put("candidates/old/before.json", "{");
    assertEqual((await plan())[0], 2);
    put("candidates/old/outcome.md", "reverted\n");
    assertEqual(at(await ok(), "next", "step"), "pick-cluster");
  });

  test("a suite that must be refused is refused before the re-pin is paid for", async () => {
    suite(48, 5);
    put("reports/baseline.json", { run_id: "regression-old", scoring_version: SCORING_VERSION - 1 });
    const out = await ok(...plans(48, 5).slice(4));
    assertEqual([at(out, "next", "step"), at(out, "next", "stop")], ["grow-suite", true]);
  });

  test("quarantined cases are not counted on, and with no holdout the rate still sizes one", async () => {
    suite(40, 20, 15);
    const args = ["--run", regression(12, 40), "--cluster", "c1"];
    let out = await ok(...args);
    assertEqual([at(out, "suite", "holdout_quarantined"), at(out, "power", "holdout_cases"), at(out, "power", "can_keep")],
      [15, 20, false]);
    suite(9, 0);
    out = await ok("--run", regression(2, 9), "--cluster", "c1");
    assertEqual([at(out, "power", "holdout_cases_needed"), at(out, "suite", "generate"), at(out, "suite", "seal")], [28, 41, 28]);
    assertEqual(at(out, "next", "step"), "grow-suite");
  });

  test("only a cluster the owner answered real, of a run this evalup scored", async () => {
    suite(40, 20);
    const dir = regression(20, 40, "unconfirmed");
    const out = await ok("--run", dir, "--cluster", "c1", ...plans(40, 20));
    assertEqual([at(out, "next", "step"), at(out, "next", "stop")], ["ask-owner", true]);
    put(`reports/${RUN}/manifest.yaml`, { run_id: RUN, mode: "regression", scoring_version: SCORING_VERSION - 1 });
    const [rc, refused] = await plan("--run", dir, "--cluster", "c1");
    assertEqual(rc, 2);
    assertIn("scoring_version", at(refused, "error"));
  });

  test("a budget is held against the run that is kept, and its worst case is a warning", async () => {
    suite(40, 20);
    const cost = put("work/cost.json", { run: { run_id: RUN, k: 3 }, cost: { status: "priced", usd: 1,
      all_repeats: { status: "priced", usd: 1.2, messages_with_usage: 120 } } });
    const args = ["--run", regression(20, 40), "--cluster", "c1", ...plans(40, 20), "--cost-from", cost, "--budget-usd"];
    // $0.01 a message: 420 of them if kept, 1260 at worst.
    let out = await ok(...args, 20);
    assertEqual([at(out, "next", "step"), pd(at(out, "iteration", "total_if_kept", "usd"))], ["ask-proceed", 4.2]);
    out = await ok(...args, 5);
    assertEqual(at(out, "next", "step"), "ask-proceed");
    assertIn("only if no call is retried", dumps(at(out, "warnings")));
    out = await ok(...args, 4);
    assertEqual([at(out, "next", "step"), at(out, "next", "stop")], ["over-budget", true]);
  });

  test("bad input is exit 2 with an error, and never half an answer", async () => {
    suite(40, 20);
    const dir = regression(20, 40);
    const [train, , hold] = [plans(40, 20)[1] as string, 0, plans(40, 20)[3] as string];
    const stale = plans(40, 12)[3] as string;
    await subTests("argv", [["--run", dir], ["--run", dir, "--cluster", "c9"], ["--budget-usd", "3"],
      ["--holdout-plan", train], ["--training-plan", hold], ["--candidate", "none"], ["--holdout-plan", stale],
      ["--suite", "/nonexistent.json"]], async (argv) => {
      const [rc, out] = await plan(...argv);
      assertEqual(rc, 2, dumps(out));
      assertTrue(typeof at(out, "error") === "string");
    });
    put("work/other-k.json", (() => {
      const p = loads(readFileSync(hold, "utf8")) as Dict;
      p.set("k", 1);
      return p;
    })());
    const [rc, out] = await plan("--holdout-plan", join(fx.state, "work/other-k.json"));
    assertEqual(rc, 2);
    assertNotIn("Traceback", dumps(out));
  });
});
