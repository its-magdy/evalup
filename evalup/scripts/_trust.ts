// Which adapters the user approved. adapter.yaml belongs to the project, so a cloned repository brings its own, and
// what it says is acted on: a command is started, requests go to a host, environment variables go to either. The
// skills pre-approve every `evalup` command, so nobody is asked first. So the runner acts on an adapter only when
// this machine's user approved what it does (Runner.preflight, before the first request or process), and asks again
// when that changes.
//
// What is approved is a line of text, `reach`: each request or the command, the directory, the names of the
// environment variables that leave, what never-live protection reads (environment.kind and the never-live tools,
// #398), whether attack cases are sent (#406) and a judge may see production data (#316), the state location. The same
// line is what the runner compares, what the refusal prints, and what `evalup-trust` must be given word for word, so
// the permission prompt a person answers in Claude Code shows the thing itself. It covers the command line, not the
// files the command runs: those are the project's own code.
//
// `evalup-trust` (bin/evalup-trust, _trust_cli.ts) is its own command so that the skills' `Bash(evalup *)` does not
// match it, and is not a subcommand of evalup for the same reason. hooks/ask-trust.sh also answers "ask" for it, for
// the modes that decide without a rule.
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";

import { holdsRef, makedirs, osPath, userConfigDir } from "./_common.ts";
import { envNames as execEnvNames, resolveCwd } from "./_exec.ts";
import { type JsonValue, PyDict, type PyKey, PyValueError, dumps, get, isDict, isList, isStr, loads } from "./_pyjson.ts";
import { compile } from "./_pyre.ts";
import { rstrip, shlexQuote, sortedStrs, split, upper, utf8Decode, utf8Encode } from "./_pystr.ts";

type Dict = PyDict<unknown, PyKey>;

/** Set to `1` where no one can be asked (a CI job, a headless run) and the project is trusted as a whole. It is
 * read from the environment, never a flag: the skills' pre-approval would cover a flag. */
export const TRUST_ENV = "EVALUP_TRUST_ADAPTER";

const PLAIN_RE = compile("[A-Za-z0-9_@%+=:,./?&{}$~-]+");

/** A value as the line shows it: as it is when plain, else a JSON string in ASCII, so no space, quote, control or
 * look-alike character can make one value read as something else. */
function show(text: string): string {
  return PLAIN_RE.fullmatch(text) !== null ? text : dumps(text);
}

function dict(node: unknown): Dict {
  return isDict(node) ? (node as Dict) : new PyDict<unknown, PyKey>();
}

const UNNAMED = "(with no name)"; // no name reads so: `show` would quote it

/** The parts that say what the safety settings let through: environment.kind, the never-live tools, attack cases and
 * production data to a judge, always all four, so an approval from before the line said one matches no adapter. An
 * entry with no name counts, though a run refuses it, as it does a ${REF} here and a flag that is not true or false
 * (_common.unknownAdapterValues): such a flag never reads as off. */
function protection(adapter: Dict): string[] {
  const kind = get(dict(get(adapter, "environment")), "kind");
  const catalog = get(adapter, "tools");
  const listedNames = new Set<string>();
  // As written, not in NFC as _common.neverLiveTools has them: NFC makes U+212A a K, so a literal could read as a ref.
  // A mapping's keys are apart from text, since the runner never resolves a ref in a key.
  const shown = (name: unknown): string[] => {
    const texts = (isList(name) ? name : [name]).filter((n): n is string => isStr(n)).map(show);
    if (isDict(name)) texts.push(...[...(name as Dict).keys()].filter((n): n is string => isStr(n)).map((n) => `(key ${show(n)})`));
    return texts.length > 0 ? texts : [UNNAMED];
  };
  for (const tool of isList(catalog) ? catalog : []) {
    if (!isDict(tool)) continue;
    if (get(tool as Dict, "side_effects") !== "never-live") continue;
    for (const name of shown(get(tool as Dict, "name"))) listedNames.add(name);
  }
  const off = (block: string, key: string): boolean => [null, false].includes(get(dict(get(adapter, block)), key) as boolean | null);
  const listed = sortedStrs(listedNames).filter((n) => n !== UNNAMED).concat(listedNames.has(UNNAMED) ? [UNNAMED] : []);
  return [
    `environment.kind ${kind === null ? "is not set" : isStr(kind) ? show(kind) : "is not text"}`,
    listed.length > 0 ? `never-live tools ${listed.join(" ")}` : "no never-live tools",
    `attack cases ${off("environment", "safe_to_attack") ? "skipped" : "allowed"}`,
    `judge ${off("data", "judge_may_see_production_data") ? "may not" : "may"} see production data`,
  ];
}

