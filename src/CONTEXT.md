# `src/` — Plugin Runtime Source

Root of the TypeScript runtime (`index.ts` re-exports the public surface). Organized into single-job domain subdirectories plus shared types in [types.ts](types.ts).

| Path | Responsibility |
| --- | --- |
| [types.ts](types.ts) | Shared row types, `PluginOptions`, `WorkspaceRuntimePolicy`, `MemberRole`/`MemberState`, `PendingKillCleanupEntry`, `CachedCall` |
| [core/CONTEXT.md](core/CONTEXT.md) | Pure domain logic: mentions, model specs, policy, prompts, path/glob security, verdict parsing |
| [storage/CONTEXT.md](storage/CONTEXT.md) | SQLite connection helper, schema/migrations, `ColonyBoardDB`, JSON/JSONL mirrors |
| [workspace/CONTEXT.md](workspace/CONTEXT.md) | `inherit`, Git worktree (`share`), clone/dircopy (`branch`), crash recovery |
| [runtime/CONTEXT.md](runtime/CONTEXT.md) | Plugin setup, slash commands, policy/event hooks, 4 core tools, wake controller, stall monitor |
| [board/CONTEXT.md](board/CONTEXT.md) | Local HTTP Colony Board server, file snapshots, Hive plan synthesis |
| [bridge/CONTEXT.md](bridge/CONTEXT.md) | `local.opencode-colony` RPC contract, RPC handlers, uninstaller core |

## Import Rule

Always use `.js` extensions on relative imports (`../storage/db.js`). Avoid cycles: `core/` (except type-only DB reads) <- `storage/` <- `workspace/` <- `runtime/` / `board/` / `bridge/`.
