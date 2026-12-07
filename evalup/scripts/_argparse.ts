// The subset of Python's argparse the 31 CLIs use, with CPython 3.11's parsing semantics and error lines: a port
// of argparse.ArgumentParser.parse_known_args and what it calls (3.11.11, the oracle's interpreter). The exit code
// (2) and the `<prog>: error: <message>` line are Python's byte for byte; tests-ts/argparse.test.ts holds them to
// goldens made by running every CLI's real parser (tests-ts/golden-gen/gen_argparse.py).
//
// Allowed to differ (docs/ts-port-handoff.md §4): the `--help` text and the `usage:` block, which here are short
// and plain; and abbreviations: `--out` for `--output` is "unrecognized arguments", not the option. A single-dash
// option with its value attached (`-ofile`) and combined single-dash flags are not abbreviations and work.
//
// Supported: actions store, store_const, store_true, store_false, append, count, help, version; type int, float
// or a function (which may throw ArgumentTypeError); choices; nargs ?, *, +, N, REMAINDER (argparse.REMAINDER);
// required; default (a string default goes through `type`, as in Python); dest; metavar; mutually exclusive
// groups; subparsers (add_subparsers / addParser, with set_defaults); `--`; negative numbers as values; `-` as a
// value. Not supported, because no CLI uses them: parse_known_args with extras returned, fromfile_prefix_chars,
// prefix characters other than `-`, argument groups (they only affect --help), append_const, extend.
//
// The program name is the running script's basename (`x.ts`), as Python's is `x.py`, unless `prog` is given; a
// subparser's is `<parent prog> <name>`. The oracle normalises `.py`/`.ts` in the error line (§10).
import { writeSync } from "node:fs";
import { basename } from "node:path";

export const SUPPRESS = "==SUPPRESS==";
export const OPTIONAL = "?";
export const ZERO_OR_MORE = "*";
export const ONE_OR_MORE = "+";
export const REMAINDER = "...";
const PARSER = "A...";

export type Nargs = number | "?" | "*" | "+" | "..." | "A...";

/** Raised by a `type` function: its message becomes `argument --x: <message>`. */
export class ArgumentTypeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgumentTypeError";
  }
}

