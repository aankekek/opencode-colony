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

## ICM Documentation

- `AGENTS.md`: strictly `<= 60` lines (catalog & routing only).
- `CLAUDE.md`: `@AGENTS.md` pointer.
- Every scoped `CONTEXT.md`: `<= 120` lines, naming owned files, public contract, boundaries, and test coverage.
- Link files with relative Markdown paths so `_tools/links.py` verifies them.
- Archive obsolete upstream reference docs under `_archive/` with a provenance header; never delete historical evidence silently.
