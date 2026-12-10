// scripts/_argparse.ts against CPython 3.11.11's argparse running every CLI's real parser
// (tests-ts/golden-gen/gen_argparse.py → tests-ts/golden/argparse.json). Each parser is rebuilt here through
// _argparse's API from the description the generator took off the live Python object, then every argv in the
// matrix must give Python's exit code, Python's `<prog>: error: <message>` line byte for byte, Python's --version
// stdout, and Python's namespace. Only --help output is not compared (docs/ts-port-handoff.md §4).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ArgparseExit,
  ArgumentParser,
  ArgumentTypeError,
  type ArgumentOptions,
  type MutuallyExclusiveGroup,
  type Namespace,
  type Nargs,
  SUPPRESS,
  type TypeFunc,
} from "../scripts/_argparse.ts";
import { floatRepr, PyFloat, pyFloatFromStr, pyIntFromStr, toNumber } from "../scripts/_pynum.ts";
import { scriptArgv } from "../scripts/_common.ts";
import { PYTHON, SCRIPTS } from "./twins.ts";

type Tagged =
  | { t: "null" }
  | { t: "suppress" }
  | { t: "bool"; v: boolean }
  | { t: "int" | "float" | "str" | "func"; v: string }
  | { t: "list"; v: Tagged[] };

interface ActionSpec {
  kind: string;
  option_strings: string[];
  dest: string;
  nargs: number | string | null;
  const: Tagged;
  default: Tagged;
  type: string | null;
  choices: Tagged[] | null;
  required: boolean;
  help_suppressed: boolean;
  metavar: string | string[] | null;
  version?: string;
  parsers?: Array<[string, ParserSpec]>;
}

interface ParserSpec {
  prog: string;
  actions: ActionSpec[];
  groups: Array<{ required: boolean; members: number[] }>;
  defaults: Array<[string, Tagged]>;
}

interface Case {
  argv: string[];
  exit: number | null;
  error?: string;
  stdout?: string | null;
  namespace?: Array<[string, Tagged]>;
}

interface Golden {
  python: string;
  clis: Array<{ name: string; parser: ParserSpec; cases: Case[] }>;
}

const golden = JSON.parse(readFileSync(join(import.meta.dir, "golden", "argparse.json"), "utf8")) as Golden;

/** A function default (set_defaults(func=cmd_check)) stands in as its name. */
class Func {
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
}

function decode(tagged: Tagged): unknown {
  switch (tagged.t) {
    case "null":
      return null;
    case "suppress":
      return SUPPRESS;
    case "bool":
      return tagged.v;
    case "int":
      return pyIntFromStr(tagged.v);
    case "float":
      return pyFloatFromStr(tagged.v);
    case "str":
      return tagged.v;
    case "func":
      return new Func(tagged.v);
    case "list":
      return tagged.v.map(decode);
  }
}

/** A canonical string for comparing a Python value with a TS one: an int is not a float (700 is not 700.0). */
function canon(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "bigint") return `int:${value}`;
  if (value instanceof PyFloat) return `float:${floatRepr(value.value)}`;
  if (typeof value === "number") {
    return Number.isInteger(value) ? `int:${BigInt(value)}` : `float:${floatRepr(value)}`;
  }
  if (typeof value === "string") return `s:${JSON.stringify(value)}`;
  if (value instanceof Func) return `f:${value.name}`;
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  return `?${String(value)}`;
}

/** converse.backoff_list, the one custom `type` the CLIs use. */
function backoff_list(text: string): Array<number | PyFloat> {
  const values: Array<number | PyFloat> = [];
  for (const part of text.split(",")) {
    if (part.trim() === "") continue;
    try {
      values.push(pyFloatFromStr(part));
    } catch {
      throw new ArgumentTypeError("a comma list of seconds");
    }
  }
  if (values.length === 0 || values.some((v) => toNumber(v) < 0)) {
    throw new ArgumentTypeError("a comma list of seconds >= 0");
  }
  return values;
}
const TYPES: Record<string, "int" | "float" | TypeFunc> = { int: "int", float: "float", backoff_list };

