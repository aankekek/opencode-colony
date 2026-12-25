# OpenCode Desktop GUI Integration (`opencode-colony`)

The `opencode-colony` plugin targets **OpenCode Desktop 2.6.7+** (`@opencode/plugin@2.6.7`, Rune GPU UI) using the zero-build Psychoscript plugin format. The GUI lives in `tools/opencode-colony/gui/` (`gui/plugin.toml` + zero-build `.js` modules), exported via `"./gui-experimental": "./gui/plugin.toml"`, with no Vite/Electron build step and no compiled bundle.

`gui/plugin.toml` declares `capabilities = ["server-rpc", "embeds"]` and a global `settings` store (`[[stores]]`). On first launch, OpenCode Desktop may prompt you to approve these capabilities in **Settings → Extensions → Plugins**.

## Psychoscript Surfaces

- **Colony Side Tab (`Panel`)**: Session side-pane panel displaying the Pixel-Bee Web View via isolated `Embeds` (`boardUrl`), with a native Rune UI fallback when embeds are unavailable. Includes live theme synchronization, click-to-open member sessions, colony history switching, Refresh, Settings shortcut, and a confirmed Complete Colony action.
- **Titlebar Pill (`TitlebarItem`)**: Displays active colony status (`Buzzing` / `Dozing`, active/waiting/post counts, and warning indicator when `paused_quota` or `stalled`). Clicking toggles/focuses the Colony side tab.
- **Composer Pill (`ComposerPill`)**: Compact pill above the message box showing active handles, Buzzing/Dozing status, and verifier state, opening the Colony Control overlay.
- **Bottom Strip (`Slot` at `"window.bottom"`)**: Optional one-line summary bar, hidden when the side panel is visible unless `withSidePanel` is enabled.
- **Settings (`SettingsPage` `"Colony Board"`)**: Persists `sidebarShow`, `pillbarShow`, `showWhenIdle`, `composerPill`, `bottomStrip`, `withSidePanel`, and `toastEnabled` in the global `settings` store, plus toggles `Auto-spawn verifier` via `local.opencode-colony` RPC.
- **Dialogs (`Dialog`s)**: Confirmation and workflow dialogs including Complete Colony, Role Model setup/onboarding, and the Uninstall Colony Plugin checklist.
- **Model Picker (`Popover`)**: Searchable model picker popover for assigning `provider/model#variant` defaults per role.
- **Commands & Menu (`Commands` & `session.panel` `MenuItem`)**: Registers Command Palette / shortcut commands (e.g. `Open Colony Board`, `Uninstall Colony Plugin`) and the `session.panel` menu item.

## Development

`bun run build:gui` and `bun run install:plugin --rebuild` validate the manifest and type-check `gui/tsconfig.json`. OpenCode supports live GUI hot-reloading via `--plugin-hot`.

```bash
bun run build:gui
bun run typecheck
bun test
```
