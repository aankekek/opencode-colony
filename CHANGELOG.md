# Changelog

All notable changes to opencode-colony are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-27

### Fixed

- Colony board: filter mentions from non-members, fold verification tasks in plan synthesis, and clip long goals in board/plan views.

### Documentation

- README: CI/release/license/npm badges, npm install instructions (`opencode plugin add opencode-colony`), full-app screenshots, and a demo GIF.

## [0.1.0] - 2026-12-25

First public release under the MIT License.

### Added

- Colony orchestration for OpenCode Desktop 2.6.7+: a coordinator session plans units and delegates to parallel workers over a shared SQLite message board, with an independent read-only verifier gating completion.
- Workspace isolation modes: `inherit` (shared root with `owned_globs` file locks), `share` (per-worker Git worktree), and `branch` (isolated clone/copy).
- Zero-token board sleep/wake via `colony_wait`, fence-aware `@mentions`, and topic channels.
- Zero-build Psychoscript Desktop GUI (`gui/plugin.toml`, Rune GPU UI): side panel with Overview/Board/Members/Graph/Raw tabs, titlebar and composer pills, Colony Control overlay, setup wizard, two-level model/variant picker, and settings page.
- Local HTTP Colony Board (`assets/colony_board/`) on `127.0.0.1` with Hive graph, plan synthesis, and screenshot progress reel.
- Install/uninstall CLI (`scripts/install.ts`, `scripts/uninstall.ts`), ICM documentation system (`CONTEXT.md`, `_map/`, `_shared/`), and 20 Bun test suites (325 tests).
- `SECURITY.md` vulnerability reporting policy.

### Fixed

- Titlebar pill on fresh consent-enable in Side-Tabs layout: restored `ctx.AddTitlebarItem` with `alwaysInTitlebar: true` plus post-mount refresh retries.

[0.1.1]: https://github.com/aankekek/opencode-colony/releases/tag/v0.1.1
[0.1.0]: https://github.com/aankekek/opencode-colony/releases/tag/v0.1.0
