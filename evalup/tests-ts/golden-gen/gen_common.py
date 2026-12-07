"""Goldens for scripts/_common.ts, _rubric.ts and _history.ts (stage 1).

These modules have no CLI, so the oracle's subprocess rewrite never reaches
them: this generator imports the real Python modules and calls every public
function, and records each constant, with generated and hand-picked inputs.
It writes three files, common.jsonl.gz, rubric.jsonl.gz and history.jsonl.gz
(see _genlib.py for the format). Run with CPython 3.11 and PyYAML:

    uv run --python 3.11.11 --no-project --with pyyaml \\
        python tests-ts/golden-gen/gen_common.py

Values are written in a tagged encoding that keeps what JSON would lose:
["n"] None, ["b", x] bool, ["i", "123"] int, ["f", repr] float, ["s", x] str,
["l", [...]] list, ["t", [...]] tuple, ["d", [[k, v], ...]] dict in order.

Records:
  {"t": "public", "mod": M, "names": [...]}   every public name of module M
  {"t": "const", "mod": M, "name": N, "value": V}
  {"t": "call", "mod": M, "fn": F, "args": [V...], "kw": {k: V}, "out": O}
  {"t": "files", "files": {name: base64}}   the directory every "file"
      record runs in (a fresh copy each time)
  {"t": "file", "fn": F, "path": V, "kw": {k: V}, "out": O,
   "after": {name: base64}}   what out.txt and sub/out.txt hold afterwards
  {"t": "nfc_all", "changes": [[cp, probe, nfc], ...]}
  {"t": "nfc_probe", "s": S, "nfc": S}
where O is {"v": V} (the return value), {"exc": class, "msg": str(exc)}, or
{"exit": code, "stdout": text} (SystemExit, with what went to stdout).
`uuid.uuid4` is replaced, per record, by a counter (00000000-0000-4000-8000-
000000000001, ...), and the TypeScript test replaces randomUUID the same way.
"""

import base64
import contextlib
import copy
import io
import json
import os
import sys
import tempfile
import types
import unicodedata
import uuid

from _genlib import GOLDEN, canon, cli, rand_str, rand_value, rng, write

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import _common  # noqa: E402
import _history  # noqa: E402
import _rubric  # noqa: E402
import yaml  # noqa: E402

# --- encoding ------------------------------------------------------------------


def enc(v):
    if v is None:
        return ["n"]
    if isinstance(v, bool):
        return ["b", v]
    if isinstance(v, int):
        return ["i", str(v)]
    if isinstance(v, float):
        return ["f", repr(v)]
    if isinstance(v, str):
        return ["s", v]
    if isinstance(v, list):
        return ["l", [enc(x) for x in v]]
    if isinstance(v, tuple):
        return ["t", [enc(x) for x in v]]
    if isinstance(v, dict):
        return ["d", [[enc(k), enc(x)] for k, x in v.items()]]
    raise TypeError(f"cannot encode {type(v).__name__}")


_counter = [0]


def fake_uuid4():
    _counter[0] += 1
    return uuid.UUID(f"00000000-0000-4000-8000-{_counter[0]:012d}")


uuid.uuid4 = fake_uuid4


def outcome(fn, *args, **kw):
    """Call fn and describe what happened. Python's own args are deep-copied
    so a mutation cannot leak into the recorded input."""
    _counter[0] = 0
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            value = fn(*copy.deepcopy(args), **copy.deepcopy(kw))
    except SystemExit as e:
        return {"exit": e.code, "stdout": out.getvalue()}
    except Exception as e:  # noqa: BLE001 - every class is recorded by name
        return {"exc": type(e).__name__, "msg": str(e)}
    rec = {"v": enc(value)}
    if out.getvalue():
        rec["stdout"] = out.getvalue()
    return rec


def call(mod, fn, *args, **kw):
    f = getattr({"common": _common, "rubric": _rubric,
                 "history": _history}[mod], fn)
    return {"t": "call", "mod": mod, "fn": fn,
            "args": [enc(a) for a in args],
            "kw": {k: enc(v) for k, v in kw.items()},
            "out": outcome(f, *args, **kw)}


def public(mod, module):
    """Every public name the module defines: its functions and classes (not
    an imported one) and every constant."""
    names = sorted(
        n for n, v in vars(module).items()
        if not n.startswith("_") and not isinstance(v, type(os))
        and (v.__module__ == module.__name__
             if isinstance(v, (type, types.FunctionType)) else True))
    return {"t": "public", "mod": mod, "names": names}


def const(mod, module, name):
    value = getattr(module, name)
    if hasattr(value, "pattern"):
        value = value.pattern
    return {"t": "const", "mod": mod, "name": name, "value": enc(value)}


# --- shared inputs -------------------------------------------------------------

TEXTS = ["", "a", "plain", 'a"b', "it's", "both ' and \"", "back\\slash",
         "café", "café", "\U0001F600", "\x00", "\x1f\x7f",
         "  ", "tab\there", "new\nline", "\ud800", "a\udfffb",
         "é\U0001F4A9́", "INV-1", "İı", "  pad  ", "\x85"]


def canon_value(v):
    """rand_value, with every string as JavaScript can hold it (canon)."""
    if isinstance(v, str):
        return canon(v)
    if isinstance(v, list):
        return [canon_value(x) for x in v]
    if isinstance(v, dict):
        return {canon(k): canon_value(x) for k, x in v.items()}
    return v


def rv(r, nonfinite=True):
    return canon_value(rand_value(r, nonfinite=nonfinite))


def texts(r, n):
    return TEXTS + [canon(rand_str(r, 10)) for _ in range(n)]


