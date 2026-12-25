# `src/storage/` — SQLite & Mirrors

Owns authoritative persistence in `board.db` (WAL mode via `node:sqlite`) and atomic mirrors (`members.json`, `board.jsonl`).

| File | Contract |
| --- | --- |
| [sqlite.ts](sqlite.ts) | `SqliteStmt`, `SqliteDb`, `openSqliteDatabase()`, `writeFileAtomic()`, `formatBoardJsonlLine()` |
| [schema.ts](schema.ts) | `initializeColonySchema()` — PRAGMAs, tables (`colonies`, `channels`, `members`, `channel_members`, `board_posts`, `file_locks`, `pending_provisions`, `colony_tasks`), indexes, and idempotent `ALTER TABLE` migrations |
| [db.ts](db.ts) | `KILL_LOCK_GRACE_MS = 60_000`, `PendingProvisionRow`, `ColonyBoardDB` (CRUD, atomic lock claims, startup reconciliation, unit plan transitions, mirror sync/rebuild); re-exports `openSqliteDatabase`, `SqliteDb`, `SqliteStmt` |

## Boundaries

- Only `src/storage/` executes raw SQL.
- `board.jsonl` and `members.json` are derived mirrors rebuilt from SQLite on startup if stale.
- Lock grace on killed members must remain anchored to the kill timestamp (`KILL_LOCK_GRACE_MS`).
- Workspace storage path defaults to `~/.opencode-colony/<repoHash>/board.db` where `<repoHash>` is the first 12 hex chars of `sha256(canonicalWorkspaceRoot)` (lowercased canonical backslash path on Windows).

## Tests

[db-and-recovery.test.ts](../../test/db-and-recovery.test.ts), [kill-grace.test.ts](../../test/kill-grace.test.ts), [audit-regressions.test.ts](../../test/audit-regressions.test.ts).
