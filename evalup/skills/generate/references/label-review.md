# The label review: 15 minutes, not 100 cases

Read when a human is here to review now. Never before a first session's first
run, never headless.

**Send only these**, each as the message, the expected label and a one-line why:
- hard-negative and OOS labels (`review.status: quarantined`: it runs and is
  reported, and cannot close a gate);
- cases the generator marked uncertain;
- cases where a cheap probe or a smoke run shows the app disagreeing;
- canary candidates, for the owner to choose (suite-sizing.md §Canaries).

Never a case that is, or will be, sealed: choose the holdout first and leave it
out. A sealed case's check is fixed with `evalup prelook-fix` (label-lifecycle.md).

**Accept, fix or delete**, written per case: `review: { status: accepted, by:
<the human's own name>, at: <date> }`, and `gating: true` in the same edit unless
a rule it names is still unconfirmed, or they keep it as a capability case
(`gating: false`). You never set `accepted` on your own reading, for an agent or
from a relay (an owner not in this session: label-lifecycle.md).

**The rules its cases cover ride the same review.** A lean discover confirms
none, and a case that names an unconfirmed rule (`covers`, `expect.answer.rules`)
can neither gate nor be a canary (`unconfirmed_rule_gates`). List each such rule
once: id, quote, source, its case ids, a covers-only one marked "covered, not
checked". The human answers confirm / fix / strike, per
`${CLAUDE_PLUGIN_ROOT}/skills/discover/references/interview.md` §Business rules;
this review is that confirmation for the rules it lists. Confirmed (or fixed,
then confirmed): write `status: confirmed` and the reviewer's own name in
`confirmed_by` on the rule in profile.yaml. Struck: delete it, with a dated line
in findings.md. Never headless, never an agent's name or relay. The other rules
wait for discover's interview. `covers` changed: refresh the case's `notes`.

**Then** bump `dataset_version` once, convert and validate (generate §4), say how
many cases gate now, and name the next step: a `regression` run, which pins the
baseline.
