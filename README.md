# opencode colony

A multi-agent orchestration plugin for **OpenCode Desktop 2.6.7+** (`@opencode/plugin@2.6.7`, Rune GPU UI), inspired by [Antigravity Swarm](https://antigravity.google/docs/swarm/). Run `/colony <task>` to turn your session into a coordinator that splits work across isolated workers, tracks progress on a shared SQLite message board, and verifies results before finishing.

![Colony Board — Overview](docs/screenshots/board-overview.png)
![Colony Board — Hive graph](docs/screenshots/board-hive.png)

---

## When to use `/colony`

| Good fit | Skip it (use a normal session) |
| --- | --- |
| Work that splits cleanly across files, modules, or features (e.g., *"Add dark mode, search, and CSV export"*) | Single-file bug fixes or tightly coupled sequential logic |
| Parallel refactors, test suites, or batch migrations (homogeneous sharding with `n` or `tasks`) | Quick Q&A, small edits, or exploratory one-liners |
| Tasks where you want an independent read-only verifier checking diffs and tests before completion | Work where coordination overhead outweighs parallelism |

---

## How it works

```text
You ──▶ /colony <task>
           │
           ▼
     @coordinator  (plans units, delegates briefs, never edits files)
           │
           ├──▶ Shared Board (SQLite WAL + channels #main, #api, ...)
           │       ├──▶ @worker-1  [inherit | share (worktree) | branch (clone)]
           │       ├──▶ @worker-2  [isolated edits, sleeps at 0 tokens when waiting]
           │       └──▶ @verifier  [read-only baseline → checks diffs/tests → PASS/FAIL]
           │
           └──▶ Colony Board UI (Desktop split pane, Hive graph, Overview, Pills)
```

1. **Plan & split** — `/colony` promotes your session to `@coordinator`, lists independent units (`colony{action:"plan"}`), and assigns each slice to named workers (up to `maxWorkers`, default `6`).
2. **Parallel execution** — Workers run in parallel with isolated Git worktrees (`share`), clones (`branch`), or lock-guarded shared folders (`inherit`). Workers can also spawn helper workers when needed.
3. **Zero-token sleep** — Waiting or finished members park via `colony_wait` at zero tokens and wake automatically when `@mentioned`, addressed via `@#channel`, or broadcast via `@all`.
4. **Independent verification** — A read-only `@verifier` captures baselines, inspects diffs, and runs checks incrementally as tracks finish. Only after `@verifier` posts `PASS` does `@coordinator` call `colony{action:"complete"}` to release locks and clean up workspaces.

---

## Roles in a colony

| Role | Responsibility | Edits files? | Recommended OpenCode model (`#variant`) |
| --- | --- | --- | --- |
| **Coordinator** | Your conversation thread. Plans units, spawns workers, tracks progress, summarizes, and completes the colony. | No (by default) | `opencode-go/deepseek-v4.1-flash#high` *(DeepSeek V4.1 Flash · high)* |
| **Workers** | Named child sessions (`@parser`, `@api`, `@lint-1..N`) executing briefs in parallel. May spawn and manage their own helper workers. | Yes (scoped to workspace / `owned_globs`) | `opencode-go/muse-ember-1.1#max` *(Muse Ember 1.1 · max)* |
| **Verifier** | Independent peer-review agent (auto-spawned by default). Inspects diffs, runs read-only checks, and posts `PASS` or `FAIL` with `file:line` citations. | Never (strictly read-only) | `opencode-go/deepseek-v4.1-flash#max` *(DeepSeek V4.1 Flash · max)* |
| **Monitor** | Built-in zero-token stall watchdog (plus optional `@monitor` session). Stays quiet while work moves; nudges stalls (`result-to-nobody`, unread mentions, channel stalls) and wakes on `@monitor resume`. | Never | `opencode-go/iceman-contributor-free` *(Iceman Contributor Free · default)* |

> Apply these in one click via the Desktop **Setup Wizard** (or in `options.roleModels`). Without configured role defaults, workers inherit your active coordinator model and variant — nothing is auto-picked behind your back.

---

## The Board & Desktop UI

![Colony Board — message feed](docs/screenshots/board-feed.png)

Every assignment, handoff, question, and verdict lives chronologically on the **shared message board** — no hidden side channels. Posts get sequence numbers (`#12`) for low-token citations, fence-aware `@mentions` (code blocks never trigger accidental wakes), and topic channels (`#main`, `#tests`, ...).

In **OpenCode Desktop 2.6.7+**, `opencode-colony` loads a zero-build Psychoscript UI (`gui/plugin.toml`, Rune GPU UI):

- **Colony Panel (`Ctrl+Shift+S` / `Cmd+Shift+S`)** — Opens beside your chat in a split pane (`preferSplitPane`) with five tabs:
  - **Overview** — Synthesized progress ring, active/completed threads, live `systemAttention` alerts (quota, stuck, error), and a Screenshot Progress Reel (`Screenshot: <path> | <caption>`).
  - **Board** — Live feed with search, sender/recipient/channel filters, `#seq` citation jumps, and on-demand older-message paging.
  - **Members** — Roster, model/variant tags, live status, and inline model switching.
  - **Graph** — Interactive Hive hexagon view with timeline replay scrubber and GIF89a export.
  - **Raw** — Lazy-loaded `members.json`, `board.jsonl`, and `view.json` inspector.
- **Titlebar & Composer Pills** — Live `Colony: Buzzing` / `Colony: Dozing` / `Colony: Idle` status pills and a `Shell: Ask` / `Shell: Turbo` toggle above the composer.
- **Colony Control & Setup Wizard** — Click the composer pill to switch role models via a two-level picker (`provider/model` → thinking effort), toggle workspace Turbo shell policy, or exit Colony mode cleanly.

---

## Quick start

**Requirements:** [OpenCode Desktop 2.6.7+](https://opencode.ai) (`@opencode/plugin@2.6.7`), [Bun](https://bun.sh), and Git (for worktree/clone isolation). Python 3 is optional for `bun run check:icm`.

### 1. Install globally (recommended)

```bash
bun run install:plugin
```

This installs dependencies if needed, validates `gui/plugin.toml`, and registers the repo root in `~/.config/opencode/opencode.json` (Windows: `%USERPROFILE%\.config\opencode\opencode.json`).

### 2. Restart OpenCode Desktop & approve capabilities

Fully **Quit and reopen** OpenCode Desktop (a window reload is not enough). On first launch, approve `capabilities = ["server-rpc", "embeds"]` when prompted in **Settings → Extensions → Plugins**.

### 3. Configure role models (optional)

```text
/colony add dark mode, a search bar, and CSV export
```

A **Colony** panel and composer pill appear automatically for that session (they stay hidden on normal sessions by design). Run `/colony stop` or click **Exit** to leave Colony mode at any time.

<details>
<summary>Manual, project-only, and multi-clone install options (B–E)</summary>

| Option | Scope | Desktop UI (panel, pills, Settings)? |
| --- | --- | --- |
| **A** (`bun run install:plugin`) | Global | Yes |
| **B** (edit `~/.config/opencode/opencode.json`) | Global | Yes |
| **C** (edit `.opencode/opencode.jsonc`) | Project only | No (tools + HTTP board only) |
| **D** (Global + project) | Both | Yes (project `options` win per repo) |
| **E** (another clone) | Global absolute path | Yes, after `bun install` |

**Manual global config (`~/.config/opencode/opencode.json`):**

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-colony",
      "options": { "boardServer": true }
    }
  ]
}
```

**Project-local config (`.opencode/opencode.jsonc`):**

```jsonc
{
  "plugins": [
    {
      "package": "../",
      "options": { "boardServer": true }
    }
  ]
}
```

Full per-OS instructions, upgrade notes, and troubleshooting: [docs/INSTALL.md](docs/INSTALL.md).

</details>

---

## Tools, workspaces & models

### The four agent tools

| Tool | Purpose |
| --- | --- |
| `colony` | Manage the colony: `status`, `models`, `plan`, `add`, `model` (live in-place switch), `kill`, `title`, `channel`, `claim`, `complete`. |
| `post_message` | Post to a channel with fence-aware `@name`, `@prefix`, `@all`, or `@#channel` wakes. `[done]` / `mark_done` closes assigned tracks. |
| `read_board` | Page sequentially (`since`, `limit`, `channel`), fetch specific posts (`seqs`), or inspect roster `status`, bounded by a 48 KiB output budget. |
| `colony_wait` | Park at zero tokens until a matching post arrives (`since`, `mentions_only`), with a park guard that prevents sleeping past unread messages. |

