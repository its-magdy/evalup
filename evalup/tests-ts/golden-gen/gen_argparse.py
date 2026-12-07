"""Goldens for scripts/_argparse.ts: every CLI's real argparse parser, and
what CPython 3.11 makes of a matrix of argv against it.

Run from evalup/ (the oracle's interpreter is 3.11.11, .tool-versions):

  uv run --python 3.11.11 --no-project python tests-ts/golden-gen/gen_argparse.py

It writes tests-ts/golden/argparse.json, which tests-ts/argparse.test.ts
compares against _argparse.ts with zero differences allowed.

The parsers are not copied by hand: each CLI's main() is run with
ArgumentParser.parse_args patched to hand back the parser it was called on,
and that object is described (actions, mutually exclusive groups,
subparsers, set_defaults). Then parse_args runs for real on each argv, and
the exit code, the last stderr line (`<prog>: error: <message>`), stdout
(for --version) and the namespace are recorded.

The argv matrix leaves out what may differ (docs/ts-port-handoff.md §4): an
abbreviated option, and the --help text (only its exit code is kept).
"""
import argparse
import contextlib
import importlib
import io
import json
import os
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent
EVALUP = HERE.parent.parent
SCRIPTS = EVALUP / "scripts"
OUT = EVALUP / "tests-ts" / "golden" / "argparse.json"
sys.path.insert(0, str(SCRIPTS))


class Captured(Exception):
    def __init__(self, parser):
        super().__init__("captured")
        self.parser = parser


def capture(name):
    """The parser `name`.main() builds, without running anything else."""
    module = importlib.import_module(name)
    real = argparse.ArgumentParser.parse_args

    def fake(self, args=None, namespace=None):
        raise Captured(self)

    argparse.ArgumentParser.parse_args = fake
    old_argv = sys.argv
    sys.argv = [str(SCRIPTS / f"{name}.py")]
    try:
        try:
            module.main()
        except TypeError:
            module.main([])
    except Captured as got:
        return got.parser
    finally:
        argparse.ArgumentParser.parse_args = real
        sys.argv = old_argv
    raise RuntimeError(f"{name}.main() parsed no arguments")


def tag(value):
    if value is None:
        return {"t": "null"}
    if value is argparse.SUPPRESS:
        return {"t": "suppress"}
    if isinstance(value, bool):
        return {"t": "bool", "v": value}
    if isinstance(value, int):
        return {"t": "int", "v": str(value)}
    if isinstance(value, float):
        return {"t": "float", "v": repr(value)}
    if isinstance(value, str):
        return {"t": "str", "v": value}
    if isinstance(value, (list, tuple)):
        return {"t": "list", "v": [tag(v) for v in value]}
    if callable(value):
        return {"t": "func", "v": value.__name__}
    raise TypeError(f"no tag for {type(value).__name__}")


KINDS = {
    "_StoreAction": "store", "_StoreConstAction": "store_const",
    "_StoreTrueAction": "store_true", "_StoreFalseAction": "store_false",
    "_AppendAction": "append", "_CountAction": "count", "_HelpAction": "help",
    "_VersionAction": "version", "_SubParsersAction": "parsers",
}


def nargs_of(action):
    if action.nargs is None or isinstance(action.nargs, int):
        return action.nargs
    return str(action.nargs)


def describe(parser):
    actions = []
    for action in parser._actions:
        kind = KINDS[type(action).__name__]
        entry = {
            "kind": kind, "option_strings": list(action.option_strings),
            "dest": action.dest, "nargs": nargs_of(action),
            "const": tag(action.const), "default": tag(action.default),
            "type": None if action.type is None else action.type.__name__,
            "choices": None, "required": action.required,
            "help_suppressed": action.help == argparse.SUPPRESS,
            "metavar": (list(action.metavar)
                        if isinstance(action.metavar, tuple)
                        else action.metavar),
        }
        if kind == "version":
            entry["version"] = action.version
        if kind == "parsers":
            entry["parsers"] = [[name, describe(sub)] for name, sub
                                in action.choices.items()]
        elif action.choices is not None:
            entry["choices"] = [tag(c) for c in action.choices]
        actions.append(entry)
    groups = [{"required": g.required,
               "members": [parser._actions.index(a) for a in g._group_actions]}
              for g in parser._mutually_exclusive_groups]
    return {"prog": parser.prog, "actions": actions, "groups": groups,
            "defaults": [[k, tag(v)] for k, v in parser._defaults.items()]}


