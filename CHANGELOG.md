# Changelog

All notable changes to opencode-colony are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.2] - 2027-01-02

### Changed

- Removed the tracked `plan.md` and ignored local planning files (#13).

### Fixed

- Workspace rollback no longer removes sibling worktrees after a failed provisioning attempt, and cleanup root matching canonicalizes alias/8.3 paths (#6).
- Uninstall config cleanup matches only exact Colony package roots, preserving unrelated plugins in renamed checkouts, `file:` URLs, and mixed plugin registrations (#7).
- Uninstall execution re-reads configs after preview, preserving post-preview edits (comments, formatting, new settings, non-UTF-8 bytes) and using non-overwriting backups (#8).
- Colony teardown drains in-flight prompt dispatches, reconciles late members, and guards stale child sessions and exit events so workers cannot spawn after completion (#9).
- Sharded workers now have plan units assigned before prompts open, with assigned tasks released on kill or completion (#10).
- Monitor now invalidates stale verifier passes from legacy system workers and reserves the `system` member name for new workers (#11).
- Verifiers now receive channel-specific remedies for handoffs on unread channels, and verification is rechecked automatically after subscribing a verifier (#12).
- The Colony panel now keeps its loading placeholder until the cold embed is ready instead of showing a first-open blank panel, and cleans up pending refresh/watchdog state across board switches and disposal (#14).
- Coordinator lifecycle now uses a per-session lock plus durable SQLite lease/epoch/heartbeat fencing, ready-gated initialization with rollback, dispatch gating, stale-settlement reconciliation, and typed orphan reclamation so stale exits cannot clobber successor colonies; existing board databases migrate in place (#15).

## [0.3.1] - 2026-12-28

### Fixed

- Isolated `share` and `branch` workers now explicitly call `ctx.session.move` after `ctx.session.create` (matching the `fork` path) so they open in their provisioned worktree/clone on OpenCode 2.6.7+, where `location` is ignored when `parentID` is set (#5).
- `cleanupMemberWorkspace` now preserves dirty `share` worktrees (including untracked files and failed git status inspections), Git `branch` clones, and non-Git `branch` copies by default during `kill` and `complete` teardown instead of force-deleting uncommitted or unmerged work; `force: true` is reserved for pre-work rollback/orphan recovery, and `kill`/`complete` report `preserved_workspaces`.
- Updated coordinator, isolated worker, and auto-verifier prompts/notifications to cover committing changes, integrating isolated branches before final verification/completion, and pointing `@verifier` at isolated worker workspaces.

## [0.3.0] - 2026-12-27

### Added

- Recommended role models now resolve in-catalog with an `opencode-go` → `opencode` → BYOK cascade; friendly model names are preserved across catalog, RPC and `/api/colony`.
- Colony Control distinguishes inherited session models from saved role models and adds a one-click **Save Suggested Defaults** action.
- Animated composer bee and dedicated icons for buzzing, dozing, verification, verdicts, quota pauses and stalls; the accessible title exposes active workers, plan progress and verifier status, and reduced-motion is honored. Verification task progress is shared with the Board.
- Refreshed Colony logo and pixel bee sprites across the Desktop and Web Board UI.
- `autoSpawnVerifier` is persisted in `workspace-policy.json` across restarts.
- Board improvements: GFM verification tables, protected inline-code spans, automatic paging for `#seq` citations beyond the 500-message window, `stopped` state styling, subscribed non-self unread counts, and `activityKind`/`wait_since` metadata for thinking and wait indicators.
- Installer/uninstaller now back up commented `.jsonc` configs, prune worktrees across all repos on global uninstall, and show platform-aware locked-file hints.

### Changed

- `POST /api/role-models` validates against the live catalog, emits `emitColonyChanged`, and caches model listings with a short TTL.
- Board server default `stallTimeoutMs` now matches the 180s runtime default.
- Removed the tracked `colony-smoke-linux.txt` artifact and ignored `colony-smoke-*.txt`.

### Fixed

- Workspace: materialize the working tree in Git `branch` mode; preserve subdirectory working directories for monorepo `share`/`branch` workers; fix Windows 8.3 short-path handling.
- Security/policy: route all read-only role tool calls through the allowlist (including MCP/unknown tools) and block `narrator` from `post_message`.
- Wake/coordination: scan unread coordinator handoffs once all workers go idle; make `[done]` detection fence/blockquote-aware and punctuation-tolerant; prevent duplicate incremental `[verify]` posts after non-fail verifier summaries; reclaim zombie `working` workers past threshold and clean up waiters/quota timers.
- Kill/spawn: pre-validate all kill targets atomically, normalize RPC handles, cancel quota timers and wake the idle coordinator; validate saved `roleModels` fallback on variant-only spawns; post a `[system]` rollback notice when multi-shard `add` fails.
- Models/session: restore the pre-colony coordinator session model on complete/stop/exit; preserve friendly model names in `listAvailableModels`, `getRoleConfig` and `/api/colony`.
- GUI/board: compute authoritative `verifierStatus` on the RPC snapshot and align `gui/state.js`; short-circuit unchanged `setMemberState` writes and duplicate `member_state` events; handle `URL` inputs in the preload fetch shim and enforce the asset directory separator.
- Tests: expanded coverage across 15 test files for recommended models, workspace/Windows paths, security/policy, wake/verdict, board contracts/server/UI, GUI defaults and RPC.

### Documentation

- README and architecture/tab-integration docs updated for the composer pill, verification status, policy persistence and board contracts.
- Added `plan.md` with the repository review and bug/improvement plan.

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

[0.3.2]: https://github.com/aankekek/opencode-colony/releases/tag/v0.3.2
[0.3.1]: https://github.com/aankekek/opencode-colony/releases/tag/v0.3.1
[0.3.0]: https://github.com/aankekek/opencode-colony/releases/tag/v0.3.0
[0.2.0]: https://github.com/aankekek/opencode-colony/releases/tag/v0.2.0
[0.1.0]: https://github.com/aankekek/opencode-colony/releases/tag/v0.1.0
