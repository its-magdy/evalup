// Write a run's clusters.json from its verdicts.jsonl (#143): a 1:1 port of cluster_failures.py
// (docs/ts-port-handoff.md, stage 2b-B). The Python module's docstring is the documentation (the population, the
// grouping, what is refused); each function here names its Python twin.
//
// Where the port differs in form, not in result: tempfile.mkstemp is written out as write_artifact.ts writes it
// (the same prefix rule, flags O_EXCL|O_NOFOLLOW and mode 0600), and str(OSError) is _common.osErrorStr.
import { randomInt } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  SCHEMA_VERSION,
  addVersionFlag,
  die,
  loadJsonl,
  loadObject,
  loadsStrict,
  osErrorStr,
  osPath,
  printStdout,
} from "./_common.ts";
import { type JsonValue, PyDict, type PyTuple, PyValueError, dumps, get, isDict, items, pyDict, pyEq, tuple } from "./_pyjson.ts";
import { roundF, trueDiv } from "./_pynum.ts";
import { decodeTextFile, pyRepr, pyStr, sortedStrs, split, utf8Encode } from "./_pystr.ts";

export const SOURCE = "cluster-failures";
export const HOLDOUT = "holdout";

// The Python's module docstring, which its --help printed whole (RawDescriptionHelpFormatter).
const DESCRIPTION = [
  "Write a run's clusters.json from its verdicts.jsonl (#143).",
  "",
  "optimize starts from `reports/<run-id>/clusters.json`, which analyze",
  "`--cluster` writes after reading traces with the trace-analyzer. Straight",
  "after a run, no analyze session has written it, and optimize used to group",
  "the failures itself, in its head. This is that grouping, mechanical and",
  "written down, so the cluster optimize picks and the rate its power check",
  "uses come from one file:",
  "",
  "  evalup cluster-failures reports/<run-id>",
  "",
  "Population: the rows of verdicts.jsonl with `gating` true, `canary` false",
  "and `verdict` pass or fail (the denominator of a cluster's rate R in",
  "optimize step 2). Clusters: its `fail` rows, grouped by which `layers` rows",
  "are `fail`, then by `category`, then by `failed_turn`; largest first, ties",
  "in first-seen order. Each cluster is {\"id\", \"failure_mode\", \"case_ids\",",
  "\"layers\", \"category\", \"failed_turn\", \"rate\", \"surface\", \"effort\",",
  "\"status\"}, with `surface` and `effort` null (no trace was read: naming the",
  "surface is optimize's step 1, reading the traces) and `status`",
  "\"unconfirmed\". The file carries \"source\": \"cluster-failures\", so a reader",
  "knows no trace and no human stood behind it. No verdict changes.",
  "",
  "Refused (exit 2, nothing written):",
  "  - a holdout run (mode `holdout`, selecting_split `holdout` or any row in",
  "    the `holdout` set): its rows name sealed cases, and nothing reads them",
  "    to cluster (analyze/SKILL.md). Only verdicts.jsonl, manifest.yaml and",
  "    results.json's summary are read, never cases/;",
  "  - a run whose results.json status is not \"ok\" (still running, cut off or",
  "    aborted): its rows are partial;",
  "  - an existing clusters.json that analyze wrote (no \"source\":",
  "    \"cluster-failures\"): it holds trace-read failure modes and the user's",
  "    answers. --force replaces it. One this script wrote is replaced, unless",
  "    a cluster's `status` was answered since.",
  "",
  "Prints one JSON object on stdout: {\"wrote\", \"population\", \"clusters\",",
  "\"note\"}. `note` (not in the file) counts and names what the population",
  "leaves out though it did not pass: failing non-gating cases, infra cases",
  "(their error may be the app's own) and canaries, five ids each at most;",
  "null when there is none. It changes no population and no cluster.",
  "Exit 0 on success (zero failures writes an empty \"clusters\" list), 2 on bad",
  "input or a refusal ({\"error\": ...} on stdout, like every script here).",
  "",
  "Usage:",
  "  evalup cluster-failures <reports/<run-id>> [--force]",
].join("\n");

type Dict = PyDict<JsonValue>;

