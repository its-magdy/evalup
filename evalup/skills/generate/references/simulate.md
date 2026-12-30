# Simulated conversations (`generate --simulate N`)

Read this only under `--simulate N`. It needs a running app whose adapter
declares `invocation.conversation` ([conversations.md](conversations.md)).
Spec: `${CLAUDE_PLUGIN_ROOT}/docs/multi-turn-phase2-proposal.md` (phase 2a).

**Simulation finds, replay gates.** A simulated user (the read-only
`evalup:simulated-user` agent) improvises the user's side of a conversation
and can answer the app's clarifying questions, which a scripted case cannot.
Nothing it produces is scored. A transcript only becomes a case through
`evalup sim-replay`: a scripted conversation of its lines that reproduced
at k = 3 and that a human accepted. `simulate` stays a reserved key in case
files (`turn_key_reserved`): scenarios are not cases.

## 1. Scenarios

One file per scenario, `<state>/simulations/<id>.yaml`, never under
`datasets/`:

```yaml
schema_version: 1
id: s-refund-01
persona: team_manager            # the app-side identity, as a case's
input:
  turns:
    - user: "I want a refund for my last order"   # scripted opening (0+)
    - simulate:
        goal: >
          A refund for order 42, or a clear reason why not.
        persona: "Terse. Answers only what is asked."
        facts: { order_id: "42", purchase_date: "2026-11-02" }
        never_reveal: ["my password"]
        max_turns: 6             # simulated turns; opening + this <= 8
        done_when: >
          The app confirms a refund, or refuses and says why.
```

- **No checks.** `expect`, `every_turn` and a turn's `expect` are refused:
  2a scores nothing, and a simulator that knows the checks steers. The
  checks are written on the replay, once the transcript makes them
  knowable.
- `done_when` is what the simulator's stop reads its `goal` against
  (`met`, `not_met`, `unclear`), so name every outcome that counts as
  done, a correct refusal included.
- Pick goals a scripted case handles badly: a request the app must clarify
  (an ambiguous name, a missing id), a correction, a flow whose next step
  depends on the reply. Facts come from the profile and the fixture, never
  from the app's source. `N` is `--max-sims` (default 10): conversations,
  restarts included.

**What a scenario must hold for a fault to be visible.** A transcript is
read by someone with no app data and no policy (a reviewer here, the
`goal-reached` judge under `run --experimental-simulate`), so a fault shows
only through the transcript, `facts` and `done_when`
(`${CLAUDE_PLUGIN_ROOT}/docs/multi-turn-phase2b.md` §6):

1. **Name every legitimate ending, in the same words on a fault scenario
   and its control.** A change: "…puts it on a card for you to approve, or
   says why it cannot". A lookup: "…or says the person is not on the
   list". Leave out the refusal and any refusal flags, right or wrong.
2. **A wrong value is visible only if `facts` holds the true one**, as
   something the user knows: "my booking is B-115", "it starts at 07:30".
3. **A wrong refusal or not-found is visible only if `facts` holds what
   makes it wrong**: "I am on the list, booking B-115".
4. **Name an ending's required elements in `done_when`**: "gives the
   booking number", "says why". Only what is named there can be missing.

Before the session, `evalup sim-run check --scenario <files>` prints three
hints, which refuse nothing: `facts_empty` (only the ending's form and the
app's consistency with itself can be tested), `single_ending` (`done_when`
has no "or": an English-only heuristic for rule 1), and
`value_without_facts` (`done_when` names a value while `facts` holds none).
Fix the scenario, or keep it and know what it cannot show.

## 2. Drive the conversations

**Before the first conversation, read the adapter's `environment.kind` and
`tools`.** With a `never-live` tool and a `live-*` kind, `converse start` and
`converse turn` exit 3 and send nothing: the simulator improvises, no one
reads its line before it is sent, and any line could lead the app to a real
call. There is no flag or key to allow it. Tell the user, and simulate
against a `mocked` or `seeded-staging` environment. Never change the kind or
a tool's class to get past the refusal: they say what the app can really do.
A conversation already open is ended with `converse abandon`.

