// Reading a stage-0b golden file (tests-ts/golden-gen/_genlib.py writes them). The file is the one JSON boundary
// in these tests: Bun's JSON.parse reads the container, and every value under test is a string inside it, so no
// number, key order or escape reaches the module under test through JSON.parse.
import { readFileSync } from "node:fs";

export interface GoldenHeader {
  generator: string;
  python: string;
  implementation: string;
  seed: number;
  machine?: string;
}

export function readGolden(path: string): { header: GoldenHeader; records: Record<string, unknown>[] } {
  const raw = readFileSync(path);
  const text = path.endsWith(".gz") ? new TextDecoder().decode(Bun.gunzipSync(raw)) : raw.toString("utf8");
  const lines = text.split("\n").filter((line) => line !== "");
  const [first, ...rest] = lines;
  if (first === undefined) throw new Error(`${path}: empty golden file`);
  const header = JSON.parse(first) as GoldenHeader;
  const records = rest.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { header, records };
}

/** The error string the generators write: `${type(exc).__name__}: ${exc}`. */
export function errText(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message}`;
  return `non-Error thrown: ${String(e)}`;
}

/** Run `check` over every record; return the mismatches (each a short description). */
export function collect(records: Record<string, unknown>[], check: (rec: Record<string, unknown>) => string[]): string[] {
  const out: string[] = [];
  for (const rec of records) {
    let found: string[];
    try {
      found = check(rec);
    } catch (e) {
      found = [`checker threw ${errText(e)} on ${String(rec["t"])}`];
    }
    for (const m of found) out.push(m);
  }
  return out;
}

export function show(x: unknown): string {
  const s = typeof x === "string" ? x : String(x);
  const escaped = Array.from(s.length > 300 ? s.slice(0, 300) + "…" : s)
    .map((ch) => {
      const cp = ch.codePointAt(0) ?? 0;
      return cp < 0x20 || (cp >= 0x7f && cp < 0xa0) || (cp >= 0xd800 && cp <= 0xdfff)
        ? `\\u{${cp.toString(16)}}`
        : ch;
    })
    .join("");
  return `«${escaped}»`;
}
