// support/assert.ts: each assertion passes and fails where unittest's does.
import { describe, expect, test } from "bun:test";
import { PyDict, loads } from "../../scripts/_pyjson.ts";
import { float } from "../../scripts/_pynum.ts";
import {
  AssertionError, assertAlmostEqual, assertCountEqual, assertEqual, assertFalse, assertGreater, assertGreaterEqual,
  assertIn, assertIs, assertIsInstance, assertIsNone, assertIsNot, assertIsNotNone, assertLess, assertLessEqual,
  assertNotAlmostEqual, assertNotEqual, assertNotIn, assertNotRegex, assertRaises, assertRegex, assertTrue,
  failTest, pyEqual, roundIsZero, subTests, withSubTests,
} from "./assert.ts";
import { pyEval } from "./py.ts";

const fails = (fn: () => unknown, text?: string): void => {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(AssertionError);
  if (text !== undefined) expect((err as Error).message).toContain(text);
};

describe("assertEqual", () => {
  test("Python's ==: 1 == 1.0 == True, dicts in any order, a plain object against a PyDict", () => {
    assertEqual(1, float(1));
    assertEqual(true, 1);
    assertEqual(loads('{"b": 2, "a": [1, 2.0]}'), { a: [1, 2], b: 2 });
    assertEqual(new Set(["x", "y"]), new Set(["y", "x"]));
    assertEqual("a", "a");
    assertEqual(null, null);
    fails(() => assertEqual([1, 2], [2, 1]));
    fails(() => assertEqual({ a: 1 }, { a: 1, b: 2 }));
    fails(() => assertEqual("1", 1));
    fails(() => assertEqual(new Set([1]), [1]));
    fails(() => assertEqual(null, 0));
  });

  test("the message: both reprs, a diff for long values, then msg", () => {
    fails(() => assertEqual("a", "b", "why"), "'a' != 'b' : why");
    fails(() => assertEqual("one\ntwo\n", "one\nthree\n"), "+three");
    fails(() => assertEqual({ k: [1, 2] }, { k: [1, 3] }), "+  3");
  });

  test("undefined is refused, not taken for None", () => {
    fails(() => assertEqual(undefined, null), "undefined is not a Python value");
    fails(() => assertEqual(new PyDict().get("missing"), null), "undefined");
  });

  test("an integer-like key in an object literal is refused (JavaScript reorders it)", () => {
    fails(() => assertEqual({ 1: "a" }, { 1: "a" }), "integer-like");
    assertEqual(new PyDict<string, number>([[1, "a"]]), new PyDict<string, number>([[1, "a"]]));
  });

  test("assertNotEqual", () => {
    assertNotEqual(1, 2);
    fails(() => assertNotEqual(1, float(1)));
  });
});

describe("truth, None and identity", () => {
  test("assertTrue and assertFalse use Python's truthiness", () => {
    for (const x of [1, "a", [0], { a: 1 }, new Set([0]), float(0.5)]) assertTrue(x);
    for (const x of [0, "", [], {}, new Set(), null, false, float(0), new PyDict()]) assertFalse(x);
    fails(() => assertTrue([]), "is not true");
    fails(() => assertFalse("x"), "is not false");
  });

  test("assertIsNone, assertIsNotNone", () => {
    assertIsNone(null);
    assertIsNotNone(0);
    fails(() => assertIsNone(0));
    fails(() => assertIsNotNone(null));
    fails(() => assertIsNone(undefined));
  });

  test("assertIs: identity, so 1 is not True", () => {
    const o = {};
    assertIs(true, true);
    assertIs(o, o);
    fails(() => assertIs(1, true));
    fails(() => assertIs({}, {}));
    assertIsNot({}, {});
    fails(() => assertIsNot(o, o));
  });
});

