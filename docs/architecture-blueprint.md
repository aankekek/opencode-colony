# Antigravity Colony Mode 1:1 Blueprint for OpenCode v2

High-level parity specification. For the live file-level architecture, nouns, execution flows, and change-impact table, see [../_map/CONTEXT.md](../_map/CONTEXT.md).

## 1. Core Tools (4 Primitives)
- `colony`:
  - `status`: list every member, model + variant, workspace, channels, state (`waiting`, `working`, `stopped`, `killed`), locks, and unit coverage counts.
  - `models`: list available providers, models, and supported `variant` values for manual selection.
  - `plan`: record the independent unit list into `colony_tasks`.
  - `add`: spawn a worker (or sharded group via `n` / `tasks`), optionally with `model`, `variant`, `workspace` (`inherit` | `share` | `branch`), `fork`, `channels`, `owned_globs`, and `task_ids`.
  - `model`: switch a `waiting` worker (or coordinator) to another `model` / `variant` in-place while preserving conversation history.
  - `kill`: permanently terminate a worker and clean up its workspace (with 60s lock grace for non-quiescing sessions).
  - `title`: name the colony.
  - `channel`: `create` | `subscribe` | `unsubscribe` | `list` | `archive`.
  - `claim`: reserve non-overlapping file globs in `workspace:"inherit"`.
  - `complete`: end the colony, tear down children/workspaces/locks (coordinator only).
- `post_message`: post `text` (optionally to `channel`) with `@name`, `@prefix`, `@all`, `@#channel` wakeups and `mark_done`.
- `read_board`: read append-only `#seq` posts (`since`, `limit`, `channel`, `status`) and advance `last_read_seq` cursors.
- `colony_wait`: sleep at 0 tokens until woken (`since`, `mentions_only`), guarded by `colony_park_guard`.

## 2. Manual Model & Variant Selection
- Never auto-select models or variants unless the user specifies them (default inherits coordinator's model + variant).
- Supported via `colony{action:"models"|"add"|"model"}`, `/colony-models`, the Board **Members** tab, the Desktop GUI **two-level model picker** (`gui/model_picker.js`), and `options.roleModels`.

## 3. Isolation, Policy & Turbo Shell Mode
- `workspace`: `"inherit"` | `"share"` (Git worktree) | `"branch"` (isolated clone or bounded `.colony-dircopy`).
- `fork`: `"<member>"` | `"coordinator"` to branch a new worker from warm conversation history.
- Sharded spawning: `n` copies or `tasks` array → `<name>-1`..`<name>-<k>`, group addressing `@<name>` and `kill{name:"<name>"}`.
- Worker-spawned helpers: workers can `add` helpers and `kill`/`model` only helpers they added.
- Multi-channel board: `main` + `#area` channels, `@#channel` cross-channel wakeups.
- Opt-in shell widening (`overrideShellAllow: true`) plus workspace-persisted GUI toggles in `workspace-policy.json` (`autoAllowShell` Turbo mode and `autoSpawnMonitor`).

## 4. Roles, Desktop GUI & Realtime Board UI
- `@monitor`: timer-based stall watchdog (`src/runtime/monitor.ts`), cites `#seq`, re-pings unanswered `@mentions`, emits `[coverage]` nudges, and can be auto-spawned via `autoSpawnMonitor`.
- `@verifier`: read-only role with incremental and final auto-verification gates (`PASS`/`FAIL` verified by role identity).
- `@narrator`: read-only role type reserved in the schema/policy, **not** auto-spawned; Overview/Hive relies on `synthesizeColonyPlan()` (`src/board/plan-synthesis.ts`) unless external `plan.json` / `view.json` / `view.html` exist.
- **Desktop Psychoscript GUI (`gui/`):** zero-build Rune GPU UI (`local.opencode-colony` RPC bridge, split-pane hosting via `preferSplitPane`, titlebar/composer pills, bottom strip, Settings page, dialogs, two-level model picker).
- **Colony Board Web UI (`assets/colony_board/`):** Overview, Board feed (`#seq` pills, unread divider, filters), Members tab, Graph/Hive view (with replay + GIF export), Raw tab.

## Verified Antigravity Compiled Parity & Limits (`language_server.exe`)

Static binary analysis of Antigravity's `language_server.exe` (`exa.cortex.native_colony`, Go 1.28) verified the following compiled constants and behaviors:

- **Board & tool limits:** `60` posts/min steady `1.0/s` rate limit, `65,536` bytes max post, `262,144` bytes max brief, `1,024` bytes max channel topic (no `@` or newlines), `1–24` char channel names (`[a-z][a-z0-9-]{0,23}`), reserved `^(narrator|monitor)(?:-\d+)?$` member names.
- **Guards & notifications:** `colony_park_guard` blocks parking past unread posts; `post_message` warns on unknown/archived `@#channel` mentions; quota pauses/resumes emit `[quota]` board notices; `n` must match `len(tasks)` when both are passed.
- **Non-git `workspace:"branch"`:** Bounded directory copy with fork marker (`.jetski-dircopy` in Antigravity, `.colony-dircopy` in `opencode-colony`); Antigravity compiles `100,000` entries / `4 GiB`, while `opencode-colony` defaults to `5,000` entries / `256 MiB` (configurable via `branchCopyMaxEntries` / `branchCopyMaxBytes`).
- **Sidecar UI polling:** `POLL_MS = 1500` active / `IDLE_POLL_MS = 3000` idle in `assets/colony_board/app.js`.
- **Spanner backend:** Multi-node Spanner boards are compiled out of Antigravity's public desktop build; `opencode-colony` targets local SQLite + JSONL mirrors.
