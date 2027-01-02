import { describe, expect, jest, test } from "bun:test";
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
      Engine: () => ({ state: "ready", downloads: false, policy: false }),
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


function embedReady(url: string) {
  return {
    status: "ready",
    url,
    title: "Colony Board",
    loading: false,
    canGoBack: false,
    canGoForward: false,
  };
}

function embedLoading(url = "about:blank") {
  return {
    status: "loading",
    url,
    title: "Colony Board",
    loading: true,
    canGoBack: false,
    canGoForward: false,
  };
}

function createColonyPanelRig(options: {
  sessionId: string;
  boardUrl: string;
  colonyId: string;
  title?: string;
  colonies?: Array<{ id: string; title: string; status: string }>;
  selectedColonyId?: string | null;
  embedCreateAsync?: (opts: unknown) => Promise<string>;
  embedAvailable?: () => boolean;
  onRefresh?: () => void;
}) {
  const uiMock = createUiMock();
  const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
    "@opencode/ui": uiMock,
  }) as {
    registerColonyPanel: (deps: Record<string, unknown>) => {
      panelContrib: ReturnType<typeof createMockContribution>;
      resetEmbed: () => void;
    };
  };
  const harness = createMockWindowContext({
    session: { id: options.sessionId, directory: "/tmp/test-repo" },
    rpcHandler: async () => ({ ok: true, json: { output: {} } }),
    embedCreateAsync: options.embedCreateAsync,
    embedAvailable: options.embedAvailable,
  });
  const title = options.title ?? "Colony";
  const colonies = options.colonies ?? [{ id: options.colonyId, title, status: "running" }];
  const state: Record<string, any> = {
    activeForThisSession: true,
    sidebarShow: true,
    snapshot: {
      colonyId: options.colonyId,
      title,
      status: "running",
      boardUrl: options.boardUrl,
      members: [],
      posts: [],
      locks: [],
    },
    colonies,
    selectedColonyId:
      options.selectedColonyId === undefined ? options.colonyId : options.selectedColonyId,
    boardUrl: options.boardUrl,
    sessionId: options.sessionId,
    serverId: "local",
  };
  registerColonyPanel({
    ctx: harness.ctx,
    Embeds: harness.ctx.GetService("Embeds"),
    Browser: harness.ctx.GetService("Browser"),
    Theme: harness.ctx.GetService("Theme"),
    Tabs: harness.ctx.GetService("Tabs"),
    Layout: harness.ctx.GetService("Layout"),
    System: harness.ctx.GetService("System"),
    Dialog: harness.ctx.GetService("Dialog"),
    Toast: harness.ctx.GetService("Toast"),
    changed: createSignal(),
    getState: () => state,
    onSelectColony: () => {},
    onRefresh: options.onRefresh ?? (() => {}),
    onCompleteColony: async () => {},
    onExitColonyMode: async () => {},
    onOpenSettings: () => {},
  });
  const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
  return { harness, state, view, panel: harness.panels[0]! };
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
      harness.setEmbedState("embed_1", {
        status: "ready",
        url: "http://127.0.0.1:43123/a",
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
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
      harness.setEmbedState("embed_2", {
        status: "ready",
        url: "http://127.0.0.1:43123/a",
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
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

  test("panel first open keeps the loading placeholder while a cold embed loads and mounts the embed when ready without reopen", async () => {
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_cold_open", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_cold",
    });
    const boardUrl = "http://127.0.0.1:43123/?token=cold";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_cold",
        title: "Cold First Open",
        status: "completed",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_cold", title: "Cold First Open", status: "completed" }],
      selectedColonyId: "sw_cold",
      boardUrl,
      sessionId: "ses_cold_open",
      serverId: "local",
    };
    // Right after CreateAsync resolves the surface exists but the cold web
    // engine has not painted the board yet.
    harness.setEmbedState("embed_cold", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);

      // While the embed is loading the panel must keep the in-panel loading
      // placeholder instead of mounting a bare embed surface (blank white).
      const loadingTree = panel.render(view);
      expect(
        findUiNode(loadingTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          loadingTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();

      // The 1800ms cold-start watchdog must wait out the loading grace window
      // instead of re-navigating a cold engine mid-load.
      await new Promise((resolve) => setTimeout(resolve, 1900));
      expect(harness.embedNavigateCalls).toHaveLength(0);
      const stillLoadingTree = panel.render(view);
      expect(
        findUiNode(stillLoadingTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          stillLoadingTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();

      // Once the board document is actually ready, the same embed mounts
      // without the user closing/reopening the panel.
      harness.setEmbedState("embed_cold", {
        status: "ready",
        url: boardUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_cold");
      const readyTree = panel.render(view);
      expect(
        findUiNode(readyTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();
      expect(
        findUiNode(
          readyTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("panel first open before the snapshot arrives shows the placeholder once the embed starts and mounts it when ready without reopen", async () => {
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_presnap", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_presnap",
    });
    const boardUrl = "http://127.0.0.1:43124/?token=presnap";
    const state: Record<string, any> = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: null,
      colonies: [],
      selectedColonyId: null,
      boardUrl: "",
      sessionId: "ses_presnap",
      serverId: "local",
    };
    harness.setEmbedState("embed_presnap", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      // First open while the initial snapshot poll is still in flight.
      const emptyTree = panel.render(view);
      expect(findUiNode(emptyTree, (_node, props) => props.key === "colony-empty")).toBeDefined();
      expect(harness.embedCreateCalls).toHaveLength(0);

      // The snapshot arrives; the panel starts the embed and keeps the loading
      // placeholder while it cold-loads, without needing a reopen.
      state.snapshot = {
        colonyId: "sw_presnap",
        title: "Pre-Snapshot Colony",
        status: "completed",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      };
      state.colonies = [{ id: "sw_presnap", title: "Pre-Snapshot Colony", status: "completed" }];
      state.selectedColonyId = "sw_presnap";
      state.boardUrl = boardUrl;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);
      const loadingTree = panel.render(view);
      expect(
        findUiNode(loadingTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          loadingTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();

      harness.setEmbedState("embed_presnap", {
        status: "ready",
        url: boardUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_presnap");
      const readyTree = panel.render(view);
      expect(
        findUiNode(readyTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();
      expect(
        findUiNode(
          readyTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("panel keeps an already-shown embed mounted while reloading instead of flickering back to the placeholder", async () => {
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_reload", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_reload",
    });
    const boardUrl = "http://127.0.0.1:43125/?token=reload";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_reload",
        title: "Reload Colony",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_reload", title: "Reload Colony", status: "running" }],
      selectedColonyId: "sw_reload",
      boardUrl,
      sessionId: "ses_reload",
      serverId: "local",
    };
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      harness.setEmbedState("embed_reload", {
        status: "ready",
        url: boardUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();

      const initialTree = panel.render(view);
      expect(
        findUiNode(
          initialTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();

      // Clicking Refresh navigates the embed and the host reports loading.
      const refreshBtn = findUiNode(
        initialTree,
        (node, props) => node.type === "button" && props.key === "colony-refresh",
      );
      expect(refreshBtn).toBeDefined();
      harness.setEmbedState("embed_reload", {
        status: "loading",
        url: boardUrl,
        title: "Colony Board",
        loading: true,
        canGoBack: false,
        canGoForward: false,
      });
      (getNodeProps(refreshBtn!).onPress as () => void)();
      const reloadingTree = panel.render(view);
      expect(harness.embedNavigateCalls.at(-1)?.[0]).toBe("embed_reload");
      expect(
        findUiNode(
          reloadingTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(
        findUiNode(reloadingTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();

      // A host state change while reloading still keeps the shown embed mounted.
      harness.fireEmbedsChanged("embed_reload");
      const changedTree = panel.render(view);
      expect(
        findUiNode(
          changedTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(
        findUiNode(changedTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();

      // Once the reload completes the embed remains mounted and no new embed is created.
      harness.setEmbedState("embed_reload", {
        status: "ready",
        url: boardUrl + "&_r=1",
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_reload");
      const reloadedTree = panel.render(view);
      expect(
        findUiNode(
          reloadedTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("cold-start watchdog survives a Native mode switch and recovers a stuck cold embed after returning to Web", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_native_watchdog", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_native_watchdog",
    });
    const boardUrl = "http://127.0.0.1:43126/?token=native";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_native",
        title: "Native Switch",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_native", title: "Native Switch", status: "running" }],
      selectedColonyId: "sw_native",
      boardUrl,
      sessionId: "ses_native_watchdog",
      serverId: "local",
    };
    harness.setEmbedState("embed_native_watchdog", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);

      // Switch to Native before the first 1800ms watchdog tick.
      let tree = panel.render(view);
      const toNative = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toNative).toBeDefined();
      (getNodeProps(toNative!).onPress as () => void)();
      tree = panel.render(view);
      expect(findUiNode(tree, (_node, props) => props.key === "colony-native-board")).toBeDefined();

      // Watchdog ticks fire while Native: defer without navigating the unseen embed.
      jest.advanceTimersByTime(1800);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      jest.advanceTimersByTime(1800);
      expect(harness.embedNavigateCalls).toHaveLength(0);

      // Back to Web while the cold embed is still loading.
      const toWeb = findUiNode(
        panel.render(view),
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toWeb).toBeDefined();
      (getNodeProps(toWeb!).onPress as () => void)();
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();

      // The loading grace still holds until 6s from first cold start, then retries once.
      jest.advanceTimersByTime(2399);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]?.[0]).toBe("embed_native_watchdog");

      // No navigation storm later.
      jest.advanceTimersByTime(12000);
      expect(harness.embedNavigateCalls).toHaveLength(1);

      // Once ready, the recovered embed mounts.
      harness.setEmbedState("embed_native_watchdog", {
        status: "ready",
        url: boardUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_native_watchdog");
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("cold-start watchdog defers a ready about:blank embed while Native, retries once after returning to Web, and is cleared on dispose", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_native_blank", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_native_blank",
    });
    const boardUrl = "http://127.0.0.1:43127/?token=blank";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_blank",
        title: "Blank Native Switch",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_blank", title: "Blank Native Switch", status: "running" }],
      selectedColonyId: "sw_blank",
      boardUrl,
      sessionId: "ses_native_blank",
      serverId: "local",
    };
    harness.setEmbedState("embed_native_blank", {
      status: "ready",
      url: "about:blank",
      title: "Colony Board",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);

      const toNative = findUiNode(
        panel.render(view),
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toNative).toBeDefined();
      (getNodeProps(toNative!).onPress as () => void)();

      jest.advanceTimersByTime(1800);
      jest.advanceTimersByTime(1800);
      expect(harness.embedNavigateCalls).toHaveLength(0);

      const toWeb = findUiNode(
        panel.render(view),
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      (getNodeProps(toWeb!).onPress as () => void)();
      const webTree = panel.render(view);
      expect(
        findUiNode(webTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();

      jest.advanceTimersByTime(1799);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]?.[0]).toBe("embed_native_blank");

      jest.advanceTimersByTime(12000);
      expect(harness.embedNavigateCalls).toHaveLength(1);

      // Dispose clears any watchdog that could still be pending.
      const disposeHarness = createMockWindowContext({
        session: { id: "ses_native_dispose", directory: "/tmp/test-repo" },
        rpcHandler: async () => ({ ok: true, json: { output: {} } }),
        embedCreateAsync: async () => "embed_native_dispose",
      });
      const disposeState = {
        ...state,
        sessionId: "ses_native_dispose",
      };
      disposeHarness.setEmbedState("embed_native_dispose", {
        status: "loading",
        url: "about:blank",
        title: "Colony Board",
        loading: true,
        canGoBack: false,
        canGoForward: false,
      });
      registerColonyPanel({
        ctx: disposeHarness.ctx,
        Embeds: disposeHarness.ctx.GetService("Embeds"),
        Browser: disposeHarness.ctx.GetService("Browser"),
        Theme: disposeHarness.ctx.GetService("Theme"),
        Tabs: disposeHarness.ctx.GetService("Tabs"),
        Layout: disposeHarness.ctx.GetService("Layout"),
        System: disposeHarness.ctx.GetService("System"),
        Dialog: disposeHarness.ctx.GetService("Dialog"),
        Toast: disposeHarness.ctx.GetService("Toast"),
        changed: createSignal(),
        getState: () => disposeState,
        onSelectColony: () => {},
        onRefresh: () => {},
        onCompleteColony: async () => {},
        onExitColonyMode: async () => {},
        onOpenSettings: () => {},
      });
      const disposePanel = disposeHarness.panels[0]!;
      disposePanel.render(view);
      await flushMicrotasks();
      const disposeNative = findUiNode(
        disposePanel.render(view),
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      (getNodeProps(disposeNative!).onPress as () => void)();
      jest.advanceTimersByTime(1800);
      disposeHarness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(disposeHarness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("cold-start watchdog recovers exactly at the loading grace deadline after a late Native-to-Web switch", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_grace_deadline", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_grace_deadline",
    });
    const boardUrl = "http://127.0.0.1:43130/?token=grace";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_grace",
        title: "Grace Deadline",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_grace", title: "Grace Deadline", status: "running" }],
      selectedColonyId: "sw_grace",
      boardUrl,
      sessionId: "ses_grace_deadline",
      serverId: "local",
    };
    harness.setEmbedState("embed_grace_deadline", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);

      // Switch to Native before the first watchdog tick and stay there until 5500ms.
      const toNative = findUiNode(
        panel.render(view),
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toNative).toBeDefined();
      (getNodeProps(toNative!).onPress as () => void)();
      jest.advanceTimersByTime(5500);
      expect(harness.embedNavigateCalls).toHaveLength(0);

      // Return to Web at 5500ms: recovery must fire at the 6000ms grace deadline,
      // not one extra 1800ms watchdog tick later at 7200ms.
      const toWeb = findUiNode(
        panel.render(view),
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toWeb).toBeDefined();
      (getNodeProps(toWeb!).onPress as () => void)();
      const webTree = panel.render(view);
      expect(
        findUiNode(webTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();

      jest.advanceTimersByTime(499);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]?.[0]).toBe("embed_grace_deadline");

      // No navigation storm later, and dispose leaves no timers or navigations behind.
      jest.advanceTimersByTime(12000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(12000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("cold-start watchdog holds the 6000ms loading grace on continuous Web loads and clears a pending deadline immediately on dispose", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_grace_web", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_grace_web",
    });
    const boardUrl = "http://127.0.0.1:43131/?token=graceweb";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_grace_web",
        title: "Grace Web",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_grace_web", title: "Grace Web", status: "running" }],
      selectedColonyId: "sw_grace_web",
      boardUrl,
      sessionId: "ses_grace_web",
      serverId: "local",
    };
    harness.setEmbedState("embed_grace_web", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);

      jest.advanceTimersByTime(1800);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      jest.advanceTimersByTime(4199);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]?.[0]).toBe("embed_grace_web");
      jest.advanceTimersByTime(12000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);

      // A pending grace deadline is cleared immediately on dispose, before advancing timers.
      const disposeHarness = createMockWindowContext({
        session: { id: "ses_grace_dispose", directory: "/tmp/test-repo" },
        rpcHandler: async () => ({ ok: true, json: { output: {} } }),
        embedCreateAsync: async () => "embed_grace_dispose",
      });
      const disposeState = {
        ...state,
        selectedColonyId: "sw_grace_web",
        sessionId: "ses_grace_dispose",
      };
      disposeHarness.setEmbedState("embed_grace_dispose", {
        status: "loading",
        url: "about:blank",
        title: "Colony Board",
        loading: true,
        canGoBack: false,
        canGoForward: false,
      });
      registerColonyPanel({
        ctx: disposeHarness.ctx,
        Embeds: disposeHarness.ctx.GetService("Embeds"),
        Browser: disposeHarness.ctx.GetService("Browser"),
        Theme: disposeHarness.ctx.GetService("Theme"),
        Tabs: disposeHarness.ctx.GetService("Tabs"),
        Layout: disposeHarness.ctx.GetService("Layout"),
        System: disposeHarness.ctx.GetService("System"),
        Dialog: disposeHarness.ctx.GetService("Dialog"),
        Toast: disposeHarness.ctx.GetService("Toast"),
        changed: createSignal(),
        getState: () => disposeState,
        onSelectColony: () => {},
        onRefresh: () => {},
        onCompleteColony: async () => {},
        onExitColonyMode: async () => {},
        onOpenSettings: () => {},
      });
      const disposePanel = disposeHarness.panels[0]!;
      disposePanel.render(view);
      await flushMicrotasks();
      jest.advanceTimersByTime(5400);
      expect(disposeHarness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);
      disposeHarness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(disposeHarness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("cold-start watchdog recovers a stale ready wrong-colony document with one bounded navigation and mounts once the correct board is ready", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_stale_ready", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_stale_ready",
    });
    const boardUrl = "http://127.0.0.1:43135/?token=stale";
    const selectedReadyUrl =
      "http://127.0.0.1:43135/?token=stale&colonyId=sw_stale_a&conversationId=ses_stale_ready&embedded=1";
    const staleReadyUrl =
      "http://127.0.0.1:43135/?token=stale&colonyId=sw_stale_b&conversationId=ses_stale_ready&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_stale_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_stale_a", title: "Colony A", status: "running" },
        { id: "sw_stale_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_stale_a",
      boardUrl,
      sessionId: "ses_stale_ready",
      serverId: "local",
    };
    harness.setEmbedState("embed_stale_ready", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);

      // The final host event reports a ready document on the correct origin/path
      // but for a different colony. It must not cancel recovery.
      harness.setEmbedState("embed_stale_ready", {
        status: "ready",
        url: staleReadyUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_stale_ready");
      const staleTree = panel.render(view);
      expect(
        findUiNode(staleTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          staleTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(1799);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]?.[0]).toBe("embed_stale_ready");
      expect(harness.embedNavigateCalls[0]?.[1]).toBe(selectedReadyUrl);

      // Bounded: no navigation storm and no timers left behind.
      jest.advanceTimersByTime(12000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);
      const recoveredTree = panel.render(view);
      expect(
        findUiNode(recoveredTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();

      // A correct ready document for the selected board mounts the same embed.
      harness.setEmbedState("embed_stale_ready", {
        status: "ready",
        url: selectedReadyUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_stale_ready");
      const mountedTree = panel.render(view);
      expect(
        findUiNode(
          mountedTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);

      // Dispose leaves no pending timers and no further navigation.
      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("cold-start watchdog recovers a ready cold embed reporting the wrong port with one bounded navigation", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_wrong_port_recovery", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_wrong_port_ready",
    });
    const boardUrl = "http://127.0.0.1:43136/?token=wrongport";
    const selectedReadyUrl =
      "http://127.0.0.1:43136/?token=wrongport&colonyId=sw_wrong_port&conversationId=ses_wrong_port_recovery&embedded=1";
    const wrongPortUrl =
      "http://127.0.0.1:43137/?token=wrongport&colonyId=sw_wrong_port&conversationId=ses_wrong_port_recovery&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_wrong_port",
        title: "Wrong Port Colony",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_wrong_port", title: "Wrong Port Colony", status: "running" }],
      selectedColonyId: "sw_wrong_port",
      boardUrl,
      sessionId: "ses_wrong_port_recovery",
      serverId: "local",
    };
    // The embed is already ready on a different board port when CreateAsync resolves.
    harness.setEmbedState("embed_wrong_port_ready", {
      status: "ready",
      url: wrongPortUrl,
      title: "Colony Board",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);
      const initialTree = panel.render(view);
      expect(
        findUiNode(initialTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          initialTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(1799);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]?.[0]).toBe("embed_wrong_port_ready");
      expect(harness.embedNavigateCalls[0]?.[1]).toBe(selectedReadyUrl);

      jest.advanceTimersByTime(12000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);

      harness.setEmbedState("embed_wrong_port_ready", {
        status: "ready",
        url: selectedReadyUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_wrong_port_ready");
      const mountedTree = panel.render(view);
      expect(
        findUiNode(
          mountedTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("panel shows the loading placeholder instead of the previous colony document while switching colonies in the same session", async () => {
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_colony_switch", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_colony_switch",
    });
    const boardUrl = "http://127.0.0.1:43128/?token=shared";
    const colonyAUrl =
      "http://127.0.0.1:43128/?token=shared&colonyId=sw_a&conversationId=ses_colony_switch&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43128/?token=shared&colonyId=sw_b&conversationId=ses_colony_switch&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_a", title: "Colony A", status: "running" },
        { id: "sw_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_a",
      boardUrl,
      sessionId: "ses_colony_switch",
      serverId: "local",
    };
    harness.setEmbedState("embed_colony_switch", {
      status: "ready",
      url: colonyAUrl,
      title: "Colony Board",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: (id: string) => {
        state.selectedColonyId = id;
      },
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);

      const initialTree = panel.render(view);
      expect(
        findUiNode(
          initialTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();

      // Switch to colony B through the panel's colony selector. Init updates
      // selectedColonyId and triggers a panel render while the embed still
      // reports colony A's ready document.
      const select = findUiNode(
        initialTree,
        (node, props) => node.type === "select" && props.key === "colony-select",
      );
      expect(select).toBeDefined();
      (getNodeProps(select!).onChange as (ev: { value: string }) => void)({ value: "sw_b" });
      const switchedTree = panel.render(view);
      expect(harness.embedNavigateCalls.at(-1)?.[0]).toBe("embed_colony_switch");
      expect(String(harness.embedNavigateCalls.at(-1)?.[1])).toContain("colonyId=sw_b");
      expect(
        findUiNode(switchedTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          switchedTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();

      // The embed reports navigating/about:blank for B: keep the placeholder.
      harness.setEmbedState("embed_colony_switch", {
        status: "loading",
        url: "about:blank",
        title: "Colony Board",
        loading: true,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_colony_switch");
      const loadingTree = panel.render(view);
      expect(
        findUiNode(loadingTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          loadingTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();

      // Colony B becomes ready and snapshots refresh; B mounts on the same embed.
      state.snapshot = {
        colonyId: "sw_b",
        title: "Colony B",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      };
      harness.setEmbedState("embed_colony_switch", {
        status: "ready",
        url: colonyBUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_colony_switch");
      const readyTree = panel.render(view);
      expect(
        findUiNode(readyTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();
      expect(
        findUiNode(
          readyTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("panel rejects a ready board document on the wrong port after transition evidence", async () => {
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_wrong_port", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_wrong_port",
    });
    const boardUrl = "http://127.0.0.1:43132/?token=shared";
    const colonyAUrl =
      "http://127.0.0.1:43132/?token=shared&colonyId=sw_a&conversationId=ses_wrong_port&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43132/?token=shared&colonyId=sw_b&conversationId=ses_wrong_port&embedded=1";
    const colonyBWrongPortUrl =
      "http://127.0.0.1:43199/?token=shared&colonyId=sw_b&conversationId=ses_wrong_port&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_a", title: "Colony A", status: "running" },
        { id: "sw_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_a",
      boardUrl,
      sessionId: "ses_wrong_port",
      serverId: "local",
    };
    harness.setEmbedState("embed_wrong_port", {
      status: "ready",
      url: colonyAUrl,
      title: "Colony Board",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: (id: string) => {
        state.selectedColonyId = id;
      },
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);
      // Production buildBoardUrl embeds the selected colony and session on the initial URL.
      const createdUrl = (harness.embedCreateCalls[0] as { url: string }).url;
      expect(createdUrl).toContain("colonyId=sw_a");
      expect(createdUrl).toContain("conversationId=ses_wrong_port");
      expect(createdUrl).toContain("embedded=1");

      const initialTree = panel.render(view);
      expect(
        findUiNode(
          initialTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();

      // Select colony B, then report loading/about:blank transition evidence.
      const select = findUiNode(
        initialTree,
        (node, props) => node.type === "select" && props.key === "colony-select",
      );
      expect(select).toBeDefined();
      (getNodeProps(select!).onChange as (ev: { value: string }) => void)({ value: "sw_b" });
      panel.render(view);
      harness.setEmbedState("embed_wrong_port", {
        status: "loading",
        url: "about:blank",
        title: "Colony Board",
        loading: true,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_wrong_port");
      const loadingTree = panel.render(view);
      expect(
        findUiNode(loadingTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          loadingTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();

      // Ready B document on the WRONG PORT must not mount even after transition evidence.
      harness.setEmbedState("embed_wrong_port", {
        status: "ready",
        url: colonyBWrongPortUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_wrong_port");
      const wrongPortTree = panel.render(view);
      expect(
        findUiNode(wrongPortTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          wrongPortTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();

      // Correct-port B ready document still mounts on the same embed.
      state.snapshot = {
        colonyId: "sw_b",
        title: "Colony B",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      };
      harness.setEmbedState("embed_wrong_port", {
        status: "ready",
        url: colonyBUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_wrong_port");
      const readyTree = panel.render(view);
      expect(
        findUiNode(readyTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();
      expect(
        findUiNode(
          readyTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("panel rejects a late ready previous-colony document after the selected colony has mounted", async () => {
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_late_ready", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_late_ready",
    });
    const boardUrl = "http://127.0.0.1:43133/?token=shared";
    const colonyAUrl =
      "http://127.0.0.1:43133/?token=shared&colonyId=sw_late_a&conversationId=ses_late_ready&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43133/?token=shared&colonyId=sw_late_b&conversationId=ses_late_ready&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_late_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_late_a", title: "Colony A", status: "running" },
        { id: "sw_late_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_late_a",
      boardUrl,
      sessionId: "ses_late_ready",
      serverId: "local",
    };
    harness.setEmbedState("embed_late_ready", {
      status: "ready",
      url: colonyAUrl,
      title: "Colony Board",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: (id: string) => {
        state.selectedColonyId = id;
      },
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      const initialTree = panel.render(view);
      const select = findUiNode(
        initialTree,
        (node, props) => node.type === "select" && props.key === "colony-select",
      );
      expect(select).toBeDefined();
      (getNodeProps(select!).onChange as (ev: { value: string }) => void)({ value: "sw_late_b" });
      panel.render(view);

      // Transition evidence, then colony B becomes ready and mounts.
      harness.setEmbedState("embed_late_ready", {
        status: "loading",
        url: "about:blank",
        title: "Colony Board",
        loading: true,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_late_ready");
      expect(
        findUiNode(
          panel.render(view),
          (_node, props) => props.key === "colony-embed-loading",
        ),
      ).toBeDefined();

      state.snapshot = {
        colonyId: "sw_late_b",
        title: "Colony B",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      };
      harness.setEmbedState("embed_late_ready", {
        status: "ready",
        url: colonyBUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_late_ready");
      const mountedTree = panel.render(view);
      expect(
        findUiNode(
          mountedTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();

      // A late ready document for colony A must be rejected as stale while B stays selected.
      harness.setEmbedState("embed_late_ready", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_late_ready");
      const staleTree = panel.render(view);
      expect(
        findUiNode(staleTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          staleTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();

      // B ready again restores the mount on the same embed.
      harness.setEmbedState("embed_late_ready", {
        status: "ready",
        url: colonyBUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_late_ready");
      const restoredTree = panel.render(view);
      expect(
        findUiNode(
          restoredTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);
    } finally {
      harness.disposing.Fire();
    }
  });

  test("panel keeps missing-colonyId ready documents in the placeholder during an un-evidenced colony switch", async () => {
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_missing_id", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_missing_id",
    });
    const boardUrl = "http://127.0.0.1:43134/?token=shared";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_missing_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_missing_a", title: "Colony A", status: "running" },
        { id: "sw_missing_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_missing_a",
      boardUrl,
      sessionId: "ses_missing_id",
      serverId: "local",
    };
    harness.setEmbedState("embed_missing_id", {
      status: "ready",
      url: boardUrl,
      title: "Colony Board",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: (id: string) => {
        state.selectedColonyId = id;
      },
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      const initialTree = panel.render(view);
      expect(
        findUiNode(
          initialTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();

      // The host omits both colonyId and transition evidence: an old ready
      // document must stay in the placeholder while the selection switches.
      const select = findUiNode(
        initialTree,
        (node, props) => node.type === "select" && props.key === "colony-select",
      );
      expect(select).toBeDefined();
      (getNodeProps(select!).onChange as (ev: { value: string }) => void)({
        value: "sw_missing_b",
      });
      const switchedTree = panel.render(view);
      expect(
        findUiNode(switchedTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          switchedTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();
      const repeatedTree = panel.render(view);
      expect(
        findUiNode(repeatedTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          repeatedTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();
    } finally {
      harness.disposing.Fire();
    }
  });

  test("panel mounts a ready cold embed through its Embeds.Changed subscription without a manual render", async () => {
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_subscription", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_subscription",
    });
    const boardUrl = "http://127.0.0.1:43129/?token=subscription";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_sub",
        title: "Subscription Colony",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_sub", title: "Subscription Colony", status: "running" }],
      selectedColonyId: "sw_sub",
      boardUrl,
      sessionId: "ses_subscription",
      serverId: "local",
    };
    harness.setEmbedState("embed_subscription", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    const changed = createSignal();
    let changedFires = 0;
    changed.Connect(() => {
      changedFires += 1;
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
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
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      const contrib = harness.panelContribs[0]!;
      let lastTree: MockUiNode | undefined;
      // Simulate the host: Contribution.Refresh triggers the panel render.
      const hostRefresh = contrib.Refresh.bind(contrib);
      contrib.Refresh = () => {
        hostRefresh();
        lastTree = panel.render(view);
      };

      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(
        findUiNode(
          lastTree,
          (_node, props) => props.key === "colony-embed-loading",
        ),
      ).toBeDefined();

      const refreshesBeforeReady = contrib._refreshes();
      const firesBeforeReady = changedFires;
      lastTree = undefined;
      harness.setEmbedState("embed_subscription", {
        status: "ready",
        url: boardUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      // Fire the signal handler the panel subscribed to; no manual render.
      harness.fireEmbedsChanged("embed_subscription");

      expect(changedFires).toBeGreaterThan(firesBeforeReady);
      expect(contrib._refreshes()).toBeGreaterThan(refreshesBeforeReady);
      expect(lastTree).toBeDefined();
      expect(
        findUiNode(
          lastTree,
          (_node, props) => props.key === "colony-embed-loading",
        ),
      ).toBeUndefined();
      expect(
        findUiNode(
          lastTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
    } finally {
      harness.disposing.Fire();
    }
  });

  test("R1: cold-start recovery resets across same-embed colony switches and recovers the new board", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r1", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r1",
    });
    const boardUrl = "http://127.0.0.1:43140/?token=r1";
    const colonyAUrl =
      "http://127.0.0.1:43140/?token=r1&colonyId=sw_r1_a&conversationId=ses_r1&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43140/?token=r1&colonyId=sw_r1_b&conversationId=ses_r1&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r1_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_r1_a", title: "Colony A", status: "running" },
        { id: "sw_r1_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_r1_a",
      boardUrl,
      sessionId: "ses_r1",
      serverId: "local",
    };
    harness.setEmbedState("embed_r1", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);

      // Colony A cold-start consumes its single recovery attempt at the grace deadline.
      jest.advanceTimersByTime(1800);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      jest.advanceTimersByTime(4200);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r1", colonyAUrl]);
      expect(jest.getTimerCount()).toBe(0);

      // A becomes ready and mounts on the same embed.
      harness.setEmbedState("embed_r1", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r1");
      const mountedA = panel.render(view);
      expect(
        findUiNode(
          mountedA,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);

      // Switch the same embed surface to colony B and render while the host
      // still reports A's ready document; B must show the placeholder, not A.
      state.selectedColonyId = "sw_r1_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r1_b", title: "Colony B" };
      const switchedTree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r1", colonyBUrl]);
      expect(
        findUiNode(switchedTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          switchedTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();

      // Final stale-ready A event arrives while B is selected.
      harness.setEmbedState("embed_r1", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r1");
      const staleTree = panel.render(view);
      expect(
        findUiNode(staleTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          staleTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(jest.getTimerCount()).toBe(1);

      // Recovery navigates to B automatically, without a refresh or supplied B event.
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(3);
      expect(harness.embedNavigateCalls[2]).toEqual(["embed_r1", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(0);

      // Repeated stale-ready events for the same board cannot rearm a storm.
      harness.fireEmbedsChanged("embed_r1");
      const repeatedTree = panel.render(view);
      expect(
        findUiNode(repeatedTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          repeatedTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(3);

      // B ready mounts on the same embed and leaves no timers behind.
      harness.setEmbedState("embed_r1", {
        status: "ready",
        url: colonyBUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r1");
      const mountedB = panel.render(view);
      expect(
        findUiNode(mountedB, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();
      expect(
        findUiNode(
          mountedB,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);

      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(3);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R2: selection change before render never navigates the watchdog to the previous colony and recovers the selected board once", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r2", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r2",
    });
    const boardUrl = "http://127.0.0.1:43141/?token=r2";
    const colonyAUrl =
      "http://127.0.0.1:43141/?token=r2&colonyId=sw_r2_a&conversationId=ses_r2&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43141/?token=r2&colonyId=sw_r2_b&conversationId=ses_r2&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r2_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_r2_a", title: "Colony A", status: "running" },
        { id: "sw_r2_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_r2_a",
      boardUrl,
      sessionId: "ses_r2",
      serverId: "local",
    };
    harness.setEmbedState("embed_r2", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);

      // Selection changes A -> B before any render updates lastNavUrl, then a
      // stale-ready A event arrives before the pending watchdog fires.
      state.selectedColonyId = "sw_r2_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r2_b", title: "Colony B" };
      harness.setEmbedState("embed_r2", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r2");
      expect(jest.getTimerCount()).toBe(1);

      // The watchdog must reconcile its target with the current selection: it
      // recovers B once and never navigates to A.
      jest.advanceTimersByTime(1800);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r2", colonyBUrl]);
      expect(harness.embedNavigateCalls.some((call) => call[1] === colonyAUrl)).toBe(false);
      expect(jest.getTimerCount()).toBe(0);

      // The delayed render does not duplicate the recovery navigation.
      const renderTree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r2", colonyBUrl]);
      expect(
        findUiNode(renderTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          renderTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();

      // The final stale-ready A event neither navigates nor rearms a storm.
      harness.setEmbedState("embed_r2", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r2");
      const staleTree = panel.render(view);
      expect(
        findUiNode(staleTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          staleTree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);

      // B ready mounts on the same embed.
      harness.setEmbedState("embed_r2", {
        status: "ready",
        url: colonyBUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r2");
      const mountedB = panel.render(view);
      expect(
        findUiNode(mountedB, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();
      expect(
        findUiNode(
          mountedB,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);

      // A stale-ready A document after B mounted is not mounted, does not
      // navigate to A or rearm, and B remounts once its ready document returns.
      harness.setEmbedState("embed_r2", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r2");
      const staleAfterMount = panel.render(view);
      expect(
        findUiNode(staleAfterMount, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          staleAfterMount,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);

      harness.setEmbedState("embed_r2", {
        status: "ready",
        url: colonyBUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r2");
      const remountedB = panel.render(view);
      expect(
        findUiNode(
          remountedB,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);

      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R2b: render-first colony switch recovers the new board at its own 6000ms grace deadline with no previous-colony navigation", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r2b", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r2b",
    });
    const boardUrl = "http://127.0.0.1:43142/?token=r2b";
    const colonyAUrl =
      "http://127.0.0.1:43142/?token=r2b&colonyId=sw_r2b_a&conversationId=ses_r2b&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43142/?token=r2b&colonyId=sw_r2b_b&conversationId=ses_r2b&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r2b_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_r2b_a", title: "Colony A", status: "running" },
        { id: "sw_r2b_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_r2b_a",
      boardUrl,
      sessionId: "ses_r2b",
      serverId: "local",
    };
    harness.setEmbedState("embed_r2b", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);

      // Selection changes to B and render happens before the pending A watchdog
      // fires: render navigates to B once and starts B's grace clock.
      state.selectedColonyId = "sw_r2b_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r2b_b", title: "Colony B" };
      const switchedTree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r2b", colonyBUrl]);
      expect(
        findUiNode(switchedTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(1);

      // No recovery at 5999ms, exactly one at the new board's 6000ms boundary.
      jest.advanceTimersByTime(5999);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r2b", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(0);

      // Single shot: no further navigation storm, no A navigation ever.
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls.some((call) => call[1] === colonyAUrl)).toBe(false);
      expect(jest.getTimerCount()).toBe(0);

      // B ready mounts; dispose leaves zero timers.
      harness.setEmbedState("embed_r2b", {
        status: "ready",
        url: colonyBUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r2b");
      const mountedB = panel.render(view);
      expect(
        findUiNode(
          mountedB,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);

      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R3: token refresh on the same colony does not reset the consumed recovery attempt", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r3", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r3",
    });
    const boardUrl = "http://127.0.0.1:43143/?token=old";
    const rotatedBoardUrl = "http://127.0.0.1:43143/?token=rotated";
    const colonyAUrl =
      "http://127.0.0.1:43143/?token=old&colonyId=sw_r3_a&conversationId=ses_r3&embedded=1";
    const rotatedAUrl =
      "http://127.0.0.1:43143/?token=rotated&colonyId=sw_r3_a&conversationId=ses_r3&embedded=1";
    const staleOtherColonyUrl =
      "http://127.0.0.1:43143/?token=rotated&colonyId=sw_r3_other&conversationId=ses_r3&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r3_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_r3_a", title: "Colony A", status: "running" }],
      selectedColonyId: "sw_r3_a",
      boardUrl,
      sessionId: "ses_r3",
      serverId: "local",
    };
    harness.setEmbedState("embed_r3", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);

      // A consumes its recovery attempt, then mounts.
      jest.advanceTimersByTime(6000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r3", colonyAUrl]);
      harness.setEmbedState("embed_r3", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r3");
      panel.render(view);

      // Token rotation on the same colony/board path navigates the refreshed URL
      // once, but must not reset the consumed recovery attempt for this board.
      state.boardUrl = rotatedBoardUrl;
      state.snapshot = { ...state.snapshot, boardUrl: rotatedBoardUrl };
      panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r3", rotatedAUrl]);

      // A stale ready document for another colony must not rearm recovery.
      harness.setEmbedState("embed_r3", {
        status: "ready",
        url: staleOtherColonyUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r3");
      const staleTree = panel.render(view);
      expect(
        findUiNode(staleTree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R4a: rapid A->B->A return with loading about:blank keeps the placeholder, anchors A grace, and recovers once", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r4a", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r4a",
    });
    const boardUrl = "http://127.0.0.1:43144/?token=r4a";
    const colonyAUrl =
      "http://127.0.0.1:43144/?token=r4a&colonyId=sw_r4a_a&conversationId=ses_r4a&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43144/?token=r4a&colonyId=sw_r4a_b&conversationId=ses_r4a&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r4a_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_r4a_a", title: "Colony A", status: "running" },
        { id: "sw_r4a_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_r4a_a",
      boardUrl,
      sessionId: "ses_r4a",
      serverId: "local",
    };
    harness.setEmbedState("embed_r4a", {
      status: "ready",
      url: colonyAUrl,
      title: "Colony Board",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      let tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(0);

      // Select B and render while the host still reports A's ready document.
      state.selectedColonyId = "sw_r4a_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r4a_b", title: "Colony B" };
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r4a", colonyBUrl]);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();

      // Return to A while the host reports loading about:blank and render
      // BEFORE the loading Embeds.Changed event arrives.
      state.selectedColonyId = "sw_r4a_a";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r4a_a", title: "Colony A" };
      harness.setEmbedState("embed_r4a", {
        status: "loading",
        url: "about:blank",
        title: "Colony Board",
        loading: true,
        canGoBack: false,
        canGoForward: false,
      });
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r4a", colonyAUrl]);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();
      expect(jest.getTimerCount()).toBe(1);

      // The subsequent loading event sees the same scope and must keep the
      // single A grace timer instead of dropping recovery.
      harness.fireEmbedsChanged("embed_r4a");
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();
      expect(jest.getTimerCount()).toBe(1);

      // A grace runs from the return navigation: no recovery before 6000ms.
      jest.advanceTimersByTime(5999);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(3);
      expect(harness.embedNavigateCalls[2]).toEqual(["embed_r4a", colonyAUrl]);
      expect(jest.getTimerCount()).toBe(0);

      // Single shot: no later navigation storm.
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(3);

      // A ready mounts on the same embed; timers stay zero.
      harness.setEmbedState("embed_r4a", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r4a");
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);

      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(3);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R4b: Changed-first rapid A->B->A still keeps the placeholder and recovers A once", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r4b", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r4b",
    });
    const boardUrl = "http://127.0.0.1:43145/?token=r4b";
    const colonyAUrl =
      "http://127.0.0.1:43145/?token=r4b&colonyId=sw_r4b_a&conversationId=ses_r4b&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43145/?token=r4b&colonyId=sw_r4b_b&conversationId=ses_r4b&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r4b_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_r4b_a", title: "Colony A", status: "running" },
        { id: "sw_r4b_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_r4b_a",
      boardUrl,
      sessionId: "ses_r4b",
      serverId: "local",
    };
    harness.setEmbedState("embed_r4b", {
      status: "ready",
      url: colonyAUrl,
      title: "Colony Board",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      let tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();

      // A -> B render while A's ready document is still reported.
      state.selectedColonyId = "sw_r4b_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r4b_b", title: "Colony B" };
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r4b", colonyBUrl]);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();

      // Return to A while loading about:blank, but the Changed event fires
      // BEFORE the render.
      state.selectedColonyId = "sw_r4b_a";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r4b_a", title: "Colony A" };
      harness.setEmbedState("embed_r4b", {
        status: "loading",
        url: "about:blank",
        title: "Colony Board",
        loading: true,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r4b");
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r4b", colonyAUrl]);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(5999);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(3);
      expect(harness.embedNavigateCalls[2]).toEqual(["embed_r4b", colonyAUrl]);
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(3);

      harness.setEmbedState("embed_r4b", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r4b");
      tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R5: colony switch in Native defers B's first navigation to Web return and runs B grace from that navigation", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r5", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r5",
    });
    const boardUrl = "http://127.0.0.1:43146/?token=r5";
    const colonyAUrl =
      "http://127.0.0.1:43146/?token=r5&colonyId=sw_r5_a&conversationId=ses_r5&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43146/?token=r5&colonyId=sw_r5_b&conversationId=ses_r5&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r5_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_r5_a", title: "Colony A", status: "running" },
        { id: "sw_r5_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_r5_a",
      boardUrl,
      sessionId: "ses_r5",
      serverId: "local",
    };
    harness.setEmbedState("embed_r5", {
      status: "ready",
      url: colonyAUrl,
      title: "Colony Board",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      let tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(0);

      // Switch to Native while A stays mounted.
      const toNative = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toNative).toBeDefined();
      (getNodeProps(toNative!).onPress as () => void)();
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-native-board"),
      ).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(0);

      // Select B while Native: no navigation until Web returns.
      state.selectedColonyId = "sw_r5_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r5_b", title: "Colony B" };
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-native-board"),
      ).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(7000);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);

      // Return to Web at 7000ms: exactly ONE navigation total, to B, and B's
      // loading grace anchors to this navigation.
      const toWeb = findUiNode(
        panel.render(view),
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toWeb).toBeDefined();
      (getNodeProps(toWeb!).onPress as () => void)();
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r5", colonyBUrl]);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeUndefined();

      // The host reports loading between the navigation calls.
      harness.setEmbedState("embed_r5", {
        status: "loading",
        url: "about:blank",
        title: "Colony Board",
        loading: true,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r5");
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);

      // No second navigation at +0ms or +1800ms while B is loading.
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1800);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);

      // Recovery fires at B's grace deadline: 6000ms after the return navigation.
      jest.advanceTimersByTime(4198);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r5", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(0);

      // Single shot: no navigation storm after the grace recovery.
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(jest.getTimerCount()).toBe(0);

      // B ready mounts on the same embed; timers zero.
      harness.setEmbedState("embed_r5", {
        status: "ready",
        url: colonyBUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r5");
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);

      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R5 guard: a board already loading before Native recovers once at its original grace deadline after Web return", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r5_guard", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r5_guard",
    });
    const boardUrl = "http://127.0.0.1:43147/?token=r5guard";
    const colonyAUrl =
      "http://127.0.0.1:43147/?token=r5guard&colonyId=sw_r5_guard&conversationId=ses_r5_guard&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r5_guard",
        title: "Pre-Native Loading",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_r5_guard", title: "Pre-Native Loading", status: "running" }],
      selectedColonyId: "sw_r5_guard",
      boardUrl,
      sessionId: "ses_r5_guard",
      serverId: "local",
    };
    harness.setEmbedState("embed_r5_guard", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      let tree = panel.render(view);
      expect(harness.embedCreateCalls).toHaveLength(1);

      const toNative = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toNative).toBeDefined();
      (getNodeProps(toNative!).onPress as () => void)();
      jest.advanceTimersByTime(5500);
      expect(harness.embedNavigateCalls).toHaveLength(0);

      const toWeb = findUiNode(
        panel.render(view),
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toWeb).toBeDefined();
      (getNodeProps(toWeb!).onPress as () => void)();
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();

      jest.advanceTimersByTime(499);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r5_guard", colonyAUrl]);
      expect(jest.getTimerCount()).toBe(0);

      jest.advanceTimersByTime(12000);
      expect(harness.embedNavigateCalls).toHaveLength(1);

      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R6 (LOW re-verify): missing-colonyId live URL flapping keeps B scope stable without a storm", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r6", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r6",
    });
    const boardUrl = "http://127.0.0.1:43148/?token=r6";
    const colonyAUrl =
      "http://127.0.0.1:43148/?token=r6&colonyId=sw_r6_a&conversationId=ses_r6&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43148/?token=r6&colonyId=sw_r6_b&conversationId=ses_r6&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r6_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_r6_a", title: "Colony A", status: "running" },
        { id: "sw_r6_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_r6_a",
      boardUrl,
      sessionId: "ses_r6",
      serverId: "local",
    };
    harness.setEmbedState("embed_r6", {
      status: "ready",
      url: boardUrl,
      title: "Colony Board",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      let tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();

      // Select B while A's ready document omits colonyId.
      state.selectedColonyId = "sw_r6_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r6_b", title: "Colony B" };
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(1);

      // Flap the reported URL identity absent -> present -> absent while B is
      // selected; scope/timer must stay anchored to the selected board.
      jest.advanceTimersByTime(500);
      harness.setEmbedState("embed_r6", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r6");
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(500);
      harness.setEmbedState("embed_r6", {
        status: "ready",
        url: boardUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r6");
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(500);
      harness.setEmbedState("embed_r6", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r6");
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);

      // The original 1800ms tick still fires (not reset by the flapping) and
      // recovers B once.
      jest.advanceTimersByTime(300);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r6", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(0);

      // Further identity flapping cannot rearm a storm; B still stays in the
      // placeholder until its matching document arrives.
      harness.setEmbedState("embed_r6", {
        status: "ready",
        url: boardUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r6");
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(jest.getTimerCount()).toBe(0);

      harness.setEmbedState("embed_r6", {
        status: "ready",
        url: colonyBUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r6");
      tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R7 (MEDIUM 1): late loading event after A->B->A returning render still recovers A once at the grace boundary", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r7", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r7",
    });
    const boardUrl = "http://127.0.0.1:43155/?token=r7";
    const colonyAUrl =
      "http://127.0.0.1:43155/?token=r7&colonyId=sw_r7_a&conversationId=ses_r7&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43155/?token=r7&colonyId=sw_r7_b&conversationId=ses_r7&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r7_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_r7_a", title: "Colony A", status: "running" },
        { id: "sw_r7_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_r7_a",
      boardUrl,
      sessionId: "ses_r7",
      serverId: "local",
    };
    harness.setEmbedState("embed_r7", {
      status: "ready",
      url: colonyAUrl,
      title: "Colony Board",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      let tree = panel.render(view);
      const embedNode = () =>
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        );
      expect(embedNode()).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(0);

      // A ready -> render B while the host still reports A's ready document.
      state.selectedColonyId = "sw_r7_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r7_b", title: "Colony B" };
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r7", colonyBUrl]);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(embedNode()).toBeUndefined();
      expect(jest.getTimerCount()).toBe(1);

      // Return to A while the host still reports the pre-loading ready A doc.
      state.selectedColonyId = "sw_r7_a";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r7_a", title: "Colony A" };
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r7", colonyAUrl]);
      expect(embedNode()).toBeDefined();
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();

      // Host starts loading/about:blank after that returning render; the
      // loading event (and render) must arm A's fresh recovery window.
      harness.setEmbedState("embed_r7", {
        status: "loading",
        url: "about:blank",
        title: "Colony Board",
        loading: true,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r7");
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(embedNode()).toBeUndefined();
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(5999);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(3);
      expect(harness.embedNavigateCalls[2]).toEqual(["embed_r7", colonyAUrl]);
      expect(jest.getTimerCount()).toBe(0);

      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(3);

      harness.setEmbedState("embed_r7", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r7");
      tree = panel.render(view);
      expect(embedNode()).toBeDefined();
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);

      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(3);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R7 guard: same-board Refresh reload keeps the retained embed mounted without a watchdog storm", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r7_guard", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r7_guard",
    });
    const boardUrl = "http://127.0.0.1:43156/?token=r7guard";
    const colonyAUrl =
      "http://127.0.0.1:43156/?token=r7guard&colonyId=sw_r7_guard&conversationId=ses_r7_guard&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r7_guard",
        title: "Reload Guard",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_r7_guard", title: "Reload Guard", status: "running" }],
      selectedColonyId: "sw_r7_guard",
      boardUrl,
      sessionId: "ses_r7_guard",
      serverId: "local",
    };
    harness.setEmbedState("embed_r7_guard", {
      status: "ready",
      url: colonyAUrl,
      title: "Colony Board",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      let tree = panel.render(view);
      const refreshBtn = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-refresh",
      );
      expect(refreshBtn).toBeDefined();

      // A same-board reload is in flight on the loopback board URL.
      harness.setEmbedState("embed_r7_guard", {
        status: "loading",
        url: colonyAUrl,
        title: "Colony Board",
        loading: true,
        canGoBack: false,
        canGoForward: false,
      });
      (getNodeProps(refreshBtn!).onPress as () => void)();
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);

      harness.fireEmbedsChanged("embed_r7_guard");
      tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(10000);
      harness.fireEmbedsChanged("embed_r7_guard");
      tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(1);

      harness.setEmbedState("embed_r7_guard", {
        status: "ready",
        url: colonyAUrl + "&_r=1",
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r7_guard");
      tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);

      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R8 (MEDIUM 2): pending A creation resolved after selecting B never credits or double-navigates B", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    let resolveCreate: ((id: string) => void) | null = null;
    const harness = createMockWindowContext({
      session: { id: "ses_r8", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: () =>
        new Promise<string>((resolve) => {
          resolveCreate = resolve;
        }),
    });
    const boardUrl = "http://127.0.0.1:43157/?token=r8";
    const colonyAUrl =
      "http://127.0.0.1:43157/?token=r8&colonyId=sw_r8_a&conversationId=ses_r8&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43157/?token=r8&colonyId=sw_r8_b&conversationId=ses_r8&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r8_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_r8_a", title: "Colony A", status: "running" },
        { id: "sw_r8_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_r8_a",
      boardUrl,
      sessionId: "ses_r8",
      serverId: "local",
    };
    harness.setEmbedState("embed_r8", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect((harness.embedCreateCalls[0] as { url: string }).url).toBe(colonyAUrl);

      // Switch to Native while A's creation is still pending.
      let tree = panel.render(view);
      const toNative = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toNative).toBeDefined();
      (getNodeProps(toNative!).onPress as () => void)();
      tree = panel.render(view);
      expect(findUiNode(tree, (_node, props) => props.key === "colony-native-board")).toBeDefined();

      // Select B before A's creation resolves.
      state.selectedColonyId = "sw_r8_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r8_b", title: "Colony B" };
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(0);

      // A's creation resolves while B is selected and the host is loading.
      expect(resolveCreate).not.toBeNull();
      resolveCreate!("embed_r8");
      await flushMicrotasks();
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);

      // Native ticks continue deferring without navigating.
      jest.advanceTimersByTime(7799);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);

      // Return to Web at 7799ms: the render issues B's first navigation and
      // anchors B's grace clock there. The old deferred tick must not fire a
      // second navigation at 7800ms.
      tree = panel.render(view);
      const toWeb = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toWeb).toBeDefined();
      (getNodeProps(toWeb!).onPress as () => void)();
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r8", colonyBUrl]);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();

      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      harness.fireEmbedsChanged("embed_r8");
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);

      // Recovery fires at B's navigation + 6000ms, not one tick later.
      jest.advanceTimersByTime(5998);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r8", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(0);

      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls.some((call) => call[1] === colonyAUrl)).toBe(false);
      expect(jest.getTimerCount()).toBe(0);

      harness.setEmbedState("embed_r8", {
        status: "ready",
        url: colonyBUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r8");
      tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);

      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R9 (MEDIUM 3): watchdog-first deferred navigation starts B's load and recovery still fires once at grace expiry", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r9", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r9",
    });
    const boardUrl = "http://127.0.0.1:43158/?token=r9";
    const colonyAUrl =
      "http://127.0.0.1:43158/?token=r9&colonyId=sw_r9_a&conversationId=ses_r9&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43158/?token=r9&colonyId=sw_r9_b&conversationId=ses_r9&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r9_a",
        title: "Colony A",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [
        { id: "sw_r9_a", title: "Colony A", status: "running" },
        { id: "sw_r9_b", title: "Colony B", status: "running" },
      ],
      selectedColonyId: "sw_r9_a",
      boardUrl,
      sessionId: "ses_r9",
      serverId: "local",
    };
    harness.setEmbedState("embed_r9", {
      status: "ready",
      url: colonyAUrl,
      title: "Colony Board",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      let tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(0);

      // Mount A -> Native -> select B.
      const toNative = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toNative).toBeDefined();
      (getNodeProps(toNative!).onPress as () => void)();
      tree = panel.render(view);
      expect(findUiNode(tree, (_node, props) => props.key === "colony-native-board")).toBeDefined();

      state.selectedColonyId = "sw_r9_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r9_b", title: "Colony B" };
      tree = panel.render(view);
      expect(findUiNode(tree, (_node, props) => props.key === "colony-native-board")).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(7199);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);

      // Return to Web at 7199ms, but delay the render until after the pending
      // 7200ms tick fires while the host still reports A's stale ready doc.
      tree = panel.render(view);
      const toWeb = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toWeb).toBeDefined();
      (getNodeProps(toWeb!).onPress as () => void)();
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r9", colonyBUrl]);
      expect(jest.getTimerCount()).toBeLessThanOrEqual(1);

      // Repeated stale-ready events after the tick navigation do not storm.
      for (let i = 0; i < 2; i++) {
        harness.fireEmbedsChanged("embed_r9");
        tree = panel.render(view);
        expect(
          findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
        ).toBeDefined();
        expect(harness.embedNavigateCalls).toHaveLength(1);
      }

      // Loading/about:blank arrives; recovery fires once at tick + 6000ms.
      harness.setEmbedState("embed_r9", {
        status: "loading",
        url: "about:blank",
        title: "Colony Board",
        loading: true,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r9");
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(5999);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r9", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(0);

      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(jest.getTimerCount()).toBe(0);

      // Stale-ready events after recovery do not rearm or storm.
      harness.setEmbedState("embed_r9", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r9");
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(jest.getTimerCount()).toBe(0);

      harness.setEmbedState("embed_r9", {
        status: "ready",
        url: colonyBUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r9");
      tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);

      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R10 (LOW 1): snapshot colonyId flapping with null selection keeps one scope and recovers at the original deadline", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r10", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r10",
    });
    const boardUrl = "http://127.0.0.1:43159/?token=r10";
    const colonyFlapUrl =
      "http://127.0.0.1:43159/?token=r10&colonyId=sw_r10&conversationId=ses_r10&embedded=1";
    const state: Record<string, any> = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r10",
        title: "Flap Colony",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_r10", title: "Flap Colony", status: "running" }],
      selectedColonyId: null,
      boardUrl,
      sessionId: "ses_r10",
      serverId: "local",
    };
    harness.setEmbedState("embed_r10", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {},
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      let tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(1);

      // Alternate absent/present snapshot colony identity every 1s x5 while
      // the embed is still loading. None of these flips may reset the scope.
      for (let i = 1; i <= 5; i++) {
        jest.advanceTimersByTime(1000);
        if (i % 2 === 1) {
          state.snapshot = { ...state.snapshot, colonyId: undefined };
        } else {
          state.snapshot = { ...state.snapshot, colonyId: "sw_r10" };
        }
        tree = panel.render(view);
        expect(
          findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
        ).toBeDefined();
        expect(jest.getTimerCount()).toBe(1);
      }
      expect(harness.embedNavigateCalls).toHaveLength(5);
      const absentUrl = harness.embedNavigateCalls[4]![1];
      expect(String(absentUrl)).not.toContain("colonyId=");

      // Recovery still fires at 6000ms from the original scope observation
      // (t=0), not 6000ms after the latest flapping transition.
      jest.advanceTimersByTime(1000);
      expect(harness.embedNavigateCalls).toHaveLength(6);
      expect(harness.embedNavigateCalls[5]).toEqual(["embed_r10", absentUrl]);
      expect(jest.getTimerCount()).toBe(0);

      // Sixth flip after recovery: one URL-change navigation at most, and no
      // rearmed grace watchdog.
      state.snapshot = { ...state.snapshot, colonyId: "sw_r10" };
      tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(harness.embedNavigateCalls).toHaveLength(7);
      expect(String(harness.embedNavigateCalls[6]![1])).toContain("colonyId=sw_r10");
      expect(jest.getTimerCount()).toBe(0);

      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(7);
      expect(jest.getTimerCount()).toBe(0);

      harness.setEmbedState("embed_r10", {
        status: "ready",
        url: colonyFlapUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r10");
      tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);

      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R11 (LOW 2): manual Refresh during a stuck cold load re-arms the watchdog anchored at the refresh navigation", async () => {
    jest.useFakeTimers();
    const uiMock = createUiMock();
    const { registerColonyPanel } = loadGuiCommonJs(join(GUI_DIR, "panel.js"), {
      "@opencode/ui": uiMock,
    }) as {
      registerColonyPanel: (deps: Record<string, unknown>) => { panelContrib: ReturnType<typeof createMockContribution>; resetEmbed: () => void };
    };
    const harness = createMockWindowContext({
      session: { id: "ses_r11", directory: "/tmp/test-repo" },
      rpcHandler: async () => ({ ok: true, json: { output: {} } }),
      embedCreateAsync: async () => "embed_r11",
    });
    const boardUrl = "http://127.0.0.1:43160/?token=r11";
    const colonyAUrl =
      "http://127.0.0.1:43160/?token=r11&colonyId=sw_r11&conversationId=ses_r11&embedded=1";
    const state = {
      activeForThisSession: true,
      sidebarShow: true,
      snapshot: {
        colonyId: "sw_r11",
        title: "Refresh Cold",
        status: "running",
        boardUrl,
        members: [],
        posts: [],
        locks: [],
      },
      colonies: [{ id: "sw_r11", title: "Refresh Cold", status: "running" }],
      selectedColonyId: "sw_r11",
      boardUrl,
      sessionId: "ses_r11",
      serverId: "local",
    };
    harness.setEmbedState("embed_r11", {
      status: "loading",
      url: "about:blank",
      title: "Colony Board",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    });
    let refreshCalls = 0;
    registerColonyPanel({
      ctx: harness.ctx,
      Embeds: harness.ctx.GetService("Embeds"),
      Browser: harness.ctx.GetService("Browser"),
      Theme: harness.ctx.GetService("Theme"),
      Tabs: harness.ctx.GetService("Tabs"),
      Layout: harness.ctx.GetService("Layout"),
      System: harness.ctx.GetService("System"),
      Dialog: harness.ctx.GetService("Dialog"),
      Toast: harness.ctx.GetService("Toast"),
      changed: createSignal(),
      getState: () => state,
      onSelectColony: () => {},
      onRefresh: () => {
        refreshCalls += 1;
      },
      onCompleteColony: async () => {},
      onExitColonyMode: async () => {},
      onOpenSettings: () => {},
    });
    const view = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
    try {
      const panel = harness.panels[0]!;
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);

      // Stuck cold load with a pending watchdog tick.
      jest.advanceTimersByTime(5000);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);
      let tree = panel.render(view);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      const refreshBtn = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-refresh",
      );
      expect(refreshBtn).toBeDefined();
      (getNodeProps(refreshBtn!).onPress as () => void)();
      expect(refreshCalls).toBe(1);
      expect(jest.getTimerCount()).toBe(0);

      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      const refreshUrl = harness.embedNavigateCalls[0]![1];
      expect(String(refreshUrl)).not.toBe(colonyAUrl);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(1);

      // Exactly one recovery navigation at refresh navigation + 6000ms.
      jest.advanceTimersByTime(5999);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r11", refreshUrl]);
      expect(jest.getTimerCount()).toBe(0);

      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(jest.getTimerCount()).toBe(0);

      harness.setEmbedState("embed_r11", {
        status: "ready",
        url: colonyAUrl,
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_r11");
      tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(harness.embedCloseCalls).toHaveLength(0);

      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R12a (MEDIUM): Path 1A watchdog-first after CreateAsync(A) resolves with B selected defers B's first nav and recovers once at B-nav+6000", async () => {
    jest.useFakeTimers();
    let resolveCreate: ((id: string) => void) | null = null;
    const rig = createColonyPanelRig({
      sessionId: "ses_r12a",
      boardUrl: "http://127.0.0.1:43171/?token=r12a",
      colonyId: "sw_r12a_a",
      title: "Colony A",
      colonies: [
        { id: "sw_r12a_a", title: "Colony A", status: "running" },
        { id: "sw_r12a_b", title: "Colony B", status: "running" },
      ],
      embedCreateAsync: () =>
        new Promise<string>((resolve) => {
          resolveCreate = resolve;
        }),
    });
    const { harness, state, view, panel } = rig;
    const colonyBUrl =
      "http://127.0.0.1:43171/?token=r12a&colonyId=sw_r12a_b&conversationId=ses_r12a&embedded=1";
    try {
      harness.setEmbedState("embed_r12a", embedLoading());
      panel.render(view);
      expect(harness.embedCreateCalls).toHaveLength(1);
      state.selectedColonyId = "sw_r12a_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r12a_b", title: "Colony B" };
      resolveCreate!("embed_r12a");
      await flushMicrotasks();
      jest.advanceTimersByTime(50);
      harness.fireEmbedsChanged("embed_r12a");
      expect(harness.embedNavigateCalls).toHaveLength(0);

      // Loading before B was ever navigated must not credit B as navigated or
      // consume its recovery: wait out grace, then issue deferred first nav.
      jest.advanceTimersByTime(5949);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(51);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r12a", colonyBUrl]);

      jest.advanceTimersByTime(5999);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r12a", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R12b (MEDIUM): Path 1A render at 5999 issues one B nav and recovers at 5999+6000 with no 6050 double", async () => {
    jest.useFakeTimers();
    let resolveCreate: ((id: string) => void) | null = null;
    const rig = createColonyPanelRig({
      sessionId: "ses_r12b",
      boardUrl: "http://127.0.0.1:43172/?token=r12b",
      colonyId: "sw_r12b_a",
      title: "Colony A",
      colonies: [
        { id: "sw_r12b_a", title: "Colony A", status: "running" },
        { id: "sw_r12b_b", title: "Colony B", status: "running" },
      ],
      embedCreateAsync: () =>
        new Promise<string>((resolve) => {
          resolveCreate = resolve;
        }),
    });
    const { harness, state, view, panel } = rig;
    const colonyBUrl =
      "http://127.0.0.1:43172/?token=r12b&colonyId=sw_r12b_b&conversationId=ses_r12b&embedded=1";
    try {
      harness.setEmbedState("embed_r12b", embedLoading());
      panel.render(view);
      state.selectedColonyId = "sw_r12b_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r12b_b", title: "Colony B" };
      resolveCreate!("embed_r12b");
      await flushMicrotasks();
      jest.advanceTimersByTime(50);
      harness.fireEmbedsChanged("embed_r12b");

      jest.advanceTimersByTime(5949);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r12b", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(1);

      // The old 6050ms tick must be discarded by the render navigation.
      jest.advanceTimersByTime(51);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(5948);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r12b", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R12c (MEDIUM): Path 1B mounted A to B with two loading Changed before render preserves B's watchdog recovery", async () => {
    jest.useFakeTimers();
    const rig = createColonyPanelRig({
      sessionId: "ses_r12c",
      boardUrl: "http://127.0.0.1:43173/?token=r12c",
      colonyId: "sw_r12c_a",
      title: "Colony A",
      colonies: [
        { id: "sw_r12c_a", title: "Colony A", status: "running" },
        { id: "sw_r12c_b", title: "Colony B", status: "running" },
      ],
      embedCreateAsync: async () => "embed_r12c",
    });
    const { harness, state, view, panel } = rig;
    const colonyAUrl =
      "http://127.0.0.1:43173/?token=r12c&colonyId=sw_r12c_a&conversationId=ses_r12c&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43173/?token=r12c&colonyId=sw_r12c_b&conversationId=ses_r12c&embedded=1";
    try {
      harness.setEmbedState("embed_r12c", embedReady(colonyAUrl));
      panel.render(view);
      await flushMicrotasks();
      panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(0);

      state.selectedColonyId = "sw_r12c_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r12c_b", title: "Colony B" };
      harness.setEmbedState("embed_r12c", embedLoading());
      harness.fireEmbedsChanged("embed_r12c");
      jest.advanceTimersByTime(20);
      harness.fireEmbedsChanged("embed_r12c");

      jest.advanceTimersByTime(5980);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(20);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r12c", colonyBUrl]);

      jest.advanceTimersByTime(5999);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r12c", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls.some((call) => call[1] === colonyAUrl)).toBe(false);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R12d (MEDIUM): Path 1B render at 5000 does not re-navigate at 6020 and recovers at 5000+6000", async () => {
    jest.useFakeTimers();
    const rig = createColonyPanelRig({
      sessionId: "ses_r12d",
      boardUrl: "http://127.0.0.1:43174/?token=r12d",
      colonyId: "sw_r12d_a",
      title: "Colony A",
      colonies: [
        { id: "sw_r12d_a", title: "Colony A", status: "running" },
        { id: "sw_r12d_b", title: "Colony B", status: "running" },
      ],
      embedCreateAsync: async () => "embed_r12d",
    });
    const { harness, state, view, panel } = rig;
    const colonyAUrl =
      "http://127.0.0.1:43174/?token=r12d&colonyId=sw_r12d_a&conversationId=ses_r12d&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43174/?token=r12d&colonyId=sw_r12d_b&conversationId=ses_r12d&embedded=1";
    try {
      harness.setEmbedState("embed_r12d", embedReady(colonyAUrl));
      panel.render(view);
      await flushMicrotasks();
      panel.render(view);

      state.selectedColonyId = "sw_r12d_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r12d_b", title: "Colony B" };
      harness.setEmbedState("embed_r12d", embedLoading());
      harness.fireEmbedsChanged("embed_r12d");
      jest.advanceTimersByTime(20);
      harness.fireEmbedsChanged("embed_r12d");
      jest.advanceTimersByTime(4980);
      expect(harness.embedNavigateCalls).toHaveLength(0);

      panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r12d", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(1);

      // 1020ms into B's load the old 6020ms tick must not fire.
      jest.advanceTimersByTime(1020);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(4979);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r12d", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R13a (LOW 2): Refresh before boardUrl does not leak pending into a later token rotation", async () => {
    jest.useFakeTimers();
    const rig = createColonyPanelRig({
      sessionId: "ses_r13a",
      boardUrl: "",
      colonyId: "sw_r13a",
      embedCreateAsync: async () => "embed_r13a",
    });
    const { harness, state, view, panel } = rig;
    const boardUrl = "http://127.0.0.1:43175/?token=r13a";
    const rotatedBoardUrl = "http://127.0.0.1:43175/?token=r13a_rotated";
    try {
      let tree = panel.render(view);
      const refreshBtn = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-refresh",
      );
      expect(refreshBtn).toBeDefined();
      harness.setEmbedState("embed_r13a", embedLoading());
      (getNodeProps(refreshBtn!).onPress as () => void)();

      state.boardUrl = boardUrl;
      state.snapshot = { ...state.snapshot, boardUrl };
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);
      const createUrl = (harness.embedCreateCalls[0] as { url: string }).url;
      expect(createUrl).toContain("_r=1");

      jest.advanceTimersByTime(6000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r13a", createUrl]);
      harness.setEmbedState("embed_r13a", embedReady(createUrl));
      harness.fireEmbedsChanged("embed_r13a");
      tree = panel.render(view);
      expect(
        findUiNode(
          tree,
          (node, props) => node.type === "embed" && props.key === "colony-board-embed",
        ),
      ).toBeDefined();

      // Later token rotation navigates once but must not revive the consumed recovery.
      state.boardUrl = rotatedBoardUrl;
      state.snapshot = { ...state.snapshot, boardUrl: rotatedBoardUrl };
      harness.setEmbedState("embed_r13a", embedLoading());
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(String(harness.embedNavigateCalls[1]![1])).toContain("token=r13a_rotated");
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R13b (LOW 2): Refresh in Native then switch B clears pending before deferred-first navigation", async () => {
    jest.useFakeTimers();
    let refreshCalls = 0;
    const rig = createColonyPanelRig({
      sessionId: "ses_r13b",
      boardUrl: "http://127.0.0.1:43176/?token=r13b",
      colonyId: "sw_r13b_a",
      title: "Colony A",
      colonies: [
        { id: "sw_r13b_a", title: "Colony A", status: "running" },
        { id: "sw_r13b_b", title: "Colony B", status: "running" },
      ],
      embedCreateAsync: async () => "embed_r13b",
      onRefresh: () => {
        refreshCalls += 1;
      },
    });
    const { harness, state, view, panel } = rig;
    const colonyAUrl =
      "http://127.0.0.1:43176/?token=r13b&colonyId=sw_r13b_a&conversationId=ses_r13b&embedded=1";
    const deferredBUrl =
      "http://127.0.0.1:43176/?token=r13b&colonyId=sw_r13b_b&conversationId=ses_r13b&_r=1&embedded=1";
    try {
      harness.setEmbedState("embed_r13b", embedReady(colonyAUrl));
      panel.render(view);
      await flushMicrotasks();
      let tree = panel.render(view);

      let toggle = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toggle).toBeDefined();
      (getNodeProps(toggle!).onPress as () => void)();
      tree = panel.render(view);
      expect(findUiNode(tree, (_node, props) => props.key === "colony-native-board")).toBeDefined();

      const refreshBtn = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-refresh",
      );
      expect(refreshBtn).toBeDefined();
      (getNodeProps(refreshBtn!).onPress as () => void)();
      expect(refreshCalls).toBe(1);
      panel.render(view);

      state.selectedColonyId = "sw_r13b_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r13b_b", title: "Colony B" };
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);

      toggle = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toggle).toBeDefined();
      (getNodeProps(toggle!).onPress as () => void)();
      // Watchdog-first deferred navigation to B carries the current URL once.
      jest.advanceTimersByTime(1800);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r13b", deferredBUrl]);

      // Consume B's recovery at deferred nav + 6000.
      harness.setEmbedState("embed_r13b", embedLoading());
      harness.fireEmbedsChanged("embed_r13b");
      jest.advanceTimersByTime(6000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r13b", deferredBUrl]);
      expect(jest.getTimerCount()).toBe(0);

      harness.setEmbedState("embed_r13b", embedReady(deferredBUrl));
      harness.fireEmbedsChanged("embed_r13b");
      panel.render(view);

      // Later token rotation on B must not revive the consumed recovery.
      state.boardUrl = "http://127.0.0.1:43176/?token=r13b_rotated";
      state.snapshot = { ...state.snapshot, boardUrl: state.boardUrl };
      harness.setEmbedState("embed_r13b", embedLoading());
      panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(3);
      expect(String(harness.embedNavigateCalls[2]![1])).toContain("token=r13b_rotated");
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(3);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R13c (LOW 2): Render-first B after Refresh in Native uses switch source and recovers stale-ready at 1800", async () => {
    jest.useFakeTimers();
    const rig = createColonyPanelRig({
      sessionId: "ses_r13c",
      boardUrl: "http://127.0.0.1:43177/?token=r13c",
      colonyId: "sw_r13c_a",
      title: "Colony A",
      colonies: [
        { id: "sw_r13c_a", title: "Colony A", status: "running" },
        { id: "sw_r13c_b", title: "Colony B", status: "running" },
      ],
      embedCreateAsync: async () => "embed_r13c",
    });
    const { harness, state, view, panel } = rig;
    const colonyAUrl =
      "http://127.0.0.1:43177/?token=r13c&colonyId=sw_r13c_a&conversationId=ses_r13c&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43177/?token=r13c&colonyId=sw_r13c_b&conversationId=ses_r13c&_r=1&embedded=1";
    try {
      harness.setEmbedState("embed_r13c", embedReady(colonyAUrl));
      panel.render(view);
      await flushMicrotasks();
      let tree = panel.render(view);

      let toggle = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toggle).toBeDefined();
      (getNodeProps(toggle!).onPress as () => void)();
      tree = panel.render(view);
      const refreshBtn = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-refresh",
      );
      expect(refreshBtn).toBeDefined();
      (getNodeProps(refreshBtn!).onPress as () => void)();
      panel.render(view);

      state.selectedColonyId = "sw_r13c_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r13c_b", title: "Colony B" };
      tree = panel.render(view);
      toggle = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toggle).toBeDefined();
      (getNodeProps(toggle!).onPress as () => void)();
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r13c", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(1799);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r13c", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R14a (LOW 3): deferred-first stale-ready then Native loading at elapsed 5500 recovers exactly at 6000", async () => {
    jest.useFakeTimers();
    const rig = createColonyPanelRig({
      sessionId: "ses_r14a",
      boardUrl: "http://127.0.0.1:43178/?token=r14a",
      colonyId: "sw_r14a_a",
      title: "Colony A",
      colonies: [
        { id: "sw_r14a_a", title: "Colony A", status: "running" },
        { id: "sw_r14a_b", title: "Colony B", status: "running" },
      ],
      embedCreateAsync: async () => "embed_r14a",
    });
    const { harness, state, view, panel } = rig;
    const colonyAUrl =
      "http://127.0.0.1:43178/?token=r14a&colonyId=sw_r14a_a&conversationId=ses_r14a&embedded=1";
    const colonyBUrl =
      "http://127.0.0.1:43178/?token=r14a&colonyId=sw_r14a_b&conversationId=ses_r14a&embedded=1";
    try {
      harness.setEmbedState("embed_r14a", embedReady(colonyAUrl));
      panel.render(view);
      await flushMicrotasks();
      let tree = panel.render(view);

      // Select B while the host still reports A's stale ready document; the
      // watchdog issues B's deferred first navigation at 1800ms.
      state.selectedColonyId = "sw_r14a_b";
      state.snapshot = { ...state.snapshot, colonyId: "sw_r14a_b", title: "Colony B" };
      harness.fireEmbedsChanged("embed_r14a");
      jest.advanceTimersByTime(1800);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r14a", colonyBUrl]);

      tree = panel.render(view);
      let toggle = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toggle).toBeDefined();
      (getNodeProps(toggle!).onPress as () => void)();
      tree = panel.render(view);
      expect(jest.getTimerCount()).toBe(0);

      // Loading arrives while Native at elapsed 5500: timer must align to 6000.
      jest.advanceTimersByTime(5500);
      harness.setEmbedState("embed_r14a", embedLoading());
      harness.fireEmbedsChanged("embed_r14a");
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(100);
      toggle = findUiNode(
        panel.render(view),
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toggle).toBeDefined();
      (getNodeProps(toggle!).onPress as () => void)();
      panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(399);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r14a", colonyBUrl]);
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R14b (LOW 3): mounted Refresh ready/about:blank at T_refresh+5500 recovers exactly at 6000", async () => {
    jest.useFakeTimers();
    const rig = createColonyPanelRig({
      sessionId: "ses_r14b",
      boardUrl: "http://127.0.0.1:43179/?token=r14b",
      colonyId: "sw_r14b",
      embedCreateAsync: async () => "embed_r14b",
    });
    const { harness, state, view, panel } = rig;
    const colonyAUrl =
      "http://127.0.0.1:43179/?token=r14b&colonyId=sw_r14b&conversationId=ses_r14b&embedded=1";
    try {
      harness.setEmbedState("embed_r14b", embedReady(colonyAUrl));
      panel.render(view);
      await flushMicrotasks();
      let tree = panel.render(view);
      const refreshBtn = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-refresh",
      );
      expect(refreshBtn).toBeDefined();
      (getNodeProps(refreshBtn!).onPress as () => void)();
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      const refreshUrl = harness.embedNavigateCalls[0]![1] as string;
      expect(jest.getTimerCount()).toBe(0);

      jest.advanceTimersByTime(5500);
      harness.setEmbedState("embed_r14b", embedReady("about:blank"));
      harness.fireEmbedsChanged("embed_r14b");
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(499);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r14b", refreshUrl]);
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R15 (LOW 4): slash-less baseUrl matches host-normalized slashed ready document while port/path mismatches still reject", async () => {
    jest.useFakeTimers();
    try {
      const slashless = "http://127.0.0.1:43180?token=slash";
      const readySlash = "http://127.0.0.1:43180/?token=slash&colonyId=sw_slash&conversationId=ses_slash&embedded=1";
      const rig = createColonyPanelRig({
        sessionId: "ses_slash",
        boardUrl: slashless,
        colonyId: "sw_slash",
        embedCreateAsync: async () => "embed_slash",
      });
      try {
        rig.harness.setEmbedState("embed_slash", embedReady(readySlash));
        rig.panel.render(rig.view);
        await flushMicrotasks();
        const tree = rig.panel.render(rig.view);
        expect(
          findUiNode(
            tree,
            (node, props) => node.type === "embed" && props.key === "colony-board-embed",
          ),
        ).toBeDefined();
        expect(
          findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
        ).toBeUndefined();
        expect(jest.getTimerCount()).toBe(0);
        jest.advanceTimersByTime(20000);
        expect(rig.harness.embedNavigateCalls).toHaveLength(0);
      } finally {
        rig.harness.disposing.Fire();
        jest.clearAllTimers();
      }

      const mismatchPort = createColonyPanelRig({
        sessionId: "ses_slash_port",
        boardUrl: slashless,
        colonyId: "sw_slash_port",
        embedCreateAsync: async () => "embed_slash_port",
      });
      try {
        mismatchPort.harness.setEmbedState(
          "embed_slash_port",
          embedReady(
            "http://127.0.0.1:43181/?token=slash&colonyId=sw_slash_port&conversationId=ses_slash_port&embedded=1",
          ),
        );
        mismatchPort.panel.render(mismatchPort.view);
        await flushMicrotasks();
        const tree = mismatchPort.panel.render(mismatchPort.view);
        expect(
          findUiNode(
            tree,
            (node, props) => node.type === "embed" && props.key === "colony-board-embed",
          ),
        ).toBeUndefined();
        expect(
          findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
        ).toBeDefined();
      } finally {
        mismatchPort.harness.disposing.Fire();
        jest.clearAllTimers();
      }

      const mismatchPath = createColonyPanelRig({
        sessionId: "ses_slash_path",
        boardUrl: slashless,
        colonyId: "sw_slash_path",
        embedCreateAsync: async () => "embed_slash_path",
      });
      try {
        mismatchPath.harness.setEmbedState(
          "embed_slash_path",
          embedReady(
            "http://127.0.0.1:43180/other?token=slash&colonyId=sw_slash_path&conversationId=ses_slash_path&embedded=1",
          ),
        );
        mismatchPath.panel.render(mismatchPath.view);
        await flushMicrotasks();
        const tree = mismatchPath.panel.render(mismatchPath.view);
        expect(
          findUiNode(
            tree,
            (node, props) => node.type === "embed" && props.key === "colony-board-embed",
          ),
        ).toBeUndefined();
        expect(
          findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
        ).toBeDefined();
      } finally {
        mismatchPath.harness.disposing.Fire();
        jest.clearAllTimers();
      }
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R16a (LOW 5): Refresh after the recovery attempt was consumed on a loading cold embed re-arms recovery", async () => {
    jest.useFakeTimers();
    const rig = createColonyPanelRig({
      sessionId: "ses_r16a",
      boardUrl: "http://127.0.0.1:43182/?token=r16a",
      colonyId: "sw_r16a",
      embedCreateAsync: async () => "embed_r16a",
    });
    const { harness, view, panel } = rig;
    const colonyUrl =
      "http://127.0.0.1:43182/?token=r16a&colonyId=sw_r16a&conversationId=ses_r16a&embedded=1";
    try {
      harness.setEmbedState("embed_r16a", embedLoading());
      panel.render(view);
      await flushMicrotasks();
      jest.advanceTimersByTime(6000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_r16a", colonyUrl]);
      expect(jest.getTimerCount()).toBe(0);

      let tree = panel.render(view);
      const refreshBtn = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-refresh",
      );
      expect(refreshBtn).toBeDefined();
      (getNodeProps(refreshBtn!).onPress as () => void)();
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      const refreshUrl = harness.embedNavigateCalls[1]![1] as string;
      expect(refreshUrl).not.toBe(colonyUrl);
      expect(
        findUiNode(tree, (_node, props) => props.key === "colony-embed-loading"),
      ).toBeDefined();
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(5999);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(3);
      expect(harness.embedNavigateCalls[2]).toEqual(["embed_r16a", refreshUrl]);
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(3);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("R16b (LOW 5): Refresh on a cold ready about:blank embed re-arms the grace deadline instead of recovering at 1800", async () => {
    jest.useFakeTimers();
    const rig = createColonyPanelRig({
      sessionId: "ses_r16b",
      boardUrl: "http://127.0.0.1:43183/?token=r16b",
      colonyId: "sw_r16b",
      embedCreateAsync: async () => "embed_r16b",
    });
    const { harness, view, panel } = rig;
    try {
      harness.setEmbedState("embed_r16b", embedReady("about:blank"));
      panel.render(view);
      await flushMicrotasks();
      jest.advanceTimersByTime(500);
      let tree = panel.render(view);
      const refreshBtn = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-refresh",
      );
      expect(refreshBtn).toBeDefined();
      (getNodeProps(refreshBtn!).onPress as () => void)();
      tree = panel.render(view);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      const refreshUrl = harness.embedNavigateCalls[0]![1] as string;
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(1799);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(4199);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(2);
      expect(harness.embedNavigateCalls[1]).toEqual(["embed_r16b", refreshUrl]);
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(2);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("NIT 2: stale-ready Changed while Native at elapsed>=6000 schedules the 1800ms Native cadence directly without a 0ms hop", async () => {
    jest.useFakeTimers();
    const rig = createColonyPanelRig({
      sessionId: "ses_nit2_native",
      boardUrl: "http://127.0.0.1:43184/?token=nit2n",
      colonyId: "sw_nit2_native",
      embedCreateAsync: async () => "embed_nit2_native",
    });
    const { harness, view, panel } = rig;
    const colonyUrl =
      "http://127.0.0.1:43184/?token=nit2n&colonyId=sw_nit2_native&conversationId=ses_nit2_native&embedded=1";
    try {
      harness.setEmbedState("embed_nit2_native", embedLoading());
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);

      // Switch to Native before the first watchdog tick and let the grace
      // window elapse.
      let tree = panel.render(view);
      const toNative = findUiNode(
        tree,
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toNative).toBeDefined();
      (getNodeProps(toNative!).onPress as () => void)();
      tree = panel.render(view);
      expect(findUiNode(tree, (_node, props) => props.key === "colony-native-board")).toBeDefined();

      jest.advanceTimersByTime(100);
      // An error transition clears the pending watchdog without consuming the
      // recovery attempt or resetting the grace anchor.
      harness.setEmbedState("embed_nit2_native", {
        status: "error",
        error: "transient host error",
        url: "about:blank",
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_nit2_native");
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(5900);
      expect(harness.embedNavigateCalls).toHaveLength(0);

      // Stale-ready Changed arrives while Native with elapsed>=6000 and no
      // pending timer. It must arm the normal 1800ms Native cadence directly.
      harness.setEmbedState("embed_nit2_native", embedReady("about:blank"));
      const scheduledDelays: number[] = [];
      let zeroDelayCallbacks = 0;
      const originalSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        const ms = typeof delay === "number" ? delay : 0;
        scheduledDelays.push(ms);
        return originalSetTimeout(
          () => {
            if (ms === 0) zeroDelayCallbacks += 1;
            fn(...args);
          },
          ms,
        );
      }) as unknown as typeof globalThis.setTimeout;
      try {
        harness.fireEmbedsChanged("embed_nit2_native");
      } finally {
        globalThis.setTimeout = originalSetTimeout;
      }
      expect(scheduledDelays).toEqual([1800]);
      expect(jest.getTimerCount()).toBe(1);

      // No tick-observable effect at 0ms: no timer callback and no navigation.
      jest.advanceTimersByTime(0);
      expect(zeroDelayCallbacks).toBe(0);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);

      // Exactly the normal 1800ms Native cadence: ticks keep rescheduling
      // while Native without navigating the hidden embed.
      jest.advanceTimersByTime(1799);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(1800);
      expect(harness.embedNavigateCalls).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(1);

      // Returning to Web with the grace already elapsed recovers promptly
      // through the designed Web-return semantics.
      const toWeb = findUiNode(
        panel.render(view),
        (node, props) => node.type === "button" && props.key === "colony-view-toggle",
      );
      expect(toWeb).toBeDefined();
      (getNodeProps(toWeb!).onPress as () => void)();
      panel.render(view);
      jest.advanceTimersByTime(0);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_nit2_native", colonyUrl]);
      expect(jest.getTimerCount()).toBe(0);

      // Single-shot: no later navigation, and dispose leaves zero timers.
      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("NIT 2 guard: stale-ready Changed while Web at elapsed>=6000 still rearms recovery immediately", async () => {
    jest.useFakeTimers();
    const rig = createColonyPanelRig({
      sessionId: "ses_nit2_web",
      boardUrl: "http://127.0.0.1:43185/?token=nit2w",
      colonyId: "sw_nit2_web",
      embedCreateAsync: async () => "embed_nit2_web",
    });
    const { harness, view, panel } = rig;
    const colonyUrl =
      "http://127.0.0.1:43185/?token=nit2w&colonyId=sw_nit2_web&conversationId=ses_nit2_web&embedded=1";
    try {
      harness.setEmbedState("embed_nit2_web", embedLoading());
      panel.render(view);
      await flushMicrotasks();
      expect(harness.embedCreateCalls).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);

      // Clear the pending watchdog via an error transition, then let the grace
      // window elapse with Web still active and no pending timer.
      jest.advanceTimersByTime(100);
      harness.setEmbedState("embed_nit2_web", {
        status: "error",
        error: "transient host error",
        url: "about:blank",
        title: "Colony Board",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      });
      harness.fireEmbedsChanged("embed_nit2_web");
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(5900);
      expect(harness.embedNavigateCalls).toHaveLength(0);

      // Stale-ready Changed at elapsed>=6000 in Web must stay immediate (0ms).
      harness.setEmbedState("embed_nit2_web", embedReady("about:blank"));
      const scheduledDelays: number[] = [];
      let zeroDelayCallbacks = 0;
      const originalSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        const ms = typeof delay === "number" ? delay : 0;
        scheduledDelays.push(ms);
        return originalSetTimeout(
          () => {
            if (ms === 0) zeroDelayCallbacks += 1;
            fn(...args);
          },
          ms,
        );
      }) as unknown as typeof globalThis.setTimeout;
      try {
        harness.fireEmbedsChanged("embed_nit2_web");
      } finally {
        globalThis.setTimeout = originalSetTimeout;
      }
      expect(scheduledDelays).toEqual([0]);
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(0);
      expect(zeroDelayCallbacks).toBe(1);
      expect(harness.embedNavigateCalls).toHaveLength(1);
      expect(harness.embedNavigateCalls[0]).toEqual(["embed_nit2_web", colonyUrl]);
      expect(jest.getTimerCount()).toBe(0);

      harness.disposing.Fire();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(20000);
      expect(harness.embedNavigateCalls).toHaveLength(1);
    } finally {
      harness.disposing.Fire();
      jest.clearAllTimers();
      jest.useRealTimers();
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