/** A finished parse that Python ends with sys.exit: the code and what went to stdout and stderr. */
export class ArgparseExit extends Error {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  constructor(code: number, stdout: string, stderr: string) {
    super(`argparse exit ${code}`);
    this.name = "ArgparseExit";
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

/** An argparse.ArgumentError: `argument <name>: <message>`. */
class ArgumentError extends Error {
  constructor(action: Action | null, message: string) {
    const name = action === null ? null : actionName(action);
    super(name === null ? message : `argument ${name}: ${message}`);
  }
}

export type TypeFunc = (text: string) => unknown;
export type Namespace = Record<string, unknown>;

export type ActionKind =
  | "store"
  | "store_const"
  | "store_true"
  | "store_false"
  | "append"
  | "count"
  | "help"
  | "version"
  | "parsers";

export interface ArgumentOptions {
  action?: Exclude<ActionKind, "parsers">;
  nargs?: Nargs;
  const?: unknown;
  default?: unknown;
  type?: "int" | "float" | TypeFunc;
  choices?: readonly unknown[];
  required?: boolean;
  help?: string;
  metavar?: string | readonly string[];
  dest?: string;
  version?: string;
}

class Action {
  readonly kind: ActionKind;
  readonly optionStrings: string[];
  dest: string;
  nargs: Nargs | null;
  readonly constValue: unknown;
  default: unknown;
  readonly type: "int" | "float" | TypeFunc | null;
  readonly choices: readonly unknown[] | null;
  required: boolean;
  readonly help: string | null;
  readonly metavar: string | readonly string[] | null;
  readonly version: string | null;
  /** for "parsers": name → subparser, in order */
  readonly parsers = new Map<string, ArgumentParser>();
  constructor(kind: ActionKind, optionStrings: string[], dest: string, opts: ArgumentOptions) {
    this.kind = kind;
    this.optionStrings = optionStrings;
    this.dest = dest;
    this.type = opts.type ?? null;
    this.choices = opts.choices ?? null;
    this.required = opts.required ?? false;
    this.help = opts.help ?? null;
    this.metavar = opts.metavar ?? null;
    this.version = opts.version ?? null;
    switch (kind) {
      case "store_true":
        this.nargs = 0;
        this.constValue = true;
        this.default = "default" in opts ? opts.default : false;
        break;
      case "store_false":
        this.nargs = 0;
        this.constValue = false;
        this.default = "default" in opts ? opts.default : true;
        break;
      case "store_const":
      case "count":
      case "help":
      case "version":
        this.nargs = 0;
        this.constValue = opts.const ?? null;
        this.default = kind === "help" || kind === "version" ? SUPPRESS : "default" in opts ? opts.default : null;
        break;
      case "parsers":
        this.nargs = PARSER;
        this.constValue = null;
        this.default = null;
        break;
      case "store":
      case "append":
        this.nargs = opts.nargs ?? null;
        this.constValue = opts.const ?? null;
        this.default = "default" in opts ? opts.default : null;
        break;
    }
  }
  /** What Python's `choices` holds for a subparsers action: the parser names. */
  get choiceList(): readonly unknown[] | null {
    return this.kind === "parsers" ? [...this.parsers.keys()] : this.choices;
  }
}

/** _get_action_name */
function actionName(action: Action): string | null {
  if (action.optionStrings.length > 0) return action.optionStrings.join("/");
  if (action.metavar !== null && action.metavar !== SUPPRESS) {
    return typeof action.metavar === "string" ? action.metavar : action.metavar.join(", ");
  }
  if (action.dest !== SUPPRESS) return action.dest;
  const choices = action.choiceList;
  if (choices !== null && choices.length > 0) return `{${choices.map(String).join(",")}}`;
  return null;
}

export class MutuallyExclusiveGroup {
  readonly required: boolean;
  readonly actions: Action[] = [];
  private readonly parser: ArgumentParser;
  constructor(parser: ArgumentParser, required: boolean) {
    this.parser = parser;
    this.required = required;
  }
  addArgument(names: string | readonly string[], opts: ArgumentOptions = {}): void {
    if (opts.required === true) throw new Error("mutually exclusive arguments must be optional");
    this.actions.push(this.parser.addArgument(names, opts));
  }
}

export class Subparsers {
  private readonly parent: ArgumentParser;
  readonly action: Action;
  constructor(parent: ArgumentParser, action: Action) {
    this.parent = parent;
    this.action = action;
  }
  addParser(name: string, opts: { help?: string; description?: string; prog?: string } = {}): ArgumentParser {
    const parser = new ArgumentParser({
      prog: opts.prog ?? `${this.parent.prog} ${name}`,
      ...(opts.description === undefined ? {} : { description: opts.description }),
    });
    this.action.parsers.set(name, parser);
    return parser;
  }
}

export interface ParserOptions {
  prog?: string;
  description?: string;
  epilog?: string;
  addHelp?: boolean;
}

export class ArgumentParser {
  readonly prog: string;
  readonly description: string | null;
  readonly epilog: string | null;
  private readonly actions: Action[] = [];
  private readonly optionActions = new Map<string, Action>();
  private readonly groups: MutuallyExclusiveGroup[] = [];
  private readonly defaults = new Map<string, unknown>();

  constructor(opts: ParserOptions = {}) {
    this.prog = opts.prog ?? basename(process.argv[1] ?? "");
    this.description = opts.description ?? null;
    this.epilog = opts.epilog ?? null;
    if (opts.addHelp !== false) {
      this.addArgument(["-h", "--help"], { action: "help", help: "show this help message and exit" });
    }
  }

  /** add_argument: `names` is the option strings, or one positional name. */
  addArgument(names: string | readonly string[], opts: ArgumentOptions = {}): Action {
    const list = typeof names === "string" ? [names] : [...names];
    const first = list[0] ?? "";
    let action: Action;
    if (list.length === 1 && !first.startsWith("-")) {
      if (opts.required !== undefined) throw new Error("'required' is an invalid argument for positionals");
      const nargs = opts.nargs;
      // _get_positional_kwargs: required unless nargs is ? or * (and * only with a default).
      const required = !(nargs === OPTIONAL || nargs === ZERO_OR_MORE) || (nargs === ZERO_OR_MORE && !("default" in opts));
      action = new Action(opts.action ?? "store", [], opts.dest ?? first, { ...opts, required });
    } else {
      const long = list.find((s) => s.startsWith("--")) ?? first;
      let bare = long;
      while (bare.startsWith("-")) bare = bare.slice(1);
      const dest = opts.dest ?? bare.replaceAll("-", "_");
      action = new Action(opts.action ?? "store", list, dest, opts);
      for (const s of list) this.optionActions.set(s, action);
    }
    const preset = this.defaults.get(action.dest);
    if (preset !== undefined) action.default = preset;
    this.actions.push(action);
    return action;
  }

  addMutuallyExclusiveGroup(opts: { required?: boolean } = {}): MutuallyExclusiveGroup {
    const group = new MutuallyExclusiveGroup(this, opts.required ?? false);
    this.groups.push(group);
    return group;
  }

