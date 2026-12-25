## What and why

<!-- What changes, and the reason. The commit messages carry the reasoning
     long-term, so say it there too. -->

## Checks

<!-- evalup/CONTRIBUTING.md, "The checks". CI runs them too; tick what
     you ran locally. -->

- [ ] `bun run typecheck && bun run lint:ts && bun run test` (from `evalup/`)
- [ ] `uv run --group dev ruff check --config ruff.toml .` (from `evalup/`; the pinned ruff)
- [ ] I have read and run this change myself and can answer questions about it
      (AI help is welcome)

## Scope

- [ ] Does not change what a scorer's number means or add a layer without
      evidence from a live app (changes to how evalup reaches an app are fine)
- [ ] `evalup/CHANGELOG.md` updated if users would notice the change
