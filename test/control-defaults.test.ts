import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const GUI_DIR = join(TEST_DIR, "..", "gui");

type MockUiNode = { type: string; args: unknown[] };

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

function isMockUiNode(value: unknown): value is MockUiNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as MockUiNode).type === "string" &&
    Array.isArray((value as MockUiNode).args)
  );
}

function getNodeProps(node: MockUiNode): Record<string, any> {
  for (const arg of node.args) {
    if (typeof arg === "object" && arg !== null && !Array.isArray(arg) && !isMockUiNode(arg)) {
      return arg as Record<string, any>;
    }
  }
  return {};
}

function collectUiNodes(
  root: unknown,
  predicate: (node: MockUiNode, props: Record<string, any>) => boolean,
): MockUiNode[] {
  const results: MockUiNode[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isMockUiNode(value)) return;
    const props = getNodeProps(value);
    if (predicate(value, props)) results.push(value);
    for (const arg of value.args) visit(arg);
  };
  visit(root);
  return results;
}

function findUiNode(
  root: unknown,
  predicate: (node: MockUiNode, props: Record<string, any>) => boolean,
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

async function flushMicrotasks(ticks = 20) {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

const catalog = [
  {
    providerID: "opencode-go",
    id: "deepseek-v4.1-flash",
    variants: ["low", "high", "max"],
  },
  {
    providerID: "opencode-go",
    id: "muse-ember-1.1",
    variants: ["max"],
  },
  {
    providerID: "opencode-go",
    id: "iceman-contributor-free",
    variants: [],
  },
  {
    providerID: "openai",
    id: "gpt-5.4",
    variants: ["high"],
  },
];

const recommended = {
  coordinator: "opencode-go/deepseek-v4.1-flash#high",
  worker: "opencode-go/muse-ember-1.1#max",
  verifier: "opencode-go/deepseek-v4.1-flash#max",
  monitor: "opencode-go/iceman-contributor-free",
};

function createControlHarness(options: {
  getConfig: () => Promise<any> | any;
  setRoleModel?: (role: string, spec: string) => Promise<any>;
}) {
  const ui = createUiMock();
  const changed = { Fire() {} };
  const toasts: any[] = [];
  const setRoleModelCalls: Array<{ role: string; spec: string }> = [];
  let openPickerKey = "";
  let dialogDef: any;

  const modelPicker = {
    renderTriggerButton(props: any) {
      return {
        type: "button",
        args: [
          {
            key: props.key,
            text: props.value || "(none)",
            label: props.label,
            disabled: Boolean(props.disabled),
            onPress() {
              openPickerKey = openPickerKey === props.key ? "" : props.key;
              changed.Fire();
            },
          },
        ],
      };
    },
    renderDropdownPanel(props: any) {
      return {
        type: "col",
        args: [
          { key: props.key },
          (props.options ?? []).map((opt: any) => ({
            type: "option",
            args: [
              {
                key: `${props.key}-option-${opt.spec}`,
                text: opt.spec,
                label: opt.label,
                recommended: Boolean(opt.isRecommended),
                onPress() {
                  openPickerKey = "";
                  props.onSelect(opt.spec);
                },
              },
            ],
          })),
        ],
      };
    },
    isOpen(key: string) {
      return openPickerKey === key;
    },
    close() {
      openPickerKey = "";
    },
  };

  const mod = loadGuiCommonJs(join(GUI_DIR, "control_dialog.js"), {
    "@opencode/ui": ui,
  }) as {
    registerControlDialog: (deps: any) => { open: () => void };
  };

  const control = mod.registerControlDialog({
    ctx: {
      AddDialog(def: any) {
        dialogDef = def;
      },
    },
    Dialog: { Open() {}, Close() {} },
    Toast: {
      Show(toast: any) {
        toasts.push(toast);
      },
    },
    changed,
    modelPicker,
    getState: () => ({
      snapshot: null,
      counts: { active: 0, waiting: 0, posts: 0, paused: false, stalled: false },
      isBuzzing: false,
    }),
    loadRoleConfig: async () => options.getConfig(),
    onSetRoleModel: async (role: string, spec: string) => {
      setRoleModelCalls.push({ role, spec });
      if (options.setRoleModel) return options.setRoleModel(role, spec);
      return { ok: true, model: spec };
    },
    onOpenBoard() {},
  });

  const mockView = { Handler: (fn: (...args: unknown[]) => unknown) => fn };
  const render = () => dialogDef.render(mockView);
  const trigger = (tree: unknown, role: string) =>
    findUiNode(
      tree,
      (node, props) => node.type === "button" && props.key === `control-role-select-${role}`,
    );
  const triggerText = (tree: unknown, role: string) =>
    String(getNodeProps(trigger(tree, role)!).text);
  const applyButton = (tree: unknown) =>
    findUiNode(tree, (node, props) => node.type === "button" && props.key === "control-apply-btn")!;
  const modifiedBadges = (tree: unknown) =>
    collectUiNodes(tree, (node, props) => node.type === "badge" && props.text === "Modified");
  const inheritedBadges = (tree: unknown) =>
    collectUiNodes(
      tree,
      (node, props) => node.type === "badge" && props.text === "Inherited (session)",
    );
  const saveDefaultsButton = (tree: unknown) =>
    findUiNode(
      tree,
      (node, props) => node.type === "button" && props.key === "control-save-defaults-btn",
    );
  const hasNoPendingNote = (tree: unknown) =>
    Boolean(
      findUiNode(
        tree,
        (node) =>
          node.type === "text" &&
          String(node.args[0] ?? "").includes("No pending model changes"),
      ),
    );

  async function open() {
    control.open();
    await flushMicrotasks();
  }

  async function chooseOption(tree: unknown, role: string, spec: string) {
    const triggerNode = trigger(tree, role);
    expect(triggerNode).toBeDefined();
    getNodeProps(triggerNode!).onPress();
    // Control's model picker open state lives in the mock; re-render same tree.
    const openedTree = render();
    const option = findUiNode(
      openedTree,
      (node, props) =>
        node.type === "option" && props.key === `control-role-select-${role}-option-${spec}`,
    );
    expect(option).toBeDefined();
    getNodeProps(option!).onPress();
    await flushMicrotasks(2);
  }

  return {
    open,
    render,
    chooseOption,
    trigger,
    triggerText,
    applyButton,
    modifiedBadges,
    inheritedBadges,
    saveDefaultsButton,
    hasNoPendingNote,
    setRoleModelCalls,
    toasts,
  };
}

describe("Colony Control role-default agreement with Setup Wizard", () => {
  test("fresh unconfigured roleModels displays per-role recommendations as Inherited (session) with no pending changes and 1-click Save Suggested Defaults", async () => {
    const harness = createControlHarness({
      getConfig: () => ({ roleModels: {}, models: catalog }),
    });
    await harness.open();

    let tree = harness.render();
    for (const [role, spec] of Object.entries(recommended)) {
      expect(harness.triggerText(tree, role)).toBe(spec);
    }
    expect(harness.modifiedBadges(tree)).toHaveLength(0);
    expect(harness.inheritedBadges(tree)).toHaveLength(4);
    expect(harness.hasNoPendingNote(tree)).toBe(true);
    expect(getNodeProps(harness.applyButton(tree)).disabled).toBe(true);

    const saveBtn = harness.saveDefaultsButton(tree);
    expect(saveBtn).toBeDefined();
    expect(getNodeProps(saveBtn!).text).toBe("Save Suggested Defaults");

    getNodeProps(saveBtn!).onPress();
    await flushMicrotasks();

    expect(harness.setRoleModelCalls).toEqual([
      { role: "coordinator", spec: recommended.coordinator },
      { role: "worker", spec: recommended.worker },
      { role: "verifier", spec: recommended.verifier },
      { role: "monitor", spec: recommended.monitor },
    ]);

    tree = harness.render();
    expect(harness.inheritedBadges(tree)).toHaveLength(0);
    expect(harness.saveDefaultsButton(tree)).toBeUndefined();
    expect(harness.modifiedBadges(tree)).toHaveLength(0);
    expect(harness.hasNoPendingNote(tree)).toBe(true);
  });

  test("RPC configuredRoleModels distinguishes saved roles from recommended display fallback", async () => {
    const harness = createControlHarness({
      getConfig: () => ({
        roleModels: { ...recommended },
        configuredRoleModels: {},
        recommendedRoleModels: { ...recommended },
        models: catalog,
      }),
    });
    await harness.open();

    let tree = harness.render();
    expect(harness.modifiedBadges(tree)).toHaveLength(0);
    expect(harness.inheritedBadges(tree)).toHaveLength(4);
    expect(harness.saveDefaultsButton(tree)).toBeDefined();

    getNodeProps(harness.saveDefaultsButton(tree)!).onPress();
    await flushMicrotasks();

    expect(harness.setRoleModelCalls).toHaveLength(4);
    tree = harness.render();
    expect(harness.inheritedBadges(tree)).toHaveLength(0);
    expect(harness.saveDefaultsButton(tree)).toBeUndefined();
  });

  test("explicit selection marks only that role dirty and Apply persists only the chosen role", async () => {
    const harness = createControlHarness({
      getConfig: () => ({ roleModels: {}, models: catalog }),
    });
    await harness.open();

    let tree = harness.render();
    const chosen = "opencode-go/deepseek-v4.1-flash#low";
    await harness.chooseOption(tree, "worker", chosen);

    tree = harness.render();
    expect(harness.triggerText(tree, "worker")).toBe(chosen);
    expect(harness.triggerText(tree, "coordinator")).toBe(recommended.coordinator);
    expect(harness.triggerText(tree, "verifier")).toBe(recommended.verifier);
    expect(harness.triggerText(tree, "monitor")).toBe(recommended.monitor);
    expect(harness.modifiedBadges(tree)).toHaveLength(1);
    expect(harness.hasNoPendingNote(tree)).toBe(false);
    expect(getNodeProps(harness.applyButton(tree)).disabled).toBe(false);

    getNodeProps(harness.applyButton(tree)).onPress();
    await flushMicrotasks();

    expect(harness.setRoleModelCalls).toEqual([{ role: "worker", spec: chosen }]);

    tree = harness.render();
    expect(harness.triggerText(tree, "worker")).toBe(chosen);
    expect(harness.modifiedBadges(tree)).toHaveLength(0);
    expect(harness.hasNoPendingNote(tree)).toBe(true);
    expect(getNodeProps(harness.applyButton(tree)).disabled).toBe(true);
  });

  test("choosing the already-active recommended value is not a change and Reset restores the baseline", async () => {
    const harness = createControlHarness({
      getConfig: () => ({ roleModels: {}, models: catalog }),
    });
    await harness.open();

    let tree = harness.render();
    await harness.chooseOption(tree, "worker", recommended.worker);
    tree = harness.render();
    expect(harness.modifiedBadges(tree)).toHaveLength(0);
    expect(harness.hasNoPendingNote(tree)).toBe(true);
    expect(getNodeProps(harness.applyButton(tree)).disabled).toBe(true);

    await harness.chooseOption(tree, "worker", "opencode-go/deepseek-v4.1-flash#low");
    tree = harness.render();
    expect(harness.modifiedBadges(tree)).toHaveLength(1);
    const resetButton = findUiNode(
      tree,
      (node, props) => node.type === "button" && props.key === "control-reset-btn",
    );
    expect(resetButton).toBeDefined();
    getNodeProps(resetButton!).onPress();

    tree = harness.render();
    expect(harness.triggerText(tree, "worker")).toBe(recommended.worker);
    expect(harness.modifiedBadges(tree)).toHaveLength(0);
    expect(harness.hasNoPendingNote(tree)).toBe(true);
    expect(harness.setRoleModelCalls).toHaveLength(0);
  });

  test("configured roleModels and live member overrides win over recommendations without showing dirty", async () => {
    const liveWorker = "openai/gpt-5.4#high";
    const harness = createControlHarness({
      getConfig: () => ({
        roleModels: {
          ...recommended,
          worker: liveWorker,
        },
        models: catalog,
      }),
    });
    await harness.open();

    let tree = harness.render();
    expect(harness.triggerText(tree, "worker")).toBe(liveWorker);
    expect(harness.triggerText(tree, "coordinator")).toBe(recommended.coordinator);
    expect(harness.modifiedBadges(tree)).toHaveLength(0);
    expect(harness.inheritedBadges(tree)).toHaveLength(0);
    expect(harness.saveDefaultsButton(tree)).toBeUndefined();
    expect(harness.hasNoPendingNote(tree)).toBe(true);
    expect(getNodeProps(harness.applyButton(tree)).disabled).toBe(true);

    await harness.chooseOption(tree, "worker", recommended.worker);
    tree = harness.render();
    expect(harness.modifiedBadges(tree)).toHaveLength(1);
    getNodeProps(harness.applyButton(tree)).onPress();
    await flushMicrotasks();

    expect(harness.setRoleModelCalls).toEqual([
      { role: "worker", spec: recommended.worker },
    ]);
  });

  test("partially configured raw roleModels fills only unconfigured roles from recommendations", async () => {
    const customWorker = "opencode-go/muse-ember-1.1#max";
    const harness = createControlHarness({
      getConfig: () => ({
        roleModels: { worker: customWorker },
        models: catalog,
      }),
    });
    await harness.open();

    let tree = harness.render();
    expect(harness.triggerText(tree, "coordinator")).toBe(recommended.coordinator);
    expect(harness.triggerText(tree, "worker")).toBe(customWorker);
    expect(harness.triggerText(tree, "verifier")).toBe(recommended.verifier);
    expect(harness.triggerText(tree, "monitor")).toBe(recommended.monitor);
    expect(harness.inheritedBadges(tree)).toHaveLength(3);
    expect(harness.hasNoPendingNote(tree)).toBe(true);
    expect(getNodeProps(harness.applyButton(tree)).disabled).toBe(true);

    const saveBtn = harness.saveDefaultsButton(tree);
    expect(saveBtn).toBeDefined();
    getNodeProps(saveBtn!).onPress();
    await flushMicrotasks();

    expect(harness.setRoleModelCalls).toEqual([
      { role: "coordinator", spec: recommended.coordinator },
      { role: "verifier", spec: recommended.verifier },
      { role: "monitor", spec: recommended.monitor },
    ]);
    tree = harness.render();
    expect(harness.inheritedBadges(tree)).toHaveLength(0);
    expect(harness.saveDefaultsButton(tree)).toBeUndefined();
  });
});
