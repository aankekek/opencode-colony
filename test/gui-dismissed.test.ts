import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDismissGuard } from "../gui/state.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const guiDir = join(testDir, "..", "gui");

function deferred<T>() {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function loadDialogModule(fileName: string) {
  const uiMock = new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        return (...args: unknown[]) => ({ type: prop, args });
      },
    },
  );
  const cache = new Map<string, { exports: Record<string, unknown> }>();
  const load = (abs: string): unknown => {
    const existing = cache.get(abs);
    if (existing) return existing.exports;
    const mod = { exports: {} as Record<string, unknown> };
    cache.set(abs, mod);
    const code = readFileSync(abs, "utf8");
    const localRequire = (spec: string): unknown => {
      if (spec === "@opencode/ui") return uiMock;
      if (spec.startsWith("./")) return load(resolve(dirname(abs), spec));
      throw new Error(`Unexpected require: ${spec}`);
    };
    const fn = new Function("require", "module", "exports", code);
    fn(localRequire, mod, mod.exports);
    return mod.exports;
  };
  return load(join(guiDir, fileName)) as Record<string, any>;
}

function createMockSignal() {
  const listeners = new Set<() => void>();
  return {
    Connect(fn: () => void) {
      listeners.add(fn);
      return {
        Disconnect() {
          listeners.delete(fn);
        },
      };
    },
    Fire() {
      for (const fn of [...listeners]) fn();
    },
  };
}

function flattenText(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(flattenText).join(" ");
  if (node && typeof node === "object") {
    return Object.values(node as Record<string, unknown>)
      .map(flattenText)
      .join(" ");
  }
  return "";
}

describe("createDismissGuard", () => {
  test("tracks dismiss state and invalidates tokens across dismiss and reset", () => {
    const guard = createDismissGuard();

    expect(guard.isDismissed()).toBe(false);
    expect(guard.isDismissed()).toBe(false);

    const beforeDismiss = guard.token();
    guard.dismiss();
    expect(guard.isStale(beforeDismiss)).toBe(true);
    expect(guard.isDismissed()).toBe(true);
    guard.dismiss();
    expect(guard.isDismissed()).toBe(true);

    const staleToken = guard.token();
    guard.reset();
    expect(guard.isDismissed()).toBe(false);
    expect(guard.isStale(staleToken)).toBe(true);
    const currentToken = guard.token();
    expect(guard.isStale(currentToken)).toBe(false);
    guard.reset();
    expect(guard.isDismissed()).toBe(false);
  });
});

describe("dialog post-await dismissal guards", () => {
  const modules = ["control_dialog.js", "onboarding_dialog.js", "uninstall_dialog.js"];
  const requirePattern =
    /const\s*\{[^}]*\bcreateDismissGuard\b[^}]*\}\s*=\s*require\s*\(\s*["']\.\/state\.js["']\s*\)/;
  const createPattern = /const\s+([A-Za-z_$][\w$]*)\s*=\s*createDismissGuard\s*\(\s*\)/;

  for (const mod of modules) {
    test(`${mod} creates a dismiss guard, checks stale tokens after await, and calls dismiss() in onDismiss`, () => {
      const source = readFileSync(join(guiDir, mod), "utf8");

      expect(source).toMatch(requirePattern);
      const created = source.match(createPattern);
      expect(created).not.toBeNull();

      const guardName = created![1];
      const postAwaitGuard = new RegExp(
        `await[\\s\\S]{0,600}?if\\s*\\(\\s*${guardName}\\.isStale\\(tok\\)\\s*\\)\\s*return`
      );
      expect(source).toMatch(postAwaitGuard);
      expect(source.match(/const tok = guard\.token\(\);/g)?.length).toBeGreaterThan(0);
      expect(source).not.toMatch(/guard\.isDismissed\(\)\s*\)\s*return/);

      const onDismissCall = new RegExp(
        `onDismiss\\s*\\(\\s*\\)\\s*\\{[\\s\\S]{0,200}?${guardName}\\.dismiss\\(\\)`
      );
      expect(source).toMatch(onDismissCall);
    });
  }
});

