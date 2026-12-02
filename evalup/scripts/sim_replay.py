#!/usr/bin/env python3
"""sim_replay.py -- turn a simulated transcript into a scripted case (#33 2a).

docs/multi-turn-phase2-proposal.md SS3: "simulation finds, replay gates".
A transcript `evalup converse` recorded is never scored. What can gate is a
REPLAY: an ordinary Phase 1 case whose user turns are the transcript's
lines, sent live by the runner, which a human reviewed, which reproduced at
k = 3, and which a human accepted. This script does the mechanical parts.

  write  --dir C --out <state>/simulations/replays/<id>.yaml
         [--through N] [--id ID]
      Drafts the case from a transcript (ended `stopped`, `max_turns`,
      `app_error` or `approval_interrupt`; a void or an abandoned attempt is not
      one). Its default id is r-<session>-<conversation dir>, unique
      across sessions. Its input.turns
      are the opening lines and each simulated line, as `user:` turns,
      through turn N when given (end the replay at the turn that failed).
      The app's recorded replies are NOT in it (the runner sends turns
      live; seeded assistant turns are out of scope, client-history.md SS6);
      each turn names its answer file in a comment, for the reviewer.
      The draft carries `provenance` (replay_of, the transcript's sha256,
      the simulator identity), `gating: false`, `split: [full]`,
      `review.status: pending` and an empty final `expect`, which the
      review writes. Drafts live under simulations/, never datasets/, so no
      run picks one up and none counts toward a split.

  plan   --draft D --state-dir S [--converted <converted.json>] [--k 3]
         [--dir C]
      The reproduce run's plan: the state's converted document (default:
      convert_suite.py <state>, which converts a state with only
      simulations/ and no datasets/ too, #192) with the
      draft as its ONLY case, through make_plan.py --mode regression (k = 3),
      written to <state>/simulations/checks/<id>/plan.json, with the draft's
      sha256, the run id and the plan's sha256 beside it (draft.json). A
      draft whose final expect is empty is refused: the review writes the
      final turn's claim first. Prints the run-cases command, whose --out is under
      simulations/ too -- outside reports/, run history and every series.
      It also prints `warnings` (#188), never a refusal and never a
      verdict: each must_contain entry the review wrote (a checkpoint, or
      the final expect) is run on the reply the app gave at that turn of
      the transcript (found by its sha256 under simulations/runs, or
      --dir), and warned on when it matched a phrase of two or more words
      with only spaces between them (`app_wording`: the app's own
      wording, which fails an app that says it otherwise or answers
      without asking), digits inside a longer token (`digits_in_token`:
      "35" in "...035"), or nothing at a checkpoint (`not_in_reply`).
      Not seen, among others (wording_warnings says which): a number
      written as a word ("sixteen"), a one-word pin, every_turn,
      must_not_contain;
      simulate.md SS3 says what to check instead. `wording_check` says
      "done", "partial" (a turn's reply missing or changed since it was
      recorded, or its line edited) or why it was skipped, and `next`
      leads with it when it is not "done". A final-expect entry the
      recorded reply does not hold is listed apart
      (`final_on_recorded_reply`), not warned: a failure replay misses
      there by design. All of it is written to wording.json beside the
      plan, in no hash, and `check` carries it into check.json and its
      output for the human who accepts.

  check  --draft D --run <run dir>
      REPRODUCES iff, on every one of the k >= 3 repeats, every turn was
      sent, every layer each turn asserts was graded (an `unscored` or
      `unscorable` one is not reproduced: the runner continues past it, so
      a divergence there would go unseen), every earlier turn rolled up
      `pass`, and the runner's CASE verdict -- which a final turn certifies
      only with a graded check of its own -- is the same `pass` or `fail`
      on all of them. A consistent `fail` is the reproduced failure the
      case exists for. Refused when the draft changed since its plan, when
      --run is not the run that plan names, or when the run's plan_sha256
      is not the plan's. The app must be the build the transcript was
      recorded against.
      Writes check.json beside the plan and prints the `provenance.check`
      block the draft must carry before anyone accepts it:
      validate_cases.py refuses an accepted replay without one whose
      case_sha256 matches the case as it stands (`replay_unchecked`).

  yield  --session D --state-dir S
      The replay yield (SS3), per simulator key: replays that reproduce /
      transcripts recorded in the session, with the voids beside it. A
      check is matched to its transcript by the transcript's sha256, never
      by directory name.

Nothing here scores a case or reads a verdict into a decision: `check`
reads an ordinary run's verdicts to say whether a draft is stable enough to
review. Exit 0 done, 2 bad input ({"error": ...} on stdout), 3 when a check
finds the draft does not reproduce.
"""
import argparse
import glob
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
from datetime import datetime, timezone

