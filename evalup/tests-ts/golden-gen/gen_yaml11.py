"""Goldens for scripts/_yaml11.ts: what convert_suite.py's loader makes of each
input, under CPython 3.11 and PyYAML.

Run from evalup/ (the TS port's oracle interpreter is 3.11.11, .tool-versions):

  uv run --python 3.11.11 --no-project --with pyyaml==6.0.4 \\
      python tests-ts/golden-gen/gen_yaml11.py

It writes tests-ts/golden/yaml11.json, which tests-ts/yaml11.test.ts compares
against _yaml11.ts with zero differences allowed. The loader is the real one:
convert_suite.strict_loader, imported from scripts/, so a change there is a
change here.

Each result is tagged by type (int, float, bool, null, str, bytes, date,
datetime, list, map, set, ref), so a JavaScript comparison cannot mistake 1 for
1.0 or "1" for 1. A container seen twice (an alias, or a cycle) is written once
with an id and then as a ref to that id. An error records whether it is a
yaml.YAMLError (convert_suite's exit 2) or another exception (a traceback,
exit 1), its class, str(exc) with whitespace collapsed (what convert_suite
prints), and the withheld form a case file gets (load_yaml's withhold=True).
"""
import datetime
import json
import os
import pathlib
import random
import sys

import yaml

HERE = pathlib.Path(__file__).resolve().parent
EVALUP = HERE.parent.parent
REPO = EVALUP.parent
sys.path.insert(0, str(EVALUP / "scripts"))

from convert_suite import strict_loader  # noqa: E402

LOADER = strict_loader(yaml)
OUT = EVALUP / "tests-ts" / "golden" / "yaml11.json"


def encode(value, memo):
    if value is None:
        return {"t": "null"}
    if isinstance(value, bool):
        return {"t": "bool", "v": value}
    if isinstance(value, int):
        return {"t": "int", "v": str(value)}
    if isinstance(value, float):
        return {"t": "float", "v": repr(value)}
    if isinstance(value, str):
        return {"t": "str", "v": value}
    if isinstance(value, bytes):
        return {"t": "bytes", "v": value.hex()}
    if isinstance(value, datetime.datetime):
        return {"t": "datetime", "v": value.isoformat(), "repr": repr(value)}
    if isinstance(value, datetime.date):
        return {"t": "date", "v": value.isoformat(), "repr": repr(value)}
    if id(value) in memo:
        return {"t": "ref", "id": memo[id(value)]}
    memo[id(value)] = len(memo)
    ident = memo[id(value)]
    if isinstance(value, (list, tuple)):
        # A tuple only comes from !!omap and !!pairs; json writes it as a list.
        return {"t": "list", "id": ident, "v": [encode(v, memo) for v in value]}
    if isinstance(value, dict):
        return {"t": "map", "id": ident,
                "v": [[encode(k, memo), encode(v, memo)]
                      for k, v in value.items()]}
    if isinstance(value, set):
        items = [encode(v, memo) for v in value]
        items.sort(key=lambda e: json.dumps(e, sort_keys=True))
        return {"t": "set", "id": ident, "v": items}
    raise TypeError(f"no encoding for {type(value).__name__}")


def withheld(exc):
    """convert_suite.load_yaml's message for a case file, after its path."""
    mark = getattr(exc, "problem_mark", None)
    where = f" at line {mark.line + 1}, column {mark.column + 1}" \
        if mark is not None else ""
    what = "a duplicate key" if str(getattr(exc, "problem", "")) \
        .startswith("duplicate key") else "not valid YAML"
    return what + where


def run(name, text):
    case = {"name": name, "input": text}
    try:
        value = yaml.load(text, Loader=LOADER)  # noqa: S506 - a SafeLoader subclass
    except yaml.YAMLError as exc:
        case["error"] = {"yaml": True, "class": type(exc).__name__,
                         "message": " ".join(str(exc).split()),
                         "withheld": withheld(exc)}
    except RecursionError as exc:
        case["error"] = {"yaml": False, "class": "RecursionError",
                         "message": str(exc)}
    except Exception as exc:  # noqa: BLE001 - every other class is a traceback
        case["error"] = {"yaml": False, "class": type(exc).__name__,
                         "message": str(exc)}
    else:
        case["value"] = encode(value, {})
    return case


# --- Scalars -----------------------------------------------------------------

BOOLS = ["yes", "Yes", "YES", "no", "No", "NO", "true", "True", "TRUE",
         "false", "False", "FALSE", "on", "On", "ON", "off", "Off", "OFF",
         "y", "Y", "n", "N", "yEs", "tRUE", "oN", "ofF", "nO"]
NULLS = ["~", "null", "Null", "NULL", "nULL", "nul", "None", "none"]
INTS = ["0", "00", "01", "010", "0o10", "0O10", "08", "09", "0_7", "0x",
        "0x_", "0xFF", "0Xff", "0xfF", "-0x1f", "+0x1", "0b", "0b_", "0b101",
        "-0b11", "+0b1", "0B1", "1_000", "_1", "1_", "+1", "-1", "-0", "+0",
        "007", "-007", "1:30", "1:30:59", "-1:30", "+1:30", "1:60", "1:5",
        "190:20:30", "1:3:5", "0:30", "01:30", "1_0:3_0",
        "12345678901234567890", "-12345678901234567890", "9007199254740991",
        "9007199254740992", "-9007199254740993", "0x20000000000001",
        "0777777777777777777777", "1__0", "0_", "0b2", "0o", "0x1G", "1 000",
        "1,000", "٣", "１２", "0xffffffffffffffffffff"]
