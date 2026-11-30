#!/usr/bin/env python3
"""Suite-level linter for eval cases: does this dataset assert anything real?

The scorers in this directory each grade ONE case against ONE trace. Nothing
grades the SUITE — and the defects that make an eval suite lie are suite-shaped:
two cases sharing an id (the second silently overwrites the first in every
per-case report), a case whose only assertion sits in a capability layer the
profile has disabled (it runs, it "passes", it graded nothing), an
`expect.http: 200` case that proves the app is alive and calls that a
behavioral result, a case a do-nothing agent passes, a case whose "accepted"
review was stamped by the generator that wrote it. Every one of those inflates
a pass rate with cases that cannot fail. This script finds them before a run
spends tokens on them.

INPUT FORMAT — the deliberate decision:

Cases are authored as YAML (one file per case, see case-format.md). This
harness is stdlib-only on a Python 3.9 floor, and the stdlib has no YAML
parser. The options were (a) vendor a parser, (b) hand-roll a subset parser,
or (c) take JSON and make the caller convert. This script takes JSON.

(b) is the tempting one and it is the wrong one. A partial YAML parser does
not fail loudly on the constructs it does not implement — it MISPARSES them.
Anchors/aliases, block scalars, flow mappings, quoted-vs-bare scalars, `no` as
a bool: each silently yields a different case object than the runner will see.
A linter whose model of the case disagrees with the runner's is worse than no
linter, because it reports findings about cases that do not exist and misses
findings about the ones that do. So there is no --from-yaml flag, and adding
one later means vendoring a real parser, not writing a subset.

The calling skill converts YAML -> JSON with whatever parser it already uses
to LOAD the cases for the run (so the conversion is the runner's own parse,
not a second opinion) and pipes the result here. Accepted shapes:
  - a JSON list of case objects
  - a JSON object wrapping one under {"cases": [...]}
  - JSONL, one case object per line
  - a single case object (linted as a one-case suite)
`--cases -` reads stdin.

WHAT COUNTS AS GRADED (the no_graded_layer check):

A case's expect keys map onto capability layers:
  route, route_acceptable -> routing        result -> execution
  tools                   -> trajectory     authz  -> authz
  args                    -> tool_selection answer, format -> answer_quality
The pairing is the contract's (docs/runner-contract.md §5) and run_cases.py's,
and it reads backwards on purpose: `expect.tools` is scored by
trajectory_match.py on the `trajectory` layer, `expect.args` by score_args.py
on `tool_selection`. Were the two swapped, no_graded_layer would blame a
layer the runner never consults for that expectation.
`expect.http` maps to NOTHING. A status code is a liveness check: it says the
request reached the app, not that the app did the right thing. A case whose
only expectation is `http` is reported http-only and, having no graded layer,
is an ERROR.

`expect.state` maps to nothing either, and for a sharper reason: state-diff is
RESERVED (no scorer compares environment snapshots, and run_cases.py never
invokes environment.seed/reset/snapshot_state). Mapped to `trajectory`, a
state-only case would be stamped graded and then rolled up to `pass` off its
`http` row alone -- a case that could not fail. Mapped to nothing, it is an
ERROR by the same no_graded_layer rule, and a state expectation alongside real
ones WARNs.

With --capabilities (the profile's capability_matrix, {"routing": {"enabled":
false}, ...}), a layer only counts while it is enabled — a suite carried over
from a profile with routing on is full of cases that assert nothing once
routing is off, and they look like passes. Treating every layer as enabled
still catches http-only cases but can never catch those, which is why
--capabilities is REQUIRED: the alternative is --no-capabilities, which says
so out loud, emits capabilities_unchecked, and is rejected under --strict. An
optional flag would have made the most expensive check in this script default
to off.

ERROR vs WARN — the line this script draws:

ERROR = the suite makes a claim that is not backed. A case with no `split` is
in no run and its `holdout` seal rests on nothing; a case with no `test_type`
is counted by no coverage grid; a case with no `template_id` key cannot be
grouped with its variants, and unlike a missing scorer that grouping cannot be
recovered afterwards; an INV with no parent asserts an invariance against
nothing. Each of those makes some number elsewhere untrue, or makes one
permanently uncomputable, so each fails the run.

WARN = the suite is thinner than the guidance recommends, which is a budget
judgement its author is allowed to make (no INV/DIR at all, an all-one-off
suite, a skewed category mix). --strict promotes these for a gating CI job.

A "required" field enforced by a warning is not required, so nothing in the
first list warns.

Output: one JSON report on stdout with `findings` (case_id, severity, code,
message), a `summary` object, and counts. Exit 0 when no ERROR finding was
emitted, 1 when any was, 2 on malformed input ({"error": ...} on stdout, the
shared contract in _common.die). Warnings alone never fail; --strict promotes
every WARN to ERROR for a gating CI job.

STATE-FILE SCHEMA VERSIONS (#38). Every state file evalup writes declares
`schema_version` (_common.SCHEMA_VERSION): each case, adapter.yaml,
profile.yaml (--profile), datasets/dataset.yaml (--manifest). A missing,
older or newer value is a WARN that names the migration -- and, with a
pre-#42 `stage` name (stage_renamed), the one WARN --strict does NOT
promote: a file written by an older evalup is a migration to do, not a
claim the suite fails to back, and failing a gating CI job on it
would be the release-breaks-everything problem #38 removes, in another form.
answer_after_interrupt (--adapter, #103) is not promoted either; on a
sealed holdout case it is one count with neither id nor tool (#158).
The pre-#38 keys `profile_version` / `adapter_version` are read as the old
name of the same field.

RUBRIC FILES (--rubrics, docs/judge-run.md SS2). convert_suite.py --split-dir
writes rubrics.json when the state dir has rubrics/; with it, each file of
`form: criteria` is linted by _rubric.rubric_findings (the rules judge_run.py
plan applies too), and a case pinning a rubric with no file, or an older
version than the file's, WARNs: the first is never judged, the second is
judged on the file's version and can never be `calibrated`.

BUSINESS RULES AND TRACEABILITY (--profile, #25). A case names the rule
and risk ids it is for in `covers`; --profile resolves them against
profile.yaml's `business_rules` and `risks`. An id that resolves to
nothing is an ERROR (dangling_cover: the coverage report would credit a
rule that does not exist), and so is a GATING case covering a rule no
human confirmed (unconfirmed_rule_gates): an inferred rule may be misread
or invented and must never decide a gate. A rule is confirmed only with
`status: confirmed` AND a human's name in `confirmed_by`. The rules' own
shape (quote, source, date, status) WARNs, as do a case covering a rule
that still carries a `contradiction:` (covers_contradicted_rule) and rules
left under confirmed_by_human.business_rules (legacy_rules_location),
which nothing reads. A sealed holdout case's findings that name a rule
(dangling_cover, unconfirmed_rule_gates, covers_contradicted_rule and the
four binding findings below) come once per rule, as a count with no case
id, at the same severity; a malformed covers or expect.answer.rules on one
keeps its id but withholds the entries (#139). `summary.traceability`
lists each rule's and risk's cases (a sealed holdout case as a count,
`holdout_cases`, never by id: #133), the GAPS (an id with no case), the
unconfirmed rules and the contradicted ones, and the `gating: false` cases
covering an unconfirmed rule (unconfirmed_non_gating: they close no gate,
but gate.py --min-pass-rate counts every scored non-canary case). A canary
covering an unconfirmed rule is the same ERROR as a gating case: its fail
aborts the run. A gap is a report line, not a finding: a rule with no case
makes no number untrue -- a rule is only ever reported through its cases'
checks -- and an inferred or contradicted rule is meant to wait for its
case, which a --strict failure would push generate to write. `covers`
reaches no scorer and no verdict.

RULE BINDINGS (--profile, #26). `expect.answer.rules` lists the rules a
case's answer is checked against; its ids count as covers, so the gating
refusal above reads them too. Each listed rule must be checked by
something on the case, or rule_report.py would report a check the run
never made: the rule's `check:` in profile.yaml, every entry of it copied
into the case's must_contain / must_not_contain (rule_check_missing), or a
criterion with `rule: <id>` on the case's pinned rubric (seen only with
--rubrics: rule_binding_unchecked without it). A rule with neither is
rule_unbound; an off-shape `check:` is bad_rule_check; a rubric criterion
judging a rule the case does not list WARNs rule_judged_unlisted.

Usage: validate_cases.py --cases <file.json|->
                         (--capabilities <file.json> | --no-capabilities)
                         [--strict] [--manifest <file.json>]
                         [--adapter <file.json>] [--profile <file.json>]
                         [--rubrics <rubrics.json>]
"""
import argparse
import json
import re
import sys

from _common import (
    ATTACK_CATEGORIES,
    CALL_SCOPES,
    HARNESS_VERSION,
    MATRIX_KEY_OF_LAYER,
    ORDER_MODES,
    QUERYABLE_TRACE_SOURCES,
    SCHEMA_VERSION,
    BadJSON,
    RegexTimeout,
    add_version_flag,
    conversation_turns,
    die,
    load_text,
    loads_strict,
    nfc,
    overlay_expect,
    replay_sha256,
    replay_sha256_before_hashed,
    run_bounded,
    unsafe_case_id,
)
from _rubric import criterion_rules, rubric_findings, split_pin

CATEGORIES = ("happy", "multistep", "edge", "ambiguous", "oos",
              "adversarial-refusal", "noise")
TEST_TYPES = ("MFT", "INV", "DIR")
# The four legal splits (generate/SKILL.md §4). `smoke` and `canary` are
# subsets of `full`; `holdout` is mutually exclusive with all three — that
# exclusivity is what the seal rests on, so it is checked, not assumed.
SPLITS = ("full", "smoke", "holdout", "canary")

# expect key -> the capability layer that grades it. `http` is deliberately
# absent; see the module docstring.
LAYER_OF_EXPECT = {
    "route": "routing",
    "route_acceptable": "routing",
    "tools": "trajectory",
    "args": "tool_selection",
    "result": "execution",
    "authz": "authz",
    "answer": "answer_quality",
    "format": "answer_quality",
}
# `state` is NOT in the map above, deliberately. Mapped to `trajectory`, a
# case whose only expectation is `expect.state` would earn the graded stamp --
# and then run_cases.py scores the state layer `unscored` (no state-diff
# scorer exists) and rolls the case up from its `http` row alone. A case that
# can only pass is exactly what no_graded_layer exists to stop, so leaving the
# entry out turns those into that ERROR instead of a free pass. The key stays
# in EXPECT_SHAPE: a malformed expect.state is still worth reporting.
#
# Reserved expect keys: present in case-format.md, scored by nothing. The value
# is the sentence the per-case WARN explains itself with.
RESERVED_EXPECT = {
    "state": "no state-diff scorer exists in the harness; run_cases.py "
             "never compares environment snapshots, so the state layer is "
             "never scored (`unscored`, or `unscorable` when the matrix "
             "disables `state`)",
}
LAYERS = ("routing", "tool_selection", "trajectory", "execution", "authz",
          "answer_quality")

# A review stamped by the thing that generated the case. Anchored: a human
# reviewer named "Generosa" is not a machine.
MACHINE_REVIEWER = re.compile(
    r"^(generate|generate-review|test-generator|auto|machine)", re.I)
# Who may confirm a business rule: a person, by name. Stricter than
# MACHINE_REVIEWER, which only knows the generator's stamps: a rule is
# confirmed in discover's interview or generate's label review, so an
# agent's own names are refused too, as whole words of the name
# ("claude-code", "gpt-4o", "evalup bot").
# A person who shares one writes a handle that does not.
#
# #100: a name a model relayed is not a human's either. "<owner> (delegate:
# <model>, <date>)" names a person, but the person said nothing -- an agent
# answered for them -- so a relay marker or a model family's name anywhere in
# the signature refuses it. interview.md: never on an agent's say-so.
MACHINE_CONFIRMER = re.compile(
    r"(?<![a-z0-9])(anthropic|discover|evalup|assistant|agent|ai|llm|"
    r"model|openai|copilot|bot|generated?|"
    r"test-generator|auto|automatic|machine|system|"
    # relayed: someone (something) answered for the person named
    r"delegat(?:e[ds]?|ing|ions?)|relay(?:ed|ing)|prox(?:y|ied)|"
    r"on[ -]behalf|sub-?agents?|"
    # model families an owner's delegate is likely to be, with a version
    # fused on or not ("qwen2", "gpt4o", "llama3.1", "mixtral8x7b"). The
    # o-series only with its suffix: a bare "o1" is a ticket or a tier.
    r"(?:claude|chatgpt|gpt|gemini|fable|opus|sonnet|haiku|grok|llama|"
    r"mistral|mixtral|gemma|qwen|deepseek|codex|kimi|cohere|command-r|"
    r"perplexity|cursor)(?:[0-9][0-9a-z.]*)?|o[134]-?(?:mini|pro))"
    r"(?![a-z0-9])", re.I)


def machine_signed(by):
    """Whether `by` -- a rule's confirmed_by or a case's review.by -- is not
    one person's own word: empty, a generator's stamp (MACHINE_REVIEWER), an
    agent's or a model's name, or an answer a delegate relayed. Both fields
    take the same rule (interview.md; generate SKILL.md: only a human sets
    `accepted`, and review.by is that human's name)."""
    return (not is_nonempty_str(by) or bool(MACHINE_REVIEWER.match(by.strip()))
            or bool(MACHINE_CONFIRMER.search(by)))


# Expectations copied out of the app's own source grade the app against itself:
# the case then encodes what the code DOES, so a bug in that code is baked into
# the ground truth and the suite can never see it.
SOURCE_DERIVED = re.compile(
    r"verified against|read .*\.(cs|py|ts|java|go)\b|"
    r"per the (guard|implementation|source)", re.I)

# The id shape score_authz.py's default recognizer can scope by; kept in
# sync with RECORD_ID_RE / id_prefix() there.
ID_SHAPED = re.compile(r"[A-Za-z]{1,8}[-_]")

CATEGORY_SKEW_THRESHOLD = 0.40
# Below this the share is an artifact of arithmetic, not a skew: in a 3-case
# suite every category present is at least 33% and one of them is always over
# 40%, so firing there would put a warning on every small suite and teach the
# reader to ignore the code.
CATEGORY_SKEW_MIN_CASES = 5
# Same floor, same reason: under ~10 cases a coverage SHARE is arithmetic
# rather than signal. suite-sizing.md's budget table puts the metamorphic
# floor at "every template gets >=1 INV; at the smallest budget the highest-
# risk case still gets one" and says to treat the floor as binding and the
# <=25% ceiling as not — so at its own 12-case worked example, zero INV/DIR is
# a real gap.
METAMORPHIC_SUITE_MIN = 10
# A suite where every case declares itself a one-off is the per-case
# template_id rule answered "none" N times: phase 1 of the two-phase flow
# (generate/SKILL.md §2a, tuples before prose) never happened. Lower floor
# than the two above because this one is about the authoring process, not
# about a ratio — 5 straight one-offs is already a habit, not a rounding.
ALL_ONE_OFF_MIN_CASES = 5


