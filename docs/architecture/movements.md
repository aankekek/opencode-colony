# System Movements

End-to-end execution flows citing the exact modules and entry functions.

1. **Colony start & orphan reclaim (`/colony`)**
   - [src/runtime/commands.ts](../../src/runtime/commands.ts) `registerColonyCommands()` handles `/colony`, `/colony-stop`, `/colony-models`.
   - `/colony stop|end|exit|off|leave` or `/colony-stop` runs `exitSessionColony()` -> `rpcHandlers.completeColony({ exitSession: true })`.
   - Otherwise calls `db.reconcileStaleColoniesOnStartup()` -> `ensureCoordinator()` ([src/runtime/plugin.ts](../../src/runtime/plugin.ts)). If blocked by an idle orphan past `stallTimeoutMs` with no working non-coordinator member, `tryReclaimOrphanedColony()` kills rows, releases locks, marks `interrupted`, leaves worktrees in place, and retries.

2. **Plan, sharded spawn & member-location attach (`colony{action:"plan"|"add"}`)**
   - [src/runtime/tools.ts](../../src/runtime/tools.ts) validates caps (`maxWorkers`, `maxShardsPerAdd`, `MAX_BRIEF_BYTES`), writes `colony_tasks` rows, and calls `spawnSingleMember()` ([src/runtime/plugin.ts](../../src/runtime/plugin.ts)).
   - `spawnSingleMember()` provisions workspace ([src/workspace/workspace.ts](../../src/workspace/workspace.ts)), records a `pending_provisions` row, creates/forks the child session, inserts the member, deletes the journal row, claims `owned_globs`, posts the brief, and prompts the child.
   - When `workspacePolicy.autoSpawnMonitor` is `true`, spawning a worker also spawns `@monitor` if absent.
   - Secondary plugin loads inside a member workspace attach to the owner via `globalThis` `colonyOwners` (`isMemberWorkspace()`).

3. **Message posting, mentions & zero-token waiting**
   - `post_message` ([src/runtime/tools.ts](../../src/runtime/tools.ts)) enforces `MAX_POST_MESSAGE_BYTES` and `POST_RATE_LIMIT_PER_MINUTE`, warns on unknown/archived `@#channel` mentions, calls `postToBoard()` ([src/runtime/wake.ts](../../src/runtime/wake.ts)).
   - `parseMentionsFromText()` and `resolveWakeTargets()` ([src/core/mentions.ts](../../src/core/mentions.ts)) resolve `@name`, `@prefix`, `@all`, and `@#channel`.
   - `colony_wait` enforces `colony_park_guard` via `checkPendingWakePosts()` before parking an in-process waiter.

4. **Incremental & final verification + stall monitor**
   - Worker `[done]` posts or `mark_done` close assigned units and `track_status`, except verification-gate units ([src/core/verification-tasks.ts](../../src/core/verification-tasks.ts)), which only complete on a fresh verifier `PASS`.
   - `ensureVerifierForCompletedWork()` ([src/runtime/wake.ts](../../src/runtime/wake.ts)) spawns or wakes `@verifier` (capped at 3 auto-spawn attempts per cycle; `PASS` resets the cap).
   - Verifier identity (`isVerifierAuthor` in [src/runtime/monitor.ts](../../src/runtime/monitor.ts)) + `parseVerifierVerdict()` ([src/core/verdict.ts](../../src/core/verdict.ts)) gate `PASS` recognition.
   - `startStallMonitor()` re-pings unanswered `@mentions`, emits `@coordinator [coverage]` nudges for >=3 unassigned units, and stops after 3 unanswered alerts without board movement.

5. **Tool & permission fencing**
   - `registerPolicyHooks()` ([src/runtime/hooks.ts](../../src/runtime/hooks.ts)) registers `tool.hook("execute.before")` (caches call input by `event.id`, runs `evaluateActionForMember` / `evaluateActionForUnregisteredSession`, increments active tool count only after passing) and `permission.hook("evaluate")` (mutates `event.effect`, allows shell widening only when `overrideShellAllow === true`).
   - `workspace-policy.json` (`autoAllowShell` Turbo toggle, default ON for fresh workspaces) feeds `resolveEffectivePluginOptions()` ([src/core/policy.ts](../../src/core/policy.ts)).

6. **Event stream & quota auto-resume**
   - `startEventStreamConsumer()` ([src/runtime/hooks.ts](../../src/runtime/hooks.ts)) subscribes with abortable exponential backoff on both EOF and errors, updates tool counts and member states, and triggers `scheduleQuotaAutoResume()` (up to 3 exponential retries honoring `retry-after`, posting `[quota]` notices).

7. **Live model/variant switch**
   - Triggered from `colony{action:"model"}`, RPC `setRoleModel`, or board HTTP `POST /api/member/model`.
   - Serialized per member via `memberSwitchLocks` in `switchMemberModelInPlace()` ([src/runtime/plugin.ts](../../src/runtime/plugin.ts)).

8. **Kill & 60s lock grace**
   - `colony{action:"kill"}` and RPC `killMember` flip state to `killed`, wait briefly via `waitForQuiesce()`, and register deferred cleanup in `pendingKillCleanup` anchored to `KILL_LOCK_GRACE_MS = 60_000` ([src/storage/db.ts](../../src/storage/db.ts)).

9. **Startup crash recovery**
   - `setup()` ([src/runtime/plugin.ts](../../src/runtime/plugin.ts)) runs `db.reconcileStaleColoniesOnStartup(instanceId)`, `recoverPendingProvisions()` ([src/workspace/workspace.ts](../../src/workspace/workspace.ts)) (cleaning half-provisioned dirs and orphaned child sessions), and `db.rebuildMirrors()`.

10. **Board HTTP UI & Desktop Psychoscript sync**
    - [src/board/server.ts](../../src/board/server.ts) serves allowlisted assets from `assets/colony_board/`, `preload.js` (theme bridge + iframe bearer fetch), and `/api/colony` (combining DB rows, [src/board/snapshot.ts](../../src/board/snapshot.ts), and `plan.json` or `synthesizeColonyPlan()` from [src/board/plan-synthesis.ts](../../src/board/plan-synthesis.ts)).
    - [gui/init.js](../../gui/init.js) calls `local.opencode-colony` RPC methods ([src/bridge/rpc-handlers.ts](../../src/bridge/rpc-handlers.ts)), subscribes to `changed` events, and embeds the board URL with live theme messages.
