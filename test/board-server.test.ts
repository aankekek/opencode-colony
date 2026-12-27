import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { startBoardServer, type BoardServerDeps } from "../src/board/server.js";
import { createRpcHandlers, type RpcHandlerDeps } from "../src/bridge/rpc-handlers.js";
import { startEventStreamConsumer } from "../src/runtime/hooks.js";
import { openSqliteDatabase, ColonyBoardDB } from "../src/storage/db.js";

async function createTestDeps(rootDir: string) {
  const sqlite = await openSqliteDatabase(join(rootDir, "board.db"));
  const db = new ColonyBoardDB(sqlite, rootDir);
  const calls: Array<{ colonyId: string; name: string; model?: string; variant?: string }> = [];
  const deps: BoardServerDeps = {
    db,
    getAvailableModels: async () => ({
      defaultModel: { providerID: "openai", modelID: "gpt-5" },
      models: [{ spec: "openai/gpt-5", providerID: "openai", id: "gpt-5", enabled: true, status: "active", variants: ["low", "high"] }],
    }),
    switchMemberModel: async (colonyId, name, model, variant) => {
      calls.push({ colonyId, name, model, variant });
      return { ok: true };
    },
    setRoleModelDefault: () => {},
    getRoleModelDefaults: () => ({}),
  };
  return { db, sqlite, deps, calls };
}
function createRpcDeps(db: ColonyBoardDB, boardUrl: string): RpcHandlerDeps {
  return {
    ctx: {} as never,
    db,
    isDbClosed: () => false,
    getBoardUrl: () => boardUrl,
    getBoardToken: () => "secret-token",
    canonicalWorkspaceRoot: "",
    roleModels: {},
    persistRoleModels: () => {},
    getAutoSpawnVerifier: () => false,
    setAutoSpawnVerifier: () => {},
    emitColonyChanged: () => {},
    resolveWaiterAborted: () => {},
    waitForQuiesce: async () => true,
    pendingKillCleanup: new Map(),
    switchMemberModelInPlace: async () => ({ name: "", model: "", preserved_history: false, rerun: false }),
    beforeUninstallRuntimeDataDelete: async () => {},
  };
}

