// evalup compare RUN [BEFORE]: did the edit help? (#317)
//
// Which cases are fixed, broken or the same between two finished runs, with both answers, and one sentence on whether
// that says anything. It reads, and writes nothing. It decides nothing either: exit 0 whenever a comparison was made.
//
// Nothing here is a second rule. gate.ts loads, verifies and refuses the run before, says which cases are still the same
// question (#372) and what a failing case is beside its trials there, so a case `gate RUN --baseline BEFORE` calls a
// regression is broken here, and so is one that failed before and now fails a check it never failed; fixed is the first
// rule read the other way. stats.ts's keep rule decides the sentence, in both directions, over the cases that went between
// pass and fail. Canaries are out of both, where comparison.json counts them. Whatever else closes that gate is on the
// first line too, and then the line is never "No change".
//
// A case sealed in the holdout since either run is counted and never named: not in the text, the JSON, an error, a path
// or an answer.
import { readFileSync, readdirSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import { RUN_ID_RE, addVersionFlag, die, isMain, loadJson, loadText, osPath, printStdout, runManifest, unsafeCaseId } from "./_common.ts";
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

/** exit 2 in gate's words, without its flag's name, and never with the id of a case sealed since. */
function refuser(known: () => ReadonlySet<string>): (message: string) => never {
  return (message) => {
    const text = message.replace("is the run being gated, or was passed twice", "is the run asked about: pass two different runs")
      .replaceAll("--baseline ", "").replaceAll("run being gated", "run asked about");
    if (namesSealed(text, known())) {
      die("bad input: the two runs cannot be compared, and the reason names a case sealed in the holdout since, so it is " +
        "not shown here");
    }
    return die(text);
  };
}

/** The run asked about, or exit 2. Checked as gate checks a baseline: a run that did not finish clean is not quotable. */
function readRun(path: string, refuse: (message: string) => never): { results: Dict; id: string } {
  if (!osPath.isdir(path)) refuse(`bad input: ${path}: not a run directory (a run is reports/<run-id>)`);
  const resultsPath = osPath.join(path, "results.json");
  if (!osPath.isfile(resultsPath)) {
    refuse(`bad input: ${path}: holds no results.json, so it is not a run directory (reports/<run-id>), or its run never ` +
      "started");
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
      "is not quotable, so it is not compared (`evalup wait-run` says whether one still going or cut off can be resumed)");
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

/** A case file that parses and is no object is --verify's internal error, which says nothing to a reader (#317). */
function checkCaseFiles(dir: string, results: Dict, refuse: (message: string) => never): void {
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
  }
}

/** The newest run beside `dir`: what its manifest lists as sealed is what the suite holds back now. */
function newestBeside(dir: string): string | null {
  const parent = osPath.dirname(osPath.abspath(dir));
  let best: [string, string] | null = null;
  let names: string[] = [];
  try {
    names = readdirSync(parent);
  } catch {
    return null;
  }
  for (const name of names) {
    const stamp = RUN_ID_RE.fullmatch(name)?.group(2);
    if (stamp && (best === null || compareCodePoints(stamp, best[0]) > 0)) best = [stamp, name];
  }
  return best === null ? null : osPath.join(parent, best[1]);
}

/** A JSON object, or exit 2. gate's loaders say the same without `bad input:`, so what they read is read here first. */
function readObject(path: string, refuse: (message: string) => never): Dict {
  const doc = loadJson(path, refuse);
  if (!isDict(doc)) refuse(`bad input: ${path}: not a JSON object`);
  return doc;
}

/** The run before when none is named: the pinned one beside RUN. */
function pinned(runDir: string, id: string, refuse: (message: string) => never): string {
  const reports = osPath.dirname(osPath.abspath(runDir));
  const pointer = osPath.join(reports, "baseline.json");
  const pass = "pass the run from before your edit: evalup compare RUN BEFORE";
  if (!osPath.isfile(pointer)) refuse(`bad input: no run to compare ${id} with: ${reports} has no baseline.json (no run is pinned). So ${pass}`);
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
function doubt(a: Tries, b: Tries, worse: { p: number; worse: boolean }): string[] {
  const mixed = [a, b].some(({ passed, n }) => passed > 0 && passed < n);
  if (worse.worse) return mixed ? [`flaky, but more than chance explains, p = ${fmt(float(worse.p), ".4f")}`] : [];
  if (mixed) return ["flaky, so this may be chance"];
  return Math.min(a.n, b.n) === 1 ? ["one try, so this may be chance"] : [];
}

interface Groups {
  broken: Found[];
  fixed: Found[];
  /** Failing before and after, with another share of tries passing that chance explains. */
  flaky: Found[];
  unchanged: Found[];
  /** A pass or fail before, in some try at least, and none now; the other way round; and in neither. */
  lost: Found[];
  gained: Found[];
  neither: Found[];
  notCompared: [id: string, verdicts: [JsonValue, JsonValue], why: string][];
  added: Found[];
  gone: Found[];
  canaries: [id: string, verdicts: [JsonValue, JsonValue]][];
  sealed: number;
  /** Of those, the ones this run holds: gate reads them, so the sentence says they are left out, whatever they show. */
  sealedHere: number;
  /** Cases that passed every try with a result before and have no result now, edited ones too. */
  lostPasses: number;
  /** This run has gating cases, and none of them was compared. */
  noGating: boolean;
  /** Compared cases whose manifests cannot say whether they were edited. */
  unsure: number;
}

export function compareCases(before: Side, after: Side, baseline: ReturnType<typeof loadBaselines>, show: boolean,
  known: ReadonlySet<string>): Groups {
  const out: Groups = { broken: [], fixed: [], flaky: [], unchanged: [], lost: [], gained: [], neither: [],
    notCompared: [], added: [], gone: [], canaries: [], sealed: 0, sealedHere: 0, lostPasses: 0, noGating: false, unsure: 0 };
  const isSealed = (id: string): boolean => known.has(sealedIdHash(id));
  // As the run asked about has it: a canary that is an ordinary case now gates there.
  const canary = (id: string): boolean =>
    truthy(get(caseVerdict((after.rows.has(id) ? after : before).dir, id) ?? new PyDict<JsonValue>(), "canary"));
  const trialsOf = (run: Side, row: Dict | undefined): Trial[] => (row === undefined ? [] : caseTrials(caseRepeats(run.dir, row)));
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
      if (after.rows.has(id)) out.sealedHere += 1;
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
    if (!scored(verdicts[1]) && found.before.n > 0 && found.before.passed === found.before.n) out.lostPasses += 1;
    const layers = [...layersOfRow(now), ...layersOfRow(was)];
    const why = whyApart(id, layers);
    if (why !== null) {
      out.notCompared.push([id, verdicts, why]);
      continue;
    }
    if (apart === null) {
      const [a, b] = [before.hashes.get(id), after.hashes.get(id)];
      if (!(a?.content && b?.content) && !(a?.whole && a.whole === b?.whole)) out.unsure += 1;
    }
    const [b, a] = [found.before, found.after];
    if (!scored(verdicts[1])) {
      (scored(verdicts[0]) || b.n > 0 ? out.lost : out.neither).push(found);
    } else if (verdicts[1] === FAIL) {
      const failing = failedIn(trials, now);
      const { group, fresh } = failingGroup(then, trials, failing);
      const worse = fisherWorse(b.passed, b.n, a.passed, a.n);
      const better = fisherWorse(a.passed, a.n, b.passed, b.n);
      found.failed = sortedStrs(failing);
      if (group === "reliable" || group === "flaky_worse" || group === "new_layer") {
        found.notes = doubt(b, a, worse);
        if (group === "new_layer") {
          found.newChecks = fresh;
          const on = trials.filter(([, failedNow]) => fresh.some((layer) => failedNow.has(layer))).length;
          found.notes.unshift(`failed before too, now on a new check: ${fresh.join(", ")}${on > 0 ? `, in ${on} of ${trials.length}` : ""}`);
        }
        if (!scored(verdicts[0])) found.notes.push(`no result before (${pyStr(verdicts[0])}), from the tries that had one`);
        // Named from the other side, so "switched off" is how the run before had it.
        found.strict = settingsOn(stricter, layers).map((name) => (name.endsWith(" switched off") ? `${name} in the run before` : name));
        if (found.strict.length > 0) found.notes.push(`scored more strictly now: ${found.strict.join(", ")}`);
        out.broken.push(found);
      } else if (group === "unknown") out.gained.push(found);
      else if (better.worse) {
        found.notes = doubt(b, a, better);
        out.fixed.push(found);
      } else if (a.passed * b.n === b.passed * a.n) out.unchanged.push(found);
      else out.flaky.push(found);
    } else if (verdicts[0] === FAIL) {
      found.failed = sortedStrs(failedIn(then, was));
      found.notes = doubt(b, a, fisherWorse(a.passed, a.n, b.passed, b.n));
      out.fixed.push(found);
    } else if (verdicts[0] === PASS) out.unchanged.push(found);
    else out.gained.push(found);
  }
  const both = [...out.broken, ...out.fixed, ...out.flaky, ...out.unchanged, ...out.gained];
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
  return [...g.broken, ...g.fixed, ...g.flaky, ...g.unchanged].filter(({ verdicts }) => verdicts.every(scored));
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
function planLike(like: Side): string {
  const [mode, k] = pyEq(like.k, 1) && get(like.results, "mode") === "smoke" ? ["smoke", ""] : ["regression", ` --k ${pyStr(like.k)}`];
  return `/evalup:run --${mode}${k} (or evalup make-plan --mode ${mode}${k})`;
}

const flip = ({ verdicts: [a, b] }: Found): boolean => a !== b && scored(a) && scored(b);

/** The cases that fail now and were not compared: with no result before, and as another question. */
function failingAlone(g: Groups): { fresh: number; changed: number } {
  return { fresh: [...g.gained, ...g.added].filter(({ verdicts }) => verdicts[1] === FAIL).length,
    changed: g.notCompared.filter(([, verdicts]) => verdicts[1] === FAIL).length };
}

/** What the flips between pass and fail leave out, a sentence each: the first line is all some readers read. `loud` may
 * be a break, and holds all that closes `gate --baseline` without a flip, so no line with one says "No change". */
function besides(g: Groups, said: { lists?: boolean; lost?: boolean } = {}): { loud: string[]; quiet: string[] } {
  const loud: string[] = [];
  const quiet: string[] = [];
  const say = (to: string[], n: number, one: string, many: string): void => {
    if (n > 0) to.push(`${n} ${n === 1 ? one : many}.`);
  };
  if (!said.lists) {
    const broken = g.broken.filter((f) => !flip(f));
    const again = broken.filter(({ newChecks }) => newChecks.length > 0).length;
    const more = (list: Found[]): string => (list.some(flip) ? "more " : "");
    say(loud, again, `${more(g.broken)}is broken: it failed before too, and now fails a check it did not fail before`,
      `${more(g.broken)}are broken: they failed before too, and now fail a check they did not fail before`);
    say(loud, broken.length - again, `${more(g.broken)}is broken: fewer of its tries pass than before`,
      `${more(g.broken)}are broken: fewer of their tries pass than before`);
    say(quiet, g.fixed.filter((f) => !flip(f)).length, `${more(g.fixed)}is fixed in part: more of its tries pass than before, not all`,
      `${more(g.fixed)}are fixed in part: more of their tries pass than before, not all`);
  }
  const { fresh, changed } = failingAlone(g);
  say(loud, fresh, "case fails now and has no earlier result to compare", "cases fail now and have no earlier result to compare");
  say(loud, changed, "case fails now and is not the same question as before", "cases fail now and are not the same question as before");
  if (!said.lost) say(loud, g.lostPasses, "that passed before got no result now", "that passed before got no result now");
  say(loud, g.sealedHere, "case sealed in the holdout since is left out", "cases sealed in the holdout since are left out");
  if (g.noGating) loud.push("None of the cases compared is a gating case.");
  if (g.notCompared.length > 0) {
    quiet.push(`Left out: ${plural(g.notCompared.length, "case")} that ${g.notCompared.length === 1 ? "is" : "are"} not the same question in both runs.`);
  }
  return { loud, quiet };
}

/** The one sentence. stats' rule on the two runs' verdicts, in both directions: a case that lost its result counts as
 * broken against "better", and one that gained it as fixed against "worse". */
export function conclude(g: Groups, before: Side, after: Side): Conclusion {
  const pairs = paired(g);
  const fixed = pairs.filter(({ verdicts }) => verdicts[0] === FAIL && verdicts[1] === PASS).length;
  const broken = pairs.filter(({ verdicts }) => verdicts[0] === PASS && verdicts[1] === FAIL).length;
  const n = pairs.length;
  const out = (verdict: Conclusion["verdict"], text: string, p: number | null = null, said: Parameters<typeof besides>[1] = {}): Conclusion => {
    const { loud, quiet } = besides(g, said);
    return { verdict, text: [text, ...loud, ...quiet].join(" "), fixed, broken, n, p };
  };
  const known = [before.k, after.k].every((k) => isInt(k) && !isBool(k));
  if (!known || !pyEq(before.k, after.k)) {
    const moreBefore = known && Number(before.k) > Number(after.k);
    const lists = g.fixed.length + g.broken.length === 0 ? "" : ` Listed below: ${g.fixed.length} fixed, ${g.broken.length} broken.`;
    return out("cannot_conclude", known
      ? `Cannot conclude: this run tried each case ${times(after.k)}, the run before ${times(before.k)}, and more tries find more ` +
        `failures.${lists} ` + (moreBefore ? `Run the app again with ${planLike(before)}, then compare that run.`
        : `Compare with a run of the app from before the edit made with ${planLike(after)}.`)
      : `Cannot conclude: a manifest.yaml does not say how many times its run tried each case.${lists}`, null, { lists: true });
  }
  const bar = DEFAULT_BAYES_THRESHOLD;
  // The lists also hold a case that only passes more or fewer of its tries, had a result in some tries alone, or fails
  // another check now.
  const counts = g.fixed.length === fixed && g.broken.length === broken ? `${fixed} fixed and ${broken} broken of ${plural(n, "compared case")}`
    : `${plural(fixed, "case")} went from fail to pass and ${broken} from pass to fail, of ${n} compared`;
  // As stats counts them: by the case's verdict.
  const lost = g.lost.filter(({ verdicts }) => verdicts[0] === PASS).length;
  const gained = g.gained.filter(({ verdicts }) => verdicts[1] === PASS).length;
  const strict = g.broken.filter((f) => flip(f) && f.strict.length > 0);
  for (const [won, other, hidden, word] of [[fixed, broken, lost, "better"], [broken, fixed, gained, "worse"]] as const) {
    const prob = posteriorProbImprovement(won, other);
    if (!keepDecision(prob, won - other, bar)[0]) continue;
    if (hidden > 0 && !keepIfLostBroken(won, other, hidden, bar)[1]) {
      return out("cannot_conclude", `Cannot conclude: ${counts}, but ${hidden} that passed ${word === "better" ? "before got no result now"
        : "now had no result before"}, and counting ${hidden === 1 ? "it" : "them"} the other way undoes it.`, prob,
      { lost: word === "better" && hidden === g.lostPasses });
    }
    if (word === "worse" && strict.length > 0) {
      return out("cannot_conclude", `Cannot conclude: ${counts}, but ${plural(strict.length, "broken case")} ${strict.length === 1 ? "is" : "are"} ` +
        `scored more strictly now (${[...new Set(strict.flatMap((f) => f.strict))].join(", ")}), so this may be the scoring and not your edit.`, prob);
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
    const { loud: [first, ...loud], quiet } = besides(g);
    if (first === undefined) return out("no_change", `No change: ${same}.`);
    const text = [`Cannot conclude: ${same}, but ${first[0]?.toLowerCase()}${first.slice(1)}`, ...loud, ...quiet].join(" ");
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
  list(g.flaky, "failing in both runs, passing a different number of tries, which can be chance", (f) => `${f.id} (${moved(f)}${marks(f)})`);
  list(g.lost, "with a result before and none now", (f) => `${f.id} (${turned(f.verdicts)}` +
    `${scored(f.verdicts[0]) ? "" : `, but ${ratio(f.before)} tries passed before`}${marks(f)})`);
  list(g.gained, "with a result now and none before", (f) => `${f.id} (${turned(f.verdicts)}${marks(f)})`);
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
      ["failing_not_compared", fresh + changed], ["passed_before_no_result_now", g.lostPasses],
      ["fail_to_pass", conclusion.fixed], ["pass_to_fail", conclusion.broken],
      ["probability", conclusion.p === null ? null : roundF(conclusion.p, 3)], ["threshold", DEFAULT_BAYES_THRESHOLD],
      ["noise_measured", false]])],
    ["before", run(before)], ["now", run(after)], ["before_is_newer", newer],
    ["fixed", g.fixed.map(row)], ["broken", g.broken.map(row)], ["unchanged", g.unchanged.map(({ id }) => id)],
    ["flaky_no_clear_change", g.flaky.map(row)],
    ["lost_result", g.lost.map(row)], ["gained_result", g.gained.map(row)], ["no_result_in_either", g.neither.map(row)],
    ["not_compared", g.notCompared.map(([id, verdicts, why]) => pair(id, verdicts, why))],
    ["only_now", g.added.map(row)], ["only_before", g.gone.map(row)],
    ["canaries", g.canaries.map(([id, verdicts]) => pair(id, verdicts))], ["sealed_since", g.sealed], ["warnings", warnings],
  ]);
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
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
  const a = ap.parseArgs(argv);
  const runDir = a["run"] as string;
  const known = new Set<string>();
  const learn = (dir: string | null): void => {
    for (const hash of sealedHashes(dir === null ? null : runManifest(dir))) known.add(hash);
  };
  const refuse = refuser(() => known);
  try {
    learn(runDir);
    learn(newestBeside(runDir));
    const { results, id } = readRun(runDir, refuse);
    const beforePath = (a["before"] as string | null) ?? pinned(runDir, id, refuse);
    if (osPath.isfile(beforePath)) readObject(beforePath, refuse);
    const beforeDir = resolveBaseline(beforePath, refuse);
    learn(beforeDir);
    learn(newestBeside(beforeDir));
    checkCaseFiles(runDir, results, refuse);
    const beforeResults = osPath.join(beforeDir, "results.json");
    if (osPath.isfile(beforeResults)) checkCaseFiles(beforeDir, readObject(beforeResults, refuse), refuse);
    const problems = verifyReasons(runDir, known);
    if (problems.length > 0) refuse(`bad input: ${pyRepr(id)}: ${problems.join("; ")}`);
    const baseline = loadBaselines([beforePath], results, true, runDir, refuse);
    const after = side(runDir, results, id);
    const theirs = readObject(beforeResults, refuse);
    const before = side(beforeDir, theirs, baseline.runs[0] as string);

    const recorded = [before.dir, after.dir].map(piiRecorded);
    const pii = recorded.every((x) => x === false) ? false : recorded.includes(true) ? true : null;
    const g = compareCases(before, after, baseline, pii === false, known);
    const conclusion = conclude(g, before, after);
    if (conclusion.n + g.broken.length === 0) {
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
    const warnings = [...baseline.warnings];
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
