// write_artifact (#106): findings.md and report.md without the Write tool. Ported from tests/test_write_artifact.py
// (stage 6, lane 6).
//
// A skill run in a Claude Code subagent is refused Write on those two names, so it writes a draft and hands it to
// this script. The script's one promise is that it lands a Markdown file inside the state location and nowhere
// else: these tests pin the containment, both input paths and the replace semantics.
//
// The Python's skipUnless(hasattr(os, "symlink")) is gone: every POSIX system has symlinks, so it never skipped.
import { beforeEach, describe, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type JsonValue, loads } from "../scripts/_pyjson.ts";
import { sortedStrs } from "../scripts/_pystr.ts";
import { ROOT, type RunResult, cli, run, useCleanups } from "./support/proc.ts";
import { assertEqual, assertFalse, assertIn, assertTrue, subTests } from "./support/assert.ts";
import { at } from "./twins.ts";

const SCRIPT = join(ROOT, "scripts", "write_artifact.py");
const BIN = join(ROOT, "bin", "evalup");

function runWA(argv: string[], stdin: string | null = null, exe: string | null = null): Promise<RunResult> {
  const cmd = exe !== null ? [exe, ...argv] : [...cli(SCRIPT), ...argv];
  return run(cmd, stdin === null ? {} : { input: stdin });
}

/** Bytes as a latin1 string, one char per byte: support/assert.ts's assertEqual does not compare two Uint8Arrays
 * by value (equal bytes fail), so `assertEqual(read_bytes(), raw)` compares these instead. */
