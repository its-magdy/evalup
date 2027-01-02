// What tests/test_run_cases.py shared between its classes, for run_cases_b/c/d.test.ts (stage 6, lane 1): the
// contract readers, ts_const, health_only and the file-tree helpers.
import { beforeEach } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type JsonValue, PyDict, dumps, loads } from "../../scripts/_pyjson.ts";
import { compile } from "../../scripts/_pyre.ts";
import * as common from "../../scripts/_common.ts";
import * as runCases from "../../scripts/run_cases.ts";
import { ROOT } from "../support/proc.ts";
import { pyEval } from "../support/py.ts";
import type { Call } from "../support/http.ts";
import { type FakeReply, type Responder, pd } from "../support/runner.ts";

export const CONTRACT = join(ROOT, "docs", "runner-contract.md");

/** contract_block: the first fenced block following `after` in the contract. */
export function contractBlock(after: string, fence = "```"): string {
  const text = readFileSync(CONTRACT, "utf8");
  const start = text.indexOf(after);
  if (start < 0) throw new Error(`ValueError: substring not found: ${after}`);
  let openAt = text.indexOf(fence, start);
  if (openAt < 0) throw new Error("ValueError: substring not found");
  openAt = text.indexOf("\n", openAt) + 1;
  const end = text.indexOf(fence, openAt);
  if (end < 0) throw new Error("ValueError: substring not found");
  return text.slice(openAt, end);
}

/** exec_contract_block: execute a python block out of the contract and return its namespace (its names not starting
 * with `__`, as JSON gives them back: a tuple is a list). The contract says "where it and the code disagree, this file
 * is right", so the test reads the table from the file rather than restating it, and a doc edit the code has not
 * followed fails the suite. The block is Python, so Python executes it, as the Python test did. */
export async function execContractBlock(after: string): Promise<PyDict> {
  const block = contractBlock(after);
  const ns = await pyEval("{k: v for k, v in ns.items() if not k.startswith('__')}", {
    setup: `ns = {}\nexec(compile(${JSON.stringify(block)}, ${JSON.stringify(CONTRACT)}, "exec"), ns)`,
  });
  if (!(ns instanceof PyDict)) throw new Error("not a namespace");
  return ns;
}

const ONLY_WHEN = compile(String.raw`\s*([\w.<>/]+)\s+#\s*only when:\s*(.+?)\s*$`);

/** contract_tree_conditions: §6's tree, as {path: condition} off the `# only when:` markers. A path is a bare
 * filename or, for a conversation's turns, a `turns/<t>/<name>` line, which REQUIRED_IF keys as `turns/*\/<name>`
 * (docs/multi-turn.md §7). */
export function contractTreeConditions(): PyDict<string> {
  const block = contractBlock("## 6. The output tree");
  const found = new PyDict<string>();
  for (const line of block.split(/\r\n|\r|\n/)) {
    const m = ONLY_WHEN.match(line);
    if (m) found.set((m.group(1) as string).replaceAll("<t>", "*"), m.group(2) as string);
  }
  return found;
}

/** ts_const: a constant the TypeScript exports, as JSON decodes it: from scripts/run_cases.ts, else from
 * scripts/_common.ts (Python's run_cases had _common's names too). */
export function tsConst(name: string): JsonValue {
  const m = runCases as Record<string, unknown>;
  const c = common as Record<string, unknown>;
  const v = name in m ? m[name] : c[name];
  if (v === undefined) throw new Error(`LookupError: run_cases.ts ${name}: no export ${name}`);
  return loads(dumps(v));
}

/** health_only: wrap a POST responder so GET / still answers the pre-flight check. */
export function healthOnly(inner: Responder): Responder {
  return (path, body, headers) => (path === "/" ? [200, pd({ ok: true }), {}] : inner(path, body, headers));
}

/** A FakeApp's calls as the Python list of dicts held them, for an assertion over the whole list. */
export function pyCalls(calls: readonly Call[]): PyDict[] {
  return calls.map((c) => new PyDict<JsonValue>([["path", c.path], ["body", c.body], ["headers", c.headers]]));
}

/** Every regular file under `dir`, recursively (`rglob("*")` filtered by is_file). */
export function filesUnder(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((rel) => join(dir, rel))
    .filter((p) => statSync(p).isFile());
}

/** Every path (files and directories) under `dir`, recursively (`rglob("*")`). */
export function pathsUnder(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).map((rel) => join(dir, rel));
}

/** `path.read_text(encoding="utf-8", errors="replace")`. */
export function readLenient(path: string): string {
  return new TextDecoder("utf-8").decode(readFileSync(path));
}

/** A responder that answers with `reply` whatever the request. */
export function always(reply: FakeReply): Responder {
  return () => reply;
}

/** `datetime.now(utc).strftime("%Y-%m-%dT%H:%M:%SZ")` of an epoch-ms time. */
export function stamp(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** `datetime.now(utc).replace(microsecond=0)`, in epoch ms. */
export function nowS(): number {
  return Math.floor(Date.now() / 1000) * 1000;
}

/** A class responder a test may replace, as the Python tests set `self.app.server.responder`: `responder` goes to
 * runnerFixture, `set` swaps what it answers with for the current test, and each test starts on `initial` again.
 * Call inside the describe. */
export function swappable(initial: Responder): { responder: Responder; set: (r: Responder) => void } {
  let current = initial;
  beforeEach(() => {
    current = initial;
  });
  return { responder: (path, body, headers) => current(path, body, headers), set: (r) => void (current = r) };
}

/** `sorted(p.parent.name for p in (dir / "cases").glob("*\/verdict.json"))`: the case ids with a verdict.json. */
export function casesWithVerdicts(casesDir: string): string[] {
  if (!existsSync(casesDir) || !statSync(casesDir).isDirectory()) return [];
  return readdirSync(casesDir).filter((name) => existsSync(join(casesDir, name, "verdict.json"))).sort();
}
