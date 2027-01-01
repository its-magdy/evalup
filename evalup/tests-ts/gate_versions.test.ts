// #372: a PR that adds one case and bumps dataset_version keeps its regression check on the cases that did not change.
//
// `gate --baseline` refused the pair (exit 2), so the bump the rules ask for cost every other case its check. It now
// compares the cases whose content hash is the baseline's and names the rest. Each ordinary way a suite changes has a
// test here, and so has each opposite risk: a weakened case never counts as unchanged and never passes unseen, a removed
// failing case is named, a new failing case closes, a run with nothing to compare is no pass, one dataset_version gates
// as it did, a re-run still works, and no message names a case now sealed in the holdout.
//
// run-cases --baseline-verdicts, which follows the same rule, is in run_cases_d.test.ts beside its other refusals.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SCORING_VERSION } from "../scripts/_common.ts";
import { type JsonValue, PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { float } from "../scripts/_pynum.ts";
import { replyReading, sealedIdHash, settingsChanged, settingsOn } from "../scripts/_unchanged.ts";
import { contentSha256Of, sha256Of } from "../scripts/run_cases.ts";
import { cli, run } from "./support/proc.ts";
import { makeCase, pd, update } from "./support/runner.ts";
import { SCRIPTS, at } from "./twins.ts";

const BASELINE = "regression-20260901T120000Z";
const OLDER = "regression-20260831T120000Z";
const CURRENT = "regression-20260902T120000Z";
const RERUN = "targeted-20260902T120500Z";
const P3 = ["pass", "pass", "pass"];
const F3 = ["fail", "fail", "fail"];

type Case = PyDict<unknown>;
/** [the case, its trials, its layers beside `answer` with the verdict each gave] */
type Ran = [Case, string[], Record<string, string>?];

const weaker = (c: Case): Case => update(new PyDict(c.entries()), { expect: { answer: { must_contain: ["o"] } } });
const with_ = (c: Case, over: Record<string, unknown>): Case => update(new PyDict(c.entries()), over);
const [A, B, C] = ["c-a", "c-b", "c-c"].map((id) => makeCase(id)) as [Case, Case, Case];
const N = makeCase("c-new");

describe("gate --baseline across dataset_versions", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-versions-"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  function writeRun(runId: string, version: unknown, ran: Ran[], manifest: Record<string, unknown> = {}, hashes = true): string {
    const out = join(tmp, "reports", runId);
    rmSync(out, { recursive: true, force: true });
    const rows = ran.map(([c, trials, layers]) => {
      const id = c.get("id") as string;
      const verdict = trials.includes("fail") ? "fail" : trials.find((t) => t !== "pass") ?? "pass";
      const gating = c.get("gating") !== false;
      const of = (v: string): PyDict<unknown> => pd({ http: "pass", routing: "n/a", answer: v, ...layers });
      mkdirSync(join(out, "cases", id), { recursive: true });
      writeFileSync(join(out, "cases", id, "verdict.json"), dumps(pd({
        case_id: id, category: "happy", canary: false, holdout: false, gating, verdict, layers: of(verdict),
        repeats: trials.map((t, i) => pd({ n: i + 1, verdict: t, layers: of(t) })),
      })));
      return pd({ case_id: id, verdict, gating, layers: of(verdict) });
    });
    const count = (v: string): number => rows.filter((r) => r.get("verdict") === v).length;
    writeFileSync(join(out, "results.json"), dumps(pd({
      run_id: runId, mode: runId.split("-")[0], scoring_version: SCORING_VERSION, dataset_version: version, cases: rows,
      exit_code: 0, summary: {
        status: "ok", n: rows.length, passes: count("pass"), failures: count("fail"),
        gating_failures: rows.filter((r) => r.get("verdict") === "fail" && r.get("gating") === true).length,
        unscored: count("unscored"), skipped: count("skipped"), infra_errors: 0, infra_rate: float(0), crash_rate: float(0),
        scorer_errors: 0, unscorable_layers: [], canaries: null, holdout: null, missing_artifacts: [],
      },
    })));
    writeFileSync(join(out, "manifest.yaml"), dumps(update(pd({
      run_id: runId, dataset_version: version, app: { git_sha: "abc" }, scoring: { call_budget: null, float_tolerance: float(0) },
      capability_matrix: { answer_quality: { enabled: true }, trajectory: { enabled: true } },
      traces: { source: "none", collected: false }, reply_reading_sha256: { response_body: "a", mode: "h" },
      cases: ran.map(([c]) => pd({ id: c.get("id"), sha256: sha256Of(c), ...(hashes ? { content_sha256: contentSha256Of(c as PyDict<JsonValue>) } : {}) })),
    }), manifest)));
    return out;
  }

  const gate = async (current: string, ...argv: string[]): Promise<{ rc: number; doc: JsonValue; out: string; text: string; first: string }> => {
    const call = async (extra: string[]): Promise<[number, string]> => {
      const proc = await run([...cli(join(SCRIPTS, "gate")), "--no-verify", ...extra, current, ...argv], { timeoutS: 120 });
      return [proc.code, proc.stdout];
    };
    const [[rc, out], [rc2, text]] = [await call(["--json"]), await call([])];
    expect(rc2).toBe(rc);
    return { rc, out, doc: rc === 2 ? null : loads(out), text, first: text.split("\n")[0] as string };
  };
  const reasons = (doc: JsonValue): string => (at(doc, "reasons") as string[]).join(" | ");
  const across = (doc: JsonValue, key: string): JsonValue => at(doc, "baseline", "across_versions", key);

  // -- each ordinary way a suite changes ---------------------------------------------------------------------------

  test("a case is added: the unchanged ones are checked, and the new one is counted and named", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3], [B, P3]]);
    let r = await gate(writeRun(CURRENT, 2, [[A, P3], [B, P3], [N, P3]]), "--baseline", base);
    expect(r.rc).toBe(0);
    expect(r.first).toBe(`${CURRENT}: PASS (1 case(s) not in the baseline)`);
    expect(r.text).toContain(`dataset_version: ${BASELINE} has 1, this run 2, so only the cases unchanged since are compared: 2 of them`);
    expect(r.text).toContain("1 case(s) not in the baseline (new, or not selected there): c-new (pass)");
    expect([across(r.doc, "compared"), across(r.doc, "not_compared")]).toEqual([2, []]);
    // The check the refusal took away: an unchanged case that regressed closes.
    r = await gate(writeRun(CURRENT, 2, [[A, F3], [B, P3], [N, P3]]), "--baseline", base);
    expect(r.rc).toBe(1);
    expect(reasons(r.doc)).toBe("1 regression(s): passed every baseline trial, fail now: c-a (answer) [3/3 baseline trials passed]");
  });

  test("a new case that fails closes; an unchanged one already failing there does not", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3], [B, F3]]);
    const r = await gate(writeRun(CURRENT, 2, [[A, P3], [B, F3], [N, F3]]), "--baseline", base);
    expect(r.rc).toBe(1);
    expect(at(r.doc, "reasons") as string[]).toHaveLength(1);
    expect(reasons(r.doc)).toContain("no pass/fail verdict in the baseline (new,");
    expect(reasons(r.doc)).toContain("c-new (answer)");
    expect(at(r.doc, "baseline", "failing_excused")).toEqual(["c-b (answer) [0/3 baseline trials passed]"]);
  });

  test("a case is removed: it is counted, and one that failed there is named first", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3], [B, P3], [C, F3]]);
    const r = await gate(writeRun(CURRENT, 2, [[A, P3]]), "--baseline", base);
    expect(r.rc).toBe(0);
    expect(r.first).toContain("PASS (2 baseline case(s) not in this run)");
    expect(at(r.doc, "baseline", "missing_cases")).toEqual(["c-c [0/3 baseline trials passed]", "c-b [3/3 baseline trials passed]"]);
    expect(r.text).toContain("removed from the suite, or renamed");
  });

  test("a case is renamed: the old id is missing and the new one new, so a weakened one cannot hide in it", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3], [B, F3]]);
    const r = await gate(writeRun(CURRENT, 2, [[A, P3], [weaker(N), P3]]), "--baseline", base);
    expect(r.first).toContain("(1 baseline case(s) not in this run) (1 case(s) not in the baseline)");
    expect(r.text).toContain("c-b [0/3 baseline trials passed]");
    expect(r.text).toContain("c-new (pass)");
  });

  test("a case is weakened: passing it is counted on the first line, named, and never called unchanged", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3], [B, F3]]);
    const r = await gate(writeRun(CURRENT, 2, [[A, P3], [weaker(B), P3]]), "--baseline", base);
    expect(r.rc).toBe(0);
    expect(r.first).toBe(`${CURRENT}: PASS (1 changed case(s) not compared with the baseline)`);
    expect(r.text).toContain("one that passes may have been weakened, so read the edit: c-b (pass; edited)");
    expect([across(r.doc, "compared"), across(r.doc, "not_compared")]).toEqual([1, ["c-b (pass; edited)"]]);
    expect(at(r.doc, "baseline", "changed_cases")).toEqual([]); // that list is for an edit without the bump
  });

  test("an edited case that fails closes even when it failed there: the baseline excuses another question", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3], [B, F3]]);
    const r = await gate(writeRun(CURRENT, 2, [[A, P3], [weaker(B), F3]]), "--baseline", base);
    expect(r.rc).toBe(1);
    expect(reasons(r.doc)).toContain("1 gating failure(s) on a case that is not the baseline's any more");
    expect(reasons(r.doc)).toContain("c-b (answer) [edited]");
    expect(reasons(r.doc)).not.toContain("new, or never scored there");
    expect(across(r.doc, "not_compared_failures") as string[]).toHaveLength(1);
  });

  test("a gating case that stops gating, or loses its verdict, after an edit is named with its verdict", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3], [B, P3], [C, P3]]);
    const r = await gate(writeRun(CURRENT, 2, [[A, P3], [with_(B, { gating: false }), F3], [weaker(C), ["unscored", "unscored", "unscored"]]]),
      "--baseline", base);
    expect(r.rc).toBe(0);
    expect(across(r.doc, "not_compared")).toEqual(["c-b (fail, not gating; edited)", "c-c (unscored; edited)"]);
    expect(r.first).toContain("(2 changed case(s) not compared with the baseline)");
  });

  test("a reordered suite, reordered keys and a notes or review edit change nothing; a moved split does", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3], [B, P3], [C, P3]]);
    const reversed = new PyDict([...A.entries()].reverse());
    let r = await gate(writeRun(CURRENT, 2, [[with_(C, { notes: "n", review: { by: "sam" } }), P3], [B, P3], [reversed, P3]]), "--baseline", base);
    expect([r.rc, r.first, across(r.doc, "compared")]).toEqual([0, `${CURRENT}: PASS`, 3]);
    r = await gate(writeRun(CURRENT, 2, [[A, P3], [B, P3], [with_(C, { split: ["full"] }), P3]]), "--baseline", base);
    expect(across(r.doc, "not_compared")).toEqual(["c-c (pass; edited)"]);
  });

  test("a conversation is compared by the same hash, a turn's edit included", async () => {
    const turns = (text: string): Case => with_(B, { input: { turns: [{ user: "hi" }, { user: text, expect: { answer: { must_contain: ["ok"] } } }] } });
    const layers = { "t1.http": "pass", "t2.answer": "pass" };
    const base = writeRun(BASELINE, 1, [[A, P3], [turns("and?"), P3, layers]]);
    expect(across((await gate(writeRun(CURRENT, 2, [[A, P3], [turns("and?"), P3, layers]]), "--baseline", base)).doc, "compared")).toBe(2);
    const r = await gate(writeRun(CURRENT, 2, [[A, P3], [turns("so?"), P3, layers]]), "--baseline", base);
    expect(across(r.doc, "not_compared")).toEqual(["c-b (pass; edited)"]);
  });

  test("several baselines: each run's trials count only where its case is this run's", async () => {
    // B is the v2 case here and in the newer baseline; the older one ran another question, and failed it.
    const older = writeRun(OLDER, 1, [[A, P3], [weaker(B), F3]]);
    const newer = writeRun(BASELINE, 2, [[A, P3], [B, P3]]);
    const current = writeRun(CURRENT, 3, [[A, P3], [B, F3], [N, P3]]);
    for (const order of [[older, newer], [newer, older]]) {
      const r = await gate(current, ...order.flatMap((path) => ["--baseline", path]));
      expect(r.rc).toBe(1); // 3 of 6 would have read as flaky, and excused
      expect(reasons(r.doc)).toContain("c-b (answer) [3/3 baseline trials passed]");
      expect(across(r.doc, "compared")).toBe(2);
    }
    // One of them at this run's own version is read as it always was.
    const r = await gate(writeRun(CURRENT, 2, [[A, P3], [B, P3]]), "--baseline", older, "--baseline", newer);
    expect([r.rc, across(r.doc, "not_compared")]).toEqual([0, []]);
    expect(at(r.doc, "baseline", "min_trials")).toBe(0);
  });

  test("a baseline of this version beside one of another is no comparison by itself: it must hold a gating case too", async () => {
    const other = writeRun(OLDER, 1, [[B, P3]]);
    const current = writeRun(CURRENT, 2, [[A, P3], [with_(C, { gating: false }), P3]]);
    const disjoint = writeRun(BASELINE, 2, [[N, P3], [with_(C, { gating: false }), P3]]);
    for (const order of [[other, disjoint], [disjoint, other]]) {
      const r = await gate(current, ...order.flatMap((path) => ["--baseline", path]));
      expect([r.rc, r.out.includes("no gating case is unchanged with a pass or fail there, so nothing would be compared")]).toEqual([2, true]);
      expect(r.out).toContain(`dataset_version: baseline ${order[0] === other ? "1, 2" : "2, 1"}, this run 2, and`);
    }
    // At one version alone it is read as it always was.
    expect((await gate(current, "--baseline", disjoint)).rc).toBe(0);
    // And this version's trials may be the ones compared.
    const sharing = writeRun(BASELINE, 2, [[A, P3]]);
    const r = await gate(current, "--baseline", other, "--baseline", sharing);
    expect([r.rc, across(r.doc, "compared")]).toEqual([0, 1]);
    // Held there, with no pass or fail here: nothing was compared after all.
    const flaky = writeRun(BASELINE, 2, [[A, ["pass", "fail", "pass"]]]);
    const lost = await gate(writeRun(CURRENT, 2, [[A, ["unscored", "unscored", "unscored"]]]), "--baseline", other, "--baseline", flaky);
    expect([lost.rc, reasons(lost.doc).includes("so nothing was compared with it")]).toEqual([1, true]);
  });

  test("a targeted run says which cases it left out by choice, as it does at one version", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3], [B, P3]]);
    const r = await gate(writeRun(RERUN, 2, [[A, P3]]), "--baseline", base);
    expect([r.rc, r.first]).toEqual([0, `${RERUN}: PASS`]);
    expect(r.text).toContain("not selected by this targeted run, or removed from the suite");
  });

  // -- a bump for something outside the case -----------------------------------------------------------------------

  test("a loosened setting makes the cases it scores changed ones, though their hash is the same", async () => {
    const loops = { loops: "pass" };
    const base = writeRun(BASELINE, 1, [[A, P3], [B, F3, loops]], { scoring: { call_budget: 5, float_tolerance: float(0) } });
    const looser = { scoring: { call_budget: 50, float_tolerance: float(0) } };
    let r = await gate(writeRun(CURRENT, 2, [[A, P3], [B, P3, loops]], looser), "--baseline", base);
    expect(r.first).toContain("(1 changed case(s) not compared with the baseline)");
    expect(across(r.doc, "not_compared")).toEqual(["c-b (pass; scored another way now: scoring.call_budget)"]);
    // Every case scored another way: nothing to compare.
    r = await gate(writeRun(CURRENT, 2, [[B, P3, loops]], looser), "--baseline", base);
    expect([r.rc, r.out.includes("1 scored another way now: scoring.call_budget")]).toEqual([2, true]);
  });

  test("a layer switched off makes its cases changed ones; one switched on does not", async () => {
    const on = { capability_matrix: { trajectory: { enabled: true } } };
    const off = { capability_matrix: { trajectory: { enabled: false, blocked_by: "x" } } };
    const base = writeRun(BASELINE, 1, [[A, P3], [B, F3, { trajectory: "fail" }]], on);
    let r = await gate(writeRun(CURRENT, 2, [[A, P3], [B, P3, { trajectory: "unscorable" }]], off), "--baseline", base);
    expect(across(r.doc, "not_compared")).toEqual(["c-b (pass; scored another way now: trajectory switched off)"]);
    const blind = writeRun(BASELINE, 1, [[A, P3], [B, P3, { trajectory: "unscorable" }]], off);
    r = await gate(writeRun(CURRENT, 2, [[A, P3], [B, F3, { trajectory: "fail" }]], on), "--baseline", blind);
    expect([r.rc, across(r.doc, "compared")]).toEqual([1, 2]);
  });

  test("a reply's reading goes by the mode a variable holds, and by the name of any other variable", () => {
    const of = (mode: string, path = "a"): JsonValue => replyReading(pd({ invocation: { mode, route_from_response: path } }));
    const before = process.env["EVALUP_T_MODE"];
    try {
      for (const mode of ["http", "exec"]) {
        process.env["EVALUP_T_MODE"] = mode;
        expect(dumps(of("${EVALUP_T_MODE}"))).toBe(dumps(of(mode)));
      }
      expect(dumps(of("http", "${EVALUP_T_MODE}"))).not.toBe(dumps(of("http", "exec")));
    } finally {
      if (before === undefined) delete process.env["EVALUP_T_MODE"]; else process.env["EVALUP_T_MODE"] = before;
    }
  });

  test("a reply or a trace read another way makes the cases it scores changed ones", async () => {
    const read = (over: Record<string, unknown>): Record<string, unknown> => ({ reply_reading_sha256: { response_body: "a", mode: "h", ...over } });
    const base = writeRun(BASELINE, 1, [[A, P3], [B, F3, { routing: "fail" }]]);
    // A route read from another field: only the routed case.
    let r = await gate(writeRun(CURRENT, 2, [[A, P3], [B, P3, { routing: "pass" }]], read({ route_from_response: "r" })), "--baseline", base);
    expect(r.first).toContain("(1 changed case(s) not compared with the baseline)");
    expect(across(r.doc, "not_compared")).toEqual(["c-b (pass; scored another way now: invocation.route_from_response)"]);
    // The answer from another field: every case, so nothing is left.
    r = await gate(writeRun(CURRENT, 2, [[A, P3], [B, P3]], read({ response_body: "b" })), "--baseline", base);
    expect([r.rc, r.out.includes("2 scored another way now: invocation.response_body")]).toEqual([2, true]);
    // Traces off now: a case that failed on its loops alone passes, and says so.
    const limit = { scoring: { call_budget: 5, float_tolerance: float(0) } };
    const traced = writeRun(BASELINE, 1, [[A, P3], [B, F3, { answer: "pass", tool_selection: "fail" }]],
      { traces: { source: "response", collected: true, tool_calls_path: "tool_calls" } });
    r = await gate(writeRun(CURRENT, 2, [[A, P3], [B, P3, { tool_selection: "unscored" }]]), "--baseline", traced);
    expect(across(r.doc, "not_compared")).toEqual(["c-b (pass; scored another way now: traces.source, traces.tool_calls_path)"]);
    const looped = writeRun(BASELINE, 1, [[A, P3], [B, F3, { answer: "pass", loops: "fail" }]],
      { ...limit, traces: { source: "otlp-file", correlation: "traceparent-echo", collected: true } });
    r = await gate(writeRun(CURRENT, 2, [[A, P3], [B, P3]],
      { ...limit, traces: { source: "otlp-file", correlation: "traceparent-echo", collected: false } }), "--baseline", looped);
    expect(across(r.doc, "not_compared")).toEqual(["c-b (pass; scored another way now: traces.convention)"]);
  });

  test("a run that does not say how it read the replies is refused, whichever side it is", async () => {
    const none = { reply_reading_sha256: null };
    for (const [theirs, ours, who] of [[none, {}, "baseline"], [{}, none, "gated"], [none, none, "baseline and the gated"]] as const) {
      const base = writeRun(BASELINE, 1, [[A, P3]], theirs);
      const r = await gate(writeRun(CURRENT, 2, [[A, P3]], ours), "--baseline", base);
      expect([r.rc, r.out.includes(`the ${who} run's manifest.yaml does not say how the app's replies were read`)]).toEqual([2, true]);
      expect((await gate(writeRun(CURRENT, 1, [[A, P3]], ours), "--baseline", base)).first).toBe(`${CURRENT}: PASS`); // one version: as before
    }
  });

  // Whether a re-run was read as the gated run was is asked only beside a baseline of another dataset_version: at one, a
  // re-run is checked as it was before the reading was recorded.
  const rereads: [string, Record<string, unknown>, Record<string, unknown>, string][] = [
    ["the reply read another way", {}, { reply_reading_sha256: { response_body: "b" } }, "manifest.yaml differs in reply_reading_sha256"],
    ["the tool calls read from another field", { traces: { source: "response", collected: true, tool_calls_path: "calls" } },
      { traces: { source: "response", collected: true, tool_calls_path: "good_calls" } }, "manifest.yaml differs in traces.tool_calls_path"],
    ["a re-run from before the record", {}, { reply_reading_sha256: null }, "the re-run was made by an older evalup, which does not " +
      "record how the app's replies were read (no reply_reading_sha256 in its manifest.yaml), and the other run was not. Make the re-run again with this evalup"],
    ["an old re-run of another commit", {}, { reply_reading_sha256: null, app: { git_sha: "other" } }, "manifest.yaml also differs in app"],
  ];
  for (const [label, ours, theirs, said] of rereads) {
    test(`a re-run excuses nothing across versions, and is checked as before at one: ${label}`, async () => {
      const rerun = writeRun(RERUN, 2, [[A, P3]], theirs);
      const current = writeRun(CURRENT, 2, [[A, F3], [B, P3]], ours);
      const apart = await gate(current, "--baseline", writeRun(BASELINE, 1, [[A, P3], [B, P3]], ours), "--rerun", rerun);
      expect([apart.rc, apart.out.includes(said)]).toEqual([2, true]);
      const same = await gate(current, "--baseline", writeRun(BASELINE, 2, [[A, P3], [B, P3]], ours), "--rerun", rerun);
      if ("app" in theirs) expect([same.rc, same.out.includes("manifest.yaml differs in app. Plan")]).toEqual([2, true]);
      else expect([same.rc, same.first.startsWith(`${CURRENT}: PASS`)]).toEqual([0, true]);
    });
  }

  test("a gated run from before the reading was recorded takes a new re-run at one version", async () => {
    const none = { reply_reading_sha256: null };
    const r = await gate(writeRun(CURRENT, 1, [[A, F3], [B, P3]], none), "--baseline", writeRun(BASELINE, 1, [[A, P3], [B, P3]], none),
      "--rerun", writeRun(RERUN, 1, [[A, P3]]));
    expect([r.rc, r.first.startsWith(`${CURRENT}: PASS`)]).toEqual([0, true]);
  });

  test("another re-run beside the named one that was read another way is set aside across versions, counted at one", async () => {
    const current = writeRun(CURRENT, 2, [[A, F3], [B, P3]]);
    const rerun = writeRun(RERUN, 2, [[A, P3]]);
    writeRun("targeted-20260902T120900Z", 2, [[A, P3]], { reply_reading_sha256: { response_body: "b" } });
    const counted = async (version: number): Promise<[number, number]> => {
      const r = await gate(current, "--baseline", writeRun(BASELINE, version, [[A, P3], [B, P3]]), "--rerun", rerun);
      return [r.rc, (at(r.doc, "rerun", "runs") as string[]).length];
    };
    expect([await counted(1), await counted(2)]).toEqual([[0, 1], [0, 2]]);
  });

  test("the reading a manifest records: by hash, no value of the adapter in it, and a respaced template is the same", () => {
    const adapter = (over: Record<string, unknown> = {}): PyDict<unknown> => pd({ invocation: {
      mode: "http", base_url: "https://${HOST}/x", headers: { K: "${KEY}" }, timeout_s: 5, request_body: "{}",
      response_body: '{"message": "<answer>", "id": "<trace id>"}', ...over } });
    const was = replyReading(adapter());
    expect([...was.keys()].sort()).toEqual(["mode", "response_body", "response_format"]);
    expect(dumps(was)).not.toMatch(/HOST|KEY|message/);
    const same = { base_url: "http://b", headers: {}, timeout_s: 60, request_body: "[]", response_format: "json",
      response_body: '{"message":"<answer>","id":"<trace id>"}' };
    expect(dumps(replyReading(adapter(same)))).toBe(dumps(was));
    const names = (over: Record<string, unknown>): string[] =>
      settingsChanged(pd({ reply_reading_sha256: was }), pd({ reply_reading_sha256: replyReading(adapter(over)) })).map((s) => s.name);
    expect(names({ response_body: '{"note": "<answer>"}' })).toEqual(["invocation.response_body"]);
    // The first `<answer>` is the one read, so reordered fields are another reading.
    const two = (...fields: string[]): string => dumps(replyReading(adapter({ response_body: `{${fields.map((f) => `"${f}": "<answer>"`).join(", ")}}` })));
    expect(two("first", "second")).not.toBe(two("second", "first"));
    expect(names({ mode: "exec", result_pattern: "x" })).toEqual(["invocation.mode", "invocation.result_pattern"]);
  });

  test("which layers a trace setting changes", () => {
    const m = (traces: Record<string, unknown>, reading: Record<string, unknown> = {}, scoring: Record<string, unknown> = {}): PyDict<unknown> =>
      pd({ traces, reply_reading_sha256: reading, scoring });
    const [on, off] = [{ source: "response", collected: true }, { source: "none", collected: false }];
    const all = ["trajectory", "tool_selection", "authz"];
    expect(settingsChanged(m(on), m(off))).toEqual([{ name: "traces.source", layers: [...all, "routing"] }]);
    expect(settingsChanged(m(on, {}, { call_budget: 3 }), m(off, {}, { call_budget: 3 }))[0]?.layers).toContain("loops");
    // On only now can add a failure and hides none, but for a route or a result now read from the trace.
    expect(settingsChanged(m(off, { result_from_tool: "x" }), m(on, { result_from_tool: "x" }))).toEqual(
      [{ name: "traces.source", layers: ["routing", "execution"] }]);
    expect(settingsChanged(m(off, { route_from_response: "x" }), m(on, { route_from_response: "x" }))[0]?.layers).toEqual([]);
    expect(settingsChanged(m(off), m({ source: "view-only", collected: false }))).toEqual([]);
  });

  test("which settings change which layers", () => {
    const m = (scoring: Record<string, unknown>): PyDict<unknown> => pd({ scoring });
    const named = (a: Record<string, unknown>, b: Record<string, unknown>): string[] => settingsChanged(m(a), m(b)).map((s) => s.name);
    expect(named({ call_budget: null }, { call_budget: 9 })).toEqual([]); // a limit where none was: stricter
    expect(named({ call_budget: 9 }, { call_budget: null })).toEqual(["scoring.call_budget"]);
    expect(named({ oos_route: "a", scorer_timeout_s: 30 }, { oos_route: null, scorer_timeout_s: 60 })).toEqual([]);
    const tolerance = settingsChanged(m({ float_tolerance: 0 }), m({ float_tolerance: 5 }));
    expect([settingsOn(tolerance, ["t2.execution"]), settingsOn(tolerance, ["answer"])]).toEqual([["scoring.float_tolerance"], []]);
    // One this list does not know is taken to touch every case.
    expect(settingsOn(settingsChanged(m({}), m({ later: 1 })), ["http"])).toEqual(["scoring.later"]);
  });

  test("a compared case that names a business rule or a rubric says no verdict here reads it", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3], [B, P3, { rules: "unscored" }]]);
    const r = await gate(writeRun(CURRENT, 2, [[A, P3], [B, P3, { rules: "unscored" }]]), "--baseline", base);
    expect(r.text).toContain("1 compared case(s) also name a business rule or a rubric. No verdict here reads either");
  });

  // -- nothing to compare is no pass --------------------------------------------------------------------------------

  test("every case changed, only new cases, or none gating is exit 2, and says what to do", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3], [B, ["infra_error", "infra_error", "infra_error"]]]);
    const soft = with_(C, { gating: false });
    for (const [ran, said] of [
      [[[weaker(A), P3], [N, P3]], "of 2 case(s), 1 new; 1 edited"],
      [[[N, P3]], "of 1 case(s), 1 new"],
      [[[B, P3], [N, P3]], "of 2 case(s), 1 new; 1 unchanged with no pass or fail there"],
      [[[soft, P3]], "of 1 case(s), 1 new"],
    ] as [Ran[], string][]) {
      const r = await gate(writeRun(CURRENT, 2, ran), "--baseline", base);
      expect(r.rc).toBe(2);
      expect(r.out).toContain("dataset_version: baseline 1, this run 2, and no gating case is unchanged");
      expect(r.out).toContain(said);
      expect(r.out).toContain("evalup pin-baseline");
    }
  });

  test("a baseline run with no verdict for a case compares nothing, and hides no weakened one", async () => {
    // The weakened B is in the newer baseline too, where the app was down: that run excuses nothing and says nothing.
    const down = ["infra_error", "infra_error", "infra_error"];
    const older = writeRun(OLDER, 1, [[A, P3], [B, F3]]);
    const newer = writeRun(BASELINE, 2, [[A, P3], [weaker(B), down]]);
    for (const version of [2, 3]) {
      const current = writeRun(CURRENT, version, [[A, P3], [weaker(B), P3]]);
      for (const order of [[older, newer], [newer, older]]) {
        const r = await gate(current, ...order.flatMap((path) => ["--baseline", path]));
        expect([r.rc, r.first]).toEqual([0, `${CURRENT}: PASS (1 changed case(s) not compared with the baseline)`]);
        expect([across(r.doc, "compared"), across(r.doc, "not_compared"), across(r.doc, "no_verdict_in_baseline")])
          .toEqual([1, ["c-b (pass; edited; no pass or fail where it is unchanged)"], []]);
      }
    }
    // Where nothing ran it as another question, the reason is the missing verdict; a failing one closes.
    let r = await gate(writeRun(CURRENT, 3, [[A, P3], [weaker(B), P3]]), "--baseline", newer);
    expect(r.first).toBe(`${CURRENT}: PASS (1 case(s) with no pass or fail in the baseline)`);
    expect(r.text).toContain("1 case(s) unchanged, but with no pass or fail in the baseline, so not compared: c-b (pass)");
    expect([across(r.doc, "not_compared"), across(r.doc, "no_verdict_in_baseline")]).toEqual([[], ["c-b (pass)"]]);
    r = await gate(writeRun(CURRENT, 3, [[A, P3], [weaker(B), F3]]), "--baseline", newer);
    expect(r.rc).toBe(1);
    expect(reasons(r.doc)).toContain("no pass/fail verdict in the baseline (new, or never scored there");
  });

  test("unchanged cases that all lost their verdict here compare nothing, so new passing ones do not open the gate", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3]]);
    const r = await gate(writeRun(CURRENT, 2, [[A, ["skipped", "skipped", "skipped"]], [N, P3]]), "--baseline", base);
    expect(r.rc).toBe(1);
    expect(reasons(r.doc)).toContain("so nothing was compared with it");
  });

  test("a baseline or a run with no content hash is still refused; a case without one is not compared", async () => {
    const [ranA, ranB]: [Ran, Ran] = [[A, P3], [B, P3]];
    for (const [theirs, ours, who] of [[false, true, "baseline"], [true, false, "gated"], [false, false, "baseline and the gated"]] as const) {
      const r = await gate(writeRun(CURRENT, 2, [ranA], {}, ours), "--baseline", writeRun(BASELINE, 1, [ranA], {}, theirs));
      expect(r.rc).toBe(2);
      expect(r.out).toContain(`the ${who} run's manifest.yaml has no content_sha256`);
    }
    const base = writeRun(BASELINE, 1, [ranA, ranB],
      { cases: [{ id: "c-a", content_sha256: contentSha256Of(A) }, { id: "c-b", sha256: sha256Of(B) }] });
    const r = await gate(writeRun(CURRENT, 2, [ranA, ranB]), "--baseline", base);
    expect(across(r.doc, "not_compared")).toEqual(["c-b (pass; no case hash to compare)"]);
  });

  // -- what must stay as it was -------------------------------------------------------------------------------------

  test("one dataset_version gates as before: an edit without the bump is listed, its trials count, no new key", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3], [B, F3]]);
    const r = await gate(writeRun(CURRENT, 1, [[A, P3], [weaker(B), F3], [N, P3]], { scoring: { call_budget: 9 } }), "--baseline", base);
    expect(r.rc).toBe(0);
    expect(r.first).toBe(`${CURRENT}: PASS (1 gating failure(s) excused by the baseline: flaky or already failing there)` +
      " (1 case(s) changed since the baseline)");
    expect(at(r.doc, "baseline", "changed_cases")).toEqual(["c-b (fail)"]);
    expect((at(r.doc, "baseline") as PyDict).has("across_versions")).toBe(false);
  });

  test("a re-run checks a regression, a changed failing case and a new one across versions (#307)", async () => {
    const base = writeRun(BASELINE, 1, [[A, P3], [B, P3], [C, P3]]);
    const ran = (trials: string[]): Ran[] => [[A, trials], [weaker(B), trials], [N, trials]];
    const current = writeRun(CURRENT, 2, [...ran(["pass", "fail", "pass"]), [C, P3]]);
    const list = join(tmp, "ids.txt");
    expect((await gate(current, "--baseline", base, "--rerun-list", list)).rc).toBe(1);
    expect(readFileSync(list, "utf8")).toBe("c-a\nc-b\nc-new\n");
    let r = await gate(current, "--baseline", base, "--rerun", writeRun(RERUN, 2, ran(P3)));
    expect([r.rc, (at(r.doc, "rerun", "excused") as string[]).length]).toEqual([0, 3]);
    r = await gate(current, "--baseline", base, "--rerun", writeRun(RERUN, 2, ran(F3)));
    expect(r.rc).toBe(1);
    expect(r.text).toContain("c-b (answer) [edited] [2/3 trials passed in this run, 0/3 in the re-run");
  });

  test("a case moved into the sealed holdout is counted and never named", async () => {
    const secret = makeCase("c-secret");
    const base = writeRun(BASELINE, 1, [[A, P3], [secret, F3], [B, P3]]);
    const sealed = { sealed_case_id_sha256: [sealedIdHash("c-secret")] };
    const r = await gate(writeRun(CURRENT, 2, [[A, P3]], sealed), "--baseline", base);
    expect(r.rc).toBe(0);
    expect(r.first).toContain("(2 baseline case(s) not in this run)");
    expect(r.text).toContain("1 baseline case(s) not in this run: sealed in the holdout since, so not named");
    expect(at(r.doc, "baseline", "missing_cases")).toEqual(["c-b [3/3 baseline trials passed]"]);
    expect(r.out + r.text).not.toContain("c-secret");
    expect(at(r.doc, "baseline", "missing_cases_now_sealed")).toBe(1);
    // Moved with no bump, it is named by nothing either.
    const kept = await gate(writeRun(CURRENT, 1, [[A, P3], [B, P3]], sealed), "--baseline", base);
    expect(kept.first).toBe(`${CURRENT}: PASS (1 baseline case(s) not in this run)`);
    expect([at(kept.doc, "baseline", "missing_cases"), at(kept.doc, "baseline", "missing_cases_now_sealed")]).toEqual([[], 1]);
    expect(kept.out + kept.text).not.toContain("c-secret");
    const none = await gate(writeRun(CURRENT, 2, [[N, P3]], sealed), "--baseline", base);
    expect([none.rc, (none.out + none.text).includes("c-secret")]).toEqual([2, false]);
  });
});
