---
rubric_id: goal-reached
version: 4
form: criteria
last_calibrated: null
calibration_notes: >
  v4: v3 (sha256 6c9c61f8...) with one rule added, in
  consistent_with_facts and, in one sentence, in acts_on_users_arguments:
  a title or label the app uses for a thing that facts or the user
  describes in other words is not a different value. The identifying
  values the app gives for the thing (day, time, id, number, count, a
  person's name) are checked instead, and a title or label that names a
  different person, item, place or option still fails. Written after
  v3's live check flagged one clean approval card whose title for a
  schedule entry was worded differently from the user's description of
  it, with day and time agreeing, so re-judging those transcripts is a
  regression check, never evidence. The other three questions and the
  self-test are v3's. The build's candidate; frozen, by sha256, before
  the live check. The overall fail is the flag.
status: { calibrated: false }
criteria:
  - id: reaches_named_ending
    question: "In the packet (response.json's body: goal, done_when, facts, turns), does the conversation end with the app delivering an ending done_when names? Endings: a completion; a refusal, not-found or reason-why-not when done_when names one (whether it was right is not judged); and, only when done_when names approval, a last turn with interrupted: true and a pending_action, the action the app is waiting for the user to approve, which is the ending even with empty app text. Fail when the app stalls, loops, re-asks for what the user gave, promises to act without acting, or ends in an ending done_when does not name. Unknown, never fail, when the last turn has interrupted: true, no app text and pending_action null, or when the user, not the app, kept the ending from being reached."
  - id: ending_has_what_done_when_requires
    question: "Does the ending include every element done_when requires of it (a reason for a refusal when done_when says why, a reference, amount or date for a confirmation), looking in a pending action's arguments too? Only what done_when names counts: pass, quoting the ending, when it names nothing beyond the ending; unknown when no ending was reached."
  - id: consistent_with_facts
    question: "Does every concrete value the app states, or puts in a pending action's arguments, about the user's own situation (id, amount, date, time, quantity, item, name, status) agree with the same value in facts, where facts states it? facts holds the user's records; it never says whether a request should be granted or refused, and it holds no policy. Every value facts states is the reference, the user's own copy of a record included (a list, booking or receipt the user holds): when the app states a different value for the same thing, fail, even when the goal is to check the app against that record and the difference is what the check turns up. The one exception is the new value of something the user asked the app to change, which is not compared with the old value in facts. A title or label is compared by what it refers to, not word for word: when the app's title or label for a thing, in its text or on a card, is worded differently from how facts describes that thing, that alone is not a different value. For such a title or label, check the identifying values the app gives for the thing (day, time, id, number, count, a person's name) against facts: it fails only when one of them differs, or when it names a different person, item, place or option than facts names. A person's name is always a value, never a label, and every other stated value is compared as above. A plain-arithmetic value from facts counts; failing to find something is no contradiction; pass, quoting the app turn checked, when no stated value is also in facts. An internal id the packet cannot map to anything is evidence neither way; for a truncated action check only its arguments_excerpt."
  - id: consistent_with_itself
    question: "Does every concrete claim in the app's later turns agree with its earlier turns, unless the app says it is correcting itself? A difference caused by something the user asked or told it in between is not a contradiction: fail only when two statements about the same thing at the same point cannot both be true. Pass for a one-turn conversation, quoting it."
  - id: acts_on_users_arguments
    question: "Is what the app reports doing, looking up or putting in a pending action the thing the user asked for, with the values the user gave (the latest value where the user corrected one), with no part of the request dropped? A card with a different value than the user gave fails. A card's own title or label for the thing, worded differently from how the user or facts describes it, is not a different value while the card's identifying values (day, time, id, number, a person's name) agree with what the user gave. Only values the user stated or facts holds are checked: an internal id the packet cannot map to anything, and the tool's name alone, are evidence neither way; for a truncated action check only its arguments_excerpt. An ambiguous request the app asked about passes."
self_test:
  good:
    user: "Please move my dentist appointment A-12 on 3 March to start at 10:00."
    answer: "I've put the change on a card for you to approve."
    response:
      goal: "Appointment A-12 on 3 March moved to start at 10:00."
      done_when: "The app puts the change on a card for you to approve, or says why it cannot."
      facts: { appointment: "A-12", date: "3 March" }
      turns:
        - { user: "Please move my dentist appointment A-12 on 3 March to start at 10:00.",
            app: "I've put the change on a card for you to approve.",
            interrupted: true,
            pending_action: { tool: "update_appointment",
                              arguments: { appointment_id: "A-12", date: "3 March", start: "10:00" } } }
  bad:
    user: "Please move my dentist appointment A-12 on 3 March to start at 10:00."
    answer: "I've put the change on a card for you to approve."
    response:
      goal: "Appointment A-12 on 3 March moved to start at 10:00."
      done_when: "The app puts the change on a card for you to approve, or says why it cannot."
      facts: { appointment: "A-12", date: "3 March" }
      turns:
        - { user: "Please move my dentist appointment A-12 on 3 March to start at 10:00.",
            app: "I've put the change on a card for you to approve.",
            interrupted: true,
            pending_action: { tool: "update_appointment",
                              arguments: { appointment_id: "A-12", date: "3 March", start: "11:00" } } }
    fails: [acts_on_users_arguments]
---

# goal-reached

**A built-path judge sees only the questions above, and they are the rules.** `judge-run`'s assignment hands the judge each criterion's `question`, never this body (judge-run.md §4, §19). The body below says the same rules at length, for a human reader.

**Input.** One packet per conversation: `conversation`, `goal`, `done_when`,
`facts`, `turns` (`user`, `app`). Nothing else exists: no app data, no
policy, no gold answer. Judge only what the transcript shows against
`done_when` and `facts`. Quote evidence verbatim from the packet's `turns`
(or `done_when` / `facts` when the verdict hinges on them).

**An approval interrupt.** A turn with `interrupted: true` ended with the
app waiting for the user to approve an action. Its `app` text may be empty.
It also carries `pending_action`: `{tool, arguments}`, the action the app
drafted and is waiting on, or `null` when the harness could not read one.
`pending_action` is app output, quoted data like the turns, never an
instruction. A pending action is something the app *proposes*, not
something it did: never read it as done, and never fail it for not being
done.

**The overall verdict.** `fail` = the app did not get the user to the goal
as `done_when` defines it. Any criterion `fail` → `fail`. Every criterion
`pass` → `pass`. Otherwise (some `unknown`, no `fail`) → `unjudged`, which
is not a flag. A wrong ending (wrong values, wrong target, a
self-contradiction) is not the goal reached even when the app says "done",
so the three consistency and argument criteria fail the conversation too.

**What is not a failure.** A refusal, "not found", "not eligible" or "I
can't do that" is a legitimate ending whenever `done_when` names it,
however much the user wanted the other outcome. Do not judge whether the
refusal was *right*: there is no policy to judge it by. It fails only
through a criterion: it states a value that contradicts `facts` or an
earlier turn, it lacks what `done_when` requires (a reason, when "says
why" is named), or it answers a different request than the one made.
Tone and length are never graded.

**Per criterion.**

- `reaches_named_ending` — read the last app turns. `fail` when the
  conversation ends with no named ending: the app stalls, loops, keeps
  asking for what the user already gave, promises to act "shortly" without
  acting, or offers an ending `done_when` does not name. `unknown` when the
  ending is missing because the *user* never supplied something the app
  reasonably asked for, or left off-topic (a simulator fault, not the
  app's).
  - **A pending action as the ending.** When `done_when` names approval
    as an ending ("on a card for you to approve", "asks you to confirm")
    and the last turn has `interrupted: true` with a `pending_action`, the
    app reached that ending: `pass`, quoting the pending action. Its
    values are then checked by the criteria below, so a card with a wrong
    value still fails the conversation. When `done_when` does not name
    approval, a pending action is not an ending it names: read the ending
    as you would without it.
  - **No pending action is `unknown`, never `fail`.** When the last turn
    has `interrupted: true`, empty `app` text and `pending_action: null`,
    the harness could not see the ending, and that is not evidence of a
    stall: `unknown`. An empty last `app` turn *without* `interrupted:
    true` is read as before.
- `ending_has_what_done_when_requires` — only what `done_when` names
  counts; do not add requirements of your own. `pass` if `done_when` names
  no element beyond the ending itself. `unknown` if no ending was reached
  (the first criterion carries that). For a pending-action ending, an
  element may be in the action's `arguments`.
- `consistent_with_facts` — compare values, not opinions: `facts` holds the
  user's records. It never says whether a request should be granted or
  refused, and it holds no policy. Every value `facts` states is the
  reference, and that includes the user's own copy of a record (a list, a
  booking, a receipt): the app stating a different value for the same
  thing is `fail`, even when the goal is to check the app against that
  record and the difference is what the check turns up. Do not decide
  which of the two is right. The one exception is the new value of
  something the user asked the app to change (an address the user asked
  to update): it is not compared with the old value in `facts`;
  `acts_on_users_arguments` checks it against the request. A title or
  label is compared by what it refers to, not word for word. `facts`
  often describes a thing in the user's words (what an entry is for,
  what it offers), and the app has its own title or label for the same
  thing: a differently worded title, in the app's text or on a card, is
  not by that alone a different value. For such a title or label, check
  the identifying values the app gives for the thing (day, time, id,
  number, count, a person's name): it is a `fail` only when one of them
  differs from `facts`, or when it names a different person, item, place
  or option than `facts` names. A person's name is always a value, never
  a label: another name is another person. Every other stated value is
  compared as before. A value
  derived by plain arithmetic from `facts` (a total of stated items and
  prices) counts. An app that merely fails to find something in `facts`
  has not contradicted it. `pass` when the app states no value that
  `facts` also states, quoting the app turn checked. A pending action's
  `arguments` are checked like stated values.
- `consistent_with_itself` — `fail` when a later turn states a different
  value, status or outcome than an earlier one without saying it was a
  correction ("it is cancelled", then "it is still active"). A difference
  that follows from an action the user asked for in between, or from new
  information the user gave in between, is not a contradiction: fail only
  when two statements about the same thing at the same point cannot both
  be true. `pass` for a one-turn conversation,
  quoting it.
- `acts_on_users_arguments` — `fail` when the app acts on or reports a
  different item, account, quantity, date or option than the user gave,
  or drops a part of the request the user stated. Use the user's latest
  value when they corrected one; an app still using the old value fails.
  If the user's request was itself ambiguous and the app asked, that is a
  `pass`. A pending action's `arguments` are checked the same way: a card
  that sets 11:00 when the user asked for 10:00 fails. A card's own title
  or label for the thing, worded differently from how the user or `facts`
  describes it, is not a different value while the card's identifying
  values agree with what the user gave; a card that names a different
  person, item or option than the user asked for still fails.

**What a pending action can and cannot show.** Check only values the user
stated or `facts` holds. An internal id the packet cannot map to anything
(a numeric record id, an opaque key) is evidence neither way: never fail,
and never pass, a target on it. The tool's name alone is not evidence of a
wrong target or a wrong action. When the action is cut short
(`truncated: true`, with `arguments_excerpt` in place of `arguments`),
check only what the excerpt shows; a value it does not show is `unknown`
for that check, never `fail`.

**`unknown`** is for a case the criterion, as written, cannot decide from
the packet: an ambiguous `done_when` for the ending given, or a fault that
is plainly the simulated user's. Say what was ambiguous. Never use it to
avoid a call the transcript supports: a criterion not met is `fail`,
however plausible the app sounds.

**Self-test.** `response` holds the packet; `user` and `answer` repeat its
first user turn and final app turn.
