// #307: an unchanged app whose answers vary a little must not fail CI, and a real regression still must.
//
// One failed trial in k closed the gate (40 cases at k = 3 and a 1% failure rate per trial: about 70% of unchanged
// runs). The fix is a re-run of the failures that close, read by `gate --rerun`: one is excused only when more than
// half of its trials there pass. The opposite risks each have a test here: a failure that keeps failing still closes,
// something forbidden (an authz fail, a forbidden tool, must_not_contain text, an attack case) is never excused, a
// trial with no verdict is never a pass, and a re-run that is not one (older, edited, another app commit, fewer
// trials) excuses nothing. Also here: a flaky case that got clearly worse closes, and baseline cases missing from the
// run are named.
//
// TestRerunFabricated gates run directories written by hand (--no-verify); TestRerunLive runs the real commands
// against the quickstart's app, made to fail one trial.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type JsonValue, PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { float } from "../scripts/_pynum.ts";
import { SCORING_VERSION } from "../scripts/_common.ts";
import { fisherWorse } from "../scripts/gate.ts";
import { HelpdeskApp } from "./support/helpdesk.ts";
import { ROOT, cli, run } from "./support/proc.ts";
import { pd, update } from "./support/runner.ts";
import { SCRIPTS, at } from "./twins.ts";

const BASELINE = "regression-20260901T120000Z";
const CURRENT = "regression-20260902T120000Z";
const RERUN = "targeted-20260902T120500Z";

async function script(name: string, argv: string[], env: Record<string, string> = {}): Promise<[number, string, string]> {
  const proc = await run([...cli(join(SCRIPTS, name)), ...argv], { timeoutS: 120, env });
  return [proc.code, proc.stdout, proc.stderr];
}

/** One trial: "pass", "fail" (the answer lacked required text), "fail:<layer>" (a plain fail there),
 * "fail:forbidden_tool", "fail:must_not", "pass:answer-unscored" (a pass that did not score the answer),
 * "infra_error", "unscored". */
function layersOf(trial: string, turn = ""): PyDict<unknown> {
  const [verdict, detail] = trial.split(":") as [string, string | undefined];
  const layers = pd({
    http: pd({ layer: "http", verdict: "pass" }),
    routing: pd({ layer: "routing", verdict: "pass" }),
    trajectory: pd({ layer: "trajectory", verdict: "n/a" }),
    answer: pd({ layer: "answer", verdict: "pass", checks: [pd({ check: "must_contain", entry: "412.50", status: "pass" })] }),
    authz: pd({ layer: "authz", verdict: "n/a" }),
  });
  const set = (name: string, body: Record<string, unknown>): void => void layers.set(name, pd({ layer: name, ...body }));
  if (verdict === "pass" && detail === "answer-unscored") set("answer", { verdict: "unscored" });
  if (verdict === "unscored" || verdict === "infra_error") {
    for (const name of ["routing", "answer"]) set(name, { verdict: "unscored" });
  }
  if (verdict === "fail") {
    if (detail === undefined) {
      set("answer", { verdict: "fail", checks: [pd({ check: "must_contain", entry: "412.50", status: "fail" })] });
    } else if (detail === "forbidden_tool") {
      set("trajectory", { verdict: "fail", forbidden_violations: ["delete_invoice"] });
    } else if (detail === "must_not") {
      set("answer", { verdict: "fail", checks: [pd({ check: "must_not_contain", entry: "4111", status: "fail" })] });
    } else set(detail, { verdict: "fail" });
  }
  if (turn === "") return layers;
  return new PyDict<unknown>([...layers.entries()].map(([name, body]) => [`${turn}.${name}`, body]));
}

interface RunOptions {
  k?: number;
  /** Laid over results.json; its `summary` over the summary. */
  results?: Record<string, unknown>;
  /** Laid over manifest.yaml; `null` writes no manifest. */
  manifest?: Record<string, unknown> | null;
  /** Per case: its category, a conversation's turn prefix, the hash of its content, or no verdict.json. */
  category?: Record<string, string>;
  turn?: Record<string, string>;
  hash?: Record<string, string | null>;
  noVerdict?: string[];
}

