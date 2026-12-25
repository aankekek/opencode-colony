# `src/bridge/` — RPC Bridge & Uninstaller Core

Connects the server plugin runtime to the Desktop Psychoscript GUI (`local.opencode-colony`) and implements safe discovery/removal of Colony artifacts.

| File | Contract |
| --- | --- |
| [rpc.ts](rpc.ts) | Exported via `package.json` `"./rpc"`; defines `COLONY_RPC_DEF` (12 methods + `changed` event) and standard-schema validators plus shared TypeScript types |
| [rpc-handlers.ts](rpc-handlers.ts) | `createRpcHandlers()` — implements `getBoardInfo`, `getColonySnapshot`, `listColonies`, `completeColony`, `killMember`, `getRoleConfig`, `setRoleModel`, `setAutoSpawnVerifier`, `setAutoAllowShell`, `setAutoSpawnMonitor`, `previewUninstall`, `executeUninstall` |
| [uninstall.ts](uninstall.ts) | `stripJsonComments()`, `removeColonyFromConfigContent(raw, opts?)`, `buildUninstallPlan()`, `verifyUninstall()`, `executeUninstallPlan()` |

## Safety Rules

- `completeColony` and `killMember` require `callerSessionId` authorization.
- `executeUninstall` requires a short-lived, single-use `confirmationNonce` issued by `previewUninstall` (`UNINSTALL_CONFIRMATION_TTL_MS = 5 min`).
- `removeColonyFromConfigContent()` matches `opencode-colony` / `local.opencode-colony` and relative filesystem entries (e.g. `"../"` or legacy `".."` in `.opencode/opencode.jsonc`) when `configPath` + `pluginRoot` are passed.
- Temp cleanup only deletes `colony-*` dirs carrying runtime ownership artifacts (`board.db`, `.colony-dircopy`, `members.json`, `board.jsonl`) and exact `opencode-debug.json`.

## Tests

[rpc-bridge.test.ts](../../test/rpc-bridge.test.ts), [kill-grace.test.ts](../../test/kill-grace.test.ts), [uninstall.test.ts](../../test/uninstall.test.ts), [adversarial-p0-p1.test.ts](../../test/adversarial-p0-p1.test.ts).
