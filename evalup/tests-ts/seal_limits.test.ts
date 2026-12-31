// The holdout's limits (#319): a seal is its own sealed cases, it has five looks and no sixth, only a seal with a third of
// its cases never looked at gets new ones, and a training edit leaves a seal whole. Every step here is a real command
// through bin/evalup on a state of real case files, and nobody is left without a printed way on.
import { beforeEach, describe, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOOKS_PER_SEAL, contentSha256Of, earnsFreshLooks, freshNeeded, howToRenew, scoredSha256Of } from "../scripts/_seal.ts";
import { type JsonValue, type PyDict, dumps, isDict, loads } from "../scripts/_pyjson.ts";
import { readText } from "../scripts/_pystr.ts";
import { assertEqual, assertFalse, assertIn, assertNotIn, assertTrue, subTests } from "./support/assert.ts";
import { ROOT, run } from "./support/proc.ts";
import { makeAdapter, makeCase, pd, runnerFixture } from "./support/runner.ts";
import { at } from "./twins.ts";

type Dict = PyDict<unknown>;
const EVALUP = join(ROOT, "bin", "evalup");

test("a third of the seal earns new looks, one short of it does not, and the number asked for is enough", () => {
  const table: [number, number, boolean][] = [[0, 0, false], [0, 6, false], [1, 6, false], [2, 6, true], [22, 69, false], [23, 69, true],
    [24, 69, true], [32, 45, true], [2, 47, false], [1, 1, true]];
  for (const [fresh, total, earns] of table) assertEqual(earnsFreshLooks(fresh, total), earns, `${fresh} of ${total}`);
  for (let total = 1; total < 60; total++) {
    for (let fresh = 0; fresh <= total; fresh++) {
      const add = freshNeeded(fresh, total);
      assertTrue(earnsFreshLooks(fresh + add, total + add));
      if (add > 0) assertFalse(earnsFreshLooks(fresh + add - 1, total + add - 1));
    }
  }
});

test("bookkeeping does not make a case new, what it asks or checks does", () => {
  const case_ = makeCase("h-1", { split: ["holdout"] });
  const same = [{ id: "h-2" }, { notes: "n" }, { review: { status: "accepted" } }, { difficulty: "hard" }, { covers: ["x"] }, { gating: false },
    { dataset_version_added: 4 }];
  for (const kw of same) assertEqual(scoredSha256Of(makeCase("h-1", { split: ["holdout"], ...kw })), scoredSha256Of(case_), dumps(pd(kw)));
  for (const kw of [{ input: { messages: [] } }, { expect: { http: { status: 200 } } }, { identity: "a" }, { a_new_field: 1 }]) {
    assertFalse(scoredSha256Of(makeCase("h-1", { split: ["holdout"], ...kw })) === scoredSha256Of(case_), dumps(pd(kw)));
  }
});