describe("dialog reopen-race runtime guards", () => {
  test("uninstall dialog ignores stale fetchPlan resolution from a dismissed opening", async () => {
    const opened: string[] = [];
    let closedCount = 0;
    const Dialog = {
      Open(id: string) {
        opened.push(id);
      },
      Close() {
        closedCount++;
      },
    };
    const Toast = { Show() {} };
    const changed = createMockSignal();

    const { registerUninstallDialog } = loadDialogModule("uninstall_dialog.js");
    let registered: { onDismiss: () => void; render: (view: any) => unknown } | null = null;
    const firstPlan = deferred<any>();
    const secondPlan = deferred<any>();
    let call = 0;
    const dialog = registerUninstallDialog({
      ctx: {
        AddDialog(def: any) {
          registered = def;
        },
      },
      Dialog,
      Toast,
      changed,
      loadPlan() {
        call++;
        return call === 1 ? firstPlan.promise : secondPlan.promise;
      },
      onExecute: async () => null,
      onResetGuiStore() {},
    });

    const view = {
      Handler: (fn: unknown) => fn,
      Subscribe() {},
    };

    dialog.open();
    expect(opened).toEqual(["colony-uninstall"]);
    registered!.onDismiss();
    dialog.open();

    // Stale first fetch resolves after reopen — must NOT overwrite loading state or set stale plan
    firstPlan.resolve({
      confirmationNonce: "stale-nonce",
      categories: [
        {
          id: "runtimeData",
          title: "STALE_CATEGORY_TITLE",
          description: "stale",
          defaultChecked: true,
          items: [],
        },
      ],
      preserved: [],
    });
    await Promise.resolve();
    await Promise.resolve();

    const whileSecondPending = flattenText(registered!.render(view));
    expect(whileSecondPending).toContain("Scanning config");
    expect(whileSecondPending).not.toContain("STALE_CATEGORY_TITLE");

    secondPlan.resolve({
      confirmationNonce: "fresh-nonce",
      categories: [
        {
          id: "runtimeData",
          title: "FRESH_CATEGORY_TITLE",
          description: "fresh",
          defaultChecked: true,
          items: [],
        },
      ],
      preserved: [],
    });
    await Promise.resolve();
    await Promise.resolve();

    const afterSecond = flattenText(registered!.render(view));
    expect(afterSecond).toContain("FRESH_CATEGORY_TITLE");
    expect(afterSecond).not.toContain("STALE_CATEGORY_TITLE");
    expect(closedCount).toBe(0);
  });

  test("control dialog ignores stale fetchConfig rejection from a dismissed opening", async () => {
    let closedCount = 0;
    const Dialog = {
      Open() {},
      Close() {
        closedCount++;
      },
    };
    const Toast = { Show() {} };
    const changed = createMockSignal();

    const { registerControlDialog } = loadDialogModule("control_dialog.js");
    let registered: { onDismiss: () => void; render: (view: any) => unknown } | null = null;
    const firstCfg = deferred<any>();
    const secondCfg = deferred<any>();
    let cfgCall = 0;
    const dialog = registerControlDialog({
      ctx: {
        AddDialog(def: any) {
          registered = def;
        },
      },
      Dialog,
      Toast,
      changed,
      getState: () => ({
        snapshot: null,
        counts: { total: 0, active: 0, waiting: 0, posts: 0, paused: false, stalled: false },
        isBuzzing: false,
      }),
      modelPicker: {
        renderTrigger: () => ({ type: "trigger", args: [] }),
        renderTriggerButton: () => ({ type: "trigger", args: [] }),
        renderDropdownPanel: () => ({ type: "dropdown", args: [] }),
        isOpen: () => false,
        close() {},
      },
      loadRoleConfig() {
        cfgCall++;
        return cfgCall === 1 ? firstCfg.promise : secondCfg.promise;
      },
      onSetRoleModel: async () => ({ ok: true }),
      onOpenBoard() {},
    });

    const view = {
      Handler: (fn: unknown) => fn,
      Subscribe() {},
    };

    dialog.open();
    registered!.onDismiss();
    dialog.open();

    // First fetch rejects after reopen — must NOT surface stale error or clear loading
    firstCfg.reject(new Error("STALE_LOAD_ERROR"));
    await Promise.resolve();
    await Promise.resolve();

    const textWhileLoading = flattenText(registered!.render(view));
    expect(textWhileLoading).not.toContain("STALE_LOAD_ERROR");

    secondCfg.resolve({
      roleModels: { coordinator: "openai/gpt-5.4" },
      models: [],
    });
    await Promise.resolve();
    await Promise.resolve();

    const textAfterFresh = flattenText(registered!.render(view));
    expect(textAfterFresh).not.toContain("STALE_LOAD_ERROR");
    expect(closedCount).toBe(0);
  });
});