/** What a run of `adapter` (its refs UNRESOLVED) does outside evalup, in one line, or null when it is too malformed
 * to say. `envNames`: every variable the adapter names (run_cases.adapterEnvNames). */
export function reach(adapter: unknown, stateDir: string, envNames: readonly string[]): string | null {
  const invocation = dict(get(dict(adapter), "invocation"));
  const mode = get(invocation, "mode");
  const parts: string[] = [];
  let names = [...envNames];
  if (mode === "exec") {
    const exec = dict(get(invocation, "exec"));
    const [argv, cwd] = [get(exec, "argv"), get(exec, "cwd")];
    if (!isList(argv) || argv.length === 0 || !argv.every((a) => isStr(a)) || !isStr(cwd)) return null;
    parts.push(`run ${argv.map(show).join(" ")}`, `in ${show(osPath.realpath(resolveCwd(cwd, stateDir)))}`);
    names = [...names, ...execEnvNames(exec)];
  } else if (mode === "http") {
    const [base, endpoint] = [get(invocation, "base_url"), get(invocation, "endpoint")];
    if (!isStr(base) || !isStr(endpoint)) return null;
    const root = rstrip(base, "/");
    const [method, path] = split(endpoint, null, 1);
    if (method === undefined || path === undefined) return null;
    parts.push(`send ${show(upper(method))} ${show(root + path)}`);
    const health = get(invocation, "health_check");
    if (isDict(health)) {
      const [m, p] = [get(health as Dict, "method", "GET"), get(health as Dict, "path", "/")];
      if (!isStr(m) || !isStr(p)) return null;
      parts.push(`send ${show(upper(m))} ${show(root + p)}`);
    } else parts.push(`send GET ${show(base)}`); // the undeclared health check
  } else return null;
  const traces = dict(get(dict(adapter), "traces"));
  const source = get(traces, "source");
  if (source === "jaeger" || (holdsRef(source) && get(traces, "location") !== null)) { // from a ${REF}, it can be jaeger
    const location = get(traces, "location");
    if (!isStr(location)) return null;
    parts.push(`read traces from ${show(location)}`);
  }
  const sent = sortedStrs(new Set(names)).join(" ");
  // A command always gets _exec.BASE_ENV too, or it could not start.
  const basics = mode === "exec" ? "PATH, HOME and the like" : "";
  parts.push(sent ? `with env ${sent}${basics && `, plus ${basics}`}` : basics ? `with env ${basics} only` : "with no env",
    ...protection(dict(adapter)), `state ${show(osPath.realpath(stateDir))}`);
  return parts.join("; ");
}

/** The parts of a line, for showing one to a row. A "; " inside a quoted value is the value's own text (`show`). */
export function partsOf(line: string): string[] {
  const parts: string[] = [];
  let [from, quoted] = [0, false];
  for (let i = 0; i < line.length; i++) {
    if (quoted && line[i] === "\\") i++;
    else if (line[i] === '"') quoted = !quoted;
    else if (!quoted && line.startsWith("; ", i)) {
      parts.push(line.slice(from, i));
      from = i + 2;
    }
  }
  return [...parts, line.slice(from)];
}

/** The file that holds what was approved, in the user's own configuration, never in a project. */
export function trustFile(): string {
  return osPath.join(userConfigDir(), "trusted-adapters.json");
}