  addSubparsers(opts: { dest?: string; required?: boolean; metavar?: string } = {}): Subparsers {
    const action = new Action("parsers", [], opts.dest ?? SUPPRESS, {
      required: opts.required ?? false,
      ...(opts.metavar === undefined ? {} : { metavar: opts.metavar }),
    });
    this.actions.push(action);
    return new Subparsers(this, action);
  }

  /** set_defaults: also the default of an existing action with that dest. */
  setDefaults(values: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(values)) {
      this.defaults.set(key, value);
      for (const action of this.actions) if (action.dest === key) action.default = value;
    }
  }

  // --------------------------------------------------------------------------------------------------------------
  // Exits

  /** parse_args: the namespace, or Python's output and exit (2 on an error, 0 after --help or --version). */
  parseArgs(argv: readonly string[]): Namespace {
    const outcome = this.tryParseArgs(argv);
    if (outcome instanceof ArgparseExit) exitWith(outcome);
    return outcome;
  }

  /** parser.error(message): the usage block and `<prog>: error: <message>` on stderr, exit 2. */
  error(message: string): never {
    exitWith(this.errorExit(message));
  }

  /** What error() would print and exit with, for a caller that must not exit (a test). */
  errorExit(message: string): ArgparseExit {
    return new ArgparseExit(2, "", `${this.formatUsage()}${this.prog}: error: ${message}\n`);
  }

  /** parse_args without exiting: the namespace, or the ArgparseExit that parseArgs would end with. */
  tryParseArgs(argv: readonly string[]): Namespace | ArgparseExit {
    try {
      const [namespace, extras] = this.parseKnownArgs([...argv]);
      if (extras.length > 0) return this.errorExit(`unrecognized arguments: ${extras.join(" ")}`);
      return namespace;
    } catch (err) {
      if (err instanceof ArgparseExit) return err;
      throw err;
    }
  }

  formatUsage(): string {
    const parts = [`usage: ${this.prog}`];
    for (const action of this.actions) {
      if (action.help === SUPPRESS) continue;
      if (action.optionStrings.length > 0) {
        const flag = action.optionStrings[0] ?? "";
        const takes = action.nargs !== 0;
        const text = takes ? `${flag} ${metavarOf(action)}` : flag;
        parts.push(action.required ? text : `[${text}]`);
      } else {
        parts.push(metavarOf(action));
      }
    }
    return `${parts.join(" ")}\n`;
  }

  formatHelp(): string {
    let out = this.formatUsage();
    if (this.description !== null) out += `\n${this.description}\n`;
    const positionals = this.actions.filter((a) => a.optionStrings.length === 0 && a.help !== SUPPRESS);
    const optionals = this.actions.filter((a) => a.optionStrings.length > 0 && a.help !== SUPPRESS);
    if (positionals.length > 0) {
      out += "\npositional arguments:\n";
      for (const a of positionals) out += `  ${metavarOf(a)}${a.help === null ? "" : `  ${a.help}`}\n`;
    }
    if (optionals.length > 0) {
      out += "\noptions:\n";
      for (const a of optionals) {
        const flags = a.optionStrings.map((s) => (a.nargs === 0 ? s : `${s} ${metavarOf(a)}`)).join(", ");
        out += `  ${flags}${a.help === null ? "" : `  ${a.help}`}\n`;
      }
    }
    if (this.epilog !== null) out += `\n${this.epilog}\n`;
    return out;
  }

  // --------------------------------------------------------------------------------------------------------------
  // The parse: argparse 3.11's parse_known_args and _parse_known_args

  private fail(message: string): never {
    throw this.errorExit(message);
  }

  /** parse_known_args: the namespace and the strings no action took. */
  parseKnownArgs(args: string[]): [Namespace, string[]] {
    const namespace: Namespace = {};
    for (const action of this.actions) {
      if (action.dest !== SUPPRESS && !(action.dest in namespace) && action.default !== SUPPRESS) {
        namespace[action.dest] = action.default;
      }
    }
    for (const [dest, value] of this.defaults) if (!(dest in namespace)) namespace[dest] = value;
    let extras: string[];
    try {
      extras = this.parseKnown(args, namespace);
    } catch (err) {
      if (err instanceof ArgumentError) this.fail(err.message);
      throw err;
    }
    const unrecognized = namespace[UNRECOGNIZED];
    if (Array.isArray(unrecognized)) {
      extras.push(...(unrecognized as string[]));
      delete namespace[UNRECOGNIZED];
    }
    return [namespace, extras];
  }

