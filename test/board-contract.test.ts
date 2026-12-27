import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { startBoardServer, synthesizeColonyPlan, TOKEN_COOKIE } from "../src/board/server.js";
import { shortenDisplayPaths } from "../src/board/plan-synthesis.js";
import {
  extractScreenshotFrames,
  MAX_FRAMES,
  RAW_TAIL_BYTES,
  VIEW_MAX_BYTES,
} from "../src/board/snapshot.js";
import { openSqliteDatabase, ColonyBoardDB } from "../src/storage/db.js";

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
  test("board role helpers keep verifiers as members and classify observers", () => {
    const appPath = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "colony_board", "app.js");
    const appSource = readFileSync(appPath, "utf8");
    const start = appSource.indexOf("  const ROLE_WORKER_RE =");
    const end = appSource.indexOf("  const WATCHDOG_MS =", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    const helpers = vm.runInNewContext(
      `${appSource.slice(start, end)}\n({ roleOf, isRoleWorker });`,
      { members: () => [] },
      { filename: "app.js role helpers" },
    ) as {
      roleOf: (member: { name?: string; role?: string }) => string;
      isRoleWorker: (member: string | { name?: string; role?: string }, roster?: any[]) => boolean;
    };

    expect(helpers.roleOf({ name: "verifier", role: "verifier" })).toBe("verifier");
    expect(helpers.isRoleWorker({ name: "verifier", role: "verifier" })).toBe(false);
    expect(helpers.isRoleWorker({ name: "monitor", role: "monitor" })).toBe(true);
    expect(helpers.isRoleWorker({ name: "narrator", role: "narrator" })).toBe(true);
    expect(helpers.isRoleWorker("monitor-1")).toBe(true);
    expect(helpers.isRoleWorker("narrator-1")).toBe(true);
  });

  test("messages expose channel_mentions + resolved via_channel in both endpoints; members expose snake_case aliases", async () => {
    const board = await makeBoard();
    try {
      board.db.createChannel(board.colony.id, "ops", "Ops topic", "coordinator");
      board.db.createChannel(board.colony.id, "dev", "Dev topic", "coordinator");
      board.db.insertMember({
        colonyId: board.colony.id,
        name: "w2",
        sessionId: "sess-contract-w2",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "ops and dev",
        channels: ["main", "ops", "dev"],
      });
      board.db.insertMember({
        colonyId: board.colony.id,
        name: "w3",
        sessionId: "sess-contract-w3",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "ops only",
        channels: ["main", "ops"],
      });
      const coordinator = board.db.getMemberByName(board.colony.id, "coordinator")!;
      board.db.subscribeMemberToChannel(board.colony.id, "ops", coordinator.id);
      board.db.subscribeMemberToChannel(board.colony.id, "dev", coordinator.id);

      const post = board.db.addPost({
        colonyId: board.colony.id,
        channel: "main",
        authorName: "coordinator",
        mentions: [],
        channelMentions: ["ops", "dev"],
        isAll: false,
        body: "@#ops @#dev heads up",
      });

      const assertMessageShape = (m: any) => {
        expect(m).toBeDefined();
        expect(m.channelMentions).toEqual(["ops", "dev"]);
        expect(m.channel_mentions).toEqual(["ops", "dev"]);
        // via_channel: subscribed member names (deduped across channels,
        // author excluded), never channel names.
        expect([...m.via_channel].sort()).toEqual(["w2", "w3"]);
        expect(m.via_channel).not.toContain("coordinator");
        expect(m.via_channel).not.toContain("ops");
        expect(m.via_channel).not.toContain("dev");
        expect(m.via_channel).not.toContain("w1");
      };

      const snap = await board.get();
      assertMessageShape(snap.messages.find((m: any) => m.seq === post.colony_seq));

      // Plain messages keep empty (not missing) channel fields.
      const plain = snap.messages.find((m: any) => m.seq === 1);
      expect(plain.channelMentions).toEqual([]);
      expect(plain.channel_mentions).toEqual([]);
      expect(plain.via_channel).toEqual([]);

      // Member snake_case aliases alongside camelCase (app.js: last_read_seq,
      // hive.js: workspace / workspace_mode).
      const w1 = snap.members.find((m: any) => m.name === "w1");
      expect(w1).toBeDefined();
      expect(w1.last_read_seq).toBe(w1.lastReadSeq);
      expect(w1.workspace).toBe(w1.workspaceDir);
      expect(w1.workspace).toBe(board.dir);
      expect(w1.workspace_mode).toBe(w1.workspaceMode);
      expect(w1.workspace_mode).toBe("inherit");

      const res = await fetch(
        `http://127.0.0.1:${board.handle.port}/api/colony/messages?beforeSeq=${snap.head + 1}&limit=100`,
        { headers: { Authorization: `Bearer ${board.handle.token}` } },
      );
      expect(res.status).toBe(200);
      const page = (await res.json()) as any;
      assertMessageShape(page.messages.find((m: any) => m.seq === post.colony_seq));
    } finally {
      await board.close();
    }
  });

  test("hive.js classifies custom-named monitor/narrator as observers and verifier as team member", async () => {
    const board = await makeBoard();
    try {
      // Custom names deliberately do NOT match /^(narrator|monitor)(-\d+)?$/,
      // so only the `role` check can classify them as observers (Bug #32).
      board.db.insertMember({
        colonyId: board.colony.id,
        name: "watcher",
        sessionId: "sess-contract-watcher",
        role: "monitor",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "observe colony",
        channels: ["main"],
      });
      board.db.insertMember({
        colonyId: board.colony.id,
        name: "scribe",
        sessionId: "sess-contract-scribe",
        role: "narrator",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "draw overview",
        channels: ["main"],
      });
      board.db.insertMember({
        colonyId: board.colony.id,
        name: "checker",
        sessionId: "sess-contract-checker",
        role: "verifier",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "independent verification",
        channels: ["main"],
      });

      const snap = await board.get();

      const testDir = dirname(fileURLToPath(import.meta.url));
      const hiveSource = readFileSync(join(testDir, "..", "assets", "colony_board", "hive.js"), "utf8");
      // isRole and both sibling filters must classify by `role`.
      expect(hiveSource).toContain("m.role==='monitor'");
      expect(hiveSource).toContain("m.role==='narrator'");
      expect(hiveSource).toContain("snap.members.filter(m=>!isRole(m.name))");
      expect(hiveSource).toContain("snap.members.filter(m=>isRole(m.name))");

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
      // Verifier (even custom-named) is a team member; observers are not.
      expect(html).toContain("@checker");
      expect(html).not.toContain("watcher");
      expect(html).not.toContain("scribe");
    } finally {
      await board.close();
    }
  });

  test("pixel bees share sprite sheets, adapt their marks to the theme and keep feed avatars still", () => {
    const hive = readFileSync(new URL("../assets/colony_board/hive.js", import.meta.url), "utf8");
    const states = ["working", "waiting_on", "needs_you", "parked", "stopped", "landed"];
    const boxes = states.map((state) => ({
      dataset: { bee: "worker-a", state },
      style: { setProperty() {} },
      firstElementChild: { src: "" },
    }));
    const root = { dataset: { theme: "light" } };
    let repaint!: () => void;
    class ThemeObserver {
      constructor(callback: () => void) { repaint = callback; }
      observe() {}
    }
    // Record the actual pixels for each sheet without requiring a canvas dependency.
    const sheets: Array<{ width: number; height: number; pixels: string[] }> = [];
    function makeCanvas() {
      let left = 0, top = 0;
      const pixels: string[] = [];
      const canvas = {
        width: 0, height: 0,
        getContext: () => ({
          fillStyle: "",
          setTransform(_a: number, _b: number, _c: number, _d: number, x: number, y: number) {
            left = x;
            top = y;
          },
          fillRect(x: number, y: number) {
            if (x < 0 || x >= 22 || y < 0 || y >= 18) throw new Error("Pixel outside its bee frame");
            pixels[(top + y) * canvas.width + left + x] = this.fillStyle;
          },
        }),
        toDataURL() {
          return String(sheets.push({ width: canvas.width, height: canvas.height, pixels }) - 1);
        },
      };
      return canvas;
    }
    const host: any = { addEventListener() {}, MutationObserver: ThemeObserver };
    vm.runInNewContext(hive, {
      window: host,
      document: { documentElement: root, createElement: makeCanvas, querySelectorAll: () => boxes },
      MutationObserver: ThemeObserver,
      ResizeObserver: class {},
    });
    repaint();
    const rendered = () => boxes.map((box) => sheets[Number(box.firstElementChild.src)]);
    const light = rendered();
    expect(light.map(({ width, height }) => [width, height])).toEqual([
      [88, 36], [176, 36], [88, 36], [44, 18], [22, 18], [22, 18],
    ]);
    expect(sheets[Number(host.ColonyHive.beeSrc("worker-a"))]).toBe(light[5]);
    host.ColonyHive.leadName = "lead";
    expect(host.ColonyHive.beeSrc("lead")).toBe(host.ColonyHive.beeSrc("coordinator"));
    expect(host.ColonyHive.beeSrc("lead")).not.toBe(host.ColonyHive.beeSrc("worker-a"));
    root.dataset.theme = "dark";
    repaint();
    const dark = rendered();
    expect(dark[0]).toBe(light[0]);
    expect(dark[5]).toBe(light[5]);
    for (const i of [1, 2, 3, 4]) expect(dark[i].pixels).not.toEqual(light[i].pixels);
  });

  test("progress reel frames use authenticated fetch blobs and keep tokens out of frame URLs", async () => {
    const hive = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "colony_board", "hive.js"), "utf8");
    expect(hive).toContain("window.fetch(url)");
    expect(hive).toContain("URL.createObjectURL(blob)");
    expect(hive).toContain("data-frame-src=");
    expect(hive).not.toContain("&token=");
    expect(hive).not.toContain("get('token')");

    const board = await makeBoard();
    try {
      mkdirSync(join(board.dir, "shots"), { recursive: true });
      writeFileSync(join(board.dir, "shots", "frame.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const url = `http://127.0.0.1:${board.handle.port}/api/frame?conversationId=sess-contract-coord&colonyId=${encodeURIComponent(board.colony.id)}&path=${encodeURIComponent("/shots/frame.png")}&seq=1`;
      const queryOnly = await fetch(`${url}&token=${encodeURIComponent(board.handle.token)}`);
      expect(queryOnly.status).toBe(401);
      const authenticated = await fetch(url, { headers: { Authorization: `Bearer ${board.handle.token}` } });
      expect(authenticated.status).toBe(200);
      expect(authenticated.headers.get("content-type")).toBe("image/png");
    } finally {
      await board.close();
    }
  });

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

  test("serves narrator frames with a strict per-frame CSP and single-use ids", async () => {
    const board = await makeBoard();
    try {
      const base = `http://127.0.0.1:${board.handle.port}`;
      const unauthenticated = await fetch(`${base}/api/narrator-frame`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ html: "<p>narrator</p>" }),
      });
      expect(unauthenticated.status).toBe(401);

      const auth = { Authorization: `Bearer ${board.handle.token}` };
      const unsupported = await fetch(`${base}/api/narrator-frame`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "text/plain" },
        body: JSON.stringify({ html: "<p>narrator</p>" }),
      });
      expect(unsupported.status).toBe(415);

      const oversized = await fetch(`${base}/api/narrator-frame`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ html: "x".repeat(256 * 1024) }),
      });
      expect(oversized.status).toBe(413);

      const created = await fetch(`${base}/api/narrator-frame`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ html: "<script>ready()</script>" }),
      });
      expect(created.status).toBe(200);
      const result = await created.json() as { ok: boolean; id: string };
      expect(result.ok).toBe(true);
      expect(result.id).toMatch(/^[a-f0-9]{32}$/);

      const frame = await fetch(`${base}/api/narrator-frame/${result.id}`);
      expect(frame.status).toBe(200);
      expect(await frame.text()).toBe("<script>ready()</script>");
      const csp = frame.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'unsafe-inline'");
      expect(csp).not.toContain("script-src 'self'");
      expect(frame.headers.get("cache-control")).toBe("no-store");
      expect(frame.headers.get("referrer-policy")).toBe("no-referrer");
      expect(frame.headers.get("x-content-type-options")).toBe("nosniff");

      const repeated = await fetch(`${base}/api/narrator-frame/${result.id}`);
      expect(repeated.status).toBe(404);

      const root = await fetch(`${base}/`);
      expect(root.status).toBe(200);
      expect(root.headers.get("content-security-policy")).toContain("script-src 'self'");

      const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "colony_board", "app.js"), "utf8");
      expect(app).toContain("f.src = '/api/narrator-frame/'");
      expect(app).not.toContain("f.srcdoc =");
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

  test("/api/colony includes member brief and assignedTasks, synthesizes plan when absent, and prefers explicit plan.json", async () => {
    const board = await makeBoard();
    try {
      const tasks = board.db.createPlan(board.colony.id, ["Implement parser", "Add contract tests"]);
      const w1 = board.db.listMembers(board.colony.id, true).find((m) => m.name === "w1")!;
      board.db.assignTasks(board.colony.id, w1.id, w1.name, [tasks[0].id]);

      // Without plan.json on disk, /api/colony returns a synthesized plan plus member brief & assignedTasks
      const snap = await board.get();
      const w1Snap = snap.members.find((m: any) => m.name === "w1");
      expect(w1Snap).toBeDefined();
      expect(w1Snap.brief).toBe("work");
      expect(w1Snap.assignedTasks).toEqual(["Implement parser"]);

      expect(snap.plan).toBeDefined();
      expect(snap.plan.goal).toEqual({
        title: "Contract",
        line: "Pin the pane contract",
      });
      expect(snap.plan.threads.map((t: any) => t.id)).toContain(`task-thread-${tasks[0].id}`);
      expect(snap.plan.threads.map((t: any) => t.id)).toContain(`task-thread-${tasks[1].id}`);
      expect(snap.plan.tasks.w1).toBe("Implement parser");

      // Writing an explicit plan.json overrides the synthesized plan
      const customPlan = {
        goal: { title: "Explicit Disk Plan", line: "Custom narrator goal line" },
        threads: [{ id: "custom-1", title: "Custom Thread", goal: "From disk", outcome: "Ready", tasks: ["w1"] }],
        tasks: { w1: "Custom disk task" },
      };
      writeFileSync(join(board.colonyDir, "plan.json"), JSON.stringify(customPlan), "utf8");

      const snapWithDiskPlan = await board.get();
      expect(snapWithDiskPlan.plan).toEqual(customPlan);
    } finally {
      await board.close();
    }
  });

  test("hive.js and app.js expose member filter syncing, filter chip, and full-size hexagon thresholds", () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const hiveSource = readFileSync(join(testDir, "..", "assets", "colony_board", "hive.js"), "utf8");
    const appSource = readFileSync(join(testDir, "..", "assets", "colony_board", "app.js"), "utf8");

    expect(hiveSource).toContain("setFilterMember(");
    expect(hiveSource).toContain("hooks.filterMember");
    expect(hiveSource).toContain("R >= (cells.length <= 4 ? 64 : 76)");
    expect(hiveSource).toContain("R >= (cells.length <= 4 ? 68 : 92)");

    expect(appSource).toContain("filterMember:");
    expect(appSource).toContain("setFilterMember");
    expect(appSource).toContain("o2-mfilter-chip");
  });
});

