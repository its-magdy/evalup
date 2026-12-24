// Convert a state directory's YAML into the JSON validate_cases.py and run_cases.py read: a 1:1 port of
// convert_suite.py (docs/ts-port-handoff.md, stage 2b-D). The Python module's docstring is the documentation; each
// function here names its Python twin.
//
// Where the port differs from the Python, by decision (coordinator, stage 2b-D):
//   - YAML is read by _yaml11 (PyYAML's SafeLoader with convert_suite's duplicate-key refusal, ported), so there is
//     no PyYAML to import and nothing to re-run under uv: yaml_module, rerun_under_uv, uv_command and install_hint
//     have no twin, and EVALUP_NO_UV / EVALUP_PYYAML_VIA_UV are not read. `--self-check` always succeeds:
//     {"ok": true, "pyyaml": "_yaml11", "python": <the bun binary>}. The start skill's PyYAML step and
//     test_gate_and_convert.TestConvertSuiteSelfCheck are rewritten at the cutover (stage 5).
//   - A file is read as Python's open().read() reads it (_common.loadText: strict UTF-8, universal newlines), then
//     _yaml11.loadYaml; a rubric file as bytes, decoded strictly with no newline translation, as Python does.
//
import { createHash } from "node:crypto";
import { type Dirent, readFileSync, readdirSync, statSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  type MakedirsError,
  addVersionFlag,
  die,
  loadText,
  makedirs,
  osErrorStr,
  osPath,
  outputRefusal,
  writeOutput,
  printStderr,
  printStdout,
} from "./_common.ts";
import {
  type JsonValue,
  PyDict,
  PyTypeError,
  PyValueError,
  dumps,
  get,
  isDict,
  loads,
  pyDict,
  pyTypeName,
} from "./_pyjson.ts";
import {
  PyDate,
  PyDateTime,
  PyUnicodeDecodeError,
  compareCodePoints,
  isoformat,
  pyRepr,
  pyStr,
  sortedStrs,
  split,
  splitlines,
  strip,
  utf8Decode,
} from "./_pystr.ts";
import { DOTALL, compile } from "./_pyre.ts";
import { literalSecrets } from "./_secrets.ts";
import { YamlError, type YamlValue, loadYaml } from "./_yaml11.ts";
import { sha256Of } from "./run_cases.ts";

type Dict = PyDict<JsonValue>;

const NOT_A_CASE = "dataset.yaml";
const SCORING_FIELDS = ["oos_handling", "record_id_pattern"] as const;
// The profile keys the combined document carries under "profile": what make_plan.py and validate_cases.py
// --profile read.
const PROFILE_FIELDS = ["schema_version", "stage", "judge", "business_rules", "risks", "app_model"] as const;

// -- Python's standard library, where Node differs ---------------------------------------------------------------

/** os.walk(top) with followlinks=False and no onerror: `visit(root, dirs, files)` top-down, where `visit` may edit
 * `dirs` in place to prune or reorder the walk. A directory that cannot be listed is skipped silently. */
function walk(top: string, visit: (root: string, dirs: string[], files: string[]) => void): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(top, { withFileTypes: true });
  } catch {
    return;
  }
  const dirs: string[] = [];
  const files: string[] = [];
  for (const entry of entries) {
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = statSync(osPath.join(top, entry.name)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    (isDir ? dirs : files).push(entry.name);
  }
  visit(top, dirs, files);
  for (const name of dirs) {
    const path = osPath.join(top, name);
    if (!osPath.islink(path)) walk(path, visit);
  }
}

/** os.path.splitext(p)[0]. */
function splitextRoot(p: string): string {
  const sepIndex = p.lastIndexOf("/");
  const dotIndex = p.lastIndexOf(".");
  if (dotIndex > sepIndex) {
    for (let i = sepIndex + 1; i < dotIndex; i++) if (p[i] !== ".") return p.slice(0, dotIndex);
  }
  return p;
}

/** name.endswith((".yaml", ".yml")). */
function isYamlName(name: string): boolean {
  return name.endsWith(".yaml") || name.endsWith(".yml");
}