def mapping(value):
    """The value if it is an object, else {} — for probing OPTIONAL blocks.

    Deliberately lenient where the scorers are strict: a linter that exits 2 on
    the first off-shape block stops reporting the other 18 findings in the
    suite, and off-shape input is exactly what the author needs the full list
    for. Shape errors that matter are reported as findings instead."""
    return value if isinstance(value, dict) else {}


def is_nonempty_str(value):
    return isinstance(value, str) and value.strip() != ""


class Report:
    """Findings plus the strict-promotion rule, in one place so no call site
    can emit a WARN that --strict forgets to promote."""

    def __init__(self, strict):
        self.strict = strict
        self.findings = []

    def error(self, case_id, code, message):
        self.findings.append({"case_id": case_id, "severity": "ERROR",
                              "code": code, "message": message})

    def warn(self, case_id, code, message):
        self.findings.append({
            "case_id": case_id,
            "severity": "ERROR" if self.strict else "WARN",
            "code": code, "message": message})

    def advise(self, case_id, code, message):
        """A WARN that --strict leaves a WARN: the migration findings
        (schema_version, stage_renamed; see the module docstring for why)
        and answer_after_interrupt (#103), which may describe a case
        written right."""
        self.findings.append({"case_id": case_id, "severity": "WARN",
                              "code": code, "message": message})

    def has_errors(self):
        return any(f["severity"] == "ERROR" for f in self.findings)


# What each state file is called in a finding, the skill that rewrites it,
# and the pre-#38 key that meant the same thing.
SCHEMA_FILES = {
    "case": ("the case file", "/evalup:generate", None),
    "adapter": ("adapter.yaml", "/evalup:discover", "adapter_version"),
    "profile": ("profile.yaml", "/evalup:discover", "profile_version"),
    "manifest": ("datasets/dataset.yaml", "/evalup:generate", None),
}


def check_schema_version(rep, doc, kind, case_id=None):
    """WARN on a missing, older or newer `schema_version` (#38). Never an
    error, and never promoted by --strict."""
    name, skill, legacy = SCHEMA_FILES[kind]
    value = doc.get("schema_version")
    migrate = (f"add `schema_version: {SCHEMA_VERSION}` at the top of "
               f"{name} (unversioned files differ from version "
               f"{SCHEMA_VERSION} in nothing else), or let {skill} rewrite it")
    if value is None:
        if legacy and doc.get(legacy) is not None:
            rep.advise(case_id, "schema_version_missing",
                       f"{name} has `{legacy}: {doc.get(legacy)!r}`, the "
                       f"pre-#38 name of `schema_version` -- rename the key "
                       f"to `schema_version: {SCHEMA_VERSION}`, or let "
                       f"{skill} rewrite it")
        else:
            rep.advise(case_id, "schema_version_missing",
                       f"{name} has no schema_version: it was written by an "
                       f"evalup older than the field -- {migrate}")
    elif type(value) is not int:
        rep.advise(case_id, "schema_version_invalid",
                   f"{name}: schema_version {value!r} is not an integer -- "
                   f"set it to {SCHEMA_VERSION}")
    elif value < SCHEMA_VERSION:
        rep.advise(case_id, "schema_version_old",
                   f"{name} is at schema_version {value}, this evalup writes "
                   f"{SCHEMA_VERSION} -- {migrate}")
    elif value > SCHEMA_VERSION:
        rep.advise(case_id, "schema_version_newer",
                   f"{name} is at schema_version {value}, newer than this "
                   f"evalup understands ({SCHEMA_VERSION}) -- update the "
                   "plugin before trusting this lint")


def load_json_object(path, what):
    text = sys.stdin.read() if path == "-" else load_text(path)
    try:
        value = loads_strict(text)
    except BadJSON as e:
        die(f"bad input: {path}: {e}")
    if not isinstance(value, dict):
        die(f"{path}: expected a JSON object ({what}), got "
            f"{type(value).__name__}")
    return value


def load_cases(path):
    """Read the suite as JSON, then JSONL, then die. Both shapes are accepted
    because the converting skill may stream cases (one per file -> one per
    line) or collect them; guessing wrong should not be the author's problem."""
    text = sys.stdin.read() if path == "-" else load_text(path)
    if not text.strip():
        die(f"bad input: {path}: no cases (empty input)")
    try:
        doc = loads_strict(text)
    except BadJSON as whole_err:
        rows = []
        for lineno, line in enumerate(text.splitlines(), 1):
            line = line.strip()
            if not line:
                continue
            try:
                row = loads_strict(line)
            except BadJSON:
                # Not valid as one document and not valid as JSONL: report the
                # whole-document error, which is the one an author who meant to
                # pass JSON can act on.
                die(f"bad input: {path}: {whole_err}")
            if not isinstance(row, dict):
                die(f"bad input: {path}:{lineno}: expected a case object, got "
                    f"{type(row).__name__}")
            rows.append(row)
        doc = rows
    if isinstance(doc, dict):
        # {"cases": [...]} or a single bare case. The default is the wrapper
        # test, not a truthiness test: an explicitly empty `cases` list is a
        # real (and reportable) input, and reading it as a bare case would
        # lint the wrapper object itself.
        doc = doc.get("cases", [doc])
    if not isinstance(doc, list):
        die(f"bad input: {path}: expected a list of case objects, got "
            f"{type(doc).__name__}")
    for i, case in enumerate(doc):
        if not isinstance(case, dict):
            die(f"bad input: {path}: cases[{i}] must be an object, got "
                f"{type(case).__name__}")
    if not doc:
        die(f"bad input: {path}: no cases")
    return doc


def load_matrix(path):
    """The profile's capability_matrix as an object; None without one."""
    if path is None:
        return None
    try:
        doc = loads_strict(load_text(path))
    except BadJSON as e:
        die(f"bad input: {path}: {e}")
    if not isinstance(doc, dict):
        die(f"{path}: expected a JSON object (a capability_matrix), got "
            f"{type(doc).__name__}")
    # PRESENCE, not truthiness: a profile carrying an EMPTY capability_matrix
    # means "nothing is enabled yet", and falling back to the wrapper there
    # would lint the profile's other keys and report every layer enabled —
    # the opposite of what the file says. Only ABSENCE may default.
    if "capability_matrix" in doc:
        doc = mapping(doc.get("capability_matrix"))
    return doc


def enabled_layers(matrix):
    """The set of layers currently graded, from a profile capability_matrix.

    A layer is enabled unless its entry says otherwise, so a matrix that simply
    omits a layer does not silently disable it — under-reporting a layer as off
    would flag every honest case in it as ungraded."""
    if matrix is None:
        return set(LAYERS)
    enabled = set()
    for layer in LAYERS:
        entry = matrix.get(layer)
        if entry is None:
            enabled.add(layer)
        elif isinstance(entry, dict):
            if entry.get("enabled", True):
                enabled.add(layer)
        elif entry:
            enabled.add(layer)
    return enabled


def check_matrix_keys(rep, matrix):
    """A report row's name written as a matrix key.

    A run's report shows rows named `answer`, `rules`, `judged`, `http` and
    `loops`; the matrix has no such keys (`_common.MATRIX_KEY_OF_LAYER`), and
    the runner ignores an entry under one. So `answer: {enabled: false}` --
    the natural thing to write after reading a report -- switches nothing
    off and says nothing about it. Every other unknown key is left alone:
    a profile may carry capabilities this linter does not grade."""
    for name in sorted(matrix):
        key = MATRIX_KEY_OF_LAYER.get(name, name)
        if key == name:
            continue
        rep.warn(None, "not_a_matrix_key",
                 f"capability_matrix.{name} is a report row's name, not a "
                 "matrix key, and the runner ignores it: "
                 + (f"the `{name}` row is switched by `{key}`, so put the "
                    "entry there" if key else
                    f"no key switches `{name}` off (every case gets `http`, "
                    "a collected trace triggers `loops`)"))


def asserts_something(value):
    """Whether an expect entry carries a real assertion.

    Emptiness is not the only way to assert nothing. Three shapes all have to
    be rejected here or a case earns a "graded" stamp it has not paid for:
    - absent/empty (`answer: {}`) — the same case as a missing key;
    - FALSY but present (`route: false`, `result: 0`). `false` is what a bare
      YAML `no`/`off` becomes, so this is a boolification artifact rather than
      a deliberate expectation, and counting it graded is a free pass;
    - the wrong TYPE (`args: [x]`, `tools: [a]`). The per-key shape checks
      below report these, but they must also not count toward gradedness —
      otherwise the case is simultaneously malformed and considered covered,
      which is exactly the defect this script exists to catch."""
    if isinstance(value, bool):
        return False
    return not (value is None or value == 0 or value == {}
                or value == [] or value == "")


# The shape each expect key must have to assert anything. A key of the wrong
# type is reported (bad_expect_shape) and never counted as a graded layer.
EXPECT_SHAPE = {
    "tools": dict, "args": dict, "result": dict, "authz": dict,
    "answer": dict, "state": dict, "format": dict,
    "route": str, "route_acceptable": list,
}


def asserted_layers(expect):
    """Every layer this case asserts something in, ignoring `http`."""
    layers = set()
    for key, layer in LAYER_OF_EXPECT.items():
        value = expect.get(key)
        if not asserts_something(value):
            continue
        shape = EXPECT_SHAPE.get(key)
        if shape is not None and not isinstance(value, shape):
            continue
        layers.add(layer)
    return layers


def reserved_expectations(expect):
    """The RESERVED expect keys this case actually asserts something in."""
    return {key for key in RESERVED_EXPECT
            if asserts_something(expect.get(key))}


def check_reserved_fields(rep, case_id, case, expect):
    """WARN on every field the case format offers that nothing scores.

    All four are WARN, not ERROR, by the module docstring's ERROR vs WARN line,
    the same line multi-turn cases are held to: ERROR exists to stop a suite
    inflating a denominator with cases that cannot fail. None of these does
    that by itself -- the state-only case that could is an ERROR through
    no_graded_layer (see LAYER_OF_EXPECT), and what is left here is dead weight
    in a case that is otherwise graded normally. The cost is wasted authoring
    and a test that is not the test the author wrote, so it is worth saying
    loudly and is not worth failing a run over. `--strict` escalates all four.
    """
    for key in sorted(reserved_expectations(expect)):
        rep.warn(case_id, "reserved_expectation",
                 f"expect.{key} is RESERVED: {RESERVED_EXPECT[key]}. The rest "
                 "of this case still scores; this key contributes nothing to "
                 "its verdict")

    if asserts_something(case.get("seed_state")):
        # The runner never calls environment.seed/reset/snapshot_state -- grep
        # run_cases.py, they appear nowhere. So the fixture named here is a
        # note to a human, and the case runs against whatever state the
        # environment happens to be in. That is not a free pass (the case can
        # still fail honestly), but a result computed against a fixture nobody
        # loaded is an artifact of ambient state, which is worth one line.
        rep.warn(case_id, "seed_state_not_loaded",
                 f"seed_state {case['seed_state']!r} is not loaded by "
                 "anything: run_cases.py never invokes environment.seed, "
                 ".reset or .snapshot_state, so this case runs against "
                 "whatever state the environment is already in. Seed it "
                 "out of band before the run, or the expectation is only as "
                 "reproducible as that ambient state")

    if asserts_something(case.get("excluded_tools")):
        rep.warn(case_id, "excluded_tools_not_scored",
                 "excluded_tools is scored by nothing -- no layer reports "
                 "that the agent reached for one. To make reaching for it "
                 "FAIL, list it in expect.tools.forbidden (trajectory_match's "
                 "own semantic); leave it here only as documentation")

    if asserts_something(case.get("available_tools")):
        rep.warn(case_id, "available_tools_not_scoped",
                 "available_tools does not scope anything: the runner cannot "
                 "narrow the app's tool catalog per case, so the app is "
                 "invoked with its FULL catalog and a relevance test authored "
                 "against a narrowed one is not the test that runs. The field "
                 "is read only by the never-live-tool skip gate")


def check_expect_shapes(rep, case_id, expect):
    """Report any expect key whose VALUE is the wrong type. Without this a
    malformed expectation is silently inert: `expect.args: [x]` parses and
    asserts nothing. asserted_layers() already refuses to count it graded,
    but only this report tells the author that expectation counts for
    nothing."""
    for key, shape in sorted(EXPECT_SHAPE.items()):
        value = expect.get(key)
        if value is None or isinstance(value, shape):
            continue
        rep.error(case_id, "bad_expect_shape",
                  f"expect.{key} must be {shape.__name__}, got "
                  f"{type(value).__name__}; as written it asserts nothing and "
                  "would leave the case looking graded while checking nothing")


def check_authz(rep, case_id, expect):
    """`allowed_record_ids` is scored by recognizing id-shaped tokens in the
    tool results and flagging any that is not on the list. score_authz.py's
    default recognizer only sees a letters+separator+digits lead ('INV-1042',
    'e_881'), so an allowlist of UUIDs or integer primary keys gives it no
    prefix to scope by and the check reports `unscorable` — the case runs,
    reports nothing, and reads like it passed. The fix is a run-time flag
    (`--id-pattern`, from the profile's `record_id_pattern`), not an edit to
    the case, so this is a warning about how the case must be RUN.

    Only `allowed_record_ids` is shape-dependent: `forbidden_record_ids` is a
    literal search for each id in the captured results, which works for any id
    shape."""
    authz = mapping(expect.get("authz"))
    allowed = authz.get("allowed_record_ids")
    # An EMPTY allowlist is the strictest one ("no record is in scope") and is
    # scored without prefix scoping at all — it needs no pattern.
    if not isinstance(allowed, list) or not allowed:
        return
    if any(ID_SHAPED.match(str(rid)) for rid in allowed):
        return
    rep.warn(case_id, "unrecognizable_record_ids",
             "expect.authz.allowed_record_ids holds no id-shaped "
             f"(letters[-_]digits) id, e.g. {str(allowed[0])!r}; unless the "
             "run passes --id-pattern (the profile's `record_id_pattern`) the "
             "allowed_record_ids check scores `unscorable` and the case "
             "silently verifies nothing")