RECORDS = [
    {}, {"scoring_version": 1}, {"scoring_version": 2},
    {"scoring_version": 1, "harness_version": "0.2.0"},
    {"scoring_version": True}, {"scoring_version": False},
    {"scoring_version": 1.0}, {"scoring_version": "1"},
    {"scoring_version": [1]}, {"scoring_version": 2 ** 70},
    {"scoring_version": -1}, {"scoring_version": 0},
    {"scoring_version": None, "harness_version": "0.1.0"},
    {"harness_version": "0.1.0"}, {"harness_version": "0.0.9"},
    {"harness_version": "0.0.8"}, {"harness_version": []},
    {"harness_version": {}}, {"harness_version": None},
    {"harness_version": 1}, {"harness_version": "café'"},
    [], "x", None, 1, [1, 2],
]


def common_records(r):
    yield public("common", _common)
    for name in ("HARNESS_VERSION", "SCORING_VERSION", "JUDGE_VERSION",
                 "SIMULATOR_VERSION", "SIM_REPLY_SCHEMA", "SIM_EXPERIMENT",
                 "SIM_REPORT_HEADER", "SCHEMA_VERSION",
                 "LEGACY_SCORING_VERSION", "REGEX_TIMEOUT_S", "CASE_ID_RE",
                 "RUN_ID_RE", "FULL_MODE_REMOVED", "MATRIX_KEY_OF_LAYER",
                 "ORDER_MODES", "CALL_SCOPES", "ATTACK_CATEGORIES",
                 "QUERYABLE_TRACE_SOURCES", "BACKGROUND_CAP_S", "UNION_PATH",
                 "REPLAY_HASHED", "RUN_MANIFEST", "RUN_RESULTS",
                 "QUOTABLE_STATUS"):
        yield const("common", _common, name)

    for s in texts(r, 60):
        yield call("common", "secret_forms", s)

    for rec in RECORDS:
        yield call("common", "malformed_version", rec)
        yield call("common", "scoring_key", rec)
    for a in RECORDS:
        for b in RECORDS:
            yield call("common", "scoring_comparison", a, b)

    judged = [
        {}, {"judge_version": 1}, {"judge": None, "rubrics": None},
        {"judge": {"resolved_model_id": "m-1"}, "judge_version": 1,
         "rubrics": {"b": {"version": 2, "sha256": "ff"},
                     "a": {"version": 1, "sha256": "ee"},
                     "c": "not a dict", "\U0001F600": {"version": 1.0},
                     "～": {"sha256": None},
                     "d": {"version": [1, {"x": True}], "sha256": {"k": 1.5}}}},
        {"judge": "x", "rubrics": [1], "judge_version": 2.0},
        {"judge": {}, "rubrics": {"a": {"version": 1, "sha256": "x"},
                                  "A": {"version": 1, "sha256": "x"}}},
    ]
    for j in judged:
        yield call("common", "judge_key", j)

    ranges = [
        ("--k", 1, 1, None, False, ""), ("--k", 0, 1, None, False, ""),
        ("--k", 0, 1, None, False, " (a run needs one repeat)"),
        ("--alpha", 0.05, 0, 1, True, ""), ("--alpha", 0.0, 0, 1, True, ""),
        ("--alpha", 1.0, 0, 1, True, ""), ("--alpha", 1, 0.0, 1.0, False, ""),
        ("--alpha", 1.5, 0.0, 1.0, False, ""),
        ("--x", float("nan"), 0, None, False, ""),
        ("--x", float("inf"), None, 10, False, ""),
        ("--x", float("-inf"), None, 10, True, ""),
        ("--x", 10, None, 10, True, ""), ("--x", 10, None, 10, False, ""),
        ("--x", 2 ** 80, 0, 2 ** 64, False, ""), ("--x", 3, None, None, False, ""),
        ("--x", -0.0, 0, None, True, ""), ("--x", True, 0, 1, False, ""),
        ("--x", 700.0, 1.5, 600.0, False, " é"),
        ("--x", None, 0, None, False, ""), ("--x", "5", 0, None, False, ""),
        ("--x", 5, None, "10", True, ""),
    ]
    for flag, value, lo, hi, exclusive, note in ranges:
        yield call("common", "require_range", flag, value, lo, hi,
                   exclusive, note)
        yield call("common", "require_range", flag, value, lo=lo, hi=hi)

    fields = ["expect.authz.forbidden_tools", "must_contain", "a.b.c.",
              "", "expect.\U0001F600"]
    values = [["x", "y"], [], "delete_user", "", "café \U0001F600",
              {"a": 1}, None, 3, 1.5, True, ["a", 1], ["a", None, "b"],
              [["x"]], [{"k": "v"}]]
    for field in fields:
        for value in values:
            yield call("common", "require_list", field, value)
            yield call("common", "require_list", field, value,
                       item="tool name")
            yield call("common", "require_list", field, value,
                       item="record id", plural="record ids",
                       of_strings=False)
            yield call("common", "require_list", field, value, plural="",
                       of_strings=True)
            yield call("common", "optional_list", field, value)
            yield call("common", "optional_list", field, value,
                       item="route name")
            yield call("common", "require_mapping", field, value)
            yield call("common", "optional_mapping", field, value)

    for s in texts(r, 200):
        yield call("common", "nfc", s)
    for v in (None, 1, 1.5, [], {"a": "café"}, True):
        yield call("common", "nfc", v)

    for _ in range(300):
        yield call("common", "stringify", rv(r))
    for v in ("café", {"customer": "Al Mu‘tasim"}, [1.0, 1e16],
              float("nan"), None, {"k": "café"}, ("t", 1)):
        yield call("common", "stringify", v)

    needles = ["INV-1", "inv-1", "a.b", "x+y", "(", "[a]", "café",
               "café", "\U0001F600", "", "1", "-", ".", "é"]
    haystacks = [[], ["INV-10"], ["INV-1"], ["see INV-1."], ["INV-1x"],
                 ["xINV-1"], ["(INV-1)"], ["a INV-1-2"], ["INV-1 and"],
                 ["café"], ["café au lait"], ["écafé"],
                 ["x\U0001F600y"], ["a.b"], ["za.b"], ["x+y", "nothing"],
                 ["nothing", "(", "[a]"], ["1"], ["10", "1.0"], ["é"],
                 ["ıINV-1"], ["²INV-1"], ["_INV-1"]]
    for needle in needles:
        for hs in haystacks:
            yield call("common", "found_in", needle, hs)

    for args in ((0, 10, 0), (1, 3, 0), (2, 3, 0, 6), (1, 7, 1), (0, 0, 0),
                 (3, 3, 3), (1, 3, 4), (5, 4, 0), (1, 3, 0, 0), (2, 3, 0, 1),
                 (1, 2 ** 60, 0), (7, 9, 2, 10), (1, 8, 0, 2)):
        yield call("common", "infra_rate", *args)

    limits = [None, [], "x", {}, {"window_s": 60}, {"min_interval_s": 2},
              {"window_s": 60, "min_interval_s": 90},
              {"window_s": 1.5, "min_interval_s": 1},
              {"window_s": 0, "min_interval_s": 0},
              {"window_s": None, "min_interval_s": None},
              {"window_s": -5}, {"window_s": True}, {"window_s": 2 ** 60},
              {"window_s": 0.0, "min_interval_s": 0.5},
              {"window_s": "60"}, {"window_s": "60", "min_interval_s": 5},
              {"window_s": float("nan")}, {"window_s": float("inf")},
              {"window_s": False, "min_interval_s": 3}]
    for lim in limits:
        yield call("common", "resume_gap_s", lim)

    outs = ["runs/x", "runs/with space", "it's", "", "/abs/pé"]
    plans = [None, "-", "", "plan.json", "my plan.json"]
    others = [None, "", "base/verdicts.jsonl", "2026-12-07T10:00:00Z", "a'b"]
    for o in outs:
        for p in plans:
            yield call("common", "resume_command", o, p)
            yield call("common", "resume_command", o, plan=p,
                       baseline=r.choice(others), not_before=r.choice(others))

    overlay_pairs = [
        ({"tools": {"forbidden": ["delete"]}},
         {"answer": {"must_contain": ["invoice"]},
          "tools": {"forbidden": ["update", "delete"]}}),
        ({"tools": {"forbidden": ["delete"]}}, {"tools": {"forbidden": "u"}}),
        ({"authz": {"forbidden_record_ids": ["a"]}},
         {"authz": {"forbidden_record_ids": ["b"]}}),
        ({"tools": {"subset": ["lookup"]}}, {"tools": {"subset": ["search"]}}),
        ({"tools": {"subset": ["lookup"]}}, {"tools": {"forbidden": ["x"]}}),
        (None, {"a": 1}), ({"a": 1}, None), ([], "x"), (None, None),
        ({"a": {"b": {"c": 1}}}, {"a": {"b": {"d": 2}, "e": 3}}),
        ({"a": {"b": 1}}, {"a": 2}), ({"a": 1}, {"a": {"b": 1}}),
        ({"tools": {"forbidden": [1, 1.0, True, "x"]}},
         {"tools": {"forbidden": [1, "x", "y", "y", [1], {"k": 1}]}}),
        ({"tools": {"forbidden": [[1], {"k": 1}]}},
         {"tools": {"forbidden": [[1.0], {"k": True}, None]}}),
        ({"forbidden": ["a"]}, {"forbidden": ["b"]}),
        ({"x": {"tools": {"forbidden": ["a"]}}},
         {"x": {"tools": {"forbidden": ["b"]}}}),
        ({"2": 1, "10": 2, "b": 3}, {"10": 4, "1": 5}),
    ]
    for a, b in overlay_pairs:
        yield call("common", "overlay_expect", a, b)
    for _ in range(300):
        a, b = rand_expect(r), rand_expect(r)
        yield call("common", "overlay_expect", a, b)

    cases = [
        {}, {"input": "x"}, {"input": {"turns": "x"}}, {"input": {}},
        {"input": {"turns": []}},
        {"input": {"turns": [{"user": "a"}, {"user": "b"}]},
         "expect": {"answer": {"must_contain": ["x"]}}},
        {"input": {"turns": [{"user": "a", "expect": {"route": "r"}},
                             "bad", {"user": 5}, {}]},
         "every_turn": {"tools": {"forbidden": ["delete"]}},
         "expect": {"tools": {"forbidden": ["update", "delete"]}}},
        {"input": {"turns": [{"user": "only", "expect": {"ignored": 1}}]},
         "expect": None, "every_turn": "x"},
    ]
    for c in cases:
        yield call("common", "conversation_turns", c)
    for _ in range(100):
        c = {"input": {"turns": [
            {"user": canon(rand_str(r, 6)), "expect": rand_expect(r)}
            for _ in range(r.randint(0, 4))]},
            "every_turn": rand_expect(r), "expect": rand_expect(r)}
        yield call("common", "conversation_turns", c)

    replay = {"id": "r-x", "split": ["full"], "gating": False,
              "test_type": "MFT", "template_id": None,
              "review": {"status": "pending"},
              "provenance": {"replay_of": "s-a1",
                             "check": {"reproduced": True}},
              "input": {"turns": [{"user": "a"}, {"user": "b"}]},
              "expect": {"answer": {"must_contain": ["x"]}}}
    fixed = [replay, {}, {"provenance": "x"}, {"provenance": {"check": 1}},
             {"id": "café \U0001F600", "k": 3, "persona": None,
              "identity": {"b": 1, "a": [1.0, 1e16, 1e-5, -0.0]},
              "notes": "label"},
             {"id": "\ud800"}, {"input": {"～": 1, "\U0001F600": 2}},
             {"review": 1, "gating": 2, "category": "x"},
             {"every_turn": float("nan")}]
    for c in fixed:
        yield call("common", "replay_sha256", c)
        yield call("common", "replay_sha256_before_hashed", c)
    for _ in range(200):
        c = {k: rv(r) for k in r.sample(
            ["id", "persona", "identity", "input", "expect", "every_turn",
             "k", "provenance", "review", "gating", "notes", "category"],
            r.randint(0, 8))}
        if "provenance" in c and r.random() < 0.6:
            c["provenance"] = {"check": rv(r), "replay_of": "s"}
        yield call("common", "replay_sha256", c)
        yield call("common", "replay_sha256_before_hashed", c)

    ids = ["c-0001", "billing_refund.v2", "a", "A" * 128, "A" * 129,
           "../x", "a..b", ".a", "-a", "_a", "a/b", "/abs", "", "a b",
           "café", "a\n", "a.", "a-", "\U0001F600", "x..", "a.b.c"]
    for i in ids + [canon(rand_str(r, 6)) for _ in range(40)]:
        yield call("common", "unsafe_case_id", i)

    for text in json_texts(r):
        yield call("common", "loads_strict", text)

    for m in ["bad input", "café \U0001F600", "", "\ud800", None, 1]:
        yield call("common", "die", m)
        yield call("common", "bad_run", m)

    yield from file_records(r)


