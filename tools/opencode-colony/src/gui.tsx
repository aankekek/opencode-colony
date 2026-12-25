import {
  Command,
  ComposerPill,
  MenuItem,
  Panel,
  Plugin,
  SettingsPage,
  Slot,
  Store,
  Style,
  TitlebarItem,
  type ComposerPillTone,
  type PanelTab,
  type SettingEntry,
} from "@opencode/plugin/gui";
import { createEffect, createMemo, createSignal, lazy, onCleanup, Show, Suspense } from "solid-js";
import COLONY_RPC_DEF, {
  type SetRoleModelResult,
  type ColonyRoleConfig,
  type UninstallPlan,
  type UninstallResult,
  type UninstallSelection,
} from "../src/rpc.js";
import { COLONY_GUI_STYLES } from "./gui/styles.js";
import { ColonyControlOverlay, type ColonyControlRole } from "./gui/ColonyControlOverlay.js";
import { ColonyOnboardingModal } from "./gui/ColonyOnboardingModal.js";
import { ColonySettingsView, type ColonyRpcStatus } from "./gui/ColonySettingsView.js";
import { ColonyUninstallModal } from "./gui/ColonyUninstallModal.js";
import {
  applyIfCurrent,
  DEFAULT_COLONY_SETTINGS,
  normalizeColonyList,
  normalizeColonySnapshot,
  snapshotSignature,
  COLONY_SETTINGS_PAGE_ID,
  ColonySettingsSchema,
  type ColonySettings,
  type ColonySnapshot,
  type ColonySummary,
} from "./gui/types.js";

const ColonyPanelView = lazy(() => import("./gui/ColonyPanelView.js"));

const SETTINGS_ENTRIES: readonly SettingEntry[] = [
  {
    id: COLONY_SETTINGS_PAGE_ID,
    title: "Colony Board",
    description: "Configure Colony Board side tab, pills, bottom strip, and event toasts",
    keywords: "colony board agents coordinator verifier",
  },
  {
    id: "colony-board.sidebarShow",
    title: "Show Colony side tab",
    description: "Display the Colony Board panel in the session side pane",
    keywords: "colony sidebar panel tab",
  },
  {
    id: "colony-board.pillbarShow",
    title: "Show titlebar status pill",
    description: "Show live active, waiting, and post counts in the window titlebar",
    keywords: "colony titlebar pill status",
  },
  {
    id: "colony-board.showWhenIdle",
    title: "Show titlebar pill when idle",
    description: "Keep a subtle Colony: Idle pill in the titlebar when no colony is active",
    keywords: "colony titlebar idle",
  },
  {
    id: "colony-board.composerPill",
    title: "Show composer pill",
    description: "Show active handles and verifier status above the message composer",
    keywords: "colony composer pill",
  },
  {
    id: "colony-board.bottomStrip",
    title: "Show bottom summary strip",
    description: "Display a compact one-line colony summary bar at the bottom of the window",
    keywords: "colony bottom strip status bar",
  },
  {
    id: "colony-board.withSidePanel",
    title: "Keep bottom strip when side panel is open",
    description: "Show the bottom summary strip even while the Colony side panel is visible",
    keywords: "colony bottom strip side panel",
  },
  {
    id: "colony-board.toastEnabled",
    title: "Event toasts",
    description: "Show toast alerts for quota pauses, @verifier PASS/FAIL, @monitor stall nudges, and colony completion",
    keywords: "colony toast notifications",
  },
  {
    id: "colony-board.autoSpawnVerifier",
    title: "Auto-spawn verifier",
    description: "Automatically spawn or wake @verifier when all worker tracks finish",
    keywords: "colony verifier auto spawn gate verification",
  },
  {
    id: "colony-board.status",
    title: "Setup Role Models",
    description: "Choose recommended or custom models for Coordinator, Worker, Verifier, and Monitor",
    keywords: "colony models onboarding wizard setup",
  },
  {
    id: "colony-board.uninstall",
    title: "Uninstall Colony Plugin",
    description: "Review removal checklist and completely uninstall Colony Runtime",
    keywords: "colony uninstall remove cleanup reset",
  },
];

const HIDE_SUBAGENT_PILL_CSS = `
[data-component="session-activity-chips"],
[data-slot="session-activity-chip"] {
  display: none !important;
}
`;

