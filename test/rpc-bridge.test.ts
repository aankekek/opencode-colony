import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PendingKillCleanupEntry } from "../src/types.js";
import { openSqliteDatabase, ColonyBoardDB } from "../src/storage/db.js";
import { COORDINATOR_PROTOCOL } from "../src/core/prompts.js";
import { COLONY_RPC_DEF } from "../src/bridge/rpc.js";
import { createRpcHandlers } from "../src/bridge/rpc-handlers.js";
import { colonyRuntimePlugin } from "../src/runtime/plugin.js";

type RpcHandler = (args?: Record<string, unknown>) => Promise<unknown>;
type RegisteredTool = { name: string; execute: (args: Record<string, unknown>, ctx: unknown) => Promise<string> };

function parseToolResult(value: unknown): Record<string, any> {
  return JSON.parse((value as { content: string }).content);
}

async function createBridgeHarness(tempDir: string, pluginOptions: Record<string, unknown> = {}) {
  let registeredHandlers: Record<string, RpcHandler> = {};
  const emittedEvents: Array<{ event: string; payload: unknown }> = [];
  const registeredTools = new Map<string, RegisteredTool>();
  let disposed = false;
  const sessionUpdates: Array<Record<string, unknown>> = [];

  let sessionCounter = 0;
  const mockCtx = {
    options: {
      dbPath: join(tempDir, "board.db"),
      boardPort: 0,
      ...pluginOptions,
    },
    location: { directory: tempDir },
    directory: tempDir,
    worktree: tempDir,
    rpc: {
      register: async (_def: unknown, handlers: Record<string, RpcHandler>) => {
        registeredHandlers = handlers;
        return {
          events: {
            emit: (event: string, payload: unknown) => {
              emittedEvents.push({ event, payload });
            },
          },
          dispose: () => {
            disposed = true;
          },
        };
      },
    },
    tool: {
      transform: async (cb: (tools: { add: (t: RegisteredTool) => void }) => void) => {
        cb({
          add: (t) => {
            registeredTools.set(t.name as string, t);
          },
        });
      },
      hook: async () => () => {},
    },
    command: {
      transform: async () => {},
    },
    permission: {
      hook: async () => () => {},
    },
    session: {
      create: async () => {
        const id = `worker-sess-${++sessionCounter}`;
        return { id, data: { id } };
      },
      prompt: async () => ({}),
      interrupt: async () => ({}),
      update: async (input: Record<string, unknown>) => {
        sessionUpdates.push(input);
        return {};
      },
      hook: async () => () => {},
    },
    event: {
      subscribe: () => () => {},
    },
    model: {
      list: async () => ({ data: [] }),
      default: async () => ({ data: undefined }),
    },
  };

  const hooks = await (colonyRuntimePlugin as unknown as {
    setup: (ctx: unknown) => Promise<unknown>;
  }).setup(mockCtx);
  const cleanup = typeof hooks === "function" ? (hooks as () => Promise<void>) : undefined;

  return { registeredHandlers, registeredTools, emittedEvents, hooks, cleanup, sessionUpdates, isDisposed: () => disposed };
}

type BridgeHarness = Awaited<ReturnType<typeof createBridgeHarness>>;

async function withBridgeHarness(
  fn: (harness: BridgeHarness, tempDir: string) => Promise<void>,
  pluginOptions: Record<string, unknown> = {},
) {
  const tempDir = mkdtempSync(join(tmpdir(), "colony-rpc-bridge-"));
  const prevUserProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  process.env.USERPROFILE = tempDir;
  process.env.HOME = tempDir;
  try {
    const harness = await createBridgeHarness(tempDir, pluginOptions);
    try {
      await fn(harness, tempDir);
    } finally {
      if (typeof harness.cleanup === "function") {
        await harness.cleanup();
      }
    }
  } finally {
    process.env.USERPROFILE = prevUserProfile;
    process.env.HOME = prevHome;
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore Windows SQLite file lock on temp dir cleanup
    }
  }
}

async function createDirectRoleConfigHandlers(
  tempDir: string,
  opts: {
    catalog: any[];
    defaultModel?: { providerID: string; modelID: string };
    roleModels?: Record<string, string>;
  },
) {
  const db = new ColonyBoardDB(await openSqliteDatabase(":memory:"), tempDir);
  const persisted = { calls: 0 };
  const roleModels: Record<string, string> = { ...(opts.roleModels ?? {}) };
  const handlers = createRpcHandlers({
    db,
    isDbClosed: () => false,
    ctx: {
      model: {
        list: async () => opts.catalog,
        default: async () => opts.defaultModel,
      },
      session: { switchModel: async () => {} },
    } as any,
    getBoardUrl: () => "http://127.0.0.1:0",
    getBoardToken: () => "tok",
    canonicalWorkspaceRoot: tempDir,
    roleModels: roleModels as any,
    persistRoleModels: () => {
      persisted.calls++;
    },
    getAutoSpawnVerifier: () => true,
    setAutoSpawnVerifier: () => {},
    emitColonyChanged: () => {},
    resolveWaiterAborted: () => {},
    waitForQuiesce: async () => true,
    pendingKillCleanup: new Map(),
    switchMemberModelInPlace: async () => ({
      name: "w1",
      model: "opencode-go/muse-ember-1.1",
      preserved_history: true,
      rerun: false,
    }),
    beforeUninstallRuntimeDataDelete: async () => {},
  });
  return { db, handlers, persisted, roleModels };
}

/** Direct RPC handlers over a real on-disk DB, with the repo root kept separate from the DB/data dir so workspace cleanup under test cannot delete the database. */
async function createDirectCompleteHandlers(
  tempDir: string,
  repoDir: string,
  pendingKillCleanup: Map<string, PendingKillCleanupEntry>,
) {
  const db = new ColonyBoardDB(await openSqliteDatabase(join(tempDir, "board.db")), tempDir);
  const handlers = createRpcHandlers({
    ctx: {
      session: {
        interrupt: async () => {},
        update: async () => {},
      },
    } as any,
    db,
    isDbClosed: () => false,
    getBoardUrl: () => "",
    getBoardToken: () => "",
    canonicalWorkspaceRoot: repoDir,
    roleModels: {},
    persistRoleModels: () => {},
    getAutoSpawnVerifier: () => true,
    setAutoSpawnVerifier: () => {},
    emitColonyChanged: () => {},
    resolveWaiterAborted: () => {},
    waitForQuiesce: async () => true,
    pendingKillCleanup,
    switchMemberModelInPlace: async () => {
      throw new Error("unused");
    },
    beforeUninstallRuntimeDataDelete: async () => {},
  });
  return { db, handlers };
}