def rand_expect(r, depth=0):
    keys = ["tools", "answer", "forbidden", "subset", "route", "authz",
            "must_contain", "x"]
    out = {}
    for _ in range(r.randint(0, 3)):
        k = r.choice(keys)
        if depth < 2 and r.random() < 0.5:
            out[k] = rand_expect(r, depth + 1)
        elif r.random() < 0.5:
            out[k] = [r.choice(["a", "b", "c", 1, 1.0, True, None, [1]])
                      for _ in range(r.randint(0, 3))]
        else:
            out[k] = r.choice(["s", 1, None, 2.5, False, []])
    if r.random() < 0.15:
        return r.choice([None, "x", [], 3])
    return out


def json_texts(r):
    fixed = ['{"a": 1}', "[1, 2.0, 1e16, -0.0]", "NaN", "[NaN]",
             '{"a": Infinity}', "[1, -Infinity]", "[1, NaN", "",
             "   ", "{", '{"a" 1}', "[1,]", '"\\ud800"', "﻿{}",
             "1" * 4301, "-" + "9" * 5000, "[" * 100000 + "]" * 100000,
             '{"a": [' * 3000, "1 2", '"café"', "nul\x00",
             '{"a": 1, "a": 2}', "true", "null", "1e400", "-1e400",
             '"\x01"', "[1.5e300, 5e-324]", '{"__proto__": 1, "10": 2}']
    return fixed + [json.dumps(rv(r, nonfinite=False))
                    for _ in range(100)]


