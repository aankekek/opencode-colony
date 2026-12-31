import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupMemberWorkspace, provisionMemberWorkspace } from "../src/workspace/workspace.js";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function configureRepo(repoDir: string): void {
  execFileSync("git", ["init", repoDir], { stdio: "ignore" });
  // Cross-platform: pin identity + line endings so commits/checkouts do not
  // vary by host git config (e.g. Windows autocrlf defaults).
  git(["config", "user.name", "Test"], repoDir);
  git(["config", "user.email", "test@local"], repoDir);
  git(["config", "core.autocrlf", "false"], repoDir);
}

function commitFile(repoDir: string, relPath: string, content: string): void {
  const abs = join(repoDir, relPath);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content, "utf8");
  git(["add", "."], repoDir);
  git(["commit", "-m", "init"], repoDir);
}

function readNormalized(filePath: string): string {
  return readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
}

function cleanupRoot(root: string): void {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {}
}

function branchExists(repoDir: string, branch: string): boolean {
  try {
    git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repoDir);
    return true;
  } catch {
    return false;
  }
}

describe("provisionMemberWorkspace (Bug #29)", () => {
  test("branch mode clones the git top-level when repoRoot is a subdirectory", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-ws-subdir-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    try {
      configureRepo(repoDir);
      commitFile(repoDir, "README.md", "top-level\n");
      commitFile(repoDir, join("packages", "app", "app.txt"), "app\n");

      const subdir = join(repoDir, "packages", "app");
      const ws = provisionMemberWorkspace({
        mode: "branch",
        repoRoot: subdir,
        dataDir,
        colonyId: "sw29sub",
        memberName: "w1",
      });

      const checkoutRoot = join(dataDir, "clones", "sw29sub", "w1");
      expect(ws.mode).toBe("branch");
      expect(ws.branch).toBe("colony/sw29sub/w1");
      expect(ws.dir).toBe(join(checkoutRoot, "packages", "app"));
      // Clone came from the top-level, materialized all tracked files on disk
      // with a clean working tree, and returned the matching subdirectory.
      expect(readNormalized(join(checkoutRoot, "README.md"))).toBe("top-level\n");
      expect(readNormalized(join(ws.dir, "app.txt"))).toBe("app\n");
      expect(git(["status", "--porcelain"], checkoutRoot)).toBe("");
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"], ws.dir)).toBe("colony/sw29sub/w1");

      const cleaned = cleanupMemberWorkspace({
        mode: "branch",
        dir: ws.dir,
        branch: ws.branch,
        repoRoot: subdir,
      });
      expect(cleaned.ok).toBe(true);
      expect(cleaned.preserved).toBe(true);
      expect(cleaned.path).toBe(checkoutRoot);
      expect(existsSync(checkoutRoot)).toBe(true);

      const forced = cleanupMemberWorkspace({
        mode: "branch",
        dir: ws.dir,
        branch: ws.branch,
        repoRoot: subdir,
        force: true,
      });
      expect(forced.ok).toBe(true);
      expect(existsSync(checkoutRoot)).toBe(false);
    } finally {
      cleanupRoot(root);
    }
  });

  test("share mode returns matching subdirectory and cleanup removes the full worktree checkout root", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-ws-sharesubdir-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    try {
      configureRepo(repoDir);
      commitFile(repoDir, "README.md", "top-level\n");
      commitFile(repoDir, join("packages", "web", "index.ts"), "export const ok = true;\n");

      const subdir = join(repoDir, "packages", "web");
      const checkoutRoot = join(dataDir, "worktrees", "sw5sub", "w1");
      const ws = provisionMemberWorkspace({
        mode: "share",
        repoRoot: subdir,
        dataDir,
        colonyId: "sw5sub",
        memberName: "w1",
      });

      expect(ws.mode).toBe("share");
      expect(ws.branch).toBe("colony/sw5sub/w1");
      expect(ws.dir).toBe(join(checkoutRoot, "packages", "web"));
      expect(readNormalized(join(ws.dir, "index.ts"))).toBe("export const ok = true;\n");
      expect(readNormalized(join(checkoutRoot, "README.md"))).toBe("top-level\n");
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"], ws.dir)).toBe("colony/sw5sub/w1");

      const cleaned = cleanupMemberWorkspace({
        mode: "share",
        dir: ws.dir,
        branch: ws.branch,
        repoRoot: subdir,
        deleteBranch: true,
        force: true,
      });
      expect(cleaned.ok).toBe(true);
      expect(existsSync(checkoutRoot)).toBe(false);
      expect(branchExists(repoDir, "colony/sw5sub/w1")).toBe(false);
      const worktrees = git(["worktree", "list", "--porcelain"], repoDir);
      expect(worktrees).not.toContain(checkoutRoot);
    } finally {
      cleanupRoot(root);
    }
  });

  test("branch mode rolls back leftover clone dir when checkout fails after clone, so retry succeeds", () => {
    // Note: `git checkout -b` on an unborn HEAD (empty repo) succeeds on
    // modern git, so it cannot exercise the post-clone rollback. Making the
    // source HEAD the colony branch is a deterministic post-clone failure:
    // `git clone` succeeds (its local HEAD branch is already the colony
    // branch), then `checkout -b <same>` fails "already exists".
    const root = mkdtempSync(join(tmpdir(), "colony-ws-branchrollback-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const args = {
      mode: "branch" as const,
      repoRoot: repoDir,
      dataDir,
      colonyId: "sw29rb",
      memberName: "w1",
    };
    const expectedDir = join(dataDir, "clones", "sw29rb", "w1");
    try {
      configureRepo(repoDir);
      commitFile(repoDir, "README.md", "hello\n");
      const defaultBranch = git(["rev-parse", "--abbrev-ref", "HEAD"], repoDir);
      git(["checkout", "-b", "colony/sw29rb/w1"], repoDir);

      expect(() => provisionMemberWorkspace(args)).toThrow(/already exists/);
      expect(existsSync(expectedDir)).toBe(false);

      // Retry is unblocked once the source HEAD no longer collides.
      git(["checkout", defaultBranch], repoDir);
      const ws = provisionMemberWorkspace(args);
      expect(ws.dir).toBe(expectedDir);
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"], ws.dir)).toBe("colony/sw29rb/w1");
      expect(readNormalized(join(ws.dir, "README.md"))).toBe("hello\n");
      expect(git(["status", "--porcelain"], ws.dir)).toBe("");
    } finally {
      cleanupRoot(root);
    }
  });

  test("branch mode materializes tracked files with a clean working tree (including detached HEAD)", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-ws-branchclean-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    try {
      configureRepo(repoDir);
      commitFile(repoDir, "README.md", "v1\n");
      commitFile(repoDir, join("src", "index.ts"), "export const x = 1;\n");

      // Normal branch HEAD
      const ws1 = provisionMemberWorkspace({
        mode: "branch",
        repoRoot: repoDir,
        dataDir,
        colonyId: "sw1clean",
        memberName: "w1",
      });
      expect(readNormalized(join(ws1.dir, "README.md"))).toBe("v1\n");
      expect(readNormalized(join(ws1.dir, "src", "index.ts"))).toBe("export const x = 1;\n");
      expect(git(["status", "--porcelain"], ws1.dir)).toBe("");
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"], ws1.dir)).toBe("colony/sw1clean/w1");

      // Detached HEAD ahead of default branch
      git(["checkout", "--detach", "HEAD"], repoDir);
      commitFile(repoDir, "README.md", "v2-detached\n");
      const ws2 = provisionMemberWorkspace({
        mode: "branch",
        repoRoot: repoDir,
        dataDir,
        colonyId: "sw1clean",
        memberName: "w2",
      });
      expect(readNormalized(join(ws2.dir, "README.md"))).toBe("v2-detached\n");
      expect(readNormalized(join(ws2.dir, "src", "index.ts"))).toBe("export const x = 1;\n");
      expect(git(["status", "--porcelain"], ws2.dir)).toBe("");
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"], ws2.dir)).toBe("colony/sw1clean/w2");
    } finally {
      cleanupRoot(root);
    }
  });

  test("share mode on an empty/unborn-HEAD repo leaves no leftover dir or branch, and retry after initial commit succeeds", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-ws-shareempty-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const args = {
      mode: "share" as const,
      repoRoot: repoDir,
      dataDir,
      colonyId: "sw29se",
      memberName: "w1",
    };
    const expectedDir = join(dataDir, "worktrees", "sw29se", "w1");
    const branch = "colony/sw29se/w1";
    try {
      configureRepo(repoDir);

      expect(() => provisionMemberWorkspace(args)).toThrow();
      expect(existsSync(expectedDir)).toBe(false);
      expect(branchExists(repoDir, branch)).toBe(false);

      commitFile(repoDir, "README.md", "hello\n");
      const ws = provisionMemberWorkspace(args);
      expect(ws.dir).toBe(expectedDir);
      expect(ws.branch).toBe(branch);
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"], ws.dir)).toBe(branch);
      expect(readFileSync(join(ws.dir, "README.md"), "utf8")).toBe("hello\n");
    } finally {
      cleanupRoot(root);
    }
  });

  test("share mode does not delete a pre-existing branch when branch-already-exists causes failure", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-ws-shareexists-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const branch = "colony/sw29sx/w1";
    const expectedDir = join(dataDir, "worktrees", "sw29sx", "w1");
    try {
      configureRepo(repoDir);
      commitFile(repoDir, "README.md", "hello\n");
      git(["branch", branch], repoDir);
      const branchSha = git(["rev-parse", `refs/heads/${branch}`], repoDir);

      expect(() =>
        provisionMemberWorkspace({
          mode: "share",
          repoRoot: repoDir,
          dataDir,
          colonyId: "sw29sx",
          memberName: "w1",
        }),
      ).toThrow(/already exists/);
      expect(existsSync(expectedDir)).toBe(false);
      // The pre-existing branch must survive rollback untouched.
      expect(branchExists(repoDir, branch)).toBe(true);
      expect(git(["rev-parse", `refs/heads/${branch}`], repoDir)).toBe(branchSha);
    } finally {
      cleanupRoot(root);
    }
  });

  test("forced rollback cleanup of a share worker named after an untracked subdir preserves sibling worktrees and uncommitted files (Bug #1)", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-ws-bug1-"));
    const repoDir = join(root, "repo");
    const untrackedSubdir = join(repoDir, "api");
    const dataDir = join(root, "data");
    const colonyId = "bug1rollback";
    const expectedWeb = join(dataDir, "worktrees", colonyId, "web");
    const expectedApi = join(dataDir, "worktrees", colonyId, "api");
    try {
      configureRepo(repoDir);
      commitFile(repoDir, "README.md", "top-level\n");
      mkdirSync(untrackedSubdir, { recursive: true });
      writeFileSync(join(untrackedSubdir, "local.txt"), "untracked\n", "utf8");

      const web = provisionMemberWorkspace({
        mode: "share",
        repoRoot: untrackedSubdir,
        dataDir,
        colonyId,
        memberName: "web",
      });
      const valuable = join(web.checkoutDir, "valuable.txt");
      writeFileSync(valuable, "SIBLING UNCOMMITTED WORK\n", "utf8");

      const api = provisionMemberWorkspace({
        mode: "share",
        repoRoot: untrackedSubdir,
        dataDir,
        colonyId,
        memberName: "api",
      });
      expect(web.checkoutDir).toBe(expectedWeb);
      expect(api.checkoutDir).toBe(expectedApi);
      // `api/` is absent from HEAD, so the working dir falls back to the checkout root.
      expect(api.dir).toBe(api.checkoutDir);

      // Defensive guard: forced cleanup must refuse the shared colony parent directory.
      const refusedParent = cleanupMemberWorkspace({
        mode: "share",
        dir: join(dataDir, "worktrees", colonyId),
        branch: null,
        repoRoot: untrackedSubdir,
        force: true,
      });
      expect(refusedParent.ok).toBe(false);
      expect(existsSync(valuable)).toBe(true);

      // Same shape as spawnSingleMember rollback in src/runtime/plugin.ts.
      const rollback = cleanupMemberWorkspace({
        mode: api.mode,
        dir: api.dir,
        checkoutDir: api.checkoutDir,
        dataDir,
        colonyId,
        memberName: "api",
        branch: api.branch,
        repoRoot: untrackedSubdir,
        deleteBranch: true,
        force: true,
      });
      expect(rollback.ok).toBe(true);
      expect(readNormalized(valuable)).toBe("SIBLING UNCOMMITTED WORK\n");
      expect(existsSync(expectedWeb)).toBe(true);
      expect(existsSync(expectedApi)).toBe(false);
      expect(branchExists(repoDir, web.branch!)).toBe(true);
      expect(branchExists(repoDir, api.branch!)).toBe(false);
      // Git prints long-form forward-slash paths (e.g. C:/Users/runneradmin/…)
      // while tmpdir() may give the Windows 8.3 short form (RUNNER~1), so
      // compare by colony/member suffix instead of exact path spelling.
      const listedWorktrees = git(["worktree", "list", "--porcelain"], repoDir)
        .split("\n")
        .filter((line) => line.startsWith("worktree "))
        .map((line) => line.slice("worktree ".length).trim().replace(/\\/g, "/"));
      expect(listedWorktrees.some((p) => p.endsWith(`/${colonyId}/api`))).toBe(false);
      expect(listedWorktrees.some((p) => p.endsWith(`/${colonyId}/web`))).toBe(true);
    } finally {
      cleanupRoot(root);
    }
  });

  test("cleanup without an explicit checkout root resolves an existing worktree via git top-level", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-ws-toplevel-"));
    const repoDir = join(root, "repo");
    const untrackedSubdir = join(repoDir, "api");
    const dataDir = join(root, "data");
    const colonyId = "bug1toplevel";
    const expectedApi = join(dataDir, "worktrees", colonyId, "api");
    const expectedWeb = join(dataDir, "worktrees", colonyId, "web");
    try {
      configureRepo(repoDir);
      commitFile(repoDir, "README.md", "top-level\n");
      mkdirSync(untrackedSubdir, { recursive: true });
      writeFileSync(join(untrackedSubdir, "local.txt"), "untracked\n", "utf8");

      const web = provisionMemberWorkspace({
        mode: "share",
        repoRoot: untrackedSubdir,
        dataDir,
        colonyId,
        memberName: "web",
      });
      const api = provisionMemberWorkspace({
        mode: "share",
        repoRoot: untrackedSubdir,
        dataDir,
        colonyId,
        memberName: "api",
      });
      expect(api.dir).toBe(expectedApi);
      writeFileSync(join(api.dir, "wip.txt"), "wip\n", "utf8");

      // Member-row style call (kill/complete): no explicit root or metadata.
      const preserved = cleanupMemberWorkspace({
        mode: api.mode,
        dir: api.dir,
        branch: api.branch,
        repoRoot: untrackedSubdir,
      });
      expect(preserved.ok).toBe(true);
      expect(preserved.preserved).toBe(true);
      expect(preserved.path).toBe(expectedApi);

      const forced = cleanupMemberWorkspace({
        mode: api.mode,
        dir: api.dir,
        branch: api.branch,
        repoRoot: untrackedSubdir,
        deleteBranch: true,
        force: true,
      });
      expect(forced.ok).toBe(true);
      expect(existsSync(expectedApi)).toBe(false);
      expect(existsSync(expectedWeb)).toBe(true);
      expect(branchExists(repoDir, web.branch!)).toBe(true);
      expect(branchExists(repoDir, api.branch!)).toBe(false);
    } finally {
      cleanupRoot(root);
    }
  });

  test("cleanup through an aliased path form (symlink, like Windows 8.3 tmpdir) matches the git top-level and keeps caller path form", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-ws-alias-"));
    const repoDir = join(root, "repo");
    const untrackedSubdir = join(repoDir, "api");
    const dataDir = join(root, "data");
    const colonyId = "bug1alias";
    const expectedApi = join(dataDir, "worktrees", colonyId, "api");
    const expectedWeb = join(dataDir, "worktrees", colonyId, "web");
    try {
      configureRepo(repoDir);
      commitFile(repoDir, "README.md", "top-level\n");
      mkdirSync(untrackedSubdir, { recursive: true });
      writeFileSync(join(untrackedSubdir, "local.txt"), "untracked\n", "utf8");

      provisionMemberWorkspace({
        mode: "share",
        repoRoot: untrackedSubdir,
        dataDir,
        colonyId,
        memberName: "web",
      });
      const api = provisionMemberWorkspace({
        mode: "share",
        repoRoot: untrackedSubdir,
        dataDir,
        colonyId,
        memberName: "api",
      });
      writeFileSync(join(api.dir, "wip.txt"), "wip\n", "utf8");

      // Same checkout reached through a different path spelling (symlink alias
      // stands in for Windows 8.3 RUNNER~1 vs runneradmin). Git reports the
      // canonical spelling; cleanup must still recognize the match and report
      // the path in the caller's form.
      const aliasDataDir = join(root, "data-alias");
      symlinkSync(dataDir, aliasDataDir, "junction");
      const aliasApiDir = join(aliasDataDir, "worktrees", colonyId, "api");

      const preserved = cleanupMemberWorkspace({
        mode: api.mode,
        dir: aliasApiDir,
        checkoutDir: aliasApiDir,
        branch: api.branch,
        repoRoot: untrackedSubdir,
      });
      expect(preserved.ok).toBe(true);
      expect(preserved.preserved).toBe(true);
      expect(preserved.path).toBe(aliasApiDir);

      const forced = cleanupMemberWorkspace({
        mode: api.mode,
        dir: aliasApiDir,
        checkoutDir: aliasApiDir,
        branch: api.branch,
        repoRoot: untrackedSubdir,
        deleteBranch: true,
        force: true,
      });
      expect(forced.ok).toBe(true);
      expect(existsSync(expectedApi)).toBe(false);
      expect(existsSync(expectedWeb)).toBe(true);
    } finally {
      cleanupRoot(root);
    }
  });

  test("rollback cleanup for a non-colliding failing worker removes only itself", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-ws-control-"));
    const repoDir = join(root, "repo");
    const untrackedSubdir = join(repoDir, "api");
    const dataDir = join(root, "data");
    const colonyId = "bug1control";
    const expectedWorker = join(dataDir, "worktrees", colonyId, "worker2");
    try {
      configureRepo(repoDir);
      commitFile(repoDir, "README.md", "top-level\n");
      mkdirSync(untrackedSubdir, { recursive: true });
      writeFileSync(join(untrackedSubdir, "local.txt"), "untracked\n", "utf8");

      const web = provisionMemberWorkspace({
        mode: "share",
        repoRoot: untrackedSubdir,
        dataDir,
        colonyId,
        memberName: "web",
      });
      const valuable = join(web.checkoutDir, "valuable.txt");
      writeFileSync(valuable, "keep me\n", "utf8");

      const worker = provisionMemberWorkspace({
        mode: "share",
        repoRoot: untrackedSubdir,
        dataDir,
        colonyId,
        memberName: "worker2",
      });
      expect(worker.checkoutDir).toBe(expectedWorker);
      const rollback = cleanupMemberWorkspace({
        mode: worker.mode,
        dir: worker.dir,
        checkoutDir: worker.checkoutDir,
        dataDir,
        colonyId,
        memberName: "worker2",
        branch: worker.branch,
        repoRoot: untrackedSubdir,
        deleteBranch: true,
        force: true,
      });
      expect(rollback.ok).toBe(true);
      expect(existsSync(expectedWorker)).toBe(false);
      expect(existsSync(web.checkoutDir)).toBe(true);
      expect(readNormalized(valuable)).toBe("keep me\n");
      expect(branchExists(repoDir, web.branch!)).toBe(true);
      expect(branchExists(repoDir, worker.branch!)).toBe(false);
    } finally {
      cleanupRoot(root);
    }
  });

  test("branch-mode rollback cleanup for a colliding worker name removes only its own clone", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-ws-branchbug1-"));
    const repoDir = join(root, "repo");
    const untrackedSubdir = join(repoDir, "api");
    const dataDir = join(root, "data");
    const colonyId = "bug1branch";
    const expectedWeb = join(dataDir, "clones", colonyId, "web");
    const expectedApi = join(dataDir, "clones", colonyId, "api");
    try {
      configureRepo(repoDir);
      commitFile(repoDir, "README.md", "top-level\n");
      mkdirSync(untrackedSubdir, { recursive: true });
      writeFileSync(join(untrackedSubdir, "local.txt"), "untracked\n", "utf8");

      const web = provisionMemberWorkspace({
        mode: "branch",
        repoRoot: untrackedSubdir,
        dataDir,
        colonyId,
        memberName: "web",
      });
      const valuable = join(web.checkoutDir, "valuable.txt");
      writeFileSync(valuable, "BRANCH SIBLING WORK\n", "utf8");

      const api = provisionMemberWorkspace({
        mode: "branch",
        repoRoot: untrackedSubdir,
        dataDir,
        colonyId,
        memberName: "api",
      });
      expect(web.checkoutDir).toBe(expectedWeb);
      expect(api.checkoutDir).toBe(expectedApi);
      expect(api.dir).toBe(expectedApi);

      const rollback = cleanupMemberWorkspace({
        mode: api.mode,
        dir: api.dir,
        checkoutDir: api.checkoutDir,
        dataDir,
        colonyId,
        memberName: "api",
        branch: api.branch,
        repoRoot: untrackedSubdir,
        deleteBranch: true,
        force: true,
      });
      expect(rollback.ok).toBe(true);
      expect(existsSync(expectedApi)).toBe(false);
      expect(existsSync(expectedWeb)).toBe(true);
      expect(readNormalized(valuable)).toBe("BRANCH SIBLING WORK\n");
    } finally {
      cleanupRoot(root);
    }
  });

  test("tracked-subdir share worker with a colliding name still cleans up the full checkout root", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-ws-trackedapi-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const colonyId = "bug1tracked";
    const expectedApi = join(dataDir, "worktrees", colonyId, "api");
    try {
      configureRepo(repoDir);
      commitFile(repoDir, "README.md", "top-level\n");
      commitFile(repoDir, join("api", "server.ts"), "export const ok = true;\n");

      const trackedSubdir = join(repoDir, "api");
      const api = provisionMemberWorkspace({
        mode: "share",
        repoRoot: trackedSubdir,
        dataDir,
        colonyId,
        memberName: "api",
      });
      expect(api.checkoutDir).toBe(expectedApi);
      expect(api.dir).toBe(join(expectedApi, "api"));
      expect(readNormalized(join(api.dir, "server.ts"))).toBe("export const ok = true;\n");

      const cleaned = cleanupMemberWorkspace({
        mode: api.mode,
        dir: api.dir,
        checkoutDir: api.checkoutDir,
        dataDir,
        colonyId,
        memberName: "api",
        branch: api.branch,
        repoRoot: trackedSubdir,
        deleteBranch: true,
        force: true,
      });
      expect(cleaned.ok).toBe(true);
      expect(existsSync(expectedApi)).toBe(false);
      expect(branchExists(repoDir, api.branch!)).toBe(false);
    } finally {
      cleanupRoot(root);
    }
  });

  test("cleanupMemberWorkspace preserves dirty share worktrees, removes clean share worktrees without --force, and preserves non-git branch copies by default", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-ws-preserve-"));
    const repoDir = join(root, "repo");
    const nonGitDir = join(root, "nongit");
    const dataDir = join(root, "data");
    try {
      configureRepo(repoDir);
      commitFile(repoDir, "README.md", "hello\n");

      // Dirty share worktree preserved when force is false
      const dirtyShare = provisionMemberWorkspace({
        mode: "share",
        repoRoot: repoDir,
        dataDir,
        colonyId: "preserve",
        memberName: "dirty",
      });
      writeFileSync(join(dirtyShare.dir, "untracked.txt"), "wip\n", "utf8");
      const dirtyRes = cleanupMemberWorkspace({
        mode: "share",
        dir: dirtyShare.dir,
        branch: dirtyShare.branch,
        repoRoot: repoDir,
      });
      expect(dirtyRes.ok).toBe(true);
      expect(dirtyRes.preserved).toBe(true);
      expect(dirtyRes.path).toBe(dirtyShare.dir);
      expect(existsSync(dirtyShare.dir)).toBe(true);

      // force: true removes dirty share worktree
      const forcedDirty = cleanupMemberWorkspace({
        mode: "share",
        dir: dirtyShare.dir,
        branch: dirtyShare.branch,
        repoRoot: repoDir,
        deleteBranch: true,
        force: true,
      });
      expect(forcedDirty.ok).toBe(true);
      expect(existsSync(dirtyShare.dir)).toBe(false);

      // Clean share worktree removed without --force, branch kept by default
      const cleanShare = provisionMemberWorkspace({
        mode: "share",
        repoRoot: repoDir,
        dataDir,
        colonyId: "preserve",
        memberName: "clean",
      });
      const cleanRes = cleanupMemberWorkspace({
        mode: "share",
        dir: cleanShare.dir,
        branch: cleanShare.branch,
        repoRoot: repoDir,
      });
      expect(cleanRes.ok).toBe(true);
      expect(cleanRes.preserved).toBeUndefined();
      expect(existsSync(cleanShare.dir)).toBe(false);
      expect(branchExists(repoDir, cleanShare.branch!)).toBe(true);

      // Non-git branch copy preserved by default, removed with force: true
      mkdirSync(nonGitDir, { recursive: true });
      writeFileSync(join(nonGitDir, "notes.txt"), "important\n", "utf8");
      const nonGitCopy = provisionMemberWorkspace({
        mode: "branch",
        repoRoot: nonGitDir,
        dataDir,
        colonyId: "preserve",
        memberName: "dircopy",
      });
      const copyRes = cleanupMemberWorkspace({
        mode: "branch",
        dir: nonGitCopy.dir,
        branch: null,
        repoRoot: nonGitDir,
      });
      expect(copyRes.ok).toBe(true);
      expect(copyRes.preserved).toBe(true);
      expect(copyRes.path).toBe(nonGitCopy.dir);
      expect(existsSync(nonGitCopy.dir)).toBe(true);

      const forcedCopy = cleanupMemberWorkspace({
        mode: "branch",
        dir: nonGitCopy.dir,
        branch: null,
        repoRoot: nonGitDir,
        force: true,
      });
      expect(forcedCopy.ok).toBe(true);
      expect(existsSync(nonGitCopy.dir)).toBe(false);
    } finally {
      cleanupRoot(root);
    }
  });
});
