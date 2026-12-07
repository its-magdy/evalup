// scripts/_yaml11.ts against CPython 3.11 + PyYAML through convert_suite.strict_loader
// (tests-ts/golden-gen/gen_yaml11.py → tests-ts/golden/yaml11.json). Zero differences, where a difference is:
//   - a value: type-tagged, so 1 vs 1.0 vs "1" vs true are all different; key order included;
//   - a load that one side refuses and the other accepts, or a yaml.YAMLError (exit 2) against another exception
//     (a traceback in convert_suite);
//   - convert_suite's withheld message for a case file ("a duplicate key at line L, column C" / "not valid YAML at
//     ..."): evalup's own wording, with PyYAML's line and column;
//   - the full str(exc) of every ConstructorError, ComposerError and ReaderError (the duplicate-key message is
//     convert_suite's own), and the class and message of every other exception.
// A ScannerError's or ParserError's own text is the library's (docs/ts-port-handoff.md §4 item 3) and is not
// compared; its line and column are, through the withheld message.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  hashKey,
  loadYaml,
  PyDict,
  PyFloat,
  pyFloatRepr,
  YamlDate,
  YamlError,
} from "../scripts/_yaml11.ts";
import { type GoldenCase, normalise, run } from "./golden/yaml11_encode.ts";

interface Golden {
  python: string;
  pyyaml: string;
  cases: GoldenCase[];
}

const golden = JSON.parse(readFileSync(join(import.meta.dir, "golden", "yaml11.json"), "utf8")) as Golden;
const LIBRARY_WORDED = new Set(["ScannerError", "ParserError"]);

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
    if (want.yaml !== have.yaml) {
      out.push(`${label}: want ${want.class}, got ${have.class}`);
    } else if (!want.yaml || !LIBRARY_WORDED.has(want.class)) {
      if (want.class !== have.class || want.message !== have.message) {
        out.push(`${label}: want ${want.class} ${want.message} | got ${have.class} ${have.message}`);
      }
    } else if (!LIBRARY_WORDED.has(have.class)) {
      out.push(`${label}: want ${want.class}, got ${have.class} ${have.message}`);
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

describe("the value types", () => {
  test("ints are numbers, bigint past 2^53 - 1; integral floats are PyFloat", () => {
    const doc = loadYaml("a: 1\nb: 1.0\nc: 0.5\nd: 12345678901234567890\ne: -0.0\nf: .nan\n");
    expect(doc).toBeInstanceOf(PyDict);
    const map = doc as PyDict;
    expect(map.get("a")).toBe(1);
    expect(map.get("b")).toBeInstanceOf(PyFloat);
    expect((map.get("b") as PyFloat).value).toBe(1);
    expect(map.get("c")).toBe(0.5);
    expect(map.get("d")).toBe(12345678901234567890n);
    expect(Object.is((map.get("e") as PyFloat).value, -0)).toBe(true);
    expect(Number.isNaN(map.get("f"))).toBe(true);
  });

  test("a dict keeps integer-like keys where they were written", () => {
    const map = loadYaml("b: 1\n'10': 2\n'2': 3\n1: 4\n") as PyDict;
    expect(map.keys()).toEqual(["b", "10", "2", 1]);
    expect(map.get(true)).toBe(4);
    expect(hashKey(1)).toBe(hashKey(true));
    expect(hashKey(1)).toBe(hashKey(new PyFloat(1)));
  });

  test("a date is a YamlDate whose isoformat is what convert_suite writes", () => {
    const map = loadYaml("as_of: 2026-09-01\n") as PyDict;
    const date = map.get("as_of");
    expect(date).toBeInstanceOf(YamlDate);
    expect((date as YamlDate).isoformat()).toBe("2026-09-01");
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

  test("float repr is Python's", () => {
    expect(pyFloatRepr(1e16)).toBe("1e+16");
    expect(pyFloatRepr(1e15)).toBe("1000000000000000.0");
    expect(pyFloatRepr(0.0001)).toBe("0.0001");
    expect(pyFloatRepr(0.00001)).toBe("1e-05");
    expect(pyFloatRepr(-1.5e-7)).toBe("-1.5e-07");
  });
});