FLOATS = ["1.0", "1.", ".5", "._5", "0.1", "-.5", "+.5", "1e3", "1E3",
          "1.0e3", "1.0e+3", "1.0E-3", "1.e+3", "1_000.5", "1.__", "1:30.5",
          "1:30.", "-1:30.5", "1:60.5", "1:59:59.5", ".inf", ".Inf", ".INF",
          "-.inf", "+.inf", ".nan", ".NaN", ".NAN", "-.nan", "+.nan", ".iNF",
          "inf", "nan", "Infinity", "-inf", "1e+3", "1.5e+308", "1.0e+309",
          "-1.0e+400", "0.1e-400", "6.02e+23", "1.0e+16", "1e16",
          "123456789012345678.0", "0.00001", "0.0001", "1.000000000000000000001",
          "3.14159265358979323846", ".1e+2", "0.0", "-0.0", "+0.0", "00.5",
          "1_2.3_4", "1.5e3", "1.5e-3", "-1.5E+3", "9007199254740993.0",
          "1e-5", "1.0e5", ".e5", "1.0e", "1.0e+", "0.1.2", "1..2", "-.",
          "+.", ".", "1.0_", "1.2e+3_4", "100000000000000000000.0",
          "0.000001", "1234567.0", "0.1e+1", "5e-324", "2.2250738585072014e-308",
          "1.7976931348623157e+308", "4.35", "0.3", "1:0.0"]
TIMESTAMPS = ["2001-12-14", "2001-12-14t21:59:43.10-05:00",
              "2001-12-14 21:59:43.10 -5", "2001-12-15T02:59:43.1Z",
              "2001-12-15 2:59:43.10", "2002-12-14", "2026-02-30",
              "2026-13-01", "2026-00-10", "2026-01-00", "0000-01-01",
              "2024-02-29", "2023-02-29", "2001-1-1", "2001-01-01T25:00:00",
              "2001-01-01T23:61:00", "2001-01-01T23:59:60",
              "2001-01-01T01:02:03+25:00", "2001-01-01T01:02:03+24:00",
              "2001-01-01T01:02:03+23:59", "2001-01-01T01:02:03-23:59",
              "2001-01-01T01:02:03.1234567", "2001-01-01T01:02:03.",
              "2001-01-01T01:02:03+5", "2001-01-01T01:02:03 +05:30",
              "2001-01-01T01:02:03Z", "2001-01-01T01:02:03+00:00",
              "2001-01-01T01:02:03-00:00", "2001-01-01 01:02:03",
              "2001-01-01  01:02:03", "2001-01-01\t01:02:03",
              "2001-1-1 1:02:03", "2001-01-01T1:02:03", "2001-01-01T01:02",
              "20011-01-01", "2001-01-01x", "2001-01-01T01:02:03-00:30",
              "2001-01-01T01:02:03.000001+01", "2001-01-01T01:02:03.0000009",
              "2001-01-01T01:02:03 Z", "2001-01-01T01:02:03z",
              "2001-01-01 T01:02:03", "9999-12-31T23:59:59.999999",
              "2001-01-01T01:02:03+5:30", "2001-01-01T01:02:03.5-0",
              "2001-01-01t01:02:03", "1999-12-31", "2001-01-01T00:00:00"]
STRINGS = ["<<", "=", "hello", "hello world", "a#b", "a #b", "-a", "?a",
           ":a", "a:b", "!a", "&a", "*a", "%a", "@a", "`a", "|", ">", "a,b",
           "[a", "{a", "a]", "-", "--", "---a", "...a", "\u00e9t\u00e9",
           "\U0001F600", "\u4e2d\u6587", "\u05e9\u05dc\u05d5\u05dd",
           "e\u0301", "a\u00a0b", "a\u200bb", "\ufeffa", "'", '"', "\\",
           "a'b", 'a"b', "a\\nb", "1-2", "+", "0.", "0x0.1", "TRUE.", "on1",
           "1e", "e3", "0b1.0", "1:2:3:4", "12:34:56.78", "-1_000",
           "1_000_000.000_1"]
SCALARS = BOOLS + NULLS + INTS + FLOATS + TIMESTAMPS + STRINGS


def scalar_cases():
    out = []
    for tok in SCALARS:
        out.append((f"plain value {tok!r}", f"v: {tok}\n"))
        out.append((f"plain key {tok!r}", f"{tok}: v\n"))
        out.append((f"flow item {tok!r}", f"[{tok}]\n"))
        out.append((f"root {tok!r}", f"{tok}\n"))
        quoted = tok.replace("'", "''")
        out.append((f"single-quoted {tok!r}", f"v: '{quoted}'\n"))
        dq = tok.replace("\\", "\\\\").replace('"', '\\"')
        out.append((f"double-quoted {tok!r}", f'v: "{dq}"\n'))
        out.append((f"non-specific tag {tok!r}", f"v: ! {tok}\n"))
        out.append((f"str tag {tok!r}", f"v: !!str {tok}\n"))
    return out


TAG_VALUES = ["1", "12", "-12", "0x1F", "-0x1F", "0b11", "017", "0o17",
              "0O17", "09", "1:30", "1.5", "1e3", "abc", "", "' 12 '",
              '" 12 "', "yes", "TRUE", "maybe", "~", "2001-01-01",
              "2001-01-01T01:02:03", "not a date", ".nan", "nan", "inf",
              "-inf", "1_000", "'１２'", "'--1'", "'+-1'", "'0b'", "'0x'",
              "'1.5e3'", "'1:30.5'", "'  1.5  '", "'1e400'", "'.5'", "'5.'",
              "'-0'", "'1:2:3'", "'-'", "'0B1'", "'0X1'", "'Infinity'",
              "'infinity'", "'-nan'", "'NaN'", "'1_2'", "'1__2'", "'٣'",
              "'1:60'", "'0:0:0'", "'00'"]
TAGS = ["!!int", "!!float", "!!bool", "!!null", "!!str", "!!timestamp",
        "!!binary", "!", "!!seq", "!!map", "!!set", "!!omap", "!!pairs",
        "!!merge", "!!value", "!!yaml", "!!python/str", "!foo", "!!foo",
        "!<tag:yaml.org,2002:int>", "!<tag:yaml.org,2002:str>", "!<!foo>",
        "!<tag:example.com,2000:x>"]


def tag_cases():
    out = [(f"tag {tag} {val}", f"v: {tag} {val}\n")
           for tag in TAGS for val in TAG_VALUES]
    for tag in TAGS:
        out.append((f"tag {tag} on a mapping", f"v: {tag} {{a: 1}}\n"))
        out.append((f"tag {tag} on a sequence", f"v: {tag} [a, 1]\n"))
        out.append((f"tag {tag} on an empty mapping", f"v: {tag} {{}}\n"))
        out.append((f"tag {tag} on an empty sequence", f"v: {tag} []\n"))
        out.append((f"tag {tag} on an empty node", f"v: {tag}\nw: 1\n"))
        out.append((f"tag {tag} on a block mapping",
                    f"v: {tag}\n  a: 1\n  b: 2\n"))
        out.append((f"tag {tag} as a key", f"{tag} 1: v\n"))
    return out