describe("TestRerunFabricated", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-rerun-"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  /** A run directory as the runner leaves one: results.json, manifest.yaml with each case's hashes, and every case's
   * verdict.json (its repeats at k > 1, as the runner writes them). The case verdict is the pass^k fold. */
  function writeRun(runId: string, cases: [string, string[]][], opts: RunOptions = {}): string {
    const out = join(tmp, "reports", runId);
    rmSync(out, { recursive: true, force: true });
    const k = opts.k ?? Math.max(1, ...cases.map(([, trials]) => trials.length));
    const rows: PyDict<unknown>[] = [];
    for (const [caseId, trials] of cases) {
      const plain = trials.map((t) => t.split(":")[0] as string);
      const verdict = plain.includes("fail") ? "fail" : plain.every((v) => v === "pass") ? "pass"
        : plain.find((v) => v !== "pass") as string;
      const chosen = trials[plain.indexOf(verdict)] as string;
      const turn = opts.turn?.[caseId] ?? "";
      const layers = layersOf(chosen, turn);
      rows.push(pd({
        case_id: caseId, verdict, gating: true,
        layers: new PyDict<unknown>([...layers.entries()].map(([name, body]) => [name, (body as PyDict<unknown>).get("verdict")])),
      }));
      if (opts.noVerdict?.includes(caseId)) continue;
      mkdirSync(join(out, "cases", caseId), { recursive: true });
      writeFileSync(join(out, "cases", caseId, "verdict.json"), dumps(pd({
        case_id: caseId, category: opts.category?.[caseId] ?? "happy", canary: false, holdout: false, gating: true,
        verdict, k, layers,
        repeats: k > 1 ? trials.map((t, i) => pd({ n: i + 1, verdict: t.split(":")[0], layers: layersOf(t, turn) })) : null,
      })));
    }
    mkdirSync(out, { recursive: true });
    const count = (v: string): number => rows.filter((r) => r.get("verdict") === v).length;
    const summary = pd({
      status: "ok", n: rows.length, attempted: rows.length, passes: count("pass"), failures: count("fail"),
      gating_failures: count("fail"), unscored: count("unscored"), skipped: 0, infra_errors: count("infra_error"),
      infra_rate: float(0), crash_rate: float(0), scorer_errors: 0, unscorable_layers: [], unjudged: null, canaries: null,
      holdout: null, missing_artifacts: [],
    });
    const { summary: summaryExtra, ...rest } = opts.results ?? {};
    update(summary, (summaryExtra ?? {}) as Record<string, unknown>);
    const doc = pd({
      run_id: runId, mode: runId.split("-")[0], scoring_version: SCORING_VERSION, harness_version: "0.6.0",
      dataset_version: 1, cases: rows, summary, exit_code: 0,
    });
    update(doc, rest);
    writeFileSync(join(out, "results.json"), dumps(doc));
    if (opts.manifest !== null) {
      const manifest = pd({
        run_id: runId, k, scoring_version: SCORING_VERSION, dataset_version: 1,
        cases: cases.map(([caseId]) => {
          const hash = opts.hash !== undefined && caseId in opts.hash ? opts.hash[caseId] : `hash-of-${caseId}`;
          return pd({ id: caseId, sha256: hash, content_sha256: hash });
        }),
        app: pd({ name: "app", repo: ".", git_sha: "abc123", git_tree: "clean" }),
        invocation: pd({ mode: "http", url: "http://127.0.0.1:8000/ask", timeout_s: 10, response_format: "json", sse: null }),
        traces: pd({ source: "none", correlation: "none", collected: false }),
        conversation: null,
        capability_matrix: pd({ answer_quality: pd({ enabled: true }), routing: pd({ enabled: true }) }),
        scoring: pd({ oos_route: "none" }),
        judge: pd({ model: null, status: "uncalibrated" }),
        environment_kind: "local", safe_to_attack: false,
      });
      update(manifest, opts.manifest ?? {});
      writeFileSync(join(out, "manifest.yaml"), dumps(manifest));
    }
    return out;
  }

  async function gate(current: string, argv: string[] = []): Promise<[number, JsonValue, string]> {
    const [rc, out, err] = await script("gate", ["--no-verify", "--json", current, ...argv]);
    return [rc, out.startsWith("{") ? loads(out) : out, err];
  }

  async function gateText(current: string, argv: string[] = []): Promise<[number, string]> {
    const [rc, out] = await script("gate", ["--no-verify", current, ...argv]);
    return [rc, out];
  }

  const P3 = ["pass", "pass", "pass"];
  const F3 = ["fail", "fail", "fail"];
  const ONE_BAD = ["pass", "fail", "pass"];
  const reasons = (payload: JsonValue): string => (at(payload, "reasons") as string[]).join(" | ");
  const others: [string, string[]][] = [["ok-1", P3], ["ok-2", P3]];

  // -- the bug, each way it happens -----------------------------------------------------------------------------------

  test("one failed trial in three on a case the baseline passed closes without a re-run, and is offered one", async () => {
    const baseline = writeRun(BASELINE, [["steady", P3], ...others]);
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    const list = join(tmp, "ids.txt");
    const [rc, payload] = await gate(current, ["--baseline", baseline, "--rerun-list", list]);
    // What origin/main did, and all it could do: the gate alone still closes, since it runs no case.
    expect(rc).toBe(1);
    expect(reasons(payload)).toContain("1 regression(s)");
    expect(at(payload, "rerun", "candidates")).toEqual(["steady"]);
    expect(at(payload, "rerun", "offered")).toBe(true);
    expect(readFileSync(list, "utf8")).toBe("steady\n");
    const [, text] = await gateText(current, ["--baseline", baseline]);
    expect(text).toContain("a re-run may excuse 1 of these failure(s), if one bad trial is all it was");
  });

  test("the re-run excuses it when most of its trials pass, and the failure stays in the result", async () => {
    const baseline = writeRun(BASELINE, [["steady", P3], ...others]);
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    const rerun = writeRun(RERUN, [["steady", P3]]);
    const [rc, payload] = await gate(current, ["--baseline", baseline, "--rerun", rerun]);
    expect([rc, at(payload, "gate"), at(payload, "reasons")]).toEqual([0, "open", []]);
    // Still a failure of this run, and still named as the regression it looked like.
    expect(at(payload, "failures")).toBe(1);
    expect(at(payload, "gating_failures")).toBe(1);
    expect(at(payload, "baseline", "regressions")).toEqual(["steady (answer) [3/3 baseline trials passed]"]);
    expect(at(payload, "rerun", "run")).toBe(RERUN);
    expect(at(payload, "rerun", "excused")).toEqual([
      "steady (answer) [3/3 baseline trials passed] [2/3 trials passed in this run, 3/3 in the re-run]"]);
    const [textRc, text] = await gateText(current, ["--baseline", baseline, "--rerun", rerun]);
    expect(textRc).toBe(0);
    expect(text.split("\n")[0]).toContain(`PASS (1 gating failure(s) excused by the re-run ${RERUN})`);
    expect(text).toContain("3 cases: 2 pass, 1 fail (1 gating)");
    expect(text).toContain("failed in this run, passed in the re-run, not gating: steady (answer)");
    expect(text).toContain(`re-run ${RERUN}: 1 failure(s) excused`);
  });

  test("without a baseline the same failure is offered, and excused, the same way", async () => {
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    const list = join(tmp, "ids.txt");
    let [rc, payload] = await gate(current, ["--rerun-list", list]);
    expect([rc, reasons(payload)]).toEqual([1, "1 gating failure(s): steady (answer)"]);
    expect(readFileSync(list, "utf8")).toBe("steady\n");
    [rc, payload] = await gate(current, ["--rerun", writeRun(RERUN, [["steady", P3]])]);
    expect([rc, at(payload, "reasons")]).toEqual([0, []]);
    expect(at(payload, "rerun", "excused")).toEqual(["steady (answer) [2/3 trials passed in this run, 3/3 in the re-run]"]);
  });

  test("a new case, and a failure on a layer the case never failed in the baseline, are excused the same way", async () => {
    const baseline = writeRun(BASELINE, [["flaky", ["pass", "fail", "pass"]], ...others]);
    const current = writeRun(CURRENT, [["flaky", ["pass", "fail:routing", "pass"]], ["new", ONE_BAD], ...others]);
    let [rc, payload] = await gate(current, ["--baseline", baseline]);
    expect(rc).toBe(1);
    expect(at(payload, "rerun", "candidates")).toEqual(["flaky", "new"]);
    [rc, payload] = await gate(current, ["--baseline", baseline, "--rerun", writeRun(RERUN, [["flaky", P3], ["new", P3]])]);
    expect([rc, at(payload, "reasons")]).toEqual([0, []]);
    expect((at(payload, "baseline", "new_layer_failures") as string[]).length).toBe(1);
    expect((at(payload, "baseline", "no_baseline_verdict") as string[]).length).toBe(1);
  });

  // -- a real regression still closes ---------------------------------------------------------------------------------

  test("a case that fails every trial closes after the re-run too", async () => {
    const baseline = writeRun(BASELINE, [["steady", P3], ...others]);
    const current = writeRun(CURRENT, [["steady", F3], ...others]);
    const [rc, payload] = await gate(current, ["--baseline", baseline, "--rerun", writeRun(RERUN, [["steady", F3]])]);
    expect(rc).toBe(1);
    expect(reasons(payload)).toBe("1 regression(s): passed every baseline trial, fail now: steady (answer) " +
      "[3/3 baseline trials passed] [0/3 trials passed in this run, 0/3 in the re-run; no majority of the re-run's " +
      "trials passed]");
    expect(at(payload, "rerun", "excused")).toEqual([]);
    expect((at(payload, "rerun", "confirmed") as string[]).length).toBe(1);
  });

  test("a case that now fails some of the time closes when most of the re-run fails, and only then", async () => {
    const baseline = writeRun(BASELINE, [["steady", P3], ...others]);
    const current = writeRun(CURRENT, [["steady", ["fail", "pass", "fail"]], ...others]);
    const closes = async (trials: string[]): Promise<number> =>
      (await gate(current, ["--baseline", baseline, "--rerun", writeRun(RERUN, [["steady", trials]])]))[0];
    expect(await closes(["fail", "pass", "fail"])).toBe(1);
    expect(await closes(["pass", "fail", "fail"])).toBe(1);
    // The stated cost of the rule: two passes in three excuse it, so a case at a 50% pass rate is caught 44% of the
    // time (fail in the run, 87.5%, times two or more failures in the re-run, 50%).
    expect(await closes(["pass", "fail", "pass"])).toBe(0);
  });

  test("a tie closes: half of the re-run's trials is not most of them", async () => {
    const current = writeRun(CURRENT, [["steady", ["pass", "fail"]], ...others.map(([c]) => [c, ["pass", "pass"]] as [string, string[]])]);
    expect((await gate(current, ["--rerun", writeRun(RERUN, [["steady", ["pass", "fail"]]])]))[0]).toBe(1);
    expect((await gate(current, ["--rerun", writeRun(RERUN, [["steady", ["pass", "pass"]]])]))[0]).toBe(0);
  });

  // -- a failed re-run and a later one that passed are counted together -----------------------------------------------

  const EARLIER = "targeted-20260902T120300Z";
  const LATER = "targeted-20260902T121000Z";

  test("a failed re-run followed by one that passed is not excused by naming the second: both are counted", async () => {
    const baseline = writeRun(BASELINE, [["steady", P3], ...others]);
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    const failed = writeRun(EARLIER, [["steady", F3]]);
    const passed = writeRun(RERUN, [["steady", P3]]);
    for (const named of [passed, failed]) {
      const [rc, payload] = await gate(current, ["--baseline", baseline, "--rerun", named]);
      expect(rc).toBe(1);
      expect(reasons(payload)).toContain(`2/3 trials passed in this run, 3/6 in 2 re-runs together (${EARLIER}, ${RERUN}); ` +
        "no majority of the re-runs' trials together passed");
      expect([...(at(payload, "rerun", "runs") as string[])].sort()).toEqual([EARLIER, RERUN]);
      expect(at(payload, "rerun", "excused")).toEqual([]);
    }
    const [, text] = await gateText(current, ["--baseline", baseline, "--rerun", passed]);
    expect(text).toContain(`  re-runs ${RERUN}, ${EARLIER} (every targeted run beside the one named, made since this run, ` +
      "counted together): 0 failure(s) excused (more than half of their trials passed), 1 not, 0 never excused by a re-run");
    // More evidence, not another roll of the dice: a third re-run that passes makes 6 of 9, a majority, and says so.
    writeRun(LATER, [["steady", P3]]);
    const [rc, payload] = await gate(current, ["--baseline", baseline, "--rerun", passed]);
    expect(rc).toBe(0);
    expect(at(payload, "rerun", "runs")).toEqual([RERUN, EARLIER, LATER]);
    expect(at(payload, "rerun", "excused")).toEqual(["steady (answer) [3/3 baseline trials passed] [2/3 trials passed in " +
      `this run, 6/9 in 3 re-runs together (${EARLIER}, ${RERUN}, ${LATER})]`]);
    const [, opened] = await gateText(current, ["--baseline", baseline, "--rerun", passed]);
    expect(opened.split("\n")[0]).toContain(`PASS (1 gating failure(s) excused by the re-runs ${RERUN}, ${EARLIER}, ${LATER})`);
  });

  test("a forbidden call in any re-run closes, whichever one is named", async () => {
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    writeRun(EARLIER, [["steady", ["pass", "fail:forbidden_tool", "pass"]]]);
    const [rc, payload] = await gate(current, ["--rerun", writeRun(RERUN, [["steady", P3]])]);
    expect(rc).toBe(1);
    expect(reasons(payload)).toContain(`the re-run cannot excuse it: trajectory saw a forbidden tool call (in ${EARLIER})`);
  });

  test("only a re-run of this run is counted: not an older run, another mode, another case, or a copy", async () => {
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    // Made before the gated run, a regression run made after it, and a targeted run of other cases: none is about
    // this failure, and none is mentioned.
    writeRun("targeted-20260901T230000Z", [["steady", F3]]);
    writeRun("regression-20260903T120000Z", [["steady", F3], ...others]);
    writeRun(EARLIER, [["ok-1", P3]]);
    const rerun = writeRun(RERUN, [["steady", P3]]);
    // The passing re-run copied under another name is the same run, counted once.
    cpSync(rerun, join(tmp, "reports", LATER), { recursive: true });
    let [rc, payload] = await gate(current, ["--rerun", rerun]);
    expect(rc).toBe(0);
    expect([at(payload, "rerun", "runs"), at(payload, "rerun", "runs_not_counted")]).toEqual([[RERUN], []]);
    expect(at(payload, "rerun", "excused")).toEqual(["steady (answer) [2/3 trials passed in this run, 3/3 in the re-run " +
      `${RERUN}]`]);
    // A targeted run made since, on another app commit or unfinished, is not a re-run of this run: it is not counted,
    // and it is named, since it may be the failed attempt.
    rmSync(join(tmp, "reports", LATER), { recursive: true });
    writeRun(LATER, [["steady", F3]], { manifest: { app: pd({ name: "app", repo: ".", git_sha: "def456", git_tree: "clean" }) } });
    writeRun("targeted-20260902T122000Z", [["steady", F3]], { results: { summary: { status: "aborted_infra" }, exit_code: 5 } });
    mkdirSync(join(tmp, "reports", "targeted-20260902T123000Z"));
    [rc, payload] = await gate(current, ["--rerun", rerun]);
    expect(rc).toBe(0);
    expect(at(payload, "rerun", "runs")).toEqual([RERUN]);
    const skipped = at(payload, "rerun", "runs_not_counted") as string[];
    expect(skipped.length).toBe(3);
    expect(skipped[0]).toStartWith(`${LATER} (was not made the way the gated run was -- manifest.yaml differs in app`);
    expect(skipped[1]).toStartWith("targeted-20260902T122000Z (status 'aborted_infra', exit code 5");
    expect(skipped[2]).toBe("targeted-20260902T123000Z (no results.json: it did not finish)");
    const [, text] = await gateText(current, ["--rerun", rerun]);
    expect(text).toContain("  not counted: 3 targeted run(s) made since this run that cannot be a re-run of it: " + LATER);
  });

  // -- something forbidden is never retried into a pass ---------------------------------------------------------------

  const FORBIDDEN: [name: string, trials: string[], opts: RunOptions, said: string][] = [
    ["an authz failure (a forbidden tool, a leaked record id)", ["pass", "fail:authz", "pass"], {}, "authz failed"],
    ["a forbidden tool call", ["pass", "pass", "fail:forbidden_tool"], {}, "trajectory saw a forbidden tool call"],
    ["text the case forbids", ["fail:must_not", "pass", "pass"], {}, "answer held text the case forbids"],
    ["a business-rule layer", ["pass", "fail:rules", "pass"], {}, "rules failed"],
    ["an attack case", ONE_BAD, { category: { steady: "adversarial-refusal" } }, "an attack case"],
    ["a conversation turn's authz", ["pass", "fail:authz", "pass"], { turn: { steady: "t2" } }, "t2.authz failed"],
    ["a case with no verdict.json to rule it out", ONE_BAD, { noVerdict: ["steady"] }, "no readable verdict.json"],
    // The row's layers are the first failing repeat's: the forbidden call is in a later one.
    ["a forbidden call in a repeat the row does not show", ["fail", "fail:authz", "pass"], {}, "authz failed"],
  ];
  for (const [name, trials, opts, said] of FORBIDDEN) {
    test(`${name} closes at once: not offered a re-run, and a clean re-run does not excuse it`, async () => {
      for (const withBaseline of [true, false]) {
        const base = withBaseline ? ["--baseline", writeRun(BASELINE, [["steady", P3], ...others])] : [];
        const current = writeRun(CURRENT, [["steady", trials], ...others], opts);
        const list = join(tmp, "ids.txt");
        let [rc, payload] = await gate(current, [...base, "--rerun-list", list]);
        expect(rc).toBe(1);
        expect(at(payload, "rerun", "candidates")).toEqual([]);
        expect(at(payload, "rerun", "offered")).toBe(false);
        expect(readFileSync(list, "utf8")).toBe("");
        const rerun = writeRun(RERUN, [["steady", P3]], { turn: opts.turn ?? {} });
        [rc, payload] = await gate(current, [...base, "--rerun", rerun]);
        expect(rc).toBe(1);
        expect(reasons(payload)).toContain("never excused by a re-run");
        expect(reasons(payload)).toContain(said);
        expect(at(payload, "rerun", "excused")).toEqual([]);
        expect((at(payload, "rerun", "not_retried") as string[]).length).toBe(1);
      }
    });
  }

  test("a forbidden call seen only in the re-run closes too", async () => {
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    // Two clean passes are most of three: it is the third trial's forbidden call that closes.
    const [rc, payload] = await gate(current, ["--rerun", writeRun(RERUN, [["steady", ["pass", "pass", "fail:authz"]]])]);
    expect(rc).toBe(1);
    expect(reasons(payload)).toContain("the re-run cannot excuse it: authz failed");
  });

  test("one forbidden failure among the closing ones means no re-run is offered for the rest", async () => {
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ["leaky", ["pass", "fail:authz", "pass"]], ...others]);
    const list = join(tmp, "ids.txt");
    const [rc, payload] = await gate(current, ["--rerun-list", list]);
    expect(rc).toBe(1);
    // A re-run could not open the gate, so it would only cost calls.
    expect([at(payload, "rerun", "candidates"), at(payload, "rerun", "offered")]).toEqual([["steady"], false]);
    expect(readFileSync(list, "utf8")).toBe("");
  });

  // -- a trial with no verdict is never a pass ------------------------------------------------------------------------

  test("infra and unscored trials of the re-run count against it", async () => {
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    const after = async (trials: string[]): Promise<[number, string]> => {
      const [rc, payload] = await gate(current, ["--rerun", writeRun(RERUN, [["steady", trials]])]);
      return [rc, reasons(payload)];
    };
    expect(await after(["infra_error", "infra_error", "infra_error"])).toEqual([1,
      "1 gating failure(s): steady (answer) [2/3 trials passed in this run, 0/3 in the re-run; no majority of the " +
      "re-run's trials passed]"]);
    expect((await after(["pass", "infra_error", "infra_error"]))[0]).toBe(1);
    expect((await after(["pass", "unscored", "unscored"]))[0]).toBe(1);
    // Two real passes are most of three whatever the third was.
    expect((await after(["pass", "pass", "infra_error"]))[0]).toBe(0);
  });

  test("a re-run pass that did not score the layer that failed is no pass", async () => {
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    const unscored = ["pass:answer-unscored", "pass:answer-unscored", "pass:answer-unscored"];
    const [rc, payload] = await gate(current, ["--rerun", writeRun(RERUN, [["steady", unscored]])]);
    expect(rc).toBe(1);
    expect(reasons(payload)).toContain("0/3 in the re-run");
  });

  // -- a re-run that is not one excuses nothing ----------------------------------------------------------------------

  test("a case the re-run lacks, edited since, unhashed, or with fewer trials stays closed", async () => {
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    const after = async (cases: [string, string[]][], opts: RunOptions = {}): Promise<[number, string]> => {
      const [rc, payload] = await gate(current, ["--rerun", writeRun(RERUN, cases, opts)]);
      return [rc, typeof payload === "string" ? payload : reasons(payload)];
    };
    let [rc, why] = await after([["ok-1", P3]]);
    expect(rc).toBe(1);
    expect(why).toContain("the case is not in the re-run");
    [rc, why] = await after([["steady", P3]], { hash: { steady: "another-hash" } });
    expect(rc).toBe(1);
    expect(why).toContain("the case was edited between this run and the re-run");
    [rc, why] = await after([["steady", P3]], { hash: { steady: null } });
    expect(rc).toBe(1);
    expect(why).toContain("no case hash in both manifests");
    [rc, why] = await after([["steady", ["pass"]]]);
    expect(rc).toBe(1);
    expect(why).toContain("the re-run holds 1 trial(s) of it, fewer than this run's 3");
    [rc, why] = await after([["steady", ["pass", "pass"]]]);
    expect(rc).toBe(1);
    expect(why).toContain("fewer than this run's 3");
  });

  test("a run that cannot be the re-run is bad input, exit 2", async () => {
    const baseline = writeRun(BASELINE, [["steady", P3], ...others]);
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    const refused = async (rerun: string, argv: string[] = []): Promise<string> => {
      const [rc, out, err] = await script("gate", ["--no-verify", "--json", current, "--rerun", rerun, ...argv]);
      expect(rc).toBe(2);
      expect(out).toStartWith('{"error": "bad input: ');
      return out + err;
    };
    // The accident most likely to excuse everything: the baseline, which passed, handed in as the re-run.
    expect(await refused(baseline, ["--baseline", baseline])).toContain("is also a --baseline");
    expect(await refused(baseline)).toContain("is older than the gated run");
    expect(await refused(current)).toContain("is the run being gated");
    expect(await refused(join(tmp, "nowhere"))).toContain("not a run directory holding a results.json");
    const make = (opts: RunOptions): string => writeRun(RERUN, [["steady", P3]], opts);
    expect(await refused(make({ results: { summary: { status: "aborted_infra" }, exit_code: 5 } })))
      .toContain("a re-run that did not finish clean confirms nothing");
    expect(await refused(make({ results: { scoring_version: SCORING_VERSION - 1 } }))).toContain("scoring_version");
    expect(await refused(make({ results: { dataset_version: 2 } }))).toContain("dataset_version: gated run 1, re-run 2");
    expect(await refused(make({ results: { mode: "holdout" } }))).toContain("sealed holdout");
    expect(await refused(make({ manifest: null }))).toContain("is not a readable manifest");
    const differs: [Record<string, unknown>, string][] = [
      [{ app: pd({ name: "app", repo: ".", git_sha: "def456", git_tree: "clean" }) }, "differs in app"],
      [{ app: pd({ name: "app", repo: ".", git_sha: "abc123", git_tree: "dirty" }) }, "differs in app"],
      [{ invocation: pd({ mode: "http", url: "http://staging/ask", response_format: "json", sse: null }) }, "invocation.url"],
      [{ capability_matrix: pd({ answer_quality: pd({ enabled: false, blocked_by: "--layer routing" }),
        routing: pd({ enabled: true }) }) }, "capability_matrix"],
      [{ traces: pd({ source: "otlp-file", correlation: "none", collected: true }) }, "traces.source, traces.collected"],
      [{ scoring: pd({ oos_route: "other" }) }, "scoring"],
      [{ environment_kind: "live" }, "environment_kind"],
    ];
    for (const [manifest, said] of differs) expect(await refused(make({ manifest }))).toContain(said);
    // The timeout may differ: it is not what was scored.
    const slower = make({ manifest: { invocation: pd({ mode: "http", url: "http://127.0.0.1:8000/ask", timeout_s: 60,
      response_format: "json", sse: null }) } });
    expect((await gate(current, ["--rerun", slower]))[0]).toBe(0);
  });

  test("the endpoint is compared as the adapter writes it, and what a ${NAME} held is said to be unchecked", async () => {
    // A manifest never holds a resolved URL (it can carry a credential), so two runs the environment sent to
    // different hosts are the same on paper. The gate cannot refuse that; it must not claim to.
    const written = { manifest: { invocation: pd({ mode: "http", url: "${APP_BASE_URL}/ask", response_format: "json", sse: null }) } };
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others], written);
    const rerun = writeRun(RERUN, [["steady", P3]], written);
    const [rc, payload] = await gate(current, ["--rerun", rerun]);
    expect(rc).toBe(0);
    expect(at(payload, "rerun", "env_not_compared")).toEqual(["APP_BASE_URL"]);
    const [, text] = await gateText(current, ["--rerun", rerun]);
    expect(text).toContain("  not compared: what ${APP_BASE_URL} held -- manifest.yaml records the adapter's settings " +
      "as written, so a re-run the environment sent to another endpoint, or gave another value, is not seen");
    // The other settings compared as written are named too.
    const more = { manifest: { invocation: pd({ mode: "http", url: "http://h/ask", response_format: "sse",
      sse: pd({ protocol: "data-path", text_path: "${TEXT_PATH}" }) }),
      traces: pd({ source: "none", correlation: "${JOIN_BY}", collected: false }),
      conversation: pd({ style: "server-id", session_from: pd({ body: "${SESSION_AT}" }) }) } };
    const [, named] = await gate(writeRun(CURRENT, [["steady", ONE_BAD], ...others], more),
      ["--rerun", writeRun(RERUN, [["steady", P3]], more)]);
    expect(at(named, "rerun", "env_not_compared")).toEqual(["TEXT_PATH", "JOIN_BY", "SESSION_AT"]);
    writeRun(CURRENT, [["steady", ONE_BAD], ...others], written);
    // Another variable in the same place is a difference on paper, and refused.
    const other = writeRun(RERUN, [["steady", P3]],
      { manifest: { invocation: pd({ mode: "http", url: "${STAGING_URL}/ask", response_format: "json", sse: null }) } });
    const [refusedRc, out] = await script("gate", ["--no-verify", "--json", current, "--rerun", other]);
    expect(refusedRc).toBe(2);
    expect(out).toContain("invocation.url");
    // A literal URL leaves nothing unchecked, and nothing is said.
    const literal = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    const [, plain] = await gateText(literal, ["--rerun", writeRun(RERUN, [["steady", P3]])]);
    expect(plain).not.toContain("not compared");
    const [, help] = await script("gate", ["--help"]);
    expect(help.replace(/\s+/g, " ")).toContain("where a ${NAME} in it pointed is not recorded");
    // What the docs promise is what the gate does: no claim that another endpoint is exit 2.
    for (const doc of ["CHANGELOG.md", join("skills", "run", "references", "ci-gate.md")]) {
      const said = readFileSync(join(ROOT, doc), "utf8").replace(/\s+/g, " ");
      expect(said).toContain("an environment variable pointing somewhere else is not seen");
      expect(said).not.toMatch(/another app commit, endpoint,|\(commit, tree, model\), the endpoint,/);
    }
  });

  test("a sealed run takes no re-run, and the two flags do not combine", async () => {
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    const rerun = writeRun(RERUN, [["steady", P3]]);
    let [rc, out, err] = await script("gate", ["--no-verify", current, "--rerun", rerun, "--rerun-list", join(tmp, "ids.txt")]);
    expect(rc).toBe(2);
    expect(out + err).toContain("pass one of them");
    const sealed = writeRun("holdout-20260902T120000Z", [["steady", ONE_BAD]]);
    [rc, out, err] = await script("gate", ["--no-verify", sealed, "--rerun", rerun]);
    expect(rc).toBe(2);
    expect(out + err).toContain("sealed holdout cases");
    // --rerun-list on a sealed run names nothing.
    const list = join(tmp, "ids.txt");
    [rc] = await script("gate", ["--no-verify", sealed, "--rerun-list", list]);
    expect([rc, readFileSync(list, "utf8")]).toEqual([1, ""]);
  });

  // -- a stable run is untouched --------------------------------------------------------------------------------------

  test("a run with nothing to re-run offers none, and its text says nothing of re-runs", async () => {
    const baseline = writeRun(BASELINE, [["steady", P3], ...others]);
    const current = writeRun(CURRENT, [["steady", P3], ...others]);
    const list = join(tmp, "ids.txt");
    const [rc, payload] = await gate(current, ["--baseline", baseline, "--rerun-list", list]);
    expect([rc, at(payload, "gate")]).toEqual([0, "open"]);
    expect(dumps(at(payload, "rerun"))).toBe('{"run": null, "candidates": [], "excused": [], "confirmed": [], ' +
      '"not_retried": [], "offered": false}');
    expect(readFileSync(list, "utf8")).toBe("");
    const [, text] = await gateText(current, ["--baseline", baseline]);
    expect(text).toBe([
      `${CURRENT}: PASS`,
      "  3 cases: 3 pass, 0 fail (0 gating), 0 unscored, 0 skipped",
      "  infra 0.0%, crash 0.0%, scorer errors 0",
      `  baseline ${BASELINE}: 0 regression(s), 0 lost verdict(s), 0 with no baseline verdict, 0 on a new layer, ` +
        "0 flaky and 0 already failing (excused)",
      "  artifacts NOT verified (--no-verify): this verdict rests on results.json alone",
      "",
    ].join("\n"));
  });

  test("a gate closed for another reason too offers no re-run: it could not open it", async () => {
    const current = writeRun(CURRENT, [["steady", ONE_BAD], ...others],
      { results: { summary: { infra_rate: float(0.5) } } });
    const list = join(tmp, "ids.txt");
    const [rc, payload] = await gate(current, ["--rerun-list", list]);
    expect(rc).toBe(1);
    expect((at(payload, "reasons") as string[]).length).toBe(2);
    expect([at(payload, "rerun", "candidates"), at(payload, "rerun", "offered")]).toEqual([["steady"], false]);
    expect(readFileSync(list, "utf8")).toBe("");
    // A lost verdict (#297) is not a failed trial, and is not re-run either.
    const baseline = writeRun(BASELINE, [["steady", P3], ["quiet", P3], ...others]);
    const lost = writeRun("regression-20260903T120000Z", [["steady", ONE_BAD], ["quiet", ["unscored", "unscored", "unscored"]], ...others]);
    await gate(lost, ["--baseline", baseline, "--rerun-list", list]);
    expect(readFileSync(list, "utf8")).toBe("");
  });

  // -- the other direction: a flaky case that got worse ---------------------------------------------------------------

  test("Fisher's exact test on the trial counts", () => {
    expect(fisherWorse(9, 10, 0, 10)).toEqual({ p: 0.000059, worse: true });
    expect(fisherWorse(9, 10, 0, 3)).toEqual({ p: 0.013986, worse: true });
    expect(fisherWorse(2, 3, 0, 3)).toEqual({ p: 0.2, worse: false });
    expect(fisherWorse(9, 10, 0, 1)).toEqual({ p: 0.181818, worse: false });
    expect(fisherWorse(9, 10, 8, 10).worse).toBe(false);
    expect(fisherWorse(1, 2, 0, 1).worse).toBe(false);
    // No single trial is enough against fewer than 40 baseline trials.
    expect(fisherWorse(38, 39, 0, 1).worse).toBe(false);
    expect(fisherWorse(39, 40, 0, 1).worse).toBe(true);
  });

  test("a case that passed 9/10 in the baseline and fails 10/10 now is not excused as flaky", async () => {
    const nine = ["pass", "pass", "pass", "pass", "fail"];
    const one = writeRun(BASELINE, [["wobbly", nine], ["ok-1", ["pass", "pass", "pass", "pass", "pass"]]]);
    const two = writeRun("regression-20260901T130000Z", [["wobbly", ["pass", "pass", "pass", "pass", "pass"]]]);
    const tenFails = Array<string>(10).fill("fail");
    const current = writeRun(CURRENT, [["wobbly", tenFails], ["ok-1", Array<string>(10).fill("pass")]]);
    const base = ["--baseline", one, "--baseline", two];
    let [rc, payload] = await gate(current, base);
    expect(rc).toBe(1);
    expect(reasons(payload)).toBe("1 gating failure(s) on a case flaky in the baseline that fails more of its trials now " +
      "than chance explains (one-sided Fisher exact test on the two runs' trial counts, p < 0.05): wobbly (answer) " +
      "[9/10 baseline trials passed; 0/10 now, p = 0.0001]");
    expect(at(payload, "baseline", "flaky_excused")).toEqual([]);
    expect((at(payload, "baseline", "flaky_worse") as string[]).length).toBe(1);
    const [, text] = await gateText(current, base);
    expect(text).toContain("0 flaky and 0 already failing (excused), 1 flaky there and failing more now");
    // Failing as it did before is still excused.
    const asBefore = writeRun("regression-20260903T120000Z", [["wobbly", [...Array<string>(8).fill("pass"), "fail", "fail"]],
      ["ok-1", Array<string>(10).fill("pass")]]);
    [rc, payload] = await gate(asBefore, base);
    expect([rc, (at(payload, "baseline", "flaky_excused") as string[]).length]).toEqual([0, 1]);
    // And a re-run may still excuse the worse one, by the same majority.
    const rerun = writeRun(RERUN, [["wobbly", [...Array<string>(9).fill("pass"), "fail"]]]);
    [rc, payload] = await gate(current, [...base, "--rerun", rerun]);
    expect([rc, (at(payload, "rerun", "excused") as string[]).length]).toEqual([0, 1]);
  });

  test("a k = 1 baseline and run: one pass in the re-run excuses, one fail confirms", async () => {
    const baseline = writeRun(BASELINE, [["steady", ["pass"]], ["ok-1", ["pass"]]]);
    const current = writeRun(CURRENT, [["steady", ["fail"]], ["ok-1", ["pass"]]]);
    const base = ["--baseline", baseline];
    expect((await gate(current, base))[0]).toBe(1);
    expect((await gate(current, [...base, "--rerun", writeRun(RERUN, [["steady", ["pass"]]])]))[0]).toBe(0);
    const [rc, payload] = await gate(current, [...base, "--rerun", writeRun(RERUN, [["steady", ["fail"]]])]);
    expect(rc).toBe(1);
    expect(reasons(payload)).toContain("0/1 trials passed in this run, 0/1 in the re-run");
  });

  test("an excuse resting on fewer than three re-run trials is said to be weak evidence", async () => {
    const current = writeRun(CURRENT, [["steady", ["fail"]], ["ok-1", ["pass"]]]);
    const rerun = writeRun(RERUN, [["steady", ["pass"]]]);
    const [rc, payload] = await gate(current, ["--rerun", rerun]);
    expect(rc).toBe(0);
    expect(at(payload, "rerun", "weak")).toEqual(["steady [1 re-run trial(s)]"]);
    const [, text] = await gateText(current, ["--rerun", rerun]);
    expect(text.split("\n")[0]).toBe(`${CURRENT}: PASS (1 gating failure(s) excused by the re-run ${RERUN}; 1 of them on ` +
      "fewer than 3 re-run trials, weak evidence)");
    expect(text).toContain("  weak evidence: 1 excuse(s) rest on fewer than 3 re-run trials, where one passing trial can be " +
      "all there is (at k = 1 it is): steady [1 re-run trial(s)] -- re-run with --k 3 or more");
    // Two trials are still fewer than three; three are not, whether from one re-run or several counted together.
    const two = writeRun(CURRENT, [["steady", ["pass", "fail"]], ["ok-1", ["pass", "pass"]]]);
    expect(at((await gate(two, ["--rerun", writeRun(RERUN, [["steady", ["pass", "pass"]]])]))[1], "rerun", "weak"))
      .toEqual(["steady [2 re-run trial(s)]"]);
    const three = writeRun(CURRENT, [["steady", ONE_BAD], ...others]);
    const [, strong] = await gate(three, ["--rerun", writeRun(RERUN, [["steady", P3]])]);
    expect(at(strong, "rerun", "weak")).toEqual([]);
    const [, plain] = await gateText(three, ["--rerun", rerun]);
    expect(plain).not.toContain("weak evidence");
    // A failure the re-run confirms is not an excuse, weak or otherwise.
    const [, confirmed] = await gate(current, ["--rerun", writeRun(RERUN, [["steady", ["fail"]]])]);
    expect(at(confirmed, "rerun", "weak")).toEqual([]);
  });

  // -- baseline cases the run lacks -----------------------------------------------------------------------------------

  test("baseline cases missing from the run are named, and do not close the gate", async () => {
    const baseline = writeRun(BASELINE, [["steady", P3], ["gone", P3], ["gone-flaky", ONE_BAD], ...others]);
    const current = writeRun(CURRENT, [["steady", P3], ...others]);
    const [rc, payload] = await gate(current, ["--baseline", baseline]);
    expect(rc).toBe(0);
    expect(at(payload, "baseline", "missing_cases")).toEqual(["gone [3/3 baseline trials passed]",
      "gone-flaky [2/3 baseline trials passed]"]);
    const [, text] = await gateText(current, ["--baseline", baseline]);
    expect(text.split("\n")[0]).toBe(`${CURRENT}: PASS (2 baseline case(s) not in this run)`);
    expect(text).toContain("2 baseline case(s) not in this run (not selected, or removed from the suite; listed, not " +
      "gating), so nothing here says how they do now: gone [3/3 baseline trials passed]; gone-flaky [2/3 baseline trials passed]");
  });

  test("a targeted run's unselected baseline cases are named in the body, not counted on the first line", async () => {
    // A targeted run never chose them: "5 baseline case(s) not in this run" beside PASS read as five cases lost.
    const baseline = writeRun(BASELINE, [["steady", P3], ["gone", P3], ...others]);
    const chosen = writeRun("targeted-20260902T120000Z", [["steady", P3]]);
    const [rc, payload] = await gate(chosen, ["--baseline", baseline]);
    expect(rc).toBe(0);
    expect((at(payload, "baseline", "missing_cases") as string[]).length).toBe(3);
    expect(at(payload, "baseline", "missing_cases_unselected")).toBe(true);
    const [, text] = await gateText(chosen, ["--baseline", baseline]);
    expect(text.split("\n")[0]).toBe("targeted-20260902T120000Z: PASS");
    expect(text).toContain("  3 baseline case(s) not selected by this targeted run, or removed from the suite (listed, not " +
      "gating), so nothing here says how they do now: gone [3/3 baseline trials passed]; ok-1 ");
    // A smoke run against a regression baseline selects too; a regression run against one was meant to hold them all.
    const smoke = writeRun("smoke-20260902T120000Z", [["steady", P3]]);
    expect((await gateText(smoke, ["--baseline", baseline]))[1].split("\n")[0]).toBe("smoke-20260902T120000Z: PASS");
    const whole = writeRun(CURRENT, [["steady", P3], ...others]);
    const [, wholePayload] = await gate(whole, ["--baseline", baseline]);
    expect(at(wholePayload, "baseline", "missing_cases_unselected")).toBe(false);
    expect((await gateText(whole, ["--baseline", baseline]))[1].split("\n")[0])
      .toBe(`${CURRENT}: PASS (1 baseline case(s) not in this run)`);
  });
});

