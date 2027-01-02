# Design history

Old design documents, kept in full. **Nothing here is a rule.** They say why a
part of evalup was built the way it was, what was weighed and dropped, and
what was proposed and not built. They include proposals, may contradict
themselves or each other, and may not match the code.

The live rules are in `evalup/docs/`, above all
[runner-contract.md](../evalup/docs/runner-contract.md), and in
[CONTRIBUTING.md](../evalup/CONTRIBUTING.md). This folder sits outside
`evalup/` on purpose, so installing the plugin does not copy it.

All four came out of `evalup/docs/`, under the same file name:

| File | Live rules now |
|---|---|
| [judge-run.md](judge-run.md) | [evalup/docs/judge-run.md](../evalup/docs/judge-run.md), same section numbers |
| [multi-turn.md](multi-turn.md) | [evalup/docs/multi-turn.md](../evalup/docs/multi-turn.md), same section numbers |
| [traces-jaeger.md](traces-jaeger.md) | [evalup/docs/traces-jaeger.md](../evalup/docs/traces-jaeger.md), same section numbers |
| [concurrency.md](concurrency.md) | none: a proposal (#30), not built. Runs are serial |

Each file is the document as it stood when it moved (2027-01-02, #324), plus a
banner and links changed so they still resolve. Its earlier history is in git:
`git log --follow design-history/<file>`.
