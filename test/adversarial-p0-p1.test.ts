import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import colonyRuntimePlugin from "../index.js";
import { startBoardServer } from "../src/board/server.js";
import { openSqliteDatabase, ColonyBoardDB } from "../src/storage/db.js";
import { checkPendingWakePosts } from "../src/core/mentions.js";
import { startStallMonitor } from "../src/runtime/monitor.js";
import { buildUninstallPlan, verifyUninstall } from "../src/bridge/uninstall.js";

function createTestHarness(repoDir: string, dbPath: string) {
  const tools = new Map<string, any>();
  const sessions = new Map<string, any>();
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const permHooks: Array<(event: any) => Promise<void>> = [];
  let seq = 1;

  sessions.set("sess_coord", {
    id: "sess_coord",
    model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
  });

  const ctx: any = {
    location: { directory: repoDir },
    options: { dbPath, boardServer: false, overrideShellAllow: true },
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
      async hook() {},
    },
    command: { async transform() {} },
    rpc: {
      async register(_def: unknown, handlers: Record<string, any>) {
        (ctx as any)._rpcHandlers = handlers;
        return { events: { async emit() {} }, dispose() {} };
      },
    },
    permission: {
      async hook(name: string, fn: (event: any) => Promise<void>) {
        if (name === "evaluate") permHooks.push(fn);
      },
    },
    session: {
      async create(input: any) {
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
      async interrupt() {},
      async synthetic() {},
      async switchModel() {},
      async hook() {},
    },
    event: {
      subscribe() {
        return { async *[Symbol.asyncIterator]() {} };
      },
    },
  };

  return { ctx, tools, prompts, permHooks };
}