# --- file-reading functions, each in a fresh directory -------------------------

FILES = {
    "obj.json": b'{"a": 1, "b": [1.0, "caf\\u00e9"]}',
    "list.json": b"[1, 2]",
    "nan.json": b'{"a": NaN}',
    "bad.json": b'{"a": ',
    "deep.json": b"[" * 5000 + b"]" * 5000,
    "bigint.json": b"1" * 4301,
    "bom.json": b"\xef\xbb\xbf{}",
    "latin1.txt": b"caf\xe9",
    "crlf.txt": b"a\r\nb\rc\n",
    "trunc.txt": b"ok \xe2\x82",
    "empty.txt": b"",
    "traj.json": json.dumps({"trajectory": {"tool_calls": [
        {"name": "a"}, {"name": "b", "args": {}}]}}).encode(),
    "bare.json": json.dumps({"tool_calls": [{"name": "x"}]}).encode(),
    "traj_bad_entry.json": json.dumps({"tool_calls": [{"name": "a"}, 3]})
    .encode(),
    "traj_no_name.json": json.dumps({"tool_calls": [{"args": {}}]}).encode(),
    "traj_blank.json": json.dumps({"tool_calls": [{"name": " 　"}]})
    .encode(),
    "traj_name_int.json": json.dumps({"tool_calls": [{"name": 5}]}).encode(),
    "traj_wrap.json": json.dumps({"trajectory": [1], "tool_calls": []})
    .encode(),
    "traj_none.json": json.dumps({"trajectory": None}).encode(),
    "rows.jsonl": b'{"case_id": "c1", "verdict": "pass"}\n\n'
                  b'  {"case_id": "c2", "verdict": "fail"}  \r\n'
                  b'{"case_id": 3, "verdict": "pass"}\n',
    "dup.jsonl": b'{"id": 1}\n{"id": 1.0}\n',
    "dup_bool.jsonl": b'{"id": true}\n{"id": 1}\n',
    "dup_str.jsonl": b'{"id": "a"}\n{"id": "b"}\n{"id": "a"}\n',
    "dup_none.jsonl": b'{"x": 1}\n{"x": 2}\n',
    "unhashable.jsonl": b'{"id": [1]}\n',
    "unhashable_d.jsonl": b'{"id": {}}\n',
    "nan.jsonl": b'{"id": 1}\n{"id": NaN}\n',
    "notobj.jsonl": b'{"id": 1}\n[1]\n',
    "badline.jsonl": b'{"id": 1}\n{"id": \n',
    "seps.jsonl": b'{"id": 1}\x1c{"id": 2}\x85{"id": 3}\n',
    "sepsu.jsonl": '{"id": 1} {"id": 2}\x0b{"id": 3}'.encode(),
    "missing_key.jsonl": b'{"case_id": "c1"}\n',
    "big.jsonl": b'{"id": ' + b"1" * 4301 + b"}\n",
    "summary_ok.json": b'{"summary": {"status": "ok", "n": 1}}',
    "summary_bad.json": b'{"summary": {"status": "aborted"}}',
    "summary_none.json": b'{"summary": [1]}',
    "summary_nostatus.json": b'{"summary": {}}',
    "sub/x.json": b"{}",
}

