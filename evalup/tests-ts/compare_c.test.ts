// #317: the first line of `evalup compare` against what closes `evalup gate --baseline` on the same pair. A skill quotes
// that line alone, so it must never read "No change" over a case the gate closes on, nor over one that is neither unchanged nor passing in
// the only run that has it. Real runs, as in compare.test.ts;
// the last test cuts hundreds of pairs out of two of them and asks gate's and compare's own functions.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type JsonValue, type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { float } from "../scripts/_pynum.ts";
import { sealedIdHash } from "../scripts/_unchanged.ts";
import { compareCases, conclude, side } from "../scripts/compare.ts";
import { evaluate, loadBaselines } from "../scripts/gate.ts";
import { keepDecision, keepIfLostBroken, posteriorProbImprovement } from "../scripts/stats.ts";
import { AFTER, BEFORE, type How, LATER, compare, compareRuns, fresh, gate, ids, ran, row, stats } from "./support/compare_runs.ts";
import { at } from "./twins.ts";

compareRuns();

const both = { expect: { route: "billing", answer: { must_contain: ["ok"] } } };
const answerOnly = { expect: { answer: { must_contain: ["ok"] } } };
const routed = { invocation: { route_from_response: "domain" } };
const fine = { "c-1": "PPP", "c-2": "PPP" };

/** The pair, compared and gated: gate closes for the baseline's sake, and the first line is not "No change". */
async function closing(before: Record<string, string>, after: Record<string, string>, then: How = {}, now: How = {}):
  Promise<{ got: Awaited<ReturnType<typeof compare>>; facts: JsonValue; runs: [string, string] }> {
  const state = fresh();
  const runs = await Promise.all([ran(state, before, { ...routed, ...then }), ran(state, after, { ...routed, id: AFTER, ...now })]);
  const [got, closed] = await Promise.all([compare(runs[1], runs[0]), gate(runs[1], runs[0])]);
  expect([got.rc, closed.rc]).toEqual([0, 1]);
  expect(got.first).not.toContain("No change");
  return { got, facts: at(closed.doc, "baseline"), runs };
}

