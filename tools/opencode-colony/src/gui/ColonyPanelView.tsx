import type { DialogHandle } from "@opencode/plugin/gui";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { ColonyGuiContext, ColonySnapshot, ColonySummary } from "./types.js";

export interface ColonyPanelViewProps {
  ctx: ColonyGuiContext;
  snapshot: () => ColonySnapshot | null;
  boardUrl?: () => string;
  colonies: () => ColonySummary[];
  selectedColonyId: () => string | null;
  sessionId?: () => string | undefined;
  onSelectColony: (id: string) => void;
  onRefresh: () => void;
  onCompleteColony: (colonyId: string) => Promise<void>;
  onExitColonyMode?: () => Promise<void>;
  onOpenSettings?: () => void;
  rpcError?: () => string | undefined;
  server?: unknown;
}

export default function ColonyPanelView(props: ColonyPanelViewProps) {
  const { Button, Dialog } = props.ctx.ui;
  const [reloadNonce, setReloadNonce] = createSignal(0);
  let iframeRef: HTMLIFrameElement | undefined;

  const boardBaseUrl = createMemo(() => props.snapshot()?.boardUrl || props.boardUrl?.() || "");
  const activeColonyId = createMemo(() => props.selectedColonyId() ?? props.snapshot()?.colonyId ?? "");

  const iframeSrc = createMemo(() => {
    const base = boardBaseUrl();
    if (!base) return "";
    const colonyId = activeColonyId();
    const convId = props.sessionId?.() ?? "";
    const nonce = reloadNonce();
    try {
      const url = new URL(base);
      if (colonyId) url.searchParams.set("colonyId", colonyId);
      if (convId) url.searchParams.set("conversationId", convId);
      if (nonce > 0) url.searchParams.set("_r", String(nonce));
      return url.toString();
    } catch {
      return base;
    }
  });

  const expectedOrigin = createMemo(() => {
    const src = iframeSrc();
    if (!src) return "";
    try {
      return new URL(src).origin;
    } catch {
      return "";
    }
  });

  const syncThemeToIframe = () => {
    const win = iframeRef?.contentWindow;
    const targetOrigin = expectedOrigin();
    if (!win || !targetOrigin) return;
    const mode = props.ctx.appearance.mode();
    const cs = typeof document !== "undefined" ? getComputedStyle(document.documentElement) : null;
    const readVar = (name: string) => cs?.getPropertyValue(name).trim() || "";
    const tokens: Record<string, string> = {};
    const map: Array<[string, string]> = [
      ["--background", "--background-base"],
      ["--card", "--surface-raised-base"],
      ["--secondary", "--surface-base-hover"],
      ["--foreground", "--text-strong"],
      ["--secondary-foreground", "--text-base"],
      ["--muted-foreground", "--text-weak"],
      ["--border", "--border-weak-base"],
      ["--card-border", "--border-weak-base"],
      ["--primary", "--text-interactive-base"],
      ["--sw-success", "--icon-success-base"],
      ["--sw-warning", "--icon-warning-base"],
      ["--sw-error", "--icon-critical-base"],
      ["--font-family", "--font-family-sans"],
      ["--editor-font-family", "--font-family-mono"],
    ];
    for (const [dest, src] of map) {
      const val = readVar(src);
      if (val) tokens[dest] = val;
    }
    win.postMessage({ type: "colony:theme", mode, tokens }, targetOrigin);
  };

  createEffect(() => {
    props.ctx.appearance.mode();
    syncThemeToIframe();
  });

  if (typeof window !== "undefined") {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef?.contentWindow) return;
      const origin = expectedOrigin();
      if (origin && event.origin !== origin) return;
      const data = event.data as { type?: string; sessionID?: string } | null;
      if (data?.type === "colony:open_session" && typeof data.sessionID === "string" && data.sessionID) {
        const rawServer = props.server;
        const serverId =
          typeof rawServer === "string"
            ? rawServer
            : (rawServer as { id?: string } | undefined)?.id ?? props.ctx.sessions.current()?.server.id;
        if (!serverId) {
          props.ctx.toast.show({ title: "No server context for member session" });
          return;
        }
        props.ctx.tabs.open({ server: serverId, id: data.sessionID }, { focus: true });
      }
    };
    window.addEventListener("message", onMessage);
    onCleanup(() => window.removeEventListener("message", onMessage));
  }

  const confirmCompleteColony = () => {
    const snap = props.snapshot();
    if (!snap) return;
    props.ctx.dialogs.open((dialog: DialogHandle) => (
      <Dialog title="Complete Colony?">
        <div style={{ padding: "12px 16px", display: "flex", "flex-direction": "column", gap: "12px" }}>
          <div>
            Mark colony <strong>{snap.title || snap.colonyId}</strong> as completed?
          </div>
          <div style={{ display: "flex", "justify-content": "flex-end", gap: "8px" }}>
            <Button variant="ghost" onClick={() => dialog.close()}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={async () => {
                try {
                  await props.onCompleteColony(snap.colonyId);
                  dialog.close();
                } catch (err) {
                  props.ctx.toast.show({
                    title: "Failed to complete colony",
                    description: err instanceof Error ? err.message : String(err),
                    variant: "error",
                  });
                }
              }}
            >
              Complete Colony
            </Button>
          </div>
        </div>
      </Dialog>
    ));
  };

  const confirmExitColonyMode = () => {
    if (!props.onExitColonyMode) return;
    if (props.snapshot()?.status !== "running") {
      void props.onExitColonyMode();
      return;
    }
    props.ctx.dialogs.open((dialog: DialogHandle) => (
      <Dialog title="Stop & Exit Colony Mode?">
        <div style={{ padding: "12px 16px", display: "flex", "flex-direction": "column", gap: "12px" }}>
          <div>
            Stop all active workers, release file locks, restore the original composer, and remove all Colony UI from this session?
          </div>
          <div style={{ display: "flex", "justify-content": "flex-end", gap: "8px" }}>
            <Button variant="ghost" onClick={() => dialog.close()}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={async () => {
                try {
                  await props.onExitColonyMode?.();
                  dialog.close();
                } catch (err) {
                  props.ctx.toast.show({
                    title: "Failed to exit Colony mode",
                    description: err instanceof Error ? err.message : String(err),
                    variant: "error",
                  });
                }
              }}
            >
              Stop & Exit
            </Button>
          </div>
        </div>
      </Dialog>
    ));
  };

  return (
    <div class="colony-gui-panel">
      <div class="colony-gui-header">
        <select
          class="colony-gui-select"
          value={activeColonyId()}
          onChange={(e) => props.onSelectColony(e.currentTarget.value)}
        >
          <Show when={props.colonies().length === 0}>
            <option value={props.snapshot()?.colonyId ?? ""}>
              {props.snapshot()?.title ?? "No active colony"}
            </option>
          </Show>
          <For each={props.colonies()}>
            {(s) => (
              <option value={s.id}>
                {s.title || s.id} ({s.status})
              </option>
            )}
          </For>
        </select>
        <Button
          size="small"
          variant="ghost"
          onClick={() => {
            props.onRefresh();
            setReloadNonce((n) => n + 1);
          }}
        >
          Refresh
        </Button>
        <Show when={props.snapshot()?.status === "running"}>
          <Button size="small" variant="neutral" onClick={confirmCompleteColony}>
            Complete
          </Button>
        </Show>
        <Show when={props.onExitColonyMode}>
          <Button size="small" variant="danger" onClick={confirmExitColonyMode}>
            Exit Colony
          </Button>
        </Show>
        <Show when={props.onOpenSettings}>
          <Button size="small" variant="ghost" onClick={() => props.onOpenSettings?.()}>
            Settings
          </Button>
        </Show>
      </div>

      <Show
        when={iframeSrc()}
        fallback={
          <div class="colony-gui-empty">
            {props.rpcError?.() ?? "No colony active in this workspace. Run /colony <task> to start one."}
          </div>
        }
      >
        <iframe
          ref={(el) => {
            iframeRef = el;
          }}
          class="colony-gui-iframe"
          src={iframeSrc()}
          title="Colony Board"
          onLoad={() => syncThemeToIframe()}
        />
      </Show>
    </div>
  );
}
