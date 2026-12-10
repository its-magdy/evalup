// scripts/_pyjson.ts against CPython 3.11's json: the committed golden (zero differences), then targeted cases.
// Expected strings below were printed by CPython 3.11.11, except where a JavaScript-only value (a Date, an Array
// key, undefined) names a JavaScript type.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pyStr } from "../scripts/_pystr.ts";
import { loadYaml } from "../scripts/_yaml11.ts";

import {
  JSONDecodeError,
  PyDict,
  PyFloat,
  PyRecursionError,
  PyTypeError,
  PyValueError,
  compareCodePoints,
  dump,
  dumps,
  float,
  get,
  isDict,
  isFloat,
  isInt,
  items,
  keys,
  loads,
  pyDict,
  pyEq,
  type PyKey,
  truthy,
  tuple,
  rawDecode,
  values,
} from "../scripts/_pyjson.ts";
import { checkPyjson } from "./golden-gen/check_pyjson.ts";
import { collect, readGolden } from "./golden-gen/golden.ts";

const GOLDEN = join(import.meta.dir, "golden", "pyjson.jsonl.gz");

describe("golden", () => {
  const { header, records } = readGolden(GOLDEN);

  test("was written by CPython 3.11", () => {
    expect(header.implementation).toBe("CPython");
    expect(header.python.startsWith("3.11.")).toBe(true);
    expect(records.length).toBeGreaterThan(5000);
  });

  test("every record matches CPython byte for byte", () => {
    const bad = collect(records, checkPyjson);
    expect(bad.slice(0, 20)).toEqual([]);
    expect(bad.length).toBe(0);
  });
});

function errorOf(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  }
  return "no error";
}

describe("loads: the value model", () => {
  test("int lexemes are numbers up to 2^53-1, then bigints", () => {
    expect(loads("9007199254740991")).toBe(9007199254740991);
    expect(loads("-9007199254740991")).toBe(-9007199254740991);
    expect(loads("9007199254740992")).toBe(9007199254740992n);
    expect(loads("-123456789012345678901234567890")).toBe(-123456789012345678901234567890n);
    expect(Object.is(loads("-0"), 0)).toBe(true);
  });

  test("integral float lexemes are PyFloat, others plain numbers", () => {
    for (const text of ["1.0", "1e3", "1E3", "-0.0", "0.0", "1e22", "100000000000000000000.0"]) {
      expect(loads(text)).toBeInstanceOf(PyFloat);
    }
    expect((loads("-0.0") as PyFloat).value).toBe(-0);
    expect(loads("1.5")).toBe(1.5);
    expect(loads("1e400")).toBe(Infinity);
    expect(loads("5e-324")).toBe(5e-324);
    expect(Number.isNaN(loads("NaN"))).toBe(true);
    expect(dumps(loads("[1.0, 1e3, -0.0, 1, 1.5]"))).toBe("[1.0, 1000.0, -0.0, 1, 1.5]");
  });

  test("isInt and isFloat are Python's isinstance, bool excluded", () => {
    expect(isInt(1)).toBe(true);
    expect(isInt(2n ** 70n)).toBe(true);
    expect(isInt(true)).toBe(false);
    expect(isInt(1.5)).toBe(false);
    expect(isInt(new PyFloat(1))).toBe(false);
    expect(isFloat(new PyFloat(1))).toBe(true);
    expect(isFloat(1.5)).toBe(true);
    expect(isFloat(NaN)).toBe(true);
    expect(isFloat(1)).toBe(false);
  });

  test("key order is as read, integer-like keys included", () => {
    const d = loads('{"b": 1, "10": 2, "2": 3, "a": 4}') as PyDict;
    expect(keys(d)).toEqual(["b", "10", "2", "a"]);
    expect(values(d)).toEqual([1, 2, 3, 4]);
    expect(items(d)).toEqual([["b", 1], ["10", 2], ["2", 3], ["a", 4]]);
    expect(dumps(d)).toBe('{"b": 1, "10": 2, "2": 3, "a": 4}');
  });

  test("a duplicate key keeps its first place and its last value", () => {
    const d = loads('{"a": 1, "b": 2, "a": 3}') as PyDict;
    expect(dumps(d)).toBe('{"a": 3, "b": 2}');
  });

  test("__proto__ is an ordinary key", () => {
    const d = loads('{"__proto__": {"x": 1}, "constructor": 2}') as PyDict;
    expect(keys(d)).toEqual(["__proto__", "constructor"]);
    expect(Object.getPrototypeOf(d)).toBe(PyDict.prototype);
    expect(dumps(d)).toBe('{"__proto__": {"x": 1}, "constructor": 2}');
  });

  test("get, set and pyDict follow dict", () => {
    const d = pyDict({ a: 1, b: null });
    expect(get(d, "a")).toBe(1);
    expect(get(d, "b", "dflt")).toBe(null);
    expect(get(d, "c")).toBe(null);
    expect(get(d, "c", 7)).toBe(7);
    d.set("a", 9);
    d.set("c", 3);
    expect(keys(d)).toEqual(["a", "b", "c"]);
    d.delete("a");
    d.set("a", 1);
    expect(keys(d)).toEqual(["b", "c", "a"]);
  });
});

