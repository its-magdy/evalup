// Where a command may write (_common.outputRefusal, write-artifact's destination). The skills pre-approve every evalup
// command, so an output path is held to scratch directories, the state location's own folders, and new files below
// the current directory. Each test runs in a home directory of its own, inside the temp directory, which the rule does
// not take for scratch.
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { dumps } from "../scripts/_pyjson.ts";
import { setIn } from "./fixtures/lane1-util.ts";
import { scenario } from "./fixtures/lane4-converse.ts";
import { type RunResult, cli, run, useCleanups } from "./support/proc.ts";
import { RUN_ID, makeAdapter, makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";

const cleanups = useCleanups();
let home = "";
let app = "";
let state = "";

const put = (path: string, text: string): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const text = (path: string): string => readFileSync(path, "utf8");
const evalup = (name: string, ...args: string[]): Promise<RunResult> =>
  run([...cli(name), ...args], { cwd: app, env: { HOME: home, XDG_CONFIG_HOME: null } });
const convert = (...out: string[]): Promise<RunResult> => evalup("convert_suite", state, ...out);

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "evalup-home-")));
  const dir = home;
  cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
  app = join(home, "code", "app");
  state = join(app, ".evalup");
  put(join(home, ".claude", "CLAUDE.md"), "the user's own\n");
  put(join(home, ".zshrc"), "alias x=y\n");
  put(join(app, "CLAUDE.md"), "the project's own\n");
  put(join(app, "package.json"), '{"name": "app"}\n');
  put(join(state, "adapter.yaml"), "schema_version: 1\ninvocation: {mode: http, base_url: http://localhost:1}\n");
  put(join(state, "profile.yaml"), "schema_version: 1\ncapability_matrix: {}\n");
  put(join(state, "datasets", "a.yaml"), "id: c-1\nsplit: [smoke]\n");
  mkdirSync(join(state, "reports"));
});

