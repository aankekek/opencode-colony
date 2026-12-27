// @ts-check
"use strict";

const ui = require("@opencode/ui");

/**
 * @typedef {{ spec: string, label: string, isRecommended?: boolean }} ModelOption
 */

/**
 * @typedef {{
 *   spec: string,
 *   variant: string,
 *   label: string,
 *   isRecommended: boolean,
 * }} ModelVariantOption
 */

/**
 * @typedef {{
 *   baseSpec: string,
 *   displayName: string | null,
 *   providerId: string,
 *   modelId: string,
 *   isFree: boolean,
 *   isRecommended: boolean,
 *   recommendedSpec: string | null,
 *   hasBaseOption: boolean,
 *   variants: ModelVariantOption[],
 * }} ModelOptionGroup
 */

/**
 * @typedef {{
 *   ctx: WindowContext,
 *   Popover?: PopoverService,
 *   changed: { Fire(): void },
 * }} ModelPickerDeps
 */

/**
 * @typedef {{
 *   view?: View,
 *   key: string,
 *   value?: string,
 *   disabled?: boolean,
 *   label?: string,
 *   fullWidth?: boolean,
 * }} RenderTriggerButtonArgs
 */

/**
 * @typedef {{
 *   view?: View,
 *   key: string,
 *   value?: string,
 *   options?: ModelOption[],
 *   onSelect: (spec: string) => void,
 * }} RenderDropdownPanelArgs
 */

/**
 * @typedef {{
 *   view?: View,
 *   key: string,
 *   value?: string,
 *   options?: ModelOption[],
 *   disabled?: boolean,
 *   label?: string,
 *   onSelect: (spec: string) => void,
 * }} RenderTriggerArgs
 */

/** @type {readonly string[]} */
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** @type {Record<string, string>} */
const EFFORT_LABELS = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

const FREE_MODEL_PATTERN = /(?:^|[-_.\s/:(])free(?:$|[-_.\s/:)])/i;

/**
 * Canonical thinking-effort sort rank.
 *
 * @param {string} variant
 * @returns {number}
 */
function effortRank(variant) {
  const idx = EFFORT_ORDER.indexOf(variant.toLowerCase());
  return idx >= 0 ? idx : EFFORT_ORDER.length;
}

/**
 * Formats a thinking-effort variant name for button labels.
 *
 * @param {string} variant
 * @returns {string}
 */
function formatEffortLabel(variant) {
  const lower = variant.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(EFFORT_LABELS, lower)) {
    return EFFORT_LABELS[lower];
  }
  return variant.length > 0
    ? variant.charAt(0).toUpperCase() + variant.slice(1)
    : variant;
}

/**
 * Extracts an optional friendly display name from a base label like
 * `"provider/id (Friendly Name)"`.
 *
 * @param {string} baseSpec
 * @param {string | undefined} label
 * @returns {string | null}
 */
function extractDisplayName(baseSpec, label) {
  if (typeof label !== "string") return null;
  const trimmed = label.trim();
  const prefix = baseSpec + " (";
  if (trimmed.startsWith(prefix) && trimmed.endsWith(")")) {
    const inner = trimmed.slice(prefix.length, -1).trim();
    return inner.length > 0 ? inner : null;
  }
  return null;
}

/**
 * Detects whether a model group represents a free-tier model.
 *
 * @param {string} baseSpec
 * @param {string} modelId
 * @param {string | null} displayName
 * @returns {boolean}
 */
function detectFreeModel(baseSpec, modelId, displayName) {
  return (
    FREE_MODEL_PATTERN.test(modelId) ||
    FREE_MODEL_PATTERN.test(baseSpec) ||
    (displayName ? FREE_MODEL_PATTERN.test(displayName) : false)
  );
}

/**
 * Groups flat `ModelOption[]` entries by base `providerID/modelID` (`spec.split("#")[0]`),
 * sorting variants in canonical thinking-effort order and pinning recommended groups first.
 *
 * @param {ModelOption[] | null | undefined} options
 * @returns {ModelOptionGroup[]}
 */
