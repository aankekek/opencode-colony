import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COLONY_RPC_DEF } from "../src/rpc.js";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(TEST_DIR, "..");
const GUI_DIR = join(PKG_ROOT, "gui");
const SCHEMA_PATH = join(
  PKG_ROOT,
  "node_modules",
  "@opencode",
  "plugin",
  "gui-experimental",
  "plugin.schema.json",
);

function createSignal<T extends unknown[] = []>() {
  const listeners = new Set<(...args: T) => void>();
  return {
    Connect(fn: (...args: T) => void) {
      listeners.add(fn);
      return {
        Disconnect() {
          listeners.delete(fn);
        },
      };
    },
    Fire(...args: T) {
      for (const fn of [...listeners]) {
        fn(...args);
      }
    },
    _listenerCount() {
      return listeners.size;
    },
  };
}

function createUiMock() {
  const makeNode = (type: string) => (...args: unknown[]) => ({ type, args });
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        return makeNode(prop);
      },
    },
  );
}

type MockUiNode = { type: string; args: unknown[] };

function isMockUiNode(value: unknown): value is MockUiNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as MockUiNode).type === "string" &&
    Array.isArray((value as MockUiNode).args)
  );
}

function getNodeProps(node: MockUiNode): Record<string, unknown> {
  for (const arg of node.args) {
    if (typeof arg === "object" && arg !== null && !Array.isArray(arg) && !isMockUiNode(arg)) {
      return arg as Record<string, unknown>;
    }
  }
  return {};
}

function collectUiNodes(
  root: unknown,
  predicate: (node: MockUiNode, props: Record<string, unknown>) => boolean,
): MockUiNode[] {
  const results: MockUiNode[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isMockUiNode(value)) return;
    const props = getNodeProps(value);
    if (predicate(value, props)) {
      results.push(value);
    }
    for (const arg of value.args) {
      visit(arg);
    }
  };
  visit(root);
  return results;
}

function findUiNode(
  root: unknown,
  predicate: (node: MockUiNode, props: Record<string, unknown>) => boolean,
): MockUiNode | undefined {
  return collectUiNodes(root, predicate)[0];
}

function loadGuiCommonJs(entryPath: string, mocks: Record<string, unknown>) {
  const cache = new Map<string, { exports: unknown }>();
  const guiRoot = resolve(GUI_DIR);

  function load(filePath: string): unknown {
    const abs = resolve(filePath);
    const cached = cache.get(abs);
    if (cached) return cached.exports;

    const code = readFileSync(abs, "utf8");
    const mod = { exports: {} as Record<string, unknown> };
    cache.set(abs, mod);

    const localRequire = (spec: string): unknown => {
      if (spec in mocks) return mocks[spec];
      if (spec.startsWith("./")) {
        const target = resolve(dirname(abs), spec);
        if (!target.startsWith(guiRoot)) {
          throw new Error(`Disallowed parent traversal require: ${spec}`);
        }
        return load(target);
      }
      throw new Error(`Unexpected require in gui module (${abs}): ${spec}`);
    };

    const fn = new Function("require", "module", "exports", "__filename", "__dirname", code);
    fn(localRequire, mod, mod.exports, abs, dirname(abs));
    return mod.exports;
  }

  return load(entryPath);
}

function createMockContribution() {
  let refreshes = 0;
  return {
    Refresh() {
      refreshes++;
    },
    _refreshes() {
      return refreshes;
    },
  };
}