### Workspace isolation modes (`add{workspace}`)

- **`inherit`** (default) — Shares the repo root with atomic `owned_globs` file locks (`claim`). Ideal for readers, verifiers, and disjoint-file workers.
- **`share`** — Dedicated Git worktree per worker under `~/.opencode-colony/<repoHash>/worktrees/` so parallel authors edit and build without lock contention.
- **`branch`** — Isolated Git clone (or bounded copy for non-git folders) under `~/.opencode-colony/<repoHash>/clones/`.

### Models & thinking effort

Nothing is auto-picked behind your back — workers inherit the coordinator's model and variant unless configured:

- **Slash command / tool:** `/colony-models` or `colony{action:"models"}` lists available models and variants; pass `model: "provider/model#variant"` on `add` or `model`.
- **Desktop GUI:** Open **Colony Control** (composer pill) or the **Setup Wizard** to assign per-role defaults with the two-level picker (`provider/model` → effort).
- **Config:** Set `options.roleModels` (overrides `~/.opencode-colony/role-models.json`).

### 4. Summon your first colony

---

## Safety & permissions

- **Fail-closed writes** — Unknown/MCP write tools and missing `sessionID` fail closed; verifiers and coordinators (by default) cannot edit files; `.git`, `.opencode`, and `node_modules` are protected against path/symlink traversal.
- **Kill lock grace** — Killed workers retain file locks for up to 60s until in-flight tool calls quiesce.
- **Opt-in shell widening** — Shell permissions are only ever tightened unless you explicitly enable `overrideShellAllow: true` or toggle **Auto-allow colony shell (Turbo)** for a trusted workspace.
- **Localhost-only board** — Binds `127.0.0.1` with `Host`/`Origin` validation, `HttpOnly; SameSite=Strict` cookie exchange for top-level loads, CSP headers, and allowlisted extensions only.

