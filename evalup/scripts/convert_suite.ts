// Convert a state directory's YAML into the JSON validate_cases and run_cases read: a 1:1 port of convert_suite.py;
// each function here names its Python twin.
//
// A script does it, never the model (CONTRIBUTING.md): the linter and the runner both read this one document, so a
// value a model mistyped in it would be seen by neither. validate_cases checks the suite, not this. `${VAR}`
// references stay as written: the runner resolves them, and a secret must not reach this file. Two things YAML gets
// wrong for this job: a duplicate key is refused, since YAML keeps the last and an expectation would vanish, and a
// date is written as its ISO string. --templates gives hashes, never content, since a holdout's template is sealed.
//
// Where the port differs from the Python, by decision:
//   - YAML is read by _yaml11 (PyYAML's SafeLoader with convert_suite's duplicate-key refusal, ported), so there is
//     no PyYAML to import and nothing to re-run under uv: yaml_module, rerun_under_uv, uv_command and install_hint
//     have no twin, and EVALUP_NO_UV / EVALUP_PYYAML_VIA_UV are not read. `--self-check` always succeeds:
//     {"ok": true, "pyyaml": "_yaml11", "python": <the bun binary>} (docs/python-differences.md, item 13).
//   - A file is read as Python's open().read() reads it (_common.loadText: strict UTF-8, universal newlines), then
//     _yaml11.loadYaml; a rubric file as bytes, decoded strictly with no newline translation, as Python does.
//
import { createHash } from "node:crypto";
import { type Dirent, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";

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
  lower,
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
import { YamlError, type YamlValue, loadYaml, loadYamlRewritten } from "./_yaml11.ts";
import { sha256Of } from "./run_cases.ts";

type Dict = PyDict<JsonValue>;

const NOT_A_CASE = "dataset.yaml";
// `loop_limits` (#308) goes through as written; evalup make-plan checks it.
const SCORING_FIELDS = ["oos_handling", "record_id_pattern", "loop_limits"] as const;
// A profile's other keys are free-form, so a loop limit under another name would be dropped and never enforced:
// these spellings, at the top level or under `scoring`, are refused (#308). Compared without case, `_` and `-`.
const LOOP_LIMIT_SPELLINGS = ["looplimits", "looplimit", "repeatthreshold", "callbudget"];

/** The profile keys that read as a loop limit and are not the `loop_limits` block: each as the owner wrote it. */
export function misplacedLoopLimits(profile: Dict): string[] {
  const reads = (key: unknown): key is string =>
    typeof key === "string" && LOOP_LIMIT_SPELLINGS.includes(key.toLowerCase().split("_").join("").split("-").join(""));
  const out = [...profile.keys()].filter((key): key is string => reads(key) && key !== "loop_limits");
  const scoring = get(profile, "scoring");
  if (isDict(scoring)) out.push(...[...scoring.keys()].filter(reads).map((key) => `scoring.${key}`));
  return out;
}
// The profile keys the combined document carries under "profile": what make_plan.ts and validate_cases.ts
// --profile read.
const PROFILE_FIELDS = ["schema_version", "stage", "judge", "business_rules", "risks", "app_model"] as const;

// -- Python's standard library, where Node differs ---------------------------------------------------------------

/** What a walk did not read, as one stderr line per reason: nothing is left out in silence (#327). */
class Skipped {
  private readonly byReason = new Map<string, string[]>();

  add(reason: string, path: string): void {
    this.byReason.set(reason, [...(this.byReason.get(reason) ?? []), path]);
  }

  print(): void {
    for (const [reason, paths] of this.byReason) {
      const more = paths.length > 5 ? ` and ${paths.length - 5} more` : "";
      printStderr(`note: not read, ${reason}: ${paths.slice(0, 5).join(", ")}${more}`);
    }
  }
}

const HIDDEN = "hidden (the name starts with a dot)";

/** Is `path` `root` or below it? Both real paths. */
function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith("/") ? root : root + "/");
}

/** os.walk(top), top-down: `visit(root, dirs, files)` may edit `dirs` in place to prune or reorder the walk. Unlike
 * Python's default a linked directory is read too, after every real one, and each directory once: a link to one
 * already read adds nothing, and a link to a directory that holds the link is a loop. A link into a directory `visit`
 * pruned, or into one of `apart`, is not followed: another name does not make a template a case. Hidden names are not
 * read. */