describe("what closes the gate is on the first line", () => {
  test("a case that failed before and now fails a check it never failed is broken, and no pass-to-fail for the statistics", async () => {
    const cases = { cases: { "c-nl": both, "c-steady": both } };
    const { got, facts, runs } = await closing({ "c-nl": "RPR", "c-steady": "RRR", ...fine }, { "c-nl": "RFF", "c-steady": "FFF", ...fine }, cases, cases);
    expect(at(facts, "new_layer_failures")).toHaveLength(2);
    expect(ids(got.doc, "broken")).toEqual(["c-nl", "c-steady"]);
    expect(at(row(got.doc, "broken", "c-nl"), "new_checks")).toEqual(["answer"]);
    expect(got.first).toBe("Cannot conclude: of 4 compared cases none went between pass and fail. 2 are broken: they failed before too, and now fail a " +
      "check they did not fail before.");
    expect(got.text).toContain("0 fixed, 2 broken, 2 unchanged");
    expect(got.text).toContain("c-steady: 0 of 3 -> 0 of 3 (fails answer; failed before too, now on a new check: answer, in 3 of 3)");
    // The try that fails the new check, not the first that fails.
    expect(got.text).toContain('c-nl: 1 of 3 -> 0 of 3 (fails answer, routing; failed before too, now on a new check: answer, in 2 of 3; flaky, so this may be ' +
      'chance)\n    before: "ok, try 2"\n    now: "sorry, try 2"');
    const said = await stats(runs[0], runs[1]);
    expect([at(got.doc, "conclusion", "pass_to_fail"), at(got.doc, "conclusion", "compared")]).toEqual([at(said, "broken_by_candidate"), at(said, "n")]);
  });

  test("beside cases that were fixed the counts still add up, and the verdict is still stats'", async () => {
    const cases = { cases: { "c-nl": both } };
    const four = (letter: string): Record<string, string> => Object.fromEntries(["a", "b", "c", "d"].map((x) => [`c-${x}`, letter]));
    const { got, runs } = await closing({ "c-nl": "R", ...four("F") }, { "c-nl": "F", ...four("P") }, cases, cases);
    expect(got.first).toBe("Better: 4 cases went from fail to pass and 0 from pass to fail, of 5 compared, more than chance explains (probability 0.969, " +
      "0.95 needed). How much two runs of the same app differ was not measured. 1 is broken: it failed before too, and now fails a check it did not fail before.");
    expect(at(await stats(runs[0], runs[1]), "keep")).toBe(true);
  });

  test("a failing case with no earlier result, a new one and an edited one are counted, and are not broken", async () => {
    const okay = { "c-e": { expect: { answer: { must_contain: ["okay"] } } } };
    const [infra, added, ...edits] = await Promise.all([closing({ "c-u": "III", ...fine }, { "c-u": "FFF", ...fine }),
      closing({ "c-u": "III", ...fine }, { "c-u": "FFF", "c-new": "FFF", ...fine }),
      ...[1, 2].map((version) => closing({ "c-e": "PPP", ...fine }, { "c-e": "FFF", ...fine }, {}, { version, cases: okay }))]);
    expect(infra.got.first).toBe("Cannot conclude: all 2 compared cases got the same result as before, but 1 case fails now and has no earlier result to compare.");
    expect([at(infra.got.doc, "broken"), ids(infra.got.doc, "gained_result"), at(infra.got.doc, "conclusion", "failing_not_compared")]).toEqual([[], ["c-u"], 1]);
    expect(added.got.first).toEndWith("but 2 cases fail now and have no earlier result to compare.");
    expect(edits).toHaveLength(2);
    for (const edited of edits) {
      expect(edited.got.first).toBe("Cannot conclude: all 2 compared cases got the same result as before, but 1 case fails now and is not the same question " +
        "as before (edited).");
      expect(at(edited.got.doc, "broken")).toEqual([]);
    }
  });

  test("a case that lost its result is counted, also one that had it in some tries alone, or was edited since", async () => {
    await Promise.all(([["PPP", {}], ["PIP", {}], ["PPP", { input: { messages: [{ role: "user", content: "q c-l again" }] } }]] as const).map(async ([was, edit]) => {
      const { got, facts } = await closing({ "c-l": was, ...fine }, { "c-l": "UUU", ...fine }, {}, { cases: { "c-l": edit } });
      expect(at(facts, "lost_verdicts")).toHaveLength(1);
      expect(got.first).toStartWith("Cannot conclude: all 2 compared cases got the same result as before, but 1 that passed before got no result now.");
      expect(at(got.doc, "conclusion", "passed_before_no_result_now")).toBe(1);
      if (was === "PIP") expect(got.text).toContain("1 with a result before and none now: c-l (infra_error -> unscored, but 2 of 2 tries passed before)");
    }));
  });

  test("across two dataset_versions, no gating case compared is said", async () => {
    const cases = { cases: { "c-note": { gating: false } } };
    const { got } = await closing({ "c-note": "P", "c-g": "P" }, { "c-note": "P", "c-g": "I" }, cases, { ...cases, version: 2 });
    expect(got.first).toBe("Cannot conclude: the one compared case got the same result as before, but 1 that passed before got no result now. " +
      "None of the cases compared is a gating case.");
  });

  test("a case of this run sealed since is counted whatever it shows, and a canary that is an ordinary case now is one", async () => {
    const state = fresh();
    const [then, now] = await Promise.all([ran(state, { "c-secret": "P", "c-1": "P" }), ran(state, { "c-secret": "F", "c-1": "P" }, { id: AFTER })]);
    await ran(state, { "c-1": "P" }, { id: LATER, extra: { sealed_case_id_sha256: [sealedIdHash("c-secret")] } });
    for (const pair of [[now, then], [then, now]] as const) {
      const got = await compare(...pair);
      expect(got.first).toBe("Cannot conclude: the one compared case got the same result as before, but 1 case sealed in the holdout since is left out.");
      expect(got.text + got.out).not.toContain("c-secret");
    }
    const was = { cases: { "c-can": { split: ["smoke", "full", "canary"] } } };
    const { got } = await closing({ "c-can": "P", ...fine }, { "c-can": "F", ...fine }, { ...was, k: 1 }, { k: 1 });
    expect(got.first).toContain("but 1 case fails now and is not the same question as before (edited).");
  });
});

