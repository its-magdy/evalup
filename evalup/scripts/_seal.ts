// What one holdout seal is, and the looks it has left (#319). A seal is its own sealed cases as they are scored, not the
// dataset's version: an edit to a training case leaves it alone. Shared by the runner (which refuses a sixth look),
// seal_record, optimize_plan, prelook_fix and score_cost.
//
// Rubrics and templates are no part of it: no sealed verdict reads either. judge_run's caseRows skips every holdout case
// (tests-ts/judge_run.test.ts, test_holdout_is_never_judged_and_never_named), and a template is only where a case came from.
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, openSync, readdirSync } from "node:fs";

import { loadText, osErrorStr, osPath, runManifest } from "./_common.ts";
import { FlockError, LOCK_EX, flock, lockLibc } from "./_flock.ts";
import { type JsonValue, PyDict, PyValueError, dumps, get, isDict, loads, pyEq } from "./_pyjson.ts";
import { compareCodePoints, splitlines, strip, utf8Encode } from "./_pystr.ts";

type Dict = PyDict<unknown>;

/** The looks one seal has: its noise pair and three candidates. */
export const LOOKS_PER_SEAL = 5;

/** The share of a seal nobody has looked at yet that gives it its own LOOKS_PER_SEAL looks: at least NEW / OF. */
const NEW = 1;
const OF = 3;
export const FRESH_SHARE = "a third";

/** Does a seal of `total` cases, `fresh` of them never looked at, start with its own looks? */
export function earnsFreshLooks(fresh: number, total: number): boolean {
  return total > 0 && fresh * OF >= total * NEW;
}

/** How many more new cases that seal needs before it does. */
export function freshNeeded(fresh: number, total: number): number {
  return Math.max(0, Math.ceil((total * NEW - fresh * OF) / (OF - NEW)));
}

/** canonical_json: sorted keys, no spaces, UTF-8. */
export function canonicalJson(obj: unknown): Uint8Array {
  return utf8Encode(dumps(obj, { sortKeys: true, separators: [",", ":"], ensureAscii: false }));
}

/** sha256_of. */
export function sha256Of(obj: unknown): string {
  return createHash("sha256").update(canonicalJson(obj)).digest("hex");
}

/** A case's hash without its top-level `notes` and `review`, the two fields whose edit changes no verdict and needs no
 * `dataset_version` bump (label-lifecycle.md). `gate --baseline` compares it (#303). */
export function contentSha256Of(case_: Dict): string {
  return sha256Of(new PyDict<unknown>([...case_.entries()].filter(([key]) => key !== "notes" && key !== "review")));
}

/** The case fields no sealed verdict depends on. A field that is not here counts, a new one included. */
const BOOKKEEPING = new Set<string>(["id", "notes", "review", "schema_version", "dataset_version_added", "difficulty", "test_type",
  "origin", "filter", "metamorphic_parent", "template_id", "instantiation_params", "provenance", "covers", "gating"]);

/** The hash of what a sealed case asks and checks. Its id is left out: a renamed case is not a new one. */
export function scoredSha256Of(case_: Dict): string {
  return sha256Of(new PyDict<unknown>([...case_.entries()].filter(([key]) => !BOOKKEEPING.has(key))));
}

/** One sealed case: its id and hashes, null where a run of an older evalup did not record that one. */
export interface SealedCase {
  id: string;
  scored: string | null;
  content: string | null;
  whole: string | null;
}

const isHoldoutCase = (case_: Dict): boolean => {
  const split = get(case_, "split");
  return Array.isArray(split) && split.includes("holdout");
};

/** The sealed cases of a suite or a plan. */
export function sealedCases(cases: readonly unknown[]): SealedCase[] {
  return (cases.filter((c) => isDict(c)) as Dict[]).filter(isHoldoutCase).map((c) =>
    ({ id: String(get(c, "id")), scored: scoredSha256Of(c), content: contentSha256Of(c), whole: sha256Of(c) }));
}

/** Did the run this manifest is of look at the seal? */
export function isHoldoutRun(manifest: Dict): boolean {
  return pyEq(get(manifest, "mode"), "holdout") || pyEq(get(manifest, "selecting_split"), "holdout");
}

