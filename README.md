# OpenCode Colony (`opencode-colony`)

> **Note:** This project is 100% vibecoded — I really like how Colony Mode works in Antigravity, so I recreated it for OpenCode v2. Expect rough edges and feel free to fork or open issues!

A colony plugin for **OpenCode Desktop 2.6.7+** (`@opencode/plugin@2.6.7`, Rune GPU UI): one coordinator session delegates to parallel workers, each in its own Git workspace, while an independent verifier checks the result before the colony is allowed to finish.

## What a colony actually is

A **coordinator** is the session you talk to. You run `/colony <task>` in it, and instead of doing the work itself it splits the task into briefs and spawns workers. It keeps its own hands off the files.

A **worker** is a child session with one slice of the job. Each worker gets a brief, a name like `parser`, and optionally its own workspace: a Git worktree or a full clone, so two workers can edit in parallel without fighting over the same files. Workers report back by posting to the board.

A **verifier** is a separate session that re-checks the finished work. It is read-only: it reads the board, inspects diffs, and runs checks. Only after it posts `PASS` should the coordinator call `colony{action:"complete"}`.

Why a verifier? Because workers can be confidently wrong. A worker that says "done" has usually tested its own assumption, not the requirement. A second session with a different context and no edit rights catches the gap before you do.

The **board** is the shared message log. Every post gets a sequence number (`#12`), so members can cite each other and sleep until something new arrives. Channels (`#main`, `#tests`, ...) keep unrelated chatter apart.

## What you need

