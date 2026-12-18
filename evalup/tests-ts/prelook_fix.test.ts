// tests/test_prelook_fix.py's in-process tests (TestPrelookFix): the one of _rubric, and the one that calls
// run_cases.sha256_of on what scripts/prelook_fix.ts wrote (its prelook_fix half run in-process through main()).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { scriptArgv } from "../scripts/_common.ts";
import { type JsonValue, PyDict, dumps, items, loads, pyEq } from "../scripts/_pyjson.ts";
import { rubricFindings } from "../scripts/_rubric.ts";
import { main, writeAll } from "../scripts/prelook_fix.ts";
import { sha256Of } from "../scripts/run_cases.ts";
import { SCRIPTS, at, captureMain, jd } from "./twins.ts";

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

  afterEach(() => {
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
});
