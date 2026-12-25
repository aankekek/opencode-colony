# `scripts/` — Operator CLI Scripts

Standalone Bun scripts run from the repository root.

| File | npm/bun script | Purpose |
| --- | --- | --- |
| [install.ts](install.ts) | `bun run install:plugin` (`--rebuild`) | Installs deps if `node_modules/` missing, validates `package.json` `./gui-experimental` -> `gui/plugin.toml` + entry (`validateGuiManifest`), runs `typecheck` on `--rebuild`, registers repo root in `~/.config/opencode/opencode.json` (`registerColonyInGlobalConfig`, default `{ boardServer: true }`, preserves existing options) |
| [uninstall.ts](uninstall.ts) | `bun run uninstall` / `bun run uninstall:dry-run` | Interactive or `--yes` removal CLI delegating to [src/bridge/uninstall.ts](../src/bridge/uninstall.ts); detects repo root via `existsSync(join(pluginRoot, ".git"))` first (with legacy `../..` fallback) |

## Tests

[install.test.ts](../test/install.test.ts), [uninstall.test.ts](../test/uninstall.test.ts).