| Requirement | Why |
| --- | --- |
| OpenCode Desktop 2.6.7+ (`@opencode/plugin@2.6.7`) | The plugin uses the 2.6.7 plugin API and zero-build Psychoscript GUI (`gui/plugin.toml`, Rune GPU UI); older/newer majors may not load. |
| [Bun](https://bun.sh) | Installs dependencies, runs tests, and validates/type-checks the GUI manifest (`gui/tsconfig.json`). |
| Git | Required for `workspace:"share"` (worktrees) and Git-based `workspace:"branch"` (clones). `workspace:"branch"` also supports bounded non-git directory copies (`branchCopyMaxEntries` / `branchCopyMaxBytes`), and `workspace:"inherit"` shares one folder. |

## Install — pick one

| Option | Scope | Command/effort | Desktop UI (tab, pills, Settings)? |
| --- | --- | --- | --- |
| **A** | Global | One command | Yes |
| **B** | Global | Edit one JSON file | Yes |
| **C** | Project only | Edit one JSONC file | No, not in current builds |
| **D** | Global + project | Both of the above | Yes; project options win for that repo |
| **E** | Another clone/folder | Absolute path + install | Yes, after `bun install` |

"Global" means OpenCode's user config: `~/.config/opencode/opencode.json` (Windows: `%USERPROFILE%\.config\opencode\opencode.json`). The desktop tab, composer pill, titlebar pill, and **Settings → Colony Board** load from the global entry via the zero-build Psychoscript manifest in `tools/opencode-colony/gui/` (`gui/plugin.toml` + `.js` modules, exported as `"./gui-experimental": "./gui/plugin.toml"`). There is no Vite/Electron build step and no compiled GUI bundle.

`gui/plugin.toml` declares `capabilities = ["server-rpc", "embeds"]`. On first launch, OpenCode Desktop may prompt you to approve these capabilities in **Settings → Extensions → Plugins**.

### A. Global, one command

```bash
cd tools/opencode-colony
bun run install:plugin
```

This installs dependencies if `node_modules` is missing, validates the manifest and type-checks `gui/tsconfig.json`, and registers this folder in your global config. Pass `--rebuild` to force re-running validation/type-checking: `bun run install:plugin --rebuild`. Then **fully quit and reopen OpenCode Desktop** — a reload is not enough. (During development, OpenCode supports live GUI hot-reloading via `--plugin-hot`.)

### B. Global, by hand

Install dependencies (and optionally validate/type-check the GUI), then add the entry:

```bash
cd tools/opencode-colony
bun install && bun run build:gui
```

```jsonc
// ~/.config/opencode/opencode.json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "C:/Users/you/Desktop/opencode-colony/tools/opencode-colony",
      "options": {
        "boardServer": true
      }
    }
  ]
}
```

`package` must be an absolute path (forward slashes work on Windows). Restart OpenCode Desktop after saving.

### C. Project only

```jsonc
// .opencode/opencode.jsonc — path is relative to this config file
{
  "plugins": [
    {
      "package": "../tools/opencode-colony",
      "options": { "boardServer": true }
    }
  ]
}
```

This is enough for the tools and the board server. The desktop tab, pills, and Settings page need the **global** entry in current builds.

### D. Global + project

Do A or B, then add C as well. The project entry lets you change options per repo; for that repo, project options win. Keep the global entry so the GUI loads.

### E. From another folder or clone

Point `package` at the absolute path of that clone and run `bun install` inside it once (optionally `bun run build:gui` to validate the manifest and type-check `gui/tsconfig.json`). The Desktop GUI loads directly from `gui/plugin.toml` and its zero-build `.js` modules — no Vite/Electron build artifact is needed.

### Check it worked

- [ ] On first launch, approve `capabilities = ["server-rpc", "embeds"]` if OpenCode Desktop prompts in **Settings → Extensions → Plugins**.

- [ ] `/colony-models` lists models and their variants.
- [ ] **Settings → Colony Board** exists.
- [ ] There is deliberately **no composer pill yet** — the pill and tab are per-session and only appear after a colony is summoned in that session.
- [ ] Run `/colony hello`. A composer pill and a **Colony** side tab appear, and the board opens from that tab. `colony{action:"status"}` (or `add`/`title`) also returns an `open_board` URL for the same board.
- [ ] **Settings → Colony Board → Colony Runtime** says it is connected, with a colony count.

Long version, per-OS paths, and update notes: [docs/INSTALL.md](docs/INSTALL.md).

## Your first colony

```text
/colony build a login page
```

What happens:

1. `/colony` makes this session the coordinator and injects the coordinator protocol.
2. The coordinator lists the independent units, posts that plan, then sizes the colony from it: one worker per unit for small disjoint sets, batched `tasks` for homogeneous work, and grouping by area up to `maxWorkers` (default 6). It does not edit files.
3. Each worker does its slice in its own workspace, then posts a `[done]` handoff.
4. The verifier is auto-spawned (default) once worker tracks finish, or woken if one already exists. It posts `PASS` or `FAIL` with file:line issues.
5. The coordinator summarises and calls `colony{action:"complete"}`, which tears down members, workspaces, and locks.

Where to watch: the **Colony** side tab (board + members), the composer pill (buzzing/dozing), the titlebar pill (active count and post count), or the board URL directly. The Settings page has the same switches plus auto-spawn.

Do not call `complete` yourself from the coordinator unless the verifier has posted `PASS`; the prompt, monitor, and handoff messages all push that contract.

## The four tools

| Tool | What it does |
| --- | --- |
| `colony` | Management. Actions below. |
| `post_message` | Posts `text` to a `channel`. Mentions (`@name`, `@all`, `@#channel`) wake members. `mark_done` (or a `[done]` post) closes that member's assigned units. |
| `read_board` | Reads posts since a sequence (`since`, `limit`, `channel`, `status`). |
| `colony_wait` | Sleeps at zero tokens until a matching post arrives (`since`, `mentions_only`). |

`colony` actions:

| Action | One-line meaning |
| --- | --- |
| `status` | Current colony, members, models, workspaces, locks, plus unit coverage counts and the task list (`id`, `seq`, `label`, `status`, `assignee`; first 100, with `tasks_truncated` when more). |
| `models` | Lists available `provider/model` entries and their `variants`. `all:true` includes disabled models. |
| `add` | Spawns a worker/verifier/monitor/narrator. Needs `name` + `brief`. |
| `plan` | Records the unit list; `add` assigns units and reports unassigned counts. |
| `model` | Switches a member's model/variant in place, keeping history. |
| `kill` | Stops a member you added. |
| `title` | Renames the colony (coordinator only). |
| `channel` | `create`, `subscribe`, `unsubscribe`, `list`, `archive`. |
| `claim` | Claims file globs (only in `workspace:"inherit"`). |
| `complete` | Ends the colony, tears down children and workspaces (coordinator only). |

`add` extras: `n` spawns `<name>-1..<name>-N`, `tasks` gives each copy its own slice, `workspace` is `inherit` | `share` | `branch`, `fork` copies conversation history from another member (the coordinator's own context cannot be forked), `channels` joins channels at spawn, and `owned_globs` claims write scope up front. When a plan exists, `add` takes `task_ids` (one per spawned worker, workers only); without them it assigns the first open units in order and appends `Assigned unit: <label>` to the brief. The response reports `total_units`, `open_units`, `assigned_units`, `done_units` and `unassigned_units`. It rejects batches larger than the open units, `task_ids` on a non-worker, ids already taken, `tasks: []`, and requests past `maxWorkers` or `maxShardsPerAdd`.

## Models and variants

Nothing is auto-picked. Workers inherit the coordinator's model and variant unless you say otherwise. Four ways to choose:

1. **Tool:** `colony{action:"models"}`, then `colony{action:"add", model:"provider/model#variant"}` or `colony{action:"model", name:"parser", variant:"high"}`.
2. **Slash command:** `/colony-models` lists models and variants. It does not assign anything; use `options.roleModels` (below) or the Board's Members tab for defaults.
3. **Colony Board UI:** **Members** tab → **Model** / **Variant** dropdowns; changes apply to waiting members live.
4. **Config:** `options.roleModels`, e.g. `{ "worker": "anthropic/claude-sonnet-4-6#high" }`. A `coordinator` entry switches the coordinator session when the colony is created.

The spec is `provider/model` plus an optional `#variant`: `opencode-go/glm-4.6#high`. A variant alone (`"#high"`) is also accepted when the model stays the same. `roleModels` overrides values saved in `role-models.json`.

## Configuration reference

Options go under the plugin entry's `options` object.

| Option | Default | Effect |
| --- | --- | --- |
| `stallTimeoutMs` | `180000` | Idle time before the monitor nudges a stuck colony. |
| `monitorIntervalMs` | `30000` | How often the monitor checks for stalls. |
| `allowCoordinatorEdits` | `false` | Let the coordinator edit files. Off by default so it delegates. |
| `overrideShellAllow` | `false` | Let a resolved shell policy of `"allow"` override the host's own permission. Without it the plugin only ever tightens shell, never widens it. |
| `coordinatorShellPolicy` | `"ask"` (`"allow"` only when `overrideShellAllow`) | Shell policy for the coordinator. |
| `workerShellPolicy` | `"ask"` | Shell policy for workers. `"deny"` or `"ask"` is safer unless workers use isolated worktrees. |
| `verifierShellPolicy` | `"ask"` | `"ask"` lets you approve read-only checks; `"deny"` keeps the verifier strictly read-only. |
| `roleModels` | `{}` | Per-role manual `provider/model#variant` defaults. |
| `boardServer` | `true` | Serve the local Colony Board UI on `127.0.0.1`. |
| `boardPort` | `0` | Board port; `0` means an ephemeral port. |
| `dbPath` | unset | Explicit SQLite path. Defaults to `~/.opencode-colony/<hash>/board.db`. |
| `autoSpawnVerifier` | `true` | Spawn/wake a verifier when all worker tracks finish. |
| `maxWorkers` | `6` | Cap live workers per colony; requests with more units are grouped by area. |
| `maxShardsPerAdd` | `8` | Cap members created by one `add`. A larger batch is rejected, not split; spawn the rest in a second `add`. |
| `quotaResumeDelayMs` | `30000` | Base backoff delay in ms before auto-resuming a quota-paused member (up to 3 attempts). |
| `branchCopyMaxEntries` | `5000` | Max file/dir entries allowed when copying a non-git workspace in `branch` mode. |
| `branchCopyMaxBytes` | `268435456` | Max total bytes (256 MiB) allowed when copying a non-git workspace in `branch` mode. |
| `debugEvents` | `false` | Log raw event payloads to `events.debug.jsonl`. |
| `debugHooks` | `false` | Log permission and execute hooks to `hooks.debug.jsonl`. |

A note on shell: shell execution is **not** path-contained. A permitted `bun test` or `rm` runs with your user's reach. The fence covers `edit`, `external_directory`, and colony tool paths. For real containment, use a container or VM.

Shell widening is opt-in. The plugin only ever tightens the host's shell decision unless you set `overrideShellAllow: true` *and* a role policy of `"allow"` (e.g. `{ "overrideShellAllow": true, "workerShellPolicy": "allow" }`). With the defaults, each member's shell prompt is whatever your own OpenCode permission config says.

## Where your data lives

Per repo: `~/.opencode-colony/<repoHash>/`.

The hash is the first 12 hex chars of `sha256(canonical workspace root)`, lowercased first on Windows, so each checkout gets its own state.

```text
~/.opencode-colony/
  role-models.json                 # shared across repos (unless dbPath is set)
  <repoHash>/
    board.db                       # SQLite, WAL mode
    colonies/<colonyId>/members.json  # mirror of member rows
    colonies/<colonyId>/board.jsonl   # append-only post mirror
    worktrees/<colonyId>/<name>/    # workspace:"share"
    clones/<colonyId>/<name>/       # workspace:"branch"
    events.debug.jsonl             # only with debugEvents
    hooks.debug.jsonl              # only with debugHooks
```

If you set `dbPath`, the database and its sibling files live there instead, and `role-models.json` sits next to it.

Safe to delete only when no colony is running. Deleting the folder loses board history and the saved role-model defaults; it does not touch your repo, except that unreferenced worktrees/clones under `worktrees/` and `clones/` disappear with it.

## How it works

### Board, sequence numbers, and guardrails
Posts are rows in SQLite with a per-colony `#seq`. Read and wake cursors are sequence numbers, so `read_board(since: 12)` is race-free. `members.json` and `board.jsonl` are mirrors rebuilt from SQLite on startup if a crash left them stale.

Built-in board guardrails match Antigravity's `native_colony`:
- **Park guard (`colony_park_guard`):** `colony_wait` refuses to park past unread posts between `last_read_seq` and `since`.
- **Size & rate caps:** Posts are capped at `65,536` bytes and `60` posts/minute per member; briefs at `262,144` bytes; channel topics at `1,024` bytes (no `@` or newlines).
- **Channel validation:** Channel names must match `[a-z][a-z0-9-]{0,23}` (excluding `main`/`all`), and `post_message` returns `warnings` when `@#channel` targets an unknown or archived channel.
- **Stop / Exit Colony Mode:** Run `/colony stop` (or `/colony-stop`, or click **Exit Colony** in the UI) to clean up the active colony and restore normal coordinator permissions for the session.
- **Quota auto-resume:** Workers hitting quota/rate-limit errors pause with `[quota]` board notices and auto-retry up to 3 times with exponential backoff (respecting `retry-after`).

### Units and coverage
`colony{action:"plan"}` writes unit rows to `colony_tasks`, each moving `open → assigned → done`; `add` assigns them, and a worker's `[done]` post (or `mark_done`) completes its units. Recording a plan replaces only the still-open rows, so `plan` is refused once any unit is assigned or done. When at least three units are unassigned and nobody is working, the monitor posts one `@coordinator [coverage]` nudge per board movement, worded differently once the worker cap is reached. With a plan present, `add` also refuses to spawn more workers than there are open units.

### Locks
`claim` reserves file globs in `workspace:"inherit"` mode. Overlapping globs collide, so `src/*.ts` and `src/a.ts` cannot both be claimed. A killed member's locks survive 60 seconds before reclaim, because its in-flight shell may still be writing.

### Workspaces
- `inherit` — the repo itself, no isolation. Use `owned_globs` to avoid collisions.
- `share` — a Git worktree on a `colony/<colonyId>/<name>` branch. Fast, isolated checkout.
- `branch` — a full `git clone` on its own branch, or a bounded directory copy (`.colony-dircopy` marker, symlinks and `.opencode`/data dir skipped) when the workspace is not a Git repo.

On `complete`, cleanup removes the worktree/clone directory but leaves its `colony/<colonyId>/<name>` branch behind. Reclaiming an orphaned colony leaves workspaces in place.

### Monitor
Every `monitorIntervalMs` the monitor looks for idle members, unanswered `@mention` handoffs, and unread posts. Past `stallTimeoutMs` it first sends one direct re-ping for unanswered `@mentions`, then escalates to `@coordinator` with model-switch/nudge context. If three alerts go unanswered with no board movement, it stops alerting instead of spamming.

### Verifier
With `autoSpawnVerifier` on, a verifier is spawned or woken when all worker tracks are done. Auto-spawn is capped at three attempts per work cycle; a `PASS` resets the cap so a later work cycle can verify again. The gate is a protocol contract: the coordinator prompt, monitor nudges, and the `colony_wait` handoff all require `PASS`. `complete` itself does not re-check the board.

### Recovery on startup
Interrupted colonies from a dead process are marked `interrupted` and their locks released. Workspace provisions that crashed midway are cleaned up, orphaned child sessions are removed, and the JSON mirrors are rebuilt from SQLite. Orphaned colonies with no working members can also be reclaimed by `/colony` after the stall threshold.

## Troubleshooting

**No pill and no Colony tab.** Check that `capabilities = ["server-rpc", "embeds"]` are approved in **Settings → Extensions → Plugins**, then restart OpenCode Desktop. Run `/colony` in that session — the tab is per-session evidence, not a global panel.

**Board is blank or 403.** The board URL carries a `?token=...`; open the exact `open_board` URL, not `127.0.0.1:<port>` by hand. Check `boardServer` is not `false`; the server only starts with it on.

**"This workspace already has active colony ...".** Finish it with `colony{action:"complete"}` from that coordinator, or leave it idle for `stallTimeoutMs` (3 minutes by default) and run `/colony` again, which reclaims a dead orphan.

**`/colony` seems to do nothing.** It now reports the blocking colony and why it cannot start instead of failing silently. Read the message in the coordinator session.

**Verifier never passes.** Usually shell policy: with `deny` it cannot run tests, and with `ask` it needs your approvals. A weak verifier model can also loop. Check the board for its `FAIL` reasons, then fix the worker or switch the model.

**Coordinator keeps spawning only one worker.** Record the plan with `colony{action:"plan", tasks:[...]}` and pass `tasks` or `n` to `add` so the batch spawns together; lower `maxShardsPerAdd` only if you want smaller batches. The `[coverage]` nudge is the signal that units are sitting unassigned. The caps stop over-spawning but never force a split, so a plan the coordinator ignores stays under-sized.

**Windows path weirdness.** Use absolute paths in config, forward slashes or escaped `\\`. The runtime data path is under `%USERPROFILE%\.opencode-colony`. Path comparisons are case-insensitive on Windows.

**GUI changes do not show up.** Run `bun run build:gui` to validate the manifest and type-check `gui/tsconfig.json`, then restart OpenCode Desktop — or launch OpenCode with `--plugin-hot` for live GUI hot-reloading.

## Development and tests

```bash
cd tools/opencode-colony
bun install
bun run typecheck
bun test
bun run build:gui
```

CI (`.github/workflows/ci.yml`) runs on Ubuntu: `bun install --frozen-lockfile`, typecheck, `build:gui`, then `bun test --timeout 15000`.

## Uninstall

1. **GUI:** **Settings → Colony Board → Uninstall...** (or Command Palette → `Uninstall Colony Plugin`) to review and confirm removal of configs, runtime data, worktrees, build artifacts, and temp files.
2. **CLI:**

```bash
cd tools/opencode-colony
bun run uninstall:dry-run   # preview exact paths
bun run uninstall           # confirm and remove
```

3. **Manual:** [tools/opencode-colony/docs/UNINSTALL.md](tools/opencode-colony/docs/UNINSTALL.md).

## FAQ

**Do I need a paid model?** No. The plugin uses whatever models your OpenCode install can reach. Cheap or free models work; the trade-off is weaker planning and verification.
**Does it work on Windows?** Yes: worktrees, clones, the board, and the GUI run on Windows. Use absolute paths in config; path comparisons are case-insensitive.
**Can two windows share one colony?** Not as a supported flow. Both windows on the same repo point at the same SQLite file, and a duplicate plugin load disposes the previous instance. One coordinator per workspace.
**What if I close the app mid-colony?** On next start the colony is marked `interrupted`, locks are released, orphaned sessions and half-provisioned workspaces are cleaned up, and mirrors are rebuilt. Worktrees may remain and can be deleted once you are sure nothing is running.
**Can I use it offline?** The board is local and the plugin makes no network calls, but the agents still need a model provider. Fully offline means a local model through OpenCode.