describe("SealLimits", () => {
  let fixed = false;
  const fx = runnerFixture((_path, body) => {
    const asked = isDict(body) ? String(at(body, "message")) : ""; // the health check has none
    return [200, pd({ message: fixed || !asked.includes("bad") ? "ok" : "no" }), {}];
  });
  const file = (...parts: string[]): string => join(fx.state, ...parts);
  const ledger = (): string => file("datasets", "holdout-looks.jsonl");
  const lines = (): number => (existsSync(ledger()) ? readText(ledger()).split("\n").filter(Boolean).length : 0);
  const stats = (id: string): string => file("reports", id, "verdicts_for_stats.jsonl");
  const id = (n: number): string => `holdout-20261201T${String(n).padStart(2, "0")}0000Z`;
  let printed = "";
  let version = 1;

  const evalup = async (...argv: string[]): Promise<[number, JsonValue]> => {
    const proc = await run([EVALUP, ...argv], { env: { EVAL_USER_ID: "1" }, timeoutS: 60 });
    printed += proc.stdout + proc.stderr;
    return [proc.code, /^\s*\{/.test(proc.stdout) ? loads(proc.stdout) : proc.stdout + proc.stderr];
  };
  const ok = async (...argv: string[]): Promise<JsonValue> => {
    const [rc, out] = await evalup(...argv);
    assertEqual(rc, 0, `${argv.join(" ")}: ${typeof out === "string" ? out : dumps(out)}`);
    return out;
  };
  const refused = async (says: string, ...argv: string[]): Promise<string> => {
    const [rc, out] = await evalup(...argv);
    assertEqual(rc, 2, `${argv.join(" ")}: ${typeof out === "string" ? out : dumps(out)}`);
    const error = at(out, "error") as string;
    assertIn(says, error);
    return error;
  };

  const put = (caseId: string, split: string, says: string, kw: Record<string, unknown> = {}): void =>
    writeFileSync(file("datasets", "cases", `${caseId}.yaml`), dumps(makeCase(caseId, { split: [split], gating: false,
      input: { messages: [{ role: "user", content: says }] }, ...kw })));
  const seal = (from: number, to: number): void => {
    for (let n = from; n <= to; n++) put(`h-sealed${n}`, "holdout", `bad ${n}`);
  };
  const bump = (): void => writeFileSync(file("datasets", "dataset.yaml"), `schema_version: 1\ndataset_version: ${++version}\n`);
  /** The plan of a run of the suite as it is now. */
  const planned = async (runId: string, ...argv: string[]): Promise<string[]> => {
    await ok("convert-suite", fx.state, "-o", file("work", "converted.json"), "--split-dir", file("work"));
    const plan = file("work", `plan-${runId}.json`);
    await ok("make-plan", file("work", "converted.json"), "--state-dir", fx.state, "--mode", runId.split("-")[0] as string, "--k", "1",
      "--run-id", runId, "-o", plan, ...argv);
    return ["run-cases", "--plan", plan, "--out", file("reports", runId)];
  };
  const look = async (n: number, ...argv: string[]): Promise<void> => {
    await ok(...await planned(id(n)), ...argv);
  };
  const record = async (command: string, n: number): Promise<JsonValue> => ok("seal-record", command, file("reports", id(n)));
  const archive = ["seal-record", "archive"];
  /** A noise pair, from run `n` on, recorded. */
  const pair = async (n: number): Promise<void> => {
    for (const m of [n, n + 1]) {
      await look(m);
      await record("noise", m);
    }
  };
  /** Candidate `name`'s look and its decision, against the pair begun at `n`. */
  const candidate = async (name: string, n: number, champion: number): Promise<JsonValue> => {
    const about = ["--state-dir", fx.state, "--app", fx.tmp, "--id", name];
    await ok("candidate", "begin", ...about, "prompt.md");
    appendFileSync(join(fx.tmp, "prompt.md"), `${name}\n`);
    await ok("candidate", "diff", ...about);
    fixed = true;
    await look(n, "--baseline-verdicts", stats(id(champion)));
    fixed = false;
    await record("candidate", n);
    const out = await ok("candidate", "gate", ...about, stats(id(champion)), stats(id(n)), "--noise-floor", stats(id(champion)),
      stats(id(champion + 1)));
    await ok("candidate", "revert", ...about);
    writeFileSync(file("candidates", name, "outcome.md"), "done\n");
    return out;
  };
  const step = async (...argv: string[]): Promise<JsonValue> => ok("optimize-plan", fx.state, ...argv);
  const reports = (): string[] => readdirSync(file("reports")).sort();

  beforeEach(() => {
    [fixed, printed, version] = [false, "", 0];
    for (const dir of ["datasets/cases", "work", "candidates"]) mkdirSync(file(dir), { recursive: true });
    writeFileSync(file("adapter.yaml"), dumps(makeAdapter(fx.app.baseUrl)));
    writeFileSync(file("profile.yaml"), "schema_version: 1\ncapability_matrix: { answer_quality: { enabled: true, judged: uncalibrated } }\n");
    writeFileSync(join(fx.tmp, "prompt.md"), "Be brief.\n");
    for (const n of [1, 2]) put(`c-train${n}`, "full", `hello ${n}`);
    seal(1, 6);
    bump();
  });
  /** No command printed a sealed case's id. A dry run and the runner's own plan do name them: neither is run here. */
  const noIdShown = (): void => assertNotIn("h-sealed", printed);

  test("a sixth look sends nothing and writes nothing; one the ledger names is still finished", async () => {
    for (let n = 1; n <= LOOKS_PER_SEAL; n++) await look(n);
    const [calls, before, had] = [fx.app.calls.length, readText(ledger()), reports()];
    const sixth = await planned(id(6));
    const error = await refused("this seal's 5 looks are spent (5 in ", ...sixth);
    assertIn("write and seal 3 more new case(s)", error);
    assertEqual([fx.app.calls.length, readText(ledger()), reports()], [calls, before, had]);
    await refused("looks are spent", ...sixth, "--not-before", `${new Date(Date.now() + 3_600_000).toISOString().slice(0, 19)}Z`);
    // The fifth, cut off: finished on its own look.
    const path = file("reports", id(5), "results.json");
    const doc = loads(readText(path)) as Dict;
    (doc.get("summary") as Dict).set("status", "running");
    writeFileSync(path, dumps(doc));
    rmSync(file("reports", id(5), "cases", "h-sealed6"), { recursive: true });
    await ok("run-cases", "--plan", file("work", `plan-${id(5)}.json`), "--out", file("reports", id(5)), "--resume");
    assertEqual(readText(ledger()), before);
    noIdShown();
    // One whose line never reached the ledger takes its look on resuming, so at five it may not.
    writeFileSync(ledger(), before.split("\n").slice(0, 4).join("\n") + "\n" + dumps(pd({ mode: "unseal", reason: "x" })) + "\n");
    await refused("looks are spent", "run-cases", "--plan", file("work", `plan-${id(5)}.json`), "--out", file("reports", id(5)), "--resume");
    // A dry run says so and still prices the run.
    const [rc, dry] = await evalup(...sixth, "--dry-run");
    assertEqual([rc, at(dry, "holdout_looks", "spent"), at(dry, "holdout_looks", "limit")], [0, 6, 5]);
    assertIn("looks are spent", at(dry, "holdout_looks", "refused"));
  }, 60_000);

  test("of three runs at four looks one starts", async () => {
    for (let n = 1; n <= 4; n++) await look(n);
    const plans = [await planned(id(5)), await planned(id(6)), await planned(id(7))];
    const done = await Promise.all(plans.map(async (argv) => (await evalup(...argv))[0]));
    assertEqual([...done].sort(), [0, 2, 2]);
    assertEqual([lines(), reports().length], [5, 5]);
  }, 60_000);

  test("a line added by hand without its newline is still one look", async () => {
    await look(1);
    appendFileSync(ledger(), '{"date": "2026-12-01", "mode": "unseal", "reason": "x"}');
    await look(2);
    assertEqual(lines(), 3);
    for (const line of readText(ledger()).split("\n").filter(Boolean)) loads(line);
  }, 60_000);

  test("a lost ledger, or another one, does not start the count again", async () => {
    for (let n = 1; n <= 3; n++) await look(n);
    renameSync(ledger(), file("datasets", "gone"));
    assertEqual(at(await step(), "seal", "looks_spent"), 3);
    await look(4);
    await look(5);
    await refused("5 looks are spent (2 in ", ...await planned(id(6)));
    await refused("and 5 holdout run(s) of the same sealed cases", ...await planned(id(6), "--holdout-ledger", "datasets/other.jsonl"));
  }, 60_000);

  test("training edits leave the pair, the record, the looks and the decision as they were", async () => {
    await pair(1);
    const edits: [string, () => void][] = [["edited", () => put("c-train1", "full", "another question")],
      ["added", () => put("c-train3", "full", "a new one")], ["deleted", () => rmSync(file("datasets", "cases", "c-train2.yaml"))]];
    for (const [, change] of edits) {
      change();
      bump();
      await refused("every sealed case was looked at already, so this is no new seal: its 2 of 5 looks stay spent", ...archive, fx.state);
    }
    const now = await step();
    assertEqual([at(now, "seal", "noise_runs"), at(now, "seal", "looks_spent"), at(now, "seal", "looks_needed"), at(now, "seal", "spent_for_nothing")],
      [[id(1), id(2)], 2, 1, []]);
    const gate = await candidate("c1", 3, 1);
    assertEqual([at(gate, "keep"), at(gate, "n"), at(gate, "fixed_by_candidate")], [true, 6, 6]);
    assertEqual(lines(), 3);
    noIdShown();
  }, 60_000);

  test("the looks come back for a third of new cases and for nothing less", async () => {
    await pair(1);
    const [was, seen] = [readText(ledger()), readText(file("reports", "holdout-seal.json"))];
    const cases: [string, () => void, string][] = [
      ["a new version alone", () => undefined, "every sealed case was looked at already"],
      ["a note", () => put("h-sealed1", "holdout", "bad 1", { notes: "said again", covers: ["x"] }), "every sealed case"],
      ["another id", () => {
        rmSync(file("datasets", "cases", "h-sealed1.yaml"));
        put("h-renamed1", "holdout", "bad 1");
      }, "every sealed case"],
      ["a sealed case taken out", () => rmSync(file("datasets", "cases", "h-sealed6.yaml")), "every sealed case"],
      ["one new", () => seal(7, 7), "only 1 of the 7 sealed cases were never looked at"],
      ["two new", () => seal(7, 8), "only 2 of the 8 sealed cases"],
    ];
    await subTests(([name]) => name, cases, async ([, change, says]) => {
      rmSync(file("datasets", "cases"), { recursive: true });
      mkdirSync(file("datasets", "cases"));
      seal(1, 6);
      change();
      bump();
      await refused(says, ...archive, fx.state);
      assertEqual([readText(ledger()), readText(file("reports", "holdout-seal.json"))], [was, seen]);
    });
    seal(7, 9); // 3 of 9
    bump();
    const out = await ok(...archive, fx.state);
    assertEqual([at(out, "archived"), lines(), existsSync(file("reports", "holdout-seal.json"))], [true, 0, false]);
    // Swapped out and back in, an old case is still an old one, by the archived ledger alone.
    await look(3);
    for (const name of reports()) if (name.startsWith("holdout-2026")) rmSync(file("reports", name), { recursive: true });
    for (const n of [7, 8, 9]) rmSync(file("datasets", "cases", `h-sealed${n}.yaml`));
    bump();
    await refused("every sealed case was looked at already", ...archive, fx.state, "--from-version", String(version - 1));
  }, 90_000);

  test("a run of an older evalup is told apart by the hashes it recorded", async () => {
    await look(1);
    const manifest = file("reports", id(1), "manifest.yaml");
    const older = (keep: string[]): void => {
      const doc = loads(readText(manifest)) as Dict;
      for (const c of doc.get("cases") as Dict[]) for (const key of ["scored_sha256", "content_sha256"]) if (!keep.includes(key)) c.delete(key);
      writeFileSync(manifest, dumps(doc));
      writeFileSync(ledger(), dumps(pd({ run_id: id(1), date: "2026-12-01", mode: "holdout", reason: "run" })) + "\n");
    };
    bump();
    for (const keep of [["content_sha256"], []]) {
      older(keep);
      assertEqual(at(await step(), "seal", "not_recorded"), [id(1)], "it is this seal's");
      await refused("every sealed case", ...archive, fx.state);
    }
    // Changed since under its old id: it cannot be shown to be new. New ids can.
    for (const n of [1, 2, 3]) put(`h-sealed${n}`, "holdout", `other ${n}`);
    await refused("every sealed case", ...archive, fx.state);
    assertEqual(at(await step(), "seal", "spent_for_nothing", 0, "why"), "it is of other sealed cases");
    seal(7, 9);
    await ok(...archive, fx.state);
    // No manifest and no hashes: the owner's word, and the note says it is that.
    writeFileSync(ledger(), dumps(pd({ run_id: id(1), mode: "holdout", reason: "run" })) + "\n");
    rmSync(file("reports", id(1)), { recursive: true });
    bump();
    await refused("--from-version", ...archive, fx.state);
    assertIn("was not checked", dumps(at(await ok(...archive, fx.state, "--from-version", String(version - 1)), "notes")));
  }, 60_000);

  test("a sealed case edited under the same version does not join the old pair", async () => {
    await pair(1);
    put("h-sealed1", "holdout", "changed");
    const argv = await planned(id(3));
    await refused("sealed cases: the baseline ran 6 and this run has 6", ...argv, "--baseline-verdicts", stats(id(1)));
    await ok(...argv);
    await refused("not recorded: its sealed cases are not the record's: ", "seal-record", "candidate", file("reports", id(3)));
    // Its own noise run starts the next record, and the candidates before it still count.
    const doc = loads(readText(file("reports", "holdout-seal.json"))) as Dict;
    doc.set("candidate_runs", ["holdout-x"]);
    writeFileSync(file("reports", "holdout-seal.json"), dumps(doc));
    const next = await record("noise", 3);
    assertEqual([at(next, "seal", "noise_runs"), at(next, "candidate_looks")], [[id(3)], 1]);
  }, 60_000);

  test("the pre-look fix is refused for a seal looked at before a training edit, its ledger lost", async () => {
    await look(1);
    rmSync(ledger());
    bump();
    await refused("or of the same sealed cases", "prelook-fix", fx.state, "--motivated-by", "c-train1", "--transformation",
      '{"statement": "s", "op": "replace_item", "path": "expect.answer.must_contain", "from": "ok", "to": "fine"}');
  }, 60_000);

  // Nobody is stuck: only what a refusal prints is followed, and the new seal keeps a candidate.
  /** `N more new case(s)` and the command a message names. */
  const follow = async (message: string, sealedNow: number): Promise<void> => {
    const add = Number(/write and seal (\d+) more new case\(s\)/.exec(message)?.[1]);
    assertIn("raise dataset_version in datasets/dataset.yaml", message);
    const command = /run `evalup (seal-record archive [^`]+)`/.exec(message)?.[1] as string;
    seal(sealedNow + 1, sealedNow + add);
    bump();
    await ok(...command.split(" "));
    assertEqual(lines(), 0);
  };
  const worksFrom = async (n: number, name: string): Promise<void> => {
    assertEqual(at(await step(), "seal", "looks_left"), 5);
    await pair(n);
    const gate = await candidate(name, n + 2, n);
    assertEqual([at(gate, "keep"), at(gate, "multi_look_false_keep_bound")], [true, loads("0.03")]);
    assertEqual(lines(), 3);
    noIdShown();
  };

  test("not stuck: five looks spent", async () => {
    for (let n = 1; n <= 5; n++) await look(n);
    const says = await refused("looks are spent", ...await planned(id(6)));
    const plan = at(await step(), "next");
    assertEqual(at(plan, "step"), "record-run"); // it can still take the runs; the runner says how to go on
    await follow(says, 6);
    await worksFrom(7, "c1");
  }, 90_000);

  test("not stuck: three spent, and a changed sealed case voids the pair", async () => {
    await pair(1);
    await candidate("c0", 3, 1);
    put("h-sealed1", "holdout", "bad and changed");
    bump();
    const next = at(await step(), "next");
    assertEqual([at(next, "step"), at(next, "stop")], ["reseal", true]);
    await follow(at(next, "do") as string, 6);
    await worksFrom(4, "c1");
  }, 90_000);

  test("not stuck: a grow below a third, by growing on or by taking it back", async () => {
    await pair(1);
    await candidate("c0", 3, 1);
    seal(7, 7);
    bump();
    const says = await refused("only 1 of the 7 sealed cases were never looked at", ...archive, fx.state);
    assertIn("Or take the new cases out of the holdout again", says);
    rmSync(file("datasets", "cases", "h-sealed7.yaml"));
    bump();
    const back = await step();
    assertEqual([at(back, "seal", "noise_runs"), at(back, "seal", "looks_needed"), at(back, "seal", "looks_left")], [[id(1), id(2)], 1, 2]);
    seal(7, 7);
    bump();
    await follow(says, 7);
    await worksFrom(4, "c1");
  }, 90_000);

  test("not stuck: a new seal's run asked for before the archive names the archive, and spends nothing", async () => {
    await pair(1);
    seal(7, 9);
    bump();
    assertEqual(at(await step(), "next", "step"), "archive");
    const says = await refused("this is a new seal with its own 5 looks", ...await planned(id(3)));
    assertEqual([lines(), reports().includes(id(3))], [2, false]);
    await ok(...(/`evalup (seal-record archive [^`]+)`/.exec(says)?.[1] as string).split(" "));
    await worksFrom(3, "c1");
  }, 90_000);

  test("a manifest still carries the hashes older evalups read, and the ledger no id", async () => {
    await look(1);
    const row = at(loads(readText(file("reports", id(1), "manifest.yaml"))), "cases", 0) as Dict;
    const case_ = loads(readFileSync(file("datasets", "cases", "h-sealed1.yaml"), "utf8")) as Dict;
    assertEqual([row.get("content_sha256"), row.get("scored_sha256")], [contentSha256Of(case_), scoredSha256Of(case_)]);
    assertNotIn("h-sealed", readText(ledger()));
    assertIn("(now 0 of 6): write and seal 3 more", howToRenew({ fresh: 0, total: 6 }, "s"));
  }, 60_000);
});