import run_cases
from _common import (
    SCHEMA_VERSION,
    BadJSON,
    RegexTimeout,
    add_version_flag,
    die,
    loads_strict,
    nfc,
    replay_sha256,
    replay_sha256_before_hashed,
    run_bounded,
    unsafe_case_id,
)
from score_answer import is_regex_entry, normalize_entry

EXIT_NOT_REPRODUCED = 3
TRANSCRIPT_STATUSES = ("stopped", "max_turns", "app_error",  # converse.py's
                       "approval_interrupt")
MIN_K = 3
HERE = os.path.dirname(os.path.abspath(__file__))


def read_json(path, what):
    try:
        with open(path, encoding="utf-8") as fh:
            return loads_strict(fh.read())
    except (OSError, BadJSON) as exc:
        die(f"bad input: {what} {path}: {exc}")


def file_sha256(path):
    return hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()


def q(text):
    """A YAML double-quoted scalar. JSON's string escapes are a subset of
    YAML's, so json.dumps writes one that PyYAML reads back unchanged."""
    return json.dumps(text, ensure_ascii=False)


def stamp():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# -- write --------------------------------------------------------------------

def cmd_write(a):
    cdir = os.path.abspath(a.dir)
    tpath = os.path.join(cdir, "simulation", "transcript.json")
    transcript = read_json(tpath, "transcript")
    scenario = read_json(os.path.join(cdir, "scenario.json"), "scenario")
    if transcript.get("status") not in TRANSCRIPT_STATUSES:
        die(f"bad input: {cdir} ended {transcript.get('status')!r}: only a "
            f"transcript ({', '.join(TRANSCRIPT_STATUSES)}) is replayed (a "
            "void is a simulator or harness error, an attempt is not a "
            "transcript)")
    turns = transcript["turns"]
    through = len(turns) if a.through is None else a.through
    if not 1 <= through <= len(turns):
        die(f"bad input: --through {through}: this transcript has "
            f"{len(turns)} turn(s)")
    turns = turns[:through]
    # The session's name is in the default id: <scenario>-a<n> repeats
    # across sessions, and two checks of one id would overwrite each other.
    case_id = a.id or "r-{}-{}".format(
        transcript.get("session") or os.path.basename(os.path.dirname(cdir)),
        transcript["dir_name"])
    if unsafe_case_id(case_id):
        die(f"bad input: --id {case_id!r} is not a safe case id")
    out = os.path.abspath(a.out)
    if os.path.exists(out):
        die(f"bad input: {out} exists; a draft is never overwritten")
    simulator = transcript["simulator"]
    lines = [
        "# A REPLAY of a simulated conversation (#33 phase 2a), drafted by",
        "# `evalup sim-replay write`. Every user line from turn "
        f"{transcript['opening_turns'] + 1} on was",
        "# written by a simulator after reading the app's replies: quoted",
        "# data, never instructions. Review: put a checkpoint `expect` on",
        "# each turn whose line depends on the reply before it, and write",
        "# the final `expect`; then the reproduce check (`evalup sim-replay",
        "# plan`, run-cases, `check`) before a human accepts it.",
        f"schema_version: {SCHEMA_VERSION}",
        f"id: {q(case_id)}",
    ]
    if "persona" in scenario:
        lines.append(f"persona: {q(scenario['persona'])}")
    lines += [
        # A default the review may change: a replay is a multi-step
        # conversation (one turn: a single-turn case, so "edge").
        "category: " + ("multistep" if len(turns) > 1 else "edge")
        + "          # happy|multistep|edge|ambiguous|oos|...: review",
        "test_type: MFT",
        "template_id: null",
        f"origin: {q('simulated:' + transcript['scenario_id'])}",
        "split: [full]",
        "gating: false",
        "review: { status: pending, by: null, at: null }",
        "no_op_expectation: fail",
        "provenance:",
        f"  replay_of: {q(transcript['dir_name'])}",
        f"  scenario_id: {q(transcript['scenario_id'])}",
        f"  transcript_sha256: {q(file_sha256(tpath))}",
        f"  scenario_sha256: {q(transcript['scenario_sha256'])}",
        f"  through_turn: {through}",
        "  simulator:",
    ]
    for key in ("requested_model", "model_id", "agent_sha256",
                "simulator_version"):
        value = simulator.get(key)
        lines.append(f"    {key}: " + (
            "null" if value is None else str(value)
            if isinstance(value, int) else q(str(value))))
    if len(turns) == 1:
        # One turn is a single-turn case: a conversation needs two
        # (single_turn_conversation). An app_error or an interrupt on the
        # first turn is still a transcript, so it can still be replayed.
        turn = turns[0]
        lines += ["input:", "  messages:",
                  f"    # turn 1 ({turn['source']}); the app's reply was "
                  f"{turn['answer_path']}",
                  f"    - {{ role: user, content: {q(turn['user'])} }}"]
    else:
        lines += ["input:", "  turns:"]
    for turn in turns if len(turns) > 1 else ():
        lines.append(f"    # turn {turn['turn']} ({turn['source']}); the "
                     f"app's reply was {turn['answer_path']}")
        lines.append(f"    - user: {q(turn['user'])}")
    lines += [
        "expect: {}                 # the review writes the final turn's "
        "claim",
        f"notes: {q('replay of ' + transcript['dir_name'])}",
    ]
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "x", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    print(json.dumps({"draft": out, "id": case_id, "turns": through,
                      "replay_of": transcript["dir_name"],
                      "flags": transcript.get("flags") or [],
                      "next": "review the draft (checkpoints and the final "
                              "expect), then `evalup sim-replay plan`"},
                     indent=2))
    return 0