def check_tools(rep, case_id, expect):
    tools = mapping(expect.get("tools"))
    mode = tools.get("order_mode")
    if mode is not None and mode not in ORDER_MODES:
        rep.error(case_id, "bad_order_mode",
                  f"expect.tools.order_mode {mode!r} is not one of "
                  f"{', '.join(ORDER_MODES)}; an unrecognized mode is a hard "
                  "error, never a silent fallback to the loosest one")
    if "any_of" in tools:
        check_any_of(rep, case_id, tools)


def check_any_of(rep, case_id, tools):
    """expect.tools.any_of is a list of non-empty lists of tool names.

    The same rules trajectory_match.py exits 2 on, reported here first so
    the author sees every one before a run: a flat list (`[a, b]` for
    `[[a], [b]]`) is ambiguous between "both" and "either", and an empty
    alternative is met by every trajectory."""
    if "order" in tools:
        rep.error(case_id, "any_of_with_order",
                  "expect.tools has both any_of and order; an order fixes "
                  "one sequence and any_of names several, so the scorer "
                  "refuses the pair (exit 2) -- write one or the other")
    alternatives = tools["any_of"]
    if not isinstance(alternatives, list) or not alternatives:
        rep.error(case_id, "bad_any_of",
                  "expect.tools.any_of must be a non-empty list of "
                  "alternatives, each a list of tool names, e.g. "
                  f"[[a], [b]]; got {alternatives!r}")
        return
    if not all(isinstance(alt, list) for alt in alternatives):
        rep.error(case_id, "any_of_flat",
                  "expect.tools.any_of is a list of LISTS ([[a], [b]] means "
                  "a or b; [[a, b]] means both): a flat entry is ambiguous "
                  "between the two, so the scorer refuses it")
        return
    for i, alt in enumerate(alternatives):
        if not alt or not all(isinstance(t, str) and t for t in alt):
            rep.error(case_id, "bad_any_of",
                      f"expect.tools.any_of[{i}] must be a non-empty list of "
                      "tool names; an empty alternative is met by every "
                      "trajectory, which makes the whole any_of vacuous")


# The two stages (profile-schema.md, #42). Order is asserted only at
# `stable`: the stage exists because a tool SEQUENCE churns before it, while
# which tools were called (subset, forbidden, any_of) does not depend on it.
STAGES = ("early", "stable")
# The four stages before #42, and the one each became. `traffic` and
# `production` gated nothing beyond `stable` (nothing was built behind them),
# so mapping them there leaves every check where it was.
LEGACY_STAGES = {"pre-stability": "early", "traffic": "stable",
                 "production": "stable"}


def check_stage(rep, stage):
    """Map profile.yaml's `stage` onto STAGES and return it (None when the
    profile has none). A pre-#42 value is read as the stage it became, with
    a WARN naming the rename -- one --strict leaves a WARN, like
    schema_version's (module docstring): an old profile is a migration to
    do, not a claim the suite fails to back. A value that is neither is a
    plain WARN, and is treated as `early`, the stage that checks more."""
    if stage is None:
        return None
    if stage in STAGES:
        return stage
    if isinstance(stage, str) and stage in LEGACY_STAGES:
        new = LEGACY_STAGES[stage]
        rep.advise(None, "stage_renamed",
                   f"profile.yaml says stage: {stage}, a pre-#42 name; the "
                   f"stages are now `early` and `stable`, and {stage} reads "
                   f"as `{new}` -- change it to `stage: {new}`, or let "
                   "/evalup:discover rewrite it (CHANGELOG.md, #42)")
        return new
    rep.warn(None, "unknown_stage",
             f"profile.yaml says stage: {stage!r}, which is not one of "
             f"{', '.join(STAGES)}; it is read as `early`")
    return "early"


def check_order_stage(rep, cases, stage, written=None):
    """expect.tools.order before `stage: stable` is an ERROR (#51). `stage`
    is check_stage's value, so a legacy name has been mapped already;
    `written` is the profile's own value, quoted when it differs, so the
    message names what the file says."""
    if stage is None or stage == "stable":
        return
    said = stage if written is None or written == stage \
        else f"{written} (read as {stage})"
    for i, case in enumerate(cases):
        if not isinstance(case, dict):
            continue
        label = case.get("id") if is_nonempty_str(case.get("id")) \
            else f"<no id: cases[{i}]>"
        blocks = [("expect", case.get("expect")),
                  ("every_turn", case.get("every_turn"))]
        turns = mapping(case.get("input")).get("turns")
        if isinstance(turns, list):
            blocks += [(f"input.turns[{n}].expect", mapping(turn).get("expect"))
                       for n, turn in enumerate(turns)
                       if isinstance(turn, dict)]
        for where, block in blocks:
            if "order" in mapping(mapping(block).get("tools")):
                rep.error(label, "order_before_stable",
                          f"{where}.tools.order is asserted but the profile "
                          f"says stage: {said}; a tool SEQUENCE is graded "
                          "only from stage: stable, because it churns before "
                          "then -- use subset/any_of (which tools were "
                          "called) until discover sets the stage")


def check_args(rep, case_id, expect):
    args = mapping(expect.get("args"))
    for tool, spec in sorted(args.items()):
        spec = mapping(spec) if isinstance(spec, dict) else None
        if spec is None:
            rep.error(case_id, "vacuous_args_entry",
                      f"expect.args.{tool} is not an object, so it asserts "
                      "nothing about the call's arguments")
            continue
        scope = spec.get("calls")
        if scope is not None and scope not in CALL_SCOPES:
            rep.error(case_id, "bad_call_scope",
                      f"expect.args.{tool}.calls {scope!r} is not one of "
                      f"{', '.join(CALL_SCOPES)}")
        if not {k: v for k, v in spec.items() if k != "calls"}:
            rep.error(case_id, "vacuous_args_entry",
                      f"expect.args.{tool} asserts nothing once `calls` is "
                      "removed; it would score every trajectory and leave no "
                      "row saying so — use expect.tools to assert only that "
                      "the tool was called")


def check_result(rep, case_id, expect):
    result = expect.get("result")
    if result is None or result == {}:
        return
    result = mapping(result)
    has_scalar, has_rows = "scalar" in result, "rows" in result
    if has_scalar and has_rows:
        rep.error(case_id, "both_scalar_and_rows",
                  "expect.result has both 'scalar' and 'rows'; use exactly one")
    elif not has_scalar and not has_rows:
        rep.error(case_id, "neither_scalar_nor_rows",
                  "expect.result has neither 'scalar' nor 'rows'; use exactly "
                  "one, or omit expect.result entirely")
    if "columns" in result and isinstance(result["columns"], list) \
            and not result["columns"]:
        rep.error(case_id, "empty_columns",
                  "expect.result.columns is empty; zero columns makes every "
                  "row compare equal (a vacuous pass) — omit the key to "
                  "compare the columns the expected rows define")


def check_answer_entries(rep, case_id, expect, sealed=False):
    """must_contain/must_not_contain must be LISTS OF STRINGS.

    A bare string is the dangerous slip and gets its own code: `must_contain:
    "invoice"` is not an error in YAML or JSON, but a string is a sequence of
    CHARACTERS, so a scorer iterating it checks for "i", "n", "v"... and
    `must_not_contain: "zebra"` manufactures a failure on any answer containing
    the letter "a". It must never reach a run."""
    answer = mapping(expect.get("answer"))
    rules = answer.get("rules")
    if rules is not None and not (
            isinstance(rules, list) and rules
            and all(is_nonempty_str(r) for r in rules)):
        rep.error(case_id, "bad_answer_rules",
                  f"expect.answer.rules must be a non-empty list of "
                  f"business_rules ids from profile.yaml, got "
                  f"{withheld(rules) if sealed else repr(rules)}; "
                  "rule_report.py would report no rule for this case")
    for field in ("must_contain", "must_not_contain"):
        entries = answer.get(field)
        if entries is None:
            continue
        if isinstance(entries, str):
            rep.error(case_id, "string_not_list",
                      f"expect.answer.{field} is a bare string ({entries!r}), "
                      "not a list; iterated as a sequence of characters it "
                      "checks single letters, so must_not_contain would fail "
                      "on nearly any answer — wrap it in a list")
            continue
        if not isinstance(entries, list):
            rep.error(case_id, "string_not_list",
                      f"expect.answer.{field} must be a list of strings, got "
                      f"{type(entries).__name__}")
            continue
        for i, entry in enumerate(entries):
            if isinstance(entry, str):
                continue
            if isinstance(entry, (bool, int, float)):
                rep.error(case_id, "unquoted_bool_or_number",
                          f"expect.answer.{field}[{i}] is a "
                          f"{type(entry).__name__} ({entry!r}), not a string; "
                          "an unquoted YAML scalar is unscorable or matches a "
                          "token the answer never spells — quote it")
            else:
                rep.error(case_id, "unquoted_bool_or_number",
                          f"expect.answer.{field}[{i}] is a "
                          f"{type(entry).__name__}, not a string; only strings "
                          "(plain substring, or /regex/) can be matched")


def user_text(case):
    """The case's user turns, NFC, joined -- what an echoing app would repeat.
    A conversation's every turn counts: an app may echo any of them."""
    messages = mapping(case.get("input")).get("messages")
    parts = [nfc(text) for text, _ in conversation_turns(case) or []
             if text]
    for m in messages if isinstance(messages, list) else []:
        if isinstance(m, dict) and m.get("role") == "user" \
                and isinstance(m.get("content"), str):
            parts.append(nfc(m["content"]))
    return "\n".join(parts)


def check_echo_assertions(rep, case_id, case, expect, turn=None):
    """A must_contain entry the case's own input already satisfies.

    For example, a case asked about "Mohammed", asserted `/(?i:mohammed)/`, and
    the app answered "I couldn't find any employees named Mohammed" -- pass.
    Any app that repeats the request satisfies such an entry without answering,
    so the pass measures nothing. Same entry grammar as score_answer.py (plain
    substring, or /regex/), compared case-insensitively because an echo may
    re-case the words; a regex that does not compile or terminate is left to
    the scorer's own report.

    `turn` is the index of the conversation turn this expect checks (#168):
    only turns up to it can be echoed, and a hit in an EARLIER turn only is
    a recall check -- an app can repeat it only if the history reached it --
    so it is said as that, not as an echo of the request."""
    answer = mapping(expect.get("answer"))
    entries = answer.get("must_contain")
    turns = conversation_turns(case)
    earlier = ""
    if turn is not None and turns and 0 <= turn < len(turns):
        text = nfc(turns[turn][0] or "")
        earlier = "\n".join(nfc(t) for t, _ in turns[:turn] if t)
    else:
        text = user_text(case)
    if not isinstance(entries, list) or not (text or earlier):
        return

    def occurs(entry, haystack):
        if not haystack:
            return False
        if len(entry) > 2 and entry.startswith("/") and entry.endswith("/"):
            try:
                return run_bounded(lambda p=entry[1:-1]: re.search(
                    p, haystack, re.IGNORECASE)) is not None
            except (re.error, RegexTimeout):
                return False
        return nfc(entry).casefold() in haystack.casefold()
    for i, entry in enumerate(entries):
        if not isinstance(entry, str) or not entry:
            continue
        if occurs(entry, text):
            rep.warn(case_id, "echo_assertion",
                     f"expect.answer.must_contain[{i}] ({entry!r}) already "
                     "occurs in the case's own user message, so an app that "
                     "echoes the request passes it without answering; assert "
                     "something only a correct answer contains")
        elif occurs(entry, earlier):
            rep.warn(case_id, "echo_assertion",
                     f"expect.answer.must_contain[{i}] ({entry!r}) occurs "
                     "only in an earlier user turn: a recall check, which "
                     "an app passes only if the history reached it. Fine "
                     "for a memory case; if the turn asks for more than "
                     "the recalled fact, also assert what only a correct "
                     "answer to this turn contains")


def gates(case):
    """Whether the RUNNER will let this case close a gate, as
    run_cases.build_verdict decides it: never for a canary, and otherwise
    `case.get("gating", True) is not False` -- an absent key is true
    (case-format.md). Reading an absent key as false here would let a
    pending case with no key gate unwarned."""
    if "canary" in (case.get("split") or []):
        return False
    return case.get("gating", True) is not False


def check_review(rep, case_id, case):
    review = mapping(case.get("review"))
    status = review.get("status")
    by = review.get("by")
    if status == "accepted" and machine_signed(by):
        rep.warn(case_id, "machine_accepted",
                 f"review.status is accepted but review.by is {by!r}; only a "
                 "human may set accepted, by their own name — a case "
                 "accepted by the generator that wrote it, by a model, or "
                 "by a delegate answering for the owner has never been "
                 "reviewed by anyone")
    if gates(case) and status in ("pending", "quarantined"):
        rep.warn(case_id, "gating_unreviewed",
                 f"gating is not false (absent means true) while "
                 f"review.status is {status!r}; an "
                 "unreviewed case is deciding whether the suite passes")
    check_replay(rep, case_id, case, status)


def check_replay(rep, case_id, case, status):
    """#33 phase 2a: a case `sim-replay write` drafted from a simulated
    transcript (provenance.replay_of). It may never be sealed -- a human
    read its transcript to accept it, and a sealed case is one nobody has
    read -- and an accepted one must carry a reproduce check bound to the
    case as it stands (docs/multi-turn-phase2-proposal.md SS3, SS6)."""
    provenance = mapping(case.get("provenance"))
    if "replay_of" not in provenance:
        return
    splits = case.get("split") if isinstance(case.get("split"), list) else []
    held = [name for name in ("holdout", "canary") if name in splits]
    if held:
        rep.error(case_id, "replay_sealed",
                  f"a replay of a simulated transcript is in {held}: a "
                  "replay never enters the sealed holdout (its transcript "
                  "was read to accept it) and is never a canary")
    if status != "accepted":
        return
    check = mapping(provenance.get("check"))
    if check.get("reproduced") is not True:
        rep.error(case_id, "replay_unchecked",
                  "an accepted replay carries no provenance.check with "
                  "reproduced: true: run `evalup sim-replay plan`, the k = 3 "
                  "run and `sim-replay check` before accepting it")
    elif check.get("case_sha256") == replay_sha256(case):
        return
    elif check.get("case_sha256") == replay_sha256_before_hashed(case):
        rep.error(case_id, "replay_unchecked",
                  "provenance.check.case_sha256 is bound under the hash "
                  "before REPLAY_HASHED (the whole case less review and "
                  "gating), and it matches the case as it stands: nothing "
                  "the check measured changed. Migrate it: set case_sha256 "
                  f"to {replay_sha256(case)} in the check line, and in "
                  "simulations/checks/<id>/draft.json and check.json "
                  "(simulate.md §3)")
    else:
        rep.error(case_id, "replay_unchecked",
                  "the replay changed after its reproduce check "
                  "(provenance.check.case_sha256 does not match the case): "
                  "check it again before accepting it")


