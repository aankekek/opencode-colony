// @ts-check
"use strict";

const ui = require("@opencode/ui");
const { createDismissGuard } = require("./state.js");
const {
  ROLE_ORDER,
  RECOMMENDED_ROLE_TARGETS,
  resolveRecommendedRoleModels,
  buildSortedModelOptions,
} = require("./recommended_models.js");

/**
 * @typedef {import("./recommended_models.js").ColonyControlRole} ColonyControlRole
 * @typedef {import("./recommended_models.js").ColonyModelCatalogItem} ColonyModelCatalogItem
 * @typedef {import("./recommended_models.js").ModelOption} ModelOption
 */

/**
 * @typedef {object} ColonyRoleConfig
 * @property {ColonyModelCatalogItem[] | undefined} [models]
 * @property {Partial<Record<ColonyControlRole, string>> | undefined} [roleModels]
 */

/**
 * @typedef {object} OnboardingModelPicker
 * @property {(args: {
 *   view?: View,
 *   key: string,
 *   value?: string,
 *   options?: ModelOption[],
 *   disabled?: boolean,
 *   label?: string,
 *   onSelect: (spec: string) => void,
 * }) => UiNode} renderTrigger
 * @property {() => void} close
 */

/**
 * @typedef {object} RegisterOnboardingDialogOptions
 * @property {WindowContext} ctx
 * @property {DialogService} Dialog
 * @property {ToastService} Toast
 * @property {{ Fire(): void }} changed
 * @property {OnboardingModelPicker} modelPicker
 * @property {() => Promise<ColonyRoleConfig | null>} loadRoleConfig
 * @property {(() => boolean) | undefined} [getAutoAllowShell]
 * @property {((enabled: boolean) => void | Promise<void>) | undefined} [onToggleAutoAllowShell]
 * @property {(selections: Record<ColonyControlRole, string>) => Promise<{ ok: boolean, errors: string[] }>} onApplyModels
 * @property {() => void} onComplete
 * @property {() => void} onSkip
 */

/**
 * Computes a truthful subtitle for the recommended model card: uses the
 * curated target `displayLabel` when `recSpec` matched the primary target,
 * otherwise uses the resolved catalog model's friendly name (if present).
 *
 * @param {ColonyModelCatalogItem[]} models
 * @param {import("./recommended_models.js").RecommendedRoleTarget} target
 * @param {string} recSpec
 * @returns {string}
 */
function recommendedCardCaption(models, target, recSpec) {
  const hashIdx = recSpec.indexOf("#");
  const base = hashIdx >= 0 ? recSpec.slice(0, hashIdx) : recSpec;
  const variant = hashIdx >= 0 ? recSpec.slice(hashIdx + 1) : "";
  const slashIdx = base.indexOf("/");
  const providerID = slashIdx >= 0 ? base.slice(0, slashIdx) : "";
  const id = slashIdx >= 0 ? base.slice(slashIdx + 1) : base;
  const matchedModel = models.find((m) => m.providerID === providerID && m.id === id);
  const matchesPrimaryTarget = target.patterns.some(
    (p) => p.test(id) || Boolean(matchedModel && matchedModel.name && p.test(matchedModel.name)),
  );
  if (matchesPrimaryTarget || models.length === 0) {
    return target.displayLabel;
  }
  if (matchedModel && matchedModel.name) {
    return variant ? `${matchedModel.name} · ${variant}` : matchedModel.name;
  }
  return variant ? `${base} · ${variant}` : "Matched from your available model catalog";
}

/**
 * @returns {Record<ColonyControlRole, string>}
 */
function createDefaultSelections() {
  return {
    coordinator: RECOMMENDED_ROLE_TARGETS.coordinator.fallbackSpec,
    worker: RECOMMENDED_ROLE_TARGETS.worker.fallbackSpec,
    verifier: RECOMMENDED_ROLE_TARGETS.verifier.fallbackSpec,
    monitor: RECOMMENDED_ROLE_TARGETS.monitor.fallbackSpec,
  };
}

/**
 * Register the Colony model onboarding dialog (`colony-onboarding`).
 *
 * @param {RegisterOnboardingDialogOptions} opts
 * @returns {{ open: () => void }}
 */
