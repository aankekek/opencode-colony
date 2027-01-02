import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import colonyRuntimePlugin from "../index.js";
import { parseQuotaRetryDelayMs } from "../src/runtime/plugin.js";
import { buildSortedModelOptions, resolveRecommendedRoleModels } from "../gui/recommended_models.js";
import { buildVerificationIncompleteNudge, findUnansweredMentionTarget, hasFreshVerifierPass } from "../src/runtime/monitor.js";
import { parseMentionsFromText } from "../src/core/mentions.js";
import { buildMemberOpeningPrompt, COORDINATOR_PROTOCOL } from "../src/core/prompts.js";
import { validateChannelName, validateMemberName } from "../src/core/security.js";
import { parseVerifierVerdict } from "../src/core/verdict.js";
import { cleanupMemberWorkspace, DIRCOPY_MARKER_FILE, provisionMemberWorkspace } from "../src/workspace/workspace.js";
import { openSqliteDatabase, ColonyBoardDB, isColonyReady, WorkspaceConflictError } from "../src/storage/db.js";
import { initializeColonySchema } from "../src/storage/schema.js";
import { registerColonyCommands } from "../src/runtime/commands.js";
import { createSessionLifecycleCoordinator } from "../src/runtime/session-lifecycle.js";
import { registerPolicyHooks } from "../src/runtime/hooks.js";
import { createWakeController } from "../src/runtime/wake.js";

function createHarness(repoDir: string, dbPath: string) {
  const tools = new Map<string, any>();
  const sessions = new Map<string, any>();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const eventQueue: any[] = [];
  let resolveNextEvent: ((ev: IteratorResult<any>) => void) | null = null;
  let seq = 1;

  function pushEvent(ev: any) {
    if (resolveNextEvent) {
      const r = resolveNextEvent;
      resolveNextEvent = null;
      r({ value: ev, done: false });
    } else {
      eventQueue.push(ev);
    }
  }

  sessions.set("sess_coord", {
    id: "sess_coord",
    model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
  });

  const ctx: any = {
    location: { directory: repoDir },
    options: { dbPath, boardServer: false },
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
    _interrupted: [] as string[],
    _switched: [] as Array<{ sessionID: string; model: any }>,
    tool: {
      async transform(fn: Function) {
        fn({
          add(def: any) {
            tools.set(def.name, def);
          },
        });
      },
      async hook() {},
    },
    command: {
      async transform(fn: Function) {
        const cmds = new Map<string, any>();
        fn({
          add(def: any) {
            cmds.set(def.name, def);
          },
        });
        (ctx as any)._cmds = cmds;
      },
    },
    rpc: {
      async register(_def: unknown, handlers: Record<string, any>) {
        const events: Array<{ event: string; payload: any }> = [];
        (ctx as any)._rpcEvents = events;
        (ctx as any)._rpcHandlers = handlers;
        return {
          events: {
            async emit(event: string, payload: any) {
              events.push({ event, payload });
            },
          },
          dispose() {},
        };
      },
    },
    permission: { async hook() {} },
    session: {
      async create(input: any) {
        if ((ctx as any)._slowCreate) await new Promise((resolve) => setTimeout(resolve, 25));
        if ((ctx as any)._slowVerifierCreate && String(input.title).includes("@verifier")) {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        const id = `sess_${seq++}`;
        sessions.set(id, { id, ...input });
        return { id };
      },
      async move(input: { sessionID: string; directory: string }) {
        const existing = sessions.get(input.sessionID);
        if (existing) existing.location = { directory: input.directory };
      },
      async get({ sessionID }: { sessionID: string }) {
        return sessions.get(sessionID);
      },
      async update() {},
      async prompt(input: { sessionID: string; text: string }) {
        prompts.push({ sessionID: input.sessionID, text: input.text });
      },
      async interrupt({ sessionID }: { sessionID: string }) {
        (ctx as any)._interrupted.push(sessionID);
      },
      async synthetic() {},
      async switchModel(input: { sessionID: string; model: any }) {
        (ctx as any)._switched.push(input);
      },
      async hook() {},
    },
    event: {
      subscribe({ signal }: { signal?: AbortSignal } = {}) {
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal?.aborted) {
              if (eventQueue.length > 0) {
                yield eventQueue.shift();
                continue;
              }
              const next = await new Promise<IteratorResult<any>>((resolve) => {
                resolveNextEvent = resolve;
                signal?.addEventListener(
                  "abort",
                  () => {
                    if (resolveNextEvent === resolve) resolveNextEvent = null;
                    resolve({ value: undefined, done: true });
                  },
                  { once: true },
                );
              });
              if (next.done) break;
              yield next.value;
            }
          },
        };
      },
    },
  };

  return { ctx, tools, prompts, pushEvent };
}

async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!(await condition())) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ settled: true; value?: T; error?: unknown } | { settled: false }> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (result: { settled: true; value?: T; error?: unknown } | { settled: false }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ settled: false }), timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => finish({ settled: true, value }),
      (error) => finish({ settled: true, error }),
    );
  });
}

async function withRawDb<T>(
  dbPath: string,
  dir: string,
  fn: (raw: any, inspector: ColonyBoardDB) => T | Promise<T>,
): Promise<T> {
  const raw = await openSqliteDatabase(dbPath);
  try {
    const inspector = new ColonyBoardDB(raw, dir);
    return await fn(raw, inspector);
  } finally {
    raw.close();
  }
}

describe("Concurrency, State & Contract Audit Regressions", () => {
  test("parallel add calls serialize plan-unit assignment", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-parallel-add-plan-"));
    const repoDir = join(root, "repo");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools, prompts } = createHarness(repoDir, join(root, "data", "board.db"));
    (ctx as any)._slowCreate = true;
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      await colonyTool.execute({ action: "plan", tasks: ["Unit A", "Unit B"] }, { sessionID: "sess_coord" });
      const results = await Promise.all([
        colonyTool.execute({ action: "add", name: "w1", brief: "Work" }, { sessionID: "sess_coord" }),
        colonyTool.execute({ action: "add", name: "w2", brief: "Work" }, { sessionID: "sess_coord" }),
      ]);
      const parsed = results.map((result: any) => JSON.parse(result.content));
      expect(parsed.every((result: any) => result.ok)).toBe(true);
      const snapshot = await (ctx as any)._rpcHandlers.getColonySnapshot({ sessionId: "sess_coord" });
      const workerStates = snapshot.members.filter((member: any) => ["w1", "w2"].includes(member.name));
      expect(workerStates.map((member: any) => member.state)).toEqual(["working", "working"]);
      const assignmentTexts = parsed.flatMap((result: any) => result.spawned)
        .map((worker: any) => worker.session_id)
        .map((sessionId: string) => prompts.find((prompt) => prompt.sessionID === sessionId)?.text ?? "");
      expect(assignmentTexts.some((text) => text.includes("Assigned unit: Unit A"))).toBe(true);
      expect(assignmentTexts.some((text) => text.includes("Assigned unit: Unit B"))).toBe(true);
    } finally {
      await cleanup();
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("parallel add calls enforce maxWorkers cap", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-parallel-add-cap-"));
    const repoDir = join(root, "repo");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools } = createHarness(repoDir, join(root, "data", "board.db"));
    ctx.options.maxWorkers = 1;
    (ctx as any)._slowCreate = true;
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      await colonyTool.execute({ action: "title", title: "Parallel cap" }, { sessionID: "sess_coord" });
      const results = await Promise.all([
        colonyTool.execute({ action: "add", name: "w1", brief: "Work" }, { sessionID: "sess_coord" }),
        colonyTool.execute({ action: "add", name: "w2", brief: "Work" }, { sessionID: "sess_coord" }),
      ]);
      const parsed = results.map((result: any) => JSON.parse(result.content));
      expect(parsed.filter((result: any) => result.ok)).toHaveLength(1);
      const rejected = parsed.find((result: any) => !result.ok);
      expect(rejected.error).toContain("Worker cap 1 reached");
      const snapshot = await (ctx as any)._rpcHandlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snapshot.members.filter((member: any) => member.role === "worker" && member.track_status === "open")).toHaveLength(1);
    } finally {
      await cleanup();
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("C1, C2/C3, C4, C5, K3, and coordinator wake-spam suppression", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-audit-reg-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const readTool = tools.get("read_board");
      const waitTool = tools.get("colony_wait");

      // C1: n>1 + owned_globs in inherit mode fails upfront with 0 partial shards
      const badShards = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w", n: 3, brief: "work", owned_globs: ["src/**"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(badShards.ok).toBe(false);
      expect(badShards.error).toContain("owned_globs");

      // C3: spawning a member delivers ONLY 1 prompt (the opening prompt, NOT a wake-up)
      const addW1 = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w1", brief: "Do task 1", channels: ["main"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addW1.ok).toBe(true);
      const w1Sess = addW1.spawned[0].session_id as string;
      const w1Prompts = prompts.filter((p) => p.sessionID === w1Sess);
      expect(w1Prompts.length).toBe(1);
      expect(w1Prompts[0].text).not.toContain("[COLONY BOARD WAKE-UP");

      // Coordinator wake suppression: posting @coordinator when not parked sends 0 prompts to sess_coord
      await postTool.execute({ text: "@coordinator [done] finished" }, { sessionID: w1Sess });
      const coordPrompts = prompts.filter((p) => p.sessionID === "sess_coord");
      expect(coordPrompts.length).toBe(0);

      // C4: two concurrent colony_wait calls from the same session settle the first cleanly
      const wait1Promise = waitTool.execute({ mentions_only: true }, { sessionID: w1Sess });
      const wait2Promise = waitTool.execute({ mentions_only: true }, { sessionID: w1Sess });
      const wait1Res = JSON.parse((await wait1Promise).content);
      expect(wait1Res.woken).toBe(false);
      await postTool.execute({ text: "@w1 wake up" }, { sessionID: "sess_coord" });
      const wait2Res = JSON.parse((await wait2Promise).content);
      expect(wait2Res.woken).toBe(true);

      // C5 & K3: create #dev channel, post @w1 in #dev (w1 is only in #main) -> no wake, no leak
      await colonyTool.execute({ action: "channel", op: "create", channel: "dev", topic: "dev" }, { sessionID: "sess_coord" });
      const beforePrompts = prompts.filter((p) => p.sessionID === w1Sess).length;
      await postTool.execute({ channel: "dev", text: "@w1 secret dev msg" }, { sessionID: "sess_coord" });
      await postTool.execute({ channel: "main", text: "public main msg" }, { sessionID: "sess_coord" });
      const afterPrompts = prompts.filter((p) => p.sessionID === w1Sess).length;
      expect(afterPrompts).toBe(beforePrompts);

      // K3: w2 subscribed to main+dev; reading channel:"main" must NOT skip unread #dev post
      const addW2 = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w2", brief: "Do task 2", channels: ["main", "dev"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      if (!addW2.ok) throw new Error(`addW2 failed: ${addW2.error}`);
      const w2Sess = addW2.spawned[0].session_id as string;
      await postTool.execute({ channel: "dev", text: "dev msg for w2" }, { sessionID: "sess_coord" });
      await postTool.execute({ channel: "main", text: "main msg for w2" }, { sessionID: "sess_coord" });
      const mainRead = JSON.parse((await readTool.execute({ channel: "main", since: 0 }, { sessionID: w2Sess })).content);
      expect(mainRead.posts.some((p: any) => p.text === "main msg for w2")).toBe(true);
      const devRead = JSON.parse((await readTool.execute({ channel: "dev" }, { sessionID: w2Sess })).content);
      expect(devRead.posts.some((p: any) => p.text === "dev msg for w2")).toBe(true);

      // Verify RPC events were emitted for lifecycle transitions
      const rpcEvents = (ctx as any)._rpcEvents as Array<{ event: string; payload: any }>;
      expect(rpcEvents.some((e) => e.payload?.reason === "colony_created")).toBe(true);
      expect(rpcEvents.some((e) => e.payload?.reason === "member_spawned")).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("/colony slash command immediately initializes colony and emits colony_created", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-cmd-init-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      const colonyCmd = (ctx as any)._cmds.get("colony");
      expect(colonyCmd).toBeDefined();
      await colonyCmd.execute({
        sessionID: "sess_coord",
        prompt: { text: "Build feature X\nwith tests" },
        delivery: "queue",
      });

      const colonyTool = tools.get("colony");
      const statusRes = JSON.parse((await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content);
      expect(statusRes.ok).toBe(true);
      expect(statusRes.colony?.status).toBe("running");
      expect(statusRes.colony?.title).toBe("Build feature X");

      const rpcEvents = (ctx as any)._rpcEvents as Array<{ event: string; payload: any }>;
      expect(rpcEvents.some((e) => e.payload?.reason === "colony_created")).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("setRoleModel interrupts working worker, switches model, and reruns task mid-colony", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-role-switch-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    let capturedCreateInput: any = null;
    const origCreate = ctx.session.create;
    ctx.session.create = async (input: any) => {
      capturedCreateInput = input;
      return await origCreate(input);
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      const colonyTool = tools.get("colony");
      const addRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "coder", brief: "Implement feature Z" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addRes.ok).toBe(true);
      const coderSess = addRes.spawned[0].session_id as string;

      // Worker session sets parentID so member clicks open in the subagent temporary tab
      expect(capturedCreateInput.parentID).toBe("sess_coord");

      const handlers = (ctx as any)._rpcHandlers;
      const roleCfg = await handlers.getRoleConfig({ sessionId: "sess_coord" });
      expect(roleCfg.models.length).toBe(2);

      const promptsBefore = prompts.filter((p) => p.sessionID === coderSess).length;
      const switchRes = await handlers.setRoleModel({
        role: "worker",
        model: "openai/gpt-5.4#high",
        sessionId: "sess_coord",
      });

      expect(switchRes.ok).toBe(true);
      expect(switchRes.model).toBe("openai/gpt-5.4#high");
      expect(switchRes.switchedMembers).toContain("coder");
      expect(switchRes.rerunMembers).toContain("coder");
      expect((ctx as any)._interrupted).toContain(coderSess);
      expect((ctx as any)._switched.some((s: any) => s.sessionID === coderSess && s.model.id === "gpt-5.4")).toBe(true);

      const promptsAfter = prompts.filter((p) => p.sessionID === coderSess);
      expect(promptsAfter.length).toBe(promptsBefore + 1);
      expect(promptsAfter[promptsAfter.length - 1].text).toContain("COLONY MODEL SWITCHED");
      expect(promptsAfter[promptsAfter.length - 1].text).toContain("Implement feature Z");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("post_message [done]/PASS, session.status events, and zero-spam instant coordinator completion handoff", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fast-handoff-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;
      const rpcEvents = (ctx as any)._rpcEvents as Array<{ event: string; payload: any }>;

      const addWorker = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature A" }, { sessionID: "sess_coord" })).content,
      );
      const addVerifier = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "verifier", role: "verifier", brief: "Verify feature A" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      const w1Sess = addWorker.spawned[0].session_id as string;
      const verSess = addVerifier.spawned[0].session_id as string;

      // Worker finishes -> immediately waiting + track_status=done + emits member_state
      await postTool.execute({ text: "[done] @verifier please check feature A" }, { sessionID: w1Sess });
      let snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const w1Snap = snap.members.find((m: any) => m.name === "w1");
      expect(w1Snap.state).toBe("waiting");
      expect(w1Snap.track_status).toBe("done");
      expect(rpcEvents.some((e) => e.payload?.reason === "member_state" && e.payload?.handle === "w1")).toBe(true);

      // While @coordinator is still working, coordinator gets 0 handoff prompts
      expect(prompts.filter((p) => p.sessionID === "sess_coord").length).toBe(0);

      // Verifier reads worker's [done] handoff and finishes with PASS -> verifier transitions to waiting immediately
      await tools.get("read_board").execute({}, { sessionID: verSess });
      await postTool.execute({ text: "@coordinator PASS all checks green" }, { sessionID: verSess });
      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verSnap = snap.members.find((m: any) => m.name === "verifier");
      expect(verSnap.state).toBe("waiting");
      expect(verSnap.track_status).toBe("done");
      expect(prompts.filter((p) => p.sessionID === "sess_coord").length).toBe(0);

      // Test session.status busy -> idle on verifier & idle on coordinator
      pushEvent({ type: "session.status", data: { sessionID: verSess, status: { type: "busy" } } });
      await new Promise((r) => setTimeout(r, 25));
      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.find((m: any) => m.name === "verifier").state).toBe("working");

      pushEvent({ type: "session.status", data: { sessionID: verSess, status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 25));
      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.find((m: any) => m.name === "verifier").state).toBe("waiting");

      // Now @coordinator finishes its turn -> session.status idle wakes coordinator ONCE cleanly!
      pushEvent({ type: "session.status", data: { sessionID: "sess_coord", status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 40));

      const coordPrompts = prompts.filter((p) => p.sessionID === "sess_coord");
      expect(coordPrompts.length).toBe(1);
      expect(coordPrompts[0].text).not.toContain("[COLONY BOARD WAKE-UP");
      expect(coordPrompts[0].text).toContain("All colony members finished");

      // Duplicate session.idle event MUST NOT re-wake coordinator for the same post
      pushEvent({ type: "session.idle", data: { sessionID: "sess_coord" } });
      await new Promise((r) => setTimeout(r, 25));
      expect(prompts.filter((p) => p.sessionID === "sess_coord").length).toBe(1);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("role-model persistence to role-models.json survives plugin restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-role-persist-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const h1 = createHarness(repoDir, dbPath);
    const cleanup1 = (await colonyRuntimePlugin.setup(h1.ctx)) as () => Promise<void>;
    try {
      const handlers1 = (h1.ctx as any)._rpcHandlers;
      const res = await handlers1.setRoleModel({ role: "worker", model: "openai/gpt-5.4#high" });
      expect(res.ok).toBe(true);
      expect(existsSync(join(root, "data", "role-models.json"))).toBe(true);
    } finally {
      await cleanup1();
    }

    const h2 = createHarness(repoDir, dbPath);
    const cleanup2 = (await colonyRuntimePlugin.setup(h2.ctx)) as () => Promise<void>;
    try {
      const handlers2 = (h2.ctx as any)._rpcHandlers;
      const cfg = await handlers2.getRoleConfig({});
      expect(cfg.roleModels.worker).toBe("openai/gpt-5.4#high");
    } finally {
      await cleanup2();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("buildSortedModelOptions sorts A-Z and resolveRecommendedRoleModels picks expected defaults", () => {
    const catalog = [
      { providerID: "zeta", id: "z-model", variants: ["low"] },
      { providerID: "opencode-go", id: "iceman-contributor-free", variants: ["fast"] },
      { providerID: "opencode-go", id: "deepseek-v4.1-flash", variants: ["low", "high", "max"] },
      { providerID: "opencode-go", id: "muse-ember-1.1", variants: ["high", "max"] },
      { providerID: "alpha", id: "a-model", variants: [] },
    ];

    const sorted = buildSortedModelOptions(catalog);
    const labels = sorted.map((o) => o.label);
    const expected = [...labels].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }));
    expect(labels).toEqual(expected);

    const rec = resolveRecommendedRoleModels(catalog);
    expect(rec.coordinator).toBe("opencode-go/deepseek-v4.1-flash#high");
    expect(rec.worker).toBe("opencode-go/muse-ember-1.1#max");
    expect(rec.verifier).toBe("opencode-go/deepseek-v4.1-flash#max");
    expect(rec.monitor).toBe("opencode-go/iceman-contributor-free");

    const manualOpts = buildSortedModelOptions(catalog, undefined, rec.worker);
    expect(manualOpts[0].spec).toBe(rec.worker);
    expect(manualOpts[0].isRecommended).toBe(true);
  });

  test("resolveRecommendedRoleModels prefers exact id match over earlier fast/free variants", () => {
    const catalog = [
      { providerID: "opencode-go", id: "deepseek-v4.1-flash-fast", name: "DeepSeek V4.1 Flash", variants: ["high", "max"] },
      { providerID: "opencode-go", id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash", variants: ["high", "max"] },
      { providerID: "opencode-go", id: "deepseek-v4.1-flash", variants: ["low", "high", "max"] },
      { providerID: "opencode-go", id: "muse-ember-1.1", variants: ["high", "max"] },
      { providerID: "opencode-go", id: "iceman-contributor-free" },
    ];

    const rec = resolveRecommendedRoleModels(catalog);
    expect(rec.coordinator).toBe("opencode-go/deepseek-v4.1-flash#high");
    expect(rec.verifier).toBe("opencode-go/deepseek-v4.1-flash#max");
    expect(rec.worker).toBe("opencode-go/muse-ember-1.1#max");
    expect(rec.monitor).toBe("opencode-go/iceman-contributor-free");
  });

  test("A: no verifier + worker [done] auto-spawns verifier, no coordinator complete handoff", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-auto-v-a-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature A" }, { sessionID: "sess_coord" })).content,
      );
      expect(addW1.ok).toBe(true);
      const w1Sess = addW1.spawned[0].session_id as string;

      await postTool.execute({ text: "[done] finished feature A" }, { sessionID: w1Sess });

      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifiers = snap.members.filter((m: any) => m.role === "verifier");
      expect(verifiers.length).toBe(1);
      expect(verifiers[0].name).toBe("verifier");
      expect(verifiers[0].state).toBe("working");

      const verSess = verifiers[0].session_id as string;
      const verPrompts = prompts.filter((p) => p.sessionID === verSess);
      expect(verPrompts.length).toBeGreaterThan(0);
      expect(verPrompts.some((p) => /Verify/i.test(p.text))).toBe(true);

      const coordPrompts = prompts.filter((p) => p.sessionID === "sess_coord");
      expect(coordPrompts.some((p) => /All colony members finished/i.test(p.text))).toBe(false);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("B: existing idle verifier + worker [done] without mention wakes verifier with [verify], no duplicate", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-auto-v-b-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature B" }, { sessionID: "sess_coord" })).content,
      );
      const addVer = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "verifier", role: "verifier", brief: "Verify feature B" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addW1.ok).toBe(true);
      expect(addVer.ok).toBe(true);
      const w1Sess = addW1.spawned[0].session_id as string;
      const verSess = addVer.spawned[0].session_id as string;

      pushEvent({ type: "session.status", data: { sessionID: verSess, status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 30));
      let snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.find((m: any) => m.name === "verifier").state).toBe("waiting");

      const promptsBefore = prompts.filter((p) => p.sessionID === verSess).length;
      await postTool.execute({ text: "[done] finished feature B" }, { sessionID: w1Sess });

      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifiers = snap.members.filter((m: any) => m.role === "verifier");
      expect(verifiers.length).toBe(1);
      expect(verifiers[0].state).toBe("working");

      const verPrompts = prompts.filter((p) => p.sessionID === verSess);
      expect(verPrompts.length).toBeGreaterThan(promptsBefore);
      expect(verPrompts.some((p) => /\[verify\]/i.test(p.text))).toBe(true);

      const coordPrompts = prompts.filter((p) => p.sessionID === "sess_coord");
      expect(coordPrompts.some((p) => /All colony members finished/i.test(p.text))).toBe(false);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("C: idle re-entry does not duplicate verifier spawn/request per head seq", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-auto-v-c-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature C" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;
      await postTool.execute({ text: "[done] finished feature C" }, { sessionID: w1Sess });

      let snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.filter((m: any) => m.role === "verifier").length).toBe(1);
      const headAfterSpawn = snap.head as number;

      pushEvent({ type: "session.status", data: { sessionID: "sess_coord", status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 30));
      pushEvent({ type: "session.idle", data: { sessionID: "sess_coord" } });
      await new Promise((r) => setTimeout(r, 30));

      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.filter((m: any) => m.role === "verifier").length).toBe(1);

      await postTool.execute({ text: "[done] still done feature C" }, { sessionID: w1Sess });
      await new Promise((r) => setTimeout(r, 10));
      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.filter((m: any) => m.role === "verifier").length).toBe(1);
      expect(snap.head).toBeGreaterThanOrEqual(headAfterSpawn);

      const verifierPosts = snap.board_posts.filter(
        (p: any) => /\[verify\]/i.test(p.body) && p.author === "coordinator",
      );
      expect(verifierPosts.length).toBeLessThanOrEqual(1);
      void prompts;
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug 10: overlapping worker [done] posts share one in-flight verifier spawn", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-auto-v-race-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;
      const addW = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW.spawned[0].session_id as string;

      // Make the coordinator eligible for a handoff while the auto-spawn is pending.
      pushEvent({ type: "session.idle", data: { sessionID: "sess_coord" } });
      await new Promise((resolve) => setTimeout(resolve, 30));
      (ctx as any)._slowVerifierCreate = true;

      await Promise.all([
        postTool.execute({ text: "[done] finished feature" }, { sessionID: w1Sess }),
        postTool.execute({ text: "[done] finished feature again" }, { sessionID: w1Sess }),
      ]);

      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.filter((m: any) => m.role === "verifier").length).toBe(1);
      expect(
        prompts.filter((p) => p.sessionID === "sess_coord" && p.text.includes("Verification is NOT done: no verifier PASS yet")),
      ).toHaveLength(0);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("D: verifier PASS after auto-spawn hands complete to coordinator", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-auto-v-d-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature D" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;
      await postTool.execute({ text: "[done] finished feature D" }, { sessionID: w1Sess });

      let snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifier = snap.members.find((m: any) => m.role === "verifier");
      expect(verifier).toBeDefined();
      const verSess = verifier.session_id as string;

      await postTool.execute({ text: "@coordinator PASS all checks green" }, { sessionID: verSess });
      pushEvent({ type: "session.status", data: { sessionID: "sess_coord", status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 40));

      const coordPrompts = prompts.filter((p) => p.sessionID === "sess_coord");
      expect(coordPrompts.length).toBe(1);
      expect(coordPrompts[0].text).toContain("complete");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("E: autoSpawnVerifier false disables auto verifier, handoff notes missing verification", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-auto-v-e-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    (ctx as any).options.autoSpawnVerifier = false;
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature E" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;
      await postTool.execute({ text: "[done] finished feature E" }, { sessionID: w1Sess });

      let snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.filter((m: any) => m.role === "verifier").length).toBe(0);

      pushEvent({ type: "session.status", data: { sessionID: "sess_coord", status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 40));

      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.filter((m: any) => m.role === "verifier").length).toBe(0);

      const coordPrompts = prompts.filter((p) => p.sessionID === "sess_coord");
      expect(coordPrompts.length).toBe(1);
      expect(coordPrompts[0].text).toMatch(/Verification is NOT done|verification.*missing/i);
      expect(coordPrompts[0].text).toMatch(/verifier/i);
      expect(coordPrompts[0].text).not.toContain("All colony members finished");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("F: monitor stall after verifier PASS nudges coordinator, not verifier, and does not re-trigger [verify]", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-no-reverify-mon-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 40;
    (ctx as any).options.monitorIntervalMs = 20;
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const readTool = tools.get("read_board");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature F" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;
      await postTool.execute({ text: "[done] finished feature F" }, { sessionID: w1Sess });

      let snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifier = snap.members.find((m: any) => m.role === "verifier");
      expect(verifier).toBeDefined();
      const verSess = verifier.session_id as string;

      await postTool.execute({ text: "@coordinator PASS all checks green" }, { sessionID: verSess });
      // Coordinator reads the PASS post and goes idle without completing yet
      await readTool.execute({ since: 0 }, { sessionID: "sess_coord" });
      pushEvent({ type: "session.status", data: { sessionID: "sess_coord", status: { type: "idle" } } });

      // Wait for monitor to fire at least once
      await new Promise((r) => setTimeout(r, 120));

      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.filter((m: any) => m.role === "verifier").length).toBe(1);

      const monitorPosts = snap.board_posts.filter((p: any) => p.author === "monitor");
      expect(monitorPosts.length).toBeGreaterThanOrEqual(1);
      expect(monitorPosts[0].body).toContain("@coordinator");
      expect(monitorPosts[0].body).not.toContain("@verifier");

      const verifyPosts = snap.board_posts.filter((p: any) => /\[verify\]/i.test(p.body));
      expect(verifyPosts.length).toBe(0);
      void prompts;
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("G: worker PASS-acknowledgment after verifier PASS does not re-trigger [verify]", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-no-reverify-ack-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature G" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;
      await postTool.execute({ text: "[done] finished feature G" }, { sessionID: w1Sess });

      let snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifier = snap.members.find((m: any) => m.role === "verifier");
      const verSess = verifier.session_id as string;

      await postTool.execute({ text: "@coordinator PASS all checks green" }, { sessionID: verSess });
      await postTool.execute(
        { text: "[done] @coordinator — PASS acknowledged. No further action open on my side." },
        { sessionID: w1Sess },
      );

      pushEvent({ type: "session.status", data: { sessionID: "sess_coord", status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 40));

      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifyPosts = snap.board_posts.filter((p: any) => /\[verify\]/i.test(p.body));
      expect(verifyPosts.length).toBe(0);

      const coordPrompts = prompts.filter((p) => p.sessionID === "sess_coord");
      expect(coordPrompts.some((p) => p.text.includes("complete"))).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("H: substantive worker post after verifier PASS re-triggers [verify]", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-reverify-fix-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature H" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;
      await postTool.execute({ text: "[done] finished feature H" }, { sessionID: w1Sess });

      let snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifier = snap.members.find((m: any) => m.role === "verifier");
      const verSess = verifier.session_id as string;

      await postTool.execute({ text: "@coordinator PASS initial check" }, { sessionID: verSess });
      // Wait for verifier to be idle so it can be woken by [verify]
      pushEvent({ type: "session.status", data: { sessionID: verSess, status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 20));

      await postTool.execute({ text: "[done] fixed edge case in parser.ts" }, { sessionID: w1Sess });
      await new Promise((r) => setTimeout(r, 30));

      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifyPosts = snap.board_posts.filter((p: any) => /\[verify\]/i.test(p.body));
      expect(verifyPosts.length).toBe(1);
      void hasFreshVerifierPass;
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("I: double-load guard disposes previous active instance for the same dbPath", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-double-load-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const h1 = createHarness(repoDir, dbPath);
    let rpc1Disposed = false;
    const origRegister1 = h1.ctx.rpc.register;
    h1.ctx.rpc.register = async (def: any, handlers: any) => {
      const reg = await origRegister1(def, handlers);
      return {
        ...reg,
        dispose: () => {
          rpc1Disposed = true;
        },
      };
    };

    const cleanup1 = (await colonyRuntimePlugin.setup(h1.ctx)) as () => Promise<void>;
    const h2 = createHarness(repoDir, dbPath);
    const cleanup2 = (await colonyRuntimePlugin.setup(h2.ctx)) as () => Promise<void>;

    try {
      expect(rpc1Disposed).toBe(true);
      const colonyTool2 = h2.tools.get("colony");
      const titleRes = JSON.parse(
        (await colonyTool2.execute({ action: "title", title: "Second Instance" }, { sessionID: "sess_coord" })).content,
      );
      expect(titleRes.ok).toBe(true);

      // Calling cleanup1 again must be a safe no-op
      await cleanup1();
      const statusRes = JSON.parse(
        (await colonyTool2.execute({ action: "status" }, { sessionID: "sess_coord" })).content,
      );
      expect(statusRes.colony.title).toBe("Second Instance");
    } finally {
      await cleanup2();
      await cleanup1();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("J: prompts align coordinator and worker rules with the auto-verifier gate", () => {
    expect(COORDINATOR_PROTOCOL).not.toContain("(or all worker tracks finish)");
    expect(COORDINATOR_PROTOCOL).toMatch(/Do not call `colony\{action:"complete"\}` until `@verifier` confirms `PASS`/);

    const workerPrompt = buildMemberOpeningPrompt({
      colonyId: "sw_test",
      name: "w1",
      role: "worker",
      brief: "Do work",
      workspaceMode: "inherit",
      workspaceDir: "/repo",
      ownedGlobs: [],
      channels: ["main"],
    });
    expect(workerPrompt).toContain("do not post acknowledgment replies");

    const verifierPrompt = buildMemberOpeningPrompt({
      colonyId: "sw_test",
      name: "verifier",
      role: "verifier",
      brief: "Verify work",
      workspaceMode: "inherit",
      workspaceDir: "/repo",
      ownedGlobs: [],
      channels: ["main"],
    });
    expect(verifierPrompt).not.toContain("do not post acknowledgment replies");
  });

  test("K: cleanup aborts parked colony_wait instead of hanging forever", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-wait-cleanup-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const waitTool = tools.get("colony_wait");

      await colonyTool.execute({ action: "title", title: "Wait Cleanup Test" }, { sessionID: "sess_coord" });
      const waitPromise = waitTool.execute({ since: 0, mentions_only: true }, { sessionID: "sess_coord" });
      await new Promise((r) => setTimeout(r, 20));

      await cleanup();
      const waitRes = JSON.parse((await waitPromise).content);
      expect(waitRes.woken).toBe(false);
      expect(waitRes.aborted).toBe(true);
      expect(waitRes.posts).toEqual([]);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("L: parked coordinator in colony_wait wakes when verifier posts PASS without @coordinator", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-wait-pass-wake-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const waitTool = tools.get("colony_wait");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature L" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;

      const coordWaitPromise = waitTool.execute({ since: 1, mentions_only: true }, { sessionID: "sess_coord" });
      await new Promise((r) => setTimeout(r, 20));

      await postTool.execute({ text: "[done] finished feature L" }, { sessionID: w1Sess });
      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifier = snap.members.find((m: any) => m.role === "verifier");
      expect(verifier).toBeDefined();

      // Verifier posts PASS without @coordinator mention
      await postTool.execute({ text: "PASS — all checks green" }, { sessionID: verifier.session_id });

      const waitRes = JSON.parse((await coordWaitPromise).content);
      expect(waitRes.woken).toBe(true);
      expect(waitRes.handoff).toContain('colony{action:"complete"}');
      expect(waitRes.posts.some((p: any) => p.author === verifier.name && p.text.includes("PASS"))).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("M: late colony_wait after PASS returns immediately with handoff, and markdown @mentions are parsed", async () => {
    const parsedMd = parseMentionsFromText("Done! **@coordinator** and `@verifier`—please check, cc user@example.com");
    expect(parsedMd.memberMentions).toEqual(["coordinator", "verifier"]);

    const root = mkdtempSync(join(tmpdir(), "colony-late-wait-pass-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const waitTool = tools.get("colony_wait");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature M" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;

      await postTool.execute({ text: "[done] finished feature M" }, { sessionID: w1Sess });
      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifier = snap.members.find((m: any) => m.role === "verifier");

      // Verifier posts PASS without @coordinator mention
      await postTool.execute({ text: "PASS — verified" }, { sessionID: verifier.session_id });

      const lateWaitRes = JSON.parse(
        (await waitTool.execute({ since: 1, mentions_only: true }, { sessionID: "sess_coord" })).content,
      );
      expect(lateWaitRes.woken).toBe(true);
      expect(lateWaitRes.handoff).toContain('colony{action:"complete"}');
      expect(lateWaitRes.posts.some((p: any) => p.text.includes("PASS"))).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("N: killed auto-spawned verifier is respawned on new completed work without duplicates", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-auto-v-n-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature N" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;

      await postTool.execute({ text: "[done] finished feature N" }, { sessionID: w1Sess });

      let snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      let liveVerifiers = snap.members.filter((m: any) => m.role === "verifier" && m.state !== "killed");
      expect(liveVerifiers.length).toBe(1);
      expect(liveVerifiers[0].name).toBe("verifier");

      // Kill the auto-spawned verifier before it posts PASS.
      const killRes = JSON.parse(
        (await colonyTool.execute({ action: "kill", name: "verifier" }, { sessionID: "sess_coord" })).content,
      );
      expect(killRes.ok).toBe(true);
      expect(killRes.killed).toContain("verifier");

      // New completed work must auto-verify again (previously blocked by the permanent Set).
      await postTool.execute({ text: "[done] finished feature N round 2" }, { sessionID: w1Sess });

      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      liveVerifiers = snap.members.filter((m: any) => m.role === "verifier" && m.state !== "killed");
      expect(liveVerifiers.length).toBe(1);
      expect(liveVerifiers[0].name).toBe("verifier-2");
      expect(snap.members.filter((m: any) => m.name === "verifier-2").length).toBe(1);

      // An extra idle event while verifier-2 is live must not duplicate it.
      pushEvent({ type: "session.status", data: { sessionID: w1Sess, status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 40));

      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.filter((m: any) => m.name === "verifier-2").length).toBe(1);
      expect(snap.members.filter((m: any) => m.role === "verifier").length).toBe(2);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("O: auto-verifier respawn attempts are bounded and hand off verification-missing", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-auto-v-o-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature O" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;

      const killVerifier = async (name: string) => {
        const res = JSON.parse(
          (await colonyTool.execute({ action: "kill", name }, { sessionID: "sess_coord" })).content,
        );
        expect(res.ok).toBe(true);
        expect(res.killed).toContain(name);
      };

      // Spawns 1..3, each killed before PASS, then one more completed-work post.
      await postTool.execute({ text: "[done] finished feature O round 1" }, { sessionID: w1Sess });
      await killVerifier("verifier");
      await postTool.execute({ text: "[done] finished feature O round 2" }, { sessionID: w1Sess });
      await killVerifier("verifier-2");
      await postTool.execute({ text: "[done] finished feature O round 3" }, { sessionID: w1Sess });
      await killVerifier("verifier-3");
      await postTool.execute({ text: "[done] finished feature O round 4" }, { sessionID: w1Sess });

      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifierMembers = snap.members.filter((m: any) => m.role === "verifier");
      expect(verifierMembers.map((m: any) => m.name)).toEqual(["verifier", "verifier-2", "verifier-3"]);
      expect(verifierMembers.every((m: any) => m.state === "killed")).toBe(true);
      expect(snap.members.filter((m: any) => m.role === "verifier" && m.state !== "killed").length).toBe(0);

      // Once the coordinator goes idle, it gets a verification-missing handoff, not completion.
      pushEvent({ type: "session.status", data: { sessionID: "sess_coord", status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 40));

      const coordPrompts = prompts.filter((p) => p.sessionID === "sess_coord");
      expect(coordPrompts.length).toBe(1);
      expect(coordPrompts[0].text).toMatch(/Verification is NOT done|verification.*(missing|incomplete)/i);
      expect(coordPrompts[0].text).toMatch(/verifier/i);
      expect(coordPrompts[0].text).not.toContain("All colony members finished");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("P: monitor stall without verifier PASS never invites completion", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-mon-no-pass-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 40;
    (ctx as any).options.monitorIntervalMs = 20;
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const readTool = tools.get("read_board");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Build feature P" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;
      await postTool.execute({ text: "[done] finished feature P" }, { sessionID: w1Sess });

      let snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifier = snap.members.find((m: any) => m.role === "verifier");
      expect(verifier).toBeDefined();

      // Kill the verifier before PASS so no live verifier remains.
      const killRes = JSON.parse(
        (await colonyTool.execute({ action: "kill", name: verifier.name }, { sessionID: "sess_coord" })).content,
      );
      expect(killRes.ok).toBe(true);

      // Coordinator catches up so the monitor does not take the "unread post" branch.
      await readTool.execute({ since: 0 }, { sessionID: "sess_coord" });

      await new Promise((r) => setTimeout(r, 120));

      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.filter((m: any) => m.role === "verifier" && m.state !== "killed").length).toBe(0);

      const monitorPosts = snap.board_posts.filter((p: any) => p.author === "monitor");
      expect(monitorPosts.length).toBeGreaterThanOrEqual(1);
      for (const p of monitorPosts) {
        expect(p.body).not.toContain('call colony{action:"complete"}');
        expect(p.body).not.toContain("call colony{action:'complete'}");
      }
      expect(monitorPosts[0].body).toContain("@coordinator");
      expect(monitorPosts[0].body).toContain("verifier");
      expect(monitorPosts[0].body).toContain("no live verifier");

      // Pure helper: both variants must describe the missing verification without inviting complete.
      const noVerifier = buildVerificationIncompleteNudge("sw_demo");
      expect(noVerifier).toContain("no live verifier");
      expect(noVerifier).not.toContain('call colony{action:"complete"}');
      expect(noVerifier).not.toContain("call colony{action:'complete'}");

      const stalledVerifier = buildVerificationIncompleteNudge("sw_demo", {
        name: "verifier-2",
        state: "stopped",
      } as any);
      expect(stalledVerifier).toContain("verifier-2");
      expect(stalledVerifier).toContain("stopped");
      expect(stalledVerifier).not.toContain("no live verifier");
      expect(stalledVerifier).not.toContain('call colony{action:"complete"}');
      expect(stalledVerifier).not.toContain("call colony{action:'complete'}");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Q: open plan units suppress auto-verifier and complete handoff when batch finishes", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-open-units-gate-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;

      await colonyTool.execute({ action: "title", title: "Batched Plan" }, { sessionID: "sess_coord" });
      await colonyTool.execute(
        { action: "plan", tasks: ["unit-1", "unit-2", "unit-3"] },
        { sessionID: "sess_coord" },
      );

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Do unit 1" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;

      await postTool.execute({ text: "[done] finished unit 1" }, { sessionID: w1Sess });
      pushEvent({ type: "session.status", data: { sessionID: "sess_coord", status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 40));

      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.filter((m: any) => m.role === "verifier").length).toBe(0);

      const coordPrompts = prompts.filter((p) => p.sessionID === "sess_coord");
      expect(coordPrompts.length).toBe(1);
      expect(coordPrompts[0].text).toContain("2 plan unit(s) still open");
      expect(coordPrompts[0].text).not.toContain('colony{action:"complete"}');
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("R: setRoleModel with unchanged model does not interrupt or rerun a working worker", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-noop-role-switch-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const handlers = (ctx as any)._rpcHandlers;

      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "coder", brief: "Keep running" }, { sessionID: "sess_coord" }))
          .content,
      );
      const coderSess = addRes.spawned[0].session_id as string;
      const promptsBefore = prompts.filter((p) => p.sessionID === coderSess).length;

      // Apply the exact same model the working worker is already running
      const noopRes = await handlers.setRoleModel({
        role: "worker",
        model: "anthropic/claude-sonnet-4-6",
        sessionId: "sess_coord",
      });

      expect(noopRes.ok).toBe(true);
      expect(noopRes.switchedMembers).toEqual([]);
      expect(noopRes.rerunMembers).toEqual([]);
      expect((ctx as any)._interrupted).not.toContain(coderSess);
      expect((ctx as any)._switched.some((s: any) => s.sessionID === coderSess)).toBe(false);
      expect(prompts.filter((p) => p.sessionID === coderSess).length).toBe(promptsBefore);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("S1: colony_wait clamps out-of-range since to latestSeq so @mention still wakes member", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-s1-clamp-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const waitTool = tools.get("colony_wait");

      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "build-a", brief: "Build A" }, { sessionID: "sess_coord" }))
          .content,
      );
      const wSess = addRes.spawned[0].session_id as string;

      // Worker mistakenly passes since: 450 (e.g. seconds) when board is only at seq 1
      const waitPromise = waitTool.execute({ since: 450 }, { sessionID: wSess });
      await new Promise((r) => setTimeout(r, 20));

      await postTool.execute({ text: "@build-a please continue" }, { sessionID: "sess_coord" });
      const waitRes = JSON.parse((await waitPromise).content);

      expect(waitRes.woken).toBe(true);
      expect(waitRes.posts.some((p: any) => p.text.includes("@build-a please continue"))).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("S2: parked verifier in colony_wait is woken when [verify] is posted", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-s2-parked-verifier-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const waitTool = tools.get("colony_wait");

      const addW = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work 1" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW.spawned[0].session_id as string;

      const addV = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "verifier", role: "verifier", brief: "Verify work" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      const verSess = addV.spawned[0].session_id as string;

      // Verifier finishes initial turn and parks in colony_wait
      pushEvent({ type: "session.status", data: { sessionID: verSess, status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 20));
      const verWaitPromise = waitTool.execute({}, { sessionID: verSess });
      await new Promise((r) => setTimeout(r, 20));

      // Worker posts [done] -> ensureVerifierForCompletedWork must post @verifier [verify] and wake the parked waiter
      await postTool.execute({ text: "[done] w1 finished" }, { sessionID: w1Sess });
      const verWaitRes = JSON.parse((await verWaitPromise).content);

      expect(verWaitRes.woken).toBe(true);
      expect(verWaitRes.posts.some((p: any) => p.text.includes("[verify]"))).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("S3: incremental verification spawns verifier when 2 of 4 workers finish, then sends final [verify] when all 4 finish", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-s3-incremental-verify-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const readTool = tools.get("read_board");
      const handlers = (ctx as any)._rpcHandlers;

      const sessions: string[] = [];
      for (let i = 1; i <= 4; i++) {
        const res = JSON.parse(
          (await colonyTool.execute({ action: "add", name: `w${i}`, brief: `Task ${i}` }, { sessionID: "sess_coord" }))
            .content,
        );
        sessions.push(res.spawned[0].session_id as string);
      }

      // 2 of 4 workers finish while w3 and w4 are still working/open
      await postTool.execute({ text: "[done] w1 complete" }, { sessionID: sessions[0] });
      await postTool.execute({ text: "[done] w2 complete" }, { sessionID: sessions[1] });
      await new Promise((r) => setTimeout(r, 30));

      const snapMid = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifiersMid = snapMid.members.filter((m: any) => m.role === "verifier");
      expect(verifiersMid.length).toBe(1);
      const verSess = verifiersMid[0].session_id as string;

      // Verifier finishes incremental check and goes idle
      await postTool.execute({ text: "OK @coordinator verified w1 and w2" }, { sessionID: verSess });
      pushEvent({ type: "session.status", data: { sessionID: verSess, status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 20));

      // Remaining 2 workers finish
      await postTool.execute({ text: "[done] w3 complete" }, { sessionID: sessions[2] });
      await postTool.execute({ text: "[done] w4 complete" }, { sessionID: sessions[3] });
      // Verifier finishes its incremental turn for w3 and goes idle -> final [verify] is posted
      pushEvent({ type: "session.status", data: { sessionID: verSess, status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 30));

      const board = JSON.parse((await readTool.execute({ since: 0, limit: 50 }, { sessionID: "sess_coord" })).content);
      const finalVerifyPosts = board.posts.filter(
        (p: any) => p.text.includes("[verify]") && p.text.includes("All worker tracks are complete"),
      );
      expect(finalVerifyPosts.length).toBe(1);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("S6: Bug #7 plumbing — tests-channel handoff verifies when verifier is subscribed to tests", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug7-plumbing-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const readTool = tools.get("read_board");
      const waitTool = tools.get("colony_wait");
      const handlers = (ctx as any)._rpcHandlers;

      // First add creates the colony/coordinator (channel ops require an
      // active colony session); then create + subscribe #tests.
      const addW = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w1", brief: "Work on tests", channels: ["main"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addW.ok).toBe(true);
      const w1Sess = addW.spawned[0].session_id as string;

      const createRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "channel", op: "create", channel: "tests", topic: "tests" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(createRes.ok).toBe(true);

      const subRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "channel", op: "subscribe", channel: "tests", name: "w1" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(subRes.ok).toBe(true);

      const addV = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "verifier", role: "verifier", brief: "Verify work", channels: ["main", "tests"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addV.ok).toBe(true);
      const verSess = addV.spawned[0].session_id as string;

      // Plugin plumbing persists the non-main subscription for the verifier.
      const status = JSON.parse(
        (await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content,
      );
      const verifierMember = status.members.find((m: any) => m.name === "verifier");
      expect(verifierMember.channels).toContain("tests");

      // Verifier finishes initial turn and parks in colony_wait.
      pushEvent({ type: "session.status", data: { sessionID: verSess, status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 20));
      const verWaitPromise = waitTool.execute({}, { sessionID: verSess });
      await new Promise((r) => setTimeout(r, 20));

      // Worker publishes its final handoff on #tests (not #main).
      const postRes = JSON.parse(
        (await postTool.execute({ text: "[done] tests finished", channel: "tests" }, { sessionID: w1Sess }))
          .content,
      );
      expect(postRes.ok).toBe(true);
      const verWaitRes = JSON.parse((await verWaitPromise).content);

      // Auto-verification cites the handoff and wakes the parked verifier.
      expect(verWaitRes.woken).toBe(true);
      expect(verWaitRes.posts.some((p: any) => p.text.includes("[verify]"))).toBe(true);

      // The verifier can actually read the cited #tests handoff by seq.
      const readRes = JSON.parse(
        (await readTool.execute({ seqs: [postRes.seq] }, { sessionID: verSess })).content,
      );
      expect(readRes.posts).toHaveLength(1);
      expect(readRes.posts[0].channel).toBe("tests");
      expect(readRes.posts[0].text).toContain("[done] tests finished");

      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.filter((m: any) => m.role === "verifier")).toHaveLength(1);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("S7: Bug #7 remedies — parked coordinator gets blocked-channel notice, subscribe resumes verification", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug7-remedies-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const readTool = tools.get("read_board");
      const waitTool = tools.get("colony_wait");

      // First add creates the colony/coordinator; then create + subscribe #tests for w1.
      const addW = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w1", brief: "Work on tests", channels: ["main"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addW.ok).toBe(true);
      const w1Sess = addW.spawned[0].session_id as string;

      const createRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "channel", op: "create", channel: "tests", topic: "tests" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(createRes.ok).toBe(true);
      const subW = JSON.parse(
        (
          await colonyTool.execute(
            { action: "channel", op: "subscribe", channel: "tests", name: "w1" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(subW.ok).toBe(true);

      // Existing verifier subscribed only to #main (cannot read #tests).
      const addV = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "verifier", role: "verifier", brief: "Verify work", channels: ["main"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addV.ok).toBe(true);
      const verSess = addV.spawned[0].session_id as string;

      // Park verifier, then park coordinator in colony_wait.
      pushEvent({ type: "session.status", data: { sessionID: verSess, status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 20));
      const verWaitPromise = waitTool.execute({}, { sessionID: verSess });
      await new Promise((r) => setTimeout(r, 20));
      const coordWaitPromise = waitTool.execute({}, { sessionID: "sess_coord" });
      await new Promise((r) => setTimeout(r, 20));

      // Worker publishes [done] on #tests mentioning the parked coordinator.
      const postRes = JSON.parse(
        (
          await postTool.execute(
            { text: "@coordinator [done] tests finished", channel: "tests" },
            { sessionID: w1Sess },
          )
        ).content,
      );
      expect(postRes.ok).toBe(true);

      // Parked coordinator receives the blocked-channel remedy, not just raw posts.
      const coordWaitRes = JSON.parse((await coordWaitPromise).content);
      expect(coordWaitRes.woken).toBe(true);
      expect(coordWaitRes.handoff).toContain(`cannot read handoff #${postRes.seq}`);
      expect(coordWaitRes.handoff).toContain('op:"subscribe", channel:"tests"');
      expect(coordWaitRes.handoff).toContain('channels:["tests"]');

      // Coordinator applies the subscribe remedy; verification resumes immediately.
      const subRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "channel", op: "subscribe", channel: "tests", name: "verifier" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(subRes.ok).toBe(true);
      expect(subRes.channels).toContain("tests");

      const verWaitRes = JSON.parse((await verWaitPromise).content);
      expect(verWaitRes.woken).toBe(true);
      expect(verWaitRes.posts.some((p: any) => p.text.includes("[verify]") && p.text.includes(`#${postRes.seq}`))).toBe(
        true,
      );

      const readRes = JSON.parse(
        (await readTool.execute({ seqs: [postRes.seq] }, { sessionID: verSess })).content,
      );
      expect(readRes.posts).toHaveLength(1);
      expect(readRes.posts[0].channel).toBe("tests");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("S8: Bug #7 — colony_wait immediate-return remedy + subscribe after monitor post resumes verification", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug7-r3-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const readTool = tools.get("read_board");
      const waitTool = tools.get("colony_wait");

      const addW = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w1", brief: "Work on tests", channels: ["main"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addW.ok).toBe(true);
      const w1Sess = addW.spawned[0].session_id as string;

      const createRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "channel", op: "create", channel: "tests", topic: "tests" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(createRes.ok).toBe(true);
      const subW = JSON.parse(
        (
          await colonyTool.execute(
            { action: "channel", op: "subscribe", channel: "tests", name: "w1" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(subW.ok).toBe(true);

      const addV = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "verifier", role: "verifier", brief: "Verify work", channels: ["main"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addV.ok).toBe(true);
      const verSess = addV.spawned[0].session_id as string;

      const addMon = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "monitor", role: "monitor", brief: "Watch stalls", channels: ["main"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addMon.ok).toBe(true);
      const monSess = addMon.spawned[0].session_id as string;

      // Park verifier.
      pushEvent({ type: "session.status", data: { sessionID: verSess, status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 20));
      const verWaitPromise = waitTool.execute({}, { sessionID: verSess });
      await new Promise((r) => setTimeout(r, 20));

      // Worker posts [done] on #tests while coordinator is still working (not parked).
      const postRes = JSON.parse(
        (
          await postTool.execute(
            { text: "@coordinator [done] tests finished", channel: "tests" },
            { sessionID: w1Sess },
          )
        ).content,
      );
      expect(postRes.ok).toBe(true);

      // Coordinator now calls colony_wait: immediate-return must carry the remedy.
      const coordWaitRes = JSON.parse((await waitTool.execute({}, { sessionID: "sess_coord" })).content);
      expect(coordWaitRes.woken).toBe(true);
      expect(coordWaitRes.handoff).toContain(`cannot read handoff #${postRes.seq}`);
      expect(coordWaitRes.handoff).toContain('channels:["tests"]');

      // Monitor nudges on #main before the remedy is applied (latest post becomes monitor's).
      await postTool.execute({ text: "[stall] checking colony progress", channel: "main" }, { sessionID: monSess });

      // Coordinator subscribes the verifier to #tests; verification must resume
      // despite the monitor post being the historical latest post.
      const subRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "channel", op: "subscribe", channel: "tests", name: "verifier" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(subRes.ok).toBe(true);
      expect(subRes.channels).toContain("tests");

      const verWaitRes = JSON.parse((await verWaitPromise).content);
      expect(verWaitRes.woken).toBe(true);
      expect(
        verWaitRes.posts.some((p: any) => p.text.includes("[verify]") && p.text.includes(`#${postRes.seq}`)),
      ).toBe(true);

      const readRes = JSON.parse(
        (await readTool.execute({ seqs: [postRes.seq] }, { sessionID: verSess })).content,
      );
      expect(readRes.posts).toHaveLength(1);
      expect(readRes.posts[0].channel).toBe("tests");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("S4: missed @mention while worker is working is delivered when worker goes idle", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-s4-idle-rewake-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");

      const addW = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "coder", brief: "Code" }, { sessionID: "sess_coord" })).content,
      );
      const coderSess = addW.spawned[0].session_id as string;
      const promptsBefore = prompts.filter((p) => p.sessionID === coderSess).length;

      // Worker is currently "working", so @mention cannot prompt immediately
      await postTool.execute({ text: "@coder please also check edge case X" }, { sessionID: "sess_coord" });
      expect(prompts.filter((p) => p.sessionID === coderSess).length).toBe(promptsBefore);

      // Worker finishes turn and emits idle -> missed @mention must be delivered now
      pushEvent({ type: "session.status", data: { sessionID: coderSess, status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 30));

      const coderPrompts = prompts.filter((p) => p.sessionID === coderSess);
      expect(coderPrompts.length).toBe(promptsBefore + 1);
      expect(coderPrompts[coderPrompts.length - 1].text).toContain("please also check edge case X");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("S5: slash-separated @mentions are parsed while emails remain ignored", () => {
    const parsed = parseMentionsFromText("waiting on @build-a/@build-b/@build-c, cc user@example.com");
    expect(parsed.memberMentions).toEqual(["build-a", "build-b", "build-c"]);
  });

  test("T1: completeColony with exitSession completes colony, restores coordinator permissions, emits session_exited, and clears session snapshot", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-t1-exit-session-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const updatedPermissions: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any) => {
      updatedPermissions.push({ sessionID: arg.sessionID, permissions: arg.permissions });
      return origUpdate ? await origUpdate(arg) : undefined;
    };

    const emittedEvents: any[] = [];
    const rpcEvents = (ctx as any)._rpcEvents;
    if (Array.isArray(rpcEvents)) {
      // harness captures emitted events if supported; also wrap rpc.register if needed
    }
    const origRegister = (ctx as any).rpc?.register;
    if (origRegister) {
      (ctx as any).rpc.register = async (def: any, handlersArg: any) => {
        const reg = await origRegister(def, handlersArg);
        const origEmit = reg?.events?.emit;
        if (reg?.events) {
          reg.events.emit = (evName: string, payload: unknown) => {
            emittedEvents.push({ evName, payload });
            return origEmit?.(evName, payload);
          };
        }
        return reg;
      };
    }

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work 1" }, { sessionID: "sess_coord" })).content,
      );
      expect(addW1.ok).toBe(true);

      const snapBefore = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snapBefore.colony).not.toBeNull();
      const colonyId = snapBefore.colony.id as string;

      const exitRes = await handlers.completeColony({
        colonyId,
        exitSession: true,
        callerSessionId: "sess_coord",
        sessionId: "sess_coord",
        summary: "User exited",
      });
      expect(exitRes.ok).toBe(true);
      expect(exitRes.status).toBe("completed");

      expect(updatedPermissions.some((u) => u.sessionID === "sess_coord" && Array.isArray(u.permissions) && u.permissions.length === 0)).toBe(true);
      expect(emittedEvents.some((e) => e.evName === "changed" && e.payload?.reason === "session_exited" && e.payload?.handle === "sess_coord")).toBe(true);

      const snapAfter = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snapAfter.colony).toBeNull();
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug #4: spawn suspended in session.create cannot resurrect a working member after completion", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug4-delayed-create-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    let releaseCreate: (() => void) | undefined;
    let signalEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const origCreate = ctx.session.create;
    ctx.session.create = async (input: any) => {
      if (String(input.title).includes("@late-worker")) {
        signalEntered?.();
        await gate;
      }
      return origCreate(input);
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony")!;
      const handlers = (ctx as any)._rpcHandlers;
      await colonyTool.execute({ action: "title", title: "Bug4 delayed create" }, { sessionID: "sess_coord" });
      const snapBefore = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const colonyId = snapBefore.colony.id as string;

      const addPromise = colonyTool.execute(
        {
          action: "add",
          name: "late-worker",
          brief: "Late work",
          workspace: "inherit",
          owned_globs: ["src/**"],
        },
        { sessionID: "sess_coord" },
      );
      await entered;
      const completed = await handlers.completeColony({
        colonyId,
        callerSessionId: "sess_coord",
        sessionId: "sess_coord",
      });
      expect(completed.ok).toBe(true);
      expect(completed.status).toBe("completed");

      releaseCreate!();
      const addResult = JSON.parse((await addPromise).content);
      expect(addResult.ok).toBe(false);
      expect(addResult.error).toContain("no longer running");

      const snapshot = await handlers.getColonySnapshot({ colonyId });
      expect(snapshot.colony.status).toBe("completed");
      expect(snapshot.members.filter((m: any) => m.name === "late-worker")).toHaveLength(0);
      expect(snapshot.file_locks).toHaveLength(0);
      expect(prompts.some((p: any) => String(p.text).includes("You are @late-worker"))).toBe(false);
    } finally {
      releaseCreate?.();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug #9: delayed exit for colony A after colony B starts in the same session must not touch B", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug9-delayed-exit-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    // Track the session's live model so switch/restore round-trips are observable.
    let sessionModel: { providerID: string; id: string } = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") return { id: "sess_reenter", model: { ...sessionModel } };
      return origGet(arg);
    };
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      await origSwitch(input);
      if (input?.sessionID === "sess_reenter") sessionModel = { ...input.model };
    };
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any) => {
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      const firstSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(firstSnap.colony).not.toBeNull();
      const colonyA = firstSnap.colony.id as string;
      expect(sessionModel.id).toBe("gpt-5.4");

      // Finish A without exiting; the session returns to its original model.
      const completedA = await handlers.completeColony({ colonyId: colonyA, callerSessionId: "sess_reenter" });
      expect(completedA.ok).toBe(true);
      expect(completedA.status).toBe("completed");
      expect(sessionModel.id).toBe("claude-sonnet-4-6");

      // Replacement colony B starts in the same session.
      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Second task" });
      const secondSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(secondSnap.colony).not.toBeNull();
      expect(secondSnap.colony.id).not.toBe(colonyA);
      expect(secondSnap.colony.status).toBe("running");
      const colonyB = secondSnap.colony.id as string;
      expect(sessionModel.id).toBe("gpt-5.4");
      expect(secondSnap.members.find((m: any) => m.name === "coordinator").model).toBe("openai/gpt-5.4");

      const updatesBefore = permissionUpdates.length;
      const switchedBefore = (ctx as any)._switched.length;
      const emittedBefore = emitted.length;

      // Delayed exit for colony A (queued while A was still tearing down)
      // arrives after B has already started in the same session.
      const lateExit = await handlers.completeColony({
        colonyId: colonyA,
        exitSession: true,
        callerSessionId: "sess_reenter",
        sessionId: "sess_reenter",
        summary: "Exited Colony mode",
      });
      expect(lateExit.ok).toBe(true);
      expect(lateExit.colony_id).toBe(colonyA);
      expect(lateExit.status).toBe("completed");

      // B's coordinator session must keep its permissions, model, and UI state.
      const clearedAfter =
        permissionUpdates
          .slice(updatesBefore)
          .filter(
            (u) =>
              u.sessionID === "sess_reenter" &&
              Array.isArray(u.permissions) &&
              u.permissions.length === 0,
          ).length;
      expect(clearedAfter).toBe(0);
      expect((ctx as any)._switched.slice(switchedBefore)).toHaveLength(0);
      expect(sessionModel.id).toBe("gpt-5.4");
      expect(
        emitted
          .slice(emittedBefore)
          .some((e) => e.evName === "changed" && e.payload?.reason === "session_exited"),
      ).toBe(false);

      const afterSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(afterSnap.colony?.id).toBe(colonyB);
      expect(afterSnap.colony?.status).toBe("running");
      expect(afterSnap.members.find((m: any) => m.name === "coordinator").model).toBe("openai/gpt-5.4");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug #9: completion drains an in-flight wake prompt dispatch before interrupting the worker", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug9-wake-dispatch-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    const order: string[] = [];
    let releaseWake: (() => void) | undefined;
    const wakeGate = new Promise<void>((resolve) => {
      releaseWake = resolve;
    });
    let signalWakeEntered: (() => void) | undefined;
    const wakeEntered = new Promise<void>((resolve) => {
      signalWakeEntered = resolve;
    });
    const origPrompt = ctx.session.prompt;
    ctx.session.prompt = async (input: any) => {
      const isWake = String(input.text).includes("[COLONY BOARD WAKE-UP for @w1");
      if (isWake) {
        signalWakeEntered?.();
        await wakeGate;
      }
      const res = await origPrompt(input);
      if (isWake) order.push("wake-prompt-resolved");
      return res;
    };
    const origInterrupt = ctx.session.interrupt;
    ctx.session.interrupt = async (input: any) => {
      order.push(`interrupt:${input.sessionID}`);
      return origInterrupt(input);
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony")!;
      const postTool = tools.get("post_message")!;
      const handlers = (ctx as any)._rpcHandlers;
      await colonyTool.execute({ action: "title", title: "Wake drain" }, { sessionID: "sess_coord" });
      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work" }, { sessionID: "sess_coord" })).content,
      );
      expect(addRes.ok).toBe(true);
      const w1Sess = addRes.spawned[0].session_id as string;
      const snapBefore = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const colonyId = snapBefore.colony.id as string;

      // Park w1 so a coordinator mention wakes it with a board wake-up prompt.
      pushEvent({ type: "session.idle", data: { sessionID: w1Sess } });
      await new Promise((r) => setTimeout(r, 30));
      expect(
        (await handlers.getColonySnapshot({ colonyId })).members.find((m: any) => m.name === "w1").state,
      ).toBe("waiting");

      const postPromise = postTool.execute({ text: "@w1 urgent follow-up" }, { sessionID: "sess_coord" });
      await wakeEntered;

      let completed = false;
      const completePromise = handlers
        .completeColony({
          colonyId,
          exitSession: true,
          callerSessionId: "sess_coord",
          sessionId: "sess_coord",
          summary: "Exited Colony mode",
        })
        .then((res: any) => {
          completed = true;
          return res;
        });
      await new Promise((r) => setTimeout(r, 80));
      // Completion must wait for the accepted wake dispatch to settle before
      // snapshotting members and interrupting sessions.
      expect(completed).toBe(false);

      releaseWake!();
      const [completeRes] = await Promise.all([completePromise, postPromise]);
      expect(completeRes.ok).toBe(true);
      expect(completeRes.status).toBe("completed");
      const wakeIdx = order.indexOf("wake-prompt-resolved");
      const interruptIdx = order.indexOf(`interrupt:${w1Sess}`);
      expect(wakeIdx).toBeGreaterThanOrEqual(0);
      expect(interruptIdx).toBeGreaterThan(wakeIdx);
      expect(prompts.some((p) => p.sessionID === w1Sess && p.text.includes("[COLONY BOARD WAKE-UP for @w1"))).toBe(true);

      const snapAfter = await handlers.getColonySnapshot({ colonyId });
      expect(snapAfter.colony.status).toBe("completed");
      expect(snapAfter.members.every((m: any) => m.state === "killed")).toBe(true);
      expect(snapAfter.file_locks).toHaveLength(0);
    } finally {
      releaseWake?.();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug #9: coordinator wake does not prompt after completion when a verifier spawn raced exit", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug9-wake-after-exit-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    let releaseCreate: (() => void) | undefined;
    let signalEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const origCreate = ctx.session.create;
    ctx.session.create = async (input: any) => {
      if (String(input.title).includes("@verifier")) {
        signalEntered?.();
        await gate;
      }
      return origCreate(input);
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony")!;
      const postTool = tools.get("post_message")!;
      const handlers = (ctx as any)._rpcHandlers;
      await colonyTool.execute({ action: "title", title: "Wake after exit" }, { sessionID: "sess_coord" });
      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work" }, { sessionID: "sess_coord" })).content,
      );
      expect(addRes.ok).toBe(true);
      const w1Sess = addRes.spawned[0].session_id as string;
      const snapBefore = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const colonyId = snapBefore.colony.id as string;

      // Park the coordinator while the worker is still running.
      pushEvent({ type: "session.idle", data: { sessionID: "sess_coord" } });
      await new Promise((r) => setTimeout(r, 30));
      expect(
        (await handlers.getColonySnapshot({ colonyId })).members.find((m: any) => m.name === "coordinator").state,
      ).toBe("waiting");

      // Worker finishes; the auto-verifier spawn parks inside session.create.
      const donePromise = postTool.execute({ text: "[done] finished" }, { sessionID: w1Sess });
      await entered;

      const exitRes = await handlers.completeColony({
        colonyId,
        exitSession: true,
        callerSessionId: "sess_coord",
        sessionId: "sess_coord",
        summary: "Exited Colony mode",
      });
      expect(exitRes.ok).toBe(true);
      expect(exitRes.status).toBe("completed");
      const promptsAfterExit = prompts.length;

      releaseCreate!();
      const doneRes = JSON.parse((await donePromise).content);
      expect(doneRes.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 30));

      // The wake pass that resumed after the aborted verifier spawn must not
      // send the coordinator a handoff prompt into the exited session.
      const lateCoordinatorPrompts = prompts
        .slice(promptsAfterExit)
        .filter((p) => p.sessionID === "sess_coord");
      expect(lateCoordinatorPrompts).toHaveLength(0);
      const snapAfter = await handlers.getColonySnapshot({ colonyId });
      expect(snapAfter.colony.status).toBe("completed");
      expect(snapAfter.members.every((m: any) => m.state === "killed")).toBe(true);
    } finally {
      releaseCreate?.();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug #5 (bugs.md): sharded assignment survives done/kill/completion interleaves during spawn", async () => {
    async function scenario(mode: "done" | "kill" | "complete") {
      const root = mkdtempSync(join(tmpdir(), `colony-bug5-${mode}-`));
      const repoDir = join(root, "repo");
      const dbPath = join(root, "data", "board.db");
      execFileSync("git", ["init", repoDir], { stdio: "ignore" });
      const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
      let releaseCreate: (() => void) | undefined;
      let signalEntered: (() => void) | undefined;
      const entered = new Promise<void>((resolve) => {
        signalEntered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      const origCreate = ctx.session.create;
      ctx.session.create = async (input: any) => {
        if (String(input.title).includes("@shard-2")) {
          signalEntered?.();
          await gate;
        }
        return origCreate(input);
      };
      const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
      try {
        const colonyTool = tools.get("colony")!;
        const handlers = (ctx as any)._rpcHandlers;
        await colonyTool.execute({ action: "title", title: `bug5 ${mode}` }, { sessionID: "sess_coord" });
        await colonyTool.execute({ action: "plan", tasks: ["Unit A", "Unit B"] }, { sessionID: "sess_coord" });
        const snapBefore = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
        const colonyId = snapBefore.colony.id as string;
        const addPromise = colonyTool.execute(
          { action: "add", name: "shard", brief: "work", tasks: ["Slice 1", "Slice 2"] },
          { sessionID: "sess_coord" },
        );
        await entered;
        // shard-1 is fully spawned and prompted; shard-2 is parked in create.
        // With early per-shard assignment, Unit A is already shard-1's.
        const shard1Prompt = prompts.find((p: any) => String(p.text).includes("You are @shard-1"));
        expect(shard1Prompt).toBeTruthy();
        if (mode === "done") {
          const doneRes = JSON.parse(
            (await tools.get("post_message")!.execute({ text: "[done] finished early" }, { sessionID: shard1Prompt!.sessionID })).content,
          );
          expect(doneRes.ok).toBe(true);
        } else if (mode === "kill") {
          const killRes = await handlers.killMember({ colonyId, handle: "shard-1", callerSessionId: "sess_coord" });
          expect(killRes.ok).toBe(true);
        } else {
          const completeRes = await handlers.completeColony({
            colonyId,
            callerSessionId: "sess_coord",
            sessionId: "sess_coord",
          });
          expect(completeRes.ok).toBe(true);
        }
        releaseCreate!();
        const addRes = JSON.parse((await addPromise).content);
        const reader = new ColonyBoardDB(await openSqliteDatabase(dbPath), dirname(dbPath));
        try {
          return {
            addRes,
            colonyStatus: reader.getColony(colonyId)?.status,
            tasks: reader.listTasks(colonyId).map((t) => ({ status: t.status, assignee: t.assignee_name })),
            members: reader
              .listMembers(colonyId, true)
              .filter((m) => m.role === "worker")
              .map((m) => ({ name: m.name, state: m.state })),
          };
        } finally {
          (reader as any).close?.();
        }
      } finally {
        releaseCreate?.();
        await cleanup();
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        } catch {}
      }
    }

    const done = await scenario("done");
    expect(done.addRes.ok).toBe(true);
    // A was assigned before shard-1's prompt, so its [done] completes it
    // instead of stranding it as assigned to a finished worker.
    expect(done.tasks.map((t) => t.status)).toEqual(["done", "assigned"]);
    expect(done.tasks.map((t) => t.assignee)).toEqual(["shard-1", "shard-2"]);
    expect(done.members.find((m) => m.name === "shard-2")?.state).toBe("working");

    const kill = await scenario("kill");
    expect(kill.addRes.ok).toBe(true);
    // Kill releases A back to open; live shard-2 is not rolled back.
    expect(kill.tasks.map((t) => t.status)).toEqual(["open", "assigned"]);
    expect(kill.tasks.map((t) => t.assignee)).toEqual([null, "shard-2"]);
    expect(kill.members.find((m) => m.name === "shard-1")?.state).toBe("killed");
    expect(kill.members.find((m) => m.name === "shard-2")?.state).toBe("working");

    const complete = await scenario("complete");
    expect(complete.addRes.ok).toBe(false);
    expect(complete.colonyStatus).toBe("completed");
    // Completion kills shard-1; its early-assigned unit is released, not
    // stranded as assigned to a killed member.
    expect(complete.tasks.map((t) => t.status)).toEqual(["open", "open"]);
    expect(complete.tasks.map((t) => t.assignee)).toEqual([null, null]);
    expect(complete.members.find((m) => m.name === "shard-1")?.state).toBe("killed");
  });

  test("T2: running /colony again in an exited session clears the exit flag and returns the new colony snapshot", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-t2-reenter-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const cmds = (ctx as any)._cmds as Map<string, any>;
      const colonyCmd = cmds.get("colony");
      expect(colonyCmd).toBeDefined();

      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      const firstSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(firstSnap.colony).not.toBeNull();

      await handlers.completeColony({
        colonyId: firstSnap.colony.id,
        exitSession: true,
        callerSessionId: "sess_reenter",
        sessionId: "sess_reenter",
      });
      const exitedSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(exitedSnap.colony).toBeNull();

      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Second task" });
      const secondSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(secondSnap.colony).not.toBeNull();
      expect(secondSnap.colony.id).not.toBe(firstSnap.colony.id);
      expect(secondSnap.colony.status).toBe("running");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("T3: /colony stop and /colony-stop exit Colony mode without starting a new colony", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-t3-commands-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx } = createHarness(repoDir, dbPath);
    const synthetics: Array<{ sessionID: string; text: string }> = [];
    const origSynth = ctx.session.synthetic;
    ctx.session.synthetic = async (arg: any) => {
      synthetics.push({ sessionID: arg.sessionID, text: arg.text });
      return origSynth ? await origSynth(arg) : undefined;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const cmds = (ctx as any)._cmds as Map<string, any>;
      const colonyCmd = cmds.get("colony");
      const colonyStopCmd = cmds.get("colony-stop");
      expect(colonyCmd).toBeDefined();
      expect(colonyStopCmd).toBeDefined();

      // `/colony stop` on an active colony stops and exits without creating another colony
      await colonyCmd.execute({ sessionID: "sess_cmd", prompt: "Build feature" });
      const listBefore = await handlers.listColonies({});
      expect(listBefore.colonies.length).toBe(1);

      await colonyCmd.execute({ sessionID: "sess_cmd", prompt: "stop" });
      const listAfterStop = await handlers.listColonies({});
      expect(listAfterStop.colonies.length).toBe(1);
      expect(listAfterStop.colonies[0].status).toBe("completed");
      expect((await handlers.getColonySnapshot({ sessionId: "sess_cmd" })).colony).toBeNull();
      expect(synthetics.some((s) => s.sessionID === "sess_cmd" && s.text.includes("Exited Colony mode"))).toBe(true);

      // Start again, then use `/colony-stop`
      await colonyCmd.execute({ sessionID: "sess_cmd", prompt: "Build feature 2" });
      expect((await handlers.getColonySnapshot({ sessionId: "sess_cmd" })).colony?.status).toBe("running");

      await colonyStopCmd.execute({ sessionID: "sess_cmd", prompt: "" });
      const listAfterCmd = await handlers.listColonies({});
      expect(listAfterCmd.colonies.length).toBe(2);
      expect(listAfterCmd.colonies.every((s: any) => s.status === "completed")).toBe(true);
      expect((await handlers.getColonySnapshot({ sessionId: "sess_cmd" })).colony).toBeNull();
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("post_message preserves unread mentions for colony_wait and idle wake", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-post-wake-cursor-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const waitTool = tools.get("colony_wait");

      const workerSessions: string[] = [];
      for (const name of ["w1", "w2", "w3"]) {
        const addRes = JSON.parse(
          (await colonyTool.execute({ action: "add", name, brief: `Work ${name}` }, { sessionID: "sess_coord" })).content,
        );
        workerSessions.push(addRes.spawned[0].session_id as string);
      }

      const w1Mention = JSON.parse((await postTool.execute({ text: "@w1 unread mention" }, { sessionID: "sess_coord" })).content);
      const w1Post = JSON.parse((await postTool.execute({ text: "w1 status" }, { sessionID: workerSessions[0] })).content);
      const guarded = JSON.parse((await waitTool.execute({ since: w1Post.seq }, { sessionID: workerSessions[0] })).content);
      expect(guarded.woken).toBe(true);
      expect(String(guarded.guard)).toContain("read_board before waiting again");
      expect(guarded.posts.some((p: any) => p.seq === w1Mention.seq && p.text.includes("@w1 unread mention"))).toBe(true);

      const w2Mention = JSON.parse((await postTool.execute({ text: "@w2 unread mention" }, { sessionID: "sess_coord" })).content);
      const w2Post = JSON.parse((await postTool.execute({ text: "w2 status" }, { sessionID: workerSessions[1] })).content);
      const immediate = JSON.parse((await waitTool.execute({}, { sessionID: workerSessions[1] })).content);
      expect(immediate.woken).toBe(true);
      expect(immediate.posts.some((p: any) => p.seq === w2Mention.seq && p.text.includes("@w2 unread mention"))).toBe(true);

      const w3Mention = JSON.parse((await postTool.execute({ text: "@w3 unread mention" }, { sessionID: "sess_coord" })).content);
      const w3Post = JSON.parse((await postTool.execute({ text: "w3 status" }, { sessionID: workerSessions[2] })).content);
      expect(w3Post.seq).toBeGreaterThan(w3Mention.seq);
      const promptsBeforeIdle = prompts.filter((p) => p.sessionID === workerSessions[2]).length;
      pushEvent({ type: "session.idle", data: { sessionID: workerSessions[2] } });
      await new Promise((r) => setTimeout(r, 30));
      const idleWakePrompts = prompts.filter((p) => p.sessionID === workerSessions[2]).slice(promptsBeforeIdle);
      expect(idleWakePrompts.some((p) => p.text.includes("@w3 unread mention"))).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("U1: colony_park_guard blocks sleeping past unread @mention when caller passes board head as since", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-u1-park-guard-mentions-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const waitTool = tools.get("colony_wait");

      const addW = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work 1" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW.spawned[0].session_id as string;

      // Coordinator posts @w1 mention at seq 2 and another post at seq 3 while w1 is working
      await postTool.execute({ text: "@w1 fix edge case" }, { sessionID: "sess_coord" });
      await postTool.execute({ text: "general status update" }, { sessionID: "sess_coord" });

      // w1 mistakenly passes board head (since: 3) without reading seq 2 -> park guard must wake immediately with seq 2
      const waitRes = JSON.parse((await waitTool.execute({ since: 3 }, { sessionID: w1Sess })).content);
      expect(waitRes.woken).toBe(true);
      expect(String(waitRes.guard)).toContain("read_board before waiting again");
      expect(waitRes.posts.some((p: any) => p.seq === 2 && p.text.includes("@w1 fix edge case"))).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("U2: colony_park_guard with mentions_only:false blocks sleeping past unread posts, then parks once caught up", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-u2-park-guard-any-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const waitTool = tools.get("colony_wait");

      const addW = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work 1" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW.spawned[0].session_id as string;

      // Coordinator posts a general message without mentioning w1 (seq 2)
      await postTool.execute({ text: "unmentioned board post" }, { sessionID: "sess_coord" });

      // w1 calls colony_wait({ since: 2, mentions_only: false }) -> park guard returns seq 2 immediately and advances cursor
      const guardedRes = JSON.parse(
        (await waitTool.execute({ since: 2, mentions_only: false }, { sessionID: w1Sess })).content,
      );
      expect(guardedRes.woken).toBe(true);
      expect(String(guardedRes.guard)).toContain("read_board before waiting again");
      expect(guardedRes.posts.some((p: any) => p.seq === 2 && p.text === "unmentioned board post")).toBe(true);

      // Now w1 is caught up to seq 2 -> calling colony_wait({ since: 2, mentions_only: false }) parks and wakes on seq 3
      const waitPromise = waitTool.execute({ since: 2, mentions_only: false }, { sessionID: w1Sess });
      await new Promise((r) => setTimeout(r, 20));
      await postTool.execute({ text: "next board update" }, { sessionID: "sess_coord" });
      const wokenRes = JSON.parse((await waitPromise).content);
      expect(wokenRes.woken).toBe(true);
      expect(wokenRes.guard).toBeUndefined();
      expect(wokenRes.posts.some((p: any) => p.seq === 3 && p.text === "next board update")).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("V1: post_message rejects payloads > 64 KiB before mutating worker state, and accepts <= 64 KiB", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-v1-post-size-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;

      const addW = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work 1" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW.spawned[0].session_id as string;

      const oversized = "[done] " + "x".repeat(65_536);
      const rejectRes = JSON.parse((await postTool.execute({ text: oversized }, { sessionID: w1Sess })).content);
      expect(rejectRes.ok).toBe(false);
      expect(String(rejectRes.error)).toContain("message too large");

      // Worker must remain working / open track because oversized [done] was rejected
      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const w1 = snap.members.find((m: any) => m.name === "w1");
      expect(w1.state).toBe("working");
      expect(w1.track_status).toBe("open");

      const exact = "[done] " + "y".repeat(65_536 - 7);
      const okRes = JSON.parse((await postTool.execute({ text: exact }, { sessionID: w1Sess })).content);
      expect(okRes.ok).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("V2: post_message enforces 60 posts/minute per-member rate limit without blocking other members", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-v2-rate-limit-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");

      const addW = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work 1" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW.spawned[0].session_id as string;

      for (let i = 1; i <= 60; i++) {
        const res = JSON.parse((await postTool.execute({ text: `update ${i}` }, { sessionID: w1Sess })).content);
        expect(res.ok).toBe(true);
      }

      const overRes = JSON.parse((await postTool.execute({ text: "update 61" }, { sessionID: w1Sess })).content);
      expect(overRes.ok).toBe(false);
      expect(String(overRes.error)).toContain("posting too fast");
      expect(String(overRes.error)).toContain("60 posts a minute");

      // Coordinator has its own per-member window and can still post
      const coordRes = JSON.parse((await postTool.execute({ text: "coord ok" }, { sessionID: "sess_coord" })).content);
      expect(coordRes.ok).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("V3: add enforces 256 KiB brief cap and channel create enforces 1024-byte topic cap without '@' or newlines", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-v3-brief-topic-caps-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");

      const bigBriefRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w1", brief: "b".repeat(262_145) },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(bigBriefRes.ok).toBe(false);
      expect(String(bigBriefRes.error)).toContain("brief too large");

      // Spawn a valid worker to initialize the colony before channel tests
      const okAdd = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Valid brief" }, { sessionID: "sess_coord" }))
          .content,
      );
      expect(okAdd.ok).toBe(true);

      const longTopic = JSON.parse(
        (
          await colonyTool.execute(
            { action: "channel", op: "create", channel: "ui", topic: "t".repeat(1025) },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(longTopic.ok).toBe(false);
      expect(String(longTopic.error)).toContain("1024 bytes");

      const atTopic = JSON.parse(
        (
          await colonyTool.execute(
            { action: "channel", op: "create", channel: "ui", topic: "ping @w1" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(atTopic.ok).toBe(false);
      expect(String(atTopic.error)).toContain("may not contain '@'");

      const nlTopic = JSON.parse(
        (
          await colonyTool.execute(
            { action: "channel", op: "create", channel: "ui", topic: "line1\nline2" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(nlTopic.ok).toBe(false);
      expect(String(nlTopic.error)).toContain("line breaks");

      const okTopic = JSON.parse(
        (
          await colonyTool.execute(
            { action: "channel", op: "create", channel: "ui", topic: "UI layout and components" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(okTopic.ok).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("W1: worker paused on quota/rate-limit auto-resumes after delay and catches up on board", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-w1-quota-resume-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    ctx.options.quotaResumeDelayMs = 30;

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const handlers = (ctx as any)._rpcHandlers;

      const addW = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work 1" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW.spawned[0].session_id as string;
      const promptsBefore = prompts.filter((p) => p.sessionID === w1Sess).length;

      pushEvent({
        type: "session.execution.failed",
        data: { sessionID: w1Sess, error: "429 rate limit exceeded" },
      });
      await new Promise((r) => setTimeout(r, 15));

      const pausedSnap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const pausedW1 = pausedSnap.members.find((m: any) => m.name === "w1");
      expect(pausedW1.paused_quota).toBe(true);
      expect(pausedW1.state).toBe("waiting");

      // Wait for auto-resume timer (30ms) to fire
      await new Promise((r) => setTimeout(r, 60));

      const resumedSnap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const resumedW1 = resumedSnap.members.find((m: any) => m.name === "w1");
      expect(resumedW1.paused_quota).toBe(false);
      expect(resumedW1.state).toBe("working");

      const w1Prompts = prompts.filter((p) => p.sessionID === w1Sess);
      expect(w1Prompts.length).toBe(promptsBefore + 1);
      expect(w1Prompts[w1Prompts.length - 1].text).toContain("[COLONY QUOTA RESUME");
      expect(w1Prompts[w1Prompts.length - 1].text).toContain("read_board");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("quota and interrupted states survive idle events, and structured errors are readable", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-idle-quota-reg-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    ctx.options.quotaResumeDelayMs = 120;
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;
      const addW = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work 1" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW.spawned[0].session_id as string;

      pushEvent({
        type: "session.execution.failed",
        data: { sessionID: w1Sess, error: { name: "APIError", data: { statusCode: 429, message: "rate limit exceeded" } } },
      });
      pushEvent({ type: "session.status", data: { sessionID: w1Sess, status: { type: "idle" } } });
      pushEvent({ type: "session.idle", data: { sessionID: w1Sess } });
      await new Promise((r) => setTimeout(r, 20));
      let snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.find((m: any) => m.name === "w1").paused_quota).toBe(true);
      await new Promise((r) => setTimeout(r, 160));
      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.find((m: any) => m.name === "w1").paused_quota).toBe(false);
      expect(prompts.some((p) => p.sessionID === w1Sess && p.text.includes("[COLONY QUOTA RESUME"))).toBe(true);

      pushEvent({
        type: "session.execution.failed",
        data: { sessionID: w1Sess, error: "429 quota exceeded" },
      });
      await new Promise((r) => setTimeout(r, 10));
      pushEvent({ type: "session.execution.succeeded", data: { sessionID: w1Sess } });
      await new Promise((r) => setTimeout(r, 10));
      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.find((m: any) => m.name === "w1").paused_quota).toBe(false);

      pushEvent({ type: "session.execution.started", data: { sessionID: w1Sess } });
      await new Promise((r) => setTimeout(r, 10));
      await postTool.execute({ text: "@w1 unread mention while working" }, { sessionID: "sess_coord" });
      pushEvent({ type: "session.execution.interrupted", data: { sessionID: w1Sess } });
      await new Promise((r) => setTimeout(r, 25));
      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.find((m: any) => m.name === "w1").state).toBe("stopped");
      const promptCount = prompts.filter((p) => p.sessionID === w1Sess).length;
      pushEvent({ type: "session.status", data: { sessionID: w1Sess, status: { type: "idle" } } });
      pushEvent({ type: "session.idle", data: { sessionID: w1Sess } });
      await new Promise((r) => setTimeout(r, 20));
      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.find((m: any) => m.name === "w1").state).toBe("stopped");
      expect(prompts.filter((p) => p.sessionID === w1Sess).length).toBe(promptCount);

      pushEvent({
        type: "session.execution.failed",
        data: { sessionID: w1Sess, error: { name: "ProviderError", message: "context window exceeded" } },
      });
      await new Promise((r) => setTimeout(r, 10));
      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const memberId = snap.members.find((m: any) => m.name === "w1").id;
      const db = await openSqliteDatabase(dbPath);
      try {
        const member = db.prepare("SELECT last_error FROM members WHERE id = ?").get(memberId) as { last_error: string };
        expect(member.last_error).toContain("context window exceeded");
        expect(member.last_error).not.toContain("[object Object]");
      } finally {
        db.close();
      }
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("W2: bounded quota auto-resume exhausts after 3 failed attempts and parseQuotaRetryDelayMs parses retry hints", async () => {
    expect(parseQuotaRetryDelayMs("rate limit, retry in 45s")).toBe(45_000);
    expect(parseQuotaRetryDelayMs("quota reached, try again in 2 minutes")).toBe(120_000);

    const root = mkdtempSync(join(tmpdir(), "colony-w2-quota-exhaust-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, pushEvent } = createHarness(repoDir, dbPath);
    ctx.options.quotaResumeDelayMs = 12;

    let resumePromptAttempts = 0;
    const origPrompt = ctx.session.prompt;
    let w1Sess = "";
    ctx.session.prompt = async (arg: any) => {
      if (w1Sess && arg.sessionID === w1Sess && String(arg.text).includes("[COLONY QUOTA RESUME")) {
        resumePromptAttempts++;
        throw new Error("429 quota exceeded");
      }
      return await origPrompt(arg);
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const handlers = (ctx as any)._rpcHandlers;

      const addW = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work 1" }, { sessionID: "sess_coord" })).content,
      );
      w1Sess = addW.spawned[0].session_id as string;

      pushEvent({
        type: "session.execution.failed",
        data: { sessionID: w1Sess, error: "429 quota exceeded" },
      });

      // Backoff: 12ms + 24ms + 48ms = 84ms -> wait 180ms for all 3 attempts to complete and exhaust
      await new Promise((r) => setTimeout(r, 180));

      expect(resumePromptAttempts).toBe(3);
      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const w1 = snap.members.find((m: any) => m.name === "w1");
      expect(w1.paused_quota).toBe(true);
      expect(w1.state).toBe("waiting");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("X1: findUnansweredMentionTarget uses board truth regardless of wait_since", () => {
    const w1: any = {
      id: "m_w1",
      colony_id: "sw1",
      name: "w1",
      role: "worker",
      group_prefix: null,
      state: "waiting",
      wait_since: 10, // wait_since moved past mention #5
      last_post_seq: 0,
      track_status: "open",
    };
    const posts: any[] = [
      {
        seq: 5,
        colony_id: "sw1",
        colony_seq: 5,
        channel: "main",
        author_name: "coordinator",
        mentions_json: JSON.stringify(["w1"]),
        channel_mentions_json: "[]",
        is_all: 0,
        body: "@w1 please fix parser",
        created_at: 100,
      },
    ];
    const hit = findUnansweredMentionTarget([w1], posts);
    expect(hit?.member.name).toBe("w1");
    expect(hit?.mentionPost.colony_seq).toBe(5);

    // Once w1 posts #6, mention #5 is answered
    posts.push({
      seq: 6,
      colony_id: "sw1",
      colony_seq: 6,
      channel: "main",
      author_name: "w1",
      mentions_json: JSON.stringify(["coordinator"]),
      channel_mentions_json: "[]",
      is_all: 0,
      body: "@coordinator [done] fixed",
      created_at: 200,
    });
    expect(findUnansweredMentionTarget([w1], posts)).toBeUndefined();
  });

  test("X2: stall monitor re-pings unanswered @worker once, then escalates to @coordinator on next tick", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-x2-monitor-escalate-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, pushEvent } = createHarness(repoDir, dbPath);
    ctx.options.stallTimeoutMs = 35;
    ctx.options.monitorIntervalMs = 20;

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const readTool = tools.get("read_board");

      const addW = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work 1" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW.spawned[0].session_id as string;

      // w1 goes idle without posting; coordinator is caught up
      pushEvent({ type: "session.status", data: { sessionID: w1Sess, status: { type: "idle" } } });
      await readTool.execute({ since: 0 }, { sessionID: "sess_coord" });

      // Wait for tick 1 (re-ping @w1)
      await new Promise((r) => setTimeout(r, 65));
      // w1 finishes/parks after the re-ping without posting
      pushEvent({ type: "session.status", data: { sessionID: w1Sess, status: { type: "idle" } } });
      // Wait for tick 2 (escalate to @coordinator)
      await new Promise((r) => setTimeout(r, 65));

      const board = JSON.parse((await readTool.execute({ since: 0, limit: 50 }, { sessionID: "sess_coord" })).content);
      const monitorPosts = board.posts.filter((p: any) => p.author === "monitor");
      expect(monitorPosts.length).toBeGreaterThanOrEqual(2);
      expect(monitorPosts[0].text).toMatch(/^@w1 \[stall\] #1/);
      expect(monitorPosts[1].text).toMatch(/^@coordinator \[stall\] @w1 has not answered #1/);
      expect(monitorPosts[1].text).toContain("direct re-ping");
      expect(monitorPosts[1].text).toContain("switch its model");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Y1: prompts enforce board hygiene, #seq citations, no greetings/acks, and same-turn post+wait", () => {
    expect(COORDINATOR_PROTOCOL).toContain("Cite earlier posts by `#seq`");
    expect(COORDINATOR_PROTOCOL).toContain("never copy-paste or summarize one worker's report");

    const workerPrompt = buildMemberOpeningPrompt({
      colonyId: "sw_1",
      name: "w1",
      role: "worker",
      brief: "Do work",
      workspaceMode: "inherit",
      workspaceDir: "/repo",
      ownedGlobs: [],
      channels: ["main"],
    });
    expect(workerPrompt).toContain("cite earlier posts by `#seq`");
    expect(workerPrompt).toContain("Never post greetings or acknowledgments");
    expect(workerPrompt).toContain("call `post_message` and `colony_wait` in the same turn");

    const verifierPrompt = buildMemberOpeningPrompt({
      colonyId: "sw_1",
      name: "verifier",
      role: "verifier",
      brief: "Verify work",
      workspaceMode: "inherit",
      workspaceDir: "/repo",
      ownedGlobs: [],
      channels: ["main"],
    });
    expect(verifierPrompt).toContain("cite earlier posts by `#seq`");
    expect(verifierPrompt).toContain("Do not post greetings or acknowledgments");
    expect(verifierPrompt).toContain("call `post_message` and `colony_wait` in the same turn");
  });

  test("Z1: non-git workspace:branch copies safely within caps, skips nested dataDir, and aborts over limits", () => {
    const root = mkdtempSync(join(tmpdir(), "colony-nongit-"));
    const dataDir = join(root, ".colony-data");
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(join(root, "README.md"), "hello", "utf8");
      writeFileSync(join(root, "src", "app.ts"), "export const x = 1;\n", "utf8");
      writeFileSync(join(dataDir, "ignored.db"), "should-not-copy", "utf8");

      const okWs = provisionMemberWorkspace({
        mode: "branch",
        repoRoot: root,
        dataDir,
        colonyId: "sw_z1",
        memberName: "w1",
      });
      expect(okWs.mode).toBe("branch");
      expect(okWs.branch).toBeNull();
      expect(readFileSync(join(okWs.dir, "README.md"), "utf8")).toBe("hello");
      expect(readFileSync(join(okWs.dir, "src", "app.ts"), "utf8")).toBe("export const x = 1;\n");
      expect(existsSync(join(okWs.dir, ".colony-data"))).toBe(false);

      const cleaned = cleanupMemberWorkspace({
        mode: okWs.mode,
        dir: okWs.dir,
        branch: okWs.branch,
        repoRoot: root,
      });
      expect(cleaned.ok).toBe(true);
      expect(cleaned.preserved).toBe(true);
      expect(existsSync(okWs.dir)).toBe(true);

      const forced = cleanupMemberWorkspace({
        mode: okWs.mode,
        dir: okWs.dir,
        branch: okWs.branch,
        repoRoot: root,
        force: true,
      });
      expect(forced.ok).toBe(true);
      expect(existsSync(okWs.dir)).toBe(false);

      expect(() =>
        provisionMemberWorkspace({
          mode: "branch",
          repoRoot: root,
          dataDir,
          colonyId: "sw_z1",
          memberName: "w_entries",
          copyLimits: { maxEntries: 2, maxBytes: 1024 * 1024 },
        }),
      ).toThrow(/exceeds non-git copy limits/);
      expect(existsSync(join(dataDir, "clones", "sw_z1", "w_entries"))).toBe(false);

      expect(() =>
        provisionMemberWorkspace({
          mode: "branch",
          repoRoot: root,
          dataDir,
          colonyId: "sw_z1",
          memberName: "w_bytes",
          copyLimits: { maxEntries: 100, maxBytes: 10 },
        }),
      ).toThrow(/exceeds non-git copy limits/);
      expect(existsSync(join(dataDir, "clones", "sw_z1", "w_bytes"))).toBe(false);

      expect(() =>
        provisionMemberWorkspace({
          mode: "share",
          repoRoot: root,
          dataDir,
          colonyId: "sw_z1",
          memberName: "w_share",
        }),
      ).toThrow(/requires a Git repository/);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Z2: validateChannelName and colony channel creation enforce [a-z][a-z0-9-]{0,23}", async () => {
    expect(validateChannelName("dev-ops-1")).toBe("dev-ops-1");
    expect(validateChannelName("#UI-Build")).toBe("ui-build");
    expect(validateChannelName("a".repeat(24))).toBe("a".repeat(24));

    for (const bad of ["1dev", "dev_ops", "dev ops", "a".repeat(25), ""]) {
      expect(() => validateChannelName(bad)).toThrow(/Invalid channel name/);
    }
    for (const reserved of ["main", "all", "#MAIN"]) {
      expect(() => validateChannelName(reserved)).toThrow(/reserved/);
    }

    const root = mkdtempSync(join(tmpdir(), "colony-chanval-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "board.db");
    mkdirSync(repoDir, { recursive: true });
    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = await colonyRuntimePlugin.setup(ctx);
    try {
      const colonyTool = tools.get("colony");
      await colonyTool.execute({ action: "add", name: "w1", brief: "init" }, { sessionID: "sess_coord" });
      const badRes = JSON.parse(
        (await colonyTool.execute({ action: "channel", op: "create", channel: "bad_name" }, { sessionID: "sess_coord" }))
          .content,
      );
      expect(badRes.ok).toBe(false);
      expect(badRes.error).toContain("Invalid channel name");

      const okRes = JSON.parse(
        (await colonyTool.execute({ action: "channel", op: "create", channel: "dev-ops" }, { sessionID: "sess_coord" }))
          .content,
      );
      expect(okRes.ok).toBe(true);
      expect(okRes.channel.name).toBe("dev-ops");
    } finally {
      await cleanup?.();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("channel references with # normalize for subscription, posting, reading, and archive", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-channel-normalize-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "board.db");
    mkdirSync(repoDir, { recursive: true });
    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = await colonyRuntimePlugin.setup(ctx);
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const readTool = tools.get("read_board");
      await colonyTool.execute({ action: "add", name: "bootstrap", brief: "start colony" }, { sessionID: "sess_coord" });
      const created = JSON.parse(
        (await colonyTool.execute({ action: "channel", op: "create", channel: "#Backend" }, { sessionID: "sess_coord" })).content,
      );
      if (!created.ok) throw new Error(JSON.stringify(created));
      expect(created.channel.name).toBe("backend");

      const added = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "channel-worker", brief: "work", channels: ["#backend"] }, { sessionID: "sess_coord" })).content,
      );
      expect(added.ok).toBe(true);
      const workerSession = added.spawned[0].session_id as string;

      const subscribed = JSON.parse(
        (await colonyTool.execute({ action: "channel", op: "subscribe", channel: "#Backend", name: "channel-worker" }, { sessionID: "sess_coord" })).content,
      );
      expect(subscribed.channels).toContain("backend");
      const unsubscribed = JSON.parse(
        (await colonyTool.execute({ action: "channel", op: "unsubscribe", channel: "#BACKEND", name: "channel-worker" }, { sessionID: "sess_coord" })).content,
      );
      expect(unsubscribed.channels).not.toContain("backend");
      await colonyTool.execute({ action: "channel", op: "subscribe", channel: "#backend", name: "channel-worker" }, { sessionID: "sess_coord" });

      const coordinatorPost = JSON.parse(
        (await postTool.execute({ channel: "#backend", text: "coordinator backend post" }, { sessionID: "sess_coord" })).content,
      );
      expect(coordinatorPost.channel).toBe("backend");
      const workerPost = JSON.parse(
        (await postTool.execute({ channel: "#Backend", text: "worker backend post" }, { sessionID: workerSession })).content,
      );
      expect(workerPost.channel).toBe("backend");

      const workerRead = JSON.parse((await readTool.execute({ channel: "#backend", since: 0 }, { sessionID: workerSession })).content);
      const backendTexts = workerRead.posts.filter((post: any) => post.channel === "backend").map((post: any) => post.text);
      expect(backendTexts).toContain("coordinator backend post");
      expect(backendTexts).toContain("worker backend post");
      const invalidRead = JSON.parse((await readTool.execute({ channel: "#" }, { sessionID: "sess_coord" })).content);
      expect(invalidRead.ok).toBe(false);
      expect(invalidRead.error).toContain("Invalid channel name");

      const archived = JSON.parse(
        (await colonyTool.execute({ action: "channel", op: "archive", channel: "#Backend" }, { sessionID: "sess_coord" })).content,
      );
      expect(archived.ok).toBe(true);
      expect(archived.archived).toBe("backend");
      const rejectedPost = JSON.parse(
        (await postTool.execute({ channel: "#backend", text: "after archive" }, { sessionID: "sess_coord" })).content,
      );
      expect(rejectedPost.ok).toBe(false);
      expect(rejectedPost.error).toContain("archived");
    } finally {
      await cleanup?.();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Z3: post_message returns warnings for unknown and archived @#channel mentions", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-chanwarn-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "board.db");
    mkdirSync(repoDir, { recursive: true });
    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = await colonyRuntimePlugin.setup(ctx);
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      await colonyTool.execute({ action: "add", name: "w1", brief: "init" }, { sessionID: "sess_coord" });

      await colonyTool.execute({ action: "channel", op: "create", channel: "live" }, { sessionID: "sess_coord" });
      await colonyTool.execute({ action: "channel", op: "create", channel: "old" }, { sessionID: "sess_coord" });
      await colonyTool.execute({ action: "channel", op: "archive", channel: "old" }, { sessionID: "sess_coord" });

      const unknownRes = JSON.parse(
        (await postTool.execute({ text: "hello @#ghost" }, { sessionID: "sess_coord" })).content,
      );
      expect(unknownRes.ok).toBe(true);
      expect(unknownRes.warnings).toEqual(["@#ghost addressed nobody (unknown channel)"]);

      const archivedRes = JSON.parse(
        (await postTool.execute({ text: "ping @#old" }, { sessionID: "sess_coord" })).content,
      );
      expect(archivedRes.ok).toBe(true);
      expect(archivedRes.warnings).toEqual(["@#old addressed nobody (archived channel)"]);

      const liveRes = JSON.parse(
        (await postTool.execute({ text: "ping @#live" }, { sessionID: "sess_coord" })).content,
      );
      expect(liveRes.ok).toBe(true);
      expect(liveRes.warnings).toBeUndefined();
    } finally {
      await cleanup?.();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("AA1: validateMemberName reserves monitor-N and narrator-N for their matching roles", () => {
    expect(() => validateMemberName("monitor-1", "worker")).toThrow(/Reserved role name/);
    expect(() => validateMemberName("narrator-2", "worker")).toThrow(/Reserved role name/);
    expect(() => validateMemberName("monitor", "verifier")).toThrow(/Reserved role name/);
    expect(validateMemberName("monitor-1", "monitor")).toBe("monitor-1");
    expect(validateMemberName("narrator-2", "narrator")).toBe("narrator-2");
    expect(validateMemberName("monitor-ops", "worker")).toBe("monitor-ops");
  });

  test("AA2: colony add rejects invalid n, mismatched n vs tasks, and empty task slices", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-addval-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "board.db");
    mkdirSync(repoDir, { recursive: true });
    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = await colonyRuntimePlugin.setup(ctx);
    try {
      const colonyTool = tools.get("colony");

      const badN = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w", brief: "do work", n: 0 }, { sessionID: "sess_coord" }))
          .content,
      );
      expect(badN.ok).toBe(false);
      expect(badN.error).toContain("n must be at least 1");

      const mismatch = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w", brief: "do work", n: 3, tasks: ["a", "b"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(mismatch.ok).toBe(false);
      expect(mismatch.error).toContain("must match len(tasks)");

      const blankSlice = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w", brief: "do work", tasks: ["ok", "   "] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(blankSlice.ok).toBe(false);
      expect(blankSlice.error).toContain("tasks[1] is empty");
    } finally {
      await cleanup?.();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("AA3: non-git workspace:branch writes .colony-dircopy marker and respects PluginOptions copy limits", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-dircopy-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "board.db");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "a.txt"), "alpha", "utf8");
    writeFileSync(join(repoDir, "b.txt"), "beta", "utf8");

    const { ctx, tools } = createHarness(repoDir, dbPath);
    ctx.options.branchCopyMaxEntries = 1;
    const cleanup = await colonyRuntimePlugin.setup(ctx);
    try {
      const colonyTool = tools.get("colony");
      const overCap = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w1", brief: "copy work", workspace: "branch" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(overCap.ok).toBe(false);
      expect(overCap.error).toContain("exceeds non-git copy limits");

      ctx.options.branchCopyMaxEntries = 20;
      const okSpawn = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w2", brief: "copy work", workspace: "branch" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(okSpawn.ok).toBe(true);
      const statusRes = JSON.parse(
        (await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content,
      );
      const w2Member = statusRes.members.find((m: any) => m.name === "w2");
      const wsDir = w2Member.workspace_dir;
      expect(existsSync(join(wsDir, DIRCOPY_MARKER_FILE))).toBe(true);
      const marker = JSON.parse(readFileSync(join(wsDir, DIRCOPY_MARKER_FILE), "utf8"));
      expect(marker.kind).toBe("dircopy");
    } finally {
      await cleanup?.();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("AA4: quota auto-resume posts [quota] pause, resume, and exhaustion notices on the board", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-quotapost-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "board.db");
    mkdirSync(repoDir, { recursive: true });
    const { ctx, tools, pushEvent } = createHarness(repoDir, dbPath);
    ctx.options.quotaResumeDelayMs = 20;
    const origPrompt = ctx.session.prompt;
    ctx.session.prompt = async (input: { sessionID: string; text: string }) => {
      if (input.text.includes("COLONY QUOTA RESUME")) {
        throw new Error("429 quota exceeded");
      }
      return origPrompt(input);
    };
    const cleanup = await colonyRuntimePlugin.setup(ctx);
    try {
      const colonyTool = tools.get("colony");
      const readTool = tools.get("read_board");
      const added = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "do work" }, { sessionID: "sess_coord" })).content,
      );
      const workerSession = added.spawned[0].session_id;

      pushEvent({
        type: "session.execution.failed",
        data: { sessionID: workerSession, error: "429 quota exceeded" },
      });
      await new Promise((r) => setTimeout(r, 240));

      const board = JSON.parse((await readTool.execute({ since: 0, limit: 50 }, { sessionID: "sess_coord" })).content);
      const quotaPosts = (board.posts as Array<{ text: string }>).map((p) => p.text).filter((t) => t.startsWith("[quota]"));
      expect(quotaPosts.some((t) => t.includes("paused on quota/rate limit (auto-resume 1/3"))).toBe(true);
      expect(quotaPosts.some((t) => t.includes("resuming after quota pause (attempt 1/3)"))).toBe(true);
      expect(quotaPosts.some((t) => t.includes("exhausted quota auto-resume (3 attempts)"))).toBe(true);
    } finally {
      await cleanup?.();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("completeColony with exitSession succeeds for coordinator after colony is already completed and rejects non-coordinators", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-exit-after-complete-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const updatedPermissions: Array<{ sessionID: string; permissions?: unknown[] }> = [];
    const emittedEvents: Array<{ evName: string; payload: any }> = [];
    const { ctx, tools } = createHarness(repoDir, dbPath);
    const origUpdate = ctx.session.update;
    ctx.session.update = async (input: { sessionID: string; permissions?: unknown[] }) => {
      updatedPermissions.push(input);
      return origUpdate(input);
    };
    const origRegister = (ctx as any).rpc?.register;
    if (origRegister) {
      (ctx as any).rpc.register = async (def: any, handlersArg: any) => {
        const reg = await origRegister(def, handlersArg);
        const origEmit = reg?.events?.emit;
        if (reg?.events) {
          reg.events.emit = (evName: string, payload: unknown) => {
            emittedEvents.push({ evName, payload });
            return origEmit?.(evName, payload);
          };
        }
        return reg;
      };
    }

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyTool = tools.get("colony");
      await colonyTool.execute({ action: "add", name: "w1", brief: "Work" }, { sessionID: "sess_coord" });

      const snapBefore = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const colonyId = snapBefore.colony.id as string;

      const completed = await handlers.completeColony({
        colonyId,
        callerSessionId: "sess_coord",
        sessionId: "sess_coord",
      });
      expect(completed.ok).toBe(true);
      expect(completed.status).toBe("completed");

      const nonCoordExit = await handlers.completeColony({
        colonyId,
        exitSession: true,
        callerSessionId: "sess_other",
        sessionId: "sess_other",
      });
      expect(nonCoordExit.ok).toBe(false);

      updatedPermissions.length = 0;
      emittedEvents.length = 0;

      const exitAfter = await handlers.completeColony({
        colonyId,
        exitSession: true,
        callerSessionId: "sess_coord",
        sessionId: "sess_coord",
        summary: "User exited after completion",
      });
      expect(exitAfter.ok).toBe(true);
      expect(exitAfter.status).toBe("completed");
      expect(
        updatedPermissions.some(
          (u) => u.sessionID === "sess_coord" && Array.isArray(u.permissions) && u.permissions.length === 0,
        ),
      ).toBe(true);
      expect(
        emittedEvents.some(
          (e) => e.evName === "changed" && e.payload?.reason === "session_exited" && e.payload?.handle === "sess_coord",
        ),
      ).toBe(true);

      const snapAfter = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snapAfter.colony).toBeNull();
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("verifier opening prompt includes baseline-at-spawn timing/attribution, handoff-ref comparison, and Markdown table guidance; coordinator protocol links board", () => {
    expect(COORDINATOR_PROTOCOL).toContain("[Open the Colony Board](colony://board)");

    const verifierPrompt = buildMemberOpeningPrompt({
      colonyId: "sw_verify_prompt",
      name: "verifier",
      role: "verifier",
      brief: "Verify implementation",
      workspaceMode: "inherit",
      workspaceDir: "/repo",
      ownedGlobs: [],
      channels: ["main"],
    });
    expect(verifierPrompt).toContain("[baseline]");
    expect(verifierPrompt).toContain("#seq");
    expect(verifierPrompt).toContain("Baseline-at-spawn");
    expect(verifierPrompt).toContain("Handoff-ref comparison");
    expect(verifierPrompt).toContain("| Check | Result |");
    expect(verifierPrompt).toContain('citing capture time, latest board `#seq` seen, and observed state compared against worker spawn/`[done]` (`#seq`)');
    expect(verifierPrompt).toContain('NEVER "pre-existing before writer" based only on observing an existing file in a late/parallel baseline');
    expect(verifierPrompt).toContain('baseline capture time vs writer spawn/handoff and file mtime, or true pre-writer capture');
    expect(verifierPrompt).toContain("report the baseline timing race / ambiguous state and verify against the worker's handoff `#seq`, mtime/hash, and diff");
    expect(verifierPrompt).toContain('Explicitly flag pre-existing targets only when evidence proves they existed prior to the writer running');
    expect(verifierPrompt).toContain('report the timing race/ambiguity and verify against worker handoff `#seq` + mtime/hash/diff');
    expect(verifierPrompt).toContain('do not attribute pre-existence without pre-writer evidence');
    expect(verifierPrompt).toContain("Start final verdict lines with `PASS` or `FAIL`");
  });

  test("parseVerifierVerdict parses PASS and FAIL posts containing Markdown | Check | Result | verification tables", () => {
    const passPost = [
      "@coordinator PASS — independent verification matches #4 against [baseline] #2.",
      "",
      "| Check | Result |",
      "| --- | --- |",
      "| Exists | OK (created after baseline) |",
      "| Tests | 28 passed, 0 failed |",
      "| Baseline vs Handoff #4 | Hash matches new artifact |",
      "| Verdict | PASS |",
    ].join("\n");
    expect(parseVerifierVerdict(passPost)).toBe("PASS");

    const failPost = [
      "@w1 FAIL — regression detected comparing #7 against [baseline] #1.",
      "",
      "| Check | Result |",
      "| --- | --- |",
      "| Typecheck | PASS |",
      "| Unit tests | 1 failing in src/parser.ts:44 |",
      "| Verdict | FAIL |",
      "",
      "Verdict: FAIL",
    ].join("\n");
    expect(parseVerifierVerdict(failPost)).toBe("FAIL");

    const labeledPassAfterTable = [
      "@coordinator Verification report for #9:",
      "",
      "| Check | Result |",
      "| --- | --- |",
      "| Diff | Clean |",
      "| Suite | Green |",
      "",
      "Final Verdict: PASS",
    ].join("\n");
    expect(parseVerifierVerdict(labeledPassAfterTable)).toBe("PASS");
  });

  test("colony tool actions (title, plan, status, complete) return board_link and numeric elapsed_ms", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-board-link-elapsed-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const coordCtx = { sessionID: "sess_coord" };

      const titleRes = JSON.parse(
        (await colonyTool.execute({ action: "title", title: "Link & Elapsed Test" }, coordCtx)).content,
      );
      expect(titleRes.ok).toBe(true);
      const colonyId = titleRes.colony_id as string;
      expect(titleRes.board_link).toBe(`colony://board/${colonyId}`);
      expect(typeof titleRes.elapsed_ms).toBe("number");
      expect(titleRes.elapsed_ms).toBeGreaterThanOrEqual(0);

      const planRes = JSON.parse(
        (await colonyTool.execute({ action: "plan", tasks: ["Unit A", "Unit B"] }, coordCtx)).content,
      );
      expect(planRes.ok).toBe(true);
      expect(planRes.board_link).toBe(`colony://board/${colonyId}`);
      expect(typeof planRes.elapsed_ms).toBe("number");
      expect(planRes.elapsed_ms).toBeGreaterThanOrEqual(0);

      const statusRes = JSON.parse((await colonyTool.execute({ action: "status" }, coordCtx)).content);
      expect(statusRes.ok).toBe(true);
      expect(statusRes.board_link).toBe(`colony://board/${colonyId}`);
      expect(typeof statusRes.elapsed_ms).toBe("number");
      expect(statusRes.elapsed_ms).toBeGreaterThanOrEqual(0);

      const completeRes = JSON.parse(
        (await colonyTool.execute({ action: "complete", summary: "All done" }, coordCtx)).content,
      );
      expect(completeRes.ok).toBe(true);
      expect(completeRes.board_link).toBe(`colony://board/${colonyId}`);
      expect(typeof completeRes.elapsed_ms).toBe("number");
      expect(completeRes.elapsed_ms).toBeGreaterThanOrEqual(0);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("autoSpawnVerifier persists to workspace-policy.json across plugin restarts", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-auto-verifier-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const dbPath = join(dataDir, "board.db");
    const policyPath = join(dataDir, "workspace-policy.json");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    // Phase 1: default true -> toggle false -> persisted to workspace-policy.json
    const h1 = createHarness(repoDir, dbPath);
    const cleanup1 = (await colonyRuntimePlugin.setup(h1.ctx)) as () => Promise<void>;
    try {
      const handlers = (h1.ctx as any)._rpcHandlers;
      expect((await handlers.getRoleConfig({})).autoSpawnVerifier).toBe(true);

      const setOff = await handlers.setAutoSpawnVerifier({ enabled: false });
      expect(setOff).toEqual({ ok: true, autoSpawnVerifier: false });

      expect(existsSync(policyPath)).toBe(true);
      const savedPolicy = JSON.parse(readFileSync(policyPath, "utf8")) as {
        autoAllowShell: boolean;
        autoSpawnMonitor: boolean;
        autoSpawnVerifier: boolean;
      };
      expect(savedPolicy.autoSpawnVerifier).toBe(false);
    } finally {
      await cleanup1();
    }

    // Phase 2: fresh plugin instance loads persisted false value
    const h2 = createHarness(repoDir, dbPath);
    const cleanup2 = (await colonyRuntimePlugin.setup(h2.ctx)) as () => Promise<void>;
    try {
      const handlers = (h2.ctx as any)._rpcHandlers;
      expect((await handlers.getRoleConfig({})).autoSpawnVerifier).toBe(false);

      const setOn = await handlers.setAutoSpawnVerifier({ enabled: true });
      expect(setOn).toEqual({ ok: true, autoSpawnVerifier: true });
      const savedPolicy = JSON.parse(readFileSync(policyPath, "utf8")) as {
        autoSpawnVerifier: boolean;
      };
      expect(savedPolicy.autoSpawnVerifier).toBe(true);
    } finally {
      await cleanup2();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("autoSpawnMonitor defaults to false and auto-spawns @monitor on first worker add when enabled via setAutoSpawnMonitor", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-auto-monitor-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const dbPath = join(dataDir, "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    // Phase 1: default false -> adding a worker does NOT spawn @monitor
    const h1 = createHarness(repoDir, dbPath);
    const cleanup1 = (await colonyRuntimePlugin.setup(h1.ctx)) as () => Promise<void>;
    try {
      const colonyTool = h1.tools.get("colony");
      const handlers = (h1.ctx as any)._rpcHandlers;
      expect((await handlers.getRoleConfig({})).autoSpawnMonitor).toBe(false);

      const add1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "First task" }, { sessionID: "sess_coord" }))
          .content,
      );
      expect(add1.ok).toBe(true);

      const snap1 = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap1.members.some((m: any) => m.role === "monitor")).toBe(false);

      // Enable autoSpawnMonitor -> persisted to workspace-policy.json
      const setRes = await handlers.setAutoSpawnMonitor({ enabled: true });
      expect(setRes).toEqual({ ok: true, autoSpawnMonitor: true });

      const policyPath = join(dataDir, "workspace-policy.json");
      expect(existsSync(policyPath)).toBe(true);
      const savedPolicy = JSON.parse(readFileSync(policyPath, "utf8")) as {
        autoAllowShell: boolean;
        autoSpawnMonitor: boolean;
      };
      expect(savedPolicy.autoSpawnMonitor).toBe(true);

      await handlers.completeColony({
        colonyId: snap1.colony.id,
        callerSessionId: "sess_coord",
        summary: "phase 1 done",
      });
    } finally {
      await cleanup1();
    }

    // Phase 2: fresh plugin instance loads persisted workspace-policy.json -> first worker add auto-spawns @monitor
    const h2 = createHarness(repoDir, dbPath);
    const cleanup2 = (await colonyRuntimePlugin.setup(h2.ctx)) as () => Promise<void>;
    try {
      const colonyTool = h2.tools.get("colony");
      const handlers = (h2.ctx as any)._rpcHandlers;
      expect((await handlers.getRoleConfig({})).autoSpawnMonitor).toBe(true);

      const addFirst = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work 1" }, { sessionID: "sess_coord" }))
          .content,
      );
      expect(addFirst.ok).toBe(true);

      let snap2 = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const monitorsAfterFirst = snap2.members.filter((m: any) => m.role === "monitor");
      expect(monitorsAfterFirst).toHaveLength(1);
      expect(monitorsAfterFirst[0].name).toBe("monitor");

      // Second worker add must NOT duplicate @monitor
      const addSecond = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w2", brief: "Work 2" }, { sessionID: "sess_coord" }))
          .content,
      );
      expect(addSecond.ok).toBe(true);

      snap2 = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap2.members.filter((m: any) => m.role === "monitor")).toHaveLength(1);
    } finally {
      await cleanup2();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("per-workspace setAutoAllowShell(true) persists to workspace-policy.json and updates live member sessions with allow shell permissions", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-auto-shell-live-"));
    const repoDir = join(root, "repo");
    const dataDir = join(root, "data");
    const dbPath = join(dataDir, "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const sessionUpdates: Array<{
      sessionID: string;
      permissions?: Array<{ action: string; resource: string; effect: string }>;
    }> = [];
    ctx.session.update = async (input: {
      sessionID: string;
      permissions?: Array<{ action: string; resource: string; effect: string }>;
    }) => {
      sessionUpdates.push(input);
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work 1" }, { sessionID: "sess_coord" })).content,
      );
      const addVer = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "verifier", role: "verifier", brief: "Verify work" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addW1.ok).toBe(true);
      expect(addVer.ok).toBe(true);
      const w1Sess = addW1.spawned[0].session_id as string;
      const verSess = addVer.spawned[0].session_id as string;

      sessionUpdates.length = 0;

      const res = await handlers.setAutoAllowShell({ enabled: true });
      expect(res).toEqual({ ok: true, autoAllowShell: true });

      const policyPath = join(dataDir, "workspace-policy.json");
      expect(existsSync(policyPath)).toBe(true);
      const savedPolicy = JSON.parse(readFileSync(policyPath, "utf8")) as {
        autoAllowShell: boolean;
        autoSpawnMonitor: boolean;
      };
      expect(savedPolicy.autoAllowShell).toBe(true);

      // Every live colony member receives a session.update with shell: allow
      for (const sid of ["sess_coord", w1Sess, verSess]) {
        const update = sessionUpdates.find((u) => u.sessionID === sid);
        expect(update).toBeDefined();
        const shellPerm = update?.permissions?.find((p) => p.action === "shell");
        expect(shellPerm?.effect).toBe("allow");
        const extPerm = update?.permissions?.find((p) => p.action === "external_directory");
        expect(extPerm?.effect).toBe("deny");
      }

      // Verifier still keeps edit: deny
      const verUpdate = sessionUpdates.find((u) => u.sessionID === verSess);
      expect(verUpdate?.permissions?.find((p) => p.action === "edit")?.effect).toBe("deny");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("R3: explicit verifier @qa posting [baseline] and immediately calling colony_wait receives [verify] citing worker [done] without redundant prompt queue", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r3-qa-wait-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const waitTool = tools.get("colony_wait");
      const handlers = (ctx as any)._rpcHandlers;

      const addWriter = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "writer", brief: "Write feature" }, { sessionID: "sess_coord" })).content,
      );
      const addChecker = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "checker", brief: "Check feature" }, { sessionID: "sess_coord" })).content,
      );
      const addQa = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "qa", role: "verifier", brief: "Verify feature" }, { sessionID: "sess_coord" })).content,
      );
      const writerSess = addWriter.spawned[0].session_id as string;
      const checkerSess = addChecker.spawned[0].session_id as string;
      const qaSess = addQa.spawned[0].session_id as string;

      // Both workers finish while @qa is still working on [baseline]
      const wDone = JSON.parse(
        (await postTool.execute({ text: "[done] @coordinator writer complete" }, { sessionID: writerSess })).content,
      );
      const cDone = JSON.parse(
        (await postTool.execute({ text: "[done] @coordinator checker complete" }, { sessionID: checkerSess })).content,
      );
      expect(wDone.ok).toBe(true);
      expect(cDone.ok).toBe(true);

      // @qa posts [baseline] and immediately calls colony_wait in the same turn
      const baseline = JSON.parse(
        (await postTool.execute({ text: "[baseline] captured initial test status" }, { sessionID: qaSess })).content,
      );
      expect(baseline.ok).toBe(true);
      expect(baseline.seq).toBeGreaterThan(cDone.seq);

      const promptsBeforeWait = prompts.filter((p) => p.sessionID === qaSess).length;
      const waitRes = JSON.parse(
        await Promise.race([
          waitTool.execute({ since: baseline.seq, mentions_only: true }, { sessionID: qaSess }).then((r: any) => r.content),
          new Promise<string>((_, reject) =>
            setTimeout(() => reject(new Error("colony_wait deadlocked waiting for [verify]")), 1500),
          ),
        ]),
      );

      expect(waitRes.woken).toBe(true);
      expect(Array.isArray(waitRes.posts)).toBe(true);
      const verifyPost = waitRes.posts.find((p: any) => /\[verify\]/i.test(p.text));
      expect(verifyPost).toBeDefined();
      expect(verifyPost.text).toContain(`#${cDone.seq}`);
      expect(verifyPost.text).not.toContain(`#${baseline.seq}`);

      // Waiter resolved directly — no redundant queued prompt on @qa
      const promptsAfterWait = prompts.filter((p) => p.sessionID === qaSess).length;
      expect(promptsAfterWait).toBe(promptsBeforeWait);

      // @qa posting PASS wakes the coordinator with completion handoff
      await postTool.execute({ text: "@coordinator PASS all checks green" }, { sessionID: qaSess });
      pushEvent({ type: "session.status", data: { sessionID: "sess_coord", status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 40));

      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.board_posts.some((p: any) => p.author === "qa" && /\bPASS\b/.test(p.body))).toBe(true);
      const coordPrompts = prompts.filter((p) => p.sessionID === "sess_coord");
      expect(coordPrompts.some((p) => /complete/i.test(p.text))).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("R3: multi-colony post_message returns colony_seq and @verifier alias wakes custom-named verifier @qa", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r3-seq-alias-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const waitTool = tools.get("colony_wait");
      const handlers = (ctx as any)._rpcHandlers;

      // Colony 1: advance global board_posts seq well above 1
      const c1Add = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Colony 1 work" }, { sessionID: "sess_coord" })).content,
      );
      const c1W1 = c1Add.spawned[0].session_id as string;
      await postTool.execute({ text: "msg 1" }, { sessionID: "sess_coord" });
      await postTool.execute({ text: "msg 2" }, { sessionID: "sess_coord" });
      await postTool.execute({ text: "[done] c1 finished" }, { sessionID: c1W1 });
      await colonyTool.execute({ action: "complete" }, { sessionID: "sess_coord" });

      // Colony 2: post_message must return per-colony colony_seq (starting near 1, not global seq)
      const c2Add = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "qa", role: "verifier", brief: "QA verifier" }, { sessionID: "sess_coord" })).content,
      );
      const qaSess = c2Add.spawned[0].session_id as string;
      const snap2 = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap2.colony.id).toBeDefined();

      const p1 = JSON.parse(
        (await postTool.execute({ text: "hello colony 2" }, { sessionID: "sess_coord" })).content,
      );
      expect(p1.ok).toBe(true);
      expect(p1.seq).toBeLessThanOrEqual(3);

      // @verifier alias wakes custom-named verifier @qa via colony_wait
      const waitPromise = waitTool
        .execute({ since: p1.seq, mentions_only: true }, { sessionID: qaSess })
        .then((r: any) => JSON.parse(r.content));

      await new Promise((r) => setTimeout(r, 15));
      const p2 = JSON.parse(
        (await postTool.execute({ text: "@verifier please check colony 2" }, { sessionID: "sess_coord" })).content,
      );
      expect(p2.seq).toBe(p1.seq + 1);

      const woken = await Promise.race([
        waitPromise,
        new Promise<any>((_, reject) =>
          setTimeout(() => reject(new Error("@verifier alias did not wake @qa")), 1500),
        ),
      ]);
      expect(woken.woken).toBe(true);
      expect(woken.posts.some((p: any) => p.seq === p2.seq && p.text.includes("@verifier"))).toBe(true);
      void prompts;
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Phase 1B: read_board seqs + byte budget, shard prompt metadata, worker helper add/kill, and @monitor resume", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-phase1b-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "hello\n");
    execFileSync("git", ["-C", repoDir, "add", "README.md"], { stdio: "ignore" });
    execFileSync(
      "git",
      ["-C", repoDir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
      { stdio: "ignore" },
    );

    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const readTool = tools.get("read_board");
      const handlers = (ctx as any)._rpcHandlers;

      // Plan with 1 unit, assign to w1 so all plan units are occupied
      const planRes = JSON.parse(
        (await colonyTool.execute({ action: "plan", tasks: ["Unit Alpha"] }, { sessionID: "sess_coord" })).content,
      );
      expect(planRes.ok).toBe(true);

      await colonyTool.execute(
        { action: "channel", op: "create", channel: "secret", topic: "secret" },
        { sessionID: "sess_coord" },
      );

      // Spawn w1 with #main + #secret consuming the only plan unit
      const addW1 = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w1", brief: "Lead worker", channels: ["main", "secret"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addW1.ok).toBe(true);
      const w1Sess = addW1.spawned[0].session_id as string;

      // Spawn verifier (cannot spawn helpers)
      const addVer = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "verifier", role: "verifier", brief: "Verify work", channels: ["main"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addVer.ok).toBe(true);
      const verSess = addVer.spawned[0].session_id as string;

      // (d) Worker helper add: succeeds even when all plan units are assigned, inherits channels, sets added_by
      const helperRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w1-helper", brief: "Helper subtask" },
            { sessionID: w1Sess },
          )
        ).content,
      );
      expect(helperRes.ok).toBe(true);
      const helperSess = helperRes.spawned[0].session_id as string;

      const statusAfterHelper = JSON.parse(
        (await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content,
      );
      const helperMember = statusAfterHelper.members.find((m: any) => m.name === "w1-helper");
      expect(helperMember.added_by).toBe("w1");
      expect(helperMember.channels).toContain("secret");

      // Worker rejections: role verifier, fork, unsubscribed channel
      const badRole = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "bad-ver", role: "verifier", brief: "nope" },
            { sessionID: w1Sess },
          )
        ).content,
      );
      expect(badRole.ok).toBe(false);
      expect(badRole.error).toContain("helper workers");

      const badFork = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "bad-fork", brief: "nope", fork: "w1" },
            { sessionID: w1Sess },
          )
        ).content,
      );
      expect(badFork.ok).toBe(false);
      expect(badFork.error).toContain("fork");

      // Verifier caller rejection
      const verAdd = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "ver-helper", brief: "nope" },
            { sessionID: verSess },
          )
        ).content,
      );
      expect(verAdd.ok).toBe(false);
      expect(verAdd.error).toContain("Only @coordinator or a live worker");

      // Worker can kill its own helper
      const killHelper = JSON.parse(
        (await colonyTool.execute({ action: "kill", name: "w1-helper" }, { sessionID: w1Sess })).content,
      );
      expect(killHelper.ok).toBe(true);
      expect(killHelper.killed).toEqual(["w1-helper"]);

      // (c) Homogeneous n:3 shard add passes shard copy metadata into opening prompt
      const planMore = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "scout", n: 3, brief: "Scout repo", channels: ["main"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      // Fails cleanly because plan has 0 open units for coordinator, so let's test worker homogeneous shards
      expect(planMore.ok).toBe(false);
      const shardRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "sub", n: 3, brief: "Homogeneous slice" },
            { sessionID: w1Sess },
          )
        ).content,
      );
      expect(shardRes.ok).toBe(true);
      expect(shardRes.spawned.length).toBe(3);
      for (let i = 0; i < 3; i++) {
        const sId = shardRes.spawned[i].session_id as string;
        const p = prompts.find((x) => x.sessionID === sId);
        expect(p).toBeDefined();
        expect(p!.text).toContain(`${i + 1}`);
        expect(p!.text).toContain("3");
      }

      // (a) read_board{seqs:[...]} selective lookup + channel isolation + does not advance last_read_seq
      const pubPost = JSON.parse(
        (await postTool.execute({ channel: "main", text: "public seq item" }, { sessionID: "sess_coord" })).content,
      );
      const secPost = JSON.parse(
        (await postTool.execute({ channel: "secret", text: "secret seq item" }, { sessionID: "sess_coord" })).content,
      );
      const beforeStatus = JSON.parse(
        (await readTool.execute({ status: true }, { sessionID: verSess })).content,
      );
      const verCursorBefore = beforeStatus.members.find((m: any) => m.name === "verifier").last_read_seq;

      const seqRead = JSON.parse(
        (await readTool.execute({ seqs: [pubPost.seq, secPost.seq] }, { sessionID: verSess })).content,
      );
      expect(seqRead.has_more).toBe(false);
      expect(seqRead.posts.some((p: any) => p.seq === pubPost.seq)).toBe(true);
      expect(seqRead.posts.some((p: any) => p.seq === secPost.seq)).toBe(false);

      const afterStatus = JSON.parse(
        (await readTool.execute({ status: true }, { sessionID: verSess })).content,
      );
      expect(afterStatus.members.find((m: any) => m.name === "verifier").last_read_seq).toBe(verCursorBefore);

      // (b) read_board MAX_READ_BOARD_BYTES truncation
      const bigBody = "x".repeat(30_000);
      const big1 = JSON.parse(
        (await postTool.execute({ channel: "main", text: `BIG1 ${bigBody}` }, { sessionID: "sess_coord" })).content,
      );
      const big2 = JSON.parse(
        (await postTool.execute({ channel: "main", text: `BIG2 ${bigBody}` }, { sessionID: "sess_coord" })).content,
      );
      const bigRead = JSON.parse(
        (await readTool.execute({ since: big1.seq - 1, limit: 10 }, { sessionID: "sess_coord" })).content,
      );
      expect(bigRead.has_more).toBe(true);
      expect(bigRead.posts.length).toBe(1);
      expect(bigRead.posts[0].seq).toBe(big1.seq);
      expect(bigRead.note).toContain(`since=${big1.seq}`);

      const coordStatusAfterBig = JSON.parse(
        (await readTool.execute({ status: true }, { sessionID: "sess_coord" })).content,
      );
      expect(coordStatusAfterBig.members.find((m: any) => m.name === "coordinator").last_read_seq).toBe(big1.seq);
      expect(big2.seq).toBeGreaterThan(big1.seq);

      // (e) @monitor resume resets monitor_nudge_count to 0
      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const rawDb = await openSqliteDatabase(dbPath);
      rawDb
        .prepare("UPDATE colonies SET monitor_nudge_count = 3, last_monitor_nudge_seq = 99 WHERE id = ?")
        .run(snap.colony.id);
      rawDb.close();

      await postTool.execute({ text: "@monitor resume checking please" }, { sessionID: "sess_coord" });

      const rawDbCheck = await openSqliteDatabase(dbPath);
      const row = rawDbCheck
        .prepare("SELECT monitor_nudge_count, last_monitor_nudge_seq FROM colonies WHERE id = ?")
        .get(snap.colony.id) as { monitor_nudge_count: number; last_monitor_nudge_seq: number };
      rawDbCheck.close();
      expect(row.monitor_nudge_count).toBe(0);
      expect(row.last_monitor_nudge_seq).toBe(0);
      void helperSess;
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("ensureCoordinator inherits coordinator session title when default title is used, and explicit title overrides it", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-session-title-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const origGet = ctx.session.get.bind(ctx.session);
    ctx.session.get = async (input: { sessionID: string }) => {
      const info = await origGet(input);
      if (input.sessionID === "sess_coord" && info) {
        return { ...info, title: "Colony GUI smoke test" };
      }
      return info;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      const colonyTool = tools.get("colony");
      const planRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "plan", tasks: ["Unit A"] },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(planRes.ok).toBe(true);

      const statusBefore = JSON.parse(
        (await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content,
      );
      expect(statusBefore.ok).toBe(true);
      expect(statusBefore.colony?.title).toBe("Colony GUI smoke test");

      const titleRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "title", title: "Custom Title" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(titleRes.ok).toBe(true);

      const statusAfter = JSON.parse(
        (await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content,
      );
      expect(statusAfter.ok).toBe(true);
      expect(statusAfter.colony?.title).toBe("Custom Title");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug 21: concurrent ensureCoordinator calls for a fresh session share one colony", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug21-ensure-race-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    // Slow session.get down so both tool calls enter ensureCoordinator before
    // the first caller's awaits settle — the exact race window in Bug #21.
    const origGet = ctx.session.get.bind(ctx.session);
    ctx.session.get = async (input: { sessionID: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return origGet(input);
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const handlers = (ctx as any)._rpcHandlers;

      // title and plan both invoke ensureCoordinator on a fresh session.
      const [titleResult, planResult] = await Promise.all([
        colonyTool.execute({ action: "title", title: "Alpha" }, { sessionID: "sess_coord" }),
        colonyTool.execute({ action: "plan", tasks: ["Unit A"] }, { sessionID: "sess_coord" }),
      ]);
      const titleRes = JSON.parse(titleResult.content);
      const planRes = JSON.parse(planResult.content);
      expect(titleRes.ok).toBe(true);
      expect(planRes.ok).toBe(true);
      const planColonyId = String(planRes.board_link ?? "").replace("colony://board/", "");
      expect(planColonyId).toBe(titleRes.colony_id);

      const statusRes = JSON.parse(
        (await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content,
      );
      expect(statusRes.ok).toBe(true);
      expect(statusRes.colony?.id).toBe(titleRes.colony_id);

      // Exactly one colony exists, and colony_created fired only once.
      const list = await handlers.listColonies({});
      expect(list.colonies).toHaveLength(1);
      expect(list.colonies[0].id).toBe(titleRes.colony_id);

      const rpcEvents = (ctx as any)._rpcEvents as Array<{ event: string; payload: any }>;
      expect(rpcEvents.filter((e) => e.payload?.reason === "colony_created")).toHaveLength(1);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  // Bug #27: switchMemberModelInPlace lock keys, killed-member races, and rerun prompt recovery.
  const readBug27MemberRow = async (dbPath: string) => {
    const rawDb = await openSqliteDatabase(dbPath);
    try {
      return rawDb
        .prepare(
          "SELECT name, state, model_provider, model_id, model_variant, last_error, paused_quota FROM members WHERE name = 'w1'",
        )
        .get() as {
        name: string;
        state: string;
        model_provider: string | null;
        model_id: string | null;
        model_variant: string | null;
        last_error: string | null;
        paused_quota: number;
      };
    } finally {
      rawDb.close();
    }
  };

  const setBug27MemberStateRaw = async (dbPath: string, state: string) => {
    const rawDb = await openSqliteDatabase(dbPath);
    try {
      rawDb.prepare("UPDATE members SET state = ? WHERE name = 'w1'").run(state);
    } finally {
      rawDb.close();
    }
  };

  test("Bug 27: concurrent switches via '@w1' and 'w1' serialize through the same lock", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug27-lock-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Bug 27 lock work" }, { sessionID: "sess_coord" }))
          .content,
      );
      expect(addRes.ok).toBe(true);
      const w1Sess = addRes.spawned[0].session_id as string;

      // The colony model action (no interrupt/rerun) only runs against a waiting member.
      await setBug27MemberStateRaw(dbPath, "waiting");

      const origSwitchModel = ctx.session.switchModel;
      let activeSwitches = 0;
      let maxActiveSwitches = 0;
      ctx.session.switchModel = async (input: any) => {
        activeSwitches++;
        maxActiveSwitches = Math.max(maxActiveSwitches, activeSwitches);
        try {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return await origSwitchModel(input);
        } finally {
          activeSwitches--;
        }
      };
      (ctx as any)._switched.length = 0;

      const [firstRaw, secondRaw] = await Promise.all([
        colonyTool.execute(
          { action: "model", name: "@w1", model: "openai/gpt-5.4#high" },
          { sessionID: "sess_coord" },
        ),
        colonyTool.execute(
          { action: "model", name: "w1", model: "anthropic/claude-sonnet-4-6#low" },
          { sessionID: "sess_coord" },
        ),
      ]);
      const first = JSON.parse(firstRaw.content);
      const second = JSON.parse(secondRaw.content);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(maxActiveSwitches).toBe(1);
      expect((ctx as any)._switched.filter((s: any) => s.sessionID === w1Sess)).toHaveLength(2);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug 27: member killed while resolveAndValidateModel is pending aborts before interrupt/switch/prompt", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug27-killed-resolve-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let releaseResolve = () => {};
    try {
      const colonyTool = tools.get("colony");
      const handlers = (ctx as any)._rpcHandlers;
      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Bug 27 killed resolve work" }, { sessionID: "sess_coord" }))
          .content,
      );
      expect(addRes.ok).toBe(true);
      const w1Sess = addRes.spawned[0].session_id as string;
      const promptsBefore = prompts.filter((p) => p.sessionID === w1Sess).length;
      (ctx as any)._switched.length = 0;
      (ctx as any)._interrupted.length = 0;

      // Gate the second model.list call: setRoleModel validates once, then
      // switchMemberModelInPlace validates again — that second call is the
      // in-flight resolve during which we kill the worker.
      const origList = ctx.model.list;
      let listCalls = 0;
      let enteredResolve = () => {};
      const enteredResolvePromise = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      const releasePromise = new Promise<void>((resolve) => {
        releaseResolve = resolve;
      });
      ctx.model.list = async () => {
        listCalls++;
        if (listCalls === 2) {
          enteredResolve();
          await releasePromise;
        }
        return origList();
      };

      const switchPromise = handlers.setRoleModel({
        role: "worker",
        model: "openai/gpt-5.4#high",
        sessionId: "sess_coord",
      });
      switchPromise.catch(() => {});
      await Promise.race([
        enteredResolvePromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("timed out waiting for gated resolveAndValidateModel")), 3000),
        ),
      ]);

      await setBug27MemberStateRaw(dbPath, "killed");
      releaseResolve();
      releaseResolve = () => {};

      const res = await switchPromise;
      expect(res.ok).toBe(false);
      expect(res.error).toContain('Cannot switch model of killed member "@w1"');
      expect(res.switchedMembers).toEqual([]);
      expect(res.rerunMembers).toEqual([]);
      expect((ctx as any)._interrupted).not.toContain(w1Sess);
      expect((ctx as any)._switched.some((s: any) => s.sessionID === w1Sess)).toBe(false);
      expect(prompts.filter((p) => p.sessionID === w1Sess)).toHaveLength(promptsBefore);

      const row = await readBug27MemberRow(dbPath);
      expect(row.state).toBe("killed");
      expect(row.model_id).not.toBe("gpt-5.4");
    } finally {
      releaseResolve();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug 27: member killed while ctx.session.switchModel is pending gets no rerun prompt", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug27-killed-switch-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let releaseSwitch = () => {};
    try {
      const colonyTool = tools.get("colony");
      const handlers = (ctx as any)._rpcHandlers;
      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Bug 27 killed switch work" }, { sessionID: "sess_coord" }))
          .content,
      );
      expect(addRes.ok).toBe(true);
      const w1Sess = addRes.spawned[0].session_id as string;
      const promptsBefore = prompts.filter((p) => p.sessionID === w1Sess).length;

      const origSwitchModel = ctx.session.switchModel;
      let enteredSwitch = () => {};
      const enteredSwitchPromise = new Promise<void>((resolve) => {
        enteredSwitch = resolve;
      });
      const releasePromise = new Promise<void>((resolve) => {
        releaseSwitch = resolve;
      });
      let switchGateUsed = false;
      ctx.session.switchModel = async (input: any) => {
        if (!switchGateUsed) {
          switchGateUsed = true;
          enteredSwitch();
          await releasePromise;
        }
        return origSwitchModel(input);
      };

      const switchPromise = handlers.setRoleModel({
        role: "worker",
        model: "openai/gpt-5.4#high",
        sessionId: "sess_coord",
      });
      switchPromise.catch(() => {});
      await Promise.race([
        enteredSwitchPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("timed out waiting for gated ctx.session.switchModel")), 3000),
        ),
      ]);

      await setBug27MemberStateRaw(dbPath, "killed");
      releaseSwitch();
      releaseSwitch = () => {};

      const res = await switchPromise;
      expect(res.ok).toBe(true);
      expect(res.rerunMembers).toEqual([]);
      expect(prompts.filter((p) => p.sessionID === w1Sess)).toHaveLength(promptsBefore);

      const row = await readBug27MemberRow(dbPath);
      expect(row.state).toBe("killed");
    } finally {
      releaseSwitch();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  const runBug27RerunFailureScenario = async (
    slug: string,
    promptErrorMessage: string,
    expectedLastError: string,
    expectedPausedQuota: number,
  ) => {
    const root = mkdtempSync(join(tmpdir(), slug));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const handlers = (ctx as any)._rpcHandlers;
      const addRes = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w1", brief: "Bug 27 rerun failure work" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addRes.ok).toBe(true);
      const w1Sess = addRes.spawned[0].session_id as string;

      const origPrompt = ctx.session.prompt;
      ctx.session.prompt = async (input: any) => {
        if (input.sessionID === w1Sess && String(input.text).includes("COLONY MODEL SWITCHED")) {
          throw new Error(promptErrorMessage);
        }
        return origPrompt(input);
      };

      const rpcEvents = (ctx as any)._rpcEvents as Array<{ event: string; payload: any }>;
      const eventsBefore = rpcEvents.length;

      const res = await handlers.setRoleModel({
        role: "worker",
        model: "openai/gpt-5.4#high",
        sessionId: "sess_coord",
      });

      // The caller receives the rerun prompt error even though the switch succeeded.
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain(promptErrorMessage);
      expect((ctx as any)._switched.some((s: any) => s.sessionID === w1Sess && s.model.id === "gpt-5.4")).toBe(true);

      const row = await readBug27MemberRow(dbPath);
      expect(row.model_provider).toBe("openai");
      expect(row.model_id).toBe("gpt-5.4");
      expect(row.model_variant).toBe("high");
      expect(row.state).toBe("waiting");
      expect(row.last_error).toBe(expectedLastError);
      expect(row.paused_quota).toBe(expectedPausedQuota);

      expect(
        rpcEvents.slice(eventsBefore).some((e) => e.payload?.reason === "member_model_changed" && e.payload?.handle === "w1"),
      ).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  };

  test("Bug 27: rerun prompt quota failure resets to waiting paused_quota=1, keeps switched model, and emits member_model_changed", async () => {
    await runBug27RerunFailureScenario(
      "colony-bug27-rerun-quota-",
      "429 quota exceeded",
      "Quota/rate limit reached",
      1,
    );
  });

  test("Bug 27: rerun prompt generic failure resets to waiting with last_error, keeps switched model, and emits member_model_changed", async () => {
    await runBug27RerunFailureScenario(
      "colony-bug27-rerun-generic-",
      "provider exploded",
      "provider exploded",
      0,
    );
  });

  test("Bug 7: non-parked coordinator wakes for earlier unread [blocked] handoff once sibling finishes without @coordinator, without double-waking", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug7-unread-handoff-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    (ctx as any).options.autoSpawnVerifier = false;
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "worker-1", brief: "Schema work" }, { sessionID: "sess_coord" })).content,
      );
      const addW2 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "worker-2", brief: "UI work" }, { sessionID: "sess_coord" })).content,
      );
      expect(addW1.ok).toBe(true);
      expect(addW2.ok).toBe(true);
      const w1Sess = addW1.spawned[0].session_id as string;
      const w2Sess = addW2.spawned[0].session_id as string;

      // Put @coordinator in waiting (non-parked idle) state.
      pushEvent({ type: "session.status", data: { sessionID: "sess_coord", status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 25));

      // @worker-1 posts @coordinator [blocked] while @worker-2 is still working.
      await postTool.execute({ text: "@coordinator [blocked] need schema decision" }, { sessionID: w1Sess });
      // Transition @worker-1 to idle while track remains open.
      pushEvent({ type: "session.status", data: { sessionID: w1Sess, status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 25));

      let snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.find((m: any) => m.name === "worker-1").track_status).toBe("open");
      expect(snap.members.find((m: any) => m.name === "worker-2").state).toBe("working");
      expect(prompts.filter((p) => p.sessionID === "sess_coord").length).toBe(0);

      // @worker-2 finishes without mentioning @coordinator -> anyWorking becomes false, allWorkersDone is still false.
      await postTool.execute({ text: "[done] finished UI" }, { sessionID: w2Sess });
      await new Promise((r) => setTimeout(r, 25));

      const coordPrompts = prompts.filter((p) => p.sessionID === "sess_coord");
      expect(coordPrompts.length).toBe(1);
      expect(coordPrompts[0].text).toContain("Colony handoff ready on board");

      // Subsequent idle events must not double-wake @coordinator.
      pushEvent({ type: "session.idle", data: { sessionID: "sess_coord" } });
      pushEvent({ type: "session.idle", data: { sessionID: w2Sess } });
      await new Promise((r) => setTimeout(r, 25));
      expect(prompts.filter((p) => p.sessionID === "sess_coord").length).toBe(1);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug 9: incremental VERIFIED summary after busy verifier prevents duplicate incremental [verify] while still requiring final [verify]", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug9-dup-incremental-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, pushEvent } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "worker-1", brief: "Track 1" }, { sessionID: "sess_coord" })).content,
      );
      const addW2 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "worker-2", brief: "Track 2" }, { sessionID: "sess_coord" })).content,
      );
      const addVer = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "verifier", role: "verifier", brief: "Verify tracks" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addW1.ok).toBe(true);
      expect(addW2.ok).toBe(true);
      expect(addVer.ok).toBe(true);
      const w1Sess = addW1.spawned[0].session_id as string;
      const w2Sess = addW2.spawned[0].session_id as string;
      const verSess = addVer.spawned[0].session_id as string;

      // Ensure verifier is actively working when worker-1 posts [done].
      pushEvent({ type: "session.status", data: { sessionID: verSess, status: { type: "busy" } } });
      await new Promise((r) => setTimeout(r, 25));

      // 1. @worker-1 posts [done] while @worker-2 is still open and @verifier is already working.
      await postTool.execute({ text: "[done] finished track 1" }, { sessionID: w1Sess });
      await new Promise((r) => setTimeout(r, 25));

      let snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.find((m: any) => m.name === "worker-1").track_status).toBe("done");
      expect(snap.members.find((m: any) => m.name === "worker-2").track_status).toBe("open");
      expect(
        snap.board_posts.filter((p: any) => p.author === "coordinator" && /\[verify\]/i.test(p.body)),
      ).toHaveLength(0);

      // 2. @verifier posts incremental VERIFIED summary (withholding final PASS) and goes idle.
      // Mentioning @worker-1 wakes worker-1 back to working, so settle worker-1 idle afterward.
      await postTool.execute(
        { text: "@coordinator VERIFIED @worker-1's track (reserving final PASS)" },
        { sessionID: verSess },
      );
      pushEvent({ type: "session.status", data: { sessionID: w1Sess, status: { type: "idle" } } });
      pushEvent({ type: "session.status", data: { sessionID: verSess, status: { type: "idle" } } });
      await new Promise((r) => setTimeout(r, 25));

      // 3. No duplicate incremental [verify] post is emitted for @worker-1's [done] post.
      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(
        snap.board_posts.filter((p: any) => p.author === "coordinator" && /\[verify\]/i.test(p.body)),
      ).toHaveLength(0);

      // 4. When @worker-2 later finishes (all work done), final [verify] IS still requested because hasFreshPass is false.
      await postTool.execute({ text: "[done] finished track 2" }, { sessionID: w2Sess });
      await new Promise((r) => setTimeout(r, 25));

      snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const verifyPosts = snap.board_posts.filter(
        (p: any) => p.author === "coordinator" && /\[verify\]/i.test(p.body),
      );
      expect(verifyPosts).toHaveLength(1);
      expect(verifyPosts[0].body).toContain("All worker tracks are complete");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug #10: colony kill pre-validates authorization atomically before mutating any matched group target", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug10-atomic-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools } = createHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony")!;
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Caller" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;

      // Spawn a w1-owned helper and a coordinator-owned helper, then assign both the same group_prefix.
      const addOwned = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "grp-1", brief: "Owned by w1" }, { sessionID: w1Sess })).content,
      );
      const addUnowned = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "grp-2", brief: "Owned by coordinator" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addOwned.ok).toBe(true);
      expect(addUnowned.ok).toBe(true);

      const rawDb = await openSqliteDatabase(dbPath);
      rawDb
        .prepare("UPDATE members SET group_prefix = ? WHERE name IN ('grp-1', 'grp-2')")
        .run("grp");
      rawDb.close();

      // Non-coordinator w1 attempts to kill the group prefix matching both grp-1 (owned) and grp-2 (unowned).
      const killRes = JSON.parse(
        (await colonyTool.execute({ action: "kill", name: "grp" }, { sessionID: w1Sess })).content,
      );
      expect(killRes.ok).toBe(false);
      expect(String(killRes.error)).toContain("@grp-2");

      // Neither member may be killed (zero partial kills).
      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      expect(snap.members.find((m: any) => m.name === "grp-1")?.state).not.toBe("killed");
      expect(snap.members.find((m: any) => m.name === "grp-2")?.state).not.toBe("killed");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug #10: killing the last working worker cancels quota auto-resume and wakes idle coordinator", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug10-wake-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    ctx.options.quotaResumeDelayMs = 80;
    ctx.options.autoSpawnVerifier = false;
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony")!;
      const postTool = tools.get("post_message")!;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Done worker" }, { sessionID: "sess_coord" }))
          .content,
      );
      const addW2 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w2", brief: "Open worker" }, { sessionID: "sess_coord" }))
          .content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;
      const w2Sess = addW2.spawned[0].session_id as string;

      // w1 finishes while w2 is still working.
      await postTool.execute({ text: "[done] track 1 complete" }, { sessionID: w1Sess });
      pushEvent({ type: "session.status", data: { sessionID: w1Sess, status: { type: "idle" } } });

      // Put coordinator idle (waiting) and schedule a pending quota auto-resume timer on w2.
      pushEvent({ type: "session.status", data: { sessionID: "sess_coord", status: { type: "idle" } } });
      pushEvent({
        type: "session.error",
        data: { sessionID: w2Sess, error: "429 rate limit exceeded" },
      });
      await new Promise((r) => setTimeout(r, 20));

      const promptsBeforeKill = prompts.filter((p) => p.sessionID === "sess_coord").length;
      const workerPromptsBeforeKill = prompts.filter((p) => p.sessionID === w2Sess).length;

      // Kill the last open/working worker.
      const killRes = JSON.parse(
        (await colonyTool.execute({ action: "kill", name: "w2" }, { sessionID: "sess_coord" })).content,
      );
      expect(killRes.ok).toBe(true);

      // Wait past quotaResumeDelayMs so any uncancelled timer would have fired.
      await new Promise((r) => setTimeout(r, 120));

      const coordPromptsAfterKill = prompts.filter((p) => p.sessionID === "sess_coord").length;
      const workerPromptsAfterKill = prompts.filter((p) => p.sessionID === w2Sess).length;
      expect(workerPromptsAfterKill).toBe(workerPromptsBeforeKill);
      expect(coordPromptsAfterKill).toBeGreaterThan(promptsBeforeKill);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug #14: zombie 'working' worker reclaim aborts waiters, cancels quota timers, and respects active tool calls", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug14-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(join(root, "data"), { recursive: true });
    const rawDb = await openSqliteDatabase(dbPath);
    const db = new ColonyBoardDB(rawDb, join(root, "data"));

    try {
      const created = db.createColonyWithCoordinator({
        title: "Stale colony",
        objective: "old",
        coordinatorSessionId: "sess_old_coord",
        workspaceDir: repoDir,
      });
      // This fixture represents a fully initialized (ready) colony that later went stale.
      expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
      const worker = db.insertMember({
        colonyId: created.colony.id,
        name: "zombie-w1",
        sessionId: "sess_zombie_w1",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: repoDir,
        brief: "old work",
        state: "working",
      });
      const oldTs = Date.now() - 10 * 60 * 1000;
      (rawDb as any).prepare("UPDATE colonies SET updated_at = ? WHERE id = ?").run(oldTs, created.colony.id);
      (rawDb as any).prepare("UPDATE members SET last_active_at = ? WHERE colony_id = ?").run(oldTs, created.colony.id);

      const commands = new Map<string, any>();
      const syntheticCalls: any[] = [];
      const abortedWaiters: string[] = [];
      const cancelledQuota: Array<{ id: string; reset: boolean | undefined }> = [];
      let activeTools = 1;
      let allowEnsure = false;

      const ctx: any = {
        command: {
          async transform(fn: Function) {
            fn({ add: (def: any) => commands.set(def.name, def) });
          },
        },
        session: {
          async synthetic(args: any) {
            syntheticCalls.push(args);
          },
          async interrupt() {},
          async prompt() {},
        },
        model: { async list() { return []; } },
      };

      await registerColonyCommands(ctx, {
        db,
        stallTimeoutMs: 180_000,
        exitedSessionColony: new Map(),
        getRpcHandlers: () => undefined,
        ensureCoordinator: async (sessionId, title, objective) => {
          if (!allowEnsure) {
            throw new WorkspaceConflictError("Workspace already has an active colony 'sw_old' (Old).");
          }
          const next = db.createColonyWithCoordinator({
            title: title ?? "New",
            objective: objective ?? "New",
            coordinatorSessionId: sessionId,
            workspaceDir: repoDir,
          });
          return { colonyId: next.colony.id, coordinator: next.coordinator };
        },
        getActiveToolCount: (sid) => (sid === "sess_zombie_w1" ? activeTools : 0),
        resolveWaiterAborted: (memberId) => abortedWaiters.push(memberId),
        cancelQuotaAutoResume: (memberId, resetAttempts) => cancelledQuota.push({ id: memberId, reset: resetAttempts }),
        emitColonyChanged: () => {},
      });

      const colonyCmd = commands.get("colony")!;

      // Active tool call > 0 still blocks reclaim even when inactive past zombieThresholdMs.
      await colonyCmd.execute({ sessionID: "sess_new_coord", prompt: "New work" });
      expect(db.getColony(created.colony.id)!.status).toBe("running");
      expect(abortedWaiters).toEqual([]);
      expect(cancelledQuota).toEqual([]);
      expect(syntheticCalls).toHaveLength(1);
      expect(syntheticCalls[0].text).toContain("active tool call");

      // Once active tool count drops to 0, zombie reclaim succeeds and cleans up waiters/quota timers.
      activeTools = 0;
      allowEnsure = true;
      // Fail first ensureCoordinator call so orphan reclaim runs, then succeed on retry.
      let ensureCalls = 0;
      commands.clear();
      await registerColonyCommands(ctx, {
        db,
        stallTimeoutMs: 180_000,
        exitedSessionColony: new Map(),
        getRpcHandlers: () => undefined,
        ensureCoordinator: async (sessionId, title, objective) => {
          ensureCalls++;
          if (ensureCalls === 1) throw new WorkspaceConflictError("Workspace already has an active colony 'sw_old' (Old).");
          const next = db.createColonyWithCoordinator({
            title: title ?? "New",
            objective: objective ?? "New",
            coordinatorSessionId: sessionId,
            workspaceDir: repoDir,
          });
          return { colonyId: next.colony.id, coordinator: next.coordinator };
        },
        getActiveToolCount: () => 0,
        resolveWaiterAborted: (memberId) => abortedWaiters.push(memberId),
        cancelQuotaAutoResume: (memberId, resetAttempts) => cancelledQuota.push({ id: memberId, reset: resetAttempts }),
        emitColonyChanged: () => {},
      });

      await commands.get("colony")!.execute({ sessionID: "sess_new_coord", prompt: "New work" });
      expect(db.getColony(created.colony.id)!.status).toBe("interrupted");
      expect(abortedWaiters.sort()).toEqual([created.coordinator.id, worker.id].sort());
      expect(cancelledQuota.map((q) => `${q.id}:${q.reset}`).sort()).toEqual(
        [`${created.coordinator.id}:true`, `${worker.id}:true`].sort(),
      );
      expect(db.getActiveColonies()).toHaveLength(1);
    } finally {
      db.close();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Bug #22: failed multi-shard colony add rolls back earlier shards and posts a [system] notice on main", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-bug22-rollback-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools } = createHarness(repoDir, dbPath);
    let createCalls = 0;
    const origCreate = ctx.session.create.bind(ctx.session);
    ctx.session.create = async (args: any) => {
      createCalls++;
      if (createCalls === 3) {
        throw new Error("Simulated shard-3 session create failure");
      }
      return origCreate(args);
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony")!;
      const handlers = (ctx as any)._rpcHandlers;

      const addRes = JSON.parse(
        (
          await colonyTool.execute(
            {
              action: "add",
              name: "shard",
              brief: "Process shard",
              tasks: ["Slice 1", "Slice 2", "Slice 3"],
            },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addRes.ok).toBe(false);
      expect(String(addRes.error)).toContain("Simulated shard-3 session create failure");

      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const s1 = snap.members.find((m: any) => m.name === "shard-1");
      const s2 = snap.members.find((m: any) => m.name === "shard-2");
      expect(s1?.state).toBe("killed");
      expect(s2?.state).toBe("killed");

      const rollbackPosts = snap.board_posts.filter(
        (p: any) => p.channel === "main" && p.author === "system" && p.body.includes("[system]"),
      );
      expect(rollbackPosts).toHaveLength(1);
      expect(rollbackPosts[0].body).toContain("@shard-1");
      expect(rollbackPosts[0].body).toContain("@shard-2");
      expect(rollbackPosts[0].body).not.toContain("@shard-3");
      expect(rollbackPosts[0].body).toContain("Simulated shard-3 session create failure");
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Audit HIGH 1: suspended exit cleanup for colony A is serialized with replacement colony B init (RPC teardown)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-audit-h1-rpc-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };

    let sessionModel: { providerID: string; id: string } = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") return { id: "sess_reenter", model: { ...sessionModel } };
      return origGet(arg);
    };
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      await origSwitch(input);
      if (input?.sessionID === "sess_reenter") sessionModel = { ...input.model };
    };

    const timeline: string[] = [];
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    let cleanupGated = false;
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    let signalCleanupEntered!: () => void;
    const cleanupEntered = new Promise<void>((resolve) => {
      signalCleanupEntered = resolve;
    });
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any) => {
      if (
        !cleanupGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length === 0
      ) {
        cleanupGated = true;
        signalCleanupEntered();
        await cleanupGate;
      }
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      if (arg?.sessionID === "sess_reenter") {
        timeline.push(`permissions:${Array.isArray(arg.permissions) ? arg.permissions.length : "?"}`);
      }
      return origUpdate ? await origUpdate(arg) : undefined;
    };

    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        if (evName === "changed" && payload && typeof payload === "object") {
          const p = payload as any;
          if (p.reason === "colony_created" || p.reason === "session_exited" || p.reason === "colony_completed") {
            timeline.push(`event:${p.reason}:${p.colonyId}`);
          }
        }
        return origEmit(evName, payload);
      };
      return reg;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      const firstSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(firstSnap.colony).not.toBeNull();
      const colonyA = firstSnap.colony.id as string;
      expect(sessionModel.id).toBe("gpt-5.4");

      const exitPromise = handlers.completeColony({
        colonyId: colonyA,
        exitSession: true,
        callerSessionId: "sess_reenter",
        sessionId: "sess_reenter",
        summary: "Exited Colony mode",
      });
      await cleanupEntered;

      // Replacement colony B starts while A's permission cleanup is
      // suspended inside its host await.
      let bStarted = false;
      const startB = colonyCmd
        .execute({ sessionID: "sess_reenter", prompt: "Second task" })
        .then(() => {
          bStarted = true;
        });
      await new Promise((r) => setTimeout(r, 30));

      // A's cleanup holds the session lifecycle lock: B must not initialize
      // (and cannot be clobbered) until A's cleanup finishes.
      expect(bStarted).toBe(false);
      expect(
        emitted.some(
          (e) =>
            e.evName === "changed" &&
            e.payload?.reason === "colony_created" &&
            e.payload?.colonyId !== colonyA,
        ),
      ).toBe(false);

      releaseCleanup();
      const exitRes = await exitPromise;
      await startB;
      expect(exitRes.ok).toBe(true);
      expect(exitRes.status).toBe("completed");
      expect(bStarted).toBe(true);

      const secondSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(secondSnap.colony).not.toBeNull();
      const colonyB = secondSnap.colony.id as string;
      expect(colonyB).not.toBe(colonyA);
      expect(secondSnap.colony.status).toBe("running");
      expect(secondSnap.members.find((m: any) => m.name === "coordinator").model).toBe("openai/gpt-5.4");
      expect(sessionModel.id).toBe("gpt-5.4");

      // B's permissions must be the final session update; A's clear happened
      // before B started, and A emitted session_exited before B's creation.
      const sessionUpdates = permissionUpdates.filter((u) => u.sessionID === "sess_reenter");
      const lastUpdate = sessionUpdates[sessionUpdates.length - 1];
      expect(Array.isArray(lastUpdate.permissions) ? lastUpdate.permissions.length : 0).toBeGreaterThan(0);
      expect((lastUpdate.permissions as unknown[]).length).toBe(
        (sessionUpdates[0].permissions as unknown[]).length,
      );
      const exitEventIdx = timeline.indexOf(`event:session_exited:${colonyA}`);
      const bCreatedIdx = timeline.indexOf(`event:colony_created:${colonyB}`);
      expect(exitEventIdx).toBeGreaterThanOrEqual(0);
      expect(bCreatedIdx).toBeGreaterThan(exitEventIdx);
      expect(timeline.slice(bCreatedIdx).some((t) => t.startsWith("event:session_exited"))).toBe(false);
      expect(timeline.slice(bCreatedIdx).includes("permissions:0")).toBe(false);
    } finally {
      releaseCleanup?.();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Audit HIGH 1: suspended delayed terminal-exit cleanup for colony A is serialized with colony B init", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-audit-h1-terminal-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };

    let sessionModel: { providerID: string; id: string } = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") return { id: "sess_reenter", model: { ...sessionModel } };
      return origGet(arg);
    };
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      await origSwitch(input);
      if (input?.sessionID === "sess_reenter") sessionModel = { ...input.model };
    };

    let gateCleanup = false;
    let cleanupGated = false;
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    let signalCleanupEntered!: () => void;
    const cleanupEntered = new Promise<void>((resolve) => {
      signalCleanupEntered = resolve;
    });
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any) => {
      if (
        gateCleanup &&
        !cleanupGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length === 0
      ) {
        cleanupGated = true;
        signalCleanupEntered();
        await cleanupGate;
      }
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      return origUpdate ? await origUpdate(arg) : undefined;
    };

    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      const firstSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      const colonyA = firstSnap.colony.id as string;

      // Finish A without exiting; the session returns to its pre-colony model.
      const completedA = await handlers.completeColony({ colonyId: colonyA, callerSessionId: "sess_reenter" });
      expect(completedA.ok).toBe(true);
      expect(sessionModel.id).toBe("claude-sonnet-4-6");

      gateCleanup = true;
      const exitPromise = handlers.completeColony({
        colonyId: colonyA,
        exitSession: true,
        callerSessionId: "sess_reenter",
        sessionId: "sess_reenter",
        summary: "Delayed exit for A",
      });
      await cleanupEntered;

      let bStarted = false;
      const startB = colonyCmd
        .execute({ sessionID: "sess_reenter", prompt: "Second task" })
        .then(() => {
          bStarted = true;
        });
      await new Promise((r) => setTimeout(r, 30));
      expect(bStarted).toBe(false);

      releaseCleanup();
      const exitRes = await exitPromise;
      await startB;
      expect(exitRes.ok).toBe(true);
      expect(exitRes.status).toBe("completed");
      expect(bStarted).toBe(true);

      const secondSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(secondSnap.colony).not.toBeNull();
      expect(secondSnap.colony.id).not.toBe(colonyA);
      expect(secondSnap.colony.status).toBe("running");
      expect(secondSnap.members.find((m: any) => m.name === "coordinator").model).toBe("openai/gpt-5.4");
      expect(sessionModel.id).toBe("gpt-5.4");

      const sessionUpdates = permissionUpdates.filter((u) => u.sessionID === "sess_reenter");
      const lastUpdate = sessionUpdates[sessionUpdates.length - 1];
      expect((lastUpdate.permissions as unknown[]).length).toBeGreaterThan(0);

      // The delayed A exit event must precede B's start, never trail it.
      const createdBIdx = emitted.findIndex(
        (e) => e.evName === "changed" && e.payload?.reason === "colony_created" && e.payload?.colonyId !== colonyA,
      );
      const exitedAIdx = emitted.findIndex(
        (e) =>
          e.evName === "changed" &&
          e.payload?.reason === "session_exited" &&
          e.payload?.colonyId === colonyA,
      );
      expect(createdBIdx).toBeGreaterThanOrEqual(0);
      expect(exitedAIdx).toBeGreaterThanOrEqual(0);
      expect(exitedAIdx).toBeLessThan(createdBIdx);
      expect(
        emitted
          .slice(createdBIdx)
          .some((e) => e.evName === "changed" && e.payload?.reason === "session_exited"),
      ).toBe(false);
    } finally {
      releaseCleanup?.();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Audit HIGH 1: suspended tool-completion cleanup for colony A is serialized with colony B init", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-audit-h1-tool-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };

    let sessionModel: { providerID: string; id: string } = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") return { id: "sess_reenter", model: { ...sessionModel } };
      return origGet(arg);
    };
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      await origSwitch(input);
      if (input?.sessionID === "sess_reenter") sessionModel = { ...input.model };
    };

    let cleanupGated = false;
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    let signalCleanupEntered!: () => void;
    const cleanupEntered = new Promise<void>((resolve) => {
      signalCleanupEntered = resolve;
    });
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any) => {
      if (
        !cleanupGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length === 0
      ) {
        cleanupGated = true;
        signalCleanupEntered();
        await cleanupGate;
      }
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;

      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      const firstSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      const colonyA = firstSnap.colony.id as string;
      expect(sessionModel.id).toBe("gpt-5.4");

      const toolCompletePromise = colonyTool.execute({ action: "complete" }, { sessionID: "sess_reenter" });
      await cleanupEntered;

      let bStarted = false;
      const startB = colonyCmd
        .execute({ sessionID: "sess_reenter", prompt: "Second task" })
        .then(() => {
          bStarted = true;
        });
      await new Promise((r) => setTimeout(r, 30));
      expect(bStarted).toBe(false);

      releaseCleanup();
      const toolRes = JSON.parse((await toolCompletePromise).content);
      await startB;
      expect(toolRes.ok).toBe(true);
      expect(toolRes.status).toBe("completed");
      expect(bStarted).toBe(true);

      const secondSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(secondSnap.colony).not.toBeNull();
      expect(secondSnap.colony.id).not.toBe(colonyA);
      expect(secondSnap.colony.status).toBe("running");
      expect(secondSnap.members.find((m: any) => m.name === "coordinator").model).toBe("openai/gpt-5.4");
      expect(sessionModel.id).toBe("gpt-5.4");

      const sessionUpdates = permissionUpdates.filter((u) => u.sessionID === "sess_reenter");
      const lastUpdate = sessionUpdates[sessionUpdates.length - 1];
      expect((lastUpdate.permissions as unknown[]).length).toBeGreaterThan(0);

      // Tool completion emits colony_completed under the lifecycle lock, so it
      // must be ordered before successor colony B's creation, with no stale
      // exit/completion event trailing B.
      const createdBIdx = emitted.findIndex(
        (e) => e.evName === "changed" && e.payload?.reason === "colony_created" && e.payload?.colonyId !== colonyA,
      );
      const completedAIdxs = emitted.reduce<number[]>((acc, e, idx) => {
        if (e.evName === "changed" && e.payload?.reason === "colony_completed" && e.payload?.colonyId === colonyA) {
          acc.push(idx);
        }
        return acc;
      }, []);
      expect(createdBIdx).toBeGreaterThanOrEqual(0);
      expect(completedAIdxs).toHaveLength(1);
      expect(completedAIdxs[0]).toBeLessThan(createdBIdx);
      expect(
        emitted
          .slice(createdBIdx)
          .some(
            (e) =>
              e.evName === "changed" &&
              (e.payload?.reason === "session_exited" ||
                (e.payload?.reason === "colony_completed" && e.payload?.colonyId === colonyA)),
          ),
      ).toBe(false);
    } finally {
      releaseCleanup?.();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Audit HIGH 2: /colony skips the coordinator prompt when completion runs during initialization", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-audit-h2-init-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, prompts } = createHarness(repoDir, dbPath);
    let initGated = false;
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    let signalInitEntered!: () => void;
    const initEntered = new Promise<void>((resolve) => {
      signalInitEntered = resolve;
    });
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any) => {
      if (
        !initGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        initGated = true;
        signalInitEntered();
        await initGate;
      }
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      return origUpdate ? await origUpdate(arg) : undefined;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      const startPromise = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      await initEntered;
      const snapBefore = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      const colonyA = snapBefore.colony.id as string;

      let completed = false;
      const completePromise = handlers
        .completeColony({ colonyId: colonyA, callerSessionId: "sess_reenter", sessionId: "sess_reenter" })
        .then((res: any) => {
          completed = true;
          return res;
        });
      await waitUntil(async () => {
        const snap = await handlers.getColonySnapshot({ colonyId: colonyA });
        return snap.colony?.status === "completed";
      });
      expect(completed).toBe(false);

      releaseInit();
      await startPromise;
      const completeRes = await completePromise;
      expect(completeRes.ok).toBe(true);
      expect(completeRes.status).toBe("completed");

      const coordPrompts = prompts.filter((p) => p.sessionID === "sess_reenter");
      expect(coordPrompts).toHaveLength(0);
      const sessionUpdates = permissionUpdates.filter((u) => u.sessionID === "sess_reenter");
      const lastUpdate = sessionUpdates[sessionUpdates.length - 1];
      expect(Array.isArray(lastUpdate.permissions) ? lastUpdate.permissions.length : 0).toBe(0);
    } finally {
      releaseInit?.();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Audit HIGH 2: /colony initial coordinator prompt dispatch is tracked and drained by completion", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-audit-h2-prompt-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, prompts } = createHarness(repoDir, dbPath);
    const timeline: string[] = [];
    let promptGated = false;
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    let signalPromptEntered!: () => void;
    const promptEntered = new Promise<void>((resolve) => {
      signalPromptEntered = resolve;
    });
    const origPrompt = ctx.session.prompt;
    ctx.session.prompt = async (input: any) => {
      if (
        !promptGated &&
        input?.sessionID === "sess_reenter" &&
        String(input.text).includes("User request:")
      ) {
        promptGated = true;
        signalPromptEntered();
        await promptGate;
      }
      const res = await origPrompt(input);
      if (input?.sessionID === "sess_reenter") timeline.push("prompt-resolved");
      return res;
    };
    const origInterrupt = ctx.session.interrupt;
    ctx.session.interrupt = async (input: any) => {
      if (input?.sessionID === "sess_reenter") timeline.push("interrupt:sess_reenter");
      return origInterrupt(input);
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      const startPromise = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      await promptEntered;
      const snapBefore = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      const colonyA = snapBefore.colony.id as string;

      let completed = false;
      const completePromise = handlers
        .completeColony({
          colonyId: colonyA,
          exitSession: true,
          callerSessionId: "sess_reenter",
          sessionId: "sess_reenter",
          summary: "Exited Colony mode",
        })
        .then((res: any) => {
          completed = true;
          return res;
        });
      await new Promise((r) => setTimeout(r, 80));
      expect(completed).toBe(false);

      releasePrompt();
      const [exitRes] = await Promise.all([completePromise, startPromise]);
      expect(exitRes.ok).toBe(true);
      expect(exitRes.status).toBe("completed");
      expect(prompts.some((p) => p.sessionID === "sess_reenter" && p.text.includes("User request:"))).toBe(true);
      const promptIdx = timeline.indexOf("prompt-resolved");
      const interruptIdx = timeline.indexOf("interrupt:sess_reenter");
      expect(promptIdx).toBeGreaterThanOrEqual(0);
      expect(interruptIdx).toBeGreaterThan(promptIdx);
    } finally {
      releasePrompt?.();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Audit HIGH 3: model-switch rerun is skipped when the colony stops running during the switchModel await", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-audit-h3-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    let coderSess = "";
    let switchGated = false;
    let releaseSwitch!: () => void;
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    let signalSwitchEntered!: () => void;
    const switchEntered = new Promise<void>((resolve) => {
      signalSwitchEntered = resolve;
    });
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      if (!switchGated && coderSess && input?.sessionID === coderSess) {
        switchGated = true;
        signalSwitchEntered();
        await switchGate;
      }
      return origSwitch(input);
    };
    let coordInterruptGated = false;
    let releaseCoordInterrupt!: () => void;
    const coordInterruptGate = new Promise<void>((resolve) => {
      releaseCoordInterrupt = resolve;
    });
    let signalCoordInterrupt!: () => void;
    const coordInterruptEntered = new Promise<void>((resolve) => {
      signalCoordInterrupt = resolve;
    });
    const origInterrupt = ctx.session.interrupt;
    ctx.session.interrupt = async (input: any) => {
      if (!coordInterruptGated && input?.sessionID === "sess_coord") {
        coordInterruptGated = true;
        signalCoordInterrupt();
        await coordInterruptGate;
      }
      return origInterrupt(input);
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyTool = tools.get("colony")!;
      const handlers = (ctx as any)._rpcHandlers;
      await colonyTool.execute({ action: "title", title: "Switch race" }, { sessionID: "sess_coord" });
      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "coder", brief: "Implement feature" }, { sessionID: "sess_coord" }))
          .content,
      );
      expect(addRes.ok).toBe(true);
      coderSess = addRes.spawned[0].session_id as string;
      const snapBefore = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const colonyId = snapBefore.colony.id as string;

      const switchPromise = handlers.setRoleModel({
        role: "worker",
        model: "openai/gpt-5.4#high",
        sessionId: "sess_coord",
      });
      await switchEntered;

      const completePromise = handlers.completeColony({
        colonyId,
        callerSessionId: "sess_coord",
        sessionId: "sess_coord",
      });
      // Completion has marked the colony completing, drained, and is paused on
      // the coordinator interrupt before reaching the worker teardown.
      await coordInterruptEntered;
      releaseSwitch();
      const switchRes = await switchPromise;
      releaseCoordInterrupt();
      const completeRes = await completePromise;

      expect(completeRes.ok).toBe(true);
      expect(completeRes.status).toBe("completed");
      expect(switchRes.ok).toBe(true);
      expect(switchRes.switchedMembers).toContain("coder");
      expect(switchRes.rerunMembers).toEqual([]);
      expect(
        prompts.filter((p) => p.sessionID === coderSess && p.text.includes("COLONY MODEL SWITCHED")),
      ).toHaveLength(0);
      const snapAfter = await handlers.getColonySnapshot({ colonyId });
      expect(snapAfter.colony.status).toBe("completed");
      expect(snapAfter.members.find((m: any) => m.name === "coder").state).toBe("killed");
    } finally {
      releaseSwitch?.();
      releaseCoordInterrupt?.();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Audit MEDIUM: missing explicit colony ID does not fall back to the session's current colony", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-audit-med-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    let sessionModel: { providerID: string; id: string } = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") return { id: "sess_reenter", model: { ...sessionModel } };
      return origGet(arg);
    };
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      await origSwitch(input);
      if (input?.sessionID === "sess_reenter") sessionModel = { ...input.model };
    };
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any) => {
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Current task" });
      const snapBefore = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(snapBefore.colony).not.toBeNull();
      const colonyB = snapBefore.colony.id as string;
      const permissionsBefore = permissionUpdates.length;
      const emittedBefore = emitted.length;

      const res = await handlers.completeColony({
        colonyId: "sw_missing_colony",
        exitSession: true,
        callerSessionId: "sess_reenter",
        sessionId: "sess_reenter",
        summary: "Stale exit for missing colony",
      });
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("not found");

      const snapAfter = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(snapAfter.colony).not.toBeNull();
      expect(snapAfter.colony.id).toBe(colonyB);
      expect(snapAfter.colony.status).toBe("running");
      expect(snapAfter.members.find((m: any) => m.name === "coordinator").state).toBe("working");
      expect(sessionModel.id).toBe("gpt-5.4");
      expect(permissionUpdates.slice(permissionsBefore)).toHaveLength(0);
      expect(
        emitted
          .slice(emittedBefore)
          .some((e) => e.evName === "changed" && e.payload?.reason === "session_exited"),
      ).toBe(false);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Audit MEDIUM: hung session.get during exit cleanup is bounded and late resolution cannot touch the successor colony", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-audit-med-hung-cleanup-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    (ctx as any).options.sessionLifecycleTimeoutMs = 150;

    let sessionModel: { providerID: string; id: string } = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    let armCleanupGetGate = false;
    let cleanupGetGated = false;
    let releaseCleanupGet!: () => void;
    const cleanupGetGate = new Promise<void>((resolve) => {
      releaseCleanupGet = resolve;
    });
    let signalCleanupGetEntered!: () => void;
    const cleanupGetEntered = new Promise<void>((resolve) => {
      signalCleanupGetEntered = resolve;
    });
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (armCleanupGetGate && !cleanupGetGated && arg?.sessionID === "sess_reenter") {
        cleanupGetGated = true;
        signalCleanupGetEntered();
        await cleanupGetGate;
        // Late resolution returns the applied model so an abandoned continuation
        // would wrongly try to restore the old model over the successor colony.
        return { id: "sess_reenter", model: { providerID: "openai", id: "gpt-5.4" } };
      }
      if (arg?.sessionID === "sess_reenter") return { id: "sess_reenter", model: { ...sessionModel } };
      return origGet(arg);
    };
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      await origSwitch(input);
      if (input?.sessionID === "sess_reenter") sessionModel = { ...input.model };
    };
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any) => {
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let startB: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      const firstSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(firstSnap.colony).not.toBeNull();
      const colonyA = firstSnap.colony.id as string;
      expect(sessionModel.id).toBe("gpt-5.4");

      armCleanupGetGate = true;
      const exitPromise = handlers.completeColony({
        colonyId: colonyA,
        exitSession: true,
        callerSessionId: "sess_reenter",
        sessionId: "sess_reenter",
        summary: "Exited Colony mode",
      });
      await cleanupGetEntered;

      // Replacement colony B starts while A's exit cleanup is wedged on the
      // host session.get inside model restore.
      const startBResult = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Second task" });
      startB = startBResult;
      const exitOutcome = await settleWithin(exitPromise, 1500);
      expect(exitOutcome.settled).toBe(true);
      if (exitOutcome.settled) {
        expect(exitOutcome.error).toBeUndefined();
        const value = exitOutcome.value as any;
        expect(value.ok).toBe(false);
        expect(String(value.error)).toContain("sessionExitCleanup");
        expect(String(value.error)).toContain("timed out");
      }
      const bOutcome = await settleWithin(startBResult, 1500);
      expect(bOutcome.settled).toBe(true);
      if (bOutcome.settled) expect(bOutcome.error).toBeUndefined();

      const secondSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(secondSnap.colony).not.toBeNull();
      const colonyB = secondSnap.colony.id as string;
      expect(colonyB).not.toBe(colonyA);
      expect(secondSnap.colony.status).toBe("running");
      expect(secondSnap.members.find((m: any) => m.name === "coordinator").model).toBe("openai/gpt-5.4");
      expect(sessionModel.id).toBe("gpt-5.4");

      const switchedBeforeLate = (ctx as any)._switched.length;
      const updatesBeforeLate = permissionUpdates.length;
      const emittedBeforeLate = emitted.length;

      // The abandoned host call finally resolves after B is running. It must
      // not restore A's model, clear B's permissions, or emit stale exits.
      releaseCleanupGet();
      await new Promise((r) => setTimeout(r, 30));

      expect((ctx as any)._switched.slice(switchedBeforeLate)).toHaveLength(0);
      expect(sessionModel.id).toBe("gpt-5.4");
      expect(
        permissionUpdates
          .slice(updatesBeforeLate)
          .filter(
            (u) =>
              u.sessionID === "sess_reenter" &&
              Array.isArray(u.permissions) &&
              u.permissions.length === 0,
          ),
      ).toHaveLength(0);
      expect(
        emitted
          .slice(emittedBeforeLate)
          .some((e) => e.evName === "changed" && e.payload?.reason === "session_exited"),
      ).toBe(false);
      const afterSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(afterSnap.colony?.id).toBe(colonyB);
      expect(afterSnap.colony?.status).toBe("running");
    } finally {
      armCleanupGetGate = false;
      releaseCleanupGet?.();
      await startB?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Audit MEDIUM: hung session.get during coordinator init is bounded and late resolution creates no colony", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-audit-med-hung-init-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    (ctx as any).options.sessionLifecycleTimeoutMs = 150;

    const synthetics: Array<{ sessionID: string; text: string }> = [];
    const origSynth = ctx.session.synthetic;
    ctx.session.synthetic = async (arg: any) => {
      synthetics.push({ sessionID: arg.sessionID, text: arg.text });
      return origSynth ? await origSynth(arg) : undefined;
    };
    let armInitGetGate = true;
    let initGetGated = false;
    let releaseInitGet!: () => void;
    const initGetGate = new Promise<void>((resolve) => {
      releaseInitGet = resolve;
    });
    let signalInitGetEntered!: () => void;
    const initGetEntered = new Promise<void>((resolve) => {
      signalInitGetEntered = resolve;
    });
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (armInitGetGate && !initGetGated && arg?.sessionID === "sess_reenter") {
        initGetGated = true;
        signalInitGetEntered();
        await initGetGate;
        return { id: "sess_reenter", model: { providerID: "anthropic", id: "claude-sonnet-4-6" } };
      }
      return origGet(arg);
    };
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any) => {
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let startFirst: Promise<unknown> | undefined;
    let startSecond: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      const firstPromise = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      startFirst = firstPromise;
      await initGetEntered;
      // A second same-session lifecycle operation shares the hung init and
      // must error within the bound instead of hanging indefinitely.
      const secondPromise = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Second task" });
      startSecond = secondPromise;

      const firstOutcome = await settleWithin(firstPromise, 1500);
      const secondOutcome = await settleWithin(secondPromise, 1500);
      expect(firstOutcome.settled).toBe(true);
      expect(secondOutcome.settled).toBe(true);
      if (firstOutcome.settled) expect(firstOutcome.error).toBeUndefined();
      if (secondOutcome.settled) expect(secondOutcome.error).toBeUndefined();
      expect(synthetics.filter((s) => s.sessionID === "sess_reenter" && s.text.includes("timed out")).length).toBeGreaterThan(0);

      const releasedBefore = async () => {
        const list = await handlers.listColonies({});
        expect(list.colonies).toHaveLength(0);
        const snap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
        expect(snap.colony).toBeNull();
        expect(permissionUpdates.filter((u) => u.sessionID === "sess_reenter")).toHaveLength(0);
        expect((ctx as any)._switched.filter((s: any) => s.sessionID === "sess_reenter")).toHaveLength(0);
        expect(prompts.filter((p) => p.sessionID === "sess_reenter")).toHaveLength(0);
        expect(
          emitted.some((e) => e.evName === "changed" && e.payload?.reason === "colony_created"),
        ).toBe(false);
      };
      await releasedBefore();

      // Late resolution of the hung get must not resurrect the abandoned init.
      armInitGetGate = false;
      releaseInitGet();
      await new Promise((r) => setTimeout(r, 30));
      await releasedBefore();

      // The lock is healthy afterwards for a fresh initialization.
      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Third task" });
      const snapAfter = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(snapAfter.colony).not.toBeNull();
      expect(snapAfter.colony.status).toBe("running");
      expect(permissionUpdates.filter((u) => u.sessionID === "sess_reenter").length).toBeGreaterThan(0);
    } finally {
      releaseInitGet?.();
      await startFirst?.catch(() => {});
      await startSecond?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Audit LOW: command fallback exit cleanup is bounded and late cleanup cannot touch successor colony B", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-audit-command-fallback-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    (ctx as any).options.sessionLifecycleTimeoutMs = 150;

    let sessionModel: { providerID: string; id: string } = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") return { id: "sess_reenter", model: { ...sessionModel } };
      return origGet(arg);
    };
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      await origSwitch(input);
      if (input?.sessionID === "sess_reenter") sessionModel = { ...input.model };
    };
    const synthetics: Array<{ sessionID: string; text: string }> = [];
    const origSynth = ctx.session.synthetic;
    ctx.session.synthetic = async (arg: any) => {
      synthetics.push({ sessionID: arg.sessionID, text: arg.text });
      return origSynth ? await origSynth(arg) : undefined;
    };

    let armCleanupUpdateGate = false;
    let cleanupUpdateGated = false;
    let releaseCleanupUpdate!: () => void;
    const cleanupUpdateGate = new Promise<void>((resolve) => {
      releaseCleanupUpdate = resolve;
    });
    let signalCleanupUpdateEntered!: () => void;
    const cleanupUpdateEntered = new Promise<void>((resolve) => {
      signalCleanupUpdateEntered = resolve;
    });
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown; aborted: boolean }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        armCleanupUpdateGate &&
        !cleanupUpdateGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length === 0
      ) {
        cleanupUpdateGated = true;
        signalCleanupUpdateEntered();
        await cleanupUpdateGate;
        if (opts?.signal?.aborted) throw new Error("late cleanup update aborted");
      }
      permissionUpdates.push({
        sessionID: arg?.sessionID,
        permissions: arg?.permissions,
        aborted: Boolean(opts?.signal?.aborted),
      });
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let stopPromise: Promise<unknown> | undefined;
    let startB: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;

      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      const firstSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      const colonyA = firstSnap.colony.id as string;
      expect(sessionModel.id).toBe("gpt-5.4");

      // Finish colony A without exiting; its session is now colony-less.
      const completedA = JSON.parse(
        (await colonyTool.execute({ action: "complete" }, { sessionID: "sess_reenter" })).content,
      );
      expect(completedA.ok).toBe(true);
      expect(completedA.status).toBe("completed");
      expect(sessionModel.id).toBe("claude-sonnet-4-6");

      // RPC unavailable -> /colony stop takes the commands.ts fallback branch.
      handlers.completeColony = undefined;
      armCleanupUpdateGate = true;
      const stopPromiseLocal = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "stop" });
      stopPromise = stopPromiseLocal;
      await cleanupUpdateEntered;

      const startBResult = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Second task" });
      startB = startBResult;
      const stopOutcome = await settleWithin(stopPromiseLocal, 1500);
      expect(stopOutcome.settled).toBe(true);
      const bOutcome = await settleWithin(startBResult, 1500);
      expect(bOutcome.settled).toBe(true);
      if (bOutcome.settled) expect(bOutcome.error).toBeUndefined();

      const secondSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(secondSnap.colony).not.toBeNull();
      const colonyB = secondSnap.colony.id as string;
      expect(colonyB).not.toBe(colonyA);
      expect(secondSnap.colony.status).toBe("running");
      expect(secondSnap.members.find((m: any) => m.name === "coordinator").model).toBe("openai/gpt-5.4");
      expect(sessionModel.id).toBe("gpt-5.4");

      const switchedBeforeLate = (ctx as any)._switched.length;
      const updatesBeforeLate = permissionUpdates.length;
      const emittedBeforeLate = emitted.length;

      // Late rejected settlement of the hung fallback cleanup must not be
      // discarded: it reconciles to successor B's durable desired state. Any
      // corrective host calls are exactly B's desired model (never a clear of
      // B) and no stale exit/completion event is emitted.
      releaseCleanupUpdate();
      await new Promise((r) => setTimeout(r, 60));
      const lateSwitches = (ctx as any)._switched.slice(switchedBeforeLate);
      expect(lateSwitches.every((s: any) => s.sessionID === "sess_reenter" && s.model?.id === "gpt-5.4")).toBe(true);
      expect(sessionModel.id).toBe("gpt-5.4");
      expect(
        permissionUpdates
          .slice(updatesBeforeLate)
          .filter(
            (u) =>
              u.sessionID === "sess_reenter" &&
              Array.isArray(u.permissions) &&
              u.permissions.length === 0,
          ),
      ).toHaveLength(0);
      expect(
        emitted
          .slice(emittedBeforeLate)
          .some(
            (e) =>
              e.evName === "changed" &&
              (e.payload?.reason === "session_exited" ||
                (e.payload?.reason === "colony_completed" && e.payload?.colonyId === colonyA)),
          ),
      ).toBe(false);
      const sessionUpdates = permissionUpdates.filter((u) => u.sessionID === "sess_reenter");
      const lastUpdate = sessionUpdates[sessionUpdates.length - 1];
      expect((lastUpdate.permissions as unknown[]).length).toBeGreaterThan(0);

      // A delayed fallback exit for A arriving after B is active (ownership
      // re-check inside the fallback cleanup) must leave B untouched.
      const updatesBeforeDelayedStop = permissionUpdates.length;
      const emittedBeforeDelayedStop = emitted.length;
      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "stop" });
      expect(permissionUpdates.slice(updatesBeforeDelayedStop)).toHaveLength(0);
      expect(
        emitted
          .slice(emittedBeforeDelayedStop)
          .some((e) => e.evName === "changed" && e.payload?.reason === "session_exited"),
      ).toBe(false);
      expect(sessionModel.id).toBe("gpt-5.4");
      const afterDelayedStop = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(afterDelayedStop.colony?.id).toBe(colonyB);
      expect(afterDelayedStop.colony?.status).toBe("running");
    } finally {
      armCleanupUpdateGate = false;
      releaseCleanupUpdate?.();
      await stopPromise?.catch(() => {});
      await startB?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Audit LOW: completion during reclaim-retry initialization does not dispatch an untracked coordinator prompt", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-audit-reclaim-retry-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 40;

    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    let initGated = false;
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    let signalInitEntered!: () => void;
    const initEntered = new Promise<void>((resolve) => {
      signalInitEntered = resolve;
    });
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any) => {
      if (
        !initGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        initGated = true;
        signalInitEntered();
        await initGate;
      }
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      return origUpdate ? await origUpdate(arg) : undefined;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let startPromise: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      // Orphaned active colony in another session blocks the first init and is
      // reclaimed; the retry init then runs in sess_reenter.
      await colonyCmd.execute({ sessionID: "sess_old", prompt: "Old task" });
      const oldSnap = await handlers.getColonySnapshot({ sessionId: "sess_old" });
      expect(oldSnap.colony).not.toBeNull();
      const oldColonyId = oldSnap.colony.id as string;

      const rawDb = await openSqliteDatabase(dbPath);
      try {
        const oldTs = Date.now() - 10 * 60 * 1000;
        (rawDb as any).prepare("UPDATE colonies SET updated_at = ? WHERE id = ?").run(oldTs, oldColonyId);
        (rawDb as any).prepare("UPDATE members SET last_active_at = ? WHERE colony_id = ?").run(oldTs, oldColonyId);
      } finally {
        rawDb.close();
      }

      startPromise = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "New task" });
      await initEntered;
      const retrySnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(retrySnap.colony).not.toBeNull();
      const colonyB = retrySnap.colony.id as string;
      expect(colonyB).not.toBe(oldColonyId);
      const oldAfterReclaim = await handlers.getColonySnapshot({ colonyId: oldColonyId });
      expect(oldAfterReclaim.colony.status).toBe("interrupted");

      // Completion establishes the terminal barrier while the reclaim-retry
      // initialization is still suspended on its host permissions update; its
      // session cleanup waits behind the lifecycle lock.
      let completionSettled = false;
      const completePromise = handlers
        .completeColony({ colonyId: colonyB, callerSessionId: "sess_reenter", sessionId: "sess_reenter" })
        .then((res: any) => {
          completionSettled = true;
          return res;
        });
      await waitUntil(async () => {
        const snap = await handlers.getColonySnapshot({ colonyId: colonyB });
        return snap.colony?.status === "completed";
      });
      expect(completionSettled).toBe(false);

      releaseInit();
      await startPromise;
      const completeRes = await completePromise;
      expect(completeRes.ok).toBe(true);
      expect(completeRes.status).toBe("completed");

      // No coordinator prompt was dispatched after the reclaim-retry init
      // returned into an already-completed colony.
      expect(
        prompts.filter((p) => p.sessionID === "sess_reenter" && p.text.includes("User request:")),
      ).toHaveLength(0);
      const sessionUpdates = permissionUpdates.filter((u) => u.sessionID === "sess_reenter");
      const lastUpdate = sessionUpdates[sessionUpdates.length - 1];
      expect(Array.isArray(lastUpdate.permissions) ? lastUpdate.permissions.length : 0).toBe(0);
    } finally {
      releaseInit?.();
      await startPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 4 HIGH 1: switchModel timeout during /colony rolls back init; retry installs permissions before prompt", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r4-h1-switch-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    (ctx as any).options.sessionLifecycleTimeoutMs = 150;

    let sessionModel: { providerID: string; id: string } = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") return { id: "sess_reenter", model: { ...sessionModel } };
      return origGet(arg);
    };

    const timeline: string[] = [];
    let gateSwitch = true;
    let switchGated = false;
    let releaseSwitch!: () => void;
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    let signalSwitchEntered!: () => void;
    const switchEntered = new Promise<void>((resolve) => {
      signalSwitchEntered = resolve;
    });
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any, opts?: { signal?: AbortSignal }) => {
      if (gateSwitch && !switchGated && input?.sessionID === "sess_reenter") {
        switchGated = true;
        gateSwitch = false;
        signalSwitchEntered();
        await switchGate;
        if (opts?.signal?.aborted) throw new Error("late switch aborted");
      }
      await origSwitch(input);
      if (input?.sessionID === "sess_reenter") {
        sessionModel = { ...input.model };
        timeline.push(`switch:${input.model.id}`);
      }
    };

    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (gateSwitch && switchGated && arg?.sessionID === "sess_reenter" && Array.isArray(arg.permissions) && arg.permissions.length > 0) {
        // Should never be reached: the first switchModel timeout must abort init before update.
      }
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      if (arg?.sessionID === "sess_reenter" && Array.isArray(arg.permissions) && arg.permissions.length > 0) {
        timeline.push("permissions");
      }
      return origUpdate ? await origUpdate(arg) : undefined;
    };

    const origPrompt = ctx.session.prompt;
    ctx.session.prompt = async (input: any) => {
      if (input?.sessionID === "sess_reenter" && String(input.text).includes("User request:")) {
        timeline.push("prompt");
      }
      return origPrompt(input);
    };

    const synthetics: Array<{ sessionID: string; text: string }> = [];
    const origSynth = ctx.session.synthetic;
    ctx.session.synthetic = async (arg: any) => {
      synthetics.push({ sessionID: arg.sessionID, text: arg.text });
      return origSynth ? await origSynth(arg) : undefined;
    };

    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let firstPromise: Promise<unknown> | undefined;
    let retryPromise: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      const firstRun = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      firstPromise = firstRun;
      await switchEntered;
      const firstOutcome = await settleWithin(firstRun, 1500);
      expect(firstOutcome.settled).toBe(true);
      if (firstOutcome.settled) expect(firstOutcome.error).toBeUndefined();
      expect(synthetics.some((s) => s.sessionID === "sess_reenter" && s.text.includes("timed out"))).toBe(true);

      // The timed-out attempt must not leave a running colony behind.
      const firstSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(firstSnap.colony?.status === "running").toBe(false);
      expect(prompts.filter((p) => p.sessionID === "sess_reenter")).toHaveLength(0);

      // Retry must initialize a fresh colony and install coordinator
      // permissions before dispatching any coordinator prompt.
      const retryRun = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Second task" });
      retryPromise = retryRun;
      const retryOutcome = await settleWithin(retryRun, 1500);
      expect(retryOutcome.settled).toBe(true);
      if (retryOutcome.settled) expect(retryOutcome.error).toBeUndefined();

      const snapAfter = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(snapAfter.colony).not.toBeNull();
      expect(snapAfter.colony.status).toBe("running");
      expect(permissionUpdates.filter((u) => u.sessionID === "sess_reenter").length).toBeGreaterThan(0);
      const permIdx = timeline.indexOf("permissions");
      const promptIdx = timeline.indexOf("prompt");
      expect(permIdx).toBeGreaterThanOrEqual(0);
      expect(promptIdx).toBeGreaterThan(permIdx);
      const coordPrompts = prompts.filter(
        (p) => p.sessionID === "sess_reenter" && p.text.includes("User request:"),
      );
      expect(coordPrompts).toHaveLength(1);

      const listAfter = await handlers.listColonies({});
      const running = listAfter.colonies.filter((c: any) => c.status === "running");
      expect(running).toHaveLength(1);
      expect(running[0].id).toBe(snapAfter.colony.id);
      expect(listAfter.colonies.some((c: any) => c.status === "interrupted")).toBe(true);

      // Late resolution of the abandoned first host mutation must not
      // resurrect the old colony or clobber the successor.
      const promptsBeforeLate = coordPrompts.length;
      const permissionsBeforeLate = permissionUpdates.length;
      const emittedBeforeLate = emitted.length;
      releaseSwitch();
      await new Promise((r) => setTimeout(r, 40));

      const lateSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(lateSnap.colony?.id).toBe(snapAfter.colony.id);
      expect(lateSnap.colony?.status).toBe("running");
      expect(sessionModel.id).toBe("gpt-5.4");
      expect(prompts.filter((p) => p.sessionID === "sess_reenter" && p.text.includes("User request:"))).toHaveLength(
        promptsBeforeLate,
      );
      // Late settlement of the abandoned switch now reconciles to the retry
      // colony's desired state: correct by re-applying exactly its permissions.
      const readyPerms = permissionUpdates.find(
        (u) => u.sessionID === "sess_reenter" && Array.isArray(u.permissions) && (u.permissions as unknown[]).length > 0,
      )?.permissions;
      expect(readyPerms).toBeDefined();
      for (const u of permissionUpdates.slice(permissionsBeforeLate)) {
        expect(u.sessionID).toBe("sess_reenter");
        expect(u.permissions).toEqual(readyPerms as any);
      }
      expect(
        emitted
          .slice(emittedBeforeLate)
          .some((e) => e.evName === "changed" && e.payload?.reason === "colony_created"),
      ).toBe(false);
      const finalList = await handlers.listColonies({});
      expect(finalList.colonies.filter((c: any) => c.status === "running")).toHaveLength(1);
    } finally {
      gateSwitch = false;
      releaseSwitch?.();
      await firstPromise?.catch(() => {});
      await retryPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 4 HIGH 1: session.update timeout during /colony rolls back init; retry installs permissions before prompt", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r4-h1-update-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    (ctx as any).options.sessionLifecycleTimeoutMs = 150;

    let sessionModel: { providerID: string; id: string } = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") return { id: "sess_reenter", model: { ...sessionModel } };
      return origGet(arg);
    };

    const timeline: string[] = [];
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      await origSwitch(input);
      if (input?.sessionID === "sess_reenter") {
        sessionModel = { ...input.model };
        timeline.push(`switch:${input.model.id}`);
      }
    };

    let gateUpdate = true;
    let updateGated = false;
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    let signalUpdateEntered!: () => void;
    const updateEntered = new Promise<void>((resolve) => {
      signalUpdateEntered = resolve;
    });
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        gateUpdate &&
        !updateGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        updateGated = true;
        gateUpdate = false;
        signalUpdateEntered();
        await updateGate;
        if (opts?.signal?.aborted) throw new Error("late update aborted");
      }
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      if (arg?.sessionID === "sess_reenter" && Array.isArray(arg.permissions) && arg.permissions.length > 0) {
        timeline.push("permissions");
      }
      return origUpdate ? await origUpdate(arg) : undefined;
    };

    const origPrompt = ctx.session.prompt;
    ctx.session.prompt = async (input: any) => {
      if (input?.sessionID === "sess_reenter" && String(input.text).includes("User request:")) {
        timeline.push("prompt");
      }
      return origPrompt(input);
    };

    const synthetics: Array<{ sessionID: string; text: string }> = [];
    const origSynth = ctx.session.synthetic;
    ctx.session.synthetic = async (arg: any) => {
      synthetics.push({ sessionID: arg.sessionID, text: arg.text });
      return origSynth ? await origSynth(arg) : undefined;
    };

    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let firstPromise: Promise<unknown> | undefined;
    let retryPromise: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      const firstRun = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      firstPromise = firstRun;
      await updateEntered;
      const firstOutcome = await settleWithin(firstRun, 1500);
      expect(firstOutcome.settled).toBe(true);
      if (firstOutcome.settled) expect(firstOutcome.error).toBeUndefined();
      expect(synthetics.some((s) => s.sessionID === "sess_reenter" && s.text.includes("timed out"))).toBe(true);

      const firstSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(firstSnap.colony?.status === "running").toBe(false);
      expect(prompts.filter((p) => p.sessionID === "sess_reenter")).toHaveLength(0);

      const retryRun = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Second task" });
      retryPromise = retryRun;
      const retryOutcome = await settleWithin(retryRun, 1500);
      expect(retryOutcome.settled).toBe(true);
      if (retryOutcome.settled) expect(retryOutcome.error).toBeUndefined();

      const snapAfter = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(snapAfter.colony).not.toBeNull();
      expect(snapAfter.colony.status).toBe("running");
      expect(permissionUpdates.filter((u) => u.sessionID === "sess_reenter").length).toBeGreaterThan(0);
      const permIdx = timeline.indexOf("permissions");
      const promptIdx = timeline.indexOf("prompt");
      expect(permIdx).toBeGreaterThanOrEqual(0);
      expect(promptIdx).toBeGreaterThan(permIdx);
      const coordPrompts = prompts.filter(
        (p) => p.sessionID === "sess_reenter" && p.text.includes("User request:"),
      );
      expect(coordPrompts).toHaveLength(1);

      const listAfter = await handlers.listColonies({});
      const running = listAfter.colonies.filter((c: any) => c.status === "running");
      expect(running).toHaveLength(1);
      expect(running[0].id).toBe(snapAfter.colony.id);
      expect(listAfter.colonies.some((c: any) => c.status === "interrupted")).toBe(true);

      const promptsBeforeLate = coordPrompts.length;
      const permissionsBeforeLate = permissionUpdates.length;
      const emittedBeforeLate = emitted.length;
      releaseUpdate();
      await new Promise((r) => setTimeout(r, 40));

      const lateSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(lateSnap.colony?.id).toBe(snapAfter.colony.id);
      expect(lateSnap.colony?.status).toBe("running");
      expect(sessionModel.id).toBe("gpt-5.4");
      expect(prompts.filter((p) => p.sessionID === "sess_reenter" && p.text.includes("User request:"))).toHaveLength(
        promptsBeforeLate,
      );
      // Late (rejected) settlement of the abandoned update reconciles to the
      // retry colony's desired state: only its exact permissions may be applied.
      const readyPerms = permissionUpdates.find(
        (u) => u.sessionID === "sess_reenter" && Array.isArray(u.permissions) && (u.permissions as unknown[]).length > 0,
      )?.permissions;
      expect(readyPerms).toBeDefined();
      for (const u of permissionUpdates.slice(permissionsBeforeLate)) {
        expect(u.sessionID).toBe("sess_reenter");
        expect(u.permissions).toEqual(readyPerms as any);
      }
      expect(
        emitted
          .slice(emittedBeforeLate)
          .some((e) => e.evName === "changed" && e.payload?.reason === "colony_created"),
      ).toBe(false);
      const finalList = await handlers.listColonies({});
      expect(finalList.colonies.filter((c: any) => c.status === "running")).toHaveLength(1);
    } finally {
      gateUpdate = false;
      releaseUpdate?.();
      await firstPromise?.catch(() => {});
      await retryPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 4 MEDIUM: init timeout does not reclaim an orphaned colony or retry dispatch", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r4-med-timeout-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 40;
    (ctx as any).options.sessionLifecycleTimeoutMs = 150;

    let gateGet = true;
    let getGated = false;
    let releaseGet!: () => void;
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    let signalGetEntered!: () => void;
    const getEntered = new Promise<void>((resolve) => {
      signalGetEntered = resolve;
    });
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (gateGet && !getGated && arg?.sessionID === "sess_reenter") {
        getGated = true;
        signalGetEntered();
        await getGate;
        return { id: "sess_reenter", model: { providerID: "anthropic", id: "claude-sonnet-4-6" } };
      }
      return origGet(arg);
    };

    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let startPromise: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      await colonyCmd.execute({ sessionID: "sess_old", prompt: "Old task" });
      const oldSnap = await handlers.getColonySnapshot({ sessionId: "sess_old" });
      expect(oldSnap.colony).not.toBeNull();
      const oldColonyId = oldSnap.colony.id as string;

      const rawDb = await openSqliteDatabase(dbPath);
      try {
        const oldTs = Date.now() - 10 * 60 * 1000;
        (rawDb as any).prepare("UPDATE colonies SET updated_at = ? WHERE id = ?").run(oldTs, oldColonyId);
        (rawDb as any).prepare("UPDATE members SET last_active_at = ? WHERE colony_id = ?").run(oldTs, oldColonyId);
      } finally {
        rawDb.close();
      }

      const promptsOldBefore = prompts.filter((p) => p.sessionID === "sess_reenter").length;
      const emittedBefore = emitted.length;
      const runPromise = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "New task" });
      startPromise = runPromise;
      await getEntered;
      const outcome = await settleWithin(runPromise, 1500);
      expect(outcome.settled).toBe(true);
      if (outcome.settled) expect(outcome.error).toBeUndefined();

      // A lifecycle timeout must return a start failure immediately: the
      // orphaned colony in the other session must not be reclaimed.
      expect((await handlers.getColonySnapshot({ colonyId: oldColonyId })).colony.status).toBe("running");
      expect(
        emitted
          .slice(emittedBefore)
          .some((e) => e.evName === "changed" && e.payload?.reason === "colony_interrupted"),
      ).toBe(false);
      const list = await handlers.listColonies({});
      expect(list.colonies.filter((c: any) => c.status === "running")).toHaveLength(1);
      expect(list.colonies[0].id).toBe(oldColonyId);
      expect(prompts.filter((p) => p.sessionID === "sess_reenter")).toHaveLength(promptsOldBefore);

      // Late resolution of the timed-out session.get must not start a retry.
      gateGet = false;
      releaseGet?.();
      await new Promise((r) => setTimeout(r, 40));
      expect((await handlers.getColonySnapshot({ colonyId: oldColonyId })).colony.status).toBe("running");
      const listAfter = await handlers.listColonies({});
      expect(listAfter.colonies.filter((c: any) => c.status === "running")).toHaveLength(1);
      expect(listAfter.colonies[0].id).toBe(oldColonyId);
      expect(prompts.filter((p) => p.sessionID === "sess_reenter")).toHaveLength(promptsOldBefore);
    } finally {
      gateGet = false;
      releaseGet?.();
      await startPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 4 LOW: evicted dispatch consumers are no-ops after completion (no stale events, no quota scheduling)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r4-low-evict-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, pushEvent } = createHarness(repoDir, dbPath);
    (ctx as any).options.quotaResumeDelayMs = 20;
    (ctx as any).options.autoSpawnVerifier = false;

    let releaseQuota!: () => void;
    const quotaGate = new Promise<void>((resolve) => {
      releaseQuota = resolve;
    });
    let releaseWake!: () => void;
    const wakeGate = new Promise<void>((resolve) => {
      releaseWake = resolve;
    });
    let signalQuotaEntered!: () => void;
    const quotaEntered = new Promise<void>((resolve) => {
      signalQuotaEntered = resolve;
    });
    let signalWakeEntered!: () => void;
    const wakeEntered = new Promise<void>((resolve) => {
      signalWakeEntered = resolve;
    });
    const origPrompt = ctx.session.prompt;
    ctx.session.prompt = async (input: any) => {
      const text = String(input?.text ?? "");
      if (text.includes("[COLONY QUOTA RESUME for @w1")) {
        signalQuotaEntered();
        await quotaGate;
        throw new Error("429 quota exceeded");
      }
      if (text.includes("[COLONY BOARD WAKE-UP for @w2")) {
        signalWakeEntered();
        await wakeGate;
        throw new Error("late wake failure");
      }
      return origPrompt(input);
    };

    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let postPromise: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyTool = tools.get("colony")!;
      const postTool = tools.get("post_message")!;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work 1" }, { sessionID: "sess_coord" })).content,
      );
      const addW2 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w2", brief: "Work 2" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;
      const w2Sess = addW2.spawned[0].session_id as string;
      const snapBefore = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const colonyId = snapBefore.colony.id as string;

      // w1: quota auto-resume timer fires and its prompt dispatch hangs.
      pushEvent({
        type: "session.execution.failed",
        data: { sessionID: w1Sess, error: "429 quota exceeded" },
      });
      await quotaEntered;

      // w2: park idle, then a board mention hangs its wake dispatch.
      pushEvent({ type: "session.idle", data: { sessionID: w2Sess } });
      await waitUntil(async () => {
        const snap = await handlers.getColonySnapshot({ colonyId });
        return snap.members.find((m: any) => m.name === "w2")?.state === "waiting";
      });
      postPromise = postTool
        .execute({ text: "@w2 follow up" }, { sessionID: "sess_coord" })
        .catch((err: unknown) => err);
      await wakeEntered;

      // Completion drains (5s bound), evicts both pending dispatches, then
      // marks the colony completed and kills its members.
      const completePromise = handlers.completeColony({
        colonyId,
        callerSessionId: "sess_coord",
        sessionId: "sess_coord",
      });
      const completeOutcome = await settleWithin(completePromise, 12_000);
      expect(completeOutcome.settled).toBe(true);
      if (completeOutcome.settled) expect(completeOutcome.error).toBeUndefined();
      const snapAfterComplete = await handlers.getColonySnapshot({ colonyId });
      expect(snapAfterComplete.colony.status).toBe("completed");

      const emittedBefore = emitted.length;
      const postsBefore = snapAfterComplete.board_posts.length;

      // Late rejection of both evicted dispatches must be a no-op.
      releaseQuota();
      releaseWake();
      await Promise.allSettled([postPromise]);
      await new Promise((r) => setTimeout(r, 150));

      const afterSnap = await handlers.getColonySnapshot({ colonyId });
      expect(afterSnap.colony.status).toBe("completed");
      const staleEvents = emitted
        .slice(emittedBefore)
        .filter(
          (e) =>
            e.evName === "changed" &&
            e.payload?.reason === "member_state" &&
            (e.payload?.handle === "w1" || e.payload?.handle === "w2"),
        );
      expect(staleEvents).toHaveLength(0);
      const newQuotaPosts = afterSnap.board_posts
        .slice(postsBefore)
        .filter((p: any) => String(p.body ?? "").startsWith("[quota]"));
      expect(newQuotaPosts).toHaveLength(0);
    } finally {
      releaseQuota?.();
      releaseWake?.();
      await postPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  }, 30_000);

  test("Round 4 LOW: pre-colony model restoration survives a restore timeout and retries cleanly", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r4-low-model-restore-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    (ctx as any).options.sessionLifecycleTimeoutMs = 150;

    let sessionModel: { providerID: string; id: string } = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") return { id: "sess_reenter", model: { ...sessionModel } };
      return origGet(arg);
    };

    let gateRestore = false;
    let restoreGated = false;
    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    let signalRestoreEntered!: () => void;
    const restoreEntered = new Promise<void>((resolve) => {
      signalRestoreEntered = resolve;
    });
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any, opts?: { signal?: AbortSignal }) => {
      if (
        gateRestore &&
        !restoreGated &&
        input?.sessionID === "sess_reenter" &&
        input?.model?.providerID === "anthropic"
      ) {
        restoreGated = true;
        signalRestoreEntered();
        await restoreGate;
        if (opts?.signal?.aborted) throw new Error("late restore aborted");
      }
      if (opts?.signal?.aborted) throw new Error("late switch aborted");
      await origSwitch(input);
      if (input?.sessionID === "sess_reenter") sessionModel = { ...input.model };
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      const firstSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(firstSnap.colony).not.toBeNull();
      const colonyA = firstSnap.colony.id as string;
      expect(sessionModel.id).toBe("gpt-5.4");

      gateRestore = true;
      const exitPromise = handlers.completeColony({
        colonyId: colonyA,
        exitSession: true,
        callerSessionId: "sess_reenter",
        sessionId: "sess_reenter",
        summary: "Exit A",
      });
      await restoreEntered;
      const exitOutcome = await settleWithin(exitPromise, 2000);
      expect(exitOutcome.settled).toBe(true);
      if (exitOutcome.settled) {
        expect(exitOutcome.error).toBeUndefined();
        const value = exitOutcome.value as any;
        expect(value.ok).toBe(false);
        expect(String(value.error)).toContain("sessionExitCleanup");
        expect(String(value.error)).toContain("timed out");
      }
      expect(sessionModel.id).toBe("gpt-5.4");

      // Late resolution of the timed-out restore must not apply stale state.
      releaseRestore();
      await new Promise((r) => setTimeout(r, 40));
      expect(sessionModel.id).toBe("gpt-5.4");

      // The saved pre-colony model must still be retained for this colony so
      // a retried exit restores it.
      const retryRes = await handlers.completeColony({
        colonyId: colonyA,
        exitSession: true,
        callerSessionId: "sess_reenter",
        sessionId: "sess_reenter",
        summary: "Retry exit A",
      });
      expect(retryRes.ok).toBe(true);
      expect(sessionModel.id).toBe("claude-sonnet-4-6");
    } finally {
      gateRestore = false;
      releaseRestore?.();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 5 HIGH 1: rollback failure fences incomplete colony; retry never dispatches without permissions", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r5-h1-rollback-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    (ctx as any).options.sessionLifecycleTimeoutMs = 120;

    let sessionModel: { providerID: string; id: string } = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") return { id: "sess_reenter", model: { ...sessionModel } };
      return origGet(arg);
    };

    const timeline: string[] = [];
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      await origSwitch(input);
      if (input?.sessionID === "sess_reenter") {
        sessionModel = { ...input.model };
        timeline.push(`switch:${input.model.id}`);
      }
    };

    let gateUpdate = true;
    let updateGated = false;
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    let signalUpdateEntered!: () => void;
    const updateEntered = new Promise<void>((resolve) => {
      signalUpdateEntered = resolve;
    });
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        gateUpdate &&
        !updateGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        updateGated = true;
        signalUpdateEntered();
        await updateGate;
        if (opts?.signal?.aborted) throw new Error("late update aborted");
      }
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      if (arg?.sessionID === "sess_reenter" && Array.isArray(arg.permissions) && arg.permissions.length > 0) {
        timeline.push("permissions");
      }
      return origUpdate ? await origUpdate(arg) : undefined;
    };

    const origPrompt = ctx.session.prompt;
    ctx.session.prompt = async (input: any) => {
      if (input?.sessionID === "sess_reenter" && String(input.text).includes("User request:")) {
        timeline.push("prompt");
      }
      return origPrompt(input);
    };

    const synthetics: Array<{ sessionID: string; text: string }> = [];
    const origSynth = ctx.session.synthetic;
    ctx.session.synthetic = async (arg: any) => {
      synthetics.push({ sessionID: arg.sessionID, text: arg.text });
      return origSynth ? await origSynth(arg) : undefined;
    };

    const origRollback = ColonyBoardDB.prototype.rollbackIncompleteColonyInitialization;
    let failRollback = true;
    ColonyBoardDB.prototype.rollbackIncompleteColonyInitialization = function (colonyId: string, coordinatorId: string) {
      if (failRollback) throw new Error("SQLITE_BUSY: injected rollback failure");
      return origRollback.call(this, colonyId, coordinatorId);
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let firstPromise: Promise<unknown> | undefined;
    let blockedRetryPromise: Promise<unknown> | undefined;
    let retryPromise: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      const firstRun = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      firstPromise = firstRun;
      await updateEntered;
      const firstOutcome = await settleWithin(firstRun, 2000);
      expect(firstOutcome.settled).toBe(true);
      if (firstOutcome.settled) expect(firstOutcome.error).toBeUndefined();
      expect(synthetics.some((s) => s.text.includes("timed out"))).toBe(true);
      expect(prompts).toHaveLength(0);
      // The injected rollback failure left the colony row running; it must be
      // fenced, never usable through the existing-caller shortcut.
      const fencedSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(fencedSnap.colony?.status).toBe("running");

      // Retry while rollback still fails must fail closed with zero dispatch.
      const blockedRetry = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Blocked task" });
      blockedRetryPromise = blockedRetry;
      const blockedOutcome = await settleWithin(blockedRetry, 2000);
      expect(blockedOutcome.settled).toBe(true);
      if (blockedOutcome.settled) expect(blockedOutcome.error).toBeUndefined();
      expect(prompts).toHaveLength(0);
      expect(timeline.includes("permissions")).toBe(false);
      expect(synthetics.filter((s) => s.text.includes("Cannot start a new colony")).length).toBeGreaterThanOrEqual(2);

      // Once rollback can succeed again, retry must initialize a fresh colony
      // and install permissions before any coordinator prompt.
      failRollback = false;
      const retryRun = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Second task" });
      retryPromise = retryRun;
      const retryOutcome = await settleWithin(retryRun, 2000);
      expect(retryOutcome.settled).toBe(true);
      if (retryOutcome.settled) expect(retryOutcome.error).toBeUndefined();

      const snapAfter = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(snapAfter.colony).not.toBeNull();
      expect(snapAfter.colony.status).toBe("running");
      const permIdx = timeline.indexOf("permissions");
      const promptIdx = timeline.indexOf("prompt");
      expect(permIdx).toBeGreaterThanOrEqual(0);
      expect(promptIdx).toBeGreaterThan(permIdx);
      expect(prompts.filter((p) => p.sessionID === "sess_reenter" && p.text.includes("User request:"))).toHaveLength(1);

      const listAfter = await handlers.listColonies({});
      const running = listAfter.colonies.filter((c: any) => c.status === "running");
      expect(running).toHaveLength(1);
      expect(running[0].id).toBe(snapAfter.colony.id);
      expect(listAfter.colonies.some((c: any) => c.status === "interrupted")).toBe(true);
    } finally {
      failRollback = false;
      ColonyBoardDB.prototype.rollbackIncompleteColonyInitialization = origRollback;
      gateUpdate = false;
      releaseUpdate?.();
      await firstPromise?.catch(() => {});
      await blockedRetryPromise?.catch(() => {});
      await retryPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 5 HIGH 1: non-timeout switchModel rejection is best-effort; permissions still installed before prompt", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r5-h1-switch-reject-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };

    const sessionModel = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") return { id: "sess_reenter", model: { ...sessionModel } };
      return origGet(arg);
    };

    const timeline: string[] = [];
    let switchAttempts = 0;
    ctx.session.switchModel = async (input: any) => {
      if (input?.sessionID === "sess_reenter") {
        switchAttempts++;
        throw new Error("model switch rejected");
      }
    };

    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      if (arg?.sessionID === "sess_reenter" && Array.isArray(arg.permissions) && arg.permissions.length > 0) {
        timeline.push("permissions");
      }
      return origUpdate ? await origUpdate(arg) : undefined;
    };

    const origPrompt = ctx.session.prompt;
    ctx.session.prompt = async (input: any) => {
      if (input?.sessionID === "sess_reenter" && String(input.text).includes("User request:")) {
        timeline.push("prompt");
      }
      return origPrompt(input);
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let runPromise: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      const run = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Do work" });
      runPromise = run;
      const outcome = await settleWithin(run, 2000);
      expect(outcome.settled).toBe(true);
      if (outcome.settled) expect(outcome.error).toBeUndefined();

      const snap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(snap.colony?.status).toBe("running");
      expect(switchAttempts).toBe(1);
      expect(permissionUpdates.filter((u) => u.sessionID === "sess_reenter").length).toBeGreaterThan(0);
      const permIdx = timeline.indexOf("permissions");
      const promptIdx = timeline.indexOf("prompt");
      expect(permIdx).toBeGreaterThanOrEqual(0);
      expect(promptIdx).toBeGreaterThan(permIdx);
      expect(prompts.filter((p) => p.sessionID === "sess_reenter" && p.text.includes("User request:"))).toHaveLength(1);
    } finally {
      await runPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 5 HIGH 2: concurrent colony add waits for in-flight init permissions before spawning a worker", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r5-h2-add-waits-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.sessionLifecycleTimeoutMs = 2000;

    const timeline: string[] = [];
    let gateUpdate = true;
    let updateGated = false;
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    let signalUpdateEntered!: () => void;
    const updateEntered = new Promise<void>((resolve) => {
      signalUpdateEntered = resolve;
    });
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        gateUpdate &&
        !updateGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        updateGated = true;
        signalUpdateEntered();
        await updateGate;
        if (opts?.signal?.aborted) throw new Error("late update aborted");
      }
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      if (arg?.sessionID === "sess_reenter" && Array.isArray(arg.permissions) && arg.permissions.length > 0) {
        timeline.push("permissions");
      }
      return origUpdate ? await origUpdate(arg) : undefined;
    };

    const origPrompt = ctx.session.prompt;
    ctx.session.prompt = async (input: any) => {
      if (input?.sessionID === "sess_reenter" && String(input.text).includes("User request:")) {
        timeline.push("coord-prompt");
      } else if (input?.sessionID !== "sess_reenter") {
        timeline.push("worker-prompt");
      }
      return origPrompt(input);
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let startPromise: Promise<unknown> | undefined;
    let addPromise: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;

      const startRun = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Init task" });
      startPromise = startRun;
      await updateEntered;
      let addSettled = false;
      const addRun = colonyTool
        .execute({ action: "add", name: "w1", brief: "Work" }, { sessionID: "sess_reenter" })
        .then((res: any) => {
          addSettled = true;
          return res;
        });
      addPromise = addRun;
      await new Promise((r) => setTimeout(r, 50));
      expect(addSettled).toBe(false);
      expect(prompts).toHaveLength(0);
      expect(timeline).not.toContain("permissions");
      expect(timeline).not.toContain("worker-prompt");

      releaseUpdate();
      const [addResult] = await Promise.all([addRun, startRun]);
      const parsedAdd = JSON.parse((addResult as any).content);
      expect(parsedAdd.ok).toBe(true);
      expect(parsedAdd.spawned).toHaveLength(1);
      expect(timeline.filter((t) => t === "worker-prompt")).toHaveLength(1);
      const permIdx = timeline.indexOf("permissions");
      const coordIdx = timeline.indexOf("coord-prompt");
      const workerIdx = timeline.indexOf("worker-prompt");
      expect(permIdx).toBeGreaterThanOrEqual(0);
      expect(coordIdx).toBeGreaterThan(permIdx);
      expect(workerIdx).toBeGreaterThan(permIdx);
      expect(prompts.filter((p) => p.sessionID === "sess_reenter" && p.text.includes("User request:"))).toHaveLength(1);
      expect(prompts.filter((p) => p.sessionID !== "sess_reenter")).toHaveLength(1);
      expect(permissionUpdates.filter((u) => u.sessionID === "sess_reenter").length).toBeGreaterThan(0);
      const snap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(snap.colony?.status).toBe("running");
    } finally {
      gateUpdate = false;
      releaseUpdate?.();
      await startPromise?.catch(() => {});
      await addPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 5 HIGH 2: concurrent add during init timeout+rollback fails closed and leaves no worker prompt or stale events", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r5-h2-add-timeout-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.sessionLifecycleTimeoutMs = 150;

    const timeline: string[] = [];
    let gateUpdate = true;
    let updateGated = false;
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    let signalUpdateEntered!: () => void;
    const updateEntered = new Promise<void>((resolve) => {
      signalUpdateEntered = resolve;
    });
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        gateUpdate &&
        !updateGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        updateGated = true;
        signalUpdateEntered();
        await updateGate;
        if (opts?.signal?.aborted) throw new Error("late update aborted");
      }
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      if (arg?.sessionID === "sess_reenter" && Array.isArray(arg.permissions) && arg.permissions.length > 0) {
        timeline.push("permissions");
      }
      return origUpdate ? await origUpdate(arg) : undefined;
    };

    const origPrompt = ctx.session.prompt;
    ctx.session.prompt = async (input: any) => {
      if (input?.sessionID === "sess_reenter" && String(input.text).includes("User request:")) {
        timeline.push("coord-prompt");
      } else if (input?.sessionID !== "sess_reenter") {
        timeline.push("worker-prompt");
      }
      return origPrompt(input);
    };

    const synthetics: Array<{ sessionID: string; text: string }> = [];
    const origSynth = ctx.session.synthetic;
    ctx.session.synthetic = async (arg: any) => {
      synthetics.push({ sessionID: arg.sessionID, text: arg.text });
      return origSynth ? await origSynth(arg) : undefined;
    };

    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let startPromise: Promise<unknown> | undefined;
    let addPromise: Promise<unknown> | undefined;
    let retryPromise: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;

      const startRun = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Init task" });
      startPromise = startRun;
      await updateEntered;
      const addRun = colonyTool.execute({ action: "add", name: "w1", brief: "Work" }, { sessionID: "sess_reenter" });
      addPromise = addRun;

      const [startOutcome, addOutcome] = await Promise.all([
        settleWithin(startRun, 2500),
        settleWithin(addRun, 2500),
      ]);
      expect(startOutcome.settled).toBe(true);
      if (startOutcome.settled) expect(startOutcome.error).toBeUndefined();
      expect(addOutcome.settled).toBe(true);
      if (addOutcome.settled) expect(addOutcome.error).toBeUndefined();
      const addResult = JSON.parse(((addOutcome as any).value as any).content);
      expect(addResult.ok).toBe(false);
      expect(addResult.spawned).toBeUndefined();
      expect(synthetics.some((s) => s.text.includes("timed out"))).toBe(true);

      // No worker or coordinator prompt may land for the aborted colony.
      expect(prompts).toHaveLength(0);
      expect(timeline).not.toContain("worker-prompt");
      const snapAfterFail = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(snapAfterFail.colony?.status === "running").toBe(false);
      const listAfterFail = await handlers.listColonies({});
      expect(listAfterFail.colonies.filter((c: any) => c.status === "running")).toHaveLength(0);
      expect(listAfterFail.colonies.some((c: any) => c.status === "interrupted")).toBe(true);

      // Late resolution of the timed-out permission update must be inert.
      const emittedBeforeLate = emitted.length;
      releaseUpdate();
      await new Promise((r) => setTimeout(r, 60));
      expect(prompts).toHaveLength(0);
      expect(emitted.slice(emittedBeforeLate).filter((e) => e.evName === "changed")).toHaveLength(0);
      const listAfterLate = await handlers.listColonies({});
      expect(listAfterLate.colonies.filter((c: any) => c.status === "running")).toHaveLength(0);

      // A successor colony starts cleanly with permissions installed before
      // any coordinator prompt; nothing from the aborted init leaks into it.
      const retryRun = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Successor task" });
      retryPromise = retryRun;
      const retryOutcome = await settleWithin(retryRun, 2500);
      expect(retryOutcome.settled).toBe(true);
      if (retryOutcome.settled) expect(retryOutcome.error).toBeUndefined();
      const snapSuccessor = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(snapSuccessor.colony?.status).toBe("running");
      const coordPrompts = prompts.filter(
        (p) => p.sessionID === "sess_reenter" && p.text.includes("User request:"),
      );
      expect(coordPrompts).toHaveLength(1);
      expect(timeline.filter((t) => t === "worker-prompt")).toHaveLength(0);
      const permIdx = timeline.indexOf("permissions");
      const promptIdx = timeline.indexOf("coord-prompt");
      expect(permIdx).toBeGreaterThanOrEqual(0);
      expect(promptIdx).toBeGreaterThan(permIdx);
      expect(permissionUpdates.filter((u) => u.sessionID === "sess_reenter").length).toBeGreaterThan(0);
    } finally {
      gateUpdate = false;
      releaseUpdate?.();
      await startPromise?.catch(() => {});
      await addPromise?.catch(() => {});
      await retryPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 5 MEDIUM: permission timeout retry preserves and restores the pre-colony model", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r5-med-model-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    (ctx as any).options.sessionLifecycleTimeoutMs = 150;

    let sessionModel: { providerID: string; id: string } = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") return { id: "sess_reenter", model: { ...sessionModel } };
      return origGet(arg);
    };

    const switchModels: string[] = [];
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late switch aborted");
      await origSwitch(input);
      if (input?.sessionID === "sess_reenter") {
        sessionModel = { ...input.model };
        switchModels.push(input.model.id);
      }
    };

    let gateUpdate = true;
    let updateGated = false;
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    let signalUpdateEntered!: () => void;
    const updateEntered = new Promise<void>((resolve) => {
      signalUpdateEntered = resolve;
    });
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        gateUpdate &&
        !updateGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        updateGated = true;
        signalUpdateEntered();
        await updateGate;
        if (opts?.signal?.aborted) throw new Error("late update aborted");
      }
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      return origUpdate ? await origUpdate(arg) : undefined;
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let firstPromise: Promise<unknown> | undefined;
    let retryPromise: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;

      const firstRun = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      firstPromise = firstRun;
      await updateEntered;
      const firstOutcome = await settleWithin(firstRun, 2500);
      expect(firstOutcome.settled).toBe(true);
      if (firstOutcome.settled) expect(firstOutcome.error).toBeUndefined();
      expect(sessionModel.id).toBe("gpt-5.4");
      expect(switchModels).toEqual(["gpt-5.4"]);
      const firstSnap = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(firstSnap.colony?.status === "running").toBe(false);
      expect(prompts).toHaveLength(0);

      const retryRun = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Second task" });
      retryPromise = retryRun;
      const retryOutcome = await settleWithin(retryRun, 2500);
      expect(retryOutcome.settled).toBe(true);
      if (retryOutcome.settled) expect(retryOutcome.error).toBeUndefined();
      const snapAfter = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(snapAfter.colony).not.toBeNull();
      expect(snapAfter.colony.status).toBe("running");
      const colonyB = snapAfter.colony.id as string;
      expect(sessionModel.id).toBe("gpt-5.4");
      expect(switchModels).toEqual(["gpt-5.4"]);
      expect(prompts.filter((p) => p.sessionID === "sess_reenter" && p.text.includes("User request:"))).toHaveLength(1);

      const completeRes = (await handlers.completeColony({
        colonyId: colonyB,
        exitSession: true,
        callerSessionId: "sess_reenter",
        sessionId: "sess_reenter",
        summary: "Exit B",
      })) as any;
      expect(completeRes.ok).toBe(true);
      expect(sessionModel.id).toBe("claude-sonnet-4-6");
      expect(switchModels).toEqual(["gpt-5.4", "claude-sonnet-4-6"]);

      // Late host resolution of the timed-out permission update must not
      // alter the restored model or emit stale state.
      const permissionsBeforeLate = permissionUpdates.length;
      releaseUpdate();
      await new Promise((r) => setTimeout(r, 60));
      expect(sessionModel.id).toBe("claude-sonnet-4-6");
      // Late (rejected) settlement reconciles to the current exited desired
      // state: only an idempotent permissions clear ([]), never the stale
      // non-empty coordinator permissions, and no model switch.
      for (const u of permissionUpdates.slice(permissionsBeforeLate)) {
        expect(u.sessionID).toBe("sess_reenter");
        expect(Array.isArray(u.permissions)).toBe(true);
        expect((u.permissions as unknown[]).length).toBe(0);
      }
      expect(sessionModel.id).toBe("claude-sonnet-4-6");
      const finalSnap = await handlers.getColonySnapshot({ colonyId: colonyB });
      expect(finalSnap.colony.status).toBe("completed");
      expect(prompts.filter((p) => p.sessionID === "sess_reenter" && p.text.includes("User request:"))).toHaveLength(1);
    } finally {
      gateUpdate = false;
      releaseUpdate?.();
      await firstPromise?.catch(() => {});
      await retryPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 6 HIGH 1: monitor and idle wake skip pending/failed coordinator init (no permissions, no dispatch)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r6-h1-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, prompts, pushEvent } = createHarness(repoDir, dbPath);
    (ctx as any).options.sessionLifecycleTimeoutMs = 300;
    (ctx as any).options.stallTimeoutMs = 30;
    (ctx as any).options.monitorIntervalMs = 10;

    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") {
        return { id: "sess_reenter", model: { providerID: "anthropic", id: "claude-sonnet-4-6" } };
      }
      return origGet(arg);
    };

    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolveGate) => {
      releaseUpdate = resolveGate;
    });
    let signalEntered!: () => void;
    const updateEntered = new Promise<void>((resolveEntered) => {
      signalEntered = resolveEntered;
    });
    let updateGated = false;
    const permissionUpdates: Array<{ sessionID: string; permissions: unknown }> = [];
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        !updateGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        updateGated = true;
        signalEntered();
        await updateGate;
        if (opts?.signal?.aborted) throw new Error("late update aborted");
      }
      permissionUpdates.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      return origUpdate ? await origUpdate(arg) : undefined;
    };

    const synthesized: string[] = [];
    const origSynth = ctx.session.synthetic;
    ctx.session.synthetic = async (arg: any) => {
      synthesized.push(String(arg?.text ?? ""));
      return origSynth ? await origSynth(arg) : undefined;
    };

    const origRollback = ColonyBoardDB.prototype.rollbackIncompleteColonyInitialization;
    let failRollback = true;
    ColonyBoardDB.prototype.rollbackIncompleteColonyInitialization = function (colonyId: string, coordinatorId: string) {
      if (failRollback) throw new Error("SQLITE_BUSY: injected rollback failure");
      return origRollback.call(this, colonyId, coordinatorId);
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let runPromise: Promise<unknown> | undefined;
    const rawQuery = async (sql: string) => {
      const raw = await openSqliteDatabase(dbPath);
      try {
        return raw.prepare(sql).get() as any;
      } finally {
        raw.close();
      }
    };
    try {
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const run = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "First task" });
      runPromise = run;
      await updateEntered;

      // Permission update is still suspended (durable init pending). Coordinator
      // goes idle and the monitor ticks repeatedly: neither may dispatch.
      pushEvent({ type: "session.idle", data: { sessionID: "sess_reenter" } });
      await new Promise((r) => setTimeout(r, 120));
      expect(permissionUpdates).toHaveLength(0);
      expect(prompts).toHaveLength(0);
      expect(Number((await rawQuery("SELECT COUNT(*) AS c FROM board_posts")).c)).toBe(0);

      // Bounded host call times out; injected rollback failure leaves the colony
      // running but durably failed and fenced. Still no monitor/wake dispatch.
      const outcome = await settleWithin(run, 2500);
      expect(outcome.settled).toBe(true);
      if (outcome.settled) expect(outcome.error).toBeUndefined();
      expect(synthesized.some((t) => t.includes("timed out"))).toBe(true);
      expect((await rawQuery("SELECT init_state FROM colonies LIMIT 1")).init_state).toBe("failed");

      pushEvent({ type: "session.idle", data: { sessionID: "sess_reenter" } });
      await new Promise((r) => setTimeout(r, 150));
      expect(prompts).toHaveLength(0);
      expect(Number((await rawQuery("SELECT COUNT(*) AS c FROM board_posts")).c)).toBe(0);
    } finally {
      failRollback = false;
      ColonyBoardDB.prototype.rollbackIncompleteColonyInitialization = origRollback;
      releaseUpdate?.();
      // Let the timed-out host call's late settlement schedule its background
      // compensation so cleanup can drain it before closing the DB.
      await new Promise((r) => setTimeout(r, 25));
      await runPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 6 HIGH 2: second plugin instance fails closed on a pending coordinator init; proceeds only after durable ready", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r6-h2-pending-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const a = createHarness(repoDir, dbPath);
    const b = createHarness(repoDir, dbPath);
    for (const h of [a, b]) {
      (h.ctx as any).options.stallTimeoutMs = 5 * 60_000;
      (h.ctx as any).options.sessionLifecycleTimeoutMs = 5_000;
      const origGet = h.ctx.session.get;
      h.ctx.session.get = async (arg: any) => {
        if (arg?.sessionID === "sess_reenter") {
          return { id: "sess_reenter", model: { providerID: "anthropic", id: "claude-sonnet-4-6" } };
        }
        return origGet(arg);
      };
    }

    const timeline: string[] = [];
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolveGate) => {
      releaseUpdate = resolveGate;
    });
    let signalEntered!: () => void;
    const updateEntered = new Promise<void>((resolveEntered) => {
      signalEntered = resolveEntered;
    });
    let updateGated = false;
    const permissionUpdatesA: unknown[] = [];
    const permissionUpdatesB: unknown[] = [];
    const origUpdateA = a.ctx.session.update;
    a.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        !updateGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        updateGated = true;
        signalEntered();
        await updateGate;
        if (opts?.signal?.aborted) throw new Error("late update aborted");
      }
      if (arg?.sessionID === "sess_reenter" && Array.isArray(arg.permissions) && arg.permissions.length > 0) {
        permissionUpdatesA.push(arg.permissions);
        timeline.push("permissions-A");
      }
      return origUpdateA ? await origUpdateA(arg) : undefined;
    };
    const origUpdateB = b.ctx.session.update;
    b.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (arg?.sessionID === "sess_reenter" && Array.isArray(arg.permissions) && arg.permissions.length > 0) {
        permissionUpdatesB.push(arg.permissions);
        timeline.push("permissions-B");
      }
      return origUpdateB ? await origUpdateB(arg) : undefined;
    };
    const origPromptA = a.ctx.session.prompt;
    a.ctx.session.prompt = async (input: any) => {
      if (input?.sessionID === "sess_reenter") {
        timeline.push(String(input.text).includes("User request:") ? "prompt-A-coord" : "prompt-A-other");
      }
      return origPromptA(input);
    };
    const origPromptB = b.ctx.session.prompt;
    b.ctx.session.prompt = async (input: any) => {
      if (input?.sessionID === "sess_reenter") {
        timeline.push(String(input.text).includes("User request:") ? "prompt-B-coord" : "prompt-B-other");
      }
      return origPromptB(input);
    };

    // Instance B is already live when instance A starts initializing. Both share
    // the same SQLite file but have separate process-local init/fence maps. Clear
    // the duplicate-load registry between setups so both live instances coexist.
    const cleanupB = (await colonyRuntimePlugin.setup(b.ctx)) as () => Promise<void>;
    const instances = (globalThis as any)[Symbol.for("opencode-colony.instances")] as
      | Map<string, unknown>
      | undefined;
    instances?.delete(resolve(dbPath));
    const cleanupA = (await colonyRuntimePlugin.setup(a.ctx)) as () => Promise<void>;
    let runA: Promise<unknown> | undefined;
    let runB: Promise<unknown> | undefined;
    let runB2: Promise<unknown> | undefined;
    try {
      const colonyCmdA = ((a.ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyCmdB = ((b.ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyToolB = b.tools.get("colony")!;
      const postToolB = b.tools.get("post_message")!;

      const startA = colonyCmdA.execute({ sessionID: "sess_reenter", prompt: "Init task" });
      runA = startA;
      await updateEntered;

      // B attempts /colony, colony add, and post_message while A's mandatory
      // permission update is still suspended: all fail closed, zero dispatches.
      const bStart = colonyCmdB.execute({ sessionID: "sess_reenter", prompt: "B task" });
      runB = bStart;
      const bStartOutcome = await settleWithin(bStart, 1500);
      expect(bStartOutcome.settled).toBe(true);
      if (bStartOutcome.settled) expect(bStartOutcome.error).toBeUndefined();
      const bAdd = JSON.parse(
        (await colonyToolB.execute({ action: "add", name: "w1", brief: "Work" }, { sessionID: "sess_reenter" })).content,
      );
      expect(bAdd.ok).toBe(false);
      const bPost = JSON.parse(
        (await postToolB.execute({ text: "bypass attempt" }, { sessionID: "sess_reenter" })).content,
      );
      expect(bPost.ok).toBe(false);
      await new Promise((r) => setTimeout(r, 60));
      expect(b.prompts).toHaveLength(0);
      expect(permissionUpdatesB).toHaveLength(0);
      expect(permissionUpdatesA).toHaveLength(0);
      expect(a.prompts).toHaveLength(0);

      // Release A: permissions install, colony becomes durably ready, then A prompts.
      releaseUpdate();
      await startA;
      expect(permissionUpdatesA).toHaveLength(1);
      expect(a.prompts.filter((p: any) => p.sessionID === "sess_reenter")).toHaveLength(1);
      const permAIdx = timeline.indexOf("permissions-A");
      const promptAIdx = timeline.indexOf("prompt-A-coord");
      expect(permAIdx).toBeGreaterThanOrEqual(0);
      expect(promptAIdx).toBeGreaterThan(permAIdx);
      const raw = await openSqliteDatabase(dbPath);
      try {
        expect((raw.prepare("SELECT init_state FROM colonies LIMIT 1").get() as any)?.init_state).toBe("ready");
      } finally {
        raw.close();
      }

      // B retries /colony after A is ready: it may reuse the now-ready membership
      // and dispatch, but permissions already preceded the prompt (B installs none).
      const bRetry = colonyCmdB.execute({ sessionID: "sess_reenter", prompt: "B after ready" });
      runB2 = bRetry;
      const bRetryOutcome = await settleWithin(bRetry, 1500);
      expect(bRetryOutcome.settled).toBe(true);
      if (bRetryOutcome.settled) expect(bRetryOutcome.error).toBeUndefined();
      expect(
        b.prompts.filter((p: any) => p.sessionID === "sess_reenter" && p.text.includes("User request:")),
      ).toHaveLength(1);
      expect(permissionUpdatesB).toHaveLength(0);
      const promptBIdx = timeline.indexOf("prompt-B-coord");
      expect(promptBIdx).toBeGreaterThan(permAIdx);
    } finally {
      releaseUpdate?.();
      await runA?.catch(() => {});
      await runB?.catch(() => {});
      await runB2?.catch(() => {});
      await cleanupA();
      await cleanupB();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 6 HIGH 2: failed init is durably failed for a second instance and cannot be reused", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r6-h2-failed-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const a = createHarness(repoDir, dbPath);
    const b = createHarness(repoDir, dbPath);
    (a.ctx as any).options.stallTimeoutMs = 5 * 60_000;
    (a.ctx as any).options.sessionLifecycleTimeoutMs = 120;
    (b.ctx as any).options.stallTimeoutMs = 5 * 60_000;
    for (const h of [a, b]) {
      const origGet = h.ctx.session.get;
      h.ctx.session.get = async (arg: any) => {
        if (arg?.sessionID === "sess_reenter") {
          return { id: "sess_reenter", model: { providerID: "anthropic", id: "claude-sonnet-4-6" } };
        }
        return origGet(arg);
      };
    }

    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolveGate) => {
      releaseUpdate = resolveGate;
    });
    let signalEntered!: () => void;
    const updateEntered = new Promise<void>((resolveEntered) => {
      signalEntered = resolveEntered;
    });
    let updateGated = false;
    const origUpdateA = a.ctx.session.update;
    a.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        !updateGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        updateGated = true;
        signalEntered();
        await updateGate;
        if (opts?.signal?.aborted) throw new Error("late update aborted");
      }
      return origUpdateA ? await origUpdateA(arg) : undefined;
    };

    const origRollback = ColonyBoardDB.prototype.rollbackIncompleteColonyInitialization;
    let failRollback = true;
    ColonyBoardDB.prototype.rollbackIncompleteColonyInitialization = function (colonyId: string, coordinatorId: string) {
      if (failRollback) throw new Error("SQLITE_BUSY: injected rollback failure");
      return origRollback.call(this, colonyId, coordinatorId);
    };

    const cleanupB = (await colonyRuntimePlugin.setup(b.ctx)) as () => Promise<void>;
    const instances = (globalThis as any)[Symbol.for("opencode-colony.instances")] as
      | Map<string, unknown>
      | undefined;
    instances?.delete(resolve(dbPath));
    const cleanupA = (await colonyRuntimePlugin.setup(a.ctx)) as () => Promise<void>;
    let runA: Promise<unknown> | undefined;
    let runB: Promise<unknown> | undefined;
    try {
      const colonyCmdA = ((a.ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyCmdB = ((b.ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyToolB = b.tools.get("colony")!;

      const startA = colonyCmdA.execute({ sessionID: "sess_reenter", prompt: "Init task" });
      runA = startA;
      await updateEntered;
      const outcomeA = await settleWithin(startA, 2500);
      expect(outcomeA.settled).toBe(true);
      if (outcomeA.settled) expect(outcomeA.error).toBeUndefined();
      expect(a.prompts).toHaveLength(0);

      const raw = await openSqliteDatabase(dbPath);
      let colonyRow: any;
      try {
        colonyRow = raw.prepare("SELECT id, status, init_state FROM colonies LIMIT 1").get() as any;
        expect(colonyRow.status).toBe("running");
        expect(colonyRow.init_state).toBe("failed");
      } finally {
        raw.close();
      }

      // B sees the durable failed state, not just a process-local fence: reuse of
      // the failed coordinator is rejected with zero dispatches/posts.
      const bStart = colonyCmdB.execute({ sessionID: "sess_reenter", prompt: "B task" });
      runB = bStart;
      const bStartOutcome = await settleWithin(bStart, 1500);
      expect(bStartOutcome.settled).toBe(true);
      if (bStartOutcome.settled) expect(bStartOutcome.error).toBeUndefined();
      const bAdd = JSON.parse(
        (await colonyToolB.execute({ action: "add", name: "w1", brief: "Work" }, { sessionID: "sess_reenter" })).content,
      );
      expect(bAdd.ok).toBe(false);
      await new Promise((r) => setTimeout(r, 40));
      expect(b.prompts).toHaveLength(0);
    } finally {
      failRollback = false;
      ColonyBoardDB.prototype.rollbackIncompleteColonyInitialization = origRollback;
      releaseUpdate?.();
      await runA?.catch(() => {});
      await runB?.catch(() => {});
      await cleanupA();
      await cleanupB();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 6 HIGH 2: rolled-back init is durably failed; second instance starts fresh with permissions before prompt", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r6-h2-rolledback-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const a = createHarness(repoDir, dbPath);
    const b = createHarness(repoDir, dbPath);
    (a.ctx as any).options.stallTimeoutMs = 5 * 60_000;
    (a.ctx as any).options.sessionLifecycleTimeoutMs = 120;
    (b.ctx as any).options.stallTimeoutMs = 5 * 60_000;
    for (const h of [a, b]) {
      const origGet = h.ctx.session.get;
      h.ctx.session.get = async (arg: any) => {
        if (arg?.sessionID === "sess_reenter") {
          return { id: "sess_reenter", model: { providerID: "anthropic", id: "claude-sonnet-4-6" } };
        }
        return origGet(arg);
      };
    }

    const timeline: string[] = [];
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolveGate) => {
      releaseUpdate = resolveGate;
    });
    let signalEntered!: () => void;
    const updateEntered = new Promise<void>((resolveEntered) => {
      signalEntered = resolveEntered;
    });
    let updateGated = false;
    const origUpdateA = a.ctx.session.update;
    a.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        !updateGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        updateGated = true;
        signalEntered();
        await updateGate;
        if (opts?.signal?.aborted) throw new Error("late update aborted");
      }
      return origUpdateA ? await origUpdateA(arg) : undefined;
    };
    const origUpdateB = b.ctx.session.update;
    b.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID === "sess_reenter" && Array.isArray(arg.permissions) && arg.permissions.length > 0) {
        timeline.push("permissions-B");
      }
      return origUpdateB ? await origUpdateB(arg) : undefined;
    };
    const origPromptB = b.ctx.session.prompt;
    b.ctx.session.prompt = async (input: any) => {
      if (input?.sessionID === "sess_reenter" && String(input.text).includes("User request:")) {
        timeline.push("prompt-B-coord");
      }
      return origPromptB(input);
    };

    const cleanupB = (await colonyRuntimePlugin.setup(b.ctx)) as () => Promise<void>;
    const instances = (globalThis as any)[Symbol.for("opencode-colony.instances")] as
      | Map<string, unknown>
      | undefined;
    instances?.delete(resolve(dbPath));
    const cleanupA = (await colonyRuntimePlugin.setup(a.ctx)) as () => Promise<void>;
    let runA: Promise<unknown> | undefined;
    let runB: Promise<unknown> | undefined;
    try {
      const colonyCmdA = ((a.ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyCmdB = ((b.ctx as any)._cmds as Map<string, any>).get("colony")!;

      const startA = colonyCmdA.execute({ sessionID: "sess_reenter", prompt: "Init task" });
      runA = startA;
      await updateEntered;
      const outcomeA = await settleWithin(startA, 2500);
      expect(outcomeA.settled).toBe(true);
      if (outcomeA.settled) expect(outcomeA.error).toBeUndefined();
      expect(a.prompts).toHaveLength(0);

      const raw = await openSqliteDatabase(dbPath);
      let oldColonyId = "";
      try {
        const row = raw.prepare("SELECT id, status, init_state FROM colonies LIMIT 1").get() as any;
        oldColonyId = row.id;
        expect(row.status).toBe("interrupted");
        expect(row.init_state).toBe("failed");
      } finally {
        raw.close();
      }

      const bStart = colonyCmdB.execute({ sessionID: "sess_reenter", prompt: "B fresh task" });
      runB = bStart;
      const outcomeB = await settleWithin(bStart, 1500);
      expect(outcomeB.settled).toBe(true);
      if (outcomeB.settled) expect(outcomeB.error).toBeUndefined();
      const rawAfter = await openSqliteDatabase(dbPath);
      try {
        const fresh = rawAfter.prepare("SELECT id, status, init_state FROM colonies WHERE status = 'running'").get() as any;
        expect(fresh).toBeDefined();
        expect(fresh.id).not.toBe(oldColonyId);
        expect(fresh.init_state).toBe("ready");
      } finally {
        rawAfter.close();
      }
      const permIdx = timeline.indexOf("permissions-B");
      const promptIdx = timeline.indexOf("prompt-B-coord");
      expect(permIdx).toBeGreaterThanOrEqual(0);
      expect(promptIdx).toBeGreaterThan(permIdx);
      expect(b.prompts.filter((p: any) => p.sessionID === "sess_reenter" && p.text.includes("User request:"))).toHaveLength(1);
    } finally {
      releaseUpdate?.();
      await runA?.catch(() => {});
      await runB?.catch(() => {});
      await cleanupA();
      await cleanupB();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 6 startup reconciliation: pending init from a dead process becomes interrupted/failed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r6-reconcile-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    try {
      const first = db.createColonyWithCoordinator({
        title: "Dead pending",
        objective: "Crash mid-init",
        coordinatorSessionId: "sess_dead_pending",
        workspaceDir: dir,
        ownerInstance: "dead-instance",
      });
      sqlite.prepare("UPDATE colonies SET owner_pid = 999999 WHERE id = ?").run(first.colony.id);
      const reconciled = db.reconcileStaleColoniesOnStartup();
      expect(reconciled.some((c) => c.id === first.colony.id)).toBe(true);
      const row = sqlite
        .prepare("SELECT status, init_state FROM colonies WHERE id = ?")
        .get(first.colony.id) as any;
      expect(row.status).toBe("interrupted");
      expect(row.init_state).toBe("failed");

      // A pending row left on an already-interrupted colony (crash between
      // rollback and readiness update) is also finalized by startup reconciliation.
      const second = db.createColonyWithCoordinator({
        title: "Interrupted pending",
        objective: "Crash after rollback",
        coordinatorSessionId: "sess_interrupted_pending",
        workspaceDir: dir,
        ownerInstance: "live-instance",
      });
      sqlite.prepare("UPDATE colonies SET status = 'interrupted' WHERE id = ?").run(second.colony.id);
      db.reconcileStaleColoniesOnStartup("live-instance");
      const row2 = sqlite
        .prepare("SELECT status, init_state FROM colonies WHERE id = ?")
        .get(second.colony.id) as any;
      expect(row2.status).toBe("interrupted");
      expect(row2.init_state).toBe("failed");
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Round 6 migration: legacy board.db rows become ready; new colonies start pending", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r6-migration-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    try {
      // Simulate a pre-readiness board.db (no init_state/init_error columns).
      sqlite.exec(`
        CREATE TABLE colonies (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          objective TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'running',
          owner_pid INTEGER,
          owner_instance TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_monitor_nudge_seq INTEGER NOT NULL DEFAULT 0,
          monitor_nudge_count INTEGER NOT NULL DEFAULT 0
        );
      `);
      const now = Date.now();
      sqlite
        .prepare(
          `INSERT INTO colonies (id, title, objective, status, owner_pid, owner_instance, created_at, updated_at, last_monitor_nudge_seq, monitor_nudge_count)
           VALUES ('sw_legacy', 'Legacy', 'Old active colony', 'running', ?, 'legacy-instance', ?, ?, 0, 0)`,
        )
        .run(process.pid, now, now);
    } finally {
      sqlite.close();
    }

    const migratedSqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(migratedSqlite, dir);
    try {
      const legacy = db.getColony("sw_legacy");
      expect(legacy?.init_state).toBe("ready");
      expect(db.markColonyInitializationReady("sw_legacy", "missing")).toBe(false);
      db.setColonyStatus("sw_legacy", "interrupted");
      const fresh = db.createColonyWithCoordinator({
        title: "Fresh",
        objective: "New colony",
        coordinatorSessionId: "sess_fresh",
        workspaceDir: dir,
      });
      expect(fresh.colony.init_state).toBe("pending");
      expect(fresh.colony.status).toBe("running");
      expect(db.getColony(fresh.colony.id)?.init_state).toBe("pending");
      expect(db.markColonyInitializationReady(fresh.colony.id, fresh.coordinator.id)).toBe(true);
      expect(db.getColony(fresh.colony.id)?.init_state).toBe("ready");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Round 6 MEDIUM: injected SQLITE_BUSY on readiness lookup fails closed with zero posts/prompts/events", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r6-med-busy-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === "sess_reenter") {
        return { id: "sess_reenter", model: { providerID: "anthropic", id: "claude-sonnet-4-6" } };
      }
      return origGet(arg);
    };

    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };

    const origReadyLookup = (ColonyBoardDB.prototype as any).getActiveMemberReadinessBySession;
    const origActiveLookup = ColonyBoardDB.prototype.getActiveMemberBySession;
    let injectBusyOn: "active" | "readiness" | null = null;
    const makeBusy = () => {
      const err = new Error("SQLITE_BUSY: injected readiness lookup failure") as Error & { code?: string };
      err.code = "SQLITE_BUSY";
      return err;
    };
    (ColonyBoardDB.prototype as any).getActiveMemberReadinessBySession = function (sessionId: string) {
      if (injectBusyOn === "readiness") {
        injectBusyOn = null;
        throw makeBusy();
      }
      return origReadyLookup ? origReadyLookup.call(this, sessionId) : undefined;
    };
    ColonyBoardDB.prototype.getActiveMemberBySession = function (sessionId: string) {
      if (injectBusyOn === "active") {
        injectBusyOn = null;
        throw makeBusy();
      }
      return origActiveLookup.call(this, sessionId);
    };

    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;
      const postTool = tools.get("post_message")!;
      const readTool = tools.get("read_board")!;

      await colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Init task" });
      const snapBefore = await handlers.getColonySnapshot({ sessionId: "sess_reenter" });
      expect(snapBefore.colony?.status).toBe("running");
      const promptsBefore = prompts.length;
      const emittedBefore = emitted.length;
      const raw = await openSqliteDatabase(dbPath);
      let postsBefore = 0;
      try {
        postsBefore = Number((raw.prepare("SELECT COUNT(*) AS c FROM board_posts").get() as any).c ?? 0);
      } finally {
        raw.close();
      }

      injectBusyOn = "readiness";
      const postRes = JSON.parse((await postTool.execute({ text: "should not post" }, { sessionID: "sess_reenter" })).content);
      expect(postRes.ok).toBe(false);
      expect(String(postRes.error)).toContain("SQLITE_BUSY");

      injectBusyOn = "active";
      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "Work" }, { sessionID: "sess_reenter" })).content,
      );
      expect(addRes.ok).toBe(false);
      expect(String(addRes.error)).toContain("SQLITE_BUSY");

      injectBusyOn = "active";
      const readRes = JSON.parse((await readTool.execute({}, { sessionID: "sess_reenter" })).content);
      expect(readRes.ok).toBe(false);
      expect(String(readRes.error)).toContain("SQLITE_BUSY");

      await new Promise((r) => setTimeout(r, 30));
      expect(prompts.length).toBe(promptsBefore);
      const rawAfter = await openSqliteDatabase(dbPath);
      let postsAfter = 0;
      try {
        postsAfter = Number((rawAfter.prepare("SELECT COUNT(*) AS c FROM board_posts").get() as any).c ?? 0);
      } finally {
        rawAfter.close();
      }
      expect(postsAfter).toBe(postsBefore);
      expect(emitted.slice(emittedBefore)).toHaveLength(0);
    } finally {
      injectBusyOn = null;
      (ColonyBoardDB.prototype as any).getActiveMemberReadinessBySession = origReadyLookup;
      ColonyBoardDB.prototype.getActiveMemberBySession = origActiveLookup;
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 7 HIGH: cross-instance empty-exit cleanup cannot strip replacement coordinator permissions", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r7-high-exit-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const a = createHarness(repoDir, dbPath);
    const b = createHarness(repoDir, dbPath);
    for (const h of [a, b]) (h.ctx as any).options.stallTimeoutMs = 5 * 60_000;
    (b.ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    // Live leases are never stolen: A's cleanup times out while its host call
    // hangs, releases the lease, then its late settlement reconciles to B.
    (a.ctx as any).options.sessionLifecycleTimeoutMs = 200;
    const sessionId = "sess_reenter";
    const shared: {
      model: { providerID: string; id: string };
      permissions: unknown[] | null;
      updates: Array<{ who: string; permissions: unknown[] }>;
    } = {
      model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
      permissions: null,
      updates: [],
    };
    for (const h of [a, b]) {
      h.ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...shared.model } });
      h.ctx.session.switchModel = async (input: any) => {
        if (input?.sessionID === sessionId) shared.model = { ...input.model };
      };
    }
    let releaseAClear!: () => void;
    const aClearGate = new Promise<void>((resolve) => {
      releaseAClear = resolve;
    });
    let signalAClearEntered!: () => void;
    const aClearEntered = new Promise<void>((resolve) => {
      signalAClearEntered = resolve;
    });
    let aClearGated = false;
    let bInstalled: any = null;
    a.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        arg?.sessionID === sessionId &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length === 0 &&
        !aClearGated
      ) {
        aClearGated = true;
        signalAClearEntered();
        await aClearGate;
      }
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      (shared as any).permissions = arg?.permissions ?? [];
      shared.updates.push({ who: "A", permissions: (shared as any).permissions });
    };
    b.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        (shared as any).permissions = arg.permissions;
        bInstalled = arg.permissions;
        shared.updates.push({ who: "B", permissions: arg.permissions });
      }
    };
    const cleanupB = (await colonyRuntimePlugin.setup(b.ctx)) as () => Promise<void>;
    const instances = (globalThis as any)[Symbol.for("opencode-colony.instances")] as
      | Map<string, unknown>
      | undefined;
    instances?.delete(resolve(dbPath));
    const cleanupA = (await colonyRuntimePlugin.setup(a.ctx)) as () => Promise<void>;
    let exitPromise: Promise<any> | undefined;
    let startB: Promise<any> | undefined;
    try {
      const handlersA = (a.ctx as any)._rpcHandlers;
      const colonyCmdB = ((b.ctx as any)._cmds as Map<string, any>).get("colony")!;
      exitPromise = handlersA.completeColony({
        colonyId: "",
        exitSession: true,
        callerSessionId: sessionId,
        sessionId,
        summary: "Exited Colony mode",
      });
      await aClearEntered;
      startB = colonyCmdB.execute({ sessionID: sessionId, prompt: "B task" });
      await startB;
      const bReadyPerms = bInstalled;
      expect(Array.isArray(bReadyPerms)).toBe(true);
      releaseAClear();
      const exitRes = await exitPromise;
      expect(exitRes.ok).toBe(false);
      expect(String(exitRes.error)).toContain("timed out");
      // A's late settlement (it applied [] after timeout) triggers
      // compensation back to B's desired state and clears dirty.
      await waitUntil(async () => {
        const dirty = await withRawDb(dbPath, join(root, "data"), async (raw) =>
          Number(
            (raw.prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?").get(sessionId) as any)
              ?.host_state_dirty ?? 1,
          ),
        );
        return JSON.stringify(shared.permissions) === JSON.stringify(bReadyPerms) && dirty === 0;
      }, 3000);

      // Final host state must equal B's ready coordinator state: permission
      // CONTENTS, model, durable dirty flag and effective dispatch readiness.
      expect(Array.isArray((shared as any).permissions)).toBe(true);
      expect(shared.permissions).toEqual(bReadyPerms as any);
      expect(shared.model).toEqual({ providerID: "openai", id: "gpt-5.4" });
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const row = raw.prepare("SELECT id, status, init_state FROM colonies WHERE status = 'running'").get() as any;
        expect(row).toBeDefined();
        expect(row.status).toBe("running");
        expect(row.init_state).toBe("ready");
        const life = raw
          .prepare("SELECT host_state_dirty, desired_colony_id, desired_permissions_json, desired_model_json FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(0);
        expect(life.desired_colony_id).toBe(row.id);
        expect(JSON.parse(life.desired_permissions_json)).toEqual(bReadyPerms as any);
        expect(JSON.parse(life.desired_model_json)).toEqual({ providerID: "openai", id: "gpt-5.4" });
        const readiness = inspector.getColonyDispatchReadiness(row.id);
        expect(readiness.ready).toBe(true);
        expect(readiness.hostStateDirty).toBe(false);
      });
    } finally {
      releaseAClear?.();
      await exitPromise?.catch(() => {});
      await startB?.catch(() => {});
      await cleanupA();
      await cleanupB();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 7 HIGH: cross-instance terminal-exit cleanup cannot strip replacement coordinator permissions", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r7-high-terminal-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const a = createHarness(repoDir, dbPath);
    const b = createHarness(repoDir, dbPath);
    for (const h of [a, b]) {
      (h.ctx as any).options.stallTimeoutMs = 5 * 60_000;
      (h.ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    }
    (a.ctx as any).options.sessionLifecycleTimeoutMs = 200;
    const sessionId = "sess_reenter";
    const shared: {
      model: { providerID: string; id: string };
      permissions: unknown[] | null;
    } = {
      model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
      permissions: null,
    };
    for (const h of [a, b]) {
      h.ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...shared.model } });
      h.ctx.session.switchModel = async (input: any) => {
        if (input?.sessionID === sessionId) shared.model = { ...input.model };
      };
    }
    (a.ctx as any).options.sessionLifecycleTimeoutMs = 200;
    let gateNextClear = false;
    let releaseAClear!: () => void;
    const aClearGate = new Promise<void>((resolve) => {
      releaseAClear = resolve;
    });
    let signalAClearEntered!: () => void;
    const aClearEntered = new Promise<void>((resolve) => {
      signalAClearEntered = resolve;
    });
    let aClearGated = false;
    let bInstalled: any = null;
    a.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        gateNextClear &&
        !aClearGated &&
        arg?.sessionID === sessionId &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length === 0
      ) {
        aClearGated = true;
        signalAClearEntered();
        await aClearGate;
      }
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      (shared as any).permissions = arg?.permissions ?? [];
    };
    b.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        (shared as any).permissions = arg.permissions;
        bInstalled = arg.permissions;
      }
    };
    const cleanupB = (await colonyRuntimePlugin.setup(b.ctx)) as () => Promise<void>;
    const instances = (globalThis as any)[Symbol.for("opencode-colony.instances")] as
      | Map<string, unknown>
      | undefined;
    instances?.delete(resolve(dbPath));
    const cleanupA = (await colonyRuntimePlugin.setup(a.ctx)) as () => Promise<void>;
    let exitPromise: Promise<any> | undefined;
    let startB: Promise<any> | undefined;
    try {
      const handlersA = (a.ctx as any)._rpcHandlers;
      const colonyCmdA = ((a.ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyCmdB = ((b.ctx as any)._cmds as Map<string, any>).get("colony")!;
      await colonyCmdA.execute({ sessionID: sessionId, prompt: "First task" });
      const snapA = await handlersA.getColonySnapshot({ sessionId });
      const colonyA = snapA.colony.id as string;
      const finished = await handlersA.completeColony({ colonyId: colonyA, callerSessionId: sessionId });
      expect(finished.ok).toBe(true);
      expect(shared.model.id).toBe("claude-sonnet-4-6");

      gateNextClear = true;
      exitPromise = handlersA.completeColony({
        colonyId: colonyA,
        exitSession: true,
        callerSessionId: sessionId,
        sessionId,
        summary: "Delayed exit for A",
      });
      await aClearEntered;
      startB = colonyCmdB.execute({ sessionID: sessionId, prompt: "B task" });
      await startB;
      const bReadyPerms = bInstalled;
      expect(Array.isArray(bReadyPerms)).toBe(true);
      releaseAClear();
      const exitRes = await exitPromise;
      expect(exitRes.ok).toBe(false);
      expect(String(exitRes.error)).toContain("timed out");
      await waitUntil(async () => {
        const dirty = await withRawDb(dbPath, join(root, "data"), async (raw) =>
          Number(
            (raw.prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?").get(sessionId) as any)
              ?.host_state_dirty ?? 1,
          ),
        );
        return JSON.stringify(shared.permissions) === JSON.stringify(bReadyPerms) && dirty === 0;
      }, 3000);

      expect(Array.isArray((shared as any).permissions)).toBe(true);
      expect(shared.permissions).toEqual(bReadyPerms as any);
      expect(shared.model).toEqual({ providerID: "openai", id: "gpt-5.4" });
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const row = raw.prepare("SELECT id, status, init_state FROM colonies WHERE status = 'running'").get() as any;
        expect(row?.status).toBe("running");
        expect(row?.init_state).toBe("ready");
        const life = raw
          .prepare("SELECT host_state_dirty, desired_colony_id, desired_permissions_json, desired_model_json FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(0);
        expect(life.desired_colony_id).toBe(row.id);
        expect(JSON.parse(life.desired_permissions_json)).toEqual(bReadyPerms as any);
        expect(JSON.parse(life.desired_model_json)).toEqual({ providerID: "openai", id: "gpt-5.4" });
        expect(inspector.getColonyDispatchReadiness(row.id).ready).toBe(true);
      });
    } finally {
      releaseAClear?.();
      await exitPromise?.catch(() => {});
      await startB?.catch(() => {});
      await cleanupA();
      await cleanupB();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 7 HIGH: cross-instance tool-completion cleanup cannot strip replacement coordinator permissions or model", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r7-high-tool-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const a = createHarness(repoDir, dbPath);
    const b = createHarness(repoDir, dbPath);
    for (const h of [a, b]) {
      (h.ctx as any).options.stallTimeoutMs = 5 * 60_000;
      (h.ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    }
    (a.ctx as any).options.sessionLifecycleTimeoutMs = 200;
    const sessionId = "sess_reenter";
    const shared: {
      model: { providerID: string; id: string };
      permissions: unknown[] | null;
    } = {
      model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
      permissions: null,
    };
    for (const h of [a, b]) {
      h.ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...shared.model } });
      h.ctx.session.switchModel = async (input: any) => {
        if (input?.sessionID === sessionId) shared.model = { ...input.model };
      };
    }
    let releaseAClear!: () => void;
    const aClearGate = new Promise<void>((resolve) => {
      releaseAClear = resolve;
    });
    let signalAClearEntered!: () => void;
    const aClearEntered = new Promise<void>((resolve) => {
      signalAClearEntered = resolve;
    });
    let aClearGated = false;
    let bInstalled: any = null;
    a.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        !aClearGated &&
        arg?.sessionID === sessionId &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length === 0
      ) {
        aClearGated = true;
        signalAClearEntered();
        await aClearGate;
      }
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      (shared as any).permissions = arg?.permissions ?? [];
    };
    b.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        (shared as any).permissions = arg.permissions;
        bInstalled = arg.permissions;
      }
    };
    const cleanupB = (await colonyRuntimePlugin.setup(b.ctx)) as () => Promise<void>;
    const instances = (globalThis as any)[Symbol.for("opencode-colony.instances")] as
      | Map<string, unknown>
      | undefined;
    instances?.delete(resolve(dbPath));
    const cleanupA = (await colonyRuntimePlugin.setup(a.ctx)) as () => Promise<void>;
    let completePromise: Promise<any> | undefined;
    let startB: Promise<any> | undefined;
    try {
      const handlersA = (a.ctx as any)._rpcHandlers;
      const colonyCmdA = ((a.ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyCmdB = ((b.ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyToolA = a.tools.get("colony")!;
      await colonyCmdA.execute({ sessionID: sessionId, prompt: "First task" });
      const snapA = await handlersA.getColonySnapshot({ sessionId });
      const colonyA = snapA.colony.id as string;
      expect(shared.model.id).toBe("gpt-5.4");

      completePromise = colonyToolA.execute({ action: "complete" }, { sessionID: sessionId });
      await aClearEntered;
      startB = colonyCmdB.execute({ sessionID: sessionId, prompt: "B task" });
      await startB;
      const bReadyPerms = bInstalled;
      expect(Array.isArray(bReadyPerms)).toBe(true);
      releaseAClear();
      const toolRes = JSON.parse((await completePromise).content);
      expect(toolRes.ok).toBe(false);
      expect(String(toolRes.error)).toContain("timed out");
      await waitUntil(async () => {
        const dirty = await withRawDb(dbPath, join(root, "data"), async (raw) =>
          Number(
            (raw.prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?").get(sessionId) as any)
              ?.host_state_dirty ?? 1,
          ),
        );
        return JSON.stringify(shared.permissions) === JSON.stringify(bReadyPerms) && dirty === 0;
      }, 3000);

      expect(Array.isArray((shared as any).permissions)).toBe(true);
      expect(shared.permissions).toEqual(bReadyPerms as any);
      expect(shared.model).toEqual({ providerID: "openai", id: "gpt-5.4" });
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const row = raw.prepare("SELECT id, status, init_state FROM colonies WHERE status = 'running'").get() as any;
        expect(row?.status).toBe("running");
        expect(row?.init_state).toBe("ready");
        const life = raw
          .prepare("SELECT host_state_dirty, desired_colony_id, desired_permissions_json, desired_model_json FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(0);
        expect(life.desired_colony_id).toBe(row.id);
        expect(JSON.parse(life.desired_permissions_json)).toEqual(bReadyPerms as any);
        expect(JSON.parse(life.desired_model_json)).toEqual({ providerID: "openai", id: "gpt-5.4" });
        expect(inspector.getColonyDispatchReadiness(row.id).ready).toBe(true);
      });
    } finally {
      releaseAClear?.();
      await completePromise?.catch(() => {});
      await startB?.catch(() => {});
      await cleanupA();
      await cleanupB();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 7 HIGH: cross-instance RPC completion cleanup cannot strip replacement coordinator permissions or model", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r7-high-complete-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const a = createHarness(repoDir, dbPath);
    const b = createHarness(repoDir, dbPath);
    for (const h of [a, b]) {
      (h.ctx as any).options.stallTimeoutMs = 5 * 60_000;
      (h.ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    }
    (a.ctx as any).options.sessionLifecycleTimeoutMs = 200;
    const sessionId = "sess_reenter";
    const shared: {
      model: { providerID: string; id: string };
      permissions: unknown[] | null;
    } = {
      model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
      permissions: null,
    };
    for (const h of [a, b]) {
      h.ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...shared.model } });
      h.ctx.session.switchModel = async (input: any) => {
        if (input?.sessionID === sessionId) shared.model = { ...input.model };
      };
    }
    let releaseAClear!: () => void;
    const aClearGate = new Promise<void>((resolve) => {
      releaseAClear = resolve;
    });
    let signalAClearEntered!: () => void;
    const aClearEntered = new Promise<void>((resolve) => {
      signalAClearEntered = resolve;
    });
    let aClearGated = false;
    let bInstalled: unknown[] | null = null;
    a.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        !aClearGated &&
        arg?.sessionID === sessionId &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length === 0
      ) {
        aClearGated = true;
        signalAClearEntered();
        await aClearGate;
      }
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      (shared as any).permissions = arg?.permissions ?? [];
    };
    b.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        (shared as any).permissions = arg.permissions;
        bInstalled = arg.permissions;
      }
    };
    const cleanupB = (await colonyRuntimePlugin.setup(b.ctx)) as () => Promise<void>;
    const instances = (globalThis as any)[Symbol.for("opencode-colony.instances")] as
      | Map<string, unknown>
      | undefined;
    instances?.delete(resolve(dbPath));
    const cleanupA = (await colonyRuntimePlugin.setup(a.ctx)) as () => Promise<void>;
    let completePromise: Promise<any> | undefined;
    let startB: Promise<any> | undefined;
    try {
      const handlersA = (a.ctx as any)._rpcHandlers;
      const colonyCmdA = ((a.ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyCmdB = ((b.ctx as any)._cmds as Map<string, any>).get("colony")!;
      await colonyCmdA.execute({ sessionID: sessionId, prompt: "First task" });
      const snapA = await handlersA.getColonySnapshot({ sessionId });
      const colonyA = snapA.colony.id as string;
      expect(shared.model.id).toBe("gpt-5.4");

      completePromise = handlersA.completeColony({ colonyId: colonyA, callerSessionId: sessionId });
      await aClearEntered;
      startB = colonyCmdB.execute({ sessionID: sessionId, prompt: "B task" });
      await startB;
      const bReadyPerms = bInstalled;
      expect(Array.isArray(bReadyPerms)).toBe(true);
      releaseAClear();
      const completeRes = await completePromise;
      expect(completeRes.ok).toBe(false);
      expect(String(completeRes.error)).toContain("timed out");
      expect(completeRes.status).toBe("completed");
      await waitUntil(async () => {
        const dirty = await withRawDb(dbPath, join(root, "data"), async (raw) =>
          Number(
            (raw.prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?").get(sessionId) as any)
              ?.host_state_dirty ?? 1,
          ),
        );
        return JSON.stringify(shared.permissions) === JSON.stringify(bReadyPerms) && dirty === 0;
      }, 3000);

      expect(Array.isArray((shared as any).permissions)).toBe(true);
      expect(shared.permissions).toEqual(bReadyPerms as any);
      expect(shared.model).toEqual({ providerID: "openai", id: "gpt-5.4" });
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const row = raw.prepare("SELECT id, status, init_state FROM colonies WHERE status = 'running'").get() as any;
        expect(row?.status).toBe("running");
        expect(row?.init_state).toBe("ready");
        const life = raw
          .prepare("SELECT host_state_dirty, desired_colony_id, desired_permissions_json, desired_model_json FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(0);
        expect(life.desired_colony_id).toBe(row.id);
        expect(JSON.parse(life.desired_permissions_json)).toEqual(bReadyPerms as any);
        expect(JSON.parse(life.desired_model_json)).toEqual({ providerID: "openai", id: "gpt-5.4" });
        expect(inspector.getColonyDispatchReadiness(row.id).ready).toBe(true);
      });
    } finally {
      releaseAClear?.();
      await completePromise?.catch(() => {});
      await startB?.catch(() => {});
      await cleanupA();
      await cleanupB();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 7 MEDIUM: /colony SQLITE_BUSY init failure does not reclaim an eligible idle colony or dispatch", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r7-busy-reclaim-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 30;
    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };
    const synthesized: string[] = [];
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    const origSynthetic = ctx.session.synthetic;
    ctx.session.synthetic = async (arg: any) => {
      synthesized.push(String(arg?.text ?? ""));
      return origSynthetic ? await origSynthetic(arg) : undefined;
    };
    const origGetActiveMemberBySession = ColonyBoardDB.prototype.getActiveMemberBySession;
    let injectBusy = false;
    ColonyBoardDB.prototype.getActiveMemberBySession = function (sessionId: string) {
      if (injectBusy && sessionId === "sess_new") {
        injectBusy = false;
        const err = new Error("SQLITE_BUSY: injected /colony init lookup failure") as Error & { code?: string };
        err.code = "SQLITE_BUSY";
        throw err;
      }
      return origGetActiveMemberBySession.call(this, sessionId);
    };
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      await colonyCmd.execute({ sessionID: "sess_old", prompt: "Old task" });
      const oldSnap = await handlers.getColonySnapshot({ sessionId: "sess_old" });
      const oldId = oldSnap.colony.id as string;
      expect(oldSnap.colony.status).toBe("running");

      // Make the old colony eligible for orphan reclamation (idle past stallTimeoutMs).
      const raw = await openSqliteDatabase(dbPath);
      try {
        const oldTs = Date.now() - 10 * 60_000;
        raw.prepare("UPDATE colonies SET updated_at = ? WHERE id = ?").run(oldTs, oldId);
        raw.prepare("UPDATE members SET last_active_at = ? WHERE colony_id = ?").run(oldTs, oldId);
      } finally {
        raw.close();
      }
      const emittedBefore = emitted.length;
      const promptsBefore = prompts.filter((p: any) => p.sessionID === "sess_new").length;
      const rawBefore = await openSqliteDatabase(dbPath);
      let postsBefore = 0;
      let coloniesBefore = 0;
      try {
        postsBefore = Number((rawBefore.prepare("SELECT COUNT(*) AS c FROM board_posts").get() as any).c ?? 0);
        coloniesBefore = Number((rawBefore.prepare("SELECT COUNT(*) AS c FROM colonies").get() as any).c ?? 0);
      } finally {
        rawBefore.close();
      }

      injectBusy = true;
      await colonyCmd.execute({ sessionID: "sess_new", prompt: "New task" });

      expect(injectBusy).toBe(false);
      expect(synthesized.some((t) => t.includes("SQLITE_BUSY"))).toBe(true);
      expect(prompts.filter((p: any) => p.sessionID === "sess_new").length).toBe(promptsBefore);
      expect(
        emitted
          .slice(emittedBefore)
          .some((e) => e.evName === "changed" && e.payload?.reason === "colony_interrupted"),
      ).toBe(false);
      const rawAfter = await openSqliteDatabase(dbPath);
      try {
        const oldRow = rawAfter.prepare("SELECT status, init_state FROM colonies WHERE id = ?").get(oldId) as any;
        expect(oldRow.status).toBe("running");
        expect(oldRow.init_state).toBe("ready");
        expect(Number((rawAfter.prepare("SELECT COUNT(*) AS c FROM colonies").get() as any).c)).toBe(coloniesBefore);
        expect(Number((rawAfter.prepare("SELECT COUNT(*) AS c FROM board_posts").get() as any).c)).toBe(postsBefore);
      } finally {
        rawAfter.close();
      }
      const snapAfter = await handlers.getColonySnapshot({ sessionId: "sess_new" });
      expect(snapAfter.colony).toBeNull();
    } finally {
      ColonyBoardDB.prototype.getActiveMemberBySession = origGetActiveMemberBySession;
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 7 MEDIUM: /colony orphan reclaim still runs for a typed workspace conflict", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r7-ws-conflict-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 30;
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      await colonyCmd.execute({ sessionID: "sess_old", prompt: "Old task" });
      const oldSnap = await handlers.getColonySnapshot({ sessionId: "sess_old" });
      const oldId = oldSnap.colony.id as string;
      const raw = await openSqliteDatabase(dbPath);
      try {
        const oldTs = Date.now() - 10 * 60_000;
        raw.prepare("UPDATE colonies SET updated_at = ? WHERE id = ?").run(oldTs, oldId);
        raw.prepare("UPDATE members SET last_active_at = ? WHERE colony_id = ?").run(oldTs, oldId);
      } finally {
        raw.close();
      }
      await colonyCmd.execute({ sessionID: "sess_new", prompt: "New task" });
      const rawAfter = await openSqliteDatabase(dbPath);
      try {
        const oldRow = rawAfter.prepare("SELECT status FROM colonies WHERE id = ?").get(oldId) as any;
        expect(oldRow.status).toBe("interrupted");
        const fresh = rawAfter.prepare("SELECT id, status, init_state FROM colonies WHERE status = 'running'").get() as any;
        expect(fresh).toBeDefined();
        expect(fresh.id).not.toBe(oldId);
        expect(fresh.init_state).toBe("ready");
      } finally {
        rawAfter.close();
      }
      expect(prompts.filter((p: any) => p.sessionID === "sess_new").length).toBe(1);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 7 MEDIUM: colony_wait aborted while waiting for coordinator init settles promptly without parking", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r7-wait-abort-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    let signalEntered!: () => void;
    const updateEntered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    let updateGated = false;
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        !updateGated &&
        arg?.sessionID === "sess_reenter" &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        updateGated = true;
        signalEntered();
        await updateGate;
        if (opts?.signal?.aborted) throw new Error("late update aborted");
      }
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const emitted: Array<{ evName: string; payload: any }> = [];
    const origRegister = ctx.rpc.register;
    ctx.rpc.register = async (def: any, handlersArg: any) => {
      const reg = await origRegister(def, handlersArg);
      const origEmit = reg.events.emit;
      reg.events.emit = (evName: string, payload: unknown) => {
        emitted.push({ evName, payload });
        return origEmit(evName, payload);
      };
      return reg;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let startPromise: Promise<unknown> | undefined;
    let waitPromise: Promise<any> | undefined;
    try {
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const waitTool = tools.get("colony_wait")!;
      startPromise = colonyCmd.execute({ sessionID: "sess_reenter", prompt: "Init task" });
      await updateEntered;

      const controller = new AbortController();
      waitPromise = waitTool.execute({}, { sessionID: "sess_reenter", signal: controller.signal });
      await new Promise((r) => setTimeout(r, 15));
      controller.abort();
      // Honest cancellation assertion: the aborted wait must settle promptly
      // WHILE coordinator init is still blocked on the gated permission update.
      const initWhileBlocked = await settleWithin(startPromise!, 30);
      expect(initWhileBlocked.settled).toBe(false);
      const outcome = await settleWithin(waitPromise!, 300);
      expect(outcome.settled).toBe(true);
      if (outcome.settled) {
        expect(outcome.error).toBeUndefined();
        const res = JSON.parse(outcome.value.content);
        expect(res.aborted).toBe(true);
        expect(res.woken).toBe(false);
        expect(res.posts).toEqual([]);
      }
      // Now release init and verify it completes with one prompt.
      releaseUpdate();
      await startPromise;
      expect(prompts.filter((p: any) => p.sessionID === "sess_reenter" && p.text.includes("Init task"))).toHaveLength(1);
      // No member_state wait transition from an aborted wait.
      const raw = await openSqliteDatabase(dbPath);
      try {
        const member = raw
          .prepare("SELECT state, wait_since FROM members WHERE session_id = ? AND role = 'coordinator'")
          .get("sess_reenter") as any;
        expect(member.state).toBe("working");
        expect(Number(member.wait_since)).toBe(0);
      } finally {
        raw.close();
      }
    } finally {
      releaseUpdate?.();
      await startPromise?.catch(() => {});
      await waitPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 7 MEDIUM: rollback refuses a ready colony and leaves it ready and untouched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r7-rollback-ready-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    try {
      const created = db.createColonyWithCoordinator({
        title: "Ready colony",
        objective: "Already initialized",
        coordinatorSessionId: "sess_ready",
        workspaceDir: dir,
      });
      expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
      const worker = db.insertMember({
        colonyId: created.colony.id,
        name: "w1",
        sessionId: "sess_ready_w1",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "Work",
        state: "working",
      });
      // Original identity rollback on a ready colony must be refused.
      expect(db.rollbackIncompleteColonyInitialization(created.colony.id, created.coordinator.id)).toBe(false);
      const row = db.getColony(created.colony.id)!;
      expect(row.status).toBe("running");
      expect(row.init_state).toBe("ready");
      expect(db.getMemberById(created.coordinator.id)?.state).toBe("working");
      expect(db.getMemberById(worker.id)?.state).toBe("working");
      // markColonyInitializationFailed must never overwrite ready either.
      expect(db.markColonyInitializationFailed(created.colony.id, created.coordinator.id, "late failure")).toBe(false);
      expect(db.getColony(created.colony.id)?.init_state).toBe("ready");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Round 7 MEDIUM: unknown init_state fails closed everywhere readiness is computed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r7-unknown-init-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    try {
      const created = db.createColonyWithCoordinator({
        title: "Unknown state",
        objective: "Tampered",
        coordinatorSessionId: "sess_unknown",
        workspaceDir: dir,
      });
      expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
      expect(isColonyReady(db.getColony(created.colony.id))).toBe(true);
      sqlite.prepare("UPDATE colonies SET init_state = 'invalid' WHERE id = ?").run(created.colony.id);
      expect(isColonyReady(db.getColony(created.colony.id))).toBe(false);
      const active = db.getActiveMemberReadinessBySession("sess_unknown");
      expect(active).toBeDefined();
      expect(active?.initState).not.toBe("ready");
      // Missing/empty state also fails closed.
      sqlite.prepare("UPDATE colonies SET init_state = '' WHERE id = ?").run(created.colony.id);
      expect(isColonyReady(db.getColony(created.colony.id))).toBe(false);
      expect(db.getActiveMemberReadinessBySession("sess_unknown")?.initState).not.toBe("ready");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Round 7 MEDIUM: migration propagates unexpected ALTER failures and verifies readiness columns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r7-migration-"));
    const dbPath = join(dir, "board.db");
    const makeLegacy = async () => {
      const sqlite = await openSqliteDatabase(dbPath);
      sqlite.exec(`
        CREATE TABLE colonies (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          objective TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'running',
          owner_pid INTEGER,
          owner_instance TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_monitor_nudge_seq INTEGER NOT NULL DEFAULT 0,
          monitor_nudge_count INTEGER NOT NULL DEFAULT 0
        );
      `);
      return sqlite;
    };

    // Unexpected ALTER failure (not duplicate-column) must propagate.
    const legacy1 = await makeLegacy();
    try {
      const failing: any = {
        exec: (sql: string) => {
          if (/ALTER TABLE colonies ADD COLUMN init_state/i.test(sql)) {
            throw new Error("SQLITE_IOERR: injected migration failure");
          }
          return legacy1.exec(sql);
        },
        prepare: (sql: string) => legacy1.prepare(sql),
        close: () => legacy1.close(),
      };
      expect(() => initializeColonySchema(failing)).toThrow(/SQLITE_IOERR|injected migration failure/);
    } finally {
      legacy1.close();
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
    }

    // A silently ineffective ALTER is caught by post-migration column verification.
    const legacy2 = await makeLegacy();
    try {
      const silent: any = {
        exec: (sql: string) => {
          if (/ALTER TABLE colonies ADD COLUMN init_error/i.test(sql)) return;
          return legacy2.exec(sql);
        },
        prepare: (sql: string) => legacy2.prepare(sql),
        close: () => legacy2.close(),
      };
      expect(() => initializeColonySchema(silent)).toThrow(/init_error/);
    } finally {
      legacy2.close();
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
    }

    // Benign duplicate-column migrations remain idempotent.
    const sqlite = await openSqliteDatabase(dbPath);
    try {
      initializeColonySchema(sqlite);
      expect(() => initializeColonySchema(sqlite)).not.toThrow();
      const cols = (sqlite.prepare("PRAGMA table_info(colonies)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).toContain("init_state");
      expect(cols).toContain("init_error");
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Round 8 HIGH 1: timed-out stale A exit applies late -> dirty+reconcile to successor B", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r8-h1-reject-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const a = createHarness(repoDir, dbPath);
    const b = createHarness(repoDir, dbPath);
    for (const h of [a, b]) (h.ctx as any).options.stallTimeoutMs = 5 * 60_000;
    (b.ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    (a.ctx as any).options.sessionLifecycleTimeoutMs = 300;
    const sessionId = "sess_reenter";
    const shared: {
      model: { providerID: string; id: string };
      permissions: unknown[] | null;
      updates: Array<{ who: string; permissions: unknown[] | null }>;
    } = { model: { providerID: "anthropic", id: "claude-sonnet-4-6" }, permissions: null, updates: [] };
    for (const h of [a, b]) {
      h.ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...shared.model } });
      h.ctx.session.switchModel = async (input: any) => {
        if (input?.sessionID === sessionId) shared.model = { ...input.model };
      };
    }
    let releaseAApply!: () => void;
    const aApplyGate = new Promise<void>((resolve) => {
      releaseAApply = resolve;
    });
    let signalAEntered!: () => void;
    const aEntered = new Promise<void>((resolve) => {
      signalAEntered = resolve;
    });
    let aGated = false;
    a.ctx.session.update = async (arg: any) => {
      if (arg?.sessionID !== sessionId || !Array.isArray(arg.permissions)) return;
      if (arg.permissions.length === 0 && !aGated) {
        aGated = true;
        signalAEntered();
        await aApplyGate;
        // Host applies the clear, then the response is lost (call rejects)
        // LONG after A's lifecycle timeout.
        shared.permissions = [];
        shared.updates.push({ who: "A", permissions: [] });
        throw new Error("lost response after apply");
      }
      shared.permissions = arg.permissions;
      shared.updates.push({ who: "A-reconcile", permissions: arg.permissions });
    };
    let bInstalled: unknown[] | null = null;
    b.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        shared.permissions = arg.permissions;
        if (arg.permissions.length > 0) bInstalled = arg.permissions;
        shared.updates.push({ who: "B", permissions: arg.permissions });
      }
    };
    const cleanupB = (await colonyRuntimePlugin.setup(b.ctx)) as () => Promise<void>;
    const instances = (globalThis as any)[Symbol.for("opencode-colony.instances")] as
      | Map<string, unknown>
      | undefined;
    instances?.delete(resolve(dbPath));
    const cleanupA = (await colonyRuntimePlugin.setup(a.ctx)) as () => Promise<void>;
    let exitPromise: Promise<any> | undefined;
    let startB: Promise<any> | undefined;
    try {
      const handlersA = (a.ctx as any)._rpcHandlers;
      const handlersB = (b.ctx as any)._rpcHandlers;
      const colonyCmdB = ((b.ctx as any)._cmds as Map<string, any>).get("colony")!;
      exitPromise = handlersA.completeColony({
        colonyId: "",
        exitSession: true,
        callerSessionId: sessionId,
        sessionId,
        summary: "Exited Colony mode",
      });
      await aEntered;
      // A times out (dirty marked immediately); its lease is released, then B
      // (waiting for the live holder) initializes to ready.
      startB = colonyCmdB.execute({ sessionID: sessionId, prompt: "B task" });
      await startB;
      const exitRes = await exitPromise;
      expect(exitRes.ok).toBe(false);
      expect(String(exitRes.error)).toContain("timed out");
      const bSnap = await handlersB.getColonySnapshot({ sessionId });
      const colonyB = bSnap.colony.id as string;
      const bReadyPerms: unknown[] = bInstalled ?? [];
      expect(bReadyPerms.length).toBeGreaterThan(0);
      expect(shared.permissions).toEqual(bReadyPerms);
      expect(shared.model).toEqual({ providerID: "openai", id: "gpt-5.4" });

      // A's late rejected settlement (which applied [] after timeout) must
      // mark dirty and reconcile back to B's desired state, never corrupt B.
      releaseAApply();
      await waitUntil(async () => {
        const life = await withRawDb(dbPath, join(root, "data"), async (raw) => {
          const row = raw
            .prepare("SELECT host_state_dirty, desired_colony_id FROM session_lifecycle WHERE session_id = ?")
            .get(sessionId) as any;
          return { dirty: Number(row?.host_state_dirty ?? 1), colony: row?.desired_colony_id };
        });
        return (
          life.dirty === 0 &&
          life.colony === colonyB &&
          JSON.stringify(shared.permissions) === JSON.stringify(bReadyPerms) &&
          JSON.stringify(shared.model) === JSON.stringify({ providerID: "openai", id: "gpt-5.4" })
        );
      }, 3000);
      expect(shared.updates.some((u) => u.who === "A")).toBe(true);
      expect(shared.permissions).toEqual(bReadyPerms);
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const life = raw
          .prepare(
            "SELECT host_state_dirty, desired_colony_id, desired_permissions_json, desired_model_json FROM session_lifecycle WHERE session_id = ?",
          )
          .get(sessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(0);
        expect(life.desired_colony_id).toBe(colonyB);
        expect(JSON.parse(life.desired_permissions_json)).toEqual(bReadyPerms);
        expect(JSON.parse(life.desired_model_json)).toEqual({ providerID: "openai", id: "gpt-5.4" });
        const readiness = inspector.getColonyDispatchReadiness(colonyB);
        expect(readiness.ready).toBe(true);
        expect(readiness.rawInitState).toBe("ready");
      });
      expect(b.prompts.filter((p: any) => p.sessionID === sessionId && p.text.includes("User request:"))).toHaveLength(1);
    } finally {
      releaseAApply?.();
      await exitPromise?.catch(() => {});
      await startB?.catch(() => {});
      await cleanupA();
      await cleanupB();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 8 HIGH 2: timed-out reconcile late settlement is fenced and reconciles to successor B desired", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r8-h2-reconcile-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    const sessionId = "sess_reconcile";
    const P1 = [{ permission: "bash", pattern: "*", action: "deny" }];
    const P2 = [{ permission: "edit", pattern: "*", action: "allow" }];
    const M1 = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const M2 = { providerID: "openai", id: "gpt-5.4" };
    const shared: { permissions: unknown[] | null; model: any; updates: unknown[][] } = {
      permissions: null,
      model: { ...M1 },
      updates: [],
    };
    try {
      const created = db.createColonyWithCoordinator({
        title: "Eligible",
        objective: "Reconcile target",
        coordinatorSessionId: sessionId,
        workspaceDir: dir,
        model: M2,
      });
      expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);

      let releaseStale!: () => void;
      const staleGate = new Promise<void>((resolve) => {
        releaseStale = resolve;
      });
      let signalStaleEntered!: () => void;
      const staleEntered = new Promise<void>((resolve) => {
        signalStaleEntered = resolve;
      });
      let staleGated = false;
      const a = createSessionLifecycleCoordinator(200, {
        db,
        instanceId: "inst-a",
        host: {
          updatePermissions: async (_sessionId, permissions) => {
            if (!staleGated) {
              staleGated = true;
              signalStaleEntered();
              await staleGate;
            }
            shared.permissions = permissions;
            shared.updates.push(permissions);
          },
          switchModel: async (_sessionId, model) => {
            shared.model = { ...model };
          },
        },
      });
      await a.withSessionLifecycleLock(sessionId, async (lifecycle) => {
        expect(lifecycle.setDesired({ colonyId: created.colony.id, permissions: P1, model: M1 })).toBe(true);
      });

      const staleReconcile = a.reconcileSessionHostState(sessionId);
      await staleEntered;
      const staleTimeout = await settleWithin(staleReconcile, 2000);
      expect(staleTimeout.settled).toBe(true);
      if (staleTimeout.settled) expect(staleTimeout.error).toBeInstanceOf(Error);
      // Timed-out reconciliation leaves host state dirty/fail-closed.
      expect(Number(db.getSessionLifecycleState(sessionId)?.host_state_dirty)).toBe(1);

      // Successor B acquires the lease and installs its own desired state
      // while the stale reconcile host call is still pending.
      const b = createSessionLifecycleCoordinator(2_000, { db, instanceId: "inst-b" });
      await b.withSessionLifecycleLock(sessionId, async (lifecycle) => {
        expect(lifecycle.setDesired({ colonyId: created.colony.id, permissions: P2, model: M2 })).toBe(true);
        await lifecycle.mutate("session.switchModel", async () => {
          shared.model = { ...M2 };
        });
        await lifecycle.mutate("session.update", async () => {
          shared.permissions = P2;
          shared.updates.push(P2);
        });
      });
      expect(shared.permissions).toEqual(P2 as any);
      expect(shared.model).toEqual(M2 as any);
      expect(Number(db.getSessionLifecycleState(sessionId)?.host_state_dirty)).toBe(1);

      // Now the stale reconcile host call finally settles (applies P1).
      const updatesBeforeLate = shared.updates.length;
      releaseStale();
      await waitUntil(async () => {
        const state = db.getSessionLifecycleState(sessionId);
        const last = shared.updates[shared.updates.length - 1];
        return (
          !!state &&
          Number(state.host_state_dirty) === 0 &&
          JSON.stringify(shared.permissions) === JSON.stringify(P2) &&
          JSON.stringify(last) === JSON.stringify(P2) &&
          JSON.stringify(shared.model) === JSON.stringify(M2)
        );
      }, 3000);
      // The late stale write landed after B's install (P1 present), and the
      // fencing machinery compensated by re-applying B's desired P2 last.
      const lateUpdates = shared.updates.slice(updatesBeforeLate);
      expect(lateUpdates.some((u) => JSON.stringify(u) === JSON.stringify(P1))).toBe(true);
      expect(JSON.stringify(lateUpdates[lateUpdates.length - 1])).toBe(JSON.stringify(P2));
      const finalState = db.getSessionLifecycleState(sessionId)!;
      expect(Number(finalState.host_state_dirty)).toBe(0);
      expect(JSON.stringify(shared.permissions)).toBe(JSON.stringify(P2));
      expect(JSON.stringify(shared.model)).toBe(JSON.stringify(M2));
      const readiness = db.getColonyDispatchReadiness(created.colony.id);
      expect(readiness.ready).toBe(true);
      expect(readiness.hostStateDirty).toBe(false);
      await a.drainBackgroundWork();
      await b.drainBackgroundWork();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("Round 8 HIGH 3: dirty host state blocks every dispatch consumer; lazy reconcile recovery resumes dispatch", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r8-h3-dirty-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    (ctx as any).options.sessionLifecycleTimeoutMs = 400;
    (ctx as any).options.stallTimeoutMs = 30;
    (ctx as any).options.monitorIntervalMs = 10;
    const sessionId = "sess_reenter";
    let sharedModel: any = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    let sharedPermissions: unknown[] = [];
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === sessionId) return { id: sessionId, model: { ...sharedModel } };
      return origGet(arg);
    };
    ctx.session.switchModel = async (input: any) => {
      if (input?.sessionID === sessionId) sharedModel = { ...input.model };
    };
    let failHostUpdates = false;
    let hostUpdateAttempts = 0;
    ctx.session.update = async (arg: any) => {
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        hostUpdateAttempts++;
        if (failHostUpdates) throw new Error("injected host update failure");
        sharedPermissions = arg.permissions;
      }
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;
      const postTool = tools.get("post_message")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const snap = await handlers.getColonySnapshot({ sessionId });
      const colonyId = snap.colony.id as string;
      const desired = await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const life = raw
          .prepare("SELECT desired_permissions_json, desired_model_json, desired_colony_id FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        return {
          permissions: JSON.parse(life.desired_permissions_json) as unknown[],
          model: JSON.parse(life.desired_model_json),
          colonyId: life.desired_colony_id as string,
        };
      });
      expect(desired.colonyId).toBe(colonyId);
      expect(desired.permissions.length).toBeGreaterThan(0);
      expect(sharedPermissions).toEqual(desired.permissions as any);
      const countUserPrompts = () =>
        prompts.filter((p) => p.sessionID === sessionId && p.text.includes("User request:")).length;
      expect(countUserPrompts()).toBe(1);

      // Persisted dirty + stale host drift + failing host writes (reconcile
      // cannot succeed yet).
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        raw.prepare("UPDATE session_lifecycle SET host_state_dirty = 1 WHERE session_id = ?").run(sessionId);
        const oldTs = Date.now() - 10 * 60_000;
        raw.prepare("UPDATE colonies SET updated_at = ? WHERE id = ?").run(oldTs, colonyId);
        raw.prepare("UPDATE members SET last_active_at = ? WHERE colony_id = ?").run(oldTs, colonyId);
      });
      sharedPermissions = [];
      // Drift the host model away from desired too, proving reconciliation
      // restores both permissions and model by itself.
      sharedModel = { providerID: "openai", id: "gpt-5.4" };
      failHostUpdates = true;

      // 1) ensureCoordinator shortcut (colony title) fails closed.
      const titleRes = JSON.parse(
        (await colonyTool.execute({ action: "title", title: "Dirty" }, { sessionID: sessionId })).content,
      );
      expect(titleRes.ok).toBe(false);
      // 2) /colony fails closed.
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Dirty task" });
      expect(countUserPrompts()).toBe(1);
      // 3) Tool gate (post_message) fails closed with zero posts.
      const postRes = JSON.parse((await postTool.execute({ text: "blocked" }, { sessionID: sessionId })).content);
      expect(postRes.ok).toBe(false);

      // 4) Monitor idle: no nudge post and no wake prompt over several ticks.
      const postsBeforeMonitor = await withRawDb(dbPath, join(root, "data"), async (raw) =>
        Number((raw.prepare("SELECT COUNT(*) AS c FROM board_posts").get() as any).c),
      );
      await new Promise((r) => setTimeout(r, 140));
      const postsAfterMonitor = await withRawDb(dbPath, join(root, "data"), async (raw) =>
        Number((raw.prepare("SELECT COUNT(*) AS c FROM board_posts").get() as any).c),
      );
      expect(postsAfterMonitor).toBe(postsBeforeMonitor);

      // 5) Wake path: inject an unread handoff post + idle event; zero prompts.
      const promptsBeforeWake = prompts.length;
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const now = Date.now();
        const maxSeq = Number(
          (raw.prepare("SELECT COALESCE(MAX(colony_seq), 0) AS s FROM board_posts WHERE colony_id = ?").get(colonyId) as any).s,
        );
        raw
          .prepare(
            `INSERT INTO board_posts (colony_id, colony_seq, channel, author_name, mentions_json, channel_mentions_json, is_all, body, created_at)
             VALUES (?, ?, 'main', 'w1', '["coordinator"]', '[]', 0, '@coordinator [done] work complete', ?)`,
          )
          .run(colonyId, maxSeq + 1, now);
        raw
          .prepare("UPDATE members SET state = 'waiting', wait_since = 0 WHERE colony_id = ? AND role = 'coordinator'")
          .run(colonyId);
      });
      pushEvent({ type: "session.idle", data: { sessionID: sessionId } });
      await new Promise((r) => setTimeout(r, 100));
      expect(prompts.length).toBe(promptsBeforeWake);
      expect(countUserPrompts()).toBe(1);
      const dirtyStill = await withRawDb(dbPath, join(root, "data"), async (raw) => ({
        posts: Number((raw.prepare("SELECT COUNT(*) AS c FROM board_posts").get() as any).c),
        dirty: Number((raw.prepare("SELECT host_state_dirty AS d FROM session_lifecycle WHERE session_id = ?").get(sessionId) as any).d),
      }));
      expect(dirtyStill.posts).toBe(postsAfterMonitor + 1); // only our injected post
      expect(dirtyStill.dirty).toBe(1);
      expect(hostUpdateAttempts).toBeGreaterThan(0); // lazy reconcile was attempted

      // Recovery: host writes work again. NO manual host reset — the next
      // lifecycle/dispatch attempt itself must reconcile the drifted host
      // state to desired, clear dirty, and resume.
      failHostUpdates = false;
      expect(sharedPermissions).not.toEqual(desired.permissions as any);
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Recovered task" });
      expect(countUserPrompts()).toBe(2);
      expect(prompts.some((p) => p.sessionID === sessionId && p.text.includes("Recovered task"))).toBe(true);
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const life = raw.prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?").get(sessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(0);
        expect(inspector.getColonyDispatchReadiness(colonyId).ready).toBe(true);
      });
      expect(sharedPermissions).toEqual(desired.permissions as any);
      expect(sharedModel).toEqual(desired.model);
      const postAfter = JSON.parse((await postTool.execute({ text: "allowed again" }, { sessionID: sessionId })).content);
      expect(postAfter.ok).toBe(true);

      // Wake dispatch resumes after dirty was cleared.
      const promptsBeforeWakeResume = prompts.length;
      pushEvent({ type: "session.idle", data: { sessionID: sessionId } });
      try {
        await waitUntil(() => prompts.length > promptsBeforeWakeResume, 1500);
      } catch {
        // asserted below
      }
      expect(prompts.length).toBeGreaterThan(promptsBeforeWakeResume);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 8 HIGH 4: SQLITE_BUSY at post-settlement lease check settles the op, releases the lock, no unhandled rejection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r8-h4-busy-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    const sessionId = "sess_busy_settle";
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const origIsCurrent = ColonyBoardDB.prototype.isSessionLifecycleLeaseCurrent;
    let injectOnPostSettle = false;
    let hostCallFinished = false;
    ColonyBoardDB.prototype.isSessionLifecycleLeaseCurrent = function (
      this: ColonyBoardDB,
      sid: string,
      token: string,
      epoch: number,
    ) {
      if (injectOnPostSettle && hostCallFinished) {
        injectOnPostSettle = false;
        const err = new Error("SQLITE_BUSY: injected post-settlement lease check") as Error & { code?: string };
        err.code = "SQLITE_BUSY";
        throw err;
      }
      return origIsCurrent.call(this, sid, token, epoch);
    };
    try {
      const created = db.createColonyWithCoordinator({
        title: "Busy target",
        objective: "Settlement DB exception",
        coordinatorSessionId: sessionId,
        workspaceDir: dir,
      });
      expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
      const coord = createSessionLifecycleCoordinator(300, { db, instanceId: "inst-busy" });
      await coord.withSessionLifecycleLock(sessionId, async (lifecycle) => {
        expect(lifecycle.setDesired({ colonyId: created.colony.id, permissions: [], model: null })).toBe(true);
      });

      injectOnPostSettle = true;
      hostCallFinished = false;
      const op = coord.withSessionLifecycleLock(sessionId, (lifecycle) =>
        lifecycle.mutate("session.update", async () => {
          hostCallFinished = true;
          return "applied";
        }),
      );
      const outcome = await settleWithin(op, 1500);
      expect(outcome.settled).toBe(true);
      if (outcome.settled) expect(String(outcome.error)).toContain("SQLITE_BUSY");
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toHaveLength(0);

      // Lock was released: the next lifecycle operation proceeds normally.
      const next = await settleWithin(
        coord.withSessionLifecycleLock(sessionId, (lifecycle) =>
          lifecycle.mutate("session.update", async () => "next-ok"),
        ),
        1500,
      );
      expect(next.settled).toBe(true);
      if (next.settled) {
        expect(next.error).toBeUndefined();
        expect(next.value).toBe("next-ok");
      }
      expect(unhandled).toHaveLength(0);
      await coord.drainBackgroundWork();
    } finally {
      injectOnPostSettle = false;
      ColonyBoardDB.prototype.isSessionLifecycleLeaseCurrent = origIsCurrent;
      process.off("unhandledRejection", onUnhandled);
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("Round 8 MEDIUM 1: default-lease 950ms successor init interrupted by delayed zero-work exit; live lease/epoch untouched, B ready", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r8-m1-slow-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const a = createHarness(repoDir, dbPath);
    const b = createHarness(repoDir, dbPath);
    for (const h of [a, b]) (h.ctx as any).options.stallTimeoutMs = 5 * 60_000;
    (b.ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    const sessionId = "sess_reenter";
    const shared: { model: any; permissions: unknown[] | null } = {
      model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
      permissions: null,
    };
    let releaseBGet!: () => void;
    const bGetGate = new Promise<void>((resolve) => {
      releaseBGet = resolve;
    });
    let signalBGetStarted!: () => void;
    const bGetStarted = new Promise<void>((resolve) => {
      signalBGetStarted = resolve;
    });
    let bGetGated = false;
    let signalBUpdateStarted!: () => void;
    const bUpdateStarted = new Promise<void>((resolve) => {
      signalBUpdateStarted = resolve;
    });
    let slowUpdatePending = true;
    let bInstalled: unknown[] | null = null;
    for (const h of [a, b]) {
      h.ctx.session.switchModel = async (input: any) => {
        if (input?.sessionID === sessionId) shared.model = { ...input.model };
      };
    }
    b.ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === sessionId && !bGetGated) {
        bGetGated = true;
        signalBGetStarted();
        await bGetGate;
      }
      return { id: arg?.sessionID, model: { ...shared.model } };
    };
    a.ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...shared.model } });
    b.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        slowUpdatePending &&
        arg?.sessionID === sessionId &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        slowUpdatePending = false;
        signalBUpdateStarted();
        // Slow (950ms) legitimate permission install under default 300ms lease:
        // the lease heartbeat must keep this live holder untakeable.
        await new Promise((r) => setTimeout(r, 950));
      }
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        shared.permissions = arg.permissions;
        if (arg.permissions.length > 0) bInstalled = arg.permissions;
      }
    };
    let aHostUpdates = 0;
    a.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      aHostUpdates++;
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) shared.permissions = arg.permissions;
    };
    const cleanupB = (await colonyRuntimePlugin.setup(b.ctx)) as () => Promise<void>;
    const instances = (globalThis as any)[Symbol.for("opencode-colony.instances")] as
      | Map<string, unknown>
      | undefined;
    instances?.delete(resolve(dbPath));
    const cleanupA = (await colonyRuntimePlugin.setup(a.ctx)) as () => Promise<void>;
    let exitPromise: Promise<any> | undefined;
    let startB: Promise<any> | undefined;
    try {
      const handlersA = (a.ctx as any)._rpcHandlers;
      const handlersB = (b.ctx as any)._rpcHandlers;
      const colonyCmdB = ((b.ctx as any)._cmds as Map<string, any>).get("colony")!;
      startB = colonyCmdB.execute({ sessionID: sessionId, prompt: "B task" });
      await bGetStarted;
      await new Promise((r) => setTimeout(r, 50));
      const beforeExit = await withRawDb(dbPath, join(root, "data"), async (raw) =>
        raw.prepare("SELECT epoch, lease_token FROM session_lifecycle WHERE session_id = ?").get(sessionId) as any,
      );
      expect(beforeExit?.lease_token).toBeTruthy();
      // Delayed zero-work exit for the old session arrives while B is a live,
      // heartbeating lease holder (B is still mid-initialization).
      exitPromise = handlersA.completeColony({
        colonyId: "",
        exitSession: true,
        callerSessionId: sessionId,
        sessionId,
        summary: "Exited Colony mode",
      });
      // Release B's slow read; B enters its slow permission install while A's
      // delayed zero-work exit keeps waiting (still a live holder).
      releaseBGet();
      await bUpdateStarted;
      await new Promise((r) => setTimeout(r, 20));
      const duringExit = await withRawDb(dbPath, join(root, "data"), async (raw) =>
        raw.prepare("SELECT epoch, lease_token FROM session_lifecycle WHERE session_id = ?").get(sessionId) as any,
      );
      // Zero-work takeover attempt MUST NOT touch B's live lease or epoch.
      expect(Number(duringExit.epoch)).toBe(Number(beforeExit.epoch));
      expect(duringExit.lease_token).toBe(beforeExit.lease_token);
      const whilePending = await settleWithin(exitPromise!, 30);
      expect(whilePending.settled).toBe(false);

      const bOutcome = await settleWithin(startB!, 6000);
      expect(bOutcome.settled).toBe(true);
      if (bOutcome.settled) expect(bOutcome.error).toBeUndefined();
      const exitOutcome = await settleWithin(exitPromise!, 3000);
      expect(exitOutcome.settled).toBe(true);
      if (exitOutcome.settled) {
        expect(exitOutcome.value?.ok).toBe(false);
        expect(String(exitOutcome.value?.error)).toContain("A colony is active");
      }
      expect(aHostUpdates).toBe(0);

      const bSnap = await handlersB.getColonySnapshot({ sessionId });
      const colonyB = bSnap.colony.id as string;
      expect(bSnap.colony.status).toBe("running");
      const bReadyPerms: unknown[] = bInstalled ?? [];
      expect(bReadyPerms.length).toBeGreaterThan(0);
      expect(b.prompts.filter((p: any) => p.sessionID === sessionId && p.text.includes("User request:"))).toHaveLength(1);
      expect(shared.permissions).toEqual(bReadyPerms);
      expect(shared.model).toEqual({ providerID: "openai", id: "gpt-5.4" });
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const life = raw
          .prepare(
            "SELECT desired_colony_id, desired_permissions_json, desired_model_json, host_state_dirty, epoch, lease_token FROM session_lifecycle WHERE session_id = ?",
          )
          .get(sessionId) as any;
        expect(life.desired_colony_id).toBe(colonyB);
        expect(JSON.parse(life.desired_permissions_json)).toEqual(bReadyPerms);
        expect(JSON.parse(life.desired_model_json)).toEqual({ providerID: "openai", id: "gpt-5.4" });
        expect(Number(life.host_state_dirty)).toBe(0);
        // Epoch sequence is sane: never rolled back below B's live epoch.
        expect(Number(life.epoch)).toBeGreaterThanOrEqual(Number(duringExit.epoch));
        expect(Number(life.epoch)).toBeGreaterThan(Number(beforeExit.epoch));
        const readiness = inspector.getColonyDispatchReadiness(colonyB);
        expect(readiness.ready).toBe(true);
        expect(readiness.rawInitState).toBe("ready");
      });
    } finally {
      releaseBGet?.();
      await exitPromise?.catch(() => {});
      await startB?.catch(() => {});
      await cleanupA();
      await cleanupB();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });


  test("Round 8 MEDIUM 2: live policy permission change during stale cleanup updates desired and is not undone by reconcile", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r8-m2-policy-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const a = createHarness(repoDir, dbPath);
    const b = createHarness(repoDir, dbPath);
    for (const h of [a, b]) (h.ctx as any).options.stallTimeoutMs = 5 * 60_000;
    (b.ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    (a.ctx as any).options.sessionLifecycleTimeoutMs = 250;
    const sessionId = "sess_reenter";
    const shared: { model: any; permissions: unknown[] | null } = {
      model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
      permissions: null,
    };
    for (const h of [a, b]) {
      h.ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...shared.model } });
      h.ctx.session.switchModel = async (input: any) => {
        if (input?.sessionID === sessionId) shared.model = { ...input.model };
      };
    }
    let releaseAApply!: () => void;
    const aGate = new Promise<void>((resolve) => {
      releaseAApply = resolve;
    });
    let signalAEntered!: () => void;
    const aEntered = new Promise<void>((resolve) => {
      signalAEntered = resolve;
    });
    let aGated = false;
    a.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions) && arg.permissions.length === 0 && !aGated) {
        aGated = true;
        signalAEntered();
        await aGate;
        shared.permissions = [];
        throw new Error("lost response after apply");
      }
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        if (opts?.signal?.aborted) throw new Error("late update aborted");
        shared.permissions = arg.permissions;
      }
    };
    let bInstalled: unknown[] | null = null;
    b.ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        shared.permissions = arg.permissions;
        if (arg.permissions.length > 0) bInstalled = arg.permissions;
      }
    };
    const cleanupB = (await colonyRuntimePlugin.setup(b.ctx)) as () => Promise<void>;
    const instances = (globalThis as any)[Symbol.for("opencode-colony.instances")] as
      | Map<string, unknown>
      | undefined;
    instances?.delete(resolve(dbPath));
    const cleanupA = (await colonyRuntimePlugin.setup(a.ctx)) as () => Promise<void>;
    let exitPromise: Promise<any> | undefined;
    let startB: Promise<any> | undefined;
    try {
      const handlersA = (a.ctx as any)._rpcHandlers;
      const handlersB = (b.ctx as any)._rpcHandlers;
      const colonyCmdB = ((b.ctx as any)._cmds as Map<string, any>).get("colony")!;
      exitPromise = handlersA.completeColony({
        colonyId: "",
        exitSession: true,
        callerSessionId: sessionId,
        sessionId,
        summary: "Exited Colony mode",
      });
      await aEntered;
      startB = colonyCmdB.execute({ sessionID: sessionId, prompt: "B task" });
      await startB;
      const exitRes = await exitPromise;
      expect(exitRes.ok).toBe(false);
      expect(String(exitRes.error)).toContain("timed out");
      const bSnap = await handlersB.getColonySnapshot({ sessionId });
      const colonyB = bSnap.colony.id as string;
      const initialPerms = bInstalled;
      expect(Array.isArray(initialPerms)).toBe(true);

      // Live policy change on the ready successor B. Fresh workspaces default
      // autoAllowShell ON, so disabling it changes permissions (allow -> ask).
      const policyRes = (await handlersB.setAutoAllowShell({ enabled: false })) as any;
      expect(policyRes.ok).toBe(true);
      const policyPerms = shared.permissions;
      expect(Array.isArray(policyPerms)).toBe(true);
      expect(JSON.stringify(policyPerms)).not.toBe(JSON.stringify(initialPerms));
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const life = raw.prepare("SELECT desired_permissions_json FROM session_lifecycle WHERE session_id = ?").get(sessionId) as any;
        expect(JSON.parse(life.desired_permissions_json)).toEqual(policyPerms as any);
      });

      // Release A's stale gated call: it applies [] then rejects late; the
      // fencing machinery must reconcile back to B's desired (policy-updated)
      // permissions and clear dirty.
      releaseAApply();
      await waitUntil(async () => {
        const dirty = await withRawDb(dbPath, join(root, "data"), async (raw) =>
          Number(
            (raw.prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?").get(sessionId) as any)
              ?.host_state_dirty ?? 1,
          ),
        );
        return JSON.stringify(shared.permissions) === JSON.stringify(policyPerms) && dirty === 0;
      }, 3000);
      expect(shared.permissions).toEqual(policyPerms as any);
      expect(shared.model).toEqual({ providerID: "openai", id: "gpt-5.4" });
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const life = raw
          .prepare("SELECT desired_permissions_json, desired_colony_id, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(JSON.parse(life.desired_permissions_json)).toEqual(policyPerms as any);
        expect(life.desired_colony_id).toBe(colonyB);
        expect(Number(life.host_state_dirty)).toBe(0);
        const readiness = inspector.getColonyDispatchReadiness(colonyB);
        expect(readiness.ready).toBe(true);
        expect(readiness.rawInitState).toBe("ready");
      });
    } finally {
      releaseAApply?.();
      await exitPromise?.catch(() => {});
      await startB?.catch(() => {});
      await cleanupA();
      await cleanupB();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });


  test("Round 8 MEDIUM 2: live coordinator model change updates durable desired atomically and survives later reconcile", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r8-m2-model-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    const shared: { model: any; permissions: unknown[] | null } = {
      model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
      permissions: null,
    };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === sessionId) return { id: sessionId, model: { ...shared.model } };
      return origGet(arg);
    };
    const switches: string[] = [];
    ctx.session.switchModel = async (input: any) => {
      if (input?.sessionID === sessionId) {
        shared.model = { ...input.model };
        switches.push(String(input.model?.id));
      }
    };
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) shared.permissions = arg.permissions;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const postTool = tools.get("post_message")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      expect(shared.model).toEqual({ providerID: "openai", id: "gpt-5.4" });
      const snap = await handlers.getColonySnapshot({ sessionId });
      const colonyId = snap.colony.id as string;
      const initPerms = shared.permissions;

      // Mark host state dirty, then perform a legitimate live model change.
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        raw.prepare("UPDATE session_lifecycle SET host_state_dirty = 1 WHERE session_id = ?").run(sessionId);
      });
      const modelRes = (await handlers.setRoleModel({
        role: "coordinator",
        model: "anthropic/claude-sonnet-4-6",
        sessionId,
      })) as any;
      expect(modelRes.ok).toBe(true);
      expect(modelRes.switchedMembers).toContain("coordinator");
      expect(shared.model).toEqual({ providerID: "anthropic", id: "claude-sonnet-4-6" });
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const life = raw
          .prepare("SELECT desired_model_json, desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(JSON.parse(life.desired_model_json)).toEqual({ providerID: "anthropic", id: "claude-sonnet-4-6" });
        expect(JSON.parse(life.desired_permissions_json)).toEqual(initPerms as any);
        const member = raw
          .prepare("SELECT model_provider, model_id FROM members WHERE session_id = ? AND role = 'coordinator'")
          .get(sessionId) as any;
        expect(member.model_provider).toBe("anthropic");
        expect(member.model_id).toBe("claude-sonnet-4-6");
        expect(Number(life.host_state_dirty)).toBe(1);
      });

      // Next dispatch attempt reconciles lazily to the UPDATED desired model.
      const switchesBeforeReconcile = switches.length;
      const postRes = JSON.parse((await postTool.execute({ text: "after model change" }, { sessionID: sessionId })).content);
      expect(postRes.ok).toBe(true);
      expect(shared.model).toEqual({ providerID: "anthropic", id: "claude-sonnet-4-6" });
      const reconcileSwitches = switches.slice(switchesBeforeReconcile);
      expect(reconcileSwitches.length).toBeGreaterThan(0);
      expect(reconcileSwitches.every((id) => id === "claude-sonnet-4-6")).toBe(true);
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const life = raw.prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?").get(sessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(0);
        expect(inspector.getColonyDispatchReadiness(colonyId).ready).toBe(true);
      });
      expect(prompts.filter((p) => p.sessionID === sessionId && p.text.includes("User request:"))).toHaveLength(1);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 8 MEDIUM 2: startup permission clear for reconciled colony A leaves successor B session permissions intact", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r8-m2-startup-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const sessionId = "sess_reenter";
    mkdirSync(join(root, "data"), { recursive: true });
    let bPermissions: unknown[] = [];
    {
      const raw = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(raw, join(root, "data"));
      try {
        // Colony A (owned by a dead instance) and later colony B (owned by a
        // live foreign instance) both used the same coordinator session.
        const createdA = db.createColonyWithCoordinator({
          title: "Colony A",
          objective: "Reconciled on startup",
          coordinatorSessionId: sessionId,
          workspaceDir: repoDir,
          ownerInstance: "dead-instance",
        });
        db.setMemberState(createdA.coordinator.id, "killed");
        db.setColonyStatus(createdA.colony.id, "interrupted");
        const createdB = db.createColonyWithCoordinator({
          title: "Colony B",
          objective: "Successor",
          coordinatorSessionId: sessionId,
          workspaceDir: repoDir,
          ownerInstance: "other-live-instance",
          model: { providerID: "openai", id: "gpt-5.4" },
        });
        expect(db.markColonyInitializationReady(createdB.colony.id, createdB.coordinator.id)).toBe(true);
        // A is made stale-running with a dead owner pid so startup reconciles
        // it; B stays owned by the live foreign pid and is left untouched.
        raw.prepare("UPDATE colonies SET status = 'running', init_state = 'pending', owner_pid = 999999 WHERE id = ?").run(createdA.colony.id);
        raw.prepare("UPDATE colonies SET owner_pid = ?, owner_instance = 'other-live-instance', status = 'running' WHERE id = ?").run(process.ppid, createdB.colony.id);
      } finally {
        db.close();
      }
      bPermissions = [{ permission: "edit", pattern: "*", action: "allow" }];
    }
    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).sessionID = sessionId;
    const updateCalls: Array<{ sessionID: string; permissions: unknown }> = [];
    let hostPermissions: unknown[] | null = bPermissions.map((p: any) => ({ ...p }));
    ctx.session.update = async (arg: any) => {
      updateCalls.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      hostPermissions = arg?.permissions ?? [];
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const aRow = raw.prepare("SELECT id, status, init_state FROM colonies WHERE title = 'Colony A'").get() as any;
        expect(aRow.status).toBe("interrupted");
        expect(aRow.init_state).toBe("failed");
        const bRow = raw.prepare("SELECT id, status, init_state FROM colonies WHERE title = 'Colony B'").get() as any;
        expect(bRow.status).toBe("running");
        expect(bRow.init_state).toBe("ready");
      });
      // Startup must not clear permissions for a session now owned by B.
      expect(updateCalls.filter((u) => u.sessionID === sessionId)).toHaveLength(0);
      expect(hostPermissions).toEqual(bPermissions as any);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 9 MEDIUM 2: speculative hand-back keeps a monotonic high-water epoch; holder A learns it and next takeover is strictly greater", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r9-m2-epoch-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    const sessionId = "sess_epoch";
    try {
      const t0 = Date.now();
      const acquire = (token: string, now: number, pid: number, ttlMs = 50) =>
        db.tryAcquireSessionLifecycleLease({
          sessionId,
          token,
          operation: "lifecycle",
          pid,
          instanceId: token,
          ttlMs,
          now,
        });
      const leaseA = acquire("A", t0, process.pid);
      expect(leaseA).not.toBeNull();
      const epochA = leaseA!.epoch;
      // A's lease expires; B speculatively takes over (allocating a new epoch).
      const leaseB = acquire("B", t0 + 100, process.pid);
      expect(leaseB).not.toBeNull();
      const epochB = leaseB!.epoch;
      expect(epochB).toBeGreaterThan(epochA);
      expect(leaseB!.restore?.lease_token).toBe("A");
      expect(leaseB!.restore?.epoch).toBe(epochA);
      // B did no fenced work: hand the lease back to A. The high-water epoch
      // stays >= epochB (never resets to epochA), token A is restored, and a
      // fresh TTL is armed because A (pid) is alive.
      expect(
        db.releaseSessionLifecycleLease(sessionId, "B", {
          epoch: epochB,
          restore: leaseB!.restore!,
          ttlMs: 50,
        }),
      ).toBe(true);
      const afterRestore = db.getSessionLifecycleState(sessionId)!;
      expect(afterRestore.lease_token).toBe("A");
      expect(Number(afterRestore.epoch)).toBe(epochB);
      expect(Number(afterRestore.next_epoch)).toBe(epochB);
      expect(Number(afterRestore.epoch)).toBeGreaterThan(epochA);
      expect(db.isSessionLifecycleLeaseCurrent(sessionId, "A", epochA)).toBe(true);
      // Holder A learns the new high-water epoch through its lease read.
      expect(db.getSessionLifecycleLeaseCurrentEpoch(sessionId, "A")).toBe(epochB);
      // Holder A's continuation is VALID after the speculative hand-back: it
      // can renew its lease and write fenced desired state (stale in-memory
      // epochA still resolves against the restored token + high-water epoch).
      expect(db.refreshSessionLifecycleLease(sessionId, "A", epochA, 50)).toBe(true);
      expect(
        db.setSessionLifecycleDesired(
          sessionId,
          { sessionId, token: "A", epoch: epochA },
          {
            colonyId: "col_holder_a",
            permissions: [{ permission: "edit", pattern: "*", action: "allow" }],
            model: null,
          },
        ),
      ).toBe(true);
      // Real takeover by C after the restored lease expires allocates an epoch
      // STRICTLY greater than every epoch ever issued (not a reused epochB).
      const leaseC = acquire("C", t0 + 200, process.pid);
      expect(leaseC).not.toBeNull();
      const epochC = leaseC!.epoch;
      expect(epochC).toBeGreaterThan(epochA);
      expect(epochC).toBeGreaterThan(epochB);
      expect(epochC).toBe(epochB + 1);
      expect(db.isSessionLifecycleLeaseCurrent(sessionId, "A", epochA)).toBe(false);
      expect(db.isSessionLifecycleLeaseCurrent(sessionId, "C", epochC)).toBe(true);

      // A confirmed-dead previous holder is NOT handed the lease back with a
      // freshly armed TTL: token is cleared and the high-water epoch stays.
      const leaseC2 = leaseC!;
      sqlite
        .prepare("UPDATE session_lifecycle SET lease_expires_at = 0, lease_pid = 987654 WHERE session_id = ?")
        .run(sessionId);
      const leaseDead = acquire("D", t0 + 300, process.pid);
      expect(leaseDead).not.toBeNull();
      const epochDead = leaseDead!.epoch;
      expect(epochDead).toBeGreaterThan(leaseC2.epoch);
      expect(leaseDead!.restore?.lease_pid).toBe(987654);
      expect(
        db.releaseSessionLifecycleLease(sessionId, "D", {
          epoch: epochDead,
          restore: leaseDead!.restore!,
          ttlMs: 5000,
        }),
      ).toBe(true);
      const afterDeadHandback = db.getSessionLifecycleState(sessionId)!;
      expect(afterDeadHandback.lease_token).toBeNull();
      expect(Number(afterDeadHandback.lease_expires_at)).toBe(0);
      expect(Number(afterDeadHandback.epoch)).toBe(epochDead);
      expect(Number(afterDeadHandback.next_epoch)).toBe(epochDead);
      // Next allocation still strictly greater than all previous epochs.
      const leaseE = acquire("E", t0 + 400, process.pid);
      expect(leaseE).not.toBeNull();
      expect(leaseE!.epoch).toBe(epochDead + 1);
      expect(leaseE!.epoch).toBeGreaterThan(epochDead);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("Round 8 MEDIUM 4: pre-existing incomplete session_lifecycle table fails migration with a clear column error", async () => {
    const makePartial = async (dir: string, omit: string) => {
      const sqlite = await openSqliteDatabase(join(dir, "board.db"));
      const columns: Array<[string, string]> = [
        ["session_id", "TEXT PRIMARY KEY"],
        ["epoch", "INTEGER NOT NULL DEFAULT 0"],
        ["lease_token", "TEXT"],
        ["lease_pid", "INTEGER"],
        ["lease_instance", "TEXT"],
        ["lease_operation", "TEXT"],
        ["lease_colony_id", "TEXT"],
        ["lease_expires_at", "INTEGER NOT NULL DEFAULT 0"],
        ["desired_colony_id", "TEXT"],
        ["desired_permissions_json", "TEXT"],
        ["desired_model_json", "TEXT"],
        ["desired_version", "INTEGER NOT NULL DEFAULT 0"],
        ["host_state_dirty", "INTEGER NOT NULL DEFAULT 0"],
        ["updated_at", "INTEGER NOT NULL DEFAULT 0"],
      ];
      const defs = columns.filter(([name]) => name !== omit).map(([name, def]) => `${name} ${def}`);
      sqlite.exec(`CREATE TABLE session_lifecycle (${defs.join(", ")});`);
      return sqlite;
    };
    for (const omit of ["lease_pid", "updated_at"]) {
      const dir = mkdtempSync(join(tmpdir(), `colony-r8-m4-${omit}-`));
      const sqlite = await makePartial(dir, omit);
      try {
        expect(() => initializeColonySchema(sqlite)).toThrow(new RegExp(`session_lifecycle\\.${omit}`));
      } finally {
        sqlite.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    }
  });
  test("Fix9 HIGH 1a: fenced mutation timeout marks dirty immediately; late settlement reconciles to successor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-fix9-h1a-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    const sessionId = "sess_h1a";
    const P_STALE = [{ permission: "edit", pattern: "*", action: "deny" }];
    const P_SUCC = [{ permission: "bash", pattern: "*", action: "allow" }];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const never = new Promise<void>(() => {});
    const updates: unknown[][] = [];
    let sharedPermissions: unknown[] | null = null;
    let staleFirstApplied = false;
    try {
      const created = db.createColonyWithCoordinator({
        title: "H1a",
        objective: "timeout",
        coordinatorSessionId: sessionId,
        workspaceDir: dir,
      });
      expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
      const host = {
        updatePermissions: async (_sessionId: string, permissions: unknown[], _signal: AbortSignal) => {
          if (JSON.stringify(permissions) === JSON.stringify(P_STALE)) {
            updates.push(permissions);
            if (!staleFirstApplied) {
              staleFirstApplied = true;
              sharedPermissions = permissions;
              await firstGate; // resolves late, long after timeout
              return;
            }
            await never; // background reconcile hangs and times out too
            return;
          }
          updates.push(permissions);
          sharedPermissions = permissions;
        },
        switchModel: async () => {},
      };
      const a = createSessionLifecycleCoordinator(120, { db, instanceId: "inst-a", host, leaseTtlMs: 80 });
      const opA = a.withSessionLifecycleLock(sessionId, async (lifecycle) => {
        expect(lifecycle.setDesired({ colonyId: created.colony.id, permissions: P_STALE, model: null })).toBe(true);
        await lifecycle.mutate("session.update", (signal) => host.updatePermissions(sessionId, P_STALE, signal));
      });
      const outcome = await settleWithin(opA, 1500);
      expect(outcome.settled).toBe(true);
      if (outcome.settled) expect(outcome.error).toBeInstanceOf(Error);
      // Dirty is marked IMMEDIATELY at timeout (background reconcile hangs on
      // the stale desired state and cannot clear it).
      expect(Number(db.getSessionLifecycleState(sessionId)?.host_state_dirty)).toBe(1);
      expect(db.getColonyDispatchReadiness(created.colony.id).ready).toBe(false);
      expect(staleFirstApplied).toBe(true);

      // Successor takes over after the hung reconcile's bounded timeout.
      const b = createSessionLifecycleCoordinator(600, { db, instanceId: "inst-b", host });
      await b.withSessionLifecycleLock(sessionId, async (lifecycle) => {
        expect(lifecycle.setDesired({ colonyId: created.colony.id, permissions: P_SUCC, model: null })).toBe(true);
        await lifecycle.mutate("session.update", (signal) => host.updatePermissions(sessionId, P_SUCC, signal));
        await lifecycle.reconcile();
      });
      expect(JSON.stringify(sharedPermissions)).toBe(JSON.stringify(P_SUCC));
      await waitUntil(() => Number(db.getSessionLifecycleState(sessionId)?.host_state_dirty) === 0, 3000);
      expect(db.getColonyDispatchReadiness(created.colony.id).ready).toBe(true);

      // The original mutation finally settles LATE: it must mark dirty and
      // reconcile back to the successor's desired state.
      const updatesBeforeLate = updates.length;
      releaseFirst();
      await waitUntil(() => {
        const state = db.getSessionLifecycleState(sessionId);
        return (
          updates.length > updatesBeforeLate &&
          Number(state?.host_state_dirty) === 0 &&
          JSON.stringify(sharedPermissions) === JSON.stringify(P_SUCC)
        );
      }, 3000);
      expect(JSON.stringify(updates[updates.length - 1])).toBe(JSON.stringify(P_SUCC));
      expect(db.getColonyDispatchReadiness(created.colony.id).ready).toBe(true);
      await a.drainBackgroundWork();
      await b.drainBackgroundWork();
    } finally {
      releaseFirst?.();
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("Fix9 HIGH 1b: SQLITE_BUSY at post-settlement lease check marks dirty/schedules reconcile and restores host state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-fix9-h1b-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    const sessionId = "sess_h1b";
    const P = [{ permission: "edit", pattern: "*", action: "allow" }];
    let releaseReconcile!: () => void;
    const reconcileGate = new Promise<void>((resolve) => {
      releaseReconcile = resolve;
    });
    let hostCalls = 0;
    let sharedPermissions: unknown[] | null = null;
    const origIsCurrent = ColonyBoardDB.prototype.isSessionLifecycleLeaseCurrent;
    let injectBusy = false;
    let hostCallFinished = false;
    ColonyBoardDB.prototype.isSessionLifecycleLeaseCurrent = function (
      this: ColonyBoardDB,
      sid: string,
      token: string,
      epoch: number,
    ) {
      if (injectBusy && hostCallFinished && sid === sessionId) {
        injectBusy = false;
        const err = new Error("SQLITE_BUSY: injected post-settlement lease check") as Error & { code?: string };
        err.code = "SQLITE_BUSY";
        throw err;
      }
      return origIsCurrent.call(this, sid, token, epoch);
    };
    let coord: ReturnType<typeof createSessionLifecycleCoordinator> | undefined;
    try {
      const created = db.createColonyWithCoordinator({
        title: "H1b",
        objective: "busy",
        coordinatorSessionId: sessionId,
        workspaceDir: dir,
      });
      expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
      coord = createSessionLifecycleCoordinator(300, {
        db,
        instanceId: "inst-busy",
        host: {
          updatePermissions: async (_sid, permissions) => {
            hostCalls++;
            if (hostCalls > 1) {
              // Hold the background reconcile open so dirty is observable.
              await reconcileGate;
            }
            sharedPermissions = permissions;
          },
          switchModel: async () => {},
        },
      });
      await coord.withSessionLifecycleLock(sessionId, async (lifecycle) => {
        expect(lifecycle.setDesired({ colonyId: created.colony.id, permissions: P, model: null })).toBe(true);
      });
      injectBusy = true;
      hostCallFinished = false;
      const op = coord.withSessionLifecycleLock(sessionId, (lifecycle) =>
        lifecycle.mutate("session.update", async () => {
          hostCallFinished = true;
          sharedPermissions = P;
          return "applied";
        }),
      );
      const outcome = await settleWithin(op, 1500);
      expect(outcome.settled).toBe(true);
      if (outcome.settled) expect(String(outcome.error)).toContain("SQLITE_BUSY");
      // Dirty marked (or retained pending) and background reconcile scheduled.
      expect(Number(db.getSessionLifecycleState(sessionId)?.host_state_dirty)).toBe(1);
      releaseReconcile();
      await waitUntil(
        () =>
          Number(db.getSessionLifecycleState(sessionId)?.host_state_dirty) === 0 &&
          JSON.stringify(sharedPermissions) === JSON.stringify(P),
        3000,
      );
      expect(db.getColonyDispatchReadiness(created.colony.id).ready).toBe(true);
      await coord.drainBackgroundWork();
    } finally {
      releaseReconcile?.();
      ColonyBoardDB.prototype.isSessionLifecycleLeaseCurrent = origIsCurrent;
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("Fix9 HIGH 4: fenced mutation on live worker with no lifecycle row derives desired and never strips permissions", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fix9-h4-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    (ctx as any).options.sessionLifecycleTimeoutMs = 200;
    const sessionId = "sess_reenter";
    const hostPerms = new Map<string, unknown[]>();
    const sessionUpdates: Array<{ sid: string; permissions: unknown[] }> = [];
    const hostModels = new Map<string, any>();
    let workerSessionId = "";
    let workerSwitchGated = false;
    let signalWorkerSwitch!: () => void;
    const workerSwitchEntered = new Promise<void>((resolve) => {
      signalWorkerSwitch = resolve;
    });
    const never = new Promise<void>(() => {});
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID && Array.isArray(arg.permissions)) {
        hostPerms.set(arg.sessionID, arg.permissions);
        sessionUpdates.push({ sid: arg.sessionID, permissions: arg.permissions });
      }
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any, opts?: { signal?: AbortSignal }) => {
      if (workerSessionId && input?.sessionID === workerSessionId && !workerSwitchGated) {
        workerSwitchGated = true;
        signalWorkerSwitch();
        await never; // hangs past timeoutMs
      }
      if (opts?.signal?.aborted) throw new Error("late switch aborted");
      hostModels.set(input?.sessionID, input?.model);
      return origSwitch ? await origSwitch(input) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", role: "worker", brief: "work" }, { sessionID: sessionId })).content,
      );
      expect(addRes.ok).toBe(true);
      const snap = await handlers.getColonySnapshot({ sessionId });
      const colonyId = snap.colony.id as string;
      const worker = snap.members.find((m: any) => m.name === "w1");
      workerSessionId = worker.session_id;
      expect(workerSessionId).toBeTruthy();
      // No lifecycle row/desired snapshot existed for this worker session.
      const beforeRow = await withRawDb(dbPath, join(root, "data"), async (raw) =>
        raw.prepare("SELECT COUNT(*) AS c FROM session_lifecycle WHERE session_id = ?").get(workerSessionId) as any,
      );
      expect(Number(beforeRow.c)).toBe(0);

      const switchRes = ((await handlers.setRoleModel({
        role: "worker",
        model: "openai/gpt-5.4",
        colonyId,
      })) as any);
      expect(switchRes.ok).toBe(false);
      expect(String(switchRes.error)).toContain("timed out");
      await workerSwitchEntered;

      // Timeout path marks dirty and reconciles to the derived worker desired
      // state (worker permissions + original member model), never exited [].
      await waitUntil(async () => {
        const row = await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
          const life = raw
            .prepare("SELECT desired_colony_id, desired_permissions_json, desired_model_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
            .get(workerSessionId) as any;
          return { life, ready: inspector.getColonyDispatchReadiness(colonyId).ready };
        });
        return !!row.life && Number(row.life.host_state_dirty) === 0 && row.ready;
      }, 3000);
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const life = raw
          .prepare("SELECT desired_colony_id, desired_permissions_json, desired_model_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(workerSessionId) as any;
        const desiredPerms = JSON.parse(life.desired_permissions_json) as unknown[];
        expect(life.desired_colony_id).toBe(colonyId);
        expect(desiredPerms.length).toBeGreaterThan(0);
        expect(hostPerms.get(workerSessionId)).toEqual(desiredPerms);
        expect(sessionUpdates.filter((u) => u.sid === workerSessionId).every((u) => u.permissions.length > 0)).toBe(true);
        expect(Number(life.host_state_dirty)).toBe(0);
        const readiness = inspector.getColonyDispatchReadiness(colonyId);
        expect(readiness.ready).toBe(true);
        expect(readiness.rawInitState).toBe("ready");
      });
      // Member row model was not changed by the timed-out switch; host model
      // reconciled back to the durable member model.
      expect(prompts.filter((p: any) => p.sessionID === workerSessionId).length).toBeGreaterThan(0);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Fix9 MEDIUM 3: policy update failure leaves desired==host and recoverable, never persisted", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fix9-m3-policy-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    let sharedPermissions: unknown[] | null = null;
    let failUpdates = false;
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        if (failUpdates) throw new Error("injected policy host failure");
        sharedPermissions = arg.permissions;
      }
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      expect(prompts.filter((p: any) => p.sessionID === sessionId && p.text.includes("User request:"))).toHaveLength(1);
      const oldDesired = await withRawDb(dbPath, join(root, "data"), async (raw) =>
        raw.prepare("SELECT desired_permissions_json FROM session_lifecycle WHERE session_id = ?").get(sessionId) as any,
      );
      const oldHost = sharedPermissions;
      expect(oldHost).toEqual(JSON.parse(oldDesired.desired_permissions_json));
      expect(handlers.getColonySnapshot ? ((await handlers.getColonySnapshot({ sessionId })) as any).autoAllowShell : true).toBe(true);

      failUpdates = true;
      const res = (await handlers.setAutoAllowShell({ enabled: false })) as any;
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("injected policy host failure");
      expect(res.autoAllowShell).toBe(true); // policy was NOT persisted on failure
      expect(sharedPermissions).toEqual(oldHost as any);
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const life = raw
          .prepare("SELECT desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(JSON.parse(life.desired_permissions_json)).toEqual(oldHost as any);
        expect(Number(life.host_state_dirty)).toBe(1);
      });

      failUpdates = false;
      const titleRes = JSON.parse(
        (await colonyTool.execute({ action: "title", title: "Recovered" }, { sessionID: sessionId })).content,
      );
      expect(titleRes.ok).toBe(true);
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const life = raw
          .prepare("SELECT desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(JSON.parse(life.desired_permissions_json)).toEqual(oldHost as any);
        expect(Number(life.host_state_dirty)).toBe(0);
        expect(inspector.getColonyDispatchReadiness(titleRes.colony_id).ready).toBe(true);
      });
      expect(sharedPermissions).toEqual(oldHost as any);
      expect(((await handlers.getColonySnapshot({ sessionId })) as any).autoAllowShell).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Fix9 MEDIUM 3: model switch on pending/failed colony is rejected with zero host calls", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fix9-m3-model-pending-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    let signalEntered!: () => void;
    const updateEntered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    let updateGated = false;
    let switchCalls = 0;
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (
        !updateGated &&
        arg?.sessionID === sessionId &&
        Array.isArray(arg.permissions) &&
        arg.permissions.length > 0
      ) {
        updateGated = true;
        signalEntered();
        await updateGate;
      }
      if (opts?.signal?.aborted) throw new Error("late update aborted");
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      if (input?.sessionID === sessionId) switchCalls++;
      return origSwitch ? await origSwitch(input) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let startPromise: Promise<unknown> | undefined;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      startPromise = colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      await updateEntered;
      // Colony is pending (permissions not confirmed): model switch must fail
      // closed with zero host switch calls.
      const pendingRes = (await handlers.setRoleModel({
        role: "coordinator",
        model: "openai/gpt-5.4",
        sessionId,
      })) as any;
      expect(pendingRes.ok).toBe(false);
      expect(String(pendingRes.error)).toMatch(/not ready/);
      expect(switchCalls).toBe(0);
      releaseUpdate();
      await startPromise;
      expect(prompts.filter((p: any) => p.sessionID === sessionId && p.text.includes("User request:"))).toHaveLength(1);

      // Failed colony: still rejected with zero additional switch calls.
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        raw.prepare("UPDATE colonies SET init_state = 'failed' WHERE status = 'running'").run();
      });
      const failedRes = (await handlers.setRoleModel({
        role: "coordinator",
        model: "openai/gpt-5.4",
        sessionId,
      })) as any;
      expect(failedRes.ok).toBe(false);
      expect(String(failedRes.error)).toMatch(/not ready/);
      expect(switchCalls).toBe(0);
    } finally {
      releaseUpdate?.();
      await startPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Fix9 MEDIUM 3: unavailable coordinator switchModel rolls desired_model back to sessionModel (reconcilable)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fix9-m3-switch-unavailable-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    const shared = { model: { providerID: "anthropic", id: "claude-sonnet-4-6" }, permissions: null as unknown[] | null };
    const origGet = ctx.session.get;
    ctx.session.get = async (arg: any) => {
      if (arg?.sessionID === sessionId) return { id: sessionId, model: { ...shared.model } };
      return origGet(arg);
    };
    ctx.session.switchModel = async () => {
      throw new Error("unavailable model");
    };
    ctx.session.update = async (arg: any) => {
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) shared.permissions = arg.permissions;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      expect(prompts.filter((p: any) => p.sessionID === sessionId && p.text.includes("User request:"))).toHaveLength(1);
      const snap = await handlers.getColonySnapshot({ sessionId });
      const colonyId = snap.colony.id as string;
      expect(snap.colony.status).toBe("running");
      expect(shared.model).toEqual({ providerID: "anthropic", id: "claude-sonnet-4-6" });
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const life = raw
          .prepare("SELECT desired_model_json, desired_permissions_json, desired_colony_id, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        // Desired model reset to the actual (unchanged) session model, not the
        // unavailable preferred model; no permanent dirty loop.
        expect(JSON.parse(life.desired_model_json)).toEqual({ providerID: "anthropic", id: "claude-sonnet-4-6" });
        expect(life.desired_colony_id).toBe(colonyId);
        expect(JSON.parse(life.desired_permissions_json).length).toBeGreaterThan(0);
        expect(Number(life.host_state_dirty)).toBe(0);
        expect(inspector.getColonyDispatchReadiness(colonyId).ready).toBe(true);
      });
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Fix9 MEDIUM 3: shell permission override is not widened for pending/failed colonies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-fix9-m3-shell-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    const sessionId = "sess_shell_hook";
    try {
      db.createColonyWithCoordinator({
        title: "Pending",
        objective: "shell gate",
        coordinatorSessionId: sessionId,
        workspaceDir: dir,
      });
      let permHook: ((event: any) => Promise<void>) | undefined;
      const fakeCtx: any = {
        tool: { hook: async () => {} },
        permission: {
          hook: async (_name: string, fn: (event: any) => Promise<void>) => {
            permHook = fn;
          },
        },
        session: { hook: async () => {} },
      };
      await registerPolicyHooks(
        async (register) => {
          await register(fakeCtx);
        },
        {
          db,
          canonicalWorkspaceRoot: dir,
          getEffectiveOptions: () =>
            ({
              overrideShellAllow: true,
              coordinatorShellPolicy: "allow",
              workerShellPolicy: "allow",
              verifierShellPolicy: "allow",
            }) as any,
          debugHooks: false,
          hookDebugLogPath: join(dir, "hooks.log"),
          logDebug: () => {},
          pendingCalls: new Map(),
          cachePendingCall: () => {},
          incrementActiveTool: () => {},
        },
      );
      expect(typeof permHook).toBe("function");
      const pendingEvent: any = { action: "shell", sessionID: sessionId, effect: "ask", resources: [] };
      await permHook!(pendingEvent);
      expect(pendingEvent.effect).toBe("ask"); // not widened while pending
      const failedEvent: any = { action: "shell", sessionID: sessionId, effect: "ask", resources: [] };
      await withRawDb(join(dir, "board.db"), dir, async (raw) => {
        raw.prepare("UPDATE colonies SET init_state = 'failed'").run();
      });
      // Re-open DB not needed: db connection sees update only if same connection? Use db raw via same file update doesn't invalidate; SQLite WAL? test db instance separate connection reads fresh.
      await permHook!(failedEvent);
      expect(failedEvent.effect).toBe("ask");
      // Ready colony: override widens to allow.
      await withRawDb(join(dir, "board.db"), dir, async (raw) => {
        raw.prepare("UPDATE colonies SET init_state = 'ready'").run();
      });
      const readyEvent: any = { action: "shell", sessionID: sessionId, effect: "ask", resources: [] };
      await permHook!(readyEvent);
      expect(readyEvent.effect).toBe("allow");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("Fix9 HIGH 2: reconcile/DB errors surface through empty exit, terminal exit, completion (RPC+tool) and restore", async () => {
    const makeHarness = async (prefix: string, opts?: { roleModels?: Record<string, string> }) => {
      const root = mkdtempSync(join(tmpdir(), prefix));
      const repoDir = join(root, "repo");
      const dbPath = join(root, "data", "board.db");
      execFileSync("git", ["init", repoDir], { stdio: "ignore" });
      const h = createHarness(repoDir, dbPath);
      (h.ctx as any).options.stallTimeoutMs = 5 * 60_000;
      if (opts?.roleModels) (h.ctx as any).options.roleModels = opts.roleModels;
      return { root, repoDir, dbPath, ...h };
    };
    const corruptLeaseForStale = async (dbPath: string, dir: string, sessionId: string) => {
      await withRawDb(dbPath, dir, async (raw) => {
        raw
          .prepare(
            "UPDATE session_lifecycle SET lease_token = 'foreign-holder', epoch = epoch + 1, lease_expires_at = 0 WHERE session_id = ?",
          )
          .run(sessionId);
      });
    };
    // --- empty exit ---
    {
      const { root, ctx, dbPath } = await makeHarness("colony-fix9-h2-empty-");
      const sessionId = "sess_reenter";
      let inject = false;
      let cleanupHostCalled = false;
      const origUpdate = ctx.session.update;
      ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
        if (inject && arg?.sessionID === sessionId) {
          if (!cleanupHostCalled) {
            cleanupHostCalled = true;
            // Simulate a takeover that superseded this lease while the host
            // call was in flight.
            await corruptLeaseForStale(dbPath, join(root, "data"), sessionId);
            throw new Error("cleanup host failed");
          }
          throw new Error("reconcile boom");
        }
        if (o?.signal?.aborted) throw new Error("late aborted");
        return origUpdate ? await origUpdate(arg) : undefined;
      };
      const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
      try {
        const handlers = (ctx as any)._rpcHandlers;
        inject = true;
        const res = (await handlers.completeColony({
          colonyId: "",
          exitSession: true,
          callerSessionId: sessionId,
          sessionId,
          summary: "Exit",
        })) as any;
        expect(res.ok).toBe(false);
        expect(String(res.error)).toContain("reconcile boom");
        await withRawDb(dbPath, join(root, "data"), async (raw) => {
          const life = raw
            .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
            .get(sessionId) as any;
          expect(Number(life.host_state_dirty)).toBe(1);
        });
      } finally {
        await cleanup();
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    }
    // --- terminal exit ---
    {
      const { root, ctx, dbPath } = await makeHarness("colony-fix9-h2-terminal-");
      const sessionId = "sess_reenter";
      let inject = false;
      let cleanupHostCalled = false;
      const origUpdate = ctx.session.update;
      ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
        if (inject && arg?.sessionID === sessionId) {
          if (!cleanupHostCalled) {
            cleanupHostCalled = true;
            await corruptLeaseForStale(dbPath, join(root, "data"), sessionId);
            throw new Error("cleanup host failed");
          }
          throw new Error("reconcile boom");
        }
        if (o?.signal?.aborted) throw new Error("late aborted");
        return origUpdate ? await origUpdate(arg) : undefined;
      };
      const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
      try {
        const handlers = (ctx as any)._rpcHandlers;
        const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
        await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
        const snap = await handlers.getColonySnapshot({ sessionId });
        const colonyId = snap.colony.id as string;
        const finished = (await handlers.completeColony({ colonyId, callerSessionId: sessionId })) as any;
        expect(finished.ok).toBe(true);
        inject = true;
        const res = (await handlers.completeColony({
          colonyId,
          exitSession: true,
          callerSessionId: sessionId,
          sessionId,
          summary: "Delayed exit",
        })) as any;
        expect(res.ok).toBe(false);
        expect(String(res.error)).toContain("reconcile boom");
        await withRawDb(dbPath, join(root, "data"), async (raw) => {
          const life = raw
            .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
            .get(sessionId) as any;
          expect(Number(life.host_state_dirty)).toBe(1);
        });
      } finally {
        await cleanup();
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    }
    // --- normal completion via RPC and tool ---
    for (const mode of ["rpc", "tool"] as const) {
      const { root, ctx, tools, dbPath } = await makeHarness(`colony-fix9-h2-complete-${mode}-`);
      const sessionId = "sess_reenter";
      let inject = false;
      let cleanupHostCalled = false;
      const origUpdate = ctx.session.update;
      ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
        if (inject && arg?.sessionID === sessionId) {
          if (!cleanupHostCalled) {
            cleanupHostCalled = true;
            await corruptLeaseForStale(dbPath, join(root, "data"), sessionId);
            throw new Error("cleanup host failed");
          }
          throw new Error("reconcile boom");
        }
        if (o?.signal?.aborted) throw new Error("late aborted");
        return origUpdate ? await origUpdate(arg) : undefined;
      };
      const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
      try {
        const handlers = (ctx as any)._rpcHandlers;
        const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
        await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
        const snap = await handlers.getColonySnapshot({ sessionId });
        const colonyId = snap.colony.id as string;
        inject = true;
        const res =
          mode === "rpc"
            ? ((await handlers.completeColony({ colonyId, callerSessionId: sessionId })) as any)
            : JSON.parse((await tools.get("colony")!.execute({ action: "complete" }, { sessionID: sessionId })).content);
        expect(res.ok).toBe(false);
        expect(String(res.error)).toContain("reconcile boom");
        expect(res.status).toBe("completed");
        await withRawDb(dbPath, join(root, "data"), async (raw) => {
          const life = raw
            .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
            .get(sessionId) as any;
          expect(Number(life.host_state_dirty)).toBe(1);
        });
      } finally {
        await cleanup();
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    }
    // --- model restore failure surfaces on completion ---
    {
      const { root, ctx, dbPath } = await makeHarness("colony-fix9-h2-restore-", {
        roleModels: { coordinator: "openai/gpt-5.4" },
      });
      const sessionId = "sess_reenter";
      let model = { providerID: "anthropic", id: "claude-sonnet-4-6" };
      ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...model } });
      ctx.session.switchModel = async (input: any) => {
        if (input?.sessionID !== sessionId) return;
        if (input.model?.id === "claude-sonnet-4-6") throw new Error("model restore failed");
        model = { ...input.model };
      };
      let hostPerms: unknown[] = [];
      ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
        if (o?.signal?.aborted) throw new Error("late aborted");
        if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) hostPerms = arg.permissions;
      };
      const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
      try {
        const handlers = (ctx as any)._rpcHandlers;
        const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
        await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
        const snap = await handlers.getColonySnapshot({ sessionId });
        const colonyId = snap.colony.id as string;
        const res = (await handlers.completeColony({ colonyId, callerSessionId: sessionId })) as any;
        expect(res.ok).toBe(false);
        expect(String(res.error)).toContain("model restore failed");
        expect(res.status).toBe("completed");
        expect(hostPerms).toEqual([]);
        await withRawDb(dbPath, join(root, "data"), async (raw) => {
          const life = raw
            .prepare("SELECT desired_colony_id, desired_permissions_json FROM session_lifecycle WHERE session_id = ?")
            .get(sessionId) as any;
          expect(life.desired_colony_id).toBeNull();
          expect(JSON.parse(life.desired_permissions_json)).toEqual([]);
        });
      } finally {
        await cleanup();
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    }
  });


  test("Fix9 HIGH 3: B rollback after failed init clears desired+dirty consistently", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fix9-h3-rollback-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    (ctx as any).options.sessionLifecycleTimeoutMs = 150;
    const sessionId = "sess_reenter";
    let hostPerms: unknown[] | null = null;
    let signalHung!: () => void;
    const hungEntered = new Promise<void>((resolve) => {
      signalHung = resolve;
    });
    let hangOnce = true;
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
      if (hangOnce && arg?.sessionID === sessionId && Array.isArray(arg.permissions) && arg.permissions.length > 0) {
        hangOnce = false;
        signalHung();
        await new Promise<void>(() => {});
      }
      if (o?.signal?.aborted) throw new Error("late aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) hostPerms = arg.permissions;
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    let runPromise: Promise<unknown> | undefined;
    try {
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      runPromise = colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      await hungEntered;
      const outcome = await settleWithin(runPromise!, 2500);
      expect(outcome.settled).toBe(true);
      await waitUntil(async () => {
        const row = await withRawDb(dbPath, join(root, "data"), async (raw) => {
          const colony = raw.prepare("SELECT status, init_state FROM colonies ORDER BY created_at DESC LIMIT 1").get() as any;
          const life = raw
            .prepare("SELECT desired_colony_id, desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
            .get(sessionId) as any;
          return { colony, life };
        });
        return (
          row.colony &&
          row.colony.status === "interrupted" &&
          row.colony.init_state === "failed" &&
          row.life &&
          row.life.desired_colony_id === null &&
          Number(row.life.host_state_dirty) === 0
        );
      }, 3000);
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const life = raw
          .prepare("SELECT desired_colony_id, desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(life.desired_colony_id).toBeNull();
        expect(JSON.parse(life.desired_permissions_json)).toEqual([]);
        expect(Number(life.host_state_dirty)).toBe(0);
      });
      expect(hostPerms).toEqual([]);
      expect(prompts).toHaveLength(0);
    } finally {
      await runPromise?.catch(() => {});
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Fix9 MEDIUM 1: dirty worker session is reconciled colony-wide by coordinator title/plan/wake; still-dirty fails closed", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fix9-m1-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools, prompts, pushEvent } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    (ctx as any).options.sessionLifecycleTimeoutMs = 500;
    const sessionId = "sess_reenter";
    const hostPerms = new Map<string, unknown[]>();
    let failWorkerUpdates = false;
    let workerSessionId = "";
    const origCreate = ctx.session.create;
    ctx.session.create = async (input: any) => {
      const created = await origCreate(input);
      if (created?.id && Array.isArray(input?.permissions)) hostPerms.set(created.id, input.permissions);
      return created;
    };
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late aborted");
      if (arg?.sessionID && Array.isArray(arg.permissions)) {
        if (failWorkerUpdates && arg.sessionID === workerSessionId) throw new Error("worker update failed");
        hostPerms.set(arg.sessionID, arg.permissions);
      }
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", role: "worker", brief: "work" }, { sessionID: sessionId })).content,
      );
      expect(addRes.ok).toBe(true);
      const snap = await handlers.getColonySnapshot({ sessionId });
      const colonyId = snap.colony.id as string;
      workerSessionId = snap.members.find((m: any) => m.name === "w1").session_id;
      // Establish a durable desired snapshot for the worker via a live model switch.
      const roleRes = (await handlers.setRoleModel({ role: "worker", model: "openai/gpt-5.4", colonyId })) as any;
      expect(roleRes.ok).toBe(true);
      const workerPerms = hostPerms.get(workerSessionId);
      expect(Array.isArray(workerPerms)).toBe(true);
      const oldTitle = (await handlers.getColonySnapshot({ sessionId })).colony.title;

      // Phase A: worker dirty + host update fails -> title/plan fail closed with zero mutations.
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        raw.prepare("UPDATE session_lifecycle SET host_state_dirty = 1 WHERE session_id = ?").run(workerSessionId);
      });
      failWorkerUpdates = true;
      const blockedTitle = JSON.parse((await colonyTool.execute({ action: "title", title: "BlockedTitle" }, { sessionID: sessionId })).content);
      expect(blockedTitle.ok).toBe(false);
      const postsBeforePlan = await withRawDb(dbPath, join(root, "data"), async (raw) =>
        Number((raw.prepare("SELECT COUNT(*) AS c FROM board_posts WHERE colony_id = ?").get(colonyId) as any).c),
      );
      const blockedPlan = JSON.parse((await colonyTool.execute({ action: "plan", tasks: ["u1"] }, { sessionID: sessionId })).content);
      expect(blockedPlan.ok).toBe(false);
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const colony = raw.prepare("SELECT title FROM colonies WHERE id = ?").get(colonyId) as any;
        expect(colony.title).toBe(oldTitle);
        expect(Number((raw.prepare("SELECT COUNT(*) AS c FROM colony_tasks WHERE colony_id = ?").get(colonyId) as any).c)).toBe(0);
        expect(Number((raw.prepare("SELECT COUNT(*) AS c FROM board_posts WHERE colony_id = ?").get(colonyId) as any).c)).toBe(postsBeforePlan);
        const life = raw.prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?").get(workerSessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(1);
      });

      // Phase B: host recovers -> coordinator title reconciles the dirty WORKER session, then succeeds.
      failWorkerUpdates = false;
      const okTitle = JSON.parse((await colonyTool.execute({ action: "title", title: "RecoveredTitle" }, { sessionID: sessionId })).content);
      expect(okTitle.ok).toBe(true);
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const colony = raw.prepare("SELECT title FROM colonies WHERE id = ?").get(colonyId) as any;
        expect(colony.title).toBe("RecoveredTitle");
        const life = raw.prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?").get(workerSessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(0);
        expect(inspector.getColonyDispatchReadiness(colonyId).ready).toBe(true);
      });
      expect(hostPerms.get(workerSessionId)).toEqual(workerPerms as any);

      // Phase C: dirty worker + wake-to-worker reconciles lazily then dispatches.
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        raw.prepare("UPDATE session_lifecycle SET host_state_dirty = 1 WHERE session_id = ?").run(workerSessionId);
        raw.prepare("UPDATE members SET state = 'waiting', last_read_seq = 0 WHERE name = 'w1' AND colony_id = ?").run(colonyId);
        const maxSeq = Number(
          (raw.prepare("SELECT COALESCE(MAX(colony_seq), 0) AS s FROM board_posts WHERE colony_id = ?").get(colonyId) as any).s,
        );
        raw
          .prepare(
            `INSERT INTO board_posts (colony_id, colony_seq, channel, author_name, mentions_json, channel_mentions_json, is_all, body, created_at)
             VALUES (?, ?, 'main', 'coordinator', '["w1"]', '[]', 0, '@w1 please continue', ?)`,
          )
          .run(colonyId, maxSeq + 1, Date.now());
      });
      const promptsBeforeWake = prompts.length;
      pushEvent({ type: "session.idle", data: { sessionID: workerSessionId } });
      await waitUntil(
        () =>
          prompts.length > promptsBeforeWake &&
          prompts.some((p: any) => p.sessionID === workerSessionId && p.text.includes("BOARD WAKE-UP")),
        3000,
      );
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const life = raw.prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?").get(workerSessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(0);
      });
      expect(hostPerms.get(workerSessionId)).toEqual(workerPerms as any);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Fix9 MEDIUM 2: post-init reconcile failure DURING FIRST INIT surfaces as /colony error; ready colony stays dirty and blocks title/plan", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fix9-m2-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    const synthetics: string[] = [];
    ctx.session.synthetic = async (arg: any) => {
      synthetics.push(String(arg?.text ?? ""));
    };
    ctx.session.get = async (arg: any) => ({
      id: arg?.sessionID,
      model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
    });
    let updateCalls = 0;
    let failReconcile = true;
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        updateCalls++;
        if (updateCalls === 1) {
          // Make the DURING-INIT host state dirty (simulating an uncertain
          // stale outcome) so the post-init lifecycle.reconcile path runs.
          await withRawDb(dbPath, join(root, "data"), async (raw) => {
            raw.prepare("UPDATE session_lifecycle SET host_state_dirty = 1 WHERE session_id = ?").run(sessionId);
          });
          return origUpdate ? await origUpdate(arg) : undefined;
        }
        if (failReconcile) {
          throw new Error("post-init reconcile fail");
        }
      }
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "ShouldNotPrompt" });
      // First init failed in post-init reconcile: no prompt dispatched, clear
      // error surfaced.
      expect(prompts.filter((p: any) => p.sessionID === sessionId && p.text.includes("User request:"))).toHaveLength(0);
      expect(prompts.some((p: any) => p.text.includes("ShouldNotPrompt"))).toBe(false);
      expect(updateCalls).toBeGreaterThanOrEqual(2);
      expect(synthetics.length).toBeGreaterThan(0);
      expect(synthetics[synthetics.length - 1]).toMatch(/could not verify host state|post-init reconcile fail/i);
      // The colony is durably ready but dirty/fail-closed; desired snapshot is
      // retained (not rolled back).
      let colonyId = "";
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const colony = raw
          .prepare("SELECT id, status, init_state FROM colonies ORDER BY created_at DESC LIMIT 1")
          .get() as any;
        colonyId = colony.id;
        expect(colony.status).toBe("running");
        expect(colony.init_state).toBe("ready");
        const life = raw
          .prepare("SELECT desired_colony_id, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(life.desired_colony_id).toBe(colonyId);
        expect(Number(life.host_state_dirty)).toBe(1);
        const readiness = inspector.getColonyDispatchReadiness(colonyId);
        expect(readiness.ready).toBe(false);
        expect(readiness.reason).toBe("host_dirty");
      });
      const oldTitle = (await handlers.getColonySnapshot({ sessionId })).colony.title;
      const postsBefore = await withRawDb(dbPath, join(root, "data"), async (raw) =>
        Number((raw.prepare("SELECT COUNT(*) AS c FROM board_posts WHERE colony_id = ?").get(colonyId) as any).c),
      );

      // title: zero mutation (lazy reconcile also fails while host rejects).
      const titleRes = JSON.parse((await colonyTool.execute({ action: "title", title: "BlockedTitle" }, { sessionID: sessionId })).content);
      expect(titleRes.ok).toBe(false);
      // plan: zero mutations/posts.
      const planRes = JSON.parse((await colonyTool.execute({ action: "plan", tasks: ["u1"] }, { sessionID: sessionId })).content);
      expect(planRes.ok).toBe(false);
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const colony = raw.prepare("SELECT title FROM colonies WHERE id = ?").get(colonyId) as any;
        expect(colony.title).toBe(oldTitle);
        expect(Number((raw.prepare("SELECT COUNT(*) AS c FROM colony_tasks WHERE colony_id = ?").get(colonyId) as any).c)).toBe(0);
        expect(Number((raw.prepare("SELECT COUNT(*) AS c FROM board_posts WHERE colony_id = ?").get(colonyId) as any).c)).toBe(postsBefore);
        const life = raw.prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?").get(sessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(1);
      });
      failReconcile = false;
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Fix9 MEDIUM 4: startup expires stale-colony desired and reconciles dirty consistently", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fix9-m4-startup-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const sessionId = "sess_reenter";
    const stalePerms = [{ permission: "edit", pattern: "*", action: "allow" }];
    mkdirSync(join(root, "data"), { recursive: true });
    {
      const raw = await openSqliteDatabase(dbPath);
      const db = new ColonyBoardDB(raw, join(root, "data"));
      try {
        const created = db.createColonyWithCoordinator({
          title: "Stale A",
          objective: "startup stale",
          coordinatorSessionId: sessionId,
          workspaceDir: repoDir,
          ownerInstance: "dead-instance",
        });
        expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
        raw.prepare("UPDATE colonies SET owner_pid = 999999, init_state = 'pending' WHERE id = ?").run(created.colony.id);
        raw
          .prepare(
            `INSERT INTO session_lifecycle
               (session_id, epoch, lease_expires_at, desired_colony_id, desired_permissions_json, desired_model_json, desired_version, host_state_dirty, updated_at)
             VALUES (?, 0, 0, ?, ?, NULL, 1, 1, ?)`,
          )
          .run(sessionId, created.colony.id, JSON.stringify(stalePerms), Date.now());
      } finally {
        db.close();
      }
    }
    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).sessionID = sessionId;
    let hostPermissions: unknown[] | null = stalePerms.map((p) => ({ ...p }));
    const updateCalls: Array<{ sessionID: string; permissions: unknown }> = [];
    ctx.session.update = async (arg: any) => {
      updateCalls.push({ sessionID: arg?.sessionID, permissions: arg?.permissions });
      hostPermissions = arg?.permissions ?? [];
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const colony = raw.prepare("SELECT id, status, init_state FROM colonies WHERE title = 'Stale A'").get() as any;
        expect(colony.status).toBe("interrupted");
        expect(colony.init_state).toBe("failed");
        const life = raw
          .prepare("SELECT desired_colony_id, desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(life.desired_colony_id).toBeNull();
        expect(JSON.parse(life.desired_permissions_json)).toEqual([]);
        expect(Number(life.host_state_dirty)).toBe(0);
        expect(inspector.getColonyDispatchReadiness(colony.id).ready).toBe(false);
      });
      expect(hostPermissions).toEqual([]);
      expect(updateCalls.some((u) => u.sessionID === sessionId)).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Fix9 MEDIUM 4: orphan reclaim clears desired+dirty and coordinator permissions fenced", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fix9-m4-orphan-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 25;
    const oldSession = "sess_reenter";
    const hostPerms = new Map<string, unknown[]>();
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late aborted");
      if (arg?.sessionID && Array.isArray(arg.permissions)) hostPerms.set(arg.sessionID, arg.permissions);
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      await colonyCmd.execute({ sessionID: oldSession, prompt: "First task" });
      const snapA = await handlers.getColonySnapshot({ sessionId: oldSession });
      const colonyA = snapA.colony.id as string;
      const oldPerms = hostPerms.get(oldSession);
      expect(Array.isArray(oldPerms)).toBe(true);
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const oldTs = Date.now() - 60_000;
        raw.prepare("UPDATE colonies SET updated_at = ? WHERE id = ?").run(oldTs, colonyA);
        raw.prepare("UPDATE members SET last_active_at = ? WHERE colony_id = ?").run(oldTs, colonyA);
        raw.prepare("UPDATE board_posts SET created_at = ? WHERE colony_id = ?").run(oldTs, colonyA);
        raw.prepare("UPDATE session_lifecycle SET host_state_dirty = 1 WHERE session_id = ?").run(oldSession);
        expect(inspector.getColonyDispatchReadiness(colonyA).ready).toBe(false);
      });
      // A different session's /colony reclaims the idle orphan.
      await colonyCmd.execute({ sessionID: "sess_new", prompt: "Second task" });
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const oldColony = raw.prepare("SELECT status FROM colonies WHERE id = ?").get(colonyA) as any;
        expect(oldColony.status).toBe("interrupted");
        const lifeOld = raw
          .prepare("SELECT desired_colony_id, desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(oldSession) as any;
        expect(lifeOld.desired_colony_id).toBeNull();
        expect(JSON.parse(lifeOld.desired_permissions_json)).toEqual([]);
        expect(Number(lifeOld.host_state_dirty)).toBe(0);
        const active = raw.prepare("SELECT id, status, init_state FROM colonies WHERE status = 'running'").get() as any;
        expect(active).toBeDefined();
        expect(active.id).not.toBe(colonyA);
        expect(active.init_state).toBe("ready");
        expect(inspector.getColonyDispatchReadiness(active.id).ready).toBe(true);
      });
      expect(hostPerms.get(oldSession)).toEqual([]);
      expect(prompts.some((p: any) => p.sessionID === "sess_new" && p.text.includes("Second task"))).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Fix9 MEDIUM 5: colony complete succeeds for failed+dirty colony and successor can start intact", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fix9-m5-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    let hostPerms: unknown[] | null = null;
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) throw new Error("late aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) hostPerms = arg.permissions;
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const snap = await handlers.getColonySnapshot({ sessionId });
      const colonyA = snap.colony.id as string;
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        raw.prepare("UPDATE colonies SET init_state = 'failed', init_error = 'forced failed' WHERE id = ?").run(colonyA);
        raw.prepare("UPDATE session_lifecycle SET host_state_dirty = 1 WHERE session_id = ?").run(sessionId);
      });
      const completeRes = JSON.parse((await colonyTool.execute({ action: "complete" }, { sessionID: sessionId })).content);
      expect(completeRes.ok).toBe(true);
      expect(completeRes.status).toBe("completed");
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const colony = raw.prepare("SELECT status FROM colonies WHERE id = ?").get(colonyA) as any;
        expect(colony.status).toBe("completed");
        const life = raw
          .prepare("SELECT desired_colony_id, desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(life.desired_colony_id).toBeNull();
        expect(JSON.parse(life.desired_permissions_json)).toEqual([]);
        expect(Number(life.host_state_dirty)).toBe(0);
      });
      expect(hostPerms).toEqual([]);

      // Successor colony starts clean and ready with permissions before prompt.
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Successor task" });
      const snapB = await handlers.getColonySnapshot({ sessionId });
      expect(snapB.colony.status).toBe("running");
      expect(prompts.filter((p: any) => p.sessionID === sessionId && p.text.includes("User request:"))).toHaveLength(2);
      expect(Array.isArray(hostPerms) && (hostPerms as unknown[]).length > 0).toBe(true);
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const colonyB = raw
          .prepare("SELECT status, init_state FROM colonies WHERE id = ?")
          .get(snapB.colony.id) as any;
        expect(colonyB.status).toBe("running");
        expect(colonyB.init_state).toBe("ready");
      });
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Fix9 LOW 1: completing colony fast-fails WITHOUT entering lock/takeover while a live lease is held", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-fix9-l1-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    // waitBudgetMs is >= 2000ms, so entering the lifecycle lock against the
    // live holder below would stall past the 1000ms assertion.
    (ctx as any).options.sessionLifecycleTimeoutMs = 150;
    const sessionId = "sess_reenter";
    const synthetics: string[] = [];
    ctx.session.synthetic = async (arg: any) => {
      synthetics.push(String(arg?.text ?? ""));
    };
    let hostUpdates = 0;
    let hostSwitches = 0;
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
      hostUpdates++;
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      hostSwitches++;
      return origSwitch ? await origSwitch(input) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const snap = await handlers.getColonySnapshot({ sessionId });
      const colonyId = snap.colony.id as string;
      const liveExpiry = Date.now() + 60_000;
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        raw.prepare("UPDATE colonies SET status = 'completing' WHERE id = ?").run(colonyId);
        raw
          .prepare(
            `UPDATE session_lifecycle
                SET epoch = 7, next_epoch = 7, lease_token = 'live-holder', lease_pid = ?,
                    lease_instance = 'holder-instance', lease_operation = 'lifecycle',
                    lease_colony_id = NULL, lease_expires_at = ?, updated_at = ?
              WHERE session_id = ?`,
          )
          .run(process.pid, liveExpiry, Date.now(), sessionId);
      });
      const updatesBefore = hostUpdates;
      const switchesBefore = hostSwitches;
      const started = Date.now();
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Completing task" });
      const elapsed = Date.now() - started;
      // Fast fail: completed well before the bounded live-lease wait budget.
      expect(elapsed).toBeLessThan(1000);
      expect(hostUpdates).toBe(updatesBefore);
      expect(hostSwitches).toBe(switchesBefore);
      expect(prompts.filter((p: any) => p.sessionID === sessionId && p.text.includes("User request:"))).toHaveLength(1);
      expect(synthetics.length).toBeGreaterThan(0);
      expect(synthetics[synthetics.length - 1]).toMatch(/not ready|not_running|completing/i);
      // The live holder's lease/epoch was never touched (no lock entry, no
      // takeover, no heartbeat/extend).
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const life = raw
          .prepare("SELECT epoch, next_epoch, lease_token, lease_expires_at FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(Number(life.epoch)).toBe(7);
        expect(Number(life.next_epoch)).toBe(7);
        expect(life.lease_token).toBe("live-holder");
        expect(Number(life.lease_expires_at)).toBe(liveExpiry);
        expect(inspector.isSessionLifecycleLeaseCurrent(sessionId, "live-holder", 7)).toBe(true);
      });
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Fix9 LOW 2: dirty flip before wake final readiness check leaves member not working and wake seq unadvanced", async () => {
    const member: any = {
      id: "m1",
      colony_id: "c1",
      name: "w1",
      role: "worker",
      state: "waiting",
      paused_quota: 0,
      last_read_seq: 0,
      wake_mode: "any",
      session_id: "s1",
      last_post_seq: 0,
    };
    let readinessCalls = 0;
    const stateChanges: unknown[][] = [];
    const promptCalls: unknown[] = [];
    const fakeDb: any = {
      getMemberById: (id: string) => (id === "m1" ? { ...member } : undefined),
      getColony: () => ({ id: "c1", status: "running", init_state: "ready" }),
      getColonyDispatchReadiness: (id: string) => {
        readinessCalls++;
        const ready = readinessCalls <= 2;
        return {
          ready,
          colonyId: id,
          initState: "ready",
          rawInitState: "ready",
          hostStateDirty: !ready,
          reason: ready ? "ok" : "host_dirty",
        };
      },
      getPostsPage: () => ({
        posts: [
          {
            colony_id: "c1",
            colony_seq: 5,
            channel: "main",
            author_name: "coordinator",
            body: "@w1 please continue",
            mentions_json: '["w1"]',
            channel_mentions_json: "[]",
            is_all: 0,
          },
        ],
        hasMore: false,
      }),
      getMemberChannels: () => ["main"],
      setMemberState: (...args: unknown[]) => {
        stateChanges.push(args);
        return true;
      },
      advanceReadCursor: () => {},
    };
    const wake = createWakeController({
      db: fakeDb,
      getAutoSpawnVerifier: () => false,
      waiters: new Map(),
      promptSession: async (...args: unknown[]) => {
        promptCalls.push(args);
      },
      emitColonyChanged: () => {},
      isRuntimeActive: () => true,
      spawnVerifier: async () => ({}),
    });
    const trigger: any = {
      colony_id: "c1",
      colony_seq: 5,
      channel: "main",
      author_name: "coordinator",
      body: "@w1 please continue",
      mentions_json: '["w1"]',
      channel_mentions_json: "[]",
      is_all: 0,
    };
    await wake.wakeMember(member, trigger);
    expect(readinessCalls).toBeGreaterThanOrEqual(3);
    expect(stateChanges).toHaveLength(0);
    expect(promptCalls).toHaveLength(0);
    expect(wake.getLastWakeSeq("m1")).toBe(0);
  });

  test("Round 9 HIGH 1: focused coordinator setRoleModel works after completed colony history; active pending/failed still refused with zero host calls", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r9-h1-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    const shared = {
      model: { providerID: "anthropic", id: "claude-sonnet-4-6" } as {
        providerID: string;
        id: string;
        variant?: string;
      },
    };
    const switchCalls: Array<{ sessionID: string; model: any }> = [];
    ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...shared.model } });
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any) => {
      switchCalls.push({ sessionID: input.sessionID, model: { ...input.model } });
      if (input?.sessionID === sessionId) shared.model = { ...input.model };
      return origSwitch ? await origSwitch(input) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const snapA = await handlers.getColonySnapshot({ sessionId });
      const colonyA = snapA.colony.id as string;
      const completed = (await handlers.completeColony({
        colonyId: colonyA,
        exitSession: true,
        callerSessionId: sessionId,
        sessionId,
        summary: "done",
      })) as any;
      expect(completed.ok).toBe(true);
      // No active colony now; latest membership is historical killed
      // coordinator of a completed colony.
      await withRawDb(dbPath, join(root, "data"), async (_raw, inspector) => {
        expect(inspector.getActiveMemberBySession(sessionId)).toBeUndefined();
        expect(inspector.getLatestMemberBySession(sessionId)?.role).toBe("coordinator");
      });
      switchCalls.length = 0;
      const res = (await handlers.setRoleModel({
        role: "coordinator",
        model: "openai/gpt-5.4",
        sessionId,
      })) as any;
      expect(res.ok).toBe(true);
      expect(switchCalls.filter((c) => c.sessionID === sessionId)).toHaveLength(1);
      expect(switchCalls[0].model).toMatchObject({ providerID: "openai", id: "gpt-5.4" });
      // Desired snapshot updated under the fenced lifecycle lease.
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const life = raw
          .prepare(
            "SELECT desired_colony_id, desired_permissions_json, desired_model_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?",
          )
          .get(sessionId) as any;
        expect(life.desired_colony_id).toBeNull();
        expect(JSON.parse(life.desired_permissions_json)).toEqual([]);
        expect(JSON.parse(life.desired_model_json)).toEqual({ providerID: "openai", id: "gpt-5.4" });
        expect(Number(life.host_state_dirty)).toBe(0);
      });

      // Active pending/failed colony: still refused with ZERO host calls.
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Second task" });
      const snapB = await handlers.getColonySnapshot({ sessionId });
      const colonyB = snapB.colony.id as string;
      for (const state of ["pending", "failed"] as const) {
        await withRawDb(dbPath, join(root, "data"), async (raw) => {
          raw.prepare("UPDATE colonies SET init_state = ? WHERE id = ?").run(state, colonyB);
        });
        const switchesBefore = switchCalls.length;
        const refused = (await handlers.setRoleModel({
          role: "coordinator",
          model: "anthropic/claude-sonnet-4-6",
          sessionId,
        })) as any;
        expect(refused.ok).toBe(false);
        expect(String(refused.error)).toMatch(/not ready/i);
        expect(switchCalls.length).toBe(switchesBefore);
      }
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 9 HIGH 2: BUSY on dirty mark during stale settlement keeps readiness fail-closed via pending registry; durable dirty persists before recovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r9-h2-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    const sessionId = "sess_r9_h2";
    const P_STALE = [{ permission: "edit", pattern: "*", action: "deny" }];
    const P_SUCC = [{ permission: "bash", pattern: "*", action: "allow" }];
    let sharedPermissions: unknown[] | null = null;
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let signalAEntered!: () => void;
    const aEntered = new Promise<void>((resolve) => {
      signalAEntered = resolve;
    });
    let phase: "a" | "b" | "failReconcile" | "setup" = "setup";
    let busy = false;
    let markAttempts = 0;
    const origMark = db.markSessionLifecycleDirty.bind(db);
    db.markSessionLifecycleDirty = (sid: string) => {
      markAttempts++;
      if (busy) {
        const err = new Error("SQLITE_BUSY: injected dirty mark") as Error & { code?: string };
        err.code = "SQLITE_BUSY";
        throw err;
      }
      return origMark(sid);
    };
    const host = {
      updatePermissions: async (_sid: string, perms: unknown[], _signal: AbortSignal) => {
        if (phase === "a" && JSON.stringify(perms) === JSON.stringify(P_STALE)) {
          sharedPermissions = perms;
          signalAEntered();
          await gateA;
          // The stale host call lands LATE (after B's successor state).
          sharedPermissions = perms;
          return;
        }
        if (phase === "failReconcile" && JSON.stringify(perms) === JSON.stringify(P_SUCC)) {
          throw new Error("reconcile host unavailable");
        }
        sharedPermissions = perms;
      },
      switchModel: async () => {},
    };
    let coordA: ReturnType<typeof createSessionLifecycleCoordinator> | undefined;
    let coordB: ReturnType<typeof createSessionLifecycleCoordinator> | undefined;
    let coordC: ReturnType<typeof createSessionLifecycleCoordinator> | undefined;
    try {
      const created = db.createColonyWithCoordinator({
        title: "H2",
        objective: "busy stale settlement",
        coordinatorSessionId: sessionId,
        workspaceDir: dir,
      });
      expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
      coordA = createSessionLifecycleCoordinator(2000, { db, instanceId: "inst-a", host, leaseTtlMs: 100 });
      phase = "a";
      const opA = coordA.withSessionLifecycleLock(sessionId, async (lifecycle) => {
        expect(lifecycle.setDesired({ colonyId: created.colony.id, permissions: P_STALE, model: null })).toBe(true);
        await lifecycle.mutate("session.update", (signal) => host.updatePermissions(sessionId, P_STALE, signal));
      });
      await aEntered;
      // Simulate A's lease expiring and a takeover while its host call is in flight.
      const rowA = db.getSessionLifecycleState(sessionId)!;
      const corruptEpoch = Math.max(Number(rowA.epoch) + 1, Number(rowA.next_epoch ?? 0) + 1);
      sqlite
        .prepare(
          "UPDATE session_lifecycle SET lease_token = 'foreign', epoch = ?, next_epoch = ?, lease_expires_at = 0 WHERE session_id = ?",
        )
        .run(corruptEpoch, corruptEpoch, sessionId);
      phase = "b";
      coordB = createSessionLifecycleCoordinator(2000, { db, instanceId: "inst-b", host, leaseTtlMs: 100 });
      await coordB.withSessionLifecycleLock(sessionId, async (lifecycle) => {
        expect(lifecycle.setDesired({ colonyId: created.colony.id, permissions: P_SUCC, model: null })).toBe(true);
        await lifecycle.mutate("session.update", (signal) => host.updatePermissions(sessionId, P_SUCC, signal));
      });
      expect(JSON.stringify(sharedPermissions)).toBe(JSON.stringify(P_SUCC));
      // Late A settlement: host clobbered back to P_STALE; mark dirty is BUSY
      // and compensation reconcile fails.
      phase = "failReconcile";
      busy = true;
      releaseA();
      const outcome = await settleWithin(opA, 3000);
      expect(outcome.settled).toBe(true);
      if (outcome.settled) expect(outcome.error).toBeInstanceOf(Error);
      expect(JSON.stringify(sharedPermissions)).toBe(JSON.stringify(P_STALE));
      expect(db.isSessionLifecycleDirtyPending(sessionId)).toBe(true);
      expect(markAttempts).toBeGreaterThan(0);
      const rawBefore = sqlite
        .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
        .get(sessionId) as any;
      expect(Number(rawBefore?.host_state_dirty ?? 0)).toBe(0);
      const readinessWhileBusy = db.getColonyDispatchReadiness(created.colony.id);
      expect(readinessWhileBusy.ready).toBe(false);
      expect(readinessWhileBusy.reason).toBe("host_dirty");
      expect(readinessWhileBusy.hostStateDirty).toBe(true);
      // BUSY clears: a readiness/startup read retries and persists durable dirty=1.
      busy = false;
      phase = "setup";
      const readinessAfterBusy = db.getColonyDispatchReadiness(created.colony.id);
      expect(readinessAfterBusy.ready).toBe(false);
      expect(readinessAfterBusy.reason).toBe("host_dirty");
      expect(db.isSessionLifecycleDirtyPending(sessionId)).toBe(false);
      const rawAfter = sqlite
        .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
        .get(sessionId) as any;
      expect(Number(rawAfter.host_state_dirty)).toBe(1);
      expect(db.listSessionLifecycleDirtySessions()).toContain(sessionId);
      // Recovery after BUSY clears restores successor desired and clears dirty
      // only after a verified reconcile pass.
      coordC = createSessionLifecycleCoordinator(2000, { db, instanceId: "inst-c", host, leaseTtlMs: 100 });
      await coordC.reconcileSessionHostState(sessionId);
      expect(JSON.stringify(sharedPermissions)).toBe(JSON.stringify(P_SUCC));
      const rawRecovered = sqlite
        .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
        .get(sessionId) as any;
      expect(Number(rawRecovered.host_state_dirty)).toBe(0);
      expect(db.getColonyDispatchReadiness(created.colony.id).ready).toBe(true);
    } finally {
      releaseA?.();
      await coordA?.drainBackgroundWork();
      await coordB?.drainBackgroundWork();
      await coordC?.drainBackgroundWork();
      db.markSessionLifecycleDirty = origMark;
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("Round 9 MEDIUM 2: heartbeat tick during foreign hold does not permanently stop A's heartbeat; hand-back revives lease before expiry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r9-m2-hb-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    const sessionId = "sess_hb_live";
    const leaseTtlMs = 150; // heartbeat interval = 50ms
    const coord = createSessionLifecycleCoordinator(5000, {
      db,
      instanceId: "inst-hb-a",
      host: { updatePermissions: async () => {}, switchModel: async () => {} },
      leaseTtlMs,
    });
    let releaseA!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let signalAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => {
      signalAcquired = resolve;
    });
    let leaseRef: any;
    let tokenA = "";
    let epochA = 0;
    let op: Promise<void> | undefined;
    try {
      op = coord.withSessionLifecycleLock(sessionId, async (lifecycle) => {
        leaseRef = lifecycle.lease!;
        tokenA = leaseRef.token;
        epochA = leaseRef.epoch;
        signalAcquired();
        await gate;
        expect(lifecycle.setDesired({ colonyId: null, permissions: [], model: null })).toBe(true);
        lifecycle.assertCurrent("resumed after foreign speculation");
      });
      await acquired;
      // Expire A's lease externally (simulates an event-loop stall).
      sqlite.prepare("UPDATE session_lifecycle SET lease_expires_at = 0 WHERE session_id = ?").run(sessionId);
      const leaseB = db.tryAcquireSessionLifecycleLease({
        sessionId,
        token: "B-token",
        operation: "lifecycle",
        pid: process.pid,
        instanceId: "inst-hb-b",
        ttlMs: 5000,
      });
      expect(leaseB).not.toBeNull();
      const epochB = leaseB!.epoch;
      expect(epochB).toBeGreaterThan(epochA);
      expect(leaseB!.restore?.lease_token).toBe(tokenA);
      // Hold B across multiple of A's heartbeat ticks (all renew attempts fail
      // while B owns the lease); the old heartbeat cleared its interval here.
      await new Promise((resolve) => setTimeout(resolve, 190));
      expect(db.isSessionLifecycleLeaseCurrent(sessionId, tokenA, epochA)).toBe(false);
      // B did no fenced work: hand back with a SHORT TTL.
      expect(
        db.releaseSessionLifecycleLease(sessionId, "B-token", {
          epoch: epochB,
          restore: leaseB!.restore!,
          ttlMs: 120,
        }),
      ).toBe(true);
      const restored = db.getSessionLifecycleState(sessionId)!;
      expect(restored.lease_token).toBe(tokenA);
      expect(Number(restored.epoch)).toBe(epochB);
      const restoredExpiry = Number(restored.lease_expires_at);
      // Wait past the restored short TTL: only a resumed A heartbeat can have
      // extended it.
      await new Promise((resolve) => setTimeout(resolve, 320));
      const renewed = db.getSessionLifecycleState(sessionId)!;
      expect(renewed.lease_token).toBe(tokenA);
      expect(Number(renewed.lease_expires_at)).toBeGreaterThan(restoredExpiry);
      expect(db.getSessionLifecycleLeaseCurrentEpoch(sessionId, tokenA)).toBe(epochB);
      releaseA();
      await op;
      expect(leaseRef.epoch).toBe(epochB);
    } finally {
      releaseA?.();
      await op?.catch(() => {});
      await coord.drainBackgroundWork();
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("Round 9 MEDIUM 3: missing-member !applied model-switch path compensates after lock release (no wait-budget stall or deadlock)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r9-m3-missing-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    // Large timeout => huge waitBudget (~6.6s) if the buggy in-lock reconcile
    // waited for its own live lease.
    (ctx as any).options.sessionLifecycleTimeoutMs = 3000;
    const sessionId = "sess_reenter";
    const hostModels = new Map<string, any>();
    let workerSessionId = "";
    let deleteMemberOnce = false;
    const OLD_WORKER_MODEL = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
      if (o?.signal?.aborted) throw new Error("late update aborted");
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const origSwitch = ctx.session.switchModel;
    ctx.session.switchModel = async (input: any, o?: { signal?: AbortSignal }) => {
      if (o?.signal?.aborted) throw new Error("late switch aborted");
      if (input?.sessionID === workerSessionId && deleteMemberOnce) {
        deleteMemberOnce = false;
        await withRawDb(dbPath, join(root, "data"), async (raw) => {
          raw.prepare("DELETE FROM members WHERE session_id = ?").run(workerSessionId);
        });
      }
      if (input?.sessionID === workerSessionId) hostModels.set(workerSessionId, { ...input.model });
      return origSwitch ? await origSwitch(input) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", role: "worker", brief: "work" }, { sessionID: sessionId })).content,
      );
      expect(addRes.ok).toBe(true);
      const snap = await handlers.getColonySnapshot({ sessionId });
      const colonyId = snap.colony.id as string;
      workerSessionId = snap.members.find((m: any) => m.name === "w1").session_id;
      const oldWorkerPerms = [{ permission: "edit", pattern: "*", action: "allow" }];
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        raw
          .prepare(
            `INSERT INTO session_lifecycle
               (session_id, epoch, next_epoch, lease_expires_at, desired_colony_id, desired_permissions_json, desired_model_json, desired_version, host_state_dirty, updated_at)
             VALUES (?, 0, 0, 0, ?, ?, ?, 1, 0, ?)
             ON CONFLICT(session_id) DO UPDATE SET
               desired_colony_id = excluded.desired_colony_id,
               desired_permissions_json = excluded.desired_permissions_json,
               desired_model_json = excluded.desired_model_json,
               host_state_dirty = 0`,
          )
          .run(workerSessionId, colonyId, JSON.stringify(oldWorkerPerms), JSON.stringify(OLD_WORKER_MODEL), Date.now());
      });
      hostModels.set(workerSessionId, { ...OLD_WORKER_MODEL });
      deleteMemberOnce = true;
      const started = Date.now();
      const res = (await handlers.setRoleModel({
        role: "worker",
        model: "openai/gpt-5.4",
        colonyId,
      })) as any;
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(1500);
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("no longer exists");
      // Compensation after lock release restored the durable desired model.
      expect(hostModels.get(workerSessionId)).toEqual(OLD_WORKER_MODEL);
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const life = raw
          .prepare("SELECT host_state_dirty, desired_model_json FROM session_lifecycle WHERE session_id = ?")
          .get(workerSessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(0);
        expect(JSON.parse(life.desired_model_json)).toEqual(OLD_WORKER_MODEL);
      });
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 9 MEDIUM 4: pending dirty never abandons after >1s BUSY; readiness/startup retries persist durable marker and restart sees fail-closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r9-m4-"));
    const dbPath = join(dir, "board.db");
    const sqlite = await openSqliteDatabase(dbPath);
    const db = new ColonyBoardDB(sqlite, dir);
    const sessionId = "sess_r9_m4";
    const P = [{ permission: "edit", pattern: "*", action: "allow" }];
    const hostCalls: unknown[][] = [];
    const origMark = db.markSessionLifecycleDirty.bind(db);
    let db1Closed = false;
    try {
      const created = db.createColonyWithCoordinator({
        title: "M4",
        objective: "pending dirty retry",
        coordinatorSessionId: sessionId,
        workspaceDir: dir,
      });
      expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
      // Establish a valid durable desired snapshot so recovery can clear after
      // a verified reconcile.
      const coord = createSessionLifecycleCoordinator(500, {
        db,
        instanceId: "inst-m4",
        host: {
          updatePermissions: async (_sid, perms) => {
            hostCalls.push(perms);
          },
          switchModel: async () => {},
        },
        leaseTtlMs: 80,
      });
      await coord.withSessionLifecycleLock(sessionId, async (lifecycle) => {
        expect(lifecycle.setDesired({ colonyId: created.colony.id, permissions: P, model: null })).toBe(true);
        await lifecycle.mutate("session.update", async () => {});
      });
      await coord.drainBackgroundWork();
      expect(db.getColonyDispatchReadiness(created.colony.id).ready).toBe(true);

      let busy = true;
      db.markSessionLifecycleDirty = (sid: string) => {
        if (busy) {
          const err = new Error("SQLITE_BUSY: injected durable dirty mark") as Error & { code?: string };
          err.code = "SQLITE_BUSY";
          throw err;
        }
        return origMark(sid);
      };
      expect(db.markSessionLifecycleDirtyOrRetry(sessionId)).toBe(false);
      const busyStart = Date.now();
      while (Date.now() - busyStart < 1150) {
        await new Promise((resolve) => setTimeout(resolve, 90));
        const readiness = db.getColonyDispatchReadiness(created.colony.id);
        expect(readiness.ready).toBe(false);
        expect(readiness.reason).toBe("host_dirty");
      }
      expect(db.isSessionLifecycleDirtyPending(sessionId)).toBe(true);
      const rawWhileBusy = sqlite
        .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
        .get(sessionId) as any;
      expect(Number(rawWhileBusy.host_state_dirty)).toBe(0);

      // BUSY clears: the next readiness read retries and persists dirty=1.
      busy = false;
      const afterBusy = db.getColonyDispatchReadiness(created.colony.id);
      expect(afterBusy.ready).toBe(false);
      expect(afterBusy.reason).toBe("host_dirty");
      expect(afterBusy.hostStateDirty).toBe(true);
      expect(db.isSessionLifecycleDirtyPending(sessionId)).toBe(false);
      const rawDurable = sqlite
        .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
        .get(sessionId) as any;
      expect(Number(rawDurable.host_state_dirty)).toBe(1);
      expect(db.listSessionLifecycleDirtySessions()).toContain(sessionId);

      // Simulated restart: a brand-new DB instance on the same file sees the
      // durable dirty marker and fails closed.
      db.markSessionLifecycleDirty = origMark;
      db.close();
      db1Closed = true;
      const sqlite2 = await openSqliteDatabase(dbPath);
      const db2 = new ColonyBoardDB(sqlite2, dir);
      try {
        const restarted = db2.getColonyDispatchReadiness(created.colony.id);
        expect(restarted.ready).toBe(false);
        expect(restarted.hostStateDirty).toBe(true);
        expect(restarted.reason).toBe("host_dirty");
        expect(db2.listSessionLifecycleDirtySessions()).toContain(sessionId);
        // Recovery after BUSY clears: verified reconcile clears durable dirty.
        const coord2 = createSessionLifecycleCoordinator(500, {
          db: db2,
          instanceId: "inst-m4b",
          host: {
            updatePermissions: async (_sid, perms) => {
              hostCalls.push(perms);
            },
            switchModel: async () => {},
          },
          leaseTtlMs: 80,
        });
        await coord2.reconcileSessionHostState(sessionId);
        await coord2.drainBackgroundWork();
        const row2 = sqlite2
          .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(Number(row2.host_state_dirty)).toBe(0);
        const finalReadiness = db2.getColonyDispatchReadiness(created.colony.id);
        expect(finalReadiness.ready).toBe(true);
        expect(hostCalls.length).toBeGreaterThan(0);
        expect(JSON.stringify(hostCalls[hostCalls.length - 1])).toBe(JSON.stringify(P));
      } finally {
        db2.close();
      }
    } finally {
      db.markSessionLifecycleDirty = origMark;
      if (!db1Closed) {
        try {
          db.close();
        } catch {}
      }
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 9 LOW 2: colony completes during dirty-reconcile await -> ensureCoordinator reports not_running (not host_dirty), zero dispatch", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r9-l2-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    const synthetics: string[] = [];
    ctx.session.synthetic = async (arg: any) => {
      synthetics.push(String(arg?.text ?? ""));
    };
    let colonyId = "";
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    let signalEntered!: () => void;
    const updateEntered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    let gateArmed = false;
    let gated = false;
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
      if (o?.signal?.aborted) throw new Error("late aborted");
      if (gateArmed && !gated && arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        gated = true;
        signalEntered();
        await updateGate;
        // Colony completes/terminates while the dirty reconcile host call is
        // in flight.
        await withRawDb(dbPath, join(root, "data"), async (raw) => {
          raw.prepare("UPDATE colonies SET status = 'completed' WHERE id = ?").run(colonyId);
        });
      }
      return origUpdate ? await origUpdate(arg) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const snap = await handlers.getColonySnapshot({ sessionId });
      colonyId = snap.colony.id as string;
      expect(prompts.filter((p: any) => p.sessionID === sessionId && p.text.includes("User request:"))).toHaveLength(1);
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        raw.prepare("UPDATE session_lifecycle SET host_state_dirty = 1 WHERE session_id = ?").run(sessionId);
      });
      gateArmed = true;
      const secondStart = colonyCmd.execute({ sessionID: sessionId, prompt: "ShouldNotDispatch" });
      await updateEntered;
      releaseUpdate();
      await secondStart;
      // No new coordinator prompt dispatched.
      expect(prompts.filter((p: any) => p.sessionID === sessionId && p.text.includes("User request:"))).toHaveLength(1);
      expect(prompts.some((p: any) => p.text.includes("ShouldNotDispatch"))).toBe(false);
      const lastSynthetic = synthetics[synthetics.length - 1] ?? "";
      expect(lastSynthetic).toMatch(/not_running/);
      expect(lastSynthetic).not.toMatch(/host_dirty/);
      // No replacement colony was created; original colony stayed completed.
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const running = raw.prepare("SELECT COUNT(*) AS c FROM colonies WHERE status = 'running'").get() as any;
        expect(Number(running.c)).toBe(0);
      });
    } finally {
      releaseUpdate?.();
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 9 MEDIUM 1a: policy rollback skips a session that re-entered colony B during slow failure (B policy/model untouched)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r9-m1a-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    const B_PERMS = [{ permission: "bash", pattern: "B_ONLY", action: "allow" }];
    const B_MODEL = { providerID: "openai", id: "gpt-5.4", variant: "high" };
    const hostPerms = new Map<string, unknown[]>();
    let hostModel: any = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    let workerSessionId = "";
    let failWorkerOnce = false;
    let movedToB = false;
    let coordinatorUpdatesAfterMove = 0;
    ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...hostModel } });
    ctx.session.switchModel = async (input: any) => {
      if (input?.sessionID === sessionId) hostModel = { ...input.model };
    };
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
      if (o?.signal?.aborted) throw new Error("late aborted");
      if (arg?.sessionID && Array.isArray(arg.permissions)) {
        const sid = arg.sessionID as string;
        const perms = arg.permissions as unknown[];
        if (sid === workerSessionId && failWorkerOnce) {
          failWorkerOnce = false;
          await withRawDb(dbPath, join(root, "data"), async (raw) => {
            raw
              .prepare(
                `INSERT OR IGNORE INTO colonies
                   (id, title, objective, status, owner_pid, init_state, created_at, updated_at, last_monitor_nudge_seq, monitor_nudge_count)
                 VALUES ('colB', 'Colony B', 'B', 'running', ?, 'ready', ?, ?, 0, 0)`,
              )
              .run(process.pid, Date.now(), Date.now());
            raw.prepare("UPDATE members SET colony_id = 'colB' WHERE session_id = ?").run(sessionId);
            raw
              .prepare(
                `UPDATE session_lifecycle
                    SET desired_colony_id = 'colB', desired_permissions_json = ?, desired_model_json = ?,
                        desired_version = desired_version + 1, host_state_dirty = 0
                  WHERE session_id = ?`,
              )
              .run(JSON.stringify(B_PERMS), JSON.stringify(B_MODEL), sessionId);
          });
          movedToB = true;
          hostPerms.set(sessionId, [...B_PERMS]);
          hostModel = { ...B_MODEL };
          throw new Error("worker policy apply failed");
        }
        if (sid === sessionId && movedToB) coordinatorUpdatesAfterMove++;
        hostPerms.set(sid, [...perms]);
      }
      return origUpdate ? await origUpdate(arg, o) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", role: "worker", brief: "work" }, { sessionID: sessionId })).content,
      );
      expect(addRes.ok).toBe(true);
      const snap = await handlers.getColonySnapshot({ sessionId });
      workerSessionId = snap.members.find((m: any) => m.name === "w1").session_id;
      failWorkerOnce = true;
      const res = (await handlers.setAutoAllowShell({ enabled: false })) as any;
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("worker policy apply failed");
      expect(res.autoAllowShell).toBe(true);
      expect(movedToB).toBe(true);
      // Rollback must not touch the session now owned by colony B.
      expect(coordinatorUpdatesAfterMove).toBe(0);
      expect(hostPerms.get(sessionId)).toEqual(B_PERMS);
      expect(hostModel).toEqual(B_MODEL);
      await waitUntil(async () => {
        const row = await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
          const life = raw
            .prepare(
              "SELECT desired_colony_id, desired_permissions_json, desired_model_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?",
            )
            .get(sessionId) as any;
          const member = raw.prepare("SELECT colony_id FROM members WHERE session_id = ?").get(sessionId) as any;
          return {
            colony: life?.desired_colony_id,
            perms: life?.desired_permissions_json,
            model: life?.desired_model_json,
            memberColony: member?.colony_id,
            readyB: inspector.getColonyDispatchReadiness("colB").ready,
          };
        });
        return (
          row.colony === "colB" &&
          row.perms === JSON.stringify(B_PERMS) &&
          row.model === JSON.stringify(B_MODEL) &&
          row.memberColony === "colB" &&
          row.readyB
        );
      }, 3000);
      expect(hostPerms.get(sessionId)).toEqual(B_PERMS);
      expect(hostModel).toEqual(B_MODEL);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 9 MEDIUM 1b: rollback host failure recovers to PREVIOUS policy (desired persisted before host mutate)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r9-m1b-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    const hostPerms = new Map<string, unknown[]>();
    let previousCoordPerms: unknown[] | null = null;
    let newCoordPerms: unknown[] | null = null;
    let workerSessionId = "";
    let workerFailedOnce = false;
    let rollbackFailedOnce = false;
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
      if (o?.signal?.aborted) throw new Error("late aborted");
      if (arg?.sessionID && Array.isArray(arg.permissions)) {
        const sid = arg.sessionID as string;
        const perms = arg.permissions as unknown[];
        if (sid === workerSessionId && !workerFailedOnce) {
          workerFailedOnce = true;
          throw new Error("worker policy apply failed");
        }
        if (
          sid === sessionId &&
          workerFailedOnce &&
          !rollbackFailedOnce &&
          previousCoordPerms &&
          JSON.stringify(perms) === JSON.stringify(previousCoordPerms)
        ) {
          rollbackFailedOnce = true;
          throw new Error("rollback host failure");
        }
        if (
          sid === sessionId &&
          !workerFailedOnce &&
          previousCoordPerms &&
          JSON.stringify(perms) !== JSON.stringify(previousCoordPerms)
        ) {
          newCoordPerms = [...perms];
        }
        hostPerms.set(sid, [...perms]);
      }
      return origUpdate ? await origUpdate(arg, o) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const snap = await handlers.getColonySnapshot({ sessionId });
      const colonyId = snap.colony.id as string;
      previousCoordPerms = (hostPerms.get(sessionId) ?? null) as unknown[] | null;
      expect(Array.isArray(previousCoordPerms)).toBe(true);
      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", role: "worker", brief: "work" }, { sessionID: sessionId })).content,
      );
      expect(addRes.ok).toBe(true);
      const snap2 = await handlers.getColonySnapshot({ sessionId });
      workerSessionId = snap2.members.find((m: any) => m.name === "w1").session_id;
      const res = (await handlers.setAutoAllowShell({ enabled: false })) as any;
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("worker policy apply failed");
      expect(res.autoAllowShell).toBe(true);
      expect(newCoordPerms).not.toBeNull();
      expect(JSON.stringify(newCoordPerms)).not.toBe(JSON.stringify(previousCoordPerms));
      await waitUntil(async () => {
        const row = await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
          const life = raw
            .prepare("SELECT desired_permissions_json, host_state_dirty, desired_version FROM session_lifecycle WHERE session_id = ?")
            .get(sessionId) as any;
          return {
            perms: life?.desired_permissions_json,
            dirty: Number(life?.host_state_dirty ?? 1),
            ready: inspector.getColonyDispatchReadiness(colonyId).ready,
          };
        });
        return (
          row.dirty === 0 &&
          row.perms === JSON.stringify(previousCoordPerms) &&
          JSON.stringify(hostPerms.get(sessionId)) === JSON.stringify(previousCoordPerms) &&
          row.ready
        );
      }, 3000);
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const life = raw
          .prepare("SELECT desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(JSON.parse(life.desired_permissions_json)).toEqual(previousCoordPerms as any);
        expect(Number(life.host_state_dirty)).toBe(0);
        expect(inspector.getColonyDispatchReadiness(colonyId).ready).toBe(true);
      });
      expect(hostPerms.get(sessionId)).toEqual(previousCoordPerms as any);
      expect(JSON.stringify(hostPerms.get(sessionId))).not.toBe(JSON.stringify(newCoordPerms));
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 9 MEDIUM 1c: rollback permissions restore preserves a concurrent live model change (desired merge semantics)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r9-m1c-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, tools } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    const hostPerms = new Map<string, unknown[]>();
    let sharedModel: any = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    let previousCoordPerms: unknown[] | null = null;
    let newCoordPerms: unknown[] | null = null;
    let workerSessionId = "";
    let workerFailedOnce = false;
    let handlers: any;
    ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...sharedModel } });
    ctx.session.switchModel = async (input: any) => {
      if (input?.sessionID === sessionId) sharedModel = { ...input.model };
    };
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
      if (o?.signal?.aborted) throw new Error("late aborted");
      if (arg?.sessionID && Array.isArray(arg.permissions)) {
        const sid = arg.sessionID as string;
        const perms = arg.permissions as unknown[];
        if (sid === workerSessionId && !workerFailedOnce) {
          workerFailedOnce = true;
          // Concurrent live coordinator model switch during the slow policy
          // apply failure.
          const modelRes = await handlers.setRoleModel({
            role: "coordinator",
            model: "openai/gpt-5.4",
          });
          expect(modelRes.ok).toBe(true);
          throw new Error("worker policy apply failed");
        }
        if (
          sid === sessionId &&
          !workerFailedOnce &&
          previousCoordPerms &&
          JSON.stringify(perms) !== JSON.stringify(previousCoordPerms)
        ) {
          newCoordPerms = [...perms];
        }
        hostPerms.set(sid, [...perms]);
      }
      return origUpdate ? await origUpdate(arg, o) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      const colonyTool = tools.get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const snap = await handlers.getColonySnapshot({ sessionId });
      previousCoordPerms = (hostPerms.get(sessionId) ?? null) as unknown[] | null;
      expect(Array.isArray(previousCoordPerms)).toBe(true);
      const addRes = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", role: "worker", brief: "work" }, { sessionID: sessionId })).content,
      );
      expect(addRes.ok).toBe(true);
      const snap2 = await handlers.getColonySnapshot({ sessionId });
      workerSessionId = snap2.members.find((m: any) => m.name === "w1").session_id;
      const res = (await handlers.setAutoAllowShell({ enabled: false })) as any;
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("worker policy apply failed");
      expect(sharedModel).toEqual({ providerID: "openai", id: "gpt-5.4" });
      expect(hostPerms.get(sessionId)).toEqual(previousCoordPerms as any);
      expect(newCoordPerms).not.toBeNull();
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const life = raw
          .prepare(
            "SELECT desired_permissions_json, desired_model_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?",
          )
          .get(sessionId) as any;
        expect(JSON.parse(life.desired_permissions_json)).toEqual(previousCoordPerms as any);
        // Concurrent model switch survives the permissions rollback.
        expect(JSON.parse(life.desired_model_json)).toEqual({ providerID: "openai", id: "gpt-5.4" });
        expect(Number(life.host_state_dirty)).toBe(0);
        const member = raw
          .prepare("SELECT model_provider, model_id FROM members WHERE session_id = ?")
          .get(sessionId) as any;
        expect(member.model_provider).toBe("openai");
        expect(member.model_id).toBe("gpt-5.4");
      });
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 9 HIGH 3: reconcile() superseded mid-pass compensates under a fresh lease across exit, completion, orphan reclaim and startup callers", async () => {
    const P_LEAK = [{ permission: "bash", pattern: "*", action: "allow" }];
    const makeHarness = (prefix: string) => {
      const root = mkdtempSync(join(tmpdir(), prefix));
      const repoDir = join(root, "repo");
      const dbPath = join(root, "data", "board.db");
      execFileSync("git", ["init", repoDir], { stdio: "ignore" });
      const h = createHarness(repoDir, dbPath);
      (h.ctx as any).options.stallTimeoutMs = 5 * 60_000;
      return { root, repoDir, dbPath, ...h };
    };
    const installCorruptingUpdate = (
      ctx: any,
      dbPath: string,
      dataDir: string,
      sessionId: string,
      opts?: { corruptOn?: number; failCompensation?: boolean },
    ) => {
      const state = {
        calls: 0,
        corruptOn: opts?.corruptOn ?? 0,
        failCompensation: opts?.failCompensation ?? false,
        hostPerms: null as unknown[] | null,
      };
      const orig = ctx.session.update;
      ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
        if (o?.signal?.aborted) throw new Error("late aborted");
        if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
          state.calls++;
          if (state.corruptOn > 0 && state.calls === state.corruptOn) {
            await withRawDb(dbPath, dataDir, async (raw) => {
              raw
                .prepare(
                  `UPDATE session_lifecycle
                      SET lease_token = 'foreign-reconcile',
                          epoch = epoch + 1,
                          next_epoch = MAX(next_epoch, epoch + 1),
                          lease_expires_at = 0
                    WHERE session_id = ?`,
                )
                .run(sessionId);
            });
          }
          if (state.failCompensation && state.corruptOn > 0 && state.calls > state.corruptOn) {
            state.hostPerms = P_LEAK.map((p) => ({ ...p }));
            throw new Error("compensation host fail");
          }
          state.hostPerms = arg.permissions;
          return orig ? await orig(arg, o) : undefined;
        }
        return orig ? await orig(arg, o) : undefined;
      };
      return state;
    };
    const assertCleared = async (
      dbPath: string,
      dataDir: string,
      sessionId: string,
      state: { hostPerms: unknown[] | null },
    ) => {
      expect(state.hostPerms).toEqual([]);
      await withRawDb(dbPath, dataDir, async (raw) => {
        const life = raw
          .prepare(
            "SELECT desired_colony_id, desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?",
          )
          .get(sessionId) as any;
        expect(life.desired_colony_id).toBeNull();
        expect(JSON.parse(life.desired_permissions_json)).toEqual([]);
        expect(Number(life.host_state_dirty)).toBe(0);
      });
    };

    // --- empty exit (no colony at all; lifecycle row pre-seeded dirty) ---
    {
      const { root, repoDir, dbPath, ctx } = makeHarness("colony-r9-h3-empty-");
      const sessionId = "sess_empty_exit";
      mkdirSync(join(root, "data"), { recursive: true });
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        raw
          .prepare(
            `INSERT INTO session_lifecycle
               (session_id, epoch, next_epoch, lease_expires_at, desired_colony_id, desired_permissions_json, desired_model_json, desired_version, host_state_dirty, updated_at)
             VALUES (?, 0, 0, 0, NULL, '[]', NULL, 1, 1, ?)`,
          )
          .run(sessionId, Date.now());
      });
      const state = installCorruptingUpdate(ctx, dbPath, join(root, "data"), sessionId, { corruptOn: 2 });
      const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
      try {
        const handlers = (ctx as any)._rpcHandlers;
        const res = (await handlers.completeColony({
          colonyId: "",
          exitSession: true,
          callerSessionId: sessionId,
          sessionId,
          summary: "Empty exit",
        })) as any;
        expect(res.ok).toBe(true);
        expect(state.calls).toBeGreaterThanOrEqual(3);
        await assertCleared(dbPath, join(root, "data"), sessionId, state);
      } finally {
        await cleanup();
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        } catch {}
      }
    }

    // --- terminal exit (already completed colony) ---
    {
      const { root, dbPath, ctx } = makeHarness("colony-r9-h3-terminal-");
      const sessionId = "sess_reenter";
      const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
      try {
        const handlers = (ctx as any)._rpcHandlers;
        const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
        await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
        const snap = await handlers.getColonySnapshot({ sessionId });
        const colonyId = snap.colony.id as string;
        const finished = (await handlers.completeColony({ colonyId, callerSessionId: sessionId })) as any;
        expect(finished.ok).toBe(true);
        await withRawDb(dbPath, join(root, "data"), async (raw) => {
          raw.prepare("UPDATE session_lifecycle SET host_state_dirty = 1 WHERE session_id = ?").run(sessionId);
        });
        const tracked = installCorruptingUpdate(ctx, dbPath, join(root, "data"), sessionId, { corruptOn: 2 });
        const res = (await handlers.completeColony({
          colonyId,
          exitSession: true,
          callerSessionId: sessionId,
          sessionId,
          summary: "Delayed exit",
        })) as any;
        expect(res.ok).toBe(true);
        expect(tracked.calls).toBeGreaterThanOrEqual(3);
        await assertCleared(dbPath, join(root, "data"), sessionId, tracked);
      } finally {
        await cleanup();
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        } catch {}
      }
    }

    // --- completion via RPC and via tool ---
    for (const mode of ["rpc", "tool"] as const) {
      const { root, dbPath, ctx, tools } = makeHarness(`colony-r9-h3-complete-${mode}-`);
      const sessionId = "sess_reenter";
      const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
      try {
        const handlers = (ctx as any)._rpcHandlers;
        const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
        await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
        const snap = await handlers.getColonySnapshot({ sessionId });
        const colonyId = snap.colony.id as string;
        await withRawDb(dbPath, join(root, "data"), async (raw) => {
          raw.prepare("UPDATE session_lifecycle SET host_state_dirty = 1 WHERE session_id = ?").run(sessionId);
        });
        const tracked = installCorruptingUpdate(ctx, dbPath, join(root, "data"), sessionId, { corruptOn: 2 });
        const res =
          mode === "rpc"
            ? ((await handlers.completeColony({ colonyId, callerSessionId: sessionId })) as any)
            : JSON.parse((await tools.get("colony")!.execute({ action: "complete" }, { sessionID: sessionId })).content);
        expect(res.ok).toBe(true);
        expect(res.status).toBe("completed");
        expect(tracked.calls).toBeGreaterThanOrEqual(3);
        await assertCleared(dbPath, join(root, "data"), sessionId, tracked);
        await withRawDb(dbPath, join(root, "data"), async (raw) => {
          const colony = raw.prepare("SELECT status FROM colonies WHERE id = ?").get(colonyId) as any;
          expect(colony.status).toBe("completed");
        });
      } finally {
        await cleanup();
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        } catch {}
      }
    }

    // --- orphan reclaim ---
    {
      const root = mkdtempSync(join(tmpdir(), "colony-r9-h3-orphan-"));
      const repoDir = join(root, "repo");
      const dbPath = join(root, "data", "board.db");
      execFileSync("git", ["init", repoDir], { stdio: "ignore" });
      const { ctx, prompts } = createHarness(repoDir, dbPath);
      (ctx as any).options.stallTimeoutMs = 25;
      const oldSession = "sess_reenter";
      const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
      try {
        const handlers = (ctx as any)._rpcHandlers;
        const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
        await colonyCmd.execute({ sessionID: oldSession, prompt: "Old task" });
        const snapA = await handlers.getColonySnapshot({ sessionId: oldSession });
        const colonyA = snapA.colony.id as string;
        await withRawDb(dbPath, join(root, "data"), async (raw) => {
          const oldTs = Date.now() - 60_000;
          raw.prepare("UPDATE colonies SET updated_at = ? WHERE id = ?").run(oldTs, colonyA);
          raw.prepare("UPDATE members SET last_active_at = ? WHERE colony_id = ?").run(oldTs, colonyA);
          raw.prepare("UPDATE board_posts SET created_at = ? WHERE colony_id = ?").run(oldTs, colonyA);
          raw.prepare("UPDATE session_lifecycle SET host_state_dirty = 1 WHERE session_id = ?").run(oldSession);
        });
        const tracked = installCorruptingUpdate(ctx, dbPath, join(root, "data"), oldSession, { corruptOn: 2 });
        await colonyCmd.execute({ sessionID: "sess_new", prompt: "New task" });
        expect(tracked.calls).toBeGreaterThanOrEqual(3);
        await assertCleared(dbPath, join(root, "data"), oldSession, tracked);
        expect(prompts.some((p: any) => p.sessionID === "sess_new" && p.text.includes("New task"))).toBe(true);
        await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
          const oldColony = raw.prepare("SELECT status FROM colonies WHERE id = ?").get(colonyA) as any;
          expect(oldColony.status).toBe("interrupted");
          const active = raw.prepare("SELECT id, status, init_state FROM colonies WHERE status = 'running'").get() as any;
          expect(active).toBeDefined();
          expect(active.id).not.toBe(colonyA);
          expect(inspector.getColonyDispatchReadiness(active.id).ready).toBe(true);
        });
      } finally {
        await cleanup();
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        } catch {}
      }
    }

    // --- startup clear for a reconciled stale colony ---
    {
      const root = mkdtempSync(join(tmpdir(), "colony-r9-h3-startup-"));
      const repoDir = join(root, "repo");
      const dbPath = join(root, "data", "board.db");
      execFileSync("git", ["init", repoDir], { stdio: "ignore" });
      const sessionId = "sess_reenter";
      mkdirSync(join(root, "data"), { recursive: true });
      {
        const seedRaw = await openSqliteDatabase(dbPath);
        const seedDb = new ColonyBoardDB(seedRaw, join(root, "data"));
        try {
          const created = seedDb.createColonyWithCoordinator({
            title: "Stale A",
            objective: "startup reconcile",
            coordinatorSessionId: sessionId,
            workspaceDir: repoDir,
            ownerInstance: "dead-instance",
          });
          expect(seedDb.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
          const lease = seedDb.tryAcquireSessionLifecycleLease({
            sessionId,
            token: "seed-lease",
            operation: "lifecycle",
            pid: process.pid,
            instanceId: "seed-instance",
            ttlMs: 5000,
          });
          expect(lease).not.toBeNull();
          expect(
            seedDb.setSessionLifecycleDesired(sessionId, lease!, {
              colonyId: created.colony.id,
              permissions: P_LEAK,
              model: null,
            }),
          ).toBe(true);
          seedDb.releaseSessionLifecycleLease(sessionId, "seed-lease");
          seedRaw.prepare("UPDATE colonies SET owner_pid = 999999 WHERE id = ?").run(created.colony.id);
          seedRaw.prepare("UPDATE session_lifecycle SET host_state_dirty = 1 WHERE session_id = ?").run(sessionId);
        } finally {
          seedDb.close();
        }
      }
      const { ctx } = createHarness(repoDir, dbPath);
      (ctx as any).sessionID = sessionId;
      (ctx as any).options.stallTimeoutMs = 5 * 60_000;
      const tracked = installCorruptingUpdate(ctx, dbPath, join(root, "data"), sessionId, { corruptOn: 2 });
      const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
      try {
        expect(tracked.calls).toBeGreaterThanOrEqual(3);
        await assertCleared(dbPath, join(root, "data"), sessionId, tracked);
        await withRawDb(dbPath, join(root, "data"), async (raw) => {
          const colony = raw.prepare("SELECT status FROM colonies WHERE title = 'Stale A'").get() as any;
          expect(colony.status).toBe("interrupted");
        });
      } finally {
        await cleanup();
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        } catch {}
      }
    }
  });

  test("Round 9 HIGH 3: impossible compensation surfaces as non-benign fault (never ok:true with dirty/clobbered host)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r9-h3-fault-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const sessionId = "sess_fault_exit";
    mkdirSync(join(root, "data"), { recursive: true });
    const P_LEAK = [{ permission: "bash", pattern: "*", action: "allow" }];
    await withRawDb(dbPath, join(root, "data"), async (raw) => {
      raw
        .prepare(
          `INSERT INTO session_lifecycle
             (session_id, epoch, next_epoch, lease_expires_at, desired_colony_id, desired_permissions_json, desired_model_json, desired_version, host_state_dirty, updated_at)
           VALUES (?, 0, 0, 0, NULL, '[]', NULL, 1, 1, ?)`,
        )
        .run(sessionId, Date.now());
    });
    const { ctx } = createHarness(repoDir, dbPath);
    const state = { calls: 0, hostPerms: null as unknown[] | null };
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
      if (o?.signal?.aborted) throw new Error("late aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        state.calls++;
        if (state.calls === 2) {
          await withRawDb(dbPath, join(root, "data"), async (raw) => {
            raw
              .prepare(
                `UPDATE session_lifecycle
                    SET lease_token = 'foreign-reconcile',
                        epoch = epoch + 1,
                        next_epoch = MAX(next_epoch, epoch + 1),
                        lease_expires_at = 0
                  WHERE session_id = ?`,
              )
              .run(sessionId);
          });
          state.hostPerms = P_LEAK.map((p) => ({ ...p }));
          return;
        }
        if (state.calls > 2) {
          state.hostPerms = P_LEAK.map((p) => ({ ...p }));
          throw new Error("compensation host fail");
        }
        state.hostPerms = arg.permissions;
        return origUpdate ? await origUpdate(arg, o) : undefined;
      }
      return origUpdate ? await origUpdate(arg, o) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const res = (await handlers.completeColony({
        colonyId: "",
        exitSession: true,
        callerSessionId: sessionId,
        sessionId,
        summary: "Fault exit",
      })) as any;
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("compensation host fail");
      expect(state.calls).toBeGreaterThanOrEqual(3);
      // Host stayed clobbered and dirty stayed fail-closed; caller was not
      // told success.
      expect(state.hostPerms).toEqual(P_LEAK);
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const life = raw
          .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(1);
      });
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  for (const variant of ["skipped-switch", "performed-switch"] as const) {
    test(`Round 9 HIGH 4 (${variant}): post-init reconcile verifies model read-back, restores B model after late A restore, and clears dirty only after verification`, async () => {
      const root = mkdtempSync(join(tmpdir(), `colony-r9-h4-${variant}-`));
      const repoDir = join(root, "repo");
      const dbPath = join(root, "data", "board.db");
      execFileSync("git", ["init", repoDir], { stdio: "ignore" });
      const sessionId = "sess_reenter";
      const targetModel =
        variant === "performed-switch"
          ? { providerID: "openai", id: "gpt-5.4", variant: "high" }
          : { providerID: "openai", id: "gpt-5.4" };
      const a = createHarness(repoDir, dbPath);
      const b = createHarness(repoDir, dbPath);
      (a.ctx as any).options.stallTimeoutMs = 5 * 60_000;
      (b.ctx as any).options.stallTimeoutMs = 5 * 60_000;
      (a.ctx as any).options.sessionLifecycleTimeoutMs = 200;
      (b.ctx as any).options.sessionLifecycleTimeoutMs = 2000;
      (a.ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
      (b.ctx as any).options.roleModels = {
        coordinator: variant === "performed-switch" ? "openai/gpt-5.4#high" : "openai/gpt-5.4",
      };
      const shared: {
        model: any;
        permissions: unknown[] | null;
        bUpdates: unknown[][];
      } = {
        model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
        permissions: null,
        bUpdates: [],
      };
      for (const h of [a, b]) {
        h.ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...shared.model } });
      }
      let releaseARestore!: () => void;
      const aRestoreGate = new Promise<void>((resolve) => {
        releaseARestore = resolve;
      });
      let signalARestoreEntered!: () => void;
      const aRestoreEntered = new Promise<void>((resolve) => {
        signalARestoreEntered = resolve;
      });
      let aRestoreGated = false;
      a.ctx.session.switchModel = async (input: any) => {
        if (input?.sessionID !== sessionId) return;
        if (input.model?.providerID === "anthropic" && !aRestoreGated) {
          aRestoreGated = true;
          signalARestoreEntered();
          await aRestoreGate;
          shared.model = { ...input.model };
          return;
        }
        shared.model = { ...input.model };
      };
      a.ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
        if (o?.signal?.aborted) throw new Error("late update aborted");
        if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
          shared.permissions = arg.permissions;
        }
      };
      const bSwitchCalls: any[] = [];
      b.ctx.session.switchModel = async (input: any) => {
        if (input?.sessionID !== sessionId) return;
        bSwitchCalls.push({ ...input.model });
        shared.model = { ...input.model };
      };
      let releasedDuringBInit = false;
      b.ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
        if (o?.signal?.aborted) throw new Error("late update aborted");
        if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
          shared.permissions = arg.permissions;
          shared.bUpdates.push(arg.permissions);
          if (!releasedDuringBInit) {
            releasedDuringBInit = true;
            // Release A's timed-out late model restore DURING B's init, after
            // B's switch/skip decision and before B's post-init dirty check.
            releaseARestore();
            await waitUntil(async () => {
              const dirty = await withRawDb(dbPath, join(root, "data"), async (raw) => {
                const row = raw
                  .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
                  .get(sessionId) as any;
                return Number(row?.host_state_dirty ?? 0);
              });
              return dirty === 1;
            }, 1500);
          }
        }
      };
      const cleanupB = (await colonyRuntimePlugin.setup(b.ctx)) as () => Promise<void>;
      const instances = (globalThis as any)[Symbol.for("opencode-colony.instances")] as
        | Map<string, unknown>
        | undefined;
      instances?.delete(resolve(dbPath));
      const cleanupA = (await colonyRuntimePlugin.setup(a.ctx)) as () => Promise<void>;
      let exitPromise: Promise<any> | undefined;
      let startB: Promise<any> | undefined;
      try {
        const handlersA = (a.ctx as any)._rpcHandlers;
        const handlersB = (b.ctx as any)._rpcHandlers;
        const colonyCmdA = ((a.ctx as any)._cmds as Map<string, any>).get("colony")!;
        const colonyCmdB = ((b.ctx as any)._cmds as Map<string, any>).get("colony")!;
        // Colony A init applies coordinator model openai/gpt-5.4 and records
        // the pre-colony anthropic model for restore on exit.
        await colonyCmdA.execute({ sessionID: sessionId, prompt: "A task" });
        const snapA = await handlersA.getColonySnapshot({ sessionId });
        const colonyA = snapA.colony.id as string;
        exitPromise = handlersA.completeColony({
          colonyId: colonyA,
          exitSession: true,
          callerSessionId: sessionId,
          sessionId,
          summary: "Exit A",
        });
        await aRestoreEntered;
        const exitRes = await exitPromise;
        expect(exitRes.ok).toBe(false);
        expect(String(exitRes.error)).toContain("timed out");
        // Let A's timeout compensation settle before starting B.
        await waitUntil(async () => {
          const row = await withRawDb(dbPath, join(root, "data"), async (raw) => {
            const life = raw
              .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
              .get(sessionId) as any;
            return Number(life?.host_state_dirty ?? 0);
          });
          return row === 0;
        }, 3000);
        expect(shared.model).toEqual({ providerID: "openai", id: "gpt-5.4" });

        startB = colonyCmdB.execute({ sessionID: sessionId, prompt: "B task" });
        await startB;
        const snapB = await handlersB.getColonySnapshot({ sessionId });
        const colonyB = snapB.colony.id as string;
        expect(snapB.colony.status).toBe("running");
        // Post-init reconcile diagnosed the late A model clobber and restored
        // B's target model (even when B's init had skipped/just applied it).
        expect(shared.model).toEqual(targetModel);
        expect(shared.permissions).toEqual(shared.bUpdates[shared.bUpdates.length - 1] as any);
        expect(bSwitchCalls[bSwitchCalls.length - 1]).toEqual(targetModel);
        await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
          const life = raw
            .prepare(
              "SELECT desired_colony_id, desired_permissions_json, desired_model_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?",
            )
            .get(sessionId) as any;
          expect(life.desired_colony_id).toBe(colonyB);
          expect(JSON.parse(life.desired_model_json)).toEqual(targetModel);
          expect(JSON.parse(life.desired_permissions_json)).toEqual(shared.bUpdates[shared.bUpdates.length - 1] as any);
          expect(Number(life.host_state_dirty)).toBe(0);
          const readiness = inspector.getColonyDispatchReadiness(colonyB);
          expect(readiness.ready).toBe(true);
          expect(readiness.reason).toBe("ok");
        });
        expect(b.prompts.filter((p: any) => p.sessionID === sessionId && p.text.includes("B task"))).toHaveLength(1);
      } finally {
        releaseARestore?.();
        await exitPromise?.catch(() => {});
        await startB?.catch(() => {});
        await cleanupA();
        await cleanupB();
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        } catch {}
      }
    });
  }

  test("Round 9 LOW 1: clearDesiredIfColony DB fault propagates and schedules reconciliation (leaked init perms cleared)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r9-l1-cleardesired-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    const synthetics: string[] = [];
    ctx.session.synthetic = async (arg: any) => {
      synthetics.push(String(arg?.text ?? ""));
    };
    let hostPerms: unknown[] | null = null;
    let failInitUpdate = true;
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
      if (o?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) {
        hostPerms = arg.permissions;
        if (failInitUpdate && arg.permissions.length > 0) {
          failInitUpdate = false;
          // Host applied the mandatory coordinator permissions, then the call
          // failed: rollback must clear them.
          throw new Error("init permissions apply failed");
        }
      }
      return origUpdate ? await origUpdate(arg, o) : undefined;
    };
    let armClearFault = true;
    const origClear = ColonyBoardDB.prototype.clearSessionLifecycleDesiredIfColony;
    ColonyBoardDB.prototype.clearSessionLifecycleDesiredIfColony = function (
      this: ColonyBoardDB,
      sid: string,
      lease: any,
      colonyId: string,
    ) {
      if (armClearFault && sid === sessionId) {
        armClearFault = false;
        const err = new Error("SQLITE_BUSY: clear desired fault") as Error & { code?: string };
        err.code = "SQLITE_BUSY";
        throw err;
      }
      return origClear.call(this, sid, lease, colonyId);
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      expect(prompts).toHaveLength(0);
      expect(synthetics.length).toBeGreaterThan(0);
      expect(synthetics[synthetics.length - 1]).toContain("SQLITE_BUSY: clear desired fault");
      // Fault scheduled compensation: desired expires to exited, host leaked
      // permissions are cleared and dirty clears only after verification.
      await waitUntil(async () => {
        const row = await withRawDb(dbPath, join(root, "data"), async (raw) => {
          const life = raw
            .prepare(
              "SELECT desired_colony_id, desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?",
            )
            .get(sessionId) as any;
          return {
            colony: life?.desired_colony_id,
            perms: life?.desired_permissions_json,
            dirty: Number(life?.host_state_dirty ?? 1),
          };
        });
        return row.colony === null && row.perms === "[]" && row.dirty === 0 && JSON.stringify(hostPerms) === "[]";
      }, 3000);
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const colony = raw.prepare("SELECT status, init_state FROM colonies ORDER BY created_at DESC LIMIT 1").get() as any;
        expect(colony.status).toBe("interrupted");
        expect(colony.init_state).toBe("failed");
      });
    } finally {
      ColonyBoardDB.prototype.clearSessionLifecycleDesiredIfColony = origClear;
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 9 LOW 1: policy apply setDesired DB fault surfaces as fault (not superseded) and recovers previous policy", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r9-l1-desiredfault-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    const hostPerms = new Map<string, unknown[]>();
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
      if (o?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID && Array.isArray(arg.permissions)) hostPerms.set(arg.sessionID, [...arg.permissions]);
      return origUpdate ? await origUpdate(arg, o) : undefined;
    };
    let armDesiredFault = false;
    const origSetDesired = ColonyBoardDB.prototype.setSessionLifecycleDesired;
    ColonyBoardDB.prototype.setSessionLifecycleDesired = function (
      this: ColonyBoardDB,
      sid: string,
      lease: any,
      desired: any,
    ) {
      if (armDesiredFault && sid === sessionId) {
        armDesiredFault = false;
        const err = new Error("SQLITE_BUSY: policy desired fault") as Error & { code?: string };
        err.code = "SQLITE_BUSY";
        throw err;
      }
      return origSetDesired.call(this, sid, lease, desired);
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const colonyId = ((await handlers.getColonySnapshot({ sessionId })) as any).colony.id as string;
      const previousPerms = hostPerms.get(sessionId);
      expect(Array.isArray(previousPerms)).toBe(true);
      armDesiredFault = true;
      const res = (await handlers.setAutoAllowShell({ enabled: false })) as any;
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("SQLITE_BUSY: policy desired fault");
      expect(String(res.error)).not.toMatch(/superseded/i);
      expect(res.autoAllowShell).toBe(true);
      // Recovery target remained the persisted previous policy.
      await waitUntil(async () => {
        const row = await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
          const life = raw
            .prepare("SELECT desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
            .get(sessionId) as any;
          return {
            perms: life?.desired_permissions_json,
            dirty: Number(life?.host_state_dirty ?? 1),
            ready: inspector.getColonyDispatchReadiness(colonyId).ready,
          };
        });
        return (
          row.dirty === 0 &&
          row.ready &&
          row.perms === JSON.stringify(previousPerms) &&
          JSON.stringify(hostPerms.get(sessionId)) === JSON.stringify(previousPerms)
        );
      }, 3000);
    } finally {
      ColonyBoardDB.prototype.setSessionLifecycleDesired = origSetDesired;
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 9 LOW 1: init switchModel unavailable rollback setDesired DB fault surfaces as fault (not superseded)", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r9-l1-initdesiredfault-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx, prompts } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    const sessionId = "sess_reenter";
    const synthetics: string[] = [];
    ctx.session.synthetic = async (arg: any) => {
      synthetics.push(String(arg?.text ?? ""));
    };
    ctx.session.get = async (arg: any) => ({
      id: arg?.sessionID,
      model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
    });
    ctx.session.switchModel = async () => {
      throw new Error("unavailable model");
    };
    let armRollbackFault = false;
    const origSetDesired = ColonyBoardDB.prototype.setSessionLifecycleDesired;
    ColonyBoardDB.prototype.setSessionLifecycleDesired = function (
      this: ColonyBoardDB,
      sid: string,
      lease: any,
      desired: any,
    ) {
      if (armRollbackFault && sid === sessionId && desired?.model?.providerID === "anthropic") {
        armRollbackFault = false;
        const err = new Error("SQLITE_BUSY: init desired fault") as Error & { code?: string };
        err.code = "SQLITE_BUSY";
        throw err;
      }
      return origSetDesired.call(this, sid, lease, desired);
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      armRollbackFault = true;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      expect(prompts).toHaveLength(0);
      expect(synthetics.length).toBeGreaterThan(0);
      const last = synthetics[synthetics.length - 1];
      expect(last).toContain("SQLITE_BUSY: init desired fault");
      expect(last).not.toMatch(/superseded/i);
    } finally {
      ColonyBoardDB.prototype.setSessionLifecycleDesired = origSetDesired;
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 9 LOW 1: failed permissions-clear exit does not mark session exited, marks dirty, and retry clears host+desired", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r9-l1-exitorder-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_reenter";
    const hostPerms = new Map<string, unknown[]>();
    let failClearOnce = false;
    const origUpdate = ctx.session.update;
    ctx.session.update = async (arg: any, o?: { signal?: AbortSignal }) => {
      if (o?.signal?.aborted) throw new Error("late update aborted");
      if (arg?.sessionID && Array.isArray(arg.permissions)) {
        if (failClearOnce && arg.sessionID === sessionId && arg.permissions.length === 0) {
          failClearOnce = false;
          // Host keeps the leaked permissions; the clear call rejects.
          throw new Error("clear permissions failed");
        }
        hostPerms.set(arg.sessionID, [...arg.permissions]);
      }
      return origUpdate ? await origUpdate(arg, o) : undefined;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const snap = await handlers.getColonySnapshot({ sessionId });
      const colonyId = snap.colony.id as string;
      const finished = (await handlers.completeColony({ colonyId, callerSessionId: sessionId })) as any;
      expect(finished.ok).toBe(true);
      // Simulate leaked coordinator permissions on the host at the moment the
      // permissions-clear exit mutation is rejected.
      const leakedPerms = [{ permission: "bash", pattern: "*", action: "allow" }];
      hostPerms.set(sessionId, [...leakedPerms]);

      // Terminal exit: permissions clear rejects (non-timeout).
      failClearOnce = true;
      const failedExit = (await handlers.completeColony({
        colonyId,
        exitSession: true,
        callerSessionId: sessionId,
        sessionId,
        summary: "Exit",
      })) as any;
      expect(failedExit.ok).toBe(false);
      expect(String(failedExit.error)).toContain("clear permissions failed");
      // Session was NOT marked exited and desired=[] is dirty fail-closed.
      const snapAfterFail = await handlers.getColonySnapshot({ sessionId });
      expect(snapAfterFail.colony?.id).toBe(colonyId);
      await withRawDb(dbPath, join(root, "data"), async (raw, inspector) => {
        const life = raw
          .prepare(
            "SELECT desired_colony_id, desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?",
          )
          .get(sessionId) as any;
        expect(life.desired_colony_id).toBeNull();
        expect(JSON.parse(life.desired_permissions_json)).toEqual([]);
        expect(Number(life.host_state_dirty)).toBe(1);
        const readiness = inspector.getColonyDispatchReadiness(colonyId);
        expect(readiness.ready).toBe(false);
      });
      expect(hostPerms.get(sessionId)).toEqual(leakedPerms as any);

      // Retry succeeds: host permissions cleared, dirty cleared after verify,
      // session now marked exited.
      const retryExit = (await handlers.completeColony({
        colonyId,
        exitSession: true,
        callerSessionId: sessionId,
        sessionId,
        summary: "Exit retry",
      })) as any;
      expect(retryExit.ok).toBe(true);
      expect(hostPerms.get(sessionId)).toEqual([]);
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const life = raw
          .prepare("SELECT desired_colony_id, desired_permissions_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(life.desired_colony_id).toBeNull();
        expect(JSON.parse(life.desired_permissions_json)).toEqual([]);
        expect(Number(life.host_state_dirty)).toBe(0);
      });
      const snapAfterRetry = await handlers.getColonySnapshot({ sessionId });
      expect(snapAfterRetry.colony).toBeNull();
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 9 LOW 1: /colony stop fallback cleanup with an active member sends an error, not a success message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r9-l1-fallback-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    const sessionId = "sess_fallback_active";
    try {
      const created = db.createColonyWithCoordinator({
        title: "Fallback colony",
        objective: "active",
        coordinatorSessionId: sessionId,
        workspaceDir: dir,
      });
      expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
      let cmd: any;
      const synthetics: string[] = [];
      const fakeCtx: any = {
        command: {
          async transform(fn: Function) {
            fn({
              add(def: any) {
                if (def.name === "colony") cmd = def;
              },
            });
          },
        },
        session: {
          async synthetic(arg: any) {
            synthetics.push(String(arg?.text ?? ""));
          },
        },
      };
      await registerColonyCommands(fakeCtx, {
        db,
        stallTimeoutMs: 1000,
        exitedSessionColony: new Map(),
        getRpcHandlers: () => undefined,
        ensureCoordinator: async () => {
          throw new Error("not used");
        },
        emitColonyChanged: () => {},
      });
      await cmd.execute({ sessionID: sessionId, prompt: "stop" });
      expect(synthetics).toHaveLength(1);
      expect(synthetics[0]).toContain("Could not exit Colony mode");
      expect(synthetics.some((t) => t.includes("Exited Colony mode for this session"))).toBe(false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("Round 10 MEDIUM 1a: dirty mark during reconcile pass cannot be cleared by the in-flight pass; successor host state restored before ready", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r10-m1a-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    const sessionId = "sess_r10_m1a";
    const P_SUCC = [{ permission: "bash", pattern: "*", action: "allow" }];
    const M_SUCC = { providerID: "openai", id: "gpt-5.4" };
    const M_STALE = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const shared = { permissions: [] as unknown[], model: { ...M_STALE } as any };
    let resolveStaleHost!: (value?: unknown) => void;
    const staleThenable = {
      then(resolve: (value?: unknown) => void) {
        resolveStaleHost = resolve;
      },
    };
    let staleArmed = true;
    const hostB = {
      updatePermissions: async (_sid: string, perms: unknown[]) => {
        shared.permissions = perms;
      },
      switchModel: (_sid: string, model: any, _signal?: AbortSignal) => {
        if (staleArmed && model.id === M_STALE.id && model.providerID === M_STALE.providerID) {
          staleArmed = false;
          return staleThenable as any;
        }
        shared.model = { ...model };
        return Promise.resolve();
      },
      readModel: async () => ({ ...shared.model }),
    };
    let signalAUpdateEntered!: () => void;
    const aUpdateEntered = new Promise<void>((resolve) => {
      signalAUpdateEntered = resolve;
    });
    let releaseAUpdate!: () => void;
    const aUpdateGate = new Promise<void>((resolve) => {
      releaseAUpdate = resolve;
    });
    let aUpdateGated = false;
    const hostA = {
      updatePermissions: async (_sid: string, perms: unknown[]) => {
        shared.permissions = perms;
        if (!aUpdateGated) {
          aUpdateGated = true;
          signalAUpdateEntered();
          await aUpdateGate;
        }
      },
      switchModel: async (_sid: string, model: any) => {
        shared.model = { ...model };
      },
      readModel: async () => ({ ...shared.model }),
    };
    const coordA = createSessionLifecycleCoordinator(2_000, {
      db,
      instanceId: "inst-r10-m1a",
      host: hostA,
      leaseTtlMs: 300,
    });
    const coordB = createSessionLifecycleCoordinator(120, {
      db,
      instanceId: "inst-r10-m1a-stale",
      host: hostB,
      leaseTtlMs: 100,
    });
    const origMarkDirty = db.markSessionLifecycleDirty;
    let lateMarkArmed = false;
    let lateMarkObserved = false;
    db.markSessionLifecycleDirty = function (this: ColonyBoardDB, sid: string) {
      const res = origMarkDirty.call(this, sid);
      if (sid === sessionId && lateMarkArmed) {
        lateMarkArmed = false;
        lateMarkObserved = true;
      }
      return res;
    };
    let bOp: Promise<unknown> | undefined;
    let aOp: Promise<unknown> | undefined;
    try {
      const created = db.createColonyWithCoordinator({
        title: "R10 M1a",
        objective: "stale dirty mark mid reconcile pass",
        coordinatorSessionId: sessionId,
        workspaceDir: dir,
      });
      expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
      await coordA.withSessionLifecycleLock(sessionId, async (lifecycle) => {
        expect(lifecycle.setDesired({ colonyId: created.colony.id, permissions: P_SUCC, model: M_SUCC })).toBe(true);
      });
      // B's stale switchModel host call times out; its timeout compensation
      // converges to desired and releases the lease, leaving the host promise
      // still pending for a late settlement.
      bOp = coordB.withSessionLifecycleLock(sessionId, (lifecycle) =>
        lifecycle.mutate("session.switchModel", (signal) => hostB.switchModel(sessionId, M_STALE, signal)),
      );
      const bOutcome = await settleWithin(bOp, 1500);
      expect(bOutcome.settled).toBe(true);
      if (bOutcome.settled) expect(String(bOutcome.error)).toContain("timed out");
      await coordB.drainBackgroundWork();
      expect(Number(db.getSessionLifecycleState(sessionId)?.host_state_dirty)).toBe(0);
      expect(shared.model).toEqual(M_SUCC as any);
      // A's reconcile pass starts with dirty already 1 (as left by a timed-out
      // stale mutation's earlier dirty mark).
      db.markSessionLifecycleDirty(sessionId);
      expect(Number(db.getSessionLifecycleState(sessionId)?.host_state_dirty)).toBe(1);

      // A's reconcile pass applies SUCC model, then pauses inside its
      // updatePermissions host call. B's stale host mutation lands late (after
      // A already ran switchModel/updatePermissions) and its onLateSettlement
      // marks dirty (still 1) while A is still mid-pass.
      aOp = coordA.withSessionLifecycleLock(sessionId, async (lifecycle) => {
        await lifecycle.reconcile();
        // Still holding A's live lease: B's background compensation has not
        // acquired the lease yet, so this observes A's pass outcome directly.
        expect(shared.model).toEqual(M_SUCC as any);
        expect(shared.permissions).toEqual(P_SUCC as any);
        expect(Number(db.getSessionLifecycleState(sessionId)?.host_state_dirty)).toBe(0);
        expect(db.getColonyDispatchReadiness(created.colony.id).ready).toBe(true);
      });
      await aUpdateEntered;
      shared.model = { ...M_STALE };
      lateMarkArmed = true;
      resolveStaleHost(undefined);
      await waitUntil(() => lateMarkObserved, 1500);
      releaseAUpdate();
      await aOp;
    } finally {
      releaseAUpdate?.();
      db.markSessionLifecycleDirty = origMarkDirty;
      await bOp?.catch(() => {});
      await aOp?.catch(() => {});
      await coordA.drainBackgroundWork();
      await coordB.drainBackgroundWork();
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("Round 10 MEDIUM 1b: BUSY late settlement between reconcilePass return and caller continuation keeps pending dirty fail-closed", async () => {
    const P_SUCC = [{ permission: "bash", pattern: "*", action: "allow" }];
    const P_STALE = [{ permission: "edit", pattern: "*", action: "deny" }];
    for (const mode of ["context-reconcile", "background-reconcile"] as const) {
      const dir = mkdtempSync(join(tmpdir(), `colony-r10-m1b-${mode}-`));
      const sqlite = await openSqliteDatabase(join(dir, "board.db"));
      const db = new ColonyBoardDB(sqlite, dir);
      const sessionId = "sess_r10_m1b";
      const shared = { permissions: [] as unknown[] };
      let resolveStaleHost!: (value?: unknown) => void;
      const staleThenable = {
        then(resolve: (value?: unknown) => void) {
          resolveStaleHost = resolve;
        },
      };
      let staleArmed = true;
      let busy = false;
      let busyMarkAttempts = 0;
      const host = {
        // Non-async on purpose: the stale call returns the raw thenable so its
        // late resolve settles the fenced pending promise in a single microtask
        // (exactly the window between reconcilePass returning and its caller
        // continuation resuming).
        updatePermissions: (_sid: string, perms: unknown[], _signal?: AbortSignal) => {
          if (staleArmed) {
            staleArmed = false;
            return staleThenable as any;
          }
          shared.permissions = perms;
          return Promise.resolve();
        },
        switchModel: async () => {},
        readModel: async () => null,
      };
      const origMark = db.markSessionLifecycleDirty;
      db.markSessionLifecycleDirty = function (this: ColonyBoardDB, sid: string) {
        if (busy) {
          busyMarkAttempts++;
          const err = new Error("SQLITE_BUSY: injected dirty mark") as Error & { code?: string };
          err.code = "SQLITE_BUSY";
          throw err;
        }
        return origMark.call(this, sid);
      };
      const origClear = db.clearSessionLifecycleDirtyIfVersion;
      let triggerArmed = false;
      db.clearSessionLifecycleDirtyIfVersion = function (this: ColonyBoardDB, ...args: any[]) {
        const res = (origClear as any).apply(this, args);
        if (triggerArmed) {
          triggerArmed = false;
          busy = true;
          // The stale host mutation lands now, and its settlement runs in the
          // microtask queue between reconcilePass returning "done" and the
          // awaiting caller continuation resuming.
          shared.permissions = P_STALE.map((p) => ({ ...p }));
          resolveStaleHost(undefined);
        }
        return res;
      } as typeof db.clearSessionLifecycleDirtyIfVersion;
      const coordA = createSessionLifecycleCoordinator(2_000, {
        db,
        instanceId: `inst-r10-m1b-a-${mode}`,
        host,
        leaseTtlMs: 300,
      });
      const coordB = createSessionLifecycleCoordinator(120, {
        db,
        instanceId: `inst-r10-m1b-b-${mode}`,
        host,
        leaseTtlMs: 100,
      });
      let bOp: Promise<unknown> | undefined;
      try {
        const created = db.createColonyWithCoordinator({
          title: "R10 M1b",
          objective: "busy late settlement pending dirty",
          coordinatorSessionId: sessionId,
          workspaceDir: dir,
        });
        expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
        await coordA.withSessionLifecycleLock(sessionId, async (lifecycle) => {
          expect(lifecycle.setDesired({ colonyId: created.colony.id, permissions: P_SUCC, model: null })).toBe(true);
        });
        // B's stale updatePermissions call times out while its host promise stays
        // pending; timeout compensation converges and releases B's lease.
        bOp = coordB.withSessionLifecycleLock(sessionId, (lifecycle) =>
          lifecycle.mutate("session.update", (signal) => host.updatePermissions(sessionId, P_STALE, signal)),
        );
        const bOutcome = await settleWithin(bOp, 1500);
        expect(bOutcome.settled).toBe(true);
        if (bOutcome.settled) expect(String(bOutcome.error)).toContain("timed out");
        await coordB.drainBackgroundWork();
        expect(shared.permissions).toEqual(P_SUCC as any);
        expect(db.isSessionLifecycleDirtyPending(sessionId)).toBe(false);

        triggerArmed = true;
        if (mode === "context-reconcile") {
          const outcome = await settleWithin(
            coordA.withSessionLifecycleLock(sessionId, async (lifecycle) => {
              await lifecycle.reconcile();
              // The caller continuation must NOT wipe the pending dirty mark
              // registered by the late settlement while it was scheduled.
              expect(busyMarkAttempts).toBeGreaterThan(0);
              expect(db.isSessionLifecycleDirtyPending(sessionId)).toBe(true);
              expect(shared.permissions).toEqual(P_STALE as any);
              const readiness = db.getColonyDispatchReadiness(created.colony.id);
              expect(readiness.ready).toBe(false);
              expect(readiness.reason).toBe("host_dirty");
            }),
            3000,
          );
          expect(outcome.settled).toBe(true);
          if (outcome.settled) expect(outcome.error).toBeUndefined();
        } else {
          const outcome = await settleWithin(coordA.reconcileSessionHostState(sessionId), 3000);
          expect(outcome.settled).toBe(true);
          if (outcome.settled) expect(outcome.error).toBeUndefined();
          // Runs before the background compensation's lease wait timer wakes.
          expect(busyMarkAttempts).toBeGreaterThan(0);
          expect(db.isSessionLifecycleDirtyPending(sessionId)).toBe(true);
          expect(shared.permissions).toEqual(P_STALE as any);
          const readiness = db.getColonyDispatchReadiness(created.colony.id);
          expect(readiness.ready).toBe(false);
          expect(readiness.reason).toBe("host_dirty");
        }

        // Once SQLITE_BUSY clears, readiness retries persist the durable marker
        // (still fail-closed) and the scheduled compensation reconciles+clears.
        busy = false;
        const persistedReadiness = db.getColonyDispatchReadiness(created.colony.id);
        expect(persistedReadiness.ready).toBe(false);
        expect(persistedReadiness.reason).toBe("host_dirty");
        const rawDirty = sqlite
          .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(Number(rawDirty.host_state_dirty)).toBe(1);
        await coordB.drainBackgroundWork();
        expect(shared.permissions).toEqual(P_SUCC as any);
        await waitUntil(() => db.getColonyDispatchReadiness(created.colony.id).ready, 2000);
        const rawFinal = sqlite
          .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(Number(rawFinal.host_state_dirty)).toBe(0);
      } finally {
        busy = false;
        triggerArmed = false;
        db.clearSessionLifecycleDirtyIfVersion = origClear;
        db.markSessionLifecycleDirty = origMark;
        await bOp?.catch(() => {});
        await coordB.drainBackgroundWork();
        await coordA.drainBackgroundWork();
        db.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    }
  });

  test("Round 10 MEDIUM 1 schema: legacy session_lifecycle row gains dirty_version default 0 and still reconciles/clears", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r10-m1-schema-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    try {
      sqlite.exec(`
        CREATE TABLE session_lifecycle (
          session_id TEXT PRIMARY KEY,
          epoch INTEGER NOT NULL DEFAULT 0,
          next_epoch INTEGER NOT NULL DEFAULT 0,
          lease_token TEXT,
          lease_pid INTEGER,
          lease_instance TEXT,
          lease_operation TEXT,
          lease_colony_id TEXT,
          lease_expires_at INTEGER NOT NULL DEFAULT 0,
          desired_colony_id TEXT,
          desired_permissions_json TEXT,
          desired_model_json TEXT,
          desired_version INTEGER NOT NULL DEFAULT 0,
          host_state_dirty INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0
        );
      `);
      sqlite
        .prepare(
          `INSERT INTO session_lifecycle
             (session_id, epoch, next_epoch, lease_expires_at, desired_colony_id, desired_permissions_json, desired_model_json, desired_version, host_state_dirty, updated_at)
           VALUES ('sess_legacy', 0, 0, 0, NULL, '[]', NULL, 1, 1, ?)`,
        )
        .run(Date.now());
      expect(() => initializeColonySchema(sqlite)).not.toThrow();
      const cols = sqlite.prepare("PRAGMA table_info(session_lifecycle)").all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === "dirty_version")).toBe(true);
      const migrated = sqlite
        .prepare("SELECT host_state_dirty, dirty_version FROM session_lifecycle WHERE session_id = 'sess_legacy'")
        .get() as any;
      expect(Number(migrated.host_state_dirty)).toBe(1);
      expect(Number(migrated.dirty_version)).toBe(0);
      const db = new ColonyBoardDB(sqlite, dir);
      const shared = { permissions: [{ permission: "bash", pattern: "*", action: "allow" }] as unknown[] };
      const coord = createSessionLifecycleCoordinator(2_000, {
        db,
        instanceId: "inst-r10-legacy",
        host: {
          updatePermissions: async (_sid: string, perms: unknown[]) => {
            shared.permissions = perms;
          },
          switchModel: async () => {},
        },
        leaseTtlMs: 300,
      });
      await coord.reconcileSessionHostState("sess_legacy");
      expect(shared.permissions).toEqual([] as any);
      const after = sqlite
        .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = 'sess_legacy'")
        .get() as any;
      expect(Number(after.host_state_dirty)).toBe(0);
      await coord.drainBackgroundWork();
      db.close();
    } finally {
      try {
        sqlite.close();
      } catch {}
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("Round 10 LOW 1a: focused setRoleModel !setDesired marks dirty and compensates under a fresh lease before reporting superseded", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r10-l1a-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_r10_l1a";
    const OLD_MODEL = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const REQUESTED_MODEL = { providerID: "openai", id: "gpt-5.4" };
    const SUCCESSOR_MODEL = { providerID: "openai", id: "gpt-5.4", variant: "high" };
    const shared = { model: { ...OLD_MODEL } as any, permissions: [] as unknown[] };
    const switchCalls: Array<{ sessionID: string; model: any }> = [];
    ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...shared.model } });
    ctx.session.switchModel = async (input: any) => {
      switchCalls.push({ sessionID: input?.sessionID, model: { ...input?.model } });
      if (input?.sessionID === sessionId) shared.model = { ...input.model };
    };
    ctx.session.update = async (arg: any) => {
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) shared.permissions = arg.permissions;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    const other = await openSqliteDatabase(dbPath);
    const origSetDesired = ColonyBoardDB.prototype.setSessionLifecycleDesired;
    const origMarkOrRetry = ColonyBoardDB.prototype.markSessionLifecycleDirtyOrRetry;
    let stealOnce = false;
    let dirtyMarks = 0;
    ColonyBoardDB.prototype.markSessionLifecycleDirtyOrRetry = function (this: ColonyBoardDB, sid: string) {
      if (sid === sessionId) dirtyMarks++;
      return origMarkOrRetry.call(this, sid);
    };
    ColonyBoardDB.prototype.setSessionLifecycleDesired = function (
      this: ColonyBoardDB,
      sid: string,
      lease: any,
      desired: any,
    ) {
      if (stealOnce && sid === sessionId) {
        stealOnce = false;
        // The lease was lost between the host switch and the durable desired
        // write; the successor owner advanced desired to its own model.
        other
          .prepare(
            `UPDATE session_lifecycle
                SET lease_token = 'successor-fence',
                    epoch = epoch + 1,
                    next_epoch = MAX(next_epoch, epoch + 1),
                    lease_expires_at = 0,
                    desired_model_json = ?,
                    desired_version = desired_version + 1,
                    updated_at = ?
              WHERE session_id = ?`,
          )
          .run(JSON.stringify(SUCCESSOR_MODEL), Date.now(), sessionId);
        return false;
      }
      return origSetDesired.call(this, sid, lease, desired);
    };
    try {
      other
        .prepare(
          `INSERT INTO session_lifecycle
             (session_id, epoch, next_epoch, lease_expires_at, desired_colony_id, desired_permissions_json, desired_model_json, desired_version, host_state_dirty, updated_at)
           VALUES (?, 0, 0, 0, NULL, '[]', ?, 1, 0, ?)`,
        )
        .run(sessionId, JSON.stringify(OLD_MODEL), Date.now());
      stealOnce = true;
      const res = (await (ctx as any)._rpcHandlers.setRoleModel({
        role: "coordinator",
        model: "openai/gpt-5.4",
        sessionId,
      })) as any;
      expect(res.ok).toBe(true);
      expect(dirtyMarks).toBeGreaterThan(0);
      // Compensation ran under a fresh lease and restored the successor's
      // current desired model before the superseded outcome was surfaced.
      expect(switchCalls.filter((c) => c.sessionID === sessionId).map((c) => c.model)).toEqual([
        REQUESTED_MODEL,
        SUCCESSOR_MODEL,
      ] as any);
      expect(shared.model).toEqual(SUCCESSOR_MODEL as any);
      expect(shared.permissions).toEqual([] as any);
      const life = other
        .prepare(
          "SELECT desired_model_json, desired_version, host_state_dirty, dirty_version FROM session_lifecycle WHERE session_id = ?",
        )
        .get(sessionId) as any;
      expect(JSON.parse(life.desired_model_json)).toEqual(SUCCESSOR_MODEL as any);
      expect(Number(life.host_state_dirty)).toBe(0);
      expect(Number(life.dirty_version)).toBeGreaterThanOrEqual(1);
    } finally {
      ColonyBoardDB.prototype.setSessionLifecycleDesired = origSetDesired;
      ColonyBoardDB.prototype.markSessionLifecycleDirtyOrRetry = origMarkOrRetry;
      await cleanup();
      other.close();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 10 LOW 1b: focused setRoleModel compensation failure surfaces a fault, not ok:true", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r10-l1b-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    const sessionId = "sess_r10_l1b";
    const OLD_MODEL = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const REQUESTED_MODEL = { providerID: "openai", id: "gpt-5.4" };
    const SUCCESSOR_MODEL = { providerID: "openai", id: "gpt-5.4", variant: "high" };
    const shared = { model: { ...OLD_MODEL } as any, permissions: [] as unknown[] };
    const switchCalls: Array<{ sessionID: string; model: any }> = [];
    ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...shared.model } });
    ctx.session.switchModel = async (input: any) => {
      switchCalls.push({ sessionID: input?.sessionID, model: { ...input?.model } });
      if (input?.sessionID !== sessionId) return;
      if (input.model?.providerID === "openai" && input.model?.id === "gpt-5.4" && input.model?.variant === "high") {
        throw new Error("compensation host fail");
      }
      shared.model = { ...input.model };
    };
    ctx.session.update = async (arg: any) => {
      if (arg?.sessionID === sessionId && Array.isArray(arg.permissions)) shared.permissions = arg.permissions;
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    const other = await openSqliteDatabase(dbPath);
    const origSetDesired = ColonyBoardDB.prototype.setSessionLifecycleDesired;
    let stealOnce = false;
    ColonyBoardDB.prototype.setSessionLifecycleDesired = function (
      this: ColonyBoardDB,
      sid: string,
      lease: any,
      desired: any,
    ) {
      if (stealOnce && sid === sessionId) {
        stealOnce = false;
        other
          .prepare(
            `UPDATE session_lifecycle
                SET lease_token = 'successor-fence',
                    epoch = epoch + 1,
                    next_epoch = MAX(next_epoch, epoch + 1),
                    lease_expires_at = 0,
                    desired_model_json = ?,
                    desired_version = desired_version + 1,
                    updated_at = ?
              WHERE session_id = ?`,
          )
          .run(JSON.stringify(SUCCESSOR_MODEL), Date.now(), sessionId);
        return false;
      }
      return origSetDesired.call(this, sid, lease, desired);
    };
    try {
      other
        .prepare(
          `INSERT INTO session_lifecycle
             (session_id, epoch, next_epoch, lease_expires_at, desired_colony_id, desired_permissions_json, desired_model_json, desired_version, host_state_dirty, updated_at)
           VALUES (?, 0, 0, 0, NULL, '[]', ?, 1, 0, ?)`,
        )
        .run(sessionId, JSON.stringify(OLD_MODEL), Date.now());
      stealOnce = true;
      const res = (await (ctx as any)._rpcHandlers.setRoleModel({
        role: "coordinator",
        model: "openai/gpt-5.4",
        sessionId,
      })) as any;
      expect(res.ok).toBe(false);
      expect(String(res.error)).toContain("compensation host fail");
      expect(switchCalls.filter((c) => c.sessionID === sessionId).map((c) => c.model)).toEqual([
        REQUESTED_MODEL,
        SUCCESSOR_MODEL,
      ] as any);
      // Fail closed: host stayed clobbered and dirty remains set.
      expect(shared.model).toEqual(REQUESTED_MODEL as any);
      const life = other
        .prepare("SELECT desired_model_json, host_state_dirty FROM session_lifecycle WHERE session_id = ?")
        .get(sessionId) as any;
      expect(JSON.parse(life.desired_model_json)).toEqual(SUCCESSOR_MODEL as any);
      expect(Number(life.host_state_dirty)).toBe(1);
    } finally {
      ColonyBoardDB.prototype.setSessionLifecycleDesired = origSetDesired;
      await cleanup();
      other.close();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 10 LOW 2: completeColony running exit assertCurrent failure does not mark session exited", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-r10-l2-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    const { ctx } = createHarness(repoDir, dbPath);
    (ctx as any).options.stallTimeoutMs = 5 * 60_000;
    (ctx as any).options.roleModels = { coordinator: "openai/gpt-5.4" };
    const sessionId = "sess_reenter";
    const shared = { model: { providerID: "anthropic", id: "claude-sonnet-4-6" } as any };
    let restoreHostReturned = false;
    ctx.session.get = async (arg: any) => ({ id: arg?.sessionID, model: { ...shared.model } });
    ctx.session.switchModel = async (input: any) => {
      if (input?.sessionID !== sessionId) return;
      shared.model = { ...input.model };
      if (input.model?.providerID === "anthropic") restoreHostReturned = true;
    };
    let isCurrentAfterRestore = 0;
    const origIsCurrent = ColonyBoardDB.prototype.isSessionLifecycleLeaseCurrent;
    ColonyBoardDB.prototype.isSessionLifecycleLeaseCurrent = function (
      this: ColonyBoardDB,
      sid: string,
      token: string,
      epoch: number,
    ) {
      if (sid === sessionId && restoreHostReturned) {
        isCurrentAfterRestore++;
        // Call 1 is the restore mutation's post-settlement fence check; call 2
        // is lifecycle.assertCurrent() for the exit event. Supersede there.
        if (isCurrentAfterRestore >= 2) return false;
      }
      return origIsCurrent.call(this, sid, token, epoch);
    };
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;
    try {
      const handlers = (ctx as any)._rpcHandlers;
      const colonyCmd = ((ctx as any)._cmds as Map<string, any>).get("colony")!;
      await colonyCmd.execute({ sessionID: sessionId, prompt: "Init task" });
      const snap = await handlers.getColonySnapshot({ sessionId });
      const colonyId = snap.colony.id as string;
      expect(shared.model).toEqual({ providerID: "openai", id: "gpt-5.4" } as any);
      await withRawDb(dbPath, join(root, "data"), async (raw) => {
        const life = raw
          .prepare("SELECT host_state_dirty FROM session_lifecycle WHERE session_id = ?")
          .get(sessionId) as any;
        expect(Number(life.host_state_dirty)).toBe(0);
      });
      const events = (ctx as any)._rpcEvents as Array<{ event: string; payload: any }>;
      const eventsBefore = events.length;
      const res = (await handlers.completeColony({
        colonyId,
        exitSession: true,
        callerSessionId: sessionId,
        sessionId,
        summary: "Exit",
      })) as any;
      expect(res.ok).toBe(true);
      expect(restoreHostReturned).toBe(true);
      expect(isCurrentAfterRestore).toBeGreaterThanOrEqual(2);
      // assertCurrent threw (superseded) before the exit marker was set: the
      // session's historical colony must remain visible to the snapshot and no
      // session_exited event may be emitted.
      const snapAfter = await handlers.getColonySnapshot({ sessionId });
      expect(snapAfter.colony?.id).toBe(colonyId);
      expect(events.slice(eventsBefore).some((e) => e.payload?.reason === "session_exited")).toBe(false);
    } finally {
      ColonyBoardDB.prototype.isSessionLifecycleLeaseCurrent = origIsCurrent;
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("Round 10 NIT 1: applyMemberModelWithDesired rolls back when member disappears between pre-check and transaction", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r10-n1-"));
    const dbPath = join(dir, "board.db");
    const sqlite = await openSqliteDatabase(dbPath);
    const db = new ColonyBoardDB(sqlite, dir);
    const other = await openSqliteDatabase(dbPath);
    const sessionId = "sess_r10_n1";
    const OLD_MODEL = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    const NEW_MODEL = { providerID: "openai", id: "gpt-5.4" };
    const PERMS = [{ permission: "edit", pattern: "*", action: "allow" }];
    try {
      const created = db.createColonyWithCoordinator({
        title: "R10 N1",
        objective: "applyMemberModelWithDesired TOCTOU",
        coordinatorSessionId: sessionId,
        workspaceDir: dir,
        model: OLD_MODEL,
      });
      expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
      const worker = db.insertMember({
        colonyId: created.colony.id,
        name: "w1",
        sessionId: "sess_r10_n1_worker",
        role: "worker",
        addedBy: "coordinator",
        model: OLD_MODEL,
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "work",
      });
      const lease = db.tryAcquireSessionLifecycleLease({
        sessionId: worker.session_id,
        token: "r10-n1-lease",
        operation: "lifecycle",
        pid: process.pid,
        instanceId: "inst-r10-n1",
        ttlMs: 5000,
      });
      expect(lease).not.toBeNull();
      expect(
        db.setSessionLifecycleDesired(worker.session_id, lease!, {
          colonyId: created.colony.id,
          permissions: PERMS,
          model: OLD_MODEL,
        }),
      ).toBe(true);
      const before = db.getSessionLifecycleState(worker.session_id)!;
      expect(Number(before.desired_version)).toBe(1);

      const origTx = db.withImmediateTransaction;
      let deleteBeforeTx = true;
      db.withImmediateTransaction = function <T>(this: ColonyBoardDB, fn: () => T): T {
        if (deleteBeforeTx) {
          deleteBeforeTx = false;
          // Another connection deletes the member AFTER the pre-transaction
          // existence read and BEFORE BEGIN IMMEDIATE.
          other.prepare("DELETE FROM members WHERE id = ?").run(worker.id);
        }
        return origTx.call(this, fn) as T;
      };
      let result: { applied: boolean; reason?: string };
      try {
        result = db.applyMemberModelWithDesired(
          worker.session_id,
          lease!,
          { colonyId: created.colony.id, permissions: PERMS, model: NEW_MODEL },
          worker.id,
          NEW_MODEL,
        );
      } finally {
        db.withImmediateTransaction = origTx;
      }
      expect(result.applied).toBe(false);
      expect(result.reason).toBe("missing_member");
      expect(db.getMemberById(worker.id)).toBeUndefined();
      // All-or-nothing: the session_lifecycle desired update rolled back too.
      const after = db.getSessionLifecycleState(worker.session_id)!;
      expect(Number(after.desired_version)).toBe(1);
      expect(JSON.parse(after.desired_model_json!)).toEqual(OLD_MODEL as any);
      expect(JSON.parse(after.desired_permissions_json!)).toEqual(PERMS as any);
    } finally {
      db.close();
      other.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  test("Round 10 NIT 2a: skipModel performs fenced switchModel when host.readModel returns null/throws and clears dirty only after permissions", async () => {
    const P = [{ permission: "bash", pattern: "*", action: "allow" }];
    const M_TARGET = { providerID: "openai", id: "gpt-5.4", variant: "high" };
    const M_OTHER = { providerID: "anthropic", id: "claude-sonnet-4-6" };
    for (const variant of ["null", "throws"] as const) {
      const dir = mkdtempSync(join(tmpdir(), `colony-r10-n2a-${variant}-`));
      const sqlite = await openSqliteDatabase(join(dir, "board.db"));
      const db = new ColonyBoardDB(sqlite, dir);
      const sessionId = "sess_r10_n2a";
      const shared = { model: { ...M_OTHER } as any, permissions: [] as unknown[] };
      const calls = { switch: [] as any[], update: [] as any[][], clears: [] as any[] };
      const host = {
        readModel: async () => {
          if (variant === "throws") throw new Error("read model unavailable");
          return null;
        },
        switchModel: async (_sid: string, model: any) => {
          calls.switch.push({ ...model });
          shared.model = { ...model };
        },
        updatePermissions: async (_sid: string, perms: unknown[]) => {
          calls.update.push(perms);
          shared.permissions = perms;
        },
      };
      const coord = createSessionLifecycleCoordinator(2_000, {
        db,
        instanceId: `inst-r10-n2a-${variant}`,
        host,
        leaseTtlMs: 300,
      });
      const origClear = db.clearSessionLifecycleDirtyIfVersion;
      db.clearSessionLifecycleDirtyIfVersion = function (this: ColonyBoardDB, ...args: any[]) {
        calls.clears.push({
          permissions: shared.permissions,
          model: { ...shared.model },
          switchCount: calls.switch.length,
          updateCount: calls.update.length,
        });
        return (origClear as any).apply(this, args);
      } as typeof db.clearSessionLifecycleDirtyIfVersion;
      try {
        const created = db.createColonyWithCoordinator({
          title: "R10 N2a",
          objective: "skipModel null/throws",
          coordinatorSessionId: sessionId,
          workspaceDir: dir,
        });
        expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
        await coord.withSessionLifecycleLock(sessionId, async (lifecycle) => {
          expect(lifecycle.setDesired({ colonyId: created.colony.id, permissions: P, model: M_TARGET })).toBe(true);
        });
        db.markSessionLifecycleDirty(sessionId);
        expect(Number(db.getSessionLifecycleState(sessionId)?.host_state_dirty)).toBe(1);
        await coord.withSessionLifecycleLock(sessionId, (lifecycle) => lifecycle.reconcile({ skipModel: true }));
        expect(calls.switch).toEqual([M_TARGET] as any);
        expect(calls.update).toHaveLength(1);
        expect(calls.update[0]).toEqual(P as any);
        expect(calls.clears).toHaveLength(1);
        expect(calls.clears[0].switchCount).toBe(1);
        expect(calls.clears[0].updateCount).toBe(1);
        expect(calls.clears[0].permissions).toEqual(P as any);
        expect(calls.clears[0].model).toEqual(M_TARGET as any);
        expect(shared.model).toEqual(M_TARGET as any);
        expect(shared.permissions).toEqual(P as any);
        expect(Number(db.getSessionLifecycleState(sessionId)?.host_state_dirty)).toBe(0);
        expect(db.isSessionLifecycleDirtyPending(sessionId)).toBe(false);
      } finally {
        db.clearSessionLifecycleDirtyIfVersion = origClear;
        await coord.drainBackgroundWork();
        db.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    }
  });

  test("Round 10 NIT 2b: skipModel skips switchModel when host.readModel matches but still applies permissions before clearing dirty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-r10-n2b-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    const sessionId = "sess_r10_n2b";
    const P = [{ permission: "bash", pattern: "*", action: "allow" }];
    const M_TARGET = { providerID: "openai", id: "gpt-5.4", variant: "high" };
    const shared = { model: { ...M_TARGET } as any, permissions: [] as unknown[] };
    const calls = { switch: [] as any[], update: [] as any[][], clears: [] as any[], read: 0 };
    const host = {
      readModel: async () => {
        calls.read++;
        return { ...M_TARGET };
      },
      switchModel: async (_sid: string, model: any) => {
        calls.switch.push({ ...model });
        shared.model = { ...model };
      },
      updatePermissions: async (_sid: string, perms: unknown[]) => {
        calls.update.push(perms);
        shared.permissions = perms;
      },
    };
    const coord = createSessionLifecycleCoordinator(2_000, {
      db,
      instanceId: "inst-r10-n2b",
      host,
      leaseTtlMs: 300,
    });
    const origClear = db.clearSessionLifecycleDirtyIfVersion;
    db.clearSessionLifecycleDirtyIfVersion = function (this: ColonyBoardDB, ...args: any[]) {
      calls.clears.push({
        permissions: shared.permissions,
        model: { ...shared.model },
        switchCount: calls.switch.length,
        updateCount: calls.update.length,
      });
      return (origClear as any).apply(this, args);
    } as typeof db.clearSessionLifecycleDirtyIfVersion;
    try {
      const created = db.createColonyWithCoordinator({
        title: "R10 N2b",
        objective: "skipModel matching",
        coordinatorSessionId: sessionId,
        workspaceDir: dir,
      });
      expect(db.markColonyInitializationReady(created.colony.id, created.coordinator.id)).toBe(true);
      await coord.withSessionLifecycleLock(sessionId, async (lifecycle) => {
        expect(lifecycle.setDesired({ colonyId: created.colony.id, permissions: P, model: M_TARGET })).toBe(true);
      });
      db.markSessionLifecycleDirty(sessionId);
      expect(Number(db.getSessionLifecycleState(sessionId)?.host_state_dirty)).toBe(1);
      await coord.withSessionLifecycleLock(sessionId, (lifecycle) => lifecycle.reconcile({ skipModel: true }));
      expect(calls.read).toBeGreaterThanOrEqual(1);
      expect(calls.switch).toHaveLength(0);
      expect(calls.update).toHaveLength(1);
      expect(calls.update[0]).toEqual(P as any);
      expect(calls.clears).toHaveLength(1);
      expect(calls.clears[0].switchCount).toBe(0);
      expect(calls.clears[0].updateCount).toBe(1);
      expect(calls.clears[0].permissions).toEqual(P as any);
      expect(calls.clears[0].model).toEqual(M_TARGET as any);
      expect(shared.model).toEqual(M_TARGET as any);
      expect(shared.permissions).toEqual(P as any);
      expect(Number(db.getSessionLifecycleState(sessionId)?.host_state_dirty)).toBe(0);
      expect(db.isSessionLifecycleDirtyPending(sessionId)).toBe(false);
    } finally {
      db.clearSessionLifecycleDirtyIfVersion = origClear;
      await coord.drainBackgroundWork();
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

});
