// The review page and the holdout seal (#352): only cases/<id>/verdict.json says `holdout`, so a file is judged by the
// case it is in, whatever glob, path or link led to it. A sealed case is counted, never named, and an ordinary one is
// never hidden for it.
import { afterAll, beforeEach, describe, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dumps, loads } from "../scripts/_pyjson.ts";
import { LicenceApp, conversationFixture, licenceCase } from "./fixtures/lane4-multi_turn.ts";
import { put } from "./fixtures/lane4-util.ts";
import { tempDir } from "./fixtures/lane6-util.ts";
import { assertEqual, assertIn, assertNotIn } from "./support/assert.ts";
import { SCRIPTS, cli, run, useCleanups } from "./support/proc.ts";
import { makeCase, pd } from "./support/runner.ts";
import { at } from "./twins.ts";

const VIEWER = join(SCRIPTS, "build_review_viewer.ts");
const SEALED = "c-5ea1ed01";
const OPEN = "c-0be40001";
// Slash-star starts a comment for some readers of this source, so the globs are joined.
const g = (...parts: string[]): string => parts.join("/");
const CASE_GLOB = g("cases", "*", "verdict.json");
const TURNS = g("cases", "*", "turns", "*", "verdict.json");
const REPEATS = g("cases", "*", "repeats", "*", "verdict.json");
const REPEAT_TURNS = g("cases", "*", "repeats", "*", "turns", "*", "verdict.json");
const ANY = g("**", "verdict.json");

interface Page {
  code: number;
  html: string;
  err: string;
  /** The case ids on the page, in order. */
  ids: string[];
}

async function view(path: string, glob: string | null = null, cwd?: string): Promise<Page> {
  const p = await run([...cli(VIEWER), path, ...(glob === null ? [] : ["--glob", glob])], cwd === undefined ? {} : { cwd });
  const block = /<script[^>]*id="trace-data">([\s\S]*?)<\/script>/.exec(p.stdout);
  const records = block === null ? [] : (at(loads(block[1] as string), "records") as unknown[]);
  return { code: p.code, html: p.stdout, err: p.stderr, ids: records.map((r) => at(r, "case_id") as string) };
}

/** Nothing of the sealed case on stdout or stderr, and how many cases the note counts (null: no note). */
function assertSealed(p: Page, counted: number | null, words: readonly string[] = ["SEALED"]): void {
  assertEqual(p.code, 0, p.html + p.err);
  for (const out of [p.html, p.err]) for (const word of [SEALED, ...words]) assertNotIn(word, out);
  assertEqual(/note: (\d+) holdout case\(s\) left off/.exec(p.err)?.[1] ?? null, counted === null ? null : String(counted));
}

