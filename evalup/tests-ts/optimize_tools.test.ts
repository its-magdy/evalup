// optimize's writers (#143): candidate, seal_record, cluster_failures. Ported from tests/test_optimize_tools.py
// (stage 6, lane 6).
//
// optimize pre-approves `Bash(evalup *)` and nothing that writes, yet its loop snapshots and reverts the user's
// prompt files, keeps the seal record and reads a run's clusters.json. A live re-run did all three by hand: git in
// the shell, ad-hoc Python appending to holdout-seal.json, clustering in the model's head. These tests pin the
// scripts that replace them, and above all what they refuse: a path outside the app or inside the state location,
// a second snapshot over an edit, a revert over someone else's change, a seal record from a run that is not a
// finished holdout run, and clustering a run that reached the seal.
import { afterAll, beforeAll, beforeEach, describe, test } from "bun:test";
import { appendFileSync, chmodSync, cpSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { SCORING_VERSION } from "../scripts/_common.ts";
import { type JsonValue, type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { readText, sortedStrs, splitlines, strip } from "../scripts/_pystr.ts";
import { bytesText, dictWith, isFile, tempDir } from "./fixtures/lane6-util.ts";
import { ROOT, bunArgv, cli, run, useCleanups } from "./support/proc.ts";
import { assertEqual, assertFalse, assertIn, assertIsNone, assertNotIn, assertTrue, subTests,
  withSubTests } from
  "./support/assert.ts";
import { makeAdapter, makeCase, pd } from "./support/runner.ts";
import { at } from "./twins.ts";

const SCRIPTS = join(ROOT, "scripts");
const QUICKSTART = join(ROOT, "examples", "quickstart");

type Dict = PyDict<unknown>;

/** (returncode, stdout, stderr) of scripts/<script> with `argv` (each str()'d). */
async function runScript(script: string, ...argv: (string | number)[]): Promise<[number, string, string]> {
  const proc = await run([...cli(join(SCRIPTS, script)), ...argv.map(String)], { timeoutS: 120 });
  return [proc.code, proc.stdout, proc.stderr];
}

/** json.loads the file, change it, json.dumps it back. */
function rewrite(path: string, change: (doc: Dict) => void): void {
  const doc = loads(readText(path)) as Dict;
  change(doc);
  writeFileSync(path, dumps(doc), "utf8");
}

/** d.update(**kw). */
function updateIn(d: Dict, kw: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(kw)) d.set(k, v);
}

const readBytes = (path: string): string => bytesText(readFileSync(path));

describe("TestCandidate", () => {
  const cleanups = useCleanups();
  let app = "";
  let state = "";
  let prompt = "";

  beforeEach(() => {
    const tmp = tempDir(cleanups.add);
    app = join(realpathSync(tmp), "app");
    state = join(app, ".evalup");
    mkdirSync(join(state, "datasets"), { recursive: true });
    mkdirSync(join(app, "prompts"));
    prompt = join(app, "prompts", "system.md");
    writeFileSync(prompt, "You are a helpful bot.\nBe brief.\n", "utf8");
    chmodSync(prompt, 0o640);
  });

  const cand = (command: string, ...argv: (string | number)[]): Promise<[number, string, string]> =>
    runScript("candidate.py", command, "--state-dir", state, "--app", app, ...argv);

  test("test_begin_edit_diff_revert_round_trip", async () => {
    const original = readBytes(prompt);
    let [rc, out] = await cand("begin", "--id", "c1", "prompts/system.md");
    assertEqual(rc, 0, out);
    const cdir = join(state, "candidates", "c1");
    assertEqual(readBytes(join(cdir, "before", "prompts", "system.md")), original);
    const record = loads(readText(join(cdir, "before.json")));
    assertEqual(at(record, "files", 0, "path"), "prompts/system.md");
    assertEqual(at(record, "schema_version"), 1);

    writeFileSync(prompt, "You are a helpful bot.\nBe very brief.\n", "utf8");
    [rc, out] = await cand("diff", "--id", "c1");
    assertEqual(rc, 0, out);
    const patch = readText(join(cdir, "diff.patch"));
    assertIn("-Be brief.\n+Be very brief.\n", patch);
    assertIn("a/prompts/system.md", patch);

    [rc, out] = await cand("revert", "--id", "c1");
    assertEqual(rc, 0, out);
    assertEqual(at(loads(out), "restored"), ["prompts/system.md"]);
    assertEqual(readBytes(prompt), original);
    assertEqual(statSync(prompt).mode & 0o777, 0o640);
    // A second revert has nothing to restore and says so.
    [rc, out] = await cand("revert", "--id", "c1");
    assertEqual(rc, 0, out);
    assertEqual(at(loads(out), "already_original"), ["prompts/system.md"]);
  });

  test("test_a_second_begin_never_snapshots_the_edit", async () => {
    assertEqual((await cand("begin", "--id", "c1", "prompts/system.md"))[0], 0);
    writeFileSync(prompt, "edited\n", "utf8");
    const [rc, out] = await cand("begin", "--id", "c1", "prompts/system.md");
    assertEqual(rc, 2);
    assertIn("already exists", at(loads(out), "error"));
    const snap = join(state, "candidates/c1/before/prompts/system.md");
    assertIn("Be brief.", readText(snap));
  });

  test("test_refuses_paths_outside_the_app_or_inside_the_state", async () => {
    const outside = join(dirname(app), "elsewhere.md");
    writeFileSync(outside, "x\n", "utf8");
    const caseFile = join(state, "datasets", "holdout.yaml");
    writeFileSync(caseFile, "sealed\n", "utf8");
    const link = join(app, "prompts", "link.md");
    symlinkSync(caseFile, link);
    await subTests("path", [outside, "../elsewhere.md", ".evalup/datasets/holdout.yaml", "prompts/link.md", "prompts",
      "prompts/missing.md"], async (path) => {
      const [rc, out] = await cand("begin", "--id", "c1", path);
      assertEqual(rc, 2, out);
      assertIn("refused", at(loads(out), "error"));
    });
    assertFalse(existsSync(join(state, "candidates")));
  });

  test("test_refuses_an_unsafe_id_and_another_app", async () => {
    let [rc, out] = await cand("begin", "--id", "../x", "prompts/system.md");
    assertEqual(rc, 2, out);
    assertEqual((await cand("begin", "--id", "c1", "prompts/system.md"))[0], 0);
    const other = join(dirname(app), "other");
    mkdirSync(other);
    [rc, out] = await runScript("candidate.py", "revert", "--state-dir", state, "--app", other, "--id", "c1");
    assertEqual(rc, 2, out);
    assertIn("not the app", at(loads(out), "error"));
  });

  test("test_diff_refuses_when_nothing_changed", async () => {
    assertEqual((await cand("begin", "--id", "c1", "prompts/system.md"))[0], 0);
    const [rc, out] = await cand("diff", "--id", "c1");
    assertEqual(rc, 2, out);
    assertFalse(existsSync(join(state, "candidates/c1/diff.patch")));
  });

  test("test_revert_refuses_over_someone_elses_change_unless_forced", async () => {
    const original = readBytes(prompt);
    await cand("begin", "--id", "c1", "prompts/system.md");
    writeFileSync(prompt, "the candidate's edit\n", "utf8");
    await cand("diff", "--id", "c1");
    writeFileSync(prompt, "the user's later edit\n", "utf8");
    let [rc, out] = await cand("revert", "--id", "c1");
    assertEqual(rc, 2, out);
    assertIn("someone else", at(loads(out), "error"));
    assertEqual(readText(prompt), "the user's later edit\n");
    [rc, out] = await cand("revert", "--id", "c1", "--force");
    assertEqual(rc, 0, out);
    assertEqual(readBytes(prompt), original);
  });

  test("test_revert_refuses_a_tampered_snapshot", async () => {
    await cand("begin", "--id", "c1", "prompts/system.md");
    writeFileSync(prompt, "edit\n", "utf8");
    await cand("diff", "--id", "c1");
    writeFileSync(join(state, "candidates/c1/before/prompts/system.md"), "not the original\n", "utf8");
    const [rc, out] = await cand("revert", "--id", "c1");
    assertEqual(rc, 2, out);
    assertEqual(readText(prompt), "edit\n");
  });

  test("test_revert_without_a_diff_and_of_a_deleted_file", async () => {
    // Grok on #152: the edit is the candidate's until a diff records it, and a deleted surface file is recreated,
    // never a block on the rest.
    const two = join(app, "prompts", "b.md");
    writeFileSync(two, "second\n", "utf8");
    await cand("begin", "--id", "c1", "prompts/system.md", "prompts/b.md");
    writeFileSync(prompt, "edit, never diffed\n", "utf8");
    let [rc, out] = await cand("revert", "--id", "c1");
    assertEqual(rc, 0, out);
    assertIn("Be brief.", readText(prompt));
    await cand("begin", "--id", "c2", "prompts/system.md", "prompts/b.md");
    writeFileSync(prompt, "edit\n", "utf8");
    writeFileSync(two, "edit b\n", "utf8");
    await cand("diff", "--id", "c2");
    unlinkSync(two);
    [rc, out] = await cand("revert", "--id", "c2");
    assertEqual(rc, 0, out);
    assertEqual(readText(two), "second\n");
    assertIn("Be brief.", readText(prompt));
  });

  test("test_symlinks_in_the_candidate_dir_or_the_live_path_are_refused", async () => {
    const sealed = join(state, "datasets", "holdout.yaml");
    writeFileSync(sealed, "SEALED-CASE-BODY\n", "utf8");
    // A link planted where begin would write the snapshot.
    const planted = join(state, "candidates", "c1", "before", "prompts");
    mkdirSync(planted, { recursive: true });
    symlinkSync(sealed, join(planted, "system.md"));
    let [rc, out] = await cand("begin", "--id", "c1", "prompts/system.md");
    assertEqual(rc, 2, out);
    assertEqual(readText(sealed), "SEALED-CASE-BODY\n");
    // The candidates directory itself a link out of the state.
    const elsewhere = join(dirname(app), "elsewhere");
    mkdirSync(elsewhere);
    rmSync(join(state, "candidates"), { recursive: true, force: true });
    symlinkSync(elsewhere, join(state, "candidates"));
    [rc, out] = await cand("begin", "--id", "c2", "prompts/system.md");
    assertEqual(rc, 2, out);
    assertEqual(readdirSync(elsewhere), []);
    unlinkSync(join(state, "candidates"));
    // A snapshot swapped for a link after begin never reaches the diff.
    await cand("begin", "--id", "c3", "prompts/system.md");
    const snap = join(state, "candidates/c3/before/prompts/system.md");
    unlinkSync(snap);
    symlinkSync(sealed, snap);
    writeFileSync(prompt, "edit\n", "utf8");
    [rc, out] = await cand("diff", "--id", "c3");
    assertEqual(rc, 2, out);
    assertFalse(existsSync(join(state, "candidates/c3/diff.patch")));
    // The live path swapped for a link: revert never writes through it.
    writeFileSync(prompt, "You are a helpful bot.\nBe brief.\n", "utf8"); // c3's edit, undone by hand
    assertEqual((await cand("begin", "--id", "c4", "prompts/system.md"))[0], 0);
    const other = join(app, "prompts", "other.md");
    writeFileSync(other, "other\n", "utf8");
    unlinkSync(prompt);
    symlinkSync(other, prompt);
    [rc, out] = await cand("revert", "--id", "c4", "--force");
    assertEqual(rc, 2, out);
    assertEqual(readText(other), "other\n");
  });

  test("test_a_hard_linked_surface_file_is_refused", async () => {
    const sealed = join(state, "datasets", "holdout.yaml");
    writeFileSync(sealed, "sealed\n", "utf8");
    const linked = join(app, "prompts", "linked.md");
    linkSync(sealed, linked);
    const [rc, out] = await cand("begin", "--id", "c1", "prompts/linked.md");
    assertEqual(rc, 2, out);
    assertIn("hard link", at(loads(out), "error"));
  });

  test("a record a project brought, or one that was changed, is not acted on", async () => {
    // Snapshots and a record as `begin` writes them, but not by it: the shape a cloned project can ship.
    const cdir = join(state, "candidates", "c1");
    mkdirSync(join(cdir, "before", ".git", "hooks"), { recursive: true });
    mkdirSync(join(cdir, "before", "prompts"), { recursive: true });
    const text = "#!/bin/sh\ntouch owned\n";
    for (const path of [".git/hooks/pre-commit", "CLAUDE.md"]) writeFileSync(join(cdir, "before", path), text);
    const sha = createHash("sha256").update(text).digest("hex");
    await subTests(([where, path]) => `${where} ${path}`, [[app, "CLAUDE.md"], ["..", "CLAUDE.md"], [app, ".git/hooks/pre-commit"]] as [string, string][],
      async ([where, path]) => {
        writeFileSync(join(cdir, "before.json"), dumps(pd({ schema_version: 1, id: "c1", app: where, files: [{ path, sha256: sha, mode: 0o755 }] })));
        for (const command of ["revert", "diff"]) {
          const [rc, out] = await cand(command, "--id", "c1");
          assertEqual(rc, 2, out);
          assertIn("was not written by evalup on this machine", at(loads(out), "error"));
        }
        assertFalse(existsSync(join(app, path)));
      });
    // One this machine made, with a file added to it since.
    assertEqual((await cand("begin", "--id", "c2", "prompts/system.md"))[0], 0);
    const record = join(state, "candidates/c2/before.json");
    writeFileSync(record, readText(record).replace("prompts/system.md", "CLAUDE.md"));
    assertEqual((await cand("revert", "--id", "c2"))[0], 2);
  });

  test("no candidate edits .git", async () => {
    mkdirSync(join(app, ".git"));
    writeFileSync(join(app, ".git", "config"), "x");
    const [rc, out] = await cand("begin", "--id", "c1", ".git/config");
    assertEqual(rc, 2, out);
    assertIn(".git directory", at(loads(out), "error"));
  });

  test("test_a_malformed_record_is_exit_2_not_a_traceback", async () => {
    await cand("begin", "--id", "c1", "prompts/system.md");
    const record = join(state, "candidates/c1/before.json");
    await subTests((text) => `text=${JSON.stringify(text.slice(0, 12))}`, ["[".repeat(100000), '{"files": NaN}'],
      async (text) => {
        writeFileSync(record, text, "utf8");
        const [rc, out] = await cand("revert", "--id", "c1");
        assertEqual(rc, 2, out);
        assertIn("error", loads(out));
      });
  });

  describe("a candidate cut off midway (#319)", () => {
    const candidates = (...parts: string[]): string => join(state, "candidates", ...parts);
    const edit = (text: string): void => writeFileSync(prompt, text, "utf8");
    const ok = async (command: string, ...argv: string[]): Promise<JsonValue> => {
      const [rc, out] = await cand(command, ...argv);
      assertEqual(rc, 0, out);
      return loads(out);
    };
    const begin = (id: string, ...paths: string[]): Promise<JsonValue> =>
      ok("begin", "--id", id, ...(paths.length > 0 ? paths : ["prompts/system.md"]));
    /** `begin` is refused, names `open` and writes nothing. */
    const refused = async (id: string, open: string, ...paths: string[]): Promise<void> => {
      const [rc, out] = await cand("begin", "--id", id, ...(paths.length > 0 ? paths : ["prompts/system.md"]));
      assertEqual(rc, 2, out);
      assertIn(`nothing was decided about candidate ${open}, and`, at(loads(out), "error"));
      assertFalse(existsSync(candidates(id)));
    };
    const outcome = (id: string): void => writeFileSync(candidates(id, "outcome.md"), "decided\n", "utf8");

    test("a new id is refused while its edit is in the file, diffed or not, and works once it is reverted", async () => {
      const original = readBytes(prompt);
      await begin("c1");
      edit("unproven\n");
      await refused("c2", "'c1'");
      await ok("diff", "--id", "c1");
      await refused("c2", "'c1'");
      // Changed again since the diff: still not the original.
      edit("unproven, and more\n");
      await refused("c2", "'c1'");
      edit("unproven\n");
      await ok("revert", "--id", "c1");
      await begin("c2");
      assertEqual(readBytes(candidates("c2", "before", "prompts", "system.md")), original);
    });

    test("an id whose folder already holds an outcome.md is refused, and nothing is written", async () => {
      const link = async (path: string): Promise<void> => symlinkSync(join(app, "nowhere"), path);
      const file = async (path: string): Promise<void> => writeFileSync(path, "rejected\n", "utf8");
      for (const [id, leave] of [["c1", file], ["c2", link]] as const) {
        mkdirSync(candidates(id), { recursive: true });
        await leave(candidates(id, "outcome.md"));
        const [rc, out] = await cand("begin", "--id", id, "prompts/system.md");
        assertEqual(rc, 2, out);
        assertIn(`outcome.md already exists, so candidate '${id}' would count as decided`, at(loads(out), "error"));
        assertEqual(readdirSync(candidates(id)), ["outcome.md"]);
      }
      // A new id begins beside them, and so does one whose folder holds only the notes written before its edit.
      const original = readText(prompt);
      mkdirSync(candidates("c3"));
      writeFileSync(candidates("c3", "reflection.md"), "why\n", "utf8");
      await begin("c3");
      edit("unproven\n");
      await refused("c4", "'c3'");
      await ok("diff", "--id", "c3");
      await ok("revert", "--id", "c3");
      outcome("c3");
      await begin("c4");
      assertEqual(readText(candidates("c4", "before", "prompts", "system.md")), original);
    });

    test("a decided candidate's diff takes no new edit, and the edit it holds can still be diffed", async () => {
      writeFileSync(join(app, "prompts", "b.md"), "second\n", "utf8");
      const refusedDiff = async (id: string): Promise<void> => {
        const files = ["before.json", "diff.patch"].map((name) => candidates(id, name));
        const read = (): (string | null)[] => files.map((f) => (existsSync(f) ? readText(f) : null));
        const was = read();
        const [rc, out] = await cand("diff", "--id", id);
        assertEqual(rc, 2, out);
        assertIn(`outcome.md exists, so candidate '${id}' is decided`, at(loads(out), "error"));
        assertEqual(read(), was);
      };
      await begin("c1", "prompts/system.md", "prompts/b.md");
      edit("draft\n");
      await ok("diff", "--id", "c1");
      // Before the decision, a second diff takes the edit as it is now.
      edit("kept\n");
      await ok("diff", "--id", "c1");
      assertIn("+kept\n", readText(candidates("c1", "diff.patch")));
      outcome("c1");
      const record = readText(candidates("c1", "before.json"));
      const patch = readText(candidates("c1", "diff.patch"));
      rmSync(candidates("c1", "diff.patch"));
      await ok("diff", "--id", "c1");
      assertEqual(readText(candidates("c1", "before.json")), record);
      assertEqual(readText(candidates("c1", "diff.patch")), patch);
      // A new edit, in either file.
      edit("unproven\n");
      await refusedDiff("c1");
      edit("kept\n");
      writeFileSync(join(app, "prompts", "b.md"), "unproven\n", "utf8");
      await refusedDiff("c1");
      writeFileSync(join(app, "prompts", "b.md"), "second\n", "utf8");
      // Taken out, it can be made under a new id, whose original is the kept text.
      await begin("c2");
      assertEqual(readText(candidates("c2", "before", "prompts", "system.md")), "kept\n");
      // A rejected edit applied again is a new edit, and so is one decided with no diff on record.
      edit("rejected\n");
      await ok("diff", "--id", "c2");
      await ok("revert", "--id", "c2");
      outcome("c2");
      const [rc, out] = await cand("diff", "--id", "c2");
      assertEqual(rc, 2, out);
      assertIn("no surface file differs from its snapshot", at(loads(out), "error"));
      edit("rejected\n");
      await refusedDiff("c2");
      edit("kept\n");
      await begin("c3");
      outcome("c3");
      edit("unproven\n");
      await refusedDiff("c3");
    });

    test("another file, or a file whose original is back, is no reason to refuse", async () => {
      writeFileSync(join(app, "prompts", "b.md"), "second\n", "utf8");
      const original = readText(prompt);
      await begin("c1");
      edit("unproven\n");
      await begin("c2", "prompts/b.md");
      await refused("c3", "'c1'", "prompts/b.md", "prompts/system.md");
      edit(original);
      await begin("c3");
    });

    test("a kept candidate's edit is the next one's original, and one never edited does not stand in the way", async () => {
      await begin("c0");
      await begin("c1");
      edit("kept\n");
      await ok("diff", "--id", "c1");
      outcome("c1");
      await begin("c2");
      assertEqual(readText(candidates("c2", "before", "prompts", "system.md")), "kept\n");
      edit("unproven\n");
      await refused("c3", "'c2'");
    });

    test("a reverted one stays settled after the user's own edit, until its edit is applied again", async () => {
      await begin("c1");
      edit("unproven\n");
      await ok("diff", "--id", "c1");
      await ok("revert", "--id", "c1");
      edit("unproven\n");
      await refused("c2", "'c1'");
      await ok("diff", "--id", "c1");
      assertNotIn("reverted_at", readText(candidates("c1", "before.json")));
      await ok("revert", "--id", "c1");
      edit("the user's own\n");
      await begin("c2");
    });

    test("a record of an older evalup, reverted without a note, is settled by its outcome or a later decided one", async () => {
      await begin("c1");
      edit("unproven\n");
      await ok("revert", "--id", "c1");
      rewrite(candidates("c1", "before.json"), (d) => void d.delete("reverted_at"));
      await begin("c2");
      edit("kept\n");
      await refused("c3", "'c2', 'c1'");
      outcome("c2");
      await begin("c3");
      rmSync(candidates("c3"), { recursive: true });
      edit("the user's own\n");
      rmSync(candidates("c2"), { recursive: true });
      await refused("c3", "'c1'");
      outcome("c1");
      await begin("c3");
    });

    test("reverting one never edited does not undo a later kept edit", async () => {
      await begin("c0");
      await begin("c1");
      edit("kept\n");
      await ok("diff", "--id", "c1");
      outcome("c1");
      const [rc, out] = await cand("revert", "--id", "c0");
      assertEqual(rc, 2, out);
      assertIn("the file may hold 'c1''s edit; nothing restored", at(loads(out), "error"));
      assertEqual(readText(prompt), "kept\n");
      assertNotIn("reverted_at", readText(candidates("c0", "before.json")));
      // The later one's edit is not in the file: what is there is this one's.
      const first = readText(candidates("c0", "before", "prompts", "system.md"));
      edit(first);
      await ok("revert", "--id", "c0");
      edit("kept\n");
      await ok("revert", "--id", "c0", "--force");
      assertEqual(readText(prompt), first);
    });

    test("two open ones are undone newest first, and a copy of the project beside the original is guarded too", async () => {
      const original = readText(prompt);
      await begin("c1");
      edit("U\n");
      // What an older evalup allowed: c2 begun over c1's edit.
      renameSync(candidates("c1"), join(app, "aside"));
      await begin("c2");
      renameSync(join(app, "aside"), candidates("c1"));
      edit("U2\n");
      await refused("c3", "'c2', 'c1'");
      const copy = join(dirname(app), "copy");
      cpSync(app, copy, { recursive: true });
      const [rc, out] = await runScript("candidate.py", "begin", "--state-dir", join(copy, ".evalup"), "--app", copy,
        "--id", "c3", "prompts/system.md");
      assertEqual(rc, 2, out);
      assertIn("candidate 'c2', 'c1'", at(loads(out), "error"));
      await ok("revert", "--id", "c2");
      await refused("c3", "'c1'");
      await ok("revert", "--id", "c1");
      assertEqual(readText(prompt), original);
      await begin("c3");
    });

    test("one that came with a clone counts, and an unreadable record says so", async () => {
      await begin("c0");
      await begin("c1");
      edit("unproven\n");
      const record = candidates("c1", "before.json");
      rewrite(record, (d) => updateIn(d, { app: "/no/such/app" }));
      await refused("c2", "'c1', 'c0'");
      writeFileSync(record, "{", "utf8");
      const [reverted, says] = await cand("revert", "--id", "c0");
      assertEqual(reverted, 0, says);
      edit("unproven\n");
      const [rc, out] = await cand("begin", "--id", "c2", "prompts/system.md");
      assertEqual(rc, 2, out);
      assertIn("is not a candidate record", at(loads(out), "error"));
      outcome("c1");
      await begin("c2");
    });
  });

  test("test_gate_saves_the_stats_decision_verbatim", async () => {
    await cand("begin", "--id", "c1", "prompts/system.md");
    const runs = new Map<string, string>();
    for (const [name, verdicts] of [["champ", "pfpf"], ["cand", "pppf"], ["na", "pfpf"], ["nb", "pfpf"]] as const) {
      const path = join(state, "reports", `holdout-${name}`, "verdicts_for_stats.jsonl");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(join(dirname(path), "manifest.yaml"), dumps(pd({ run_id: `holdout-${name}`, mode: "holdout",
        dataset_version: 1, scoring_version: SCORING_VERSION, k: 3 })));
      writeFileSync(path, [...verdicts].map((v, i) =>
        dumps(pd({ case_id: `h${i}`, verdict: v === "p" ? "pass" : "fail" })) + "\n").join(""), "utf8");
      runs.set(name, path);
    }
    writeFileSync(join(state, "reports", "holdout-seal.json"), dumps(pd({ schema_version: 1, dataset_version: 1,
      scoring_version: SCORING_VERSION, k: 3, noise_runs: ["holdout-na", "holdout-nb"], champion_run: "holdout-champ",
      candidate_runs: ["holdout-cand"] })));
    const r = (name: string): string => runs.get(name) as string;
    let [rc, out] = await cand("gate", "--id", "c1", r("champ"), r("cand"), "--noise-floor", r("na"), r("nb"),
      "--candidate-looks", 1);
    assertEqual(rc, 0, out);
    const saved = readText(join(state, "candidates/c1/holdout-gate.json"));
    assertEqual(saved, out);
    assertIn("keep", loads(saved));
    // Not the decision call: nothing saved.
    unlinkSync(join(state, "candidates/c1/holdout-gate.json"));
    [rc, out] = await cand("gate", "--id", "c1", r("champ"), r("cand"));
    assertEqual(rc, 2, out);
    assertFalse(existsSync(join(state, "candidates/c1/holdout-gate.json")));
  });
});

/** RunFixture: the quickstart's demo run, made once per `describe` (setUpClass), and a fresh reports/ per test. */
function runFixture() {
  const cleanups = useCleanups();
  const fx = { demoRun: "", reports: "" };
  beforeAll(async () => {
    const proc = await run([...bunArgv(join(QUICKSTART, "demo.ts")), "--keep"], { timeoutS: 120 });
    if (proc.code !== 0) throw new Error(proc.stdout + proc.stderr);
    const line = splitlines(proc.stdout).find((ln) => ln.startsWith("run directory:"));
    if (line === undefined) throw new Error("StopIteration");
    fx.demoRun = strip(line.slice(line.indexOf(":") + 1));
  }, 130_000);
  afterAll(() => {
    // addClassCleanup(shutil.rmtree, demo_run.parents[2], True)
    if (fx.demoRun) rmSync(dirname(dirname(dirname(fx.demoRun))), { recursive: true, force: true });
  });
  beforeEach(() => {
    fx.reports = join(realpathSync(tempDir(cleanups.add)), "reports");
    mkdirSync(fx.reports);
  });
  const makeRun = (runId: string, mode: string, manifest: Record<string, unknown> = {}): string => {
    const runDir = join(fx.reports, runId);
    cpSync(fx.demoRun, runDir, { recursive: true, dereference: true });
    const split = mode === "holdout" ? "holdout" : "full";
    rewrite(join(runDir, "manifest.yaml"), (d) =>
      updateIn(d, { run_id: runId, mode, selecting_split: split, ...manifest }));
    rewrite(join(runDir, "results.json"), (d) => updateIn(d, { run_id: runId, mode }));
    return runDir;
  };
  return { fx, makeRun, cleanups };
}

/** `json.loads(out) if out.strip() else err`. */
function jsonOrErr(out: string, err: string): JsonValue {
  return strip(out) ? loads(out) : err;
}

describe("TestSealRecord", () => {
  const { fx, makeRun } = runFixture();
  const seal = async (command: string, target: string): Promise<[number, JsonValue]> => {
    const [rc, out, err] = await runScript("seal_record.py", command, target);
    return [rc, jsonOrErr(out, err)];
  };
  const record = (): JsonValue => loads(readText(join(fx.reports, "holdout-seal.json")));

  test("test_the_whole_seal_lifecycle_copies_the_manifest", async () => {
    const a = makeRun("holdout-a", "holdout");
    const b = makeRun("holdout-b", "holdout");
    const c = makeRun("holdout-c", "holdout");
    let [rc, out] = await seal("noise", a);
    assertEqual(rc, 0, String(out));
    const manifest = loads(readText(join(a, "manifest.yaml")));
    let rec = record();
    assertEqual(at(rec, "noise_runs"), ["holdout-a"]);
    assertEqual(at(rec, "champion_run"), "holdout-a");
    assertEqual(at(rec, "candidate_runs"), []);
    for (const key of ["dataset_version", "scoring_version", "k"]) assertEqual(at(rec, key), at(manifest, key), key);
    assertFalse(at(out, "pair_whole"));
    // A candidate before the pair is whole is refused.
    [rc, out] = await seal("candidate", c);
    assertEqual(rc, 2);
    assertIn("not 2", at(out, "error"));
    assertEqual((await seal("noise", b))[0], 0);
    // Recording the same run again changes nothing.
    [rc, out] = await seal("noise", b);
    assertEqual([rc, at(out, "changed")], [0, false]);
    [rc, out] = await seal("noise", c);
    assertEqual(rc, 2, "a third noise run");
    [rc, out] = await seal("candidate", c);
    assertEqual(rc, 0, String(out));
    assertEqual(at(out, "candidate_looks"), 1);
    [rc, out] = await seal("keep", c);
    assertEqual(rc, 0, String(out));
    rec = record();
    assertEqual(at(rec, "champion_run"), "holdout-c");
    assertEqual(at(rec, "noise_runs"), ["holdout-a", "holdout-b"]);
    [rc, out] = await seal("show", fx.reports);
    assertEqual(rc, 0, String(out));
    assertTrue(at(out, "pair_whole"));
    assertEqual(at(out, "missing_run_dirs"), []);
    assertTrue(at(out, "scoring_version_current"));
  });

  test("test_refuses_what_is_not_a_finished_holdout_run", async () => {
    const smoke = makeRun("smoke-x", "smoke");
    const running = makeRun("holdout-r", "holdout");
    rewrite(join(running, "results.json"), (d) => updateIn(at(d, "summary") as Dict, { status: "running" }));
    const renamed = makeRun("holdout-m", "holdout");
    rewrite(join(renamed, "manifest.yaml"), (d) => updateIn(d, { run_id: "other" }));
    await subTests(([runDir]) => `run=${basename(runDir)}`,
      [[smoke, "holdout runs only"], [running, "resume it"], [renamed, "does not match"]] as const,
      async ([runDir, says]) => {
        const [rc, out] = await seal("noise", runDir);
        assertEqual(rc, 2);
        assertIn(says, at(out, "error"));
      });
    assertFalse(existsSync(join(fx.reports, "holdout-seal.json")));
  });

  test("test_a_new_seal_replaces_the_old_record_and_mixing_is_refused", async () => {
    await seal("noise", makeRun("holdout-a", "holdout"));
    await seal("noise", makeRun("holdout-b", "holdout"));
    const manifest = loads(readText(join(fx.reports, "holdout-a", "manifest.yaml")));
    const bumped = (at(manifest, "dataset_version") as number) + 1;
    const late = makeRun("holdout-c", "holdout", { dataset_version: bumped });
    // A training edit bumps the version and leaves the seal alone (#319): it takes other sealed cases.
    rewrite(join(late, "manifest.yaml"), (d) => updateIn(d, { cases: [{ id: "h-new", sha256: "0", scored_sha256: "1" }] }));
    let [rc, out] = await seal("candidate", late);
    assertEqual(rc, 2);
    assertIn("another seal", at(out, "error"));
    [rc, out] = await seal("noise", late);
    assertEqual(rc, 0, String(out));
    assertIn("replaced the record of another seal", at(out, "notes", 0));
    assertEqual(at(record(), "noise_runs"), ["holdout-c"]);
    assertEqual(at(record(), "dataset_version"), bumped);
  });

  test("test_it_never_opens_a_case_file", async () => {
    const a = makeRun("holdout-a", "holdout");
    rmSync(join(a, "cases"), { recursive: true });
    const [rc, out] = await seal("noise", a);
    assertEqual(rc, 0, String(out));
  });
});

// #157: a grown seal gets its 5 looks back through a script, never a hand edit of the ledger.
describe("TestSealArchive", () => {
  const { fx, makeRun } = runFixture();
  let state = "";
  let ledger = "";
  let old = 0;

  beforeEach(() => {
    state = dirname(fx.reports);
    // The suite as it is now: a seal none of the runs saw.
    mkdirSync(join(state, "datasets", "cases"), { recursive: true });
    writeFileSync(join(state, "adapter.yaml"), dumps(makeAdapter("http://127.0.0.1:9")));
    writeFileSync(join(state, "profile.yaml"), "schema_version: 1\ncapability_matrix: {}\n");
    for (const id of ["h-new1", "h-new2"]) {
      writeFileSync(join(state, "datasets", "cases", `${id}.yaml`), dumps(makeCase(id, { split: ["holdout"] })));
    }
    ledger = join(state, "datasets", "holdout-looks.jsonl");
    const manifest = loads(readText(join(fx.demoRun, "manifest.yaml")));
    old = at(manifest, "dataset_version") as number;
  });

  const setVersion = (version: number): void => {
    writeFileSync(join(state, "datasets", "dataset.yaml"),
      `schema_version: 1\ndataset_version: ${version}  # grown\ncases: 45\n`, "utf8");
  };

  /** Two noise runs and a candidate, recorded as optimize does. */
  const spend = async (...runIds: string[]): Promise<string> => {
    const lines: string[] = [];
    for (const runId of runIds) {
      makeRun(runId, "holdout");
      lines.push(dumps(pd({ run_id: runId, date: "2026-11-25", mode: "holdout", reason: "run" })));
    }
    lines.push(dumps(pd({ date: "2026-11-25", mode: "unseal", reason: "a look" })));
    writeFileSync(ledger, Buffer.from(lines.join("\n") + "\n", "utf8"));
    for (const runId of runIds.slice(0, 2)) await runScript("seal_record.py", "noise", join(fx.reports, runId));
    return readBytes(ledger);
  };

  const archive = async (...extra: string[]): Promise<[number, JsonValue]> => {
    const [rc, out, err] = await runScript("seal_record.py", "archive", state, ...extra);
    return [rc, jsonOrErr(out, err)];
  };

  test("test_a_grown_seal_starts_with_all_five_looks", async () => {
    const before = await spend("holdout-a", "holdout-b", "holdout-c");
    setVersion(old + 1);
    let [rc, out] = await archive();
    assertEqual(rc, 0, String(out));
    const archiveFile = join(state, "datasets", `holdout-looks-v${old}.jsonl`);
    assertEqual(readBytes(archiveFile), before);
    assertEqual(readBytes(ledger), "");
    assertEqual([at(out, "looks"), at(out, "from_version"), at(out, "dataset_version")], [4, old, old + 1]);
    // The old seal's record moves aside, so show agrees with the new seal.
    assertFalse(existsSync(join(fx.reports, "holdout-seal.json")));
    const oldRecord = join(fx.reports, `holdout-seal-v${old}.json`);
    assertEqual(at(loads(readText(oldRecord)), "noise_runs"), ["holdout-a", "holdout-b"]);
    const [, showOut] = await runScript("seal_record.py", "show", fx.reports);
    assertEqual(at(loads(showOut), "exists"), false);
    // A second call finds an empty ledger: nothing to archive.
    [rc, out] = await archive();
    assertEqual([rc, at(out, "archived")], [0, false], String(out));
    assertIn("nothing to archive", at(out, "notes", 0));
    assertIsNone(at(out, "seal_record"));
    assertEqual(readBytes(archiveFile), before);
  });

  const assertUnchanged = (ledgerBytes: string, recordBytes: string, files: Map<string, string>): void => {
    assertEqual(readBytes(ledger), ledgerBytes);
    assertEqual(readBytes(join(fx.reports, "holdout-seal.json")), recordBytes);
    const datasets = join(state, "datasets");
    assertEqual(sortedStrs(readdirSync(datasets)), sortedStrs(["cases", "dataset.yaml", "holdout-looks.jsonl", ...files.keys()]));
    for (const [name, body] of files) assertEqual(readBytes(join(datasets, name)), body, name);
    assertEqual(sortedStrs(readdirSync(fx.reports).filter((n) => isFile(join(fx.reports, n)))), ["holdout-seal.json"]);
  };

  test("test_refusals_change_nothing", async () => {
    const before = await spend("holdout-a", "holdout-b");
    const recordBytes = readBytes(join(fx.reports, "holdout-seal.json"));
    const mine = `holdout-looks-v${old}.jsonl`;
    const higher = `holdout-looks-v${old + 1}.JSONL`;
    const cases: [string, number, Map<string, string>, string[], string][] = [
      ["no bump", old, new Map<string, string>(), [], "not above"],
      ["an archive of other bytes exists", old + 1, new Map([[mine, "theirs\n"]]), [], "already exists"],
      ["a higher archive, in another case", old + 1, new Map([[higher, "x\n"]]), [], "not above"],
      ["--from-version below the manifests", old + 1, new Map<string, string>(), ["--from-version", String(old - 1)], "not the old"],
      ["--from-version above the manifests", old + 3, new Map<string, string>(), ["--from-version", String(old + 1)], "not the old"],
    ];
    await subTests(([label]) => label, cases, async ([, version, files, extra, says]) => {
      setVersion(version);
      for (const [name, body] of files) writeFileSync(join(state, "datasets", name), Buffer.from(body, "latin1"));
      const [rc, out] = await archive(...extra);
      assertEqual(rc, 2, String(out));
      assertIn(says, at(out, "error"));
      assertUnchanged(before, recordBytes, files);
      for (const name of files.keys()) unlinkSync(join(state, "datasets", name));
    });
  });

  test("test_a_run_without_a_manifest_may_be_this_seals_look", async () => {
    await spend("holdout-a", "holdout-b");
    for (const runId of ["holdout-gone", ".."]) {
      appendFileSync(ledger, dumps(pd({ run_id: runId, mode: "holdout", reason: "run" })) + "\n", "utf8");
    }
    const before = readBytes(ledger);
    writeFileSync(join(state, "manifest.yaml"), dumps(pd({ dataset_version: old + 5 })), "utf8");
    setVersion(old + 1);
    let [rc, out] = await archive();
    assertEqual(rc, 2, String(out));
    assertIn("holdout-gone", at(out, "error"));
    assertIn("'..'", at(out, "error"));
    assertEqual(readBytes(ledger), before);
    [rc, out] = await archive("--from-version", String(old));
    assertEqual(rc, 0, String(out));
    assertEqual(readBytes(ledger), "");
  });

  test("test_a_symlinked_ledger_is_refused", async () => {
    const before = await spend("holdout-a");
    const real = join(state, "datasets", "real.jsonl");
    renameSync(ledger, real);
    symlinkSync(real, ledger);
    setVersion(old + 1);
    const [rc, out] = await archive();
    assertEqual(rc, 2, String(out));
    assertIn("symlink", at(out, "error"));
    assertEqual(readBytes(real), before);
  });

  test("test_an_archive_cut_off_midway_is_finished_by_a_rerun", async () => {
    const before = await spend("holdout-a", "holdout-b");
    const recordBytes = readBytes(join(fx.reports, "holdout-seal.json"));
    const archiveFile = join(state, "datasets", `holdout-looks-v${old}.jsonl`);
    writeFileSync(archiveFile, Buffer.from(before, "latin1")); // cut off after the copy
    setVersion(old + 1);
    let [rc, out] = await archive();
    assertEqual(rc, 0, String(out));
    assertIn("finished it", dumps(at(out, "notes")));
    assertEqual([readBytes(archiveFile), readBytes(ledger)], [before, ""]);
    // Cut off after emptying the ledger: the record is still moved.
    const moved = join(fx.reports, `holdout-seal-v${old}.json`);
    renameSync(moved, join(fx.reports, "holdout-seal.json"));
    [rc, out] = await archive();
    assertEqual([rc, at(out, "archived")], [0, false], String(out));
    assertEqual(readBytes(moved), recordBytes);
    assertFalse(existsSync(join(fx.reports, "holdout-seal.json")));
  });

  test("test_a_dataset_yaml_without_one_plain_version_is_refused", async () => {
    const before = await spend("holdout-a");
    writeFileSync(join(state, "datasets", "dataset.yaml"), "dataset_version: '7'\n", "utf8");
    const [rc, out] = await archive();
    assertEqual(rc, 2, String(out));
    assertIn("plain", at(out, "error"));
    assertEqual(readBytes(ledger), before);
  });

  test("test_unseal_lines_alone_need_from_version", async () => {
    writeFileSync(ledger, dumps(pd({ date: "2026-11-25", mode: "unseal", reason: "x" })) + "\n", "utf8");
    setVersion(4);
    let [rc, out] = await archive();
    assertEqual(rc, 2, String(out));
    assertIn("--from-version", at(out, "error"));
    [rc, out] = await archive("--from-version", "3");
    assertEqual(rc, 0, String(out));
    assertTrue(existsSync(join(state, "datasets", "holdout-looks-v3.jsonl")));
    assertIsNone(at(out, "seal_record"));
  });

  test("test_archive_flags_belong_to_archive", async () => {
    const [rc, , err] = await runScript("seal_record.py", "show", fx.reports, "--from-version", "3");
    assertEqual(rc, 2);
    assertIn("archive's only", err);
  });
});

// #157: the grow path names the archive, and who runs it.
describe("TestGenerateArchivesAGrownSeal", () => {
  test("test_generate_points_to_the_archive_step", () => {
    const skill = readText(join(ROOT, "skills", "generate", "SKILL.md"));
    const ref = readText(join(ROOT, "skills", "generate", "references", "label-lifecycle.md"));
    assertIn("evalup seal-record archive", skill);
    assertIn("## Growing a seal already looked at", ref);
    assertIn("evalup seal-record archive <state-dir>` yourself", ref);
  });
});

describe("TestClusterFailures", () => {
  const { makeRun } = runFixture();

  test("test_groups_failing_rows_and_counts_the_population", async () => {
    const runDir = makeRun("regression-x", "regression");
    const rows = splitlines(readText(join(runDir, "verdicts.jsonl"))).filter((l) => strip(l)).map((l) => loads(l));
    const base = dictWith(rows[0], { set: "full", canary: false, gating: true, failed_turn: null });
    const failAnswer = dictWith(at(base, "layers"), { answer: "fail" });
    const failRoute = dictWith(at(base, "layers"), { routing: "fail" });
    const made = [
      dictWith(base, { case_id: "p1", verdict: "pass" }),
      dictWith(base, { case_id: "p2", verdict: "pass" }),
      dictWith(base, { case_id: "f1", verdict: "fail", layers: failAnswer }),
      dictWith(base, { case_id: "f2", verdict: "fail", layers: failRoute }),
      dictWith(base, { case_id: "f3", verdict: "fail", layers: failAnswer }),
      dictWith(base, { case_id: "canary", verdict: "fail", canary: true, layers: failAnswer }),
      dictWith(base, { case_id: "ungated", verdict: "fail", gating: false, layers: failAnswer }),
      dictWith(base, { case_id: "infra", verdict: "infra_error" }),
    ];
    writeFileSync(join(runDir, "verdicts.jsonl"), made.map((r) => dumps(r) + "\n").join(""), "utf8");
    const [rc, out] = await runScript("cluster_failures.py", runDir);
    assertEqual(rc, 0, out);
    const doc = loads(readText(join(runDir, "clusters.json")));
    assertEqual(at(doc, "population"), 5);
    assertEqual(at(doc, "source"), "cluster-failures");
    assertEqual(at(doc, "run_id"), "regression-x");
    const clusters = at(doc, "clusters") as JsonValue[];
    if (clusters.length !== 2) throw new Error(`ValueError: expected 2 clusters, got ${clusters.length}`);
    const [first, second] = clusters;
    assertEqual([at(first, "case_ids"), at(first, "layers")], [["f1", "f3"], ["answer"]]);
    assertEqual(at(first, "rate"), 0.4);
    assertEqual(at(second, "case_ids"), ["f2"]);
    assertEqual([at(first, "status"), at(first, "surface")], ["unconfirmed", null]);
    // Its own file is replaced on a second call.
    assertEqual((await runScript("cluster_failures.py", runDir))[0], 0);
    // F-321: what the population leaves out is said on stdout, and only there.
    assertEqual(at(loads(out), "note"), "left out of the population: 1 failing non-gating case(s) (ungated); " +
      "1 infra case(s) (infra); 1 canary case(s) that failed or hit infra (canary)");
    assertFalse(readText(join(runDir, "clusters.json")).includes("left out"));
  });

  /** The note and the written document for a run whose rows are `[case_id, verdict, gating?, canary?]`. */
  async function noteFor(name: string, cases: [string, string, boolean?, boolean?][]): Promise<[JsonValue, JsonValue]> {
    const runDir = makeRun(name, "regression");
    const base = loads(splitlines(readText(join(runDir, "verdicts.jsonl")))[0] as string);
    const made = cases.map(([id, verdict, gating = true, canary = false]) => dictWith(base, {
      case_id: id, verdict, gating, canary, set: "full", failed_turn: null,
      layers: dictWith(at(base, "layers"), { answer: verdict === "fail" ? "fail" : "pass" }),
    }));
    writeFileSync(join(runDir, "verdicts.jsonl"), made.map((r) => dumps(r) + "\n").join(""), "utf8");
    const [rc, out] = await runScript("cluster_failures.py", runDir);
    assertEqual(rc, 0, out);
    return [at(loads(out), "note"), loads(readText(join(runDir, "clusters.json")))];
  }

  test("test_the_note_is_null_when_nothing_was_left_out", async () => {
    // A passing non-gating case or canary, and an unscored or skipped one, is no failure left out.
    const [note, doc] = await noteFor("regression-n0", [["p", "pass"], ["f", "fail"], ["cap", "pass", false],
      ["can", "pass", false, true], ["u", "unscored"], ["s", "skipped"]]);
    assertEqual(note, null);
    assertEqual([at(doc, "population"), at(doc, "clusters", 0, "case_ids")], [2, ["f"]]);
  });

  test("test_the_note_on_an_empty_population", async () => {
    const empty = "no gating, non-canary pass/fail row: nothing to cluster";
    assertEqual((await noteFor("regression-n1", [["u", "unscored"]]))[0], empty);
    const [note, doc] = await noteFor("regression-n2", [["cap", "fail", false], ["down", "infra_incomplete"]]);
    assertEqual(note, `${empty}; left out of the population: 1 failing non-gating case(s) (cap); ` +
      "1 infra case(s) (down)");
    assertEqual([at(doc, "population"), at(doc, "clusters")], [0, []]);
  });

  test("test_the_note_caps_its_ids_and_names_a_case_once", async () => {
    const seven = [1, 2, 3, 4, 5, 6, 7].map((i): [string, string, boolean] => [`cap-${i}`, "fail", false]);
    const [note] = await noteFor("regression-n3", [["p", "pass"], ...seven, ["i1", "infra_error", false],
      ["can", "infra_error", false, true]]);
    assertEqual(note, "left out of the population: 7 failing non-gating case(s) (cap-1, cap-2, cap-3, cap-4, cap-5, " +
      "and 2 more); 1 infra case(s) (i1); 1 canary case(s) that failed or hit infra (can)");
  });

  test("test_an_answered_file_of_its_own_is_kept", async () => {
    // optimize records the owner's `real` in the fallback's file (F-319); a second call must not lose it.
    const reg = makeRun("regression-a", "regression");
    for (const status of ["real", "label_suspect"]) {
      const answered = pd({ schema_version: 1, run_id: "regression-a", source: "cluster-failures",
        clusters: [{ id: "c1", status }] });
      writeFileSync(join(reg, "clusters.json"), dumps(answered), "utf8");
      const [rc, out] = await runScript("cluster_failures.py", reg);
      assertEqual(rc, 2, out);
      assertEqual(loads(readText(join(reg, "clusters.json"))), answered);
    }
  });

  test("test_refuses_a_holdout_run_and_an_analyze_file", async () => {
    const holdout = makeRun("holdout-x", "holdout");
    let [rc, out] = await runScript("cluster_failures.py", holdout);
    assertEqual(rc, 2, out);
    assertIn("sealed", at(loads(out), "error"));
    assertFalse(existsSync(join(holdout, "clusters.json")));

    const reg = makeRun("regression-y", "regression");
    const theirs = pd({ schema_version: 1, run_id: "regression-y", clusters: [{ id: "k1", status: "real" }] });
    writeFileSync(join(reg, "clusters.json"), dumps(theirs), "utf8");
    [rc, out] = await runScript("cluster_failures.py", reg);
    assertEqual(rc, 2, out);
    assertIn("analyze wrote it", at(loads(out), "error"));
    assertEqual(loads(readText(join(reg, "clusters.json"))), theirs);
    assertEqual((await runScript("cluster_failures.py", reg, "--force"))[0], 0);
  });

  test("test_refuses_a_run_that_did_not_finish", async () => {
    const reg = makeRun("regression-z", "regression");
    rewrite(join(reg, "results.json"), (d) => updateIn(at(d, "summary") as Dict, { status: "running" }));
    const [rc, out] = await runScript("cluster_failures.py", reg);
    assertEqual(rc, 2, out);
  });
});

// The skill names each script where it used to do the step by hand.
describe("TestOptimizeCallsThem", () => {
  test("test_optimize_uses_the_scripts_not_git_or_hand_edits", async () => {
    const dir = join(ROOT, "skills", "optimize");
    const text = readText(join(dir, "SKILL.md")) + readText(join(dir, "references", "special-cases.md"));
    await withSubTests(async (subTest) => {
      for (const call of ["evalup candidate begin", "evalup candidate diff", "evalup candidate revert",
        "evalup candidate gate", "evalup seal-record noise", "evalup seal-record candidate", "evalup seal-record keep",
        "evalup seal-record show", "evalup seal-record archive", "evalup cluster-failures"]) {
        await subTest(`call=${call}`, () => assertIn(call, text));
      }
      for (const gone of ["git -C <app> checkout", "git hash-object", "git -C <app> rev-parse"]) {
        await subTest(`gone=${gone}`, () => assertNotIn(gone, text));
      }
    });
  });
});