/** read_run(run_dir): [manifest, rows], or die. */
export function readRun(runDir: string): [Dict, Dict[]] {
  if (!osPath.isdir(runDir)) die(`bad input: ${runDir}: not a directory`);
  for (const name of ["manifest.yaml", "results.json", "verdicts.jsonl"]) {
    if (!osPath.isfile(osPath.join(runDir, name))) {
      die(`not clustered: ${runDir} holds no ${name} -- a run ` + "directory is reports/<run-id>");
    }
  }
  const manifest = loadObject(osPath.join(runDir, "manifest.yaml"));
  if ([get(manifest, "mode"), get(manifest, "selecting_split")].some((v) => pyEq(HOLDOUT, v))) {
    die("not clustered: a holdout run names sealed cases; cluster the " + "latest regression run instead");
  }
  const summary = get(loadObject(osPath.join(runDir, "results.json")), "summary");
  const status = isDict(summary) ? get(summary, "status") : null;
  if (!pyEq(status, "ok")) {
    die(`not clustered: results.json status is ${pyRepr(status)}, not 'ok': ` + "the run's rows are partial");
  }
  const rows = loadJsonl(osPath.join(runDir, "verdicts.jsonl"));
  for (const row of rows) {
    if (!isDict(row)) die("bad input: verdicts.jsonl holds a row that is not an object");
    if (split(pyStr(get(row, "set")), ",").includes(HOLDOUT)) {
      die("not clustered: verdicts.jsonl holds a holdout row; a run " + "that reached the seal is never clustered");
    }
  }
  return [manifest, rows];
}

/** counted(row) */
export function counted(row: Dict): boolean {
  return get(row, "gating") === true && get(row, "canary") !== true && ["pass", "fail"].some((v) => pyEq(v, get(row, "verdict")));
}

/** cluster(rows): [population, clusters]. */
export function cluster(rows: readonly Dict[]): [number, Dict[]] {
  const population = rows.filter(counted);
  const groups = new PyDict<JsonValue[], PyTuple>();
  for (const row of population) {
    if (!pyEq(get(row, "verdict"), "fail")) continue;
    const layers = isDict(get(row, "layers")) ? (row.get("layers") as Dict) : new PyDict<JsonValue>();
    const failing = sortedStrs(items(layers).filter(([, v]) => pyEq(v, "fail")).map(([name]) => name));
    const key = tuple(tuple(...failing), get(row, "category"), get(row, "failed_turn"));
    const g = groups.get(key);
    if (g === undefined) groups.set(key, [get(row, "case_id")]);
    else g.push(get(row, "case_id"));
  }
  // sorted(..., key=-len): stable, largest first, ties in first-seen order.
  const ordered = [...groups.entries()].sort((x, y) => y[1].length - x[1].length);
  const out: Dict[] = [];
  ordered.forEach(([key, ids], index) => {
    const i = index + 1;
    const [failingT, category, turn] = key.items as [PyTuple, JsonValue, JsonValue];
    const failing = failingT.items as string[];
    const mode =
      `fails ${failing.join(", ") || "no single layer"}` +
      ` in category ${pyRepr(category)}` +
      (turn !== null ? ` at turn ${pyStr(turn)}` : "");
    out.push(
      pyDict<JsonValue>({
        id: `c${i}`,
        failure_mode: mode,
        case_ids: ids,
        layers: [...failing],
        category,
        failed_turn: turn,
        rate: roundF(trueDiv(ids.length, population.length), 4),
        surface: null,
        effort: null,
        status: "unconfirmed",
      }),
    );
  });
  return [population.length, out];
}

const NOTE_IDS = 5;

/** What cluster() leaves out though it did not pass, by reason, or null: display only, no population and no cluster
 * reads it. */
export function leftOut(rows: readonly Dict[]): string | null {
  const infra = (row: Dict): boolean => ["infra_error", "infra_incomplete"].some((v) => pyEq(v, get(row, "verdict")));
  const canary = (row: Dict): boolean => get(row, "canary") === true;
  const missed = rows.filter((row) => !counted(row) && (infra(row) || pyEq(get(row, "verdict"), "fail")));
  const groups: [string, Dict[]][] = [
    ["failing non-gating case(s)", missed.filter((row) => !canary(row) && !infra(row))],
    ["infra case(s)", missed.filter((row) => !canary(row) && infra(row))],
    ["canary case(s) that failed or hit infra", missed.filter(canary)],
  ];
  const parts = groups.filter(([, named]) => named.length > 0).map(([what, named]) => {
    const ids = named.slice(0, NOTE_IDS).map((row) => pyStr(get(row, "case_id")));
    if (named.length > NOTE_IDS) ids.push(`and ${named.length - NOTE_IDS} more`);
    return `${named.length} ${what} (${ids.join(", ")})`;
  });
  return parts.length > 0 ? `left out of the population: ${parts.join("; ")}` : null;
}

