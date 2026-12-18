// No blocking child process beside an in-process fake app (stage 6, docs/stage-6-plan.md §2, 0.3; §5 R1).
//
// An app served by support/http.ts answers on this process's event loop. While the process sits in Bun.spawnSync
// (or execSync, or twins.ts's runCli, or proc.ts's runSync) nothing on that loop runs, so a CLI the test started
// cannot reach the app: the request times out, and the test fails slowly or, worse, passes on a timeout path
// (measured: curl exit 28 after 3 s; through Bun.spawn the same request took 15 ms). So any tests-ts file that
// imports support/http.ts, directly or through another module (runner.ts, sse.ts, example.ts, helpdesk.ts, a
// lane's fixture), must start its children with proc.run or proc.start.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const TESTS_TS = join(import.meta.dir, "..");
const HTTP = join(import.meta.dir, "http.ts");

/** Blocking starts. `runCli` is twins.ts's spawnSync helper; `runSync` is proc.ts's. */
const BLOCKING = /\b(spawnSync|execSync|execFileSync|runSync|runCli)\s*\(/;

/** Source with comments blanked out (line numbers kept), so prose may name the calls. */
function code(source: string): string {
  return source
    .replace(/\/\*[^]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

/** 1-based lines that start a child and block. */
export function offences(source: string): number[] {
  const out: number[] = [];
  code(source).split("\n").forEach((line, i) => {
    if (BLOCKING.test(line)) out.push(i + 1);
  });
  return out;
}

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== "golden") out.push(...tsFiles(p));
    } else if (e.name.endsWith(".ts")) out.push(p);
  }
  return out;
}

/** The relative modules a file imports (static `from "..."` and dynamic `import("...")`). */
export function relativeImports(file: string, source: string): string[] {
  const specs = [...source.matchAll(/\bfrom\s+["'](\.{1,2}\/[^"']+)["']|\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)|^\s*import\s+["'](\.{1,2}\/[^"']+)["']/gm)]
    .map((m) => m[1] ?? m[2] ?? m[3] ?? "");
  return specs.map((s) => resolve(dirname(file), s));
}

/** Every file that reaches support/http.ts through its imports. */
function reachingHttp(files: string[]): Set<string> {
  const imports = new Map(files.map((f) => [f, relativeImports(f, readFileSync(f, "utf8"))]));
  const memo = new Map<string, boolean>();
  const reaches = (f: string, seen: Set<string>): boolean => {
    if (f === HTTP) return true;
    const known = memo.get(f);
    if (known !== undefined) return known;
    if (seen.has(f)) return false;
    seen.add(f);
    const r = (imports.get(f) ?? []).some((g) => reaches(g, seen));
    memo.set(f, r);
    return r;
  };
  return new Set(files.filter((f) => f !== HTTP && reaches(f, new Set())));
}

describe("no blocking child beside support/http.ts", () => {
  test("the matcher sees the calls, and not prose about them", () => {
    expect(offences("const p = Bun.spawnSync(['x']);")).toEqual([1]);
    expect(offences("x\nrunCli('gate', [])\nexecSync ('ls')")).toEqual([2, 3]);
    expect(offences("const r = runSync(argv, {});")).toEqual([1]);
    expect(offences("// never spawnSync(...) here\n/* runSync( */ ok()")).toEqual([]);
    expect(offences("const url = 'http://x'; spawnSync(a)")).toEqual([1]);
    expect(offences("await run(argv); start(argv);")).toEqual([]);
  });

  test("the import walk follows a module that imports http.ts", () => {
    const files = tsFiles(TESTS_TS);
    const reach = reachingHttp(files);
    for (const m of ["runner.ts", "sse.ts", "example.ts", "helpdesk.ts", "parity.test.ts"]) {
      expect(reach.has(join(import.meta.dir, m))).toBe(true);
    }
    expect(reach.has(join(import.meta.dir, "proc.ts"))).toBe(false);
    expect(reach.has(join(TESTS_TS, "twins.ts"))).toBe(false);
  });

  test("no file that reaches support/http.ts starts a child and blocks", () => {
    const files = tsFiles(TESTS_TS);
    const bad: string[] = [];
    for (const f of reachingHttp(files)) {
      for (const line of offences(readFileSync(f, "utf8"))) bad.push(`${relative(TESTS_TS, f)}:${line}`);
    }
    expect(bad).toEqual([]);
  });
});
