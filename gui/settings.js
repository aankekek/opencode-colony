// @ts-check
"use strict";

const ui = require("@opencode/ui");
const { COLONY_SETTINGS_PAGE_ID, SETTINGS_ENTRIES } = require("./state.js");

/**
 * @typedef {import("./state.js").ColonySettings} ColonySettings
 */

/**
 * @typedef {object} ColonyRpcStatus
 * @property {"connected" | "unavailable" | "error"} state
 * @property {string | undefined} [message]
 */

/**
 * @typedef {object} ColonySettingsState
 * @property {ColonySettings} settings
 * @property {ColonyRpcStatus} rpcStatus
 * @property {number} colonyCount
 * @property {boolean | undefined} [autoSpawnVerifier]
 * @property {boolean | undefined} [autoSpawnMonitor]
 * @property {boolean | undefined} [autoAllowShell]
 */

/**
 * @typedef {object} RegisterColonySettingsDeps
 * @property {any} ctx
 * @property {any} [changed]
 * @property {() => ColonySettingsState} getState
 * @property {(key: keyof ColonySettings, value: boolean) => void} updateSetting
 * @property {(enabled: boolean) => void} [onToggleAutoSpawnVerifier]
 * @property {(enabled: boolean) => void} [onToggleAutoSpawnMonitor]
 * @property {(enabled: boolean) => void} [onToggleAutoAllowShell]
 * @property {() => void} onRefresh
 * @property {() => void} [onOpenSetupWizard]
 * @property {() => void} onOpenPanel
 * @property {() => void} [onOpenUninstall]
 */

/**
 * Build the human-readable description for the Colony Runtime status row.
 *
 * @param {ColonyRpcStatus | undefined} rpcStatus
 * @param {number} colonyCount
 * @returns {string}
 */
function formatStatusDescription(rpcStatus, colonyCount) {
  if (rpcStatus && rpcStatus.state === "connected") {
    const count = typeof colonyCount === "number" ? colonyCount : 0;
    return `Connected to local.opencode-colony (${count} ${count === 1 ? "colony" : "colonies"} recorded).`;
  }
  if (rpcStatus && rpcStatus.state === "unavailable") {
    return "Server plugin (local.opencode-colony) is not loaded for this workspace.";
  }
  return rpcStatus && rpcStatus.message
    ? `RPC error: ${rpcStatus.message}`
    : "Unable to reach local.opencode-colony.";
}

/**
 * Register the Colony Board settings page in OpenCode Settings.
 *
 * @param {RegisterColonySettingsDeps} deps
 * @returns {{ settingsContrib: any }}
 */