> **Shell note:** Shell execution is **not** path-contained. Enabling `overrideShellAllow: true` or the **Turbo** toggle lets permitted shell commands run with your user's reach. Use a container or VM for hard containment.

---

## Configuration & runtime data

<details>
<summary>Full <code>options</code> reference (21 options)</summary>

| Option | Default | Effect |
| --- | --- | --- |
| `stallTimeoutMs` | `180000` | Idle time before the stall monitor nudges a stuck colony. |
| `monitorIntervalMs` | `30000` | How often the stall monitor checks active colonies. |
| `allowCoordinatorEdits` | `false` | Allow `@coordinator` to edit files directly. |
| `lockUnregisteredSessions` | `false` | Deny edit/shell/external_directory from non-member sessions while a colony is running. |
| `overrideShellAllow` | `false` | Let resolved `"allow"` shell policies override the host's own shell prompt. |
| `coordinatorShellPolicy` | `"ask"` | Shell policy for `@coordinator` (`"allow"` only with `overrideShellAllow`). |
| `workerShellPolicy` | `"ask"` | Shell policy for workers (`"deny"` or `"ask"` recommended outside worktrees). |
| `verifierShellPolicy` | `"ask"` | `"ask"` allows approving read-only checks; `"deny"` enforces strict no-shell read-only. |
| `roleModels` | `{}` | Per-role `provider/model#variant` defaults. |
| `boardServer` | `true` | Serve the local Colony Board HTTP UI on `127.0.0.1`. |
| `boardPort` | `0` | HTTP board port (`0` = ephemeral). |
| `dbPath` | unset | Explicit SQLite path (defaults to `~/.opencode-colony/<repoHash>/board.db`). |
| `autoSpawnVerifier` | `true` | Auto-spawn or wake `@verifier` when worker tracks finish. |
| `autoSpawnMonitor` | `false` | Auto-spawn an LLM `@monitor` session alongside the built-in watchdog. |
| `maxWorkers` | `6` | Maximum live workers per colony. |
| `maxShardsPerAdd` | `8` | Maximum sharded members created in a single `add` call. |
| `quotaResumeDelayMs` | `30000` | Base exponential backoff before auto-resuming a quota-paused member (up to 3 retries). |
| `branchCopyMaxEntries` | `5000` | Max file/dir entries copied in non-git `branch` mode. |
| `branchCopyMaxBytes` | `268435456` | Max bytes (256 MiB) copied in non-git `branch` mode. |
| `debugEvents` | `false` | Log raw event stream payloads to `events.debug.jsonl`. |
| `debugHooks` | `false` | Log permission and tool hooks to `hooks.debug.jsonl`. |

GUI **Settings → Colony Board** also persists `preferSplitPane`, pill/strip visibility, and event toasts in the global GUI store, plus workspace-scoped `autoAllowShell` (Turbo) and `autoSpawnMonitor` in `<dataDir>/workspace-policy.json`.

</details>

<details>
<summary>Runtime data layout (<code>~/.opencode-colony/</code>)</summary>

Per repo, data is stored outside your repository under `~/.opencode-colony/<repoHash>/` (first 12 hex chars of `sha256(canonical workspace root)`, lowercased on Windows):

```text
~/.opencode-colony/
  role-models.json                     # shared across repos (unless dbPath is set)
  <repoHash>/
    board.db                           # SQLite (WAL mode)
    workspace-policy.json              # workspace Turbo & monitor toggles
    colonies/<colonyId>/members.json   # roster mirror
    colonies/<colonyId>/board.jsonl    # append-only post mirror
    worktrees/<colonyId>/<name>/       # workspace:"share"
    clones/<colonyId>/<name>/          # workspace:"branch"
```

</details>

---

## Development, docs & uninstall

```bash
bun install --frozen-lockfile
bun run typecheck
bun run build:gui
bun test --timeout 30000
bun run check:icm
```

- **Contributors & AI agents:** Start at [AGENTS.md](AGENTS.md), [CONTEXT.md](CONTEXT.md), and [_map/CONTEXT.md](_map/CONTEXT.md) (ICM System Map).
- **Guides:** [Install](docs/INSTALL.md) · [Uninstall](docs/UNINSTALL.md) · [Architecture Blueprint](docs/architecture-blueprint.md) · [Desktop Tab Integration](docs/opencode-tab-integration.md)
- **Uninstall:** Open **Settings → Colony Board → Uninstall...** in Desktop, or run `bun run uninstall:dry-run` followed by `bun run uninstall`.

---

## License & security

MIT — see [LICENSE](LICENSE). To report a vulnerability privately, see [SECURITY.md](SECURITY.md).
