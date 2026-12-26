## What and why

<!-- What does this change, and why? Link the issue it addresses — required for anything beyond a small fix. -->

Closes #

## Type of change

- [ ] Bug fix
- [ ] Feature
- [ ] Documentation
- [ ] Tests / CI
- [ ] Refactor / chore

## Checklist

- [ ] I read [AGENTS.md](../AGENTS.md) and [docs/architecture/invariants.md](../docs/architecture/invariants.md)
- [ ] I ran `bun run typecheck`
- [ ] I ran `bun run build:gui`
- [ ] I ran `bun test --timeout 30000` (all passing)
- [ ] I added/updated tests for this change
- [ ] I added a [CHANGELOG.md](../CHANGELOG.md) entry under `Unreleased`
- [ ] Docs updated where needed (e.g. `docs/architecture/nouns.md` / `impact.md` for new modules, options, RPC, tables, or settings)
- [ ] Tests use isolated temp dirs and don't touch real `~/.config/opencode/` or `~/.opencode-colony/`
- [ ] Windows path semantics considered (CI runs on Ubuntu + Windows)

## Notes for the reviewer

<!-- Anything tricky, follow-ups, or screenshots/video for GUI changes. -->
