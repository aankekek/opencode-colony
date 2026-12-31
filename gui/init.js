// @ts-check
"use strict";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const {
  COLONY_SETTINGS_PAGE_ID,
  DEFAULT_COLONY_SETTINGS,
  mergeSettings,
  applyIfCurrent,
  unwrapRpcOutput,
  unwrapRpcEventData,
  normalizeColonyList,
  normalizeColonySnapshot,
  snapshotSignature,
  computeCounts,
  isColonyBuzzing,
  deriveComposerPill,
} = require("./state.js");
const { registerModelPicker } = require("./model_picker.js");
const { registerColonyPanel } = require("./panel.js");
const { registerColonySettings } = require("./settings.js");
const { registerControlDialog } = require("./control_dialog.js");
const { registerOnboardingDialog } = require("./onboarding_dialog.js");
const { registerUninstallDialog } = require("./uninstall_dialog.js");

/**
 * @typedef {import("./state.js").ColonySettings} ColonySettings
 * @typedef {import("./state.js").ColonySnapshot} ColonySnapshot
 * @typedef {import("./state.js").ColonySummary} ColonySummary
 * @typedef {import("./settings.js").ColonyRpcStatus} ColonyRpcStatus
 */

/**
 * @typedef {Error & { isUnavailable?: boolean }} RpcError
 */

const RPC_PLUGIN_ID = "local.opencode-colony";
const COLONY_PANEL_ID = "colony";
const POLL_INTERVAL_MS = 2000;
const POLL_BACKOFF_MAX_MS = 15000;

