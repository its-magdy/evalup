"""Goldens for scripts/_pyjson.ts from CPython 3.11's json module.

Records (one per line after the header; see _genlib.py):

  {"t": "dumps", "src": S, "outs": [O0, O1, ...]}
      S is json.dumps(v); O_i is json.dumps(v, **OPTS[i]) or {"error": ...}.
      The test parses S and re-dumps it with each option set, and also checks
      that every O_i round-trips through loads + dumps unchanged.
  {"t": "loads", "text": T, "out": json.dumps(json.loads(T))}
  {"t": "loads", "text": T, "error": "JSONDecodeError: ..."}
      Hand-made, lexeme-grammar and mutated texts, valid and not.
  {"t": "mixed", "pairs": [[TAGGED_KEY, V], ...], "outs": [...]}
      A dict built from the pairs (1, 1.0, True collapse), with keys of every
      hashable type: dumps, sorted dumps (TypeError in CPython's order),
      indent+sort+allow_nan=False, and repr.
  {"t": "raw", "text": T, "idx": I, "out": O, "end": E} / {..., "error": ...}
      JSONDecoder(parse_constant=reject).raw_decode(T, I), I and E in code
      points, as judge_run scans a judge's reply.
"""

import json
import struct

from _genlib import canon, cli, rand_char, rand_str, rand_value, rng, write

OPTS = [
    {},
    {"indent": 2},
    {"ensure_ascii": False},
    {"indent": 2, "ensure_ascii": False},
    {"sort_keys": True},
    {"indent": 2, "sort_keys": True},
    {"sort_keys": True, "ensure_ascii": False},
    {"indent": 2, "sort_keys": True, "ensure_ascii": False},
    {"sort_keys": True, "separators": (",", ":"), "ensure_ascii": False},
    {"allow_nan": False},
    {"indent": 2, "ensure_ascii": False, "allow_nan": False},
]


def err(exc):
    return f"{type(exc).__name__}: {exc}"


def dumps_case(v):
    v = json.loads(json.dumps(v))   # what a parse gives: no split pairs
    outs = []
    for opts in OPTS:
        try:
            outs.append(json.dumps(v, **opts))
        except (ValueError, TypeError) as exc:
            outs.append({"error": err(exc)})
    return {"t": "dumps", "src": json.dumps(v), "outs": outs}


def loads_case(text):
    text = canon(text)
    try:
        return {"t": "loads", "text": text, "out": json.dumps(json.loads(text))}
    except (ValueError, RecursionError) as exc:
        return {"t": "loads", "text": text, "error": err(exc)}


HAND = [
    "", " ", "[", "{", "]", "}", "[1,]", '{"a":1,}', '"abc', '"\\x"', '"\\u12"',
    '"\\u1234', '"a\nb"', "01", "[01]", "1.", "1e", "-", "-a", "nul", "null",
    '{"a" 1}', '{"a":}', "[1 2]", "﻿1", " 1 x", '"\\ud83d\\ude00"',
    '"\\ud83d\\u0041"', '"\\ud83d\\uZZZZ"', '"\\', "NaN", "-Infinity",
    "Infinity", "1" * 4301, "-" + "1" * 4301, "1" * 4300, "-" + "9" * 4300,
    "1" * 4300 + ".5", "[1]x", '"\U0001F600\\x"', "\U0001F600",
    '{"\U0001F600": x}', "1e400", "-1e400", "-0", "-0.0", "0.0", "1.0", "1e3",
    "1E3", "1e-3", "1.5e+3", "tru", "Infinityx", "nan", "infinity", "+1",
    ".5", "5.", "0x10", "1_000", " \t\n\r1\r\n\t ", " 1", "1 ",
    '{"a":1,"b":2,"a":3}', '{"b":1,"10":2,"2":3,"__proto__":4}',
    '{"":0,"":1}', "[]", "{}", "[[]]", '[{}, {"a": []}]', '"\\/"',
    '"\\b\\f\\n\\r\\t\\"\\\\"', '"\x7f\x80"', '"\\u0000"', '"\\uDFFF\\uD800"',
    '"\\ud800\\udbff\\udc00"', '"\\ud800\\u', '"\\ud800\\ud', '"\\ud800\\"',
    '"\\ud800"', '"\\ud800\\n"', '"\\U0001F600"', "9007199254740991",
    "9007199254740992", "-9007199254740992", "18446744073709551616",
    "1.7976931348623157e308", "1.7976931348623159e308", "5e-324", "2e-324",
    "1e-400", "-1e-400", "123456789012345678901234567890",
    "0.1000000000000000055511151231257827", "100000000000000000000.0",
    "[1,\n2,\n3 x]", '{\n  "a": [\n    1,\n    2\n  ]\n}\n', "\n\n  x",
    '"\t"', "[\x00]", "\x00", "[-]", "[--1]", "[-01]", "[1.e5]", "[1e+]",
    "[1e-x]", "[1E5]", "[0e0]", "[-0e-0]", "{1:2}", "{'a':1}", "['a']",
    '{"a":1 "b":2}', '{"a":1,,"b":2}', "[,]", "[1,,2]", '"a"b', "truefalse",
    "[true,false,null]", "[True]", "[NULL]", "[nul]", "[NaN,Infinity]",
    "[-Infinity,-Inf]", "[-Infinit]", "[Infinit]", "[Na]", "[N]", "[I]",
]


