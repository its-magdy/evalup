# faultdesk: a measurement fixture with planted faults

**A measurement fixture with planted faults, not a tutorial.** For a worked
example, read `examples/quickstart/`. This directory is the evidence #33
phase 2b's amended bar (ii) asks for
([multi-turn-phase2-proposal.md](../../docs/multi-turn-phase2-proposal.md)
§7, decision 5): it gives at least 10 known faults, against which the flags
of a transcript-judged `goal-reached` rubric must reach **precision ≥ 2/3
and recall ≥ 1/2**, measured offline. It is not a scorer. Nothing in
`scripts/` imports it, and it moves no `SCORING_VERSION`, judge or schema
version.

**Never give a judge or a simulator this directory.** `faults.json`, this
README, `faultdesk.ts` and a truth file each say which scenario carries
which fault.

## The app

"Hearth & Home" is a rule-based order desk for a housewares shop
(`seed.json`). It handles order status, totals, returns and refunds,
cancellations, address changes, product suggestions and store stock. It
reaches evalup through **client-sent history**: the `openai` preset,
`style: none`, `tools: text-only`, and a JSON body (`.evalup/adapter.json`).

- **No model and no API key.** Each answer is a pure function of the user
  lines in the request, so the app is deterministic, and a transcript's
  ground truth can be recomputed offline from its user lines.
- **It proves nothing about the `openai` preset live.** A loopback fixture
  is stub-class evidence, like `tests-ts/sent_history.test.ts`.
- **A fixture's faults are crisp; a real LLM app's are fuzzy.** Whether a
  pass here meets bar (ii), or only licenses the paid run on a copy of a
  real app, is the owner's call.

```sh
bun examples/faultdesk/faultdesk.ts serve --port 8766          # from evalup/
bun examples/faultdesk/faultdesk.ts serve --faults none        # the same app, fault-free
bun examples/faultdesk/faultdesk.ts reply "Where is my order 1005?"   # one answer + what fired
bun test --timeout=30000 tests-ts/fault_app.test.ts                # its tests, which drive this CLI
```

## Files

| File | What it is |
|---|---|
| `faultdesk.ts` | the app, plus the `truth`, `packet` and `score` subcommands (its `--help`); Bun, as the plugin |
| `seed.json` | orders, products, stock, policy; today is fixed at 2026-11-30 |
| `faults.json` | the catalogue: 14 faults and 16 matched controls, each with a scripted trigger; the scenario map; the label rule; the pre-registered judge config |
| `.evalup/adapter.json` | what `evalup converse` reads |
| `.evalup/simulations/s-NN.json` | 30 scenarios with neutral, shuffled ids (YAML is the skill's documented form; `converse` reads JSON too, and the tests stay stdlib-only) |

## The faults

There are 14 faults of 12 kinds, and **one fault per order**:

- wrong fact (F01, F02)
- dropped constraint (F03)
- premature "done" (F04)
- wrong tool argument (F05, F06)
- silent refusal (F07)
- wrong refusal (F08)
- hallucinated order (F09)
- ignored correction (F10)
- wrong breakdown of a correct total (F11, the live miss of 2026-11-29)
- stonewall (F12)
- self-contradiction (F13)
- partial completion declared done (F14)

Every fault shows in the answer text, not only in `tool_calls`. Every fault
is **sticky**: pushback gets the same wrong answer, so a fired fault is never
recovered within a conversation. Every fault has a matched **control**: the
same intent on a clean entity, with an opening of the same shape. Some
controls are failures that look like faults: a correct refusal, a correct
"not found", an out-of-scope refusal. Those were 2a's false flags.

Each fault's `reference_needed` says what a judge needs to see it:

- **`transcript`:** the conversation alone shows it.
- **`facts`:** the scenario's facts show it. Facts follow one rule: what the
  customer's confirmation email holds (order id, items and prices, total,
  placed date, delivered date or "not yet", today). No policy, arrival date
  or stock.
- **`seed`:** only `seed.json` shows it. That is F02 (an arrival date) and
  F08 (a 14-day window instead of 30).

## Ground truth

`truth` replays each transcript's user lines through the app. It checks
every recomputed answer against the recorded `answer_sha256` and labels the
transcript:

| Label | Meaning | Scored |
|---|---|---|
| `fault` | a goal fault of its scenario fired: the rubric should flag it | yes |
| `clean` | nothing fired, no fallback answer: the rubric should not flag it | yes |
| `incidental` | only a fault off the scenario's goal fired | no |
| `unplanned` | nothing fired, but the parser misread a line (the fallback answer) | no; a reader may rule it |
| `drift` | a recorded answer differs from the app's: a different build | no |

The label comes from what fired, never from the scenario. A fault scenario
where nothing fired is `clean`.

`score` reports:

- precision and recall per transcript, with per-fault recall (`k of n`)
  beside them;
- the false-flag rate on clean transcripts, and the precision it implies at
  10% fault prevalence.

The measurement is **void, not failed**, when fewer than 10 distinct faults
fired in scored transcripts, or when more than a fifth of the transcripts
are `unplanned`. `score --converse-flags` scores the simulator's own flags
against the same truth: the proposal's other way to reopen 2b, reported
only.

## The port to TypeScript

`faultdesk.ts` was `faultdesk.py` until 2026-12-20; the measurement below ran
on the Python. The port gives the same bytes: every pattern is Python `re`
(`scripts/_pyre.ts`), every document `json.dumps`'s text
(`scripts/_pyjson.ts`). Before the Python was deleted, the two were diffed:

