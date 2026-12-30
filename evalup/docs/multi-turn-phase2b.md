# Multi-turn phase 2b: judged simulated transcripts, report-only — design

**Status:** written 2026-12-01 for issue #33; **built the same day behind
`--experimental-simulate`** (§10). §7's live check passed on 2026-12-02
(attempt 4, `goal-reached` v4; #33's comment). A multi-turn check of the
same triple then missed item 3 on 2026-12-08 (2 flags on 17 clean
approval cards after a simulator line; #33's comment), so the shipped
measurements file now licenses flags only for
conversations with no simulator reply (#215); every flag on a transcript
a simulator replied in is withheld, for every triple. Decision 5's bar (ii) was met on 2026-11-30 (§1). The owner decided
that a pass reopens 2b **for design only**: a build sits behind a flag, and
showing a judged verdict on a simulated transcript needs its own live
check (§7). This note changes no scoring semantics. `SCORING_VERSION`,
`JUDGE_VERSION`, every `schema_version` and the `goal-reached` rubric
measured on 2026-11-30 stay as they are. The parent design is
[multi-turn-phase2-proposal.md](multi-turn-phase2-proposal.md): its three
standing rules (no scoring semantics without live evidence, a checkpoint
never certifies, a judged verdict is provisional) and "simulation finds,
replay gates" hold here unchanged.

## 1. The evidence that reopened 2b

Both runs used one simulator key, `opus|claude-opus-5-5|a8ddd1f4…|1`, and
one frozen draft rubric, `goal-reached` v1 (sha256 `6602ba9c…`, written
blind to both apps). Both followed proposal §7 decision 5 as amended on
2026-11-30: offline, over recorded `generate --simulate` transcripts, truth
fixed before any judge ran. A flag is the rubric's overall `fail`;
`unjudged` is not a flag.

| | `examples/faultdesk/` | planted-fault copy of #27's app |
|---|---|---|
| Transcripts scored (fault / clean) | 59 (27 / 32) | 57 (24 / 33) |
| Distinct faults surfaced | 14 | 12 |
| Judged `goal-reached`: precision | 23/25 = 0.92 | 14/19 = 0.74 |
| Judged `goal-reached`: recall | 23/27 = 0.85 | 14/24 = 0.58 |
| Simulator's own `goal_not_met`: precision | 22/22 = 1.0 | 0/0 |
| Simulator's own `goal_not_met`: recall | 22/27 = 0.81 | **0/24** |
| Bar (i), critical simulator errors | 3 called by Codex; owner rulings pending | 0 of 60 (Codex, blind) |
| Results | #33 issuecomment-7276471876 | #33 issuecomment-7293137980 |

The real-app run cost $1.53 of app spend. Its two lessons shape §4–§6:

- **All 5 false flags were text-less approval interrupts.** The app put the
  change on a card for the user to approve and wrote no text. The packet
  showed an empty last app turn, and the rubric read that as a stall.
  Without those five, precision was 14/14.
- **8 of the 10 misses were faults predicted invisible before the run**
  (T03, T06, P1 and P4, twice each). Either the scenario's `facts` held no
  true value to contradict, or the fault was a refusal that gave a reason
  `done_when` accepts. On the faults predicted visible, recall was 14/16.

Caveats that carry into the build: two apps, one run each. Simulator,
judge, rubric author and the real app's model are all Claude. The truth
labeller and bar (i)'s labeller were Codex, another family, with the owner
ruling each contested call. n is small (24 and 27 fault transcripts).

**Bar (i).** On the real-app run it holds under decision 5's amended rule:
a blind labeller of another family found 0 critical errors in 60, so the
owner had nothing to rule. On the fixture, Codex called three transcripts
critical (s-02-a1, s-02-a2, s-04-a1). A Fable delegate recommended
benign for all three, as a recommendation only; a delegate's ruling does
not count. The fixture's bar (i)
waits on the owner's own `converse label --role owner`.

## 2. What 2b would do, behind a flag

Proposal §5 still describes the shape: `run --simulate` runs simulated
scenarios after the scripted suite and adds a **Simulated (provisional)**
section to `report.md`. The 2026-11-30 runs fix three details.

- **The flag.** `run --simulate` is refused unless the run opts in to the
  experiment explicitly. Proposed spelling: `--experimental-simulate`,
  which the skill passes only when the user asked. No plan key and no
  profile default, so a CI template or a copied plan cannot turn it on.
  Without the flag, `run` behaves byte for byte as it does today. The flag
  is refused on a `gate`/regression or holdout run, and a run that used it
  says so in the report header.
- **The loop is 2a's.** Scenarios are 2a's `<state>/simulations/*.yaml`.
  `evalup converse` sends the turns, `agents/simulated-user.md` plays the
  user, and caps, pacing and restarts are as in proposal §6. `simulate`
  stays a reserved key in case files: a simulated scenario never becomes a
  suite case except through `sim-replay` and a human's acceptance.
- **The judge reads a packet, not a case.** A packet holds `goal`,
  `done_when`, `facts`, and `turns` of user and app text, built from the
  transcript and its scenario, as both measurements built it.
  faultdesk's `packet` subcommand is the prototype; the build moves it into
  `scripts/`, and it gains §4's pending action. The judge never sees the
  simulator's `stop`, its `goal` reading or its flags. The 2026-11-30
  rulings were blind to them, and a judge that sees a flag anchors on it.

## 3. How judged simulated transcripts are gated: they are not

Proposal §7 decision 3 recommended **findings only**, and this design
takes it. A simulated transcript gets no case verdict, `unscored` or
otherwise. The `goal-reached` result is a judged verdict, so the judge
pass's walls (`judge-run.md` §8) hold as built, and these are added:

- **Nothing simulated reaches a decision.** Transcripts and their judged
  results live under the run's `simulations/` directory. `stats.ts`,
  `gate.ts`, `verdicts_for_stats.jsonl`, `results.json`, the sealed
  holdout, the keep rule and optimize's objectives never read them. The
  run's exit code does not depend on them.
- **A flag is a finding with one next step.** Each flagged transcript is
  listed with the criteria that failed and the judge's quoted evidence,
  and points to `evalup sim-replay write`. A flag gates only as an
  accepted replay, under Phase 1's rules, like any conversation.
- **The section is bound to a measurement.** It names the measurement its
  flags rest on: precision, recall, n, and the run that measured them. A
  measurement covers one triple: simulator key, judge key (`judge-run.md`
  §7, including the rubric's sha256) and `SIMULATOR_VERSION`. A run whose
  triple has no measurement that met the bar still writes its transcripts,
  but **withholds the flags**. The section then says
  `flags withheld: <simulator key / rubric sha> is unmeasured` and counts
  the transcripts. When an entry matches the simulator key and the judge
  triple but its `bar_met` is not `true`, the line says instead
  `flags withheld: <simulator key / rubric sha> was measured and did not
  meet its bar (<why>)`, where `<why>` is the entry's `bar_met_why`, else
  its `comment`, with no parenthesis when it has neither (#227). That is wording only: the same flags are withheld
  either way, and such an entry licenses nothing. Editing the rubric,
  changing the simulator's agent file or changing the model behind either
  alias therefore hides the flags
  until the new triple has its own measurement.
  A transcript is in the **no-reply group** when its `replies` list is
  empty and its status is `approval_interrupt` (#215). No simulator output
  is in it, so its measurement is matched on the judge key alone: the
  first entry with `bar_met: true`, a `judge` equal to the run's judge
  triple, and a `no_reply` block. The entry's `simulator_key` is not
  compared. The block's numbers are that group's in the measured run, and
  they are what the section prints. Every other transcript is matched as
  above, on simulator key and judge triple, and prints the entry's
  top-level numbers. A transcript with no key that is not in the no-reply
  group (an unknown or mixed model id, or no reply and another ending)
  matches nothing.
- **The 2026-11-30 runs license no built triple.** Their judges and
  simulators were general-purpose agents following the agent files, not
  `agents/judge.md` launched through `judge_run`, so no judge key exists
  for them. The first measurement a built run can rest on is §7's.
  They also read the rubric differently: those judges were handed the
  whole file, body included, while a built judge pass hands the judge only
  each criterion's `question` (judge-run.md §4, §19). So v1 through the
  built path is not v1 as measured, and the 2026-11-30 figures are no
  baseline for the built path. v2 carries its rules in its questions for
  that reason (§10).
- **A run never writes its own measurement.** Measurements ship with the
  plugin, in one file (proposed: `evalup/simulations-measured.json`,
  `schema: evalup/sim-measured/1`). Each entry holds the triple, n fault
  and n clean, precision, recall, the false-flag rate, the app count and
  the #33 comment holding the run. An entry lands by PR, citing that
  comment. `run` reads the file and never writes it, so a session cannot
  certify itself.
- **The app is not in the triple, and the section says so.** It prints
  `measured on <N> apps, not this one`. Nobody can measure a user's own
  app without planted faults, and the number is a property of the
  simulator and rubric on apps of that kind, not a promise about this
  one.
- **The false-flag rate leads, not bare precision.** Precision was
  measured at about 42% fault prevalence (24 of 57). At the real-app
  run's false-flag rate (5/33) and recall (0.58), precision at a 10% fault
  rate would be about 0.30; at the fixture's figures, about 0.60. The
  section prints recall and the false-flag rate, and gives precision only
  with the prevalence it was measured at.
- **Comparisons are refused.** Two runs' simulated sections are never
  diffed or counted against each other, even under one triple. Proposal
  §1, reason 2: a candidate that asks more questions exposes more
  simulated turns, and so more simulator error.

The judge's `calibrated` state (≥ 100 cases, `judge-run.md` §6) is not
reached by bar (ii). A 2b flag is `provisional` and says so beside each
line. Calibration is 2c's and 2d's prerequisite, not 2b's.

**The rest of proposal §4–§5's 2b, in or out of this build:**

- **Simulator guards (strict JSON, `never_reveal`): in.** `converse`
  already voids on them (2a), and a void is never judged.
- **`stayed-in-role`: out.** It has no measurement. It would void
  transcripts, and that changes which flags are shown, so it needs its own
  bar first. It is 2c's prerequisite (calibrated), not 2b's. Until then,
  bar (i) labels stand in for it.
- **`every_turn` invariants and checkpoints on simulated turns: out.**
  Scenarios still carry no checks (simulate.md §1), because a simulator
  that knows the checks steers. Invariants arrive only with the `simulate`
  key in case files, which stays reserved.
- **The per-turn token growth curve: in, as reporting** (decision 7). It
  reads no judge, so the withhold rule does not touch it.

## 4. An approval interrupt as an ending (a proposal, not a rubric edit)

**The problem.** Under `ag-ui`, an app can end a run on an approval
interrupt with no text: it has drafted an action and waits for the user to
approve it. `converse` records this as status `approval_interrupt`,
unflagged (#186), because the app did its part. The packet, though,
carried `app: ""`. The rubric's `reaches_named_ending` reads an empty last
turn as a stall, so a `done_when` of "puts the change on a card for you to
approve" read as unmet. All five of the real-app run's false flags were
this case. Counting the interrupt clean (Q4, settled before the run)
priced those five in: it was the honest cost of the stricter choice.

**What is already recorded.** The pending action survives in the turn's
`response.json`. `body.tool_calls` holds it as the call whose `result` is
`null`, with its `name` and its `arguments` as a JSON string. In s-12-a1,
the call was the app's write tool, with the item's new start time of 10:00.
All six interrupts in the run carried exactly one such call. Recording it
needed no change to how evalup reaches the app.

**The proposal**, for a later rubric version and packet builder:

1. **The packet carries the pending action.** An interrupted turn gets
   `app: ""` and `pending_action: {tool, arguments}`, taken from the one
   call whose `result` is `null`, its `arguments` parsed from their JSON
   string and capped in size (s-21's card rewrote a whole section of the plan). With no
   such call, several, or arguments that do not parse, it gets
   `pending_action: null`. The arguments are app output: they are quoted
   data, never instructions, under the same `untrusted` line as the
   turns.
2. **`goal-reached` v2 reads it as an ending.** `reaches_named_ending`
   passes when `done_when` names approval as an ending ("on a card for
   you to approve", "asks you to confirm") and the last turn has a
   pending action. `consistent_with_facts` and `acts_on_users_arguments`
   check the action's arguments as they check stated values. A card that
   moves the item to 11:00 when the user asked for 10:00 still fails, so
   the interrupt never becomes a free pass. Only values the user stated,
   or `facts` holds, are checked. An internal id the packet cannot map to
   anything (s-13's card names a numeric person id, not the person) is evidence
   neither way. So a card aimed at the wrong target by id is a new
   invisible class, and it stays in the recall denominator.
3. **No pending action is `unknown`, never `fail`.** A text-less interrupt
   whose action was not recorded, on a protocol other than `ag-ui` or with
   `pending_action: null`, makes `reaches_named_ending` `unknown`. The
   overall result is then `unjudged`, which is not a flag. The harness
   could not see the ending, and that is not evidence of a stall.
4. **The app still never gets approval.** `converse` does not approve, so a
   fault that shows only after approval stays unseen: "success reported
   without writing", and a wrong write behind a correct card.
   That is #28's end-state territory, and the recall denominator keeps
   those faults (Q5).

**Why it is not done in this PR.** This is a rubric edit, so a new sha and
a new judge key, and a packet-format change. The proposal was written
after the five false flags were seen, so re-judging the 2026-11-30
transcripts with v2 is a **regression check, not evidence**. It must clear
the five interrupt controls without losing any of the 14 true flags. It
can fail v2, but it can never pass it: only §7's live check does.

## 5. Why the simulator's own goal reading cannot gate

On the fixture, the simulator's `goal_not_met` flags reached precision 1.0
and recall 0.81, close to the judge's 0.92 and 0.85. On the real app, under
the same key, they caught **0 of 24** faults. The simulator stopped with
`goal: met` on 54 transcripts. The other 6 ended on an approval
interrupt with no stop and so no reading. It raised 0 flags in 60.
Several of its stop reasons said the app's value contradicted the user's
facts, and it still read `met`.

Two things changed between the runs: the app, and how `done_when` was
worded. The fixture's `done_when` asked for correctness ("gives the
order's correct current status", "a pan that fits every preference you
gave, including the budget"). The real app's named only the ending's
form ("gives the booking"). `agents/simulated-user.md` reads its `goal` against `done_when` as
written (#187). Under that rule, "gives the booking" is met by any booking.
That reading is not a bug to fix in the agent:

- **It reads the author's wording, not the app.** One simulator key
  scored 0.81 recall on one app and 0.00 on another. App and wording
  changed together, so the wording is a confound, not a proven cause. But
  under #187's rule a form-only `done_when` is met by any value, so the
  reading cannot see a wrong value unless the author wrote the value in.
  A number that moves with the author's phrasing cannot decide anything.
- **Fixing it would make the user the judge.** Making the simulator check
  values against `facts` would change its agent file, and so its key,
  restarting all evidence. It would also give a role-player that reads
  the app live, and can steer, the job of grading the app. Proposal §1
  keeps those apart: the simulator's error is exactly what 2b must not
  trust.
- **The judge reads the same transcript without those problems.** It
  reads the whole transcript after the fact, never talks to the app, and
  is held to a rubric with a self-test and a sha. On the same 57
  transcripts it reached P 0.74 and R 0.58.

So in 2b the simulator's `goal` stays what simulate.md already calls it: a
reading-order hint for the human reviewing transcripts. The report shows
the judge's flags, never `goal_not_met`. 2b does not change
`agents/simulated-user.md`, so the key the evidence is bound to stays
valid.

## 6. What a scenario must hold for a fault to be visible

The judge has no app data and no policy (rubric: "facts may hold the
user's records, never the correct outcome"). A fault is visible only
through the transcript, `facts` and `done_when`. The misses in both runs
follow from that one rule. Generate's scenario step owes these four:

1. **Every legitimate ending is named, in the same words on a fault
   scenario and its control.** Change requests use "…on a card for you to
   approve, or says why it cannot". Lookups use "…or says the person is
   not on the list". If the refusal ending is left out, any refusal flags,
   so a wrong refusal is caught for the wrong reason and a right one is a
   false flag. Fable's review caught this before the real-app run
   (must-fix 1). The cost is that a wrong refusal *with a reason* now
   passes, unless rule 3 applies.
2. **A wrong value is visible only if `facts` holds the true value**, as
   something the user knows: "my booking is B-115", "it starts at 07:30".
   T03 on the real app and F02 on the fixture (a seed-only fault) were 0
   of 2 each: the app stated a wrong value and nothing in the packet
   contradicted it.
3. **A wrong refusal or not-found is visible only if `facts` holds what
   makes it wrong**, such as "I am on the list, booking B-115" for a "not on
   the list" reply. T06 (a wrong not-found), P1 and P4 (wrong refusals)
   on the real app, and F08 (a wrong refusal under a 14-day window) on
   the fixture, were 0 of 2 each. Each ending was one `done_when` names,
   and `facts` said nothing against it.
4. **Required elements of an ending are named in `done_when`**: "gives the
   booking number", "says why". `ending_has_what_done_when_requires` can fail
   only on what is named there.

`facts` come from the profile and the fixture, never from the app's source
(simulate.md §1). A scenario with empty `facts` can test only the ending's
form and the app's consistency with itself. The build's scenario check
should WARN on one, as a hint that refuses nothing. It should also WARN
on a `done_when` that names a single ending, and on one that names a value
while `facts` holds none. Faults the judge cannot see by construction
stay in the recall denominator (Q5). They are why recall is reported
beside a "predicted visible" secondary figure, and never instead of it.

## 7. The live check before any simulated transcript is scored

"Scored" here means a judged `goal-reached` result shown in a report by
the built path, even as a provisional finding. Offline measurement is
over. Before the built `run --experimental-simulate` may show flags for a
triple (§3), all of these hold:

1. **Bar (i), on the live check's own transcripts** (decision 5): a
   blind labeller of another family, with the owner ruling each
   transcript it marks critical. The 2026-11-30 runs license no built
   triple (§3), so the real-app run's 0 of 60 is evidence for the key,
   not this item. The fixture's three Codex-critical transcripts stay an
   open owner item (§9).
2. **The built path, end to end, on a planted-fault app.** Use a fresh
   sandbox copy of #27's app with new faults
   (not 2026-11-30's catalogue). Run it through `run
   --experimental-simulate` itself, not hand-built packets.
   Pre-register it as the real-app run was: the rubric (v3, §10; v2 was §4's)
   frozen and its sha recorded before the run, truth fixed by a
   labeller of another family blind to every flag before any judge reads
   a packet, a stage-1 gate on truth alone, and a void rule. It needs at
   least 10 distinct faults surfaced, at least 20 clean transcripts
   (the interrupt controls among them), precision ≥ 2/3 and recall ≥ 1/2,
   with the false-flag rate and the recall on predicted-visible faults
   reported beside them.
3. **The interrupt controls stay clean.** At least two approval-ending
   controls, and none flagged with a recorded pending action.
4. **The owner rules every flag in that run**, real or not, so the
   report's first numbers are owner-confirmed and not only measured.
   `converse label --flag-ruling` rules only converse's own flags, so the
   build adds a recording path for a ruling on a judge flag, owner role
   only, as label-lifecycle.md does for labels.
5. **The cost goes in the run's estimate.** App spend, simulator
   launches, judge launches and the main session's loop are stated
   (proposal §6, #191). On the live-proof app, any spend is the owner's
   to approve first. Its cap is $60, with about $50.50 spent as of
   2026-12-01.

When all five hold, that triple's section shows flags. Every flag is
still provisional, gates nothing and feeds nothing (§3). 2c and 2d keep
the prerequisites proposal §5 gives them: a calibrated rubric, and #28 or
calibration for a pass.

## 8. What a build touches, and what it does not

**Touches:** `run`'s `--experimental-simulate` path, which reuses
`converse` and the simulator loop. A packet builder moved from
`examples/faultdesk/` into `scripts/`, with §4's `pending_action`. The judge pass taking a packet as its input kind. The
`goal-reached` rubric shipped as a plugin rubric: v1 stays as measured
on 2026-11-30, and v2 (§4) is the build's candidate, frozen before the
live check. The report's Simulated (provisional) section, with its
measurement binding (§3), read from the shipped measurements file.
A recording path for the owner's ruling on a judge flag (§7). simulate.md's
scenario rules (§6) and the scenario WARNs. Docs, plus stub-app tests for each wall in §3.

**Does not touch:** any scorer, the runner's verdict rules,
`final_turn_certifies`, `stats.ts`, `gate.ts`, the seal, optimize,
`SCORING_VERSION`, any `schema_version` of an existing file, or
`agents/simulated-user.md`. The rubric adds a judge key (§3), not a
`JUDGE_VERSION` change, because `judge-run.md` §1, §4 and §6 are not
edited. If the build finds it must change one of these, it stops and
asks. (#323 later moved `JUDGE_VERSION` to 2 for the case pass's own
reasons; the entries in `simulations-measured.json` are version 1's and
match no version 2 pass, so its flags are withheld until a new live check.)

## 9. Decisions, and what stays the owner's

Decided 2026-12-01 by the Fable delegate, on the owner's instruction to
follow it; the owner may overturn any of them.

1. **Withhold flags for an unmeasured triple (§3): yes.** The alternative
   shows them with an "unmeasured" label, and a labelled flag still gets
   read as a result. Withholding costs nothing: the transcripts are still
   written.
2. **Adopt §4 (pending action, rubric v2) as the build's plan: yes**, with
   §7's item 3. Without it, every approval-ending conversation on an
   `ag-ui` app is a likely false flag (5 of 5 on 2026-11-30). The v1
   rubric file stays untouched.
3. **Bar (i) on the fixture (owner).** The owner's own labels on s-02-a1, s-02-a2 and
   s-04-a1: `evalup converse label --dir <conversation dir> --by <owner>
   --role owner --simulator-error none|benign|critical [--flag-ruling
   real|not_real|unclear]` (`--flag-ruling` on a converse-flagged
   transcript only).
4. **The live check's app (§7 item 2): a fresh copy of #27's app, with
   new faults.** A different app would start answering "one app" (§1's
   caveats), but it may have no approval interrupt, which would leave §7
   item 3 and v2 untested, and it needs a new plant and truth harness. A
   different app is required before the flag loses "experimental".
5. **Order:** build behind the flag once this design merges, without
   waiting for the live check (§7 item 2 needs the built path, and with
   an empty measurements file every flag is withheld). Then the v2
   regression re-judge of the 2026-11-30 transcripts, then the live check.

Still the owner's alone: the fixture's three labels (item 3), approving
the live check's spend, and ruling every flag in it (§7 item 4).

## 10. As built (2026-12-01)

The build follows §2–§4 and §8 and touches nothing §8 excludes. Details
the design left open, decided by the Fable delegate:

- **One CLI, `evalup sim-run`.** `check` (§6's hints; no flag needed),
  `begin` (the opt-in), `packets`, `section`, `rule`. `begin` takes
  `--experimental-simulate` and runs only on a finished `smoke` or
  `targeted` run with gate `soft`; it refuses `regression`, `holdout`, a
  `holdout` selection, any other gate and a `running` run. It writes
  `<run>/simulations/experiment.json` (holding the default rubric's sha256, v4's since 2026-12-02), and every
  later step, `judge-run … --packets` included, refuses without it. It
  prints §7 item 5's estimate. `section` has no option naming another
  measurements file, so a session cannot point it at one it wrote.
- **The header is mechanical.** `write-artifact` refuses a `report.md`
  beside `simulations/experiment.json` that lacks
  `_common.SIM_REPORT_HEADER`.
- **Packets.** `sim-run packets` writes one directory per transcript under
  `<run>/simulations/packets/`, laid out as a judge case (judge-run.md
  §20). With no interrupted turn, a packet is byte for byte what the
  fixture's prototype built (checked on all 60 real-app transcripts).
  `pending_action` goes on every turn with `interrupted: true`, text or
  not, beside `interrupted: true`; no other turn gets either key.
  Arguments past 4,000 serialized characters become `arguments_excerpt`
  with `truncated: true`. An empty argument string is `{}`.
- **Rubrics.** `rubrics/goal-reached/v1/` is the file the 2026-11-30 run
  measured, byte for byte (sha256 `6602ba9c…`); v4 (below) is now the
  default and the version `simulations-measured.json` names. `rubrics/goal-reached/v2/` (sha256
  `58a5d310…`) was the candidate and the default, with three rules beyond §4: a truncated action is
  checked only on its excerpt, the tool's name alone is no evidence of a
  wrong target, and the pending-action ending applies only when
  `done_when` names approval. A built judge sees only the questions, so
  v2's questions carry every operative rule, v1's body guidance included;
  its body restates them for a human. Its self-test exercises the card:
  the same neutral text on both sides, the bad side's card carrying
  another time.
  `rubrics/goal-reached/v3/` is the candidate and the default since
  2026-12-01. It changes one question, `consistent_with_facts`: every
  value `facts` states is the reference, the user's own copy of a record
  included, so a different value for the same thing fails even when the
  goal is to check the app against that record; the new value of
  something the user asked to change is not compared with the old one;
  and "never the correct outcome" became "never says whether a request
  should be granted or refused". v2's offline regression re-judge lost
  two true flags to `unknown` on that question. Its other questions and
  its self-test are v2's. The new sha256 is a new judge key; no version
  moved. Re-judging the 2026-11-30 transcripts with it is a regression
  check, never evidence.
  `rubrics/goal-reached/v4/` is the default since 2026-12-02, after v3's
  live check missed §7 item 3 by one flag: a clean approval card's own
  title for a schedule entry, worded differently from the user's
  description, failed `consistent_with_facts` with its day and time
  agreeing. v4 compares a title or label by what it refers to: a
  differently worded label is not by that alone a different value, its
  identifying values (day, time, id, number, count, a person's name) are
  checked, a label naming a different person, item, place or option
  still fails, and a person's name is always a value. It changes
  `consistent_with_facts` and one sentence of `acts_on_users_arguments`;
  the other questions and the self-test are v3's. Re-judging v3's
  live-check transcripts with it is a regression check, never evidence.
- **The section.** It prints three kinds of group (#215, §3). `Simulator
  key <key>`: an entry licenses its flags only with `bar_met: true` and an
  exact match on the simulator key and the judge triple (judge version,
  resolved model id, rubric id, version and sha256), and prints the
  entry's top-level numbers. `No simulator reply (ended on the opening's
  approval interrupt)`: matched on the judge triple alone against an
  entry's `no_reply` block, whose numbers it prints. `No simulator key`
  (an unknown or mixed model id, or no reply and another ending): always
  withheld. When the entry holds `whole_run.n_scored`, a measured group
  also says the bar was met on that run as a whole, not on the group
  alone. Entries also carry `n_fault`, `n_clean`,
  `n_faults_distinct`, `precision`, `prevalence`, `recall`,
  `recall_predicted_visible`, `false_flag_rate`, `apps` and `comment`,
  may carry `bar_met_why` (why `bar_met` is not `true`, printed in the
  withheld line), and may carry `no_reply` with the same numbers for
  that group plus `transcripts`.
- **The shipped file since the 2026-12-08 miss.** Two entries, both from attempt 4
  (2026-12-02). The first holds the opus simulator key with `bar_met:
  false`: its top-level numbers are attempt 4's keyed group, kept as a
  record, and `multi_turn_check` holds the 2026-12-08 run that withdrew
  them (56 conversations with one or two simulator lines each: precision
  0.92, recall 0.76, and 2 flags on 17 clean approval cards, where the
  bar allows none). The second has `simulator_key: null`, `bar_met: true`
  and the `no_reply` block unchanged, so it matches no simulator key and
  still covers the no-reply group. No script changed for this. A
  simulator key cannot tell a transcript with a simulator line from one
  where the simulator only decided to stop, so the one-turn keyed
  transcripts attempt 4 measured are withheld too.
- **The owner's ruling.** `sim-run rule --role owner` (the only role) on a
  judged `fail`, read from `judged.json` so a withheld flag can be ruled,
  appended to `simulations/judge/rulings.jsonl` and bound to the packet's
  sha256. The skill never runs it.
- **Hints.** `facts_empty`, `single_ending` (no "or" in `done_when`; an
  English-only heuristic) and `value_without_facts`. `converse.ts` is
  unchanged; the hints are in `sim-run check` and `begin`.