function options(spec: ActionSpec): ArgumentOptions {
  const opts: ArgumentOptions = {};
  if (spec.kind !== "store") opts.action = spec.kind as NonNullable<ArgumentOptions["action"]>;
  if ((spec.kind === "store" || spec.kind === "append") && spec.nargs !== null) opts.nargs = spec.nargs as Nargs;
  if (spec.kind === "store_const") opts.const = decode(spec.const);
  if (spec.kind !== "help" && spec.kind !== "version") opts.default = decode(spec.default);
  if (spec.type !== null) {
    const type = TYPES[spec.type];
    if (type === undefined) throw new Error(`no TS type for ${spec.type}`);
    opts.type = type;
  }
  if (spec.choices !== null) opts.choices = spec.choices.map(decode);
  if (spec.option_strings.length > 0 && spec.required) opts.required = true;
  if (spec.help_suppressed) opts.help = SUPPRESS;
  if (spec.metavar !== null) opts.metavar = spec.metavar;
  if (spec.version !== undefined) opts.version = spec.version;
  return opts;
}

/** Defaults the TS dest rule derives: give `dest` only when Python's differs. */
function build(spec: ParserSpec, parser: ArgumentParser = new ArgumentParser({ prog: spec.prog })): ArgumentParser {
  const groups = new Map<number, MutuallyExclusiveGroup>();
  for (const group of spec.groups) {
    const made = parser.addMutuallyExclusiveGroup({ required: group.required });
    for (const member of group.members) groups.set(member, made);
  }
  spec.actions.forEach((action, index) => {
    if (action.kind === "help") return;
    if (action.kind === "parsers") {
      const sub = parser.addSubparsers({
        ...(action.dest === SUPPRESS ? {} : { dest: action.dest }),
        required: action.required,
        ...(typeof action.metavar === "string" ? { metavar: action.metavar } : {}),
      });
      for (const [name, subSpec] of action.parsers ?? []) build(subSpec, sub.addParser(name));
      return;
    }
    const opts = options(action);
    if (action.option_strings.length > 0) {
      const long = action.option_strings.find((s) => s.startsWith("--")) ?? action.option_strings[0] ?? "";
      let bare = long;
      while (bare.startsWith("-")) bare = bare.slice(1);
      if (bare.replaceAll("-", "_") !== action.dest) opts.dest = action.dest;
      const group = groups.get(index);
      if (group !== undefined) group.addArgument(action.option_strings, opts);
      else parser.addArgument(action.option_strings, opts);
    } else {
      parser.addArgument(action.dest, opts);
    }
  });
  if (spec.defaults.length > 0) {
    const values: Record<string, unknown> = {};
    for (const [key, value] of spec.defaults) values[key] = decode(value);
    parser.setDefaults(values);
  }
  return parser;
}

function progs(spec: ParserSpec, parser: ArgumentParser, out: string[]): void {
  if (parser.prog !== spec.prog) out.push(`${parser.prog} != ${spec.prog}`);
  for (const action of spec.actions) {
    for (const [name, sub] of action.parsers ?? []) {
      if (sub.prog !== `${spec.prog} ${name}`) out.push(`${sub.prog} is not ${spec.prog} ${name}`);
    }
  }
}