/** `' '.join(str(exc).split())`. */
function oneLine(text: string): string {
  return split(text).join(" ");
}

// -- the conversion ----------------------------------------------------------------------------------------------

/** What a parser's message quotes from the file. */
const QUOTED_RE = compile("(['\"]).{2,}\\1", DOTALL);

/** load_yaml(path, withhold=False). `secret`: the file can hold a credential by mistake, so its text is not quoted,
 * only the parser's own words. */
function loadYamlFile(path: string, withhold = false, secret = false): YamlValue {
  const text = loadText(path) as string;
  try {
    return loadYaml(text);
  } catch (exc) {
    if (!(exc instanceof YamlError)) {
      if (!secret) throw exc;
      die(`bad input: ${path}: a value does not fit its YAML tag (it is not quoted: it could hold a secret)`);
    }
    if (!withhold && !secret) die(`bad input: ${path}: ${oneLine(exc.message)}`);
    const mark = exc.problemMark;
    const where = mark !== null ? ` at line ${mark.line + 1}, column ${mark.column + 1}` : "";
    if (secret) {
      const problem = pyStr(exc.problem ?? "it cannot be read");
      const said = problem.startsWith("duplicate key") ? "a duplicate key" : QUOTED_RE.sub("'...'", problem);
      die(`bad input: ${path}: not valid YAML${where}: ${oneLine(said)} (the line is not quoted: it could hold a secret)`);
    }
    const what = pyStr(exc.problem).startsWith("duplicate key") ? "a duplicate key" : "not valid YAML";
    die(
      `bad input: ${path}: ${what}${where} (the parser's message is ` + "withheld: it quotes the file, and a case can be sealed)",
    );
  }
}

/** load_mapping(path, withhold=False). */
function loadMapping(path: string, withhold = false, secret = false): Dict {
  const doc = loadYamlFile(path, withhold, secret);
  if (!isDict(doc)) die(`bad input: ${path}: expected a YAML mapping, got ` + `${pyTypeName(doc)}`);
  return doc;
}

/** case_files: every *.yaml under datasets/, but dataset.yaml and anything under a templates/ dir. */
function caseFiles(datasetsDir: string): string[] {
  const found: string[] = [];
  walk(datasetsDir, (root, dirs, files) => {
    const kept = sortedStrs(dirs.filter((d) => d !== "templates"));
    dirs.splice(0, dirs.length, ...kept);
    for (const name of sortedStrs(files)) {
      if (isYamlName(name) && name !== NOT_A_CASE) found.push(osPath.join(root, name));
    }
  });
  return found;
}

/** template_entries: every generation template, as id + file + hash, never content. */
function templateEntries(stateDir: string): Dict[] {
  const found: string[] = [];
  for (const [name, nested] of [
    ["datasets", true],
    ["templates", false],
  ] as [string, boolean][]) {
    const top = osPath.join(stateDir, name);
    walk(top, (root, dirs, files) => {
      dirs.splice(0, dirs.length, ...sortedStrs(dirs));
      const rel = osPath.relpath(root, top).split("/");
      if (nested && !rel.includes("templates")) return;
      for (const file of sortedStrs(files)) if (isYamlName(file)) found.push(osPath.join(root, file));
    });
  }
  const base = osPath.abspath(stateDir);
  const entries: Dict[] = [];
  for (const path of sortedStrs(found)) {
    let doc: YamlValue;
    try {
      doc = loadYaml(loadText(path) as string);
    } catch (e) {
      if (!(e instanceof YamlError)) throw e;
      die(
        `bad input: ${osPath.relpath(path, base)}: not valid YAML ` +
          "(the parser's message is withheld: it quotes the line, and " +
          "a template can be sealed)",
      );
    }
    let plain: JsonValue;
    try {
      plain = loads(dumps(doc, { default: jsonable, allowNan: false }));
    } catch (e) {
      if (!(e instanceof PyTypeError || e instanceof PyValueError)) throw e;
      die(`bad input: ${osPath.relpath(path, base)}: a value has no ` + "JSON form");
    }
    entries.push(
      pyDict<JsonValue>({
        template_id: splitextRoot(osPath.basename(path)),
        file: osPath.relpath(path, base),
        sha256: sha256Of(plain),
      }),
    );
  }
  return entries;
}

