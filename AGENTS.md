# AGENTS.md — `opencode-colony`

OpenCode Desktop 2.6.7+ (`@opencode/plugin@2.6.7`) plugin implementing Antigravity-style parallel colony orchestration: a coordinator session delegates to workspace-isolated workers over a SQLite message board, with an independent read-only verifier, zero-build Psychoscript Desktop GUI (`gui/`), and local HTTP Colony Board (`assets/colony_board/`).

## Layout

- `src/` — Plugin runtime (`core/`, `storage/`, `workspace/`, `runtime/`, `board/`, `bridge/`, `types.ts`)
- `gui/` — Zero-build Psychoscript Rune GPU UI (`plugin.toml` + CommonJS `.js`)
- `assets/colony_board/` — Local HTTP Colony Board static UI
- `scripts/` — CLI `install.ts` and `uninstall.ts`
- `test/` — 22 Bun test suites (unit, contract, RPC, GUI, e2e)
- `docs/` — User guides (`INSTALL.md`, `UNINSTALL.md`, `opencode-tab-integration.md`) and `docs/architecture/` (`invariants.md`, `conventions.md`, `nouns.md`, `movements.md`, `impact.md`)

## Task Routing

| If your task is... | Read first |
| --- | --- |
| Orient on entities, tables, or runtime flows | [docs/architecture/nouns.md](docs/architecture/nouns.md), [docs/architecture/movements.md](docs/architecture/movements.md) |
| Check what breaks & which tests to run | [docs/architecture/impact.md](docs/architecture/impact.md) |
| Check coding, GUI, or test conventions | [docs/architecture/conventions.md](docs/architecture/conventions.md) |
| Edit tools, commands, hooks, wake, or monitor | `src/runtime/` (`plugin.ts`, `tools.ts`, `hooks.ts`, `wake.ts`, `monitor.ts`) |
| Edit policy, security, mentions, models, prompts, verdict | `src/core/` |
| Edit SQLite schema, migrations, locks, or mirrors | `src/storage/` (`sqlite.ts`, `schema.ts`, `db.ts`) |
| Edit worktree/clone/dircopy provisioning | [src/workspace/workspace.ts](src/workspace/workspace.ts) |
| Edit `/api/colony`, plan synthesis, or board server | `src/board/` (`server.ts`, `snapshot.ts`, `plan-synthesis.ts`) |
| Edit RPC contract, RPC handlers, or uninstaller | `src/bridge/` (`rpc.ts`, `rpc-handlers.ts`, `uninstall.ts`) |
| Edit Desktop GUI (`plugin.toml`, Rune panels/dialogs) | `gui/` (`plugin.toml`, `init.js`, `state.js`, `panel.js`, `settings.js`) |
| Edit Colony Board web assets (`app.js`, `hive.js`) | `assets/colony_board/` |
| Edit install/uninstall CLI | `scripts/` ([install.ts](scripts/install.ts), [uninstall.ts](scripts/uninstall.ts)) |

## Non-Negotiable Rules

Read [docs/architecture/invariants.md](docs/architecture/invariants.md) before editing policy, locks, RPC, GUI, or board server code. Key highlights:
- Never widen shell permissions unless `overrideShellAllow: true` and role policy is `"allow"`.
- Never treat `narrator` as auto-spawned; Overview synthesizes `plan.json` via `synthesizeColonyPlan`.
- Never leave `assets/colony_board/` serving non-allowlisted extensions or expose board tokens via JS/Referer.
- Keep `gui/plugin.toml` `[[settings_search]]` and `gui/state.js` `SETTINGS_ENTRIES` in 14-item lockstep.

## Verify Before Finishing

```bash
bun run typecheck
bun run build:gui
bun test --timeout 30000
```
