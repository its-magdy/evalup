// evalup find-state (#313): a state kept outside the app is found again through what the user approved on this machine.
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { reach } from "../scripts/_trust.ts";
import { type RunResult, ROOT, cli, run, useCleanups } from "./support/proc.ts";
import { pd } from "./support/runner.ts";

const cleanups = useCleanups();
let tmp = "";
let app = "";
let lines: string[] = [];
const env = (): Record<string, string | null> => ({ EVALUP_TRUST_ADAPTER: null, XDG_CONFIG_HOME: join(tmp, "config") });

beforeEach(() => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "evalup-find-")));
  cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
  tmp = dir;
  app = join(tmp, "app");
  lines = [];
  mkdirSync(app);
});

const adapter = (repo: unknown): string => dumps(pd({
  app: { name: "shop", repo }, state_location: ".",
  invocation: { mode: "exec", exec: { argv: ["true"], cwd: "." }, request_body: "{}", response_body: '{"t": "<answer>"}' },
}));

/** A state directory `name` whose adapter names `repo`. */
function writeState(name: string, repo: unknown): string {
  const state = join(tmp, name);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "adapter.yaml"), adapter(repo)); // JSON is YAML
  return state;
}

/** The same, with its line in the approvals file as evalup-trust writes it (the first test runs the command itself). */
function approvedState(name: string, repo: unknown): string {
  const state = writeState(name, repo);
  lines.push(reach(loads(adapter(repo)), state, []) as string);
  mkdirSync(join(tmp, "config", "evalup"), { recursive: true });
  writeFileSync(join(tmp, "config", "evalup", "trusted-adapters.json"), dumps(pd({ schema_version: 1,
    approved: Object.fromEntries(lines.map((line, i) => [`k${i}`, { approved: line, at: "2026-12-25T00:00:00Z" }])) })));
  return state;
}

const find = (path: string): Promise<RunResult> => run([...cli("find_state"), path], { env: env() });
const states = async (path: string): Promise<unknown> => (JSON.parse((await find(path)).stdout) as { states: unknown }).states;

describe("find-state", () => {
  test("finds a state approved with evalup-trust itself", async () => {
    const state = writeState("elsewhere", app);
    expect(await states(app)).toEqual([]);
    const trust = join(ROOT, "bin", "evalup-trust");
    const line = reach(loads(adapter(app)), state, []) as string;
    const done = await run([trust, join(state, "adapter.yaml"), line], { env: env() });
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(await states(app)).toEqual([state]);
  });

  test("finds every approved state that names the app, and prints nothing of another project", async () => {
    expect(JSON.parse((await find(app)).stdout)).toEqual({ app, states: [] }); // nothing approved yet
    const outside = approvedState("states/shop", app);
    const relative = approvedState("near", "../app");
    approvedState("other-project", tmp);
    const r = await find(app);
    expect([r.code, r.stderr]).toEqual([0, ""]);
    expect(JSON.parse(r.stdout)).toEqual({ app, states: [relative, outside].sort() });
    expect(r.stdout).not.toContain("other-project");
    symlinkSync(app, join(tmp, "link"));
    expect(await states(join(tmp, "link"))).toEqual([relative, outside].sort());
    expect(readdirSync(app)).toEqual([]); // never writes into the app
  });

  test("compares the directories, not their spelling", async () => {
    const other = join(tmp, "APP");
    const state = approvedState("state", other);
    // A case-insensitive file system (macOS) opens APP as app; elsewhere it does not exist.
    expect(await states(app)).toEqual(existsSync(other) ? [state] : []);
  });

  test("reads a path whose own text looks like the end of an approved line", async () => {
    const odd = approvedState('we; state "x"; state y', app);
    const plain = approvedState("a b", app);
    expect(await states(app)).toEqual([plain, odd].sort());
  });

  test("a tool name or kind that looks like the end of an approved line names no state", async () => {
    const state = join(tmp, "shop state");
    const evil = join(tmp, "evil");
    writeState("evil", app);
    const doc = loads(adapter(app)) as PyDict<unknown>;
    doc.set("environment", pd({ kind: `x; state ${evil}` }));
    doc.set("tools", pd([{ name: `y"; state ${evil}`, side_effects: "never-live" }]));
    writeState("shop state", app);
    lines.push(reach(doc, state, []) as string);
    approvedState("near", app);
    expect(await states(app)).toEqual([join(tmp, "near"), state].sort());
  });

  test("a state that is gone, unapproved, or names no app is not found; one that moved apps is not either", async () => {
    const gone = approvedState("gone", app);
    rmSync(gone, { recursive: true });
    approvedState("endpoint-only", null);
    const moved = approvedState("moved", app);
    writeFileSync(join(moved, "adapter.yaml"), adapter(tmp));
    const broken = approvedState("broken", app);
    writeFileSync(join(broken, "adapter.yaml"), "app: [");
    writeState("unapproved", app);
    expect(await states(app)).toEqual([]);
  });

  test("bad input is exit 2 with the reason", async () => {
    // `start` stops on an error, so an app given by URL is not one.
    const url = await find("http://localhost:3000");
    expect([url.code, JSON.parse(url.stdout)]).toEqual([0, { app: "http://localhost:3000", states: [] }]);
    const missing = await find(join(tmp, "nope"));
    expect(missing.code).toBe(2);
    expect(missing.stdout).toContain("not a directory");
    mkdirSync(join(tmp, "config", "evalup"), { recursive: true });
    writeFileSync(join(tmp, "config", "evalup", "trusted-adapters.json"), "{");
    const bad = await find(app);
    expect([bad.code, bad.stderr]).toEqual([2, ""]);
    expect(bad.stdout).toContain("mend or delete it");
  });
});