describe("-o and its kin", () => {
  test("a symlink is refused, and what it points to is untouched", async () => {
    mkdirSync(join(state, "work"));
    symlinkSync(join(home, ".zshrc"), join(state, "work", "converted.json"));
    symlinkSync(join(home, ".zshrc"), join(home, "code", "link.json"));
    for (const out of [join(state, "work", "converted.json"), "../link.json"]) {
      const r = await convert("-o", out);
      expect([out, r.code]).toEqual([out, 2]);
      expect(r.stdout).toContain("is a symlink");
    }
    expect(text(join(home, ".zshrc"))).toBe("alias x=y\n");
  });

  test("a file with a second hard link is not truncated", async () => {
    mkdirSync(join(state, "work"));
    linkSync(join(home, ".zshrc"), join(state, "work", "converted.json"));
    expect((await convert("-o", join(state, "work", "converted.json"))).code).toBe(2);
    expect(text(join(home, ".zshrc"))).toBe("alias x=y\n");
  });

  test("a folder of the state that is a symlink leads nowhere", async () => {
    symlinkSync(join(home, ".claude"), join(state, "work"));
    const r = await convert("-o", join(state, "work", "settings.json"), "--split-dir", join(state, "work"));
    expect(r.code).toBe(2);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
    expect((await convert("--split-dir", join(state, "work"))).code).toBe(2);
    expect(existsSync(join(home, ".claude", "suite.json"))).toBe(false);
  });

  test("nothing is written or created outside, in a dot-directory, or over a project's file", async () => {
    put(join(app, "adapter.yaml"), "a: 1\n"); // the repository's root made to look like a state location
    for (const out of [join(home, ".zshrc"), join(home, ".claude", "settings.json"), join(home, "new", "x.json"), "../x.json",
      ".claude/settings.json", ".git/config.json", "package.json", "CLAUDE.md", "new.md", "conftest.py", "work/.hidden/x.json",
      join(state, "adapter.yaml"), join(home, ".config", "evalup", "trusted.json")]) {
      const r = await convert("-o", out);
      expect([out, r.code]).toEqual([out, 2]);
      expect(r.stdout).toContain("refused: ");
    }
    expect(text(join(home, ".zshrc"))).toBe("alias x=y\n");
    expect(text(join(app, "package.json"))).toBe('{"name": "app"}\n');
    expect(text(join(app, "CLAUDE.md"))).toBe("the project's own\n");
    for (const made of [join(home, "new"), join(app, ".claude"), join(app, ".git"), join(home, ".config")]) {
      expect([made, existsSync(made)]).toEqual([made, false]);
    }
  });

  test("the places evalup does write to still work, again and again", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "evalup-scratch-"));
    cleanups.add(() => rmSync(scratch, { recursive: true, force: true }));
    const elsewhere = join(home, "eval-state"); // an external state location
    put(join(elsewhere, "adapter.yaml"), "schema_version: 1\n");
    for (const out of [join(state, "work", "converted.json"), ".evalup/work/deep/er.json", join(scratch, "converted.json"),
      join(elsewhere, "work", "converted.json"), join(state, "reports", "history.json"), join(state, "judge", "x.json")]) {
      for (const _ of [1, 2]) {
        const r = await convert("-o", out);
        expect([out, r.code, r.stdout]).toEqual([out, 0, ""]);
      }
    }
    expect((await convert("--split-dir", join(state, "work"))).code).toBe(0);
    expect((await convert("-o", "converted.json")).code).toBe(0); // a new file where the command runs
    const again = await convert("-o", "converted.json");
    expect([again.code, again.stdout.includes("only creates files")]).toEqual([2, true]);
    expect((await convert("-o", "/dev/null")).code).toBe(0);
  });

  test("the other commands' output options go through the same rule", async () => {
    const victim = join(home, ".zshrc");
    put(join(state, "ann.jsonl"), '{"trace_id": "a", "label": "pass", "judge_label": "pass", "verdict": "pass"}\n');
    for (const args of [
      ["build_review_viewer", join(state, "ann.jsonl"), "-o", victim],
      ["score_agreement", join(state, "ann.jsonl"), "--write", join(home, ".claude", "settings.json")],
    ] as [string, ...string[]][]) {
      const r = await evalup(...args);
      expect([args[0], r.code]).toEqual([args[0], 2]);
      expect(r.stdout).toContain("refused: ");
    }
    expect(text(victim)).toBe("alias x=y\n");
  });

  test("run-cases --out and the holdout ledger", async () => {
    const plan = makePlan(state, "http://127.0.0.1:9");
    const planPath = put(join(state, "work", "plan.json"), dumps(plan));
    const env = { env: { HOME: home, XDG_CONFIG_HOME: null, EVAL_USER_ID: "1" }, cwd: app };
    const out = join(home, ".claude", RUN_ID);
    const r = await run([...cli("run_cases"), "--plan", planPath, "--out", out], env);
    expect([r.code, r.stdout.includes("refused: ")]).toEqual([2, true]);
    expect(existsSync(out)).toBe(false);
    // Reaching the health check (exit 3, nothing listens) is past the check on the path.
    expect((await run([...cli("run_cases"), "--plan", planPath, "--out", join(state, "reports", RUN_ID)], env)).code).toBe(3);

    const id = "holdout-20260908T120000Z";
    const sealed = makePlan(state, "", [makeCase("c-0001", { split: ["holdout"] })],
      { run_id: id, mode: "holdout", selecting_split: "holdout", gate: "decision" });
    setIn(sealed, "adapter", "invocation", pd({ mode: "exec", exec: { argv: ["/bin/cat"], cwd: "." },
      request_body: '{"text": "ok", "message": "<user turn>"}', response_body: '{"text": "<answer>"}' }));
    for (const [ledger, code] of [[join(home, ".claude", "looks.jsonl"), 2], ["../../x/looks.jsonl", 2],
      ["datasets/holdout-looks.jsonl", 0]] as const) {
      setIn(sealed, "paths", "holdout_ledger", ledger);
      const h = await run([...cli("run_cases"), "--plan", put(join(state, "work", "h.json"), dumps(sealed)), "--out",
        join(state, "reports", id)], env);
      expect([ledger, h.code]).toEqual([ledger, code]);
      rmSync(join(state, "reports", id), { recursive: true, force: true });
    }
    for (const p of [join(home, ".claude", "looks.jsonl"), join(home, "code", "x")]) expect([p, existsSync(p)]).toEqual([p, false]);
    expect(existsSync(join(state, "datasets", "holdout-looks.jsonl"))).toBe(true);
  });
});