function registerColonySettings(deps) {
  const {
    ctx,
    changed,
    getState,
    updateSetting,
    onToggleAutoSpawnVerifier,
    onToggleAutoSpawnMonitor,
    onToggleAutoAllowShell,
    onRefresh,
    onOpenSetupWizard,
    onOpenPanel,
    onOpenUninstall,
  } = deps;

  /**
   * Build a settings row containing a boolean switch bound to `ColonySettings`.
   *
   * @param {any} view
   * @param {string} id
   * @param {string} title
   * @param {string} description
   * @param {keyof ColonySettings} key
   * @param {boolean} checked
   */
  function settingSwitchRow(view, id, title, description, key, checked) {
    return ui.settingsRow(
      { key: id, id, title, description },
      ui.switch({
        key: `${id}.switch`,
        label: title,
        checked: Boolean(checked),
        onChange: view.Handler((/** @type {any} */ ev) => {
          updateSetting(key, Boolean(ev && ev.checked));
        }),
      }),
    );
  }

  const settingsContrib = ctx.AddSettingsPage({
    id: COLONY_SETTINGS_PAGE_ID,
    title: "Colony Board",
    icon: "colony",
    entries: [...SETTINGS_ENTRIES],
    render(/** @type {any} */ view) {
      void changed;
      const state = getState();
      const settings = state.settings;
      const statusDescription = formatStatusDescription(state.rpcStatus, state.colonyCount);

      const actionButtons = [
        ui.button({
          key: "colony-board.status.refresh",
          text: "Refresh",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => {
            onRefresh();
          }),
        }),
      ];

      if (typeof onOpenSetupWizard === "function") {
        actionButtons.push(
          ui.button({
            key: "colony-board.status.setup-role-models",
            text: "Setup Role Models",
            size: "small",
            variant: "ghost",
            onPress: view.Handler(() => {
              onOpenSetupWizard();
            }),
          }),
        );
      }

      actionButtons.push(
        ui.button({
          key: "colony-board.status.open-panel",
          text: "Open Colony Board",
          size: "small",
          variant: "neutral",
          onPress: view.Handler(() => {
            onOpenPanel();
          }),
        }),
      );

      const sections = [
        ui.settingsList({ key: "colony-settings-surfaces", title: "Surfaces" }, [
          settingSwitchRow(
            view,
            "colony-board.sidebarShow",
            "Show Colony side tab",
            "Display the Colony Board panel in the session side pane",
            "sidebarShow",
            settings.sidebarShow,
          ),
          settingSwitchRow(
            view,
            "colony-board.preferSplitPane",
            "Open Colony Board in split pane",
            "Open Colony Board alongside the session in a split pane when supported",
            "preferSplitPane",
            settings.preferSplitPane,
          ),
          settingSwitchRow(
            view,
            "colony-board.pillbarShow",
            "Show titlebar status pill",
            "Show live active, waiting, and post counts in the window titlebar",
            "pillbarShow",
            settings.pillbarShow,
          ),
          settingSwitchRow(
            view,
            "colony-board.showWhenIdle",
            "Show titlebar pill when idle",
            "Keep a subtle Colony: Idle pill in the titlebar when no colony is active",
            "showWhenIdle",
            settings.showWhenIdle,
          ),
          settingSwitchRow(
            view,
            "colony-board.composerPill",
            "Show composer pill",
            "Show a Buzzing or Dozing pill with activity, verification and alert icons above the composer",
            "composerPill",
            settings.composerPill,
          ),
          settingSwitchRow(
            view,
            "colony-board.bottomStrip",
            "Show bottom summary strip",
            "Display a compact one-line colony summary bar at the bottom of the window",
            "bottomStrip",
            settings.bottomStrip,
          ),
          settingSwitchRow(
            view,
            "colony-board.withSidePanel",
            "Keep bottom strip when side panel is open",
            "Show the bottom summary strip even while the Colony side panel is visible",
            "withSidePanel",
            settings.withSidePanel,
          ),
        ]),

        ui.settingsList({ key: "colony-settings-notifications", title: "Notifications" }, [
          settingSwitchRow(
            view,
            "colony-board.toastEnabled",
            "Event toasts",
            "Show toast alerts for quota pauses, @verifier PASS/FAIL, @monitor stall nudges, and colony completion",
            "toastEnabled",
            settings.toastEnabled,
          ),
        ]),

        ui.settingsList({ key: "colony-settings-verification", title: "Verification" }, [
          ui.settingsRow(
            {
              key: "colony-board.autoSpawnVerifier",
              id: "colony-board.autoSpawnVerifier",
              title: "Auto-spawn verifier",
              description:
                "Automatically spawn or wake @verifier when all worker tracks finish before allowing colony completion",
            },
            ui.switch({
              key: "colony-board.autoSpawnVerifier.switch",
              label: "Auto-spawn verifier",
              checked: state.autoSpawnVerifier ?? true,
              onChange: view.Handler((/** @type {any} */ ev) => {
                if (typeof onToggleAutoSpawnVerifier === "function") {
                  onToggleAutoSpawnVerifier(Boolean(ev && ev.checked));
                }
              }),
            }),
          ),
          ui.settingsRow(
            {
              key: "colony-board.autoSpawnMonitor",
              id: "colony-board.autoSpawnMonitor",
              title: "Auto-spawn monitor",
              description:
                "Automatically spawn @monitor to detect stalls and nudge blocked colony threads",
            },
            ui.switch({
              key: "colony-board.autoSpawnMonitor.switch",
              label: "Auto-spawn monitor",
              checked: state.autoSpawnMonitor ?? false,
              onChange: view.Handler((/** @type {any} */ ev) => {
                if (typeof onToggleAutoSpawnMonitor === "function") {
                  onToggleAutoSpawnMonitor(Boolean(ev && ev.checked));
                }
              }),
            }),
          ),
        ]),

        ui.settingsList({ key: "colony-settings-permissions", title: "Permissions" }, [
          ui.settingsRow(
            {
              key: "colony-board.autoAllowShell",
              id: "colony-board.autoAllowShell",
              title: "Auto-allow colony shell (Turbo)",
              description:
                "Automatically approve shell commands from colony workers in this trusted workspace (default on; turn off per workspace). File locks and external-directory isolation remain enforced.",
            },
            ui.switch({
              key: "colony-board.autoAllowShell.switch",
              label: "Auto-allow colony shell (Turbo)",
              checked: state.autoAllowShell ?? true,
              onChange: view.Handler((/** @type {any} */ ev) => {
                if (typeof onToggleAutoAllowShell === "function") {
                  onToggleAutoAllowShell(Boolean(ev && ev.checked));
                }
              }),
            }),
          ),
        ]),

        ui.settingsList(
          { key: "colony-settings-status", title: "Plugin Status & Actions" },
          [
            ui.settingsRow(
              {
                key: "colony-board.status",
                id: "colony-board.status",
                title: "Colony Runtime",
                description: statusDescription,
              },
              ui.row({ key: "colony-board.status.actions", gap: 8, align: "center" }, actionButtons),
            ),
          ],
        ),
      ];

      if (typeof onOpenUninstall === "function") {
        sections.push(
          ui.settingsList({ key: "colony-settings-uninstall", title: "Uninstall" }, [
            ui.settingsRow(
              {
                key: "colony-board.uninstall",
                id: "colony-board.uninstall",
                title: "Uninstall Colony Plugin",
                description:
                  "Review the full removal checklist and completely remove Colony Runtime config, runtime data, worktrees, build artifacts, and temp files",
              },
              ui.button({
                key: "colony-board.uninstall.button",
                text: "Uninstall...",
                size: "small",
                variant: "ghost",
                onPress: view.Handler(() => {
                  onOpenUninstall();
                }),
              }),
            ),
          ]),
        );
      }

      return ui.col({ key: "colony-settings-page", w: "full", gap: 16 }, sections);
    },
  });

  return { settingsContrib };
}

module.exports = { registerColonySettings };
