# Installing OpenCode Colony

Long form of the install options in the [root README](../README.md). Pick one option, then run the checks at the end.

## Before you start

- **OpenCode Desktop 2.6.7+** using `@opencode/plugin@2.6.7` (zero-build Psychoscript `gui/plugin.toml`, Rune GPU UI).
- **Bun** on your `PATH` (`bun --version`).
- **Git** if you want isolated workspaces (`share` or `branch`).
- A checkout of this repo. The plugin package lives directly at the repository root (`package.json`, `index.ts`, `gui/`).

The Desktop GUI lives in `gui/` (`gui/plugin.toml` + zero-build `.js` modules), exported via `"./gui-experimental": "./gui/plugin.toml"`. There is no Vite/Electron build step and no compiled GUI bundle. `gui/plugin.toml` declares `capabilities = ["server-rpc", "embeds"]`; on first launch, OpenCode Desktop may prompt you to approve them in **Settings → Extensions → Plugins**.

Config file locations:

| OS | Global config |
| --- | --- |
| Windows | `%USERPROFILE%\.config\opencode\opencode.json` |
| macOS / Linux | `~/.config/opencode/opencode.json` |

The project file is `.opencode/opencode.jsonc` at the repo root.

## Option A — global, one command

```bash
bun run install:plugin
```

What the script does:

1. Runs `bun install` if `node_modules/` is missing.
2. Validates `package.json` `exports["./gui-experimental"]` → `gui/plugin.toml` and its entry file (`gui/init.js`). Pass `--rebuild` to also run `bun run typecheck`.
3. Adds or updates one entry in the global config, pointing `package` at this repository root's absolute path.
4. Prints the config path it touched.

If an existing `opencode-colony` entry is found (including older `<repo>/tools/opencode-colony` paths), it is replaced in place and its `options` are preserved. If none exists, a new entry with `{ "boardServer": true }` is appended.

Then **fully quit and reopen OpenCode Desktop**. Use Quit, not "reload window". On first launch, approve `capabilities = ["server-rpc", "embeds"]` if prompted in **Settings → Extensions → Plugins**.

## Option B — global, by hand

```bash
bun install
bun run build:gui
```

Edit the global config (create it if absent):

```jsonc
// Windows: %USERPROFILE%\.config\opencode\opencode.json
// macOS/Linux: ~/.config/opencode/opencode.json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "C:/Users/you/Desktop/opencode-colony",
      "options": {
        "stallTimeoutMs": 180000,
        "monitorIntervalMs": 30000,
        "boardServer": true,
        "boardPort": 0
      }
    }
  ]
}
```

`package` is an absolute path to the repository root (the folder containing `package.json`), not to `index.ts`. Forward slashes are fine on Windows. Restart the app.

## Option C — project only

```jsonc
// .opencode/opencode.jsonc — resolved relative to this file
{
  "plugins": [
    {
      "package": "../",
      "options": { "boardServer": true }
    }
  ]
}
```

This registers the plugin for this repo only. The tools and board server work. The **desktop tab, pills, and Settings page need the global entry** in current builds, so use this together with A, B, or D if you want the UI.

## Option D — global + project

Install globally (A or B), then add the project entry (C). OpenCode reads both. For that repo, **project options win** over global options; the global entry is what lets the desktop GUI load. This is the setup used by this repo's own `.opencode/opencode.jsonc`.

## Option E — another folder or clone

Copy or clone the repo anywhere, then point both paths at that location:

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/clone",
      "options": { "boardServer": true }
    }
  ]
}
```

Run `bun install` inside that folder once (and optionally `bun run build:gui`). The `gui/` directory must exist locally; no Vite/Electron build artifact is required.

## Verify each layer

1. **Plugin loaded.** In the coordinator session, `/colony-models` returns a model list. Or open **Settings → Colony Board**; the runtime row says it is connected to `local.opencode-colony` with a colony count.
2. **GUI loaded.** **Settings → Colony Board** exists, and after `/colony` a **Colony** side tab (or split pane) and composer pill appear. Before any colony, no pill is expected — that is per-session on purpose.
3. **Board up.** The `open_board` value returned by `colony{action:"status"}` looks like `http://127.0.0.1:<port>/?token=<hex>`. Top-level browser loads swap `?token=` for an HttpOnly cookie; API calls without auth return `401`.

If a layer fails, confirm `capabilities = ["server-rpc", "embeds"]` are approved in **Settings → Extensions → Plugins** and restart the app.

## Updating (including from legacy `tools/opencode-colony/` layout)

```bash
git pull
bun install
bun run build:gui
bun run install:plugin   # updates legacy <repo>/tools/opencode-colony paths in place
```

Restart OpenCode Desktop (or run OpenCode with `--plugin-hot` for live GUI hot-reloading).

## Uninstalling

```bash
bun run uninstall:dry-run   # list exact paths
bun run uninstall           # confirm and remove
```

In the GUI: **Settings → Colony Board → Uninstall...** or Command Palette → `Uninstall Colony Plugin`.

Manual steps and recovery: [UNINSTALL.md](UNINSTALL.md).
