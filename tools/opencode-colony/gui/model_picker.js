// @ts-check
"use strict";

const ui = require("@opencode/ui");

/**
 * @typedef {{ spec: string, label: string, isRecommended?: boolean }} ModelOption
 */

/**
 * @typedef {{
 *   value: string,
 *   options: ModelOption[],
 *   onSelect: (spec: string) => void,
 *   title: string,
 * }} ActivePicker
 */

/**
 * @typedef {{
 *   ctx: WindowContext,
 *   Popover: PopoverService,
 *   changed: { Fire(): void },
 * }} ModelPickerDeps
 */

/**
 * @typedef {{
 *   key: string,
 *   value?: string,
 *   options?: ModelOption[],
 *   disabled?: boolean,
 *   label?: string,
 *   onSelect: (spec: string) => void,
 * }} RenderTriggerArgs
 */

const POPOVER_ID = "model-picker";

/**
 * Registers the searchable model picker popover and returns helpers to render
 * trigger buttons, open/toggle the picker, or close it.
 *
 * @param {ModelPickerDeps} deps
 */
function registerModelPicker(deps) {
  const { ctx, Popover, changed } = deps;
  const searchEditor = ctx.CreateEditor("");
  searchEditor.Changed.Connect(() => changed.Fire());

  /** @type {ActivePicker | null} */
  let active = null;

  ctx.AddPopover({
    id: POPOVER_ID,
    title: "Select Model",
    width: 440,
    render(view) {
      if (!active) {
        return null;
      }
      const current = active;
      const query = searchEditor.Text().trim().toLowerCase();
      const filtered = query
        ? current.options.filter(
            (opt) =>
              opt.label.toLowerCase().includes(query) ||
              opt.spec.toLowerCase().includes(query)
          )
        : current.options;

      return ui.col({ w: "full", gap: 8, pad: 8 }, [
        ui.field({
          key: "colony-model-search",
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
              { w: "full", maxH: 260, scrollY: true },
              filtered.map((opt, idx) =>
                ui.option(
                  {
                    key: "opt-" + idx,
                    direction: "row",
                    align: "center",
                    justify: "between",
                    gap: 8,
                    px: 8,
                    py: 6,
                    radius: 4,
                    hover: "surface-hover",
                    selected: opt.spec === current.value,
                    onPress: view.Handler(() => {
                      const cb = active && active.onSelect;
                      Popover.Close();
                      if (cb) cb(opt.spec);
                      changed.Fire();
                    }),
                  },
                  [
                    ui.text(opt.label, {
                      size: 12,
                      truncate: true,
                      grow: 1,
                      color:
                        opt.spec === current.value
                          ? "text-strong"
                          : "text-base",
                    }),
                    opt.isRecommended
                      ? ui.badge({ text: "Recommended", variant: "accent" })
                      : null,
                  ]
                )
              )
            ),
      ]);
    },
  });

  /**
   * Opens or toggles the model picker popover anchored to `anchorKey`.
   *
   * @param {string} anchorKey
   * @param {ActivePicker} opts
   */
  function openPicker(anchorKey, opts) {
    active = opts;
    searchEditor.SetText("");
    Popover.Toggle({
      id: POPOVER_ID,
      anchorKey,
      side: "bottom",
      align: "start",
      gap: 4,
    });
    changed.Fire();
  }

  /**
   * Renders a trigger button that opens the model picker popover.
   *
   * @param {RenderTriggerArgs} args
   */
  function renderTrigger({ key, value, options, disabled, label, onSelect }) {
    return ui.button({
      key,
      text: value || "Select model...",
      icon: "select-chevron",
      variant: "outline",
      size: "small",
      disabled: Boolean(disabled),
      label: label || "Select model",
      w: "full",
      onPress: () =>
        openPicker(key, {
          value: value || "",
          options: options || [],
          onSelect,
          title: label || "Select model",
        }),
    });
  }

  function close() {
    active = null;
    Popover.Close();
  }

  return { renderTrigger, openPicker, close };
}

module.exports = { registerModelPicker };