describe("synthesizeColonyPlan", () => {
  test("uses colony.objective as goal.line when distinct from title, and falls back when identical", () => {
    const distinct = synthesizeColonyPlan({
      colony: { title: "Auth Migration", objective: "Move session cookies to HttpOnly tokens", status: "running" },
      members: [],
      dbTasks: [],
      posts: [],
    });
    expect(distinct.goal).toEqual({
      title: "Auth Migration",
      line: "Move session cookies to HttpOnly tokens",
    });

    const same = synthesizeColonyPlan({
      colony: { title: "Auth Migration", objective: "auth migration", status: "running" },
      members: [],
      dbTasks: [{ id: 1, label: "Swap cookie flags", status: "open", assignee_member_id: null, assignee_name: null }],
      posts: [],
    });
    expect(same.goal.title).toBe("Auth Migration");
    expect(same.goal.line).toContain("1 task");
    expect(same.goal.line).toContain("Swap cookie flags");
  });

  test("builds task threads + Verification thread for unassigned verifier with outcomes from [done] and PASS posts", () => {
    const plan = synthesizeColonyPlan({
      colony: { title: "Release Prep", objective: "Ship v2 safely", status: "running" },
      members: [
        { id: "m-coord", name: "coordinator", role: "coordinator", state: "working", brief: "Lead" },
        { id: "m-w1", name: "w1", role: "worker", state: "waiting", brief: "You are responsible for updating parser logic." },
        { id: "m-w2", name: "w2", role: "worker", state: "working", brief: "Assignment: Write regression suite for CLI." },
        { id: "m-ver", name: "verifier", role: "verifier", state: "waiting", brief: "Verify release artifacts and tests." },
      ],
      dbTasks: [
        { id: 10, label: "Update parser logic", status: "done", assignee_member_id: "m-w1", assignee_name: "w1" },
        { id: 11, label: "Write regression suite", status: "assigned", assignee_member_id: "m-w2", assignee_name: "w2" },
      ],
      posts: [
        { colony_seq: 1, author_name: "w1", body: "@coordinator [done] Updated parser and fixed edge cases." },
        { colony_seq: 2, author_name: "verifier", body: "@coordinator PASS — all 42 tests green." },
      ],
    });

    expect(plan.threads.map((t) => t.id)).toEqual([
      "task-thread-10",
      "task-thread-11",
      "thread-verification",
    ]);

    const t10 = plan.threads.find((t) => t.id === "task-thread-10")!;
    expect(t10.title).toBe("Update parser logic");
    expect(t10.outcome).toContain("Updated parser and fixed edge cases");
    expect(t10.tasks).toEqual(["task-10"]);

    const t11 = plan.threads.find((t) => t.id === "task-thread-11")!;
    expect(t11.outcome).toBe("");

    const verThread = plan.threads.find((t) => t.id === "thread-verification")!;
    expect(verThread.title).toBe("Verification");
    expect(verThread.tasks).toEqual(["verifier"]);
    expect(verThread.outcome).toContain("PASS");

    // tasks maps members from assignedTasks or cleaned brief
    expect(plan.tasks.w1).toBe("Update parser logic");
    expect(plan.tasks.w2).toBe("Write regression suite");
    expect(plan.tasks.verifier).toBe("Verify release artifacts and tests");
    expect(plan.tasks.coordinator).toBeUndefined();
  });

  test("falls back cleanly to worker threads and cleaned briefs when dbTasks is empty", () => {
    const plan = synthesizeColonyPlan({
      colony: { title: "Quick Fix", objective: "", status: "running" },
      members: [
        { id: "m-coord", name: "coordinator", role: "coordinator", state: "working", brief: "Coordinate" },
        { id: "m-a", name: "alpha", role: "worker", state: "working", brief: "You are responsible for fixing flaky timeout tests.\nExtra details here." },
        { id: "m-v", name: "verifier", role: "verifier", state: "waiting", brief: "" },
      ],
      dbTasks: [],
      posts: [
        { colony_seq: 1, author_name: "alpha", body: "[done] Stabilized timeout tests" },
      ],
    });

    expect(plan.threads.map((t) => t.id)).toEqual(["worker-thread-alpha", "worker-thread-verifier"]);
    expect(plan.tasks.alpha).toBe("Fixing flaky timeout tests");
    expect(plan.tasks.verifier).toBe("Independent verification");
    expect(plan.threads[0].outcome).toBe("Stabilized timeout tests");
    expect(plan.threads[1].title).toBe("Independent verification");
  });

  test("strips [done] @coordinator @verifier in outcome, shortens absolute paths without mangling URLs, and omits redundant thread goal", () => {
    expect(shortenDisplayPaths("https://example.com/a/b/c/d colony://room/x/y/z")).toBe(
      "https://example.com/a/b/c/d colony://room/x/y/z",
    );
    expect(shortenDisplayPaths("Check C:/Users/Hafidh/Desktop/opencode-colony-icm/colony-smoke-linux.txt")).toBe(
      "Check …/opencode-colony-icm/colony-smoke-linux.txt",
    );
    expect(shortenDisplayPaths("Edit /home/ubuntu/workspace/opencode-colony/src/index.ts.")).toBe(
      "Edit …/src/index.ts.",
    );

    const plan = synthesizeColonyPlan({
      colony: { title: "Colony", objective: "", status: "running" },
      members: [
        { id: "m-w1", name: "w1", role: "worker", state: "waiting", brief: "Smoke test" },
        { id: "m-w2", name: "w2", role: "worker", state: "working", brief: "Docs" },
      ],
      dbTasks: [
        {
          id: 1,
          label: "Verify C:/Users/Hafidh/Desktop/opencode-colony-icm/colony-smoke-linux.txt",
          status: "done",
          assignee_member_id: "m-w1",
          assignee_name: "w1",
        },
        {
          id: 2,
          label: "Short label",
          status: "assigned",
          assignee_member_id: "m-w2",
          assignee_name: "w2",
        },
      ],
      posts: [
        {
          colony_seq: 1,
          author_name: "w1",
          body: "[done] @coordinator @verifier created /home/ubuntu/repo/out/colony-smoke-linux.txt",
        },
      ],
    });

    const t1 = plan.threads.find((t) => t.id === "task-thread-1")!;
    expect(t1.title).toBe("Verify …/opencode-colony-icm/colony-smoke-linux…");
    expect(t1.goal).toBe("Verify …/opencode-colony-icm/colony-smoke-linux.txt");
    expect(t1.outcome).toBe("created …/out/colony-smoke-linux.txt");

    const t2 = plan.threads.find((t) => t.id === "task-thread-2")!;
    expect(t2.title).toBe("Short label");
    expect(t2.goal).toBe("");
  });

  test("folds an open unassigned verification task into thread-verification instead of duplicating tracks", () => {
    const plan = synthesizeColonyPlan({
      colony: {
        title: "Bee-Yellow Static Demo Page",
        objective:
          "Build a tiny static demo page in demo-output/: index.html with a heading and a counter button, style.css with a bee-yellow theme, and app.js.",
        status: "completed",
      },
      members: [
        { id: "m-coord", name: "coordinator", role: "coordinator", state: "waiting", brief: "Lead" },
        { id: "m-w1", name: "html-dev", role: "worker", state: "waiting", brief: "index.html" },
        { id: "m-w2", name: "css-dev", role: "worker", state: "waiting", brief: "style.css" },
        { id: "m-ver", name: "verifier", role: "verifier", state: "waiting", brief: "Independent verifier" },
      ],
      dbTasks: [
        { id: 1, label: "demo-output/index.html", status: "done", assignee_member_id: "m-w1", assignee_name: "html-dev" },
        { id: 2, label: "demo-output/style.css", status: "done", assignee_member_id: "m-w2", assignee_name: "css-dev" },
        { id: 3, label: "Independent verification — all files exist", status: "open", assignee_member_id: null, assignee_name: null },
        { id: 4, label: "Verify user token in auth.ts", status: "open", assignee_member_id: null, assignee_name: null },
      ],
      posts: [
        { colony_seq: 1, author_name: "verifier", body: "PASS — final verification complete." },
      ],
    });

    // Task 3 ("Independent verification...") is folded into thread-verification;
    // Task 4 ("Verify user token in auth.ts") is a feature task and stays separate.
    expect(plan.threads.map((t) => t.id)).toEqual([
      "task-thread-1",
      "task-thread-2",
      "task-thread-4",
      "thread-verification",
    ]);
    const verThread = plan.threads.find((t) => t.id === "thread-verification")!;
    expect(verThread.tasks).toEqual(["task-3"]);
    expect(verThread.goal).toContain("Independent verification");
    expect(verThread.outcome).toContain("PASS");

    // goal.line stays within hive.js's 120-char display ceiling with a clean word boundary + ellipsis.
    expect(plan.goal.line.length).toBeLessThanOrEqual(120);
    expect(plan.goal.line.endsWith("…")).toBe(true);
  });

  test("/api/colony omits non-member edge targets and maps folded verification tasks to the unassigned verifier", async () => {
    const board = await makeBoard();
    try {
      const verifier = board.db.insertMember({
        colonyId: board.colony.id,
        name: "verifier",
        sessionId: "sess-contract-ver",
        role: "verifier",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "Independent verification",
        channels: ["main"],
      });
      board.db.setTrackStatus(verifier.id, "done");

      const tasks = board.db.createPlan(board.colony.id, [
        "Build widget",
        "Independent verification — all files exist",
      ]);
      const w1 = board.db.getMemberByName(board.colony.id, "w1")!;
      board.db.assignTasks(board.colony.id, w1.id, w1.name, [tasks[0].id]);
      board.db.completeTasksForMember(w1.id);

      // Legacy post containing a non-member @media mention must not produce a phantom graph edge.
      board.db.addPost({
        colonyId: board.colony.id,
        channel: "main",
        authorName: "verifier",
        mentions: ["coordinator", "media"],
        channelMentions: [],
        isAll: false,
        body: "PASS @coordinator — checked @media rule",
      });

      const snap = await board.get();
      expect(snap.edges.some((e: { to: string }) => e.to === "media")).toBe(false);
      expect(snap.edges.some((e: { from: string; to: string }) => e.from === "verifier" && e.to === "coordinator")).toBe(true);

      const verTask = snap.tasks.find((t: { id: number }) => t.id === tasks[1].id);
      expect(verTask).toMatchObject({
        assignee: "verifier",
        status: "done",
      });
      expect(snap.plan.threads.map((t: { id: string }) => t.id)).toEqual([
        `task-thread-${tasks[0].id}`,
        "thread-verification",
      ]);
      const verThread = snap.plan.threads.find((t: { id: string }) => t.id === "thread-verification");
      expect(verThread.tasks).toEqual([`task-${tasks[1].id}`]);
    } finally {
      await board.close();
    }
  });

  test("unassigned verification task is assigned while the verifier works, open while waiting or after FAIL, and done only on a fresh PASS", async () => {
    const board = await makeBoard();
    try {
      const verifier = board.db.insertMember({
        colonyId: board.colony.id,
        name: "verifier",
        sessionId: "sess-contract-ver-working",
        role: "verifier",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "Independent verification",
        channels: ["main"],
        state: "working",
      });
      // Bug #24 precondition: insertMember seeds a verifier's track_status as
      // "done", so /api/colony must never read track_status as task completion.
      expect(board.db.getMemberByName(board.colony.id, "verifier")?.track_status).toBe("done");

      const tasks = board.db.createPlan(board.colony.id, [
        "Build widget",
        "Independent verification - Verify integration",
      ]);
      const getVerTask = async () => {
        const snap = await board.get();
        return snap.tasks.find((t: { id: number }) => t.id === tasks[1].id);
      };

      // Spawned and working, but no PASS posted yet: assigned, not done.
      expect(await getVerTask()).toMatchObject({ status: "assigned", assignee: "verifier" });

      // Waiting without a fresh PASS: open.
      board.db.setMemberState(verifier.id, "waiting");
      expect(await getVerTask()).toMatchObject({ status: "open", assignee: "verifier" });

      // A FAIL verdict is not a PASS: still open.
      board.db.addPost({
        colonyId: board.colony.id,
        channel: "main",
        authorName: "verifier",
        mentions: ["coordinator"],
        channelMentions: [],
        isAll: false,
        body: "FAIL: integration smoke test is still broken",
      });
      expect(await getVerTask()).toMatchObject({ status: "open", assignee: "verifier" });

      // A fresh PASS completes the verification task.
      board.db.addPost({
        colonyId: board.colony.id,
        channel: "main",
        authorName: "verifier",
        mentions: ["coordinator"],
        channelMentions: [],
        isAll: false,
        body: "PASS - integration verified",
      });
      expect(await getVerTask()).toMatchObject({ status: "done", assignee: "verifier" });
    } finally {
      await board.close();
    }
  });

  test("assigned verification task stays not done after worker [done] and completes on fresh verifier PASS", async () => {
    const board = await makeBoard();
    try {
      const w1 = board.db.getMemberByName(board.colony.id, "w1")!;
      const checker = board.db.insertMember({
        colonyId: board.colony.id,
        name: "checker",
        sessionId: "sess-contract-checker",
        role: "worker",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "Verify target",
        channels: ["main"],
      });
      board.db.insertMember({
        colonyId: board.colony.id,
        name: "qa",
        sessionId: "sess-contract-qa",
        role: "verifier",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "Independent verification",
        channels: ["main"],
        state: "waiting",
      });

      const tasks = board.db.createPlan(board.colony.id, [
        "create: write target",
        "verify: verify target contains exactly ok",
      ]);
      board.db.assignTasks(board.colony.id, w1.id, w1.name, [tasks[0].id]);
      board.db.assignTasks(board.colony.id, checker.id, checker.name, [tasks[1].id]);

      board.db.addPost({
        colonyId: board.colony.id,
        channel: "main",
        authorName: "checker",
        mentions: ["coordinator"],
        channelMentions: [],
        isAll: false,
        body: "[done] @coordinator Verification failed: target not found",
      });

      const getVerTask = async () => {
        const snap = await board.get();
        return {
          snap,
          verTask: snap.tasks.find((t: { id: number }) => t.id === tasks[1].id),
        };
      };

      let { snap, verTask } = await getVerTask();
      expect(verTask).toMatchObject({ status: "open", assignee: "qa" });
      expect(snap.plan.threads.map((t: { id: string }) => t.id)).toEqual([
        `task-thread-${tasks[0].id}`,
        "thread-verification",
      ]);
      expect(
        snap.plan.threads.find((t: { id: string }) => t.id === "thread-verification").tasks,
      ).toEqual([`task-${tasks[1].id}`]);
      expect(
        snap.plan.threads.find((t: { id: string }) => t.id === "thread-verification").outcome,
      ).toBe("");

      // Even a legacy DB row marked done by a worker [done] must not expose
      // done before a fresh verifier PASS.
      board.db.completeTasksForMember(checker.id);
      ({ verTask } = await getVerTask());
      expect(verTask).toMatchObject({ status: "open", assignee: "qa" });

      board.db.addPost({
        colonyId: board.colony.id,
        channel: "main",
        authorName: "qa",
        mentions: ["coordinator"],
        channelMentions: [],
        isAll: false,
        body: "PASS @coordinator — target exists with exact content.",
      });
      ({ snap, verTask } = await getVerTask());
      expect(verTask).toMatchObject({ status: "done", assignee: "qa" });
      expect(
        snap.plan.threads.find((t: { id: string }) => t.id === "thread-verification").outcome,
      ).toContain("PASS");
    } finally {
      await board.close();
    }
  });

  test("unassigned verification task reverts from done when a worker posts new work after PASS", async () => {
    const board = await makeBoard();
    try {
      const verifier = board.db.insertMember({
        colonyId: board.colony.id,
        name: "verifier",
        sessionId: "sess-contract-ver-recheck",
        role: "verifier",
        addedBy: "coordinator",
        workspaceMode: "inherit",
        workspaceDir: board.dir,
        brief: "Independent verification",
        channels: ["main"],
        state: "waiting",
      });

      const tasks = board.db.createPlan(board.colony.id, [
        "Build widget",
        "Independent verification - Verify integration",
      ]);
      const getVerTask = async () => {
        const snap = await board.get();
        return snap.tasks.find((t: { id: number }) => t.id === tasks[1].id);
      };

      board.db.addPost({
        colonyId: board.colony.id,
        channel: "main",
        authorName: "verifier",
        mentions: ["coordinator"],
        channelMentions: [],
        isAll: false,
        body: "PASS - integration verified",
      });
      expect(await getVerTask()).toMatchObject({ status: "done", assignee: "verifier" });

      // Substantive new worker output after the PASS invalidates the fresh
      // PASS, so the task is no longer done: assigned while the verifier is
      // working again, then open once it is waiting without a new PASS.
      board.db.addPost({
        colonyId: board.colony.id,
        channel: "main",
        authorName: "w1",
        mentions: ["coordinator"],
        channelMentions: [],
        isAll: false,
        body: "Updated the integration wiring for the new case",
      });

      board.db.setMemberState(verifier.id, "working");
      expect(await getVerTask()).toMatchObject({ status: "assigned", assignee: "verifier" });

      board.db.setMemberState(verifier.id, "waiting");
      expect(await getVerTask()).toMatchObject({ status: "open", assignee: "verifier" });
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

  test("hive and raw assets keep finished bees legible, clip wrapped titles, and raise raw contrast", () => {
    const assetsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "colony_board");
    const hiveJs = readFileSync(join(assetsDir, "hive.js"), "utf8");
    const hiveCss = readFileSync(join(assetsDir, "hive.css"), "utf8");
    const stylesCss = readFileSync(join(assetsDir, "styles.css"), "utf8");

    const finishedIdx = hiveJs.indexOf("if (sc.finished) st = n === 'coordinator' ? 'idle' : 'done';");
    const killedIdx = hiveJs.indexOf("else if (x.killed) st = 'retired';");
    expect(finishedIdx).toBeGreaterThan(-1);
    expect(killedIdx).toBeGreaterThan(finishedIdx);
    expect(hiveJs).toContain("const clipped = out.map(l => clip(l, max));");

    expect(hiveCss).toContain(".pane .hv-bee.retired .beebox { opacity: .55; filter: grayscale(1); }");
    expect(hiveCss).not.toContain(".pane .hv-bee.retired { opacity: .34;");
    expect(hiveCss).toContain(".pane .hv-n { fill: var(--o2-fg2);");
    expect(stylesCss).toMatch(/\.raw\s*\{[\s\S]*?color:\s*var\(--sw-fg\);/);
  });

  test("Graph replay pill renders static Final state for completed/interrupted colonies", () => {
    const assetsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "colony_board");
    const indexHtml = readFileSync(join(assetsDir, "index.html"), "utf8");
    const appJs = readFileSync(join(assetsDir, "app.js"), "utf8");
    const stylesCss = readFileSync(join(assetsDir, "styles.css"), "utf8");

    expect(indexHtml).toContain('id="replay-live-label"');
    expect(appJs).toContain("const isFinished = colStatus === 'completed' || colStatus === 'interrupted';");
    expect(appJs).toContain("liveBtn.classList.toggle('completed', isFinished);");
    expect(appJs).toContain("const nextLbl = isFinished ? 'Final' : 'Live';");
    expect(appJs).toContain("Showing final state (colony completed)");
    expect(appJs).toContain("Showing final state (colony stopped)");
    expect(stylesCss).toContain(".pill-btn.completed.on .live-dot { background: var(--sw-fg-muted); }");
    expect(stylesCss).toContain(".pill-btn.completed.on .live-dot::after { display: none; animation: none; }");
  });

  test("embedded mode uses single-row sticky header and hive.js suppresses redundant GOAL cards and thread subtitles", () => {
    const assetsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "colony_board");
    const appJs = readFileSync(join(assetsDir, "app.js"), "utf8");
    const stylesCss = readFileSync(join(assetsDir, "styles.css"), "utf8");
    const hiveJs = readFileSync(join(assetsDir, "hive.js"), "utf8");

    expect(appJs).toContain("const isEmbedded = params.get('embedded') === '1';");
    expect(appJs).toContain("document.documentElement.classList.toggle('embedded', isEmbedded);");

    expect(stylesCss).toContain(":root.embedded .header {");
    expect(stylesCss).toContain(":root.embedded .header-row { display: contents; }");
    expect(stylesCss).toContain(":root.embedded .colony-title { display: none; }");
    expect(stylesCss).toContain(":root.embedded .tabs { order: 1; flex: 1 1 auto; margin-top: 0; }");
    expect(stylesCss).toContain(":root.embedded .live { order: 2; margin-left: auto; }");
    expect(stylesCss).toContain(":root.embedded .skel-header { display: none; }");

    expect(hiveJs).toContain("colonyTitle: String(snap.title || '').trim()");
    expect(hiveJs).toContain("const titleRedundant = !goalTitle || /^colony$/i.test(goalTitle)");
    expect(hiveJs).toContain("const lineRedundant = !goalLine || (sc.fromPlan && /^\\d+\\s+(?:tasks?|workers?)\\s*·/i.test(goalLine));");
    expect(hiveJs).toContain("const showGoal = Boolean(gNorm) && gNorm !== tNorm && !(tNorm && !tNorm.endsWith('…') && gNorm.startsWith(tNorm));");
  });

  test("extractScreenshotFrames deduplicates, ignores fenced blocks, and caps at MAX_FRAMES", () => {
    const dir = mkdtempSync(join(tmpdir(), "colony-frames-contract-"));
    try {
      const shots = join(dir, "shots");
      mkdirSync(shots, { recursive: true });
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const posts: Array<{ colony_seq: number; body: string }> = [];
      for (let i = 1; i <= MAX_FRAMES + 4; i++) {
        writeFileSync(join(shots, `f${i}.png`), png);
        posts.push({ colony_seq: i, body: `Screenshot: shots/f${i}.png | Frame ${i}` });
      }
      // Duplicate path with newer seq updates caption & moves to end
      posts.push({ colony_seq: MAX_FRAMES + 5, body: "Screenshot: shots/f5.png | Updated frame 5" });
      // Fenced code block must be ignored
      writeFileSync(join(shots, "ignored.png"), png);
      posts.push({
        colony_seq: MAX_FRAMES + 6,
        body: "~~~\nScreenshot: shots/ignored.png | Fenced\n~~~",
      });

      const frames = extractScreenshotFrames(posts, dir);
      expect(frames).toHaveLength(MAX_FRAMES);
      expect(frames[frames.length - 1]).toEqual({
        path: "/shots/f5.png",
        seq: MAX_FRAMES + 5,
        caption: "Updated frame 5",
      });
      expect(frames.some((f) => f.path === "/shots/ignored.png")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("board pane async races (Bug #33)", () => {
  const appPath33 = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "colony_board", "app.js");
  const appSource33 = readFileSync(appPath33, "utf8");

  function sliceBetween33(startMarker: string, endMarker: string): string {
    const start = appSource33.indexOf(startMarker);
    const end = appSource33.indexOf(endMarker, start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return appSource33.slice(start, end);
  }

  function deferred33<T = any>() {
    let resolve!: (value: T) => void;
    let reject!: (error: any) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  async function flush33() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }

  const msg33 = (seq: number) => ({ seq, agent: "w1", text: `post ${seq}`, mentions: [] as string[] });
  const seqs33 = (messages: any[]) => messages.map((m) => m.seq);

  function makeHarness33() {
    const holder: any = {
      getJson: async () => {
        throw new Error("getJson not stubbed");
      },
      renderFeedCalls: 0,
      renderRawCalls: 0,
      warnings: [] as any[],
    };
    const elements = new Map<string, any>();
    const makeEl = (): any => ({
      value: "",
      classList: {
        add() {},
        remove() {},
        toggle() {},
      },
    });
    const ctx: any = {
      $: (id: string) => {
        if (!elements.has(id)) elements.set(id, makeEl());
        return elements.get(id);
      },
      getJson: (...args: any[]) => holder.getJson(...args),
      renderFeed: () => {
        holder.renderFeedCalls++;
      },
      renderRaw: () => {
        holder.renderRawCalls++;
      },
      renderMeta: () => {},
      renderAgents: () => {},
      renderFilters: () => {},
      renderChannels: () => {},
      renderMembers: () => {},
      renderGraph: () => {},
      renderOverview: () => {},
      autoSelectTab: () => {},
      setLive: () => {},
      targetsOf: () => ({ direct: new Set(), viaAll: new Set() }),
      replayStop: () => {},
      closeGifModal: () => {},
      frameTeardown: () => {},
      currentConv: () => "conv-1",
      params: new URLSearchParams(""),
      urlTabChosen: false,
      document: { documentElement: { scrollHeight: 1000 }, body: { scrollHeight: 1000 } },
      window: { scrollY: 0, innerHeight: 800, scrollTo: () => {} },
      console: {
        warn: (...args: any[]) => {
          holder.warnings.push(args);
        },
        log: () => {},
        error: () => {},
      },
      setTimeout,
      clearTimeout,
      URLSearchParams,
    };

    const resetSlice = sliceBetween33("  function resetColony(id) {", "\n  function showView(view) {");
    const loadRawSlice = sliceBetween33("  async function loadRawIfNeeded() {", "\n  async function loadOlderMessages() {");
    const loadOlderSlice = sliceBetween33("  async function loadOlderMessages() {", "\n  function ingest(snap) {");
    const ingestSlice = sliceBetween33("  function ingest(snap) {", "\n  // ---------- rendering ----------");

    const code = `
      let feedMarkup = '';
      const frame = { failed: null };
      const nearBottom = () => true;
      const state = {
        conv: null, colony: null, view: 'board', etag: '', rawEtag: '',
        rawLoading: false, rawRequestSeq: 0, rawCache: null,
        loadingOlder: false, olderRequestSeq: 0, olderMessages: [], olderHasMore: null,
        snap: null, me: null, seenSeqs: new Set(), firstLoad: true,
        hiddenAgents: new Set(), memberFilter: null, channel: '', tab: 'feed', tabChosen: false,
        newEdgeKeys: new Set(), lastOk: 0, expanded: new Set(), rawKind: 'members',
        stick: true, unseen: null,
      };
      ${resetSlice}
      ${loadRawSlice}
      ${loadOlderSlice}
      ${ingestSlice}
      ({ state, resetColony, loadRawIfNeeded, loadOlderMessages, ingest });
    `;
    const api = vm.runInNewContext(code, ctx, { filename: "app.js race harness" }) as any;
    return { api, holder };
  }

  test("state carries monotonic request sequences and resetColony increments both", () => {
    expect(appSource33).toContain("rawRequestSeq: 0");
    expect(appSource33).toContain("olderRequestSeq: 0");
    expect(appSource33).toContain("state.rawRequestSeq++");
    expect(appSource33).toContain("state.olderRequestSeq++");

    const { api } = makeHarness33();
    expect(api.state.rawRequestSeq).toBe(0);
    expect(api.state.olderRequestSeq).toBe(0);
    api.resetColony("colony-A");
    expect(api.state.rawRequestSeq).toBe(1);
    expect(api.state.olderRequestSeq).toBe(1);
    api.resetColony("colony-B");
    expect(api.state.rawRequestSeq).toBe(2);
    expect(api.state.olderRequestSeq).toBe(2);
    expect(api.state.colony).toBe("colony-B");
    expect(api.state.snap).toBeNull();
  });

  test("resetColony invalidates an in-flight raw request without clobbering the new colony's request", async () => {
    const { api, holder } = makeHarness33();
    const deferreds: any[] = [];
    holder.getJson = () => {
      const d = deferred33();
      deferreds.push(d);
      return d.promise;
    };
    const state = api.state;
    Object.assign(state, {
      colony: "colony-A",
      etag: "e1",
      rawEtag: "",
      tab: "raw",
      snap: { messages: [msg33(1)], raw: null, hasMore: false },
    });
    const pOld = api.loadRawIfNeeded();
    expect(state.rawLoading).toBe(true);
    expect(state.rawRequestSeq).toBe(1);

    api.resetColony("colony-B");
    expect(state.rawRequestSeq).toBe(2);
    expect(state.rawLoading).toBe(false);

    Object.assign(state, { etag: "eB", snap: { messages: [msg33(2)], raw: null, hasMore: false } });
    const pNew = api.loadRawIfNeeded();
    expect(state.rawRequestSeq).toBe(3);
    expect(state.rawLoading).toBe(true);
    expect(deferreds).toHaveLength(2);

    const renderRawBefore = holder.renderRawCalls;
    deferreds[0].resolve({ raw: { board: "old" } });
    await pOld;
    await flush33();
    // The stale request must not clear the active flag, cache its raw, render, or follow up.
    expect(state.rawLoading).toBe(true);
    expect(state.rawCache).toBeNull();
    expect(state.rawEtag).toBe("");
    expect(holder.renderRawCalls).toBe(renderRawBefore);
    expect(deferreds).toHaveLength(2);

    deferreds[1].resolve({ raw: { board: "new" } });
    await pNew;
    await flush33();
    expect(state.rawLoading).toBe(false);
    expect(state.rawCache).toEqual({ board: "new" });
    expect(state.rawEtag).toBe("eB");
    expect(state.snap.raw).toEqual({ board: "new" });
  });

  test("loadRawIfNeeded catches up when etag advances in flight, and does not retry-loop on failure", async () => {
    // Catch-up: a poll advances etag while the raw fetch is in flight; the
    // discarded response must trigger exactly one follow-up fetch.
    {
      const { api, holder } = makeHarness33();
      const deferreds: any[] = [];
      holder.getJson = () => {
        const d = deferred33();
        deferreds.push(d);
        return d.promise;
      };
      const state = api.state;
      Object.assign(state, {
        colony: "colony-A",
        etag: "e1",
        rawEtag: "",
        tab: "raw",
        snap: { messages: [msg33(1)], raw: null, hasMore: false },
      });
      const p1 = api.loadRawIfNeeded();
      state.etag = "e2";
      state.snap = { messages: [msg33(1), msg33(2)], raw: null, hasMore: false };
      deferreds[0].resolve({ raw: "old-raw" });
      await p1;
      await flush33();
      expect(deferreds).toHaveLength(2);
      expect(state.rawLoading).toBe(true);
      expect(state.rawCache).toBeNull();
      expect(holder.renderRawCalls).toBe(0);

      deferreds[1].resolve({ raw: "new-raw" });
      await flush33();
      expect(state.rawCache).toBe("new-raw");
      expect(state.rawEtag).toBe("e2");
      expect(state.snap.raw).toBe("new-raw");
      expect(state.rawLoading).toBe(false);
      expect(holder.renderRawCalls).toBe(1);
      expect(deferreds).toHaveLength(2);
    }

    // Failure: no follow-up fetch, so a failing endpoint cannot tight-loop.
    {
      const { api, holder } = makeHarness33();
      const deferreds: any[] = [];
      holder.getJson = () => {
        const d = deferred33();
        deferreds.push(d);
        return d.promise;
      };
      const state = api.state;
      Object.assign(state, {
        colony: "colony-A",
        etag: "e1",
        rawEtag: "",
        tab: "raw",
        snap: { messages: [msg33(1)], raw: null, hasMore: false },
      });
      const p1 = api.loadRawIfNeeded();
      state.etag = "e2";
      deferreds[0].reject(new Error("boom"));
      await p1;
      await flush33();
      expect(deferreds).toHaveLength(1);
      expect(state.rawLoading).toBe(false);
      expect(state.rawCache).toBeNull();
      expect(holder.warnings).toHaveLength(1);
    }
  });

  test("stale loadOlderMessages error does not mutate the new colony's state or render the feed", async () => {
    const { api, holder } = makeHarness33();
    const deferreds: any[] = [];
    holder.getJson = () => {
      const d = deferred33();
      deferreds.push(d);
      return d.promise;
    };
    const state = api.state;
    Object.assign(state, {
      colony: "colony-A",
      tab: "feed",
      snap: { messages: [msg33(10), msg33(11)], hasMore: true },
    });
    const pOld = api.loadOlderMessages();
    expect(state.loadingOlder).toBe(true);
    expect(state.olderRequestSeq).toBe(1);

    api.resetColony("colony-B");
    expect(state.olderRequestSeq).toBe(2);
    expect(state.loadingOlder).toBe(false);
    Object.assign(state, { snap: { messages: [msg33(200)], hasMore: true } });

    const pNew = api.loadOlderMessages();
    expect(state.olderRequestSeq).toBe(3);
    expect(state.loadingOlder).toBe(true);
    expect(deferreds).toHaveLength(2);

    const renderBeforeOldSettles = holder.renderFeedCalls;
    deferreds[0].reject(new Error("old fail"));
    await pOld;
    await flush33();
    expect(state.loadingOlder).toBe(true);
    expect(holder.renderFeedCalls).toBe(renderBeforeOldSettles);
    expect(seqs33(state.snap.messages)).toEqual([200]);
    expect(state.snap.hasMore).toBe(true);
    expect(state.olderMessages).toEqual([]);

    deferreds[1].resolve({ messages: [msg33(199)], hasMore: false });
    await pNew;
    expect(state.loadingOlder).toBe(false);
    expect(seqs33(state.olderMessages)).toEqual([199]);
    expect(seqs33(state.snap.messages)).toEqual([199, 200]);
    expect(state.snap.hasMore).toBe(false);
  });

  test("stale loadOlderMessages success does not leak old messages into the new colony", async () => {
    const { api, holder } = makeHarness33();
    const deferreds: any[] = [];
    holder.getJson = () => {
      const d = deferred33();
      deferreds.push(d);
      return d.promise;
    };
    const state = api.state;
    Object.assign(state, {
      colony: "colony-A",
      tab: "feed",
      snap: { messages: [msg33(10), msg33(11)], hasMore: true },
    });
    const pOld = api.loadOlderMessages();
    api.resetColony("colony-B");
    Object.assign(state, { snap: { messages: [msg33(200)], hasMore: true } });
    const pNew = api.loadOlderMessages();

    const renderBeforeOldSettles = holder.renderFeedCalls;
    deferreds[0].resolve({ messages: [msg33(9)], hasMore: false });
    await pOld;
    await flush33();
    expect(state.loadingOlder).toBe(true);
    expect(holder.renderFeedCalls).toBe(renderBeforeOldSettles);
    expect(seqs33(state.snap.messages)).toEqual([200]);
    expect(state.olderMessages).toEqual([]);
    expect(state.snap.hasMore).toBe(true);

    deferreds[1].resolve({ messages: [msg33(199)], hasMore: false });
    await pNew;
    expect(seqs33(state.snap.messages)).toEqual([199, 200]);
    expect(state.loadingOlder).toBe(false);
  });

  test("ingest preserves rawCache across same-colony etag changes, but not across resetColony", () => {
    const { api } = makeHarness33();
    const state = api.state;
    const cached = { board: "cached-board", members: "", view: "" };
    Object.assign(state, { colony: "colony-A", rawCache: cached, rawEtag: "e1", olderMessages: [], firstLoad: false });
    state.seenSeqs.add(1);

    const snap1: any = { etag: "e2", raw: null, messages: [msg33(2)], members: [], hasMore: false };
    api.ingest(snap1);
    expect(snap1.raw).toBe(cached);
    expect(state.snap.raw).toBe(cached);
    expect(state.rawCache).toBe(cached);
    expect(state.rawEtag).toBe("e1");

    const snap2: any = { etag: "e3", raw: null, messages: [msg33(3)], members: [], hasMore: false };
    api.ingest(snap2);
    expect(snap2.raw).toBe(cached);

    api.resetColony("colony-B");
    expect(state.rawCache).toBeNull();
    const snapB: any = { etag: "eB1", raw: null, messages: [msg33(1)], members: [], hasMore: false };
    api.ingest(snapB);
    expect(snapB.raw).toBeNull();
  });

  test("ingest preserves sliding-window boundary messages so no seq gap appears", () => {
    const { api } = makeHarness33();
    const state = api.state;
    Object.assign(state, {
      colony: "colony-A",
      olderMessages: [msg33(1), msg33(2), msg33(3)],
      olderHasMore: true,
      firstLoad: false,
      snap: {
        etag: "e1",
        raw: null,
        messages: [1, 2, 3, 4, 5, 6].map(msg33),
        members: [],
        hasMore: false,
      },
    });
    for (const seq of [1, 2, 3, 4, 5, 6]) state.seenSeqs.add(seq);

    // The live window shifts 4..6 -> 5..7: seq 4 is evicted from the window
    // but must be merged into olderMessages instead of leaving a 3|5 gap.
    const incoming: any = { etag: "e2", raw: null, messages: [msg33(5), msg33(6), msg33(7)], members: [], hasMore: false };
    api.ingest(incoming);
    expect(seqs33(state.olderMessages)).toEqual([1, 2, 3, 4]);
    expect(seqs33(state.snap.messages)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(state.snap.hasMore).toBe(true);

    // A further shift to 7..8 evicts 5 and 6 the same way, without duplicates.
    const incoming2: any = { etag: "e3", raw: null, messages: [msg33(7), msg33(8)], members: [], hasMore: false };
    api.ingest(incoming2);
    expect(seqs33(state.olderMessages)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(seqs33(state.snap.messages)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe("board pane 0x0 reveal wake (Bug #34)", () => {
  const appPath34 = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "colony_board", "app.js");
  const appSource34 = readFileSync(appPath34, "utf8");

  function sliceBetween34(startMarker: string, endMarker: string): string {
    const start = appSource34.indexOf(startMarker);
    const end = appSource34.indexOf(endMarker, start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return appSource34.slice(start, end);
  }

  async function flush34() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }

  function makeHarness34() {
    const rect = { width: 0, height: 0 };
    const holder: any = { fetchCount: 0, warnings: [] as any[], clearedTimers: [] as any[] };
    const timers = new Map<number, { fn: any; delay: any }>();
    let nextTimerId = 1;
    let rafQueue: Array<() => void> = [];
    const listeners = new Map<string, any>();

    const constantsSlice = sliceBetween34("  const POLL_MS = 1500;", "\n  const $ = (id) =>");
    const pollSlice = sliceBetween34("  async function poll() {", "\n  async function loadRawIfNeeded() {");
    const resizeSlice = sliceBetween34("  let resizeRaf = 0;", "\n  // URL params:");

    const ctx: any = {
      document: { hidden: false, documentElement: { getBoundingClientRect: () => rect } },
      window: { addEventListener: (type: string, fn: any) => listeners.set(type, fn) },
      currentConv: () => "conv-1",
      params: new URLSearchParams(""),
      getJson: async () => {
        holder.fetchCount++;
        return { colony: "colony-1", unchanged: true, etag: "e1", member: null };
      },
      resetColony: () => {},
      showEmpty: () => {},
      ingest: () => {},
      loadRawIfNeeded: async () => {},
      showView: () => {},
      setLive: () => {},
      renderGraph: () => {},
      measureClamps: () => {},
      keepPinned: () => {},
      console: {
        warn: (...args: any[]) => {
          holder.warnings.push(args);
        },
        log: () => {},
        error: () => {},
      },
      setTimeout: (fn: any, delay: any) => {
        const id = nextTimerId++;
        timers.set(id, { fn, delay });
        return id;
      },
      clearTimeout: (id: any) => {
        holder.clearedTimers.push(id);
        if (typeof id === "number") timers.delete(id);
      },
      requestAnimationFrame: (cb: () => void) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelAnimationFrame: () => {
        rafQueue = [];
      },
      URLSearchParams,
    };

    const code = `
      ${constantsSlice}
      const state = { conv: "conv-1", colony: "colony-1", etag: "e1", tab: "feed", snap: null, me: null, lastOk: 0 };
      ${pollSlice}
      ${resizeSlice}
      ({ state, poll, isPaneHidden, getLastScheduledDelay: () => lastScheduledDelay, getPollTimer: () => pollTimer });
    `;
    const api = vm.runInNewContext(code, ctx, { filename: "app.js resize harness" }) as any;
    const runRafs = () => {
      const queued = rafQueue;
      rafQueue = [];
      for (const cb of queued) cb();
    };
    return { api, holder, rect, timers, listeners, runRafs, resizeSlice };
  }

  test("resize handler wakes the hidden-backoff poll before the snap guard", () => {
    const { resizeSlice } = makeHarness34();
    const wakeIdx = resizeSlice.indexOf("lastScheduledDelay === HIDDEN_POLL_MS");
    const snapGuardIdx = resizeSlice.indexOf("if (!state.snap) return;");
    expect(wakeIdx).toBeGreaterThan(-1);
    expect(snapGuardIdx).toBeGreaterThan(wakeIdx);
    expect(resizeSlice).toContain("!isPaneHidden()");
    expect(resizeSlice).toContain("!pollInFlight");
    expect(resizeSlice).toContain("void poll()");
  });

  test("revealing a 0x0 pre-warmed pane via resize cancels the 60s timer and polls immediately, even with snap null", async () => {
    const { api, holder, rect, timers, listeners, runRafs } = makeHarness34();
    const resize = listeners.get("resize");
    expect(typeof resize).toBe("function");

    // Poll while still 0x0: the finally block backs off to HIDDEN_POLL_MS.
    await api.poll();
    await flush34();
    expect(holder.fetchCount).toBe(1);
    expect(api.isPaneHidden()).toBe(true);
    expect(api.getLastScheduledDelay()).toBe(60000);
    expect(api.state.snap).toBeNull();
    expect([...timers.values()].map((t) => t.delay)).toEqual([60000]);
    const hiddenTimerId = [...timers.keys()][0];

    // Reveal (0x0 -> real size): `visibilitychange` does not fire for this,
    // only `resize`. The wake is synchronous in the handler, so the next
    // fetch has already started (and the 60s timer is already cleared)
    // before any RAF callback runs — despite state.snap still being null.
    rect.width = 800;
    rect.height = 600;
    resize();
    expect(holder.fetchCount).toBe(2);
    expect(holder.clearedTimers).toContain(hiddenTimerId);
    expect(timers.has(hiddenTimerId)).toBe(false);

    // The queued RAF callback hits the `!state.snap` early return and must
    // not double-poll; the completed wake poll reschedules at POLL_MS.
    runRafs();
    await flush34();
    expect(holder.fetchCount).toBe(2);
    expect(api.getLastScheduledDelay()).toBe(1500);
    expect([...timers.values()].map((t) => t.delay)).toEqual([1500]);

    // Resizing while already visible at POLL_MS must not trigger an extra poll.
    resize();
    expect(holder.fetchCount).toBe(2);
    runRafs();
    await flush34();
    expect(holder.fetchCount).toBe(2);
    expect(holder.warnings).toEqual([]);
  });
});