def sample(action, k=0):
    """A value the action accepts."""
    if action.choices:
        choices = list(action.choices)
        return str(choices[k % len(choices)])
    if action.type is int:
        return str(3 + k)
    if action.type is float:
        return ["0.5", "2", "1e3"][k % 3]
    if action.type is not None:  # converse.backoff_list
        return ["1,2", "0.5"][k % 2]
    return ["value", "other"][k % 2]


def takes_value(action):
    return action.nargs != 0 and type(action).__name__ not in (
        "_HelpAction", "_VersionAction", "_SubParsersAction")


def values_for(action, k=0):
    n = action.nargs
    if isinstance(n, int):
        return [sample(action, k + i) for i in range(n)]
    if n in ("+", "*"):
        return [sample(action, k), sample(action, k + 1)]
    if n == argparse.REMAINDER:
        return ["--x", "y"]
    return [sample(action, k)]


def base_argv(parser):
    """A minimal argv the parser accepts: every required option and
    positional, a required mutually exclusive group's first member, and the
    first subcommand with its own minimum."""
    argv = []
    for action in parser._actions:
        if action.option_strings and action.required:
            argv += [action.option_strings[-1], *values_for(action)]
    for group in parser._mutually_exclusive_groups:
        if group.required:
            first = group._group_actions[0]
            argv.append(first.option_strings[-1])
            if takes_value(first):
                argv += values_for(first)
    tail = []
    for action in parser._actions:
        if action.option_strings:
            continue
        if type(action).__name__ == "_SubParsersAction":
            name, sub = next(iter(action.choices.items()))
            tail += [name, *base_argv(sub)]
        elif action.nargs not in ("?", "*", argparse.REMAINDER):
            tail += values_for(action)
    return argv + tail


def matrix(parser):
    out = []
    base = base_argv(parser)

    def add(argv):
        if argv not in out:
            out.append(argv)

    add([])
    add(base)
    add(["--help"])
    add(base + ["-h"])
    add(base + ["--nope"])
    add(base + ["extra"])
    add(base + ["--", "x"])
    add(["--"] + base)
    add(base + ["--nope=1"])
    add(base + ["-z"])
    add(base + ["-"])
    add(base + ["-5"])
    add(base + ["a b"])
    for action in parser._actions:
        kind = type(action).__name__
        if kind == "_VersionAction":
            add(["--version"])
            add(base + ["--version"])
            continue
        if kind == "_HelpAction":
            continue
        if kind == "_SubParsersAction":
            add(["nosuch"])
            pre = [a for a in base if a not in action.choices]
            pre = pre[:base.index(next(iter(action.choices)))] \
                if next(iter(action.choices)) in base else pre
            for name, sub in action.choices.items():
                for argv in matrix(sub):
                    add(pre + [name, *argv])
            continue
        if not action.option_strings:
            # a positional: missing, doubled, after --, bad type or choice
            without = list(base)
            for v in values_for(action):
                if v in without:
                    without.remove(v)
            add(without)
            add(base + values_for(action, 1))
            if action.choices:
                add([a for a in base if a not in values_for(action)]
                    + ["zzz"])
            continue
        for opt in action.option_strings:
            rest = [a for a in base]
            if opt in rest:  # a required option: drop it and its values
                at = rest.index(opt)
                width = 1 + (len(values_for(action)) if takes_value(action)
                             else 0)
                rest = rest[:at] + rest[at + width:]
                add(rest)
            if not takes_value(action):
                add(rest + [opt])
                add(rest + [opt, opt])
                add(rest + [f"{opt}=x"])
                if not opt.startswith("--"):
                    add(rest + [f"{opt}x"])
                continue
            vals = values_for(action)
            add(rest + [opt, *vals])
            add(rest + [f"{opt}={vals[0]}"])
            if not opt.startswith("--"):
                add(rest + [f"{opt}{vals[0]}"])
            add(rest + [opt])
            add(rest + [opt, "-x"])
            add(rest + [opt, "--nope"])
            add(rest + [opt, "-5"])
            add(rest + [opt, "-1.5"])
            add(rest + [opt, "-"])
            add(rest + [opt, *vals, opt, *values_for(action, 1)])
            add(rest + [opt, "--", *vals])
            if action.type in (int, float):
                for bad in ("x", "", " 7 ", "1_0", "1__0", "٣", "1e3",
                            "inf", "nan", "-0", "0x10", "1.5", ".5", "5.",
                            "99999999999999999999", "+4"):
                    add(rest + [opt, bad])
                    add(rest + [f"{opt}={bad}"])
            elif action.type is not None:
                for bad in ("x", "", "-1", "1,,2", " 1 , 2 "):
                    add(rest + [f"{opt}={bad}"])
            if action.choices:
                add(rest + [opt, "zzz"])
                add(rest + [opt, str(list(action.choices)[0]).upper()])
            if action.nargs in ("+", "*"):
                add(rest + [opt, vals[0]])
                add(rest + [opt, "a", "b", "c"])
            if isinstance(action.nargs, int):
                add(rest + [opt, vals[0]])
                add(rest + [opt, *vals, "extra"])
    for group in parser._mutually_exclusive_groups:
        members = group._group_actions
        argv = [a for a in base]
        for member in members:
            if member.option_strings[-1] in argv:
                continue
            argv.append(member.option_strings[-1])
            if takes_value(member):
                argv += values_for(member)
        add(argv)
        if group.required:
            first = members[0]
            flag = first.option_strings[-1]
            if flag in base:
                at = base.index(flag)
                width = 1 + (len(values_for(first)) if takes_value(first)
                             else 0)
                add(base[:at] + base[at + width:])
    return out


