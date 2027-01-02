// bin/evalup (#41): one command on PATH for every script, no behaviour change. Ported from tests/test_bin.py
// (stage 6, lane 6).
//
// Since the cutover (0.4.0) bin/evalup is POSIX sh: it checks Bun and starts scripts/evalup.ts with the pinned
// flags, which runs the CLI in its process.
//
// Claude Code puts a plugin's bin/ on the Bash tool's PATH while the plugin is enabled, so `Bash(evalup *)` can
// cover every script. That only holds while the dispatcher is a pass-through: these tests pin that each subcommand
// is exactly one script, and that arguments, stdin, stdout, stderr and the exit code reach the caller unchanged.
//
// The Python's `os.name == "posix"` guards and its "POSIX sh" / "no symlinks" skips are gone: evalup's tests run on
// POSIX only (macOS and Linux), where every guard held and no skip fired. A symlink that cannot be made now fails
// the test instead of skipping it.
import { describe, test } from "bun:test";
import { accessSync, chmodSync, constants, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { type PyDict, loads } from "../scripts/_pyjson.ts";
import { shlexQuote, sortedStrs, splitlines, strip } from "../scripts/_pystr.ts";
import { ROOT, type RunOptions, type RunResult, cli, run, useCleanups } from "./support/proc.ts";
import { assertEqual, assertIn, assertIsNone, assertIsNotNone, assertNotIn, assertTrue, subTests } from
  "./support/assert.ts";
import { at } from "./twins.ts";

const BIN = join(ROOT, "bin", "evalup");
const SCRIPTS = join(ROOT, "scripts");
const CLIS = sortedStrs(readdirSync(SCRIPTS).filter((n) => n.endsWith(".ts") && !n.startsWith("_") && n !== "evalup.ts"))
  .map((n) => join(SCRIPTS, n));

/** Path.stem. */
function stem(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

function runBin(argv: string[], exe = BIN, opts: RunOptions = {}): Promise<RunResult> {
  return run([exe, ...argv], opts);
}

function direct(script: string, argv: string[], opts: RunOptions = {}): Promise<RunResult> {
  return run([...cli(script), ...argv], opts);
}

/** (returncode, stdout, stderr), the triple the Python compared. */
function triple(p: RunResult): [number, string, string] {
  return [p.code, p.stdout, p.stderr];
}

/** A direct start's triple as bin/evalup gives it: the usage and error lines name the command typed (`evalup gate`),
 * not the file (`gate.ts`); nothing else differs. */
function asCommand(p: RunResult, script: string): [number, string, string] {
  const file = `${stem(script)}.ts`;
  const command = `evalup ${stem(script).replaceAll("_", "-")}`;
  const fix = (text: string): string =>
    text.replaceAll(`usage: ${file} `, `usage: ${command} `).replaceAll(`\n${file}: error: `, `\n${command}: error: `);
  return [p.code, fix(p.stdout), fix(p.stderr)];
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

describe("TestDispatcher", () => {
  const cleanups = useCleanups();
  const mkTmp = (): string => {
    const tmp = mkdtempSync(join(tmpdir(), "evalup-bin-"));
    cleanups.add(() => rmSync(tmp, { recursive: true, force: true }));
    return tmp;
  };

  test("test_is_an_executable_file_with_a_posix_sh_shebang", () => {
    assertTrue(isFile(BIN));
    assertTrue(isExecutable(BIN), "chmod +x bin/evalup");
    const first = readFileSync(BIN, "utf8").split("\n", 1)[0];
    assertEqual(first, "#!/bin/sh");
  });

  test("test_help_lists_every_cli_and_nothing_else", async () => {
    const proc = await runBin(["--help"]);
    assertEqual(proc.code, 0, proc.stderr);
    const listed = splitlines(proc.stdout).filter((l) => l.startsWith("  ")).map((l) => strip(l).split(" ")[0] as string);
    assertEqual(sortedStrs(listed), sortedStrs(CLIS.map((p) => stem(p).replaceAll("_", "-"))));
  });

  test("help: a line says what each command does, in two groups, and no script is loaded to print it (#317)", async () => {
    const { stdout } = await runBin(["--help"]);
    const [people, skills] = stdout.slice(stdout.indexOf("commands:\n")).split("\nused by the skills:\n") as [string, string];
    for (const name of ["compare", "gate", "run-cases", "pin-baseline"]) assertIn(`\n  ${name} `, people);
    for (const name of ["stats", "score-answer", "seal-record"]) assertIn(`  ${name} `, skills);
    for (const line of splitlines(stdout).filter((l) => l.startsWith("  "))) {
      assertTrue(/^ {2}[a-z-]+ {2,}\S.{10,}$/.test(line) && line.length <= 100, line);
    }
    // A copy whose scripts all fail to load still prints it.
    const plugin = join(mkTmp(), "plugin");
    for (const part of [".claude-plugin", "bin", "scripts", "bunfig.toml", "tsconfig.json"]) cpSync(join(ROOT, part), join(plugin, part), { recursive: true });
    for (const script of CLIS) writeFileSync(join(plugin, "scripts", basename(script)), 'throw new Error("loaded");\n');
    assertEqual((await runBin(["--help"], join(plugin, "bin", "evalup"))).stdout, stdout);
  });

  test("test_no_arguments_is_usage_on_stderr_exit_2", async () => {
    const proc = await runBin([]);
    assertEqual(proc.code, 2);
    assertEqual(proc.stdout, "");
    assertIn("usage: evalup", proc.stderr);
  });

  test("test_unknown_command_is_exit_2_naming_it", async () => {
    const proc = await runBin(["nope"]);
    assertEqual(proc.code, 2);
    assertIn("unknown command 'nope'", proc.stderr);
    assertEqual(proc.stdout, "");
  });

  test("test_version_is_the_manifests_and_the_line_every_subcommand_prints", async () => {
    // #327. Run from an install-like copy without the repo around it, through a symlink, in another directory.
    const tmp = mkTmp();
    const plugin = join(tmp, "plugin");
    for (const part of [".claude-plugin", "bin", "scripts", "bunfig.toml", "tsconfig.json"]) {
      cpSync(join(ROOT, part), join(plugin, part), { recursive: true });
    }
    const link = join(tmp, "evalup");
    symlinkSync(join(plugin, "bin", "evalup"), link);
    const got = await runBin(["--version"], link, { env: { CLAUDE_PLUGIN_ROOT: null }, cwd: tmp });
    assertEqual(got.code, 0, got.stderr);
    assertEqual(got.stderr, "");
    const manifest = loads(readFileSync(join(plugin, ".claude-plugin", "plugin.json"), "utf8"));
    assertIn(at(manifest, "version"), got.stdout);
    assertEqual(triple(got), triple(await runBin(["stats", "--version"])));
  });

  test("test_every_subcommand_help_is_its_scripts_help", async () => {
    await subTests((s) => `command=${stem(s).replaceAll("_", "-")}`, CLIS, async (script) => {
      const name = stem(script).replaceAll("_", "-");
      const got = await runBin([name, "--help"]);
      const want = await direct(script, ["--help"]);
      assertEqual(got.code, 0, got.stderr);
      assertTrue(strip(got.stdout));
      assertEqual(triple(got), asCommand(want, script));
    });
  });

  test("test_underscore_and_py_spellings_are_the_same_command", async () => {
    const want = (await runBin(["run-cases", "--help"])).stdout;
    await subTests("spelling", ["run_cases", "run_cases.py", "run-cases.py"], async (spelling) => {
      assertEqual((await runBin([spelling, "--help"])).stdout, want);
    });
  });

  test("test_a_scripts_error_and_exit_code_pass_through", async () => {
    const got = await runBin(["gate"]);
    const want = await direct("gate", []);
    assertEqual(got.code, 2);
    assertEqual(triple(got), asCommand(want, "gate"));
    assertIn("evalup gate: error: ", got.stderr);
  });

  test("test_arguments_and_stdin_reach_the_script_untouched", async () => {
    // One argument with spaces, a `$` and quotes arrives as one literal argument: the script names it back in its
    // error.
    const odd = "no such file $HOME 'x'.json";
    const argv = ["--no-capabilities", "--cases", odd];
    let got = await runBin(["validate-cases", ...argv]);
    assertEqual(got.code, 2);
    assertIn(odd, got.stdout);
    let want = await direct("validate_cases", argv);
    assertEqual(triple(got), asCommand(want, "validate_cases"));
    // stdin reaches the script: `--cases -` lints what is piped in.
    const suite = '{"cases": [{"category": "happy"}]}';
    got = await runBin(["validate-cases", "--no-capabilities", "--cases", "-"], BIN, { input: suite });
    want = await direct("validate_cases", ["--no-capabilities", "--cases", "-"], { input: suite });
    assertEqual(got.code, 1);
    assertIn('"missing_id"', got.stdout);
    assertEqual(triple(got), asCommand(want, "validate_cases"));
  });

  test("test_finds_the_scripts_through_a_symlink", async () => {
    // A plugin may be installed by copy or linked; the dispatcher resolves its own path, because CLAUDE_PLUGIN_ROOT
    // is not set for commands the Bash tool runs.
    const tmp = mkTmp();
    const link = join(tmp, "evalup");
    symlinkSync(BIN, link);
    const proc = await runBin(["stats", "--help"], link, { env: { CLAUDE_PLUGIN_ROOT: null }, cwd: tmp });
    assertEqual(proc.code, 0, proc.stderr);
    assertIn("usage: evalup stats ", proc.stdout);
  });

  test("test_the_working_directory_and_bun_options_change_nothing", async () => {
    // Bun reads the bunfig.toml (its preload) and tsconfig.json (its paths) of the directory it starts in, which is
    // the user's project, and BUN_OPTIONS from the environment; bin/evalup pins the first two to the plugin's own
    // files and unsets the third.
    const tmp = mkTmp();
    writeFileSync(join(tmp, "pre.ts"), 'console.log("PRELOADED"); process.exit(9)\n');
    writeFileSync(join(tmp, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
    writeFileSync(join(tmp, "f.ts"), 'console.log("HIJACKED"); process.exit(8)\n');
    writeFileSync(join(tmp, "tsconfig.json"), '{"compilerOptions": {"paths": {"*": ["./f.ts"]}}}\n');
    writeFileSync(join(tmp, ".env"), "EVALUP_SEEN_DOTENV=1\n");
    const got = await runBin(["stats", "--help"], BIN, { env: { BUN_OPTIONS: `--preload ${join(tmp, "pre.ts")}` }, cwd: tmp });
    const want = await direct("stats", ["--help"]);
    assertEqual(triple(got), asCommand(want, "stats"));
    assertIn("usage: evalup stats ", got.stdout);
  });

  test("test_a_relative_start_with_cdpath_set_finds_the_plugin", async () => {
    // Stage 5-C (Sol's finding 4): `CDPATH=. bin/evalup` from evalup/ made `cd bin/..` print the directory into the
    // root it computed.
    const rel = relative(ROOT, BIN);
    const want = await direct("stats", ["--version"]);
    await subTests("CDPATH", [".", ROOT, `${dirname(ROOT)}:.`], async (cdpath) => {
      // A relative argv[0] is looked up from cwd, as subprocess.run(cwd=) does on POSIX.
      const got = await run([rel, "stats", "--version"], { cwd: ROOT, env: { CDPATH: cdpath } });
      assertEqual(triple(got), triple(want));
    });
  });

  test("test_no_bun_or_an_old_bun_is_named_exit_127", async () => {
    const tmp = mkTmp();
    // PATH with the tools bin/evalup needs and no bun.
    const tools = join(tmp, "tools");
    mkdirSync(tools);
    for (const tool of ["readlink", "dirname", "awk"]) {
      const found = Bun.which(tool);
      assertIsNotNone(found, tool);
      symlinkSync(found as string, join(tools, tool));
    }
    const env = { PATH: tools };
    let proc = await runBin(["stats", "--help"], BIN, { env });
    assertEqual(proc.code, 127);
    assertEqual(proc.stdout, "");
    assertIn("needs Bun 1.4.3 or newer, and `bun` is not on PATH", proc.stderr);
    const cases: [string, boolean][] = [["1.4.2", false], ["1.3.99", false], ["0.9.9", false], ["", false],
      ["1.4.3", true], ["1.5.0", true], ["2.0.0-canary.1", true]];
    await subTests(([version]) => `version=${JSON.stringify(version)}`, cases, async ([version, ok]) => {
      const bun = join(tools, "bun");
      writeFileSync(bun, "#!/bin/sh\n" + `[ "$1" = --version ] && { echo "${version}"; exit 0; }\n` +
        "echo RAN; exit 0\n");
      chmodSync(bun, 0o755);
      proc = await runBin(["stats", "--help"], BIN, { env });
      if (ok) {
        assertEqual([proc.code, proc.stdout], [0, "RAN\n"], proc.stderr);
      } else {
        assertEqual(proc.code, 127);
        assertIn(`needs Bun 1.4.3 or newer; \`bun --version\` says ${version || "nothing"}.`, proc.stderr);
      }
    });
  });
});

// hooks/check-bun.sh, the SessionStart hook: silent when Bun is fine, one plain warning as hook JSON when it is
// missing or old, never a block.
describe("TestCheckBunHook", () => {
  const HOOK = join(ROOT, "hooks", "check-bun.sh");
  const cleanups = useCleanups();

  test("test_is_registered_for_session_start", () => {
    const doc = loads(readFileSync(join(ROOT, "hooks", "hooks.json"), "utf8"));
    const entries = at(doc, "hooks", "SessionStart") as unknown[];
    if (entries.length !== 1) throw new Error(`ValueError: expected 1 SessionStart entry, got ${entries.length}`);
    const hooks = at(entries[0], "hooks") as unknown[];
    if (hooks.length !== 1) throw new Error(`ValueError: expected 1 hook, got ${hooks.length}`);
    const hook = hooks[0];
    assertEqual(at(hook, "type"), "command");
    assertIn("${CLAUDE_PLUGIN_ROOT}/hooks/check-bun.sh", at(hook, "command"));
    assertEqual([...(at(doc, "hooks") as PyDict).keys()], ["SessionStart", "PreToolUse"]);
    assertTrue(isExecutable(HOOK));
  });

  /** The hook's run with a PATH whose bun says `version` (null: no bun). */
  async function hook(version: string | null): Promise<PyDict | null> {
    const tmp = mkdtempSync(join(tmpdir(), "evalup-hook-"));
    cleanups.add(() => rmSync(tmp, { recursive: true, force: true }));
    for (const tool of ["head", "tr", "awk"]) symlinkSync(Bun.which(tool) as string, join(tmp, tool));
    if (version !== null) {
      const bun = join(tmp, "bun");
      writeFileSync(bun, `#!/bin/sh\nprintf '%s\\n' ${shlexQuote(version)}\n`);
      chmodSync(bun, 0o755);
    }
    const proc = await run([HOOK], { cleanEnv: true, env: { PATH: tmp } });
    assertEqual(proc.code, 0, proc.stderr);
    assertEqual(proc.stderr, "");
    return proc.stdout ? (loads(proc.stdout) as PyDict) : null;
  }

  test("test_silent_when_bun_is_new_enough", async () => {
    await subTests("version", ["1.4.3", "1.4.10", "2.0.0-canary.3+abc"], async (version) => {
      assertIsNone(await hook(version));
    });
  });

  test("test_warns_once_and_never_blocks_when_bun_is_missing_or_old", async () => {
    const cases: [string | null, string][] = [[null, "bun is not on PATH"], ["1.4.2", "bun --version says 1.4.2"],
      ["", "bun --version says nothing"], ['1.0"\\x', "bun --version says 1.0x"]];
    await subTests(([version]) => `version=${JSON.stringify(version)}`, cases, async ([version, says]) => {
      const out = await hook(version);
      assertNotIn("decision", out);
      assertNotIn("continue", out);
      assertIn(says, at(out, "systemMessage"));
      assertIn("Bun 1.4.3 or newer", at(out, "systemMessage"));
      assertEqual(at(out, "hookSpecificOutput"), {
        hookEventName: "SessionStart",
        additionalContext: at(out, "systemMessage"),
      });
    });
  });
});