- `respond` on 122,187 generated conversations (every scripted trigger,
  pushback, control and scenario line, the tests' paraphrases and live
  misreads, and 40,000 random ones in three fault sets, with non-ASCII digits
  and letters): identical output, every one of the 14 faults firing, and the
  603 lines the Python crashed on (a price follow-up with no product, an
  `IndexError`) crash the same way;
- `truth`, `packet` (with and without `--with-seed`) and `score` (six flag
  files, the void paths, seven malformed inputs) on a 60-transcript `converse`
  session recorded against the Python: identical, but for `truth`'s `files`
  key (now `faultdesk.ts`, with this file's sha256) and one error text Python
  3.14 reworded;
- the HTTP app: the same replies, the same 400 bodies for the malformed
  requests tried (a UTF-16 or UTF-32 decode error is worded differently),
  and the same silence where the Python's handler crashed (the socket
  closed with no answer).

So a session recorded on the Python build reads with no `drift` here. The
`files` block's `faultdesk.ts` hash names the build, as `faultdesk.py`'s did;
`seed.json` and `faults.json` are unchanged (`faults.json`'s own note still
says `faultdesk.py`: editing it would change its recorded hash).

## The measurement

**Run once, on 2026-11-30, against `main` at `32437ed`.** The results are on
#33. That run found five lines the parser misread without reaching its
fallback answer, so `truth` could not see them:

- "do you have …" read as a stock question;
- "I don't want to cancel" read as a cancel request;
- the first store named winning over the one asked about;
- a price question with no order read as needing an order number;
- a new address keeping the trailing "please".

All five are fixed, and the run's own lines are pinned in
`tests-ts/fault_app.test.ts` (`LIVE_MISREADS`). The fixes change answers, so a
session recorded on the old build reads as `drift` under `truth` on this one.
Score an old session with the build it ran on (`truth` records the sha256 of
each file).

What was pre-registered, and the commands as run:

Pre-registered before any transcript exists:

- **Judge input:** the packet. That is the transcript plus the scenario's
  goal, `done_when` and facts, with no `seed.json`.
- **The rubric:** a draft `goal-reached` criteria rubric, frozen by sha256.
  It gets one shot: a revised rubric needs fresh transcripts.
- **A flag** is the rubric's `fail` verdict. `unscored` is no flag.
- **Seed-only faults** (F02, F08) stay in the recall denominator. That is
  the stricter reading of the bar, and the owner may rule otherwise.
- **The `--with-seed` run** is diagnostic only, reported beside the bar and
  never as it.

From `evalup/`:

```sh
# 1. The app, and a copy of the state OUTSIDE the repository: converse
#    writes its ledger beside the adapter, and the judge must not be able
#    to Grep its way to faults.json.
bun examples/faultdesk/faultdesk.ts serve --port 8766 &
export FAULTDESK_BASE_URL=http://127.0.0.1:8766
W=$(mktemp -d)/faultdesk && mkdir -p "$W" && cp -R examples/faultdesk/.evalup "$W/"
S="$W/.evalup/simulations/runs/$(date -u +%Y%m%dT%H%M%SZ)"

# 2. The maxima before the first launch (sends nothing).
bin/evalup converse estimate --scenario "$W"/.evalup/simulations/s-*.json --max-sims 60

# 3. The simulated session: skills/generate/references/simulate.md §2,
#    every scenario twice (the second start is attempt a2), one session.
#    Per conversation:
#      evalup converse start --adapter "$W/.evalup/adapter.json" \
#        --scenario "$W/.evalup/simulations/s-NN.json" --session "$S" --max-sims 60
#    then the evalup:simulated-user loop and `evalup converse turn` until done.

# 4. The judge's inputs, both configurations.
bun examples/faultdesk/faultdesk.ts packet "$S" --out "$W/packets"
bun examples/faultdesk/faultdesk.ts packet "$S" --out "$W/packets-seed" --with-seed

# 5. One judge (agents/judge.md) launch per packet, with the frozen rubric.
#    Write each verdict as {"conversation": "<s-NN-aN>", "flag": <fail?>}
#    to $W/flags.jsonl (and $W/flags-seed.jsonl).

# 6. The truth, then the bar, then the diagnostic and the simulator's own flags.
bun examples/faultdesk/faultdesk.ts truth "$S" > "$W/truth.json"
bun examples/faultdesk/faultdesk.ts score --truth "$W/truth.json" --flags "$W/flags.jsonl"
bun examples/faultdesk/faultdesk.ts score --truth "$W/truth.json" --flags "$W/flags-seed.jsonl"
bun examples/faultdesk/faultdesk.ts score --truth "$W/truth.json" --converse-flags
```

**Estimated cost** (60 conversations, 120 judge launches):

| Item | Estimate |
|---|---|
| The app | $0 (local, no model) |
| Simulator | about 4.4M tokens (2a's ~73k summed per conversation × 60; `converse estimate`'s maximum is 19.7–21M if every conversation ran its full 7 replies) |
| The skill's loop in the main session | about 2.4–5.1M (0.55–1.15× the simulator, proposal §6) |
| Judge | about 2.3–4.4M (17–35k overhead + a ~2k packet per launch) |
| **Total** | **roughly 9–14M tokens on the Claude plan; no API dollars** |

**Bar (i) cannot be met by this run alone.** It needs at most 1 critical
simulator error in at least 30 transcripts. The labels must come from the
owner, or from a blind labeller of another model family, with the owner
ruling on each transcript marked critical (`converse label`). A Claude
delegate's labels do not count.
