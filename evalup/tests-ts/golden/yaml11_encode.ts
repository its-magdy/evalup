// The tagged encoding tests-ts/golden-gen/gen_yaml11.py writes, made from a _yaml11 value, and the comparison of
// one golden case with what _yaml11 does. Shared by tests-ts/yaml11.test.ts and ad-hoc debugging.
import { PyDict, PyTuple } from "../../scripts/_pyjson.ts";
import { floatRepr, PyFloat } from "../../scripts/_pynum.ts";
import { isoformat, PyDate, PyDateTime, pyRepr } from "../../scripts/_pystr.ts";
import { loadYaml, PySet, YamlCrash, YamlError, type YamlValue } from "../../scripts/_yaml11.ts";

export type Encoded =
  | { t: "null" }
  | { t: "bool"; v: boolean }
  | { t: "int"; v: string }
  | { t: "float"; v: string }
  | { t: "str"; v: string }
  | { t: "bytes"; v: string }
  | { t: "date" | "datetime"; v: string; repr: string }
  | { t: "list"; id: number; v: Encoded[] }
  | { t: "map"; id: number; v: Array<[Encoded, Encoded]> }
  | { t: "set"; id: number; v: Encoded[] }
  | { t: "ref"; id: number };

export interface GoldenError {
  yaml: boolean;
  class: string;
  message: string;
  withheld?: string;
}

export interface GoldenCase {
  name: string;
  input: string;
  value?: Encoded;
  error?: GoldenError;
}

/** A canonical string for an encoded value, for ordering set members the same way on both sides. */
export function canon(e: Encoded): string {
  if (e.t === "list" || e.t === "set") return `${e.t}[${e.v.map(canon).join(",")}]`;
  if (e.t === "map") return `map{${e.v.map(([k, v]) => `${canon(k)}:${canon(v)}`).join(",")}}`;
  if (e.t === "ref") return `ref${e.id}`;
  if (e.t === "null") return "null";
  return `${e.t}(${JSON.stringify(e.v)})`;
}

export function encode(value: YamlValue, memo: Map<object, number> = new Map()): Encoded {
  if (value === null) return { t: "null" };
  if (typeof value === "boolean") return { t: "bool", v: value };
  if (typeof value === "bigint") return { t: "int", v: value.toString() };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { t: "int", v: String(value) } : { t: "float", v: floatRepr(value) };
  }
  if (value instanceof PyFloat) return { t: "float", v: floatRepr(value.value) };
  if (typeof value === "string") return { t: "str", v: value };
  if (value instanceof Uint8Array) return { t: "bytes", v: Buffer.from(value).toString("hex") };
  if (value instanceof PyDateTime) return { t: "datetime", v: isoformat(value), repr: pyRepr(value) };
  if (value instanceof PyDate) return { t: "date", v: isoformat(value), repr: pyRepr(value) };
  const seen = memo.get(value);
  if (seen !== undefined) return { t: "ref", id: seen };
  const id = memo.size;
  memo.set(value, id);
  if (Array.isArray(value)) return { t: "list", id, v: value.map((v) => encode(v, memo)) };
  // A tuple (of !!omap / !!pairs) is written as a list, as the generator writes it.
  if (value instanceof PyTuple) return { t: "list", id, v: value.items.map((v) => encode(v as YamlValue, memo)) };
  if (value instanceof PyDict) {
    return { t: "map", id, v: [...value.entries()].map(([k, v]) => [encode(k, memo), encode(v, memo)] as [Encoded, Encoded]) };
  }
  if (value instanceof PySet) {
    const items = value.values().map((v) => encode(v, memo));
    items.sort((a, b) => (canon(a) < canon(b) ? -1 : canon(a) > canon(b) ? 1 : 0));
    return { t: "set", id, v: items };
  }
  throw new Error("unencodable value");
}

/** Sets are compared as sorted by canon() on both sides (Python's order is its hash order). */
export function normalise(e: Encoded): Encoded {
  if (e.t === "list") return { ...e, v: e.v.map(normalise) };
  if (e.t === "map") return { ...e, v: e.v.map(([k, v]) => [normalise(k), normalise(v)] as [Encoded, Encoded]) };
  if (e.t === "set") {
    const items = e.v.map(normalise);
    items.sort((a, b) => (canon(a) < canon(b) ? -1 : canon(a) > canon(b) ? 1 : 0));
    return { ...e, v: items };
  }
  return e;
}

/** convert_suite.load_yaml's withheld message for a YAMLError. */
export function withheld(err: YamlError): string {
  const where = err.problemMark === null ? "" : ` at line ${err.problemMark.line + 1}, column ${err.problemMark.column + 1}`;
  const what = (err.problem ?? "").startsWith("duplicate key") ? "a duplicate key" : "not valid YAML";
  return what + where;
}

export interface Outcome {
  value?: Encoded;
  error?: GoldenError;
}

export function run(input: string): Outcome {
  try {
    return { value: normalise(encode(loadYaml(input))) };
  } catch (err) {
    if (err instanceof YamlError) {
      return {
        error: { yaml: true, class: err.pyClass, message: err.message.split(/\s+/).filter(Boolean).join(" "), withheld: withheld(err) },
      };
    }
    if (err instanceof YamlCrash) return { error: { yaml: false, class: err.pyClass, message: err.message } };
    throw err;
  }
}