/** existing_is_ours(path): this script's own file, with no cluster the owner answered since (optimize step 1). */
export function existingIsOurs(path: string): boolean {
  let doc: JsonValue;
  try {
    if (path.includes("\0")) throw new PyValueError("embedded null byte");
    doc = loadsStrict(decodeTextFile(readFileSync(path)));
  } catch (e) {
    if (e instanceof PyValueError || typeof (e as { code?: unknown } | null)?.code === "string") return false;
    throw e;
  }
  if (!isDict(doc) || !pyEq(get(doc, "source"), SOURCE)) return false;
  const clusters = get(doc, "clusters");
  return !Array.isArray(clusters) || clusters.every((c) => !isDict(c) || pyEq(get(c, "status"), "unconfirmed"));
}

const TEMP_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789_";

/** tempfile.mkstemp(prefix=prefix, dir=dir): [fd, path]. Throws the fs error, with the path it was opening. */
function mkstemp(prefix: string, dir: string): [number, string] {
  const flags = fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
  let last: unknown = null;
  for (let attempt = 0; attempt < 10000; attempt++) {
    let name = "";
    for (let i = 0; i < 8; i++) name += TEMP_CHARS[randomInt(TEMP_CHARS.length)];
    const file = osPath.join(dir, prefix + name);
    try {
      return [openSync(file, flags, 0o600), file];
    } catch (e) {
      (e as { pyFilename?: string }).pyFilename = file;
      if ((e as { code?: unknown }).code === "EEXIST") {
        last = e;
        continue;
      }
      throw e;
    }
  }
  throw last;
}

/** str(OSError): with no filename, one, or two (`'a' -> 'b'`, as os.replace words it). */
function osErrorText(e: unknown, filename: string | null, filename2: string | null = null): string {
  if (filename === null) {
    const marker = "\u0000";
    const withName = osErrorStr(e, marker);
    const suffix = `: ${pyRepr(marker)}`;
    return withName.endsWith(suffix) ? withName.slice(0, -suffix.length) : withName;
  }
  const text = osErrorStr(e, filename);
  return filename2 === null || !text.startsWith("[Errno ") ? text : `${text} -> ${pyRepr(filename2)}`;
}

/** write_atomic(path, doc): replace `path` whole through a fresh mkstemp file, with the mode a plain open would
 * give it. */
export function writeAtomic(path: string, doc: JsonValue): void {
  let fd: number | null = null;
  let tmp: string | null = null;
  let failure: string | null = null;
  try {
    try {
      [fd, tmp] = mkstemp(".evalup-", osPath.dirname(path));
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorText(e, (e as { pyFilename?: string }).pyFilename ?? path) });
    }
    const bytes = utf8Encode(dumps(doc, { indent: 2 }) + "\n");
    try {
      let off = 0;
      while (off < bytes.length) off += writeSync(fd, bytes, off);
      const owned = fd;
      fd = null;
      closeSync(owned);
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorText(e, null) });
    }
    const umask = process.umask();
    try {
      chmodSync(tmp, 0o666 & ~umask);
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorText(e, tmp) });
    }
    try {
      renameSync(tmp, path);
    } catch (e) {
      throw Object.assign(e as object, { pyText: osErrorText(e, tmp, path) });
    }
    tmp = null;
  } catch (e) {
    const pyText = (e as { pyText?: unknown }).pyText;
    if (typeof pyText !== "string") throw e;
    failure = `cannot write ${path}: ${pyText}`;
  } finally {
    if (fd !== null) closeSync(fd);
    if (tmp !== null) {
      try {
        unlinkSync(tmp);
      } catch {
        // contextlib.suppress(OSError)
      }
    }
  }
  if (failure !== null) die(failure);
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({ description: DESCRIPTION });
  addVersionFlag(ap);
  ap.addArgument("run_dir", { help: "the run to cluster, reports/<run-id>" });
  ap.addArgument("--force", { action: "store_true", help: "replace a clusters.json analyze wrote" });
  const a = ap.parseArgs(argv);
  const runDir = osPath.abspath(a["run_dir"] as string);
  const [manifest, rows] = readRun(runDir);
  const path = osPath.join(runDir, "clusters.json");
  if (osPath.lexists(path) && !(a["force"] as boolean) && !existingIsOurs(path)) {
    die(
      `not clustered: ${path} exists and analyze wrote it or the user ` +
        "answered it (trace-read failure modes, a cluster's status): read it, or pass --force " +
        "to replace it",
    );
  }
  const [population, clusters] = cluster(rows);
  const empty = population === 0 ? "no gating, non-canary pass/fail row: nothing to cluster" : null;
  const note = [empty, leftOut(rows)].filter((part) => part !== null).join("; ") || null;
  const doc = pyDict<JsonValue>({
    schema_version: SCHEMA_VERSION,
    run_id: get(manifest, "run_id"),
    source: SOURCE,
    population,
    clusters,
  });
  writeAtomic(path, doc);
  printStdout(dumps(pyDict<JsonValue>({ wrote: path, population, clusters, note }), { indent: 2 }));
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