  private parseKnown(argStrings: string[], namespace: Namespace): string[] {
    const conflicts = new Map<Action, Action[]>();
    for (const group of this.groups) {
      group.actions.forEach((action, i) => {
        const list = conflicts.get(action) ?? [];
        list.push(...group.actions.slice(0, i), ...group.actions.slice(i + 1));
        conflicts.set(action, list);
      });
    }
    const optionIndices = new Map<number, OptionTuple>();
    let pattern = "";
    for (let i = 0; i < argStrings.length; i++) {
      const arg = argStrings[i] ?? "";
      if (arg === "--") {
        pattern += "-";
        pattern += "A".repeat(argStrings.length - i - 1);
        break;
      }
      const tuple = this.parseOptional(arg);
      if (tuple === null) {
        pattern += "A";
      } else {
        optionIndices.set(i, tuple);
        pattern += "O";
      }
    }
    const seen = new Set<Action>();
    const seenNonDefault = new Set<Action>();
    const extras: string[] = [];

    const takeAction = (action: Action, args: string[], optionString: string | null = null): void => {
      seen.add(action);
      const [values, isDefault] = this.getValues(action, args);
      if (!isDefault) {
        seenNonDefault.add(action);
        for (const other of conflicts.get(action) ?? []) {
          if (seenNonDefault.has(other)) {
            throw new ArgumentError(action, `not allowed with argument ${actionName(other) ?? ""}`);
          }
        }
      }
      if (values !== SUPPRESS) this.call(action, namespace, values, optionString);
    };

    const consumeOptional = (startIndex: number): number => {
      const tuple = optionIndices.get(startIndex);
      if (tuple === undefined) throw new Error("no option at index");
      let { action, optionString, sep, explicitArg } = tuple;
      const tuples: Array<[Action, string[], string]> = [];
      let stop: number;
      for (;;) {
        if (action === null) {
          extras.push(argStrings[startIndex] ?? "");
          return startIndex + 1;
        }
        if (explicitArg !== null) {
          const argCount = matchArgument(action, "A");
          if (argCount === 0 && optionString[1] !== "-" && explicitArg !== "") {
            if (sep !== null && sep !== "") throw new ArgumentError(action, `ignored explicit argument ${pyRepr(explicitArg)}`);
            if (explicitArg[0] === "-") throw new ArgumentError(action, `ignored explicit argument ${pyRepr(explicitArg)}`);
            tuples.push([action, [], optionString]);
            const char = optionString[0] ?? "-";
            optionString = char + (explicitArg[0] ?? "");
            const next = this.optionActions.get(optionString);
            if (next !== undefined) {
              action = next;
              explicitArg = explicitArg.slice(1);
              if (explicitArg === "") {
                sep = null;
                explicitArg = null;
              } else if (explicitArg[0] === "=") {
                sep = "=";
                explicitArg = explicitArg.slice(1);
              } else {
                sep = "";
              }
            } else {
              extras.push(char + explicitArg);
              stop = startIndex + 1;
              break;
            }
          } else if (argCount === 1) {
            stop = startIndex + 1;
            tuples.push([action, [explicitArg], optionString]);
            break;
          } else {
            throw new ArgumentError(action, `ignored explicit argument ${pyRepr(explicitArg)}`);
          }
        } else {
          const start = startIndex + 1;
          const argCount = matchArgument(action, pattern.slice(start));
          stop = start + argCount;
          tuples.push([action, argStrings.slice(start, stop), optionString]);
          break;
        }
      }
      for (const [a, args, opt] of tuples) takeAction(a, args, opt);
      return stop;
    };

    const positionals = this.actions.filter((a) => a.optionStrings.length === 0);
    const consumePositionals = (startIndex: number): number => {
      const counts = matchArgumentsPartial(positionals, pattern.slice(startIndex));
      let index = startIndex;
      counts.forEach((count, k) => {
        const action = positionals[k];
        if (action === undefined) return;
        const args = argStrings.slice(index, index + count);
        index += count;
        takeAction(action, args);
      });
      positionals.splice(0, counts.length);
      return index;
    };

    let startIndex = 0;
    const optionKeys = [...optionIndices.keys()];
    const maxOptionIndex = optionKeys.length > 0 ? Math.max(...optionKeys) : -1;
    while (startIndex <= maxOptionIndex) {
      const nextOptionIndex = Math.min(...optionKeys.filter((k) => k >= startIndex));
      if (startIndex !== nextOptionIndex) {
        const end = consumePositionals(startIndex);
        if (end > startIndex) {
          startIndex = end;
          continue;
        }
        startIndex = end;
      }
      if (!optionIndices.has(startIndex)) {
        extras.push(...argStrings.slice(startIndex, nextOptionIndex));
        startIndex = nextOptionIndex;
      }
      startIndex = consumeOptional(startIndex);
    }
    const stopIndex = consumePositionals(startIndex);
    extras.push(...argStrings.slice(stopIndex));

    const required: string[] = [];
    for (const action of this.actions) {
      if (seen.has(action)) continue;
      if (action.required) {
        required.push(actionName(action) ?? "");
      } else if (
        typeof action.default === "string" &&
        action.dest in namespace &&
        namespace[action.dest] === action.default &&
        action.default !== SUPPRESS
      ) {
        namespace[action.dest] = this.getValue(action, action.default);
      }
    }
    if (required.length > 0) this.fail(`the following arguments are required: ${required.join(", ")}`);
    for (const group of this.groups) {
      if (!group.required) continue;
      if (group.actions.some((a) => seenNonDefault.has(a))) continue;
      const names = group.actions.filter((a) => a.help !== SUPPRESS).map((a) => actionName(a) ?? "");
      this.fail(`one of the arguments ${names.join(" ")} is required`);
    }
    return extras;
  }

