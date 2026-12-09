// scripts/_pystr.ts against CPython 3.11: the committed golden (zero differences, every code point's classes and
// case mappings included), then targeted cases. Expected values were printed by CPython 3.11.11.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loads, pyDict } from "../scripts/_pyjson.ts";
import { float, floatRepr } from "../scripts/_pynum.ts";
import {
  contains,
  PyDateTime,
  SequenceMatcher,
  casefold,
  cpLen,
  cpSlice,
  fromisoformat,
  getCloseMatches,
  htmlEscape,
  isoformat,
  lower,
  pyRepr,
  readText,
  rsplit,
  shlexQuote,
  sortedStrs,
  split,
  splitlines,
  strftime,
  strip,
  strptime,
  totalSeconds,
  tuple,
  unifiedDiff,
  upper,
  utcNow,
  utf8Decode,
  utf8Encode,
  writeText,
} from "../scripts/_pystr.ts";
import { checkPystr } from "./golden-gen/check_pystr.ts";
import { collect, readGolden } from "./golden-gen/golden.ts";

const GOLDEN = join(import.meta.dir, "golden", "pystr.jsonl.gz");

describe("golden", () => {
  const { header, records } = readGolden(GOLDEN);

  test("was written by CPython 3.11", () => {
    expect(header.implementation).toBe("CPython");
    expect(header.python.startsWith("3.11.")).toBe(true);
    expect(records.some((r) => r["t"] === "ucd")).toBe(true);
  });

  test("every record matches CPython", () => {
    const bad = collect(records, checkPystr);
    expect(bad.slice(0, 20)).toEqual([]);
    expect(bad.length).toBe(0);
  });
});

describe("repr", () => {
  test("quote choice, escapes, printability", () => {
    expect(pyRepr("it's")).toBe(`"it's"`);
    expect(pyRepr(`a"b'c`)).toBe(`'a"b\\'c'`);
    expect(pyRepr("\x00\x7f\x85\xa0​\u{1F600}\ud800\u{E0001}")).toBe(
      "'\\x00\\x7f\\x85\\xa0\\u200b\u{1F600}\\ud800\\U000e0001'",
    );
  });

  test("containers", () => {
    expect(pyRepr([1, float(1), null, true, "x", pyDict({ a: tuple(1) })])).toBe(
      "[1, 1.0, None, True, 'x', {'a': (1,)}]",
    );
    expect(pyRepr(tuple(1))).toBe("(1,)");
  });

  test("a code point Unicode assigned after 14.0 is escaped, as CPython 3.11 escapes it", () => {
    // U+1FAE8 (Unicode 15) is printable to ICU, unassigned to CPython 3.11.
    expect(pyRepr("\u{1FAE8}")).toBe("'\\U0001fae8'");
  });
});

describe("strings", () => {
  test("split, rsplit, splitlines, strip with Python's sets", () => {
    expect(split(" a  b c ", null, 1)).toEqual(["a", "b c "]);
    expect(rsplit("a,b,,c", ",", 1)).toEqual(["a,b,", "c"]);
    expect(splitlines("x\r\ny\x1cz\x85", true)).toEqual(["x\r\n", "y\x1c", "z\x85"]);
    expect(strip(" \x1c﻿a　")).toBe("﻿a");
    expect(() => split("a", "")).toThrow("empty separator");
  });

  test("case", () => {
    expect(lower("ΣΑΣ ΑΣ")).toBe("σας ας");
    expect(casefold("Straße")).toBe("strasse");
    expect(upper("ﬁ")).toBe("FI");
    // Unicode 16 gave ƛ an uppercase; CPython 3.11 (Unicode 14) has none.
    expect(upper("ƛ")).toBe("ƛ");
  });

  test("code points", () => {
    expect(cpLen("\u{1F600}a")).toBe(2);
    expect(cpSlice("a\u{1F600}bc", null, null, -1)).toBe("cb\u{1F600}a");
    expect(sortedStrs(["～", "\u{1F600}", "a"])).toEqual(["a", "～", "\u{1F600}"]);
  });

  test("shlex.quote, html.escape", () => {
    expect(shlexQuote("it's here")).toBe(`'it'"'"'s here'`);
    expect(shlexQuote("a-b_c.d/e:f")).toBe("a-b_c.d/e:f");
    expect(shlexQuote("")).toBe("''");
    expect(htmlEscape(`<a href="x">'&`)).toBe("&lt;a href=&quot;x&quot;&gt;&#x27;&amp;");
  });
});

