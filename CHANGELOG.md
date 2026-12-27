# Changelog

All notable changes to opencode-colony are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-27

### Added

- Colony shell auto-approval (Turbo) is now enabled by default for fresh workspaces; explicit deny/opt-out settings still take precedence.
- Published to npm as `opencode-colony` (install: `opencode plugin add opencode-colony`) and community health files (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, issue/PR templates).

### Changed

- Static per-role shell policies are preserved when the Turbo override is unset.
- Default `maxWorkers` raised to 10 (configurable).

### Fixed

- Board/plan: filter mentions from non-members, fold verification tasks in plan synthesis, clip long goals, scope member resolution to the selected colony, and derive unassigned verification status from fresh verifier PASS.
- Monitor/wake: resolve killed member roles; ignore system/observer posts in `hasFreshVerifierPass`; stop direct stall re-pings waking the coordinator on tick 1; don't advance `lastWakeSeq` on `post_message`; serialize auto-verifier spawn.
- Verification gating: gate verification tasks on a fresh PASS, deduplicate concurrent `ensureCoordinator` calls, and use CommonMark fenced-block stripping in verdict parsing.
- GUI/dialogs: monotonic generation tokens for dismiss guards and embed creation; invalidate in-flight refresh on session switch/exit/pin; clear `config`/`draftModels` on control-dialog open and commit applied models incrementally; gate store reset on actual uninstall execution; surface null/rejection errors; check `completeColony` ok flag; recover cleanly from closed embed state with Retry Web View.
- Board server/assets: align API payload aliases, `via_channel` resolution, `systemAttention` fields, and role checks; harden raw-message loading/history ingest; wake hidden poll on iframe resize and gate `PRELOAD_JS` sidecar on the host bridge; load progress-reel frames via authenticated fetch without leaking the token; serve narrator frames from a single-use endpoint with isolated CSP; keep the verifier role as a team member.
- Runtime/workspace/tools: rollback partial workspaces on provision failure and clone the git top-level for subdirectories; move forked sessions to the provisioned workspace with model/role permissions applied; serialize colony `add` per colony and harden rollback cleanup; close cleanup leaks in `session.deleted` and colony completion; track active write/shell calls through kill quiescence; normalize the model-switch lock key and guard killed races.
- Hooks: guard policy hooks and the event stream against a closed DB after uninstall; preserve quota pauses and stopped state on idle.
- Uninstall/RPC/security: probe board `/preload.js` on origin without leaking the token; reject unknown categories and strip `removeSource` in `executeUninstall`; prevent deleting the main repo or external worktrees; normalize Windows worktree paths (incl. 8.3 short paths via native realpath); extract `apply_patch` Move-to/git-rename headers; walk dangling symlink targets component-by-component and reject cycles.
- Channels/storage: unified channel normalization; allow member state/wait updates to clear activity fields to null.
- RPC: prevent the `setRoleModel` coordinator fallback from switching non-coordinator sessions.

### Documentation

- README: CI/release/license/npm badges, npm install instructions, full-app screenshots, and a demo GIF.
- Linux colony GUI smoke marker test.

### Tests

- Added coverage for the Turbo default, board contract, wake/monitor behavior, and policy/security paths (432+ tests passing).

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

[0.2.0]: https://github.com/aankekek/opencode-colony/releases/tag/v0.2.0
[0.1.0]: https://github.com/aankekek/opencode-colony/releases/tag/v0.1.0