/** The sealed cases a holdout run saw, from its manifest; none when it lists none. */
export function sealOfRun(manifest: Dict): SealedCase[] {
  const cases = get(manifest, "cases");
  const text = (row: Dict, key: string): string | null => {
    const v = get(row, key);
    return typeof v === "string" ? v : null;
  };
  return ((Array.isArray(cases) ? cases : []).filter((c) => isDict(c)) as Dict[]).filter((c) => typeof get(c, "id") === "string")
    .map((c) => ({ id: get(c, "id") as string, scored: text(c, "scored_sha256"), content: text(c, "content_sha256"),
      whole: text(c, "sha256") }));
}

/** Is it the same question with the same checks? By the narrowest hash both sides recorded. */
function sameCase(a: SealedCase, b: SealedCase): boolean {
  for (const key of ["scored", "content", "whole"] as const) if (a[key] !== null && b[key] !== null) return a[key] === b[key];
  return false;
}

/** Are these the same sealed cases, under the same ids? */
export function sameSeal(a: readonly SealedCase[], b: readonly SealedCase[]): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  const byId = new Map(b.map((c) => [c.id, c]));
  return a.every((c) => {
    const other = byId.get(c.id);
    return other !== undefined && sameCase(c, other);
  });
}

/** One hash for a seal, ids and all, or null when a case's hash is not recorded. */
export function sealSha256(cases: readonly SealedCase[]): string | null {
  if (cases.length === 0 || cases.some((c) => c.scored === null)) return null;
  return sha256Of(cases.map((c) => `${c.id} ${c.scored}`).sort(compareCodePoints));
}

/** The seal's hashes for a ledger line: sorted, without an id. */
export function ledgerHashes(cases: readonly SealedCase[]): string[] {
  return cases.map((c) => c.scored as string).sort(compareCodePoints);
}

export interface LedgerRun {
  date: string | null;
  /** The sealed cases' hashes, or null for a line an older evalup wrote. */
  hashes: string[] | null;
}

/** A ledger's lines (each a look, an unseal line or one that does not parse included) and the runs they name. */
export function readLedger(path: string): { lines: number; runs: Map<string, LedgerRun> } {
  const runs = new Map<string, LedgerRun>();
  if (!osPath.isfile(path)) return { lines: 0, runs };
  const lines = splitlines(loadText(path) as string).filter((line) => strip(line) !== "");
  for (const line of lines) {
    let row: JsonValue;
    try {
      row = loads(line);
    } catch (e) {
      if (!(e instanceof PyValueError)) throw e;
      continue;
    }
    if (!isDict(row)) continue;
    const [id, date, hashes] = [get(row, "run_id"), get(row, "date"), get(row, "sealed_cases")];
    if (typeof id !== "string" || runs.has(id)) continue;
    runs.set(id, { date: typeof date === "string" ? date : null,
      hashes: Array.isArray(hashes) ? hashes.filter((h): h is string => typeof h === "string") : null });
  }
  return { lines: lines.length, runs };
}

/** Every holdout run under reports/ whose manifest lists its cases, and those cases. */
function holdoutRunsSeen(stateDir: string): Map<string, SealedCase[]> {
  const reports = osPath.join(stateDir, "reports");
  const out = new Map<string, SealedCase[]>();
  // A run id is `<mode>-<UTC>`, and names the directory.
  for (const name of osPath.isdir(reports) ? readdirSync(reports).filter((n) => n.startsWith("holdout-")).sort(compareCodePoints) : []) {
    const dir = osPath.join(reports, name);
    const manifest = osPath.isdir(dir) ? runManifest(dir) : null;
    if (manifest === null || !isHoldoutRun(manifest)) continue;
    const cases = sealOfRun(manifest);
    if (cases.length > 0) out.set(name, cases);
  }
  return out;
}

export interface SealLooks {
  /** The ledger's lines and `unlisted`. */
  spent: number;
  lines: number;
  /** Holdout runs of this same seal under reports/ that the ledger does not name: it was lost, or is another one. */
  unlisted: string[];
  runs: Map<string, LedgerRun>;
  /** Sealed cases, and those no recorded look has seen. */
  total: number;
  fresh: number;
  /** The ledger is an older seal's, and this one has earned its own looks: `seal-record archive` comes first. */
  archiveDue: boolean;
  /** The ledger's runs whose sealed cases nothing here gives. */
  unknown: string[];
}

/** The looks spent on the seal `current`, and how much of it was ever looked at: by the ledger, the archived ones beside
 * it and every holdout run under reports/. A case an older run saw under the same id counts as looked at even if it was
 * changed since, for that run did not record what it asked. */
