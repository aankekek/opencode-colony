import { describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildUninstallPlan,
  executeUninstallPlan,
  formatLockedFolderHint,
  hasJsonComments,
  removeColonyFromConfigContent,
  stripJsonComments,
  verifyUninstall,
} from "../src/bridge/uninstall.js";
import { registerColonyInGlobalConfig } from "../scripts/install.js";

describe("Colony Uninstall Checklist & Complete Removal", () => {
  test("stripJsonComments preserves URLs inside strings and removes JSONC comments + trailing commas", () => {
    const raw = `{
      "$schema": "https://opencode.ai/config.json", // keep URL!
      /* block comment */
      "plugins": [
        "@slkiser/opencode-quota",
        { "package": "../tools/opencode-colony", "options": { "overrideShellAllow": true, }, },
      ],
    }`;
    const parsed = JSON.parse(stripJsonComments(raw));
    expect(parsed.$schema).toBe("https://opencode.ai/config.json");
    expect(parsed.plugins.length).toBe(2);

    const res = removeColonyFromConfigContent(raw);
    expect(res.changed).toBe(true);
    expect(res.emptyAfter).toBe(false);
    const after = JSON.parse(res.nextContent);
    expect(after.plugins).toEqual(["@slkiser/opencode-quota"]);
  });

  test("buildUninstallPlan, executeUninstallPlan, and verifyUninstall remove all Colony artifacts cleanly while preserving unrelated files", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-test-"));
    const homeDir = join(root, "home");
    const globalCfgDir = join(homeDir, ".config", "opencode");
    const tempDir = join(root, "temp");
    const workspaceRoot = join(root, "workspace");
    const pluginRoot = join(workspaceRoot, "tools", "opencode-colony");
    const runtimeDataDir = join(homeDir, ".opencode-colony");

    mkdirSync(globalCfgDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    mkdirSync(join(workspaceRoot, ".opencode"), { recursive: true });
    mkdirSync(join(workspaceRoot, "sandbox-test-repo", ".opencode"), { recursive: true });
    mkdirSync(join(pluginRoot, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(pluginRoot, "dist"), { recursive: true });
    mkdirSync(join(runtimeDataDir, "d7b3d3902d25"), { recursive: true });

    try {
      // Git repo with initial commit, colony/* branch, and orphan worktree inside ~/.opencode-colony
      execFileSync("git", ["init", workspaceRoot], { stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workspaceRoot, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Tester"], { cwd: workspaceRoot, stdio: "ignore" });
      writeFileSync(join(workspaceRoot, "README.md"), "# Test\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: workspaceRoot, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: workspaceRoot, stdio: "ignore" });

      const worktreeDir = join(runtimeDataDir, "d7b3d3902d25", "worktrees", "sw_1425c701", "beta");
      mkdirSync(join(runtimeDataDir, "d7b3d3902d25", "worktrees", "sw_1425c701"), { recursive: true });
      execFileSync("git", ["worktree", "add", "-b", "colony/sw_1425c701/beta", worktreeDir], {
        cwd: workspaceRoot,
        stdio: "ignore",
      });

      // Global config (with quota plugin + backup file that must be preserved)
      const globalCfgPath = join(globalCfgDir, "opencode.json");
      writeFileSync(
        globalCfgPath,
        JSON.stringify(
          {
            $schema: "https://opencode.ai/config.json",
            plugins: [
              "@slkiser/opencode-quota",
              { package: pluginRoot, options: { overrideShellAllow: true } },
            ],
          },
          null,
          2,
        ),
        "utf8",
      );
      const backupPath = join(globalCfgDir, "opencode.json.bak");
      writeFileSync(backupPath, "{\"backup\": true}\n", "utf8");

      // Project & sandbox configs
      const projCfgPath = join(workspaceRoot, ".opencode", "opencode.jsonc");
      writeFileSync(
        projCfgPath,
        `{\n  "$schema": "https://opencode.ai/config.json",\n  "plugins": [{ "package": "../tools/opencode-colony" }]\n}\n`,
        "utf8",
      );
      const sandboxCfgPath = join(workspaceRoot, "sandbox-test-repo", ".opencode", "opencode.jsonc");
      writeFileSync(
        sandboxCfgPath,
        `{\n  "plugins": [{ "package": "../../tools/opencode-colony" }]\n}\n`,
        "utf8",
      );

      // Runtime data & build artifacts
      writeFileSync(join(runtimeDataDir, "role-models.json"), '{"worker":"openai/gpt-5.4"}\n', "utf8");
      writeFileSync(join(pluginRoot, "dist", "gui-experimental.cjs"), "// bundle\n", "utf8");
      writeFileSync(join(pluginRoot, "node_modules", "pkg", "index.js"), "// dep\n", "utf8");
      writeFileSync(join(pluginRoot, "package.json"), '{"name":"opencode-colony"}\n', "utf8");

      // Temp files: only a colony-* directory with a runtime ownership artifact
      // and the exact debug filename are eligible. Generic names must survive.
      mkdirSync(join(tempDir, "colony-probe-1"), { recursive: true });
      writeFileSync(join(tempDir, "colony-probe-1", "a.txt"), "x", "utf8");
      writeFileSync(join(tempDir, "colony-probe-1", "board.jsonl"), "{}\n", "utf8");
      mkdirSync(join(tempDir, "colony-unrelated"), { recursive: true });
      writeFileSync(join(tempDir, "colony-unrelated", "notes.txt"), "keep\n", "utf8");
      writeFileSync(join(tempDir, "dump_test.ts"), "console.log(1)\n", "utf8");
      writeFileSync(join(tempDir, "smoke1.ts"), "console.log(2)\n", "utf8");
      writeFileSync(join(tempDir, "opencode-debug.json"), "{}\n", "utf8");
      // Unrelated user temp dir: must never be swept up by the uninstall plan.
      const unrelatedTempDir = join(tempDir, "opencode");
      mkdirSync(unrelatedTempDir, { recursive: true });
      const keepTempPath = join(tempDir, "keep-me.txt");
      writeFileSync(keepTempPath, "preserve\n", "utf8");

      const env = {
        homeDir,
        tempDir,
        workspaceRoot,
        pluginRoot,
        globalConfigDirs: [globalCfgDir],
      };

      const plan = buildUninstallPlan(env);
      const byId = new Map(plan.categories.map((c) => [c.id, c]));

      expect(byId.get("pluginRegistration")!.items.length).toBe(3);
      expect(byId.get("gitWorktreesAndBranches")!.items.some((i) => i.kind === "git-worktree")).toBe(true);
      expect(byId.get("gitWorktreesAndBranches")!.items.some((i) => i.kind === "git-branch" && i.path === "colony/sw_1425c701/beta")).toBe(true);
      expect(byId.get("runtimeData")!.items.length).toBe(1);
      expect(byId.get("buildArtifacts")!.items.length).toBe(2);
      expect(byId.get("tempFiles")!.items.length).toBe(2);
      expect(byId.get("tempFiles")!.defaultChecked).toBe(false);
      expect(byId.get("tempFiles")!.items.some((i) => i.path === unrelatedTempDir)).toBe(false);
      expect(byId.get("tempFiles")!.items.some((i) => i.path === join(tempDir, "colony-unrelated"))).toBe(false);
      expect(byId.get("tempFiles")!.items.some((i) => i.path === join(tempDir, "dump_test.ts"))).toBe(false);
      expect(byId.get("tempFiles")!.items.some((i) => i.path === join(tempDir, "smoke1.ts"))).toBe(false);

      // P0-5: Omitted/empty selection must be a safe no-op
      const noopRes = await executeUninstallPlan(plan, {}, { env });
      expect(noopRes.removed.length).toBe(0);
      expect(noopRes.edited.length).toBe(0);
      expect(existsSync(runtimeDataDir)).toBe(true);

      const fullSelection = {
        pluginRegistration: true,
        gitWorktreesAndBranches: true,
        runtimeData: true,
        buildArtifacts: true,
        tempFiles: true,
      };
      const result = await executeUninstallPlan(plan, fullSelection, { env });
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.verification.every((v) => v.passed)).toBe(true);

      // Global config edited cleanly, other plugin & backup preserved
      const updatedGlobal = JSON.parse(readFileSync(globalCfgPath, "utf8"));
      expect(updatedGlobal.plugins).toEqual(["@slkiser/opencode-quota"]);
      expect(existsSync(backupPath)).toBe(true);

      // Dedicated project/sandbox configs & empty .opencode dirs deleted
      expect(existsSync(projCfgPath)).toBe(false);
      expect(existsSync(join(workspaceRoot, ".opencode"))).toBe(false);
      expect(existsSync(sandboxCfgPath)).toBe(false);
      expect(existsSync(join(workspaceRoot, "sandbox-test-repo", ".opencode"))).toBe(false);

      // Runtime, build artifacts, and temp files removed; source & unrelated temp kept
      expect(existsSync(runtimeDataDir)).toBe(false);
      expect(existsSync(join(pluginRoot, "node_modules"))).toBe(false);
      expect(existsSync(join(pluginRoot, "dist"))).toBe(false);
      expect(existsSync(join(pluginRoot, "package.json"))).toBe(true);
      expect(existsSync(keepTempPath)).toBe(true);
      expect(existsSync(unrelatedTempDir)).toBe(true);
      expect(existsSync(join(tempDir, "colony-unrelated"))).toBe(true);
      expect(existsSync(join(tempDir, "dump_test.ts"))).toBe(true);
      expect(existsSync(join(tempDir, "smoke1.ts"))).toBe(true);
      expect(existsSync(join(tempDir, "colony-probe-1"))).toBe(false);
      expect(existsSync(join(tempDir, "opencode-debug.json"))).toBe(false);

      const postChecks = await verifyUninstall(plan, fullSelection, env);
      expect(postChecks.every((c) => c.passed)).toBe(true);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("only removes colony worktrees inside runtime data, even when main and external worktrees use colony branches", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-worktree-safety-"));
    const workspaceRoot = join(root, "repo");
    const homeDir = join(root, "home");
    const runtimeDataDir = join(homeDir, ".opencode-colony");
    const externalWorktree = join(root, "user-worktree");
    const homeFile = join(workspaceRoot, "keep.txt");
    try {
      mkdirSync(workspaceRoot, { recursive: true });
      mkdirSync(runtimeDataDir, { recursive: true });
      execFileSync("git", ["init", workspaceRoot], { stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workspaceRoot, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Tester"], { cwd: workspaceRoot, stdio: "ignore" });
      execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: workspaceRoot, stdio: "ignore" });
      writeFileSync(homeFile, "preserve\n");
      execFileSync("git", ["add", "."], { cwd: workspaceRoot, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: workspaceRoot, stdio: "ignore" });
      execFileSync("git", ["checkout", "-b", "colony/main/member"], { cwd: workspaceRoot, stdio: "ignore" });

      const colonyWorktree = join(runtimeDataDir, "session", "worktrees", "worker");
      mkdirSync(dirname(colonyWorktree), { recursive: true });
      execFileSync("git", ["worktree", "add", "-b", "colony/inside/worker", colonyWorktree], { cwd: workspaceRoot, stdio: "ignore" });
      execFileSync("git", ["worktree", "add", "-b", "colony/outside/worker", externalWorktree], { cwd: workspaceRoot, stdio: "ignore" });

      const plan = buildUninstallPlan({ workspaceRoot, homeDir, pluginRoot: workspaceRoot, tempDir: root, globalConfigDirs: [] });
      const initialHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspaceRoot, encoding: "utf8" }).trim();
      // Windows may hand us an 8.3 short temp root; git stores the long path.
      const expectedColonyWorktree = resolve(realpathSync.native(colonyWorktree));
      const gitItems = plan.categories.find((c) => c.id === "gitWorktreesAndBranches")!.items;
      expect(gitItems.filter((i) => i.kind === "git-worktree").map((i) => i.path)).toEqual([expectedColonyWorktree]);
      const result = await executeUninstallPlan(plan, { gitWorktreesAndBranches: true });
      expect(existsSync(colonyWorktree)).toBe(false);
      expect(existsSync(workspaceRoot)).toBe(true);
      expect(readFileSync(homeFile, "utf8")).toBe("preserve\n");
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspaceRoot, encoding: "utf8" }).trim()).toBe(initialHead);
      expect(existsSync(externalWorktree)).toBe(true);
      expect(readFileSync(join(externalWorktree, "keep.txt"), "utf8")).toBe("preserve\n");
      expect(result.removed).toContain(expectedColonyWorktree);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("executeUninstallPlan refuses forged worktree paths outside runtime data", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-forged-worktree-"));
    const workspaceRoot = join(root, "repo");
    const externalDir = join(root, "external");
    try {
      mkdirSync(workspaceRoot, { recursive: true });
      mkdirSync(externalDir, { recursive: true });
      const workspaceFile = join(workspaceRoot, "keep.txt");
      const externalFile = join(externalDir, "keep.txt");
      writeFileSync(workspaceFile, "repo\n");
      writeFileSync(externalFile, "external\n");
      const plan = buildUninstallPlan({ workspaceRoot, homeDir: root, pluginRoot: workspaceRoot, tempDir: root, globalConfigDirs: [] });
      mkdirSync(plan.runtimeDataDir, { recursive: true });
      const gitCategory = plan.categories.find((c) => c.id === "gitWorktreesAndBranches")!;
      gitCategory.items = [
        { path: workspaceRoot, kind: "git-worktree", detail: "forged main" },
        { path: externalDir, kind: "git-worktree", detail: "forged external" },
        { path: plan.runtimeDataDir, kind: "git-worktree", detail: "forged runtime root" },
      ];
      const result = await executeUninstallPlan(plan, { gitWorktreesAndBranches: true });
      expect(result.errors).toHaveLength(3);
      expect(result.errors.every((e) => e.includes("refused unsafe deletion"))).toBe(true);
      expect(readFileSync(workspaceFile, "utf8")).toBe("repo\n");
      expect(readFileSync(externalFile, "utf8")).toBe("external\n");
      expect(existsSync(plan.runtimeDataDir)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("CLI scripts/uninstall.ts --dry-run exits 0 and deletes nothing", () => {
    const out = execFileSync(process.execPath, ["run", "scripts/uninstall.ts", "--dry-run"], {
      cwd: join(dirname(fileURLToPath(import.meta.url)), ".."),
      encoding: "utf8",
    });
    expect(out).toContain("Colony Plugin — Full Uninstall Checklist");
    expect(out).toContain("[dry-run]");
  });

  test("registerColonyInGlobalConfig registers idempotently and preserves existing plugins", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-install-test-"));
    try {
      const cfgPath = join(root, ".config", "opencode", "opencode.json");
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(cfgPath, JSON.stringify({ plugins: ["@slkiser/opencode-quota"] }, null, 2), "utf8");

      const pluginRoot = join(root, "tools", "opencode-colony");
      const first = registerColonyInGlobalConfig(cfgPath, pluginRoot);
      expect(first.changed).toBe(true);
      const second = registerColonyInGlobalConfig(cfgPath, pluginRoot);
      expect(second.changed).toBe(false);

      const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(parsed.plugins.length).toBe(2);
      expect(parsed.plugins[0]).toBe("@slkiser/opencode-quota");
    } finally {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {}
    }
  });

  test("removeColonyFromConfigContent removes opencode-colony paths and local.opencode-colony entries", () => {
    const raw = JSON.stringify(
      {
        plugins: [
          "@slkiser/opencode-quota",
          { package: "../tools/opencode-colony", options: { boardServer: true } },
          "local.opencode-colony",
        ],
      },
      null,
      2,
    );
    const res = removeColonyFromConfigContent(raw);
    expect(res.changed).toBe(true);
    expect(res.emptyAfter).toBe(false);
    const after = JSON.parse(res.nextContent);
    expect(after.plugins).toEqual(["@slkiser/opencode-quota"]);
  });

  test("removeColonyFromConfigContent keeps unrelated plugins inside an opencode-colony-named checkout (Bug #2)", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug2-"));
    try {
      const checkout = join(root, "opencode-colony");
      const cfgPath = join(checkout, ".opencode", "opencode.json");
      const opts = { configPath: cfgPath, pluginRoot: checkout };

      // Exact Bug #2 trigger: only the colony entry is removed, the
      // config is not empty afterwards, and the sibling plugin survives.
      const mixed = removeColonyFromConfigContent(
        JSON.stringify({ $schema: "https://opencode.ai/config.json", plugins: ["../", "./other-plugin"] }),
        opts,
      );
      expect(mixed.changed).toBe(true);
      expect(mixed.emptyAfter).toBe(false);
      expect(JSON.parse(mixed.nextContent).plugins).toEqual(["./other-plugin"]);

      const singular = removeColonyFromConfigContent(
        JSON.stringify({ plugin: ["../", "./other-plugin"] }),
        opts,
      );
      expect(JSON.parse(singular.nextContent).plugin).toEqual(["./other-plugin"]);

      const unrelated: unknown[] = [
        "./other-plugin",
        "../other-plugin",
        join(checkout, "other-plugin"),
        { package: "./other-plugin" },
        { id: "./other-plugin" },
        "@org/opencode-colony",
        "other-pkg/opencode-colony",
        "https://example.com/opencode-colony",
        "git+https://github.com/someone/opencode-colony",
        "file://bad host/opencode-colony",
        "file://%ZZ/opencode-colony",
        "file:opencode-colony",
        "file://127.0.0.1/path/opencode-colony/other-plugin",
      ];
      // On Windows a remote-host file:// URL is a valid UNC path whose
      // final segment is opencode-colony, so it legitimately matches there.
      if (process.platform !== "win32") {
        unrelated.push("file://remote-host/path/opencode-colony");
      }
      for (const entry of unrelated) {
        const res = removeColonyFromConfigContent(JSON.stringify({ plugins: [entry] }), opts);
        expect(res.changed).toBe(false);
      }
    } finally {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {}
    }
  });

  test("removeColonyFromConfigContent removes exact colony roots (renamed pluginRoot, file:/, pluginRoot-only opts, legacy roots)", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug2-roots-"));
    try {
      const renamed = join(root, "renamed-checkout");
      const cfgPath = join(renamed, ".opencode", "opencode.json");
      const rootedOpts = { configPath: cfgPath, pluginRoot: renamed };
      const cases: Array<[unknown, { configPath?: string; pluginRoot?: string } | undefined]> = [
        ["../", rootedOpts],
        [renamed, rootedOpts],
        [pathToFileURL(renamed).href, rootedOpts],
        [pathToFileURL(renamed).href, { pluginRoot: renamed }],
        [renamed, { pluginRoot: renamed }],
        ["opencode-colony", undefined],
        ["local.opencode-colony", undefined],
        ["../tools/opencode-colony", undefined],
        [join(root, "old-dir", "opencode-colony"), undefined],
        ["\\\\127.0.0.1\\share\\renamed-colony", { pluginRoot: "\\\\127.0.0.1\\share\\renamed-colony" }],
      ];
      if (process.platform !== "win32") {
        cases.push([`file:${renamed}`, rootedOpts]);
      }
      for (const [entry, opts] of cases) {
        const res = removeColonyFromConfigContent(JSON.stringify({ plugins: [entry] }), opts);
        expect(res.changed).toBe(true);
        expect(JSON.parse(res.nextContent).plugins).toEqual([]);
      }
    } finally {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {}
    }
  });

  test("uninstall edits (not deletes) the project config of an opencode-colony-named checkout with an unrelated plugin (Bug #2)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug2-e2e-"));
    const homeDir = join(root, "home");
    const tempDir = join(root, "temp");
    const checkout = join(root, "opencode-colony");
    const cfgPath = join(checkout, ".opencode", "opencode.json");
    const otherPluginDir = join(checkout, ".opencode", "other-plugin");
    try {
      mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
      mkdirSync(tempDir, { recursive: true });
      mkdirSync(otherPluginDir, { recursive: true });
      writeFileSync(join(otherPluginDir, "package.json"), '{"name":"other-plugin"}\n', "utf8");
      writeFileSync(
        cfgPath,
        JSON.stringify(
          { $schema: "https://opencode.ai/config.json", plugins: ["../", "./other-plugin"] },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      const env = {
        homeDir,
        tempDir,
        workspaceRoot: checkout,
        pluginRoot: checkout,
        globalConfigDirs: [join(homeDir, ".config", "opencode")],
      };
      const plan = buildUninstallPlan(env);
      const reg = plan.categories.find((c) => c.id === "pluginRegistration")!;
      expect(reg.items).toHaveLength(1);
      expect(reg.items[0].path.endsWith(join(".opencode", "opencode.json"))).toBe(true);
      expect(reg.items[0].kind).toBe("edit-config");

      const result = await executeUninstallPlan(plan, { pluginRegistration: true }, { env });
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.edited).toHaveLength(1);
      expect(existsSync(cfgPath)).toBe(true);
      expect(JSON.parse(readFileSync(cfgPath, "utf8")).plugins).toEqual(["./other-plugin"]);
      expect(existsSync(join(otherPluginDir, "package.json"))).toBe(true);

      const checks = await verifyUninstall(plan, { pluginRegistration: true }, env);
      expect(checks.every((c) => c.passed)).toBe(true);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("uninstall preserves settings added after preview to a delete-file project config (Bug #3)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug3-"));
    const homeDir = join(root, "home");
    const tempDir = join(root, "temp");
    const workspaceRoot = join(root, "project");
    const cfgPath = join(workspaceRoot, ".opencode", "opencode.json");
    try {
      mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
      mkdirSync(tempDir, { recursive: true });
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(cfgPath, JSON.stringify({ plugin: ["opencode-colony"] }, null, 2) + "\n", "utf8");

      const env = {
        homeDir,
        tempDir,
        workspaceRoot,
        pluginRoot: workspaceRoot,
        globalConfigDirs: [join(homeDir, ".config", "opencode")],
      };
      const plan = buildUninstallPlan(env);
      const reg = plan.categories.find((c) => c.id === "pluginRegistration")!;
      expect(reg.items).toHaveLength(1);
      expect(reg.items[0].kind).toBe("delete-file");

      // Concurrent edit after preview, before confirmation executes the plan.
      writeFileSync(
        cfgPath,
        JSON.stringify(
          { plugin: ["opencode-colony", "opencode-linear"], model: "anthropic/claude-sonnet-4-5" },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      const result = await executeUninstallPlan(plan, { pluginRegistration: true }, { env });
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.edited).toEqual([cfgPath]);
      expect(result.removed).not.toContain(cfgPath);
      expect(existsSync(cfgPath)).toBe(true);
      const after = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(after.plugin).toEqual(["opencode-linear"]);
      expect(after.model).toBe("anthropic/claude-sonnet-4-5");

      const checks = await verifyUninstall(plan, { pluginRegistration: true }, env);
      expect(checks.every((c) => c.passed)).toBe(true);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("uninstall backs up comment/$schema-only changes made after preview before deleting (Bug #3)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug3-meta-"));
    const homeDir = join(root, "home");
    const tempDir = join(root, "temp");
    const workspaceRoot = join(root, "project");
    const cfgPath = join(workspaceRoot, ".opencode", "opencode.json");
    try {
      mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
      mkdirSync(tempDir, { recursive: true });
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(
        cfgPath,
        '{\n  "$schema": "https://opencode.ai/config.json",\n  "plugin": ["opencode-colony"]\n}\n',
        "utf8",
      );

      const env = {
        homeDir,
        tempDir,
        workspaceRoot,
        pluginRoot: workspaceRoot,
        globalConfigDirs: [join(homeDir, ".config", "opencode")],
      };
      const plan = buildUninstallPlan(env);
      const reg = plan.categories.find((c) => c.id === "pluginRegistration")!;
      expect(reg.items).toHaveLength(1);
      expect(reg.items[0].kind).toBe("delete-file");

      // Only comment + $schema changes after preview: still emptyAfter, so the
      // file is deleted, but the exact bytes must survive in .bak.
      const mutated =
        '{\n  // user note added during uninstall\n  "$schema": "https://example.com/new-schema.json",\n  "plugin": ["opencode-colony"]\n}\n';
      writeFileSync(cfgPath, mutated, "utf8");

      const result = await executeUninstallPlan(plan, { pluginRegistration: true }, { env });
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      expect(existsSync(cfgPath)).toBe(false);
      expect(readFileSync(`${cfgPath}.bak`, "utf8")).toBe(mutated);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("uninstall treats a config deleted after preview as already absent (Bug #3)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug3-absent-"));
    const homeDir = join(root, "home");
    const tempDir = join(root, "temp");
    const workspaceRoot = join(root, "project");
    const cfgPath = join(workspaceRoot, ".opencode", "opencode.json");
    try {
      mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
      mkdirSync(tempDir, { recursive: true });
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(cfgPath, JSON.stringify({ plugin: ["opencode-colony"] }, null, 2) + "\n", "utf8");

      const env = {
        homeDir,
        tempDir,
        workspaceRoot,
        pluginRoot: workspaceRoot,
        globalConfigDirs: [join(homeDir, ".config", "opencode")],
      };
      const plan = buildUninstallPlan(env);
      rmSync(cfgPath);

      const result = await executeUninstallPlan(plan, { pluginRegistration: true }, { env });
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.removed).toEqual([]);
      expect(result.edited).toEqual([]);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("uninstall never overwrites an existing backup when preserving post-preview changes (Bug #3)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug3-bakcollide-"));
    const homeDir = join(root, "home");
    const tempDir = join(root, "temp");
    const workspaceRoot = join(root, "project");
    const cfgPath = join(workspaceRoot, ".opencode", "opencode.json");
    try {
      mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
      mkdirSync(tempDir, { recursive: true });
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(cfgPath, '{\n  "plugin": ["opencode-colony"]\n}\n', "utf8");
      writeFileSync(`${cfgPath}.bak`, "PREEXISTING BACKUP\n", "utf8");

      const env = {
        homeDir,
        tempDir,
        workspaceRoot,
        pluginRoot: workspaceRoot,
        globalConfigDirs: [join(homeDir, ".config", "opencode")],
      };
      const plan = buildUninstallPlan(env);
      const mutated = '{\n  // added after preview\n  "plugin": ["opencode-colony"]\n}\n';
      writeFileSync(cfgPath, mutated, "utf8");

      const result = await executeUninstallPlan(plan, { pluginRegistration: true }, { env });
      expect(result.ok).toBe(true);
      expect(existsSync(cfgPath)).toBe(false);
      expect(readFileSync(`${cfgPath}.bak`, "utf8")).toBe("PREEXISTING BACKUP\n");
      expect(readFileSync(`${cfgPath}.bak.1`, "utf8")).toBe(mutated);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("uninstall backup on delete preserves exact bytes including non-UTF8 comment bytes (Bug #3)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug3-bytes-"));
    const homeDir = join(root, "home");
    const tempDir = join(root, "temp");
    const workspaceRoot = join(root, "project");
    const cfgPath = join(workspaceRoot, ".opencode", "opencode.json");
    try {
      mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
      mkdirSync(tempDir, { recursive: true });
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(cfgPath, '{\n  "plugin": ["opencode-colony"]\n}\n', "utf8");

      const env = {
        homeDir,
        tempDir,
        workspaceRoot,
        pluginRoot: workspaceRoot,
        globalConfigDirs: [join(homeDir, ".config", "opencode")],
      };
      const plan = buildUninstallPlan(env);

      const mutated = Buffer.concat([
        Buffer.from('{\n  // bad byte: ', "utf8"),
        Buffer.from([0xff]),
        Buffer.from('\n  "plugin": ["opencode-colony"]\n}\n', "utf8"),
      ]);
      writeFileSync(cfgPath, mutated);

      const result = await executeUninstallPlan(plan, { pluginRegistration: true }, { env });
      expect(result.ok).toBe(true);
      expect(existsSync(cfgPath)).toBe(false);
      expect(readFileSync(`${cfgPath}.bak`).equals(mutated)).toBe(true);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("uninstall backs up conservatively before deleting when the plan has no content fingerprint (Bug #3)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug3-nohash-"));
    const homeDir = join(root, "home");
    const tempDir = join(root, "temp");
    const workspaceRoot = join(root, "project");
    const cfgPath = join(workspaceRoot, ".opencode", "opencode.json");
    try {
      mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
      mkdirSync(tempDir, { recursive: true });
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(
        cfgPath,
        '{\n  "$schema": "https://opencode.ai/config.json",\n  "plugin": ["opencode-colony"]\n}\n',
        "utf8",
      );

      const env = {
        homeDir,
        tempDir,
        workspaceRoot,
        pluginRoot: workspaceRoot,
        globalConfigDirs: [join(homeDir, ".config", "opencode")],
      };
      const plan = buildUninstallPlan(env);
      const reg = plan.categories.find((c) => c.id === "pluginRegistration")!;
      // Simulate a legacy/forged plan built before content fingerprints existed.
      delete reg.items[0].contentHash;

      const mutated =
        '{\n  "$schema": "https://example.com/new-schema.json",\n  "plugin": ["opencode-colony"]\n}\n';
      writeFileSync(cfgPath, mutated, "utf8");

      const result = await executeUninstallPlan(plan, { pluginRegistration: true }, { env });
      expect(result.ok).toBe(true);
      expect(existsSync(cfgPath)).toBe(false);
      expect(readFileSync(`${cfgPath}.bak`, "utf8")).toBe(mutated);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("uninstall edit-path backup preserves exact bytes including non-UTF8 comment bytes (Bug #3)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug3-editbytes-"));
    const homeDir = join(root, "home");
    const tempDir = join(root, "temp");
    const workspaceRoot = join(root, "project");
    const cfgPath = join(workspaceRoot, ".opencode", "opencode.json");
    try {
      mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
      mkdirSync(tempDir, { recursive: true });
      mkdirSync(dirname(cfgPath), { recursive: true });
      const original = Buffer.concat([
        Buffer.from('{\n  // bad byte: ', "utf8"),
        Buffer.from([0xff]),
        Buffer.from('\n  "plugin": ["opencode-colony", "opencode-linear"]\n}\n', "utf8"),
      ]);
      writeFileSync(cfgPath, original);

      const env = {
        homeDir,
        tempDir,
        workspaceRoot,
        pluginRoot: workspaceRoot,
        globalConfigDirs: [join(homeDir, ".config", "opencode")],
      };
      const plan = buildUninstallPlan(env);
      const reg = plan.categories.find((c) => c.id === "pluginRegistration")!;
      expect(reg.items[0].kind).toBe("edit-config");

      const result = await executeUninstallPlan(plan, { pluginRegistration: true }, { env });
      expect(result.ok).toBe(true);
      expect(result.edited).toEqual([cfgPath]);
      expect(JSON.parse(readFileSync(cfgPath, "utf8")).plugin).toEqual(["opencode-linear"]);
      expect(readFileSync(`${cfgPath}.bak`).equals(original)).toBe(true);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("uninstall creates exactly one backup for a commented edit-config (no duplicate .bak/.bak.1) (Bug #3)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug3-onebak-"));
    const homeDir = join(root, "home");
    const tempDir = join(root, "temp");
    const workspaceRoot = join(root, "project");
    const cfgPath = join(workspaceRoot, ".opencode", "opencode.json");
    try {
      mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
      mkdirSync(tempDir, { recursive: true });
      mkdirSync(dirname(cfgPath), { recursive: true });
      const original = '{\n  // user comment\n  "plugin": ["opencode-colony", "opencode-linear"]\n}\n';
      writeFileSync(cfgPath, original, "utf8");

      const env = {
        homeDir,
        tempDir,
        workspaceRoot,
        pluginRoot: workspaceRoot,
        globalConfigDirs: [join(homeDir, ".config", "opencode")],
      };
      const plan = buildUninstallPlan(env);
      const result = await executeUninstallPlan(plan, { pluginRegistration: true }, { env });
      expect(result.ok).toBe(true);
      expect(result.edited).toEqual([cfgPath]);
      expect(readFileSync(`${cfgPath}.bak`, "utf8")).toBe(original);
      expect(existsSync(`${cfgPath}.bak.1`)).toBe(false);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("uninstall delete-path verification catches an open-fd save during staged read (Bug #3)", async () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug3-openfd-"));
    const homeDir = join(root, "home");
    const tempDir = join(root, "temp");
    const workspaceRoot = join(root, "project");
    const cfgPath = join(workspaceRoot, ".opencode", "opencode.json");
    let writer: ReturnType<typeof spawn> | undefined;
    try {
      mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
      mkdirSync(tempDir, { recursive: true });
      mkdirSync(dirname(cfgPath), { recursive: true });
      const padding = "x".repeat(32 * 1024 * 1024);
      writeFileSync(cfgPath, `{\n  //${padding}\n  "plugin": ["opencode-colony"]\n}\n`, "utf8");

      const env = {
        homeDir,
        tempDir,
        workspaceRoot,
        pluginRoot: workspaceRoot,
        globalConfigDirs: [join(homeDir, ".config", "opencode")],
      };
      const plan = buildUninstallPlan(env);
      const reg = plan.categories.find((c) => c.id === "pluginRegistration")!;
      expect(reg.items[0].kind).toBe("delete-file");

      const savedContent =
        JSON.stringify(
          { plugin: ["opencode-colony", "opencode-linear"], model: "anthropic/claude-sonnet-4-5" },
          null,
          2,
        ) + "\n";
      const savedPath = join(root, "saved.json");
      writeFileSync(savedPath, savedContent, "utf8");
      const readyPath = join(root, "writer-ready.txt");
      const markerPath = join(root, "writer-marker.txt");
      const writerPath = join(root, "writer.ts");
      // Separate process holds an O_RDWR descriptor on the config from before
      // execution, then writes through that descriptor as soon as the live
      // file is captured by the staging rename. Only a read-before-stat
      // verification (and preservation of the captured inode) can save it.
      writeFileSync(
        writerPath,
        [
          'import { closeSync, openSync, readFileSync, readdirSync, writeFileSync, writeSync, ftruncateSync } from "node:fs";',
          "import { basename, dirname } from 'node:path';",
          "const cfg = process.env.WRITE_CFG!;",
          "const ready = process.env.WRITE_READY!;",
          "const savedPath = process.env.WRITE_SAVED!;",
          "const marker = process.env.WRITE_MARKER!;",
          "const dir = dirname(cfg);",
          "const base = basename(cfg);",
          "const fd = openSync(cfg, 'r+');",
          "writeFileSync(ready, 'ready');",
          "const deadline = Date.now() + 25000;",
          "let staged = false;",
          "while (Date.now() < deadline && !staged) {",
          "  try { staged = readdirSync(dir).some((n) => n.startsWith(base + '.uninstall-staging-')); } catch { break; }",
          "}",
          "if (!staged) process.exit(1);",
          "const data = Buffer.from(readFileSync(savedPath, 'utf8'), 'utf8');",
          "ftruncateSync(fd, 0);",
          "writeSync(fd, data, 0, data.length, 0);",
          "closeSync(fd);",
          "writeFileSync(marker, 'open-fd-save-done');",
          "process.exit(0);",
          "",
        ].join("\n"),
        "utf8",
      );
      writer = spawn(process.execPath, [writerPath], {
        env: {
          ...process.env,
          WRITE_CFG: cfgPath,
          WRITE_READY: readyPath,
          WRITE_SAVED: savedPath,
          WRITE_MARKER: markerPath,
        },
        stdio: "ignore",
      });
      const writerDone = new Promise<number>((resolve) => {
        writer!.on("exit", (code) => resolve(code ?? -1));
      });
      const readyDeadline = Date.now() + 5000;
      while (!existsSync(readyPath) && Date.now() < readyDeadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(existsSync(readyPath)).toBe(true);

      const result = await executeUninstallPlan(plan, { pluginRegistration: true }, { env });
      const writerCode = await Promise.race([
        writerDone,
        new Promise<number>((resolve) => setTimeout(() => resolve(-2), 15000)),
      ]);
      if (writerCode === -2) writer.kill();
      expect(writerCode).toBe(0);
      expect(readFileSync(markerPath, "utf8")).toBe("open-fd-save-done");
      // The open-fd save must survive (and the interference be reported).
      expect(existsSync(cfgPath)).toBe(true);
      expect(readFileSync(cfgPath, "utf8")).toBe(savedContent);
      expect(result.ok).toBe(false);
      expect(result.errors.join(" ")).toContain("changed during uninstall");
    } finally {
      try {
        writer?.kill();
      } catch {}
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("uninstall publish-time EEXIST with exhausted backup slots reports honestly (Bug #3)", async () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug3-eexist-"));
    const homeDir = join(root, "home");
    const tempDir = join(root, "temp");
    const workspaceRoot = join(root, "project");
    const cfgPath = join(workspaceRoot, ".opencode", "opencode.json");
    let watcher: ReturnType<typeof spawn> | undefined;
    try {
      mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
      mkdirSync(tempDir, { recursive: true });
      mkdirSync(dirname(cfgPath), { recursive: true });
      const padding = "x".repeat(16 * 1024 * 1024);
      const original = `{\n  //${padding}\n  "plugin": ["opencode-colony", "opencode-linear"]\n}\n`;
      writeFileSync(cfgPath, original, "utf8");
      // Occupy .bak through .bak.98 (99 slots): retention takes .bak.99,
      // then preserving the edited bytes exhausts all 100 slots.
      for (let i = 0; i < 99; i++) {
        writeFileSync(i === 0 ? `${cfgPath}.bak` : `${cfgPath}.bak.${i}`, `SLOT-${i}\n`, "utf8");
      }

      const env = {
        homeDir,
        tempDir,
        workspaceRoot,
        pluginRoot: workspaceRoot,
        globalConfigDirs: [join(homeDir, ".config", "opencode")],
      };
      const plan = buildUninstallPlan(env);
      const reg = plan.categories.find((c) => c.id === "pluginRegistration")!;
      expect(reg.items[0].kind).toBe("edit-config");

      const readyPath = join(root, "watcher-ready.txt");
      const replacement = "CONCURRENT-REPLACEMENT\n";
      const watcherPath = join(root, "watcher.ts");
      // Reoccupy the live path as soon as the config is captured by staging,
      // so the publish link fails with EEXIST.
      writeFileSync(
        watcherPath,
        [
          'import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";',
          "import { basename, dirname } from 'node:path';",
          "const cfg = process.env.WATCH_CFG!;",
          "const ready = process.env.WATCH_READY!;",
          "const dir = dirname(cfg);",
          "const base = basename(cfg);",
          "writeFileSync(ready, 'ready');",
          "const deadline = Date.now() + 25000;",
          "let staged = false;",
          "while (Date.now() < deadline && !staged) {",
          "  try { staged = readdirSync(dir).some((n) => n.startsWith(base + '.uninstall-staging-')); } catch { break; }",
          "}",
          "if (!staged) process.exit(1);",
          "const tmp = cfg + '.watcher-tmp';",
          "writeFileSync(tmp, process.env.WATCH_REPLACEMENT!);",
          "renameSync(tmp, cfg);",
          "process.exit(0);",
          "",
        ].join("\n"),
        "utf8",
      );
      watcher = spawn(process.execPath, [watcherPath], {
        env: { ...process.env, WATCH_CFG: cfgPath, WATCH_READY: readyPath, WATCH_REPLACEMENT: replacement },
        stdio: "ignore",
      });
      const watcherDone = new Promise<number>((resolve) => {
        watcher!.on("exit", (code) => resolve(code ?? -1));
      });
      const readyDeadline = Date.now() + 5000;
      while (!existsSync(readyPath) && Date.now() < readyDeadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(existsSync(readyPath)).toBe(true);

      const result = await executeUninstallPlan(plan, { pluginRegistration: true }, { env });
      const watcherCode = await Promise.race([
        watcherDone,
        new Promise<number>((resolve) => setTimeout(() => resolve(-2), 15000)),
      ]);
      if (watcherCode === -2) watcher.kill();
      expect(watcherCode).toBe(0);

      // Live replacement untouched; original retained in .bak.99; edited
      // bytes preserved in the reported temp file. Error message must not
      // claim the (now removed) staging file still exists.
      expect(readFileSync(cfgPath, "utf8")).toBe(replacement);
      expect(existsSync(`${cfgPath}.bak.99`)).toBe(true);
      expect(readFileSync(`${cfgPath}.bak.99`, "utf8")).toBe(original);
      expect(result.ok).toBe(false);
      const errorText = result.errors.join(" ");
      expect(errorText).toContain("edited bytes preserved at");
      expect(errorText).not.toContain("captured file preserved at");
      const tmpPath = errorText.match(/edited bytes preserved at ([^\s)]+)/)?.[1];
      expect(tmpPath).toBeTruthy();
      expect(existsSync(tmpPath!)).toBe(true);
      expect(JSON.parse(readFileSync(tmpPath!, "utf8")).plugin).toEqual(["opencode-linear"]);
    } finally {
      try {
        watcher?.kill();
      } catch {}
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("uninstall preserves an atomic save landing after the final read opens the config (Bug #3)", async () => {
    // The watcher synchronizes via Linux /proc/<pid>/fd; skip elsewhere
    // (Windows CI cannot enumerate it). The staged-guard behavior itself is
    // covered portably by the other Bug #3 tests.
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-bug3-atomic-"));
    const homeDir = join(root, "home");
    const tempDir = join(root, "temp");
    const workspaceRoot = join(root, "project");
    const cfgPath = join(workspaceRoot, ".opencode", "opencode.json");
    let watcher: ReturnType<typeof spawn> | undefined;
    try {
      mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
      mkdirSync(tempDir, { recursive: true });
      mkdirSync(dirname(cfgPath), { recursive: true });
      // Large comment widens the final-read window so the separate watcher
      // process can rename-replace the config while it is being read.
      const padding = "x".repeat(32 * 1024 * 1024);
      writeFileSync(cfgPath, `{\n  //${padding}\n  "plugin": ["opencode-colony"]\n}\n`, "utf8");

      const env = {
        homeDir,
        tempDir,
        workspaceRoot,
        pluginRoot: workspaceRoot,
        globalConfigDirs: [join(homeDir, ".config", "opencode")],
      };
      const plan = buildUninstallPlan(env);
      const reg = plan.categories.find((c) => c.id === "pluginRegistration")!;
      expect(reg.items[0].kind).toBe("delete-file");

      // Post-preview change so execution has a config whose plan hash differs.
      writeFileSync(cfgPath, `{\n  //changed${padding}\n  "plugin": ["opencode-colony"]\n}\n`, "utf8");

      const savedContent =
        JSON.stringify(
          { plugin: ["opencode-colony", "opencode-linear"], model: "anthropic/claude-sonnet-4-5" },
          null,
          2,
        ) + "\n";
      const savedPath = join(root, "saved.json");
      writeFileSync(savedPath, savedContent, "utf8");
      const watcherPath = join(root, "watcher.ts");
      const markerPath = join(root, "watcher-marker.txt");
      const readyPath = join(root, "watcher-ready.txt");
      const canonicalCfg = realpathSync(cfgPath);
      // Barrier: the watcher signals readiness, then counts parent-process
      // open episodes of the config via /proc/<ppid>/fd. Execution opens the
      // config three times for this delete path: initial read, stability
      // re-read, then the final guard fd. On the 3rd episode (final guard)
      // it records a marker and rename-replaces the config while the final
      // read is in flight, so only the identity guard can catch it.
      writeFileSync(
        watcherPath,
        [
          'import { readFileSync, readdirSync, readlinkSync, renameSync, writeFileSync } from "node:fs";',
          "const cfg = process.env.WATCH_CFG!;",
          "const ready = process.env.WATCH_READY!;",
          "const savedPath = process.env.WATCH_SAVED!;",
          "const marker = process.env.WATCH_MARKER!;",
          "const fdDir = `/proc/${process.ppid}/fd`;",
          "writeFileSync(ready, 'ready');",
          "const deadline = Date.now() + 25000;",
          "let episodes = 0;",
          "let seen = false;",
          "while (Date.now() < deadline && episodes < 3) {",
          "  let found = false;",
          "  try {",
          "    for (const name of readdirSync(fdDir)) {",
          "      try { if (readlinkSync(`${fdDir}/${name}`) === cfg) { found = true; break; } } catch {}",
          "    }",
          "  } catch { break; }",
          "  if (found && !seen) {",
          "    episodes++;",
          "    seen = true;",
          "    if (episodes === 3) break;",
          "  }",
          "  if (!found) seen = false;",
          "}",
          "if (episodes < 3) process.exit(1);",
          "writeFileSync(marker, 'final-open-observed');",
          "const tmp = cfg + '.watcher-tmp';",
          "writeFileSync(tmp, readFileSync(savedPath));",
          "renameSync(tmp, cfg);",
          "process.exit(0);",
          "",
        ].join("\n"),
        "utf8",
      );
      watcher = spawn(process.execPath, [watcherPath], {
        env: {
          ...process.env,
          WATCH_CFG: canonicalCfg,
          WATCH_READY: readyPath,
          WATCH_SAVED: savedPath,
          WATCH_MARKER: markerPath,
        },
        stdio: "ignore",
      });
      const watcherDone = new Promise<number>((resolve) => {
        watcher!.on("exit", (code) => resolve(code ?? -1));
      });
      // Wait for the watcher to be ready before starting execution.
      const readyDeadline = Date.now() + 5000;
      while (!existsSync(readyPath) && Date.now() < readyDeadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(existsSync(readyPath)).toBe(true);

      const result = await executeUninstallPlan(plan, { pluginRegistration: true }, { env });
      const watcherCode = await Promise.race([
        watcherDone,
        new Promise<number>((resolve) => setTimeout(() => resolve(-2), 15000)),
      ]);
      if (watcherCode === -2) watcher.kill();
      expect(watcherCode).toBe(0);
      // The replacement demonstrably landed after the final guard opened
      // the config (watcher marker), not before that open.
      expect(readFileSync(markerPath, "utf8")).toBe("final-open-observed");

      // The intervening atomic save must survive and the interference must
      // be reported, never silently discarded with ok:true.
      expect(existsSync(cfgPath)).toBe(true);
      expect(readFileSync(cfgPath, "utf8")).toBe(savedContent);
      expect(result.ok).toBe(false);
      expect(result.errors.join(" ")).toContain("changed during uninstall");
      expect(result.removed).not.toContain(cfgPath);
    } finally {
      try {
        watcher?.kill();
      } catch {}
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("registerColonyInGlobalConfig updates stale opencode-colony path, preserves options, deduplicates, and is idempotent", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-install-migrate-"));
    try {
      const cfgPath = join(root, ".config", "opencode", "opencode.json");
      const oldPluginRoot = join(root, "old-dir", "opencode-colony");
      const newPluginRoot = join(root, "tools", "opencode-colony");
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(
        cfgPath,
        JSON.stringify(
          {
            plugins: [
              "@slkiser/opencode-quota",
              {
                package: oldPluginRoot,
                options: { stallTimeoutMs: 42000, boardServer: false },
              },
              "../old-dir/opencode-colony",
            ],
          },
          null,
          2,
        ),
        "utf8",
      );

      const migrated = registerColonyInGlobalConfig(cfgPath, newPluginRoot);
      expect(migrated.changed).toBe(true);

      const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(parsed.plugins).toEqual([
        "@slkiser/opencode-quota",
        {
          package: newPluginRoot,
          options: { stallTimeoutMs: 42000, boardServer: false },
        },
      ]);

      const again = registerColonyInGlobalConfig(cfgPath, newPluginRoot);
      expect(again.changed).toBe(false);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {}
    }
  });

  test("flattened root repo detects and removes package '../' and legacy '..' in .opencode/opencode.jsonc", async () => {
    for (const pkgSpec of ["../", ".."] as const) {
      const root = mkdtempSync(join(tmpdir(), "colony-uninstall-flat-"));
      const homeDir = join(root, "home");
      const tempDir = join(root, "temp");
      const workspaceRoot = join(root, "repo");
      const pluginRoot = workspaceRoot;

      mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
      mkdirSync(tempDir, { recursive: true });
      mkdirSync(join(workspaceRoot, ".opencode"), { recursive: true });

      try {
        const projCfgPath = join(workspaceRoot, ".opencode", "opencode.jsonc");
        writeFileSync(
          projCfgPath,
          `{\n  "$schema": "https://opencode.ai/config.json",\n  "plugins": [{ "package": "${pkgSpec}", "options": { "boardServer": true } }]\n}\n`,
          "utf8",
        );

        const env = {
          homeDir,
          tempDir,
          workspaceRoot,
          pluginRoot,
          globalConfigDirs: [join(homeDir, ".config", "opencode")],
        };

        const plan = buildUninstallPlan(env);
        const regCat = plan.categories.find((c) => c.id === "pluginRegistration")!;
        expect(regCat.items).toHaveLength(1);
        expect(regCat.items[0].path).toBe(projCfgPath);
        expect(regCat.items[0].kind).toBe("delete-file");

        const result = await executeUninstallPlan(
          plan,
          {
            pluginRegistration: true,
            gitWorktreesAndBranches: false,
            runtimeData: false,
            buildArtifacts: false,
            tempFiles: false,
          },
          { env },
        );
        expect(result.ok).toBe(true);
        expect(existsSync(projCfgPath)).toBe(false);
        expect(existsSync(join(workspaceRoot, ".opencode"))).toBe(false);

        const postChecks = await verifyUninstall(
          plan,
          {
            pluginRegistration: true,
            gitWorktreesAndBranches: false,
            runtimeData: false,
            buildArtifacts: false,
            tempFiles: false,
          },
          env,
        );
        expect(postChecks.every((c) => c.passed)).toBe(true);
      } finally {
        try {
          rmSync(root, { recursive: true, force: true });
        } catch {}
      }
    }
  });

  test("verifyUninstall board_server_dead: live-any-status fails without leaking token, omitted without runtimeData, passes once stopped", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-uninstall-board-dead-"));
    const homeDir = join(root, "home");
    const tempDir = join(root, "temp");
    const workspaceRoot = join(root, "workspace");
    const pluginRoot = join(workspaceRoot, "tools", "opencode-colony");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(pluginRoot, { recursive: true });

    // Mimic the real board server: unauthenticated 200 on /preload.js,
    // 401 (missing bearer) on /api/colony.
    const server = createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname === "/preload.js") {
        res.writeHead(200, { "Content-Type": "application/javascript" });
        res.end("// preload\n");
      } else if (pathname === "/api/colony") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
      } else {
        res.writeHead(404);
        res.end("not found");
      }
    });
    const closeServer = async () => {
      if (!server.listening) return;
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
        server.closeAllConnections?.();
      });
    };

    try {
      await new Promise<void>((resolvePromise, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolvePromise());
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected ephemeral TCP address");
      const origin = `http://127.0.0.1:${address.port}`;
      const boardUrl = `${origin}/?token=super-secret-token`;
      const env = {
        homeDir,
        tempDir,
        workspaceRoot,
        pluginRoot,
        globalConfigDirs: [] as string[],
        boardUrl,
      };
      const plan = buildUninstallPlan(env);

      // Still running (401 on /api/colony, 200 on /preload.js) + token in
      // boardUrl + runtimeData selected: must FAIL, detail carries only the
      // origin and never the token.
      const liveChecks = await verifyUninstall(plan, { runtimeData: true }, env);
      const liveCheck = liveChecks.find((c) => c.id === "board_server_dead");
      expect(liveCheck?.passed).toBe(false);
      expect(liveCheck?.detail).toContain(origin);
      expect(liveCheck?.detail).not.toContain("super-secret-token");

      // Board server is only stopped as part of runtimeData removal, so
      // without that selection the check must be omitted entirely.
      const omittedChecks = await verifyUninstall(plan, { runtimeData: false }, env);
      expect(omittedChecks.find((c) => c.id === "board_server_dead")).toBeUndefined();

      // Malformed boardUrl must not crash verifyUninstall or leak a token.
      const malformedChecks = await verifyUninstall(
        plan,
        { runtimeData: true },
        { ...env, boardUrl: "not a url?token=super-secret-token" },
      );
      const malformedCheck = malformedChecks.find((c) => c.id === "board_server_dead");
      expect(malformedCheck?.passed).toBe(true);
      expect(malformedCheck?.detail).not.toContain("super-secret-token");

      // Once the server is closed, the check passes.
      await closeServer();
      const deadChecks = await verifyUninstall(plan, { runtimeData: true }, env);
      const deadCheck = deadChecks.find((c) => c.id === "board_server_dead");
      expect(deadCheck?.passed).toBe(true);
    } finally {
      await closeServer();
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {}
    }
  });

  test("backs up commented .jsonc config files before rewriting in install and uninstall (bug #25)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-jsonc-backup-"));
    const homeDir = join(root, "home");
    const globalCfgDir = join(homeDir, ".config", "opencode");
    const workspaceRoot = join(root, "workspace");
    const pluginRoot = join(workspaceRoot, "tools", "opencode-colony");
    mkdirSync(globalCfgDir, { recursive: true });
    mkdirSync(pluginRoot, { recursive: true });

    try {
      const jsoncPath = join(globalCfgDir, "opencode.jsonc");
      const originalJsonc = `{
  "$schema": "https://opencode.ai/config.json", // keep my comment!
  /* block comment */
  "plugins": ["@slkiser/opencode-quota"]
}
`;
      writeFileSync(jsoncPath, originalJsonc, "utf8");

      // Plain JSON with URL must not be treated as commented
      expect(hasJsonComments('{"$schema":"https://opencode.ai/config.json"}')).toBe(false);
      expect(hasJsonComments(originalJsonc)).toBe(true);

      // Install rewrites opencode.jsonc and saves .bak first
      const reg = registerColonyInGlobalConfig(jsoncPath, pluginRoot);
      expect(reg.changed).toBe(true);
      expect(existsSync(`${jsoncPath}.bak`)).toBe(true);
      expect(readFileSync(`${jsoncPath}.bak`, "utf8")).toBe(originalJsonc);

      // Uninstall rewrites a commented opencode.json (no .jsonc extension) and saves .bak
      const commentedJsonPath = join(globalCfgDir, "opencode.json");
      const originalJson = `{
  // user note before uninstall
  "plugins": ["@slkiser/opencode-quota", { "package": ${JSON.stringify(pluginRoot)} }]
}
`;
      writeFileSync(commentedJsonPath, originalJson, "utf8");

      const env = {
        homeDir,
        tempDir: root,
        workspaceRoot,
        pluginRoot,
        globalConfigDirs: [globalCfgDir],
      };
      const plan = buildUninstallPlan(env);
      const res = await executeUninstallPlan(plan, { pluginRegistration: true }, { env });
      expect(res.ok).toBe(true);
      expect(existsSync(`${commentedJsonPath}.bak`)).toBe(true);
      expect(readFileSync(`${commentedJsonPath}.bak`, "utf8")).toBe(originalJson);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("prunes stale git worktrees across all repos recorded in repo-root.txt on global uninstall (bug #25)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-multi-repo-prune-"));
    const homeDir = join(root, "home");
    const runtimeDataDir = join(homeDir, ".opencode-colony");
    const currentRepo = join(root, "repo-a");
    const otherRepo = join(root, "repo-b");

    const initRepo = (dir: string) => {
      mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", dir], { stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir, stdio: "ignore" });
      writeFileSync(join(dir, "README.md"), "# test\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
    };

    try {
      initRepo(currentRepo);
      initRepo(otherRepo);

      const otherHashDir = join(runtimeDataDir, "otherhash1234");
      const otherWorktree = join(otherHashDir, "worktrees", "sw_other", "alpha");
      mkdirSync(dirname(otherWorktree), { recursive: true });
      writeFileSync(join(otherHashDir, "repo-root.txt"), `${otherRepo}\n`, "utf8");
      execFileSync("git", ["worktree", "add", "-b", "colony/sw_other/alpha", otherWorktree], {
        cwd: otherRepo,
        stdio: "ignore",
      });

      const env = {
        homeDir,
        tempDir: root,
        workspaceRoot: currentRepo,
        pluginRoot: currentRepo,
        globalConfigDirs: [] as string[],
      };
      const plan = buildUninstallPlan(env);
      const res = await executeUninstallPlan(plan, { runtimeData: true }, { env });
      expect(res.ok).toBe(true);
      expect(existsSync(runtimeDataDir)).toBe(false);

      // otherRepo's stale worktree entry must have been pruned automatically
      const listOut = execFileSync("git", ["worktree", "list", "--porcelain"], {
        cwd: otherRepo,
        encoding: "utf8",
      });
      expect(listOut).not.toContain("sw_other");
      expect(listOut).not.toContain("prunable");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("formatLockedFolderHint uses platform-appropriate command (bug #25)", () => {
    const winHint = formatLockedFolderHint("C:\\Users\\test\\node_modules", "win32");
    expect(winHint).toContain('Remove-Item -Recurse -Force "C:\\Users\\test\\node_modules"');

    const linuxHint = formatLockedFolderHint("/home/test/node_modules", "linux");
    expect(linuxHint).toContain('rm -rf "/home/test/node_modules"');
    expect(linuxHint).not.toContain("Remove-Item");

    const macHint = formatLockedFolderHint("/Users/test/node_modules", "darwin");
    expect(macHint).toContain('rm -rf "/Users/test/node_modules"');
    expect(macHint).not.toContain("Remove-Item");
  });
});
