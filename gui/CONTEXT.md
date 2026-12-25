# `gui/` — Zero-Build Psychoscript Desktop GUI

Exported via `"./gui-experimental": "./gui/plugin.toml"` for **OpenCode Desktop 2.6.7+** (Rune GPU UI). Zero build step — loaded directly as CommonJS `.js` modules.

| File | Responsibility |
| --- | --- |
| [plugin.toml](plugin.toml) | Manifest (`contract = "1.22"`, `capabilities = ["server-rpc", "embeds"]`, global `settings` store, 14 `[[settings_search]]` entries) |
| [init.js](init.js) | Window entry (`plugin.defineWindow`); wires RPC sync, split-pane/side panel, titlebar pill, composer pill, bottom strip, dialogs, commands, toasts |
| [state.js](state.js) | `SETTINGS_ENTRIES` (14 entries), snapshot normalizer, counts, `createDismissGuard()`, byte/model formatters |
| [panel.js](panel.js) | Colony side tab / split pane embedding `boardUrl` with native Rune fallback and history switcher |
| [settings.js](settings.js) | `SettingsPage` (`"Colony Board"`) toggles + runtime status + `autoSpawnVerifier`, `autoSpawnMonitor`, `autoAllowShell` (Turbo) |
| [model_picker.js](model_picker.js) | Two-level searchable model & variant picker (`groupModelOptions()`) |
| [recommended_models.js](recommended_models.js) | Sorted model option builder & recommended role model presets |
| [control_dialog.js](control_dialog.js) | Colony control overlay (members, role models, stop/complete actions) |
| [onboarding_dialog.js](onboarding_dialog.js) | Role model onboarding wizard |
| [uninstall_dialog.js](uninstall_dialog.js) | Interactive 5-category uninstall checklist backed by `previewUninstall` / `executeUninstall` |
| [tsconfig.json](tsconfig.json) | Extends `@opencode/plugin/gui-experimental/tsconfig.json` |
| `icons/colony.svg` | 16x16 `currentColor` icon (no script/foreignObject/external href) |

## Hard Rules (enforced by `test/gui-bundle.test.ts`)

- CommonJS only; no `node:` imports, no `solid-js`/`effect`/`better-sqlite3`, no `../` requires, no emoji glyphs beyond `✓`/`✗`.
- `plugin.toml` `[[settings_search]]` IDs must match `state.js` `SETTINGS_ENTRIES` in exact order (14 items).

## Verify

`bun run build:gui`, [gui-bundle.test.ts](../test/gui-bundle.test.ts), [gui-types.test.ts](../test/gui-types.test.ts), [gui-dismissed.test.ts](../test/gui-dismissed.test.ts).
