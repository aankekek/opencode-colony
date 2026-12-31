// @ts-check
"use strict";

const ui = require("@opencode/ui");
const { createDismissGuard, shortModelLabel } = require("./state.js");
const { buildSortedModelOptions, resolveRecommendedRoleModels } = require("./recommended_models.js");

/**
 * @typedef {import("./recommended_models.js").ColonyControlRole} ColonyControlRole
 * @typedef {import("./recommended_models.js").ColonyModelCatalogItem} ColonyModelCatalogItem
 * @typedef {import("./recommended_models.js").ModelOption} ModelOption
 * @typedef {import("./state.js").ColonySnapshot} ColonySnapshot
 * @typedef {import("./state.js").ColonyCounts} ColonyCounts
 */

/**
 * @typedef {object} ColonyRoleConfig
 * @property {Partial<Record<ColonyControlRole, string>>} roleModels
 * @property {Partial<Record<ColonyControlRole, string>> | undefined} [configuredRoleModels]
 * @property {Partial<Record<ColonyControlRole, string>> | undefined} [recommendedRoleModels]
 * @property {ColonyModelCatalogItem[]} models
 */

/**
 * @typedef {object} SetRoleModelResult
 * @property {boolean} ok
 * @property {string | undefined} [model]
 * @property {string[] | undefined} [rerunMembers]
 * @property {string | undefined} [error]
 */

/**
 * @typedef {object} ControlDialogState
 * @property {ColonySnapshot | null} snapshot
 * @property {ColonyCounts} counts
 * @property {boolean} isBuzzing
 * @property {boolean | undefined} [autoAllowShell]
 */

/**
 * @typedef {object} ModelPickerApi
 * @property {(props: {
 *   view?: View;
 *   key: string;
 *   value: string;
 *   options: ModelOption[];
 *   disabled?: boolean;
 *   label?: string;
 *   onSelect: (spec: string) => void;
 * }) => UiNode} renderTrigger
 * @property {(props: {
 *   view?: View;
 *   key: string;
 *   value?: string;
 *   disabled?: boolean;
 *   label?: string;
 *   fullWidth?: boolean;
 * }) => UiNode} renderTriggerButton
 * @property {(props: {
 *   view?: View;
 *   key: string;
 *   value?: string;
 *   options?: ModelOption[];
 *   onSelect: (spec: string) => void;
 * }) => UiNode} renderDropdownPanel
 * @property {(key: string) => boolean} isOpen
 * @property {() => void} close
 */

/**
 * @typedef {object} ControlDialogDeps
 * @property {WindowContext} ctx
 * @property {DialogService} Dialog
 * @property {ToastService} Toast
 * @property {ScriptSignal<[]>} changed
 * @property {ModelPickerApi} modelPicker
 * @property {() => ControlDialogState} getState
 * @property {() => Promise<ColonyRoleConfig | null>} loadRoleConfig
 * @property {(role: ColonyControlRole, modelSpec: string) => Promise<SetRoleModelResult | null>} onSetRoleModel
 * @property {((enabled: boolean) => void | Promise<void>) | undefined} [onToggleAutoAllowShell]
 * @property {() => void} onOpenBoard
 * @property {(() => void) | undefined} [onOpenSetupWizard]
 * @property {((colonyId: string) => Promise<void>) | undefined} [onCompleteColony]
 * @property {(() => Promise<void>) | undefined} [onExitColonyMode]
 */

/**
 * @typedef {object} RoleMeta
 * @property {ColonyControlRole} role
 * @property {BuiltinIconName} icon
 * @property {string} title
 * @property {string} subtitle
 */

/** @type {readonly RoleMeta[]} */
const ROLE_META = [
  {
    role: "coordinator",
    icon: "workspace",
    title: "Coordinator",
    subtitle: "Plans, spawns & coordinates the board",
  },
  {
    role: "worker",
    icon: "code",
    title: "Worker",
    subtitle: "Executes assigned tasks & edits",
  },
  {
    role: "verifier",
    icon: "shield",
    title: "Verifier",
    subtitle: "Read-only independent PASS/FAIL gate",
  },
  {
    role: "monitor",
    icon: "monitor",
    title: "Monitor",
    subtitle: "Detects stalls & nudges blocked threads",
  },
];

/**
 * Returns true if `spec` (`providerID/modelID[#variant]`) exists in `catalog`.
 *
 * @param {ColonyModelCatalogItem[]} catalog
 * @param {string | undefined} spec
 * @returns {boolean}
 */
