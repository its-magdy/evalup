// tests/test_sim_replay.py's subprocess tests (stage 6, lane 4): TestWrite, TestReproduce, TestReplayReviewFindings,
// TestWordingWarnings and TestValidatorRules, same class and test names, same assertions through support/assert.ts.
// A transcript converse recorded against an in-process OrderApp becomes a draft scripted case, runs at k = 3 through
// the ordinary runner, and is checked for reproduction; the validator then refuses an accepted replay with no check,
// or one edited after it. sim_replay.test.ts holds the file's in-process twins (they block in spawnSync, which a file
// serving a fake app may not: support/no-spawnsync.test.ts).
import { beforeEach, describe, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type JsonValue, type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { readText, splitlines } from "../scripts/_pystr.ts";
import { assertEqual, assertFalse, assertIn, assertIsNone, assertNotIn, assertTrue, failTest,
  subTests } from "./support/assert.ts";
import { SCRIPTS, cli, run } from "./support/proc.ts";
import { RUNNER, makeAdapter, pd } from "./support/runner.ts";
import { type ConverseFixture, type OrderApp, converseFixture, say, scenario, stop } from "./fixtures/lane4-converse.ts";
import { at, dict, list, pop, put, writeJson } from "./fixtures/lane4-util.ts";

const REPLAY = join(SCRIPTS, "sim_replay.ts");
const VALIDATE = join(SCRIPTS, "validate_cases.ts");

function lintArgv(path: string): string[] {
  return [...cli(VALIDATE), "--cases", path, "--no-capabilities"];
}

/** `text.replace(old, new)` (every occurrence) or `text.replace(old, new, 1)`. */
function replace(text: string, old: string, rep: string, count = -1): string {
  if (count === 1) {
    const i = text.indexOf(old);
    return i < 0 ? text : text.slice(0, i) + rep + text.slice(i + old.length);
  }
  return text.split(old).join(rep);
}

type Replayed = [code: number, payload: JsonValue, proc: { stdout: string; stderr: string }];

/** ReplayCase: ConverseCase with the adapter written in set-up. */
function replayCase() {
  const fx = converseFixture();
  beforeEach(() => {
    fx.adapter();
  });
  return makeReplayHelpers(fx);
}

function makeReplayHelpers(fx: ConverseFixture) {
  const replay = async (...argv: string[]): Promise<Replayed> => {
    const proc = await run([...cli(REPLAY), ...argv], { env: { EVAL_USER_ID: "1" } });
    try {
      return [proc.code, loads(proc.stdout), proc];
    } catch {
      return failTest(`not JSON: ${JSON.stringify(proc.stdout)} ${JSON.stringify(proc.stderr)}`);
    }
  };

  const transcriptDir = async (lines: readonly string[] = ["when does it arrive?"], end: string | null = null) => {
    const [, out] = await fx.start();
    const cdir = at(out, "dir") as string;
    for (const line of lines) await fx.turn(cdir, say(line));
    await fx.turn(cdir, end ?? stop());
    return cdir;
  };

  const draft = async (cdir: string, ...extra: string[]): Promise<[string, JsonValue]> => {
    const out = join(fx.state, "simulations", "replays", "r.yaml");
    const [rc, payload, proc] = await replay("write", "--dir", cdir, "--out", out, ...extra);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    return [out, payload];
  };

  const converted = (): string => {
    const adapter = loads(readText(join(fx.state, "adapter.json")));
    const doc = pd({
      adapter, capability_matrix: {
        routing: { enabled: false, blocked_by: "none" },
        answer_quality: { enabled: true, judged: "uncalibrated" },
        multi_turn: { enabled: true },
      },
      profile: {}, cases: [],
    });
    const path = join(fx.tmp, "converted.json");
    writeJson(path, doc);
    return path;
  };

  const asJson = async (draftPath: string): Promise<JsonValue> => {
    const proc = await run([...cli("convert_suite"), "--replay-file", draftPath]);
    assertEqual(proc.code, 0, proc.stdout);
    return loads(proc.stdout);
  };

  /** What the review writes: a checkpoint on turn 1 and the final expect, as Edits to the YAML. */
  const review = (draftPath: string, final: string, checkpoint: string | null = null): void => {
    let text = readText(draftPath);
    text = replace(text, "expect: {}", `expect: ${final}`);
    if (checkpoint) {
      text = replace(text, '    - user: "my order is #42"', '    - user: "my order is #42"\n' + `      expect: ${checkpoint}`, 1);
    }
    writeFileSync(draftPath, text);
  };

  /** TestReproduce.run_check. */
  const runCheck = async (draftPath: string): Promise<[number, JsonValue]> => {
    const [rc, plan, proc] = await replay("plan", "--draft", draftPath, "--converted", converted(),
      "--state-dir", fx.state);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertIn(join(fx.state, "simulations", "checks"), at(plan, "run_dir"));
    const ran = await run([...cli(RUNNER), "--plan", at(plan, "plan") as string, "--out", at(plan, "run_dir") as string],
      { env: { EVAL_USER_ID: "1" } });
    assertIn(ran.code, [0, 1, 6], ran.stdout + ran.stderr);
    const [rc2, check] = await replay("check", "--draft", draftPath, "--run", at(plan, "run_dir") as string);
    return [rc2, check];
  };

  /** TestReproduce.validate. */
  const validate = async (draftPath: string): Promise<string> => {
    const c = await asJson(draftPath);
    const path = join(fx.tmp, "suite.json");
    writeFileSync(path, dumps(pd({ cases: [c] })));
    const proc = await run(lintArgv(path));
    return proc.stdout + proc.stderr;
  };

  return { fx, replay, transcriptDir, draft, converted, asJson, review, runCheck, validate };
}

function caseId(draftPath: string): string {
  for (const line of splitlines(readText(draftPath))) {
    if (line.startsWith("id: ")) return loads(line.slice(4)) as string;
  }
  return failTest("no id");
}

describe("TestWrite", () => {
  const { fx, replay, transcriptDir, draft, asJson } = replayCase();

  test("test_the_draft_is_a_phase_one_case_of_the_recorded_lines", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    const c = await asJson(d);
    assertEqual(list(c, "input", "turns").map((t) => at(t, "user")), ["my order is #42", "when does it arrive?"]);
    assertNotIn("simulate", dumps(at(c, "input")));
    assertEqual(at(c, "gating"), false);
    assertEqual(at(c, "split"), ["full"]);
    assertEqual(at(c, "category"), "multistep");
    assertEqual(at(c, "review", "status"), "pending");
    assertEqual(at(c, "provenance", "replay_of"), "s-order-01-a1");
    assertEqual(at(c, "id"), "r-t1-s-order-01-a1");
    assertEqual(at(c, "provenance", "simulator", "model_id"), "claude-opus-5-5");
    assertEqual(at(c, "expect"), {});
    // The app's replies are not in it: only their paths, in comments.
    assertNotIn("Friday", readText(d));
    assertIn("answer.txt", readText(d));
  });

  test("test_through_ends_the_replay_early", async () => {
    const cdir = await transcriptDir(["when does it arrive?", "thanks"]);
    const [d] = await draft(cdir, "--through", "2");
    assertEqual(list(await asJson(d), "input", "turns").length, 2);
  });

  test("test_through_zero_is_refused_not_read_as_absent", async () => {
    const cdir = await transcriptDir(["when does it arrive?", "thanks"]);
    const out = join(fx.tmp, "zero.yaml");
    const [rc, payload] = await replay("write", "--dir", cdir, "--out", out, "--through", "0");
    assertEqual(rc, 2);
    assertIn("--through 0", at(payload, "error"));
    assertFalse(existsSync(out));
  });

  test("test_a_void_is_not_replayed", async () => {
    const [, out] = await fx.start();
    await fx.turn(at(out, "dir") as string, "not json");
    const [rc, payload] = await replay("write", "--dir", at(out, "dir") as string, "--out", join(fx.tmp, "x.yaml"));
    assertEqual(rc, 2);
    assertIn("unscored", at(payload, "error"));
  });

  test("test_a_draft_is_never_overwritten", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    const [rc, payload] = await replay("write", "--dir", cdir, "--out", d);
    assertEqual(rc, 2);
    assertIn("exists", at(payload, "error"));
  });
});

