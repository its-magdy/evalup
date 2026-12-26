// The .gitignore lines that keep raw answers out of git under `data.may_contain_pii: true` (runner contract SS4.6,
// #316). Shared by run_cases, converse, sim_replay and build_review_viewer.
//
// Named here is every place evalup writes that can hold the app's own text, and nothing else: baseline.json,
// report.md, manifest.yaml, results.json, the verdict files, scenarios, replays and datasets stay for git to take.
import { chmodSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";

import { linkRefusal, makedirs, osPath, printStderr, stateLike } from "./_common.ts";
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
  // As git reads the file: a leading BOM is skipped, and a line's CR and trailing blanks are not part of it.
  const bom = old.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0;
  const have = new Set(old.subarray(bom).toString("latin1").split("\n").map((line) => line.replace(/[ \t\r]+$/, "")));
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

/** Keep the raw files under `<stateDir>/<folder>` out of git, before one is written. Why it may not write there (a
 * symlink), or null. The state's other folder, when it exists, and its `work/` (derived files, never versioned) get
 * their lines too, so an older evalup's files are covered; those only as far as they can be written. */
export function ignoreRaw(stateDir: string, folder: keyof typeof FOLDERS): string | null {
  const refusal = linkRefusal(stateDir, folder, ".gitignore");
  if (refusal !== null) return refusal;
  makedirs(osPath.join(stateDir, folder), true);
  addIgnoreLines(osPath.join(stateDir, folder), FOLDERS[folder]);
  const others: [string[], readonly string[]][] = [[[], ["/work/"]]];
  for (const name of ["reports", "simulations"] as const) {
    if (name !== folder && osPath.isdir(osPath.join(stateDir, name))) others.push([[name], FOLDERS[name]]);
  }
  for (const [rel, lines] of others) {
    let why = linkRefusal(stateDir, ...rel, ".gitignore");
    try {
      if (why === null) addIgnoreLines(osPath.join(stateDir, ...rel), lines);
    } catch (e) {
      why = (e as Error).message;
    }
    if (why !== null) printStderr(`WARNING: ${lines.join(", ")} not git-ignored under ${osPath.join(stateDir, ...rel)}: ${why}`);
  }
  return null;
}

/** The same for a run whose `--out` is not `<stateDir>/reports/<run id>`, where no line of ignoreRaw's reaches: its
 * own .gitignore. */
export function ignoreRun(stateDir: string, out: string): void {
  if (osPath.realpath(osPath.dirname(osPath.abspath(out))) === osPath.realpath(osPath.join(stateDir, "reports"))) return;
  addIgnoreLines(out, [...RUN.map((name) => `/${name}`), PAGE]);
}

/** The same for a converse session outside `<stateDir>/simulations/runs/`: all of it is raw. */
export function ignoreSession(stateDir: string, session: string): void {
  const runs = osPath.realpath(osPath.join(stateDir, "simulations", "runs"));
  if (!osPath.realpath(session).startsWith(runs + "/")) addIgnoreLines(session, ["*"]);
}

/** The same for a review page of a run that recorded the flag, written at `output` in a state location: the run may
 * be older than these lines. Elsewhere the path is the user's own choice, and so is what git does with it. Why it may
 * not write there, or null. */
export function ignorePage(output: string): string | null {
  const real = osPath.join(osPath.realpath(osPath.dirname(osPath.abspath(output))), osPath.basename(output));
  for (let at = osPath.dirname(real); at !== "/"; at = osPath.dirname(at)) {
    const folder = real.slice(at.length + 1).split("/", 1)[0] as string;
    if (!["reports", "simulations", "work", "judge"].includes(folder) || !stateLike(at)) continue;
    let refusal: string | null;
    if (folder === "reports" || folder === "simulations") refusal = ignoreRaw(at, folder);
    else {
      refusal = linkRefusal(at, folder, ".gitignore");
      if (refusal === null) addIgnoreLines(osPath.join(at, folder), [PAGE]);
    }
    // PAGE covers a page by its suffix; a `.htm` one is named.
    if (refusal === null && !real.endsWith(".html")) {
      addIgnoreLines(osPath.join(at, folder), ["/" + real.slice(osPath.join(at, folder).length + 1)]);
    }
    return refusal;
  }
  return null;
}