describe("datetime", () => {
  test("fromisoformat, strptime, isoformat, strftime", () => {
    expect(isoformat(fromisoformat("2026-11-22T14:05:00+01:30"))).toBe("2026-11-22T14:05:00+01:30");
    expect(isoformat(strptime("2026-1-5t9:3:7z", "%Y-%m-%dT%H:%M:%SZ"))).toBe("2026-01-05T09:03:07");
    expect(() => fromisoformat("2026-11-22T24:00")).toThrow("hour must be in 0..23");
    expect(() => fromisoformat("+026-11-22")).toThrow("Invalid isoformat string: '+026-11-22'");
    const t = new PyDateTime(2026, 12, 7, 9, 5, 3, 0, 0);
    expect(strftime(t, "%Y%m%dT%H%M%SZ")).toBe("20261207T090503Z");
    expect(strftime(utcNow(), "%Y").length).toBe(4);
  });

  test("total_seconds across offsets", () => {
    const a = new PyDateTime(2026, 11, 22, 14, 5, 0, 0, 0);
    const b = new PyDateTime(2026, 11, 22, 13, 4, 59, 500000, -3600 * 1e6);
    expect(floatRepr(totalSeconds(a, b))).toBe("0.5");
    expect(() => totalSeconds(a, new PyDateTime(2026, 1, 1))).toThrow("can't subtract offset-naive");
  });
});

describe("UTF-8 as Python's codec (review M1, M2)", () => {
  test("a BOM survives a read, so json.loads refuses it as Python does", () => {
    const dir = mkdtempSync(join(tmpdir(), "pystr-"));
    const path = join(dir, "bom.json");
    writeFileSync(path, Uint8Array.from([0xef, 0xbb, 0xbf, 0x31, 0x0d, 0x0a]));
    const text = readText(path);
    expect(text).toBe("﻿1\n");
    expect(() => loads(text)).toThrow("Unexpected UTF-8 BOM (decode using utf-8-sig): line 1 column 1 (char 0)");
    writeText(path, "é\n");
    expect(readText(path)).toBe("é\n");
  });

  test("strict decode and encode raise Python's errors", () => {
    // CPython 3.11.11: b"a\xe2\x82".decode(), b"\xff".decode(), "a\ud800".encode(), "\udc00\ud800x".encode()
    expect(() => utf8Decode(Uint8Array.from([0x61, 0xe2, 0x82]))).toThrow(
      "'utf-8' codec can't decode bytes in position 1-2: unexpected end of data",
    );
    expect(() => utf8Decode(Uint8Array.from([0xff]))).toThrow(
      "'utf-8' codec can't decode byte 0xff in position 0: invalid start byte",
    );
    expect(() => utf8Encode("a\ud800")).toThrow(
      "'utf-8' codec can't encode character '\\ud800' in position 1: surrogates not allowed",
    );
    expect(() => utf8Encode("\udc00\ud800x")).toThrow(
      "'utf-8' codec can't encode characters in position 0-1: surrogates not allowed",
    );
    expect(utf8Decode(Uint8Array.from([0x61, 0xff, 0x62]), "replace")).toBe("a�b");
  });
});

describe("difflib", () => {
  test("unified_diff, with the 'No newline' line left to the caller", () => {
    expect(unifiedDiff(["a\n", "b\n", "c"], ["a\n", "c"], "a/x", "b/x")).toEqual([
      "--- a/x\n", "+++ b/x\n", "@@ -1,3 +1,2 @@\n", " a\n", "-b\n", " c",
    ]);
  });

  test("SequenceMatcher opcodes and get_close_matches", () => {
    const sm = new SequenceMatcher("the cat sat".split(" "), "the dog sat down".split(" "), false);
    expect(sm.getOpcodes()).toEqual([
      ["equal", 0, 1, 0, 1], ["replace", 1, 2, 1, 2], ["equal", 2, 3, 2, 3], ["insert", 3, 3, 3, 4],
    ]);
    expect(getCloseMatches("harnes", ["harness_version", "model", "git_sha"], 1)).toEqual([]);
    expect(getCloseMatches("modle", ["model", "mode", "git_sha"], 1)).toEqual(["mode"]);
  });
});

describe("contains (Python's `in` on str)", () => {
  test("by code point: a lone surrogate does not match half of an astral character", () => {
    expect(contains("x \u{1F600}", "\ud83d")).toBe(false);
    expect(contains("x \u{1F600}", "\ude00")).toBe(false);
    expect(contains("x \u{1F600}", "\u{1F600}")).toBe(true);
    expect(contains("\u{1F600}\ud83d", "\ud83d")).toBe(true); // the second, a real lone surrogate
    expect(contains("abc", "")).toBe(true);
    expect(contains("", "")).toBe(true);
    expect(contains("abc", "bc")).toBe(true);
    expect(contains("abc", "cb")).toBe(false);
  });
});
