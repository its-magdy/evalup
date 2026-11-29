#!/usr/bin/env python3
"""Build run_cases.py's plan.json from convert_suite.py's output -- mechanically,
so the model never assembles a plan by hand.

Hand-building the plan is costly: its required keys are spread across
runner-contract.md SS2, and a model assembling it with ad-hoc scripts burns
calls on failed runner starts and re-conversions. Everything the plan needs is
already in convert_suite.py's document or is a fixed function of the mode, so
it is a script's job -- the same reasoning as convert_suite.py and gate.py.

This script SELECTS and ASSEMBLES. It does not lint (validate_cases.py), does
not resolve `${VAR}` refs (the runner does, runner-contract.md SS3 -- so no
secret reaches the plan file), and does not run anything.

Mode -> selection, k, gate (run/SKILL.md SS0, references/run-modes.md):
  smoke       cases with `smoke` in split      k=1 (fixed)   soft
  regression  cases with `full` in split       k=3           hard
  targeted    --tag-filtered `full` (or        k=1           soft
              --split smoke) cases
  holdout     cases with `holdout` in split    k=3           decision
`--k` overrides the default except under smoke, where k is 1 by definition.

Release validation is two plans: a `regression` run, then a `holdout` run.
There is no mode that does both: the runner labels every case with ONE
selecting_split and rejects a case that does not carry it, and the `full` and
`holdout` splits are mutually exclusive. `--mode full` is refused with that
hint (_common.FULL_MODE_REMOVED).

--tag matches a case's `unit`, or its `expect.route` -- never its id, which is
opaque on purpose. --failing-in <run-dir> narrows a targeted selection to the
cases that run scored `fail`, if that run is comparable (same dataset and
harness version); if it is not, the whole tagged set is kept and stderr says so.

--layer X disables every other capability-matrix layer with
`blocked_by: "--layer X"`, so they report `unscorable`, never `pass`. X is a
matrix key, or the runner's name for one: `answer`, `rules` and `judged` all
mean `answer_quality`. `http` and `loops` have no matrix key (every case gets
the first, a collected trace triggers the second), so nothing here switches
them off and neither can be X. A canary that asserts only a disabled layer
rolls up `unscored`; stderr and the summary's `notes` name each one, because
gate.py will report the harness as not verified by it.

manifest_extra is computed: dataset_version, the app's name, repo, git SHA
and clean/dirty, the profile's judge block, and `app.model` from profile.yaml's
`app_model` (#104) -- what judge_run.py's same-family check reads. A
--manifest-extra file merges over it; a key in it the runner does not record
is named on stderr and in `notes` (#111), never dropped silently.

Exit 0 and the plan on stdout, or with -o a one-object summary naming the run
id, the --out directory and the exact runner command. Exit 2 on bad input
({"error": ...} on stdout, like every script here).

Usage:
  make_plan.py <converted.json> --mode smoke --state-dir <app>/.evalup -o plan.json
  make_plan.py <converted.json> --mode targeted --tag billing --state-dir ... \
      -o plan.json
"""
import argparse
import datetime
import difflib
import json
import math
import os
import subprocess
import sys

from _common import (
    FULL_MODE_REMOVED,
    HARNESS_VERSION,
    MATRIX_KEY_OF_LAYER,
    RUN_ID_RE,
    SCORING_VERSION,
    add_version_flag,
    die,
    load_jsonl,
    load_object,
    scoring_comparison,
    write_output,
)
from validate_cases import asserted_layers

# docs/multi-turn.md SS3/SS10: run_cases.py's own default, written into a
# plan that selects a conversation.
MAX_TURNS_DEFAULT = 12

# mode -> (selecting_split, default k, gate)
MODES = {
    "smoke": ("smoke", 1, "soft"),
    "regression": ("full", 3, "hard"),
    "targeted": ("full", 1, "soft"),
    # k=3 (#36): the keep/revert call reads this run's per-case pass^k
    # verdicts, and at k=1 one flaky retry could decide a keep.
    "holdout": ("holdout", 3, "decision"),
}
DEFAULT_LEDGER = "datasets/holdout-looks.jsonl"
DEFAULT_CALIBRATION = "judge/calibration.json"


def is_conversation(case):
    """An `input.turns` case (docs/multi-turn.md SS1)."""
    inp = case.get("input")
    return isinstance(inp, dict) and isinstance(inp.get("turns"), list)


