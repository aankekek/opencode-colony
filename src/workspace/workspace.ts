import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ColonyBoardDB, PendingProvisionRow } from "../storage/db.js";
import type { WorkspaceMode } from "../types.js";

export const MAX_BRANCH_COPY_ENTRIES = 5_000;
export const MAX_BRANCH_COPY_BYTES = 256 * 1024 * 1024; // 256 MiB
export const DIRCOPY_MARKER_FILE = ".colony-dircopy";

function runGit(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function isGitRepo(dir: string): boolean {
  try {
    runGit(["rev-parse", "--is-inside-work-tree"], dir);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the Git top-level directory for `dir` (which may be any
 * subdirectory inside a repository), or `null` when `dir` is not inside a
 * work tree. `git rev-parse --show-toplevel` returns forward-slash paths on
 * Windows (e.g. `C:/Users/...`); `resolve()` normalizes them cleanly.
 */
export function getGitTopLevel(dir: string): string | null {
  try {
    const out = runGit(["rev-parse", "--show-toplevel"], dir);
    return out ? resolve(out) : null;
  } catch {
    return null;
  }
}

function stripExtendedPathPrefix(p: string): string {
  if (p.startsWith("\\\\?\\UNC\\")) return `\\\\${p.slice(8)}`;
  if (p.startsWith("\\\\?\\")) return p.slice(4);
  return p;
}

function canonicalizePath(p: string): string {
  // Bun's realpathSync preserves Windows 8.3 short names (e.g. RUNNER~1 from
  // os.tmpdir()), while realpathSync.native expands them to the long path git
  // reports — same handling as src/bridge/uninstall.ts. Expand the longest
  // existing prefix so not-yet-created suffixes canonicalize consistently too.
  const resolved = resolve(p);
  const suffix: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      const real = resolve(stripExtendedPathPrefix(realpathSync.native(current)));
      return suffix.length > 0 ? join(real, ...suffix) : real;
    } catch {
      try {
        const real = resolve(stripExtendedPathPrefix(realpathSync(current)));
        return suffix.length > 0 ? join(real, ...suffix) : real;
      } catch {
        const parent = dirname(current);
        if (parent === current) return resolved;
        suffix.unshift(basename(current));
        current = parent;
      }
    }
  }
}

/**
 * When `repoRoot` is a subdirectory inside a Git work tree, returns the
 * relative path from the Git top-level to `repoRoot` using native path
 * separators. Uses `git rev-parse --show-prefix` so it is immune to symlink
 * aliases (`/var` vs `/private/var`) and Windows 8.3 short-path mismatches
 * (`RUNNER~1` vs `runneradmin`).
 * Returns `""` when `repoRoot` is at the top-level or not inside a repo.
 */
function getGitSubdir(repoRoot: string): string {
  try {
    const out = runGit(["rev-parse", "--show-prefix"], repoRoot);
    const segs = out.replace(/\\/g, "/").split("/").filter(Boolean);
    return segs.length > 0 ? join(...segs) : "";
  } catch {
    return "";
  }
}

/**
 * Resolves the worker's working directory inside a provisioned checkout root.
 * When `relSubdir` is non-empty and exists inside the checkout, returns
 * `join(checkoutDir, relSubdir)`; otherwise falls back to `checkoutDir`.
 */
function resolveCheckoutWorkDir(checkoutDir: string, relSubdir: string): string {
  if (!relSubdir) return checkoutDir;
  const subDir = join(checkoutDir, relSubdir);
  return existsSync(subDir) ? subDir : checkoutDir;
}

/** Mirrors ColonyBoardDB's pid-liveness check without exposing it as public API. */
function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err.code === "EPERM";
  }
}

export interface ProvisionedWorkspace {
  mode: WorkspaceMode;
  /** Working directory for the member (checkout root, or the git subdir when it exists). */
  dir: string;
  /** Exact provisioned checkout root (worktree/clone/copy directory). */
  checkoutDir: string;
  branch: string | null;
}

export function provisionedWorkspacePaths(args: {
  mode: WorkspaceMode;
  repoRoot: string;
  dataDir: string;
  colonyId: string;
  memberName: string;
}): { dir: string; branch: string | null } {
  if (args.mode === "inherit") return { dir: args.repoRoot, branch: null };
  const branch = `colony/${args.colonyId}/${args.memberName}`;
  if (args.mode === "share") {
    return { dir: join(args.dataDir, "worktrees", args.colonyId, args.memberName), branch };
  }
  return { dir: join(args.dataDir, "clones", args.colonyId, args.memberName), branch };
}

