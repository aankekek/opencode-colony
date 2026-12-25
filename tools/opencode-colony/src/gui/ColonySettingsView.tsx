import { onMount } from "solid-js";
import type { ColonyGuiContext, ColonySettings } from "./types.js";

export interface ColonyRpcStatus {
  state: "connected" | "unavailable" | "error";
  message?: string;
}

export interface ColonySettingsViewProps {
  ctx: ColonyGuiContext;
  settings: () => ColonySettings;
  updateSetting: <K extends keyof ColonySettings>(key: K, value: ColonySettings[K]) => void;
  rpcStatus: () => ColonyRpcStatus;
  activeColonyCount: () => number;
  autoSpawnVerifier?: () => boolean;
  onToggleAutoSpawnVerifier?: (enabled: boolean) => void;
  onOpenPanel: () => void;
  onOpenSetupWizard?: () => void;
  onOpenUninstall?: () => void;
  onRefresh: () => void;
  target?: string;
}

export function ColonySettingsView(props: ColonySettingsViewProps) {
  const { SettingsLayout, SettingsSection, SettingsRow, Switch, Button } = props.ctx.ui;

  onMount(() => {
    if (!props.target || typeof document === "undefined") return;
    queueMicrotask(() => {
      document
        .querySelector(`[data-action="${CSS.escape(props.target!)}"]`)
        ?.scrollIntoView({ block: "start" });
    });
  });

  const statusDescription = () => {
    const s = props.rpcStatus();
    if (s.state === "connected") {
      const count = props.activeColonyCount();
      return `Connected to local.opencode-colony (${count} colony${count === 1 ? "" : "s"} recorded).`;
    }
    if (s.state === "unavailable") {
      return "Server plugin (local.opencode-colony) is not loaded for this workspace.";
    }
    return s.message ? `RPC error: ${s.message}` : "Unable to reach local.opencode-colony.";
  };

  return (
    <SettingsLayout title="Colony Board">
      <SettingsSection title="Surfaces">
        <div data-action="colony-board.sidebarShow">
          <SettingsRow
            title="Show Colony side tab"
            description="Display the Colony Board panel in the session side pane"
          >
            <Switch
              label="Show Colony side tab"
              hideLabel
              checked={props.settings().sidebarShow}
              onChange={(checked: boolean) => props.updateSetting("sidebarShow", checked)}
            />
          </SettingsRow>
        </div>

        <div data-action="colony-board.pillbarShow">
          <SettingsRow
            title="Show titlebar status pill"
            description="Show live active, waiting, and post counts in the window titlebar"
          >
            <Switch
              label="Show titlebar status pill"
              hideLabel
              checked={props.settings().pillbarShow}
              onChange={(checked: boolean) => props.updateSetting("pillbarShow", checked)}
            />
          </SettingsRow>
        </div>

        <div data-action="colony-board.showWhenIdle">
          <SettingsRow
            title="Show titlebar pill when idle"
            description="Keep a subtle Colony: Idle pill in the titlebar when no colony is active"
          >
            <Switch
              label="Show titlebar pill when idle"
              hideLabel
              checked={props.settings().showWhenIdle}
              onChange={(checked: boolean) => props.updateSetting("showWhenIdle", checked)}
            />
          </SettingsRow>
        </div>

        <div data-action="colony-board.composerPill">
          <SettingsRow
            title="Show composer pill"
            description="Show active handles and verifier status above the message composer"
          >
            <Switch
              label="Show composer pill"
              hideLabel
              checked={props.settings().composerPill}
              onChange={(checked: boolean) => props.updateSetting("composerPill", checked)}
            />
          </SettingsRow>
        </div>

        <div data-action="colony-board.bottomStrip">
          <SettingsRow
            title="Show bottom summary strip"
            description="Display a compact one-line colony summary bar at the bottom of the window"
          >
            <Switch
              label="Show bottom summary strip"
              hideLabel
              checked={props.settings().bottomStrip}
              onChange={(checked: boolean) => props.updateSetting("bottomStrip", checked)}
            />
          </SettingsRow>
        </div>

        <div data-action="colony-board.withSidePanel">
          <SettingsRow
            title="Keep bottom strip when side panel is open"
            description="Show the bottom summary strip even while the Colony side panel is visible"
          >
            <Switch
              label="Keep bottom strip when side panel is open"
              hideLabel
              checked={props.settings().withSidePanel}
              onChange={(checked: boolean) => props.updateSetting("withSidePanel", checked)}
            />
          </SettingsRow>
        </div>
      </SettingsSection>

      <SettingsSection title="Notifications">
        <div data-action="colony-board.toastEnabled">
          <SettingsRow
            title="Event toasts"
            description="Show toast alerts for quota pauses, @verifier PASS/FAIL, @monitor stall nudges, and colony completion"
          >
            <Switch
              label="Event toasts"
              hideLabel
              checked={props.settings().toastEnabled}
              onChange={(checked: boolean) => props.updateSetting("toastEnabled", checked)}
            />
          </SettingsRow>
        </div>
      </SettingsSection>

      <SettingsSection title="Verification">
        <div data-action="colony-board.autoSpawnVerifier">
          <SettingsRow
            title="Auto-spawn verifier"
            description="Automatically spawn or wake @verifier when all worker tracks finish before allowing colony completion"
          >
            <Switch
              label="Auto-spawn verifier"
              hideLabel
              checked={props.autoSpawnVerifier?.() ?? true}
              onChange={(checked: boolean) => props.onToggleAutoSpawnVerifier?.(checked)}
            />
          </SettingsRow>
        </div>
      </SettingsSection>

      <SettingsSection title="Plugin Status & Actions">
        <div data-action="colony-board.status">
          <SettingsRow title="Colony Runtime" description={statusDescription()}>
            <div style={{ display: "flex", gap: "8px" }}>
              <Button size="small" variant="ghost" onClick={props.onRefresh}>
                Refresh
              </Button>
              {props.onOpenSetupWizard && (
                <Button size="small" variant="ghost" onClick={props.onOpenSetupWizard}>
                  Setup Role Models
                </Button>
              )}
              <Button size="small" variant="neutral" onClick={props.onOpenPanel}>
                Open Colony Board
              </Button>
            </div>
          </SettingsRow>
        </div>
      </SettingsSection>

      {props.onOpenUninstall && (
        <SettingsSection title="Uninstall">
          <div data-action="colony-board.uninstall">
            <SettingsRow
              title="Uninstall Colony Plugin"
              description="Review the full removal checklist and completely remove Colony Runtime config, runtime data, worktrees, build artifacts, and temp files"
            >
              <Button size="small" variant="ghost" onClick={props.onOpenUninstall}>
                Uninstall...
              </Button>
            </SettingsRow>
          </div>
        </SettingsSection>
      )}
    </SettingsLayout>
  );
}