  /** _parse_optional: null for a positional string. */
  private parseOptional(arg: string): OptionTuple | null {
    if (arg === "" || arg[0] !== "-") return null;
    const exact = this.optionActions.get(arg);
    if (exact !== undefined) return { action: exact, optionString: arg, sep: null, explicitArg: null };
    if (arg.length === 1) return null;
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      const optionString = arg.slice(0, eq);
      const action = this.optionActions.get(optionString);
      if (action !== undefined) return { action, optionString, sep: "=", explicitArg: arg.slice(eq + 1) };
    }
    const tuples = this.optionTuples(arg);
    if (tuples.length > 1) {
      this.fail(`ambiguous option: ${arg} could match ${tuples.map((t) => t.optionString).join(", ")}`);
    }
    const only = tuples[0];
    if (only !== undefined) return only;
    if (isNegativeNumber(arg) && !this.hasNegativeNumberOptionals()) return null;
    if (arg.includes(" ")) return null;
    return { action: null, optionString: arg, sep: null, explicitArg: null };
  }

  /** _get_option_tuples without abbreviations: only `-xVALUE` for a single-dash `-x`. */
  private optionTuples(arg: string): OptionTuple[] {
    const out: OptionTuple[] = [];
    if (arg[1] === "-") return out;
    const short = arg.slice(0, 2);
    for (const [optionString, action] of this.optionActions) {
      if (optionString === short) out.push({ action, optionString, sep: "", explicitArg: arg.slice(2) });
      else if (optionString.startsWith(arg)) out.push({ action, optionString, sep: null, explicitArg: null });
    }
    return out;
  }

  private hasNegativeNumberOptionals(): boolean {
    for (const s of this.optionActions.keys()) if (isNegativeNumber(s)) return true;
    return false;
  }

  /** _get_values: the value, and whether it is the action's default object (Python's `is`). */
  private getValues(action: Action, argStrings: string[]): [unknown, boolean] {
    let args = argStrings;
    if (action.optionStrings.length === 0 && action.nargs !== PARSER && action.nargs !== REMAINDER) {
      const at = args.indexOf("--");
      if (at >= 0) args = [...args.slice(0, at), ...args.slice(at + 1)];
    }
    if (args.length === 0 && action.nargs === OPTIONAL) {
      const fromConst = action.optionStrings.length > 0;
      let value = fromConst ? action.constValue : action.default;
      let isDefault = !fromConst || sameObject(action.constValue, action.default);
      if (typeof value === "string") {
        value = this.getValue(action, value);
        this.checkValue(action, value);
        isDefault = false;
      }
      return [value, isDefault];
    }
    if (args.length === 0 && action.nargs === ZERO_OR_MORE && action.optionStrings.length === 0) {
      const value = action.default !== null ? action.default : args;
      this.checkValue(action, value);
      return [value, action.default !== null];
    }
    if (args.length === 1 && (action.nargs === null || action.nargs === OPTIONAL)) {
      const value = this.getValue(action, args[0] ?? "");
      this.checkValue(action, value);
      return [value, false];
    }
    if (action.nargs === REMAINDER) return [args.map((v) => this.getValue(action, v)), false];
    if (action.nargs === PARSER) {
      const value = args.map((v) => this.getValue(action, v));
      this.checkValue(action, value[0]);
      return [value, false];
    }
    const value = args.map((v) => this.getValue(action, v));
    for (const v of value) this.checkValue(action, v);
    return [value, false];
  }

