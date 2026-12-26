# Repository Conventions

## TypeScript & Runtime (`index.ts`, `src/`, `scripts/`, `test/`)

- **Module format:** ESM (`"type": "module"` in `package.json`), strict TypeScript (`tsconfig.json`, `target: "ES2023"`, `moduleResolution: "bundler"`).
- **Relative imports:** Always use `.js` extensions on relative imports (e.g. `import { ColonyBoardDB } from "../storage/db.js"`).
- **Domain boundaries:** Keep pure logic in `src/core/`, SQLite persistence in `src/storage/`, git/filesystem isolation in `src/workspace/`, host orchestration in `src/runtime/`, HTTP UI/plan synthesis in `src/board/`, and RPC/uninstall in `src/bridge/`.
- **Error hygiene:** Best-effort teardown/debug paths log warnings and continue; security/policy paths fail closed.

## Psychoscript Desktop GUI (`gui/`)

- **Zero-build CommonJS:** Use `require("@opencode/ui")`, `require("@opencode/plugin")`, and sibling `require("./file.js")` only. No bundler step exists.
- **Typing:** Annotate with JSDoc `@typedef {import("./...").Type}` checked by `tsc --noEmit -p gui/tsconfig.json`.
- **Manifest:** `gui/plugin.toml` must stay valid against `node_modules/@opencode/plugin/gui-experimental/plugin.schema.json`.

## Tests (`test/`)

- Use `bun:test` with isolated temporary directories (`mkdtempSync(join(tmpdir(), "colony-..."))`) and clean up in `finally`.
- Never mutate real `~/.config/opencode/` or `~/.opencode-colony/` in tests; pass explicit `homeDir`, `tempDir`, `globalConfigDirs`, or `dbPath`.
- Keep Windows path semantics (case-insensitive roots, drive letters, CRLF) in mind — CI runs on both `ubuntu-latest` and `windows-latest`.

## Documentation & Verification

- Keep [AGENTS.md](../../AGENTS.md) concise (`<= 60` lines) as the contributor and agent entry point; [CLAUDE.md](../../CLAUDE.md) stays an `@AGENTS.md` pointer.
- Link repository files with relative Markdown paths.
- Run `bun run uninstall:dry-run` when touching `scripts/` or `src/bridge/uninstall.ts`.
- Update [nouns.md](nouns.md) and [impact.md](impact.md) when adding/renaming modules, changing `PluginOptions`, RPC methods, SQLite tables, or `SETTINGS_ENTRIES`.