MISSING = ["missing.json", "sub/nope.json", "obj.json/x", "sub", "",
           "nul\x00.json", "café \U0001F600.json"]


def file_records(r):
    yield {"t": "files", "files": {
        name: base64.b64encode(data).decode() for name, data in FILES.items()}}
    readable = sorted(FILES) + MISSING
    for path in readable:
        yield file_call("load_text", path)
        yield file_call("load_json", path)
        yield file_call("load_json", path, strict=False)
        yield file_call("load_object", path)
        yield file_call("read_run_json", path)
        yield file_call("read_run_json", path, on_error="die")
        yield file_call("read_optional_run_json", path)
    for path in sorted(p for p in FILES if p.startswith("traj")) + \
            ["bare.json", "obj.json", "list.json", "missing.json"]:
        yield file_call("load_trajectory", path)
    for path in sorted(p for p in FILES if p.endswith(".jsonl")) + \
            ["obj.json", "missing.json", "latin1.txt", "crlf.txt"]:
        yield file_call("load_jsonl", path)
        yield file_call("load_jsonl", path, unique_key="id")
        yield file_call("load_jsonl", path, unique_key="case_id",
                        required_keys=("case_id", "verdict"))
        yield file_call("load_jsonl", path, required_keys=("verdict",))
    for path in ("summary_ok.json", "summary_bad.json", "summary_none.json",
                 "summary_nostatus.json"):
        yield file_call("quotable_summary", path)
    for path, text in ((None, "to stdout é\n"), ("", "empty path\n"),
                       ("out.txt", "café\nline\r\n"),
                       ("sub/out.txt", "x"), ("nodir/out.txt", "x"),
                       ("sub", "x"), ("out.txt", "\ud800")):
        yield file_call("write_output", path, text=text)


def quotable(path):
    results = _common.read_run_json(path)
    return _common.quotable_summary(results, lambda s: f"status {s!r}")


def file_call(fn, path, **kw):
    """`fn(path, **kw)` in a fresh directory holding FILES. on_error="die"
    stands for passing _common.die."""
    with tempfile.TemporaryDirectory() as tmp:
        cwd = os.getcwd()
        os.chdir(tmp)
        try:
            for name, data in FILES.items():
                os.makedirs(os.path.dirname(name) or ".", exist_ok=True)
                with open(name, "wb") as f:
                    f.write(data)
            args = dict(kw)
            if args.get("on_error") == "die":
                args["on_error"] = _common.die
            if fn == "quotable_summary":
                out = outcome(quotable, path)
            elif fn == "write_output":
                out = outcome(_common.write_output, path, args["text"])
            else:
                out = outcome(getattr(_common, fn), path, **args)
            after = {}
            for name in ("out.txt", "sub/out.txt"):
                if os.path.isfile(name):
                    with open(name, "rb") as f:
                        after[name] = base64.b64encode(f.read()).decode()
        finally:
            os.chdir(cwd)
    kw_enc = {k: enc(list(v) if isinstance(v, tuple) else v)
              for k, v in kw.items()}
    return {"t": "file", "fn": fn, "path": enc(path), "kw": kw_enc,
            "out": out, "after": after}


# --- NFC over every code point --------------------------------------------------

ICU_NEW_DECOMPOSITIONS = [
    # What Bun 1.4.3's ICU (78.1, Unicode 17) decomposes these to; CPython
    # 3.11 knows none of the composites (Unicode 14), so must leave each
    # sequence as it is.
    [0x105d2, 0x307], [0x105da, 0x307], [0x11382, 0x113c9],
    [0x11384, 0x113bb], [0x1138b, 0x113c2], [0x11390, 0x113c9],
    [0x113c2, 0x113c2], [0x113c2, 0x113b8], [0x113c2, 0x113c9],
    [0x1611e, 0x1611e], [0x1611e, 0x16129], [0x1611e, 0x1611f],
    [0x16129, 0x1611f], [0x1611e, 0x16120], [0x1611e, 0x1611e, 0x1611f],
    [0x1611e, 0x16129, 0x1611f], [0x1611e, 0x1611e, 0x16120],
    [0x16d67, 0x16d67], [0x16d63, 0x16d67], [0x16d63, 0x16d67, 0x16d67],
]

PROBES = [
    lambda c: c,
    lambda c: c + "̴",
    lambda c: "ͅ" + c,
    lambda c: "a" + c + "́",
]