describe("loads: errors", () => {
  const cases: [string, string][] = [
    ["", "JSONDecodeError: Expecting value: line 1 column 1 (char 0)"],
    ["[", "JSONDecodeError: Expecting value: line 1 column 2 (char 1)"],
    ["{", "JSONDecodeError: Expecting property name enclosed in double quotes: line 1 column 2 (char 1)"],
    ['{"a":1,}', "JSONDecodeError: Expecting property name enclosed in double quotes: line 1 column 8 (char 7)"],
    ['"\\x"', "JSONDecodeError: Invalid \\escape: line 1 column 2 (char 1)"],
    ['"\\u1234', "JSONDecodeError: Invalid \\uXXXX escape: line 1 column 3 (char 2)"],
    ['"a\nb"', "JSONDecodeError: Invalid control character at: line 1 column 3 (char 2)"],
    ["﻿1", "JSONDecodeError: Unexpected UTF-8 BOM (decode using utf-8-sig): line 1 column 1 (char 0)"],
    ['{"\u{1F600}": x}', "JSONDecodeError: Expecting value: line 1 column 7 (char 6)"],
    ["[1]x", "JSONDecodeError: Extra data: line 1 column 4 (char 3)"],
    [
      "1".repeat(4301),
      "ValueError: Exceeds the limit (4300 digits) for integer string conversion: value has 4301 digits; " +
        "use sys.set_int_max_str_digits() to increase the limit",
    ],
  ];
  for (const [text, want] of cases) {
    test(`${JSON.stringify(text.slice(0, 20))}`, () => {
      expect(errorOf(() => loads(text))).toBe(want);
    });
  }

  test("a JSONDecodeError is a ValueError with Python's attributes", () => {
    try {
      loads('{\n  "a": tru\n}');
      throw new Error("no error");
    } catch (e) {
      expect(e).toBeInstanceOf(JSONDecodeError);
      expect(e).toBeInstanceOf(PyValueError);
      const j = e as JSONDecodeError;
      expect([j.msg, j.lineno, j.colno, j.pos]).toEqual(["Expecting value", 2, 8, 9]);
    }
  });

  test("parseConstant can refuse NaN and Infinity, as loads_strict does", () => {
    const reject = (name: string): never => {
      throw new PyValueError(`${name} is not JSON`);
    };
    expect(errorOf(() => loads("[1, -Infinity]", { parseConstant: reject }))).toBe("ValueError: -Infinity is not JSON");
    expect(dumps(loads("[1, 2]", { parseConstant: reject }))).toBe("[1, 2]");
  });

  test("nesting past maxDepth is a RecursionError, named by the innermost container", () => {
    const deep = (n: number, open: string, close: string): string => open.repeat(n) + close.repeat(n);
    expect(dumps(loads(deep(992, "[", "]"))).length).toBe(992 * 2);
    expect(errorOf(() => loads(deep(993, "[", "]")))).toBe(
      "RecursionError: maximum recursion depth exceeded while decoding a JSON array from a unicode string",
    );
    expect(errorOf(() => loads('{"a":'.repeat(3) + "1" + "}".repeat(3), { maxDepth: 2 }))).toBe(
      "RecursionError: maximum recursion depth exceeded while decoding a JSON object from a unicode string",
    );
    expect(new PyRecursionError("x").name).toBe("RecursionError");
  });

  test("rawDecode starts where it is told and reports where it stopped, in UTF-16 units", () => {
    const text = 'prose {"a": [1, 2]} more {"b": NaN}';
    const at = text.indexOf("{");
    const [obj, end] = rawDecode(text, at);
    expect(dumps(obj)).toBe('{"a": [1, 2]}');
    expect(text.slice(at, end)).toBe('{"a": [1, 2]}');
    expect(errorOf(() => rawDecode("{x", 0))).toBe(
      "JSONDecodeError: Expecting property name enclosed in double quotes: line 1 column 2 (char 1)",
    );
    expect(errorOf(() => rawDecode("  1", 0))).toBe("JSONDecodeError: Expecting value: line 1 column 1 (char 0)");
  });
});

