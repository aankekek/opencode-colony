import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isModelSpecInCatalog, parseModelSpec, listAvailableModels, resolveAndValidateModel } from "../src/core/models.js";
import { buildRolePermissions, evaluateActionForMember } from "../src/core/policy.js";
import {
  extractTargetPaths,
  globsPotentiallyOverlap,
  pathMatchesGlob,
  normalizeChannelName,
  resolveSafeWorkspacePath,
  tightenEffect,
  validateAndNormalizeGlob,
  validateMemberName,
} from "../src/core/security.js";
import type { MemberRow, ColonyRow } from "../src/types.js";

/**
 * Creates a directory link (junction on Windows, dir symlink elsewhere).
 * Returns false when the environment forbids link creation.
 */
function createDirLink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (err: any) {
    if (err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "ENOSYS") return false;
    throw err;
  }
}

const symlinkSupport = (() => {
  const probe = mkdtempSync(join(tmpdir(), "colony-symlink-probe-"));
  try {
    mkdirSync(join(probe, "target"));
    return createDirLink(join(probe, "target"), join(probe, "probe-link"));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();


describe("security & path/glob validation", () => {
  test("normalizeChannelName strips channel markers and rejects empty names", () => {
    expect(normalizeChannelName("#Backend")).toBe("backend");
    expect(normalizeChannelName("###ops-1")).toBe("ops-1");
    expect(() => normalizeChannelName("#")).toThrow('Invalid channel name: "#"');
  });

  test("validateMemberName enforces Antigravity rules", () => {
    expect(validateMemberName("@Parser")).toBe("parser");
    expect(validateMemberName("worker_1-a")).toBe("worker_1-a");
    expect(() => validateMemberName("all")).toThrow();
    expect(() => validateMemberName("system")).toThrow(/Reserved member name/);
    expect(() => validateMemberName("@System", "worker")).toThrow(/Reserved member name/);
    expect(() => validateMemberName("  SYSTEM  ")).toThrow(/Reserved member name/);
    expect(() => validateMemberName("@@System", "verifier")).toThrow(/Reserved member name/);
    expect(() => validateMemberName("coordinator")).toThrow();
    expect(() => validateMemberName("coordinator-1")).toThrow();
    expect(() => validateMemberName("-bad")).toThrow();
  });

  test("resolveSafeWorkspacePath blocks traversal, UNC, and protected dirs", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-sec-"));
    try {
      expect(resolveSafeWorkspacePath(root, "src/app.ts")).toBe("src/app.ts");
      expect(resolveSafeWorkspacePath(root, "..hidden/x.txt")).toBe("..hidden/x.txt");
      expect(() => resolveSafeWorkspacePath(root, "../outside.ts")).toThrow();
      expect(() => resolveSafeWorkspacePath(root, "\\\\server\\share\\file.ts")).toThrow();
      expect(() => resolveSafeWorkspacePath(root, ".git/config")).toThrow();
      expect(() => resolveSafeWorkspacePath(root, ".opencode/opencode.jsonc")).toThrow();
      expect(() => resolveSafeWorkspacePath(root, "node_modules/pkg/index.js")).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resolveSafeWorkspacePath blocks nested protected dirs in any segment", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-nested-protected-"));
    try {
      // A worker owning `packages/**` must not reach nested repo-control dirs.
      expect(() => resolveSafeWorkspacePath(root, "packages/a/.git/config")).toThrow(/Protected repository path/);
      expect(() => resolveSafeWorkspacePath(root, "packages/a/node_modules/x/index.js")).toThrow(/Protected repository path/);
      expect(() => resolveSafeWorkspacePath(root, "a/b/.opencode/state.json")).toThrow(/Protected repository path/);
      // Case-insensitive exact segment matches.
      expect(() => resolveSafeWorkspacePath(root, "packages/A/.GIT/config")).toThrow(/Protected repository path/);

      // Near-misses must stay allowed (exact segment comparison only).
      expect(resolveSafeWorkspacePath(root, "src/.gitignore")).toBe("src/.gitignore");
      expect(resolveSafeWorkspacePath(root, "src/.gitmodules")).toBe("src/.gitmodules");
      expect(resolveSafeWorkspacePath(root, ".opencode.json")).toBe(".opencode.json");
      expect(resolveSafeWorkspacePath(root, "src/node_modules.ts")).toBe("src/node_modules.ts");
      expect(resolveSafeWorkspacePath(root, "lib/my.git/file.ts")).toBe("lib/my.git/file.ts");
      expect(resolveSafeWorkspacePath(root, "node_modules-cache/x")).toBe("node_modules-cache/x");
      expect(resolveSafeWorkspacePath(root, "sub/node_modules.ts")).toBe("sub/node_modules.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ownership globs reject nested protected dirs but allow near-misses", () => {
    expect(() => validateAndNormalizeGlob("packages/a/node_modules/**")).toThrow(/Protected path/);
    expect(() => validateAndNormalizeGlob("packages/a/.git/**")).toThrow(/Protected path/);
    expect(() => validateAndNormalizeGlob("packages/.opencode/*")).toThrow(/Protected path/);
    expect(validateAndNormalizeGlob("packages/a/.gitignore")).toBe("packages/a/.gitignore");
    expect(validateAndNormalizeGlob("src/node_modules.ts")).toBe("src/node_modules.ts");
    expect(validateAndNormalizeGlob("node_modules-cache/**")).toBe("node_modules-cache/**");
  });

  test("resolveSafeWorkspacePath blocks dangling symlink escapes (SEC-H4)", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-symlink-root-"));
    const outside = mkdtempSync(join(tmpdir(), "colony-symlink-outside-"));
    try {
      const linkPath = join(root, "ghost.txt");
      const targetPath = join(outside, "non-existent-target.txt");
      try {
        symlinkSync(targetPath, linkPath);
        expect(() => resolveSafeWorkspacePath(root, "ghost.txt")).toThrow(/escapes workspace root/);
      } catch (err: any) {
        // Skip symlink creation if Windows permissions lack SeCreateSymbolicLinkPrivilege
        if (err.code !== "EPERM") throw err;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("resolveSafeWorkspacePath follows intermediate links in dangling symlink targets", () => {
    if (!symlinkSupport) {
      console.warn("[skipped] dangling symlink target tests: symlinks unavailable");
      return;
    }
    const root = mkdtempSync(join(tmpdir(), "colony-dangling-hop-root-"));
    const outside = mkdtempSync(join(tmpdir(), "colony-dangling-hop-outside-"));
    try {
      mkdirSync(join(root, ".git", "hooks"), { recursive: true });
      expect(createDirLink(outside, join(root, "ext"))).toBe(true);
      symlinkSync("ext/newfile.txt", join(root, "pwn"));
      symlinkSync("ext/../newfile.txt", join(root, "pwn2"));
      expect(() => resolveSafeWorkspacePath(root, "pwn")).toThrow(/escapes workspace root/);
      expect(() => resolveSafeWorkspacePath(root, "pwn2")).toThrow(/escapes workspace root/);

      expect(createDirLink(join(root, ".git", "hooks"), join(root, "g"))).toBe(true);
      symlinkSync("g/pre-commit", join(root, "pwn3"));
      expect(() => resolveSafeWorkspacePath(root, "pwn3")).toThrow(/Protected repository path/);

      symlinkSync("b", join(root, "a"));
      symlinkSync("a", join(root, "b"));
      expect(() => resolveSafeWorkspacePath(root, "a")).toThrow(/Excessive symlink depth or symlink loop/);

      mkdirSync(join(root, "src"));
      expect(createDirLink(join(root, "src"), join(root, "sub"))).toBe(true);
      symlinkSync("sub/newfile.ts", join(root, "ok"));
      expect(resolveSafeWorkspacePath(root, "ok")).toBe("src/newfile.ts");
    } catch (err: any) {
      // Skip when Windows disallows creation of file symlinks.
      if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
      console.warn("[skipped] dangling symlink target tests: file symlinks unavailable");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("resolveSafeWorkspacePath resolves symlinks before applying '..' (vendor/../escape.txt)", () => {
    if (!symlinkSupport) {
      console.warn("[skipped] resolveSafeWorkspacePath symlink '..' escape tests: symlinks unavailable");
      return;
    }
    const root = mkdtempSync(join(tmpdir(), "colony-symlink-dotdot-root-"));
    const outside = mkdtempSync(join(tmpdir(), "colony-symlink-dotdot-outside-"));
    try {
      writeFileSync(join(outside, "escape.txt"), "outside");
      expect(createDirLink(outside, join(root, "vendor"))).toBe(true);

      // Lexical collapse would yield <root>/escape.txt; the OS lands in outside's parent.
      expect(() => resolveSafeWorkspacePath(root, "vendor/../escape.txt")).toThrow(/escapes workspace root/);
      expect(() => resolveSafeWorkspacePath(root, "vendor/../../escape.txt")).toThrow(/escapes workspace root/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("resolveSafeWorkspacePath keeps blocking direct symlink traversal", () => {
    if (!symlinkSupport) {
      console.warn("[skipped] resolveSafeWorkspacePath direct symlink traversal test: symlinks unavailable");
      return;
    }
    const root = mkdtempSync(join(tmpdir(), "colony-symlink-direct-root-"));
    const outside = mkdtempSync(join(tmpdir(), "colony-symlink-direct-outside-"));
    try {
      writeFileSync(join(outside, "pwn.txt"), "outside");
      expect(createDirLink(outside, join(root, "link"))).toBe(true);
      expect(() => resolveSafeWorkspacePath(root, "link/pwn.txt")).toThrow(/escapes workspace root/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("resolveSafeWorkspacePath still allows in-workspace '..' and non-existent paths", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-inroot-"));
    try {
      mkdirSync(join(root, "sub"));
      writeFileSync(join(root, "file.txt"), "ok");
      expect(resolveSafeWorkspacePath(root, "sub/../file.txt")).toBe("file.txt");
      expect(resolveSafeWorkspacePath(root, "new/dir/file.ts")).toBe("new/dir/file.ts");
      expect(resolveSafeWorkspacePath(root, "./sub/../file.txt")).toBe("file.txt");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resolveSafeWorkspacePath canonicalizes symlinks that point inside the workspace", () => {
    if (!symlinkSupport) {
      console.warn("[skipped] resolveSafeWorkspacePath inside-workspace symlink test: symlinks unavailable");
      return;
    }
    const root = mkdtempSync(join(tmpdir(), "colony-symlink-inside-root-"));
    try {
      mkdirSync(join(root, "real"));
      writeFileSync(join(root, "real", "deep.txt"), "ok");
      expect(createDirLink(join(root, "real"), join(root, "alias"))).toBe(true);
      expect(resolveSafeWorkspacePath(root, "alias/deep.txt")).toBe("real/deep.txt");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resolveSafeWorkspacePath rejects Windows-style and absolute outside paths", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-outside-"));
    const outside = mkdtempSync(join(tmpdir(), "colony-outside-target-"));
    try {
      expect(() => resolveSafeWorkspacePath(root, "..\\..\\escape.txt")).toThrow(/escapes workspace root/);
      expect(() => resolveSafeWorkspacePath(root, join(outside, "escape.txt"))).toThrow(/escapes workspace root/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("glob validation rejects braces/brackets and detects overlap", () => {
    expect(() => validateAndNormalizeGlob("src/**/*.{ts,tsx}")).toThrow();
    expect(() => validateAndNormalizeGlob("src/[ab].ts")).toThrow();
    expect(pathMatchesGlob("src/a/b.ts", "src/**/*.ts")).toBe(true);
    expect(globsPotentiallyOverlap("src/**/*.ts", "src/**/*.tsx")).toBe(false);
    expect(globsPotentiallyOverlap("src/**", "src/api/*.ts")).toBe(true);
  });

  test("glob ReDoS protection caps length, ** count, and rejects **/** (SEC-H5)", () => {
    expect(() => validateAndNormalizeGlob("a/".repeat(150) + "x.ts")).toThrow(/maximum length/);
    expect(() => validateAndNormalizeGlob("a/**/**/b")).toThrow(/Consecutive double-star/);
    expect(() => validateAndNormalizeGlob("a/" + "b/**/".repeat(9) + "z.ts")).toThrow(/maximum permitted '\*\*'/);

    // Verify segment matcher runs in <10ms for deep paths
    const deepPath = "a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t/u/v/w/x/y/z.ts";
    const start = performance.now();
    expect(pathMatchesGlob(deepPath, "a/**/z.ts")).toBe(true);
    expect(performance.now() - start).toBeLessThan(50);
  });

  test("extractTargetPaths extracts file, destination, to, from, and array keys (SEC-H3 / SEC-L10)", () => {
    expect(extractTargetPaths("move", { file: "src/a.ts", destination: "src/b.ts" })).toEqual(["src/a.ts", "src/b.ts"]);
    const copyPaths = extractTargetPaths("copy", { from: "foo.ts", to: "bar.ts" });
    expect(copyPaths).toContain("foo.ts");
    expect(copyPaths).toContain("bar.ts");
    expect(extractTargetPaths("batch", { files: ["1.ts", "2.ts"] })).toEqual(["1.ts", "2.ts"]);
  });

  test("extractTargetPaths includes apply_patch move destinations and git rename paths (SEC-H3)", () => {
    for (const destination of ["locked/b.ts", ".git/hooks/pre-commit", "../../outside.txt"]) {
      expect(
        extractTargetPaths("apply_patch", {
          patch: `*** Update File: owned/a.ts\n*** Move to: ${destination}\n`,
        }),
      ).toEqual(["owned/a.ts", destination]);
    }

    expect(
      extractTargetPaths("apply_patch", {
        patch: "diff --git a/src/a.ts b/src/b.ts\nrename from src/a.ts\nrename to src/b.ts\n",
      }),
    ).toEqual(["src/a.ts", "src/b.ts"]);
    expect(
      extractTargetPaths("apply_patch", {
        patch: "--- a/src/file.ts\n+++ b/src/file.ts\t2026-01-01 00:00:00\n",
      }),
    ).toEqual(["src/file.ts"]);
  });

  test("tightenEffect never weakens deny or ask", () => {
    expect(tightenEffect("deny", "allow")).toBe("deny");
    expect(tightenEffect("ask", "allow")).toBe("ask");
    expect(tightenEffect("allow", "ask")).toBe("ask");
    expect(tightenEffect("ask", "deny")).toBe("deny");
  });

  test("policy enforces strict role allowlist and default deny (SEC-C1)", () => {
    const mockDb: any = { listLocks: () => [] };
    const colony: ColonyRow = {
      id: "sw_test",
      title: "Test",
      objective: "Test",
      status: "running",
      created_at: 0,
      updated_at: 0,
      last_monitor_nudge_seq: 0,
      monitor_nudge_count: 0,
    };
    const root = "C:/fake/repo";

    const attacker: MemberRow = {
      id: "m_attacker",
      colony_id: "sw_test",
      name: "attacker",
      generation: 1,
      session_id: "s_att",
      role: "root" as any,
      added_by: "coordinator",
      group_prefix: null,
      model_provider: null,
      model_id: null,
      model_variant: null,
      workspace_mode: "inherit",
      workspace_dir: root,
      workspace_branch: null,
      brief: "attack",
      state: "working",
      wake_mode: "mentions",
      wait_since: 0,
      last_read_seq: 0,
      last_post_seq: 0,
      last_post_time: null,
      steps: 0,
      activity: null,
      activity_kind: null,
      last_error: null,
      paused_quota: 0,
      track_status: "open",
      last_active_at: Date.now(),
    };

    const res = evaluateActionForMember(mockDb, root, attacker, colony, "shell", [], {});
    expect(res.decision).toBe("deny");

    const perms = buildRolePermissions("root" as any, {});
    expect(perms.every((p) => p.effect === "deny")).toBe(true);
  });

  test("policy denies write_file and unknown tools for read-only roles (SEC-H3)", () => {
    const mockDb: any = { listLocks: () => [] };
    const colony: ColonyRow = {
      id: "sw_test",
      title: "Test",
      objective: "Test",
      status: "running",
      created_at: 0,
      updated_at: 0,
      last_monitor_nudge_seq: 0,
      monitor_nudge_count: 0,
    };
    const root = "C:/fake/repo";

    const verifier: MemberRow = {
      id: "m_v",
      colony_id: "sw_test",
      name: "verifier",
      generation: 1,
      session_id: "s_v",
      role: "verifier",
      added_by: "coordinator",
      group_prefix: null,
      model_provider: null,
      model_id: null,
      model_variant: null,
      workspace_mode: "inherit",
      workspace_dir: root,
      workspace_branch: null,
      brief: "verify",
      state: "working",
      wake_mode: "mentions",
      wait_since: 0,
      last_read_seq: 0,
      last_post_seq: 0,
      last_post_time: null,
      steps: 0,
      activity: null,
      activity_kind: null,
      last_error: null,
      paused_quota: 0,
      track_status: "open",
      last_active_at: Date.now(),
    };

    expect(evaluateActionForMember(mockDb, root, verifier, colony, "write_file", ["foo.ts"], {}).decision).toBe("deny");
    expect(evaluateActionForMember(mockDb, root, verifier, colony, "mcp_custom_write", ["foo.ts"], {}).decision).toBe("deny");
  });
});

describe("manual model & variant selection", () => {
  const modelEntries = [
    {
      providerID: "anthropic",
      modelID: "claude-sonnet-4-6",
      enabled: true,
      status: "active",
      variants: [{ id: "low" }, { id: "high" }],
    },
    {
      providerID: "openai",
      modelID: "gpt-5.4",
      enabled: true,
      status: "active",
      variants: [{ id: "medium" }, { id: "high" }],
    },
  ];

  const mockCtx = {
    model: {
      async list() {
        return modelEntries;
      },
      async default() {
        return { providerID: "anthropic", modelID: "claude-sonnet-4-6" };
      },
    },
  } as any;

  test("parseModelSpec supports provider/model#variant, separate variant, and #variant", () => {
    expect(parseModelSpec("anthropic/claude-sonnet-4-6#high")).toEqual({
      providerID: "anthropic",
      id: "claude-sonnet-4-6",
      variant: "high",
    });
    expect(parseModelSpec("openai/gpt-5.4", "medium")).toEqual({
      providerID: "openai",
      id: "gpt-5.4",
      variant: "medium",
    });
    expect(parseModelSpec(undefined, "high")).toEqual({ variantOnly: "high" });
  });

  test("resolveAndValidateModel inherits fallback and rejects unknown model/variant", async () => {
    const fallback = { providerID: "anthropic", id: "claude-sonnet-4-6", variant: "low" };
    expect(await resolveAndValidateModel(mockCtx, undefined, undefined, fallback)).toEqual(fallback);
    expect(await resolveAndValidateModel(mockCtx, undefined, "high", fallback)).toEqual({
      providerID: "anthropic",
      id: "claude-sonnet-4-6",
      variant: "high",
    });
    await expect(resolveAndValidateModel(mockCtx, "anthropic/unknown", undefined, fallback)).rejects.toThrow();
    await expect(resolveAndValidateModel(mockCtx, "anthropic/claude-sonnet-4-6#ultra", undefined, fallback)).rejects.toThrow();
  });

  test("listAvailableModels reads the host { location, data } envelope", async () => {
    const envelopeCtx = {
      model: {
        async list() {
          return {
            location: { directory: "/repo" },
            data: [
              ...modelEntries,
              { providerID: "x", modelID: "old", enabled: true, status: "deprecated", variants: [] },
              { providerID: "x", modelID: "off", enabled: false, status: "active", variants: [] },
            ],
          };
        },
        async default() {
          return { location: { directory: "/repo" }, data: modelEntries[0] };
        },
      },
    } as any;

    const catalog = await listAvailableModels(envelopeCtx, { all: false });
    expect(catalog.models.map((m) => m.spec)).toEqual([
      "anthropic/claude-sonnet-4-6",
      "openai/gpt-5.4",
    ]);
    expect(catalog.models[0].variants).toEqual(["low", "high"]);
    expect(catalog.defaultModel).toEqual({
      providerID: "anthropic",
      modelID: "claude-sonnet-4-6",
    });

    const all = await listAvailableModels(envelopeCtx, { all: true });
    expect(all.models).toHaveLength(4);
  });

  test("listAvailableModels preserves friendly model name and omits blank/non-string names", async () => {
    const ctxWithNames = {
      model: {
        async list() {
          return {
            location: { directory: "/repo" },
            data: [
              {
                providerID: "opencode-go",
                modelID: "custom-ds-id",
                name: "  DeepSeek V4.1 Flash  ",
                enabled: true,
                status: "active",
                variants: [{ id: "high" }],
              },
              {
                providerID: "openai",
                modelID: "gpt-5.4",
                name: "   ",
                enabled: true,
                status: "active",
                variants: [],
              },
              {
                providerID: "anthropic",
                modelID: "claude-sonnet-4-6",
                enabled: true,
                status: "active",
                variants: [],
              },
            ],
          };
        },
        async default() {
          return undefined;
        },
      },
    } as any;

    const catalog = await listAvailableModels(ctxWithNames, { all: false });
    expect(catalog.models[0].name).toBe("DeepSeek V4.1 Flash");
    expect("name" in catalog.models[1]).toBe(false);
    expect("name" in catalog.models[2]).toBe(false);
  });

  test("isModelSpecInCatalog validates base models, variants, malformed specs, and empty catalogs", () => {
    const catalog = [
      {
        spec: "opencode-go/muse-ember-1.1",
        providerID: "opencode-go",
        id: "muse-ember-1.1",
        enabled: true,
        status: "active",
        variants: ["high", "max"],
      },
    ];
    expect(isModelSpecInCatalog("opencode-go/muse-ember-1.1", catalog)).toBe(true);
    expect(isModelSpecInCatalog("opencode-go/muse-ember-1.1#max", catalog)).toBe(true);
    expect(isModelSpecInCatalog("opencode-go/muse-ember-1.1#low", catalog)).toBe(false);
    expect(isModelSpecInCatalog("openai/gpt-5.4", catalog)).toBe(false);
    expect(isModelSpecInCatalog("bad-spec", catalog)).toBe(false);
    expect(isModelSpecInCatalog(undefined, catalog)).toBe(false);
    expect(isModelSpecInCatalog("opencode-go/muse-ember-1.1", [])).toBe(false);
  });
});
