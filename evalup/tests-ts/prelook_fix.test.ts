// prelook_fix's tests, ported from the Python suite (stage 6): a recorded fix to a sealed holdout before its first
// look, and the seal's templates listed by id and hash only (#99). Some call scripts/prelook_fix.ts in-process
// through main() (and run_cases.sha256_of on what it wrote, and _rubric); the rest start it as a subprocess.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  cpSync,
  openSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { scriptArgv } from "../scripts/_common.ts";
import { type JsonValue, PyDict, type PyTuple, dumps, items, keys, loads, pyEq, tuple } from "../scripts/_pyjson.ts";
import { LOCK_EX, LOCK_NB, type Libc, flock, lockLibc } from "../scripts/_flock.ts";
import { pyRepr, readText, splitlines } from "../scripts/_pystr.ts";
import { rubricFindings } from "../scripts/_rubric.ts";
import { main, writeAll } from "../scripts/prelook_fix.ts";
import { sha256Of } from "../scripts/run_cases.ts";
import {
  assertEqual,
  assertFalse,
  assertIn,
  assertNotIn,
  assertRegex,
  assertTrue,
  failTest,
  subTests,
} from "./support/assert.ts";
import { type Child, cli, reapAll, run, start } from "./support/proc.ts";
import { SCRIPTS, at, captureMain, jd } from "./twins.ts";

/** Root ignores directory permissions (the Python test's skipIf). */
const IS_ROOT = typeof process.geteuid === "function" && process.geteuid() === 0;

const OLD_PATTERN = "/\\d{4}-\\d{2}-\\d{2}/";
const NEW_PATTERN = "/\\d{4}-\\d{2}-\\d{2}( ?[-–] ?\\d{4}-\\d{2}-\\d{2})?/";
const SEALED_INPUT = "SEALED-QUESTION-about-the-quarterly-roster";
const SEALED_ORACLE = "SEALED-ORACLE-FACT-42";

function caseYaml(
  caseId: string,
  split: string[],
  mustContain: string[],
  tools: string[],
  { review = "accepted", message = "How many shifts this week?", template = "t_shifts" } = {},
): string {
  return `# a comment the rewrite drops
id: ${caseId}
schema_version: 1
split: [${split.join(", ")}]
test_type: MFT
template_id: ${template}
instantiation_params: {week: 1}
review: {status: ${review}, by: owner, at: 2026-11-20}
input:
  message: "${message}"
expect:
  answer:
    must_contain: ${dumps(mustContain)}
  tools:
    subset: ${dumps(tools)}
gating: true
notes: ""
`;
}