function isSpecInCatalog(catalog, spec) {
  if (!spec || !Array.isArray(catalog) || catalog.length === 0) return false;
  const trimmed = spec.trim();
  const hashIdx = trimmed.indexOf("#");
  const base = hashIdx >= 0 ? trimmed.slice(0, hashIdx).trim() : trimmed;
  const variant = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim() : "";
  const slashIdx = base.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= base.length - 1) return false;
  const providerID = base.slice(0, slashIdx);
  const modelID = base.slice(slashIdx + 1);
  const match = catalog.find(
    (m) => m.providerID === providerID && m.id === modelID,
  );
  if (!match) return false;
  if (variant && !(match.variants || []).includes(variant)) return false;
  return true;
}

/**
 * Register the Colony Control modal dialog.
 *
 * @param {ControlDialogDeps} deps
 * @returns {{ open: () => void }}
 */
function registerControlDialog(deps) {
  const {
    ctx,
    Dialog,
    Toast,
    changed,
    modelPicker,
    getState,
    loadRoleConfig,
    onSetRoleModel,
    onToggleAutoAllowShell,
    onOpenBoard,
    onOpenSetupWizard,
    onCompleteColony,
    onExitColonyMode,
  } = deps;

  /** @type {ColonyRoleConfig | null} */
  let config = null;
  /** @type {Partial<Record<ColonyControlRole, string>>} */
  let draftModels = {};
  let loading = true;
  let saving = false;
  let confirmingExit = false;
  let exiting = false;
  let completing = false;
  /** @type {string | null} */
  let errorMsg = null;

  const guard = createDismissGuard();

  /**
   * Explicitly persisted role models. Uses `config.configuredRoleModels` when
   * provided by the RPC handler so display-only recommendations in
   * `config.roleModels` are never mistaken for saved defaults.
   *
   * @returns {Partial<Record<ColonyControlRole, string>>}
   */
  function getConfiguredRoleModels() {
    if (
      config &&
      config.configuredRoleModels &&
      typeof config.configuredRoleModels === "object"
    ) {
      return config.configuredRoleModels;
    }
    return config && config.roleModels ? config.roleModels : {};
  }

  /**
   * @param {ColonyControlRole} role
   * @returns {boolean}
   */
  function isRoleConfigured(role) {
    const configured = getConfiguredRoleModels();
    const spec = configured ? configured[role] : "";
    return Boolean(spec && spec.trim());
  }

  /**
   * Catalog-resolved recommended models for each role.
   *
   * @returns {Partial<Record<ColonyControlRole, string>>}
   */
  function getResolvedRecommended() {
    const catalog = config && Array.isArray(config.models) ? config.models : [];
    const fallback = resolveRecommendedRoleModels(
      catalog,
      config ? config.roleModels : undefined,
    );
    const fromRpc =
      config &&
      config.recommendedRoleModels &&
      typeof config.recommendedRoleModels === "object"
        ? config.recommendedRoleModels
        : undefined;
    if (!fromRpc) return fallback;
    /** @type {Partial<Record<ColonyControlRole, string>>} */
    const merged = {};
    for (const item of ROLE_META) {
      const candidate = fromRpc[item.role];
      if (candidate && (catalog.length === 0 || isSpecInCatalog(catalog, candidate))) {
        merged[item.role] = candidate;
      } else {
        merged[item.role] = fallback[item.role];
      }
    }
    return merged;
  }

  /**
   * Unconfigured roles that have a catalog-resolved suggested model available
   * to persist in one click.
   *
   * @returns {Array<{ item: RoleMeta; spec: string }>}
   */
  function getUnconfiguredRoles() {
    const catalog = config && Array.isArray(config.models) ? config.models : [];
    const recommended = getResolvedRecommended();
    /** @type {Array<{ item: RoleMeta; spec: string }>} */
    const result = [];
    for (const item of ROLE_META) {
      if (isRoleConfigured(item.role)) continue;
      const spec = recommended[item.role] || "";
      if (!spec) continue;
      if (catalog.length > 0 && !isSpecInCatalog(catalog, spec)) continue;
      result.push({ item, spec });
    }
    return result;
  }

  /**
   * Effective display baseline for every control role. Explicitly configured
   * (or live-member-overridden) values from the RPC response win; roles with
   * no configured model fall back to the same per-role recommendations the
   * Setup Wizard uses. Recommendations are display-only: they are never
   * persisted unless the user picks them and clicks Apply or Save Suggested Defaults.
   *
   * @returns {Record<ColonyControlRole, string>}
   */
  function effectiveRoleModels() {
    const configured = config && config.roleModels ? config.roleModels : undefined;
    /** @type {Record<ColonyControlRole, string>} */
    const effective = {
      coordinator: "",
      worker: "",
      verifier: "",
      monitor: "",
    };
    /** @type {ColonyControlRole[]} */
    const missing = [];
    for (const item of ROLE_META) {
      const configuredSpec = configured ? configured[item.role] : "";
      if (configuredSpec && configuredSpec.trim()) {
        effective[item.role] = configuredSpec;
      } else {
        missing.push(item.role);
      }
    }
    if (missing.length > 0) {
      const recommended = getResolvedRecommended();
      for (const role of missing) {
        effective[role] = recommended[role] || "";
      }
    }
    return effective;
  }

  /**
   * @param {ColonyControlRole} role
   * @returns {string}
   */
  function savedModelFor(role) {
    return effectiveRoleModels()[role] || "";
  }

  /**
   * Draft entries exist only for explicit user selections. When absent, the
   * effective baseline (configured value or recommended default) is shown.
   *
   * @param {ColonyControlRole} role
   * @returns {string}
   */
  function draftModelFor(role) {
    return draftModels[role] || savedModelFor(role);
  }

  /**
   * @param {ColonySnapshot | null} snapshot
   * @param {ColonyControlRole} role
   * @returns {{ working: number; waiting: number }}
   */
  function roleCounts(snapshot, role) {
    if (!snapshot) return { working: 0, waiting: 0 };
    let working = 0;
    let waiting = 0;
    for (const m of snapshot.members) {
      if ((m.role || "").toLowerCase() !== role) continue;
      const st = m.state.toLowerCase();
      if (st === "working" || st === "active") working++;
      else if (st === "waiting" || st === "idle") waiting++;
    }
    return { working, waiting };
  }

  /**
   * @returns {RoleMeta[]}
   */
  function getChangedRoles() {
    return ROLE_META.filter((item) => {
      const saved = savedModelFor(item.role);
      const draft = draftModelFor(item.role);
      return Boolean(draft) && draft !== saved;
    });
  }

  /**
   * @param {ColonySnapshot | null} snapshot
   * @param {RoleMeta[]} changes
   * @returns {number}
   */
  function getAffectedWorkingCount(snapshot, changes) {
    let total = 0;
    for (const item of changes) {
      if (item.role === "coordinator") continue;
      total += roleCounts(snapshot, item.role).working;
    }
    return total;
  }

  /**
   * @returns {Promise<void>}
   */
  async function fetchConfig() {
    const tok = guard.token();
    loading = true;
    errorMsg = null;
    changed.Fire();
    try {
      const res = await loadRoleConfig();
      if (guard.isStale(tok)) return;
      config = res;
      draftModels = {};
    } catch (err) {
      if (guard.isStale(tok)) return;
      errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      if (!guard.isStale(tok)) {
        loading = false;
        changed.Fire();
      }
    }
  }

  /**
   * @returns {void}
   */
  function handleReset() {
    draftModels = {};
    errorMsg = null;
    changed.Fire();
  }

  /**
   * @param {string} colonyId
   * @returns {Promise<void>}
   */
  async function handleCompleteColony(colonyId) {
    const tok = guard.token();
    if (!onCompleteColony || completing || !colonyId) return;
    completing = true;
    errorMsg = null;
    changed.Fire();
    try {
      await onCompleteColony(colonyId);
      if (guard.isStale(tok)) return;
      Toast.Show({
        title: "Colony completed",
        description: "Workspace locks have been released.",
        variant: "success",
      });
      Dialog.Close();
    } catch (err) {
      if (guard.isStale(tok)) return;
      errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      if (!guard.isStale(tok)) {
        completing = false;
        changed.Fire();
      }
    }
  }

  /**
   * @returns {Promise<void>}
   */
  async function handleExitColony() {
    const tok = guard.token();
    if (!onExitColonyMode || exiting) return;
    exiting = true;
    changed.Fire();
    try {
      await onExitColonyMode();
      if (guard.isStale(tok)) return;
      Dialog.Close();
    } catch (err) {
      if (guard.isStale(tok)) return;
      errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      if (!guard.isStale(tok)) {
        exiting = false;
        changed.Fire();
      }
    }
  }

  /**
   * @returns {Promise<void>}
   */
  async function handleApply() {
    const tok = guard.token();
    const changes = getChangedRoles();
    if (changes.length === 0 || saving) return;
    saving = true;
    errorMsg = null;
    changed.Fire();

    /** @type {string[]} */
    const appliedSummaries = [];
    /** @type {string[]} */
    const rerunHandles = [];
    /** @type {string[]} */
    const errors = [];

    try {
      for (const item of changes) {
        const nextSpec = draftModelFor(item.role);
        const res = await onSetRoleModel(item.role, nextSpec);
        if (guard.isStale(tok)) return;
        if (!res || !res.ok) {
          errors.push(`${item.title}: ${(res && res.error) || "failed"}`);
          continue;
        }
        const appliedModel = res.model || nextSpec;
        delete draftModels[item.role];
        config = config
          ? {
              ...config,
              roleModels: { ...(config.roleModels || {}), [item.role]: appliedModel },
              ...(config.configuredRoleModels
                ? {
                    configuredRoleModels: {
                      ...config.configuredRoleModels,
                      [item.role]: appliedModel,
                    },
                  }
                : {}),
            }
          : { roleModels: { [item.role]: appliedModel }, models: [] };
        appliedSummaries.push(`${item.title} → ${appliedModel}`);
        for (const h of res.rerunMembers || []) {
          if (!rerunHandles.includes(h)) rerunHandles.push(h);
        }
      }

      if (errors.length > 0) {
        const msg = errors.join("; ");
        errorMsg = msg;
        Toast.Show({
          title: "Some role switches failed",
          description: msg,
          variant: "error",
        });
      } else {
        Toast.Show({
          title: `Updated ${appliedSummaries.length} role${appliedSummaries.length === 1 ? "" : "s"}`,
          description:
            rerunHandles.length > 0
              ? `Switched & rerunning: ${rerunHandles.map((h) => `@${h}`).join(", ")}`
              : appliedSummaries.join(" · "),
          variant: "success",
        });
      }
    } catch (err) {
      if (guard.isStale(tok)) return;
      const msg = err instanceof Error ? err.message : String(err);
      errorMsg = msg;
      Toast.Show({
        title: "Failed to apply role models",
        description: msg,
        variant: "error",
      });
    } finally {
      if (!guard.isStale(tok)) {
        saving = false;
        changed.Fire();
      }
    }
  }

  /**
   * Persist catalog-resolved suggested models for all currently unconfigured
   * (session-inherited) roles in one click.
   *
   * @returns {Promise<void>}
   */
  async function handleSaveSuggestedDefaults() {
    const tok = guard.token();
    const targets = getUnconfiguredRoles();
    if (targets.length === 0 || saving) return;
    saving = true;
    errorMsg = null;
    changed.Fire();

    /** @type {string[]} */
    const appliedSummaries = [];
    /** @type {string[]} */
    const errors = [];

    try {
      for (const { item, spec } of targets) {
        const res = await onSetRoleModel(item.role, spec);
        if (guard.isStale(tok)) return;
        if (!res || !res.ok) {
          errors.push(`${item.title}: ${(res && res.error) || "failed"}`);
          continue;
        }
        const appliedModel = res.model || spec;
        delete draftModels[item.role];
        config = config
          ? {
              ...config,
              roleModels: { ...(config.roleModels || {}), [item.role]: appliedModel },
              ...(config.configuredRoleModels
                ? {
                    configuredRoleModels: {
                      ...config.configuredRoleModels,
                      [item.role]: appliedModel,
                    },
                  }
                : {}),
            }
          : { roleModels: { [item.role]: appliedModel }, models: [] };
        appliedSummaries.push(`${item.title} → ${appliedModel}`);
      }

      if (errors.length > 0) {
        const msg = errors.join("; ");
        errorMsg = msg;
        Toast.Show({
          title: "Some suggested defaults failed to save",
          description: msg,
          variant: "error",
        });
      } else {
        Toast.Show({
          title: `Saved suggested defaults (${appliedSummaries.length})`,
          description: appliedSummaries.join(" · "),
          variant: "success",
        });
      }
    } catch (err) {
      if (guard.isStale(tok)) return;
      const msg = err instanceof Error ? err.message : String(err);
      errorMsg = msg;
      Toast.Show({
        title: "Failed to save suggested defaults",
        description: msg,
        variant: "error",
      });
    } finally {
      if (!guard.isStale(tok)) {
        saving = false;
        changed.Fire();
      }
    }
  }

  /**
   * @param {View} view
   * @returns {UiNode}
   */
  function renderContent(view) {
    const state = getState();
    const { snapshot, counts, isBuzzing } = state;
    const isAlert = counts.paused || counts.stalled;
    const isRunning = Boolean(
      snapshot && (snapshot.status === "running" || snapshot.status === "completing"),
    );
    const members = snapshot ? snapshot.members : [];
    const changes = getChangedRoles();
    const hasChanges = changes.length > 0;
    const affectedWorking = getAffectedWorkingCount(snapshot, changes);
    const catalog = config && Array.isArray(config.models) ? config.models : [];
    const recommended = getResolvedRecommended();
    const unconfiguredRoles = loading && config === null ? [] : getUnconfiguredRoles();

    /** @type {UiNode[]} */
    const statNodes = [
      ui.text(`${counts.active} active`, { size: 12, color: "text-weak", tabular: true }),
      ui.text(`${counts.waiting} waiting`, { size: 12, color: "text-weak", tabular: true }),
      ui.text(`${counts.posts} posts`, { size: 12, color: "text-weak", tabular: true }),
    ];
    if (counts.paused) {
      statNodes.push(ui.badge({ text: "Quota paused", variant: "danger" }));
    } else if (counts.stalled) {
      statNodes.push(ui.badge({ text: "Stalled", variant: "warning" }));
    }

    /** @type {UiNode[]} */
    const topActionNodes = [];
    if (isRunning && snapshot && typeof onCompleteColony === "function") {
      topActionNodes.push(
        ui.button({
          key: "control-complete-btn",
          text: completing ? "Completing..." : "Complete Colony",
          variant: (snapshot.verifierStatus || "").toUpperCase() === "PASS" ? "primary" : "neutral",
          size: "small",
          disabled: saving || exiting || completing,
          onPress: view.Handler(() => {
            void handleCompleteColony(snapshot.colonyId);
          }),
        }),
      );
    }
    if (onExitColonyMode) {
      topActionNodes.push(
        ui.button({
          key: "control-exit-btn",
          text: exiting ? "Exiting..." : isRunning ? "Stop & Exit" : "Exit Colony",
          variant: "danger",
          size: "small",
          disabled: saving || exiting || completing,
          onPress: view.Handler(() => {
            if (isRunning) {
              confirmingExit = true;
              changed.Fire();
              return;
            }
            void handleExitColony();
          }),
        }),
      );
    }
    if (onOpenSetupWizard) {
      topActionNodes.push(
        ui.button({
          key: "control-setup-wizard-btn",
          text: "Setup Wizard",
          variant: "ghost",
          size: "small",
          onPress: view.Handler(() => {
            onOpenSetupWizard();
          }),
        }),
      );
    }
    topActionNodes.push(
      ui.button({
        key: "control-open-board-btn",
        text: "Open Board",
        variant: "contrast",
        size: "small",
        onPress: view.Handler(() => {
          onOpenBoard();
          Dialog.Close();
        }),
      }),
    );

    const statusCard = ui.row(
      {
        key: "control-status-card",
        pad: 12,
        gap: 12,
        align: "center",
        justify: "between",
        wrap: true,
        fill: isAlert ? "status-danger-bg" : isBuzzing ? "accent-subtle" : "surface-1",
        border: isAlert ? "status-danger" : isBuzzing ? "accent" : "border-weak",
        radius: 8,
      },
      [
        ui.row({ gap: 10, align: "center", grow: 1, shrink: true, minW: 0, wrap: true }, [
          ui.badge({
            text: isBuzzing ? "Colony: Buzzing" : "Colony: Dozing",
            variant: isBuzzing ? "accent" : "neutral",
            standard: true,
          }),
          ui.col({ gap: 2, grow: 1, shrink: true, minW: 0 }, [
            ui.text((snapshot && snapshot.title) || "No active colony", {
              size: 13,
              weight: "semibold",
              color: "text-strong",
              truncate: true,
            }),
            ui.row({ gap: 8, align: "center", wrap: true }, statNodes),
          ]),
        ]),
        ui.row({ gap: 6, align: "center", shrink: false }, topActionNodes),
      ],
    );

    /** @type {UiNode[]} */
    const bodyChildren = [statusCard];

    if (isRunning && snapshot && (snapshot.verifierStatus || "").toUpperCase() === "PASS") {
      /** @type {UiNode[]} */
      const passChildren = [
        ui.text(
          "@verifier posted PASS — ready to complete colony and release workspace locks.",
          {
            size: 12,
            color: "text-strong",
            grow: 1,
            shrink: true,
            minW: 0,
          },
        ),
      ];
      if (typeof onCompleteColony === "function") {
        passChildren.push(
          ui.button({
            key: "control-pass-complete-btn",
            text: completing ? "Completing..." : "Complete Colony",
            variant: "primary",
            size: "small",
            disabled: saving || exiting || completing,
            onPress: view.Handler(() => {
              void handleCompleteColony(snapshot.colonyId);
            }),
          }),
        );
      }
      bodyChildren.push(
        ui.row(
          {
            key: "control-verifier-pass-banner",
            pad: 10,
            gap: 10,
            align: "center",
            justify: "between",
            wrap: true,
            fill: "status-success-bg",
            border: "status-success",
            radius: 8,
          },
          passChildren,
        ),
      );
    }

    if (confirmingExit) {
      bodyChildren.push(
        ui.row(
          {
            key: "control-exit-confirm",
            pad: 12,
            gap: 12,
            align: "center",
            justify: "between",
            wrap: true,
            fill: "status-danger-bg",
            border: "status-danger",
            radius: 8,
          },
          [
            ui.text(
              "Stop active workers, release file locks, restore original composer, and remove all Colony UI from this session?",
              {
                size: 12,
                color: "status-danger-strong",
                grow: 1,
                shrink: true,
                minW: 0,
              },
            ),
            ui.row({ gap: 6, align: "center" }, [
              ui.button({
                key: "control-exit-cancel-btn",
                text: "Cancel",
                variant: "ghost",
                size: "small",
                disabled: exiting,
                onPress: view.Handler(() => {
                  confirmingExit = false;
                  changed.Fire();
                }),
              }),
              ui.button({
                key: "control-exit-confirm-btn",
                text: exiting ? "Stopping..." : "Confirm Stop & Exit",
                variant: "danger",
                size: "small",
                disabled: exiting,
                onPress: view.Handler(() => {
                  void handleExitColony();
                }),
              }),
            ]),
          ],
        ),
      );
    }

    if (members.length > 0) {
      const chipNodes = members.map((m) => {
        const st = m.state.toLowerCase();
        const isWorking = st === "working" || st === "active";
        const isKilled = st === "killed";
        const modelTag = shortModelLabel(m.model, m.variant);
        /** @type {UiNode[]} */
        const chipChildren = [
          ui.box({
            w: 6,
            h: 6,
            radius: 99,
            fill: isKilled
              ? "status-danger"
              : isWorking
                ? "status-success"
                : "text-weaker",
          }),
          ui.text(`@${m.handle}`, {
            size: 11,
            weight: "medium",
            color: isKilled ? "text-weaker" : "text-strong",
            mono: true,
            noWrap: true,
          }),
        ];
        if (modelTag) {
          chipChildren.push(
            ui.text(modelTag, {
              size: 11,
              color: "text-weak",
              mono: true,
              noWrap: true,
            }),
          );
        }
        return ui.row(
          {
            key: `control-member-${m.handle}`,
            px: 8,
            py: 3,
            gap: 5,
            align: "center",
            fill: isWorking ? "status-success-bg" : "surface-1",
            border: isWorking ? "status-success" : "border-weak",
            radius: 99,
            opacity: isKilled ? 0.6 : 1,
          },
          chipChildren,
        );
      });
      bodyChildren.push(
        ui.row(
          {
            key: "control-roster",
            role: "list",
            label: "Active colony members",
            wrap: true,
            gap: 6,
          },
          chipNodes,
        ),
      );
    }

    if (errorMsg) {
      bodyChildren.push(
        ui.box(
          {
            key: "control-error",
            role: "alert",
            pad: 10,
            fill: "status-danger-bg",
            border: "status-danger",
            radius: 6,
          },
          [ui.text(errorMsg, { size: 12, color: "status-danger-strong" })],
        ),
      );
    }

    if (loading && config === null) {
      bodyChildren.push(
        ui.row(
          {
            key: "control-loading",
            grow: 1,
            center: true,
            gap: 8,
            pad: 24,
          },
          [
            ui.loader({ size: 16 }),
            ui.text("Loading role models...", { size: 13, color: "text-weak" }),
          ],
        ),
      );
    } else {
      const openRole = !saving
        ? ROLE_META.find((item) => modelPicker.isOpen(`control-role-select-${item.role}`))
        : undefined;
      const orderedRoles = openRole
        ? [openRole, ...ROLE_META.filter((item) => item.role !== openRole.role)]
        : ROLE_META;
      const roleCards = orderedRoles.map((item) => {
        const rc = roleCounts(snapshot, item.role);
        const draftSpec = draftModelFor(item.role);
        const isDirty = Boolean(draftSpec) && draftSpec !== savedModelFor(item.role);
        const isConfigured = isRoleConfigured(item.role);
        const rawRec = recommended[item.role];
        const recSpec = isSpecInCatalog(catalog, rawRec) ? rawRec : undefined;
        const options = buildSortedModelOptions(catalog, draftSpec, recSpec);

        /** @type {UiNode[]} */
        const badgeNodes = [];
        if (isDirty) {
          badgeNodes.push(ui.badge({ text: "Modified", variant: "accent" }));
        } else if (!isConfigured) {
          badgeNodes.push(ui.badge({ text: "Inherited (session)", variant: "warning" }));
        }
        if (rc.working > 0) {
          badgeNodes.push(
            ui.badge({ text: `${rc.working} working`, variant: "success" }),
          );
        } else if (rc.waiting > 0) {
          badgeNodes.push(
            ui.badge({ text: `${rc.waiting} waiting`, variant: "neutral" }),
          );
        }

        const pickerKey = `control-role-select-${item.role}`;
        const pickerOpen = !saving && modelPicker.isOpen(pickerKey);

        /** @type {UiNode[]} */
        const subtitleChildren = [
          ui.text(item.subtitle, { size: 12, color: "text-weak" }),
        ];
        if (!isConfigured && !isDirty) {
          subtitleChildren.push(
            ui.text("Not saved — runtime inherits session model until applied.", {
              size: 11,
              color: "text-weaker",
            }),
          );
        }

        /** @type {UiNode[]} */
        const cardChildren = [
          ui.row({ gap: 12, align: "center", justify: "between", wrap: true }, [
            ui.col({ gap: 2, grow: 1, shrink: true, minW: 0 }, [
              ui.row({ gap: 6, align: "center", wrap: true }, [
                ui.icon(item.icon, { size: 14, color: "icon-weak" }),
                ui.text(item.title, {
                  size: 13,
                  weight: "semibold",
                  color: "text-strong",
                }),
                ...badgeNodes,
              ]),
              ...subtitleChildren,
            ]),
            modelPicker.renderTriggerButton({
              view,
              key: pickerKey,
              value: draftSpec,
              disabled: saving,
              label: `${item.title} model`,
              fullWidth: false,
            }),
          ]),
        ];

        if (isDirty && item.role !== "coordinator" && rc.working > 0) {
          cardChildren.push(
            ui.text(
              `Applying will interrupt & rerun ${rc.working} working ${item.role}${rc.working === 1 ? "" : "s"}`,
              { size: 11, color: "status-warning" },
            ),
          );
        }

        if (pickerOpen) {
          cardChildren.push(
            modelPicker.renderDropdownPanel({
              view,
              key: pickerKey,
              value: draftSpec,
              options,
              onSelect: (spec) => {
                if (!spec) return;
                if (spec === savedModelFor(item.role)) {
                  delete draftModels[item.role];
                } else {
                  draftModels[item.role] = spec;
                }
                errorMsg = null;
                changed.Fire();
              },
            }),
          );
        }

        return ui.col(
          {
            key: `control-role-card-${item.role}`,
            pad: 12,
            gap: 6,
            fill: isDirty ? "accent-subtle" : "surface-1",
            border: isDirty ? "accent" : "border-weak",
            radius: 8,
          },
          cardChildren,
        );
      });

      /** @type {UiNode[]} */
      const listChildren = [...roleCards];
      if (typeof onToggleAutoAllowShell === "function") {
        const turboOn = state.autoAllowShell ?? true;
        listChildren.push(
          ui.row(
            {
              key: "control-shell-policy",
              pad: 10,
              gap: 12,
              align: "center",
              justify: "between",
              fill: turboOn ? "accent-subtle" : "surface-1",
              border: turboOn ? "accent" : "border-weak",
              radius: 8,
            },
            [
              ui.col({ gap: 2, grow: 1, shrink: true, minW: 0 }, [
                ui.row({ gap: 6, align: "center", wrap: true }, [
                  ui.icon("shield", {
                    size: 14,
                    color: turboOn ? "accent" : "icon-weak",
                  }),
                  ui.text("Workspace Shell Policy", {
                    size: 12,
                    weight: "semibold",
                    color: "text-strong",
                  }),
                  ui.badge({
                    text: turboOn ? "Turbo" : "Ask",
                    variant: turboOn ? "accent" : "neutral",
                  }),
                ]),
                ui.text("Auto-allow colony shell (Turbo)", {
                  size: 12,
                  weight: "medium",
                  color: "text-base",
                }),
                ui.text(
                  "Scoped to this workspace (default on; turn off per workspace). File locks and read-only verifier edit guards stay enforced.",
                  { size: 11, color: "text-weak", wrap: true },
                ),
              ]),
              ui.switch({
                key: "control-shell-policy-switch",
                label: "Auto-allow colony shell (Turbo)",
                checked: turboOn,
                disabled: saving || exiting || completing,
                onChange: view.Handler((ev) => {
                  void onToggleAutoAllowShell(Boolean(ev && ev.checked));
                }),
              }),
            ],
          ),
        );
      }

      if (unconfiguredRoles.length > 0) {
        bodyChildren.push(
          ui.row(
            {
              key: "control-unconfigured-banner",
              pad: 10,
              gap: 10,
              align: "center",
              justify: "between",
              wrap: true,
              fill: "surface-1",
              border: "border-weak",
              radius: 8,
            },
            [
              ui.text(
                `${unconfiguredRoles.length} role${unconfiguredRoles.length === 1 ? "" : "s"} inherit your session model at runtime until saved.`,
                {
                  size: 12,
                  color: "text-weak",
                  grow: 1,
                  shrink: true,
                  minW: 0,
                },
              ),
              ui.button({
                key: "control-save-defaults-btn",
                text: saving ? "Saving..." : "Save Suggested Defaults",
                variant: "neutral",
                size: "small",
                disabled: saving,
                onPress: view.Handler(() => {
                  void handleSaveSuggestedDefaults();
                }),
              }),
            ],
          ),
        );
      }

      bodyChildren.push(
        ui.col(
          {
            key: openRole
              ? `control-roles-scroll-${openRole.role}`
              : "control-roles-scroll-all",
            grow: 1,
            shrink: true,
            minH: 0,
            scrollY: true,
          },
          [
            ui.col(
              {
                key: "control-roles-list",
                gap: 8,
              },
              listChildren,
            ),
          ],
        ),
      );
    }

    const footerNote = hasChanges
      ? `${changes.length} role change${changes.length === 1 ? "" : "s"} ready${
          affectedWorking > 0
            ? ` · interrupts ${affectedWorking} working member${affectedWorking === 1 ? "" : "s"}`
            : ""
        }`
      : "No pending model changes — running members are untouched.";

    /** @type {UiNode[]} */
    const footerActions = [];
    if (hasChanges) {
      footerActions.push(
        ui.button({
          key: "control-reset-btn",
          text: "Reset",
          variant: "ghost",
          size: "small",
          disabled: saving,
          onPress: view.Handler(() => {
            handleReset();
          }),
        }),
      );
    }
    footerActions.push(
      ui.button({
        key: "control-close-btn",
        text: "Close",
        variant: "ghost",
        size: "small",
        disabled: saving,
        onPress: view.Handler(() => {
          Dialog.Close();
        }),
      }),
    );
    footerActions.push(
      ui.button({
        key: "control-apply-btn",
        text: saving ? "Applying..." : "Apply Changes",
        variant: "contrast",
        size: "small",
        disabled: !hasChanges || saving,
        onPress: view.Handler(() => {
          void handleApply();
        }),
      }),
    );

    const footer = ui.row(
      {
        key: "control-footer",
        pt: 8,
        gap: 12,
        align: "center",
        justify: "between",
        wrap: true,
      },
      [
        ui.text(footerNote, {
          size: 12,
          color: hasChanges ? "text-base" : "text-weak",
          grow: 1,
          shrink: true,
          minW: 0,
        }),
        ui.row({ gap: 6, align: "center" }, footerActions),
      ],
    );

    return ui.col({ w: "full", h: "full", minH: 0 }, [
      ui.dialogHeader({ title: "Colony Control", wrapTitle: false }),
      ui.col({ px: 16, pb: 16, gap: 12, grow: 1, shrink: true, minH: 0 }, [
        ...bodyChildren,
        footer,
      ]),
    ]);
  }

  ctx.AddDialog({
    id: "colony-control",
    title: "Colony Control",
    size: "large",
    onDismiss() {
      guard.dismiss();
      modelPicker.close();
    },
    render(view) {
      return renderContent(view);
    },
  });

  return {
    open() {
      confirmingExit = false;
      exiting = false;
      completing = false;
      saving = false;
      errorMsg = null;
      config = null;
      draftModels = {};
      loading = true;
      guard.reset();
      modelPicker.close();
      Dialog.Open("colony-control");
      void fetchConfig();
    },
  };
}

module.exports = {
  registerControlDialog,
};