function createMockWindowContext(options: {
  session?: { id: string; directory: string } | null;
  rpcHandler: (pluginId: string, method: string, input: Record<string, unknown>) => Promise<unknown>;
  embedAvailable?: () => boolean;
  serverLive?: () => boolean;
}) {
  let currentSession = options.session ?? null;
  let embedsAvailable = options.embedAvailable ? options.embedAvailable() : true;
  let serverLive = options.serverLive ? options.serverLive() : true;

  const storeValues = new Map<string, unknown>();
  const storeSignals = new Map<string, ReturnType<typeof createSignal<[]>>>();
  const eventSignals = new Map<string, ReturnType<typeof createSignal<[unknown]>>>();

  const serverConnected = createSignal<[boolean]>();
  const routedChanged = createSignal<[unknown]>();
  const routeChanged = createSignal<[unknown]>();
  const tabsChanged = createSignal<[]>();
  const themeChanged = createSignal<[]>();
  const embedsChanged = createSignal<[]>();
  const disposing = createSignal<[]>();

  const panels: Array<Record<string, any>> = [];
  const panelContribs: Array<ReturnType<typeof createMockContribution>> = [];
  const settingsPages: Array<Record<string, any>> = [];
  const titlebarItems: Array<Record<string, any>> = [];
  const composerPills: Array<Record<string, any>> = [];
  const slots: Array<Record<string, any>> = [];
  const menuItems: Array<Record<string, any>> = [];
  const commands: Array<Record<string, any>> = [];
  const dialogs: Array<Record<string, any>> = [];
  const popovers: Array<Record<string, any>> = [];

  const hiddenPanels: Array<{ id: string; opts?: unknown }> = [];
  const openedPanels: Array<{ id: string; opts?: unknown }> = [];
  const toasts: Array<unknown> = [];
  const embedCreateCalls: Array<unknown> = [];
  const embedNavigateCalls: Array<unknown[]> = [];
  const embedReloadCalls: Array<unknown[]> = [];
  const browserPrepareCalls: number[] = [];

  const services: Record<string, unknown> = {
    App: {
      RouteChanged: routeChanged,
    },
    Sessions: {
      Routed: () => currentSession,
      RoutedChanged: routedChanged,
    },
    Server: {
      Connected: serverConnected,
      IsLive: () => serverLive,
      OnEvent(name: string) {
        let sig = eventSignals.get(name);
        if (!sig) {
          sig = createSignal<[unknown]>();
          eventSignals.set(name, sig);
        }
        return sig;
      },
      async RpcAsync(pluginId: string, method: string, input: Record<string, unknown>) {
        return options.rpcHandler(pluginId, method, input);
      },
    },
    Servers: {
      Current: () => "local",
    },
    Store: {
      Value(name: string, initial: unknown) {
        if (!storeValues.has(name)) {
          storeValues.set(name, initial);
        }
        let sig = storeSignals.get(name);
        if (!sig) {
          sig = createSignal<[]>();
          storeSignals.set(name, sig);
        }
        return {
          Get: () => storeValues.get(name),
          Set: (val: unknown) => {
            storeValues.set(name, val);
            sig!.Fire();
          },
          Changed: sig,
        };
      },
    },
    Toast: {
      Show: (msg: unknown) => toasts.push(msg),
      Error: (msg: unknown) => toasts.push(msg),
    },
    Dialog: {
      Open: () => {},
      Close: () => {},
      ConfirmAsync: async () => false,
    },
    Popover: {
      Toggle: () => {},
      Close: () => {},
    },
    Tabs: {
      Open: () => {},
      Changed: tabsChanged,
    },
    Layout: {
      PanelState: () => "closed",
      SideWidth: () => 520,
      OpenPanel: (id: string, opts?: unknown) => openedPanels.push({ id, opts }),
      HidePanel: (id: string, opts?: unknown) => hiddenPanels.push({ id, opts }),
      OpenSettings: () => {},
    },
    Theme: {
      Changed: themeChanged,
      IsDark: () => true,
      Font: () => "sans-serif",
      Resolve: () => ({}),
    },
    System: {
      OpenExternal: () => {},
    },
    Embeds: {
      Available: () => embedsAvailable,
      Changed: embedsChanged,
      CreateAsync: async (opts: unknown) => {
        embedCreateCalls.push(opts);
        return "embed_1";
      },
      Navigate: (...args: unknown[]) => {
        embedNavigateCalls.push(args);
      },
      PostMessage: () => {},
      Reload: (...args: unknown[]) => {
        embedReloadCalls.push(args);
      },
      Close: () => {},
      State: () => ({
        status: "ready",
        url: "http://127.0.0.1:43123/",
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      }),
      Message: createSignal<[unknown]>(),
    },
    Browser: {
      Engine: () => "webview",
      Prepare: async () => {
        browserPrepareCalls.push(Date.now());
        return true;
      },
    },
  };

  const ctx = {
    GetService(name: string) {
      if (!(name in services)) {
        throw new Error(`Unknown service: ${name}`);
      }
      return services[name];
    },
    CreateSignal: () => createSignal(),
    CreateEditor: (initial = "") => {
      let text = String(initial ?? "");
      const changed = createSignal<[]>();
      return {
        Text: () => text,
        SetText: (val: unknown) => {
          text = String(val ?? "");
          changed.Fire();
        },
        Value: () => text,
        SetValue: (val: unknown) => {
          text = String(val ?? "");
          changed.Fire();
        },
        Clear: () => {
          text = "";
          changed.Fire();
        },
        Focus: () => {},
        Changed: changed,
      };
    },
    Disposing: disposing,
    AddPanel(def: Record<string, any>) {
      panels.push(def);
      const contrib = createMockContribution();
      panelContribs.push(contrib);
      return contrib;
    },
    AddSettingsPage(def: Record<string, any>) {
      settingsPages.push(def);
      return createMockContribution();
    },
    AddTitlebarItem(def: Record<string, any>) {
      titlebarItems.push(def);
      return createMockContribution();
    },
    AddComposerPill(def: Record<string, any>) {
      composerPills.push(def);
      return createMockContribution();
    },
    AddSlot(def: Record<string, any>) {
      slots.push(def);
      return createMockContribution();
    },
    AddMenuItem(def: Record<string, any>) {
      menuItems.push(def);
      return createMockContribution();
    },
    AddCommand(def: Record<string, any>) {
      commands.push(def);
      return createMockContribution();
    },
    AddDialog(def: Record<string, any>) {
      dialogs.push(def);
      return createMockContribution();
    },
    AddPopover(def: Record<string, any>) {
      popovers.push(def);
      return createMockContribution();
    },
  };

  return {
    ctx,
    panels,
    panelContribs,
    settingsPages,
    titlebarItems,
    composerPills,
    slots,
    menuItems,
    commands,
    dialogs,
    popovers,
    eventSignals,
    hiddenPanels,
    openedPanels,
    toasts,
    embedCreateCalls,
    embedNavigateCalls,
    embedReloadCalls,
    browserPrepareCalls,
    routeChanged,
    disposing,
    serverConnected,
    storeValues,
    storeSignals,
    setServerLive(value: boolean) {
      serverLive = value;
      serverConnected.Fire(value);
    },
    setEmbedsAvailable(value: boolean) {
      embedsAvailable = value;
      embedsChanged.Fire();
    },
    setSession(session: { id: string; directory: string } | null) {
      currentSession = session;
      routedChanged.Fire(session);
    },
  };
}

