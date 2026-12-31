# Simulated transcripts at run time (`--experimental-simulate`)

Read this only when the user passed `--experimental-simulate`. It is
EXPERIMENTAL (#33 phase 2b): the design is
`${CLAUDE_PLUGIN_ROOT}/docs/multi-turn-phase2b.md`. Never pass the flag on
your own, never put it in a plan, a profile or a CI command, and never
suggest it to a user who did not ask.

**What it is.** After the scripted run (and its judge pass), the simulated
user plays 2a's scenarios against the app, the judge reads each transcript
with the `goal-reached` rubric, and `report.md` gets a **Simulated
(provisional)** section. A simulated transcript gets **no case verdict**.
Nothing here is in a pass rate, the gate, a baseline, `stats.ts`, the seal
or an optimize objective, and the run's exit code does not depend on it.
A flag is a finding with one next step, `evalup sim-replay write`: it gates
only as an accepted replay. Never compare two runs' simulated sections.

## Steps

1. **Begin.** Only on a finished `smoke` or `targeted` run (gate `soft`).
   `evalup sim-run begin reports/<run-id> --experimental-simulate
   --scenario <state>/simulations/<id>.yaml ... [--max-sims N]`. It refuses
   a regression or holdout run, a sealed selection and a running run: say
   so, and stop. It prints the session directory, the scenario hints
   (`facts_empty`, `single_ending`, `value_without_facts`: hints, never a
   refusal; quote them to the user) and the estimate: app calls, simulator
   and judge launches, and the main session's loop. Its tokens are
   undercounts (#191). `judge_refused` in it means no judge may read this
   run (judge-pass.md, "Refused"): say so, and that no flag can come of it.
   State it and ask before any spend, as run §2 does;
   on an app whose spend needs the owner's approval, never start without it.
2. **Converse.** For each scenario, the loop of
   `${CLAUDE_PLUGIN_ROOT}/skills/generate/references/simulate.md` §2,
   unchanged, with `--session` set to the printed session directory. A
   `converse start` that notes `judge-run will refuse to judge this run's
   conversations` was sent with an adapter no judge may read: one is enough
   to refuse the whole pass, so stop and tell the user before the next.
3. **Packets.** `evalup sim-run packets reports/<run-id>`. One judge
   input per transcript; a void is never judged. A turn that ended on an
   approval interrupt carries the action the app was waiting on.
4. **Judge.** The judge pass of [judge-pass.md](judge-pass.md), with
   `--packets` on every `judge-run` call and no `--rubrics` (the plugin's
   `goal-reached` v4 is the default): `evalup judge-run plan
   reports/<run-id> --packets`, then its self-tests and launches exactly as
   judge-pass.md steps 2–3 say (each `record_args` already carries
   `--packets`), then `evalup judge-run merge reports/<run-id> --packets`.
   Never pass `--calibration`: a simulated transcript is never calibrated.
5. **Section.** `evalup sim-run section reports/<run-id>`. Put its
   `header` line at the top of `report.md` and its `markdown` after the
   judged section, as printed. Apply the adapter's `data.may_contain_pii`
   redaction to its quotes. `write-artifact` refuses a `report.md` for this
   run without the header line.

## What the section says, and what you say

- **Flags are withheld** unless the plugin's measurements file
  (`simulations-measured.json`, shipped, read only) holds an entry that
  met the bar for this run's simulator key and judge key. It ships none
  for a simulator key: #33's multi-turn check of the opus simulator and
  judge with `goal-reached` v4 (2026-12-08) missed its bar, so every
  transcript a simulator replied in is withheld. The section says
  `flags withheld: <key> / rubric sha256 <sha> was measured and did not
  meet its bar (<why>)` for a triple whose matching entry has `bar_met`
  not `true` (`<why>` is its `bar_met_why`, else its `comment`), and
  `... is unmeasured` for one with no matching entry. Say which, plainly. Never list, describe or hint at the withheld flags, and never
  read them out of `judged.json` yourself: a withheld flag is not a
  finding. The transcripts are still there to read as 2a's.
- A conversation that ended on an approval interrupt before any
  simulator reply is matched on the judge key alone and prints its own
  numbers (shipped for the opus judge with `goal-reached` v4, one app, under
  judge version 1: this evalup judges under version 2 (#323), which no
  entry covers yet, so these read `unmeasured` too). Any other transcript with no simulator key is always withheld.
- When flags are shown, the section leads with the false-flag rate, then
  recall, and gives precision only with the prevalence it was measured at,
  "measured on N apps, not this one". Each flag is `provisional`. Quote
  the section; never restate the numbers in your own words.
- The simulator's own `goal` reading and its `goal_not_met` flag are not
  in the section and are not findings (design §5).
- A run session never writes the measurements file. An entry lands only
  by a reviewed PR citing the #33 comment that holds its run.

## The owner's ruling on a judge flag

`evalup sim-run rule reports/<run-id> --conversation <id> --by <name>
--role owner --ruling real|not_real|unclear` records the owner's own
ruling on a judge flag, shown or withheld. **Never run it yourself**, not
even when the owner tells you their ruling: hand them the command to run.
An agent never records an owner's ruling.