function bytesText(b: Uint8Array): string {
  return Buffer.from(b).toString("latin1");
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** WriteArtifactTest's setUp and helpers, for a `describe`. */
function writeArtifactFixture() {
  const cleanups = useCleanups();
  const fx = { base: "", state: "", drafts: "" };
  beforeEach(() => {
    const tmp = mkdtempSync(join(tmpdir(), "evalup-wa-"));
    cleanups.add(() => rmSync(tmp, { recursive: true, force: true }));
    fx.base = realpathSync(tmp);
    fx.state = join(fx.base, ".evalup");
    mkdirSync(fx.state);
    fx.drafts = join(fx.state, "drafts");
    mkdirSync(fx.drafts);
  });
  const draft = (text: string, name = "findings.txt"): string => {
    const path = join(fx.drafts, name);
    writeFileSync(path, text, "utf8");
    return path;
  };
  const ok = (proc: RunResult): JsonValue => {
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    return loads(proc.stdout);
  };
  const refused = (proc: RunResult, phrase: string): void => {
    assertEqual(proc.code, 2, proc.stdout + proc.stderr);
    assertIn(phrase, at(loads(proc.stdout), "error"));
  };
  return { fx, draft, ok, refused };
}

describe("TestInput", () => {
  const { fx, draft, ok, refused } = writeArtifactFixture();

  test("test_from_a_draft_writes_it_verbatim", async () => {
    const text = "# Findings\n\n- F1 no OOS route — café\n";
    const src = draft(text);
    const out = ok(await runWA(["--state-dir", fx.state, "findings.md", "--from", src]));
    const dest = join(fx.state, "findings.md");
    assertEqual(readFileSync(dest, "utf8"), text);
    assertEqual(out, { wrote: dest, bytes: Buffer.byteLength(text, "utf8"), replaced: false, moved: false });
    assertTrue(existsSync(src), "without --move the draft stays");
  });

  test("test_a_crlf_draft_keeps_its_bytes", async () => {
    const raw = Buffer.from("# T\r\n\r\nline\r\n", "latin1");
    const src = join(fx.drafts, "findings.txt");
    writeFileSync(src, raw);
    const out = ok(await runWA(["--state-dir", fx.state, "findings.md", "--from", src]));
    assertEqual(bytesText(readFileSync(join(fx.state, "findings.md"))), bytesText(raw));
    assertEqual(at(out, "bytes"), raw.length);
  });

  test("test_a_draft_that_is_not_utf8_is_exit_2", async () => {
    const src = join(fx.drafts, "findings.txt");
    writeFileSync(src, Buffer.from([0xff, 0xfe, ...Buffer.from(" bad", "latin1")]));
    refused(await runWA(["--state-dir", fx.state, "findings.md", "--from", src]), "not valid utf-8");
    assertFalse(existsSync(join(fx.state, "findings.md")));
  });

  test("test_stdin_writes_it_verbatim", async () => {
    const text = "# Report\r\n\r\nkeeps CRLF\r\n";
    ok(await runWA(["--state-dir", fx.state, "findings.md"], text));
    assertEqual(bytesText(readFileSync(join(fx.state, "findings.md"))), bytesText(Buffer.from(text, "utf8")));
  });

  test("test_move_deletes_the_draft_after_writing", async () => {
    const src = draft("# R\n", "report.txt");
    const out = ok(await runWA(["--state-dir", fx.state, "reports/r1/report.md", "--from", src, "--move"]));
    assertTrue(at(out, "moved"));
    assertFalse(existsSync(src));
    assertEqual(readFileSync(join(fx.state, "reports", "r1", "report.md"), "utf8"), "# R\n");
  });

  test("test_move_deletes_only_a_draft", async () => {
    // --move is an unlink under a pre-approved command, so it is held to <state>/drafts/: never a run's record,
    // never a file outside.
    const record = join(fx.state, "reports", "r1", "results.json");
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, "{}\n", "utf8");
    const outside = join(fx.base, "secret.txt");
    writeFileSync(outside, "keep\n", "utf8");
    const loose = join(fx.state, "notes.txt");
    writeFileSync(loose, "keep\n", "utf8");
    await subTests((src) => `src=${basename(src)}`, [record, outside, loose], async (src) => {
      refused(await runWA(["--state-dir", fx.state, "findings.md", "--from", src, "--move"]), "deletes only a draft");
      assertTrue(existsSync(src));
      assertFalse(existsSync(join(fx.state, "findings.md")));
    });
  });

  test("test_move_refuses_a_symlinked_draft", async () => {
    const target = join(fx.base, "secret.txt");
    writeFileSync(target, "keep\n", "utf8");
    const link = join(fx.drafts, "findings.txt");
    symlinkSync(target, link);
    refused(await runWA(["--state-dir", fx.state, "findings.md", "--from", link, "--move"]), "deletes only a draft");
    assertTrue(lstatSync(link).isSymbolicLink());
    assertTrue(existsSync(target));
  });

  test("test_move_refuses_a_drafts_dir_that_leads_out", async () => {
    rmSync(join(fx.drafts, "findings.txt"), { force: true });
    rmdirSync(fx.drafts);
    const outside = join(fx.base, "elsewhere");
    mkdirSync(outside);
    const victim = join(outside, "findings.txt");
    writeFileSync(victim, "keep\n", "utf8");
    symlinkSync(outside, fx.drafts);
    refused(await runWA(["--state-dir", fx.state, "findings.md", "--from", join(fx.drafts, "findings.txt"), "--move"]),
      "deletes only a draft");
    assertTrue(existsSync(victim));
  });

  test("test_move_without_from_is_refused", async () => {
    refused(await runWA(["--state-dir", fx.state, "findings.md", "--move"], "x\n"), "--move needs --from");
  });

  test("test_empty_text_is_refused_and_nothing_written", async () => {
    await subTests("text", ["", "  \n\n"], async (text) => {
      refused(await runWA(["--state-dir", fx.state, "findings.md"], text), "empty");
      assertFalse(existsSync(join(fx.state, "findings.md")));
    });
  });

  test("test_missing_draft_is_exit_2", async () => {
    refused(await runWA(["--state-dir", fx.state, "findings.md", "--from", join(fx.drafts, "nope.txt")]), "bad input");
  });

  test("test_draft_that_is_the_destination_is_refused", async () => {
    const dest = join(fx.state, "findings.md");
    writeFileSync(dest, "old\n", "utf8");
    refused(await runWA(["--state-dir", fx.state, "findings.md", "--from", dest]), "same file");
    assertEqual(readFileSync(dest, "utf8"), "old\n");
  });

  test("test_through_the_dispatcher", async () => {
    const src = draft("# F\n");
    ok(await runWA(["write-artifact", "--state-dir", fx.state, "findings.md", "--from", src], null, BIN));
    assertTrue(isFile(join(fx.state, "findings.md")));
  });
});