describe("TestReproduce", () => {
  const { fx, replay, transcriptDir, draft, converted, review, runCheck, validate } = replayCase();

  test("test_a_stable_replay_reproduces_and_validates_once_accepted", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, '{answer: {must_contain: ["Friday"]}}', '{answer: {must_contain: ["#42"]}}');
    const [rc, check] = await runCheck(d);
    assertEqual(rc, 0, dumps(check));
    assertTrue(at(check, "reproduced"));
    assertEqual(at(check, "final_verdict"), "pass");
    assertEqual(at(check, "k"), 3);
    // plan's wording check, carried to the human who accepts.
    assertEqual(at(check, "wording", "wording_check"), "done");
    assertEqual(at(check, "wording", "warnings"), []);
    assertNotIn("wording", at(check, "provenance_check_line"));
    const reports = join(fx.state, "reports");
    assertFalse(existsSync(reports) && readdirSync(reports).length > 0);
    // Accepting without the check line: refused.
    let text = replace(readText(d), "review: { status: pending, by: null, at: null }",
      "review: { status: accepted, by: Pat Owner, at: 2026-11-29 }");
    writeFileSync(d, text);
    assertIn("replay_unchecked", await validate(d));
    // With it: clean of replay findings.
    text = replace(text, "  replay_of:", (at(check, "provenance_check_line") as string) + "\n  replay_of:", 1);
    writeFileSync(d, text);
    assertNotIn("replay_unchecked", await validate(d));
    // Edited after the check: refused again.
    writeFileSync(d, replace(text, '"#42"]', '"42"]'));
    assertIn("replay_unchecked", await validate(d));
  });

  test("test_plan_reads_the_state_when_no_converted_is_given", async () => {
    // A state that only simulated has no datasets/; the combined conversion takes it (#192), so the reproduce run is
    // planned from the document an ordinary run is: the profile's scoring fields too, which an adapter-and-profile-
    // only document used to drop (JSON is YAML).
    const conv = loads(readText(converted()));
    writeFileSync(join(fx.state, "adapter.yaml"), dumps(at(conv, "adapter")));
    writeFileSync(join(fx.state, "profile.yaml"), dumps(pd({
      schema_version: 1, record_id_pattern: "ORD-[0-9]+",
      app_model: "model-x",
      capability_matrix: at(conv, "capability_matrix"),
    })));
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, '{answer: {must_contain: ["Friday"]}}');
    const [rc, plan, proc] = await replay("plan", "--draft", d, "--state-dir", fx.state);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const doc = loads(readText(join(dirname(at(plan, "plan") as string), "converted.json")));
    assertEqual(list(doc, "cases").map((c) => at(c, "id")), [at(plan, "case_id")]);
    assertIn("multi_turn", at(doc, "capability_matrix"));
    assertEqual(at(doc, "scoring"), { record_id_pattern: "ORD-[0-9]+" });
    assertEqual(at(doc, "profile", "app_model"), "model-x");
    const made = loads(readText(at(plan, "plan") as string));
    assertEqual(at(made, "scoring", "id_pattern"), "ORD-[0-9]+");
  });

  test("test_a_consistent_final_fail_reproduces", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, '{answer: {must_contain: ["Saturday"]}}');
    const [rc, check] = await runCheck(d);
    assertEqual(rc, 0, dumps(check));
    assertEqual(at(check, "final_verdict"), "fail");
  });

  test("test_a_failing_checkpoint_does_not_reproduce", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, '{answer: {must_contain: ["Friday"]}}', '{answer: {must_contain: ["order number please"]}}');
    const [rc, check] = await runCheck(d);
    assertEqual(rc, 3, dumps(check));
    assertFalse(at(check, "reproduced"));
    assertIsNone(at(check, "provenance_check_line"));
  });

  test("test_a_draft_edited_after_its_plan_is_refused", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, '{answer: {must_contain: ["Friday"]}}');
    const [, plan] = await replay("plan", "--draft", d, "--converted", converted(), "--state-dir", fx.state);
    writeFileSync(d, replace(readText(d), "Friday", "Fri"));
    const [rc, check] = await replay("check", "--draft", d, "--run", at(plan, "run_dir") as string);
    assertEqual(rc, 2);
    assertIn("changed since", at(check, "error"));
  });

  test("test_yield", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, '{answer: {must_contain: ["Friday"]}}');
    await runCheck(d);
    const [, out] = await fx.start(scenario("s-void"));
    await fx.turn(at(out, "dir") as string, "garbage");
    let [, y] = await replay("yield", "--session", fx.session, "--state-dir", fx.state);
    const groups = dict(y, "by_simulator_key");
    // A reply that never parsed reported no model id: unpooled.
    assertEqual(at(groups, "unpooled", "voided"), 1);
    const pooled = [...groups].filter(([k]) => k !== "unpooled").map(([, g]) => g);
    assertEqual(pooled.length, 1, "(group,) = ...");
    let group = pooled[0];
    assertEqual(at(group, "transcripts"), 1);
    assertEqual(at(group, "replays_reproduced"), 1);
    assertEqual(at(group, "yield"), 1.0);
    // Another session's transcripts share directory names: its yield does not count this session's check.
    fx.session = join(fx.state, "simulations", "runs", "t2");
    const [, out2] = await fx.start();
    await fx.turn(at(out2, "dir") as string, stop());
    [, y] = await replay("yield", "--session", fx.session, "--state-dir", fx.state);
    const all = [...dict(y, "by_simulator_key").values()];
    assertEqual(all.length, 1, "(group,) = ...");
    group = all[0];
    assertEqual(at(group, "transcripts"), 1);
    assertEqual(at(group, "replays_checked"), 0);
    assertEqual(at(group, "yield"), 0.0);
  });

  test("test_an_empty_final_expect_is_refused_at_plan", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    const [rc, out] = await replay("plan", "--draft", d, "--converted", converted(), "--state-dir", fx.state);
    assertEqual(rc, 2);
    assertIn("final expect is empty", at(out, "error"));
  });

  test("test_a_final_turn_that_certifies_nothing_does_not_reproduce", async () => {
    // Routing is disabled in the matrix, so a final `route` check is not graded: the runner's case verdict is not
    // pass, and neither is the check's.
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, "{route: orders}");
    const [rc, check] = await runCheck(d);
    assertEqual(rc, 3, dumps(check));
    assertFalse(at(check, "reproduced"));
  });

  test("test_only_the_planned_run_is_checked", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, '{answer: {must_contain: ["Friday"]}}');
    const [rc, check] = await runCheck(d);
    assertEqual(rc, 0, dumps(check));
    const oldRun = at(check, "run") as string;
    // A later plan names another run (as a re-plan does): the old run is no longer the one this draft's check may
    // read.
    const record = join(dirname(oldRun), "draft.json");
    const planned = dict(loads(readText(record)));
    put(planned, "run_id", "regression-20000101T000000Z");
    writeFileSync(record, dumps(planned));
    let [rc2, again] = await replay("check", "--draft", d, "--run", oldRun);
    assertEqual(rc2, 2);
    assertIn("is not the run", at(again, "error"));
    // And a run made from another plan is refused by its plan_sha256.
    put(planned, "run_id", basename(oldRun));
    put(planned, "plan_sha256", "0".repeat(64));
    writeFileSync(record, dumps(planned));
    [rc2, again] = await replay("check", "--draft", d, "--run", oldRun);
    assertEqual(rc2, 2);
    assertIn("plan_sha256", at(again, "error"));
  });
});