  /** _get_value: `type` applied, with Python's two error messages. */
  private getValue(action: Action, text: string): unknown {
    const type = action.type;
    if (type === null) return text;
    const name = type === "int" ? "int" : type === "float" ? "float" : type.name;
    try {
      if (type === "int") return pyInt(text);
      if (type === "float") return pyFloat(text);
      return type(text);
    } catch (err) {
      if (err instanceof ArgumentTypeError) throw new ArgumentError(action, err.message);
      if (err instanceof ArgumentError || err instanceof ArgparseExit) throw err;
      throw new ArgumentError(action, `invalid ${name} value: ${pyRepr(text)}`);
    }
  }

  private checkValue(action: Action, value: unknown): void {
    const choices = action.choiceList;
    if (choices === null) return;
    if (choices.some((c) => pyEquals(c, value))) return;
    throw new ArgumentError(action, `invalid choice: ${pyRepr(value)} (choose from ${choices.map(pyRepr).join(", ")})`);
  }

  /** Action.__call__ */
  private call(action: Action, namespace: Namespace, values: unknown, optionString: string | null): void {
    switch (action.kind) {
      case "store":
        namespace[action.dest] = values;
        return;
      case "store_const":
      case "store_true":
      case "store_false":
        namespace[action.dest] = action.constValue;
        return;
      case "append": {
        const items = namespace[action.dest];
        const copy = Array.isArray(items) ? [...(items as unknown[])] : [];
        copy.push(values);
        namespace[action.dest] = copy;
        return;
      }
      case "count": {
        const count = namespace[action.dest];
        namespace[action.dest] = (typeof count === "number" ? count : 0) + 1;
        return;
      }
      case "help":
        throw new ArgparseExit(0, this.formatHelp(), "");
      case "version":
        throw new ArgparseExit(0, `${action.version ?? ""}\n`, "");
      case "parsers": {
        const list = values as string[];
        const name = list[0] ?? "";
        if (action.dest !== SUPPRESS) namespace[action.dest] = name;
        const parser = action.parsers.get(name);
        if (parser === undefined) {
          throw new ArgumentError(
            action,
            `unknown parser ${pyRepr(name)} (choices: ${[...action.parsers.keys()].join(", ")})`,
          );
        }
        const [sub, rest] = parser.parseKnownArgs(list.slice(1));
        for (const [key, value] of Object.entries(sub)) namespace[key] = value;
        if (rest.length > 0) {
          const pending = Array.isArray(namespace[UNRECOGNIZED]) ? (namespace[UNRECOGNIZED] as string[]) : [];
          pending.push(...rest);
          namespace[UNRECOGNIZED] = pending;
        }
        void optionString;
        return;
      }
    }
  }
}

const UNRECOGNIZED = "_unrecognized_args";

interface OptionTuple {
  action: Action | null;
  optionString: string;
  sep: string | null;
  explicitArg: string | null;
}

function exitWith(exit: ArgparseExit): never {
  if (exit.stdout !== "") writeSync(1, exit.stdout);
  if (exit.stderr !== "") writeSync(2, exit.stderr);
  process.exit(exit.code);
}

function metavarOf(action: Action): string {
  if (action.metavar !== null) return typeof action.metavar === "string" ? action.metavar : action.metavar.join(" ");
  if (action.kind === "parsers") return `{${[...action.parsers.keys()].join(",")}}`;
  if (action.choices !== null) return `{${action.choices.map(String).join(",")}}`;
  return action.optionStrings.length > 0 ? action.dest.toUpperCase() : action.dest;
}

/** Python's `is` for the values a default and a const can share: None, True, False. */
function sameObject(a: unknown, b: unknown): boolean {
  return a === b && (a === null || typeof a === "boolean");
}

// ----------------------------------------------------------------------------------------------------------------
// nargs patterns: _get_nargs_pattern and the regex match over the "A"/"O"/"-" string, without a regex engine

/** One group of a nargs pattern: atoms matched in order, each a character set with a count range. */
interface Atom {
  readonly set: string;
  readonly min: number;
  readonly max: number;
}