export default Plugin.define({
  stores: {
    settings: Store.global(ColonySettingsSchema, DEFAULT_COLONY_SETTINGS),
  },
  setup(ctx) {
    const store =
      ctx.stores?.settings ??
      ctx.storage.store("colony.settings", {
        schema: ColonySettingsSchema,
        initial: DEFAULT_COLONY_SETTINGS,
      });

    const settings = (): ColonySettings => store.value ?? DEFAULT_COLONY_SETTINGS;
    const updateSetting = <K extends keyof ColonySettings>(key: K, value: ColonySettings[K]) => {
      store.set({ ...settings(), [key]: value });
    };

    const safeAdd = <T,>(registry: Parameters<typeof ctx.add<T>>[0], item: T | (() => T | undefined)) => {
      try {
        return ctx.add(registry, item as never);
      } catch (err) {
        console.warn(`[opencode-colony] OpenCode did not accept a GUI item:`, err);
        return () => {};
      }
    };

    safeAdd(Style, COLONY_GUI_STYLES);

    const [colonies, setColonies] = createSignal<ColonySummary[]>([]);
    const [selectedColonyId, setSelectedColonyId] = createSignal<string | null>(null);
    const [userPinnedColonyId, setUserPinnedColonyId] = createSignal<string | null>(null);
    const [snapshot, setSnapshot] = createSignal<ColonySnapshot | null>(null);
    // Non-null only when the snapshot was resolved from the current session id and
    // that colony is live. This is what allows the GUI surfaces to exist at all.
    const [sessionColonyId, setSessionColonyId] = createSignal<string | null>(null);
    const [boardUrl, setBoardUrl] = createSignal<string>("");
    const [mountedDirectory, setMountedDirectory] = createSignal<string | undefined>(undefined);
    const [rpcStatus, setRpcStatus] = createSignal<ColonyRpcStatus>({ state: "connected" });
    const [autoSpawnVerifier, setAutoSpawnVerifier] = createSignal<boolean>(true);

    let lastPausedQuota = false;
    let lastVerifierStatus = "";
    let lastStalled = false;
    let lastCompletedId = "";
    let lastMonitorPostId: string | number | null = null;
    let refreshSeq = 0;
    let lastDir: string | undefined;
    let lastSessionId: string | null = null;
    let lastSnapshotSignature = snapshotSignature(null);
    const dismissedColonyBySession = new Map<string, string>();

    const currentSessionId = () => ctx.sessions.current()?.id ?? null;
    // Tab existence depends only on the session's summon evidence. RPC transport
    // failures must surface inside the panel (rpcError), never by unmounting the tab.
    const activeForThisSession = () => sessionColonyId() !== null;
    const currentDirectory = () => ctx.sessions.current()?.location?.directory ?? mountedDirectory();

    const clearColonyUiForSession = (sid: string | null, dismissedId?: string) => {
      if (sid) {
        dismissedColonyBySession.set(sid, dismissedId || "*");
      }
      const session = ctx.sessions.current();
      if (session) {
        try {
          ctx.layout.hide(`${ctx.id}:colony`, session);
        } catch {
          // Ignore if panel is already closed
        }
      }
      setSessionColonyId(null);
      setSnapshot(null);
      lastSnapshotSignature = snapshotSignature(null);
      setSelectedColonyId(null);
      setUserPinnedColonyId(null);
      setBoardUrl("");
    };
    const getRpc = () => ctx.client.rpc(COLONY_RPC_DEF);
    const getCallOptions = (timeoutMs = 8000) => {
      const loc =
        ctx.sessions.current()?.location ?? (mountedDirectory() ? { directory: mountedDirectory()! } : undefined);
      const signal = AbortSignal.timeout(timeoutMs);
      return loc ? { location: loc, signal } : { signal };
    };

    const maybeNotify = (snap: ColonySnapshot) => {
      if (!settings().toastEnabled) return;

      const paused = Boolean(snap.pausedQuota ?? snap.paused_quota);
      if (paused && !lastPausedQuota) {
        ctx.toast.show({
          title: "Colony paused on quota",
          description: snap.title || snap.colonyId,
          variant: "error",
        });
      }
      lastPausedQuota = paused;

      const verifier = (snap.verifierStatus ?? "").toUpperCase();
      if ((verifier === "PASS" || verifier === "FAIL") && verifier !== lastVerifierStatus) {
        ctx.toast.show({
          title: `@verifier ${verifier}`,
          description: snap.title || snap.colonyId,
          variant: verifier === "PASS" ? "success" : "error",
        });
      }
      lastVerifierStatus = verifier;

      const latestMonitor = [...snap.posts]
        .reverse()
        .find((p) => p.author.replace(/^@/, "").toLowerCase() === "monitor");
      if (snap.stalled && !lastStalled) {
        ctx.toast.show({
          title: "@monitor stall nudge",
          description: latestMonitor?.body ?? "Colony appears stalled",
        });
      } else if (latestMonitor && latestMonitor.id !== lastMonitorPostId && lastMonitorPostId !== null) {
        ctx.toast.show({
          title: "@monitor stall nudge",
          description: latestMonitor.body,
        });
      }
      lastStalled = Boolean(snap.stalled);
      if (latestMonitor) lastMonitorPostId = latestMonitor.id;

      if (snap.status === "completed" && lastCompletedId !== snap.colonyId) {
        lastCompletedId = snap.colonyId;
        ctx.toast.show({
          title: "Colony completed",
          description: snap.title || snap.colonyId,
          variant: "success",
        });
      }
    };

    const refresh = async () => {
      const mySeq = ++refreshSeq;
      try {
        const rpc = getRpc();
        const opts = getCallOptions();
        const rawList = await rpc.listColonies({}, opts);
        if (mySeq !== refreshSeq) return;
        const list = normalizeColonyList(rawList);
        setColonies(list);

        // Selection is only ever set explicitly by the user (panel history browsing).
        // Never auto-select a colony from the list: a session without a colony stays null.
        const currentSelected = selectedColonyId();
        if (currentSelected && !list.some((s) => s.id === currentSelected)) {
          setSelectedColonyId(null);
          setUserPinnedColonyId(null);
        }

        const sid = currentSessionId();
        const pinnedId = sid ? userPinnedColonyId() : null;
        const viaSession = Boolean(sid) && !pinnedId;
        const rawSnap = await rpc.getColonySnapshot(
          pinnedId ? { colonyId: pinnedId } : sid ? { sessionId: sid } : {},
          opts
        );
        if (mySeq !== refreshSeq) return;
        if (
          rawSnap &&
          typeof rawSnap === "object" &&
          typeof (rawSnap as { boardUrl?: unknown }).boardUrl === "string" &&
          (rawSnap as { boardUrl: string }).boardUrl
        ) {
          // Sticky within a session: never clear to "" from a poll, otherwise the
          // empty `iframeSrc` unmounts the board iframe and the next tick reloads it.
          setBoardUrl((rawSnap as { boardUrl: string }).boardUrl);
        }
        const snap = normalizeColonySnapshot(rawSnap);
        const dismissed = sid ? dismissedColonyBySession.get(sid) : undefined;
        if (viaSession && snap && dismissed && (dismissed === "*" || dismissed === snap.colonyId) && snap.status !== "running") {
          return;
        }
        const sig = snapshotSignature(snap);
        if (sig !== lastSnapshotSignature) {
          lastSnapshotSignature = sig;
          setSnapshot(snap);
        }
        // Sticky summon evidence for the session: any non-null session-resolved
        // snapshot means this session is a member of a colony, whatever its status
        // (running, completing, completed, interrupted). A pinned (history) fetch
        // must not clear or overwrite it, and a poll never writes null here — only
        // the session-change effect or explicit session exit clears it.
        if (viaSession && snap) {
          if (sid && dismissed) dismissedColonyBySession.delete(sid);
          setSessionColonyId(snap.colonyId);
        }
        const currentRpc = rpcStatus();
        if (currentRpc.state !== "connected") {
          setRpcStatus({ state: "connected" });
          // Re-arm push events after a transport recovery: the underlying event
          // stream may have ended while `ctx.client` stayed identical.
          forceEventResubscribe();
        }
        void rpc
          .getRoleConfig(pinnedId ? { colonyId: pinnedId } : sid ? { sessionId: sid } : {}, opts)
          .then((rawCfg) => {
            applyIfCurrent(mySeq, refreshSeq, () => {
              const cfg = (rawCfg && typeof rawCfg === "object" && "output" in rawCfg
                ? (rawCfg as { output?: ColonyRoleConfig }).output
                : rawCfg) as ColonyRoleConfig | undefined;
              if (typeof cfg?.autoSpawnVerifier === "boolean") {
                setAutoSpawnVerifier(cfg.autoSpawnVerifier);
              }
            });
          })
          .catch(() => {});
        if (snap) {
          maybeNotify(snap);
        }
      } catch (err) {
        if (mySeq !== refreshSeq) return;
        const isUnavailable =
          typeof err === "object" && err !== null && "type" in err && (err as { type?: string }).type === "rpc.unavailable";
        const nextStatus: ColonyRpcStatus = isUnavailable
          ? { state: "unavailable" }
          : { state: "error", message: err instanceof Error ? err.message : String(err) };
        const currentRpc = rpcStatus();
        const sameStatus =
          currentRpc.state === nextStatus.state &&
          (nextStatus.state !== "error" ||
            currentRpc.message === (nextStatus as { message?: string }).message);
        if (!sameStatus) {
          setRpcStatus(nextStatus);
        }
      }
    };

    createEffect(() => {
      const dir = currentDirectory();
      const sessionId = currentSessionId();
      void ctx.sessions.current()?.pending;
      selectedColonyId();
      if (dir !== lastDir) lastDir = dir;
      if (sessionId !== lastSessionId) {
        lastSessionId = sessionId;
        setUserPinnedColonyId(null);
        setSelectedColonyId(null);
        setSnapshot(null);
        lastSnapshotSignature = snapshotSignature(null);
        setSessionColonyId(null);
        setBoardUrl("");
        setColonies([]);
      }
      void refresh();
    });

    let subscribedClient: unknown = null;
    let eventAbort: AbortController | undefined;
    const ensureEventSubscription = () => {
      if (subscribedClient === ctx.client) return;
      eventAbort?.abort();
      subscribedClient = ctx.client;
      eventAbort = new AbortController();
      try {
        ctx.client.rpc(COLONY_RPC_DEF).events.on(
          "changed",
          (ev) => {
            if (ev && typeof ev === "object" && (ev as { reason?: string }).reason === "session_exited") {
              const handle = (ev as { handle?: string }).handle;
              const swId = (ev as { colonyId?: string }).colonyId;
              const sid = currentSessionId();
              if (!handle || handle === sid) {
                clearColonyUiForSession(sid, swId);
                return;
              }
            }
            void refresh();
          },
          { signal: eventAbort.signal }
        );
      } catch {
        // Ignore if event subscription is unavailable at startup
      }
    };
    function forceEventResubscribe() {
      try {
        eventAbort?.abort();
        subscribedClient = null;
        ensureEventSubscription();
      } catch {
        // Ignore if event resubscription fails; the poll keeps the UI alive.
      }
    }
    ensureEventSubscription();

    createEffect(() => {
      try {
        const serversApi = ctx.servers;
        if (!serversApi) return;
        const builtin = serversApi
          .list()
          .map((id) => serversApi.get(id))
          .find((s) => s?.builtin);
        const data = builtin?.data as { on?: (event: string, fn: () => void) => () => void } | undefined;
        if (!data || typeof data.on !== "function") return;
        const unsub = data.on("session.tool.success", () => {
          void refresh();
        });
        onCleanup(() => unsub());
      } catch {
        // Ignore if builtin server data events are unavailable
      }
    });

    const pollTimer = setInterval(() => {
      ensureEventSubscription();
      void refresh();
    }, 2000);

    onCleanup(() => {
      eventAbort?.abort();
      clearInterval(pollTimer);
    });

    const counts = createMemo(() => {
      const snap = snapshot();
      if (!snap) return { active: 0, waiting: 0, posts: 0, paused: false, stalled: false };
      let active = 0;
      let waiting = 0;
      for (const m of snap.members) {
        const s = m.state.toLowerCase();
        if (s === "working" || s === "active") active++;
        else if (s === "waiting" || s === "idle") waiting++;
      }
      return {
        active,
        waiting,
        posts: snap.posts.length,
        paused: Boolean(snap.pausedQuota ?? snap.paused_quota),
        stalled: Boolean(snap.stalled),
      };
    });

    const openColonyPanel = (toggleIfVisible = false) => {
      if (!settings().sidebarShow) {
        ctx.toast.show({ title: "Colony side tab is disabled in Colony Board settings." });
        return;
      }
      const session = ctx.sessions.current();
      if (!session) {
        ctx.toast.show({ title: "Open a session first to view the Colony Board." });
        return;
      }
      const key = `${ctx.id}:colony`;
      if (toggleIfVisible && ctx.layout.state(key, session) === "visible") {
        ctx.layout.hide(key, session);
        return;
      }
      ctx.layout.open(key, session);
    };

    const openColonySettings = () => {
      ctx.layout.settings(COLONY_SETTINGS_PAGE_ID);
    };

    const isBuzzing = createMemo(() => {
      const snap = snapshot();
      const c = counts();
      return Boolean(
        snap && (c.active > 0 || (snap.status === "running" && snap.members.some((m) => m.state.toLowerCase() === "working")))
      );
    });

    safeAdd(Style, () => (isBuzzing() ? HIDE_SUBAGENT_PILL_CSS : undefined));

    const openOnboardingWizard = () => {
      ctx.dialogs.open((dialog) => (
        <ColonyOnboardingModal
          ctx={ctx}
          loadRoleConfig={async () => {
            const targetId = selectedColonyId();
            const sessionId = ctx.sessions.current()?.id;
            return (await getRpc().getRoleConfig(
              targetId ? { colonyId: targetId } : sessionId ? { sessionId } : {},
              getCallOptions()
            )) as ColonyRoleConfig | null;
          }}
          onApplyModels={async (selections) => {
            const errors: string[] = [];
            const targetId = selectedColonyId();
            const sessionId = ctx.sessions.current()?.id;
            for (const role of ["coordinator", "worker", "verifier", "monitor"] as const) {
              const model = selections[role];
              if (!model) continue;
              const res = (await getRpc().setRoleModel(
                {
                  role,
                  model,
                  ...(targetId ? { colonyId: targetId } : {}),
                  ...(sessionId ? { sessionId } : {}),
                },
                getCallOptions()
              )) as SetRoleModelResult | null;
              if (!res?.ok) {
                errors.push(`${role}: ${res?.error ?? "failed"}`);
              }
            }
            void refresh();
            return { ok: errors.length === 0, errors };
          }}
          onComplete={() => {
            updateSetting("onboardingComplete", true);
            dialog.close();
          }}
          onSkip={() => {
            updateSetting("onboardingComplete", true);
            dialog.close();
          }}
        />
      ));
    };

    const exitColonyModeForCurrentSession = async () => {
      const sid = currentSessionId();
      if (!sid) return;
      const activeId = sessionColonyId() ?? snapshot()?.colonyId ?? "";
      try {
        await getRpc().completeColony(
          {
            colonyId: activeId,
            exitSession: true,
            callerSessionId: sid,
            sessionId: sid,
            summary: "Exited Colony mode",
          },
          getCallOptions()
        );
      } catch {
        // Still clear local GUI state even if RPC failed or colony already ended
      }
      clearColonyUiForSession(sid, activeId);
      ctx.toast.show({
        title: "Exited Colony mode",
        description: "Colony UI removed for this session. Back to the original composer.",
      });
    };

    const openColonyOverlay = () => {
      ctx.dialogs.open((dialog) => (
        <ColonyControlOverlay
          ctx={ctx}
          snapshot={snapshot}
          counts={counts}
          isBuzzing={isBuzzing}
          loadRoleConfig={async () => {
            const targetId = selectedColonyId();
            const sessionId = ctx.sessions.current()?.id;
            return (await getRpc().getRoleConfig(
              targetId ? { colonyId: targetId } : sessionId ? { sessionId } : {},
              getCallOptions()
            )) as ColonyRoleConfig | null;
          }}
          onSetRoleModel={async (role: ColonyControlRole, modelSpec: string) => {
            const targetId = selectedColonyId();
            const sessionId = ctx.sessions.current()?.id;
            const res = (await getRpc().setRoleModel(
              {
                role,
                model: modelSpec,
                ...(targetId ? { colonyId: targetId } : {}),
                ...(sessionId ? { sessionId } : {}),
              },
              getCallOptions()
            )) as SetRoleModelResult | null;
            void refresh();
            return res;
          }}
          onOpenBoard={() => openColonyPanel(false)}
          onOpenSetupWizard={() => {
            dialog.close();
            openOnboardingWizard();
          }}
          onExitColonyMode={exitColonyModeForCurrentSession}
          onClose={() => dialog.close()}
        />
      ));
    };

    const openUninstallModal = () => {
      ctx.dialogs.open((dialog) => (
        <ColonyUninstallModal
          ctx={ctx}
          loadPlan={async () => {
            return (await getRpc().previewUninstall({}, getCallOptions(30_000))) as UninstallPlan | null;
          }}
          onExecute={async (categories: Partial<UninstallSelection>, confirmationNonce: string) => {
            return (await getRpc().executeUninstall({ categories, confirmationNonce }, getCallOptions(120_000))) as UninstallResult | null;
          }}
          onResetGuiStore={() => {
            store.set(DEFAULT_COLONY_SETTINGS);
          }}
          onClose={() => dialog.close()}
        />
      ));
    };

    safeAdd(SettingsPage, () => ({
      id: COLONY_SETTINGS_PAGE_ID,
      title: "Colony Board",
      icon: "dot-grid" as const,
      entries: SETTINGS_ENTRIES,
      render: ({ target }) => (
        <ColonySettingsView
          ctx={ctx}
          settings={settings}
          updateSetting={updateSetting}
          rpcStatus={rpcStatus}
          activeColonyCount={() => colonies().length}
          autoSpawnVerifier={autoSpawnVerifier}
          onToggleAutoSpawnVerifier={async (enabled: boolean) => {
            const prev = autoSpawnVerifier();
            setAutoSpawnVerifier(enabled);
            try {
              const res = await getRpc().setAutoSpawnVerifier({ enabled }, getCallOptions());
              const out = (res && typeof res === "object" && "output" in res
                ? (res as { output?: { autoSpawnVerifier?: boolean } }).output
                : res) as { autoSpawnVerifier?: boolean } | undefined;
              if (typeof out?.autoSpawnVerifier === "boolean") {
                setAutoSpawnVerifier(out.autoSpawnVerifier);
              }
            } catch (err) {
              setAutoSpawnVerifier(prev);
              ctx.toast.show({
                title: "Failed to update Auto-spawn verifier",
                description: err instanceof Error ? err.message : String(err),
                variant: "error",
              });
            }
          }}
          onOpenPanel={() => openColonyPanel(false)}
          onOpenSetupWizard={openOnboardingWizard}
          onOpenUninstall={openUninstallModal}
          onRefresh={() => void refresh()}
          target={target}
        />
      ),
    }));

    safeAdd(TitlebarItem, () => {
      if (!activeForThisSession()) return undefined;
      if (!settings().pillbarShow) return undefined;
      const snap = snapshot();
      const session = ctx.sessions.current();
      const pressed = session ? ctx.layout.state(`${ctx.id}:colony`, session) === "visible" : false;
      const c = counts();
      const warn = c.paused || c.stalled ? " ⚠" : "";
      const buzzing = isBuzzing();
      return {
        id: "colony-open",
        label: buzzing
          ? `🐝 Colony: Buzzing (${c.active} active · ${c.posts} posts)${warn}`
          : snap
            ? `🐝 Colony: Dozing (${c.posts} posts)${warn}`
            : "🐝 Colony: Dozing",
        title: c.paused
          ? "Colony paused on quota — click to open Colony Board"
          : c.stalled
            ? "Colony stalled — click to open Colony Board"
            : "Open Colony Board",
        pressed,
        run: () => openColonyPanel(true),
      };
    });

    safeAdd(ComposerPill, {
      id: "colony-composer-pill",
      show(input) {
        if (input.session.directory) {
          setMountedDirectory(input.session.directory);
        }
        if (!activeForThisSession()) return undefined;
        if (!settings().composerPill) return undefined;
        const snap = snapshot();
        const c = counts();
        const verifier = (snap?.verifierStatus ?? "").toUpperCase();
        let tone: ComposerPillTone | undefined;
        if (c.paused || verifier === "FAIL") tone = "danger";
        else if (c.stalled) tone = "warning";
        return {
          label: isBuzzing() ? "🐝 Colony: Buzzing" : "🐝 Colony: Dozing",
          ...(tone ? { tone } : {}),
          title: "Click to configure Colony role models or open Board",
          run: () => openColonyOverlay(),
        };
      },
    });

    safeAdd(Slot, {
      at: "window.bottom" as const,
      render: () => {
        const shouldShow = () => {
          if (!activeForThisSession()) return false;
          if (!settings().bottomStrip) return false;
          const session = ctx.sessions.current();
          const sideVisible = session ? ctx.layout.state(`${ctx.id}:colony`, session) === "visible" : false;
          return !sideVisible || settings().withSidePanel;
        };
        return (
          <Show when={shouldShow()}>
            <div
              class="colony-gui-bottom-strip"
              style={{ cursor: "pointer" }}
              onClick={() => openColonyPanel(true)}
            >
              <span>
                Colony: {snapshot()?.title ?? "Idle"} · {counts().active} active · {counts().waiting} waiting ·{" "}
                {counts().posts} posts
              </span>
              <Show when={counts().paused || counts().stalled}>
                <span>{counts().paused ? "Paused on quota" : "Stalled"}</span>
              </Show>
            </div>
          </Show>
        );
      },
    });

    safeAdd(MenuItem, () => {
      if (!activeForThisSession()) return undefined;
      const session = ctx.sessions.current();
      const opened = session ? ctx.layout.state(`${ctx.id}:colony`, session) !== "closed" : false;
      return {
        menu: "session.panel" as const,
        id: "open-colony",
        title: "Colony",
        icon: "dot-grid" as const,
        description: "Open live Colony Board",
        opened,
        run: () => openColonyPanel(false),
      };
    });

    safeAdd(Command, () => ({
      id: "open",
      title: "Open Colony Board",
      description: "Open the live Antigravity-style Colony Board side panel",
      group: "Colony",
      section: "navigation" as const,
      bind: "mod+shift+s",
      slash: { name: "colony-board" },
      run: () => openColonyPanel(false),
    }));

    safeAdd(Command, () => ({
      id: "settings",
      title: "Colony Board Settings",
      description: "Configure Colony Board surfaces and notifications",
      group: "Colony",
      section: "general" as const,
      run: () => openColonySettings(),
    }));

    safeAdd(Command, () => ({
      id: "setup-models",
      title: "Colony Model Setup Wizard",
      description: "Choose recommended or manual models for Colony roles",
      group: "Colony",
      section: "model" as const,
      run: () => openOnboardingWizard(),
    }));

    safeAdd(Command, () => ({
      id: "exit-session",
      title: "Exit Colony Mode (Current Session)",
      description: "Stop active colony and remove all Colony UI from the current session",
      group: "Colony",
      section: "general" as const,
      run: () => void exitColonyModeForCurrentSession(),
    }));

    safeAdd(Command, () => ({
      id: "uninstall",
      title: "Uninstall Colony Plugin",
      description: "Open the Colony removal checklist and completely uninstall Colony Runtime",
      group: "Colony",
      section: "general" as const,
      run: () => openUninstallModal(),
    }));

    const colonyTab: PanelTab = {
      id: "colony",
      title: "Colony",
      pinned: false,
    };

    safeAdd(Panel, {
      id: "board",
      region: "side" as const,
      width: 480,
      mobile: {
        title: "Colony",
        order: 50,
        kind: "tab" as const,
        cached: true,
      },
      list() {
        return activeForThisSession() && settings().sidebarShow ? [colonyTab] : [];
      },
      render(props) {
        if (props.session.directory) {
          setMountedDirectory(props.session.directory);
        }
        return (
          <Suspense fallback={<div style={{ padding: "12px" }}>Loading Colony Board...</div>}>
            <ColonyPanelView
              ctx={ctx}
              snapshot={snapshot}
              boardUrl={boardUrl}
              colonies={colonies}
              selectedColonyId={selectedColonyId}
              sessionId={() => props.session.id}
              onSelectColony={(id) => {
                setUserPinnedColonyId(id);
                setSelectedColonyId(id);
              }}
              onRefresh={() => void refresh()}
              onOpenSettings={openColonySettings}
              rpcError={() => {
                const s = rpcStatus();
                if (s.state === "unavailable") {
                  return "Server plugin (local.opencode-colony) is not loaded for this workspace.";
                }
                if (s.state === "error") return s.message;
                return undefined;
              }}
              onCompleteColony={async (colonyId) => {
                await getRpc().completeColony(
                  { colonyId, callerSessionId: props.session.id },
                  getCallOptions(),
                );
                await refresh();
              }}
              onExitColonyMode={exitColonyModeForCurrentSession}
              server={props.session.server}
            />
          </Suspense>
        );
      },
    });
  },
});
