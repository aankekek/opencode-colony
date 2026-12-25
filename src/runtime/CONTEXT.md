# `src/runtime/` — Host Lifecycle, Tools, Hooks & Loops

Wires `opencode-colony` into `@opencode/plugin@2.6.7`.

| File | Contract |
| --- | --- |
| [plugin.ts](plugin.ts) | `colonyRuntimePlugin` (`Plugin.define`), `parseQuotaRetryDelayMs()`, instance dedup, `colonyOwners` member-location attach, `role-models.json` & `workspace-policy.json` persistence, `ensureCoordinator()`, `setAutoAllowShell()`, `setAutoSpawnMonitor()`, `switchMemberModelInPlace()`, `spawnSingleMember()`, quota auto-resume timers, startup wiring & teardown |
| [commands.ts](commands.ts) | `registerColonyCommands()` — `/colony` (with orphan reclaim + stop aliases), `/colony-stop`, `/colony-models` |
| [hooks.ts](hooks.ts) | `registerPolicyHooks()` (`tool.hook("execute.before")`, `permission.hook("evaluate")`, `session.hook("compaction")` via `serve`) and `startEventStreamConsumer()` (abortable backoff reconnect, tool counters, state transitions, quota pause/resume) |
| [tools.ts](tools.ts) | `registerColonyTools()` — `colony`, `post_message`, `read_board`, `colony_wait`; size/rate caps & `colony_park_guard` |
| [wake.ts](wake.ts) | `createWakeController()` — waiter wakeups, `postToBoard()`, `ensureVerifierForCompletedWork()` (3-attempt cap, reset on `PASS`), `maybeWakeIdleCoordinator()` |
| [monitor.ts](monitor.ts) | `isVerifierAuthor()`, `hasFreshVerifierPass()`, `buildVerificationIncompleteNudge()`, `findUnansweredMentionTarget()`, `startStallMonitor()` |

## Critical Invariants

- Register tools and policy hooks through `serve(...)` so secondary member worktree locations attach cleanly via `colonyOwners`.
- In `hooks.ts`, call `incrementActiveTool()` only after all policy checks pass.
- Do not change `event.effect` to `"allow"` for `edit` or `external_directory`; shell widening requires `overrideShellAllow === true`.

## Tests

[plugin-e2e.test.ts](../../test/plugin-e2e.test.ts), [wake.test.ts](../../test/wake.test.ts), [monitor.test.ts](../../test/monitor.test.ts), [verifier-identity.test.ts](../../test/verifier-identity.test.ts), [audit-regressions.test.ts](../../test/audit-regressions.test.ts), [adversarial-p0-p1.test.ts](../../test/adversarial-p0-p1.test.ts), [adversarial-p2.test.ts](../../test/adversarial-p2.test.ts).
