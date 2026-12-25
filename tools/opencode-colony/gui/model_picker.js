// @ts-check
"use strict";

const ui = require("@opencode/ui");

/**
 * @typedef {{ spec: string, label: string, isRecommended?: boolean }} ModelOption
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

/**
 * Registers an inline searchable model picker rendered directly inside dialogs
 * (avoiding floating window-level popovers that can be occluded by modal layers).
 *
 * @param {ModelPickerDeps} deps
 */
function registerModelPicker(deps) {
  const { ctx, changed } = deps;
  const searchEditor = ctx.CreateEditor("");
  searchEditor.Changed.Connect(() => changed.Fire());

  /** @type {string | null} */
  let openKey = null;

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
        } else {
          openKey = key;
          clearSearchText();
        }
        changed.Fire();
      }),
    });
  }

  /**
   * Renders the inline searchable dropdown panel for the given picker key.
   *
   * @param {RenderDropdownPanelArgs} args
   * @returns {UiNode}
   */
  function renderDropdownPanel({ view, key, value, options, onSelect }) {
    const query = getSearchText().trim().toLowerCase();
    const list = options || [];
    const filtered = query
      ? list.filter(
          (opt) =>
            opt.label.toLowerCase().includes(query) ||
            opt.spec.toLowerCase().includes(query)
        )
      : list;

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
          placeholder: "Search models...",
          icon: "magnifying-glass",
          clearable: query.length > 0,
          w: "full",
        }),
        filtered.length === 0
          ? ui.text("No matching models", {
              size: 12,
              color: "text-weak",
              pad: 8,
            })
          : ui.listbox(
              {
                key: key + "-list",
                w: "full",
                maxH: 220,
                scrollY: true,
              },
              filtered.map((opt, idx) =>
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
                    hover: "surface-hover",
                    selected: opt.spec === value,
                    onPress: wrapHandler(view, () => {
                      openKey = null;
                      clearSearchText();
                      onSelect(opt.spec);
                      changed.Fire();
                    }),
                  },
                  [
                    ui.text(opt.label, {
                      size: 12,
                      truncate: true,
                      grow: 1,
                      color:
                        opt.spec === value ? "text-strong" : "text-base",
                    }),
                    opt.isRecommended
                      ? ui.badge({ text: "Recommended", variant: "accent" })
                      : null,
                  ]
                )
              )
            ),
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

module.exports = { registerModelPicker };
