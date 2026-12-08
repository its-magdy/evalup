// tests/test_gate_and_convert.py's in-process tests of make_plan (TestMakePlan), on scripts/make_plan.ts. The rest
// of the file starts make_plan, gate and convert_suite as subprocesses; make_plan's starts run against
// make_plan.ts through the oracle (docs/ts-port-handoff.md §7).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RECORDED_EXTRA, gitState } from "../scripts/make_plan.ts";
import { SCRIPTS } from "./twins.ts";

const HAS_GIT = Bun.which("git") !== null;

describe("TestMakePlan", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-make-plan-"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  test("test_every_recorded_extra_key_is_one_the_runner_reads", () => {
    // RECORDED_EXTRA is make_plan's copy of the runner's manifest builder: a key the runner stops reading must
    // leave the list. The runner is still run_cases.py until stage 3.
    const source = readFileSync(join(SCRIPTS, "run_cases.py"), "utf8");
    for (const key of RECORDED_EXTRA) expect([key, source.includes(`extra.get("${key}")`)]).toEqual([key, true]);
  });

  test.skipIf(!HAS_GIT)("test_git_tree_ignores_evalups_own_state", () => {
    // #101: the manifest's git_tree leaves `.evalup/` out of the dirty check, as discover's edit gate does.
    const repo = join(tmp, "app");
    mkdirSync(join(repo, "src"), { recursive: true });
    const git = (...argv: string[]): void => {
      const p = Bun.spawnSync(["git", "-C", repo, ...argv], { stdout: "pipe", stderr: "pipe" });
      if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    };
    git("init", "-q");
    writeFileSync(join(repo, "src", "app.py"), "x = 1\n");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
    const state = join(repo, ".evalup");
    mkdirSync(join(state, "reports"), { recursive: true });
    writeFileSync(join(state, "profile.yaml"), "x: 1\n");
    // The adapter's repo may be a subdirectory: the check still spans the whole checkout, as before.
    for (const where of [repo, join(repo, "src")]) {
      expect([where, gitState(where, state)[1]]).toEqual([where, "clean"]);
      // Without the state dir it is the old, whole-tree check.
      expect([where, gitState(where)[1]]).toEqual([where, "dirty"]);
    }
    writeFileSync(join(repo, "src", "app.py"), "x = 2\n");
    for (const where of [repo, join(repo, "src")]) {
      expect([where, gitState(where, state)[1]]).toEqual([where, "dirty"]);
    }
    // A state dir outside the checkout excludes nothing.
    const outside = join(tmp, "elsewhere");
    mkdirSync(outside);
    expect(gitState(repo, outside)[1]).toBe("dirty");
  });
});