test("a file that holds another JSON value is bad input by name, on either side, and a sealed case's is not named", async () => {
  const state = fresh();
  const [then, now] = await Promise.all([ran(state, { "c-a": "P", "c-b": "P" }), ran(state, { "c-a": "P", "c-b": "P" }, { id: AFTER })]);
  const pointer = join(state, "reports", "baseline.json");
  writeFileSync(pointer, "[]");
  for (const got of await Promise.all([compare(now), compare(now, pointer)])) {
    expect([got.rc, at(got.doc, "error")]).toEqual([2, `bad input: ${pointer}: not a JSON object`]);
  }
  expect(at((await gate(now, pointer)).doc, "error")).toBe(`${pointer}: expected a JSON object, got list`); // as it was
  const broken = join(then, "cases", "c-a", "verdict.json");
  const text = readFileSync(broken, "utf8");
  writeFileSync(broken, "[]");
  for (const got of await Promise.all([compare(now, then), compare(then, now)])) {
    expect([got.rc, at(got.doc, "error")]).toEqual([2, `bad input: ${broken}: not a JSON object`]);
  }
  await ran(state, { "c-b": "P" }, { id: LATER, extra: { sealed_case_id_sha256: [sealedIdHash("c-a")] } });
  const hidden = await compare(now, then);
  expect([hidden.rc, hidden.text.includes("c-a"), hidden.text.includes("the reason names a case sealed in the holdout since")]).toEqual([2, false, true]);
  writeFileSync(broken, text);
  writeFileSync(join(then, "results.json"), "[]");
  expect(at((await compare(now, then)).doc, "error")).toBe(`bad input: ${join(then, "results.json")}: not a JSON object`);
});

// -- hundreds of pairs ----------------------------------------------------------------------------------------------

type Dict = PyDict<JsonValue>;
const read = (path: string): Dict => loads(readFileSync(path, "utf8")) as Dict;
const listOf = (doc: Dict, key: string): Dict[] => doc.get(key) as unknown as Dict[];

/** A case of a made-up pair: what it asks for, its tries before and now ("" is not in that run), and whether it was edited
 * between or does not gate. */
interface Way {
  kind: string;
  was: string;
  is: string;
  how: "same" | "edited" | "note";
}

/** A run that holds these cases: each is the real run's case of that kind and those tries, its files and its row, under
 * an id of its own. */
function made(real: string, to: string, run: string, ways: Way[], now: boolean, version: number, k: number): string {
  mkdirSync(join(to, "cases"), { recursive: true });
  const [results, manifest] = [read(join(real, "results.json")), read(join(real, "manifest.yaml"))];
  const pairs = ways.map((way, i) => [`c-${i}`, `c-${way.kind}-${now ? way.is : way.was}`, way] as const)
    .filter(([, , way]) => (now ? way.is : way.was) !== "");
  const known = listOf(results, "cases");
  const rows = pairs.map(([id, from, { how }]) => {
    symlinkSync(join(real, "cases", from), join(to, "cases", id));
    const out = loads(dumps(known.find((r) => r.get("case_id") === from))) as Dict;
    out.set("case_id", id);
    out.set("gating", how !== "note");
    return out;
  });
  results.set("run_id", run);
  results.set("cases", rows);
  results.set("dataset_version", version);
  (results.get("summary") as Dict).set("gating_failures", rows.filter((r) => r.get("gating") === true && r.get("verdict") === "fail").length);
  manifest.set("cases", pairs.map(([id, , { how }]) => {
    const hash = `${id} ${how === "edited" && now ? "after" : "before"}`;
    return loads(dumps({ id, sha256: hash, content_sha256: hash }));
  }));
  manifest.set("k", k);
  writeFileSync(join(to, "results.json"), dumps(results));
  writeFileSync(join(to, "manifest.yaml"), dumps(manifest));
  return to;
}

