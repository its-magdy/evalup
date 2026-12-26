// The .gitignore lines that keep raw answers out of git under `data.may_contain_pii: true` (runner contract SS4.6,
// #316). Shared by run_cases, converse, sim_replay and build_review_viewer.
//
// Named here is every place evalup writes that can hold an answer or the app's error text, and nothing else:
// baseline.json, report.md, manifest.yaml, results.json, the verdict and routing files (labels, no text), scenarios,
// replays and datasets stay for git to take.
import { chmodSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";

import { die, linkRefusal, makedirs, osPath, printStderr, stateLike } from "./_common.ts";
import { type PyDict, get, isDict, truthy } from "./_pyjson.ts";

/** What of one run holds app text: `run.log` its errors, `judge/` and `simulations/` quotes and whole replies. */
const RUN = ["cases/", "judge/", "simulations/", "run.log"];
const PAGE = "*.html";

/** <state>'s folders, each with the lines its own .gitignore needs. */
const FOLDERS = {
  reports: [...RUN.map((name) => `*/${name}`), PAGE],
  simulations: ["/runs/", "/checks/", PAGE],
};

/** Does the adapter say its data may hold personal data? */
export function piiDeclared(adapter: unknown): boolean {
  const data = isDict(adapter) ? get(adapter as PyDict, "data") : null;
  return isDict(data) && truthy(get(data, "may_contain_pii"));
}

/** A .gitignore line as git reads it: one CR and trailing spaces are not part of it (a tab is). */
function asGitReads(line: string): string {
  let end = line.endsWith("\r") ? line.length - 1 : line.length;
  while (end > 0 && line[end - 1] === " ") end--;
  return line.slice(0, end);
}

/** Add to `dir`/.gitignore the `lines` it lacks. The file's own bytes are kept as they are, and the new lines go
 * above them: git lets the last match win, so a `!` line of the user's still does. Nothing is written when none is
 * missing. */
export function addIgnoreLines(dir: string, lines: readonly string[]): void {
  const path = osPath.join(dir, ".gitignore");
  let old = Buffer.alloc(0);
  let mode: number | null = null;
  if (osPath.lexists(path)) {
    old = readFileSync(path);
    mode = statSync(path).mode & 0o777;
  }
  // Git skips a leading BOM, so the new lines go after it.
  const bom = old.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0;
  const have = new Set(old.subarray(bom).toString("latin1").split("\n").map(asGitReads));
  const missing = lines.filter((line) => !have.has(line));
  if (missing.length === 0) return;
  const tmp = `${path}.tmp.${process.pid}`;
  try {
    writeFileSync(tmp, Buffer.concat([old.subarray(0, bom), Buffer.from(missing.map((line) => line + "\n").join("")),
      old.subarray(bom)]), { flag: "wx" });
    if (mode !== null) chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // never made, or renamed
    }
    throw e;
  }
}

/** addIgnoreLines behind linkRefusal: why `dir`/.gitignore could not be written, or null. */
function tryAdd(root: string, rel: string[], lines: readonly string[]): string | null {
  const dir = osPath.join(root, ...rel);
  try {
    const refusal = linkRefusal(root, ...rel, ".gitignore");
    if (refusal !== null) return refusal;
    addIgnoreLines(dir, lines);
    return null;
  } catch (e) {
    return `cannot git-ignore the raw answers under ${dir} (data.may_contain_pii): ${(e as Error).message}`;
  }
}

/** Keep the raw files under `<stateDir>/<folder>` out of git, before one is written. Why it cannot (a symlink, no
 * permission), or null. The state's other folder, when it exists, and its `work/` (derived files, never versioned) get
 * their lines too, so an older evalup's files are covered; those only as far as they can be written. */
export function ignoreRaw(stateDir: string, folder: keyof typeof FOLDERS): string | null {
  const linked = linkRefusal(stateDir, folder, ".gitignore"); // before the folder is made
  if (linked !== null) return linked;
  makedirs(osPath.join(stateDir, folder), true);
  const refusal = tryAdd(stateDir, [folder], FOLDERS[folder]);
  if (refusal !== null) return refusal;
  const others: [string[], readonly string[]][] = [[[], ["/work/"]]];
  for (const name of ["reports", "simulations"] as const) {
    if (name !== folder && osPath.isdir(osPath.join(stateDir, name))) others.push([[name], FOLDERS[name]]);
  }
  for (const [rel, lines] of others) {
    const why = tryAdd(stateDir, rel, lines);
    if (why !== null) printStderr(`WARNING: ${lines.join(", ")} not git-ignored under ${osPath.join(stateDir, ...rel)}: ${why}`);
  }
  return null;
}

/** Keep a run's raw files out of git: by ignoreRaw's lines in `<state>/reports/<run id>`, else by the run's own
 * .gitignore. Why it cannot, or null. */
export function ignoreRun(out: string, stateDir: string | null = null): string | null {
  const full = osPath.abspath(out);
  const reports = osPath.dirname(full);
  const state = stateDir ?? osPath.dirname(reports);
  if (osPath.realpath(reports) === osPath.realpath(osPath.join(state, "reports")) && (stateDir !== null || stateLike(state))) {
    return ignoreRaw(state, "reports");
  }
  return tryAdd(full, [], [...RUN.map((name) => `/${name}`), PAGE]);
}

/** ignoreRun for a later command on a finished run, which an evalup older than these lines may have made. */
export function ignoreOldRun(runDir: string, manifest: unknown): void {
  if (!isDict(manifest) || get(manifest as PyDict, "data_may_contain_pii") !== true) return;
  const refusal = ignoreRun(runDir);
  if (refusal !== null) die(refusal);
}

/** The same for a converse conversation outside `<stateDir>/simulations/runs/`: all of its own directory is raw. Never
 * the session's, which may be a folder that holds files for git too. */
export function ignoreConversation(stateDir: string, cdir: string): string | null {
  const runs = osPath.realpath(osPath.join(stateDir, "simulations", "runs"));
  return osPath.realpath(cdir).startsWith(runs + "/") ? null : tryAdd(cdir, [], ["*"]);
}

/** The same for a review page of a run that recorded the flag, written at `output` in a state location. Elsewhere the
 * path is the user's own choice, and so is what git does with it. Why it cannot, or null. */
export function ignorePage(output: string): string | null {
  const real = osPath.join(osPath.realpath(osPath.dirname(osPath.abspath(output))), osPath.basename(output));
  for (let at = osPath.dirname(real); at !== "/"; at = osPath.dirname(at)) {
    const folder = real.slice(at.length + 1).split("/", 1)[0] as string;
    if (!["reports", "simulations", "work", "judge"].includes(folder) || !stateLike(at)) continue;
    const refusal = folder === "reports" || folder === "simulations" ? ignoreRaw(at, folder) : null;
    if (refusal !== null) return refusal;
    // PAGE covers a page by its suffix; a `.htm` one is named, git's own pattern characters escaped.
    const name = real.slice(osPath.join(at, folder).length);
    const line = real.endsWith(".html") ? PAGE : [...name].map((c) => ("\\*?[ ".includes(c) ? "\\" + c : c)).join("");
    return tryAdd(at, [folder], [line]);
  }
  return null;
}
