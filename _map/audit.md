# Live / Leftover / Ghost Audit Ledger

Status ledger produced during the ICM restructure so agents know what is active, archived, or not wired.

## `live` — Active Paths (cite and edit against these)

- `index.ts`, `package.json`, `bun.lock`, `tsconfig.json` — Flattened root plugin package (`@opencode/plugin@2.6.7`).
- `src/types.ts` — Shared TypeScript types and `PluginOptions`.
- `src/core/{mentions,models,policy,prompts,security,verdict}.ts` — Pure domain rules and validators.
- `src/storage/{sqlite,schema,db}.ts` — SQLite wrapper, schema/migrations, `ColonyBoardDB`, JSON/JSONL mirrors.
- `src/workspace/workspace.ts` — `inherit`, `share` (worktree), `branch` (clone/dircopy), pending provision recovery.
- `src/runtime/{plugin,commands,hooks,tools,wake,monitor}.ts` — Plugin lifecycle, slash commands, hooks, event consumer, 4 tools, wakeup controller, stall monitor.
- `src/board/{server,snapshot,plan-synthesis}.ts` — Local HTTP board server, snapshot reader, Hive plan synthesis.
- `src/bridge/{rpc,rpc-handlers,uninstall}.ts` — `local.opencode-colony` RPC contract, handlers, uninstaller core.
- `gui/` — Zero-build Psychoscript Desktop GUI (`plugin.toml`, 9 `.js` modules, `icons/colony.svg`, `tsconfig.json`).
- `assets/colony_board/` — Static web assets (`index.html`, `app.js`, `hive.js`, `gif.js`, `narrator_bootstrap.js`, `styles.css`, `hive.css`).
- `scripts/{install,uninstall}.ts` — CLI installer and uninstaller.
- `test/*.test.ts` (20 suites) + `test/bun-test.d.ts` — Active verification suite.
- `docs/{INSTALL,UNINSTALL,architecture-blueprint,opencode-tab-integration}.md` — Synced user/operator docs.
- `.opencode/opencode.jsonc` — Project-local plugin config pointing at `"package": "../"`.
- `.github/workflows/ci.yml` — Ubuntu + Windows matrix running install, typecheck, `build:gui`, `check:icm`, and `bun test`.

## `leftover` — Quarantined or Reconciled (do not cite as live specs)

- `_archive/upstream-colony-board-README.md` — Original upstream Antigravity sidecar README moved from `assets/colony_board/README.md`. References nonexistent files (`main.mjs`, `remote_board.json`, `ANTIGRAVITY_LS_ADDRESS`, `colony_board_golden_test.go`). Superseded by [assets/colony_board/CONTEXT.md](../assets/colony_board/CONTEXT.md).
- `tools/opencode-colony/` wrapper layout — Flattened to repo root; duplicate `tools/opencode-colony/README.md` (which had drifted defaults) was removed after consolidating into root [README.md](../README.md).
- `sandbox-test-repo/.opencode/opencode.jsonc` handling in [src/bridge/uninstall.ts](../src/bridge/uninstall.ts) / [test/uninstall.test.ts](../test/uninstall.test.ts) — Legacy cleanup support only; the directory itself does not exist in this repo.
- `dist/` cleanup in [src/bridge/uninstall.ts](../src/bridge/uninstall.ts) — Retained solely to clean legacy pre-Psychoscript GUI builds on upgrading machines.

## `ghost` — Partially Wired or Absent (do not implement against these)

- `docs/issues/` — Previously listed in `preserved` by `uninstall.ts` and `UNINSTALL.md`; does not exist in this repository. References removed from active code/docs.
- `narrator` runtime automation — `narrator` exists as a read-only role in `MemberRole`, `policy.ts`, `mentions.ts`, `prompts.ts`, `security.ts`, and `roleModels`, and `src/board/snapshot.ts` reads `view.json`/`view.html` if placed in a colony dir. However, this plugin **does not** auto-spawn `@narrator` or write `view.json`/`view.html`; Overview/Hive relies on `synthesizeColonyPlan()` ([src/board/plan-synthesis.ts](../src/board/plan-synthesis.ts)) unless an external `plan.json` is written.
- `url_hosts.json` allowlist extension — Documented in the archived Antigravity README; `DEFAULT_URL_HOSTS = ["docs.google.com"]` in [src/board/snapshot.ts](../src/board/snapshot.ts) is the entire allowlist in this plugin.
