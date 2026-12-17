// urllib's header names against CPython 3.11: Request.add_header stores key.capitalize() and AbstractHTTPHandler
// sends name.title(). Both title-case a first letter, which is not its upper case for 135 code points (`ß` is `Ss`,
// `ﬁ` `Fi`), so `x-ß` goes out as `X-Ss`, never `X-SS`. The golden (tests-ts/golden/header_case.json) is CPython
// 3.11.11's: every such code point, plus 310 names from them and a few ASCII and special-case letters (seed 20261217).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { capitalize, title } from "../scripts/_pyhttp.ts";
import { titleChar } from "../scripts/_pystr.ts";

const GOLDEN = JSON.parse(readFileSync(join(import.meta.dir, "golden", "header_case.json"), "utf8")) as {
  title_char: Record<string, string>;
  names: [string, string, string][];
};

describe("header case", () => {
  test("titleChar is str.title() of one character", () => {
    const bad = Object.entries(GOLDEN.title_char).filter(([c, t]) => titleChar(c) !== t);
    expect(bad).toEqual([]);
    expect(Object.keys(GOLDEN.title_char).length).toBeGreaterThanOrEqual(135);
  });
  test("capitalize and title are CPython's", () => {
    const bad = GOLDEN.names.filter(([n, c, t]) => capitalize(n) !== c || title(n) !== t);
    expect(bad).toEqual([]);
    expect(title("x-ß")).toBe("X-Ss");
  });
});
