# The steps of `evalup run`, one by one

For a holdout run, a suite to check without a run, or a run that was cut off. `<work-dir>` is `<state-dir>/work/`: derived files, rebuilt every time.

## Convert and validate

```
evalup convert-suite <state-dir> -o <work-dir>/converted.json --split-dir <work-dir>
evalup validate-cases --cases <work-dir>/suite.json --capabilities <work-dir>/capabilities.json --adapter <work-dir>/adapter.json --profile <work-dir>/profile.json [--manifest <work-dir>/manifest.json] [--rubrics <work-dir>/rubrics.json]
```

`--manifest`, `--rubrics`: only when convert wrote them. Fix an error in the YAML
and convert again, never in the JSON. Name each `label_fixes_open` entry.

## A holdout run

Only `optimize` starts one; its caller gives `--k` and, for a candidate,
`--baseline-verdicts reports/<run-id>/verdicts_for_stats.jsonl`. Convert and
validate first.

```
evalup make-plan <work-dir>/converted.json --mode holdout --k <k> --state-dir <state-dir> -o <work-dir>/plan.json
evalup run-cases --plan <work-dir>/plan.json --out <the --out make-plan printed> [--baseline-verdicts <path>] --dry-run
```

Estimate from the dry run as run/SKILL.md §2 says, then the same command without
`--dry-run`, in the foreground. Then `evalup gate reports/<run-id>`, never with
`--show-cases`, and Read `results.json` and, where present, `reliability.json` and
`comparison.json`. Report aggregates only.

## After a resume

Neither `wait-run`'s `resume` nor a run that ended with exit 7 prints a report. Then,
all in one reply:

- `evalup gate reports/<run-id> --show-cases` (a holdout run: without the flag).
- When a case lists or covers a rule: `evalup rule-report reports/<run-id>
  --profile <work-dir>/profile.json --cases <work-dir>/plan-<run-id>.json` (a
  holdout run: `plan.json`).
- Smoke: Grep `results.json` for
  `untraced_tools|partly_unread_tools|loops_report_only`. Other modes: Read
  `results.json` and, where present, `routing_report.json`, `reliability.json`,
  `comparison.json`; its attrition warning comes first.
- The adapter sets `route_from_status`: Grep `verdict.json` for
  `"observed_from": "status"` and count them.
- No selected case `accepted`: "not pinned: labels unreviewed; a `regression` run
  after the review pins the baseline", and no case can close a gate yet.