describe("assertIn", () => {
  test("a substring, a list member by ==, a dict key, a set member", () => {
    assertIn("ell", "hello");
    assertIn(1, [float(1), 2]);
    assertIn({ a: 1 }, [loads('{"a": 1.0}')]);
    assertIn("k", loads('{"k": 0}'));
    assertIn("k", { k: 0 });
    assertIn(2, new Set([2]));
    assertNotIn("v", loads('{"k": "v"}'));
    fails(() => assertIn("x", "abc"), "'x' not found in 'abc'");
    fails(() => assertNotIn(1, [1]), "unexpectedly found");
  });

  test("a non-str in a str is a TypeError, as in Python", () => {
    expect(() => assertIn(1, "1")).toThrow(TypeError);
  });
});

describe("assertAlmostEqual", () => {
  test("round(abs(a - b), places) == 0, places 7 by default", () => {
    assertAlmostEqual(0.6667, 2 / 3, { places: 3 });
    assertAlmostEqual(1.00000001, 1);
    assertAlmostEqual(0.8125, 0.8124, { places: 3 });
    fails(() => assertAlmostEqual(0.5, 0.5006, { places: 3 }), "within 3 places");
    assertAlmostEqual(1, 1.4, { delta: 0.5 });
    fails(() => assertAlmostEqual(1, 2, { delta: 0.5 }), "delta");
    assertNotAlmostEqual(1, 1.1, { places: 3 });
    fails(() => assertNotAlmostEqual(1, 1));
  });

  test("roundIsZero agrees with CPython's round() on the boundaries", async () => {
    const xs: number[] = [];
    for (let places = 0; places <= 8; places++) {
      const half = 0.5 * 10 ** -places;
      for (const f of [0.999999, 0.9999999999999, 1, 1.0000000000001, 1.000001]) xs.push(half * f);
      xs.push(half, 10 ** -places, 0.49 * 10 ** -places, 0.51 * 10 ** -places);
    }
    xs.push(0.0005, 0.00049999999999999, 0.0015, 0.5, 1.5, 2.5, 0.25, 0.35, 1e-300, 0);
    const pairs: [number, number][] = [];
    for (const x of xs) for (let p = 0; p <= 8; p++) pairs.push([x, p]);
    const py = (await pyEval(`[round(x, p) == 0 for x, p in ${JSON.stringify(pairs)}]`)) as boolean[];
    const ts = pairs.map(([x, p]) => roundIsZero(x, p));
    const wrong = pairs.filter((_, i) => py[i] !== ts[i]);
    expect(wrong).toEqual([]);
  });
});

describe("assertRegex", () => {
  test("Python's re, not JavaScript's: `$` before a final newline, \\Z, inline flags", () => {
    assertRegex("a\n", "a$");
    assertRegex("x\nyz", "(?m)^yz\\Z");
    assertRegex("ABC", "(?i)abc");
    assertNotRegex("a\nb", "a$");
    fails(() => assertRegex("abc", "^b"), "Regex didn't match");
    fails(() => assertNotRegex("abc", "b"), "Regex matched: 'b'");
  });
});

describe("the others", () => {
  test("assertCountEqual is a multiset", () => {
    assertCountEqual([1, 2, 2, "a"], ["a", 2, 1, 2]);
    assertCountEqual([{ a: 1 }], [loads('{"a": 1}')]);
    fails(() => assertCountEqual([1, 2, 2], [1, 2]), "First has, second has not: [2]");
  });

  test("ordering is Python's: numbers across types, str by code point", () => {
    assertGreater(2, float(1.5));
    assertGreaterEqual(1, true);
    assertLess("Z", "a");
    assertLessEqual(float(2), 2);
    fails(() => assertGreater(1, 1), "not greater than");
    fails(() => assertLess("b", "a"));
    expect(() => assertLess("a", 1)).toThrow();
  });

  test("assertIsInstance: the JSON types, and a bool is an int", () => {
    assertIsInstance(loads("1.0"), "float");
    assertIsInstance(loads("1.5"), "float");
    assertIsInstance(loads("1"), "int");
    assertIsInstance(true, "int");
    assertIsInstance(loads("{}"), "dict");
    assertIsInstance([], "list");
    assertIsInstance("s", "str");
    fails(() => assertIsInstance(loads("1"), "float"));
    fails(() => assertIsInstance(loads("1.0"), "int"));
  });

  test("assertRaises returns the error, and fails when nothing is raised", async () => {
    const err = await assertRaises(RangeError, () => {
      throw new RangeError("r");
    });
    expect(err.message).toBe("r");
    let missed: unknown;
    try {
      await assertRaises(RangeError, () => undefined);
    } catch (e) {
      missed = e;
    }
    expect(missed).toBeInstanceOf(AssertionError);
    expect(() => failTest("stop")).toThrow("stop");
  });

  test("pyEqual is the same comparison", () => {
    expect(pyEqual({ a: [1] }, loads('{"a": [1.0]}'))).toBe(true);
    expect(pyEqual([1], [1, 1])).toBe(false);
  });
});