BINARY = ["aGk=", "aGk", "aGVsbG8gd29ybGQ=", "aGVsbG8g\n  d29ybGQ=", "a",
          "ab", "abc", "abcd", "ab==", "a===", "ab=c", "a b c d", "####",
          "aGk=aGk=", "=", "", "4pyT", "/+8=", "-_8=", "aGk=\n", "YQ",
          "YWI", "YWJj", "Y=Q=", "YQ==YQ==", "YQ=x", "é"]


def binary_cases():
    out = []
    for val in BINARY:
        quoted = '"' + val.replace("\n", "\\n") + '"'
        out.append((f"binary {val!r}", f"v: !!binary {quoted}\n"))
    out.append(("binary block literal", "v: !!binary |\n  aGVsbG8g\n  d29ybGQ=\n"))
    return out


STRUCTURE = [
    ("empty stream", ""),
    ("only a comment", "# nothing\n"),
    ("only whitespace", "   \n\n"),
    ("document start only", "---\n"),
    ("document start and end", "---\n...\n"),
    ("document end only", "...\n"),
    ("explicit doc with value", "--- 1\n"),
    ("explicit doc mapping", "---\na: 1\n...\n"),
    ("two documents", "--- 1\n--- 2\n"),
    ("two documents, second empty", "a: 1\n---\n"),
    ("two documents, end markers", "a: 1\n...\n---\nb: 2\n"),
    ("doc end then content", "a: 1\n...\nb: 2\n"),
    ("doc end twice", "a: 1\n...\n...\n"),
    ("yaml directive 1.1", "%YAML 1.1\n---\na: 1\n"),
    ("yaml directive 1.2", "%YAML 1.2\n---\na: yes\n"),
    ("yaml directive 2.0", "%YAML 2.0\n---\na: 1\n"),
    ("yaml directive twice", "%YAML 1.1\n%YAML 1.1\n---\na: 1\n"),
    ("unknown directive", "%FOO bar\n---\na: 1\n"),
    ("tag directive", "%TAG !e! tag:yaml.org,2002:\n---\na: !e!int '3'\n"),
    ("tag directive primary", "%TAG ! tag:yaml.org,2002:\n---\na: !int '3'\n"),
    ("tag directive unknown handle", "---\na: !e!int 3\n"),
    ("directive without document", "%YAML 1.1\na: 1\n"),
    ("block mapping", "a: 1\nb: two\nc: 3.0\n"),
    ("block sequence", "- 1\n- two\n- 3.0\n"),
    ("indentless sequence", "a:\n- 1\n- 2\nb: 3\n"),
    ("nested block", "a:\n  b:\n    c:\n      - d: 1\n        e: [1, {f: g}]\n"),
    ("flow mapping", "{a: 1, b: [2, 3], c: {d: e}}\n"),
    ("flow sequence", "[1, [2, 3], {a: b}, , ]\n"),
    ("flow sequence trailing comma", "[1, 2, ]\n"),
    ("flow mapping trailing comma", "{a: 1, }\n"),
    ("flow double comma", "[1,, 2]\n"),
    ("flow pair in sequence", "[a: 1, b: 2]\n"),
    ("flow empty key", "{: 1}\n"),
    ("flow empty value", "{a: , b: }\n"),
    ("flow key only", "{a, b}\n"),
    ("flow explicit key", "{? a : 1, ? b}\n"),
    ("flow multi-line", "[1,\n 2,\n 3]\n"),
    ("flow multi-line mapping", "{a: 1,\n b: 2}\n"),
    ("flow plain colon no space", "{a:1}\n"),
    ("flow url", "[http://x.y/z]\n"),
    ("flow quoted key adjacent colon", '{"a":1}\n'),
    ("empty flow mapping", "{}\n"),
    ("empty flow sequence", "[]\n"),
    ("empty value", "a:\nb: 2\n"),
    ("empty value at end", "a: 1\nb:\n"),
    ("explicit key", "? a\n: 1\n"),
    ("explicit key no value", "? a\n? b\n"),
    ("explicit complex key", "? [a, b]\n: 1\n"),
    ("explicit mapping key", "? {a: 1}\n: 2\n"),
    ("empty key", ": 1\n"),
    ("empty key twice", ": 1\n: 2\n"),
    ("explicit empty key twice", "?\n: 1\n?\n: 2\n"),
    ("block literal", "a: |\n  line 1\n  line 2\n"),
    ("block literal strip", "a: |-\n  line 1\n  line 2\n\n"),
    ("block literal keep", "a: |+\n  line 1\n\n\nb: 1\n"),
    ("block folded", "a: >\n  one\n  two\n\n  three\n    indented\n  four\n"),
    ("block folded strip", "a: >-\n  one\n  two\n"),
    ("block indent indicator", "a: |2\n    two extra\n  base\n"),
    ("block empty", "a: |\nb: 1\n"),
    ("block literal at root", "|\n  text\n"),
    ("block with comment header", "a: | # comment\n  x\n"),
    ("block leading blank lines", "a: |\n\n\n  x\n"),
    ("block less-indented first line", "a: |\n    x\n  y\n"),
    ("plain multi-line", "a: one\n  two\n  three\n"),
    ("plain multi-line with blank", "a: one\n\n  two\n"),
    ("plain multi-line root", "one\ntwo\n"),
    ("double-quoted multi-line", 'a: "one\n  two\n\n  three"\n'),
    ("double-quoted escaped newline", 'a: "one \\\n  two"\n'),
    ("single-quoted multi-line", "a: 'one\n  two\n\n  three'\n"),
    ("double-quoted escapes",
     'a: "\\0\\a\\b\\t\\\t\\n\\v\\f\\r\\e\\ \\"\\/\\\\'
     '\\N\\_\\L\\P\\x41\\u00e9\\U0001F600"\n'),
    ("double-quoted bad escape", 'a: "\\q"\n'),
    ("double-quoted bad hex", 'a: "\\x4"\n'),
    ("double-quoted surrogate", 'a: "\\ud83d"\n'),
    ("double-quoted surrogate pair escapes", 'a: "\\ud83d\\ude00"\n'),
    ("double-quoted unicode escape upper", 'a: "\\u00E9"\n'),
    ("double-quoted big U", 'a: "\\U00110000"\n'),
    ("single-quoted escape", "a: 'it''s'\n"),
    ("comments", "# top\na: 1 # trailing\n# middle\nb: 2\n"),
    ("comment without space", "a: 1#no\n"),
    ("hash in quoted", "a: '#x'\n"),
    ("anchor and alias", "a: &x 1\nb: *x\n"),
    ("anchor on mapping", "a: &x\n  k: v\nb: *x\nc: *x\n"),
    ("anchor on sequence", "a: &x [1, 2]\nb: *x\n"),
    ("anchor on root", "&r\na: 1\n"),
    ("anchor on key", "&k a: 1\nb: *k\n"),
    ("alias as key", "a: &k b\n*k : c\n"),
    ("alias as key no space", "a: &k b\n*k: c\n"),
    ("undefined alias", "a: *nope\n"),
    ("duplicate anchor", "a: &x 1\nb: &x 2\n"),
    ("duplicate anchor then alias", "a: &x 1\nb: &x 2\nc: *x\n"),
    ("anchor with dot", "a: &x.y 1\nb: *x.y\n"),
    ("anchor with unicode", "a: &\u00e9 1\nb: *\u00e9\n"),
    ("anchor with dash and underscore", "a: &x-y_z 1\nb: *x-y_z\n"),
    ("anchor followed by colon", "a: &x: 1\n"),
    ("alias with properties", "a: &x 1\nb: !!str *x\n"),
    ("recursive sequence", "&s [*s]\n"),
    ("recursive mapping", "&m {a: *m}\n"),
    ("recursive mapping via sequence", "&m {a: [*m]}\n"),
    ("recursive sequence via mapping", "&s [{a: *s}]\n"),
    ("recursive block mapping", "a: &m\n  b: *m\n"),
    ("shared sequence", "a: &s [1]\nb: *s\nc: [*s, *s]\n"),
    ("alias across documents", "--- &a 1\n--- *a\n"),
    ("merge key", "a: &x {b: 1}\nc:\n  <<: *x\n  d: 2\n"),
    ("merge key list", "a: &x {b: 1}\ne: &y {f: 2}\nc:\n  <<: [*x, *y]\n"),
    ("merge key quoted", "a: 1\n'<<': 2\n"),
    ("merge key str tag", "a: 1\n!!str <<: 2\n"),
    ("merge key at root", "<<: {a: 1}\n"),
    ("merge key in flow", "{<<: {a: 1}, b: 2}\n"),
    ("merge in set", "a: &x {k: 1}\ns: !!set\n  <<: *x\n  m: ~\n"),
    ("merge in set, single-char keys",
     "s: !!set\n  <<: [{a: 1}, {a: 2, bb: 3}, {bb: 4}]\n  c:\n"),
    ("value key in set", "s: !!set {=: 1, a}\n"),
    ("value key str", "s: !!str {=: x}\n"),
    ("value key int", "s: !!int {=: '12'}\n"),
    ("value key timestamp", "s: !!timestamp {=: 2001-01-01}\n"),
    ("set", "s: !!set {a, b, 1, 1.0, ~}\n"),
    ("set block", "s: !!set\n  ? a\n  ? b\n"),
    ("set of mixed equal numbers", "s: !!set {1, true, 1.0}\n"),
    ("set duplicate", "s: !!set {a, a}\n"),
    ("omap", "o: !!omap\n  - a: 1\n  - b: 2\n  - a: 3\n"),
    ("omap bad item", "o: !!omap\n  - a: 1\n    b: 2\n"),
    ("omap not a sequence", "o: !!omap {a: 1}\n"),
    ("omap scalar item", "o: !!omap [a]\n"),
    ("pairs", "p: !!pairs [a: 1, a: 2]\n"),
    ("map tag on sequence", "m: !!map [a, b]\n"),
    ("map tag on empty sequence", "m: !!map []\n"),
    ("map tag on scalar", "m: !!map ab\n"),
    ("map tag on empty scalar", "m: !!map ''\n"),
    ("seq tag on mapping", "s: !!seq {a: 1}\n"),
    ("str tag on sequence", "s: !!str [a]\n"),
    ("python tag", "a: !!python/tuple [1, 2]\n"),
    ("python object tag", "a: !!python/object:os.system {}\n"),
    ("python name tag", "a: !!python/name:os.system\n"),
    ("local tag", "a: !foo bar\n"),
    ("local tag on mapping", "a: !foo {b: c}\n"),
    ("verbatim local tag", "a: !<!foo> bar\n"),
    ("tag with escapes", "a: !<tag:yaml.org,2002:str%21> bar\n"),
    ("tag only at root", "!!str\n"),
    ("tag and anchor order", "a: !!str &x 1\nb: &y !!str 2\nc: [*x, *y]\n"),
    ("unhashable key", "? [1]\n: 2\n"),
    ("unhashable mapping key", "? {a: 1}\n: 2\n"),
    ("unhashable set key", "? !!set {a}\n: 2\n"),
    ("unhashable key after duplicate", "a: 1\na: 2\n? [1]\n: 3\n"),
    ("duplicate after unhashable", "? [1]\n: 2\na: 1\na: 2\n"),
    ("unhashable key twice", "? [1]\n: 2\n? [1]\n: 3\n"),
    ("bytes key", "!!binary aGk=: 1\n"),
    ("bytes key duplicate", "!!binary aGk=: 1\n!!binary aGk=: 2\n"),
    ("tab indentation", "a:\n\tb: 1\n"),
    ("tab after colon", "a:\t1\n"),
    ("tab in plain", "a: x\ty\n"),
    ("tab before comment", "a: 1\t# c\n"),
    ("tab-only line", "a: 1\n\t\nb: 2\n"),
    ("unclosed double quote", 'a: "abc\n'),
    ("unclosed single quote", "a: 'abc\n"),
    ("unclosed flow sequence", "a: [1, 2\n"),
    ("unclosed flow mapping", "a: {b: 1\n"),
    ("extra closing bracket", "a: [1]]\n"),
    ("bad indentation", "a:\n  b: 1\n c: 2\n"),
    ("mapping in plain", "a: b: c\n"),
    ("sequence after mapping", "a: 1\n- b\n"),
    ("mapping after sequence", "- a\nb: 1\n"),
    ("value indicator in key", "a:b: 1\n"),
    ("reserved at", "a: @b\n"),
    ("reserved backtick", "a: `b\n"),
    ("percent value", "a: %b\n"),
    ("block scalar bad header", "a: |x\n  b\n"),
    ("block scalar zero indent", "a: |0\n  b\n"),
    ("multi-line implicit key", "a\nb: 1\n"),
    ("long implicit key", "k" * 1100 + ": 1\n"),
    ("long implicit key 1023", "k" * 1023 + ": 1\n"),
    ("long implicit key 1024", "k" * 1024 + ": 1\n"),
    ("long implicit flow key", "{" + "k" * 1100 + ": 1}\n"),
    ("question in plain", "a: ?b\n"),
    ("dash in plain", "a: -b\n"),
    ("colon end of plain", "a: b:\n"),
    ("colon end of key", "a:: 1\n"),
    ("trailing spaces", "a: 1   \nb: 2  \n"),
    ("no trailing newline", "a: 1"),
    ("crlf", "a: 1\r\nb: 2\r\n"),
    ("cr only", "a: 1\rb: 2\r"),
    ("bom at start", "\ufeffa: 1\n"),
    ("bom in value", "a: x\ufeffy\n"),
    ("bom after document marker", "---\n\ufeffa: 1\n"),
    ("nel in plain", "a: x\x85y\n"),
    ("nel as line break", "a: 1\x85b: 2\n"),
    ("line separator in plain", "a: x\u2028y\n"),
    ("line separator as break", "a: 1\u2028b: 2\n"),
    ("paragraph separator in quoted", 'a: "x\u2029y"\n'),
    ("nel in double quoted", 'a: "x\x85y"\n'),
    ("control character", "a: \x01\n"),
    ("delete character", "a: \x7f\n"),
    ("c1 control", "a: \x9f\n"),
    ("noncharacter fffe", "a: \ufffe\n"),
    ("noncharacter ffff", "a: \uffff\n"),
    ("null character", "a: \x00\n"),
    ("vertical tab", "a: \x0b\n"),
    ("form feed", "a: x\x0cy\n"),
    ("private use", "a: \ue000\n"),
    ("astral private use", "a: \U000f0000\n"),
    ("unicode keys and values",
     "\u00e9t\u00e9: \u65e5\u672c\u8a9e\n\U0001F600: \u05e9\u05dc\u05d5\u05dd\n"
     "\u0627\u0644\u0639\u0631\u0628\u064a\u0629: [\u00e9, \U0001F680]\n"),
    ("combining characters", "e\u0301: x\u0308\n"),
    ("deep nesting", "a:\n" + "".join("  " * i + f"k{i}:\n"
                                     for i in range(1, 40)) + "  " * 40 + "v\n"),
    ("deep flow nesting", "[" * 60 + "1" + "]" * 60 + "\n"),
    ("many keys", "".join(f"k{i}: {i}\n" for i in range(300))),
    ("integer-like keys keep order", "b: 1\n10: 2\n2: 3\n'1': 4\n-1: 5\n"),
    ("non-string keys", "1: a\n2.5: b\ntrue: c\n~: d\n2001-01-01: e\n"
                        "2001-01-01T01:02:03Z: f\n"),
    ("question mark key", "?: 1\n"),
    ("explicit key with sequence value", "? a\n: - 1\n  - 2\n"),
    ("sequence of mappings", "- a: 1\n  b: 2\n- c: 3\n"),
    ("sequence of sequences", "- - 1\n  - 2\n- - 3\n"),
    ("compact nested", "- - - x\n"),
    ("null in sequence", "- \n- ~\n-\n"),
    ("document with only anchor", "&a\n"),
    ("document with only tag", "!!int\n"),
    ("anchor without value in map", "a: &x\nb: *x\n"),
    ("plain with colons", "url: http://example.com:8080/path?q=1#frag\n"),
    ("windows path", "p: C:\\Users\\x\n"),
    ("quoted keys", "'a': 1\n\"b\": 2\n"),
    ("version-like", "v: 1.2.3\nw: 1.2\nx: 01.2\n"),
    ("time-like", "t: 12:30\nu: 12:30:45\nw: 24:00\nx: 1:2\n"),
    ("phone-like", "p: 555-1234\n"),
    ("leading zero decimals", "a: 0.5\nb: 00.5\nc: 007.5\n"),
    ("sign only", "a: -\nb: +\n"),
    ("space before colon", "a : 1\nb  :  2\n"),
    ("flow in block value", "a: [1, 2]\nb: {c: 3}\n"),
    ("flow sequence of empty", "[, ]\n"),
    ("flow mapping missing colon", "{a b}\n"),
    ("block sequence bad dash", "-a\n-b\n"),
    ("dash only lines", "-\n-\n"),
    ("explicit key and value on one line", "? a : b\n"),
    ("set via explicit keys", "--- !!set\n? a\n? b\n"),
    ("root tagged map", "--- !!map\na: 1\n"),
    ("root tagged omap", "--- !!omap\n- a: 1\n"),
    ("dup at root", "a: 1\nb: 2\na: 3\n"),
    ("dup at depth 1", "x:\n  a: 1\n  a: 2\n"),
    ("dup at depth 2", "x:\n  y:\n    a: 1\n    a: 2\n"),
    ("dup at depth 3 in sequence", "- x:\n    - y:\n        a: 1\n        a: 2\n"),
    ("dup in flow", "{a: 1, a: 2}\n"),
    ("dup in flow sequence pair", "[{a: 1, a: 2}]\n"),
    ("dup quoted vs plain", "a: 1\n'a': 2\n"),
    ("dup double vs single", "\"a\": 1\n'a': 2\n"),
    ("dup int and float", "1: a\n1.0: b\n"),
    ("dup int and bool", "1: a\ntrue: b\n"),
    ("dup zero and false", "0: a\nno: b\n"),
    ("dup int forms", "10: a\n0xa: b\n"),
    ("dup octal", "8: a\n010: b\n"),
    ("dup sexagesimal", "90: a\n1:30: b\n"),
    ("dup null forms", "~: a\nnull: b\n"),
    ("dup empty and null", ": a\n~: b\n"),
    ("dup dates", "2001-01-01: a\n2001-01-01: b\n"),
    ("dup date and datetime", "2001-01-01: a\n2001-01-01T00:00:00: b\n"),
    ("dup aware datetimes same instant",
     "2001-01-01T10:00:00+01:00: a\n2001-01-01T09:00:00Z: b\n"),
    ("dup naive and aware datetime",
     "2001-01-01T10:00:00: a\n2001-01-01T10:00:00Z: b\n"),
    ("dup aware with fraction",
     "2001-12-14t21:59:43.10-05:00: a\n2001-12-15T02:59:43.1Z: b\n"),
    ("dup nan", ".nan: a\n.NaN: b\n"),
    ("dup nan explicit", "!!float nan: a\n!!float nan: b\n"),
    ("dup inf", ".inf: a\n.Inf: b\n"),
    ("dup negative zero", "0.0: a\n-0.0: b\n"),
    ("dup big int", "12345678901234567890: a\n12345678901234567890: b\n"),
    ("dup big int and float", "9007199254740993: a\n9007199254740992.0: b\n"),
    ("dup big float", "1e16: a\n1.0e+16: b\n10000000000000000: c\n"),
    ("dup float repr", "0.1: a\n0.10: b\n"),
    ("dup small float", "0.00001: a\n1.0e-5: b\n"),
    ("dup str with quote", "\"it's\": a\n\"it's\": b\n"),
    ("dup str with both quotes", "'a''b\"c': a\n'a''b\"c': b\n"),
    ("dup str with escapes", "\"a\\nb\\t\\x00\\x7f\\x85\\xa0\": 1\n"
                             "\"a\\nb\\t\\x00\\x7f\\x85\\xa0\": 2\n"),
    ("dup str with unicode", "\u00e9\U0001F600\u200b\u2028x: 1\n"
                             "\"\u00e9\U0001F600\u200b\\L\" : 2\n"
                             "\"\u00e9\U0001F600\u200b\\Lx\": 3\n"),
    ("dup str with backslash", "'a\\b': 1\n'a\\b': 2\n"),
    ("dup str non-printables", "\"\\u0378\\ue000\\U000f0000\\ufeff\\u00ad\": 1\n"
                               "\"\\u0378\\ue000\\U000f0000\\ufeff\\u00ad\": 2\n"),
    ("dup str surrogate", "\"\\ud800\": 1\n\"\\ud800\": 2\n"),
    ("dup bool forms", "yes: a\nTrue: b\n"),
    ("dup with anchor on second", "a: 1\n&x a: 2\n"),
    ("dup with tag on second", "a: 1\n!!str a: 2\n"),
    ("dup with tag and anchor on second", "a: 1\n!!str &x a: 2\n"),
    ("dup explicit key", "? a\n: 1\n? a\n: 2\n"),
    ("dup alias key", "a: &k b\n*k : 1\nb: 2\n"),
    ("dup three times", "a: 1\na: 2\na: 3\n"),
    ("dup long line", "x" * 60 + ": 1\n" + "x" * 60 + ": 2\n"),
    ("dup far right on long line",
     "{" + ", ".join(f"key{i}: {i}" for i in range(20)) + ", key3: 99}\n"),
    ("dup far right with emoji",
     "{" + ", ".join(f"\U0001F600{i}: {i}" for i in range(20)) + ", \U0001F6003: 9}\n"),
    ("dup after bom", "\ufeffa: 1\na: 2\n"),
    ("dup after crlf", "a: 1\r\na: 2\r\n"),
    ("dup after nel", "b: 1\x85a: 1\na: 2\n"),
    ("dup in key mapping", "? {a: 1, a: 2}\n: x\n"),
    ("dup in omap item mapping", "o: !!omap [{a: 1, a: 2}]\n"),
    ("dup in set", "s: !!set {a, a}\n"),
    ("dup then bad value", "a: 1\na: !!int x\n"),
    ("bad value then dup", "a: !!int x\nb: 1\nb: 2\n"),
    ("bad key then dup", "!!int x: 1\nb: 1\nb: 2\n"),
    ("dup in later sibling vs bad nested seq", "a: [!!int x]\nb: 1\nb: 2\n"),
    ("bad nested map value vs later dup", "a: {c: !!int x}\nb: 1\nb: 2\n"),
    ("dup in nested map vs bad later key", "a: {c: 1, c: 2}\n!!int x: 1\n"),
    ("dup in doc then second doc", "a: 1\na: 2\n--- b\n"),
    ("dup then syntax error", "a: 1\na: 2\nb: [\n"),
    ("dup multi-line key", "? |\n  a\n: 1\n? |\n  a\n: 2\n"),
    ("dup key is empty string", "'': 1\n\"\": 2\n"),
    ("dup key with merge too", "<<: {a: 1}\n<<: {b: 2}\n"),
    ("dup in flow mapping key", "{? a, ? a}\n"),
    ("dup in sequence of flow pairs", "[a: 1, a: 2]\n"),
    ("value key alone", "=: 1\n"),
    ("value key quoted", "'=': 1\n"),
    ("timestamp key with spaces", "2001-12-14 21:59:43.10 -5: a\n"),
    ("unicode digits int", "a: !!int '\u0663\u0664'\n"),
    ("unicode digits float", "a: !!float '\u0663.\u0664'\n"),
    ("unicode digits plain", "a: \u0663\u0664\n"),
    ("quoted continuation at key indent", 'a: "x\ny"\n'),
    ("single-quoted continuation at key indent", "a: 'x\ny'\n"),
    ("quoted continuation in sequence", '- "x\ny"\n'),
    ("quoted continuation nested", 'a:\n  b: "x\n  y\n\n  z"\nc: 1\n'),
    ("quoted continuation with escaped newline", 'a: "x\\\ny"\n'),
    ("quoted continuation over document marker", 'a: "x\n---\ny"\n'),
    ("quoted continuation unclosed", 'a: "x\ny\n'),
    ("quoted continuation dup after", 'a: "x\ny"\na: 2\n'),
    ("flow continuation at key indent", "a: [1,\n2]\n"),
    ("flow mapping continuation at key indent", "a: {b: 1,\nc: 2}\n"),
    ("flow continuation in sequence", "- [a,\nb]\n"),
    ("flow continuation nested", "a:\n  - [a,\n  b]\n  - c\n"),
    ("flow continuation nested mapping", "a:\n  b: [x,\n  y]\n  c: 1\n"),
    ("flow continuation with quoted", "a: [\"x\ny\", 'p\nq',\nz]\n"),
    ("flow continuation with comment", "a: [1, # c\n2]\nb: 3\n"),
    ("flow continuation dup", "a: {b: 1,\nb: 2}\n"),
    ("flow continuation deep", "a: {b: [1,\n2], c: {d:\ne}}\n"),
    ("plain continuation at key indent", "a:\n  b: x\n  y\n"),
    ("plain continuation in flow", "[a\nb, c]\n"),
    ("line separator in quoted fold", 'a: "x\u2028  y \u2029\n\nz"\n'),
    ("line separator in single quoted", "a: 'x\u2028y'\n"),
    ("nel in single quoted", "a: 'x\x85\x85y'\n"),
    ("line separator escaped", 'a: "x\\\u2028y"\n'),
    ("line separator in literal block", "a: |\n  x   y\n"),
    ("line separator in folded block", "a: >\n  x   y\n  z\n"),
    ("line separator in plain continuation", "a: x  y\n"),
    ("tag swallows comma", "[!a, b]\n"),
    ("tag swallows str comma", "[!!str, b]\n"),
    ("tag swallows brace", "{a: !!str}\n"),
    ("tag followed by bad char", "a: !foo<x> 1\n"),
    ("directive then content no marker", "%YAML 1.1\na: 1\n"),
    ("directive only", "%YAML 1.1\n"),
    ("directive bad name", "%Y+ x\n---\na: 1\n"),
    ("percent inside document", "a: 1\n%b\n"),
    ("percent inside document then marker", "a: 1\n%TAG !x! tag:x,2000:\n---\nb: 2\n"),
    ("percent in quoted at column 0", 'a: "x\n%y"\n'),
    ("percent in block scalar", "a: |\n  x\n%b: 1\n"),
    ("anchor empty name", "a: & 1\n"),
    ("alias empty name", "a: *\n"),
    ("anchor ending in comma in flow", "[&a, b]\n"),
    ("alias in flow then colon", "a: &x 1\nb: {*x: 2}\n"),
    ("question mark key in flow mapping", "{?a: 1}\n"),
    ("colon value in flow mapping", "{a: :b}\n"),
    ("dash in flow mapping key", "{-: 1}\n"),
    ("dash then comma in flow", "[-, a]\n"),
    ("dash then space in flow", "[- a]\n"),
    ("tab inside quoted", "a: \"x\ty\"\n"),
    ("tab inside comment", "a: 1 # x\ty\n"),
    ("tab inside block scalar", "a: |\n  x\ty\n"),
    ("tab after block header", "a: |\t\n  x\n"),
    ("tab in flow", "[a,\tb]\n"),
    ("long key astral", "\U0001F600" * 600 + ": 1\n"),
    ("long key with anchor", "&a " + "k" * 1022 + ": 1\n"),
    ("long second key", "a: 1\n" + "k" * 1100 + ": 1\n"),
]

