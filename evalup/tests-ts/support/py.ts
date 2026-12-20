// Python as a child, only for tests whose SUBJECT is Python (stage 6, docs/stage-6-plan.md §2, 0.3 and §4.2): the
// runner contract's §9(b) python block, executed as written. (faultdesk's constants came through here until
// faultdesk.py became faultdesk.ts on 2026-12-20, and the 3.9 parse check until function mode's worker went in
// 0.5.0.) Everything else a test needs from Python's behaviour is in scripts/_py*.ts or support/assert.ts.
import { type JsonValue, loads } from "../../scripts/_pyjson.ts";
import { PYTHON, ROOT, type RunOptions, type RunResult, run } from "./proc.ts";

export { PYTHON };

/** `PYTHON args...`, asynchronously (proc.run). */
export function pyRun(args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return run([PYTHON, ...args], { cwd: ROOT, ...opts });
}

/** The value of the Python expression `expr`, as `json.dumps` writes it and _pyjson reads it back (dicts are
 * PyDicts, in Python's order). `setup` runs first (imports, say); `path` goes first on sys.path, so a module there
 * can be imported. The interpreter runs isolated (-I): no PYTHON* variables, no user site, no cwd on sys.path. A
 * non-zero exit throws with Python's stderr. */
export async function pyEval(expr: string, opts: { path?: string; setup?: string; env?: Record<string, string | null> } = {}):
  Promise<JsonValue> {
  const code = [
    "import json, sys",
    ...(opts.path === undefined ? [] : [`sys.path.insert(0, ${JSON.stringify(opts.path)})`]),
    opts.setup ?? "",
    `sys.stdout.write(json.dumps(${expr}))`,
  ].join("\n");
  const p = await pyRun(["-I", "-c", code], opts.env === undefined ? {} : { env: opts.env });
  if (p.code !== 0) throw new Error(`python exited ${p.code}: ${p.stderr.trim()}`);
  return loads(p.stdout);
}
