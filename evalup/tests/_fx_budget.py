"""The token count test_context_budget.py and test_prose_budget.py share (stage
6, lane 0).

Moved here from test_context_budget.py, unchanged, so that no test_*.py
imports another test_*.py (tests-ts/stage6-ledger.test.ts enforces it). Not
a test module. Deleted by stage 6's lane Z.
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


TOKENS_PER_WORD = 1.33


def tokens(rel):
    return len((ROOT / rel).read_text(encoding="utf-8").split()) \
        * TOKENS_PER_WORD