// The lane 0 review and verify: places unittest fails and the first cut of assert.ts passed.
describe("the lane 0 review's widenings", () => {
  test("assertGreaterEqual and assertLessEqual fail on a NaN", () => {
    fails(() => assertGreaterEqual(Number.NaN, 0));
    fails(() => assertLessEqual(1, Number.NaN));
    assertGreaterEqual(1, 1.0);
    assertLessEqual(2, 2);
    assertGreaterEqual(2, 1);
  });

  test("assertRegex refuses an empty pattern", () => {
    fails(() => assertRegex("abc", ""), "expected_regex must not be empty.");
  });

  test("a set collapses members that are == ({1, True} == {1})", () => {
    assertEqual(new Set([1, true]), new Set([1]));
    assertEqual(new Set([1, 1.0, true]), new Set([1]));
    assertNotEqual(new Set([1, 2]), new Set([1]));
  });

  test("assertIs refuses a number: === cannot fail assertIs(1, 1.0)", () => {
    expect(() => assertIs(1, 1.0)).toThrow(TypeError);
    fails(() => assertIs(1, true));
    assertIs(true, true);
    assertIs(null, null);
    fails(() => assertIs(true, false));
  });

  test("assertIn compares by code point: a lone surrogate is not inside an astral character", () => {
    fails(() => assertIn("\ud83d", "\u{1f600}"));
    assertIn("\ud83d", "a\ud83db");
    assertIn("\u{1f600}", "x\u{1f600}y");
  });

  test("assertAlmostEqual refuses places and delta together", () => {
    expect(() => assertAlmostEqual(1, 1, { places: 2, delta: 0.1 })).toThrow("specify delta or places not both");
    expect(() => assertNotAlmostEqual(1, 2, { places: 2, delta: 0.1 })).toThrow("specify delta or places not both");
  });
});

describe("subTests", () => {
  test("every case runs, the failures are reported together with their parameters", async () => {
    const ran: number[] = [];
    let err: unknown;
    try {
      await subTests((n: number) => `n=${n}`, [1, 2, 3, 4], (n) => {
        ran.push(n);
        assertEqual(n % 2, 1);
      });
    } catch (e) {
      err = e;
    }
    expect(ran).toEqual([1, 2, 3, 4]);
    expect(err).toBeInstanceOf(AssertionError);
    const msg = (err as Error).message;
    expect(msg).toStartWith("2 of 4 subtests failed:");
    expect(msg).toContain("[n=2] 0 != 1");
    expect(msg).toContain("[n=4] 0 != 1");
  });

  test("an async case; a string label names the parameter", async () => {
    await subTests("name", ["a", "b"], async (s) => {
      await Bun.sleep(1);
      assertIn(s, "ab");
    });
    let err: unknown;
    try {
      await subTests("name", ["a", "z"], (s) => assertIn(s, "ab"));
    } catch (e) {
      err = e;
    }
    expect((err as Error).message).toContain("[name='z']");
  });

  test("withSubTests: blocks that are not one loop, the body keeps going", async () => {
    const after: string[] = [];
    let err: unknown;
    try {
      await withSubTests(async (subTest) => {
        await subTest("first", () => assertTrue(false));
        after.push("still running");
        await subTest("second", () => assertTrue(true));
      });
    } catch (e) {
      err = e;
    }
    expect(after).toEqual(["still running"]);
    expect((err as Error).message).toStartWith("1 of 2 subtests failed:\n[first]");
  });
});