function nargsPattern(action: Action): Atom[] {
  const optional = action.optionStrings.length > 0;
  const dashes: Atom = { set: "-", min: 0, max: Infinity };
  const a = (min: number, max: number): Atom => ({ set: "A", min, max });
  const nargs = action.nargs;
  let atoms: Atom[];
  if (nargs === null) atoms = [dashes, a(1, 1), dashes];
  else if (nargs === OPTIONAL) atoms = [dashes, a(0, 1), dashes];
  else if (nargs === ZERO_OR_MORE) atoms = [dashes, { set: "A-", min: 0, max: Infinity }];
  else if (nargs === ONE_OR_MORE) atoms = [dashes, a(1, 1), { set: "A-", min: 0, max: Infinity }];
  else if (nargs === REMAINDER) atoms = [{ set: "-AO", min: 0, max: Infinity }];
  else if (nargs === PARSER) atoms = [dashes, a(1, 1), { set: "-AO", min: 0, max: Infinity }];
  else {
    atoms = [dashes];
    for (let k = 0; k < nargs; k++) atoms.push(a(1, 1), dashes);
  }
  if (!optional) return atoms;
  // An optional's pattern drops `-*` and then every `-`.
  return atoms.filter((atom) => atom.set !== "-").map((atom) => ({ ...atom, set: atom.set.replaceAll("-", "") }));
}

/**
 * re.match of the concatenated groups at the start of `text`, greedy with backtracking as Python's engine
 * tries it: the length each group took, or null.
 */
function matchGroups(groups: Atom[][], text: string): number[] | null {
  const lengths: number[] = [];
  const atomsAt = (g: number, k: number, pos: number, groupStart: number): boolean => {
    const group = groups[g];
    if (group === undefined) return true;
    const atom = group[k];
    if (atom === undefined) {
      lengths[g] = pos - groupStart;
      return atomsAt(g + 1, 0, pos, pos);
    }
    let most = 0;
    while (most < atom.max && pos + most < text.length && atom.set.includes(text[pos + most] ?? "")) most++;
    for (let n = most; n >= atom.min; n--) if (atomsAt(g, k + 1, pos + n, groupStart)) return true;
    return false;
  };
  return atomsAt(0, 0, 0, 0) ? lengths.slice(0, groups.length) : null;
}

/** _match_argument: how many strings an optional takes, or its nargs error. */
function matchArgument(action: Action, pattern: string): number {
  const got = matchGroups([nargsPattern(action)], pattern);
  if (got !== null) return got[0] ?? 0;
  const nargs = action.nargs;
  if (nargs === null) throw new ArgumentError(action, "expected one argument");
  if (nargs === OPTIONAL) throw new ArgumentError(action, "expected at most one argument");
  if (nargs === ONE_OR_MORE) throw new ArgumentError(action, "expected at least one argument");
  if (typeof nargs === "number") {
    throw new ArgumentError(action, nargs === 1 ? "expected 1 argument" : `expected ${nargs} arguments`);
  }
  throw new ArgumentError(action, "expected one argument");
}

/** _match_arguments_partial: as many positionals as can match, longest prefix of the list first. */
function matchArgumentsPartial(actions: Action[], pattern: string): number[] {
  for (let i = actions.length; i > 0; i--) {
    const got = matchGroups(actions.slice(0, i).map(nargsPattern), pattern);
    if (got !== null) return got;
  }
  return [];
}

// ----------------------------------------------------------------------------------------------------------------
// Python's int(), float(), repr() and == for what argparse hands them

/** Python's str.isspace() set: int() and float() strip it. */
const PY_SPACE = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003,
  0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

// Unicode category tests on one code point: no ASCII-class equivalent exists, and they decide no verdict
// (docs/ts-port-handoff.md §2). Unanchored: the caller passes exactly one character.
const ND = /\p{Nd}/u;
const NOT_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

/** A Unicode decimal digit's value, or -1. Nd runs are blocks of ten that start at a zero. */
function decimalValue(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp >= 0x30 && cp <= 0x39) return cp - 0x30;
  if (cp < 0x80 || !ND.test(ch)) return -1;
  let runStart = cp;
  while (runStart > 0 && ND.test(String.fromCodePoint(runStart - 1))) runStart--;
  return (cp - runStart) % 10;
}

/** Unicode spaces to " ", decimal digits to ASCII; null if any other non-ASCII character is there. */
function toAsciiNumber(s: string): string | null {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x80) out += ch;
    else if (PY_SPACE.has(cp)) out += " ";
    else {
      const d = decimalValue(ch);
      if (d < 0) return null;
      out += String(d);
    }
  }
  return out;
}

function stripAscii(s: string): string {
  const space = " \t\n\x0b\x0c\r";
  let a = 0;
  let b = s.length;
  while (a < b && space.includes(s[a] ?? "")) a++;
  while (b > a && space.includes(s[b - 1] ?? "")) b--;
  return s.slice(a, b);
}