# --- Stage 0d's review (2026-12-07): its findings and hand-written edge cases ---

REVIEW = [
    'a: "x"#c\n',
    '- "x"# c\n',
    "a: 'x'#c\n",
    'a: [x]#c\n',
    'a: {b: c}#x\n',
    'must_contain: ["refund"]# note\n',
    'a: [why?]\n',
    'a: {q: what?}\n',
    'a: {k?: 1}\n',
    'a: [x ?y]\n',
    'a: [a?b]\n',
    'a: [? x]\n',
    'a: {? x}\n',
    'a: [x? ]\n',
    'a: ["q?"]\n',
    'a: {b: 1, c?: 2}\n',
    'a: {c?: 2}\n',
    'a: [x?y]\n',
    'a: {b: 1, ver\nbose: yes}\n',
    '{a\n b: 1}\n',
    'a: {ver\n  bose: yes}\n',
    'a: [ver\n bose: yes]\n',
    'a: {b: 1,\n  ver\n  bose: yes}\n',
    'a: {b: x\n y: 1}\n',
    'a: 1\nscore:.5\nb: 2\n',
    'a: 1\ninput |\n  hi\nb: 2\n',
    'tools:\n  - name: x\n   args: 1\n',
    'tools:\n  - name: x\n     args: 1\n',
    'a: [1, 2\nb: 3\n',
    'a: {x: 1, y: 2\nb: 3\n',
    'a:\n  - x\n - y\n',
    'a:\n  - x\n   - y\n',
    'a: 1\nb\nc: 2\n',
    'a:\n  b: 1\n c: 2\n',
    'a: "x\nb: 1\n',
    "a: 'it's'\n",
    'a: "say "hi""\n',
    '- a\n -b\n',
    'a: 1\n  b: 2\nc: 3\n',
    'a:\tb\n\tc: 1\n',
    'key: value: other\n',
    'a: x # c\n b: 1\n',
    'a: |\n  x\n y: 1\n',
    'a: |\nx\n',
    'a: >\n x\n  y\nb: 1\n',
    '"a": 1\n"b" 2\n',
    'a: [x, y]z\n',
    'a: {x: 1}}\n',
    'a: [x, y]]\n',
    "a: 'x' 'y'\n",
    'a: &x\nb: *y\n',
    'k: ? x\n',
    'expect\n  :\n  must_contain: [x]\n',
    'a: 1\nexpect\n  :\n  b: 2\n',
    '---\n---\n',
    'tags: ![a, b]\n',
    'a: !x[y] 1\n',
    'd:\n>-\n  A\n',
    'd:\n|\n  A\nb: 1\n',
    'description: \r\n>-\n  A\n',
    'd: \n>-\n  A\n',
    'd:\n"x"\n',
    'd:\nplain\n',
    'd:\n[a]\n',
    '- user: "Hello,\n:  I need"\n',
    'a: "x\n:y"\n',
    'a: "x\n: y"\n',
    'a: "x\n- y"\n',
    'a: "x\n? y"\n',
    "a: 'x\n:y'\n",
    'a: {b: [hi,\n  "there"]}\n',
    'a:\n  b: {m: [hi,\n\n  "there"], n: 3}\n',
    'a: {m: [hi,\n\n  x]}\n',
    'a: {m: 1,\n\n  n: 2}\n',
    'a: [1,\n\n 2]\n',
    'a: "x"   # c\nb:\n- "y"   # no\n- \'z\'\n',
    "a: ['x', 'y']\n  b:\n",
    'a:\n  b: "s"   # c\n  c: \'t\'\n',
    'a: x\n  y: 1\n',
    'a: 1\na: 2\n',
    'x:\n  a: 1\n  b: 2\n  a: 3\n',
    '- a: 1\n  a: 2\n',
    '? a\n: 1\n? a\n: 2\n',
    'a: {b: 1, b: 2}\n',
    '\'a\': 1\n"a": 2\n',
    '1: a\n1.0: b\n',
    'é: 1\n"\\u00e9": 2\n',
    '"a\\\nb": 1\nab: 2\n',
    'a:\n  b:\n    - c: 1\n      c: 2\n',
]