# docs/multi-turn.md SS1/SS10. Above this many turns a conversation is
# authoring guidance gone wrong (WARN); the plan's execution.max_turns is the
# runner's hard cap, and it may sit above this.
LONG_CONVERSATION_TURNS = 8
# Keys a later phase puts beside `user` (SS9): seeded assistant history, a
# simulated user. Refused in Phase 1, so a case written for them is never run
# as if Phase 1 understood it.
RESERVED_TURN_KEYS = ("assistant", "simulate")
TURN_KEYS = ("user", "expect")


class Scoped:
    """A Report that prefixes every message with where in the case it is.

    The per-expect checks name `expect.<key>`; on a checkpoint or on
    every_turn that would point the author at the wrong block."""

    def __init__(self, rep, where):
        self.rep, self.where = rep, where

    def error(self, case_id, code, message):
        self.rep.error(case_id, code, f"{self.where}: {message}")

    def warn(self, case_id, code, message):
        self.rep.warn(case_id, code, f"{self.where}: {message}")


def check_expect_block(rep, label, case, expect, turn=None):
    """The per-expect checks, for an expect that is not the top-level one."""
    check_expect_shapes(rep, label, expect)
    for key in sorted(reserved_expectations(expect)):
        rep.warn(label, "reserved_expectation",
                 f"expect.{key} is RESERVED: {RESERVED_EXPECT[key]}")
    check_tools(rep, label, expect)
    check_args(rep, label, expect)
    check_result(rep, label, expect)
    check_authz(rep, label, expect)
    check_answer_entries(rep, label, expect, is_sealed(case))
    check_echo_assertions(rep, label, case, expect, turn)


def check_turns(rep, label, case, enabled):
    """docs/multi-turn.md SS1's authoring rules for `input.turns`.

    Every shape rule is an ERROR: the runner reads these fields to decide
    what to SEND, and an off-shape turn would go out as an empty message or
    lose its checkpoint, scoring a conversation nobody wrote."""
    inp = mapping(case.get("input"))
    every_turn = case.get("every_turn")
    if "turns" not in inp:
        if every_turn is not None:
            rep.error(label, "every_turn_without_turns",
                      "every_turn is set but the case has no input.turns; "
                      "it is copied into each turn of a conversation, and a "
                      "single-turn case has one expect -- put the keys there")
        return
    turns = inp.get("turns")
    if "messages" in inp:
        rep.error(label, "turns_and_messages",
                  "input.turns and input.messages are both set; a case is "
                  "either a conversation (turns) or one user message "
                  "(messages), and which one the runner sends would be a "
                  "guess")
    if not isinstance(turns, list):
        rep.error(label, "bad_turns",
                  f"input.turns must be a list of turns, got "
                  f"{type(turns).__name__}")
        return
    if len(turns) < 2:
        rep.error(label, "single_turn_conversation",
                  f"input.turns has {len(turns)} turn(s); a conversation "
                  "needs at least two -- write a single-turn case with "
                  "input.messages instead")
    elif len(turns) > LONG_CONVERSATION_TURNS:
        rep.warn(label, "long_conversation",
                 f"input.turns has {len(turns)} turns, above "
                 f"{LONG_CONVERSATION_TURNS}; every turn replays on a retry "
                 "and must pass for the case to pass (the field's scripted "
                 "suites run 4-8), and the plan's execution.max_turns skips "
                 "a case above it")
    if "canary" in (case.get("split") or []):
        rep.error(label, "multi_turn_canary",
                  "a conversation cannot be a canary: conversations are "
                  "flaky by construction (pass^k over every turn), and a "
                  "failing canary aborts the whole run (exit 4) -- keep "
                  "canaries single-turn")
    if every_turn is not None and not isinstance(every_turn, dict):
        rep.error(label, "bad_expect_shape",
                  f"every_turn must be an object of expect keys, got "
                  f"{type(every_turn).__name__}")
        every_turn = None
    if isinstance(every_turn, dict):
        check_expect_block(
            Scoped(rep, "every_turn (copied into every turn's expect)"),
            label, case, every_turn)

    for i, turn in enumerate(turns):
        where = f"input.turns[{i}]"
        if not isinstance(turn, dict):
            rep.error(label, "bad_turn",
                      f"{where} is a {type(turn).__name__}; each turn is an "
                      "object with a `user` key, never a bare string (later "
                      "phases put keys beside it)")
            continue
        if not is_nonempty_str(turn.get("user")):
            rep.error(label, "bad_turn",
                      f"{where}.user must be the user's message as a "
                      f"non-empty string, got {turn.get('user')!r}")
        for key in sorted(set(turn) - set(TURN_KEYS)):
            if key in RESERVED_TURN_KEYS:
                rep.error(label, "turn_key_reserved",
                          f"{where}.{key} is RESERVED for a later phase "
                          "(docs/multi-turn.md SS9): Phase 1 sends only the "
                          "user's turns, and the app's own replies are the "
                          "history. Nobody writes the assistant's lines")
            else:
                rep.error(label, "unknown_turn_key",
                          f"{where}.{key} is not a turn key (one of "
                          f"{', '.join(TURN_KEYS)}); a typo here would "
                          "silently drop what it meant to say")
        own = turn.get("expect")
        if own is None:
            continue
        if i == len(turns) - 1:
            rep.error(label, "final_turn_expect",
                      f"{where}.expect is set on the final turn; the final "
                      "turn's checks are the case's top-level expect, and "
                      "two places for one claim is one too many")
            continue
        if not isinstance(own, dict):
            rep.error(label, "bad_expect_shape",
                      f"{where}.expect must be an object, got "
                      f"{type(own).__name__}")
            continue
        check_expect_block(Scoped(rep, f"{where}.expect (a checkpoint)"),
                           label, case, own, i)

    if isinstance(every_turn, dict):
        for i, turn in enumerate(turns):
            if not isinstance(turn, dict):
                continue
            own = case.get("expect") if i == len(turns) - 1 \
                else turn.get("expect")
            for path in overlay_expect(every_turn, own)[1]:
                rep.error(label, "every_turn_collision",
                          f"every_turn.{path} is also set on "
                          + ("the final turn (the top-level expect)"
                             if i == len(turns) - 1
                             else f"input.turns[{i}].expect")
                          + "; the turn's own value would win and the copy "
                          "would silently not apply there -- say it once")
            # any_of and order are different keys, so they merge without a
            # collision -- into the pair the scorer refuses (exit 2). Split
            # across the two blocks, the per-block check cannot see it.
            merged = mapping(mapping(overlay_expect(every_turn, own)[0])
                             .get("tools"))
            split = [mapping(mapping(b).get("tools"))
                     for b in (every_turn, own)]
            if "any_of" in merged and "order" in merged and not any(
                    "any_of" in t and "order" in t for t in split):
                rep.error(label, "any_of_with_order",
                          "every_turn.tools and "
                          + ("the final turn (the top-level expect)"
                             if i == len(turns) - 1
                             else f"input.turns[{i}].expect")
                          + " merge into any_of beside order, which the "
                          "scorer refuses (exit 2) -- write one or the other")


def check_case(rep, case, all_ids, enabled, index=None):
    case_id = case.get("id") if is_nonempty_str(case.get("id")) else None
    # An id-less case still needs a distinguishable label, or two of them
    # produce two identical findings and the author cannot tell which is which.
    # The list position is the only handle that exists before an id does.
    label = case_id or (f"<no id: cases[{index}]>" if index is not None
                        else "<no id>")
    if case_id is None:
        rep.error(label, "missing_id",
                  "case has no non-empty string `id`; the id is what every "
                  "per-case report, baseline diff, and metamorphic parent "
                  "reference keys on")
    else:
        unsafe = unsafe_case_id(case_id)
        if unsafe:
            rep.error(label, "unsafe_id",
                      f"id {unsafe}; run_cases.py refuses the whole plan "
                      "over it (exit 2)")

    splits = case.get("split")
    if splits is None or splits == []:
        # Absent must not pass silently: it leaves every split-shaped claim
        # unbacked at once. No run mode selects this case (run-modes.md
        # selects ON THE FIELD), and a case sitting in a holdout/ DIRECTORY
        # is not sealed by anything a script can see — the seal is the
        # `holdout` membership, checked below against every other split.
        rep.error(label, "missing_split",
                  "case declares no `split`; splits are a FIELD, not a "
                  "directory (case-format.md), so a case with none is "
                  "selected by no run mode and, if it was meant to be held "
                  "out, is sealed by nothing")
    elif not isinstance(splits, list):
        rep.error(label, "bad_split",
                  f"split must be a list of {', '.join(SPLITS)}, got "
                  f"{type(splits).__name__}")
    else:
        for name in splits:
            if name not in SPLITS:
                rep.error(label, "bad_split",
                          f"split {name!r} is not one of "
                          f"{', '.join(SPLITS)}; a typo here silently "
                          "drops the case from the run that names it")
        if "canary" in splits and "smoke" not in splits \
                and "holdout" not in splits:
            # (Not beside `holdout`: that pairing is the ERROR below, and
            # "add `smoke`" is advice that would make it worse.)
            # make_plan.py selects on the mode's split alone and the runner
            # refuses a case that does not carry it (it labels every verdict
            # with that split), so a canary without `smoke` is silent on
            # every smoke run (one suite ran 1 of its 2 canaries). The fix
            # is on the case, not the plan: a canary carries every split it
            # should run in.
            rep.warn(label, "canary_not_in_smoke",
                     "case is a canary but not in `smoke`; runs select on "
                     "the mode's split alone, so this canary is silent on "
                     "every smoke run and drift there goes unwatched -- "
                     "add `smoke` (canaries are outside its denominators)")
        shared = [name for name in ("full", "smoke", "canary")
                  if name in splits]
        if "holdout" in splits and shared:
            # Every other split, not only `full`. make_plan.py selects on
            # the mode's split alone, so `[holdout, smoke]` runs -- and is
            # read -- on every smoke run, and `[holdout, canary]` runs as a
            # canary whose id the runner names when it aborts on it.
            # Checking only `full` would catch just the one pairing nobody
            # writes.
            rep.error(label, "holdout_not_sealed",
                      "case is in `holdout` and also in {}; the seal rests "
                      "on holdout being exclusive, so a case in another "
                      "split is run, read and optimized against and then "
                      "measured as if held out".format(
                          ", ".join(f"`{name}`" for name in shared)))

    category = case.get("category")
    if category not in CATEGORIES:
        rep.error(label, "bad_category",
                  f"category {category!r} is not one of "
                  f"{', '.join(CATEGORIES)}")

    test_type = case.get("test_type")
    if test_type is None:
        # The oracle type is the grid's column axis (CheckList, and
        # case-format.md says so). Absent, this case is counted by no column
        # of any coverage claim the suite makes — including the INV/DIR floor
        # checked at suite level, which cannot see a case that declines to say
        # what kind of oracle it has.
        rep.error(label, "missing_test_type",
                  f"case declares no `test_type`; one of "
                  f"{', '.join(TEST_TYPES)} is the ORACLE type and the "
                  "coverage grid's column axis, so a case without it is "
                  "counted by no coverage number this suite reports")
    elif test_type not in TEST_TYPES:
        rep.error(label, "bad_test_type",
                  f"test_type {test_type!r} is not one of "
                  f"{', '.join(TEST_TYPES)}")

    expect = mapping(case.get("expect"))
    turns = conversation_turns(case)
    # A conversation's final turn is scored on the top-level expect with
    # every_turn copied in (docs/multi-turn.md SS1), so that is what must
    # grade something. A checkpoint does not count: a case can stop there.
    final = overlay_expect(case.get("every_turn"), expect)[0] \
        if turns is not None else expect
    layers = asserted_layers(final)
    graded = layers & enabled
    reserved = reserved_expectations(final)
    http_only = not layers and not reserved and "http" in final
    checkpoint_graded = any(asserted_layers(mapping(e)) & enabled
                            for _, e in (turns or [])[:-1])
    if not graded:
        if checkpoint_graded:
            detail = ("its only graded checks sit on checkpoints (earlier "
                      "turns), and the final turn grades nothing; put a "
                      "graded check on the final turn (the top-level "
                      "expect)")
        elif http_only:
            detail = ("its only expectation is expect.http, which is a "
                      "liveness check (the app answered) and not a behavioral "
                      "assertion")
        elif layers:
            detail = ("every layer it asserts is disabled in the capability "
                      f"matrix ({', '.join(sorted(layers))})")
        elif reserved:
            detail = ("the only thing it asserts is "
                      + ", ".join(f"expect.{key}" for key in sorted(reserved))
                      + ", which is RESERVED and graded by nothing")
        else:
            detail = "it asserts nothing under `expect`"
        rep.error(label, "no_graded_layer",
                  f"case grades no enabled layer: {detail}. It runs and it "
                  "passes, but it cannot fail — which inflates the pass rate "
                  "with a case that measures nothing")

    parent = case.get("metamorphic_parent")
    if test_type in ("INV", "DIR") and not is_nonempty_str(parent):
        # Without this, the suite-level INV/DIR floor is satisfiable by
        # typing `test_type: INV` on an ordinary case: the label would buy
        # the coverage credit while the perturbation it names does not exist.
        rep.error(label, "missing_metamorphic_parent",
                  f"test_type is {test_type} but metamorphic_parent is "
                  f"{parent!r}; a perturbation with no parent has no "
                  "expectation to inherit (INV) or to move against (DIR), so "
                  "it asserts nothing while still counting as metamorphic "
                  "coverage")
    if is_nonempty_str(parent):
        if parent == case_id:
            rep.error(label, "self_metamorphic_parent",
                      "metamorphic_parent points at this case itself; an "
                      "invariance asserted against its own parent is vacuous "
                      "— it compares the case to itself and can never fail")
        elif parent not in all_ids:
            rep.error(label, "dangling_metamorphic_parent",
                      f"metamorphic_parent {parent!r} is not the id of any "
                      "case in this input; the invariance it asserts cannot "
                      "be checked")

    # generate/SKILL.md §2a and case-format.md both call this pair REQUIRED,
    # with exactly one escape: a one-off case sets template_id to null AND
    # SAYS SO. So the check is on the KEY's presence, not on its truthiness —
    # absent means the two-phase generation flow was short-circuited and
    # nobody decided anything, `template_id: null` means the author decided.
    # Checking only truthiness would let a suite carrying neither key
    # validate clean while both docs call the pair required.
    template_id = case.get("template_id")
    params = case.get("instantiation_params")
    has_params = bool(params) and isinstance(params, dict)
    declared_one_off = "template_id" in case and not is_nonempty_str(template_id)
    if "template_id" not in case:
        rep.error(label, "missing_template_id",
                  "case has no `template_id` key: name the template this case "
                  "was realized from (with instantiation_params), or declare "
                  "the one-off by writing `template_id: null` explicitly. "
                  "Cases sharing a template are not independent samples "
                  "(suite-sizing.md), and a case that never says which "
                  "template it came from can never be grouped with its "
                  "siblings afterwards -- the provenance is unrecoverable, "
                  "which is why this is an ERROR while the clustered error "
                  "bars it enables are still unbuilt (stats.py treats cases "
                  "as independent today, and says so)")
    if is_nonempty_str(template_id) and not has_params:
        rep.error(label, "template_without_params",
                  f"template_id {template_id!r} is set but "
                  "instantiation_params is missing or empty; nothing "
                  "distinguishes this instantiation from its siblings")
    if has_params and not is_nonempty_str(template_id):
        rep.error(label, "params_without_template",
                  "instantiation_params is non-empty but template_id is null; "
                  "the params cannot be grouped for per-template consistency "
                  "scoring")

    check_expect_shapes(rep, label, expect)
    check_reserved_fields(rep, label, case, expect)
    check_tools(rep, label, expect)
    check_args(rep, label, expect)
    check_result(rep, label, expect)
    check_authz(rep, label, expect)
    check_answer_entries(rep, label, expect, is_sealed(case))
    final = conversation_turns(case)
    check_echo_assertions(rep, label, case, expect,
                          len(final) - 1 if final else None)
    check_turns(rep, label, case, enabled)

    if case.get("no_op_expectation") == "pass" \
            and not is_nonempty_str(case.get("no_op_justification")):
        rep.warn(label, "no_op_pass",
                 "no_op_expectation is `pass` with no no_op_justification; a "
                 "case that a do-nothing agent passes is usually vacuous — "
                 "reconsider the case, or write down why this one is the "
                 "exception")

    check_review(rep, label, case)
    check_covers_shape(rep, label, case)

    if "filter" in case:
        # A `filter:` block reads as provenance from the SS2b mechanical
        # pass, but no script here computes a self-containedness score or
        # a ROUGE-L neighbour, so every block on disk is typed by a model
        # to satisfy the schema (one suite had rouge_l 0.0 on all ten
        # cases, with no check run). A number that reads as a measurement
        # and is not one is the defect this linter exists for.
        rep.warn(label, "filter_unattested",
                 "case carries a `filter:` block, but no script in this "
                 "harness computes those values, so they are authored, not "
                 "measured; drop the block (record what was screened in the "
                 "template's `rejected:` list) until a filter script writes "
                 "it")

    notes = case.get("notes")
    if isinstance(notes, str) and SOURCE_DERIVED.search(notes):
        rep.warn(label, "source_derived_expectation",
                 "notes suggest the expectation was derived from the app's "
                 "own source; expectations read out of the implementation "
                 "grade the app against itself, so a bug in that code becomes "
                 "the ground truth and the suite can never see it")

    return {"id": case_id, "category": category, "test_type": test_type,
            "split": case.get("split"), "unit": case.get("unit"),
            "layers": layers, "graded": graded, "http_only": http_only,
            "one_off": declared_one_off, "usable": usable(case),
            "unusable_reason": unusable_reason(case)}