def nfc_records(r):
    changes = []
    for cp in range(sys.maxunicode + 1):
        if 0xD800 <= cp <= 0xDFFF:
            continue
        c = chr(cp)
        for i, probe in enumerate(PROBES):
            s = probe(c)
            n = unicodedata.normalize("NFC", s)
            if n != s:
                changes.append([cp, i, n])
    yield {"t": "nfc_all", "probes": len(PROBES), "changes": changes}
    for seq in ICU_NEW_DECOMPOSITIONS:
        s = "".join(map(chr, seq))
        for t in (s, "x" + s + "́", s + "̖́"):
            yield {"t": "nfc_probe", "s": t,
                   "nfc": unicodedata.normalize("NFC", t)}
    marks = "̴ְཱིུ᷎̖́ͅ" \
            "\U0001e08f\U000113ceࢗ᫏\U00016d63\U000105d2̇"
    for _ in range(3000):
        s = "".join(r.choice("aeoAU각가" + marks)
                    if r.random() < 0.8 else chr(r.randint(0x300, 0x1ffff))
                    for _ in range(r.randint(0, 8)))
        s = canon(s.encode("utf-16-le", "surrogatepass")
                  .decode("utf-16-le", "replace"))
        yield {"t": "nfc_probe", "s": s,
               "nfc": unicodedata.normalize("NFC", s)}


# --- _rubric ---------------------------------------------------------------------


def rubric_fronts():
    fronts = []
    with open(os.path.join(ROOT, "examples", "quickstart", "converted.json"),
              encoding="utf-8") as f:
        for rub in json.load(f)["rubrics"]:
            fronts.append(rub["frontmatter"])
    for v in ("v1", "v2", "v3", "v4"):
        path = os.path.join(ROOT, "rubrics", "goal-reached", v,
                            "goal-reached.md")
        with open(path, encoding="utf-8") as f:
            fronts.append(yaml.safe_load(f.read().split("---")[1]))
    return fronts


MUTATIONS = [
    ("rubric_id", [None, 3, "", "Bad_Id", "ok-id", "x-v2", "a--b", "-a",
                   "café", "ok-id\n", "goal-reached"]),
    ("version", [None, 0, 1, 2, -1, True, 1.0, "1", 2 ** 70]),
    ("form", [None, "dag", 1, ["criteria"], "Criteria"]),
    ("nodes", [[], {"a": 1}]),
    ("criteria", [None, [], "x", [{}] * 13, [1, "x", None]]),
    ("self_test", [None, [], {}, {"good": 1, "bad": None},
                   {"good": {"user": "u", "answer": "a", "response": None},
                    "bad": {"user": " ", "answer": 1, "fails": []}},
                   {"good": {"user": "u", "answer": "a", "response": {},
                             "fails": ["x"], "extra": 1},
                    "bad": {"user": "u", "answer": "a", "response": [],
                            "fails": ["c1", "c1", 1, ["c1"], {"x": 1}],
                            "zz": 1, "aa": 2}}]),
]
CRIT_MUTATIONS = [
    ("id", [None, 1, "", "Bad", "ok_id", "c1", "9x", "a\n", "é"]),
    ("question", [None, "", " \t", "Is it?", 3]),
    ("reference_guided", [True, False, "yes", 1, None]),
    ("canary_guard", [True, 0]),
    ("rule", [None, "", "two ids", "grounded-only", 3, "r1", " x",
              "a　", "x\n"]),
    ("extra_key", [1]), ("Zed", [None]),
]


def mutate(r, front):
    front = copy.deepcopy(front)
    for _ in range(r.randint(1, 4)):
        if r.random() < 0.55 and isinstance(front.get("criteria"), list) \
                and front["criteria"]:
            i = r.randrange(len(front["criteria"]))
            crit = front["criteria"][i]
            if not isinstance(crit, dict):
                continue
            key, opts = r.choice(CRIT_MUTATIONS)
            if r.random() < 0.2:
                crit.pop(key, None)
            else:
                crit[key] = r.choice(opts)
            if r.random() < 0.2:
                front["criteria"].append(copy.deepcopy(crit))
        else:
            key, opts = r.choice(MUTATIONS)
            if r.random() < 0.2:
                front.pop(key, None)
            else:
                front[key] = copy.deepcopy(r.choice(opts))
    return front


def rubric_records(r):
    yield public("rubric", _rubric)
    for name in ("RUBRIC_PIN", "RUBRIC_ID_RE", "CRITERION_ID_RE",
                 "CRITERIA_FORM", "MAX_CRITERIA", "CRITERION_KEYS",
                 "RULE_ID_RE", "SELF_TEST_KEYS"):
        yield const("rubric", _rubric, name)
    refs = ["grounded-answer-v1", "x-v01", "x-v", "-v1", "v1", "x-v1\n",
            "x-v١٢", "x-v1-v2", "\U0001F600-v3", "a-v" + "9" * 30,
            "a-v" + "9" * 5000, "x-v²", "", "x-v1 ", "\U0001F600x-v12",
            "decline-v1", "ho-5e1d0c2a"]
    for ref in refs:
        yield call("rubric", "split_pin", ref)
    fronts = rubric_fronts()
    others = [None, [], "x", {}, {"form": "criteria"},
              {"form": "criteria", "criteria": "x"},
              {"form": "criteria", "criteria": [
                  {"id": "a", "rule": "r"}, {"id": "a", "rule": "s"},
                  {"id": 1, "rule": "t"}, "x", {"id": "b", "rule": 2},
                  {"id": "c"}]},
              {"rubric_id": "ho-5e1d0c2a", "version": 1}]
    for front in fronts + others:
        yield call("rubric", "is_criteria_form", front)
        yield call("rubric", "criterion_rules", front)
        yield call("rubric", "rubric_findings", front)
        for stem in ("goal-reached", "grounded-answer", "ho-5e1d0c2a", ""):
            yield call("rubric", "rubric_findings", front, stem)
    for _ in range(2500):
        front = mutate(r, r.choice(fronts))
        stem = r.choice([None, None, front.get("rubric_id"), "other"])
        if stem is not None and not isinstance(stem, str):
            stem = None
        yield call("rubric", "rubric_findings", front, stem)
        if r.random() < 0.3:
            yield call("rubric", "criterion_rules", front)


