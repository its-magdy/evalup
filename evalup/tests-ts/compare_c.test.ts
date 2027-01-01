// #317: the first line of `evalup compare` against what closes `evalup gate --baseline` on the same pair. A skill quotes
// that line alone, so it must never read "No change" over a case the gate closes on. Real runs, as in compare.test.ts;
// the last test cuts hundreds of pairs out of two of them and asks gate's and compare's own functions.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type JsonValue, type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { float } from "../scripts/_pynum.ts";
import { sealedIdHash } from "../scripts/_unchanged.ts";
import { compareCases, conclude, side } from "../scripts/compare.ts";
import { evaluate, loadBaselines } from "../scripts/gate.ts";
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
    const infra = await closing({ "c-u": "III", ...fine }, { "c-u": "FFF", ...fine });
    expect(infra.got.first).toBe("Cannot conclude: all 2 compared cases got the same result as before, but 1 case fails now and has no earlier result to compare.");
    expect([at(infra.got.doc, "broken"), ids(infra.got.doc, "gained_result"), at(infra.got.doc, "conclusion", "failing_not_compared")]).toEqual([[], ["c-u"], 1]);
    const added = await closing({ "c-u": "III", ...fine }, { "c-u": "FFF", "c-new": "FFF", ...fine });
    expect(added.got.first).toEndWith("but 2 cases fail now and have no earlier result to compare.");
    for (const version of [1, 2]) {
      const edited = await closing({ "c-e": "PPP", ...fine }, { "c-e": "FFF", ...fine }, {}, { version, cases: { "c-e": { expect: { answer: { must_contain: ["okay"] } } } } });
      expect(edited.got.first).toBe("Cannot conclude: all 2 compared cases got the same result as before, but 1 case fails now and is not the same question " +
        "as before. Left out: 1 case that is not the same question in both runs.");
      expect(at(edited.got.doc, "broken")).toEqual([]);
    }
  });

  test("a case that lost its result is counted, also one that had it in some tries alone, or was edited since", async () => {
    for (const [was, edit] of [["PPP", {}], ["PIP", {}], ["PPP", { input: { messages: [{ role: "user", content: "q c-l again" }] } }]] as const) {
      const { got, facts } = await closing({ "c-l": was, ...fine }, { "c-l": "UUU", ...fine }, {}, { cases: { "c-l": edit } });
      expect(at(facts, "lost_verdicts")).toHaveLength(1);
      expect(got.first).toStartWith("Cannot conclude: all 2 compared cases got the same result as before, but 1 that passed before got no result now.");
      expect(at(got.doc, "conclusion", "passed_before_no_result_now")).toBe(1);
      if (was === "PIP") expect(got.text).toContain("1 with a result before and none now: c-l (infra_error -> unscored, but 2 of 2 tries passed before)");
    }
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
    expect(got.first).toContain("but 1 case fails now and is not the same question as before.");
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

test("over generated pairs, whatever closes gate --baseline is counted on the first line, which is then never No change", async () => {
  const tries: Record<string, readonly string[]> = { b: ["", "PPP", "FFF", "RRR", "PFP", "RPR", "III", "PIP"], a: ["PPP", "PIP", "UUU", "FFF"] };
  const ways: Way[] = [];
  const letters: Record<string, string> = {};
  const cases: Record<string, Record<string, unknown>> = {};
  for (const [kind, patterns] of Object.entries(tries)) {
    for (const was of patterns) {
      if (was !== "") [letters[`c-${kind}-${was}`], cases[`c-${kind}-${was}`]] = [was, kind === "b" ? both : answerOnly];
      for (const is of patterns) for (const how of ["same", "edited", "note"] as const) if (was + is !== "") ways.push({ kind, was, is, how });
    }
  }
  const state = fresh();
  const real = await ran(state, letters, { ...routed, cases });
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
  const seen = { closed: 0, open: 0, noChange: 0, refused: 0 };
  const wrong: unknown[] = [];
  // Each way beside a case that did not change, at one dataset_version and across two; then up to six ways at a time.
  const quiet = ways.filter(({ was, is, how }) => was === is && how !== "edited");
  const pairs: [Way[], number][] = [...ways.flatMap((way): [Way[], number][] => [[[way, steady], 1], [[way, steady], 2]]),
    ...Array.from({ length: 300 }, (_, i): [Way[], number] => [[pick(ways), pick(quiet), ...Array.from({ length: i % 5 }, () => pick(ways))], 1 + (i % 3 === 0 ? 1 : 0)])];
  for (const [i, [list, version]] of pairs.entries()) {
    const a = made(real, join(state, `p${i}`, BEFORE), BEFORE, list, false, 1, 3);
    const b = made(real, join(state, `p${i}`, AFTER), AFTER, list, true, version, i % 7 === 0 ? 1 : 3);
    const [theirs, mine] = [read(join(a, "results.json")), read(join(b, "results.json"))];
    let baseline: ReturnType<typeof loadBaselines>;
    try {
      baseline = loadBaselines([a], mine, false, b, refuse);
    } catch (e) {
      expect(String(e)).toContain("no gating case is unchanged with a pass or fail there");
      seen.refused += 1; // compare refuses it in the same call
      continue;
    }
    const [reasons, facts] = evaluate(mine, float(1), false, baseline);
    const why = reasons.filter((r) => !r.startsWith("no case was scored"));
    const [x, y] = [side(a, theirs, BEFORE), side(b, mine, AFTER)];
    const g = compareCases(x, y, baseline, false, new Set());
    const { text, verdict, broken } = conclude(g, x, y);
    seen[why.length > 0 ? "closed" : "open"] += 1;
    if (verdict === "no_change") seen.noChange += 1;
    const found = facts.get("baseline") as Dict;
    const count = (...keys: string[]): number => keys.reduce((n, key) => n + (found.get(key) as JsonValue[]).length, 0);
    const across = found.get("across_versions") as Dict | undefined;
    const failing = count("regressions", "flaky_worse", "new_layer_failures", "no_baseline_verdict") +
      (across === undefined ? 0 : listOf(across, "not_compared_failures").length);
    const listed = number(text, /Listed below: \d+ fixed, (\d+) broken/g);
    const counted = (listed || broken + number(text, /(\d+) (?:more )?(?:is|are) broken:/g));
    const alone = number(text, /(\d+) cases? fails? now/g);
    const lost = number(text, /(\d+) that passed before got no result now/g);
    if ((why.length > 0 && (verdict === "no_change" || text.includes("No change"))) || counted !== g.broken.length ||
      counted + alone < failing || lost < count("lost_verdicts")) wrong.push([list, version, why, text]);
  }
  expect(wrong).toEqual([]);
  // The generator reaches both answers, often.
  expect([seen.closed > 200, seen.open > 100, seen.noChange > 30, seen.refused > 0, seen]).toEqual([true, true, true, true, seen]);
}, 60_000);