module.exports = plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const Servers = ctx.GetService("Servers");
  const Store = ctx.GetService("Store");
  const Toast = ctx.GetService("Toast");
  const Dialog = ctx.GetService("Dialog");
  const Tabs = ctx.GetService("Tabs");
  const Layout = ctx.GetService("Layout");
  const Theme = ctx.GetService("Theme");
  const System = ctx.GetService("System");
  const Embeds = ctx.GetService("Embeds");
  const Browser = ctx.GetService("Browser");
  /** @type {TimelineService | null} */
  let Timeline = null;
  try {
    Timeline = ctx.GetService("Timeline");
  } catch {
    // Timeline service optional in older/mocked contexts
  }
  /** @type {AppService | null} */
  let App = null;
  try {
    App = ctx.GetService("App");
  } catch {
    // App service optional in older/mocked contexts
  }

  /** @type {ScriptSignal<[]>} */
  const changed = ctx.CreateSignal();

  /** @type {StoreValue<ColonySettings>} */
  const settingsStore = Store.Value("settings", DEFAULT_COLONY_SETTINGS);

  /** @returns {ColonySettings} */
  function getSettings() {
    return mergeSettings(settingsStore.Get());
  }

  /** @type {ColonySummary[]} */
  let colonies = [];
  /** @type {string | null} */
  let selectedColonyId = null;
  /** @type {string | null} */
  let userPinnedColonyId = null;
  /** @type {ColonySnapshot | null} */
  let snapshot = null;
  /** @type {string | null} */
  let sessionColonyId = null;
  let boardUrl = "";
  /** @type {string | undefined} */
  let mountedDirectory = undefined;
  /** @type {ColonyRpcStatus} */
  let rpcStatus = { state: "connected" };
  let autoSpawnVerifier = true;
  let autoSpawnMonitor = false;
  let autoAllowShell = true;
  let refreshSeq = 0;
  let consecutiveRpcFailures = 0;
  let refreshInFlight = false;
  let refreshQueued = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let pollTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let panelSyncTimer = null;
  let disposed = false;
  /** @type {string | null} */
  let lastSessionId = null;
  /** @type {string | null} */
  let lastActiveSessionId = null;
  let lastSnapshotSignature = snapshotSignature(null);
  /** @type {Map<string, string>} */
  const dismissedColonyBySession = new Map();

  let lastPausedQuota = false;
  let lastVerifierStatus = "";
  let lastStalled = false;
  let lastCompletedId = "";
  let toastBaselineSeeded = false;
  /** @type {string | number | null} */
  let lastMonitorPostId = null;
  let lastSurfaceKey = "";

  /** @type {Contribution | null} */
  let settingsContrib = null;
  /** @type {Contribution | null} */
  let panelContrib = null;
  /** @type {Contribution | null} */
  let titlebarContrib = null;
  /** @type {Contribution | null} */
  let composerPillContrib = null;
  /** @type {Contribution | null} */
  let shellPolicyPillContrib = null;
  /** @type {Contribution | null} */
  let menuContrib = null;
  /** @type {Contribution | null} */
  let messageMenuContrib = null;
  /** @type {Contribution | null} */
  let bottomSlotContrib = null;
  /** @type {Contribution | null} */
  let messageFooterContrib = null;
  /** @type {(() => void) | null} */
  let resetEmbed = null;

  /** @returns {string | null} */
  function currentSessionId() {
    const routed = Sessions.Routed();
    if (routed && routed.id) {
      lastActiveSessionId = routed.id;
      return routed.id;
    }
    return null;
  }

  /** @returns {string | undefined} */
  function currentDirectory() {
    const routed = Sessions.Routed();
    return (routed && routed.directory) || mountedDirectory;
  }

  /** @returns {string} */
  function currentRouteKind() {
    if (App && typeof App.Route === "function") {
      try {
        const route = App.Route();
        return route && typeof route.kind === "string" ? route.kind : "";
      } catch {
        return "";
      }
    }
    return "";
  }

  /** @returns {boolean} */
  function isNonSessionRoute() {
    const kind = currentRouteKind();
    return kind === "home" || kind === "draft" || kind === "automations";
  }

  // Tab existence depends only on the session's summon evidence. RPC transport
  // failures surface inside the panel rather than unmounting the tab.
  /** @returns {boolean} */
  function activeForThisSession() {
    return sessionColonyId !== null;
  }

  function resetToastState() {
    lastPausedQuota = false;
    lastVerifierStatus = "";
    lastStalled = false;
    lastCompletedId = "";
    toastBaselineSeeded = false;
    lastMonitorPostId = null;
  }

  /** @type {Set<string>} */
  const readyRpcDirs = new Set();

  /** @param {string | undefined} dir */
  function rpcDirKey(dir) {
    return dir || "";
  }

  /**
   * @param {string | undefined} dir
   * @returns {Promise<boolean>}
   */
  async function ensurePluginRpcReady(dir) {
    const key = rpcDirKey(dir);
    if (readyRpcDirs.has(key) || typeof Server.RequestAsync !== "function") {
      return true;
    }
    try {
      const res = await Server.RequestAsync(
        "GET",
        "/api/plugin",
        null,
        dir ? { directory: dir } : {},
      );
      if (!res || !res.ok) return true;
      const list = Array.isArray(res.json)
        ? res.json
        : res.json && Array.isArray(res.json.data)
          ? res.json.data
          : null;
      if (!list) return true;
      const active = list.some(
        (/** @type {any} */ p) =>
          p &&
          typeof p === "object" &&
          p.id === RPC_PLUGIN_ID &&
          (!p.state || p.state.status === "active") &&
          (!p.features || p.features.rpc !== false),
      );
      if (active) {
        readyRpcDirs.add(key);
        return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  function isServerReady() {
    return typeof Server.IsLive === "function" ? Boolean(Server.IsLive()) : true;
  }

  function nextPollDelayMs() {
    return consecutiveRpcFailures <= 0
      ? POLL_INTERVAL_MS
      : Math.min(POLL_BACKOFF_MAX_MS, POLL_INTERVAL_MS * Math.pow(2, Math.min(consecutiveRpcFailures, 4)));
  }

  function scheduleNextPoll() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (disposed) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void refresh(true);
    }, nextPollDelayMs());
  }

  function clearPanelSyncTimer() {
    if (panelSyncTimer) {
      clearTimeout(panelSyncTimer);
      panelSyncTimer = null;
    }
  }

  function schedulePanelStateSync() {
    clearPanelSyncTimer();
    if (disposed) return;
    panelSyncTimer = setTimeout(() => {
      panelSyncTimer = null;
      if (!disposed) refreshSurfaces();
    }, 80);
  }

  function computeSurfaceKey() {
    const s = getSettings();
    const sid = currentSessionId();
    const panelState = sid ? Layout.PanelState(COLONY_PANEL_ID, sid) : "closed";
    return [
      activeForThisSession() ? "1" : "0",
      sid && dismissedColonyBySession.has(sid) ? "1" : "0",
      currentRouteKind(),
      s.sidebarShow ? "1" : "0",
      s.preferSplitPane ? "1" : "0",
      s.pillbarShow ? "1" : "0",
      s.showWhenIdle ? "1" : "0",
      s.composerPill ? "1" : "0",
      s.bottomStrip ? "1" : "0",
      s.withSidePanel ? "1" : "0",
      autoAllowShell ? "1" : "0",
      autoSpawnMonitor ? "1" : "0",
      autoSpawnVerifier ? "1" : "0",
      String(colonies.length),
      panelState,
      lastSnapshotSignature,
      rpcStatus.state,
    ].join("|");
  }

  function refreshSurfaces() {
    const key = computeSurfaceKey();
    if (key === lastSurfaceKey) return;
    lastSurfaceKey = key;
    if (settingsContrib) settingsContrib.Refresh();
    if (panelContrib) panelContrib.Refresh();
    if (titlebarContrib) titlebarContrib.Refresh();
    if (composerPillContrib) composerPillContrib.Refresh();
    if (shellPolicyPillContrib) shellPolicyPillContrib.Refresh();
    if (menuContrib) menuContrib.Refresh();
    if (messageMenuContrib) messageMenuContrib.Refresh();
    if (bottomSlotContrib) bottomSlotContrib.Refresh();
    if (messageFooterContrib) messageFooterContrib.Refresh();
  }

  /** @type {ReturnType<typeof setTimeout>[]} */
  const titlebarRetryTimers = [];

  function refreshTitlebar() {
    if (disposed) return;
    if (titlebarContrib) titlebarContrib.Refresh();
  }

  function scheduleTitlebarRefreshRetries() {
    // Fresh consent-enable mounts the plugin window after the shell layout is
    // already live; re-request the titlebar pill on a few ticks so the host
    // mounts it in Side-Tabs layout without needing a Tabs round-trip.
    for (const delay of [0, 250, 1000, 3000]) {
      const timer = setTimeout(() => {
        if (!disposed) refreshTitlebar();
      }, delay);
      titlebarRetryTimers.push(timer);
    }
  }

  /**
   * @template {keyof ColonySettings} K
   * @param {K} key
   * @param {ColonySettings[K]} value
   */
  function updateSetting(key, value) {
    settingsStore.Set({ ...getSettings(), [key]: value });
    if (key === "preferSplitPane") {
      const sid = currentSessionId() || lastActiveSessionId;
      if (sid && typeof Layout.PanelState === "function") {
        const prevState = Layout.PanelState(COLONY_PANEL_ID, sid);
        if (prevState !== "closed" && typeof Layout.ClosePanel === "function") {
          try {
            Layout.ClosePanel(COLONY_PANEL_ID, { sessionId: sid });
          } catch {
            // Ignore if host rejects ClosePanel
          }
          if (prevState === "visible" && getSettings().sidebarShow) {
            /** @type {ResolvedPanelPane} */
            const pane = value ? "split" : "side";
            try {
              Layout.OpenPanel(COLONY_PANEL_ID, { sessionId: sid, pane });
            } catch {
              Layout.OpenPanel(COLONY_PANEL_ID, { sessionId: sid });
            }
          }
        }
      }
    }
    changed.Fire();
    refreshSurfaces();
  }

  settingsStore.Changed.Connect(() => {
    changed.Fire();
    refreshSurfaces();
  });

  /**
   * @param {string} method
   * @param {Record<string, any>} [input]
   * @param {number} [timeoutSec]
   * @returns {Promise<any>}
   */
  async function callRpc(method, input, timeoutSec) {
    const dir = currentDirectory();
    /** @type {ServerRequestOptions} */
    const opts = {
      ...(dir ? { directory: dir } : {}),
      ...(timeoutSec ? { timeout: timeoutSec } : {}),
    };
    const res = await Server.RpcAsync(RPC_PLUGIN_ID, method, input || {}, opts);
    if (!res || !res.ok) {
      const text = (res && (res.error || res.text)) || "";
      const isUnavailable = Boolean(
        !res ||
          res.status === 400 ||
          res.status === 401 ||
          res.status === 404 ||
          res.status === 503 ||
          (res.json && typeof res.json === "object" && res.json.type === "rpc.unavailable") ||
          /rpc\.unavailable/i.test(text),
      );
      /** @type {RpcError} */
      const err = new Error(text || `RPC ${method} failed`);
      err.isUnavailable = isUnavailable;
      if (isUnavailable) {
        readyRpcDirs.delete(rpcDirKey(dir));
      }
      throw err;
    }
    return unwrapRpcOutput(res.json);
  }

  /**
   * @param {string | null} sid
   * @param {string} [dismissedId]
   */
  function clearColonyUiForSession(sid, dismissedId) {
    refreshSeq += 1;
    if (sid) {
      dismissedColonyBySession.set(sid, dismissedId || "*");
    }
    clearPanelSyncTimer();
    try {
      Layout.HidePanel(COLONY_PANEL_ID, sid ? { sessionId: sid } : undefined);
    } catch {
      // Ignore if panel is already closed
    }
    sessionColonyId = null;
    snapshot = null;
    lastSnapshotSignature = snapshotSignature(null);
    selectedColonyId = null;
    userPinnedColonyId = null;
    boardUrl = "";
    resetToastState();
    if (typeof resetEmbed === "function") {
      try {
        resetEmbed();
      } catch {
        // Ignore embed reset errors
      }
    }
    changed.Fire();
    refreshSurfaces();
  }

  /**
   * @param {ColonySnapshot} snap
   */
  function maybeNotify(snap) {
    const paused = Boolean(snap.pausedQuota ?? snap.paused_quota);
    const verifier = (snap.verifierStatus ?? "").toUpperCase();
    const latestMonitor = [...snap.posts]
      .reverse()
      .find((p) => p.author.replace(/^@/, "").toLowerCase() === "monitor");

    if (!toastBaselineSeeded) {
      toastBaselineSeeded = true;
      if (snap.status !== "running") {
        lastPausedQuota = paused;
        lastVerifierStatus = verifier;
        lastStalled = Boolean(snap.stalled);
        lastCompletedId = snap.status === "completed" ? snap.colonyId : "";
        if (latestMonitor) {
          lastMonitorPostId = latestMonitor.id;
        }
        return;
      }
    }

    if (!getSettings().toastEnabled) return;

    if (paused && !lastPausedQuota) {
      Toast.Show({
        title: "Colony paused on quota",
        description: snap.title || snap.colonyId,
        variant: "error",
        duration: 6,
      });
    }
    lastPausedQuota = paused;

    if ((verifier === "PASS" || verifier === "FAIL") && verifier !== lastVerifierStatus) {
      Toast.Show({
        title: `@verifier ${verifier}`,
        description: snap.title || snap.colonyId,
        variant: verifier === "PASS" ? "success" : "error",
        duration: 6,
      });
    }
    lastVerifierStatus = verifier;

    if (snap.stalled && !lastStalled) {
      Toast.Show({
        title: "@monitor stall nudge",
        description: (latestMonitor && latestMonitor.body) || "Colony appears stalled",
        duration: 6,
      });
    } else if (
      latestMonitor &&
      latestMonitor.id !== lastMonitorPostId &&
      lastMonitorPostId !== null
    ) {
      Toast.Show({
        title: "@monitor stall nudge",
        description: latestMonitor.body,
        duration: 6,
      });
    }
    lastStalled = Boolean(snap.stalled);
    if (latestMonitor) {
      lastMonitorPostId = latestMonitor.id;
    }

    if (snap.status === "completed" && lastCompletedId !== snap.colonyId) {
      lastCompletedId = snap.colonyId;
      Toast.Show({
        title: "Colony completed",
        description: snap.title || snap.colonyId,
        variant: "success",
        duration: 6,
      });
    }
  }

  /**
   * @param {boolean} [fromPoll]
   */
  async function refresh(fromPoll = false) {
    if (!fromPoll) {
      consecutiveRpcFailures = 0;
    }
    if (disposed) return;
    if (!isServerReady()) {
      scheduleNextPoll();
      return;
    }
    if (!currentDirectory() && !currentSessionId()) {
      scheduleNextPoll();
      return;
    }
    if (refreshInFlight) {
      refreshQueued = true;
      return;
    }
    refreshInFlight = true;
    let lastRefreshFailed = false;
    const mySeq = ++refreshSeq;
    try {
      const dir = currentDirectory();
      const ready = await ensurePluginRpcReady(dir);
      if (mySeq !== refreshSeq) return;
      if (!ready) {
        lastRefreshFailed = true;
        consecutiveRpcFailures += 1;
        if (rpcStatus.state !== "unavailable") {
          rpcStatus = { state: "unavailable" };
          changed.Fire();
          refreshSurfaces();
        }
        return;
      }

      const rawList = await callRpc("listColonies", {});
      if (mySeq !== refreshSeq) return;
      const list = normalizeColonyList(rawList);
      colonies = list;

      if (selectedColonyId && !list.some((s) => s.id === selectedColonyId)) {
        selectedColonyId = null;
        userPinnedColonyId = null;
      }

      const sid = currentSessionId();
      const pinnedId = sid ? userPinnedColonyId : null;
      const viaSession = Boolean(sid) && !pinnedId;
      const snapInput = pinnedId ? { colonyId: pinnedId } : sid ? { sessionId: sid } : {};
      const rawSnap = await callRpc("getColonySnapshot", snapInput);
      if (mySeq !== refreshSeq) return;

      consecutiveRpcFailures = 0;

      if (
        rawSnap &&
        typeof rawSnap === "object" &&
        typeof rawSnap.boardUrl === "string" &&
        rawSnap.boardUrl
      ) {
        // Sticky within a session: never clear to "" from a poll.
        boardUrl = rawSnap.boardUrl;
      }

      const snap = normalizeColonySnapshot(rawSnap);
      const dismissed = sid ? dismissedColonyBySession.get(sid) : undefined;
      if (
        viaSession &&
        snap &&
        dismissed &&
        (dismissed === "*" || dismissed === snap.colonyId) &&
        snap.status !== "running" &&
        snap.status !== "completing"
      ) {
        return;
      }

      let stateChanged = false;
      const sig = snapshotSignature(snap);
      if (sig !== lastSnapshotSignature) {
        lastSnapshotSignature = sig;
        snapshot = snap;
        stateChanged = true;
      }

      // Sticky summon evidence for the session: any non-null session-resolved
      // snapshot means this session is a member of a colony.
      if (viaSession && snap) {
        if (sid && dismissed) {
          dismissedColonyBySession.delete(sid);
        }
        if (sessionColonyId !== snap.colonyId) {
          sessionColonyId = snap.colonyId;
          stateChanged = true;
          schedulePanelStateSync();
        }
      } else if (viaSession && !snap) {
        toastBaselineSeeded = true;
      }

      if (snap && typeof snap.autoAllowShell === "boolean" && autoAllowShell !== snap.autoAllowShell) {
        autoAllowShell = snap.autoAllowShell;
        stateChanged = true;
      }
      if (
        snap &&
        typeof snap.autoSpawnMonitor === "boolean" &&
        autoSpawnMonitor !== snap.autoSpawnMonitor
      ) {
        autoSpawnMonitor = snap.autoSpawnMonitor;
        stateChanged = true;
      }

      if (rpcStatus.state !== "connected") {
        rpcStatus = { state: "connected" };
        stateChanged = true;
      }

      if (stateChanged) {
        changed.Fire();
      }
      refreshSurfaces();

      void callRpc("getRoleConfig", snapInput)
        .then((rawCfg) => {
          applyIfCurrent(mySeq, refreshSeq, () => {
            const cfg = unwrapRpcOutput(rawCfg);
            let cfgChanged = false;
            if (cfg && typeof cfg.autoSpawnVerifier === "boolean") {
              if (autoSpawnVerifier !== cfg.autoSpawnVerifier) {
                autoSpawnVerifier = cfg.autoSpawnVerifier;
                cfgChanged = true;
              }
            }
            if (cfg && typeof cfg.autoSpawnMonitor === "boolean") {
              if (autoSpawnMonitor !== cfg.autoSpawnMonitor) {
                autoSpawnMonitor = cfg.autoSpawnMonitor;
                cfgChanged = true;
              }
            }
            if (cfg && typeof cfg.autoAllowShell === "boolean") {
              if (autoAllowShell !== cfg.autoAllowShell) {
                autoAllowShell = cfg.autoAllowShell;
                cfgChanged = true;
              }
            }
            if (cfgChanged) {
              changed.Fire();
              refreshSurfaces();
            }
          });
        })
        .catch(() => {});

      if (snap) {
        maybeNotify(snap);
      }
    } catch (err) {
      lastRefreshFailed = true;
      if (mySeq !== refreshSeq) return;
      consecutiveRpcFailures += 1;
      const isUnavailable = Boolean(
        err && typeof err === "object" && /** @type {RpcError} */ (err).isUnavailable,
      );
      /** @type {ColonyRpcStatus} */
      const nextStatus = isUnavailable
        ? { state: "unavailable" }
        : { state: "error", message: err instanceof Error ? err.message : String(err) };
      const sameStatus =
        rpcStatus.state === nextStatus.state &&
        (nextStatus.state !== "error" || rpcStatus.message === nextStatus.message);
      if (!sameStatus) {
        rpcStatus = nextStatus;
        changed.Fire();
        refreshSurfaces();
      }
    } finally {
      refreshInFlight = false;
      if (refreshQueued && !disposed && (!lastRefreshFailed || mySeq !== refreshSeq)) {
        refreshQueued = false;
        void refresh(false);
      } else {
        refreshQueued = false;
        scheduleNextPoll();
      }
    }
  }

  /**
   * @param {Session | null | undefined} session
   */
  function handleSessionChange(session) {
    const sid = session && session.id ? session.id : null;
    if (session && session.directory) {
      mountedDirectory = session.directory;
    }
    if (sid !== lastSessionId) {
      refreshSeq += 1;
      lastSessionId = sid;
      clearPanelSyncTimer();
      userPinnedColonyId = null;
      selectedColonyId = null;
      snapshot = null;
      lastSnapshotSignature = snapshotSignature(null);
      sessionColonyId = null;
      boardUrl = "";
      colonies = [];
      resetToastState();
      if (typeof resetEmbed === "function") {
        try {
          resetEmbed();
        } catch {
          // Ignore embed reset errors
        }
      }
      changed.Fire();
      refreshSurfaces();
      refreshTitlebar();
    }
    void refresh();
  }

  /**
   * @param {boolean} [toggleIfVisible]
   * @param {string} [overrideColonyId]
   */
  function openColonyPanel(toggleIfVisible, overrideColonyId) {
    if (!getSettings().sidebarShow) {
      Toast.Show({ title: "Colony side tab is disabled in Colony Board settings." });
      return;
    }
    const sid = currentSessionId();
    if (!sid) {
      Toast.Show({ title: "Open a session first to view the Colony Board." });
      return;
    }
    if (typeof overrideColonyId === "string" && overrideColonyId) {
      if (userPinnedColonyId !== overrideColonyId || selectedColonyId !== overrideColonyId) {
        refreshSeq += 1;
      }
      userPinnedColonyId = overrideColonyId;
      selectedColonyId = overrideColonyId;
      changed.Fire();
      void refresh();
    }
    if (toggleIfVisible && Layout.PanelState(COLONY_PANEL_ID, sid) === "visible") {
      Layout.HidePanel(COLONY_PANEL_ID, { sessionId: sid });
      refreshSurfaces();
      return;
    }
    if (Browser && typeof Browser.Prepare === "function") {
      try {
        Browser.Prepare(15);
      } catch {
        // Ignore prepare errors
      }
    }
    /** @type {ResolvedPanelPane} */
    const pane = getSettings().preferSplitPane ? "split" : "side";
    try {
      Layout.OpenPanel(COLONY_PANEL_ID, { sessionId: sid, pane });
    } catch {
      Layout.OpenPanel(COLONY_PANEL_ID, { sessionId: sid });
    }
    refreshSurfaces();
  }

  /**
   * Extract `http://127.0.0.1:<port>/` origin prefix from `boardUrl` when loopback.
   *
   * @param {string} url
   * @returns {string}
   */
  function extractLoopbackOriginPrefix(url) {
    if (typeof url !== "string" || !url) return "";
    const m = /^(http:\/\/127\.0\.0\.1:\d+)(?:\/|$)/i.exec(url);
    return m ? `${m[1]}/` : "";
  }

  /**
   * Extract an optional `<colonyId>` from `colony://board/<id>` or `?colonyId=<id>`.
   *
   * @param {string} href
   * @returns {string | undefined}
   */
  function extractColonyIdFromHref(href) {
    if (typeof href !== "string" || !href) return undefined;
    const hashIdx = href.indexOf("#");
    const noHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
    const qIdx = noHash.indexOf("?");
    const beforeQuery = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
    const query = qIdx >= 0 ? noHash.slice(qIdx + 1) : "";

    if (query) {
      const parts = query.split("&");
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!part) continue;
        const eq = part.indexOf("=");
        const key = eq >= 0 ? part.slice(0, eq) : part;
        if (key === "colonyId" && eq >= 0) {
          const rawVal = part.slice(eq + 1);
          if (rawVal) {
            try {
              return decodeURIComponent(rawVal.replace(/\+/g, " "));
            } catch {
              return rawVal;
            }
          }
        }
      }
    }

    const pathMatch = /^colony:\/\/board\/([^/?#]+)/i.exec(beforeQuery);
    if (pathMatch && pathMatch[1]) {
      try {
        return decodeURIComponent(pathMatch[1]);
      } catch {
        return pathMatch[1];
      }
    }
    return undefined;
  }

  /**
   * @param {boolean} enabled
   */
  async function setAutoAllowShell(enabled) {
    const next = Boolean(enabled);
    const prev = autoAllowShell;
    autoAllowShell = next;
    changed.Fire();
    refreshSurfaces();
    try {
      const res = await callRpc("setAutoAllowShell", { enabled: next });
      if (res && typeof res.autoAllowShell === "boolean") {
        autoAllowShell = res.autoAllowShell;
        changed.Fire();
        refreshSurfaces();
      }
    } catch (err) {
      autoAllowShell = prev;
      changed.Fire();
      refreshSurfaces();
      Toast.Show({
        title: "Failed to update Auto-allow colony shell",
        description: err instanceof Error ? err.message : String(err),
        variant: "error",
      });
    }
  }

  /**
   * @param {boolean} enabled
   */
  async function setAutoSpawnMonitor(enabled) {
    const next = Boolean(enabled);
    const prev = autoSpawnMonitor;
    autoSpawnMonitor = next;
    changed.Fire();
    refreshSurfaces();
    try {
      const res = await callRpc("setAutoSpawnMonitor", { enabled: next });
      if (res && typeof res.autoSpawnMonitor === "boolean") {
        autoSpawnMonitor = res.autoSpawnMonitor;
        changed.Fire();
        refreshSurfaces();
      }
    } catch (err) {
      autoSpawnMonitor = prev;
      changed.Fire();
      refreshSurfaces();
      Toast.Show({
        title: "Failed to update Auto-spawn monitor",
        description: err instanceof Error ? err.message : String(err),
        variant: "error",
      });
    }
  }

  function openColonySettings() {
    Layout.OpenSettings(COLONY_SETTINGS_PAGE_ID);
  }

  /** @returns {Promise<any>} */
  async function loadRoleConfig() {
    const targetId = selectedColonyId;
    const sid = currentSessionId();
    return callRpc(
      "getRoleConfig",
      targetId ? { colonyId: targetId } : sid ? { sessionId: sid } : {},
    );
  }

  /**
   * @param {string} role
   * @param {string} modelSpec
   * @returns {Promise<any>}
   */
  async function setRoleModel(role, modelSpec) {
    const targetId = selectedColonyId;
    const sid = currentSessionId();
    const res = await callRpc("setRoleModel", {
      role,
      model: modelSpec,
      ...(targetId ? { colonyId: targetId } : {}),
      ...(sid ? { sessionId: sid } : {}),
    });
    void refresh();
    return res;
  }

  /**
   * @param {{ throwOnReject?: boolean }} [opts]
   */
  async function exitColonyModeForCurrentSession(opts) {
    const sid = currentSessionId();
    if (!sid) return;
    const activeId = sessionColonyId || (snapshot && snapshot.colonyId) || "";
    let rejectedError = "";
    // Genuine already-ended evidence only: complete recognized messages in
    // which the colony itself is reported absent/ended. Generic transport
    // text (RPC method/plugin not found — note the plugin id
    // local.opencode-colony contains a word-boundary "colony" — bare HTTP
    // 404, "RPC request already completed", incidental "file not found")
    // must not masquerade as colony end.
    let exitConfirmed = false;
    let exitedColonyId = activeId;
    let responseColonyMismatch = false;
    /**
     * @param {string} text
     * @param {string} targetId
     * @returns {boolean}
     */
    const isAlreadyEndedMessage = (text, targetId) => {
      const trimmed = text.trim();
      // Quoted missing-colony recognition requires the targeted ID when
      // one is known; with no target (pending snapshot) it never matches,
      // so plugin-qualified or unrelated quoted IDs cannot dismiss.
      const quoted =
        Boolean(targetId) &&
        new RegExp(`^colony\\s+'${targetId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'\\s+not found\\.?$`, "i").test(trimmed);
      return quoted || /^(this\s+)?colony\s+(already\s+)?(ended|completed)\.?$/i.test(trimmed);
    };
    try {
      const res = await callRpc("completeColony", {
        colonyId: activeId,
        exitSession: true,
        callerSessionId: sid,
        sessionId: sid,
        summary: "Exited Colony mode",
      });
      if (res && typeof res.colony_id === "string" && res.colony_id) {
        if (activeId && res.colony_id !== activeId) responseColonyMismatch = true;
        exitedColonyId = res.colony_id;
      }
      const error = res && typeof res.error === "string" ? res.error : "";
      const alreadyEnded = isAlreadyEndedMessage(error, activeId);
      const resStatus = res && typeof res.status === "string" ? res.status : "";
      // Confirmation/rejection evidence comes from the response itself.
      // Snapshot status never confirms exit: genuine completeColony
      // responses always carry res.status, and a locally completed
      // snapshot must not override an explicit server rejection.
      const explicitNonterminal = resStatus === "running" || resStatus === "completing";
      const resTerminal = resStatus === "completed" || resStatus === "interrupted";
      // Explicit ok:false rejects by default — including status-less
      // responses while the initial snapshot is still pending — unless a
      // terminal response status or genuine already-ended evidence
      // establishes that shutdown actually happened. An explicit
      // nonterminal response status takes precedence over error text.
      if (res && res.ok === false && !resTerminal && (explicitNonterminal || !alreadyEnded)) {
        rejectedError = error || "Failed to stop colony.";
      } else if (
        res &&
        res.ok === true &&
        !resTerminal &&
        resStatus !== "exited" &&
        (explicitNonterminal || !alreadyEnded)
      ) {
        // Malformed/empty successful envelopes establish nothing.
        rejectedError = error || "Could not confirm colony shutdown.";
      }
      if (!rejectedError && res) {
        if (res.ok === true && (resTerminal || resStatus === "exited")) {
          exitConfirmed = true;
        } else if (res.ok === false && ((res.partial === true && resTerminal) || alreadyEnded)) {
          exitConfirmed = true;
        }
      }
    } catch (err) {
      // Transport failure leaves completion uncertain: preserve the UI and
      // report the error instead of claiming a successful exit, unless the
      // colony is known to have already ended.
      const message = err instanceof Error ? err.message : "";
      if (isAlreadyEndedMessage(message, activeId)) {
        exitConfirmed = true;
      } else {
        rejectedError = message || "Could not confirm colony shutdown.";
      }
    }
    // The session changed while the RPC was in flight: do not mutate the
    // new session's UI based on the old session's outcome.
    if (currentSessionId() !== sid) return;
    // Same session, replacement colony: a delayed exit for colony A must
    // not clear or dismiss colony B, which may have started in this
    // session while A's completion was in flight.
    const currentColonyId = sessionColonyId || (snapshot && snapshot.colonyId) || "";
    // A response naming a different colony than the targeted one is a
    // mismatched response (reject with an error), distinct from a genuine
    // same-session replacement (silent return below).
    if (responseColonyMismatch && !rejectedError) {
      rejectedError = "Could not confirm colony shutdown.";
    }
    if (currentColonyId && exitedColonyId !== currentColonyId && !responseColonyMismatch) return;
    if (!rejectedError && !exitConfirmed) {
      // Absent/malformed payloads (null envelopes, bare objects without a
      // schema ok/status) establish nothing about shutdown.
      rejectedError = "Could not confirm colony shutdown.";
    }
    if (rejectedError) {
      if (opts && opts.throwOnReject) {
        throw new Error(rejectedError);
      }
      Toast.Show({
        title: "Could not exit Colony mode",
        description: rejectedError,
        variant: "error",
      });
      return;
    }
    clearColonyUiForSession(sid, exitedColonyId);
    Toast.Show({
      title: "Exited Colony mode",
      description: "Colony UI removed for this session. Back to the original composer.",
    });
  }

  function getRpcErrorMessage() {
    if (rpcStatus.state === "unavailable") {
      return "Server plugin (local.opencode-colony) is not loaded for this workspace.";
    }
    if (rpcStatus.state === "error") {
      return rpcStatus.message || "RPC error";
    }
    return undefined;
  }

  const modelPicker = registerModelPicker({ ctx, changed });

  const onboardingDialog = registerOnboardingDialog({
    ctx,
    Dialog,
    Toast,
    changed,
    modelPicker,
    loadRoleConfig,
    getAutoAllowShell: () => autoAllowShell,
    onToggleAutoAllowShell: setAutoAllowShell,
    onApplyModels: async (/** @type {Record<string, string | undefined>} */ selections) => {
      /** @type {string[]} */
      const errors = [];
      for (const role of ["coordinator", "worker", "verifier", "monitor"]) {
        const model = selections[role];
        if (!model) continue;
        const res = await setRoleModel(role, model);
        if (!res || !res.ok) {
          errors.push(`${role}: ${(res && res.error) || "failed"}`);
        }
      }
      void refresh();
      return { ok: errors.length === 0, errors };
    },
    onComplete: () => {
      updateSetting("onboardingComplete", true);
      Dialog.Close();
    },
    onSkip: () => {
      updateSetting("onboardingComplete", true);
      Dialog.Close();
    },
  });

  const controlDialog = registerControlDialog({
    ctx,
    Dialog,
    Toast,
    changed,
    modelPicker,
    getState: () => {
      const counts = computeCounts(snapshot);
      return {
        snapshot,
        counts,
        isBuzzing: isColonyBuzzing(snapshot, counts),
        autoAllowShell,
      };
    },
    loadRoleConfig,
    onSetRoleModel: setRoleModel,
    onToggleAutoAllowShell: setAutoAllowShell,
    onOpenBoard: () => openColonyPanel(false),
    onOpenSetupWizard: () => {
      Dialog.Close();
      onboardingDialog.open();
    },
    onCompleteColony: async (/** @type {string} */ colonyId) => {
      const sid = currentSessionId();
      const res = await callRpc("completeColony", {
        colonyId,
        ...(sid ? { callerSessionId: sid } : {}),
      });
      if (!res || !res.ok) {
        throw new Error((res && res.error) || "Failed to complete colony.");
      }
      await refresh();
    },
    onExitColonyMode: () => exitColonyModeForCurrentSession({ throwOnReject: true }),
  });

  const uninstallDialog = registerUninstallDialog({
    ctx,
    Dialog,
    Toast,
    changed,
    loadPlan: () => callRpc("previewUninstall", {}, 30),
    onExecute: (
      /** @type {Record<string, boolean>} */ categories,
      /** @type {string} */ confirmationNonce,
    ) => callRpc("executeUninstall", { categories, confirmationNonce }, 120),
    onResetGuiStore: () => {
      settingsStore.Set(DEFAULT_COLONY_SETTINGS);
      changed.Fire();
      refreshSurfaces();
    },
  });

  const panelResult = registerColonyPanel({
    ctx,
    Embeds,
    Browser,
    Theme,
    Tabs,
    Layout,
    System,
    Dialog,
    Toast,
    changed,
    getState: () => ({
      activeForThisSession: activeForThisSession(),
      sidebarShow: getSettings().sidebarShow,
      snapshot,
      colonies,
      selectedColonyId,
      boardUrl,
      rpcError: getRpcErrorMessage(),
      serverId: Servers.Current() || undefined,
      sessionId: currentSessionId() || undefined,
    }),
    onSelectColony: (/** @type {string} */ id) => {
      refreshSeq += 1;
      userPinnedColonyId = id;
      selectedColonyId = id;
      changed.Fire();
      void refresh();
    },
    onRefresh: () => {
      refreshSurfaces();
      void refresh();
    },
    onCompleteColony: async (/** @type {string} */ colonyId) => {
      const sid = currentSessionId();
      const res = await callRpc("completeColony", {
        colonyId,
        ...(sid ? { callerSessionId: sid } : {}),
      });
      if (!res || !res.ok) {
        throw new Error((res && res.error) || "Failed to complete colony.");
      }
      await refresh();
    },
    onExitColonyMode: exitColonyModeForCurrentSession,
    onOpenSettings: openColonySettings,
  });
  panelContrib = panelResult.panelContrib;
  resetEmbed = panelResult.resetEmbed;

  settingsContrib = registerColonySettings({
    ctx,
    changed,
    getState: () => ({
      settings: getSettings(),
      rpcStatus,
      colonyCount: colonies.length,
      autoSpawnVerifier,
      autoSpawnMonitor,
      autoAllowShell,
    }),
    updateSetting,
    onToggleAutoSpawnVerifier: async (enabled) => {
      const prev = autoSpawnVerifier;
      autoSpawnVerifier = enabled;
      changed.Fire();
      refreshSurfaces();
      try {
        const res = await callRpc("setAutoSpawnVerifier", { enabled });
        if (res && typeof res.autoSpawnVerifier === "boolean") {
          autoSpawnVerifier = res.autoSpawnVerifier;
          changed.Fire();
          refreshSurfaces();
        }
      } catch (err) {
        autoSpawnVerifier = prev;
        changed.Fire();
        refreshSurfaces();
        Toast.Show({
          title: "Failed to update Auto-spawn verifier",
          description: err instanceof Error ? err.message : String(err),
          variant: "error",
        });
      }
    },
    onToggleAutoSpawnMonitor: setAutoSpawnMonitor,
    onToggleAutoAllowShell: setAutoAllowShell,
    onRefresh: () => {
      refreshSurfaces();
      void refresh();
    },
    onOpenSetupWizard: () => onboardingDialog.open(),
    onOpenPanel: () => openColonyPanel(false),
    onOpenUninstall: () => uninstallDialog.open(),
  }).settingsContrib;

  titlebarContrib = ctx.AddTitlebarItem({
    id: "colony-open",
    alwaysInTitlebar: true,
    show() {
      const s = getSettings();
      if (!s.pillbarShow) return undefined;
      const sid = currentSessionId();
      const sessionActive = activeForThisSession() && !isNonSessionRoute();
      // Desktop's native TitlebarItem pill stays collapsed to an icon circle until
      // hovered/focused or `pressed` (`titlebar_pill.rs`: open = hovered || active || focused,
      // active = popover_open || pressed). The colony status pill carries live counts and should
      // read without a hover, so keep it expanded whenever it is shown.
      if (!sessionActive) {
        if (!s.showWhenIdle) return undefined;
        if (sid && dismissedColonyBySession.has(sid)) return undefined;
        return {
          icon: "colony",
          label: "Colony: Idle",
          title: "Open Colony Control",
          pressed: true,
        };
      }
      const c = computeCounts(snapshot);
      const warn = c.paused ? " · Paused" : c.stalled ? " · Stalled" : "";
      const buzzing = isColonyBuzzing(snapshot, c);
      const label = buzzing
        ? `Colony: Buzzing (${c.active} active · ${c.posts} posts)${warn}`
        : snapshot
          ? `Colony: Dozing (${c.posts} posts)${warn}`
          : "Colony: Dozing";
      const title = c.paused
        ? `${label} — paused on quota; click to open Colony Board`
        : c.stalled
          ? `${label} — stalled; click to open Colony Board`
          : `${label} — click to open Colony Board`;
      return {
        icon: "colony",
        label,
        title,
        pressed: true,
      };
    },
    run() {
      if (activeForThisSession() && !isNonSessionRoute()) {
        openColonyPanel(true);
      } else {
        controlDialog.open();
      }
    },
  });

  composerPillContrib = ctx.AddComposerPill({
    id: "colony-composer-pill",
    show(props) {
      if (props.directory) {
        mountedDirectory = props.directory;
      }
      if (!activeForThisSession()) return undefined;
      if (!getSettings().composerPill) return undefined;
      return deriveComposerPill(snapshot);
    },
    run() {
      controlDialog.open();
    },
  });

  shellPolicyPillContrib = ctx.AddComposerPill({
    id: "colony-shell-policy-pill",
    order: 2,
    show(props) {
      if (props.directory) {
        mountedDirectory = props.directory;
      }
      if (!activeForThisSession()) return undefined;
      if (!getSettings().composerPill) return undefined;
      return {
        icon: "shield",
        label: autoAllowShell ? "Shell: Turbo" : "Shell: Ask",
        ...(autoAllowShell ? { tone: /** @type {Tone} */ ("accent") } : {}),
        title: "Colony worker shell approval policy (scoped to this workspace)",
        rows: [
          {
            id: "ask",
            label: autoAllowShell
              ? "Ask before shell commands"
              : "Ask before shell commands (Active)",
            icon: "shield",
            run: () => {
              void setAutoAllowShell(false);
            },
          },
          {
            id: "turbo",
            label: autoAllowShell
              ? "Turbo — Auto-allow colony shell (Active)"
              : "Turbo — Auto-allow colony shell (This workspace)",
            icon: "shield",
            tone: "accent",
            run: () => {
              void setAutoAllowShell(true);
            },
          },
        ],
      };
    },
  });

  if (typeof ctx.AddLinkHandler === "function") {
    ctx.AddLinkHandler({
      id: "colony-board-link",
      priority: 100,
      match(link) {
        if (!link || typeof link.href !== "string") return false;
        if (/^colony:\/\/board(?:\/|$|\?)/i.test(link.href)) return true;
        const originPrefix = extractLoopbackOriginPrefix(boardUrl);
        if (originPrefix) {
          const lowerHref = link.href.toLowerCase();
          const lowerPrefix = originPrefix.toLowerCase();
          if (
            lowerHref.startsWith(lowerPrefix) ||
            lowerHref === lowerPrefix.slice(0, -1)
          ) {
            return true;
          }
        }
        return false;
      },
      exists() {
        return true;
      },
      open(link) {
        const extractedId = link && typeof link.href === "string"
          ? extractColonyIdFromHref(link.href)
          : undefined;
        openColonyPanel(false, extractedId);
      },
    });
  }

  messageFooterContrib = ctx.AddSlot({
    id: "colony-open-board-link",
    at: "session.message.footer",
    render(view, props) {
      if (!activeForThisSession()) return null;
      if (!props || !props.completed) return null;
      if (props.sessionId !== currentSessionId()) return null;
      if (Timeline && typeof Timeline.Turns === "function") {
        const turns = Timeline.Turns(props.sessionId);
        if (Array.isArray(turns) && turns.length > 0) {
          let lastAssistantId = "";
          for (let i = turns.length - 1; i >= 0; i--) {
            const t = turns[i];
            if (t && t.role === "assistant" && t.messageId) {
              lastAssistantId = t.messageId;
              break;
            }
          }
          if (lastAssistantId && props.messageId !== lastAssistantId) {
            return null;
          }
        }
      }
      return ui.button({
        key: "colony-chat-open-board-" + props.messageId,
        icon: "colony",
        text: "Open Colony Board",
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => openColonyPanel(false)),
      });
    },
  });

  bottomSlotContrib = ctx.AddSlot({
    id: "bottom-strip",
    at: "window.bottom",
    render(view) {
      if (!activeForThisSession()) return null;
      const s = getSettings();
      if (!s.bottomStrip) return null;
      const sid = currentSessionId();
      const sideVisible = sid ? Layout.PanelState(COLONY_PANEL_ID, sid) === "visible" : false;
      if (sideVisible && !s.withSidePanel) return null;
      const c = computeCounts(snapshot);
      const label = `Colony: ${(snapshot && snapshot.title) || "Idle"} · ${c.active} active · ${c.waiting} waiting · ${c.posts} posts`;
      return ui.row(
        {
          key: "colony-bottom-strip",
          w: "full",
          px: 12,
          py: 4,
          align: "center",
          justify: "between",
          gap: 8,
          fill: "surface-1",
          hover: "surface-hover",
          onPress: view.Handler(() => openColonyPanel(true)),
        },
        [
          ui.text(label, { size: 12, color: "text-base", truncate: true }),
          c.paused || c.stalled
            ? ui.text(c.paused ? "Paused on quota" : "Stalled", {
                size: 12,
                weight: "medium",
                color: c.paused ? "status-danger" : "status-warning",
              })
            : null,
        ],
      );
    },
  });

  menuContrib = ctx.AddMenuItem({
    menu: "session.panel",
    id: "open-colony",
    title: "Colony",
    icon: "colony",
    description: "Open live Colony Board",
    when: () => activeForThisSession(),
    opened: (sid) => Layout.PanelState(COLONY_PANEL_ID, sid) !== "closed",
    run: () => openColonyPanel(false),
  });

  messageMenuContrib = ctx.AddMenuItem({
    menu: "session.message",
    id: "open-colony-board",
    title: "Open Colony Board",
    icon: "colony",
    when: () => activeForThisSession(),
    run: () => openColonyPanel(false),
  });

  ctx.AddCommand({
    id: "open",
    title: "Open Colony Board",
    description: "Open or close the live Antigravity-style Colony Board side panel",
    group: "Colony",
    section: "navigation",
    bind: "mod+shift+s",
    slash: { name: "colony-board" },
    run: () => openColonyPanel(true),
  });

  ctx.AddCommand({
    id: "settings",
    title: "Colony Board Settings",
    description: "Configure Colony Board surfaces and notifications",
    group: "Colony",
    section: "general",
    run: () => openColonySettings(),
  });

  ctx.AddCommand({
    id: "setup-models",
    title: "Colony Model Setup Wizard",
    description: "Choose recommended or manual models for Colony roles",
    group: "Colony",
    section: "model",
    run: () => onboardingDialog.open(),
  });

  ctx.AddCommand({
    id: "exit-session",
    title: "Exit Colony Mode (Current Session)",
    description: "Stop active colony and remove all Colony UI from the current session",
    group: "Colony",
    section: "general",
    run: () => {
      void exitColonyModeForCurrentSession();
    },
  });

  ctx.AddCommand({
    id: "uninstall",
    title: "Uninstall Colony Plugin",
    description: "Open the Colony removal checklist and completely uninstall Colony Runtime",
    group: "Colony",
    section: "general",
    run: () => uninstallDialog.open(),
  });

  Server.OnEvent("rpc.local.opencode-colony.changed").Connect((event) => {
    const ev = unwrapRpcEventData(event);
    if (ev && ev.reason === "session_exited") {
      const sid = currentSessionId();
      if (!ev.handle || ev.handle === sid) {
        // Identity protection: a delayed exit event for colony A must not
        // clear a replacement colony B now active in this session.
        const currentColony =
          (typeof sessionColonyId === "string" && sessionColonyId) ||
          (snapshot && snapshot.colonyId) ||
          "";
        if (!currentColony || ev.colonyId === currentColony) {
          clearColonyUiForSession(sid, ev.colonyId);
          return;
        }
      }
    }
    void refresh();
  });

  Server.OnEvent("plugin.updated").Connect(() => {
    readyRpcDirs.clear();
    consecutiveRpcFailures = 0;
    void refresh(false);
    refreshTitlebar();
  });

  Server.OnEvent("session.tool.success").Connect(() => {
    void refresh();
  });

  Server.Connected.Connect((up) => {
    if (!up) {
      readyRpcDirs.clear();
    } else {
      void refresh();
      refreshTitlebar();
    }
  });

  Sessions.RoutedChanged.Connect((session) => {
    handleSessionChange(session);
  });

  if (Tabs && Tabs.Changed) {
    Tabs.Changed.Connect(() => {
      refreshSurfaces();
      refreshTitlebar();
    });
  }

  if (Timeline && Timeline.Changed) {
    Timeline.Changed.Connect(() => {
      if (messageFooterContrib) messageFooterContrib.Refresh();
    });
  }

  if (App && App.RouteChanged) {
    App.RouteChanged.Connect(() => {
      const routed = Sessions.Routed();
      const nextSid = routed && routed.id ? routed.id : null;
      if (nextSid !== lastSessionId) {
        handleSessionChange(routed);
      }
      refreshSurfaces();
      refreshTitlebar();
    });
  }

  ctx.Disposing.Connect(() => {
    disposed = true;
    for (const timer of titlebarRetryTimers) {
      clearTimeout(timer);
    }
    titlebarRetryTimers.length = 0;
    clearPanelSyncTimer();
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  });

  handleSessionChange(Sessions.Routed());
  scheduleTitlebarRefreshRetries();
});