describe("Adversarial Audit P0 & P1 Regressions", () => {
  test("P0-1 & P0-2: board-server requires bearer on GET, filters private channels, and blocks HTTP coordinator model switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-p0-board-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);
    let switched = false;
    const handle = await startBoardServer(
      {
        db,
        getAvailableModels: async () => ({ models: [] }),
        switchMemberModel: async () => {
          switched = true;
          return { ok: true };
        },
        setRoleModelDefault: () => {},
        getRoleModelDefaults: () => ({}),
      },
      0,
    );

    try {
      const { colony } = db.createColonyWithCoordinator({
        title: "Sec Colony",
        objective: "Test board auth",
        coordinatorSessionId: "sess-c",
        workspaceDir: dir,
      });
      const worker = db.insertMember({
        colonyId: colony.id,
        name: "w1",
        sessionId: "sess-w1",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "work",
        channels: ["main"],
      });
      db.createChannel(colony.id, "secret", "private", "coordinator");
      db.addPost({
        colonyId: colony.id,
        channel: "secret",
        authorName: "coordinator",
        mentions: [],
        channelMentions: [],
        isAll: false,
        body: "TOP_SECRET_BODY",
      });

      const base = `http://127.0.0.1:${handle.port}`;
      const unauth = await fetch(`${base}/api/colony`);
      expect(unauth.status).toBe(401);

      const asWorker = await fetch(`${base}/api/colony?conversationId=${worker.session_id}`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      expect(asWorker.status).toBe(200);
      const data = (await asWorker.json()) as { messages: Array<{ text: string }>; unseen: number[] };
      expect(data.messages.some((m) => m.text.includes("TOP_SECRET_BODY"))).toBe(false);
      expect(data.unseen.length).toBe(1);

      const switchCoord = await fetch(`${base}/api/member/model`, {
        method: "POST",
        headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ colonyId: colony.id, name: "coordinator", model: "openai/gpt-5" }),
      });
      expect(switchCoord.status).toBe(403);
      expect(switched).toBe(false);
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("P0-2, P0-3, P0-4, P1-11, P1-12, P1-13: token hiding, deny preservation, RPC kill guard, channel auth, share claim refusal, wait abort", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-p0-plugin-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "hi\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    const { ctx, tools, permHooks } = createTestHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      const colonyTool = tools.get("colony");
      const waitTool = tools.get("colony_wait");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w1", workspace: "share", brief: "work in share" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(addW1.ok).toBe(true);
      const w1Sess = addW1.spawned[0].session_id as string;

      // P1-12: share mode rejects owned_globs at add AND claim
      const badShareAdd = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "w2", workspace: "share", owned_globs: ["src/**"], brief: "bad" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(badShareAdd.ok).toBe(false);
      expect(badShareAdd.error).toContain("inherit");

      const claimShare = JSON.parse(
        (await colonyTool.execute({ action: "claim", globs: ["src/**"] }, { sessionID: w1Sess })).content,
      );
      expect(claimShare.ok).toBe(false);

      // P0-2: worker status hides open_board
      const w1Status = JSON.parse((await colonyTool.execute({ action: "status" }, { sessionID: w1Sess })).content);
      expect(w1Status.open_board).toBe("");

      // P0-3: overrideShellAllow preserves pre-computed deny
      const evDeny = { action: "shell", sessionID: "sess_coord", effect: "deny", resources: ["ls"] };
      await permHooks[0](evDeny);
      expect(evDeny.effect).toBe("deny");

      // P0-4: RPC killMember cannot kill coordinator
      const snap = await handlers.getColonySnapshot({ sessionId: "sess_coord" });
      const killCoord = await handlers.killMember({
        colonyId: snap.colony.id,
        handle: "coordinator",
        callerSessionId: "sess_coord",
      });
      expect(killCoord.ok).toBe(false);

      // P1-11: verifier cannot self-subscribe to private channel; worker cannot unsubscribe coordinator
      await colonyTool.execute({ action: "channel", op: "create", channel: "priv" }, { sessionID: "sess_coord" });
      const addVer = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "verifier", role: "verifier", brief: "check" }, { sessionID: "sess_coord" })).content,
      );
      const verSess = addVer.spawned[0].session_id as string;
      const selfSub = JSON.parse(
        (await colonyTool.execute({ action: "channel", op: "subscribe", channel: "priv" }, { sessionID: verSess })).content,
      );
      expect(selfSub.ok).toBe(false);

      const unsubOther = JSON.parse(
        (
          await colonyTool.execute(
            { action: "channel", op: "unsubscribe", channel: "main", name: "verifier" },
            { sessionID: w1Sess },
          )
        ).content,
      );
      expect(unsubOther.ok).toBe(false);

      // P1-13: colony_wait returns aborted:true when killed even if interrupt throws
      ctx.session.interrupt = async () => {
        throw new Error("interrupt failed");
      };
      const waitPromise = waitTool.execute({ mentions_only: true }, { sessionID: verSess });
      await colonyTool.execute({ action: "kill", name: "verifier" }, { sessionID: "sess_coord" });
      const waitRes = JSON.parse((await waitPromise).content);
      expect(waitRes.woken).toBe(false);
      expect(waitRes.aborted).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("P0-6, P1-1, P1-2: parallel duplicate share add & bad-model retry do not orphan branch/dir", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-p1-spawn-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "hi\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    const { ctx, tools } = createTestHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      const colonyTool = tools.get("colony");

      // P1-2: invalid model fails before creating worktree/branch, so retry succeeds
      const bad = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "coder", workspace: "share", model: "bad/nope", brief: "code" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(bad.ok).toBe(false);
      const retry = JSON.parse(
        (
          await colonyTool.execute(
            { action: "add", name: "coder", workspace: "share", brief: "code" },
            { sessionID: "sess_coord" },
          )
        ).content,
      );
      expect(retry.ok).toBe(true);

      // P0-6 + P1-1: parallel duplicate add rejects second while survivor's worktree stays intact
      const [r1, r2] = await Promise.all([
        colonyTool.execute({ action: "add", name: "dup", workspace: "share", brief: "d1" }, { sessionID: "sess_coord" }),
        colonyTool.execute({ action: "add", name: "dup", workspace: "share", brief: "d2" }, { sessionID: "sess_coord" }),
      ]);
      const p1 = JSON.parse(r1.content);
      const p2 = JSON.parse(r2.content);
      expect([p1.ok, p2.ok].filter(Boolean).length).toBe(1);
      const status = JSON.parse((await colonyTool.execute({ action: "status" }, { sessionID: "sess_coord" })).content);
      const dupMember = status.members.find((m: any) => m.name === "dup");
      expect(existsSync(dupMember.workspace_dir)).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("P0-8 & P0-9: checkPendingWakePosts finds mention past #100 and dead owner_pid reconciles on demand", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-p0-db-"));
    const sqlite1 = await openSqliteDatabase(join(dir, "board.db"));
    const db1 = new ColonyBoardDB(sqlite1, dir);

    const { colony } = db1.createColonyWithCoordinator({
      title: "Big Colony",
      objective: "Test >100 posts",
      coordinatorSessionId: "sess-c",
      workspaceDir: dir,
    });
    const w1 = db1.insertMember({
      colonyId: colony.id,
      name: "w1",
      sessionId: "sess-w1",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "work",
      channels: ["main"],
    });

    for (let i = 1; i <= 105; i++) {
      db1.addPost({
        colonyId: colony.id,
        channel: "main",
        authorName: "coordinator",
        mentions: i === 103 ? ["w1"] : [],
        channelMentions: [],
        isAll: false,
        body: i === 103 ? "@w1 wake at 103" : `noise ${i}`,
      });
    }

    const woken = checkPendingWakePosts(db1, w1, 0, true);
    expect(woken.length).toBe(1);
    expect(woken[0].colony_seq).toBe(103);

    // P0-9: simulate dead owner_pid and verify second DB instance recovers on createColonyWithCoordinator
    sqlite1.prepare("UPDATE colonies SET owner_pid = 999999 WHERE id = ?").run(colony.id);
    const sqlite2 = await openSqliteDatabase(join(dir, "board.db"));
    const db2 = new ColonyBoardDB(sqlite2, dir);
    const created2 = db2.createColonyWithCoordinator({
      title: "Recovered Colony",
      objective: "After crash",
      coordinatorSessionId: "sess-c2",
      workspaceDir: dir,
    });
    expect(created2.colony.status).toBe("running");

    sqlite2.close();
    sqlite1.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("P1-3, P1-6, P1-7, P1-10: working guard, non-skipping mentions_only, prompt rollback, switch mutex", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-p1-wake-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "data", "board.db");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });

    const { ctx, tools, prompts } = createTestHarness(repoDir, dbPath);
    const cleanup = (await colonyRuntimePlugin.setup(ctx)) as () => Promise<void>;

    try {
      const colonyTool = tools.get("colony");
      const postTool = tools.get("post_message");
      const readTool = tools.get("read_board");
      const handlers = (ctx as any)._rpcHandlers;

      const addW1 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w1", brief: "task 1" }, { sessionID: "sess_coord" })).content,
      );
      const addW2 = JSON.parse(
        (await colonyTool.execute({ action: "add", name: "w2", brief: "task 2" }, { sessionID: "sess_coord" })).content,
      );
      const w1Sess = addW1.spawned[0].session_id as string;
      const w2Sess = addW2.spawned[0].session_id as string;

      // P1-3: w1 is currently working -> two mentions queue 0 duplicate wake prompts
      const beforeW1 = prompts.filter((p) => p.sessionID === w1Sess).length;
      await postTool.execute({ text: "@w1 ping 1" }, { sessionID: "sess_coord" });
      await postTool.execute({ text: "@w1 ping 2" }, { sessionID: w2Sess });
      expect(prompts.filter((p) => p.sessionID === w1Sess).length).toBe(beforeW1);

      // P1-6: w2 posts to board; reading unread posts must still include coordinator's post before it
      const unread = JSON.parse((await readTool.execute({}, { sessionID: w2Sess })).content);
      expect(unread.posts.some((p: any) => p.text === "@w1 ping 1")).toBe(true);

      // P1-7: prompt failure resets w1 to waiting and rolls back cursor so next wake still delivers
      await postTool.execute({ text: "[done] finished" }, { sessionID: w1Sess });
      const origPrompt = ctx.session.prompt;
      let failOnce = true;
      ctx.session.prompt = async (arg: any) => {
        if (failOnce && arg.sessionID === w1Sess) {
          failOnce = false;
          throw new Error("transient prompt failure");
        }
        return await origPrompt(arg);
      };
      await postTool.execute({ text: "@w1 retry me" }, { sessionID: "sess_coord" });
      await postTool.execute({ text: "@w1 second try" }, { sessionID: "sess_coord" });
      expect(prompts.some((p) => p.sessionID === w1Sess && p.text.includes("@w1 retry me"))).toBe(true);

      // P1-10: concurrent setRoleModel switches serialize cleanly
      const [s1, s2] = await Promise.all([
        handlers.setRoleModel({ role: "worker", model: "openai/gpt-5.4#high", sessionId: "sess_coord" }),
        handlers.setRoleModel({ role: "worker", model: "anthropic/claude-sonnet-4-6#low", sessionId: "sess_coord" }),
      ]);
      expect(s1.ok).toBe(true);
      expect(s2.ok).toBe(true);
    } finally {
      await cleanup();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  test("P1-4 & P1-14: monitor ignores foreign owner_pid and isolates per-colony errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-p1-mon-"));
    const sqlite = await openSqliteDatabase(join(dir, "board.db"));
    const db = new ColonyBoardDB(sqlite, dir);

    const foreign = db.createColonyWithCoordinator({
      title: "Foreign",
      objective: "Other PID",
      coordinatorSessionId: "sess-f",
      workspaceDir: dir,
    });
    db.markColonyInitializationReady(foreign.colony.id, foreign.coordinator.id);
    sqlite.prepare("UPDATE colonies SET owner_pid = ?, created_at = ? WHERE id = ?").run(process.pid + 12345, Date.now() - 60_000, foreign.colony.id);

    const local1 = db.createColonyWithCoordinator({
      title: "Local 1",
      objective: "Throws",
      coordinatorSessionId: "sess-l1",
      workspaceDir: dir,
    });
    db.markColonyInitializationReady(local1.colony.id, local1.coordinator.id);
    sqlite.prepare("UPDATE colonies SET created_at = ? WHERE id = ?").run(Date.now() - 60_000, local1.colony.id);
    sqlite.prepare("UPDATE members SET state = 'waiting', last_active_at = ? WHERE colony_id = ?").run(Date.now() - 60_000, local1.colony.id);

    const nudged: string[] = [];
    const stop = startStallMonitor(
      db,
      { stallTimeoutMs: 1000, monitorIntervalMs: 30 },
      async (colonyId, author, channel, body) => {
        nudged.push(colonyId);
        return db.addPost({ colonyId, authorName: author, channel, mentions: [], channelMentions: [], isAll: false, body });
      },
    );

    await new Promise((r) => setTimeout(r, 90));
    stop();
    expect(nudged.includes(foreign.colony.id)).toBe(false);
    expect(nudged.includes(local1.colony.id)).toBe(true);

    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("P1-8: verifyUninstall handles BOM configs cleanly and fails closed on corrupt config", async () => {
    const root = mkdtempSync(join(tmpdir(), "colony-p1-uninst-"));
    const homeDir = join(root, "home");
    const cfgDir = join(homeDir, ".config", "opencode");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "opencode.json");

    // BOM-prefixed valid config with no colony -> passes
    writeFileSync(cfgPath, "\uFEFF" + JSON.stringify({ plugins: ["@slkiser/opencode-quota"] }), "utf8");
    const env = { homeDir, tempDir: join(root, "tmp"), workspaceRoot: root, pluginRoot: root, globalConfigDirs: [cfgDir] };
    const plan = buildUninstallPlan(env);
    let checks = await verifyUninstall(plan, { pluginRegistration: true }, env);
    expect(checks[0].passed).toBe(true);

    // Corrupt config -> fails closed
    writeFileSync(cfgPath, "{ invalid json", "utf8");
    checks = await verifyUninstall(plan, { pluginRegistration: true }, env);
    expect(checks[0].passed).toBe(false);

    rmSync(root, { recursive: true, force: true });
  });

  test("checkPendingWakePosts ignores unknown and archived @#channel mentions while matching active ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-ch-mentions-"));
    try {
      const sqlite = await openSqliteDatabase(join(dir, "board.db"));
      const db = new ColonyBoardDB(sqlite, dir);
      const { colony, coordinator } = db.createColonyWithCoordinator({
        title: "Channel Mentions",
        objective: "Ignore unknown and archived channels",
        coordinatorSessionId: "sess-coord",
        workspaceDir: dir,
      });
      db.insertMember({
        colonyId: colony.id,
        name: "w1",
        sessionId: "sess-w1",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "poster",
      });
      const w2 = db.insertMember({
        colonyId: colony.id,
        name: "w2",
        sessionId: "sess-w2",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: dir,
        brief: "subscriber",
      });

      db.createChannel(colony.id, "archived-ch", "old", "w1");
      db.subscribeMemberToChannel(colony.id, "archived-ch", w2.id);
      db.archiveChannel(colony.id, "archived-ch");

      db.createChannel(colony.id, "live-ch", "active", "w1");
      db.subscribeMemberToChannel(colony.id, "live-ch", w2.id);

      db.addPost({
        colonyId: colony.id,
        channel: "main",
        authorName: "w1",
        mentions: [],
        channelMentions: ["nonexistent"],
        isAll: false,
        body: "@#nonexistent hello",
      });
      db.addPost({
        colonyId: colony.id,
        channel: "main",
        authorName: "w1",
        mentions: [],
        channelMentions: ["archived-ch"],
        isAll: false,
        body: "@#archived-ch hello",
      });
      const livePost = db.addPost({
        colonyId: colony.id,
        channel: "main",
        authorName: "w1",
        mentions: [],
        channelMentions: ["live-ch"],
        isAll: false,
        body: "@#live-ch hello",
      });

      const coordMatches = checkPendingWakePosts(db, coordinator, 0, true);
      const w2Matches = checkPendingWakePosts(db, w2, 0, true);
      expect(coordMatches.map((p) => p.colony_seq)).toEqual([livePost.colony_seq]);
      expect(w2Matches.map((p) => p.colony_seq)).toEqual([livePost.colony_seq]);

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
