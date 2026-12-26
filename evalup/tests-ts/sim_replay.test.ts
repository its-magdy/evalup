// tests/test_sim_replay.py's tests that call a scripts/ module in-process: _common.replay_sha256 /
// replay_sha256_before_hashed (TestValidatorRules, on scripts/_common.ts; the hash is checked by validate_cases.py,
// so these also prove the TypeScript hash is the one Python accepts), and sim_replay itself (TestWordingHeuristic,
// and TestReproduce.test_a_plan_record_bound_to_the_old_hash_is_named, which calls load_draft in-process; stage 4).
// The rest of the file starts sim_replay as a subprocess: sim_replay_b.test.ts since stage 6 (lane 4).
//
// TestReproduce's twin needs no app: the check it asserts is refused on the plan record, before any run is read,
// so its transcript is written here in converse.py's shape rather than recorded against a fake app.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { replaySha256, replaySha256BeforeHashed } from "../scripts/_common.ts";
import { type JsonValue, type PyDict, dumps, isDict, loads, pyDict } from "../scripts/_pyjson.ts";
import { loadDraft, main, wordingWarnings } from "../scripts/sim_replay.ts";
import { at, captureMain, j, jd, runCli, withTempFile } from "./twins.ts";

describe("TestValidatorRules", () => {
  const lint = (c: PyDict): string =>
    withTempFile("suite.json", dumps(pyDict({ cases: [c] })), (path) => {
      const { stdout, stderr } = runCli("validate_cases", ["--cases", path, "--no-capabilities"]);
      return stdout + stderr;
    });

  const base = (over: PyDict): PyDict => {
    const c = jd(
      '{"id": "r-x", "split": ["full"], "gating": false, "test_type": "MFT", "template_id": null, ' +
        '"review": {"status": "pending"}, "provenance": {"replay_of": "s-a1"}, ' +
        '"input": {"turns": [{"user": "a"}, {"user": "b"}]}, "expect": {"answer": {"must_contain": ["x"]}}}',
    );
    for (const [k, v] of over) c.set(k, v);
    return c;
  };

  test("test_the_check_is_bound_to_the_case", () => {
    const c = base(jd('{"review": {"status": "accepted", "by": "Pat"}}'));
    expect(lint(c)).toContain("replay_unchecked");
    (at(c, "provenance") as PyDict).set("check", pyDict({ reproduced: true, case_sha256: replaySha256(c) }));
    expect(lint(c)).not.toContain("replay_unchecked");
    // The acceptance edit itself (review, gating) and a label do not break it: the check is bound to what the run
    // executed.
    c.set("gating", true);
    c.set("category", "ambiguous");
    c.set("notes", "edited after the check");
    expect(lint(c)).not.toContain("replay_unchecked");
    c.set("expect", jd('{"answer": {"must_contain": ["y"]}}'));
    expect(lint(c)).toContain("replay_unchecked");
    (at(c, "expect") as PyDict).delete("answer");
    c.set("expect", jd('{"answer": {"must_contain": ["x"]}}'));
    (at(c, "input", "turns", 1) as PyDict).set("user", "c");
    expect(lint(c)).toContain("replay_unchecked");
  });

  test("test_a_check_bound_to_the_old_hash_is_named", () => {
    // #189: still replay_unchecked, but the message names the old binding and the current hash; a changed case
    // gets the old one.
    const c = base(jd('{"review": {"status": "accepted", "by": "Pat"}}'));
    (at(c, "provenance") as PyDict).set(
      "check",
      pyDict({ reproduced: true, case_sha256: replaySha256BeforeHashed(c) }),
    );
    let out = lint(c);
    expect(out).toContain("replay_unchecked");
    expect(out).toContain("before REPLAY_HASHED");
    expect(out).toContain(replaySha256(c));
    (at(c, "input", "turns", 1) as PyDict).set("user", "c");
    out = lint(c);
    expect(out).toContain("replay_unchecked");
    expect(out).not.toContain("before REPLAY_HASHED");
  });
});

/** sim_replay.main(argv) in-process: (exit code, its stdout as JSON). */
function replay(...argv: string[]): [number, PyDict] {
  const { code, stdout } = captureMain(() => main(argv));
  const payload = loads(stdout);
  if (!isDict(payload)) throw new Error(`not JSON: ${stdout}`);
  return [code, payload];
}

const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