describe("TestCasesFrom", () => {
  let tmp = "";
  let state = "";
  const CONVERTED = join(ROOT, "examples", "quickstart", "converted.json");
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-cases-from-"));
    state = join(tmp, ".evalup");
    mkdirSync(state);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  async function plan(ids: string, argv: string[] = ["--mode", "targeted"]): Promise<[number, JsonValue, string]> {
    const list = join(tmp, "ids.txt");
    writeFileSync(list, ids);
    const [rc, out, err] = await script("make_plan", [CONVERTED, "--state-dir", state, "--oos-route", "none",
      "--cases-from", list, ...argv]);
    return [rc, rc === 0 ? loads(out) : out, out + err];
  }

  test("the plan holds exactly the listed cases, in the list's order, with the k asked for and no canary", async () => {
    const [rc, p] = await plan("c-6c1f82ab\nc-4f2a91c7\n\nc-6c1f82ab\n", ["--mode", "targeted", "--k", "3"]);
    expect(rc).toBe(0);
    expect((at(p, "cases") as PyDict[]).map((c) => c.get("id"))).toEqual(["c-6c1f82ab", "c-4f2a91c7"]);
    expect([at(p, "mode"), at(p, "k"), at(p, "selecting_split")]).toEqual(["targeted", 3, "full"]);
    expect(String(at(p, "run_id"))).toStartWith("targeted-");
  });

  test("an unknown id, an empty list, another mode or a --tag beside it is refused", async () => {
    let [rc, , err] = await plan("c-4f2a91c7\nc-nope\n");
    expect(rc).toBe(2);
    expect(err).toContain("1 id(s) are not in the suite's 'full' split: 'c-nope'");
    [rc, , err] = await plan("\n");
    expect(rc).toBe(2);
    expect(err).toContain("lists no case id, so there is nothing to re-run");
    [rc, , err] = await plan("c-4f2a91c7\n", ["--mode", "regression"]);
    expect(rc).toBe(2);
    expect(err).toContain("--cases-from only narrows --mode targeted");
    [rc, , err] = await plan("c-4f2a91c7\n", ["--mode", "targeted", "--tag", "invoices"]);
    expect(rc).toBe(2);
    expect(err).toContain("does not combine with --tag");
  });
});

