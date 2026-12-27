// @ts-check
"use strict";

const ui = require("@opencode/ui");
const { createDismissGuard, formatBytes } = require("./state.js");

/**
 * @typedef {"pluginRegistration" | "gitWorktreesAndBranches" | "runtimeData" | "buildArtifacts" | "tempFiles"} UninstallCategoryId
 */

/**
 * @typedef {Record<UninstallCategoryId, boolean>} UninstallSelection
 */

/**
 * @typedef {object} UninstallPlanItem
 * @property {string} kind
 * @property {string} path
 * @property {string} detail
 * @property {number | undefined} [sizeBytes]
 */

/**
 * @typedef {object} UninstallPlanCategory
 * @property {UninstallCategoryId} id
 * @property {string} title
 * @property {string} description
 * @property {boolean} defaultChecked
 * @property {UninstallPlanItem[]} items
 */

/**
 * @typedef {object} UninstallPlan
 * @property {string} confirmationNonce
 * @property {UninstallPlanCategory[]} categories
 * @property {string[]} preserved
 */

/**
 * @typedef {object} UninstallVerificationCheck
 * @property {string} label
 * @property {boolean} passed
 * @property {string} detail
 */

/**
 * @typedef {object} UninstallResult
 * @property {boolean} ok
 * @property {string[]} removed
 * @property {string[]} edited
 * @property {string[]} skipped
 * @property {string[]} errors
 * @property {UninstallVerificationCheck[]} verification
 * @property {string[]} nextSteps
 */

/**
 * @typedef {object} RegisterUninstallDialogOptions
 * @property {WindowContext} ctx
 * @property {DialogService} Dialog
 * @property {ToastService} Toast
 * @property {{ Fire(): void }} changed
 * @property {() => Promise<UninstallPlan | null>} loadPlan
 * @property {(categories: Partial<UninstallSelection>, confirmationNonce: string) => Promise<UninstallResult | null>} onExecute
 * @property {() => void} onResetGuiStore
 */

/**
 * @returns {UninstallSelection}
 */
function createDefaultSelection() {
  return {
    pluginRegistration: true,
    gitWorktreesAndBranches: true,
    runtimeData: true,
    buildArtifacts: true,
    tempFiles: true,
  };
}

/**
 * Register the Colony uninstall checklist dialog (`colony-uninstall`).
 *
 * @param {RegisterUninstallDialogOptions} opts
 * @returns {{ open: () => void }}
 */
