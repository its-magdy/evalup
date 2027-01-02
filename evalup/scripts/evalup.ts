// evalup: one command for the plugin's CLIs (#41). bin/evalup (POSIX sh) checks Bun and starts this file with the
// pinned flags (scripts/_common.ts scriptArgv); this file picks the CLI and runs it in the same process.
//
// Claude Code puts a plugin's bin/ on the Bash tool's PATH while the plugin is enabled, so a skill can call
// `evalup run-cases ...`, and one allow rule, `Bash(evalup *)`, covers every CLI.
//
// Each subcommand is one script in this directory, named with `-` for `_` (`run-cases` is run_cases.ts; `run_cases`
// and `run_cases.py` are accepted too, as before the TypeScript port). Everything after the subcommand goes to the
// script untouched: same arguments, stdin, stdout, stderr and exit code. Nothing here parses a script's arguments.
// The CLI runs as if started directly: process.argv is the script's (its usage line says `usage: evalup stats`, the
// command typed, through DISPATCHED_PROG; started directly it says `usage: stats.ts`), and its entry block (`if (isMain(import.meta))`, _common.ts) runs and exits, as Python's exec of the script did.
//
// The two tables are static, `--help`'s lines among them, and each CLI is imported only when it is the one asked for, so a start loads one CLI.
import { DISPATCHED, DISPATCHED_PROG, VERSION_LINE, writeStderr, writeStdout } from "./_common.ts";
import { pyRepr } from "./_pystr.ts";

type Command = readonly [name: string, file: string, load: () => Promise<unknown>, what: string];

/** The commands a person runs, in the order of use: subcommand name, the script's file name in this directory, its
 * import, and what `evalup --help` says it does, in one line. */
const COMMANDS: readonly Command[] = [
  ["run", "run.ts", () => import("./run.ts"),
    "Run your suite in one go: check it, plan, run, score and gate"],
  ["compare", "compare.ts", () => import("./compare.ts"),
    "Did my edit help? Fixed, broken and unchanged cases between two runs"],
  ["gate", "gate.ts", () => import("./gate.ts"),
    "Did the run pass? Exit 0 or 1, for you or CI, alone or against a baseline"],
  ["run-cases", "run_cases.ts", () => import("./run_cases.ts"),
    "Run a plan's cases against your app and score them"],
  ["make-plan", "make_plan.ts", () => import("./make_plan.ts"),
    "Build the plan a run needs from your converted suite"],
  ["validate-cases", "validate_cases.ts", () => import("./validate_cases.ts"),
    "Check a suite, profile and adapter for mistakes before a run"],
  ["convert-suite", "convert_suite.ts", () => import("./convert_suite.ts"),
    "Turn the YAML suite, adapter and profile into the JSON the others read"],
  ["pin-baseline", "pin_baseline.ts", () => import("./pin_baseline.ts"),
    "Make a finished regression run the one later runs are compared with"],
  ["run-history", "run_history.ts", () => import("./run_history.ts"),
    "Pass rate, cost and trends over all your runs"],
  ["rule-report", "rule_report.ts", () => import("./rule_report.ts"),
    "One run by business rule: which rules held and which failed"],
  ["build-review-viewer", "build_review_viewer.ts", () => import("./build_review_viewer.ts"),
    "Make an HTML page to read a run or review labels"],
  ["wait-run", "wait_run.ts", () => import("./wait_run.ts"),
    "Wait for a run in the background, and say if it can be resumed"],
];