def select(cases, split, tag):
    chosen = [c for c in cases
              if isinstance(c.get("split"), list) and split in c["split"]]
    if tag is not None:
        chosen = [c for c in chosen
                  if c.get("unit") == tag
                  or (c.get("expect") or {}).get("route") == tag]
    return chosen


def failing_ids(run_dir, dataset_version, notes=None):
    """Ids that run scored `fail`, or None when it is not comparable.

    Same rule as the baseline diff (runner-contract.md SS5.6): a different
    dataset or scoring version changes what a verdict means, so "the cases
    that failed last time" is not a set this run can inherit. A run written
    before scoring_version existed is keyed on its release, with a note
    (_common.scoring_key).
    """
    # manifest.yaml is written as JSON (a YAML subset) by the stdlib-only runner.
    manifest = load_object(os.path.join(run_dir, "manifest.yaml"))
    comparable, _, warning = scoring_comparison(
        manifest, {"scoring_version": SCORING_VERSION,
                   "harness_version": HARNESS_VERSION})
    if warning and notes is not None:
        notes.append(f"{run_dir}: {warning}")
    if manifest.get("dataset_version") != dataset_version or not comparable:
        return None
    rows = load_jsonl(os.path.join(run_dir, "verdicts.jsonl"))
    return {row.get("case_id") for row in rows if row.get("verdict") == "fail"}


def git_state(repo, state_dir=None):
    """(sha, "clean"|"dirty") of the app checkout, or (None, "n/a"). The
    manifest records what was evaluated; a repo that is not a git checkout, or
    a machine without git, is a fact to record, not an error.

    evalup's own state is not the app's: a `state_dir` inside the checkout is
    left out of the dirty check, as discover step 5's edit gate leaves it out
    (#101), or every run of an app with an in-tree `.evalup/` reads dirty."""
    def git(*argv):
        return subprocess.run(["git", "-C", repo, *argv], capture_output=True,
                              text=True, timeout=20, check=False)
    try:
        head = git("rev-parse", "HEAD")
        if head.returncode != 0:
            return None, "n/a"
        spec = []
        top = git("rev-parse", "--show-toplevel").stdout.strip()
        if state_dir and top:
            rel = os.path.relpath(os.path.realpath(state_dir),
                                  os.path.realpath(top))
            if rel != "." and rel != ".." \
                    and not rel.startswith(".." + os.sep):
                spec = ["--", ":/",
                        ":(top,exclude)" + rel.replace(os.sep, "/")]
        dirty = git("status", "--porcelain", *spec).stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        return None, "n/a"
    return head.stdout.strip(), "dirty" if dirty else "clean"


# Keys --manifest-extra may not overwrite: the script computes them from the
# checkout and the dataset, and a caller value would pin the run to
# provenance nobody measured.
PROTECTED_EXTRA = ("dataset_version", "app.git_sha", "app.git_tree")


# The manifest_extra keys run_cases.py records in manifest.yaml (#111). Any
# other key is carried in the plan and dropped by the runner, so a typo
# (`prompt_hashes`, a flat `app_model`) would leave the manifest null where
# the caller meant a value: warned, never silent.
RECORDED_EXTRA = ("dataset_version", "app", "prompt_snapshot_hashes", "judge",
                  "rubric_versions", "temperature", "cost_estimate")
# Keys the runner records from somewhere other than manifest_extra.
EXTRA_ELSEWHERE = {
    "environment_kind": "the runner records the adapter's environment.kind",
    "app_model": "the key is app.model: {\"app\": {\"model\": ...}}",
    "model": "the app's model is app.model: {\"app\": {\"model\": ...}}",
    "app.model": "nest it: {\"app\": {\"model\": ...}}",
}
# The `app` keys anything reads; the runner keeps the block whole, so a typo
# here (`modle`) is not dropped but leaves app.model unset all the same.
APP_KEYS = ("name", "repo", "git_sha", "git_tree", "model")