/**
 * Copies a non-git workspace into `destDir` using a two-phase scan-then-copy
 * with strict entry count and total byte limits, skipping symlinks and any
 * nested `dataDir`.
 */
function copyNonGitWorkspace(
  srcRoot: string,
  destDir: string,
  dataDir: string,
  maxEntries: number,
  maxBytes: number,
): void {
  const resolvedSrc = resolve(srcRoot);
  const resolvedDataDir = resolve(dataDir);
  const dirsToCreate: string[] = [];
  const filesToCopy: Array<{ src: string; rel: string }> = [];
  let entries = 0;
  let totalBytes = 0;

  const stack: string[] = [""];
  while (stack.length > 0) {
    const relDir = stack.pop()!;
    const absDir = relDir ? join(resolvedSrc, relDir) : resolvedSrc;
    for (const dirent of readdirSync(absDir, { withFileTypes: true })) {
      if (dirent.name === DIRCOPY_MARKER_FILE) {
        continue;
      }
      const relPath = relDir ? join(relDir, dirent.name) : dirent.name;
      const absPath = join(resolvedSrc, relPath);
      if (resolve(absPath) === resolvedDataDir) {
        continue;
      }
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) {
        continue;
      }
      if (st.isDirectory()) {
        entries++;
        if (entries > maxEntries || totalBytes > maxBytes) {
          throw new Error(
            `workspace:"branch" copy aborted: "${srcRoot}" exceeds non-git copy limits (${entries} entries, ${totalBytes} bytes; limits: ${maxEntries} entries, ${maxBytes} bytes). Initialize git or use workspace:"inherit".`,
          );
        }
        dirsToCreate.push(relPath);
        stack.push(relPath);
      } else if (st.isFile()) {
        entries++;
        totalBytes += st.size;
        if (entries > maxEntries || totalBytes > maxBytes) {
          throw new Error(
            `workspace:"branch" copy aborted: "${srcRoot}" exceeds non-git copy limits (${entries} entries, ${totalBytes} bytes; limits: ${maxEntries} entries, ${maxBytes} bytes). Initialize git or use workspace:"inherit".`,
          );
        }
        filesToCopy.push({ src: absPath, rel: relPath });
      }
    }
  }

  try {
    mkdirSync(destDir, { recursive: true });
    for (const relDir of dirsToCreate) {
      mkdirSync(join(destDir, relDir), { recursive: true });
    }
    for (const file of filesToCopy) {
      copyFileSync(file.src, join(destDir, file.rel));
    }
    writeFileSync(
      join(destDir, DIRCOPY_MARKER_FILE),
      JSON.stringify({ kind: "dircopy", source: resolvedSrc, createdAt: Date.now() }) + "\n",
      "utf8",
    );
  } catch (err) {
    try {
      if (existsSync(destDir)) {
        rmSync(destDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    } catch {
      // Best-effort cleanup
    }
    throw err;
  }
}

export function provisionMemberWorkspace(args: {
  mode: WorkspaceMode;
  repoRoot: string;
  dataDir: string;
  colonyId: string;
  memberName: string;
  copyLimits?: { maxEntries?: number; maxBytes?: number };
}): ProvisionedWorkspace {
  if (args.mode === "inherit") {
    return { mode: "inherit", dir: args.repoRoot, checkoutDir: args.repoRoot, branch: null };
  }

  const git = isGitRepo(args.repoRoot);

  if (args.mode === "share") {
    if (!git) {
      throw new Error(
        `workspace:"share" requires a Git repository at "${args.repoRoot}". Initialize git or use workspace:"branch" or workspace:"inherit".`,
      );
    }
    const { dir: checkoutDir, branch } = provisionedWorkspacePaths(args);
    const relSubdir = getGitSubdir(args.repoRoot);
    const baseDir = join(args.dataDir, "worktrees", args.colonyId);
    mkdirSync(baseDir, { recursive: true });
    if (existsSync(checkoutDir)) {
      throw new Error(`Worktree directory "${checkoutDir}" already exists for @${args.memberName}.`);
    }
    // Record whether the branch already exists so rollback never deletes a
    // pre-existing branch (e.g. when failure was caused by it existing).
    let branchPreExisted = false;
    try {
      runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch!}`], args.repoRoot);
      branchPreExisted = true;
    } catch {
      branchPreExisted = false;
    }
    try {
      runGit(["worktree", "add", "-b", branch!, checkoutDir, "HEAD"], args.repoRoot);
    } catch (err) {
      // Roll back partial creation: `checkoutDir` did not exist before this call (we
      // checked above), so anything there now is ours to remove.
      try {
        if (existsSync(checkoutDir)) {
          rmSync(checkoutDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
      } catch {
        // Best-effort cleanup
      }
      try {
        runGit(["worktree", "prune", "--expire", "now"], args.repoRoot);
      } catch {
        // Best-effort cleanup
      }
      if (!branchPreExisted) {
        try {
          runGit(["branch", "-D", branch!], args.repoRoot);
        } catch {
          // Branch may never have been created.
        }
      }
      throw err;
    }
    return { mode: "share", dir: resolveCheckoutWorkDir(checkoutDir, relSubdir), checkoutDir, branch };
  }

  // branch: isolated clone (git) or bounded copy (non-git)
  const { dir: checkoutDir, branch } = provisionedWorkspacePaths(args);
  const cloneBase = join(args.dataDir, "clones", args.colonyId);
  mkdirSync(cloneBase, { recursive: true });
  if (existsSync(checkoutDir)) {
    throw new Error(`Clone directory "${checkoutDir}" already exists for @${args.memberName}.`);
  }
  if (!git) {
    const maxEntries = args.copyLimits?.maxEntries ?? MAX_BRANCH_COPY_ENTRIES;
    const maxBytes = args.copyLimits?.maxBytes ?? MAX_BRANCH_COPY_BYTES;
    copyNonGitWorkspace(args.repoRoot, checkoutDir, args.dataDir, maxEntries, maxBytes);
    return { mode: "branch", dir: checkoutDir, checkoutDir, branch: null };
  }
  // `repoRoot` may be a subdirectory inside a Git repo; `git clone` cannot
  // clone a subdirectory that does not contain `.git`, so clone from the
  // resolved top-level instead and resolve the matching subdirectory.
  const gitRoot = getGitTopLevel(args.repoRoot) ?? args.repoRoot;
  const relSubdir = getGitSubdir(args.repoRoot);
  try {
    runGit(["clone", "--dissociate", gitRoot, checkoutDir], args.repoRoot);
    runGit(["checkout", "-b", branch!], checkoutDir);
  } catch (err) {
    // Roll back a partial clone (e.g. `checkout -b` failing on an
    // unborn-HEAD/empty repo) so a retry is not blocked by a leftover dir.
    // `checkoutDir` did not exist before this call (checked above).
    try {
      if (existsSync(checkoutDir)) {
        rmSync(checkoutDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    } catch {
      // Best-effort cleanup
    }
    throw err;
  }
  return { mode: "branch", dir: resolveCheckoutWorkDir(checkoutDir, relSubdir), checkoutDir, branch };
}

export interface CleanupWorkspaceArgs {
  mode: WorkspaceMode;
  dir: string;
  branch: string | null;
  repoRoot: string;
  /** Exact provisioned checkout root when known (from ProvisionedWorkspace). */
  checkoutDir?: string;
  /** Optional member identity used to validate the expected checkout root. */
  dataDir?: string;
  colonyId?: string;
  memberName?: string;
  deleteBranch?: boolean;
  force?: boolean;
}

function samePath(a: string, b: string): boolean {
  const ca = canonicalizePath(a);
  const cb = canonicalizePath(b);
  return process.platform === "win32" ? ca.toLowerCase() === cb.toLowerCase() : ca === cb;
}

function isSameOrAncestorPath(ancestor: string, child: string): boolean {
  const anc = canonicalizePath(ancestor);
  const kid = canonicalizePath(child);
  const rel =
    process.platform === "win32"
      ? relative(anc.toLowerCase(), kid.toLowerCase())
      : relative(anc, kid);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function looksLikeCheckoutRoot(dir: string): boolean {
  return existsSync(join(dir, ".git")) || existsSync(join(dir, DIRCOPY_MARKER_FILE));
}

function isWorkspaceContainer(dir: string): boolean {
  if (looksLikeCheckoutRoot(dir)) return false;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && looksLikeCheckoutRoot(join(dir, entry.name))) return true;
    }
  } catch {
    // Missing/unreadable directory: not a workspace container.
  }
  return false;
}

function resolveCleanupCheckoutDir(
  args: CleanupWorkspaceArgs,
  git: boolean,
): { ok: true; dir: string } | { ok: false; error: string } {
  const explicit = args.checkoutDir ? resolve(args.checkoutDir) : null;
  let expected: string | null = null;
  if (args.dataDir && args.colonyId && args.memberName) {
    expected = resolve(
      provisionedWorkspacePaths({
        mode: args.mode,
        repoRoot: args.repoRoot,
        dataDir: args.dataDir,
        colonyId: args.colonyId,
        memberName: args.memberName,
      }).dir,
    );
  }
  const label = args.memberName ? `@${args.memberName}` : "member";
  if (explicit && expected && !samePath(explicit, expected)) {
    return {
      ok: false,
      error: `refusing to clean workspace for ${label}: checkout root "${explicit}" does not match expected provisioned path "${expected}"`,
    };
  }
  // Ask Git for the exact worktree/clone root of an existing working
  // directory (including a tracked subdirectory). Never infer the root by
  // stripping a path suffix: a worker named like the opened git subdirectory
  // would otherwise resolve to the shared colony parent directory.
  const gitTop = git && existsSync(args.dir) ? getGitTopLevel(args.dir) : null;
  if (gitTop) {
    if (explicit && !samePath(explicit, gitTop)) {
      return {
        ok: false,
        error: `refusing to clean workspace for ${label}: checkout root "${explicit}" does not match git worktree root "${gitTop}"`,
      };
    }
    if (expected && !samePath(expected, gitTop)) {
      return {
        ok: false,
        error: `refusing to clean workspace for ${label}: expected checkout root "${expected}" does not match git worktree root "${gitTop}"`,
      };
    }
    // Return the root in the caller's path form (e.g. a Windows 8.3 tmpdir
    // prefix) rather than git's long-form spelling, so results match the
    // paths callers provisioned and recorded. When the reference is a tracked
    // subdirectory inside the checkout, walk that many segments back up.
    const ref = explicit ?? expected ?? resolve(args.dir);
    if (samePath(ref, gitTop)) return { ok: true, dir: ref };
    const rel = relative(canonicalizePath(gitTop), canonicalizePath(ref));
    if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      let rootDir = ref;
      for (const seg of rel.split(sep).filter(Boolean)) rootDir = dirname(rootDir);
      if (samePath(rootDir, gitTop)) return { ok: true, dir: resolve(rootDir) };
    }
    return { ok: true, dir: resolve(gitTop) };
  }
  if (explicit) return { ok: true, dir: explicit };
  if (expected) return { ok: true, dir: expected };
  return { ok: true, dir: resolve(args.dir) };
}

function forcedCleanupTargetError(args: CleanupWorkspaceArgs, checkoutDir: string): string | null {
  const resolved = resolve(checkoutDir);
  if (isSameOrAncestorPath(resolved, args.repoRoot)) {
    return `refusing forced workspace removal: "${resolved}" is the repository root or an ancestor of "${args.repoRoot}"`;
  }
  if (args.dataDir && isSameOrAncestorPath(resolved, resolve(args.dataDir))) {
    return `refusing forced workspace removal: "${resolved}" is the data directory or an ancestor of it`;
  }
  if (isWorkspaceContainer(resolved)) {
    return `refusing forced workspace removal: "${resolved}" contains other member workspaces`;
  }
  return null;
}

export function cleanupMemberWorkspace(args: CleanupWorkspaceArgs): {
  ok: boolean;
  error?: string;
  preserved?: boolean;
  reason?: string;
  path?: string;
} {
  if (args.mode === "inherit") return { ok: true };
  const force = args.force === true;
  const errors: string[] = [];
  const git = isGitRepo(args.repoRoot);
  const resolvedTarget = resolveCleanupCheckoutDir(args, git);
  if (!resolvedTarget.ok) {
    console.warn(`[opencode-colony] Workspace cleanup refused for ${args.dir}: ${resolvedTarget.error}`);
    return { ok: false, error: resolvedTarget.error };
  }
  const checkoutDir = resolvedTarget.dir;
  if (force) {
    const unsafe = forcedCleanupTargetError(args, checkoutDir);
    if (unsafe) {
      console.warn(`[opencode-colony] Workspace cleanup refused for ${args.dir}: ${unsafe}`);
      return { ok: false, error: unsafe };
    }
  }
  if (args.mode === "share" && git) {
    if (!force) {
      if (!existsSync(checkoutDir)) {
        try {
          runGit(["worktree", "prune", "--expire", "now"], args.repoRoot);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
        if (errors.length > 0) {
          console.warn(`[opencode-colony] Workspace cleanup warning for ${checkoutDir}: ${errors.join("; ")}`);
          return { ok: false, error: errors.join("; ") };
        }
        return { ok: true };
      }
      let statusOut = "";
      let inspectFailed = false;
      try {
        statusOut = runGit(["status", "--porcelain", "--untracked-files=all"], checkoutDir);
      } catch (err) {
        inspectFailed = true;
        console.warn(
          `[opencode-colony] Preserving share worktree ${checkoutDir}: git status failed (${err instanceof Error ? err.message : String(err)})`,
        );
      }
      if (inspectFailed) {
        return {
          ok: true,
          preserved: true,
          reason: "git status inspection failed; worktree preserved to avoid data loss",
          path: checkoutDir,
        };
      }
      if (statusOut.length > 0) {
        return {
          ok: true,
          preserved: true,
          reason: "worktree has uncommitted or untracked changes",
          path: checkoutDir,
        };
      }
      try {
        runGit(["worktree", "remove", checkoutDir], args.repoRoot);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
      try {
        runGit(["worktree", "prune", "--expire", "now"], args.repoRoot);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
      if (errors.length > 0) {
        console.warn(`[opencode-colony] Workspace cleanup warning for ${checkoutDir}: ${errors.join("; ")}`);
        return { ok: false, error: errors.join("; ") };
      }
      return { ok: true };
    }
    try {
      runGit(["worktree", "remove", "--force", checkoutDir], args.repoRoot);
    } catch {
      // Fallback to directory removal
    }
    try {
      if (existsSync(checkoutDir)) rmSync(checkoutDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
    try {
      runGit(["worktree", "prune", "--expire", "now"], args.repoRoot);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
    if (args.deleteBranch && args.branch) {
      try {
        runGit(["branch", "-D", args.branch], args.repoRoot);
      } catch {
        // Ignore if branch was never created
      }
    }
    if (existsSync(checkoutDir)) {
      errors.push(`Workspace directory still exists: ${checkoutDir}`);
    }
    if (errors.length > 0) {
      console.warn(`[opencode-colony] Workspace cleanup warning for ${checkoutDir}: ${errors.join("; ")}`);
      return { ok: false, error: errors.join("; ") };
    }
    return { ok: true };
  }
  if (!force) {
    if (!existsSync(checkoutDir)) return { ok: true };
    const reason =
      args.mode === "branch" && git
        ? "standalone git clone preserved by default (may contain local commits)"
        : "non-git branch copy preserved by default (no git history to recover)";
    return { ok: true, preserved: true, reason, path: checkoutDir };
  }
  try {
    if (existsSync(checkoutDir)) {
      rmSync(checkoutDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  if (existsSync(checkoutDir)) {
    errors.push(`Workspace directory still exists: ${checkoutDir}`);
  }
  if (errors.length > 0) {
    console.warn(`[opencode-colony] Workspace cleanup warning for ${checkoutDir}: ${errors.join("; ")}`);
    return { ok: false, error: errors.join("; ") };
  }
  return { ok: true };
}

/** True when `child` resolves to a path strictly inside `parent`. */
function isStrictlyInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  if (rel === "") return false;
  if (isAbsolute(rel)) return false;
  return !rel.startsWith("..");
}

/** True when `dir` lies in a member workspace provisioned under `dataDir`: a `share` worktree or a `branch` clone. */
export function isMemberWorkspace(dataDir: string, dir: string): boolean {
  return ["worktrees", "clones"].some((sub) => isStrictlyInside(join(dataDir, sub), dir));
}

/**
 * Recover workspaces that were provisioned but never recorded as members
 * (crash between provisioning and `insertMember`). Each pending row is an
 * intent record written before provisioning; the row is deleted once the
 * member exists, so a surviving row means the workspace may be orphaned.
 *
 * Safety policy:
 * - Only remove directories strictly inside `dataDir`. A row pointing
 *   elsewhere is logged and dropped without touching the filesystem.
 * - For `share` mode with a `colony/` branch, best-effort delete the branch
 *   and prune stale worktree metadata.
 * - Never throws; per-row failures are logged. Rows whose directory could
 *   not be removed are kept for a later retry.
 *
 * Any child session recorded on a row that is recovered (its directory was
 * cleaned up) or dropped (its directory lies outside our data dir) is
 * returned in `orphanSessions` so the caller can best-effort delete it. The
 * caller owns that side effect: this function never talks to the session API.
 */
export function recoverPendingProvisions(
  db: ColonyBoardDB,
  dataDir: string,
  repoRoot: string,
): { recovered: number; orphanSessions: string[] } {
  let pending: PendingProvisionRow[];
  try {
    pending = db.listPendingProvisions();
  } catch (err) {
    console.warn("[opencode-colony] Failed to read pending workspace provisions:", err);
    return { recovered: 0, orphanSessions: [] };
  }

  let recovered = 0;
  const orphanSessions: string[] = [];
  const recordOrphanSession = (row: PendingProvisionRow) => {
    if (typeof row.session_id === "string" && row.session_id.length > 0) {
      orphanSessions.push(row.session_id);
    }
  };
  for (const row of pending) {
    try {
      // A running colony owned by another *live* process is not ours to recover:
      // its member may be mid-spawn, and deleting its worktree or child session
      // here would corrupt that colony. A same-process reload (owner_pid ===
      // process.pid) is still recovered, matching startup reconciliation.
      const colony = db.getColony(row.colony_id);
      if (
        colony &&
        (colony.status === "running" || colony.status === "completing") &&
        colony.owner_pid !== process.pid &&
        isPidAlive(colony.owner_pid)
      ) {
        console.warn(
          `[opencode-colony] Pending provisioning for @${row.member_name} (${row.colony_id}) belongs to a live colony owned by pid ${colony.owner_pid}; skipping.`,
        );
        continue;
      }

      // A crash can land after insertMember but before the journal row is
      // deleted. In that state the member already owns this workspace/session;
      // recovery must remove only the stale journal row, never the live assets.
      const owner = row.session_id
        ? db.getLatestMemberBySession(row.session_id)
        : db.getMemberByName(row.colony_id, row.member_name);
      if (owner) {
        db.deletePendingProvision(row.id);
        continue;
      }

      if (!isStrictlyInside(dataDir, row.workspace_dir)) {
        // Outside our data dir: never touch it. Drop the row so we do not
        // retry forever; the directory is not ours to manage.
        console.warn(
          `[opencode-colony] Pending provisioning for @${row.member_name} (${row.colony_id}) points outside the data dir (${row.workspace_dir}); skipping removal and dropping journal row.`,
        );
        recordOrphanSession(row);
        db.deletePendingProvision(row.id);
        continue;
      }

      if (existsSync(row.workspace_dir)) {
        rmSync(row.workspace_dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        if (existsSync(row.workspace_dir)) {
          console.warn(
            `[opencode-colony] Pending workspace still exists after removal attempt: ${row.workspace_dir}; keeping journal row for retry.`,
          );
          continue;
        }
      }

      if (
        row.workspace_mode === "share" &&
        row.workspace_branch &&
        /^colony\//.test(row.workspace_branch) &&
        isGitRepo(repoRoot)
      ) {
        try {
          runGit(["worktree", "prune", "--expire", "now"], repoRoot);
        } catch {
          // Best effort only.
        }
        try {
          runGit(["branch", "-D", row.workspace_branch], repoRoot);
        } catch {
          // Branch may never have been created, or is already gone.
        }
      }

      db.deletePendingProvision(row.id);
      recordOrphanSession(row);
      recovered++;
    } catch (err) {
      console.warn(
        `[opencode-colony] Failed to recover pending provision ${row.id} for @${row.member_name} (${row.workspace_dir}):`,
        err,
      );
    }
  }
  return { recovered, orphanSessions };
}
