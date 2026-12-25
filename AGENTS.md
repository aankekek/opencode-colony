# AGENTS.md — `opencode-colony`

OpenCode Desktop 2.6.7+ (`@opencode/plugin@2.6.7`) plugin implementing Antigravity-style parallel colony orchestration: a coordinator session delegates to workspace-isolated workers over a SQLite message board, with an independent read-only verifier, zero-build Psychoscript Desktop GUI (`gui/`), and local HTTP Colony Board (`assets/colony_board/`).

## Layout (ICM System Map)

- `CONTEXT.md` — Layer 1 workspace index and full directory map
- `_shared/` — Stable factory rules, invariants, conventions, definition of done
- `_map/` — System Map (`nouns.md`, `movements.md`, `impact.md`, `audit.md`)
- `_tools/` — Stdlib Python validators (`links.py`, `check_icm.py`)
- `_archive/` — Quarantined leftover upstream docs (never implement against)
- `src/` — Plugin runtime (`core/`, `storage/`, `workspace/`, `runtime/`, `board/`, `bridge/`, `types.ts`)
- `gui/` — Zero-build Psychoscript Rune GPU UI (`plugin.toml` + CommonJS `.js`)
- `assets/colony_board/` — Local HTTP Colony Board static UI
- `scripts/` — CLI `install.ts` and `uninstall.ts`
- `test/` — 20 Bun test suites (unit, contract, RPC, GUI, e2e)
- `docs/` — Operator and user documentation

## Task Routing

| If your task is... | Read first |
| --- | --- |
| Orient on architecture, data flow, or coupling | [CONTEXT.md](CONTEXT.md), [_map/CONTEXT.md](_map/CONTEXT.md) |
| Check what breaks before editing a file | [_map/impact.md](_map/impact.md) |
| Edit tools, commands, hooks, wake, or monitor | [src/runtime/CONTEXT.md](src/runtime/CONTEXT.md) |
| Edit policy, security, mentions, models, prompts, verdict | [src/core/CONTEXT.md](src/core/CONTEXT.md) |
| Edit SQLite schema, migrations, locks, or mirrors | [src/storage/CONTEXT.md](src/storage/CONTEXT.md) |
| Edit worktree/clone/dircopy provisioning | [src/workspace/CONTEXT.md](src/workspace/CONTEXT.md) |
| Edit `/api/colony`, plan synthesis, or board server | [src/board/CONTEXT.md](src/board/CONTEXT.md) |
| Edit RPC contract, RPC handlers, or uninstaller | [src/bridge/CONTEXT.md](src/bridge/CONTEXT.md) |
| Edit Desktop GUI (`plugin.toml`, Rune panels/dialogs) | [gui/CONTEXT.md](gui/CONTEXT.md) |
| Edit Colony Board web assets (`app.js`, `hive.js`) | [assets/colony_board/CONTEXT.md](assets/colony_board/CONTEXT.md) |
| Edit install/uninstall CLI | [scripts/CONTEXT.md](scripts/CONTEXT.md) |
| Pick or add tests | [test/CONTEXT.md](test/CONTEXT.md) |
| Check live vs. leftover vs. ghost items | [_map/audit.md](_map/audit.md) |

## Non-Negotiable Rules

Read [_shared/invariants.md](_shared/invariants.md) before editing policy, locks, RPC, GUI, or board server code. Key highlights:
- Never widen shell permissions unless `overrideShellAllow: true` and role policy is `"allow"`.
- Never treat `narrator` as auto-spawned; Overview synthesizes `plan.json` via `synthesizeColonyPlan`.
- Never leave `assets/colony_board/` serving non-allowlisted extensions or expose board tokens via JS/Referer.
- Keep `gui/plugin.toml` `[[settings_search]]` and `gui/state.js` `SETTINGS_ENTRIES` in 14-item lockstep.

## Verify Before Finishing

```bash
bun run typecheck
bun run build:gui
bun test --timeout 30000
bun run check:icm
```
