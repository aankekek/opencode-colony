# System Invariants (`opencode-colony`)

Every invariant below is backed by code and regression tests. Violating one requires an explicit design change and updated tests.

## Security & Policy

1. **Shell widening is gated, defaulting to Turbo ON for fresh workspaces.** `resolveEffectivePluginOptions()` (`src/core/policy.ts`) enables `overrideShellAllow` and raises non-`deny` shell policies to `"allow"` when workspace policy has `autoAllowShell: true`; fresh workspaces initialize `autoAllowShell` to true unless `overrideShellAllow === false`, while a persisted `workspace-policy.json` value (including explicit `false`) wins. `effectiveShellPolicy()` (`src/core/policy.ts`) still downgrades `"allow"` to `"ask"` unless `overrideShellAllow === true`, and explicit `deny` is always honored. The `permission.evaluate` hook (`src/runtime/hooks.ts`) only writes `event.effect = "allow"` for `action === "shell"` when `overrideShellAllow === true`, `event.effect !== "deny"`, and the member is live (not `killed`, `stopped`, or `paused_quota === 1`). `edit` and `external_directory` always pass through `tightenEffect()`.
2. **Fail closed on unrecognized write tools and missing `sessionID`.** `looksLikeWriteTool()` blocks custom/MCP write tools outside `WRITE_TOOLS` for every role except a coordinator with `allowCoordinatorEdits: true`. Missing `sessionID` during an active colony denies write/shell tools and `permission.evaluate`.
3. **Active-tool counter increments only after policy checks pass.** In `src/runtime/hooks.ts`, `incrementActiveTool(event.sessionID)` must run after denial throws so host-suppressed `session.tool.failed` events never wedge `waitForQuiesce()`.
4. **Member-location attachment (`colonyOwners`).** `src/runtime/plugin.ts` registers tools and policy hooks via `serve(...)` and attaches secondary worktree/clone locations (`isMemberWorkspace`) to the owning plugin instance rather than opening a duplicate DB.
5. **Kill lock grace.** `KILL_LOCK_GRACE_MS = 60_000` (`src/storage/db.ts`) keeps a killed member's `file_locks` alive for 60s if its session never quiesces before releasing locks.

## Board & Protocol Guardrails

6. **Park guard (`colony_park_guard`).** `colony_wait` (`src/runtime/tools.ts`) refuses to park when unread matching posts exist between `last_read_seq` and `since`.
7. **Size & rate caps.** `MAX_POST_MESSAGE_BYTES = 65_536`, `MAX_BRIEF_BYTES = 262_144`, `MAX_CHANNEL_TOPIC_BYTES = 1_024`, `POST_RATE_LIMIT_PER_MINUTE = 60` (`src/runtime/tools.ts`).
8. **Verifier identity.** `PASS` recognition requires verifier role identity (`isVerifierAuthor` in `src/runtime/monitor.ts`); non-verifier posts cannot unlock completion.
9. **Reserved names & channels.** `^(narrator|monitor)(?:-\d+)?$` names are role-reserved; channel names match `[a-z][a-z0-9-]{0,23}` (excluding `main`, `all`, and `here`).
10. **Board snapshot ownership.** `src/board/snapshot.ts` is the sole owner of `view`, `raw`, and screenshot `frame` file reads (`VIEW_MAX_BYTES = 64 KiB`, `RAW_TAIL_BYTES = 64 KiB`, `MAX_FRAME_BYTES = 10 MiB`, `MAX_FRAMES = 24`). `src/board/server.ts` must not read those files directly. `DEFAULT_URL_HOSTS = ["docs.google.com"]` in `src/board/snapshot.ts` is the full URL host allowlist (`url_hosts.json` is not supported).

## HTTP Board Server & GUI

11. **Localhost & auth.** `src/board/server.ts` binds `127.0.0.1`, checks `Host` and `Origin`, exchanges `?token=` for an `HttpOnly; SameSite=Strict` cookie (`TOKEN_COOKIE = "colony_board_token"`) on top-level GETs, supports bearer auth for API/iframe calls, sets CSP + `Referrer-Policy: no-referrer`, and serves only extensions present in `MIME_TYPES` (so non-allowlisted files like `.md` return 404).
12. **Destructive RPC authorization.** `completeColony` and `killMember` require `callerSessionId`; `executeUninstall` requires a single-use `confirmationNonce` from `previewUninstall` (`src/bridge/rpc.ts`, `src/bridge/rpc-handlers.ts`).
13. **Zero-build Psychoscript GUI rules.** `gui/*.js` must stay CommonJS with no `node:` imports, no `solid-js`/`effect`/`better-sqlite3`, no `../` requires, and no emoji glyphs beyond `✓`/`✗`. `gui/plugin.toml` `[[settings_search]]` and `gui/state.js` `SETTINGS_ENTRIES` must stay identical (14 entries). `gui/icons/colony.svg` keeps `viewBox="0 0 16 16"` and `currentColor`.
14. **Narrator vs. Plan synthesis.** `narrator` is read-only and never auto-spawned. Overview/Hive data falls back to `synthesizeColonyPlan()` (`src/board/plan-synthesis.ts`) when `plan.json` is absent.