/** Digits with single underscores between them (PEP 515), as int() and float() accept. */
function digitsWithUnderscores(s: string): boolean {
  if (s === "" || s[0] === "_" || s[s.length - 1] === "_") return false;
  for (let k = 0; k < s.length; k++) {
    const ch = s[k] ?? "";
    if (ch === "_") {
      if (s[k + 1] === "_") return false;
    } else if (ch < "0" || ch > "9") {
      return false;
    }
  }
  return true;
}

/** Python's int(text): a number, or a bigint past 2^53 − 1. Throws a plain Error when Python raises ValueError. */
export function pyInt(text: string): number | bigint {
  const ascii = toAsciiNumber(text);
  if (ascii === null) throw new Error("invalid int");
  let body = stripAscii(ascii);
  let negative = false;
  if (body[0] === "-" || body[0] === "+") {
    negative = body[0] === "-";
    body = body.slice(1);
  }
  if (!digitsWithUnderscores(body)) throw new Error("invalid int");
  const digits = body.replaceAll("_", "");
  if (digits.length > 4300) throw new Error("too many digits");
  const value = BigInt(digits) * (negative ? -1n : 1n);
  return value >= -9007199254740991n && value <= 9007199254740991n ? Number(value) : value;
}

/** Python's float(text). Throws a plain Error when Python raises ValueError. */
export function pyFloat(text: string): number {
  const ascii = toAsciiNumber(text);
  if (ascii === null) throw new Error("invalid float");
  let body = stripAscii(ascii).toLowerCase();
  let negative = false;
  if (body[0] === "-" || body[0] === "+") {
    negative = body[0] === "-";
    body = body.slice(1);
  }
  if (body === "inf" || body === "infinity") return negative ? -Infinity : Infinity;
  if (body === "nan") return NaN;
  const e = body.indexOf("e");
  const mantissa = e < 0 ? body : body.slice(0, e);
  const exponent = e < 0 ? null : body.slice(e + 1);
  const dot = mantissa.indexOf(".");
  const intPart = dot < 0 ? mantissa : mantissa.slice(0, dot);
  const fracPart = dot < 0 ? "" : mantissa.slice(dot + 1);
  if (intPart === "" && fracPart === "") throw new Error("invalid float");
  if (intPart !== "" && !digitsWithUnderscores(intPart)) throw new Error("invalid float");
  if (fracPart !== "" && !digitsWithUnderscores(fracPart)) throw new Error("invalid float");
  if (exponent !== null) {
    const digits = exponent[0] === "-" || exponent[0] === "+" ? exponent.slice(1) : exponent;
    if (!digitsWithUnderscores(digits)) throw new Error("invalid float");
  }
  const value = Number(body.replaceAll("_", ""));
  return negative ? -value : value;
}

/** `-5`, `-1.5`, `-.5`: argparse's _negative_number_matcher ('^-\d+$|^-\d*\.\d+$', Unicode digits). */
function isNegativeNumber(arg: string): boolean {
  let s = arg;
  if (s.endsWith("\n")) s = s.slice(0, -1);
  if (s[0] !== "-") return false;
  const cps = [...s.slice(1)];
  const isDigit = (ch: string): boolean => decimalValue(ch) >= 0;
  const dot = cps.indexOf(".");
  if (dot < 0) return cps.length > 0 && cps.every(isDigit);
  const after = cps.slice(dot + 1);
  return cps.slice(0, dot).every(isDigit) && after.length > 0 && after.every(isDigit);
}

function hex(n: number, width: number): string {
  return n.toString(16).padStart(width, "0");
}

/** repr() of a str, int, float, bool or None (a stand-in for stage 0b's _pystr.pyRepr, which supersedes it). */
export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return String(value);
  if (typeof value !== "string") return String(value);
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let out = quote;
  for (let i = 0; i < value.length; ) {
    const cp = value.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (cp < 0x20 || cp === 0x7f) out += `\\x${hex(cp, 2)}`;
    else if (cp < 0x7f) out += ch;
    else if (NOT_PRINTABLE.test(ch)) {
      out += cp <= 0xff ? `\\x${hex(cp, 2)}` : cp <= 0xffff ? `\\u${hex(cp, 4)}` : `\\U${hex(cp, 8)}`;
    } else out += ch;
  }
  return out + quote;
}

/** Python's == for a parsed value against a choice: numbers by value, everything else strictly. */
function pyEquals(a: unknown, b: unknown): boolean {
  if ((typeof a === "number" || typeof a === "bigint") && (typeof b === "number" || typeof b === "bigint")) {
    return typeof a === typeof b ? a === b : BigInt(a) === BigInt(b);
  }
  return a === b;
}
