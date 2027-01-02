// scripts/_yaml11.ts against CPython 3.11 + PyYAML through convert_suite.strict_loader
// (tests-ts/golden/yaml11.json, a frozen record: its generator imported convert_suite.py,
// `git show cd11fdae:evalup/tests-ts/golden-gen/gen_yaml11.py`). Zero differences, where a difference is:
//   - a value: type-tagged, so 1 vs 1.0 vs "1" vs true are all different; key order included;
//   - a load that one side refuses and the other accepts, or a yaml.YAMLError (exit 2) against another exception
//     (a traceback in convert_suite);
//   - convert_suite's withheld message for a case file ("a duplicate key at line L, column C" / "not valid YAML at
//     ..."): evalup's own wording, with PyYAML's line and column;
//   - the class and full str(exc) of every exception, YAMLError or not: scanner and parser errors come from
//     _yaml11_scan.ts, a port of PyYAML's own scanner and parser, so their wording and marks are PyYAML's too.
// The cases include the stage 0d review's findings and a sample of its mutation fuzz of two real case files.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PyDict, PyTuple, dumps } from "../scripts/_pyjson.ts";
import { PyFloat } from "../scripts/_pynum.ts";
import { isoformat, PyDate } from "../scripts/_pystr.ts";
import { loadYaml, PySet, YamlError, type YamlKey, type YamlValue } from "../scripts/_yaml11.ts";
import { type GoldenCase, normalise, run } from "./golden/yaml11_encode.ts";

interface Golden {
  python: string;
  pyyaml: string;
  cases: GoldenCase[];
}

const golden = JSON.parse(readFileSync(join(import.meta.dir, "golden", "yaml11.json"), "utf8")) as Golden;

function differences(): string[] {
  const out: string[] = [];
  for (const c of golden.cases) {
    const got = run(c.input);
    const label = `${c.name} ${JSON.stringify(c.input.slice(0, 80))}`;
    if (c.value !== undefined) {
      if (got.value === undefined) out.push(`${label}: want a value, got ${JSON.stringify(got.error)}`);
      else if (JSON.stringify(normalise(c.value)) !== JSON.stringify(got.value)) {
        out.push(`${label}: value ${JSON.stringify(got.value)} != ${JSON.stringify(normalise(c.value))}`);
      }
      continue;
    }
    const want = c.error;
    const have = got.error;
    if (want === undefined) continue;
    if (have === undefined) {
      out.push(`${label}: want ${want.class}, got a value`);
      continue;
    }
    if (want.yaml !== have.yaml || want.class !== have.class || want.message !== have.message) {
      out.push(`${label}: want ${want.class} ${want.message} | got ${have.class} ${have.message}`);
    }
    if (want.yaml && want.withheld !== have.withheld) {
      out.push(`${label}: withheld ${have.withheld ?? ""} != ${want.withheld ?? ""}`);
    }
  }
  return out;
}

describe("goldens from CPython + PyYAML", () => {
  test("were made by CPython 3.11 and PyYAML 6", () => {
    expect(golden.python.startsWith("3.11.")).toBe(true);
    expect(golden.pyyaml.startsWith("6.")).toBe(true);
    expect(golden.cases.length).toBeGreaterThan(4000);
  });

  test("every case loads as PyYAML loads it", () => {
    expect(differences()).toEqual([]);
  });
});

describe("speed (review M4: marks were found by walking from the start each time)", () => {
  test("a 10,000-line file loads in well under 3 s", () => {
    const lines: string[] = [];
    for (let i = 0; i < 2000; i++) lines.push(`k${i}:`, '  text: "line one', '  line two"', "  tags: [a,", "  b]");
    const started = performance.now();
    const doc = loadYaml(`${lines.join("\n")}\n`) as PyDict<YamlValue, YamlKey>;
    expect(doc.size).toBe(2000);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  test("1,100 quoted values with continuation lines load (review L1)", () => {
    const text = Array.from({ length: 1100 }, (_, i) => `k${i}: "line one\nline two"\n`).join("");
    const doc = loadYaml(text) as PyDict<YamlValue, YamlKey>;
    expect(doc.get("k1099")).toBe("line one line two");
  });
});

describe("the value types (stage 0b's)", () => {
  type Dict = PyDict<YamlValue, YamlKey>;

  test("ints are numbers, bigint past 2^53 - 1; integral floats are PyFloat; NaN is a PyFloat", () => {
    const map = loadYaml("a: 1\nb: 1.0\nc: 0.5\nd: 12345678901234567890\ne: -0.0\nf: .nan\n") as Dict;
    expect(map).toBeInstanceOf(PyDict);
    expect(map.get("a")).toBe(1);
    expect(map.get("b")).toBeInstanceOf(PyFloat);
    expect((map.get("b") as PyFloat).value).toBe(1);
    expect(map.get("c")).toBe(0.5);
    expect(map.get("d")).toBe(12345678901234567890n);
    expect(Object.is((map.get("e") as PyFloat).value, -0)).toBe(true);
    expect(Number.isNaN((map.get("f") as PyFloat).value)).toBe(true);
  });

  test("a dict keeps integer-like keys where they were written, with Python key equality", () => {
    const map = loadYaml("b: 1\n'10': 2\n'2': 3\n1: 4\n") as Dict;
    expect([...map.keys()]).toEqual(["b", "10", "2", 1]);
    expect(map.get(true)).toBe(4);
    expect(map.get(new PyFloat(1))).toBe(4);
  });

  test("_pyjson writes what convert_suite's json.dumps writes", () => {
    const map = loadYaml("b: 1.0\n10: [x, 2]\nc: {d: ~}\n") as Dict;
    expect(dumps(map)).toBe('{"b": 1.0, "10": ["x", 2], "c": {"d": null}}');
  });

  test("two .nan keys are one key, two float('nan') keys are two", () => {
    expect(() => loadYaml(".nan: a\n.NaN: b\n")).toThrow(YamlError);
    const map = loadYaml("!!float nan: a\n!!float nan: b\n") as Dict;
    expect(map.size).toBe(2);
  });

  test("a date is _pystr's PyDate, a usable dict key", () => {
    const map = loadYaml("as_of: 2026-09-01\n2026-09-01: x\n") as Dict;
    const date = map.get("as_of");
    expect(date).toBeInstanceOf(PyDate);
    expect(isoformat(date as PyDate)).toBe("2026-09-01");
    expect(map.get(new PyDate(2026, 9, 1))).toBe("x");
  });

  test("!!set is a PySet, !!omap a list of PyTuple", () => {
    const map = loadYaml("s: !!set {a, b}\no: !!omap [x: 1]\n") as Dict;
    expect(map.get("s")).toBeInstanceOf(PySet);
    expect((map.get("s") as PySet).values()).toEqual(["a", "b"]);
    const omap = map.get("o") as PyTuple[];
    expect(omap[0]).toBeInstanceOf(PyTuple);
    expect(omap[0]?.items).toEqual(["x", 1]);
  });

  test("a duplicate key is a YamlError with convert_suite's message", () => {
    let caught: unknown;
    try {
      loadYaml("a: 1\na: 2\n");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(YamlError);
    const err = caught as YamlError;
    expect(err.problem).toBe("duplicate key 'a': YAML keeps only the last, so the earlier value would vanish silently");
    expect(err.problemMark).toEqual({ line: 1, column: 0, pointer: 5 });
  });
});
