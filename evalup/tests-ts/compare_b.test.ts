// #317: what `evalup compare` refuses, leaves out and must not show. What it says of two runs it compares is in
// compare.test.ts; the runs are real (support/compare_runs.ts).
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { JsonValue } from "../scripts/_pyjson.ts";
import { sealedIdHash } from "../scripts/_unchanged.ts";
import { AFTER, BEFORE, type Got, LATER, compare, compareRuns, fresh, gate, ids, ran, row } from "./support/compare_runs.ts";
import { cli, run } from "./support/proc.ts";
import { pd } from "./support/runner.ts";
import { SCRIPTS, at } from "./twins.ts";

compareRuns();

describe("what it does not compare", () => {
  const weak = { expect: { answer: { must_contain: ["o"] } } };

  test("a case edited between the runs is another question, at one dataset_version and across two", async () => {
    for (const version of [1, 2]) {
      const state = fresh();
      const then = await ran(state, { "c-a": "P", "c-edit": "F", "c-old": "F" });
      const now = await ran(state, { "c-a": "P", "c-edit": "P", "c-new": "F" }, { id: AFTER, version, cases: { "c-edit": weak } });
      const got = await compare(now, then);
      expect(got.first).toBe("Cannot conclude: the one compared case got the same result as before, but 1 case fails now and has no earlier result " +
        "to compare. 2 cases are not compared: 1 not the same question in both runs (edited), 1 only in the run before.");
      expect([ids(got.doc, "fixed"), at(got.doc, "not_compared")]).toEqual([[], [pd({ case_id: "c-edit", before: "fail", now: "pass", why: "edited" })]] as never);
      expect(got.text).toContain("1 not the same question in both runs, so not compared: c-edit (fail -> pass; edited)");
      expect(got.text).toContain("1 only in the run now: c-new (fail)");
      expect(got.text).toContain("1 only in the run before: c-old (fail)");
    }
  });

  const four = (letter: string): Record<string, string> => Object.fromEntries(["c-a", "c-b", "c-c", "c-d"].map((id) => [id, letter]));
  const routed = { cases: { "c-e": { expect: { route: "billing" } }, ...Object.fromEntries(Object.keys(four("P")).map((id) =>
    [id, { expect: { route: "billing", answer: { must_contain: ["ok"] } } }])) },
    invocation: { route_from_response: "domain" } };
  const noAnswers = { plan: { capability_matrix: { routing: { enabled: true }, trajectory: { enabled: false, blocked_by: "x" },
    answer_quality: { enabled: false, blocked_by: "y" } } } };

  test("a case scored more loosely now is not fixed, and one scored more strictly is no proof of worse", async () => {
    for (const version of [1, 2]) {
      const state = fresh();
      const [checked, loose] = await Promise.all([ran(state, { ...four("F"), "c-e": "P" }, routed),
        ran(state, { ...four("F"), "c-e": "P" }, { ...routed, ...noAnswers, id: AFTER, version })]);
      const [better, worse] = await Promise.all([compare(loose, checked), compare(checked, loose)]);
      // Every case that checks an answer passes now because nothing reads it: no fix, and c-e alone is compared.
      expect([better.rc, better.first]).toEqual([0, "Cannot conclude: the one compared case got the same result as before, but 4 cases are not " +
        "compared: not the same question in both runs (scored another way now: answer_quality switched off)."]);
      expect(better.text).toContain("c-a (fail -> pass; scored another way now: answer_quality switched off)");
      expect(ids(worse.doc, "broken")).toHaveLength(4);
      expect(worse.first).toBe("Cannot conclude: 0 fixed and 4 broken of 5 compared cases, but 4 broken cases are scored more strictly now " +
        "(answer_quality switched off in the run before), so this may be the scoring and not your edit.");
    }
  });

  test("two scoring versions are refused in gate's words, and so is a dataset_version with no case left", async () => {
    const state = fresh();
    const then = await ran(state, { "c-a": "P" });
    const now = await ran(state, { "c-a": "F" }, { id: AFTER, version: 2, cases: { "c-a": weak } });
    const none = await compare(now, then);
    expect([none.rc, none.text]).toEqual([2, none.out]);
    expect(none.text).toContain("no gating case is unchanged with a pass or fail there, so nothing would be compared");
    for (const name of ["results.json", "manifest.yaml"]) {
      const path = join(then, name);
      writeFileSync(path, readFileSync(path, "utf8").replace('"scoring_version": 4', '"scoring_version": 3'));
    }
    const old = await compare(now, then);
    const said = at((await gate(now, then)).doc, "error") as string;
    expect(old.rc).toBe(2);
    expect(at(old.doc, "error")).toBe(said.replace("--baseline ", ""));
    expect(said).toContain("scoring_version: baseline 3, this run 4");
  });

  test("canaries are counted apart and decide nothing", async () => {
    const state = fresh();
    const canary = { cases: { "c-can": { split: ["smoke", "full", "canary"] } } };
    const then = await ran(state, { "c-can": "P", "c-a": "P", "c-b": "P", "c-c": "P", "c-d": "P" }, canary);
    const now = await ran(state, { "c-can": "I", "c-a": "F", "c-b": "F", "c-c": "F", "c-d": "F" }, { ...canary, id: AFTER });
    const got = await compare(now, then);
    expect(got.first).toStartWith("Worse: 0 fixed and 4 broken of 4 compared cases");
    expect(got.text).toContain("1 canary, which check evalup and not your app: c-can (pass -> infra_error)");
    expect([ids(got.doc, "lost_result"), ids(got.doc, "canaries")]).toEqual([[], ["c-can"]]);
  });
});