describe("board-server", () => {
  test("rejects on EADDRINUSE instead of hanging (RT-H2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-eaddr-"));
    const { sqlite, deps } = await createTestDeps(dir);
    const first = await startBoardServer(deps, 0);
    try {
      await expect(startBoardServer(deps, first.port)).rejects.toThrow(/EADDRINUSE|address already in use|port .* in use/i);
    } finally {
      await first.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces bearer token, Content-Type, 64KB limit, and Host/Origin checks (RT-H3)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-sec-"));
    const { sqlite, deps, calls } = await createTestDeps(dir);
    const handle = await startBoardServer(deps, 0);
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      expect(handle.url).toBe(`${base}/?token=${handle.token}`);

      // Missing bearer token -> 401
      const noAuth = await fetch(`${base}/api/member/model`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ colonyId: "s1", name: "worker-1", model: "openai/gpt-5" }),
      });
      expect(noAuth.status).toBe(401);

      // Wrong Content-Type -> 415
      const badCt = await fetch(`${base}/api/member/model`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${handle.token}`,
          "Content-Type": "text/plain",
        },
        body: "{}",
      });
      expect(badCt.status).toBe(415);

      // >64KB body -> 413
      const huge = await fetch(`${base}/api/member/model`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${handle.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pad: "x".repeat(70_000) }),
      });
      expect(huge.status).toBe(413);

      // Cross-origin -> 403
      const badOrigin = await fetch(`${base}/api/colony`, {
        headers: { Origin: "https://evil.example" },
      });
      expect(badOrigin.status).toBe(403);

      // DNS rebind Host -> 403
      const badHost = await fetch(`${base}/api/colony`, {
        headers: { Host: `evil.example:${handle.port}` },
      });
      expect(badHost.status).toBe(403);

      // Valid authenticated POST -> 200
      const ok = await fetch(`${base}/api/member/model`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${handle.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ colonyId: "s1", name: "worker-1", model: "openai/gpt-5", variant: "high" }),
      });
      expect(ok.status).toBe(200);
      expect(calls.length).toBe(1);
      expect(calls[0]).toEqual({ colonyId: "s1", name: "worker-1", model: "openai/gpt-5", variant: "high" });
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("computes head from db.getLatestPost() above 500 posts (RT-M5)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-head-"));
    const { db, sqlite, deps } = await createTestDeps(dir);
    const { colony } = db.createColonyWithCoordinator({
      title: "Large Colony",
      objective: "Test >500 posts",
      coordinatorSessionId: "sess-coord",
      workspaceDir: dir,
    });
    for (let i = 1; i <= 505; i++) {
      db.addPost({
        colonyId: colony.id,
        channel: "main",
        authorName: "coordinator",
        mentions: [],
        channelMentions: [],
        isAll: false,
        body: `post #${i}`,
      });
    }
    const handle = await startBoardServer(deps, 0);
    try {
      // P0-1: Unauthenticated GET /api/colony must return 401
      const unauth = await fetch(`http://127.0.0.1:${handle.port}/api/colony`);
      expect(unauth.status).toBe(401);

      const res = await fetch(`http://127.0.0.1:${handle.port}/api/colony`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        colony: string;
        head: number;
        hasMore: boolean;
        etag: string;
        messages: Array<{ seq: number }>;
      };
      expect(data.colony).toBe(colony.id);
      expect(data.head).toBe(505);
      expect(data.hasMore).toBe(true);
      expect(data.messages.length).toBe(500);
      expect(data.messages[0].seq).toBe(6);
      expect(data.messages[data.messages.length - 1].seq).toBe(505);

      // K2: unchanged fast path must include member
      const unchangedRes = await fetch(`http://127.0.0.1:${handle.port}/api/colony?etag=${data.etag}`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      const unchangedData = (await unchangedRes.json()) as { unchanged: boolean; member: string | null };
      expect(unchangedData.unchanged).toBe(true);
      expect("member" in unchangedData).toBe(true);
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not resurrect a completed historical colony without params, but explicit colonyId still works", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-history-"));
    const { db, sqlite, deps } = await createTestDeps(dir);
    const { colony } = db.createColonyWithCoordinator({
      title: "Completed Colony",
      objective: "Historical only",
      coordinatorSessionId: "sess-completed",
      workspaceDir: dir,
    });
    db.setColonyStatus(colony.id, "completed");
    const handle = await startBoardServer(deps, 0);
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      // No active colony and no params: must NOT fall back to the most recent historical colony.
      const res = await fetch(`${base}/api/colony`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { colony: null };
      expect(data.colony).toBeNull();

      // Explicit colonyId remains a supported history-browsing path.
      const hist = await fetch(`${base}/api/colony?colonyId=${colony.id}`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      expect(hist.status).toBe(200);
      const histData = (await hist.json()) as { colony: string; members: unknown[] };
      expect(histData.colony).toBe(colony.id);
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns the active colony when no params are supplied (positive control)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-active-"));
    const { db, sqlite, deps } = await createTestDeps(dir);
    const { colony } = db.createColonyWithCoordinator({
      title: "Active Colony",
      objective: "Active default",
      coordinatorSessionId: "sess-active",
      workspaceDir: dir,
    });
    const handle = await startBoardServer(deps, 0);
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/colony`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { colony: string };
      expect(data.colony).toBe(colony.id);
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("getColonySnapshot appends colonyId to boardUrl, preserving token; zero-colony URL unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-snap-url-"));
    const { db, sqlite } = await createTestDeps(dir);
    try {
      const boardUrl = "http://127.0.0.1:4321/?token=secret-token&foo=bar";
      const handlers = createRpcHandlers(createRpcDeps(db, boardUrl));

      // No colony resolved: boardUrl must stay untouched (no colonyId injected).
      const empty = (await handlers.getColonySnapshot({})) as { colony: null; boardUrl: string };
      expect(empty.colony).toBeNull();
      expect(empty.boardUrl).toBe(boardUrl);

      const { colony } = db.createColonyWithCoordinator({
        title: "Snapshot Colony",
        objective: "boardUrl carries colonyId",
        coordinatorSessionId: "sess-snap",
        workspaceDir: dir,
      });
      const snap = (await handlers.getColonySnapshot({ colonyId: colony.id })) as { boardUrl: string };
      const parsed = new URL(snap.boardUrl);
      expect(parsed.origin).toBe("http://127.0.0.1:4321");
      expect(parsed.pathname).toBe("/");
      expect(parsed.searchParams.get("token")).toBe("secret-token");
      expect(parsed.searchParams.get("foo")).toBe("bar");
      expect(parsed.searchParams.get("colonyId")).toBe(colony.id);
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serves static colony_board assets and preload.js with CSP header", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-static-"));
    const { sqlite, deps } = await createTestDeps(dir);
    const handle = await startBoardServer(deps, 0);
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      for (const [path, expectedType] of [
        ["/", "text/html"],
        ["/preload.js", "application/javascript"],
        ["/styles.css", "text/css"],
        ["/hive.css", "text/css"],
        ["/hive.js", "application/javascript"],
        ["/colony.svg", "image/svg+xml"],
        ["/app.js", "application/javascript"],
        ["/gif.js", "application/javascript"],
      ]) {
        const res = await fetch(`${base}${path}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain(expectedType);
        expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
        expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      }
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preload accepts theme messages only from parent/opener and only CSS variables", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-preload-"));
    const { sqlite, deps } = await createTestDeps(dir);
    const handle = await startBoardServer(deps, 0);
    try {
      const source = await (await fetch(`http://127.0.0.1:${handle.port}/preload.js`)).text();
      const applied: string[] = [];
      let listener: ((event: unknown) => void) | undefined;
      const parent = {};
      const window = {
        parent,
        opener: null,
        location: { search: "", origin: "http://127.0.0.1" },
        addEventListener: (_type: string, fn: (event: unknown) => void) => {
          listener = fn;
        },
      };
      const document = {
        documentElement: {
          dataset: {} as Record<string, string>,
          style: {
            colorScheme: "",
            setProperty: (key: string, value: string) => applied.push(`${key}=${value}`),
          },
        },
      };
      runInNewContext(source, { window, document, URLSearchParams, Headers });
      applied.length = 0;

      listener?.({
        source: parent,
        data: { type: "colony:theme", mode: "light", tokens: { "--background": "#fff", display: "none" } },
      });
      expect(applied).toEqual(["--background=#fff"]);
      expect(document.documentElement.dataset.theme).toBe("light");

      applied.length = 0;
      listener?.({ source: {}, data: { type: "colony:theme", tokens: { "--background": "#000" } } });
      expect(applied).toEqual([]);
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preload supports Psychoscript opencode:message and opencode.postMessage with legacy fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-preload-oc-"));
    const { sqlite, deps } = await createTestDeps(dir);
    const handle = await startBoardServer(deps, 0);
    try {
      const source = await (await fetch(`http://127.0.0.1:${handle.port}/preload.js`)).text();
      const applied: string[] = [];
      const listeners = new Map<string, (event: unknown) => void>();
      const opencodePosts: unknown[] = [];
      const parentPosts: Array<{ payload: unknown; targetOrigin: string }> = [];
      const parent = {
        postMessage: (payload: unknown, targetOrigin: string) => {
          parentPosts.push({ payload, targetOrigin });
        },
      };
      const windowWithOpencode: Record<string, unknown> = {
        parent,
        opener: null,
        opencode: {
          postMessage: (payload: unknown) => opencodePosts.push(payload),
        },
        location: { search: "", origin: "http://127.0.0.1" },
        addEventListener: (type: string, fn: (event: unknown) => void) => {
          listeners.set(type, fn);
        },
      };
      const document = {
        documentElement: {
          dataset: {} as Record<string, string>,
          style: {
            colorScheme: "",
            setProperty: (key: string, value: string) => applied.push(`${key}=${value}`),
          },
        },
      };
      runInNewContext(source, { window: windowWithOpencode, document, URLSearchParams, Headers });
      applied.length = 0;

      listeners.get("opencode:message")?.({
        detail: { type: "colony:theme", mode: "light", tokens: { "--background": "#ffffff" } },
      });
      expect(document.documentElement.dataset.theme).toBe("light");
      expect(document.documentElement.style.colorScheme).toBe("light");
      expect(applied).toEqual(["--background=#ffffff"]);

      const sidecar = windowWithOpencode.sidecar as { ui: { toggleConversation: (id: string, name?: string) => void } };
      sidecar.ui.toggleConversation("ses_1", "worker-1");
      expect(opencodePosts).toEqual([{ type: "colony:open_session", sessionID: "ses_1", name: "worker-1" }]);
      expect(parentPosts).toEqual([]);

      // Fallback to window.parent.postMessage when window.opencode is absent
      delete windowWithOpencode.opencode;
      sidecar.ui.toggleConversation("ses_1", "worker-1");
      expect(opencodePosts).toEqual([{ type: "colony:open_session", sessionID: "ses_1", name: "worker-1" }]);
      expect(parentPosts).toEqual([
        { payload: { type: "colony:open_session", sessionID: "ses_1", name: "worker-1" }, targetOrigin: "*" },
      ]);
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preload.js only installs window.sidecar when a host bridge exists (Bug #34)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-preload-bridge-"));
    const { sqlite, deps } = await createTestDeps(dir);
    const handle = await startBoardServer(deps, 0);
    try {
      const source = await (await fetch(`http://127.0.0.1:${handle.port}/preload.js`)).text();

      const evaluate = (setup: (win: Record<string, any>) => void) => {
        const win: Record<string, any> = {
          opener: null,
          location: { search: "", origin: "http://127.0.0.1" },
          addEventListener: () => {},
        };
        setup(win);
        const doc = {
          documentElement: {
            dataset: {} as Record<string, string>,
            style: { colorScheme: "", setProperty: () => {} },
          },
        };
        runInNewContext(source, { window: win, document: doc, URLSearchParams, Headers });
        return win;
      };

      // Standalone top-level tab: no window.opencode and window.parent === window,
      // so no host exists and the shim must NOT define window.sidecar.
      const standalone = evaluate((win) => {
        win.parent = win;
      });
      expect(standalone.sidecar).toBeUndefined();

      // window.opencode.postMessage bridge alone (even top-level) installs it.
      const opencodePosts: unknown[] = [];
      const withOpencode = evaluate((win) => {
        win.parent = win;
        win.opencode = { postMessage: (payload: unknown) => opencodePosts.push(payload) };
      });
      const ocSidecar = withOpencode.sidecar as { ui: { toggleConversation: (id: string, name?: string) => void } };
      expect(typeof ocSidecar.ui.toggleConversation).toBe("function");
      ocSidecar.ui.toggleConversation("ses_9", "worker-9");
      expect(opencodePosts).toEqual([{ type: "colony:open_session", sessionID: "ses_9", name: "worker-9" }]);

      // window.parent !== window alone (legacy iframe bridge) installs it too.
      const parentPosts: Array<{ payload: unknown; targetOrigin: string }> = [];
      const parent = {
        postMessage: (payload: unknown, targetOrigin: string) => {
          parentPosts.push({ payload, targetOrigin });
        },
      };
      const withParent = evaluate((win) => {
        win.parent = parent;
      });
      const parentSidecar = withParent.sidecar as { ui: { toggleConversation: (id: string, name?: string) => void } };
      expect(typeof parentSidecar.ui.toggleConversation).toBe("function");
      parentSidecar.ui.toggleConversation("ses_10");
      expect(parentPosts).toEqual([
        { payload: { type: "colony:open_session", sessionID: "ses_10", name: "ses_10" }, targetOrigin: "*" },
      ]);
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sets Referrer-Policy: no-referrer on JSON and auth failures, and validates role-model writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-refpol-"));
    const { sqlite, deps } = await createTestDeps(dir);
    const roleModels: Record<string, string> = {};
    const written: Array<{ role: string; spec: string }> = [];
    deps.setRoleModelDefault = (role, spec) => {
      written.push({ role, spec });
      roleModels[role] = spec;
    };
    deps.getRoleModelDefaults = () => roleModels;
    const handle = await startBoardServer(deps, 0);
    const base = `http://127.0.0.1:${handle.port}`;
    const auth = { "Authorization": `Bearer ${handle.token}`, "Content-Type": "application/json" };
    try {
      // Authorized JSON response
      const json = await fetch(`${base}/api/colony`, { headers: { Authorization: `Bearer ${handle.token}` } });
      expect(json.status).toBe(200);
      expect(json.headers.get("referrer-policy")).toBe("no-referrer");

      // Unauthorized 401
      const denied = await fetch(`${base}/api/colony`);
      expect(denied.status).toBe(401);
      expect(denied.headers.get("referrer-policy")).toBe("no-referrer");

      // Unknown / prototype-polluting role keys are rejected and not persisted
      for (const role of ["__proto__", "constructor", "typo", "Coordinator "]) {
        const bad = await fetch(`${base}/api/role-models`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ role, model: "openai/gpt-5" }),
        });
        expect(bad.status).toBe(400);
        expect(await bad.json()).toEqual({ ok: false, error: "Unknown role" });
      }
      expect(written.length).toBe(0);
      expect(Object.prototype.hasOwnProperty.call(roleModels, "__proto__")).toBe(false);
      expect(roleModels).toEqual({});

      // Empty / malformed model specs are rejected
      for (const body of [
        { role: "worker", model: "" },
        { role: "worker", model: "   " },
        { role: "worker", model: "not-a-spec" },
        {},
      ]) {
        const bad = await fetch(`${base}/api/role-models`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify(body),
        });
        expect(bad.status).toBe(400);
        expect((await bad.json()).ok).toBe(false);
      }
      expect(written.length).toBe(0);

      // Positive control: a real role with a valid spec still persists
      const good = await fetch(`${base}/api/role-models`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ role: "worker", model: "openai/gpt-5#high" }),
      });
      expect(good.status).toBe(200);
      expect(await good.json()).toEqual({ ok: true, roleModels: { worker: "openai/gpt-5#high" } });
      expect(written).toEqual([{ role: "worker", spec: "openai/gpt-5#high" }]);

      // Legacy `spec` field keeps working
      const legacy = await fetch(`${base}/api/role-models`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ role: "verifier", spec: "openai/gpt-5" }),
      });
      expect(legacy.status).toBe(200);
      expect(roleModels).toEqual({ worker: "openai/gpt-5#high", verifier: "openai/gpt-5" });
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("board polling cannot hang: requests are abortable and always reschedule", () => {
    const src = readFileSync(new URL("../assets/colony_board/app.js", import.meta.url), "utf8");
    // (a) the GET passes an abort signal to fetch
    expect(src).toMatch(/method:\s*['"]GET['"][\s\S]{0,200}?signal/);
    // (b) a timeout controller drives that signal
    expect(/AbortController|AbortSignal\.timeout/.test(src)).toBe(true);
    // (c) the next poll stays scheduled from finally, so an error cannot stall it
    expect(src).toMatch(/finally\s*\{[^}]*setTimeout\(\s*poll\s*,/);
    // and overlapping invocations are guarded
    expect(src).toMatch(/pollInFlight/);
  });

  test("populates live systemAttention (quota, error, stuck) with stable ETag across rapid polls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-attn-"));
    const { db, sqlite, deps } = await createTestDeps(dir);
    deps.stallTimeoutMs = 120_000;
    const { colony } = db.createColonyWithCoordinator({
      title: "Attention Colony",
      objective: "Verify systemAttention",
      coordinatorSessionId: "sess-coord",
      workspaceDir: dir,
    });
    const wQuota = db.insertMember({
      colonyId: colony.id,
      name: "w-quota",
      sessionId: "sess-q",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "quota test",
      channels: ["main"],
    });
    const wErr = db.insertMember({
      colonyId: colony.id,
      name: "w-err",
      sessionId: "sess-e",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "err test",
      channels: ["main"],
    });
    const wStuck = db.insertMember({
      colonyId: colony.id,
      name: "w-stuck",
      sessionId: "sess-s",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "stuck test",
      channels: ["main"],
    });
    const wKilled = db.insertMember({
      colonyId: colony.id,
      name: "w-killed",
      sessionId: "sess-k",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "killed test",
      channels: ["main"],
    });

    const staleAt = Date.now() - 5 * 60_000;
    sqlite
      .prepare(`UPDATE members SET paused_quota = 1, last_error = ? WHERE id = ?`)
      .run("Rate limited 429", wQuota.id);
    sqlite
      .prepare(`UPDATE members SET last_error = ? WHERE id = ?`)
      .run("Tool crash", wErr.id);
    sqlite
      .prepare(`UPDATE members SET state = 'working', last_active_at = ? WHERE id = ?`)
      .run(staleAt, wStuck.id);
    sqlite
      .prepare(`UPDATE members SET state = 'killed', last_error = ? WHERE id = ?`)
      .run("Should be ignored", wKilled.id);

    const handle = await startBoardServer(deps, 0);
    const headers = { Authorization: `Bearer ${handle.token}` };
    try {
      const r1 = await fetch(`http://127.0.0.1:${handle.port}/api/colony`, { headers });
      expect(r1.status).toBe(200);
      const d1 = (await r1.json()) as {
        etag: string;
        systemAttention: Array<{
          id: string;
          member: string;
          kind: string;
          detail: string;
          text: string;
          conversation_id: string;
        }>;
      };
      // app.js reads `text` + `conversation_id`; hive.js reads `text || detail`.
      expect(d1.systemAttention).toEqual([
        {
          id: "sys-w-quota-quota",
          member: "w-quota",
          kind: "quota",
          detail: "Rate limited 429",
          text: "Rate limited 429",
          conversation_id: "sess-q",
        },
        {
          id: "sys-w-err-error",
          member: "w-err",
          kind: "error",
          detail: "Tool crash",
          text: "Tool crash",
          conversation_id: "sess-e",
        },
        {
          id: "sys-w-stuck-stuck",
          member: "w-stuck",
          kind: "stuck",
          detail: "Working without activity for over 2m",
          text: "Working without activity for over 2m",
          conversation_id: "sess-s",
        },
      ]);

      const r2 = await fetch(`http://127.0.0.1:${handle.port}/api/colony?etag=${d1.etag}`, { headers });
      expect(r2.status).toBe(200);
      const d2 = (await r2.json()) as { unchanged?: boolean; etag: string };
      expect(d2.unchanged).toBe(true);
      expect(d2.etag).toBe(d1.etag);
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("default stallTimeoutMs is 180_000: 150s idle worker is not flagged, >180s idle worker is flagged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-stall-default-"));
    const { db, sqlite, deps } = await createTestDeps(dir);
    delete deps.stallTimeoutMs;

    const { colony } = db.createColonyWithCoordinator({
      title: "Default Stall Timeout Colony",
      objective: "Verify 180s default stallTimeoutMs in Overview",
      coordinatorSessionId: "sess-coord",
      workspaceDir: dir,
    });
    const wIdle150 = db.insertMember({
      colonyId: colony.id,
      name: "w-150s",
      sessionId: "sess-150",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "150s idle worker",
      channels: ["main"],
    });
    const wIdle185 = db.insertMember({
      colonyId: colony.id,
      name: "w-185s",
      sessionId: "sess-185",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "185s idle worker",
      channels: ["main"],
    });

    const now = Date.now();
    sqlite
      .prepare(`UPDATE members SET state = 'working', last_active_at = ? WHERE id = ?`)
      .run(now - 150_000, wIdle150.id);
    sqlite
      .prepare(`UPDATE members SET state = 'working', last_active_at = ? WHERE id = ?`)
      .run(now - 185_000, wIdle185.id);

    const handle = await startBoardServer(deps, 0);
    const headers = { Authorization: `Bearer ${handle.token}` };
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/colony`, { headers });
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        systemAttention: Array<{
          id: string;
          member: string;
          kind: string;
          detail: string;
          text: string;
          conversation_id: string;
        }>;
      };
      expect(data.systemAttention).toEqual([
        {
          id: "sys-w-185s-stuck",
          member: "w-185s",
          kind: "stuck",
          detail: "Working without activity for over 3m",
          text: "Working without activity for over 3m",
          conversation_id: "sess-185",
        },
      ]);
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("supports omitRaw=1 on /api/colony and authenticated lazy /api/colony/raw", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-raw-"));
    const { db, sqlite, deps } = await createTestDeps(dir);
    const { colony } = db.createColonyWithCoordinator({
      title: "Raw Colony",
      objective: "Test lazy raw loading",
      coordinatorSessionId: "sess-coord",
      workspaceDir: dir,
    });
    const colonyDir = db.getColonyDir(colony.id);
    writeFileSync(join(colonyDir, "view.json"), JSON.stringify({ headline: "hello" }), "utf8");
    db.addPost({
      colonyId: colony.id,
      channel: "main",
      authorName: "coordinator",
      mentions: [],
      channelMentions: [],
      isAll: false,
      body: "raw-marker-post",
    });

    const handle = await startBoardServer(deps, 0);
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { Authorization: `Bearer ${handle.token}` };
    try {
      const omitRes = await fetch(`${base}/api/colony?omitRaw=1`, { headers });
      expect(omitRes.status).toBe(200);
      const omitData = (await omitRes.json()) as { raw: unknown; view: { exists: boolean } };
      expect(omitData.raw).toBeNull();
      expect(omitData.view.exists).toBe(true);

      const fullRes = await fetch(`${base}/api/colony`, { headers });
      const fullData = (await fullRes.json()) as { raw: { board: string; members: string; view: string } };
      expect(fullData.raw.board).toContain("raw-marker-post");
      expect(fullData.raw.view).toContain("hello");

      const unauthRaw = await fetch(`${base}/api/colony/raw`);
      expect(unauthRaw.status).toBe(401);

      const rawRes = await fetch(`${base}/api/colony/raw`, { headers });
      expect(rawRes.status).toBe(200);
      const rawData = (await rawRes.json()) as { colony: string; raw: { board: string; members: string; view: string } };
      expect(rawData.colony).toBe(colony.id);
      expect(rawData.raw.board).toContain("raw-marker-post");
      expect(rawData.raw.view).toContain("hello");
      expect(JSON.parse(rawData.raw.members).members.coordinator).toBeDefined();
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("paginates /api/colony/messages with auth, validation, and channel visibility", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-pages-"));
    const { db, sqlite, deps } = await createTestDeps(dir);
    const { colony } = db.createColonyWithCoordinator({
      title: "Paging Colony",
      objective: "Test /api/colony/messages",
      coordinatorSessionId: "sess-coord",
      workspaceDir: dir,
    });
    db.insertMember({
      colonyId: colony.id,
      name: "w-scoped",
      sessionId: "sess-scoped",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "scoped worker",
      channels: ["main"],
    });
    db.createChannel(colony.id, "secret", "Private topic", "coordinator");

    for (let i = 1; i <= 6; i++) {
      db.addPost({
        colonyId: colony.id,
        channel: i === 2 || i === 4 ? "secret" : "main",
        authorName: "coordinator",
        mentions: [],
        channelMentions: [],
        isAll: false,
        body: `msg-${i}`,
      });
    }

    const handle = await startBoardServer(deps, 0);
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { Authorization: `Bearer ${handle.token}` };
    try {
      expect((await fetch(`${base}/api/colony/messages?beforeSeq=5`)).status).toBe(401);
      expect((await fetch(`${base}/api/colony/messages`, { headers })).status).toBe(400);
      expect((await fetch(`${base}/api/colony/messages?beforeSeq=0`, { headers })).status).toBe(400);
      expect((await fetch(`${base}/api/colony/messages?beforeSeq=abc`, { headers })).status).toBe(400);

      // Global view sees all channels
      const globalRes = await fetch(`${base}/api/colony/messages?beforeSeq=6&limit=3`, { headers });
      expect(globalRes.status).toBe(200);
      const globalData = (await globalRes.json()) as {
        colony: string;
        hasMore: boolean;
        messages: Array<{ seq: number; channel: string; text: string }>;
      };
      expect(globalData.colony).toBe(colony.id);
      expect(globalData.messages.map((m) => m.seq)).toEqual([3, 4, 5]);
      expect(globalData.hasMore).toBe(true);

      // Scoped worker only sees main (seqs 1, 3, 5 before 6)
      const scopedRes = await fetch(
        `${base}/api/colony/messages?beforeSeq=6&limit=2&conversationId=sess-scoped`,
        { headers },
      );
      expect(scopedRes.status).toBe(200);
      const scopedData = (await scopedRes.json()) as {
        hasMore: boolean;
        messages: Array<{ seq: number; channel: string }>;
      };
      expect(scopedData.messages.map((m) => m.seq)).toEqual([3, 5]);
      expect(scopedData.hasMore).toBe(true);

      const scopedEndRes = await fetch(
        `${base}/api/colony/messages?beforeSeq=3&limit=2&conversationId=sess-scoped`,
        { headers },
      );
      const scopedEnd = (await scopedEndRes.json()) as {
        hasMore: boolean;
        messages: Array<{ seq: number }>;
      };
      expect(scopedEnd.messages.map((m) => m.seq)).toEqual([1]);
      expect(scopedEnd.hasMore).toBe(false);
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extracts safe screenshot frames and serves /api/frame with auth and nosniff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-frames-"));
    const { db, sqlite, deps } = await createTestDeps(dir);
    deps.workspaceRoot = dir;

    const shotsDir = join(dir, "shots");
    mkdirSync(shotsDir, { recursive: true });
    mkdirSync(join(dir, ".git"), { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    writeFileSync(join(shotsDir, "step1.png"), pngBytes);
    writeFileSync(join(shotsDir, "fenced.png"), pngBytes);
    writeFileSync(join(shotsDir, "notes.txt"), "not an image", "utf8");
    writeFileSync(join(dir, ".git", "x.png"), pngBytes);

    const { colony } = db.createColonyWithCoordinator({
      title: "Frame Colony",
      objective: "Test Screenshot Progress Reel",
      coordinatorSessionId: "sess-coord",
      workspaceDir: dir,
    });
    db.addPost({
      colonyId: colony.id,
      channel: "main",
      authorName: "coordinator",
      mentions: [],
      channelMentions: [],
      isAll: false,
      body: [
        "Initial render:",
        "Screenshot: shots/step1.png | First view",
        "```md",
        "Screenshot: shots/fenced.png | Inside fence",
        "```",
        "Screenshot: ../../etc/passwd | Escape",
        "Screenshot: .git/x.png | Protected",
        "Screenshot: shots/notes.txt | Wrong extension",
      ].join("\n"),
    });

    const handle = await startBoardServer(deps, 0);
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { Authorization: `Bearer ${handle.token}` };
    try {
      const snapRes = await fetch(`${base}/api/colony`, { headers });
      const snap = (await snapRes.json()) as { frames: Array<{ path: string; seq: number; caption: string }> };
      expect(snap.frames).toEqual([
        { path: "/shots/step1.png", seq: 1, caption: "First view" },
      ]);

      // Auth required
      expect((await fetch(`${base}/api/frame?path=/shots/step1.png`)).status).toBe(401);
      // Missing path -> 400
      expect((await fetch(`${base}/api/frame`, { headers })).status).toBe(400);

      // Valid frame -> 200 image/png + nosniff
      const okRes = await fetch(`${base}/api/frame?path=${encodeURIComponent("/shots/step1.png")}`, { headers });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("content-type")).toBe("image/png");
      expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await okRes.arrayBuffer())).toEqual(pngBytes);

      // Traversal, protected, non-image -> 404
      for (const bad of ["../../etc/passwd", "//evil/share/a.png", ".git/x.png", "shots/notes.txt", "shots/missing.png"]) {
        const res = await fetch(`${base}/api/frame?path=${encodeURIComponent(bad)}`, { headers });
        expect(res.status).toBe(404);
      }
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not apply an unrelated colony's member when colonyId and conversationId belong to different colonies (Bug #26)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-cross-colony-"));
    const { db, sqlite, deps } = await createTestDeps(dir);
    const { colony: colonyA } = db.createColonyWithCoordinator({
      title: "Colony A",
      objective: "Bug #26 colony A",
      coordinatorSessionId: "sess-coord-a",
      workspaceDir: dir,
    });
    db.createChannel(colonyA.id, "ops", "Operations", "coordinator");
    db.addPost({
      colonyId: colonyA.id,
      channel: "main",
      authorName: "coordinator",
      mentions: [],
      channelMentions: [],
      isAll: false,
      body: "a-main-post",
    });
    const opsPost = db.addPost({
      colonyId: colonyA.id,
      channel: "ops",
      authorName: "coordinator",
      mentions: [],
      channelMentions: [],
      isAll: false,
      body: "a-ops-post",
    });
    // Complete A so a second active colony can be created; explicit
    // colonyId lookups still resolve a completed colony.
    db.setColonyStatus(colonyA.id, "completed");
    const { colony: colonyB } = db.createColonyWithCoordinator({
      title: "Colony B",
      objective: "Bug #26 colony B",
      coordinatorSessionId: "sess-coord-b",
      workspaceDir: dir,
    });
    db.insertMember({
      colonyId: colonyB.id,
      name: "w-b",
      sessionId: "sess-worker-b",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "worker in colony B only",
      channels: ["main"],
      lastReadSeq: 999,
    });

    const handle = await startBoardServer(deps, 0);
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { Authorization: `Bearer ${handle.token}` };
    try {
      const qs = new URLSearchParams({ colonyId: colonyA.id, conversationId: "sess-worker-b" });
      const res = await fetch(`${base}/api/colony?${qs.toString()}`, { headers });
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        colony: string;
        member: string | null;
        unseen: number[];
        head: number;
        messages: Array<{ seq: number; channel: string; text: string }>;
      };
      expect(data.colony).toBe(colonyA.id);
      expect(data.member).toBeNull();
      // No convMember in colony A => no channel filtering and unseen is not
      // computed from w-b's last_read_seq (999) in colony B.
      expect(data.unseen).toEqual([]);
      expect(data.messages.some((m) => m.seq === opsPost.colony_seq && m.channel === "ops" && m.text === "a-ops-post")).toBe(true);
      expect(data.messages.some((m) => m.channel === "main" && m.text === "a-main-post")).toBe(true);

      const msgQs = new URLSearchParams({
        colonyId: colonyA.id,
        conversationId: "sess-worker-b",
        beforeSeq: String(data.head + 1),
      });
      const msgRes = await fetch(`${base}/api/colony/messages?${msgQs.toString()}`, { headers });
      expect(msgRes.status).toBe(200);
      const msgData = (await msgRes.json()) as {
        colony: string;
        messages: Array<{ seq: number; channel: string; text: string }>;
      };
      expect(msgData.colony).toBe(colonyA.id);
      expect(msgData.messages.some((m) => m.seq === opsPost.colony_seq && m.channel === "ops")).toBe(true);
      expect(msgData.messages.some((m) => m.channel === "main")).toBe(true);
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolves a shared session to the requested colony's member row (Bug #26)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-shared-session-"));
    const { db, sqlite, deps } = await createTestDeps(dir);
    const { colony: colonyA } = db.createColonyWithCoordinator({
      title: "Shared Colony A",
      objective: "Bug #26 shared session A",
      coordinatorSessionId: "sess-coord-shared-a",
      workspaceDir: dir,
    });
    db.createChannel(colonyA.id, "ops", "Operations", "coordinator");
    const sharedA = db.insertMember({
      colonyId: colonyA.id,
      name: "w-a-shared",
      sessionId: "sess-shared",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "shared session in colony A",
      channels: ["main"],
    });
    db.addPost({
      colonyId: colonyA.id,
      channel: "main",
      authorName: "coordinator",
      mentions: [],
      channelMentions: [],
      isAll: false,
      body: "shared-a-main-post",
    });
    const opsPost = db.addPost({
      colonyId: colonyA.id,
      channel: "ops",
      authorName: "coordinator",
      mentions: [],
      channelMentions: [],
      isAll: false,
      body: "shared-a-ops-post",
    });
    db.setColonyStatus(colonyA.id, "completed");
    // Partial unique index idx_active_member_session (WHERE state != 'killed')
    // allows a reused session to be live in only one colony at a time, so
    // colony A's row must be killed before colony B's row can be inserted.
    // The resolver's listMembers(..., true) still finds the killed A row.
    db.setMemberState(sharedA.id, "killed");
    const { colony: colonyB } = db.createColonyWithCoordinator({
      title: "Shared Colony B",
      objective: "Bug #26 shared session B",
      coordinatorSessionId: "sess-coord-shared-b",
      workspaceDir: dir,
    });
    db.insertMember({
      colonyId: colonyB.id,
      name: "w-b-shared",
      sessionId: "sess-shared",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "shared session in colony B (latest row globally)",
      channels: ["main"],
    });
    // Precondition: a global latest-by-session lookup would pick colony B's
    // row, which is exactly the cross-colony leak being regressed against.
    expect(db.getLatestMemberBySession("sess-shared")?.name).toBe("w-b-shared");
    expect(db.getLatestMemberBySession("sess-shared")?.colony_id).toBe(colonyB.id);

    const handle = await startBoardServer(deps, 0);
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { Authorization: `Bearer ${handle.token}` };
    try {
      const qsA = new URLSearchParams({ colonyId: colonyA.id, conversationId: "sess-shared" });
      const resA = await fetch(`${base}/api/colony?${qsA.toString()}`, { headers });
      expect(resA.status).toBe(200);
      const dataA = (await resA.json()) as {
        colony: string;
        member: string | null;
        unseen: number[];
        messages: Array<{ seq: number; channel: string; text: string }>;
      };
      expect(dataA.colony).toBe(colonyA.id);
      expect(dataA.member).toBe("w-a-shared");
      // Colony A's row only subscribes to main, so the ops post is unseen
      // and filtered out for this member.
      expect(dataA.unseen).toEqual([opsPost.colony_seq]);
      expect(dataA.messages.some((m) => m.channel === "ops")).toBe(false);
      expect(dataA.messages.some((m) => m.channel === "main")).toBe(true);

      // Positive control: asking for colony B resolves colony B's row.
      const qsB = new URLSearchParams({ colonyId: colonyB.id, conversationId: "sess-shared" });
      const resB = await fetch(`${base}/api/colony?${qsB.toString()}`, { headers });
      expect(resB.status).toBe(200);
      const dataB = (await resB.json()) as { colony: string; member: string | null };
      expect(dataB.colony).toBe(colonyB.id);
      expect(dataB.member).toBe("w-b-shared");
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("board md() renders GFM tables and preserves multi-token inline code spans", () => {
    const src = readFileSync(new URL("../assets/colony_board/app.js", import.meta.url), "utf8");
    const escMatch = src.match(/const esc = [^\n]+;/);
    const mentionStart = src.indexOf("const MENTION_RE =");
    const mdEnd = src.indexOf("const canOpenConversation =", mentionStart);
    expect(escMatch).not.toBeNull();
    expect(mentionStart).toBeGreaterThan(-1);
    expect(mdEnd).toBeGreaterThan(mentionStart);

    const escSrc = escMatch![0];
    const mdSectionSrc = src.slice(mentionStart, mdEnd);
    const buildMd = new Function(
      "state",
      `
      const hasChannels = () => false;
      const colonyChannels = () => [];
      const members = () => state.snap?.members || [];
      const memberByLower = (lower) => members().find((m) => m.name.toLowerCase() === lower);
      const statusLabel = (s) => s || "waiting";
      ${escSrc}
      ${mdSectionSrc}
      return md;
      `,
    );
    const md = buildMd({
      snap: {
        members: [{ name: "verifier", status: "waiting" }, { name: "types", status: "working" }],
        messages: [{ seq: 5, agent: "worker-1" }, { seq: 1, agent: "coordinator" }],
      },
    }) as (input: string) => string;

    // 1. GFM verification table with alignment markers, escaped HTML, and inline formatting
    const tableOut = md(
      [
        "| Check | Result | Notes |",
        "| :--- | :---: | ---: |",
        "| `bun test` | **PASS** | <script>alert(1)</script> \\| `#5` |",
        "no-outer-pipes | ok | @verifier",
      ].join("\n"),
    );
    expect(tableOut).toContain("<table><thead><tr>");
    expect(tableOut).toContain('<th style="text-align:left">Check</th>');
    expect(tableOut).toContain('<th style="text-align:center">Result</th>');
    expect(tableOut).toContain('<th style="text-align:right">Notes</th>');
    expect(tableOut).toContain("<tbody><tr>");
    expect(tableOut).toContain("<code>bun test</code>");
    expect(tableOut).toContain("<strong>PASS</strong>");
    expect(tableOut).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(tableOut).not.toContain("<script>");
    expect(tableOut).toContain('<code class="seq-ref-only"><button type="button" class="ref seq-ref" data-seq-ref="5"');
    expect(tableOut).toContain('<span class="mention" title="verifier · waiting">@verifier</span>');
    expect(tableOut).toContain('<td style="text-align:left">no-outer-pipes</td>');

    // 2. Multi-token inline code stays intact without <em>, mention spans, or #seq buttons
    const multiCode = md("Check `src/*.ts @types/node #1` and `a *b* c` with *real italic*.");
    expect(multiCode).toContain("<code>src/*.ts @types/node #1</code>");
    expect(multiCode).toContain("<code>a *b* c</code>");
    expect(multiCode).not.toContain("<em>b</em>");
    expect(multiCode).not.toContain("@types</span>");
    expect(multiCode).not.toContain('data-seq-ref="1"');
    expect(multiCode).toContain("<em>real italic</em>");

    // 3. Standalone `#5` still renders the seq-ref-only citation pill
    const standalone = md("See `#5` for details and #1 too.");
    expect(standalone).toContain(
      '<code class="seq-ref-only"><button type="button" class="ref seq-ref" data-seq-ref="5" data-ov-seq="5" data-testid="colony-seq-ref" title="Go to #5 (worker-1)">#5</button></code>',
    );
    expect(standalone).toContain('data-seq-ref="1"');

    // 4. Pipe line without a separator row stays a paragraph
    const plain = md("a | b\nnot a separator");
    expect(plain).toBe("<p>a | b</p><p>not a separator</p>");
  });

  test("board goToPost pages older messages when seq precedes the window and toasts when unreachable", async () => {
    const src = readFileSync(new URL("../assets/colony_board/app.js", import.meta.url), "utf8");
    const loadStart = src.indexOf("async function loadOlderMessages()");
    const loadEnd = src.indexOf("function ingest(snap)", loadStart);
    const goStart = src.indexOf("const MAX_GOTO_PAGES =");
    const goEnd = src.indexOf("// Feedback starts in the coordinator's chat", goStart);
    expect(loadStart).toBeGreaterThan(-1);
    expect(loadEnd).toBeGreaterThan(loadStart);
    expect(goStart).toBeGreaterThan(-1);
    expect(goEnd).toBeGreaterThan(goStart);

    const harness = (opts: {
      initialMessages: Array<{ seq: number }>;
      hasMore: boolean;
      pages: Record<number, { messages: Array<{ seq: number }>; hasMore: boolean }>;
      onGetJson?: (path: string) => void;
    }) => {
      const state = {
        colony: "c1",
        loadingOlder: false,
        olderRequestSeq: 0,
        olderMessages: [] as Array<{ seq: number }>,
        olderHasMore: null as boolean | null,
        seenSeqs: new Set(opts.initialMessages.map((m) => m.seq)),
        stick: true,
        snap: {
          hasMore: opts.hasMore,
          messages: [...opts.initialMessages],
        },
      };
      const toasts: string[] = [];
      const scrolled: number[] = [];
      const requests: string[] = [];
      const feedEl = {
        querySelector: (sel: string) => {
          const match = sel.match(/\[data-seq="(\d+)"\]/);
          if (!match) return null;
          const seq = Number(match[1]);
          if (!state.snap.messages.some((m) => m.seq === seq)) return null;
          return {
            offsetWidth: 1,
            classList: { remove: () => {}, add: () => {} },
            scrollIntoView: () => scrolled.push(seq),
          };
        },
      };
      const fn = new Function(
        "deps",
        `
        const { state, params, currentConv, getJson, renderFeed, nearBottom, document, window, $, posInt, selectTab, filtersActive, clearFilters, updateJump, toast, console, setTimeout } = deps;
        ${src.slice(loadStart, loadEnd)}
        ${src.slice(goStart, goEnd)}
        return { goToPost, loadOlderMessages };
        `,
      );
      const api = fn({
        state,
        params: new URLSearchParams(),
        currentConv: () => "",
        getJson: async (path: string) => {
          requests.push(path);
          opts.onGetJson?.(path);
          const u = new URL(path, "http://127.0.0.1");
          const beforeSeq = Number(u.searchParams.get("beforeSeq"));
          return opts.pages[beforeSeq] ?? { messages: [], hasMore: false };
        },
        renderFeed: () => {},
        nearBottom: () => false,
        document: { documentElement: { scrollHeight: 1000 } },
        window: { scrollY: 0, scrollTo: () => {} },
        $: (id: string) => (id === "feed" ? feedEl : null),
        posInt: (n: unknown) => typeof n === "number" && Number.isInteger(n) && n > 0,
        selectTab: () => {},
        filtersActive: () => false,
        clearFilters: () => {},
        updateJump: () => {},
        toast: (msg: string) => toasts.push(msg),
        console: { warn: () => {} },
        setTimeout: (cb: () => void) => { cb(); return 0; },
      }) as { goToPost: (seq: number) => Promise<void> };
      return { api, state, toasts, scrolled, requests };
    };

    // 1. Pages multiple older batches until #1 is found and scrolls to it.
    const foundCase = harness({
      initialMessages: [{ seq: 201 }, { seq: 300 }],
      hasMore: true,
      pages: {
        201: { messages: [{ seq: 101 }, { seq: 200 }], hasMore: true },
        101: { messages: [{ seq: 1 }, { seq: 100 }], hasMore: false },
      },
    });
    await foundCase.api.goToPost(1);
    expect(foundCase.requests.length).toBe(2);
    expect(foundCase.scrolled).toEqual([1]);
    expect(foundCase.toasts).toEqual([]);

    // 2. Stops immediately without looping if beforeSeq does not advance and toasts.
    const stuckCase = harness({
      initialMessages: [{ seq: 201 }, { seq: 300 }],
      hasMore: true,
      pages: {
        201: { messages: [], hasMore: true },
      },
    });
    await stuckCase.api.goToPost(1);
    expect(stuckCase.requests.length).toBe(1);
    expect(stuckCase.scrolled).toEqual([]);
    expect(stuckCase.toasts).toEqual(["Post #1 isn't available."]);

    // 3. Toasts when seq is missing within the paged range (e.g. deleted / unseen).
    const missingCase = harness({
      initialMessages: [{ seq: 201 }, { seq: 300 }],
      hasMore: true,
      pages: {
        201: { messages: [{ seq: 101 }, { seq: 200 }], hasMore: true },
      },
    });
    await missingCase.api.goToPost(150);
    expect(missingCase.requests.length).toBe(1);
    expect(missingCase.scrolled).toEqual([]);
    expect(missingCase.toasts).toEqual(["Post #150 isn't available."]);
  });

  test("serializes activityKind and wait_since in /api/colony and transitions activity_kind from tool to thinking on session.step.started (Bug #17)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-activity-"));
    const { db, sqlite, deps } = await createTestDeps(dir);
    const { colony } = db.createColonyWithCoordinator({
      title: "Activity Colony",
      objective: "Verify activityKind and wait_since",
      coordinatorSessionId: "sess-coord",
      workspaceDir: dir,
    });
    const worker = db.insertMember({
      colonyId: colony.id,
      name: "worker-1",
      sessionId: "sess-w1",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "test activity transitions",
      channels: ["main"],
    });
    db.setMemberWait(worker.id, "mentions", 42);

    // Emit session.tool.called followed by session.step.started through hooks consumer.
    let doneResolve!: () => void;
    const done = new Promise<void>((resolve) => {
      doneResolve = resolve;
    });
    const ctx = {
      event: {
        subscribe: () =>
          (async function* () {
            yield { type: "session.tool.called", data: { sessionID: worker.session_id, id: "c1", tool: "read" } };
            yield { type: "session.step.started", data: { sessionID: worker.session_id } };
            doneResolve();
          })(),
      },
    } as never;

    const consumer = startEventStreamConsumer(ctx, {
      db,
      debugEvents: false,
      eventDebugLogPath: "",
      logDebug: () => {},
      pendingCalls: new Map(),
      decrementActiveTool: () => {},
      clearActiveTools: () => {},
      cancelQuotaAutoResume: () => {},
      scheduleQuotaAutoResume: () => {},
      isQuotaOrRateLimitError: () => false,
      emitColonyChanged: () => {},
      maybeWakePendingMember: async () => false,
      maybeWakeIdleCoordinator: async () => {},
      resolveWaiterAborted: () => {},
    });

    const handle = await startBoardServer(deps, 0);
    try {
      await done;
      // Allow the event loop to process the yielded step.started event.
      await new Promise((r) => setTimeout(r, 25));
      consumer.abortController.abort();

      const updated = db.getMemberById(worker.id)!;
      expect(updated.activity).toBe("Thinking...");
      expect(updated.activity_kind).toBe("thinking");
      expect(updated.wait_since).toBe(42);

      const res = await fetch(`http://127.0.0.1:${handle.port}/api/colony`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        members: Array<{ name: string; activity: string | null; activityKind: string | null; wait_since: number }>;
      };
      const w = data.members.find((m) => m.name === "worker-1");
      expect(w).toBeDefined();
      expect(w?.activity).toBe("Thinking...");
      expect(w?.activityKind).toBe("thinking");
      expect(w?.wait_since).toBe(42);
    } finally {
      consumer.abortController.abort();
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("turn completion events only emit one member_state change when back-to-back (plan.md Bug #23)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-dedupe-state-"));
    const { db, sqlite } = await createTestDeps(dir);
    const { colony } = db.createColonyWithCoordinator({
      title: "Dedupe State Colony",
      objective: "Verify single member_state event on turn completion",
      coordinatorSessionId: "sess-coord",
      workspaceDir: dir,
    });
    const worker = db.insertMember({
      colonyId: colony.id,
      name: "worker-1",
      sessionId: "sess-w1",
      role: "worker",
      addedBy: "coordinator",
      groupPrefix: null,
      model: undefined,
      workspaceMode: "inherit",
      workspaceDir: dir,
      workspaceBranch: null,
      brief: "work",
      state: "working",
      lastReadSeq: 0,
      channels: ["main"],
    });

    const emitted: Array<{ colonyId: string; reason: string; handle?: string }> = [];
    let wakePendingCalls = 0;
    let wakeCoordCalls = 0;
    let doneResolve!: () => void;
    const done = new Promise<void>((resolve) => {
      doneResolve = resolve;
    });
    const ctx = {
      event: {
        subscribe: () =>
          (async function* () {
            yield { type: "session.execution.succeeded", data: { sessionID: worker.session_id } };
            yield { type: "session.status", data: { sessionID: worker.session_id, status: { type: "idle" } } };
            yield { type: "session.idle", data: { sessionID: worker.session_id } };
            doneResolve();
          })(),
      },
    } as never;

    const consumer = startEventStreamConsumer(ctx, {
      db,
      debugEvents: false,
      eventDebugLogPath: "",
      logDebug: () => {},
      pendingCalls: new Map(),
      decrementActiveTool: () => {},
      clearActiveTools: () => {},
      cancelQuotaAutoResume: () => {},
      scheduleQuotaAutoResume: () => {},
      isQuotaOrRateLimitError: () => false,
      emitColonyChanged: (ev) => {
        emitted.push(ev);
      },
      maybeWakePendingMember: async () => {
        wakePendingCalls += 1;
        return false;
      },
      maybeWakeIdleCoordinator: async () => {
        wakeCoordCalls += 1;
      },
      resolveWaiterAborted: () => {},
    });

    try {
      await done;
      await new Promise((r) => setTimeout(r, 25));
      expect(emitted.filter((e) => e.reason === "member_state")).toHaveLength(1);
      expect(emitted[0]).toEqual({ colonyId: colony.id, reason: "member_state", handle: "worker-1" });
      expect(wakePendingCalls).toBe(3);
      expect(wakeCoordCalls).toBe(3);
    } finally {
      consumer.abortController.abort();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("computes unread over subscribed channels excluding self-authored posts in /api/colony (Bug #18)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-unread-"));
    const { db, sqlite, deps } = await createTestDeps(dir);
    const { colony } = db.createColonyWithCoordinator({
      title: "Unread Colony",
      objective: "Verify accurate unread counts",
      coordinatorSessionId: "sess-coord",
      workspaceDir: dir,
    });
    db.createChannel(colony.id, "backend", "Backend discussion", "coordinator");
    db.createChannel(colony.id, "frontend", "Frontend discussion", "coordinator");

    const worker1 = db.insertMember({
      colonyId: colony.id,
      name: "worker-1",
      sessionId: "sess-w1",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "backend worker",
      channels: ["main", "backend"],
    });
    const worker2 = db.insertMember({
      colonyId: colony.id,
      name: "worker-2",
      sessionId: "sess-w2",
      role: "worker",
      addedBy: "coordinator",
      workspaceMode: "inherit",
      workspaceDir: dir,
      brief: "frontend worker",
      channels: ["main", "frontend"],
    });

    // seq 1: coordinator on main (before worker-1's read cursor)
    const p1 = db.addPost({
      colonyId: colony.id,
      authorName: "coordinator",
      channel: "main",
      mentions: [],
      channelMentions: [],
      isAll: false,
      body: "kickoff",
    });
    db.advanceReadCursor(worker1.id, p1.colony_seq);

    // seq 2: worker-1 self-authored on backend (MUST be excluded for worker-1, counted for worker-2? No, worker-2 is not subscribed to backend!)
    db.addPost({
      colonyId: colony.id,
      authorName: "worker-1",
      channel: "backend",
      mentions: [],
      channelMentions: [],
      isAll: false,
      body: "self update on backend",
    });
    // seq 3: worker-2 on frontend (unsubscribed for worker-1 -> MUST be excluded; self-authored for worker-2 -> excluded)
    db.addPost({
      colonyId: colony.id,
      authorName: "worker-2",
      channel: "frontend",
      mentions: [],
      channelMentions: [],
      isAll: false,
      body: "frontend update",
    });
    // seq 4: coordinator on backend (subscribed for worker-1 -> counted for worker-1; unsubscribed for worker-2 -> excluded)
    db.addPost({
      colonyId: colony.id,
      authorName: "coordinator",
      channel: "backend",
      mentions: [],
      channelMentions: [],
      isAll: false,
      body: "backend note",
    });
    // seq 5: coordinator on main (subscribed for both -> counted for both)
    db.addPost({
      colonyId: colony.id,
      authorName: "coordinator",
      channel: "main",
      mentions: [],
      channelMentions: [],
      isAll: false,
      body: "main update",
    });

    // Direct DB helper check
    expect(db.countUnreadForMember(colony.id, worker1.id, worker1.name, db.getMemberById(worker1.id)!.last_read_seq)).toBe(2); // seq 4 (backend) + seq 5 (main)
    expect(db.countUnreadForMember(colony.id, worker2.id, worker2.name, 0)).toBe(2); // seq 1 (main) + seq 5 (main)

    const handle = await startBoardServer(deps, 0);
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/colony`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        members: Array<{ name: string; unread: number }>;
      };
      expect(data.members.find((m) => m.name === "worker-1")?.unread).toBe(2);
      expect(data.members.find((m) => m.name === "worker-2")?.unread).toBe(2);
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("app.js, hive.js, and styles.css explicitly handle stopped member state (Bug #18)", () => {
    const assetsDir = join(process.cwd(), "assets", "colony_board");
    const appJs = readFileSync(join(assetsDir, "app.js"), "utf8");
    const hiveJs = readFileSync(join(assetsDir, "hive.js"), "utf8");
    const stylesCss = readFileSync(join(assetsDir, "styles.css"), "utf8");
    const hiveCss = readFileSync(join(assetsDir, "hive.css"), "utf8");

    expect(appJs).toMatch(/STATUS_LABEL\s*=\s*\{[^}]*stopped:\s*'Stopped'/);
    expect(appJs).toMatch(/STATUS_TIP\s*=\s*\{[^}]*stopped:\s*'Stopped:/);
    expect(appJs).toContain("status === 'stopped'");

    expect(hiveJs).toContain("m.status==='stopped' ? 'stopped' : 'parked'");
    expect(hiveJs).toContain("st==='stopped'");
    expect(hiveJs).toContain("Stopped</span>");

    expect(stylesCss).toContain(".status-dot.stopped");
    expect(stylesCss).toContain(".graph .status-dot.stopped");
    expect(stylesCss).toContain(".badge.stopped");
    expect(hiveCss).toContain(".o2-mavd.stopped");
  });

  test("POST /api/role-models validates model and variant against live catalog (Bug #21)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-role-models-"));
    const { sqlite, deps } = await createTestDeps(dir);
    const saved: Record<string, string> = {};
    deps.setRoleModelDefault = (role, spec) => {
      saved[role] = spec;
    };
    deps.getRoleModelDefaults = () => ({ ...saved });
    deps.getAvailableModels = async () => ({
      defaultModel: { providerID: "openai", modelID: "gpt-5" },
      models: [
        {
          spec: "openai/gpt-5",
          providerID: "openai",
          id: "gpt-5",
          enabled: true,
          status: "active",
          variants: ["low", "high"],
        },
        {
          spec: "anthropic/claude-sonnet-4",
          providerID: "anthropic",
          id: "claude-sonnet-4",
          enabled: true,
          status: "active",
          variants: [],
        },
      ],
    });
    const handle = await startBoardServer(deps, 0);
    const base = `http://127.0.0.1:${handle.port}`;
    const post = (body: Record<string, unknown>) =>
      fetch(`${base}/api/role-models`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${handle.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

    try {
      // Out-of-catalog model -> 400
      const unknownModel = await post({ role: "worker", spec: "bogus/nonexistent" });
      expect(unknownModel.status).toBe(400);
      expect(((await unknownModel.json()) as { error: string }).error).toContain("bogus/nonexistent");
      expect(saved.worker).toBeUndefined();

      // Valid model, invalid variant -> 400
      const badVariant = await post({ role: "worker", spec: "openai/gpt-5#ultra" });
      expect(badVariant.status).toBe(400);
      expect(((await badVariant.json()) as { error: string }).error).toContain("ultra");
      expect(saved.worker).toBeUndefined();

      // Model that supports no variants, given a variant -> 400
      const noVariants = await post({ role: "worker", spec: "anthropic/claude-sonnet-4#high" });
      expect(noVariants.status).toBe(400);
      expect(((await noVariants.json()) as { error: string }).error).toContain("does not support variants");
      expect(saved.worker).toBeUndefined();

      // Valid in-catalog model with valid variant -> 200
      const valid = await post({ role: "worker", spec: "openai/gpt-5#high" });
      expect(valid.status).toBe(200);
      const validBody = (await valid.json()) as { ok: boolean; roleModels: Record<string, string> };
      expect(validBody.ok).toBe(true);
      expect(validBody.roleModels.worker).toBe("openai/gpt-5#high");
      expect(saved.worker).toBe("openai/gpt-5#high");
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GET /api/colony caches getAvailableModels within modelCacheTtlMs (Bug #21)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-model-cache-"));
    const { db, sqlite, deps } = await createTestDeps(dir);
    db.createColonyWithCoordinator({
      title: "Cache Colony",
      objective: "Verify catalog caching",
      coordinatorSessionId: "sess-cache",
      workspaceDir: dir,
    });
    let listCalls = 0;
    deps.modelCacheTtlMs = 5_000;
    deps.getAvailableModels = async () => {
      listCalls += 1;
      return {
        defaultModel: { providerID: "openai", modelID: "gpt-5" },
        models: [
          {
            spec: "openai/gpt-5",
            providerID: "openai",
            id: "gpt-5",
            enabled: true,
            status: "active",
            variants: ["low", "high"],
          },
        ],
      };
    };
    const handle = await startBoardServer(deps, 0);
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const r1 = await fetch(`${base}/api/colony`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      const r2 = await fetch(`${base}/api/colony`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      const r3 = await fetch(`${base}/api/colony`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(200);
      expect(listCalls).toBe(1);
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preload fetch shim attaches bearer token for URL, string, and Request-like inputs (Bug #24)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-preload-fetch-"));
    const { sqlite, deps } = await createTestDeps(dir);
    const handle = await startBoardServer(deps, 0);
    try {
      const origin = `http://127.0.0.1:${handle.port}`;
      const source = await (await fetch(`${origin}/preload.js`)).text();
      const recorded: Array<{ input: unknown; init: { headers?: Headers } }> = [];
      const window: Record<string, unknown> = {
        parent: null,
        opener: null,
        location: { search: `?token=${handle.token}`, origin },
        addEventListener: () => {},
        fetch: async (input: unknown, init: { headers?: Headers } = {}) => {
          recorded.push({ input, init });
          return { ok: true };
        },
      };
      window.parent = window;
      const document = {
        documentElement: {
          dataset: {} as Record<string, string>,
          style: { colorScheme: "", setProperty: () => {} },
        },
      };
      runInNewContext(source, { window, document, URL, URLSearchParams, Headers });
      const shimmedFetch = window.fetch as (input: unknown, init?: Record<string, unknown>) => Promise<unknown>;

      // URL instance pointing at /api/colony
      await shimmedFetch(new URL(`${origin}/api/colony`));
      expect(recorded[0].init.headers?.get("Authorization")).toBe(`Bearer ${handle.token}`);

      // Relative string URL
      await shimmedFetch("/api/colony");
      expect(recorded[1].init.headers?.get("Authorization")).toBe(`Bearer ${handle.token}`);

      // Absolute string URL
      await shimmedFetch(`${origin}/api/colony`, { method: "POST" });
      expect(recorded[2].init.headers?.get("Authorization")).toBe(`Bearer ${handle.token}`);
      expect(recorded[2].init.headers?.get("Content-Type")).toBe("application/json");

      // Request-like object with existing headers
      await shimmedFetch({
        url: `${origin}/api/colony`,
        headers: new Headers({ "X-Custom": "yes" }),
      });
      expect(recorded[3].init.headers?.get("Authorization")).toBe(`Bearer ${handle.token}`);
      expect(recorded[3].init.headers?.get("X-Custom")).toBe("yes");

      // Non-API URL instance must NOT receive the bearer token
      await shimmedFetch(new URL("https://example.com/other"));
      expect(recorded[4].init.headers).toBeUndefined();
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("static asset serving serves valid assets and rejects traversal/sibling-prefix paths (Bug #24)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-board-static-boundary-"));
    const { sqlite, deps } = await createTestDeps(dir);
    const handle = await startBoardServer(deps, 0);
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      // Valid asset under ASSETS_DIR
      const valid = await fetch(`${base}/app.js`);
      expect(valid.status).toBe(200);
      expect(valid.headers.get("content-type")).toContain("application/javascript");

      // Traversal and sibling-prefix attempts must be rejected (404)
      for (const badPath of [
        "/../colony_board_secret/app.js",
        "/%2e%2e/colony_board_secret/app.js",
        "/../package.json",
        "/../../src/board/server.ts",
      ]) {
        const res = await fetch(`${base}${badPath}`);
        expect(res.status).toBe(404);
      }

      // Source invariant: containment check enforces trailing path separator
      const serverSrc = readFileSync(new URL("../src/board/server.ts", import.meta.url), "utf8");
      expect(serverSrc).toContain("filePath.startsWith(ASSETS_DIR + sep)");
    } finally {
      await handle.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
