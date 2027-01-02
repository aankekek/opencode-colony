import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COLONY_RPC_DEF } from "../src/bridge/rpc.js";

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
  requestHandler?: (method: string, path: string, body: unknown, opts?: Record<string, unknown>) => Promise<unknown>;
  embedAvailable?: () => boolean;
  serverLive?: () => boolean;
  sideWidth?: number;
  rejectOpenPanelPane?: boolean;
  turnsBySession?: Record<string, Array<{ role: string; messageId: string }>>;
  embedCreateAsync?: (opts: unknown) => Promise<string>;
}) {
  let currentSession = options.session ?? null;
  let embedsAvailable = options.embedAvailable ? options.embedAvailable() : true;
  let serverLive = options.serverLive ? options.serverLive() : true;
  let sideWidth = options.sideWidth ?? 520;
  let rejectOpenPanelPane = options.rejectOpenPanelPane ?? false;
  let panelState: "closed" | "listed" | "selected" | "visible" = "closed";
  let currentRoute: { kind: string; sessionId?: string } | null = options.session
    ? { kind: "session", sessionId: options.session.id }
    : null;

  const storeValues = new Map<string, unknown>();
  const storeSignals = new Map<string, ReturnType<typeof createSignal<[]>>>();
  const eventSignals = new Map<string, ReturnType<typeof createSignal<[unknown]>>>();
  const turnsBySession = new Map<string, Array<{ role: string; messageId: string }>>(
    Object.entries(options.turnsBySession ?? {}),
  );

  const serverConnected = createSignal<[boolean]>();
  const routedChanged = createSignal<[unknown]>();
  const routeChanged = createSignal<[unknown]>();
  const tabsChanged = createSignal<[]>();
  const themeChanged = createSignal<[]>();
  const embedsChanged = createSignal<[string?]>();
  const timelineChanged = createSignal<[]>();
  const disposing = createSignal<[]>();

  const panels: Array<Record<string, any>> = [];
  const panelContribs: Array<ReturnType<typeof createMockContribution>> = [];
  const settingsPages: Array<Record<string, any>> = [];
  const settingsContribs: Array<ReturnType<typeof createMockContribution>> = [];
  const titlebarItems: Array<Record<string, any>> = [];
  const titlebarContribs: Array<ReturnType<typeof createMockContribution>> = [];
  const composerPills: Array<Record<string, any>> = [];
  const slots: Array<Record<string, any>> = [];
  const slotContribs: Array<ReturnType<typeof createMockContribution>> = [];
  const menuItems: Array<Record<string, any>> = [];
  const linkHandlers: Array<Record<string, any>> = [];
  const commands: Array<Record<string, any>> = [];
  const dialogs: Array<Record<string, any>> = [];
  const popovers: Array<Record<string, any>> = [];

  const hiddenPanels: Array<{ id: string; opts?: unknown }> = [];
  const closedPanels: Array<{ id: string; opts?: unknown }> = [];
  const openedPanels: Array<{ id: string; opts?: unknown }> = [];
  const openedSettingsPages: Array<string | undefined> = [];
  const resizedSideWidths: number[] = [];
  const toasts: Array<unknown> = [];
  const embedCreateCalls: Array<unknown> = [];
  const embedCloseCalls: unknown[] = [];
  const embedNavigateCalls: Array<unknown[]> = [];
  const embedReloadCalls: Array<unknown[]> = [];
  const embedStateById = new Map<string, Record<string, unknown>>();
  const browserPrepareCalls: number[] = [];

  const services: Record<string, unknown> = {
    App: {
      Route: () => currentRoute ?? { kind: currentSession ? "session" : "home", sessionId: currentSession?.id },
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
      ...(options.requestHandler
        ? {
            async RequestAsync(method: string, path: string, body?: unknown, opts?: Record<string, unknown>) {
              return options.requestHandler!(method, path, body, opts);
            },
          }
        : {}),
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
      PanelState: () => panelState,
      SideWidth: () => sideWidth,
      ResizeSide: (width: number) => {
        resizedSideWidths.push(width);
        sideWidth = width;
      },
      OpenPanel: (id: string, opts?: unknown) => {
        openedPanels.push({ id, opts });
        if (rejectOpenPanelPane && opts && typeof opts === "object" && "pane" in opts) {
          throw new Error("pane option not supported");
        }
        panelState = "visible";
      },
      ClosePanel: (id: string, opts?: unknown) => {
        closedPanels.push({ id, opts });
        panelState = "closed";
      },
      HidePanel: (id: string, opts?: unknown) => hiddenPanels.push({ id, opts }),
      OpenSettings: (pageId?: string) => {
        openedSettingsPages.push(pageId);
      },
    },
    Timeline: {
      Turns: (sessionId: string) => turnsBySession.get(sessionId) ?? [],
      Changed: timelineChanged,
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
        if (options.embedCreateAsync) {
          return options.embedCreateAsync(opts);
        }
        return "embed_1";
      },
      Navigate: (...args: unknown[]) => {
        embedNavigateCalls.push(args);
      },
      PostMessage: () => {},
      Reload: (...args: unknown[]) => {
        embedReloadCalls.push(args);
      },
      Close: (id: unknown) => {
        embedCloseCalls.push(id);
      },
      State: (id: unknown) =>
        embedStateById.get(String(id)) ?? {
          status: "ready",
          url: "http://127.0.0.1:43123/",
          title: "Colony Board",
          loading: false,
          canGoBack: false,
          canGoForward: false,
        },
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
      const contrib = createMockContribution();
      settingsContribs.push(contrib);
      return contrib;
    },
    AddTitlebarItem(def: Record<string, any>) {
      titlebarItems.push(def);
      const contrib = createMockContribution();
      titlebarContribs.push(contrib);
      return contrib;
    },
    AddComposerPill(def: Record<string, any>) {
      composerPills.push(def);
      return createMockContribution();
    },
    AddSlot(def: Record<string, any>) {
      slots.push(def);
      const contrib = createMockContribution();
      slotContribs.push(contrib);
      return contrib;
    },
    AddMenuItem(def: Record<string, any>) {
      menuItems.push(def);
      return createMockContribution();
    },
    AddLinkHandler(def: Record<string, any>) {
      linkHandlers.push(def);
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
    settingsContribs,
    titlebarItems,
    titlebarContribs,
    composerPills,
    slots,
    slotContribs,
    menuItems,
    linkHandlers,
    commands,
    dialogs,
    popovers,
    eventSignals,
    hiddenPanels,
    closedPanels,
    openedPanels,
    openedSettingsPages,
    resizedSideWidths,
    toasts,
    embedCreateCalls,
    embedCloseCalls,
    embedNavigateCalls,
    embedReloadCalls,
    browserPrepareCalls,
    routeChanged,
    timelineChanged,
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
    setRoute(route: { kind: string; sessionId?: string } | null) {
      currentRoute = route;
      routeChanged.Fire(route ?? { kind: currentSession ? "session" : "home" });
    },
    setTurns(sessionId: string, turns: Array<{ role: string; messageId: string }>) {
      turnsBySession.set(sessionId, turns);
      timelineChanged.Fire();
    },
    setRejectOpenPanelPane(value: boolean) {
      rejectOpenPanelPane = value;
    },
    setPanelState(state: "closed" | "listed" | "selected" | "visible") {
      panelState = state;
    },
    setSideWidth(width: number) {
      sideWidth = width;
    },
    setEmbedState(id: string, state: Record<string, unknown>) {
      embedStateById.set(id, state);
    },
    fireEmbedsChanged(id: string) {
      embedsChanged.Fire(id);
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
  test("panel ignores stale embed creation success and rejection after reset", async () => {
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const pending: Array<{ resolve: (id: string) => void; reject: (err: Error) => void }> = [];
    const harness = createMockWindowContext({
      session: { id: "ses_embed_gen", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method) => {
        if (method === "getColonySnapshot") return { ok: true, json: { output: {
          colony: { id: "sw_gen", title: "Generation", status: "running" }, members: [], board_posts: [], file_locks: [],
        } } };
        if (method === "getRoleConfig") return { ok: true, json: { output: { roleModels: {}, models: [] } } };
        return { ok: true, json: { output: {} } };
      },
      embedCreateAsync: () => new Promise<string>((resolve, reject) => pending.push({ resolve, reject })),
    });
    const state = {
      activeForThisSession: true, sidebarShow: true,
      snapshot: { colonyId: "sw_gen", title: "Generation", status: "running", boardUrl: "http://127.0.0.1:43123/a", members: [], posts: [], locks: [] },
      colonies: [{ id: "sw_gen", title: "Generation", status: "running" }], selectedColonyId: "sw_gen",
      boardUrl: "http://127.0.0.1:43123/a", sessionId: "ses_embed_gen", serverId: "local",
    };
    const { panelContrib, resetEmbed } = registerColonyPanel({
      ctx: harness.ctx, Embeds: harness.ctx.GetService("Embeds"), Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"), Tabs: harness.ctx.GetService("Tabs"), Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"), Dialog: harness.ctx.GetService("Dialog"), Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(), getState: () => state, onSelectColony: () => {}, onRefresh: () => {},
      onCompleteColony: async () => {}, onExitColonyMode: async () => {}, onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      panelContrib;
      harness.panels[0]!.render(view);
      expect(pending).toHaveLength(1);
      // Session B starts after reset while A is still pending.
      resetEmbed();
      state.sessionId = "ses_embed_b";
      state.boardUrl = "http://127.0.0.1:43123/b";
      state.snapshot.boardUrl = state.boardUrl;
      harness.panels[0]!.render(view);
      expect(pending).toHaveLength(2);
      pending[1]!.resolve("embed_b");
      await flushMicrotasks();
      pending[0]!.resolve("embed_a");
      await flushMicrotasks();
      expect(harness.embedCloseCalls).toContain("embed_a");
      state.boardUrl = "http://127.0.0.1:43123/c";
      state.snapshot.boardUrl = state.boardUrl;
      harness.panels[0]!.render(view);
      expect(harness.embedNavigateCalls.at(-1)?.[0]).toBe("embed_b");

      // A stale rejection must not clear B's creating flag or launch a duplicate.
      resetEmbed();
      state.sessionId = "ses_embed_c";
      state.boardUrl = "http://127.0.0.1:43123/d";
      state.snapshot.boardUrl = state.boardUrl;
      harness.panels[0]!.render(view);
      expect(pending).toHaveLength(3);
      resetEmbed();
      state.sessionId = "ses_embed_d";
      state.boardUrl = "http://127.0.0.1:43123/e";
      state.snapshot.boardUrl = state.boardUrl;
      harness.panels[0]!.render(view);
      expect(pending).toHaveLength(4);
      pending[2]!.reject(new Error("stale failure"));
      await flushMicrotasks();
      harness.panels[0]!.render(view);
      expect(pending).toHaveLength(4);
      pending[3]!.resolve("embed_d");
      await flushMicrotasks();
      expect(harness.embedCloseCalls).not.toContain("embed_d");
    } finally {
      harness.disposing.Fire();
    }
  });

  test("panel recovers from a host-closed embed via Retry Web View without looping CreateAsync", async () => {
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    let createCount = 0;
    const harness = createMockWindowContext({
      session: { id: "ses_closed", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => `embed_${++createCount}`,
    });
    const state = {
      activeForThisSession: true, sidebarShow: true,
      snapshot: { colonyId: "sw_closed", title: "Closed Embed", status: "running", boardUrl: "http://127.0.0.1:43123/a", members: [], posts: [], locks: [] },
      colonies: [{ id: "sw_closed", title: "Closed Embed", status: "running" }], selectedColonyId: "sw_closed",
      boardUrl: "http://127.0.0.1:43123/a", sessionId: "ses_closed", serverId: "local",
    };
    registerColonyPanel({
      ctx: harness.ctx, Embeds: harness.ctx.GetService("Embeds"), Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"), Tabs: harness.ctx.GetService("Tabs"), Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"), Dialog: harness.ctx.GetService("Dialog"), Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(), getState: () => state, onSelectColony: () => {}, onRefresh: () => {},
      onCompleteColony: async () => {}, onExitColonyMode: async () => {}, onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;

      // Initially the embed becomes ready and renders the embedded board.
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);
      const readyTree = panel.render(view);
      expect(
        findUiNode(readyTree, (node, props) => node.type === "embed" && props.key === "colony-board-embed"),
      ).toBeDefined();
      expect(harness.embedCreateCalls).toHaveLength(1);

      // The host closes the embed and fires Embeds.Changed for it.
      harness.setEmbedState("embed_1", {
        status: "closed",
        url: "http://127.0.0.1:43123/a",
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_1");

      // The panel falls back to the native board with the closed notice and a Retry button.
      const closedTree = panel.render(view);
      expect(JSON.stringify(closedTree)).toContain("Embedded web view closed.");
      expect(
        findUiNode(closedTree, (node, props) => node.type === "embed" && props.key === "colony-board-embed"),
      ).toBeUndefined();
      const retryBtn = findUiNode(
        closedTree,
        (node, props) => node.type === "button" && props.key === "colony-retry-embed",
      );
      expect(retryBtn).toBeDefined();
      expect(getNodeProps(retryBtn!).text).toBe("Retry Web View");

      // Repeated renders must not loop Embeds.CreateAsync on the closed embed.
      panel.render(view);
      panel.render(view);
      expect(harness.embedCreateCalls).toHaveLength(1);

      // Clicking Retry Web View cleanly creates a fresh embed.
      (getNodeProps(retryBtn!).onPress as () => void)();
      panel.render(view);
      expect(harness.embedCreateCalls).toHaveLength(2);
      await flushMicrotasks();
      const retriedTree = panel.render(view);
      expect(
        findUiNode(retriedTree, (node, props) => node.type === "embed" && props.key === "colony-board-embed"),
      ).toBeDefined();
      expect(
        findUiNode(retriedTree, (node, props) => node.type === "button" && props.key === "colony-retry-embed"),
      ).toBeUndefined();
      expect(harness.embedCreateCalls).toHaveLength(2);
    } finally {
      harness.disposing.Fire();
    }
  });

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
    expect(stateMod.SETTINGS_ENTRIES).toHaveLength(14);
    expect(Array.isArray(manifest.settings_search)).toBe(true);
    expect(manifest.settings_search).toHaveLength(14);
    const entryIds = stateMod.SETTINGS_ENTRIES.map((e) => e.id);
    expect(entryIds).toContain("colony-board.preferSplitPane");
    expect(entryIds).toContain("colony-board.autoSpawnMonitor");
    expect(entryIds).toContain("colony-board.autoAllowShell");
    expect(manifest.settings_search.map((e: { id: string }) => e.id)).toEqual(entryIds);
    for (const entry of manifest.settings_search as Array<Record<string, unknown>>) {
      expect(entry.page).toBe("colony-board");
      expect(typeof entry.title).toBe("string");
    }
  });

  test("GUI modules and bundled icons obey safety, confinement, and no-emoji-tofu rules", () => {
    const jsFiles = readdirSync(GUI_DIR).filter((f) => f.endsWith(".js"));
    expect(jsFiles.length).toBeGreaterThan(0);

    for (const name of ["colony", "colony-buzzing", "colony-dozing", "colony-paused"]) {
      const svg = readFileSync(join(GUI_DIR, "icons", `${name}.svg`), "utf8");
      expect(svg).toContain('viewBox="0 0 16 16"');
      expect(svg).toContain("currentColor");
      expect(svg).not.toMatch(/<script|foreignObject|xlink:href|href\s*=\s*["']https?:/i);
      if (name === "colony-buzzing") {
        expect(svg.match(/<animateTransform\b[^>]*type="rotate"[^>]*repeatCount="indefinite"/g)).toHaveLength(2);
      } else {
        expect(svg).not.toMatch(/<animate/);
      }
    }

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
      taskProgress: { done: 0, total: 2 },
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
      expect(harness.titlebarItems[0]!.alwaysInTitlebar).toBe(true);

      expect(harness.composerPills).toHaveLength(2);
      expect(harness.composerPills.map((p) => p.id)).toEqual([
        "colony-composer-pill",
        "colony-shell-policy-pill",
      ]);

      expect(harness.linkHandlers).toHaveLength(1);
      expect(harness.linkHandlers[0]!.id).toBe("colony-board-link");

      expect(harness.slots).toHaveLength(2);
      expect(harness.slots.map((s) => ({ id: s.id, at: s.at }))).toEqual([
        { id: "colony-open-board-link", at: "session.message.footer" },
        { id: "bottom-strip", at: "window.bottom" },
      ]);

      expect(harness.menuItems).toHaveLength(2);
      expect(harness.menuItems.map((m) => ({ menu: m.menu, id: m.id }))).toEqual([
        { menu: "session.panel", id: "open-colony" },
        { menu: "session.message", id: "open-colony-board" },
      ]);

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

      const mockView = {
        Handler: (fn: (...args: unknown[]) => unknown) => fn,
      };
      const titlebarItem = harness.titlebarItems[0]!;

      // The titlebar uses the hive while the composer reflects live activity.
      const titlebar = titlebarItem.show();
      expect(titlebar).toBeDefined();
      expect(titlebar.icon).toBe("colony");
      expect(titlebar.label).toContain("Colony: Buzzing (");
      expect(titlebar.label).not.toContain("🐝");
      expect(titlebar.title).toContain(titlebar.label);
      expect(titlebar.pressed).toBe(true);
      expect(typeof titlebarItem.run).toBe("function");

      const pill = harness.composerPills[0]!.show({ directory: "/tmp/test-repo" });
      expect(pill).toBeDefined();
      expect(pill.icon).toBe("colony-buzzing");
      expect(pill.label).toBe("Colony: Buzzing");
      expect(pill.title).toContain("@worker-1 · 0 of 2 tasks done");

      liveSnapshot.taskProgress.done = 1;
      harness.eventSignals.get("rpc.local.opencode-colony.changed")!.Fire({
        data: { reason: "plan", colonyId: "sw_1" },
      });
      await flushMicrotasks();
      const updated = harness.composerPills[0]!.show({ directory: "/tmp/test-repo" });
      expect(updated.title).toContain("@worker-1 · 1 of 2 tasks done");
      expect(updated.label).toBe(pill.label);

      const panel = harness.panels[0]!;
      expect(panel.icon).toBe("colony");
      expect(panel.enabled("ses_1")).toBe(true);
      expect(harness.settingsPages[0]!.icon).toBe("colony");
      expect(harness.menuItems[0]!.icon).toBe("colony");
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
      expect(titlebarItem.show()).toBeUndefined();
      expect(harness.composerPills[0]!.show({ directory: "/tmp/test-repo" })).toBeUndefined();
      expect(harness.composerPills[1]!.show({ directory: "/tmp/test-repo" })).toBeUndefined();
      expect(harness.menuItems[1]!.when()).toBe(false);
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

      const mockView = {
        Handler: (fn: (...args: unknown[]) => unknown) => fn,
      };
      const titlebarItem = harness.titlebarItems[0]!;

      // showWhenIdle defaults to false -> hidden when idle
      expect(titlebarItem.show()).toBeUndefined();

      // Turning showWhenIdle ON renders subtle Colony: Idle pill with colony icon
      const prev = harness.storeValues.get("settings") as Record<string, unknown>;
      harness.storeValues.set("settings", { ...prev, showWhenIdle: true });
      harness.storeSignals.get("settings")!.Fire();

      const idlePill = titlebarItem.show();
      expect(idlePill).toBeDefined();
      expect(idlePill.icon).toBe("colony");
      expect(idlePill.label).toBe("Colony: Idle");
      expect(idlePill.title).toBe("Open Colony Control");
      expect(idlePill.pressed).toBe(true);
      expect(typeof titlebarItem.run).toBe("function");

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
                    variants: ["medium", "max"],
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

      // Re-render and verify inline search input and two-level model rows appear
      const expandedTree = controlDialogDef.render(mockView);
      const searchField = findUiNode(
        expandedTree,
        (_node, props) => props.key === "control-role-select-coordinator-search",
      );
      expect(searchField).toBeDefined();

      const options = collectUiNodes(expandedTree, (node) => node.type === "option");
      expect(options).toHaveLength(2);

      // Clicking a non-selected multi-variant model row expands its "Thinking effort" sub-row
      const museRow = options.find((opt) => JSON.stringify(opt).includes("muse-ember-1.1"));
      expect(museRow).toBeDefined();
      const museRowProps = getNodeProps(museRow!);
      expect(typeof museRowProps.onPress).toBe("function");
      (museRowProps.onPress as () => void)();

      const effortExpandedTree = controlDialogDef.render(mockView);
      expect(
        findUiNode(
          effortExpandedTree,
          (_node, props) => props.key === "control-role-select-coordinator-search",
        ),
      ).toBeDefined();
      const effortStrip = findUiNode(
        effortExpandedTree,
        (node, props) =>
          typeof props.key === "string" &&
          props.key.startsWith("control-role-select-coordinator-effort-") &&
          node.type === "col",
      );
      expect(effortStrip).toBeDefined();
      expect(JSON.stringify(effortStrip)).toContain("Thinking effort");

      const maxEffortBtn = findUiNode(
        effortStrip,
        (node, props) =>
          node.type === "button" &&
          props.text === "Max" &&
          String(props.label ?? "").includes("opencode-go/muse-ember-1.1#max"),
      );
      expect(maxEffortBtn).toBeDefined();
      const effortBtnProps = getNodeProps(maxEffortBtn!);
      expect(typeof effortBtnProps.onPress).toBe("function");
      (effortBtnProps.onPress as () => void)();

      // Re-render and verify picker collapsed, trigger updated, and Apply Changes is enabled
      const collapsedTree = controlDialogDef.render(mockView);
      const searchAfterSelect = findUiNode(
        collapsedTree,
        (_node, props) => props.key === "control-role-select-coordinator-search",
      );
      expect(searchAfterSelect).toBeUndefined();

      const updatedTrigger = findUiNode(
        collapsedTree,
        (node, props) => node.type === "button" && props.key === "control-role-select-coordinator",
      );
      expect(getNodeProps(updatedTrigger!).text).toBe("opencode-go/muse-ember-1.1#max");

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

  test("groupModelOptions & two-level model picker: canonical effort order, recommended pinned first, Free badge, 0-variant direct select, and variant search auto-expand", () => {
    const uiMock = createUiMock();
    const pickerMod = loadGuiCommonJs(join(GUI_DIR, "model_picker.js"), {
      "@opencode/ui": uiMock,
    }) as {
      groupModelOptions: (
        options: Array<{ spec: string; label: string; isRecommended?: boolean }>,
      ) => Array<{
        baseSpec: string;
        isFree: boolean;
        isRecommended: boolean;
        variants: Array<{ spec: string; variant: string; label: string; isRecommended: boolean }>;
      }>;
      registerModelPicker: (deps: { ctx: unknown; changed: ReturnType<typeof createSignal<[]>> }) => {
        renderTrigger: (args: Record<string, unknown>) => MockUiNode;
        isOpen: (key: string) => boolean;
      };
    };

    const options = [
      { spec: "alpha/model-a#max", label: "alpha/model-a#max" },
      { spec: "alpha/model-a#low", label: "alpha/model-a#low" },
      { spec: "alpha/model-a#xhigh", label: "alpha/model-a#xhigh" },
      { spec: "alpha/model-a#minimal", label: "alpha/model-a#minimal" },
      { spec: "alpha/model-a#high", label: "alpha/model-a#high" },
      { spec: "alpha/model-a#medium", label: "alpha/model-a#medium" },
      { spec: "opencode/big-pickle-free", label: "opencode/big-pickle-free (Big Pickle Free)" },
      {
        spec: "zeta/recommended-pro#high",
        label: "zeta/recommended-pro#high",
        isRecommended: true,
      },
      { spec: "zeta/recommended-pro#low", label: "zeta/recommended-pro#low" },
    ];

    const groups = pickerMod.groupModelOptions(options);
    // Recommended group is pinned first despite alphabetical ordering ("zeta/..." before "alpha/...")
    expect(groups.map((g) => g.baseSpec)).toEqual([
      "zeta/recommended-pro",
      "alpha/model-a",
      "opencode/big-pickle-free",
    ]);
    expect(groups[0]!.isRecommended).toBe(true);
    expect(groups[1]!.variants.map((v) => v.variant)).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(groups[2]!.isFree).toBe(true);
    expect(groups[2]!.variants).toEqual([]);

    // Exercise interactive two-level picker rendering
    const changed = createSignal<[]>();
    const harness = createMockWindowContext({
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
    });
    const picker = pickerMod.registerModelPicker({ ctx: harness.ctx, changed });
    const mockView = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    const selectedSpecs: string[] = [];

    const renderPicker = (value = "") =>
      picker.renderTrigger({
        view: mockView,
        key: "role-picker",
        value,
        options,
        onSelect: (spec: string) => selectedSpecs.push(spec),
      });

    // Open picker
    const closedTree = renderPicker("");
    const triggerBtn = findUiNode(
      closedTree,
      (node, props) => node.type === "button" && props.key === "role-picker",
    );
    expect(triggerBtn).toBeDefined();
    (getNodeProps(triggerBtn!).onPress as () => void)();
    expect(picker.isOpen("role-picker")).toBe(true);

    // Free badge renders on -free model row, and 0-variant model selects + collapses immediately
    const openTree = renderPicker("");
    const freeRow = findUiNode(
      openTree,
      (node) => node.type === "option" && JSON.stringify(node).includes("big-pickle-free"),
    );
    expect(freeRow).toBeDefined();
    const freeBadge = findUiNode(
      freeRow,
      (node, props) => node.type === "badge" && props.text === "Free",
    );
    expect(freeBadge).toBeDefined();
    expect(findUiNode(openTree, (node) => node.type === "col" && JSON.stringify(node).includes("Thinking effort"))).toBeUndefined();

    (getNodeProps(freeRow!).onPress as () => void)();
    expect(selectedSpecs).toEqual(["opencode/big-pickle-free"]);
    expect(picker.isOpen("role-picker")).toBe(false);
    expect(
      findUiNode(renderPicker("opencode/big-pickle-free"), (_n, props) => props.key === "role-picker-search"),
    ).toBeUndefined();

    // Re-open picker and search by variant name ("xhigh") -> matching group's effort strip auto-expands
    const reopenTrigger = findUiNode(
      renderPicker("opencode/big-pickle-free"),
      (node, props) => node.type === "button" && props.key === "role-picker",
    );
    (getNodeProps(reopenTrigger!).onPress as () => void)();
    const reopenedTree = renderPicker("opencode/big-pickle-free");
    const searchField = findUiNode(
      reopenedTree,
      (_node, props) => props.key === "role-picker-search",
    );
    expect(searchField).toBeDefined();
    const searchEditor = getNodeProps(searchField!).editor as { SetText: (val: string) => void };
    searchEditor.SetText("xhigh");

    const searchedTree = renderPicker("opencode/big-pickle-free");
    const autoExpandedEffort = findUiNode(
      searchedTree,
      (node, props) =>
        node.type === "col" &&
        typeof props.key === "string" &&
        props.key.startsWith("role-picker-effort-"),
    );
    expect(autoExpandedEffort).toBeDefined();
    expect(JSON.stringify(autoExpandedEffort)).toContain("Thinking effort");
    const xhighBtn = findUiNode(
      autoExpandedEffort,
      (node, props) =>
        node.type === "button" &&
        props.text === "XHigh" &&
        String(props.label ?? "").includes("alpha/model-a#xhigh"),
    );
    expect(xhighBtn).toBeDefined();
    (getNodeProps(xhighBtn!).onPress as () => void)();
    expect(selectedSpecs).toEqual(["opencode/big-pickle-free", "alpha/model-a#xhigh"]);
    expect(picker.isOpen("role-picker")).toBe(false);
  });

  test("expanded picker keeps listbox option-only and renders labelled effort panels outside the listbox with opaque fills", () => {
    const uiMock = createUiMock();
    const pickerMod = loadGuiCommonJs(join(GUI_DIR, "model_picker.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerModelPicker: (deps: { ctx: unknown; changed: ReturnType<typeof createSignal<[]>> }) => {
        renderTrigger: (args: Record<string, unknown>) => MockUiNode;
        isOpen: (key: string) => boolean;
      };
    };

    const options = [
      { spec: "zeta/recommended-pro#high", label: "zeta/recommended-pro#high", isRecommended: true },
      { spec: "zeta/recommended-pro#low", label: "zeta/recommended-pro#low" },
      { spec: "alpha/model-a#high", label: "alpha/model-a#high" },
      { spec: "alpha/model-a#max", label: "alpha/model-a#max" },
      { spec: "opencode/big-pickle-free", label: "opencode/big-pickle-free (Big Pickle Free)" },
    ];

    const changed = createSignal<[]>();
    const harness = createMockWindowContext({
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
    });
    const picker = pickerMod.registerModelPicker({ ctx: harness.ctx, changed });
    const mockView = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    const renderPicker = (value = "") =>
      picker.renderTrigger({
        view: mockView,
        key: "struct-picker",
        value,
        options,
        onSelect: () => {},
      });

    const trigger = findUiNode(
      renderPicker("zeta/recommended-pro#high"),
      (node, props) => node.type === "button" && props.key === "struct-picker",
    );
    expect(trigger).toBeDefined();
    (getNodeProps(trigger!).onPress as () => void)();
    expect(picker.isOpen("struct-picker")).toBe(true);

    const tree = renderPicker("zeta/recommended-pro#high");
    const panel = findUiNode(tree, (_node, props) => props.key === "struct-picker-panel");
    expect(panel).toBeDefined();
    expect(getNodeProps(panel!).fill).toBe("surface-2");

    const panelChildren = panel!.args[1] as MockUiNode[];
    const optionsRow = panelChildren.find(
      (node) => getNodeProps(node).key === "struct-picker-options",
    );
    expect(optionsRow).toBeDefined();
    expect(optionsRow!.type).toBe("row");
    const rowChildren = optionsRow!.args[1] as MockUiNode[];
    expect(rowChildren).toHaveLength(2);
    const listbox = findUiNode(
      optionsRow,
      (node, props) => node.type === "listbox" && props.key === "struct-picker-list",
    );
    expect(listbox).toBeDefined();
    expect(rowChildren[0]).toBe(listbox);
    expect(getNodeProps(rowChildren[1]!).key).toBe("struct-picker-efforts");
    const listChildren = listbox!.args[1] as MockUiNode[];
    expect(listChildren).toHaveLength(3);
    expect(listChildren.every((node) => node.type === "option")).toBe(true);
    expect(
      collectUiNodes(listbox!, (node) => node.type === "col" && JSON.stringify(node).includes("Thinking effort")),
    ).toEqual([]);

    const effortKeyPrefix = "struct-picker-effort-";
    const effortPanels = collectUiNodes(
      optionsRow!,
      (node, props) =>
        node.type === "col" && String(props.key ?? "").startsWith(effortKeyPrefix),
    );
    expect(effortPanels).toHaveLength(1);
    expect(getNodeProps(effortPanels[0]!).fill).toBe("surface-1");
    expect(JSON.stringify(effortPanels[0]!)).toContain("Thinking effort");
    expect(JSON.stringify(effortPanels[0]!)).toContain("zeta/recommended-pro");
    expect(JSON.stringify(effortPanels[0]!)).toContain("High");
    expect(JSON.stringify(effortPanels[0]!)).toContain("Low");

    // Variant search can auto-expand multiple groups: every strip stays beside
    // the listbox in the same bounded row, outside the listbox, in group order.
    const searchField = findUiNode(tree, (_node, props) => props.key === "struct-picker-search");
    expect(searchField).toBeDefined();
    (getNodeProps(searchField!).editor as { SetText: (val: string) => void }).SetText("high");

    const searchedTree = renderPicker("zeta/recommended-pro#high");
    const searchedPanel = findUiNode(searchedTree, (_node, props) => props.key === "struct-picker-panel");
    const searchedOptionsRow = findUiNode(
      searchedPanel,
      (_node, props) => props.key === "struct-picker-options",
    );
    expect(searchedOptionsRow).toBeDefined();
    const searchedRowChildren = searchedOptionsRow!.args[1] as MockUiNode[];
    expect(searchedRowChildren).toHaveLength(2);
    const searchedListbox = findUiNode(
      searchedOptionsRow,
      (node, props) => node.type === "listbox" && props.key === "struct-picker-list",
    );
    expect(searchedListbox).toBeDefined();
    expect(searchedRowChildren[0]).toBe(searchedListbox);
    expect((searchedListbox!.args[1] as MockUiNode[]).every((node) => node.type === "option")).toBe(true);

    const searchedEfforts = collectUiNodes(
      searchedRowChildren[1]!,
      (node, props) =>
        node.type === "col" && String(props.key ?? "").startsWith(effortKeyPrefix),
    );
    expect(searchedEfforts).toHaveLength(2);
    expect(getNodeProps(searchedEfforts[1]!).fill).toBe("surface-1");
    expect(JSON.stringify(searchedEfforts[0]!)).toContain("zeta/recommended-pro");
    expect(JSON.stringify(searchedEfforts[1]!)).toContain("alpha/model-a");
  });

  test("split-pane hosting, pane fallback, preferSplitPane=false, panel.onFocus refresh, loading skeleton, and expand/restore width", async () => {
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

    let resolveEmbedCreate: ((id: string) => void) | null = null;
    let listColoniesCalls = 0;

    const harness = createMockWindowContext({
      session: { id: "ses_split", directory: "/tmp/test-repo" },
      sideWidth: 520,
      embedCreateAsync: () =>
        new Promise<string>((resolve) => {
          resolveEmbedCreate = resolve;
        }),
      rpcHandler: async (_pluginId, method) => {
        if (method === "listColonies") {
          listColoniesCalls += 1;
          return {
            ok: true,
            json: {
              output: {
                colonies: [{ id: "sw_1", title: "Split Colony", status: "running" }],
              },
            },
          };
        }
        if (method === "getColonySnapshot") {
          return {
            ok: true,
            json: {
              output: {
                colony: { id: "sw_1", title: "Split Colony", status: "running" },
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
      const mockView = { Handler: (fn: (...args: unknown[]) => unknown) => fn };

      // Default openColonyPanel uses pane: "split"
      openCmd.run();
      expect(harness.openedPanels).toEqual([
        { id: "colony", opts: { sessionId: "ses_split", pane: "split" } },
      ]);

      // Re-invoking the shortcut/command toggles a visible panel closed
      harness.hiddenPanels.length = 0;
      openCmd.run();
      expect(harness.hiddenPanels).toEqual([
        { id: "colony", opts: { sessionId: "ses_split" } },
      ]);
      expect(harness.openedPanels).toHaveLength(1);
      harness.setPanelState("closed");

      // When host rejects pane option, openColonyPanel falls back cleanly without pane
      harness.openedPanels.length = 0;
      harness.setRejectOpenPanelPane(true);
      expect(() => openCmd.run()).not.toThrow();
      expect(harness.openedPanels).toEqual([
        { id: "colony", opts: { sessionId: "ses_split", pane: "split" } },
        { id: "colony", opts: { sessionId: "ses_split" } },
      ]);

      // Toggling preferSplitPane to false via settings page uses pane: "side"
      harness.setRejectOpenPanelPane(false);
      const settingsTree = harness.settingsPages[0]!.render(mockView);
      const splitSwitch = findUiNode(
        settingsTree,
        (node, props) => node.type === "switch" && props.key === "colony-board.preferSplitPane.switch",
      );
      expect(splitSwitch).toBeDefined();
      expect(getNodeProps(splitSwitch!).checked).toBe(true);
      (getNodeProps(splitSwitch!).onChange as (ev: { checked: boolean }) => void)({ checked: false });

      harness.openedPanels.length = 0;
      harness.setPanelState("closed");
      openCmd.run();
      expect(harness.openedPanels).toEqual([
        { id: "colony", opts: { sessionId: "ses_split", pane: "side" } },
      ]);

      // panel.onFocus triggers refresh
      const panel = harness.panels[0]!;
      expect(typeof panel.onFocus).toBe("function");
      const callsBeforeFocus = listColoniesCalls;
      panel.onFocus();
      await flushMicrotasks();
      expect(listColoniesCalls).toBeGreaterThan(callsBeforeFocus);

      // While Embeds.CreateAsync is pending (creating === true), renders colony-embed-loading skeleton
      const loadingTree = panel.render(mockView);
      const loadingSkeleton = findUiNode(
        loadingTree,
        (_node, props) => props.key === "colony-embed-loading",
      );
      expect(loadingSkeleton).toBeDefined();
      expect(JSON.stringify(loadingSkeleton)).toContain("Loading Colony Board...");

      // Resolving CreateAsync transitions to the ready embed view
      expect(resolveEmbedCreate).not.toBeNull();
      resolveEmbedCreate!("embed_1");
      await flushMicrotasks();
      const readyTree = panel.render(mockView);
      expect(
        findUiNode(readyTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();
      expect(
        findUiNode(readyTree, (node, props) => node.type === "embed" && props.key === "colony-board-embed"),
      ).toBeDefined();

      // Clicking colony-expand expands via Layout.ResizeSide and restores saved width on second click
      const expandBtn = findUiNode(
        readyTree,
        (node, props) => node.type === "button" && props.key === "colony-expand",
      );
      expect(expandBtn).toBeDefined();
      expect(getNodeProps(expandBtn!).icon).toBe("expand");
      (getNodeProps(expandBtn!).onPress as () => void)();
      expect(harness.resizedSideWidths).toEqual([840]);

      const expandedPanelTree = panel.render(mockView);
      const collapseBtn = findUiNode(
        expandedPanelTree,
        (node, props) => node.type === "button" && props.key === "colony-expand",
      );
      expect(collapseBtn).toBeDefined();
      expect(getNodeProps(collapseBtn!).icon).toBe("collapse");
      (getNodeProps(collapseBtn!).onPress as () => void)();
      expect(harness.resizedSideWidths).toEqual([840, 520]);

      const restoredPanelTree = panel.render(mockView);
      const restoredBtn = findUiNode(
        restoredPanelTree,
        (node, props) => node.type === "button" && props.key === "colony-expand",
      );
      expect(getNodeProps(restoredBtn!).icon).toBe("expand");
    } finally {
      harness.disposing.Fire();
    }
  });

  test("shell policy pill defaults to Turbo, toggles Ask/Turbo via setAutoAllowShell with error rollback, and Turbo/split/monitor switches render across dialogs and settings", async () => {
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

    let failShellRpc = false;
    const rpcCalls: Array<{ method: string; input: Record<string, unknown> }> = [];
    let serverAutoAllowShell = true;
    let serverAutoSpawnMonitor = false;

    const harness = createMockWindowContext({
      session: { id: "ses_shell", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method, input) => {
        rpcCalls.push({ method, input });
        if (method === "listColonies") {
          return {
            ok: true,
            json: {
              output: {
                colonies: [{ id: "sw_1", title: "Shell Colony", status: "running" }],
              },
            },
          };
        }
        if (method === "getColonySnapshot") {
          return {
            ok: true,
            json: {
              output: {
                colony: { id: "sw_1", title: "Shell Colony", status: "running" },
                boardUrl: "http://127.0.0.1:43123/",
                autoAllowShell: serverAutoAllowShell,
                autoSpawnMonitor: serverAutoSpawnMonitor,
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
                autoSpawnMonitor: serverAutoSpawnMonitor,
                autoAllowShell: serverAutoAllowShell,
                roleModels: {},
                models: [],
              },
            },
          };
        }
        if (method === "setAutoAllowShell") {
          if (failShellRpc) {
            return { ok: false, status: 500, error: "permission store failed" };
          }
          serverAutoAllowShell = Boolean(input.enabled);
          return { ok: true, json: { output: { autoAllowShell: serverAutoAllowShell } } };
        }
        if (method === "setAutoSpawnMonitor") {
          serverAutoSpawnMonitor = Boolean(input.enabled);
          return { ok: true, json: { output: { autoSpawnMonitor: serverAutoSpawnMonitor } } };
        }
        return { ok: true, json: { output: {} } };
      },
    });

    try {
      initExport(harness.ctx);
      await flushMicrotasks();

      const shellPill = harness.composerPills.find((p) => p.id === "colony-shell-policy-pill")!;
      expect(shellPill).toBeDefined();

      // Fresh workspace defaults to "Shell: Turbo"
      const turboState = shellPill.show({ directory: "/tmp/test-repo" });
      expect(turboState).toBeDefined();
      expect(turboState.label).toBe("Shell: Turbo");
      expect(turboState.tone).toBe("accent");
      expect(Array.isArray(turboState.rows)).toBe(true);

      // Selecting Ask row when RPC fails rolls back to Turbo and shows an error toast
      failShellRpc = true;
      const toastsBefore = harness.toasts.length;
      const askRow = turboState.rows.find((r: { id: string }) => r.id === "ask");
      expect(askRow).toBeDefined();
      askRow.run();
      await flushMicrotasks();

      expect(rpcCalls).toContainEqual({ method: "setAutoAllowShell", input: { enabled: false } });
      expect(shellPill.show({ directory: "/tmp/test-repo" }).label).toBe("Shell: Turbo");
      expect(harness.toasts.length).toBeGreaterThan(toastsBefore);

      // Selecting Ask row when RPC succeeds updates to "Shell: Ask"
      failShellRpc = false;
      askRow.run();
      await flushMicrotasks();
      const askState = shellPill.show({ directory: "/tmp/test-repo" });
      expect(askState.label).toBe("Shell: Ask");
      expect(askState.tone).toBeUndefined();

      // Selecting Turbo row invokes setAutoAllowShell(true) and updates back to "Shell: Turbo"
      const turboRow = askState.rows.find((r: { id: string }) => r.id === "turbo");
      expect(turboRow).toBeDefined();
      turboRow.run();
      await flushMicrotasks();
      expect(rpcCalls).toContainEqual({ method: "setAutoAllowShell", input: { enabled: true } });
      expect(shellPill.show({ directory: "/tmp/test-repo" }).label).toBe("Shell: Turbo");

      const mockView = { Handler: (fn: (...args: unknown[]) => unknown) => fn };

      // Turbo switch renders in colony-control
      harness.composerPills[0]!.run({ directory: "/tmp/test-repo" });
      await flushMicrotasks();
      const controlDialog = harness.dialogs.find((d) => d.id === "colony-control")!;
      const controlTree = controlDialog.render(mockView);
      const controlSwitch = findUiNode(
        controlTree,
        (node, props) => node.type === "switch" && props.key === "control-shell-policy-switch",
      );
      expect(controlSwitch).toBeDefined();
      expect(getNodeProps(controlSwitch!).checked).toBe(true);

      // Turbo switch renders in colony-onboarding
      const setupCmd = harness.commands.find((c) => c.id === "setup-models")!;
      setupCmd.run();
      await flushMicrotasks();
      const onboardingDialog = harness.dialogs.find((d) => d.id === "colony-onboarding")!;
      const onboardingTree = onboardingDialog.render(mockView);
      const onboardingSwitch = findUiNode(
        onboardingTree,
        (node, props) => node.type === "switch" && props.key === "colony-onboard-shell-policy-switch",
      );
      expect(onboardingSwitch).toBeDefined();
      expect(getNodeProps(onboardingSwitch!).checked).toBe(true);

      // Turbo, preferSplitPane, and autoSpawnMonitor switches render in colony-board settings page
      const settingsTree = harness.settingsPages[0]!.render(mockView);
      const settingsTurboSwitch = findUiNode(
        settingsTree,
        (node, props) => node.type === "switch" && props.key === "colony-board.autoAllowShell.switch",
      );
      const settingsSplitSwitch = findUiNode(
        settingsTree,
        (node, props) => node.type === "switch" && props.key === "colony-board.preferSplitPane.switch",
      );
      const settingsMonitorSwitch = findUiNode(
        settingsTree,
        (node, props) => node.type === "switch" && props.key === "colony-board.autoSpawnMonitor.switch",
      );
      expect(settingsTurboSwitch).toBeDefined();
      expect(getNodeProps(settingsTurboSwitch!).checked).toBe(true);
      expect(settingsSplitSwitch).toBeDefined();
      expect(settingsMonitorSwitch).toBeDefined();

      // Toggling autoSpawnMonitor switch invokes setAutoSpawnMonitor RPC
      (getNodeProps(settingsMonitorSwitch!).onChange as (ev: { checked: boolean }) => void)({
        checked: true,
      });
      await flushMicrotasks();
      expect(rpcCalls).toContainEqual({ method: "setAutoSpawnMonitor", input: { enabled: true } });
    } finally {
      harness.disposing.Fire();
    }
  });

  test("in-chat deep links: colony-board-link matching & pinning, colony-open-board-link footer gating, and open-colony-board message menu", async () => {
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

    const snapshotInputs: Array<Record<string, unknown>> = [];
    const harness = createMockWindowContext({
      session: { id: "ses_links", directory: "/tmp/test-repo" },
      turnsBySession: {
        ses_links: [
          { role: "user", messageId: "msg_1" },
          { role: "assistant", messageId: "msg_2" },
          { role: "user", messageId: "msg_3" },
          { role: "assistant", messageId: "msg_4" },
        ],
      },
      rpcHandler: async (_pluginId, method, input) => {
        if (method === "listColonies") {
          return {
            ok: true,
            json: {
              output: {
                colonies: [
                  { id: "sw_1", title: "Primary Colony", status: "running" },
                  { id: "sw_42", title: "Pinned Colony 42", status: "running" },
                  { id: "sw_99", title: "Loopback Colony 99", status: "running" },
                ],
              },
            },
          };
        }
        if (method === "getColonySnapshot") {
          snapshotInputs.push(input);
          const id = typeof input.colonyId === "string" ? input.colonyId : "sw_1";
          return {
            ok: true,
            json: {
              output: {
                colony: { id, title: `Colony ${id}`, status: "running" },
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

      // 1. colony-board-link matches colony://board/<id> and active loopback board origin
      const linkHandler = harness.linkHandlers.find((h) => h.id === "colony-board-link")!;
      expect(linkHandler).toBeDefined();
      expect(linkHandler.exists()).toBe(true);
      expect(linkHandler.match({ href: "colony://board/sw_42" })).toBe(true);
      expect(linkHandler.match({ href: "colony://board" })).toBe(true);
      expect(linkHandler.match({ href: "http://127.0.0.1:43123/?colonyId=sw_99" })).toBe(true);
      expect(linkHandler.match({ href: "http://127.0.0.1:43123" })).toBe(true);
      expect(linkHandler.match({ href: "http://127.0.0.1:59999/" })).toBe(false);
      expect(linkHandler.match({ href: "https://example.com/board" })).toBe(false);

      // Opening colony://board/sw_42 opens panel and pins sw_42
      linkHandler.open({ href: "colony://board/sw_42" });
      await flushMicrotasks();
      expect(harness.openedPanels).toContainEqual({
        id: "colony",
        opts: { sessionId: "ses_links", pane: "split" },
      });
      expect(snapshotInputs).toContainEqual({ colonyId: "sw_42" });

      // Opening loopback URL with ?colonyId=sw_99 pins sw_99
      linkHandler.open({ href: "http://127.0.0.1:43123/?colonyId=sw_99" });
      await flushMicrotasks();
      expect(snapshotInputs).toContainEqual({ colonyId: "sw_99" });

      // 2. colony-open-board-link (session.message.footer) renders ONLY on completed last assistant turn
      const footerSlotIdx = harness.slots.findIndex((s) => s.id === "colony-open-board-link");
      expect(footerSlotIdx).toBeGreaterThanOrEqual(0);
      const footerSlot = harness.slots[footerSlotIdx]!;
      const footerContrib = harness.slotContribs[footerSlotIdx]!;
      expect(footerSlot.at).toBe("session.message.footer");

      const mockView = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
      // Non-last assistant turn -> null
      expect(
        footerSlot.render(mockView, {
          sessionId: "ses_links",
          messageId: "msg_2",
          completed: true,
        }),
      ).toBeNull();
      // Incomplete last assistant turn -> null
      expect(
        footerSlot.render(mockView, {
          sessionId: "ses_links",
          messageId: "msg_4",
          completed: false,
        }),
      ).toBeNull();
      // Wrong session -> null
      expect(
        footerSlot.render(mockView, {
          sessionId: "ses_other",
          messageId: "msg_4",
          completed: true,
        }),
      ).toBeNull();

      // Completed last assistant turn of active colony session -> renders button & opens board on press
      const footerBtn = footerSlot.render(mockView, {
        sessionId: "ses_links",
        messageId: "msg_4",
        completed: true,
      });
      expect(footerBtn).not.toBeNull();
      expect(getNodeProps(footerBtn).key).toBe("colony-chat-open-board-msg_4");
      expect(getNodeProps(footerBtn).text).toBe("Open Colony Board");

      harness.openedPanels.length = 0;
      (getNodeProps(footerBtn).onPress as () => void)();
      expect(harness.openedPanels).toEqual([
        { id: "colony", opts: { sessionId: "ses_links", pane: "split" } },
      ]);

      // Timeline.Changed refreshes the footer slot
      const refreshesBefore = footerContrib._refreshes();
      harness.setTurns("ses_links", [
        { role: "user", messageId: "msg_1" },
        { role: "assistant", messageId: "msg_2" },
        { role: "user", messageId: "msg_3" },
        { role: "assistant", messageId: "msg_4" },
        { role: "assistant", messageId: "msg_5" },
      ]);
      expect(footerContrib._refreshes()).toBeGreaterThan(refreshesBefore);
      expect(
        footerSlot.render(mockView, {
          sessionId: "ses_links",
          messageId: "msg_4",
          completed: true,
        }),
      ).toBeNull();
      expect(
        footerSlot.render(mockView, {
          sessionId: "ses_links",
          messageId: "msg_5",
          completed: true,
        }),
      ).not.toBeNull();

      // 3. open-colony-board (session.message menu item) opens the board when active
      const msgMenu = harness.menuItems.find(
        (m) => m.menu === "session.message" && m.id === "open-colony-board",
      )!;
      expect(msgMenu).toBeDefined();
      expect(msgMenu.when()).toBe(true);
      harness.openedPanels.length = 0;
      msgMenu.run();
      expect(harness.openedPanels).toEqual([
        { id: "colony", opts: { sessionId: "ses_links", pane: "split" } },
      ]);

      // After session_exited, footer renders null and message menu when() is false
      harness.eventSignals.get("rpc.local.opencode-colony.changed")!.Fire({
        data: { data: { reason: "session_exited", colonyId: "sw_1", handle: "ses_links" } },
      });
      expect(
        footerSlot.render(mockView, {
          sessionId: "ses_links",
          messageId: "msg_5",
          completed: true,
        }),
      ).toBeNull();
      expect(msgMenu.when()).toBe(false);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("preferSplitPane relocates open panel, completed history suppresses stale toast, Control picker pins catalog-only recommendations, and completed panel shows Exit Colony", async () => {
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

    let snapStatus: "running" | "completed" = "completed";
    let colonyId = "sw_hist";
    let catalogModels: Array<{ providerID: string; id: string; variants: string[] }> = [
      { providerID: "custom", id: "alpha-1", variants: ["high"] },
    ];
    let roleModelsResp: Record<string, string> = {
      coordinator: "custom/alpha-1#high",
      worker: "custom/alpha-1#high",
      verifier: "custom/alpha-1#high",
      monitor: "custom/alpha-1#high",
    };
    let currentColonyPresent = true;

    const harness = createMockWindowContext({
      session: { id: "ses_hist", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method) => {
        if (method === "listColonies") {
          return {
            ok: true,
            json: {
              output: {
                colonies: currentColonyPresent
                  ? [{ id: colonyId, title: "Hist Colony", status: snapStatus }]
                  : [],
              },
            },
          };
        }
        if (method === "getColonySnapshot") {
          return {
            ok: true,
            json: {
              output: currentColonyPresent
                ? {
                    colony: { id: colonyId, title: "Hist Colony", status: snapStatus },
                    boardUrl: "http://127.0.0.1:43123/",
                    members: [{ handle: "coordinator", role: "coordinator", state: "waiting" }],
                    board_posts: [],
                    file_locks: [],
                  }
                : { colony: null, boardUrl: "", members: [], board_posts: [], file_locks: [] },
            },
          };
        }
        if (method === "getRoleConfig") {
          return {
            ok: true,
            json: {
              output: {
                roleModels: roleModelsResp,
                models: catalogModels,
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

      const mockView = { Handler: (fn: (...args: unknown[]) => unknown) => fn };

      // 1. Historical completed session does NOT emit stale "Colony completed" toast
      expect(
        harness.toasts.some(
          (t) =>
            t &&
            typeof t === "object" &&
            (t as { title?: string }).title === "Colony completed",
        ),
      ).toBe(false);

      // 2. Completed panel header exit button renders concise "Exit" (with "Exit Colony" label)
      const panelTree = harness.panels[0]!.render(mockView);
      const exitBtn = findUiNode(
        panelTree,
        (node, props) => node.type === "button" && props.key === "colony-exit",
      );
      expect(exitBtn).toBeDefined();
      expect(getNodeProps(exitBtn!).text).toBe("Exit");
      expect(getNodeProps(exitBtn!).label).toBe("Exit Colony");

      // 3. Toggling preferSplitPane while panel is visible closes & reopens with new pane
      const settingsTree = harness.settingsPages[0]!.render(mockView);
      const splitSwitch = findUiNode(
        settingsTree,
        (node, props) => node.type === "switch" && props.key === "colony-board.preferSplitPane.switch",
      );
      expect(splitSwitch).toBeDefined();
      harness.setPanelState("visible");
      harness.closedPanels.length = 0;
      harness.openedPanels.length = 0;
      (getNodeProps(splitSwitch!).onChange as (ev: { checked: boolean }) => void)({ checked: false });
      expect(harness.closedPanels).toEqual([{ id: "colony", opts: { sessionId: "ses_hist" } }]);
      expect(harness.openedPanels).toEqual([{ id: "colony", opts: { sessionId: "ses_hist", pane: "side" } }]);

      // While panel is "listed", toggling preferSplitPane closes tab without reopening
      harness.setPanelState("listed");
      harness.closedPanels.length = 0;
      harness.openedPanels.length = 0;
      const settingsTree2 = harness.settingsPages[0]!.render(mockView);
      const splitSwitch2 = findUiNode(
        settingsTree2,
        (node, props) => node.type === "switch" && props.key === "colony-board.preferSplitPane.switch",
      );
      (getNodeProps(splitSwitch2!).onChange as (ev: { checked: boolean }) => void)({ checked: true });
      expect(harness.closedPanels).toEqual([{ id: "colony", opts: { sessionId: "ses_hist" } }]);
      expect(harness.openedPanels).toEqual([]);

      // 4. Control overlay does NOT inject non-catalog opencode-go fallback models
      const composerPill = harness.composerPills.find((p) => p.id === "colony-composer-pill")!;
      composerPill.run();
      await flushMicrotasks();
      const controlDialog = harness.dialogs.find((d) => d.id === "colony-control")!;
      let ctrlTree = controlDialog.render(mockView);
      const workerTrigger = findUiNode(
        ctrlTree,
        (node, props) => node.type === "button" && props.key === "control-role-select-worker",
      );
      expect(workerTrigger).toBeDefined();
      (getNodeProps(workerTrigger!).onPress as () => void)();
      ctrlTree = controlDialog.render(mockView);
      expect(JSON.stringify(ctrlTree)).not.toContain("opencode-go/muse-ember-1.1#max");

      // When the recommended model IS in the catalog, Control overlay pins it with Recommended badge
      controlDialog.onDismiss();
      catalogModels = [
        { providerID: "custom", id: "alpha-1", variants: ["high"] },
        { providerID: "opencode-go", id: "muse-ember-1.1", variants: ["high", "max"] },
      ];
      roleModelsResp = {
        coordinator: "custom/alpha-1#high",
        worker: "custom/alpha-1#high",
        verifier: "custom/alpha-1#high",
        monitor: "custom/alpha-1#high",
      };
      composerPill.run();
      await flushMicrotasks();
      ctrlTree = controlDialog.render(mockView);
      const workerTrigger2 = findUiNode(
        ctrlTree,
        (node, props) => node.type === "button" && props.key === "control-role-select-worker",
      );
      (getNodeProps(workerTrigger2!).onPress as () => void)();
      ctrlTree = controlDialog.render(mockView);
      expect(JSON.stringify(ctrlTree)).toContain("Recommended");

      // 5. Fresh session that starts empty and later runs -> completes DOES emit "Colony completed"
      currentColonyPresent = false;
      harness.setSession({ id: "ses_live", directory: "/tmp/test-repo" });
      await flushMicrotasks();

      currentColonyPresent = true;
      colonyId = "sw_live";
      snapStatus = "running";
      harness.eventSignals.get("rpc.local.opencode-colony.changed")!.Fire({
        data: { reason: "colony_created", colonyId: "sw_live" },
      });
      await flushMicrotasks();
      expect(
        harness.toasts.some(
          (t) =>
            t &&
            typeof t === "object" &&
            (t as { title?: string }).title === "Colony completed",
        ),
      ).toBe(false);

      snapStatus = "completed";
      harness.eventSignals.get("rpc.local.opencode-colony.changed")!.Fire({
        data: { reason: "colony_completed", colonyId: "sw_live" },
      });
      await flushMicrotasks();
      expect(
        harness.toasts.some(
          (t) =>
            t &&
            typeof t === "object" &&
            (t as { title?: string }).title === "Colony completed",
        ),
      ).toBe(true);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("R4/R5/preferSplitPane/settings: syncs titlebar after panel mount, guards non-session routes, relocates split pane from Home, and opens colony-board settings", async () => {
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
      session: { id: "ses_r4", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method) => {
        if (method === "listColonies") {
          return {
            ok: true,
            json: {
              output: {
                colonies: [{ id: "sw_r4", title: "R4 Colony", status: "completed", postCount: 8 }],
              },
            },
          };
        }
        if (method === "getColonySnapshot") {
          return {
            ok: true,
            json: {
              output: {
                colony: { id: "sw_r4", title: "R4 Colony", status: "completed" },
                boardUrl: "http://127.0.0.1:43123/?colonyId=sw_r4",
                head: 2,
                members: [
                  { handle: "coordinator", role: "coordinator", state: "killed" },
                  { handle: "worker", role: "worker", state: "killed" },
                ],
                board_posts: [
                  { seq: 1, author: "coordinator", body: "Start" },
                  { seq: 2, author: "worker", body: "[done] ok" },
                ],
                file_locks: [],
              },
            },
          };
        }
        if (method === "getRoleConfig") {
          return { ok: true, json: { output: { roleModels: {}, models: [] } } };
        }
        return { ok: true, json: { output: {} } };
      },
    });

    const mockView = {
      Handler: (fn: (...args: unknown[]) => unknown) => fn,
    };

    try {
      // Panel starts closed when initial refresh loads the colony
      harness.setPanelState("closed");
      initExport(harness.ctx);
      await flushMicrotasks();

      const titlebarItem = harness.titlebarItems[0]!;
      const titlebarContrib = harness.titlebarContribs[0]!;

      expect(titlebarItem.show().pressed).toBe(true);
      const refreshesBeforeMount = titlebarContrib._refreshes();

      // Simulate Rune mounting the restored panel on the next frame
      harness.setPanelState("visible");
      await new Promise((resolve) => setTimeout(resolve, 120));

      expect(titlebarContrib._refreshes()).toBeGreaterThan(refreshesBeforeMount);
      expect(titlebarItem.show().pressed).toBe(true);

      // R5: Non-session route ("home") hides the titlebar pill when showWhenIdle is false
      // even if Sessions.Routed() still returns the previous session
      harness.setRoute({ kind: "home" });
      expect(titlebarItem.show()).toBeUndefined();

      // With showWhenIdle enabled on Home, renders subtle Colony: Idle pill
      const prevSettings = harness.storeValues.get("settings") as Record<string, unknown>;
      harness.storeValues.set("settings", { ...prevSettings, showWhenIdle: true });
      harness.storeSignals.get("settings")!.Fire();
      const homeIdle = titlebarItem.show();
      expect(homeIdle.icon).toBe("colony");
      expect(homeIdle.label).toBe("Colony: Idle");
      expect(homeIdle.title).toBe("Open Colony Control");
      expect(homeIdle.pressed).toBe(true);

      // Return to session route
      harness.setRoute({ kind: "session", sessionId: "ses_r4" });
      expect(titlebarItem.show().label).toContain("Colony: Dozing");

      // preferSplitPane toggled from Home -> Settings (Sessions.Routed() === null) still targets lastActiveSessionId
      harness.setPanelState("visible");
      harness.setSession(null);
      harness.setRoute({ kind: "settings" });
      await flushMicrotasks();
      harness.closedPanels.length = 0;
      harness.openedPanels.length = 0;
      const settingsTree = harness.settingsPages[0]!.render(mockView);
      const splitSwitch = findUiNode(
        settingsTree,
        (node, props) => node.type === "switch" && props.key === "colony-board.preferSplitPane.switch",
      );
      expect(splitSwitch).toBeDefined();
      (getNodeProps(splitSwitch!).onChange as (ev: { checked: boolean }) => void)({ checked: false });
      expect(harness.closedPanels).toEqual([{ id: "colony", opts: { sessionId: "ses_r4" } }]);
      expect(harness.openedPanels).toEqual([{ id: "colony", opts: { sessionId: "ses_r4", pane: "side" } }]);

      // [m2]: Both panel header Settings button and palette "settings" command open "colony-board"
      harness.setSession({ id: "ses_r4", directory: "/tmp/test-repo" });
      harness.setRoute({ kind: "session", sessionId: "ses_r4" });
      await flushMicrotasks();
      const panelTree = harness.panels[0]!.render(mockView);
      const settingsBtn = findUiNode(
        panelTree,
        (node, props) => node.type === "button" && props.key === "colony-settings",
      );
      expect(settingsBtn).toBeDefined();
      (getNodeProps(settingsBtn!).onPress as () => void)();
      const settingsCmd = harness.commands.find((c) => c.id === "settings")!;
      settingsCmd.run();
      expect(harness.openedSettingsPages).toEqual(["colony-board", "colony-board"]);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("R9: cold-start RPC readiness gate waits for plugin.updated before calling listColonies", async () => {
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

    let pluginActive = false;
    const rpcCalls: string[] = [];
    const harness = createMockWindowContext({
      session: { id: "ses_r9", directory: "/tmp/test-repo" },
      requestHandler: async (method, path) => {
        if (method === "GET" && path === "/api/plugin") {
          return {
            ok: true,
            json: {
              data: pluginActive
                ? [{ id: "local.opencode-colony", state: { status: "active" }, features: { rpc: true } }]
                : [],
            },
          };
        }
        return { ok: false, status: 404 };
      },
      rpcHandler: async (_pluginId, method) => {
        rpcCalls.push(method);
        if (method === "listColonies") {
          return { ok: true, json: { output: { colonies: [] } } };
        }
        if (method === "getColonySnapshot") {
          return { ok: true, json: { output: { colony: null } } };
        }
        return { ok: true, json: { output: {} } };
      },
    });

    try {
      initExport(harness.ctx);
      await flushMicrotasks();

      // Plugin not active yet -> zero listColonies RPC calls
      expect(rpcCalls.filter((m) => m === "listColonies")).toHaveLength(0);

      // Plugin activates and host emits plugin.updated
      pluginActive = true;
      harness.eventSignals.get("plugin.updated")!.Fire({});
      await flushMicrotasks();

      expect(rpcCalls.filter((m) => m === "listColonies").length).toBeGreaterThanOrEqual(1);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("settingsContrib.Refresh fires when toggling showWhenIdle, autoSpawnVerifier, and autoAllowShell", async () => {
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
      session: { id: "ses_set", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method, input) => {
        if (method === "listColonies") return { ok: true, json: { output: { colonies: [] } } };
        if (method === "getColonySnapshot") return { ok: true, json: { output: { colony: null } } };
        if (method === "getRoleConfig") {
          return { ok: true, json: { output: { autoSpawnVerifier: true, autoSpawnMonitor: false, autoAllowShell: false } } };
        }
        if (method === "setAutoSpawnVerifier") {
          return { ok: true, json: { output: { autoSpawnVerifier: Boolean(input.enabled) } } };
        }
        if (method === "setAutoAllowShell") {
          return { ok: true, json: { output: { autoAllowShell: Boolean(input.enabled) } } };
        }
        return { ok: true, json: { output: {} } };
      },
    });

    const mockView = {
      Handler: (fn: (...args: unknown[]) => unknown) => fn,
    };

    try {
      initExport(harness.ctx);
      await flushMicrotasks();

      const settingsContrib = harness.settingsContribs[0]!;
      const renderSettings = () => harness.settingsPages[0]!.render(mockView);

      let before = settingsContrib._refreshes();
      const showWhenIdleSwitch = findUiNode(
        renderSettings(),
        (node, props) => node.type === "switch" && props.key === "colony-board.showWhenIdle.switch",
      );
      expect(showWhenIdleSwitch).toBeDefined();
      (getNodeProps(showWhenIdleSwitch!).onChange as (ev: { checked: boolean }) => void)({ checked: true });
      expect(settingsContrib._refreshes()).toBeGreaterThan(before);

      before = settingsContrib._refreshes();
      const verifierSwitch = findUiNode(
        renderSettings(),
        (node, props) => node.type === "switch" && props.key === "colony-board.autoSpawnVerifier.switch",
      );
      expect(verifierSwitch).toBeDefined();
      (getNodeProps(verifierSwitch!).onChange as (ev: { checked: boolean }) => void)({ checked: false });
      await flushMicrotasks();
      expect(settingsContrib._refreshes()).toBeGreaterThan(before);

      before = settingsContrib._refreshes();
      const shellSwitch = findUiNode(
        renderSettings(),
        (node, props) => node.type === "switch" && props.key === "colony-board.autoAllowShell.switch",
      );
      expect(shellSwitch).toBeDefined();
      (getNodeProps(shellSwitch!).onChange as (ev: { checked: boolean }) => void)({ checked: true });
      await flushMicrotasks();
      expect(settingsContrib._refreshes()).toBeGreaterThan(before);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("control_dialog places control-shell-policy inside control-roles-list and pins open role picker card to index 0", async () => {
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
      session: { id: "ses_ctrl", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method) => {
        if (method === "listColonies") return { ok: true, json: { output: { colonies: [] } } };
        if (method === "getColonySnapshot") return { ok: true, json: { output: { colony: null } } };
        if (method === "getRoleConfig") {
          return {
            ok: true,
            json: {
              output: {
                roleModels: { coordinator: "openai/gpt-5", worker: "openai/gpt-5" },
                models: [
                  { providerID: "openai", id: "gpt-5", name: "GPT-5", variants: [] },
                  { providerID: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4", variants: [] },
                ],
              },
            },
          };
        }
        return { ok: true, json: { output: {} } };
      },
    });

    const mockView = {
      Handler: (fn: (...args: unknown[]) => unknown) => fn,
    };

    try {
      initExport(harness.ctx);
      await flushMicrotasks();

      const controlDialog = harness.dialogs.find((d) => d.id === "colony-control")!;
      harness.composerPills[0]!.run();
      await flushMicrotasks();

      const closedTree = controlDialog.render(mockView);
      const rolesList = findUiNode(
        closedTree,
        (_node, props) => props.key === "control-roles-list",
      );
      expect(rolesList).toBeDefined();
      const shellCardInside = findUiNode(
        rolesList!,
        (_node, props) => props.key === "control-shell-policy",
      );
      expect(shellCardInside).toBeDefined();

      // Open worker role picker -> worker card moves to index 0 with dropdown panel rendered inside it
      const workerTrigger = findUiNode(
        closedTree,
        (node, props) => node.type === "button" && props.key === "control-role-select-worker",
      );
      expect(workerTrigger).toBeDefined();
      (getNodeProps(workerTrigger!).onPress as () => void)();

      const openTree = controlDialog.render(mockView);
      const openList = findUiNode(
        openTree,
        (_node, props) => props.key === "control-roles-list",
      );
      expect(openList).toBeDefined();
      const listChildren = openList!.args[1] as MockUiNode[];
      expect(getNodeProps(listChildren[0]!).key).toBe("control-role-card-worker");
      const dropdownInsideWorker = findUiNode(
        listChildren[0]!,
        (_node, props) => props.key === "control-role-select-worker-panel",
      );
      expect(dropdownInsideWorker).toBeDefined();
    } finally {
      harness.disposing.Fire();
    }
  });

  test("Phase 0: settings.js pluralizes colonies recorded correctly for 0, 1, and 2", () => {
    const uiMock = createUiMock();
    const { registerColonySettings } = loadGuiCommonJs(join(GUI_DIR, "settings.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonySettings: (deps: Record<string, unknown>) => {
        settingsContrib: unknown;
      };
    };

    const mockView = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    let renderFn: ((view: unknown) => unknown) | null = null;
    let colonyCount = 0;

    registerColonySettings({
      ctx: {
        AddSettingsPage(def: { render: (view: unknown) => unknown }) {
          renderFn = def.render;
          return createMockContribution();
        },
      },
      getState: () => ({
        settings: {
          sidebarShow: true,
          preferSplitPane: true,
          pillbarShow: true,
          showWhenIdle: false,
          composerPill: true,
          bottomStrip: false,
          withSidePanel: false,
          toastEnabled: true,
        },
        rpcStatus: { state: "connected" },
        colonyCount,
      }),
      updateSetting: () => {},
      onRefresh: () => {},
      onOpenPanel: () => {},
    });

    const getStatusDesc = () => {
      const tree = renderFn!(mockView);
      const row = findUiNode(
        tree,
        (node, props) => node.type === "settingsRow" && props.key === "colony-board.status",
      );
      expect(row).toBeDefined();
      return String(getNodeProps(row!).description ?? "");
    };

    colonyCount = 0;
    const desc0 = getStatusDesc();
    expect(desc0).toContain("0 colonies recorded");
    expect(desc0).not.toContain("colonys");

    colonyCount = 1;
    const desc1 = getStatusDesc();
    expect(desc1).toContain("1 colony recorded");
    expect(desc1).not.toContain("colonys");

    colonyCount = 2;
    const desc2 = getStatusDesc();
    expect(desc2).toContain("2 colonies recorded");
    expect(desc2).not.toContain("colonys");
  });

  test("Phase 0: control_dialog resets scroll container key on picker toggle and closes stale picker on open()", async () => {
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
      session: { id: "ses_ctrl_scroll", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method) => {
        if (method === "listColonies") return { ok: true, json: { output: { colonies: [] } } };
        if (method === "getColonySnapshot") return { ok: true, json: { output: { colony: null } } };
        if (method === "getRoleConfig") {
          return {
            ok: true,
            json: {
              output: {
                roleModels: { coordinator: "openai/gpt-5", worker: "openai/gpt-5" },
                models: [
                  { providerID: "openai", id: "gpt-5", name: "GPT-5", variants: [] },
                  { providerID: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4", variants: [] },
                ],
              },
            },
          };
        }
        return { ok: true, json: { output: {} } };
      },
    });

    const mockView = {
      Handler: (fn: (...args: unknown[]) => unknown) => fn,
    };

    try {
      initExport(harness.ctx);
      await flushMicrotasks();

      const controlDialog = harness.dialogs.find((d) => d.id === "colony-control")!;
      harness.composerPills[0]!.run();
      await flushMicrotasks();

      // Initially closed -> control-roles-scroll-all
      let tree = controlDialog.render(mockView);
      expect(
        findUiNode(tree, (_node, props) => props.key === "control-roles-scroll-all"),
      ).toBeDefined();
      expect(
        findUiNode(tree, (_node, props) => props.key === "control-roles-scroll-worker"),
      ).toBeUndefined();

      // Open worker picker -> control-roles-scroll-worker
      const workerTrigger = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "control-role-select-worker",
      );
      expect(workerTrigger).toBeDefined();
      (getNodeProps(workerTrigger!).onPress as () => void)();

      tree = controlDialog.render(mockView);
      expect(
        findUiNode(tree, (_node, props) => props.key === "control-roles-scroll-worker"),
      ).toBeDefined();
      expect(
        findUiNode(tree, (_node, props) => props.key === "control-roles-scroll-all"),
      ).toBeUndefined();

      // Close worker picker by clicking trigger again -> back to control-roles-scroll-all
      const workerTriggerOpen = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "control-role-select-worker",
      );
      (getNodeProps(workerTriggerOpen!).onPress as () => void)();
      tree = controlDialog.render(mockView);
      expect(
        findUiNode(tree, (_node, props) => props.key === "control-roles-scroll-all"),
      ).toBeDefined();

      // Open worker picker, then reopen dialog via open() without onDismiss -> resets stale picker
      const workerTriggerAgain = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "control-role-select-worker",
      );
      (getNodeProps(workerTriggerAgain!).onPress as () => void)();
      expect(
        findUiNode(
          controlDialog.render(mockView),
          (_node, props) => props.key === "control-roles-scroll-worker",
        ),
      ).toBeDefined();

      harness.composerPills[0]!.run();
      await flushMicrotasks();
      tree = controlDialog.render(mockView);
      expect(
        findUiNode(tree, (_node, props) => props.key === "control-roles-scroll-all"),
      ).toBeDefined();
      expect(
        findUiNode(tree, (_node, props) => props.key === "control-role-select-worker-panel"),
      ).toBeUndefined();
    } finally {
      harness.disposing.Fire();
    }
  });

  test("Phase 0: switching from dismissed session to fresh non-colony session refreshes titlebarContrib and renders Colony: Idle", async () => {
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
      session: { id: "ses_dismissed", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method, input) => {
        if (method === "listColonies") {
          return {
            ok: true,
            json: {
              output: {
                colonies: [{ id: "sw_done", title: "Done Colony", status: "completed" }],
              },
            },
          };
        }
        if (method === "getColonySnapshot") {
          if (input.sessionId === "ses_dismissed") {
            return {
              ok: true,
              json: {
                output: {
                  colony: { id: "sw_done", title: "Done Colony", status: "completed" },
                  members: [],
                  board_posts: [],
                  file_locks: [],
                },
              },
            };
          }
          return { ok: true, json: { output: { colony: null } } };
        }
        if (method === "getRoleConfig") {
          return { ok: true, json: { output: { roleModels: {}, models: [] } } };
        }
        return { ok: true, json: { output: {} } };
      },
    });

    const mockView = {
      Handler: (fn: (...args: unknown[]) => unknown) => fn,
    };

    try {
      initExport(harness.ctx);
      await flushMicrotasks();

      // Enable showWhenIdle
      const prevSettings = harness.storeValues.get("settings") as Record<string, unknown>;
      harness.storeValues.set("settings", { ...prevSettings, showWhenIdle: true });
      harness.storeSignals.get("settings")!.Fire();

      const titlebarItem = harness.titlebarItems[0]!;
      const titlebarContrib = harness.titlebarContribs[0]!;

      // Dismiss colony in ses_dismissed
      harness.eventSignals.get("rpc.local.opencode-colony.changed")!.Fire({
        data: { reason: "session_exited", colonyId: "sw_done", handle: "ses_dismissed" },
      });
      await flushMicrotasks();

      const refreshesBeforeSwitch = titlebarContrib._refreshes();

      // Switch to a fresh non-colony session
      harness.setSession({ id: "ses_fresh", directory: "/tmp/test-repo" });
      await flushMicrotasks();

      expect(titlebarContrib._refreshes()).toBeGreaterThan(refreshesBeforeSwitch);
      const rendered = titlebarItem.show();
      expect(rendered).toBeDefined();
      expect(rendered.label).toBe("Colony: Idle");
    } finally {
      harness.disposing.Fire();
    }
  });

  test("minimalist panel header: embedded=1 on embed URL vs omitted on external URL, single-colony title label, icon-only controls, and multi-colony switcher", async () => {
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => {
        panelContrib: ReturnType<typeof createMockContribution>;
        resetEmbed: () => void;
      };
    };

    const openedExternalUrls: string[] = [];
    const harness = createMockWindowContext({
      session: { id: "ses_min", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
    });
    const sysService = harness.ctx.GetService("System") as { OpenExternal: (url: string) => void };
    sysService.OpenExternal = (url: string) => {
      openedExternalUrls.push(url);
    };

    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_1",
        title: "Alpha Colony",
        status: "running",
        boardUrl: "http://127.0.0.1:43123/?embedded=0&keep=1",
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_1", title: "Alpha Colony", status: "running" }],
      selectedColonyId: "sw_1",
      boardUrl: "http://127.0.0.1:43123/?embedded=0&keep=1",
      sessionId: "ses_min",
      serverId: "local",
    };

    const changed = createSignal<[]>();
    const { panelContrib } = registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: sysService,
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed,
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });

    const mockView = { Handler: (fn: (...args: unknown[]) => unknown) => fn };

    try {
      const panel = harness.panels[0]!;

      // a) Single colony: title label (no select), icon-only refresh & settings, concise Exit
      const singleTree = panel.render(mockView);
      const titleLabel = findUiNode(
        singleTree,
        (node, props) => node.type === "text" && props.key === "colony-title-label",
      );
      expect(titleLabel).toBeDefined();
      expect(titleLabel!.args[0]).toBe("Alpha Colony");
      expect(
        findUiNode(singleTree, (node, props) => node.type === "select" && props.key === "colony-select"),
      ).toBeUndefined();

      const refreshBtn = findUiNode(
        singleTree,
        (node, props) => node.type === "button" && props.key === "colony-refresh",
      );
      expect(refreshBtn).toBeDefined();
      expect(getNodeProps(refreshBtn!).icon).toBe("refresh");
      expect(getNodeProps(refreshBtn!).text).toBeUndefined();

      const settingsBtn = findUiNode(
        singleTree,
        (node, props) => node.type === "button" && props.key === "colony-settings",
      );
      expect(settingsBtn).toBeDefined();
      expect(getNodeProps(settingsBtn!).icon).toBe("settings-gear");
      expect(getNodeProps(settingsBtn!).text).toBeUndefined();

      const exitBtn = findUiNode(
        singleTree,
        (node, props) => node.type === "button" && props.key === "colony-exit",
      );
      expect(exitBtn).toBeDefined();
      expect(getNodeProps(exitBtn!).text).toBe("Exit");
      expect(getNodeProps(exitBtn!).label).toBe("Exit Colony");

      // Embedded URL passed to CreateAsync contains embedded=1 (and strips prior embedded=0)
      expect(harness.embedCreateCalls).toHaveLength(1);
      const createdUrl = (harness.embedCreateCalls[0] as { url: string }).url;
      expect(createdUrl).toContain("embedded=1");
      expect(createdUrl).not.toContain("embedded=0");
      expect(createdUrl).toContain("keep=1");

      // External "Open in Browser" URL omits embedded=1
      const openBrowserBtn = findUiNode(
        singleTree,
        (node, props) => node.type === "button" && props.key === "colony-loading-open-browser",
      );
      expect(openBrowserBtn).toBeDefined();
      (getNodeProps(openBrowserBtn!).onPress as () => void)();
      expect(openedExternalUrls).toHaveLength(1);
      expect(openedExternalUrls[0]).not.toContain("embedded=");
      expect(openedExternalUrls[0]).toContain("keep=1");

      await flushMicrotasks();

      // Navigate URL on refresh also contains embedded=1
      (getNodeProps(refreshBtn!).onPress as () => void)();
      panel.render(mockView);
      expect(harness.embedNavigateCalls.length).toBeGreaterThanOrEqual(1);
      const navigatedUrl = String(harness.embedNavigateCalls[harness.embedNavigateCalls.length - 1]![1]);
      expect(navigatedUrl).toContain("embedded=1");
      expect(navigatedUrl).not.toContain("embedded=0");

      // Native fallback "Open in Browser" URL also omits embedded=1
      harness.setEmbedsAvailable(false);
      const nativeBtn = findUiNode(
        panel.render(mockView),
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      (getNodeProps(nativeBtn!).onPress as () => void)();
      // Toggle back to web mode while embeds unavailable to trigger reason + colony-open-external
      const webBtn = findUiNode(
        panel.render(mockView),
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      (getNodeProps(webBtn!).onPress as () => void)();
      expect(panelContrib._refreshes()).toBeGreaterThan(0);

      // c) Multi-colony: renders colony-select switcher dropdown (and no colony-title-label)
      state.colonies = [
        { id: "sw_1", title: "Alpha Colony", status: "running" },
        { id: "sw_2", title: "Beta Colony", status: "paused" },
      ];
      const multiTree = panel.render(mockView);
      expect(
        findUiNode(multiTree, (node, props) => node.type === "select" && props.key === "colony-select"),
      ).toBeDefined();
      expect(
        findUiNode(multiTree, (node, props) => node.type === "text" && props.key === "colony-title-label"),
      ).toBeUndefined();
    } finally {
      harness.disposing.Fire();
    }
  });

  test("session switch invalidates an in-flight snapshot before Session B refreshes", async () => {
    const initExport = loadGuiCommonJs(join(GUI_DIR, "init.js"), {
      "@opencode/plugin": { defineWindow: (fn: (ctx: unknown) => void) => fn },
      "@opencode/ui": createUiMock(),
    }) as (ctx: unknown) => void;
    let resolveSessionA!: (value: unknown) => void;
    let deferA = true;
    const harness = createMockWindowContext({
      session: { id: "ses_a", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method, input) => {
        if (method === "listColonies") return { ok: true, json: { output: { colonies: [{ id: "sw_a", title: "A", status: "running" }] } } };
        if (method === "getColonySnapshot") {
          if (input.sessionId === "ses_a" && deferA) {
            deferA = false;
            return await new Promise((resolve) => { resolveSessionA = resolve; });
          }
          return { ok: true, json: { output: { colony: null, boardUrl: "", members: [], board_posts: [], file_locks: [] } } };
        }
        return { ok: true, json: { output: {} } };
      },
    });
    try {
      initExport(harness.ctx);
      await flushMicrotasks();
      harness.setSession({ id: "ses_b", directory: "/tmp/test-repo" });
      resolveSessionA({ ok: true, json: { output: {
        colony: { id: "sw_a", title: "Session A Colony", status: "running" },
        boardUrl: "http://127.0.0.1:43123/session-a", members: [], board_posts: [], file_locks: [],
      } } });
      await flushMicrotasks(40);

      const panel = harness.panels.find((item) => item.id === "colony")!;
      expect(panel.enabled()).toBe(false);
      expect(JSON.stringify(panel.render({ Handler: (fn: (...args: unknown[]) => unknown) => fn }))).not.toContain("session-a");
      expect(harness.titlebarItems[0]!.show()).toBeUndefined();
    } finally {
      harness.disposing.Fire();
    }
  });

  test("exit invalidates an in-flight running snapshot and keeps the session dismissed", async () => {
    const initExport = loadGuiCommonJs(join(GUI_DIR, "init.js"), {
      "@opencode/plugin": { defineWindow: (fn: (ctx: unknown) => void) => fn },
      "@opencode/ui": createUiMock(),
    }) as (ctx: unknown) => void;
    let resolveSnapshot!: (value: unknown) => void;
    let deferred = true;
    const harness = createMockWindowContext({
      session: { id: "ses_exit", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method) => {
        if (method === "listColonies") return { ok: true, json: { output: { colonies: [{ id: "sw_exit", title: "Exit", status: "running" }] } } };
        if (method === "getColonySnapshot" && deferred) {
          deferred = false;
          return await new Promise((resolve) => { resolveSnapshot = resolve; });
        }
        if (method === "completeColony") return { ok: true, json: { output: { ok: true, status: "completed", colony_id: "sw_exit" } } };
        return { ok: true, json: { output: {} } };
      },
    });
    try {
      initExport(harness.ctx);
      await flushMicrotasks();
      const exitCommand = harness.commands.find((item) => item.id === "exit-session")!;
      (exitCommand.run as () => void)();
      await flushMicrotasks();
      resolveSnapshot({ ok: true, json: { output: {
        colony: { id: "sw_exit", title: "Exit Colony", status: "running" },
        boardUrl: "http://127.0.0.1:43123/exited", members: [], board_posts: [], file_locks: [],
      } } });
      await flushMicrotasks(40);

      const panel = harness.panels.find((item) => item.id === "colony")!;
      expect(panel.enabled()).toBe(false);
      expect(JSON.stringify(panel.render({ Handler: (fn: (...args: unknown[]) => unknown) => fn }))).not.toContain("exited");
      expect(harness.titlebarItems[0]!.show()).toBeUndefined();
    } finally {
      harness.disposing.Fire();
    }
  });

  test("rejected exit keeps Colony UI active and reports the RPC error", async () => {
    const initExport = loadGuiCommonJs(join(GUI_DIR, "init.js"), {
      "@opencode/plugin": { defineWindow: (fn: (ctx: unknown) => void) => fn },
      "@opencode/ui": createUiMock(),
    }) as (ctx: unknown) => void;
    const rejection = "Only @coordinator may complete the colony.";
    const harness = createMockWindowContext({
      session: { id: "ses_rejected_exit", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method) => {
        if (method === "listColonies") return { ok: true, json: { output: { colonies: [{ id: "sw_rejected", title: "Rejected", status: "running" }] } } };
        if (method === "getColonySnapshot") return { ok: true, json: { output: {
          colony: { id: "sw_rejected", title: "Rejected", status: "running" },
          boardUrl: "http://127.0.0.1:43123/", members: [], board_posts: [], file_locks: [],
        } } };
        if (method === "completeColony") return { ok: true, json: { output: { ok: false, error: rejection } } };
        return { ok: true, json: { output: {} } };
      },
    });
    try {
      initExport(harness.ctx);
      await flushMicrotasks(40);
      (harness.commands.find((item) => item.id === "exit-session")!.run as () => void)();
      await flushMicrotasks(40);

      expect(harness.panels.find((item) => item.id === "colony")!.enabled("ses_rejected_exit")).toBe(true);
      expect(harness.toasts.some((toast) =>
        typeof toast === "object" && toast !== null &&
        (toast as { title?: string }).title === "Exited Colony mode",
      )).toBe(false);
      expect(harness.toasts.some((toast) =>
        typeof toast === "object" && toast !== null &&
        (toast as { title?: string }).title === "Could not exit Colony mode",
      )).toBe(true);
      expect(harness.titlebarItems[0]!.show()).toBeDefined();
    } finally {
      harness.disposing.Fire();
    }
  });

  test("delayed exit event for colony A keeps replacement colony B active in the same session", async () => {
    const initExport = loadGuiCommonJs(join(GUI_DIR, "init.js"), {
      "@opencode/plugin": { defineWindow: (fn: (ctx: unknown) => void) => fn },
      "@opencode/ui": createUiMock(),
    }) as (ctx: unknown) => void;
    let active = { id: "sw_a", title: "Colony A", status: "running" };
    const harness = createMockWindowContext({
      session: { id: "ses_reenter", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method) => {
        if (method === "listColonies") return { ok: true, json: { output: { colonies: [active] } } };
        if (method === "getColonySnapshot") return { ok: true, json: { output: {
          colony: active,
          boardUrl: `http://127.0.0.1:43123/${active.id}`,
          members: [],
          board_posts: [],
          file_locks: [],
        } } };
        return { ok: true, json: { output: {} } };
      },
    });
    try {
      initExport(harness.ctx);
      await flushMicrotasks(40);
      const panel = harness.panels.find((item) => item.id === "colony")!;
      expect(JSON.stringify(panel.render({ Handler: (fn: (...args: unknown[]) => unknown) => fn }))).toContain("Colony A");

      // Replacement colony B starts in the same session.
      active = { id: "sw_b", title: "Colony B", status: "running" };
      harness.eventSignals.get("rpc.local.opencode-colony.changed")!.Fire({
        data: { reason: "colony_created", colonyId: "sw_b" },
      });
      await flushMicrotasks(40);
      expect(panel.enabled("ses_reenter")).toBe(true);
      expect(JSON.stringify(panel.render({ Handler: (fn: (...args: unknown[]) => unknown) => fn }))).toContain("Colony B");

      // Delayed exit event from colony A must not clear or dismiss colony B.
      harness.eventSignals.get("rpc.local.opencode-colony.changed")!.Fire({
        data: { data: { reason: "session_exited", colonyId: "sw_a", handle: "ses_reenter" } },
      });
      await flushMicrotasks(40);

      expect(harness.hiddenPanels).toHaveLength(0);
      expect(panel.enabled("ses_reenter")).toBe(true);
      expect(JSON.stringify(panel.render({ Handler: (fn: (...args: unknown[]) => unknown) => fn }))).toContain("Colony B");
      expect(harness.titlebarItems[0]!.show()).toBeDefined();
      expect(harness.composerPills[0]!.show({ directory: "/tmp/test-repo" })).toBeDefined();
    } finally {
      harness.disposing.Fire();
    }
  });

  test("delayed exit RPC response for colony A keeps replacement colony B active in the same session", async () => {
    const initExport = loadGuiCommonJs(join(GUI_DIR, "init.js"), {
      "@opencode/plugin": { defineWindow: (fn: (ctx: unknown) => void) => fn },
      "@opencode/ui": createUiMock(),
    }) as (ctx: unknown) => void;
    let active = { id: "sw_a", title: "Colony A", status: "running" };
    let resolveExit!: (value: unknown) => void;
    let exitCalls = 0;
    const harness = createMockWindowContext({
      session: { id: "ses_reenter_rpc", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method, input) => {
        if (method === "listColonies") return { ok: true, json: { output: { colonies: [active] } } };
        if (method === "getColonySnapshot") return { ok: true, json: { output: {
          colony: active,
          boardUrl: `http://127.0.0.1:43123/${active.id}`,
          members: [],
          board_posts: [],
          file_locks: [],
        } } };
        if (method === "completeColony") {
          exitCalls += 1;
          expect(input.colonyId).toBe("sw_a");
          return await new Promise((resolve) => { resolveExit = resolve; });
        }
        return { ok: true, json: { output: {} } };
      },
    });
    try {
      initExport(harness.ctx);
      await flushMicrotasks(40);
      const panel = harness.panels.find((item) => item.id === "colony")!;
      (harness.commands.find((item) => item.id === "exit-session")!.run as () => void)();
      await flushMicrotasks();
      expect(exitCalls).toBe(1);

      // While the exit RPC for A is still in flight, colony B starts in the same session.
      active = { id: "sw_b", title: "Colony B", status: "running" };
      harness.eventSignals.get("rpc.local.opencode-colony.changed")!.Fire({
        data: { reason: "colony_created", colonyId: "sw_b" },
      });
      await flushMicrotasks(40);
      expect(JSON.stringify(panel.render({ Handler: (fn: (...args: unknown[]) => unknown) => fn }))).toContain("Colony B");

      // Now the delayed exit response for A arrives.
      resolveExit({ ok: true, json: { output: { ok: true, status: "completed", colony_id: "sw_a" } } });
      await flushMicrotasks(40);

      expect(harness.hiddenPanels).toHaveLength(0);
      expect(panel.enabled("ses_reenter_rpc")).toBe(true);
      expect(JSON.stringify(panel.render({ Handler: (fn: (...args: unknown[]) => unknown) => fn }))).toContain("Colony B");
      expect(harness.titlebarItems[0]!.show()).toBeDefined();
      expect(harness.toasts.some((toast) =>
        typeof toast === "object" && toast !== null &&
        (toast as { title?: string }).title === "Exited Colony mode",
      )).toBe(false);
    } finally {
      harness.disposing.Fire();
    }
  });

  for (const [name, completeResponse] of [
    ["transport failure", { ok: false, status: 503, error: "rpc.unavailable" }],
    [
      "completing partial failure",
      { ok: true, json: { output: { ok: false, status: "completing", partial: true, error: "finalizeColony: database is locked" } } },
    ],
    ["malformed empty envelope", { ok: true, json: null }],
  ] as const) {
    test(`exit ${name} preserves Colony UI and reports an error`, async () => {
      const initExport = loadGuiCommonJs(join(GUI_DIR, "init.js"), {
        "@opencode/plugin": { defineWindow: (fn: (ctx: unknown) => void) => fn },
        "@opencode/ui": createUiMock(),
      }) as (ctx: unknown) => void;
      const harness = createMockWindowContext({
        session: { id: "ses_exit_guard", directory: "/tmp/test-repo" },
        rpcHandler: async (_pluginId, method) => {
          if (method === "listColonies") return { ok: true, json: { output: { colonies: [{ id: "sw_guard", title: "Guard", status: "running" }] } } };
          if (method === "getColonySnapshot") return { ok: true, json: { output: {
            colony: { id: "sw_guard", title: "Guard", status: "running" },
            boardUrl: "http://127.0.0.1:43123/", members: [], board_posts: [], file_locks: [],
          } } };
          if (method === "completeColony") return completeResponse;
          return { ok: true, json: { output: {} } };
        },
      });
      try {
        initExport(harness.ctx);
        await flushMicrotasks(40);
        (harness.commands.find((item) => item.id === "exit-session")!.run as () => void)();
        await flushMicrotasks(40);

        expect(harness.panels.find((item) => item.id === "colony")!.enabled("ses_exit_guard")).toBe(true);
        expect(harness.toasts.some((toast) =>
          typeof toast === "object" && toast !== null &&
          (toast as { title?: string }).title === "Exited Colony mode",
        )).toBe(false);
        expect(harness.toasts.some((toast) =>
          typeof toast === "object" && toast !== null &&
          (toast as { title?: string }).title === "Could not exit Colony mode",
        )).toBe(true);
      } finally {
        harness.disposing.Fire();
      }
    });
  }

  test("completing colony still offers the Complete action in the panel", async () => {
    const initExport = loadGuiCommonJs(join(GUI_DIR, "init.js"), {
      "@opencode/plugin": { defineWindow: (fn: (ctx: unknown) => void) => fn },
      "@opencode/ui": createUiMock(),
    }) as (ctx: unknown) => void;
    const harness = createMockWindowContext({
      session: { id: "ses_completing_btn", directory: "/tmp/test-repo" },
      rpcHandler: async (_pluginId, method) => {
        if (method === "listColonies") return { ok: true, json: { output: { colonies: [{ id: "sw_comp", title: "Comp", status: "completing" }] } } };
        if (method === "getColonySnapshot") return { ok: true, json: { output: {
          colony: { id: "sw_comp", title: "Comp", status: "completing" },
          boardUrl: "http://127.0.0.1:43123/", members: [], board_posts: [], file_locks: [],
        } } };
        return { ok: true, json: { output: {} } };
      },
    });
    try {
      initExport(harness.ctx);
      await flushMicrotasks(40);
      const panel = harness.panels.find((item) => item.id === "colony")!;
      const rendered = JSON.stringify(panel.render({ Handler: (fn: (...args: unknown[]) => unknown) => fn }));
      expect(rendered).toContain("colony-complete");
    } finally {
      harness.disposing.Fire();
    }
  });
});
