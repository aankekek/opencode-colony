# Colony Plugin — Full Uninstall Checklist & Uninstaller

Use any of the options below to review what will be removed and cleanly uninstall **OpenCode Colony (`local.opencode-colony`)** from OpenCode.

---

## Quick Uninstall (npm installs)

If you installed via `opencode plugin add opencode-colony`:

```bash
opencode plugin remove opencode-colony
```

Then quit and reopen OpenCode Desktop. To also remove `~/.opencode-colony/` runtime data and any leftover `colony/*` worktrees/branches, use **Option A** (in-app GUI checklist before removing the plugin) or step 2 of **Option C** below.

---

## Option A — In-App GUI Uninstall Checklist (While Plugin Is Loaded)

1. Open **Settings → Colony Board → Uninstall...** (or run **Uninstall Colony Plugin** from the Command Palette).
2. Review the interactive checklist of exact paths detected on your machine:
   - **1. Plugin Registration & Configs** (edits global config to remove `opencode-colony` while preserving other plugins like `@slkiser/opencode-quota`; removes colony entries from legacy project-scoped config files when present, including relative `"package": "../"` and `"package": ".."` entries, and prunes any emptied config folder)
   - **2. Git Worktrees & Colony Branches** (removes orphan `.opencode-colony` worktrees, runs `git worktree prune`, deletes `colony/*` branches)
   - **3. Runtime Data (`~/.opencode-colony`)** (stops active board server & closes SQLite DBs before deleting all workspace hashes, WALs, clones, `workspace-policy.json`, and `role-models.json`)
   - **4. Build Artifacts** (`node_modules/` and any legacy `dist/` inside the plugin root)
   - **5. Temporary Files** (opt-in: only verified `colony-*` temp directories with runtime ownership artifacts and exact `opencode-debug.json`)
3. Click **Confirm & Remove Selected Items**, verify all green checks pass, then reload/restart OpenCode Desktop.

---

## Option B — Standalone CLI Uninstaller

Preview the exact removal checklist on your machine first (no files modified):

```bash
bun run uninstall:dry-run
```

Run the interactive uninstaller (asks for `[y/N]` confirmation before deleting):

```bash
bun run uninstall
```

Useful CLI flags:
- `--yes` / `-y` — skip confirmation prompt (after reviewing `--dry-run`)
- `--workspace <dir>` — target a specific repo root
- `--skip-config`, `--skip-git`, `--skip-runtime`, `--skip-build`, `--skip-temp` — skip a specific category
- `--remove-source` — also delete the plugin source folder itself
- `--reload` — attempt `opencode reload` and `opencode service restart` automatically

---

## Option C — Manual Full Uninstall Checklist

### 1. Plugin Registration
- [ ] Delete any legacy project-scoped colony config you created earlier (remove the colony entry and the emptied config folder)
- [ ] Edit global config — remove only the `opencode-colony` entry from `plugins` (keep other plugins intact):
  - Windows: `%USERPROFILE%\.config\opencode\opencode.json` (or `%APPDATA%\opencode\opencode.json`)
  - macOS / Linux: `~/.config/opencode/opencode.json`
- [ ] Reload + restart host:
  ```powershell
  opencode reload
  opencode service restart
  ```

### 2. Runtime Data & Git Worktrees
- [ ] Remove any orphan worktrees under `~/.opencode-colony/<hash>/worktrees/...` and prune:
  ```bash
  git worktree list
  git worktree prune
  ```
- [ ] Delete any `colony/*` branches:
  ```bash
  git branch --list "colony/*"
  git branch -D <branch>
  ```
- [ ] Delete all colony state (DBs, WAL, worktrees, clones, `workspace-policy.json`, `role-models.json`):
  - Windows: `%USERPROFILE%\.opencode-colony\`
  - macOS / Linux: `~/.opencode-colony/`

### 3. Build Artifacts
- [ ] `node_modules/`
- [ ] `dist/` (only if present from older pre-Psychoscript builds)

### 4. Temporary Files
- [ ] `<TEMP>/colony-*` containing `board.db`, `.colony-dircopy`, `members.json`, or `board.jsonl`
- [ ] `<TEMP>/opencode-debug.json`

### 5. Preserved by Default (No Runtime Effect)
- Source files: `{src,gui,test,assets,docs,scripts,index.ts,package.json,tsconfig.json,bun.lock}`
- Repo context & docs: `AGENTS.md`, `CLAUDE.md`, `README.md`, `.gitignore`
- Existing backups in `~/.config/opencode/`

### 6. Optional — Remove the Source Folder Completely
```powershell
Remove-Item -Recurse -Force "<path-to-repo>"
```
