# OpenCode Colony — Review, Bugs & Improvements

## 1. Review

1. **Well-structured domain architecture & documentation:** Boundaries across `src/core/`, `src/storage/`, `src/workspace/`, `src/runtime/`, `src/board/`, `src/bridge/`, `gui/`, and `assets/colony_board/` are clean and disciplined. The architecture docs ([docs/architecture/invariants.md](docs/architecture/invariants.md), [docs/architecture/nouns.md](docs/architecture/nouns.md), [docs/architecture/movements.md](docs/architecture/movements.md), [docs/architecture/impact.md](docs/architecture/impact.md)) accurately reflect runtime behavior and contracts.
2. **Strong SQLite concurrency & crash recovery:** `BEGIN IMMEDIATE` WAL transactions ([src/storage/db.ts](src/storage/db.ts#L75)), `pending_provisions` journaling for half-spawned workspaces/sessions ([src/workspace/workspace.ts](src/workspace/workspace.ts#L346)), `owner_instance` reload reconciliation ([src/storage/db.ts](src/storage/db.ts#L183)), 60-second kill-lock grace ([src/storage/db.ts](src/storage/db.ts#L44)), atomic mirror writes (`members.json` / `board.jsonl`), and `colonyOwners` multi-location attachment ([src/runtime/plugin.ts](src/runtime/plugin.ts#L95)) handle real multi-agent failure modes well.
3. **Thoughtful defense-in-depth security model:** Component-by-component symlink path containment ([src/core/security.ts](src/core/security.ts#L103)), ReDoS-free dynamic-programming glob matching ([src/core/security.ts](src/core/security.ts#L242)), gated `overrideShellAllow` shell widening ([src/core/policy.ts](src/core/policy.ts#L101)), `127.0.0.1` HTTP board binding with `HttpOnly; SameSite=Strict` cookie exchange + strict CSP ([src/board/server.ts](src/board/server.ts#L74)), and single-use uninstall confirmation nonces ([src/bridge/rpc-handlers.ts](src/bridge/rpc-handlers.ts#L782)) establish a solid security baseline.
4. **Distinctive zero-build Desktop & Web UI craft:** The CommonJS Psychoscript Rune UI (`gui/`) and local Web Colony Board (`assets/colony_board/`) — including the pixel-bee Hive honeycomb map, timeline replay scrubber, screenshot reel, and self-contained GIF89a encoder ([assets/colony_board/gif.js](assets/colony_board/gif.js)) — give the plugin high visual polish without a frontend build step.
5. **Isolated workspace harvesting gap (`share` / `branch`):** Workers running in `workspace: "share"` (Git worktree) or `workspace: "branch"` (Git clone) commit to isolated checkouts under `~/.opencode-colony/<repoHash>/`, and `colony{action:"complete"}` deletes those directories ([src/runtime/tools.ts](src/runtime/tools.ts#L908)). There is currently no built-in diff/merge/cherry-pick tool action or UI flow to inspect and integrate isolated worker branches back into the primary checkout before completion.
6. **Dual polling & logic drift between `gui/` and `assets/colony_board/`:** Desktop `gui/init.js` (2s RPC polling) and embedded `assets/colony_board/app.js` (1.5s HTTP `/api/colony` polling) query SQLite and `ctx.model.list()` independently, and re-implement domain rules such as `verifierStatus` vs. `hasFreshVerifierPass` with divergent edge-case behavior.
7. **Hardcoded `opencode-go/*` assumptions in model UX:** Recommended role-model defaults assume the `opencode-go` provider exists in the user's catalog, degrading Setup Wizard and Colony Control UX when users run Anthropic, OpenAI, Gemini, OpenRouter, or local providers.

---

## 2. Bugs

### Critical (`P0`)

1. [x] **`workspace: "branch"` in Git repositories produces an empty working directory with every tracked file staged as deleted (`D`)**
   - **Location:** [src/workspace/workspace.ts](src/workspace/workspace.ts#L234-L235), masked by [test/workspace.test.ts](test/workspace.test.ts#L66-L69).
   - **Details:** `provisionMemberWorkspace` runs `git clone --dissociate --no-checkout <gitRoot> <dir>` followed by `git checkout -b colony/<id>/<name>`. Because `--no-checkout` sets `HEAD` to the source commit while leaving the index and working tree empty, `git checkout -b` (without `-f`) transitions from `HEAD` to the same commit without materializing files on disk — leaving only `.git` in `dir` and staging every repo file as deleted (`D`). `test/workspace.test.ts` masked this by asserting `git show HEAD:README.md` instead of checking files on disk.
   - **Fix:** Remove `--no-checkout` (or run `git checkout -f -B <branch> HEAD`) and assert real file materialization plus a clean `git status --porcelain` in `test/workspace.test.ts`.

2. [x] **Friendly model `name` is stripped in `listAvailableModels` and `getRoleConfig`, breaking `model_picker.js` labels and `m.name` matching in `recommended-models.ts`**
   - **Location:** [src/core/models.ts](src/core/models.ts#L126), [src/bridge/rpc-handlers.ts](src/bridge/rpc-handlers.ts#L610), [gui/model_picker.js](gui/model_picker.js#L121), [src/core/recommended-models.ts](src/core/recommended-models.ts#L107).
   - **Details:** Both model serializers drop `m.name`, making the two-line friendly model label rendering in `gui/model_picker.js` and `m.name` regex matching in `resolveRecommendedRoleModels` dead in production.
   - **Fix:** Preserve `name: typeof m.name === "string" ? m.name : undefined` in `CatalogModel`, `listAvailableModels`, `COLONY_RPC_DEF.getRoleConfig`, and `/api/colony`.

### High (`P1`)

3. [x] **Setup Wizard "Use Recommended Models" fails 100% of the time when `opencode-go` is absent from a non-empty catalog**
   - **Location:** [gui/onboarding_dialog.js](gui/onboarding_dialog.js#L187), [gui/recommended_models.js](gui/recommended_models.js#L23), [src/core/recommended-models.ts](src/core/recommended-models.ts#L135).
   - **Details:** When `opencode-go` is not installed, `resolveRecommendedRoleModels` falls back to hardcoded `opencode-go/*` `fallbackSpec` strings (`kimi-k2.5`, `glm-5.1`, `minimax-m2.7`), which `onboarding_dialog.js` submits directly to `setRoleModel`, failing live catalog validation for all four roles.
   - **Fix:** Never emit out-of-catalog `fallbackSpec` values when a non-empty catalog is provided; add provider-agnostic tier patterns and fall back to the active session/default catalog model.

4. [x] **`spawnSingleMember` throws on `variant`-only spawns when saved `roleModels[role]` is unavailable instead of falling back to `callerModel`**
   - **Location:** [src/runtime/plugin.ts](src/runtime/plugin.ts#L887-L896).
   - **Details:** `roleModels[args.role]` is only wrapped in `try / catch` validation when `!args.model && !args.variant`. Passing `variant: "high"` (without `model`) hits the `else if (roleDefault?.providerID && roleDefault?.id)` branch with an unvalidated `roleDefault` and aborts member spawn if that saved provider/model is offline or removed.
   - **Fix:** Validate `roleDefaultSpec` against the catalog whenever `!args.model`, falling back cleanly to `callerModel` before applying `args.variant`.

5. [x] **Monorepo / Git subdirectory colonies launch `share` and `branch` workers at the Git top-level root instead of the matching subdirectory**
   - **Location:** [src/workspace/workspace.ts](src/workspace/workspace.ts#L194), [src/workspace/workspace.ts](src/workspace/workspace.ts#L231-L248), [src/runtime/plugin.ts](src/runtime/plugin.ts#L112), [src/runtime/plugin.ts](src/runtime/plugin.ts#L1022).
   - **Details:** When OpenCode runs inside a monorepo package (e.g. `/repo/packages/web`), `@coordinator` and `inherit` members run in `/repo/packages/web`, whereas `git worktree add` and `git clone` return the top-level checkout root `dir` without appending `relative(gitRoot, args.repoRoot)`. Child sessions therefore start in the wrong working directory, breaking relative paths in briefs and tests.
   - **Fix:** Track the provisioned checkout root for cleanup while resolving the member's session `workspace_dir` to `join(dir, relative(gitRoot, args.repoRoot))`.

6. [x] **Read-only roles (`verifier`, `monitor`, `narrator`) bypass `evaluateActionForMember` for unknown/MCP tools without write keywords, and `post_message` lacks a `narrator` guard**
   - **Location:** [src/runtime/hooks.ts](src/runtime/hooks.ts#L150-L177), [src/core/policy.ts](src/core/policy.ts#L212-L235), [src/runtime/tools.ts](src/runtime/tools.ts#L1079).
   - **Details:** `policy.ts` intends to deny unknown tools for read-only roles (`SEC-H3`), but `hooks.ts` only invokes `evaluateActionForMember` when `isKnownWrite || isKnownShell || looksWrite || toolName.includes("write"|"edit"|"exec")`. External/MCP mutating tools without those substrings (e.g. `mcp__github__merge_pull_request`, `mcp__slack__post`) pass right through. Additionally, `post_message` does not reject `caller.role === "narrator"` in code.
   - **Fix (paired safeguard required):** First explicitly allowlist `READ_ONLY_TOOL_NAMES` (`read`, `glob`, `grep`, etc.) and permitted colony tools (`read_board`, `colony_wait`, `post_message` [except `narrator`], and read-only `colony` actions `status`/`models`) inside `evaluateActionForMember` in `src/core/policy.ts`, then route *every* tool invocation by `verifier`, `monitor`, and `narrator` in `src/runtime/hooks.ts` through `evaluateActionForMember`, and reject `narrator` in `post_message`.

7. [x] **Non-parked `@coordinator` misses earlier unread `[blocked]` / `[question]` handoffs once sibling workers finish or go idle**
   - **Location:** [src/runtime/wake.ts](src/runtime/wake.ts#L368-L390).
   - **Details:** Suppressing `promptSession` while `coord.state === "working"` or `anyWorking === true` is intentional (per `test/audit-regressions.test.ts`). However, once `anyWorking` becomes `false`, `maybeWakeIdleCoordinator` checks `isExplicitHandoff` **only on `latestPost`**. If `@worker-1` posts `#4: "@coordinator [blocked] need schema decision"` (track stays `open`) and `@worker-2` subsequently finishes with `#5: "[done] finished UI"` (or idles without `@coordinator`), `anyWorking` is `false`, `allWorkersDone` is `false`, and `latestPost` (`#5`) is not a coordinator handoff — leaving `@coordinator` asleep for the full `stallTimeoutMs`.
   - **Fix:** Keep mid-flight suppression while `anyWorking === true`, and when `!anyWorking`, scan unread posts since `Math.max(coord.last_read_seq, prevCoordinatorWakeSeq)` for any explicit `@coordinator` handoff (`[done]` / `[blocked]` / `[question]` / verifier verdict).

8. [x] **`isDonePost` matches `@member [done]` inside fenced code blocks and mid-sentence prose, while missing punctuated handoffs like `@coordinator — [done]`**
   - **Location:** [src/runtime/tools.ts](src/runtime/tools.ts#L1079-L1086).
   - **Details:** `isDonePost` tests `/@\S+\s+\[done\]/i` on raw post text without stripping code fences or blockquotes. Quoting `@api [done]` in prose or inside ```` ``` ```` prematurely closes the caller's `track_status` and `colony_tasks` and triggers `@verifier`; conversely, `@coordinator — [done] ...` fails to match and strands finished worker tracks.
   - **Fix:** Strip fenced code blocks (` ``` ` / `~~~`) and `>` blockquotes (mirroring `src/core/verdict.ts`) and match line-anchored `[done]` handoffs with optional leading `@mention` and punctuation separators (`:`, `—`, `-`).

9. [x] **Duplicate incremental `[verify]` post when `@verifier` is already busy on `#k` and posts an incremental `VERIFIED` summary**
   - **Location:** [src/runtime/wake.ts](src/runtime/wake.ts#L253-L279), [src/runtime/wake.ts](src/runtime/wake.ts#L346-L356).
   - **Details:** When `@verifier` is already `working` as `@worker-1` posts `#5 [done]`, `ensureVerifierForCompletedWork` returns `"in_progress"` before recording `lastVerificationRequest`. When `@verifier` finishes and posts `#6: "VERIFIED ..."` (withholding `PASS`/`FAIL` as instructed for incremental runs, so `isVerifierReport` is `false`), `maybeWakeIdleCoordinator` re-finds `#5` and posts a redundant incremental `[verify]` request for `#5`.
   - **Fix:** Treat any non-fail verifier post created after `donePost.colony_seq` (or an in-progress verification watermark) as satisfying incremental verification for `donePost.colony_seq`.

10. [x] **`colony{action:"kill"}` checks `added_by` inside the mutation loop (allowing partial kills) and both kill paths omit `cancelQuotaAutoResume` & `maybeWakeIdleCoordinator`**
    - **Location:** [src/runtime/tools.ts](src/runtime/tools.ts#L690-L715), [src/bridge/rpc-handlers.ts](src/bridge/rpc-handlers.ts#L471-L495).
    - **Details:** `action === "kill"` collects `m.name === targetName || m.group_prefix === targetName` and checks `t.added_by !== caller.name` *inside* the loop after earlier targets have already been marked `killed` and interrupted. Neither `tools.ts` nor RPC `killMember` cancels pending `quotaResumeTimers` or calls `maybeWakeIdleCoordinator` after killing the last open worker, and `killMember` does not `normalizeHandle` on input (`"@worker-1"` fails lookup).
    - **Fix:** Pre-validate authorization on all matched targets before mutating state, prefer exact `m.name` match for non-coordinator callers, normalize handles in `killMember`, cancel quota timers, and trigger `maybeWakeIdleCoordinator`.

### Medium (`P2`)

11. [x] **Colony Control displays unfiltered `opencode-go/*` recommendations as active baseline when `roleModels` is `{}` (contradicting runtime inheritance)**
    - **Location:** [gui/control_dialog.js](gui/control_dialog.js#L189), [gui/control_dialog.js](gui/control_dialog.js#L354), [src/bridge/rpc-handlers.ts](src/bridge/rpc-handlers.ts#L624), [test/control-defaults.test.ts](test/control-defaults.test.ts#L281-L345).
    - **Details:** `test/control-defaults.test.ts` pins that fresh unconfigured `roleModels` (`{}`) show recommendations with no `Modified` badges. However, at runtime unconfigured roles actually inherit the caller's session model (`src/runtime/plugin.ts:878`), and `getRoleConfig` sends raw `RECOMMENDED_ROLE_MODELS` (`opencode-go/*`) unfiltered by the live catalog — misleading users without OpenCode Go and preventing users from persisting the recommended model in Colony Control without switching to another model first.
    - **Fix:** Keep `pendingByRole` clean on open, resolve `recommendedRoleModels` against the live catalog in `getRoleConfig`, clearly distinguish unsaved session-inherited roles from saved `roleModels` (with a 1-click **Save Suggested Defaults** action), and update `test/control-defaults.test.ts`.

12. [x] **`ensureCoordinator` switches the user's chat session model when `roleModels.coordinator` is set and never restores it on `/colony stop` or `complete`**
    - **Location:** [src/runtime/plugin.ts](src/runtime/plugin.ts#L535), [src/runtime/plugin.ts](src/runtime/plugin.ts#L575-L596), [src/runtime/tools.ts](src/runtime/tools.ts#L868), [src/bridge/rpc-handlers.ts](src/bridge/rpc-handlers.ts#L569).
    - **Details:** Unlike session `permissions` (which are reset to `[]` when a colony completes or exits), the user's pre-colony session model is never saved before `ctx.session.switchModel(...)` and remains mutated after `/colony stop` or `colony{action:"complete"}`.
    - **Fix:** Record the pre-colony `sessionModel` per coordinator session and restore it on colony completion/exit if the session still holds the coordinator model.

13. [x] **Desktop GUI `verifierStatus` diverges from backend `hasFreshVerifierPass`**
    - **Location:** [gui/state.js](gui/state.js#L419), [gui/state.js](gui/state.js#L542), [src/runtime/monitor.ts](src/runtime/monitor.ts#L26), [src/core/verdict.ts](src/core/verdict.ts#L23).
    - **Details:** `gui/state.js` inspects only the single latest verifier post: a non-verdict follow-up post by `@verifier` wipes `PASS` back to `undefined`, while subsequent worker edits/posts after a `PASS` leave `verifierStatus === "PASS"` in the GUI even though `hasFreshVerifierPass` has invalidated it. `gui/state.js` also strips only 3-backtick fences, missing `~~~` and 4+ backtick fences supported in `src/core/verdict.ts`.
    - **Fix:** Compute `verifierStatus` / `hasFreshPass` authoritatively on the server snapshot (and mirror the exact fence + freshness scan in `gui/state.js`).

14. [x] **Zombie `state === "working"` worker rows stuck past `stallTimeoutMs` block `tryReclaimOrphanedColony` on `/colony`**
    - **Location:** [src/runtime/commands.ts](src/runtime/commands.ts#L68-L95).
    - **Details:** If a child session dies silently in the same process without emitting `session.idle` / `session.deleted`, its row remains `state === "working"`. `tryReclaimOrphanedColony` bails whenever `anyWorking` is true even if `last_active_at` is far past `stallTimeoutMs`, and does not clear in-process `waiters` or `quotaResumeTimers` on reclaim.
    - **Fix:** Allow orphan reclaim when every `"working"` member has exceeded `Math.max(stallTimeoutMs * 2, 120_000)` with zero active tool calls, and clean up `waiters` / `quotaResumeTimers`.

15. [x] **Web Colony Board `md()` renders verification tables (`| Check | Result |`) as raw pipe text and corrupts multi-token inline `<code>` spans**
    - **Location:** [assets/colony_board/app.js](assets/colony_board/app.js#L260-L290), [src/core/prompts.ts](src/core/prompts.ts#L60), [src/runtime/wake.ts](src/runtime/wake.ts#L267).
    - **Details:** Prompts require `@verifier` to output `| Check | Result |` Markdown tables, which `md()` renders as unformatted `<p>` pipe strings. Additionally, `inline()` runs `*italic*`, `@mention`, and `#seq` substitutions across `<code>...</code>` spans, mangling code snippets like `` `src/*.ts @types/node #1` `` into HTML tags.
    - **Fix:** Add GFM table parsing to `md()` and placeholder-tokenize inline backtick spans before `*italic*` / `@mention` / `#seq` passes while preserving the intentional standalone `` `#5` `` `<code class="seq-ref-only">` citation pill.

16. [x] **Clicking `#seq` citation pills (`goToPost`) silently fails for posts older than the 500-message `/api/colony` window**
    - **Location:** [assets/colony_board/app.js](assets/colony_board/app.js#L2577-L2595).
    - **Details:** `/api/colony` caps `messages` at the latest 500 posts (`hasMore: true`). Clicking a citation like `#1` in a 500+ post colony exits immediately at `if (!s.messages?.some((m) => m.seq === seq)) return;` without paging `/api/colony/messages?beforeSeq=...` or notifying the user.
    - **Fix:** Automatically page older messages (or fetch around `seq`) when `seq` precedes the loaded window and `s.hasMore` is true, showing a toast if unreachable.

17. [x] **Dead `"thinking"` shimmer and wake-preview metadata due to missing `activityKind` / `wait_since` in `/api/colony` and omitted `"thinking"` kind on `session.step.started`**
    - **Location:** [src/board/server.ts](src/board/server.ts#L696-L727), [src/runtime/hooks.ts](src/runtime/hooks.ts#L527), [src/storage/db.ts](src/storage/db.ts#L585), [assets/colony_board/hive.js](assets/colony_board/hive.js#L947).
    - **Details:** `hive.js` reads `m.activityKind` and `m.wait_since`, neither of which is serialized by `/api/colony`. Furthermore, `hooks.ts` calls `db.incrementMemberSteps(member.id, "Thinking...")` without `"thinking"`, so `COALESCE(?, activity_kind)` retains `"tool"` from the previous tool call.
    - **Fix:** Pass `"thinking"` in `session.step.started` and serialize `activityKind: m.activity_kind` and `wait_since: m.wait_since` in `/api/colony`.

18. [x] **Inflated `unread` counts across unsubscribed channels and unhandled `"stopped"` `MemberState` in Web Board & Hive views**
    - **Location:** [src/board/server.ts](src/board/server.ts#L722), [assets/colony_board/app.js](assets/colony_board/app.js#L116), [assets/colony_board/hive.js](assets/colony_board/hive.js#L938).
    - **Details:** `unread: Math.max(0, head - m.last_read_seq)` counts posts on channels the member is not subscribed to as well as the member's own posts. Meanwhile, `state === "stopped"` (set on `session.execution.interrupted`) lacks an entry in `STATUS_LABEL` and falls through as `"waiting"` in `hive.js`.
    - **Fix:** Compute `unread` over subscribed channels excluding self-authored posts, and add explicit `"stopped"` labels/badges in `app.js`, `hive.js`, and `styles.css`.

19. [x] **`stallTimeoutMs` default mismatch (`180_000` in runtime/monitor vs. `120_000` in Board server) triggers premature "stuck" alerts in Overview**
    - **Location:** [src/runtime/plugin.ts](src/runtime/plugin.ts#L104), [src/runtime/plugin.ts](src/runtime/plugin.ts#L1374).
    - **Details:** `plugin.ts` defaults `stallTimeoutMs` to `180_000` (3 min), but passes `options.stallTimeoutMs ?? 120_000` (2 min) to `startBoardServer`, causing the Web Overview `systemAttention` banner to flag workers as stalled 60 seconds before the stall monitor acts.
    - **Fix:** Pass the resolved `stallTimeoutMs` variable directly to `startBoardServer`.

20. [x] **`autoSpawnVerifier` Desktop GUI toggle is not persisted across restarts**
    - **Location:** [src/runtime/plugin.ts](src/runtime/plugin.ts#L119), [src/runtime/plugin.ts](src/runtime/plugin.ts#L1271), [src/types.ts](src/types.ts#L24).
    - **Details:** Unlike `autoAllowShell` and `autoSpawnMonitor` (persisted in `workspace-policy.json`), `setAutoSpawnVerifier` mutates only an in-memory boolean that resets on reload/restart.
    - **Fix:** Persist `autoSpawnVerifier` in `WorkspaceRuntimePolicy` (`workspace-policy.json`).

21. [x] **`POST /api/role-models` skips catalog validation and `emitColonyChanged`, while `/api/colony` calls `ctx.model.list()` on every 1.5s poll**
    - **Location:** [src/board/server.ts](src/board/server.ts#L635), [src/board/server.ts](src/board/server.ts#L878-L902), [src/runtime/plugin.ts](src/runtime/plugin.ts#L1367-L1373).
    - **Details:** `POST /api/role-models` accepts any syntactically valid `provider/model` without checking catalog availability or notifying the Desktop GUI via `emitColonyChanged`. Meanwhile, `GET /api/colony` invokes `getAvailableModels()` (`ctx.model.list()`) and SHA-1 hashes the entire model catalog every 1.5s.
    - **Fix:** Validate against the live catalog and emit `emitColonyChanged` in `setRoleModelDefault`, and cache `getAvailableModels()` with a short TTL (or serve it from a separate `/api/models` endpoint).

### Low (`P3`)

22. [x] **Failed multi-shard `colony{action:"add"}` rollback leaves orphaned `@shard-k` assignment posts on the board**
    - **Location:** [src/runtime/tools.ts](src/runtime/tools.ts#L537-L663), [src/runtime/plugin.ts](src/runtime/plugin.ts#L1069).
    - **Details:** In a multi-shard `add`, `spawnSingleMember` posts `@shard-1 <brief>` immediately per shard. If shard 3 fails, the `catch` block kills shards 1–2 and deletes their sessions/workspaces, leaving phantom assignment posts on `main` with no rollback explanation.
    - **Fix:** Post a `[system]` rollback summary notice in the `catch` block (or defer assignment posts until all shards in the batch finish provisioning).

23. [x] **Turn completion emits triple `members.json` atomic disk rewrites and duplicate `member_state` RPC events**
    - **Location:** [src/runtime/hooks.ts](src/runtime/hooks.ts#L465-L504), [src/storage/db.ts](src/storage/db.ts#L526).
    - **Details:** OpenCode fires `session.execution.succeeded`, `session.status` (`idle`), and `session.idle` at the end of a turn; all three unconditionally call `db.setMemberState(member.id, "waiting", ...)` and rewrite `members.json` via temp-file + `renameSync` even when the member is already `"waiting"` with `activity === null`.
    - **Fix:** Short-circuit `setMemberState` / `emitColonyChanged` when `state`, `activity`, `last_error`, and `paused_quota` are unchanged.

24. [x] **`PRELOAD_JS` iframe bearer-token `fetch` shim misses `URL` instances, and static asset path prefix check omits trailing `sep`**
    - **Location:** [src/board/server.ts](src/board/server.ts#L372), [src/board/server.ts](src/board/server.ts#L917).
    - **Details:** `PRELOAD_JS` reads `input.url` (valid for `Request`, undefined for `URL`, which uses `.href`). Separately, `filePath.startsWith(ASSETS_DIR)` lacks a trailing path separator (`ASSETS_DIR + sep`).
    - **Fix:** Handle `input instanceof URL ? input.href : ...` in `PRELOAD_JS` and check `filePath.startsWith(ASSETS_DIR + sep)`.

25. [x] **Install/uninstall strips `.jsonc` comments without backup, prunes worktrees only in the current workspace on global uninstall, and shows a PowerShell hint on Linux/macOS**
    - **Location:** [scripts/install.ts](scripts/install.ts#L212), [src/bridge/uninstall.ts](src/bridge/uninstall.ts#L471), [src/bridge/uninstall.ts](src/bridge/uninstall.ts#L768), [src/bridge/uninstall.ts](src/bridge/uninstall.ts#L819).
    - **Details:** Rewriting `opencode.jsonc` via `JSON.stringify` destroys user comments without creating a `.bak`; `runtimeData` deletion wipes `~/.opencode-colony` across all repos while only running `git worktree prune` in the current `workspaceRoot`; and locked-file remediation prints Windows `Remove-Item -Recurse -Force` on POSIX platforms.
    - **Fix:** Preserve comments (or write `.bak` before modifying `.jsonc`), record repo roots per `<repoHash>` so uninstall prunes worktrees across all affected repos, and branch remediation hints on `process.platform`.

26. [x] **Tracked `colony-smoke-linux.txt` test artifact committed at repository root**
    - **Location:** [colony-smoke-linux.txt](colony-smoke-linux.txt).
    - **Details:** A 1-line smoke test file (`smoke test verification for opencode-colony on linux`) is tracked in Git at the root of the repository.
    - **Fix:** Remove `colony-smoke-linux.txt` and ignore `colony-smoke-*.txt` if generated by manual smoke scripts.

---

## 3. Improvements

### GUI Visual (`gui/` & `assets/colony_board/`)

1. **Rich GFM verification tables & semantic tag pills on the Board ([assets/colony_board/app.js](assets/colony_board/app.js#L264), [assets/colony_board/styles.css](assets/colony_board/styles.css#L547)):** Render Markdown tables with clean borders/status alignment and style leading tags (`[done]`, `[baseline]`, `[verify]`, `[blocked]`, `[question]`, `PASS`, `FAIL`) as compact semantic pills so verifier reports and handoffs scan at a glance.
2. **Single-row compact Desktop Panel header ([gui/panel.js](gui/panel.js#L840)):** At the default 480px width, 7 header buttons wrap onto two lines right above the web board's sticky tab bar. Consolidate secondary actions (`Refresh`, `Native/Web`, `Open in Browser`, `Settings`, `Exit`) into a compact icon/overflow group so the header stays on one 36px row.
3. [x] **Informative Composer Pill** ([gui/init.js](gui/init.js), [gui/state.js](gui/state.js)) — Keep `Colony: Buzzing` and `Colony: Dozing` with a gently animated bee and distinct icons for rest, verification, verdicts, quota pauses and stalls. Include active worker handles, task progress and verifier details in the accessible title.
4. **Inline member controls on the Web Members tab ([assets/colony_board/hive.js](assets/colony_board/hive.js#L704)):** Wire the existing `/api/member/model` endpoint to an inline model-switch pill on member cards, alongside quick actions for `Filter board posts`, `Copy worktree path/branch`, and `Stop`, matching `README.md`.
5. **Clear `Inherited (session)` vs. `Suggested` vs. `Saved` model states in Colony Control ([gui/control_dialog.js](gui/control_dialog.js#L189)):** Explicitly badge unconfigured roles as inheriting the session model, display catalog-verified suggestions separately, and provide a one-click **Save Suggested Defaults** action.
6. **First-class Native Rune Fallback Panel parity ([gui/panel.js](gui/panel.js#L537)):** Add a plan-unit progress bar (`N of M tasks done`), verifier verdict banner, channel chips on posts, live stall/quota countdowns, and inline member model/kill controls when WebView embeds are disabled or unavailable.
7. **Font-scoped `font-variation-settings` ([assets/colony_board/styles.css](assets/colony_board/styles.css#L973)):** Scope `"wdth" 92, "ROND" 20` behind loaded Google Sans Flex detection (or `@font-face` descriptors) so fallback system variable fonts (SF Pro, Segoe UI Variable, Inter) are not horizontally condensed.

### Features

8. **First-class Worktree / Branch Diff & Merge workflow (`colony{action:"diff"|"integrate"}` + UI Diff Drawer):** Surface per-worker commit counts and changed-file diff stats for `share` and `branch` members, let `@verifier` inspect cross-worktree diffs directly, and give `@coordinator` / users one-click merge, cherry-pick, or patch export before `complete` deletes isolated worktrees.
9. **Human-in-the-Loop Board Reply Composer (`POST /api/colony/post`):** Add an authenticated compact reply box on the Board/Overview tabs so users can answer `[question]` or `[blocked]` worker threads directly on `#main` (e.g. as `@user`) without interrupting `@coordinator`.
10. **Provider-agnostic smart model recommendations ([src/core/recommended-models.ts](src/core/recommended-models.ts), [gui/recommended_models.js](gui/recommended_models.js)):** Expand role-tier matching beyond `opencode-go` to cover Anthropic, OpenAI, Google Gemini, and OpenRouter catalogs (reasoning tier for Coordinator/Verifier, coding tier for Worker, lightweight tier for Monitor).
11. **Mid-colony Plan Mutation & Task Dependencies (`colony{action:"plan", op:"append"|"update"}` + `depends_on`):** `db.createPlan` ([src/storage/db.ts](src/storage/db.ts#L911)) currently blocks plan edits once any task is assigned/done, contradicting `@monitor`'s nudge (`Use colony{action:"plan"} to adjust the plan` in [src/runtime/monitor.ts](src/runtime/monitor.ts#L302)). Support appending/reordering open units mid-run and optional `depends_on` wave gating.
12. **Per-member token/cost/duration telemetry & Colony History switcher:** Record token usage and turn duration from OpenCode session events on `members`, display total and per-worker usage in Overview/Members, and add a header dropdown to browse prior `completed` / `interrupted` colonies in the same repo.
13. **Server-Sent Events (`/api/colony/events`) push stream + revision ETags ([src/board/server.ts](src/board/server.ts#L763), [assets/colony_board/app.js](assets/colony_board/app.js#L540)):** Replace blind 1.5s full-snapshot HTTP polling and full-JSON SHA-1 hashing with an SSE notification stream driven by `emitColonyChanged` plus an O(1) monotonic revision counter.

### Architecture, DX & Hygiene

14. **Single source of truth for shared runtime/UI rules:** Compute `verifierStatus` (`hasFreshVerifierPass`), effective stall status, and catalog-resolved recommended models on the backend snapshot so `gui/state.js` and `assets/colony_board/` never drift from `src/runtime/monitor.ts` and `src/core/verdict.ts`.
15. **Comment-preserving JSONC editing & multi-repo worktree registry:** Use a targeted JSONC token splice (plus `.bak` backup) in `scripts/install.ts` and `src/bridge/uninstall.ts` so user comments survive registration/removal, and store `repoRoot` metadata inside `~/.opencode-colony/<repoHash>/` so full uninstalls cleanly prune Git worktrees across every repository.