describe("dumps", () => {
  test("options as the scripts use them", () => {
    const v = loads('{"b": [1, 2.5, "é😀"], "a": {}, "c": []}');
    expect(dumps(v)).toBe('{"b": [1, 2.5, "\\u00e9\\ud83d\\ude00"], "a": {}, "c": []}');
    expect(dumps(v, { ensureAscii: false })).toBe('{"b": [1, 2.5, "é😀"], "a": {}, "c": []}');
    expect(dumps(v, { indent: 2 })).toBe(
      '{\n  "b": [\n    1,\n    2.5,\n    "\\u00e9\\ud83d\\ude00"\n  ],\n  "a": {},\n  "c": []\n}',
    );
    expect(dumps(v, { sortKeys: true, separators: [",", ":"], ensureAscii: false })).toBe(
      '{"a":{},"b":[1,2.5,"é😀"],"c":[]}',
    );
  });

  test("float repr", () => {
    const fl = [1e16, 1e15, 1e-5, 1e-4, 0.1, 5e-324, -0, 1.7976931348623157e308, 123456789012345680, 1 / 3];
    expect(dumps(fl.map((x) => float(x)))).toBe(
      "[1e+16, 1000000000000000.0, 1e-05, 0.0001, 0.1, 5e-324, -0.0, 1.7976931348623157e+308, " +
        "1.2345678901234568e+17, 0.3333333333333333]",
    );
    expect(dumps([NaN, Infinity, -Infinity])).toBe("[NaN, Infinity, -Infinity]");
  });

  test("allow_nan=False words the error as the C or the Python encoder does", () => {
    expect(errorOf(() => dumps([NaN], { allowNan: false }))).toBe(
      "ValueError: Out of range float values are not JSON compliant",
    );
    expect(errorOf(() => dumps([-Infinity], { allowNan: false, indent: 2 }))).toBe(
      "ValueError: Out of range float values are not JSON compliant: -inf",
    );
  });

  test("bool is not int, int is not float", () => {
    expect(dumps([true, false, null, 1, float(1), 10n ** 30n])).toBe(
      "[true, false, null, 1, 1.0, 1000000000000000000000000000000]",
    );
  });

  test("a plain object literal is a dict, unless JavaScript already reordered it", () => {
    expect(dumps({ layer: "authz", verdict: "pass", n: 2 })).toBe('{"layer": "authz", "verdict": "pass", "n": 2}');
    expect(errorOf(() => dumps({ b: 1, 10: 2 }))).toContain("TypeError: a plain object with the integer-like key");
  });

  test("Map keys convert as Python's dict keys do", () => {
    const m = new Map<unknown, number>([[2, 1], [10, 2], [true, 3], [null, 4], [1.5, 5]]);
    expect(dumps(m)).toBe('{"2": 1, "10": 2, "true": 3, "null": 4, "1.5": 5}');
    expect(dumps(new Map([[10, 1], [2, 2]]), { sortKeys: true })).toBe('{"2": 2, "10": 1}');
    expect(errorOf(() => dumps(new Map<unknown, number>([[1, 2], ["a", 3]]), { sortKeys: true }))).toContain(
      "TypeError: '<' not supported between instances of",
    );
    expect(errorOf(() => dumps(new Map([[[1], 2]])))).toBe(
      "TypeError: keys must be str, int, float, bool or None, not list",
    );
  });

  test("default= is called for a value with no JSON form", () => {
    const when = new Date(Date.UTC(2026, 11, 7));
    const iso = (o: unknown): unknown => {
      if (o instanceof Date) return o.toISOString().slice(0, 10);
      throw new PyTypeError(`${typeof o} has no JSON form`);
    };
    expect(dumps({ as_of: when }, { default: iso })).toBe('{"as_of": "2026-12-07"}');
    expect(errorOf(() => dumps({ as_of: when }))).toBe("TypeError: Object of type Date is not JSON serializable");
    expect(errorOf(() => dumps([undefined]))).toBe("TypeError: Object of type undefined is not JSON serializable");
  });

  test("a cycle is refused as Python refuses it", () => {
    const a: unknown[] = [];
    a.push(a);
    expect(errorOf(() => dumps(a))).toBe("ValueError: Circular reference detected");
  });

  test("sort_keys is code-point order, not UTF-16 order", () => {
    const d = pyDict({ "\u{1F600}": 1, "～": 2, a: 3 });
    expect(dumps(d, { sortKeys: true, ensureAscii: false })).toBe('{"a": 3, "～": 2, "😀": 1}');
    expect(compareCodePoints("～", "\u{1F600}")).toBe(-1);
    expect(compareCodePoints("\uD800", "～")).toBe(-1);
    expect(compareCodePoints("a", "ab")).toBe(-1);
    expect(compareCodePoints("ab", "ab")).toBe(0);
  });
});