# L1: more continuation lines than any round-by-round patching could take.
LONG = [
    "".join(f'k{i}: "line one\nline two"\n' for i in range(1100)),
    "".join(f"k{i}: [a,\nb]\n" for i in range(300)),
]

FUZZ_BASES = [
    ('id: c-1\nsplit: train\ndescription: >-\n  A user asks about\n  the refund po'
     'licy.\ninput: |\n  Hi, a refund please.\n\n  Thanks!\nexpect:\n  must_contai'
     'n: ["refund", \'policy\']\n  must_not_contain:\n    - "sorryé"   # no apolog'
     "ies\n    - 'I can''t'\n  tools:\n    - name: lookup\n      args: {order_id: "
     '"1", verbose: yes, n: 0x1F}\n  score: .5\n  as_of: 2026-09-01 10:00:00+02:00'
     '\ntags: [a, b]\n'),
    ('# suite\ncases:\n  - id: c-2   # the id\n    turns:\n      - user: "Hello,\n'
     '          I need \\"help\\" é \\x41"\n        expect: {must_contain: [hi,\n '
     '           "there"], max_turns: 3}\n      - user: >+\n          folded\n\n  '
     '        keep\n\n    notes: |-\n        indented more\n      less? no\n    ru'
     "bric: 'it''s\n      fine'\n    when: 2026-01-01T10:00:00.5+05:30\n    flags:"
     ' [yes, No, ~, 0o17, 1_0]\n...\n'),
]
FUZZ_CHARS = [*" \t\n:-'\"#[]{},|>&*!?%@`\\", "  ", "\r\n", "x", "1", "\u00e9",
              "\ufeff", "- ", ": ", "\n  ", "---", "..."]