# --- _history ----------------------------------------------------------------------

OPENAI_BODY = {"model": "m", "messages": "<history>"}


def history_records(r):
    yield public("history", _history)
    for name in ("HISTORY_MARKER", "REQUEST_ID_MARKER", "KEYS",
                 "TEMPLATE_KEYS", "TOOL_KEYS", "TOOLS_MODES", "TEXT_ONLY",
                 "CARRIED", "ENTRY_MARKERS", "PRESETS"):
        yield const("history", _history, name)

    bodies = [OPENAI_BODY, {"messages": []}, {"a": "<history>",
                                               "b": "<history>"},
              {"messages": "x <history>"}, {"m": ["<history>"]},
              {"m": {"n": "<history>"}, "x": "<history> y"}, None, "x",
              "<history>", [], {"history": 1}]
    for body in bodies:
        for declared in (None, {}, {"preset": "openai"}, True, False):
            yield call("history", "marker_problems", body, declared)

    t_user = '{"role": "user", "content": "<text>"}'
    t_asst = '{"role": "assistant", "content": "<text>"}'
    blocks = [
        None, "x", [], {}, {"preset": "openai"}, {"preset": "ag-ui"},
        {"preset": "anthropic"}, {"preset": ["x"]}, {"preset": None},
        {"preset": "openai", "tool": "carried"},
        {"preset": "openai", "tools": "all"},
        {"preset": "openai", "tools": ["carried"]},
        {"preset": "openai", "tools": "carried"},
        {"preset": "ag-ui", "tools": "carried"},
        {"preset": "openai", "tools": None},
        {"preset": "openai", "user": '{"role": "user", "c": "<text>"}'},
        {"tools": "text-only"}, {"user": t_user, "assistant": t_asst},
        {"user": "[1]", "assistant": t_asst},
        {"user": '{"role": ', "assistant": t_asst},
        {"user": '{"role": "user"}', "assistant": t_asst},
        {"user": " ", "assistant": 5},
        {"user": '{"a": NaN, "t": "<text>"}', "assistant": t_asst},
        {"user": t_user, "assistant": t_asst, "tools": "carried"},
        {"user": t_user, "assistant": t_asst, "tool_calls_at": "tool_calls"},
        {"user": t_user, "assistant": t_asst, "tool_calls_at": " ",
         "tool_call": '{"id": "<call id>"}',
         "tool_result": '{"id": "<call id>", "r": "<result>"}',
         "tools": "carried"},
        {"user": t_user, "assistant": t_asst, "tool_calls_at": "calls",
         "tool_call": "{}", "tool_result": "x", "tools": "carried"},
        {"user": '{"role": "user", "content": "<text>", '
                 '"k": "${EVAL_USER_ID}"}', "assistant": t_asst},
        {"user": t_user, "assistant": t_asst, "zeta": 1, "alpha": 2},
        {"preset": "openai", "\U0001F600": 1, "～": 2},
    ]
    sses = [None, {}, {"protocol": "ag-ui"}, {"protocol": "data-path"}]
    for block in blocks:
        for sse in sses:
            for jts in (False, True):
                yield call("history", "check_config", block, block, sse, jts)
        yield call("history", "check_config", block,
                   {"x": ["${A_B}"]}, None, True)

    configs = {}
    for name, block in (("openai", {"preset": "openai"}),
                        ("agui", {"preset": "ag-ui"}),
                        ("openai_c", {"preset": "openai",
                                      "tools": "carried"}),
                        ("agui_c", {"preset": "ag-ui", "tools": "carried"}),
                        ("custom", {"user": '{"meta": {"key": "<message id>"'
                                            '}, "text": "<text>"}',
                                    "assistant": '{"meta": {"key": "<message'
                                                 ' id>"}, "text": "<text>"}'})
                        ):
        config, problems = _history.check_config(block, block, None, True)
        assert not problems, problems
        configs[name] = config
    for config in configs.values():
        yield call("history", "manifest_view", config)
        yield call("history", "manifest_view", dict(config, turn_beside=True))

    templates = [{"t": "said: <text> (<message id>)", "whole": "<text>"},
                 {"args": "<arguments>", "s": "a=<arguments>"},
                 ["<text>", 1, None, {"x": ["<result>"]}], "<text>", 5,
                 None, "<uuid>", "pre <tool name> <call id><call id>",
                 {"k": "<text><text>", "n": "<arguments> <result>"}]
    value_sets = [{"<text>": "<message id> <uuid>", "<message id>": "m1"},
                  {"<arguments>": {"q": 1, "u": "café"}},
                  {"<text>": None, "<result>": [1, 2.0]},
                  {"<uuid>": "u-1", "<text>": 3},
                  {"<tool name>": "t", "<call id>": "c"},
                  {"<arguments>": '{"a": 1}', "<result>": True},
                  {}]
    for tpl in templates:
        for values in value_sets:
            yield call("history", "render", tpl, values)

    for config in configs.values():
        for text in ("hi", "", "café <text>", "\U0001F600"):
            yield call("history", "user_entry", config, text)
        for beside in (True, False, None, 1):
            c = dict(config, turn_beside=beside)
            yield call("history", "history_value", c, [{"a": 1}], {"u": 2})
            yield call("history", "history_value", c, [], "e")

    yield from reply_records(r, configs)

    rep_configs = [configs["custom"], configs["openai"], configs["agui"],
                   configs["agui_c"]]
    yield call("history", "repeated_ids", configs["custom"],
               [{"meta": {"key": "u"}}, {"meta": {"key": "a"}},
                {"meta": {"key": "a"}}, {"meta": {"key": "u"}},
                {"meta": {}}])
    yield call("history", "repeated_ids", configs["openai"],
               [{"role": "user", "content": "x"}] * 2)
    yield call("history", "repeated_ids", configs["agui"],
               [{"id": [1]}, {"id": "a"}])
    yield call("history", "repeated_ids", configs["agui"],
               [{"id": {}}])
    yield call("history", "repeated_ids", {"user": None}, [{"id": "a"}])
    for _ in range(300):
        config = r.choice(rep_configs)
        entries = []
        for _ in range(r.randint(0, 8)):
            v = r.choice(["a", "b", "c", "", None, 1, "\U0001F600", "a"])
            if config is configs["custom"]:
                entries.append(r.choice([{"meta": {"key": v}}, {"meta": 1},
                                         {}, "x"]))
            else:
                entries.append(r.choice([{"id": v, "role": "x"}, {}, 5]))
        yield call("history", "repeated_ids", config, entries)


