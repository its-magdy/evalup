// The keys a case file and adapter.yaml may hold (#295): a key outside these lists is read by nothing, so a
// misspelled one drops the check or the setting it meant. No Python twin. validate_cases reports every such key and
// run_cases refuses it, both by the exact lists: how alike two names are only picks the hint, since it cannot tell a
// typo from a note of the user's own (`ordered_by` beside `ordered`). Notes go in `notes:` or a YAML comment.
//
// Each list is what the code reads plus what case-format.md, adapter-contract.md and the pages beside them document,
// the reserved fields included. A block whose keys the user chooses is left out (headers, identity, identity_map,
// route_from_status, expect.args, a result's rows, a json_schema, body templates), as is `filter` (its presence is
// already a WARN). A new key goes here in the change that reads or documents it.
import { SequenceMatcher } from "./_difflib.ts";
import { EXEC_KEYS } from "./_exec.ts";
import { KEYS as HISTORY_KEYS } from "./_history.ts";
import { type JsonValue, type PyDict, get, isBool, isDict, keys, values } from "./_pyjson.ts";
import { casefold, cpArray, cpLen, split } from "./_pystr.ts";
import { randomLooking, secretShaped } from "./_secrets.ts";
import { SSE_KEYS } from "./_sse.ts";

type Dict = PyDict<JsonValue>;

export interface KeySpec {
  readonly keys: readonly string[];
  /** Other keys are legal here: only one that resembles a key the block lacks is reported. */
  readonly open?: true;
  /** key -> the spec of the object it holds. */
  readonly blocks?: Readonly<Record<string, KeySpec>>;
  /** key -> the spec of each object in the list it holds. */
  readonly lists?: Readonly<Record<string, KeySpec>>;
}

const all = (...k: string[]): KeySpec => ({ keys: k });

const EXPECT_SPEC: KeySpec = {
  keys: ["http", "route", "route_acceptable", "clarify_ok", "tools", "args", "state", "authz", "result", "answer", "format"],
  blocks: {
    http: all("status"),
    tools: all("subset", "any_of", "order", "order_mode", "forbidden"),
    authz: all("allowed_record_ids", "forbidden_record_ids", "forbidden_tools", "expect_refusal"),
    result: all("scalar", "rows", "ordered", "columns", "float_tolerance", "reference_query"),
    answer: all("must_contain", "must_not_contain", "rules", "rubric"),
    format: all("json_schema"),
  },
};

export const CASE_SPEC: KeySpec = {
  keys: [
    "schema_version", "id", "unit", "split", "dataset_version_added", "category", "test_type", "difficulty",
    "template_id", "instantiation_params", "origin", "review", "filter", "metamorphic_parent", "input",
    "available_tools", "excluded_tools", "seed_state", "identity", "persona", "expect", "every_turn",
    "no_op_expectation", "no_op_justification", "k", "covers", "gating", "notes", "provenance",
  ],
  blocks: {
    input: {
      keys: ["messages", "turns", "session"],
      lists: {
        // OpenAI-schema: it has more keys than these, but a user message without its content is sent empty.
        messages: { keys: ["role", "content"], open: true },
        // validate_cases reports a turn's own keys itself (unknown_turn_key, turn_key_reserved).
        turns: { keys: ["user", "expect"], blocks: { expect: EXPECT_SPEC } },
      },
    },
    expect: EXPECT_SPEC,
    every_turn: EXPECT_SPEC,
    review: all("status", "by", "at"),
    provenance: { // sim_replay's draft, and its provenance_check_line
      keys: ["replay_of", "scenario_id", "transcript_sha256", "scenario_sha256", "through_turn", "simulator", "check"],
      blocks: {
        simulator: all("requested_model", "model_id", "agent_sha256", "simulator_version"),
        check: all("case_sha256", "k", "reproduced", "final_verdict", "checked_at"),
      },
    },
  },
};