function flushMicrotasks(ticks = 20) {
  return (async () => {
    for (let i = 0; i < ticks; i++) {
      await Promise.resolve();
    }
  })();
}

describe("OpenCode v2 GUI experimental plugin (Psychoscript)", () => {
  test("COLONY_RPC_DEF exposes Standard Schema v1 validators for all methods and events", () => {
    expect(COLONY_RPC_DEF.id).toBe("local.opencode-colony");

    for (const [name, method] of Object.entries(COLONY_RPC_DEF.methods)) {
      expect(method.input["~standard"].version).toBe(1);
      expect(method.output["~standard"].version).toBe(1);
      if (name === "getColonySnapshot" || name === "listColonies" || name === "getBoardInfo") {
        const res = method.input["~standard"].validate(undefined);
        expect("value" in res).toBe(true);
      }
    }

    const eventSchema = COLONY_RPC_DEF.events.changed.schema;
    expect(eventSchema["~standard"].version).toBe(1);
    expect("value" in eventSchema["~standard"].validate({ colonyId: "sw_1", reason: "board_post" })).toBe(true);
    expect("issues" in eventSchema["~standard"].validate({ invalid: true })).toBe(true);
  });

  test("package.json ./gui-experimental exports ./gui/plugin.toml and legacy CJS bundle is removed", () => {
    const pkg = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf8"));
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml");
    expect(existsSync(join(PKG_ROOT, "dist", "gui-experimental.cjs"))).toBe(false);
  });

  test("gui/plugin.toml parses cleanly and conforms to plugin.schema.json", () => {
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));
    const manifest = Bun.TOML.parse(readFileSync(join(GUI_DIR, "plugin.toml"), "utf8")) as Record<
      string,
      any
    >;

    const allowedKeys = new Set(Object.keys(schema.properties));
    for (const key of Object.keys(manifest)) {
      expect(allowedKeys.has(key)).toBe(true);
    }

    for (const req of schema.required as string[]) {
      expect(manifest[req]).toBeDefined();
    }

    expect(manifest.id).toBe("opencode-colony");
    expect(new RegExp(schema.properties.id.pattern).test(manifest.id)).toBe(true);
    expect(typeof manifest.name).toBe("string");
    expect(new RegExp(schema.properties.version.pattern).test(manifest.version)).toBe(true);
    expect(manifest.contract).toBe("1.22");
    expect(new RegExp(schema.properties.contract.pattern).test(manifest.contract)).toBe(true);
    expect(manifest.entry).toBe("init.js");
    expect(existsSync(join(GUI_DIR, manifest.entry))).toBe(true);

    const capEnum = new Set(schema.properties.capabilities.items.enum as string[]);
    expect(Array.isArray(manifest.capabilities)).toBe(true);
    expect(manifest.capabilities).toContain("server-rpc");
    expect(manifest.capabilities).toContain("embeds");
    for (const cap of manifest.capabilities as string[]) {
      expect(capEnum.has(cap)).toBe(true);
    }

    expect(Array.isArray(manifest.stores)).toBe(true);
    expect(manifest.stores).toContainEqual({ name: "settings", scope: "global" });

    const stateMod = loadGuiCommonJs(join(GUI_DIR, "state.js"), {}) as {
      SETTINGS_ENTRIES: Array<{ id: string; title: string; description: string; keywords: string }>;
    };
    expect(stateMod.SETTINGS_ENTRIES).toHaveLength(11);
    expect(Array.isArray(manifest.settings_search)).toBe(true);
    expect(manifest.settings_search).toHaveLength(11);
    expect(manifest.settings_search.map((e: { id: string }) => e.id)).toEqual(
      stateMod.SETTINGS_ENTRIES.map((e) => e.id),
    );
    for (const entry of manifest.settings_search as Array<Record<string, unknown>>) {
      expect(entry.page).toBe("colony-board");
      expect(typeof entry.title).toBe("string");
    }
  });

  test("all gui/*.js files obey static safety, confinement, and no-emoji-tofu rules, and bundle colony.svg", () => {
    const jsFiles = readdirSync(GUI_DIR).filter((f) => f.endsWith(".js"));
    expect(jsFiles.length).toBeGreaterThan(0);

    const iconPath = join(GUI_DIR, "icons", "colony.svg");
    expect(existsSync(iconPath)).toBe(true);
    const svg = readFileSync(iconPath, "utf8");
    expect(svg).toContain('viewBox="0 0 16 16"');
    expect(svg).toContain("currentColor");
    expect(svg).not.toMatch(/<script|foreignObject|xlink:href|href\s*=\s*["']https?:/i);

    const emojiRe = /[\u{1F300}-\u{1FAFF}\u2600-\u26FF\u2700-\u27BF]/gu;
    for (const file of jsFiles) {
      const code = readFileSync(join(GUI_DIR, file), "utf8");
      expect(code).not.toMatch(/require\(\s*["']node:/);
      expect(code).not.toMatch(/from\s+["']node:/);
      expect(code).not.toContain("solid-js");
      expect(code).not.toContain('"effect"');
      expect(code).not.toContain("'effect'");
      expect(code).not.toContain("better-sqlite3");
      expect(code).not.toMatch(/require\(\s*["']\.\.\//);
      const matches = (code.match(emojiRe) ?? []).filter((ch) => ch !== "✓" && ch !== "✗");
      expect(matches).toEqual([]);
    }
  });

  test("gui/init.js registers all contributions, handles live snapshots, fallback rendering, and session exit", async () => {
    const uiMock = createUiMock();
    let defineWindowFn: ((ctx: unknown) => void) | null = null;
    const pluginMock = {
      defineWindow(fn: (ctx: unknown) => void) {
        defineWindowFn = fn;
        return fn;
      },
    };

    const initExport = loadGuiCommonJs(join(GUI_DIR, "init.js"), {
      "@opencode/plugin": pluginMock,
      "@opencode/ui": uiMock,
    }) as (ctx: unknown) => void;

    expect(typeof defineWindowFn).toBe("function");
    expect(initExport).toBe(defineWindowFn);

    const liveSnapshot = {
      colony: {
        id: "sw_1",
        title: "Test Colony",
        status: "running",
      },
      boardUrl: "http://127.0.0.1:43123/",
      members: [
        {
          handle: "@worker-1",
          role: "worker",
          state: "working",
          model: "openai/gpt-5",
          owned_globs: ["src/**"],
          session_id: "ses_1",
        },
      ],
      board_posts: [
        {
          seq: 1,
          author: "@worker-1",
          body: "Working on task",
          created_at: Date.now(),
          mentions: [],
        },
      ],
      file_locks: [],
    };

    const harness = createMockWindowContext({
      session: { id: "ses_1", directory: "/tmp/test-repo" },
      rpcHandler: async (pluginId, method) => {
        expect(pluginId).toBe("local.opencode-colony");
        if (method === "listColonies") {
          return {
            ok: true,
            json: {
              output: {
                colonies: [{ id: "sw_1", title: "Test Colony", status: "running" }],
              },
            },
          };
        }
        if (method === "getColonySnapshot") {
          return {
            ok: true,
            json: { output: liveSnapshot },
          };
        }
        if (method === "getRoleConfig") {
          return {
            ok: true,
            json: { output: { autoSpawnVerifier: true, roles: {} } },
          };
        }
        return { ok: true, json: { output: {} } };
      },
    });

    try {
      initExport(harness.ctx);
      await flushMicrotasks();

      // Verify all contribution counts & IDs
      expect(harness.panels).toHaveLength(1);
      expect(harness.panels[0]!.id).toBe("colony");

      expect(harness.settingsPages).toHaveLength(1);
      expect(harness.settingsPages[0]!.id).toBe("colony-board");

      expect(harness.titlebarItems).toHaveLength(1);
      expect(harness.titlebarItems[0]!.id).toBe("colony-open");

      expect(harness.composerPills).toHaveLength(1);
      expect(harness.composerPills[0]!.id).toBe("colony-composer-pill");

      expect(harness.slots).toHaveLength(1);
      expect(harness.slots[0]!.at).toBe("window.bottom");

      expect(harness.menuItems).toHaveLength(1);
      expect(harness.menuItems[0]!.menu).toBe("session.panel");
      expect(harness.menuItems[0]!.id).toBe("open-colony");

      expect(harness.commands.map((c) => c.id)).toEqual([
        "open",
        "settings",
        "setup-models",
        "exit-session",
        "uninstall",
      ]);

      expect(harness.dialogs.map((d) => d.id)).toEqual([
        "colony-onboarding",
        "colony-control",
        "colony-uninstall",
      ]);

      expect(harness.popovers).toEqual([]);

      // Verify Server.OnEvent subscriptions
      expect(harness.eventSignals.has("rpc.local.opencode-colony.changed")).toBe(true);
      expect(harness.eventSignals.has("session.tool.success")).toBe(true);

      // Verify live snapshot UI surfaces use bundled colony icon and clean labels
      const titlebar = harness.titlebarItems[0]!.show();
      expect(titlebar).toBeDefined();
      expect(titlebar.icon).toBe("colony");
      expect(titlebar.label).toContain("Colony: Buzzing (");
      expect(titlebar.label).not.toContain("🐝");
      expect(titlebar.title).toContain(titlebar.label);

      const pill = harness.composerPills[0]!.show({ directory: "/tmp/test-repo" });
      expect(pill).toBeDefined();
      expect(pill.icon).toBe("colony");
      expect(pill.label).toBe("Colony: Buzzing");

      const panel = harness.panels[0]!;
      expect(panel.icon).toBe("colony");
      expect(panel.enabled("ses_1")).toBe(true);
      expect(harness.settingsPages[0]!.icon).toBe("colony");
      expect(harness.menuItems[0]!.icon).toBe("colony");

      const mockView = {
        Handler: (fn: (...args: unknown[]) => unknown) => fn,
      };
      const panelTreeEmbed = panel.render(mockView);
      expect(panelTreeEmbed).toBeTruthy();
      expect(typeof panelTreeEmbed).toBe("object");

      // Native fallback when Embeds.Available() returns false
      harness.setEmbedsAvailable(false);
      const panelTreeFallback = panel.render(mockView);
      expect(panelTreeFallback).toBeTruthy();
      expect(typeof panelTreeFallback).toBe("object");

      // SettingsPage renders a valid node tree
      const settingsTree = harness.settingsPages[0]!.render(mockView);
      expect(settingsTree).toBeTruthy();
      expect(typeof settingsTree).toBe("object");

      // Control dialog renders Complete Colony action while running
      const controlDialogDef = harness.dialogs.find((d) => d.id === "colony-control")!;
      const controlTree = JSON.stringify(controlDialogDef.render(mockView));
      expect(controlTree).toContain("Complete Colony");

      // Firing nested session_exited clears session UI and hides panel
      harness.eventSignals.get("rpc.local.opencode-colony.changed")!.Fire({
        data: { data: { reason: "session_exited", colonyId: "sw_1", handle: "ses_1" } },
      });

      expect(harness.hiddenPanels).toContainEqual({ id: "colony", opts: { sessionId: "ses_1" } });
      expect(harness.titlebarItems[0]!.show()).toBeUndefined();
      expect(harness.composerPills[0]!.show({ directory: "/tmp/test-repo" })).toBeUndefined();
      expect(panel.enabled("ses_1")).toBe(false);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("showWhenIdle defaults to false, shows Colony: Idle when enabled, and gates startup RPC on Server.IsLive()", async () => {
    const uiMock = createUiMock();
    const pluginMock = {
      defineWindow(fn: (ctx: unknown) => void) {
        return fn;
      },
    };
    const initExport = loadGuiCommonJs(join(GUI_DIR, "init.js"), {
      "@opencode/plugin": pluginMock,
      "@opencode/ui": uiMock,
    }) as (ctx: unknown) => void;

    let rpcCalls = 0;
    const harness = createMockWindowContext({
      session: { id: "ses_idle", directory: "/tmp/test-repo" },
      serverLive: () => false,
      rpcHandler: async (_pluginId, method) => {
        rpcCalls += 1;
        if (method === "listColonies") {
          return { ok: true, json: { output: { colonies: [] } } };
        }
        return { ok: true, json: { output: { colony: null } } };
      },
    });

    try {
      initExport(harness.ctx);
      await flushMicrotasks();

      // Server.IsLive() === false skips noisy startup RPC calls
      expect(rpcCalls).toBe(0);

      // showWhenIdle defaults to false -> hidden when idle
      expect(harness.titlebarItems[0]!.show()).toBeUndefined();

      // Turning showWhenIdle ON renders subtle Colony: Idle pill with colony icon
      const prev = harness.storeValues.get("settings") as Record<string, unknown>;
      harness.storeValues.set("settings", { ...prev, showWhenIdle: true });
      harness.storeSignals.get("settings")!.Fire();

      const idlePill = harness.titlebarItems[0]!.show();
      expect(idlePill).toEqual({
        icon: "colony",
        label: "Colony: Idle",
        title: "Open Colony Control",
        pressed: false,
      });

      // Connecting server triggers refresh cleanly
      harness.setServerLive(true);
      await flushMicrotasks();
      expect(rpcCalls).toBeGreaterThan(0);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("inline searchable model picker expands inside colony-control, selects a model, and enables Apply Changes", async () => {
    const uiMock = createUiMock();
    const pluginMock = {
      defineWindow(fn: (ctx: unknown) => void) {
        return fn;
      },
    };
    const initExport = loadGuiCommonJs(join(GUI_DIR, "init.js"), {
      "@opencode/plugin": pluginMock,
      "@opencode/ui": uiMock,
    }) as (ctx: unknown) => void;

    const harness = createMockWindowContext({
      session: { id: "ses_picker", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method) => {
        if (method === "listColonies") {
          return {
            ok: true,
            json: {
              output: {
                colonies: [{ id: "sw_1", title: "Picker Colony", status: "running" }],
              },
            },
          };
        }
        if (method === "getColonySnapshot") {
          return {
            ok: true,
            json: {
              output: {
                colony: { id: "sw_1", title: "Picker Colony", status: "running" },
                boardUrl: "http://127.0.0.1:43123/",
                members: [],
                board_posts: [],
                file_locks: [],
              },
            },
          };
        }
        if (method === "getRoleConfig") {
          return {
            ok: true,
            json: {
              output: {
                autoSpawnVerifier: true,
                roleModels: {
                  coordinator: "opencode-go/deepseek-v4.1-flash#high",
                  worker: "opencode-go/muse-ember-1.1#max",
                },
                models: [
                  {
                    providerID: "opencode-go",
                    id: "deepseek-v4.1-flash",
                    variants: ["high", "max"],
                  },
                  {
                    providerID: "opencode-go",
                    id: "muse-ember-1.1",
                    variants: ["max"],
                  },
                ],
              },
            },
          };
        }
        return { ok: true, json: { output: {} } };
      },
    });

    try {
      initExport(harness.ctx);
      await flushMicrotasks();

      expect(harness.popovers).toEqual([]);

      // Open colony-control via the composer pill and wait for getRoleConfig to load
      harness.composerPills[0]!.run({ directory: "/tmp/test-repo" });
      await flushMicrotasks();

      const controlDialogDef = harness.dialogs.find((d) => d.id === "colony-control")!;
      const mockView = {
        Handler: (fn: (...args: unknown[]) => unknown) => fn,
      };

      const initialTree = controlDialogDef.render(mockView);
      const coordinatorTrigger = findUiNode(
        initialTree,
        (node, props) => node.type === "button" && props.key === "control-role-select-coordinator",
      );
      expect(coordinatorTrigger).toBeDefined();
      const triggerProps = getNodeProps(coordinatorTrigger!);
      expect(typeof triggerProps.onPress).toBe("function");
      (triggerProps.onPress as () => void)();

      // Re-render and verify inline search input and option nodes appear
      const expandedTree = controlDialogDef.render(mockView);
      const searchField = findUiNode(
        expandedTree,
        (_node, props) => props.key === "control-role-select-coordinator-search",
      );
      expect(searchField).toBeDefined();

      const options = collectUiNodes(expandedTree, (node) => node.type === "option");
      expect(options.length).toBeGreaterThan(1);

      const targetOption =
        options.find((opt) => JSON.stringify(opt).includes("deepseek-v4.1-flash#max")) ??
        options.find((opt) => JSON.stringify(opt).includes("max") && JSON.stringify(opt).includes("deepseek-v4.1-flash")) ??
        options.find((opt) => getNodeProps(opt).selected !== true);
      expect(targetOption).toBeDefined();
      const optProps = getNodeProps(targetOption!);
      expect(typeof optProps.onPress).toBe("function");
      (optProps.onPress as () => void)();

      // Re-render and verify picker collapsed and Apply Changes is enabled
      const collapsedTree = controlDialogDef.render(mockView);
      const searchAfterSelect = findUiNode(
        collapsedTree,
        (_node, props) => props.key === "control-role-select-coordinator-search",
      );
      expect(searchAfterSelect).toBeUndefined();

      const applyButton = findUiNode(
        collapsedTree,
        (node, props) =>
          node.type === "button" &&
          (props.text === "Apply Changes" || JSON.stringify(node).includes("Apply Changes")),
      );
      expect(applyButton).toBeDefined();
      expect(getNodeProps(applyButton!).disabled).toBe(false);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("skips listColonies when session is null and does not immediately retry queued refresh after rpc.unavailable", async () => {
    const uiMock = createUiMock();
    const pluginMock = {
      defineWindow(fn: (ctx: unknown) => void) {
        return fn;
      },
    };
    const initExport = loadGuiCommonJs(join(GUI_DIR, "init.js"), {
      "@opencode/plugin": pluginMock,
      "@opencode/ui": uiMock,
    }) as (ctx: unknown) => void;

    // Case 1: null session skips listColonies completely
    let nullSessionRpcCalls = 0;
    const nullHarness = createMockWindowContext({
      session: null,
      rpcHandler: async () => {
        nullSessionRpcCalls += 1;
        return { ok: true, json: { output: { colonies: [] } } };
      },
    });

    try {
      initExport(nullHarness.ctx);
      await flushMicrotasks();
      expect(nullSessionRpcCalls).toBe(0);
    } finally {
      nullHarness.disposing.Fire();
    }

    // Case 2: queued refresh during in-flight rpc.unavailable does not immediately fire a second call
    let listColoniesCalls = 0;
    let resolveFirstCall: ((value: unknown) => void) | null = null;
    const backoffHarness = createMockWindowContext({
      session: { id: "ses_backoff", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method) => {
        if (method === "listColonies") {
          listColoniesCalls += 1;
          return new Promise((resolve) => {
            resolveFirstCall = resolve;
          });
        }
        return { ok: true, json: { output: {} } };
      },
    });

    try {
      initExport(backoffHarness.ctx);
      await flushMicrotasks();
      expect(listColoniesCalls).toBe(1);
      expect(resolveFirstCall).not.toBeNull();

      // Queue a second refresh while the first listColonies request is still in flight
      backoffHarness.eventSignals.get("session.tool.success")!.Fire({ data: { sessionID: "ses_backoff" } });
      await flushMicrotasks();
      expect(listColoniesCalls).toBe(1);

      // Resolve first call with rpc.unavailable; finally must respect backoff and NOT immediately fire a 2nd call
      resolveFirstCall!({ ok: false, status: 400, json: { type: "rpc.unavailable" } });
      await flushMicrotasks();
      expect(listColoniesCalls).toBe(1);
    } finally {
      backoffHarness.disposing.Fire();
    }
  });

  test("panel open prepares browser, create uses Layout.SideWidth x 640 and refreshes, and refresh navigates without Reload", async () => {
    const uiMock = createUiMock();
    const pluginMock = {
      defineWindow(fn: (ctx: unknown) => void) {
        return fn;
      },
    };
    const initExport = loadGuiCommonJs(join(GUI_DIR, "init.js"), {
      "@opencode/plugin": pluginMock,
      "@opencode/ui": uiMock,
    }) as (ctx: unknown) => void;

    const harness = createMockWindowContext({
      session: { id: "ses_panel", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method) => {
        if (method === "listColonies") {
          return {
            ok: true,
            json: {
              output: {
                colonies: [{ id: "sw_1", title: "Panel Colony", status: "running" }],
              },
            },
          };
        }
        if (method === "getColonySnapshot") {
          return {
            ok: true,
            json: {
              output: {
                colony: { id: "sw_1", title: "Panel Colony", status: "running" },
                boardUrl: "http://127.0.0.1:43123/",
                members: [],
                board_posts: [],
                file_locks: [],
              },
            },
          };
        }
        return { ok: true, json: { output: {} } };
      },
    });

    try {
      initExport(harness.ctx);
      await flushMicrotasks();

      const openCmd = harness.commands.find((c) => c.id === "open")!;
      expect(openCmd).toBeDefined();
      openCmd.run();
      await flushMicrotasks();
      expect(harness.browserPrepareCalls.length).toBeGreaterThanOrEqual(1);

      const panel = harness.panels[0]!;
      const panelContrib = harness.panelContribs[0]!;
      const mockView = {
        Handler: (fn: (...args: unknown[]) => unknown) => fn,
      };
      const refreshesBeforeCreate = panelContrib._refreshes();

      const initialTree = panel.render(mockView);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCreateCalls[0]).toMatchObject({ width: 520, height: 640 });

      await flushMicrotasks();
      expect(panelContrib._refreshes()).toBeGreaterThan(refreshesBeforeCreate);

      const refreshButton = findUiNode(
        initialTree,
        (node, props) => node.type === "button" && props.key === "colony-refresh",
      );
      expect(refreshButton).toBeDefined();
      const refreshProps = getNodeProps(refreshButton!);
      expect(typeof refreshProps.onPress).toBe("function");

      const navigatesBeforeRefresh = harness.embedNavigateCalls.length;
      const reloadsBeforeRefresh = harness.embedReloadCalls.length;
      (refreshProps.onPress as () => void)();
      panel.render(mockView);

      expect(harness.embedNavigateCalls.length).toBe(navigatesBeforeRefresh + 1);
      expect(harness.embedReloadCalls.length).toBe(reloadsBeforeRefresh);
    } finally {
      harness.disposing.Fire();
    }
  });
});