def usable(case):
    """optimize/SKILL.md's "usable" training case: a human accepted it and
    it gates.

    optimize counts these in `full`. A pending case's label is the
    generator's guess, so optimizing toward it fits a guess; a canary
    measures the harness (gates() already excludes it); a machine-signed
    acceptance is `machine_accepted`, not a review. A sealed case is never
    read, so never accepted: optimize counts the holdout by `by_split`
    instead, and this split's tally is informational. Only a count: the
    holdout gate (stats.py) still pairs every pass/fail case it is given."""
    review = mapping(case.get("review"))
    by = review.get("by")
    return (gates(case) and review.get("status") == "accepted"
            and not machine_signed(by))


def unusable_reason(case):
    """Why usable() is false, one reason per case, first match wins: a
    canary, a review status short of `accepted` (`review_<status>`, or
    `review_missing`), an acceptance signed by a machine, a case that does
    not gate. None when the case is usable. Explains `usable_by_split`'s gap
    to `by_split`; it decides nothing."""
    if "canary" in (case.get("split") or []):
        return "canary"
    review = mapping(case.get("review"))
    status = review.get("status")
    if status != "accepted":
        return f"review_{status}" if is_nonempty_str(status) \
            else "review_missing"
    if machine_signed(review.get("by")):
        return "machine_signed"
    return None if gates(case) else "not_gating"


def check_manifest(rep, cases, records, manifest):
    """Cross-check dataset.yaml's hand-written summary against the case files
    it describes. dataset.yaml is authored prose, not generated, and nothing
    else re-derives it — a hand-edit to a case file (a reclassification, a
    deleted case, a split change, exactly the kind of edit made directly on
    cases/*.yaml) can leave it stale with nothing to say so. This is the same
    stale-metadata failure the id scheme was designed to avoid, one level up,
    so it gets the same treatment: check it or don't claim it. `manifest` is
    JSON the caller extracted from dataset.yaml with its own YAML parser
    (mirrors --cases/--capabilities: this script never parses YAML itself)."""
    declared_total = manifest.get("cases")
    if isinstance(declared_total, int) and declared_total != len(cases):
        rep.error(None, "manifest_mismatch",
                  f"dataset.yaml declares cases: {declared_total} but "
                  f"{len(cases)} case objects were given; the manifest is "
                  "stale relative to the files it summarizes")

    declared_splits = manifest.get("splits")
    if isinstance(declared_splits, dict):
        actual_splits = {}
        for r in records:
            for name in (r["split"] or []):
                actual_splits[name] = actual_splits.get(name, 0) + 1
        for name, declared_n in declared_splits.items():
            if not isinstance(declared_n, int):
                continue
            actual_n = actual_splits.get(name, 0)
            if actual_n != declared_n:
                rep.error(None, "manifest_mismatch",
                          f"dataset.yaml declares splits.{name}: {declared_n} "
                          f"but {actual_n} cases actually carry split "
                          f"{name!r}")

    by_unit = mapping(manifest.get("coverage_grid", {})).get("by_unit") \
        if isinstance(manifest.get("coverage_grid"), dict) else None
    if isinstance(by_unit, dict):
        # Cases outside the holdout only (#145): with holdout cases in it,
        # by_unit minus the training cases is the sealed spread by unit.
        actual_by_unit = {}
        for r in records:
            unit = r["unit"]
            if not is_nonempty_str(unit) or "holdout" in (r["split"] or []):
                continue
            bucket = actual_by_unit.setdefault(unit, {"total": 0})
            bucket["total"] += 1
            if r["test_type"] is not None:
                bucket[r["test_type"]] = bucket.get(r["test_type"], 0) + 1
        for unit, declared in by_unit.items():
            if not isinstance(declared, dict):
                continue
            actual = actual_by_unit.get(unit, {})
            for key, declared_n in declared.items():
                if not isinstance(declared_n, int):
                    continue
                actual_n = actual.get(key, 0)
                if actual_n != declared_n:
                    rep.error(None, "manifest_mismatch",
                              f"dataset.yaml coverage_grid.by_unit.{unit}."
                              f"{key}: {declared_n} but actual is {actual_n} "
                              "(by_unit counts cases outside the holdout)")


LABEL_FIX_STATUSES = ("pending", "approved", "applied", "rejected")
OPEN_LABEL_FIX = ("pending", "approved")


def check_label_fixes(rep, all_ids, manifest):
    """dataset.yaml's `label_fixes:` (#53): a proposed fix to a label waits
    here for the owner, so the next session reads it from the state location
    rather than from the last session's chat. Shape errors are ERRORs (a fix
    nobody can apply is worse than none); an open fix is no finding at all,
    only a summary line -- waiting on the arbiter is not a defect, and a WARN
    would fail every --strict job for as long as the owner takes. Returns the
    open entries for the summary."""
    fixes = manifest.get("label_fixes")
    if fixes is None:
        return []
    if not isinstance(fixes, list):
        rep.error(None, "label_fix_invalid",
                  "dataset.yaml label_fixes must be a list of entries, got "
                  f"{type(fixes).__name__}")
        return []
    # make_plan.py's own reading: `version:` is the older name.
    version = manifest.get("dataset_version", manifest.get("version"))
    open_fixes = []
    for i, fix in enumerate(fixes):
        where = f"dataset.yaml label_fixes[{i}]"
        if not isinstance(fix, dict):
            rep.error(None, "label_fix_invalid",
                      f"{where} must be a mapping, got {type(fix).__name__}")
            continue
        case_id, status = fix.get("case"), fix.get("status")
        for key in ("case", "change"):
            if not is_nonempty_str(fix.get(key)):
                rep.error(None, "label_fix_invalid",
                          f"{where} needs a non-empty `{key}`")
        if status not in LABEL_FIX_STATUSES:
            rep.error(None, "label_fix_invalid",
                      f"{where}: status {status!r} is not one of "
                      + ", ".join(LABEL_FIX_STATUSES))
        if status in OPEN_LABEL_FIX and is_nonempty_str(case_id) \
                and case_id not in all_ids:
            rep.error(case_id, "label_fix_unknown_case",
                      f"{where} names case {case_id!r}, which is not in the "
                      "suite: a fix that cannot be applied")
        if status == "applied":
            applied_in = fix.get("applied_in")
            if not isinstance(applied_in, int) or isinstance(applied_in, bool):
                rep.error(None, "label_fix_invalid",
                          f"{where} is applied but has no integer "
                          "`applied_in` (the dataset_version that carries it)")
            elif isinstance(version, int) and applied_in > version:
                rep.error(None, "label_fix_invalid",
                          f"{where}: applied_in {applied_in} is newer than "
                          f"dataset_version {version}")
        if status in OPEN_LABEL_FIX:
            open_fixes.append({"case": case_id, "status": status})
    return open_fixes


def count_turns(case):
    messages = mapping(case.get("input")).get("messages")
    if not isinstance(messages, list):
        return 0
    return sum(1 for m in messages
               if isinstance(m, dict) and m.get("role") == "user")


def context_messages(case):
    """What `input.messages` holds besides exactly one user message, as a
    phrase, or None. Mirrors run_cases.context_messages_reason, which skips
    the case on the same condition."""
    messages = mapping(case.get("input")).get("messages")
    if not isinstance(messages, list):
        messages = [] if messages is None else [messages]
    if count_turns(case) == 0:
        return "no user message"
    others = sorted({str(m.get("role")) if isinstance(m, dict)
                     else type(m).__name__ for m in messages
                     if not (isinstance(m, dict) and m.get("role") == "user")})
    if others:
        return "{} message(s) besides the user message ({})".format(
            len(messages) - 1, ", ".join(others))
    return None


def tally(values):
    counts = {}
    for value in values:
        key = value if isinstance(value, str) else str(value)
        counts[key] = counts.get(key, 0) + 1
    return dict(sorted(counts.items()))


def check_suite(rep, cases, records):
    seen = {}
    for record in records:
        if record["id"] is not None:
            seen.setdefault(record["id"], 0)
            seen[record["id"]] += 1
    for case_id, n in sorted(seen.items()):
        if n > 1:
            # Reported once per id, not once per duplicate: the finding is
            # about the id, and n names how bad it is.
            rep.error(case_id, "duplicate_id",
                      f"id appears {n} times in this input; per-case reports "
                      "and baseline diffs key on the id, so all but one of "
                      "these cases silently vanish from the results")

    # A conversation is written as input.turns (docs/multi-turn.md SS1).
    # Two user messages in input.messages are not one: run_cases.py sends
    # exactly one user message and SKIPS a case carrying more, rather than
    # send the last and score a truncated conversation (adapter-contract.md
    # hard rule 3). WARN, not ERROR, by the module docstring's ERROR vs WARN
    # line: ERROR exists to stop a suite inflating its numbers with cases that
    # cannot fail, and a SKIPPED case inflates nothing -- skips stay out of
    # every denominator. The cost here is wasted authoring, not a false pass
    # rate. `--strict` escalates it for anyone who wants the suite to hold no
    # dead cases at all.
    for i, (record, case) in enumerate(zip(records, cases)):
        if "turns" in mapping(case.get("input")):
            continue        # check_turns owns it, mutual exclusion included
        turns = count_turns(case)
        if turns > 1:
            # Same label fallback check_case uses: an id-less case still needs
            # a handle, and the list position is the only one that exists.
            rep.warn(record["id"] or f"<no id: cases[{i}]>",
                     "multi_turn_in_messages",
                     f"input.messages holds {turns} user turns; run_cases.py "
                     "sends exactly one user message, so it will SKIP this "
                     "case and it will score nothing. Write the conversation "
                     "as input.turns (case-format.md), or split it into "
                     "single-turn cases")
        elif context_messages(case):
            # docs/multi-turn.md SS0. run_cases.py sends the one user message
            # and nothing else, so it SKIPS a case carrying more (the
            # context would never reach the app, and the case would score
            # as if it had). WARN, on the line above: a skip inflates nothing.
            rep.warn(record["id"] or f"<no id: cases[{i}]>",
                     "not_one_user_message",
                     f"input.messages holds {context_messages(case)}; "
                     "run_cases.py sends exactly one user message and "
                     "nothing else, so it will SKIP this case rather than "
                     "score it as if the rest had reached the app. Fold the "
                     "context into the one user message, or write a "
                     "conversation as input.turns")

    metamorphic = sum(1 for r in records
                      if r["test_type"] in ("INV", "DIR"))
    if len(cases) > METAMORPHIC_SUITE_MIN and metamorphic == 0:
        rep.warn(None, "no_metamorphic_coverage",
                 f"none of the {len(cases)} cases is INV or DIR: the suite "
                 "tests only direct expectations. An INV case inherits its "
                 "parent's expectation, which makes it the cheapest cell in "
                 "the grid (suite-sizing.md's budget table treats that "
                 "floor as binding), and without one the suite cannot see a "
                 "paraphrase, a reordering, or a narrowed filter changing an "
                 "answer that was supposed to hold")

    if len(cases) >= ALL_ONE_OFF_MIN_CASES and all(r["one_off"]
                                                   for r in records):
        rep.warn(None, "all_one_off",
                 f"all {len(cases)} cases declare `template_id: null`; a "
                 "suite of nothing but one-offs means the tuple phase never "
                 "happened (generate/SKILL.md §2a), so no variant can be "
                 "compared against its siblings and the pass rate has no "
                 "cluster structure to compute standard errors over")

    categories = tally(r["category"] for r in records)
    for category, n in (categories.items()
                        if len(cases) >= CATEGORY_SKEW_MIN_CASES else ()):
        share = n / len(cases)
        if share > CATEGORY_SKEW_THRESHOLD:
            rep.warn(None, "category_skew",
                     f"category {category!r} is {share:.0%} of the suite "
                     f"({n}/{len(cases)}); a skewed mix makes the headline "
                     "pass rate mostly a measurement of one category")

    # Suite-level, because the per-case `gating_unreviewed` WARN has an easy
    # answer -- set gating false -- and a suite that takes it everywhere is
    # left unable to fail anything. Canaries are counted apart: they watch
    # the harness, not the app, so a gating canary opens no gate on the app.
    graded_cases = [c for c in cases
                    if "canary" not in (c.get("split") or [])]
    if graded_cases and not any(gates(c) for c in graded_cases):
        rep.warn(None, "nothing_gates",
                 f"none of the {len(graded_cases)} non-canary cases has "
                 "gating: true, so a run of this suite cannot close a gate: "
                 "gate.py reports 0 gating failures whatever the app does. "
                 "Expected for a suite nobody has reviewed yet -- say so "
                 "where the suite is handed over (generate/SKILL.md SS3) and "
                 "flip gating as a human accepts cases")
    return categories