/** rubric_entries: every rubric file under `rubricsDir`, sorted by name: path, sha256 of its bytes, frontmatter. */
function rubricEntries(rubricsDir: string): Dict[] {
  const base = osPath.dirname(osPath.abspath(rubricsDir));
  const entries: Dict[] = [];
  for (const name of sortedStrs(readdirSync(rubricsDir))) {
    const path = osPath.join(rubricsDir, name);
    if (!name.endsWith(".md") || !osPath.isfile(path)) continue;
    let raw: Uint8Array;
    let text: string;
    try {
      raw = readFileSync(path);
      text = utf8Decode(raw);
    } catch (exc) {
      if (exc instanceof PyUnicodeDecodeError) die(`bad input: ${path}: ${exc.message}`);
      if (exc instanceof PyValueError) throw exc;
      die(`bad input: ${path}: ${osErrorStr(exc, path)}`);
    }
    const lines = splitlines(text);
    if (lines.length === 0 || strip(lines[0] as string) !== "---") {
      die(
        `bad input: ${path}: no frontmatter -- a rubric file starts ` +
          "with a `---` line (docs/rubric-format.md SS'File shape')",
      );
    }
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
      if (strip(lines[i] as string) === "---") {
        end = i;
        break;
      }
    }
    if (end < 0) die(`bad input: ${path}: the frontmatter has no closing \`---\``);
    let front: YamlValue;
    try {
      front = loadYaml(lines.slice(1, end).join("\n"));
    } catch (exc) {
      if (!(exc instanceof YamlError)) throw exc;
      die(`bad input: ${path}: ${oneLine(exc.message)}`);
    }
    if (!isDict(front)) die(`bad input: ${path}: the frontmatter is not a YAML mapping`);
    entries.push(
      pyDict<JsonValue>({
        file: osPath.relpath(path, base),
        sha256: createHash("sha256").update(raw).digest("hex"),
        frontmatter: front,
      }),
    );
  }
  return entries;
}

/** jsonable: json.dumps' default= for a date or datetime, as its ISO string. */
function jsonable(value: unknown): unknown {
  if (value instanceof PyDate || value instanceof PyDateTime) return isoformat(value);
  throw new PyTypeError(`${pyTypeName(value)} has no JSON form`);
}

/** The adapter at `path`; one that holds a literal credential is refused before it is copied anywhere. */
function loadAdapter(path: string): ReturnType<typeof loadMapping> {
  const adapter = loadMapping(path, false, true);
  const literal = literalSecrets(adapter);
  if (literal.length > 0) die(`bad input: ${path}: ${literal.join("; ")}`);
  return adapter;
}

