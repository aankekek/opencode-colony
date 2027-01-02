// @ts-check
"use strict";

const ui = require("@opencode/ui");
const { computeCounts, shortModelLabel } = require("./state.js");

/**
 * Safely build or update query parameters on `base` without relying on `new URL(...)`.
 *
 * @param {string} base
 * @param {string} colonyId
 * @param {string} sessionId
 * @param {number} nonce
 * @param {boolean} [embedded]
 * @returns {string}
 */
function buildBoardUrl(base, colonyId, sessionId, nonce, embedded) {
  if (!base) return "";

  const hashIdx = base.indexOf("#");
  const hash = hashIdx >= 0 ? base.slice(hashIdx) : "";
  const withoutHash = hashIdx >= 0 ? base.slice(0, hashIdx) : base;

  const qIdx = withoutHash.indexOf("?");
  const path = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const rawQuery = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : "";

  /** @type {Array<{ key: string, encoded: string }>} */
  const params = [];
  if (rawQuery) {
    const parts = rawQuery.split("&");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      const eqIdx = part.indexOf("=");
      const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey.replace(/\+/g, " "));
      } catch {
        // Keep raw key if malformed percent encoding
      }
      if (
        decodedKey === "colonyId" ||
        decodedKey === "conversationId" ||
        decodedKey === "_r" ||
        decodedKey === "embedded"
      ) {
        continue;
      }
      params.push({ key: decodedKey, encoded: part });
    }
  }

  if (colonyId) {
    params.push({
      key: "colonyId",
      encoded: "colonyId=" + encodeURIComponent(colonyId),
    });
  }
  if (sessionId) {
    params.push({
      key: "conversationId",
      encoded: "conversationId=" + encodeURIComponent(sessionId),
    });
  }
  if (nonce > 0) {
    params.push({
      key: "_r",
      encoded: "_r=" + encodeURIComponent(String(nonce)),
    });
  }
  if (embedded === true) {
    params.push({
      key: "embedded",
      encoded: "embedded=1",
    });
  }

  if (params.length === 0) return path + hash;
  const query = params.map((p) => p.encoded).join("&");
  return path + "?" + query + hash;
}

/**
 * Format a member state into a `ui.badge` semantic variant.
 *
 * @param {string | undefined} state
 * @returns {"success" | "warning" | "danger" | "accent" | "neutral"}
 */
function memberBadgeVariant(state) {
  const s = String(state || "").toLowerCase();
  if (s === "working" || s === "active" || s === "running") return "success";
  if (s === "waiting" || s === "idle" || s === "paused") return "warning";
  if (s === "failed" || s === "error" || s === "blocked") return "danger";
  if (s === "done" || s === "completed") return "accent";
  return "neutral";
}

/**
 * Format a colony status into a `ui.badge` semantic variant.
 *
 * @param {string | undefined} status
 * @returns {"success" | "warning" | "danger" | "neutral"}
 */
function colonyBadgeVariant(status) {
  const s = String(status || "").toLowerCase();
  if (s === "running" || s === "active") return "success";
  if (s === "paused" || s === "waiting") return "warning";
  if (s === "failed" || s === "error") return "danger";
  return "neutral";
}

/**
 * @typedef {object} ColonyPanelState
 * @property {boolean} activeForThisSession
 * @property {boolean} sidebarShow
 * @property {import("./state.js").ColonySnapshot | null} snapshot
 * @property {import("./state.js").ColonySummary[]} colonies
 * @property {string | null} selectedColonyId
 * @property {string} boardUrl
 * @property {string | undefined} [rpcError]
 * @property {string | null | undefined} [serverId]
 * @property {string | null | undefined} [sessionId]
 */

/**
 * @typedef {object} RegisterColonyPanelDeps
 * @property {WindowContext} ctx
 * @property {EmbedsService} Embeds
 * @property {BrowserService} Browser
 * @property {ThemeService} Theme
 * @property {TabsService} Tabs
 * @property {LayoutService} [Layout]
 * @property {SystemService} System
 * @property {DialogService} Dialog
 * @property {ToastService} Toast
 * @property {ScriptSignal<[]>} changed
 * @property {() => ColonyPanelState} getState
 * @property {(id: string) => void} onSelectColony
 * @property {() => void} onRefresh
 * @property {(colonyId: string) => Promise<void>} onCompleteColony
 * @property {() => Promise<void>} [onExitColonyMode]
 * @property {() => void} [onOpenSettings]
 */

/**
 * Register the Colony side panel with an embedded web board and native Rune fallback.
 *
 * @param {RegisterColonyPanelDeps} deps
 * @returns {{ panelContrib: Contribution, resetEmbed: () => void }}
 */