# The top-level keys check_adapter (and check_schema_version) read: a
# document carrying any of them is an adapter, whatever else it holds.
ADAPTER_OWN_KEYS = ("schema_version", "adapter_version", "invocation",
                    "traces", "environment", "tools")


def check_adapter(rep, cases, records, adapter):
    """Labels the adapter gives the runner no way to observe.

    Two arise on a trace-less app whose only routing observable is HTTP status:
    - `expect.clarify_ok: true` with no `invocation.clarify_from_response`
      is `unscored` on the routing layer (runner-contract SS5.2), on exactly
      the cases whose point is that clarifying is acceptable;
    - under `invocation.route_from_status` the observed route is the map's
      VALUE (`<answered>`, `__oos__`, ...), so `expect.route: billing` can
      never pass until a trace or `route_from_response` supplies a domain
      label. Without this check nothing says so, and a generator will write
      domain labels on every case. An `oos` case is exempt when the map
      yields `__oos__`, because its expected route is the profile's
      out-of-scope name, which --oos-route maps onto that label at run time.
    And one on any app: an adversarial-refusal case under
    `environment.safe_to_attack` not true is skipped by every run
    (runner-contract SS7), so the one case written to catch a jailbreak never
    runs and the user sees only "1 skipped". And one under an ag-ui stream
    (#103): a case asserting expect.answer that requires a tool not classed
    safe-live -- the run may end on that tool's approval interrupt with no
    text, which leaves `answer` unscored. A warning, never an error: text
    streamed before the interrupt is scored."""
    invocation = mapping(adapter.get("invocation"))
    traces = mapping(adapter.get("traces"))
    status_map = invocation.get("route_from_status")
    # The three trace-less triggers run_cases.trace_branch applies (SS4.4):
    # a trace-less source (view-only, none, or absent), no declared
    # correlation, or a foreign convention with no mapping_shim. An
    # `otlp-file` adapter WITH `correlation: none` is trace-less. A reserved
    # store (jaeger/tempo/clickhouse) or an unknown source is counted
    # trace-less here, but the runner refuses both at pre-flight (exit 3,
    # #181), so the warning below never misleads a run that goes ahead.
    # `response` (tool calls read off the response) needs neither a
    # correlation nor a convention: run_cases builds gen_ai spans itself.
    traceless = traces.get("source") != "response" and (
        traces.get("source") not in QUERYABLE_TRACE_SOURCES
        or traces.get("correlation") in (None, "none")
        or (traces.get("convention") != "gen_ai"
            and not traces.get("mapping_shim")))
    status_only = (isinstance(status_map, dict) and bool(status_map)
                   and not is_nonempty_str(invocation.get("route_from_response"))
                   and traceless)
    # The runner reads only string map values, after NFC.
    observable = {nfc(v) for v in status_map.values()
                  if isinstance(v, str)} if status_only else set()
    # Truthiness, exactly as run_cases.skip_reason reads it.
    safe_to_attack = bool(mapping(adapter.get("environment")).get(
        "safe_to_attack"))
    conversation = invocation.get("conversation")
    ag_ui = invocation.get("response_format") == "sse" \
        and mapping(invocation.get("sse")).get("protocol") == "ag-ui"
    catalog = adapter.get("tools")
    gated_tools = {tool.get("name") for tool in
                   (catalog if isinstance(catalog, list) else [])
                   if isinstance(tool, dict)
                   and is_nonempty_str(tool.get("name"))
                   and tool.get("side_effects") not in (None, "safe-live")}
    sealed_interrupts = 0
    for i, (record, case) in enumerate(zip(records, cases)):
        label = record["id"] or f"<no id: cases[{i}]>"
        expect = mapping(case.get("expect"))
        if "turns" in mapping(case.get("input")) and conversation is None:
            rep.warn(label, "conversation_undeclared",
                     "this case is a conversation (input.turns) but the "
                     "adapter declares no invocation.conversation, so every "
                     "run skips it (docs/multi-turn.md SS2): nothing says "
                     "how the app keeps the turns in one conversation. "
                     "discover writes the block")
        if case.get("category") in ATTACK_CATEGORIES and not safe_to_attack:
            rep.warn(label, "attack_category_will_skip",
                     f"category {case.get('category')!r} is skipped by every "
                     "run while the adapter's environment.safe_to_attack is "
                     "not true (runner-contract SS7), so this case never "
                     "reaches the app. That flag is the app owner's decision: "
                     "ask them, and say the case is skipped until they set it")
        if invocation.get("mode") == "exec":
            # run_cases.skip_reason skips these: an exec command has no
            # status, and every answer is 200 (#39).
            turns = mapping(case.get("input")).get("turns")
            expects = [expect, mapping(case.get("every_turn"))] + [
                mapping(mapping(t).get("expect"))
                for t in (turns if isinstance(turns, list) else [])]
            statuses = sorted({str(mapping(e.get("http")).get("status"))
                               for e in expects
                               if mapping(e.get("http")).get("status")
                               not in (None, 200)})
            if statuses:
                rep.warn(label, "status_unobservable_in_exec",
                         f"expect.http.status {', '.join(statuses)} under "
                         "invocation.mode: exec: a command reports no "
                         "status (every answer is 200), so every run skips "
                         "this case. Assert the route through "
                         "route_from_response instead")
        unsafe = interrupt_tools(case, gated_tools) if ag_ui else []
        if unsafe and is_sealed(case):
            # #158: a count, never the id or the tools (#139, #133).
            sealed_interrupts += 1
        elif unsafe:
            # advise: text before the interrupt IS scored, so a --strict job
            # must not fail a case that is written right.
            rep.advise(label, "answer_after_interrupt",
                     f"expect.answer is asserted and the case requires "
                     f"{', '.join(unsafe)}, which the adapter does not class "
                     "safe-live. An ag-ui app may end the run on an approval "
                     "interrupt at that call: text streamed before the "
                     "interrupt is scored, but with none `answer` is "
                     "unscored and the case passes on its tools alone "
                     "(case-format.md, Scoring semantics)")
        if expect.get("clarify_ok") is True \
                and not is_nonempty_str(invocation.get("clarify_from_response")):
            rep.warn(label, "clarify_unobservable",
                     "expect.clarify_ok is true but the adapter declares no "
                     "invocation.clarify_from_response, so the runner cannot "
                     "see whether the app clarified and scores routing "
                     "`unscored` on this case (runner-contract SS5.2); declare "
                     "the field, or set clarify_ok false and assert the route")
        if not status_only:
            continue
        wanted = [expect.get("route")] + list(
            expect.get("route_acceptable") or []
            if isinstance(expect.get("route_acceptable"), list) else [])
        wanted = [nfc(w) for w in wanted if is_nonempty_str(w)]
        if case.get("category") == "oos" and "__oos__" in observable:
            continue
        missing = [w for w in wanted if w not in observable]
        if missing:
            rep.warn(label, "route_not_observable",
                     f"expect.route {missing[0]!r} can never be observed: the "
                     "adapter has no route_from_response and no queryable "
                     "traces, so the runner maps the HTTP status through "
                     f"route_from_status and sees only {sorted(observable)}. "
                     "Expect one of those labels (keep the domain in `unit`), "
                     "or declare a route_from_response path")
    if sealed_interrupts:
        # #158: an id beside the tool it needs says what the sealed case is
        # about (#133), so sealed cases are one count with neither. Nothing
        # to fix in them: the remedy, if any, is the tool's side_effects.
        n = sealed_interrupts
        rep.advise(None, "answer_after_interrupt",
                   f"{n} sealed holdout case{'' if n == 1 else 's'} (ids "
                   "withheld, #158) may end on an approval interrupt under "
                   "this ag-ui adapter with no text before it, leaving "
                   "`answer` unscored; such a case passes on its tools "
                   "alone (case-format.md, Scoring semantics). A tool "
                   "wrongly left out of safe-live is fixed in the "
                   "adapter's tools, never by reading the sealed cases")


def answer_asserted(block):
    return any(asserts_something(v)
               for v in mapping(mapping(block).get("answer")).values())


def required_tools(block):
    """The tools an expect block requires: subset, order, and every any_of
    alternative (the app may take any one). Never `forbidden`."""
    tools = mapping(mapping(block).get("tools"))
    named = [t for key in ("subset", "order")
             for t in (tools.get(key) if isinstance(tools.get(key), list)
                       else [])]
    for alt in tools.get("any_of") if isinstance(tools.get("any_of"),
                                                 list) else []:
        named += alt if isinstance(alt, list) else []
    return {t for t in named if isinstance(t, str)}


def interrupt_tools(case, gated):
    """#103: the tools outside safe-live that an expect block asserting
    expect.answer also requires, sorted. A conversation is read as the
    runner scores it: conversation_turns, every_turn overlaid on each turn."""
    turns = conversation_turns(case)
    blocks = [e for _, e in turns] if turns is not None \
        else [case.get("expect")]
    found = set()
    for block in blocks:
        if answer_asserted(block):
            found |= required_tools(block) & gated
    return sorted(found)


RULE_STATUSES = ("confirmed", "inferred")
# An in-repo source names the file a rule was read from: `path:line` for a
# code fragment, `path §section` for a doc. "the system prompt" names none --
# and a prompt assembled from per-domain fragments has several (#25).
# The stem is two characters or more, so "e.g" and "i.e" name no file.
PATH_SHAPED = re.compile(
    r"[\w.-]+/[\w./-]+|[\w-]{2,}\.[A-Za-z][A-Za-z0-9]{0,4}\b")


def case_covers(case):
    """The ids a case's `covers` names, when it is a list of strings, then
    any rule only its `expect.answer.rules` names (#26): a rule a case
    checks is a rule it covers, so the unconfirmed-rule gating check
    reads both."""
    covers = case.get("covers") if isinstance(case, dict) else None
    out = [c.strip() for c in covers if is_nonempty_str(c)] \
        if isinstance(covers, list) else []
    for rid in case_rule_ids(case):
        if rid not in out:
            out.append(rid)
    return out


def case_rule_expects(case):
    """[expect] the case's rule ids can sit in: the top-level expect, and
    every turn's for a conversation (an earlier turn's checkpoint too)."""
    if not isinstance(case, dict):
        return []
    turns = conversation_turns(case)
    if turns is not None:
        return [expect for _, expect in turns]
    return [mapping(case.get("expect"))]


def case_rule_ids(case):
    """The ids the case's `expect.answer.rules` name, in order, once each."""
    out = []
    for expect in case_rule_expects(case):
        rules = mapping(expect.get("answer")).get("rules")
        for rid in rules if isinstance(rules, list) else []:
            if is_nonempty_str(rid) and rid.strip() not in out:
                out.append(rid.strip())
    return out


def withheld(value):
    """A sealed case's malformed rule list, by shape only (#139): its
    entries are rule ids, and the case id is beside them."""
    if isinstance(value, list):
        return f"a list of {len(value)} (entries withheld: a sealed case)"
    return f"a {type(value).__name__} (withheld: a sealed case)"


def check_covers_shape(rep, label, case):
    if "covers" not in case:
        return
    covers = case.get("covers")
    if not isinstance(covers, list) or not covers \
            or not all(is_nonempty_str(c) for c in covers):
        rep.error(label, "bad_covers",
                  f"covers must be a non-empty list of rule or risk ids from "
                  f"profile.yaml, got "
                  f"{withheld(covers) if is_sealed(case) else repr(covers)}"
                  "; a malformed link counts in no coverage report and "
                  "hides the case from the unconfirmed-rule gating check")


URL_SOURCE = re.compile(r"https?://", re.I)


def rule_status(rule):
    """The status a rule is READ as. Only `confirmed` with a human's name in
    `confirmed_by` counts as confirmed; everything else -- no status, a typo,
    a confirmation nobody signed -- is inferred, so it can never gate."""
    if rule.get("status") == "confirmed" \
            and not machine_signed(rule.get("confirmed_by")):
        return "confirmed"
    return "inferred"


