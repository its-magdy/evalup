// evalup compare RUN [BEFORE]: did the edit help? (#317)
//
// Which cases are fixed, broken or the same between two finished runs, with both answers, and one sentence on whether
// that says anything. It reads, and writes nothing. It decides nothing either: exit 0 whenever a comparison was made.
//
// Nothing here is a second rule. gate.ts loads, verifies and refuses the run before, says which cases are still the same
// question (#372) and what a failing case is beside its trials there, so a case `gate RUN --baseline BEFORE` calls a
// regression is broken here, and so is one that failed before and now fails a check it never failed; fixed is the first
// rule read the other way. stats.ts's keep rule decides the sentence, in both directions, over the cases that went between
// pass and fail. Canaries are out of both, where comparison.json counts them. What else that gate's baseline comparison
// closes on is on the first line too (an infra rate over its threshold is gate's own rule), and the line says "No change"
// only when every case in both runs is in `unchanged` and every other one passes in the run that has it.
//
// A case sealed in the holdout since either run is counted and never named: not in the text, the JSON, an error, a path
// or an answer. What is sealed is read once, before anything is said, from the manifests of every run beside the two
// (sealedBeside), and every message goes out through `speaker`; for a run moved away from the others there is nothing to
// read.
import { readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";

import { type ArgparseExit, ArgumentParser } from "./_argparse.ts";
import { RUN_ID_RE, addVersionFlag, die, isMain, loadJson, loadText, osPath, printStdout, readManifest, runManifest, unsafeCaseId } from "./_common.ts";
import { type JsonValue, PyDict, compareCodePoints, dumps, get, isBool, isDict, isInt, loads, pyEq, truthy } from "./_pyjson.ts";
import { float, fmt, roundF } from "./_pynum.ts";
import { cpSlice, pyRepr, pyStr, sortedStrs } from "./_pystr.ts";
import { type CaseHashes, namesSealed, recordsReading, sealedHashes, sealedIdHash, settingsChanged, settingsOn, whyNotCompared }
  from "./_unchanged.ts";
import { PII_HINT, type Trial, asData, capped, caseHashes, caseRepeats, caseTrials, caseVerdict, failedLayers, failingGroup,
  fisherWorse, layersOfRow, loadBaselines, namedRows, piiRecorded, resolveBaseline, sealed, verifyReasons } from "./gate.ts";
import { DEFAULT_BAYES_THRESHOLD, fewestFixedClean, keepDecision, keepIfLostBroken, posteriorProbImprovement, smallestKeeps } from "./stats.ts";

const PASS = "pass";
const FAIL = "fail";

/** Cases shown with both answers, and ids in any other list, before "and N more"; --json has them all. */
const SHOWN = 10;
const LISTED = 20;
/** How much of an answer is shown, and how much of it is read to show that. */
const ANSWER_CHARS = 300;
const ANSWER_HEAD = 4000;

type Dict = PyDict<JsonValue>;
type Obj = PyDict<unknown>;

const obj = (entries: [string, unknown][]): Obj => new PyDict<unknown>(entries);
const scored = (verdict: unknown): boolean => verdict === PASS || verdict === FAIL;
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** One of the two runs, read. */
interface Side {
  dir: string;
  id: string;
  results: Dict;
  manifest: Dict;
  rows: Map<string, Dict>;
  hashes: Map<string, CaseHashes>;
  k: JsonValue;
}

interface Tries {
  passed: number;
  n: number;
}

/** A case both runs scored, or one of them did not. */
interface Found {
  id: string;
  gating: boolean;
  before: Tries;
  after: Tries;
  verdicts: [JsonValue, JsonValue];
  /** The checks that failed on the side that fails. */
  failed: string[];
  /** Of a broken case that failed before too: the checks it fails now and never failed there. */
  newChecks: string[];
  /** What scores it more strictly now. */
  strict: string[];
  notes: string[];
  answers: [Answer, Answer] | null;
}

interface Answer {
  /** The answer as one inert line, or null when it is not shown; `why` says why. */
  text: string | null;
  why: string | null;
  path: string | null;
  turn: number | null;
}

// -- the two runs ---------------------------------------------------------------------------------------------------

/** exit 2. `plain` is the message with nothing in it but the argument's name: what is said when the rest must not be. */
type Refuse = (message: string, plain?: string) => never;

interface Speaker {
  known: ReadonlySet<string>;
  /** `text`, or `plain` where it names a sealed case, or may: what is sealed beside a path that was typed is not known. */
  show: (text: string, plain: string) => string;
  refuse: Refuse;
}

/** The one way out for a message. Only the comparison itself, which `known` has been kept out of, is printed past it. */
function speaker(typed: string[]): Speaker {
  const { known, unread } = sealedBeside(typed);
  const show = (text: string, plain: string): string => {
    if (namesSealed(text, known)) return `${plain}, and the reason names a case sealed in the holdout since, so it is not shown here`;
    return unread && text !== plain ? `${plain}; which cases are sealed in the holdout cannot be read beside both runs, so no more is shown here` : text;
  };
  return { known, show, refuse: (message, plain = "bad input: the two runs cannot be compared") => {
    // gate's words, without its flag's name.
    const text = message.replace("is the run being gated, or was passed twice", "is the run asked about: pass two different runs")
      .replaceAll("--baseline ", "").replaceAll("run being gated", "run asked about");
    return die(show(text, plain));
  } };
}

/** The run asked about, or exit 2. Checked as gate checks a baseline: a run that did not finish clean is not quotable. */
function readRun(path: string, refuse: Refuse): { results: Dict; id: string } {
  const notRun = "not a run directory (a run is reports/<run-id>)";
  if (!osPath.isdir(path)) refuse(`bad input: ${path}: ${notRun}`, `bad input: RUN: ${notRun}`);
  const resultsPath = osPath.join(path, "results.json");
  if (!osPath.isfile(resultsPath)) {
    const none = "holds no results.json, so it is not a run directory (reports/<run-id>), or its run never started";
    refuse(`bad input: ${path}: ${none}`, `bad input: RUN: ${none}`);
  }
  const results = readObject(resultsPath, refuse);
  const id = get(results, "run_id");
  if (typeof id !== "string" || !RUN_ID_RE.fullmatch(id)) {
    refuse(`bad input: ${path}: results.json's run_id is ${pyRepr(id)}, not a run id (<mode>-<YYYYMMDDTHHMMSSZ>)`);
  }
  const summary = get(results, "summary");
  const status = isDict(summary) ? get(summary, "status") : null;
  const exit = get(results, "exit_code");
  if (status !== "ok" || !(exit === null || pyEq(exit, 0))) {
    refuse(`bad input: ${pyRepr(id)}: status ${pyRepr(status)}, exit code ${pyRepr(exit)} -- a run that did not finish clean ` +
      "is not quotable, so it is not compared (`evalup wait-run` says whether one still going or cut off can be resumed)",
      `bad input: ${pyRepr(id)}: did not finish clean, so it is not compared`);
  }
  if (sealed(results)) {
    refuse(`bad input: ${pyRepr(id)} holds sealed holdout cases, which have no per-case row to compare: \`evalup stats\` (the ` +
      "keep rule) decides a holdout look");
  }
  return { results, id };
}

export function side(dir: string, results: Dict, id: string): Side {
  const manifest = runManifest(dir) ?? new PyDict<JsonValue>();
  return {
    dir, id, results, manifest, k: get(manifest, "k"), hashes: caseHashes(dir, results),
    rows: new Map(namedRows(results).map((row) => [get(row, "case_id") as string, row])),
  };
}

/** What --verify lets by, or says nothing readable about (#317): a case listed twice, whose rows may disagree, a case file
 * that parses and is no object, and repeats in a run that does not say how many it made (--verify takes that for one). */
function checkCases(name: string, dir: string, results: Dict, known: ReadonlySet<string>, refuse: Refuse): void {
  const manifestPath = osPath.join(dir, "manifest.yaml");
  const [manifest, problem] = osPath.exists(manifestPath) && !osPath.isfile(manifestPath) ? [null, "has a manifest.yaml that is not a regular file"] : readManifest(dir);
  if (manifest === null) refuse(`bad input: ${dir} ${problem}`, `bad input: ${name} has no manifest.yaml that can be read`);
  const listed = get(manifest, "cases");
  for (const [file, ids] of [["results.json", namedRows(results).map((row) => get(row, "case_id"))],
    ["manifest.yaml", (Array.isArray(listed) ? listed : []).map((c) => (isDict(c) ? get(c, "id") : null))]] as const) {
    const named = ids.filter((id): id is string => typeof id === "string");
    const twice = new Set(named.filter((id, i) => named.indexOf(id) !== i));
    if (twice.size === 0) continue;
    const shown = [...twice].filter((id) => !known.has(sealedIdHash(id))).map((id) => asData(id));
    refuse(`bad input: ${osPath.join(dir, file)}: lists ${plural(twice.size, "case")} more than once, which no run writes, so it ` +
      `cannot be compared${shown.length > 0 ? `: ${capped(shown).join(", ")}` : ""}`);
  }
  for (const row of namedRows(results)) {
    const caseId = get(row, "case_id") as string;
    const path = osPath.join(dir, "cases", caseId, "verdict.json");
    if (unsafeCaseId(caseId) !== null || !osPath.isfile(path)) continue;
    let doc: JsonValue = new PyDict<JsonValue>();
    try {
      doc = loads(readFileSync(path, "utf8"));
    } catch {
      // --verify names one that does not parse
    }
    if (!isDict(doc)) refuse(`bad input: ${path}: not a JSON object`);
    if (get(manifest, "k") === null && Array.isArray(get(doc, "repeats"))) {
      refuse(`bad input: ${osPath.join(dir, "manifest.yaml")}: does not say how many times each case was tried (no k), and the ` +
        "cases hold more than one try, so the run is not as evalup wrote it");
    }
  }
}

const pointerBeside = (runDir: string): string => osPath.join(osPath.dirname(osPath.abspath(runDir)), "baseline.json");

/** Every path `typed` stands for, nothing of which need exist: itself, each link on the way to what it is, and the same of
 * the run it points at when it is a baseline.json, beside each of them (resolveBaseline takes the one beside the path typed). */
function placesOf(typed: string): string[] {
  const out = new Set<string>();
  const follow = (path: string): void => {
    for (let at = osPath.abspath(path); !out.has(at);) {
      out.add(at);
      try {
        at = osPath.abspath(osPath.join(osPath.realpath(osPath.dirname(at)), readlinkSync(at)));
      } catch {
        break; // no link
      }
    }
    out.add(osPath.realpath(path));
  };
  follow(typed);
  try {
    // Asked first here and below: opening a named pipe or a device may never return.
    const id = osPath.isfile(typed) ? get(loads(readFileSync(typed, "utf8")) as Dict, "run_id") : null;
    if (typeof id === "string" && RUN_ID_RE.fullmatch(id)) for (const at of [...out]) follow(osPath.join(osPath.dirname(at), id));
  } catch {
    // no pointer
  }
  return [...out];
}

/** The hashes of the cases sealed since, from the manifest of every run beside each path typed, which may also lead into a
 * run, or stop beside `reports/`. Every one that can be read counts, whatever its name or age: the newest entry may be a
 * run cut off before it wrote one, or no run. `unread`: there is none beside one of the paths, or one cannot be read. */
function sealedBeside(typed: string[]): { known: Set<string>; unread: boolean } {
  const known = new Set<string>();
  let unread = false;
  const missing = (e: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((e as { code?: string }).code ?? "");
  /** How many manifests were read in `parent`. */
  const look = (parent: string): number => {
    let found = 0;
    let names: string[] = [];
    try {
      names = readdirSync(parent);
    } catch (e) {
      if (!missing(e)) unread = true;
    }
    for (const name of names) {
      const dir = osPath.join(parent, name);
      let regular = false;
      try {
        regular = statSync(osPath.join(dir, "manifest.yaml")).isFile();
      } catch (e) {
        if (!missing(e)) unread = true;
        continue;
      }
      const manifest = regular ? runManifest(dir) : null;
      if (manifest === null) unread = true;
      else found += 1;
      for (const hash of sealedHashes(manifest)) known.add(hash);
    }
    return found;
  };
  const read = new Map<string, number>();
  for (const path of typed) {
    const parents = placesOf(path).flatMap((start) => {
      const out = [osPath.dirname(start), osPath.join(osPath.dirname(start), "reports")];
      for (let at = start; osPath.dirname(at) !== at; at = osPath.dirname(at)) {
        if (osPath.isfile(osPath.join(at, "manifest.yaml"))) out.push(osPath.dirname(at));
      }
      return out;
    });
    for (const parent of parents) if (!read.has(parent)) read.set(parent, look(parent));
    if (!parents.some((parent) => (read.get(parent) as number) > 0)) unread = true;
  }
  return { known, unread };
}

/** A JSON object, or exit 2. gate's loaders say the same without `bad input:`, so what they read is read here first. */
function readObject(path: string, refuse: Refuse): Dict {
  const doc = loadJson(path, refuse);
  if (!isDict(doc)) refuse(`bad input: ${path}: not a JSON object`);
  return doc;
}

/** The run before when none is named: the pinned one beside RUN. */
function pinned(runDir: string, id: string, refuse: Refuse): string {
  const pointer = pointerBeside(runDir);
  const pass = "pass the run from before your edit: evalup compare RUN BEFORE";
  if (!osPath.isfile(pointer)) {
    const none = (where: string): string => `bad input: no run to compare ${id} with: ${where} has no baseline.json (no run is pinned). So ${pass}`;
    refuse(none(osPath.dirname(pointer)), none("the directory of RUN"));
  }
  if (pyEq(get(readObject(pointer, refuse), "run_id"), id)) {
    refuse(`bad input: no run to compare ${id} with: it is the pinned baseline itself. So ${pass}`);
  }
  return pointer;
}

// -- answers --------------------------------------------------------------------------------------------------------

/** Where the trial of one side is whose verdict is `want`, one that failed a check of `on` first: its directory, the turn
 * that decided it, and whether the case's own directory holds it (the runner publishes the first repeat that has the
 * case's verdict there). */
function trialAt(run: Side, id: string, want: string, on: string[]): { dir: string; published: boolean; turn: number | null; turns: number; multi: boolean } {
  const caseDir = osPath.join(run.dir, "cases", id);
  const doc = caseVerdict(run.dir, id) ?? new PyDict<JsonValue>();
  const listed = get(doc, "repeats");
  const repeats = (Array.isArray(listed) ? listed : []).filter((r): r is Dict => isDict(r));
  const wanted = repeats.filter((r) => get(r, "verdict") === want);
  const found = wanted.find((r) => on.some((layer) => failedLayers(get(r, "layers")).has(layer))) ?? wanted[0];
  const published = found === undefined || found === repeats.find((r) => pyEq(get(r, "verdict"), get(doc, "verdict")));
  const of = (key: string): number | null => {
    const value = get(found ?? doc, key);
    return isInt(value) && !isBool(value) ? Number(value) : null;
  };
  return { dir: published ? caseDir : osPath.join(caseDir, "repeats", pyStr(get(found, "n"))), published,
    turn: of("failed_turn"), turns: of("turns_sent") ?? 1, multi: truthy(get(doc, "multi_turn")) };
}

/** One side's answer in the trial that shows the change. `show`: both runs declare their data free of personal data. */
function answerOf(run: Side, id: string, want: string, on: string[], turn: number | null, show: boolean, known: ReadonlySet<string>): Answer {
  const trial = trialAt(run, id, want, on);
  let path = osPath.join(trial.dir, trial.published ? "answer.txt" : "response.json");
  let at: number | null = null;
  if (trial.multi) {
    at = turn !== null && turn <= trial.turns ? turn : trial.turns;
    path = osPath.join(trial.dir, "turns", String(at), "answer.txt");
  }
  const out = (text: string | null, why: string | null): Answer =>
    ({ text, why, path: namesSealed(path, known) ? null : path, turn: at });
  if (!osPath.isfile(path)) return out(null, "the answer file is missing");
  if (!show) return out(null, "withheld");
  let answer: JsonValue = null;
  try {
    const fail = (message: string): never => {
      throw new Error(message);
    };
    if (path.endsWith(".json")) {
      const doc = loadJson(path, fail, false);
      answer = isDict(doc) ? get(doc, "answer") : null;
    } else answer = loadText(path, fail);
  } catch {
    return out(null, "the answer file cannot be read");
  }
  // Checked on what was read, not on what is shown: a cut must not leave most of an id.
  const head = typeof answer === "string" ? cpSlice(answer, 0, ANSWER_HEAD) : "";
  if (namesSealed(head, known)) return out(null, "withheld: it may name a case sealed in the holdout");
  const text = asData(head, ANSWER_CHARS);
  return text ? out(text, null) : out(null, "no answer text");
}

/** Both sides' answers for a case that moved: the trial that fails and the one that passes, a conversation's at the turn
 * the failing one stopped on. */
function answersOf(before: Side, after: Side, { id, newChecks }: Found, broke: boolean, show: boolean, known: ReadonlySet<string>): [Answer, Answer] {
  const { turn } = trialAt(broke ? after : before, id, FAIL, newChecks);
  return [answerOf(before, id, broke ? PASS : FAIL, [], turn, show, known),
    answerOf(after, id, broke ? FAIL : PASS, newChecks, turn, show, known)];
}

// -- the comparison -------------------------------------------------------------------------------------------------

const tries = (trials: Trial[]): Tries => ({ passed: trials.filter(([verdict]) => verdict === PASS).length, n: trials.length });
const failedIn = (trials: Trial[], row: Dict): Set<string> =>
  new Set([...failedLayers(get(row, "layers")), ...trials.flatMap(([, layers]) => [...layers])]);

/** Why this much of a move may be chance, by the tries alone; none when every try of each side agrees. */
function doubt(a: Tries, b: Tries, worse: ReturnType<typeof fisherWorse>): string[] {
  const mixed = [a, b].some(({ passed, n }) => passed > 0 && passed < n);
  if (worse.worse) return mixed ? [`flaky, but more than chance explains, p = ${fmt(float(worse.p), ".4f")}`] : [];
  if (mixed) return ["flaky, so this may be chance"];
  return Math.min(a.n, b.n) === 1 ? ["one try, so this may be chance"] : [];
}

interface Groups {
  broken: Found[];
  fixed: Found[];
  /** Failing before and after, but not alike: another share of tries passing, which chance explains, or a try that had no
   * result, or a check it no longer fails. */
  flaky: Found[];
  unchanged: Found[];
  /** The same result under a stricter setting: compared, as gate compares it, and not the same scoring. */
  rescored: Found[];
  /** A pass or fail before, in some try at least, and none now; the other way round; and in neither. */
  lost: Found[];
  gained: Found[];
  neither: Found[];
  notCompared: [id: string, verdicts: [JsonValue, JsonValue], why: string, lostPass: boolean][];
  added: Found[];
  gone: Found[];
  canaries: [id: string, verdicts: [JsonValue, JsonValue]][];
  sealed: number;
  /** The runs have one dataset_version: there stats, which cannot tell, counts an edited case like any other. */
  oneVersion: boolean;
  /** This run has gating cases, and none of them was compared. */
  noGating: boolean;
  /** Compared cases whose manifests cannot say whether they were edited. */
  unsure: number;
}

export function compareCases(before: Side, after: Side, baseline: ReturnType<typeof loadBaselines>, show: boolean,
  known: ReadonlySet<string>, refuse: Refuse = die): Groups {
  const out: Groups = { broken: [], fixed: [], flaky: [], unchanged: [], lost: [], gained: [], neither: [],
    rescored: [], notCompared: [], added: [], gone: [], canaries: [], sealed: 0, noGating: false, unsure: 0,
    oneVersion: (baseline.cases[0]?.apart ?? null) === null };
  const isSealed = (id: string): boolean => known.has(sealedIdHash(id));
  // As the run asked about has it: a canary that is an ordinary case now gates there.
  const canary = (id: string): boolean =>
    truthy(get(caseVerdict((after.rows.has(id) ? after : before).dir, id) ?? new PyDict<JsonValue>(), "canary"));
  const trialsOf = (run: Side, row: Dict | undefined): Trial[] => (row === undefined ? [] : caseTrials(caseRepeats(run.dir, row, null, refuse)));
  const apart = baseline.cases[0]?.apart ?? null;
  // At one dataset_version gate compares an edited case and says so; here it is another question, as across two. A run
  // made before evalup recorded how a reply was read says nothing of that setting.
  const readAlike = recordsReading(before.manifest) && recordsReading(after.manifest);
  const known_ = (name: string): boolean => readAlike || !name.startsWith("invocation.");
  const settings = settingsChanged(before.manifest, after.manifest).filter(({ name }) => known_(name));
  const stricter = settingsChanged(after.manifest, before.manifest).filter(({ name }) => known_(name));
  const whyApart = (id: string, layers: string[]): string | null => {
    if (apart !== null) return apart.left.get(id) ?? null;
    const [then, now] = [before.hashes.get(id), after.hashes.get(id)];
    const hashed = then?.content && now?.content ? [then, now] as const
      : [{ content: "-", whole: null }, { content: "-", whole: null }] as const;
    return whyNotCompared(hashed[0], hashed[1], settingsOn(settings, layers));
  };

  for (const id of new Set([...after.rows.keys(), ...before.rows.keys()])) {
    if (isSealed(id)) {
      out.sealed += 1;
      continue;
    }
    const [was, now] = [before.rows.get(id), after.rows.get(id)];
    const verdicts: [JsonValue, JsonValue] = [was === undefined ? null : get(was, "verdict"), now === undefined ? null : get(now, "verdict")];
    if (canary(id)) {
      out.canaries.push([id, verdicts]);
      continue;
    }
    const [then, trials] = [trialsOf(before, was), trialsOf(after, now)];
    const found: Found = { id, gating: truthy(get((now ?? was) as Dict, "gating")), before: tries(then), after: tries(trials),
      verdicts, failed: [], newChecks: [], strict: [], notes: [], answers: null };
    if (was === undefined || now === undefined) {
      (was === undefined ? out.added : out.gone).push(found);
      continue;
    }
    // No verdict now, where there was one or some tries had one. Not one that had none before for the same reason, and has
    // tries with a result now too.
    const lost = !scored(verdicts[1]) && (scored(verdicts[0]) || (found.before.n > 0 && (found.after.n === 0 || !pyEq(...verdicts))));
    const layers = [...layersOfRow(now), ...layersOfRow(was)];
    const why = whyApart(id, layers);
    if (why !== null) {
      out.notCompared.push([id, verdicts, why, lost && found.before.passed === found.before.n]);
      continue;
    }
    if (apart === null) {
      const [a, b] = [before.hashes.get(id), after.hashes.get(id)];
      if (!(a?.content && b?.content) && !(a?.whole && a.whole === b?.whole)) out.unsure += 1;
    }
    const [b, a] = [found.before, found.after];
    // Named from the other side, so "switched off" is how the run before had it.
    found.strict = settingsOn(stricter, layers).map((name) => (name.endsWith(" switched off") ? `${name} in the run before` : name));
    const same = (): void => {
      (found.strict.length > 0 ? out.rescored : out.unchanged).push(found);
    };
    if (!scored(verdicts[1])) {
      (lost ? out.lost : out.neither).push(found);
      continue;
    }
    if (verdicts[1] === PASS) {
      if (verdicts[0] === PASS) same();
      else if (verdicts[0] === FAIL) {
        found.failed = sortedStrs(failedIn(then, was));
        found.notes = doubt(b, a, fisherWorse(a.passed, a.n, b.passed, b.n));
        out.fixed.push(found);
      } else out.gained.push(found);
    } else {
      const failing = failedIn(trials, now);
      const { group, fresh, test } = failingGroup(then, trials, failing);
      const better = fisherWorse(a.passed, a.n, b.passed, b.n);
      found.failed = sortedStrs(failing);
      if (group === "reliable" || group === "flaky_worse" || group === "new_layer") {
        found.notes = doubt(b, a, test);
        if (group === "new_layer") {
          found.newChecks = fresh;
          const on = trials.filter(([, failedNow]) => fresh.some((layer) => failedNow.has(layer))).length;
          found.notes.unshift(`failed before too, now on a new check: ${fresh.join(", ")}${on > 0 ? `, in ${on} of ${trials.length}` : ""}`);
        }
        if (!scored(verdicts[0])) found.notes.push(`no result before (${pyStr(verdicts[0])}), from the tries that had one`);
        out.broken.push(found);
      } else if (group !== "unknown" && better.worse) {
        found.notes = doubt(b, a, better);
        out.fixed.push(found);
      } else if (!scored(verdicts[0])) out.gained.push(found);
      else {
        const gone = sortedStrs([...failedIn(then, was)].filter((layer) => !failing.has(layer)));
        if (gone.length > 0) found.notes.push(`no longer fails ${gone.join(", ")}`);
        // With as many tries of the case in both runs, as many must have passed, and had a result.
        const alike = pyEq(before.k, after.k) ? a.passed === b.passed && a.n === b.n : a.passed * b.n === b.passed * a.n;
        if (alike && gone.length === 0) same();
        else out.flaky.push(found);
      }
    }
    if (found.strict.length > 0) found.notes.push(`scored more strictly now: ${found.strict.join(", ")}`);
  }
  const both = [...out.broken, ...out.fixed, ...out.flaky, ...out.unchanged, ...out.rescored, ...out.gained];
  out.noGating = [...after.rows.values()].some((row) => truthy(get(row, "gating"))) &&
    !both.some(({ gating, before: { n } }) => gating && n > 0);
  for (const [list, broke] of [[out.broken, true], [out.fixed, false]] as const) {
    for (const found of list) {
      if (!found.gating) found.notes.push("not gating");
      if (unsafeCaseId(found.id) === null) found.answers = answersOf(before, after, found, broke, show, known);
    }
  }
  return out;
}

/** The cases with a pass or fail in both runs: what the sentence is about. */
function paired(g: Groups): Found[] {
  return [...g.broken, ...g.fixed, ...g.flaky, ...g.unchanged, ...g.rescored].filter(({ verdicts }) => verdicts.every(scored));
}

interface Conclusion {
  verdict: "better" | "worse" | "no_change" | "cannot_conclude";
  text: string;
  fixed: number;
  broken: number;
  /** The cases with a pass or fail in both runs. */
  n: number;
  p: number | null;
}

/** How to make a run with the tries of `like`, in Claude Code and without it. Smoke is always one try. */
function runLike(like: Side): string {
  const [mode, k] = pyEq(like.k, 1) && get(like.results, "mode") === "smoke" ? ["smoke", ""] : ["regression", ` --k ${pyStr(like.k)}`];
  return `/evalup:run --${mode}${k} (without Claude: the script under "Without Claude (CI)" in evalup's README, its make-plan ` +
    `with --mode ${mode}${k})`;
}

const flip = ({ verdicts: [a, b] }: Found): boolean => a !== b && scored(a) && scored(b);

/** The cases that fail now and were not compared: with no result before, and as another question. */
function failingAlone(g: Groups): { fresh: number; changed: number } {
  return { fresh: [...g.gained, ...g.added].filter(({ verdicts }) => verdicts[1] === FAIL).length,
    changed: g.notCompared.filter(([, verdicts]) => verdicts[1] === FAIL).length };
}

/** The cases that passed every try with a result before and have no result now, edited ones too. */
function lostPasses(g: Groups): string[] {
  return [...g.lost.filter(({ before: x }) => x.passed === x.n).map(({ id }) => id),
    ...g.notCompared.filter(([, , , lostPass]) => lostPass).map(([id]) => id)];
}

/** What the sentence before leaves out, a sentence each: the first line is all some readers read. `loud` may be a break,
 * and holds all that `gate --baseline` closes on beside a flip. The two together name every case that is not in
 * `unchanged`, and each once: `said` holds those counted already, and every sentence takes its cases out of the rest.
 * Scoring that got stricter is said of cases counted elsewhere too, as "of the cases that moved"; `strictSaid`: of which
 * it was said. */
function besides(g: Groups, said: Iterable<string> = [], strictSaid: Found[] = []): { loud: string[]; quiet: string[] } {
  const loud: string[] = [];
  const quiet: string[] = [];
  const counted = new Set(said);
  /** The cases of `list` not counted yet, now counted; and "more " when some were. */
  const take = <T extends Found | Groups["notCompared"][number] | string>(list: T[]): [T[], string] => {
    const idOf = (x: T): string => (typeof x === "string" ? x : Array.isArray(x) ? x[0] : x.id);
    const left = list.filter((x) => !counted.has(idOf(x)));
    for (const x of left) counted.add(idOf(x));
    return [left, left.length < list.length ? "more " : ""];
  };
  const say = (to: string[], n: number, one: string, many: string): void => {
    if (n > 0) to.push(`${n} ${n === 1 ? one : many}.`);
  };
  const whys = (list: Groups["notCompared"]): string => {
    const all = [...new Set(list.map(([, , why]) => why))];
    return all.length === 0 ? "" : ` (${capped(all, 3).join("; ")})`;
  };
  const [broken, b] = take(g.broken);
  const again = broken.filter(({ newChecks }) => newChecks.length > 0).length;
  say(loud, again, `${b}is broken: it failed before too, and now fails a check it did not fail before`,
    `${b}are broken: they failed before too, and now fail a check they did not fail before`);
  say(loud, broken.length - again, `${b}is broken: fewer of its tries pass than before`,
    `${b}are broken: fewer of their tries pass than before`);
  const [fixed, f] = take(g.fixed);
  say(quiet, fixed.length, `${f}is fixed in part: more of its tries pass than before, not all`,
    `${f}are fixed in part: more of their tries pass than before, not all`);
  const [flaky] = take(g.flaky);
  const share = ({ before: x, after: y }: Found): number => y.passed * x.n - x.passed * y.n;
  const [up, down] = [flaky.filter((x) => share(x) > 0), flaky.filter((x) => share(x) < 0)];
  const shifted = [...up, ...down];
  say(quiet, shifted.length, `still fails and passes ${up.length > 0 ? "more" : "fewer"} of its tries ` +
    `(${shifted[0] === undefined ? "" : moved(shifted[0])}), which can be chance`,
    `still fail and pass another share of their tries (${up.length} more, ${down.length} fewer), which can be chance`);
  say(quiet, flaky.length - shifted.length, "still fails, but not on the same checks or tries",
    "still fail, but not on the same checks or tries");
  const strict = [...g.broken, ...g.fixed, ...g.flaky].filter((x) => x.strict.length > 0 && !strictSaid.includes(x));
  say(quiet, strict.length, `of the cases that moved is scored another way now, more strictly (${settingsOf(strict)})`,
    `of the cases that moved are scored another way now, more strictly (${settingsOf(strict)})`);
  const [rescored] = take(g.rescored);
  const r = strict.length + strictSaid.length > 0 ? "more " : "";
  say(quiet, rescored.length, `${r}is scored another way now, more strictly (${settingsOf(rescored)})`,
    `${r}are scored another way now, more strictly (${settingsOf(rescored)})`);
  const failsNow = ({ verdicts }: Found): boolean => verdicts[1] === FAIL;
  const [alone] = take([...g.gained, ...g.added].filter(failsNow));
  say(loud, alone.length, "case fails now and has no earlier result to compare", "cases fail now and have no earlier result to compare");
  const [changed, c] = take(g.notCompared.filter(([, verdicts]) => verdicts[1] === FAIL));
  say(loud, changed.length, `${c}case fails now and is not the same question as before${whys(changed)}`,
    `${c}cases fail now and are not the same question as before${whys(changed)}`);
  const [lost, l] = take(lostPasses(g));
  say(loud, lost.length, `${l}that passed before got no result now`, `${l}that passed before got no result now`);
  say(loud, g.sealed, "case sealed in the holdout since is left out", "cases sealed in the holdout since are left out");
  if (g.noGating) loud.push("None of the cases compared is a gating case.");
  // The rest, none of them failing now or passing before without a result now.
  const [apart] = take(g.notCompared);
  const [came] = take([...g.gained, ...g.added]);
  const rest = ([[apart.length, `not the same question in both runs${whys(apart)}`], [came.length, "with no earlier result"],
    [take(g.lost)[0].length, "that failed before and got no result now"],
    [take(g.neither)[0].length, "with no result in either run"], [take(g.gone)[0].length, "only in the run before"]] as const).filter(([n]) => n > 0);
  const left = rest.reduce((sum, [n]) => sum + n, 0);
  say(quiet, left, `case is not compared: ${rest[0]?.[1] ?? ""}`,
    `cases are not compared: ${rest.map(([n, what]) => (rest.length === 1 ? what : `${n} ${what}`)).join(", ")}`);
  return { loud, quiet };
}

const settingsOf = (list: Found[]): string => capped([...new Set(list.flatMap((f) => f.strict))]).join(", ");

/** The one sentence. stats' rule on the two runs' verdicts, in both directions: a case that lost its result counts as
 * broken against "better", and one that gained it as fixed against "worse". At one dataset_version an edited case does
 * too, and one that went the other way, as stats counts them there; comparison.json leaves them out across two. */
export function conclude(g: Groups, before: Side, after: Side): Conclusion {
  const pairs = paired(g);
  const fixed = pairs.filter(({ verdicts }) => verdicts[0] === FAIL && verdicts[1] === PASS).length;
  const broken = pairs.filter(({ verdicts }) => verdicts[0] === PASS && verdicts[1] === FAIL).length;
  const n = pairs.length;
  const moves = [...g.broken, ...g.fixed];
  // What the sentence says by itself: the flips, or both lists whole.
  const idsOf = (list: Found[]): string[] => list.map(({ id }) => id);
  const out = (verdict: Conclusion["verdict"], text: string, p: number | null = null, said = idsOf(moves.filter(flip)), strictSaid: Found[] = []): Conclusion => {
    const { loud, quiet } = besides(g, said, strictSaid);
    return { verdict, text: [text, ...loud, ...quiet].join(" "), fixed, broken, n, p };
  };
  const known = [before.k, after.k].every((k) => isInt(k) && !isBool(k));
  if (!known || !pyEq(before.k, after.k)) {
    const moreBefore = known && Number(before.k) > Number(after.k);
    const lists = g.fixed.length + g.broken.length === 0 ? "" : ` Listed below: ${g.fixed.length} fixed, ${g.broken.length} broken.`;
    return out("cannot_conclude", known
      ? `Cannot conclude: this run tried each case ${times(after.k)}, the run before ${times(before.k)}, and more tries find more ` +
        `failures.${lists} ` + (moreBefore ? `Run the app again with ${runLike(before)}, then compare that run.`
        : `Compare with a run of the app from before the edit made with ${runLike(after)}.`)
      : `Cannot conclude: a manifest.yaml does not say how many times its run tried each case.${lists}`, null, idsOf(moves));
  }
  const bar = DEFAULT_BAYES_THRESHOLD;
  // The lists also hold a case that only passes more or fewer of its tries, had a result in some tries alone, or fails
  // another check now.
  const counts = g.fixed.length === fixed && g.broken.length === broken ? `${fixed} fixed and ${broken} broken of ${plural(n, "compared case")}`
    : `${plural(fixed, "case")} went from fail to pass and ${broken} from pass to fail, of ${n} compared`;
  // As stats counts them: by the case's verdict.
  const edited = (at: 0 | 1, other: (verdict: JsonValue) => boolean): string[] => (!g.oneVersion ? []
    : g.notCompared.filter(([, verdicts]) => verdicts[at] === PASS && other(verdicts[1 - at] as JsonValue)).map(([id]) => id));
  const none = (verdict: JsonValue): boolean => !scored(verdict);
  const failed = (verdict: JsonValue): boolean => verdict === FAIL;
  const lost = [...idsOf(g.lost.filter(({ verdicts }) => verdicts[0] === PASS)), ...edited(0, none)];
  const gained = [...idsOf(g.gained.filter(({ verdicts }) => verdicts[1] === PASS)), ...edited(1, none)];
  const strict = g.broken.filter((f) => flip(f) && f.strict.length > 0);
  for (const [won, other, silent, apart, word] of [[fixed, broken, lost, edited(0, failed), "better"], [broken, fixed, gained, edited(1, failed), "worse"]] as const) {
    const prob = posteriorProbImprovement(won, other);
    if (!keepDecision(prob, won - other, bar)[0]) continue;
    const hidden = silent.length + apart.length;
    if (hidden > 0 && !keepIfLostBroken(won, other, hidden, bar)[1]) {
      const better = word === "better";
      const parts = [...(silent.length > 0 ? [`${silent.length} that passed ${better ? "before got no result now" : "now had no result before"}`] : []),
        ...(apart.length > 0 ? [`${apart.length} that ${better ? "passed before and failed" : "failed before and passed"} now ${apart.length === 1 ? "is" : "are"} not the ` +
          "same question in both runs"] : [])];
      return out("cannot_conclude", `Cannot conclude: ${counts}, but ${parts.join(" and ")}, and counting ${hidden === 1 ? "it" : "them"} ` +
        "the other way undoes it.", prob, [...idsOf(moves.filter(flip)), ...silent, ...apart]);
    }
    if (word === "worse" && strict.length > 0) {
      return out("cannot_conclude", `Cannot conclude: ${counts}, but ${plural(strict.length, "broken case")} ${strict.length === 1 ? "is" : "are"} ` +
        `scored more strictly now (${settingsOf(strict)}), so this may be the scoring and not your edit.`, prob, undefined, strict);
    }
    return out(word, `${word === "better" ? "Better" : "Worse"}: ${counts}, more than chance explains (probability ` +
      `${fmt(prob, ".3f")}, ${bar} needed). How much two runs of the same app differ was not measured.`, prob);
  }
  if (fixed + broken === 0) {
    const same = `${n === 1 ? "the one compared case" : `all ${n} compared cases`} got the same result as before`;
    if (n === 0) return out("cannot_conclude", "Cannot conclude: no case has a pass or fail in both runs.");
    if (g.fixed.length + g.broken.length > 0) {
      return out("cannot_conclude", `Cannot conclude: of ${plural(n, "compared case")} none went between pass and fail.`);
    }
    // A case in one run alone that passes there says nothing got worse or better, so it is counted and does not hedge.
    const passes = (at: 0 | 1) => ({ verdicts }: Found): boolean => verdicts[at] === PASS;
    const [came, went] = [g.added.filter(passes(1)).length, g.gone.filter(passes(0)).length];
    const other = besides({ ...g, added: g.added.filter((f) => !passes(1)(f)), gone: g.gone.filter((f) => !passes(0)(f)) });
    if (other.loud.length + other.quiet.length === 0) {
      const text = [`No change: ${same}.`, ...(came > 0 ? [`${plural(came, "new case passes", "new cases pass")}.`] : []),
        ...(went > 0 ? [`${plural(went, "case that passed before is", "cases that passed before are")} not in this run.`] : [])].join(" ");
      return { verdict: "no_change", text, fixed, broken, n, p: null };
    }
    const { loud, quiet } = besides(g);
    const [first = "", ...others] = [...loud, ...quiet];
    const text = [`Cannot conclude: ${same}, but ${first[0]?.toLowerCase()}${first.slice(1)}`, ...others].join(" ");
    return { verdict: "cannot_conclude", text, fixed, broken, n, p: null };
  }
  const [won, other, up, down] = broken > fixed ? [broken, fixed, "broken", "fixed"] : [fixed, broken, "fixed", "broken"];
  const need = smallestKeeps(n, bar).find((keep) => keep.broken === other)?.fixed;
  const few = `${plural(n, "case")} ${n === 1 ? "is" : "are"} too few to show anything`;
  const why = need !== undefined ? `With ${other === 0 ? "none" : other} ${down} it takes ${need} ${up}.`
    : other === 0 ? `${few}: it takes at least ${fewestFixedClean(bar)} ${up} and none ${down}.` : `With ${other} ${down}, ${few}.`;
  return out("cannot_conclude", `Cannot conclude: ${counts}, which can be chance. ${why}`, posteriorProbImprovement(won, other));
}

const times = (k: JsonValue): string => (pyEq(k, 1) ? "once" : `${pyStr(k)} times`);

// -- output ---------------------------------------------------------------------------------------------------------

const ratio = ({ passed, n }: Tries): string => `${passed} of ${n}`;
const moved = ({ before, after }: Found): string => `${ratio(before)} -> ${ratio(after)}`;
const marks = (found: Found): string => (found.gating ? "" : ", not gating");

function answerLine(label: string, answer: Answer, show: boolean): string {
  const turn = answer.turn === null ? "" : ` (turn ${answer.turn})`;
  const where = answer.path === null ? "" : asData(answer.path, 1000);
  if (answer.text !== null) return `    ${label}${turn}: "${answer.text}"`;
  return `    ${label}${turn}: ${!show && answer.why === "withheld" ? where || "withheld" : `(${answer.why})${where ? ` ${where}` : ""}`}`;
}

function caseLines(title: string, list: Found[], show: boolean): string[] {
  if (list.length === 0) return [];
  const lines = ["", `${title} (${list.length}), tries passed before -> now:`];
  for (const found of list.slice(0, SHOWN)) {
    const why = [...(found.failed.length > 0 ? [`${title === "FIXED" ? "failed" : "fails"} ${found.failed.join(", ")}`] : []), ...found.notes];
    lines.push(`  ${asData(found.id)}: ${moved(found)}${why.length > 0 ? ` (${asData(why.join("; "), 500)})` : ""}`);
    if (found.answers !== null) lines.push(answerLine("before", found.answers[0], show), answerLine("now", found.answers[1], show));
  }
  if (list.length > SHOWN) lines.push(`  and ${list.length - SHOWN} more (--json lists all)`);
  return lines;
}

const named = <T>(list: T[], text: (x: T) => string): string => capped(list.map((x) => asData(text(x))), LISTED).join("; ");
const turned = ([a, b]: [JsonValue, JsonValue]): string => `${pyStr(a)} -> ${pyStr(b)}`;

function render(g: Groups, conclusion: Conclusion, before: Side, after: Side, newer: boolean, pii: boolean | null, warnings: string[]): string {
  const show = pii === false;
  const at = ({ id, k }: Side): string => `${id} (${isInt(k) && !isBool(k) ? `each case ${times(k)}` : "tries not recorded"})`;
  const lines = [conclusion.text, "", `  before: ${at(before)}`, `  now:    ${at(after)}`];
  if (newer) lines.push(`  note: the run called "before" is the newer of the two, so "fixed" means fixed in the older one`);
  const failing = g.unchanged.filter(({ verdicts }) => verdicts[1] === FAIL).length;
  lines.push("", `${g.fixed.length} fixed, ${g.broken.length} broken, ${g.unchanged.length} unchanged` +
    (g.unchanged.length > 0 ? ` (${g.unchanged.length - failing} passing, ${failing} failing)` : ""));
  lines.push(...caseLines("BROKEN", g.broken, show), ...caseLines("FIXED", g.fixed, show));
  if (!show && g.broken.length + g.fixed.length > 0) {
    lines.push("", `  answers are not shown, only where they are: ${pii === true ? "a run declares data.may_contain_pii: true"
      : PII_HINT.replace("the app's error text", "them here, in runs made after that")}`);
  }
  const rest: string[] = [];
  const list = <T>(items: T[], label: string, text: (x: T) => string): void => {
    if (items.length > 0) rest.push(`  ${items.length} ${label}: ${named(items, text)}`);
  };
  const extra = (f: Found): string => `${f.notes.map((note) => `; ${note}`).join("")}${marks(f)}`;
  list(g.flaky, "failing in both runs, but not in the same tries or checks, which can be chance", (f) => `${f.id} (${moved(f)}${extra(f)})`);
  list(g.rescored, "with the same result but scored another way now, so not counted as unchanged", (f) => `${f.id} (${turned(f.verdicts)}${extra(f)})`);
  const some = (f: Found): string => (scored(f.verdicts[0]) || f.before.n === 0 ? "" : `, but ${ratio(f.before)} tries passed before`);
  list(g.lost, "with a result before and none now", (f) => `${f.id} (${turned(f.verdicts)}${some(f)}${marks(f)})`);
  list(g.gained, "with a result now and none before", (f) => `${f.id} (${turned(f.verdicts)}${some(f)}${marks(f)})`);
  list(g.neither, "with no result in either run", (f) => `${f.id} (${turned(f.verdicts)}${marks(f)})`);
  list(g.notCompared, "not the same question in both runs, so not compared", ([id, verdicts, why]) => `${id} (${turned(verdicts)}; ${why})`);
  list(g.added, "only in the run now", (f) => `${f.id} (${pyStr(f.verdicts[1])}${marks(f)})`);
  list(g.gone, "only in the run before", (f) => `${f.id} (${pyStr(f.verdicts[0])}${marks(f)})`);
  if (g.sealed > 0) rest.push(`  ${g.sealed} sealed in the holdout since, so left out and not named`);
  const moved_ = g.canaries.filter(([, [a, b]]) => !pyEq(a, b));
  if (g.canaries.length > 0) {
    rest.push(`  ${plural(g.canaries.length, "canary", "canaries")}, which check evalup and not your app` +
      (moved_.length > 0 ? `: ${named(moved_, ([id, verdicts]) => `${id} (${turned(verdicts)})`)}` : ""));
  }
  if (rest.length > 0) lines.push("", "Other cases:", ...rest);
  lines.push(...warnings.map((w) => `  note: ${w}`));
  return lines.join("\n");
}

function asJson(g: Groups, conclusion: Conclusion, before: Side, after: Side, newer: boolean, warnings: string[]): Obj {
  const run = (s: Side): Obj => obj([["run_id", s.id], ["mode", get(s.results, "mode")], ["k", s.k],
    ["dataset_version", get(s.results, "dataset_version")]]);
  const answer = (a: Answer): Obj => obj([["text", a.text], ["not_shown", a.why], ["path", a.path], ["turn", a.turn]]);
  const row = (f: Found): Obj => obj([["case_id", f.id], ["gating", f.gating],
    ["before", obj([["verdict", f.verdicts[0]], ["passed", f.before.passed], ["tries", f.before.n]])],
    ["now", obj([["verdict", f.verdicts[1]], ["passed", f.after.passed], ["tries", f.after.n]])],
    ["failed", f.failed], ["new_checks", f.newChecks], ["notes", f.notes],
    ...(f.answers === null ? [] : [["answers", obj([["before", answer(f.answers[0])], ["now", answer(f.answers[1])]])]] as [string, unknown][])]);
  const pair = (id: string, [a, b]: [JsonValue, JsonValue], why?: string): Obj =>
    obj([["case_id", id], ["before", a], ["now", b], ...(why === undefined ? [] : [["why", why]] as [string, unknown][])]);
  const { fresh, changed } = failingAlone(g);
  return obj([
    ["conclusion", obj([["verdict", conclusion.verdict], ["text", conclusion.text], ["compared", conclusion.n],
      ["failing_not_compared", fresh + changed], ["passed_before_no_result_now", lostPasses(g).length],
      ["fail_to_pass", conclusion.fixed], ["pass_to_fail", conclusion.broken],
      ["probability", conclusion.p === null ? null : roundF(conclusion.p, 3)], ["threshold", DEFAULT_BAYES_THRESHOLD],
      ["noise_measured", false]])],
    ["before", run(before)], ["now", run(after)], ["before_is_newer", newer],
    ["fixed", g.fixed.map(row)], ["broken", g.broken.map(row)], ["unchanged", g.unchanged.map(({ id }) => id)],
    ["scored_more_strictly", g.rescored.map(row)], ["flaky_no_clear_change", g.flaky.map(row)],
    ["lost_result", g.lost.map(row)], ["gained_result", g.gained.map(row)], ["no_result_in_either", g.neither.map(row)],
    ["not_compared", g.notCompared.map(([id, verdicts, why]) => pair(id, verdicts, why))],
    ["only_now", g.added.map(row)], ["only_before", g.gone.map(row)],
    ["canaries", g.canaries.map(([id, verdicts]) => pair(id, verdicts))], ["sealed_since", g.sealed], ["warnings", warnings],
  ]);
}

export function main(argv: string[]): number {
  const end = argv.includes("--") ? argv.indexOf("--") : argv.length;
  const ap = new (class extends ArgumentParser {
    override errorExit(message: string): ArgparseExit {
      // The words that can be paths, whether or not the line parses, and the run pinned beside the first. With none, every
      // word: nothing says what is sealed, so the error must not repeat what was typed.
      const paths = argv.filter((word, i) => i > end || (i < end && this.isPositional(word)));
      const typed = paths.length === 0 ? argv : [...paths, pointerBeside(paths[0] as string)];
      return super.errorExit(speaker(typed).show(message, "the arguments are not RUN [BEFORE] [--json]"));
    }
  })({
    description:
      "Did my edit help? Compares two finished runs case by case: " +
      "fixed, broken and unchanged, both answers side by side, and " +
      "whether the two runs are enough to conclude anything. Reads " +
      "only; exit 0 whatever it finds, 2 when the two cannot be " +
      "compared. To pass or fail a build, use evalup gate.",
  });
  addVersionFlag(ap);
  ap.addArgument("run", { metavar: "RUN", help: "the run to ask about, made after the edit (reports/<run-id>)" });
  ap.addArgument("before", {
    metavar: "[BEFORE]",
    nargs: "?",
    help: "the run from before the edit: a run directory or a baseline.json (default: the baseline.json beside RUN, the pinned run)",
  });
  ap.addArgument("--json", { action: "store_true", help: "print everything as JSON, each list in full" });
  // --json goes first: the parser settles the optional BEFORE at the flag after RUN, so `RUN --json BEFORE` would be refused.
  const isJson = (word: string, i: number): boolean => i < end && word === "--json";
  const a = ap.parseArgs([...argv.filter(isJson), ...argv.filter((word, i) => !isJson(word, i))]);
  const runDir = a["run"] as string;
  const { known, show, refuse } = speaker([runDir, (a["before"] as string | null) ?? pointerBeside(runDir)]);
  try {
    const { results, id } = readRun(runDir, refuse);
    const beforePath = (a["before"] as string | null) ?? pinned(runDir, id, refuse);
    const neither = "not a run directory or a baseline.json pointer";
    if (osPath.isfile(beforePath)) readObject(beforePath, refuse);
    else if (!osPath.isdir(beforePath)) refuse(`bad input: ${beforePath}: ${neither}`, `bad input: BEFORE: ${neither}`);
    const beforeDir = resolveBaseline(beforePath, refuse);
    checkCases("RUN", runDir, results, known, refuse);
    const beforeResults = osPath.join(beforeDir, "results.json");
    if (!osPath.isfile(beforeResults)) refuse(`bad input: ${beforePath}: ${beforeDir} holds no results.json`, "bad input: BEFORE holds no results.json");
    const theirs = readObject(beforeResults, refuse);
    checkCases("BEFORE", beforeDir, theirs, known, refuse);
    const problems = verifyReasons(runDir, known);
    if (problems.length > 0) refuse(`bad input: ${pyRepr(id)}: ${problems.join("; ")}`);
    const baseline = loadBaselines([beforePath], results, true, runDir, refuse);
    const after = side(runDir, results, id);
    const before = side(beforeDir, theirs, baseline.runs[0] as string);

    const recorded = [before.dir, after.dir].map(piiRecorded);
    const pii = recorded.every((x) => x === false) ? false : recorded.includes(true) ? true : null;
    const g = compareCases(before, after, baseline, pii === false, known, refuse);
    const conclusion = conclude(g, before, after);
    if (conclusion.n + g.broken.length + g.fixed.length === 0) {
      const why = [[g.notCompared.length, "not the same question in both"], [g.added.length, "only in this run"], [g.gone.length, "only in the run before"],
        [g.lost.length + g.gained.length + g.neither.length, "without a pass or fail in one of them"], [g.sealed, "sealed since"],
        [g.canaries.length, "canaries"]].filter(([n]) => n !== 0).map(([n, text]) => `${n} ${text}`);
      const { fresh, changed } = failingAlone(g);
      if (fresh + changed > 0) why.push(`${fresh + changed} of them failing now`);
      refuse(`bad input: nothing to compare: no case has a pass or fail in both ${before.id} and ${after.id}` +
        (why.length > 0 ? ` (${why.join(", ")})` : ""));
    }
    const stamp = (run: Side): string => RUN_ID_RE.fullmatch(run.id)?.group(2) ?? "";
    const newer = compareCodePoints(stamp(before), stamp(after)) > 0;
    const warnings = baseline.warnings.map((text) => show(text, "the two runs may not have been scored alike"));
    if (g.unsure > 0) {
      warnings.push(`cannot tell whether ${plural(g.unsure, "compared case")} ${g.unsure === 1 ? "was" : "were"} edited between the ` +
        "runs: one was made by an evalup that did not record it");
    }
    printStdout(a["json"] ? dumps(asJson(g, conclusion, before, after, newer, warnings), { indent: 2, ensureAscii: false })
      : render(g, conclusion, before, after, newer, pii, warnings));
    return 0;
  } catch (e) {
    // A record of a shape no runner writes: said, never a stack trace.
    return refuse(`bad input: a file in one of the two runs is not what evalup writes: ${asData(e instanceof Error ? e.message : String(e))}`);
  }
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
