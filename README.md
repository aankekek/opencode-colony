# OpenCode Colony (`opencode-colony`)

> **Note:** This project is 100% vibecoded — I really like how Colony Mode works in Antigravity, so I recreated it for OpenCode v2. Expect rough edges and feel free to fork or open issues!

A colony plugin for **OpenCode Desktop 2.6.7+** (`@opencode/plugin@2.6.7`, Rune GPU UI): one coordinator session delegates to parallel workers, each in its own Git workspace, while an independent verifier checks the result before the colony is allowed to finish.

For AI agents and contributors navigating the codebase, start at [AGENTS.md](AGENTS.md) and [CONTEXT.md](CONTEXT.md) (ICM System Map under `_map/`).

## What a colony actually is

A **coordinator** is the session you talk to. You run `/colony <task>` in it, and instead of doing the work itself it splits the task into briefs and spawns workers. It keeps its own hands off the files.

A **worker** is a child session with one slice of the job. Each worker gets a brief, a name like `parser`, and optionally its own workspace: a Git worktree or a full clone, so two workers can edit in parallel without fighting over the same files. Workers report back by posting to the board.

A **verifier** is a separate session that re-checks the finished work. It is read-only: it reads the board, inspects diffs, and runs checks. Only after it posts `PASS` should the coordinator call `colony{action:"complete"}`.

The **board** is the shared message log. Every post gets a sequence number (`#12`), so members can cite each other and sleep until something new arrives. Channels (`#main`, `#tests`, ...) keep unrelated chatter apart.

## What you need