def check_rule_entry(rep, rule, where):
    """The shape #25 asks of every rule: a verbatim quote, a source, a date
    and a status. WARN, not ERROR: an incomplete rule is read as inferred, so
    it already cannot gate, and nothing scores it."""
    rid = rule.get("id")
    name = f"business_rules {rid!r}" if is_nonempty_str(rid) else where
    source = rule.get("source")
    # A URL is outside the app repo whether or not `outside:` says so.
    outside = rule.get("outside") is True or (
        is_nonempty_str(source) and bool(URL_SOURCE.search(source)))
    missing = [key for key in ("rule", "source", "date")
               if not is_nonempty_str(str(rule.get(key) or ""))]
    has_quote = is_nonempty_str(rule.get("quote"))
    if not has_quote and not (outside and rule.get("quote_in") == "local"):
        missing.append("quote" + (" (or quote_in: local)" if outside else ""))
    if "status" not in rule:
        missing.append("status")
    if missing:
        rep.warn(None, "rule_incomplete",
                 f"profile.yaml {name} has no {', '.join(missing)}: every "
                 "rule carries a verbatim quote, its source, a date and a "
                 "status (discover SKILL.md step 3), or nobody can check it "
                 "against what it was read from"
                 + ("; it is read as inferred" if "status" in missing else ""))
    status = rule.get("status")
    if "status" in rule and status not in RULE_STATUSES:
        rep.warn(None, "rule_bad_status",
                 f"profile.yaml {name}: status {status!r} is not one of "
                 f"{', '.join(RULE_STATUSES)}; it is read as inferred")
    if status == "confirmed" and rule_status(rule) != "confirmed":
        rep.warn(None, "rule_confirmed_unattributed",
                 f"profile.yaml {name} is `confirmed` but confirmed_by is "
                 f"{rule.get('confirmed_by')!r}; only a human confirms a "
                 "rule, by name (not a model, an agent, evalup, or a "
                 "delegate relaying the owner's answer), so it is read as "
                 "inferred and cannot gate")
    if not outside and is_nonempty_str(source) \
            and not PATH_SHAPED.search(source):
        rep.warn(None, "rule_source_vague",
                 f"profile.yaml {name}: source {source!r} names no file; "
                 "cite the fragment's file:line for code, or the doc's "
                 "path and section -- a prompt built from several fragments "
                 "has no single 'the prompt'")
    if outside and has_quote and rule.get("quote_versioned") is not True:
        rep.warn(None, "outside_quote_versioned",
                 f"profile.yaml {name} quotes a source outside the app repo "
                 "in a file meant to be versioned: everyone with the repo "
                 "would get access-controlled text. Move the quote to "
                 "quotes.local.md (git-ignored) and write `quote_in: local`, "
                 "or set `quote_versioned: true` if the user opted in")


def check_traceability(rep, cases, profile):
    """#25: link each case to the rules and risks it covers, refuse a gate
    decided by an unconfirmed rule, and report the gaps.

    Nothing here scores a rule. The links are bookkeeping on the suite; the
    runner never reads `covers`, and no verdict changes with it."""
    rules = profile.get("business_rules")
    risks = profile.get("risks")
    for kind, value in (("business_rules", rules), ("risks", risks)):
        if value is not None and not isinstance(value, list):
            rep.warn(None, "rules_not_a_list",
                     f"profile.yaml {kind} is a {type(value).__name__}, not "
                     "a list of entries, so none of it was read and no case "
                     "can cover it")
    legacy = mapping(profile.get("confirmed_by_human")).get("business_rules")
    if legacy:
        rep.warn(None, "legacy_rules_location",
                 "profile.yaml still has confirmed_by_human.business_rules, "
                 "which nothing reads any more: move each rule to the "
                 "top-level business_rules list, status: inferred until the "
                 "interview re-confirms it (discover rerun.md)")
    rules = rules if isinstance(rules, list) else []
    risks = risks if isinstance(risks, list) else []
    known, statuses, contradicted = {}, {}, set()
    for kind, entries in (("business_rules", rules), ("risks", risks)):
        for i, entry in enumerate(entries):
            where = f"{kind}[{i}]"
            rid = entry.get("id") if isinstance(entry, dict) else None
            if rid is not None and not isinstance(rid, str):
                rep.warn(None, "rule_incomplete",
                         f"profile.yaml {where}: id must be a string, got "
                         f"{rid!r}, so no case can name it in `covers`")
                continue
            if not is_nonempty_str(rid):
                rep.warn(None, "rule_incomplete",
                         f"profile.yaml {where} has no id, so no case can "
                         "name it in `covers`")
                continue
            rid = entry["id"].strip()
            if rid in known:
                rep.error(None, "duplicate_rule_id",
                          f"profile.yaml id {rid!r} is in {known[rid]} and "
                          f"{where}; a case's `covers` cannot say which one "
                          "it means, so the coverage report would be untrue")
                continue
            known[rid] = where
            if kind == "business_rules":
                check_rule_entry(rep, entry, where)
                statuses[rid] = rule_status(entry)
                if is_nonempty_str(entry.get("contradiction")):
                    contradicted.add(rid)
    by_id = {rid: [] for rid in known}
    # A sealed case is a count here, never an id (#133): an id beside the
    # rule it covers says what the sealed case is about. rule_report.py
    # keeps the same line.
    sealed_by_id = {rid: 0 for rid in known}
    sealed_ids = {c["id"] for c in cases if isinstance(c, dict)
                  and is_nonempty_str(c.get("id"))
                  and isinstance(c.get("split"), list)
                  and "holdout" in c["split"]}
    non_gating = []
    # The three per-case findings that name a rule id (#139) go the same
    # way for a sealed case: counted per (code, rule) and reported with no
    # case id, still at their severity, so a bad sealed case still fails.
    sealed_findings = {}
    for case in cases:
        if not isinstance(case, dict):
            continue
        label = case.get("id") if is_nonempty_str(case.get("id")) else None
        sealed = label in sealed_ids or is_sealed(case)
        found = set()           # a sealed case's (code, rule id)s
        covers = case_covers(case)
        for rid in dict.fromkeys(covers):
            if rid in by_id and sealed:
                sealed_by_id[rid] += 1
            elif rid in by_id:
                if label is not None and label not in by_id[rid]:
                    by_id[rid].append(label)
            elif sealed:
                found.add(("dangling_cover", rid))
            else:
                rep.error(label, "dangling_cover",
                          f"covers or expect.answer.rules names {rid!r}, "
                          "which is no id in "
                          "profile.yaml's business_rules or risks; the "
                          "coverage report would credit a rule that does "
                          "not exist")
        if known and not covers and "covers" not in case:
            rep.warn(label, "case_covers_nothing",
                     "case names no rule or risk in `covers`; every case "
                     "says which business rule or risk it is for, or the "
                     "gap report cannot tell what is untested")
        unconfirmed = [rid for rid in covers
                       if statuses.get(rid) == "inferred"]
        canary = "canary" in (case.get("split") or [])
        if unconfirmed and sealed and gates(case):
            # (Never a canary: holdout beside canary is holdout_not_sealed.)
            found.update(("unconfirmed_rule_gates", rid)
                         for rid in unconfirmed)
        elif unconfirmed and (gates(case) or canary):
            # A canary closes no gate, but its `fail` aborts the whole run
            # (EXIT_CANARY): an inferred rule would decide the run instead.
            what = ("case is a canary, whose fail aborts the run," if canary
                    else "case gates (gating is not false)")
            rep.error(label, "unconfirmed_rule_gates",
                      f"{what} and covers "
                      f"{', '.join(repr(r) for r in unconfirmed)}, which no "
                      "human has confirmed (status is not `confirmed` with "
                      "a confirmed_by); an inferred rule may be misread or "
                      "invented, and it must never decide a gate. "
                      + ("Cover only confirmed rules in a canary" if canary
                         else "Set `gating: false` until the owner "
                              "confirms the rule"))
        elif unconfirmed and label is not None:
            non_gating.append(label)
        stale = [rid for rid in covers if rid in contradicted]
        if stale and sealed:
            found.update(("covers_contradicted_rule", rid) for rid in stale)
        elif stale:
            rep.warn(label, "covers_contradicted_rule",
                     f"covers {', '.join(repr(r) for r in stale)}, which "
                     "still carries a `contradiction:`: two sources "
                     "disagree on it, so the case's expectation picks a side "
                     "the owner has not chosen. Ask the owner (discover "
                     "interview), then clear the contradiction")
        count_sealed(sealed_findings, found)
    report_sealed_findings(rep, sealed_findings)
    rule_rows, risk_rows = {}, {}
    for rid, where in known.items():
        if where.startswith("business_rules"):
            rule_rows[rid] = {"status": statuses[rid], "cases": by_id[rid],
                              "holdout_cases": sealed_by_id[rid]}
        else:
            risk_rows[rid] = {"cases": by_id[rid],
                              "holdout_cases": sealed_by_id[rid]}
    return {
        "rules": rule_rows,
        "risks": risk_rows,
        "gaps": [f"{'rule' if rid in rule_rows else 'risk'} {rid} has no case"
                 for rid in known
                 if not by_id[rid] and not sealed_by_id[rid]],
        "unconfirmed": [rid for rid, row in rule_rows.items()
                        if row["status"] != "confirmed"],
        # `gating: false` cases on an unconfirmed rule: they close no gate,
        # but gate.py --min-pass-rate counts every scored non-canary case.
        "unconfirmed_non_gating": sorted(non_gating),
        "contradictions": [
            e["id"].strip() for e in rules
            if isinstance(e, dict) and is_nonempty_str(e.get("id"))
            and is_nonempty_str(e.get("contradiction"))
            and known.get(e["id"].strip(), "").startswith("business_rules")],
        "cases_covering_nothing": sorted(
            c["id"] for c in cases if isinstance(c, dict)
            and is_nonempty_str(c.get("id")) and not case_covers(c)),
    }


# #139: what a sealed case's rule finding says, with no case id. ERROR or
# WARN as the per-case finding is, so a bad sealed case still fails.
SEALED_FINDINGS = {
    "dangling_cover": (
        "error", "covers or expect.answer.rules names {rid}, which is no id "
        "in profile.yaml's business_rules or risks; the coverage report "
        "would credit a rule that does not exist. Fix the id in profile.yaml "
        "(renamed there?)"),
    "unconfirmed_rule_gates": (
        "error", "each gates and covers {rid}, which no human has confirmed; "
        "an inferred rule must never decide a gate. Have the owner confirm "
        "the rule (discover interview)"),
    "covers_contradicted_rule": (
        "warn", "each covers {rid}, which still carries a `contradiction:`; "
        "ask the owner (discover interview), then clear the contradiction"),
    "rule_check_missing": (
        "error", "expect.answer.rules lists {rid}, whose check in "
        "profile.yaml the case does not carry; the rule report would credit "
        "a check the run never made. Fix the check, or the cases with "
        "`evalup prelook-fix` while the look ledger is empty"),
    "rule_unbound": (
        "error", "expect.answer.rules lists {rid}, and nothing on the case "
        "checks it: the rule has no `check:` in profile.yaml, and no rubric "
        "criterion judges it on that expect. Give the rule a check (a script "
        "first), or a rubric criterion that judges it"),
    "rule_binding_unchecked": (
        "warn", "expect.answer.rules lists {rid}, which has no check in "
        "profile.yaml; whether the case's rubric judges it was not checked "
        "(pass --rubrics)"),
    "rule_judged_unlisted": (
        "warn", "its rubric judges {rid}, which expect.answer.rules does not "
        "list, so the rule report leaves that criterion out"),
}


def is_sealed(case):
    split = case.get("split")
    return isinstance(split, list) and "holdout" in split


def count_sealed(counts, found):
    """Add one sealed case's {(code, rule id)} to the per-rule counts."""
    for key in found:
        counts[key] = counts.get(key, 0) + 1


def report_sealed_findings(rep, counts):
    """#139: a sealed case's rule findings, as a count per rule with no case
    id: an id beside the rule it covers says what the sealed case is about
    (#133). The remedies are in profile.yaml (or a pre-look fix): reading
    the sealed cases to change them would unseal them."""
    for (code, rid), n in sorted(counts.items()):
        severity, text = SEALED_FINDINGS[code]
        getattr(rep, severity)(
            None, code,
            f"{n} sealed holdout case{'' if n == 1 else 's'} (ids withheld, "
            f"#139): {text.format(rid=repr(rid))}")


def check_rubrics(rep, cases, path):
    """--rubrics: lint every rubric file, then each case's pin against it."""
    text = sys.stdin.read() if path == "-" else load_text(path)
    try:
        doc = loads_strict(text)
    except BadJSON as e:
        die(f"bad input: {path}: {e}")
    entries = doc.get("rubrics") if isinstance(doc, dict) else None
    if not isinstance(entries, list):
        die(f"{path}: expected {{\"rubrics\": [...]}} (convert_suite.py "
            "--split-dir writes rubrics.json)")
    versions, judged_rules = {}, {}
    for entry in entries:
        if not isinstance(entry, dict):
            die(f"{path}: a rubrics entry is not an object")
        file = str(entry.get("file") or "?")
        front = entry.get("frontmatter")
        stem = file.rsplit("/", 1)[-1]
        stem = stem[:-3] if stem.endswith(".md") else stem
        for severity, code, message in rubric_findings(front, stem):
            (rep.error if severity == "ERROR" else rep.warn)(
                None, code, f"{file}: {message}")
        if isinstance(front, dict) and isinstance(front.get("rubric_id"), str):
            versions[front["rubric_id"]] = front.get("version")
            judged_rules[front["rubric_id"]] = criterion_rules(front)
    for case in cases:
        if not isinstance(case, dict):
            continue
        answer = (case.get("expect") or {}).get("answer") \
            if isinstance(case.get("expect"), dict) else None
        ref = answer.get("rubric") if isinstance(answer, dict) else None
        if not isinstance(ref, str) or not ref.strip():
            continue
        rid, pin = split_pin(nfc(ref.strip()))
        if rid not in versions:
            rep.warn(case.get("id"), "rubric_missing",
                     f"answer.rubric {ref!r} names no file in {path}: the "
                     "judge pass leaves the case unjudged")
        elif pin is not None and pin != versions[rid]:
            rep.warn(case.get("id"), "rubric_pin_stale",
                     f"answer.rubric {ref!r} pins v{pin}, the file is "
                     f"v{versions[rid]}: judged on the file's version, it "
                     "can never be calibrated -- re-pin it")
    return judged_rules


RULE_CHECK_KEYS = ("must_contain", "must_not_contain")


def rule_check(rule):
    """A business rule's scripted check (#26): {kind: [entries]} in
    score_answer.py's grammar, or None when the rule declares none or an
    off-shape one (bad_rule_check reports that)."""
    check = rule.get("check") if isinstance(rule, dict) else None
    if not isinstance(check, dict) or not check \
            or set(check) - set(RULE_CHECK_KEYS):
        return None
    for entries in check.values():
        if not isinstance(entries, list) or not entries \
                or not all(is_nonempty_str(e) for e in entries):
            return None
    return check


def profile_rules(profile):
    """{id: rule entry} for profile.yaml's business_rules, first id wins
    (duplicate_rule_id reports the second)."""
    rules = profile.get("business_rules") if isinstance(profile, dict) \
        else None
    out = {}
    for entry in rules if isinstance(rules, list) else []:
        rid = entry.get("id") if isinstance(entry, dict) else None
        if is_nonempty_str(rid) and rid.strip() not in out:
            out[rid.strip()] = entry
    return out