describe("TestOverwrite", () => {
  const { fx, ok } = writeArtifactFixture();

  test("test_an_existing_file_is_replaced_whole_and_says_so", async () => {
    const dest = join(fx.state, "findings.md");
    writeFileSync(dest, "old text that is longer than the new\n", "utf8");
    chmodSync(dest, 0o640);
    const out = ok(await runWA(["--state-dir", fx.state, "findings.md"], "new\n"));
    assertTrue(at(out, "replaced"));
    assertEqual(readFileSync(dest, "utf8"), "new\n");
    assertEqual(statSync(dest).mode & 0o777, 0o640, "a replaced file keeps its mode");
  });

  test("test_a_new_file_gets_the_umask_mode_not_mkstemps_0600", async () => {
    ok(await runWA(["--state-dir", fx.state, "findings.md"], "x\n"));
    const umask = process.umask();
    assertEqual(statSync(join(fx.state, "findings.md")).mode & 0o777, 0o666 & ~umask);
  });

  test("test_no_temp_file_is_left_behind", async () => {
    ok(await runWA(["--state-dir", fx.state, "findings.md"], "x\n"));
    assertEqual(sortedStrs(readdirSync(fx.state)), ["drafts", "findings.md"]);
  });
});

describe("TestContainment", () => {
  const { fx, draft, ok, refused } = writeArtifactFixture();
  const assertNothingOutside = (): void => {
    assertEqual(sortedStrs(readdirSync(fx.base)), [".evalup"]);
  };

  test("test_parent_traversal_is_refused", async () => {
    refused(await runWA(["--state-dir", fx.state, "../findings.md"], "x\n"), "outside the state location");
    assertNothingOutside();
  });

  test("test_absolute_path_outside_is_refused", async () => {
    refused(await runWA(["--state-dir", fx.state, join(fx.base, "findings.md")], "x\n"), "outside the state location");
    assertNothingOutside();
  });

  test("test_absolute_path_inside_is_allowed", async () => {
    ok(await runWA(["--state-dir", fx.state, join(fx.state, "findings.md")], "x\n"));
  });

  test("test_the_state_dir_itself_is_refused", async () => {
    refused(await runWA(["--state-dir", fx.state, "."], "x\n"), "outside the state location");
  });

  test("test_a_sibling_with_the_same_prefix_is_outside", async () => {
    mkdirSync(join(fx.base, ".evalup-old"));
    refused(await runWA(["--state-dir", fx.state, "../.evalup-old/findings.md"], "x\n"), "outside the state location");
  });

  test("test_a_symlinked_directory_leading_out_is_refused", async () => {
    const outside = join(fx.base, "elsewhere");
    mkdirSync(outside);
    symlinkSync(outside, join(fx.state, "reports"));
    refused(await runWA(["--state-dir", fx.state, "reports/report.md"], "x\n"), "outside the state location");
    assertEqual(readdirSync(outside), []);
  });

  test("test_a_symlinked_file_leading_out_is_refused", async () => {
    const target = join(fx.base, "victim.md");
    writeFileSync(target, "keep\n", "utf8");
    symlinkSync(target, join(fx.state, "findings.md"));
    refused(await runWA(["--state-dir", fx.state, "findings.md"], "x\n"), "outside the state location");
    assertEqual(readFileSync(target, "utf8"), "keep\n");
  });

  test("test_a_md_symlink_to_a_record_inside_is_refused", async () => {
    const record = join(fx.state, "results.json");
    writeFileSync(record, "{}\n", "utf8");
    symlinkSync(record, join(fx.state, "findings.md"));
    refused(await runWA(["--state-dir", fx.state, "findings.md"], "x\n"), "not a .md file");
    assertEqual(readFileSync(record, "utf8"), "{}\n");
  });

  test("test_a_symlinked_state_dir_is_refused", async () => {
    // It was followed until 0.6.0. A project can ship its state location as a link.
    const link = join(fx.base, "state-link");
    symlinkSync(fx.state, link);
    refused(await runWA(["--state-dir", link, "findings.md"], "x\n"), "is a symlink");
    assertFalse(isFile(join(fx.state, "findings.md")));
  });

  test("a candidate's reflection.md and outcome.md are written", async () => {
    for (const [name, id] of [["reflection.md", "c1"], ["outcome.md", "c1"], ["outcome.md", "2026-12-26_b.v2"]] as const) {
      const dest = join(fx.state, "candidates", id, name);
      const src = draft("# Kept\n", "candidate.txt");
      const out = ok(await runWA(["--state-dir", fx.state, `candidates/${id}/${name}`, "--from", src, "--move"]));
      assertEqual(out, { wrote: dest, bytes: 7, replaced: false, moved: true });
      assertEqual(readFileSync(dest, "utf8"), "# Kept\n");
    }
    const abs = join(fx.state, "candidates", "c1", "outcome.md");
    assertTrue(at(ok(await runWA(["--state-dir", fx.state, abs], "again\n")), "replaced"));
    assertEqual(readFileSync(abs, "utf8"), "again\n");
    // A link above the state location is not one on the way from it: macOS's /tmp is such a link.
    const alias = join(fx.base, "alias");
    symlinkSync(fx.base, alias);
    const viaAlias = join(alias, ".evalup", "candidates", "c1", "outcome.md");
    ok(await runWA(["--state-dir", fx.state, viaAlias], "third\n"));
    assertEqual(readFileSync(abs, "utf8"), "third\n");
  });

  test("everything else under candidates/ is refused", async () => {
    const dir = join(fx.state, "candidates", "c1");
    mkdirSync(join(dir, "before", "prompts"), { recursive: true });
    const kept = ["before.json", "diff.patch", "holdout-gate.json", "before/system.md", "before/outcome.md",
      "before/prompts/reflection.md"];
    for (const name of kept) writeFileSync(join(dir, name), "keep\n", "utf8");
    const before = sortedStrs(readdirSync(join(fx.state, "candidates"), { recursive: true }) as string[]);
    await subTests("dest", [...kept.map((name) => `candidates/c1/${name}`), "candidates/c1/notes.md",
      "candidates/c1/Outcome.md", "candidates/c1/outcome.md.md", "candidates/c1/deep/outcome.md", "candidates/outcome.md",
      "candidates/c1", "candidates/.c1/outcome.md", "candidates/a..b/outcome.md", "candidates/a b/outcome.md",
      "candidates/x/../c1/outcome.md", "candidates/../candidates/c1/outcome.md", "reports/../candidates/c1/outcome.md",
      "work/candidates/c1/outcome.md", `${fx.state}/candidates/x/../c1/outcome.md`], async (dest) => {
      refused(await runWA(["--state-dir", fx.state, dest], "x\n"), "refused: ");
    });
    assertEqual(sortedStrs(readdirSync(join(fx.state, "candidates"), { recursive: true }) as string[]), before);
    for (const name of kept) assertEqual(readFileSync(join(dir, name), "utf8"), "keep\n");
  });

  test("a symlink never leads to or from a candidate's file", async () => {
    const candidates = join(fx.state, "candidates");
    const c1 = join(candidates, "c1");
    const outside = join(fx.base, "elsewhere");
    for (const dir of [c1, outside, join(fx.state, "reports")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(fx.state, "findings.md"), "keep\n", "utf8");
    symlinkSync(c1, join(candidates, "linked"));
    symlinkSync(outside, join(candidates, "out"));
    symlinkSync(fx.state, join(candidates, "loop"));
    symlinkSync(join(fx.state, "findings.md"), join(c1, "reflection.md"));
    symlinkSync(join(c1, "outcome.md"), join(fx.state, "reports", "report.md"));
    await subTests("dest", ["candidates/linked/outcome.md", "candidates/out/outcome.md", "candidates/c1/reflection.md",
      "candidates/loop/candidates/c1/outcome.md", "reports/report.md"], async (dest) => {
      refused(await runWA(["--state-dir", fx.state, dest], "x\n"), "refused: ");
      refused(await runWA(["--state-dir", fx.state, join(fx.state, dest)], "x\n"), "refused: ");
    });
    assertFalse(existsSync(join(c1, "outcome.md")));
    assertEqual(readdirSync(outside), []);
    assertEqual(readFileSync(join(fx.state, "findings.md"), "utf8"), "keep\n");
  });

  test("test_only_markdown_is_written", async () => {
    await subTests("dest", ["reports/r1/results.json", "datasets/cases.yaml", "findings.txt", "findings.md.bak"],
      async (dest) => {
        refused(await runWA(["--state-dir", fx.state, dest], "x\n"), "not a .md file");
      });
  });

  test("test_a_directory_named_like_markdown_is_refused", async () => {
    mkdirSync(join(fx.state, "odd.md"));
    refused(await runWA(["--state-dir", fx.state, "odd.md"], "x\n"), "not a regular file");
  });

  test("test_a_missing_state_dir_is_refused", async () => {
    refused(await runWA(["--state-dir", join(fx.base, "nope"), "findings.md"], "x\n"), "not a directory");
    assertNothingOutside();
  });
});
