# CONTEXT.md — Workspace Router (`opencode-colony`)

Layer 1 entry map for the `opencode-colony` repository. Start at [AGENTS.md](AGENTS.md), then load only the contract(s) needed for your task.

## Architecture & Rules

- [_map/CONTEXT.md](_map/CONTEXT.md) — **System Map** (Form 6): nouns, runtime movements, change-impact table, and `live` / `leftover` / `ghost` audit ledger.
- [_shared/CONTEXT.md](_shared/CONTEXT.md) — **Factory rules**: invariants, coding conventions, and definition of done.
- [_tools/CONTEXT.md](_tools/CONTEXT.md) — Mechanical ICM validators (`links.py`, `check_icm.py`).
- [_archive/CONTEXT.md](_archive/CONTEXT.md) — Quarantined historical upstream files (read-only provenance).

## Package & Runtime Surfaces

Package root is this repository root (`package.json`, `bun.lock`, `tsconfig.json`, `index.ts`).

| Surface | Contract | Role |
| --- | --- | --- |
| Plugin entrypoint | [index.ts](index.ts) | Exports `colonyRuntimePlugin` (`default`) and core/storage/workspace/board helpers |
| Source root | [src/CONTEXT.md](src/CONTEXT.md) | Domain overview & `src/types.ts` shared contracts |
| Core pure logic | [src/core/CONTEXT.md](src/core/CONTEXT.md) | Mentions, model specs, policy, prompts, path/glob security, verifier verdict parsing |
| Storage | [src/storage/CONTEXT.md](src/storage/CONTEXT.md) | SQLite driver wrapper, schema/migrations, `ColonyBoardDB`, JSON/JSONL mirrors |
| Workspaces | [src/workspace/CONTEXT.md](src/workspace/CONTEXT.md) | `inherit`, Git worktree (`share`), clone/dircopy (`branch`), crash recovery |
| Runtime | [src/runtime/CONTEXT.md](src/runtime/CONTEXT.md) | Plugin setup, commands, hooks, event stream, tools, wake controller, stall monitor |
| Board server | [src/board/CONTEXT.md](src/board/CONTEXT.md) | Local HTTP UI server, `/api/colony`, `view`/`raw` file snapshots, Hive plan synthesis |
| Bridge & uninstall | [src/bridge/CONTEXT.md](src/bridge/CONTEXT.md) | `local.opencode-colony` RPC schema, handlers, and safe uninstaller |
| Desktop GUI | [gui/CONTEXT.md](gui/CONTEXT.md) | Zero-build Psychoscript (`gui/plugin.toml` + CommonJS `.js`, Rune GPU UI) |
| Board Web UI | [assets/colony_board/CONTEXT.md](assets/colony_board/CONTEXT.md) | Static HTML/CSS/JS served by `src/board/server.ts` |
| Operator CLI | [scripts/CONTEXT.md](scripts/CONTEXT.md) | `install.ts` and `uninstall.ts` |
| Tests | [test/CONTEXT.md](test/CONTEXT.md) | 20 Bun test suites covering runtime, security, contracts, RPC, GUI, CLI |
| User/operator docs | [docs/CONTEXT.md](docs/CONTEXT.md) | Install, uninstall, blueprint, and tab integration guides |

## Package Exports (`package.json`)

- `.` and `./server` -> `./index.ts`
- `./rpc` -> `./src/bridge/rpc.ts`
- `./gui-experimental` -> `./gui/plugin.toml`

## Commands

```bash
bun install --frozen-lockfile   # Install @opencode/plugin@2.6.7, TypeScript, @types/node
bun run typecheck               # tsc --noEmit && tsc --noEmit -p gui/tsconfig.json
bun run build:gui               # Type-check Psychoscript GUI (zero-build)
bun test --timeout 30000        # Run all 20 test suites
bun run check:icm               # Validate ICM layout, line budgets, stale paths, links
bun run install:plugin          # Validate GUI manifest and register repo root in ~/.config/opencode/opencode.json
bun run uninstall:dry-run       # Preview uninstall plan without modifying disk
```

## Runtime Data Location

Outside the repo at `~/.opencode-colony/<repoHash>/` (or alongside `options.dbPath` when set): `board.db`, `colonies/<id>/{members.json,board.jsonl}`, `worktrees/`, `clones/`, `workspace-policy.json`, optional debug logs, and shared `~/.opencode-colony/role-models.json`.
