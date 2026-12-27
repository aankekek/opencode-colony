import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provisionMemberWorkspace } from "../src/workspace/workspace.js";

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

      expect(ws.mode).toBe("branch");
      expect(ws.branch).toBe("colony/sw29sub/w1");
      // Clone came from the top-level, so top-level files are in its HEAD.
      // (Branch mode clones with --no-checkout + `checkout -b`, so files are
      // not materialized in the working tree; assert via the object store.)
      expect(git(["show", "HEAD:README.md"], ws.dir)).toBe("top-level");
      expect(git(["show", "HEAD:packages/app/app.txt"], ws.dir)).toBe("app");
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"], ws.dir)).toBe("colony/sw29sub/w1");
    } finally {
      cleanupRoot(root);
    }
  });

  test("branch mode rolls back leftover clone dir when checkout fails after clone, so retry succeeds", () => {
    // Note: `git checkout -b` on an unborn HEAD (empty repo) succeeds on
    // modern git, so it cannot exercise the post-clone rollback. Making the
    // source HEAD the colony branch is a deterministic post-clone failure:
    // `clone --no-checkout` succeeds (its local HEAD branch is already the
    // colony branch), then `checkout -b <same>` fails "already exists".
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
      expect(git(["show", "HEAD:README.md"], ws.dir)).toBe("hello");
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
});
