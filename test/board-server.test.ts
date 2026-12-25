import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { startBoardServer, type BoardServerDeps } from "../src/board/server.js";
import { createRpcHandlers, type RpcHandlerDeps } from "../src/bridge/rpc-handlers.js";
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
});