function registerUninstallDialog(opts) {
  const { ctx, Dialog, Toast, changed, loadPlan, onExecute, onResetGuiStore } = opts;
  const guard = createDismissGuard();

  let loading = false;
  let running = false;
  /** @type {string | null} */
  let errorMsg = null;
  /** @type {UninstallPlan | null} */
  let plan = null;
  /** @type {UninstallResult | null} */
  let result = null;
  let resetGuiStore = true;
  /** @type {UninstallSelection} */
  let selected = createDefaultSelection();

  function redraw() {
    changed.Fire();
  }

  /**
   * @returns {number}
   */
  function getSelectedCount() {
    return Object.values(selected).filter(Boolean).length + (resetGuiStore ? 1 : 0);
  }

  /**
   * @returns {Promise<void>}
   */
  async function fetchPlan() {
    const tok = guard.token();
    try {
      const p = await loadPlan();
      if (guard.isStale(tok)) return;
      plan = p;
      if (p && Array.isArray(p.categories)) {
        const next = { ...selected };
        for (const cat of p.categories) {
          next[cat.id] = Boolean(cat.defaultChecked);
        }
        selected = next;
      }
    } catch (err) {
      if (guard.isStale(tok)) return;
      errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      if (!guard.isStale(tok)) {
        loading = false;
        redraw();
      }
    }
  }

  /**
   * @returns {Promise<void>}
   */
  async function handleConfirm() {
    const tok = guard.token();
    if (running) return;
    running = true;
    errorMsg = null;
    redraw();
    try {
      const res = await onExecute({ ...selected }, plan ? plan.confirmationNonce : "");
      if (guard.isStale(tok)) return;
      if (!res) {
        result = null;
        errorMsg = "Uninstall request failed (no response from plugin backend).";
        Toast.Show({
          title: "Uninstall failed",
          description: errorMsg,
          variant: "error",
        });
      } else {
        const uninstallExecuted = Boolean(
          res &&
            (res.ok ||
              (Array.isArray(res.removed) && res.removed.length > 0) ||
              (Array.isArray(res.edited) && res.edited.length > 0)),
        );
        if (resetGuiStore && uninstallExecuted) {
          onResetGuiStore();
        }
        result = res;
        if (res.ok) {
          Toast.Show({
            title: "Colony plugin uninstalled",
            description: "Reload or restart OpenCode to finish unloading.",
            variant: "success",
          });
        } else {
          Toast.Show({
            title: "Uninstall completed with warnings",
            description: `${res.errors.length} error(s) — check verification checklist.`,
            variant: "error",
          });
        }
      }
    } catch (err) {
      if (guard.isStale(tok)) return;
      errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      if (!guard.isStale(tok)) {
        running = false;
        redraw();
      }
    }
  }

  /**
   * @param {View} view
   * @param {UninstallResult} res
   * @returns {UiNode}
   */
  function renderReport(view, res) {
    return ui.col({ gap: 14, w: "full" }, [
      ui.frame(
        {
          direction: "col",
          w: "full",
          pad: 12,
          gap: 4,
          radius: 8,
          fill: res.ok ? "status-success-bg" : "status-danger-bg",
          border: res.ok ? "status-success" : "status-danger",
          borderWidth: 1,
        },
        [
          ui.text(
            res.ok
              ? "All selected Colony items removed and verified"
              : "Uninstall completed with remaining items",
            {
              weight: "semibold",
              color: res.ok ? "text-strong" : "status-danger-strong",
            },
          ),
          ui.text(
            `${res.removed.length} removed · ${res.edited.length} config(s) updated · ${res.skipped.length} skipped · ${res.errors.length} error(s)`,
            { color: "text-weak" },
          ),
        ],
      ),
      ui.col({ gap: 8, w: "full" }, [
        ui.text("Verification Checklist", {
          weight: "semibold",
          color: "text-strong",
        }),
        ui.col(
          { gap: 6, w: "full" },
          res.verification.map((chk, idx) =>
            ui.row(
              {
                key: `colony-uninstall-chk-${idx}`,
                align: "start",
                gap: 8,
                w: "full",
                pad: 8,
                radius: 6,
                fill: "surface-1",
                border: "border-weak",
                borderWidth: 1,
              },
              [
                ui.text(chk.passed ? "✓" : "✗", {
                  weight: "bold",
                  color: chk.passed ? "status-success" : "status-danger",
                }),
                ui.col({ gap: 2, grow: 1, shrink: true }, [
                  ui.text(chk.label, {
                    weight: "medium",
                    color: "text-strong",
                  }),
                  ui.text(chk.detail, { color: "text-weak", wrap: true }),
                ]),
              ],
            ),
          ),
        ),
      ]),
      res.errors.length > 0
        ? ui.col({ gap: 6, w: "full" }, [
            ui.text("Errors", {
              weight: "semibold",
              color: "status-danger-strong",
            }),
            ui.col(
              { gap: 4, w: "full" },
              res.errors.map((err, idx) =>
                ui.text(`• ${err}`, {
                  key: `colony-uninstall-err-${idx}`,
                  color: "status-danger-strong",
                  wrap: true,
                }),
              ),
            ),
          ])
        : null,
      res.nextSteps.length > 0
        ? ui.col({ gap: 6, w: "full" }, [
            ui.text("Final Host Reload Commands", {
              weight: "semibold",
              color: "text-strong",
            }),
            ui.frame(
              {
                direction: "col",
                w: "full",
                pad: 10,
                radius: 6,
                fill: "surface-2",
                border: "border-weak",
                borderWidth: 1,
              },
              [
                ui.text(res.nextSteps.join("\n"), {
                  mono: true,
                  selectable: true,
                  wrap: true,
                  color: "text-base",
                }),
              ],
            ),
          ])
        : null,
      ui.row({ align: "center", justify: "between", pt: 4, w: "full" }, [
        ui.spacer({}),
        ui.button({
          key: "colony-uninstall-close",
          text: "Close",
          variant: "contrast",
          onPress: view.Handler(() => {
            Dialog.Close();
          }),
        }),
      ]),
    ]);
  }

  /**
   * @param {View} view
   * @param {UninstallPlan} p
   * @returns {UiNode}
   */
  function renderPlan(view, p) {
    const selectedCount = getSelectedCount();
    return ui.col({ gap: 14, w: "full" }, [
      ui.text(
        "Confirm what will be removed from this machine. Unchecked categories will be skipped; source code and backups remain untouched.",
        { color: "text-weak", wrap: true },
      ),
      ui.col({ gap: 10, w: "full" }, [
        ...p.categories.map((cat) => {
          const isChecked = Boolean(selected[cat.id]);
          const countText =
            cat.items.length === 0
              ? "Clean"
              : `${cat.items.length} item${cat.items.length === 1 ? "" : "s"}`;
          return ui.frame(
            {
              key: `colony-uninstall-cat-card-${cat.id}`,
              direction: "col",
              w: "full",
              pad: 12,
              gap: 8,
              radius: 8,
              fill: isChecked ? "surface-1" : "bg-weak",
              border: isChecked ? "border-base" : "border-weak",
              borderWidth: 1,
            },
            [
              ui.row({ align: "start", justify: "between", gap: 8, w: "full" }, [
                ui.box({ grow: 1, shrink: true }, [
                  ui.checkbox({
                    key: `colony-uninstall-cat-${cat.id}`,
                    text: cat.title,
                    description: cat.description,
                    checked: isChecked,
                    disabled: running,
                    onChange: view.Handler((ev) => {
                      selected = { ...selected, [cat.id]: Boolean(ev.checked) };
                      redraw();
                    }),
                  }),
                ]),
                ui.badge({
                  text: countText,
                  variant: cat.items.length === 0 ? "subtle" : "neutral",
                }),
              ]),
              cat.items.length === 0
                ? ui.text("Nothing detected on disk", {
                    color: "text-weaker",
                    pl: 24,
                  })
                : ui.col(
                    { gap: 6, w: "full", pl: 24 },
                    cat.items.map((item, idx) => {
                      const sizeLabel = item.sizeBytes ? formatBytes(item.sizeBytes) : "";
                      const detailText = sizeLabel
                        ? `${item.detail} (${sizeLabel})`
                        : item.detail;
                      return ui.col(
                        {
                          key: `colony-uninstall-item-${cat.id}-${idx}`,
                          gap: 2,
                          w: "full",
                        },
                        [
                          ui.row({ align: "center", gap: 6, wrap: true }, [
                            ui.badge({ text: item.kind, variant: "subtle" }),
                            ui.text(item.path, {
                              mono: true,
                              color: "text-strong",
                              selectable: true,
                              wrap: true,
                            }),
                          ]),
                          ui.text(detailText, {
                            color: "text-weak",
                            wrap: true,
                          }),
                        ],
                      );
                    }),
                  ),
            ],
          );
        }),
        ui.frame(
          {
            key: "colony-uninstall-cat-card-gui-store",
            direction: "col",
            w: "full",
            pad: 12,
            gap: 8,
            radius: 8,
            fill: resetGuiStore ? "surface-1" : "bg-weak",
            border: resetGuiStore ? "border-base" : "border-weak",
            borderWidth: 1,
          },
          [
            ui.row({ align: "start", justify: "between", gap: 8, w: "full" }, [
              ui.box({ grow: 1, shrink: true }, [
                ui.checkbox({
                  key: "colony-uninstall-cat-gui-store",
                  text: "6. Colony GUI Settings Store",
                  description:
                    "Reset saved GUI preferences and onboarding state back to defaults.",
                  checked: resetGuiStore,
                  disabled: running,
                  onChange: view.Handler((ev) => {
                    resetGuiStore = Boolean(ev.checked);
                    redraw();
                  }),
                }),
              ]),
              ui.badge({ text: "1 store", variant: "neutral" }),
            ]),
          ],
        ),
      ]),
      ui.frame(
        {
          direction: "col",
          w: "full",
          pad: 12,
          gap: 6,
          radius: 8,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 1,
        },
        [
          ui.text("Preserved (Not Removed)", {
            weight: "semibold",
            color: "text-strong",
          }),
          ui.col(
            { gap: 3, w: "full" },
            p.preserved.map((line, idx) =>
              ui.text(`• ${line}`, {
                key: `colony-uninstall-preserved-${idx}`,
                color: "text-weak",
                wrap: true,
              }),
            ),
          ),
        ],
      ),
      ui.row({ align: "center", justify: "between", gap: 8, pt: 4, w: "full" }, [
        ui.button({
          key: "colony-uninstall-cancel",
          text: "Cancel",
          variant: "ghost",
          disabled: running,
          onPress: view.Handler(() => {
            Dialog.Close();
          }),
        }),
        ui.button({
          key: "colony-uninstall-confirm",
          text: running ? "Removing..." : "Confirm & Remove Selected Items",
          variant: "contrast",
          disabled: running || selectedCount === 0,
          loading: running,
          onPress: view.Handler(() => {
            void handleConfirm();
          }),
        }),
      ]),
    ]);
  }

  ctx.AddDialog({
    id: "colony-uninstall",
    title: "Uninstall Colony Plugin — Removal Checklist",
    size: "large",
    onDismiss() {
      guard.dismiss();
    },
    render(view) {
      return ui.col({ h: "full", w: "full", fill: "bg-base", gap: 0 }, [
        ui.dialogHeader({
          title: "Uninstall Colony Plugin — Removal Checklist",
          wrapTitle: false,
        }),
        ui.col(
          {
            grow: 1,
            shrink: true,
            minH: 0,
            w: "full",
            scrollY: true,
            pad: 16,
            gap: 12,
          },
          [
            errorMsg
              ? ui.frame(
                  {
                    direction: "row",
                    w: "full",
                    pad: 10,
                    radius: 8,
                    fill: "status-danger-bg",
                    border: "status-danger",
                    borderWidth: 1,
                  },
                  [
                    ui.text(errorMsg, {
                      color: "status-danger-strong",
                      wrap: true,
                    }),
                  ],
                )
              : null,
            loading
              ? ui.row(
                  {
                    w: "full",
                    py: 32,
                    align: "center",
                    justify: "center",
                    gap: 10,
                  },
                  [
                    ui.loader({ size: 16 }),
                    ui.text(
                      "Scanning config, git worktrees, runtime data, and temp files...",
                      { color: "text-weak" },
                    ),
                  ],
                )
              : result !== null
                ? renderReport(view, result)
                : plan
                  ? renderPlan(view, plan)
                  : null,
          ],
        ),
      ]);
    },
  });

  return {
    open() {
      guard.reset();
      loading = true;
      running = false;
      errorMsg = null;
      plan = null;
      result = null;
      resetGuiStore = true;
      selected = createDefaultSelection();
      Dialog.Open("colony-uninstall");
      redraw();
      void fetchPlan();
    },
  };
}

module.exports = { registerUninstallDialog };