describe("write-artifact", () => {
  const write = (dir: string, dest: string): Promise<RunResult> =>
    run([...cli("write_artifact"), "--state-dir", dir, dest], { cwd: app, env: { HOME: home }, input: "PLANTED\n" });

  test("only findings.md and reports/ of a real state location", async () => {
    put(join(app, "adapter.yaml"), "a: 1\n");
    mkdirSync(join(home, "drafts"));
    for (const [dir, dest] of [["/", join(home, ".claude", "CLAUDE.md")], [home, ".claude/CLAUDE.md"], [home, "findings.md"],
      [join(home, ".claude"), "CLAUDE.md"], [join(home, ".claude"), "findings.md"], [app, "CLAUDE.md"], [app, "AGENTS.md"],
      [app, ".claude/skills/x/SKILL.md"], [state, "rubrics/x.md"], [state, "reports/.x/report.md"]] as const) {
      const r = await write(dir, dest);
      expect([dir, dest, r.code]).toEqual([dir, dest, 2]);
    }
    expect(text(join(home, ".claude", "CLAUDE.md"))).toBe("the user's own\n");
    expect(text(join(app, "CLAUDE.md"))).toBe("the project's own\n");
    for (const dest of ["findings.md", "reports/r1/report.md", "reports/optimize/reflection.md"]) {
      expect([dest, (await write(state, dest)).code]).toEqual([dest, 0]);
      expect(text(join(state, dest))).toBe("PLANTED\n");
    }
  });
});