function registerColonyPanel(deps) {
  const {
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
    getState,
    onSelectColony,
    onRefresh,
    onCompleteColony,
    onExitColonyMode,
    onOpenSettings,
  } = deps;

  /** @type {Contribution | null} */
  let panelContrib = null;
  /** @type {string | null} */
  let embedId = null;
  /** @type {string | null} */
  let loadedEmbedId = null;
  let loadedBoardKey = "";
  let loadedRetentionScopeKey = "";
  let creating = false;
  let createGen = 0;
  let lastNavUrl = "";
  let reloadNonce = 0;
  let preferNative = false;
  let expanded = false;
  let savedSideWidth = 480;
  /** @type {string | null} */
  let embedError = null;
  let disposed = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let coldStartTimer = null;
  let coldStartRetried = false;
  let coldStartWaitStartedAt = 0;
  let coldStartScopeKey = "";
  let coldStartNavScopeKey = "";
  // Loading evidence observed for a newly switched scope before its first
  // panel navigation. The watchdog waits out the loading grace from this
  // observation before issuing the deferred first navigation, so a host that
  // is already loading the un-navigated board cannot be mistaken for an
  // already-issued panel load or consume the single recovery attempt.
  let coldStartLoadingBeforeNavAt = 0;
  // Source of the current panel navigation ("refresh", "deferred-first", ...).
  let coldStartNavSource = "";
  // Deferred first navigation issued by the watchdog: it starts the load
  // without consuming the single recovery attempt. Stale-ready hosts stay in
  // this state until loading evidence arrives.
  let coldStartAwaitingLoad = false;
  let coldStartDeferredFirst = false;
  let coldStartSawLoading = false;
  // An intervening board switch happened; a ready document retained across it
  // must be revalidated against live state before it can qualify again.
  let coldStartSwitched = false;
  // Manual Refresh requested a fresh load on its next navigation.
  let refreshNavPending = false;
  const COLD_START_WATCHDOG_MS = 1800;
  const COLD_START_LOADING_GRACE_MS = 6000;

  function notifyPanelChanged() {
    changed.Fire();
    if (panelContrib && typeof panelContrib.Refresh === "function") {
      panelContrib.Refresh();
    }
  }

  function clearColdStartTimer() {
    if (coldStartTimer) {
      clearTimeout(coldStartTimer);
      coldStartTimer = null;
    }
  }

  function resetColdStartCycleState() {
    clearColdStartTimer();
    coldStartRetried = false;
    coldStartWaitStartedAt = 0;
    coldStartNavScopeKey = "";
    coldStartLoadingBeforeNavAt = 0;
    coldStartAwaitingLoad = false;
    coldStartDeferredFirst = false;
    coldStartSawLoading = false;
    coldStartNavSource = "";
    // A pending manual Refresh belongs to the load cycle being discarded.
    refreshNavPending = false;
  }

  function resetColdStartState() {
    resetColdStartCycleState();
    coldStartScopeKey = "";
    coldStartSwitched = false;
  }

  /**
   * Start a fresh cold-load cycle for the current scope. Resets the single
   * recovery attempt and anchors the loading grace to this navigation.
   *
   * @param {string} scopeKey
   * @param {string} source
   * @param {{ anchor?: boolean, sawLoading?: boolean, awaitingLoad?: boolean, deferredFirst?: boolean }} [options]
   */
  function startColdStartLoad(scopeKey, source, options) {
    const opts = options || {};
    clearColdStartTimer();
    coldStartRetried = false;
    coldStartWaitStartedAt = opts.anchor === false ? 0 : Date.now();
    coldStartNavScopeKey = scopeKey || "";
    coldStartLoadingBeforeNavAt = 0;
    coldStartAwaitingLoad = Boolean(opts.awaitingLoad);
    coldStartDeferredFirst = Boolean(opts.deferredFirst);
    coldStartSawLoading = Boolean(opts.sawLoading);
    coldStartSwitched = false;
    coldStartNavSource = source;
    refreshNavPending = false;
  }

  /**
   * Record a panel-issued navigation that continues the current load (for
   * example a same-board token/URL refresh) without resetting its attempt.
   *
   * @param {string} source
   */
  function recordPanelNavigation(source) {
    coldStartNavSource = source;
  }

  function clearLoadedEmbedState() {
    loadedEmbedId = null;
    loadedBoardKey = "";
    loadedRetentionScopeKey = "";
  }

  /**
   * Drop eligibility to keep an already-mounted embed shown across a reload.
   * The last loaded board key is kept as conservative switch evidence for
   * hosts that omit the colonyId from their reported URL.
   */
  function invalidateLoadedRetention() {
    loadedRetentionScopeKey = "";
  }

  /**
   * Identity of one watchdog scope: the active embed plus the selected
   * colony/board (token and reload query params excluded).
   *
   * @param {string | null | undefined} id
   * @param {string} boardKey
   * @returns {string}
   */
  function coldStartScopeKeyFor(id, boardKey) {
    return id && boardKey ? String(id) + "|" + String(boardKey) : "";
  }

  /**
   * Scope the single-shot recovery attempt and loading-grace clock to the
   * selected board identity. Switching colony/board resets both for the new
   * board; renders or token refreshes for the same board leave them intact.
   *
   * @param {string | null | undefined} id
   * @param {string} scopeBoardKey
   * @returns {boolean} Whether the scope changed.
   */
  function syncColdStartScope(id, scopeBoardKey) {
    const key = coldStartScopeKeyFor(id, scopeBoardKey);
    if (key === coldStartScopeKey) return false;
    resetColdStartCycleState();
    coldStartScopeKey = key;
    coldStartSwitched = true;
    // An intervening board switch invalidates any retained mount eligibility,
    // so returning to a previous board cannot reuse its old retained identity
    // to skip live-state revalidation.
    invalidateLoadedRetention();
    return true;
  }

  /**
   * @param {string | undefined | null} u
   * @returns {boolean}
   */
  function isLoopbackBoardUrl(u) {
    return (
      typeof u === "string" &&
      /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:[\/?#]|$)/i.test(u)
    );
  }

  /**
   * Origin plus path of a board URL, with query and hash removed. An empty path
   * is normalized to "/" so a host-normalized document URL compares equal to a
   * slash-less configured board base URL.
   *
   * @param {string | undefined | null} u
   * @returns {string}
   */
  function originPathOf(u) {
    const raw = typeof u === "string" ? u : "";
    const hashIdx = raw.indexOf("#");
    const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
    const qIdx = withoutHash.indexOf("?");
    const base = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
    const schemeIdx = base.indexOf("://");
    if (schemeIdx >= 0 && base.indexOf("/", schemeIdx + 3) < 0) {
      return base + "/";
    }
    return base;
  }

  /**
   * Board identity used to decide whether a retained embed still belongs to
   * the selected colony/board (token and reload query params excluded).
   *
   * @param {string} colonyId
   * @param {string} baseUrl
   * @returns {string}
   */
  function boardIdentityKey(colonyId, baseUrl) {
    return String(colonyId || "") + "|" + originPathOf(baseUrl);
  }

  /**
   * @param {string | undefined | null} url
   * @returns {string | null}
   */
  function colonyIdFromUrl(url) {
    if (typeof url !== "string" || !url) return null;
    const hashIdx = url.indexOf("#");
    const withoutHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
    const qIdx = withoutHash.indexOf("?");
    if (qIdx < 0) return null;
    const parts = withoutHash.slice(qIdx + 1).split("&");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      const eqIdx = part.indexOf("=");
      const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
      let key = rawKey;
      try {
        key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      } catch {
        // Keep raw key if malformed percent encoding
      }
      if (key !== "colonyId") continue;
      const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : "";
      try {
        return decodeURIComponent(rawVal.replace(/\+/g, " "));
      } catch {
        return rawVal;
      }
    }
    return null;
  }

  /**
   * @param {{ loading?: boolean, status?: string, url?: string }} live
   * @returns {boolean}
   */
  function isBoardTransitionEvidence(live) {
    if (live.loading || live.status === "loading") return true;
    return !isLoopbackBoardUrl(live.url);
  }

  /**
   * Whether a live ready embed can be trusted as the document for the selected
   * colony/board rather than a stale document from the previous colony.
   *
   * @param {{ loading?: boolean, status?: string, url?: string }} live
   * @param {string} colonyId
   * @param {string} boardKey
   * @param {string} baseUrl
   * @returns {boolean}
   */
  function liveReadyMatchesBoard(live, colonyId, boardKey, baseUrl) {
    if (!isLoopbackBoardUrl(live.url)) return false;
    if (originPathOf(live.url) !== originPathOf(baseUrl)) return false;
    const liveColony = colonyIdFromUrl(live.url);
    if (liveColony !== null) {
      return liveColony === String(colonyId || "");
    }
    const switchingBoard = Boolean(loadedEmbedId && loadedBoardKey && loadedBoardKey !== boardKey);
    return !switchingBoard;
  }

  /**
   * Whether a live in-flight reload/navigation still belongs to the selected
   * board: same loopback origin/path and matching colony when exposed. A
   * loading/about:blank or foreign document is never valid retention evidence.
   *
   * @param {{ loading?: boolean, status?: string, url?: string }} live
   * @param {string} colonyId
   * @param {string} baseUrl
   * @returns {boolean}
   */
  function liveInFlightMatchesBoard(live, colonyId, baseUrl) {
    if (!(live.loading || live.status === "loading")) return false;
    if (!isLoopbackBoardUrl(live.url)) return false;
    if (originPathOf(live.url) !== originPathOf(baseUrl)) return false;
    const liveColony = colonyIdFromUrl(live.url);
    if (liveColony !== null) {
      return liveColony === String(colonyId || "");
    }
    return true;
  }

  /**
   * @param {{ loading?: boolean, status?: string, url?: string } | null | undefined} live
   * @returns {boolean}
   */
  function isColdLoadingLive(live) {
    return Boolean(live && (live.loading || live.status === "loading"));
  }

  /**
   * Scope identity for the selected board. When there is no explicit colony
   * selection the snapshot colony identity can flap absent<->present for the
   * same board path, so the scope only tracks origin/path there.
   *
   * @param {{ selectedColonyId?: string | null } | null | undefined} st
   * @param {string} baseUrl
   * @returns {string}
   */
  function scopeIdentityFor(st, baseUrl) {
    if (st && st.selectedColonyId != null) {
      return boardIdentityKey(st.selectedColonyId, baseUrl);
    }
    return "path:" + originPathOf(baseUrl);
  }

  /**
   * Selected board identity for the active colony at call time.
   *
   * @returns {{ colonyId: string, baseUrl: string, boardKey: string, scopeBoardKey: string }}
   */
  function currentSelectedBoard() {
    const st = getState();
    const snap = st.snapshot;
    const colonyId = st.selectedColonyId != null ? st.selectedColonyId : snap ? snap.colonyId : "";
    const baseUrl = (snap && snap.boardUrl) || st.boardUrl || "";
    return {
      colonyId,
      baseUrl,
      boardKey: boardIdentityKey(colonyId, baseUrl),
      scopeBoardKey: scopeIdentityFor(st, baseUrl),
    };
  }

  /**
   * Embed URL for the currently selected board at call time. Used by the
   * watchdog so recovery never navigates to a cached previous-colony URL.
   *
   * @returns {string}
   */
  function currentEmbedUrl() {
    const st = getState();
    const snap = st.snapshot;
    const colonyId = st.selectedColonyId != null ? st.selectedColonyId : snap ? snap.colonyId : "";
    const baseUrl = (snap && snap.boardUrl) || st.boardUrl || "";
    if (!baseUrl) return "";
    return buildBoardUrl(baseUrl, colonyId, st.sessionId || "", reloadNonce, true);
  }

  /**
   * Single-shot cold-start watchdog to recover from an initial blank embed load.
   *
   * @param {string} id
   * @param {number} [delayMs]
   */
  function scheduleColdStartWatchdog(id, delayMs) {
    clearColdStartTimer();
    if (disposed) return;
    const selectedBoard = currentSelectedBoard();
    syncColdStartScope(id, selectedBoard.scopeBoardKey);
    if (coldStartRetried) return;
    const scopeKey = coldStartScopeKeyFor(id, selectedBoard.scopeBoardKey);
    const navIssuedForScope = Boolean(scopeKey && coldStartNavScopeKey === scopeKey);
    if (navIssuedForScope && coldStartWaitStartedAt === 0) {
      coldStartWaitStartedAt = Date.now();
    }
    const wait = typeof delayMs === "number" ? delayMs : COLD_START_WATCHDOG_MS;
    coldStartTimer = setTimeout(() => {
      coldStartTimer = null;
      if (disposed || embedId !== id || !Embeds) return;
      try {
        const board = currentSelectedBoard();
        const scopeChanged = syncColdStartScope(id, board.scopeBoardKey);
        const scopeKey = coldStartScopeKeyFor(id, board.scopeBoardKey);
        const navIssued = Boolean(
          scopeKey && coldStartNavScopeKey === scopeKey && coldStartWaitStartedAt > 0,
        );
        const est = Embeds.State(id);
        if (!est || est.status === "error" || est.status === "unavailable" || est.status === "closed") {
          return;
        }
        if (scopeChanged) {
          // The selected board changed while this attempt was pending,
          // possibly before a render could refresh lastNavUrl. The old
          // board's attempt and grace clock were reset above; start the new
          // board's grace window instead of spending recovery on the old one.
          if (
            !(
              est.status === "ready" &&
              !est.loading &&
              liveReadyMatchesBoard(est, board.colonyId, board.boardKey, board.baseUrl)
            )
          ) {
            scheduleColdStartWatchdog(id);
          }
          return;
        }
        if (est.status === "ready" && !est.loading) {
          if (liveReadyMatchesBoard(est, board.colonyId, board.boardKey, board.baseUrl)) {
            coldStartAwaitingLoad = false;
            coldStartLoadingBeforeNavAt = 0;
            return;
          }
        }
        const liveLoading = isColdLoadingLive(est);
        if (!navIssued) {
          // The selected board's first navigation was deferred (for example
          // while the panel was in Native mode or before a render refreshed
          // lastNavUrl). That navigation starts the load: it is the first
          // navigation, not the single recovery attempt, so it must not
          // consume coldStartRetried even when the host still reports a stale
          // ready document. Its grace anchors at this navigation.
          if (preferNative) {
            scheduleColdStartWatchdog(id);
            return;
          }
          if (
            liveLoading &&
            coldStartSwitched &&
            !coldStartRetried &&
            coldStartLoadingBeforeNavAt > 0
          ) {
            // The new scope was already loading before any panel navigation.
            // Wait out the loading grace from the first loading observation so
            // the delayed render (or this deadline) issues the single first
            // navigation instead of navigating and restarting mid-load.
            const pendingElapsed = Date.now() - coldStartLoadingBeforeNavAt;
            const pendingRemaining = COLD_START_LOADING_GRACE_MS - pendingElapsed;
            if (pendingRemaining > 0) {
              scheduleColdStartWatchdog(
                id,
                Math.min(COLD_START_WATCHDOG_MS, pendingRemaining),
              );
              return;
            }
          }
          const targetUrl = currentEmbedUrl();
          if (!targetUrl) return;
          startColdStartLoad(scopeKey, "deferred-first", {
            anchor: true,
            sawLoading: liveLoading,
            deferredFirst: true,
            awaitingLoad: !liveLoading,
          });
          lastNavUrl = targetUrl;
          try {
            Embeds.Navigate(id, targetUrl);
          } catch {
            // Ignore navigation error during deferred initial navigation
          }
          notifyPanelChanged();
          if (liveLoading) {
            // Loading host: keep the watchdog pending, aligned to the grace
            // deadline anchored at this first navigation.
            scheduleColdStartWatchdog(id);
          }
          // Stale-ready host: the grace stays anchored above and the cycle
          // waits for loading evidence (render/Changed) to arm the
          // deadline-aligned watchdog, so stale-ready events cannot consume
          // the recovery attempt or storm.
          return;
        }
        if (liveLoading) {
          coldStartSawLoading = true;
          coldStartAwaitingLoad = false;
        }
        const elapsed = Date.now() - coldStartWaitStartedAt;
        const graceRemaining = COLD_START_LOADING_GRACE_MS - elapsed;
        if (preferNative) {
          // The Web embed is hidden behind the Native view. Keep recovery
          // pending instead of dropping it, without navigating an unseen embed
          // or restarting the original loading-grace clock. Align the next tick
          // to the grace deadline so returning to Web at any time recovers at
          // grace expiry rather than one full watchdog tick late.
          scheduleColdStartWatchdog(
            id,
            graceRemaining > 0
              ? Math.min(COLD_START_WATCHDOG_MS, graceRemaining)
              : COLD_START_WATCHDOG_MS,
          );
          return;
        }
        // A cold web engine can legitimately still be loading past the first
        // tick. Re-navigating now would restart the load and keep the surface
        // blank, so wait out the loading grace window before retrying, keeping
        // the final tick aligned to the grace deadline.
        if (liveLoading) {
          if (graceRemaining > 0) {
            scheduleColdStartWatchdog(id, Math.min(COLD_START_WATCHDOG_MS, graceRemaining));
            return;
          }
        } else if (coldStartAwaitingLoad) {
          // Deferred first navigation waiting for loading evidence: a stale
          // ready document must not consume the attempt.
          return;
        } else if (coldStartDeferredFirst) {
          // Watchdog-issued first navigation: stale-ready ticks wait out the
          // grace and only recover when loading evidence was observed for
          // this load. A host that never reports loading gets its first
          // navigation without a second one.
          if (!coldStartSawLoading) return;
          if (graceRemaining > 0) {
            scheduleColdStartWatchdog(id, Math.min(COLD_START_WATCHDOG_MS, graceRemaining));
            return;
          }
        } else if (coldStartNavSource === "refresh" && graceRemaining > 0) {
          // A manual Refresh load anchors its grace at the refresh
          // navigation; keep the deadline aligned instead of consuming early
          // on stale ready documents.
          scheduleColdStartWatchdog(id, Math.min(COLD_START_WATCHDOG_MS, graceRemaining));
          return;
        }
        // Recompute the navigation target from the current selection at
        // navigate time; a selection change since scheduling must not navigate
        // the embed to the previous colony.
        const targetUrl = currentEmbedUrl();
        if (!targetUrl) return;
        coldStartRetried = true;
        coldStartAwaitingLoad = false;
        coldStartNavScopeKey = scopeKey;
        coldStartNavSource = "recovery";
        lastNavUrl = targetUrl;
        try {
          Embeds.Navigate(id, targetUrl);
        } catch {
          // Ignore navigation error during watchdog retry
        }
        notifyPanelChanged();
      } catch {
        // Ignore state check errors
      }
    }, wait);
  }

  /**
   * Attribute a live loading/about:blank transition for the current scope.
   * Loading for an already-anchored panel navigation only arms/keeps the
   * deadline-aligned watchdog (no grace reset, no double navigation). A
   * loading transition not issued by the panel on a retained document after
   * an intervening switch starts a fresh recovery cycle. While hidden behind
   * Native the navigation stays deferred until Web navigation is issued.
   *
   * @param {string} id
   * @param {{ colonyId: string, baseUrl: string, boardKey: string, scopeBoardKey: string }} board
   */
  function noteColdStartLoading(id, board) {
    if (disposed || !id) return;
    const scopeKey = coldStartScopeKeyFor(id, board.scopeBoardKey);
    if (!scopeKey || scopeKey !== coldStartScopeKey) return;
    const navIssued = Boolean(
      coldStartNavScopeKey === scopeKey && coldStartWaitStartedAt > 0,
    );
    if (preferNative) {
      if (navIssued && !coldStartRetried) {
        coldStartSawLoading = true;
        coldStartAwaitingLoad = false;
        const elapsed = Date.now() - coldStartWaitStartedAt;
        const remaining = COLD_START_LOADING_GRACE_MS - elapsed;
        // Keep the single pending timer aligned to the loading-grace deadline
        // instead of one flat watchdog tick past it.
        scheduleColdStartWatchdog(
          id,
          remaining > 0 ? Math.min(COLD_START_WATCHDOG_MS, remaining) : COLD_START_WATCHDOG_MS,
        );
      }
      return;
    }
    if (!navIssued) {
      if (coldStartSwitched && !coldStartRetried) {
        const targetUrl = currentEmbedUrl();
        const navigatedForBoard = Boolean(
          lastNavUrl && targetUrl && lastNavUrl === targetUrl,
        );
        if (navigatedForBoard) {
          // Ready->loading/about:blank on a document this board already
          // navigated: this is a new external cold load, so reset attempt+grace
          // and watch it.
          startColdStartLoad(scopeKey, "external-loading", {
            anchor: true,
            sawLoading: true,
          });
          scheduleColdStartWatchdog(id);
        } else {
          // Loading after an intervening switch but before this board was ever
          // navigated: do not credit the scope with an issued navigation or a
          // fresh external-loading cycle. Remember when loading began so the
          // deferred first navigation waits out the grace deadline.
          if (coldStartLoadingBeforeNavAt === 0) {
            coldStartLoadingBeforeNavAt = Date.now();
          }
          if (!coldStartTimer) {
            const elapsed = Date.now() - coldStartLoadingBeforeNavAt;
            const remaining = COLD_START_LOADING_GRACE_MS - elapsed;
            const delay = remaining > 0 ? Math.min(COLD_START_WATCHDOG_MS, remaining) : 0;
            scheduleColdStartWatchdog(id, delay);
          }
        }
      }
      return;
    }
    coldStartSawLoading = true;
    if (coldStartRetried) return;
    coldStartAwaitingLoad = false;
    if (coldStartTimer) return;
    const elapsed = Date.now() - coldStartWaitStartedAt;
    const remaining = COLD_START_LOADING_GRACE_MS - elapsed;
    const delay = remaining > 0 ? Math.min(COLD_START_WATCHDOG_MS, remaining) : 0;
    scheduleColdStartWatchdog(id, delay);
  }

  /**
   * Push current semantic theme tokens into the active embed.
   */
  function syncThemeToEmbed() {
    if (!embedId || !Embeds) return;
    try {
      const mode = Theme && typeof Theme.IsDark === "function" && Theme.IsDark() ? "dark" : "light";
      /** @type {Array<[string, SemanticToken]>} */
      const map = [
        ["--background", "bg-base"],
        ["--card", "surface-1"],
        ["--secondary", "surface-2"],
        ["--foreground", "text-strong"],
        ["--secondary-foreground", "text-base"],
        ["--muted-foreground", "text-weak"],
        ["--border", "border-weak"],
        ["--card-border", "border-weak"],
        ["--primary", "text-interactive"],
        ["--sw-success", "status-success"],
        ["--sw-warning", "status-warning"],
        ["--sw-error", "status-danger"],
      ];
      /** @type {Record<string, string>} */
      const tokens = {};
      if (Theme && typeof Theme.Resolve === "function") {
        for (let i = 0; i < map.length; i++) {
          const dest = map[i][0];
          const src = map[i][1];
          const val = Theme.Resolve(src);
          if (val) tokens[dest] = val;
        }
      }
      if (Theme && typeof Theme.Font === "function") {
        const sans = Theme.Font("sans");
        const mono = Theme.Font("mono");
        if (sans) tokens["--font-family"] = sans;
        if (mono) tokens["--editor-font-family"] = mono;
      }
      Embeds.PostMessage(embedId, { type: "colony:theme", mode, tokens });
    } catch {
      // Ignore postMessage failures during embed teardown/reload
    }
  }

  /**
   * Close and reset the active embed, incrementing the reload nonce.
   */
  function resetEmbed() {
    createGen += 1;
    resetColdStartState();
    if (embedId && Embeds) {
      try {
        Embeds.Close(embedId);
      } catch {
        // Ignore close errors
      }
    }
    embedId = null;
    clearLoadedEmbedState();
    creating = false;
    lastNavUrl = "";
    embedError = null;
    reloadNonce += 1;
    notifyPanelChanged();
  }

  /**
   * Ensure an embed exists and is navigated to `targetUrl`.
   *
   * @param {string} targetUrl
   * @returns {boolean} Whether an existing embed was navigated now.
   */
  function ensureEmbed(targetUrl) {
    if (!targetUrl || disposed) return false;
    if (!Embeds || typeof Embeds.Available !== "function" || !Embeds.Available()) {
      embedError = "Embedded web view is unavailable in this build.";
      return false;
    }
    if (Browser && typeof Browser.Engine === "function") {
      try {
        const engine = Browser.Engine();
        if (engine && (engine.state === "missing" || engine.state === "unsupported")) {
          embedError = engine.message || "Embedded web engine is " + engine.state + ".";
          return false;
        }
      } catch {
        // Proceed if engine status check is unavailable
      }
    }
    if (!embedId && !creating && !embedError) {
      if (Browser && typeof Browser.Prepare === "function") {
        try {
          Browser.Prepare(15);
        } catch {
          // Ignore prepare errors
        }
      }
      const sideW = Layout && typeof Layout.SideWidth === "function" ? Number(Layout.SideWidth()) : 480;
      const width = Number.isFinite(sideW) && sideW >= 320 ? Math.round(sideW) : 480;
      creating = true;
      embedError = null;
      lastNavUrl = targetUrl;
      // The CreateAsync URL already carries the current reload nonce; no later
      // navigation should inherit a stale manual-Refresh request.
      refreshNavPending = false;
      // Navigation credit belongs to the board scope captured at the
      // CreateAsync call, not to whatever is selected when creation resolves.
      const createScopeBoardKey = currentSelectedBoard().scopeBoardKey;
      const gen = ++createGen;
      Embeds.CreateAsync({
        url: targetUrl,
        title: "Colony Board",
        width,
        height: 640,
        backgroundColor: "bg-base",
      }).then(
        (id) => {
          const resolvedId =
            typeof id === "string"
              ? id
              : id && typeof id === "object" && typeof /** @type {{ id?: unknown }} */ (id).id === "string"
                ? /** @type {{ id: string }} */ (id).id
                : "";
          if (disposed || gen !== createGen) {
            if (resolvedId && Embeds) {
              try {
                Embeds.Close(resolvedId);
              } catch {
                // Ignore
              }
            }
            return;
          }
          creating = false;
          if (!resolvedId) {
            notifyPanelChanged();
            return;
          }
          embedId = resolvedId;
          clearLoadedEmbedState();
          lastNavUrl = targetUrl;
          embedError = null;
          try {
            const board = currentSelectedBoard();
            const currentScopeKey = coldStartScopeKeyFor(resolvedId, board.scopeBoardKey);
            const creationScopeKey = coldStartScopeKeyFor(resolvedId, createScopeBoardKey);
            const creationBoardChanged =
              !creationScopeKey || creationScopeKey !== currentScopeKey;
            if (creationBoardChanged) {
              // The embed was created for another board's URL (the selection
              // changed while creation was pending). Do not credit the current
              // board with that navigation or start its grace clock; its own
              // first navigation anchors grace when actually issued.
              resetColdStartCycleState();
              coldStartScopeKey = currentScopeKey;
              coldStartSwitched = true;
            } else {
              coldStartScopeKey = currentScopeKey;
              startColdStartLoad(currentScopeKey, "create", { anchor: true });
            }
            const st = Embeds.State(resolvedId);
            if (
              st &&
              st.status === "ready" &&
              !st.loading &&
              liveReadyMatchesBoard(st, board.colonyId, board.boardKey, board.baseUrl)
            ) {
              syncThemeToEmbed();
            } else if (st && (st.status === "error" || st.status === "unavailable")) {
              embedError = st.error || "Embedded web engine is unavailable";
            } else if (st && st.status === "closed") {
              resetColdStartState();
              embedId = null;
              clearLoadedEmbedState();
              lastNavUrl = "";
              embedError = st.error || "Embedded web view closed.";
            } else {
              scheduleColdStartWatchdog(resolvedId);
            }
          } catch {
            scheduleColdStartWatchdog(resolvedId);
          }
          notifyPanelChanged();
        },
        (err) => {
          if (disposed || gen !== createGen) return;
          creating = false;
          embedError = err instanceof Error ? err.message : String(err || "Failed to create embed");
          notifyPanelChanged();
        },
      );
      return false;
    }
    if (embedId && targetUrl !== lastNavUrl) {
      const previousUrl = lastNavUrl;
      lastNavUrl = targetUrl;
      try {
        Embeds.Navigate(embedId, targetUrl);
        const scopeKey = coldStartScopeKeyFor(embedId, currentSelectedBoard().scopeBoardKey);
        const colonyIdentityUnchanged =
          colonyIdFromUrl(previousUrl) === colonyIdFromUrl(targetUrl);
        const continuingScope = Boolean(
          scopeKey && coldStartScopeKey === scopeKey && coldStartNavScopeKey === scopeKey,
        );
        if (scopeKey) {
          coldStartNavScopeKey = scopeKey;
        }
        recordPanelNavigation("url-change");
        if (continuingScope && colonyIdentityUnchanged && !coldStartRetried) {
          // A panel-issued reload/URL change on the same board (token
          // rotation or manual Refresh rendered below): anchor the loading
          // grace at this navigation so its loading transition cannot be
          // mistaken for an overdue external load or double-navigate, while
          // never reviving a consumed recovery attempt. A colonyId
          // absent<->present URL flap is not a reload and must not re-anchor.
          coldStartWaitStartedAt = Date.now();
          coldStartAwaitingLoad = false;
          coldStartDeferredFirst = false;
          coldStartSawLoading = false;
          coldStartSwitched = false;
        }
        return true;
      } catch (err) {
        refreshNavPending = false;
        embedError = err instanceof Error ? err.message : String(err || "Navigation failed");
      }
    }
    return false;
  }

  if (Theme && Theme.Changed) {
    Theme.Changed.Connect(() => {
      syncThemeToEmbed();
    });
  }

  if (Embeds && Embeds.Changed) {
    Embeds.Changed.Connect((id) => {
      if (id !== embedId) return;
      const st = Embeds.State(id);
      const board = currentSelectedBoard();
      const scopeChanged = syncColdStartScope(id, board.scopeBoardKey);
      if (st && st.status === "ready" && !st.loading) {
        if (liveReadyMatchesBoard(st, board.colonyId, board.boardKey, board.baseUrl)) {
          clearColdStartTimer();
          coldStartAwaitingLoad = false;
          coldStartLoadingBeforeNavAt = 0;
          embedError = null;
          syncThemeToEmbed();
        } else if (
          !coldStartTimer &&
          !coldStartRetried &&
          !coldStartAwaitingLoad &&
          !coldStartDeferredFirst &&
          !disposed
        ) {
          const readyScopeKey = coldStartScopeKeyFor(id, board.scopeBoardKey);
          let delay;
          if (
            readyScopeKey &&
            coldStartNavScopeKey === readyScopeKey &&
            coldStartWaitStartedAt > 0
          ) {
            const elapsed = Date.now() - coldStartWaitStartedAt;
            const graceRemaining = COLD_START_LOADING_GRACE_MS - elapsed;
            delay =
              graceRemaining > 0
                ? Math.min(COLD_START_WATCHDOG_MS, graceRemaining)
                : preferNative
                  ? COLD_START_WATCHDOG_MS
                  : 0;
          }
          scheduleColdStartWatchdog(id, delay);
        }
      } else if (
        st &&
        st.status !== "error" &&
        st.status !== "unavailable" &&
        st.status !== "closed"
      ) {
        if (scopeChanged) {
          if (!coldStartTimer && !coldStartRetried && !disposed) {
            // Selection moved to another board while a previous attempt was
            // pending: syncColdStartScope already reset the old attempt and
            // grace clock; the new board's navigation anchors grace when it
            // is actually issued.
            scheduleColdStartWatchdog(id);
          }
        } else if (isColdLoadingLive(st)) {
          const scopeKey = coldStartScopeKeyFor(id, board.scopeBoardKey);
          const retainedMount = Boolean(
            loadedEmbedId === id &&
              loadedBoardKey === board.boardKey &&
              loadedRetentionScopeKey &&
              loadedRetentionScopeKey === scopeKey &&
              liveInFlightMatchesBoard(st, board.colonyId, board.baseUrl),
          );
          // A panel-issued same-board reload that keeps the retained embed
          // mounted must not arm a second cold-start navigation. Other
          // loading transitions (including a late loading event after a
          // returning render accepted a pre-loading ready document) arm the
          // deadline-aligned watchdog or start a fresh cycle.
          if (!retainedMount) {
            noteColdStartLoading(id, board);
          }
        }
      }
      if (st && (st.status === "error" || st.status === "unavailable")) {
        clearColdStartTimer();
        clearLoadedEmbedState();
        embedError = st.error || "Embedded web engine is unavailable";
      }
      if (st && st.status === "closed") {
        resetColdStartState();
        embedId = null;
        clearLoadedEmbedState();
        lastNavUrl = "";
        embedError = st.error || "Embedded web view closed.";
      }
      notifyPanelChanged();
    });
  }

  if (Embeds && Embeds.Message) {
    Embeds.Message.Connect((id, payload) => {
      if (id !== embedId) return;
      if (
        payload &&
        payload.type === "colony:open_session" &&
        typeof payload.sessionID === "string" &&
        payload.sessionID
      ) {
        const st = getState();
        Tabs.Open({
          server: st.serverId || undefined,
          sessionId: payload.sessionID,
          focus: true,
        });
      }
    });
  }

  ctx.Disposing.Connect(() => {
    disposed = true;
    createGen += 1;
    resetColdStartState();
    if (embedId && Embeds) {
      try {
        Embeds.Close(embedId);
      } catch {
        // Ignore close errors on dispose
      }
      embedId = null;
    }
    clearLoadedEmbedState();
  });

  /**
   * @param {import("./state.js").ColonySnapshot | null} snap
   */
  async function confirmCompleteColony(snap) {
    if (!snap) return;
    const confirmed = await Dialog.ConfirmAsync({
      title: "Complete Colony?",
      body: "Mark colony " + (snap.title || snap.colonyId) + " as completed?",
      confirmLabel: "Complete Colony",
      cancelLabel: "Cancel",
      destructive: true,
    });
    if (!confirmed) return;
    try {
      await onCompleteColony(snap.colonyId);
    } catch (err) {
      Toast.Error(
        "Failed to complete colony",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * @param {import("./state.js").ColonySnapshot | null} snap
   */
  async function confirmExitColonyMode(snap) {
    if (!onExitColonyMode) return;
    if (snap && (snap.status === "running" || snap.status === "completing")) {
      const confirmed = await Dialog.ConfirmAsync({
        title: "Stop & Exit Colony Mode?",
        body: "Stop all active workers, release file locks, restore the original composer, and remove all Colony UI from this session?",
        confirmLabel: "Stop & Exit",
        cancelLabel: "Cancel",
        destructive: true,
      });
      if (!confirmed) return;
    }
    try {
      await onExitColonyMode();
    } catch (err) {
      Toast.Error(
        "Failed to exit Colony mode",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Native Rune fallback renderer for the Colony board.
   *
   * @param {View} _view
   * @param {ColonyPanelState} st
   * @param {string} targetUrl
   * @param {string | null} reason
   * @returns {UiNode}
   */
  function renderNativeBoard(_view, st, targetUrl, reason) {
    const snap = st.snapshot;
    const counts = computeCounts(snap);
    /** @type {Array<UiNode | false | null | undefined>} */
    const bodyChildren = [];

    if (reason) {
      bodyChildren.push(
        ui.col(
          {
            key: "colony-native-notice",
            w: "full",
            pad: 10,
            gap: 8,
            fill: "surface-1",
            border: "border-weak",
            radius: 6,
          },
          [
            ui.text(reason, { size: 12, color: "text-weak", wrap: true }),
            ui.row({ gap: 6, align: "center", wrap: true }, [
              targetUrl
                ? ui.button({
                    key: "colony-open-external",
                    text: "Open in Browser",
                    size: "small",
                    variant: "outline",
                    onPress: () => {
                      if (System && typeof System.OpenExternal === "function") {
                        System.OpenExternal(targetUrl);
                      }
                    },
                  })
                : null,
              ui.button({
                key: "colony-retry-embed",
                text: "Retry Web View",
                size: "small",
                variant: "ghost",
                onPress: () => {
                  if (Browser && typeof Browser.Prepare === "function") {
                    try {
                      Browser.Prepare(15);
                    } catch {
                      // Ignore prepare errors
                    }
                  }
                  preferNative = false;
                  resetEmbed();
                },
              }),
            ]),
          ],
        ),
      );
    }

    if (snap) {
      bodyChildren.push(
        ui.col({ key: "colony-native-summary", w: "full", gap: 6 }, [
          ui.row({ gap: 8, align: "center", justify: "between", w: "full" }, [
            ui.text(snap.title || snap.colonyId, {
              size: 14,
              weight: "semibold",
              color: "text-strong",
              truncate: true,
              grow: 1,
            }),
            ui.badge({
              text: snap.status || "running",
              variant: colonyBadgeVariant(snap.status),
            }),
          ]),
          ui.row({ gap: 6, align: "center", wrap: true }, [
            ui.badge({ text: counts.active + " active", variant: counts.active > 0 ? "success" : "neutral", mono: true }),
            ui.badge({ text: counts.waiting + " waiting", variant: counts.waiting > 0 ? "warning" : "neutral", mono: true }),
            ui.badge({ text: counts.posts + " posts", variant: "subtle", mono: true }),
            counts.paused ? ui.badge({ text: "paused", variant: "warning" }) : null,
            counts.stalled ? ui.badge({ text: "stalled", variant: "danger" }) : null,
          ]),
        ]),
      );

      // Members section
      const members = Array.isArray(snap.members) ? snap.members : [];
      /** @type {Array<UiNode>} */
      const memberRows = [];
      for (let i = 0; i < members.length; i++) {
        const m = members[i];
        const sid = m.sessionId || m.session_id || "";
        const handle = m.handle ? (m.handle.startsWith("@") ? m.handle : "@" + m.handle) : "member";
        const modelLabel = shortModelLabel(m.model, m.variant);
        /** @type {UiBoxProps} */
        const rowProps = {
          key: "colony-member-" + i + "-" + handle,
          w: "full",
          px: 8,
          py: 6,
          gap: 8,
          align: "center",
          justify: "between",
          fill: "surface-1",
          border: "border-weak",
          radius: 6,
          ...(sid
            ? {
                cursor: /** @type {"pointer"} */ ("pointer"),
                onPress: () => {
                  Tabs.Open({
                    server: st.serverId || undefined,
                    sessionId: sid,
                    focus: true,
                  });
                },
              }
            : {}),
        };
        memberRows.push(
          ui.row(rowProps, [
            ui.row({ gap: 6, align: "center", minW: 0, grow: 1 }, [
              ui.text(handle, {
                size: 12,
                weight: "medium",
                color: sid ? "text-interactive" : "text-strong",
                mono: true,
                truncate: true,
              }),
              ui.badge({
                text: m.state || "waiting",
                variant: memberBadgeVariant(m.state),
              }),
            ]),
            modelLabel
              ? ui.text(modelLabel, {
                  size: 11,
                  color: "text-weak",
                  mono: true,
                  truncate: true,
                })
              : null,
          ]),
        );
      }

      bodyChildren.push(
        ui.col({ key: "colony-native-members", w: "full", gap: 6 }, [
          ui.text("Members (" + members.length + ")", {
            size: 12,
            weight: "semibold",
            color: "text-muted",
          }),
          memberRows.length > 0
            ? ui.col({ w: "full", gap: 4 }, memberRows)
            : ui.text("No members yet.", { size: 12, color: "text-weaker" }),
        ]),
      );

      // Recent Board Posts section (last 15)
      const allPosts = Array.isArray(snap.posts) ? snap.posts : [];
      const recentPosts = allPosts.length > 15 ? allPosts.slice(allPosts.length - 15) : allPosts;
      /** @type {Array<UiNode>} */
      const postRows = [];
      for (let i = 0; i < recentPosts.length; i++) {
        const p = recentPosts[i];
        const author = p.author ? (p.author.startsWith("@") ? p.author : "@" + p.author) : "@unknown";
        postRows.push(
          ui.col(
            {
              key: "colony-post-" + String(p.id != null ? p.id : i),
              w: "full",
              px: 8,
              py: 6,
              gap: 3,
              fill: "surface-1",
              border: "border-weak",
              radius: 6,
            },
            [
              ui.text(author, { size: 11, weight: "semibold", color: "text-interactive", mono: true }),
              ui.text(p.body || "", { size: 12, color: "text-base", wrap: true, selectable: true }),
            ],
          ),
        );
      }

      bodyChildren.push(
        ui.col({ key: "colony-native-posts", w: "full", gap: 6 }, [
          ui.text("Recent Board Posts (" + recentPosts.length + ")", {
            size: 12,
            weight: "semibold",
            color: "text-muted",
          }),
          postRows.length > 0
            ? ui.col({ w: "full", gap: 4 }, postRows)
            : ui.text("No board posts yet.", { size: 12, color: "text-weaker" }),
        ]),
      );

      // File Locks section
      const locks = Array.isArray(snap.locks) ? snap.locks : [];
      /** @type {Array<UiNode>} */
      const lockRows = [];
      for (let i = 0; i < locks.length; i++) {
        const l = locks[i];
        const owner = l.owner ? (l.owner.startsWith("@") ? l.owner : "@" + l.owner) : "";
        lockRows.push(
          ui.row(
            {
              key: "colony-lock-" + i + "-" + l.glob,
              w: "full",
              px: 8,
              py: 5,
              gap: 8,
              align: "center",
              justify: "between",
              fill: "surface-1",
              border: "border-weak",
              radius: 6,
            },
            [
              ui.text(l.glob || "", { size: 11, color: "text-strong", mono: true, truncate: true, grow: 1 }),
              owner ? ui.badge({ text: owner, variant: "subtle", mono: true }) : null,
            ],
          ),
        );
      }

      bodyChildren.push(
        ui.col({ key: "colony-native-locks", w: "full", gap: 6 }, [
          ui.text("File Locks (" + locks.length + ")", {
            size: 12,
            weight: "semibold",
            color: "text-muted",
          }),
          lockRows.length > 0
            ? ui.col({ w: "full", gap: 4 }, lockRows)
            : ui.text("No active file locks.", { size: 12, color: "text-weaker" }),
        ]),
      );
    }

    return ui.col(
      {
        key: "colony-native-board",
        w: "full",
        grow: 1,
        minH: 0,
        scrollY: true,
        pad: 12,
        gap: 12,
      },
      bodyChildren,
    );
  }

  panelContrib = ctx.AddPanel({
    id: "colony",
    title: "Colony",
    icon: "colony",
    width: 480,
    mobile: { title: "Colony", order: 50, kind: "tab", cached: true },
    enabled: () => {
      const st = getState();
      return Boolean(st.activeForThisSession && st.sidebarShow);
    },
    onFocus: () => {
      onRefresh();
    },
    render(view, _props) {
      const st = getState();
      const snap = st.snapshot;
      const colonies = Array.isArray(st.colonies) ? st.colonies : [];
      const activeColonyId = st.selectedColonyId != null ? st.selectedColonyId : snap ? snap.colonyId : "";
      const baseBoardUrl = (snap && snap.boardUrl) || st.boardUrl || "";
      const embedUrl = baseBoardUrl
        ? buildBoardUrl(baseBoardUrl, activeColonyId, st.sessionId || "", reloadNonce, true)
        : "";
      const externalUrl = baseBoardUrl
        ? buildBoardUrl(baseBoardUrl, activeColonyId, st.sessionId || "", reloadNonce, false)
        : "";
      const boardKey = boardIdentityKey(activeColonyId, baseBoardUrl);
      const scopeBoardKey = scopeIdentityFor(st, baseBoardUrl);
      const scopeChanged = syncColdStartScope(embedId, scopeBoardKey);
      const renderScopeKey = coldStartScopeKeyFor(embedId, scopeBoardKey);
      const hadNavForScope = Boolean(
        renderScopeKey && coldStartNavScopeKey === renderScopeKey,
      );

      let embedNavigatedNow = false;
      if (embedUrl && !preferNative) {
        embedNavigatedNow = ensureEmbed(embedUrl);
      }
      const refreshNavNow = Boolean(embedNavigatedNow && refreshNavPending);
      if (refreshNavNow) {
        refreshNavPending = false;
      }
      const firstBoardNavNow = Boolean(
        embedNavigatedNow && embedId && renderScopeKey && (!hadNavForScope || refreshNavNow),
      );
      if (firstBoardNavNow) {
        // First navigation for a newly selected board (or a manual Refresh
        // reload): anchor the loading grace to this navigation and discard any
        // overdue tick from the deferred period.
        startColdStartLoad(renderScopeKey, refreshNavNow ? "refresh" : "switch", {
          anchor: true,
        });
      }

      let embedReady = false;
      let embedLoading = false;
      let embedLoadingEvidence = false;
      /** @type {string | null} */
      let fallbackReason = embedError;
      if (embedUrl && !preferNative && embedId && Embeds) {
        try {
          const est = Embeds.State(embedId);
          const live =
            est && est.status !== "error" && est.status !== "unavailable" && est.status !== "closed"
              ? est
              : null;
          if (live && isColdLoadingLive(live)) {
            embedLoadingEvidence = true;
          }
          const liveScopeKey = coldStartScopeKeyFor(embedId, scopeBoardKey);
          const retained = Boolean(
            live &&
              loadedEmbedId === embedId &&
              loadedBoardKey === boardKey &&
              loadedRetentionScopeKey &&
              loadedRetentionScopeKey === liveScopeKey,
          );
          const liveReadyDoc = Boolean(live && live.status === "ready" && !live.loading);
          const liveMatchesSelectedBoard = Boolean(
            live &&
              live.status === "ready" &&
              !live.loading &&
              liveReadyMatchesBoard(live, activeColonyId, boardKey, baseBoardUrl),
          );
          const liveInFlightForBoard = Boolean(
            retained && live && liveInFlightMatchesBoard(live, activeColonyId, baseBoardUrl),
          );
          if (retained && (liveMatchesSelectedBoard || liveInFlightForBoard)) {
            // Already mounted once for this board within the same board scope:
            // keep the same embed showing while a same-board reload is in
            // flight instead of flickering back to the placeholder. Retained
            // identity is only eligible when the live state revalidates for the
            // selected board (ready match, or an in-flight reload still on the
            // board's loopback path); loading/about:blank never is.
            embedReady = true;
            fallbackReason = null;
            if (liveMatchesSelectedBoard) {
              loadedEmbedId = embedId;
              loadedBoardKey = boardKey;
              loadedRetentionScopeKey = liveScopeKey;
            }
          } else if (live && liveMatchesSelectedBoard) {
            loadedEmbedId = embedId;
            loadedBoardKey = boardKey;
            loadedRetentionScopeKey = liveScopeKey;
            embedReady = true;
            fallbackReason = null;
          } else if (live) {
            // Cold embed has not painted the board yet (loading, reloading,
            // switching colonies, or still on about:blank); hold the loading
            // placeholder instead of mounting a bare embed surface or the
            // previous colony's document.
            if (retained && liveReadyDoc && !liveMatchesSelectedBoard) {
              // The live ready document no longer belongs to the selected
              // board; drop retention so it cannot remount during a later load.
              clearLoadedEmbedState();
            }
            embedLoading = true;
            fallbackReason = null;
            if (loadedBoardKey !== boardKey && isBoardTransitionEvidence(live)) {
              // The embed left the previous document; drop stale retention so
              // the new board can bind once ready.
              clearLoadedEmbedState();
            }
          } else if (est && (est.status === "error" || est.status === "unavailable")) {
            clearLoadedEmbedState();
            fallbackReason = est.error || "Embedded web engine is unavailable";
          } else if (est && est.status === "closed") {
            resetColdStartState();
            embedId = null;
            clearLoadedEmbedState();
            lastNavUrl = "";
            embedError = est.error || "Embedded web view closed.";
            fallbackReason = embedError;
          }
        } catch {
          embedReady = false;
        }
      } else if (embedUrl && !preferNative && creating && !fallbackReason) {
        fallbackReason = "Starting embedded Colony Board view...";
      }

      if (embedId && embedUrl && !preferNative && !disposed && !embedError && embedLoadingEvidence) {
        if (!scopeChanged && !firstBoardNavNow && !embedReady) {
          // Loading/about:blank evidence for the current scope with no tick
          // pending: arm the deadline-aligned watchdog from the anchored
          // navigation (for example a returning render accepted a ready
          // document captured before the host started loading), or start a
          // fresh cycle for an external loading transition on a retained
          // document after an intervening switch.
          noteColdStartLoading(embedId, currentSelectedBoard());
        } else if (renderScopeKey && coldStartNavScopeKey === renderScopeKey) {
          coldStartSawLoading = true;
          coldStartAwaitingLoad = false;
        }
      }

      if (
        (scopeChanged || firstBoardNavNow) &&
        embedId &&
        embedUrl &&
        !embedReady &&
        !embedError &&
        (embedLoading || preferNative) &&
        !disposed
      ) {
        // The selected board changed on the same embed surface and no verified
        // document for it is live yet: start the new board's grace window so a
        // stuck switch recovers on the new board's own deadline.
        scheduleColdStartWatchdog(embedId);
      }

      const singleTitle =
        (snap && snap.title) ||
        (colonies[0] && (colonies[0].title || colonies[0].id)) ||
        (snap && snap.colonyId) ||
        "Colony";

      /** @type {Array<UiNode | false | null | undefined>} */
      const headerChildren = [
        colonies.length > 1
          ? ui.select({
              key: "colony-select",
              grow: 1,
              minW: 120,
              value: activeColonyId,
              placeholder: "No active colony",
              options: colonies.map((s) => ({
                value: s.id,
                label: (s.title || s.id) + " (" + s.status + ")",
              })),
              onChange: (ev) => {
                if (ev && typeof ev.value === "string") {
                  onSelectColony(ev.value);
                }
              },
            })
          : ui.text(singleTitle, {
              key: "colony-title-label",
              size: 13,
              weight: "semibold",
              color: "text-strong",
              truncate: true,
              grow: 1,
              minW: 0,
            }),
        ui.button({
          key: "colony-refresh",
          icon: "refresh",
          label: "Refresh",
          help: "Refresh Colony Board",
          size: "small",
          variant: "ghost",
          onPress: () => {
            onRefresh();
            reloadNonce += 1;
            // Manual Refresh starts a fresh load: clear the old cycle and let
            // the upcoming refresh navigation anchor a new grace clock and
            // re-arm the watchdog if the embed is still cold.
            resetColdStartCycleState();
            coldStartSwitched = false;
            refreshNavPending = true;
            notifyPanelChanged();
          },
        }),
      ];

      if (embedUrl) {
        headerChildren.push(
          ui.button({
            key: "colony-view-toggle",
            text: preferNative ? "Web" : "Native",
            help: preferNative
              ? "Switch to embedded Colony Board web view"
              : "Switch to compact native Rune view",
            size: "small",
            variant: "ghost",
            onPress: () => {
              const wasNative = preferNative;
              preferNative = !preferNative;
              if (wasNative && !preferNative && embedId && coldStartTimer && !coldStartRetried) {
                const scopeKey = coldStartScopeKeyFor(
                  embedId,
                  currentSelectedBoard().scopeBoardKey,
                );
                const navIssuedForScope = Boolean(
                  scopeKey &&
                    coldStartNavScopeKey === scopeKey &&
                    coldStartWaitStartedAt > 0 &&
                    lastNavUrl === currentEmbedUrl(),
                );
                if (navIssuedForScope && coldStartWaitStartedAt > 0) {
                  const elapsed = Date.now() - coldStartWaitStartedAt;
                  if (elapsed >= COLD_START_LOADING_GRACE_MS) {
                    // Grace elapsed while hidden behind Native for a board
                    // whose navigation already started; retry promptly instead
                    // of waiting for the next deferred watchdog tick. A board
                    // whose first navigation is still deferred anchors its
                    // grace when the Web render navigates it.
                    scheduleColdStartWatchdog(embedId, 0);
                  }
                }
              }
              notifyPanelChanged();
            },
          }),
        );
      }

      headerChildren.push(
        ui.button({
          key: "colony-expand",
          icon: expanded ? "collapse" : "expand",
          label: expanded ? "Restore panel width" : "Expand panel width",
          help: expanded ? "Restore panel width" : "Expand panel width",
          size: "small",
          variant: "ghost",
          onPress: () => {
            if (Layout && typeof Layout.ResizeSide === "function") {
              if (!expanded) {
                const currentW =
                  typeof Layout.SideWidth === "function" ? Number(Layout.SideWidth()) : 480;
                savedSideWidth = Number.isFinite(currentW) && currentW > 0 ? currentW : 480;
                expanded = true;
                Layout.ResizeSide(Math.max(840, savedSideWidth + 320));
              } else {
                expanded = false;
                Layout.ResizeSide(savedSideWidth);
              }
              notifyPanelChanged();
            }
          },
        }),
      );

      if (snap && (snap.status === "running" || snap.status === "completing")) {
        headerChildren.push(
          ui.button({
            key: "colony-complete",
            text: "Complete",
            size: "small",
            variant: (snap.verifierStatus || "").toUpperCase() === "PASS" ? "primary" : "neutral",
            onPress: async () => {
              await confirmCompleteColony(snap);
            },
          }),
        );
      }

      if (onExitColonyMode) {
        const isNotRunning = Boolean(
          snap && snap.status !== "running" && snap.status !== "completing",
        );
        headerChildren.push(
          ui.button({
            key: "colony-exit",
            text: "Exit",
            label: "Exit Colony",
            help: isNotRunning
              ? "Remove Colony UI from this session"
              : "Stop colony and remove Colony UI from this session",
            size: "small",
            variant: isNotRunning ? "ghost" : "danger",
            onPress: async () => {
              await confirmExitColonyMode(snap);
            },
          }),
        );
      }

      if (onOpenSettings) {
        headerChildren.push(
          ui.button({
            key: "colony-settings",
            icon: "settings-gear",
            label: "Settings",
            help: "Colony Board settings",
            size: "small",
            variant: "ghost",
            onPress: () => {
              onOpenSettings();
            },
          }),
        );
      }

      /** @type {UiNode} */
      let body;
      if (!embedUrl && !snap) {
        body = ui.col(
          {
            key: "colony-empty",
            w: "full",
            grow: 1,
            pad: 16,
            align: "center",
            justify: "center",
          },
          [
            ui.text(
              st.rpcError || "No colony active in this workspace. Run /colony <task> to start one.",
              { size: 13, color: "text-weak", textAlign: "center", wrap: true },
            ),
          ],
        );
      } else if (embedUrl && !preferNative && embedReady && embedId) {
        body = ui.embed({
          key: "colony-board-embed",
          embed: embedId,
          w: "full",
          grow: 1,
        });
      } else if (embedUrl && !preferNative && (creating || embedLoading) && !embedError) {
        body = ui.col(
          {
            key: "colony-embed-loading",
            w: "full",
            grow: 1,
            pad: 24,
            gap: 12,
            align: "center",
            justify: "center",
          },
          [
            ui.row({ gap: 8, align: "center" }, [
              ui.loader({ size: 16 }),
              ui.text("Loading Colony Board...", {
                size: 13,
                weight: "medium",
                color: "text-strong",
              }),
            ]),
            ui.text("Connecting to the embedded live board for this session.", {
              size: 12,
              color: "text-weak",
              textAlign: "center",
              wrap: true,
            }),
            ui.row({ gap: 8, align: "center", wrap: true }, [
              ui.button({
                key: "colony-loading-switch-native",
                text: "Switch to Native",
                size: "small",
                variant: "ghost",
                onPress: () => {
                  preferNative = true;
                  notifyPanelChanged();
                },
              }),
              ui.button({
                key: "colony-loading-open-browser",
                text: "Open in Browser",
                size: "small",
                variant: "outline",
                onPress: () => {
                  if (System && typeof System.OpenExternal === "function") {
                    System.OpenExternal(externalUrl);
                  }
                },
              }),
            ]),
          ],
        );
      } else {
        body = renderNativeBoard(view, st, externalUrl, preferNative ? null : fallbackReason);
      }

      return ui.col({ key: "colony-panel-root", w: "full", h: "full", fill: "bg-base" }, [
        ui.row(
          {
            key: "colony-panel-header",
            w: "full",
            px: 8,
            py: 6,
            gap: 6,
            align: "center",
            wrap: true,
          },
          headerChildren,
        ),
        ui.divider({ key: "colony-panel-divider" }),
        body,
      ]);
    },
  });

  return { panelContrib, resetEmbed };
}

module.exports = { registerColonyPanel };