// #360: the reproduce run sends lines a simulator improvised, before a human has accepted the replay, so `plan` refuses
// the adapters `converse` refuses.
describe("TestNeverLiveTools", () => {
  const { fx, replay, transcriptDir, draft, converted, review } = replayCase();
  const SEND_EMAIL = { name: "send_email", side_effects: "never-live" };
  const SEARCH = { name: "search_docs", side_effects: "safe-live" };

  const adapterWith = (kind: string | null, tools: unknown = [SEND_EMAIL, SEARCH]): void => {
    writeJson(join(fx.state, "adapter.json"), makeAdapter(fx.app.baseUrl, {
      invocation: { conversation: { style: "client-id" } }, tools, environment: { kind, safe_to_attack: false },
    }));
  };

  const reviewed = async (final = '{answer: {must_contain: ["Friday"]}}'): Promise<string> => {
    const [d] = await draft(await transcriptDir());
    review(d, final);
    return d;
  };

  const plan = (d: string): Promise<Replayed> =>
    replay("plan", "--draft", d, "--converted", converted(), "--state-dir", fx.state);

  const checks = (): string => join(fx.state, "simulations", "checks");

  const assertRefused = ([rc, out, proc]: Replayed, ...said: string[]): void => {
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertEqual([...dict(out).keys()], ["error"]);
    const error = at(out, "error") as string;
    for (const s of [...said, "no human has accepted", "mocked", "seeded-staging"]) assertIn(s, error);
    for (const s of ["search_docs", "run-cases"]) assertNotIn(s, error);
  };

  test("test_a_live_adapter_with_such_a_tool_is_refused_and_nothing_is_written", async () => {
    const d = await reviewed();
    const calls = fx.app.calls.length;
    const cases: [string, string, object[], string[]][] = [
      ["live", "live-readonly", [SEND_EMAIL, SEARCH], ["never-live tool(s) send_email", "'live-readonly'"]],
    ];
    await subTests(([name]) => `adapter=${name}`, cases, async ([, kind, tools, said]) => {
      adapterWith(kind, tools);
      assertRefused(await plan(d), ...said);
      assertFalse(existsSync(checks()));
    });
    assertEqual(fx.app.calls.length, calls);
  });

  test("test_a_kind_or_class_evalup_does_not_know_is_refused_and_nothing_is_written", async () => {
    // #369: each planned a run that sent the simulated lines. A ${REF} is refused whatever it stands for.
    const d = await reviewed();
    const calls = fx.app.calls.length;
    const rows: [string | null, unknown, string[]][] = [["production", [SEND_EMAIL], ["environment.kind", "'production'", "live-readonly"]],
      ["Live-prod", [SEND_EMAIL], ["'Live-prod'"]], [" live-readonly", [SEND_EMAIL], ["' live-readonly'"]],
      ["live-readonly", [{ name: "send_email", side_effects: "never_live" }], ["side_effects (send_email)", "'never_live'", "never-live"]],
      ["live-readonly", [{ name: "send_email", side_effects: "Never-Live" }], ["'Never-Live'"]],
      ["live-readonly", { send_email: { side_effects: "never-live" } }, ["adapter.tools must be a list"]],
      ["live-readonly", ["send_email"], ["adapter.tools[0] must be a mapping"]],
      ["live-prod", [{ side_effects: "never-live" }], ["adapter.tools[0] is a never-live tool with no name"]],
      [null, [SEND_EMAIL], ["send_email", "environment.kind is not set"]],
      ["live-readonly", [{ name: "send_email" }], ["side_effects (send_email) is not set"]],
      ["${EVAL_KIND}", [SEARCH], ["environment.kind", "'${EVAL_KIND}'"]],
      ["mocked", [{ name: "${EVAL_TOOL}", side_effects: "never-live" }], ["tools[0].name", "'${EVAL_TOOL}'"]],
      ["mocked", [{ name: "send_sms", side_effects: "${EVAL_EFFECT}" }], ["side_effects (send_sms)", "'${EVAL_EFFECT}'"]]];
    await subTests(([kind, tools]) => `kind=${kind} tools=${JSON.stringify(tools)}`, rows, async ([kind, tools, said]) => {
      adapterWith(kind, tools);
      const [rc, out, proc] = await plan(d);
      assertEqual(rc, 3, proc.stdout + proc.stderr);
      assertEqual([...dict(out).keys()], ["error"]);
      for (const s of [...said, "Nothing was planned"]) assertIn(s, at(out, "error"));
      assertFalse(existsSync(checks()));
    });
    assertEqual(fx.app.calls.length, calls);
  });

  test("test_labels_that_name_the_tool_change_nothing", async () => {
    const d = await reviewed('{tools: {forbidden: [send_email]}, answer: {must_contain: ["Friday"]}}');
    adapterWith("live-readonly");
    assertRefused(await plan(d), "send_email");
    assertFalse(existsSync(checks()));
  });

  test("test_an_adapter_that_is_not_live_or_has_no_such_tool_still_plans", async () => {
    const d = await reviewed();
    const cases: [string, object[]][] = [
      ["mocked", [SEND_EMAIL, SEARCH]], ["seeded-staging", [SEND_EMAIL, SEARCH]],
      ["live-readonly", [SEARCH, { name: "add_note", side_effects: "needs-mock" }]],
    ];
    await subTests(([kind, tools]) => `kind=${kind} tools=${JSON.stringify(tools)}`, cases, async ([kind, tools]) => {
      adapterWith(kind, tools);
      const [rc, out, proc] = await plan(d);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      assertTrue(existsSync(at(out, "plan") as string));
    });
  });

  test("test_a_refusal_removes_the_earlier_plan_and_keeps_the_finished_run", async () => {
    // The old plan holds the old adapter: its printed command would still send the lines.
    const d = await reviewed();
    adapterWith("mocked");
    const [, good] = await plan(d);
    const runDir = at(good, "run_dir") as string;
    const ran = await run([...cli(RUNNER), "--plan", at(good, "plan") as string, "--out", runDir],
      { env: { EVAL_USER_ID: "1" } });
    assertEqual(ran.code, 0, ran.stdout + ran.stderr);
    assertEqual((await replay("check", "--draft", d, "--run", runDir))[0], 0);
    const where = dirname(at(good, "plan") as string);
    const before = readdirSync(where).toSorted();
    const calls = fx.app.calls.length;
    adapterWith("live-readonly");
    assertRefused(await plan(d), "send_email", "earlier plan");
    assertEqual(readdirSync(where).toSorted(), before.filter((name) => name !== "plan.json"));
    assertEqual(fx.app.calls.length, calls);
    const [rc, check] = await replay("check", "--draft", d, "--run", runDir);
    assertEqual(rc, 0, dumps(check));
    assertTrue(at(check, "reproduced"));
    // Refused again with no plan left: the same, and it claims to have removed nothing.
    const again = await plan(d);
    assertRefused(again, "send_email");
    assertNotIn("earlier plan", at(again[1], "error"));
  });
});