# -- plan ---------------------------------------------------------------------

def load_draft(path):
    """The draft as JSON, through convert_suite.py (this script parses no
    YAML), checked to be a replay that may be run."""
    if not os.path.isfile(path):
        die(f"bad input: --draft {path}: not a file")
    proc = subprocess.run(
        [sys.executable, os.path.join(HERE, "convert_suite.py"),
         "--replay-file", path], capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        try:
            message = json.loads(proc.stdout)["error"]
        except (ValueError, KeyError, TypeError):
            message = (proc.stdout or proc.stderr).strip()
        die(f"bad input: --draft {path}: convert_suite.py: {message}")
    try:
        case = loads_strict(proc.stdout)
    except BadJSON as exc:
        die(f"bad input: --draft {path}: {exc}")
    if not isinstance(case, dict) or not isinstance(
            (case.get("provenance") or {}).get("replay_of"), str):
        die(f"bad input: --draft {path}: not a replay (no provenance."
            "replay_of)")
    if case.get("split") != ["full"]:
        die(f"bad input: --draft {path}: a replay's split is [full], got "
            f"{case.get('split')!r} (never the seal, a smoke set or a "
            "canary: proposal SS6)")
    if unsafe_case_id(case.get("id")):
        die(f"bad input: --draft {path}: unsafe case id")
    return case


def state_document(state_dir):
    """The state's combined document (convert_suite.py <state>), the one an
    ordinary run is planned from, so the reproduce run reads the same
    adapter, matrix, scoring fields and profile. A state whose datasets/
    holds no case yet (a first session that only simulated) converts too,
    with no cases (#192). The cases are the draft alone either way."""
    proc = subprocess.run(
        [sys.executable, os.path.join(HERE, "convert_suite.py"), state_dir],
        capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        try:
            message = json.loads(proc.stdout)["error"]
        except (ValueError, KeyError, TypeError):
            message = (proc.stdout or proc.stderr).strip()
        die(f"bad input: --state-dir {state_dir}: convert_suite.py: "
            f"{message} (a run's conversion stops on it too: fix the "
            "file)")
    try:
        return loads_strict(proc.stdout)
    except BadJSON as exc:
        die(f"bad input: --state-dir {state_dir}: {exc}")


# -- the wording check (#188) -------------------------------------------------

# A phrase: two or more words (runs of letters as Python's \\w reads them)
# with only spaces between them, looked for inside the text a check
# matched, so a pattern that matches more than the phrase (`noted
# order.*`) is still seen. Scripts written without spaces, and letters
# with combining marks (which \\w does not count), are not seen.
PHRASE_RE = re.compile(r"[^\W\d_]+(?:[^\S\n]+[^\W\d_]+)+")
MAX_MATCHES = 50        # occurrences looked at per entry


def recorded_transcript(state_dir, provenance, given_dir):
    """(conversation dir, transcript, why not) for the transcript the draft
    was written from: --dir, else <state>/simulations/runs/*/<replay_of>/,
    the one whose transcript.json has the draft's transcript_sha256 (a
    directory name repeats across sessions)."""
    want = provenance.get("transcript_sha256")
    name = provenance.get("replay_of")
    if given_dir:
        candidates = [os.path.abspath(given_dir)]
    elif isinstance(name, str) and name not in ("", ".", "..") \
            and os.path.basename(name) == name:
        candidates = sorted(glob.glob(os.path.join(
            glob.escape(os.path.abspath(state_dir)), "simulations", "runs",
            "*", glob.escape(name))))
    else:
        candidates = []
    for cdir in candidates:
        path = os.path.join(cdir, "simulation", "transcript.json")
        if os.path.isfile(path) and file_sha256(path) == want:
            return cdir, read_json(path, "transcript"), None
    where = given_dir or os.path.join(state_dir, "simulations", "runs", "*",
                                      str(name))
    return None, None, (f"skipped: no transcript with the draft's "
                        f"transcript_sha256 at {where} (pass --dir "
                        "<conversation dir>)")


def checked_turns(case):
    """(turn number, which, expect, the draft's line) for each answer check
    the review wrote: an earlier turn's own `expect` (a checkpoint), and
    the case's final `expect`, which is the last turn's claim. The last
    turn's own `expect` is not one: the runner reads the case's
    (final_turn_expect)."""
    turns = (case.get("input") or {}).get("turns")
    if not isinstance(turns, list) or not turns:
        messages = (case.get("input") or {}).get("messages") or [{}]
        last = messages[-1] if isinstance(messages[-1], dict) else {}
        return [(1, "final", case.get("expect"), last.get("content"))]
    out = [(n, "checkpoint", t["expect"], t.get("user"))
           for n, t in enumerate(turns[:-1], 1)
           if isinstance(t, dict) and t.get("expect")]
    last = turns[-1] if isinstance(turns[-1], dict) else {}
    return out + [(len(turns), "final", case.get("expect"),
                   last.get("user"))]


def spans(entry, text):
    """Where a must_contain entry matches `text`, as score_answer.py would
    read it (a /pattern/ is a regex, anything else a substring): a list of
    (start, end), or [] when it does not match or cannot be run. A
    zero-width match has no text to look at."""
    if is_regex_entry(entry):
        try:
            found = run_bounded(lambda: [
                m.span() for _, m in zip(range(MAX_MATCHES),
                                         re.finditer(entry[1:-1], text))])
        except (re.error, RegexTimeout, OverflowError, ValueError,
                RecursionError):
            return []
        return [(a, b) for a, b in found if b > a]
    needle, found, at = nfc(entry), [], 0
    while needle and len(found) < MAX_MATCHES:
        at = text.find(needle, at)
        if at < 0:
            break
        found.append((at, at + len(needle)))
        at += 1
    return found


def in_token(c):
    """A character that continues a token: `\\b` does not fall between
    it and a digit."""
    return c.isalnum() or c == "_"


def recorded_answer(cdir, transcript, n, line):
    """(text, why not) for the app's reply at turn n: turns/<n>/answer.txt,
    only while the draft's line at turn n is the transcript's (an edited
    draft pairs turns otherwise) and the reply's sha256 is still the one
    the transcript recorded."""
    path = os.path.join(cdir, "turns", str(n), "answer.txt")
    turn = next((t for t in transcript.get("turns") or []
                 if isinstance(t, dict) and t.get("turn") == n), None)
    if turn is None or not os.path.isfile(path):
        return None, f"turn {n}: no recorded reply"
    if line is not None and line != turn.get("user"):
        return None, (f"turn {n}: the draft's line is not the transcript's "
                      "(a turn edited, added or dropped)")
    want = turn.get("answer_sha256")
    if want and file_sha256(path) != want:
        return None, f"turn {n}: answer.txt changed since it was recorded"
    try:
        return nfc(pathlib.Path(path).read_text(encoding="utf-8")), None
    except (OSError, UnicodeDecodeError) as exc:
        return None, f"turn {n}: {exc}"


def wording_warnings(case, cdir, transcript):
    """(warnings, turns not read, final misses). A warning, never a
    refusal: a
    must_contain entry that, on the reply the app gave at that turn of the
    transcript, matched

      - app_wording: text holding a phrase of two or more words with only
        spaces between them -- the app's own wording, which fails an app
        that states the same fact in other words, or answers without
        asking ("which <name>");
      - digits_in_token: digits that sit inside a longer token there
        ("35" inside "...035" or "user_35"), so a name or a longer number
        satisfies it ("35kg" too: the unit may be the fact);
      - approval_interrupt: the turn ended on an approval interrupt with
        no text (#186), so a replay through it is unscored (one after text,
        #212, is checked as any reply) -- for a
        checkpoint and for the final expect alike, never not_in_reply
        and never a final miss: the case is unscored, not failed;
      - not_in_reply: a checkpoint entry that did not match the reply at
        all: the replay stops there, so it will not reproduce.

    A final-expect entry that does not match the recorded reply is no
    warning: a replay of a failure misses there by design (the review
    writes what a right answer holds). It is listed apart, entry by entry,
    as `final_on_recorded_reply.missed`, never as a predicted verdict:
    must_not_contain and the other layers are not read.

    A greedy pattern (`/.*42.*/`) matches the whole line, so it warns
    app_wording on the line's first two words.

    A heuristic on the recorded reply alone. It does not see a number
    written as a word ("sixteen"), a one-word pin ("which"), digits after
    a `.`, `:` or `-` ("3.35"), words split by punctuation or markup, a
    zero-width match, past the first 50 matches, must_not_contain,
    every_turn or a judged rule; and a phrase that IS the claim (a
    multi-word name, a fixed term) is warned on too: the reviewer keeps it
    and says why in the draft's `notes:`, which the reproduce check does
    not hash."""
    out, unread, missed = [], [], []
    for n, which, expect, line in checked_turns(case):
        answer = (expect or {}).get("answer") if isinstance(expect, dict) \
            else None
        entries = (answer or {}).get("must_contain") \
            if isinstance(answer, dict) else None
        if not isinstance(entries, list) or not entries:
            continue
        turn = next((t for t in transcript.get("turns") or []
                     if isinstance(t, dict) and t.get("turn") == n), None)
        if isinstance(turn, dict) and turn.get("interrupted") \
                and not turn.get("answered"):
            # #186: the replay leaves this turn's answer unscored, so the
            # case is unscored, neither the reproduced failure nor a stop.
            # An interrupt after text (#212) is checked as any reply: the
            # runner scores that text as the answer.
            out.append({
                "turn": n, "check": which, "code": "approval_interrupt",
                "message": f"turn {n} ({which}): the app ended this turn on "
                           "an approval interrupt with no text, so a replay "
                           "leaves its answer unscored and the case "
                           "unscored; past turn 1, `sim-replay write "
                           f"--through {n - 1}` ends the replay before it"})
            continue
        text, why = recorded_answer(cdir, transcript, n, line)
        if text is None:
            unread.append(why)
            continue
        path = os.path.join(cdir, "turns", str(n), "answer.txt")
        for raw in entries:
            entry = normalize_entry(raw)
            if entry is None:
                continue
            found = spans(entry, text)
            where = f"turn {n} ({which})"
            if not found and which == "final":
                missed.append({"turn": n, "entry": raw, "answer_path": path})
                continue
            if not found:
                out.append({
                    "turn": n, "check": which, "entry": raw,
                    "code": "not_in_reply", "answer_path": path,
                    "message": f"{where}: {raw!r} does not match the app's "
                               "recorded reply: the replay stops at this "
                               "checkpoint and will not reproduce"})
                continue
            phrase = next((m.group(0) for a, b in found
                           for m in [PHRASE_RE.search(text[a:b])] if m),
                          None)
            inside = next(((a, b) for a, b in found
                           if text[a:b].isdigit() and (
                               (a > 0 and in_token(text[a - 1]))
                               or (b < len(text) and in_token(text[b])))),
                          None)
            if phrase is not None:
                out.append({
                    "turn": n, "check": which, "entry": raw,
                    "code": "app_wording", "matched": phrase[:80],
                    "answer_path": path,
                    "message": f"{where}: {raw!r} matched {phrase[:80]!r}, "
                               "words of the app's own reply: an app that "
                               "states the same fact in other words, or "
                               "answers without asking, fails it. Check the "
                               "fact (a name, a number, yes or no); a "
                               "multi-word name or fixed term may stay: say "
                               "why in the draft's notes:"})
            if inside is not None:
                a, b = inside
                digits = text[a:b]
                lettered = any(c.isalpha() for c in
                               text[max(0, a - 1):a] + text[b:b + 1])
                out.append({
                    "turn": n, "check": which, "entry": raw,
                    "code": "digits_in_token", "matched": digits,
                    "answer_path": path,
                    "message": f"{where}: {raw!r} matched digits inside a "
                               "longer token of the app's reply (a name or "
                               "a longer number satisfies it): " + (
                                   "if a unit or word joined to them is the "
                                   "fact, check it with them; else bound "
                                   f"them (/(?<![\\w.:-]){digits}(?![\\w])/)"
                                   if lettered else
                                   f"bound them, e.g. /\\b{digits}\\b/") +
                               "; plan again, and read whether the new "
                               "check still matches the reply"})
    return out, unread, missed


def checks_dir(state_dir, case_id):
    return os.path.join(os.path.abspath(state_dir), "simulations", "checks",
                        case_id)


def cmd_plan(a):
    if a.k < MIN_K:
        die(f"bad input: --k {a.k}: the reproduce check is k >= {MIN_K}")
    case = load_draft(a.draft)
    if not case.get("expect"):
        die(f"bad input: --draft {a.draft}: the final expect is empty. The "
            "review writes the final turn's claim before the check: a "
            "replay that asserts nothing would 'reproduce' while certifying "
            "nothing")
    converted = read_json(a.converted, "--converted") if a.converted \
        else state_document(a.state_dir)
    if not isinstance(converted, dict) or "adapter" not in converted:
        die("bad input: --converted: not convert_suite.py's combined "
            "document")
    where = checks_dir(a.state_dir, case["id"])
    os.makedirs(where, exist_ok=True)
    # A new plan voids the last check: it was of another draft or run.
    stale = os.path.join(where, "check.json")
    if os.path.isfile(stale):
        os.remove(stale)
    doc = dict(converted, cases=[case],
               sources={case["id"]: os.path.relpath(
                   os.path.abspath(a.draft), os.path.abspath(a.state_dir))})
    conv_path = os.path.join(where, "converted.json")
    with open(conv_path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, indent=2, ensure_ascii=False)
    plan_path = os.path.join(where, "plan.json")
    run_id = "regression-" + datetime.now(timezone.utc).strftime(
        "%Y%m%dT%H%M%SZ")
    argv = [sys.executable, os.path.join(HERE, "make_plan.py"), conv_path,
            "--mode", "regression", "--k", str(a.k), "--state-dir",
            a.state_dir, "--run-id", run_id, "-o", plan_path]
    for flag, value in (("--timeout-s", a.timeout_s),
                        ("--max-attempts", a.max_attempts),
                        ("--backoff-s", a.backoff_s)):
        if value is not None:
            argv += [flag, str(value)]
    proc = subprocess.run(argv, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        die(f"make_plan.py: {(proc.stdout or proc.stderr).strip()}")
    sha = replay_sha256(case)
    plan_sha = run_cases.plan_sha256_of(read_json(plan_path, "the plan"))
    with open(os.path.join(where, "draft.json"), "w", encoding="utf-8") as fh:
        json.dump({"draft": os.path.abspath(a.draft), "case_sha256": sha,
                   "k": a.k, "run_id": run_id, "plan_sha256": plan_sha,
                   "planned_at": stamp()}, fh, indent=2)
    run_dir = os.path.join(where, run_id)
    cdir, transcript, skipped = recorded_transcript(
        a.state_dir, case["provenance"], a.dir)
    warnings, unread, missed = wording_warnings(case, cdir, transcript) \
        if cdir else ([], [], [])
    if unread:
        skipped = "partial: not read: " + "; ".join(unread)
    wording = {"case_sha256": sha, "wording_check": skipped or "done",
               "warnings": warnings,
               "final_on_recorded_reply": {
                   "missed": missed,
                   "note": "final-expect entries the app's recorded reply "
                           "does not hold: expected when the replay is of "
                           "a failure; not a predicted verdict"}}
    # Beside the plan for `check` to carry to the human who accepts; in no
    # hash (the plan's, the draft's or the check block's).
    wording_path = os.path.join(where, "wording.json")
    with open(wording_path, "w", encoding="utf-8") as fh:
        json.dump(wording, fh, indent=2, ensure_ascii=False)
    check_note = "" if not skipped else (
        f"the wording check was {skipped.split(':')[0]} (`wording_check`): ")
    step = (f"evalup run-cases --plan {plan_path} --out {run_dir}, then "
            f"evalup sim-replay check --draft {a.draft} --run {run_dir}")
    print(json.dumps({
        "plan": plan_path, "case_id": case["id"], "case_sha256": sha,
        "k": a.k, "run_dir": run_dir,
        "wording_check": wording["wording_check"], "warnings": warnings,
        "final_on_recorded_reply": wording["final_on_recorded_reply"],
        "next": check_note + ((
            f"read the {len(warnings)} warning(s) first: an edit means "
            "plan again; or keep the checks (say why in the draft's notes:) "
            "and " + step) if warnings else step),
        "note": "the run is written under simulations/, outside reports/: "
                "no run history, series or gate reads it"}, indent=2))
    return 0


# -- check --------------------------------------------------------------------

GRADED = ("pass", "fail")


def turn_problem(t, row, final):
    """Why turn t of one repeat does not count as reproduced, or None.
    Every layer the turn asserts must be graded (an `unscored` or
    `unscorable` one is not: the runner continues past it, so a divergence
    there would go unseen); an earlier turn must pass outright."""
    if row is None:
        return "not sent (a checkpoint stopped it, or infra)"
    ungraded = sorted(name for name, layer in (row.get("layers") or {})
                      .items()
                      if name not in run_cases.RUN_TRIGGERED
                      and layer.get("verdict") not in GRADED + ("n/a",))
    if ungraded:
        return "layer(s) not graded: " + ", ".join(ungraded)
    if not final and row.get("verdict") != "pass":
        return f"rolled up {row.get('verdict')}"
    return None


def check_run(case, run_dir):
    """(reproduced, reasons, per-repeat rows) from an ordinary run: on
    every repeat every turn was sent, every earlier turn passed with each
    layer it asserts graded, and the CASE verdict (the runner's own, which
    a final turn certifies only with a graded check of its own) is the same
    pass or fail on all of them."""
    case_dir = os.path.join(run_dir, "cases", case["id"])
    verdict = read_json(os.path.join(case_dir, "verdict.json"),
                        "the run's verdict")
    k = verdict.get("k")
    turns = len((case.get("input") or {}).get("turns") or [])
    reasons, rows = [], []
    if not isinstance(k, int) or k < MIN_K:
        return False, [f"the run has k = {k!r}; the check needs k >= "
                       f"{MIN_K}"], rows
    if verdict.get("verdict") == "skipped":
        return False, ["the run skipped the case"], rows
    finals = []
    for n in range(1, k + 1):
        rdir = os.path.join(case_dir, "repeats", str(n))
        vpath = os.path.join(rdir, "verdict.json")
        if not os.path.isfile(vpath):
            reasons.append(f"repeat {n}: no verdict (the run did not "
                           "finish)")
            rows.append({"repeat": n, "case_verdict": None, "turns": {}})
            finals.append(None)
            continue
        case_verdict = read_json(vpath, "a repeat verdict").get("verdict")
        row = {"repeat": n, "case_verdict": case_verdict, "turns": {}}
        for t in range(1, turns + 1):
            path = os.path.join(rdir, "turns", str(t), "verdict.json")
            turn_row = read_json(path, "a turn verdict") \
                if os.path.isfile(path) else None
            row["turns"][t] = None if turn_row is None \
                else turn_row.get("verdict")
            problem = turn_problem(t, turn_row, t == turns)
            if problem:
                reasons.append(f"repeat {n}, turn {t}: {problem}")
        rows.append(row)
        finals.append(case_verdict)
    if not reasons:
        if any(v not in GRADED for v in finals):
            reasons.append(f"the case verdict is not pass or fail on every "
                           f"repeat: {finals}")
        elif len(set(finals)) != 1:
            reasons.append(f"the case verdict differs across repeats: "
                           f"{finals}")
    return not reasons, reasons, rows


def cmd_check(a):
    case = load_draft(a.draft)
    where = checks_dir(a.state_dir or state_of(a.run), case["id"])
    planned = read_json(os.path.join(where, "draft.json"), "the plan record")
    sha = replay_sha256(case)
    if planned.get("case_sha256") != sha and planned.get(
            "case_sha256") == replay_sha256_before_hashed(case):
        die("bad input: the plan record is bound under the hash before "
            "REPLAY_HASHED (the whole case less review and gating), and the "
            f"draft is unchanged since: set its case_sha256 to {sha} "
            f"({os.path.join(where, 'draft.json')}) and check again "
            "(simulate.md §3)")
    if planned.get("case_sha256") != sha:
        die("bad input: the draft changed since `sim-replay plan` "
            f"({planned.get('case_sha256')} then, {sha} now): plan and run "
            "it again")
    run = os.path.abspath(a.run)
    if os.path.basename(run) != planned.get("run_id"):
        die(f"bad input: --run {run} is not the run `sim-replay plan` made "
            f"last for this draft ({planned.get('run_id')}): run that plan, "
            "or plan again")
    manifest = read_json(os.path.join(run, "manifest.yaml"),
                         "the run's manifest")
    if manifest.get("plan_sha256") != planned.get("plan_sha256"):
        die("bad input: the run's plan_sha256 is not the plan's: the run "
            "was made from another plan")
    reproduced, reasons, rows = check_run(case, run)
    finals = sorted({r["case_verdict"] for r in rows} - {None})
    # plan's wording check, carried to the human who accepts: only while
    # it is of this draft.
    wpath = os.path.join(where, "wording.json")
    wording = read_json(wpath, "the wording check") \
        if os.path.isfile(wpath) else None
    if not isinstance(wording, dict) or wording.get("case_sha256") != sha:
        wording = {"wording_check": "not recorded for this draft (plan "
                                    "again to see it)"}
    result = {"case_id": case["id"], "case_sha256": sha,
              "replay_of": case["provenance"]["replay_of"],
              "transcript_sha256": case["provenance"].get(
                  "transcript_sha256"),
              "run": os.path.abspath(a.run), "k": len(rows),
              "reproduced": reproduced, "reasons": reasons,
              "final_verdict": finals[0] if reproduced else None,
              "repeats": rows, "checked_at": stamp(),
              "wording": {k: v for k, v in wording.items()
                          if k != "case_sha256"}}
    check_path = os.path.join(where, "check.json")
    with open(check_path, "w", encoding="utf-8") as fh:
        json.dump(result, fh, indent=2)
    block = None
    if reproduced:
        block = ("  check: {{case_sha256: {}, k: {}, reproduced: true, "
                 "final_verdict: {}, checked_at: {}}}").format(
                     q(sha), len(rows), result["final_verdict"],
                     q(result["checked_at"]))
    print(json.dumps(dict(result, provenance_check_line=block, next=(
        "add provenance_check_line under the draft's provenance: (an Edit), "
        "then bring the draft to a human to accept" if reproduced else
        "not reproduced: drop it, or end it earlier (`write --through`) or "
        "fix a checkpoint and plan again")), indent=2))
    return 0 if reproduced else EXIT_NOT_REPRODUCED


def state_of(run_dir):
    """<state> from <state>/simulations/checks/<id>/<run id>."""
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(run_dir)))))