function groupModelOptions(options) {
  if (!Array.isArray(options) || options.length === 0) {
    return [];
  }

  /** @type {Map<string, ModelOptionGroup>} */
  const byBase = new Map();

  for (const opt of options) {
    if (!opt || typeof opt.spec !== "string") continue;
    const rawSpec = opt.spec.trim();
    if (!rawSpec) continue;

    const hashIdx = rawSpec.indexOf("#");
    const baseSpec = hashIdx >= 0 ? rawSpec.slice(0, hashIdx).trim() : rawSpec;
    const variant = hashIdx >= 0 ? rawSpec.slice(hashIdx + 1).trim() : "";
    if (!baseSpec) continue;

    let group = byBase.get(baseSpec);
    if (!group) {
      const slashIdx = baseSpec.indexOf("/");
      const providerId = slashIdx >= 0 ? baseSpec.slice(0, slashIdx) : "";
      const modelId = slashIdx >= 0 ? baseSpec.slice(slashIdx + 1) : baseSpec;
      group = {
        baseSpec,
        displayName: null,
        providerId,
        modelId,
        isFree: false,
        isRecommended: false,
        recommendedSpec: null,
        hasBaseOption: false,
        variants: [],
      };
      byBase.set(baseSpec, group);
    }

    const isRec = Boolean(opt.isRecommended);
    if (isRec) {
      group.isRecommended = true;
      if (!group.recommendedSpec) {
        group.recommendedSpec = rawSpec;
      }
    }

    if (!variant) {
      group.hasBaseOption = true;
      const friendly = extractDisplayName(baseSpec, opt.label);
      if (friendly) {
        group.displayName = friendly;
      }
    } else {
      const existing = group.variants.find(
        (v) => v.spec === rawSpec || v.variant === variant
      );
      if (existing) {
        if (isRec) existing.isRecommended = true;
      } else {
        group.variants.push({
          spec: rawSpec,
          variant,
          label: formatEffortLabel(variant),
          isRecommended: isRec,
        });
      }
    }
  }

  const groups = Array.from(byBase.values());
  for (const group of groups) {
    group.isFree = detectFreeModel(
      group.baseSpec,
      group.modelId,
      group.displayName
    );
    group.variants.sort((a, b) => {
      const rankDiff = effortRank(a.variant) - effortRank(b.variant);
      if (rankDiff !== 0) return rankDiff;
      return a.variant.localeCompare(b.variant, undefined, {
        sensitivity: "base",
        numeric: true,
      });
    });
  }

  groups.sort((a, b) => {
    if (a.isRecommended !== b.isRecommended) {
      return a.isRecommended ? -1 : 1;
    }
    return a.baseSpec.localeCompare(b.baseSpec, undefined, {
      sensitivity: "base",
      numeric: true,
    });
  });

  return groups;
}

/**
 * Registers an inline searchable two-level (Model → Thinking effort) model picker
 * rendered directly inside dialogs (avoiding floating window-level popovers that
 * can be occluded by modal layers).
 *
 * @param {ModelPickerDeps} deps
 */
