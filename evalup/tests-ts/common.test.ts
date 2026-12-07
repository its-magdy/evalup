// scripts/_common.ts, _rubric.ts and _history.ts against CPython 3.11: the committed goldens from
// tests-ts/golden-gen/gen_common.py (zero differences), NFC over every code point, then the functions whose effect
// is on the process (exit, stdout, files, argv), compared with Python run in a subprocess where they can be.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { nfc } from "../scripts/_common.ts";
import { checkFileRecords, checkRecord, withCapture } from "./golden-gen/check_common.ts";
import { readGolden } from "./golden-gen/golden.ts";

const GOLDEN = join(import.meta.dir, "golden");

function runAll(records: Record<string, unknown>[]): string[] {
  return withCapture(() => {
    const bad: string[] = [];
    for (const rec of records) {
      if (rec["t"] === "files" || rec["t"] === "file" || rec["t"] === "nfc_all" || rec["t"] === "nfc_probe") continue;
      bad.push(...checkRecord(rec));
    }
    return bad;
  });
}

for (const name of ["common", "rubric", "history"]) {
  describe(`golden ${name}`, () => {
    const { header, records } = readGolden(join(GOLDEN, `${name}.jsonl.gz`));

    test("was written by CPython 3.11", () => {
      expect(header.implementation).toBe("CPython");
      expect(header.python.startsWith("3.11.")).toBe(true);
      expect(records.some((r) => r["t"] === "public")).toBe(true);
    });

    test("every call and constant matches CPython", () => {
      const bad = runAll(records);
      expect(bad.slice(0, 10)).toEqual([]);
      expect(bad.length).toBe(0);
    });

    if (name === "common") {
      test("every file reader and writer matches CPython", () => {
        const bad = withCapture(() => checkFileRecords(records));
        expect(bad.slice(0, 10)).toEqual([]);
        expect(bad.length).toBe(0);
      });
    }
  });
}

describe("nfc", () => {
  const { records } = readGolden(join(GOLDEN, "common.jsonl.gz"));

  test("every code point, alone and beside a combining mark, as CPython 3.11", () => {
    const all = records.find((r) => r["t"] === "nfc_all");
    expect(all).toBeDefined();
    const want = new Map<string, string>();
    for (const [cp, probe, out] of (all as { changes: [number, number, string][] }).changes) {
      want.set(`${cp}:${probe}`, out);
    }
    const probes = [
      (c: string) => c,
      (c: string) => c + "̴",
      (c: string) => "ͅ" + c,
      (c: string) => "a" + c + "́",
    ];
    const bad: string[] = [];
    let changed = 0;
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      probes.forEach((probe, i) => {
        const s = probe(c);
        const got = nfc(s);
        const key = `${cp}:${i}`;
        const expected = want.get(key) ?? s;
        if (got !== s) changed++;
        if (got !== expected && bad.length < 20) bad.push(`U+${cp.toString(16)} probe ${i}`);
      });
    }
    expect(bad).toEqual([]);
    expect(changed).toBe(want.size);
  }, 120_000);

  test("sequences of the characters Unicode added after 14.0, and random marks", () => {
    const bad: string[] = [];
    let n = 0;
    for (const rec of records) {
      if (rec["t"] !== "nfc_probe") continue;
      n++;
      if (nfc(rec["s"] as string) !== rec["nfc"]) bad.push(JSON.stringify(rec));
    }
    expect(n).toBeGreaterThan(3000);
    expect(bad.slice(0, 10)).toEqual([]);
  });
});
