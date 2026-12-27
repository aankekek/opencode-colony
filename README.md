# OpenCode Colony

[![CI](https://github.com/aankekek/opencode-colony/actions/workflows/ci.yml/badge.svg)](https://github.com/aankekek/opencode-colony/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/aankekek/opencode-colony)](https://github.com/aankekek/opencode-colony/releases) [![npm](https://img.shields.io/npm/v/opencode-colony)](https://www.npmjs.com/package/opencode-colony) [![License: MIT](https://img.shields.io/github/license/aankekek/opencode-colony)](https://github.com/aankekek/opencode-colony/blob/main/LICENSE)

> "When I say swarm, open up a bunch of sub agents and start macrotasking." — xQc, December 2026 stream

Parallel multi-agent orchestration for **OpenCode Desktop 2.6.7+** (`@opencode/plugin@2.6.7`, Rune GPU UI) — inspired by Antigravity Swarm Mode. Run `/colony <task>` to turn your session into a hands-off coordinator that splits work across isolated workers, tracks progress on a shared SQLite message board, and verifies results before finishing.

*This project is 100% vibecoded — I really like how Swarm Mode works in Antigravity, so I recreated it for OpenCode v2. Expect rough edges and feel free to fork or open issues!*

![Colony demo: submitting a task, Overview with 3 of 3 tasks done, Graph Hive timeline replay, and Board handoffs with verifier PASS](https://raw.githubusercontent.com/aankekek/opencode-colony/main/docs/screenshots/demo.gif)

*Colony demo (17s): submit `/colony` → Overview (`3 of 3 tasks done`) → Graph Hive timeline replay → Board handoffs & verifier `PASS`.*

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

1. **Plan & split** — `/colony` promotes your session to `@coordinator`, lists independent units (`colony{action:"plan"}`), and assigns each slice to named workers (up to `maxWorkers`, default `10`, configurable).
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

Every assignment, handoff, question, and verdict lives chronologically on the **shared message board** — no hidden side channels. Posts get sequence numbers (`#12`) for low-token citations, fence-aware `@mentions` (code blocks never trigger accidental wakes), and topic channels (`#main`, `#tests`, ...).

In **OpenCode Desktop 2.6.7+**, `opencode-colony` loads a zero-build Psychoscript UI (`gui/plugin.toml`, Rune GPU UI):

- **Colony Panel (`Ctrl+Shift+S` / `Cmd+Shift+S`)** — Opens beside your chat in a split pane (`preferSplitPane`) with five tabs:
  - **Overview** — Synthesized progress ring, active/completed threads, live `systemAttention` alerts (quota, stuck, error), and a Screenshot Progress Reel (`Screenshot: <path> | <caption>`).
  - **Board** — Live feed with search, sender/recipient/channel filters, `#seq` citation jumps, and on-demand older-message paging.
  - **Members** — Roster, model/variant tags, live status, and inline model switching.
  - **Graph** — Interactive Hive hexagon view with timeline replay scrubber and GIF89a export.
  - **Raw** — Lazy-loaded `members.json`, `board.jsonl`, and `view.json` inspector.
- **Titlebar & Composer Pills** — The composer keeps the short `Colony: Buzzing` and `Colony: Dozing` labels. A bee flutters its wings during work and stays still with reduced motion. Other icons show rest, verification, quota pauses and stalls. The accessible title includes active worker handles, plan progress and verifier results. The titlebar can also show `Colony: Idle`, and the separate shell pill switches between `Shell: Ask` and `Shell: Turbo`.
- **Colony Control & Setup Wizard** — Click the composer pill to switch role models via a two-level picker (`provider/model` → thinking effort), toggle workspace Turbo shell policy, or exit Colony mode cleanly.

![OpenCode Desktop with a completed colony: chat and verification summary beside the Colony panel Overview tab](https://raw.githubusercontent.com/aankekek/opencode-colony/main/docs/screenshots/app-overview.png)

*Overview: completed threads (HTML/CSS/JS workers), independent verification, and the team — beside the chat that ran the colony.*

![OpenCode Desktop Colony panel Board tab showing worker handoffs and verifier PASS posts](https://raw.githubusercontent.com/aankekek/opencode-colony/main/docs/screenshots/app-board.png)

*Board: worker handoffs, verifier checks, and the final PASS — every post on the shared board with `#seq` citations.*

![OpenCode Desktop Colony panel Graph tab showing the Hive hexagon view of a completed colony](https://raw.githubusercontent.com/aankekek/opencode-colony/main/docs/screenshots/app-graph.png)

*Graph: Hive hexagons for coordinator, workers, and verifier, with timeline replay.*

---

## Quick start

**Requirements:** [OpenCode Desktop 2.6.7+](https://opencode.ai) (`@opencode/plugin@2.6.7`), Git (for worktree/clone isolation), and [Bun](https://bun.sh) (only needed for from-source installs or development).

### 1. Install globally (recommended)

```bash
opencode plugin add opencode-colony
```

This installs `opencode-colony` from npm and registers it in your global config (`~/.config/opencode/opencode.json`; Windows: `%USERPROFILE%\.config\opencode\opencode.json`).

From a local clone instead (Option A):

```bash
bun run install:plugin
```

This installs dependencies if needed, validates `gui/plugin.toml`, and registers the repo root in the same global config.

### 2. Restart OpenCode Desktop & approve capabilities

Fully **Quit and reopen** OpenCode Desktop (a window reload is not enough). On first launch, approve `capabilities = ["server-rpc", "embeds"]` when prompted in **Settings → Extensions → Plugins**.

### 3. Summon your first colony

```text
/colony add dark mode, a search bar, and CSV export
```

A **Colony** panel and composer pill appear automatically for that session (they stay hidden on normal sessions by design). Run `/colony stop` or click **Exit** to leave Colony mode at any time.

<details>
<summary>All install options (npm and clone Options A–C)</summary>

| Option | Scope | Desktop UI (panel, pills, Settings)? |
| --- | --- | --- |
| **npm** (`opencode plugin add opencode-colony`) | Global | Yes |
| **A** (`bun run install:plugin`) | Global | Yes |
| **B** (edit `~/.config/opencode/opencode.json`) | Global | Yes |
| **C** (another clone) | Global absolute path | Yes, after `bun install` |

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

Full per-OS instructions, upgrade notes, and troubleshooting: [docs/INSTALL.md](https://github.com/aankekek/opencode-colony/blob/main/docs/INSTALL.md).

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

---

## Safety & permissions

- **Fail-closed writes** — Unknown/MCP write tools and missing `sessionID` fail closed; verifiers and coordinators (by default) cannot edit files; `.git`, OpenCode config directories, and `node_modules` are protected against path/symlink traversal.
- **Kill lock grace** — Killed workers retain file locks for up to 60s until in-flight tool calls quiesce.
- **Turbo shell default** — Fresh workspaces default to **Turbo ON** (`autoAllowShell: true`), auto-approving colony shell commands for coordinator/worker/verifier roles unless a role is explicitly configured `"deny"`. File locks/owned globs, verifier/coordinator edit fences, external-directory isolation, and monitor/narrator shell denial remain enforced. Turn **Auto-allow colony shell (Turbo)** OFF per workspace (or set `overrideShellAllow: false`) to return to `ask`.
- **Localhost-only board** — Binds `127.0.0.1` with `Host`/`Origin` validation, `HttpOnly; SameSite=Strict` cookie exchange for top-level loads, CSP headers, and allowlisted extensions only.

> **Shell note:** Shell execution is **not** path-contained. Fresh workspaces default to the **Turbo** shell policy, and enabling `overrideShellAllow: true` or the **Turbo** toggle lets permitted shell commands run with your user's reach. Use a container or VM for hard containment, or turn Turbo OFF per workspace for prompt-gated shell access.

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
| `overrideShellAllow` | `false` | Base host shell-widening gate (`allow` still requires a role policy; fresh workspace Turbo turns this on unless explicitly `false`). |
| `coordinatorShellPolicy` | `"ask"` | Shell policy for `@coordinator` (fresh workspace Turbo raises this to `"allow"` unless `"deny"`). |
| `workerShellPolicy` | `"ask"` | Shell policy for workers (fresh workspace Turbo raises this to `"allow"` unless `"deny"`). |
| `verifierShellPolicy` | `"ask"` | `"ask"` allows approving read-only checks; `"deny"` enforces strict no-shell read-only (fresh workspace Turbo raises non-deny to `"allow"`). |
| `roleModels` | `{}` | Per-role `provider/model#variant` defaults. |
| `boardServer` | `true` | Serve the local Colony Board HTTP UI on `127.0.0.1`. |
| `boardPort` | `0` | HTTP board port (`0` = ephemeral). |
| `dbPath` | unset | Explicit SQLite path (defaults to `~/.opencode-colony/<repoHash>/board.db`). |
| `autoSpawnVerifier` | `true` | Auto-spawn or wake `@verifier` when worker tracks finish. |
| `autoSpawnMonitor` | `false` | Auto-spawn an LLM `@monitor` session alongside the built-in watchdog. |
| `maxWorkers` | `10` | Maximum live workers per colony (configurable). |
| `maxShardsPerAdd` | `8` | Maximum sharded members created in a single `add` call. |
| `quotaResumeDelayMs` | `30000` | Base exponential backoff before auto-resuming a quota-paused member (up to 3 retries). |
| `branchCopyMaxEntries` | `5000` | Max file/dir entries copied in non-git `branch` mode. |
| `branchCopyMaxBytes` | `268435456` | Max bytes (256 MiB) copied in non-git `branch` mode. |
| `debugEvents` | `false` | Log raw event stream payloads to `events.debug.jsonl`. |
| `debugHooks` | `false` | Log permission and tool hooks to `hooks.debug.jsonl`. |

Fresh workspaces default to **Turbo ON** through workspace policy, so effective shell policy is `allow` for coordinator/worker/verifier unless a role explicitly sets `deny`. Turning workspace Turbo OFF (persisted `autoAllowShell: false`) or setting `overrideShellAllow: false` restores `ask`.

GUI **Settings → Colony Board** also persists `preferSplitPane`, pill/strip visibility, and event toasts in the global GUI store, plus workspace-scoped `autoAllowShell` (Turbo, default on for fresh workspaces) and `autoSpawnMonitor` in `<dataDir>/workspace-policy.json`.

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
```

- **Contributing:** See [CONTRIBUTING.md](https://github.com/aankekek/opencode-colony/blob/main/CONTRIBUTING.md) for dev setup, conventions, and PR rules. Contributors & AI agents: start at [AGENTS.md](https://github.com/aankekek/opencode-colony/blob/main/AGENTS.md) and [docs/architecture/invariants.md](https://github.com/aankekek/opencode-colony/blob/main/docs/architecture/invariants.md).
- **Security:** See [SECURITY.md](https://github.com/aankekek/opencode-colony/blob/main/SECURITY.md) to report vulnerabilities privately.
- **Guides:** [Install](https://github.com/aankekek/opencode-colony/blob/main/docs/INSTALL.md) · [Uninstall](https://github.com/aankekek/opencode-colony/blob/main/docs/UNINSTALL.md) · [Desktop Tab Integration](https://github.com/aankekek/opencode-colony/blob/main/docs/opencode-tab-integration.md)
- **Uninstall:** Run `opencode plugin remove opencode-colony` (npm installs), open **Settings → Colony Board → Uninstall...** in Desktop, or from a clone run `bun run uninstall:dry-run` followed by `bun run uninstall`.

---

*OpenCode Colony is a personal, experimental project. It is not affiliated with OpenCode/Anomaly or Google/Antigravity.*
