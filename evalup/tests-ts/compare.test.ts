// #317: `evalup compare RUN [BEFORE]`, "did my edit help?": that it says what gate and stats say on the same pairs, and
// what it says. What it refuses, leaves out and must not show is in compare_b.test.ts; the runs are real
// (support/compare_runs.ts).
import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { JsonValue } from "../scripts/_pyjson.ts";
import { AFTER, LATER, SMOKE, compare, compareRuns, fresh, gate, gateBroken, ids, ran, row, stats, turns } from "./support/compare_runs.ts";
import { at } from "./twins.ts";

compareRuns();

describe("the same answer as gate and stats", () => {
  // Every way a case can move at k = 3.
  const B = { "c-same": "PPP", "c-broke": "PPP", "c-part": "PPP", "c-fixed": "FFF", "c-steady": "FPF", "c-still": "FFF",
    "c-rose": "FFF", "c-fell": "PPF", "c-lost": "PPP", "c-got": "III", "c-shaky": "PIP", "c-note": "PPP" };
  const A = { "c-same": "PPP", "c-broke": "FFF", "c-part": "PFP", "c-fixed": "PPP", "c-steady": "PPP", "c-still": "FFF",
    "c-rose": "FPF", "c-fell": "FFF", "c-lost": "III", "c-got": "PPP", "c-shaky": "FFF", "c-note": "FFF" };
  const notGating = { cases: { "c-note": { gating: false } } };
  let [before, after] = ["", ""];
  beforeAll(async () => {
    const state = fresh();
    [before, after] = await Promise.all([ran(state, B, notGating), ran(state, A, { ...notGating, id: AFTER })]);
  });

  test("a case gate calls a regression is broken, both ways round", async () => {
    for (const [now, then] of [[after, before], [before, after]] as const) {
      const [got, closed] = await Promise.all([compare(now, then), gate(now, then)]);
      expect(got.rc).toBe(0);
      const gating = (at(got.doc, "broken") as JsonValue[]).filter((x) => at(x, "gating") === true).map((x) => at(x, "case_id") as string);
      expect(gating.sort()).toEqual(gateBroken(closed.doc));
    }
  });

  test("each case is in the one list that says what happened to it", async () => {
    const { doc, text } = await compare(after, before);
    expect(ids(doc, "broken")).toEqual(["c-broke", "c-part", "c-shaky", "c-note"]);
    expect(ids(doc, "fixed")).toEqual(["c-fixed", "c-steady"]);
    expect(ids(doc, "unchanged")).toEqual(["c-same", "c-still"]);
    expect(ids(doc, "flaky_no_clear_change")).toEqual(["c-rose", "c-fell"]);
    expect([ids(doc, "lost_result"), ids(doc, "gained_result")]).toEqual([["c-lost"], ["c-got"]]);
    expect(text).toContain("2 fixed, 4 broken, 2 unchanged (1 passing, 1 failing)");
    expect(text).toContain("c-broke: 3 of 3 -> 0 of 3 (fails answer)");
    // A move that the same tries could have made by chance says so; it is never a plain fix.
    expect(text).toContain("c-part: 3 of 3 -> 2 of 3 (fails answer; flaky, so this may be chance)");
    expect(text).toContain("c-steady: 1 of 3 -> 3 of 3 (failed answer; flaky, so this may be chance)");
    expect(text).toContain("c-shaky: 2 of 2 -> 0 of 3 (fails answer; no result before (infra_error), from the tries that had one)");
    expect(text).toContain("c-note: 3 of 3 -> 0 of 3 (fails answer; not gating)");
    expect(text).toContain("1 with a result before and none now: c-lost (pass -> infra_error)");
    expect(text).toContain("1 with a result now and none before: c-got (infra_error -> pass)");
  });

  test("fixed is broken read the other way", async () => {
    const [one, other] = await Promise.all([compare(after, before), compare(before, after)]);
    expect(ids(other.doc, "fixed").sort()).toEqual(ids(one.doc, "broken").filter((id) => id !== "c-shaky").sort()); // no result there
    expect(ids(other.doc, "broken").sort()).toEqual(ids(one.doc, "fixed").sort());
    expect(ids(other.doc, "flaky_no_clear_change").sort()).toEqual(ids(one.doc, "flaky_no_clear_change").sort());
    // The run named first is the one asked about: this one is the older.
    expect([at(one.doc, "before_is_newer"), at(other.doc, "before_is_newer")]).toEqual([false, true]);
    expect(other.text).toContain(`before: ${AFTER}`);
    expect(other.text).toContain(`the run called "before" is the newer of the two`);
  });

  test("the sentence counts the pairs stats counts, and keeps only what stats keeps", async () => {
    for (const [now, then] of [[after, before], [before, after]] as const) {
      const [got, said] = await Promise.all([compare(now, then), stats(then, now)]);
      expect([at(got.doc, "conclusion", "compared"), at(got.doc, "conclusion", "fail_to_pass"), at(got.doc, "conclusion", "pass_to_fail")])
        .toEqual([at(said, "n"), at(said, "fixed_by_candidate"), at(said, "broken_by_candidate")]);
      expect(at(got.doc, "conclusion", "verdict") === "better").toBe(at(said, "keep") === true);
      expect(got.first).toStartWith("Cannot conclude: ");
    }
  });

  test("a flaky case that fails more than chance explains is broken, and its mirror is fixed, as gate has it", async () => {
    const state = fresh();
    const many = await ran(state, { "c-worse": "PPPPPPPPPF", "c-chance": "PPPPPPPPFF" });
    const few = await ran(state, { "c-worse": "FFFFFFFFFF", "c-chance": "PPPPPPPFFF" }, { id: AFTER });
    const [got, back, closed] = await Promise.all([compare(few, many), compare(many, few), gate(few, many)]);
    expect([ids(got.doc, "broken"), gateBroken(closed.doc)]).toEqual([["c-worse"], ["c-worse"]]);
    expect([ids(got.doc, "flaky_no_clear_change"), ids(back.doc, "flaky_no_clear_change")]).toEqual([["c-chance"], ["c-chance"]]);
    expect(got.text).toContain("c-worse: 9 of 10 -> 0 of 10 (fails answer; flaky, but more than chance explains, p = 0.0001)");
    expect(ids(back.doc, "fixed")).toEqual(["c-worse"]);
    // No case's own result changed, and the sentence is about those: it must not read as if nothing moved.
    expect(got.first).toBe("Cannot conclude: of 2 compared cases none went between pass and fail. 1 is broken: fewer of its tries pass than before. " +
      "1 still fails and passes fewer of its tries (8 of 10 -> 7 of 10), which can be chance.");
    expect(back.first).toContain(" 1 is fixed in part: more of its tries pass than before, not all.");
  });
});