describe("a real run", () => {
  const { fx, start, planFor } = conversationFixture();

  /** Two sealed cases, a conversation and a single turn; in a regression run, which can select a case that is in the
   * holdout too, beside the same two unsealed. Each run is made once and kept for every test here to read. */
  const kept = mkdtempSync(join(tmpdir(), "evalup-seal-"));
  afterAll(() => rmSync(kept, { recursive: true, force: true }));
  const made = new Set<string>();
  // What make-plan writes for each mode (its MODES table): a regression run selects the split `full`.
  const SELECTS = { holdout: "holdout", regression: "full" } as const;
  const realRun = async (mode: "holdout" | "regression", k: number): Promise<string> => {
    const copy = join(kept, `${mode}-${k}`);
    if (made.has(copy)) return copy;
    const app = await start(new LicenceApp().call);
    const pair = (n: number, split: string[]) => [licenceCase(n === 1 ? SEALED : OPEN, { split }),
      makeCase(n === 1 ? "c-5ea1ed02" : "c-0be40002", { split })];
    const plan = planFor(app, [...pair(1, ["full", "holdout"]), ...(mode === "holdout" ? [] : pair(2, ["full"]))]);
    const id = `${mode}-20260908T12000${k}Z`;
    for (const [key, value] of [["mode", mode], ["run_id", id], ["selecting_split", SELECTS[mode]], ["k", k]] as const) {
      put(plan, key, value);
    }
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    cpSync(fx.outDir(id), copy, { recursive: true });
    made.add(copy);
    return copy;
  };

  // glob, the open cases' records at k = 1 and at k = 2 (null: the run has no such file).
  const GLOBS: [string | null, string[] | null, string[]][] = [
    [null, ["c-0be40001", "c-0be40002"], ["c-0be40001", "c-0be40002"]],
    [TURNS, [OPEN, OPEN], [OPEN, OPEN]],
    [REPEATS, null, [OPEN, OPEN, "c-0be40002", "c-0be40002"]],
    [REPEAT_TURNS, null, [OPEN, OPEN, OPEN, OPEN]],
    [ANY, [OPEN, OPEN, OPEN, "c-0be40002"],
      [...Array<string>(9).fill(OPEN), "c-0be40002", "c-0be40002", "c-0be40002"]],
    [g("cases", "*", "response.json"), [OPEN, "c-0be40002"], [OPEN, "c-0be40002"]],
  ];
  const RUNS = [["holdout", 1], ["holdout", 2], ["regression", 1], ["regression", 2]] as const;
  for (const [glob, one, two] of GLOBS) {
    test(`--glob ${String(glob)} shows the open cases and no sealed one`, async () => {
      for (const [mode, k] of RUNS) {
        const want = k === 1 ? one : two;
        if (want === null) continue;
        const p = await view(await realRun(mode, k), glob);
        // The turns globs match the conversation only, so one sealed case is in reach.
        assertSealed(p, glob === TURNS || glob === REPEAT_TURNS ? 1 : 2, ["c-5ea1ed02"]);
        assertEqual([...p.ids].sort(), mode === "holdout" ? [] : want, `${mode} k=${k}`);
      }
    });
  }

  test("the run's own files name no sealed case, by glob or by name", async () => {
    for (const [mode, k] of RUNS) {
      const dir = await realRun(mode, k);
      const names = ["results.json", "routing_report.json", "reliability.json", "manifest.yaml", "verdicts.jsonl"];
      const pages = await Promise.all([view(dir, g("**", "*.json")), view(dir, "*.json"),
        ...names.map((name) => view(join(dir, name)))]);
      for (const p of pages) for (const out of [p.html, p.err]) assertNotIn("c-5ea1ed", out);
      assertSealed(pages[0], 2);
      assertEqual(pages[2]?.ids, mode === "holdout" ? [] : [OPEN, "c-0be40002"]);
    }
  });
});