function keyOf(line: string): string {
  return createHash("sha256").update(utf8Encode(`evalup-trust/1\n${line}`)).digest("hex");
}

/** key -> {approved: the line, at}. No file is none approved; a file that is not ours is a PyValueError. */
export function approved(): PyDict<JsonValue> {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(trustFile());
  } catch (e) {
    if ((e as { code?: unknown }).code === "ENOENT") return new PyDict<JsonValue>();
    throw e;
  }
  const doc = loads(utf8Decode(bytes, "strict"));
  const rows = isDict(doc) ? get(doc, "approved") : null;
  if (!isDict(rows)) throw new PyValueError("no `approved` object");
  return rows;
}

const STATE_PART = "; state ";

/** The state directory an approved line ends with (`reach` writes it last, through `show`), or null. */
function stateOf(line: string): string | null {
  for (let at = line.lastIndexOf(STATE_PART); at >= 0; at = at === 0 ? -1 : line.lastIndexOf(STATE_PART, at - 1)) {
    const text = line.slice(at + STATE_PART.length);
    if (PLAIN_RE.fullmatch(text) !== null) return text;
    if (!text.startsWith('"')) continue; // a quoted path that holds the separator: its start is further left
    try {
      const path = loads(text);
      if (isStr(path)) return path;
    } catch {
      // as above
    }
  }
  return null;
}

/** Every state directory with an adapter the user approved on this machine, once each. */
export function approvedStates(): string[] {
  const lines = [...approved().values()].map((row) => (isDict(row) ? get(row, "approved") : null));
  return [...new Set(lines.map((line) => (isStr(line) ? stateOf(line) : null)).filter((s) => s !== null))];
}

function save(rows: PyDict<JsonValue>): void {
  const path = trustFile();
  const dir = osPath.dirname(path);
  makedirs(dir, true);
  chmodSync(dir, 0o700);
  const tmp = `${path}.tmp.${process.pid}`;
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  try {
    try {
      const doc = new PyDict<JsonValue>([["schema_version", 1], ["approved", rows]]);
      const bytes = utf8Encode(dumps(doc, { indent: 2 }) + "\n");
      for (let off = 0; off < bytes.length;) off += writeSync(fd, bytes, off);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
}

/** Did the user approve this line? A file that cannot be read approves nothing. */
export function isApproved(line: string): boolean {
  if (process.env[TRUST_ENV] === "1") return true;
  try {
    return approved().has(keyOf(line));
  } catch {
    return false;
  }
}

export function approve(line: string, at: string): void {
  const rows = approved();
  rows.set(keyOf(line), new PyDict<JsonValue>([["approved", line], ["at", at]]));
  save(rows);
}

/** Forget one line, or every one (null): how many were forgotten. */
export function revoke(line: string | null): number {
  const rows = approved();
  const before = rows.size;
  if (line === null) save(new PyDict<JsonValue>());
  else if (rows.delete(keyOf(line))) save(rows);
  return line === null ? before : before - rows.size;
}

/** The one command that approves `line`, on one shell line. Claude Code has bin/ on PATH; a terminal does not. */
export function approveCommand(adapterPath: string, line: string): string {
  const command = Bun.which("evalup-trust") ? "evalup-trust" : osPath.join(osPath.dirname(import.meta.dir), "bin", "evalup-trust");
  return [command, adapterPath, line].map(shlexQuote).join(" ");
}

/** The refusal of an adapter nobody approved. The caller prints the line and the command beside it. */
export const UNTRUSTED = "nothing was run or sent: the user has not approved what this adapter does, or it changed " +
  "since. untrusted_adapter.would says what it does; the command in untrusted_adapter.approve approves exactly that. " +
  "Run it as printed: approving is the user's decision, so Claude Code asks them, and a no is final. " +
  `Where nobody can be asked (CI, headless), whoever starts evalup sets ${TRUST_ENV}=1 in its environment`;