def abbreviates(parser, arg):
    """Would Python read `arg` as an abbreviation of a longer option?"""
    if not arg.startswith("--"):
        return False
    prefix = arg.split("=", 1)[0]
    options = set(parser._option_string_actions)
    for action in parser._actions:
        if type(action).__name__ == "_SubParsersAction":
            for sub in action.choices.values():
                options |= set(sub._option_string_actions)
    return prefix not in options and any(o.startswith(prefix)
                                         for o in options)


def run(parser, argv):
    out, err = io.StringIO(), io.StringIO()
    code = None
    namespace = None
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            namespace = parser.parse_args(argv)
        except SystemExit as exc:
            code = exc.code
    result = {"argv": argv, "exit": code}
    if code is None:
        result["namespace"] = [[k, tag(v)] for k, v in vars(namespace).items()]
    else:
        lines = err.getvalue().splitlines()
        result["error"] = lines[-1] if lines else ""
        result["stdout"] = out.getvalue() if "--version" in argv else None
    return result


def main():
    os.environ["COLUMNS"] = "100"
    names = sorted(p.stem for p in SCRIPTS.glob("*.py")
                   if not p.name.startswith("_"))
    clis = []
    total = 0
    for name in names:
        parser = capture(name)
        cases = [run(parser, argv) for argv in matrix(parser)
                 if not any(abbreviates(parser, a) for a in argv)]
        total += len(cases)
        clis.append({"name": name, "parser": describe(parser),
                     "cases": cases})
    doc = {"generator": "tests-ts/golden-gen/gen_argparse.py",
           "python": sys.version.split()[0], "clis": clis}
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        # One argv case per line: small, and a regenerated file diffs by case.
        def dumps(value):
            return json.dumps(value, ensure_ascii=True, separators=(",", ":"))

        f.write(f'{{"generator":{dumps(doc["generator"])},'
                f'"python":{dumps(doc["python"])},"clis":[\n')
        f.write(",\n".join(
            f'{{"name":{dumps(cli["name"])},"parser":{dumps(cli["parser"])},'
            '"cases":[\n' + ",\n".join(dumps(c) for c in cli["cases"]) + "]}"
            for cli in clis))
        f.write("\n]}\n")
    print(f"{OUT.relative_to(EVALUP)}: {len(clis)} CLIs, {total} argv "
          f"cases, python {doc['python']}")


if __name__ == "__main__":
    main()