describe("what it must not show", () => {
  test("a holdout run is refused on either side", async () => {
    const state = fresh();
    const held = { cases: { "c-seal": { split: ["holdout"] } }, plan: { selecting_split: "holdout", mode: "holdout", gate: "decision" } };
    const open = await ran(state, { "c-a": "P" });
    const sealed = await ran(state, { "c-seal": "F" }, { ...held, id: "holdout-20260902T120000Z" });
    for (const pair of [[sealed, open], [open, sealed]] as const) {
      const got = await compare(...pair);
      expect([got.rc, got.text.includes("holds sealed holdout cases, which have no per-case row to compare")]).toEqual([2, true]);
      expect(got.text + got.out).not.toContain("c-seal");
    }
  });

  test("a case sealed since either run is counted and named nowhere: lists, answers, paths or errors", async () => {
    const state = fresh();
    const extra = { sealed_case_id_sha256: [sealedIdHash("c-secret")] };
    const then = await ran(state, { "c-a": "P", "c-secret": "F", "c-b": "P" });
    const now = await ran(state, { "c-a": "F", "c-b": "F" }, { id: AFTER, extra, says: { "c-a": { F: "see c-secret." } } });
    const got: Got[] = await Promise.all([compare(now, then), compare(then, now)]);
    for (const { rc, text, doc } of got) {
      expect([rc, at(doc, "sealed_since")]).toEqual([0, 1]);
      expect(text).toContain("1 sealed in the holdout since, so left out and not named");
      expect(text).toContain("(withheld: it may name a case sealed in the holdout)");
    }
    // Sealed after both runs: the newest run beside them says so.
    const older = fresh();
    const one = await ran(older, { "c-a": "P", "c-secret": "P" });
    const two = await ran(older, { "c-a": "P", "c-secret": "F" }, { id: AFTER });
    expect(ids((await compare(two, one)).doc, "broken")).toEqual(["c-secret"]);
    await ran(older, { "c-a": "P" }, { id: LATER, extra });
    got.push(await compare(two, one));
    expect([got[2]?.rc, ids(got[2]?.doc as JsonValue, "broken")]).toEqual([0, []]);
    // A broken file of that case, in either run. First one that the run asked about does not know is sealed: only the
    // newest run beside them does.
    rmSync(join(one, "cases", "c-secret", "answer.txt"));
    got.push(await compare(two, one));
    expect(got[3]?.text).toContain("the reason names a case sealed in the holdout since, so it is not shown here");
    for (const dir of [then, one, two]) rmSync(join(dir, "cases", "c-secret", "answer.txt"), { force: true });
    got.push(await compare(now, then), await compare(then, now), await compare(two, one), await compare(one, two));
    expect(got.slice(3).map(({ rc }) => rc)).toEqual([2, 2, 2, 2, 2]);
    writeFileSync(join(then, "cases", "c-secret", "verdict.json"), "{");
    got.push(await compare(now, then), await compare(then, now));
    for (const { text, out } of got) expect(text + out).not.toContain("c-secret");
  });

  test("answers are shown only when both runs declare their data free of personal data", async () => {
    const state = fresh();
    const runs: [unknown, string][] = [];
    for (const [i, pii] of [false, true, null].entries()) {
      runs.push([pii, await ran(state, { "c-a": i === 0 ? "P" : "F" }, { id: `regression-2026090${i + 1}T120000Z`, pii, says: { "c-a": { P: "ok Ann", F: "no Ann" } } })]);
    }
    const [[, clean], [, personal], [, silent]] = runs as [[unknown, string], [unknown, string], [unknown, string]];
    for (const [now, then] of [[personal, clean], [clean, personal], [silent, clean], [clean, silent]] as const) {
      const got = await compare(now, then);
      expect(got.rc).toBe(0);
      expect(got.text + got.out).not.toContain("Ann");
      expect(got.text).toContain(join(now, "cases", "c-a", "answer.txt"));
      expect(got.text).toContain(join(then, "cases", "c-a", "answer.txt"));
      expect(got.text).toContain([now, then].includes(personal) ? "a run declares data.may_contain_pii: true" : "set data.may_contain_pii: false in adapter.yaml");
    }
  });

  test("an answer is one inert line: no control character, no CI command, and cut", async () => {
    const state = fresh();
    const evil = `\u001b[31mred\n::error::x\r\n##[error]y\u202e\u0007 BROKEN (9)\n${"z".repeat(5000)}`;
    const then = await ran(state, { "c-a": "P" });
    const got = await compare(await ran(state, { "c-a": "F" }, { id: AFTER, says: { "c-a": { F: evil } } }), then);
    const line = got.text.split("\n").find((l) => l.startsWith("    now: ")) as string;
    expect(line).toStartWith('    now: "[31mred : :error: :x # #[error]y BROKEN (9) zzz');
    expect(line.length).toBeLessThan(330);
    for (const text of [got.text, String(at(row(got.doc, "broken", "c-a"), "answers", "now", "text"))]) {
      // eslint-disable-next-line no-control-regex
      expect(text.replaceAll("\n", "")).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/);
      expect(text).not.toContain("::error");
    }
  });
});

