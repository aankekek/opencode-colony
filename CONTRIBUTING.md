# Contributing to opencode-colony

Thanks for your interest in contributing. This guide covers local setup, where the code lives, and how pull requests are reviewed.

By participating, you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md). For security vulnerabilities, do **not** open a public issue — follow [SECURITY.md](SECURITY.md) instead.

## Prerequisites

- [Bun](https://bun.sh) on your `PATH` (`bun --version`)
- Git (needed for the `share`/`branch` workspace isolation modes)
- OpenCode Desktop 2.6.7+ — only needed to manually test the plugin/GUI; the test suite runs without it

## Development setup

```bash
git clone https://github.com/aankekek/opencode-colony.git
cd opencode-colony
bun install --frozen-lockfile
bun run typecheck   # tsc --noEmit for src/ and gui/
bun run build:gui   # typecheck the zero-build Psychoscript GUI
bun test --timeout 30000
```

To try your checkout in OpenCode Desktop, run `bun run install:plugin` and fully quit/reopen the app — see [docs/INSTALL.md](docs/INSTALL.md) for manual options and per-layer verification.

## Before you edit

Read these first — they are the contributor/agent entry points:

- [AGENTS.md](AGENTS.md) — layout, task routing, and non-negotiable rules
- [docs/architecture/invariants.md](docs/architecture/invariants.md) — rules you must not break (shell permissions, board asset allowlist, GUI settings lockstep, …)
- [docs/architecture/conventions.md](docs/architecture/conventions.md) — TypeScript, GUI, and test conventions

| Area | Location |
| --- | --- |
| Pure policy/logic | `src/core/` |
| SQLite persistence | `src/storage/` |
| Worktree/clone provisioning | `src/workspace/` |
| Host orchestration (tools, hooks, wake, monitor) | `src/runtime/` |
| HTTP board server / plan synthesis | `src/board/` |
| RPC contract and uninstaller | `src/bridge/` |
| Desktop GUI (Rune/Psychoscript) | `gui/` |
| Local Colony Board web UI | `assets/colony_board/` |
| Install/uninstall CLI | `scripts/` |
| Tests | `test/` |

## Conventions (summary)

Full details in [docs/architecture/conventions.md](docs/architecture/conventions.md); the short version:

- ESM + strict TypeScript. Relative imports use `.js` extensions (e.g. `from "../storage/db.js"`).
- Keep the domain boundaries above — pure logic in `src/core/`, persistence in `src/storage/`, host wiring in `src/runtime/`.
- GUI is zero-build CommonJS (`require("@opencode/ui")`, JSDoc `@typedef` checked by `tsc`). No bundler step.
- Tests use isolated temp directories and must never mutate a real `~/.config/opencode/` or `~/.opencode-colony/` — pass explicit `homeDir`/`tempDir`/`dbPath`.
- CI runs on both Ubuntu and Windows — keep Windows path semantics (case-insensitive roots, drive letters, CRLF) in mind.
- Touching `scripts/` or `src/bridge/uninstall.ts`? Run `bun run uninstall:dry-run`.
- Adding/renaming modules, `PluginOptions`, RPC methods, SQLite tables, or `SETTINGS_ENTRIES`? Update [docs/architecture/nouns.md](docs/architecture/nouns.md) and [docs/architecture/impact.md](docs/architecture/impact.md).

## Pull requests

1. **Open an issue first for anything larger than a small fix** — agreed scope avoids wasted work on both sides.
2. Keep PRs small and focused: one logical change per PR.
3. Add or update tests for fixes and features.
4. Run the full verification set before requesting review:

   ```bash
   bun run typecheck
   bun run build:gui
   bun test --timeout 30000
   ```

5. Add a [CHANGELOG.md](CHANGELOG.md) entry under a new/top `Unreleased` section.
6. Use conventional-commit style subjects, e.g. `fix(board): reject non-allowlisted extension`, `docs: clarify install options`.

Maintainers review for correctness, the invariants above, and test coverage. External fixes are normally **merged** (not closed-and-reapplied) so contributors get credit.

## Releases

Maintainers only: bump the version in `package.json`, document changes in `CHANGELOG.md` (Keep a Changelog format, Semantic Versioning), tag `vX.Y.Z`, and create the GitHub release.