| Requirement | Why |
| --- | --- |
| OpenCode Desktop 2.6.7+ (`@opencode/plugin@2.6.7`) | Uses the 2.6.7 plugin API and zero-build Psychoscript GUI (`gui/plugin.toml`, Rune GPU UI); older/newer majors may not load. |
| [Bun](https://bun.sh) | Installs dependencies, runs tests, and type-checks the plugin and GUI manifest (`gui/tsconfig.json`). |
| Python 3 | Runs the optional stdlib ICM validator (`bun run check:icm`). |
| Git | Required for `workspace:"share"` (worktrees) and Git-based `workspace:"branch"` (clones). `workspace:"branch"` also supports bounded non-git directory copies (`branchCopyMaxEntries` / `branchCopyMaxBytes`), and `workspace:"inherit"` shares one folder. |

## Install — pick one

| Option | Scope | Command/effort | Desktop UI (tab, pills, Settings)? |
| --- | --- | --- | --- |
| **A** | Global | One command | Yes |
| **B** | Global | Edit one JSON file | Yes |
| **C** | Project only | Edit one JSONC file | No, not in current builds |
| **D** | Global + project | Both of the above | Yes; project options win for that repo |
| **E** | Another clone/folder | Absolute path + install | Yes, after `bun install` |

"Global" means OpenCode's user config: `~/.config/opencode/opencode.json` (Windows: `%USERPROFILE%\.config\opencode\opencode.json`). The desktop tab (or split pane when `preferSplitPane` is enabled), composer pill, titlebar pill, and **Settings → Colony Board** load from the global entry via the zero-build Psychoscript manifest in `gui/` (`gui/plugin.toml` + `.js` modules, exported as `"./gui-experimental": "./gui/plugin.toml"`). There is no Vite/Electron build step and no compiled GUI bundle.

`gui/plugin.toml` declares `capabilities = ["server-rpc", "embeds"]`. On first launch, OpenCode Desktop may prompt you to approve these capabilities in **Settings → Extensions → Plugins**.

### A. Global, one command

```bash
bun run install:plugin
```

This installs dependencies if `node_modules/` is missing, validates the manifest, and registers this repository root in your global config. Pass `--rebuild` to also run `bun run typecheck`: `bun run install:plugin --rebuild`. (Upgrading from an older `<repo>/tools/opencode-colony` registration? Re-running `bun run install:plugin` migrates the path in place and preserves your `options`.) Then **fully quit and reopen OpenCode Desktop** — a reload is not enough. (During development, OpenCode supports live GUI hot-reloading via `--plugin-hot`.)

### B. Global, by hand

```bash
bun install && bun run build:gui
```

```jsonc
// ~/.config/opencode/opencode.json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "C:/Users/you/Desktop/opencode-colony",
      "options": {
        "boardServer": true
      }
    }
  ]
}
```

`package` must be an absolute path to the repo root (forward slashes work on Windows). Restart OpenCode Desktop after saving.

### C. Project only

```jsonc
// .opencode/opencode.jsonc — path is relative to this config file
{
  "plugins": [
    {
      "package": "../",
      "options": { "boardServer": true }
    }
  ]
}
```

This is enough for the tools and the board server. The desktop tab, pills, and Settings page need the **global** entry in current builds.

### D. Global + project

Do A or B, then add C as well. Project options win for that repo; keep the global entry so the GUI loads.

### E. From another folder or clone

Point `package` at the absolute path of that clone and run `bun install` inside it once (optionally `bun run build:gui`). The Desktop GUI loads directly from `gui/plugin.toml` and its zero-build `.js` modules.

### Check it worked

- [ ] On first launch, approve `capabilities = ["server-rpc", "embeds"]` if OpenCode Desktop prompts in **Settings → Extensions → Plugins**.
- [ ] `/colony-models` lists models and their variants.
- [ ] **Settings → Colony Board** exists.
- [ ] There is deliberately **no composer pill yet** — the pill and tab are per-session and only appear after a colony is summoned in that session.
- [ ] Run `/colony hello`. A composer pill and a **Colony** side tab (or split pane when supported and enabled) appear, and the board opens from that tab.
- [ ] **Settings → Colony Board → Colony Runtime** says it is connected, with a colony count.

Long version, per-OS paths, and upgrade notes: [docs/INSTALL.md](docs/INSTALL.md).

## Your first colony

```text
/colony build a login page
```

1. `/colony` makes this session the coordinator and injects the coordinator protocol.
2. The coordinator lists independent units, records them with `colony{action:"plan"}`, and sizes the colony from it (up to `maxWorkers`, default 6). It does not edit files.
3. Each worker does its slice in its own workspace, then posts a `[done]` handoff.
4. The verifier is auto-spawned (default) incrementally and/or once worker tracks finish, or woken if one already exists. It posts `PASS` or `FAIL` with file:line issues.
5. The coordinator summarises and calls `colony{action:"complete"}`, tearing down members, workspaces, and locks. Run `/colony stop` or `/colony-stop` (or click **Exit Colony** in the UI) to leave Colony mode and restore normal session permissions.

## The four tools

| Tool | What it does |
| --- | --- |
| `colony` | Management (`status`, `models`, `plan`, `add`, `model`, `kill`, `title`, `channel`, `claim`, `complete`). |
| `post_message` | Posts `text` to a `channel`. Mentions (`@name`, `@all`, `@#channel`) wake members. `mark_done` (or `[done]`) closes assigned units. |
| `read_board` | Reads posts since a sequence (`since`, `limit`, `channel`, `status`). |
| `colony_wait` | Sleeps at zero tokens until a matching post arrives (`since`, `mentions_only`). |

`add` supports `n`, `tasks`, `workspace` (`inherit` \| `share` \| `branch`), `fork`, `channels`, `owned_globs`, and `task_ids`. When a plan exists, `add` rejects batches larger than open units, `task_ids` on non-workers, already-taken ids, `tasks: []`, and requests past `maxWorkers` or `maxShardsPerAdd`.

## Models and variants

Nothing is auto-picked. Workers inherit the coordinator's model and variant unless you say otherwise:

1. **Tool:** `colony{action:"models"}`, then `colony{action:"add", model:"provider/model#variant"}` or `colony{action:"model", name:"parser", variant:"high"}`.
2. **Slash command:** `/colony-models` lists available models and variants.
3. **Colony Board UI / Desktop GUI:** **Members** tab or the **two-level model picker** popover (provider/model → variant); changes apply to waiting members live.
4. **Config:** `options.roleModels`, e.g. `{ "worker": "anthropic/claude-sonnet-4-6#high" }`. `roleModels` overrides values saved in `role-models.json`.

## Configuration reference

Options go under the plugin entry's `options` object.

| Option | Default | Effect |
| --- | --- | --- |
| `stallTimeoutMs` | `180000` | Idle time before the monitor nudges a stuck colony. |
| `monitorIntervalMs` | `30000` | How often the monitor checks for stalls. |
| `allowCoordinatorEdits` | `false` | Let the coordinator edit files. Off by default so it delegates. |
| `lockUnregisteredSessions` | `false` | When `true`, fail closed on edit/shell/external_directory from non-member sessions while a colony is active. |
| `overrideShellAllow` | `false` | Let a resolved shell policy of `"allow"` override the host's own permission. Without it the plugin only ever tightens shell. |
| `coordinatorShellPolicy` | `"ask"` (`"allow"` only when `overrideShellAllow`) | Shell policy for the coordinator. |
| `workerShellPolicy` | `"ask"` | Shell policy for workers. `"deny"` or `"ask"` is safer unless workers use isolated worktrees. |
| `verifierShellPolicy` | `"ask"` | `"ask"` lets you approve read-only checks; `"deny"` keeps the verifier strictly read-only. |
| `roleModels` | `{}` | Per-role manual `provider/model#variant` defaults. |
| `boardServer` | `true` | Serve the local Colony Board UI on `127.0.0.1`. |
| `boardPort` | `0` | Board port; `0` means an ephemeral port. |
| `dbPath` | unset | Explicit SQLite path. Defaults to `~/.opencode-colony/<hash>/board.db`. |
| `autoSpawnVerifier` | `true` | Spawn/wake a verifier when worker tracks finish. |
| `autoSpawnMonitor` | `false` | Auto-spawn `@monitor` stall watchdog when a worker spawns (also toggleable live in GUI Settings via `workspace-policy.json`). |
| `maxWorkers` | `6` | Cap live workers per colony; requests with more units are grouped by area. |
| `maxShardsPerAdd` | `8` | Cap members created by one `add`. Larger batches are rejected, not split. |
| `quotaResumeDelayMs` | `30000` | Base backoff delay in ms before auto-resuming a quota-paused member (up to 3 attempts). |
| `branchCopyMaxEntries` | `5000` | Max file/dir entries when copying a non-git workspace in `branch` mode. |
| `branchCopyMaxBytes` | `268435456` | Max total bytes (256 MiB) when copying a non-git workspace in `branch` mode. |
| `debugEvents` | `false` | Log raw event payloads to `events.debug.jsonl`. |
| `debugHooks` | `false` | Log permission and execute hooks to `hooks.debug.jsonl`. |

GUI **Settings → Colony Board** also persists `preferSplitPane` (open Colony Board alongside the session in a split pane when supported) in the global GUI store and `autoAllowShell` (Turbo shell auto-allow for this workspace) / `autoSpawnMonitor` in `<dataDir>/workspace-policy.json`.

> **Shell note:** Shell execution is **not** path-contained. Enabling `overrideShellAllow: true` (or the GUI **Auto-allow colony shell (Turbo)** toggle) lets permitted shell commands run with your user's reach. Use a container or VM for hard containment.

## Where your data lives

Per repo: `~/.opencode-colony/<repoHash>/` (first 12 hex chars of `sha256(canonical workspace root)`, lowercased on Windows).

```text
~/.opencode-colony/
  role-models.json                 # shared across repos (unless dbPath is set)
  <repoHash>/
    board.db                       # SQLite, WAL mode
    workspace-policy.json          # GUI toggles: autoAllowShell, autoSpawnMonitor
    colonies/<colonyId>/members.json  # mirror of member rows
    colonies/<colonyId>/board.jsonl   # append-only post mirror
    worktrees/<colonyId>/<name>/    # workspace:"share"
    clones/<colonyId>/<name>/       # workspace:"branch"
    events.debug.jsonl             # only with debugEvents
    hooks.debug.jsonl              # only with debugHooks
```

## Development and tests

```bash
bun install --frozen-lockfile
bun run typecheck
bun run build:gui
bun test --timeout 30000
bun run check:icm
```

CI (`.github/workflows/ci.yml`) runs on both `ubuntu-latest` and `windows-latest`: `bun install --frozen-lockfile`, `typecheck`, `build:gui`, `check:icm`, and `bun test --timeout 30000`.

More docs:
- [docs/INSTALL.md](docs/INSTALL.md) — install and upgrade options
- [docs/UNINSTALL.md](docs/UNINSTALL.md) — GUI, CLI, and manual uninstall checklists
- [docs/architecture-blueprint.md](docs/architecture-blueprint.md) — Antigravity parity blueprint & compiled limits
- [docs/opencode-tab-integration.md](docs/opencode-tab-integration.md) — Desktop Psychoscript UI surfaces
- [_map/CONTEXT.md](_map/CONTEXT.md) — live System Map (nouns, movements, impact index, audit ledger)

## Uninstall

1. **GUI:** **Settings → Colony Board → Uninstall...** (or Command Palette → `Uninstall Colony Plugin`).
2. **CLI:**

```bash
bun run uninstall:dry-run   # preview exact paths
bun run uninstall           # confirm and remove
```

3. **Manual:** [docs/UNINSTALL.md](docs/UNINSTALL.md).