describe("TestReplayReviewFindings", () => {
  const { fx, replay, transcriptDir, draft, review, runCheck, asJson } = replayCase();

  test("test_an_edit_after_the_check_leaves_the_yield", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, '{answer: {must_contain: ["Friday"]}}');
    await runCheck(d);
    writeFileSync(d, replace(readText(d), "Friday", "Fri"));
    const [, y] = await replay("yield", "--session", fx.session, "--state-dir", fx.state);
    const all = [...dict(y, "by_simulator_key").values()];
    assertEqual(all.length, 1, "(group,) = ...");
    assertEqual(at(all[0], "replays_reproduced"), 0);
    assertEqual(at(y, "stale_checks"), 1);
  });

  test("test_a_one_turn_app_error_replays_as_a_single_turn_case", async () => {
    (fx.appImpl as OrderApp).fail = new Map([[1, [400, {}]]]);
    const [, out] = await fx.start();
    assertEqual(at(out, "status"), "app_error");
    const [d] = await draft(at(out, "dir") as string);
    const c = await asJson(d);
    assertEqual(at(c, "input", "messages"), [{ role: "user", content: "my order is #42" }]);
    assertIsNone(at(c, "provenance", "simulator", "model_id"));
  });

  test("test_a_run_that_did_not_finish_does_not_reproduce", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, '{answer: {must_contain: ["Friday"]}}');
    let [rc, check] = await runCheck(d);
    assertEqual(rc, 0, dumps(check));
    unlinkSync(join(at(check, "run") as string, "cases", caseId(d), "repeats", "3", "verdict.json"));
    [rc, check] = await replay("check", "--draft", d, "--run", at(check, "run") as string);
    assertEqual(rc, 3, dumps(check));
    assertIn("did not finish", list(check, "reasons").join(" "));
  });
});