describe("TestPrelookFix", () => {
  let tmp: string;
  let state: string;
  let fix: PyDict;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-twin-"));
    state = join(tmp, ".evalup");
    const d = join(state, "datasets");
    mkdirSync(join(d, "templates"), { recursive: true });
    writeFileSync(join(state, "adapter.yaml"), "schema_version: 1\n");
    writeFileSync(join(state, "profile.yaml"), "schema_version: 1\ncapability_matrix: {}\n");
    // c-train already carries the fix (its review fixed it by hand).
    writeFileSync(join(d, "c-train.yaml"), caseYaml("c-train", ["full", "smoke"], [NEW_PATTERN], ["get_shifts"]));
    writeFileSync(join(d, "c-train2.yaml"), caseYaml("c-train2", ["full"], [OLD_PATTERN], ["get_shifts", "search"]));
    writeFileSync(
      join(d, "c-pending.yaml"),
      caseYaml("c-pending", ["full"], [NEW_PATTERN], ["get_shifts"], { review: "pending" }),
    );
    writeFileSync(
      join(d, "c-ho1.yaml"),
      caseYaml("c-ho1", ["holdout"], [OLD_PATTERN], ["get_shifts", "search"], {
        review: "pending",
        message: SEALED_INPUT,
        template: "ho_shifts",
      }),
    );
    writeFileSync(
      join(d, "c-ho2.yaml"),
      caseYaml("c-ho2", ["holdout"], ["unrelated"], ["get_shifts"], {
        review: "pending",
        message: SEALED_INPUT,
        template: "ho_shifts",
      }),
    );
    writeFileSync(join(d, "templates", "ho_shifts.yaml"), `oracle: {fact: ${SEALED_ORACLE}}\ntuples: [{week: 1}]\n`);
    writeFileSync(join(d, "templates", "t_shifts.yaml"), "oracle: {fact: open}\ntuples: [{week: 1}]\n");
    writeFileSync(join(d, "dataset.yaml"), "schema_version: 1\ndataset_version: 3   # bumped on review\ncases: 5\n");
    fix = jd(
      dumps(
        new PyDict<JsonValue>([
          ["statement", "the date check rejects a correct range answer; accept an optional second date"],
          ["op", "replace_item"],
          ["path", "expect.answer.must_contain"],
          ["from", OLD_PATTERN],
          ["to", NEW_PATTERN],
        ]),
      ),
    );
  });

  afterEach(async () => {
    // A lock test that failed can leave its paused apply waiting for `go`: reap it before its fixture goes (#253).
    await reapAll();
    rmSync(tmp, { recursive: true, force: true });
  });

  function runFix(...argv: string[]): { code: number; stdout: string } {
    return captureMain(() =>
      main([state, ...argv, "--transformation", dumps(fix), "--motivated-by", "c-train"]),
    );
  }

  function converted(): [PyDict<PyDict>, PyDict] {
    const p = Bun.spawnSync([...scriptArgv(join(SCRIPTS, "convert_suite.ts")), state], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(p.exitCode).toBe(0);
    const doc = loads(p.stdout.toString()) as PyDict;
    const cases = new PyDict<PyDict>();
    for (const c of doc.get("cases") as PyDict[]) cases.set(c.get("id") as string, c);
    return [cases, doc.get("manifest") as PyDict];
  }

  function withoutExpect(c: PyDict): PyDict {
    return new PyDict(items(c).filter(([k]) => k !== "expect"));
  }

  test("test_apply_fixes_every_split_and_records_hashes", () => {
    const [before] = converted();
    const { code, stdout } = runFix("--apply", "--approved-by", "the owner");
    expect(code).toBe(0);
    for (const sealedText of [SEALED_INPUT, SEALED_ORACLE, "quarterly"]) expect(stdout).not.toContain(sealedText);
    const doc = loads(stdout) as PyDict;
    expect(doc.get("applied")).toBe(true);
    expect((doc.get("changed") as PyDict[]).map((r) => r.get("id"))).toEqual(["c-ho1", "c-train2"]);
    expect(doc.get("sealed_changed")).toBe(1);
    expect(pyEq(doc.get("dataset_version"), jd('{"from": 3, "to": 4}'))).toBe(true);
    const [after, manifest] = converted();
    expect(at(after.get("c-ho1"), "expect", "answer", "must_contain")).toEqual([NEW_PATTERN]);
    expect(at(after.get("c-train2"), "expect", "answer", "must_contain")).toEqual([NEW_PATTERN]);
    for (const cid of ["c-train", "c-pending", "c-ho2"]) {
      expect(sha256Of(after.get(cid))).toBe(sha256Of(before.get(cid)));
    }
    // input and everything outside expect are untouched.
    for (const cid of ["c-ho1", "c-train2"]) {
      expect(pyEq(withoutExpect(after.get(cid) as PyDict), withoutExpect(before.get(cid) as PyDict))).toBe(true);
    }
    expect(manifest.get("dataset_version")).toBe(4);
    expect(manifest.get("cases")).toBe(5);
    const entries = manifest.get("prelook_fixes") as PyDict[];
    expect(entries.map((e) => e.get("case_id"))).toEqual(["c-ho1", "c-train2"]);
    const e = entries[0] as PyDict;
    expect(e.get("old_sha256")).toBe(sha256Of(before.get("c-ho1")));
    expect(e.get("new_sha256")).toBe(sha256Of(after.get("c-ho1")));
    expect(e.get("approved_by")).toBe("the owner");
    expect(e.get("motivated_by")).toBe("c-train");
    expect(pyEq(e.get("transformation"), fix)).toBe(true);
    expect(e.get("dataset_version")).toBe(4);
    expect(String(e.get("date"))).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
    expect(readFileSync(join(state, "datasets", "dataset.yaml"), "utf8")).toContain("# bumped on review");
  });

  /** Every file under datasets/, path to bytes (so a left-behind .tmp.<pid> shows as a new key). */
  function snapshot(): Map<string, string> {
    const out = new Map<string, string>();
    const d = join(state, "datasets");
    for (const name of readdirSync(d, { recursive: true }) as string[]) {
      const full = join(d, name);
      if (statSync(full).isFile()) out.set(name, readFileSync(full).toString("hex"));
    }
    return out;
  }

  // #246: a record text UTF-8 cannot encode reached dataset.yaml's write, last, after the case files were rewritten.
  test("test_a_record_text_utf8_cannot_encode_is_refused_before_any_write", () => {
    const before = snapshot();
    fix.set("statement", "accept a range \udcff");
    const { code, stdout } = runFix("--apply", "--approved-by", "the owner");
    expect(code).toBe(2);
    expect(stdout).toContain("nothing was written");
    expect(snapshot()).toEqual(before);
  });

  test("test_an_approver_that_is_not_valid_text_is_refused_before_any_write", () => {
    const before = snapshot();
    const { code } = runFix("--apply", "--approved-by", "own\udcffer");
    expect(code).toBe(2);
    expect(snapshot()).toEqual(before);
  });

  // #246: anything but an OSError in the write window (a Ctrl-C was Python's) restores, then is raised again.
  test("test_anything_thrown_in_the_write_window_restores_every_file", () => {
    const before = snapshot();
    function* writes(): Generator<[string, string]> {
      yield [join("datasets", "c-ho1.yaml"), "rewritten\n"];
      yield [join("datasets", "c-train2.yaml"), "rewritten\n"];
      throw new Error("interrupted");
    }
    expect(() => writeAll(state, writes())).toThrow("interrupted");
    expect(snapshot()).toEqual(before);
  });

  // #246: Bun ends the process at a signal with no exception to restore on, so the window holds them; one ignored
  // at start stays ignored after the release.
  test("test_the_write_window_holds_signals_and_keeps_an_inherited_ignore", () => {
    const script = join(tmp, "hold.ts");
    writeFileSync(
      script,
      `import { holdSignals } from ${JSON.stringify(join(SCRIPTS, "prelook_fix.ts"))};\n` +
        "const release = holdSignals();\n" +
        'process.kill(process.pid, "SIGINT"); process.kill(process.pid, "SIGTERM");\n' +
        'release(); process.kill(process.pid, "SIGHUP"); console.log("held");\n',
    );
    const p = Bun.spawnSync(["sh", "-c", `trap '' HUP; exec "$0" "$1"`, process.execPath, script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(p.stdout.toString()).toBe("held\n");
    expect(p.exitCode).toBe(0);
  });

  // #246: the restore rewrote the text it had read, so CRLF became LF and the umask set the mode.
  test("test_a_failed_write_restores_bytes_and_mode", () => {
    // Cases in a subdirectory, dataset.yaml's directory read-only: the case files are written, then dataset.yaml
    // fails.
    const d = join(state, "datasets");
    mkdirSync(join(d, "cases"));
    for (const name of readdirSync(d)) if (name.startsWith("c-")) renameSync(join(d, name), join(d, "cases", name));
    const sealed = join(d, "cases", "c-ho1.yaml");
    writeFileSync(sealed, readFileSync(sealed, "utf8").replaceAll("\n", "\r\n"));
    chmodSync(sealed, 0o600);
    const before = snapshot();
    chmodSync(d, 0o555);
    let out: { code: number; stdout: string };
    try {
      out = runFix("--apply", "--approved-by", "o");
    } finally {
      chmodSync(d, 0o755);
    }
    expect(out.code).toBe(2);
    expect(out.stdout).toContain("every file was restored");
    expect(snapshot()).toEqual(before);
    expect(statSync(sealed).mode & 0o7777).toBe(0o600);
    // #253: the failed apply let go of the dataset's lock. In-process, so a lock main left held (an fd it never
    // closed) would refuse this one: flock(2) conflicts between two opens in one process as between two processes.
    const again = runFix("--apply", "--approved-by", "o");
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('"applied": true');
  });

  /** prelook-fix --apply under `ulimit -f 4` (2 KiB in sh's 512-byte blocks) with SIGXFSZ ignored, so a write past
   * the limit comes back short and the next one fails; `readOnly` makes datasets/ (dataset.yaml, written last)
   * unwritable. */
  function runLimited(readOnly: boolean): { code: number | null; stdout: string } {
    const d = join(state, "datasets");
    if (readOnly) chmodSync(d, 0o555);
    try {
      const p = Bun.spawnSync(
        [
          "sh",
          "-c",
          "trap '' XFSZ; ulimit -f 4; exec \"$@\"",
          "sh",
          ...scriptArgv(join(SCRIPTS, "prelook_fix.ts")),
          state,
          "--apply",
          "--approved-by",
          "o",
          "--transformation",
          dumps(fix),
          "--motivated-by",
          "c-train",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      return { code: p.exitCode, stdout: String(p.stdout) };
    } finally {
      if (readOnly) chmodSync(d, 0o755);
    }
  }

  function tmpFilesLeft(): string[] {
    const d = join(state, "datasets");
    return (readdirSync(d, { recursive: true }) as string[]).filter((n) => n.includes(".tmp."));
  }

  // The #252 final review: the restore's one unchecked write came back short under a file-size limit, put back 1024
  // of 4300 bytes and said "every file was restored". Now a put-back writes every byte or fails, and a failed one is
  // named (COULD NOT RESTORE) with no temporary file left.
  test.skipIf(process.platform === "win32")("a short write in the restore is not called restored", () => {
    const d = join(state, "datasets");
    mkdirSync(join(d, "cases"));
    for (const name of readdirSync(d)) if (name.startsWith("c-")) renameSync(join(d, name), join(d, "cases", name));
    const sealed = join(d, "cases", "c-ho1.yaml");
    // A comment inside `expect:`, which the rewrite replaces: the fixed case fits under the limit, the original not.
    writeFileSync(sealed, readFileSync(sealed, "utf8").replace("expect:\n", `expect:\n  # ${"x".repeat(8192)}\n`));
    const out = runLimited(true);
    expect(out.code).toBe(2);
    expect(out.stdout).toContain("cannot write datasets/dataset.yaml");
    expect(out.stdout).not.toContain("every file was restored");
    expect(out.stdout).toContain("COULD NOT RESTORE");
    expect(out.stdout).toContain("c-ho1.yaml");
    expect(tmpFilesLeft()).toEqual([]);
  });

  // The #252 final review: the forward write (run_cases.atomicWrite) had the same unchecked write, so a case that
  // outgrew the limit was renamed into place cut short. Now it fails before the rename and the original stays.
  test.skipIf(process.platform === "win32")("a short forward write leaves the sealed case as it was", () => {
    const sealed = join(state, "datasets", "c-ho1.yaml");
    // A comment above `expect:`, which the rewrite keeps: the fixed case is as large as the original.
    writeFileSync(sealed, `# ${"x".repeat(8192)}\n${readFileSync(sealed, "utf8")}`);
    const before = snapshot();
    const out = runLimited(false);
    expect(out.code).toBe(2);
    expect(out.stdout).toContain("cannot write datasets/c-ho1.yaml (File too large); every file was restored");
    expect(snapshot()).toEqual(before);
    expect(tmpFilesLeft()).toEqual([]);
  });

  // The #252 verify: the mode was set before the bytes were written, and the write cleared setuid (04644 came back
  // 0644).
  test("test_a_failed_write_restores_the_setuid_bit", () => {
    const d = join(state, "datasets");
    mkdirSync(join(d, "cases"));
    for (const name of readdirSync(d)) if (name.startsWith("c-")) renameSync(join(d, name), join(d, "cases", name));
    const sealed = join(d, "cases", "c-ho1.yaml");
    chmodSync(sealed, 0o4644);
    if ((statSync(sealed).mode & 0o7777) !== 0o4644) return; // a filesystem that refuses setuid has nothing to lose
    const before = snapshot();
    chmodSync(d, 0o555);
    let out: { code: number; stdout: string };
    try {
      out = runFix("--apply", "--approved-by", "o");
    } finally {
      chmodSync(d, 0o755);
    }
    expect(out.code).toBe(2);
    expect(snapshot()).toEqual(before);
    expect(statSync(sealed).mode & 0o7777).toBe(0o4644);
  });

  test("test_the_opaque_rubric_id_is_a_legal_one", () => {
    expect(rubricFindings(jd('{"rubric_id": "ho-5e1d0c2a", "version": 1}'), "ho-5e1d0c2a")).toEqual([]);
  });

  // The rest of TestPrelookFix starts prelook_fix (and convert_suite) as a subprocess.
  async function runFixCli(argv: string[] = [], fixArg: PyDict | false | null = null): Promise<[number, string, string]> {
    const args = [...cli(join(SCRIPTS, "prelook_fix.py")), state, ...argv];
    if (fixArg !== false) args.push("--transformation", dumps(fixArg ?? fix), "--motivated-by", "c-train");
    const proc = await run(args, { timeoutS: 120, env: { EVALUP_NO_UV: "1" } });
    return [proc.code, proc.stdout, proc.stderr];
  }

  /** Every file under the state directory, path to bytes. */
  function snapshotState(): Map<string, string> {
    const out = new Map<string, string>();
    for (const name of readdirSync(state, { recursive: true }) as string[]) {
      const full = join(state, name);
      if (statSync(full).isFile()) out.set(full, readFileSync(full).toString("hex"));
    }
    return out;
  }

  function assertNoCaseText(out: string): void {
    for (const sealedText of [SEALED_INPUT, SEALED_ORACLE, "quarterly"]) assertNotIn(sealedText, out);
  }

  /** `dict(self.fix, **changes)`: a key already there keeps its place. */
  function fixWith(changes: [string, JsonValue][]): PyDict {
    const d = new PyDict<JsonValue>([...fix]);
    for (const [k, v] of changes) d.set(k, v);
    return d;
  }

  /** list.index(x), which raises when x is absent. */
  function index(xs: string[], x: string): number {
    const i = xs.indexOf(x);
    if (i < 0) throw new Error(`${pyRepr(x)} is not in list`);
    return i;
  }

  const errorOf = (out: string): JsonValue => at(loads(out), "error");

  test("test_only_the_expect_block_of_a_case_file_is_rewritten", async () => {
    // A diff of a sealed file must show the check, never the input.
    const path = join(state, "datasets", "c-ho1.yaml");
    const old = splitlines(readText(path));
    const [rc, out] = await runFixCli(["--apply", "--approved-by", "o"]);
    assertEqual(rc, 0, out);
    const neu = splitlines(readText(path));
    const start = index(old, "expect:");
    const end = index(old, "gating: true");
    assertEqual(neu.slice(0, start), old.slice(0, start));
    assertEqual(neu.slice(start + 1), old.slice(end));
    assertTrue((neu[start] ?? "").startsWith("expect: {"));
    assertIn(SEALED_INPUT, neu.slice(0, start).join("\n"));
    assertNotIn(SEALED_INPUT, neu[start] ?? failTest("list index out of range"));
  });

  test("test_a_second_fix_appends_and_bumps_again", async () => {
    let [rc, out] = await runFixCli(["--apply", "--approved-by", "owner"]);
    assertEqual(rc, 0, out);
    // The tool requirement a correct answer does not need; c-train lacks `search`, so it already carries the fix.
    const second = jd('{"statement": "a correct answer needs no search call", "op": "remove_item", ' +
      '"path": "expect.tools.subset", "value": "search"}');
    [rc, out] = await runFixCli(["--apply", "--approved-by", "owner"], second);
    assertEqual(rc, 0, out);
    const [after, manifest] = converted();
    assertEqual(at(after, "c-ho1", "expect", "tools", "subset"), ["get_shifts"]);
    assertEqual(at(manifest, "dataset_version"), 5);
    assertEqual((at(manifest, "prelook_fixes") as JsonValue[]).map((e) => at(e, "dataset_version")), [4, 4, 5, 5]);
  });

  test("test_refused_once_the_ledger_has_a_line", async () => {
    const ledger = join(state, "datasets", "holdout-looks.jsonl");
    await subTests("row", ['{"run_id": "holdout-20261122T100000Z", "reason": "run"}', "not even json"], async (row) => {
      writeFileSync(ledger, row + "\n");
      const before = snapshotState();
      for (const argv of [[], ["--apply", "--approved-by", "owner"]]) {
        const [rc, out, err] = await runFixCli(argv);
        assertEqual(rc, 2, out + err);
        assertIn("ledger", errorOf(out));
        assertIn("1 line", errorOf(out));
      }
      assertEqual(snapshotState(), before);
    });
  });

  test("test_an_override_ledger_cannot_hide_the_default_one", async () => {
    writeFileSync(join(state, "datasets", "holdout-looks.jsonl"), '{"run_id": "holdout-20261122T100000Z"}\n');
    let [rc, out] = await runFixCli(["--holdout-ledger", "datasets/other.jsonl"]);
    assertEqual(rc, 2, out);
    assertIn("1 line", errorOf(out));
    unlinkSync(join(state, "datasets", "holdout-looks.jsonl"));
    writeFileSync(join(state, "datasets", "other.jsonl"), '{"run_id": "holdout-20261122T100000Z"}\n');
    [rc, out] = await runFixCli(["--holdout-ledger", "datasets/other.jsonl"]);
    assertEqual(rc, 2, out);
  });

  test("test_a_holdout_run_at_this_version_is_a_look_without_a_ledger", async () => {
    const runDir = join(state, "reports", "holdout-20261122T100000Z");
    mkdirSync(runDir, { recursive: true });
    const manifest = jd('{"mode": "holdout", "selecting_split": "holdout", "dataset_version": 3}');
    writeFileSync(join(runDir, "manifest.yaml"), dumps(manifest));
    let [rc, out] = await runFixCli();
    assertEqual(rc, 2, out);
    assertIn("holdout-20261122T100000Z", errorOf(out));
    // A holdout run on an earlier seal (before the reseal's bump) is not.
    manifest.set("dataset_version", 2);
    writeFileSync(join(runDir, "manifest.yaml"), dumps(manifest));
    [rc, out] = await runFixCli();
    assertEqual(rc, 0, out);
  });

  // "root ignores directory permissions"
  test.skipIf(IS_ROOT)("test_a_failed_write_restores_every_case_file", async () => {
    // Cases in a subdirectory, dataset.yaml's directory read-only: the case file is written first, then dataset.yaml
    // fails.
    const d = join(state, "datasets");
    mkdirSync(join(d, "cases"));
    for (const name of readdirSync(d)) {
      if (name.startsWith("c-") && name.endsWith(".yaml")) renameSync(join(d, name), join(d, "cases", name));
    }
    const before = snapshotState();
    chmodSync(d, 0o555);
    let result: [number, string, string];
    try {
      result = await runFixCli(["--apply", "--approved-by", "o"]);
    } finally {
      chmodSync(d, 0o755);
    }
    const [rc, out, err] = result;
    assertEqual(rc, 2, out + err);
    assertNotIn("Traceback", err);
    assertIn("every file was restored", errorOf(out));
    assertEqual(snapshotState(), before);
  });

  test("test_an_empty_or_blank_ledger_is_zero_looks", async () => {
    writeFileSync(join(state, "datasets", "holdout-looks.jsonl"), "\n  \n");
    const [rc, out] = await runFixCli();
    assertEqual(rc, 0, out);
  });

  test("test_refused_for_a_change_outside_expect", async () => {
    const before = snapshotState();
    await subTests("path", ["input.message", "split", "expect", "notes", ["input", "message"]] as JsonValue[],
      async (path) => {
        const changed = fixWith([["path", path], ["op", "set"], ["from", "x"], ["to", "y"]]);
        const [rc, out] = await runFixCli(["--apply", "--approved-by", "o"], changed);
        assertEqual(rc, 2, out);
        assertIn("outside expect", errorOf(out));
      });
    assertEqual(snapshotState(), before);
  });

  test("test_dry_run_writes_nothing_and_shows_ids_and_hashes_only", async () => {
    const before = snapshotState();
    const [rc, out, err] = await runFixCli();
    assertEqual(rc, 0, out + err);
    assertEqual(snapshotState(), before);
    const doc = loads(out);
    assertFalse(at(doc, "applied"));
    assertEqual(at(doc, "dataset_version"), { from: 3, to: 4 });
    assertNoCaseText(out + err);
    for (const row of at(doc, "changed") as PyDict[]) {
      assertEqual(new Set(keys(row)), new Set(["id", "sealed", "old_sha256", "new_sha256"]));
    }
  });

  test("test_motivation_must_be_an_accepted_training_case_with_the_fix", async () => {
    const cases: [string, string][] = [
      ["c-ho1", "sealed"],
      ["c-pending", "not accepted"],
      ["c-train2", "does not already carry"],
      ["c-train", "does not already carry"],
      ["c-nope", "not a case"],
    ];
    await subTests(([caseId]) => `case_id=${pyRepr(caseId)}`, cases, async ([caseId, needle]) => {
      // c-train has no expect.args at all: "the key is absent" is not evidence that it was ever deleted there.
      const f = caseId !== "c-train" ? fix
        : jd('{"statement": "s", "op": "delete", "path": "expect.args.search", "from": {"q": "x"}}');
      const proc = await run([...cli(join(SCRIPTS, "prelook_fix.py")), state, "--transformation", dumps(f),
        "--motivated-by", caseId], { timeoutS: 120, env: { EVALUP_NO_UV: "1" } });
      assertEqual(proc.code, 2, proc.stdout);
      assertIn(needle, errorOf(proc.stdout));
      assertNoCaseText(proc.stdout + proc.stderr);
    });
  });

  test("test_apply_needs_an_approver_and_a_statement", async () => {
    let [rc, out, err] = await runFixCli(["--apply"]);
    assertEqual(rc, 2);
    assertIn("--approved-by", err);
    [rc, out] = await runFixCli([], new PyDict<JsonValue>([...fix].filter(([k]) => k !== "statement")));
    assertEqual(rc, 2);
    assertIn("statement", errorOf(out));
  });

  test("test_list_names_sealed_cases_and_templates_by_id_and_hash", async () => {
    const [rc, out, err] = await runFixCli(["--list"], false);
    assertEqual(rc, 0, out + err);
    assertNoCaseText(out + err);
    const doc = loads(out);
    assertEqual(at(doc, "ledger_lines"), 0);
    assertEqual((at(doc, "sealed_cases") as JsonValue[]).map((c) => at(c, "id")), ["c-ho1", "c-ho2"]);
    assertEqual((at(doc, "sealed_templates") as JsonValue[]).map((t) => at(t, "template_id")), ["ho_shifts"]);
    assertRegex(at(doc, "sealed_templates", 0, "sha256") as string, "^[0-9a-f]{64}$");
    assertEqual(at(doc, "mixed_templates"), []);
    assertEqual(at(doc, "missing_templates"), []);
    assertNotIn("error", doc);
  });

  function pinRubric(caseId: string, rubricId: string): void {
    const path = join(state, "datasets", `${caseId}.yaml`);
    const text = readText(path);
    writeFileSync(path, text.replace("  answer:\n", `  answer:\n    rubric: ${rubricId}\n`));
  }

  function writeRubric(rid: string | null, stem: string | null = null): void {
    const rubrics = join(state, "rubrics");
    mkdirSync(rubrics, { recursive: true });
    const front = rid ? `rubric_id: ${rid}\n` : "";
    writeFileSync(join(rubrics, `${stem || rid}.md`), `---\n${front}version: 1\n---\n${SEALED_ORACLE}\n`);
  }

  async function sealedAndMixed(argv: string[] = [], fixArg: PyDict | false | null = null): Promise<PyTuple> {
    const [rc, out, err] = await runFixCli(argv, fixArg);
    assertEqual(rc, 0, out + err);
    assertNoCaseText(out + err);
    const doc = loads(out);
    for (const r of at(doc, "sealed_rubrics") as JsonValue[]) assertRegex(at(r, "sha256") as string, "^[0-9a-f]{64}$");
    return tuple((at(doc, "sealed_rubrics") as JsonValue[]).map((r) => at(r, "rubric_id")), at(doc, "mixed_rubrics"));
  }

  test("test_list_seals_rubrics_only_sealed_cases_pin", async () => {
    // #145: a rubric only a holdout case pins says what that case tests; it is sealed like its template. One a
    // training case pins too is read in the training review, so it is named, not sealed.
    for (const rid of ["decline", "shared", "ho-5e1d0c2a", "train-only"]) writeRubric(rid);
    pinRubric("c-ho1", "decline-v1");
    pinRubric("c-ho2", "shared");
    pinRubric("c-train2", "shared");
    pinRubric("c-pending", "train-only");
    assertEqual(await sealedAndMixed(["--list"], false), tuple(["decline", "ho-5e1d0c2a"], ["shared"]));
    // The dry run lists the same seal.
    assertEqual(await sealedAndMixed(), tuple(["decline", "ho-5e1d0c2a"], ["shared"]));
  });

  test("test_an_opaque_rubric_a_training_case_pins_is_mixed_not_sealed", async () => {
    writeRubric("ho-77aa01ff");
    pinRubric("c-train2", "ho-77aa01ff");
    assertEqual(await sealedAndMixed(["--list"], false), tuple([], ["ho-77aa01ff"]));
  });

  test("test_a_conversation_pin_is_seen_on_every_turn", async () => {
    // every_turn and a checkpoint's expect are judged as the case's.
    writeRubric("decline");
    writeRubric("trap");
    const path = join(state, "datasets", "c-ho2.yaml");
    const text = readText(path).replaceAll(`input:\n  message: "${SEALED_INPUT}"\n`,
      "input:\n  turns:\n    - user: hi\n      expect: {answer: {rubric: trap-v1}}\n    - user: again\n");
    writeFileSync(path, text + "every_turn: {answer: {rubric: decline}}\n");
    assertEqual(await sealedAndMixed(["--list"], false), tuple(["decline", "trap"], []));
  });

  test("test_a_rubric_file_is_matched_by_its_stem_or_its_id", async () => {
    // No rubric_id, or a stem the pin names with a version suffix.
    writeRubric(null, "decline");
    writeRubric("trap-v1");
    pinRubric("c-ho1", "decline-v1");
    pinRubric("c-ho2", "trap");
    assertEqual(await sealedAndMixed(["--list"], false), tuple(["decline", "trap-v1"], []));
  });

  test("test_list_without_rubrics_lists_none", async () => {
    const [rc, out, err] = await runFixCli(["--list"], false);
    assertEqual(rc, 0, out + err);
    const doc = loads(out);
    assertEqual(at(doc, "sealed_rubrics"), []);
    assertEqual(at(doc, "mixed_rubrics"), []);
  });

  test("test_list_fails_on_a_sealed_case_whose_template_has_no_file", async () => {
    // #133: a sealed case's template the listing never saw is outside the seal; --list says so and exits 2, the
    // listing still printed.
    unlinkSync(join(state, "datasets", "templates", "ho_shifts.yaml"));
    const [rc, out, err] = await runFixCli(["--list"], false);
    assertEqual(rc, 2, out + err);
    assertNoCaseText(out + err);
    const doc = loads(out);
    assertEqual(at(doc, "missing_templates"), ["ho_shifts"]);
    assertEqual(at(doc, "sealed_templates"), []);
    assertIn("datasets/templates/", at(doc, "error"));
    assertEqual((at(doc, "sealed_cases") as JsonValue[]).length, 2);
  });

  test("test_templates_at_the_state_root_are_listed_too", async () => {
    // #133: a first session wrote <state>/templates/; it is listed (so sealed) rather than missed.
    const root = join(state, "templates");
    mkdirSync(root);
    renameSync(join(state, "datasets", "templates", "ho_shifts.yaml"), join(root, "ho_shifts.yaml"));
    const [rc, out, err] = await runFixCli(["--list"], false);
    assertEqual(rc, 0, out + err);
    assertNoCaseText(out + err);
    const doc = loads(out);
    assertEqual(at(doc, "missing_templates"), []);
    assertEqual((at(doc, "sealed_templates") as JsonValue[]).map((t) => at(t, "template_id")), ["ho_shifts"]);
    const proc = await run([...cli(join(SCRIPTS, "convert_suite.py")), state, "--templates"], { timeoutS: 60 });
    if (proc.code !== 0) throw new Error(`convert_suite exited ${proc.code}: ${proc.stdout}${proc.stderr}`); // check=True
    const files = new PyDict<JsonValue>();
    for (const t of at(loads(proc.stdout), "templates") as JsonValue[]) {
      files.set(at(t, "template_id") as string, at(t, "file"));
    }
    assertEqual(at(files, "ho_shifts"), join("templates", "ho_shifts.yaml"));
    assertEqual(at(files, "t_shifts"), join("datasets", "templates", "t_shifts.yaml"));
  });

  test("test_templates_mode_prints_hashes_never_content", async () => {
    const nested = join(state, "datasets", "templates", "deep");
    mkdirSync(nested);
    writeFileSync(join(nested, "ho_nested.yaml"), `oracle: {fact: ${SEALED_ORACLE}}\n`);
    let proc = await run([...cli(join(SCRIPTS, "convert_suite.py")), state, "--templates"], { timeoutS: 60 });
    assertEqual(proc.code, 0, proc.stdout);
    assertNoCaseText(proc.stdout + proc.stderr);
    const ids = (at(loads(proc.stdout), "templates") as JsonValue[]).map((t) => at(t, "template_id"));
    assertEqual(ids, ["ho_nested", "ho_shifts", "t_shifts"]);
    // A broken sealed template: the parser's message quotes the line.
    writeFileSync(join(nested, "ho_nested.yaml"), `oracle: {fact: ${SEALED_ORACLE}\n`);
    proc = await run([...cli(join(SCRIPTS, "convert_suite.py")), state, "--templates"], { timeoutS: 60 });
    assertEqual(proc.code, 2);
    assertIn("withheld", errorOf(proc.stdout));
    assertNoCaseText(proc.stdout + proc.stderr);
  });

  test("test_a_convert_error_is_not_relayed", async () => {
    // A YAML error message quotes the line; that line can be sealed.
    writeFileSync(join(state, "datasets", "c-ho2.yaml"), `id: c-ho2\ninput: {message: ${SEALED_INPUT}\n`);
    const [rc, out, err] = await runFixCli();
    assertEqual(rc, 2, out);
    assertIn("withheld", errorOf(out));
    assertNoCaseText(out + err);
  });

  test("test_no_match_changes_nothing", async () => {
    const changed = fixWith([["from", "/never-used/"]]);
    const before = snapshotState();
    const [rc, out] = await runFixCli(["--apply", "--approved-by", "o"], changed);
    assertEqual(rc, 0, out);
    assertEqual(at(loads(out), "changed"), []);
    assertEqual(snapshotState(), before);
  });

  // -- #253: one apply at a time per dataset ----------------------------------------------------------------------
  // Two applies on one dataset interleaved: A paused before its re-read, B ran to the end, then A's restore put back
  // the dataset.yaml it saved before B, so B's sealed case stayed changed and B's record was gone. An apply now holds
  // an exclusive flock on datasets/ from before it reads the suite until its re-read or restore is over; a second
  // apply is refused, exit 2, and changes nothing.

  /** Each lock test starts two to four applies as subprocesses: its own limit, not bare `bun test`'s 5 s. */
  const LOCK_TEST_TIMEOUT_MS = 120_000;

  const BUSY = "refused: another prelook-fix is applying to this dataset; nothing was written. Wait for it to " +
    "finish, then run this one again";

  /** A fix to c-ho2 only (c-train already shows NEW_PATTERN and has no "unrelated"), disjoint from `fix`'s cases. */
  function fixB(): PyDict {
    return jd(dumps(new PyDict<JsonValue>([
      ["statement", "the check wants a word a correct answer need not use; accept the date form instead"],
      ["op", "replace_item"],
      ["path", "expect.answer.must_contain"],
      ["from", "unrelated"],
      ["to", NEW_PATTERN],
    ])));
  }

  /** An apply of `fix` started as a subprocess that stops at its `at`-th convert_suite (3: the re-read, after every
   * write) until go() is called (tests-ts/support/prelook_pause.ts). Resolves once it has stopped there. */
  async function pausedApply(at = 3): Promise<{ child: Child; go: () => void }> {
    const pauseDir = mkdtempSync(join(tmp, "pause-"));
    const argv = cli(join(SCRIPTS, "prelook_fix.py"));
    const script = argv.pop() as string;
    argv.push("--preload", join(import.meta.dir, "support", "prelook_pause.ts"), script, state,
      "--apply", "--approved-by", "owner A", "--transformation", dumps(fix), "--motivated-by", "c-train");
    const child = start(argv, {
      env: { EVALUP_NO_UV: "1", EVALUP_TEST_PAUSE_DIR: pauseDir, EVALUP_TEST_PAUSE_AT: String(at) },
    });
    const deadline = Date.now() + 60_000;
    while (!existsSync(join(pauseDir, "paused"))) {
      if (child.poll() !== null) failTest(`the paused apply ended first: ${(await child.communicate()).stdout}`);
      if (Date.now() > deadline) failTest("the paused apply never reached its pause");
      await Bun.sleep(10);
    }
    return { child, go: () => writeFileSync(join(pauseDir, "go"), "") };
  }

  function recordIds(): JsonValue[] {
    const [, manifest] = converted();
    return ((manifest.get("prelook_fixes") ?? []) as PyDict[]).map((e) => e.get("case_id") as JsonValue);
  }

  test("test_a_second_apply_on_the_dataset_is_refused_while_one_is_applying", async () => {
    const a = await pausedApply();
    let b: [number, string, string];
    try {
      b = await runFixCli(["--apply", "--approved-by", "owner B"], fixB());
    } finally {
      a.go();
    }
    assertEqual(b[0], 2, b[1] + b[2]);
    assertEqual(errorOf(b[1]), BUSY);
    const ra = await a.child.communicate(120);
    assertEqual(ra.code, 0, ra.stdout + ra.stderr);
    assertEqual(at(loads(ra.stdout), "applied"), true);
    // A's apply is whole and B's wrote nothing; B, run again, now applies on top of it.
    let [after] = converted();
    assertEqual(at(after, "c-ho1", "expect", "answer", "must_contain"), [NEW_PATTERN]);
    assertEqual(at(after, "c-ho2", "expect", "answer", "must_contain"), ["unrelated"]);
    assertEqual(recordIds(), ["c-ho1", "c-train2"]);
    b = await runFixCli(["--apply", "--approved-by", "owner B"], fixB());
    assertEqual(b[0], 0, b[1] + b[2]);
    [after] = converted();
    assertEqual(at(after, "c-ho1", "expect", "answer", "must_contain"), [NEW_PATTERN]);
    assertEqual(at(after, "c-ho2", "expect", "answer", "must_contain"), [NEW_PATTERN]);
    assertEqual(recordIds(), ["c-ho1", "c-train2", "c-ho2"]);
    const [, manifest] = converted();
    assertEqual(at(manifest, "dataset_version"), 5);
    assertEqual((at(manifest, "prelook_fixes") as JsonValue[]).map((e) => at(e, "approved_by")),
      ["owner A", "owner A", "owner B"]);
  }, LOCK_TEST_TIMEOUT_MS);

  test("test_the_lock_is_taken_before_the_suite_is_read", async () => {
    // Stopped at its first convert_suite, before it has read anything: a second apply is already refused.
    const a = await pausedApply(1);
    let b: [number, string, string];
    try {
      b = await runFixCli(["--apply", "--approved-by", "owner B"], fixB());
    } finally {
      a.go();
    }
    assertEqual(b[0], 2, b[1] + b[2]);
    assertEqual(errorOf(b[1]), BUSY);
    assertEqual((await a.child.communicate(120)).code, 0);
    assertEqual(recordIds(), ["c-ho1", "c-train2"]);
  }, LOCK_TEST_TIMEOUT_MS);

  test("test_a_dry_run_and_a_list_take_no_lock", async () => {
    const a = await pausedApply();
    let dry: [number, string, string];
    let list: [number, string, string];
    try {
      dry = await runFixCli([], fixB());
      list = await runFixCli(["--list"], false);
    } finally {
      a.go();
    }
    assertEqual(dry[0], 0, dry[1] + dry[2]);
    assertEqual(at(loads(dry[1]), "applied"), false);
    assertEqual(list[0], 0, list[1] + list[2]);
    assertEqual((await a.child.communicate(120)).code, 0);
  }, LOCK_TEST_TIMEOUT_MS);

  test("test_the_lock_is_released_after_a_restore", async () => {
    // A's re-read finds a case it did not write changed (by hand, while it was stopped): it restores and refuses.
    const a = await pausedApply();
    try {
      const other = join(state, "datasets", "c-pending.yaml");
      writeFileSync(other, readFileSync(other, "utf8").replace("How many shifts", "How many shifts now"));
    } finally {
      a.go();
    }
    const ra = await a.child.communicate(120);
    assertEqual(ra.code, 2, ra.stdout + ra.stderr);
    assertIn("every file was restored", errorOf(ra.stdout));
    const [rc, out, err] = await runFixCli(["--apply", "--approved-by", "owner B"], fixB());
    assertEqual(rc, 0, out + err);
    assertEqual(recordIds(), ["c-ho2"]);
  }, LOCK_TEST_TIMEOUT_MS);

  test("test_a_dataset_that_cannot_be_locked_is_refused_before_any_write", () => {
    renameSync(join(state, "datasets"), join(state, "elsewhere"));
    writeFileSync(join(state, "datasets"), "not a directory\n");
    const { code, stdout } = runFix("--apply", "--approved-by", "o");
    expect(code).toBe(2);
    expect(String(errorOf(stdout))).toStartWith(`refused: cannot lock ${join(state, "datasets")} (`);
    expect(String(errorOf(stdout))).toEndWith("); nothing was written");
    expect(String(errorOf(stdout))).not.toContain("[Errno");
    expect(readFileSync(join(state, "datasets"), "utf8")).toBe("not a directory\n");
  });


  test("test_the_lock_is_on_datasets_and_another_dataset_applies_meanwhile", async () => {
    // A copy of the state directory is another dataset: its apply runs while A holds this one's lock.
    const other = join(tmp, "other-state");
    cpSync(state, other, { recursive: true });
    const a = await pausedApply();
    let rc: number;
    let out: string;
    try {
      const p = await run([...cli(join(SCRIPTS, "prelook_fix.py")), other, "--apply", "--approved-by", "owner B",
        "--transformation", dumps(fixB()), "--motivated-by", "c-train"], { timeoutS: 120, env: { EVALUP_NO_UV: "1" } });
      [rc, out] = [p.code, p.stdout + p.stderr];
    } finally {
      a.go();
    }
    assertEqual(rc, 0, out);
    assertEqual((await a.child.communicate(120)).code, 0);
    assertEqual(recordIds(), ["c-ho1", "c-train2"]);
  }, LOCK_TEST_TIMEOUT_MS);

  /** This process's open descriptors on the file at `path` (same device and inode), by /dev/fd. */
  function fdsOn(path: string): number[] {
    const want = statSync(path);
    const out: number[] = [];
    for (const name of readdirSync("/dev/fd")) {
      const n = Number(name);
      try {
        const st = fs.fstatSync(n);
        if (st.dev === want.dev && st.ino === want.ino) out.push(n);
      } catch {
        // closed since the listing (the listing's own descriptor, for one)
      }
    }
    return out;
  }

  test("test_a_flock_held_on_datasets_by_anyone_refuses_an_apply_and_leaks_nothing", async () => {
    // The lock is datasets/ itself: held here (another open file description, as another process's would be), an
    // apply in a subprocess and one in this process are both refused; the refused in-process one leaves no fd open,
    // and once it is let go both kinds apply.
    const libc = lockLibc("test") as Libc;
    const fd = openSync(join(state, "datasets"), fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
    try {
      flock(libc, fd, LOCK_EX | LOCK_NB);
      const [rc, out, err] = await runFixCli(["--apply", "--approved-by", "o"]);
      assertEqual(rc, 2, out + err);
      assertEqual(errorOf(out), BUSY);
      // Only descriptors open on datasets/ itself are counted: the process's others come and go (Bun's own, a
      // finished child's pipes; a whole-process count flaked on Linux CI). This test's own `fd` is the one expected.
      const refuse = (): void => {
        const inProc = runFix("--apply", "--approved-by", "o");
        assertEqual(inProc.code, 2, inProc.stdout);
        assertEqual(errorOf(inProc.stdout), BUSY);
      };
      for (let i = 0; i < 3; i++) refuse();
      assertEqual(fdsOn(join(state, "datasets")), [fd]);
    } finally {
      closeSync(fd);
    }
    const first = runFix("--apply", "--approved-by", "o");
    assertEqual(first.code, 0, first.stdout);
    // A successful in-process apply let go too: a second one, in this process, applies.
    const second = captureMain(() =>
      main([state, "--apply", "--approved-by", "o", "--transformation", dumps(fixB()), "--motivated-by", "c-train"]));
    assertEqual(second.code, 0, second.stdout);
    assertEqual(recordIds(), ["c-ho1", "c-train2", "c-ho2"]);
  }, LOCK_TEST_TIMEOUT_MS);

  test("test_the_ledger_is_read_again_under_the_lock", () => {
    // A look recorded while this apply waited to lock (here: in the instant before its lock is taken) is seen: the
    // apply refuses on the ledger, though it read none before the lock.
    const ledger = join(state, "datasets", "holdout-looks.jsonl");
    const datasets = join(state, "datasets");
    const realOpen = fs.openSync;
    const spy = spyOn(fs, "openSync").mockImplementation((path: fs.PathLike, ...rest: unknown[]) => {
      if (path === datasets && !existsSync(ledger)) writeFileSync(ledger, '{"run_id": "holdout-x", "reason": "run"}\n');
      return (realOpen as (...a: unknown[]) => number)(path, ...rest);
    });
    let res: { code: number; stdout: string };
    try {
      res = runFix("--apply", "--approved-by", "o");
    } finally {
      spy.mockRestore();
    }
    assertTrue(existsSync(ledger), "the lock was never taken through openSync(datasets/)");
    assertEqual(res.code, 2, res.stdout);
    assertIn("1 line", errorOf(res.stdout));
    assertEqual(recordIds(), []);
  });

  for (const signal of ["SIGKILL", "SIGTERM"] as const) {
    test(`test_the_lock_is_released_after_${signal}`, async () => {
      // SIGKILL ends A in its write window (its writes stand, its record last among them); a SIGTERM there is held
      // and dropped, so A finishes. Either way the lock goes with the process and the next apply runs.
      const a = await pausedApply();
      a.child.sendSignal(signal);
      if (signal === "SIGKILL") {
        assertEqual(await a.child.wait(60), -9);
        a.go();
      } else {
        await Bun.sleep(200);
        a.go();
        assertEqual(await a.child.wait(120), 0);
      }
      const [rc, out, err] = await runFixCli(["--apply", "--approved-by", "owner B"], fixB());
      assertEqual(rc, 0, out + err);
      assertEqual(recordIds(), ["c-ho1", "c-train2", "c-ho2"]);
    }, LOCK_TEST_TIMEOUT_MS);
  }
});

describe("TestSealedTemplatesStayOutOfReaders", () => {
  // The review viewer, the judge and the rule report read run trees and rubrics, never generation templates; pin
  // that, so a sealed template cannot reach a page, a judge prompt or a report through them.
  test("test_no_reader_opens_a_templates_dir", async () => {
    await subTests((name) => `script=${pyRepr(name + ".ts")}`, ["build_review_viewer", "judge_run", "rule_report"],
      (name) => {
        const text = readText(join(SCRIPTS, name + ".ts"));
        assertNotIn("templates", text);
      });
  });
});