function initCommittedGitRepo(repoDir: string): void {
  execFileSync("git", ["init", repoDir], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@local"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "core.autocrlf", "false"], { stdio: "ignore" });
  writeFileSync(join(repoDir, "README.md"), "# Test\n");
  execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
}

const wizardCatalogFixture = [
  {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
    enabled: true,
    status: "active",
    variants: [{ id: "low" }, { id: "high" }, { id: "max" }],
  },
  {
    providerID: "opencode-go",
    id: "muse-ember-1.1",
    enabled: true,
    status: "active",
    variants: [{ id: "max" }],
  },
  {
    providerID: "opencode-go",
    id: "iceman-contributor-free",
    enabled: true,
    status: "active",
    variants: [],
  },
];

describe("COLONY_RPC_DEF and RPC bridge", () => {
  test("COLONY_RPC_DEF defines id, 12 methods, and changed event", () => {
    expect(COLONY_RPC_DEF.id).toBe("local.opencode-colony");
    expect(Object.keys(COLONY_RPC_DEF.methods)).toEqual([
      "getBoardInfo",
      "getColonySnapshot",
      "listColonies",
      "completeColony",
      "killMember",
      "getRoleConfig",
      "setRoleModel",
      "setAutoSpawnVerifier",
      "setAutoAllowShell",
      "setAutoSpawnMonitor",
      "previewUninstall",
      "executeUninstall",
    ]);
    expect(COLONY_RPC_DEF.events.changed).toBeDefined();
  });

  test("setAutoAllowShell and setAutoSpawnMonitor update runtime policy and surface in snapshot and role config", async () => {
    await withBridgeHarness(async ({ registeredHandlers, registeredTools, emittedEvents }) => {
      // Defaults when no colony exists yet: fresh workspace Turbo ON
      const emptySnap = (await registeredHandlers.getColonySnapshot({})) as {
        autoAllowShell?: boolean;
        autoSpawnMonitor?: boolean;
      };
      expect(emptySnap.autoAllowShell).toBe(true);
      expect(emptySnap.autoSpawnMonitor).toBe(false);

      const initialCfg = (await registeredHandlers.getRoleConfig({})) as {
        autoAllowShell?: boolean;
        autoSpawnMonitor?: boolean;
      };
      expect(initialCfg.autoAllowShell).toBe(true);
      expect(initialCfg.autoSpawnMonitor).toBe(false);

      // Initialize a colony so snapshot with active colony is also verified
      const colonyTool = registeredTools.get("colony")!;
      await colonyTool.execute({ action: "title", title: "Policy RPC Colony" }, { sessionID: "coord-sess-1" });

      // Enable autoAllowShell
      const shellOn = (await registeredHandlers.setAutoAllowShell({ enabled: true })) as {
        ok: boolean;
        autoAllowShell: boolean;
      };
      expect(shellOn).toEqual({ ok: true, autoAllowShell: true });
      expect(
        emittedEvents.some(
          (e) =>
            e.event === "changed" &&
            (e.payload as { reason?: string; handle?: string }).reason === "policy_changed" &&
            (e.payload as { reason?: string; handle?: string }).handle === "autoAllowShell",
        ),
      ).toBe(true);

      // Enable autoSpawnMonitor
      const monitorOn = (await registeredHandlers.setAutoSpawnMonitor({ enabled: true })) as {
        ok: boolean;
        autoSpawnMonitor: boolean;
      };
      expect(monitorOn).toEqual({ ok: true, autoSpawnMonitor: true });
      expect(
        emittedEvents.some(
          (e) =>
            e.event === "changed" &&
            (e.payload as { reason?: string; handle?: string }).reason === "policy_changed" &&
            (e.payload as { reason?: string; handle?: string }).handle === "autoSpawnMonitor",
        ),
      ).toBe(true);

      const activeSnap = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as {
        autoAllowShell?: boolean;
        autoSpawnMonitor?: boolean;
      };
      expect(activeSnap.autoAllowShell).toBe(true);
      expect(activeSnap.autoSpawnMonitor).toBe(true);

      const updatedCfg = (await registeredHandlers.getRoleConfig({ sessionId: "coord-sess-1" })) as {
        autoAllowShell?: boolean;
        autoSpawnMonitor?: boolean;
      };
      expect(updatedCfg.autoAllowShell).toBe(true);
      expect(updatedCfg.autoSpawnMonitor).toBe(true);

      // Disable both again and verify state reflects false
      expect(await registeredHandlers.setAutoAllowShell({ enabled: false })).toEqual({
        ok: true,
        autoAllowShell: false,
      });
      expect(await registeredHandlers.setAutoSpawnMonitor({ enabled: false })).toEqual({
        ok: true,
        autoSpawnMonitor: false,
      });

      const finalSnap = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as {
        autoAllowShell?: boolean;
        autoSpawnMonitor?: boolean;
      };
      expect(finalSnap.autoAllowShell).toBe(false);
      expect(finalSnap.autoSpawnMonitor).toBe(false);

      const finalCfg = (await registeredHandlers.getRoleConfig({ sessionId: "coord-sess-1" })) as {
        autoAllowShell?: boolean;
        autoSpawnMonitor?: boolean;
      };
      expect(finalCfg.autoAllowShell).toBe(false);
      expect(finalCfg.autoSpawnMonitor).toBe(false);

      // Reject non-boolean arguments
      await expect(registeredHandlers.setAutoAllowShell({ enabled: "true" })).rejects.toThrow(/boolean/);
      await expect(registeredHandlers.setAutoSpawnMonitor({ enabled: 1 })).rejects.toThrow(/boolean/);
    });
  });

  test("registers all 5 RPC handlers and emits changed events", async () => {
    await withBridgeHarness(async ({ registeredHandlers, registeredTools, emittedEvents }) => {
      // 1. Initially no active colony
      const initialInfo = (await registeredHandlers.getBoardInfo()) as { colonyId: string; activeCount: number };
      expect(initialInfo.colonyId).toBe("");
      expect(initialInfo.activeCount).toBe(0);

      const emptySnap = (await registeredHandlers.getColonySnapshot({})) as { colony: unknown; head: number };
      expect(emptySnap.colony).toBeNull();
      expect(emptySnap.head).toBe(0);

      // 2. Create a colony via colony tool (title) and post a message
      const colonyTool = registeredTools.get("colony")!;
      const postTool = registeredTools.get("post_message")!;
      expect(colonyTool).toBeDefined();
      expect(postTool).toBeDefined();

      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "RPC Test Colony" }, toolCtx);
      await postTool.execute({ text: "Hello board from coordinator" }, toolCtx);

      // Verify changed event emitted for board_post
      expect(emittedEvents.some((e) => e.event === "changed" && (e.payload as { reason: string }).reason === "board_post")).toBe(true);

      // 3. getBoardInfo
      const info = (await registeredHandlers.getBoardInfo()) as { colonyId: string; title: string; status: string; activeCount: number };
      expect(info.colonyId).not.toBe("");
      expect(info.title).toBe("RPC Test Colony");
      expect(info.status).toBe("running");
      expect(info.activeCount).toBe(1);

      // 4. getColonySnapshot by colonyId and by sessionId
      const snapById = (await registeredHandlers.getColonySnapshot({ colonyId: info.colonyId })) as {
        colony: { id: string; title: string } | null;
        head: number;
        members: Array<{ handle: string; role: string }>;
        board_posts: Array<{ seq: number; body: string }>;
      };
      expect(snapById.colony?.id).toBe(info.colonyId);
      expect(snapById.head).toBeGreaterThanOrEqual(1);
      expect(snapById.members.some((m) => m.handle === "coordinator")).toBe(true);
      expect(snapById.board_posts.some((p) => p.body === "Hello board from coordinator")).toBe(true);

      const snapBySession = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as {
        colony: { id: string } | null;
      };
      expect(snapBySession.colony?.id).toBe(info.colonyId);

      // 5. listColonies
      const listed = (await registeredHandlers.listColonies({ limit: 10 })) as {
        colonies: Array<{ id: string; title: string; member_count: number; post_count: number }>;
      };
      expect(listed.colonies.length).toBe(1);
      expect(listed.colonies[0].id).toBe(info.colonyId);
      expect(listed.colonies[0].member_count).toBe(1);
      expect(listed.colonies[0].post_count).toBeGreaterThanOrEqual(1);

      // 6. killMember (missing member returns ok: false)
      const killMissing = (await registeredHandlers.killMember({
        colonyId: info.colonyId,
        handle: "nonexistent",
        callerSessionId: "coord-sess-1",
      })) as { ok: boolean; error?: string };
      expect(killMissing.ok).toBe(false);
      expect(killMissing.error).toBeDefined();

      // 7. setAutoSpawnVerifier toggles runtime flag and reflects in getRoleConfig
      const initialCfg = (await registeredHandlers.getRoleConfig({})) as { autoSpawnVerifier?: boolean };
      expect(initialCfg.autoSpawnVerifier).toBe(true);
      const disabledRes = (await registeredHandlers.setAutoSpawnVerifier({ enabled: false })) as {
        ok: boolean;
        autoSpawnVerifier: boolean;
      };
      expect(disabledRes).toEqual({ ok: true, autoSpawnVerifier: false });
      const disabledCfg = (await registeredHandlers.getRoleConfig({})) as { autoSpawnVerifier?: boolean };
      expect(disabledCfg.autoSpawnVerifier).toBe(false);
      const reenabledRes = (await registeredHandlers.setAutoSpawnVerifier({ enabled: true })) as {
        ok: boolean;
        autoSpawnVerifier: boolean;
      };
      expect(reenabledRes).toEqual({ ok: true, autoSpawnVerifier: true });

      // 8. completeColony
      const completed = (await registeredHandlers.completeColony({
        colonyId: info.colonyId,
        callerSessionId: "coord-sess-1",
        summary: "All done",
      })) as { ok: boolean };
      expect(completed.ok).toBe(true);
      expect(
        emittedEvents.some(
          (e) =>
            e.event === "changed" &&
            (e.payload as { reason: string; summary?: string }).reason === "colony_completed" &&
            (e.payload as { summary?: string }).summary === "All done",
        ),
      ).toBe(true);
    });
  });

  test("destructive RPC methods require an authorized coordinator caller", async () => {
    await withBridgeHarness(async ({ registeredHandlers, registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "RPC authorization" }, toolCtx);
      const add = parseToolResult(
        await colonyTool.execute({ action: "add", name: "worker-a", brief: "work" }, toolCtx),
      );
      const workerSessionId = add.spawned[0].session_id as string;
      const before = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as {
        colony: { id: string; status: string };
        members: Array<{ handle: string; state: string }>;
      };
      const colonyId = before.colony.id;

      const missingCallerKill = (await registeredHandlers.killMember({
        colonyId,
        handle: "worker-a",
      })) as { ok: boolean; error?: string };
      expect(missingCallerKill.ok).toBe(false);
      expect(String(missingCallerKill.error)).toContain("callerSessionId");

      const workerKill = (await registeredHandlers.killMember({
        colonyId,
        handle: "worker-a",
        callerSessionId: workerSessionId,
      })) as { ok: boolean; error?: string };
      expect(workerKill.ok).toBe(false);

      const missingCallerComplete = (await registeredHandlers.completeColony({ colonyId })) as {
        ok: boolean;
        error?: string;
      };
      expect(missingCallerComplete.ok).toBe(false);
      expect(String(missingCallerComplete.error)).toContain("callerSessionId");

      const workerComplete = (await registeredHandlers.completeColony({
        colonyId,
        callerSessionId: workerSessionId,
      })) as { ok: boolean; error?: string };
      expect(workerComplete.ok).toBe(false);

      const afterDenied = (await registeredHandlers.getColonySnapshot({ colonyId })) as {
        colony: { status: string };
        members: Array<{ handle: string; state: string }>;
      };
      expect(afterDenied.colony.status).toBe("running");
      expect(afterDenied.members.find((m) => m.handle === "worker-a")?.state).toBe("working");

      const allowedKill = (await registeredHandlers.killMember({
        colonyId,
        handle: "worker-a",
        callerSessionId: "coord-sess-1",
      })) as { ok: boolean };
      expect(allowedKill.ok).toBe(true);

      const allowedComplete = (await registeredHandlers.completeColony({
        colonyId,
        callerSessionId: "coord-sess-1",
      })) as { ok: boolean };
      expect(allowedComplete.ok).toBe(true);
    });
  });

  test("uninstall RPC requires a fresh single-use confirmation nonce", async () => {
    await withBridgeHarness(async ({ registeredHandlers }) => {
      const preview = (await registeredHandlers.previewUninstall({})) as { confirmationNonce?: string };
      expect(typeof preview.confirmationNonce).toBe("string");
      expect(preview.confirmationNonce!.length).toBeGreaterThanOrEqual(32);

      const missing = (await registeredHandlers.executeUninstall({ categories: {} })) as {
        ok: boolean;
        errors: string[];
      };
      expect(missing.ok).toBe(false);
      expect(missing.errors.join(" ")).toContain("confirmationNonce");

      const wrong = (await registeredHandlers.executeUninstall({
        categories: {},
        confirmationNonce: "wrong",
      })) as { ok: boolean };
      expect(wrong.ok).toBe(false);

      const realNow = Date.now;
      let expired: { ok: boolean; errors: string[] };
      try {
        Date.now = () => realNow() + 6 * 60_000;
        expired = (await registeredHandlers.executeUninstall({
          categories: {},
          confirmationNonce: preview.confirmationNonce,
        })) as { ok: boolean; errors: string[] };
      } finally {
        Date.now = realNow;
      }
      expect(expired.ok).toBe(false);
      expect(expired.errors.join(" ")).toContain("expired");

      const freshPreview = (await registeredHandlers.previewUninstall({})) as { confirmationNonce: string };
      const accepted = (await registeredHandlers.executeUninstall({
        categories: {},
        confirmationNonce: freshPreview.confirmationNonce,
      })) as { ok: boolean };
      expect(accepted.ok).toBe(true);

      const reused = (await registeredHandlers.executeUninstall({
        categories: {},
        confirmationNonce: freshPreview.confirmationNonce,
      })) as { ok: boolean };
      expect(reused.ok).toBe(false);
    });
  });

  test("uninstall RPC preserves post-preview comment/$schema changes via the preview fingerprint (Bug #3)", async () => {
    await withBridgeHarness(async ({ registeredHandlers }, tempDir) => {
      const cfgDir = join(tempDir, ".opencode");
      const cfgPath = join(cfgDir, "opencode.json");
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(
        cfgPath,
        '{\n  "$schema": "https://opencode.ai/config.json",\n  "plugin": ["opencode-colony"]\n}\n',
        "utf8",
      );

      const preview = (await registeredHandlers.previewUninstall({})) as { confirmationNonce: string };

      // Comment + $schema changes after preview, before confirmation. RPC
      // execution rebuilds the plan, so this only survives if the preview
      // fingerprint is carried server-side with the nonce.
      const mutated =
        '{\n  // added between preview and confirm\n  "$schema": "https://example.com/new-schema.json",\n  "plugin": ["opencode-colony"]\n}\n';
      writeFileSync(cfgPath, mutated, "utf8");

      const result = (await registeredHandlers.executeUninstall({
        confirmationNonce: preview.confirmationNonce,
        categories: {
          pluginRegistration: true,
          gitWorktreesAndBranches: false,
          runtimeData: false,
          buildArtifacts: false,
          tempFiles: false,
        },
      })) as { ok: boolean; errors: string[] };
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      expect(existsSync(cfgPath)).toBe(false);
      expect(readFileSync(`${cfgPath}.bak`, "utf8")).toBe(mutated);
    });
  });

  test("uninstall RPC does not delete a path previewed as edit-config when the rebuilt plan reclassifies it (Bug #3)", async () => {
    await withBridgeHarness(async ({ registeredHandlers }, tempDir) => {
      const cfgDir = join(tempDir, ".opencode");
      const cfgPath = join(cfgDir, "opencode.json");
      mkdirSync(cfgDir, { recursive: true });
      // Previewed as edit-config: another plugin keeps it non-empty.
      writeFileSync(
        cfgPath,
        JSON.stringify(
          { $schema: "https://opencode.ai/config.json", plugin: ["opencode-colony", "opencode-linear"] },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      const preview = (await registeredHandlers.previewUninstall({})) as { confirmationNonce: string };

      // Between preview and confirm the other plugin is removed, so a freshly
      // rebuilt plan alone would classify this as delete-file.
      writeFileSync(
        cfgPath,
        '{\n  // note added after preview\n  "$schema": "https://example.com/new-schema.json",\n  "plugin": ["opencode-colony"]\n}\n',
        "utf8",
      );

      const result = (await registeredHandlers.executeUninstall({
        confirmationNonce: preview.confirmationNonce,
        categories: {
          pluginRegistration: true,
          gitWorktreesAndBranches: false,
          runtimeData: false,
          buildArtifacts: false,
          tempFiles: false,
        },
      })) as { ok: boolean; errors: string[]; edited: string[] };
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      // Downgraded to an edit: file survives with Colony removed, $schema kept.
      expect(existsSync(cfgPath)).toBe(true);
      expect(result.edited).toContain(cfgPath);
      const after = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(after.plugin).toEqual([]);
      expect(after.$schema).toBe("https://example.com/new-schema.json");
    });
  });

  test("uninstall RPC does not delete a config path that was not in the preview (Bug #3)", async () => {
    await withBridgeHarness(async ({ registeredHandlers }, tempDir) => {
      const preview = (await registeredHandlers.previewUninstall({})) as { confirmationNonce: string };

      // Config appears only after preview; the rebuilt plan would delete it.
      const cfgDir = join(tempDir, ".opencode");
      const cfgPath = join(cfgDir, "opencode.json");
      mkdirSync(cfgDir, { recursive: true });
      const written =
        '{\n  // appeared after preview\n  "$schema": "https://example.com/new-schema.json",\n  "plugin": ["opencode-colony"]\n}\n';
      writeFileSync(cfgPath, written, "utf8");

      const result = (await registeredHandlers.executeUninstall({
        confirmationNonce: preview.confirmationNonce,
        categories: {
          pluginRegistration: true,
          gitWorktreesAndBranches: false,
          runtimeData: false,
          buildArtifacts: false,
          tempFiles: false,
        },
      })) as { ok: boolean; errors: string[]; edited: string[] };
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      expect(existsSync(cfgPath)).toBe(true);
      expect(result.edited).toContain(cfgPath);
      const after = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(after.plugin).toEqual([]);
      expect(after.$schema).toBe("https://example.com/new-schema.json");
      // Commented content preserved in the edit-path backup.
      expect(readFileSync(`${cfgPath}.bak`, "utf8")).toBe(written);
    });
  });

  test("executeUninstall input only accepts boolean allowlisted categories", () => {
    const input = COLONY_RPC_DEF.methods.executeUninstall.input["~standard"].validate;
    const rejected = input({ confirmationNonce: "abc", categories: { removeSource: true } });
    expect("issues" in rejected ? rejected.issues[0]?.message : "").toContain("unknown key: removeSource");

    const accepted = input({
      confirmationNonce: "abc",
      categories: {
        pluginRegistration: false,
        gitWorktreesAndBranches: true,
        runtimeData: false,
        buildArtifacts: true,
        tempFiles: false,
      },
    });
    expect("issues" in accepted).toBe(false);
    const invalidValue = input({ confirmationNonce: "abc", categories: { runtimeData: "yes" } });
    expect("issues" in invalidValue ? invalidValue.issues[0]?.message : "").toContain("runtimeData must be a boolean");
  });

  test("executeUninstall handler ignores removeSource and preserves plugin source", async () => {
    const sourceFile = join(process.cwd(), "src/bridge/rpc-handlers.ts");
    expect(existsSync(sourceFile)).toBe(true);

    await withBridgeHarness(async ({ registeredHandlers }) => {
      const preview = (await registeredHandlers.previewUninstall({})) as { confirmationNonce: string };
      await registeredHandlers.executeUninstall({
        confirmationNonce: preview.confirmationNonce,
        categories: {
          removeSource: true,
          pluginRegistration: false,
          gitWorktreesAndBranches: false,
          runtimeData: false,
          buildArtifacts: false,
          tempFiles: false,
        },
      });
      expect(existsSync(sourceFile)).toBe(true);
    });
  });

  test("getRoleConfig does not attach an exited or unrelated session to historical colonies", async () => {
    await withBridgeHarness(async ({ registeredHandlers, registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Historical role config" }, toolCtx);
      const before = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as {
        colony: { id: string };
      };
      await registeredHandlers.completeColony({
        colonyId: before.colony.id,
        callerSessionId: "coord-sess-1",
        exitSession: true,
      });

      const exited = (await registeredHandlers.getRoleConfig({ sessionId: "coord-sess-1" })) as {
        colonyId: string | null;
        colonyTitle: string | null;
        colonyStatus: string;
      };
      expect(exited).toMatchObject({ colonyId: null, colonyTitle: null, colonyStatus: "idle" });

      const unrelated = (await registeredHandlers.getRoleConfig({ sessionId: "not-a-member" })) as {
        colonyId: string | null;
        colonyTitle: string | null;
        colonyStatus: string;
      };
      expect(unrelated).toMatchObject({ colonyId: null, colonyTitle: null, colonyStatus: "idle" });

      // Settings calls without a session identity may still browse history.
      const settings = (await registeredHandlers.getRoleConfig({})) as {
        colonyId: string | null;
        colonyTitle: string | null;
      };
      expect(settings.colonyId).toBe(before.colony.id);
      expect(settings.colonyTitle).toBe("Historical role config");
    });
  });

  test("completeColony reaches completed and releases locks when a member teardown throws", async () => {
    await withBridgeHarness(async ({ registeredHandlers, registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };

      await colonyTool.execute({ action: "title", title: "RPC failure containment" }, toolCtx);
      await colonyTool.execute({ action: "add", name: "worker-a", brief: "work" }, toolCtx);
      const claim = JSON.parse(
        ((await colonyTool.execute({ action: "claim", globs: ["src/**/*.ts"] }, toolCtx)) as unknown as { content: string })
          .content,
      );
      expect(claim.ok).toBe(true);

      const before = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as {
        colony: { id: string; status: string };
        file_locks: unknown[];
      };
      expect(before.colony.status).toBe("running");
      expect(before.file_locks.length).toBeGreaterThan(0);

      const originalSetMemberState = ColonyBoardDB.prototype.setMemberState;
      let injected = false;
      try {
        ColonyBoardDB.prototype.setMemberState = function patchedSetMemberState(
          this: ColonyBoardDB,
          ...args: Parameters<typeof originalSetMemberState>
        ) {
          if (!injected) {
            injected = true;
            throw new Error("injected setMemberState failure");
          }
          return originalSetMemberState.apply(this, args);
        };

        const res = (await registeredHandlers.completeColony({
          colonyId: before.colony.id,
          callerSessionId: "coord-sess-1",
          summary: "partial",
        })) as { ok: boolean; error?: string; colony_id?: string; status?: string; partial?: boolean };

        expect(injected).toBe(true);
        expect(res.ok).toBe(false);
        expect(res.partial).toBe(true);
        expect(res.status).toBe("completed");
        expect(res.colony_id).toBe(before.colony.id);
        expect(res.error).toContain("injected setMemberState failure");
      } finally {
        ColonyBoardDB.prototype.setMemberState = originalSetMemberState;
      }

      const after = (await registeredHandlers.getColonySnapshot({ colonyId: before.colony.id })) as {
        colony: { status: string };
        file_locks: unknown[];
      };
      expect(after.colony.status).toBe("completed");
      expect(after.file_locks).toEqual([]);
      const info = (await registeredHandlers.getBoardInfo()) as { activeCount: number };
      expect(info.activeCount).toBe(0);
    });
  });

  test("completeColony cancels pending kill timers, cleans killed-member workspaces, and leaves other colonies' timers alone", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "colony-rpc-complete-killed-"));
    const repoDir = join(tempDir, "repo");
    mkdirSync(repoDir, { recursive: true });
    const pendingKillCleanup = new Map<string, PendingKillCleanupEntry>();
    const { db, handlers } = await createDirectCompleteHandlers(tempDir, repoDir, pendingKillCleanup);
    let otherTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { colony } = db.createColonyWithCoordinator({
        title: "RPC complete killed cleanup",
        objective: "Bug 28",
        coordinatorSessionId: "coord-rpc-complete",
        workspaceDir: repoDir,
      });
      const deadWs = join(tempDir, "data", "clones", colony.id, "wdead");
      mkdirSync(deadWs, { recursive: true });
      writeFileSync(join(deadWs, "file.txt"), "deferred workspace\n", "utf8");
      const dead = db.insertMember({
        colonyId: colony.id,
        name: "wdead",
        sessionId: "sess-dead",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "branch",
        workspaceDir: deadWs,
        workspaceBranch: null,
        brief: "killed with deferred cleanup",
      });
      db.setMemberState(dead.id, "killed");
      db.insertMember({
        colonyId: colony.id,
        name: "wlive",
        sessionId: "sess-live",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: repoDir,
        brief: "live",
      });

      // A deferred kill timer for the killed member: if completion does not
      // cancel it, it fires shortly after and releases locks a second time.
      let timerFired = false;
      const entry: PendingKillCleanupEntry = {
        memberId: dead.id,
        sessionId: dead.session_id,
        releaseLocks: () => {
          timerFired = true;
        },
        cleanupWorkspace: () => {},
      };
      entry.timer = setTimeout(() => entry.releaseLocks(), 25);
      entry.timer.unref?.();
      pendingKillCleanup.set(dead.id, entry);
      // An unrelated colony's deferred entry must survive this completion.
      const otherEntry: PendingKillCleanupEntry = {
        memberId: "mb_other_colony",
        sessionId: "sess-other",
        releaseLocks: () => {},
        cleanupWorkspace: () => {},
      };
      otherTimer = setTimeout(() => {}, 60_000);
      otherTimer.unref?.();
      otherEntry.timer = otherTimer;
      pendingKillCleanup.set("mb_other_colony", otherEntry);

      const res = (await handlers.completeColony({
        colonyId: colony.id,
        callerSessionId: "coord-rpc-complete",
        summary: "done",
      })) as { ok: boolean; status?: string; partial?: boolean; error?: string };

      expect(res.ok).toBe(true);
      expect(res.status).toBe("completed");
      expect(pendingKillCleanup.has(dead.id)).toBe(false);
      expect(pendingKillCleanup.has("mb_other_colony")).toBe(true);
      // Preserved by default for non-git/branch workspaces so local work isn't lost on complete.
      expect(existsSync(deadWs)).toBe(true);
      expect(db.getColony(colony.id)?.status).toBe("completed");

      // Give the cancelled 25ms timer every chance to (incorrectly) fire.
      await new Promise((resolveWait) => setTimeout(resolveWait, 75));
      expect(timerFired).toBe(false);
    } finally {
      if (otherTimer) clearTimeout(otherTimer);
      for (const entry of pendingKillCleanup.values()) {
        if (entry.timer) clearTimeout(entry.timer);
      }
      db.close();
      try {
        rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("completeColony reports partial when a killed member's workspace cleanup returns ok:false", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "colony-rpc-complete-fail-"));
    const repoDir = join(tempDir, "repo");
    initCommittedGitRepo(repoDir);
    const pendingKillCleanup = new Map<string, PendingKillCleanupEntry>();
    const { db, handlers } = await createDirectCompleteHandlers(tempDir, repoDir, pendingKillCleanup);
    try {
      const { colony } = db.createColonyWithCoordinator({
        title: "RPC complete cleanup failure",
        objective: "Bug 28",
        coordinatorSessionId: "coord-rpc-fail",
        workspaceDir: repoDir,
      });
      // Killed member recorded with the git repo root as its share workspace:
      // cleanup removes the directory, then `git worktree prune` runs with a
      // deleted cwd and fails, so cleanupMemberWorkspace returns
      // { ok: false, error } rather than throwing. Completion must check the
      // return value and report partial instead of claiming success.
      const dead = db.insertMember({
        colonyId: colony.id,
        name: "wdead",
        sessionId: "sess-dead-fail",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "share",
        workspaceDir: repoDir,
        workspaceBranch: null,
        brief: "killed with deferred cleanup",
      });
      db.setMemberState(dead.id, "killed");
      const entry: PendingKillCleanupEntry = {
        memberId: dead.id,
        sessionId: dead.session_id,
        releaseLocks: () => {},
        cleanupWorkspace: () => {},
      };
      entry.timer = setTimeout(() => {}, 60_000);
      entry.timer.unref?.();
      pendingKillCleanup.set(dead.id, entry);

      const res = (await handlers.completeColony({
        colonyId: colony.id,
        callerSessionId: "coord-rpc-fail",
        summary: "done",
      })) as { ok: boolean; status?: string; partial?: boolean; error?: string; colony_id?: string };

      expect(res.ok).toBe(false);
      expect(res.partial).toBe(true);
      expect(res.status).toBe("completed");
      expect(res.colony_id).toBe(colony.id);
      expect(res.error).toContain("cleanupMemberWorkspace(wdead)");
      expect(pendingKillCleanup.has(dead.id)).toBe(false);
      expect(db.getColony(colony.id)?.status).toBe("completed");
      expect(db.listLocks(colony.id)).toEqual([]);
    } finally {
      for (const entry of pendingKillCleanup.values()) {
        if (entry.timer) clearTimeout(entry.timer);
      }
      db.close();
      try {
        rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("resolves a colony only via explicit colonyId or a member sessionId", async () => {
    await withBridgeHarness(async ({ registeredHandlers, registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Historical Colony" }, toolCtx);

      // (c) positive control: a running colony resolves through its coordinator sessionId
      const running = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as {
        colony: { id: string; status: string } | null;
      };
      expect(running.colony?.status).toBe("running");
      const colonyId = running.colony!.id;

      const completed = (await registeredHandlers.completeColony({
        colonyId,
        callerSessionId: "coord-sess-1",
        summary: "done",
      })) as { ok: boolean };
      expect(completed.ok).toBe(true);

      // (a) a completed/historical colony with no sessionId must not be invented by the GUI
      const noIdentity = (await registeredHandlers.getColonySnapshot({})) as { colony: unknown };
      expect(noIdentity.colony).toBeNull();

      // (b) a session that is not a member must not attach to the historical colony
      const unrelated = (await registeredHandlers.getColonySnapshot({ sessionId: "not-a-member" })) as { colony: unknown };
      expect(unrelated.colony).toBeNull();

      // (d) explicit colonyId still browses history
      const byId = (await registeredHandlers.getColonySnapshot({ colonyId })) as {
        colony: { id: string; status: string } | null;
      };
      expect(byId.colony?.id).toBe(colonyId);
      expect(byId.colony?.status).toBe("completed");
    });
  });

  test("coordinator protocol sizes the colony from an explicit unit list", () => {
    expect(COORDINATOR_PROTOCOL).toContain("## Sizing the colony");
    expect(COORDINATOR_PROTOCOL).toMatch(/N items is N units/i);
    expect(COORDINATOR_PROTOCOL).toMatch(/group by area/i);
    expect(COORDINATOR_PROTOCOL).toMatch(/maxWorkers/);
    expect(COORDINATOR_PROTOCOL).toMatch(/maxShardsPerAdd/);
    expect(COORDINATOR_PROTOCOL).toMatch(/do not retry blindly/i);
    expect(COORDINATOR_PROTOCOL).toMatch(/one worker per unit|one unit means one worker/i);
    const perUnitRule = COORDINATOR_PROTOCOL.split("\n").find((line) => line.startsWith("3. 2-8 units"));
    expect(perUnitRule).toBeDefined();
    expect(perUnitRule).toContain("one worker per unit");
    expect(perUnitRule).toMatch(/maxWorkers/);
    expect(COORDINATOR_PROTOCOL).not.toMatch(/\uFFFD/);
    expect(COORDINATOR_PROTOCOL).toContain('colony{action:"plan"');
    expect(COORDINATOR_PROTOCOL).toMatch(/unassigned_units/);
    expect(COORDINATOR_PROTOCOL).toMatch(/more than 2 units/i);
    expect(COORDINATOR_PROTOCOL.toLowerCase()).not.toContain("do not spawn a colony");
    expect(COORDINATOR_PROTOCOL.match(/## Finish/g)).toHaveLength(1);
  });

  test("add rejects more shards than the default shard cap", async () => {
    await withBridgeHarness(async ({ registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Shard cap" }, toolCtx);

      const res = parseToolResult(await colonyTool.execute({ action: "add", name: "lint", brief: "fix", n: 9 }, toolCtx));
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("At most 8 shards");

      const status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      expect(status.members.filter((m: { role: string }) => m.role === "worker")).toHaveLength(0);
    });
  });

  test("plan records units, posts one board message, and rejects empty tasks", async () => {
    await withBridgeHarness(async ({ registeredTools, registeredHandlers }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Planned Colony" }, toolCtx);

      const empty = parseToolResult(await colonyTool.execute({ action: "plan", tasks: [] }, toolCtx));
      expect(empty.ok).toBe(false);
      expect(String(empty.error)).toContain("non-empty");

      const res = parseToolResult(
        await colonyTool.execute({ action: "plan", tasks: ["write parser", "add tests", "update docs"] }, toolCtx),
      );
      expect(res.ok).toBe(true);
      expect(res.units).toBe(3);
      expect(res.task_ids).toHaveLength(3);
      expect(res.open_board).toBeDefined();

      const snap = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as {
        colony: { id: string };
        board_posts: Array<{ seq: number; body: string; author_name: string }>;
      };
      const planPosts = snap.board_posts.filter((p) => p.body.includes("#plan "));
      expect(planPosts).toHaveLength(1);
      expect(planPosts[0].body).toContain("#plan Planned Colony");
      expect(planPosts[0].body).toContain("1. write parser");
      expect(planPosts[0].body).toContain("2. add tests");
      expect(planPosts[0].body).toContain("3. update docs");

      // A second plan while units are still open replaces the open list.
      const again = parseToolResult(await colonyTool.execute({ action: "plan", tasks: ["only"] }, toolCtx));
      expect(again.ok).toBe(true);
      expect(again.units).toBe(1);
    });
  });

  test("plan is denied for non-coordinators", async () => {
    await withBridgeHarness(async ({ registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const coordCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Plan Guard" }, coordCtx);
      const add = parseToolResult(
        await colonyTool.execute({ action: "add", name: "worker-a", brief: "work" }, coordCtx),
      );
      expect(add.ok).toBe(true);
      const workerCtx = { sessionID: add.spawned[0].session_id };

      const res = parseToolResult(
        await colonyTool.execute({ action: "plan", tasks: ["a", "b"] }, workerCtx),
      );
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("Only @coordinator");
    });
  });

  test("add with tasks spawns one worker per slice and reports budget", async () => {
    await withBridgeHarness(async ({ registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Slices" }, toolCtx);

      const res = parseToolResult(
        await colonyTool.execute({ action: "add", name: "slice", brief: "work", tasks: ["a", "b", "c"] }, toolCtx),
      );
      expect(res.ok).toBe(true);
      expect(res.spawned).toHaveLength(3);
      expect(res.workers).toBe(3);
      expect(res.cap).toBe(10);
      expect(res.open_tracks).toBe(3);
      expect(res.shard_cap).toBe(8);
    });
  });

  test("add rejects spawns beyond a configured worker cap", async () => {
    await withBridgeHarness(
      async ({ registeredTools }) => {
        const colonyTool = registeredTools.get("colony")!;
        const toolCtx = { sessionID: "coord-sess-1" };
        await colonyTool.execute({ action: "title", title: "Worker cap" }, toolCtx);

        const first = parseToolResult(
          await colonyTool.execute({ action: "add", name: "pair", brief: "work", tasks: ["a", "b"] }, toolCtx),
        );
        expect(first.ok).toBe(true);
        expect(first.workers).toBe(2);

        const second = parseToolResult(await colonyTool.execute({ action: "add", name: "extra", brief: "work" }, toolCtx));
        expect(second.ok).toBe(false);
        expect(String(second.error)).toContain("Worker cap 2 reached");
        expect(second.workers).toBe(2);
        expect(second.cap).toBe(2);
      },
      { maxWorkers: 2 },
    );
  });

  test("verifier spawns are not blocked by or counted against the worker cap", async () => {
    await withBridgeHarness(
      async ({ registeredTools }) => {
        const colonyTool = registeredTools.get("colony")!;
        const toolCtx = { sessionID: "coord-sess-1" };
        await colonyTool.execute({ action: "title", title: "Verifier cap" }, toolCtx);

        const worker = parseToolResult(
          await colonyTool.execute({ action: "add", name: "only", brief: "work" }, toolCtx),
        );
        expect(worker.ok).toBe(true);

        const verifier = parseToolResult(
          await colonyTool.execute({ action: "add", name: "check", role: "verifier", brief: "verify" }, toolCtx),
        );
        expect(verifier.ok).toBe(true);
        expect(verifier.workers).toBe(1);

        const second = parseToolResult(
          await colonyTool.execute({ action: "add", name: "second", brief: "work" }, toolCtx),
        );
        expect(second.ok).toBe(true);
        expect(second.workers).toBe(2);

        const third = parseToolResult(
          await colonyTool.execute({ action: "add", name: "third", brief: "work" }, toolCtx),
        );
        expect(third.ok).toBe(false);
        expect(String(third.error)).toContain("Worker cap 2 reached");
        expect(third.workers).toBe(2);
      },
      { maxWorkers: 2 },
    );
  });

  test("add assigns the first open plan unit when no task_ids are given", async () => {
    await withBridgeHarness(async ({ registeredTools, registeredHandlers }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Auto assign" }, toolCtx);
      const plan = parseToolResult(
        await colonyTool.execute({ action: "plan", tasks: ["write parser", "add tests", "update docs"] }, toolCtx),
      );
      expect(plan.ok).toBe(true);

      const res = parseToolResult(await colonyTool.execute({ action: "add", name: "alpha", brief: "work" }, toolCtx));
      expect(res.ok).toBe(true);
      expect(res.total_units).toBe(3);
      expect(res.assigned_units).toBe(1);
      expect(res.unassigned_units).toBe(2);
      expect(res.done_units).toBe(0);

      // The worker's brief names the unit it owns.
      const snap = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as {
        board_posts: Array<{ body: string }>;
      };
      expect(snap.board_posts.some((p) => p.body.includes("Assigned unit: write parser"))).toBe(true);

      const status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      expect(status.tasks).toHaveLength(3);
      const first = status.tasks.find((t: { id: number }) => t.id === plan.task_ids[0]);
      expect(first.status).toBe("assigned");
      expect(first.assignee).toBe("alpha");
      expect(status.tasks.filter((t: { status: string }) => t.status === "open")).toHaveLength(2);
    });
  });

  test("add with tasks assigns the first N open units to the shard batch", async () => {
    await withBridgeHarness(async ({ registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Batch assign" }, toolCtx);
      const plan = parseToolResult(
        await colonyTool.execute({ action: "plan", tasks: ["unit one", "unit two", "unit three"] }, toolCtx),
      );

      const res = parseToolResult(
        await colonyTool.execute({ action: "add", name: "pair", brief: "work", tasks: ["a", "b"] }, toolCtx),
      );
      expect(res.ok).toBe(true);
      expect(res.spawned).toHaveLength(2);
      expect(res.assigned_units).toBe(2);
      expect(res.unassigned_units).toBe(1);

      const status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      expect(status.tasks.find((t: { id: number }) => t.id === plan.task_ids[0]).status).toBe("assigned");
      expect(status.tasks.find((t: { id: number }) => t.id === plan.task_ids[1]).status).toBe("assigned");
      expect(status.tasks.find((t: { id: number }) => t.id === plan.task_ids[2]).status).toBe("open");
    });
  });

  test("explicit task_ids assigns exactly that unit and leaves earlier units open", async () => {
    await withBridgeHarness(async ({ registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Explicit ids" }, toolCtx);
      const plan = parseToolResult(
        await colonyTool.execute({ action: "plan", tasks: ["first", "second", "third"] }, toolCtx),
      );

      const res = parseToolResult(
        await colonyTool.execute(
          { action: "add", name: "picked", brief: "work", task_ids: [plan.task_ids[1]] },
          toolCtx,
        ),
      );
      expect(res.ok).toBe(true);
      expect(res.assigned_units).toBe(1);
      expect(res.unassigned_units).toBe(2);

      const status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      const second = status.tasks.find((t: { id: number }) => t.id === plan.task_ids[1]);
      expect(second.status).toBe("assigned");
      expect(second.assignee).toBe("picked");
      expect(status.tasks.find((t: { id: number }) => t.id === plan.task_ids[0]).status).toBe("open");
    });
  });

  test("add rejects mismatched task_ids and task_ids on non-workers without spawning", async () => {
    await withBridgeHarness(async ({ registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Id guards" }, toolCtx);
      const plan = parseToolResult(
        await colonyTool.execute({ action: "plan", tasks: ["one", "two", "three"] }, toolCtx),
      );

      const mismatch = parseToolResult(
        await colonyTool.execute(
          { action: "add", name: "pair", brief: "work", tasks: ["a", "b"], task_ids: [plan.task_ids[0]] },
          toolCtx,
        ),
      );
      expect(mismatch.ok).toBe(false);
      expect(String(mismatch.error)).toContain("provide exactly one id per member");

      const nonInteger = parseToolResult(
        await colonyTool.execute({ action: "add", name: "bad", brief: "work", task_ids: ["1"] }, toolCtx),
      );
      expect(nonInteger.ok).toBe(false);
      expect(String(nonInteger.error)).toContain("array of integer unit ids");

      const verifier = parseToolResult(
        await colonyTool.execute(
          { action: "add", name: "check", role: "verifier", brief: "verify", task_ids: [plan.task_ids[0]] },
          toolCtx,
        ),
      );
      expect(verifier.ok).toBe(false);
      expect(String(verifier.error)).toContain("only be assigned to workers");

      const status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      expect(status.members.filter((m: { role: string }) => m.role === "worker")).toHaveLength(0);
      expect(status.members.filter((m: { role: string }) => m.role === "verifier")).toHaveLength(0);
      expect(status.assigned_units).toBe(0);
    });
  });

  test("add rejects more workers than open units in the plan", async () => {
    await withBridgeHarness(async ({ registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Unit shortage" }, toolCtx);
      await colonyTool.execute({ action: "plan", tasks: ["only unit"] }, toolCtx);

      const res = parseToolResult(
        await colonyTool.execute({ action: "add", name: "extra", brief: "work", tasks: ["a", "b"] }, toolCtx),
      );
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("would leave some without a unit");

      const status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      expect(status.members.filter((m: { role: string }) => m.role === "worker")).toHaveLength(0);
      expect(status.unassigned_units).toBe(1);
    });
  });

  test("verifier spawn with a plan and no ids consumes no unit", async () => {
    await withBridgeHarness(async ({ registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Verifier plan" }, toolCtx);
      await colonyTool.execute({ action: "plan", tasks: ["one", "two", "three"] }, toolCtx);

      const res = parseToolResult(
        await colonyTool.execute({ action: "add", name: "check", role: "verifier", brief: "verify" }, toolCtx),
      );
      expect(res.ok).toBe(true);
      expect(res.total_units).toBe(3);
      expect(res.assigned_units).toBe(0);
      expect(res.unassigned_units).toBe(3);

      const status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      expect(status.tasks.every((t: { status: string }) => t.status === "open")).toBe(true);
    });
  });

  test("worker completion marks its plan units done and moves counts", async () => {
    await withBridgeHarness(async ({ registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const postTool = registeredTools.get("post_message")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Done counts" }, toolCtx);
      const plan = parseToolResult(
        await colonyTool.execute({ action: "plan", tasks: ["finish me", "leave me"] }, toolCtx),
      );

      const add = parseToolResult(await colonyTool.execute({ action: "add", name: "solo", brief: "work" }, toolCtx));
      expect(add.ok).toBe(true);
      expect(add.assigned_units).toBe(1);

      const workerCtx = { sessionID: add.spawned[0].session_id };
      const done = parseToolResult(await postTool.execute({ text: "[done] finished", mark_done: true }, workerCtx));
      expect(done.ok).toBe(true);

      const status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      expect(status.total_units).toBe(2);
      expect(status.assigned_units).toBe(0);
      expect(status.done_units).toBe(1);
      expect(status.open_units).toBe(1);
      expect(status.unassigned_units).toBe(1);
      expect(status.tasks.find((t: { id: number }) => t.id === plan.task_ids[0]).status).toBe("done");
      expect(status.tasks.find((t: { id: number }) => t.id === plan.task_ids[1]).status).toBe("open");
    });
  });

  test("a failed [done] post leaves the worker track and plan unit unfinished", async () => {
    await withBridgeHarness(async ({ registeredTools, registeredHandlers }) => {
      const colonyTool = registeredTools.get("colony")!;
      const postTool = registeredTools.get("post_message")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Failed done post" }, toolCtx);
      const plan = parseToolResult(
        await colonyTool.execute({ action: "plan", tasks: ["must stay assigned"] }, toolCtx),
      );
      const add = parseToolResult(
        await colonyTool.execute({ action: "add", name: "solo", brief: "work" }, toolCtx),
      );
      const workerCtx = { sessionID: add.spawned[0].session_id };

      await colonyTool.execute({ action: "channel", op: "create", channel: "old" }, toolCtx);
      await colonyTool.execute({ action: "channel", op: "archive", channel: "old" }, toolCtx);

      const failed = parseToolResult(
        await postTool.execute({ text: "[done] finished", channel: "old" }, workerCtx),
      );
      expect(failed.ok).toBe(false);
      expect(String(failed.error)).toContain("archived");

      let status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      let snapshot = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as any;
      expect(snapshot.members.find((m: { name: string }) => m.name === "solo").track_status).toBe("open");
      expect(status.members.find((m: { name: string }) => m.name === "solo").state).toBe("working");
      expect(status.tasks.find((t: { id: number }) => t.id === plan.task_ids[0]).status).toBe("assigned");
      expect(status.done_units).toBe(0);

      const done = parseToolResult(
        await postTool.execute({ text: "[done] finished", channel: "main" }, workerCtx),
      );
      expect(done.ok).toBe(true);

      status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      snapshot = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as any;
      expect(snapshot.members.find((m: { name: string }) => m.name === "solo").track_status).toBe("done");
      expect(status.tasks.find((t: { id: number }) => t.id === plan.task_ids[0]).status).toBe("done");
      expect(status.done_units).toBe(1);
    });
  });

  test("quoted or fenced [done] leaves worker track open while punctuated handoff closes it", async () => {
    await withBridgeHarness(async ({ registeredTools, registeredHandlers }) => {
      const colonyTool = registeredTools.get("colony")!;
      const postTool = registeredTools.get("post_message")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Done handoff parsing" }, toolCtx);
      const add = parseToolResult(
        await colonyTool.execute({ action: "add", name: "solo", brief: "work" }, toolCtx),
      );
      const workerCtx = { sessionID: add.spawned[0].session_id };

      await postTool.execute({ text: "Waiting for @api [done] before finishing" }, workerCtx);
      let snapshot = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as any;
      expect(snapshot.members.find((m: { name: string }) => m.name === "solo").track_status).toBe("open");

      await postTool.execute({ text: "Example:\n```\n@coordinator [done] nope\n```" }, workerCtx);
      snapshot = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as any;
      expect(snapshot.members.find((m: { name: string }) => m.name === "solo").track_status).toBe("open");

      await postTool.execute({ text: "@coordinator — [done] finished" }, workerCtx);
      snapshot = (await registeredHandlers.getColonySnapshot({ sessionId: "coord-sess-1" })) as any;
      expect(snapshot.members.find((m: { name: string }) => m.name === "solo").track_status).toBe("done");
    });
  });

  test("verification plan unit stays not done after worker [done] and completes only on verifier PASS", async () => {
    await withBridgeHarness(async ({ registeredTools, registeredHandlers }) => {
      const colonyTool = registeredTools.get("colony")!;
      const postTool = registeredTools.get("post_message")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Verification gate" }, toolCtx);
      const plan = parseToolResult(
        await colonyTool.execute(
          {
            action: "plan",
            tasks: [
              "create: write /tmp/target.txt containing exactly: ok",
              "verify: verify /tmp/target.txt contains exactly: ok",
            ],
          },
          toolCtx,
        ),
      );
      const addWriter = parseToolResult(
        await colonyTool.execute(
          { action: "add", name: "writer", brief: "Write target", task_ids: [plan.task_ids[0]] },
          toolCtx,
        ),
      );
      const addChecker = parseToolResult(
        await colonyTool.execute(
          { action: "add", name: "checker", brief: "Verify target", task_ids: [plan.task_ids[1]] },
          toolCtx,
        ),
      );
      const addQa = parseToolResult(
        await colonyTool.execute(
          { action: "add", name: "qa", role: "verifier", brief: "Independent verification" },
          toolCtx,
        ),
      );
      expect(addWriter.ok).toBe(true);
      expect(addChecker.ok).toBe(true);
      expect(addQa.ok).toBe(true);
      const checkerCtx = { sessionID: addChecker.spawned[0].session_id };
      const qaCtx = { sessionID: addQa.spawned[0].session_id };
      const snapshot = () => registeredHandlers.getColonySnapshot({ sessionId: toolCtx.sessionID });

      const checkerDone = parseToolResult(
        await postTool.execute(
          { text: "[done] @coordinator Verification failed: target not found" },
          checkerCtx,
        ),
      );
      expect(checkerDone.ok).toBe(true);

      const verifyTaskOf = (status: Record<string, any>) =>
        status.tasks.find((t: { id: number }) => t.id === plan.task_ids[1]);

      let status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      expect(verifyTaskOf(status).status).toBe("assigned");
      expect(status.done_units).toBe(0);
      expect(await snapshot()).toMatchObject({ taskProgress: { done: 0, total: 2 } });

      const baseline = parseToolResult(
        await postTool.execute({ text: "[baseline] target absent" }, qaCtx),
      );
      expect(baseline.ok).toBe(true);
      status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      expect(verifyTaskOf(status).status).toBe("assigned");

      const pass = parseToolResult(
        await postTool.execute(
          { text: "PASS @coordinator — target exists with exact content." },
          qaCtx,
        ),
      );
      expect(pass.ok).toBe(true);
      status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      expect(verifyTaskOf(status).status).toBe("done");
      expect(status.done_units).toBe(1);
      expect(
        status.tasks.find((t: { id: number }) => t.id === plan.task_ids[0]).status,
      ).toBe("assigned");
      expect(await snapshot()).toMatchObject({ taskProgress: { done: 1, total: 2 }, verifierStatus: "PASS" });

      // A recorded completion can outlive its verdict in storage.
      await postTool.execute({ text: "[fixed] updated the target" }, { sessionID: addWriter.spawned[0].session_id });
      expect(await snapshot()).toMatchObject({ taskProgress: { done: 0, total: 2 }, verifierStatus: null });
    });
  });

  test("status reports zero units and an empty task list with no plan", async () => {
    await withBridgeHarness(async ({ registeredTools, registeredHandlers }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "No plan" }, toolCtx);

      const status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      expect(status.total_units).toBe(0);
      expect(status.open_units).toBe(0);
      expect(status.assigned_units).toBe(0);
      expect(status.done_units).toBe(0);
      expect(status.unassigned_units).toBe(0);
      expect(status.tasks).toEqual([]);
      expect(status.tasks_truncated).toBe(false);
      expect(await registeredHandlers.getColonySnapshot({ sessionId: toolCtx.sessionID })).toMatchObject({
        taskProgress: { done: 0, total: 0 },
      });
    });
  });

  test("add rejects an explicit empty tasks array before spawning", async () => {
    await withBridgeHarness(async ({ registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Empty slices" }, toolCtx);

      const bare = parseToolResult(
        await colonyTool.execute({ action: "add", name: "none", brief: "work", tasks: [] }, toolCtx),
      );
      expect(bare.ok).toBe(false);
      expect(String(bare.error)).toContain("tasks must contain at least one slice");

      await colonyTool.execute({ action: "plan", tasks: ["one", "two"] }, toolCtx);
      const withPlan = parseToolResult(
        await colonyTool.execute({ action: "add", name: "none-2", brief: "work", tasks: [] }, toolCtx),
      );
      expect(withPlan.ok).toBe(false);
      expect(String(withPlan.error)).toContain("tasks must contain at least one slice");

      const status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      expect(status.members.filter((m: { role: string }) => m.role === "worker")).toHaveLength(0);
      expect(status.assigned_units).toBe(0);
      expect(status.open_units).toBe(2);
    });
  });

  test("add rolls back earlier unit assignments when a later assign fails", async () => {
    await withBridgeHarness(async ({ registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Assign rollback" }, toolCtx);
      await colonyTool.execute({ action: "plan", tasks: ["first", "second"] }, toolCtx);

      const original = ColonyBoardDB.prototype.assignTasks;
      let calls = 0;
      ColonyBoardDB.prototype.assignTasks = function (
        this: ColonyBoardDB,
        ...args: Parameters<typeof original>
      ) {
        calls += 1;
        if (calls === 2) throw new Error("injected assign failure");
        return original.apply(this, args);
      };
      let res: Record<string, any>;
      try {
        res = parseToolResult(
          await colonyTool.execute({ action: "add", name: "pair", brief: "work", tasks: ["a", "b"] }, toolCtx),
        );
      } finally {
        ColonyBoardDB.prototype.assignTasks = original;
      }
      expect(calls).toBe(2);
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("injected assign failure");

      const status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      const members = status.members.filter(
        (m: { name: string }) => m.name === "pair-1" || m.name === "pair-2",
      );
      expect(members).toHaveLength(2);
      expect(members.every((m: { state: string }) => m.state === "killed")).toBe(true);
      expect(status.tasks.map((t: { status: string }) => t.status)).toEqual(["open", "open"]);
      expect(status.tasks.every((t: { assignee: string | null }) => t.assignee === null)).toBe(true);
      expect(status.assigned_units).toBe(0);
      expect(status.open_units).toBe(2);
      expect(status.unassigned_units).toBe(2);
    });
  });

  test("invalid worker and shard options fall back to defaults", async () => {
    await withBridgeHarness(
      async ({ registeredTools }) => {
        const colonyTool = registeredTools.get("colony")!;
        const toolCtx = { sessionID: "coord-sess-1" };
        await colonyTool.execute({ action: "title", title: "Invalid options" }, toolCtx);

        const tooMany = parseToolResult(
          await colonyTool.execute({ action: "add", name: "lint", brief: "fix", n: 9 }, toolCtx),
        );
        expect(tooMany.ok).toBe(false);
        expect(String(tooMany.error)).toContain("At most 8 shards");

        const six = parseToolResult(
          await colonyTool.execute({
            action: "add",
            name: "unit",
            brief: "work",
            tasks: ["a", "b", "c", "d", "e", "f"],
          }, toolCtx),
        );
        expect(six.ok).toBe(true);
        expect(six.cap).toBe(10);
        expect(six.workers).toBe(6);
      },
      { maxWorkers: 0, maxShardsPerAdd: -3 },
    );
  });

  test("finished workers free maxWorkers cap slots for subsequent batches", async () => {
    await withBridgeHarness(
      async ({ registeredTools }) => {
        const colonyTool = registeredTools.get("colony")!;
        const postTool = registeredTools.get("post_message")!;
        const toolCtx = { sessionID: "coord-sess-1" };
        await colonyTool.execute({ action: "title", title: "Batched cap" }, toolCtx);

        const batch1 = parseToolResult(
          await colonyTool.execute({ action: "add", name: "batch", brief: "work", n: 2 }, toolCtx),
        );
        expect(batch1.ok).toBe(true);

        const blocked = parseToolResult(
          await colonyTool.execute({ action: "add", name: "third", brief: "work" }, toolCtx),
        );
        expect(blocked.ok).toBe(false);
        expect(String(blocked.error)).toContain("Worker cap 2 reached (2 active + 1 requested)");

        for (const s of batch1.spawned as Array<{ session_id: string }>) {
          await postTool.execute({ text: "[done] finished batch 1" }, { sessionID: s.session_id });
        }

        const batch2 = parseToolResult(
          await colonyTool.execute({ action: "add", name: "third", brief: "work" }, toolCtx),
        );
        expect(batch2.ok).toBe(true);
        expect(batch2.open_tracks).toBe(1);
      },
      { maxWorkers: 2, autoSpawnVerifier: false },
    );
  });

  test("killing a worker reopens assigned plan units while preserving done units", async () => {
    await withBridgeHarness(async ({ registeredTools, registeredHandlers }) => {
      const colonyTool = registeredTools.get("colony")!;
      const postTool = registeredTools.get("post_message")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Kill releases units" }, toolCtx);

      const plan = parseToolResult(
        await colonyTool.execute({ action: "plan", tasks: ["unit-a", "unit-b", "unit-c"] }, toolCtx),
      );
      const addRes = parseToolResult(
        await colonyTool.execute({ action: "add", name: "w", brief: "work", n: 3 }, toolCtx),
      );
      const spawned = addRes.spawned as Array<{ name: string; session_id: string }>;

      // w-1 finishes unit-a, then is killed via colony{action:"kill"} -> unit-a stays done
      await postTool.execute({ text: "[done] finished unit-a" }, { sessionID: spawned[0].session_id });
      const kill1 = parseToolResult(await colonyTool.execute({ action: "kill", name: "w-1" }, toolCtx));
      expect(kill1.ok).toBe(true);

      // w-2 is killed mid-work via colony{action:"kill"} -> unit-b reopens
      const kill2 = parseToolResult(await colonyTool.execute({ action: "kill", name: "w-2" }, toolCtx));
      expect(kill2.ok).toBe(true);

      // w-3 is killed mid-work via RPC killMember -> unit-c reopens
      const statusBeforeRpc = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      const rpcKill = (await registeredHandlers.killMember({
        colonyId: (statusBeforeRpc.colony as { id: string }).id,
        handle: "w-3",
        callerSessionId: "coord-sess-1",
      })) as { ok: boolean };
      expect(rpcKill.ok).toBe(true);

      const status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      const tasks = status.tasks as Array<{ id: number; status: string; assignee: string | null }>;
      expect(tasks.find((t) => t.id === (plan.task_ids as number[])[0])?.status).toBe("done");
      expect(tasks.find((t) => t.id === (plan.task_ids as number[])[1])?.status).toBe("open");
      expect(tasks.find((t) => t.id === (plan.task_ids as number[])[1])?.assignee).toBeNull();
      expect(tasks.find((t) => t.id === (plan.task_ids as number[])[2])?.status).toBe("open");
      expect(tasks.find((t) => t.id === (plan.task_ids as number[])[2])?.assignee).toBeNull();
    });
  });

  test("read_board rejects fractional and non-numeric limits before SQLite", async () => {
    await withBridgeHarness(async ({ registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const readTool = registeredTools.get("read_board")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Read limit validation" }, toolCtx);

      for (const limit of [1.5, Number.NaN, 0, -1, "2"]) {
        const result = parseToolResult(await readTool.execute({ limit }, toolCtx));
        expect(result.ok).toBe(false);
        expect(String(result.error)).toContain("positive integer");
      }

      const valid = parseToolResult(await readTool.execute({ limit: 1 }, toolCtx));
      expect(Array.isArray(valid.posts)).toBe(true);
      const clamped = parseToolResult(await readTool.execute({ limit: 201 }, toolCtx));
      expect(Array.isArray(clamped.posts)).toBe(true);
    });
  });

  test("single worker can group multiple task_ids and mark all done together", async () => {
    await withBridgeHarness(async ({ registeredTools }) => {
      const colonyTool = registeredTools.get("colony")!;
      const postTool = registeredTools.get("post_message")!;
      const readTool = registeredTools.get("read_board")!;
      const toolCtx = { sessionID: "coord-sess-1" };
      await colonyTool.execute({ action: "title", title: "Grouped units" }, toolCtx);

      const plan = parseToolResult(
        await colonyTool.execute({ action: "plan", tasks: ["alpha", "beta", "gamma"] }, toolCtx),
      );
      const ids = plan.task_ids as number[];

      const emptyIds = parseToolResult(
        await colonyTool.execute({ action: "add", name: "empty", brief: "work", task_ids: [] }, toolCtx),
      );
      expect(emptyIds.ok).toBe(false);
      expect(String(emptyIds.error)).toContain("at least one unit id");

      const grouped = parseToolResult(
        await colonyTool.execute(
          { action: "add", name: "batch", brief: "Handle batch", task_ids: [ids[0], ids[1]] },
          toolCtx,
        ),
      );
      expect(grouped.ok).toBe(true);
      expect(grouped.assigned_units).toBe(2);
      expect(grouped.open_units).toBe(1);

      const batchSess = (grouped.spawned as Array<{ session_id: string }>)[0].session_id;
      const board = parseToolResult(await readTool.execute({ since: 0 }, { sessionID: batchSess }));
      const briefPost = (board.posts as Array<{ text: string }>).find((p) => p.text.includes("@batch"))?.text ?? "";
      expect(briefPost).toContain("Assigned units:");
      expect(briefPost).toContain("- alpha");
      expect(briefPost).toContain("- beta");

      await postTool.execute({ text: "[done] finished alpha and beta" }, { sessionID: batchSess });
      const status = parseToolResult(await colonyTool.execute({ action: "status" }, toolCtx));
      const tasks = status.tasks as Array<{ id: number; status: string }>;
      expect(tasks.find((t) => t.id === ids[0])?.status).toBe("done");
      expect(tasks.find((t) => t.id === ids[1])?.status).toBe("done");
      expect(tasks.find((t) => t.id === ids[2])?.status).toBe("open");
    });
  });

  test("setRoleModel handles closed DB, isolates per-member switch errors, and avoids cross-session fallback", async () => {
    // 1. isDbClosed() guard + partial switchMemberModelInPlace failure
    const tempDir = mkdtempSync(join(tmpdir(), "colony-setrole-"));
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(":memory:"), tempDir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Role Switch Test",
        objective: "Test partial failures",
        coordinatorSessionId: "sess-coord",
        workspaceDir: tempDir,
      });
      db.insertMember({
        colonyId: colony.id,
        name: "w1",
        sessionId: "sess-w1",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: tempDir,
        brief: "b1",
      });
      db.insertMember({
        colonyId: colony.id,
        name: "w2",
        sessionId: "sess-w2",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: tempDir,
        brief: "b2",
      });

      let closed = false;
      const emitted: Array<{ reason: string }> = [];
      const handlers = createRpcHandlers({
        db,
        isDbClosed: () => closed,
        ctx: {
          model: {
            list: async () => [
              { providerID: "openai", id: "gpt-5.4", enabled: true, status: "active", variants: [{ id: "high" }] },
            ],
            default: async () => ({ providerID: "openai", modelID: "gpt-5.4" }),
          },
          session: { switchModel: async () => {} },
        } as any,
        getBoardUrl: () => "http://127.0.0.1:0",
        getBoardToken: () => "tok",
        canonicalWorkspaceRoot: tempDir,
        roleModels: {},
        persistRoleModels: () => {},
        getAutoSpawnVerifier: () => true,
        setAutoSpawnVerifier: () => {},
        emitColonyChanged: (ev) => emitted.push({ reason: ev.reason }),
        resolveWaiterAborted: () => {},
        waitForQuiesce: async () => true,
        pendingKillCleanup: new Map(),
        switchMemberModelInPlace: async (_sid, name) => {
          if (name === "w1") throw new Error("session vanished");
          return { name, model: "openai/gpt-5.4#high", preserved_history: true, rerun: true };
        },
        beforeUninstallRuntimeDataDelete: async () => {},
      });

      const partial = (await handlers.setRoleModel({
        role: "worker",
        model: "openai/gpt-5.4#high",
        colonyId: colony.id,
      })) as { ok: boolean; switchedMembers: string[]; rerunMembers: string[]; error?: string };
      expect(partial.ok).toBe(false);
      expect(partial.switchedMembers).toEqual(["w2"]);
      expect(partial.rerunMembers).toEqual(["w2"]);
      expect(partial.error).toContain("@w1: session vanished");
      expect(emitted.some((e) => e.reason === "role_model_changed")).toBe(true);

      closed = true;
      const closedRes = (await handlers.setRoleModel({
        role: "worker",
        model: "openai/gpt-5.4#high",
      })) as { ok: boolean; error?: string };
      expect(closedRes.ok).toBe(false);
      expect(closedRes.error).toContain("closed");
      db.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    // 2. Non-member sessionId does not fall back to another active colony
    await withBridgeHarness(async ({ registeredTools, registeredHandlers }) => {
      const colonyTool = registeredTools.get("colony")!;
      await colonyTool.execute({ action: "add", name: "w1", brief: "work" }, { sessionID: "coord-sess-1" });
      const res = (await registeredHandlers.setRoleModel({
        role: "worker",
        model: "openai/gpt-5.4",
        sessionId: "unrelated-session",
      })) as { ok: boolean; switchedMembers: string[] };
      expect(res.ok).toBe(true);
      expect(res.switchedMembers).toEqual([]);
    });
  });

  test("setRoleModel coordinator fallback never switches a focused worker session", async () => {
    const catalog = [
      {
        providerID: "openai",
        id: "gpt-5.4",
        enabled: true,
        status: "active",
        variants: [{ id: "high" }],
      },
    ];
    const switchModelCalls: Array<Record<string, any>> = [];
    let failCoordinatorSwitch = false;
    const makeHandlers = (db: ColonyBoardDB, rootDir: string) =>
      createRpcHandlers({
        db,
        isDbClosed: () => false,
        ctx: {
          model: {
            list: async () => catalog,
            default: async () => ({ providerID: "openai", modelID: "gpt-5.4" }),
          },
          session: {
            switchModel: async (input: any) => {
              switchModelCalls.push(input);
            },
          },
        } as any,
        getBoardUrl: () => "http://127.0.0.1:0",
        getBoardToken: () => "tok",
        canonicalWorkspaceRoot: rootDir,
        roleModels: {},
        persistRoleModels: () => {},
        getAutoSpawnVerifier: () => true,
        setAutoSpawnVerifier: () => {},
        emitColonyChanged: () => {},
        resolveWaiterAborted: () => {},
        waitForQuiesce: async () => true,
        pendingKillCleanup: new Map(),
        switchMemberModelInPlace: async (_colonyId, name) => {
          if (failCoordinatorSwitch) throw new Error("coordinator switch failed");
          return { name, model: "openai/gpt-5.4", preserved_history: true, rerun: false };
        },
        beforeUninstallRuntimeDataDelete: async () => {},
      });

    // Colony with a live coordinator already on the requested spec, plus a worker.
    const tempDirForBug25 = mkdtempSync(join(tmpdir(), "colony-bug25-"));
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(":memory:"), tempDirForBug25);
      const handlers = makeHandlers(db, tempDirForBug25);
      const { colony, coordinator } = db.createColonyWithCoordinator({
        title: "Bug 25 colony",
        objective: "Coordinator fallback must not leak onto worker sessions",
        coordinatorSessionId: "sess-coord",
        workspaceDir: tempDirForBug25,
        model: { providerID: "openai", id: "gpt-5.4" },
      });
      const worker = db.insertMember({
        colonyId: colony.id,
        name: "w1",
        sessionId: "sess-worker",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: tempDirForBug25,
        brief: "work",
      });

      // Coordinator already uses the spec: the switch loop skips it, so the
      // pre-colony fallback must not fire on the focused worker session.
      const alreadyOnSpec = (await handlers.setRoleModel({
        role: "coordinator",
        model: "openai/gpt-5.4",
        sessionId: "sess-worker",
      })) as { ok: boolean; switchedMembers: string[] };
      expect(alreadyOnSpec.ok).toBe(true);
      expect(alreadyOnSpec.switchedMembers).toEqual([]);
      expect(switchModelCalls).toEqual([]);

      // Coordinator switch fails: the fallback must still not fire on the
      // focused worker session.
      db.setMemberModel(coordinator.id, { providerID: "openai", id: "gpt-5.4", variant: "high" });
      failCoordinatorSwitch = true;
      const failedSwitch = (await handlers.setRoleModel({
        role: "coordinator",
        model: "openai/gpt-5.4",
        sessionId: "sess-worker",
      })) as { ok: boolean; switchedMembers: string[]; error?: string };
      expect(failedSwitch.ok).toBe(false);
      expect(failedSwitch.error).toContain("@coordinator: coordinator switch failed");
      expect(failedSwitch.switchedMembers).toEqual([]);
      expect(switchModelCalls).toEqual([]);
      failCoordinatorSwitch = false;

      // Completed colony: no live coordinator remains, so only the
      // session-member gate can protect the (former) worker session.
      db.setMemberState(worker.id, "killed");
      db.setMemberState(coordinator.id, "killed");
      db.setColonyStatus(colony.id, "completed");
      const completedColony = (await handlers.setRoleModel({
        role: "coordinator",
        model: "openai/gpt-5.4",
        colonyId: colony.id,
        sessionId: "sess-worker",
      })) as { ok: boolean; switchedMembers: string[] };
      expect(completedColony.ok).toBe(true);
      expect(completedColony.switchedMembers).toEqual([]);
      expect(switchModelCalls).toEqual([]);
      db.close();
    } finally {
      try {
        rmSync(tempDirForBug25, { recursive: true, force: true });
      } catch {}
    }

    // No colony exists and the focused session is fresh (never a member):
    // the pre-colony fallback still switches that session to the spec.
    switchModelCalls.length = 0;
    const freshTempDir = mkdtempSync(join(tmpdir(), "colony-bug25-fresh-"));
    try {
      const freshDb = new ColonyBoardDB(await openSqliteDatabase(":memory:"), freshTempDir);
      const freshHandlers = makeHandlers(freshDb, freshTempDir);
      const fresh = (await freshHandlers.setRoleModel({
        role: "coordinator",
        model: "openai/gpt-5.4",
        sessionId: "fresh-session",
      })) as { ok: boolean; switchedMembers: string[] };
      expect(fresh.ok).toBe(true);
      expect(fresh.switchedMembers).toEqual([]);
      expect(switchModelCalls).toEqual([
        { sessionID: "fresh-session", model: { providerID: "openai", id: "gpt-5.4" } },
      ]);
      freshDb.close();
    } finally {
      try {
        rmSync(freshTempDir, { recursive: true, force: true });
      } catch {}
    }
  });

  test("completeColony syncs members.json status to completed on disk", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "colony-rpc-members-sync-"));
    const prevUserProfile = process.env.USERPROFILE;
    const prevHome = process.env.HOME;
    process.env.USERPROFILE = tempDir;
    process.env.HOME = tempDir;
    try {
      const harness = await createBridgeHarness(tempDir, { dbPath: join(tempDir, "board.db") });
      const colonyTool = harness.registeredTools.get("colony")!;
      await colonyTool.execute({ action: "title", title: "Sync on complete" }, { sessionID: "coord-sess-1" });
      const info = (await harness.registeredHandlers.getBoardInfo()) as { colonyId: string };

      const completed = (await harness.registeredHandlers.completeColony({
        colonyId: info.colonyId,
        callerSessionId: "coord-sess-1",
        summary: "done",
      })) as { ok: boolean };
      expect(completed.ok).toBe(true);

      const membersJsonPath = join(tempDir, "colonies", info.colonyId, "members.json");
      const mirrored = JSON.parse(readFileSync(membersJsonPath, "utf8")) as { status: string };
      expect(mirrored.status).toBe("completed");

      if (typeof harness.cleanup === "function") {
        await harness.cleanup();
      }
    } finally {
      process.env.USERPROFILE = prevUserProfile;
      process.env.HOME = prevHome;
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  });

  test("setRoleModel isolates role-models.json inside tempDir when dbPath is set", async () => {
    await withBridgeHarness(async ({ registeredHandlers }, tempDir) => {
      const res = (await registeredHandlers.setRoleModel({
        role: "worker",
        model: "openai/gpt-5.4",
      })) as { ok: boolean; model?: string };
      expect(res.ok).toBe(true);
      const localPath = join(tempDir, "role-models.json");
      expect(existsSync(localPath)).toBe(true);
      const saved = JSON.parse(readFileSync(localPath, "utf8")) as Record<string, string>;
      expect(saved.worker).toBe("openai/gpt-5.4");
    });
  });

  test("getRoleConfig filters out persisted non-catalog role model and falls back to recommended model", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "colony-role-catalog-"));
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(":memory:"), tempDir);
      const handlers = createRpcHandlers({
        db,
        isDbClosed: () => false,
        ctx: {
          model: {
            list: async () => [
              {
                providerID: "opencode-go",
                id: "muse-ember-1.1",
                enabled: true,
                status: "active",
                variants: [{ id: "max" }],
              },
            ],
            default: async () => ({ providerID: "opencode-go", modelID: "muse-ember-1.1" }),
          },
          session: { switchModel: async () => {} },
        } as any,
        getBoardUrl: () => "http://127.0.0.1:0",
        getBoardToken: () => "tok",
        canonicalWorkspaceRoot: tempDir,
        roleModels: { worker: "openai/gpt-5.4" },
        persistRoleModels: () => {},
        getAutoSpawnVerifier: () => true,
        setAutoSpawnVerifier: () => {},
        emitColonyChanged: () => {},
        resolveWaiterAborted: () => {},
        waitForQuiesce: async () => true,
        pendingKillCleanup: new Map(),
        switchMemberModelInPlace: async () => ({
          name: "w1",
          model: "opencode-go/muse-ember-1.1",
          preserved_history: true,
          rerun: false,
        }),
        beforeUninstallRuntimeDataDelete: async () => {},
      });

      const cfg = (await handlers.getRoleConfig({})) as {
        roleModels: Record<string, string>;
      };
      expect(cfg.roleModels.worker).toBe("opencode-go/muse-ember-1.1#max");
      db.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("getRoleConfig on fresh config falls back to per-role recommended models (wizard agreement)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "colony-role-fresh-"));
    try {
      const { db, handlers, persisted, roleModels } = await createDirectRoleConfigHandlers(tempDir, {
        catalog: wizardCatalogFixture,
        defaultModel: { providerID: "opencode-go", modelID: "muse-ember-1.1" },
        roleModels: {},
      });

      const cfg = (await handlers.getRoleConfig({})) as {
        roleModels: Record<string, string>;
      };
      expect(cfg.roleModels).toEqual({
        coordinator: "opencode-go/deepseek-v4.1-flash#high",
        worker: "opencode-go/muse-ember-1.1#max",
        verifier: "opencode-go/deepseek-v4.1-flash#max",
        monitor: "opencode-go/iceman-contributor-free",
        narrator: "opencode-go/muse-ember-1.1",
      });
      // Display-only fallback: recommended specs are not persisted.
      expect(persisted.calls).toBe(0);
      expect(roleModels).toEqual({});
      db.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("getRoleConfig recommendations stay display-only until setRoleModel explicitly persists one role", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "colony-role-apply-"));
    try {
      const { db, handlers, persisted, roleModels } = await createDirectRoleConfigHandlers(tempDir, {
        catalog: wizardCatalogFixture,
        defaultModel: { providerID: "opencode-go", modelID: "muse-ember-1.1" },
        roleModels: {},
      });

      const initial = (await handlers.getRoleConfig({})) as {
        roleModels: Record<string, string>;
        configuredRoleModels?: Record<string, string>;
        recommendedRoleModels?: Record<string, string>;
      };
      expect(initial.roleModels.coordinator).toBe("opencode-go/deepseek-v4.1-flash#high");
      expect(initial.roleModels.worker).toBe("opencode-go/muse-ember-1.1#max");
      expect(initial.configuredRoleModels).toEqual({});
      expect(initial.recommendedRoleModels).toEqual({
        coordinator: "opencode-go/deepseek-v4.1-flash#high",
        worker: "opencode-go/muse-ember-1.1#max",
        verifier: "opencode-go/deepseek-v4.1-flash#max",
        monitor: "opencode-go/iceman-contributor-free",
      });
      expect(persisted.calls).toBe(0);
      expect(roleModels).toEqual({});

      const chosen = "opencode-go/deepseek-v4.1-flash#low";
      const applied = (await handlers.setRoleModel({ role: "worker", model: chosen })) as {
        ok: boolean;
        model?: string;
      };
      expect(applied.ok).toBe(true);
      expect(applied.model).toBe(chosen);
      expect(persisted.calls).toBe(1);
      // Only the explicitly applied role is persisted; other recommendations are not.
      expect(roleModels).toEqual({ worker: chosen });

      const updated = (await handlers.getRoleConfig({})) as {
        roleModels: Record<string, string>;
        configuredRoleModels?: Record<string, string>;
      };
      expect(updated.roleModels.worker).toBe(chosen);
      expect(updated.configuredRoleModels).toEqual({ worker: chosen });
      expect(updated.roleModels.coordinator).toBe("opencode-go/deepseek-v4.1-flash#high");
      expect(updated.roleModels.verifier).toBe("opencode-go/deepseek-v4.1-flash#max");
      expect(updated.roleModels.monitor).toBe("opencode-go/iceman-contributor-free");
      db.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("getRoleConfig prefers live member model over persisted and recommended models", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "colony-role-live-"));
    try {
      const { db, handlers, persisted } = await createDirectRoleConfigHandlers(tempDir, {
        catalog: wizardCatalogFixture,
        defaultModel: { providerID: "opencode-go", modelID: "muse-ember-1.1" },
        roleModels: {
          worker: "opencode-go/muse-ember-1.1#max",
          verifier: "opencode-go/deepseek-v4.1-flash#low",
        },
      });
      const { colony } = db.createColonyWithCoordinator({
        title: "Live member precedence",
        objective: "Live model wins",
        coordinatorSessionId: "sess-coord",
        workspaceDir: tempDir,
      });
      db.insertMember({
        colonyId: colony.id,
        name: "w1",
        sessionId: "sess-w1",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: tempDir,
        brief: "work",
        model: { providerID: "openai", id: "gpt-5.4", variant: "high" },
      });

      const cfg = (await handlers.getRoleConfig({ colonyId: colony.id })) as {
        roleModels: Record<string, string>;
      };
      // Live worker model beats valid persisted worker model.
      expect(cfg.roleModels.worker).toBe("openai/gpt-5.4#high");
      // Valid persisted verifier model beats the recommended verifier model.
      expect(cfg.roleModels.verifier).toBe("opencode-go/deepseek-v4.1-flash#low");
      // No live/persisted coordinator or monitor: recommended specs apply.
      expect(cfg.roleModels.coordinator).toBe("opencode-go/deepseek-v4.1-flash#high");
      expect(cfg.roleModels.monitor).toBe("opencode-go/iceman-contributor-free");
      expect(persisted.calls).toBe(0);
      db.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("getRoleConfig narrator falls back to global catalog default, not recommended", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "colony-role-narrator-"));
    try {
      const { db, handlers, persisted } = await createDirectRoleConfigHandlers(tempDir, {
        catalog: [
          ...wizardCatalogFixture,
          {
            providerID: "zeta",
            id: "default-model",
            enabled: true,
            status: "active",
            variants: [],
          },
        ],
        defaultModel: { providerID: "zeta", modelID: "default-model" },
        roleModels: {},
      });

      const cfg = (await handlers.getRoleConfig({})) as {
        roleModels: Record<string, string>;
      };
      expect(cfg.roleModels.narrator).toBe("zeta/default-model");
      expect(cfg.roleModels.worker).toBe("opencode-go/muse-ember-1.1#max");
      expect(cfg.roleModels.monitor).toBe("opencode-go/iceman-contributor-free");
      expect(persisted.calls).toBe(0);
      db.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("getRoleConfig preserves friendly model name and enables name-based recommended matching", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "colony-role-model-names-"));
    try {
      const { db, handlers } = await createDirectRoleConfigHandlers(tempDir, {
        catalog: [
          {
            providerID: "opencode-go",
            id: "alias-ds-id",
            name: "DeepSeek V4.1 Flash",
            enabled: true,
            status: "active",
            variants: [{ id: "high" }, { id: "max" }],
          },
          {
            providerID: "opencode-go",
            id: "alias-ember-id",
            name: "Muse Ember 1.1",
            enabled: true,
            status: "active",
            variants: [{ id: "max" }],
          },
          {
            providerID: "openai",
            id: "gpt-5.4",
            enabled: true,
            status: "active",
            variants: [],
          },
        ] as any,
        defaultModel: { providerID: "openai", modelID: "gpt-5.4" },
        roleModels: {},
      });

      const cfg = (await handlers.getRoleConfig({})) as {
        roleModels: Record<string, string>;
        models: Array<{ providerID: string; id: string; name?: string; variants: string[] }>;
      };
      expect(cfg.models).toEqual([
        {
          providerID: "opencode-go",
          id: "alias-ds-id",
          name: "DeepSeek V4.1 Flash",
          variants: ["high", "max"],
        },
        {
          providerID: "opencode-go",
          id: "alias-ember-id",
          name: "Muse Ember 1.1",
          variants: ["max"],
        },
        {
          providerID: "openai",
          id: "gpt-5.4",
          variants: [],
        },
      ]);
      // Name-based regex matching in resolveRecommendedRoleModels now works through listAvailableModels
      // (including monitor matching the "Flash" lightweight tier via m.name).
      expect(cfg.roleModels.coordinator).toBe("opencode-go/alias-ds-id#high");
      expect(cfg.roleModels.worker).toBe("opencode-go/alias-ember-id#max");
      expect(cfg.roleModels.verifier).toBe("opencode-go/alias-ds-id#max");
      expect(cfg.roleModels.monitor).toBe("opencode-go/alias-ds-id");
      db.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("getRoleConfig and setRoleModel succeed for all 4 roles when opencode-go is absent (Anthropic & local catalogs)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "colony-role-non-opencode-go-"));
    try {
      const anthropicHarness = await createDirectRoleConfigHandlers(tempDir, {
        catalog: [
          {
            providerID: "anthropic",
            id: "claude-haiku-4-5",
            name: "Claude Haiku 4.5",
            enabled: true,
            status: "active",
            variants: [],
          },
          {
            providerID: "anthropic",
            id: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            enabled: true,
            status: "active",
            variants: [{ id: "high" }, { id: "max" }],
          },
          {
            providerID: "anthropic",
            id: "claude-opus-4-6",
            name: "Claude Opus 4.6",
            enabled: true,
            status: "active",
            variants: [{ id: "high" }, { id: "max" }],
          },
        ] as any,
        defaultModel: { providerID: "anthropic", modelID: "claude-sonnet-4-6" },
        roleModels: {},
      });

      const cfg = (await anthropicHarness.handlers.getRoleConfig({})) as {
        roleModels: Record<string, string>;
      };
      expect(cfg.roleModels).toEqual({
        coordinator: "anthropic/claude-opus-4-6#high",
        worker: "anthropic/claude-sonnet-4-6#max",
        verifier: "anthropic/claude-opus-4-6#max",
        monitor: "anthropic/claude-haiku-4-5",
        narrator: "anthropic/claude-sonnet-4-6",
      });
      for (const role of ["coordinator", "worker", "verifier", "monitor"]) {
        const res = (await anthropicHarness.handlers.setRoleModel({
          role,
          model: cfg.roleModels[role],
        })) as { ok: boolean; error?: string };
        expect(res.ok).toBe(true);
      }
      anthropicHarness.db.close();

      // Custom/local catalog with no tier match falls back to host defaultModel (never opencode-go/*).
      const localHarness = await createDirectRoleConfigHandlers(tempDir, {
        catalog: [
          { providerID: "ollama", id: "llama3.3", enabled: true, status: "active", variants: [] },
          { providerID: "ollama", id: "qwen3-32b", enabled: true, status: "active", variants: [] },
        ] as any,
        defaultModel: { providerID: "ollama", modelID: "qwen3-32b" },
        roleModels: {},
      });
      const localCfg = (await localHarness.handlers.getRoleConfig({})) as {
        roleModels: Record<string, string>;
      };
      expect(localCfg.roleModels).toEqual({
        coordinator: "ollama/qwen3-32b",
        worker: "ollama/qwen3-32b",
        verifier: "ollama/qwen3-32b",
        monitor: "ollama/qwen3-32b",
        narrator: "ollama/qwen3-32b",
      });
      for (const role of ["coordinator", "worker", "verifier", "monitor"]) {
        const res = (await localHarness.handlers.setRoleModel({
          role,
          model: localCfg.roleModels[role],
        })) as { ok: boolean; error?: string };
        expect(res.ok).toBe(true);
      }
      localHarness.db.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("setAutoAllowShell(false) overrides static overrideShellAllow and downgrades live session shell permissions to ask", async () => {
    await withBridgeHarness(
      async ({ registeredHandlers, registeredTools, sessionUpdates }, tempDir) => {
        const colonyTool = registeredTools.get("colony")!;
        await colonyTool.execute({ action: "title", title: "Turbo Override Colony" }, { sessionID: "coord-sess-override" });

        // Static config started with allow
        const initialUpdate = sessionUpdates.find((u) => u.sessionID === "coord-sess-override") as {
          permissions?: Array<{ action: string; effect: string }>;
        };
        expect(initialUpdate?.permissions?.find((p) => p.action === "shell")?.effect).toBe("allow");

        sessionUpdates.length = 0;
        const res = await registeredHandlers.setAutoAllowShell({ enabled: false });
        expect(res).toEqual({ ok: true, autoAllowShell: false });

        const policyPath = join(tempDir, "workspace-policy.json");
        expect(existsSync(policyPath)).toBe(true);
        expect(JSON.parse(readFileSync(policyPath, "utf8"))).toEqual({
          autoAllowShell: false,
          autoSpawnMonitor: false,
          autoSpawnVerifier: true,
        });

        const downgraded = sessionUpdates.find((u) => u.sessionID === "coord-sess-override") as {
          permissions?: Array<{ action: string; effect: string }>;
        };
        expect(downgraded?.permissions?.find((p) => p.action === "shell")?.effect).toBe("ask");
      },
      {
        overrideShellAllow: true,
        workerShellPolicy: "allow",
        verifierShellPolicy: "allow",
      },
    );
  });

  test("RPC killMember normalizes '@handle', cancels quota auto-resume, and wakes idle coordinator", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "colony-rpc-kill-bug10-"));
    try {
      const db = new ColonyBoardDB(await openSqliteDatabase(join(tempDir, "board.sqlite")), tempDir);
      const { colony } = db.createColonyWithCoordinator({
        title: "Kill Bug 10",
        objective: "Test RPC killMember",
        coordinatorSessionId: "coord-s",
        workspaceDir: tempDir,
      });
      const worker = db.insertMember({
        colonyId: colony.id,
        name: "worker-1",
        role: "worker",
        sessionId: "worker-s",
        workspaceMode: "inherit",
        workspaceDir: tempDir,
        addedBy: "coordinator",
        brief: "Worker 1",
        state: "working",
      });

      const canceled: Array<{ memberId: string; resetAttempts?: boolean }> = [];
      const woken: string[] = [];
      let wakeShouldThrow = false;

      const handlers = createRpcHandlers({
        ctx: {
          session: {
            interrupt: async () => {},
            switchModel: async () => {},
          },
          model: {
            list: async () => [],
            default: async () => ({ providerID: "openai", modelID: "gpt-5.4" }),
          },
        } as any,
        db,
        isDbClosed: () => false,
        getBoardUrl: () => "http://127.0.0.1:0",
        getBoardToken: () => "tok",
        canonicalWorkspaceRoot: tempDir,
        roleModels: {},
        persistRoleModels: () => {},
        getAutoSpawnVerifier: () => false,
        setAutoSpawnVerifier: () => {},
        emitColonyChanged: () => {},
        resolveWaiterAborted: () => {},
        cancelQuotaAutoResume: (memberId, resetAttempts) => {
          canceled.push({ memberId, resetAttempts });
        },
        maybeWakeIdleCoordinator: async (colonyId) => {
          woken.push(colonyId);
          if (wakeShouldThrow) throw new Error("wake boom");
        },
        waitForQuiesce: async () => true,
        pendingKillCleanup: new Map(),
        switchMemberModelInPlace: async () => ({
          name: "worker-1",
          model: "openai/gpt-5.4",
          preserved_history: true,
          rerun: false,
        }),
        beforeUninstallRuntimeDataDelete: async () => {},
      });

      const res = (await handlers.killMember({
        colonyId: colony.id,
        handle: " @worker-1 ",
        callerSessionId: "coord-s",
      })) as { ok: boolean };
      expect(res.ok).toBe(true);
      expect(db.listMembers(colony.id, true).find((m) => m.name === "worker-1")?.state).toBe("killed");
      expect(canceled).toEqual([{ memberId: worker.id, resetAttempts: true }]);
      expect(woken).toEqual([colony.id]);

      // Best-effort wake errors must not fail killMember.
      const worker2 = db.insertMember({
        colonyId: colony.id,
        name: "worker-2",
        role: "worker",
        sessionId: "worker-s2",
        workspaceMode: "inherit",
        workspaceDir: tempDir,
        addedBy: "coordinator",
        brief: "Worker 1",
        state: "working",
      });
      wakeShouldThrow = true;
      const res2 = (await handlers.killMember({
        colonyId: colony.id,
        handle: "@worker-2",
        callerSessionId: "coord-s",
      })) as { ok: boolean };
      expect(res2.ok).toBe(true);
      expect(canceled).toEqual([
        { memberId: worker.id, resetAttempts: true },
        { memberId: worker2.id, resetAttempts: true },
      ]);
      expect(woken).toEqual([colony.id, colony.id]);
      db.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("getColonySnapshot computes authoritative verifierStatus matching hasFreshVerifierPass", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "colony-rpc-verifier-status-"));
    try {
      const { db, handlers } = await createDirectRoleConfigHandlers(tempDir, { catalog: [] });
      const { colony } = db.createColonyWithCoordinator({
        title: "Verifier Status",
        objective: "Test verifierStatus",
        coordinatorSessionId: "coord-s",
        workspaceDir: tempDir,
      });
      db.insertMember({
        colonyId: colony.id,
        name: "worker-1",
        role: "worker",
        sessionId: "w1-s",
        workspaceMode: "inherit",
        workspaceDir: tempDir,
        addedBy: "coordinator",
        brief: "Work",
        state: "waiting",
      });
      db.insertMember({
        colonyId: colony.id,
        name: "verifier",
        role: "verifier",
        sessionId: "ver-s",
        workspaceMode: "inherit",
        workspaceDir: tempDir,
        addedBy: "coordinator",
        brief: "Verify",
        state: "waiting",
      });

      // No verdict yet -> null
      let snap = (await handlers.getColonySnapshot({ colonyId: colony.id })) as { verifierStatus?: string | null };
      expect(snap.verifierStatus).toBeNull();

      // Fenced PASS/FAIL (~~~ and 4-backtick) are ignored -> null
      db.addPost({
        colonyId: colony.id,
        authorName: "verifier",
        channel: "main",
        body: "Notes:\n~~~\nPASS\n~~~\n````\nVerdict: FAIL\n````",
        mentions: [],
        channelMentions: [],
        isAll: false,
      });
      snap = (await handlers.getColonySnapshot({ colonyId: colony.id })) as { verifierStatus?: string | null };
      expect(snap.verifierStatus).toBeNull();

      // Explicit FAIL -> "FAIL"
      db.addPost({
        colonyId: colony.id,
        authorName: "verifier",
        channel: "main",
        body: "Verdict: FAIL — missing test",
        mentions: [],
        channelMentions: [],
        isAll: false,
      });
      snap = (await handlers.getColonySnapshot({ colonyId: colony.id })) as { verifierStatus?: string | null };
      expect(snap.verifierStatus).toBe("FAIL");

      // Explicit PASS followed by non-verdict verifier follow-up -> still "PASS"
      db.addPost({
        colonyId: colony.id,
        authorName: "verifier",
        channel: "main",
        body: "PASS @coordinator — all checks green",
        mentions: ["coordinator"],
        channelMentions: [],
        isAll: false,
      });
      db.addPost({
        colonyId: colony.id,
        authorName: "verifier",
        channel: "main",
        body: "FYI: attached timing notes above.",
        mentions: [],
        channelMentions: [],
        isAll: false,
      });
      snap = (await handlers.getColonySnapshot({ colonyId: colony.id })) as { verifierStatus?: string | null };
      expect(snap.verifierStatus).toBe("PASS");

      // Substantive worker post after PASS invalidates it -> null
      db.addPost({
        colonyId: colony.id,
        authorName: "worker-1",
        channel: "main",
        body: "[fixed] pushed follow-up tweak",
        mentions: [],
        channelMentions: [],
        isAll: false,
      });
      snap = (await handlers.getColonySnapshot({ colonyId: colony.id })) as { verifierStatus?: string | null };
      expect(snap.verifierStatus).toBeNull();

      db.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
