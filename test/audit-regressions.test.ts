import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import colonyRuntimePlugin from "../index.js";
import { parseQuotaRetryDelayMs } from "../src/runtime/plugin.js";
import { buildSortedModelOptions, resolveRecommendedRoleModels } from "../gui/recommended_models.js";
import { buildVerificationIncompleteNudge, findUnansweredMentionTarget, hasFreshVerifierPass } from "../src/runtime/monitor.js";
import { parseMentionsFromText } from "../src/core/mentions.js";
import { buildMemberOpeningPrompt, COORDINATOR_PROTOCOL } from "../src/core/prompts.js";
import { validateChannelName, validateMemberName } from "../src/core/security.js";
import { parseVerifierVerdict } from "../src/core/verdict.js";
import { cleanupMemberWorkspace, DIRCOPY_MARKER_FILE, provisionMemberWorkspace } from "../src/workspace/workspace.js";
import { openSqliteDatabase, ColonyBoardDB } from "../src/storage/db.js";
import { registerColonyCommands } from "../src/runtime/commands.js";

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
            throw new Error("active colony exists");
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
          if (ensureCalls === 1) throw new Error("active colony exists");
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
});
