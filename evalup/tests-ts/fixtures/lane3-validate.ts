// validate_cases' subprocess fixtures (stage 6, lane 3), ported from the Python suite's ValidateTest: the script is
// run as a REAL subprocess because its contract with the calling skill is argv + stdout JSON + exit code, not an API.
// Shared by validate_cases_b.test.ts and validate_cases_c.test.ts.
import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JSONDecodeError, type JsonValue, type PyDict, dumps, loads } from "../../scripts/_pyjson.ts";
import { assertEqual, assertIn, assertIsNotNone, assertNotIn } from "../support/assert.ts";
import { SCRIPTS, cli, run } from "../support/proc.ts";
import { pd, update } from "../support/runner.ts";

export const SCRIPT = join(SCRIPTS, "validate_cases.py");

type Dict = PyDict<unknown>;

export async function runValidate(argv: string[], stdin?: string): Promise<[number, JsonValue | null, string]> {
  const proc = await run([...cli(SCRIPT), ...argv], stdin === undefined ? {} : { input: stdin });
  let payload: JsonValue | null;
  try {
    payload = loads(proc.stdout);
  } catch (err) {
    if (!(err instanceof JSONDecodeError)) throw err;
    payload = null;
  }
  return [proc.code, payload, proc.stderr];
}

const LAYERS = ["routing", "tool_selection", "trajectory", "execution", "authz", "answer_quality"];

/** ALL_LAYERS_ENABLED, the wrapped profile form (a fresh copy each call). */
export function allLayersEnabled(): Dict {
  return pd({ capability_matrix: Object.fromEntries(LAYERS.map((l) => [l, { enabled: true }])) });
}

/** good_case(case_id, **overrides): a minimal case with exactly one real graded assertion. Every fixture is this
 * case plus the one defect under test, so a finding can only come from that defect. `split`, `test_type` and the
 * template pair are here because they are REQUIRED: a fixture that omits a required field would make every test
 * assert two findings and hide the one it is about. An override keeps an existing key's place. */
export function goodCase(caseId = "billing-happy-0000abcd", overrides: Record<string, unknown> | Dict = {}): Dict {
  const c = pd({
    schema_version: 1,
    id: caseId,
    category: "happy",
    split: ["full"],
    test_type: "MFT",
    template_id: "invoice_lookup",
    instantiation_params: { customer: "acme" },
    input: { messages: [{ role: "user", content: "hi" }] },
    expect: { answer: { must_contain: ["invoice"] } },
    no_op_expectation: "fail",
    gating: true,
    review: { status: "accepted", by: "mohamed" },
  });
  return update(c, overrides);
}

/** conversation(case_id, turns=None, **overrides): good_case as a two-turn conversation, final checks on the
 * top-level expect. */
export function conversation(caseId = "c-convo-0001", turns: unknown[] | null = null,
  overrides: Record<string, unknown> = {}): Dict {
  const c = goodCase(caseId, overrides);
  c.set("input", pd({ turns: turns ?? [
    { user: "show me the licences for the Cairo team", expect: { route: "licences" } },
    { user: "only the expired ones" },
  ] }));
  return c;
}

/** `next(f for f in payload["findings"] if f["code"] == code)`, which raises when there is none. */
export function findingOf(payload: JsonValue | null, code: string): PyDict {
  const f = findingsOf(payload).find((x) => x.get("code") === code);
  if (f === undefined) throw new Error(`StopIteration: no ${code} finding`);
  return f;
}

export function findingsOf(payload: JsonValue | null): PyDict[] {
  return (payload as PyDict).get("findings") as PyDict[];
}

export interface ValidateFixture {
  readonly tmp: string;
  writeJson(name: string, obj: unknown): string;
  /** --capabilities is required, so an all-enabled matrix is supplied unless the test is about that flag itself
   * (defaulting to --no-capabilities would put a capabilities_unchecked WARN in every other test's findings). */
  validate(cases: unknown, ...extra: string[]): Promise<[number, JsonValue | null, string]>;
  codes(payload: JsonValue | null): string[];
  assertFinds(code: string, cases: unknown, extra?: string[], severity?: string): Promise<PyDict>;
}

/** ValidateTest: a temp directory per test, and its helpers. */
export function validateFixture(): ValidateFixture {
  let tmp = "";
  const fx: ValidateFixture = {
    get tmp() {
      return tmp;
    },
    writeJson(name, obj) {
      const p = join(tmp, name);
      writeFileSync(p, dumps(pd(obj)));
      return p;
    },
    async validate(cases, ...extra) {
      let argv = [...extra];
      if (!argv.some((a) => a.startsWith("--capabilities") || a === "--no-capabilities")) {
        argv = [...argv, "--capabilities", fx.writeJson("all-enabled.json", allLayersEnabled())];
      }
      return runValidate(["--cases", fx.writeJson("cases.json", cases), ...argv]);
    },
    codes(payload) {
      return findingsOf(payload).map((f) => f.get("code") as string);
    },
    async assertFinds(code, cases, extra = [], severity = "ERROR") {
      const [rc, out, err] = await fx.validate(cases, ...extra);
      assertNotIn("Traceback", err, err);
      assertIsNotNone(out, err);
      assertIn(code, fx.codes(out), `expected ${code}, got ${dumps(fx.codes(out))}`);
      const finding = findingOf(out, code);
      assertEqual(finding.get("severity"), severity);
      assertEqual(rc, severity === "ERROR" ? 1 : 0);
      return finding;
    },
  };
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-validate-"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));
  return fx;
}

/** #100: signatures that name a person but carry another's word. */
export const RELAYED_SIGNERS = [
  "billing-owner (delegate: Fable, 2026-11-22)",
  "billing-owner (delegated to a subagent)", "billing-owner, delegation",
  "billing-owner (relayed)", "billing-owner, relayed",
  "billing-owner by proxy", "Fable on behalf of billing-owner",
  "opus", "Sonnet 4.5", "haiku", "grok-4.7", "llama-3", "Mistral",
  "gemma", "qwen2", "llama3.1", "gpt4", "DeepSeek", "codex", "o3-mini",
  "Kimi", "gpt4o", "gpt4o-mini", "chatgpt4o", "claude3.5", "o3mini",
  "mixtral8x7b", "billing-owner (subagent)", "billing-owner (via subagents)",
  "billing-owner (delegating)", "billing-owner (relaying)",
  "billing-owner (proxied)", "billing-owner (on-behalf)",
];
/** ...and people's names that merely contain those letters. */
export const HUMAN_SIGNERS = [
  "billing-owner", "billing-owner (product lead)",
  "Aisha (2026-11-22)", "Delegato", "Grokowski", "Haikuson",
  "Opusz", "Relayne", "Relay Smith", "Nora (tier o1)",
  "priority o3",
];

/** a_rule(rule_id, **overrides): a complete rule entry (#25): quote, source, date, status. */
export function aRule(ruleId: unknown = "refund-cap", overrides: Record<string, unknown> = {}): Dict {
  const rule = pd({
    id: ruleId, rule: "never promise a refund above the total", quote: "Refunds never exceed the order total.",
    source: "docs/policy.md §Refunds", date: "2026-11-01", status: "confirmed", confirmed_by: "billing-owner",
  });
  return update(rule, overrides);
}
