# OpenCode Desktop GUI Integration (`opencode-colony`)

The `opencode-colony` plugin targets **OpenCode Desktop 2.6.7+** (`@opencode/plugin@2.6.7`, Rune GPU UI) using the zero-build Psychoscript plugin format. The GUI lives in `gui/` (`gui/plugin.toml` + zero-build `.js` modules), exported via `"./gui-experimental": "./gui/plugin.toml"`, with no Vite/Electron build step and no compiled bundle.

`gui/plugin.toml` declares `capabilities = ["server-rpc", "embeds"]` and a global `settings` store (`[[stores]]`). On first launch, OpenCode Desktop may prompt you to approve these capabilities in **Settings → Extensions → Plugins**.

## Psychoscript Surfaces

- **Colony Side Tab / Split Pane (`Panel` in `gui/panel.js`)**: Session side-pane panel (or split pane alongside the session when `preferSplitPane` is enabled and supported) displaying the Colony Board web view via isolated `Embeds` (`boardUrl`), with a native Rune UI fallback when embeds are unavailable. Includes live theme synchronization, click-to-open member sessions, colony history switching, Refresh, Settings shortcut, and confirmed Complete / Exit Colony actions.
- **Titlebar Pill (`TitlebarItem`)**: Displays active colony status (`Buzzing` / `Dozing`, active/waiting/post counts, warning indicator when `paused_quota` or `stalled`). Clicking toggles/focuses the Colony panel.
- **Composer Pill (`ComposerPill`)** — `deriveComposerPill()` in [gui/state.js](../gui/state.js) keeps the Buzzing/Dozing label and puts active worker handles, plan progress and verifier details in the accessible title. An animated bee marks activity and a pair of Zs marks rest. Desktop holds the bee still with reduced motion. A magnifier indicates verification, a check or cross indicates the verdict, and pause or warning icons flag quota pauses and stalls. Clicking opens Colony Control.
- **Bottom Strip (`Slot` at `"window.bottom"`)**: Optional one-line summary bar, hidden when the side panel is visible unless `withSidePanel` is enabled.
- **Settings (`SettingsPage` `"Colony Board"` in `gui/settings.js`)**: Persists `sidebarShow`, `preferSplitPane`, `pillbarShow`, `showWhenIdle`, `composerPill`, `bottomStrip`, `withSidePanel`, and `toastEnabled` in the global `settings` store, plus live RPC toggles for `autoSpawnVerifier`, `autoSpawnMonitor`, and `autoAllowShell` (Turbo shell auto-allow, default ON for fresh workspaces, stored per workspace in `workspace-policy.json`).
- **Dialogs (`Dialog`s)**: Confirmation and workflow dialogs including Complete Colony / Control (`gui/control_dialog.js`), Role Model onboarding wizard (`gui/onboarding_dialog.js`), and Uninstall Colony Plugin checklist (`gui/uninstall_dialog.js`).
- **Two-Level Model Picker (`Popover` in `gui/model_picker.js`)**: Searchable two-level picker (model → variant) for assigning `provider/model#variant` defaults per role.
- **Commands & Menu (`Commands` & `session.panel` `MenuItem`)**: Registers Command Palette / shortcut commands (e.g. `Open Colony Board`, `Uninstall Colony Plugin`) and the `session.panel` menu item.

## Development

`bun run build:gui` and `bun run install:plugin --rebuild` validate/type-check `gui/tsconfig.json`. OpenCode supports live GUI hot-reloading via `--plugin-hot`.

```bash
bun run build:gui
bun run typecheck
bun test --timeout 30000
```
