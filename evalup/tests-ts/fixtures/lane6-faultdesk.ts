// examples/faultdesk (the measured fixture of #33 2b) driven from bun:test (stage 6, lane 6). faultdesk.ts was
// faultdesk.py until 2026-12-20; the tests kept their shape: `respond` and the constants come from the module itself
// (respond is pure, so in-process is the same answer), and every CLI test, the app included, starts faultdesk.ts
// with Bun as a user would.
import { join } from "node:path";
import { ALL_FAULTS, FALLBACK, ORDERS, SEED, parseFaults, respond as fdRespond } from
  "../../examples/faultdesk/faultdesk.ts";
import { type JsonValue, PyDict, loads } from "../../scripts/_pyjson.ts";
import { sortedStrs } from "../../scripts/_pystr.ts";
import { type Child, ROOT, type RunOptions, bunArgv, run, start } from "../support/proc.ts";

export const FIXTURE = join(ROOT, "examples", "faultdesk");
export const FAULTDESK = join(FIXTURE, "faultdesk.ts");

/** The fault set `respond` gets: `"all"` (its default, ALL_FAULTS), `"none"` (no fault), or fault ids. */
export type Faults = "all" | "none" | readonly string[];

function spec(faults: Faults): string {
  if (faults === "all" || faults === "none") return faults;
  if (faults.length === 0) return "none";
  return faults.join(",");
}

/** (returncode, stdout, stderr) of `bun faultdesk.ts argv...`, with the plugin's pinned flags. */
export async function faultdesk(argv: (string | number)[], opts: RunOptions = {}): Promise<[number, string, string]> {
  const p = await run([...bunArgv(FAULTDESK), ...argv.map(String)], opts);
  return [p.code, p.stdout, p.stderr];
}

/** `fd.respond(lines, faults)`, in-process. Async, as it was when each answer was a `reply` process. */
export function respond(lines: readonly string[], faults: Faults = "all"): Promise<PyDict<unknown>> {
  return Promise.resolve(fdRespond(lines, parseFaults(spec(faults))) as PyDict<unknown>);
}

/** Every call made before a test asserts. In-process each answer is made on demand, so this only checks the calls. */
export async function prefetch(calls: [readonly string[], Faults?][]): Promise<void> {
  for (const [lines, faults] of calls) await respond(lines, faults ?? "all");
}

/** The module constants the tests read: ALL_FAULTS (sorted), SEED, ORDERS and FALLBACK. */
export function constants(): Promise<PyDict<JsonValue>> {
  return Promise.resolve(new PyDict<JsonValue>([["ALL_FAULTS", sortedStrs(ALL_FAULTS)], ["SEED", SEED],
    ["ORDERS", ORDERS], ["FALLBACK", FALLBACK]]));
}

/** fd.FaultdeskApp(): `faultdesk.ts serve --port 0`, up once it prints the URL it serves. */
export class FaultdeskApp {
  readonly child: Child;
  readonly baseUrl: string;

  private constructor(child: Child, baseUrl: string) {
    this.child = child;
    this.baseUrl = baseUrl;
  }

  static async start(): Promise<FaultdeskApp> {
    const child = start([...bunArgv(FAULTDESK), "serve", "--port", "0"]);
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