function walk(
  top: string,
  skipped: Skipped,
  visit: (root: string, dirs: string[], files: string[]) => void,
  apart: string[] = [],
): void {
  const seen = new Set<string>();
  const start = osPath.realpath(top);
  const pruned = apart.map((dir) => osPath.realpath(dir)).filter((dir) => !within(dir, start));
  const links: [string, string[]][] = [];
  const descend = (dir: string, above: string[]): void => {
    const real = osPath.realpath(dir);
    if (seen.has(real) || pruned.some((one) => within(one, real))) return;
    seen.add(real);
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      if (osPath.lexists(dir)) skipped.add("a folder that cannot be listed", dir);
      return;
    }
    const dirs: string[] = [];
    const files: string[] = [];
    for (const entry of entries) {
      const path = osPath.join(dir, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try {
          isDir = statSync(path).isDirectory();
        } catch {
          // A broken link named like a case file stays one: reading it is the error.
          if (!isYamlName(entry.name)) {
            skipped.add("a link that leads nowhere", path);
            continue;
          }
        }
      }
      if (entry.name.startsWith(".")) {
        if (isDir || isYamlName(entry.name)) skipped.add(HIDDEN, path);
        continue;
      }
      (isDir ? dirs : files).push(entry.name);
    }
    const all = [...dirs];
    visit(dir, dirs, files);
    for (const name of all) if (!dirs.includes(name)) pruned.push(osPath.realpath(osPath.join(dir, name)));
    for (const name of dirs) {
      const path = osPath.join(dir, name);
      if (osPath.islink(path)) links.push([path, [...above, real]]);
      else descend(path, [...above, real]);
    }
  };
  descend(top, []);
  for (let next = links.shift(); next !== undefined; next = links.shift()) {
    const [path, above] = next;
    const real = osPath.realpath(path);
    if (above.some((dir) => within(real, dir))) skipped.add("a link to a folder that holds it", path);
    else descend(path, above);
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

/** Does `name` end in .yaml or .yml, in any letter case (#327)? */
function isYamlName(name: string): boolean {
  const lowered = lower(name);
  return lowered.endsWith(".yaml") || lowered.endsWith(".yml");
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
function loadYamlFile(path: string, withhold = false, secret = false, load = loadYaml): YamlValue {
  const text = loadText(path) as string;
  try {
    return load(text);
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
function loadMapping(path: string, withhold = false, secret = false, load = loadYaml): Dict {
  const doc = loadYamlFile(path, withhold, secret, load);
  if (!isDict(doc)) die(`bad input: ${path}: expected a YAML mapping, got ` + `${pyTypeName(doc)}`);
  return doc;
}

/** Where a case's expected tool arguments are. */
const ARGS_PATHS = [["expect", "args"], ["every_turn", "args"], ["input", "turns", "*", "expect", "args"]];

/** Unquoted values and names in the cases' expected arguments that YAML changed (#310): `zip: 02134` is 1116, and no
 * later step can tell. A warning by place, never by text: a case can be sealed. */
class RewrittenArgs {
  private readonly byHow = new Map<string, string[]>();

  /** A case file's mapping, what YAML changed in it noted. `shown`: the file's name in the warning. */
  loadCase(path: string, shown: string): Dict {
    return loadMapping(path, true, false, (text) => {
      const [value, rewritten] = loadYamlRewritten(text, ARGS_PATHS);
      for (const { how, mark } of rewritten) {
        const places = this.byHow.get(how) ?? [];
        places.push(`${shown}:${mark.line + 1}:${mark.column + 1}`);
        this.byHow.set(how, places);
      }
      return value;
    });
  }

  print(): void {
    if (this.byHow.size === 0) return;
    printStderr(
      "warning: unquoted text in a case's expected `args` that YAML reads as another value, so the case expects that " +
        "value and not what is written. If you mean the text, quote it; if you mean the number, true or false, write " +
        "it that way:",
    );
    for (const [how, places] of this.byHow) {
      const more = places.length > 20 ? ` and ${places.length - 20} more` : "";
      printStderr(`  ${how}: ${places.slice(0, 20).join(", ")}${more}`);
    }
  }
}

/** case_files: every *.yaml under datasets/, but dataset.yaml and anything under a templates/ dir. `templatesDir`: the
 * state's own templates/, no more cases through a link than by name. */
export function caseFiles(datasetsDir: string, templatesDir: string): string[] {
  const found: string[] = [];
  const skipped = new Skipped();
  walk(datasetsDir, skipped, (root, dirs, files) => {
    const kept = sortedStrs(dirs.filter((d) => d !== "templates"));
    dirs.splice(0, dirs.length, ...kept);
    for (const name of sortedStrs(files)) {
      if (!isYamlName(name) || name === NOT_A_CASE) continue;
      // Where letter case is ignored, dataset.YAML opens as dataset.yaml; elsewhere it is neither that nor a case.
      if (lower(name) === NOT_A_CASE) {
        if (!osPath.isfile(osPath.join(root, NOT_A_CASE))) skipped.add(`name it ${NOT_A_CASE}`, osPath.join(root, name));
        continue;
      }
      found.push(osPath.join(root, name));
    }
  }, [templatesDir]);
  skipped.print();
  return found;
}

/** template_entries: every generation template, as id + file + hash, never content. */
function templateEntries(stateDir: string): Dict[] {
  const found: string[] = [];
  const skipped = new Skipped();
  for (const [name, nested] of [
    ["datasets", true],
    ["templates", false],
  ] as [string, boolean][]) {
    const top = osPath.join(stateDir, name);
    walk(top, skipped, (root, dirs, files) => {
      dirs.splice(0, dirs.length, ...sortedStrs(dirs));
      const rel = osPath.relpath(root, top).split("/");
      if (nested && !rel.includes("templates")) return;
      for (const file of sortedStrs(files)) if (isYamlName(file)) found.push(osPath.join(root, file));
    }, nested ? [osPath.join(stateDir, "templates")] : []);
  }
  skipped.print();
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
  const names = sortedStrs(readdirSync(rubricsDir)).filter((n) => n.endsWith(".md") && osPath.isfile(osPath.join(rubricsDir, n)));
  const skipped = new Skipped();
  for (const name of names) if (name.startsWith(".")) skipped.add(HIDDEN, osPath.join(rubricsDir, name));
  skipped.print();
  for (const name of names) {
    const path = osPath.join(rubricsDir, name);
    if (name.startsWith(".")) continue;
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

/** The text dump writes for `doc`; throws for a value with no JSON form. */
function jsonText(doc: unknown): string {
  return dumps(doc, { indent: 2, ensureAscii: false, default: jsonable, allowNan: false }) + "\n";
}

/** jsonText, a value with no JSON form being bad input. */
function render(doc: unknown): string {
  try {
    return jsonText(doc);
  } catch (exc) {
    if (!(exc instanceof PyTypeError || exc instanceof PyValueError)) throw exc;
    die(
      `bad input: a value cannot be written as JSON: ${exc.message} (a bare ` +
        ".nan/.inf has no JSON spelling -- quote it if it is text)",
    );
  }
}

/** dump(doc, path). */
function dump(doc: unknown, path: string | null): void {
  writeOutput(path, render(doc));
}

// -- a conversion leaves no earlier one behind (#327) --------------------------------------------------------------

const SPLIT_ALWAYS = ["suite.json", "capabilities.json", "adapter.json", "profile.json"];
const SPLIT_SOMETIMES = ["manifest.json", "rubrics.json"];

/** Is `path` a file that stays? Not a pipe or a terminal, which a read would wait on, nor a name for this process's own
 * output (`/dev/stdout` is a regular file when redirected to one). */
function isKept(path: string): boolean {
  return !osPath.abspath(path).startsWith("/dev/") && osPath.isfile(path);
}

/** The JSON at `path`, or undefined when it cannot be read as JSON. */
function readBack(path: string): JsonValue | undefined {
  if (!isKept(path)) return undefined;
  try {
    return loads(utf8Decode(readFileSync(path)));
  } catch {
    return undefined;
  }
}

/** Is `doc` a combined document this script wrote? */
function isCombined(doc: JsonValue | undefined): boolean {
  return isDict(doc) && ["adapter", "capability_matrix", "cases", "sources"].every((key) => doc.has(key));
}

/** The files of `splitDir` that are this script's: told by the four it always writes, whose capabilities are the
 * profile's own. Any other folder that happens to use a name or two of them is a user's. */
function splitFiles(splitDir: string): string[] {
  const [suite, capabilities, adapter, profile] = SPLIT_ALWAYS.map((name) => readBack(osPath.join(splitDir, name)));
  if (!Array.isArray(suite) || !suite.every((c) => isDict(c)) || !isDict(adapter) || !isDict(profile)) return [];
  if (!isDict(capabilities) || dumps(capabilities) !== dumps(get(profile, "capability_matrix"))) return [];
  const manifest = readBack(osPath.join(splitDir, "manifest.json"));
  const rubrics = readBack(osPath.join(splitDir, "rubrics.json"));
  return [
    ...SPLIT_ALWAYS,
    ...(isDict(manifest) && manifest.has("dataset_version") ? ["manifest.json"] : []),
    ...(isDict(rubrics) && rubrics.size === 1 && Array.isArray(rubrics.get("rubrics")) ? ["rubrics.json"] : []),
  ].map((name) => osPath.join(splitDir, name));
}

/** After a failure: delete what an earlier run (or this one, `written`) put at the paths this run was to write, so the
 * next command cannot read an old suite as this one. A file that is not this script's, or that sits where evalup may
 * not write, is left and named. */
function removeStale(output: string | null, splitDir: string | null, written: string[]): void {
  const ours = new Set([
    ...written,
    ...(output && isCombined(readBack(output)) ? [output] : []),
    ...(splitDir ? splitFiles(splitDir) : []),
  ]);
  const named = [
    ...(output ? [output] : []),
    ...(splitDir ? [...SPLIT_ALWAYS, ...SPLIT_SOMETIMES].map((name) => osPath.join(splitDir, name)) : []),
  ];
  const removed: string[] = [];
  const left: string[] = [];
  for (const path of new Set(named)) {
    if (!isKept(path)) continue;
    let gone = false;
    if (ours.has(path) && outputRefusal(path) === null) {
      try {
        unlinkSync(path);
        gone = true;
      } catch {
        // Left, and named below.
      }
    }
    (gone ? removed : left).push(path);
  }
  if (removed.length > 0) printStderr(`note: the conversion failed, so its earlier output was deleted: ${removed.join(", ")}`);
  if (left.length > 0) {
    printStderr(
      `note: the conversion failed and wrote nothing to ${left.join(", ")}: what is there is older, or not evalup's. ` +
        "Do not use it as this suite",
    );
  }
}

/** Do two paths that exist name one file? Asked of the disk, which may ignore letter case. */
function sameFile(a: string, b: string): boolean {
  const [x, y] = [statSync(a), statSync(b)];
  return x.dev === y.dev && x.ino === y.ino;
}

/** After a good conversion with no manifest or no rubrics: an earlier one's file must not be read as this suite's.
 * `sources`: each name this run does not write, with what is missing. Only a file with the very text the earlier
 * document at `output` says was written is deleted; any other can be a user's, so it is left and named. The one it
 * cannot tell apart: `--rubrics-dir` on the same rubrics, moved, writes the same text, so the note says how to write
 * it again. Runs before `output` is overwritten. */
function removeUnsourced(output: string | null, splitDir: string, sources: [string, string][]): void {
  const earlier = output ? readBack(output) : undefined;
  for (const [name, missing] of sources) {
    const path = osPath.join(splitDir, name);
    const isRubrics = name === "rubrics.json";
    if (!isKept(path) || (output && isKept(output) && sameFile(path, output))) continue;
    if (isCombined(earlier) && outputRefusal(path) === null) {
      const part = get(earlier as Dict, isRubrics ? "rubrics" : "manifest");
      const wrote = isRubrics ? pyDict<JsonValue>({ rubrics: part }) : part;
      try {
        if (part && readFileSync(path).equals(Buffer.from(jsonText(wrote)))) {
          unlinkSync(path);
          const again = isRubrics
            ? `. If the rubrics are kept elsewhere, evalup convert-suite --rubrics-dir DIR -o ${path} writes it again`
            : "";
          printStderr(`note: deleted ${path}, an earlier conversion's: the state location now has no ${missing}${again}`);
          continue;
        }
      } catch {
        // Left, and named below.
      }
    }
    printStderr(
      `warning: ${path} is not from this conversion (the state location has no ${missing}) and was left` +
        (isRubrics
          ? ". If evalup convert-suite --rubrics-dir wrote it from rubrics kept elsewhere, keep it; otherwise delete " +
            "it, or do not use it as this suite's"
          : ": it is older, or not evalup's. Delete it, or do not use it as this suite's"),
    );
  }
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
  if (a["templates"] === true) {
    if (splitDir) ap.error("--templates takes no --split-dir");
    if (!osPath.isdir(stateDir)) die(`bad input: ${stateDir}: not a directory`);
    dump(pyDict<JsonValue>({ templates: templateEntries(stateDir) }), output);
    return 0;
  }

  // On exit, so that it holds for every way to fail: die, a crash, a write cut short.
  const written: string[] = [];
  process.on("exit", (code) => {
    if (code !== 0) removeStale(output, splitDir, written);
  });
  if (!osPath.isdir(stateDir)) die(`bad input: ${stateDir}: not a directory`);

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
  const misplaced = misplacedLoopLimits(profile);
  if (misplaced.length > 0) {
    die(`bad input: ${at("profile.yaml")}: ${misplaced.map((key) => `\`${key}\``).join(", ")} is not a key evalup ` +
      "reads, so the loop check would get no limit from it. A limit goes in a top-level `loop_limits: " +
      "{repeat_threshold: N, call_budget: N}`, either key or both");
  }

  const files = osPath.isdir(at("datasets")) ? caseFiles(at("datasets"), at("templates")) : [];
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
  const byLowerId = new Map<string, string>();
  const rewritten = new RewrittenArgs();
  for (const path of files) {
    const case_ = rewritten.loadCase(path, osPath.relpath(path, stateDir));
    const caseId = get(case_, "id");
    if (typeof caseId === "string" && sources.has(caseId)) {
      die(
        `bad input: case id ${pyRepr(caseId)} is in both ${pyStr(sources.get(caseId))} ` +
          `and ${osPath.relpath(path, stateDir)}`,
      );
    }
    if (typeof caseId === "string") {
      const twin = byLowerId.get(lower(caseId));
      if (twin !== undefined) {
        die(
          `bad input: case ids ${pyRepr(twin)} (${pyStr(sources.get(twin))}) and ${pyRepr(caseId)} ` +
            `(${osPath.relpath(path, stateDir)}) differ only by letter case: a run keeps each case in a folder named ` +
            "by its id, and on macOS and Windows the two would share one. Rename one",
        );
      }
      byLowerId.set(lower(caseId), caseId);
      sources.set(caseId, osPath.relpath(path, stateDir));
    }
    cases.push(case_);
  }
  rewritten.print();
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
    // make_plan.ts copies `judge` into manifest_extra; the rest is what validate_cases.ts --profile reads.
    profile: profileOut,
    manifest,
    cases: sorted,
    sources,
  });
  // Only when the folder exists, so a conversion of a state dir with no rubrics is byte-identical to before.
  const rubrics = osPath.isdir(at("rubrics")) ? rubricEntries(at("rubrics")) : null;
  if (rubrics !== null) doc.set("rubrics", rubrics);
  const parts: [string, JsonValue][] = [
    ["suite.json", sorted],
    ["capabilities.json", matrix],
    ["adapter.json", adapter],
    ["profile.json", profile],
  ];
  if (manifest !== null) parts.push(["manifest.json", manifest]);
  if (rubrics !== null) parts.push(["rubrics.json", pyDict<JsonValue>({ rubrics })]);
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
  // Every text before the first write: a value with no JSON form leaves no half of a suite.
  const text = render(doc);
  const texts = splitDir ? parts.map(([name, part]): [string, string] => [osPath.join(splitDir, name), render(part)]) : [];
  if (splitDir) {
    const unsourced: [string, string][] = [];
    if (manifest === null) unsourced.push(["manifest.json", `datasets/${NOT_A_CASE}`]);
    if (rubrics === null) unsourced.push(["rubrics.json", "rubrics/ folder"]);
    removeUnsourced(output, splitDir, unsourced);
  }
  writeOutput(output, text);
  if (output) written.push(output);
  if (splitDir) makedirs(splitDir, true);
  for (const [path, partText] of texts) {
    writeOutput(path, partText);
    written.push(path);
  }
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