def stream_body(r):
    """A decoded AG-UI stream as the runner's SSE reader leaves it."""
    items, calls, texts = [], [], []
    mids = ["m1", "m2", "m3", None, 7]
    for _ in range(r.randint(0, 7)):
        k = r.random()
        if k < 0.45:
            text = r.choice(["Hello", "", "café", "two\n\nparas",
                             "\U0001F600", "x"])
            items.append({"type": "text", "id": r.choice(mids), "text": text})
            if text:
                texts.append(text)
        elif k < 0.8:
            cid = r.choice(["c1", "c2", "c3", 4, None, ""])
            items.append({"type": "tool_call", "id": cid,
                          "parent_message_id": r.choice(mids + [None])})
            if r.random() < 0.85:
                calls.append({"id": cid, "name": r.choice(["lookup", None]),
                              "arguments": r.choice(['{"q": 1}', {"q": 1},
                                                     None]),
                              "result": r.choice(["ok", {"r": [1]}, None,
                                                  "", 0])})
        else:
            items.append({"type": "tool_result", "id": r.choice(["c1", "c2"]),
                          "message_id": r.choice(["r1", None, ""])})
    body = {"items": items, "tool_calls": calls}
    if r.random() < 0.1:
        body["tool_calls"] = None
    return body, "\n\n".join(texts)


def reply_records(r, configs):
    fixed_bodies = [
        None, {}, {"items": "x"}, {"items": []},
        {"items": [{"type": "text", "id": "m1", "text": "Hi"}]},
        {"items": [{"type": "tool_call", "id": "c1",
                    "parent_message_id": "m1"},
                   {"type": "tool_result", "id": "c1", "message_id": "r1"},
                   {"type": "text", "id": "m1", "text": "Done"}],
         "tool_calls": [{"id": "c1", "name": "lookup",
                         "arguments": '{"q": 1}', "result": "ok"}]},
        {"items": [{"type": "tool_call", "id": "c1",
                    "parent_message_id": "m1"},
                   {"type": "text", "id": "m1", "text": "Done"}],
         "tool_calls": [{"id": "c1", "name": "lookup", "result": None}]},
        {"items": [{"type": "text", "id": "m1", "text": 5}]},
        {"items": [{"type": "tool_call", "id": [1]}],
         "tool_calls": [{"id": [1]}]},
    ]
    answers = ["Hi", "Done", "", None, 5, "Hello\n\nx"]
    json_calls = [None, (None, "the path is absent"), ([], None),
                  ([{"id": "a", "name": "f", "arguments": {"x": 1},
                     "result": [1]}, {"id": 2, "result": "r"}], None),
                  ([{"id": True, "result": 1}], None),
                  ([{"id": "a", "result": None, "name": "pending"}], None),
                  ([{"name": "x", "result": 1}], None)]
    for name in ("openai", "agui", "openai_c", "agui_c"):
        config = configs[name]
        for body in fixed_bodies:
            for answer in answers:
                for protocol in ("ag-ui", None, "data-path"):
                    yield call("history", "reply_entries", config, body,
                               answer, "the stream ended early" if
                               answer is None else None, protocol)
        for jc in json_calls:
            for answer in ("Hi", ""):
                yield call("history", "reply_entries", config, {}, answer,
                           None, None, jc)
    for _ in range(1500):
        config = configs[r.choice(["agui", "agui_c", "openai_c"])]
        body, joined = stream_body(r)
        answer = joined if r.random() < 0.85 else r.choice(["x", joined + "!"])
        yield call("history", "reply_entries", config, body, answer, None,
                   "ag-ui")


def main():
    a = cli("common", 0)
    out_dir = os.path.dirname(os.path.abspath(a.out))
    r = rng(a.seed, "common")
    n = write(a.out, "gen_common.py", a.seed,
              list(common_records(r)) + list(nfc_records(r)))
    print(f"{a.out}: {n} records")
    for mod, gen in (("rubric", rubric_records), ("history", history_records)):
        path = os.path.join(out_dir, mod + ".jsonl.gz")
        n = write(path, "gen_common.py", a.seed, list(gen(rng(a.seed, mod))))
        print(f"{path}: {n} records")


if __name__ == "__main__":
    assert GOLDEN
    main()
