# `src/workspace/` — Workspace Isolation & Recovery

Provisions and cleans isolated worker checkouts and recovers crashed provisions.

| File | Contract |
| --- | --- |
| [workspace.ts](workspace.ts) | `MAX_BRANCH_COPY_ENTRIES = 5_000`, `MAX_BRANCH_COPY_BYTES = 256 MiB`, `DIRCOPY_MARKER_FILE = ".colony-dircopy"`, `isGitRepo()`, `provisionedWorkspacePaths()`, `provisionMemberWorkspace()`, `cleanupMemberWorkspace()`, `isMemberWorkspace()`, `recoverPendingProvisions()` |

## Modes

- `inherit` — Shares the repo root directly; coordinate writes with `owned_globs` locks.
- `share` — Git worktree on branch `colony/<colonyId>/<name>` under `~/.opencode-colony/<hash>/worktrees/`.
- `branch` — Full Git clone under `clones/`, or bounded directory copy (`.colony-dircopy`, skipping symlinks and OpenCode config/data dirs) for non-git roots.

## Safety Rules

- `recoverPendingProvisions()` never calls host session APIs; it returns `orphanSessions` for `src/runtime/plugin.ts` to clean up best-effort.
- Cleanup leaves `colony/<colonyId>/<name>` branches behind unless explicitly deleted on failed spawn (`deleteBranch: true`) or uninstall.

## Tests

[db-and-recovery.test.ts](../../test/db-and-recovery.test.ts), [audit-regressions.test.ts](../../test/audit-regressions.test.ts), [plugin-e2e.test.ts](../../test/plugin-e2e.test.ts).