function registerOnboardingDialog(opts) {
  const {
    ctx,
    Dialog,
    Toast,
    changed,
    modelPicker,
    loadRoleConfig,
    getAutoAllowShell,
    onToggleAutoAllowShell,
    onApplyModels,
    onComplete,
    onSkip,
  } = opts;

  const guard = createDismissGuard();

  let loading = false;
  let saving = false;
  /** @type {string | null} */
  let errorMsg = null;
  /** @type {ColonyModelCatalogItem[]} */
  let catalog = [];
  /** @type {Partial<Record<ColonyControlRole, string>> | undefined} */
  let roleModelsFallback;
  let stepIndex = -1; // -1 = choose mode, 0..3 = manual role steps
  /** @type {Record<ColonyControlRole, string>} */
  let selections = createDefaultSelections();

  function redraw() {
    changed.Fire();
  }

  /**
   * @returns {Record<ColonyControlRole, string>}
   */
  function getRecommended() {
    return resolveRecommendedRoleModels(catalog, roleModelsFallback);
  }

  /**
   * @param {Record<ColonyControlRole, string>} chosen
   * @returns {Promise<void>}
   */
  async function applyAndFinish(chosen) {
    const tok = guard.token();
    if (saving) return;
    saving = true;
    errorMsg = null;
    redraw();
    try {
      const res = await onApplyModels(chosen);
      if (guard.isStale(tok)) return;
      if (!res || !res.ok) {
        const msg =
          (res && Array.isArray(res.errors) && res.errors.join("; ")) ||
          "Failed to apply one or more role models.";
        errorMsg = msg;
        Toast.Show({
          title: "Could not save all Colony models",
          description: msg,
          variant: "error",
        });
        return;
      }
      Toast.Show({
        title: "Colony role models configured",
        description: `Coordinator: ${chosen.coordinator}`,
        variant: "success",
      });
      modelPicker.close();
      onComplete();
    } catch (err) {
      if (guard.isStale(tok)) return;
      errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      if (!guard.isStale(tok)) {
        saving = false;
        redraw();
      }
    }
  }

  /**
   * @returns {Promise<void>}
   */
  async function loadInitialConfig() {
    const tok = guard.token();
    try {
      const cfg = await loadRoleConfig();
      if (guard.isStale(tok)) return;
      const models = cfg && Array.isArray(cfg.models) ? cfg.models : [];
      catalog = models;
      roleModelsFallback = cfg && cfg.roleModels ? cfg.roleModels : undefined;
      selections = resolveRecommendedRoleModels(models, roleModelsFallback);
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
   * @param {View} view
   * @returns {UiNode}
   */
  function renderIntro(view) {
    const recommended = getRecommended();
    const turboOn = typeof getAutoAllowShell === "function" ? Boolean(getAutoAllowShell()) : true;
    return ui.col({ gap: 14, w: "full" }, [
      ui.text(
        "Welcome to Colony! How would you like to configure models for your 4 Colony roles?",
        { color: "text-base", wrap: true },
      ),
      ui.col({ gap: 10, w: "full" }, [
        ui.frame(
          {
            key: "colony-onboard-mode-recommended",
            direction: "col",
            w: "full",
            pad: 14,
            gap: 8,
            radius: 10,
            fill: "accent-subtle",
            border: "accent",
            borderWidth: 1,
            hover: saving ? undefined : "surface-hover",
            cursor: saving ? "not-allowed" : "pointer",
            opacity: saving ? 0.65 : 1,
            role: "button",
            label: "Use Recommended Models",
            onPress: view.Handler(() => {
              if (saving) return;
              void applyAndFinish(recommended);
            }),
          },
          [
            ui.row({ align: "center", justify: "between", gap: 8, w: "full" }, [
              ui.text("Use Recommended Models", {
                weight: "semibold",
                color: "text-strong",
              }),
              ui.badge({ text: "Recommended", variant: "accent" }),
            ]),
            ui.text("Apply tuned defaults for all 4 roles right away:", {
              color: "text-weak",
              wrap: true,
            }),
            ui.col(
              { gap: 4, w: "full", pt: 4 },
              ROLE_ORDER.map((role) =>
                ui.row(
                  {
                    key: `colony-onboard-rec-${role}`,
                    align: "center",
                    justify: "between",
                    gap: 12,
                    w: "full",
                  },
                  [
                    ui.text(RECOMMENDED_ROLE_TARGETS[role].title, {
                      color: "text-weak",
                    }),
                    ui.text(recommended[role], {
                      mono: true,
                      color: "text-strong",
                      truncate: true,
                    }),
                  ],
                ),
              ),
            ),
          ],
        ),
        ui.frame(
          {
            key: "colony-onboard-mode-manual",
            direction: "col",
            w: "full",
            pad: 14,
            gap: 6,
            radius: 10,
            fill: "surface-1",
            border: "border-weak",
            borderWidth: 1,
            hover: saving ? undefined : "surface-hover",
            cursor: saving ? "not-allowed" : "pointer",
            opacity: saving ? 0.65 : 1,
            role: "button",
            label: "Pick Manually (4 Questions)",
            onPress: view.Handler(() => {
              if (saving) return;
              stepIndex = 0;
              redraw();
            }),
          },
          [
            ui.text("Pick Manually (4 Questions)", {
              weight: "semibold",
              color: "text-strong",
            }),
            ui.text(
              "Step through Coordinator, Worker, Verifier, and Monitor one by one with recommended defaults pinned at the top and A–Z model search.",
              { color: "text-weak", wrap: true },
            ),
          ],
        ),
      ]),
      typeof onToggleAutoAllowShell === "function"
        ? ui.frame(
            {
              key: "colony-onboard-shell-policy",
              direction: "row",
              w: "full",
              pad: 12,
              gap: 12,
              align: "center",
              justify: "between",
              radius: 10,
              fill: turboOn ? "accent-subtle" : "surface-1",
              border: turboOn ? "accent" : "border-weak",
              borderWidth: 1,
            },
            [
              ui.col({ gap: 2, grow: 1, shrink: true, minW: 0 }, [
                ui.row({ gap: 6, align: "center", wrap: true }, [
                  ui.icon("shield", {
                    size: 13,
                    color: turboOn ? "accent" : "icon-weak",
                  }),
                  ui.text("Auto-allow colony shell in this workspace (Turbo)", {
                    size: 12,
                    weight: "semibold",
                    color: "text-strong",
                  }),
                ]),
                ui.text(
                  "Default on; turn off per workspace if needed. Scoped to this trusted workspace; file locks and read-only verifier edit guards stay enforced.",
                  { size: 11, color: "text-weak", wrap: true },
                ),
              ]),
              ui.switch({
                key: "colony-onboard-shell-policy-switch",
                label: "Auto-allow colony shell in this workspace (Turbo)",
                checked: turboOn,
                disabled: saving,
                onChange: view.Handler((ev) => {
                  void onToggleAutoAllowShell(Boolean(ev && ev.checked));
                  redraw();
                }),
              }),
            ],
          )
        : null,
      ui.row({ align: "center", justify: "between", pt: 4, w: "full" }, [
        ui.spacer({}),
        ui.button({
          key: "colony-onboard-skip-intro",
          text: "Skip for now",
          variant: "ghost",
          disabled: saving,
          onPress: view.Handler(() => {
            modelPicker.close();
            onSkip();
          }),
        }),
      ]),
    ]);
  }

  /**
   * @param {View} view
   * @returns {UiNode}
   */
  function renderStep(view) {
    const idx = stepIndex >= 0 && stepIndex < ROLE_ORDER.length ? stepIndex : 0;
    const role = ROLE_ORDER[idx];
    const target = RECOMMENDED_ROLE_TARGETS[role];
    const recommended = getRecommended();
    const recSpec = recommended[role];
    const pickedSpec = selections[role];
    const isRecSelected = pickedSpec === recSpec;
    const options = buildSortedModelOptions(catalog, pickedSpec, recSpec);
    const isLast = idx >= ROLE_ORDER.length - 1;

    return ui.col({ gap: 14, w: "full" }, [
      ui.col({ gap: 6, w: "full" }, [
        ui.row({ align: "center", gap: 8 }, [
          ui.badge({
            text: `Question ${idx + 1} of ${ROLE_ORDER.length}`,
            variant: "subtle",
          }),
        ]),
        ui.text(`Choose ${target.title} Model`, {
          size: 16,
          weight: "semibold",
          color: "text-strong",
        }),
        ui.text(target.subtitle, { color: "text-weak", wrap: true }),
      ]),
      ui.col({ gap: 10, w: "full" }, [
        ui.frame(
          {
            key: `colony-onboard-rec-choice-${role}`,
            direction: "col",
            w: "full",
            pad: 14,
            gap: 6,
            radius: 10,
            fill: isRecSelected ? "accent-subtle" : "surface-1",
            border: isRecSelected ? "accent" : "border-weak",
            borderWidth: 1,
            hover: saving ? undefined : "surface-hover",
            cursor: saving ? "not-allowed" : "pointer",
            role: "button",
            label: `Use recommended ${recSpec}`,
            onPress: view.Handler(() => {
              if (saving) return;
              selections = { ...selections, [role]: recSpec };
              modelPicker.close();
              redraw();
            }),
          },
          [
            ui.row({ align: "center", justify: "between", gap: 8, w: "full" }, [
              ui.row({ align: "center", gap: 6, minW: 0, grow: 1 }, [
                ui.icon("colony", { size: 13, color: "accent" }),
                ui.text(recSpec, {
                  weight: "semibold",
                  color: "text-strong",
                  mono: true,
                  truncate: true,
                }),
              ]),
              ui.badge({ text: "Recommended", variant: "accent" }),
            ]),
            ui.text(recommendedCardCaption(catalog, target, recSpec), { color: "text-weak" }),
          ],
        ),
        ui.frame(
          {
            key: `colony-onboard-custom-choice-${role}`,
            direction: "col",
            w: "full",
            pad: 14,
            gap: 8,
            radius: 10,
            fill: !isRecSelected ? "accent-subtle" : "surface-1",
            border: !isRecSelected ? "accent" : "border-weak",
            borderWidth: 1,
          },
          [
            ui.col({ gap: 2, w: "full" }, [
              ui.text("Pick from catalog (A–Z search)", {
                weight: "semibold",
                color: "text-strong",
              }),
              ui.text("Type to filter by provider, model, or variant", {
                color: "text-weak",
              }),
            ]),
            modelPicker.renderTrigger({
              view,
              key: `colony-onboard-picker-${role}`,
              value: pickedSpec,
              options,
              disabled: saving,
              label: `${target.title} model`,
              onSelect: (spec) => {
                selections = { ...selections, [role]: spec };
                redraw();
              },
            }),
          ],
        ),
      ]),
      ui.row({ align: "center", justify: "between", gap: 8, pt: 4, w: "full" }, [
        ui.button({
          key: "colony-onboard-back",
          text: "Back",
          variant: "ghost",
          disabled: saving,
          onPress: view.Handler(() => {
            modelPicker.close();
            stepIndex = Math.max(-1, stepIndex - 1);
            redraw();
          }),
        }),
        ui.row({ align: "center", gap: 8 }, [
          ui.button({
            key: "colony-onboard-skip-step",
            text: "Skip for now",
            variant: "ghost",
            disabled: saving,
            onPress: view.Handler(() => {
              modelPicker.close();
              onSkip();
            }),
          }),
          isLast
            ? ui.button({
                key: "colony-onboard-save",
                text: saving ? "Saving..." : "Save & Finish",
                variant: "contrast",
                disabled: saving,
                loading: saving,
                onPress: view.Handler(() => {
                  modelPicker.close();
                  void applyAndFinish(selections);
                }),
              })
            : ui.button({
                key: "colony-onboard-next",
                text: `Next (${idx + 2}/${ROLE_ORDER.length})`,
                variant: "contrast",
                disabled: saving,
                onPress: view.Handler(() => {
                  modelPicker.close();
                  stepIndex = idx + 1;
                  redraw();
                }),
              }),
        ]),
      ]),
    ]);
  }

  ctx.AddDialog({
    id: "colony-onboarding",
    title: "Colony Model Setup",
    size: "large",
    onDismiss() {
      guard.dismiss();
      modelPicker.close();
    },
    render(view) {
      return ui.col({ h: "full", w: "full", fill: "bg-base", gap: 0 }, [
        ui.dialogHeader({
          title: "Colony Model Setup",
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
                    ui.text("Loading available models...", {
                      color: "text-weak",
                    }),
                  ],
                )
              : stepIndex === -1
                ? renderIntro(view)
                : renderStep(view),
          ],
        ),
      ]);
    },
  });

  return {
    open() {
      guard.reset();
      loading = true;
      saving = false;
      errorMsg = null;
      catalog = [];
      roleModelsFallback = undefined;
      stepIndex = -1;
      selections = createDefaultSelections();
      modelPicker.close();
      Dialog.Open("colony-onboarding");
      redraw();
      void loadInitialConfig();
    },
  };
}

module.exports = { registerOnboardingDialog };