describe("a run's tree", () => {
  const cleanups = useCleanups();
  let tmp = "";
  let runDir = "";
  beforeEach(() => {
    tmp = tempDir(cleanups.add);
    runDir = join(tmp, "reports", "r1");
    writeRun(runDir);
  });

  const write = (path: string, doc: unknown): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof doc === "string" ? doc : dumps(pd(doc)), "utf8");
  };

  const writeCase = (dir: string, id: string, holdout: boolean, answer: string): void => {
    const files = (at_: string, extra: Record<string, unknown>): void => {
      write(join(at_, "verdict.json"), { case_id: id, verdict: "fail", layers: {}, ...extra });
      write(join(at_, "request.json"), { case_id: id, body: { message: `${answer} question` } });
      write(join(at_, "response.json"), { case_id: id, body: answer });
      write(join(at_, "answer.txt"), answer);
    };
    files(dir, { holdout, multi_turn: true, turns_sent: 1 });
    files(join(dir, "turns", "1"), { turn: 1 });
    files(join(dir, "repeats", "1"), { repeat: 1 });
    files(join(dir, "repeats", "1", "turns", "1"), { repeat: 1, turn: 1 });
  };

  const writeRun = (dir: string): void => {
    write(join(dir, "manifest.yaml"), { run_id: "r1", cases: [] });
    writeCase(join(dir, "cases", SEALED), SEALED, true, "SEALED answer");
    writeCase(join(dir, "cases", OPEN), OPEN, false, "open answer");
  };

  test("a sealed file or directory named directly is not shown, nor the name it was given", async () => {
    const c = join(runDir, "cases", SEALED);
    for (const path of ["verdict.json", "response.json", "answer.txt", "turns/1/verdict.json", "repeats/1/verdict.json",
      "repeats/1/turns/1/verdict.json", "turns/1", "repeats/1", ""]) {
      assertSealed(await view(join(c, path)), 1);
      assertSealed(await view(path || ".", null, c), 1); // from inside the case
    }
    assertSealed(await view(join(c, "turns", "1"), "../../*.json"), 1);
  });

  test("an ordinary file or directory named directly is shown as before", async () => {
    const c = join(runDir, "cases", OPEN);
    for (const path of ["verdict.json", "turns/1/verdict.json", "repeats/1/verdict.json"]) {
      const p = await view(join(c, path));
      assertSealed(p, null);
      assertEqual(p.ids, [OPEN]);
    }
    assertEqual((await view(c)).ids, [OPEN, OPEN, OPEN]);
    assertIn(`<title>Review — ${OPEN}</title>`, (await view(c)).html);
  });

  test("cases/ as the run path", async () => {
    const cases = join(runDir, "cases");
    for (const [glob, n] of [[g("*", "verdict.json"), 1], [g("*", "turns", "*", "verdict.json"), 1], [ANY, 4]] as const) {
      const p = await view(cases, glob);
      assertSealed(p, 1);
      assertEqual(p.ids, Array<string>(n).fill(OPEN));
    }
  });

  test("a path through a link or .. is the case it leads to", async () => {
    const c = join(runDir, "cases", SEALED);
    symlinkSync(c, join(tmp, "alias"));
    symlinkSync(join(c, "turns", "1", "verdict.json"), join(tmp, "one.json"));
    symlinkSync(join(runDir, "cases"), join(tmp, "all"));
    for (const path of ["alias/turns/1/verdict.json", "alias", "one.json", "."]) assertSealed(await view(join(tmp, path)), 1);
    assertSealed(await view(`${tmp}/alias/../${SEALED}/turns/1`), 1);
    const all = await view(join(tmp, "all"), g("*", "turns", "*", "verdict.json"));
    assertSealed(all, 1);
    assertEqual(all.ids, [OPEN]);
    // The way there passes the sealed case and leaves it again.
    assertEqual((await view(`${c}/turns/../../${OPEN}/turns/1/verdict.json`)).ids, [OPEN]);
    assertEqual((await view(runDir, `cases/${SEALED}/../${OPEN}/verdict.json`)).ids, [OPEN]);
    // A run whose files are links into a store keeps its seal.
    const stored = join(tmp, "store", "blob");
    cpSync(join(c, "turns", "1", "verdict.json"), stored, { recursive: true });
    rmSync(join(c, "turns", "1", "verdict.json"));
    symlinkSync(stored, join(c, "turns", "1", "verdict.json"));
    assertSealed(await view(runDir, TURNS), 1);
    // ... and a link to such a link passes the case only on the way, relative or not, for a directory too.
    symlinkSync(join(c, "turns", "1", "verdict.json"), join(tmp, "hop.json"));
    symlinkSync("hop.json", join(tmp, "hop2.json"));
    cpSync(join(c, "repeats", "1"), join(tmp, "store", "rep"), { recursive: true });
    rmSync(join(c, "repeats", "1"), { recursive: true });
    symlinkSync("../../../../../store/rep", join(c, "repeats", "1"));
    symlinkSync(join(c, "repeats", "1"), join(tmp, "hopdir"));
    const pages = await Promise.all([view(join(tmp, "hop.json")), view(join(tmp, "hop2.json")), view(join(tmp, "hopdir")),
      view(join(tmp, "hopdir", "turns", "1", "verdict.json")), view(tmp, "hop*.json")]);
    for (const p of pages) assertSealed(p, 1);
    // A `..` below a linked directory stays in the case.
    cpSync(join(c, "turns"), join(tmp, "store", "turns"), { recursive: true });
    rmSync(join(c, "turns"), { recursive: true });
    symlinkSync(join(tmp, "store", "turns"), join(c, "turns"));
    assertSealed(await view(`${c}/turns/1/../1`), 1);
    assertSealed(await view(runDir, g("cases", "*", "turns", "1", "..", "1", "verdict.json")), 1);
    symlinkSync("loop", join(tmp, "loop"));
    assertEqual((await view(join(tmp, "loop"))).code, 2);
  });

  test("a case whose verdict.json is missing or unreadable is left off, and counted apart", async () => {
    const path = join(runDir, "cases", SEALED, "verdict.json");
    for (const text of [null, "{not json", "[]"]) {
      if (text === null) rmSync(path);
      else writeFileSync(path, text);
      for (const glob of [TURNS, REPEATS, REPEAT_TURNS, ANY, null, g("cases", "*", "*.json")]) {
        const p = await view(runDir, glob);
        assertSealed(p, null);
        assertEqual([...new Set(p.ids)], [OPEN]);
        if (text !== null || (glob !== null && glob !== CASE_GLOB)) assertIn("note: 1 case(s) left off the page", p.err);
      }
      assertSealed(await view(join(runDir, "cases", SEALED, "turns", "1", "verdict.json")), null);
    }
  });

  test("the run's own files name no sealed case", async () => {
    const row = (id: string): unknown => ({ case_id: id, set: "regression", verdict: "fail", layers: {} });
    write(join(runDir, "verdicts.jsonl"), row(SEALED));
    assertSealed(await view(join(runDir, "verdicts.jsonl")), 1); // one line is a JSON document
    write(join(runDir, "verdicts.jsonl"), `${dumps(pd(row(SEALED)))}\n${dumps(pd(row(OPEN)))}\n`);
    const two = await view(join(runDir, "verdicts.jsonl"));
    assertEqual(two.code, 2);
    assertNotIn(SEALED, two.html + two.err);
    write(join(runDir, "results.json"), { run_id: "r1", cases: [row(SEALED), row(OPEN)] });
    const results = await view(join(runDir, "results.json"));
    assertSealed(results, 1);
    assertEqual(results.ids, [OPEN]);
    // A report that lists ids inside: off the page whole.
    write(join(runDir, "routing_report.json"), { layer: "routing", verdict: "fail", misses: [{ ids: [SEALED, OPEN] }] });
    assertSealed(await view(join(runDir, "routing_report.json")), 1);
    const all = await view(runDir, ANY.replace("verdict.json", "*.json"));
    assertSealed(all, 1);
    assertIn(OPEN, all.html);
  });

  test("without cases/, results.json is shown and a holdout run's planned ids are not", async () => {
    const row = (id: string): unknown => ({ case_id: id, verdict: "fail", layers: {} });
    rmSync(join(runDir, "cases"), { recursive: true });
    write(join(runDir, "results.json"), { run_id: "r1", cases: [row(OPEN)] });
    const p = await view(join(runDir, "results.json"));
    assertSealed(p, null);
    assertEqual(p.ids, [OPEN]);
    write(join(runDir, "manifest.yaml"), { run_id: "r1", cases: [{ id: SEALED, set: "holdout", sha256: "0" }] });
    assertSealed(await view(join(runDir, "manifest.yaml")), 1);
    write(join(runDir, "verdicts.jsonl"), row(SEALED));
    assertSealed(await view(join(runDir, "verdicts.jsonl")), 1);
  });

  test("a sealed case copied out of its run is still sealed", async () => {
    const copy = join(tmp, "copy");
    cpSync(join(runDir, "cases", SEALED), copy, { recursive: true });
    for (const [path, glob] of [[copy, ANY], [copy, null], [join(copy, "turns", "1", "verdict.json"), null]] as const) {
      assertSealed(await view(path, glob), 1);
    }
    write(join(tmp, "list.json"), [loads(readFileSync(join(copy, "verdict.json"), "utf8")), { case_id: OPEN }]);
    const list = await view(join(tmp, "list.json"));
    assertSealed(list, 1);
    assertEqual(list.ids, [OPEN]);
  });

  test("a layout that is not an evalup run is read as before", async () => {
    // cases/<id>/ and a manifest.yaml, but another tool's: no verdict.json, and not the runner's manifest.
    for (const [name, manifest] of [["yaml", "kind: Deployment\n"], ["json", { name: "x", cases: [] }]] as const) {
      const other = join(tmp, name);
      write(join(other, "manifest.yaml"), manifest);
      write(join(other, "cases", "a", "trace.json"), { case_id: "a", verdict: "pass" });
      write(join(other, "cases", "a", "turns", "1", "verdict.json"), { case_id: "a", verdict: "pass" });
      for (const glob of [g("cases", "*", "*.json"), TURNS]) {
        const p = await view(other, glob);
        assertSealed(p, null);
        assertNotIn("left off", p.err);
        assertEqual(p.ids, ["a"]);
      }
    }
    write(join(tmp, "flat", "c1.json"), { case_id: "c1", verdict: "fail", set: "holdout" });
    assertEqual((await view(join(tmp, "flat"))).ids, ["c1"]);
  });
});
