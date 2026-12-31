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

  /**
   * @param {string | undefined | null} u
   * @returns {boolean}
   */
  function isLoopbackBoardUrl(u) {
    return typeof u === "string" && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(u);
  }

  /**
   * Single-shot cold-start watchdog to recover from an initial blank embed load.
   *
   * @param {string} id
   */
  function scheduleColdStartWatchdog(id) {
    clearColdStartTimer();
    if (disposed || coldStartRetried) return;
    coldStartTimer = setTimeout(() => {
      coldStartTimer = null;
      if (disposed || embedId !== id || preferNative || !Embeds) return;
      try {
        const est = Embeds.State(id);
        if (!est || est.status === "error" || est.status === "unavailable" || est.status === "closed") {
          return;
        }
        if (est.status === "ready" && !est.loading && isLoopbackBoardUrl(est.url)) {
          return;
        }
        coldStartRetried = true;
        if (lastNavUrl) {
          try {
            Embeds.Navigate(id, lastNavUrl);
          } catch {
            // Ignore navigation error during watchdog retry
          }
        }
        notifyPanelChanged();
      } catch {
        // Ignore state check errors
      }
    }, 1800);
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
    clearColdStartTimer();
    coldStartRetried = false;
    if (embedId && Embeds) {
      try {
        Embeds.Close(embedId);
      } catch {
        // Ignore close errors
      }
    }
    embedId = null;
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
   */
  function ensureEmbed(targetUrl) {
    if (!targetUrl || disposed) return;
    if (!Embeds || typeof Embeds.Available !== "function" || !Embeds.Available()) {
      embedError = "Embedded web view is unavailable in this build.";
      return;
    }
    if (Browser && typeof Browser.Engine === "function") {
      try {
        const engine = Browser.Engine();
        if (engine && (engine.state === "missing" || engine.state === "unsupported")) {
          embedError = engine.message || "Embedded web engine is " + engine.state + ".";
          return;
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
          lastNavUrl = targetUrl;
          embedError = null;
          coldStartRetried = false;
          try {
            const st = Embeds.State(resolvedId);
            if (st && st.status === "ready" && !st.loading && isLoopbackBoardUrl(st.url)) {
              syncThemeToEmbed();
            } else if (st && (st.status === "error" || st.status === "unavailable")) {
              embedError = st.error || "Embedded web engine is unavailable";
            } else if (st && st.status === "closed") {
              clearColdStartTimer();
              embedId = null;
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
      return;
    }
    if (embedId && targetUrl !== lastNavUrl) {
      lastNavUrl = targetUrl;
      try {
        Embeds.Navigate(embedId, targetUrl);
      } catch (err) {
        embedError = err instanceof Error ? err.message : String(err || "Navigation failed");
      }
    }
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
      if (st && st.status === "ready" && !st.loading) {
        if (isLoopbackBoardUrl(st.url)) {
          clearColdStartTimer();
          embedError = null;
          syncThemeToEmbed();
        }
      }
      if (st && (st.status === "error" || st.status === "unavailable")) {
        clearColdStartTimer();
        embedError = st.error || "Embedded web engine is unavailable";
      }
      if (st && st.status === "closed") {
        clearColdStartTimer();
        embedId = null;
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
    clearColdStartTimer();
    coldStartRetried = false;
    if (embedId && Embeds) {
      try {
        Embeds.Close(embedId);
      } catch {
        // Ignore close errors on dispose
      }
      embedId = null;
    }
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

      if (embedUrl && !preferNative) {
        ensureEmbed(embedUrl);
      }

      let embedReady = false;
      /** @type {string | null} */
      let fallbackReason = embedError;
      if (embedUrl && !preferNative && embedId && Embeds) {
        try {
          const est = Embeds.State(embedId);
          if (est && est.status !== "error" && est.status !== "unavailable" && est.status !== "closed") {
            embedReady = true;
            fallbackReason = null;
          } else if (est && (est.status === "error" || est.status === "unavailable")) {
            fallbackReason = est.error || "Embedded web engine is unavailable";
          } else if (est && est.status === "closed") {
            clearColdStartTimer();
            embedId = null;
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
            clearColdStartTimer();
            coldStartRetried = false;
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
              preferNative = !preferNative;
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
      } else if (embedUrl && !preferNative && creating && !embedError) {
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