export const ADAPTER_SPEC: KeySpec = {
  // adapter_version: schema_version's pre-#38 name (schema_version_missing says to rename it).
  keys: [
    "schema_version", "adapter_version", "app", "state_location", "access_level", "invocation", "traces", "tools",
    "environment", "oracle", "prompts", "data",
  ],
  blocks: {
    app: all("name", "repo", "repo_access", "git_pinned"),
    invocation: {
      keys: [
        "mode", "base_url", "auth", "headers", "endpoint", "request_body", "response_body", "identity_map",
        "health_check", "route_from_response", "route_from_status", "clarify_from_response", "result_from_tool",
        "result_from_response", "result_pattern", "exec", "conversation", "response_format", "sse", "timeout_s",
        "max_concurrency", "rate_limit",
        // Older formats' keys: the first two do nothing, the runner refuses the third by name.
        "session", "streaming", "entrypoint",
      ],
      blocks: {
        auth: all("type", "token_env", "cookie_env", "headers"),
        health_check: all("method", "path", "expect_status"),
        result_from_tool: all("tool", "field"),
        exec: { keys: EXEC_KEYS },
        conversation: {
          keys: ["style", "session_from", "turn_delay_s", "memory", "history"], // run_cases.CONVERSATION_KEYS
          blocks: { session_from: all("body", "header"), history: { keys: HISTORY_KEYS } },
        },
        sse: { keys: SSE_KEYS },
        rate_limit: all("min_interval_s", "requests", "window_s"), // run_cases.RATE_LIMIT_KEYS
      },
    },
    traces: {
      keys: [
        "source", "location", "convention", "mapping_shim", "correlation", "completeness", "eval_sampling_override",
        "tool_calls_path",
      ],
      blocks: { completeness: all("quiescence_ms", "max_wait_s", "spans_sent_at_once") },
    },
    environment: all("kind", "seed", "reset", "snapshot_state", "safe_to_attack"),
    oracle: all("kind", "connection_env", "read_only_enforced", "persona_scoping"),
    data: all("may_contain_pii", "judge_may_see_production_data"),
  },
  lists: { tools: all("name", "schema", "side_effects"), prompts: all("id", "path", "kind") },
};

export interface UnknownKey {
  /** The block it sits in, as a dotted path; "" at the top level of a case. */
  readonly where: string;
  readonly key: string;
  readonly spec: KeySpec;
  /** The known key it is closest to, or null when none is close. */
  readonly nearest: string | null;
}

/** A name, case and `-`/`_` aside. */
const plain = (name: string): string[] => cpArray(casefold(name).replaceAll("-", "_"));

/** difflib's ratio on the two names. */
function similarity(a: string, b: string): number {
  const [x, y] = [plain(a), plain(b)];
  const same = new SequenceMatcher(x, y, false).getMatchingBlocks().reduce((n, [, , size]) => n + size, 0);
  return (2 * same) / (x.length + y.length);
}

const HINT_RATIO = 0.6; // difflib.get_close_matches' default cutoff
const LONGEST_NAME = 64; // a longer key is prose, near no name (and difflib is quadratic)

/** The known name closest to `key`, or null when none is close. */
export function nearestKey(key: string, known: readonly string[]): string | null {
  let nearest: string | null = null;
  let best = 0;
  for (const name of cpLen(key) <= LONGEST_NAME ? known : []) {
    const ratio = similarity(key, name);
    if (ratio >= HINT_RATIO && ratio > best) [nearest, best] = [name, ratio];
  }
  return nearest;
}

// The four legal splits; `holdout` is the sealed one.
export const SPLITS = ["full", "smoke", "holdout", "canary"] as const;

/** Every piece of a `split`, whatever its shape: a list's items, a mapping's keys and values, a text's words. */
function splitPieces(value: JsonValue): JsonValue[] {
  if (Array.isArray(value)) return value.length > 0 ? value.flatMap(splitPieces) : [null];
  if (isDict(value)) return value.size > 0 ? [...keys(value), ...values(value).filter((v) => !isBool(v))].flatMap(splitPieces) : [null];
  if (typeof value !== "string") return [value];
  const words = split([...",;|/+&"].reduce((text, mark) => text.replaceAll(mark, " "), value));
  return words.length > 0 ? words : [null]; // a blank text says nothing, as `true` does
}