describe("runs that cannot be compared", () => {
  test("missing, empty, unfinished, aborted and corrupt runs are exit 2 with a plain message, on either side", async () => {
    const state = fresh();
    const good = await ran(state, { "c-a": "P" });
    const other = await ran(state, { "c-a": "F" }, { id: AFTER });
    const broken = (change: (dir: string) => void): string => {
      const dir = join(fresh(), "reports", AFTER);
      cpSync(other, dir, { recursive: true });
      change(dir);
      return dir;
    };
    const edit = (file: string, from: string | RegExp, to: string) => (dir: string): void => {
      const text = readFileSync(join(dir, file), "utf8");
      expect(text).toMatch(from);
      writeFileSync(join(dir, file), text.replace(from, to));
    };
    const empty = join(fresh(), "reports");
    const cases: [string, string, string][] = [
      ["no such directory", join(state, "nope"), "not a run directory"],
      ["an empty one", empty, "no results.json"],
      ["running", broken(edit("results.json", '"status": "ok"', '"status": "running"')), "status 'running'"],
      ["aborted", broken(edit("results.json", '"status": "ok"', '"status": "aborted_infra"')), "status 'aborted_infra'"],
      ["cut off", broken((dir) => writeFileSync(join(dir, "results.json"), '{"run_id": ')), "results.json"],
      ["not an object", broken((dir) => writeFileSync(join(dir, "results.json"), "[1]")), "object"],
      ["no manifest", broken((dir) => rmSync(join(dir, "manifest.yaml"))), "manifest.yaml"],
      ["no answer", broken((dir) => rmSync(join(dir, "cases", "c-a", "answer.txt"))), "answer.txt"],
      ["a case file that is no JSON", broken((dir) => writeFileSync(join(dir, "cases", "c-a", "verdict.json"), "no")), "verdict.json"],
      ["another verdict in the row", broken(edit("results.json", '"verdict": "fail"', '"verdict": "pass"')), "--verify"],
      ["cases of a shape no runner writes", broken(edit("results.json", /"cases": \[/, '"cases": [7, ')), "bad input"],
    ];
    await Promise.all(cases.map(async ([label, dir, said]) => {
      for (const argv of [[dir, good], [good, dir]]) {
        const got = await compare(...argv as [string, string]);
        expect([label, got.rc, (at(got.doc, "error") as string).includes(said)]).toEqual([label, 2, true]);
        expect(got.text).not.toMatch(/\n\s+at /);
      }
    }));
    const same = await compare(good, good);
    expect([same.rc, at(same.doc, "error")]).toEqual([2, `bad input: '${BEFORE}' is the run asked about: pass two different runs`]);
  });

  test("with one run named, the pinned one is the run before; none, itself or a broken pointer says what to pass", async () => {
    const state = fresh();
    const [then, now] = await Promise.all([ran(state, { "c-a": "P" }), ran(state, { "c-a": "F" }, { id: AFTER })]);
    const pointer = join(state, "reports", "baseline.json");
    const none = await compare(now);
    expect([none.rc, at(none.doc, "error")]).toEqual([2, `bad input: no run to compare ${AFTER} with: ${join(state, "reports")} has no baseline.json ` +
      "(no run is pinned). So pass the run from before your edit: evalup compare RUN BEFORE"]);
    expect((await run([...cli(join(SCRIPTS, "pin_baseline")), then])).code).toBe(0);
    const [got, asPointer, asRun] = await Promise.all([compare(now), compare(now, pointer), compare(now, then)]);
    expect([got.rc, got.out, asPointer.out]).toEqual([0, asRun.out, asRun.out]);
    const self = await compare(then);
    expect([self.rc, String(at(self.doc, "error")).includes("it is the pinned baseline itself. So pass the run from before your edit")]).toEqual([2, true]);
    for (const text of ["{", "[]", '{"run_id": "x"}', '{"run_id": "regression-20200101T000000Z"}']) {
      writeFileSync(pointer, text);
      const bad = await compare(now);
      expect([text, bad.rc, String(at(bad.doc, "error")).startsWith("bad input: ")]).toEqual([text, 2, true]);
    }
  });

  test("nothing with a result in both is exit 2, with the counts", async () => {
    const state = fresh();
    const then = await ran(state, { "c-a": "P", "c-b": "I" });
    const got = await compare(await ran(state, { "c-a": "I", "c-b": "P", "c-n": "P" }, { id: AFTER }), then);
    expect([got.rc, at(got.doc, "error")]).toEqual([2, `bad input: nothing to compare: no case has a pass or fail in both ${BEFORE} and ${AFTER} ` +
      "(1 only in this run, 2 without a pass or fail in one of them)"]);
  });

  test("it writes nothing: every file of the state directory is as it was", async () => {
    const state = fresh();
    const [then, now] = await Promise.all([ran(state, { "c-a": "P" }), ran(state, { "c-a": "F" }, { id: AFTER })]);
    const tree = (dir: string): string[] => (readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => {
      const st = statSync(join(dir, name));
      return `${name} ${st.mtimeMs} ${st.isFile() ? createHash("sha256").update(readFileSync(join(dir, name))).digest("hex") : "dir"}`;
    });
    const was = tree(state);
    const cwd = join(fresh(), "cwd");
    mkdirSync(cwd);
    for (const argv of [[now, then], [now], ["--json", then, now]]) await run([...cli(join(SCRIPTS, "compare")), ...argv], { cwd });
    expect([tree(state), readdirSync(cwd), existsSync(join(state, "reports", "baseline.json"))]).toEqual([was, [], false]);
  });
});