describe("review round: dict keys, tuples, dump, recursion", () => {
  test("1, 1.0 and True are one key; the first key object stays", () => {
    const d = new PyDict<string, PyKey>();
    d.set(1, "a").set(new PyFloat(1), "b").set(true, "c");
    expect(d.size).toBe(1);
    expect(dumps(d)).toBe('{"1": "c"}');
    expect(d.get(true)).toBe("c");
    expect(d.has(2n ** 70n)).toBe(false);
    d.set(2n ** 70n, "big");
    expect(d.has(new PyFloat(2 ** 70))).toBe(true);
    expect(d.has(tuple(1, "x"))).toBe(false);
    d.set(tuple(1, "x"), "t");
    expect(d.get(tuple(new PyFloat(1), "x"))).toBe("t");
    expect(errorOf(() => d.set([1] as unknown as PyKey, "list"))).toBe("TypeError: unhashable type: 'list'");
  });

  test("sort_keys raises Python's TypeError, in CPython's comparison order", () => {
    // CPython 3.11.11: json.dumps({"b": 1, "a": 2, 3: 4, "c": 5}, sort_keys=True), and {True: 1, None: 2}.
    const mixed = new PyDict<number, PyKey>([["b", 1], ["a", 2], [3, 4], ["c", 5]]);
    expect(errorOf(() => dumps(mixed, { sortKeys: true }))).toBe(
      "TypeError: '<' not supported between instances of 'int' and 'str'",
    );
    const bn = new PyDict<number, PyKey>([[true, 1], [null, 2]]);
    expect(errorOf(() => dumps(bn, { sortKeys: true }))).toBe(
      "TypeError: '<' not supported between instances of 'NoneType' and 'bool'",
    );
  });

  test("a tuple dumps as a list", () => {
    expect(dumps(tuple(1, tuple(2, 3)))).toBe("[1, [2, 3]]");
  });

  test("dump words errors as the pure-Python encoder does", () => {
    expect(errorOf(() => dump(NaN, { allowNan: false }))).toBe(
      "ValueError: Out of range float values are not JSON compliant: nan",
    );
    expect(errorOf(() => dumps(NaN, { allowNan: false }))).toBe(
      "ValueError: Out of range float values are not JSON compliant",
    );
  });

  test("dumps nesting past maxDepth is a RecursionError worded per encoder", () => {
    let v: unknown = 1;
    for (let i = 0; i < 991; i++) v = [v];
    expect(dumps(v).length).toBe(991 * 2 + 1);
    v = [v];
    expect(errorOf(() => dumps(v))).toBe(
      "RecursionError: maximum recursion depth exceeded while encoding a JSON object",
    );
    expect(errorOf(() => dumps(v, { indent: 2 }))).toBe(
      "RecursionError: maximum recursion depth exceeded while calling a Python object",
    );
  });

  test("isDict accepts a Map, as dumps and repr do", () => {
    expect(isDict(new Map())).toBe(true);
    expect(isDict(new PyDict())).toBe(true);
    expect(isDict({})).toBe(false);
  });
});

