# Multi-turn conversations

The rules of a scripted conversation (`input.turns`, Phase 1, built) and the
reasons behind them. What the runner does, step by step, is
`runner-contract.md` §7.1, which wins where the two differ; how to write a
case is `skills/generate/references/conversations.md`. Other files cite these
sections by number, so the numbers stay and have a gap (no 12). The full
design, with its build plan and sources, is
[design-history/multi-turn.md](https://github.com/its-magdy/evalup/blob/main/design-history/multi-turn.md).

A single-turn case scores as it did before conversations existed, and no
scorer changed for them.

## 0. One user message, or the case is skipped

A single-turn case's `input.messages` must hold exactly one user message.
`caseText()` (`run_cases.ts`) sends that message and nothing else, so with a
system or assistant message, or a second user turn, the case would score as if
the context had reached the app. Such a case is `skipped` with that reason,
and `validate_cases.ts` warns at authoring time (`not_one_user_message`,
`multi_turn_in_messages`).

## 1. What a multi-turn case is

A **live scripted conversation.** The case author writes only the user's
turns, in order. The runner sends them one at a time to the real app, inside
one conversation, and the app's real replies are the history. Nobody writes
the assistant's lines. That tests the app's *own* memory, the bug class this
exists to catch.

```yaml
id: c-followup-01
persona: team_manager                  # one identity for the whole conversation
input:
  turns:
    - user: "Show me the licences for the Cairo team"
      expect: { route: licences }      # optional checkpoint on this turn
    - user: "only the expired ones"
every_turn:                            # optional: copied into each turn's expect
  tools: { forbidden: [update_licence] }
expect:                                # the FINAL turn's checks
  route: licences
  answer: { must_not_contain: ["which team"] }
```

- `input.turns` and `input.messages` are mutually exclusive.
  `validate_cases.ts` errors on both, and on a `turns` list of length 1
  (write a single-turn case).
- **Each turn is an object with a `user` key, never a bare string.**
  `assistant:` and `simulate:` are reserved beside it and refused (§9); a bare
  string would need a migration to take them.
- **The top-level `expect` is the final turn's claim**, and every authoring
  rule reads it as for any case. A case whose only graded
  check sits on a checkpoint is a `no_graded_layer` ERROR, and the message
  says "put a graded check on the final turn".
- An earlier turn's `expect` is a **checkpoint**, using the same keys and the
  same scorers. A turn without one still has the implicit HTTP check every
  case has (`scoreHttp`, `run_cases.ts`): a 2xx passes, a 3xx or a
  4xx other than 408 or 429 fails, and a 5xx is `infra_error`.
- **`every_turn`** copies its keys into every turn's expect, the final one
  included. Without it, `expect.tools.forbidden` checks only the turn it sits
  on, and "never call `update_licence` during the conversation" silently
  means "not on the last turn". It is a copy made by the runner, not a new
  scorer. A turn's own `tools.forbidden` unions with it (#173); any other
  key both set is `every_turn_collision`.
- **A `clarify_ok` checkpoint cannot branch.** If the app *may* ask a
  clarifying question, the scripted next turn is either its answer or a
  non-sequitur. `generate` writes `clarify_ok` checkpoints only where the
  clarification is deterministic.
- **A multi-turn canary is a validator ERROR.** Conversations are flaky by
  construction (§4) and a failing canary aborts the run (exit 4).

## 2. How the app keeps the conversation

The adapter declares it. Without `invocation.conversation`, multi-turn cases
are `skipped`; a legacy `session:` block turns nothing on (hard rule 3), so an
old adapter never starts the driver by accident. The runner reads this block
only, never `capability_matrix.multi_turn`.

```yaml
invocation:
  conversation:
    style: client-id | server-id | cookie   # or none, beside `history` only
    session_from:                         # server-id only, exactly one of:
      body: "conversationId"              #   a dotted path in turn 1's body
      # header: "X-Conversation-Id"       #   or a response header
    turn_delay_s: 0                       # optional pause between turns (§5)
    memory: session | user                # what discover found (§6)
```

| Style | The app | The runner |
|---|---|---|
| `client-id` | takes a session id the client invents (RefApp's `sessionId`) | renders `<uuid>` once per conversation attempt and reuses it on every turn |
| `server-id` | mints the id and returns it in turn 1's reply, in the body or a header | reads `session_from` off turn 1's response and renders it into `<session>` on turns 2+ (see below for turn 1). Turn 1 without the field ⇒ the case is `unscored` with that reason, never a turn 2 sent without a session |
| `cookie` | keeps state in a session cookie | keeps one cookie jar per conversation attempt and composes the `Cookie` header itself (see below) |

**`<session>` on turn 1 is omitted, not `null`.** Unset, it would render as
JSON `null`. An app binding a non-nullable id answers `null` with a 400, and
an app that accepts `null` also accepts a missing key. A dict entry whose
value is exactly `<session>` is dropped while it is unset; a string that
merely contains it gets `""`.

**The runner composes one `Cookie` header**, from the static auth cookie plus
the jar's cookies. The jar's `add_cookie_header` (`_cookiejar.ts`) adds
nothing when `buildHeaders` already set a `Cookie` for `auth: {type: cookie}`,
so the app's session cookie would never reach turn 2. The jar is fed from
**every** `Set-Cookie` header: a plain header map keeps only the last one.

Exec mode: the command is started once per turn with the rendered body on
stdin; `<uuid>`/`<session>` work the same way (`session_from.body` reads
the printed object). Nothing in the process outlives a turn, so the app
keeps a conversation by id in storage of its own, or takes a client-sent
history.

**Client-sent history** (the client posts the whole conversation in every
request) needs a declared mapping, because every app wants a different shape:
a `history` key in the same block, [client-history.md](client-history.md).

`discover` writes the block from the app's own conversation handling.
`profile.yaml`'s `capability_matrix.multi_turn` is `enabled` when it is
declared; otherwise its `blocked_by` names the missing block.

## 3. Running a conversation

One conversation attempt:

1. Fresh `<uuid>`, empty cookie jar, no `<session>`.
2. For each turn: render, send, read the answer and trace id with the
   adapter's existing paths, score the turn with the existing layers, and
   `rollUp()` the turn (unchanged, `run_cases.ts`).
3. **Stop at the first turn that rolls up `fail` or `infra_*`. Continue past
   `unscored`.** A `fail` means the app went off script, and anything sent
   after it is a turn built on a derailed conversation. `unscored` means the
   harness could not look (no trace, no `route_from_response`), not that the
   app failed; stopping there would never send a final turn that *can* be
   scored, and would punish the author for adding a checkpoint. With a
   trace-less adapter that is the usual case. `verdict.json` records
   `failed_turn` and that turn's reason.

**The case verdict is `rollUp()` over the union of every sent turn's layers**,
keyed `t<n>.<layer>` (`t1.routing`, `t2.answer`, …), **and then a checkpoint
may veto it but never certify it.** The rollup strips the prefix before
checking `RUN_TRIGGERED`, so `http` and `loops` still cannot carry a case to
`pass` on their own. On fail and infra it gives the stop rule's answer (a
scorer error on any sent turn outranks a fail, as for any case: `unscored`,
exit 7). A union `pass` stands only when the **final** turn has a graded
`pass` of its own (a layer other than `http`/`loops`), or when the whole
conversation asserts nothing but liveness; otherwise the case is `unscored`
(`finalTurnCertifies`). Without that, a passing turn-1 checkpoint, or an
`every_turn` copy on turn 1, would carry a case whose final turn came back
`unscored` to `pass`.

**Retries restart the whole conversation.** The app may already have stored
the turn it timed out on; a re-send would show it that turn twice, and
everything after would be scored on a corrupted history. So any retryable
outcome (a timeout, 408, 429, 5xx) on any turn abandons the attempt and starts
a new one from turn 1 with a fresh `<uuid>` and cookie jar, after `backoff_s`.
`max_attempts` counts conversation attempts; on exhaustion the case is
`infra_error`.

`repeated_5xx` (F-165) applies when every attempt ended on the same 5xx (or
408) and body **at the same turn**, and records that turn. The cost: an app
that 5xxs deterministically at turn N has turns 1..N-1 replayed on every
attempt.

**A hard cap, in the plan:** `execution.max_turns` (default 12, set by
`make_plan.ts`). A case with more turns is `skipped` with that reason. The
runner has its own cap to bound cost and loop length whatever the author
supplied; the validator's WARN above 8 turns is authoring guidance and bounds
nothing.

**Repeats** (`k > 1`) re-run the whole conversation; `fold_repeats()` and
pass^k are the same as for any case (contract §5.5).

**Resume** (contract §8): a conversation is one unit. A case directory without
`verdict.json` is redone from turn 1.

## 4. The unit of measurement is the conversation

**One conversation is one case, never N.** Turns of one conversation are not
independent samples: a wrong turn 1 drags turns 2–5 with it. Counting them as
separate trials shrinks every interval and lets the keep/revert gates call
noise a win. So:

- `verdicts.jsonl`, `verdicts_for_stats.jsonl`, `stats.ts`, `gate.ts` and
  `run_history.ts` see one row per conversation. The row carries `multi_turn`,
  `turns_sent` and `failed_turn`.
- **Routing's run-level report** (contract §5.2) means single-turn routing. A
  conversation adds no row to `routing_results.jsonl`, or its deciding turn
  would land in the confusion matrix. That file is required only when a
  non-canary **single-turn** case is routing-scorable; otherwise a suite whose
  only routes sit in conversations would demand a file nobody wrote, exit 6
  and close the gate. Per-turn routing rows stay in `turns/<t>/verdict.json`.
- **pass^k makes conversations look worse, and that is decided, not fixed.**
  Four turns at 0.9 each pass about 0.66 of the time; at the regression mode's
  `k=3` that is about 0.28, so ten healthy conversations would close a hard
  gate on the first run. So `generate` writes conversations `gating: false`
  until a baseline exists and the user promotes them, and `summary`, the
  report and `gate.ts` show the multi-turn pass rate beside the single-turn
  one, never only a blend.
- **Paired comparisons refuse pairs that reached different turns.** A case's
  `latency_s` and token counts are sums over its sent turns, so a candidate
  that merely got further would look slower. `score_cost.ts`'s paired tests
  exclude, and name, pairs whose `turns_sent` differ.

## 5. Traces, timing and cost

- **Traces per turn.** Each turn's trace id comes from that turn's response;
  the existing quiescence wait (6 s quiet, up to 30 s, `run_cases.ts`
  `wait_for_quiescence`) runs per turn when traces come from a store
  (`traces.source: response` has none), and each turn's tool and trajectory
  checks read only that turn's trace. Each `turns/<t>/trace.json` holds that
  trace alone (#327), or the whole store when `collect_trace` cannot separate
  it.
- **One trace for the whole conversation.** Some instrumentations reuse one
  trace id across turns. When two turns of one attempt return the same trace
  id, per-turn attribution is impossible, so every trace-dependent layer of
  that case (`loops` included, being in `TRAJECTORY_LAYERS`) is `unscorable`
  with that reason: honest degradation, the rule the authz scorer follows.
  A forbidden record id in a turn's own answer still fails its `authz`.
  Spans are not sliced by turn.
- **Background writes.** Some apps store history or summarise memory after
  replying, so a turn sent too soon reads as "forgot the context". The
  optional `turn_delay_s` is the least time between a reply and the next
  turn (the quiescence wait counts toward it); `discover` sets it when it
  sees async memory writes.
- **Session expiry.** The per-turn quiescence wait (from a store) or
  `turn_delay_s` can outlive a server-side session TTL, and the resulting "new
  conversation" reads as "forgot the context". Each turn's `request.json`
  keeps `sent_at`; `analyze` reads the gaps before calling a failure a memory
  bug.
- **Cost grows faster than turns:** each turn re-sends a longer context.
  `score_cost.ts`'s `caseUsage` sums `turns/<t>/trajectory.json`, so a
  conversation is priced as one case.
- **Run time.** 20 conversations × 5 turns × (model latency + at least 6 s
  quiescence, when traces come from a store) at `k=3` is well over an hour.
  The dry run (`run_cases.ts` `dry_run_report`) counts turns, not cases, in
  `app_calls_planned`, every retry in `app_calls_max`, and the quiescence
  floor (none for `traces.source: response`) plus what of `turn_delay_s` it
  leaves uncovered in `wait_floor_s`. A run that outlives its Bash call is
  waited for with `wait_run.ts` (540 s a wait by default), so a long one takes
  several waits.

## 6. Memory that outlives the session

If the app remembers per user, not per session ("remember my preferences"),
repeat 2 sees what repeat 1 said and case B sees case A. That contaminates
single-turn cases too, and no per-case verdict can detect it.

`discover` records `conversation.memory: user` when it sees a user-keyed
memory store. The runner then writes `memory: user` into the manifest and
`results.json`, and the report says verdicts may be contaminated, for every
case. The runner does not reset state (it calls `environment.reset` nowhere;
CONTRIBUTING "Five fields are RESERVED") and mints no fresh user per
conversation: `buildHeaders` renders no placeholder in the identity headers.

## 7. The output tree

The case directory keeps every file contract §6 requires, holding the
**deciding turn** (the stopping turn, or the last), so `--verify` and
`analyze` read a conversation without knowing it is one (the review page reads
`turns/` too, and shows every turn). Beside them:

- `turns/<t>/` holds five files for every sent turn: `request.json`,
  `response.json`, `verdict.json`, `expect.json` and `answer.txt`; plus
  `trajectory.json` and `trace.json` when a trace was collected for that turn.
- `repeats/<n>/turns/<t>/`, at `k > 1`, holds the same five files.
- `--verify` checks the rule: `turns/` is present iff the case is multi-turn,
  numbered contiguously from 1, and its count equals `verdict.json`'s
  `turns_sent` (each repeat's own, under `repeats/`).

Every turn's answer, trace and `expect.json` is on disk, so a scorer fix
re-scores a historical run without re-invoking the app.

## 8. The rest of the plugin

| Part | Rule |
|---|---|
| `generate` | Turns that do not depend on the reply's exact wording ("only the expired ones" works whatever the app said, so long as it showed licences). A checkpoint on turn 1, so a wrong start is caught where it happens. `clarify_ok` checkpoints only where the clarification is deterministic. `gating: false` until a baseline; repeats recommended. Near-duplicate detection compares whole conversations. |
| `validate_cases.ts` | `turns`: shape (objects with `user`), length (WARN above 8), no assistant entries, the mutual exclusion with `messages`, a multi-turn canary ERROR, the final-turn gradedness message, and §0's check. |
| `analyze` | "Failed at turn N" is a diagnosis of its own: memory, follow-up routing, confirmation handling. It reads the gaps between turns (§5). |
| `optimize` | Multi-turn cases stay out of the inner keep/revert loop (`make_plan.ts --single-turn`); `--include-multi-turn` opts in. They always run in the final check, and the report says the candidate was selected on single-turn cases only. The blind spot (a prompt change that regresses context handling is seen only at the final check) is accepted: a loop that never finishes is worse. |
| Holdout | The case is the conversation, so a conversation is sealed whole and paired whole. |

## 9. Not in Phase 1

- **Client-sent history** is built: [client-history.md](client-history.md).
- **A simulated user**: an LLM that improvises turns. **Phase 2a is built**
  ([multi-turn-phase2-proposal.md](multi-turn-phase2-proposal.md)): simulation
  finds, replay gates. `generate --simulate` drives the `simulated-user` agent
  through `evalup converse`, and `evalup sim-replay` turns a transcript into a
  scripted case that must reproduce at k = 3 before a human accepts it.
  Nothing simulated is scored. Simulated cases at run time are built for 2b
  only, report-only, behind `--experimental-simulate`
  ([multi-turn-phase2b.md](multi-turn-phase2b.md)); 2c–2d are not built.
  `simulate` stays a reserved turn key.
- Not built:
  - **Pre-written assistant turns** as seeded context (`assistant:`,
    reserved): they only work where the client sends the history, and the app
    may never say those lines. Gold-history tests wait for them.
  - **Whole-conversation and end-state checks** ("the order was looked up
    once", "the ticket ended resolved").
  - **Continue after a failed checkpoint** (§3).
  - **Per-turn token growth** in `score_cost.ts`.
  - **Judged quality per turn.**
  - **Adaptive red-teaming**: only *scripted* crescendo runs. Attacks that
    adapt to the reply belong to promptfoo's red-team strategies or PyRIT.

## 10. Decided

1. **`server-id` turn 1:** the `<session>` key is omitted, not sent as
   `null` (§2).
2. **`optimize`:** multi-turn cases are out of the inner loop by default,
   whatever the suite size; `--include-multi-turn` opts in (§8).
3. **Length:** the validator WARNs above 8 turns; the plan's
   `execution.max_turns` (default 12) is the hard cap (§3).

## 11. The stub apps the tests run against

`multi_turn.test.ts` runs the conversation driver against small apps: one that
forgets the history (`LicenceApp`, `tests-ts/fixtures/lane4-multi_turn.ts`),
one that stores a turn and then times out, one that reuses a trace id, one
that sets a session cookie under cookie auth, and one that returns the session
id in a header.