function registerModelPicker(deps) {
  const { ctx, changed } = deps;
  const searchEditor = ctx.CreateEditor("");
  searchEditor.Changed.Connect(() => changed.Fire());

  /** @type {string | null} */
  let openKey = null;

  /** @type {Map<string, string | null>} */
  const expandedByKey = new Map();

  /**
   * @returns {string}
   */
  function getSearchText() {
    return typeof searchEditor.Text === "function" ? searchEditor.Text() : "";
  }

  /**
   * @returns {void}
   */
  function clearSearchText() {
    if (typeof searchEditor.SetText === "function") {
      searchEditor.SetText("");
    }
  }

  /**
   * @param {View | undefined} view
   * @param {() => void} fn
   * @returns {UiHandler | (() => void)}
   */
  function wrapHandler(view, fn) {
    return view && typeof view.Handler === "function" ? view.Handler(fn) : fn;
  }

  /**
   * @param {string} key
   * @returns {boolean}
   */
  function isOpen(key) {
    return openKey === key;
  }

  /**
   * Renders only the toggle trigger button for the inline model picker.
   *
   * @param {RenderTriggerButtonArgs} args
   * @returns {UiNode}
   */
  function renderTriggerButton({
    view,
    key,
    value,
    disabled,
    label,
    fullWidth,
  }) {
    const expanded = !disabled && openKey === key;
    return ui.button({
      key,
      text: value || "Select model...",
      icon: expanded ? "chevron-down" : "select-chevron",
      variant: "outline",
      size: "small",
      disabled: Boolean(disabled),
      label: label || "Select model",
      ...(fullWidth === false ? {} : { w: "full" }),
      onPress: wrapHandler(view, () => {
        if (disabled) return;
        if (openKey === key) {
          openKey = null;
          expandedByKey.delete(key);
        } else {
          if (openKey) {
            expandedByKey.delete(openKey);
          }
          openKey = key;
          expandedByKey.delete(key);
          clearSearchText();
        }
        changed.Fire();
      }),
    });
  }

  /**
   * Renders the inline searchable two-level dropdown panel for the given picker key.
   *
   * @param {RenderDropdownPanelArgs} args
   * @returns {UiNode}
   */
  function renderDropdownPanel({ view, key, value, options, onSelect }) {
    const query = getSearchText().trim().toLowerCase();
    const groups = groupModelOptions(options || []);

    const currentValue = typeof value === "string" ? value.trim() : "";
    const valueHashIdx = currentValue.indexOf("#");
    const selectedBase =
      valueHashIdx >= 0 ? currentValue.slice(0, valueHashIdx) : currentValue;
    const selectedVariant =
      valueHashIdx >= 0 ? currentValue.slice(valueHashIdx + 1) : "";

    if (!expandedByKey.has(key)) {
      const selectedGroup = groups.find(
        (g) => g.baseSpec === selectedBase && g.variants.length > 0
      );
      expandedByKey.set(key, selectedGroup ? selectedGroup.baseSpec : null);
    }
    const expandedBase = expandedByKey.get(key) ?? null;

    /**
     * @param {string} spec
     */
    function selectSpec(spec) {
      openKey = null;
      expandedByKey.delete(key);
      clearSearchText();
      onSelect(spec);
      changed.Fire();
    }

    /** @type {Array<{ group: ModelOptionGroup, autoExpand: boolean }>} */
    const filtered = [];
    for (const group of groups) {
      if (!query) {
        filtered.push({ group, autoExpand: false });
        continue;
      }
      const matchesBase =
        group.baseSpec.toLowerCase().includes(query) ||
        (group.displayName
          ? group.displayName.toLowerCase().includes(query)
          : false) ||
        group.providerId.toLowerCase().includes(query) ||
        group.modelId.toLowerCase().includes(query);
      const matchesVariantName = group.variants.some(
        (v) =>
          v.variant.toLowerCase().includes(query) ||
          v.label.toLowerCase().includes(query)
      );
      const matchesFullSpecVariant =
        query.includes("#") &&
        group.variants.some((v) => v.spec.toLowerCase().includes(query));

      if (matchesBase || matchesVariantName || matchesFullSpecVariant) {
        filtered.push({
          group,
          autoExpand:
            group.variants.length > 0 &&
            (matchesVariantName || matchesFullSpecVariant),
        });
      }
    }

    /** @type {UiNode[]} */
    const optionChildren = [];
    /** @type {UiNode[]} */
    const effortChildren = [];
    for (let idx = 0; idx < filtered.length; idx++) {
      const { group, autoExpand } = filtered[idx];
      const isSelectedGroup =
        Boolean(selectedBase) && group.baseSpec === selectedBase;
      const hasVariants = group.variants.length > 0;
      const isExpanded =
        hasVariants && (expandedBase === group.baseSpec || autoExpand);

      const titleNode = group.displayName
        ? ui.col({ gap: 1, grow: 1, shrink: true, minW: 0 }, [
            ui.text(group.displayName, {
              size: 12,
              weight: isSelectedGroup ? "semibold" : "medium",
              truncate: true,
              color: isSelectedGroup ? "text-strong" : "text-base",
            }),
            ui.text(group.baseSpec, {
              size: 10,
              truncate: true,
              color: "text-weak",
            }),
          ])
        : ui.text(group.baseSpec, {
            size: 12,
            weight: isSelectedGroup ? "semibold" : "regular",
            truncate: true,
            grow: 1,
            color: isSelectedGroup ? "text-strong" : "text-base",
          });

      /** @type {UiNode[]} */
      const rightItems = [];
      if (group.isRecommended) {
        rightItems.push(ui.badge({ text: "Recommended", variant: "accent" }));
      }
      if (group.isFree) {
        rightItems.push(ui.badge({ text: "Free", variant: "subtle" }));
      }
      if (hasVariants) {
        const effortSummary = isSelectedGroup
          ? selectedVariant
            ? formatEffortLabel(selectedVariant)
            : group.hasBaseOption
              ? "Default"
              : `${group.variants.length} ${group.variants.length === 1 ? "effort" : "efforts"}`
          : `${group.variants.length} ${group.variants.length === 1 ? "effort" : "efforts"}`;
        rightItems.push(
          ui.text(effortSummary, {
            size: 11,
            color: isSelectedGroup ? "text-base" : "text-weak",
          })
        );
        rightItems.push(
          ui.icon(isExpanded ? "chevron-down" : "chevron-right", {
            size: 12,
            color: "icon-weak",
          })
        );
      }

      optionChildren.push(
        ui.option(
          {
            key: key + "-opt-" + idx,
            direction: "row",
            align: "center",
            justify: "between",
            gap: 8,
            px: 8,
            py: 6,
            radius: 4,
            ...(isSelectedGroup ? { fill: "surface-selected" } : {}),
            hover: "surface-hover",
            selected: isSelectedGroup,
            onPress: wrapHandler(view, () => {
              if (!hasVariants) {
                selectSpec(group.baseSpec);
                return;
              }
              const curr = expandedByKey.get(key) ?? null;
              expandedByKey.set(
                key,
                curr === group.baseSpec ? null : group.baseSpec
              );
              changed.Fire();
            }),
          },
          [
            ui.row(
              { gap: 6, align: "center", grow: 1, shrink: true, minW: 0 },
              [
                isSelectedGroup
                  ? ui.icon("check", { size: 12, color: "accent" })
                  : ui.row({ w: 12, h: 12, shrink: false }),
                titleNode,
              ]
            ),
            rightItems.length > 0
              ? ui.row({ gap: 6, align: "center", shrink: false }, rightItems)
              : null,
          ]
        )
      );

      if (isExpanded) {
        /** @type {UiNode[]} */
        const effortButtons = [];
        for (const variantOpt of group.variants) {
          const isEffortSelected = currentValue === variantOpt.spec;
          /** @type {"primary" | "outline" | "ghost"} */
          const effortVariant = isEffortSelected
            ? "primary"
            : variantOpt.isRecommended
              ? "outline"
              : "ghost";
          effortButtons.push(
            ui.button({
              key: `${key}-effort-${idx}-${variantOpt.variant}`,
              text: variantOpt.label,
              ...(isEffortSelected ? { icon: "check" } : {}),
              variant: effortVariant,
              size: "small",
              label: `${group.displayName || group.baseSpec} (${variantOpt.spec})`,
              onPress: wrapHandler(view, () => {
                selectSpec(variantOpt.spec);
              }),
            })
          );
        }

        if (group.hasBaseOption) {
          const isDefaultSelected = currentValue === group.baseSpec;
          const isDefaultRec =
            group.isRecommended && group.recommendedSpec === group.baseSpec;
          /** @type {"primary" | "outline" | "ghost"} */
          const defaultVariant = isDefaultSelected
            ? "primary"
            : isDefaultRec
              ? "outline"
              : "ghost";
          effortButtons.push(
            ui.button({
              key: `${key}-effort-${idx}-default`,
              text: "Default",
              ...(isDefaultSelected ? { icon: "check" } : {}),
              variant: defaultVariant,
              size: "small",
              label: `${group.displayName || group.baseSpec} default (${group.baseSpec})`,
              onPress: wrapHandler(view, () => {
                selectSpec(group.baseSpec);
              }),
            })
          );
        }

        effortChildren.push(
          ui.col(
            {
              key: key + "-effort-" + idx,
              ml: 18,
              fill: "surface-1",
              border: "border-weak",
              radius: 6,
              pad: 6,
              gap: 4,
            },
            [
              ui.row({ gap: 6, align: "center" }, [
                ui.text("Thinking effort", {
                  size: 11,
                  color: "text-weak",
                }),
                ui.text(group.displayName || group.baseSpec, {
                  size: 10,
                  color: "text-weak",
                  truncate: true,
                  grow: 1,
                }),
              ]),
              ui.row({ gap: 4, wrap: true }, effortButtons),
            ]
          )
        );
      }
    }

    const listbox = ui.listbox(
      effortChildren.length > 0
        ? {
            key: key + "-list",
            grow: 1,
            shrink: true,
            minW: 0,
            maxH: 240,
            scrollY: true,
            gap: 4,
          }
        : {
            key: key + "-list",
            w: "full",
            maxH: 240,
            scrollY: true,
            gap: 4,
          },
      optionChildren
    );
    const optionsBody =
      filtered.length === 0
        ? ui.text("No matching models", {
            size: 12,
            color: "text-weak",
            pad: 8,
          })
        : effortChildren.length > 0
          ? ui.row(
              {
                key: key + "-options",
                w: "full",
                gap: 8,
                align: "start",
              },
              [
                listbox,
                ui.col(
                  {
                    key: key + "-efforts",
                    w: 230,
                    shrink: false,
                    gap: 6,
                  },
                  effortChildren
                ),
              ]
            )
          : listbox;

    return ui.col(
      {
        key: key + "-panel",
        w: "full",
        pad: 8,
        gap: 6,
        fill: "surface-2",
        border: "border-base",
        radius: 6,
      },
      [
        ui.field({
          key: key + "-search",
          editor: searchEditor,
          placeholder: "Search models or effort...",
          icon: "magnifying-glass",
          clearable: query.length > 0,
          w: "full",
        }),
        optionsBody,
      ]
    );
  }

  /**
   * Renders a full-width trigger button with its inline expandable picker panel below.
   *
   * @param {RenderTriggerArgs} args
   * @returns {UiNode}
   */
  function renderTrigger({
    view,
    key,
    value,
    options,
    disabled,
    label,
    onSelect,
  }) {
    const expanded = !disabled && openKey === key;
    const triggerBtn = renderTriggerButton({
      view,
      key,
      value,
      disabled,
      label,
      fullWidth: true,
    });
    const children = [triggerBtn];
    if (expanded) {
      children.push(
        renderDropdownPanel({
          view,
          key,
          value,
          options,
          onSelect,
        })
      );
    }
    return ui.col({ key: key + "-container", w: "full", gap: 6 }, children);
  }

  function close() {
    openKey = null;
    expandedByKey.clear();
    clearSearchText();
    changed.Fire();
  }

  return {
    renderTrigger,
    renderTriggerButton,
    renderDropdownPanel,
    isOpen,
    close,
  };
}

module.exports = { registerModelPicker, groupModelOptions };
