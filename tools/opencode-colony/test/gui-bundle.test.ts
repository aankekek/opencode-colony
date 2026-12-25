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
  const tabsChanged = createSignal<[]>();
  const themeChanged = createSignal<[]>();
  const embedsChanged = createSignal<[]>();
  const disposing = createSignal<[]>();

  const panels: Array<Record<string, any>> = [];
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

  const services: Record<string, unknown> = {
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
      CreateAsync: async () => ({ id: "embed_1" }),
      Navigate: () => {},
      PostMessage: () => {},
      Reload: () => {},
      Close: () => {},
      State: () => "ready",
      Message: createSignal<[unknown]>(),
    },
    Browser: {
      Engine: () => "webview",
      Prepare: async () => true,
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
    CreateEditor: () => ({
      Value: () => "",
      SetValue: () => {},
      Clear: () => {},
      Focus: () => {},
      Changed: createSignal<[]>(),
    }),
    Disposing: disposing,
    AddPanel(def: Record<string, any>) {
      panels.push(def);
      return createMockContribution();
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

      expect(harness.popovers.map((p) => p.id)).toEqual(["model-picker"]);

      // Verify Server.OnEvent subscriptions
      expect(harness.eventSignals.has("rpc.local.opencode-colony.changed")).toBe(true);
      expect(harness.eventSignals.has("session.tool.success")).toBe(true);

      // Verify live snapshot UI surfaces use bundled colony icon and clean labels
      const titlebar = harness.titlebarItems[0]!.show();
      expect(titlebar).toBeDefined();
      expect(titlebar.icon).toBe("colony");
      expect(titlebar.label).toContain("Colony: Buzzing (");
      expect(titlebar.label).not.toContain("🐝");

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
});
