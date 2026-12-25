# OpenCode Desktop GUI Integration (`opencode-colony`)

The `opencode-colony` plugin provides a native SolidJS OpenCode Desktop GUI (`dist/gui-experimental.cjs`) built with `@opencode/plugin/gui`, `ctx.ui.*`, `solid-js`, and `effect` (`Schema` for `ctx.storage.store`).

## Surfaces

- **Colony Side Tab (`Panel`, `region: "side"`)**: Lazy-loaded via Solid `lazy()`. Embeds the Pixel-Bee Web View (`boardUrl` iframe) with live theme synchronization (`colony:theme`), click-to-open member sessions (`colony:open_session`), a colony history switcher (`listColonies`), Refresh button, Settings shortcut, and a confirmed Complete Colony dialog (`ctx.dialogs.open` + `ctx.ui.Dialog`).
- **Titlebar Pill (`TitlebarItem`)**: Displays `🐝 Colony: Buzzing (N active · P posts)` or `🐝 Colony: Dozing` (plus warning indicator when `paused_quota` or `stalled`). Clicking toggles/focuses the Colony side tab.
- **Composer Pill (`ComposerPill`)**: Compact pill above the message box showing Buzzing/Dozing status with `tone: "warning" | "danger"` and opening the Colony Control overlay.
- **Bottom Strip (`Slot` at `"window.bottom"`)**: Optional one-line summary bar, hidden when the side panel is visible unless `withSidePanel` is enabled.
- **Settings (`SettingsPage` `"Colony Board"`)**: Persists `sidebarShow`, `pillbarShow`, `showWhenIdle`, `composerPill`, `bottomStrip`, `withSidePanel`, and `toastEnabled` in `ctx.storage.store`, plus toggles `Auto-spawn verifier` via `local.opencode-colony` RPC.
- **Commands & Menu**: `Open Colony Board` (`mod+shift+s`, `/colony-board`) and `session.panel` menu item.

## Development

```bash
bun run build:gui
bun run dev:gui
bun test test/gui-bundle.test.ts
```
