# `--unseal`: looking at, or resealing, the sealed holdout

Needed only to see a sealed case, or for a new seal. A check fix before the seal's
first look needs neither: `evalup prelook-fix`
(`${CLAUDE_PLUGIN_ROOT}/skills/generate/references/label-lifecycle.md`).

**To look.** Warn that looking spends the holdout's validity, append one JSON
line, `{"date", "mode": "unseal", "reason": "<why you looked>"}`, to the ledger,
then show what was asked.

**The ledger** is `datasets/holdout-looks.jsonl` (the plan's
`paths.holdout_ledger`), never the dataset YAML. `run --holdout` appends to it
too, so the running total is its line count. 5 looks per seal; the runner refuses
a sixth.

**To reseal.** Require a reseal after 5 recorded looks, or sooner when a scoring
change (or a run that cannot be resumed) leaves too few for a noise pair and a
candidate, as `evalup optimize-plan` counts them:
1. Rewrite each viewed case's `split` from `holdout` to `full`, flip fresh
   unviewed cases the other way, and bump `dataset_version`.
2. Then `evalup seal-record archive <state-dir>`: it moves the ledger's lines and
   the old seal record to files named for the old version and gives the new seal
   its 5 looks. When it says nothing names that version, add `--from-version <the
   dataset_version before the bump>`. It wants at least a third of the new seal
   never looked at (newly written cases, never run), and says how many more it
   needs. A bump alone gives no look back.
3. Validate as SKILL.md's last section says. `holdout_not_sealed` and
   `missing_split` must come back clean: the only mechanical evidence that the
   seal holds.

A seal that grew (generate §4) is archived by step 2 alone, with no unseal line.