describe("pyEq", () => {
  test("a tuple equals a tuple, never a list", () => {
    expect(pyEq(tuple(1, 2), tuple(new PyFloat(1), 2))).toBe(true);
    expect(pyEq(tuple(1), [1])).toBe(false);
  });

  test("numbers compare across int, float and bool", () => {
    expect(pyEq(1, new PyFloat(1))).toBe(true);
    expect(pyEq(true, 1)).toBe(true);
    expect(pyEq(2n ** 53n + 1n, 2 ** 53)).toBe(false);
    expect(pyEq(2n ** 53n, 2 ** 53)).toBe(true);
    expect(pyEq(NaN, NaN)).toBe(false);
    expect(pyEq([NaN], [NaN])).toBe(true);
    expect(pyEq("1", 1)).toBe(false);
  });

  test("dicts ignore order, lists do not", () => {
    expect(pyEq(loads('{"a": 1, "b": [1, 2]}'), loads('{"b": [1, 2.0], "a": true}'))).toBe(true);
    expect(pyEq(loads("[1, 2]"), loads("[2, 1]"))).toBe(false);
    expect(pyEq(loads('{"a": 1}'), loads('{"a": 1, "b": 2}'))).toBe(false);
    expect(pyEq(null, null)).toBe(true);
    expect(pyEq(null, 0)).toBe(false);
  });
});

describe("truthy (stage 1)", () => {
  test("Python's bool() over the value model", () => {
    // bool(x) for each, as CPython 3.11.11 answers
    const falsy: unknown[] = [null, false, 0, -0, 0n, new PyFloat(0), new PyFloat(-0), "", [], tuple(), new PyDict(),
      new Map(), new Uint8Array()];
    const truthyValues: unknown[] = [true, 1, -1, 0.5, NaN, Infinity, 2n ** 64n, new PyFloat(1), " ", "0", [0],
      tuple(null), loads('{"a": null}'), new Uint8Array([0])];
    for (const x of falsy) expect(truthy(x)).toBe(false);
    for (const x of truthyValues) expect(truthy(x)).toBe(true);
  });
});

describe("truthy: _yaml11's sets and _pystr.pyStr's dates (stage 1 review)", () => {
  test("an empty !!set is false, a non-empty one true; str() of a date is its isoformat", () => {
    expect(truthy(loadYaml("!!set {}"))).toBe(false);
    expect(truthy(loadYaml("!!set {a: null}"))).toBe(true);
    // str(yaml.safe_load(t)) on CPython 3.11.11 with PyYAML
    expect(pyStr(loadYaml("2026-01-02"))).toBe("2026-01-02");
    expect(pyStr(loadYaml("2026-01-02 03:04:05"))).toBe("2026-01-02 03:04:05");
    expect(pyStr(loadYaml("2026-01-02T03:04:05.0006Z"))).toBe("2026-01-02 03:04:05.000600+00:00");
    expect(pyStr(loadYaml("2026-01-02 00:00:00 -5"))).toBe("2026-01-02 00:00:00-05:00");
    expect(pyStr([loadYaml("2026-01-02")])).toBe("[datetime.date(2026, 1, 2)]");
  });
});
