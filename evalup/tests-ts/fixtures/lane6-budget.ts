// The token count context_budget.test.ts and prose_budget.test.ts share (stage 6, lane 6), ported from
// tests/_fx_budget.py: words (Python's str.split(), whitespace by Python's rule) x 1.33.
import { join } from "node:path";
import { readText, split } from "../../scripts/_pystr.ts";
import { ROOT } from "../support/proc.ts";

export const TOKENS_PER_WORD = 1.33;

/** `len((ROOT / rel).read_text(encoding="utf-8").split()) * TOKENS_PER_WORD`. */
export function tokens(rel: string): number {
  return split(readText(join(ROOT, rel))).length * TOKENS_PER_WORD;
}