// The files evalup names itself, in a state or a run directory a cloned project shipped with a link in place of one.
describe("a planted link where evalup writes", () => {
  const fx = runnerFixture();
  let outside = "";
  const files = (): string[] => (readdirSync(outside, { recursive: true }) as string[]).sort();
  const go = (name: string, ...args: string[]): Promise<RunResult> => run([...cli(name), ...args], { env: { EVAL_USER_ID: "1" } });
  const refused = (r: RunResult): void => {
    expect([r.code, r.stdout.includes("is a symlink")]).toEqual([2, true]);
    expect(files()).toEqual(["mine.txt", "packets", "packets/keep"]);
    expect(text(join(outside, "mine.txt"))).toBe("mine\n");
  };
  beforeEach(() => {
    outside = join(fx.tmp, "outside");
    put(join(outside, "mine.txt"), "mine\n");
    put(join(outside, "packets", "keep"), "mine\n");
  });

  test("run-cases --resume: a file or a folder of the run", async () => {
    const plan = makePlan(fx.state, fx.app.baseUrl);
    expect((await fx.invoke(plan))[0]).toBe(0);
    const out = fx.outDir();
    for (const [name, target] of [["run.log", "mine.txt"], ["cases", ""], ["cases/c-0001/answer.txt", "mine.txt"]] as const) {
      renameSync(join(out, name), join(fx.tmp, "aside"));
      symlinkSync(join(outside, target), join(out, name));
      refused((await fx.invoke(plan, { extraArgv: ["--resume"] }))[2]);
      rmSync(join(out, name));
      renameSync(join(fx.tmp, "aside"), join(out, name));
    }
    expect((await fx.invoke(plan, { extraArgv: ["--resume"] }))[0]).toBe(0);
  });

  test("run-cases: the state's reports/, with --out elsewhere", async () => {
    rmSync(join(fx.state, "reports"), { recursive: true });
    symlinkSync(outside, join(fx.state, "reports"));
    const plan = makePlan(fx.state, fx.app.baseUrl);
    setIn(plan, "adapter", "data", "may_contain_pii", true);
    refused((await fx.invoke(plan, { out: join(fx.tmp, RUN_ID) }))[2]);
  });

  test("converse: its call ledger", async () => {
    const adapter = makeAdapter(fx.app.baseUrl);
    setIn(adapter, "invocation", "conversation", pd({ style: "client-id" }));
    const [a, s] = [put(join(fx.state, "adapter.yaml"), dumps(adapter)), put(join(fx.tmp, "s-order-01.yaml"), dumps(scenario()))];
    const start = (): Promise<RunResult> => go("converse", "start", "--adapter", a, "--scenario", s, "--session", join(fx.tmp, "session"));
    symlinkSync(outside, join(fx.state, "simulations"));
    refused(await start());
    rmSync(join(fx.state, "simulations"));
    mkdirSync(join(fx.state, "simulations"));
    symlinkSync(join(outside, "mine.txt"), join(fx.state, "simulations", "app-calls.jsonl"));
    refused(await start());
    rmSync(join(fx.state, "simulations", "app-calls.jsonl"));
    expect((await start()).code).toBe(0);
  });

  test("sim-run and judge-run: the run's simulations/ and judge/", async () => {
    expect((await fx.invoke(makePlan(fx.state, fx.app.baseUrl)))[0]).toBe(0);
    const out = fx.outDir();
    symlinkSync(outside, join(out, "simulations"));
    refused(await go("sim_run", "packets", out)); // it would first delete simulations/packets
    symlinkSync(outside, join(out, "judge"));
    refused(await go("judge_run", "record", out, "--case", "c-0001", "--reply-file", join(outside, "mine.txt")));
  });

  test("sim-run packets: a transcript names no other directory, and copies no file but the conversation's", async () => {
    const root = join(fx.tmp, "run");
    const mine = text(join(outside, "mine.txt"));
    const conversation = join(root, "simulations", "session", "s-order-01-a1");
    const transcript = (dirName: string, turn: Record<string, unknown>): void => {
      put(join(conversation, "simulation", "transcript.json"), dumps(pd({ schema: "evalup/sim-transcript/1", status: "stopped",
        dir_name: dirName, turns: [{ user: "hi", ...turn }] })));
    };
    put(join(root, "manifest.yaml"), "{}");
    put(join(root, "simulations", "experiment.json"), dumps(pd({ schema: "evalup/sim-experiment/1" })));
    put(join(conversation, "scenario.json"), dumps(scenario()));
    put(join(conversation, "turns", "1", "answer.txt"), "the reply");
    symlinkSync(join(outside, "mine.txt"), join(outside, "answer.txt"));
    for (const name of [join("..", "..", "..", "outside"), outside]) {
      transcript(name, { turn: 1 });
      const before = readdirSync(outside);
      const r = await go("sim_run", "packets", root);
      expect([r.code, r.stdout.includes("says its directory is")]).toEqual([2, true]);
      expect([text(join(outside, "mine.txt")), readdirSync(outside)]).toEqual([mine, before]);
    }
    unlinkSync(join(outside, "answer.txt"));
    // The conversation's own reply is read; a file elsewhere is not.
    const answer = (): string => readFileSync(join(root, "simulations", "packets", "s-order-01-a1", "answer.txt"), "utf8");
    transcript("s-order-01-a1", { turn: 1 });
    expect((await go("sim_run", "packets", root)).code).toBe(0);
    expect(answer()).toBe("the reply");
    transcript("s-order-01-a1", { turn: 7, answer_path: join(outside, "mine.txt") });
    expect((await go("sim_run", "packets", root)).code).toBe(0);
    expect(answer()).toBe("");
  });

  test("a state location, a run or a conversation that is itself a link is refused; a link above it is not", async () => {
    const victim = join(fx.tmp, "victim");
    const clone = join(fx.tmp, "clone");
    mkdirSync(join(clone, "prompts"), { recursive: true });
    put(join(clone, "prompts", "sys.md"), "x");
    mkdirSync(join(victim, "reports", "r1", "judge", "replies"), { recursive: true });
    put(join(victim, "reports", "r1", "manifest.yaml"), '{"environment_kind": "mocked"}');
    put(join(victim, "reports", "r1", "judge", "plan.json"), "mine");
    put(join(victim, "c1", "simulation", "transcript.json"), "{}");
    put(join(victim, "adapter.yaml"), dumps(makeAdapter(fx.app.baseUrl)));
    const listing = (): string[] => (readdirSync(victim, { recursive: true }) as string[]).sort();
    const before = listing();
    const st = join(clone, ".evalup");
    symlinkSync(victim, st);
    symlinkSync(join(victim, "c1"), join(clone, "talk"));
    symlinkSync(join(victim, "reports", "r1"), join(clone, "run"));
    const reply = put(join(fx.tmp, "reply.txt"), "x");
    const plan = makePlan(st, fx.app.baseUrl);
    const planPath = put(join(fx.tmp, "linked-plan.json"), dumps(plan));
    const draft = put(join(fx.tmp, "draft.yaml"), "id: rp-1\n");
    for (const argv of [["candidate", "begin", "--state-dir", st, "--app", clone, "--id", "c1", "prompts/sys.md"],
      ["judge_run", "plan", join(st, "reports", "r1"), "--rubrics", fx.tmp], ["judge_run", "plan", join(clone, "run"), "--rubrics", fx.tmp],
      ["converse", "turn", "--adapter", join(victim, "adapter.yaml"), "--dir", join(clone, "talk"), "--reply-file", reply, "--launch", "new"],
      ["write_artifact", "--state-dir", st, "findings.md", "--from", draft],
      ["pin_baseline", join(st, "reports", "r1")], ["prelook_fix", st, "--list"],
      ["run_cases", "--plan", planPath, "--out", join(st, "reports", RUN_ID)]] as [string, ...string[]][]) {
      const r = await go(...argv);
      expect([argv[0], r.code, r.stdout.includes("is a symlink") || r.stdout]).toEqual([argv[0], 2, true]);
      expect([argv[0], listing()]).toEqual([argv[0], before]);
    }
    expect(text(join(victim, "reports", "r1", "judge", "plan.json"))).toBe("mine");
    expect(fx.app.calls).toEqual([]);
    // The user's own link to where the project lives.
    rmSync(st);
    mkdirSync(st);
    symlinkSync(clone, join(fx.tmp, "code"));
    const through = join(fx.tmp, "code");
    const r = await go("candidate", "begin", "--state-dir", join(through, ".evalup"), "--app", through, "--id", "c1", "prompts/sys.md");
    expect([r.code, r.stdout]).toEqual([0, expect.any(String) as unknown as string]);
  });

  test("converse turn: a planted lock file creates nothing outside", async () => {
    const dir = join(fx.tmp, "session", "s-order-01-a1");
    put(join(dir, "simulation", "transcript.json"), "{}");
    symlinkSync(join(outside, "new.txt"), join(dir, "simulation", "turn.lock"));
    const a = put(join(fx.state, "adapter.yaml"), dumps(makeAdapter(fx.app.baseUrl)));
    const r = await go("converse", "turn", "--adapter", a, "--dir", dir, "--reply-file", put(join(fx.tmp, "reply.txt"), "x"), "--launch", "new");
    expect([r.code, r.stdout.includes("is a symlink")]).toEqual([2, true]);
    expect(existsSync(join(outside, "new.txt"))).toBe(false);
  });

  test("seal-record archive and prelook-fix: the ledger, reports/ and datasets/", async () => {
    const line = '{"run_id": "holdout-20260908T120000Z"}\n';
    const theirs = put(join(fx.tmp, "elsewhere", ".hidden", "looks.jsonl"), line);
    put(join(fx.state, "datasets", "dataset.yaml"), "dataset_version: 2\n");
    const env = { HOME: fx.tmp, XDG_CONFIG_HOME: null };
    const r = await run([...cli("seal_record"), "archive", fx.state, "--holdout-ledger", theirs, "--from-version", "1"], { env });
    expect([r.code, r.stdout.includes("inside the state location")]).toEqual([2, true]);
    expect(text(theirs)).toBe(line);
    put(join(fx.state, "datasets", "holdout-looks.jsonl"), line);
    rmSync(join(fx.state, "reports"), { recursive: true });
    symlinkSync(outside, join(fx.state, "reports"));
    refused(await go("seal_record", "archive", fx.state, "--from-version", "1"));
    symlinkSync(outside, join(fx.state, "datasets", "more"));
    refused(await go("prelook_fix", fx.state, "--list"));
  });
});