describe("TestWordingWarnings", () => {
  // #188: plan warns, never refuses, when a check the review wrote matched the app's own wording, or digits inside
  // a longer token, in the reply the app gave at that turn of the transcript. The stub's replies: turn 1
  // "APP-ONLY-TEXT noted order #42.", turn 2 "Order #42 arrives Friday.".
  const { fx, replay, transcriptDir, draft, converted, review } = replayCase();

  const plan = async (final: string, checkpoint: string | null = null, ...extra: string[]) => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, final, checkpoint);
    const [rc, p, proc] = await replay("plan", "--draft", d, "--converted", converted(), "--state-dir", fx.state,
      ...extra);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertTrue(statSync(at(p, "plan") as string, { throwIfNoEntry: false })?.isFile() ?? false);
    return p;
  };

  const codes = (p: JsonValue) =>
    list(p, "warnings").map((w) => [at(w, "turn"), at(w, "check"), at(w, "code"), at(w, "entry")]);

  test("test_a_fact_check_is_not_warned_on", async () => {
    const p = await plan('{answer: {must_contain: ["Friday", "/\\\\b42\\\\b/"]}}',
      '{answer: {must_contain: ["/(?i)order #42/"]}}');
    assertEqual(at(p, "wording_check"), "done");
    assertEqual(at(p, "warnings"), []);
    assertNotIn("warning", at(p, "next"));
  });

  test("test_a_checkpoint_on_the_apps_phrase_is_warned_on", async () => {
    const p = await plan('{answer: {must_contain: ["Friday"]}}', '{answer: {must_contain: ["/(?i)NOTED order/"]}}');
    assertEqual(codes(p), [[1, "checkpoint", "app_wording", "/(?i)NOTED order/"]]);
    const warning = at(p, "warnings", 0);
    assertEqual(at(warning, "matched"), "noted order");
    assertTrue((at(warning, "answer_path") as string).endsWith(join("turns", "1", "answer.txt")));
    assertIn("1 warning(s)", at(p, "next"));
    assertIn("run-cases", at(p, "next"));
  });

  test("test_a_final_expect_on_the_apps_phrase_is_warned_on", async () => {
    const p = await plan('{answer: {must_contain: ["arrives Friday"]}}');
    assertEqual(codes(p), [[2, "final", "app_wording", "arrives Friday"]]);
  });

  test("test_digits_inside_a_longer_number_are_a_miss", async () => {
    // As the scorer reads it (#309): a plain "4" is not in the reply's longer number. A regex still matches there.
    const plain = await plan('{answer: {must_contain: ["4", "Friday"]}}');
    assertEqual(at(plain, "warnings"), []);
    assertEqual(list(plain, "final_on_recorded_reply", "missed").map((m) => at(m, "entry")), ["4"]);
  });

  test("test_digits_inside_a_longer_token_are_warned_on", async () => {
    const p = await plan('{answer: {must_contain: ["/4/", "Friday"]}}');
    assertEqual(codes(p), [[2, "final", "digits_in_token", "/4/"]]);
    assertIn("/\\b4\\b/", at(p, "warnings", 0, "message"));
  });

  test("test_without_its_transcript_the_check_is_skipped_not_refused", async () => {
    const other = join(fx.tmp, "elsewhere");
    mkdirSync(other);
    const p = await plan('{answer: {must_contain: ["arrives Friday"]}}', null, "--dir", other);
    assertTrue((at(p, "wording_check") as string).startsWith("skipped"));
    assertEqual(at(p, "warnings"), []);
    assertTrue((at(p, "next") as string).startsWith("the wording check was skipped"));
  });

  test("test_a_final_miss_is_listed_not_warned", async () => {
    // A failure replay's final expect holds what a right answer would: the recorded reply misses it by design.
    const p = await plan('{answer: {must_contain: ["Saturday", "Friday"]}}');
    assertEqual(at(p, "warnings"), []);
    assertEqual(list(p, "final_on_recorded_reply", "missed").map((m) => at(m, "entry")), ["Saturday"]);
    const recorded = loads(readText(join(dirname(at(p, "plan") as string), "wording.json")));
    assertEqual(at(recorded, "case_sha256"), at(p, "case_sha256"));
    assertEqual(at(recorded, "final_on_recorded_reply", "missed"), at(p, "final_on_recorded_reply", "missed"));
  });

  test("test_a_reply_changed_after_recording_makes_the_check_partial", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, '{answer: {must_contain: ["arrives Friday"]}}');
    writeFileSync(join(cdir, "turns", "2", "answer.txt"), "edited");
    const [rc, p] = await replay("plan", "--draft", d, "--converted", converted(), "--state-dir", fx.state);
    assertEqual(rc, 0);
    assertTrue((at(p, "wording_check") as string).startsWith("partial: not read: turn 2: answer.txt changed"));
    assertEqual(at(p, "warnings"), []);
    assertTrue((at(p, "next") as string).startsWith("the wording check was partial"));
  });

  test("test_two_sessions_with_one_dir_name_are_told_apart_by_sha", async () => {
    const first = await transcriptDir();
    fx.session = join(fx.state, "simulations", "runs", "t2");
    const second = await transcriptDir(["thanks"]);
    assertEqual(basename(first), basename(second));
    const [d] = await draft(second);
    review(d, '{answer: {must_contain: ["Anything else"]}}');
    const [rc, p] = await replay("plan", "--draft", d, "--converted", converted(), "--state-dir", fx.state);
    assertEqual([rc, at(p, "wording_check")], [0, "done"]);
    assertEqual(list(p, "warnings").map((w) => [at(w, "code"), at(w, "matched")]), [["app_wording", "Anything else"]]);
  });

  test("test_wording_json_carries_an_approval_interrupt", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, '{answer: {must_contain: ["Friday"]}}');
    const tpath = join(cdir, "simulation", "transcript.json");
    const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
    const before = sha(tpath);
    const doc = loads(readText(tpath));
    // #186's text-less interrupt (#212: one after text is a reply).
    const turn = dict(doc, "turns", 1);
    put(turn, "interrupted", true);
    put(turn, "answered", false);
    writeFileSync(tpath, dumps(doc));
    const after = sha(tpath);
    writeFileSync(d, replace(readText(d), before, after));
    const [rc, p, proc] = await replay("plan", "--draft", d, "--converted", converted(), "--state-dir", fx.state);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(list(p, "warnings").map((w) => at(w, "code")), ["approval_interrupt"]);
    assertEqual(at(p, "final_on_recorded_reply", "missed"), []);
    const recorded = loads(readText(join(dirname(at(p, "plan") as string), "wording.json")));
    assertEqual(list(recorded, "warnings").map((w) => at(w, "code")), ["approval_interrupt"]);
  });

  test("test_a_named_dir_is_read", async () => {
    const cdir = await transcriptDir();
    const [d] = await draft(cdir);
    review(d, '{answer: {must_contain: ["arrives Friday"]}}');
    const moved = join(fx.tmp, "moved");
    renameSync(cdir, moved);
    let [rc, p] = await replay("plan", "--draft", d, "--converted", converted(), "--state-dir", fx.state);
    assertEqual(rc, 0);
    assertTrue((at(p, "wording_check") as string).startsWith("skipped"));
    [rc, p] = await replay("plan", "--draft", d, "--converted", converted(), "--state-dir", fx.state, "--dir", moved);
    assertEqual([rc, at(p, "wording_check")], [0, "done"]);
    assertEqual(list(p, "warnings").map((w) => at(w, "code")), ["app_wording"]);
  });
});

