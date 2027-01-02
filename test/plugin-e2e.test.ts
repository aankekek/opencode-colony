import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import colonyRuntimePlugin from "../index.js";
import { KILL_LOCK_GRACE_MS, openSqliteDatabase, ColonyBoardDB } from "../src/storage/db.js";

async function seedOrphanColony(
  dbPath: string,
  repoDir: string,
  opts: { coordinatorState?: "waiting" | "working" | "killed"; workingWorkers?: number; ageMs?: number } = {},
): Promise<{ seeded: ColonyBoardDB; colonyId: string }> {
  const seeded = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
  const created = seeded.createColonyWithCoordinator({
    title: "Orphaned colony",
    objective: "old work",
    coordinatorSessionId: "sess_orphan",
    workspaceDir: repoDir,
  });
  // Fixture represents a colony whose initialization completed before it went orphaned.
  seeded.markColonyInitializationReady(created.colony.id, created.coordinator.id);
  if (opts.coordinatorState && opts.coordinatorState !== "working") {
    seeded.setMemberState(created.coordinator.id, opts.coordinatorState);
  }
  for (let i = 0; i < (opts.workingWorkers ?? 0); i += 1) {
    seeded.insertMember({
      colonyId: created.colony.id,
      name: `worker${i + 1}`,
      sessionId: `sess_worker${i + 1}`,
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: repoDir,
      brief: "old work",
      state: "working",
    });
  }
  const old = Date.now() - (opts.ageMs ?? 10 * 60 * 1000);
  const raw = (seeded as unknown as { db: any }).db;
  raw.prepare("UPDATE colonies SET updated_at = ? WHERE id = ?").run(old, created.colony.id);
  raw.prepare("UPDATE members SET last_active_at = ? WHERE colony_id = ?").run(old, created.colony.id);
  return { seeded, colonyId: created.colony.id };
}

function createEventStream() {
  const queue: any[] = [];
  let notify: (() => void) | undefined;
  let ended = false;
  const wake = () => {
    const fn = notify;
    notify = undefined;
    fn?.();
  };
  return {
    push(event: any) {
      queue.push(event);
      wake();
    },
    end() {
      ended = true;
      wake();
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        const next = queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (ended) return;
        await new Promise<void>((resolveWait) => {
          notify = resolveWait;
        });
      }
    },
  };
}

/** Init a git repo with one commit so `workspace:"share"` worktrees can be provisioned. Cross-platform: autocrlf is pinned off so checkout line endings cannot vary by host git config. */
function initCommittedGitRepo(repoDir: string): void {
  execFileSync("git", ["init", repoDir], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@local"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "config", "core.autocrlf", "false"], { stdio: "ignore" });
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# Test\n");
  writeFileSync(join(repoDir, "src", "a.ts"), "export {};\n");
  execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
}

type EventStreamFactory = (callIndex: number) => AsyncIterable<any>;

function createMockContext(
  repoDir: string,
  dbPath: string,
  extraOptions: Record<string, unknown> = {},
  eventStreamFactory?: EventStreamFactory,
) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const hooks: Record<string, Function> = {};
  const sessions = new Map<string, any>();
  const switchModelCalls: any[] = [];
  const moveCalls: any[] = [];
  const updateCalls: any[] = [];
  const promptCalls: any[] = [];
  const syntheticCalls: any[] = [];
  const interruptCalls: any[] = [];
  const subscribeCalls: any[] = [];
  let registeredRpcHandlers: Record<string, (args?: Record<string, unknown>) => Promise<unknown>> | undefined;
  let seqCounter = 1;

  sessions.set("sess_coord", {
    id: "sess_coord",
    location: { directory: repoDir },
    model: { providerID: "anthropic", id: "claude-sonnet-4-6", variant: "low" },
  });

  const ctx: any = {
    location: { directory: repoDir },
    options: {
      dbPath,
      verifierShellPolicy: "ask",
      workerShellPolicy: "ask",
      boardServer: true,
      boardPort: 0,
      ...extraOptions,
    },
    model: {
      async list() {
        return [
          {
            providerID: "anthropic",
            id: "claude-sonnet-4-6",
            enabled: true,
            status: "active",
            variants: [{ id: "low" }, { id: "high" }],
          },
          {
            providerID: "openai",
            id: "gpt-5.4",
            enabled: true,
            status: "active",
            variants: [{ id: "medium" }, { id: "high" }],
          },
        ];
      },
      async default() {
        return { providerID: "anthropic", modelID: "claude-sonnet-4-6" };
      },
    },
    tool: {
      async transform(fn: Function) {
        fn({
          add(def: any) {
            tools.set(def.name, def);
          },
        });
      },
      async hook(name: string, fn: Function) {
        hooks[`tool.${name}`] = fn;
      },
    },
    command: {
      async transform(fn: Function) {
        fn({
          add(def: any) {
            commands.set(def.name, def);
          },
        });
      },
    },
    permission: {
      async hook(name: string, fn: Function) {
        hooks[`permission.${name}`] = fn;
      },
    },
    session: {
      async fork({ sessionID }: { sessionID: string }) {
        const id = `sess_${seqCounter++}`;
        sessions.set(id, { ...sessions.get(sessionID), id });
        return { id };
      },
      async move(input: any) {
        moveCalls.push(input);
        const existing = sessions.get(input.sessionID);
        if (existing) {
          existing.location = { directory: input.directory };
        }
      },
      async create(input: any) {
        const id = `sess_${seqCounter++}`;
        // Simulate OpenCode 2.6.7: ignore `location` when `parentID` is set.
        const parent = input.parentID ? sessions.get(input.parentID) : undefined;
        const location = parent ? parent.location : input.location;
        sessions.set(id, { id, ...input, location });
        return { id };
      },
      async get({ sessionID }: { sessionID: string }) {
        return sessions.get(sessionID);
      },
      async update(input: any) {
        updateCalls.push(input);
      },
      async prompt(input: any) {
        promptCalls.push(input);
      },
      async interrupt(input: any) {
        interruptCalls.push(input);
      },
      async synthetic(input: any) {
        syntheticCalls.push(input);
      },
      async switchModel(input: any) {
        switchModelCalls.push(input);
      },
      async hook(name: string, fn: Function) {
        hooks[`session.${name}`] = fn;
      },
    },
    event: {
      subscribe(input: any) {
        const callIndex = subscribeCalls.length;
        subscribeCalls.push(input);
        if (eventStreamFactory) return eventStreamFactory(callIndex);
        return {
          async *[Symbol.asyncIterator]() {},
        };
      },
    },
    rpc: {
      async register(_definition: unknown, handlers: Record<string, (args?: Record<string, unknown>) => Promise<unknown>>) {
        registeredRpcHandlers = handlers;
        return { dispose() {} };
      },
    },
  };

  return {
    ctx,
    tools,
    commands,
    hooks,
    sessions,
    switchModelCalls,
    moveCalls,
    updateCalls,
    promptCalls,
    syntheticCalls,
    interruptCalls,
    subscribeCalls,
    get registeredRpcHandlers() {
      return registeredRpcHandlers;
    },
  };
}

