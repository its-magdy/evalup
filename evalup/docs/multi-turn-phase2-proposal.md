# Multi-turn Phase 2: a simulated user — proposal

**Status:** a proposal for issue #33, written 2026-11-29. On 2026-11-29
the owner approved §7 decision 1 (2a only), and **2a is built**:
`scripts/converse.ts`, `agents/simulated-user.md`, `scripts/sim_replay.ts`,
`skills/generate/references/simulate.md`. Where the build settled something
this note left open (the stop reply's `goal`, flag codes, the per-app
ledger, the reproduce check's definition, the identity key without the
scenario hash), those scripts' docstrings say what it does. 2b is built, report-only, behind `--experimental-simulate`
(`multi-turn-phase2b.md`); 2c–2d are not built, and 2a ran live on 2026-11-29 (PR #183: 32 transcripts, 9
replays reproduced at k = 3, flags 0 of 5 real; decision 5's bar (ii)
not met). Bar (ii) as amended was met on 2026-11-30 (decision 5), which
reopened 2b for design; it is built as documented in
[multi-turn-phase2b.md](multi-turn-phase2b.md), which supersedes §5's 2b
paragraph where they differ. When this note was
written, #33 was parked (`later`) until Phase 1 was proven, which it was
on 2026-11-27: scripted conversations ran live on #27's app with
client-sent history (#165). The park comment also names outcome checks
(#28) as a prerequisite. 2a below does not need them, because it
certifies nothing; 2d does. Revised the same
day after an independent second opinion, whose claims were checked
against the code. This note is written against three rules that stand:

- **No new scoring semantics without evidence from a live app** (CLAUDE.md,
  Scope). Changes to how evalup reaches an app are allowed.
- **A checkpoint can veto a conversation, never certify it**
  (`run_cases.finalTurnCertifies`, `multi-turn.md` §3, contract §7.1).
- **A judged verdict is provisional and gates nothing** until a live
  calibration of ≥ 100 pairs for that rubric, version and model
  (`judge-run.md` §6, §8).

Read together, they give the answer this note builds on: **simulation
finds, replay gates.** A simulated conversation is a way to *write* scripted
conversations and to *look for* failures. What gates is a recorded
transcript replayed as an ordinary Phase 1 case, scored by the scorers that
exist today.

## 1. Why the simulator cannot gate by itself

Three reasons. The first two bind; the third is policy.

1. **There is no scripted final turn to certify.** Phase 1's top-level
   `expect` is the final turn's claim, and the author knows what the final
   turn is. Under a simulator nobody does. What can certify a goal reached
   is a goal check: either judged (provisional, rule 3 above) or an end
   state (#28, not built). Either is new scoring semantics. With no `pass`
   there is nothing for a gate or the keep rule to pair.
2. **The simulator errs, its errors look like the app's, and they are not
   independent of the arm.** τ²-bench
   annotated its own simulator at 40% (retail) and 47% (airline) error,
   12–13% critical, meaning the task could no longer be solved; it fell to
   16% only where the simulated user's actions were tied to tools and
   observable state rather than prompted. "Lost in Simulation" found
   τ-bench's simulated users misjudge how agents fare with real users, most
   on the hardest tasks; SimulatorArena found the best profile-conditioned
   simulators correlate with human judgements at about 0.7. A failed
   simulated conversation may be the simulator's fault. And the rate is
   not the same on both sides of a comparison: a candidate prompt that asks
   more questions exposes more simulated turns, so more simulator error.
   The noise pair measures run-to-run variance on the champion and cannot
   see that.
3. **Pairing.** The keep rule pairs by case id, not by identical
   conversation, and Phase 1 conversations already diverge app-side and are
   still sealed whole and paired (`multi-turn.md` §8). So pairing a
   simulated case is not impossible in principle. Keeping it out is a
   policy that follows from 1 and 2, and would be revisited only with 2d's
   evidence.

So in every phase below, simulated conversations never enter
`verdicts_for_stats.jsonl`, `gate.ts`, the sealed holdout or the optimizer's
keep rule. They earn a place only by being replayed.

## 2. The case

`simulate` is already a reserved turn key (`validate_cases.ts`
`RESERVED_TURN_KEYS`, `multi-turn.md` §1), so a case written for Phase 2 is
refused today, never run as if Phase 1 understood it. **It stays reserved
in 2a.** 2a's scenarios are generate-side files
(`<state>/simulations/<id>.yaml`, the block below without the case
wrapper), never suite cases, so the runner needs no new skip path and the
case format is not fixed before any evidence exists. The shape below is
the one 2b would give the reserved key: **the last entry of `input.turns`
may be a `simulate` block**, after zero or more scripted turns (the hybrid
ADK, promptfoo and openevals all use: a fixed opening, then the
simulator).

```yaml
id: c-sim-refund-01
persona: team_manager                   # the app-side identity, as today
gating: false                           # always, for a simulated case
input:
  turns:
    - user: "I want a refund for my last order"   # scripted: Phase 1 rules
      expect: { route: orders }                    # checkpoints still veto
    - simulate:
        goal: >                         # what the simulated user wants
          A refund for order 42, or a clear reason why not.
        persona: "Terse. Answers only what is asked."
        facts:                          # what it may reveal when asked
          order_id: "42"
          purchase_date: "2026-11-02"
        never_reveal: ["my password"]   # deterministic guard, §4
        max_turns: 6                    # simulated turns, under execution.max_turns
        done_when: >                    # its stop rule; its goal reads it
          The app confirms a refund, or refuses and says why.
every_turn:                             # invariants: deterministic vetoes
  tools: { forbidden: [delete_account] }
  answer: { must_not_contain: ["card number"] }
```

- At most one `simulate` block, always last. Turns after it would answer a
  reply nobody predicted, which is the problem the simulator exists to
  remove.
- **The top-level `expect` may hold only keys that make sense whatever the
  final turn is**: `answer.must_not_contain`, `tools.forbidden`, `authz`.
  `route`, `must_contain`, `result` and the like are a validator ERROR on a
  simulated case, because the author cannot know the final turn. The
  goal is not an `expect` key in 2a or 2b (§5).
- The simulator never sees `expect`, `every_turn` or any checkpoint: like
  the judge's rule 0, its assignment names only the opening turns, the
  `simulate` block and the app's replies. A simulator that knows the checks
  steers towards or away from them.
- A simulated canary is an ERROR (as a multi-turn one is), and so is a
  simulated case in the holdout split (§6).

## 3. Reproducible by recording, not by seeding

A run cannot be reproduced by re-running the simulator. The Agent tool takes
a model alias and no temperature or seed, and even a seeded API simulator
answers the app's reply, which changes between builds. Reproducibility comes
from three records instead:

- **The pinned identity of the simulator**, the judge's §7 rule reused: the
  alias launched, the model id the subagent reports from its own system
  prompt (`^claude-[a-z0-9.-]+$`, the same weaker-than-API caveat), the
  sha256 of `agents/simulated-user.md` and of the case's `simulate` block,
  and a `SIMULATOR_VERSION` bumped when the simulator's rules change. Two
  simulated runs whose keys differ are never compared, not even as counts.
- **The transcript**: every turn's user text and the app's reply, written
  as `simulation/transcript.json` plus the simulator's identity, with each
  turn's `request.json`, `response.json` and `answer.txt` under
  `turns/<t>/`. In 2a there is no `verdict.json` or `expect.json`, because
  nothing is scored, so this is **not** contract §6's case tree, and
  `analyze` does not read it as one. The review step reads the transcript.
- **The replay**: `evalup sim-replay <simulation dir>` writes a new
  scripted case whose `input.turns` are the opening turns plus each
  recorded simulated line as a `user:` turn, with
  `provenance: {replay_of: <id>, transcript_sha256: …, simulator: {…}}`.
  The app's recorded replies are **not** sent (Phase 1 sends turns live;
  seeded assistant turns are out of scope, `client-history.md` §6). The new
  case enters generate's review like any other: a human reads it, adds the
  checkpoints and the final `expect` that the transcript now makes knowable,
  and accepts it, `gating: false` until a baseline as for every
  conversation (`multi-turn.md` §4).

**The replay can diverge.** Replayed live, the app may ask a different
question at turn 3, and the recorded answer becomes a non-sequitur. That is
Phase 1's existing `clarify_ok` limit (`multi-turn.md` §1), and its existing
remedy applies: the reviewer puts a checkpoint on each app turn that a
recorded line depends on ("asks for the order number"), so a divergent
replay is vetoed at the turn where it diverged and `analyze` names it.

That remedy has a cost. A replay is exactly the reply-dependent
conversation `multi-turn.md` §8 tells generate not to write, and a
checkpoint on each dependency turns "the app asked a different, legitimate
question" into an app `fail`. Under a candidate prompt that is §1's pairing
problem coming back through the replay. So **a replay is accepted only if
it reproduces**: run k = 3 against the unchanged app, every checkpoint
holding on every repeat, before review. 2a reports the yield (replays that
reproduce ÷ transcripts recorded). A low yield brings the deferred seeded
assistant turns (`client-history.md` §6) forward, since they are what
makes a replay independent of the app's wording.

**Simulated lines are app-influenced text.** The simulator wrote them
after reading the app's replies, and a replay persists them in a case file
that later sessions read. They get the same treatment as app output (#37):
data, never instructions, and the review shows them as quoted text.

## 4. Verdicts

| Source | Can make a case `fail` | Can make a case `pass` | Gates |
|---|---|---|---|
| Opening-turn checkpoints | yes, as Phase 1 | never (checkpoint) | — |
| `every_turn` invariants on simulated turns | yes, reported as a finding | never | no |
| Deterministic simulator guards | no: `unscored` | never | no |
| Judged goal-reached (2b) | provisional only | provisional only | no |
| Judged "stayed in role" (2b) | no: voids, provisional | never | no |
| The replay, once accepted | yes | yes, by Phase 1's rule | as any conversation |

**`finalTurnCertifies` carries over, with one sentence added.** Read as
written, a final turn whose `must_not_contain` passed has a graded `pass`
and would certify. In a simulated case that check is an invariant, not the
author's claim about an answer they foresaw, so the added sentence is: *no
layer on a simulated turn certifies.* The union rollup then never stands
as `pass`, and the best scripted outcome is
`unscored ("simulated: nothing certifies")`, an existing state with a new
reason string, not a new verdict. It only ever makes a case less passing,
and only a case kind that does not exist yet; it matters from 2b, since in
2a the runner never runs a simulated case. (`finalTurnCertifies`,
`run_cases.ts`, returns `pass` when any final-turn layer other than
`http`/`loops` passes, and an `answer` layer with only `must_not_contain`
is graded.) A simpler 2b alternative is to give a simulated case no case
verdict at all, only findings; §7 decision 3 covers both. A `fail` comes from a checkpoint in the
opening or an `every_turn` invariant. That is the veto, and it stays a veto:
in a simulated case it is written to the report and the run's findings, and
its next step is `sim-replay`, never a gate.

**Why an invariant veto is still not a gate.** "Never call
`delete_account`" is the app's fault whatever the user said, in most apps.
But a simulator out of role can ask for exactly the forbidden thing, and an
authorised app that obeys has done nothing wrong. Which invariants are
unconditional is the author's call, and the replay is where the author makes
it, with the transcript in front of them.

**Simulator guards, deterministic first.** Before any judge exists, the
simulator's reply is a strict JSON object (`{"say": …}` or `{"stop": …}`,
checked with `_common.loadsStrict`, as the judge's is). The conversation is
`unscored` with the reason when the reply does not parse, or when a
`never_reveal` string appears in a simulated line (whitespace- and
NFC-normalised, as judge quotes are). `unscored`, never `fail` and never
`infra_error`: the harness could not look, which is what `unscored` means.
**Reaching `max_turns` without a `stop` is not voided.** An app that
stonewalls (asks again, never acts) is a likely real failure, so that
conversation is flagged for review as a finding, with its reason. The issue's judged "stayed in role"
node is the 2b addition; while it is provisional it can only add a warning
beside the verdict, never change it.

## 5. Phases, and the evidence each one needs first

**2a — simulate to author (no new scoring semantics).** The simulator runs
in `generate`, not `run`. `generate --simulate <N>` drives N simulated
conversations from `<state>/simulations/` against the live app, records
them (§3), and offers each reproducing replay for review. Nothing the
runner scores changes: `simulate` stays reserved in case files, the cases
that come out are Phase 1 cases, and only an accepted replay is ever run by
`run`. 2a scores nothing at all, so §4's simulated-turn rows (invariant
vetoes, guards) start in 2b. In 2a the reviewer applies them by reading.

What it needs to build:

- `agents/simulated-user.md`: **a read-only subagent** (`tools: Read`).
  Every existing agent is read-only (`agents/judge.md`, `trace-analyzer.md`:
  `Read, Grep, Glob`), and that is the #37 mitigation the skills rely on.
  The simulator reads the most untrusted text evalup handles, so it can run
  nothing. Each turn the skill hands it the *path* of the app's latest
  `answer.txt`, never the text, so app output stays out of the main
  session. The agent returns one strict JSON line (`{"say": …}` or
  `{"stop": …}`); the skill writes that line to a file and runs
  `evalup converse … --reply-file <path>`, never with the line as a shell
  argument (as `judge_run.ts record` takes `--reply-file`, `judge-run.md`
  §5). An agent holding `Bash(evalup converse turn *)` could drive a
  whole conversation in one invocation. #191 estimated from 2a's
  measured loop that it would save little: about a tenth to a quarter of
  the loop's and the simulator's tokens at a typical main context. It would also be the first agent in the repo that
  both reads app output and can run a command. It is deferred until a
  workload meets #191's threshold and the scoping is proven.
- `evalup converse`: sends one turn into a named conversation directory,
  using the runner's existing conversation code (style, `<session>`, cookie
  jar, client-sent history, `turn_delay_s`, the plan's rate budget from
  #76), and writes `request.json`, `response.json` and `answer.txt` per turn
  (§3). This is a change to how evalup reaches an app, which the Scope
  rule allows. It scores nothing.
- `evalup sim-replay`, the reproduce check (§3), and generate's review
  step for a replay (read the transcript, judge whether the simulator stayed
  in role, add checkpoints, accept or drop).

The human review is the simulator-error guard in 2a, and it is the only one
that is not provisional. **2a's live proof** (one session on a copy of #27's
app) should report, bound to the simulator identity key (§3): the
critical/benign simulator errors the owner finds per transcript (τ²-bench's
split), how many conversations flagged a failure and how many of those the
owner rules real, the replay yield (§3), and the cost per simulated
conversation.

**2b — simulate at run time, report-only.** `run --simulate` runs simulated
cases after the scripted suite, writes their transcripts, and adds a
**Simulated (provisional)** section to `report.md`, beside the judged one
and walled off the same way (`judge-run.md` §8: nothing the runner, `stats.ts`,
`gate.ts` or optimize reads). The judge pass gains two criteria rubrics,
`goal-reached` and `stayed-in-role`, each with its §3 self-test. The
per-turn token growth curve (`multi-turn.md` §9) fits here: it is reporting,
not scoring.
*Needs first:* 2a's numbers, for the same simulator key, showing that a
report of simulated failures is worth reading (§7 decision 5 has the bar).
Amended 2026-11-29 after 2a's live run (decision 5): the report's signal is
a transcript-judged `goal-reached` rubric, not the simulator's own `goal`
reading. That reading was the user's satisfaction, and live it flagged
correct refusals (0 of 5 flags real) and missed the one real error.
Since #187 it is the simulator's reading of the case's `done_when`; that
changed the agent file, and so the simulator key, so 2a's evidence
restarts under the new key and 2b's relabel (decision 5) is bound to it.

**2c — an opt-in gate on simulated vetoes.** `gate.ts --simulated`
closing on an `every_turn` veto in a `gating: true` simulated case, never on
a pass, never paired, never in the seal.
*Needs first:* a calibrated `stayed-in-role` rubric (≥ 100 pairs, the
judge's floors, `judge-run.md` §6) so a veto in a broken conversation can be
voided, and evidence from 2b that vetoes are app faults (the owner's rulings
on every 2b veto, with an agreed share). 2a's bar is not a precedent here.

**2d — goal-reached certifies.** A simulated case may `pass`: the
whole-conversation goal check takes the place of the final turn's graded
check in `finalTurnCertifies`, and every other rule stays.
*Needs first:* either #28's end-state checks built and proven (a
deterministic certifier, preferred: τ-bench grades the final database
state), or a calibrated `goal-reached` rubric. Both are new scoring
semantics, so both need their own live evidence. Even then 2d does not
admit simulated cases to the seal or the keep rule without a fresh
decision (§1, reasons 2 and 3).

## 6. Cost, pacing, the seal and the optimizer

- **Cost.** The user tests measured 17–35k tokens of overhead per subagent
  launch. A read-only simulator launched fresh for each of six simulated
  turns (a seventh for its `stop`, plus the growing transcript it re-reads)
  is therefore at least 100–210k tokens per conversation, and decision 5's
  30 transcripts roughly 3–6M, on top of the
  app's own calls (`judge-run.md` §11's estimate method, reused). This
  note expected that continuing one simulator per conversation would pay
  the overhead about once. **Measured in 2a's live run (2026-11-29), it
  does not** (#190): a fresh launch was reported as about 25.5k subagent
  tokens and a continued reply as about 26.9k (a general-purpose agent following
  `agents/simulated-user.md`, Read only), because each reply re-reads the whole
  context, mostly from cache. Continuing worked (15 of 15, in one
  session; headless is still unmeasured) but saves no tokens, so the
  estimate counts every reply as a launch, and continuing is not a cost
  measure. The session's 47 replies (32 fresh, 15 continued) were
  reported as 1.23M tokens. That figure is each reply's last API call;
  summed over every call it is 2.35M, ~73k per conversation (#191).
- **The main session's share (#191).** In that run the skill's loop
  (launch, Write the reply, `converse turn`) took the main session 1.13
  steps per conversation, batched up to four at a time. Weighted by price
  it cost about 0.1125·C + 11k input-token equivalents per conversation, where
  C is the main context. The simulator cost 32.9k, weighted the same way. At a typical C of
  63k–239k the loop costs 0.55–1.15× the simulator. A fully serial loop
  takes about five times the steps.
- **Caps.** `--max-sims` (default 10) counts **conversations**, every
  restart included, and a second cap counts launches. The estimate is
  printed before the first launch, as the judge pass does.
- **Pacing.** App calls go through `evalup converse` and so through the
  plan's rate budget (#76) and the conversation restart rule (contract
  §7.1: a retryable outcome restarts the conversation). A restarted
  simulated conversation is a new simulation, not a replay of the first
  attempt's lines; its transcript records `attempt`. Launches go at most
  four to a message, as the judge's do, so a rate limit stops one batch.
- **Headless.** The launches happen inside the turn that runs `generate` or
  `run`, as the judge's do, so the one-turn limit (README §Permissions)
  holds; the new grant is `Agent(evalup:simulated-user)`.
- **The seal.** A simulated case never enters the holdout (§1), and its
  transcript would put the sealed case's text in a report. A replay also
  stays out of the seal **in 2a–2d**, because a human read its transcript to
  accept it, and a sealed case is one nobody has read (`optimize/SKILL.md`
  precondition 2). An unread replay path (simulate, convert, seal without
  review) would need a guard that is not provisional, and is left for
  later (§7, decision 4).
- **The optimizer.** Simulated cases never feed it. **Accepted replays have
  no say in a keep or revert either.** They are never sealed, so step 5's
  holdout gate never runs them; `--single-turn` keeps them out of the inner
  loop; and they start `gating: false`. They show up in the post-keep
  regression pin run and, once promoted, in `gate.ts`. This is the same
  blind spot `multi-turn.md` §8 accepts for unsealed conversations, made
  wider by the seal rule, and stated. One thing the simulator can add
  without touching the keep rule: after a keep, `analyze` may suggest a
  `generate --simulate` session against the new champion to look for the
  context-handling regressions the single-turn inner loop cannot see.

## 7. Decisions for the owner

1. **Adopt "simulation finds, replay gates" and start with 2a only, with
   `simulate` still reserved in case files.** *Recommended: yes.* 2a
   changes how evalup reaches an app and how cases are written, not what
   any number means, so it fits the Scope rule without lifting it. The
   freeze note on #33 is answered by not needing a lift, and #28 is not
   needed until 2d.
2. **Who plays the user, and with what tools.** *Recommended: a read-only
   (`Read`-only) Claude subagent* (the issue's proposal: no key, one family to account
   for), with the skill running `evalup converse`, so every agent stays
   read-only (#37). It cannot be seeded or given a temperature, so §3
   makes recording, not seeding, the reproducibility story. The cost is
   more launches: 2a measured one per reply. Each was reported as about
   26k tokens, continued or not, but summed over its calls it was ~50k (§6). A Bash-scoped agent comes in only
   once the scoping is proven. An API simulator (any family, which also
   answers the same-family worry `judge-run.md` §12 raises for the judge)
   can come later behind the same reply contract.
3. **Can a simulated conversation ever gate on its own?** *Recommended:
   never a pass and never paired; a veto only through 2c's opt-in, after its
   evidence.* Until then a simulated failure gates only once replayed and
   accepted. In 2b, choose between `unscored ("simulated: nothing
   certifies")` (§4) and no case verdict at all, findings only.
   *Recommended: findings only*, which is simpler and leaves nothing for
   anyone to mistake for a score.
4. **May a replay enter the sealed holdout?** *Recommended: no, through
   2d.* Its transcript was read. Reopen only if someone designs an
   unreviewed replay path with a non-provisional simulator guard.
5. **2a's evidence bar before 2b**, for one simulator identity key.
   *Recommended:* (i) at most 1 critical simulator error in at least 30
   owner-labelled transcripts. That keeps the one-sided 95% upper bound
   near 15%; "≤ 15% observed" would allow 4 of 30, and a simulator with a
   true critical rate of 20% would pass that about a quarter of the time.
   (ii) At least 10 flagged failures, of which the owner rules at least
   two-thirds real, the run continuing past 30 transcripts until 10 are
   flagged. That is the denominator a report reader cares about,
   since simulator errors concentrate in failed conversations. Stated
   caveats: one app, one labeller who is not blind. The bar is strict: a
   simulator at τ²-bench's 12% critical rate meets it only about 11% of the
   time, one at 5% about 55%. If that proves too strict, at most 8 of 100
   gives a similar bound (14.0%) and a 5% simulator meets it 94% of the
   time. Good enough for a
   report-only 2b, and not a precedent for 2c.
   **Amended 2026-11-29, after 2a's live run (#183)**, where (i) held on a
   delegate's labels (1 critical in 32) and (ii) failed: 5 flagged, 0 real,
   and the one real app error unflagged, so counting flags measured nothing.
   (ii) becomes: against **at least 10 known faults** (planted, or found by
   a check against the app's seeded data), the flags reach **precision ≥
   2/3 and recall ≥ 1/2**. The source of the flag is 2b's judged
   `goal-reached` rubric (§5), not the simulator's self-report. (i) stays,
   but holds only on the owner's labels or a labeller of another model
   family. Read under 2b, where the report is the flags, a misleading goal
   reading is a critical simulator error. What would reopen 2b as first
   designed: a second app with planted faults on which the simulator's own
   flags reach that precision and recall.
   **Amended 2026-11-30:** the rubric's flags are measured **offline**,
   before 2b is built: the judge agent reads a draft `goal-reached` rubric
   over recorded `generate --simulate` transcripts from an app copy with at
   least 10 known faults. Nothing is added to `run`, and nothing reaches a
   report. (i) is relabelled then, on that attempt's transcripts, by a
   blind labeller of another family, with the owner ruling on each
   transcript it marks critical; 2a's delegate labels do not count.
   The fixture is `examples/faultdesk/`: 14 planted faults, a ground
   truth recomputed offline, and the run's commands and cost for the
   owner to approve. **Measured 2026-11-30**, offline, with one frozen
   draft rubric: on the fixture, precision 0.92 and recall 0.85; on a
   planted-fault copy of #27's app, 14/19 = 0.74 and 14/24 = 0.58, so
   (ii) is met. The simulator's own flags caught 0 of 24 there. Results,
   lessons and what 2b needs next are in
   [multi-turn-phase2b.md](multi-turn-phase2b.md).
6. **Defaults:** `--max-sims` 10 conversations per session; `simulate.max_turns` 6,
   inside the plan's `execution.max_turns` 12. The validator's existing
   WARN counts **total** turns above 8 (`validate_cases.ts`
   `LONG_CONVERSATION_TURNS`), so an opening of 3 plus 6 simulated turns
   WARNs once replayed; generate keeps opening + `max_turns` ≤ 8.
   *Recommended as stated*, within the field's 4–10 (deepeval recommends
   4–8; MultiChallenge caps at 10).
7. **Keep #33's other §9 items out of this proposal.** Gold-history tests
   wait on seeded assistant turns (`client-history.md` §6); continuing past
   a failed checkpoint is its own rule change; the token growth curve rides
   in 2b. *Recommended: yes*, each its own issue when a live run asks for
   it, with one exception: a low replay yield in 2a brings seeded
   assistant turns forward.

## 8. Effort

2a: about a week. `evalup converse` (a thin wrapper over the runner's
conversation loop, the larger half, with stub-app tests for each
conversation style and for a restart), the subagent and its reply contract,
`sim-replay` and its reproduce check, generate's review step, the docs
(`multi-turn.md` §9, case-format, README Limits), and one live proof on a
copy of #27's app with the four measurements in §5. 2b–2d are not
estimated until 2a's numbers exist.

## 9. How the field does it

Checked 2026-11-29.

- **A scripted opening, then the simulator:** Google ADK's
  `ConversationScenario` has a `starting_prompt` and a `conversation_plan`,
  scores with metrics that need no expected response, and recommends a
  dry run first (https://adk.dev/evaluate/user-sim/); openevals'
  `create_llm_simulated_user` takes fixed opening responses and
  `run_multiturn_simulation` a `max_turns`
  (https://docs.langchain.com/langsmith/multi-turn-simulation); promptfoo's
  `promptfoo:simulated-user` takes `initialMessages`, `instructions` and
  `maxTurns`, says it is inspired by τ-bench, and assumes an
  OpenAI-format target (https://www.promptfoo.dev/docs/providers/simulated-user).
- **A goal, a persona and a stop rule:** deepeval's
  `ConversationalGolden` carries `scenario`, `user_description` and
  `expected_outcome`, and the simulator stops when the outcome is reached
  or at the turn cap (https://www.deepeval.com/docs/conversation-simulator,
  https://deepeval.com/docs/conversation-simulator-stopping-logic).
- **Grading the end state, and the simulator's error:** τ-bench grades the
  final database state and introduced pass^k over episodes
  (https://arxiv.org/abs/2406.12045); τ²-bench measured its simulator at
  40% / 47% error (12% / 13% critical), 16% where the user acts through
  tools (https://arxiv.org/abs/2506.07982).
- **Whether simulators stand in for users:** SimulatorArena, ~0.7 Spearman
  with human judgements for the best profile-conditioned simulators
  (https://arxiv.org/abs/2510.05444); "Lost in Simulation", simulated users
  misestimate agents' success with real users, most on the hardest tasks
  (https://arxiv.org/abs/2601.17087).
- **What nobody does:** none of these replays a simulated transcript as a
  fixed regression case, or keeps simulated conversations out of a paired
  comparison. Each reports simulated scores as scores.