function differences(cli: Golden["clis"][number]): string[] {
  const out: string[] = [];
  const parser = build(cli.parser);
  progs(cli.parser, parser, out);
  for (const c of cli.cases) {
    const label = `${cli.name} ${JSON.stringify(c.argv)}`;
    const got = parser.tryParseArgs(c.argv);
    if (got instanceof ArgparseExit) {
      if (c.exit !== got.code) {
        out.push(`${label}: exit ${got.code} ${got.stderr.trim()} != ${String(c.exit)} ${c.error ?? ""}`);
        continue;
      }
      const lines = got.stderr.split("\n").filter((l) => l !== "");
      const last = lines[lines.length - 1] ?? "";
      if (c.exit === 2 && last !== c.error) out.push(`${label}: ${last} != ${c.error ?? ""}`);
      if (typeof c.stdout === "string" && !c.argv.includes("-h") && !c.argv.includes("--help") && got.stdout !== c.stdout) {
        out.push(`${label}: stdout ${JSON.stringify(got.stdout)} != ${JSON.stringify(c.stdout)}`);
      }
      continue;
    }
    if (c.exit !== null) {
      out.push(`${label}: parsed, Python exits ${c.exit} ${c.error ?? ""}`);
      continue;
    }
    const ns: Namespace = got;
    const want = new Map((c.namespace ?? []).map(([k, v]) => [k, canon(decode(v))] as const));
    const have = new Map(Object.entries(ns).map(([k, v]) => [k, canon(v)] as const));
    for (const [k, v] of want) if (have.get(k) !== v) out.push(`${label}: ${k} = ${have.get(k) ?? "(absent)"} != ${v}`);
    for (const k of have.keys()) if (!want.has(k)) out.push(`${label}: extra ${k}`);
  }
  return out;
}

describe("goldens from every CLI's argparse parser", () => {
  test("were made by CPython 3.11 over all 31 CLIs", () => {
    expect(golden.python.startsWith("3.11.")).toBe(true);
    expect(golden.clis.length).toBe(31);
  });
  for (const cli of golden.clis) {
    test(`${cli.name}: every argv parses or fails as in Python`, () => {
      expect(differences(cli)).toEqual([]);
    });
  }
});

describe("the API", () => {
  test("error() is Python's last line and exit 2", () => {
    const parser = new ArgumentParser({ prog: "x.py" });
    const exit = parser.errorExit("--adapter-file converts one file");
    expect(exit.code).toBe(2);
    expect(exit.stderr.endsWith("x.py: error: --adapter-file converts one file\n")).toBe(true);
    expect(exit.stderr.startsWith("usage: x.py")).toBe(true);
  });

  test("type=float gives a PyFloat for an integral value, as Python's float does (700 prints 700.0)", () => {
    const parser = new ArgumentParser({ prog: "wait_run.py" });
    parser.addArgument("--timeout-s", { type: "float", default: pyFloatFromStr("540") });
    parser.addArgument("--k", { type: "int" });
    const ns = parser.tryParseArgs(["--timeout-s", "700", "--k", "3"]) as Namespace;
    expect(ns["timeout_s"]).toBeInstanceOf(PyFloat);
    expect(canon(ns["timeout_s"])).toBe("float:700.0");
    expect(canon(ns["k"])).toBe("int:3");
    expect(canon(ns["timeout_s"])).not.toBe(canon(700));
    const defaults = parser.tryParseArgs([]) as Namespace;
    expect(canon(defaults["timeout_s"])).toBe("float:540.0");
    expect(canon((parser.tryParseArgs(["--timeout-s", "0.5"]) as Namespace)["timeout_s"])).toBe("float:0.5");
  });

  test("the default prog is the running script's basename", () => {
    expect(new ArgumentParser().prog.length).toBeGreaterThan(0);
  });

  test("--help exits 0 with text on stdout", () => {
    const parser = new ArgumentParser({ prog: "x.py", description: "d" });
    parser.addArgument("--k", { type: "int", help: "k" });
    const got = parser.tryParseArgs(["--help"]);
    expect(got).toBeInstanceOf(ArgparseExit);
    expect((got as ArgparseExit).code).toBe(0);
    expect((got as ArgparseExit).stdout).toContain("--k");
  });
});