def fuzz_cases():
    """The review's mutation fuzz of two realistic case files (1-3 random
    inserts or deletions each, seed 7), every 20th variant: what a
    hand-edited case file looks like when it goes wrong."""
    out = []
    for b, (base, count) in enumerate(zip(FUZZ_BASES, (6000, 5000), strict=False)):
        rng = random.Random(7)
        for n in range(count):
            text = base
            for _ in range(rng.randint(1, 3)):
                i = rng.randrange(len(text) + 1)
                op = rng.random()
                if op < 0.4:
                    text = text[:i] + rng.choice(FUZZ_CHARS) + text[i:]
                elif op < 0.7:
                    text = text[:i] + text[i + 1:]
                else:
                    text = text[:i] + text[i + rng.randint(1, 6):]
            if n % 20 == 0:
                out.append((f"fuzz {b} #{n}", text))
    return out


def regression_files():
    """Every YAML file in the repository, as load_text reads it, and every
    rubric's frontmatter, as rubric_entries hands it to the loader."""
    out = []
    skip = {".git", "node_modules", ".handoff"}
    for root, dirs, files in os.walk(REPO):
        dirs[:] = sorted(d for d in dirs if d not in skip)
        for name in sorted(files):
            path = pathlib.Path(root, name)
            rel = path.relative_to(REPO).as_posix()
            if name.endswith((".yaml", ".yml")):
                with open(path, encoding="utf-8") as f:
                    out.append((f"file {rel}", f.read()))
            elif rel.startswith("evalup/rubrics/") and name.endswith(".md"):
                lines = path.read_bytes().decode("utf-8").splitlines()
                if lines and lines[0].strip() == "---":
                    end = next(i for i in range(1, len(lines))
                               if lines[i].strip() == "---")
                    out.append((f"frontmatter {rel}", "\n".join(lines[1:end])))
    return out


