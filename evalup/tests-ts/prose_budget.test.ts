// The prose budget (#42 item 3): the two long documents stay short. Ported from tests/test_prose_budget.py (stage
// 6, lane 6).
//
// `docs/runner-contract.md` holds the runner's rules only; why a rule exists goes in the commit message that makes
// it, and git history carries it. On 2026-11-22 it was trimmed from ~19.8k tokens to ~14.3k.
//
// `CHANGELOG.md` says what each release contains, briefly. A released section is capped; `[Unreleased]` is not,
// because it collects entries between releases, and the release commit condenses it under the cap when it becomes
// the dated section (CONTRIBUTING.md, "A release is one commit"). The long-form pre-release notes are at the v0.1.0
// tag.
//
// Tokens are counted as in context_budget.test.ts: words x 1.33.
import { describe, test } from "bun:test";
import { join } from "node:path";
import { pyRound } from "../scripts/_pynum.ts";
import { MULTILINE, compile } from "../scripts/_pyre.ts";
import { cpLen, cpSlice, readText, split } from "../scripts/_pystr.ts";
import { tokens } from "./fixtures/lane6-budget.ts";
import { ROOT } from "./support/proc.ts";
import { assertEqual, assertGreater, assertLessEqual, subTests } from "./support/assert.ts";

const CONTRACT = "docs/runner-contract.md";
const CONTRACT_BUDGET_TOKENS = 15_000;
const RELEASE_SECTION_BUDGET_TOKENS = 2_000;

const SECTION = compile(String.raw`^## \[([^\]]+)\]`, MULTILINE);

/** name -> section text, in the file's order (a Map keeps insertion order, as the Python dict did). */
function changelogSections(): Map<string, string> {
  const text = readText(join(ROOT, "CHANGELOG.md"));
  const heads = [...SECTION.finditer(text)];
  const out = new Map<string, string>();
  heads.forEach((m, i) => {
    const next = heads[i + 1];
    out.set(m.group(1) as string, cpSlice(text, m.start(), next === undefined ? cpLen(text) : next.start()));
  });
  return out;
}

describe("TestProseBudget", () => {
  test("test_runner_contract_is_within_budget", () => {
    assertLessEqual(pyRound(tokens(CONTRACT)), CONTRACT_BUDGET_TOKENS,
      "the runner contract holds rules; move the rationale into the commit message");
  });

  test("test_changelog_keeps_an_unreleased_section_first", () => {
    const names = [...changelogSections().keys()];
    assertEqual(names[0], "Unreleased");
    assertGreater(names.length, 1, "no released section");
  });

  test("test_each_released_section_is_within_budget", async () => {
    const released = [...changelogSections()].filter(([name]) => name !== "Unreleased");
    await subTests(([name]) => `release=${name}`, released, ([, body]) => {
      assertLessEqual(pyRound(split(body).length * 1.33), RELEASE_SECTION_BUDGET_TOKENS,
        "a released CHANGELOG section says what the release contains, briefly; the detail is in git history");
    });
  });
});