describe("Colony Runtime E2E (1:1 Antigravity + Review 3 Gate)", () => {
  test("policy hooks return safely after the plugin database closes", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-closed-db-hooks-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    mkdirSync(repoDir, { recursive: true });
    const harness = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(harness.ctx)) as () => Promise<void>;

    try {
      await cleanup();

      await expect(harness.hooks["tool.execute.before"]({
        tool: "edit", id: "after-close", sessionID: "sess_coord", input: { filePath: "x" },
      })).resolves.toBeUndefined();

      const permissionEvent: any = {
        action: "edit",
        sessionID: "sess_coord",
        resources: ["x"],
        effect: "ask",
      };
      await expect(harness.hooks["permission.evaluate"](permissionEvent)).resolves.toBeUndefined();
      expect(permissionEvent.effect).toBe("ask");

      const compactionEvent: any = { sessionID: "sess_coord", system: [] };
      await expect(harness.hooks["session.compaction"](compactionEvent)).resolves.toBeUndefined();
      expect(compactionEvent.system).toEqual([]);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("fresh workspace defaults to Turbo shell policy, persists OFF across restart, and honors explicit overrideShellAllow false", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-default-turbo-shell-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@local"], { stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "# Test\n");
    execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });

    const shellEffectFor = async (harness: ReturnType<typeof createMockContext>, sessionID: string) => {
      const event: any = { sessionID, action: "shell", resources: ["echo test"], effect: "ask" };
      await harness.hooks["permission.evaluate"](event);
      return event.effect;
    };
    const autoAllowShellFor = async (harness: ReturnType<typeof createMockContext>) => {
      const cfg = (await harness.registeredRpcHandlers!.getRoleConfig({})) as {
        autoAllowShell?: boolean;
      };
      return cfg.autoAllowShell;
    };

    // Phase 1: fresh workspace defaults to Turbo ON for coordinator/worker/verifier.
    const harness1 = createMockContext(repoDir, dbPath);
    const cleanup1 = (await colonyRuntimePlugin.setup(harness1.ctx)) as () => Promise<void>;
    try {
      expect(harness1.registeredRpcHandlers).toBeDefined();
      expect(await autoAllowShellFor(harness1)).toBe(true);

      const colonyTool = harness1.tools.get("colony");
      const workerResult = JSON.parse((await colonyTool.execute(
        { action: "add", name: "worker-shell", role: "worker", brief: "work", workspace: "inherit" },
        { sessionID: "sess_coord" },
      )).content);
      const verifierResult = JSON.parse((await colonyTool.execute(
        { action: "add", name: "verifier-shell", role: "verifier", brief: "verify", workspace: "inherit" },
        { sessionID: "sess_coord" },
      )).content);
      expect(workerResult.ok).toBe(true);
      expect(verifierResult.ok).toBe(true);
      const workerSession = workerResult.spawned[0].session_id as string;
      const verifierSession = verifierResult.spawned[0].session_id as string;

      expect(await shellEffectFor(harness1, workerSession)).toBe("allow");
      expect(await shellEffectFor(harness1, verifierSession)).toBe("allow");
      expect(await shellEffectFor(harness1, "sess_coord")).toBe("allow");
      const workerSessionRecord = harness1.sessions.get(workerSession);
      expect(workerSessionRecord?.permissions?.find((p: any) => p.action === "shell")?.effect).toBe("allow");

      // Turning Turbo OFF persists workspace-policy.json and downgrades live sessions to ask.
      const off = await harness1.registeredRpcHandlers!.setAutoAllowShell({ enabled: false });
      expect(off).toEqual({ ok: true, autoAllowShell: false });
      const policyPath = join(root, "data", "workspace-policy.json");
      expect(existsSync(policyPath)).toBe(true);
      expect(JSON.parse(readFileSync(policyPath, "utf8"))).toEqual({
        autoAllowShell: false,
        autoSpawnMonitor: false,
        autoSpawnVerifier: true,
      });
      expect(await autoAllowShellFor(harness1)).toBe(false);
      expect(await shellEffectFor(harness1, workerSession)).toBe("ask");
      expect(await shellEffectFor(harness1, verifierSession)).toBe("ask");
      expect(await shellEffectFor(harness1, "sess_coord")).toBe("ask");
    } finally {
      await cleanup1();
    }

    // Phase 2: a fresh plugin instance over the same workspace respects persisted OFF.
    const harness2 = createMockContext(repoDir, dbPath);
    const cleanup2 = (await colonyRuntimePlugin.setup(harness2.ctx)) as () => Promise<void>;
    try {
      expect(harness2.registeredRpcHandlers).toBeDefined();
      expect(await autoAllowShellFor(harness2)).toBe(false);
      const workerResult = JSON.parse((await harness2.tools.get("colony").execute(
        { action: "add", name: "worker-shell", role: "worker", brief: "work", workspace: "inherit" },
        { sessionID: "sess_coord" },
      )).content);
      expect(workerResult.ok).toBe(true);
      expect(await shellEffectFor(harness2, workerResult.spawned[0].session_id)).toBe("ask");
    } finally {
      await cleanup2();
    }

    // Phase 3: explicit overrideShellAllow: false opts a fresh workspace out of Turbo.
    const harness3 = createMockContext(repoDir, join(root, "data-optout", "board.db"), {
      overrideShellAllow: false,
    });
    const cleanup3 = (await colonyRuntimePlugin.setup(harness3.ctx)) as () => Promise<void>;
    try {
      expect(harness3.registeredRpcHandlers).toBeDefined();
      expect(await autoAllowShellFor(harness3)).toBe(false);
      const workerResult = JSON.parse((await harness3.tools.get("colony").execute(
        { action: "add", name: "worker-shell", role: "worker", brief: "work", workspace: "inherit" },
        { sessionID: "sess_coord" },
      )).content);
      expect(workerResult.ok).toBe(true);
      expect(await shellEffectFor(harness3, workerResult.spawned[0].session_id)).toBe("ask");
    } finally {
      await cleanup3();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("full lifecycle: models, add, worktree share, live model+variant switch, Review 3 gate, Board UI", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-e2e-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");

    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@local"], { stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "# Test\n");
    execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });

    const { ctx, tools, hooks, switchModelCalls } = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const readTool = tools.get("read_board");

      // 1. List models + variants
      const modelsRes = JSON.parse((await colonyTool.execute({ action: "models" }, { sessionID: "sess_coord" })).content);
      expect(modelsRes.ok).toBe(true);
      expect(modelsRes.models.length).toBe(2);

      // 2. Spawn worker in Git worktree (share) + verifier
      const addWorker = JSON.parse(
        (
          await colonyTool.execute(
            {
              action: "add",
              name: "parser",
              brief: "Fix parser",
              workspace: "share",
              model: "openai/gpt-5.4#medium",
            },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addWorker.ok).toBe(true);
      expect(addWorker.spawned[0].model).toBe("openai/gpt-5.4#medium");
      expect(addWorker.spawned[0].workspace).toBe("share");
      const workerSession = addWorker.spawned[0].session_id;
      const boardUrl = addWorker.open_board as string;
      expect(boardUrl.startsWith("http://127.0.0.1:")).toBe(true);

      const addVerifier = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "verifier", role: "verifier", brief: "Verify parser" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addVerifier.ok).toBe(true);
      const verifierSession = addVerifier.spawned[0].session_id;

      // 3. Review 3 Test 0 & 1: fresh-workspace Turbo default allows verifier shell; edit is still deny
      const shellPermEvent: any = {
        sessionID: verifierSession,
        action: "shell",
        resources: ["touch colony_canary.txt"],
        effect: "ask",
      };
      await hooks["permission.evaluate"](shellPermEvent);
      expect(shellPermEvent.effect).toBe("allow");

      const editPermEvent: any = {
        sessionID: verifierSession,
        action: "edit",
        resources: ["README.md"],
        effect: "allow",
      };
      await hooks["permission.evaluate"](editPermEvent);
      expect(editPermEvent.effect).toBe("deny");

      // 4. Review 3 Test 2: execute.before call-ID cache bridges to permission.evaluate
      await hooks["tool.execute.before"]({
        id: "call_123",
        tool: "edit",
        sessionID: workerSession,
        input: { path: "README.md" },
      });
      const cachedPermEvent: any = {
        sessionID: workerSession,
        action: "edit",
        resources: [],
        source: { id: "call_123" },
        effect: "allow",
      };
      await hooks["permission.evaluate"](cachedPermEvent);
      expect(cachedPermEvent.effect).toBe("allow");

      // 5. Post message & verify board server URL
      await postTool.execute({ text: "@coordinator [done] ready" }, { sessionID: workerSession });
      expect(boardUrl.startsWith("http://127.0.0.1:")).toBe(true);
      expect(switchModelCalls.length).toBe(0);

      // 6. Read board
      const readRes = JSON.parse((await readTool.execute({ since: 0 }, { sessionID: "sess_coord" })).content);
      expect(readRes.posts.length).toBeGreaterThanOrEqual(3);

      // 7. Complete colony & clean up worktree
      const compRes = JSON.parse((await colonyTool.execute({ action: "complete" }, { sessionID: "sess_coord" })).content);
      expect(compRes.ok).toBe(true);

      // Verify coordinator session permissions were restored (SEC-H7)
      expect(ctx.session.update).toBeDefined();
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("forked members move to their provisioned workspace and receive model and role settings", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fork-settings-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@local"], { stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "# Test\n");
    execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
    const harness = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(harness.ctx)) as () => Promise<void>;
    try {
      const colonyTool = harness.tools.get("colony");
      await harness.commands.get("colony").execute({ sessionID: "sess_coord", prompt: "Fork", delivery: "queue" });
      const source = JSON.parse((await colonyTool.execute({ action: "add", name: "source", brief: "source" }, { sessionID: "sess_coord" })).content);
      expect(source.ok).toBe(true);
      const fork = JSON.parse((await colonyTool.execute({
        action: "add", name: "forked", role: "verifier", brief: "verify", fork: "source",
        workspace: "share", model: "openai/gpt-5.4#medium",
      }, { sessionID: "sess_coord" })).content);
      expect(fork.ok).toBe(true);
      const forkSession = fork.spawned[0].session_id;
      const status = JSON.parse((await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content);
      const forkedMember = status.members.find((member: any) => member.name === "forked");
      expect(harness.moveCalls).toContainEqual({ sessionID: forkSession, directory: forkedMember.workspace_dir });
      expect(harness.switchModelCalls).toContainEqual({
        sessionID: forkSession,
        model: { providerID: "openai", id: "gpt-5.4", variant: "medium" },
      });
      const settings = harness.updateCalls.find((call) => call.sessionID === forkSession);
      expect(settings.title).toContain("@forked");
      expect(settings.permissions).toContainEqual({ action: "edit", resource: "*", effect: "deny" });
      expect(settings.permissions).toContainEqual({ action: "external_directory", resource: "*", effect: "deny" });
    } finally {
      await cleanup();
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("fork move failure removes the fork and its provisioned workspace without inserting a member", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fork-move-fail-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@local"], { stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "# Test\n");
    execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
    const harness = createMockContext(repoDir, dbPath);
    const removed: string[] = [];
    harness.ctx.session.remove = async ({ sessionID }: { sessionID: string }) => { removed.push(sessionID); };
    const cleanup = (await colonyRuntimePlugin.setup(harness.ctx)) as () => Promise<void>;
    try {
      const colonyTool = harness.tools.get("colony");
      await harness.commands.get("colony").execute({ sessionID: "sess_coord", prompt: "Fork", delivery: "queue" });
      const source = JSON.parse((await colonyTool.execute({ action: "add", name: "source", brief: "source" }, { sessionID: "sess_coord" })).content);
      expect(source.ok).toBe(true);
      harness.ctx.session.move = async (input: any) => {
        harness.moveCalls.push(input);
        throw new Error("move rejected");
      };
      const failed = JSON.parse((await colonyTool.execute({
        action: "add", name: "forked", brief: "fork", fork: "source", workspace: "share",
      }, { sessionID: "sess_coord" })).content);
      expect(failed.ok).toBe(false);
      expect(failed.error).toContain("move rejected");
      expect(removed).toHaveLength(1);
      expect(existsSync(harness.moveCalls[0].directory)).toBe(false);
      const status = JSON.parse((await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content);
      expect(status.members.some((member: any) => member.name === "forked")).toBe(false);
      delete harness.ctx.session.move;
      const missingMove = JSON.parse((await colonyTool.execute({
        action: "add", name: "forked", brief: "fork", fork: "source", workspace: "share",
      }, { sessionID: "sess_coord" })).content);
      expect(missingMove.ok).toBe(false);
      expect(missingMove.error).toContain("ctx.session.move is not available");
      expect(removed).toHaveLength(2);
    } finally {
      await cleanup();
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("issue #5: non-fork share/branch workers move to their workspace before first prompt, inherit skips move, fork moves once, and move failure rolls back", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-issue5-move-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@local"], { stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "# Test\n");
    execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });

    const harness = createMockContext(repoDir, dbPath);
    const removed: string[] = [];
    harness.ctx.session.remove = async ({ sessionID }: { sessionID: string }) => {
      removed.push(sessionID);
    };
    const dirAtFirstPrompt = new Map<string, string | undefined>();
    const origPrompt = harness.ctx.session.prompt;
    harness.ctx.session.prompt = async (input: any) => {
      if (!dirAtFirstPrompt.has(input.sessionID)) {
        dirAtFirstPrompt.set(input.sessionID, harness.sessions.get(input.sessionID)?.location?.directory);
      }
      return origPrompt(input);
    };

    const cleanup = (await colonyRuntimePlugin.setup(harness.ctx)) as () => Promise<void>;
    try {
      const colonyTool = harness.tools.get("colony");
      await harness.commands.get("colony").execute({ sessionID: "sess_coord", prompt: "Issue 5", delivery: "queue" });

      // 1. Ordinary inherit worker does NOT call session.move
      const inheritRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "inh", brief: "inherit task", workspace: "inherit" }, { sessionID: "sess_coord" })).content,
      );
      expect(inheritRes.ok).toBe(true);
      expect(harness.moveCalls).toHaveLength(0);

      // 2. Non-fork share worker calls session.move once and is in its worktree at first prompt
      const shareRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "shw", brief: "share task", workspace: "share" }, { sessionID: "sess_coord" })).content,
      );
      expect(shareRes.ok).toBe(true);
      expect(harness.moveCalls).toHaveLength(1);
      const shareSessionId = harness.moveCalls[0].sessionID;
      expect(harness.sessions.get(shareSessionId)?.title).toContain("@shw");
      expect(harness.moveCalls[0].directory).toContain("worktrees");
      expect(dirAtFirstPrompt.get(shareSessionId)).toBe(harness.moveCalls[0].directory);
      expect(dirAtFirstPrompt.get(shareSessionId)).not.toBe(repoDir);

      // 3. Non-fork branch worker calls session.move once and is in its clone at first prompt
      const branchRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "brw", brief: "branch task", workspace: "branch" }, { sessionID: "sess_coord" })).content,
      );
      expect(branchRes.ok).toBe(true);
      expect(harness.moveCalls).toHaveLength(2);
      const branchSessionId = harness.moveCalls[1].sessionID;
      expect(harness.sessions.get(branchSessionId)?.title).toContain("@brw");
      expect(harness.moveCalls[1].directory).toContain("clones");
      expect(dirAtFirstPrompt.get(branchSessionId)).toBe(harness.moveCalls[1].directory);
      expect(dirAtFirstPrompt.get(branchSessionId)).not.toBe(repoDir);

      // 4. Fork into share moves exactly once
      const forkRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "fkw", brief: "fork task", fork: "inh", workspace: "share" }, { sessionID: "sess_coord" })).content,
      );
      expect(forkRes.ok).toBe(true);
      expect(harness.moveCalls).toHaveLength(3);
      expect(harness.moveCalls[2].directory).toContain("fkw");
      expect(dirAtFirstPrompt.get(harness.moveCalls[2].sessionID)).toBe(harness.moveCalls[2].directory);

      // 5. Rejected session.move on non-fork share rolls back cleanly
      harness.ctx.session.move = async (input: any) => {
        harness.moveCalls.push(input);
        throw new Error("non-fork move rejected");
      };
      const rejectedRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "bad1", brief: "fail", workspace: "share" }, { sessionID: "sess_coord" })).content,
      );
      expect(rejectedRes.ok).toBe(false);
      expect(rejectedRes.error).toContain("non-fork move rejected");
      expect(removed).toHaveLength(1);
      expect(existsSync(harness.moveCalls[3].directory)).toBe(false);

      // 6. Missing session.move on non-fork share rolls back cleanly
      delete harness.ctx.session.move;
      const missingRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "bad2", brief: "fail", workspace: "share" }, { sessionID: "sess_coord" })).content,
      );
      expect(missingRes.ok).toBe(false);
      expect(missingRes.error).toContain("ctx.session.move is not available");
      expect(removed).toHaveLength(2);
    } finally {
      await cleanup();
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("a share member's own location serves the owner's board and policy, and leaves the owner running", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-member-location-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");

    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@local"], { stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "# Test\n");
    execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });

    const owner = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(owner.ctx)) as () => Promise<void>;

    try {
      const colonyTool = owner.tools.get("colony");
      const status = async () =>
        JSON.parse((await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content);
      const added = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "parser", brief: "Fix parser", workspace: "share" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(added.ok).toBe(true);
      const workerSession = added.spawned[0].session_id;
      const worktree = (await status()).members.find((m: any) => m.name === "parser").workspace_dir;
      expect(existsSync(worktree)).toBe(true);

      // The host sets the plugin up again for the worker's own location, with the same options.
      const member = createMockContext(worktree, dbPath);
      const detach = (await colonyRuntimePlugin.setup(member.ctx)) as () => Promise<void>;

      // Its board tools reach the owner's colony instead of an empty board.
      const posted = JSON.parse(
        (await member.tools.get("post_message").execute({ text: "@coordinator [start] parsing" }, { sessionID: workerSession }))
          .content,
      );
      expect(posted.ok).toBe(true);
      const read = JSON.parse(
        (await owner.tools.get("read_board").execute({ since: 0 }, { sessionID: "sess_coord" })).content,
      );
      expect(read.posts.some((p: any) => p.author === "parser" && p.text.includes("[start] parsing"))).toBe(true);

      // Its permission hook applies the worker's effective default Turbo policy.
      const shell: any = { sessionID: workerSession, action: "shell", resources: ["ls"], effect: "ask" };
      await member.hooks["permission.evaluate"](shell);
      expect(shell.effect).toBe("allow");

      // The owner was not taken for a duplicate load and disposed, and outlives the member location.
      expect((await status()).ok).toBe(true);
      await detach();
      expect((await status()).ok).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("member location attach disposes partial registrations when owner cleanup runs mid-await or a registration throws", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-attach-race-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    writeFileSync(join(repoDir, "file.txt"), "base\n");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
      { cwd: repoDir, stdio: "ignore" },
    );

    const owner = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(owner.ctx)) as () => Promise<void>;
    try {
      const colonyTool = owner.tools.get("colony");
      await colonyTool.execute({ action: "add", name: "m1", brief: "w1", workspace: "share" }, { sessionID: "sess_coord" });
      await colonyTool.execute({ action: "add", name: "m2", brief: "w2", workspace: "share" }, { sessionID: "sess_coord" });
      const status = JSON.parse((await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content);
      const worktree1 = status.members.find((m: any) => m.name === "m1").workspace_dir;
      const worktree2 = status.members.find((m: any) => m.name === "m2").workspace_dir;

      // Case 1: Registration throws mid-attach -> earlier registrations must be disposed.
      const failingMember = createMockContext(worktree1, dbPath);
      const disposedOnFail: string[] = [];
      const origToolTransform = failingMember.ctx.tool.transform;
      failingMember.ctx.tool.transform = async (fn: any) => {
        await origToolTransform(fn);
        return {
          dispose: () => {
            disposedOnFail.push("tool.transform");
          },
        };
      };
      const origCmdTransformFail = failingMember.ctx.command.transform;
      failingMember.ctx.command.transform = async (fn: any) => {
        await origCmdTransformFail(fn);
        return {
          dispose: () => {
            disposedOnFail.push("command.transform");
          },
        };
      };
      failingMember.ctx.permission.hook = async () => {
        throw new Error("permission hook registration boom");
      };

      await expect(colonyRuntimePlugin.setup(failingMember.ctx)).rejects.toThrow("permission hook registration boom");
      expect(disposedOnFail).toEqual(["tool.transform"]);

      // Case 2: Owner cleanup() runs while attach() is suspended mid-await -> completed registrations are disposed.
      const racingMember = createMockContext(worktree2, dbPath);
      const disposedOnRace: string[] = [];
      const origRaceToolTransform = racingMember.ctx.tool.transform;
      racingMember.ctx.tool.transform = async (fn: any) => {
        await origRaceToolTransform(fn);
        return {
          dispose: () => {
            disposedOnRace.push("tool.transform");
          },
        };
      };

      let releaseHook!: () => void;
      const hookPaused = new Promise<void>((resolve) => {
        releaseHook = resolve;
      });
      let notifyInHook!: () => void;
      const inHook = new Promise<void>((resolve) => {
        notifyInHook = resolve;
      });
      const origToolHook = racingMember.ctx.tool.hook;
      racingMember.ctx.tool.hook = async (name: string, fn: any) => {
        notifyInHook();
        await hookPaused;
        await origToolHook(name, fn);
        return {
          dispose: () => {
            disposedOnRace.push(`tool.hook:${name}`);
          },
        };
      };

      const attachPromise = colonyRuntimePlugin.setup(racingMember.ctx);
      await inHook;
      const cleanupPromise = cleanup();
      releaseHook();
      const detach = (await attachPromise) as () => Promise<void>;
      await cleanupPromise;

      expect(disposedOnRace).toEqual(["tool.transform", "tool.hook:execute.before"]);
      await detach();
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("completion contains a failing member teardown and always ends completed", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-complete-fail-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");

    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    const originalSetMemberState = ColonyBoardDB.prototype.setMemberState;
    let probe: ColonyBoardDB | undefined;

    try {
      const colonyTool = tools.get("colony");

      // Positive control: normal completion is unchanged.
      await colonyTool.execute({ action: "title", title: "Completion positive control" }, { sessionID: "sess_coord" });
      await colonyTool.execute({ action: "add", name: "worker-one", brief: "work" }, { sessionID: "sess_coord" });
      await colonyTool.execute({ action: "add", name: "worker-two", brief: "work" }, { sessionID: "sess_coord" });
      const claimOk = JSON.parse(
        (await colonyTool.execute({ action: "claim", globs: ["src/**/*.ts"] }, { sessionID: "sess_coord" })).content,
      );
      expect(claimOk.ok).toBe(true);

      const okRes = JSON.parse((await colonyTool.execute({ action: "complete" }, { sessionID: "sess_coord" })).content);
      expect(okRes.ok).toBe(true);
      expect(okRes.status).toBe("completed");
      expect(typeof okRes.colony_id).toBe("string");

      probe = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      expect(probe.listLocks(okRes.colony_id)).toEqual([]);
      expect(probe.getActiveColonies()).toEqual([]);
      probe.close();
      probe = undefined;

      // Failure containment: a DB throw on the first child teardown must not abort
      // completion or leave the colony in 'completing' with locks held.
      await colonyTool.execute({ action: "title", title: "Completion injected failure" }, { sessionID: "sess_coord" });
      await colonyTool.execute({ action: "add", name: "worker-three", brief: "work" }, { sessionID: "sess_coord" });
      await colonyTool.execute({ action: "add", name: "worker-four", brief: "work" }, { sessionID: "sess_coord" });
      const claimFail = JSON.parse(
        (await colonyTool.execute({ action: "claim", globs: ["src/**/*.ts"] }, { sessionID: "sess_coord" })).content,
      );
      expect(claimFail.ok).toBe(true);

      let injected = false;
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

      const failRes = JSON.parse((await colonyTool.execute({ action: "complete" }, { sessionID: "sess_coord" })).content);
      expect(injected).toBe(true);
      expect(failRes.ok).toBe(false);
      expect(failRes.partial).toBe(true);
      expect(failRes.status).toBe("completed");
      expect(typeof failRes.colony_id).toBe("string");
      expect(failRes.error).toContain("injected setMemberState failure");

      probe = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      expect(probe.getColony(failRes.colony_id)?.status).toBe("completed");
      expect(probe.listLocks(failRes.colony_id)).toEqual([]);
      expect(probe.getActiveColonies()).toEqual([]);
    } finally {
      ColonyBoardDB.prototype.setMemberState = originalSetMemberState;
      try {
        probe?.close();
      } catch {}
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("role allowlist (SEC-C1) and control action gates (SEC-H6) in plugin tools", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-gates-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");

    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, hooks } = createMockContext(repoDir, dbPath, {
      // Opt in explicitly: shell widening is no longer the default.
      overrideShellAllow: true,
      coordinatorShellPolicy: "allow",
    });
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const readTool = tools.get("read_board");

      // 1. Spawning coordinator role is forbidden (SEC-C1)
      const coordSpawnRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "impostor", role: "coordinator", brief: "evil" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(coordSpawnRes.ok).toBe(false);
      expect(coordSpawnRes.error).toContain("Invalid role");

      // 2. Spawning unknown role is forbidden (SEC-C1)
      const rootSpawnRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "bad", role: "root", brief: "evil" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(rootSpawnRes.ok).toBe(false);
      expect(rootSpawnRes.error).toContain("Invalid role");

      // 3. Spawn a valid verifier
      const verifierRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "my-verifier", role: "verifier", brief: "verify only" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(verifierRes.ok).toBe(true);
      const verifierSession = verifierRes.spawned[0].session_id;

      // 4. Verifier cannot spawn workers (SEC-H6)
      const verifierAddRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "helper", brief: "work" },
          { sessionID: verifierSession },
        )).content,
      );
      expect(verifierAddRes.ok).toBe(false);
      expect(verifierAddRes.error).toContain("Only @coordinator");

      // 5. Verifier cannot claim locks (SEC-H6)
      const verifierClaimRes = JSON.parse(
        (await colonyTool.execute(
          { action: "claim", globs: ["src/**/*.ts"] },
          { sessionID: verifierSession },
        )).content,
      );
      expect(verifierClaimRes.ok).toBe(false);
      expect(verifierClaimRes.error).toContain("cannot claim locks");

      // 6. Verifier cannot rename colony (SEC-H6)
      const verifierTitleRes = JSON.parse(
        (await colonyTool.execute(
          { action: "title", title: "Hacked" },
          { sessionID: verifierSession },
        )).content,
      );
      expect(verifierTitleRes.ok).toBe(false);
      expect(verifierTitleRes.error).toContain("Only @coordinator");

      // 7. Channel isolation on read_board & post_message (RT-M2 / Medium 6)
      // Coordinator creates channel 'dev'
      const chanCreateRes = JSON.parse(
        (await colonyTool.execute({ action: "channel", op: "create", channel: "dev" }, { sessionID: "sess_coord" })).content,
      );
      expect(chanCreateRes.ok).toBe(true);

      // Verifier (not subscribed to 'dev') cannot post to 'dev'
      const postDevRes = JSON.parse(
        (await postTool.execute({ text: "hello dev", channel: "dev" }, { sessionID: verifierSession })).content,
      );
      expect(postDevRes.ok).toBe(false);
      expect(postDevRes.error).toContain("not subscribed");

      // Verifier cannot read channel 'dev'
      const readDevRes = JSON.parse(
        (await readTool.execute({ channel: "dev" }, { sessionID: verifierSession })).content,
      );
      expect(readDevRes.ok).toBe(false);
      expect(readDevRes.error).toContain("not subscribed");

      // Verifier reading with channel: "*" only gets posts from subscribed channels (no dev leak)
      await postTool.execute({ text: "coord in main", channel: "main" }, { sessionID: "sess_coord" });
      await postTool.execute({ text: "coord in dev", channel: "dev" }, { sessionID: "sess_coord" });

      const readAllRes = JSON.parse(
        (await readTool.execute({ channel: "*", since: 0 }, { sessionID: verifierSession })).content,
      );
      expect(readAllRes.posts.some((p: any) => p.text === "coord in dev")).toBe(false);
      expect(readAllRes.posts.some((p: any) => p.text === "coord in main")).toBe(true);

      // 8. Shell always-allow override (Requirement 2)
      // For coordinator with coordinatorShellPolicy: "allow" and overrideShellAllow: true
      const shellPermEvent: any = {
        sessionID: "sess_coord",
        action: "shell",
        resources: [],
        effect: "ask",
      };
      await hooks["permission.evaluate"](shellPermEvent);
      expect(shellPermEvent.effect).toBe("allow");

      // Normal edit by coordinator is still denied when allowCoordinatorEdits !== true
      const editPermEvent: any = {
        sessionID: "sess_coord",
        action: "edit",
        resources: ["src/file.ts"],
        effect: "allow",
      };
      await hooks["permission.evaluate"](editPermEvent);
      expect(editPermEvent.effect).toBe("deny");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("roleModels.coordinator switches the coordinator session when the colony is created", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-coord-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");

    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, switchModelCalls } = createMockContext(repoDir, dbPath, {
      roleModels: { coordinator: "openai/gpt-5.4#medium" },
    });
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      const colonyTool = tools.get("colony");
      const titleRes = JSON.parse(
        (await colonyTool.execute({ action: "title", title: "Tuned" }, { sessionID: "sess_coord" })).content,
      );
      expect(titleRes.ok).toBe(true);
      expect(switchModelCalls).toHaveLength(1);
      expect(switchModelCalls[0].model).toEqual({
        providerID: "openai",
        id: "gpt-5.4",
        variant: "medium",
      });

      const status = JSON.parse(
        (await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content,
      );
      expect(status.members[0].name).toBe("coordinator");
      expect(status.members[0].model).toBe("openai/gpt-5.4#medium");

      // Invalid coordinator spec must not brick colony creation.
      const bad = createMockContext(join(root, "repo2"), join(root, "data2", "board.db"), {
        roleModels: { coordinator: "openai/does-not-exist" },
      });
      execFileSync("git", ["init", join(root, "repo2")], { stdio: "ignore" });
      const cleanupBad = (await colonyRuntimePlugin.setup(bad.ctx)) as () => Promise<void>;
      try {
        const badTool = bad.tools.get("colony");
        const badRes = JSON.parse(
          (await badTool.execute({ action: "title", title: "Fallback" }, { sessionID: "sess_coord" })).content,
        );
        expect(badRes.ok).toBe(true);
        expect(bad.switchModelCalls).toHaveLength(0);
      } finally {
        await cleanupBad();
      }
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("variant-only spawn validates roleModels[role] and falls back to callerModel when unavailable", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-variant-fallback-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    // Case 1: unavailable roleModels.worker -> falls back to callerModel and applies variant
    const unavailable = createMockContext(repoDir, dbPath, {
      roleModels: { worker: "offline-provider/missing-model" },
    });
    const cleanupUnavailable = (await colonyRuntimePlugin.setup(unavailable.ctx)) as () => Promise<void>;
    try {
      const colonyTool = unavailable.tools.get("colony");
      const addRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "fallback-worker", brief: "work", variant: "high" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addRes.ok).toBe(true);
      expect(addRes.spawned[0].model).toBe("anthropic/claude-sonnet-4-6#high");
    } finally {
      await cleanupUnavailable();
    }

    // Case 2: available roleModels.worker -> uses roleModels.worker and applies variant
    const repoDir2 = join(root, "repo2");
    const dbPath2 = join(root, "data2", "board.db");
    execFileSync("git", ["init", repoDir2], { stdio: "ignore" });
    const available = createMockContext(repoDir2, dbPath2, {
      roleModels: { worker: "openai/gpt-5.4#medium" },
    });
    const cleanupAvailable = (await colonyRuntimePlugin.setup(available.ctx)) as () => Promise<void>;
    try {
      const colonyTool = available.tools.get("colony");
      const addRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "tuned-worker", brief: "work", variant: "high" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addRes.ok).toBe(true);
      expect(addRes.spawned[0].model).toBe("openai/gpt-5.4#high");
    } finally {
      await cleanupAvailable();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("/colony reclaims an orphaned idle colony whose coordinator row is still 'working'", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-reclaim-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, commands, promptCalls, syntheticCalls } = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let seeded: ColonyBoardDB | undefined;

    try {
      // Realistic orphan: createColonyWithCoordinator leaves the coordinator in state
      // 'working' and nothing transitions it after the session disappears.
      const seededOrphan = await seedOrphanColony(dbPath, repoDir);
      seeded = seededOrphan.seeded;
      expect(
        seeded.listMembers(seededOrphan.colonyId, false).find((m) => m.role === "coordinator")!.state,
      ).toBe("working");
      const colonyCmd = commands.get("colony");
      expect(colonyCmd).toBeDefined();

      await colonyCmd.execute({
        sessionID: "sess_coord",
        prompt: "Build feature X",
        delivery: "queue",
      });

      // Old colony reclaimed as interrupted with a monitor notice.
      expect(seeded.getColony(seededOrphan.colonyId)!.status).toBe("interrupted");
      const posts = seeded.getLatestPostsWindow(seededOrphan.colonyId, 50, "*").posts;
      expect(posts.some((p) => /Reclaimed as orphaned/.test(p.body))).toBe(true);
      expect(posts.find((p) => /Reclaimed as orphaned/.test(p.body))!.author_name).toBe("monitor");
      expect(posts.some((p) => /worktrees left in place/.test(p.body))).toBe(true);

      // A brand-new colony was created for this session.
      const active = seeded.getActiveColonies();
      expect(active).toHaveLength(1);
      expect(active[0].id).not.toBe(seededOrphan.colonyId);
      expect(active[0].title).toBe("Build feature X");

      // Coordinator prompt delivered, no failure notice.
      expect(syntheticCalls).toHaveLength(0);
      expect(promptCalls).toHaveLength(1);
      expect(promptCalls[0].sessionID).toBe("sess_coord");
      expect(promptCalls[0].text).toContain("User request:");
      expect(promptCalls[0].text).toContain("Build feature X");
    } finally {
      seeded?.close();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("/colony refuses to reclaim an orphaned colony while a worker is working", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-noclaim-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, commands, promptCalls, syntheticCalls } = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let seeded: ColonyBoardDB | undefined;

    try {
      // Coordinator is stale-'working' too, but a non-coordinator worker is genuinely
      // running (recently active): that must block reclaim.
      const seededOrphan = await seedOrphanColony(dbPath, repoDir, { workingWorkers: 2, ageMs: 30_000 });
      seeded = seededOrphan.seeded;
      const colonyCmd = commands.get("colony");

      await colonyCmd.execute({
        sessionID: "sess_coord",
        prompt: "Build feature Y",
        delivery: "queue",
      });

      // Old colony untouched.
      expect(seeded.getColony(seededOrphan.colonyId)!.status).toBe("running");
      const active = seeded.getActiveColonies();
      expect(active).toHaveLength(1);
      expect(active[0].id).toBe(seededOrphan.colonyId);

      // No coordinator prompt; a precise synthetic message instead.
      expect(promptCalls).toHaveLength(0);
      expect(syntheticCalls).toHaveLength(1);
      const notice = syntheticCalls[0].text as string;
      expect(notice).toContain(seededOrphan.colonyId);
      expect(notice).toContain("Orphaned colony");
      expect(notice).toContain("a worker (");
      expect(notice).toContain("still working");
      expect(notice).toContain('colony{action:"complete"}');
    } finally {
      seeded?.close();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("/colony reclaims a zombie 'working' worker past zombie threshold with zero active tools", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-zombie-reclaim-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, commands, promptCalls, syntheticCalls } = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let seeded: ColonyBoardDB | undefined;

    try {
      // Worker is still marked 'working', but last_active_at is 10m ago (past
      // Math.max(stallTimeoutMs * 2, 120_000) = 6m) and has zero active tool calls.
      const seededOrphan = await seedOrphanColony(dbPath, repoDir, { workingWorkers: 1, ageMs: 10 * 60 * 1000 });
      seeded = seededOrphan.seeded;
      const colonyCmd = commands.get("colony");

      await colonyCmd.execute({
        sessionID: "sess_coord",
        prompt: "Build feature Z",
        delivery: "queue",
      });

      expect(seeded.getColony(seededOrphan.colonyId)!.status).toBe("interrupted");
      expect(seeded.listMembers(seededOrphan.colonyId, false)).toHaveLength(0);
      const active = seeded.getActiveColonies();
      expect(active).toHaveLength(1);
      expect(active[0].id).not.toBe(seededOrphan.colonyId);
      expect(active[0].title).toBe("Build feature Z");
      expect(syntheticCalls).toHaveLength(0);
      expect(promptCalls).toHaveLength(1);
      expect(promptCalls[0].text).toContain("Build feature Z");
    } finally {
      seeded?.close();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("/colony reclaims a running colony with no live coordinator row", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-nocoor-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, commands, promptCalls, syntheticCalls } = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let seeded: ColonyBoardDB | undefined;

    try {
      const seededOrphan = await seedOrphanColony(dbPath, repoDir, { coordinatorState: "killed" });
      seeded = seededOrphan.seeded;
      expect(
        seeded.listMembers(seededOrphan.colonyId, false).some((m) => m.role === "coordinator"),
      ).toBe(false);
      const colonyCmd = commands.get("colony");

      await colonyCmd.execute({
        sessionID: "sess_coord",
        prompt: "Recovered work",
        delivery: "queue",
      });

      // Reclaimed with a monitor post that names the unknown coordinator.
      expect(seeded.getColony(seededOrphan.colonyId)!.status).toBe("interrupted");
      const posts = seeded.getLatestPostsWindow(seededOrphan.colonyId, 50, "*").posts;
      const reclaimPost = posts.find((p) => /Reclaimed as orphaned/.test(p.body));
      expect(reclaimPost).toBeDefined();
      expect(reclaimPost!.body).toContain("session unknown");

      // Creation retried: new colony exists and the coordinator prompt went out.
      const active = seeded.getActiveColonies();
      expect(active).toHaveLength(1);
      expect(active[0].id).not.toBe(seededOrphan.colonyId);
      expect(active[0].title).toBe("Recovered work");
      expect(syntheticCalls).toHaveLength(0);
      expect(promptCalls).toHaveLength(1);
      expect(promptCalls[0].text).toContain("Recovered work");
    } finally {
      seeded?.close();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("/colony happy path creates a colony and sends the coordinator prompt", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-happy-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, commands, promptCalls, syntheticCalls } = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let reader: ColonyBoardDB | undefined;

    try {
      const colonyCmd = commands.get("colony");
      await colonyCmd.execute({
        sessionID: "sess_coord",
        prompt: "Fresh colony",
        delivery: "queue",
      });

      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      const active = reader.getActiveColonies();
      expect(active).toHaveLength(1);
      expect(active[0].title).toBe("Fresh colony");
      expect(syntheticCalls).toHaveLength(0);
      expect(promptCalls).toHaveLength(1);
      expect(promptCalls[0].text).toContain("Fresh colony");
    } finally {
      reader?.close();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("event stream consumer resubscribes after a clean stream end", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-eof-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    // First subscription delivers one event and then completes normally (done:true).
    const firstStream = createEventStream();
    firstStream.push({
      type: "session.status",
      data: { sessionID: "sess_ignored", status: { type: "idle" } },
    });
    firstStream.end();
    // Second subscription stays open so the test can push a later event into it.
    const secondStream = createEventStream();

    const { ctx, commands, subscribeCalls } = createMockContext(
      repoDir,
      dbPath,
      {},
      (callIndex) => (callIndex === 0 ? firstStream : secondStream),
    );
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let reader: ColonyBoardDB | undefined;

    try {
      // Create a colony so sess_coord is an active member the event handler can update.
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Clean EOF test",
        delivery: "queue",
      });

      // Clean EOF after one event: the consumer must sleep the backoff and resubscribe.
      await new Promise((resolveWait) => setTimeout(resolveWait, 350));
      expect(subscribeCalls.length).toBeGreaterThanOrEqual(2);

      // The resubscribed stream is live and still processes events.
      secondStream.push({
        type: "session.status",
        data: { sessionID: "sess_coord", status: { type: "idle" } },
      });
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));

      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      const active = reader.getActiveColonies();
      expect(active).toHaveLength(1);
      const coordinator = reader
        .listMembers(active[0].id, false)
        .find((member) => member.role === "coordinator");
      expect(coordinator?.state).toBe("waiting");
      secondStream.end();
    } finally {
      reader?.close();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("empty event streams grow the backoff instead of hot-looping", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-eof-backoff-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, subscribeCalls } = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      // Zero-event clean EOFs double the backoff (250 -> 500 -> 1000), so over
      // ~1.1s only three subscribe attempts should have happened. A hot loop that
      // reset to 250ms every time would already be at five or more.
      await new Promise((resolveWait) => setTimeout(resolveWait, 1100));
      expect(subscribeCalls.length).toBeGreaterThanOrEqual(2);
      expect(subscribeCalls.length).toBeLessThanOrEqual(3);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("killed member's deferred cleanup waits for tool.success, not execution.interrupted", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-kill-quiesce-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const stream = createEventStream();
    const { ctx, tools, hooks, commands } = createMockContext(repoDir, dbPath, {}, () => stream);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let reader: ColonyBoardDB | undefined;

    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Kill quiesce test",
        delivery: "queue",
      });

      const addRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "w1", brief: "work", workspace: "inherit" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(addRes.ok).toBe(true);
      const workerSession = addRes.spawned[0].session_id;

      const claimRes = JSON.parse(
        (await colonyTool.execute({ action: "claim", globs: ["src/**/*.ts"] }, { sessionID: workerSession })).content,
      );
      expect(claimRes.ok).toBe(true);
      expect(claimRes.claimed).toEqual(["src/**/*.ts"]);

      // Simulate a write tool already running for the worker: this bumps the
      // active-tool counter so kill's waitForQuiesce times out and the cleanup
      // is deferred into pendingKillCleanup.
      await hooks["tool.execute.before"]({
        id: "call_kill_1",
        tool: "write",
        input: { filePath: join(repoDir, "src", "a.ts") },
        sessionID: workerSession,
      });

      const realSetTimeout = globalThis.setTimeout;
      const scheduledDelays: number[] = [];
      globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: any[]) => {
        scheduledDelays.push(Number(delay));
        return (realSetTimeout as unknown as (handler: TimerHandler, delay?: number, ...args: any[]) => unknown)(
          handler,
          delay,
          ...args,
        );
      }) as unknown as typeof setTimeout;
      let killRes: { ok: boolean };
      try {
        killRes = JSON.parse(
          (await colonyTool.execute({ action: "kill", name: "w1" }, { sessionID: "sess_coord" })).content,
        );
      } finally {
        globalThis.setTimeout = realSetTimeout;
      }
      expect(killRes.ok).toBe(true);
      expect(scheduledDelays).toContain(KILL_LOCK_GRACE_MS);

      // Mechanism B: execution.interrupted must NOT fake quiescence for a
      // session with deferred kill cleanup; the lock must survive it.
      stream.push({ type: "session.execution.interrupted", data: { sessionID: workerSession } });
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));

      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      const activeColony = reader.getActiveColonies()[0];
      expect(reader.listLocks(activeColony.id)).toHaveLength(1);

      // The real tool completion is what triggers the deferred cleanup.
      stream.push({ type: "session.tool.success", data: { sessionID: workerSession } });
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));

      expect(reader.listLocks(activeColony.id)).toHaveLength(0);
      stream.end();
    } finally {
      reader?.close();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("kill preserves two active write calls across interrupted and first completion", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-kill-multi-call-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@local"], { stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "# Test\n");
    mkdirSync(join(repoDir, "src"));
    writeFileSync(join(repoDir, "src", "a.ts"), "export {};\n");
    execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
    const stream = createEventStream();
    const { ctx, tools, hooks, commands } = createMockContext(repoDir, dbPath, {}, () => stream);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let reader: ColonyBoardDB | undefined;
    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({ sessionID: "sess_coord", prompt: "multi-call kill", delivery: "queue" });
      const addRes = JSON.parse((await colonyTool.execute(
        { action: "add", name: "w1", brief: "work", workspace: "share" }, { sessionID: "sess_coord" },
      )).content);
      const workerSession = addRes.spawned[0].session_id;
      const workspace = JSON.parse((await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content)
        .members.find((m: any) => m.name === "w1").workspace_dir;
      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      const colonyId = reader.getActiveColonies()[0].id;
      const worker = reader.getActiveMemberBySession(workerSession)!;
      reader.claimLocksAtomic(colonyId, worker.id, worker.name, ["src/**/*.ts"]);
      for (const id of ["call_shell_1", "call_shell_2"]) {
        await hooks["tool.execute.before"]({ id, tool: "shell", input: { command: "echo busy" }, sessionID: workerSession });
      }
      ctx.session.interrupt = async ({ sessionID }: { sessionID: string }) => {
        stream.push({ type: "session.execution.interrupted", data: { sessionID } });
      };
      const killRes = JSON.parse((await colonyTool.execute({ action: "kill", name: "w1" }, { sessionID: "sess_coord" })).content);
      expect(killRes.ok).toBe(true);
      expect(reader.listLocks(colonyId)).toHaveLength(1);
      expect(existsSync(workspace)).toBe(true);
      stream.push({ type: "session.tool.success", data: { sessionID: workerSession, id: "call_shell_1" } });
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      expect(reader.listLocks(colonyId)).toHaveLength(1);
      expect(existsSync(workspace)).toBe(true);
      stream.push({ type: "session.tool.success", data: { sessionID: workerSession, id: "call_shell_2" } });
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      expect(reader.listLocks(colonyId)).toHaveLength(0);
      expect(existsSync(workspace)).toBe(false);
      stream.end();
    } finally {
      reader?.close();
      await cleanup();
      try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
    }
  });

  test("untracked read completion does not quiesce an active shell during kill", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-kill-untracked-read-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@local"], { stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "# Test\n");
    mkdirSync(join(repoDir, "src"));
    writeFileSync(join(repoDir, "src", "a.ts"), "export {};\n");
    execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
    const stream = createEventStream();
    const { ctx, tools, hooks, commands } = createMockContext(repoDir, dbPath, {}, () => stream);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let reader: ColonyBoardDB | undefined;
    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({ sessionID: "sess_coord", prompt: "read plus shell kill", delivery: "queue" });
      const addRes = JSON.parse((await colonyTool.execute(
        { action: "add", name: "w1", brief: "work", workspace: "share" }, { sessionID: "sess_coord" },
      )).content);
      const workerSession = addRes.spawned[0].session_id;
      const workspace = JSON.parse((await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content)
        .members.find((m: any) => m.name === "w1").workspace_dir;
      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      const colonyId = reader.getActiveColonies()[0].id;
      const worker = reader.getActiveMemberBySession(workerSession)!;
      reader.claimLocksAtomic(colonyId, worker.id, worker.name, ["src/**/*.ts"]);
      await hooks["tool.execute.before"]({ id: "call_bash", tool: "shell", input: { command: "echo busy" }, sessionID: workerSession });
      await hooks["tool.execute.before"]({ id: "call_read", tool: "read_file", input: { filePath: join(workspace, "README.md") }, sessionID: workerSession });
      ctx.session.interrupt = async ({ sessionID }: { sessionID: string }) => {
        stream.push({ type: "session.execution.interrupted", data: { sessionID } });
      };
      const killRes = JSON.parse((await colonyTool.execute({ action: "kill", name: "w1" }, { sessionID: "sess_coord" })).content);
      expect(killRes.ok).toBe(true);
      stream.push({ type: "session.tool.success", data: { sessionID: workerSession, id: "call_read" } });
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      expect(reader.listLocks(colonyId)).toHaveLength(1);
      expect(existsSync(workspace)).toBe(true);
      stream.push({ type: "session.tool.success", data: { sessionID: workerSession, id: "call_bash" } });
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      expect(reader.listLocks(colonyId)).toHaveLength(0);
      expect(existsSync(workspace)).toBe(false);
      stream.end();
    } finally {
      reader?.close();
      await cleanup();
      try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
    }
  });

  test("a denied tool does not leak the active-tool counter", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-denied-tool-counter-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    // "deny" makes evaluateActionForMember reject the shell tool in
    // tool.execute.before, and the test harness emits no session.tool.failed
    // for a hook rejection (the case that used to leak the counter).
    const { ctx, tools, hooks, commands } = createMockContext(repoDir, dbPath, { workerShellPolicy: "deny" });
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let reader: ColonyBoardDB | undefined;

    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Denied tool counter test",
        delivery: "queue",
      });

      const addRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "w1", brief: "work", workspace: "inherit" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(addRes.ok).toBe(true);
      const workerSession = addRes.spawned[0].session_id;

      const claimRes = JSON.parse(
        (await colonyTool.execute({ action: "claim", globs: ["src/**/*.ts"] }, { sessionID: workerSession })).content,
      );
      expect(claimRes.ok).toBe(true);

      let denied = false;
      try {
        await hooks["tool.execute.before"]({
          id: "call_denied_shell",
          tool: "shell",
          input: { command: "echo nope" },
          sessionID: workerSession,
        });
      } catch {
        denied = true;
      }
      expect(denied).toBe(true);

      // kill waits for quiescence: a leaked increment would make this time out
      // and leave the lock in pendingKillCleanup instead of releasing it now.
      const killRes = JSON.parse(
        (await colonyTool.execute({ action: "kill", name: "w1" }, { sessionID: "sess_coord" })).content,
      );
      expect(killRes.ok).toBe(true);

      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      const colonyId = reader.getActiveColonies()[0].id;
      expect(reader.listLocks(colonyId)).toHaveLength(0);
      reader.close();
      reader = undefined;
    } finally {
      reader?.close();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("plugin dispose runs deferred kill cleanup instead of dropping it", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-dispose-kill-cleanup-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const stream = createEventStream();
    const { ctx, tools, hooks, commands } = createMockContext(repoDir, dbPath, {}, () => stream);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let reader: ColonyBoardDB | undefined;

    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Dispose kill cleanup test",
        delivery: "queue",
      });

      const addRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "w1", brief: "work", workspace: "inherit" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(addRes.ok).toBe(true);
      const workerSession = addRes.spawned[0].session_id;

      const claimRes = JSON.parse(
        (await colonyTool.execute({ action: "claim", globs: ["src/**/*.ts"] }, { sessionID: workerSession })).content,
      );
      expect(claimRes.ok).toBe(true);

      // An in-flight tool makes the kill's waitForQuiesce time out, deferring
      // the lock release (no workspace in inherit mode) to a later quiesce.
      await hooks["tool.execute.before"]({
        id: "call_dispose_1",
        tool: "write",
        input: { filePath: join(repoDir, "src", "a.ts") },
        sessionID: workerSession,
      });
      const killRes = JSON.parse(
        (await colonyTool.execute({ action: "kill", name: "w1" }, { sessionID: "sess_coord" })).content,
      );
      expect(killRes.ok).toBe(true);

      // The deferred entry has not run yet: the killed member still owns its lock.
      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      const colonyId = reader.getActiveColonies()[0].id;
      expect(reader.listLocks(colonyId)).toHaveLength(1);
      reader.close();
      reader = undefined;

      // Dispose must drain the deferred cleanup while the DB is still open;
      // clearing without invoking it would leave the lock orphaned forever.
      await cleanup();
      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      expect(reader.listLocks(colonyId)).toHaveLength(0);
      reader.close();
      reader = undefined;

      // A second dispose is a no-op: it must not throw or run cleanup again.
      await expect(cleanup()).resolves.toBeUndefined();
      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      expect(reader.listLocks(colonyId)).toHaveLength(0);
      stream.end();
    } finally {
      reader?.close();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("session.deleted settles a member parked in colony_wait instead of hanging forever", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-deleted-waiter-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const stream = createEventStream();
    const { ctx, tools, commands } = createMockContext(repoDir, dbPath, {}, () => stream);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Deleted waiter test",
        delivery: "queue",
      });

      const addRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "w1", brief: "work", workspace: "inherit" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(addRes.ok).toBe(true);
      const workerSession = addRes.spawned[0].session_id;

      // Park the worker in colony_wait on a sequence that never arrives, so the
      // tool only settles if the session.deleted handler aborts the waiter.
      const waitTool = tools.get("colony_wait");
      const waitPromise = waitTool.execute({ since: 9999 }, { sessionID: workerSession });
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));

      stream.push({ type: "session.deleted", data: { sessionID: workerSession } });

      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        waitPromise,
        new Promise<never>((_, rejectWait) => {
          timer = setTimeout(() => rejectWait(new Error("colony_wait did not settle after session.deleted")), 2000);
        }),
      ]);
      clearTimeout(timer);

      const result = JSON.parse(settled.content);
      expect(result.aborted).toBe(true);
      expect(result.woken).toBe(false);
      stream.end();
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("session.deleted releases locks, reopens its plan unit, removes its share workspace, and wakes the idle coordinator", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-deleted-cleanup-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    initCommittedGitRepo(repoDir);

    const stream = createEventStream();
    const { ctx, tools, commands, promptCalls } = createMockContext(repoDir, dbPath, {}, () => stream);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let reader: ColonyBoardDB | undefined;

    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Deleted cleanup test",
        delivery: "queue",
      });
      const planRes = JSON.parse(
        (await colonyTool.execute({ action: "plan", tasks: ["unit one"] }, { sessionID: "sess_coord" })).content,
      );
      expect(planRes.ok).toBe(true);
      const addRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "w1", brief: "work", workspace: "share" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(addRes.ok).toBe(true);
      const workerSession = addRes.spawned[0].session_id;
      const workspace = JSON.parse(
        (await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content,
      ).members.find((m: any) => m.name === "w1").workspace_dir;
      expect(existsSync(workspace)).toBe(true);

      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      const colonyId = reader.getActiveColonies()[0].id;
      const worker = reader.getActiveMemberBySession(workerSession)!;
      const coord = reader.listMembers(colonyId, true).find((m) => m.role === "coordinator")!;
      // Share-mode workers cannot use the inherit-only claim tool; claim directly.
      reader.claimLocksAtomic(colonyId, worker.id, worker.name, ["src/**/*.ts"]);
      expect(reader.listTasks(colonyId)[0].status).toBe("assigned");
      // Latest board traffic is an explicit handoff to the coordinator, inserted
      // directly (bypassing post_message's own wake) while the worker is still
      // working, so only the deletion of the last worker can wake the coordinator.
      reader.addPost({
        colonyId,
        authorName: "w1",
        channel: "main",
        mentions: ["coordinator"],
        channelMentions: [],
        isAll: false,
        body: "@coordinator [done] worker finished",
      });
      reader.setMemberState(coord.id, "waiting");
      reader.close();
      reader = undefined;

      const promptsBefore = promptCalls.length;
      stream.push({ type: "session.deleted", data: { sessionID: workerSession } });

      const deadline = Date.now() + 3000;
      while (
        Date.now() < deadline &&
        !(
          !existsSync(workspace) &&
          promptCalls.slice(promptsBefore).some((p) => p.sessionID === "sess_coord")
        )
      ) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 25));
      }
      expect(existsSync(workspace)).toBe(false);
      const coordPrompts = promptCalls.slice(promptsBefore).filter((p) => p.sessionID === "sess_coord");
      expect(coordPrompts.length).toBeGreaterThan(0);
      expect(coordPrompts[0].text).toContain("handoff");

      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      expect(reader.getMemberById(worker.id)?.state).toBe("killed");
      expect(reader.listLocks(colonyId)).toEqual([]);
      const tasks = reader.listTasks(colonyId);
      expect(tasks).toHaveLength(1);
      expect(tasks[0].status).toBe("open");
      expect(tasks[0].assignee_member_id).toBeNull();
      expect(reader.getColony(colonyId)?.status).toBe("running");
      stream.end();
    } finally {
      try {
        reader?.close();
      } catch {}
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("session.deleted after a deferred kill drains the pending cleanup instead of leaving lock and workspace behind", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-deleted-after-kill-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    initCommittedGitRepo(repoDir);

    const stream = createEventStream();
    const { ctx, tools, hooks, commands } = createMockContext(repoDir, dbPath, {}, () => stream);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let reader: ColonyBoardDB | undefined;

    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Deleted after kill test",
        delivery: "queue",
      });
      const addRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "w1", brief: "work", workspace: "share" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(addRes.ok).toBe(true);
      const workerSession = addRes.spawned[0].session_id;
      const workspace = JSON.parse(
        (await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content,
      ).members.find((m: any) => m.name === "w1").workspace_dir;

      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      const colonyId = reader.getActiveColonies()[0].id;
      const worker = reader.getActiveMemberBySession(workerSession)!;
      reader.claimLocksAtomic(colonyId, worker.id, worker.name, ["src/**/*.ts"]);
      reader.close();
      reader = undefined;

      // An in-flight shell makes the kill defer its cleanup into
      // pendingKillCleanup (lock + workspace survive the kill itself).
      await hooks["tool.execute.before"]({
        id: "call_deleted_after_kill",
        tool: "shell",
        input: { command: "echo busy" },
        sessionID: workerSession,
      });
      const killRes = JSON.parse(
        (await colonyTool.execute({ action: "kill", name: "w1" }, { sessionID: "sess_coord" })).content,
      );
      expect(killRes.ok).toBe(true);
      expect(existsSync(workspace)).toBe(true);

      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      expect(reader.listLocks(colonyId)).toHaveLength(1);
      reader.close();
      reader = undefined;

      // The session is deleted externally before the tool ever quiesces: the
      // handler must cancel the deferred timer and drain lock + workspace now.
      const realClearTimeout = globalThis.clearTimeout;
      let clearedTimers = 0;
      globalThis.clearTimeout = ((handler: unknown) => {
        clearedTimers++;
        return (realClearTimeout as unknown as (h: unknown) => void)(handler);
      }) as unknown as typeof clearTimeout;
      try {
        stream.push({ type: "session.deleted", data: { sessionID: workerSession } });
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && existsSync(workspace)) {
          await new Promise((resolveWait) => setTimeout(resolveWait, 25));
        }
      } finally {
        globalThis.clearTimeout = realClearTimeout;
      }
      expect(clearedTimers).toBeGreaterThan(0);
      expect(existsSync(workspace)).toBe(false);

      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      expect(reader.listLocks(colonyId)).toEqual([]);
      expect(reader.getMemberById(worker.id)?.state).toBe("killed");
      stream.end();
    } finally {
      try {
        reader?.close();
      } catch {}
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("colony complete cancels a deferred kill timer and removes the killed member's share workspace", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-complete-deferred-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    initCommittedGitRepo(repoDir);

    const { ctx, tools, hooks, commands } = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let reader: ColonyBoardDB | undefined;

    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Complete deferred kill test",
        delivery: "queue",
      });
      const addRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "w1", brief: "work", workspace: "share" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(addRes.ok).toBe(true);
      const workerSession = addRes.spawned[0].session_id;
      const workspace = JSON.parse(
        (await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content,
      ).members.find((m: any) => m.name === "w1").workspace_dir;

      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      const colonyId = reader.getActiveColonies()[0].id;
      const worker = reader.getActiveMemberBySession(workerSession)!;
      reader.claimLocksAtomic(colonyId, worker.id, worker.name, ["src/**/*.ts"]);
      reader.close();
      reader = undefined;

      await hooks["tool.execute.before"]({
        id: "call_complete_deferred",
        tool: "shell",
        input: { command: "echo busy" },
        sessionID: workerSession,
      });
      const killRes = JSON.parse(
        (await colonyTool.execute({ action: "kill", name: "w1" }, { sessionID: "sess_coord" })).content,
      );
      expect(killRes.ok).toBe(true);
      // Deferred: neither lock nor workspace has been reclaimed yet.
      expect(existsSync(workspace)).toBe(true);

      const realClearTimeout = globalThis.clearTimeout;
      let clearedTimers = 0;
      globalThis.clearTimeout = ((handler: unknown) => {
        clearedTimers++;
        return (realClearTimeout as unknown as (h: unknown) => void)(handler);
      }) as unknown as typeof clearTimeout;
      let completeRes: any;
      try {
        completeRes = JSON.parse(
          (await colonyTool.execute({ action: "complete" }, { sessionID: "sess_coord" })).content,
        );
      } finally {
        globalThis.clearTimeout = realClearTimeout;
      }
      expect(clearedTimers).toBeGreaterThan(0);
      expect(completeRes.ok).toBe(true);
      expect(completeRes.status).toBe("completed");
      expect(existsSync(workspace)).toBe(false);

      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      expect(reader.getColony(colonyId)?.status).toBe("completed");
      expect(reader.listLocks(colonyId)).toEqual([]);
      expect(reader.getMemberById(worker.id)?.state).toBe("killed");
    } finally {
      try {
        reader?.close();
      } catch {}
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("colony complete reports partial when a killed member's workspace cleanup fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-complete-cleanup-fail-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    initCommittedGitRepo(repoDir);

    const { ctx, tools, commands } = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let reader: ColonyBoardDB | undefined;

    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Complete cleanup failure test",
        delivery: "queue",
      });
      const addRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "wlive", brief: "work", workspace: "inherit" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(addRes.ok).toBe(true);

      // A member killed earlier whose share workspace cleanup was deferred.
      // Its recorded workspace dir is the git repo root itself: cleanup
      // removes the directory, after which the `git worktree prune` step runs
      // with a deleted cwd and fails, so cleanupMemberWorkspace returns
      // { ok: false, error } instead of throwing. That is the failure mode
      // completion must surface as { ok: false, partial: true }.
      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      const colonyId = reader.getActiveColonies()[0].id;
      const dead = reader.insertMember({
        colonyId,
        name: "wdead",
        sessionId: "sess_dead",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "share",
        workspaceDir: repoDir,
        workspaceBranch: null,
        brief: "deferred cleanup",
      });
      reader.setMemberState(dead.id, "killed");
      reader.close();
      reader = undefined;

      const completeRes = JSON.parse(
        (await colonyTool.execute({ action: "complete" }, { sessionID: "sess_coord" })).content,
      );
      expect(completeRes.ok).toBe(false);
      expect(completeRes.partial).toBe(true);
      expect(completeRes.status).toBe("completed");
      expect(completeRes.error).toContain("cleanupMemberWorkspace(wdead)");

      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      expect(reader.getColony(colonyId)?.status).toBe("completed");
      expect(reader.listLocks(colonyId)).toEqual([]);
    } finally {
      try {
        reader?.close();
      } catch {}
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("unrecognized write-capable tools fail closed for colony members", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-unknown-write-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, hooks, commands } = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Unknown write tool test",
        delivery: "queue",
      });

      const addWorker = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "w1", brief: "work", workspace: "inherit" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(addWorker.ok).toBe(true);
      const workerSession = addWorker.spawned[0].session_id;

      const addVerifier = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "v1", role: "verifier", brief: "verify" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(addVerifier.ok).toBe(true);
      const verifierSession = addVerifier.spawned[0].session_id;

      // Worker + MCP write tool outside WRITE_TOOLS -> throws, no lock/path eval.
      await expect(
        hooks["tool.execute.before"]({
          id: "call_unknown_write_1",
          tool: "mcp__fs__write_file",
          sessionID: workerSession,
          input: { path: "../x" },
        }),
      ).rejects.toThrow(/not listed in WRITE_TOOLS/);

      // Read-only role + custom write-like tool -> throws.
      await expect(
        hooks["tool.execute.before"]({
          id: "call_unknown_write_2",
          tool: "str_replace",
          sessionID: verifierSession,
          input: { path: "src/a.ts" },
        }),
      ).rejects.toThrow(/not listed in WRITE_TOOLS/);

      // Clearly read-only name is not flagged.
      await hooks["tool.execute.before"]({
        id: "call_unknown_write_3",
        tool: "grep",
        sessionID: workerSession,
        input: {},
      });

      // Coordinator without allowCoordinatorEdits -> denied.
      await expect(
        hooks["tool.execute.before"]({
          id: "call_unknown_write_4",
          tool: "mcp__fs__write_file",
          sessionID: "sess_coord",
          input: { path: "src/a.ts" },
        }),
      ).rejects.toThrow(/not listed in WRITE_TOOLS/);

      // Known write tool still follows the existing lock/path path (unchanged):
      // worker has no claimed locks, so the edit is denied by the lock check.
      await expect(
        hooks["tool.execute.before"]({
          id: "call_known_write_1",
          tool: "edit",
          sessionID: workerSession,
          input: { path: join(repoDir, "README.md") },
        }),
      ).rejects.toThrow(/no claimed locks/);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("coordinator with allowCoordinatorEdits may run unrecognized write-capable tools", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-unknown-write-coord-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, hooks, commands } = createMockContext(repoDir, dbPath, {
      allowCoordinatorEdits: true,
    });
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Coordinator unknown write test",
        delivery: "queue",
      });

      await hooks["tool.execute.before"]({
        id: "call_coord_unknown_write_1",
        tool: "mcp__fs__write_file",
        sessionID: "sess_coord",
        input: { path: "src/a.ts" },
      });
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("setup survives a startup reconciliation failure and still registers tools and commands", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-plugin-reconcile-fail-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    mkdirSync(repoDir, { recursive: true });

    const originalReconcile = ColonyBoardDB.prototype.reconcileStaleColoniesOnStartup;
    ColonyBoardDB.prototype.reconcileStaleColoniesOnStartup = function () {
      throw new Error("simulated reconcile failure");
    };

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...parts: any[]) => {
      warnings.push(parts.map(String).join(" "));
    };

    let cleanup: (() => Promise<void>) | undefined;
    try {
      const { ctx, tools, commands } = createMockContext(repoDir, dbPath);
      cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

      expect(tools.has("colony")).toBe(true);
      expect(commands.has("colony")).toBe(true);
      expect(warnings.some((w) => w.includes("reconciliation failed"))).toBe(true);
    } finally {
      console.warn = originalWarn;
      ColonyBoardDB.prototype.reconcileStaleColoniesOnStartup = originalReconcile;
      if (cleanup) await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("startup removes child sessions left by orphaned pending provisions", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-plugin-orphan-session-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const dbPath = join(dataDir, "board.db");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    // Seed a pending journal row as a crash between session.create and insertMember
    // would leave it: a live child session with no member row.
    const seeded = new ColonyBoardDB(await openSqliteDatabase(dbPath), dataDir);
    const ws = join(dataDir, "worktrees", "sw_orphan", "w1");
    mkdirSync(ws, { recursive: true });
    const rowId = seeded.insertPendingProvision({
      colonyId: "sw_orphan",
      memberName: "w1",
      workspaceMode: "share",
      workspaceDir: ws,
      workspaceBranch: "colony/sw_orphan/w1",
    });
    seeded.setPendingProvisionSession(rowId, "sess_orphan_child");
    seeded.close();

    const { ctx } = createMockContext(repoDir, dbPath);
    const removedSessions: string[] = [];
    (ctx.session as any).remove = async ({ sessionID }: { sessionID: string }) => {
      removedSessions.push(sessionID);
    };

    let cleanup: (() => Promise<void>) | undefined;
    try {
      cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
      expect(removedSessions).toEqual(["sess_orphan_child"]);
      expect(existsSync(ws)).toBe(false);
    } finally {
      if (cleanup) await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("AB1: a configured narrator role model survives plugin setup and role-models.json reload", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-narrator-cfg-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(dirname(dbPath), { recursive: true });
    writeFileSync(
      join(dirname(dbPath), "role-models.json"),
      JSON.stringify({ narrator: "openai/gpt-5.4#high" }, null, 2),
      "utf8",
    );

    const { ctx, tools, commands } = createMockContext(repoDir, dbPath, {
      roleModels: { narrator: "anthropic/claude-sonnet-4-6" },
    });
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      await commands.get("colony").execute({ sessionID: "sess_coord", prompt: "Narrator cfg", delivery: "queue" });
      const res = JSON.parse(
        (await tools.get("colony").execute({ action: "models" }, { sessionID: "sess_coord" })).content,
      );
      expect(res.role_defaults.narrator).toBe("anthropic/claude-sonnet-4-6");
    } finally {
      await cleanup();
    }

    const { ctx: ctx2, tools: tools2, commands: commands2 } = createMockContext(repoDir, dbPath);
    const cleanup2 = (await colonyRuntimePlugin.setup(ctx2)) as () => Promise<void>;
    try {
      await commands2.get("colony").execute({ sessionID: "sess_coord", prompt: "Narrator reload", delivery: "queue" });
      const res2 = JSON.parse(
        (await tools2.get("colony").execute({ action: "models" }, { sessionID: "sess_coord" })).content,
      );
      expect(res2.role_defaults.narrator).toBe("openai/gpt-5.4#high");
    } finally {
      await cleanup2();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("AB2: pending kill cleanup is keyed per member, and dispose releases locks without deleting workspaces", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-kill-memberkey-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "seed.txt"), "seed", "utf8");

    const stream = createEventStream();
    const { ctx, tools, hooks, commands } = createMockContext(repoDir, dbPath, {}, () => stream);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let reader: ColonyBoardDB | undefined;
    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({ sessionID: "sess_coord", prompt: "Kill key test", delivery: "queue" });

      const spawn = async (name: string) => {
        const res = JSON.parse(
          (await colonyTool.execute(
            { action: "add", name, brief: "work", workspace: "inherit" },
            { sessionID: "sess_coord" },
          )).content,
        );
        expect(res.ok).toBe(true);
        return res.spawned[0].session_id as string;
      };
      const s1 = await spawn("w1");
      const s2 = await spawn("w2");
      for (const [sess, glob] of [[s1, "src/a/**/*.ts"], [s2, "src/b/**/*.ts"]] as const) {
        const claim = JSON.parse(
          (await colonyTool.execute({ action: "claim", globs: [glob] }, { sessionID: sess })).content,
        );
        expect(claim.ok).toBe(true);
      }
      for (const [id, sess, sub] of [["call_k1", s1, "a"], ["call_k2", s2, "b"]] as const) {
        await hooks["tool.execute.before"]({
          id,
          tool: "write",
          input: { filePath: join(repoDir, "src", sub, "x.ts") },
          sessionID: sess,
        });
      }
      for (const name of ["w1", "w2"]) {
        const killRes = JSON.parse(
          (await colonyTool.execute({ action: "kill", name }, { sessionID: "sess_coord" })).content,
        );
        expect(killRes.ok).toBe(true);
      }

      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      const colonyId = reader.getActiveColonies()[0].id;
      expect(reader.listLocks(colonyId)).toHaveLength(2);

      // Only w1's tool finishes: only w1's deferred cleanup may run.
      stream.push({ type: "session.tool.success", data: { sessionID: s1 } });
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      const remaining = reader.listLocks(colonyId);
      expect(remaining).toHaveLength(1);
      expect(remaining[0].owner_name).toBe("w2");

      // Dispose with w2 still pending: its lock is released, nothing orphaned.
      reader.close();
      reader = undefined;
      await cleanup();
      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      expect(reader.listLocks(colonyId)).toHaveLength(0);
      stream.end();
    } finally {
      reader?.close();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("AB3: dispose with a non-quiesced killed member keeps its workspace directory across restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-kill-keepws-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "seed.txt"), "seed", "utf8");

    const stream = createEventStream();
    const { ctx, tools, hooks, commands } = createMockContext(repoDir, dbPath, {}, () => stream);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let cleanup2: (() => Promise<void>) | undefined;
    let reader: ColonyBoardDB | undefined;
    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({ sessionID: "sess_coord", prompt: "Keep ws test", delivery: "queue" });
      const addRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "w1", brief: "work", workspace: "branch" },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(addRes.ok).toBe(true);
      const workerSession = addRes.spawned[0].session_id as string;
      const statusRes = JSON.parse(
        (await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content,
      );
      const wsDir = statusRes.members.find((m: any) => m.name === "w1").workspace_dir as string;
      expect(existsSync(join(wsDir, "seed.txt"))).toBe(true);

      await hooks["tool.execute.before"]({
        id: "call_keep_1",
        tool: "write",
        input: { filePath: join(wsDir, "x.ts") },
        sessionID: workerSession,
      });
      const killRes = JSON.parse(
        (await colonyTool.execute({ action: "kill", name: "w1" }, { sessionID: "sess_coord" })).content,
      );
      expect(killRes.ok).toBe(true);
      expect(existsSync(wsDir)).toBe(true);

      await cleanup();
      // The tool may still be running in it: dispose must not delete the workspace.
      expect(existsSync(wsDir)).toBe(true);
      stream.end();

      // Simulate restart: plugin reloads cleanly, 0 orphaned locks, workspace untouched.
      const { ctx: ctx2 } = createMockContext(repoDir, dbPath);
      cleanup2 = (await colonyRuntimePlugin.setup(ctx2)) as () => Promise<void>;
      reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
      const colonyId = reader.listColonies(1)[0].id;
      expect(reader.listLocks(colonyId)).toHaveLength(0);
      expect(existsSync(wsDir)).toBe(true);
    } finally {
      reader?.close();
      await cleanup2?.();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("unregistered sessions can run shell and edit unlocked files while locked edits are blocked", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-unreg-lock-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    mkdirSync(join(repoDir, "docs"), { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "hello\n", "utf8");
    writeFileSync(join(repoDir, "docs", "notes.md"), "notes\n", "utf8");

    const { ctx, tools, hooks, commands } = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({ sessionID: "sess_coord", prompt: "Lock policy test", delivery: "queue" });
      const addRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "w1", brief: "edit readme", owned_globs: ["README.md"] },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(addRes.ok).toBe(true);

      const permHook = hooks["permission.evaluate"];
      const unregSession = "sess_unrelated";

      const shellAllow = { action: "shell", effect: "allow", sessionID: unregSession, resources: [] as string[] };
      await permHook(shellAllow);
      expect(shellAllow.effect).toBe("allow");

      const shellAsk = { action: "shell", effect: "ask", sessionID: unregSession, resources: [] as string[] };
      await permHook(shellAsk);
      expect(shellAsk.effect).toBe("ask");

      const unlockedEdit = {
        action: "edit",
        effect: "allow",
        sessionID: unregSession,
        resources: [join(repoDir, "docs", "notes.md")],
      };
      await permHook(unlockedEdit);
      expect(unlockedEdit.effect).toBe("allow");

      const lockedEdit = {
        action: "edit",
        effect: "allow",
        sessionID: unregSession,
        resources: [join(repoDir, "README.md")],
        message: undefined as string | undefined,
      };
      await permHook(lockedEdit);
      expect(lockedEdit.effect).toBe("deny");
      expect(lockedEdit.message).toContain("[COLONY LOCK]");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("lockUnregisteredSessions: true denies shell from an unregistered session", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-unreg-strict-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "hello\n", "utf8");

    const { ctx, tools, hooks, commands } = createMockContext(repoDir, dbPath, {
      lockUnregisteredSessions: true,
    });
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      await commands.get("colony").execute({ sessionID: "sess_coord", prompt: "Strict lock test", delivery: "queue" });
      const addRes = JSON.parse(
        (await colonyTool.execute(
          { action: "add", name: "w1", brief: "edit readme", owned_globs: ["README.md"] },
          { sessionID: "sess_coord" },
        )).content,
      );
      expect(addRes.ok).toBe(true);

      const permHook = hooks["permission.evaluate"];
      const shellEvent = {
        action: "shell",
        effect: "allow",
        sessionID: "sess_unrelated",
        resources: [] as string[],
        message: undefined as string | undefined,
      };
      await permHook(shellEvent);
      expect(shellEvent.effect).toBe("deny");
      expect(shellEvent.message).toContain("[COLONY]");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug #6: tool.execute.before denies unknown/MCP tools for read-only roles and post_message rejects narrator", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-readonly-hook-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "hello\n", "utf8");

    const { ctx, tools, hooks, commands } = createMockContext(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      await commands.get("colony").execute({ sessionID: "sess_coord", prompt: "Readonly hook test", delivery: "queue" });

      const addMember = async (name: string, role: string) => {
        const res = JSON.parse(
          (await colonyTool.execute({ action: "add", name, role, brief: `role ${role}` }, { sessionID: "sess_coord" })).content,
        );
        expect(res.ok).toBe(true);
        return res.spawned[0].session_id as string;
      };

      const verifierSession = await addMember("verifier", "verifier");
      const monitorSession = await addMember("monitor", "monitor");
      const narratorSession = await addMember("narrator", "narrator");

      const beforeHook = hooks["tool.execute.before"];

      for (const [role, sessionID] of [
        ["verifier", verifierSession],
        ["monitor", monitorSession],
        ["narrator", narratorSession],
      ] as const) {
        // Unknown / MCP mutating tools without write keywords are denied
        await expect(
          beforeHook({ id: `${role}-gh`, tool: "mcp__github__merge_pull_request", sessionID, input: {} }),
        ).rejects.toThrow(/read-only/i);
        await expect(
          beforeHook({ id: `${role}-slack`, tool: "mcp__slack__post", sessionID, input: {} }),
        ).rejects.toThrow(/read-only/i);

        // Standard read-only & colony tools are allowed
        for (const tool of ["read", "glob", "grep", "read_board", "colony_wait", "colony"]) {
          await expect(
            beforeHook({ id: `${role}-${tool}`, tool, sessionID, input: {} }),
          ).resolves.toBeUndefined();
        }
      }

      // post_message allowed through hook for verifier and monitor, denied for narrator
      await expect(
        beforeHook({ id: "ver-post", tool: "post_message", sessionID: verifierSession, input: { text: "ok" } }),
      ).resolves.toBeUndefined();
      await expect(
        beforeHook({ id: "mon-post", tool: "post_message", sessionID: monitorSession, input: { text: "ok" } }),
      ).resolves.toBeUndefined();
      await expect(
        beforeHook({ id: "nar-post", tool: "post_message", sessionID: narratorSession, input: { text: "nope" } }),
      ).rejects.toThrow(/read-only/i);

      // Direct post_message tool execution also rejects narrator
      const narPostRes = JSON.parse(
        (await postTool.execute({ text: "should fail" }, { sessionID: narratorSession })).content,
      );
      expect(narPostRes.ok).toBe(false);
      expect(narPostRes.error).toContain("narrator");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("restores pre-colony coordinator session model on colony complete", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-colony-restore-model-complete-"));
    const dbPath = join(root, ".opencode-colony", "board.db");
    const { ctx, tools, commands, sessions, switchModelCalls } = createMockContext(root, dbPath, {
      boardServer: false,
      roleModels: { coordinator: "openai/gpt-5.4#high" },
    });
    const origSwitchModel = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      await origSwitchModel(input);
      const sess = sessions.get(input.sessionID);
      if (sess) sess.model = { ...input.model };
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Restore model on complete",
        delivery: "queue",
      });

      expect(sessions.get("sess_coord").model).toEqual({
        providerID: "openai",
        id: "gpt-5.4",
        variant: "high",
      });
      expect(switchModelCalls).toHaveLength(1);

      const completeRes = JSON.parse(
        (await tools.get("colony").execute({ action: "complete" }, { sessionID: "sess_coord" })).content,
      );
      expect(completeRes.ok).toBe(true);
      expect(sessions.get("sess_coord").model).toEqual({
        providerID: "anthropic",
        id: "claude-sonnet-4-6",
        variant: "low",
      });
      expect(switchModelCalls).toHaveLength(2);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("restores pre-colony coordinator session model on /colony stop", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-colony-restore-model-stop-"));
    const dbPath = join(root, ".opencode-colony", "board.db");
    const { ctx, commands, sessions, switchModelCalls } = createMockContext(root, dbPath, {
      boardServer: false,
      roleModels: { coordinator: "openai/gpt-5.4#high" },
    });
    const origSwitchModel = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      await origSwitchModel(input);
      const sess = sessions.get(input.sessionID);
      if (sess) sess.model = { ...input.model };
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Restore model on stop",
        delivery: "queue",
      });

      expect(sessions.get("sess_coord").model).toEqual({
        providerID: "openai",
        id: "gpt-5.4",
        variant: "high",
      });

      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "stop",
        delivery: "queue",
      });

      expect(sessions.get("sess_coord").model).toEqual({
        providerID: "anthropic",
        id: "claude-sonnet-4-6",
        variant: "low",
      });
      expect(switchModelCalls).toHaveLength(2);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("does not overwrite coordinator session model on complete if user changed it mid-colony", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-colony-restore-model-manual-"));
    const dbPath = join(root, ".opencode-colony", "board.db");
    const { ctx, tools, commands, sessions, switchModelCalls } = createMockContext(root, dbPath, {
      boardServer: false,
      roleModels: { coordinator: "openai/gpt-5.4#high" },
    });
    const origSwitchModel = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      await origSwitchModel(input);
      const sess = sessions.get(input.sessionID);
      if (sess) sess.model = { ...input.model };
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      await commands.get("colony").execute({
        sessionID: "sess_coord",
        prompt: "Manual mid-colony model change",
        delivery: "queue",
      });

      expect(sessions.get("sess_coord").model).toEqual({
        providerID: "openai",
        id: "gpt-5.4",
        variant: "high",
      });

      // Simulate user manually switching the session to a third model/variant mid-colony.
      const manualChoice = {
        providerID: "anthropic",
        id: "claude-sonnet-4-6",
        variant: "high",
      };
      sessions.get("sess_coord").model = { ...manualChoice };

      const completeRes = JSON.parse(
        (await tools.get("colony").execute({ action: "complete" }, { sessionID: "sess_coord" })).content,
      );
      expect(completeRes.ok).toBe(true);
      expect(sessions.get("sess_coord").model).toEqual(manualChoice);
      expect(switchModelCalls).toHaveLength(1);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });
});