def main():
    cases = (scalar_cases() + tag_cases() + binary_cases() + STRUCTURE
             + [(f"review {i}: {t[:40]!r}", t) for i, t in enumerate(REVIEW)]
             + [(f"long {i}", t) for i, t in enumerate(LONG)] + fuzz_cases()
             + regression_files())
    names = [name for name, _ in cases]
    dupes = sorted({n for n in names if names.count(n) > 1})
    if dupes:
        sys.exit(f"duplicate case names: {dupes}")
    doc = {
        "generator": "tests-ts/golden-gen/gen_yaml11.py",
        "python": sys.version.split()[0],
        "pyyaml": yaml.__version__,
        "cases": [run(name, text) for name, text in cases],
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        # One case per line: small, and a regenerated file diffs by case.
        head = {k: v for k, v in doc.items() if k != "cases"}
        f.write(json.dumps(head, ensure_ascii=True)[:-1] + ', "cases": [\n')
        f.write(",\n".join(json.dumps(c, ensure_ascii=True) for c in doc["cases"]))
        f.write("\n]}\n")
    errors = sum(1 for c in doc["cases"] if "error" in c)
    print(f"{OUT.relative_to(EVALUP)}: {len(cases)} cases, {errors} errors, "
          f"python {doc['python']}, pyyaml {doc['pyyaml']}")


if __name__ == "__main__":
    main()
