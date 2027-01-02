// optimize_plan: the numbers one optimize iteration turns on, and its next step (#318). The skill gave them as formulas
// for the model to work out, and two of the letters meant two things: H was the sealed cases in the power check and the
// holdout run's app calls in the estimate, so a holdout of 12 cases that must refuse read as 36 and passed.
//
// It reads, and starts two CLIs that only read (`validate-cases`, and `run-cases --dry-run` per plan given): it writes
// nothing, spends no look and sends the app no case. The rules stay where they are: the keep rule in stats.ts, a run's
// calls and dollars in run_cases.ts, the case counts in validate_cases.ts, what can resume in wait_run.ts.
import { readdirSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import { BadJSON, NEW_PAIR, REPIN_HINT, SCORING_VERSION, addVersionFlag, cannotResume, die, isMain, loadObject, loadText,
  loadsStrict, osPath, printStdout, readManifest, requireRange, scoringAge, scriptArgv,
  spawnEnv, unsafeCaseId } from "./_common.ts";
import { type JsonValue, type PyDict, type PyKey, PyValueError, dumps, get, isDict, isInt, pyDict,
  pyEq } from "./_pyjson.ts";
import { type PyFloat, float, roundF, toNumber } from "./_pynum.ts";
import { compareCodePoints, decodeTextFile, pyRepr, pyStr, readText } from "./_pystr.ts";
import { loadYaml } from "./_yaml11.ts";
import { counted, readRun } from "./cluster_failures.ts";
import { LOOKS_PER_SEAL, type SealedCase, freshNeeded, howToRenew, readLedger, sameSeal, sealLooks, sealOfRun,
  sealedCases, newForReused, whyReused } from "./_seal.ts";
import { convert, suiteCases } from "./prelook_fix.ts";
import { NAME as SEAL_RECORD, readRecord, sameCases } from "./seal_record.ts";
import { DEFAULT_BAYES_THRESHOLD, holdoutPower, load, noHoldoutPower } from "./stats.ts";
import { resumeOf, runnerProcess } from "./wait_run.ts";

type Dict = PyDict<JsonValue>;

const PAIR = 2;
const DEFAULT_K = 3;
const ALPHA = 0.05; // stats' default

const DESCRIPTION = [
  "Print what one optimize iteration needs and what comes next (#318).",
  "",
  "  evalup optimize-plan <state>",
  "      The seal: looks spent, needed and left, a cut-off noise run that can",
  "      still finish, a finished run the seal record lacks, a candidate left",
  "      undecided. With <state>/work/suite.json (evalup convert-suite",
  "      --split-dir <state>/work), the suite's counts too.",
  "  evalup optimize-plan <state> --run reports/<run-id> --cluster <id>",
  "      Also the power check: can this holdout keep a fix for that cluster of",
  "      the run's clusters.json? If not, how many cases to generate and seal.",
  "  ... --training-plan F --holdout-plan F [--pin-plan F] [--cost-from F]",
  "      Also the iteration's app calls, waits and dollars, from a dry run of",
  "      each plan. --pin-plan is the plain regression run a keep is pinned",
  "      from; leave it out only when the training plan is that run.",
  "  ... --candidate <id>",
  "      Before that candidate's holdout look: the same checks for one look.",
  "",
  "`holdout_cases` is always a count of sealed cases and `app_calls` always a",
  "count of requests (cases x turns x k): neither stands in for the other.",
  "",
  "Prints one JSON object. `next` is {\"step\", \"do\", \"looks\", \"app_calls\",",
  "\"app_calls_max\", \"usd\", \"usd_max\"}: the first thing not yet settled, and",
  "what it costs (null: not known yet). `stop` true means the loop cannot go on",
  "until that is done. `warnings` are for the user.",
  "",
  "Reads only: no look is spent, no case is sent and nothing is written. A dry",
  "run makes the adapter's own health check, as `run-cases --dry-run` does.",
  "Exit 0 whatever the next step is, 2 on bad input ({\"error\": ...}).",
].join("\n");

const num = (v: unknown): number => (isInt(v) ? Number(v) : 0);
const plural = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;

/** The next step. Cost keys are filled only by the steps that have one. */
interface Next {
  step: string;
  do: string;
  stop?: boolean;
  looks?: number;
  cost?: Cost | null;
}

interface Cost {
  calls: number;
  callsMax: number;
  usd: number | null;
  usdMax: number | null;
  seconds: number | null;
}

/** datasets/dataset.yaml's dataset_version, else 1, as make-plan has it. */
function datasetVersion(state: string): JsonValue {
  const path = osPath.join(state, "datasets", "dataset.yaml");
  if (!osPath.isfile(path)) return 1;
  let doc: unknown;
  try {
    doc = loadYaml(readText(path));
  } catch (e) {
    die(`bad input: ${path} cannot be read (${(e as Error).message}); fix it, then run this again`);
  }
  const version = isDict(doc) ? get(doc as Dict, "dataset_version") : null;
  if (version === null) return 1;
  if (!isInt(version)) die(`bad input: ${path}: dataset_version is ${pyRepr(version)}, not an integer`);
  return version;
}

/** The sealed cases: the suite's as it is now, else as last converted, else null (then dataset_version tells seals apart). */
function sealNow(state: string, suitePath: string): SealedCase[] | null {
  const doc = osPath.isfile(osPath.join(state, "adapter.yaml")) ? suiteCases(convert(state))
    : osPath.isfile(suitePath) ? loadsStrict(loadText(suitePath) as string) : null;
  const cases = isDict(doc) ? get(doc, "cases") : doc;
  const sealed = Array.isArray(cases) ? sealedCases(cases) : [];
  return sealed.length > 0 ? sealed : null;
}

interface Candidate {
  id: string;
  /** It has an outcome.md. */
  decided: boolean;
  /** When its edit went in and came out again, as `candidate diff` and `revert` recorded it. */
  diffed: string | null;
  reverted: string | null;
  /** holdout-gate.json's `keep`, or null when it has not been gated. */
  gate: JsonValue;
}

function readCandidates(state: string): Candidate[] {
  const dir = osPath.join(state, "candidates");
  const out: Candidate[] = [];
  for (const id of osPath.isdir(dir) ? readdirSync(dir).sort(compareCodePoints) : []) {
    const at = (name: string): string => osPath.join(dir, id, name);
    if (!osPath.isfile(at("before.json"))) continue;
    const decided = osPath.isfile(at("outcome.md"));
    let doc: JsonValue = null;
    try {
      doc = loadsStrict(loadText(at("before.json")) as string);
    } catch (e) {
      if (!(e instanceof BadJSON)) throw e;
    }
    if (!isDict(doc)) {
      if (decided) continue;
      die(`bad input: ${at("before.json")} is not a candidate record, so nothing says whether that candidate's edit is still in the app`);
    }
    const time = (key: string): string | null => {
      const v = get(doc, key);
      return typeof v === "string" ? v : null;
    };
    out.push({ id, decided, diffed: time("diffed_at"), reverted: time("reverted_at"),
      gate: osPath.isfile(at("holdout-gate.json")) ? get(loadObject(at("holdout-gate.json")), "keep") : null });
  }
  return out;
}

/** The candidate whose edit was the last one in the app at `when`, or null. A kept one's stays in. */
function editAt(candidates: readonly Candidate[], when: string | null): Candidate | null {
  if (when === null) return null;
  let last: Candidate | null = null;
  for (const c of candidates) {
    if (c.diffed === null || c.diffed > when || (c.reverted !== null && c.reverted <= when)) continue;
    if (last === null || c.diffed > (last.diffed as string)) last = c;
  }
  return last;
}

/** What is left for a candidate whose holdout gate said keep. The owner is asked before the keep is recorded, so a
 * recorded one was answered. */
function afterPass(c: Candidate, kept: string | null): string {
  if (c.reverted !== null) return "its holdout gate said keep, and its edit was reverted since: write its outcome.md (step 5)";
  if (c.id === kept) return "its keep is recorded, so do not ask the owner again: finish its pin and outcome.md (step 5)";
  return "its holdout gate said keep, and no keep is recorded: show the owner the diff and the evidence, and ask before " +
    "anything is recorded or pinned (step 5). Never revert it as unproven";
}

interface Seal {
  /** The seal record, when it is this seal's: these sealed cases, this scoring version, every run it names still here. */
  record: Dict | null;
  /** The candidate whose holdout run is the champion: its keep is recorded. */
  kept: string | null;
  k: number | null;
  noise: string[];
  spent: number;
  needed: number;
  /** New sealed cases that would give a seal looks for a pair and a candidate, and is it short of them now? */
  renew: number;
  short: boolean;
  out: Dict;
  warnings: string[];
  next: Next | null;
}

/** A run's results.json status, or null when there is none to read. */
function runStatus(dir: string): JsonValue {
  const text = loadText(osPath.join(dir, "results.json"), () => undefined);
  try {
    const doc = text === null ? null : loadsStrict(text);
    const summary = isDict(doc) ? get(doc, "summary") : null;
    return isDict(summary) ? get(summary, "status") : null;
  } catch (e) {
    if (e instanceof BadJSON) return null;
    throw e;
  }
}

/** The looks: spent, needed for this iteration, and what a run the ledger names and the record lacks still gives. */
function readSeal(state: string, ledger: string, all: readonly Candidate[], candidate: string | null,
  ignored: readonly string[], cases: SealedCase[] | null): Seal {
  const reports = osPath.join(state, "reports");
  const path = osPath.join(reports, SEAL_RECORD);
  const version = datasetVersion(state);
  const found = readRecord(path);
  const spending = cases === null ? null : sealLooks(state, ledger, cases);
  const listed = readLedger(ledger);
  const spent = spending?.spent ?? listed.lines;
  const forFresh = spending === null ? 0 : freshNeeded(spending.fresh, spending.total);
  const renew = spending?.reused === true ? newForReused(spending, PAIR + 1).add : forFresh; // new cases void the pair
  // Each run, with its look's time (a resume adds no line, so it is when the run began).
  const looks = new Map<string, string | null>([...listed.runs].map(([id, run]) => [id, run.date]));
  for (const id of spending?.unlisted ?? []) looks.set(id, null);
  const warnings: string[] = [];
  let record: Dict | null = null;
  if (found !== null) {
    const age = scoringAge(found);
    const named = [...(get(found, "noise_runs") as JsonValue[]), ...(get(found, "candidate_runs") as JsonValue[]),
      get(found, "champion_run")];
    const missing = named.filter((id) => typeof id !== "string" || !osPath.isdir(osPath.join(reports, id)));
    if (age === "newer") {
      return { record: null, kept: null, k: null, noise: [], spent, needed: 0, renew, short: false, warnings, out: pyDict<JsonValue>({ looks_spent: spent }),
        next: { step: "update-evalup", stop: true,
          do: `${path} is at scoring_version ${pyStr(get(found, "scoring_version"))}, from a newer evalup than this one ` +
            `(${SCORING_VERSION}): update evalup first` } };
    }
    if (age === "older") {
      warnings.push(`${path} is at scoring_version ${pyStr(get(found, "scoring_version"))} and this evalup scores at ` +
        `${SCORING_VERSION}: its noise pair and champion run are void, and the looks spent stay spent`);
    } else if (!sameCases(found, reports, cases ?? [], version)) {
      warnings.push(`${path} is of ` + (cases === null
        ? `dataset_version ${pyStr(get(found, "dataset_version"))} and the dataset is at ${pyStr(version)}` : "other sealed cases") +
        ": it is another seal's, so this seal has no noise pair yet");
    } else if (missing.length > 0) {
      warnings.push(`${path} names ${missing.map((id) => pyRepr(id)).join(", ")}, with no directory under ${reports}: ` +
        `it cannot be used. Move it aside, then ${NEW_PAIR}`);
    } else record = found;
  }
  const noise = record === null ? [] : (get(record, "noise_runs") as string[]);
  const candidates = record === null ? [] : (get(record, "candidate_runs") as string[]);
  let k = record === null ? null : num(get(record, "k"));

  const short = PAIR - noise.length;
  const mine = candidate === null ? null : (all.find((c) => c.id === candidate) as Candidate);
  const isMine = (id: string): boolean => mine !== null && editAt(all, looks.get(id) ?? null)?.id === mine.id;
  const canFinish: Dict[] = [];
  const unrecorded: string[] = [];
  const running: string[] = [];
  const maybeEdited = new Map<string, string>();
  const lost: Dict[] = [];
  for (const id of ignored) {
    if (!looks.has(id)) die(`bad input: --ignore-run ${id}: the ledger names no such run`);
    if (noise.includes(id) || candidates.includes(id)) {
      die(`refused: --ignore-run ${id}: the seal record already names it, so it still counts. If it ran an edited app, that ` +
        `record is wrong: move ${path} aside, then ${NEW_PAIR}`);
    }
  }
  const otherSeal = (manifest: Dict): string | null => {
    const saw = sealOfRun(manifest);
    if (cases !== null && saw.length > 0) return sameSeal(saw, cases) ? null : "it is of other sealed cases";
    return pyEq(get(manifest, "dataset_version"), version) ? null : "it is of another dataset_version";
  };
  for (const [id, when] of looks) {
    if (noise.includes(id) || candidates.includes(id)) continue;
    if (ignored.includes(id)) {
      lost.push(pyDict<JsonValue>({ run_id: id, why: "--ignore-run: it is not one of this seal's" }));
      continue;
    }
    const dir = osPath.join(reports, id);
    const why = ((): string | null => {
      if (unsafeCaseId(id) !== null || !osPath.isdir(dir)) return "it has no run directory";
      const [manifest, problem] = readManifest(dir);
      const other = manifest === null ? `it ${problem}` : otherSeal(manifest) ?? (k !== null && !pyEq(get(manifest, "k"), k) ? `it ran at k = ${pyStr(get(manifest, "k"))}, this seal's is ${k}` : null);
      const status = runStatus(dir);
      // A run going now is waited for whatever it is of; one only maybe going, when it is this seal's.
      const process = status === "running" ? runnerProcess(dir) : "gone";
      if (process === "alive" || (process !== "gone" && other === null)) {
        running.push(id);
        return null;
      }
      if (other !== null || manifest === null) return other;
      const stuck = cannotResume(manifest);
      if (stuck !== null) return `it ${stuck}`;
      // Before the pair is whole a run is one of its two; after, it is the candidate's whose edit was in the app.
      const edit = editAt(all, when);
      if (short <= 0 && edit === null) {
        return when === null ? "its ledger line has no date, so nothing says whose edit it measured"
          : "the noise pair is whole, and no candidate's recorded edit was in the app when it ran";
      }
      const doubt = (): void => {
        if (short > 0 && edit !== null && (edit.reverted !== null || !edit.decided)) maybeEdited.set(id, edit.id);
      };
      if (status === "ok") {
        doubt();
        unrecorded.push(id);
        return null;
      }
      if (status !== "running") return `its results.json status is ${pyRepr(status)}`;
      if (short <= 0 && !(isMine(id) && mine?.reverted === null)) {
        return `it is candidate ${pyRepr(edit?.id)}'s, whose edit is not the one under test now`;
      }
      const [command, , plan] = resumeOf(dir);
      if (plan === null) return "its plan file is not in work/: find that plan and it can still finish";
      doubt();
      canFinish.push(pyDict<JsonValue>({ run_id: id, k: get(manifest, "k"), plan, resume: command }));
      return null;
    })();
    if (why !== null) lost.push(pyDict<JsonValue>({ run_id: id, why }));
  }
  // A run nobody doubts first; then no more than are needed.
  const doubted = (d: Dict): number => (maybeEdited.has(get(d, "run_id") as string) ? 1 : 0);
  canFinish.sort((x, y) => doubted(x) - doubted(y));
  for (const extra of canFinish.splice(Math.max(short, 1))) {
    const id = get(extra, "run_id") as string;
    maybeEdited.delete(id);
    lost.push(pyDict<JsonValue>({ run_id: id, why: "no more runs are needed than those that can finish" }));
  }
  for (const d of canFinish) {
    const [id, plan] = [get(d, "run_id") as string, get(d, "plan") as string];
    if (osPath.basename(plan) === "plan.json") {
      warnings.push(`${id} was cut off and can finish: copy ${plan} to ${osPath.join(state, "work", `plan-${id}.json`)} before ` +
        "another plan is built over it");
    }
  }
  if (k === null && canFinish.length > 0) k = num(get(canFinish[0] as Dict, "k"));
  // A cut-off run finishes on its own look: a noise run before the pair is whole, then this candidate's.
  const finish = canFinish.length;
  const measured = candidates.find(isMine) ?? null;
  // From the record as found: a dataset bump or an upgrade since does not take the owner's yes back.
  const champion = found === null ? null : get(found, "champion_run");
  const kept = found !== null && typeof champion === "string" && (get(found, "candidate_runs") as JsonValue[]).includes(champion)
    ? (editAt(all, looks.get(champion) ?? null)?.id ?? null) : null;
  const unplaced = mine === null || measured !== null ? [] : candidates.filter((id) => editAt(all, looks.get(id) ?? null) === null);
  if (unplaced.length > 0) {
    warnings.push(`nothing says which candidate ${unplaced.join(", ")} measured: check that none of them is candidate ` +
      `${pyRepr(candidate)}'s before spending a look on it`);
  }
  for (const [id, edited] of maybeEdited) {
    warnings.push(`${id} may have run with candidate ${pyRepr(edited)}'s edit in the app: it is a noise run only if the app was ` +
      `unedited. If it was not, pass --ignore-run ${id}`);
  }
  const needed = measured !== null ? 0 : Math.max(short, 0) + 1 - finish;
  const left = spending?.reused === true ? 0 : LOOKS_PER_SEAL - spent;
  const out = pyDict<JsonValue>({
    dataset_version: version,
    k: k,
    noise_runs: noise,
    candidate_runs: candidates.length,
    looks_spent: spent,
    looks_left: left,
    looks_needed: needed,
    sealed_cases_never_looked_at: spending?.fresh ?? null,
    new_sealed_cases_for_fresh_looks: spending === null ? null : forFresh,
    can_finish: canFinish,
    not_recorded: unrecorded,
    still_running: running,
    spent_for_nothing: lost,
  });
  let next: Next | null = null;
  if (running.length > 0) {
    next = { step: "wait-for-run", do: `evalup wait-run reports/${running[0]}: it is still running, on a look already spent`,
      looks: 0 };
  } else if (spending?.archiveDue === true) {
    next = { step: "archive", looks: 0, do: `evalup seal-record archive ${state}: ${spending.fresh} of the ${spending.total} sealed cases were ` +
      `never looked at, so this is a new seal with its own ${LOOKS_PER_SEAL} looks, and the ledger still holds the old one's. Then run this again` };
  } else if (unrecorded.length > 0) {
    const id = unrecorded[0] as string;
    next = { step: "record-run", looks: 0, do: `evalup seal-record ${short > 0 ? "noise" : "candidate"} reports/${id}: it finished and the ` +
      `seal record lacks it (no new look)${short > 0 ? `. Only if it ran the unedited app; if not, pass --ignore-run ${id}` : ""}. Then run this again` };
  } else if (mine !== null && mine.gate !== null) {
    next = { step: "finish-candidate", looks: 0, do: mine.gate === true
      ? `candidate ${pyRepr(mine.id)}: ${afterPass(mine, kept)}`
      : `the holdout gate already said no for ${pyRepr(mine.id)}: revert the edit and write its outcome.md (step 5)` };
  } else if (measured !== null) {
    next = { step: "gate-candidate", looks: 0, do: `evalup candidate gate, with reports/${measured} as the candidate's run (step 5): ` +
      "its look is spent, and only the decision is left" };
  } else if (left < needed) {
    next = { step: "reseal", stop: true, do: `${plural(needed, "look")} needed and ${Math.max(left, 0)} left: spend nothing. ` +
      "A reseal is due: /evalup:analyze --unseal, or grow the seal" + (spending === null ? "" : `. ${spending.reused ? `Here ${whyReused(spending, state, PAIR + 1)}` : howToRenew(spending, state)}`) };
  } else if (candidate !== null && short > 0) {
    next = { step: "finish-noise-pair", stop: true, cost: null, looks: short - finish, do: (mine?.reverted === null
      ? "revert the edit if it was made (evalup candidate revert) and confirm the unedited app is live, finish"
      : "the edit is reverted: confirm the unedited app is live, then finish") + " the noise pair before you apply the edit " +
      "again and run evalup candidate diff: a pair measured with the edit in would compare the candidate with itself" };
  } else if (candidate !== null && finish > 0) {
    next = { step: "resume-run", cost: null, looks: 0, do: `${pyStr(get(canFinish[0] as Dict, "resume"))}: this candidate's holdout run was cut off, ` +
      "and finishing it takes no new look. Then run this again" };
  } else if (mine !== null && left >= needed && (mine.diffed === null || mine.reverted !== null)) {
    next = { step: "apply-edit", stop: true, looks: 0, do: `candidate ${pyRepr(mine.id)}'s edit is not in the app by its record: make it, run evalup ` +
      "candidate diff, then the training run (step 4). A look now would measure the unedited app" };
  }
  return { record, kept, k, noise, spent, needed, renew, short: left < PAIR + 1, out, warnings, next };
}

/** The JSON object a read-only evalup CLI prints, with its exit code. */
function ask(script: string, args: readonly string[]): [Dict, number] {
  const proc = Bun.spawnSync([...scriptArgv(osPath.join(import.meta.dir, script)), ...args],
    { ...spawnEnv(), stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  let doc: JsonValue = null;
  try {
    doc = loadsStrict(decodeTextFile(proc.stdout));
  } catch (e) {
    if (!(e instanceof BadJSON) && !(e instanceof PyValueError)) throw e;
  }
  const code = proc.exitCode ?? -1;
  return [isDict(doc) ? doc : pyDict<JsonValue>({ error: "no JSON object on stdout" }), code];
}

export interface Suite {
  cases: number;
  holdout: number;
  quarantined: number;
  usable: number;
}

function readSuite(path: string): Suite {
  const [doc, code] = ask("validate_cases.ts", ["--cases", path, "--no-capabilities"]);
  const summary = get(doc, "summary");
  if (!isDict(summary)) die(`evalup validate-cases could not read ${path} (exit ${code}): ${pyStr(get(doc, "error"))}`);
  const of = (key: string, split: string): JsonValue => {
    const block = get(summary, key);
    return isDict(block) ? get(block, split) : null;
  };
  const why = of("unusable_by_split", "holdout");
  const holdout = num(of("by_split", "holdout"));
  return { cases: num(get(summary, "cases")), holdout, usable: num(of("usable_by_split", "full")) + holdout,
    quarantined: isDict(why) ? num(get(why, "review_quarantined")) : 0 };
}

/** The cases a bigger suite needs, for both holdout bars and the usable floor (optimize, "When you refuse"): how many
 * to generate and how many of them to seal. `sealed` is the holdout the power check asks for, or null with no rate.
 * `renew`: the new sealed cases without which the grown seal would have too few looks left (#319). */
export function grow(s: Suite, floor: number, sealed: number | null, renew = 0): { generate: number; seal: number } {
  let more = sealed === null ? 0 : Math.max(0, sealed - s.holdout);
  let generate = Math.max(0, more, Math.ceil((s.cases - 5 * s.holdout) / 4), floor - s.usable);
  if (generate > 0) [more, generate] = [Math.max(more, renew), Math.max(generate, renew)];
  // suite-sizing.md ("The holdout") seals the larger of its own share of the suite after the addition and what is
  // asked for.
  const share = generate === 0 ? 0 : Math.max(0, Math.ceil((s.cases + generate) / 5) - s.holdout);
  return { generate, seal: Math.min(generate, Math.max(share, more)) };
}

interface Cluster {
  id: string;
  status: string;
  failing: number;
  population: number;
}

/** A cluster's failing share of the cases its run counted: gating, not a canary, scored pass or fail. */
function readCluster(runDir: string, id: string): Cluster {
  const [manifest, rows] = readRun(runDir);
  if (scoringAge(manifest) !== "current") {
    die(`refused: ${runDir} was not scored at this evalup's scoring_version (${SCORING_VERSION}), so its clusters say ` +
      "nothing about a run made now. Cluster a regression run made with this evalup");
  }
  const path = osPath.join(runDir, "clusters.json");
  if (!osPath.isfile(path)) die(`bad input: ${path} does not exist: evalup cluster-failures ${runDir} writes it`);
  const clusters = get(loadObject(path), "clusters");
  const all = (Array.isArray(clusters) ? clusters : []).filter(isDict) as Dict[];
  const cluster = all.find((c) => get(c, "id") === id);
  if (cluster === undefined) {
    die(`bad input: ${path} has no cluster ${pyRepr(id)}; it has ${all.map((c) => pyStr(get(c, "id"))).join(", ") || "none"}`);
  }
  const ids = get(cluster, "case_ids");
  const members = Array.isArray(ids) ? ids : [];
  const population = rows.filter(counted);
  const failing = population.filter((row) => get(row, "verdict") === "fail" &&
    members.some((m) => pyEq(m, get(row, "case_id")))).length;
  return { id, status: pyStr(get(cluster, "status")), failing, population: population.length };
}

/** How many sealed cases the seal's two noise runs disagree on; null before the pair is whole. */
function noiseDisagreements(state: string, noise: readonly string[]): number | null {
  if (noise.length !== PAIR) return null;
  const [a, b] = noise.map((id) => load(osPath.join(state, "reports", id, "verdicts_for_stats.jsonl"))) as
    [ReturnType<typeof load>, ReturnType<typeof load>];
  return [...a.keys()].filter((id: PyKey) => b.has(id) && a.get(id) !== b.get(id)).length;
}

interface Run {
  mode: JsonValue;
  k: JsonValue;
  sealed: number;
  cost: Cost;
}

/** One plan's cost, from the runner's own dry run. */
function dryRun(state: string, plan: string, costFrom: string | null, latency: number | null): Run {
  const id = get(loadObject(plan), "run_id");
  if (typeof id !== "string") die(`bad input: ${plan} is not a run plan (no run_id): evalup make-plan writes one`);
  const args = ["--plan", plan, "--out", osPath.join(state, "reports", id), "--dry-run"];
  const [doc, code] = ask("run_cases.ts", costFrom === null ? args : [...args, "--cost-from", costFrom]);
  if (code !== 0) {
    die(`the dry run of ${plan} was refused (exit ${code}): ${pyStr(get(doc, "error"))}. Nothing was sent or spent`);
  }
  const estimate = get(doc, "estimate");
  const usd = (key: string): number | null => {
    const v = isDict(estimate) ? get(estimate, key) : null;
    return v === null ? null : toNumber(v as number | PyFloat);
  };
  const seconds = (key: string): number => toNumber((get(doc, key) ?? 0) as number | PyFloat);
  const calls = num(get(doc, "app_calls_planned"));
  const cases = get(doc, "cases");
  return {
    mode: get(doc, "mode"),
    k: get(doc, "k"),
    sealed: (Array.isArray(cases) ? cases : []).filter((c) => isDict(c) && get(c, "holdout") === true).length,
    cost: { calls, callsMax: num(get(doc, "app_calls_max")), usd: usd("usd"), usdMax: usd("usd_max"),
      // The pace a declared rate limit sets overlaps the trace waits; the app's latency adds to both.
      seconds: latency === null ? null : calls * latency + Math.max(seconds("wait_floor_s"), seconds("pace_floor_s")) },
  };
}

/** `times` of each cost, summed; an unknown in any part leaves that total unknown. */
function total(parts: readonly (readonly [Cost, number])[]): Cost {
  const sum = (of: (c: Cost) => number | null): number | null =>
    parts.reduce<number | null>((s, [c, times]) => {
      const v = of(c);
      return s === null || (v === null && times > 0) ? null : s + (v ?? 0) * times;
    }, 0);
  return { calls: sum((c) => c.calls) as number, callsMax: sum((c) => c.callsMax) as number, usd: sum((c) => c.usd),
    usdMax: sum((c) => c.usdMax), seconds: sum((c) => c.seconds) };
}

function costDict(c: Cost): Dict {
  return pyDict<JsonValue>({
    app_calls: c.calls,
    app_calls_max: c.callsMax,
    usd: c.usd === null ? null : roundF(c.usd, 4),
    usd_max: c.usdMax === null ? null : roundF(c.usdMax, 4),
    seconds: c.seconds === null ? null : roundF(c.seconds, 1),
  });
}

function argumentParser(): ArgumentParser {
  const ap = new ArgumentParser({ description: DESCRIPTION });
  addVersionFlag(ap);
  ap.addArgument("state_dir", { help: "the state location (e.g. <app>/.evalup)" });
  ap.addArgument("--suite", { help: "convert-suite's split suite.json (default: <state>/work/suite.json)" });
  ap.addArgument("--run", { help: "the regression run the cluster is in, reports/<run-id>; with --cluster" });
  ap.addArgument("--cluster", { help: "a cluster's id in that run's clusters.json" });
  ap.addArgument("--usable-floor", { type: "int", default: 50,
    help: "usable cases optimize asks for: 50, or 100 with a judge-scored objective (default: 50)" });
  ap.addArgument("--training-plan", { help: "make-plan's plan for the training run (step 4)" });
  ap.addArgument("--holdout-plan", { help: "make-plan's plan for one holdout run" });
  ap.addArgument("--pin-plan", { help: "make-plan's plan for the plain regression run a baseline is pinned from" });
  ap.addArgument("--cost-from", { help: "a priced run's evalup score-cost output, for dollars" });
  ap.addArgument("--latency-s", { type: "float", help: "seconds the app takes per call, for a time estimate" });
  ap.addArgument("--budget-usd", { type: "float", help: "dollars left to spend; needs --cost-from" });
  ap.addArgument("--candidate", { help: "the candidate whose holdout look comes next" });
  ap.addArgument("--ignore-run", { action: "append", metavar: "RUN_ID",
    help: "a holdout run that is not one of this seal's (it did not run the unedited app): its look stays spent; repeatable" });
  ap.addArgument("--holdout-ledger", { help: "relative to the state dir (default: datasets/holdout-looks.jsonl)" });
  return ap;
}

export function main(argv: string[]): number {
  const a = argumentParser().parseArgs(argv);
  const text = (key: string): string | null => a[key] as string | null;
  const real = (key: string): number | null => (a[key] === null ? null : toNumber(a[key] as number | PyFloat));
  const state = osPath.abspath(a["state_dir"] as string);
  if (!osPath.isdir(state)) die(`bad input: ${state}: not a directory`);
  const floor = num(a["usable_floor"]);
  const [latency, budget] = [real("latency_s"), real("budget_usd")];
  requireRange("--usable-floor", floor, { lo: 0 });
  if (latency !== null) requireRange("--latency-s", float(latency), { lo: 0 });
  if (budget !== null) requireRange("--budget-usd", float(budget), { lo: 0 });
  const [runArg, clusterArg, candidate, costFrom] = [text("run"), text("cluster"), text("candidate"), text("cost_from")];
  if ((runArg === null) !== (clusterArg === null)) die("--run and --cluster go together");
  if (budget !== null && costFrom === null) die("--budget-usd needs --cost-from: dollars come only from a priced run");
  if (candidate !== null && !osPath.isfile(osPath.join(state, "candidates", candidate, "before.json"))) {
    die(`bad input: no candidate ${pyRepr(candidate)} under ${osPath.join(state, "candidates")} (evalup candidate begin)`);
  }

  const suitePath = text("suite") ?? osPath.join(state, "work", "suite.json");
  const steps: Next[] = [];
  const candidates = readCandidates(state);
  const ignored = (a["ignore_run"] as string[] | null) ?? [];
  const seal = readSeal(state, osPath.join(state, text("holdout_ledger") ?? osPath.join("datasets", "holdout-looks.jsonl")),
    candidates, candidate, ignored, sealNow(state, suitePath));
  const warnings = seal.warnings;
  const out = pyDict<JsonValue>({ next: null, seal: seal.out });

  const pinned = osPath.join(state, "reports", "baseline.json");
  const baseline = osPath.isfile(pinned) ? scoringAge(loadObject(pinned)) : null;
  if (seal.next?.step === "update-evalup") steps.push(seal.next);
  if (baseline === "newer") {
    steps.push({ step: "update-evalup", stop: true, do: `${pinned} is from a newer evalup than this one: update evalup first` });
  }
  // Optimize's first check: begun, never reverted, and nothing written about how it ended.
  const open = candidates.filter((c) => c.id !== candidate && !c.decided && c.reverted === null);
  if (open.length > 0) {
    const first = open[0] as Candidate;
    out.set("open_candidates", open.map((c) => pyDict<JsonValue>({ id: c.id, gate_keep: c.gate })));
    steps.push({ step: "settle-candidate", stop: true, do: `candidate ${pyRepr(first.id)} was cut off, and its edit may still be in the app: ` +
      (first.gate === true
        ? afterPass(first, seal.kept)
        : `finish it (--candidate ${first.id} says where it stopped), or evalup candidate revert it and write its outcome.md`) });
  }
  for (const c of candidates) {
    if (c.id === candidate || c.decided || c.reverted === null || c.gate !== true) continue;
    warnings.push(`candidate ${pyRepr(c.id)}: ${afterPass(c, seal.kept)} before another is proposed, or the same edit may be asked about again`);
  }
  if (seal.next !== null) steps.push(seal.next);

  const plans = (["training", "holdout", "pin"] as const).map((name) => {
    const path = text(`${name}_plan`);
    if (path === null) return null;
    const run = dryRun(state, path, costFrom, latency);
    if ((run.mode === "holdout") !== (name === "holdout")) {
      die(`bad input: --${name}-plan ${path} is a ${pyStr(run.mode)} plan`);
    }
    return run;
  });
  const [training, holdout, pin] = plans as [Run | null, Run | null, Run | null];
  const k = seal.k ?? DEFAULT_K;
  if (holdout !== null && !pyEq(holdout.k, k)) {
    die(`bad input: the holdout plan runs at k = ${pyStr(holdout.k)} and this seal at k = ${k}: build it with --k ${k}`);
  }

  if (!osPath.isfile(suitePath) && (runArg !== null || text("suite") !== null)) {
    die(`bad input: ${suitePath} does not exist: evalup convert-suite ${state} -o ${osPath.join(state, "work", "converted.json")} ` +
      `--split-dir ${osPath.join(state, "work")} writes it`);
  }
  // A grown seal measures its own pair: with too few looks left for that and a candidate, it has to earn new ones.
  const renew = seal.short ? seal.renew : 0;
  const suite = osPath.isfile(suitePath) ? readSuite(suitePath) : null;
  if (suite === null) warnings.push(`${suitePath} does not exist, so the suite's size and holdout share were not checked`);
  if (suite !== null) {
    if (holdout !== null && holdout.sealed !== suite.holdout) {
      die(`refused: ${suitePath} holds ${suite.holdout} sealed case(s) and the holdout plan ${holdout.sealed}: one of them is ` +
        "older than the suite. Convert the suite and build the plans again");
    }
    const more = grow(suite, floor, null, renew);
    out.set("suite", pyDict<JsonValue>({ cases: suite.cases, usable_cases: suite.usable, usable_floor: floor,
      holdout_cases: suite.holdout, holdout_quarantined: suite.quarantined, generate: more.generate, seal: more.seal }));
    // Preconditions 2 and 3. A candidate already under way was past them.
    if (candidate === null && (suite.usable < floor || suite.holdout === 0 || 5 * suite.holdout < suite.usable)) {
      steps.push({ step: "grow-suite", stop: true, do: "" });
    }
  }

  if (baseline === "older" && candidate === null) {
    steps.push({ step: "repin-baseline", cost: pin?.cost ?? null, looks: 0, do: REPIN_HINT + " This is asked about on its own (\"Proceed?\"): " +
      "the clusters come from that run, so the power check comes after it and may still refuse" });
  }

  let power: Dict | null = null;
  if (runArg !== null && suite !== null) {
    const cluster = readCluster(osPath.abspath(runArg), clusterArg as string);
    const rate = cluster.population === 0 ? 0 : cluster.failing / cluster.population;
    const noise = noiseDisagreements(state, seal.noise);
    const headroom = (suite.holdout - suite.quarantined) * rate;
    power = suite.holdout === 0 ? noHoldoutPower(float(rate), float(ALPHA), float(DEFAULT_BAYES_THRESHOLD))
      : holdoutPower(suite.holdout, float(headroom), noise ?? 0, float(ALPHA), float(DEFAULT_BAYES_THRESHOLD));
    out.set("cluster", pyDict<JsonValue>({ id: cluster.id, status: cluster.status, failing_cases: cluster.failing,
      counted_cases: cluster.population, cluster_rate: roundF(rate, 4) }));
    out.set("power", power);
    if (cluster.status !== "real") {
      steps.push({ step: "ask-owner", stop: true, do: `cluster ${cluster.id} is ${cluster.status}, not real: only the owner, in this ` +
        "session, can say whether its failures are the app's (step 1)" });
    }
    // A holdout too small for any keep prints no size: the rate alone still gives one.
    const needed = get(power, "holdout_cases_needed") ??
      get(noHoldoutPower(float(rate), float(ALPHA), float(DEFAULT_BAYES_THRESHOLD)), "holdout_cases_needed");
    const more = grow(suite, floor, needed === null ? null : Number(needed), renew);
    // The first refusal's count covers every bar, the power check's included.
    if (get(power, "can_keep") !== true) steps.push({ step: "grow-suite", stop: true, do: "" });
    else if (get(power, "powered") !== true) {
      warnings.push(`underpowered: ${pyStr(get(power, "explained"))}. A real gain will usually not keep: offer to generate ` +
        `${more.generate} case(s) and seal ${more.seal} of them, and go on only if the user says so`);
    }
    if (get(power, "headroom_note") !== null) warnings.push(pyStr(get(power, "headroom_note")));
    (out.get("suite") as Dict).set("generate", more.generate);
    (out.get("suite") as Dict).set("seal", more.seal);
  } else if (candidate !== null) {
    steps.push({ step: "check-power", looks: 0, do: "run this again with --run and --cluster: a look is spent only once the power " +
      "check, the noise pair counted, has not refused it" });
  } else {
    steps.push({ step: "pick-cluster", looks: 0, do: "pick one cluster the owner answered real (step 1), then run this " +
      "again with --run and --cluster: the power check reads counts only" });
  }
  for (const step of steps.filter((s) => s.step === "grow-suite")) {
    if (candidate !== null) {
      step.do = "do not spend the look: with the noise pair counted, no look on this holdout can keep a fix for this cluster " +
        "(`power`). Revert the edit and write its outcome.md";
      continue;
    }
    const s = suite as Suite;
    const [generate, sealed] = ["generate", "seal"].map((key) => num(get(out.get("suite") as Dict, key))) as [number, number];
    const why = [
      ...(s.usable < floor ? [`${s.usable} usable case(s) of the ${floor} needed`] : []),
      ...(5 * s.holdout < s.usable || s.holdout === 0 ? [`${s.holdout} sealed, under a fifth of the usable cases`] : []),
      ...(power !== null && get(power, "can_keep") !== true ? ["no look on this holdout can keep a fix for this cluster"] : []),
    ];
    step.do = `refuse, before any draft, look or estimate: ${why.join("; ")}. ` + (generate > 0
      ? `Unlock: /evalup:generate --layer <layer> --count ${generate}, asking it to seal ` +
        (sealed === generate ? "all of them" : `${sealed} of them; a human accepts the other ${generate - sealed}`) + `. It bumps dataset_version, so a new regression run and pin come after`
      : "More cases do not unlock it: the cluster has no failing case that counts, or the noise pair disagrees too often");
    if (power === null && baseline !== "older") step.do += ". With a real cluster to fix, run this again with --run and --cluster first: its power check may ask for more";
  }

  if (training !== null && holdout !== null || candidate !== null && holdout !== null) {
    const runs: [string, Run, number][] = candidate !== null ? [["candidate holdout run", holdout, 1]] : [
      ["training run", training as Run, 1],
      ...(seal.noise.length < PAIR ? [["noise run", holdout, PAIR - seal.noise.length] as [string, Run, number]] : []),
      ["candidate holdout run", holdout, 1],
    ];
    const all = total(runs.map(([, run, times]) => [run.cost, times]));
    const kept = pin === null ? all : total([[all, 1], [pin.cost, 1]]);
    out.set("iteration", pyDict<JsonValue>({
      runs: runs.map(([run, r, times]) => {
        const row = pyDict<JsonValue>({ run, times });
        for (const [key, v] of costDict(r.cost).entries()) row.set(key, v);
        return row;
      }),
      total: costDict(all),
      total_if_kept: costDict(kept),
    }));
    if (candidate === null && pin === null) {
      warnings.push("no --pin-plan: total_if_kept leaves out the plain regression run a keep is pinned from, which is right " +
        "only when the training run is that run (no --single-turn, no --targeted)");
    }
    if (budget !== null) {
      if (kept.usd === null) warnings.push("no dollars: the run behind --cost-from is not priced. Take the budget as app calls");
      else if (kept.usd > budget) {
        steps.push({ step: "over-budget", stop: true, cost: kept, looks: seal.needed,
          do: `an iteration is about $${pyStr(roundF(kept.usd, 4))} if kept, and $${pyStr(roundF(budget, 4))} is left: stop, or ask for more` });
      } else if (kept.usdMax !== null && kept.usdMax > budget) {
        warnings.push("the budget covers the iteration only if no call is retried (usd_max is above it): say so and ask");
      }
    }
    steps.push(candidate !== null
      ? { step: "candidate-look", cost: holdout.cost, looks: seal.needed, do: `spend the look on candidate ${pyRepr(candidate)}, only if its training run looks positive (step 5)` }
      : { step: "ask-proceed", cost: all, looks: seal.needed, do: "show `iteration` and ask \"Proceed?\" (skipped under a " +
        "pre-approved budget). Then draft one candidate (step 3)" });
  } else {
    steps.push({ step: "build-plans", looks: 0, do: `build the ${candidate !== null ? "holdout plan" : "training, pin and holdout plans"} with evalup make-plan (the ` +
      `holdout one with --k ${k}), then run this again with them` });
  }

  const next = steps[0] as Next;
  const cost = next.cost == null ? null : costDict(next.cost);
  const first = pyDict<JsonValue>({ step: next.step, do: next.do, stop: next.stop ?? false, looks: next.looks ?? 0 });
  for (const key of ["app_calls", "app_calls_max", "usd", "usd_max"]) {
    // A step that calls nothing costs nothing; a run whose plan was not given has a cost not known yet.
    first.set(key, cost !== null ? get(cost, key) : next.cost === null ? null : 0);
  }
  out.set("next", first);
  if (warnings.length > 0) out.set("warnings", warnings);
  printStdout(dumps(out, { indent: 2, ensureAscii: false }));
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));
