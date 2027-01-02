# evalup

> Point it at an AI feature and, in one session, see which answers are wrong, with evidence you can check, and which prompt to fix.

[![ci](https://github.com/its-magdy/evalup/actions/workflows/ci.yml/badge.svg)](https://github.com/its-magdy/evalup/actions/workflows/ci.yml)
![version](https://img.shields.io/badge/version-0.6.0-blue)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

evalup is a Claude Code plugin for LLM chat and agent apps. It reads your
app's code, writes test cases, runs them against the app, and scores each
answer in layers, so a failure points at one prompt or tool description, not
at "the model". Claude does the judgment work; dependency-free TypeScript
CLIs on Bun do the scoring, so CI can gate on the numbers without Claude.

![Terminal recording: the bundled quickstart passes six cases. Run again with the demo app made to answer in bullets, all six cases fail, and the report names the broken rule with its quote and source line. The last command prints one of the app's bulleted replies.](assets/quickstart-demo.gif)

*The bundled quickstart, run from the command line; it is not a Claude session.
The output is real and plays at its own speed; a script typed the commands and
paused between them. The second run plants a fault in the demo app
(`--break-rule`). In Claude Code, `/evalup:start` writes the cases for your own
app and runs them with the same CLIs. [Run it yourself](#see-a-run-in-30-seconds-no-app-no-claude).*

What it is built around:

- **Deterministic, layered scores.** Routing F1 with a confusion matrix, tool
  and trajectory matching, answer checks, execution accuracy against a
  read-only oracle, authorization read from the tool-call log (and the final
  answer, for forbidden record IDs). Scripts produce every gated number, so
  the same replies always score the same.
- **Business rules with their sources.** `discover` records each rule with a
  quote, source and date; a run reports by rule id which rules passed,
  checked by script where a script can check them.
- **Runs it can compare.** Canaries, a fixed subset with versioned answers,
  abort a run when one fails, so drift stops the run instead of skewing it.
  A diff against a baseline with another dataset, scoring version or repeat
  count is refused, and so is a diff of two judge passes by different judges.
- **A keep/revert gate on a sealed holdout.** `/evalup:optimize` edits one
  prompt at a time in your app's own source and keeps the edit only if, on a
  holdout it never tuned on, the posterior probability that it is better is
  at least 0.95 and it moved more cases than re-running the unchanged app
  does. Otherwise evalup restores the files it saved before the edit (if
  someone changed them since, it stops and says so). You approve every kept
  edit.

**What a live app has shown:** the live proof
([#27](https://github.com/its-magdy/evalup/issues/27), closed 2026-11-27)
scored the tool-use layers from a real app's stream, kept one optimize edit
on a 45-case sealed holdout (P = 0.994; its training run was not positive),
and ran scripted conversations. The judge agreed with model labels on 19 of
20 criteria (8 cases). Judged verdicts never gate in this version; a gate
on them is not built, and would wait for a live calibration of at least 100
labelled cases and a bar the owner decides. Known gaps are in
[`evalup/README.md`](evalup/README.md#limits); how evalup sits beside
deepeval, promptfoo, RELAI and evals-skills is [below](#neighbours).

## Quick start

evalup is tested on macOS and Linux, [not on Windows or WSL](#prerequisites).
You need Claude Code, Git (Claude Code clones the plugin with it) and
[Bun](https://bun.sh) 1.4.3 or newer on `PATH` (`curl -fsSL
https://bun.sh/install | bash`). Install the plugin from GitHub:

```bash
claude plugin marketplace add its-magdy/evalup#v0.6.0
claude plugin install evalup@evalup
```

Inside a session the same two steps are `/plugin marketplace add
its-magdy/evalup#v0.6.0` and `/plugin install evalup@evalup`. Leave out
`#v0.6.0` to track `main`. A marketplace named `evalup` that you added
before (from a clone, or another ref) must go first: `claude plugin
marketplace remove evalup`, which also uninstalls the plugin. Then start a new session (or run
`/reload-plugins`) and point it at your app:

```
> /evalup:start path/to/your/app
```

---

- [Quick start](#quick-start)
- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Usage](#usage)
- [Commands](#commands)
- [Neighbours](#neighbours)
- [Repository layout](#repository-layout)
- [Running tests](#running-tests)
- [Contributing](#contributing)
- [License](#license)

---

## Prerequisites

- **macOS or Linux**, the supported platforms. CI runs the test suite on
  macOS and on Ubuntu. It has no native Windows or WSL job, so neither is
  tested.
- **Claude Code** and **Git** (for the GitHub install)
- **[Bun](https://bun.sh) 1.4.3+** on `PATH`: every evalup command runs on
  it, with nothing else to install (no Python: since 0.5.0 nothing evalup
  runs needs it).
- **An app you can call**: an HTTP endpoint that returns one JSON body or a
  server-sent event stream, or a command that takes JSON on stdin and
  replies on stdout (a CLI, or a short shim in your app's own language,
  Python included).
- **Optional:** tool calls the reply itself carries (an AG-UI stream, or a
  list in the JSON body), or OpenTelemetry GenAI traces in a file or in
  Jaeger. Without them, answer checks still score on the reply's text, and
  routing does when the reply names the route (a response field or an HTTP
  status); tool use, trajectory and cost need them.

No judge API key is needed. Judging and judge calibration use Claude Code
subagents; judged verdicts are shown as provisional and never gate.

---

## Installation

The [Quick start](#quick-start) installs from GitHub. To install from a
clone instead (for the 30-second demo below or `--plugin-dir`), clone the
latest release, **v0.6.0**. To work on the plugin, clone `main` (leave out
`--branch v0.6.0`); its test commands are the ones below.

```bash
git clone --branch v0.6.0 https://github.com/its-magdy/evalup.git evalup-repo
```

Then install it through the clone's marketplace, so every session has the
plugin:

```bash
claude plugin marketplace add ./evalup-repo
claude plugin install evalup@evalup
```

Or load it for one session:

```bash
claude --plugin-dir ./evalup-repo/evalup
```

Check a clone without starting a session:

```bash
evalup-repo/evalup/bin/evalup stats --version
```

```
evalup harness 0.6.0 (scoring 3)
```

Configuration, where state lives (`your-app/.evalup/`), and the permission
rules a headless run needs are in [`evalup/README.md`](evalup/README.md#configuration).

---

## Usage

### See a run in 30 seconds (no app, no Claude)

This needs a clone ([Installation](#installation)); the GitHub install
alone does not give you one.

```bash
cd evalup-repo/evalup
bun examples/quickstart/demo.ts --break
```

It starts a two-domain demo app on a local port and runs six cases through the
real runner and scorers. `--break` plants a flaw, so the gate closes:

```
  c-2d7c6a11  fail       <- failed: answer
  c-3a5e47d9  pass
  ...
routing: accuracy 1.0, macro-F1 1.0

smoke-20260930T165304Z: FAIL
  6 cases: 5 pass, 1 fail (1 gating), 0 unscored, 0 skipped
  infra 0.0%, crash 0.0%, scorer errors 0
  NOT scored this run: authz, cost_latency, loops, multi_turn, tool_selection, trajectory
  judged layers: unjudged (mode: smoke)
  gate closed: 1 gating failure(s): c-2d7c6a11 (answer)
```

Drop `--break` for a passing run, or use `--break-rule` for the failing run in
the recording at the top; add `--keep` to keep the run directory and its HTML
review page.

### First session on your app

```
> /evalup:start path/to/your/app
```

The first session ends in a scored run. It:

1. reads your code and states what it can and cannot measure
2. shows the top design findings
3. writes about a dozen test cases
4. runs them and shows what failed and where

Tracing, a fuller suite with a sealed holdout, judge calibration and the
optimizer are later steps you ask for. `/evalup:start` says what each one costs.

### Improve a prompt

```
> /evalup:optimize --surface <prompt-id|tool> --budget $5
```

It proposes one change at a time and keeps it only if, on the sealed holdout,
the posterior probability that it is better is at least 0.95 and it changed
more cases than re-running the unchanged app does. You approve every kept edit.

Edited something yourself? Run the suite before and after, then ask:

```bash
bin/evalup compare your-app/.evalup/reports/regression-20260902T120000Z your-app/.evalup/reports/regression-20260901T120000Z
```

The run after the edit comes first. It lists the cases fixed, broken and
unchanged, and says when the two runs are too few or too different to conclude
anything. Both answers are shown only when both runs declare
`data.may_contain_pii: false` in `adapter.yaml`; otherwise it says where the
answer files are.

### In CI, without Claude

[`evalup/ci/github-actions.yml`](evalup/ci/github-actions.yml) is a workflow
to copy into your app's repository; it fetches the plugin itself. By hand,
from the plugin directory of a clone, the last step is:

```bash
bin/evalup gate your-app/.evalup/reports --latest --mode regression
```

Exits `0` open, `1` closed, `2` bad input. The five-script recipe that builds
and runs the suite first is in [`evalup/README.md`](evalup/README.md#without-claude-ci).

---

## Commands

| Command | Description |
|---|---|
| `/evalup:start [path]` | Detects where you are and does the next step: setup, first run, or what to do next |
| `/evalup:discover [path-or-url]` | Profiles the app; writes the adapter and profile |
| `/evalup:generate` | Builds or extends the dataset: coverage grid, targeted review, splits |
| `/evalup:run` | Executes and scores every applicable layer; diffs against the baseline |
| `/evalup:analyze` | Clusters failures, reviews real transcripts, calibrates the judge |
| `/evalup:optimize` | Failure-driven prompt and tool-description edits with statistical keep/revert |
| `/evalup:help` | Explains any of this |

Flags, run modes, the scored layers and known limits are in
[`evalup/README.md`](evalup/README.md#commands).

---

## Neighbours

Checked 2026-11-22. Each of these also ships as a Claude Code plugin or skills.

| Project | What it is |
|---|---|
| [deepeval](https://github.com/confident-ai/deepeval) | A Python evaluation framework: metrics, many of them LLM-judged, run like unit tests; an official plugin for evals and tracing. |
| [promptfoo](https://github.com/promptfoo/promptfoo) | Declarative-config evals and red-teaming from the command line and CI; an official plugin. evalup does no red-teaming and points to promptfoo for it. |
| [RELAI agent-eval-loop](https://github.com/relai-ai/agent-eval-loop) | The closest neighbour: a Claude Code and Codex plugin that discovers risks, builds frozen end-to-end evals (Harbor or native runners) with reviewed graders, and improves an agent on a branch with before-and-after scores and optional held-out evals. |
| [ai-evals-course/evals-skills](https://github.com/ai-evals-course/evals-skills) | Skills for eval methodology: error analysis, synthetic data, judge prompts (replaces the deprecated `hamelsmu/evals-skills`). It does not run cases against an app. |

evalup's difference is in the list at the top: script-only gated scores in
named layers, rules scored by id against their sources, canaries and refused
diffs, and a stated Bayesian keep rule over a measured noise floor.

---

## Repository layout

| Path | Contents |
|---|---|
| `evalup/` | The plugin: 7 skills, 4 agents, 34 CLI scripts, specs in `docs/`, the worked example in `examples/quickstart/` |
| `evalup/evals/` | `claude plugin eval` cases |
| `assets/` | The recording above, kept out of the plugin so an install does not carry it |
| `.claude-plugin/marketplace.json` | The marketplace that `claude plugin marketplace add` reads |
| `EVAL-DESIGN-RECOMMENDATION.md`, `research/` | Why the plugin works the way it does |

---

## Running tests

From `evalup/`:

```bash
bun install --frozen-lockfile && bun run typecheck && bun run lint:ts
bun run test                                             # tests-ts/, in parallel
uv run --group dev ruff check --config ruff.toml .       # pinned ruff; --config is required
```

CI runs the same checks, on Linux and macOS, on every pull request and every
push to `main`.

---

## Contributing

Read [`evalup/CONTRIBUTING.md`](evalup/CONTRIBUTING.md) before changing the
plugin. It has the checks and the rules that look arbitrary until you
break one.

---

## License

MIT. See [`LICENSE`](LICENSE).
