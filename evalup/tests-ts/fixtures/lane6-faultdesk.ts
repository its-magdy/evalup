// examples/faultdesk (Python, the measured fixture of #33 2b; plan §4.2) driven from bun:test (stage 6, lane 6).
// Nothing imports faultdesk: `respond` is its own `reply` CLI, the app is its `serve` CLI, and the constants the
// Python tests read off the module come from support/py.ts's pyEval.
import { join } from "node:path";
import { type JsonValue, type PyDict, loads } from "../../scripts/_pyjson.ts";
import { pyEval } from "../support/py.ts";
import { type Child, PYTHON, ROOT, type RunOptions, run, start } from "../support/proc.ts";

export const FIXTURE = join(ROOT, "examples", "faultdesk");
export const FAULTDESK = join(FIXTURE, "faultdesk.py");

/** The fault set `respond` gets: `"all"` (its default, ALL_FAULTS), `"none"` (frozenset()), or fault ids. */
export type Faults = "all" | "none" | readonly string[];

function spec(faults: Faults): string {
  if (faults === "all" || faults === "none") return faults;
  if (faults.length === 0) return "none";
  return faults.join(",");
}

/** (returncode, stdout, stderr) of `PYTHON faultdesk.py argv...`. */
export async function faultdesk(argv: (string | number)[], opts: RunOptions = {}): Promise<[number, string, string]> {
  const p = await run([PYTHON, FAULTDESK, ...argv.map(String)], opts);
  return [p.code, p.stdout, p.stderr];
}

const memo = new Map<string, Promise<PyDict<unknown>>>();

/** `fd.respond(lines, faults)`, through `faultdesk.py reply --faults <spec> -- <lines>`: respond is a pure function
 * of its arguments, so a call is made once per (lines, faults) and its answer reused. */
export function respond(lines: readonly string[], faults: Faults = "all"): Promise<PyDict<unknown>> {
  const key = JSON.stringify([lines, spec(faults)]);
  let p = memo.get(key);
  if (p === undefined) {
    p = (async () => {
      const [rc, out, err] = await faultdesk(["reply", "--faults", spec(faults), "--", ...lines]);
      if (rc !== 0) throw new Error(`faultdesk reply exited ${rc}: ${out}${err}`);
      return loads(out) as PyDict<unknown>;
    })();
    memo.set(key, p);
  }
  return p;
}

/** Start every call, at most `width` processes at a time, so a test's assertions then read answers already made. */
export async function prefetch(calls: [readonly string[], Faults?][], width = 8): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < calls.length) {
      const [lines, faults] = calls[next++] as [readonly string[], Faults?];
      await respond(lines, faults ?? "all");
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, calls.length) }, worker));
}

/** The module constants the Python tests read: ALL_FAULTS (sorted), SEED, ORDERS and FALLBACK. */
export async function constants(): Promise<PyDict<JsonValue>> {
  return (await pyEval(
    '{"ALL_FAULTS": sorted(fd.ALL_FAULTS), "SEED": fd.SEED, "ORDERS": fd.ORDERS, "FALLBACK": fd.FALLBACK}',
    { path: FIXTURE, setup: "import faultdesk as fd" })) as PyDict<JsonValue>;
}

/** fd.FaultdeskApp(): `faultdesk.py serve --port 0`, up once it prints the URL it serves. */
export class FaultdeskApp {
  readonly child: Child;
  readonly baseUrl: string;

  private constructor(child: Child, baseUrl: string) {
    this.child = child;
    this.baseUrl = baseUrl;
  }

  static async start(): Promise<FaultdeskApp> {
    const child = start([PYTHON, FAULTDESK, "serve", "--port", "0"]);
    const line = await child.readline("stdout", 30);
    if (!line) {
      const rest = await child.communicate(5);
      throw new Error(`faultdesk serve exited ${rest.code}: ${rest.stderr}`);
    }
    const doc = loads(line) as PyDict<unknown>;
    return new FaultdeskApp(child, doc.get("serving") as string);
  }

  async close(): Promise<void> {
    this.child.terminate();
    await this.child.wait(10).catch(() => this.child.kill("SIGKILL"));
  }
}