describe("stage 4-F: an argparse exit into a stream whose reader is gone, as CPython 3.11", () => {
  // Each CLI started with stdout, stderr or both a pipe whose read end was closed before it started (a Python
  // harness, as Bun has no os.pipe); the other stream captured. Python's own CLI beside it, compared on exit status
  // and the captured stream. Measured on every CLI and subcommand (373 cases, .handoff/epipe/cmp.py, 4-F).
  const HARNESS = [
    "import os, subprocess, sys",
    "closed = sys.argv[1]",
    "r, w = os.pipe(); os.close(r)",
    "out = w if closed in ('out', 'both') else subprocess.PIPE",
    "err = w if closed in ('err', 'both') else subprocess.PIPE",
    "p = subprocess.run(sys.argv[2:], stdin=subprocess.DEVNULL, stdout=out, stderr=err)",
    "sys.stdout.buffer.write((p.stdout or b'') + b'|' + (p.stderr or b''))",
    "sys.exit(p.returncode)",
  ].join("\n");
  const IGNORED = "Exception ignored in: <_io.TextIOWrapper name='<stdout>' mode='w' encoding='utf-8'>\n" +
    "BrokenPipeError: [Errno 32] Broken pipe\n";

  // 3.14 words the unraisable line otherwise ("Exception ignored while flushing sys.stdout:"); the TypeScript
  // follows 3.11, so another Python's text is not compared, only its status.
  const PY311 = Bun.spawnSync([PYTHON, "-c", "import sys; print(sys.version_info[:2] == (3, 11))"], { stdout: "pipe" })
    .stdout.toString().trim() === "True";

  function run(closed: string, argv: string[]): { code: number; captured: string } {
    const p = Bun.spawnSync([PYTHON, "-c", HARNESS, closed, ...argv], { stdout: "pipe", stderr: "inherit" });
    return { code: p.exitCode ?? -1, captured: p.stdout.toString() };
  }

  const cases: [string, string, string[], number, string][] = [
    // [cli, closed, args, Python's status, what the open stream gets ("<help>": non-empty, §4.1)]
    ["stats", "out", ["--help"], 120, "|" + IGNORED],
    ["converse", "out", ["--version"], 120, "|" + IGNORED],
    ["run_cases", "out", ["--help"], 120, "|" + IGNORED],
    ["score_cost", "out", ["--version"], 120, "|" + IGNORED],
    ["converse", "out", ["turn", "--help"], 120, "|" + IGNORED],
    ["judge_run", "out", [], 120, "|" + IGNORED],
    ["sim_run", "out", [], 120, "|" + IGNORED],
    ["stats", "err", ["--no-such-flag"], 120, "|"],
    ["converse", "err", ["start", "--nope"], 120, "|"],
    ["run_cases", "err", ["--no-such-flag"], 120, "|"],
    ["score_cost", "err", ["--no-such-flag"], 120, "|"],
    ["stats", "both", ["--help"], 120, "|"],
    ["converse", "both", ["--no-such-flag"], 120, "|"],
    ["run_cases", "err", ["--help"], 0, "<help>"],
    ["score_cost", "err", ["--version"], 0, "evalup harness 0.3.0 (scoring 1)\n|"],
  ];
  for (const [cli, closed, args, code, captured] of cases) {
    test(`${cli} ${args.join(" ") || "(no command)"}, ${closed} closed: status ${code}`, () => {
      const ts = run(closed, [...scriptArgv(join(SCRIPTS, `${cli}.ts`)), ...args]);
      const py = run(closed, [PYTHON, join(SCRIPTS, `${cli}.py`), ...args]);
      expect(ts.code).toBe(code);
      expect(py.code).toBe(code);
      if (captured === "<help>") {
        expect(ts.captured.startsWith("usage: ")).toBe(true);
        expect(py.captured.startsWith("usage: ")).toBe(true);
      } else {
        expect(ts.captured).toBe(captured);
        if (PY311) expect(py.captured).toBe(captured);
      }
    });
  }
});