describe("TestReproduce", () => {
  test("test_a_plan_record_bound_to_the_old_hash_is_named", () => {
    // #189: a plan record made before REPLAY_HASHED, of a draft that has not changed since, is named as such with
    // the current hash; the draft is still refused until the record is migrated.
    const tmp = mkdtempSync(join(tmpdir(), "evalup-twin-"));
    try {
      const state = join(tmp, ".evalup");
      // transcript_dir(): one scripted opening line, one simulated line, then a stop (converse.py's transcript).
      const cdir = join(state, "simulations", "runs", "t1", "s-order-01-a1");
      const lines = ["my order is #42", "when does it arrive?"];
      const replies = ["APP-ONLY-TEXT noted order #42.", "Order #42 arrives Friday."];
      const turns: JsonValue[] = lines.map((user, i) => {
        const answer = join(cdir, "turns", String(i + 1), "answer.txt");
        mkdirSync(join(cdir, "turns", String(i + 1)), { recursive: true });
        writeFileSync(answer, replies[i] as string);
        return pyDict<JsonValue>({
          turn: i + 1,
          source: i === 0 ? "scripted" : "simulated",
          user,
          answer_path: answer,
          answer_sha256: sha256(replies[i] as string),
          answered: true,
        });
      });
      mkdirSync(join(cdir, "simulation"), { recursive: true });
      writeFileSync(join(cdir, "scenario.json"), '{"schema_version": 1, "id": "s-order-01", "persona": "customer"}');
      const transcript = jd(
        '{"schema_version": 1, "kind": "evalup/simulation", "scenario_id": "s-order-01", ' +
          '"dir_name": "s-order-01-a1", "session": "t1", "scenario_sha256": "' + "1".repeat(64) + '", ' +
          '"simulator": {"requested_model": "opus", "model_id": "claude-opus-5-5", "agent_sha256": "' +
          "a".repeat(64) + '", "simulator_version": 1}, "opening_turns": 1, "status": "stopped", "flags": []}',
      );
      transcript.set("turns", turns);
      writeFileSync(join(cdir, "simulation", "transcript.json"), dumps(transcript, { indent: 2 }));
      // draft(cdir)
      const draft = join(state, "simulations", "replays", "r.yaml");
      let [rc, payload] = replay("write", "--dir", cdir, "--out", draft);
      expect(rc).toBe(0);
      // review(draft, final)
      writeFileSync(
        draft,
        readFileSync(draft, "utf8").replace("expect: {}", 'expect: {answer: {must_contain: ["Friday"]}}'),
      );
      // converted(): the state's adapter and a matrix, no cases.
      const converted = join(tmp, "converted.json");
      writeFileSync(
        converted,
        '{"adapter": {"app": {"name": "fake-app"}, "invocation": {"mode": "http", ' +
          '"base_url": "http://127.0.0.1:9", "endpoint": "POST /api/chat/ask", ' +
          '"request_body": "{\\"sessionId\\": \\"<uuid>\\", \\"message\\": \\"<user turn>\\"}", ' +
          '"response_body": "{\\"message\\": \\"<answer>\\"}", "timeout_s": 5, "max_concurrency": 1, ' +
          '"conversation": {"style": "client-id"}}, "traces": {"source": "view-only", "convention": "gen_ai", ' +
          '"correlation": "none"}, "environment": {"kind": "live-readonly", "safe_to_attack": false}, ' +
          '"tools": [], "data": {"may_contain_pii": false}}, "capability_matrix": {"routing": {"enabled": false, ' +
          '"blocked_by": "none"}, "answer_quality": {"enabled": true, "judged": "uncalibrated"}, ' +
          '"multi_turn": {"enabled": true}}, "profile": {}, "cases": []}',
      );
      [rc, payload] = replay("plan", "--draft", draft, "--converted", converted, "--state-dir", state);
      expect(rc).toBe(0);
      const plan = payload;
      // #316: the check's excerpts and its run are raw; only a state that may hold PII gets the lines.
      const ignored = join(state, "simulations", ".gitignore");
      expect(existsSync(ignored)).toBe(false);
      const pii = join(tmp, "pii.json");
      writeFileSync(pii, readFileSync(converted, "utf8").replace('"may_contain_pii": false', '"may_contain_pii": true'));
      expect(replay("plan", "--draft", draft, "--converted", pii, "--state-dir", state)[0]).toBe(0);
      expect(readFileSync(ignored, "utf8")).toBe("/runs/\n/checks/\n*.html\n");
      expect(replay("plan", "--draft", draft, "--converted", converted, "--state-dir", state)[0]).toBe(0);
      const record = join(join(at(plan, "plan") as string, ".."), "draft.json");
      const planned = jd(readFileSync(record, "utf8"));
      const case_ = loadDraft(draft);
      planned.set("case_sha256", replaySha256BeforeHashed(case_));
      writeFileSync(record, dumps(planned));
      let check: PyDict;
      [rc, check] = replay("check", "--draft", draft, "--run", at(plan, "run_dir") as string);
      expect(rc).toBe(2);
      expect(at(check, "error")).toContain("before REPLAY_HASHED");
      expect(at(check, "error")).toContain(replaySha256(case_));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("TestWordingHeuristic", () => {
  // wording_warnings in-process (no YAML): the shapes #188's warning must see, and the ones it must leave alone.
  let cdir = "";
  let replies = new Map<number, string>();

  const setUp = (): void => {
    cdir = mkdtempSync(join(tmpdir(), "evalup-twin-"));
    replies = new Map();
  };
  const tearDown = (): void => {
    rmSync(cdir, { recursive: true, force: true });
  };
  const withCase = (body: () => void) => (): void => {
    setUp();
    try {
      body();
    } finally {
      tearDown();
    }
  };

  const reply = (n: number, text: string): void => {
    const dir = join(cdir, "turns", String(n));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "answer.txt"), text);
    replies.set(n, text);
  };

  const transcript = (case_: PyDict): PyDict => {
    const input = case_.get("input");
    const turns = isDict(input) ? input.get("turns") : null;
    const lines = Array.isArray(turns) && turns.length > 0 ? turns.map((t) => at(t, "user")) : ["hi"];
    const rows = [...replies.keys()]
      .sort((a, b) => a - b)
      .map((n) =>
        pyDict<JsonValue>({
          turn: n,
          user: n <= lines.length ? (lines[n - 1] as JsonValue) : null,
          answer_sha256: sha256(readFileSync(join(cdir, "turns", String(n), "answer.txt"))),
        }),
      );
    return pyDict<JsonValue>({ turns: rows });
  };

  type Short = [number, string, string];
  const short = (out: PyDict<unknown>[]): Short[] =>
    out.map((w) => [w.get("turn") as number, w.get("check") as string, w.get("code") as string]);

  const warnFull = (case_: PyDict): [PyDict<unknown>[], string[], PyDict<unknown>[]] =>
    wordingWarnings(case_, cdir, transcript(case_));
  const warn = (case_: PyDict): [Short[], string[]] => {
    const [out, unread] = warnFull(case_);
    return [short(out), unread];
  };

  const final = (entries: string[], turns: JsonValue[] | null = null): PyDict => {
    const case_ = pyDict<JsonValue>({ expect: pyDict({ answer: pyDict<JsonValue>({ must_contain: [...entries] }) }) });
    case_.set(
      "input",
      turns ? pyDict<JsonValue>({ turns }) : pyDict<JsonValue>({ messages: [pyDict({ role: "user", content: "hi" })] }),
    );
    return case_;
  };

  test(
    "test_a_pattern_that_matches_more_than_the_phrase_is_seen",
    withCase(() => {
      reply(1, "We noted order #42 today.");
      for (const entry of ["/(?i)NOTED order.*/", "noted order #42", "/noted order #\\d+/"]) {
        expect(warn(final([entry]))).toEqual([[[1, "final", "app_wording"]], []]);
      }
    }),
  );

  test(
    "test_facts_are_left_alone",
    withCase(() => {
      reply(1, "Seat 35 is free; order #42 arrives on December 10.");
      for (const entry of ["/(?i)seat 35\\b/", "December 10", "/\\b42\\b/", "35"]) {
        expect(warn(final([entry]))[0]).toEqual([]);
      }
    }),
  );

  test(
    "test_digits_inside_a_token_with_an_underscore_are_seen",
    withCase(() => {
      reply(1, "Ask user_35 or id-35, or the guest 035.");
      expect(warn(final(["35"]))[0]).toEqual([[1, "final", "digits_in_token"]]);
      reply(1, "Ask id-35.");
      expect(warn(final(["35"]))[0]).toEqual([]);
    }),
  );

  test(
    "test_a_last_turns_own_expect_is_not_a_checkpoint",
    withCase(() => {
      // The runner reads the case's expect on the last turn (final_turn_expect): the turn's own is not a check that
      // runs.
      reply(1, "Which one do you mean?");
      reply(2, "Which one do you mean?");
      const own = (): PyDict => jd('{"answer": {"must_contain": ["Which one"]}}');
      const case_ = final(["/(?i)\\bone\\b/"], [pyDict<JsonValue>({ user: "a", expect: own() }), pyDict<JsonValue>({ user: "b", expect: own() })]);
      expect(warn(case_)).toEqual([[[1, "checkpoint", "app_wording"]], []]);
    }),
  );

  test(
    "test_a_check_that_misses_the_reply_is_said",
    withCase(() => {
      reply(1, "Which one do you mean?");
      reply(2, "It is free.");
      const case_ = final(["busy"], [j('{"user": "a", "expect": {"answer": {"must_contain": ["two"]}}}'), j('{"user": "b"}')]);
      const [out, , missed] = warnFull(case_);
      expect(short(out)).toEqual([[1, "checkpoint", "not_in_reply"]]);
      expect(out[0]?.get("message")).toContain("will not reproduce");
      // A final miss is how a failure replay looks: listed, not warned.
      expect(missed.map((m) => [m.get("turn"), m.get("entry")])).toEqual([[2, "busy"]]);
    }),
  );

  test(
    "test_an_approval_interrupt_turn_is_said_unscored_not_a_failure",
    withCase(() => {
      // #186 with #188: an interrupted turn's answer.txt is empty, but the replay leaves its answer unscored, so the
      // case is unscored: not the failure not_in_reply would predict.
      reply(1, "Which one do you mean?");
      reply(2, "");
      const case_ = final(["approved"], [j('{"user": "a"}'), j('{"user": "b"}')]);
      const t = transcript(case_);
      (at(t, "turns", 1) as PyDict).set("interrupted", true);
      const [out, unread, missed] = wordingWarnings(case_, cdir, t);
      expect(short(out)).toEqual([[2, "final", "approval_interrupt"]]);
      // Unscored, not a failure: no final miss either.
      expect([unread, missed]).toEqual([[], []]);
      expect(out[0]?.get("message")).toContain("--through 1");
      expect(out[0]?.get("message")).not.toContain("as a failure");
    }),
  );

  test(
    "test_an_interrupt_after_text_is_checked_as_any_reply",
    withCase(() => {
      // #212: the runner scores the text before an interrupt as the answer, so the wording check reads that turn as
      // any reply.
      reply(1, "Which one do you mean?");
      reply(2, "Moved to Friday? Approve the card.");
      const case_ = final(["approved"], [j('{"user": "a"}'), j('{"user": "b"}')]);
      const t = transcript(case_);
      (at(t, "turns", 1) as PyDict).set("interrupted", true);
      (at(t, "turns", 1) as PyDict).set("answered", true);
      const [out, , missed] = wordingWarnings(case_, cdir, t);
      expect(out).toEqual([]);
      expect(missed.map((m) => [m.get("turn"), m.get("entry")])).toEqual([[2, "approved"]]);
    }),
  );

  test(
    "test_an_interrupted_checkpoint_is_said_unscored_not_a_miss",
    withCase(() => {
      reply(1, "");
      reply(2, "It is free.");
      const case_ = final(["free"], [j('{"user": "a", "expect": {"answer": {"must_contain": ["two"]}}}'), j('{"user": "b"}')]);
      const t = transcript(case_);
      (at(t, "turns", 0) as PyDict).set("interrupted", true);
      const [out, unread, missed] = wordingWarnings(case_, cdir, t);
      expect(short(out)).toEqual([[1, "checkpoint", "approval_interrupt"]]);
      expect([unread, missed]).toEqual([[], []]);
    }),
  );

  test(
    "test_digits_joined_to_a_unit_are_not_told_to_take_a_word_boundary",
    withCase(() => {
      // A word boundary matches nothing in "35kg": the advice names the unit instead.
      reply(1, "The box weighs 35kg.");
      const [out] = warnFull(final(["35"]));
      expect(out.map((w) => w.get("code"))).toEqual(["digits_in_token"]);
      expect(out[0]?.get("message")).toContain("unit");
      expect(out[0]?.get("message")).not.toContain("b35");
    }),
  );

  test(
    "test_an_edited_line_is_not_paired_with_another_reply",
    withCase(() => {
      reply(1, "We noted order #42.");
      reply(2, "Which one do you mean?");
      const case_ = final(["Which one"], [j('{"user": "a"}'), j('{"user": "b"}')]);
      const t = transcript(case_);
      (at(t, "turns", 1) as PyDict).set("user", "something else");
      const [out, unread] = wordingWarnings(case_, cdir, t);
      expect(out).toEqual([]);
      expect(unread[0]).toContain("not the transcript's");
    }),
  );

  test(
    "test_a_pattern_the_engine_refuses_warns_nothing_and_does_not_crash",
    withCase(() => {
      reply(1, "x");
      for (const entry of ["/a{99999999999}/", "/(?a)(?u)x/", "/(/"]) {
        const [out, unread, missed] = warnFull(final([entry]));
        expect([out, unread, missed.length]).toEqual([[], [], 1]);
      }
    }),
  );

  test(
    "test_a_reply_changed_since_it_was_recorded_is_not_read",
    withCase(() => {
      reply(1, "We noted order #42.");
      const t = jd('{"turns": [{"turn": 1, "user": "hi", "answer_sha256": "' + "0".repeat(64) + '"}]}');
      let [out, unread] = wordingWarnings(final(["noted order"]), cdir, t);
      expect(out).toEqual([]);
      expect(unread.length).toBe(1);
      expect(unread[0]).toContain("changed");
      [out, unread] = wordingWarnings(final(["noted order"]), cdir, jd('{"turns": []}'));
      expect(unread[0]).toContain("no recorded reply");
    }),
  );
});
