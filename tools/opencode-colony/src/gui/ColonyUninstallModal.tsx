import { createMemo, createSignal, For, onMount, Show } from "solid-js";
import type { UninstallCategoryId, UninstallPlan, UninstallResult, UninstallSelection } from "../../src/rpc.js";
import type { ColonyGuiContext } from "./types.js";
import { createDismissedFlag } from "./useDismissed.js";

export interface ColonyUninstallModalProps {
  ctx: ColonyGuiContext;
  loadPlan: () => Promise<UninstallPlan | null>;
  onExecute: (categories: Partial<UninstallSelection>, confirmationNonce: string) => Promise<UninstallResult | null>;
  onResetGuiStore: () => void;
  onClose: () => void;
}

function formatBytes(bytes?: number): string {
  if (typeof bytes !== "number" || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ColonyUninstallModal(props: ColonyUninstallModalProps) {
  const { Button, Dialog, Loader } = props.ctx.ui;
  const [loading, setLoading] = createSignal(true);
  const [running, setRunning] = createSignal(false);
  const [errorMsg, setErrorMsg] = createSignal<string | null>(null);
  const [plan, setPlan] = createSignal<UninstallPlan | null>(null);
  const [result, setResult] = createSignal<UninstallResult | null>(null);
  const [resetGuiStore, setResetGuiStore] = createSignal(true);
  const [selected, setSelected] = createSignal<UninstallSelection>({
    pluginRegistration: true,
    gitWorktreesAndBranches: true,
    runtimeData: true,
    buildArtifacts: true,
    tempFiles: true,
  });

  const isDismissed = createDismissedFlag();

  onMount(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const p = await props.loadPlan();
      if (isDismissed()) return;
      setPlan(p);
      if (p) {
        const init = { ...selected() };
        for (const cat of p.categories) {
          init[cat.id] = cat.defaultChecked;
        }
        setSelected(init);
      }
    } catch (err) {
      if (isDismissed()) return;
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (!isDismissed()) setLoading(false);
    }
  });

  const selectedCount = createMemo(() => {
    const s = selected();
    return Object.values(s).filter(Boolean).length + (resetGuiStore() ? 1 : 0);
  });

  const toggleCategory = (id: UninstallCategoryId) => {
    setSelected((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleConfirm = async () => {
    setRunning(true);
    setErrorMsg(null);
    try {
      const res = await props.onExecute(selected(), plan()?.confirmationNonce ?? "");
      if (isDismissed()) return;
      if (resetGuiStore()) {
        props.onResetGuiStore();
      }
      setResult(res);
      if (res?.ok) {
        props.ctx.toast.show({
          title: "Colony plugin uninstalled",
          description: "Reload or restart OpenCode to finish unloading.",
          variant: "success",
        });
      } else if (res) {
        props.ctx.toast.show({
          title: "Uninstall completed with warnings",
          description: `${res.errors.length} error(s) — check verification checklist.`,
          variant: "error",
        });
      }
    } catch (err) {
      if (isDismissed()) return;
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (!isDismissed()) setRunning(false);
    }
  };

  return (
    <Dialog title="Uninstall Colony Plugin — Removal Checklist" size="large">
      <div class="colony-uninstall-root">
        <Show when={errorMsg()}>
          <div class="colony-overlay-error">{errorMsg()}</div>
        </Show>

        <Show
          when={!loading()}
          fallback={
            <div class="colony-overlay-loading">
              <Loader size="normal" />
              <span>Scanning config, git worktrees, runtime data, and temp files...</span>
            </div>
          }
        >
          <Show
            when={result() === null}
            fallback={
              (() => {
                const res = () => result()!;
                return (
                  <div class="colony-uninstall-report">
                    <div class={`colony-uninstall-banner${res().ok ? " is-ok" : " is-warn"}`}>
                      <strong>
                        {res().ok
                          ? "All selected Colony items removed and verified"
                          : "Uninstall completed with remaining items"}
                      </strong>
                      <span>
                        {res().removed.length} removed · {res().edited.length} config(s) updated · {res().skipped.length} skipped · {res().errors.length} error(s)
                      </span>
                    </div>

                    <div class="colony-uninstall-section">
                      <strong>Verification Checklist</strong>
                      <div class="colony-uninstall-checks">
                        <For each={res().verification}>
                          {(chk) => (
                            <div class={`colony-uninstall-check-row${chk.passed ? " is-pass" : " is-fail"}`}>
                              <span>{chk.passed ? "✓" : "✗"}</span>
                              <div>
                                <strong>{chk.label}</strong>
                                <div class="colony-uninstall-detail">{chk.detail}</div>
                              </div>
                            </div>
                          )}
                        </For>
                      </div>
                    </div>

                    <Show when={res().errors.length > 0}>
                      <div class="colony-uninstall-section">
                        <strong>Errors</strong>
                        <ul class="colony-uninstall-list">
                          <For each={res().errors}>{(err) => <li>{err}</li>}</For>
                        </ul>
                      </div>
                    </Show>

                    <Show when={res().nextSteps.length > 0}>
                      <div class="colony-uninstall-section">
                        <strong>Final Host Reload Commands</strong>
                        <pre class="colony-uninstall-code">{res().nextSteps.join("\n")}</pre>
                      </div>
                    </Show>

                    <div class="colony-uninstall-footer">
                      <span />
                      <Button variant="contrast" onClick={() => props.onClose()}>
                        Close
                      </Button>
                    </div>
                  </div>
                );
              })()
            }
          >
            <Show when={plan()}>
              {(p) => (
                <div class="colony-uninstall-plan">
                  <p class="colony-uninstall-intro">
                    Confirm what will be removed from this machine. Unchecked categories will be skipped; source code and backups remain untouched.
                  </p>

                  <div class="colony-uninstall-categories">
                    <For each={p().categories}>
                      {(cat) => {
                        const isChecked = () => selected()[cat.id];
                        return (
                          <div class={`colony-uninstall-card${isChecked() ? " is-checked" : ""}`}>
                            <label class="colony-uninstall-card-head">
                              <input
                                type="checkbox"
                                checked={isChecked()}
                                disabled={running()}
                                onChange={() => toggleCategory(cat.id)}
                              />
                              <div class="colony-uninstall-card-title">
                                <strong>{cat.title}</strong>
                                <span>{cat.description}</span>
                              </div>
                              <span class="colony-uninstall-count">
                                {cat.items.length === 0 ? "Clean" : `${cat.items.length} item${cat.items.length === 1 ? "" : "s"}`}
                              </span>
                            </label>

                            <Show
                              when={cat.items.length > 0}
                              fallback={<div class="colony-uninstall-empty">Nothing detected on disk</div>}
                            >
                              <ul class="colony-uninstall-items">
                                <For each={cat.items}>
                                  {(item) => (
                                    <li>
                                      <span class="colony-uninstall-kind">{item.kind}</span>
                                      <code class="colony-uninstall-path">{item.path}</code>
                                      <span class="colony-uninstall-detail">
                                        {item.detail}
                                        {item.sizeBytes ? ` (${formatBytes(item.sizeBytes)})` : ""}
                                      </span>
                                    </li>
                                  )}
                                </For>
                              </ul>
                            </Show>
                          </div>
                        );
                      }}
                    </For>

                    <div class={`colony-uninstall-card${resetGuiStore() ? " is-checked" : ""}`}>
                      <label class="colony-uninstall-card-head">
                        <input
                          type="checkbox"
                          checked={resetGuiStore()}
                          disabled={running()}
                          onChange={() => setResetGuiStore((v) => !v)}
                        />
                        <div class="colony-uninstall-card-title">
                          <strong>6. Colony GUI Settings Store</strong>
                          <span>Reset saved GUI preferences and onboarding state back to defaults.</span>
                        </div>
                        <span class="colony-uninstall-count">1 store</span>
                      </label>
                    </div>
                  </div>

                  <div class="colony-uninstall-preserved">
                    <strong>Preserved (Not Removed)</strong>
                    <ul>
                      <For each={p().preserved}>{(line) => <li>{line}</li>}</For>
                    </ul>
                  </div>

                  <div class="colony-uninstall-footer">
                    <Button variant="ghost" disabled={running()} onClick={() => props.onClose()}>
                      Cancel
                    </Button>
                    <Button
                      variant="contrast"
                      disabled={running() || selectedCount() === 0}
                      onClick={() => void handleConfirm()}
                    >
                      {running() ? "Removing..." : "Confirm & Remove Selected Items"}
                    </Button>
                  </div>
                </div>
              )}
            </Show>
          </Show>
        </Show>
      </div>
    </Dialog>
  );
}