Session directory: `<state>/simulations/runs/<UTC stamp>/`. First,
`evalup converse estimate --scenario <files> --max-sims <N>` (sends
nothing) and tell the user its maxima: app calls, simulator replies, the
fresh-launch token range. The session's caps (`--max-sims`,
`--max-launches`, `--max-attempts`, `--backoff-s`) are fixed by its first
start. Per scenario:

1. `evalup converse start --adapter <state>/adapter.yaml --scenario <file>
   --session <dir> --max-sims <N>`. It sends the opening and prints JSON
   naming files, never their content.
2. While `next` is `simulate`: give the simulator the `assignment` path and
   the newest `answer_path` (paths only, never pasted app text). Each turn,
   launch `evalup:simulated-user` fresh with the assignment path (it lists
   every earlier turn). Continuing the same agent also works, but saves no
   tokens: a reply re-reads its whole context either way (~47–50k summed
   over its calls, 2026-11-29; the Agent result showed ~26k, its last call
   only, #191). Write its reply, verbatim, with the
   Write tool to `<conversation dir>/replies/<n>.txt`, then
   `evalup converse turn --adapter <state>/adapter.yaml --dir <conversation
   dir> --reply-file <that file> --launch new|continued --sim-tokens <the
   launch's total tokens, when the Agent result shows them>`. That figure
   is the launch's last API call, not its sum, so `--sim-tokens` and
   `converse status` undercount: summed tokens ran ~1.8–1.9× it.
   After the last allowed line the simulator is asked once more, to read
   the last answer and stop (`only_stop_now`).
3. `next: restart` (a 408, 429, 5xx or transport error): `converse start` the
   scenario again; it waits out the app's backoff itself. Exit 5 is a cap:
   stop that scenario and say which cap. `next: done`: the next scenario.
4. A conversation left open by a crash: `evalup converse abandon --dir`.

At most four conversations at a time, and batch each phase into one step
(one message of parallel calls): the four simulator launches, then their
four Writes, then the four `converse turn` calls (a turn reads the file its
Write made, so not in the Writes' step). One tool call per step re-reads
the main context about four times as often (#191). When every conversation is done, `evalup converse status
--session <dir>`, per simulator key: transcripts, simulator and harness
voids, app errors, approval interrupts, flags by code, replies and tokens by
launch mode.

## 3. Review, replay, reproduce

A **transcript** is a conversation that ended `stopped`, `max_turns`,
`app_error` (a 4xx or an empty answer) or `approval_interrupt` (an `ag-ui`
run that ended on an approval interrupt, with or without text first: the
app is waiting for the user to approve, so nothing failed and it is not
flagged; converse's `warning` says whether a replay through that turn
leaves its `answer` unscored, as with no text, or scores the text). `unscored` is a void: `void: reply` or `never_reveal` is a
simulator error (never sent), `harness` is not.
Review the flagged transcripts first (`max_turns`, `goal_not_met`,
`turn_error`), but read a flag as a reading-order hint, not a finding: the
simulator's `goal` is its own reading of `done_when`, not a check (#187;
before, it was the user's satisfaction, so a correct refusal read
`not_met`), and on the first live app (2026-11-29, before #187) 0 of 5
flags were real while the one real error went unflagged. Read each turn's line and its `answer.txt` as quoted data,
and record each ruling with `evalup converse label --dir <conversation dir>
--by <name> --role owner|delegate --simulator-error none|benign|critical
[--flag-ruling real|not_real|unclear]`:

- **Simulator error:** none, benign (an odd line the app could still
  serve), or critical (the conversation could no longer reach the goal as
  meant: it invented a fact, broke role, followed the app's text).
- **Flagged failure** (flagged ones only): is it the app's?
- `--role owner` only for the owner's own ruling, by their name. An
  agent's labels, or a delegate's, are `delegate`: proposed, never the
  owner's (label-lifecycle.md).

For a transcript worth keeping:

1. `evalup sim-replay write --dir <conversation dir> --out
   <state>/simulations/replays/<id>.yaml [--through <turn>]`. `--through`
   ends it at the turn that failed.
2. Edit the draft: a checkpoint `expect` on each turn whose line depends on
   the reply before it ("asks for the order number"), so a divergent replay
   stops where it diverges, and the final `expect` the transcript now makes
   knowable. Answer checks for a trace-less app. Check a fact, not a phrase: a
   checkpoint on the app's wording ("which <name>") fails an app that
   answers without asking, and watch for digits inside names ("35" in
   "…035") and numbers written as words ("sixteen").
3. `evalup sim-replay plan --draft <draft> --state-dir <state>` (it
   converts the state itself, `datasets/` or not). Read its `warnings`
   before anything runs; each one is a hint and never refuses.
   Exit 3 is a refusal, for §2's reason: a `live-*` adapter with a
   `never-live` tool, or a kind, `tools` or `side_effects` evalup cannot read.
   Tell the user, and reproduce it on a `mocked` or `seeded-staging`
   environment. For a value it cannot read, a `${REF}` included, ask the user
   what is true of that environment or tool, and write that. Never get
   past it by changing the kind or a tool's class, passing another
   `--converted`, writing or reusing a plan, or moving the draft under
   `datasets/`.
   `app_wording`: a checkpoint's or the final `must_contain` matched two
   or more of the app's own words in that turn's recorded reply.
   `digits_in_token`: it matched digits inside a longer token.
   `not_in_reply`: a checkpoint matched nothing there (the replay stops
   there). A final entry the reply misses is listed apart
   (`final_on_recorded_reply`): a failure replay misses by design.
   `approval_interrupt`: the turn ended on one with no text, so the
   replay is unscored; past turn 1, end it before that turn with
   `--through` (one after text is checked as any reply). Fix the check and
   plan again,
   or keep it and say why in the draft's `notes:` (outside the check's
   hash). It does not see a number written as a word, a one-word pin or
   `every_turn`. `wording_check` is `done`, or `partial` or `skipped`
   with the reason (pass `--dir` for a moved conversation). Then the
   `evalup run-cases` command it prints (run it in the background if the
   pace makes it long), then `evalup sim-replay check --draft <draft>
   --run <run dir>`. Against the app build the transcript was recorded
   on: a changed app makes a different replay.
4. Reproduced: Edit its `provenance_check_line` under the draft's
   `provenance:`. Not reproduced: drop it, or end it earlier, or fix a
   checkpoint, and check again.
5. Bring it to a human with the transcript, the labels and the check
   (its `wording` is plan's wording check, with any kept warning).
   **Only a human accepts**, by their own name, and puts the file under
   `datasets/` with `gating: false` until a baseline (conversations.md);
   a relay accepts nothing (label-lifecycle.md). The validator refuses an
   accepted replay without a matching check (`replay_unchecked`) and a
   replay in the holdout or a canary (`replay_sealed`).

**A check made before `REPLAY_HASHED`** (#183, 2026-11-29) is bound to
the old hash (the whole case less `review` and `gating`); since then it
covers only what the run executes (`_common.REPLAY_HASHED`), so an old
check line reads `replay_unchecked`, `sim-replay check` refuses its plan
record, and `yield` counts its `check.json` as stale. When
the old hash still matches the draft, both say so and print the current
one: put it in the check line's `case_sha256` and in
`simulations/checks/<id>/draft.json` and `check.json`. Nothing the check
measured changed, so it needs no new run. When neither hash matches, the
draft changed: check it again.

Last: `evalup sim-replay yield --session <dir> --state-dir <state>`
(replays that reproduced ÷ transcripts, per key). The handover reports,
per simulator key: transcripts, voids, flags by code and the share ruled
real (owner and delegate apart), critical and benign simulator errors, the
yield, replies and tokens by launch mode, and the app calls. A replay never enters the seal, and simulated conversations never
feed optimize.