/** The ones the skills and the runner call; they work by hand too. */
const INTERNAL: readonly Command[] = [
  ["candidate", "candidate.ts", () => import("./candidate.ts"),
    "Snapshot, diff, decide and revert an optimize edit"],
  ["cluster-failures", "cluster_failures.ts", () => import("./cluster_failures.ts"),
    "Group a run's failures for analysis"],
  ["converse", "converse.ts", () => import("./converse.ts"),
    "Send one turn of a simulated conversation"],
  ["detect-loops", "detect_loops.ts", () => import("./detect_loops.ts"),
    "Find repeated tool calls in one trajectory"],
  ["find-state", "find_state.ts", () => import("./find_state.ts"),
    "Find where a project's eval state lives"],
  ["judge-run", "judge_run.ts", () => import("./judge_run.ts"),
    "Plan, record and merge a judge pass over a run"],
  ["normalize-trace", "normalize_trace.ts", () => import("./normalize_trace.ts"),
    "Turn OpenTelemetry spans into a tool-call trajectory"],
  ["optimize-plan", "optimize_plan.ts", () => import("./optimize_plan.ts"),
    "Work out what an optimize loop can decide before it spends anything"],
  ["prelook-fix", "prelook_fix.ts", () => import("./prelook_fix.ts"),
    "Fix a sealed case before the first holdout look"],
  ["reduce-repeats", "reduce_repeats.ts", () => import("./reduce_repeats.ts"),
    "Pass@k and pass^k from repeated tries"],
  ["score-agreement", "score_agreement.ts", () => import("./score_agreement.ts"),
    "How well the judge agrees with human labels"],
  ["score-answer", "score_answer.ts", () => import("./score_answer.ts"),
    "Score one answer"],
  ["score-args", "score_args.ts", () => import("./score_args.ts"),
    "Score one trajectory's tool arguments"],
  ["score-authz", "score_authz.ts", () => import("./score_authz.ts"),
    "Score one case for forbidden tools and leaked records"],
  ["score-cost", "score_cost.ts", () => import("./score_cost.ts"),
    "Tokens, cost and latency of a run"],
  ["score-execution", "score_execution.ts", () => import("./score_execution.ts"),
    "Score one result against the expected data"],
  ["score-routing", "score_routing.ts", () => import("./score_routing.ts"),
    "Score which route each case took"],
  ["seal-record", "seal_record.ts", () => import("./seal_record.ts"),
    "Record the noise pair of a holdout seal, and archive it"],
  ["sim-replay", "sim_replay.ts", () => import("./sim_replay.ts"),
    "Turn a simulated conversation into a scripted case"],
  ["sim-run", "sim_run.ts", () => import("./sim_run.ts"),
    "Simulated conversations beside a run (experimental)"],
  ["stats", "stats.ts", () => import("./stats.ts"),
    "The keep rule: is one set of verdicts better than another?"],
  ["trajectory-match", "trajectory_match.ts", () => import("./trajectory_match.ts"),
    "Score one trajectory's tool calls and their order"],
  ["write-artifact", "write_artifact.ts", () => import("./write_artifact.ts"),
    "Write a report or findings file into the state directory"],
];

function usage(): string {
  const width = Math.max(...[...COMMANDS, ...INTERNAL].map(([name]) => name.length));
  const lines = (group: readonly Command[]): string[] => group.map(([name, , , what]) => `  ${name.padEnd(width)}  ${what}`);
  return [
    "usage: evalup <command> [args...]",
    "",
    "`evalup <command> --help` shows that command's own help. In Claude Code, start with /evalup:start.",
    "",
    "commands:",
    ...lines(COMMANDS),
    "",
    "used by the skills:",
    ...lines(INTERNAL),
  ].join("\n") + "\n";
}

/** The CLI the subcommand names, or null. */
function lookup(arg: string): Command | null {
  let name = arg.replaceAll("_", "-");
  if (name.endsWith(".py")) name = name.slice(0, -3);
  return [...COMMANDS, ...INTERNAL].find((c) => c[0] === name) ?? null;
}

/** Usage or an error as an exit status; otherwise runs the CLI, which exits itself. */
async function main(argv: string[]): Promise<number> {
  if (argv.length === 0) {
    writeStderr(usage());
    return 2;
  }
  const arg = argv[0] as string;
  if (arg === "-h" || arg === "--help" || arg === "help") {
    writeStdout(usage());
    return 0;
  }
  if (arg === "--version") {
    writeStdout(VERSION_LINE + "\n");
    return 0;
  }
  const command = lookup(arg);
  if (command === null) {
    writeStderr(`evalup: unknown command ${pyRepr(arg)}\n\n${usage()}`);
    return 2;
  }
  const script = `${import.meta.dir}/${command[1]}`;
  // The script's argv, as a direct `bun <script> args...` has it: its _argparse names it, run_cases passes it on.
  process.argv.splice(1, process.argv.length - 1, script, ...argv.slice(1));
  (globalThis as Record<symbol, unknown>)[DISPATCHED] = script;
  (globalThis as Record<symbol, unknown>)[DISPATCHED_PROG] = `evalup ${command[0]}`;
  await command[2]();
  // Every CLI's entry block exits; reaching here means the script did not run as the program.
  writeStderr(`evalup: ${command[1]} did not run (its entry block is not isMain(import.meta))\n`);
  return 70;
}

process.exit(await main(process.argv.slice(2)));