function collectUiNodesForTest(root: unknown, out: Array<Record<string, any>> = []): Array<Record<string, any>> {
  if (Array.isArray(root)) {
    for (const item of root) collectUiNodesForTest(item, out);
    return out;
  }
  if (root && typeof root === "object") {
    const node = root as Record<string, any>;
    if (typeof node.type === "string" && Array.isArray(node.args)) {
      out.push(node);
      for (const arg of node.args) collectUiNodesForTest(arg, out);
    }
  }
  return out;
}

function getTestNodeProps(node: Record<string, any>): Record<string, any> {
  for (const arg of node.args ?? []) {
    if (
      arg &&
      typeof arg === "object" &&
      !Array.isArray(arg) &&
      !(typeof arg.type === "string" && Array.isArray(arg.args))
    ) {
      return arg as Record<string, any>;
    }
  }
  return {};
}

function findNodeByKeyForTest(root: unknown, key: string): Record<string, any> | undefined {
  return collectUiNodesForTest(root).find((node) => getTestNodeProps(node).key === key);
}

async function flushUninstallTicks(ticks = 25) {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

async function setupUninstallAndConfirm(onExecuteResult: unknown) {
  const toasts: Array<{ title?: string; description?: string; variant?: string }> = [];
  let resetCount = 0;
  let executeCount = 0;

  const { registerUninstallDialog } = loadDialogModule("uninstall_dialog.js");
  let registered: { onDismiss: () => void; render: (view: any) => unknown } | null = null;
  const planDeferred = deferred<any>();
  const dialog = registerUninstallDialog({
    ctx: {
      AddDialog(def: any) {
        registered = def;
      },
    },
    Dialog: {
      Open() {},
      Close() {},
    },
    Toast: {
      Show(msg: { title?: string; description?: string; variant?: string }) {
        toasts.push(msg);
      },
    },
    changed: createMockSignal(),
    loadPlan: () => planDeferred.promise,
    onExecute: async () => {
      executeCount++;
      return onExecuteResult;
    },
    onResetGuiStore() {
      resetCount++;
    },
  });

  const view = {
    Handler: (fn: unknown) => fn,
    Subscribe() {},
  };

  dialog.open();
  planDeferred.resolve({
    confirmationNonce: "nonce-1",
    categories: [
      {
        id: "runtimeData",
        title: "Runtime Data",
        description: "runtime data",
        defaultChecked: true,
        items: [],
      },
    ],
    preserved: [],
  });
  await flushUninstallTicks();

  const planTree = registered!.render(view);
  const confirmBtn = findNodeByKeyForTest(planTree, "colony-uninstall-confirm");
  expect(confirmBtn).toBeDefined();
  const confirmProps = getTestNodeProps(confirmBtn!);
  expect(typeof confirmProps.onPress).toBe("function");
  // resetGuiStore defaults to true on open(), so the GUI-store checkbox is checked.
  (confirmProps.onPress as () => void)();
  await flushUninstallTicks();

  const tree = registered!.render(view);
  return {
    toasts,
    getResetCount: () => resetCount,
    getExecuteCount: () => executeCount,
    tree,
    text: flattenText(tree),
    registered: registered!,
    view,
    dialog,
  };
}

describe("uninstall dialog GUI-store reset gating (Bug #36)", () => {
  test("rejected/expired-nonce response does not reset GUI store and surfaces report/toast", async () => {
    const harness = await setupUninstallAndConfirm({
      ok: false,
      removed: [],
      edited: [],
      skipped: [],
      errors: ["Confirmation nonce expired"],
      verification: [],
      nextSteps: [],
    });

    expect(harness.getExecuteCount()).toBe(1);
    expect(harness.getResetCount()).toBe(0);
    expect(harness.text).toContain("Uninstall completed with remaining items");
    expect(harness.text).toContain("Confirmation nonce expired");
    expect(harness.text).toContain("0 removed");
    expect(harness.toasts).toHaveLength(1);
    expect(harness.toasts[0]!.title).toBe("Uninstall completed with warnings");
    expect(harness.toasts[0]!.variant).toBe("error");
    // running=false is observable via the enabled confirm button in the null-response
    // test below (same finally block); the report view itself has no running control.
  });

  test("onExecute returning null does not reset GUI store, sets visible errorMsg, and leaves running=false", async () => {
    const harness = await setupUninstallAndConfirm(null);

    expect(harness.getExecuteCount()).toBe(1);
    expect(harness.getResetCount()).toBe(0);
    expect(harness.text).toContain(
      "Uninstall request failed (no response from plugin backend).",
    );
    // result stays null, so the plan (and its confirm button) is shown again for retry.
    expect(harness.text).toContain("Confirm & Remove Selected Items");
    const confirmBtn = findNodeByKeyForTest(harness.tree, "colony-uninstall-confirm");
    expect(confirmBtn).toBeDefined();
    const confirmProps = getTestNodeProps(confirmBtn!);
    expect(confirmProps.text).toBe("Confirm & Remove Selected Items");
    expect(confirmProps.loading).toBe(false);
    expect(confirmProps.disabled).toBe(false);
    expect(harness.toasts).toHaveLength(1);
    expect(harness.toasts[0]!.variant).toBe("error");
  });

  test("successful GUI-store-only uninstall (ok:true, nothing removed/edited) does reset GUI store", async () => {
    const harness = await setupUninstallAndConfirm({
      ok: true,
      removed: [],
      edited: [],
      skipped: [],
      errors: [],
      verification: [],
      nextSteps: [],
    });

    expect(harness.getResetCount()).toBe(1);
    expect(harness.text).toContain("All selected Colony items removed and verified");
    expect(harness.toasts).toHaveLength(1);
    expect(harness.toasts[0]!.title).toBe("Colony plugin uninstalled");
    expect(harness.toasts[0]!.variant).toBe("success");
  });

  test("partial uninstall (!ok but something removed) does reset GUI store", async () => {
    const harness = await setupUninstallAndConfirm({
      ok: false,
      removed: ["/tmp/x"],
      edited: [],
      skipped: [],
      errors: ["one item failed"],
      verification: [],
      nextSteps: [],
    });

    expect(harness.getResetCount()).toBe(1);
    expect(harness.text).toContain("1 removed");
    expect(harness.text).toContain("one item failed");
    expect(harness.toasts).toHaveLength(1);
    expect(harness.toasts[0]!.title).toBe("Uninstall completed with warnings");
    expect(harness.toasts[0]!.variant).toBe("error");
  });

  test("partial uninstall (!ok but something edited) does reset GUI store", async () => {
    const harness = await setupUninstallAndConfirm({
      ok: false,
      removed: [],
      edited: ["/tmp/config"],
      skipped: [],
      errors: ["one item failed"],
      verification: [],
      nextSteps: [],
    });

    expect(harness.getResetCount()).toBe(1);
    expect(harness.text).toContain("1 config(s) updated");
    expect(harness.toasts).toHaveLength(1);
    expect(harness.toasts[0]!.variant).toBe("error");
  });
});

describe("control dialog stale config/draft state (Bug #37)", () => {
  function setupBug37ControlDialog(options: {
    loadRoleConfig: () => Promise<any>;
    onSetRoleModel: (role: string, modelSpec: string) => Promise<any>;
  }) {
    const toasts: Array<{ title?: string; description?: string; variant?: string }> = [];
    const { registerControlDialog } = loadDialogModule("control_dialog.js");
    let registered: { onDismiss: () => void; render: (view: any) => unknown } | null = null;
    const triggerPropsByKey = new Map<string, Record<string, any>>();
    const dropdownPropsByKey = new Map<string, Record<string, any>>();
    const pickerOpenKeys = new Set<string>();
    const dialog = registerControlDialog({
      ctx: {
        AddDialog(def: any) {
          registered = def;
        },
      },
      Dialog: {
        Open() {},
        Close() {},
      },
      Toast: {
        Show(msg: { title?: string; description?: string; variant?: string }) {
          toasts.push(msg);
        },
      },
      changed: createMockSignal(),
      getState: () => ({
        snapshot: null,
        counts: { total: 0, active: 0, waiting: 0, posts: 0, paused: false, stalled: false },
        isBuzzing: false,
      }),
      modelPicker: {
        renderTrigger: () => ({ type: "trigger", args: [] }),
        renderTriggerButton: (props: Record<string, any>) => {
          triggerPropsByKey.set(String(props.key), props);
          return { type: "triggerButton", args: [props] };
        },
        renderDropdownPanel: (props: Record<string, any>) => {
          dropdownPropsByKey.set(String(props.key), props);
          return { type: "dropdown", args: [props] };
        },
        isOpen: (key: string) => pickerOpenKeys.has(key),
        close() {
          pickerOpenKeys.clear();
        },
      },
      loadRoleConfig: options.loadRoleConfig,
      onSetRoleModel: options.onSetRoleModel,
      onOpenBoard() {},
    });
    const view = {
      Handler: (fn: unknown) => fn,
      Subscribe() {},
    };
    return {
      dialog,
      toasts,
      view,
      pickerOpenKeys,
      triggerPropsByKey,
      dropdownPropsByKey,
      render: () => registered!.render(view),
      dismiss: () => registered!.onDismiss(),
      triggerValueForRole: (role: string) =>
        triggerPropsByKey.get(`control-role-select-${role}`)?.value as string | undefined,
      selectDraftForRole: (role: string, spec: string) => {
        pickerOpenKeys.add(`control-role-select-${role}`);
        registered!.render(view);
        const props = dropdownPropsByKey.get(`control-role-select-${role}`);
        expect(props).toBeDefined();
        (props!.onSelect as (spec: string) => void)(spec);
      },
    };
  }

  test("reopening clears previous config and unsaved draftModels even if new loadRoleConfig rejects", async () => {
    const firstCfg = deferred<any>();
    const secondCfg = deferred<any>();
    let cfgCall = 0;
    const harness = setupBug37ControlDialog({
      loadRoleConfig() {
        cfgCall++;
        return cfgCall === 1 ? firstCfg.promise : secondCfg.promise;
      },
      onSetRoleModel: async () => ({ ok: true }),
    });

    harness.dialog.open();
    firstCfg.resolve({
      roleModels: {
        coordinator: "provider/old-coordinator",
        worker: "provider/old-worker",
      },
      models: [],
    });
    await flushUninstallTicks();

    const initialTree = harness.render();
    expect(harness.triggerValueForRole("coordinator")).toBe("provider/old-coordinator");
    expect(harness.triggerValueForRole("worker")).toBe("provider/old-worker");
    expect(flattenText(initialTree)).toContain("provider/old-coordinator");

    harness.selectDraftForRole("coordinator", "provider/draft-coordinator");
    const dirtyTree = harness.render();
    expect(harness.triggerValueForRole("coordinator")).toBe("provider/draft-coordinator");
    expect(flattenText(dirtyTree)).toContain("provider/draft-coordinator");

    harness.dismiss();
    harness.dialog.open();

    // While the second load is pending, stale config must not render role cards.
    const whilePendingText = flattenText(harness.render());
    expect(whilePendingText).toContain("Loading role models...");
    expect(whilePendingText).not.toContain("provider/old-coordinator");
    expect(whilePendingText).not.toContain("provider/draft-coordinator");
    expect(whilePendingText).not.toContain("provider/old-worker");

    secondCfg.reject(new Error("BUG37_REFRESH_FAILED"));
    await flushUninstallTicks();

    const afterRejectTree = harness.render();
    const afterRejectText = flattenText(afterRejectTree);
    expect(afterRejectText).toContain("BUG37_REFRESH_FAILED");
    expect(afterRejectText).not.toContain("provider/old-coordinator");
    expect(afterRejectText).not.toContain("provider/draft-coordinator");
    expect(afterRejectText).not.toContain("provider/old-worker");
    expect(harness.triggerValueForRole("coordinator")).not.toBe("provider/draft-coordinator");
    expect(harness.triggerValueForRole("coordinator")).not.toBe("provider/old-coordinator");
    expect(harness.triggerValueForRole("worker")).not.toBe("provider/old-worker");
    expect(afterRejectText).toContain("No pending model changes");
    const applyBtn = findNodeByKeyForTest(afterRejectTree, "control-apply-btn");
    expect(applyBtn).toBeDefined();
    expect(getTestNodeProps(applyBtn!).disabled).toBe(true);
  });

  test("handleApply preserves role 1 applied model when role 2 throws, keeps role 2 draft, surfaces error, and resets saving", async () => {
    const applied: Array<{ role: string; modelSpec: string }> = [];
    const harness = setupBug37ControlDialog({
      loadRoleConfig: async () => ({
        roleModels: {
          coordinator: "provider/old-coordinator",
          worker: "provider/old-worker",
        },
        models: [],
      }),
      onSetRoleModel: async (role: string, modelSpec: string) => {
        applied.push({ role, modelSpec });
        if (role === "worker") throw new Error("BUG37_WORKER_APPLY_FAILED");
        return { ok: true, model: "provider/applied-coordinator" };
      },
    });

    harness.dialog.open();
    await flushUninstallTicks();

    harness.selectDraftForRole("coordinator", "provider/wanted-coordinator");
    harness.selectDraftForRole("worker", "provider/new-worker");
    const dirtyTree = harness.render();
    expect(harness.triggerValueForRole("coordinator")).toBe("provider/wanted-coordinator");
    expect(harness.triggerValueForRole("worker")).toBe("provider/new-worker");

    const applyBtnBefore = findNodeByKeyForTest(dirtyTree, "control-apply-btn");
    expect(applyBtnBefore).toBeDefined();
    expect(getTestNodeProps(applyBtnBefore!).disabled).toBe(false);
    (getTestNodeProps(applyBtnBefore!).onPress as () => void)();
    await flushUninstallTicks();

    expect(applied).toEqual([
      { role: "coordinator", modelSpec: "provider/wanted-coordinator" },
      { role: "worker", modelSpec: "provider/new-worker" },
    ]);

    harness.pickerOpenKeys.clear();
    const afterTree = harness.render();
    const afterText = flattenText(afterTree);

    // Role 1 committed immediately: shows the applied model, not the old one.
    expect(harness.triggerValueForRole("coordinator")).toBe("provider/applied-coordinator");
    expect(afterText).not.toContain("provider/old-coordinator");
    // Role 2 remains in draft and the error is surfaced.
    expect(harness.triggerValueForRole("worker")).toBe("provider/new-worker");
    expect(afterText).toContain("BUG37_WORKER_APPLY_FAILED");
    expect(harness.toasts).toHaveLength(1);
    expect(harness.toasts[0]!.title).toBe("Failed to apply role models");
    expect(harness.toasts[0]!.variant).toBe("error");
    expect(harness.toasts[0]!.description).toContain("BUG37_WORKER_APPLY_FAILED");
    // saving reset to false: Apply is enabled again (worker still dirty).
    const applyBtnAfter = findNodeByKeyForTest(afterTree, "control-apply-btn");
    expect(applyBtnAfter).toBeDefined();
    const applyPropsAfter = getTestNodeProps(applyBtnAfter!);
    expect(applyPropsAfter.text).toBe("Apply Changes");
    expect(applyPropsAfter.disabled).toBe(false);
    expect(afterText).toContain("1 role change ready");
  });
});
