# Why each rule exists

Read this when a user pushes to skip a rule, and cite the one they push on.

- **Never optimize against the scoring set.** Edits fitted to the cases you score
  are memorization. Training proposes; the sealed holdout decides.
- **One candidate, one surface, one cluster.** With several edits you cannot say
  which one moved the score, or revert only that one.
- **Read traces before editing.** Diagnosing why a case fails beats searching for
  prompts blindly, and the cause is often a tool schema, not the prompt.
- **Say what the sample can detect.** At n = 50 only ~15pp effects are. "No keep"
  without that reads as "the tool does not work": give the detectable effect and the
  n the user needs, before the noise pair.
- **0.95, k = 3 and a noise floor.** At 0.8 and k = 1, an unchanged app with 10–30%
  flaky cases was kept on 6–20% of looks. Now it is at most about 3% per look and 9%
  over a seal's three candidate looks. **These are a model's numbers, not
  guarantees**: it assumes independent flaky cases and a fixed champion. Cases that
  flip together, or a keep that changes the champion, break it.
- **Lost cases count against a keep.** `evalup stats` cannot tell a crash the edit
  caused from a provider outage, so a case the champion passed and the candidate lost
  counts as broken. The price: an outage can cost a good edit its look.
- **Five looks per seal.** Re-rolling candidates until one passes is how a no-op gets
  kept. Looks at several seals add up too, so fresh looks are earned: at least a third
  of a new seal never looked at.
- **Tool descriptions first.** The cheapest lever, with no architecture risk, and the
  largest measured effect on tool selection.
- **A judge can be gamed.** A judged jump the scripted layers do not show is a red
  flag, not a win. Calibrate before, run canaries during, spot-check after.
- **Prompts have a ceiling.** Two failed candidates on one cluster usually mean the
  problem is structural. Report that finding instead of a third tweak.