export function sealLooks(stateDir: string, ledger: string, current: readonly SealedCase[], self: string | null = null): SealLooks {
  const { lines, runs } = readLedger(ledger);
  const seen = holdoutRunsSeen(stateDir);
  const unlisted = [...seen].filter(([id, cases]) => id !== self && !runs.has(id) && sameSeal(cases, current)).map(([id]) => id);
  const hashes = new Set<string>();
  const older = new Set<string>();
  const [dir, stem] = [osPath.dirname(ledger), osPath.basename(ledger).slice(0, -".jsonl".length)];
  const archived = osPath.isdir(dir) ? readdirSync(dir).filter((n) => n.startsWith(`${stem}-v`) && n.endsWith(".jsonl")) : [];
  for (const ledgerRuns of [runs, ...archived.map((n) => readLedger(osPath.join(dir, n)).runs)]) {
    for (const run of ledgerRuns.values()) for (const h of run.hashes ?? []) hashes.add(h);
  }
  for (const [id, cases] of seen) {
    if (id === self) continue;
    for (const c of cases) {
      if (c.scored !== null) hashes.add(c.scored);
      else for (const h of [c.id, c.content, c.whole]) if (h !== null) older.add(h);
    }
  }
  const fresh = current.filter((c) => !hashes.has(c.scored as string) &&
    ![c.id, c.content, c.whole].some((h) => older.has(h as string))).length;
  const unknown = [...runs].filter(([id, run]) => run.hashes === null && !seen.has(id)).map(([id]) => id);
  return { spent: lines + unlisted.length, lines, unlisted, runs, total: current.length, fresh, unknown,
    archiveDue: runs.size > unknown.length && earnsFreshLooks(fresh, current.length) };
}

/** What gives a seal its own looks, for one that has not earned them: the same words wherever it is said. */
export function howToRenew(looks: Pick<SealLooks, "fresh" | "total">, stateDir: string): string {
  return `A seal gets its own ${LOOKS_PER_SEAL} looks when at least ${FRESH_SHARE} of its cases were never looked at (now ` +
    `${looks.fresh} of ${looks.total}): write and seal ${freshNeeded(looks.fresh, looks.total)} more new case(s) ` +
    "(/evalup:generate), or swap old ones out with /evalup:analyze --unseal, raise dataset_version in " +
    `datasets/dataset.yaml, then run \`evalup seal-record archive ${stateDir}\``;
}

/** Why a new holdout run may not start, or null. */
export function lookRefusal(looks: SealLooks, stateDir: string, ledger: string): string | null {
  if (looks.archiveDue) {
    return `${looks.fresh} of the ${looks.total} sealed cases were never looked at, so this is a new seal with its own ` +
      `${LOOKS_PER_SEAL} looks, but ${ledger} still holds the old one's ${looks.lines}. Run \`evalup seal-record archive ` +
      `${stateDir}\` first, then this again. Nothing was sent, written or spent`;
  }
  if (looks.spent < LOOKS_PER_SEAL) return null;
  return `this seal's ${LOOKS_PER_SEAL} looks are spent (${looks.lines} in ${ledger}` + (looks.unlisted.length > 0
    ? `, and ${looks.unlisted.length} holdout run(s) of the same sealed cases under reports/ that it does not name` : "") +
    `), so no new holdout run starts. Nothing was sent, written or spent. ${howToRenew(looks, stateDir)}. A run the ledger ` +
    "already names can still be finished with --resume";
}

/** `body`, with an exclusive flock(2) on the ledger's directory (no lock file), so two runs never both take the last
 * look. It waits: a holder is done in moments. Where the directory cannot be locked it warns and goes on, as the
 * runner's own lock does; Windows takes none. */
export function withLedgerLock<T>(ledger: string, body: () => T, warn: (text: string) => void): T {
  const dir = osPath.dirname(ledger) || ".";
  let fd: number | null = null;
  try {
    try {
      const libc = lockLibc("the look ledger");
      if (libc !== null) {
        fd = openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
        flock(libc, fd, LOCK_EX);
      }
    } catch (e) {
      if (!(e instanceof FlockError) && typeof (e as { code?: unknown }).code !== "string") throw e;
      warn(`warning: cannot lock ${dir} (${e instanceof FlockError ? e.strerror : osErrorStr(e, dir)}), so nothing stops ` +
        "another holdout run from taking the same look: start no other until this one has begun\n");
    }
    return body();
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