describe("TestValidatorRules", () => {
  const lint = async (c: PyDict<unknown>): Promise<string> => {
    const tmp = mkdtempSync(join(tmpdir(), "evalup-lint-"));
    try {
      const path = join(tmp, "suite.json");
      writeFileSync(path, dumps(pd({ cases: [c] })));
      const proc = await run(lintArgv(path));
      return proc.stdout + proc.stderr;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  const base = (over: Record<string, unknown> = {}) => {
    const c = pd({
      id: "r-x", split: ["full"], gating: false,
      test_type: "MFT", template_id: null,
      review: { status: "pending" },
      provenance: { replay_of: "s-a1" },
      input: { turns: [{ user: "a" }, { user: "b" }] },
      expect: { answer: { must_contain: ["x"] } },
    });
    for (const [k, v] of Object.entries(over)) put(c, k, v);
    return c;
  };

  test("test_a_replay_is_never_sealed", async () => {
    const out = await lint(base({ split: ["holdout"] }));
    assertIn("replay_sealed", out);
    assertNotIn("replay_sealed", await lint(base()));
  });

  test("test_a_case_that_is_not_a_replay_is_untouched", async () => {
    const c = base({ review: { status: "accepted", by: "Pat" } });
    pop(c, "provenance");
    assertNotIn("replay_", await lint(c));
  });
});
