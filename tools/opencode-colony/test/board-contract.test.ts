import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { startBoardServer, TOKEN_COOKIE } from "../src/board-server.js";
import { RAW_TAIL_BYTES, VIEW_MAX_BYTES } from "../src/board-snapshot.js";
import { openSqliteDatabase, ColonyBoardDB } from "../src/db.js";

/**
 * Contract test for `/api/colony`.
 *
 * The pane's front-end (`assets/colony_board/app.js`, `hive.js`) reads a
 * `view` object, a `raw` object with three strings, `urlHosts`, and `frames`
 * from `/api/colony`. Regressing any of them breaks a tab without failing
 * typecheck.
 */

async function makeBoard() {
  const dir = mkdtempSync(join(tmpdir(), "colony-contract-"));
  const sqlite = await openSqliteDatabase(join(dir, "board.db"));
  const db = new ColonyBoardDB(sqlite, dir);

  const { colony } = db.createColonyWithCoordinator({
    title: "Contract",
    objective: "Pin the pane contract",
    coordinatorSessionId: "sess-contract-coord",
    workspaceDir: dir,
  });
  db.insertMember({
    colonyId: colony.id,
    name: "w1",
    sessionId: "sess-contract-w1",
    role: "worker",
    addedBy: "coordinator",
    workspaceMode: "inherit",
    workspaceDir: dir,
    brief: "work",
    channels: ["main"],
  });
  db.addPost({
    colonyId: colony.id,
    channel: "main",
    authorName: "coordinator",
    mentions: ["w1"],
    channelMentions: [],
    isAll: false,
    body: "hello contract",
  });

  const handle = await startBoardServer(
    {
      db,
      getAvailableModels: async () => ({ models: [] }),
      switchMemberModel: async () => ({ ok: true }),
      setRoleModelDefault: () => {},
      getRoleModelDefaults: () => ({}),
    },
    0,
  );

  const colonyDir = db.getColonyDir(colony.id);
  const get = async (query = ""): Promise<any> => {
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/colony${query}`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    expect(res.status).toBe(200);
    return res.json();
  };
  const close = async () => {
    await handle.close();
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, colonyDir, db, colony, handle, get, close };
}

describe("board snapshot contract", () => {
  test("emits the view/raw/urlHosts/frames shape the vendored pane reads", async () => {
    const board = await makeBoard();
    try {
      const snap = await board.get();

      // raw is an object of three strings, not the board text itself.
      expect(typeof snap.raw).toBe("object");
      expect(typeof snap.raw.board).toBe("string");
      expect(snap.raw.board).toContain("hello contract");
      expect(snap.messages).toHaveLength(1);
      expect(snap.messages[0].ts).toBeGreaterThan(0);
      expect(new Date(snap.messages[0].ts).toISOString()).toBe(snap.messages[0].time);
      expect(typeof snap.raw.members).toBe("string");
      const roster = JSON.parse(snap.raw.members);
      expect(roster.members.coordinator).toBeDefined();
      expect(snap.raw.view).toBe("");

      // view is the sidecar's view object even when the narrator wrote nothing.
      expect(snap.view.source).toBe("colony");
      expect(snap.view.dir).toBe(board.colonyDir);
      expect(snap.view.exists).toBe(false);
      expect(snap.view.json).toBeNull();
      expect(snap.view.jsonMtime).toBe(0);
      expect(snap.view.jsonError).toBe("");
      expect(snap.view.html).toBeNull();
      expect(snap.view.htmlKey).toBe("");
      expect(snap.view.htmlError).toBe("");

      // The pane gates url actions on this list.
      expect(Array.isArray(snap.urlHosts)).toBe(true);
      expect(snap.urlHosts).toContain("docs.google.com");

      // Progress reel is always an array (empty: this plugin stores no frames).
      expect(Array.isArray(snap.frames)).toBe(true);
      expect(snap.frames).toHaveLength(0);
    } finally {
      await board.close();
    }
  });

  test("surfaces view.json and view.html when they exist", async () => {
    const board = await makeBoard();
    try {
      const view = { headline: "Two workers", workstreams: [{ title: "parser", owners: ["w1"], state: "active" }] };
      writeFileSync(join(board.colonyDir, "view.json"), JSON.stringify(view), "utf8");
      writeFileSync(join(board.colonyDir, "view.html"), "<p>narrator</p>", "utf8");

      const snap = await board.get();
      expect(snap.view.exists).toBe(true);
      expect(snap.view.json).toEqual(view);
      expect(snap.view.jsonError).toBe("");
      expect(snap.view.jsonMtime).toBeGreaterThan(0);
      expect(snap.view.html).toBe("<p>narrator</p>");
      expect(snap.view.htmlError).toBe("");
      expect(snap.view.htmlKey).toContain(board.colonyDir);
      expect(snap.raw.view).toContain("Two workers");
    } finally {
      await board.close();
    }
  });

  test("reports invalid, oversized, and empty narrator files without throwing", async () => {
    const board = await makeBoard();
    try {
      writeFileSync(join(board.colonyDir, "view.json"), "{bad json", "utf8");
      let snap = await board.get();
      expect(snap.view.exists).toBe(true);
      expect(snap.view.json).toBeNull();
      expect(snap.view.jsonError).toBe("invalid");
      expect(snap.raw.view).toBe("{bad json");

      writeFileSync(join(board.colonyDir, "view.json"), "x".repeat(VIEW_MAX_BYTES + 1), "utf8");
      snap = await board.get();
      expect(snap.view.json).toBeNull();
      expect(snap.view.jsonError).toBe("too_large");
      expect(snap.raw.view).toBe("");

      writeFileSync(join(board.colonyDir, "view.html"), "   \n", "utf8");
      snap = await board.get();
      expect(snap.view.html).toBeNull();
      expect(snap.view.htmlError).toBe("empty");
    } finally {
      await board.close();
    }
  });

  test("etag polling sees the view files change", async () => {
    const board = await makeBoard();
    try {
      const first = await board.get();
      const unchanged = await board.get(`?etag=${first.etag}`);
      expect(unchanged.unchanged).toBe(true);

      writeFileSync(join(board.colonyDir, "view.json"), JSON.stringify({ headline: "changed" }), "utf8");
      const next = await board.get(`?etag=${first.etag}`);
      expect(next.unchanged).toBeUndefined();
      expect(next.etag).not.toBe(first.etag);
      expect(next.view.json.headline).toBe("changed");
    } finally {
      await board.close();
    }
  });

  test("raw board output is byte-bounded and aligned to the next newline", async () => {
    const board = await makeBoard();
    try {
      const boardPath = join(board.colonyDir, "board.jsonl");
      const hugeFirstLine = `${"x".repeat(RAW_TAIL_BYTES * 4)}\n`;
      const tail = `${JSON.stringify({ seq: 2, text: "tail-marker" })}\n`;
      writeFileSync(boardPath, hugeFirstLine + tail, "utf8");

      const snap = await board.get();
      expect(Buffer.byteLength(snap.raw.board, "utf8")).toBeLessThanOrEqual(RAW_TAIL_BYTES);
      expect(snap.raw.board).toContain("tail-marker");
      expect(snap.raw.board.startsWith("{")).toBe(true);

      rmSync(boardPath);
      const missing = await board.get();
      expect(missing.raw.board).toBe("");
    } finally {
      await board.close();
    }
  });

  test("raw board preserves an oversized final JSONL line instead of returning empty string", async () => {
    const board = await makeBoard();
    try {
      const boardPath = join(board.colonyDir, "board.jsonl");
      const firstLine = `${JSON.stringify({ seq: 1, text: "earlier" })}\n`;
      const oversizedFinal = `${JSON.stringify({ seq: 2, body: "z".repeat(RAW_TAIL_BYTES) + "-final-marker" })}\n`;
      writeFileSync(boardPath, firstLine + oversizedFinal, "utf8");

      const snap = await board.get();
      expect(snap.raw.board.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(snap.raw.board, "utf8")).toBeLessThanOrEqual(RAW_TAIL_BYTES);
      expect(snap.raw.board).toContain("-final-marker");
    } finally {
      await board.close();
    }
  });

  test("does not serve the reference sidecar from the pane asset directory", async () => {
    const board = await makeBoard();
    try {
      const base = `http://127.0.0.1:${board.handle.port}`;
      // Non-pane sidecar files must not exist in assets/ or be reachable over
      // the board port.
      for (const path of ["/main.mjs", "/channels.mjs", "/sidecar.json"]) {
        const res = await fetch(`${base}${path}`);
        expect(res.status).toBe(404);
      }
      const pane = await fetch(`${base}/app.js`);
      expect(pane.status).toBe(200);
    } finally {
      await board.close();
    }
  });

  test("returns SQLite plan tasks with exact count, labels, status, and assignee", async () => {
    const board = await makeBoard();
    try {
      const created = board.db.createPlan(board.colony.id, ["Build parser", "Write tests", "Verify output"]);
      expect(created).toHaveLength(3);

      const snap = await board.get();
      expect(Array.isArray(snap.tasks)).toBe(true);
      expect(snap.tasks).toHaveLength(3);
      expect(snap.tasks).toEqual(
        created.map((t) => ({
          id: t.id,
          seq: t.seq,
          label: t.label,
          status: t.status,
          assignee: t.assignee_name,
        })),
      );
    } finally {
      await board.close();
    }
  });

  test("returns member model/variant and renders model#variant in hive.js Members view", async () => {
    const board = await makeBoard();
    try {
      board.db.insertMember({
        colonyId: board.colony.id,
        name: "w-var",
        sessionId: "sess-contract-w-var",
        role: "worker",
        addedBy: "coordinator",
        model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" },
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "variant work",
        channels: ["main"],
      });
      board.db.insertMember({
        colonyId: board.colony.id,
        name: "w-drop",
        sessionId: "sess-contract-w-drop",
        role: "worker",
        addedBy: "coordinator",
        model: { providerID: "anthropic", id: "claude-sonnet-4-5-dropdown", variant: "max" },
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "dropdown work",
        channels: ["main"],
      });
      board.db.insertMember({
        colonyId: board.colony.id,
        name: "w-suffix",
        sessionId: "sess-contract-w-suffix",
        role: "worker",
        addedBy: "coordinator",
        model: { providerID: "openai", id: "gpt-5-high" },
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "suffix work",
        channels: ["main"],
      });

      const snap = await board.get();
      const byName = new Map<string, any>(snap.members.map((m: any) => [m.name, m]));
      expect(byName.get("w-var")?.model).toBe("opencode-go/deepseek-v4.1-flash");
      expect(byName.get("w-var")?.variant).toBe("high");
      expect(byName.get("w-drop")?.model).toBe("anthropic/claude-sonnet-4-5-dropdown");
      expect(byName.get("w-drop")?.variant).toBe("max");
      expect(byName.get("w-suffix")?.model).toBe("openai/gpt-5-high");
      expect(byName.get("w-suffix")?.variant).toBeNull();

      // Load hive.js in a minimal DOM sandbox and render the Members tab ('cards').
      const makeEl = () => {
        const el: any = {
          innerHTML: "",
          className: "",
          isConnected: true,
          parentNode: null,
          dataset: {},
          style: {},
          appendChild(child: any) {
            child.parentNode = el;
            return child;
          },
          closest() {
            return null;
          },
          querySelector() {
            return null;
          },
          querySelectorAll() {
            return [];
          },
          addEventListener() {},
          setAttribute() {},
          getAttribute() {
            return null;
          },
          classList: {
            add() {},
            remove() {},
            toggle() {},
            contains() {
              return false;
            },
          },
        };
        return el;
      };

      const windowMock: any = {
        addEventListener() {},
        removeEventListener() {},
        devicePixelRatio: 1,
        matchMedia: () => ({ matches: false, addEventListener() {} }),
      };
      const documentMock: any = {
        createElement: () => makeEl(),
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        documentElement: makeEl(),
        body: makeEl(),
      };
      const ctx = vm.createContext({
        window: windowMock,
        document: documentMock,
        location: { search: "", href: "http://127.0.0.1/" },
        ResizeObserver: class {
          observe() {}
          disconnect() {}
        },
        navigator: { userAgent: "bun" },
        requestAnimationFrame: () => 0,
        cancelAnimationFrame: () => {},
        setTimeout: () => 0,
        clearTimeout: () => {},
        URL,
        URLSearchParams,
        console,
      });
      const testDir = dirname(fileURLToPath(import.meta.url));
      const hiveSource = readFileSync(join(testDir, "..", "assets", "colony_board", "hive.js"), "utf8");
      vm.runInContext(hiveSource, ctx, { filename: "hive.js" });

      const container = makeEl();
      let capturedRoot: any = null;
      container.appendChild = (child: any) => {
        child.parentNode = container;
        capturedRoot = child;
        return child;
      };
      windowMock.ColonyHive.update(snap, container, { view: "cards" });

      const html = String(capturedRoot?.innerHTML ?? "");
      // Preserves #variant and strips only -dropdown, not -high.
      expect(html).toContain("opencode-go/deepseek-v4.1-flash#high");
      expect(html).toContain("anthropic/claude-sonnet-4-5#max");
      expect(html).toContain("openai/gpt-5-high");
      // Search haystack includes variant.
      expect(html).toMatch(/data-mhay="[^"]*w-var[^"]*high[^"]*"/);
      expect(html).toMatch(/data-mhay="[^"]*w-drop[^"]*max[^"]*"/);
    } finally {
      await board.close();
    }
  });
});