describe("what it says", () => {
  const all = (n: number, letters: string): Record<string, string> =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`c-${String(i + 1).padStart(2, "0")}`, letters]));

  test("enough cases fixed and none broken is better, and the same runs the other way round are worse, as stats has it", async () => {
    const state = fresh();
    const [then, now] = await Promise.all([ran(state, all(4, "F")), ran(state, all(4, "P"), { id: AFTER })]);
    const [up, down] = await Promise.all([compare(now, then), compare(then, now)]);
    expect(up.first).toBe("Better: 4 fixed and 0 broken of 4 compared cases, more than chance explains (probability 0.969, 0.95 needed). " +
      "How much two runs of the same app differ was not measured.");
    expect(down.first).toStartWith("Worse: 0 fixed and 4 broken of 4 compared cases, more than chance explains (probability 0.969, ");
    expect([at(await stats(then, now), "keep"), at(await stats(now, then), "keep")]).toEqual([true, false]);
    expect(at(up.doc, "conclusion", "probability")).toBe(at(await stats(then, now), "p_candidate_better"));
  });

  test("one case fewer is chance, and is never called better", async () => {
    const state = fresh();
    const [then, now] = await Promise.all([ran(state, { ...all(3, "F"), "c-z": "P" }), ran(state, { ...all(3, "P"), "c-z": "P" }, { id: AFTER })]);
    const [got, back] = await Promise.all([compare(now, then), compare(then, now)]);
    expect(got.first).toBe("Cannot conclude: 3 fixed and 0 broken of 4 compared cases, which can be chance. With none broken it takes 4 fixed.");
    expect(back.first).toContain("With none fixed it takes 4 broken");
    expect(at(await stats(then, now), "keep")).toBe(false);
    // With one broken, as many more as stats needs, or too few cases for any number.
    const mixed = await ran(fresh(), { ...all(3, "P"), "c-04": "F", "c-z": "P", ...Object.fromEntries(["a", "b", "c"].map((x) => [`c-${x}`, "P"])) }, { id: LATER });
    const wide = await ran(fresh(), { ...all(3, "F"), "c-04": "P", "c-z": "P", ...Object.fromEntries(["a", "b", "c"].map((x) => [`c-${x}`, "P"])) });
    expect((await compare(mixed, wide)).first).toBe("Cannot conclude: 3 fixed and 1 broken of 8 compared cases, which can be chance. With 1 broken it takes 6 fixed.");
    expect(got.text).toContain("c-01: 0 of 1 -> 1 of 1 (failed answer; one try, so this may be chance)");
  });

  test("too few cases to ever show anything says so; no change says no change", async () => {
    const state = fresh();
    const [then, now] = await Promise.all([ran(state, all(2, "F")), ran(state, all(2, "P"), { id: AFTER })]);
    expect((await compare(now, then)).first).toBe("Cannot conclude: 2 fixed and 0 broken of 2 compared cases, which can be chance. 2 cases are too few " +
      "to show anything: it takes at least 4 fixed and none broken.");
    const same = await ran(state, all(2, "F"), { id: LATER });
    const got = await compare(same, then);
    expect([got.rc, got.first]).toEqual([0, "No change: all 2 compared cases got the same result as before."]);
  });

  test("cases that lost their result can have been broken: they withdraw a better, and are on the first line", async () => {
    const state = fresh();
    const then = await ran(state, { ...all(4, "F"), "c-x": "P" });
    const now = await ran(state, { ...all(4, "P"), "c-x": "I" }, { id: AFTER });
    const got = await compare(now, then);
    expect(got.first).toBe("Cannot conclude: 4 fixed and 0 broken of 4 compared cases, but 1 that passed before got no result now, and counting it " +
      "the other way undoes it.");
    expect(at(await stats(then, now), "lost_passes", "keep_withdrawn")).toBe(true);
    // The same reading the other way round: one that gained its result may be one the older run would have passed.
    expect((await compare(then, now)).first).toContain("but 1 that passed now had no result before, and counting it the other way undoes it");
    const calm = await compare(await ran(state, { ...all(4, "F"), "c-x": "I" }, { id: LATER }), then);
    expect(calm.first).toBe("Cannot conclude: all 4 compared cases got the same result as before, but 1 that passed before got no result now.");
  });

  test("one try against three concludes nothing, lists what moved, and says what to run", async () => {
    const state = fresh();
    const then = await ran(state, all(5, "FFF"));
    const now = await ran(state, all(5, "P"), { id: SMOKE });
    const got = await compare(now, then);
    expect([got.rc, got.first]).toEqual([0, "Cannot conclude: this run tried each case once, the run before 3 times, and more tries find more failures. " +
      "Listed below: 5 fixed, 0 broken. Run the app again with /evalup:run --regression --k 3 (without Claude: the script under \"Without Claude (CI)\" in " +
      "evalup's README, its make-plan with --mode regression --k 3), then compare that run."]);
    expect(got.text).toContain("FIXED (5), tries passed before -> now:");
    expect(got.text).toContain("c-01: 0 of 3 -> 1 of 1 (failed answer; one try, so this may be chance)");
    const back = await compare(then, now);
    expect(back.first).toContain("Compare with a run of the app from before the edit made with /evalup:run --regression --k 3 (without Claude: the script under \"Without Claude (CI)\"");
    expect(ids(back.doc, "broken")).toHaveLength(5);
    // gate takes the same pair, and names the same cases.
    expect(gateBroken((await gate(then, now)).doc)).toEqual(ids(back.doc, "broken"));
    for (const { first } of [got, back]) expect(first).not.toMatch(/better|worse|improved/i);
  });

  test("both answers, from the try that shows the change, and a long list is cut in the text alone", async () => {
    const state = fresh();
    const then = await ran(state, { ...all(12, "PP"), "c-mix": "FP" });
    const now = await ran(state, { ...all(12, "PF"), "c-mix": "PP" }, { id: AFTER });
    const got = await compare(now, then);
    expect(got.text).toContain('c-01: 2 of 2 -> 1 of 2 (fails answer; flaky, so this may be chance)\n    before: "ok, try 1"\n    now: "sorry, try 2"');
    expect(got.text).toContain('c-mix: 1 of 2 -> 2 of 2 (failed answer; flaky, so this may be chance)\n    before: "sorry, try 1"\n    now: "ok, try 1"');
    expect([got.text.match(/^ {2}c-\d\d: /gm)?.length, got.text.includes("  and 2 more (--json lists all)")]).toEqual([10, true]);
    expect(ids(got.doc, "broken")).toHaveLength(12);
    // A passing try of a case that failed is in repeats/, not in the case's own answer.txt.
    const back = await compare(then, now);
    expect(at(row(back.doc, "fixed", "c-01"), "answers", "before", "path")).toBe(join(now, "cases", "c-01", "answer.txt"));
    expect(at(row(back.doc, "broken", "c-mix"), "answers", "before", "text")).toBe("ok, try 1");
    const other = fresh();
    const mixed = await ran(other, { "c-w": "PPPPPPPPPF" });
    const bad = await compare(await ran(other, { "c-w": "FFFFFFFFFF" }, { id: AFTER }), mixed);
    expect(["text", "turn"].map((key) => at(row(bad.doc, "broken", "c-w"), "answers", "before", key))).toEqual(["ok, try 1", null]);
    expect(String(at(row(bad.doc, "broken", "c-w"), "answers", "before", "path"))).toEndWith("cases/c-w/repeats/1/response.json");
  });

  test("a conversation shows the turn that decided it", async () => {
    const state = fresh();
    const how = { cases: { "c-talk": turns("c-talk") },
      invocation: { conversation: { style: "client-id" } } };
    const then = await ran(state, { "c-talk": "PP" }, how);
    const now = await ran(state, { "c-talk": "PF" }, { ...how, id: AFTER });
    const got = await compare(now, then);
    expect(got.text).toContain('c-talk: 2 of 2 -> 1 of 2 (fails t2.answer; flaky, so this may be chance)\n    before (turn 2): "ok, try 1"\n    now (turn 2): "sorry, try 2"');
  });
});