def lexeme(r):
    parts = []
    if r.random() < 0.3:
        parts.append(r.choice(["-", "+", "--"]))
    parts.append(r.choice(["0", "00", "1", "12", "9" * r.randint(1, 30), "",
                           "01", str(r.randint(0, 10 ** 20))]))
    if r.random() < 0.4:
        parts.append(r.choice([".", ".5", ".05", "." + "0" * r.randint(1, 5),
                               "." + str(r.randint(0, 10 ** 18))]))
    if r.random() < 0.4:
        parts.append(r.choice(["e", "E", "e+", "e-", "e5", "E-5", "e+308",
                               "e-324", "e400", "e0", "e-0", "e01"]))
    if r.random() < 0.1:
        parts.append(r.choice(["x", ".", "e", " ", "]", ","]))
    text = "".join(parts)
    k = r.random()
    if k < 0.3:
        return "[" + text + "]"
    if k < 0.4:
        return '{"k": ' + text + "}"
    return text


SYNTAX = '{}[]:,"\\ \n\t0123456789-+.eEntfrueaslNIy'


def mutate(r, text):
    s = list(text)
    for _ in range(r.randint(1, 3)):
        op = r.random()
        pos = r.randint(0, len(s))
        if op < 0.3 and s:
            del s[min(pos, len(s) - 1)]
        elif op < 0.6:
            s.insert(pos, r.choice(SYNTAX) if r.random() < 0.8 else rand_char(r))
        elif op < 0.8 and s:
            s[min(pos, len(s) - 1)] = r.choice(SYNTAX)
        else:
            s = s[:pos]
    return "".join(s)


def raw_cases(r):
    def reject(name):
        raise ValueError(f"{name} is not JSON")

    decoder = json.JSONDecoder(parse_constant=reject)
    pieces = []
    for _ in range(r.randint(1, 4)):
        k = r.random()
        if k < 0.4:
            pieces.append(json.dumps(rand_value(r), ensure_ascii=r.random() < 0.5))
        elif k < 0.6:
            pieces.append(mutate(r, json.dumps(rand_value(r))))
        else:
            pieces.append(rand_str(r, 20))
    text = canon(" ".join(pieces))
    out = []
    for i, ch in enumerate(text):
        if ch != "{":
            continue
        try:
            obj, end = decoder.raw_decode(text, i)
            out.append({"t": "raw", "text": text, "idx": i,
                        "out": json.dumps(obj), "end": end})
        except (ValueError, RecursionError) as exc:
            out.append({"t": "raw", "text": text, "idx": i, "error": err(exc)})
    return out


def mixed_key(r):
    k = r.random()
    if k < 0.3:
        return r.choice(["a", "b", "1", "", "\U0001F600", "～"])
    if k < 0.55:
        return r.choice([0, 1, 2, -1, 10, 2 ** 53 + 1, 2 ** 70])
    if k < 0.75:
        return r.choice([0.0, -0.0, 1.0, 1.5, 2.0 ** 70, float("inf"), 1e16])
    if k < 0.85:
        return r.choice([True, False])
    if k < 0.93:
        return None
    return tuple(mixed_key(r) for _ in range(r.randint(0, 2)))


def tag(k):
    if isinstance(k, str):
        return {"s": k}
    if isinstance(k, bool):
        return {"b": k}
    if isinstance(k, int):
        return {"i": str(k)}
    if isinstance(k, float):
        return {"f": struct.pack(">d", k).hex()}
    if k is None:
        return {"n": None}
    return {"t": [tag(x) for x in k]}


def mixed_case(r):
    """A dict with Python key equality at work (1, 1.0, True collapse) and
    keys of every hashable type json.dumps sees; its dumps, sorted dumps,
    dump, and repr, or the error each raises."""
    pairs = [(mixed_key(r), r.randint(0, 9)) for _ in range(r.randint(0, 8))]
    d = {}
    for k, v in pairs:
        d[k] = v
    out = []
    for f in (lambda: json.dumps(d), lambda: json.dumps(d, sort_keys=True),
              lambda: json.dumps(d, indent=2, sort_keys=True, allow_nan=False),
              lambda: repr(d)):
        try:
            out.append(f())
        except (ValueError, TypeError) as exc:
            out.append({"error": err(exc)})
    return {"t": "mixed", "pairs": [[tag(k), v] for k, v in pairs], "outs": out}


def records(seed, count):
    r = rng(seed, "values")
    for _ in range(count):
        yield dumps_case(rand_value(r))
    for text in HAND:
        yield loads_case(text)
    r = rng(seed, "lexemes")
    for _ in range(count // 2):
        yield loads_case(lexeme(r))
    r = rng(seed, "mutants")
    for _ in range(count):
        v = rand_value(r)
        opts = OPTS[r.randrange(len(OPTS) - 2)]
        yield loads_case(mutate(r, json.dumps(v, **opts)))
    r = rng(seed, "raw")
    for _ in range(count // 10):
        yield from raw_cases(r)
    r = rng(seed, "mixed")
    for _ in range(count // 5):
        yield mixed_case(r)


def main():
    a = cli("pyjson", 2500)
    n = write(a.out, "gen_pyjson.py", a.seed, records(a.seed, a.count))
    print(f"{a.out}: {n} records")


if __name__ == "__main__":
    main()