def unrecorded_keys(caller):
    """One note per --manifest-extra key the runner would drop."""
    out = []
    for key in sorted(caller):
        if key in RECORDED_EXTRA:
            continue
        hint = EXTRA_ELSEWHERE.get(key)
        if hint is None:
            close = difflib.get_close_matches(key, RECORDED_EXTRA, n=1)
            hint = f"did you mean {close[0]!r}?" if close else None
        out.append(f"--manifest-extra {key!r} is not a key run_cases.py "
                   "records, so it will not reach manifest.yaml"
                   + (f" ({hint})" if hint else "")
                   + f"; the recorded keys are {', '.join(RECORDED_EXTRA)}")
    app = caller.get("app")
    for key in sorted(app if isinstance(app, dict) else ()):
        if key not in APP_KEYS:
            close = difflib.get_close_matches(key, APP_KEYS, n=1)
            out.append(f"--manifest-extra app.{key} is not a key anything "
                       "reads" + (f" (did you mean app.{close[0]}?)"
                                  if close else "")
                       + f"; the app keys are {', '.join(APP_KEYS)}")
    return out


def app_model(profile):
    """profile.yaml's `app_model` (#104): the model id the app calls, or a
    {role: model id} mapping for an app with several. None when absent or
    malformed -- judge_run.py's same-family check reads a string or a dict of
    strings, and anything else would read as `unknown` anyway."""
    value = (profile or {}).get("app_model")
    if isinstance(value, str):
        return value.strip() or None
    if isinstance(value, dict) and value and all(
            isinstance(k, str) and isinstance(v, str) and v.strip()
            for k, v in value.items()):
        return dict(value)
    return None


def merge_extra(computed, caller, notes):
    """--manifest-extra merged over the computed manifest_extra, one level
    deep, so a caller passing `app: {model: ...}` -- the shape
    runner-contract.md SS2 shows -- keeps the computed `app` block: a
    top-level dict.update would replace it whole and the pinned baseline would
    record no git SHA. Dict values merge key by key (a non-dict over a
    computed dict is an error); anything else replaces; the protected keys
    keep the computed value and say so."""
    merged = dict(computed)
    for key, value in caller.items():
        if isinstance(merged.get(key), dict):
            if not isinstance(value, dict):
                die(f"--manifest-extra: {key!r} must be an object to merge "
                    f"over the computed one, got {type(value).__name__}")
            merged[key] = dict(merged[key], **value)
        else:
            merged[key] = value
    for dotted in PROTECTED_EXTRA:
        head, _, tail = dotted.partition(".")
        if tail:
            supplied = caller.get(head) or {}
            if tail not in supplied:
                continue
            given, kept = supplied[tail], computed[head][tail]
            merged[head][tail] = kept
        else:
            if head not in caller:
                continue
            given, kept = caller[head], computed[head]
            merged[head] = kept
        if given != kept:
            notes.append(f"--manifest-extra {dotted} ({given!r}) ignored: "
                         f"the script computes it ({kept!r})")
    return merged


def retry_schedule(max_attempts, backoff_s):
    """The `execution` keys for --max-attempts / --backoff-s, or {} when
    neither was given. The runner insists on exactly max_attempts-1 waits
    (runner-contract SS2), so one flag implies the other's default and both
    together must agree -- the plan is never hand-edited to fix that."""
    if max_attempts is None and backoff_s is None:
        return {}
    if max_attempts is not None and max_attempts < 1:
        die(f"--max-attempts must be >= 1, got {max_attempts}")
    waits = None
    if backoff_s is not None:
        try:
            waits = [float(x) for x in backoff_s.split(",") if x.strip()]
        except ValueError:
            die(f"--backoff-s must be seconds separated by commas, got "
                f"{backoff_s!r}")
        if any(not math.isfinite(w) or w < 0 for w in waits):
            die(f"--backoff-s waits must be finite and >= 0, got {backoff_s!r}")
        waits = [int(w) if w.is_integer() else w for w in waits]
    if max_attempts is None:
        max_attempts = len(waits) + 1
    if waits is None:
        # The runner's own schedule (1 s, 4 s) continued: 1, 4, 16, ...
        waits = [4 ** i for i in range(max_attempts - 1)]
    if len(waits) != max_attempts - 1:
        die(f"--backoff-s needs exactly max_attempts-1 = {max_attempts - 1} "
            f"wait(s), one per retry; got {len(waits)}: {waits}")
    return {"max_attempts": max_attempts, "backoff_s": waits}


def oos_route(converted, flag):
    if flag is not None:
        return flag or None
    handling = (converted.get("scoring") or {}).get("oos_handling")
    if isinstance(handling, str) and handling.startswith("route:"):
        return handling.split(":", 1)[1].strip() or None
    return None