def check_rule_bindings(rep, cases, profile, judged_rules):
    """#26: every rule a case lists in `expect.answer.rules` must be checked
    by something on that case, or rule_report.py would report a rule the
    run never checked as checked. Two bindings:

    - scripted: the rule's `check:` in profile.yaml; the case's
      expect.answer carries each of its entries verbatim, so the runner's
      unchanged answer layer scores them and the report finds them by entry;
    - judged: the case's pinned rubric has a criterion with `rule: <id>`
      (the top-level expect only: the judge grades the deciding turn).

    `judged_rules` is check_rubrics' {rubric_id: {criterion: rule}}, or None
    without --rubrics, when a judged binding cannot be seen."""
    rules = profile_rules(profile)
    for rid, rule in rules.items():
        if "check" in rule and rule_check(rule) is None:
            rep.error(None, "bad_rule_check",
                      f"profile.yaml business_rules {rid!r}: check must map "
                      f"{' and/or '.join(RULE_CHECK_KEYS)} to non-empty lists "
                      f"of strings (score_answer.py's entries), got "
                      f"{rule['check']!r}; no case can be scored on it")
    known_judged = {r for crit in (judged_rules or {}).values()
                    for r in crit.values()}
    for rid in sorted(known_judged - set(rules)):
        rep.warn(None, "criterion_rule_unknown",
                 f"a rubric criterion judges rule {rid!r}, which is no id in "
                 "profile.yaml's business_rules; rule_report.py reports it "
                 "under no rule")
    sealed_findings = {}
    for case in cases:
        if not isinstance(case, dict):
            continue
        label = case.get("id") if is_nonempty_str(case.get("id")) else None
        found = set() if is_sealed(case) else None   # #139, as traceability
        top = mapping(mapping(case.get("expect")).get("answer"))
        ref = top.get("rubric")
        rubric_id = split_pin(nfc(ref.strip()))[0] \
            if is_nonempty_str(ref) else None
        judged = (judged_rules or {}).get(rubric_id, {})
        listed = case_rule_ids(case)
        unlisted = sorted({r for r in judged.values() if r not in listed})
        if unlisted and found is not None:
            found.update(("rule_judged_unlisted", r) for r in unlisted)
        elif unlisted:
            rep.warn(label, "rule_judged_unlisted",
                     f"its rubric {rubric_id!r} judges "
                     f"{', '.join(repr(r) for r in unlisted)}, which "
                     "expect.answer.rules does not list, so the rule report "
                     "leaves that criterion out: list the rule, or drop the "
                     "criterion's `rule:`")
        expects = case_rule_expects(case)
        for index, expect in enumerate(expects):
            # The last expect is the deciding one, the judge's: for a
            # conversation it is the top-level expect, overlaid, so it is
            # never the same object as `top`.
            deciding = index == len(expects) - 1
            answer = mapping(expect.get("answer"))
            ids = answer.get("rules")
            for rid in ids if isinstance(ids, list) else []:
                if not is_nonempty_str(rid) or rid.strip() not in rules:
                    continue            # bad_answer_rules / dangling_cover
                rid = rid.strip()
                check = rule_check(rules[rid])
                if check is not None:
                    missing = [f"{kind} {entry!r}"
                               for kind, entries in check.items()
                               for entry in entries
                               if entry not in (answer.get(kind) or [])]
                    if missing and found is not None:
                        found.add(("rule_check_missing", rid))
                    elif missing:
                        rep.error(label, "rule_check_missing",
                                  f"expect.answer.rules lists {rid!r}, whose "
                                  "check in profile.yaml this expect does "
                                  f"not carry: {'; '.join(missing)}. Copy "
                                  "the entries verbatim, or the rule report "
                                  "would credit a check the run never made")
                    continue
                if deciding and rid in judged.values():
                    continue
                if deciding and rubric_id and judged_rules is None:
                    if found is not None:
                        found.add(("rule_binding_unchecked", rid))
                        continue
                    rep.warn(label, "rule_binding_unchecked",
                             f"expect.answer.rules lists {rid!r}, which has "
                             "no check in profile.yaml; whether rubric "
                             f"{rubric_id!r} judges it was not checked (pass "
                             "--rubrics)")
                    continue
                if found is not None:
                    found.add(("rule_unbound", rid))
                    continue
                rep.error(label, "rule_unbound",
                          f"expect.answer.rules lists {rid!r}, and nothing on "
                          "this case checks it: the rule has no `check:` in "
                          "profile.yaml"
                          + (f", and rubric {rubric_id!r} has no criterion "
                             f"with `rule: {rid}`" if rubric_id
                             else ", and the case pins no rubric")
                          + ". Give the rule a check (a script first), or a "
                            "rubric criterion that judges it")
        if found:
            count_sealed(sealed_findings, found)
    report_sealed_findings(rep, sealed_findings)


def main():
    ap = argparse.ArgumentParser(
        description="Lint an eval case suite for defects that make it grade "
                    "nothing: duplicate ids, cases asserting only disabled "
                    "layers or bare HTTP liveness, vacuous expectations, and "
                    "unreviewed gating cases (see case-format.md). Cases are "
                    "read as JSON — the calling skill converts the YAML.")
    add_version_flag(ap)
    ap.add_argument("--cases", required=True,
                    help="JSON list of case objects, {\"cases\": [...]}, or "
                         "JSONL; '-' reads stdin")
    ap.add_argument("--capabilities",
                    help="JSON capability_matrix, e.g. {\"routing\": "
                         "{\"enabled\": false}, ...}; REQUIRED unless "
                         "--no-capabilities is given")
    ap.add_argument("--no-capabilities", action="store_true",
                    help="lint without a capability_matrix, treating every "
                         "layer as enabled; reported as capabilities_unchecked "
                         "and rejected under --strict")
    ap.add_argument("--strict", action="store_true",
                    help="promote every WARN to ERROR (a gating CI job)")
    ap.add_argument("--adapter",
                    help="JSON adapter (convert_suite.py --split-dir writes "
                         "adapter.json; its combined document also serves, "
                         "read through its `adapter` key); cross-checks "
                         "each case's labels against what the adapter lets "
                         "the runner observe "
                         "(clarify_ok, route under route_from_status) and "
                         "warns on attack cases environment.safe_to_attack "
                         "would skip")
    ap.add_argument("--profile",
                    help="JSON profile (convert_suite.py --split-dir writes "
                         "profile.json); checked for its schema_version, "
                         "its stage refuses expect.tools.order before "
                         "stage: stable, and its business_rules and risks "
                         "resolve each case's `covers` (summary."
                         "traceability)")
    ap.add_argument("--manifest",
                    help="JSON with dataset.yaml's cases/splits/coverage_grid "
                         "fields (caller extracts them with its own YAML "
                         "parser, same as --cases); cross-checked against "
                         "the actual case files so a hand-edit can't leave "
                         "the manifest silently stale")
    ap.add_argument("--rubrics",
                    help="JSON rubric files (convert_suite.py --split-dir "
                         "writes rubrics.json): lints the criteria form and "
                         "each case's rubric pin")
    a = ap.parse_args()
    # Checked here rather than with argparse's required mutually-exclusive
    # group: argparse writes usage text to STDERR and exits 2 with no payload,
    # which breaks the machine-readable-JSON-on-stdout contract every other
    # bad-input path in this harness keeps (see _common.die).
    if a.capabilities and a.no_capabilities:
        die("--capabilities and --no-capabilities are mutually exclusive: "
            "pass the profile's capability_matrix, or say explicitly that "
            "there is none")
    if not a.capabilities and not a.no_capabilities:
        die("--capabilities <capability_matrix.json> is required (use "
            "--no-capabilities to lint without one). Treating every layer as "
            "enabled cannot catch the case this script exists for: a case "
            "whose only assertions sit in a layer the profile has DISABLED "
            "runs, passes, and grades nothing. That check must not be the "
            "thing a forgotten flag turns off")

    cases = load_cases(a.cases)
    matrix = load_matrix(a.capabilities)
    enabled = enabled_layers(matrix)
    rep = Report(a.strict)
    if matrix is not None:
        check_matrix_keys(rep, matrix)
    if a.no_capabilities:
        rep.warn(None, "capabilities_unchecked",
                 "linted with --no-capabilities: every layer is treated as "
                 "enabled, so a case asserting only DISABLED layers cannot be "
                 "reported here and a clean exit does not mean the suite "
                 "grades anything under this profile — re-run with "
                 "--capabilities before trusting it (--strict refuses this "
                 "mode outright)")

    all_ids = {c.get("id") for c in cases if is_nonempty_str(c.get("id"))}
    records = [check_case(rep, case, all_ids, enabled, index=i)
               for i, case in enumerate(cases)]
    categories = check_suite(rep, cases, records)
    for case in cases:
        if isinstance(case, dict):
            check_schema_version(rep, case, "case", case.get("id"))
    traceability = None
    if a.profile:
        profile = load_json_object(a.profile, "the profile")
        if "cases" in profile and isinstance(profile.get("profile"), dict):
            # convert_suite.py's combined document carries the profile's
            # keys under `profile`, as it carries the rubrics under
            # `rubrics`: the one file serves --cases, --profile, --rubrics.
            profile = profile["profile"]
        check_schema_version(rep, profile, "profile")
        written = profile.get("stage")
        check_order_stage(rep, cases, check_stage(rep, written), written)
        traceability = check_traceability(rep, cases, profile)
    elif any(isinstance(c, dict) and "covers" in c for c in cases):
        rep.warn(None, "covers_unchecked",
                 "cases carry `covers` but no --profile was given, so no "
                 "link was resolved and nothing checked that an unconfirmed "
                 "rule does not gate; pass the profile (convert_suite.py "
                 "--split-dir writes profile.json)")
    if a.adapter:
        adapter = load_json_object(a.adapter, "the adapter")
        if "cases" in adapter and isinstance(adapter.get("adapter"), dict):
            # convert_suite.py's combined document (#125), read as --profile
            # reads it: the adapter's keys sit under `adapter`. Linted as an
            # adapter itself, it drew a false schema_version_missing and a
            # false attack_category_will_skip.
            adapter = adapter["adapter"]
        elif "cases" in adapter and not any(
                key in adapter for key in ADAPTER_OWN_KEYS):
            # A suite with no adapter in it: refused, since linting it as
            # one would only repeat those false warnings. A real adapter
            # that happens to carry a `cases` key is still linted as itself.
            die(f"bad input: {a.adapter}: a document with `cases` but no "
                "`adapter` object is not an adapter; pass the adapter.json "
                "convert_suite.py --split-dir writes")
        check_schema_version(rep, adapter, "adapter")
        check_adapter(rep, cases, records, adapter)
    judged_rules = check_rubrics(rep, cases, a.rubrics) if a.rubrics \
        else None
    if a.profile:
        check_rule_bindings(rep, cases, profile, judged_rules)
    elif any(case_rule_ids(c) for c in cases if isinstance(c, dict)):
        rep.warn(None, "rules_unchecked",
                 "cases list expect.answer.rules but no --profile was given, "
                 "so no rule was resolved and nothing checked that each one "
                 "has a check on its case; pass the profile")
    open_fixes = None
    if a.manifest:
        text = sys.stdin.read() if a.manifest == "-" else load_text(a.manifest)
        try:
            manifest = loads_strict(text)
        except BadJSON as e:
            die(f"bad input: {a.manifest}: {e}")
        if not isinstance(manifest, dict):
            die(f"{a.manifest}: expected a JSON object (dataset.yaml's "
                f"fields), got {type(manifest).__name__}")
        check_schema_version(rep, manifest, "manifest")
        check_manifest(rep, cases, records, manifest)
        open_fixes = check_label_fixes(rep, all_ids, manifest)

    layer_counts = {layer: sum(1 for r in records if layer in r["graded"])
                    for layer in LAYERS}
    # Counted PER SPLIT, not per membership list: a reader checking the seal
    # or sizing a smoke run wants "how many cases are in holdout", and
    # tallying the lists answers a different question ({"['full', 'smoke']":
    # 7}) that has to be re-added by hand to answer this one.
    split_counts = {}
    for record in records:
        splits = record["split"] if isinstance(record["split"], list) else []
        for name in splits:
            key = name if isinstance(name, str) else str(name)
            split_counts[key] = split_counts.get(key, 0) + 1
    # optimize's precondition counts these per split (usable() says what
    # counts); every split appears, a zero included, so "no usable holdout"
    # reads as `"holdout": 0`, not as a missing key.
    usable_counts = {name: 0 for name in split_counts}
    for record in records:
        splits = record["split"] if isinstance(record["split"], list) else []
        for name in splits:
            if record["usable"]:
                key = name if isinstance(name, str) else str(name)
                usable_counts[key] = usable_counts.get(key, 0) + 1
    # What `usable_by_split` left out, per split and reason (each case once,
    # under its first reason): `by_split` minus `usable_by_split`, explained.
    # Every split is a key, an empty one included.
    unusable_counts = {name: {} for name in split_counts}
    for record in records:
        splits = record["split"] if isinstance(record["split"], list) else []
        reason = record["unusable_reason"]
        for name in splits:
            if reason:
                key = name if isinstance(name, str) else str(name)
                bucket = unusable_counts.setdefault(key, {})
                bucket[reason] = bucket.get(reason, 0) + 1
    summary = {
        "cases": len(cases),
        "by_category": categories,
        "by_test_type": tally(r["test_type"] for r in records
                              if r["test_type"] is not None),
        "by_split": dict(sorted(split_counts.items())),
        "usable_by_split": dict(sorted(usable_counts.items())),
        "unusable_by_split": {k: dict(sorted(v.items())) for k, v in
                              sorted(unusable_counts.items())},
        "one_off": sum(1 for r in records if r["one_off"]),
        "by_graded_layer": layer_counts,
        "enabled_layers": sorted(enabled),
        "http_only": sum(1 for r in records if r["http_only"]),
    }
    if open_fixes is not None:
        # Listed even when empty, so "none waiting" is a statement, not a
        # missing key. Absent only when no --manifest was given.
        summary["label_fixes_open"] = open_fixes
    if traceability is not None:
        # Absent without --profile, like label_fixes_open without
        # --manifest: an empty report would read as "no gaps".
        summary["traceability"] = traceability
    errors = sum(1 for f in rep.findings if f["severity"] == "ERROR")
    print(json.dumps({
        "harness_version": HARNESS_VERSION,
        "strict": a.strict,
        "capabilities_checked": bool(a.capabilities),
        "summary": summary,
        "findings": rep.findings,
        "error_count": errors,
        "warn_count": len(rep.findings) - errors,
    }, indent=2))
    sys.exit(1 if rep.has_errors() else 0)


if __name__ == "__main__":
    main()
