// find_state: where an app's evalup state is kept when it is not in the app (#313). The state names its app
// (adapter.yaml's app.repo) and nothing in the app names the state, so a later session found no `<app>/.evalup/` and
// began again. What the user approved on this machine (_trust.ts) already names each state directory: this reads
// those, keeps the ones whose adapter names this app, and prints their paths. It writes nothing, and prints nothing
// of another project.
import { statSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import { addVersionFlag, die, isMain, osErrorStr, osPath, printStdout } from "./_common.ts";
import { type PyDict, type PyKey, PyValueError, dumps, get, isDict, isStr, pyDict } from "./_pyjson.ts";
import { readText, sortedStrs } from "./_pystr.ts";
import { approvedStates, trustFile } from "./_trust.ts";
import { loadYaml } from "./_yaml11.ts";

type Dict = PyDict<unknown, PyKey>;

/** Are `a` and `b` one directory? By identity, not spelling: macOS opens `App` as `app`. */
function sameDir(a: string, b: string): boolean {
  try {
    const [x, y] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })];
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

/** Does the adapter in `state` name `app` as its app? One that cannot be read names none. */
function namesApp(state: string, app: string): boolean {
  const path = osPath.join(state, "adapter.yaml");
  if (!osPath.isfile(path)) return false;
  let repo: unknown;
  try {
    const doc: unknown = loadYaml(readText(path));
    const block = isDict(doc) ? get(doc as Dict, "app") : null;
    repo = isDict(block) ? get(block as Dict, "repo") : null;
  } catch {
    return false;
  }
  return isStr(repo) && repo !== "" && !repo.includes("\0") && sameDir(osPath.join(state, repo), app);
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description: "Print where an app's evalup state is kept, as JSON {app, states}: every state directory whose " +
      "adapter the user approved on this machine and whose adapter.yaml names this app in app.repo, inside the app " +
      "or outside it. Reads only; exit 0 with no states when there is none. A state with no app.repo (an endpoint-only " +
      "app), one approved on another machine, or " +
      "run only under EVALUP_TRUST_ADAPTER=1, is not found.",
  });
  addVersionFlag(ap);
  ap.addArgument("app", { help: "the app's root directory (a URL is accepted, and names no state)" });
  const app = ap.parseArgs(argv)["app"] as string;
  if (app.includes("://")) {
    // An app given by URL has no directory a state could name: that is no state found, not bad input.
    printStdout(dumps(pyDict({ app, states: [] }), { indent: 2, ensureAscii: false }));
    return 0;
  }
  if (!osPath.isdir(app)) die(`bad input: ${app}: not a directory`);
  const real = osPath.realpath(app);
  let states: string[];
  try {
    states = approvedStates();
  } catch (e) {
    if (e instanceof PyValueError) die(`cannot read ${trustFile()}: ${e.message}; mend or delete it`);
    if ((e as { code?: unknown }).code !== undefined) die(`cannot read ${trustFile()}: ${osErrorStr(e)}`);
    throw e;
  }
  const found = sortedStrs(states.filter((state) => namesApp(state, real)));
  printStdout(dumps(pyDict({ app: real, states: found }), { indent: 2, ensureAscii: false }));
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
