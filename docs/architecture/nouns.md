# System Nouns

Core entities, persistence tables, contracts, and UI surfaces in `opencode-colony`.

| Noun | Source of Truth | Persistence / Wire Form | Notes |
| --- | --- | --- | --- |
| `Colony` | `ColonyRow` in [src/types.ts](../../src/types.ts) | `colonies` table ([src/storage/schema.ts](../../src/storage/schema.ts)) | Status: `running` \| `completing` \| `completed` \| `interrupted`; tracks `owner_pid`, `owner_instance`, monitor nudge counters |
| `Member` | `MemberRow` in [src/types.ts](../../src/types.ts) | `members` table + `members.json` mirror | Roles: `coordinator`, `worker`, `verifier`, `monitor`, `narrator`; states: `waiting`, `working`, `stopped`, `killed`; `paused_quota`, `track_status` |
| `Channel` | `ChannelRow` in [src/types.ts](../../src/types.ts) | `channels`, `channel_members` tables | Name matches `[a-z][a-z0-9-]{0,23}` (excludes `main`, `all`); topic capped at `1,024` bytes |
| `BoardPost` | `BoardPostRow` in [src/types.ts](../../src/types.ts) | `board_posts` table + `board.jsonl` mirror | Monotonic per-colony `colony_seq`; capped at `65,536` bytes and `60` posts/min per member |
| `ColonyTask` | `ColonyTaskRow` in [src/types.ts](../../src/types.ts) | `colony_tasks` table | Unit plan rows progressing `open` -> `assigned` -> `done`; verification-gate labels classified in [src/core/verification-tasks.ts](../../src/core/verification-tasks.ts) complete only on fresh verifier `PASS` |
| `FileLock` | `FileLockRow` in [src/types.ts](../../src/types.ts) | `file_locks` table | Glob claims for `workspace:"inherit"`; overlap checked via `globsPotentiallyOverlap()`; 60s kill grace |
| `PendingProvision` | `PendingProvisionRow` in [src/storage/db.ts](../../src/storage/db.ts) | `pending_provisions` table | Crash journal bridging `provisionMemberWorkspace()` / session creation and `insertMember()` |
| `Workspace` | [src/workspace/workspace.ts](../../src/workspace/workspace.ts) | `inherit` \| `share` (worktree) \| `branch` (clone or `.colony-dircopy`) | Non-git copies capped by `branchCopyMaxEntries` (5,000) and `branchCopyMaxBytes` (256 MiB) |
| `PluginOptions` | [src/types.ts](../../src/types.ts) | `opencode.json` (global or project scope) | Includes `overrideShellAllow`, `autoSpawnVerifier`, `autoSpawnMonitor`, `lockUnregisteredSessions`, `maxWorkers`, `maxShardsPerAdd`, `quotaResumeDelayMs` |
| `WorkspaceRuntimePolicy` | [src/types.ts](../../src/types.ts) | `<dataDir>/workspace-policy.json` | Persists GUI toggles `autoAllowShell` (Turbo, default ON for fresh workspaces) and `autoSpawnMonitor` |
| `RoleModels` | [src/runtime/plugin.ts](../../src/runtime/plugin.ts) | `~/.opencode-colony/role-models.json` (or `<dataDir>/role-models.json` with `dbPath`) | Manual `provider/model#variant` defaults per role; `options.roleModels` overrides saved values |
| `RecommendedModels` | [src/core/recommended-models.ts](../../src/core/recommended-models.ts) + [gui/recommended_models.js](../../gui/recommended_models.js) | Display-only defaults in `getRoleConfig` / Setup Wizard | Mirrored role targets + resolver kept in lockstep by `recommended-models-lockstep.test.ts`; recommendations are never auto-persisted |
| `RpcDomain` | `COLONY_RPC_DEF` in [src/bridge/rpc.ts](../../src/bridge/rpc.ts) | `local.opencode-colony` RPC | 12 methods + `changed` event bridging server runtime and `gui/`. The composer reads `verifierStatus` and `taskProgress` (done and total) from `getColonySnapshot` |
| `BoardSnapshot` | `ColonyFileSnapshot` in [src/board/snapshot.ts](../../src/board/snapshot.ts) | `/api/colony` `view` and `raw` fields | Sole owner of `view.json`, `view.html`, and bounded 64 KiB `board.jsonl` / `members.json` tail reads |
| `SynthesizedColonyPlan` | [src/board/plan-synthesis.ts](../../src/board/plan-synthesis.ts) | `/api/colony` `plan` fallback | Builds Hive threads/goal/task titles from DB rows and posts when `plan.json` is absent |
| `PsychoscriptSurfaces` | [gui/plugin.toml](../../gui/plugin.toml), [gui/init.js](../../gui/init.js) | Rune GPU UI (`capabilities = ["server-rpc", "embeds"]`) | Side panel (with `preferSplitPane`), titlebar pill, composer pill, bottom strip, settings page, 3 dialogs, 2-level model picker, commands |
| `UninstallPlan` | [src/bridge/rpc.ts](../../src/bridge/rpc.ts), [src/bridge/uninstall.ts](../../src/bridge/uninstall.ts) | CLI & GUI checklist | 5 categories (`pluginRegistration`, `gitWorktreesAndBranches`, `runtimeData`, `buildArtifacts`, `tempFiles`) + single-use nonce |