def main():
    ap = argparse.ArgumentParser(
        description="Build run_cases.py's plan.json from convert_suite.py's "
                    "combined document: select the mode's cases, fill the "
                    "required keys, leave ${VAR} refs unresolved.")
    add_version_flag(ap)
    ap.add_argument("converted", help="convert_suite.py's combined document "
                                      "(its -o file)")
    ap.add_argument("--mode", required=True,
                    help="smoke | regression | targeted | holdout")
    ap.add_argument("--state-dir", required=True,
                    help="the state location (e.g. <app>/.evalup); the run is "
                         "written to <state-dir>/reports/<run-id>")
    ap.add_argument("-o", "--output", help="write the plan here and print a "
                    "summary (default: the plan itself on stdout)")
    ap.add_argument("--run-id", help="default: <mode>-<UTC now>")
    ap.add_argument("--k", type=int, help="repeats per case (not under smoke)")
    ap.add_argument("--tag", help="targeted: the unit / expect.route to select")
    ap.add_argument("--split", choices=("full", "smoke"),
                    help="targeted: the split to filter (default: full)")
    ap.add_argument("--failing-in", metavar="RUN_DIR",
                    help="targeted: only cases that run scored fail")
    ap.add_argument("--layer", help="score only this capability-matrix layer")
    ap.add_argument("--oos-route", help="the app's out-of-scope route name "
                    "(default: profile oos_handling `route:<name>`; '' = none)")
    ap.add_argument("--holdout-ledger", help="relative to --state-dir "
                    f"(default for holdout: {DEFAULT_LEDGER})")
    ap.add_argument("--judge-calibration", help="relative to --state-dir "
                    f"(default: {DEFAULT_CALIBRATION} when that file exists)")
    ap.add_argument("--dataset-version", type=int,
                    help="default: dataset.yaml's dataset_version, else 1")
    ap.add_argument("--timeout-s", type=float, help="per app call")
    ap.add_argument("--max-attempts", type=int, metavar="N",
                    help="execution.max_attempts: tries per app call "
                         "(runner default 3)")
    ap.add_argument("--backoff-s", metavar="S[,S...]",
                    help="execution.backoff_s: one wait per retry, so N-1 "
                         "entries, e.g. 5,30 (runner default 1,4); a "
                         "throttled provider or an app that already retries "
                         "wants longer, fewer waits")
    ap.add_argument("--single-turn", action="store_true",
                    help="leave conversations (input.turns cases) out of the "
                         "selection: optimize's inner loop, which measures "
                         "candidates on single-turn cases unless told "
                         "--include-multi-turn. Refused under --mode holdout, "
                         "the final check that always runs them")
    ap.add_argument("--max-turns", type=int, metavar="N",
                    help="the runner's hard cap on a conversation's turns "
                         "(default 12; a longer input.turns case is "
                         "skipped). Written only when the selection holds a "
                         "conversation")
    ap.add_argument("--insecure-tls", action="store_true",
                    help="set execution.insecure_tls: skip certificate "
                         "verification for a self-signed LOCAL dev host only "
                         "(runner-contract SS2); never for anything real")
    ap.add_argument("--manifest-extra", metavar="FILE", help="a JSON object "
                    "merged over the computed manifest_extra (models, prompt "
                    "hashes, temperature, cost estimate -- what only the "
                    "caller knows); objects merge one level deep, so "
                    "`app.model` keeps the computed `app.git_sha` (and "
                    "overrides the profile's app_model). A key the runner "
                    "does not record is warned about on stderr")
    a = ap.parse_args()

    if a.mode == "full":
        die(FULL_MODE_REMOVED)
    if a.mode not in MODES:
        die(f"--mode must be one of {', '.join(MODES)}, got {a.mode!r}")
    split, k, gate = MODES[a.mode]
    if a.mode == "targeted":
        if not a.tag:
            die("--mode targeted needs --tag <unit or route>: it has no "
                "'everything' form (that is regression)")
        split = a.split or split
    elif a.tag or a.split or a.failing_in:
        die("--tag, --split and --failing-in only narrow --mode targeted")
    retries = retry_schedule(a.max_attempts, a.backoff_s)
    if a.k is not None:
        if a.k < 1:
            die(f"--k must be >= 1, got {a.k}")
        if a.mode == "smoke":
            die("--k does not apply to --mode smoke (k is 1 by definition); "
                "use --mode regression --k N for repeats")
        k = a.k
    if a.run_id and not RUN_ID_RE.fullmatch(a.run_id):
        # #173: kept strict. A custom name would be refused by every reader
        # that parses it, so it is refused here, before a plan exists.
        die(f"--run-id must match <mode>-<YYYYMMDDTHHMMSSZ>, got "
            f"{a.run_id!r}: the id names the run directory, run_cases.py "
            "refuses a plan whose run_id has another shape, and gate.py "
            "--latest and judge_run.py find runs by its mode and timestamp. "
            "Omit --run-id for <mode>-<UTC now>")
    if not os.path.isdir(a.state_dir):
        die(f"bad input: {a.state_dir}: not a directory")
    state_dir = os.path.abspath(a.state_dir)

    converted = load_object(a.converted)
    for key in ("adapter", "capability_matrix", "cases"):
        if key not in converted:
            die(f"bad input: {a.converted}: no {key!r} -- this is not "
                "convert_suite.py's combined document (its -o file)")
    if not isinstance(converted["cases"], list):
        die(f"bad input: {a.converted}: cases must be a list")
    all_cases = [c for c in converted["cases"] if isinstance(c, dict)]

    manifest = converted.get("manifest") or {}
    dataset_version = a.dataset_version
    if dataset_version is None:
        declared = manifest.get("dataset_version", manifest.get("version"))
        dataset_version = declared if isinstance(declared, int) \
            and not isinstance(declared, bool) else 1

    cases = select(all_cases, split, a.tag)
    notes = []
    if a.single_turn:
        # docs/multi-turn.md SS8: a conversation is slower and flakier by
        # construction, so optimize keeps it out of the keep/revert inner
        # loop by default -- and the holdout gate, which decides, always
        # runs it. The blind spot (a prompt change that breaks context
        # handling shows only at that final check) is accepted and stated.
        if a.mode == "holdout":
            die("--single-turn does not apply to --mode holdout: the sealed "
                "final check always runs conversations (docs/multi-turn.md "
                "SS8)")
        dropped = [c for c in cases if is_conversation(c)]
        cases = [c for c in cases if not is_conversation(c)]
        if dropped:
            notes.append(f"--single-turn left out {len(dropped)} "
                         "conversation(s); a candidate selected on this run "
                         "was measured on single-turn cases only")
    if a.failing_in:
        failed = failing_ids(a.failing_in, dataset_version, notes)
        if failed is None:
            notes.append(f"{a.failing_in} is not comparable (dataset or "
                         "scoring version differs): running every tagged case")
        else:
            narrowed = [c for c in cases if c.get("id") in failed]
            if narrowed:
                cases = narrowed
            else:
                notes.append(f"no tagged case failed in {a.failing_in}: "
                             "running every tagged case")
    if not cases:
        have = sorted({s for c in all_cases for s in (c.get("split") or [])
                       if isinstance(s, str)})
        die(f"no case selected: mode {a.mode} reads split {split!r}"
            + (f" and tag {a.tag!r}" if a.tag else "")
            + f"; the suite's splits are {have or 'absent'}")

    matrix = converted["capability_matrix"]
    if a.layer:
        # The runner's row names are accepted for the matrix key that switches
        # them: a user reading `answer` off a report should not have to know
        # the profile spells it `answer_quality`.
        keep = MATRIX_KEY_OF_LAYER.get(a.layer, a.layer)
        if keep is None:
            die(f"--layer {a.layer!r} is not a capability: no matrix key "
                "switches it off (`http` is scored on every case, `loops` "
                "whenever a trace is collected), so it cannot be the one "
                "layer kept")
        if not isinstance(matrix, dict) or keep not in matrix:
            meant = "" if keep == a.layer else f" (the matrix key {keep!r})"
            die(f"--layer {a.layer!r}{meant} is not in the capability matrix: "
                f"{sorted(matrix) if isinstance(matrix, dict) else matrix}")
        matrix = {name: body if name == keep else
                  {"enabled": False, "blocked_by": f"--layer {a.layer}"}
                  for name, body in matrix.items()}
        # A canary verifies the harness through whatever it asserts. One that
        # asserts only layers this flag just disabled rolls up `unscored`:
        # gate.py then reports it NOT VERIFIED, and --require-canaries closes
        # on it. True of the plan, so said here rather than found at the gate.
        live = {name for name, body in matrix.items()
                if not (isinstance(body, dict) and body.get("enabled") is False)}
        unverified = []
        for case in cases:
            expect = case.get("expect")
            # The linter's own notion of "asserts something" (`http` is
            # liveness and counts for nothing there either).
            asserted = asserted_layers(expect) \
                if isinstance(expect, dict) else set()
            if "canary" in case["split"] and isinstance(case.get("id"), str) \
                    and asserted and not asserted & live:
                unverified.append(case["id"])
        unverified.sort()
        if unverified:
            note = ("--layer {} leaves canary {} with no enabled layer: "
                    "unscored on this run, so gate.py will report the harness "
                    "as not verified by {}".format(
                        a.layer, ", ".join(unverified),
                        "it" if len(unverified) == 1 else "them"))
            print(note, file=sys.stderr)
            notes.append(note)

    ledger = a.holdout_ledger
    if ledger is None and split == "holdout":
        ledger = DEFAULT_LEDGER
    calibration = a.judge_calibration
    if calibration is None and os.path.isfile(
            os.path.join(state_dir, DEFAULT_CALIBRATION)):
        calibration = DEFAULT_CALIBRATION

    adapter = converted["adapter"]
    app = (adapter.get("app") or {}) if isinstance(adapter, dict) else {}
    repo = app.get("repo")
    repo_path = repo if isinstance(repo, str) and os.path.isabs(repo) \
        else os.path.normpath(os.path.join(state_dir, repo or "."))
    sha, tree = git_state(repo_path, state_dir)
    profile = converted.get("profile") or {}
    profile_judge = profile.get("judge")
    model = app_model(profile)
    if model is None and profile.get("app_model") is not None:
        notes.append("profile app_model is neither a model id nor a mapping "
                     "of role -> model id: left out of the manifest, so the "
                     "judge's same-family check reads `unknown`")
    extra = {
        "dataset_version": dataset_version,
        "app": dict({"name": app.get("name"), "repo": repo, "git_sha": sha,
                     "git_tree": tree},
                    **({"model": model} if model is not None else {})),
        "judge": profile_judge if isinstance(profile_judge, dict)
        else {"model": None, "status": "uncalibrated"},
    }
    if a.manifest_extra:
        caller = load_object(a.manifest_extra)
        merge_notes = unrecorded_keys(caller)
        extra = merge_extra(extra, caller, merge_notes)
        for note in merge_notes:
            print(note, file=sys.stderr)
        notes.extend(merge_notes)

    stamp = datetime.datetime.now(datetime.timezone.utc)
    run_id = a.run_id or f"{a.mode}-{stamp.strftime('%Y%m%dT%H%M%SZ')}"
    scoring = {"oos_route": oos_route(converted, a.oos_route),
               "id_pattern": (converted.get("scoring") or {}).get(
                   "record_id_pattern")}
    plan = {
        "plan_version": 1, "run_id": run_id, "mode": a.mode, "k": k,
        "gate": gate, "selecting_split": split,
        "paths": {"scripts_dir": os.path.dirname(os.path.abspath(__file__)),
                  "state_dir": state_dir, "holdout_ledger": ledger,
                  "judge_calibration": calibration},
        "adapter": adapter, "capability_matrix": matrix, "cases": cases,
        "scoring": scoring, "manifest_extra": extra,
    }
    execution = {}
    if a.timeout_s is not None:
        execution["timeout_s"] = a.timeout_s
    execution.update(retries)
    if a.insecure_tls:
        execution["insecure_tls"] = True
    # docs/multi-turn.md SS3: the cap on a conversation's turns is the
    # plan's, so the run records the bound it ran under. Only when a
    # selected case is a conversation: a single-turn plan stays exactly
    # what it was.
    if a.max_turns is not None and a.max_turns < 2:
        die(f"--max-turns must be >= 2 (a conversation has at least two "
            f"turns), got {a.max_turns}")
    if any(is_conversation(c) for c in cases):
        execution["max_turns"] = a.max_turns or MAX_TURNS_DEFAULT
    if execution:
        plan["execution"] = execution

    text = json.dumps(plan, indent=2, ensure_ascii=False) + "\n"
    if not a.output:
        write_output(None, text)
        return
    write_output(a.output, text)
    out_dir = os.path.join(state_dir, "reports", run_id)
    runner = os.path.join(plan["paths"]["scripts_dir"], "run_cases.py")
    print(json.dumps({
        "plan": os.path.abspath(a.output), "run_id": run_id, "mode": a.mode,
        "selecting_split": split, "k": k, "gate": gate, "cases": len(cases),
        "out": out_dir, "notes": notes,
        "run": f'python3 "{runner}" --plan "{os.path.abspath(a.output)}" '
               f'--out "{out_dir}"',
    }, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
