# Definition of Done

Before concluding any change in `opencode-colony`:

1. **Dependencies & types:** `bun run typecheck` exits `0` (covers `index.ts`, `src/**/*.ts`, `scripts/**/*.ts`, `test/**/*.ts`, and `gui/tsconfig.json`).
2. **GUI manifest & contract:** `bun run build:gui` exits `0`.
3. **Tests:** `bun test --timeout 30000` passes with `0` failures. Add regression tests for behavior or contract changes.
4. **ICM integrity:** `bun run check:icm` (`python3 _tools/check_icm.py`) exits `0` (validates `AGENTS.md` cap, `CONTEXT.md` presence/caps, absence of stale flattened-path or ghost-doc references, and zero broken links).
5. **CLI dry-run (when touching `scripts/` or `src/bridge/uninstall.ts`):** `bun run uninstall:dry-run` exits `0` and reports the repo root as both `Workspace` and `Plugin root`.
6. **System Map freshness:** If you added/renamed modules, changed `PluginOptions`, RPC methods, SQLite tables, or `SETTINGS_ENTRIES`, update [_map/nouns.md](../_map/nouns.md), [_map/impact.md](../_map/impact.md), and the affected `CONTEXT.md`.