type Row = [was: string | null, now: string | null];
/** stats' keep rule on the rows of two runs, the lost passes counted as broken; `listed`: the cases the run now lists. */
function keeps(rows: Row[], listed: (row: Row) => boolean): boolean {
  const n = (was: string, now: string | null): number => rows.filter((row) => row[0] === was && row[1] === now).length;
  const [fixed, broken] = [n("fail", "pass"), n("pass", "fail")];
  const lost = rows.filter((row) => row[0] === "pass" && row[1] === null && listed(row)).length;
  return keepDecision(posteriorProbImprovement(fixed, broken), fixed - broken, 0.95)[0] && keepIfLostBroken(fixed, broken, lost, 0.95)[1];
}

test("over generated pairs the first line agrees with the lists, with gate --baseline and with stats, whatever moved", async () => {
  const tries: Record<string, readonly string[]> = { b: ["", "PPP", "FFF", "RRR", "PFP", "FFP", "RPR", "III", "PIP", "FIF"], a: ["PPP", "PIP", "UUU", "FFF"], n: ["PPP", "III"] };
  const ways: Way[] = [];
  const letters: Record<string, string> = {};
  const cases: Record<string, Record<string, unknown>> = {};
  for (const [kind, patterns] of Object.entries(tries)) {
    for (const was of patterns) {
      if (was !== "") [letters[`c-${kind}-${was}`], cases[`c-${kind}-${was}`]] = [was, kind === "b" ? both : kind === "a" ? answerOnly : { split: ["smoke", "full", "canary"] }];
      for (const is of patterns) for (const how of ["same", "edited", "note"] as const) if (was + is !== "") ways.push({ kind, was, is, how });
    }
  }
  const state = fresh();
  // The same tries with answers not scored: paired with the first run, the scoring is stricter or looser now.
  const off = { capability_matrix: { routing: { enabled: true }, trajectory: { enabled: false, blocked_by: "x" }, answer_quality: { enabled: false, blocked_by: "y" } } };
  const [real, unread] = await Promise.all([ran(state, letters, { ...routed, cases }), ran(fresh(), letters, { ...routed, cases, plan: off })]);
  const steady: Way = { kind: "b", was: "PPP", is: "PPP", how: "same" };

  let seed = 317;
  const pick = <T>(list: readonly T[]): T => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return list[Math.floor((seed / 2_147_483_648) * list.length)] as T;
  };
  const refuse = (message: string): never => {
    throw new Error(message);
  };
  const number = (text: string, pattern: RegExp): number => [...text.matchAll(pattern)].reduce((sum, m) => sum + Number(m[1]), 0);
  const seen: Record<string, number> = { closed: 0, open: 0, refused: 0, better: 0, worse: 0, no_change: 0, cannot_conclude: 0, undone: 0, rescored: 0, flaky: 0, alongside: 0, unequal: 0, unequal_flaky: 0, undone_worse: 0 };
  const hit = (what: string): void => {
    seen[what] = (seen[what] ?? 0) + 1;
  };
  const wrong: unknown[] = [];
  // Each way beside a case that did not change, at one dataset_version, across two and scored more strictly; then up to six
  // ways at a time; then enough cases fixed or broken to conclude, beside up to two ways that may undo it.
  type Pair = [list: Way[], version: number, scoring?: "stricter" | "looser" | undefined];
  const still = ways.filter(({ was, is, how }) => was === is && how !== "edited");
  const losing = ways.filter(({ was, is }) => (was === "PPP" && is !== "PPP") || (is === "PPP" && was !== "PPP"));
  const many = (was: string, is: string, n: number): Way[] => Array.from({ length: n }, () => ({ kind: "b", was, is, how: "same" }));
  const pairs: Pair[] = [...ways.flatMap((way): Pair[] => [[[way, steady], 1], [[way, steady], 2], [[way, steady], 1, "stricter"]]),
    ...Array.from({ length: 300 }, (_, i): Pair => [[pick(ways), pick(still), ...Array.from({ length: i % 5 }, () => pick(ways))], 1 + (i % 3 === 0 ? 1 : 0),
      i % 4 === 1 ? pick(["stricter", "looser"] as const) : undefined]),
    ...Array.from({ length: 300 }, (_, i): Pair => [[...(i % 2 === 0 ? many("FFF", "PPP", i % 8 < 6 ? 4 : 6) : many("PPP", "FFF", i % 8 < 6 ? 4 : 6)),
      ...Array.from({ length: i % 5 === 0 ? 0 : 1 + (i % 2) }, () => pick(i % 4 > 1 ? losing : ways))], 1 + (i % 3 === 0 ? 1 : 0), i % 7 === 2 ? "stricter" : undefined])];
  for (const [i, [list, version, scoring]] of pairs.entries()) {
    const a = made(scoring === "stricter" ? unread : real, join(state, `p${i}`, BEFORE), BEFORE, list, false, 1, 3);
    const b = made(scoring === "looser" ? unread : real, join(state, `p${i}`, AFTER), AFTER, list, true, version, i % 11 === 0 ? 1 : 3);
    const [theirs, mine] = [read(join(a, "results.json")), read(join(b, "results.json"))];
    let baseline: ReturnType<typeof loadBaselines>;
    try {
      baseline = loadBaselines([a], mine, false, b, refuse);
    } catch (e) {
      expect(String(e)).toContain("no gating case is unchanged with a pass or fail there");
      hit("refused"); // compare refuses it in the same call
      continue;
    }
    const [reasons, facts] = evaluate(mine, float(1), false, baseline);
    const why = reasons.filter((r) => !r.startsWith("no case was scored"));
    const [x, y] = [side(a, theirs, BEFORE), side(b, mine, AFTER)];
    const g = compareCases(x, y, baseline, false, new Set());
    const { text, verdict, broken } = conclude(g, x, y);
    hit(why.length > 0 ? "closed" : "open");
    hit(verdict);
    if (text.includes("undoes it")) hit("undone");
    if (g.rescored.length > 0) hit("rescored");
    if (g.flaky.length > 0) hit("flaky");
    if (/that (?:passed now had no result before|failed before and passed now)/.test(text)) hit("undone_worse");
    if (x.k !== y.k) hit(g.flaky.length > 0 ? "unequal_flaky" : "unequal");
    const problems: string[] = [];
    const check = (ok: boolean, what: string): void => {
      if (!ok) problems.push(what);
    };

    // The lists hold every case once, and the line is about them.
    const canaries = list.filter(({ kind }) => kind === "n").length;
    const groups = [g.broken, g.fixed, g.flaky, g.unchanged, g.rescored, g.lost, g.gained, g.neither, g.notCompared, g.added, g.gone];
    check(groups.reduce((sum, group) => sum + group.length, 0) + canaries === list.length && g.canaries.length === canaries, "the lists do not add up");
    check((verdict === "no_change") === text.startsWith("No change"), "the verdict is not the line's");
    // In one run alone, and passing there.
    const alongside = g.added.filter((f) => f.verdicts[1] === "pass").length + g.gone.filter((f) => f.verdicts[0] === "pass").length;
    const steadyOnly = g.unchanged.length > 0 && g.unchanged.length + alongside === list.length - canaries;
    if (verdict === "no_change") check(steadyOnly, "no change over a case that is not unchanged");
    if (verdict === "no_change" && alongside > 0) hit("alongside");
    const unequal = text.includes("more tries find more failures");
    check(unequal === (x.k !== y.k), "the tries differ, and the line does not say so");
    if (!unequal && steadyOnly) check(verdict === "no_change", "nothing got worse or better, and the line does not say no change");
    const alone = number(text, /(\d+) (?:more )?cases? fails? now/g) + number(text, /(\d+) that passed before and failed now/g);
    const lost = number(text, /(\d+) (?:more )?that passed before got no result now/g);
    const back_ = number(text, /(\d+) that passed now had no result before/g) + number(text, /(\d+) that failed before and passed now/g);
    const rest = back_ + number(text, /(\d+) cases? (?:is|are) not compared/g) + number(text, /(\d+) new cases? pass/g) +
      number(text, /(\d+) cases? that passed before (?:is|are) not in this run/g);
    check(alone + lost + rest === g.lost.length + g.gained.length + g.neither.length + g.notCompared.length + g.added.length + g.gone.length, "a case left out is not said, or twice");
    const still_ = number(text, /(\d+) still fails?\b/g);
    check(still_ === g.flaky.length, "a case whose tries moved is not said");
    const strictly = (groups_: (typeof g.broken)[]): number => groups_.flat().filter((f) => f.strict.length > 0).length;
    const rescored = number(text, /(\d+) (?:more )?(?:is|are) scored another way now/g);
    check(rescored === strictly([g.rescored]), "stricter scoring is not said");
    check(number(text, /(\d+) of the cases that moved (?:is|are) scored another way now/g) + number(text, /(\d+) broken cases? (?:is|are) scored more strictly now/g) ===
      strictly([g.broken, g.fixed, g.flaky]), "stricter scoring of a case that moved is not said, or twice");
    // Every case that is not unchanged once, whatever the sentences are.
    const [up, down] = [/(\d+) fixed(?: and|,) \d+ broken/g, /\d+ fixed(?: and|,) (\d+) broken/g];
    const moves = number(text, up) + number(text, down) + number(text, /(\d+) cases? went from fail to pass/g) + number(text, /(\d+) from pass to fail/g) +
      number(text, /(\d+) (?:more )?(?:is|are) broken:/g) + number(text, /(\d+) (?:more )?(?:is|are) fixed in part:/g);
    check(moves === g.broken.length + g.fixed.length, "a fixed or broken case is not said, or twice");
    check(moves + still_ + rescored + alone + lost + rest === list.length - canaries - g.unchanged.length, "the line's counts do not add up to the cases");

    // gate --baseline: whatever closes it is counted.
    const found = facts.get("baseline") as Dict;
    const count = (...keys: string[]): number => keys.reduce((n, key) => n + (found.get(key) as JsonValue[]).length, 0);
    const across = found.get("across_versions") as Dict | undefined;
    const failing = count("regressions", "flaky_worse", "new_layer_failures", "no_baseline_verdict") +
      (across === undefined ? 0 : listOf(across, "not_compared_failures").length);
    const counted = number(text, /Listed below: \d+ fixed, (\d+) broken/g) || broken + number(text, /(\d+) (?:more )?(?:is|are) broken:/g);
    check(why.length === 0 || verdict !== "no_change", "no change where the gate closes");
    check(counted === g.broken.length && counted + alone >= failing && lost >= count("lost_verdicts"), "what closes the gate is not counted");

    // stats: the whole runs at one dataset_version, the unchanged cases across two (comparison.json); canaries aside.
    const ofRow = (doc: Dict, id: string): string | null => {
      const said = listOf(doc, "cases").find((r) => r.get("case_id") === id)?.get("verdict");
      return said === "pass" || said === "fail" ? said : null;
    };
    const left = new Set(version === 1 ? [] : g.notCompared.map(([id]) => id));
    const paired = list.flatMap((way, at_) => (way.kind === "n" || left.has(`c-${at_}`) ? [] : [[way, [ofRow(theirs, `c-${at_}`), ofRow(mine, `c-${at_}`)] as Row] as const]));
    const rows = paired.map(([, row_]) => row_);
    const wayOf = new Map(paired.map(([way, row_]) => [row_, way]));
    if (verdict === "better") check(keeps(rows, (row_) => wayOf.get(row_)?.is !== ""), "better where stats does not keep");
    if (verdict === "worse") {
      const back = rows.map((row_): Row => [row_[1], row_[0]]);
      check(keeps(back, (row_) => wayOf.get(rows[back.indexOf(row_)] as Row)?.was !== ""), "worse where stats does not keep the other way round");
    }
    if (problems.length > 0) wrong.push([problems, list, version, scoring, why, text]);
  }
  expect(wrong).toEqual([]);
  // The generator reaches every answer, often.
  const least = { closed: 300, open: 200, refused: 1, better: 50, worse: 30, no_change: 15, cannot_conclude: 300, undone: 15, rescored: 50, flaky: 50, alongside: 5,
    unequal: 50, unequal_flaky: 5, undone_worse: 5 };
  expect(Object.entries(least).filter(([key, n]) => (seen[key] as number) < n).map(([key]) => [key, seen])).toEqual([]);
}, 60_000);