describe("board token exchange", () => {
  async function openBoard() {
    const board = await makeBoard();
    return { board, base: `http://127.0.0.1:${board.handle.port}` };
  }

  test("a top-level bootstrap URL swaps ?token= for an HttpOnly cookie and redirects to a clean URL", async () => {
    const { board, base } = await openBoard();
    try {
      const res = await fetch(`${base}/?token=${board.handle.token}`, { redirect: "manual" });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/");
      expect(res.headers.get("location")).not.toContain(board.handle.token);

      const cookie = res.headers.get("set-cookie") ?? "";
      expect(cookie).toContain(`${TOKEN_COOKIE}=${board.handle.token}`);
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Strict");
      expect(cookie).toContain("Path=/");
    } finally {
      await board.close();
    }
  });

  test("the cookie authorizes GET and POST without a bearer header", async () => {
    const { board, base } = await openBoard();
    try {
      const cookie = `${TOKEN_COOKIE}=${board.handle.token}`;

      const get = await fetch(`${base}/api/colony`, { headers: { Cookie: cookie } });
      expect(get.status).toBe(200);

      // Auth passes; the missing Content-Type is what rejects this POST (415),
      // not auth (401).
      const post = await fetch(`${base}/api/member/model`, { method: "POST", headers: { Cookie: cookie } });
      expect(post.status).toBe(415);

      const anonymous = await fetch(`${base}/api/colony`);
      expect(anonymous.status).toBe(401);
    } finally {
      await board.close();
    }
  });

  test("a bad bootstrap token is rejected without setting a cookie", async () => {
    const { board, base } = await openBoard();
    try {
      const res = await fetch(`${base}/?token=wrong`, { redirect: "manual" });
      expect(res.status).toBe(401);
      expect(res.headers.get("set-cookie")).toBeNull();
    } finally {
      await board.close();
    }
  });

  test("an iframe load keeps ?token= so the desktop pane's preload fallback still works", async () => {
    const { board, base } = await openBoard();
    try {
      const res = await fetch(`${base}/?token=${board.handle.token}`, {
        redirect: "manual",
        headers: { "Sec-Fetch-Dest": "iframe" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(await res.text()).toContain("preload.js");
    } finally {
      await board.close();
    }
  });
});