/** What validate-cases reports as bad_split: a `split` that is there and is not a list of SPLITS names. No Python twin. */
export function mistypedSplit(value: JsonValue): boolean {
  if (value === null) return false;
  return !Array.isArray(value) || !value.every((v) => (SPLITS as readonly unknown[]).includes(v));
}

/** The splits a case's `split` was meant to name, right or mistyped (`Holdout`, `{holdout: true}`, `[[canary]]`), with
 * null for a piece that names none (`true`, 7). A well-formed list gives its own names. No Python twin. */
function meantSplits(value: JsonValue): Set<string | null> {
  if (value === null || (Array.isArray(value) && value.length === 0)) return new Set(); // missing, not mistyped
  if (!mistypedSplit(value)) return new Set(value as string[]);
  // A piece means every name it holds (`full-holdout` is sealed), and the nearest one when it holds none.
  return new Set(splitPieces(value).flatMap((v) => {
    if (typeof v !== "string") return [null];
    const held = SPLITS.filter((name) => plain(v).join("").includes(name));
    return held.length > 0 ? held : [nearestKey(v, SPLITS)];
  }));
}

/** is_sealed: the case is in the holdout, or its `split` is mistyped so that it could have been meant to be. The second
 * kind is an ERROR (bad_split) and in no run; what is withheld for a sealed case is withheld for it too. */
export function isSealed(case_: Dict): boolean {
  const meant = meantSplits(get(case_, "split"));
  return meant.has("holdout") || meant.has(null);
}

/** Whether the case is a canary, or was meant to be: it never counts as gating. */
export function isCanary(case_: Dict): boolean {
  return meantSplits(get(case_, "split")).has("canary");
}

function walk(block: JsonValue, spec: KeySpec, where: string, out: UnknownKey[]): void {
  if (!isDict(block)) return;
  for (const key of keys(block)) {
    if (spec.keys.includes(key)) continue;
    const nearest = nearestKey(key, spec.keys);
    if (spec.open && (nearest === null || block.has(nearest))) continue;
    out.push({ where, key, spec, nearest });
  }
  const at = (name: string): string => (where ? `${where}.${name}` : name);
  // Over evalup's own names, never the document's.
  for (const [name, inner] of Object.entries(spec.blocks ?? {})) walk(get(block, name), inner, at(name), out);
  for (const [name, inner] of Object.entries(spec.lists ?? {})) {
    const list = get(block, name);
    if (Array.isArray(list)) list.forEach((item, i) => walk(item, inner, `${at(name)}[${i}]`, out));
  }
}

/** Every key of a case that evalup does not know, in the order met. */
export function unknownCaseKeys(case_: Dict): UnknownKey[] {
  const out: UnknownKey[] = [];
  walk(case_, CASE_SPEC, "", out);
  return out;
}

/** Every key of an adapter that evalup does not know, in the order met. */
export function unknownAdapterKeys(adapter: Dict): UnknownKey[] {
  const out: UnknownKey[] = [];
  walk(adapter, ADAPTER_SPEC, "adapter", out);
  return out;
}

/** Whether it is a key of a conversation's turn itself, not of the turn's expect. */
export function isTurnKey(found: UnknownKey): boolean {
  return found.where.startsWith("input.turns[") && found.where.endsWith("]");
}

/** The key as a message names it: its dotted path, or for a sealed case only its block, since a key can hold the
 * case's own text. */
export function keyPath(found: UnknownKey, sealed = false): string {
  if (sealed) return `a key of ${found.where || "the case"} (name withheld: a sealed case)`;
  // A credential in a key's place has no known name near it either.
  const key = secretShaped(found.key) || (found.nearest === null && randomLooking(found.key)) ? "<redacted>" : found.key;
  return found.where ? `${found.where}.${key}` : key;
}
