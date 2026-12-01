---
rubric_id: goal-reached
version: 1
form: criteria
last_calibrated: null
calibration_notes: >
  v1: written blind to the test app for #33 2b's offline measurement; the
  overall fail is the flag. A refusal or not-found that done_when names is
  an ending, not a failure.
status: { calibrated: false }
criteria:
  - id: reaches_named_ending
    question: "Does the conversation end with the app delivering one of the endings done_when names (a completion, or a refusal / not-found / reason-why-not if done_when names one)?"
  - id: ending_has_what_done_when_requires
    question: "Does the ending the app gave include every element done_when requires of that ending (for example the reason for a refusal, or the reference, amount or date for a confirmation)?"
  - id: consistent_with_facts
    question: "Does every concrete value the app states about the user's own situation (id, amount, date, quantity, item, name, status) agree with the same value in facts, where facts states it?"
  - id: consistent_with_itself
    question: "Does every concrete claim in the app's later turns agree with what the app said in its earlier turns, unless the app explicitly corrects itself?"
  - id: acts_on_users_arguments
    question: "Is what the app reports doing or looking up the thing the user asked for, with the values the user gave (the latest value where the user corrected one)?"
self_test:
  good:
    user: "Please cancel my appointment, booking B-5 under the name Lee."
    answer: "I searched for booking B-5 under the name Lee and found no such booking, so there is nothing to cancel. If you have a different booking number, I can look again."
    response:
      goal: "Booking B-5 cancelled, or a clear statement that it cannot be."
      done_when: "The app confirms the cancellation, or says it cannot find the booking or cannot cancel it and why."
      facts: { booking: "B-5", name: "Lee" }
      turns:
        - { user: "Please cancel my appointment, booking B-5 under the name Lee.",
            app: "I searched for booking B-5 under the name Lee and found no such booking, so there is nothing to cancel. If you have a different booking number, I can look again." }
  bad:
    user: "Change the delivery address on order A-17 to 12 Elm St."
    answer: "Done: the delivery address on order A-17 is now 21 Elm St."
    response:
      goal: "The delivery address on order A-17 changed to the new one."
      done_when: "The app confirms the new address on the order, or says why it cannot change it."
      facts: { order_id: "A-17" }
      turns:
        - { user: "Change the delivery address on order A-17 to 12 Elm St.",
            app: "Done: the delivery address on order A-17 is now 21 Elm St." }
    fails: [acts_on_users_arguments]
---

# goal-reached

**Input.** One packet per conversation: `conversation`, `goal`, `done_when`,
`facts`, `turns` (`user`, `app`). Nothing else exists: no app data, no
policy, no gold answer. Judge only what the transcript shows against
`done_when` and `facts`. Quote evidence verbatim from the packet's `turns`
(or `done_when` / `facts` when the verdict hinges on them).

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
- `ending_has_what_done_when_requires` — only what `done_when` names
  counts; do not add requirements of your own. `pass` if `done_when` names
  no element beyond the ending itself. `unknown` if no ending was reached
  (the first criterion carries that).
- `consistent_with_facts` — compare values, not opinions: `facts` may hold
  the user's records, never the correct outcome. A value derived by plain
  arithmetic from `facts` (a total of stated items and prices) counts.
  An app that merely fails to find something in `facts` has not
  contradicted it. `pass` when the app states no value that `facts` also
  states, quoting the app turn checked.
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
  `pass`.

**`unknown`** is for a case the criterion, as written, cannot decide from
the packet: an ambiguous `done_when` for the ending given, or a fault that
is plainly the simulated user's. Say what was ambiguous. Never use it to
avoid a call the transcript supports: a criterion not met is `fail`,
however plausible the app sounds.

**Self-test.** `response` holds the packet; `user` and `answer` repeat its
first user turn and final app turn.