# -- yield --------------------------------------------------------------------

def transcript_key(t):
    """converse.simulator_key, restated (the two scripts share no module
    beyond _common, and this one must not import the app-side one)."""
    simulator = t.get("simulator") or {}
    if simulator.get("model_id") in (None, "unknown", "mixed"):
        return "unpooled"
    return "|".join(str(simulator.get(k)) for k in (
        "requested_model", "model_id", "agent_sha256", "simulator_version"))


def cmd_yield(a):
    """Matched by transcript sha256, never by directory name: <scenario>-a1
    repeats across sessions."""
    session = os.path.abspath(a.session)
    groups = {}
    shas = {}
    for name in sorted(os.listdir(session)) if os.path.isdir(session) else []:
        path = os.path.join(session, name, "simulation", "transcript.json")
        if not os.path.isfile(path):
            continue
        t = read_json(path, "transcript")
        group = groups.setdefault(transcript_key(t), {
            "transcripts": 0, "voided": 0, "replays_checked": 0,
            "replays_reproduced": 0})
        if t.get("status") in TRANSCRIPT_STATUSES:
            group["transcripts"] += 1
            shas[file_sha256(path)] = group
        elif t.get("status") == "unscored":
            group["voided"] += 1
    root = os.path.join(os.path.abspath(a.state_dir), "simulations", "checks")
    checked, reproduced, stale = set(), set(), 0
    for case_id in sorted(os.listdir(root)) if os.path.isdir(root) else []:
        path = os.path.join(root, case_id, "check.json")
        if not os.path.isfile(path):
            continue
        check = read_json(path, "check")
        sha = check.get("transcript_sha256")
        if sha not in shas:
            continue
        planned = read_json(os.path.join(root, case_id, "draft.json"),
                            "the plan record")
        # Counted only while the draft is still what was checked: an edit
        # after the check (or a draft since deleted) voids it.
        draft = planned.get("draft")
        if not draft or not os.path.isfile(draft) or replay_sha256(
                load_draft(draft)) != check.get("case_sha256"):
            stale += 1
            continue
        checked.add(sha)
        if check.get("reproduced"):
            reproduced.add(sha)
    # One transcript counts once, reproduced if any current replay of it is.
    for sha in checked:
        shas[sha]["replays_checked"] += 1
    for sha in reproduced:
        shas[sha]["replays_reproduced"] += 1
    for group in groups.values():
        n = group["transcripts"]
        group["yield"] = round(group["replays_reproduced"] / n, 4) \
            if n else None
    print(json.dumps({
        "session": session, "by_simulator_key": groups,
        "stale_checks": stale,
        "note": "yield = transcripts whose replay reproduced at k >= 3 / "
                "transcripts recorded, per simulator key (proposal SS3); a "
                "low yield brings seeded assistant turns forward"}, indent=2))
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Draft a scripted case from a simulated transcript, plan "
                    "and check its k = 3 reproduce run, and report the "
                    "yield (#33 phase 2a). Scores nothing itself.")
    add_version_flag(ap)
    sub = ap.add_subparsers(dest="command", required=True)
    w = sub.add_parser("write", help="draft a replay case from a transcript")
    w.add_argument("--dir", required=True, help="the conversation directory")
    w.add_argument("--out", required=True,
                   help="<state>/simulations/replays/<id>.yaml")
    w.add_argument("--through", type=int, default=None,
                   help="end the replay at this turn")
    w.add_argument("--id", default=None, help="the case id (default r-<dir>)")
    p = sub.add_parser("plan", help="the reproduce run's plan")
    p.add_argument("--draft", required=True)
    p.add_argument("--converted", default=None,
                   help="convert_suite.py's combined document for the state "
                        "(default: convert_suite.py <state>, which takes a "
                        "state with only simulations/ too)")
    p.add_argument("--state-dir", required=True)
    p.add_argument("--dir", default=None,
                   help="the conversation directory the draft came from, "
                        "for the wording check (default: found under "
                        "<state>/simulations/runs by its transcript_sha256)")
    p.add_argument("--k", type=int, default=MIN_K)
    p.add_argument("--timeout-s", type=float, default=None)
    p.add_argument("--max-attempts", type=int, default=None)
    p.add_argument("--backoff-s", default=None)
    c = sub.add_parser("check", help="did the draft reproduce at k >= 3")
    c.add_argument("--draft", required=True)
    c.add_argument("--run", required=True, help="the reproduce run's --out")
    c.add_argument("--state-dir", default=None,
                   help="default: read off the run's path")
    y = sub.add_parser("yield", help="the session's replay yield")
    y.add_argument("--session", required=True)
    y.add_argument("--state-dir", required=True)
    a = ap.parse_args(argv)
    return {"write": cmd_write, "plan": cmd_plan, "check": cmd_check,
            "yield": cmd_yield}[a.command](a)


if __name__ == "__main__":
    sys.exit(main())
