# Discover, steps 5–7: patches, maturity, interview

Read only outside lean mode: the full setup, or a later discover that runs the
deferred steps.

## 5. Patch, don't assign homework

For each gap, OFFER to fix it now. Before any edit:
- After step 4's approval (git runs commands a repository's config names), run
  `git -C <app> status --porcelain -- . ':(exclude).evalup'` (another in-app
  `state_location` is the path to exclude instead; an out-of-tree one needs
  none). **On a dirty tree, do not edit**: show the patch text and let them
  apply it, or wait for a commit. A dirty tree, or `repo_access: read-only`, also
  means offering an out-of-tree `state_location` before the first write (one
  sentence, the default named); record the choice in `adapter.yaml`.
- Show the full diff and get a yes **per file**, not one yes for the step.
- After editing, say exactly which files changed and that
  `git -C <app> checkout -- <path>` undoes each. Commit nothing (evalup never
  does); the state, rule statuses included, is meant to be versioned with the
  app.
- Re-verify each patch with one live request.

| Gap | Offer |
|---|---|
| No GenAI spans | A span per LLM call, `invoke_agent` per agent stage with `gen_ai.agent.name`, `execute_tool` per tool with `gen_ai.tool.name` |
| Another trace convention | `gen_ai.*` spans from the app or its collector, or `traces.source: response`; else the trajectory layers stay off |
| Content capture off | Turn it on (env var or code), warn about PII, record the answer as `data.may_contain_pii` |
| No trace-id echo | `traceparent`, or a trace-id field, in the response |
| No clean way in (auth walls) | A test-mode entry point or an exec shim; record which in adapter.yaml |
| Prompts as string literals | A one-time extraction: prompts to files, code loads them, 2–3 smoke requests show no change. It unlocks the optimizer |
| No ground truth | A seeded fixture plus a read-only oracle connection, never the app's write connection ([oracle.md](oracle.md)); record `oracle:` in profile.yaml |

**Read-only repos, change freezes and declined patches are normal.** With
`repo_access: read-only` never offer a code patch, seed or reset scripts
included; for the oracle propose the read-only *role* on an existing replica.
For every patch declined or not offered, record in findings.md `declined:
<patch> → costs <capability>` with the copy-paste patch text (fixture and
role-grant scripts too), and let the capability matrix say what stayed off.

## 6. Assess maturity → set the stage

Ask the user, and check git history: are the route-target and tool boundaries
stable, or still changing week to week?
- Changing → `stage: early`. Every layer applies but tool **order**
  (the validator refuses `expect.tools.order`). Say what unlocks when.
- Stable → `stage: stable`; order checks apply too.
- Real traffic exists → say that analyze can mine its traces.

## 7. Interview the human

Ask the questions in [interview.md](interview.md) (boundaries, business rules,
good answers, the domain arbiter, `safe_to_attack`, a judge on production data)
and record the answers where it says.