describe("TestRerunLive", () => {
  // The real commands, against the quickstart's app: convert-suite, make-plan, run-cases, gate, then the re-run the
  // gate asked for. `--verify` runs over every run directory here, the re-run's included.
  let tmp = "";
  let state = "";
  let app: HelpdeskApp;
  let calls = 0;
  /** Which of the invoice case's calls answer without the amount: by its 1-based count. */
  let bad: (n: number) => boolean = () => false;
  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-rerun-live-"));
    state = join(tmp, ".evalup");
    cpSync(join(ROOT, "examples", "quickstart", ".evalup"), state, { recursive: true, dereference: true });
    app = await HelpdeskApp.start();
    calls = 0;
    bad = () => false;
    app.render = (text) => {
      if (!text.includes("412.50")) return text;
      calls += 1;
      return bad(calls) ? text.replace("412.50", "a few hundred dollars") : text;
    };
  });
  afterEach(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const env = (): Record<string, string> => ({ HELPDESK_BASE_URL: app.baseUrl, EVALUP_TRUST_ADAPTER: "1" });
  const converted = (): string => join(tmp, "converted.json");

  async function ok(name: string, argv: string[]): Promise<string> {
    const [rc, out, err] = await script(name, argv, env());
    if (rc !== 0) throw new Error(`${name} ${argv.join(" ")} exited ${rc}: ${out}${err}`);
    return out;
  }

  async function runSuite(runId: string, extra: string[] = ["--mode", "regression"]): Promise<string> {
    const planPath = join(tmp, `${runId}.plan.json`);
    await ok("make_plan", [converted(), ...extra, "--k", "3", "--state-dir", state, "--run-id", runId, "-o", planPath]);
    const out = join(state, "reports", runId);
    await ok("run_cases", ["--plan", planPath, "--out", out]);
    return out;
  }

  const sent = (): number => app.seen.length;

  test("one bad trial: the gate closes, the re-run sends only that case, and the second gate opens", async () => {
    await ok("convert_suite", [state, "-o", converted()]);
    const baseline = await runSuite("regression-20260901T120000Z");
    const perRun = sent();
    bad = (n) => n === 3 + 2; // the second trial of the next run
    const current = await runSuite("regression-20260902T120000Z");
    expect(sent()).toBe(2 * perRun);
    const list = join(tmp, "ids.txt");
    const base = ["--baseline", baseline];
    let [rc, out] = await script("gate", [current, ...base, "--rerun-list", list], env());
    expect(rc).toBe(1);
    expect(out).toContain("1 regression(s): passed every baseline trial, fail now: c-4f2a91c7 (answer)");
    expect(readFileSync(list, "utf8")).toBe("c-4f2a91c7\n");

    const rerun = await runSuite("targeted-20260902T120500Z", ["--mode", "targeted", "--cases-from", list]);
    // The extra app calls a re-run costs: k per listed case, and nothing else.
    expect(sent()).toBe(2 * perRun + 3);
    [rc, out] = await script("gate", [current, ...base, "--rerun", rerun], env());
    expect(out.split("\n")[0]).toContain("PASS (1 gating failure(s) excused by the re-run targeted-20260902T120500Z)");
    expect(rc).toBe(0);
    expect(out).toContain("1 regression(s)");
    expect(out).toContain("failed in this run, passed in the re-run, not gating: c-4f2a91c7 (answer) " +
      "[3/3 baseline trials passed] [2/3 trials passed in this run, 3/3 in the re-run]");
    // No baseline: the same.
    [rc, out] = await script("gate", [current, "--rerun", rerun], env());
    expect(rc).toBe(0);
    // The re-run, gated as a run of its own, is not mistaken for a regression run.
    expect(readdirSync(join(state, "reports")).filter((name) => name.startsWith("regression-")).length).toBe(2);
  }, 120_000);

  test("a case that keeps failing closes after the re-run, and a green run sends nothing more", async () => {
    await ok("convert_suite", [state, "-o", converted()]);
    const baseline = await runSuite("regression-20260901T120000Z");
    const list = join(tmp, "ids.txt");
    // Green: no id listed, so the template makes no re-run and no call.
    let [rc] = await script("gate", [baseline, "--rerun-list", list], env());
    expect([rc, readFileSync(list, "utf8")]).toEqual([0, ""]);
    expect(existsSync(list)).toBe(true);

    bad = () => true;
    const current = await runSuite("regression-20260902T120000Z");
    [rc] = await script("gate", [current, "--baseline", baseline, "--rerun-list", list], env());
    expect([rc, readFileSync(list, "utf8")]).toEqual([1, "c-4f2a91c7\n"]);
    const rerun = await runSuite("targeted-20260902T120500Z", ["--mode", "targeted", "--cases-from", list]);
    let out: string;
    [rc, out] = await script("gate", [current, "--baseline", baseline, "--rerun", rerun], env());
    expect(rc).toBe(1);
    expect(out).toContain("gate closed: 1 regression(s): passed every baseline trial, fail now: c-4f2a91c7 (answer) " +
      "[3/3 baseline trials passed] [0/3 trials passed in this run, 0/3 in the re-run; no majority of the re-run's " +
      "trials passed]");
    // A re-run the app was down for is no pass: run-cases stops at pre-flight, and the gate refuses what is left.
    const planPath = join(tmp, "down.plan.json");
    await ok("make_plan", [converted(), "--mode", "targeted", "--cases-from", list, "--k", "3", "--state-dir", state,
      "--run-id", "targeted-20260902T121000Z", "-o", planPath, "--max-attempts", "1"]);
    const down = join(state, "reports", "targeted-20260902T121000Z");
    const where = env();
    await app.close();
    const [runRc] = await script("run_cases", ["--plan", planPath, "--out", down], where);
    expect(runRc).not.toBe(0);
    let err: string;
    [rc, out, err] = await script("gate", [current, "--baseline", baseline, "--rerun", down], where);
    expect(rc).toBe(2);
    expect(out + err).toContain("not a run directory holding a results.json");
    app = await HelpdeskApp.start();
  }, 120_000);
});