/** dump(doc, path). */
function dump(doc: unknown, path: string | null): void {
  let text: string;
  try {
    text = dumps(doc, { indent: 2, ensureAscii: false, default: jsonable, allowNan: false });
  } catch (exc) {
    if (!(exc instanceof PyTypeError || exc instanceof PyValueError)) throw exc;
    die(
      `bad input: a value cannot be written as JSON: ${exc.message} (a bare ` +
        ".nan/.inf has no JSON spelling -- quote it if it is text)",
    );
  }
  writeOutput(path, text + "\n");
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Convert <state-dir>'s adapter.yaml, profile.yaml and " +
      "datasets/**/*.yaml into the JSON evalup validate-cases and " +
      "evalup run-cases read.",
  });
  addVersionFlag(ap);
  ap.addArgument("state_dir", { nargs: "?", help: "the state location, e.g. <app>/.evalup" });
  ap.addArgument("--self-check", {
    action: "store_true",
    help: "only check that PyYAML imports, and exit: 0 with " + "its version, 2 with the install hint",
  });
  ap.addArgument("--adapter-file", {
    metavar: "PATH",
    help: "convert only this adapter.yaml (no profile, no " + "datasets) -- what evalup run-cases --probe reads",
  });
  ap.addArgument("--scenario-file", {
    metavar: "PATH",
    help: "convert only this simulation scenario (#33) -- " + "what evalup converse start reads",
  });
  ap.addArgument("--replay-file", {
    metavar: "PATH",
    help: "convert only this replay draft (#33) -- what " + "evalup sim-replay plan and check read",
  });
  ap.addArgument("--rubrics-dir", {
    metavar: "DIR",
    help: "convert only the rubric files in DIR (their " + "frontmatter and sha256) -- what evalup judge-run plan " + "reads",
  });
  ap.addArgument("--templates", {
    action: "store_true",
    help:
      "with a state_dir, list only the generation " +
      "templates under datasets/ by id and sha256 (never " +
      "their content) -- what evalup prelook-fix reads",
  });
  ap.addArgument(["-o", "--output"], { help: "write the combined document here " + "(default: stdout)" });
  ap.addArgument("--split-dir", {
    help: "also write suite.json, " + "capabilities.json, adapter.json, profile.json and " + "manifest.json here, one per flag the other CLIs take",
  });
  const a = ap.parseArgs(argv);
  const stateDirFlag = (a["state_dir"] as string | null) ?? null;
  const adapterFile = (a["adapter_file"] as string | null) ?? null;
  const scenarioFile = (a["scenario_file"] as string | null) ?? null;
  const replayFile = (a["replay_file"] as string | null) ?? null;
  const rubricsDir = (a["rubrics_dir"] as string | null) ?? null;
  const output = (a["output"] as string | null) ?? null;
  const splitDir = (a["split_dir"] as string | null) ?? null;

  if (a["self_check"] === true) {
    // No PyYAML to check: _yaml11 is part of the script (see the header).
    printStdout(dumps(pyDict<JsonValue>({ ok: true, pyyaml: "_yaml11", python: process.execPath })));
    return 0;
  }
  const singles: [string, string | null][] = [
    ["--adapter-file", adapterFile],
    ["--scenario-file", scenarioFile],
    ["--replay-file", replayFile],
  ];
  for (const [flag, path] of singles) {
    if (path === null) continue;
    if (stateDirFlag !== null || splitDir || singles.filter(([, p]) => p !== null).length > 1) {
      ap.error(`${flag} converts one file: it takes no state_dir, ` + "no --split-dir and no second file");
    }
    if (!osPath.isfile(path)) die(`bad input: ${path}: not a file`);
    dump(flag === "--adapter-file" ? loadAdapter(path) : loadMapping(path), output);
    return 0;
  }
  if (rubricsDir !== null) {
    if (stateDirFlag !== null || splitDir || adapterFile) {
      ap.error("--rubrics-dir converts one directory: it takes no " + "state_dir, --adapter-file or --split-dir");
    }
    if (!osPath.isdir(rubricsDir)) die(`bad input: ${rubricsDir}: not a directory`);
    dump(pyDict<JsonValue>({ rubrics: rubricEntries(rubricsDir) }), output);
    return 0;
  }
  const stateDir: string =
    stateDirFlag === null ? ap.error("the state_dir argument is required (or pass --self-check)") : stateDirFlag;
  if (!osPath.isdir(stateDir)) die(`bad input: ${stateDir}: not a directory`);
  if (a["templates"] === true) {
    if (splitDir) ap.error("--templates takes no --split-dir");
    dump(pyDict<JsonValue>({ templates: templateEntries(stateDir) }), output);
    return 0;
  }

  const at = (...parts: string[]): string => osPath.join(stateDir, ...parts);

  for (const required of ["adapter.yaml", "profile.yaml"]) {
    if (!osPath.isfile(at(required))) {
      die(`bad input: ${stateDir}: no ${required} -- discover writes ` + "it; is this the state location?");
    }
  }
  const adapter = loadAdapter(at("adapter.yaml"));
  const profile = loadMapping(at("profile.yaml"));
  const matrix = get(profile, "capability_matrix");
  if (!isDict(matrix)) die(`bad input: ${at("profile.yaml")}: no capability_matrix mapping`);

  const files = osPath.isdir(at("datasets")) ? caseFiles(at("datasets")) : [];
  if (files.length === 0 && !osPath.isdir(at("simulations"))) {
    die(`bad input: ${at("datasets")}: no case files (*.yaml) -- generate ` + "writes them");
  }
  if (files.length === 0) {
    // A first session that only simulated (#192).
    printStderr(
      `note: ${at("datasets")}: no case files (generate writes ` +
        "them); converting a state with only simulations/ (cases: [])",
    );
  }
  const cases: Dict[] = [];
  const sources = new PyDict<JsonValue>();
  for (const path of files) {
    const case_ = loadMapping(path, true);
    const caseId = get(case_, "id");
    if (typeof caseId === "string" && sources.has(caseId)) {
      die(
        `bad input: case id ${pyRepr(caseId)} is in both ${pyStr(sources.get(caseId))} ` +
          `and ${osPath.relpath(path, stateDir)}`,
      );
    }
    if (typeof caseId === "string") sources.set(caseId, osPath.relpath(path, stateDir));
    cases.push(case_);
  }
  // By id, not by path: the order is the run's order. Id-less cases sort last.
  // str(id). A YAML set in an id has no repr here; Python's is in hash order, and such a suite always ends at
  // dump's "set has no JSON form" error, so its place in the order is never seen: any text will do.
  const idText = (id: JsonValue | undefined): string => {
    try {
      return pyStr(id);
    } catch (e) {
      if (e instanceof PyTypeError && e.message.endsWith("for a set")) return "";
      throw e;
    }
  };
  const sortKey = (c: Dict): [number, string] => {
    const id = get(c, "id");
    return [typeof id === "string" ? 0 : 1, idText(id)];
  };
  const keyed = cases.map((c): [[number, string], Dict] => [sortKey(c), c]);
  keyed.sort(([ka], [kb]) => ka[0] - kb[0] || compareCodePoints(ka[1], kb[1]));
  const sorted = keyed.map(([, c]) => c);

  const manifestPath = at("datasets", NOT_A_CASE);
  const manifest = osPath.isfile(manifestPath) ? loadMapping(manifestPath, true) : null;

  const scoring = new PyDict<JsonValue>();
  for (const key of SCORING_FIELDS) if (profile.has(key)) scoring.set(key, profile.get(key) as JsonValue);
  const profileOut = new PyDict<JsonValue>();
  for (const key of PROFILE_FIELDS) if (profile.has(key)) profileOut.set(key, profile.get(key) as JsonValue);
  const doc = pyDict<JsonValue>({
    adapter,
    capability_matrix: matrix,
    scoring,
    // make_plan.py copies `judge` into manifest_extra; the rest is what validate_cases.py --profile reads.
    profile: profileOut,
    manifest,
    cases: sorted,
    sources,
  });
  // Only when the folder exists, so a conversion of a state dir with no rubrics is byte-identical to before.
  const rubrics = osPath.isdir(at("rubrics")) ? rubricEntries(at("rubrics")) : null;
  if (rubrics !== null) doc.set("rubrics", rubrics);
  // Before either directory is made.
  for (const refusal of [output ? outputRefusal(output) : null,
    splitDir && !osPath.isdir(splitDir) ? outputRefusal(splitDir, true) : null]) {
    if (refusal !== null) die(refusal);
  }
  if (output && osPath.dirname(output)) {
    // Like --split-dir below: a missing parent is created, not an exit 2.
    try {
      makedirs(osPath.dirname(output), true);
    } catch (exc) {
      if (exc instanceof PyValueError) throw exc;
      die(`cannot write output: ${osErrorStr(exc, (exc as MakedirsError).pyFilename ?? osPath.dirname(output))}`);
    }
  }
  dump(doc, output);
  if (splitDir) {
    makedirs(splitDir, true);
    const parts: [string, JsonValue][] = [
      ["suite.json", sorted],
      ["capabilities.json", matrix],
      ["adapter.json", adapter],
      ["profile.json", profile],
    ];
    if (manifest !== null) parts.push(["manifest.json", manifest]);
    if (rubrics !== null) parts.push(["rubrics.json", pyDict<JsonValue>({ rubrics })]);
    for (const [name, part] of parts) dump(part, osPath.join(splitDir, name));
  }
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
