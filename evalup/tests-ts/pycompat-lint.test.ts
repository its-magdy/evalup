// A source lint for ported scripts (review H3 of stage 0b): `typeof x === "number"` is false for a PyFloat, so a
// parsed `1.0` would slip past it. Outside the compatibility modules a script tests numbers with _pynum's
// isNumber / isInt / isFloat and reads them with toNumber. A file that has a real need lists it here with why.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const SCRIPTS = join(import.meta.dir, "..", "scripts");

/** Files allowed to test `typeof … "number"`, each with its reason. */
const ALLOW: Record<string, string> = {
  "_pyjson.ts": "the value model's own module",
  "_pynum.ts": "the value model's own module",
  "_pystr.ts": "the value model's own module",
  "_pyre.ts": "stage 0c's regex engine: indexes and counts, never parsed JSON",
  "_yaml11.ts": "stage 0d's YAML loader: builds the values the model describes",
  "_argparse.ts": "stage 0d's argparse: option values it converts itself",
};

const TYPEOF_NUMBER = /typeof\s+[^=!;)]+?\s*[!=]==?\s*["'`]number["'`]|["'`]number["'`]\s*[!=]==?\s*typeof\s/;

export function offences(source: string): number[] {
  const out: number[] = [];
  source.split("\n").forEach((line, i) => {
    if (TYPEOF_NUMBER.test(line)) out.push(i + 1);
  });
  return out;
}

describe("typeof number in scripts/", () => {
  test("the matcher sees the spellings and nothing else", () => {
    expect(offences('if (typeof x === "number") {}')).toEqual([1]);
    expect(offences("ok\nconst n = typeof row.count !== 'number';")).toEqual([2]);
    expect(offences('if ("number" === typeof v) {}')).toEqual([1]);
    expect(offences('if (typeof x === "string") {}')).toEqual([]);
    expect(offences("if (isNumber(x)) {}")).toEqual([]);
  });

  test("no script outside the allowlist tests typeof against number", () => {
    const bad: string[] = [];
    for (const name of readdirSync(SCRIPTS).sort()) {
      if (!name.endsWith(".ts") || name in ALLOW) continue;
      for (const line of offences(readFileSync(join(SCRIPTS, name), "utf8"))) bad.push(`${name}:${line}`);
    }
    expect(bad).toEqual([]);
  });
});
