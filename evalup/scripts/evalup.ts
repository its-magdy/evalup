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
// The table is static, and each CLI is imported only when it is the one asked for, so a start loads one CLI.
import { DISPATCHED, DISPATCHED_PROG, VERSION_LINE, writeStderr, writeStdout } from "./_common.ts";
import { pyRepr } from "./_pystr.ts";

/** Subcommand name, the script's file name in this directory, and its import. */
const COMMANDS: readonly (readonly [string, string, () => Promise<unknown>])[] = [
  ["build-review-viewer", "build_review_viewer.ts", () => import("./build_review_viewer.ts")],
  ["candidate", "candidate.ts", () => import("./candidate.ts")],
  ["cluster-failures", "cluster_failures.ts", () => import("./cluster_failures.ts")],
  ["compare", "compare.ts", () => import("./compare.ts")],
  ["converse", "converse.ts", () => import("./converse.ts")],
  ["convert-suite", "convert_suite.ts", () => import("./convert_suite.ts")],
  ["detect-loops", "detect_loops.ts", () => import("./detect_loops.ts")],
  ["find-state", "find_state.ts", () => import("./find_state.ts")],
  ["gate", "gate.ts", () => import("./gate.ts")],
  ["judge-run", "judge_run.ts", () => import("./judge_run.ts")],
  ["make-plan", "make_plan.ts", () => import("./make_plan.ts")],
  ["normalize-trace", "normalize_trace.ts", () => import("./normalize_trace.ts")],
  ["optimize-plan", "optimize_plan.ts", () => import("./optimize_plan.ts")],
  ["pin-baseline", "pin_baseline.ts", () => import("./pin_baseline.ts")],
  ["prelook-fix", "prelook_fix.ts", () => import("./prelook_fix.ts")],
  ["reduce-repeats", "reduce_repeats.ts", () => import("./reduce_repeats.ts")],
  ["rule-report", "rule_report.ts", () => import("./rule_report.ts")],
  ["run-cases", "run_cases.ts", () => import("./run_cases.ts")],
  ["run-history", "run_history.ts", () => import("./run_history.ts")],
  ["score-agreement", "score_agreement.ts", () => import("./score_agreement.ts")],
  ["score-answer", "score_answer.ts", () => import("./score_answer.ts")],
  ["score-args", "score_args.ts", () => import("./score_args.ts")],
  ["score-authz", "score_authz.ts", () => import("./score_authz.ts")],
  ["score-cost", "score_cost.ts", () => import("./score_cost.ts")],
  ["score-execution", "score_execution.ts", () => import("./score_execution.ts")],
  ["score-routing", "score_routing.ts", () => import("./score_routing.ts")],
  ["seal-record", "seal_record.ts", () => import("./seal_record.ts")],
  ["sim-replay", "sim_replay.ts", () => import("./sim_replay.ts")],
  ["sim-run", "sim_run.ts", () => import("./sim_run.ts")],
  ["stats", "stats.ts", () => import("./stats.ts")],
  ["trajectory-match", "trajectory_match.ts", () => import("./trajectory_match.ts")],
  ["validate-cases", "validate_cases.ts", () => import("./validate_cases.ts")],
  ["wait-run", "wait_run.ts", () => import("./wait_run.ts")],
  ["write-artifact", "write_artifact.ts", () => import("./write_artifact.ts")],
];

function usage(): string {
  const lines = [
    "usage: evalup <command> [args...]",
    "",
    "Runs the evalup script of that name with the rest of the arguments.",
    "`evalup <command> --help` shows that script's own help.",
    "",
    "commands:",
  ];
  for (const [name] of COMMANDS) lines.push("  " + name);
  return lines.join("\n") + "\n";
}

/** The CLI the subcommand names, or null. */
function lookup(arg: string): (typeof COMMANDS)[number] | null {
  let name = arg.replaceAll("_", "-");
  if (name.endsWith(".py")) name = name.slice(0, -3);
  return COMMANDS.find((c) => c[0] === name) ?? null;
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
